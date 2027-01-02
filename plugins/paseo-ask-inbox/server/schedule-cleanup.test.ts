import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";
import contribute from "../index.server.ts";
import { LAST_ERROR_METADATA_KEY, PENDING_CARD_METADATA_KEY } from "../shared/ask-card.ts";
import {
  SMART_ROUTER_AUTO_RESUME_METADATA_KEY,
  SMART_ROUTER_ERROR_RETRY_METADATA_KEY,
} from "../shared/recovery-contract.ts";
import { hasPersistedAsyncQuestions, isAgentIdle } from "./archive-agent.ts";
import { unacknowledgedError } from "../shared/error-occurrence.ts";
import { isNoReplyText } from "../shared/report-blocks.ts";
import { READ_AT_METADATA_KEY, SCHEDULE_ID_LABEL_KEY } from "../shared/types.ts";
import {
  ScheduleCleanupCoordinator,
  classifyCompletedScheduleTurn,
  isNoReplyTimelineClean,
  isTopLevelScheduledAgent,
  isWorkspaceSafeToArchive,
  type ScheduleCleanupAgent,
  type ScheduleCleanupWorkspace,
  type TimelineEntryLike,
} from "./schedule-cleanup.ts";
import type { ScheduleMetaEntry } from "./schedule-meta.ts";

interface MutableAgent extends Record<string, unknown> {
  id: string;
  workspaceId: string | null;
  parentAgentId?: string | null;
  cwd: string;
  provider: string;
  status: string;
  createdAt: string;
  updatedAt: string;
  lastUserMessageAt: string | null;
  archivedAt: string | null;
  background?: boolean;
  internal?: boolean;
  activeTurn?: { turnId: string } | null;
  backgroundWork?: { count: number };
  waitingOn?: number;
  localWaitingOn?: number;
  pendingPermissions: Array<{ id: string; kind: string; name?: string }>;
  persistence?: unknown;
  lastError?: string;
  attentionReason?: string | null;
  attentionTimestamp?: string | null;
  labels: Record<string, string>;
  metadata: Record<string, unknown>;
}

interface MutableWorkspace extends Record<string, unknown> {
  id: string;
  pinnedAt: string | null;
  background: boolean;
  archivingAt: string | null;
  archivedAt: string | null;
  status: string;
}

const DIGEST_SCHEDULE_ID = "sched-digest-demo";
const SUBSTANTIVE_REPORT =
  "**概览**：2026-12-08 新增 4 条；值得读 2 条。\n\n### 值得读\n\n- **Distributed Systems Notes**\n\n摘要已生成并归档。";
const NEXT_SUBSTANTIVE_REPORT =
  "**概览**：2026-12-09 新增 2 条；值得读 1 条。\n\n### 值得读\n\n- **Next Day Article**\n\n摘要已生成并归档。";

function makeAgent(overrides: Partial<MutableAgent> & { id: string }): MutableAgent {
  return {
    workspaceId: `wks_${overrides.id}`,
    parentAgentId: null,
    cwd: "/Users/demo/notes",
    provider: "better-paseo-antigravity",
    status: "idle",
    createdAt: "2026-12-08T00:30:04.000Z",
    updatedAt: "2026-12-08T00:37:20.000Z",
    lastUserMessageAt: "2026-12-08T00:30:04.000Z",
    archivedAt: null,
    background: false,
    internal: false,
    activeTurn: null,
    backgroundWork: { count: 0 },
    pendingPermissions: [],
    persistence: null,
    labels: { [SCHEDULE_ID_LABEL_KEY]: DIGEST_SCHEDULE_ID },
    metadata: {},
    ...overrides,
  };
}

function makeTurnTimeline(params: {
  turnId: string;
  prompt?: string;
  reply: string;
  promptAt?: string;
  replyAt?: string;
  extraRows?: TimelineEntryLike[];
}): TimelineEntryLike[] {
  const promptAt = params.promptAt ?? "2026-12-08T00:30:05.000Z";
  const replyAt = params.replyAt ?? "2026-12-08T00:37:20.000Z";
  return [
    ...(params.extraRows ?? []),
    {
      timestamp: promptAt,
      turnId: params.turnId,
      item: { type: "user_message", text: params.prompt ?? "Read and follow daily-digest.md." },
    },
    {
      timestamp: replyAt,
      turnId: params.turnId,
      item: { type: "assistant_message", text: params.reply },
    },
  ];
}

function createHarness(options: {
  agents: MutableAgent[];
  listedAgents?: MutableAgent[];
  workspaces?: MutableWorkspace[];
  timelines: Record<string, { entries: TimelineEntryLike[]; hasOlder?: boolean; olderEntries?: TimelineEntryLike[] }>;
  schedules?: Record<string, ScheduleMetaEntry>;
}) {
  const agentMap = new Map<string, MutableAgent>();
  const workspaceMap = new Map<string, MutableWorkspace>();

  for (const agent of options.agents) {
    agentMap.set(agent.id, agent);
    if (agent.workspaceId && !workspaceMap.has(agent.workspaceId)) {
      workspaceMap.set(agent.workspaceId, {
        id: agent.workspaceId,
        pinnedAt: null,
        background: false,
        archivingAt: null,
        archivedAt: null,
        status: "attention",
      });
    }
  }
  for (const ws of options.workspaces ?? []) {
    workspaceMap.set(ws.id, ws);
  }

  const archivedWorkspaceCalls: string[] = [];
  const archivedAgentCalls: string[] = [];

  const annotations: string[] = [];
  const awaitingWorkspaceIds: string[] = [];
  const targets = { readable: true, agentIds: new Set<string>(), workspaceIds: new Set<string>(), cwds: new Set<string>() };
  const terminals: { workspaceId: string; cwd?: string }[] = [];
  const pageInfo = { hasMore: false, nextCursor: null };
  const paseo = {
    terminals: { list: async () => ({ entries: terminals }) },
    workspaces: {
      list: async () => ({ entries: [...workspaceMap.values()].filter(ws => !ws.archivedAt), pageInfo }),
      ref(workspaceId: string) {
        return {
          async refresh() {
            return workspaceMap.get(workspaceId) ?? null;
          },
          async archive() {
            return paseo.workspaces.archive(workspaceId);
          },
        };
      },
      async archive(workspaceId: string) {
        const ws = workspaceMap.get(workspaceId);
        if (!ws) return { requestId: "r", workspaceId, archivedAt: null, error: "not found" };
        const now = "2026-12-08T01:30:05.000Z";
        ws.archivedAt = now;
        archivedWorkspaceCalls.push(workspaceId);
        for (const agent of agentMap.values()) {
          if (agent.workspaceId === workspaceId && !agent.archivedAt) {
            agent.archivedAt = now;
          }
        }
        return { requestId: "r", workspaceId, archivedAt: now, error: null };
      },
    },
    agents: {
      async list(opts?: { filter?: { includeArchived?: boolean } }) {
        const includeArchived = opts?.filter?.includeArchived === true;
        const entries = (options.listedAgents ?? [...agentMap.values()])
          .filter((agent) => includeArchived || !agent.archivedAt)
          .map((agent) => ({ agent }));
        return { entries, pageInfo };
      },
      ref(agentId: string) {
        return {
          async refresh() {
            const agent = agentMap.get(agentId);
            return agent ? { agent, project: null } : null;
          },
          async setMetadata(patch: Record<string, unknown>) {
            const agent = agentMap.get(agentId);
            if (!agent) return;
            for (const [key, value] of Object.entries(patch)) {
              if (value === null) delete agent.metadata[key];
              else agent.metadata[key] = value;
            }
          },
          async archive() {
            const agent = agentMap.get(agentId);
            const now = "2026-12-08T01:30:05.000Z";
            if (agent) agent.archivedAt = now;
            archivedAgentCalls.push(agentId);
            return { archivedAt: now };
          },
          timeline: {
            async refetch(opts?: { direction?: string; cursor?: unknown }) {
              const agent = agentMap.get(agentId) ?? null;
              const record = options.timelines[agentId];
              if (!record) {
                return { entries: [], agent, hasOlder: false, startCursor: null, error: null };
              }
              if (opts?.direction === "before") {
                return {
                  entries: record.olderEntries ?? [],
                  agent,
                  hasOlder: false,
                  startCursor: null,
                  error: null,
                };
              }
              return {
                entries: record.entries,
                agent,
                hasOlder: record.hasOlder === true,
                startCursor: record.hasOlder ? { epoch: "e1", seq: 1 } : null,
                error: null,
              };
            },
          },
        };
      },
    },
  };

  const schedules = options.schedules ?? {
    [DIGEST_SCHEDULE_ID]: {
      id: DIGEST_SCHEDULE_ID,
      name: "每日摘要整理",
      archiveOnFinish: false,
    },
  };

  const runs = options.agents.filter(a => a.labels[SCHEDULE_ID_LABEL_KEY]).map(a => {
    const runId = a.labels["paseo.schedule-run"] ??= "run-" + a.id;
    return {
      id: runId, agentId: a.id, workspaceId: a.workspaceId, startedAt: Date.parse(a.createdAt),
      status: "succeeded", title: "Digest", legacyTitle: null, promptTitle: null,
      output: String(options.timelines[a.id]?.entries.findLast(e => e.item.type === "assistant_message")?.item.text ?? ""),
    };
  });
  const coordinator = new ScheduleCleanupCoordinator({
    getRuns: async (id) => schedules[id]?.archiveOnFinish === false
      ? runs.filter(run => agentMap.get(run.agentId)?.labels[SCHEDULE_ID_LABEL_KEY] === id) : [],
    getPendingAnnotationState: async () => ({ readable: true, agentIds: annotations }),
    getInboxSnapshot: async () => ({
      incomplete: false, failedAgentIds: new Set<string>(),
      snapshot: { awaitingWorkspaceIds, items: visibleUnreadScheduleReports().map(agentId => ({
        agentId, workspaceId: agentMap.get(agentId)?.workspaceId, kind: "report", scheduleId: DIGEST_SCHEDULE_ID,
      })) },
    }),
    listScheduleTargets: async () => targets,
    settleDelayMs: 0,
    log: () => {},
    warn: () => {},
  });

  function visibleUnreadScheduleReports(): string[] {
    const visible: string[] = [];
    for (const agent of agentMap.values()) {
      if (agent.archivedAt) continue;
      if (agent.workspaceId && workspaceMap.get(agent.workspaceId)?.archivedAt) continue;
      if (unacknowledgedError(agent)) continue;
      const scheduleId = agent.labels[SCHEDULE_ID_LABEL_KEY];
      if (!scheduleId || schedules[scheduleId]?.archiveOnFinish) continue;
      const timeline = options.timelines[agent.id]?.entries ?? [];
      const lastAssistant = [...timeline]
        .reverse()
        .find((row) => row.item.type === "assistant_message" && typeof row.item.text === "string");
      const text = typeof lastAssistant?.item.text === "string" ? lastAssistant.item.text : "";
      if (!text || isNoReplyText(text)) continue;
      if (agent.metadata[READ_AT_METADATA_KEY]) continue;
      visible.push(agent.id);
    }
    return visible;
  }

  return {
    coordinator, runs, annotations, awaitingWorkspaceIds, targets, terminals, pageInfo,
    api: paseo,
    paseo: paseo as never,
    agentMap,
    workspaceMap,
    archivedWorkspaceCalls,
    archivedAgentCalls,
    visibleUnreadScheduleReports,
  };
}

