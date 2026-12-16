import { describe, expect, test } from "bun:test";
import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import { createSmartRouterServer } from "../index.server";
import {
  AGY_SUBAGENT_WAIT_GUARD_METADATA_KEY,
  readAgySubagentWaitGuardStamp,
} from "../shared/route-metadata";
import {
  AGY_SUBAGENT_WAIT_GUARD_MARKER,
  AGY_SUBAGENT_WAIT_GUARD_PROMPT,
  evaluateAgySubagentWaitTimeline,
  selectPromotableAgentNotification,
  type TimelineEntryLike,
} from "../shared/agy-subagent-wait-guard";
import { DEFAULT_SMART_ROUTER_CONFIG, parseSmartRouterConfig } from "../shared/settings";
import { AntigravitySubagentWaitGuardCoordinator } from "./agy-subagent-wait-guard";

type Paseo = PluginHandlerContext["paseo"];

interface QueueItem {
  id: string;
  seq: number;
  enqueuedAt: string;
  text: string;
  sender:
    | { kind: "user" }
    | { kind: "agent_message"; agentId: string; title?: string }
    | {
        kind: "agent_notification";
        agentId: string;
        serverId?: string;
        title?: string;
        event: "finished" | "errored" | "permission-required" | "closed";
      };
  held: boolean;
  state: "queued" | "dispatching";
  providerSwitch?: { provider: string; model?: string };
}

interface QueueState {
  held: boolean;
  items: QueueItem[];
}

function makeCreateAgentRow(
  turnId: string | undefined,
  childId: string,
  notifyOnFinish: boolean | undefined = true,
  timestamp = "2026-12-16T10:00:01.000Z",
): TimelineEntryLike {
  return {
    turnId,
    timestamp,
    item: {
      type: "tool_call",
      id: `call-create-${childId}`,
      name: "paseo.create_agent",
      status: "completed",
      detail: {
        type: "unknown",
        input: {
          title: "Child task",
          provider: "claude/claude-opus-5-5",
          initialPrompt: "check",
          ...(notifyOnFinish === undefined ? {} : { notifyOnFinish }),
        },
        output: JSON.stringify({ agentId: childId, status: "running" }),
      },
    },
  };
}

function makeSendPromptRow(
  turnId: string | undefined,
  childId: string,
  notifyOnFinish: boolean | undefined = true,
  timestamp = "2026-12-16T10:00:01.000Z",
): TimelineEntryLike {
  return {
    turnId,
    timestamp,
    item: {
      type: "tool_call",
      id: `call-send-${childId}`,
      name: "paseo.send_agent_prompt",
      status: "completed",
      detail: {
        type: "unknown",
        input: {
          agentId: childId,
          prompt: "continue",
          ...(notifyOnFinish === undefined ? {} : { notifyOnFinish }),
        },
        output: JSON.stringify({ status: "sent" }),
      },
    },
  };
}

function makeScheduleRow(
  turnId: string | undefined,
  opts: {
    id?: string;
    status?: string;
    DurationSeconds?: number;
    TimerCondition?: string;
    CronExpression?: string;
    IsDaemon?: boolean;
    timestamp?: string;
  } = {},
): TimelineEntryLike {
  const input: Record<string, unknown> = {
    Prompt: "check child",
  };
  if (opts.DurationSeconds !== undefined) input.DurationSeconds = opts.DurationSeconds;
  if (opts.TimerCondition !== undefined) input.TimerCondition = opts.TimerCondition;
  if (opts.CronExpression !== undefined) input.CronExpression = opts.CronExpression;
  if (opts.IsDaemon !== undefined) input.IsDaemon = opts.IsDaemon;
  return {
    turnId,
    timestamp: opts.timestamp ?? "2026-12-16T10:00:02.000Z",
    item: {
      type: "tool_call",
      id: opts.id ?? "call-schedule-1",
      name: "schedule",
      status: opts.status ?? "running",
      detail: {
        type: "unknown",
        input,
        output: null,
      },
    },
  };
}

function makeUserRow(turnId: string, timestamp = "2026-12-16T10:00:00.000Z"): TimelineEntryLike {
  return {
    turnId,
    timestamp,
    item: {
      type: "user_message",
      id: `msg-${turnId}`,
      text: "run task",
    },
  };
}

function makeShellRow(
  turnId: string,
  opts: {
    id?: string;
    status?: string;
    exitCode?: number | null;
    output?: string | null;
    timestamp?: string;
  } = {},
): TimelineEntryLike {
  return {
    turnId,
    timestamp: opts.timestamp ?? "2026-12-16T09:59:00.000Z",
    item: {
      type: "tool_call",
      id: opts.id ?? "call-shell-1",
      name: "run_command",
      status: opts.status ?? "completed",
      detail: {
        type: "shell",
        command: "echo ok",
        ...(opts.output !== undefined ? { output: opts.output } : { output: "ok\n" }),
        ...(opts.exitCode !== undefined ? { exitCode: opts.exitCode } : { exitCode: 0 }),
      },
    },
  };
}

function makeNotif(
  id: string,
  seq: number,
  childAgentId: string,
  overrides: Partial<QueueItem> = {},
): QueueItem {
  return {
    id,
    seq,
    enqueuedAt: "2026-12-16T10:00:05.000Z",
    text: `Agent ${childAgentId} finished.`,
    sender: {
      kind: "agent_notification",
      agentId: childAgentId,
      event: "finished",
    },
    held: false,
    state: "queued",
    ...overrides,
  };
}

describe("selectPromotableAgentNotification (H3 + M4 prefix safety)", () => {
  test("picks the LAST contiguous queued agent_notification so all ready notifications flush together (M4)", () => {
    const res = selectPromotableAgentNotification({
      held: false,
      items: [
        makeNotif("n1", 1, "child-1"),
        makeNotif("n2", 2, "child-2"),
        {
          id: "u3",
          seq: 3,
          enqueuedAt: "2026-12-16T10:00:06.000Z",
          text: "later user msg",
          sender: { kind: "user" },
          held: false,
          state: "queued",
        },
      ],
    });
    expect(res.kind).toBe("promote");
    if (res.kind === "promote") {
      expect(res.target.id).toBe("n2");
      expect(res.childAgentIds).toEqual(["child-1", "child-2"]);
    }
  });

  test("refuses promotion when queue meta.held is true (user Stop)", () => {
    const res = selectPromotableAgentNotification({
      held: true,
      items: [makeNotif("n1", 1, "child-1")],
    });
    expect(res.kind).toBe("none");
  });

  test("refuses promotion when an earlier prefix item has item.held === true even if meta.held became false (H3)", () => {
    const res = selectPromotableAgentNotification({
      held: false,
      items: [
        makeNotif("n1", 1, "child-1", { held: true }),
        makeNotif("n2", 2, "child-2", { held: false }),
      ],
    });
    expect(res.kind).toBe("none");
  });

  test("refuses promotion when a human user message is queued ahead of the notification", () => {
    const res = selectPromotableAgentNotification({
      held: false,
      items: [
        {
          id: "u1",
          seq: 1,
          enqueuedAt: "2026-12-16T10:00:04.000Z",
          text: "queued user msg",
          sender: { kind: "user" },
          held: false,
          state: "queued",
        },
        makeNotif("n2", 2, "child-1"),
      ],
    });
    expect(res.kind).toBe("none");
  });

  test("refuses promotion when a providerSwitch or dispatching item is in the prefix", () => {
    const withSwitch = selectPromotableAgentNotification({
      held: false,
      items: [
        makeNotif("n1", 1, "child-1", { providerSwitch: { provider: "claude" } }),
        makeNotif("n2", 2, "child-2"),
      ],
    });
    expect(withSwitch.kind).toBe("none");

    const withDispatching = selectPromotableAgentNotification({
      held: false,
      items: [makeNotif("n1", 1, "child-1", { state: "dispatching" })],
    });
    expect(withDispatching.kind).toBe("none");
  });

  test("refuses promotion when a non-notification agent_message is queued ahead of the notification", () => {
    const res = selectPromotableAgentNotification({
      held: false,
      items: [
        {
          id: "m1",
          seq: 1,
          enqueuedAt: "2026-12-16T10:00:04.000Z",
          text: "peer agent prompt",
          sender: { kind: "agent_message", agentId: "peer-1", title: "Peer" },
          held: false,
          state: "queued",
        },
        makeNotif("n2", 2, "child-1"),
      ],
    });
    expect(res.kind).toBe("none");
  });
});

