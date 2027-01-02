import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ERROR_RETRY_METADATA_KEY,
  classifyErrorForRetry,
  detectUnsettledHighRiskTool,
  readAgentErrorRetryState,
} from "../shared/error-retry";
import { LAST_ERROR_METADATA_KEY } from "../shared/route-metadata";
import { ErrorRetryCoordinator } from "./error-retry";
import { createFailureReporter } from "./failure-reporter";

const network = "There was a network issue connecting to the server, please try again.";
const warning = `\n⚠ ${network}\n`;
const empty =
  "model output must contain either output text or tool calls, these cannot both be empty, please try again";
const missing = "NOT_FOUND (code 404): Requested entity was not found.";
const provider = "better-paseo-antigravity";

function classify(text: string, kind: "failed" | "completed" = "completed", source = provider) {
  return classifyErrorForRetry({
    outcome: kind === "failed" ? { kind, error: { message: text } } : { kind },
    provider: source,
    errorMessages: [],
    noticeMessages: [],
    closingAssistantText: kind === "completed" ? text : "",
    hasAssistantText: kind === "completed",
    hasToolResults: false,
    nowMs: Date.now(),
  });
}

describe("Antigravity CLI diagnostics", () => {
  test.each([
    [network, "transport_disconnect"],
    ["Please try again.", "upstream_transient"],
    ["The server name could not be resolved. Please try again.", "upstream_transient"],
    ["Connection reset by peer", "transport_disconnect"],
    ["There was an error connecting to the server.", "transport_disconnect"],
    ["Network issue", "transport_disconnect"],
    ["Error connecting to the server", "transport_disconnect"],
    ["Side question timed out. Please try again.", "upstream_transient"],
    [
      "Our servers are experiencing high traffic right now, please try again in a minute.",
      "upstream_transient",
    ],
    [empty, "upstream_transient"],
    [missing, "upstream_transient"],
    ["UNAVAILABLE (code 503): backend busy", "upstream_transient"],
    ["agent executor error: backend interrupted", "upstream_transient"],
  ])("applies the same retry policy for completed and failed turns: %s", (message, category) => {
    for (const result of [
      classify(`⚠ ${message}`),
      classify(`Step 1 done.\r\n⚠️ ${message}\r\n`),
      classify(message, "failed"),
    ]) {
      expect(result).toEqual({ retryable: true, category, message });
    }
  });

  test.each([
    "UNAUTHENTICATED (code 401): token expired, please try again.",
    "Invalid request, please try again.",
    "PERMISSION_DENIED: API key not valid. Please try again.",
    "AUTH_ERROR: token expired, please try again.",
    "POLICY_VIOLATION: request rejected, please try again.",
    "agent executor error: permission denied",
    "Request blocked by policy. Please try again.",
    "HTTP 429: too many requests, please try again.",
    "ENOSPC: disk full, please try again.",
  ])("never retries permanent errors, quotas or low disk: %s", (message) => {
    for (const result of [classify(`⚠ ${message}`), classify(message, "failed")]) {
      expect(result.retryable).toBe(false);
      expect(result).not.toHaveProperty("ignore", true);
      expect(result.message).toBe(message);
    }
  });

  test("keeps diagnostics after an interrupted introduction", () => {
    expect(classify("我将按以下步骤排查：" + warning).retryable).toBe(true);
    expect(classify("Here are the files I checked:" + warning).retryable).toBe(true);
    expect(classify(`Let me inspect:\n⚠ ${missing}\n`).retryable).toBe(true);
  });

  test("recognizes wrapped entity loss and secondary error rows on failed turns", () => {
    const failed = (message: string, code?: string, errorMessages: string[] = []) =>
      classifyErrorForRetry({
        outcome: { kind: "failed", error: { message, code } },
        provider,
        errorMessages,
        noticeMessages: [],
        hasAssistantText: false,
        hasToolResults: false,
        nowMs: Date.now(),
      });
    expect(failed(missing, "not_found_error").retryable).toBe(true);
    expect(failed("Error 404: " + missing).retryable).toBe(true);
    expect(failed(missing, "model_not_found").retryable).toBe(false);
    expect(failed("Request failed", undefined, ["UNAVAILABLE (code 503): busy"]).retryable).toBe(
      true,
    );
    expect(failed("Request failed", undefined, ["agent executor error: busy"]).retryable).toBe(
      true,
    );
  });

  test("keeps provider-specific recovery scoped", () => {
    expect(classify(warning, "completed", "codex")).toMatchObject({ ignore: true });
    expect(classify("API error 404: model_not_found", "failed", "claude").retryable).toBe(false);
    expect(classify(warning, "completed", provider + "-custom").retryable).toBe(true);
  });
});

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function setup() {
  let now = Date.now();
  const dir = await mkdtemp(join(tmpdir(), "smart-router-er-"));
  const metadata: Record<string, unknown> = {};
  const agent = {
    id: "agent",
    workspaceId: "workspace",
    provider,
    model: "model",
    parentAgentId: null,
    cwd: dir,
    title: "Build task",
    status: "idle",
    attentionReason: "finished",
    background: false,
    labels: {},
    metadata,
    lastUserMessageAt: new Date(Date.now() - 1000).toISOString(),
  };
  let entries: unknown[] = [];
  const sends: string[] = [];
  const alerts: unknown[] = [];
  const handle = {
    refresh: async () => ({ agent: { ...agent, metadata: { ...metadata } } }),
    setMetadata: async (patch: Record<string, unknown>) => Object.assign(metadata, patch),
    send: async (text: string) => sends.push(text),
    timeline: { refetch: async () => ({ entries }) },
  };
  const paseo = {
    agents: { ref: () => handle },
    workspaces: { ref: () => ({ refresh: async () => ({ background: false }) }) },
  } as never;
  const reporter = createFailureReporter({
    notifications: { send: async (notification: unknown) => alerts.push(notification) },
  } as never);
  const coord = new ErrorRetryCoordinator(reporter, {
    now: () => now,
    indexPath: join(dir, "er.json"),
    legacyIndexPath: join(dir, "legacy-er.json"),
    checkDiskFreeBytes: async () => 20 * 1024 ** 3,
  });
  cleanups.push(async () => {
    coord.dispose();
    await rm(dir, { recursive: true, force: true });
  });
  const complete = (
    text: string,
    options: { turnId?: string; command?: string; tool?: string; shell?: string; after?: boolean } = {},
  ) => {
    const turnId = options.turnId ?? "turn";
    const tools = options.shell
      ? [{ type: "tool_call", name: "run_command", status: "running", callId: "tool", detail: { command: options.shell } }]
      : options.tool
      ? [{ type: "tool_call", name: "send_message", status: options.tool, callId: "send" }]
      : [];
    entries = [
      { type: "user_message", text: options.command ?? "work" },
      ...(!options.after ? tools : []),
      { type: "assistant_message", text },
      ...(options.after ? tools : []),
    ].map((item) => ({ turnId, item }));
    return coord.onTurnAfter({ agent, turnId, outcome: { kind: "completed" } }, paseo);
  };
  const job = () => readAgentErrorRetryState(metadata);
  const retry = () => coord.triggerNow({ agentId: agent.id, jobId: job()!.jobId }, paseo);
  const advance = (ms: number) => {
    now += ms;
  };
  const reconcileRunning = async () => {
    agent.status = "running";
    await coord.onTurnBefore({ ...agent, parentAgentId: null, metadata: {} }, paseo);
    agent.status = "idle";
  };
  return {
    complete,
    job,
    retry,
    sends,
    alerts,
    advance,
    reconcileRunning,
    error: () => metadata[LAST_ERROR_METADATA_KEY],
  };
}

