import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  ASK_INBOX_FOLLOW_UP_SIBLING_META_KEY,
  type FollowUpSuggestionEvent,
} from "../shared/follow-up-suggestion";
import type { ProjectedTimelineRow } from "../shared/types";
import { ServerFollowUpSuggestionStore } from "./follow-up-suggestion-store";

function makeDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface FakeAgentRecord {
  workspaceId?: string | null;
  cwd?: string;
  provider?: string;
  model?: string | null;
  currentModeId?: string | null;
  thinkingOptionId?: string | null;
  status?: string;
  archivedAt?: string | null;
  background?: boolean;
  metadata?: Record<string, unknown>;
  pendingPermissions?: Array<{ id: string }>;
  timeline: () => Promise<{ entries: ProjectedTimelineRow[]; error?: string }>;
}

function makeFakePaseo(
  agents: Map<string, FakeAgentRecord>,
  options: {
    workspaceDirs?: Map<string, string>;
    createdCalls?: Array<Record<string, unknown>>;
    onCreate?: (workspaceId: string, opts: Record<string, unknown>) => Promise<{ id: string }>;
  } = {},
) {
  const workspaceDirs = options.workspaceDirs ?? new Map([["ws-1", "/repo"]]);
  const createdCalls = options.createdCalls ?? [];
  return {
    providers: {
      snapshot: async () => ({
        entries: [
          {
            provider: "claude",
            enabled: true,
            status: "ready",
            models: [{ id: "claude-opus-5-6", isDefault: true, isSelectable: true }],
          },
        ],
      }),
    },
    workspaces: {
      ref(workspaceId: string) {
        return {
          refresh: async () => {
            const dir = workspaceDirs.get(workspaceId);
            return dir ? { id: workspaceId, workspaceDirectory: dir, archivingAt: null } : null;
          },
          agents: {
            create: async (opts: Record<string, unknown>) => {
              createdCalls.push({ workspaceId, ...opts });
              if (options.onCreate) return options.onCreate(workspaceId, opts);
              const id = typeof opts.agentId === "string" ? opts.agentId : `created-${createdCalls.length}`;
              agents.set(id, {
                workspaceId,
                cwd: workspaceDirs.get(workspaceId) ?? "/repo",
                provider: "claude",
                model: "claude-opus-5-6",
                status: "running",
                timeline: async () => ({ entries: [] }),
              });
              return { id };
            },
          },
        };
      },
    },
    agents: {
      ref(id: string) {
        return {
          refresh: async () => {
            const entry = agents.get(id);
            return entry
              ? {
                  agent: {
                    id,
                    workspaceId: entry.workspaceId ?? "ws-1",
                    parentAgentId: null,
                    provider: entry.provider ?? "claude",
                    model: entry.model === undefined ? "claude-opus-5-6" : entry.model,
                    currentModeId: entry.currentModeId ?? null,
                    thinkingOptionId: entry.thinkingOptionId ?? null,
                    cwd: entry.cwd ?? "/repo",
                    title: id,
                    status: entry.status ?? "idle",
                    archivedAt: entry.archivedAt ?? null,
                    background: entry.background ?? false,
                    labels: {},
                    metadata: entry.metadata ?? {},
                    pendingPermissions: entry.pendingPermissions ?? [],
                  },
                }
              : null;
          },
          timeline: {
            refetch: async () => {
              const entry = agents.get(id);
              return entry ? entry.timeline() : { entries: [] };
            },
          },
        };
      },
    },
  };
}

function leapEntries(turnId: string, question: string): ProjectedTimelineRow[] {
  return [
    {
      turnId,
      seqStart: 1,
      timestamp: "2026-12-31T01:00:00.000Z",
      item: { type: "user_message", text: "聊聊设计" },
    },
    {
      turnId,
      seqStart: 2,
      timestamp: "2026-12-31T01:00:02.000Z",
      item: {
        type: "assistant_message",
        messageId: `msg-${turnId}`,
        text: `隐含假设是你在优化局部。\n\n**可直接追问 AI**：${question}`,
      },
    },
  ];
}

