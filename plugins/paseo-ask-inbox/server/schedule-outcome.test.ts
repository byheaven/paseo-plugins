import assert from "node:assert/strict";
import test from "node:test";
import { inboxItemSchema } from "../shared/inbox-snapshot";
import { parseReportBlocks } from "../shared/report-blocks";
import {
  SCHEDULE_OUTCOME_METADATA_KEY,
  resolveScheduleOutcome,
} from "../shared/schedule-outcome";
import {
  ScheduleCleanupCoordinator,
  classifyCompletedScheduleTurn,
  type ScheduleCleanupAgent,
  type ScheduleCleanupWorkspace,
} from "./schedule-cleanup";
import { attachScheduleOutcomeTool, createScheduleOutcomeTool } from "./schedule-outcome-tool";
import type { ScheduleRun } from "./schedule-meta";

function makeScheduledHarness(options: {
  readonly replyText?: string | null;
  readonly runOutput?: string | null;
  readonly outcomeMeta?: Record<string, unknown>;
  readonly turnId?: string;
  readonly priorSubstantiveTurn?: boolean;
}) {
  const turnId = options.turnId ?? "turn-1";
  const agent: ScheduleCleanupAgent & {
    status: string;
    activeTurn: { turnId: string } | null;
    updatedAt: string;
    lastUserMessageAt: string;
  } = {
    id: "agent-sched-1",
    workspaceId: "ws-sched-1",
    parentAgentId: null,
    background: false,
    archivedAt: null,
    status: "idle",
    activeTurn: null,
    updatedAt: "2027-01-01T00:01:00.000Z",
    lastUserMessageAt: "2027-01-01T00:00:00.000Z",
    labels: {
      "paseo.schedule-id": "sched-daily",
      "paseo.schedule-run": "run-1",
    },
    metadata: options.outcomeMeta
      ? { [SCHEDULE_OUTCOME_METADATA_KEY]: options.outcomeMeta }
      : {},
  };
  const workspace: ScheduleCleanupWorkspace = {
    id: "ws-sched-1",
    title: "Daily Check · 01-01 00:00",
    background: false,
    archivedAt: null,
    archivingAt: null,
    status: "done",
    waitingOn: null,
    workspaceKind: "local",
    metadata: { "ask-inbox.scheduleTitle": "Daily Check · 01-01 00:00" },
  };
  const run: ScheduleRun = {
    id: "run-1",
    agentId: agent.id,
    workspaceId: workspace.id,
    status: "succeeded",
    startedAt: Date.parse("2027-01-01T00:00:00.000Z"),
    output: options.runOutput ?? "",
    title: workspace.title,
  };
  const entries: Array<{
    seqStart: number;
    turnId: string | null;
    timestamp: string;
    item: Record<string, unknown>;
  }> = [
    {
      seqStart: 1,
      turnId: "turn-0",
      timestamp: "2027-01-01T00:00:00.000Z",
      item: { type: "user_message", text: "Run daily check" },
    },
  ];
  if (options.priorSubstantiveTurn) {
    entries.push({
      seqStart: 2,
      turnId: "turn-0",
      timestamp: "2027-01-01T00:00:10.000Z",
      item: { type: "assistant_message", text: "## Alert\nSomething important happened." },
    });
  }
  entries.push({
    seqStart: entries.length + 1,
    turnId,
    timestamp: "2027-01-01T00:00:20.000Z",
    item: { type: "tool_call", callId: "call-outcome", name: "set_schedule_outcome" },
  });
  if (typeof options.replyText === "string") {
    entries.push({
      seqStart: entries.length + 1,
      turnId,
      timestamp: "2027-01-01T00:00:30.000Z",
      item: { type: "assistant_message", text: options.replyText },
    });
  }

  const archivedWorkspaces: string[] = [];
  const archivedAgents: string[] = [];
  const paseo = {
    hosts: { list: async () => ({ self: { serverId: "srv-1" }, hosts: [] }) },
    workspaces: {
      list: async () => ({ entries: workspace.archivedAt ? [] : [workspace], pageInfo: { hasMore: false } }),
      archive: async (id: string) => {
        workspace.archivedAt = "2027-01-01T00:02:00.000Z";
        agent.archivedAt = "2027-01-01T00:02:00.000Z";
        archivedWorkspaces.push(id);
        return { requestId: "req-1", workspaceId: id, archivedAt: workspace.archivedAt, error: null };
      },
      ref: () => ({
        refresh: async () => ({ ...workspace }),
        archive: async () => {
          workspace.archivedAt = "2027-01-01T00:02:00.000Z";
          agent.archivedAt = "2027-01-01T00:02:00.000Z";
          archivedWorkspaces.push(workspace.id);
          return { requestId: "req-1", workspaceId: workspace.id, archivedAt: workspace.archivedAt, error: null };
        },
      }),
    },
    terminals: { list: async () => ({ entries: [], pageInfo: { hasMore: false } }) },
    schedules: { list: async () => [] },
    agents: {
      list: async () => ({ entries: [{ agent }], pageInfo: { hasMore: false } }),
      ref: () => ({
        id: agent.id,
        refresh: async () => ({ agent: { ...agent, metadata: { ...agent.metadata } } }),
        setMetadata: async (patch: Record<string, unknown>) => {
          agent.metadata = { ...agent.metadata, ...patch };
        },
        archive: async () => {
          archivedAgents.push(agent.id);
        },
        timeline: {
          refetch: async () => ({
            error: null,
            gap: false,
            staleCursor: false,
            epoch: "e1",
            hasOlder: false,
            hasNewer: false,
            startCursor: null,
            endCursor: null,
            agent,
            entries,
          }),
        },
      }),
    },
  };

  const coordinator = new ScheduleCleanupCoordinator({
    settleDelayMs: 0,
    getHostServerId: async () => "srv-1",
    getRuns: async () => [run],
    getInboxSnapshot: async () => ({
      snapshot: {
        serverId: "srv-1",
        hostLabel: "Host",
        generatedAtMs: Date.now(),
        revision: 1,
        items: [],
        primaryReturnTarget: null,
      },
      incomplete: false,
      failedAgentIds: new Set<string>(),
    }),
    getPendingAnnotationState: async () => ({ readable: true, agentIds: [] }),
    getActiveSecretState: async () => ({ readable: true, agentIds: [] }),
    getActiveOutboxState: async () => ({ readable: true, agentIds: [] }),
    listScheduleTargets: async () => ({
      readable: true,
      agentIds: new Set<string>(),
      workspaceIds: new Set<string>(),
      cwds: new Set<string>(),
    }),
    log: () => {},
    warn: () => {},
  });

  return { agent, coordinator, paseo, archivedWorkspaces, archivedAgents };
}

