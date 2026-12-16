import { isHiddenHelperAgent } from "./agent-helpers";
import { isAntigravityFamily, type ProviderRuntimeMeta } from "./provider-family";
import { readAgySubagentWaitGuardStamp } from "./route-metadata";

export const AGY_SUBAGENT_WAIT_GUARD_VERSION = 1;

export const AGY_SUBAGENT_WAIT_GUARD_MARKER = "[Paseo Subagent Wait Contract]";

export const AGY_SUBAGENT_WAIT_GUARD_PROMPT =
  `${AGY_SUBAGENT_WAIT_GUARD_MARKER} When you dispatch or message a Paseo subagent with notifyOnFinish: true (default on create_agent), ` +
  "do NOT call Antigravity's built-in schedule tool to wait or set a timeout: one-shot schedule holds the ACP turn open and blocks Paseo finish callbacks. " +
  "Simply end your turn with no further tool calls; Paseo will wake this session automatically when the subagent finishes, errors, or needs permission.";

const DEFAULT_NEAR_EXPIRY_MARGIN_MS = 2_000;

const CREATE_AGENT_TOOL_NAMES = new Set([
  "paseo.create_agent",
  "create_agent",
  "mcp_paseo_create_agent",
  "mcp__paseo__create_agent",
]);

const SEND_PROMPT_TOOL_NAMES = new Set([
  "paseo.send_agent_prompt",
  "send_agent_prompt",
  "mcp_paseo_send_agent_prompt",
  "mcp__paseo__send_agent_prompt",
]);

const META_TOOL_CALL_NAMES = new Set([
  "paseo.tool_call",
  "tool_call",
  "mcp_paseo_tool_call",
  "mcp__paseo__tool_call",
]);

const BACKGROUND_SHELL_BANNER = /^\s*(?:Tool is running as a background task|task\s+id\s*:)/i;

export interface QueueSenderLike {
  readonly kind: string;
  readonly agentId?: string;
  readonly serverId?: string;
  readonly title?: string;
  readonly event?: string;
}

export interface QueueItemLike {
  readonly id: string;
  readonly seq: number;
  readonly enqueuedAt: string;
  readonly text?: string;
  readonly sender: QueueSenderLike;
  readonly held: boolean;
  readonly state: "queued" | "dispatching" | string;
  readonly providerSwitch?: unknown;
}

export interface QueueStateLike {
  readonly held: boolean;
  readonly items: readonly QueueItemLike[];
}

export type PromotableSelection =
  | {
      readonly kind: "promote";
      readonly target: QueueItemLike;
      readonly prefixIds: readonly string[];
      readonly childAgentIds: readonly string[];
    }
  | {
      readonly kind: "none";
      readonly reason: string;
    };

export interface TimelineEntryLike {
  readonly turnId?: string | null;
  readonly timestamp?: string | null;
  readonly item: Readonly<Record<string, unknown>>;
}

export type TimelineEvaluationResult =
  | {
      readonly eligible: true;
      readonly openScheduleCallIds: readonly string[];
      readonly matchedChildAgentIds: readonly string[];
      readonly tailFingerprint: string;
    }
  | {
      readonly eligible: false;
      readonly reason: string;
    };

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function parseJsonObjectIfString(value: unknown): Record<string, unknown> | null {
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed.startsWith("{")) return null;
    try {
      return asRecord(JSON.parse(trimmed));
    } catch {
      return null;
    }
  }
  return asRecord(value);
}

function isRunningToolStatus(status: unknown): boolean {
  return status === "running" || status === "pending" || status === "in_progress";
}

function extractOutputText(output: unknown): string {
  if (typeof output === "string") return output;
  const obj = asRecord(output);
  if (!obj) return "";
  if (typeof obj.output === "string") return obj.output;
  if (typeof obj.text === "string") return obj.text;
  if (typeof obj.content === "string") return obj.content;
  try {
    return JSON.stringify(obj);
  } catch {
    return "";
  }
}

