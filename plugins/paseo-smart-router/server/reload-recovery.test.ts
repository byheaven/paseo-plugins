import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildErrorRetryMessageId } from "../shared/error-retry";
import {
  AUTO_RESUME_METADATA_KEY,
  CODEX_CREDITS_TIER_PROVIDER_KEY,
  DISMISSED_RETRY_METADATA_KEY,
  DISMISSED_STOP_METADATA_KEY,
  ERROR_ACK_AT_METADATA_KEY,
  ERROR_RETRY_METADATA_KEY,
  HANDLED_DISCONNECT_AT_METADATA_KEY,
  LAST_ERROR_METADATA_KEY,
} from "../shared/route-metadata";
import { parseSmartRouterConfig } from "../shared/settings";
import { installRecoveryClock } from "../tests/recovery-clock";
import { SmartRouterUsageCache } from "./usage-cache";
import { CooldownStore } from "./cooldown-store";
import { AutoResumeCoordinator } from "./auto-resume";
import { ErrorRetryCoordinator } from "./error-retry";
import { createFailureReporter } from "./failure-reporter";
import { streamRecoverySnapshots } from "./recovery-feed";
import { createAgentRecoveryLock } from "./recovery-switches";

const NOW = Date.parse("2026-12-14T12:00:00Z");
const at = (offset: number) => new Date(NOW + offset).toISOString();
const message = "Provider connection closed";
const cleanups: (() => Promise<void>)[] = [];
let restoreClock: () => void;

beforeEach(() => {
  restoreClock = installRecoveryClock(NOW);
});

afterEach(async () => {
  try {
    for (const cleanup of cleanups.splice(0)) await cleanup();
  } finally {
    restoreClock();
  }
});

async function advanceAfterRefresh(refreshing: Promise<void>, recovery: Promise<unknown>, ms: number) {
  // A coordinator may still be loading its persisted index when recovery starts.
  await Promise.race([
    refreshing,
    recovery.then(() => { throw new Error("Recovery completed before reading the unavailable provider"); }),
  ]);
  await jest.advanceTimersByTimeAsync(ms);
}

