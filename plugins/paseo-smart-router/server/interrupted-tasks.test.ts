import { afterEach, describe, expect, jest, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { FailureReporter } from "./failure-reporter";
import { SmartRouterUsageCache } from "./usage-cache";
import { InterruptedTasksCoordinator } from "./interrupted-tasks";
import { checkAgentEligibility } from "../shared/auto-resume";
import { hasPendingUserInput, ERROR_RETRY_METADATA_KEY, errorRetrySummarySchema } from "../shared/error-retry";
import {
  DISMISSED_CARD_METADATA_KEY,
  ERROR_ACK_AT_METADATA_KEY,
  INTERRUPTED_TASK_RECOVERY_METADATA_KEY,
  readInterruptedTaskRecoveryChain,
  PENDING_CARD_METADATA_KEY,
  PENDING_CARDS_METADATA_KEY,
  PENDING_CARDS_SYNC_METADATA_KEY,
  SMART_ROUTER_NO_CREDITS_BURN_METADATA_KEY,
} from "../shared/route-metadata";
import { DEFAULT_SMART_ROUTER_CONFIG, type SmartRouterConfig } from "../shared/settings";

type Paseo = PluginHandlerContext["paseo"];

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {});
  }
});

interface MockAgentState {
  id: string;
  workspaceId: string | null;
  provider: string;
  model: string | null;
  title: string;
  cwd: string;
  status: string;
  activeTurn: boolean;
  background: boolean;
  internal: boolean;
  archivedAt: string | null;
  lastUserMessageAt: string | null;
  attentionReason: string | null;
  attentionTimestamp: string | null;
  pendingPermissions: unknown[];
  persistence: { sessionId?: string } | null;
  labels: Record<string, string>;
  metadata: Record<string, unknown>;
}

function makeHarness(overrides: Partial<MockAgentState> = {}, timelineEntries: unknown[] = [
  { turnId: "first", timestamp: "2026-12-25T14:00:00Z", item: { type: "user_message", text: "work" } },
]) {
  const state: MockAgentState = {
    id: "ag-1",
    workspaceId: "ws-1",
    provider: "antigravity",
    model: "gemini-4-neon",
    title: "Test task",
    cwd: "/tmp/work",
    status: "idle",
    activeTurn: false,
    background: false,
    internal: false,
    archivedAt: null,
    lastUserMessageAt: "2026-12-25T14:00:00.000Z",
    attentionReason: null,
    attentionTimestamp: null,
    pendingPermissions: [],
    persistence: { sessionId: "native-sess-1" },
    labels: {},
    metadata: {},
    ...overrides,
  };
  const sent: Array<{ text: string; options?: Record<string, unknown> }> = [];
  const reported: Array<{
    agentId: string;
    message: string;
    options?: Record<string, unknown>;
  }> = [];
  let reportSucceeds = true;
  let sendThrows: Error | null = null;
  let timeline = [...timelineEntries];
  let timelineUnavailable = false;
  let loseTailAfterReserve = false;

  const reporter: FailureReporter = {
    async reportFailure(agent, _turnId, message, _paseo, options) {
      reported.push({ agentId: agent.id, message, options: options as Record<string, unknown> });
      return reportSucceeds;
    },
  };

  const paseo = {
    agents: {
      ref(id: string) {
        return {
          async refresh() {
            if (id !== state.id) return null;
            return { agent: { ...state, metadata: { ...state.metadata } } };
          },
          async setMetadata(patch: Record<string, unknown>) {
            for (const [k, v] of Object.entries(patch)) {
              if (v === null) delete state.metadata[k];
              else state.metadata[k] = v;
              if (loseTailAfterReserve && k === INTERRUPTED_TASK_RECOVERY_METADATA_KEY && v) {
                timelineUnavailable = true;
              }
            }
          },
          async send(text: string, options?: Record<string, unknown>) {
            if (sendThrows) throw sendThrows;
            sent.push({ text, options });
            state.status = "running";
            state.activeTurn = true;
            // Match Paseo agent-manager.js:6217-6222 updating lastUserMessageAt & whole-turn tail on synthetic sends
            const ts = new Date().toISOString();
            state.lastUserMessageAt = ts;
            timeline = [
              {
                turnId: `t-synth-${sent.length}`,
                timestamp: ts,
                item: { type: "user_message", text, messageId: options?.messageId as string },
              },
            ];
          },
          timeline: {
            async refetch() {
              if (timelineUnavailable) throw new Error("timeline offline");
              return { entries: structuredClone(timeline) };
            },
          },
        };
      },
      async list() {
        return { entries: [] };
      },
    },
    workspaces: {
      ref() {
        return {
          async refresh() {
            return { id: state.workspaceId ?? "ws-1", background: false };
          },
        };
      },
    },
  } as unknown as Paseo;

  return {
    state,
    sent,
    reported,
    reporter,
    paseo,
    replaceTimeline(entries: unknown[]) { timeline = entries; },
    failAfterReserve() { loseTailAfterReserve = true; },
    failTimeline() { timelineUnavailable = true; },
    setReportSucceeds(v: boolean) {
      reportSucceeds = v;
    },
    setSendThrows(err: Error | null) {
      sendThrows = err;
    },
  };
}

