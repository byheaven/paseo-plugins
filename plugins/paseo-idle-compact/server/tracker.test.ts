import assert from "node:assert/strict";
import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { PluginHandlerContext, PluginHookAgent, PluginSettings } from "@getpaseo/plugin/server";
import { createSnapshotStore } from "../client/snapshot-store.ts";
import { idleCompactSettings, type IdleCompactConfig } from "../shared/config.ts";
import { CompactionLedger } from "./ledger.ts";
import { IdleCompactTracker } from "./tracker.ts";

type PaseoApi = PluginHandlerContext["paseo"];

interface FakeAgentState {
  id: string;
  workspaceId: string | null;
  parentAgentId: string | null;
  title: string | null;
  provider: string;
  model: string | null;
  cwd: string;
  background: boolean;
  internal?: boolean;
  archivedAt: string | null;
  activeTurn: { turnId: string } | null;
  status: string;
  pendingPermissions?: Array<{ id: string }>;
  attentionReason?: "finished" | "error" | "permission" | null;
  backgroundWork?: { count: number; runningCount?: number };
  usedTokens: number;
  persistenceSessionId?: string | null;
  metadata: Record<string, unknown>;
  labels: Record<string, string>;
  tailEntries: Array<{
    turnId: string | null;
    item: { type: string; text?: string; clientMessageId?: string };
  }>;
  sentCommands: Array<{ text: string; messageId?: string }>;
}

function createFakeSettings(overrides: Partial<IdleCompactConfig> = {}) {
  const values: IdleCompactConfig = idleCompactSettings.schema.parse({
    dryRun: false,
    tokenThreshold: 200_000,
    antigravityIdleMinutes: 30,
    claudeIdleMinutes: 50,
    codexIdleMinutes: 30,
    ...overrides,
  });
  return {
    async read() {
      return { status: "ready" as const, values };
    },
    subscribe() {
      return () => {};
    },
  } as unknown as PluginSettings<typeof idleCompactSettings.schema>;
}

function createFakePaseo(agents: Map<string, FakeAgentState>, duringTailRead?: () => Promise<void>): PaseoApi {
  return {
    agents: {
      ref(id: string) {
        const current = () => {
          const a = agents.get(id);
          if (!a) return null;
          return {
            id: a.id,
            workspaceId: a.workspaceId,
            parentAgentId: a.parentAgentId,
            title: a.title,
            provider: a.provider,
            model: a.model,
            cwd: a.cwd,
            background: a.background,
            internal: a.internal ?? false,
            archivedAt: a.archivedAt,
            activeTurn: a.activeTurn,
            status: a.status,
            ...(a.pendingPermissions ? { pendingPermissions: a.pendingPermissions } : {}),
            ...(a.attentionReason !== undefined ? { attentionReason: a.attentionReason } : {}),
            ...(a.backgroundWork ? { backgroundWork: a.backgroundWork } : {}),
            metadata: a.metadata,
            labels: a.labels,
            lastUsage: a.usedTokens > 0 ? { contextWindowUsedTokens: a.usedTokens } : null,
            runtimeInfo: { model: a.model },
            persistence: a.persistenceSessionId ? { sessionId: a.persistenceSessionId } : null,
            updatedAt: new Date().toISOString(),
          };
        };
        return {
          current,
          get archivedAt() {
            return agents.get(id)?.archivedAt ?? null;
          },
          get activeTurn() {
            return agents.get(id)?.activeTurn ?? null;
          },
          get lastUsage() {
            const a = agents.get(id);
            return a ? { contextWindowUsedTokens: a.usedTokens } : null;
          },
          get runtimeInfo() {
            const a = agents.get(id);
            return a ? { model: a.model } : null;
          },
          async refresh() {
            const snap = current();
            return snap ? { agent: snap } : null;
          },
          async commands() {
            return { commands: [{ name: "compact", kind: "command" }] };
          },
          async setMetadata(patch: Record<string, unknown>) {
            const a = agents.get(id);
            assert.ok(a);
            a.metadata = { ...a.metadata, ...patch };
          },
          async send(text: string, opts?: { messageId?: string }) {
            const a = agents.get(id);
            assert.ok(a);
            a.sentCommands.push({ text, messageId: opts?.messageId });
          },
          timeline: {
            async refetch() {
              const entries = agents.get(id)?.tailEntries ?? [];
              if (duringTailRead) await duringTailRead();
              return { entries };
            },
          },
        };
      },
      async list() {
        return { entries: [], pageInfo: { nextCursor: null } };
      },
    },
  } as unknown as PaseoApi;
}

function hookAgent(a: FakeAgentState): PluginHookAgent {
  return {
    id: a.id,
    workspaceId: a.workspaceId,
    parentAgentId: a.parentAgentId,
    title: a.title,
    provider: a.provider,
    cwd: a.cwd,
    background: a.background,
    metadata: a.metadata,
  } as unknown as PluginHookAgent;
}

function makeBotAgent(id: string, provider: string): FakeAgentState {
  return {
    id,
    workspaceId: "ws-bot",
    parentAgentId: null,
    title: "Nova",
    provider,
    model: provider === "codex" ? "gpt-6.2-astra" : "gemini-4-neon",
    cwd: "/Users/test/.paseo/plugin-data/personal-assistants/bots/primary/workspace",
    background: false,
    archivedAt: null,
    activeTurn: null,
    status: "idle",
    usedTokens: 320_000,
    metadata: { "personal-assistants.bot-id": "primary" },
    labels: {},
    tailEntries: [{ turnId: "turn-1", item: { type: "user_message", text: "hi" } }],
    sentCommands: [],
  };
}