test("stale turn.after cannot resurrect a suggestion after turn.before starts a newer turn", async () => {
  const dir = await mkdtemp(join(tmpdir(), "follow-up-store-"));
  try {
    const seedEntries = leapEntries("turn-0", "现有方案最脆弱的单一假设是什么？");
    const firstRead = makeDeferred<{ entries: ProjectedTimelineRow[] }>();
    let callCount = 0;
    const agents = new Map<string, FakeAgentRecord>([
      [
        "agent-1",
        {
          timeline: () => {
            callCount += 1;
            return callCount === 1 ? Promise.resolve({ entries: seedEntries }) : firstRead.promise;
          },
        },
      ],
    ]);
    const paseo = makeFakePaseo(agents);
    const store = new ServerFollowUpSuggestionStore({
      stateFilePath: join(dir, "follow-up-dismissed.json"),
      retryDelayMs: 0,
    });
    const events: FollowUpSuggestionEvent[] = [];
    const unsub = store.subscribe("agent-1", (ev) => events.push(ev));

    await store.onTurnAfter({
      agent: { id: "agent-1", workspaceId: "ws-1", background: false, metadata: {} },
      turnId: "turn-0",
      outcomeKind: "completed",
      paseo: paseo as never,
    });
    assert.ok(store.getSnapshot("agent-1").suggestion);

    const pendingAfter = store.onTurnAfter({
      agent: { id: "agent-1", workspaceId: "ws-1", background: false, metadata: {} },
      turnId: "turn-A",
      outcomeKind: "completed",
      paseo: paseo as never,
    });

    store.onTurnBefore("agent-1", "turn-B");

    firstRead.resolve({ entries: leapEntries("turn-A", "如果删掉缓存层，整体延迟会怎样？") });
    await pendingAfter;

    assert.equal(store.getSnapshot("agent-1").suggestion, null);
    assert.equal(events.at(-1)?.suggestion, null);

    unsub();
    await store.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("dismiss is conditional on suggestionId, persists across restarts, and never blocks a newer turn", async () => {
  const dir = await mkdtemp(join(tmpdir(), "follow-up-persist-"));
  const stateFilePath = join(dir, "follow-up-dismissed.json");
  try {
    let currentEntries = leapEntries("turn-1", "如果把审批和执行彻底解耦，最大的风险是什么？");
    const agents = new Map<string, FakeAgentRecord>([
      ["agent-1", { timeline: async () => ({ entries: currentEntries }) }],
    ]);
    const paseo = makeFakePaseo(agents);

    const store1 = new ServerFollowUpSuggestionStore({ stateFilePath, retryDelayMs: 0 });
    await store1.onTurnAfter({
      agent: { id: "agent-1", workspaceId: "ws-1", background: false, metadata: {} },
      turnId: "turn-1",
      outcomeKind: "completed",
      paseo: paseo as never,
    });
    const id1 = store1.getSnapshot("agent-1").suggestion!.id;

    currentEntries = leapEntries("turn-2", "哪些现有监控指标其实没有指导过任何决策？");
    await store1.onTurnAfter({
      agent: { id: "agent-1", workspaceId: "ws-1", background: false, metadata: {} },
      turnId: "turn-2",
      outcomeKind: "completed",
      paseo: paseo as never,
    });
    const id2 = store1.getSnapshot("agent-1").suggestion!.id;
    assert.notEqual(id2, id1);

    await store1.dismiss("agent-1", id1);
    assert.equal(store1.getSnapshot("agent-1").suggestion?.id, id2);

    await store1.dismiss("agent-1", id2);
    assert.equal(store1.getSnapshot("agent-1").suggestion, null);
    await store1.dispose();

    const store2 = new ServerFollowUpSuggestionStore({ stateFilePath, retryDelayMs: 0 });
    const hydrated = await store2.ensureHydrated("agent-1", paseo as never);
    assert.equal(hydrated.suggestion, null);
    await store2.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("spawnTopic routes resident Bot sessions to createSideTopic, deduplicates retries across restarts, and rejects stale suggestions", async () => {
  const dir = await mkdtemp(join(tmpdir(), "follow-up-spawn-bot-"));
  const stateFilePath = join(dir, "follow-up-dismissed.json");
  try {
    const question = "在我的自动化流程里，还有哪些上游清理和下游守卫互相打架的假设冲突？";
    const agents = new Map<string, FakeAgentRecord>([
      ["flow-main", { workspaceId: "ws-flow", cwd: "/vault", timeline: async () => ({ entries: leapEntries("turn-1", question) }) }],
    ]);
    const paseo = makeFakePaseo(agents, { workspaceDirs: new Map([["ws-flow", "/vault"]]) });
    const botTopicCalls: Array<Record<string, unknown>> = [];
    const botService = {
      findActiveBotIdForAgent: (agentId: string) => (agentId === "flow-main" ? "flow" : null),
      createSideTopic: async (
        botId: string,
        title: string | undefined,
        _paseo: unknown,
        opts?: { agentId?: string; idempotencyKey?: string; initialPrompt?: string; clientMessageId?: string },
      ) => {
        botTopicCalls.push({ botId, title, ...opts });
        const id = opts?.agentId ?? "side-1";
        agents.set(id, { workspaceId: "ws-flow", cwd: "/vault", status: "running", timeline: async () => ({ entries: [] }) });
        return { ok: true, agentId: id, workspaceId: "ws-flow" };
      },
    };

    const store1 = new ServerFollowUpSuggestionStore({ stateFilePath, retryDelayMs: 0 });
    await store1.onTurnAfter({
      agent: { id: "flow-main", workspaceId: "ws-flow", background: false, metadata: {} },
      turnId: "turn-1",
      outcomeKind: "completed",
      paseo: paseo as never,
    });
    const sugId = store1.getSnapshot("flow-main").suggestion!.id;

    // Stale suggestionId must be rejected without creating any topic.
    const staleRes = await store1.spawnTopic({
      agentId: "flow-main",
      suggestionId: "sug-stale",
      paseo: paseo as never,
      botService,
    });
    assert.equal(staleRes.ok, false);
    assert.equal(staleRes.stale, true);
    assert.equal(botTopicCalls.length, 0);

    // Real spawn creates atomic Bot side topic with server-authoritative prompt and dismisses source pill.
    const first = await store1.spawnTopic({
      agentId: "flow-main",
      suggestionId: sugId,
      paseo: paseo as never,
      botService,
    });
    assert.equal(first.ok, true);
    assert.equal(first.botId, "flow");
    assert.ok(first.agentId);
    assert.equal(botTopicCalls.length, 1);
    assert.equal(botTopicCalls[0]!.initialPrompt, question);
    assert.ok(typeof botTopicCalls[0]!.idempotencyKey === "string");
    assert.ok(typeof botTopicCalls[0]!.clientMessageId === "string");
    assert.equal(store1.getSnapshot("flow-main").suggestion, null);

    // Repeat spawn after store restart recovers the exact same target topic without re-creating.
    await store1.dispose();
    const store2 = new ServerFollowUpSuggestionStore({ stateFilePath, retryDelayMs: 0 });
    const replay = await store2.spawnTopic({
      agentId: "flow-main",
      suggestionId: sugId,
      paseo: paseo as never,
      botService,
    });
    assert.equal(replay.ok, true);
    assert.equal(replay.agentId, first.agentId);
    assert.equal(replay.deduplicated, true);
    assert.equal(botTopicCalls.length, 1);
    await store2.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("spawnTopic stamps non-Bot sibling guard metadata and blocks silent cwd switches", async () => {
  const dir = await mkdtemp(join(tmpdir(), "follow-up-spawn-sibling-"));
  try {
    const question = "如果把校验逻辑前移到提交前，哪些人工复核可以直接退役？";
    const createdCalls: Array<Record<string, unknown>> = [];
    const agents = new Map<string, FakeAgentRecord>([
      ["plain-agent", { workspaceId: "ws-1", cwd: "/repo", timeline: async () => ({ entries: leapEntries("turn-1", question) }) }],
      ["subdir-agent", { workspaceId: "ws-1", cwd: "/repo/subdir", timeline: async () => ({ entries: leapEntries("turn-1", question) }) }],
    ]);
    const paseo = makeFakePaseo(agents, {
      workspaceDirs: new Map([["ws-1", "/repo"]]),
      createdCalls,
    });
    const noBot = {
      findActiveBotIdForAgent: () => null,
      createSideTopic: async () => ({ ok: false, error: "not a bot" }),
    };

    const store = new ServerFollowUpSuggestionStore({
      stateFilePath: join(dir, "follow-up-dismissed.json"),
      retryDelayMs: 0,
    });

    await store.onTurnAfter({
      agent: { id: "plain-agent", workspaceId: "ws-1", background: false, metadata: {} },
      turnId: "turn-1",
      outcomeKind: "completed",
      paseo: paseo as never,
    });
    const sugId = store.getSnapshot("plain-agent").suggestion!.id;

    const okRes = await store.spawnTopic({
      agentId: "plain-agent",
      suggestionId: sugId,
      paseo: paseo as never,
      botService: noBot,
    });
    assert.equal(okRes.ok, true);
    assert.equal(createdCalls.length, 1);
    assert.equal(createdCalls[0]!.prompt, question);
    const meta = createdCalls[0]!.metadata as Record<string, unknown>;
    assert.equal(meta[ASK_INBOX_FOLLOW_UP_SIBLING_META_KEY], true);

    // Mismatched cwd vs workspace root must refuse rather than silently switching directories (Red-Team #5).
    await store.onTurnAfter({
      agent: { id: "subdir-agent", workspaceId: "ws-1", background: false, metadata: {} },
      turnId: "turn-1",
      outcomeKind: "completed",
      paseo: paseo as never,
    });
    const subSugId = store.getSnapshot("subdir-agent").suggestion!.id;
    const mismatchRes = await store.spawnTopic({
      agentId: "subdir-agent",
      suggestionId: subSugId,
      paseo: paseo as never,
      botService: noBot,
    });
    assert.equal(mismatchRes.ok, false);
    assert.equal(createdCalls.length, 1);
    // Pill stays intact when spawn fails!
    assert.equal(store.getSnapshot("subdir-agent").suggestion?.id, subSugId);

    await store.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("compaction turn preserves active suggestion while failed turn and archive clear it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "follow-up-lifecycle-"));
  try {
    const entries = leapEntries("turn-1", "如果只保留一个质量门禁，哪一个最不可替代？");
    const agents = new Map<string, FakeAgentRecord>([
      ["agent-1", { workspaceId: "ws-1", timeline: async () => ({ entries }) }],
    ]);
    const paseo = makeFakePaseo(agents);
    const store = new ServerFollowUpSuggestionStore({
      stateFilePath: join(dir, "follow-up-dismissed.json"),
      retryDelayMs: 0,
    });

    await store.onTurnAfter({
      agent: { id: "agent-1", workspaceId: "ws-1", background: false, metadata: {} },
      turnId: "turn-1",
      outcomeKind: "completed",
      paseo: paseo as never,
    });
    const initialId = store.getSnapshot("agent-1").suggestion?.id;
    assert.ok(initialId);

    store.onTurnBefore("agent-1", "paseo-idle-compact:1");
    await store.onTurnAfter({
      agent: { id: "agent-1", workspaceId: "ws-1", background: false, metadata: {} },
      turnId: "paseo-idle-compact:1",
      outcomeKind: "completed",
      paseo: paseo as never,
    });
    assert.equal(store.getSnapshot("agent-1").suggestion?.id, initialId);

    await store.onTurnAfter({
      agent: { id: "agent-1", workspaceId: "ws-1", background: false, metadata: {} },
      turnId: "turn-2",
      outcomeKind: "failed",
      paseo: paseo as never,
    });
    assert.equal(store.getSnapshot("agent-1").suggestion, null);

    await store.onTurnAfter({
      agent: { id: "agent-1", workspaceId: "ws-1", background: false, metadata: {} },
      turnId: "turn-1",
      outcomeKind: "completed",
      paseo: paseo as never,
    });
    assert.ok(store.getSnapshot("agent-1").suggestion);
    store.clearWorkspace("ws-1");
    assert.equal(store.getSnapshot("agent-1").suggestion, null);

    await store.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