export function shouldStampAgySubagentWaitGuard(input: {
  readonly settingsReady: boolean;
  readonly policyEnabled: boolean;
  readonly provider: string;
  readonly providerMeta?: readonly ProviderRuntimeMeta[] | null;
  readonly internal?: boolean;
  readonly background?: boolean;
  readonly metadata?: Readonly<Record<string, unknown>> | null;
}): boolean {
  if (!input.settingsReady || !input.policyEnabled) return false;
  if (!isAntigravityFamily(input.provider, input.providerMeta)) return false;
  if (
    isHiddenHelperAgent({
      internal: input.internal,
      background: input.background,
      metadata: input.metadata,
    })
  ) {
    return false;
  }
  return true;
}

/**
 * Pure launch-contract helper for `agent.open.before`.
 * Reads ONLY the creation-time metadata stamp (never live host policy) so toggling or upgrading the
 * plugin never marks existing Antigravity sessions stale and triggers disruptive session reopens.
 */
export function appendAgySubagentWaitPromptIfStamped(
  request: {
    readonly provider: string;
    readonly purpose: string;
    readonly background?: boolean;
    readonly internal?: boolean;
    readonly metadata?: Readonly<Record<string, unknown>> | null;
    readonly capabilities?: { readonly appendSystemPrompt?: boolean } | null;
    readonly appendSystemPrompt?: readonly string[];
  },
  providerMeta?: readonly ProviderRuntimeMeta[] | null,
): string[] | null {
  if (request.purpose !== "interactive") return null;
  if (!isAntigravityFamily(request.provider, providerMeta)) return null;
  if (
    isHiddenHelperAgent({
      background: request.background,
      internal: request.internal,
      metadata: request.metadata,
    })
  ) {
    return null;
  }
  if (request.capabilities?.appendSystemPrompt === false) return null;

  const stamp = readAgySubagentWaitGuardStamp(request.metadata);
  if (!stamp || stamp.version !== AGY_SUBAGENT_WAIT_GUARD_VERSION) return null;

  const existing = Array.isArray(request.appendSystemPrompt) ? request.appendSystemPrompt : [];
  if (existing.some((entry) => typeof entry === "string" && entry.includes(AGY_SUBAGENT_WAIT_GUARD_MARKER))) {
    return null;
  }
  return [...existing, AGY_SUBAGENT_WAIT_GUARD_PROMPT];
}

/**
 * Picks the latest contiguous queued `agent_notification` whose entire prefix is unheld, queued,
 * and free of human messages or provider switches. Promoting that item flushes all ready
 * notifications in FIFO order while keeping later human-queued messages untouched.
 */
export function selectPromotableAgentNotification(queue: QueueStateLike | null | undefined): PromotableSelection {
  if (!queue) return { kind: "none", reason: "queue_unavailable" };
  if (queue.held) return { kind: "none", reason: "queue_held" };
  if (!Array.isArray(queue.items) || queue.items.length === 0) {
    return { kind: "none", reason: "queue_empty" };
  }

  const sorted = [...queue.items].sort((a, b) => a.seq - b.seq);
  const cleanPrefix: QueueItemLike[] = [];
  let lastNotificationIndex = -1;

  for (const item of sorted) {
    if (item.held === true) {
      if (lastNotificationIndex < 0) return { kind: "none", reason: "prefix_item_held" };
      break;
    }
    if (item.state !== "queued") {
      if (lastNotificationIndex < 0) return { kind: "none", reason: "prefix_item_not_queued" };
      break;
    }
    if (item.providerSwitch !== undefined && item.providerSwitch !== null) {
      if (lastNotificationIndex < 0) return { kind: "none", reason: "prefix_has_provider_switch" };
      break;
    }
    if (item.sender?.kind !== "agent_notification") {
      if (lastNotificationIndex < 0) {
        return {
          kind: "none",
          reason: item.sender?.kind === "user" ? "user_message_ahead" : "non_notification_ahead",
        };
      }
      break;
    }
    cleanPrefix.push(item);
    lastNotificationIndex = cleanPrefix.length - 1;
  }

  if (lastNotificationIndex < 0) {
    return { kind: "none", reason: "no_agent_notification" };
  }

  const promotedPrefix = cleanPrefix.slice(0, lastNotificationIndex + 1);
  const target = promotedPrefix[promotedPrefix.length - 1]!;
  const childAgentIds = promotedPrefix
    .filter((item) => item.sender?.kind === "agent_notification" && typeof item.sender.agentId === "string")
    .map((item) => item.sender.agentId!.trim())
    .filter(Boolean);

  return {
    kind: "promote",
    target,
    prefixIds: promotedPrefix.map((item) => item.id),
    childAgentIds: Array.from(new Set(childAgentIds)),
  };
}