test("defers Antigravity ledger recording until turn completion and marks async failure accurately", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "idle-compact-tracker-"));
  const ledgerPath = path.join(tmpDir, "ledger.json");
  try {
    const ledger = new CompactionLedger(ledgerPath);
    const tracker = new IdleCompactTracker(createFakeSettings(), ledger);
    const bot = makeBotAgent("bot-fail", "better-paseo-antigravity");
    const paseo = createFakePaseo(new Map([[bot.id, bot]]));

    await tracker.onTurnEnded(hookAgent(bot), { kind: "completed" }, "turn-1", paseo);
    const scheduled = tracker.snapshot().tracked[0]!;
    assert.equal(scheduled.state, "scheduled");
    scheduled.completedAtMs -= 31 * 60_000;
    const internalEntry = (tracker as unknown as { tracked: Map<string, { completedAtMs: number }> })
      .tracked.get(bot.id)!;
    internalEntry.completedAtMs -= 31 * 60_000;

    const triggered = await tracker.evaluateEntry(bot.id, paseo);
    assert.equal(triggered, true);
    assert.equal(bot.sentCommands.length, 1);
    assert.equal(bot.sentCommands[0]!.text, "/compact");
    assert.equal(ledger.snapshot().records.length, 0);
    assert.equal(tracker.snapshot().tracked[0]!.isRunning, true);
    assert.equal(tracker.snapshot().tracked[0]!.state, "monitoring");

    const compactMsgId = bot.sentCommands[0]!.messageId!;
    bot.tailEntries = [
      {
        turnId: `acp:${compactMsgId}`,
        item: { type: "user_message", text: "/compact", clientMessageId: compactMsgId },
      },
    ];
    await tracker.onTurnEnded(
      hookAgent(bot),
      { kind: "failed", error: { message: "quota exceeded" } },
      `acp:${compactMsgId}`,
      paseo,
    );

    const records = ledger.snapshot().records;
    assert.equal(records.length, 1);
    assert.equal(records[0]!.outcome, "failed");
    assert.equal(records[0]!.reason, "quota exceeded");
    assert.equal(records[0]!.trigger, "auto");
    assert.equal(tracker.snapshot().tracked[0]!.state, "failed");
    assert.equal(tracker.snapshot().tracked[0]!.reason, "quota exceeded");
    tracker.dispose();
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("a finished turn recognises bots that Paseo hooks cannot identify by label", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "idle-compact-tracker-"));
  try {
    const tracker = new IdleCompactTracker(createFakeSettings(), new CompactionLedger(path.join(tmpDir, "ledger.json")));
    const chat = { ...makeBotAgent("topic", "codex"), metadata: {}, labels: { "paseo-bots.bot": "r" } };
    const asked = { ...chat, id: "asked", labels: { ...chat.labels, "paseo-bots.asked-by": "other" } };
    const paseo = createFakePaseo(new Map([[chat.id, chat], [asked.id, asked]]));
    for (const agent of [chat, asked]) {
      tracker.onTurnStarted(hookAgent(agent));
      await tracker.onTurnEnded(hookAgent(agent), { kind: "completed" }, "turn-1", paseo);
    }
    const kinds = Object.fromEntries(tracker.snapshot().tracked.map((entry) => [entry.agentId, [entry.sessionKind, entry.autoEnabled]]));
    assert.deepEqual(kinds, { topic: ["bot", true], asked: ["task", false] });
    tracker.dispose();
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("records compacted outcome and post-compact tokens when Antigravity /compact completes", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "idle-compact-tracker-"));
  const ledgerPath = path.join(tmpDir, "ledger.json");
  try {
    const ledger = new CompactionLedger(ledgerPath);
    const tracker = new IdleCompactTracker(createFakeSettings(), ledger);
    const bot = makeBotAgent("bot-ok", "better-paseo-antigravity");
    const paseo = createFakePaseo(new Map([[bot.id, bot]]));

    const res = await tracker.compactNow(bot.id, paseo);
    assert.equal(res.ok, true);
    assert.equal(ledger.snapshot().records.length, 0);

    const compactMsgId = bot.sentCommands[0]!.messageId!;
    bot.usedTokens = 12_000;
    bot.tailEntries = [
      {
        turnId: `acp:${compactMsgId}`,
        item: { type: "user_message", text: "/compact", clientMessageId: compactMsgId },
      },
    ];
    await tracker.onTurnEnded(hookAgent(bot), { kind: "completed" }, `acp:${compactMsgId}`, paseo);

    const records = ledger.snapshot().records;
    assert.equal(records.length, 1);
    assert.equal(records[0]!.outcome, "compacted");
    assert.equal(records[0]!.trigger, "manual");
    assert.equal(records[0]!.preTokens, 320_000);
    assert.equal(records[0]!.postTokens, 12_000);
    assert.equal(records[0]!.savedContextTokens, 308_000);
    assert.equal(tracker.snapshot().tracked[0]!.state, "compacted");
    tracker.dispose();
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("handles cancellation, queued-behind-running turn, reload recovery, and Codex out-of-band recording", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "idle-compact-tracker-"));
  const ledgerPath = path.join(tmpDir, "ledger.json");
  try {
    const ledger = new CompactionLedger(ledgerPath);
    const tracker = new IdleCompactTracker(createFakeSettings(), ledger);
    const claudeBot = makeBotAgent("claude-cancel", "claude");
    const codexBot = makeBotAgent("codex-oob", "codex");
    const agents = new Map([
      [claudeBot.id, claudeBot],
      [codexBot.id, codexBot],
    ]);
    const paseo = createFakePaseo(agents);

    await tracker.compactNow(claudeBot.id, paseo);
    const claudeMsgId = claudeBot.sentCommands[0]!.messageId!;

    claudeBot.tailEntries = [{ turnId: "turn-prior", item: { type: "user_message", text: "work" } }];
    await tracker.onTurnEnded(hookAgent(claudeBot), { kind: "completed" }, "turn-prior", paseo);
    assert.equal(ledger.snapshot().records.length, 0);

    claudeBot.tailEntries = [
      {
        turnId: "turn-compact",
        item: { type: "user_message", text: "/compact", clientMessageId: claudeMsgId },
      },
    ];
    await tracker.onTurnEnded(
      hookAgent(claudeBot),
      { kind: "canceled", reason: "user" },
      "turn-compact",
      paseo,
    );
    assert.equal(ledger.snapshot().records[0]!.outcome, "skipped");
    assert.equal(ledger.snapshot().records[0]!.reason, "cancelled");

    await tracker.compactNow(codexBot.id, paseo);
    assert.equal(ledger.snapshot().records[0]!.engine, "codex");
    assert.equal(ledger.snapshot().records[0]!.outcome, "compacted");

    tracker.dispose();

    const reloaded = new IdleCompactTracker(createFakeSettings(), ledger);
    const recoveredBot = makeBotAgent("agy-reloaded", "better-paseo-antigravity");
    recoveredBot.usedTokens = 15_000;
    recoveredBot.tailEntries = [
      {
        turnId: "acp:paseo-idle-compact:turn-9",
        item: {
          type: "user_message",
          text: "/compact",
          clientMessageId: "paseo-idle-compact:turn-9",
        },
      },
    ];
    const reloadedPaseo = createFakePaseo(new Map([[recoveredBot.id, recoveredBot]]));
    await reloaded.onTurnEnded(
      hookAgent(recoveredBot),
      { kind: "completed" },
      "acp:paseo-idle-compact:turn-9",
      reloadedPaseo,
    );
    assert.equal(ledger.snapshot().records[0]!.agentId, "agy-reloaded");
    assert.equal(ledger.snapshot().records[0]!.trigger, "auto");
    assert.equal(ledger.snapshot().records[0]!.outcome, "compacted");
    reloaded.dispose();
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("coalesces concurrent getDashboard calls, serves warm cache within TTL, and invalidates on settings change", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "idle-compact-cache-"));
  const ledgerPath = path.join(tmpDir, "ledger.json");
  try {
    const ledger = new CompactionLedger(ledgerPath);
    let scanCalls = 0;
    let releaseFirstScan!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirstScan = resolve;
    });
    const fakeScan = async () => {
      scanCalls += 1;
      if (scanCalls === 1) {
        await firstGate;
      }
      return [];
    };

    const tracker = new IdleCompactTracker(createFakeSettings(), ledger, fakeScan);
    const p1 = tracker.getDashboard("30d");
    const p2 = tracker.getDashboard("30d");
    releaseFirstScan();
    const [d1, d2] = await Promise.all([p1, p2]);
    assert.equal(scanCalls, 1);
    assert.equal(d1.generatedAtMs, d2.generatedAtMs);

    const d3 = await tracker.getDashboard("30d");
    assert.equal(scanCalls, 1);
    assert.equal(d3.generatedAtMs, d1.generatedAtMs);

    tracker.applySettings(idleCompactSettings.schema.parse({ tokenThreshold: 150_000 }));
    assert.equal((await tracker.getDashboard("30d")).refreshState, "refreshing");
    await tracker.getDashboard("30d", { force: true });
    assert.equal(scanCalls, 2);
    tracker.dispose();
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("coalesces concurrent hydrateAgents calls and respects cooldown between reconnects", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "idle-compact-hydrate-"));
  const ledgerPath = path.join(tmpDir, "ledger.json");
  try {
    const ledger = new CompactionLedger(ledgerPath);
    let listCalls = 0;
    const listing = Promise.withResolvers<void>();
    const fakePaseo = {
      agents: {
        ref() {
          throw new Error("unexpected ref");
        },
        async list() {
          listCalls += 1;
          await listing.promise;
          return { entries: [], pageInfo: { nextCursor: null } };
        },
      },
    } as unknown as PaseoApi;

    const tracker = new IdleCompactTracker(createFakeSettings(), ledger, async () => []);
    assert.equal(tracker.isHydrated(), false);
    const both = Promise.all([tracker.hydrateAgents(fakePaseo), tracker.hydrateAgents(fakePaseo)]);
    listing.resolve();
    await both;
    assert.equal(listCalls, 1);
    assert.equal(tracker.isHydrated(), true);

    await tracker.hydrateAgents(fakePaseo);
    assert.equal(listCalls, 1);

    await tracker.hydrateAgents(fakePaseo, { force: true });
    assert.equal(listCalls, 2);
    tracker.dispose();
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("a 100-agent page feeds the visible pill and live updates without per-row calls", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "idle-compact-directory-"));
  const tracker = new IdleCompactTracker(createFakeSettings(), new CompactionLedger(path.join(dir, "ledger.json")));
  const agents = Array.from({ length: 100 }, (_, i) => makeBotAgent(`session-${i}`, "demo"));
  const base = createFakePaseo(new Map(agents.map((agent) => [agent.id, agent])));
  const entries = agents.map(({ id }) => ({ agent: base.agents.ref(id).current()! }));
  const visible = entries.at(-1)!.agent;
  let update!: (change: { kind: "upsert"; agent: unknown }) => void;
  const calls = { streams: 0, directory: 0, perSession: 0, status: 0 };
  const api = {
    agents: {
      async list(input: { page: { limit: number }; subscribe?: object }) {
        calls.directory++;
        return {
          entries: entries.slice(0, input.page.limit),
          pageInfo: { nextCursor: null },
          subscription: input.subscribe ? { async release() {} } : undefined,
        };
      },
      subscribe(cb: typeof update) {
        update = cb;
        return () => {};
      },
      ref(id: string) {
        calls.perSession++;
        return base.agents.ref(id);
      },
    },
  } as unknown as PaseoApi;
  const { store, dispose } = createSnapshotStore({
    subscribe(contract, _input, push) {
      calls.streams++;
      const release = tracker.subscribe((snapshot) => push(contract.event.parse(snapshot)));
      return { ready: Promise.resolve(), async release() { release(); } };
    },
    async rpc() {
      calls.status++;
      return tracker.snapshot();
    },
  });
  try {
    store.subscribe(() => {});
    store.requestSession(visible.id);
    await tracker.ensureWatchingAgents(api);
    await tracker.hydrateAgents(api);
    assert.equal(store.getSnapshot()?.tracked.length, 100);
    const active = () => store.getSnapshot()?.tracked.find((item) => item.agentId === visible.id)?.isRunning;
    assert.equal(active(), false);
    assert.deepEqual(calls, { streams: 1, directory: 2, perSession: 0, status: 0 });
    update({ kind: "upsert", agent: { ...visible, status: "running" } });
    assert.equal(active(), true);
    assert.deepEqual(calls, { streams: 1, directory: 2, perSession: 0, status: 0 });
  } finally {
    dispose();
    tracker.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("a targeted refresh survives an older directory scan without losing unrelated rows", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "idle-compact-lookup-"));
  const tracker = new IdleCompactTracker(createFakeSettings(), new CompactionLedger(path.join(dir, "ledger.json")));
  const visible = makeBotAgent("visible", "demo");
  const other = makeBotAgent("other", "demo");
  const api = createFakePaseo(new Map([[visible.id, visible], [other.id, other]]));
  let entered!: () => void;
  let proceed!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const paused = new Promise<void>((resolve) => { proceed = resolve; });
  const scanning = tracker.hydrateAgents({
    agents: {
      async list() {
        const entries = await Promise.all([visible, other].map(({ id }) => api.agents.ref(id).refresh()));
        entered();
        await paused;
        return { entries, pageInfo: {} };
      },
    },
  } as unknown as PaseoApi);
  try {
    await started;
    visible.usedTokens = 30_000;
    await tracker.ensureAgent(visible.id, api);
    assert.equal(tracker.snapshot().tracked[0]?.usedTokens, 30_000);
    proceed();
    await scanning;
    const rows = tracker.snapshot().tracked;
    assert.equal(rows.find((item) => item.agentId === visible.id)?.usedTokens, 30_000);
    assert.equal(rows.find((item) => item.agentId === other.id)?.usedTokens, other.usedTokens);
  } finally {
    proceed();
    tracker.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("retains Bot chats in background workspaces during hydration while excluding background helper agents", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "idle-compact-bg-ws-"));
  const ledgerPath = path.join(tmpDir, "ledger.json");
  try {
    const ledger = new CompactionLedger(ledgerPath);
    const tracker = new IdleCompactTracker(createFakeSettings(), ledger, async () => []);
    const bot = makeBotAgent("bot-primary", "better-paseo-antigravity");
    bot.usedTokens = 120_000;
    const helper = makeBotAgent("bot-helper", "claude");
    helper.background = true;
    const task = makeBotAgent("normal-task", "claude");
    task.cwd = "/Users/demo/project";
    task.metadata = {};

    const listInputs: Array<Record<string, unknown>> = [];
    const fakePaseo = {
      agents: {
        ref() {
          throw new Error("unexpected ref");
        },
        async list(input: { includeBackground?: boolean }) {
          listInputs.push(input as Record<string, unknown>);
          // Simulate Paseo 0.20.3 directory.js admits(): background workspaces only appear when includeBackground is true.
          const visible = input.includeBackground ? [bot, helper, task] : [task];
          return {
            entries: visible.map((a) => ({
              agent: {
                id: a.id,
                workspaceId: a.workspaceId,
                parentAgentId: a.parentAgentId,
                title: a.title,
                provider: a.provider,
                model: a.model,
                cwd: a.cwd,
                background: a.background,
                archivedAt: a.archivedAt,
                activeTurn: a.activeTurn,
                status: a.status,
                metadata: a.metadata,
                labels: a.labels,
                lastUsage: { contextWindowUsedTokens: a.usedTokens },
                runtimeInfo: { model: a.model },
                updatedAt: new Date().toISOString(),
              },
            })),
            pageInfo: { nextCursor: null },
          };
        },
      },
    } as unknown as PaseoApi;

    await tracker.hydrateAgents(fakePaseo, { force: true });
    assert.equal(listInputs[0]?.includeBackground, true);
    const trackedIds = tracker.snapshot().tracked.map((t) => t.agentId).sort();
    assert.deepEqual(trackedIds, ["bot-primary", "normal-task"]);
    assert.equal(
      tracker.snapshot().tracked.find((t) => t.agentId === "bot-primary")?.sessionKind,
      "bot",
    );
    tracker.dispose();
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("keeps persisted sessions and scheduled timers across idle runtime close, while removing archived or deleted agents", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "idle-compact-close-"));
  const ledgerPath = path.join(tmpDir, "ledger.json");
  try {
    const ledger = new CompactionLedger(ledgerPath);
    const tracker = new IdleCompactTracker(createFakeSettings(), ledger, async () => []);
    const bot = makeBotAgent("bot-hibernated", "better-paseo-antigravity");
    bot.persistenceSessionId = "persisted-sess-1";
    const agents = new Map([[bot.id, bot]]);
    const paseo = createFakePaseo(agents);

    await tracker.onTurnEnded(hookAgent(bot), { kind: "completed" }, "turn-1", paseo);
    assert.equal(tracker.snapshot().tracked[0]?.state, "scheduled");
    assert.equal(tracker.snapshot().tracked[0]?.usedTokens, 320_000);

    // Paseo 60m idle-runtime-cleanup closes the live process without archiving the chat.
    bot.status = "closed";
    bot.usedTokens = 0;
    await tracker.onAgentClosed(bot.id, paseo);
    assert.equal(tracker.snapshot().tracked.length, 1);
    assert.equal(tracker.snapshot().tracked[0]?.state, "scheduled");
    assert.equal(tracker.snapshot().tracked[0]?.usedTokens, 320_000);

    // Subsequent hydration preserves previously known usedTokens even though closed snapshot omits lastUsage.
    const listPaseo = {
      ...paseo,
      agents: {
        ...paseo.agents,
        async list() {
          const snap = await paseo.agents.ref(bot.id).refresh();
          return {
            entries: snap ? [{ agent: snap.agent }] : [],
            pageInfo: { nextCursor: null },
          };
        },
      },
    } as unknown as PaseoApi;
    await tracker.hydrateAgents(listPaseo, { force: true });
    assert.equal(tracker.snapshot().tracked.length, 1);
    assert.equal(tracker.snapshot().tracked[0]?.usedTokens, 320_000);

    // Archiving removes the session from tracking.
    bot.archivedAt = new Date().toISOString();
    await tracker.onAgentClosed(bot.id, paseo);
    assert.equal(tracker.snapshot().tracked.length, 0);

    // Newly created sessions enter tracked immediately and hard-deleted agents are cleaned on close.
    const fresh = makeBotAgent("fresh-session", "claude");
    fresh.usedTokens = 0;
    tracker.onAgentCreated(hookAgent(fresh));
    assert.equal(tracker.snapshot().tracked.length, 1);
    assert.equal(tracker.snapshot().tracked[0]?.agentId, "fresh-session");
    await tracker.onAgentClosed("fresh-session", paseo);
    assert.equal(tracker.snapshot().tracked.length, 0);

    tracker.dispose();
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("restores recent compacted state from ledger on reload and reacts to directory watch events", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "idle-compact-reload-"));
  const ledgerPath = path.join(tmpDir, "ledger.json");
  try {
    const nowMs = Date.now();
    const ledger = new CompactionLedger(ledgerPath);
    await ledger.recordAttempt({
      atMs: nowMs,
      agentId: "bot-compacted",
      title: "Bot",
      engine: "antigravity",
      provider: "better-paseo-antigravity",
      model: "gemini-4-neon",
      trigger: "auto",
      outcome: "compacted",
      preTokens: 310_000,
    });

    const tracker = new IdleCompactTracker(createFakeSettings(), ledger, async () => []);
    const bot = makeBotAgent("bot-compacted", "better-paseo-antigravity");
    bot.usedTokens = 14_000;
    const agents = new Map([[bot.id, bot]]);
    let watchCb: ((update: { kind: "upsert"; agent: unknown } | { kind: "remove"; agentId: string }) => void) | null = null;
    const basePaseo = createFakePaseo(agents);
    const watchPaseo = {
      agents: {
        ...basePaseo.agents,
        async list() {
          const snap = await basePaseo.agents.ref(bot.id).refresh();
          return {
            entries: snap ? [{ agent: snap.agent }] : [],
            pageInfo: { nextCursor: null },
            subscription: {
              async release() {},
            },
          };
        },
        subscribe(cb: typeof watchCb) {
          watchCb = cb;
          return () => {
            watchCb = null;
          };
        },
      },
    } as unknown as PaseoApi;

    await tracker.ensureWatchingAgents(watchPaseo);
    await tracker.ensureAgent(bot.id, watchPaseo);
    assert.equal(tracker.snapshot().tracked[0]?.state, "compacted");
    assert.equal(tracker.snapshot().tracked[0]?.compactedAtMs, nowMs);

    assert.ok(watchCb);
    watchCb({ kind: "remove", agentId: bot.id });
    assert.equal(tracker.snapshot().tracked.length, 0);

    tracker.dispose();
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("evaluateEntry preserves last known usedTokens when idle-closed persisted session omits lastUsage", async () => {
  const tracker = new IdleCompactTracker(
    createFakeSettings({ antigravityIdleMinutes: 1, tokenThreshold: 200_000 }),
    new CompactionLedger(path.join(os.tmpdir(), `idle-compact-closed-eval-${Date.now()}.json`)),
    async () => [],
  );
  const bot = makeBotAgent("bot-closed-eval", "better-paseo-antigravity");
  bot.usedTokens = 260_000;
  bot.persistenceSessionId = "persisted-eval-1";
  bot.tailEntries = [
    { turnId: "turn-pre-close", item: { type: "user_message", text: "status check" } },
    { turnId: "turn-pre-close", item: { type: "assistant_message", text: "ok" } },
  ];
  const agents = new Map([[bot.id, bot]]);
  const paseo = createFakePaseo(agents);

  await tracker.onTurnCompleted(bot, "turn-pre-close", paseo);
  assert.equal(tracker.snapshot().tracked[0]?.state, "scheduled");

  bot.status = "closed";
  bot.usedTokens = 0;
  await tracker.onAgentClosed(bot.id, paseo);
  assert.equal(tracker.snapshot().tracked[0]?.state, "scheduled");

  const entry = (tracker as unknown as { tracked: Map<string, { completedAtMs: number }> }).tracked.get(bot.id)!;
  entry.completedAtMs = Date.now() - 120_000;

  const triggered = await tracker.evaluateEntry(bot.id, paseo);
  assert.equal(triggered, true);
  assert.equal(bot.sentCommands.length, 1);
  assert.equal(bot.sentCommands[0]?.text, "/compact");
  tracker.dispose();
});

const questionCardRow = { turnId: null, item: { type: "plugin" } };

test("a row another plugin adds after the turn still leaves the conversation due for compaction", async () => {
  const tracker = new IdleCompactTracker(
    createFakeSettings(),
    new CompactionLedger(path.join(os.tmpdir(), `idle-compact-plugin-row-${Date.now()}.json`)),
    async () => [],
  );
  const bot = makeBotAgent("bot-plugin-row", "better-paseo-antigravity");
  const paseo = createFakePaseo(new Map([[bot.id, bot]]));
  const dueState = () => tracker.snapshot().tracked[0]?.state;
  bot.tailEntries.push(questionCardRow);

  await tracker.onTurnEnded(hookAgent(bot), { kind: "completed" }, "turn-1", paseo);
  assert.equal(dueState(), "scheduled");

  await tracker.setSessionAuto(bot.id, false, paseo);
  assert.notEqual(dueState(), "scheduled");
  await tracker.setSessionAuto(bot.id, true, paseo);
  assert.equal(dueState(), "scheduled");

  const entry = (tracker as unknown as { tracked: Map<string, { completedAtMs: number }> }).tracked.get(bot.id)!;
  entry.completedAtMs = Date.now() - 31 * 60_000;
  assert.equal(await tracker.evaluateEntry(bot.id, paseo), true);
  assert.equal(bot.sentCommands[0]?.text, "/compact");
  tracker.dispose();
});

test("a newer turn still postpones compaction when another plugin's row follows it", async () => {
  const tracker = new IdleCompactTracker(
    createFakeSettings(),
    new CompactionLedger(path.join(os.tmpdir(), `idle-compact-newer-turn-${Date.now()}.json`)),
    async () => [],
  );
  const bot = makeBotAgent("bot-newer-turn", "better-paseo-antigravity");
  bot.tailEntries.push({ turnId: "turn-2", item: { type: "user_message", text: "more" } }, questionCardRow);

  await tracker.onTurnEnded(
    hookAgent(bot), { kind: "completed" }, "turn-1", createFakePaseo(new Map([[bot.id, bot]])),
  );
  assert.notEqual(tracker.snapshot().tracked[0]?.state, "scheduled");
  tracker.dispose();
});

test("tracks unknown providers for read-only pill visibility while blocking auto-compaction and manual /compact", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "idle-compact-unknown-"));
  const ledgerPath = path.join(tmpDir, "ledger.json");
  try {
    const ledger = new CompactionLedger(ledgerPath);
    const tracker = new IdleCompactTracker(createFakeSettings(), ledger, async () => []);
    const unknownBot = makeBotAgent("bot-opencode", "opencode");
    unknownBot.usedTokens = 320_000;
    const agents = new Map([[unknownBot.id, unknownBot]]);
    const paseo = createFakePaseo(agents);

    await tracker.onTurnEnded(hookAgent(unknownBot), { kind: "completed" }, "turn-1", paseo);
    const tracked = tracker.snapshot().tracked.find((t) => t.agentId === unknownBot.id);
    assert.ok(tracked);
    assert.equal(tracked.state, "monitoring");
    assert.equal(tracked.dueAtMs, null);

    const autoRes = await tracker.setSessionAuto(unknownBot.id, true, paseo);
    assert.equal(autoRes.ok, false);

    const compactRes = await tracker.compactNow(unknownBot.id, paseo);
    assert.equal(compactRes.ok, false);
    assert.equal(unknownBot.sentCommands.length, 0);

    tracker.dispose();
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("internal non-background custom bot sessions never get tracked or auto-compacted", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "idle-compact-internal-"));
  const ledgerPath = path.join(tmpDir, "ledger.json");
  try {
    const ledger = new CompactionLedger(ledgerPath);
    const tracker = new IdleCompactTracker(createFakeSettings(), ledger, async () => []);
    const internalCustom: FakeAgentState = {
      id: "internal-custom-bot",
      workspaceId: "wks-1",
      parentAgentId: null,
      title: "Internal Helper",
      provider: "claude",
      model: "claude-sonnet",
      cwd: "/tmp/repo",
      background: false,
      internal: true,
      archivedAt: null,
      activeTurn: null,
      status: "idle",
      usedTokens: 320_000,
      metadata: { "bot-identity.id": "acme:42", "bot-identity.primary": true },
      labels: {},
      tailEntries: [{ turnId: "t1", item: { type: "user_message", text: "hi" } }],
      sentCommands: [],
    };
    const agents = new Map([[internalCustom.id, internalCustom]]);
    const paseo = createFakePaseo(agents);

    await tracker.onTurnCompleted(hookAgent(internalCustom), "t1", paseo);
    assert.equal(tracker.snapshot().tracked.length, 0);
    assert.equal(internalCustom.sentCommands.length, 0);

    tracker.dispose();
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("expired dashboards immediately serve the last good data, share one refresh and recover on failure", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "idle-stale-"));
  const clock = Date.now;
  let now = clock();
  let scans = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const tracker = new IdleCompactTracker(createFakeSettings(), new CompactionLedger(path.join(dir, "ledger.json")), async () => {
    const call = ++scans;
    if (call === 2) await gate;
    if (call === 3) throw new Error("scan failed");
    return [{ engine: "pi", atMs: now, entryCachedTokens: call, entryTotalTokens: 10, allCachedTokens: call, allTotalTokens: 10, callCount: 1 }];
  });
  try {
    Date.now = () => now;
    const first = await tracker.getDashboard("30d");
    now += 121_000;
    const before = await Promise.race([
      Promise.all([tracker.getDashboard("30d"), tracker.getDashboard("30d")]),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 100)),
    ]);
    assert.ok(before, "stale reads must not wait for the scanner");
    assert.equal(scans, 2);
    for (const stale of before) {
      assert.equal(stale.generatedAtMs, first.generatedAtMs);
      assert.equal(stale.refreshState, "refreshing");
    }
    const fresh = tracker.getDashboard("30d", { force: true });
    release();
    assert.equal((await fresh).cache.entryHitPercent, 20);
    assert.equal(scans, 2);
    tracker.invalidateDashboardCache();
    assert.equal((await tracker.getDashboard("30d")).cache.entryHitPercent, 20);
    await new Promise(resolve => setImmediate(resolve));
    const failed = await tracker.getDashboard("30d");
    assert.equal(failed.refreshState, "failed");
    assert.equal(failed.cache.entryHitPercent, 20);
    assert.equal((await tracker.getDashboard("30d", { force: true })).cache.entryHitPercent, 40);
  } finally {
    Date.now = clock;
    release();
    tracker.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("an invalidation during a scan stays dirty and forced reads join one follow-up", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "idle-generation-"));
  let release!: () => void;
  let started!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const running = new Promise<void>((resolve) => { started = resolve; });
  let scans = 0;
  const tracker = new IdleCompactTracker(createFakeSettings(), new CompactionLedger(path.join(dir, "ledger.json")), async () => {
    const id = ++scans;
    if (id === 2) {
      started();
      await gate;
    }
    return [{ engine: "pi", atMs: Date.now(), entryCachedTokens: id, entryTotalTokens: 10, allCachedTokens: id, allTotalTokens: 10, callCount: 1 }];
  });
  try {
    await tracker.getDashboard("7d");
    const prior = tracker.getDashboard("7d", { force: true });
    await running;
    tracker.invalidateDashboardCache();
    const force = () => tracker.getDashboard("7d", { force: true });
    const next = Promise.all([force(), force()]);
    release();
    await prior;
    for (const snapshot of await next) assert.equal(snapshot.cache.entryHitPercent, 30);
    assert.equal(scans, 3);
    assert.equal((await tracker.getDashboard("7d")).cache.entryHitPercent, 30);
  } finally {
    release();
    tracker.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("a dashboard built while compaction is settling refreshes after the ledger write", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "idle-ledger-"));
  const tracker = new IdleCompactTracker(createFakeSettings(), new CompactionLedger(path.join(dir, "ledger.json")), async () => []);
  const bot = makeBotAgent("settling", "antigravity");
  const paseo = createFakePaseo(new Map([[bot.id, bot]]));
  try {
    await tracker.compactNow(bot.id, paseo);
    const messageId = bot.sentCommands[0]!.messageId!;
    const turnId = "acp:" + messageId;
    bot.usedTokens = 12_000;
    bot.tailEntries = [{ turnId, item: { type: "user_message", text: "/compact", clientMessageId: messageId } }];
    const ref = paseo.agents.ref(bot.id);
    const original = ref.timeline.refetch;
    let before;
    ref.timeline.refetch = async (options) => {
      before = await tracker.getDashboard("30d");
      return original(options);
    };
    paseo.agents.ref = () => ref;
    await tracker.onTurnEnded(hookAgent(bot), { kind: "completed" }, turnId, paseo);
    assert.equal(before.compactions.manualCount, 0);
    assert.equal((await tracker.getDashboard("30d")).refreshState, "refreshing");
    const current = await tracker.getDashboard("30d", { force: true });
    assert.equal(current.compactions.manualCount, 1);
    assert.equal(current.compactions.shedContextTokens, 308_000);
  } finally {
    tracker.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("explicit cold retry recovers immediately and stale readers see forced recovery in progress", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "idle-retry-"));
  let calls = 0;
  const tracker = new IdleCompactTracker(createFakeSettings(), new CompactionLedger(path.join(dir, "ledger.json")), async () => {
    if (++calls % 2) throw new Error("read interrupted");
    return [];
  });
  try {
    await assert.rejects(tracker.getDashboard("30d"), /interrupted/);
    assert.equal((await tracker.getDashboard("30d")).range, "30d");
    await assert.rejects(tracker.getDashboard("30d", { force: true }), /interrupted/);
    const recovery = tracker.getDashboard("30d", { force: true });
    assert.equal((await tracker.getDashboard("30d")).refreshState, "refreshing");
    await recovery;
    assert.equal((await tracker.getDashboard("30d")).refreshState, undefined);
    assert.equal(calls, 4);
  } finally {
    tracker.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("only opted-in cold callers get pending while legacy and forced requests share the scan", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "idle-pending-"));
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let scans = 0;
  const tracker = new IdleCompactTracker(createFakeSettings(), new CompactionLedger(path.join(dir, "ledger.json")), async () => {
    scans++;
    await gate;
    return [];
  });
  try {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let pendingReturned = false;
    const pending = tracker.getDashboardResponse("30d", { allowPending: true }).then((result) => {
      pendingReturned = true;
      return result;
    });
    const legacy = tracker.getDashboardResponse("30d", {});
    const forced = tracker.getDashboardResponse("30d", { allowPending: true, force: true });
    let completed = 0;
    for (const result of [legacy, forced]) void result.then(() => { completed++; });
    t.mock.timers.tick(1_999);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(pendingReturned, false);
    t.mock.timers.tick(1);
    assert.deepEqual(await pending, { pending: true });
    assert.equal(completed, 0);
    release();
    const ready = await legacy;
    assert.ok("range" in ready && ready.range === "30d");
    assert.equal(await forced, ready);
    assert.equal(await tracker.getDashboardResponse("30d", { allowPending: true }), ready);
    assert.equal(scans, 1);
  } finally {
    release();
    tracker.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("IC-1: evaluateEntry guards across awaits against cancelAgent and prevents concurrent double /compact", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "idle-compact-ic1-"));
  const ledger = new CompactionLedger(path.join(dir, "ledger.json"));
  const tracker = new IdleCompactTracker(createFakeSettings({ codexIdleMinutes: 30 }), ledger);
  try {
    // Subcase A: cancelAgent during awaited timeline.refetch must abort send and preserve skipped state.
    const oldTurnAt = Date.now() - 35 * 60_000;
    const agents = new Map<string, FakeAgentState>([
      [
        "codex-cancel",
        {
          id: "codex-cancel",
          workspaceId: "ws-1",
          parentAgentId: null,
          title: "Codex Cancel",
          provider: "codex",
          model: "gpt-6.3-astra",
          cwd: dir,
          background: false,
          archivedAt: null,
          activeTurn: null,
          status: "idle",
          usedTokens: 260_000,
          metadata: { "idle-compact.auto": true },
          labels: {},
          tailEntries: [{ turnId: "turn-1", item: { type: "assistant_message", text: "done" } }],
          sentCommands: [],
        },
      ],
      [
        "codex-race",
        {
          id: "codex-race",
          workspaceId: "ws-1",
          parentAgentId: null,
          title: "Codex Race",
          provider: "codex",
          model: "gpt-6.3-astra",
          cwd: dir,
          background: false,
          archivedAt: null,
          activeTurn: null,
          status: "idle",
          usedTokens: 260_000,
          metadata: { "idle-compact.auto": true },
          labels: {},
          tailEntries: [{ turnId: "turn-r1", item: { type: "assistant_message", text: "done" } }],
          sentCommands: [],
        },
      ],
    ]);

    const basePaseo = createFakePaseo(agents);
    let gateCancel!: () => void;
    let enteredCancel!: () => void;
    const cancelEntered = new Promise<void>((r) => { enteredCancel = r; });
    const cancelGate = new Promise<void>((r) => { gateCancel = r; });

    let gateRace!: () => void;
    let enteredRace!: () => void;
    const raceEntered = new Promise<void>((r) => { enteredRace = r; });
    const raceGate = new Promise<void>((r) => { gateRace = r; });

    let gating = false;
    const gatedPaseo = {
      ...basePaseo,
      agents: {
        ...basePaseo.agents,
        ref(id: string) {
          const ref = basePaseo.agents.ref(id);
          return {
            ...ref,
            timeline: {
              async refetch(opts?: unknown) {
                if (gating && id === "codex-cancel") {
                  enteredCancel();
                  await cancelGate;
                } else if (gating && id === "codex-race") {
                  enteredRace();
                  await raceGate;
                }
                return ref.timeline.refetch(opts as never);
              },
            },
          };
        },
      },
    } as unknown as PaseoApi;

    for (const id of ["codex-cancel", "codex-race"]) {
      const a = agents.get(id)!;
      await tracker.onTurnEnded(
        { id: a.id, workspaceId: a.workspaceId, parentAgentId: null, title: a.title, provider: a.provider, cwd: a.cwd, background: false, metadata: a.metadata } as PluginHookAgent,
        { kind: "completed" },
        a.tailEntries[0]!.turnId!,
        gatedPaseo,
      );
      // Force due time into the past by overriding internal entry timestamp via scheduled state.
      const internal = (tracker as unknown as { tracked: Map<string, { completedAtMs: number; dueAtMs: number | null }> }).tracked.get(id)!;
      internal.completedAtMs = oldTurnAt;
      internal.dueAtMs = oldTurnAt + 30 * 60_000;
    }

    gating = true;
    const evalCancelPromise = tracker.evaluateEntry("codex-cancel", gatedPaseo);
    await cancelEntered;
    tracker.cancelAgent("codex-cancel");
    assert.equal(tracker.snapshot().tracked.find((t) => t.agentId === "codex-cancel")?.state, "skipped");
    gateCancel();
    const cancelResult = await evalCancelPromise;
    assert.equal(cancelResult, false);
    assert.equal(agents.get("codex-cancel")!.sentCommands.length, 0);
    assert.equal(tracker.snapshot().tracked.find((t) => t.agentId === "codex-cancel")?.state, "skipped");

    // Subcase B: concurrent evaluateEntry + sweepAll + compactNow must send /compact strictly once and record once.
    const raceEvalPromise = tracker.evaluateEntry("codex-race", gatedPaseo);
    await raceEntered;
    const sweepPromise = tracker.sweepAll(gatedPaseo);
    const manualOverlap = await tracker.compactNow("codex-race", gatedPaseo);
    assert.equal(manualOverlap.ok, false);
    gateRace();
    const [r1, r2] = await Promise.all([raceEvalPromise, sweepPromise]);
    assert.equal(r1, true);
    assert.equal(r2.triggered, 0);
    assert.equal(agents.get("codex-race")!.sentCommands.length, 1);
    const raceRecords = ledger.snapshot().records.filter((r) => r.agentId === "codex-race" && r.outcome === "compacted");
    assert.equal(raceRecords.length, 1);

    // Subcase C (F1): applySettings during an in-flight evaluation must re-arm the timer in finally rather than stranding an overdue session.
    agents.set("codex-settings", {
      id: "codex-settings",
      workspaceId: "ws-1",
      parentAgentId: null,
      title: "Codex Settings",
      provider: "codex",
      model: "gpt-6.3-astra",
      cwd: dir,
      background: false,
      archivedAt: null,
      activeTurn: null,
      status: "idle",
      usedTokens: 260_000,
      metadata: { "idle-compact.auto": true },
      labels: {},
      tailEntries: [{ turnId: "turn-s1", item: { type: "assistant_message", text: "done" } }],
      sentCommands: [],
    });
    let settingsGated = false;
    let releaseSettings!: () => void;
    let enteredSettings!: () => void;
    const settingsEntered = new Promise<void>((r) => { enteredSettings = r; });
    const settingsGate = new Promise<void>((r) => { releaseSettings = r; });
    const settingsPaseo = {
      ...basePaseo,
      agents: {
        ...basePaseo.agents,
        ref(id: string) {
          const ref = basePaseo.agents.ref(id);
          return {
            ...ref,
            timeline: {
              async refetch(opts?: unknown) {
                if (id === "codex-settings" && settingsGated) {
                  settingsGated = false;
                  enteredSettings();
                  await settingsGate;
                }
                return ref.timeline.refetch(opts as never);
              },
            },
          };
        },
      },
    } as unknown as PaseoApi;

    gating = false;
    t.mock.timers.enable({ apis: ["setTimeout"] });
    await tracker.onTurnEnded(
      { id: "codex-settings", workspaceId: "ws-1", parentAgentId: null, title: "Codex Settings", provider: "codex", cwd: dir, background: false, metadata: { "idle-compact.auto": true } } as PluginHookAgent,
      { kind: "completed" },
      "turn-s1",
      settingsPaseo,
    );
    const sInternal = (tracker as unknown as { tracked: Map<string, { completedAtMs: number; dueAtMs: number | null }> }).tracked.get("codex-settings")!;
    sInternal.completedAtMs = oldTurnAt;
    sInternal.dueAtMs = oldTurnAt + 30 * 60_000;

    settingsGated = true;
    const firstEval = tracker.evaluateEntry("codex-settings", settingsPaseo);
    await settingsEntered;
    const compacted = new Promise<void>((resolve) => {
      tracker.subscribe(({ tracked }) => {
        if (tracked.some((entry) => entry.agentId === "codex-settings" && entry.state === "compacted")) {
          resolve();
        }
      });
    });
    tracker.applySettings(idleCompactSettings.schema.parse({ codexIdleMinutes: 31, tokenThreshold: 200_000 }), settingsPaseo);
    // Fire the overdue timer while the first evaluation still holds the lock.
    t.mock.timers.tick(0);
    releaseSettings();
    assert.equal(await firstEval, false);
    t.mock.timers.tick(0);
    await compacted;
    assert.equal(agents.get("codex-settings")!.sentCommands.length, 1);
    assert.equal(tracker.snapshot().tracked.find((t) => t.agentId === "codex-settings")?.state, "compacted");
  } finally {
    tracker.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("IC-2: runHydrateAgents never clobbers concurrent setSessionAuto or archived removals with stale snapshots", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "idle-compact-ic2-"));
  const ledger = new CompactionLedger(path.join(dir, "ledger.json"));
  const tracker = new IdleCompactTracker(createFakeSettings({ codexIdleMinutes: 30 }), ledger);
  try {
    const agents = new Map<string, FakeAgentState>([
      [
        "task-1",
        {
          id: "task-1",
          workspaceId: "ws-1",
          parentAgentId: null,
          title: "Task 1",
          provider: "codex",
          model: "gpt-6.3-astra",
          cwd: dir,
          background: false,
          archivedAt: null,
          activeTurn: null,
          status: "idle",
          usedTokens: 250_000,
          metadata: {},
          labels: {},
          tailEntries: [{ turnId: "t-1", item: { type: "assistant_message", text: "ok" } }],
          sentCommands: [],
        },
      ],
      [
        "task-2",
        {
          id: "task-2",
          workspaceId: "ws-1",
          parentAgentId: null,
          title: "Task 2",
          provider: "codex",
          model: "gpt-6.3-astra",
          cwd: dir,
          background: false,
          archivedAt: null,
          activeTurn: null,
          status: "idle",
          usedTokens: 100_000,
          metadata: {},
          labels: {},
          tailEntries: [],
          sentCommands: [],
        },
      ],
    ]);

    const basePaseo = createFakePaseo(agents);
    let releaseList!: () => void;
    let listEntered!: () => void;
    const enteredPromise = new Promise<void>((r) => { listEntered = r; });
    const listGate = new Promise<void>((r) => { releaseList = r; });

    const staleEntries = [...agents.values()].map((a) => ({
      agent: {
        id: a.id,
        workspaceId: a.workspaceId,
        parentAgentId: a.parentAgentId,
        title: a.title,
        provider: a.provider,
        model: a.model,
        cwd: a.cwd,
        background: a.background,
        internal: false,
        archivedAt: null,
        activeTurn: null,
        status: a.status,
        metadata: {},
        labels: {},
        lastUsage: { contextWindowUsedTokens: a.usedTokens },
        runtimeInfo: { model: a.model },
        persistence: null,
        updatedAt: new Date().toISOString(),
      },
    }));

    const paseo = {
      ...basePaseo,
      agents: {
        ...basePaseo.agents,
        async list() {
          listEntered();
          await listGate;
          return { entries: staleEntries, pageInfo: {} };
        },
      },
    } as unknown as PaseoApi;

    const hydratePromise = tracker.hydrateAgents(paseo, { force: true });
    await enteredPromise;

    // Concurrent local mutations while agents.list() is in flight:
    // 1. User enables auto-compact on task-1 -> becomes scheduled.
    const res = await tracker.setSessionAuto("task-1", true, paseo);
    assert.equal(res.ok, true);
    assert.equal(tracker.snapshot().tracked.find((t) => t.agentId === "task-1")?.state, "scheduled");
    // 2. task-2 gets tracked then archived/removed.
    tracker.onAgentCreated({ id: "task-2", workspaceId: "ws-1", parentAgentId: null, title: "Task 2", provider: "codex", cwd: dir, background: false, metadata: {} } as PluginHookAgent);
    tracker.cancelAgent("task-2", true);

    releaseList();
    await hydratePromise;

    const t1 = tracker.snapshot().tracked.find((t) => t.agentId === "task-1");
    assert.equal(t1?.autoEnabled, true);
    assert.equal(t1?.state, "scheduled");
    assert.equal(tracker.snapshot().tracked.find((t) => t.agentId === "task-2"), undefined);
  } finally {
    tracker.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("IC-5: stale compact_boundary never pollutes a newer compaction ledger entry, and manual /compact updates compactedAtMs", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "idle-compact-ic5-"));
  const origHome = process.env.HOME;
  const ledger = new CompactionLedger(path.join(dir, "ledger.json"));
  const tracker = new IdleCompactTracker(createFakeSettings(), ledger);
  try {
    const projectDir = path.join(dir, ".claude", "projects", dir.replace(/[^a-zA-Z0-9]/g, "-"));
    const { mkdir, writeFile } = await import("node:fs/promises");
    await mkdir(projectDir, { recursive: true });
    const oldBoundaryIso = new Date(Date.now() - 2 * 60 * 60_000).toISOString();
    const nowIso = new Date().toISOString();
    await writeFile(
      path.join(projectDir, "sess-ic5.jsonl"),
      [
        JSON.stringify({
          type: "system",
          subtype: "compact_boundary",
          timestamp: oldBoundaryIso,
          compactMetadata: { preTokens: 450_000, postTokens: 15_000 },
        }),
        JSON.stringify({
          type: "user",
          timestamp: nowIso,
          message: { role: "user", content: "continue" },
        }),
        JSON.stringify({
          type: "assistant",
          requestId: "req-1",
          timestamp: nowIso,
          message: { id: "m1", model: "claude-opus-5-6", usage: { input_tokens: 1000, cache_read_input_tokens: 79_000 } },
        }),
      ].join("\n"),
      "utf8",
    );

    // Subcase A: compactNow at 210k -> completes at 80k while transcript only contains a 2h-old 450k->15k boundary.
    const agents = new Map<string, FakeAgentState>([
      [
        "claude-ic5",
        {
          id: "claude-ic5",
          workspaceId: "ws-1",
          parentAgentId: null,
          title: "Claude IC5",
          provider: "claude",
          model: "claude-opus-5-6",
          cwd: dir,
          background: false,
          archivedAt: null,
          activeTurn: null,
          status: "idle",
          usedTokens: 210_000,
          persistenceSessionId: "sess-ic5",
          metadata: {},
          labels: {},
          tailEntries: [],
          sentCommands: [],
        },
      ],
    ]);

    const paseo = createFakePaseo(agents);
    const prevHome = os.homedir;
    // Redirect os.homedir() cleanly for observeSessionCacheStatus in this test.
    (os as { homedir: () => string }).homedir = () => dir;
    try {
      const compactRes = await tracker.compactNow("claude-ic5", paseo);
      assert.equal(compactRes.ok, true);
      const sentMsgId = agents.get("claude-ic5")!.sentCommands[0]!.messageId!;

      agents.get("claude-ic5")!.usedTokens = 80_000;
      agents.get("claude-ic5")!.tailEntries = [
        { turnId: "compact-turn-1", item: { type: "user_message", text: "/compact", clientMessageId: sentMsgId } },
      ];
      await tracker.onTurnEnded(
        { id: "claude-ic5", workspaceId: "ws-1", parentAgentId: null, title: "Claude IC5", provider: "claude", cwd: dir, background: false, metadata: {} } as PluginHookAgent,
        { kind: "completed" },
        "compact-turn-1",
        paseo,
      );

      const rec = ledger.snapshot().records.find((r) => r.agentId === "claude-ic5" && r.outcome === "compacted");
      assert.ok(rec);
      assert.equal(rec.preTokens, 210_000);
      assert.equal(rec.postTokens, 80_000);
      assert.equal(rec.savedContextTokens, 130_000);

      // Subcase B: user manually types /compact on a session whose previous compactedAtMs was 3 days ago.
      const threeDaysAgo = Date.now() - 3 * 24 * 60 * 60_000;
      const internal = (tracker as unknown as { tracked: Map<string, { compactedAtMs: number | null; turnId: string | null }> }).tracked.get("claude-ic5")!;
      internal.compactedAtMs = threeDaysAgo;
      internal.turnId = "old-turn";

      agents.get("claude-ic5")!.usedTokens = 45_000;
      agents.get("claude-ic5")!.tailEntries = [
        { turnId: "manual-user-compact-turn", item: { type: "user_message", text: "/compact" } },
      ];
      const beforeManual = Date.now();
      await tracker.onTurnEnded(
        { id: "claude-ic5", workspaceId: "ws-1", parentAgentId: null, title: "Claude IC5", provider: "claude", cwd: dir, background: false, metadata: {} } as PluginHookAgent,
        { kind: "completed" },
        "manual-user-compact-turn",
        paseo,
      );
      const afterSnap = tracker.snapshot().tracked.find((t) => t.agentId === "claude-ic5");
      assert.ok(afterSnap?.compactedAtMs && afterSnap.compactedAtMs >= beforeManual);
    } finally {
      (os as { homedir: () => string }).homedir = prevHome;
    }
  } finally {
    if (origHome !== undefined) process.env.HOME = origHome;
    tracker.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("IC-F1: auto-compaction skips busy agents (permission wait, backgroundWork, initializing, running with null activeTurn)", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "idle-compact-busy-"));
  const ledger = new CompactionLedger(path.join(dir, "ledger.json"));
  const tracker = new IdleCompactTracker(createFakeSettings({ codexIdleMinutes: 30, dryRun: false }), ledger);
  const oldTurnAt = Date.now() - 35 * 60_000;
  try {
    const cases: Array<[string, Partial<FakeAgentState>]> = [
      ["perm-list", { pendingPermissions: [{ id: "p1" }] }],
      ["perm-attn", { attentionReason: "permission" }],
      ["bg-work", { backgroundWork: { count: 1, runningCount: 1 } }],
      ["init", { status: "initializing" }],
      ["running-no-turn", { status: "running", activeTurn: null }],
    ];
    const agents = new Map<string, FakeAgentState>();
    for (const [id, extra] of cases) {
      agents.set(id, {
        id,
        workspaceId: "ws-1",
        parentAgentId: null,
        title: id,
        provider: "codex",
        model: "gpt-6.3-astra",
        cwd: dir,
        background: false,
        archivedAt: null,
        activeTurn: null,
        status: "idle",
        usedTokens: 320_000,
        metadata: { "idle-compact.auto": true },
        labels: {},
        tailEntries: [{ turnId: `t-${id}`, item: { type: "assistant_message", text: "done" } }],
        sentCommands: [],
      });
    }
    const paseo = createFakePaseo(agents);
    for (const [id, extra] of cases) {
      const a = agents.get(id)!;
      await tracker.onTurnEnded(
        { id: a.id, workspaceId: a.workspaceId, parentAgentId: null, title: a.title, provider: a.provider, cwd: a.cwd, background: false, metadata: a.metadata } as PluginHookAgent,
        { kind: "completed" },
        `t-${id}`,
        paseo,
      );
      const internal = (tracker as unknown as { tracked: Map<string, { completedAtMs: number; dueAtMs: number | null }> }).tracked.get(id)!;
      internal.completedAtMs = oldTurnAt;
      internal.dueAtMs = oldTurnAt + 30 * 60_000;
      Object.assign(a, extra);
      await tracker.evaluateEntry(id, paseo);
      assert.equal(a.sentCommands.length, 0, `${id} should not receive /compact`);
      const snap = tracker.snapshot().tracked.find((t) => t.agentId === id);
      assert.equal(snap?.state, "skipped", `${id} should skip cleanly instead of stranding scheduled`);
    }
  } finally {
    tracker.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("IC-F2: fast failure or completion arriving before session.send resolves never creates zombie pendingCompactions", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "idle-compact-fast-send-"));
  const ledger = new CompactionLedger(path.join(dir, "ledger.json"));
  const tracker = new IdleCompactTracker(createFakeSettings(), ledger);
  try {
    const agents = new Map<string, FakeAgentState>([
      [
        "claude-fail",
        {
          id: "claude-fail",
          workspaceId: "ws-1",
          parentAgentId: null,
          title: "Fail Fast",
          provider: "claude",
          model: "claude-opus-5-6",
          cwd: dir,
          background: false,
          archivedAt: null,
          activeTurn: null,
          status: "idle",
          usedTokens: 320_000,
          metadata: {},
          labels: {},
          tailEntries: [],
          sentCommands: [],
        },
      ],
      [
        "claude-ok",
        {
          id: "claude-ok",
          workspaceId: "ws-1",
          parentAgentId: null,
          title: "Complete Fast",
          provider: "claude",
          model: "claude-opus-5-6",
          cwd: dir,
          background: false,
          archivedAt: null,
          activeTurn: null,
          status: "idle",
          usedTokens: 320_000,
          metadata: {},
          labels: {},
          tailEntries: [],
          sentCommands: [],
        },
      ],
    ]);
    const basePaseo = createFakePaseo(agents);
    const racingPaseo = {
      ...basePaseo,
      agents: {
        ...basePaseo.agents,
        ref(id: string) {
          const ref = basePaseo.agents.ref(id);
          return {
            ...ref,
            async send(text: string, opts?: { messageId?: string }) {
              await ref.send(text, opts);
              const a = agents.get(id)!;
              if (id === "claude-fail") {
                a.tailEntries = [{ turnId: "turn-fail", item: { type: "user_message", text, clientMessageId: opts?.messageId } }];
                await tracker.onTurnEnded(
                  { id: a.id, workspaceId: a.workspaceId, parentAgentId: null, title: a.title, provider: a.provider, cwd: a.cwd, background: false, metadata: a.metadata } as PluginHookAgent,
                  { kind: "failed", error: { message: "boom" } },
                  "turn-fail",
                  basePaseo,
                );
              } else if (id === "claude-ok") {
                a.usedTokens = 18_000;
                a.tailEntries = [{ turnId: "turn-ok", item: { type: "user_message", text, clientMessageId: opts?.messageId } }];
                await tracker.onTurnEnded(
                  { id: a.id, workspaceId: a.workspaceId, parentAgentId: null, title: a.title, provider: a.provider, cwd: a.cwd, background: false, metadata: a.metadata } as PluginHookAgent,
                  { kind: "completed" },
                  "turn-ok",
                  basePaseo,
                );
              }
            },
          };
        },
      },
    } as unknown as PaseoApi;

    await tracker.compactNow("claude-fail", racingPaseo);
    assert.equal(ledger.snapshot().records.filter((r) => r.agentId === "claude-fail" && r.outcome === "failed").length, 1);
    assert.equal(tracker.snapshot().tracked.find((t) => t.agentId === "claude-fail")?.isRunning ?? false, false);
    const retryFail = await tracker.compactNow("claude-fail", basePaseo);
    assert.equal(retryFail.ok, true);

    await tracker.compactNow("claude-ok", racingPaseo);
    const okRec = ledger.snapshot().records.find((r) => r.agentId === "claude-ok" && r.outcome === "compacted");
    assert.ok(okRec);
    assert.equal(okRec.preTokens, 320_000);
    assert.equal(okRec.savedContextTokens, 302_000);
    const okTracked = tracker.snapshot().tracked.find((t) => t.agentId === "claude-ok");
    assert.equal(okTracked?.usedTokens, 18_000);
    assert.equal(okTracked?.isRunning, false);
  } finally {
    tracker.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("IC-F3/F4/F5/F6/F7: race guards, superseded compaction tail, null-turnId completion, Codex double-compact, and ledger resilience", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "idle-compact-f37-"));
  const { chmod, readdir, writeFile } = await import("node:fs/promises");
  const ledgerPath = path.join(dir, "ledger.json");
  const ledger = new CompactionLedger(ledgerPath);
  const tracker = new IdleCompactTracker(createFakeSettings({ codexIdleMinutes: 30 }), ledger);
  try {
    // F3: rapid setSessionAuto(true) -> setSessionAuto(false) must not leave autoEnabled=false entry scheduled
    const agents = new Map<string, FakeAgentState>([
      [
        "toggle-race",
        {
          id: "toggle-race",
          workspaceId: "ws-1",
          parentAgentId: null,
          title: "Toggle Race",
          provider: "codex",
          model: "gpt-6.3-astra",
          cwd: dir,
          background: false,
          archivedAt: null,
          activeTurn: null,
          status: "idle",
          usedTokens: 260_000,
          metadata: {},
          labels: {},
          tailEntries: [{ turnId: "t-1", item: { type: "assistant_message", text: "ok" } }],
          sentCommands: [],
        },
      ],
      [
        "agy-superseded",
        {
          id: "agy-superseded",
          workspaceId: "ws-1",
          parentAgentId: null,
          title: "Agy Superseded",
          provider: "antigravity",
          model: "gemini-4-neon",
          cwd: dir,
          background: false,
          archivedAt: null,
          activeTurn: null,
          status: "idle",
          usedTokens: 280_000,
          metadata: {},
          labels: {},
          tailEntries: [],
          sentCommands: [],
        },
      ],
      [
        "claude-null-turn",
        {
          id: "claude-null-turn",
          workspaceId: "ws-1",
          parentAgentId: null,
          title: "Null TurnId",
          provider: "claude",
          model: "claude-opus-5-6",
          cwd: dir,
          background: false,
          archivedAt: null,
          activeTurn: null,
          status: "idle",
          usedTokens: 260_000,
          metadata: {},
          labels: {},
          tailEntries: [],
          sentCommands: [],
        },
      ],
      [
        "codex-double",
        {
          id: "codex-double",
          workspaceId: "ws-1",
          parentAgentId: null,
          title: "Codex Double",
          provider: "codex",
          model: "gpt-6.3-astra",
          cwd: dir,
          background: false,
          archivedAt: null,
          activeTurn: null,
          status: "idle",
          usedTokens: 260_000,
          metadata: {},
          labels: {},
          tailEntries: [{ turnId: "t-dbl", item: { type: "assistant_message", text: "done" } }],
          sentCommands: [],
        },
      ],
    ]);
    const basePaseo = createFakePaseo(agents);
    let releaseToggle!: () => void;
    let toggleEntered!: () => void;
    const toggleEnteredP = new Promise<void>((r) => { toggleEntered = r; });
    const toggleGate = new Promise<void>((r) => { releaseToggle = r; });
    const togglePaseo = {
      ...basePaseo,
      agents: {
        ...basePaseo.agents,
        ref(id: string) {
          const ref = basePaseo.agents.ref(id);
          return {
            ...ref,
            timeline: {
              async refetch(opts?: unknown) {
                if (id === "toggle-race") {
                  toggleEntered();
                  await toggleGate;
                }
                return ref.timeline.refetch(opts as never);
              },
            },
          };
        },
      },
    } as unknown as PaseoApi;

    const enableP = tracker.setSessionAuto("toggle-race", true, togglePaseo);
    await toggleEnteredP;
    await tracker.setSessionAuto("toggle-race", false, basePaseo);
    releaseToggle();
    await enableP;
    const toggleSnap = tracker.snapshot().tracked.find((t) => t.agentId === "toggle-race");
    assert.equal(toggleSnap?.autoEnabled, false);
    assert.notEqual(toggleSnap?.state, "scheduled");

    // F4: superseded tail limit:1 still records completed compaction and clears pendingCompactions
    await tracker.compactNow("agy-superseded", basePaseo);
    const agyMsgId = agents.get("agy-superseded")!.sentCommands[0]!.messageId!;
    agents.get("agy-superseded")!.tailEntries = [{ turnId: "turn-2", item: { type: "user_message", text: "follow-up" } }];
    await tracker.onTurnEnded(
      { id: "agy-superseded", workspaceId: "ws-1", parentAgentId: null, title: "Agy Superseded", provider: "antigravity", cwd: dir, background: false, metadata: {} } as PluginHookAgent,
      { kind: "completed" },
      `acp:${agyMsgId}`,
      basePaseo,
    );
    assert.equal(ledger.snapshot().records.filter((r) => r.agentId === "agy-superseded" && r.outcome === "compacted").length, 1);
    assert.equal((await tracker.compactNow("agy-superseded", basePaseo)).ok, true);

    // F5: completed outcome with turnId: null must record compacted, never failed
    await tracker.compactNow("claude-null-turn", basePaseo);
    const nullMsgId = agents.get("claude-null-turn")!.sentCommands[0]!.messageId!;
    agents.get("claude-null-turn")!.usedTokens = 25_000;
    agents.get("claude-null-turn")!.tailEntries = [
      { turnId: null, item: { type: "user_message", text: "/compact", clientMessageId: nullMsgId } },
    ];
    await tracker.onTurnEnded(
      { id: "claude-null-turn", workspaceId: "ws-1", parentAgentId: null, title: "Null TurnId", provider: "claude", cwd: dir, background: false, metadata: {} } as PluginHookAgent,
      { kind: "completed" },
      null,
      basePaseo,
    );
    const nullRec = ledger.snapshot().records.find((r) => r.agentId === "claude-null-turn");
    assert.equal(nullRec?.outcome, "compacted");
    assert.equal(tracker.snapshot().tracked.find((t) => t.agentId === "claude-null-turn")?.state, "compacted");

    // F6: Codex compactNow followed by setSessionAuto(true) must not double-compact same turn
    await tracker.onTurnEnded(
      { id: "codex-double", workspaceId: "ws-1", parentAgentId: null, title: "Codex Double", provider: "codex", cwd: dir, background: false, metadata: {} } as PluginHookAgent,
      { kind: "completed" },
      "t-dbl",
      basePaseo,
    );
    await tracker.compactNow("codex-double", basePaseo);
    await tracker.setSessionAuto("codex-double", true, basePaseo);
    assert.notEqual(tracker.snapshot().tracked.find((t) => t.agentId === "codex-double")?.state, "scheduled");

    // F7: CompactionLedger quarantines corrupt JSON and survives non-writable ledger path in evaluateEntry
    const corruptDir = await mkdtemp(path.join(os.tmpdir(), "idle-compact-corrupt-"));
    try {
      const corruptPath = path.join(corruptDir, "ledger.json");
      await writeFile(corruptPath, "{ truncated", "utf8");
      const corruptLedger = new CompactionLedger(corruptPath);
      await corruptLedger.recordAttempt({
        agentId: "a1", title: "A1", engine: "codex", provider: "codex", model: null,
        trigger: "auto", outcome: "compacted", preTokens: 250_000,
      });
      const files = await readdir(corruptDir);
      assert.ok(files.some((f) => f.startsWith("ledger.json.corrupt-")), `expected corrupt backup in ${files.join(",")}`);
      assert.ok(files.includes("ledger.json.corrupt.json"));

      const roParent = path.join(corruptDir, "ro");
      await writeFile(roParent, "blocker", "utf8");
      const roLedger = new CompactionLedger(path.join(roParent, "ledger.json"));
      const roTracker = new IdleCompactTracker(createFakeSettings({ codexIdleMinutes: 30 }), roLedger);
      const roAgents = new Map<string, FakeAgentState>([[
        "codex-ro",
        {
          id: "codex-ro", workspaceId: "ws-1", parentAgentId: null, title: "RO", provider: "codex",
          model: "gpt-6.3-astra", cwd: dir, background: false, archivedAt: null, activeTurn: null,
          status: "idle", usedTokens: 260_000, metadata: { "idle-compact.auto": true }, labels: {},
          tailEntries: [{ turnId: "t-ro", item: { type: "assistant_message", text: "done" } }],
          sentCommands: [],
        },
      ]]);
      const roPaseo = createFakePaseo(roAgents);
      try {
        await roTracker.onTurnEnded(
          { id: "codex-ro", workspaceId: "ws-1", parentAgentId: null, title: "RO", provider: "codex", cwd: dir, background: false, metadata: { "idle-compact.auto": true } } as PluginHookAgent,
          { kind: "completed" },
          "t-ro",
          roPaseo,
        ).catch(() => {});
        const internal = (roTracker as unknown as { tracked: Map<string, { completedAtMs: number; dueAtMs: number | null }> }).tracked.get("codex-ro");
        if (internal) {
          internal.completedAtMs = Date.now() - 35 * 60_000;
          internal.dueAtMs = internal.completedAtMs + 30 * 60_000;
        }
        const ok = await roTracker.evaluateEntry("codex-ro", roPaseo);
        assert.equal(ok, true);
        assert.equal(roTracker.snapshot().tracked.find((t) => t.agentId === "codex-ro")?.state, "compacted");
        roTracker.dispose();
        const restart = new IdleCompactTracker(createFakeSettings(), new CompactionLedger(path.join(roParent, "ledger.json")));
        try {
          await restart.setSessionAuto("codex-ro", true, roPaseo);
          assert.notEqual(restart.snapshot().tracked[0]?.state, "scheduled");
          assert.equal(roAgents.get("codex-ro")!.sentCommands.length, 1);
        } finally {
          restart.dispose();
        }
      } finally {
        roTracker.dispose();
        await chmod(corruptDir, 0o700).catch(() => {});
      }
    } finally {
      await rm(corruptDir, { recursive: true, force: true });
    }
  } finally {
    tracker.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("an old tail read cannot settle a replacement compaction or resurrect an archived row", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "compact-fence-"));
  const file = path.join(dir, "ledger.json");
  const tracker = new IdleCompactTracker(createFakeSettings(), new CompactionLedger(file));
  try {
    for (const kind of ["completed", "failed"] as const) {
      const bot = makeBotAgent(kind, "claude");
      const agents = new Map([[bot.id, bot]]);
      const paseo = createFakePaseo(agents);
      const tail = (turnId: string) => [{
        turnId,
        item: { type: "user_message", text: "/compact", clientMessageId: bot.sentCommands.at(-1)!.messageId },
      }];
      tracker.onTurnStarted(hookAgent(bot));
      assert.ok((await tracker.compactNow(bot.id, paseo)).ok);
      bot.tailEntries = tail("old");
      const racing = createFakePaseo(agents, async () => {
        tracker.cancelAgent(bot.id, true);
        assert.ok((await tracker.compactNow(bot.id, paseo)).ok);
        bot.tailEntries = tail("replacement");
      });
      const outcome = kind === "completed" ? { kind } : { kind, error: { message: "old" } };
      await tracker.onTurnEnded(hookAgent(bot), outcome, "old", racing);
      assert.ok(!tracker.snapshot().tracked.some((row) => row.agentId === bot.id));
      assert.equal((await tracker.compactNow(bot.id, paseo)).ok, false);
      await tracker.onTurnEnded(hookAgent(bot), { kind: "completed" }, "replacement", paseo);
      assert.equal(bot.sentCommands.length, 2);
    }
    const recovered = new CompactionLedger(file);
    await recovered.ensureLoaded();
    assert.deepEqual(recovered.snapshot().records.map((r) => r.outcome), ["compacted", "compacted"]);
  } finally {
    tracker.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("failure of the preceding turn never consumes a queued compaction visible in the tail", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "compact-tail-"));
  const ledger = new CompactionLedger(path.join(dir, "ledger.json"));
  const tracker = new IdleCompactTracker(createFakeSettings(), ledger);
  try {
    const bot = makeBotAgent("queued", "claude");
    const paseo = createFakePaseo(new Map([[bot.id, bot]]));
    assert.ok((await tracker.compactNow(bot.id, paseo)).ok);
    bot.tailEntries = [{
      turnId: "next",
      item: { type: "user_message", text: "/compact", clientMessageId: bot.sentCommands[0]!.messageId },
    }];
    await tracker.onTurnEnded(hookAgent(bot), { kind: "canceled", reason: "user" }, "prior", paseo);
    assert.equal((await tracker.compactNow(bot.id, paseo)).ok, false);
    await tracker.onTurnEnded(hookAgent(bot), { kind: "completed" }, "next", paseo);
    assert.deepEqual(ledger.snapshot().records.map((r) => r.outcome), ["compacted"]);
  } finally {
    tracker.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("temporary loss of the ledger directory cannot turn recovery into an empty overwrite", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "compact-recovery-"));
  const root = path.join(dir, "data");
  const file = path.join(root, "ledger.json");
  const append = (ledger: CompactionLedger, atMs: number) => ledger.recordAttempt({
    atMs, agentId: "a", title: null, engine: "codex", provider: "codex", model: null,
    trigger: "auto", outcome: "compacted", preTokens: 300_000,
  });
  try {
    await append(new CompactionLedger(file), 1);
    const reopening = new CompactionLedger(file);
    await rename(root, root + ".saved");
    await writeFile(root, "temporarily unavailable");
    await reopening.ensureLoaded().catch(() => {});
    await rm(root);
    await rename(root + ".saved", root);
    await append(reopening, 2);
    const recovered = new CompactionLedger(file);
    await recovered.ensureLoaded();
    assert.deepEqual(recovered.snapshot().records.map((r) => r.atMs), [2, 1]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a new turn starting during the previous tail read stays running", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "compact-schedule-"));
  const tracker = new IdleCompactTracker(createFakeSettings(), new CompactionLedger(path.join(dir, "ledger.json")));
  try {
    const bot = makeBotAgent("busy", "claude");
    const agent = hookAgent(bot);
    tracker.onTurnStarted(agent);
    const paseo = createFakePaseo(new Map([[bot.id, bot]]), async () => {
      bot.status = "running";
      bot.activeTurn = { turnId: "next" };
      tracker.onTurnStarted(agent);
    });
    await tracker.onTurnEnded(agent, { kind: "completed" }, "turn-1", paseo);
    assert.equal(tracker.snapshot().tracked[0]?.isRunning, true);
    assert.equal(tracker.snapshot().tracked[0]?.dueAtMs, null);
  } finally {
    tracker.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("setSessionAuto arms delayed timers on persistent server.paseo rather than ephemeral caller-scoped ctx.paseo", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "compact-persistent-paseo-"));
  const bot = makeBotAgent("persist-bot", "claude");
  bot.usedTokens = 300_000;
  bot.tailEntries = [{ turnId: "t-1", item: { type: "assistant_message", text: "done" } }];
  const agents = new Map([[bot.id, bot]]);
  const persistentPaseo = createFakePaseo(agents);
  let callerClosed = false;
  const ephemeralCtxPaseo = {
    ...persistentPaseo,
    agents: {
      ...persistentPaseo.agents,
      ref(id: string) {
        if (callerClosed) throw new Error("Caller-scoped context.paseo is closed");
        const inner = persistentPaseo.agents.ref(id);
        return {
          ...inner,
          refresh: async () => {
            if (callerClosed) throw new Error("Caller-scoped context.paseo is closed");
            return inner.refresh();
          },
          send: async (...args: Parameters<typeof inner.send>) => {
            if (callerClosed) throw new Error("Caller-scoped context.paseo is closed");
            return inner.send(...args);
          },
          timeline: {
            refetch: async (opts?: Parameters<typeof inner.timeline.refetch>[0]) => {
              if (callerClosed) throw new Error("Caller-scoped context.paseo is closed");
              return inner.timeline.refetch(opts);
            },
          },
        };
      },
    },
  } as unknown as typeof persistentPaseo;

  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const tracker = new IdleCompactTracker(
    createFakeSettings({ claudeIdleMinutes: 1 }),
    new CompactionLedger(path.join(dir, "ledger.json")),
    undefined,
    persistentPaseo,
  );
  try {
    const res = await tracker.setSessionAuto(bot.id, true, ephemeralCtxPaseo);
    assert.equal(res.ok, true);
    // Simulate RPC handler return closing the caller-scoped ctx.paseo immediately.
    callerClosed = true;
    t.mock.timers.tick(61_000);
    await t.waitFor(() => assert.equal(bot.sentCommands.length, 1));
    assert.equal(bot.sentCommands[0]?.text, "/compact");
  } finally {
    tracker.dispose();
    t.mock.timers.reset();
    await rm(dir, { recursive: true, force: true });
  }
});