async function setup(options: {
  isEnabled?: () => boolean;
  backoffMs?: number[];
  codexUsage?: number;
  tierUnavailable?: boolean;
  failDirectoryRead?: number;
} = {}) {
  const dir = await mkdtemp(join(tmpdir(), "router-reload-"));
  const metadata: Record<string, unknown> = {};
  const agent = {
    id: "agent",
    provider: options.codexUsage === undefined ? "example" : "codex",
    options: { service_tier: "priority" },
    model: "basic",
    workspaceId: "workspace",
    cwd: dir,
    parentAgentId: null,
    title: "Task",
    labels: {} as Record<string, string>,
    metadata,
    status: "closed",
    archivedAt: null as string | null,
    background: false,
    activeTurn: null as { turnId: string } | null,
    persistence: { sessionId: "session" },
    attentionReason: "error",
    attentionTimestamp: at(-1000),
    lastUserMessageAt: at(-30_000),
    lastError: message,
  };
  const timeline = [
    { turnId: "turn", timestamp: at(-30_000), item: { type: "user_message", text: "work" } },
    {
      turnId: null,
      timestamp: at(-1001),
      item: { type: "assistant_message", text: "[System Error] " + message },
    },
  ] as { turnId: string | null; timestamp: string; item: Record<string, unknown> }[];
  const addRisk = () =>
    timeline.splice(1, 0, {
      turnId: "turn",
      timestamp: at(-2000),
      item: {
        type: "tool_call",
        name: "shell",
        callId: "call",
        status: "running",
        detail: { type: "shell", command: "ssh example.invalid deploy" },
      },
    });
  let unavailable = 0;
  let providerMissing = false;
  let latencyMs = 0;
  let lists = 0;
  let details = 0;
  let duringRead: (() => void) | undefined;
  let onRefresh: (() => void) | undefined;
  let onUnavailableRefresh: (() => void) | undefined;
  let providers: ((event: unknown) => void) | undefined;
  let reports = 0;
  const sends: string[] = [];
  const sentTiers: string[] = [];
  const handle = {
    async refresh() {
      details++;
      if (unavailable-- > 0) {
        onUnavailableRefresh?.();
        if (latencyMs) await Bun.sleep(latencyMs);
        return { agent: { ...agent, persistence: null, providerUnavailable: providerMissing } };
      }
      onRefresh?.();
      return { agent: { ...agent, metadata: { ...metadata } } };
    },
    async setMetadata(patch: Record<string, unknown>) {
      if (patch[LAST_ERROR_METADATA_KEY]) reports++;
      for (const [key, value] of Object.entries(patch)) {
        if (value === null) delete metadata[key];
        else metadata[key] = value;
      }
    },
    async setOptions(patch: Record<string, unknown>) {
      if (options.tierUnavailable) throw new Error("Cannot change tier");
      Object.assign(agent.options, patch);
    },
    async send(text: string) {
      sentTiers.push(agent.options.service_tier);
      sends.push(text);
    },
    timeline: {
      refetch: async () => {
        details++;
        duringRead?.();
        return { entries: timeline, error: null, hasOlder: false };
      },
    },
  };
  const directory = [agent];
  type Watcher = (event: { kind: "upsert"; agent: typeof agent }) => void;
  const watchers = new Set<Watcher>();
  const paseo = {
    agents: {
      ref: () => handle,
      list: async ({ includeBackground, page }: {
        includeBackground: boolean;
        page: { cursor?: string; limit: number };
      }) => {
        lists++;
        if (lists === options.failDirectoryRead) throw new Error("Directory temporarily offline");
        const visible = includeBackground ? directory : directory.filter((a) => !a.background);
        const start = Number(page.cursor ?? 0);
        const end = start + page.limit;
        const entries = visible.slice(start, end).map((agent) => ({ agent }));
        return { entries, pageInfo: { hasMore: end < visible.length, nextCursor: String(end) } };
      },
      subscribe(listener: Watcher) {
        watchers.add(listener);
        return () => watchers.delete(listener);
      },
    },
    providers: {
      subscribe(fn: typeof providers) {
        providers = fn;
        return () => {
          providers = undefined;
        };
      },
    },
    workspaces: {
      ref: () => ({
        async refresh() {
          details++;
          return { background: false };
        },
      }),
    },
    hosts: { list: async () => ({ self: { serverId: "host" } }) },
  } as never;
  const reporter = createFailureReporter({ notifications: { send: async () => {} } } as never);
  const config = parseSmartRouterConfig({
    providerControls: { codex: { allowCreditsBurn: true } },
  });
  const cache = new SmartRouterUsageCache({
    statePath: join(dir, "usage.json"),
    homeOverride: dir,
    readProviderMetaResult: async () => ({ readError: false, meta: [] }),
    readDisabledProviders: async () => new Set(),
    probeUsage: async () => [{
      sourceId: "codex", status: "available", planLabel: "plus",
      windows: [
        { id: "five_hour", label: "5h", usedPct: options.codexUsage, durationSeconds: 18000, resetsAt: at(60000) },
        { id: "weekly", label: "Weekly", usedPct: 10, durationSeconds: 604800, resetsAt: at(3600000) },
      ],
      balances: [{ id: "credits", label: "Credits", remaining: 12, unit: "credits" }],
    }],
  });
  const cooldownStore = new CooldownStore(join(dir, "cooldowns.json"));
  const deps = {
    cooldownStore,
    ...(options.codexUsage === undefined ? {} : { usageCache: cache, getConfig: () => config }),
    ...options,
    jitterMaxMs: 0,
    recoveryLock: createAgentRecoveryLock(),
    legacyIndexPath: join(dir, "legacy"),
    indexPath: join(dir, "retry"),
    checkDiskFreeBytes: async () => 16 * 1024 ** 3,
  };
  const retry = new ErrorRetryCoordinator(reporter, deps);
  const resume = new AutoResumeCoordinator(reporter, {
    ...deps,
    indexPath: join(dir, "resume"),
    ...(options.codexUsage === undefined ? { probeUsage: async () => [] } : {}),
  });
  const event = {
    agent: { ...agent, metadata: {} },
    turnId: "turn",
    outcome: { kind: "failed" as const, error: { message } },
  };
  cleanups.push(async () => {
    cooldownStore.dispose();
    cache.dispose();
    retry.dispose();
    resume.dispose();
    await rm(dir, { recursive: true, force: true });
  });
  return {
    agent,
    directory,
    cooldownStore,
    config,
    timeline,
    metadata,
    cache,
    retry,
    resume,
    event,
    paseo,
    sends,
    sentTiers,
    handle,
    addRisk,
    reports: () => reports,
    lists: () => lists,
    details: () => details,
    publishDirectory() {
      for (const agent of directory) {
        for (const listener of watchers) listener({ kind: "upsert", agent });
      }
    },
    duringRead: (run: () => void) => {
      duringRead = run;
    },
    reload: (count = 1, ready?: () => void, missing = false, latency = 0) => {
      const firstRefresh = Promise.withResolvers<void>();
      unavailable = count;
      onRefresh = ready;
      onUnavailableRefresh = firstRefresh.resolve;
      providerMissing = missing;
      latencyMs = latency;
      return firstRefresh.promise;
    },
    providerStatus: (status: string) =>
      providers?.({ entries: [{ provider: agent.provider, enabled: true, status }] }),
  };
}