describe("evaluateAgySubagentWaitTimeline (C2 + H4 + M5 + M6)", () => {
  const NOW = Date.parse("2026-12-16T10:00:06.000Z");

  test("approves when parked solely on one-shot schedule(TimerCondition=any) after same-turn create_agent", () => {
    const res = evaluateAgySubagentWaitTimeline({
      entries: [
        makeUserRow("turn-1"),
        makeCreateAgentRow("turn-1", "child-1", true),
        makeScheduleRow("turn-1", { DurationSeconds: 600, TimerCondition: "any" }),
      ],
      hasOlder: false,
      activeTurnId: "turn-1",
      notificationChildIds: ["child-1"],
      nowMs: NOW,
    });
    expect(res.eligible).toBe(true);
  });

  test("rejects standalone schedule with empty or task-bound TimerCondition (C2)", () => {
    const noCond = evaluateAgySubagentWaitTimeline({
      entries: [
        makeUserRow("turn-1"),
        makeCreateAgentRow("turn-1", "child-1", true),
        makeScheduleRow("turn-1", { DurationSeconds: 600 }),
      ],
      hasOlder: false,
      activeTurnId: "turn-1",
      notificationChildIds: ["child-1"],
      nowMs: NOW,
    });
    expect(noCond.eligible).toBe(false);

    const taskBound = evaluateAgySubagentWaitTimeline({
      entries: [
        makeUserRow("turn-1"),
        makeCreateAgentRow("turn-1", "child-1", true),
        makeScheduleRow("turn-1", { DurationSeconds: 600, TimerCondition: "conv/task-3" }),
      ],
      hasOlder: false,
      activeTurnId: "turn-1",
      notificationChildIds: ["child-1"],
      nowMs: NOW,
    });
    expect(taskBound.eligible).toBe(false);
  });

  test("rejects when one of multiple open schedules is NOT TimerCondition=any", () => {
    const res = evaluateAgySubagentWaitTimeline({
      entries: [
        makeUserRow("turn-1"),
        makeCreateAgentRow("turn-1", "child-1", true),
        makeScheduleRow("turn-1", { id: "s1", DurationSeconds: 600, TimerCondition: "any" }),
        makeScheduleRow("turn-1", { id: "s2", DurationSeconds: 1200, TimerCondition: "never" }),
      ],
      hasOlder: false,
      activeTurnId: "turn-1",
      notificationChildIds: ["child-1"],
      nowMs: NOW,
    });
    expect(res.eligible).toBe(false);
  });

  test("rejects when notification child was NOT created/prompted in the current turn (C2 standalone reminder guard)", () => {
    const res = evaluateAgySubagentWaitTimeline({
      entries: [
        makeUserRow("turn-1", "2026-12-16T09:50:00.000Z"),
        makeCreateAgentRow("turn-1", "old-child", true, "2026-12-16T09:50:01.000Z"),
        makeUserRow("turn-2", "2026-12-16T10:00:00.000Z"),
        makeScheduleRow("turn-2", { DurationSeconds: 1200, TimerCondition: "any" }),
      ],
      hasOlder: false,
      activeTurnId: "turn-2",
      notificationChildIds: ["old-child"],
      nowMs: NOW,
    });
    expect(res.eligible).toBe(false);
  });

  test("matches same-turn send_agent_prompt as well as create_agent, and handles missing turnId on AGY tool rows (M5)", () => {
    const res = evaluateAgySubagentWaitTimeline({
      entries: [
        makeUserRow("turn-2"),
        makeSendPromptRow(undefined, "child-2", true),
        makeScheduleRow(undefined, { DurationSeconds: 300, TimerCondition: "any" }),
      ],
      hasOlder: false,
      activeTurnId: "turn-2",
      notificationChildIds: ["child-2"],
      nowMs: NOW,
    });
    expect(res.eligible).toBe(true);
  });

  test("rejects recurring cron schedule or IsDaemon schedule", () => {
    const cron = evaluateAgySubagentWaitTimeline({
      entries: [
        makeUserRow("turn-1"),
        makeCreateAgentRow("turn-1", "child-1", true),
        makeScheduleRow("turn-1", { CronExpression: "*/5 * * * *", TimerCondition: "any" }),
      ],
      hasOlder: false,
      activeTurnId: "turn-1",
      notificationChildIds: ["child-1"],
      nowMs: NOW,
    });
    expect(cron.eligible).toBe(false);

    const daemon = evaluateAgySubagentWaitTimeline({
      entries: [
        makeUserRow("turn-1"),
        makeCreateAgentRow("turn-1", "child-1", true),
        makeScheduleRow("turn-1", { DurationSeconds: 600, TimerCondition: "any", IsDaemon: true }),
      ],
      hasOlder: false,
      activeTurnId: "turn-1",
      notificationChildIds: ["child-1"],
      nowMs: NOW,
    });
    expect(daemon.eligible).toBe(false);
  });

  test("rejects when a prior turn started an un-exited/daemon run_command (H4)", () => {
    const priorDaemon = evaluateAgySubagentWaitTimeline({
      entries: [
        makeUserRow("turn-1", "2026-12-16T09:58:00.000Z"),
        // Turn-1 IsDaemon run_command: completed by ACP end_turn with NO numeric exitCode
        makeShellRow("turn-1", { status: "completed", exitCode: null, output: null }),
        makeUserRow("turn-2", "2026-12-16T10:00:00.000Z"),
        makeCreateAgentRow("turn-2", "child-1", true),
        makeScheduleRow("turn-2", { DurationSeconds: 600, TimerCondition: "any" }),
      ],
      hasOlder: false,
      activeTurnId: "turn-2",
      notificationChildIds: ["child-1"],
      nowMs: NOW,
    });
    expect(priorDaemon.eligible).toBe(false);

    // Normal prior foreground run_command WITH integer exitCode does NOT block, even if stdout contains "task id:" mid-text!
    const priorNormal = evaluateAgySubagentWaitTimeline({
      entries: [
        makeUserRow("turn-1", "2026-12-16T09:58:00.000Z"),
        makeShellRow("turn-1", {
          status: "completed",
          exitCode: 0,
          output: "grep result: line 42 mentions task id: foo\n",
        }),
        makeUserRow("turn-2", "2026-12-16T10:00:00.000Z"),
        makeCreateAgentRow("turn-2", "child-1", true),
        makeScheduleRow("turn-2", { DurationSeconds: 600, TimerCondition: "any" }),
      ],
      hasOlder: false,
      activeTurnId: "turn-2",
      notificationChildIds: ["child-1"],
      nowMs: NOW,
    });
    expect(priorNormal.eligible).toBe(true);
  });

  test("rejects when a foreground tool or background run_command or invoke_subagent is active in the turn", () => {
    const openRunCmd = evaluateAgySubagentWaitTimeline({
      entries: [
        makeUserRow("turn-1"),
        makeCreateAgentRow("turn-1", "child-1", true),
        makeShellRow("turn-1", { status: "running", exitCode: null, output: null }),
        makeScheduleRow("turn-1", { DurationSeconds: 600, TimerCondition: "any" }),
      ],
      hasOlder: false,
      activeTurnId: "turn-1",
      notificationChildIds: ["child-1"],
      nowMs: NOW,
    });
    expect(openRunCmd.eligible).toBe(false);

    const invokeSub = evaluateAgySubagentWaitTimeline({
      entries: [
        makeUserRow("turn-1"),
        makeCreateAgentRow("turn-1", "child-1", true),
        {
          turnId: "turn-1",
          timestamp: "2026-12-16T10:00:01.500Z",
          item: { type: "tool_call", id: "sub-1", name: "invoke_subagent", status: "completed" },
        },
        makeScheduleRow("turn-1", { DurationSeconds: 600, TimerCondition: "any" }),
      ],
      hasOlder: false,
      activeTurnId: "turn-1",
      notificationChildIds: ["child-1"],
      nowMs: NOW,
    });
    expect(invokeSub.eligible).toBe(false);

    const runWorkflow = evaluateAgySubagentWaitTimeline({
      entries: [
        makeUserRow("turn-1"),
        makeCreateAgentRow("turn-1", "child-1", true),
        {
          turnId: "turn-1",
          timestamp: "2026-12-16T10:00:01.500Z",
          item: { type: "tool_call", id: "wf-1", name: "run_workflow", status: "completed" },
        },
        makeScheduleRow("turn-1", { DurationSeconds: 600, TimerCondition: "any" }),
      ],
      hasOlder: false,
      activeTurnId: "turn-1",
      notificationChildIds: ["child-1"],
      nowMs: NOW,
    });
    expect(runWorkflow.eligible).toBe(false);
  });

  test("fails closed when history is truncated (hasOlder === true) or schedule is about to expire (M6)", () => {
    const truncated = evaluateAgySubagentWaitTimeline({
      entries: [
        makeUserRow("turn-1"),
        makeCreateAgentRow("turn-1", "child-1", true),
        makeScheduleRow("turn-1", { DurationSeconds: 600, TimerCondition: "any" }),
      ],
      hasOlder: true,
      activeTurnId: "turn-1",
      notificationChildIds: ["child-1"],
      nowMs: NOW,
    });
    expect(truncated.eligible).toBe(false);

    const nearExpiry = evaluateAgySubagentWaitTimeline({
      entries: [
        makeUserRow("turn-1"),
        makeCreateAgentRow("turn-1", "child-1", true),
        makeScheduleRow("turn-1", {
          DurationSeconds: 5,
          TimerCondition: "any",
          timestamp: "2026-12-16T10:00:02.000Z",
        }),
      ],
      hasOlder: false,
      activeTurnId: "turn-1",
      notificationChildIds: ["child-1"],
      nowMs: Date.parse("2026-12-16T10:00:06.000Z"),
    });
    expect(nearExpiry.eligible).toBe(false);
  });

  test("Finding 3: fails closed session-wide for completed/earlier-turn cron or IsDaemon schedule, running prior-turn schedule, and prior-turn invoke_subagent/run_workflow, while allowing completed prior one-shot schedule", () => {
    const sameTurnCompletedCron = evaluateAgySubagentWaitTimeline({
      entries: [
        makeUserRow("turn-1"),
        makeScheduleRow("turn-1", { CronExpression: "*/5 * * * *", status: "completed" }),
        makeCreateAgentRow("turn-1", "child-1", true),
        makeScheduleRow("turn-1", { DurationSeconds: 600, TimerCondition: "any" }),
      ],
      hasOlder: false,
      activeTurnId: "turn-1",
      notificationChildIds: ["child-1"],
      nowMs: NOW,
    });
    expect(sameTurnCompletedCron.eligible).toBe(false);

    const priorTurnRunningCron = evaluateAgySubagentWaitTimeline({
      entries: [
        makeUserRow("turn-1", "2026-12-16T09:50:00.000Z"),
        makeScheduleRow("turn-1", { CronExpression: "*/5 * * * *", status: "running" }),
        makeUserRow("turn-2", "2026-12-16T10:00:00.000Z"),
        makeCreateAgentRow("turn-2", "child-1", true),
        makeScheduleRow("turn-2", { DurationSeconds: 600, TimerCondition: "any" }),
      ],
      hasOlder: false,
      activeTurnId: "turn-2",
      notificationChildIds: ["child-1"],
      nowMs: NOW,
    });
    expect(priorTurnRunningCron.eligible).toBe(false);

    const priorTurnCompletedDaemonSchedule = evaluateAgySubagentWaitTimeline({
      entries: [
        makeUserRow("turn-1", "2026-12-16T09:50:00.000Z"),
        makeScheduleRow("turn-1", { DurationSeconds: 600, IsDaemon: true, status: "completed" }),
        makeUserRow("turn-2", "2026-12-16T10:00:00.000Z"),
        makeCreateAgentRow("turn-2", "child-1", true),
        makeScheduleRow("turn-2", { DurationSeconds: 600, TimerCondition: "any" }),
      ],
      hasOlder: false,
      activeTurnId: "turn-2",
      notificationChildIds: ["child-1"],
      nowMs: NOW,
    });
    expect(priorTurnCompletedDaemonSchedule.eligible).toBe(false);

    const priorTurnRunningStandaloneSchedule = evaluateAgySubagentWaitTimeline({
      entries: [
        makeUserRow("turn-1", "2026-12-16T09:50:00.000Z"),
        makeScheduleRow("turn-1", { DurationSeconds: 1800, TimerCondition: "any", status: "running" }),
        makeUserRow("turn-2", "2026-12-16T10:00:00.000Z"),
        makeCreateAgentRow("turn-2", "child-1", true),
        makeScheduleRow("turn-2", { DurationSeconds: 600, TimerCondition: "any" }),
      ],
      hasOlder: false,
      activeTurnId: "turn-2",
      notificationChildIds: ["child-1"],
      nowMs: NOW,
    });
    expect(priorTurnRunningStandaloneSchedule.eligible).toBe(false);

    const priorTurnInvokeSubagent = evaluateAgySubagentWaitTimeline({
      entries: [
        makeUserRow("turn-1", "2026-12-16T09:50:00.000Z"),
        {
          turnId: "turn-1",
          timestamp: "2026-12-16T09:50:01.000Z",
          item: { type: "tool_call", id: "sub-old", name: "invoke_subagent", status: "completed" },
        },
        makeUserRow("turn-2", "2026-12-16T10:00:00.000Z"),
        makeCreateAgentRow("turn-2", "child-1", true),
        makeScheduleRow("turn-2", { DurationSeconds: 600, TimerCondition: "any" }),
      ],
      hasOlder: false,
      activeTurnId: "turn-2",
      notificationChildIds: ["child-1"],
      nowMs: NOW,
    });
    expect(priorTurnInvokeSubagent.eligible).toBe(false);

    // Completed one-shot schedule in an earlier turn is already finished and must NOT block later turns
    const priorCompletedOneShot = evaluateAgySubagentWaitTimeline({
      entries: [
        makeUserRow("turn-1", "2026-12-16T09:50:00.000Z"),
        makeScheduleRow("turn-1", { DurationSeconds: 60, TimerCondition: "any", status: "completed" }),
        makeUserRow("turn-2", "2026-12-16T10:00:00.000Z"),
        makeCreateAgentRow("turn-2", "child-1", true),
        makeScheduleRow("turn-2", { DurationSeconds: 600, TimerCondition: "any" }),
      ],
      hasOlder: false,
      activeTurnId: "turn-2",
      notificationChildIds: ["child-1"],
      nowMs: NOW,
    });
    expect(priorCompletedOneShot.eligible).toBe(true);
  });
});