function extractDispatchedChildIdFromToolCall(item: Readonly<Record<string, unknown>>): string | null {
  if (item.type !== "tool_call" || item.status !== "completed") return null;
  let toolName = typeof item.name === "string" ? item.name.trim() : "";
  const detail = asRecord(item.detail);
  let inputObj = parseJsonObjectIfString(detail?.input ?? item.input);
  const outputRaw = detail?.output ?? item.output;

  if (META_TOOL_CALL_NAMES.has(toolName) && inputObj) {
    const innerName =
      (typeof inputObj.name === "string" && inputObj.name.trim()) ||
      (typeof inputObj.tool === "string" && inputObj.tool.trim()) ||
      "";
    if (innerName) {
      toolName = innerName;
      inputObj = parseJsonObjectIfString(inputObj.arguments ?? inputObj.args ?? inputObj.input);
    }
  }

  if (CREATE_AGENT_TOOL_NAMES.has(toolName)) {
    if (inputObj && inputObj.notifyOnFinish === false) return null;
    const outputObj = parseJsonObjectIfString(outputRaw);
    if (typeof outputObj?.agentId === "string" && outputObj.agentId.trim()) {
      return outputObj.agentId.trim();
    }
    const text = extractOutputText(outputRaw);
    const match = /"agentId"\s*:\s*"([^"]+)"/.exec(text);
    return match?.[1]?.trim() || null;
  }

  if (SEND_PROMPT_TOOL_NAMES.has(toolName)) {
    if (inputObj && inputObj.notifyOnFinish === false) return null;
    if (typeof inputObj?.agentId === "string" && inputObj.agentId.trim()) {
      return inputObj.agentId.trim();
    }
  }

  return null;
}

function classifyScheduleToolCall(item: Readonly<Record<string, unknown>>): {
  readonly qualifying: boolean;
  readonly durationSeconds: number | null;
  readonly reason?: string;
} {
  const detail = asRecord(item.detail);
  const inputObj = parseJsonObjectIfString(detail?.input ?? item.input);
  if (!inputObj) {
    return { qualifying: false, durationSeconds: null, reason: "schedule_missing_input" };
  }
  if (inputObj.IsDaemon === true) {
    return { qualifying: false, durationSeconds: null, reason: "schedule_is_daemon" };
  }
  if (typeof inputObj.CronExpression === "string" && inputObj.CronExpression.trim().length > 0) {
    return { qualifying: false, durationSeconds: null, reason: "schedule_is_cron" };
  }
  const rawDuration = inputObj.DurationSeconds;
  const durationSeconds =
    typeof rawDuration === "number"
      ? rawDuration
      : typeof rawDuration === "string" && rawDuration.trim().length > 0
        ? Number(rawDuration)
        : Number.NaN;
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) {
    return { qualifying: false, durationSeconds: null, reason: "schedule_invalid_duration" };
  }
  const rawCond = inputObj.TimerCondition;
  const normalizedCond = typeof rawCond === "string" ? rawCond.trim().toLowerCase() : "";
  if (normalizedCond !== "any") {
    return { qualifying: false, durationSeconds, reason: "schedule_not_any_condition" };
  }
  return { qualifying: true, durationSeconds };
}

function classifyUnexitedOrBackgroundShellCommand(
  item: Readonly<Record<string, unknown>>,
): "running_shell_command" | "completed_unexited_shell_command" | null {
  if (item.type !== "tool_call") return null;
  const name = typeof item.name === "string" ? item.name.trim() : "";
  const detail = asRecord(item.detail);
  const isShell = name === "run_command" || detail?.type === "shell";
  if (!isShell) return null;

  if (isRunningToolStatus(item.status)) return "running_shell_command";

  const inputObj = parseJsonObjectIfString(detail?.input ?? item.input);
  if (inputObj?.IsDaemon === true) return "completed_unexited_shell_command";

  if (item.status === "completed") {
    const exitCode = detail?.exitCode;
    if (typeof exitCode !== "number" || !Number.isFinite(exitCode)) {
      return "completed_unexited_shell_command";
    }
    const output = extractOutputText(detail?.output ?? item.output);
    if (output && BACKGROUND_SHELL_BANNER.test(output)) {
      return "completed_unexited_shell_command";
    }
  }
  return null;
}