describe("ErrorRetryCoordinator on completed turns", () => {
  test("continues after a network failure and respects the budget across different warnings", async () => {
    const h = await setup();
    await h.complete(warning);
    expect(h.job()).toMatchObject({
      category: "transport_disconnect",
      attempts: 0,
      reasonMessage: network,
    });
    await h.retry();
    h.advance(95_000);
    await h.reconcileRunning();
    expect(h.job()?.attempts).toBe(1);
    await h.complete(`\n⚠ ${empty}\n`, { turnId: "retry-1" });
    expect(h.job()).toMatchObject({ attempts: 1, reasonMessage: empty });
    await h.retry();
    h.advance(95_000);
    expect(h.sends).toHaveLength(2);
    expect(h.alerts).toHaveLength(0);
    await h.complete(`Working...\n⚠ ${missing}\n`, { turnId: "retry-2" });
    expect(h.job()).toBeNull();
    expect(h.error()).toMatchObject({ retrySummary: { disposition: "exhausted", attempts: 2 } });
    expect(h.alerts).toHaveLength(1);
  });

  test("untrusted MCP identities never expand blocked summaries or echo their arguments", () => {
    const result = detectUnsettledHighRiskTool([{
      turnId: "turn",
      item: {
        type: "tool_call", name: "tool", mcp: { server: "private".repeat(100), tool: "send_message" },
        status: "running", detail: { CommandLine: 'HEADER="Bearer private-value" git push private' },
      },
    }], "turn");
    expect(result).toEqual({ blocked: true, toolLabel: "send_message: git push" });
  });

  test("blocked tools keep shell arguments out of the inbox and push notification", async () => {
    const h = await setup();
    await h.complete(warning, { shell: 'curl -X POST -H "Authorization: Bearer private-value" private-endpoint' });
    expect(h.alerts).toHaveLength(1);
    expect(JSON.stringify([h.error(), h.alerts])).not.toMatch(/Bearer|private-value|private-endpoint/);
    expect(h.error()).toMatchObject({ retrySummary: { blockedTool: "run_command: curl" } });
  });

  test.each(["running", "failed", "canceled"])(
    "blocks unsettled %s sends even before a warning row",
    async (tool) => {
      const h = await setup();
      await h.complete(warning, { tool });
      expect(h.job()).toBeNull();
      expect(h.error()).toMatchObject({
        retrySummary: { disposition: "side_effect_blocked", blockedTool: "send_message" },
      });
      expect(h.alerts).toHaveLength(1);
    },
  );

  test.each([
    "Your request was blocked by policy.",
    "This request violates the content policy.",
    "Your session has expired. Please log in again.",
    "Unexpected backend failure.",
    "Permanent authentication failure.",
    "Login required.",
    "Authentication failed",
    "Authentication failed. You should sign in again.",
    "INVALID_ARGUMENT (code 400): malformed input",
    "Unrecognized backend error: bad state",
    "Something went wrong.",
  ])("publishes one inbox error even on duplicate completion: %s", async (message) => {
    const h = await setup();
    await h.complete(`\n⚠ ${message}\n`);
    await h.complete(`\n⚠ ${message}\n`);
    expect(h.job()).toBeNull();
    expect(h.error()).toMatchObject({
      turnId: "turn",
      message,
      retrySummary: { disposition: "non_retryable" },
    });
    expect(h.alerts).toHaveLength(1);
  });

  test("ignores compaction and warnings followed by a tool", async () => {
    const h = await setup();
    await h.complete(warning, { command: "/compact" });
    await h.complete(warning, { tool: "completed", after: true });
    expect(h.job()).toBeNull();
    expect(h.alerts).toHaveLength(0);
  });

  test.each([
    `The CLI printed ⚠ ${network}`,
    `> ⚠ ${missing}`,
    `“⚠ ${network}”`,
    `⚠ "${network}"`,
    `⚠ \`${network}\``,
    `    ⚠ ${network}`,
    `Example:\n⚠ ${network}\n`,
    `\`\`\`text\n⚠ ${network}\n\`\`\``,
    `\`\`\`log\n⚠ ${missing}\n`,
    `~~~\n⚠ ${network}`,
    `⚠ ${network}\n\nThe issue has been resolved.`,
    "Summary\n\n⚠ Remember to save your work.\n",
    "All checks ran.\n\n⚠ Staging server returned error 503 during smoke test.",
    "Audit complete.\n\n⚠ [Network issue](https://example.com/status) is tracked in #42.",
    "修复完成。\n\n⚠ 502 bad gateway 复现脚本需要代理。",
    "Done.\n\n⚠ 2 tests failed in the optional integration suite.",
    "Quota check done.\n\n⚠ Quota usage is at 85% on the secondary account.",
    "PR review complete.\n\n⚠ Legacy endpoint is not supported on Windows.",
    "PR review complete.\n\n⚠ Direct pushes to main are blocked by branch protection.",
    "Deployment complete.\n\n⚠ Login required on staging before running the e2e suite.",
    "排查完成。\n\n⚠ CI 上还有 2 个 failed 用例待确认。",
    "配置完成。\n\n⚠ quota 监控阈值已调至 90%。",
    "⚠ The network issue has been resolved.",
    "Checked the logs.\n\n⚠ Network issue is tracked in #42.",
    "排查完成。\n\n⚠ Network issue 已解决。",
    "Summary\n\n⚠ There was a network issue, but the retry succeeded.",
    "⚠ HTTP 503 is an example of a transient error.",
    "⚠ When connecting to the server, check the proxy settings.",
    "⚠ If you see a network issue, please try again.",
    "⚠ Check the policy before deployment.",
    "⚠ The error is expected in this example.",
    "⚠ 原文是 `network issue`，已经处理。",
    "⚠ No error occurred.",
    "⚠ All tests failed.",
    "⚠ This is an error.",
    "⚠ TODO",
    "⚠ A network issue can interrupt this step.",
    "⚠ An error may cause data loss.",
    "⚠ The error message was: Please try again.",
    "⚠ 这是 network issue 的例子。",
    "⚠ **Network issue**",
    "⚠ 'Permission denied' means the account needs access.",
    "⚠ Please try again after updating your settings.",
    "⚠\nNetwork issue",
  ])("neither retries nor reports ordinary assistant text: %s", async (text) => {
    const h = await setup();
    expect(await h.complete(text)).toEqual({ handled: false });
    expect(h.job()).toBeNull();
    expect(h.error()).toBeUndefined();
    expect(h.alerts).toHaveLength(0);
  });

  test("rate-limit stop reaching ErrorRetryCoordinator reports failureKind=rate_limit without misleading non_retryable summary and dedupes duplicate completion", async () => {
    const h = await setup();
    await h.complete("\n⚠ HTTP 429: too many requests, please try again.\n");
    await h.complete("\n⚠ HTTP 429: too many requests, please try again.\n");
    expect(h.job()).toBeNull();
    expect(h.error()).toMatchObject({
      turnId: "turn",
      failureKind: "rate_limit",
    });
    expect(h.error()?.retrySummary).toBeUndefined();
    expect(h.alerts).toHaveLength(1);
    expect(h.alerts[0]?.title).toBe("Build task");
    expect(h.alerts[0]?.body.startsWith("额度受限待切换 · ")).toBe(true);
    expect(h.alerts[0]?.body).not.toContain("出错");
    expect(h.alerts[0]?.body).not.toContain("恢复中断");
  });

  test("resident bot rate-limit with unsettled high-risk tool and vetoed ENOSPC/insufficient_quota + HTTP 429 stay failureKind=error", async () => {
    const dir = await mkdtemp(join(tmpdir(), "smart-router-er-veto-"));
    const now = Date.parse("2026-12-24T12:00:00.000Z");
    try {
      const alerts: Array<{ title: string; body: string }> = [];
      let timelineEntries: unknown[] = [];
      const agent = {
        id: "bot-1",
        workspaceId: "ws-bot",
        provider: "codex",
        model: "gpt-6.3-astra",
        status: "error",
        cwd: "/tmp/repo",
        title: "Resident Bot",
        archivedAt: null,
        background: false,
        internal: false,
        activeTurn: null,
        lastUserMessageAt: new Date(now - 10_000).toISOString(),
        labels: { "personal-assistants.bot-id": "bot-alpha" },
        metadata: {} as Record<string, unknown>,
      };
      const handle = {
        refresh: async () => ({ agent: { ...agent, metadata: { ...agent.metadata } } }),
        setMetadata: async (patch: Record<string, unknown>) => {
          for (const [k, v] of Object.entries(patch)) {
            if (v === null) delete agent.metadata[k];
            else agent.metadata[k] = v;
          }
        },
        send: async () => {},
        timeline: {
          refetch: async () => ({ entries: timelineEntries, gap: false, hasOlder: false, startCursor: null }),
        },
      };
      const paseo = {
        agents: {
          ref: () => handle,
          list: async () => ({ entries: [{ agent }], pageInfo: { hasMore: false } }),
          subscribe: () => () => {},
        },
        workspaces: { ref: () => ({ refresh: async () => ({ id: "ws-bot", background: false }) }) },
        hosts: { list: async () => ({ self: { serverId: "srv-1" }, hosts: [] }) },
      };
      const reporter = createFailureReporter({
        notifications: {
          send: async (n: { title: string; body: string }) => {
            alerts.push(n);
            return { status: "sent" };
          },
        },
      } as never);
      const coord = new ErrorRetryCoordinator(reporter, {
        now: () => now,
        indexPath: join(dir, "er.json"),
        legacyIndexPath: join(dir, "legacy-er.json"),
        checkDiskFreeBytes: async () => 20 * 1024 ** 3,
      });

      // 1) Resident bot hitting HTTP 429 while git push is running must stay error/side_effect_blocked.
      timelineEntries = [
        { turnId: "turn-bot-risk", item: { type: "user_message", text: "Deploy" } },
        {
          turnId: "turn-bot-risk",
          item: {
            type: "tool_call",
            callId: "c-push",
            name: "bash",
            status: "running",
            detail: { command: "git push origin main" },
          },
        },
      ];
      await coord.onTurnAfter(
        {
          agent: { ...agent, parentAgentId: null, metadata: {} },
          turnId: "turn-bot-risk",
          outcome: { kind: "failed", error: { message: "HTTP 429 Bearer private-value", code: "rate_limit_exceeded" } },
        },
        paseo as never,
      );
      expect(agent.metadata[LAST_ERROR_METADATA_KEY]).toMatchObject({
        turnId: "turn-bot-risk",
        failureKind: "error",
        retrySummary: { disposition: "side_effect_blocked" },
      });

      expect(JSON.stringify([agent.metadata[LAST_ERROR_METADATA_KEY], alerts])).not.toContain("private-value");

      // 2) Structured insufficient_quota + HTTP 429 must keep explicit failureKind="error".
      timelineEntries = [{ turnId: "turn-bill", item: { type: "user_message", text: "Work" } }];
      await coord.onTurnAfter(
        {
          agent: { ...agent, parentAgentId: null, metadata: {} },
          turnId: "turn-bill",
          outcome: { kind: "failed", error: { message: "HTTP 429", code: "insufficient_quota" } },
        },
        paseo as never,
      );
      expect(agent.metadata[LAST_ERROR_METADATA_KEY]).toMatchObject({
        turnId: "turn-bill",
        failureKind: "error",
        retrySummary: { disposition: "non_retryable" },
      });

      // 3) Structured ENOSPC + HTTP 429 and same-turn EDQUOT + HTTP 429 must classify as low_disk error.
      timelineEntries = [{ turnId: "turn-enospc", item: { type: "user_message", text: "Write" } }];
      await coord.onTurnAfter(
        {
          agent: { ...agent, parentAgentId: null, metadata: {} },
          turnId: "turn-enospc",
          outcome: { kind: "failed", error: { message: "HTTP 429", code: "ENOSPC" } },
        },
        paseo as never,
      );
      expect(agent.metadata[LAST_ERROR_METADATA_KEY]).toMatchObject({
        turnId: "turn-enospc",
        failureKind: "error",
        retrySummary: { disposition: "low_disk" },
      });

      timelineEntries = [
        { turnId: "turn-edquot", item: { type: "user_message", text: "Write" } },
        { turnId: "turn-edquot", item: { type: "error", message: "write failed: EDQUOT" } },
      ];
      await coord.onTurnAfter(
        {
          agent: { ...agent, parentAgentId: null, metadata: {} },
          turnId: "turn-edquot",
          outcome: { kind: "failed", error: { message: "HTTP 429" } },
        },
        paseo as never,
      );
      expect(agent.metadata[LAST_ERROR_METADATA_KEY]).toMatchObject({
        turnId: "turn-edquot",
        failureKind: "error",
        retrySummary: { disposition: "low_disk" },
      });

      coord.dispose();
      reporter.dispose?.();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

test.each([
  ["cancelled", "git push", null],
  ["failed", "git push", { type: "assistant_message", text: "  " }],
  ["running", "git push", { type: "user_message", text: "/compact" }],
  ["running", "git -C repo -c key=value push", null],
] as const)("keeps unresolved %s tool risk through %j and %j", (status, command, extra) => {
  const rows = [
    { turnId: "stop", item: { type: "user_message", text: "work" } },
    { turnId: "stop", item: { type: "tool_call", name: "shell", status, detail: { command } } },
    ...(extra ? [{ item: extra }] : []),
  ];
  expect(detectUnsettledHighRiskTool(rows, "stop").blocked).toBe(true);
});

test.each([
  "Done.\n\n⚠ Cannot run e2e tests...",
  "Build succeeded.\n\n⚠ Could not download optional font due to network error.",
])("does not treat a closing caveat as a provider diagnostic: %s", text => {
  expect(classify(text)).toMatchObject({ ignore: true });
});

test("retries failed persistence without repeating a delivered push", async () => {
  const pushes: string[] = [];
  const reporter = createFailureReporter({ notifications: {
    send: async ({ body }: { body: string }) => { pushes.push(body); },
  } } as never);
  let stored: Record<string, unknown> | undefined;
  let down = true;
  const paseo = { agents: { ref: () => ({
    refresh: async () => ({ agent: { id: "worker", parentAgentId: null } }),
    async setMetadata(patch: Record<string, unknown>) {
      if (down) throw new Error("offline");
      stored = patch;
    },
  }) } } as never;
  const notify = (turn: string) => reporter.reportFailure({ id: "worker" }, turn, "interrupted", paseo, { notifyDirectly: true });
  try {
    expect(await notify("one")).toBe(false);
    expect(await notify("one")).toBe(false);
    down = false;
    expect(await notify("one")).toBe(true);
    expect(stored?.[LAST_ERROR_METADATA_KEY]).toMatchObject({ notifiedDirectly: true });
    expect(await notify("two")).toBe(true);
    expect(pushes).toHaveLength(2);
  } finally { reporter.dispose?.(); }
});

test("a delayed earlier failure cannot overwrite a later one", async () => {
  const reporter = createFailureReporter({} as never);
  let latest: unknown;
  const slow = Promise.withResolvers<void>();
  const writing = Promise.withResolvers<void>();
  const paseo = { agents: { ref: () => ({
    refresh: async () => ({ agent: { id: "worker", parentAgentId: null } }),
    async setMetadata(patch: Record<string, { turnId: string }>) {
      const error = patch[LAST_ERROR_METADATA_KEY];
      if (error.turnId === "one") {
        writing.resolve();
        await slow.promise;
      }
      latest = error;
    },
  }) } } as never;
  const report = (turn: string) => reporter.reportFailure({ id: "worker" }, turn, turn, paseo);
  const first = report("one");
  await writing.promise;
  const last = report("two");
  await Bun.sleep(0);
  slow.resolve();
  await Promise.all([first, last]);
  expect(latest).toMatchObject({ turnId: "two" });
  reporter.dispose?.();
});

test("hidden policy failures require actual owner delivery and never use a remote parent's local namesake", async () => {
  const child = { id: "child", workspaceId: "workspace", background: true,
    labels: { "paseo.parent-agent-id": "owner", "paseo.parent-server-id": "remote" } };
  const deliveries: string[] = [];
  const metadata: Record<string, unknown> = {};
  let offline = true;
  const reporter = createFailureReporter({ notifications: {
    send: async () => ({ status: "rate_limited" }),
  } } as never, { maxRetries: 0 });
  const agents = (host: string) => ({ ref: (id: string) => ({
    refresh: async () => ({ agent: { id, workspaceId: "workspace", metadata } }),
    send: async () => { deliveries.push(host + "/" + id); },
    setMetadata: async (patch: Record<string, unknown>) => Object.assign(metadata, patch),
  }) });
  const paseo = { agents: agents("local"), hosts: {
    list: async () => ({ self: { serverId: "local" } }),
    client: async () => offline ? null : { agents: agents("remote"), dispose: async () => {} },
  } } as never;
  const report = () => reporter.reportFailure(child, "turn", "review blocked", paseo, {
    retrySummary: { disposition: "non_retryable", policyReason: "family lock", category: "non_retryable",
      attempts: 0, maxAttempts: 2, history: [] },
  });
  try {
    expect(await report()).toBe(false);
    expect(deliveries).toEqual([]);
    offline = false;
    expect(await report()).toBe(true);
    expect(deliveries).toEqual(["remote/owner"]);
    expect(metadata[LAST_ERROR_METADATA_KEY]).toMatchObject({ notifiedDirectly: true });
  } finally {
    reporter.dispose?.();
  }
});

test("cancel and triggerNow with a short-lived ctx.paseo keep rescheduled error-retry timers on persistent servicePaseo", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sr-er-cancel-iso-"));
  let now = Date.parse("2026-12-30T10:00:00Z");
  let failOnce = true;
  const sends: string[] = [];
  const delivered = Promise.withResolvers<void>();
  const agents = new Map<string, Record<string, unknown>>([
    [
      "agent-c1",
      {
        id: "agent-c1",
        workspaceId: "ws-1",
        provider: "codex",
        model: "gpt-6.3-astra",
        status: "idle",
        cwd: "/tmp/repo",
        title: "Retry 1",
        archivedAt: null,
        lastUserMessageAt: new Date(now - 20_000).toISOString(),
        metadata: {
          [ERROR_RETRY_METADATA_KEY]: {
            jobId: "er-1",
            status: "waiting",
            category: "upstream_transient",
            provider: "codex",
            model: "gpt-6.3-astra",
            stoppedAt: new Date(now - 10_000).toISOString(),
            dueAt: new Date(now + 60_000).toISOString(),
            baseline: new Date(now - 20_000).toISOString(),
            lastSentAt: null,
            attempts: 0,
            maxAttempts: 3,
            reasonMessage: "503",
            statusNote: null,
            stopTurnId: "t-1",
            history: [],
          },
        },
        labels: {},
      },
    ],
    [
      "agent-c2",
      {
        id: "agent-c2",
        workspaceId: "ws-1",
        provider: "codex",
        model: "gpt-6.3-astra",
        status: "idle",
        cwd: "/tmp/repo",
        title: "Retry 2",
        archivedAt: null,
        lastUserMessageAt: new Date(now - 20_000).toISOString(),
        metadata: {
          [ERROR_RETRY_METADATA_KEY]: {
            jobId: "er-2",
            status: "waiting",
            category: "upstream_transient",
            provider: "codex",
            model: "gpt-6.3-astra",
            stoppedAt: new Date(now - 10_000).toISOString(),
            dueAt: new Date(now + 60_000).toISOString(),
            baseline: new Date(now - 20_000).toISOString(),
            lastSentAt: null,
            attempts: 0,
            maxAttempts: 3,
            reasonMessage: "503",
            statusNote: null,
            stopTurnId: "t-2",
            history: [],
          },
        },
        labels: {},
      },
    ],
  ]);

  const makePaseo = (closedRef: { closed: boolean }, tag: string) => ({
    hosts: { list: async () => ({ self: { serverId: "srv-1" } }) },
    workspaces: {
      ref: (id: string) => ({
        refresh: async () => {
          if (closedRef.closed) throw new Error(`${tag} closed`);
          return { id, background: false, archivedAt: null };
        },
      }),
    },
    agents: {
      list: async () => {
        if (closedRef.closed) throw new Error(`${tag} closed`);
        return {
          entries: Array.from(agents.values()).map((agent) => ({ agent })),
          pageInfo: { hasMore: false, nextCursor: null },
        };
      },
      ref: (id: string) => ({
        refresh: async () => {
          if (closedRef.closed) throw new Error(`${tag} closed`);
          const agent = agents.get(id);
          return agent ? { agent: { ...agent, metadata: { ...(agent.metadata as Record<string, unknown>) } } } : null;
        },
        setMetadata: async (patch: Record<string, unknown>) => {
          if (closedRef.closed) throw new Error(`${tag} closed`);
          const agent = agents.get(id);
          if (!agent) return;
          const next = { ...(agent.metadata as Record<string, unknown>) };
          for (const [k, v] of Object.entries(patch)) {
            if (v === null) delete next[k];
            else next[k] = v;
          }
          agent.metadata = next;
        },
        send: async (_text: string, opts?: { messageId?: string }) => {
          if (closedRef.closed) throw new Error(`${tag} closed`);
          if (failOnce) {
            failOnce = false;
            throw new Error("transient send failure");
          }
          sends.push(`${tag}:${id}:${opts?.messageId ?? ""}`);
          delivered.resolve();
        },
        timeline: {
          refetch: async () => {
            if (closedRef.closed) throw new Error(`${tag} closed`);
            return { entries: [], gap: false };
          },
        },
      }),
    },
  });

  const persistentPaseo = makePaseo({ closed: false }, "service");
  const rpcClosed = { closed: false };
  const shortLivedRpcPaseo = makePaseo(rpcClosed, "rpc");
  const coord = new ErrorRetryCoordinator(createFailureReporter({} as never), {
    indexPath: join(dir, "er-index.json"),
    legacyIndexPath: join(dir, "er-legacy.json"),
    now: () => now,
    isEnabled: () => true,
    isSettingsUsable: () => true,
    backoffMs: [60, 60, 60],
    jitterMaxMs: 0,
    checkDiskFreeBytes: async () => 10_000_000_000,
    persistentPaseo: persistentPaseo as never,
  });

  try {
    await coord.recover(persistentPaseo as never);
    const canceled = await coord.cancel(
      { agentId: "agent-c1", jobId: "er-1" },
      shortLivedRpcPaseo as never,
    );
    expect(canceled.canceled).toBe(true);

    // Trigger agent-c2 on short-lived RPC handle; first send fails and reschedules timer -> then RPC closes.
    const trig = await coord.triggerNow(
      { agentId: "agent-c2", jobId: "er-2" },
      shortLivedRpcPaseo as never,
    );
    rpcClosed.closed = true;
    expect(trig.triggered).toBe(false);

    // Rescheduled timer MUST fire using persistentPaseo (not the closed shortLivedRpcPaseo).
    now += 100;
    await delivered.promise;
    expect(sends).toHaveLength(1);
    expect(sends[0]).toStartWith("service:agent-c2:");
  } finally {
    coord.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});