describe("AntigravitySubagentWaitGuardCoordinator (H1 + H2 + H3 + H6 + M6)", () => {
  function createMockAgentEnv(opts: {
    provider?: string;
    turnId?: string;
    entries: TimelineEntryLike[];
    initialQueue: QueueState;
    promoteImpl?: (
      messageId: string,
      behavior: string,
    ) => Promise<{ promoted: boolean; dispatchedIds?: string[]; reason?: string }>;
    backgroundWorkList?: () => Promise<unknown[]>;
    backgroundWorkSummary?: { count?: number; total?: number } | null;
  }) {
    let agentState: Record<string, unknown> = {
      id: "parent-1",
      provider: opts.provider ?? "better-paseo-antigravity",
      status: "running",
      activeTurn: { turnId: opts.turnId ?? "turn-1" },
      pendingPermissions: [],
      background: false,
      archivedAt: null,
      metadata: {},
      ...(opts.backgroundWorkSummary !== undefined ? { backgroundWork: opts.backgroundWorkSummary } : {}),
    };
    let queueState: QueueState = opts.initialQueue;
    let queueListener: ((s: QueueState) => void) | null = null;
    let timelineListener: ((payload: { event?: Record<string, unknown> }) => void) | null = null;
    const promotedCalls: Array<{ messageId: string; behavior: string }> = [];
    let unsubscribedQueue = false;
    let unsubscribedTimeline = false;

    const handle = {
      id: "parent-1",
      refresh: async () => ({ agent: agentState }),
      timeline: {
        refetch: async () => ({
          entries: opts.entries,
          hasOlder: false,
          startCursor: null,
          error: null,
        }),
        subscribe: (fn: (payload: { event?: Record<string, unknown> }) => void) => {
          timelineListener = fn;
          return () => {
            unsubscribedTimeline = true;
            timelineListener = null;
          };
        },
      },
      queue: {
        list: async () => queueState,
        subscribe: (fn: (s: QueueState) => void) => {
          queueListener = fn;
          queueMicrotask(() => fn(queueState));
          return () => {
            unsubscribedQueue = true;
            queueListener = null;
          };
        },
        promote: async (messageId: string, behavior: string) => {
          promotedCalls.push({ messageId, behavior });
          if (opts.promoteImpl) return opts.promoteImpl(messageId, behavior);
          return { promoted: true, dispatchedIds: [messageId] };
        },
      },
      backgroundWork: {
        list: opts.backgroundWorkList ?? (async () => []),
      },
    };

    const paseo = {
      agents: {
        ref: () => handle,
        list: async () => ({
          entries: [{ agent: agentState, project: null }],
          pageInfo: { hasMore: false, nextCursor: null },
        }),
      },
    } as unknown as Paseo;

    return {
      paseo,
      promotedCalls,
      setAgentState: (next: Partial<typeof agentState>) => {
        agentState = { ...agentState, ...next };
      },
      emitQueue: (next: QueueState) => {
        queueState = next;
        queueListener?.(next);
      },
      emitTimelineEvent: (event: Record<string, unknown>) => {
        timelineListener?.({ event });
      },
      isUnsubscribed: () => unsubscribedQueue && unsubscribedTimeline,
    };
  }

  test("promotes stranded agent_notification using 'steer' (H1) after quiet settle window", async () => {
    let nowMs = Date.parse("2026-12-16T10:00:06.000Z");
    const env = createMockAgentEnv({
      entries: [
        makeUserRow("turn-1"),
        makeCreateAgentRow("turn-1", "child-1", true),
        makeScheduleRow("turn-1", { DurationSeconds: 600, TimerCondition: "any" }),
      ],
      initialQueue: { held: false, items: [makeNotif("n1", 1, "child-1")] },
    });

    const guard = new AntigravitySubagentWaitGuardCoordinator({
      isEnabled: () => true,
      now: () => nowMs,
      initialCheckDelayMs: 15,
      quietSettleMs: 30,
      recheckIntervalMs: 25,
    });

    guard.onTurnBefore(
      { id: "parent-1", provider: "better-paseo-antigravity", background: false, metadata: {} },
      "turn-1",
      env.paseo,
    );

    await new Promise((r) => setTimeout(r, 35));
    nowMs += 40;
    await new Promise((r) => setTimeout(r, 80));

    expect(env.promotedCalls).toEqual([{ messageId: "n1", behavior: "steer" }]);
    guard.dispose();
  });

  test("does NOT promote if user Stop sets held=true before promote fires (H3) or if guard turns OFF mid-turn", async () => {
    let enabled = true;
    let nowMs = Date.parse("2026-12-16T10:00:06.000Z");
    const env = createMockAgentEnv({
      entries: [
        makeUserRow("turn-1"),
        makeCreateAgentRow("turn-1", "child-1", true),
        makeScheduleRow("turn-1", { DurationSeconds: 600, TimerCondition: "any" }),
      ],
      initialQueue: { held: false, items: [makeNotif("n1", 1, "child-1")] },
    });

    const guard = new AntigravitySubagentWaitGuardCoordinator({
      isEnabled: () => enabled,
      now: () => nowMs,
      initialCheckDelayMs: 30,
      quietSettleMs: 40,
      recheckIntervalMs: 30,
    });

    guard.onTurnBefore(
      { id: "parent-1", provider: "better-paseo-antigravity", background: false, metadata: {} },
      "turn-1",
      env.paseo,
    );

    await new Promise((r) => setTimeout(r, 15));
    // User turns toggle OFF mid-turn
    enabled = false;
    guard.onConfigChange();
    nowMs += 100;
    await new Promise((r) => setTimeout(r, 100));

    expect(env.promotedCalls).toEqual([]);
    expect(env.isUnsubscribed()).toBe(true);
    guard.dispose();
  });

  test("retries once when promote returns promoted:true with empty dispatchedIds while same turn is still running (H2)", async () => {
    let nowMs = Date.parse("2026-12-16T10:00:06.000Z");
    let attempts = 0;
    const env = createMockAgentEnv({
      entries: [
        makeUserRow("turn-1"),
        makeCreateAgentRow("turn-1", "child-1", true),
        makeScheduleRow("turn-1", { DurationSeconds: 600, TimerCondition: "any" }),
      ],
      initialQueue: { held: false, items: [makeNotif("n1", 1, "child-1")] },
      promoteImpl: async (messageId) => {
        attempts += 1;
        if (attempts === 1) return { promoted: true, dispatchedIds: [] };
        return { promoted: true, dispatchedIds: [messageId] };
      },
    });

    const guard = new AntigravitySubagentWaitGuardCoordinator({
      isEnabled: () => true,
      now: () => nowMs,
      initialCheckDelayMs: 10,
      quietSettleMs: 20,
      recheckIntervalMs: 25,
    });

    guard.onTurnBefore(
      { id: "parent-1", provider: "better-paseo-antigravity", background: false, metadata: {} },
      "turn-1",
      env.paseo,
    );

    for (let i = 0; i < 6; i++) {
      nowMs += 30;
      await new Promise((r) => setTimeout(r, 30));
    }

    expect(env.promotedCalls.length).toBe(2);
    expect(env.promotedCalls[0]).toEqual({ messageId: "n1", behavior: "steer" });
    expect(env.promotedCalls[1]).toEqual({ messageId: "n1", behavior: "steer" });
    guard.dispose();
  });

  test("does NOT retry blindly when promote times out or when the turn already ended (H2)", async () => {
    let nowMs = Date.parse("2026-12-16T10:00:06.000Z");
    const timeoutEnv = createMockAgentEnv({
      entries: [
        makeUserRow("turn-1"),
        makeCreateAgentRow("turn-1", "child-1", true),
        makeScheduleRow("turn-1", { DurationSeconds: 600, TimerCondition: "any" }),
      ],
      initialQueue: { held: false, items: [makeNotif("n1", 1, "child-1")] },
      promoteImpl: async () => {
        throw new Error("Request timed out after 20000ms");
      },
    });

    const guard1 = new AntigravitySubagentWaitGuardCoordinator({
      isEnabled: () => true,
      now: () => nowMs,
      initialCheckDelayMs: 10,
      quietSettleMs: 20,
      recheckIntervalMs: 25,
    });
    guard1.onTurnBefore(
      { id: "parent-1", provider: "better-paseo-antigravity", background: false, metadata: {} },
      "turn-1",
      timeoutEnv.paseo,
    );
    for (let i = 0; i < 6; i++) {
      nowMs += 30;
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(timeoutEnv.promotedCalls.length).toBe(1);
    guard1.dispose();

    const endedEnv = createMockAgentEnv({
      entries: [
        makeUserRow("turn-1"),
        makeCreateAgentRow("turn-1", "child-1", true),
        makeScheduleRow("turn-1", { DurationSeconds: 600, TimerCondition: "any" }),
      ],
      initialQueue: { held: false, items: [makeNotif("n1", 1, "child-1")] },
      promoteImpl: async () => {
        endedEnv.setAgentState({ status: "idle", activeTurn: null });
        return { promoted: true, dispatchedIds: [] };
      },
    });
    const guard2 = new AntigravitySubagentWaitGuardCoordinator({
      isEnabled: () => true,
      now: () => nowMs,
      initialCheckDelayMs: 10,
      quietSettleMs: 20,
      recheckIntervalMs: 25,
    });
    guard2.onTurnBefore(
      { id: "parent-1", provider: "better-paseo-antigravity", background: false, metadata: {} },
      "turn-1",
      endedEnv.paseo,
    );
    for (let i = 0; i < 6; i++) {
      nowMs += 30;
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(endedEnv.promotedCalls.length).toBe(1);
    guard2.dispose();
  });

  test("recovers already-running Antigravity turn on startup/plugin restart and handles active backgroundWork vs unsupported errors", async () => {
    let nowMs = Date.parse("2026-12-16T10:00:06.000Z");
    const blockedEnv = createMockAgentEnv({
      entries: [
        makeUserRow("turn-1"),
        makeCreateAgentRow("turn-1", "child-1", true),
        makeScheduleRow("turn-1", { DurationSeconds: 600, TimerCondition: "any" }),
      ],
      initialQueue: { held: false, items: [makeNotif("n1", 1, "child-1")] },
      backgroundWorkSummary: { count: 1 },
      backgroundWorkList: async () => [{ id: "bg-1" }],
    });
    const guardBlocked = new AntigravitySubagentWaitGuardCoordinator({
      isEnabled: () => true,
      now: () => nowMs,
      initialCheckDelayMs: 10,
      quietSettleMs: 20,
      recheckIntervalMs: 25,
    });
    await guardBlocked.recoverRunningAgents(blockedEnv.paseo);
    for (let i = 0; i < 4; i++) {
      nowMs += 30;
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(blockedEnv.promotedCalls).toEqual([]);
    guardBlocked.dispose();

    const unsupportedBgEnv = createMockAgentEnv({
      entries: [
        makeUserRow("turn-1"),
        makeCreateAgentRow("turn-1", "child-1", true),
        makeScheduleRow("turn-1", { DurationSeconds: 600, TimerCondition: "any" }),
      ],
      initialQueue: { held: false, items: [makeNotif("n1", 1, "child-1")] },
      backgroundWorkSummary: { count: 0 },
      backgroundWorkList: async () => {
        throw new Error("Background work inventory is unavailable");
      },
    });
    const guardRecover = new AntigravitySubagentWaitGuardCoordinator({
      isEnabled: () => true,
      now: () => nowMs,
      initialCheckDelayMs: 10,
      quietSettleMs: 20,
      recheckIntervalMs: 25,
    });
    await guardRecover.recoverRunningAgents(unsupportedBgEnv.paseo);
    for (let i = 0; i < 4; i++) {
      nowMs += 30;
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(unsupportedBgEnv.promotedCalls).toEqual([{ messageId: "n1", behavior: "steer" }]);
    guardRecover.dispose();
  });

  test("defers promotion while timeline stream events indicate active generation (M6)", async () => {
    let nowMs = Date.parse("2026-12-16T10:00:06.000Z");
    const env = createMockAgentEnv({
      entries: [
        makeUserRow("turn-1"),
        makeCreateAgentRow("turn-1", "child-1", true),
        makeScheduleRow("turn-1", { DurationSeconds: 600, TimerCondition: "any" }),
      ],
      initialQueue: { held: false, items: [makeNotif("n1", 1, "child-1")] },
    });
    const guard = new AntigravitySubagentWaitGuardCoordinator({
      isEnabled: () => true,
      now: () => nowMs,
      initialCheckDelayMs: 15,
      quietSettleMs: 50,
      recheckIntervalMs: 25,
    });
    guard.onTurnBefore(
      { id: "parent-1", provider: "better-paseo-antigravity", background: false, metadata: {} },
      "turn-1",
      env.paseo,
    );
    // Keep emitting stream updates before quietSettleMs elapses
    for (let i = 0; i < 3; i++) {
      nowMs += 20;
      env.emitTimelineEvent({ type: "timeline" });
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(env.promotedCalls).toEqual([]);
    // Now stay quiet past quietSettleMs
    nowMs += 80;
    await new Promise((r) => setTimeout(r, 60));
    nowMs += 80;
    await new Promise((r) => setTimeout(r, 60));
    expect(env.promotedCalls).toEqual([{ messageId: "n1", behavior: "steer" }]);
    guard.dispose();
  });

  test("Finding 1: walks real multi-page { entries, startCursor: { epoch, seq }, hasOlder } history on >1,200-row sessions, caches prior history scan, and promotes cleanly", async () => {
    let nowMs = Date.parse("2026-12-16T10:00:06.000Z");
    const allEntries: TimelineEntryLike[] = [];
    // Build 1,250 clean historical rows across 250 prior turns before active turn-251
    for (let t = 1; t <= 250; t += 1) {
      const turnId = `turn-${t}`;
      allEntries.push(
        makeUserRow(turnId, "2026-12-16T09:00:00.000Z"),
        makeShellRow(turnId, { status: "completed", exitCode: 0, output: "ok\n" }),
        { turnId, timestamp: "2026-12-16T09:00:01.000Z", item: { type: "assistant_message", text: "done" } },
        makeShellRow(turnId, { status: "completed", exitCode: 0, output: "ok2\n" }),
        { turnId, timestamp: "2026-12-16T09:00:02.000Z", item: { type: "reasoning", text: "" } },
      );
    }
    const activeTurnId = "turn-251";
    allEntries.push(
      makeUserRow(activeTurnId, "2026-12-16T10:00:00.000Z"),
      makeCreateAgentRow(activeTurnId, "child-1", true, "2026-12-16T10:00:01.000Z"),
      makeScheduleRow(activeTurnId, { DurationSeconds: 600, TimerCondition: "any", timestamp: "2026-12-16T10:00:02.000Z" }),
    );

    const epoch = "epoch-long-1";
    let tailCalls = 0;
    let beforeCalls = 0;
    const promotedCalls: Array<{ messageId: string; behavior: string }> = [];
    const queueState: QueueState = { held: false, items: [makeNotif("n1", 1, "child-1")] };

    const handle = {
      refresh: async () => ({
        agent: {
          id: "parent-long",
          provider: "better-paseo-antigravity",
          status: "running",
          background: false,
          archivedAt: null,
          metadata: {},
          activeTurn: { turnId: activeTurnId },
          pendingPermissions: [],
        },
      }),
      timeline: {
        refetch: async (opts: { direction: "tail" | "before" | "after"; limit?: number; cursor?: { epoch: string; seq: number } }) => {
          const limit = opts.limit ?? 200;
          if (opts.direction === "tail") {
            tailCalls += 1;
            const startIdx = Math.max(0, allEntries.length - limit);
            return {
              entries: allEntries.slice(startIdx),
              hasOlder: startIdx > 0,
              startCursor: startIdx > 0 ? { epoch, seq: startIdx + 1 } : null,
              epoch,
              staleCursor: false,
              error: null,
            };
          }
          beforeCalls += 1;
          const endIdx = Math.max(0, (opts.cursor?.seq ?? 1) - 1);
          const startIdx = Math.max(0, endIdx - limit);
          return {
            entries: allEntries.slice(startIdx, endIdx),
            hasOlder: startIdx > 0,
            startCursor: startIdx > 0 ? { epoch, seq: startIdx + 1 } : null,
            epoch,
            staleCursor: false,
            error: null,
          };
        },
        subscribe: () => () => {},
      },
      queue: {
        list: async () => queueState,
        subscribe: (fn: (s: QueueState) => void) => {
          queueMicrotask(() => fn(queueState));
          return () => {};
        },
        promote: async (messageId: string, behavior: string) => {
          promotedCalls.push({ messageId, behavior });
          return { promoted: true, dispatchedIds: [messageId] };
        },
      },
    };

    const paseo = { agents: { ref: () => handle } } as unknown as Paseo;
    const guard = new AntigravitySubagentWaitGuardCoordinator({
      isEnabled: () => true,
      now: () => nowMs,
      initialCheckDelayMs: 10,
      quietSettleMs: 25,
      recheckIntervalMs: 20,
      tailPageLimit: 200,
      historyPageLimit: 200,
    });

    guard.onTurnBefore(
      { id: "parent-long", provider: "better-paseo-antigravity", background: false, metadata: {} },
      activeTurnId,
      paseo,
    );

    await new Promise((r) => setTimeout(r, 30));
    const beforeCallsAfterFirstEval = beforeCalls;
    nowMs += 40;
    await new Promise((r) => setTimeout(r, 70));

    expect(promotedCalls).toEqual([{ messageId: "n1", behavior: "steer" }]);
    // 1,253 total rows -> tail gets 200, prior scan walks 6 pages (ceil(1053/200)=6) ONCE, NOT repeated on Observation #2!
    expect(beforeCallsAfterFirstEval).toBe(6);
    expect(beforeCalls).toBe(6);
    expect(tailCalls).toBe(2);
    guard.dispose();
  });

  test("Finding 1: stops polling (zero 750ms RPC loop) when an older history page contains a daemon/cron or exceeds scan cap", async () => {
    let nowMs = Date.parse("2026-12-16T10:00:06.000Z");
    const allEntries: TimelineEntryLike[] = [
      makeUserRow("turn-1", "2026-12-16T09:00:00.000Z"),
      makeScheduleRow("turn-1", { CronExpression: "*/5 * * * *", status: "completed" }),
    ];
    for (let i = 0; i < 40; i += 1) {
      allEntries.push({
        turnId: `turn-${i + 2}`,
        timestamp: "2026-12-16T09:10:00.000Z",
        item: { type: "assistant_message", text: "hi" },
      });
    }
    const activeTurnId = "turn-99";
    allEntries.push(
      makeUserRow(activeTurnId, "2026-12-16T10:00:00.000Z"),
      makeCreateAgentRow(activeTurnId, "child-1", true, "2026-12-16T10:00:01.000Z"),
      makeScheduleRow(activeTurnId, { DurationSeconds: 600, TimerCondition: "any", timestamp: "2026-12-16T10:00:02.000Z" }),
    );

    let totalRefetches = 0;
    const promotedCalls: Array<{ messageId: string; behavior: string }> = [];
    const queueState: QueueState = { held: false, items: [makeNotif("n1", 1, "child-1")] };
    const handle = {
      refresh: async () => ({
        agent: {
          id: "parent-unsafe",
          provider: "better-paseo-antigravity",
          status: "running",
          background: false,
          archivedAt: null,
          metadata: {},
          activeTurn: { turnId: activeTurnId },
          pendingPermissions: [],
        },
      }),
      timeline: {
        refetch: async (opts: { direction: "tail" | "before" | "after"; limit?: number; cursor?: { epoch: string; seq: number } }) => {
          totalRefetches += 1;
          const limit = opts.limit ?? 10;
          if (opts.direction === "tail") {
            const startIdx = Math.max(0, allEntries.length - limit);
            return {
              entries: allEntries.slice(startIdx),
              hasOlder: startIdx > 0,
              startCursor: startIdx > 0 ? { epoch: "e1", seq: startIdx + 1 } : null,
              epoch: "e1",
              staleCursor: false,
              error: null,
            };
          }
          const endIdx = Math.max(0, (opts.cursor?.seq ?? 1) - 1);
          const startIdx = Math.max(0, endIdx - limit);
          return {
            entries: allEntries.slice(startIdx, endIdx),
            hasOlder: startIdx > 0,
            startCursor: startIdx > 0 ? { epoch: "e1", seq: startIdx + 1 } : null,
            epoch: "e1",
            staleCursor: false,
            error: null,
          };
        },
        subscribe: () => () => {},
      },
      queue: {
        list: async () => queueState,
        subscribe: (fn: (s: QueueState) => void) => {
          queueMicrotask(() => fn(queueState));
          return () => {};
        },
        promote: async (messageId: string, behavior: string) => {
          promotedCalls.push({ messageId, behavior });
          return { promoted: true, dispatchedIds: [messageId] };
        },
      },
    };

    const guard = new AntigravitySubagentWaitGuardCoordinator({
      isEnabled: () => true,
      now: () => nowMs,
      initialCheckDelayMs: 10,
      quietSettleMs: 15,
      recheckIntervalMs: 15,
      tailPageLimit: 10,
      historyPageLimit: 10,
    });
    guard.onTurnBefore(
      { id: "parent-unsafe", provider: "better-paseo-antigravity", background: false, metadata: {} },
      activeTurnId,
      { agents: { ref: () => handle } } as unknown as Paseo,
    );

    await new Promise((r) => setTimeout(r, 40));
    const refetchesAfterScan = totalRefetches;
    // Wait several recheck intervals to verify polling completely stopped
    nowMs += 100;
    await new Promise((r) => setTimeout(r, 80));

    expect(promotedCalls).toEqual([]);
    expect(totalRefetches).toBe(refetchesAfterScan);
    guard.dispose();
  });

  test("Finding 2: recoverRunningAgents paginates real Paseo 0.21.5 { entries: [{ agent }], pageInfo } pages and attaches watches", async () => {
    let nowMs = Date.parse("2026-12-16T10:00:06.000Z");
    const env = createMockAgentEnv({
      turnId: "turn-p2",
      entries: [
        makeUserRow("turn-p2"),
        makeCreateAgentRow("turn-p2", "child-2", true),
        makeScheduleRow("turn-p2", { DurationSeconds: 600, TimerCondition: "any" }),
      ],
      initialQueue: { held: false, items: [makeNotif("n2", 1, "child-2")] },
    });

    const listCursors: Array<string | undefined> = [];
    const pagedPaseo = {
      agents: {
        ref: env.paseo.agents.ref,
        list: async (opts?: { page?: { limit?: number; cursor?: string } }) => {
          listCursors.push(opts?.page?.cursor);
          if (!opts?.page?.cursor) {
            return {
              entries: [
                {
                  agent: {
                    id: "other-idle",
                    provider: "claude",
                    status: "idle",
                    background: false,
                    archivedAt: null,
                    metadata: {},
                  },
                  project: null,
                },
              ],
              pageInfo: { hasMore: true, nextCursor: "cursor-page-2" },
            };
          }
          return {
            entries: [
              {
                agent: {
                  id: "parent-1",
                  provider: "better-paseo-antigravity",
                  status: "running",
                  background: false,
                  archivedAt: null,
                  metadata: {},
                  activeTurn: { turnId: "turn-p2" },
                },
                project: null,
              },
            ],
            pageInfo: { hasMore: false, nextCursor: null },
          };
        },
      },
    } as unknown as Paseo;

    const guard = new AntigravitySubagentWaitGuardCoordinator({
      isEnabled: () => true,
      now: () => nowMs,
      initialCheckDelayMs: 10,
      quietSettleMs: 20,
      recheckIntervalMs: 25,
    });

    await guard.recoverRunningAgents(pagedPaseo);
    for (let i = 0; i < 4; i++) {
      nowMs += 30;
      await new Promise((r) => setTimeout(r, 25));
    }

    expect(listCursors).toEqual([undefined, "cursor-page-2"]);
    expect(env.promotedCalls).toEqual([{ messageId: "n2", behavior: "steer" }]);
    guard.dispose();
  });
});

describe("H6 fail-closed on invalid settings", () => {
  test("invalid persisted settings object does not silently enable default-on guard", async () => {
    const hooks = new Map<string, Array<(payload: unknown, ctx: unknown) => Promise<unknown>>>();
    const mockServer = {
      registerSettings: () => ({
        read: async () => ({
          status: "ready",
          values: { policy: { weeklyCutoffPct: "INVALID_NOT_A_NUMBER" } },
        }),
        subscribe: () => () => {},
      }),
      registerProvider: () => () => {},
      registerUsageSource: () => () => {},
      handle: () => () => {},
      addHook: (name: string, fn: (payload: unknown, ctx: unknown) => Promise<unknown>) => {
        const list = hooks.get(name) ?? [];
        list.push(fn);
        hooks.set(name, list);
        return () => {};
      },
      notifications: { send: async () => ({ status: "sent" }) },
    } as unknown as PluginServerContext;

    const cleanup = createSmartRouterServer(mockServer, {
      usageCacheDeps: { readProviderMeta: async () => [] },
    });
    await Promise.resolve();
    await Promise.resolve();

    const createBefore = hooks.get("agent.create.before")?.[0]!;
    const created = (await createBefore(
      {
        request: {
          config: { provider: "better-paseo-antigravity", cwd: "/tmp/ws", model: "gemini-4-neon" },
          metadata: {},
        },
      },
      {
        paseo: {
          providers: { refresh: async () => {}, snapshot: async () => ({ entries: [] }) },
          agents: { list: async () => ({ agents: [] }), ref: () => ({ refresh: async () => null }) },
          workspaces: { ref: () => ({ refresh: async () => null }) },
        },
      },
    )) as { metadata?: Record<string, unknown> } | undefined;
    expect(readAgySubagentWaitGuardStamp(created?.metadata)).toBeNull();
    cleanup();
  });
});

describe("createSmartRouterServer integration (C1 + H5 + H6)", () => {
  test("C1 + H5 + H6: never registers agent.permission.before when nativeUnattendedModeGuard is OFF, stamps metadata only when settings ready + enabled, and open.before relies solely on metadata stamp (no stale reopen on toggle)", async () => {
    const hooks = new Map<string, Array<(payload: unknown, ctx: unknown) => Promise<unknown>>>();
    let settingsListener: ((state: { status: string; values?: unknown }) => void) | null = null;
    let initialResolve!: (state: { status: string; values?: unknown }) => void;
    const initialRead = new Promise<{ status: string; values?: unknown }>((resolve) => {
      initialResolve = resolve;
    });

    const mockServer = {
      registerSettings: () => ({
        read: () => initialRead,
        subscribe: (fn: (state: { status: string; values?: unknown }) => void) => {
          settingsListener = fn;
          return () => {
            settingsListener = null;
          };
        },
      }),
      registerProvider: () => () => {},
      registerUsageSource: () => () => {},
      handle: () => () => {},
      addHook: (name: string, fn: (payload: unknown, ctx: unknown) => Promise<unknown>) => {
        const list = hooks.get(name) ?? [];
        list.push(fn);
        hooks.set(name, list);
        return () => {
          const cur = hooks.get(name) ?? [];
          hooks.set(
            name,
            cur.filter((item) => item !== fn),
          );
        };
      },
      notifications: { send: async () => ({ status: "sent" }) },
    } as unknown as PluginServerContext;

    const cleanup = createSmartRouterServer(mockServer, {
      usageCacheDeps: {
        readProviderMeta: async () => [],
      },
    });

    const mockPaseo = {
      providers: {
        refresh: async () => {},
        snapshot: async () => ({ entries: [] }),
      },
      agents: {
        list: async () => ({ agents: [] }),
        ref: () => ({
          refresh: async () => null,
        }),
      },
      workspaces: {
        ref: () => ({ refresh: async () => null }),
      },
    } as unknown as Paseo;

    // Default config has antigravitySubagentWaitGuard === true and nativeUnattendedModeGuard === false.
    expect(DEFAULT_SMART_ROUTER_CONFIG.policy.antigravitySubagentWaitGuard).toBe(true);
    const readyConfig = parseSmartRouterConfig({});
    initialResolve({ status: "ready", values: readyConfig });
    await Promise.resolve();
    await Promise.resolve();

    // C1: agent.permission.before MUST NOT be registered when nativeUnattendedModeGuard is false!
    expect(hooks.get("agent.permission.before")?.length ?? 0).toBe(0);

    // Layer 1 (H5): agent.create.before stamps metadata on new Antigravity sessions
    const createBefore = hooks.get("agent.create.before")?.[0]!;
    const createdAgy = (await createBefore(
      {
        request: {
          config: { provider: "better-paseo-antigravity", cwd: "/tmp/ws", model: "gemini-4-neon" },
          metadata: {},
        },
      },
      { paseo: mockPaseo },
    )) as { metadata?: Record<string, unknown> } | undefined;
    expect(readAgySubagentWaitGuardStamp(createdAgy?.metadata)).toEqual({ version: 1 });

    // Non-AGY session gets NO stamp
    const createdClaude = (await createBefore(
      {
        request: {
          config: { provider: "claude", cwd: "/tmp/ws", model: "claude-opus-5-5" },
          metadata: {},
        },
      },
      { paseo: mockPaseo },
    )) as { metadata?: Record<string, unknown> } | undefined;
    expect(readAgySubagentWaitGuardStamp(createdClaude?.metadata)).toBeNull();

    // agent.open.before injects prompt ONLY when metadata stamp is present (even if tools already attached!)
    const openBefore = hooks.get("agent.open.before")?.[0]!;
    const existingToolStubs = [{ name: "switch_agent_provider" }, { name: "get_cluster_routing_status" }];

    // Pre-existing session without stamp: NO appendSystemPrompt injected -> ZERO stale reopen!
    const openedLegacy = (await openBefore(
      {
        request: {
          agentId: "legacy-1",
          provider: "better-paseo-antigravity",
          purpose: "interactive",
          reason: "refresh",
          background: false,
          metadata: {},
          capabilities: { appendSystemPrompt: true },
          tools: existingToolStubs,
          appendSystemPrompt: [],
        },
      },
      { paseo: mockPaseo },
    )) as { appendSystemPrompt?: string[] } | undefined;
    expect(openedLegacy).toBeUndefined();

    // Stamped session: receives AGY_SUBAGENT_WAIT_GUARD_PROMPT even after host toggle is later turned OFF (H5 stability)!
    settingsListener?.({
      status: "ready",
      values: parseSmartRouterConfig({ policy: { antigravitySubagentWaitGuard: false } }),
    });
    const openedStamped = (await openBefore(
      {
        request: {
          agentId: "new-1",
          provider: "better-paseo-antigravity",
          purpose: "interactive",
          reason: "create",
          background: false,
          metadata: { [AGY_SUBAGENT_WAIT_GUARD_METADATA_KEY]: { version: 1 } },
          capabilities: { appendSystemPrompt: true },
          tools: existingToolStubs,
          appendSystemPrompt: [],
        },
      },
      { paseo: mockPaseo },
    )) as { appendSystemPrompt?: string[] } | undefined;
    expect(openedStamped?.appendSystemPrompt).toEqual([AGY_SUBAGENT_WAIT_GUARD_PROMPT]);
    expect(openedStamped?.appendSystemPrompt?.[0]).toContain(AGY_SUBAGENT_WAIT_GUARD_MARKER);

    // Once toggle is OFF, newly created Antigravity sessions get NO stamp
    const createdWhileOff = (await createBefore(
      {
        request: {
          config: { provider: "better-paseo-antigravity", cwd: "/tmp/ws", model: "gemini-4-neon" },
          metadata: {},
        },
      },
      { paseo: mockPaseo },
    )) as { metadata?: Record<string, unknown> } | undefined;
    expect(readAgySubagentWaitGuardStamp(createdWhileOff?.metadata)).toBeNull();

    cleanup();
  });

  test("custom-named extended Antigravity provider stays deterministic on cold open.before refresh (H5)", async () => {
    const hooks = new Map<string, Array<(...args: any[]) => unknown>>();
    const mockServer = {
      registerSettings: () => ({
        read: async () => ({ status: "ready", values: DEFAULT_SMART_ROUTER_CONFIG }),
        subscribe: () => () => {},
      }),
      registerProvider: () => () => {},
      registerUsageSource: () => () => {},
      handle: () => () => {},
      addHook(name: string, fn: (...args: any[]) => unknown) {
        const list = hooks.get(name) ?? [];
        list.push(fn);
        hooks.set(name, list);
        return () => {};
      },
      notifications: { send: async () => ({ status: "sent" }) },
    } as unknown as PluginServerContext;

    const cleanup = createSmartRouterServer(mockServer, {
      usageCacheDeps: {
        readProviderMeta: async () => [
          {
            id: "work-gemini-slot",
            label: "Work Gemini Slot",
            extendsProvider: "better-paseo-antigravity",
            baseFamily: "better-paseo-antigravity",
            enabled: true,
            isCustomProfile: true,
            billingMode: "subscription",
            hasApiKeyEnv: false,
            baseUrlHost: null,
            isolatedHomePath: null,
            authStatus: "authenticated",
            accountLabel: null,
          },
        ],
      },
    });

    const mockPaseo = {
      providers: {
        refresh: async () => {},
        snapshot: async () => ({ providers: [], entries: [] }),
        list: async () => [],
      },
      usage: { list: async () => [] },
      agents: { list: async () => ({ agents: [] }), ref: () => ({ refresh: async () => null }) },
      workspaces: { ref: () => ({ refresh: async () => null }) },
    } as unknown as Paseo;

    const openBefore = hooks.get("agent.open.before")?.[0]!;
    const openedCustomAlias = (await openBefore(
      {
        request: {
          agentId: "custom-agy-1",
          provider: "work-gemini-slot",
          purpose: "interactive",
          reason: "refresh",
          background: false,
          metadata: { [AGY_SUBAGENT_WAIT_GUARD_METADATA_KEY]: { version: 1 } },
          capabilities: { appendSystemPrompt: true },
          tools: [{ name: "switch_agent_provider" }, { name: "get_cluster_routing_status" }],
          appendSystemPrompt: [],
        },
      },
      { paseo: mockPaseo },
    )) as { appendSystemPrompt?: string[] } | undefined;

    expect(openedCustomAlias?.appendSystemPrompt).toEqual([AGY_SUBAGENT_WAIT_GUARD_PROMPT]);
    cleanup();
  });
});
