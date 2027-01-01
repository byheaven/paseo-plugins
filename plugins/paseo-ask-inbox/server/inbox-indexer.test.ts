import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  ERROR_ACK_AT_METADATA_KEY,
  DISMISSED_CARDS_METADATA_KEY,
  LAST_ERROR_METADATA_KEY,
  PENDING_CARD_METADATA_KEY,
  PENDING_CARDS_METADATA_KEY,
  STRUCTURED_CARD_TURNS_METADATA_KEY,
} from "../shared/ask-card";
import { hostInboxSnapshotSchema } from "../shared/inbox-snapshot";
import {
  LEGACY_ERROR_RETRY_METADATA_KEY,
  SMART_ROUTER_ERROR_RETRY_METADATA_KEY,
} from "../shared/recovery-contract";
import { resolveHistoryDetailFromTimeline } from "../shared/history-resolver";
import { extractPendingReplyFromTimeline } from "../shared/question-parser";
import { parseAskInboxConfig } from "../shared/settings";
import { InboxIndexer } from "./inbox-indexer";
import { listScheduleMeta, resetScheduleMetaCache } from "./schedule-meta";

interface MockRow {
  timestamp: string;
  turnId?: string;
  item: { [key: string]: unknown; type: string; text?: string; clientMessageId?: string; messageId?: string };
}

interface MockAgentRecord {
  id: string;
  workspaceId: string | null;
  title: string;
  cwd: string;
  provider: string;
  status: string;
  updatedAt: string;
  lastUserMessageAt: string | null;
  createdAt: string;
  archivedAt: string | null;
  labels: Record<string, string>;
  metadata: Record<string, unknown>;
  pendingPermissions: Array<Record<string, unknown>>;
  rows: MockRow[];
  background?: boolean;
  unavailable?: boolean;
}

function createIndexerHarness(records: MockAgentRecord[]) {
  const agents = new Map(records.map((r) => [r.id, r]));
  let timelineCalls = 0;

  const paseo = {
    hosts: {
      async list() {
        return { self: { serverId: "srv_test_host_a", label: "Host A" } };
      },
    },
    workspaces: {
      async list() {
        return {
          entries: [
            { id: "wks-1", title: "Workflow", name: "Workflow" },
          ],
          pageInfo: { hasMore: false, nextCursor: null },
        };
      },
    },
    agents: {
      async list() {
        return {
          entries: [...agents.values()].map((agent) => ({
            agent,
            project: { projectName: "notes", workspaceName: "Workflow" },
          })),
          pageInfo: { hasMore: false, nextCursor: null },
        };
      },
      ref(id: string) {
        const record = agents.get(id)!;
        return {
          async refresh() {
            return { agent: record };
          },
          timeline: {
            async refetch(opts: {
              direction?: string;
              limit?: number;
              cursor?: string;
            }) {
              timelineCalls += 1;
              if (record.unavailable) throw new Error("timeline temporarily unavailable");
              const rows = record.rows;
              if (opts.direction === "before" && opts.cursor) {
                const endIdx = Number(opts.cursor);
                const limit = opts.limit ?? 30;
                const startIdx = Math.max(0, endIdx - limit);
                return {
                  error: null,
                  gap: false,
                  staleCursor: false,
                  agent: record,
                  entries: rows.slice(startIdx, endIdx),
                  hasOlder: startIdx > 0,
                  startCursor: startIdx > 0 ? String(startIdx) : null,
                };
              }
              const limit = opts.limit ?? 15;
              const startIdx = Math.max(0, rows.length - limit);
              return {
                error: null,
                gap: false,
                staleCursor: false,
                agent: record,
                entries: rows.slice(startIdx),
                hasOlder: startIdx > 0,
                startCursor: startIdx > 0 ? String(startIdx) : null,
              };
            },
          },
        };
      },
    },
  };

  return {
    agents,
    paseo,
    getTimelineCalls: () => timelineCalls,
    resetTimelineCalls: () => {
      timelineCalls = 0;
    },
  };
}

