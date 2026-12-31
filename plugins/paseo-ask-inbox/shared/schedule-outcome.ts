import { z } from "zod";
import { isSystemEnvelope } from "./question-parser";
import { isNoReplyText } from "./report-blocks";

export const SCHEDULE_OUTCOME_METADATA_KEY = "ask-inbox.scheduleOutcome";
export const SCHEDULE_OUTCOME_TOOL_NAME = "set_schedule_outcome";
export const SCHEDULE_RUN_LABEL_KEY = "paseo.schedule-run";

export const scheduleOutcomeKindSchema = z.enum(["noop", "report", "needs_human"]);
export type ScheduleOutcomeKind = z.output<typeof scheduleOutcomeKindSchema>;

export const scheduleOutcomeInputSchema = z.object({
  outcome: scheduleOutcomeKindSchema,
  reason: z.string().trim().max(240).optional(),
});
export type ScheduleOutcomeInput = z.output<typeof scheduleOutcomeInputSchema>;

export const scheduleOutcomeRecordSchema = z.object({
  outcome: scheduleOutcomeKindSchema,
  reason: z.string().max(240).optional(),
  scheduleRunId: z.string().min(1).max(160),
  turnId: z.string().min(1).max(160).nullable().optional(),
  recordedAt: z.string().min(1).max(64),
});
export type ScheduleOutcomeRecord = z.output<typeof scheduleOutcomeRecordSchema>;

export interface ScheduleOutcomeAgentLike {
  readonly labels?: Readonly<Record<string, string>> | null;
  readonly metadata?: Readonly<Record<string, unknown>> | null;
}

export type ResolvedScheduleOutcome =
  | {
      readonly kind: "noop" | "report" | "needs_human" | "empty";
      readonly source: "structured" | "text";
      readonly record?: ScheduleOutcomeRecord;
    };

export function parseScheduleOutcomeMetadata(raw: unknown): ScheduleOutcomeRecord | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const parsed = scheduleOutcomeRecordSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

/**
 * Returns the recorded outcome only when it matches the agent's bound schedule run and,
 * when both turn IDs are known, the current turn ID.
 */
export function getVerifiedScheduleOutcome(
  agent: ScheduleOutcomeAgentLike | null | undefined,
  turnId?: string | null,
): ScheduleOutcomeRecord | null {
  if (!agent) return null;
  const scheduleRunId = agent.labels?.[SCHEDULE_RUN_LABEL_KEY]?.trim() ?? "";
  if (!scheduleRunId) return null;
  const record = parseScheduleOutcomeMetadata(agent.metadata?.[SCHEDULE_OUTCOME_METADATA_KEY]);
  if (!record || record.scheduleRunId !== scheduleRunId) return null;
  const normalizedTurn = typeof turnId === "string" ? turnId.trim() : "";
  const recordTurn = typeof record.turnId === "string" ? record.turnId.trim() : "";
  if (normalizedTurn && recordTurn && recordTurn !== normalizedTurn) {
    return null;
  }
  return record;
}

function isSubstantiveText(value: string | null | undefined): boolean {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (!trimmed || isSystemEnvelope(trimmed)) return false;
  return !isNoReplyText(trimmed);
}

/**
 * Single decision helper shared by server cleanup, indexer, notifier, bot unread tracking,
 * and client fallback indexing. Structured `noop` can suppress/archive ONLY when both the
 * assistant reply and scheduler run output contain no substantive text; `noop` paired with
 * real prose always surfaces as a report.
 */
export function resolveScheduleOutcome(params: {
  readonly agent?: ScheduleOutcomeAgentLike | null;
  readonly replyText: string | null | undefined;
  readonly runOutput?: string | null;
  readonly turnId?: string | null;
}): ResolvedScheduleOutcome {
  const rawReply = typeof params.replyText === "string" ? params.replyText : "";
  const trimmedReply = rawReply.trim();
  const replyIsEnvelope = Boolean(trimmedReply && isSystemEnvelope(trimmedReply));
  const replyIsNoReply = Boolean(trimmedReply && !replyIsEnvelope && isNoReplyText(trimmedReply));
  const hasSubstantiveReply = Boolean(trimmedReply && !replyIsEnvelope && !replyIsNoReply);
  const hasSubstantiveRunOutput = isSubstantiveText(params.runOutput);
  const verified = getVerifiedScheduleOutcome(params.agent, params.turnId);

  if (verified) {
    if (verified.outcome === "noop") {
      if (!hasSubstantiveReply && !hasSubstantiveRunOutput) {
        return { kind: "noop", source: "structured", record: verified };
      }
      return { kind: "report", source: "text", record: verified };
    }
    if (verified.outcome === "needs_human") {
      return { kind: "needs_human", source: "structured", record: verified };
    }
    if (verified.outcome === "report") {
      return hasSubstantiveReply
        ? { kind: "report", source: "structured", record: verified }
        : { kind: "empty", source: "structured", record: verified };
    }
  }

  if (!trimmedReply || replyIsEnvelope) {
    return { kind: "empty", source: "text" };
  }
  if (replyIsNoReply) {
    return { kind: "noop", source: "text" };
  }
  return { kind: "report", source: "text" };
}
