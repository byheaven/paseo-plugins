import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { classifyErrorForRetry, readAgentErrorRetryState } from "../shared/error-retry";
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
    options: { turnId?: string; command?: string; tool?: string; after?: boolean } = {},
  ) => {
    const turnId = options.turnId ?? "turn";
    const tools = options.tool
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
  return { complete, job, retry, sends, alerts, error: () => metadata[LAST_ERROR_METADATA_KEY] };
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
    await h.complete(`\n⚠ ${empty}\n`, { turnId: "retry-1" });
    expect(h.job()).toMatchObject({ attempts: 1, reasonMessage: empty });
    await h.retry();
    expect(h.sends).toHaveLength(2);
    expect(h.alerts).toHaveLength(0);
    await h.complete(`Working...\n⚠ ${missing}\n`, { turnId: "retry-2" });
    expect(h.job()).toBeNull();
    expect(h.error()).toMatchObject({ retrySummary: { disposition: "exhausted", attempts: 2 } });
    expect(h.alerts).toHaveLength(1);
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
    "Authentication failed",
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
    "⚠ The network issue has been resolved.",
    "⚠ When connecting to the server, check the proxy settings.",
    "⚠ If you see a network issue, please try again.",
    "⚠ Check the policy before deployment.",
    "⚠ The error is expected in this example.",
    "⚠ 原文是 `network issue`，已经处理。",
    "⚠ No error occurred.",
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
});