test("set_schedule_outcome binds scheduleRunId and live activeTurn.turnId and rejects non-scheduled sessions", async () => {
  const patches: Record<string, unknown>[] = [];
  const recordedIds: string[] = [];
  const tool = createScheduleOutcomeTool((agentId) => recordedIds.push(agentId));

  const scheduledPaseo = {
    agents: {
      ref: () => ({
        refresh: async () => ({
          agent: {
            id: "a1",
            labels: { "paseo.schedule-id": "sched-1", "paseo.schedule-run": "run-9" },
            activeTurn: { turnId: "turn-9" },
          },
        }),
        setMetadata: async (patch: Record<string, unknown>) => {
          patches.push(patch);
        },
      }),
    },
  };
  const ok = await tool.execute(
    { outcome: "noop", reason: "No changes since last run" },
    { agent: { id: "a1" }, paseo: scheduledPaseo } as never,
  );
  assert.equal((ok.structuredContent as { recorded?: boolean }).recorded, true);
  assert.deepEqual(recordedIds, ["a1"]);
  const stored = patches[0]?.[SCHEDULE_OUTCOME_METADATA_KEY] as Record<string, unknown>;
  assert.equal(stored.outcome, "noop");
  assert.equal(stored.scheduleRunId, "run-9");
  assert.equal(stored.turnId, "turn-9");

  const nonScheduled = await tool.execute(
    { outcome: "noop" },
    {
      agent: { id: "a2" },
      paseo: {
        agents: {
          ref: () => ({
            refresh: async () => ({ agent: { id: "a2", labels: {}, activeTurn: { turnId: "t2" } } }),
            setMetadata: async () => {
              throw new Error("should not write metadata");
            },
          }),
        },
      },
    } as never,
  );
  assert.equal((nonScheduled.structuredContent as { recorded?: boolean }).recorded, false);

  const baseReq = {
    agentId: "a1",
    labels: { "paseo.schedule-id": "sched-1", "paseo.schedule-run": "run-9" },
    metadata: {},
    workspaceId: "ws-1",
    provider: "claude",
    cwd: "/tmp",
    reason: "create" as const,
    purpose: "interactive" as const,
    title: null,
    env: {},
    mcpServers: {},
    background: false,
    tools: [],
    appendSystemPrompt: [],
  };
  assert.equal(attachScheduleOutcomeTool(baseReq, tool).tools.length, 1);
  assert.equal(
    attachScheduleOutcomeTool({ ...baseReq, labels: { ...baseReq.labels, "paseo.parent-agent-id": "p" } }, tool).tools
      .length,
    0,
  );
});