export function isPermanentUnsafeTimelineReason(reason: string): boolean {
  return (
    reason === "completed_unexited_shell_command" ||
    reason === "persistent_daemon_schedule" ||
    reason === "persistent_cron_schedule" ||
    reason === "invoke_subagent_in_session" ||
    reason === "run_workflow_in_session" ||
    reason === "history_truncated"
  );
}

function matchesChildId(dispatchedId: string, notificationChildId: string): boolean {
  if (dispatchedId === notificationChildId) return true;
  // send_agent_prompt accepts unique ID prefixes; allow >= 8-char prefix match against full UUID.
  return dispatchedId.length >= 8 && notificationChildId.startsWith(dispatchedId);
}

function computeTailFingerprint(entries: readonly TimelineEntryLike[]): string {
  const count = entries.length;
  const tail = entries.slice(-4).map((entry) => {
    const item = entry.item;
    const type = typeof item.type === "string" ? item.type : "";
    const id = typeof item.id === "string" ? item.id : "";
    const status = typeof item.status === "string" ? item.status : "";
    const textLen = typeof item.text === "string" ? item.text.length : 0;
    const detail = asRecord(item.detail);
    const outLen = extractOutputText(detail?.output ?? item.output).length;
    return `${entry.turnId ?? ""}:${type}:${id}:${status}:${textLen}:${outLen}`;
  });
  return `${count}|${tail.join(";")}`;
}

export function findSessionWideUnsafeBackgroundTask(
  entries: readonly TimelineEntryLike[],
  options?: {
    readonly activeTurnId?: string;
    readonly priorOnly?: boolean;
  },
): string | null {
  const activeTurnId = options?.activeTurnId?.trim() || null;
  const priorOnly = options?.priorOnly === true;

  for (const entry of entries) {
    const item = entry.item;
    if (item.type !== "tool_call") continue;
    const name = typeof item.name === "string" ? item.name.trim() : "";

    const shellUnsafe = classifyUnexitedOrBackgroundShellCommand(item);
    if (shellUnsafe) {
      return shellUnsafe;
    }

    if (name === "invoke_subagent" || name === "run_workflow") {
      return `${name}_in_session`;
    }

    if (name === "schedule") {
      const detail = asRecord(item.detail);
      const inputObj = parseJsonObjectIfString(detail?.input ?? item.input);
      if (inputObj?.IsDaemon === true) {
        return "persistent_daemon_schedule";
      }
      if (
        typeof inputObj?.CronExpression === "string" &&
        inputObj.CronExpression.trim().length > 0
      ) {
        return "persistent_cron_schedule";
      }
      if (isRunningToolStatus(item.status)) {
        const entryTurnId =
          typeof entry.turnId === "string" && entry.turnId.trim() ? entry.turnId.trim() : null;
        if (priorOnly || (activeTurnId && entryTurnId && entryTurnId !== activeTurnId)) {
          return "running_prior_turn_schedule";
        }
        const classified = classifyScheduleToolCall(item);
        if (!classified.qualifying) {
          return classified.reason ?? "non_qualifying_schedule";
        }
      }
      continue;
    }

    if (isRunningToolStatus(item.status)) {
      return `non_schedule_open_tool:${name || "unknown"}`;
    }
  }
  return null;
}