describe("provider reload recovery", () => {
  for (const path of ["retry", "resume"]) {
    for (const [used, tierUnavailable, expected] of [
      [100, false, ["default"]],
      [15, true, ["priority"]],
      [100, true, []],
    ] as const) {
      test(`Codex ${path} checks the tier before sending at ${used}% usage (tier unavailable: ${tierUnavailable})`, async () => {
        const f = await setup({ codexUsage: used, tierUnavailable });
        await f.retry.onTurnAfter(f.event, f.paseo);
        const job = f.retry.snapshot().entries[0]!.state;
        if (path === "retry") {
          await f.retry.triggerNow({ agentId: f.agent.id, jobId: job.jobId }, f.paseo);
        } else {
          await f.retry.cancel({ agentId: f.agent.id, jobId: job.jobId }, f.paseo);
          f.metadata[AUTO_RESUME_METADATA_KEY] = {
            ...job, jobId: "resume", dueAt: at(-1), windowId: null, windowLabel: null,
            resetAt: null, verifyChecks: 0,
          };
          await f.resume.recover(f.paseo);
          await f.resume.tick(f.paseo);
        }
        expect(f.sentTiers).toEqual(expected);
      });
    }
  }

  for (const tierUnavailable of [true, false]) {
    test(`recovery sends after reset even if restoring Fast is unsupported (tier unavailable: ${tierUnavailable})`, async () => {
      const options = { codexUsage: 100, tierUnavailable: false };
      const f = await setup(options);
      await f.retry.onTurnAfter(f.event, f.paseo);
      const job = f.retry.snapshot().entries[0]!.state;
      await f.retry.triggerNow({ agentId: f.agent.id, jobId: job.jobId }, f.paseo);
      expect(f.metadata[CODEX_CREDITS_TIER_PROVIDER_KEY]).toBe("codex");
      options.codexUsage = 0;
      options.tierUnavailable = tierUnavailable;
      f.metadata[AUTO_RESUME_METADATA_KEY] = {
        ...job, jobId: "reset", dueAt: at(-1), windowId: null, windowLabel: null,
        resetAt: null, verifyChecks: 0,
      };
      await f.resume.recover(f.paseo);
      await f.resume.tick(f.paseo);
      expect(f.sentTiers).toEqual(["default", tierUnavailable ? "default" : "priority"]);
      expect(f.metadata[CODEX_CREDITS_TIER_PROVIDER_KEY]).toBeUndefined();
    });
  }

  test("ordinary snapshots avoid per-session reads and reconnect still discovers a last-page disconnect", async () => {
    const f = await setup();
    f.agent.attentionReason = "finished";
    f.directory.unshift(...Array.from({ length: 99 }, (_, i) => ({
      ...f.agent, id: String(i), metadata: {},
    })));
    await Promise.all([f.resume.recover(f.paseo), f.retry.recover(f.paseo)]);
    expect(f.retry.snapshot().entries).toHaveLength(0);
    expect([f.lists(), f.details()]).toEqual([2, 0]);
    f.agent.title = "Updated";
    f.publishDirectory();
    await jest.advanceTimersByTimeAsync(0);
    expect([f.lists(), f.details()]).toEqual([2, 0]);
    f.directory.unshift(...Array.from({ length: 145 }, (_, i) => ({
      ...f.agent, id: `new-${i}`, background: i < 113, metadata: {},
    })));
    f.agent.attentionReason = "error";
    await Promise.all([f.resume.recover(f.paseo), f.retry.recover(f.paseo)]);
    expect(f.retry.snapshot().entries[0]?.state.status).toBe("waiting");
    expect(f.lists()).toBe(5);
    expect(f.details()).toBeGreaterThan(0);
    f.agent.title = "Renamed";
    const updated = new Promise<void>((resolve) => {
      const stop = f.retry.subscribe(() => {
        stop();
        resolve();
      });
    });
    f.publishDirectory();
    await updated;
    expect(f.retry.snapshot().entries[0]?.title).toBe("Renamed");
  });

  test("a cancellation during the first push reaches the same subscriber", async () => {
    const f = await setup();
    await f.retry.recover(f.paseo);
    const completed = new AbortController();
    const delivered: string[][] = [];
    await streamRecoverySnapshots(f.retry, {
      signal: AbortSignal.any([completed.signal, AbortSignal.timeout(1_000)]),
      async push({ entries }) {
        delivered.push(entries.map((entry) => entry.agentId));
        if (delivered.length === 1) {
          await f.retry.cancel({ agentId: f.agent.id, jobId: entries[0]!.state.jobId }, f.paseo);
        } else {
          completed.abort();
        }
      },
    });
    expect(delivered).toEqual([[f.agent.id], []]);
  });

  test("a failed second page cannot mark cold discovery complete", async () => {
    const f = await setup({ failDirectoryRead: 2 });
    await f.retry.onTurnAfter(f.event, f.paseo);
    const job = f.retry.snapshot().entries[0]!.state;
    await f.retry.cancel({ agentId: f.agent.id, jobId: job.jobId }, f.paseo);
    f.metadata[AUTO_RESUME_METADATA_KEY] = {
      ...job, jobId: "resume", windowId: null, windowLabel: null, resetAt: null, verifyChecks: 0,
    };
    f.directory.unshift(...Array.from({ length: 200 }, (_, i) => ({
      ...f.agent, id: String(i), metadata: {}, attentionReason: "finished",
    })));
    await f.resume.recover(f.paseo);
    expect(f.resume.snapshot().entries[0]?.state.jobId).toBe("resume");
  });

  test("an early subscription cannot consume the first enabled recovery scan", async () => {
    let enabled = false;
    const f = await setup({ isEnabled: () => enabled });
    await f.retry.recover(f.paseo);
    expect(f.lists()).toBe(0);
    enabled = true;
    await f.retry.recover(f.paseo);
    expect(f.lists()).toBe(1);
    expect(f.retry.snapshot().entries[0]?.state.status).toBe("waiting");
  });

  test("a due retry survives a full provider outage even without a ready event", async () => {
    const f = await setup({ backoffMs: [5] });
    await f.retry.onTurnAfter(f.event, f.paseo);
    const original = f.retry.snapshot().entries[0]!.state.jobId;
    f.reload(7, undefined, true);
    await jest.advanceTimersByTimeAsync(6_000);
    expect(f.sends).toHaveLength(0);
    expect(f.metadata[ERROR_RETRY_METADATA_KEY]).toMatchObject({ jobId: original, status: "waiting", attempts: 0 });
    await jest.advanceTimersByTimeAsync(2_250);
    expect(f.sends).toHaveLength(1);
    expect(f.metadata[ERROR_RETRY_METADATA_KEY]).toMatchObject({
      jobId: original,
      status: "retrying",
      attempts: 1,
    });
  });

  test("a failed hook waits for session persistence and dispatches once", async () => {
    const f = await setup();
    const refreshing = f.reload(2);
    const failed = f.retry.onTurnAfter(f.event, f.paseo);
    await advanceAfterRefresh(refreshing, failed, 350);
    await failed;
    const job = f.retry.snapshot().entries[0]?.state;
    expect(job?.category).toBe("transport_disconnect");
    const reloading = f.reload();
    const triggered = f.retry.triggerNow({ agentId: f.agent.id, jobId: job!.jobId }, f.paseo);
    await advanceAfterRefresh(reloading, triggered, 100);
    await triggered;
    const transientClose = f.reload();
    const ended = f.retry.onAgentEnded(f.event.agent, f.paseo);
    await advanceAfterRefresh(transientClose, ended, 100);
    await ended;
    expect(f.retry.snapshot().entries[0]?.state.status).toBe("retrying");
    expect(f.sends).toHaveLength(1);
  });

  test("a pending ssh blocks both live retry and a racing sweep", async () => {
    const f = await setup();
    f.addRisk();
    const refreshing = f.reload();
    const sweep = Promise.all([f.retry.onTurnAfter(f.event, f.paseo), f.retry.recover(f.paseo)]);
    await advanceAfterRefresh(refreshing, sweep, 100);
    await sweep;
    await f.retry.recover(f.paseo);
    expect(f.metadata[LAST_ERROR_METADATA_KEY]).toMatchObject({
      turnId: "turn",
      retrySummary: { disposition: "side_effect_blocked" },
    });
    expect(f.reports()).toBe(1);
    expect(f.retry.snapshot().entries).toHaveLength(0);
  });

  test("reconciliation preserves both waiting jobs across a transient close", async () => {
    const f = await setup();
    await f.retry.onTurnAfter(f.event, f.paseo);
    const job = f.retry.snapshot().entries[0]!.state;
    const refreshing = f.reload();
    const ended = f.retry.onAgentEnded(f.event.agent, f.paseo);
    await advanceAfterRefresh(refreshing, ended, 100);
    await ended;
    expect(f.retry.snapshot().entries[0]?.state.jobId).toBe(job.jobId);
    f.metadata[AUTO_RESUME_METADATA_KEY] = {
      ...job,
      jobId: "resume",
      windowId: null,
      windowLabel: null,
      resetAt: null,
      verifyChecks: 0,
    };
    const reloading = f.reload();
    const resumed = f.resume.recover(f.paseo);
    await advanceAfterRefresh(reloading, resumed, 100);
    await resumed;
    expect(f.resume.snapshot().entries[0]?.state.jobId).toBe("resume");
  });

  test("startup catches a native failure without a turn ID on its system row exactly once", async () => {
    const f = await setup();
    await f.retry.recover(f.paseo);
    const job = f.retry.snapshot().entries[0]?.state;
    expect(job?.stopTurnId).toBe("turn");
    await f.retry.recover(f.paseo);
    expect(f.retry.snapshot().entries[0]?.state.jobId).toBe(job!.jobId);
    await f.retry.cancel({ agentId: f.agent.id, jobId: job!.jobId }, f.paseo);
    await f.retry.recover(f.paseo);
    expect(f.metadata[ERROR_RETRY_METADATA_KEY]).toBeUndefined();
  });

  test("only a new disconnect on the actual retry can continue its remaining budget", async () => {
    for (const [attempts, age] of [[1, 10_000], [1, 120_000], [2, 120_000]] as const) {
      const f = await setup();
      await f.retry.onTurnAfter(f.event, f.paseo);
      const job = f.retry.snapshot().entries[0]!.state;
      const sent = at(-age);
      f.metadata[ERROR_RETRY_METADATA_KEY] = {
        ...job,
        attempts,
        status: "retrying",
        stoppedAt: at(-140_000),
        baseline: at(-160_000),
        lastSentAt: sent,
      };
      f.metadata[HANDLED_DISCONNECT_AT_METADATA_KEY] = at(-140_000);
      f.agent.lastUserMessageAt = sent;
      f.timeline[0] = {
        turnId: "retry",
        timestamp: sent,
        item: { type: "user_message", clientMessageId: buildErrorRetryMessageId(job.jobId, attempts) },
      };
      await f.retry.recover(f.paseo);
      await f.retry.recover(f.paseo);
      if (attempts === 1) {
        expect(f.metadata[ERROR_RETRY_METADATA_KEY]).toMatchObject({
          jobId: job.jobId,
          status: "waiting",
          stopTurnId: "retry",
          attempts,
        });
      } else {
        expect(f.metadata[ERROR_RETRY_METADATA_KEY]).toBeUndefined();
        expect(f.metadata[LAST_ERROR_METADATA_KEY]).toMatchObject({
          retrySummary: { disposition: "exhausted", attempts },
        });
        expect(f.reports()).toBe(1);
      }
    }
  });

  test("a provider becoming ready sweeps a missed transport error and respects the risk guard", async () => {
    const f = await setup();
    f.agent.lastError = "";
    await f.retry.recover(f.paseo);
    f.providerStatus("loading");
    f.agent.lastError = "ACP transport closed";
    f.timeline[1]!.item.text = "[System Error] " + f.agent.lastError;
    f.addRisk();
    f.providerStatus("ready");
    f.providerStatus("ready");
    await jest.advanceTimersByTimeAsync(199);
    expect(f.reports()).toBe(0);
    await jest.advanceTimersByTimeAsync(1);
    expect(f.metadata[LAST_ERROR_METADATA_KEY]).toMatchObject({
      retrySummary: { disposition: "side_effect_blocked" },
    });
    expect(f.reports()).toBe(1);
    expect(f.metadata[ERROR_RETRY_METADATA_KEY]).toBeUndefined();
  });

  test("manual takeover while persistence is missing wins over a delayed hook", async () => {
    const f = await setup();
    const refreshing = f.reload(1, () => {
      f.agent.lastUserMessageAt = at(100);
    });
    const failed = f.retry.onTurnAfter(f.event, f.paseo);
    await advanceAfterRefresh(refreshing, failed, 100);
    await failed;
    expect(f.metadata[ERROR_RETRY_METADATA_KEY]).toBeUndefined();
    expect(f.reports()).toBe(0);
  });

  test("a stale list projection is settled before declaring a missed session ended", async () => {
    const f = await setup();
    Object.assign(f.agent, { persistence: null, providerUnavailable: true });
    const refreshing = f.reload(1, () =>
      Object.assign(f.agent, {
        persistence: { sessionId: "session" },
        providerUnavailable: false,
      }),
    );
    const recovered = f.retry.recover(f.paseo);
    await advanceAfterRefresh(refreshing, recovered, 100);
    await recovered;
    expect(f.retry.snapshot().entries[0]?.state.category).toBe("transport_disconnect");
  });

  test("a manual reply during the timeline read prevents recovery", async () => {
    const f = await setup();
    f.duringRead(() => {
      f.agent.lastUserMessageAt = at(-20);
    });
    await f.retry.recover(f.paseo);
    expect(f.metadata[ERROR_RETRY_METADATA_KEY]).toBeUndefined();
    expect(f.reports()).toBe(0);
  });

  test("a system error footer cannot settle an interrupted high-risk call", async () => {
    const f = await setup();
    f.addRisk();
    f.timeline[1]!.item.status = "canceled";
    await f.retry.recover(f.paseo);
    expect(f.metadata[LAST_ERROR_METADATA_KEY]).toMatchObject({
      retrySummary: { disposition: "side_effect_blocked" },
    });
    expect(f.metadata[ERROR_RETRY_METADATA_KEY]).toBeUndefined();
  });

  test("recovery never repeats a pending push, merge or outgoing message", async () => {
    for (const tool of [
      { name: "shell", detail: { command: "git push" } },
      { name: "shell", detail: { command: "gh pr merge" } },
      { name: "send_agent_prompt" },
    ]) {
      const f = await setup();
      f.addRisk();
      Object.assign(f.timeline[1]!.item, tool);
      await f.retry.recover(f.paseo);
      expect(f.metadata[LAST_ERROR_METADATA_KEY]).toMatchObject({
        retrySummary: { disposition: "side_effect_blocked" },
      });
      expect(f.metadata[ERROR_RETRY_METADATA_KEY]).toBeUndefined();
    }
  });

  test("cannot infer a clean turn from missing tool history", async () => {
    const f = await setup();
    f.timeline.length = 0;
    await f.retry.recover(f.paseo);
    expect(f.reports()).toBe(1);
    expect(f.metadata[ERROR_RETRY_METADATA_KEY]).toBeUndefined();
  });

  test("an archived session is retired even during reload", async () => {
    const f = await setup();
    await f.retry.onTurnAfter(f.event, f.paseo);
    expect(f.retry.snapshot().entries).toHaveLength(1);
    f.agent.archivedAt = at(1);
    f.reload(5);
    await f.retry.onAgentEnded(f.event.agent, f.paseo);
    expect(f.retry.snapshot().entries).toHaveLength(0);
    expect(f.metadata[ERROR_RETRY_METADATA_KEY]).toBeUndefined();
  });

  test("a permanently closed session without persistence cannot be dispatched", async () => {
    const f = await setup();
    await f.retry.onTurnAfter(f.event, f.paseo);
    const job = f.retry.snapshot().entries[0]!.state;
    const refreshing = f.reload(100, undefined, false, 115);
    const triggered = f.retry.triggerNow({ agentId: f.agent.id, jobId: job.jobId }, f.paseo);
    await advanceAfterRefresh(refreshing, triggered, 5_999);
    expect(f.metadata[ERROR_RETRY_METADATA_KEY]).toBeUndefined();
    await triggered;
    expect(f.sends).toHaveLength(0);
  });

  test("sweep excludes stale, taken-over, dismissed, acknowledged and ineligible failures", async () => {
    const cases = [
      { status: "running" },
      { activeTurn: { turnId: "other" } },
      { attentionReason: "finished" },
      { lastUserMessageAt: at(-500) },
      { attentionTimestamp: at(-3600_000) },
      { archivedAt: at(-100) },
      { background: true },
      { labels: { "paseo.parent-agent-id": "parent" } },
      { lastError: "503 Service Unavailable" },
      { metadata: { [ERROR_ACK_AT_METADATA_KEY]: at(-200) } },
      { metadata: { [DISMISSED_RETRY_METADATA_KEY]: { at: at(-100), message } } },
    ];
    for (const example of cases) {
      const f = await setup();
      Object.assign(f.agent, example);
      await f.retry.recover(f.paseo);
      expect(f.retry.snapshot().entries).toHaveLength(0);
      expect(f.reports()).toBe(0);
    }
  });
});