test("initial hydrateAgents failure after watch setup retries automatically and recovers", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "compact-hydrate-retry-"));
  const bot = makeBotAgent("retry-bot", "claude");
  const agents = new Map([[bot.id, bot]]);
  const basePaseo = createFakePaseo(agents);
  let fullListCalls = 0;
  const flakyPaseo = {
    ...basePaseo,
    agents: {
      ...basePaseo.agents,
      subscribe: () => () => {},
      list: async (opts?: { subscribe?: unknown }) => {
        if (opts?.subscribe) {
          return {
            entries: [],
            pageInfo: { hasMore: false, nextCursor: null },
            subscription: { release: async () => {} },
          };
        }
        fullListCalls += 1;
        if (fullListCalls === 1) throw new Error("transient startup error");
        return {
          entries: [{ agent: basePaseo.agents.ref(bot.id).current()! }],
          pageInfo: { hasMore: false, nextCursor: null },
        };
      },
    },
  } as unknown as typeof basePaseo;

  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const tracker = new IdleCompactTracker(
    createFakeSettings(),
    new CompactionLedger(path.join(dir, "ledger.json")),
    undefined,
    flakyPaseo,
  );
  try {
    await tracker.ensureWatchingAgents(flakyPaseo);
    await t.waitFor(() => assert.equal(fullListCalls, 1));
    assert.equal(tracker.isHydrated(), false);
    // Advance past 1s initial backoff -> automatic retry succeeds and hydrates bot.
    t.mock.timers.tick(1_100);
    await t.waitFor(() => assert.equal(tracker.isHydrated(), true));
    assert.ok(tracker.snapshot().tracked.some((row) => row.agentId === bot.id));
  } finally {
    tracker.dispose();
    t.mock.timers.reset();
    await rm(dir, { recursive: true, force: true });
  }
});