test("a subscription reports an awaited agent and its release even without new timeline activity", async () => {
  const dir = await mkdtemp(join(tmpdir(), "workspace-wait-"));
  const when = "2026-12-05T07:00:00Z";
  const root = {
    id: "root", workspaceId: "wks-1", title: "Parent", cwd: "/project", provider: "mock",
    status: "idle", updatedAt: when, lastUserMessageAt: when, createdAt: when, archivedAt: null,
    labels: {}, metadata: {}, pendingPermissions: [], rows: [], waitingOn: 0, localWaitingOn: 0,
  };
  const child = { ...root, id: "child", labels: { "paseo.parent-agent-id": root.id } };
  const harness = createIndexerHarness([
    root, child, { ...root, id: "hidden", background: true, waitingOn: 1 },
    { ...root, id: "past", archivedAt: when, waitingOn: 1 },
    { ...root, id: "shell", waitingOn: 1, backgroundWork: { count: 1 } },
  ]);
  const indexer = new InboxIndexer({
    cacheFilePath: join(dir, "cache.json"), loadSchedules: async () => [], reconcileIntervalMs: 0,
  });
  try {
    const updates: string[][] = [];
    indexer.subscribe(snapshot => updates.push(hostInboxSnapshotSchema.parse(snapshot).awaitingWorkspaceIds ?? []));
    const refresh = () => indexer.refresh(harness.paseo as never);
    await refresh();
    child.waitingOn = 1;
    await refresh();
    root.waitingOn = root.localWaitingOn = 1;
    child.waitingOn = 0;
    await refresh();
    root.waitingOn = root.localWaitingOn = 0;
    await refresh();
    assert.deepEqual(updates, [[], ["wks-1"], []]);
  } finally {
    indexer.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("workspace time follows real turns across reads, missed scans, restarts and agent changes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "workspace-activity-"));
  const now = Date.parse("2026-12-18T00:20:00Z");
  const ago = (minutes: number) => new Date(now - minutes * 60_000).toISOString();
  const makeAgent = (id: string, minutes: number): MockAgentRecord => ({
    id, workspaceId: "wks-1", title: id, cwd: "/project", provider: "mock", status: "idle",
    updatedAt: ago(minutes), lastUserMessageAt: ago(minutes + 30), createdAt: ago(minutes + 60),
    archivedAt: null, labels: {}, metadata: {}, pendingPermissions: [],
    rows: [{ timestamp: ago(minutes), item: { type: "assistant_message", text: "Done." } }],
  });
  const old = makeAgent("old", 14_000);
  const recent = makeAgent("recent", 35);
  const harness = createIndexerHarness([
    old, recent, { ...makeAgent("helper", 1), background: true },
    { ...makeAgent("archived", 2), archivedAt: ago(1) },
    { ...makeAgent("child", 1), labels: { "paseo.parent-agent-id": recent.id } },
  ]);
  const create = () => new InboxIndexer({
    cacheFilePath: join(dir, "index-cache.json"), loadSchedules: async () => [], now: () => now,
    reconcileIntervalMs: 0,
  });
  let indexer = create();
  const read = async () => hostInboxSnapshotSchema.parse(await indexer.refresh(harness.paseo as never));
  try {
    const first = await read();
    assert.equal(first.workspaceActivityAtMs?.["wks-1"], Date.parse(ago(35)));
    assert.deepEqual(first.items, []);
    await indexer.flushDiskCache();
    indexer.dispose();
    indexer = create();
    recent.updatedAt = ago(9);
    recent.unavailable = true;
    harness.resetTimelineCalls();
    assert.equal((await read()).workspaceActivityAtMs?.["wks-1"], Date.parse(ago(35)));
    assert.equal(harness.getTimelineCalls(), 1);
    recent.unavailable = false;
    recent.rows.push({ timestamp: ago(9), item: { type: "notification" } });
    const settled = await read();
    assert.equal(settled.workspaceActivityAtMs?.["wks-1"], Date.parse(ago(35)));
    const updates: number[] = [];
    indexer.subscribe(snapshot => updates.push(snapshot.workspaceActivityAtMs!["wks-1"]));
    recent.updatedAt = ago(7);
    await read();
    assert.deepEqual(updates, []);
    recent.updatedAt = ago(5);
    recent.rows.push({ timestamp: ago(5), item: { type: "assistant_message", text: "Revised." } });
    await read();
    assert.deepEqual(updates, [Date.parse(ago(5))]);
    recent.archivedAt = ago(4);
    assert.equal((await read()).workspaceActivityAtMs?.["wks-1"], Date.parse(ago(14_000)));
    old.lastUserMessageAt = ago(3);
    old.updatedAt = ago(2);
    old.metadata[PENDING_CARD_METADATA_KEY] = {
      cardId: "choice", createdAt: ago(2), status: "pending",
      questions: [{ id: "q", number: 1, title: "Continue?", options: [], allowCustom: true, multiSelect: false }],
    };
    old.rows.push({ timestamp: ago(2), item: { type: "tool_call" } });
    const withCard = await read();
    assert.equal(withCard.items[0]?.kind, "structured-question");
    assert.equal(withCard.workspaceActivityAtMs?.["wks-1"], Date.parse(ago(2)));
  } finally {
    indexer.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("cold activity backfill bounds each refresh and backs off unavailable history", async () => {
  const dir = await mkdtemp(join(tmpdir(), "workspace-backfill-"));
  const original = "2026-10-05T07:00:00Z";
  let now = Date.parse("2026-12-05T07:00:00Z");
  const records: MockAgentRecord[] = Array.from({ length: 25 }, (_, index) => ({
    id: "a" + index, workspaceId: "wks-1", title: "Old", cwd: "/project", provider: "mock",
    status: "idle", createdAt: original, updatedAt: original, lastUserMessageAt: original,
    archivedAt: null, labels: {}, metadata: {}, pendingPermissions: [], unavailable: index === 0,
    rows: [{ timestamp: original, item: { type: "assistant_message", text: "Done." } }],
  }));
  const harness = createIndexerHarness(records);
  const indexer = new InboxIndexer({
    cacheFilePath: join(dir, "index-cache.json"), loadSchedules: async () => [],
    now: () => now, reconcileIntervalMs: 0,
  });
  const read = () => indexer.refresh(harness.paseo as never);
  try {
    await read();
    assert.ok(harness.getTimelineCalls() > 0 && harness.getTimelineCalls() < records.length);
    for (let i = 0; i < 6; i++) await read();
    assert.equal(harness.getTimelineCalls(), records.length);
    now += 20_000;
    await read();
    assert.equal(harness.getTimelineCalls(), records.length);
    records[0]!.unavailable = false;
    now += 6 * 60_000;
    await read();
    assert.equal(harness.getTimelineCalls(), records.length + 1);
  } finally {
    indexer.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("extra history reads never resume a closed provider with no local timeline", async () => {
  const dir = await mkdtemp(join(tmpdir(), "workspace-stored-"));
  const when = "2026-01-01T10:00:00Z";
  const agent: MockAgentRecord = {
    id: "legacy", workspaceId: "wks-1", title: "Old", cwd: "/project", provider: "mock",
    status: "closed", createdAt: when, updatedAt: when, lastUserMessageAt: when,
    archivedAt: null, labels: {}, metadata: {}, pendingPermissions: [],
    rows: [{ timestamp: when, item: { type: "assistant_message", text: "Done." } }],
  };
  const harness = createIndexerHarness([agent, { ...agent, id: "stored" }]);
  const legacy = new InboxIndexer({
    paseoHome: dir, cacheFilePath: join(dir, "legacy.json"), loadSchedules: async () => [], reconcileIntervalMs: 0,
  });
  try {
    await legacy.refresh(harness.paseo as never);
    assert.equal(harness.getTimelineCalls(), 0);
  } finally {
    legacy.dispose();
  }
  const database = new DatabaseSync(join(dir, "paseo.db"));
  database.exec("CREATE TABLE timeline_scopes (agent_id TEXT, subagent_id TEXT)");
  database.exec("INSERT INTO timeline_scopes VALUES ('stored', NULL), ('legacy', 'child')");
  database.close();
  const indexer = new InboxIndexer({
    paseoHome: dir, cacheFilePath: join(dir, "index-cache.json"), loadSchedules: async () => [], now: () => Date.parse("2026-12-05T07:00:00Z"),
    reconcileIntervalMs: 0,
  });
  try {
    const snapshot = await indexer.refresh(harness.paseo as never);
    assert.equal(harness.getTimelineCalls(), 1);
    assert.equal(snapshot.workspaceActivityAtMs?.["wks-1"], Date.parse(when));
  } finally {
    indexer.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("InboxIndexer reuses memory and persisted disk cache across reloads and backfills assistant replies beyond tail 15", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ask-inbox-indexer-"));
  const cachePath = join(dir, "index-cache.json");
  const nowIso = "2026-12-08T15:00:00.000Z";
  const nowMs = Date.parse(nowIso);

  const longTailRows: MockRow[] = [
    {
      timestamp: "2026-12-08T14:58:00.000Z",
      item: { type: "user_message", text: "Check deployment" },
    },
    {
      timestamp: "2026-12-08T14:59:00.000Z",
      item: {
        type: "assistant_message",
        text: "方案已就绪。\n\n❓ 待你回复\n1. 选择上线策略：\nA. 立即发布（推荐）\nB. 暂缓",
      },
    },
    ...Array.from({ length: 18 }, (_, i) => ({
      timestamp: `2026-12-08T14:59:${String(10 + i).padStart(2, "0")}.000Z`,
      item: { type: "tool_call", text: `post-step-${i}` },
    })),
  ];

  const idleNoQuestion: MockAgentRecord = {
    id: "agent-quiet",
    workspaceId: "wks-1",
    title: "Completed task",
    cwd: "/Users/demo/notes",
    provider: "better-paseo-antigravity",
    status: "closed",
    updatedAt: "2026-12-08T14:50:00.000Z",
    lastUserMessageAt: "2026-12-08T14:40:00.000Z",
    createdAt: "2026-12-08T14:30:00.000Z",
    archivedAt: null,
    labels: {},
    metadata: {},
    pendingPermissions: [],
    rows: [
      {
        timestamp: "2026-12-08T14:45:00.000Z",
        item: { type: "assistant_message", text: "全部完成，无需回复。" },
      },
    ],
  };

  const deepReplyQuestion: MockAgentRecord = {
    id: "agent-deep-question",
    workspaceId: "wks-1",
    title: "Release decision",
    cwd: "/Users/demo/notes",
    provider: "better-paseo-antigravity",
    status: "idle",
    updatedAt: "2026-12-08T14:59:30.000Z",
    lastUserMessageAt: "2026-12-08T14:58:00.000Z",
    createdAt: "2026-12-08T14:55:00.000Z",
    archivedAt: null,
    labels: {},
    metadata: {},
    pendingPermissions: [],
    rows: longTailRows,
  };

  const harness = createIndexerHarness([idleNoQuestion, deepReplyQuestion]);
  const indexer1 = new InboxIndexer({
    cacheFilePath: cachePath,
    loadSchedules: async () => [],
    reconcileIntervalMs: 0,
    now: () => nowMs,
  });

  try {
    const first = await indexer1.ensureSnapshot(harness.paseo as never);
    assert.equal(first.serverId, "srv_test_host_a");
    assert.equal(first.hostLabel, "Host A");
    assert.equal(first.items.length, 1);
    assert.equal(first.items[0]?.kind, "text-question");
    assert.equal(first.items[0]?.agentId, "agent-deep-question");
    assert.equal(harness.getTimelineCalls(), 3);

    harness.resetTimelineCalls();
    const second = await indexer1.refresh(harness.paseo as never);
    assert.equal(second.revision, first.revision);
    assert.equal(harness.getTimelineCalls(), 0);

    await indexer1.flushDiskCache();
    indexer1.dispose();

    const indexer2 = new InboxIndexer({
      cacheFilePath: cachePath,
      loadSchedules: async () => [],
      reconcileIntervalMs: 0,
      now: () => nowMs + 1000,
    });
    try {
      harness.resetTimelineCalls();
      const warmed = await indexer2.ensureSnapshot(harness.paseo as never);
      assert.equal(warmed.items.length, 1);
      assert.equal(warmed.items[0]?.agentId, "agent-deep-question");
      assert.equal(harness.getTimelineCalls(), 0);
    } finally {
      indexer2.dispose();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("listScheduleMeta returns empty immediately without spawning CLI when schedules directory is missing or empty", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ask-inbox-sched-"));
  const prevHome = process.env.PASEO_HOME;
  const prevPath = process.env.PATH;
  try {
    process.env.PASEO_HOME = dir;
    process.env.PATH = "";
    resetScheduleMetaCache();
    const t0 = performance.now();
    const entries = await listScheduleMeta(true);
    const elapsedMs = performance.now() - t0;
    assert.deepEqual(entries, []);
    assert.ok(elapsedMs < 50, `expected <50ms without CLI spawn, got ${elapsedMs.toFixed(1)}ms`);
  } finally {
    if (prevHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = prevHome;
    if (prevPath === undefined) delete process.env.PATH;
    else process.env.PATH = prevPath;
    resetScheduleMetaCache();
    await rm(dir, { recursive: true, force: true });
  }
});

test("InboxIndexer suppresses agents actively waiting for error-retry and propagates retrySummary on terminal errors", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ask-inbox-retry-idx-"));
  const cachePath = join(dir, "index-cache.json");
  const nowMs = Date.parse("2026-12-09T07:30:00.000Z");
  const errIso = "2026-12-09T07:29:00.000Z";

  const harness = createIndexerHarness([
    {
      id: "agent-retrying",
      workspaceId: "wks-1",
      title: "重试中任务",
      cwd: "/Users/demo/notes",
      provider: "better-paseo-antigravity",
      status: "error",
      updatedAt: errIso,
      lastUserMessageAt: "2026-12-09T07:28:00.000Z",
      createdAt: "2026-12-09T07:28:00.000Z",
      archivedAt: null,
      labels: {},
      pendingPermissions: [],
      rows: [],
      lastError: "Antigravity CLI closed output or exited (exit code 2).",
      attentionReason: "error",
      attentionTimestamp: errIso,
      metadata: {
        [SMART_ROUTER_ERROR_RETRY_METADATA_KEY]: {
          jobId: "j-retry",
          provider: "better-paseo-antigravity",
          model: "gemini-4-neon",
          category: "process_exit",
          reasonMessage: "Antigravity CLI closed output or exited (exit code 2).",
          stoppedAt: errIso,
          dueAt: "2026-12-09T07:30:20.000Z",
          baseline: "2026-12-09T07:28:00.000Z",
          attempts: 0,
          maxAttempts: 2,
          lastSentAt: null,
          status: "waiting",
          statusNote: null,
          history: [],
        },
      },
    } as never,
    {
      id: "agent-legacy-retrying",
      workspaceId: "wks-1",
      title: "旧版重试中任务",
      cwd: "/Users/demo/notes",
      provider: "better-paseo-antigravity",
      status: "error",
      updatedAt: errIso,
      lastUserMessageAt: "2026-12-09T07:28:00.000Z",
      createdAt: "2026-12-09T07:28:00.000Z",
      archivedAt: null,
      labels: {},
      pendingPermissions: [],
      rows: [],
      lastError: "Antigravity CLI closed output or exited (exit code 2).",
      attentionReason: "error",
      attentionTimestamp: errIso,
      metadata: {
        [LEGACY_ERROR_RETRY_METADATA_KEY]: {
          jobId: "j-retry-legacy",
          status: "waiting",
        },
      },
    } as never,
    {
      id: "agent-exhausted",
      workspaceId: "wks-1",
      title: "已耗尽重试任务",
      cwd: "/Users/demo/notes",
      provider: "better-paseo-antigravity",
      status: "error",
      updatedAt: errIso,
      lastUserMessageAt: "2026-12-09T07:28:00.000Z",
      createdAt: "2026-12-09T07:28:00.000Z",
      archivedAt: null,
      labels: {},
      pendingPermissions: [],
      rows: [],
      lastError: "Antigravity CLI closed output or exited (exit code 2).",
      attentionReason: "error",
      attentionTimestamp: errIso,
      metadata: {
        [LAST_ERROR_METADATA_KEY]: {
          turnId: "t-final",
          message: "Antigravity CLI closed output or exited (exit code 2).",
          occurredAt: errIso,
          retrySummary: {
            disposition: "exhausted",
            category: "process_exit",
            attempts: 2,
            maxAttempts: 2,
            history: [{ attempt: 1, at: errIso, error: "exit code 2" }],
          },
        },
      },
    } as never,
  ]);

  const indexer = new InboxIndexer({
    cacheFilePath: cachePath,
    loadSchedules: async () => [],
    reconcileIntervalMs: 0,
    now: () => nowMs,
  });

  try {
    const snap = await indexer.ensureSnapshot(harness.paseo as never);
    assert.equal(snap.items.length, 1);
    assert.equal(snap.items[0]?.kind, "error");
    assert.equal(snap.items[0]?.agentId, "agent-exhausted");
    if (snap.items[0]?.kind === "error") {
      assert.equal(snap.items[0].retrySummary?.disposition, "exhausted");
      assert.equal(snap.items[0].retrySummary?.attempts, 2);
    }
  } finally {
    indexer.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("InboxIndexer, pending question parser, and history resolver preserve unanswered questions and reports across /compact turns", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ask-inbox-compact-idx-"));
  const cachePath = join(dir, "index-cache.json");
  const nowMs = Date.parse("2026-12-09T08:30:00.000Z");

  const rowsAfterCompact: MockRow[] = [
    {
      timestamp: "2026-12-09T07:50:00.000Z",
      turnId: "t-ask",
      item: { type: "user_message", text: "评估迁移方案" },
    },
    {
      timestamp: "2026-12-09T07:51:00.000Z",
      turnId: "t-ask",
      item: {
        type: "assistant_message",
        text: "方案对比完成。\n\n1. 选择哪条路线？\nA. 路线 A（推荐）\nB. 路线 B\n\n❓ 待你回复\n决定路线。",
      },
    },
    {
      timestamp: "2026-12-09T08:25:00.000Z",
      turnId: "acp:paseo-idle-compact:t-ask",
      item: {
        type: "user_message",
        text: "/compact",
        clientMessageId: "paseo-idle-compact:t-ask",
      },
    },
    {
      timestamp: "2026-12-09T08:25:03.000Z",
      turnId: "acp:paseo-idle-compact:t-ask",
      item: {
        type: "notification",
        text: "Turn ended without returning text or tool results.",
      },
    },
  ];

  const harness = createIndexerHarness([
    {
      id: "agent-question-compacted",
      workspaceId: "wks-1",
      title: "Nova",
      cwd: "/Users/demo/notes",
      provider: "better-paseo-antigravity",
      status: "idle",
      updatedAt: "2026-12-09T08:25:03.000Z",
      lastUserMessageAt: "2026-12-09T08:25:00.500Z",
      createdAt: "2026-12-09T07:50:00.000Z",
      archivedAt: null,
      labels: {},
      metadata: {},
      pendingPermissions: [],
      rows: rowsAfterCompact,
    },
  ]);

  const indexer = new InboxIndexer({
    cacheFilePath: cachePath,
    loadSchedules: async () => [],
    reconcileIntervalMs: 0,
    now: () => nowMs,
  });

  try {
    const snap = await indexer.ensureSnapshot(harness.paseo as never);
    assert.equal(snap.items.length, 1);
    assert.equal(snap.items[0]?.kind, "text-question");
    assert.equal(snap.items[0]?.agentId, "agent-question-compacted");
    assert.equal(snap.workspaceActivityAtMs?.["wks-1"], Date.parse(rowsAfterCompact[1]!.timestamp));

    const pending = extractPendingReplyFromTimeline(
      rowsAfterCompact,
      Date.parse("2026-12-09T08:25:00.500Z"),
    );
    assert.ok(pending);
    assert.equal(pending.parsed.questions.length, 1);

    const historyRows: MockRow[] = [
      ...rowsAfterCompact,
      {
        timestamp: "2026-12-09T08:26:00.000Z",
        turnId: "t-reply",
        item: { type: "user_message", text: "1A" },
      },
      {
        timestamp: "2026-12-09T08:27:00.000Z",
        turnId: "t-reply",
        item: { type: "assistant_message", text: "好的，按路线 A 执行。" },
      },
    ];
    const resolved = resolveHistoryDetailFromTimeline(historyRows, {
      kind: "text-question",
      replyAtIso: "2026-12-09T07:51:00.000Z",
      handledAtMs: Date.parse("2026-12-09T08:26:00.000Z"),
    });
    assert.equal(resolved?.userReplyText, "1A");
    assert.equal(resolved?.followUpText, "好的，按路线 A 执行。");
  } finally {
    indexer.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("InboxIndexer surfaces Paseo 0.20.3 structured mcp server.tool identity on wrapped MCP approvals", async () => {
  const dir = await mkdtemp(join(tmpdir(), "paseo-inbox-mcp-"));
  const cachePath = join(dir, "index-cache.json");
  const nowMs = Date.parse("2026-12-09T10:00:00.000Z");

  const harness = createIndexerHarness([
    {
      id: "agent-mcp-approval",
      workspaceId: "wks-1",
      title: "Host A MCP Task",
      cwd: "/Users/demo/notes",
      provider: "better-paseo-antigravity",
      status: "running",
      updatedAt: "2026-12-09T09:59:50.000Z",
      lastUserMessageAt: "2026-12-09T09:59:00.000Z",
      createdAt: "2026-12-09T09:58:00.000Z",
      archivedAt: null,
      labels: {},
      metadata: {},
      pendingPermissions: [
        {
          id: "perm-mcp-1",
          kind: "tool",
          name: "call_mcp_tool",
          title: "call_mcp_tool",
          mcp: { server: "paseo", tool: "create_workspace" },
          input: { isolation: "worktree" },
        },
      ],
      rows: [],
    },
  ]);

  const indexer = new InboxIndexer({
    cacheFilePath: cachePath,
    loadSchedules: async () => [],
    reconcileIntervalMs: 0,
    now: () => nowMs,
  });

  try {
    const snap = await indexer.ensureSnapshot(harness.paseo as never);
    assert.equal(snap.items.length, 1);
    const item = snap.items[0];
    assert.equal(item?.kind, "permission");
    if (item?.kind === "permission") {
      assert.equal(item.requestTitle, "paseo.create_workspace");
    }
  } finally {
    indexer.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("the return target and card badges follow bot metadata across shared workspaces", async () => {
  const dir = await mkdtemp(join(tmpdir(), "inbox-identity-"));
  const now = new Date().toISOString();
  const task: MockAgentRecord = {
    id: "task", workspaceId: "wks-1", title: "Task", provider: "mock", status: "idle",
    cwd: "/plugin-data/personal-assistants/bots/primary/workspace",
    updatedAt: now, lastUserMessageAt: now, createdAt: now, archivedAt: null,
    labels: {}, metadata: {}, rows: [],
    pendingPermissions: [{ id: "approval", kind: "tool", name: "read", input: {} }],
  };
  const primary = {
    ...task, id: "resident", title: "Assistant", metadata: { "personal-assistants.bot-id": "primary" },
  };
  const harness = createIndexerHarness([
    { ...task, id: "child", labels: { "paseo.parent-agent-id": task.id } },
    { ...task, id: "delegated", metadata: { "personal-assistants.delegated-bot-id": "primary" } },
    task, primary,
  ]);
  const indexer = new InboxIndexer({
    cacheFilePath: join(dir, "index-cache.json"), loadSchedules: async () => [], reconcileIntervalMs: 0,
  });
  try {
    const read = async () => hostInboxSnapshotSchema.parse(await indexer.refresh(harness.paseo as never));
    const snapshot = await read();
    assert.equal(snapshot.primaryReturnTarget?.agentId, primary.id);
    assert.equal(snapshot.items.length, 4);
    assert.deepEqual(snapshot.items.filter((item) => item.isBot).map((item) => item.agentId), [primary.id]);
    harness.agents.delete(primary.id);
    assert.equal((await read()).primaryReturnTarget, null);
  } finally {
    indexer.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("every bot source gets inbox badges, and only an unambiguous primary becomes the return target", async () => {
  const dir = await mkdtemp(join(tmpdir(), "inbox-sources-"));
  const now = new Date().toISOString();
  const session = (id: string, markers: Partial<MockAgentRecord> = {}): MockAgentRecord => ({
    id, workspaceId: "wks-1", title: id, provider: "mock", status: "idle", cwd: "/shared",
    updatedAt: now, lastUserMessageAt: now, createdAt: now, archivedAt: null,
    labels: {}, metadata: {}, rows: [],
    pendingPermissions: [{ id: "approval", kind: "tool", name: "read", input: {} }],
    ...markers,
  });
  const declared = (id: string) =>
    session(id, { metadata: { "bot-identity.id": `acme:${id}`, "bot-identity.primary": true } });
  const harness = createIndexerHarness([
    session("topic", { workspaceId: "wks-archived", labels: { "paseo-bots.bot": "r" } }),
    session("asked", { labels: { "paseo-bots.bot": "r", "paseo-bots.asked-by": "other" } }),
    session("routine", { labels: { "paseo-bots.bot": "r", "paseo-bots.routine": "daily" } }),
    session("titler", { labels: { "paseo-bots.helper": "auto-rename" } }),
    session("custom-helper", { metadata: { "bot-identity.id": "acme:lead", "bot-identity.role": "helper" } }),
    session("child", { labels: { "paseo.parent-agent-id": "lead", "bot-identity.id": "acme:lead" } }),
    session("neighbour"),
    declared("lead"),
  ]);
  const indexer = new InboxIndexer({
    cacheFilePath: join(dir, "index-cache.json"), loadSchedules: async () => [], reconcileIntervalMs: 0,
  });
  try {
    const read = async () => hostInboxSnapshotSchema.parse(await indexer.refresh(harness.paseo as never));
    const snapshot = await read();
    assert.deepEqual(snapshot.items.map((item) => item.agentId).sort(),
      ["asked", "child", "lead", "neighbour", "routine", "topic"]);
    assert.deepEqual(snapshot.items.filter((item) => item.isBot).map((item) => item.agentId).sort(), ["lead", "topic"]);
    assert.equal(snapshot.primaryReturnTarget?.agentId, "lead");
    assert.deepEqual(snapshot.primaryReturnCandidates, [
      { serverId: "srv_test_host_a", agentId: "lead", label: "lead", source: "custom" },
    ]);

    harness.agents.set("rival", declared("rival"));
    assert.equal((await read()).primaryReturnTarget, null);
    assert.equal((await read()).primaryReturnCandidates?.length, 2);
    harness.agents.set("assistant", session("assistant", { metadata: { "personal-assistants.bot-id": "primary" } }));
    assert.equal((await read()).primaryReturnTarget?.agentId, "assistant");

    // Closed sessions without persistence must not become return targets; resumable closed ones stay eligible.
    harness.agents.set(
      "assistant",
      session("assistant", {
        status: "closed",
        persistence: null,
        metadata: { "personal-assistants.bot-id": "primary" },
      }),
    );
    assert.equal((await read()).primaryReturnTarget, null);
    harness.agents.set(
      "assistant",
      session("assistant", {
        status: "closed",
        persistence: { sessionId: "sess-resumable" },
        metadata: { "personal-assistants.bot-id": "primary" },
      }),
    );
    assert.equal((await read()).primaryReturnTarget?.agentId, "assistant");
  } finally {
    indexer.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("InboxIndexer surfaces multiple pending structured cards independently, hides streaming-turn card while keeping older cards visible during side runs, and coexists with later scheduled reports", async () => {
  const dir = await mkdtemp(join(tmpdir(), "inbox-multi-card-"));
  const nowMs = Date.parse("2026-12-19T08:10:00.000Z");
  const runningBot: MockAgentRecord = {
    id: "bot-running",
    workspaceId: "wks-bot",
    title: "Worker Bot",
    cwd: "/project",
    provider: "better-paseo-antigravity",
    status: "running",
    createdAt: "2026-12-19T05:00:00.000Z",
    updatedAt: "2026-12-19T08:05:00.000Z",
    lastUserMessageAt: "2026-12-19T08:04:00.000Z",
    archivedAt: null,
    labels: {},
    metadata: {
      "personal-assistants.bot-id": "worker-bot",
      [PENDING_CARDS_METADATA_KEY]: [
        {
          cardId: "card-finished",
          createdAt: "2026-12-19T07:50:00.000Z",
          summary: "已完成的旧卡",
          questions: [
            {
              id: "q-1",
              number: 1,
              title: "旧卡问题？",
              options: [{ letter: "A", label: "是", recommended: true }],
              multiSelect: false,
              allowCustom: true,
            },
          ],
          status: "pending",
          originTurnId: "t-old",
        },
        {
          cardId: "card-streaming",
          createdAt: "2026-12-19T08:05:00.000Z",
          summary: "本轮流式生成的新卡",
          questions: [
            {
              id: "q-2",
              number: 1,
              title: "新卡问题？",
              options: [{ letter: "A", label: "是", recommended: true }],
              multiSelect: false,
              allowCustom: true,
            },
          ],
          status: "pending",
          originTurnId: "t-running",
          awaitingTurnEnd: true,
        },
      ],
    },
    pendingPermissions: [],
    rows: [],
  };

  const schedWithCardAndReport: MockAgentRecord = {
    id: "sched-both",
    workspaceId: "wks-1",
    title: "每日简报",
    cwd: "/project",
    provider: "better-paseo-antigravity",
    status: "idle",
    createdAt: "2026-12-19T06:00:00.000Z",
    updatedAt: "2026-12-19T08:00:00.000Z",
    lastUserMessageAt: "2026-12-19T06:00:00.000Z",
    archivedAt: null,
    labels: { "paseo.schedule-id": "sched-daily" },
    metadata: {
      [PENDING_CARDS_METADATA_KEY]: [
        {
          cardId: "card-old-decision",
          createdAt: "2026-12-19T06:05:00.000Z",
          summary: "旧决策卡",
          questions: [
            {
              id: "q-old",
              number: 1,
              title: "旧决策？",
              options: [{ letter: "A", label: "好", recommended: true }],
              multiSelect: false,
              allowCustom: true,
            },
          ],
          status: "pending",
          originTurnId: "t-card",
        },
      ],
    },
    pendingPermissions: [],
    rows: [
      {
        seqStart: 1,
        turnId: "t-report",
        timestamp: "2026-12-19T08:00:00.000Z",
        item: { type: "assistant_message", text: "# 每日巡检\n\n全部绿灯。" },
      },
    ],
  };

  const harness = createIndexerHarness([runningBot, schedWithCardAndReport]);
  const indexer = new InboxIndexer({
    cacheFilePath: join(dir, "index-cache.json"),
    loadSchedules: async () => [{ id: "sched-daily", name: "每日简报", archiveOnFinish: false }],
    reconcileIntervalMs: 0,
    now: () => nowMs,
  });

  try {
    const snap1 = await indexer.refresh(harness.paseo as never);
    // Running bot shows only its finished older card (not streaming card-streaming).
    assert.deepEqual(
      snap1.items.filter((item) => item.agentId === "bot-running").map((item) => item.fingerprint),
      ["card:srv_test_host_a:bot-running:card-finished"],
    );
    // Schedule agent surfaces BOTH its pending structured card AND the independent later report.
    assert.deepEqual(
      snap1.items
        .filter((item) => item.agentId === "sched-both")
        .map((item) => item.kind)
        .sort(),
      ["report", "structured-question"],
    );

    // Once bot-running becomes idle, both cards surface independently.
    runningBot.status = "idle";
    const snap2 = await indexer.refresh(harness.paseo as never);
    assert.deepEqual(
      snap2.items
        .filter((item) => item.agentId === "bot-running")
        .map((item) => item.fingerprint),
      [
        "card:srv_test_host_a:bot-running:card-finished",
        "card:srv_test_host_a:bot-running:card-streaming",
      ],
    );
  } finally {
    indexer.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("InboxIndexer never resurrects dismissed or archived structured cards as text-question while preserving unrelated text-questions", async () => {
  const dir = await mkdtemp(join(tmpdir(), "inbox-no-resurrect-text-"));
  const nowMs = Date.parse("2026-12-19T08:10:00.000Z");

  // Agent 1: Card B was dismissed while Card A remains pending; latest reply still carries ❓ 待你回复 from Card B's turn.
  const agentDismissedB: MockAgentRecord = {
    id: "agent-dismissed-b",
    workspaceId: "wks-1",
    title: "Dismissed Card B",
    cwd: "/project",
    provider: "better-paseo-antigravity",
    status: "idle",
    createdAt: "2026-12-19T07:00:00.000Z",
    updatedAt: "2026-12-19T08:02:00.000Z",
    lastUserMessageAt: "2026-12-19T08:00:00.000Z",
    archivedAt: null,
    labels: {},
    metadata: {
      [PENDING_CARDS_METADATA_KEY]: [
        {
          cardId: "card-a",
          createdAt: "2026-12-19T07:50:00.000Z",
          originTurnId: "turn-a",
          questions: [
            {
              id: "q-a",
              number: 1,
              title: "问题 A？",
              options: [{ letter: "A", label: "好", recommended: true }],
              multiSelect: false,
              allowCustom: true,
            },
          ],
          status: "pending",
        },
      ],
      [DISMISSED_CARDS_METADATA_KEY]: [
        {
          cardId: "card-b",
          createdAt: "2026-12-19T08:01:00.000Z",
          originTurnId: "turn-b",
          questions: [
            {
              id: "q-b",
              number: 1,
              title: "问题 B？",
              options: [{ letter: "A", label: "好", recommended: true }],
              multiSelect: false,
              allowCustom: true,
            },
          ],
          status: "pending",
        },
      ],
      [STRUCTURED_CARD_TURNS_METADATA_KEY]: [
        { cardId: "card-a", turnId: "turn-a", createdAt: "2026-12-19T07:50:00.000Z" },
        { cardId: "card-b", turnId: "turn-b", createdAt: "2026-12-19T08:01:00.000Z" },
      ],
    },
    pendingPermissions: [],
    rows: [
      {
        seqStart: 2,
        turnId: "turn-b",
        timestamp: "2026-12-19T08:01:30.000Z",
        item: {
          type: "assistant_message",
          text: "方案 B 说明。\n\n❓ 待你回复\n1. 问题 B？\nA. 好（推荐）",
        },
      },
    ],
  };

  // Agent 2: Card A was dismissed, AND a later independent text-question turn exists without a structured card.
  const agentIndependentText: MockAgentRecord = {
    id: "agent-independent-text",
    workspaceId: "wks-1",
    title: "Independent Text Question",
    cwd: "/project",
    provider: "better-paseo-antigravity",
    status: "idle",
    createdAt: "2026-12-19T07:00:00.000Z",
    updatedAt: "2026-12-19T08:05:00.000Z",
    lastUserMessageAt: "2026-12-19T08:03:00.000Z",
    archivedAt: null,
    labels: {},
    metadata: {
      [STRUCTURED_CARD_TURNS_METADATA_KEY]: [
        { cardId: "card-a", turnId: "turn-card-a", createdAt: "2026-12-19T07:50:00.000Z" },
      ],
    },
    pendingPermissions: [],
    rows: [
      {
        seqStart: 3,
        turnId: "turn-independent-text",
        timestamp: "2026-12-19T08:04:00.000Z",
        item: {
          type: "assistant_message",
          text: "独立文字追问。\n\n❓ 待你回复\n1. 是否需要补充日志？\nA. 需要（推荐）\nB. 不需要",
        },
      },
    ],
  };

  // Agent 3: Unarchived after archive cleared pendingCards/dismissedCards while keeping structuredCardTurns.
  const agentUnarchived: MockAgentRecord = {
    id: "agent-unarchived",
    workspaceId: "wks-1",
    title: "Unarchived Card Turn",
    cwd: "/project",
    provider: "better-paseo-antigravity",
    status: "idle",
    createdAt: "2026-12-19T07:00:00.000Z",
    updatedAt: "2026-12-19T08:05:00.000Z",
    lastUserMessageAt: "2026-12-19T08:00:00.000Z",
    archivedAt: null,
    labels: {},
    metadata: {
      [STRUCTURED_CARD_TURNS_METADATA_KEY]: [
        { cardId: "card-archived", turnId: "turn-archived", createdAt: "2026-12-19T07:55:00.000Z" },
      ],
    },
    pendingPermissions: [],
    rows: [
      {
        seqStart: 1,
        turnId: "turn-archived",
        timestamp: "2026-12-19T07:56:00.000Z",
        item: {
          type: "assistant_message",
          text: "归档前卡片。\n\n❓ 待你回复\n1. 是否继续？\nA. 是（推荐）",
        },
      },
    ],
  };

  const harness = createIndexerHarness([agentDismissedB, agentIndependentText, agentUnarchived]);
  const indexer = new InboxIndexer({
    cacheFilePath: join(dir, "index-cache.json"),
    loadSchedules: async () => [],
    reconcileIntervalMs: 0,
    now: () => nowMs,
  });

  try {
    const snap = await indexer.refresh(harness.paseo as never);
    // Agent 1 shows ONLY Card A (no resurrected text-question from dismissed Card B).
    assert.deepEqual(
      snap.items.filter((i) => i.agentId === "agent-dismissed-b").map((i) => i.kind),
      ["structured-question"],
    );
    // Agent 2 preserves its independent later text-question.
    assert.deepEqual(
      snap.items.filter((i) => i.agentId === "agent-independent-text").map((i) => i.kind),
      ["text-question"],
    );
    // Agent 3 does NOT resurrect its archive-cleared structured card as a text-question.
    assert.deepEqual(
      snap.items.filter((i) => i.agentId === "agent-unarchived"),
      [],
    );
  } finally {
    indexer.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("InboxIndexer paginates past 1,000 agents so cards on later pages are never dropped", async () => {
  const dir = await mkdtemp(join(tmpdir(), "inbox-pagination-1001-"));
  const nowMs = Date.parse("2026-12-19T08:10:00.000Z");
  const agents: MockAgentRecord[] = Array.from({ length: 1_005 }, (_, index) => ({
    id: `agent-${String(index).padStart(4, "0")}`,
    workspaceId: "wks-1",
    title: `Agent ${index}`,
    cwd: "/project",
    provider: "better-paseo-antigravity",
    status: "idle",
    createdAt: new Date(nowMs - index * 1000).toISOString(),
    updatedAt: new Date(nowMs - index * 1000).toISOString(),
    lastUserMessageAt: new Date(nowMs - index * 1000).toISOString(),
    archivedAt: null,
    labels: {},
    metadata:
      index === 1_004
        ? {
            [PENDING_CARDS_METADATA_KEY]: [
              {
                cardId: "card-1005",
                createdAt: new Date(nowMs - 5_000).toISOString(),
                questions: [
                  {
                    id: "q-1005",
                    number: 1,
                    title: "第 1005 个会话的待答卡？",
                    options: [{ letter: "A", label: "确认", recommended: true }],
                    multiSelect: false,
                    allowCustom: true,
                  },
                ],
                status: "pending",
              },
            ],
          }
        : {},
    pendingPermissions: [],
    rows: [],
  }));

  const harness = createIndexerHarness(agents);
  const indexer = new InboxIndexer({
    cacheFilePath: join(dir, "index-cache.json"),
    loadSchedules: async () => [],
    reconcileIntervalMs: 0,
    now: () => nowMs,
  });

  try {
    const snap = await indexer.refresh(harness.paseo as never);
    assert.deepEqual(
      snap.items.map((item) => item.fingerprint),
      ["card:srv_test_host_a:agent-1004:card-1005"],
    );
  } finally {
    indexer.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

const review = "7. 回答兼容性审查\nA. 共享契约（推荐）\nB. 隔离\nC. 记录\nD. 回退";
const marked = review + "\n\n❓ 待你回复\n确认方案。";

function replyAgent(id: string, text: string, parent?: string, server?: string): MockAgentRecord {
  const timestamp = new Date().toISOString();
  return {
    id, workspaceId: "wks-1", title: id, cwd: "/project", provider: "mock", status: "idle",
    updatedAt: timestamp, createdAt: timestamp, lastUserMessageAt: null, archivedAt: null,
    labels: parent ? { "paseo.parent-agent-id": parent, ...(server ? { "paseo.parent-server-id": server } : {}) } : {},
    metadata: {}, pendingPermissions: [],
    rows: [{ timestamp, turnId: "review", item: { type: "assistant_message", text } }],
  };
}

test("schedule names distinguish pending work in the same directory", async () => {
  const dir = await mkdtemp(join(tmpdir(), "schedule-projects-"));
  const make = (id: string) => ({
    ...replyAgent(id, ""), title: "Follow /project/routines/",
    labels: { "paseo.schedule-id": id }, rows: [],
  });
  const requests = make("summary");
  requests.pendingPermissions.push(
    { id: "approve", kind: "tool", name: "read", input: {} },
    { id: "ask", kind: "question", name: "ask", input: { questions: [{ question: "Continue?" }] } },
  );
  const card = make("books");
  card.metadata[PENDING_CARD_METADATA_KEY] = {
    cardId: "card", createdAt: card.createdAt, status: "pending",
    questions: [{ id: "q", number: 1, title: "Continue?", options: [], allowCustom: true, multiSelect: false }],
  };
  const failed = { ...make("exports"), status: "error", lastError: "Export failed" };
  failed.metadata[LAST_ERROR_METADATA_KEY] = { message: failed.lastError, occurredAt: failed.createdAt };
  const harness = createIndexerHarness([requests, card, failed]);
  const indexer = new InboxIndexer({
    cacheFilePath: join(dir, "cache.json"),
    reconcileIntervalMs: 0,
    loadSchedules: async () => [
      { id: "summary", name: "Budget summary", archiveOnFinish: false },
      { id: "books", name: "Books", archiveOnFinish: false },
      { id: "exports", name: "Budget export", archiveOnFinish: true },
    ],
    getConfig: () => parseAskInboxConfig({ projectRules: [
      { key: "finance", label: "Finance", keywords: ["Budget"] },
      { key: "library", label: "Library", keywords: ["Books"] },
    ] }),
  });
  try {
    const snapshot = await indexer.refresh(harness.paseo as never);
    assert.deepEqual(snapshot.items.map(i => [i.kind, i.agentTitle, i.projectKey]).sort(), [
      ["error", "Budget export", "finance"],
      ["native-question", "Budget summary", "finance"],
      ["permission", "Budget summary", "finance"],
      ["structured-question", "Books", "library"],
    ]);
  } finally {
    indexer.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

async function withReplies(records: MockAgentRecord[], run: (
  indexer: InboxIndexer, harness: ReturnType<typeof createIndexerHarness>, path: string,
) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "reply-scan-"));
  const path = join(dir, "cache.json");
  const indexer = new InboxIndexer({ cacheFilePath: path, loadSchedules: async () => [], reconcileIntervalMs: 0 });
  try {
    await run(indexer, createIndexerHarness(records), path);
  } finally {
    indexer.dispose();
    await rm(dir, { recursive: true, force: true });
  }
}

test("technical reviews with numbered recommendations stay out of both parent and child inboxes", async () => {
  await withReplies([replyAgent("task", review), replyAgent("review", review, "task")], async (indexer, h) => {
    const snapshot = await indexer.refresh(h.paseo as never);
    assert.deepEqual(snapshot.items.map(item => item.agentId).sort(), []);
    assert.equal(h.getTimelineCalls(), 1);
  });
});

test("only independent bot tasks and standalone agents can ask by text, including after reattachment", async () => {
  const bot = { ...replyAgent("bot", ""), background: true, workspaceId: "bot-space",
    metadata: { "personal-assistants.bot-id": "alpha" } };
  const owner = { ...replyAgent("owner", ""), workspaceId: "other" };
  const task = replyAgent("independent", marked, "bot");
  const sharedBot = { ...bot, id: "shared-bot", workspaceId: "wks-1" };
  const local = replyAgent("standalone", "❓ 待你回复\nWhich date?");
  await withReplies([
    bot, owner, sharedBot, task, local, replyAgent("same", marked, local.id),
    replyAgent("shared", marked, sharedBot.id), replyAgent("nested", marked, owner.id),
    replyAgent("unknown", marked, "missing"),
  ], async (indexer, h) => {
    const read = async () => (await indexer.refresh(h.paseo as never)).items.map(i => i.agentId).sort();
    assert.deepEqual(await read(), ["independent", "standalone"]);
    task.labels["paseo.parent-agent-id"] = owner.id;
    assert.deepEqual(await read(), ["standalone"]);
    task.labels = {};
    assert.deepEqual(await read(), ["independent", "standalone"]);
  });
});

test("a scan shares and releases one connection per parent host across 100 distinct tasks", async () => {
  const tasks = Array.from({ length: 100 }, (_, i) =>
    replyAgent(`task-${i}`, marked, `parent-${i % 50}`, i < 50 ? "east" : "west"));
  await withReplies(tasks, async (indexer, h) => {
    const opens: string[] = [];
    const closes: string[] = [];
    const pages: string[] = [];
    const reads: string[] = [];
    let primary = "east";
    const hosts = {
      ...h.paseo.hosts,
      async client(serverId: string) {
        opens.push(serverId);
        const entry = (id: string) => ({ agent: {
          id, metadata: serverId === primary && id === "parent-0" ? { "personal-assistants.bot-id": "alpha" } : {},
        } });
        return {
          agents: {
            async list() {
              pages.push(serverId);
              return { entries: Array.from({ length: 49 }, (_, n) => entry(`parent-${n}`)) };
            },
            ref: (id: string) => ({ refresh: async () => {
              reads.push(`${serverId}/${id}`);
              return entry(id);
            } }),
          },
          async dispose() { closes.push(serverId); },
        };
      },
    };
    for (const [serverId, expected] of [["east", "task-0"], ["west", "task-50"]] as const) {
      primary = serverId;
      const snapshot = await indexer.refresh({ ...h.paseo, hosts } as never);
      assert.deepEqual(snapshot.items.map(item => item.agentId), [expected]);
      assert.deepEqual([opens.length, pages.length, reads.length], [2, 2, 2]);
      assert.deepEqual(opens.splice(0).sort(), ["east", "west"]);
      assert.deepEqual(closes.splice(0).sort(), ["east", "west"]);
      assert.deepEqual(pages.splice(0).sort(), ["east", "west"]);
      assert.deepEqual(reads.splice(0).sort(), ["east/parent-49", "west/parent-49"]);
    }
  });
});

test("a remote bot is resolved on its own host, with retry after temporary unavailability", async () => {
  const localBot = { ...replyAgent("parent", ""), metadata: { "personal-assistants.bot-id": "local" } };
  const task = replyAgent("remote-task", marked, "parent", "remote");
  await withReplies([localBot, task,
    replyAgent("remote-review", marked, "other", "remote")], async (indexer, h) => {
    let online = false;
    let released = 0;
    let pages = 0;
    const hosts = {
      ...h.paseo.hosts,
      async client(serverId: string) {
        if (!online || serverId !== "remote") throw new Error("offline");
        return {
          agents: {
            async list() { pages++; return { entries: [] }; },
            ref: (id: string) => ({ refresh: async () => ({ agent: {
              id, workspaceId: "wks-1", metadata: id === "parent" ? { "personal-assistants.bot-id": "alpha" } : {},
            } }) }),
          },
          async dispose() { released++; },
        };
      },
    };
    const read = async () => (await indexer.refresh({ ...h.paseo, hosts } as never)).items.map(i => i.agentId);
    assert.deepEqual(await read(), []);
    online = true;
    assert.deepEqual(await read(), ["remote-task"]);
    assert.equal(released, 1);
    assert.equal(pages, 0);
    online = false;
    assert.deepEqual(await read(), [task.id]);
    assert.equal(indexer.getTrackedTextQuestion(task.id)?.replyText, marked);
    task.rows[0]!.item.text = marked + " Changed.";
    task.updatedAt = new Date(Date.now() + 1000).toISOString();
    assert.deepEqual(await read(), []);
    online = true;
    assert.deepEqual(await read(), [task.id]);
    online = false;
    task.labels["paseo.parent-agent-id"] = "other";
    assert.deepEqual(await read(), []);
  });
});

test("a child keeps explicit cards, permission approvals and live and dormant native questions", async () => {
  const card = replyAgent("ask", marked, "owner");
  card.metadata[PENDING_CARD_METADATA_KEY] = {
    cardId: "card", createdAt: card.createdAt, status: "pending",
    questions: [{ id: "q", number: 1, title: "Continue?", options: [], allowCustom: true, multiSelect: false }],
  };
  const permissions = replyAgent("permissions", marked, "owner");
  permissions.pendingPermissions.push(
    { id: "approve", kind: "tool", name: "read", input: {} },
    { id: "ask", kind: "question", name: "ask", input: { questions: [{ question: "Continue?" }] } },
  );
  const closed = { ...replyAgent("dormant", marked, "owner"), status: "closed", provider: "codex" };
  await withReplies([replyAgent("owner", ""), card, permissions, closed], async (indexer, h) => {
    const ref = h.paseo.agents.ref;
    h.paseo.agents.ref = (id) => id !== closed.id ? ref(id) : {
      ...ref(id), refresh: async () => ({ agent: { ...closed, persistence: { metadata: {
        asyncQuestions: [{ item: { id: "sleeping", questions: [{ title: "Continue?" }] } }],
      } } } }),
    };
    const snapshot = await indexer.refresh(h.paseo as never);
    assert.deepEqual(snapshot.items.map(i => i.agentId + "/" + i.kind).sort(), [
      "ask/structured-question", "dormant/native-question", "permissions/native-question", "permissions/permission",
    ]);
  });
});

test("a warm cache cannot keep a text question after the author becomes a child", async () => {
  const agent = replyAgent("author", marked);
  await withReplies([agent, replyAgent("owner", "")], async (indexer, h, path) => {
    const snapshot = await indexer.refresh(h.paseo as never);
    assert.equal(snapshot.items[0]?.kind, "text-question");
    await indexer.flushDiskCache();
    indexer.dispose();
    agent.labels["paseo.parent-agent-id"] = "owner";
    const next = new InboxIndexer({ cacheFilePath: path, loadSchedules: async () => [], reconcileIntervalMs: 0 });
    try {
      assert.deepEqual((await next.refresh(h.paseo as never)).items, []);
      await next.flushDiskCache();
      const disk = JSON.parse(await readFile(path, "utf8"));
      assert.ok(!disk.entries.some((row: { item?: { kind?: string } }) => row.item?.kind === "text-question"));
    } finally {
      next.dispose();
    }
  });
});

test("a scheduled noop exposes errors only from its own turn, including tool-only turns", async () => {
  const agents = ["failed", "older", "silent"].map(id => {
    const agent = replyAgent(id, "NO_REPLY");
    agent.labels = { "paseo.schedule-id": "daily", "paseo.schedule-run": "run" };
    agent.metadata["ask-inbox.scheduleOutcome"] = {
      scheduleRunId: "run", turnId: "review", outcome: "noop", recordedAt: agent.updatedAt,
    };
    if (id === "silent") agent.rows = [];
    agent.rows.unshift({
      timestamp: agent.updatedAt, turnId: id === "older" ? "previous" : "review",
      item: { type: "tool_call", status: "completed", name: "check", result: { error: "private detail" } },
    });
    return agent;
  });
  await withReplies(agents, async (indexer, h) => {
    const snapshot = await indexer.refresh(h.paseo as never);
    assert.deepEqual(snapshot.items.map(i => i.agentId + "/" + i.kind).sort(), ["failed/error", "silent/error"]);
    assert.ok(!JSON.stringify(snapshot.items).includes("private detail"));
    agents[0]!.metadata[ERROR_ACK_AT_METADATA_KEY] = agents[0]!.updatedAt;
    const after = await indexer.refresh(h.paseo as never);
    assert.deepEqual(after.items.map(item => item.agentId), ["silent"]);
  });
});

test("unmarked scheduled lists remain reports unless the turn already belongs to an ask card", async () => {
  const report = replyAgent("digest", review);
  report.labels["paseo.schedule-id"] = "daily";
  const card = replyAgent("explicit", review);
  card.labels["paseo.schedule-id"] = "daily";
  card.metadata[PENDING_CARD_METADATA_KEY] = {
    cardId: "choice", createdAt: card.createdAt, status: "pending", originTurnId: "review",
    questions: [{ id: "q", number: 1, title: "Confirm?", options: [], allowCustom: true, multiSelect: false }],
  };
  await withReplies([report, card], async (indexer, h) => {
    const snapshot = await indexer.refresh(h.paseo as never);
    assert.deepEqual(snapshot.items.map(i => i.agentId + "/" + i.kind).sort(), [
      "digest/report", "explicit/structured-question",
    ]);
  });
});

test("same-workspace children do not keep obsolete negative scans or workspace timestamps on disk", async () => {
  const author = replyAgent("review", "No action needed.");
  await withReplies([author, replyAgent("parent", "")], async (indexer, h, path) => {
    const onDisk = async () => {
      await indexer.flushDiskCache();
      const disk = JSON.parse(await readFile(path, "utf8"));
      return [...disk.entries, ...disk.activity].filter(row => row.agentId === author.id);
    };
    await indexer.refresh(h.paseo as never);
    assert.ok((await onDisk()).length > 0);
    author.labels["paseo.parent-agent-id"] = "parent";
    await indexer.refresh(h.paseo as never);
    assert.deepEqual(await onDisk(), []);
  });
});

test("a closed child drops settled native requests and caches successful empty refreshes", async () => {
  const child = { ...replyAgent("paused", marked, "parent"), status: "closed", provider: "codex" };
  await withReplies([replyAgent("parent", ""), child], async (indexer, h, path) => {
    const ref = h.paseo.agents.ref;
    let pending = true;
    let calls = 0;
    h.paseo.agents.ref = id => id !== child.id ? ref(id) : {
      ...ref(id),
      async refresh() {
        calls++;
        const pendingPermissions = pending
          ? [{ id: "ask", kind: "question", name: "ask", input: { questions: [{ question: "Continue?" }] } }]
          : [];
        return { agent: { ...child, pendingPermissions } };
      },
    };
    const read = (bypassCache = false) => indexer.refresh(h.paseo as never, { bypassCache });
    assert.equal((await read()).items[0]?.kind, "native-question");
    pending = false;
    assert.deepEqual((await read(true)).items, []);
    assert.deepEqual((await read()).items, []);
    assert.equal(calls, 2);
    await indexer.flushDiskCache();
    const disk = JSON.parse(await readFile(path, "utf8"));
    assert.equal(disk.entries.find((row: { agentId: string }) => row.agentId === child.id)?.item, null);
  });
});