for (const path of ["resume", "retry"] as const) {
  test.each(["cancel", "takeover"])("%s during " + path + " tier adjustment fences dispatch", async change => {
    const f = await setup({ codexUsage: 100 });
    await f.retry.onTurnAfter(f.event, f.paseo);
    const job = f.retry.snapshot().entries[0]!.state;
    const id = { agentId: f.agent.id, jobId: job.jobId };
    if (path === "resume") {
      await f.retry.cancel(id, f.paseo);
      f.metadata[AUTO_RESUME_METADATA_KEY] = {
        ...job, dueAt: at(-1), windowId: null, windowLabel: null, resetAt: null, verifyChecks: 0,
      };
    }
    const adjusting = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const apply = f.handle.setOptions;
    f.handle.setOptions = async patch => {
      adjusting.resolve();
      await release.promise;
      await apply(patch);
    };
    const run = path === "resume" ? f.resume.recover(f.paseo) : f.retry.triggerNow(id, f.paseo);
    await Promise.race([adjusting.promise, run.then(() => { throw new Error("tier adjustment was skipped"); })]);
    const canceled = change === "cancel" ? f[path].cancel(id, f.paseo) : null;
    if (!canceled) f.agent.lastUserMessageAt = at(1);
    release.resolve();
    await run;
    expect(f.sends).toEqual([]);
    if (canceled) {
      expect(await canceled).toEqual({ canceled: true });
      expect(f.metadata[path === "resume" ? DISMISSED_STOP_METADATA_KEY : DISMISSED_RETRY_METADATA_KEY]).toBeDefined();
    }
  });
}