async function writeBreadcrumb(
  dir: string,
  filename: string,
  payload: Record<string, unknown>,
): Promise<void> {
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, filename), JSON.stringify(payload));
}

describe("InterruptedTasksCoordinator (H1-H5, M4-M5)", () => {
  test("H4: safe interrupted background task auto-wakes ONCE per real user turn, and a second interrupt escalates to inbox without infinite loop", async () => {
    const dir = await makeTempDir("it-h4-");
    const h = makeHarness({}, [
      {
        turnId: "t1",
        timestamp: "2026-12-25T14:00:00.000Z",
        item: { type: "user_message", text: "Run QA", messageId: "user-msg-1" },
      },
    ]);
    const coord = new InterruptedTasksCoordinator(h.reporter, {
      dir,
      settleDelayMs: 0,
      nowMs: () => Date.parse("2026-12-25T15:44:00.000Z"),
      diskFreeBytes: async () => 50 * 1024 * 1024 * 1024,
      getConfig: () => DEFAULT_SMART_ROUTER_CONFIG,
      isSettingsUsable: () => true,
    });

    await writeBreadcrumb(dir, "1-ag-1-a.json", {
      version: 1,
      eventId: "ev-1",
      agentId: "ag-1",
      sessionId: "native-sess-1",
      occurredAt: "2026-12-25T15:43:54.000Z",
      reason: "session_close",
      commands: [{ toolCallId: "c1", label: "bun capture.mjs", highRisk: false, missingCommand: false, startedAt: 1 }],
    });
    await coord.scan(h.paseo);

    expect(h.sent.length).toBe(1);
    expect(h.sent[0]!.text).toContain("（bun）");
    expect(h.sent[0]!.text).not.toContain("capture.mjs");
    expect(h.reported.length).toBe(0);
    expect(h.state.metadata[INTERRUPTED_TASK_RECOVERY_METADATA_KEY]).toBeDefined();
    expect(await readdir(dir)).toEqual([]);

    // Simulate the auto-wake completing normally (status=idle), then hanging and getting killed AGAIN
    h.state.status = "idle";
    h.state.activeTurn = false;
    await writeBreadcrumb(dir, "2-ag-1-b.json", {
      version: 1,
      eventId: "ev-2",
      agentId: "ag-1",
      sessionId: "native-sess-1",
      occurredAt: "2026-12-25T16:45:00.000Z",
      reason: "session_close",
      commands: [{ toolCallId: "c2", label: "bun capture.mjs", highRisk: false, missingCommand: false, startedAt: 2 }],
    });
    const coord2 = new InterruptedTasksCoordinator(h.reporter, {
      dir,
      settleDelayMs: 0,
      nowMs: () => Date.parse("2026-12-25T16:45:05.000Z"),
      diskFreeBytes: async () => 50 * 1024 * 1024 * 1024,
      getConfig: () => DEFAULT_SMART_ROUTER_CONFIG,
      isSettingsUsable: () => true,
    });
    await coord2.scan(h.paseo);

    // Must NOT auto-wake a second time even after synthetic recovery updated lastUserMessageAt & tail page (H1)
    expect(h.sent.length).toBe(1);
    expect(h.reported.length).toBe(1);
    expect(h.reported[0]!.options?.notifyDirectly).toBe(true);
    expect((h.reported[0]!.options?.retrySummary as { disposition?: string })?.disposition).toBe("exhausted");
    expect((h.reported[0]!.options?.retrySummary as { category?: string })?.category).toBe("process_exit");
  });

  test("H4/H5/H6/H7/M1: noCreditsBurn fails closed, stale disabled retry never swallows high-risk alert, failed send+report retries alert idempotently with clamped summary, and auto-resume shares multi-card guard", async () => {
    const dir = await makeTempDir("it-invariants-");
    // 1. H7: auto-resume eligibility rejects multi-card pendingCards (A pending, B dismissed legacy mirror) + unknown status
    const multiCardMeta = {
      [PENDING_CARDS_METADATA_KEY]: [
        { cardId: "card-a", createdAt: "2026-12-25T14:00:00.000Z", status: "pending" },
        { cardId: "card-b", createdAt: "2026-12-25T14:05:00.000Z", status: "pending" },
      ],
      [PENDING_CARDS_SYNC_METADATA_KEY]: { mirrorCardId: "card-b" },
      [PENDING_CARD_METADATA_KEY]: { cardId: "card-b", status: "dismissed" },
      [DISMISSED_CARD_METADATA_KEY]: { cardId: "card-b", status: "dismissed" },
    };
    expect(checkAgentEligibility({ agent: { provider: "antigravity", metadata: multiCardMeta }, workspaceBackground: false }).eligible).toBe(false);
    const unknownStatusMeta = {
      [PENDING_CARDS_METADATA_KEY]: [{ cardId: "card-x", createdAt: "2026-12-25T14:00:00.000Z", status: "draft_unknown" }],
    };
    expect(checkAgentEligibility({ agent: { provider: "antigravity", metadata: unknownStatusMeta }, workspaceBackground: false }).eligible).toBe(false);

    // 2. H4: noCreditsBurn metadata without usageCache fails closed (no auto-wake; escalates alert)
    const hStrict = makeHarness({ metadata: { [SMART_ROUTER_NO_CREDITS_BURN_METADATA_KEY]: true } });
    const cStrict = new InterruptedTasksCoordinator(hStrict.reporter, {
      dir,
      settleDelayMs: 0,
      nowMs: () => Date.parse("2026-12-25T15:44:00.000Z"),
      diskFreeBytes: async () => 50 * 1024 * 1024 * 1024,
      getConfig: () => DEFAULT_SMART_ROUTER_CONFIG,
      isSettingsUsable: () => true,
    });
    await writeBreadcrumb(dir, "1-strict.json", {
      version: 1, eventId: "ev-strict", agentId: "ag-1", sessionId: "s1",
      occurredAt: "2026-12-25T15:43:54.000Z", reason: "session_close",
      commands: [{ toolCallId: "c1", label: "bun test", highRisk: false, startedAt: 1 }],
    });
    await cStrict.scan(hStrict.paseo);
    expect(hStrict.sent.length).toBe(0);
    expect(hStrict.reported.length).toBe(1);

    // 3. H5: disabled errorRetry + stale waiting job must NEVER silently drop a high-risk interrupt
    const hStale = makeHarness({
      metadata: {
        [ERROR_RETRY_METADATA_KEY]: {
          jobId: "stale-1", provider: "antigravity", model: "gemini-4-neon", category: "process_exit",
          reasonMessage: "old", stoppedAt: "2026-12-25T13:00:00.000Z", dueAt: "2026-12-25T13:01:00.000Z",
          baseline: null, attempts: 0, maxAttempts: 2, lastSentAt: null, status: "waiting", statusNote: null, history: [],
        },
      },
    });
    const cDisabled = new InterruptedTasksCoordinator(hStale.reporter, {
      dir,
      settleDelayMs: 0,
      nowMs: () => Date.parse("2026-12-25T15:44:00.000Z"),
      diskFreeBytes: async () => 50 * 1024 * 1024 * 1024,
      getConfig: () => ({ ...DEFAULT_SMART_ROUTER_CONFIG, recovery: { ...DEFAULT_SMART_ROUTER_CONFIG.recovery, errorRetryEnabled: false } }),
      isSettingsUsable: () => true,
    });
    await writeBreadcrumb(dir, "2-stale.json", {
      version: 1, eventId: "ev-stale", agentId: "ag-1", sessionId: "s1",
      occurredAt: "2026-12-25T15:43:54.000Z", reason: "session_close",
      anyHighRisk: true,
      commands: [{ toolCallId: "c1", label: "git push", highRisk: true, startedAt: 1 }],
    });
    await cDisabled.scan(hStale.paseo);
    expect(hStale.reported.length).toBe(1);
    expect(hStale.state.metadata[ERROR_RETRY_METADATA_KEY]).toBeUndefined();

    // 4. H6 & M1: send fails with >400-char error AND first reportFailure fails -> retains breadcrumb,
    // next scan escalates WITHOUT double-sending, and RetrySummary passes Ask Inbox schema (<=400 chars)
    const hSendFail = makeHarness();
    hSendFail.setSendThrows(new Error("X".repeat(500)));
    hSendFail.setReportSucceeds(false);
    let clock = Date.parse("2026-12-25T15:44:00.000Z");
    const cRetry = new InterruptedTasksCoordinator(hSendFail.reporter, {
      dir,
      settleDelayMs: 0,
      nowMs: () => clock,
      diskFreeBytes: async () => 50 * 1024 * 1024 * 1024,
      getConfig: () => DEFAULT_SMART_ROUTER_CONFIG,
      isSettingsUsable: () => true,
    });
    await writeBreadcrumb(dir, "3-sendfail.json", {
      version: 1, eventId: "ev-sendfail", agentId: "ag-1", sessionId: "s1",
      occurredAt: "2026-12-25T15:43:54.000Z", reason: "session_close",
      commands: [{ toolCallId: "c1", label: "bun test", highRisk: false, startedAt: 1 }],
    });
    jest.useFakeTimers({ now: clock });
    const scans = spyOn(cRetry, "scan");
    try {
      await cRetry.scan(hSendFail.paseo);
      expect(hSendFail.reported.length).toBe(1);
      expect(await readdir(dir)).toContain("3-sendfail.json");

      hSendFail.setReportSucceeds(true);
      hSendFail.setSendThrows(null);
      clock += 1_999;
      await jest.advanceTimersByTimeAsync(1_999);
      expect(scans).toHaveBeenCalledTimes(1);
      clock++;
      await jest.advanceTimersByTimeAsync(1);
      expect(scans).toHaveBeenCalledTimes(2);
      await scans.mock.results[1]!.value;
      expect(hSendFail.sent.length).toBe(0);
      expect(hSendFail.reported.length).toBe(2);
      expect(await readdir(dir)).toEqual([]);
      const parsedSummary = errorRetrySummarySchema.safeParse(hSendFail.reported[1]!.options?.retrySummary);
      expect(parsedSummary.success).toBe(true);
    } finally {
      scans.mockRestore();
      cRetry.dispose();
      jest.useRealTimers();
    }
  });

  test("H2: high-risk or missing-command interrupted tasks NEVER auto-wake and always escalate as side_effect_blocked", async () => {
    const dir = await makeTempDir("it-h2-");
    const h = makeHarness();
    const coord = new InterruptedTasksCoordinator(h.reporter, {
      dir,
      settleDelayMs: 0,
      nowMs: () => Date.parse("2026-12-25T15:44:00.000Z"),
      diskFreeBytes: async () => 50 * 1024 * 1024 * 1024,
      getConfig: () => DEFAULT_SMART_ROUTER_CONFIG,
      isSettingsUsable: () => true,
    });

    await writeBreadcrumb(dir, "1-ag-1-risk.json", {
      version: 1,
      eventId: "ev-risk",
      agentId: "ag-1",
      sessionId: "native-sess-1",
      occurredAt: "2026-12-25T15:43:54.000Z",
      reason: "session_close",
      commands: [{ toolCallId: "c1", label: "git push", highRisk: true, missingCommand: false, startedAt: 1 }],
    });
    await coord.scan(h.paseo);

    expect(h.sent.length).toBe(0);
    expect(h.reported.length).toBe(1);
    expect(h.reported[0]!.options?.notifyDirectly).toBe(true);
    expect((h.reported[0]!.options?.retrySummary as { disposition?: string })?.disposition).toBe("side_effect_blocked");
    expect((h.reported[0]!.options?.retrySummary as { category?: string })?.category).toBe("side_effect_blocked");
  });

  test("H3: when errorRetryEnabled is false or provider is paused, still detects interruption and escalates alert instead of silently dropping", async () => {
    const dir = await makeTempDir("it-h3-");
    const h = makeHarness();
    const disabledCfg: SmartRouterConfig = {
      ...DEFAULT_SMART_ROUTER_CONFIG,
      recovery: { ...DEFAULT_SMART_ROUTER_CONFIG.recovery, errorRetryEnabled: false },
    };
    const coord = new InterruptedTasksCoordinator(h.reporter, {
      dir,
      settleDelayMs: 0,
      nowMs: () => Date.parse("2026-12-25T15:44:00.000Z"),
      diskFreeBytes: async () => 50 * 1024 * 1024 * 1024,
      getConfig: () => disabledCfg,
      isSettingsUsable: () => true,
    });

    await writeBreadcrumb(dir, "1-ag-1-off.json", {
      version: 1,
      eventId: "ev-off",
      agentId: "ag-1",
      sessionId: "native-sess-1",
      occurredAt: "2026-12-25T15:43:54.000Z",
      reason: "session_close",
      commands: [{ toolCallId: "c1", label: "bun test", highRisk: false, missingCommand: false, startedAt: 1 }],
    });
    await coord.scan(h.paseo);

    expect(h.sent.length).toBe(0);
    expect(h.reported.length).toBe(1);
    expect(h.reported[0]!.options?.notifyDirectly).toBe(true);
    expect((h.reported[0]!.options?.retrySummary as { disposition?: string })?.disposition).toBe("non_retryable");
  });

  test("H5: multi-card pendingCards with dismissed legacy mirror B blocks auto-wake while card A is still pending", async () => {
    const dir = await makeTempDir("it-h5-");
    const h = makeHarness({
      metadata: {
        [PENDING_CARDS_METADATA_KEY]: [
          { cardId: "card-a", createdAt: "2026-12-25T14:00:00.000Z", status: "pending" },
          { cardId: "card-b", createdAt: "2026-12-25T14:05:00.000Z", status: "pending" },
        ],
        [PENDING_CARDS_SYNC_METADATA_KEY]: { mirrorCardId: "card-b" },
        [PENDING_CARD_METADATA_KEY]: { cardId: "card-b", status: "dismissed" },
        [DISMISSED_CARD_METADATA_KEY]: { cardId: "card-b", status: "dismissed" },
      },
    });
    const coord = new InterruptedTasksCoordinator(h.reporter, {
      dir,
      settleDelayMs: 0,
      nowMs: () => Date.parse("2026-12-25T15:44:00.000Z"),
      diskFreeBytes: async () => 50 * 1024 * 1024 * 1024,
      getConfig: () => DEFAULT_SMART_ROUTER_CONFIG,
      isSettingsUsable: () => true,
    });

    await writeBreadcrumb(dir, "1-ag-1-card.json", {
      version: 1,
      eventId: "ev-card",
      agentId: "ag-1",
      sessionId: "native-sess-1",
      occurredAt: "2026-12-25T15:43:54.000Z",
      reason: "session_close",
      commands: [{ toolCallId: "c1", label: "bun test", highRisk: false, missingCommand: false, startedAt: 1 }],
    });
    await coord.scan(h.paseo);

    expect(h.sent.length).toBe(0);
    expect(h.reported.length).toBe(1);
    expect(h.reported[0]!.options?.notifyDirectly).toBe(true);
  });

  test("resumable closed session with persistence.sessionId recovers; user-taken-over or acked session discards silently; failed reportFailure retains breadcrumb", async () => {
    const dir = await makeTempDir("it-edge-");
    // 1. Closed but resumable (persistence.sessionId present) -> recovers!
    const hClosed = makeHarness({ status: "closed", persistence: { sessionId: "native-1" } });
    const c1 = new InterruptedTasksCoordinator(hClosed.reporter, {
      dir,
      settleDelayMs: 0,
      nowMs: () => Date.parse("2026-12-25T15:44:00.000Z"),
      diskFreeBytes: async () => 50 * 1024 * 1024 * 1024,
      getConfig: () => DEFAULT_SMART_ROUTER_CONFIG,
      isSettingsUsable: () => true,
    });
    await writeBreadcrumb(dir, "1-closed.json", {
      version: 1,
      eventId: "ev-closed",
      agentId: "ag-1",
      sessionId: "native-1",
      occurredAt: "2026-12-25T15:43:54.000Z",
      reason: "session_close",
      commands: [{ toolCallId: "c1", label: "bun test", highRisk: false, missingCommand: false, startedAt: 1 }],
    });
    await c1.scan(hClosed.paseo);
    expect(hClosed.sent.length).toBe(1);

    // 2. User already sent a newer message -> discard silently
    const hUser = makeHarness({ lastUserMessageAt: "2026-12-25T15:56:18.000Z" });
    await writeBreadcrumb(dir, "2-user.json", {
      version: 1,
      eventId: "ev-user",
      agentId: "ag-1",
      sessionId: "native-1",
      occurredAt: "2026-12-25T15:43:54.000Z",
      reason: "session_close",
      commands: [{ toolCallId: "c1", label: "bun test", highRisk: false, missingCommand: false, startedAt: 1 }],
    });
    await c1.scan(hUser.paseo);
    expect(hUser.sent.length).toBe(0);
    expect(hUser.reported.length).toBe(0);
    expect(await readdir(dir)).toEqual([]);

    // 3. M5: when reportFailure fails to persist metadata, breadcrumb is retained rather than silently deleted
    const hFail = makeHarness({
      metadata: { [ERROR_ACK_AT_METADATA_KEY]: "2026-12-25T14:00:00.000Z" },
    });
    hFail.setReportSucceeds(false);
    const cFail = new InterruptedTasksCoordinator(hFail.reporter, {
      dir,
      settleDelayMs: 0,
      nowMs: () => Date.parse("2026-12-25T15:44:00.000Z"),
      diskFreeBytes: async () => 50 * 1024 * 1024 * 1024,
      getConfig: () => ({
        ...DEFAULT_SMART_ROUTER_CONFIG,
        recovery: { ...DEFAULT_SMART_ROUTER_CONFIG.recovery, errorRetryEnabled: false },
      }),
      isSettingsUsable: () => true,
    });
    await writeBreadcrumb(dir, "3-retain.json", {
      version: 1,
      eventId: "ev-retain",
      agentId: "ag-1",
      sessionId: "native-1",
      occurredAt: "2026-12-25T15:43:54.000Z",
      reason: "session_close",
      commands: [{ toolCallId: "c1", label: "git push", highRisk: true, missingCommand: false, startedAt: 1 }],
    });
    await cFail.scan(hFail.paseo);
    expect(hFail.reported.length).toBe(1);
    const remaining = await readdir(dir);
    expect(remaining).toContain("3-retain.json");
    await rm(dir, { recursive: true });
    await cFail.scan(hFail.paseo);
    expect(hFail.reported).toHaveLength(1);
    cFail.dispose();
  });
});

