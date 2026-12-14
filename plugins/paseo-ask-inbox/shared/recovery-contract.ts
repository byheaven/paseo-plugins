import { z } from "zod";

// Shared metadata contract between paseo-smart-router (writer) and paseo-ask-inbox (reader).
// Legacy ask-inbox.* keys are still recognized so hosts mid-upgrade stay suppressed cleanly.
export const SMART_ROUTER_AUTO_RESUME_METADATA_KEY = "smart-router.autoResume";
export const LEGACY_AUTO_RESUME_METADATA_KEY = "ask-inbox.autoResume";

export const SMART_ROUTER_ERROR_RETRY_METADATA_KEY = "smart-router.errorRetry";
export const LEGACY_ERROR_RETRY_METADATA_KEY = "ask-inbox.errorRetry";
export const SMART_ROUTER_RECOVERY_CLAIM_METADATA_KEY = "smart-router.recoveryClaim";

export const ERROR_RETRY_WARN_DISK_BYTES = 1024 * 1024 * 1024;

const RECOVERY_MESSAGE_PREFIXES = [
  "smart-router:auto-resume:",
  "smart-router:route-failover:",
  "smart-router:error-retry:",
  "smart-router:pi-fallback:",
  "smart-router:bot-switch:",
  "ask-inbox:auto-resume:",
  "ask-inbox:error-retry:",
  "ask-inbox:pi-fallback:",
  "ask-inbox:bot-switch:",
] as const;

export const errorRetryCategorySchema = z.enum([
  "process_exit",
  "transport_disconnect",
  "upstream_transient",
  "empty_turn",
  "low_disk",
  "side_effect_blocked",
  "non_retryable",
  "unknown",
]);

export type ErrorRetryCategory = z.output<typeof errorRetryCategorySchema>;

export const errorRetryDispositionSchema = z.enum([
  "exhausted",
  "low_disk",
  "side_effect_blocked",
  "non_retryable",
  "handoff_failed",
]);

export type ErrorRetryDisposition = z.output<typeof errorRetryDispositionSchema>;

export const errorRetryAttemptSchema = z.object({
  attempt: z.number().int().min(0).max(10),
  at: z.string().min(1).max(64),
  error: z.string().min(1).max(400),
});

export type ErrorRetryAttemptRecord = z.output<typeof errorRetryAttemptSchema>;

export const errorRetrySummarySchema = z.object({
  disposition: errorRetryDispositionSchema,
  category: errorRetryCategorySchema,
  attempts: z.number().int().min(0).max(10),
  maxAttempts: z.number().int().min(1).max(10),
  blockedTool: z.string().max(160).nullable().optional(),
  diskFreeBytes: z.number().nonnegative().nullable().optional(),
  history: z.array(errorRetryAttemptSchema).max(6).default([]),
});

export type ErrorRetrySummary = z.output<typeof errorRetrySummarySchema>;

export function parseErrorRetrySummary(raw: unknown): ErrorRetrySummary | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const parsed = errorRetrySummarySchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

function isActiveJobRecord(raw: unknown): boolean {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const obj = raw as Record<string, unknown>;
  const jobId = typeof obj.jobId === "string" ? obj.jobId.trim() : "";
  const status = typeof obj.status === "string" ? obj.status.trim() : "";
  return jobId.length > 0 && status.length > 0;
}

export function hasActiveAutoResumeMetadata(
  metadata: Readonly<Record<string, unknown>> | null | undefined,
): boolean {
  if (!metadata) return false;
  return (
    isActiveJobRecord(metadata[SMART_ROUTER_AUTO_RESUME_METADATA_KEY]) ||
    isActiveJobRecord(metadata[LEGACY_AUTO_RESUME_METADATA_KEY])
  );
}

export function hasActiveErrorRetryMetadata(
  metadata: Readonly<Record<string, unknown>> | null | undefined,
): boolean {
  if (!metadata) return false;
  return (
    isActiveJobRecord(metadata[SMART_ROUTER_ERROR_RETRY_METADATA_KEY]) ||
    isActiveJobRecord(metadata[LEGACY_ERROR_RETRY_METADATA_KEY])
  );
}

export function hasActiveRecoveryMetadata(
  metadata: Readonly<Record<string, unknown>> | null | undefined,
): boolean {
  return hasActiveAutoResumeMetadata(metadata) || hasActiveErrorRetryMetadata(metadata);
}

export function hasActiveRecoveryClaim(
  metadata: Readonly<Record<string, unknown>> | null | undefined,
  nowMs = Date.now(),
): boolean {
  const raw = metadata?.[SMART_ROUTER_RECOVERY_CLAIM_METADATA_KEY];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const obj = raw as Record<string, unknown>;
  const expiresMs = typeof obj.expiresAt === "string" ? Date.parse(obj.expiresAt) : Number.NaN;
  if (Number.isFinite(expiresMs)) {
    return expiresMs > nowMs;
  }
  const claimedMs = typeof obj.claimedAt === "string" ? Date.parse(obj.claimedAt) : Number.NaN;
  return Number.isFinite(claimedMs) && nowMs - claimedMs < 30_000;
}

export function isRecoverySyntheticMessageId(value: string | null | undefined): boolean {
  if (typeof value !== "string" || !value) return false;
  return RECOVERY_MESSAGE_PREFIXES.some((prefix) => value.startsWith(prefix));
}

export function formatErrorRetryCategoryLabel(category: ErrorRetryCategory): string {
  switch (category) {
    case "process_exit":
      return "进程异常退出";
    case "transport_disconnect":
      return "连接或管道断开";
    case "upstream_transient":
      return "上游瞬时故障";
    case "empty_turn":
      return "静默空回合";
    case "low_disk":
      return "宿主机磁盘空间不足";
    case "side_effect_blocked":
      return "存在未落盘高风险操作";
    case "non_retryable":
      return "不可自动重试错误";
    default:
      return "未分类错误";
  }
}

export function formatDiskBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "未知";
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${Math.round(bytes / (1024 * 1024))} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

export function formatWallClock(tsMs: number): string {
  const date = new Date(tsMs);
  if (!Number.isFinite(date.getTime())) return "";
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}