test("cancel during a policy denial still records the dismissal", async () => {
  const f = await setup({ codexUsage: 100 });
  await f.retry.onTurnAfter(f.event, f.paseo);
  const id = { agentId: f.agent.id, jobId: f.retry.snapshot().entries[0]!.state.jobId };
  let canceled: Promise<{ canceled: boolean }> | undefined;
  f.cache.getProviderMeta = async () => {
    canceled ??= f.retry.cancel(id, f.paseo);
    return [{ id: f.agent.provider, authStatus: "unauthenticated" }] as never;
  };
  await f.retry.triggerNow(id, f.paseo);
  expect(await canceled).toEqual({ canceled: true });
  expect(f.metadata[DISMISSED_RETRY_METADATA_KEY]).toBeDefined();
  expect(f.sends).toEqual([]);
});

test("a replacement while checking the stop turn retains the new job and its tier", async () => {
  const f = await setup({ codexUsage: 100 });
  await f.retry.onTurnAfter(f.event, f.paseo);
  const job = f.retry.snapshot().entries[0]!.state;
  await f.retry.cancel({ agentId: f.agent.id, jobId: job.jobId }, f.paseo);
  const waiting = { ...job, dueAt: at(-1), windowId: null, windowLabel: null, resetAt: null, verifyChecks: 0 };
  const replacement = { ...waiting, jobId: "replacement", dueAt: at(10000) };
  f.metadata[AUTO_RESUME_METADATA_KEY] = waiting;
  f.duringRead(() => { f.metadata[AUTO_RESUME_METADATA_KEY] = replacement; });
  await f.resume.recover(f.paseo);
  expect(f.metadata[AUTO_RESUME_METADATA_KEY]).toEqual(replacement);
  expect(f.agent.options.service_tier).toBe("priority");
  expect(f.sends).toEqual([]);
});

