import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AUTO_RESUME_METADATA_KEY,
  DELEGATED_STOP_HISTORY_METADATA_KEY,
  ERROR_ACK_AT_METADATA_KEY,
  ERROR_RETRY_METADATA_KEY,
  LAST_ERROR_METADATA_KEY,
  parseLastErrorMetadata,
} from "../shared/route-metadata";
import { parseSmartRouterConfig } from "../shared/settings";
import { AutoResumeCoordinator } from "./auto-resume";
import { CyberPolicyFailoverCoordinator } from "./cyber-policy-failover";
import { ErrorRetryCoordinator } from "./error-retry";
import { PiFallbackCoordinator } from "./pi-fallback";
import { InterruptedTasksCoordinator } from "./interrupted-tasks";
import { createFailureReporter } from "./failure-reporter";

const errors = {
  grant: { message: "Google sign-in ended", code: "invalid_grant" },
  quota: { message: "HTTP 429 too many requests", code: "rate_limit_exceeded" },
  policy: { message: "Request blocked by cyberPolicy", code: "cyberPolicy" },
  retry: { message: "Provider process exited with code 1" },
};

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const dispose of cleanup.splice(0)) await dispose();
});

async function setup(route: keyof typeof errors, mode = "online") {
  const dir = await mkdtemp(join(tmpdir(), "blocked-stop-"));
  const metadata: Record<string, unknown> = {};
  const agent = {
    id: "source", workspaceId: "project-space", provider: route === "grant" ? "omp" : "codex",
    model: route === "grant" ? "google-ai-ultra/gemini-4-neon" : "gpt-6.3-astra",
    cwd: "/work/project", status: "error", attentionReason: "error",
    attentionTimestamp: new Date(Date.now() - 500).toISOString(),
    lastError: errors[route].message, lastUserMessageAt: new Date(Date.now() - 5000).toISOString(),
    metadata, labels: {} as Record<string, string>,
  };
  const manager = {
    id: "lead", title: "Project lead", status: "running",
    metadata: { "bot-identity.id": "project", "bot-identity.primary": true },
  };
  const alerts: string[] = [];
  const deliveries: Array<{ id: string; text: string; messageId: string }> = [];
  const continuations: string[] = [];
  const reporter = createFailureReporter({
    notifications: { send: async ({ body }) => alerts.push(body) },
  } as never);
  let turnId: string | null = "first";
  let evidence = "tool";
  let unavailable = false;
  let failedAck = false;
  const handle = {
    refresh: async () => unavailable ? null : { agent: structuredClone(agent) },
    setMetadata: async patch => {
      if (mode === "ack-timeout" && patch[ERROR_ACK_AT_METADATA_KEY] && !failedAck) {
        failedAck = true;
        throw new Error("transient write failure");
      }
      if (mode === "write-error" && patch[LAST_ERROR_METADATA_KEY]) throw new Error("store unavailable");
      Object.assign(metadata, patch);
    },
    send: async text => continuations.push(text),
    timeline: {
      refetch: async ({ direction }) => ({
        hasOlder: evidence === "compact" && direction === "tail",
        startCursor: "before-compact",
        gap: evidence === "gap",
        entries: mode === "breadcrumb" ? [{ turnId: "first", item: { type: "user_message", text: "start" } }] :
          evidence === "compact" && direction === "tail" ? [
            { turnId: "compact", item: { type: "user_message", text: "/compact" } },
          ] : evidence === "newer" ? [
            { turnId: "next", timestamp: new Date().toISOString(), item: { type: "user_message", text: "later" } },
          ] : evidence === "missing" ? [] : evidence === "other" ? [
          { turnId: "previous", item: { type: "user_message", text: "Earlier task" } },
        ] : [{
          turnId, item: { type: "tool_call", name: "shell", status: "running", callId: "push",
            detail: { command: "git push origin private-branch" } },
        }],
      }),
    },
  };
  const remote = {
    agents: {
      list: async () => ({ entries: mode === "missing" ? [] : [{ agent: manager }] }),
      ref: id => ({
        refresh: async () => id === manager.id ? { agent: manager } : null,
        send: async (text, opts) => {
          if (mode === "lost-source") unavailable = true;
          if (mode === "reject" || unavailable) throw new Error("send failed");
          if (mode === "takeover") {
            agent.lastUserMessageAt = new Date().toISOString();
            metadata[LAST_ERROR_METADATA_KEY] = { turnId: "new", message: "later error", occurredAt: agent.lastUserMessageAt };
          }
          deliveries.push({ id, text, messageId: opts.messageId });
        },
      }),
    },
    dispose: async () => {},
  };
  const paseo = {
    agents: {
      ref: () => handle,
      list: async () => ({ entries: [{ agent }] }),
      subscribe: () => () => {},
    },
    hosts: {
      list: async () => ({ self: { serverId: "origin-host" }, hosts: [
        { serverId: "remote-host", enabled: true, status: mode === "offline" ? "offline" : "online" },
      ] }),
      client: async () => remote,
    },
    workspaces: { ref: () => ({ refresh: async () => ({ background: false }) }) },
  } as never;
  const config = parseSmartRouterConfig({
    botHandoff: { botRules: [{ key: "project", repoNames: ["project"], botMatch: "Project lead" }] },
  });
  const deps = {
    getConfig: () => config, indexPath: join(dir, "index.json"), legacyIndexPath: join(dir, "old.json"),
    probeUsage: async () => [], switchProvider: async () => { continuations.push("switch"); },
  };
  const coordinator = route === "quota" ? new AutoResumeCoordinator(reporter, deps)
    : route === "policy" ? new CyberPolicyFailoverCoordinator(reporter, deps)
    : route === "grant" ? new PiFallbackCoordinator({ ...deps, reporter })
    : new ErrorRetryCoordinator(reporter, deps);
  cleanup.push(async () => {
    if ("dispose" in coordinator) coordinator.dispose();
    reporter.dispose?.();
    await rm(dir, { recursive: true, force: true });
  });
  const stop = (cause = "tool", id: string | null = "first") => {
    turnId = id;
    evidence = cause;
    return coordinator.onTurnAfter({
      agent: agent as never, turnId, outcome: { kind: "failed", error: errors[route] },
    }, paseo);
  };
  return { dir, agent, metadata, stop, alerts, deliveries, continuations, paseo, reporter, config,
    failure: () => parseLastErrorMetadata(metadata[LAST_ERROR_METADATA_KEY]) };
}