export function evaluateAgySubagentWaitTimeline(input: {
  readonly entries: readonly TimelineEntryLike[];
  readonly hasOlder: boolean;
  readonly priorHistorySafe?: boolean;
  readonly activeTurnId: string;
  readonly notificationChildIds: readonly string[];
  readonly nowMs: number;
  readonly nearExpiryMarginMs?: number;
}): TimelineEvaluationResult {
  const { entries, hasOlder, priorHistorySafe, activeTurnId, notificationChildIds, nowMs } = input;
  const nearExpiryMarginMs = input.nearExpiryMarginMs ?? DEFAULT_NEAR_EXPIRY_MARGIN_MS;

  if (!activeTurnId.trim()) {
    return { eligible: false, reason: "missing_active_turn_id" };
  }
  if (hasOlder && priorHistorySafe !== true) {
    return { eligible: false, reason: "history_truncated" };
  }
  if (entries.length === 0) {
    return { eligible: false, reason: "empty_timeline" };
  }
  if (notificationChildIds.length === 0) {
    return { eligible: false, reason: "no_notification_child_ids" };
  }

  // Session-wide check (H4 + Finding 3): agy acp's session/cancel terminates transport-scoped
  // background work (earlier-turn IsDaemon run_command, completed/running CronExpression/IsDaemon
  // schedules, running prior-turn schedules, and async invoke_subagent/run_workflow launchers).
  const unsafeReason = findSessionWideUnsafeBackgroundTask(entries, { activeTurnId });
  if (unsafeReason) {
    return { eligible: false, reason: unsafeReason };
  }

  // Locate active turn start; include turnId-less AGY tool rows occurring inside the active turn (M5).
  let activeTurnStartIdx = -1;
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i]!;
    if (entry.turnId === activeTurnId && entry.item.type === "user_message") {
      activeTurnStartIdx = i;
      break;
    }
  }
  if (activeTurnStartIdx < 0) {
    activeTurnStartIdx = entries.findIndex((entry) => entry.turnId === activeTurnId);
  }
  if (activeTurnStartIdx < 0) {
    return { eligible: false, reason: "active_turn_not_found" };
  }

  const currentTurnEntries: TimelineEntryLike[] = [];
  for (let i = activeTurnStartIdx; i < entries.length; i += 1) {
    const entry = entries[i]!;
    const entryTurnId = typeof entry.turnId === "string" && entry.turnId.trim() ? entry.turnId.trim() : null;
    if (entryTurnId && entryTurnId !== activeTurnId) {
      if (entry.item.type === "user_message") break;
      continue;
    }
    currentTurnEntries.push(entry);
  }

  if (currentTurnEntries.length === 0) {
    return { eligible: false, reason: "active_turn_empty" };
  }

  const openScheduleCallIds: string[] = [];
  const dispatchedChildIds: string[] = [];

  for (const entry of currentTurnEntries) {
    const item = entry.item;
    if (item.type !== "tool_call") continue;
    const name = typeof item.name === "string" ? item.name.trim() : "";

    const dispatchedChildId = extractDispatchedChildIdFromToolCall(item);
    if (dispatchedChildId) {
      dispatchedChildIds.push(dispatchedChildId);
    }

    if (isRunningToolStatus(item.status)) {
      if (name !== "schedule") {
        return { eligible: false, reason: `non_schedule_open_tool:${name || "unknown"}` };
      }
      const classified = classifyScheduleToolCall(item);
      if (!classified.qualifying || classified.durationSeconds === null) {
        return { eligible: false, reason: classified.reason ?? "non_qualifying_schedule" };
      }
      const startedAtMs = typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : Number.NaN;
      if (Number.isFinite(startedAtMs)) {
        const remainingMs = startedAtMs + classified.durationSeconds * 1_000 - nowMs;
        if (remainingMs <= nearExpiryMarginMs) {
          return { eligible: false, reason: "schedule_near_expiry" };
        }
      }
      const callId =
        (typeof item.callId === "string" && item.callId.trim()) ||
        (typeof item.id === "string" && item.id.trim()) ||
        "schedule";
      openScheduleCallIds.push(callId);
    }
  }

  if (openScheduleCallIds.length === 0) {
    return { eligible: false, reason: "no_open_one_shot_schedule" };
  }

  const matchedChildAgentIds = notificationChildIds.filter((notifChildId) =>
    dispatchedChildIds.some((dispatchedId) => matchesChildId(dispatchedId, notifChildId)),
  );
  if (matchedChildAgentIds.length === 0) {
    return { eligible: false, reason: "no_same_turn_dispatched_child_match" };
  }

  return {
    eligible: true,
    openScheduleCallIds,
    matchedChildAgentIds,
    tailFingerprint: computeTailFingerprint(currentTurnEntries),
  };
}