test("cancel during failed resume timeline inspection owns dismissal without an alert", async () => {
  const f = await setup({ codexUsage: 100 });
  await f.retry.onTurnAfter(f.event, f.paseo);
  const job = f.retry.snapshot().entries[0]!.state;
  const id = { agentId: f.agent.id, jobId: job.jobId };
  await f.retry.cancel(id, f.paseo);
  f.metadata[AUTO_RESUME_METADATA_KEY] = {
    ...job, dueAt: at(-1), windowId: null, windowLabel: null, resetAt: null, verifyChecks: 0,
  };
  let canceled: Promise<{ canceled: boolean }> | undefined;
  f.duringRead(() => {
    canceled ??= f.resume.cancel(id, f.paseo);
    throw new Error("timeline unavailable");
  });
  await f.resume.recover(f.paseo);
  expect(await canceled).toEqual({ canceled: true });
  expect(f.metadata[DISMISSED_STOP_METADATA_KEY]).toBeDefined();
  expect(f.reports()).toBe(0);
  expect(f.sends).toEqual([]);
});

for (const path of ["retry", "resume", "replaced"]) {
  test.each(["pause", "cooldown", "credits"])("late %s reports only the current " + path + " recovery job", async (policy) => {
    const f = await setup({ codexUsage: policy === "credits" ? 100 : 15 });
    await f.retry.onTurnAfter(f.event, f.paseo);
    const job = f.retry.snapshot().entries[0]!.state;
    const write = f.handle.setMetadata;
    const key = path === "resume" ? AUTO_RESUME_METADATA_KEY : ERROR_RETRY_METADATA_KEY;
    f.handle.setMetadata = async (patch) => {
      await write(patch);
      const state = patch[key] as { status: string } | undefined;
      if (state?.status !== "retrying" && state?.status !== "resuming") return;
      if (policy === "pause") f.config.providerControls.codex!.paused = true;
      if (policy === "credits") f.config.providerControls.codex!.allowCreditsBurn = false;
      if (policy === "cooldown") {
        await f.cooldownStore.setCooldown({ provider: "codex", untilMs: NOW + 60_000, nowMs: NOW, reason: "limit" });
      }
      if (path === "replaced") {
        f.metadata[key] = { ...job, jobId: "replacement" };
        f.metadata[LAST_ERROR_METADATA_KEY] = { message: "new failure" };
      }
    };
    if (path === "resume") {
      await f.retry.cancel({ agentId: f.agent.id, jobId: job.jobId }, f.paseo);
      f.metadata[key] = {
        ...job, jobId: "resume", dueAt: at(-1), windowId: null, windowLabel: null,
        resetAt: null, verifyChecks: 0,
      };
      await f.resume.recover(f.paseo);
      await f.resume.tick(f.paseo);
    } else {
      await f.retry.triggerNow({ agentId: f.agent.id, jobId: job.jobId }, f.paseo);
    }
    expect(f.sends).toEqual([]);
    if (path === "replaced") {
      expect(f.reports()).toBe(0);
      expect(f.metadata[key]).toMatchObject({ jobId: "replacement" });
      expect(f.metadata[LAST_ERROR_METADATA_KEY]).toEqual({ message: "new failure" });
    } else {
      expect(f.metadata[key]).toBeUndefined();
      expect(f.metadata[LAST_ERROR_METADATA_KEY]).toMatchObject({
        retrySummary: { disposition: "non_retryable", policyReason: expect.any(String) },
      });
    }
  });
}