test("dispatch survives restart and duplicate completion settles only the matching attempt", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "idle-restart-"));
  const file = path.join(dir, "ledger.json");
  const bot = makeBotAgent("worker", "claude");
  const paseo = createFakePaseo(new Map([[bot.id, bot]]));
  const first = new IdleCompactTracker(createFakeSettings(), new CompactionLedger(file));
  const ledger = new CompactionLedger(file);
  let tracker: IdleCompactTracker | undefined;
  try {
    assert.ok((await first.compactNow(bot.id, paseo)).ok);
    const id = bot.sentCommands[0]!.messageId!;
    first.dispose();
    tracker = new IdleCompactTracker(createFakeSettings(), ledger);
    assert.equal((await tracker.compactNow(bot.id, paseo)).ok, false);
    assert.equal(bot.sentCommands.length, 1);
    bot.usedTokens = 50_000;
    bot.tailEntries = [{ turnId: "settled", item: { type: "user_message", text: "/compact", clientMessageId: id } }];
    for (let i = 0; i < 2; i++) await tracker.onTurnEnded(hookAgent(bot), { kind: "completed" }, "settled", paseo);
    assert.equal(ledger.snapshot().records.length, 1);
    const record = ledger.snapshot().records[0]!;
    assert.equal(record.attemptId, id);
    assert.equal(record.verificationState, "verified");
    assert.equal(record.savedContextTokens, 270_000);
    bot.tailEntries = [{ turnId: "new", item: { type: "user_message", text: "more work" } }];
    await tracker.onTurnEnded(hookAgent(bot), { kind: "completed" }, "new", paseo);
    assert.ok((await tracker.compactNow(bot.id, paseo)).ok);
  } finally {
    tracker?.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("out-of-band dispatch and exact effect attribution survive a ledger reload", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "idle-attempt-"));
  const file = path.join(dir, "ledger.json");
  const bot = makeBotAgent("worker", "codex");
  const paseo = createFakePaseo(new Map([[bot.id, bot]]));
  const first = new IdleCompactTracker(createFakeSettings(), new CompactionLedger(file));
  const ledger = new CompactionLedger(file);
  let tracker: IdleCompactTracker | undefined;
  try {
    assert.ok((await first.compactNow(bot.id, paseo)).ok);
    first.dispose();
    tracker = new IdleCompactTracker(createFakeSettings(), ledger);
    await ledger.ensureLoaded();
    const id = bot.sentCommands[0]!.messageId!;
    assert.equal(ledger.snapshot().records[0]?.verificationState, "pending");
    assert.equal((await tracker.compactNow(bot.id, paseo)).ok, false);
    assert.equal(bot.sentCommands.length, 1);
    await tracker.onTurnEnded(hookAgent(bot), { kind: "completed" }, "turn-1", paseo);
    await tracker.setSessionAuto(bot.id, true, paseo);
    assert.notEqual(tracker.snapshot().tracked[0]?.state, "scheduled");
    assert.equal(await ledger.recordPostCompactTokens(bot.id, 1000, Date.now(), null, "other"), false);
    assert.ok(await ledger.recordPostCompactTokens(bot.id, 4000, Date.now(), null, id));
    assert.equal(await ledger.recordPostCompactTurn(bot.id, 95, 2, Date.now() + 10, "other"), false);
    assert.ok(await ledger.recordPostCompactTurn(bot.id, 95, 2, Date.now() + 10, id));
    const reloaded = new CompactionLedger(file);
    await reloaded.ensureLoaded();
    assert.equal(reloaded.snapshot().records[0]?.verificationState, "verified");
    assert.equal(reloaded.snapshot().records[0]?.postCompactWarmCalls, 2);
  } finally {
    tracker?.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("an expired transcript blocks auto while manual dispatch and warm automatic dispatch remain available", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "idle-cache-"));
  const original = os.homedir;
  const tracker = new IdleCompactTracker(createFakeSettings(), new CompactionLedger(path.join(dir, "ledger.json")));
  try {
    const { mkdir } = await import("node:fs/promises");
    const project = path.join(dir, ".claude", "projects", dir.replace(/[^a-zA-Z0-9]/g, "-"));
    await mkdir(project, { recursive: true });
    os.homedir = () => dir;
    for (const cold of [true, false]) {
      const bot = makeBotAgent(cold ? "cold" : "warm", "claude");
      bot.cwd = dir;
      bot.persistenceSessionId = bot.id;
      const paseo = createFakePaseo(new Map([[bot.id, bot]]));
      await writeFile(path.join(project, bot.id + ".jsonl"), JSON.stringify({
        type: "assistant", requestId: "request", timestamp: new Date(Date.now() - (cold ? 360000 : 1000)).toISOString(),
        message: { id: "message", usage: { input_tokens: 100, cache_creation: { ephemeral_5m_input_tokens: 10 } } },
      }));
      bot.metadata["idle-compact.auto"] = true;
      await tracker.onTurnEnded(hookAgent(bot), { kind: "completed" }, "turn-1", paseo);
      const tracked = (tracker as unknown as { tracked: Map<string, { completedAtMs: number }> }).tracked;
      tracked.get(bot.id)!.completedAtMs -= 51 * 60_000;
      assert.equal(await tracker.evaluateEntry(bot.id, paseo), !cold);
      if (cold) {
        assert.equal(tracker.snapshot().tracked[0]?.reason, "cache-expired");
        assert.equal(bot.sentCommands.length, 0);
        assert.ok((await tracker.compactNow(bot.id, paseo)).ok);
      }
      assert.equal(bot.sentCommands.length, 1);
    }
  } finally {
    os.homedir = original;
    tracker.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("a later exact token sample verifies only its own dispatch, even after a restart and stale callback", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "idle-effects-"));
  const file = path.join(dir, "ledger.json");
  const bot = makeBotAgent("worker", "codex");
  const paseo = createFakePaseo(new Map([[bot.id, bot]]));
  const first = new IdleCompactTracker(createFakeSettings(), new CompactionLedger(file));
  const ledger = new CompactionLedger(file);
  let tracker: IdleCompactTracker | undefined;
  try {
    assert.ok((await first.compactNow(bot.id, paseo)).ok);
    const previous = bot.sentCommands[0]!.messageId!;
    bot.tailEntries = [{ turnId: "next", item: { type: "user_message", text: "next" } }];
    await first.onTurnEnded(hookAgent(bot), { kind: "completed" }, "next", paseo);
    assert.ok((await first.compactNow(bot.id, paseo)).ok);
    const current = bot.sentCommands[1]!.messageId!;
    first.dispose();
    tracker = new IdleCompactTracker(createFakeSettings(), ledger);
    bot.usedTokens = 20_000;
    for (const id of [previous, current]) {
      bot.tailEntries = [{ turnId: id, item: { type: "user_message", text: "/compact", clientMessageId: id } }];
      await tracker.onTurnEnded(hookAgent(bot), { kind: "completed" }, id, paseo);
    }
    assert.deepEqual(ledger.snapshot().records.map((r) => [r.attemptId, r.verificationState, r.postTokens]), [
      [current, "verified", 20_000], [previous, "unverified", null],
    ]);
  } finally {
    tracker?.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});