test("a waiting workspace cannot be archived even when its agents look idle", async () => {
  const previous = makeAgent({ id: "previous" });
  const current = makeAgent({ id: "current", createdAt: "2026-12-09T00:30:00Z" });
  const h = createHarness({
    agents: [previous, current],
    timelines: {
      current: { entries: makeTurnTimeline({ turnId: "new", reply: NEXT_SUBSTANTIVE_REPORT }) },
    },
  });
  const workspace = h.workspaceMap.get(previous.workspaceId!)!;
  workspace.status = "waiting";
  await h.coordinator.onTurnCompleted(current as never, "new", h.paseo);
  assert.equal(workspace.archivedAt, null);
  assert.equal(isWorkspaceSafeToArchive(workspace), false);
  workspace.status = "done";
  await h.coordinator.onTurnCompleted(current as never, "new", h.paseo);
  assert.ok(workspace.archivedAt);
});

for (const state of ["waiting", "missing workspace", "missing owner"] as const) {
  test(`NO_REPLY keeps the agent and workspace when rechecking waits finds: ${state}`, async () => {
    const agent = makeAgent({ id: "owner" });
    const h = createHarness({
      agents: [agent],
      listedAgents: state === "missing owner" ? [] : undefined,
      timelines: { owner: { entries: makeTurnTimeline({ turnId: "t", reply: "NO_REPLY" }) } },
    });
    const workspace = h.workspaceMap.get(agent.workspaceId!)!;
    if (state === "waiting") workspace.status = "waiting";
    if (state === "missing workspace") h.workspaceMap.delete(workspace.id);
    await h.coordinator.onTurnCompleted(agent as never, "t", h.paseo);
    assert.equal(workspace.archivedAt, null);
    assert.equal(agent.archivedAt, null);
  });
}

test("a wait first visible in the member list also prevents the NO_REPLY agent fallback", async () => {
  const agent = makeAgent({ id: "owner" });
  const h = createHarness({
    agents: [agent],
    listedAgents: [{ ...agent, localWaitingOn: 1 }],
    timelines: { owner: { entries: makeTurnTimeline({ turnId: "t", reply: "NO_REPLY" }) } },
  });
  await h.coordinator.onTurnCompleted(agent as never, "t", h.paseo);
  assert.equal(agent.archivedAt, null);
});

for (const field of ["waitingOn", "localWaitingOn"] as const) {
  test(`an idle agent with ${field} stays active until the last wait clears`, async () => {
    const agent = makeAgent({ id: "owner", waitingOn: 0, localWaitingOn: 0, [field]: 1 });
    const h = createHarness({
      agents: [agent],
      timelines: { owner: { entries: makeTurnTimeline({ turnId: "t", reply: "NO_REPLY" }) } },
    });
    await h.coordinator.onTurnCompleted(agent as never, "t", h.paseo);
    assert.equal(agent.archivedAt, null);
    assert.equal(isAgentIdle(agent), false);
    agent[field] = 0;
    assert.equal(isAgentIdle(agent), true);
    await h.coordinator.onTurnCompleted(agent as never, "t", h.paseo);
    assert.ok(agent.archivedAt);
  });
}

test("old unread substantive report + new NO_REPLY self-archives only the empty run and preserves unread report in Inbox", async () => {
  const oldReport = makeAgent({
    id: "report-0830",
    workspaceId: "wks_0830",
    createdAt: "2026-12-08T00:30:04.000Z",
  });
  const emptyRun = makeAgent({
    id: "noop-0930",
    workspaceId: "wks_0930",
    createdAt: "2026-12-08T01:30:04.000Z",
  });

  const h = createHarness({
    agents: [oldReport, emptyRun],
    timelines: {
      "report-0830": {
        entries: makeTurnTimeline({ turnId: "t-old", reply: SUBSTANTIVE_REPORT }),
      },
      "noop-0930": {
        entries: [
          {
            timestamp: "2026-12-08T01:30:05.000Z",
            turnId: "t-noop",
            item: { type: "user_message", text: "Read and follow daily-digest.md." },
          },
          {
            timestamp: "2026-12-08T01:30:10.000Z",
            turnId: "t-noop",
            item: { type: "assistant_message", text: "正在检查今日新增条目..." },
          },
          {
            timestamp: "2026-12-08T01:31:00.000Z",
            turnId: "t-noop",
            item: { type: "assistant_message", text: "NO_REPLY" },
          },
        ],
      },
    },
  });

  const result = await h.coordinator.onTurnCompleted(emptyRun as never, "t-noop", h.paseo);
  assert.equal(result.action, "archived_no_reply");
  assert.deepEqual(result.archivedWorkspaces, ["wks_0930"]);
  assert.deepEqual(h.archivedWorkspaceCalls, ["wks_0930"]);
  assert.equal(h.workspaceMap.get("wks_0830")?.archivedAt, null);
  assert.equal(h.agentMap.get("report-0830")?.archivedAt, null);
  assert.deepEqual(h.visibleUnreadScheduleReports(), ["report-0830"]);
});