for (const route of Object.keys(errors) as (keyof typeof errors)[]) {
  describe(`blocked ${route} stop`, () => {
    test.each(["tool", "missing", "gap", "other", "compact"])("routes %s evidence once per stop without recovery or an Inbox fault", async cause => {
      const h = await setup(route);
      await Promise.all([h.stop(cause), h.stop(cause)]);
      expect(h.deliveries).toHaveLength(1);
      const { text, id, messageId } = h.deliveries[0]!;
      expect(id).toBe("lead");
      for (const value of ["disposition: side_effect_blocked", "只读", "磁盘", "Git", "日志", "外部状态",
        "不可逆", "用户", "agentId", "source", "workspaceId", "project-space", "cwd", h.agent.cwd,
        "serverId", "origin-host", "provider", h.agent.provider, "model", h.agent.model, errors[route].message]) {
        expect(text).toContain(value);
      }
      if (cause === "tool" || cause === "compact") {
        expect(text).toContain("未落盘高风险操作（shell: git push）");
        expect(text).not.toContain("private-branch");
      } else {
        expect(text).toContain("无法核实中断回合的操作记录");
        expect(text).not.toContain("未落盘高风险操作");
      }
      expect(h.metadata[DELEGATED_STOP_HISTORY_METADATA_KEY]).toMatchObject({ stopTurnId: "first" });
      expect(Date.parse(h.metadata[ERROR_ACK_AT_METADATA_KEY] as string)).toBeGreaterThanOrEqual(Date.parse(h.agent.attentionTimestamp));
      expect(h.failure()).toMatchObject({
        turnId: "first", notifiedDirectly: true, occurredAt: h.metadata[ERROR_ACK_AT_METADATA_KEY],
      });
      expect(h.alerts).toHaveLength(0);
      expect(h.continuations).toHaveLength(0);
      expect(h.metadata[AUTO_RESUME_METADATA_KEY]).toBeFalsy();
      expect(h.metadata[ERROR_RETRY_METADATA_KEY]).toBeFalsy();
      await h.stop(cause, "next");
      expect(h.deliveries).toHaveLength(2);
      expect(h.deliveries[1].messageId).not.toBe(messageId);
    });

    test("a late callback cannot acknowledge a newer user turn when the stop is missing", async () => {
      const h = await setup(route);
      await h.stop("newer");
      expect(h.deliveries).toHaveLength(0);
      expect(h.metadata[ERROR_ACK_AT_METADATA_KEY]).toBeUndefined();
      expect(h.continuations).toHaveLength(0);
      expect(h.failure()).toBeNull();
    });

    test.each(["resident", "helper", "missing", "offline", "reject"])("surfaces %s fallback without a success ACK", async mode => {
      const h = await setup(route, mode);
      if (mode === "resident") h.metadata["bot-identity.id"] = "resident";
      if (mode === "helper") h.agent.labels["paseo-bots.helper"] = "true";
      const concrete = mode === "resident" || mode === "reject";
      await h.stop(concrete ? "tool" : "missing");
      expect(h.deliveries).toHaveLength(0);
      expect(h.metadata[ERROR_ACK_AT_METADATA_KEY]).toBeUndefined();
      expect(h.failure()?.failureKind).toBe("error");
      expect(h.failure()?.message).toContain(concrete ? "未落盘高风险操作（shell: git push）" : "无法核实中断回合的操作记录");
      if (!concrete) {
        expect(h.failure()?.retrySummary).not.toMatchObject({ disposition: "side_effect_blocked" });
        expect(JSON.stringify([h.failure(), h.alerts])).not.toContain("未落盘高风险操作");
      }
      if (mode === "helper") expect(h.alerts).toHaveLength(1);
      expect(h.continuations).toHaveLength(0);
    });
  });
}

