import { z } from "zod";
import { hasGuardLabel, isEnabledFlag } from "./label-guards";

export const STREAM_GUARD_TIMELINE_KIND = "stream-guard";
export const STREAM_GUARD_OPT_OUT_METADATA_KEY = "smart-router.disableStreamGuard";
export const STREAM_GUARD_OPT_OUT_LABEL_KEY = "smart-router.disable-stream-guard";
export const STREAM_GUARD_LAST_TRIP_METADATA_KEY = "smart-router.streamGuardLastTrip";

export const STREAM_GUARD_RECOVERY_SUPPRESS_WINDOW_MS = 15 * 60_000;

export const streamGuardRuleSchema = z.enum([
  "role_tag_system_preamble",
  "role_tag_system_message",
  "role_tag_user_request_turn",
  "role_tag_user_request_envelope",
  "role_tag_user_request_metadata_tail",
  "role_tag_additional_metadata",
  "role_tag_paseo_message",
  "role_tag_chat_token",
  "exact_micro_loop",
  "exact_block_loop",
  "template_block_loop",
  "numbered_prose_loop",
  "tail_collapse",
]);

export type StreamGuardRule = z.output<typeof streamGuardRuleSchema>;

export const streamGuardStreamKindSchema = z.enum(["assistant_message", "reasoning"]);
export type StreamGuardStreamKind = z.output<typeof streamGuardStreamKindSchema>;

export const streamGuardTripStatusSchema = z.enum([
  "canceling",
  "canceled",
  "completed_before_cancel",
  "cancel_failed",
  "unknown",
]);

export type StreamGuardTripStatus = z.output<typeof streamGuardTripStatusSchema>;

export const streamGuardTimelineDataSchema = z.object({
  rule: streamGuardRuleSchema,
  streamKind: streamGuardStreamKindSchema,
  summary: z.string().min(1).max(240),
  detail: z.string().min(1).max(600),
});

export type StreamGuardTimelineData = z.output<typeof streamGuardTimelineDataSchema>;

export const streamGuardLastTripMetadataSchema = z.object({
  turnId: z.string().min(1).max(256).nullable(),
  rule: streamGuardRuleSchema,
  streamKind: streamGuardStreamKindSchema,
  status: streamGuardTripStatusSchema,
  occurredAt: z.string().min(1).max(64),
  observedChars: z.number().int().min(0),
});

export type StreamGuardLastTripMetadata = z.output<typeof streamGuardLastTripMetadataSchema>;

export function parseStreamGuardLastTripMetadata(raw: unknown): StreamGuardLastTripMetadata | null {
  const parsed = streamGuardLastTripMetadataSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

type OptOutBag = Readonly<Record<string, unknown>> | null | undefined;

export function isStreamGuardOptedOut(input: {
  labels?: OptOutBag;
  metadata?: OptOutBag;
}): boolean {
  const { labels, metadata } = input;
  return [STREAM_GUARD_OPT_OUT_LABEL_KEY, STREAM_GUARD_OPT_OUT_METADATA_KEY].some(
    (key) => isEnabledFlag(metadata?.[key]) || hasGuardLabel(labels, key, isEnabledFlag),
  );
}

export function isRoleLeakRule(rule: StreamGuardRule): boolean {
  return rule.startsWith("role_tag_");
}

export function isTripRecordSuppressingTurn(
  record: Pick<StreamGuardLastTripMetadata, "turnId" | "status" | "occurredAt"> | null | undefined,
  turnId: string | null | undefined,
  referenceMs: number,
  lastUserMessageAt?: string | null,
): boolean {
  if (!record) return false;
  if (record.status === "completed_before_cancel") return false;
  if (turnId && record.turnId) {
    return record.turnId === turnId;
  }
  const trippedMs = Date.parse(record.occurredAt);
  if (!Number.isFinite(trippedMs)) return false;
  // A user message sent strictly after the tripped turn indicates a newer turn.
  if (typeof lastUserMessageAt === "string" && lastUserMessageAt.length > 0) {
    const lastUserMs = Date.parse(lastUserMessageAt);
    if (Number.isFinite(lastUserMs) && lastUserMs > trippedMs) {
      return false;
    }
  }
  return (
    referenceMs >= trippedMs - 5_000 &&
    referenceMs - trippedMs <= STREAM_GUARD_RECOVERY_SUPPRESS_WINDOW_MS
  );
}

export function isTurnSuppressedByStreamGuard(
  metadata: Readonly<Record<string, unknown>> | null | undefined,
  turnId: string | null | undefined,
  referenceMs: number,
  lastUserMessageAt?: string | null,
): boolean {
  const record = parseStreamGuardLastTripMetadata(metadata?.[STREAM_GUARD_LAST_TRIP_METADATA_KEY]);
  return isTripRecordSuppressingTurn(record, turnId, referenceMs, lastUserMessageAt);
}

export interface StreamGuardDetectionDetail {
  readonly rule: StreamGuardRule;
  readonly streamKind: StreamGuardStreamKind;
  readonly observedChars: number;
  readonly period?: number;
  readonly repetitions?: number;
  readonly span?: number;
  readonly compressionRatio?: number;
}

export function formatStreamGuardNotice(
  hit: StreamGuardDetectionDetail,
  status: StreamGuardTripStatus = "canceled",
  options?: { readonly suppressionPersisted?: boolean },
): StreamGuardTimelineData {
  const isLeak = isRoleLeakRule(hit.rule);
  const streamLabel = hit.streamKind === "reasoning" ? "思考流" : "回复流";
  const prefix =
    status === "cancel_failed"
      ? "检测到失控输出，但自动中止请求失败"
      : "已自动熔断本轮输出";
  const cause = isLeak
    ? "检测到未转义的系统/角色消息标签泄露"
    : `检测到${streamLabel}持续复读循环`;
  const summary = `${prefix}：${cause}`;

  const metrics: string[] = [];
  if (typeof hit.repetitions === "number" && typeof hit.period === "number") {
    metrics.push(`约 ${hit.repetitions.toFixed(1)} 次连续重复（单元 ${hit.period} 字符）`);
  } else if (typeof hit.span === "number") {
    metrics.push(`连续重复片段 ${hit.span} 字符`);
  }
  if (typeof hit.compressionRatio === "number") {
    metrics.push(`尾部压缩比 ${(hit.compressionRatio * 100).toFixed(1)}%`);
  }
  const metricNote = metrics.length > 0 ? `（${metrics.join("，")}）` : "";
  const persistNote =
    options?.suppressionPersisted === false
      ? "自动重试抑制记录未能持久化（重启后可能失效），请留意后续状态；"
      : "已阻止自动重试以止损额度；";
  const actionHint =
    status === "cancel_failed"
      ? `${persistNote}请手动停止该回合，并在上下文过长时执行 /compact 或开启新会话。`
      : `${persistNote}若该会话上下文过长，建议先 /compact 或新开会话。若有排队消息，Paseo 已暂挂，确认后可手动恢复。`;
  return {
    rule: hit.rule,
    streamKind: hit.streamKind,
    summary,
    detail: `${cause}${metricNote}。${actionHint}`,
  };
}