test("structured noop archives empty runs on turn completion and reconcile, while never hiding substantive prose or stale outcomes", async () => {
  const validMeta = {
    outcome: "noop",
    scheduleRunId: "run-1",
    turnId: "turn-1",
    recordedAt: "2027-01-01T00:00:20.000Z",
  };

  // Positive: verified noop + empty reply + empty run output archives cleanly.
  const emptyNoop = makeScheduledHarness({ replyText: null, runOutput: "", outcomeMeta: validMeta });
  const emptyRes = await emptyNoop.coordinator.onTurnCompleted(emptyNoop.agent, "turn-1", emptyNoop.paseo as never);
  assert.equal(emptyRes.action, "archived_no_reply");
  assert.deepEqual(emptyNoop.archivedWorkspaces, ["ws-sched-1"]);

  // Positive: reconcile path (turnId = null) also archives verified empty noop.
  const reconcileNoop = makeScheduledHarness({ replyText: null, runOutput: "", outcomeMeta: validMeta });
  await reconcileNoop.coordinator.reconcile(reconcileNoop.paseo as never);
  assert.deepEqual(reconcileNoop.archivedWorkspaces, ["ws-sched-1"]);

  // Hazard (F3): noop paired with substantive final reply ALWAYS surfaces as a report and never archives.
  const proseNoop = makeScheduledHarness({
    replyText: "## Morning Summary\n3 PRs merged overnight.",
    runOutput: "## Morning Summary\n3 PRs merged overnight.",
    outcomeMeta: validMeta,
  });
  assert.equal(
    resolveScheduleOutcome({
      agent: proseNoop.agent,
      replyText: "## Morning Summary\n3 PRs merged overnight.",
      runOutput: "## Morning Summary\n3 PRs merged overnight.",
      turnId: "turn-1",
    }).kind,
    "report",
  );
  const proseRes = await proseNoop.coordinator.onTurnCompleted(proseNoop.agent, "turn-1", proseNoop.paseo as never);
  assert.notEqual(proseRes.action, "archived_no_reply");
  assert.deepEqual(proseNoop.archivedWorkspaces, []);

  // Hazard (F3): stale turnId on reconcile (turnId = null) is rejected via latest timeline turnId.
  const staleTurn = makeScheduledHarness({
    replyText: null,
    runOutput: "",
    turnId: "turn-2",
    outcomeMeta: { ...validMeta, turnId: "turn-1" },
  });
  await staleTurn.coordinator.reconcile(staleTurn.paseo as never);
  assert.deepEqual(staleTurn.archivedWorkspaces, []);

  // Hazard (F3): mismatched scheduleRunId is ignored.
  const staleRun = makeScheduledHarness({
    replyText: null,
    runOutput: "",
    outcomeMeta: { ...validMeta, scheduleRunId: "run-old" },
  });
  const staleRunRes = await staleRun.coordinator.onTurnCompleted(staleRun.agent, "turn-1", staleRun.paseo as never);
  assert.equal(staleRunRes.action, "ignored");
  assert.equal(staleRunRes.reason, "empty_reply");

  // Hazard (F3): empty reply WITHOUT structured noop stays ignored.
  const plainEmpty = makeScheduledHarness({ replyText: null, runOutput: "" });
  const plainEmptyRes = await plainEmpty.coordinator.onTurnCompleted(plainEmpty.agent, "turn-1", plainEmpty.paseo as never);
  assert.equal(plainEmptyRes.action, "ignored");
  assert.equal(plainEmptyRes.reason, "empty_reply");

  // Hazard: needs_human outcome never auto-archives even if reply text is NO_REPLY.
  const needsHuman = classifyCompletedScheduleTurn({
    agent: {
      ...emptyNoop.agent,
      metadata: {
        [SCHEDULE_OUTCOME_METADATA_KEY]: { ...validMeta, outcome: "needs_human" },
      },
    },
    replyText: "NO_REPLY",
    runOutput: "NO_REPLY",
    turnId: "turn-1",
    archiveOnFinish: false,
  });
  assert.notEqual(needsHuman.kind, "no_reply");
});

test("parseReportBlocks adapts shared markdown tokenizer to the closed ReportBlockKind snapshot schema", () => {
  const md = "# Digest\n\n---\n\n$$\nx^2 + y^2 = z^2\n$$\n\n- item 1";
  const blocks = parseReportBlocks(md);
  assert.deepEqual(
    blocks.map((b) => b.kind),
    ["heading", "paragraph", "list-item"],
  );
  assert.ok(blocks.every((b, idx) => b.id.startsWith(`blk-${idx}-`)));
  const parsed = inboxItemSchema.safeParse({
    fingerprint: "report:s:a:1:h",
    kind: "report",
    serverId: "s",
    hostLabel: "Host",
    agentId: "a",
    workspaceId: null,
    agentTitle: "Digest",
    workspaceTitle: null,
    provider: "claude",
    projectKey: "workflow",
    projectLabel: "Workflow",
    projectOrder: 1,
    isBot: false,
    scheduleId: "sched-1",
    askedAt: 1,
    replyText: md,
    summary: "Digest",
    blocks,
    lastReplyAtIso: "2027-01-01T00:00:00.000Z",
  });
  assert.equal(parsed.success, true);
});
