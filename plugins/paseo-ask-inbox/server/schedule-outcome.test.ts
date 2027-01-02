import assert from "node:assert/strict";
import test from "node:test";
import { inboxItemSchema } from "../shared/inbox-snapshot";
import { parseReportBlocks } from "../shared/report-blocks";
import {
  SCHEDULE_OUTCOME_METADATA_KEY,
  resolveScheduleOutcome,
} from "../shared/schedule-outcome";
import { AskNotifier } from "./notifier";
import {
  ScheduleCleanupCoordinator,
  classifyCompletedScheduleTurn,
  type ScheduleCleanupAgent,
  type ScheduleCleanupWorkspace,
} from "./schedule-cleanup";
import {
  SCHEDULE_OUTCOME_GUIDANCE_KEY,
  attachScheduleOutcomeTool,
  createScheduleOutcomeTool,
} from "./schedule-outcome-tool";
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

  return { agent, coordinator, paseo, archivedWorkspaces, archivedAgents, entries };
}

test("only a matching successful retry clears a failed scheduled tool before archive", async () => {
  const failed = { name: "lookup", status: "completed", detail: { input: { key: "one" }, output: { isError: true } } };
  const ok = { ...failed, detail: { input: { key: "one" }, output: { isError: false } } };
  for (const [calls, blocked] of [
    [[failed], true],
    [[{ name: "check", status: "completed", detail: { output: { error: "upstream_failed" } } }], true],
    [[{ name: "check", status: "failed" }, ok], true],
    [[{ name: "shell", status: "failed", detail: { type: "shell", command: "grep value file", exitCode: 2 } }], true],
    [[{ name: "shell", status: "completed", detail: { type: "shell", command: "grep value file", exitCode: 2 } }], true],
    [[{ name: "shell", status: "completed", detail: { type: "shell", command: "grep value file", exitCode: 1, output: '{"error":"none"}' } }], false],
    [[{ name: "shell", status: "completed", detail: { type: "shell", command: "cat status.json", exitCode: 0, output: '{"status":"failed","job":"unrelated"}' } }], false],
    [[{ name: "read_file", status: "completed", detail: { type: "read", filePath: "ci.json", output: '{"ok":false,"checked":true}' } }], false],
    [[{ name: "get_agent_status", status: "completed", detail: { output: { isError: false, content: [{ type: "text", text: '{"agentId":"a1","status":"failed"}' }] } } }], false],
    [[failed, { ...ok, detail: { input: { key: "two" } } }], true],
    [[failed, ok], false],
    [[{ name: "shell", status: "failed", detail: { type: "shell", command: "grep value file", exitCode: 1 } }], false],
  ] as const) {
    const h = makeScheduledHarness({ replyText: "NO_REPLY", runOutput: "NO_REPLY" });
    h.entries.splice(1, 0, ...calls.map((call, i) => ({
      timestamp: h.entries[1]!.timestamp, turnId: "turn-1", seqStart: 2 + i, item: { type: "tool_call", ...call },
    })));
    const result = await h.coordinator.onTurnCompleted(h.agent, "turn-1", h.paseo as never);
    assert.equal(result.action, blocked ? "ignored" : "archived_no_reply");
    assert.equal(h.archivedWorkspaces.length, blocked ? 0 : 1);
  }
});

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
  const attachedLegacy = attachScheduleOutcomeTool(baseReq, tool);
  assert.equal(attachedLegacy.tools.length, 1);
  assert.equal(attachedLegacy.appendSystemPrompt?.length ?? 0, 0);

  const guidedReq = {
    ...baseReq,
    metadata: { [SCHEDULE_OUTCOME_GUIDANCE_KEY]: 1 },
    capabilities: { tools: true, appendSystemPrompt: true, disabledTools: [] },
  };
  const attachedGuided = attachScheduleOutcomeTool(guidedReq, tool);
  assert.equal(attachedGuided.tools.length, 1);
  assert.equal(attachedGuided.appendSystemPrompt?.length, 1);
  assert.match(attachedGuided.appendSystemPrompt?.[0] ?? "", /set_schedule_outcome/);
  assert.match(attachedGuided.appendSystemPrompt?.[0] ?? "", /paseo MCP server/);
  // Re-applying stays idempotent and never duplicates system prompt guidance.
  const reapplied = attachScheduleOutcomeTool(attachedGuided, tool);
  assert.equal(reapplied.tools.length, 1);
  assert.equal(reapplied.appendSystemPrompt?.length, 1);

  // Negative controls: non-scheduled, child, import, disabled tool, and unsupported prompt sessions receive no guidance.
  const nonSchedAttached = attachScheduleOutcomeTool({ ...guidedReq, labels: {} }, tool);
  assert.equal(nonSchedAttached.tools.length, 0);
  assert.equal(nonSchedAttached.appendSystemPrompt?.length ?? 0, 0);

  const childAttached = attachScheduleOutcomeTool(
    { ...guidedReq, labels: { ...guidedReq.labels, "paseo.parent-agent-id": "p" } },
    tool,
  );
  assert.equal(childAttached.tools.length, 0);
  assert.equal(childAttached.appendSystemPrompt?.length ?? 0, 0);

  // A04: quoted MCP guard labels must still block child agents, while quoted schedule-id must never grant access.
  const quotedChildKeyAttached = attachScheduleOutcomeTool(
    { ...guidedReq, labels: { ...guidedReq.labels, '"paseo.parent-agent-id"': "p" } },
    tool,
  );
  assert.equal(quotedChildKeyAttached.tools.length, 0);
  assert.equal(quotedChildKeyAttached.appendSystemPrompt?.length ?? 0, 0);

  const quotedChildPairAttached = attachScheduleOutcomeTool(
    { ...guidedReq, labels: { ...guidedReq.labels, '"paseo.parent-agent-id"': '"p"' } },
    tool,
  );
  assert.equal(quotedChildPairAttached.tools.length, 0);
  assert.equal(quotedChildPairAttached.appendSystemPrompt?.length ?? 0, 0);

  const quotedScheduleGrant = attachScheduleOutcomeTool(
    { ...guidedReq, labels: { '"paseo.schedule-id"': "sched-1" } },
    tool,
  );
  assert.equal(quotedScheduleGrant.tools.length, 0);
  assert.equal(quotedScheduleGrant.appendSystemPrompt?.length ?? 0, 0);

  const importedAttached = attachScheduleOutcomeTool({ ...guidedReq, reason: "import" as const }, tool);
  assert.equal(importedAttached.tools.length, 1);
  assert.equal(importedAttached.appendSystemPrompt?.length ?? 0, 0);

  const noPromptCapAttached = attachScheduleOutcomeTool(
    { ...guidedReq, capabilities: { tools: true, appendSystemPrompt: false, disabledTools: [] } },
    tool,
  );
  assert.equal(noPromptCapAttached.tools.length, 1);
  assert.equal(noPromptCapAttached.appendSystemPrompt?.length ?? 0, 0);

  const disabledAttached = attachScheduleOutcomeTool(
    { ...guidedReq, capabilities: { tools: true, appendSystemPrompt: true, disabledTools: ["set_schedule_outcome"] } },
    tool,
  );
  assert.equal(disabledAttached.tools.length, 0);
  assert.equal(disabledAttached.appendSystemPrompt?.length ?? 0, 0);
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

  // Positive (Finding 4): realistic daemon activity-summary fallback run.output still archives
  // when verified noop has no assistant text in the timeline, on both hook and reconcile.
  const activityFallbackHook = makeScheduledHarness({
    replyText: null,
    runOutput: "Used set_schedule_outcome",
    outcomeMeta: validMeta,
  });
  const activityRes = await activityFallbackHook.coordinator.onTurnCompleted(
    activityFallbackHook.agent,
    "turn-1",
    activityFallbackHook.paseo as never,
  );
  assert.equal(activityRes.action, "archived_no_reply");
  assert.deepEqual(activityFallbackHook.archivedWorkspaces, ["ws-sched-1"]);

  const activityFallbackReconcile = makeScheduledHarness({
    replyText: null,
    runOutput: "Used set_schedule_outcome",
    outcomeMeta: validMeta,
  });
  await activityFallbackReconcile.coordinator.reconcile(activityFallbackReconcile.paseo as never);
  assert.deepEqual(activityFallbackReconcile.archivedWorkspaces, ["ws-sched-1"]);

  // Hazard (Finding 1): needs_human or report + NO_REPLY must be ignored (never substantive),
  // so it can NEVER archive an older real report on either turn completion or reconcile.
  for (const outcomeKind of ["needs_human", "report"] as const) {
    const cls = classifyCompletedScheduleTurn({
      agent: {
        ...emptyNoop.agent,
        archivedAt: null,
        metadata: {
          [SCHEDULE_OUTCOME_METADATA_KEY]: { ...validMeta, outcome: outcomeKind },
        },
      },
      replyText: "NO_REPLY",
      runOutput: "NO_REPLY",
      turnId: "turn-1",
      archiveOnFinish: false,
    });
    assert.deepEqual(cls, { kind: "ignore", reason: "no_reply_not_noop" });
  }

  // Two-run regression (Finding 1): older real report stays unarchived when newer run records
  // needs_human + NO_REPLY (hook and reconcile).
  const olderAgent: ScheduleCleanupAgent & {
    status: string;
    activeTurn: { turnId: string } | null;
    updatedAt: string;
    lastUserMessageAt: string;
  } = {
    id: "agent-old-report",
    workspaceId: "ws-old-report",
    parentAgentId: null,
    background: false,
    archivedAt: null,
    status: "idle",
    activeTurn: null,
    updatedAt: "2027-01-01T00:00:10.000Z",
    lastUserMessageAt: "2027-01-01T00:00:00.000Z",
    labels: { "paseo.schedule-id": "sched-daily", "paseo.schedule-run": "run-old" },
    metadata: {},
  };
  const newerAgent: ScheduleCleanupAgent & {
    status: string;
    activeTurn: { turnId: string } | null;
    updatedAt: string;
    lastUserMessageAt: string;
  } = {
    id: "agent-new-needs-human",
    workspaceId: "ws-new-needs-human",
    parentAgentId: null,
    background: false,
    archivedAt: null,
    status: "idle",
    activeTurn: null,
    updatedAt: "2027-01-01T01:00:10.000Z",
    lastUserMessageAt: "2027-01-01T01:00:00.000Z",
    labels: { "paseo.schedule-id": "sched-daily", "paseo.schedule-run": "run-new" },
    metadata: {
      [SCHEDULE_OUTCOME_METADATA_KEY]: {
        outcome: "needs_human",
        reason: "Need approval",
        scheduleRunId: "run-new",
        turnId: "turn-new",
        recordedAt: "2027-01-01T01:00:05.000Z",
      },
    },
  };
  const twoRuns: ScheduleRun[] = [
    {
      id: "run-old",
      agentId: olderAgent.id,
      workspaceId: olderAgent.workspaceId,
      status: "succeeded",
      startedAt: Date.parse("2027-01-01T00:00:00.000Z"),
      output: "## Alert\nServer is on fire.",
      title: "Daily Check · 01-01 00:00",
    },
    {
      id: "run-new",
      agentId: newerAgent.id,
      workspaceId: newerAgent.workspaceId,
      status: "succeeded",
      startedAt: Date.parse("2027-01-01T01:00:00.000Z"),
      output: "NO_REPLY",
      title: "Daily Check · 01-01 01:00",
    },
  ];
  const twoRunArchived: string[] = [];
  const twoRunPaseo = {
    hosts: { list: async () => ({ self: { serverId: "srv-1" }, hosts: [] }) },
    workspaces: {
      list: async () => ({
        entries: [
          {
            id: "ws-old-report",
            title: "Daily Check · 01-01 00:00",
            background: false,
            archivedAt: null,
            archivingAt: null,
            status: "done",
            waitingOn: null,
            workspaceKind: "local",
            metadata: { "ask-inbox.scheduleTitle": "Daily Check · 01-01 00:00" },
          },
          {
            id: "ws-new-needs-human",
            title: "Daily Check · 01-01 01:00",
            background: false,
            archivedAt: null,
            archivingAt: null,
            status: "done",
            waitingOn: null,
            workspaceKind: "local",
            metadata: { "ask-inbox.scheduleTitle": "Daily Check · 01-01 01:00" },
          },
        ],
        pageInfo: { hasMore: false },
      }),
      archive: async (id: string) => {
        twoRunArchived.push(id);
        return { requestId: "req", workspaceId: id, archivedAt: "2027-01-01T02:00:00.000Z", error: null };
      },
      ref: (id: string) => ({
        refresh: async () => ({
          id,
          title: id === "ws-old-report" ? "Daily Check · 01-01 00:00" : "Daily Check · 01-01 01:00",
          background: false,
          archivedAt: null,
          archivingAt: null,
          status: "done",
          waitingOn: null,
          workspaceKind: "local",
          metadata: {
            "ask-inbox.scheduleTitle":
              id === "ws-old-report" ? "Daily Check · 01-01 00:00" : "Daily Check · 01-01 01:00",
          },
        }),
      }),
    },
    terminals: { list: async () => ({ entries: [], pageInfo: { hasMore: false } }) },
    schedules: { list: async () => [] },
    agents: {
      list: async () => ({ entries: [{ agent: olderAgent }, { agent: newerAgent }], pageInfo: { hasMore: false } }),
      ref: (id: string) => {
        const target = id === olderAgent.id ? olderAgent : newerAgent;
        const text = id === olderAgent.id ? "## Alert\nServer is on fire." : "NO_REPLY";
        const tid = id === olderAgent.id ? "turn-old" : "turn-new";
        return {
          id,
          refresh: async () => ({ agent: target }),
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
              agent: target,
              entries: [
                { seqStart: 1, turnId: tid, timestamp: target.lastUserMessageAt, item: { type: "user_message", text: "Run" } },
                { seqStart: 2, turnId: tid, timestamp: target.updatedAt, item: { type: "assistant_message", text } },
              ],
            }),
          },
        };
      },
    },
  };
  const twoRunCoordinator = new ScheduleCleanupCoordinator({
    settleDelayMs: 0,
    getHostServerId: async () => "srv-1",
    getRuns: async () => twoRuns,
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
  const hookRes = await twoRunCoordinator.onTurnCompleted(newerAgent, "turn-new", twoRunPaseo as never);
  assert.equal(hookRes.action, "ignored");
  assert.equal(hookRes.reason, "no_reply_not_noop");
  await twoRunCoordinator.reconcile(twoRunPaseo as never);
  assert.deepEqual(twoRunArchived, []);

  // Hazard (Finding 2): notifier returns awaiting-reply before structured noop so a late-arriving
  // question on the timeline is still enqueued instead of silently dropped.
  const notified: string[] = [];
  const notifier = new AskNotifier(async (notice) => {
    notified.push(notice.kind);
  });
  let timelineHasReply = false;
  const lateAgent = {
    id: "agent-late",
    workspaceId: "ws-late",
    title: "Daily Check",
    provider: "claude",
    cwd: "/tmp",
    labels: { "paseo.schedule-id": "sched-daily", "paseo.schedule-run": "run-1" },
    metadata: { [SCHEDULE_OUTCOME_METADATA_KEY]: validMeta },
  };
  const latePaseo = {
    agents: {
      list: async () => ({ entries: [{ agent: lateAgent }], pageInfo: { hasMore: false } }),
      ref: () => ({
        refresh: async () => ({ agent: lateAgent }),
        timeline: {
          refetch: async () => ({
            error: null,
            gap: false,
            staleCursor: false,
            agent: lateAgent,
            entries: timelineHasReply
              ? [
                  {
                    seqStart: 1,
                    turnId: "turn-1",
                    timestamp: "2027-01-01T00:00:30.000Z",
                    item: {
                      type: "assistant_message",
                      text: "1. 继续发布吗？\nA. 继续（推荐）\nB. 暂停\n\n❓ 待你回复",
                    },
                  },
                ]
              : [],
          }),
        },
      }),
    },
  };
  const firstAttempt = await notifier.onTurnCompleted(lateAgent as never, "turn-1", latePaseo as never);
  assert.equal(firstAttempt, "awaiting-reply");
  timelineHasReply = true;
  const secondAttempt = await notifier.onTurnCompleted(lateAgent as never, "turn-1", latePaseo as never);
  assert.equal(secondAttempt, undefined);
  assert.equal(notified.length, 1);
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
