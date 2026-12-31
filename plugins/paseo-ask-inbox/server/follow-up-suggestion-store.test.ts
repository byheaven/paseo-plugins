import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { FollowUpSuggestionEvent } from "../shared/follow-up-suggestion";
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

function makeFakePaseo(
  agents: Map<
    string,
    {
      workspaceId?: string | null;
      status?: string;
      archivedAt?: string | null;
      background?: boolean;
      metadata?: Record<string, unknown>;
      timeline: () => Promise<{ entries: ProjectedTimelineRow[]; error?: string }>;
    }
  >,
) {
  return {
    agents: {
      ref(id: string) {
        const entry = agents.get(id);
        return {
          refresh: async () =>
            entry
              ? {
                  agent: {
                    id,
                    workspaceId: entry.workspaceId ?? "ws-1",
                    parentAgentId: null,
                    provider: "claude",
                    cwd: "/repo",
                    title: id,
                    status: entry.status ?? "idle",
                    archivedAt: entry.archivedAt ?? null,
                    background: entry.background ?? false,
                    labels: {},
                    metadata: entry.metadata ?? {},
                  },
                }
              : null,
          timeline: {
            refetch: async () =>
              entry ? entry.timeline() : { entries: [] },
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
    const agents = new Map([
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

    // Next turn begins BEFORE turn-A's timeline read resolves.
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
    const agents = new Map([
      [
        "agent-1",
        {
          timeline: async () => ({ entries: currentEntries }),
        },
      ],
    ]);
    const paseo = makeFakePaseo(agents);

    const store1 = new ServerFollowUpSuggestionStore({ stateFilePath, retryDelayMs: 0 });
    await store1.onTurnAfter({
      agent: { id: "agent-1", workspaceId: "ws-1", background: false, metadata: {} },
      turnId: "turn-1",
      outcomeKind: "completed",
      paseo: paseo as never,
    });
    const snap1 = store1.getSnapshot("agent-1");
    assert.ok(snap1.suggestion);
    const id1 = snap1.suggestion.id;

    // Next turn produces a newer suggestion BEFORE a delayed dismiss for id1 arrives from another device.
    currentEntries = leapEntries("turn-2", "哪些现有监控指标其实没有指导过任何决策？");
    await store1.onTurnAfter({
      agent: { id: "agent-1", workspaceId: "ws-1", background: false, metadata: {} },
      turnId: "turn-2",
      outcomeKind: "completed",
      paseo: paseo as never,
    });
    const snap2 = store1.getSnapshot("agent-1");
    assert.ok(snap2.suggestion);
    const id2 = snap2.suggestion.id;
    assert.notEqual(id2, id1);

    // Late dismiss for id1 must NOT erase id2!
    await store1.dismiss("agent-1", id1);
    assert.equal(store1.getSnapshot("agent-1").suggestion?.id, id2);

    // Dismiss id2 explicitly and restart the store -> cold hydration must NOT resurrect id2.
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

test("compaction turn preserves active suggestion while failed turn and archive clear it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "follow-up-lifecycle-"));
  try {
    const entries = leapEntries("turn-1", "如果只保留一个质量门禁，哪一个最不可替代？");
    const agents = new Map([
      [
        "agent-1",
        {
          workspaceId: "ws-1",
          timeline: async () => ({ entries }),
        },
      ],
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

    // Idle compaction turn before/after must preserve the active suggestion.
    store.onTurnBefore("agent-1", "paseo-idle-compact:1");
    await store.onTurnAfter({
      agent: { id: "agent-1", workspaceId: "ws-1", background: false, metadata: {} },
      turnId: "paseo-idle-compact:1",
      outcomeKind: "completed",
      paseo: paseo as never,
    });
    assert.equal(store.getSnapshot("agent-1").suggestion?.id, initialId);

    // Failed turn clears it.
    await store.onTurnAfter({
      agent: { id: "agent-1", workspaceId: "ws-1", background: false, metadata: {} },
      turnId: "turn-2",
      outcomeKind: "failed",
      paseo: paseo as never,
    });
    assert.equal(store.getSnapshot("agent-1").suggestion, null);

    // Re-populate then archive workspace clears it.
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