test("old unread substantive report + new failed run never archives the unread report", async () => {
  const oldReport = makeAgent({
    id: "report-day1",
    workspaceId: "wks_day1",
    createdAt: "2026-12-08T00:30:04.000Z",
  });
  const failedRun = makeAgent({
    id: "failed-day2",
    workspaceId: "wks_day2",
    createdAt: "2026-12-09T01:30:04.000Z",
    status: "error",
    lastError: "Upstream provider error",
    metadata: {
      [LAST_ERROR_METADATA_KEY]: {
        turnId: "t-fail",
        message: "Upstream provider error",
        occurredAt: "2026-12-09T01:31:00.000Z",
      },
    },
  });

  const hooks = new Map<string, (payload: unknown, ctx: unknown) => Promise<void>>();
  const server = {
    handle() {},
    addHook(name: string, handler: (payload: unknown, ctx: unknown) => Promise<void>) {
      hooks.set(name, handler);
      return () => {};
    },
    notifications: { async send() {} },
  };
  const previousPaseoHome = process.env.PASEO_HOME;
  const isolatedPaseoHome = mkdtempSync(join(tmpdir(), "schedule-cleanup-paseo-home-"));
  process.env.PASEO_HOME = isolatedPaseoHome;
  let cleanup: (() => Promise<void>) | undefined;

  const h = createHarness({
    agents: [oldReport, failedRun],
    timelines: {
      "report-day1": {
        entries: makeTurnTimeline({ turnId: "t-day1", reply: SUBSTANTIVE_REPORT }),
      },
      "failed-day2": {
        entries: [
          {
            timestamp: "2026-12-09T01:30:05.000Z",
            turnId: "t-fail",
            item: { type: "user_message", text: "Read and follow daily-digest.md." },
          },
        ],
      },
    },
  });

  try {
    cleanup = contribute(server as never);
    const turnAfter = hooks.get("agent.turn.after");
    assert.ok(turnAfter);
    await turnAfter(
      {
        agent: failedRun,
        turnId: "t-fail",
        outcome: { kind: "failed", error: { message: "Upstream provider error" } },
      },
      { paseo: h.paseo },
    );
    assert.deepEqual(h.archivedWorkspaceCalls, []);
    assert.equal(h.workspaceMap.get("wks_day1")?.archivedAt, null);
    assert.deepEqual(h.visibleUnreadScheduleReports(), ["report-day1"]);
    const isolatedNoticesPath = join(
      isolatedPaseoHome,
      "plugin-data",
      "paseo-ask-inbox",
      "pending-notices.json",
    );
    assert.equal(existsSync(isolatedNoticesPath), true);
    assert.match(readFileSync(isolatedNoticesPath, "utf8"), /"agentId":"failed-day2"/);

    const directGuard = await h.coordinator.onTurnCompleted(failedRun as never, "t-fail", h.paseo);
    assert.equal(directGuard.action, "ignored");
    assert.deepEqual(h.archivedWorkspaceCalls, []);
    assert.equal(h.workspaceMap.get("wks_day1")?.archivedAt, null);

    await turnAfter(
      {
        agent: failedRun,
        turnId: "t-cancel",
        outcome: { kind: "canceled", reason: "user_canceled" },
      },
      { paseo: h.paseo },
    );
    assert.deepEqual(h.archivedWorkspaceCalls, []);
    assert.equal(h.workspaceMap.get("wks_day1")?.archivedAt, null);
  } finally {
    try {
      await cleanup?.();
    } finally {
      if (previousPaseoHome === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = previousPaseoHome;
      rmSync(isolatedPaseoHome, { recursive: true, force: true });
    }
  }
});

test("old substantive report + new substantive report archives older workspace so Inbox keeps only latest report", async () => {
  const oldUnread = makeAgent({
    id: "report-day1",
    workspaceId: "wks_day1",
    createdAt: "2026-12-08T01:30:04.000Z",
  });
  const oldRead = makeAgent({
    id: "report-day0",
    workspaceId: "wks_day0",
    createdAt: "2026-12-07T01:30:04.000Z",
    metadata: { [READ_AT_METADATA_KEY]: "2026-12-07T02:00:00.000Z" },
  });
  const newReport = makeAgent({
    id: "report-day2",
    workspaceId: "wks_day2",
    createdAt: "2026-12-09T01:30:04.000Z",
  });
  const otherScheduleReport = makeAgent({
    id: "invest-day1",
    workspaceId: "wks_invest",
    createdAt: "2026-12-08T14:40:00.000Z",
    labels: { [SCHEDULE_ID_LABEL_KEY]: "sched-daily-1" },
  });

  const h = createHarness({
    agents: [oldRead, oldUnread, newReport, otherScheduleReport],
    schedules: {
      [DIGEST_SCHEDULE_ID]: { id: DIGEST_SCHEDULE_ID, name: "每日摘要整理", archiveOnFinish: false },
      "sched-daily-1": { id: "sched-daily-1", name: "每日摘要", archiveOnFinish: false },
    },
    timelines: {
      "report-day0": { entries: makeTurnTimeline({ turnId: "t0", reply: SUBSTANTIVE_REPORT }) },
      "report-day1": { entries: makeTurnTimeline({ turnId: "t1", reply: SUBSTANTIVE_REPORT }) },
      "report-day2": { entries: makeTurnTimeline({ turnId: "t2", reply: NEXT_SUBSTANTIVE_REPORT }) },
      "invest-day1": { entries: makeTurnTimeline({ turnId: "ti", reply: SUBSTANTIVE_REPORT }) },
    },
  });

  const result = await h.coordinator.onTurnCompleted(newReport as never, "t2", h.paseo);
  assert.equal(result.action, "archived_superseded");
  assert.deepEqual(result.archivedWorkspaces, ["wks_day0", "wks_day1"]);
  assert.equal(h.workspaceMap.get("wks_day2")?.archivedAt, null);
  assert.equal(h.workspaceMap.get("wks_invest")?.archivedAt, null);
  assert.deepEqual(h.visibleUnreadScheduleReports(), ["report-day2", "invest-day1"]);
});

test("never archives non-scheduled sessions, archiveOnFinish=true schedules, or older sessions with pending questions, approvals, pins, errors, active work, or foreign agents", async () => {
  const nonScheduled = makeAgent({
    id: "manual-chat",
    workspaceId: "wks_manual",
    createdAt: "2026-12-08T00:10:00.000Z",
    labels: {},
  });
  const withPendingCard = makeAgent({
    id: "old-pending-card",
    workspaceId: "wks_card",
    createdAt: "2026-12-08T00:15:00.000Z",
    metadata: {
      [PENDING_CARD_METADATA_KEY]: {
        cardId: "ask-1",
        createdAt: "2026-12-08T00:16:00.000Z",
        status: "pending",
        questions: [
          {
            id: "q-1",
            number: 1,
            title: "要不要归档这篇？",
            options: [{ letter: "A", label: "归档", recommended: true }],
            multiSelect: false,
            allowCustom: true,
          },
        ],
      },
    },
  });
  const withPlainQuestion = makeAgent({
    id: "old-plain-q",
    workspaceId: "wks_plain_q",
    createdAt: "2026-12-08T00:18:00.000Z",
  });
  const withPendingApproval = makeAgent({
    id: "old-perm",
    workspaceId: "wks_perm",
    createdAt: "2026-12-08T00:20:00.000Z",
    pendingPermissions: [{ id: "p-1", kind: "tool", name: "run_command" }],
  });
  const withPersistedCodexQ = makeAgent({
    id: "old-codex-q",
    workspaceId: "wks_codex_q",
    createdAt: "2026-12-08T00:21:00.000Z",
    status: "closed",
    persistence: {
      metadata: {
        asyncQuestions: [{ item: { id: "q1", questions: [{ title: "Confirm?" }] } }],
      },
    },
  });
  const withOpenTab = makeAgent({
    id: "old-open-tab",
    workspaceId: "wks_open_tab",
    createdAt: "2026-12-08T00:22:00.000Z",
    labels: {
      [SCHEDULE_ID_LABEL_KEY]: DIGEST_SCHEDULE_ID,
      "paseo.open-agent-tab.cid_desktop": "true",
    },
  });
  const withPinnedWorkspace = makeAgent({
    id: "old-pinned",
    workspaceId: "wks_pinned",
    createdAt: "2026-12-08T00:23:00.000Z",
  });
  const withRunningWork = makeAgent({
    id: "old-running",
    workspaceId: "wks_running",
    createdAt: "2026-12-08T00:24:00.000Z",
    status: "running",
  });
  const withBackgroundWork = makeAgent({
    id: "old-bg-work",
    workspaceId: "wks_bg_work",
    createdAt: "2026-12-08T00:25:00.000Z",
    backgroundWork: { count: 1 },
  });
  const withAutoResume = makeAgent({
    id: "old-auto-resume",
    workspaceId: "wks_auto_resume",
    createdAt: "2026-12-08T00:26:00.000Z",
    metadata: {
      [SMART_ROUTER_AUTO_RESUME_METADATA_KEY]: {
        jobId: "j-1",
        mode: "wait",
        provider: "better-paseo-antigravity",
        model: "gemini-4-neon",
        windowId: "gemini-5h",
        windowLabel: "Gemini · 5h",
        reasonMessage: "Quota exceeded",
        stoppedAt: "2026-12-08T00:26:30.000Z",
        dueAt: "2026-12-08T03:00:00.000Z",
        resetAt: "2026-12-08T02:58:00.000Z",
        baseline: "2026-12-08T00:26:00.000Z",
        attempts: 0,
        maxAttempts: 3,
        verifyChecks: 0,
        lastSentAt: null,
        status: "waiting",
        statusNote: null,
        delegatedBot: null,
      },
    },
  });
  const withForeignSibling = makeAgent({
    id: "old-shared",
    workspaceId: "wks_shared",
    createdAt: "2026-12-08T00:27:00.000Z",
  });
  const foreignSibling = makeAgent({
    id: "manual-in-shared",
    workspaceId: "wks_shared",
    createdAt: "2026-12-08T00:28:00.000Z",
    labels: {},
  });
  const safeOldReport = makeAgent({
    id: "old-safe",
    workspaceId: "wks_safe",
    createdAt: "2026-12-08T00:29:00.000Z",
  });
  const newReport = makeAgent({
    id: "new-report",
    workspaceId: "wks_new",
    createdAt: "2026-12-09T01:30:04.000Z",
  });

  const h = createHarness({
    agents: [
      nonScheduled,
      withPendingCard,
      withPlainQuestion,
      withPendingApproval,
      withPersistedCodexQ,
      withOpenTab,
      withPinnedWorkspace,
      withRunningWork,
      withBackgroundWork,
      withAutoResume,
      withForeignSibling,
      foreignSibling,
      safeOldReport,
      makeAgent({ id: "reviewer", workspaceId: "wks_safe", labels: { "paseo.parent-agent-id": safeOldReport.id } }),
      newReport,
    ],
    workspaces: [
      {
        id: "wks_pinned",
        pinnedAt: "2026-12-08T00:23:30.000Z",
        background: false,
        archivingAt: null,
        archivedAt: null,
        status: "attention",
      },
    ],
    timelines: {
      "manual-chat": { entries: makeTurnTimeline({ turnId: "tm", reply: "NO_REPLY" }) },
      "old-pending-card": { entries: makeTurnTimeline({ turnId: "tc", reply: SUBSTANTIVE_REPORT }) },
      "old-plain-q": {
        entries: makeTurnTimeline({
          turnId: "tpq",
          reply: `${SUBSTANTIVE_REPORT}\n\n1. 是否归档？\nA. 归档（推荐）\nB. 保留\n\n❓ 待你回复\n决定是否归档。`,
        }),
      },
      "old-perm": { entries: makeTurnTimeline({ turnId: "tp", reply: SUBSTANTIVE_REPORT }) },
      "old-codex-q": { entries: makeTurnTimeline({ turnId: "tcq", reply: SUBSTANTIVE_REPORT }) },
      "old-open-tab": { entries: makeTurnTimeline({ turnId: "tot", reply: SUBSTANTIVE_REPORT }) },
      "old-pinned": { entries: makeTurnTimeline({ turnId: "tpin", reply: SUBSTANTIVE_REPORT }) },
      "old-running": { entries: makeTurnTimeline({ turnId: "trun", reply: SUBSTANTIVE_REPORT }) },
      "old-bg-work": { entries: makeTurnTimeline({ turnId: "tbg", reply: SUBSTANTIVE_REPORT }) },
      "old-auto-resume": { entries: makeTurnTimeline({ turnId: "tar", reply: SUBSTANTIVE_REPORT }) },
      "old-shared": { entries: makeTurnTimeline({ turnId: "tsh", reply: SUBSTANTIVE_REPORT }) },
      "manual-in-shared": { entries: makeTurnTimeline({ turnId: "tms", reply: "Working notes" }) },
      "old-safe": { entries: makeTurnTimeline({ turnId: "tsafe", reply: "1. 选择\nA. 执行（推荐）\nB. 忽略" }) },
      "reviewer": { entries: makeTurnTimeline({ turnId: "tr", reply: "❓ 待你回复\nNext step?" }) },
      "new-report": { entries: makeTurnTimeline({ turnId: "tnew", reply: NEXT_SUBSTANTIVE_REPORT }) },
    },
  });

  const nonScheduledResult = await h.coordinator.onTurnCompleted(nonScheduled as never, "tm", h.paseo);
  assert.equal(nonScheduledResult.action, "ignored");
  assert.equal(h.workspaceMap.get("wks_manual")?.archivedAt, null);

  const result = await h.coordinator.onTurnCompleted(newReport as never, "tnew", h.paseo);
  assert.equal(result.action, "archived_superseded");
  assert.deepEqual(result.archivedWorkspaces, ["wks_open_tab"]);
  assert.deepEqual(h.archivedWorkspaceCalls, ["wks_open_tab"]);

  const protectedIds = [
    "wks_manual",
    "wks_card",
    "wks_plain_q",
    "wks_perm",
    "wks_codex_q",
    "wks_safe",
    "wks_pinned",
    "wks_running",
    "wks_bg_work",
    "wks_auto_resume",
    "wks_shared",
    "wks_new",
  ];
  for (const wsId of protectedIds) {
    assert.equal(h.workspaceMap.get(wsId)?.archivedAt, null, `${wsId} must remain unarchived`);
  }

  assert.deepEqual(
    classifyCompletedScheduleTurn({
      agent: newReport as ScheduleCleanupAgent,
      replyText: NEXT_SUBSTANTIVE_REPORT,
      archiveOnFinish: true,
    }),
    { kind: "ignore", reason: "archive_on_finish" },
  );
});

test("only supersedes a tabbed report once all live workspace guards clear", async () => {
  const old = makeAgent({ id: "old", status: "closed",
    labels: { [SCHEDULE_ID_LABEL_KEY]: DIGEST_SCHEDULE_ID, "paseo.open-agent-tab.client": "true" } });
  const current = makeAgent({ id: "new", createdAt: "2026-12-10T00:00:00Z" });
  const h = createHarness({ agents: [old, current], timelines: {
    old: { entries: makeTurnTimeline({ turnId: "old", reply: SUBSTANTIVE_REPORT }) },
    new: { entries: makeTurnTimeline({ turnId: "new", reply: NEXT_SUBSTANTIVE_REPORT }) },
  } });
  const ws = h.workspaceMap.get(old.workspaceId!)!;
  const run = () => h.coordinator.onTurnCompleted(current as never, "new", h.paseo);
  const stays = async () => {
    assert.deepEqual((await run()).archivedWorkspaces, []);
    assert.equal(old.archivedAt, null);
    assert.equal(ws.archivedAt, null);
  };
  for (const patch of [
    { status: "failed" }, { status: "waiting" }, { status: "unknown" }, { labels: ["keep"] },
    { heartbeatCount: 1 }, { scripts: [{ lifecycle: "running" }] }, { setupStatus: "running" },
  ]) {
    const backup = { ...ws };
    Object.assign(ws, patch);
    await stays();
    for (const key of Object.keys(patch)) delete ws[key];
    Object.assign(ws, backup);
  }
  h.annotations.push(old.id);
  await stays();
  h.annotations.pop();
  h.targets.agentIds.add(old.id);
  await stays();
  h.targets.agentIds.clear();
  h.terminals.push({ workspaceId: ws.id });
  await stays();
  h.terminals.pop();
  h.pageInfo.hasMore = true;
  await stays();
  h.pageInfo.hasMore = false;

  const dir = mkdtempSync(join(tmpdir(), "schedule-archive-"));
  try {
    execFileSync("git", ["init", "-q", "-b", "main", dir]);
    writeFileSync(join(dir, ".gitignore"), "output/\n");
    execFileSync("git", ["-C", dir, "add", ".gitignore"]);
    execFileSync("git", ["-C", dir, "-c", "user.name=Test", "-c", "user.email=test", "commit", "-qm", "fixture"]);
    Object.assign(ws, { workspaceDirectory: dir, workspaceKind: "worktree", worktreeSlug: "report" });
    mkdirSync(join(dir, "output"));
    writeFileSync(join(dir, "output", ".env"), "local");
    await stays();
    rmSync(join(dir, "output", ".env"));
    const api = h.api;
    const ref = api.agents.ref;
    api.agents.ref = (id: string) => {
      const handle = ref(id);
      const read = handle.timeline.refetch;
      handle.timeline.refetch = async (...args: unknown[]) => {
        if (id === old.id) h.agentMap.set("manual", makeAgent({ id: "manual", labels: {}, workspaceId: ws.id }));
        return read(...args);
      };
      return handle;
    };
    await stays();
    api.agents.ref = ref;
    h.agentMap.delete("manual");
    const archive = api.workspaces.archive;
    api.workspaces.archive = async () => ({ archivedAt: null, warnings: ["busy"] });
    await stays();
    api.workspaces.archive = archive;
    assert.deepEqual((await run()).archivedWorkspaces, [ws.id]);
    assert.equal(current.archivedAt, null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("protects newer runs from straggler completions and guards NO_REPLY with prior history or shared workspaces", async () => {
  const straggler = makeAgent({
    id: "run-0830",
    workspaceId: "wks_0830",
    createdAt: "2026-12-08T00:30:00.000Z",
  });
  const newerRun = makeAgent({
    id: "run-0930",
    workspaceId: "wks_0930",
    createdAt: "2026-12-08T01:30:00.000Z",
  });
  const hOrder = createHarness({
    agents: [straggler, newerRun],
    timelines: {
      "run-0830": { entries: makeTurnTimeline({ turnId: "t1", reply: SUBSTANTIVE_REPORT }) },
      "run-0930": { entries: makeTurnTimeline({ turnId: "t2", reply: NEXT_SUBSTANTIVE_REPORT }) },
    },
  });
  const orderResult = await hOrder.coordinator.onTurnCompleted(straggler as never, "t1", hOrder.paseo);
  assert.equal(orderResult.action, "noop");
  assert.equal(hOrder.workspaceMap.get("wks_0930")?.archivedAt, null);

  const followUpNoReply = makeAgent({
    id: "followup-noop",
    workspaceId: "wks_followup",
    createdAt: "2026-12-08T01:30:00.000Z",
  });
  const hFollowUp = createHarness({
    agents: [followUpNoReply],
    timelines: {
      "followup-noop": {
        hasOlder: true,
        olderEntries: makeTurnTimeline({ turnId: "t1", reply: SUBSTANTIVE_REPORT }),
        entries: makeTurnTimeline({
          turnId: "t2",
          prompt: "再帮我核对一下第 1 条",
          reply: "NO_REPLY",
        }),
      },
    },
  });
  const followUpResult = await hFollowUp.coordinator.onTurnCompleted(
    followUpNoReply as never,
    "t2",
    hFollowUp.paseo,
  );
  assert.equal(followUpResult.action, "ignored");
  assert.equal(followUpResult.reason, "no_reply_has_prior_history");
  assert.equal(hFollowUp.workspaceMap.get("wks_followup")?.archivedAt, null);

  const autoResumedNoReply = makeAgent({
    id: "resumed-noop",
    workspaceId: "wks_resumed_noop",
    createdAt: "2026-12-08T01:30:00.000Z",
  });
  const hResumed = createHarness({
    agents: [autoResumedNoReply],
    timelines: {
      "resumed-noop": {
        hasOlder: true,
        olderEntries: [
          {
            timestamp: "2026-12-08T01:30:05.000Z",
            turnId: "t1",
            item: { type: "user_message", text: "Read and follow daily-digest.md." },
          },
        ],
        entries: [
          {
            timestamp: "2026-12-08T02:00:05.000Z",
            turnId: "t2",
            item: {
              type: "user_message",
              text: "Continue where you left off.",
              clientMessageId: "smart-router:auto-resume:job-1:1",
            },
          },
          {
            timestamp: "2026-12-08T02:00:30.000Z",
            turnId: "t2",
            item: { type: "assistant_message", text: "NO_REPLY" },
          },
        ],
      },
    },
  });
  const resumedResult = await hResumed.coordinator.onTurnCompleted(
    autoResumedNoReply as never,
    "t2",
    hResumed.paseo,
  );
  assert.equal(resumedResult.action, "archived_no_reply");
  assert.deepEqual(resumedResult.archivedWorkspaces, ["wks_resumed_noop"]);

  const sharedNoReply = makeAgent({
    id: "shared-noop",
    workspaceId: "wks_shared_noop",
    createdAt: "2026-12-08T01:30:00.000Z",
  });
  const manualTab = makeAgent({
    id: "manual-tab",
    workspaceId: "wks_shared_noop",
    createdAt: "2026-12-08T01:30:10.000Z",
    labels: {},
  });
  const hShared = createHarness({
    agents: [sharedNoReply, manualTab],
    timelines: {
      "shared-noop": { entries: makeTurnTimeline({ turnId: "t1", reply: "NO_REPLY" }) },
      "manual-tab": { entries: makeTurnTimeline({ turnId: "t2", reply: "Drafting" }) },
    },
  });
  const sharedResult = await hShared.coordinator.onTurnCompleted(
    sharedNoReply as never,
    "t1",
    hShared.paseo,
  );
  assert.equal(sharedResult.action, "archived_no_reply");
  assert.deepEqual(sharedResult.archivedWorkspaces, []);
  assert.deepEqual(sharedResult.archivedAgents, ["shared-noop"]);
  assert.equal(hShared.workspaceMap.get("wks_shared_noop")?.archivedAt, null);
  assert.equal(hShared.agentMap.get("manual-tab")?.archivedAt, null);

  const openTabNoReply = makeAgent({
    id: "open-noop",
    workspaceId: "wks_open_noop",
    labels: {
      [SCHEDULE_ID_LABEL_KEY]: DIGEST_SCHEDULE_ID,
      "paseo.open-agent-tab.cid_mobile": "true",
    },
  });
  const hOpenNoop = createHarness({
    agents: [openTabNoReply],
    timelines: {
      "open-noop": { entries: makeTurnTimeline({ turnId: "t1", reply: "NO_REPLY" }) },
    },
  });
  const openNoopResult = await hOpenNoop.coordinator.onTurnCompleted(
    openTabNoReply as never,
    "t1",
    hOpenNoop.paseo,
  );
  assert.equal(openNoopResult.action, "archived_no_reply");
  assert.ok(hOpenNoop.workspaceMap.get("wks_open_noop")?.archivedAt);

  assert.equal(
    hasPersistedAsyncQuestions({
      metadata: {
        asyncQuestions: [{ item: { id: "q1", questions: [{ title: "Q" }] }, resolution: { ok: true } }],
      },
    }),
    false,
  );
  assert.equal(
    isNoReplyTimelineClean(
      makeTurnTimeline({ turnId: "t1", reply: "NO_REPLY" }),
      "t1",
    ),
    true,
  );
});

test("shared NO_REPLY removes only the empty run, leaving a protected workspace and its active sessions intact", async () => {
  const owner = makeAgent({ id: "quiet" });
  const workspaceId = owner.workspaceId!;
  const sibling = makeAgent({ id: "busy", workspaceId, status: "running", labels: {} });
  const report = makeAgent({ id: "report", workspaceId });
  const h = createHarness({
    agents: [owner, sibling, report],
    timelines: {
      quiet: { entries: makeTurnTimeline({ turnId: "t", reply: "NO_REPLY" }) },
      report: { entries: makeTurnTimeline({ turnId: "r", reply: SUBSTANTIVE_REPORT }) },
    },
  });
  const ws = h.workspaceMap.get(workspaceId)!;
  Object.assign(ws, { status: "running", pinnedAt: owner.createdAt, labels: ["keep"],
    workspaceDirectory: "/example/plugin-data/personal-assistants/bots" });
  h.terminals.push({ workspaceId });
  const run = () => h.coordinator.onTurnCompleted(owner as never, "t", h.paseo);
  const stays = async () => {
    await run();
    assert.deepEqual(h.archivedAgentCalls, []);
    assert.deepEqual(h.archivedWorkspaceCalls, []);
  };
  ws.status = "waiting";
  await stays();
  ws.status = "running";
  ws.waitingOn = 1;
  await stays();
  ws.waitingOn = 0;
  h.awaitingWorkspaceIds.push(workspaceId);
  await stays();
  h.awaitingWorkspaceIds.pop();
  h.annotations.push(owner.id);
  await stays();
  h.annotations.pop();
  h.targets.agentIds.add(owner.id);
  await stays();
  h.targets.agentIds.clear();
  sibling.parentAgentId = owner.id;
  await stays();
  sibling.parentAgentId = null;
  h.annotations.push(sibling.id);
  assert.deepEqual((await run()).archivedAgents, [owner.id]);
  assert.deepEqual(h.archivedAgentCalls, [owner.id]);
  assert.deepEqual(h.archivedWorkspaceCalls, []);
  assert.equal(ws.archivedAt, null);
  assert.equal(sibling.archivedAt, null);
  assert.deepEqual(h.visibleUnreadScheduleReports(), [report.id]);
});

test("handles workspace-less scheduled agents by archiving the superseded agent directly", async () => {
  const oldStandalone = makeAgent({
    id: "standalone-old",
    labels: { [SCHEDULE_ID_LABEL_KEY]: DIGEST_SCHEDULE_ID, "paseo.open-agent-tab.client": "true" },
    workspaceId: null,
    createdAt: "2026-12-08T01:30:00.000Z",
  });
  const newStandalone = makeAgent({
    id: "standalone-new",
    workspaceId: null,
    createdAt: "2026-12-09T01:30:00.000Z",
  });
  const h = createHarness({
    agents: [oldStandalone, newStandalone],
    timelines: {
      "standalone-old": { entries: makeTurnTimeline({ turnId: "t1", reply: SUBSTANTIVE_REPORT }) },
      "standalone-new": { entries: makeTurnTimeline({ turnId: "t2", reply: NEXT_SUBSTANTIVE_REPORT }) },
    },
  });

  const result = await h.coordinator.onTurnCompleted(newStandalone as never, "t2", h.paseo);
  assert.equal(result.action, "archived_superseded");
  assert.deepEqual(result.archivedWorkspaces, []);
  assert.deepEqual(result.archivedAgents, ["standalone-old"]);
  assert.ok(h.agentMap.get("standalone-old")?.archivedAt);
  assert.equal(h.agentMap.get("standalone-new")?.archivedAt, null);
});

test("never self-archives NO_REPLY carrying a pending card or permission, and allows a new report with a question to replace a plain old report", async () => {
  const noopWithCard = makeAgent({
    id: "noop-card",
    workspaceId: "wks_noop_card",
    metadata: {
      [PENDING_CARD_METADATA_KEY]: {
        cardId: "ask-noop",
        createdAt: "2026-12-08T01:30:10.000Z",
        status: "pending",
        questions: [
          {
            id: "q-1",
            number: 1,
            title: "确认执行？",
            options: [{ letter: "A", label: "是", recommended: true }],
            multiSelect: false,
            allowCustom: true,
          },
        ],
      },
    },
  });
  const noopWithPerm = makeAgent({
    id: "noop-perm",
    workspaceId: "wks_noop_perm",
    pendingPermissions: [{ id: "perm-1", kind: "tool", name: "run" }],
  });
  const hNoopBlocked = createHarness({
    agents: [noopWithCard, noopWithPerm],
    timelines: {
      "noop-card": { entries: makeTurnTimeline({ turnId: "t1", reply: "NO_REPLY" }) },
      "noop-perm": { entries: makeTurnTimeline({ turnId: "t2", reply: "NO_REPLY" }) },
    },
  });
  const resCard = await hNoopBlocked.coordinator.onTurnCompleted(noopWithCard as never, "t1", hNoopBlocked.paseo);
  const resPerm = await hNoopBlocked.coordinator.onTurnCompleted(noopWithPerm as never, "t2", hNoopBlocked.paseo);
  assert.equal(resCard.action, "ignored");
  assert.equal(resPerm.action, "ignored");
  assert.equal(hNoopBlocked.workspaceMap.get("wks_noop_card")?.archivedAt, null);
  assert.equal(hNoopBlocked.workspaceMap.get("wks_noop_perm")?.archivedAt, null);

  const oldPlain = makeAgent({
    id: "old-plain",
    workspaceId: "wks_old_plain",
    createdAt: "2026-12-08T01:00:00.000Z",
  });
  const newBriefWithCard = makeAgent({
    id: "new-brief-card",
    workspaceId: "wks_new_brief",
    createdAt: "2026-12-09T01:00:00.000Z",
    metadata: {
      [PENDING_CARD_METADATA_KEY]: {
        cardId: "ask-brief",
        createdAt: "2026-12-09T01:02:00.000Z",
        status: "pending",
        questions: [
          {
            id: "q-1",
            number: 1,
            title: "拍板今日推进方向？",
            options: [{ letter: "A", label: "按推荐推进", recommended: true }],
            multiSelect: false,
            allowCustom: true,
          },
        ],
      },
    },
  });
  const hBrief = createHarness({
    agents: [oldPlain, newBriefWithCard],
    timelines: {
      "old-plain": { entries: makeTurnTimeline({ turnId: "t1", reply: SUBSTANTIVE_REPORT }) },
      "new-brief-card": { entries: makeTurnTimeline({ turnId: "t2", reply: NEXT_SUBSTANTIVE_REPORT }) },
    },
  });
  const briefRes = await hBrief.coordinator.onTurnCompleted(newBriefWithCard as never, "t2", hBrief.paseo);
  assert.equal(briefRes.action, "archived_superseded");
  assert.deepEqual(briefRes.archivedWorkspaces, ["wks_old_plain"]);
  assert.equal(hBrief.workspaceMap.get("wks_new_brief")?.archivedAt, null);
});

test("ScheduleCleanupCoordinator protects active error-retry runs and treats synthetic error-retry prompts as clean NO_REPLY", async () => {
  const retryingOld = makeAgent({
    id: "old-retrying",
    workspaceId: "wks_retrying",
    createdAt: "2026-12-08T01:00:00.000Z",
    metadata: {
      [SMART_ROUTER_ERROR_RETRY_METADATA_KEY]: {
        jobId: "er-1",
        provider: "better-paseo-antigravity",
        model: "gemini-4-neon",
        category: "process_exit",
        reasonMessage: "Antigravity CLI closed output or exited (exit code 2).",
        stoppedAt: "2026-12-08T01:01:00.000Z",
        dueAt: "2026-12-08T01:01:20.000Z",
        baseline: "2026-12-08T01:00:00.000Z",
        attempts: 0,
        maxAttempts: 2,
        lastSentAt: null,
        status: "waiting",
        statusNote: null,
        history: [],
      },
    },
  });
  const newRun = makeAgent({
    id: "new-run-after-retry",
    workspaceId: "wks_new_after_retry",
    createdAt: "2026-12-09T01:00:00.000Z",
  });
  const h = createHarness({
    agents: [retryingOld, newRun],
    timelines: {
      "old-retrying": { entries: makeTurnTimeline({ turnId: "t1", reply: SUBSTANTIVE_REPORT }) },
      "new-run-after-retry": { entries: makeTurnTimeline({ turnId: "t2", reply: NEXT_SUBSTANTIVE_REPORT }) },
    },
  });
  const res = await h.coordinator.onTurnCompleted(newRun as never, "t2", h.paseo);
  assert.equal(res.action, "noop");
  assert.equal(h.workspaceMap.get("wks_retrying")?.archivedAt, null);

  assert.equal(
    isNoReplyTimelineClean(
      [
        {
          timestamp: "2026-12-09T01:00:00.000Z",
          turnId: "t1",
          item: { type: "user_message", text: "运行每日汇报" },
        },
        {
          timestamp: "2026-12-09T01:00:20.000Z",
          turnId: "t2",
          item: {
            type: "user_message",
            text: "[系统自动重试] 继续",
            clientMessageId: "smart-router:error-retry:er-1:1",
          },
        },
        {
          timestamp: "2026-12-09T01:00:30.000Z",
          turnId: "t-compact",
          item: {
            type: "user_message",
            text: "/compact",
            clientMessageId: "paseo-idle-compact:t2",
          },
        },
        {
          timestamp: "2026-12-09T01:00:40.000Z",
          turnId: "t2",
          item: { type: "assistant_message", text: "NO_REPLY" },
        },
      ],
      "t2",
    ),
    true,
  );

  const compactRes = await h.coordinator.onTurnCompleted(newRun as never, "t-compact", {
    ...h.paseo,
    agents: {
      ...(h.paseo as unknown as { agents: Record<string, unknown> }).agents,
      ref() {
        return {
          async refresh() {
            return { agent: newRun, project: null };
          },
          timeline: {
            async refetch() {
              return {
                entries: [
                  {
                    timestamp: "2026-12-09T01:05:00.000Z",
                    turnId: "t-compact",
                    item: { type: "user_message", text: "/compact" },
                  },
                ],
                agent: newRun,
                hasOlder: false,
                startCursor: null,
                error: null,
              };
            },
          },
        };
      },
    },
  } as never);
  assert.equal(compactRes.action, "ignored");
  assert.equal(compactRes.reason, "compaction_turn");
});

test("isNoReplyTimelineClean never allows archiving when an untagged prior assistant report precedes a turnId-tagged NO_REPLY turn", () => {
  const entries: TimelineEntryLike[] = [
    {
      timestamp: "2026-12-09T01:00:00.000Z",
      turnId: null,
      item: { type: "user_message", text: '<paseo-message kind="schedule">run</paseo-message>' },
    },
    {
      timestamp: "2026-12-09T01:00:10.000Z",
      turnId: null,
      item: { type: "assistant_message", text: SUBSTANTIVE_REPORT },
    },
    {
      timestamp: "2026-12-09T01:05:00.000Z",
      turnId: "t-follow-up",
      item: { type: "user_message", text: "收到，记一下" },
    },
    {
      timestamp: "2026-12-09T01:05:05.000Z",
      turnId: "t-follow-up",
      item: { type: "assistant_message", text: "NO_REPLY" },
    },
  ];
  assert.equal(isNoReplyTimelineClean(entries, "t-follow-up"), false);
});

test("blocked, canceled, or failing workspace archive on NO_REPLY never falls through to archive the agent", async () => {
  const cases: Array<{
    readonly name: string;
    readonly expectedReason: string;
    readonly archiveImpl: (workspaceId: string) => Promise<unknown>;
  }> = [
    {
      name: "safer archive warning block",
      expectedReason: "workspace_archive_blocked",
      archiveImpl: async (workspaceId) => ({
        requestId: "req-block",
        workspaceId,
        archivedAt: null,
        error: "Workspace has running agents or uncommitted changes",
        warnings: [{ code: "agents.running", message: "Another agent is running" }],
      }),
    },
    {
      name: "user undo cancel",
      expectedReason: "workspace_archive_blocked",
      archiveImpl: async (workspaceId) => ({
        requestId: "req-cancel",
        workspaceId,
        archivedAt: null,
        error: "Workspace archive was undone",
        canceled: true,
      }),
    },
    {
      name: "archive exception",
      expectedReason: "workspace_archive_failed",
      archiveImpl: async () => {
        throw new Error("daemon archive failed");
      },
    },
  ];

  for (const tc of cases) {
    const noReplyAgent = makeAgent({
      id: `noop-${tc.expectedReason}`,
      workspaceId: "wks_blocked_noop",
      createdAt: "2026-12-19T01:30:00.000Z",
    });
    const h = createHarness({
      agents: [noReplyAgent],
      timelines: {
        [noReplyAgent.id]: { entries: makeTurnTimeline({ turnId: "t1", reply: "NO_REPLY" }) },
      },
    });
    const patchedPaseo = {
      ...h.paseo,
      workspaces: {
        ...(h.paseo as unknown as { workspaces: Record<string, unknown> }).workspaces,
        archive: tc.archiveImpl,
      },
    };
    const result = await h.coordinator.onTurnCompleted(
      noReplyAgent as never,
      "t1",
      patchedPaseo as never,
    );
    assert.equal(result.action, "noop", tc.name);
    assert.equal(result.reason, tc.expectedReason, tc.name);
    assert.deepEqual(result.archivedWorkspaces, [], tc.name);
    assert.deepEqual(result.archivedAgents, [], tc.name);
    assert.deepEqual(h.archivedAgentCalls, [], `${tc.name} must not archive the agent`);
    assert.equal(h.agentMap.get(noReplyAgent.id)?.archivedAt, null, tc.name);
  }
});

test("schedule cleanup never claims a resident bot's chat, whichever plugin runs the bot", () => {
  const scheduled = (markers: Partial<ScheduleCleanupAgent> = {}) => isTopLevelScheduledAgent({
    id: "agent", status: "idle", ...markers, labels: { [SCHEDULE_ID_LABEL_KEY]: "daily", ...markers.labels },
  });
  assert.equal(scheduled(), "daily");
  assert.equal(scheduled({ labels: { "paseo-bots.bot": "r", "paseo-bots.routine": "daily" } }), "daily");
  assert.equal(scheduled({ metadata: { "personal-assistants.bot-id": "primary" } }), null);
  assert.equal(scheduled({ labels: { "paseo-bots.bot": "r" } }), null);
  assert.equal(scheduled({ metadata: { "bot-identity.id": "acme:42" } }), null);
});

test("external helper labels on another workspace session never bypass workspace archive protection", async () => {
  for (const helperMarkers of [
    { labels: { "paseo-bots.helper": "auto-rename", "paseo.open-agent-tab.cid_desktop": "true" } },
    { labels: { "bot-identity.id": "acme:1", "bot-identity.role": "helper", "paseo.open-agent-tab.cid_desktop": "true" } },
  ]) {
    const noReplyRun = makeAgent({
      id: "sched-noop",
      workspaceId: "wks_shared_bot",
      createdAt: "2026-12-08T01:30:00.000Z",
    });
    const paPrimaryBot = makeAgent({
      id: "pa-primary",
      workspaceId: "wks_shared_bot",
      createdAt: "2026-12-07T01:00:00.000Z",
      metadata: { "personal-assistants.bot-id": "primary" },
      labels: helperMarkers.labels,
    });
    const hNoop = createHarness({
      agents: [noReplyRun, paPrimaryBot],
      timelines: {
        "sched-noop": { entries: makeTurnTimeline({ turnId: "t1", reply: "NO_REPLY" }) },
        "pa-primary": { entries: makeTurnTimeline({ turnId: "tb", reply: "Primary bot chat" }) },
      },
    });
    const noopRes = await hNoop.coordinator.onTurnCompleted(noReplyRun as never, "t1", hNoop.paseo);
    assert.equal(noopRes.action, "archived_no_reply");
    assert.deepEqual(noopRes.archivedWorkspaces, []);
    assert.deepEqual(noopRes.archivedAgents, ["sched-noop"]);
    assert.equal(hNoop.workspaceMap.get("wks_shared_bot")?.archivedAt, null);
    assert.equal(hNoop.agentMap.get("pa-primary")?.archivedAt, null);

    const oldReport = makeAgent({
      id: "sched-old",
      workspaceId: "wks_superseded_bot",
      createdAt: "2026-12-08T01:30:00.000Z",
    });
    const paInOld = makeAgent({
      id: "pa-in-old",
      workspaceId: "wks_superseded_bot",
      createdAt: "2026-12-07T01:00:00.000Z",
      metadata: { "personal-assistants.bot-id": "primary" },
      labels: helperMarkers.labels,
    });
    const newReport = makeAgent({
      id: "sched-new",
      workspaceId: "wks_new_report",
      createdAt: "2026-12-09T01:30:00.000Z",
    });
    const hSup = createHarness({
      agents: [oldReport, paInOld, newReport],
      timelines: {
        "sched-old": { entries: makeTurnTimeline({ turnId: "to", reply: SUBSTANTIVE_REPORT }) },
        "pa-in-old": { entries: makeTurnTimeline({ turnId: "tp", reply: "Primary bot chat" }) },
        "sched-new": { entries: makeTurnTimeline({ turnId: "tn", reply: NEXT_SUBSTANTIVE_REPORT }) },
      },
    });
    const supRes = await hSup.coordinator.onTurnCompleted(newReport as never, "tn", hSup.paseo);
    assert.equal(supRes.action, "noop");
    assert.deepEqual(supRes.archivedWorkspaces, []);
    assert.equal(hSup.workspaceMap.get("wks_superseded_bot")?.archivedAt, null);
    assert.equal(hSup.agentMap.get("pa-in-old")?.archivedAt, null);
  }
});

test("a missed completion reconciles only verified runs after all blockers clear", async () => {
  const old = makeAgent({ id: "old", status: "closed" });
  const child = makeAgent({ id: "child", workspaceId: old.workspaceId, labels: {}, parentAgentId: old.id });
  const nested = makeAgent({ id: "nested", workspaceId: old.workspaceId, labels: {},
    parentAgentId: child.id, status: "running", background: true });
  const next = makeAgent({ id: "new", createdAt: "2026-12-09T00:30:00Z" });
  const h = createHarness({ agents: [old, child, nested, next], timelines: {
    old: { entries: makeTurnTimeline({ turnId: "old", reply: SUBSTANTIVE_REPORT }) },
    new: { entries: makeTurnTimeline({ turnId: "follow-up", reply: "NO_REPLY",
      extraRows: makeTurnTimeline({ turnId: "initial", reply: NEXT_SUBSTANTIVE_REPORT }) }) },
  } });
  const ws = h.workspaceMap.get(old.workspaceId!)!;
  const check = async () => {
    await h.coordinator.reconcile(h.paseo);
    assert.deepEqual(h.archivedWorkspaceCalls, []);
  };
  await check();
  nested.status = "closed";
  const run = h.runs.find(r => r.agentId === next.id)!;
  run.output = NEXT_SUBSTANTIVE_REPORT;
  for (const patch of [
    { status: "running" }, { status: "failed" }, { output: "" }, { output: "NO_REPLY" },
    { id: "wrong" }, { workspaceId: "other" }, { agentId: "other" },
  ]) {
    const saved = { ...run };
    Object.assign(run, patch);
    await check();
    Object.assign(run, saved);
  }
  ws.title = "Personal notes";
  await check();
  ws.title = "Digest";
  ws.labels = ["keep"];
  await check();
  ws.labels = [];
  h.annotations.push(child.id);
  await check();
  h.annotations.pop();
  old.labels["paseo.schedule-run"] = "copied";
  await check();
  old.labels["paseo.schedule-run"] = "run-old";
  const foreign = makeAgent({ id: "foreign", status: "closed", background: true, workspaceId: ws.id,
    labels: { "paseo.parent-agent-id": "outside", "paseo.parent-server-id": "remote" } });
  h.agentMap.set(foreign.id, foreign);
  await check();
  h.agentMap.delete(foreign.id);
  const elsewhere = makeAgent({ id: "elsewhere", parentAgentId: old.id, labels: {}, status: "running" });
  h.agentMap.set(elsewhere.id, elsewhere);
  await check();
  h.agentMap.delete(elsewhere.id);
  const earlier = old.lastUserMessageAt;
  old.lastUserMessageAt = next.createdAt;
  await check();
  old.lastUserMessageAt = earlier;
  ws.workspaceDirectory = old.cwd;
  ws.workspaceKind = "directory";
  ws.projectId = "project";
  Object.assign(h.workspaceMap.get(next.workspaceId!)!, { workspaceKind: "directory", projectId: "project" });
  h.terminals.push({ workspaceId: ws.id, cwd: old.cwd });
  await check();
  h.terminals[0]!.workspaceId = next.workspaceId!;
  const ref = h.api.agents.ref;
  h.api.agents.ref = id => {
    const handle = ref(id);
    const read = handle.timeline.refetch;
    handle.timeline.refetch = async opts => {
      if (id === old.id) run.status = "failed";
      return read(opts);
    };
    return handle;
  };
  await check();
  h.api.agents.ref = ref;
  run.status = "succeeded";
  await h.coordinator.reconcile(h.paseo);
  await h.coordinator.reconcile(h.paseo);
  assert.deepEqual(h.archivedWorkspaceCalls, [ws.id]);
  assert.equal(next.archivedAt, null);
});

test("activity summaries cannot stand in for an assistant report, even on a later sweep", async () => {
  const old = makeAgent({ id: "old" });
  const next = makeAgent({ id: "next", createdAt: "2026-12-09T00:30:00Z" });
  const entries = makeTurnTimeline({ turnId: "next", reply: NEXT_SUBSTANTIVE_REPORT });
  const reply = entries.pop()!;
  const h = createHarness({ agents: [old, next], timelines: { next: { entries } } });
  const run = h.runs[1]!;
  for (const text of ["No activity to display.", "[User] Read the daily report", NEXT_SUBSTANTIVE_REPORT]) {
    run.output = text;
    await h.coordinator.reconcile(h.paseo);
    assert.deepEqual(h.archivedWorkspaceCalls, []);
  }
  entries.push(reply);
  await h.coordinator.reconcile(h.paseo);
  assert.deepEqual(h.archivedWorkspaceCalls, [old.workspaceId]);
});

test("recorded titles survive schedule edits while prompt and verified legacy titles can retire", async () => {
  const current = makeAgent({ id: "next", createdAt: "2026-12-09T00:30:00Z" });
  const history = ["renamed-schedule", "manual", "prompt", "legacy", "lookalike"].map(id => makeAgent({ id }));
  const h = createHarness({ agents: [...history, current], timelines: {
    next: { entries: makeTurnTimeline({ turnId: "next", reply: NEXT_SUBSTANTIVE_REPORT }) },
  } });
  const titles = ["Old name", "Personal notes", "Read today", "Legacy · 2026-12-08 00:30", "Notes · 2026-12-08 00:30"];
  for (const [i, agent] of history.entries()) {
    Object.assign(h.runs[i]!, { promptTitle: "Read today", legacyTitle: titles[3] });
    const ws = h.workspaceMap.get(agent.workspaceId!)!;
    ws.title = titles[i];
    if (i < 2) ws.metadata = { "ask-inbox.scheduleTitle": "Old name" };
    if (i === 2) h.runs[i]!.title = "";
  }
  await h.coordinator.reconcile(h.paseo);
  assert.deepEqual(h.archivedWorkspaceCalls, ["wks_renamed-schedule", "wks_prompt", "wks_legacy"]);
});

test("a lone silent run waits for persisted success and still checks the full conversation", async () => {
  const empty = makeAgent({ id: "empty" });
  const entries = makeTurnTimeline({ turnId: "t", reply: "NO_REPLY" });
  const h = createHarness({ agents: [empty], timelines: { empty: { entries } } });
  const run = h.runs[0]!;
  run.status = "running";
  run.output = "NO_REPLY";
  h.targets.agentIds.add(empty.id);
  await h.coordinator.onTurnCompleted(empty as never, "t", h.paseo);
  h.targets.agentIds.clear();
  await h.coordinator.reconcile(h.paseo);
  assert.deepEqual(h.archivedWorkspaceCalls, []);
  run.status = "succeeded";
  const first = makeTurnTimeline({ turnId: "first", reply: SUBSTANTIVE_REPORT });
  entries.unshift(...first);
  await h.coordinator.reconcile(h.paseo);
  assert.deepEqual(h.archivedWorkspaceCalls, []);
  entries.splice(0, first.length);
  await h.coordinator.reconcile(h.paseo);
  assert.deepEqual(h.archivedWorkspaceCalls, [empty.workspaceId]);
  h.coordinator.dispose();
});