describe("interrupted recovery boundaries", () => {
  const start = Date.parse("2026-12-25T15:00:00Z");
  const user = (messageId: string, offset: number, text = "work") => ({
    turnId: "turn-" + offset, timestamp: new Date(start + offset).toISOString(),
    item: { type: "user_message", text, messageId },
  });
  async function scan(h: ReturnType<typeof makeHarness>, eventId: string, offset: number,
    deps: Partial<ConstructorParameters<typeof InterruptedTasksCoordinator>[1]> = {}) {
    const dir = await makeTempDir("interrupt-");
    const coord = new InterruptedTasksCoordinator(h.reporter, {
      dir, settleDelayMs: 0, nowMs: () => start + offset + 1000,
      diskFreeBytes: async () => 50 * 1024 ** 3, getConfig: () => DEFAULT_SMART_ROUTER_CONFIG,
      isSettingsUsable: () => true, ...deps,
    });
    await writeBreadcrumb(dir, "one.json", {
      version: 1, eventId, agentId: h.state.id, sessionId: h.state.persistence!.sessionId,
      reason: "session_close", occurredAt: new Date(start + offset).toISOString(),
      commands: [{ toolCallId: "call", label: "bun", highRisk: false, missingCommand: false, startedAt: 1 }],
    });
    await coord.scan(h.paseo);
  }

  test("upgrading an oversized persisted chain preserves its exhausted budget", async () => {
    const anchor = "user".repeat(64);
    const h = makeHarness({}, [user(anchor, -1000)]);
    h.state.metadata[INTERRUPTED_TASK_RECOVERY_METADATA_KEY] = {
      chainAnchor: anchor, messageId: "message".repeat(32), lastEventId: "old", attempts: 1,
      maxAttempts: 1, lastTriggeredAt: new Date(start).toISOString(), status: "sent",
    };
    await scan(h, "next", 3000);
    expect([h.sent.length, h.reported.length]).toEqual([0, 1]);
  });

  test.each(["long user", "long event", "compact"])("one wake across reload and %s", async kind => {
    const initial = user(kind === "long user" ? "u".repeat(134) : "user", -1000);
    const h = makeHarness({}, [initial]);
    await scan(h, kind === "long event" ? "e".repeat(96) : "one", 0);
    const first = readInterruptedTaskRecoveryChain(h.state.metadata);
    h.state.status = "idle";
    h.state.activeTurn = false;
    if (kind === "compact") h.replaceTimeline([initial, user("paseo-idle-compact:auto", 2000, "/compact")]);
    await scan(h, "two", 3000);
    expect([h.sent.length, h.reported.length]).toEqual([1, 1]);
    expect(h.reported[0]!.options?.retrySummary).toMatchObject({ disposition: "exhausted", attempts: 1 });
    expect(first).toMatchObject({ status: "sent", attempts: 1, messageId: h.sent[0].options?.messageId });
  });

  test.each(["metered", "unauthenticated", "unavailable", "subscription"])(
    "cold recovery reads %s slot policy", async kind => {
      const h = makeHarness({ provider: "codex", model: "basic" }, [user("start", -1000)]);
      const dir = await makeTempDir("cold-");
      const cache = new SmartRouterUsageCache({
        statePath: join(dir, "state.json"), homeOverride: dir,
        readProviderMetaResult: async () => ({
          readError: kind === "unavailable",
          meta: kind === "unavailable" ? [] : [{
            id: "codex", baseFamily: "codex", enabled: true,
            authStatus: kind === "unauthenticated" ? kind : "authenticated",
            billingMode: kind === "metered" ? kind : "subscription", hasApiKeyEnv: kind === "metered",
          }],
        }),
      });
      try {
        await scan(h, "cold", 0, { usageCache: cache });
        expect([h.sent.length, h.reported.length]).toEqual(kind === "subscription" ? [1, 0] : [0, 1]);
      } finally { cache.dispose(); }
    },
  );

  test("a blocked final check releases the unsent wake and retains its cause on rescan", async () => {
    const h = makeHarness({}, [user("manual", -1000)]);
    h.failAfterReserve();
    h.setReportSucceeds(false);
    await scan(h, "reserve-race", 0);
    expect(h.sent).toHaveLength(0);
    expect(h.state.metadata[INTERRUPTED_TASK_RECOVERY_METADATA_KEY]).toBeUndefined();
    h.setReportSucceeds(true);
    await scan(h, "reserve-race", 0);
    expect(h.reported).toHaveLength(2);
    expect(h.reported[1]!.options?.retrySummary).toMatchObject({ disposition: "side_effect_blocked", attempts: 0 });
  });

  test.each(["takeover", "offline", "late outage"])("refuses to wake on %s", async kind => {
    const h = makeHarness({}, [user("smart-router:auto-resume:one", -1000)]);
    if (kind === "offline") h.failTimeline();
    await scan(h, "race", 0, {
      diskFreeBytes: async () => {
        if (kind === "takeover") {
          const incoming = user("manual", 500);
          h.replaceTimeline([incoming]);
          h.state.lastUserMessageAt = incoming.timestamp;
        } else h.failTimeline();
        return 50 * 1024 ** 3;
      },
    });
    expect(h.sent).toHaveLength(0);
    if (kind === "takeover") expect(h.reported).toHaveLength(0);
  });

  test("reconciled empty question lists supersede stale mirrors in both recovery paths", () => {
    const legacy = { [PENDING_CARD_METADATA_KEY]: { cardId: "old", status: "pending" } };
    const decisions = (metadata: Record<string, unknown>) => {
      const agent = { provider: "codex", metadata };
      return [hasPendingUserInput(agent), !checkAgentEligibility({ agent, workspaceBackground: false }).eligible];
    };
    expect(decisions(legacy)).toEqual([true, true]);
    const unknown = { [PENDING_CARD_METADATA_KEY]: { cardId: "old" } };
    expect(decisions(unknown)).toEqual([true, true]);
    const mirrored = {
      [PENDING_CARDS_METADATA_KEY]: [legacy[PENDING_CARD_METADATA_KEY]],
      [PENDING_CARDS_SYNC_METADATA_KEY]: { mirrorCardId: "old" },
    };
    expect(decisions({ ...mirrored, ...unknown })).toEqual([true, true]);
    expect(decisions({
      ...mirrored, [PENDING_CARD_METADATA_KEY]: { cardId: "new", status: "answered" },
      [DISMISSED_CARD_METADATA_KEY]: { cardId: "old" },
    })).toEqual([false, false]);
    expect(decisions({ ...legacy, [PENDING_CARDS_METADATA_KEY]: [] })).toEqual([false, false]);
  });

  test("non-strict interrupted recovery purges stale CLI credits report when Codex auth disappears on disk", async () => {
    const dir = await makeTempDir("interrupt-credits-logout-");
    const codexDir = join(dir, ".codex");
    await mkdir(codexDir, { recursive: true, mode: 0o700 });
    const h = makeHarness({ provider: "codex", model: "gpt-6.3-astra" }, [user("start", -1000)]);
    const cache = new SmartRouterUsageCache({
      statePath: join(dir, "state.json"),
      homeOverride: dir,
      now: () => start + 1000,
      probeUsage: async () => [
        {
          sourceId: "codex",
          status: "available",
          observedAt: new Date(start).toISOString(),
          planLabel: "prolite",
          authStatus: "authenticated",
          windows: [
            { id: "weekly", label: "Weekly", usedPct: 100, remainingPct: 0, resetsAt: new Date(start + 86_400_000).toISOString(), durationSeconds: 604800 },
            { id: "five_hour", label: "5h", usedPct: 0, remainingPct: 100, resetsAt: new Date(start + 18_000_000).toISOString(), durationSeconds: 18000 },
          ],
          balances: [{ id: "credits", label: "Credits", unit: "credits", remaining: 500 }],
          _accountId: "acct-alpha",
        } as never,
      ],
      readDisabledProviders: async () => new Set(),
      readProviderMetaResult: async () => ({
        readError: false,
        meta: [{
          id: "codex",
          label: "Codex",
          extendsProvider: null,
          baseFamily: "codex",
          enabled: true,
          isCustomProfile: false,
          billingMode: "subscription",
          hasApiKeyEnv: false,
          baseUrlHost: null,
          isolatedHomePath: null,
          authStatus: "authenticated",
          accountLabel: null,
        }],
      }),
    });
    try {
      await cache.refreshUsage(null, { forceRefresh: true });
      // No ~/.codex/auth.json exists on disk; slotAccountIds was only populated from CLI report.
      const cfg: SmartRouterConfig = {
        ...DEFAULT_SMART_ROUTER_CONFIG,
        providerControls: {
          codex: {
            paused: false,
            billingMode: "auto",
            allowCreditsBurn: true,
            creditsKind: "expiring_free",
            creditsExpiresAt: "2026-12-31T23:59:59Z",
            creditsAccountKey: cache.getStableAccountKey("codex")!,
            note: "",
          },
        },
      };
      await scan(h, "credits-logout", 0, {
        usageCache: cache,
        getConfig: () => cfg,
      });
      expect(h.sent).toHaveLength(0);
      expect(h.reported).toHaveLength(1);
    } finally {
      cache.dispose();
    }
  });
});