test("a transient acknowledgement failure retries only the source write", async () => {
  const h = await setup("quota", "ack-timeout");
  await h.stop("gap");
  expect(h.deliveries).toHaveLength(1);
  expect(h.failure()?.notifiedDirectly).toBe(true);
  expect(h.alerts).toHaveLength(0);
  expect(h.metadata[DELEGATED_STOP_HISTORY_METADATA_KEY]).toMatchObject({ stopTurnId: "first" });
  await h.stop("gap");
  expect(h.deliveries).toHaveLength(1);
});

test("an unavailable source after an uncertain send is not proof of a takeover", async () => {
  const h = await setup("retry", "lost-source");
  await h.stop("missing");
  expect(h.failure()?.message).toContain("无法核实中断回合");
  expect(h.metadata[ERROR_ACK_AT_METADATA_KEY]).toBeUndefined();
});

test("a failed Inbox write still pushes the blocked error directly", async () => {
  const h = await setup("retry", "write-error");
  h.metadata["bot-identity.id"] = "resident";
  await h.stop();
  expect(h.alerts[0]).toContain("未落盘高风险操作");
  expect(h.metadata[ERROR_ACK_AT_METADATA_KEY]).toBeUndefined();
});

test("a turnless interruption without timestamps deduplicates repeated callbacks", async () => {
  const h = await setup("retry");
  Object.assign(h.agent, { lastUserMessageAt: null, attentionTimestamp: null });
  await h.stop("missing", null);
  await Bun.sleep(5);
  await h.stop("missing", null);
  expect(h.deliveries).toHaveLength(1);
});

test("a newer turn during delivery keeps its own Inbox error", async () => {
  const h = await setup("quota", "takeover");
  await h.stop();
  expect(h.deliveries).toHaveLength(1);
  expect(h.failure()?.turnId).toBe("new");
  expect(h.metadata[ERROR_ACK_AT_METADATA_KEY]).toBeUndefined();
});

test("a turnless gap uses the observed stop time across duplicates and later interruptions", async () => {
  const h = await setup("retry");
  await h.stop("missing", null);
  await h.stop("missing", null);
  expect(h.deliveries).toHaveLength(1);
  h.agent.attentionTimestamp = new Date(Date.now() + 100).toISOString();
  await h.stop("missing", null);
  expect(h.deliveries).toHaveLength(2);
});

test.each([true, false])("interrupted commands use the same verification path (missing: %s)", async missingCommand => {
  const h = await setup("retry", "breadcrumb");
  const coordinator = new InterruptedTasksCoordinator(h.reporter, {
    dir: h.dir, settleDelayMs: 0, getConfig: () => h.config, isSettingsUsable: () => true,
  });
  cleanup.push(async () => coordinator.dispose());
  await writeFile(join(h.dir, "interrupted.json"), JSON.stringify({
    version: 1, eventId: "interrupt", agentId: h.agent.id, occurredAt: h.agent.attentionTimestamp,
    reason: "session_close",
    commands: [{ toolCallId: "push", label: missingCommand ? "shell" : "git push", highRisk: true, missingCommand }],
  }));
  await coordinator.scan(h.paseo);
  expect(h.deliveries).toHaveLength(1);
  expect(h.deliveries[0].text).toContain(missingCommand ? "后台命令内容未记录" : "未落盘高风险操作（git push）");
  expect(h.continuations).toHaveLength(0);
  expect(h.failure()?.notifiedDirectly).toBe(true);
  expect(await readdir(h.dir)).toEqual([]);
});
