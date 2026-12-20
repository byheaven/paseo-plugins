import { isOmpUltra, matchesUsage, ultraMonthlyWindow } from "./omp-quota";
import { z } from "zod";
import { isHiddenHelperAgent, residentBot } from "./bot-identity";
import { isCyberPolicyErrorCode, isCyberPolicyErrorText } from "./cyber-policy-failover";
import {
  AUTO_RESUME_MESSAGE_PREFIX,
  AUTO_RESUME_METADATA_KEY,
  BOT_SWITCH_MESSAGE_PREFIX,
  LEGACY_AUTO_RESUME_MESSAGE_PREFIX,
  LEGACY_AUTO_RESUME_METADATA_KEY,
  LEGACY_BOT_SWITCH_MESSAGE_PREFIX,
  PENDING_CARD_METADATA_KEY,
  ROUTE_FAILOVER_MESSAGE_PREFIX,
  hasPendingAskCard,
} from "./route-metadata";
import {
  isAntigravityFamily,
  isClaudeFamily,
  isCodexFamily,
  type ProviderRuntimeMeta,
} from "./provider-family";
import { isCreditsBurnReportFresh, selectPoolWindows } from "./routing-engine";
import {
  getCodexCreditsRemaining,
  hasConflictingUsageReports,
  isAntigravityProvider,
  isPaidSubscriptionPlanReport,
  isPartnerModel,
  isProtectedPaidCreditsReport,
  type NormalizedUsageReport,
  type NormalizedUsageWindow,
} from "./usage-types";

export {
  AUTO_RESUME_METADATA_KEY,
  LEGACY_AUTO_RESUME_METADATA_KEY,
  AUTO_RESUME_MESSAGE_PREFIX,
  ROUTE_FAILOVER_MESSAGE_PREFIX,
  BOT_SWITCH_MESSAGE_PREFIX,
};

export const AUTO_RESUME_WAIT_THRESHOLD_MS = 5 * 3_600_000;
export const AUTO_RESUME_DELEGATE_TIMEOUT_MS = 15 * 60_000;
export const AUTO_RESUME_MAX_ATTEMPTS = 3;
export const AUTO_RESUME_MAX_VERIFY_CHECKS = 6;
export const AUTO_RESUME_GRACE_MS = 2 * 60_000;
export const AUTO_RESUME_MIN_DELAY_MS = 60_000;
export const AUTO_RESUME_SAME_STOP_MS = 30 * 60_000;
export const AUTO_RESUME_MAX_HORIZON_MS = 7 * 24 * 3_600_000 + 3_600_000;
export const AUTO_RESUME_TRANSIENT_BACKOFF_MS = [3, 10, 25].map((m) => m * 60_000);
export const AUTO_RESUME_VERIFY_BACKOFF_MS = [10, 20, 30].map((m) => m * 60_000);

export const AUTO_RESUME_DEFAULT_PROMPT =
  "刚才因模型配额限额暂停，现在额度已重置。请基于当前上下文与磁盘最新状态继续完成未完工作，不要重复已完成的操作。";

export const autoResumeStatusSchema = z.enum(["waiting", "verifying", "resuming"]);
export type AutoResumeStatus = z.output<typeof autoResumeStatusSchema>;

export const autoResumeModeSchema = z.enum(["wait", "delegated"]);
export type AutoResumeMode = z.output<typeof autoResumeModeSchema>;

export const autoResumeStateSchema = z.object({
  jobId: z.string().min(1).max(96),
  stopTurnId: z.string().optional(),
  runtimeModel: z.string().nullable().optional(),
  mode: autoResumeModeSchema.default("wait"),
  provider: z.string().min(1).max(96),
  model: z.string().max(128).nullable(),
  windowId: z.string().max(96).nullable(),
  windowLabel: z.string().max(120).nullable(),
  reasonMessage: z.string().min(1).max(600),
  stoppedAt: z.string().min(1).max(64),
  dueAt: z.string().min(1).max(64),
  resetAt: z.string().max(64).nullable(),
  baseline: z.string().max(64).nullable(),
  attempts: z.number().int().min(0).max(10),
  maxAttempts: z.number().int().min(1).max(10),
  verifyChecks: z.number().int().min(0).max(20),
  lastSentAt: z.string().max(64).nullable(),
  status: autoResumeStatusSchema,
  statusNote: z.string().max(240).nullable(),
  delegatedBot: z.string().max(64).nullable().default(null),
});

export type AutoResumeState = z.output<typeof autoResumeStateSchema>;

export const trackedAutoResumeSchema = z.object({
  agentId: z.string().min(1).max(128),
  workspaceId: z.string().max(128).nullable(),
  title: z.string().max(160),
  state: autoResumeStateSchema,
});

export type TrackedAutoResumeEntry = z.output<typeof trackedAutoResumeSchema>;

export const autoResumeSnapshotSchema = z.object({
  entries: z.array(trackedAutoResumeSchema),
});

export type AutoResumeSnapshot = z.output<typeof autoResumeSnapshotSchema>;

export interface DetectedLimitStop {
  message: string;
  resetAtMs: number | null;
  structured: boolean;
  transient: boolean;
}

export type EligibilityVerdict =
  | { eligible: true }
  | {
      eligible: false;
      reason: "archived" | "hidden_helper" | "bot" | "background" | "subagent" | "pending_user";
    };

export type UsageReadiness =
  | { status: "ready"; windowLabel: string | null; usingCreditsBurn?: boolean }
  | { status: "exhausted"; windowId: string; windowLabel: string; resetsAtMs: number | null }
  | { status: "blocked"; reason: "protected_credits"; detail: string }
  | { status: "unverifiable"; detail: string };

const STRUCTURED_LIMIT_CODES = new Set([
  "rate_limit",
  "rate_limit_exceeded",
  "rate_limit_error",
  "usage_limit_reached",
  "usage_limit_exceeded",
  "resource_exhausted",
]);

const NON_LIMIT_CODES =
  /insufficient_quota|credit_balance_exhausted|billing_error|payment_required|context_length_exceeded|invalid_api_key/i;

const NON_LIMIT_PATTERNS = [
  /context[ _-](?:length|window|size)/i,
  /(?:prompt|input) is too long/i,
  /maximum context/i,
  /too many (?:input )?tokens/i,
  /insufficient[_ ]quota/i,
  /credit[_ ]balance/i,
  /payment[_ ]required/i,
  /\bbilling\b/i,
  /prepaid|prepay|insufficient (?:funds|credits)/i,
  /invalid[_ ]api[_ ]key|unauthorized|authentication failed/i,
];

const RENEWABLE_LIMIT_PATTERNS = [
  /you(?:'|’)?ve (?:hit|reached) your (?:usage |session |weekly |daily |5-hour |five-hour )?limit/i,
  /you have (?:hit|reached) your (?:usage |session |weekly |daily |5-hour |five-hour )?limit/i,
  /you have exhausted your capacity/i,
  /(?:usage|session|5-hour|five-hour|weekly|daily|rate) limit\b[\s\S]{0,24}\b(?:reached|exceeded|hit)/i,
  /usage_limit_(?:reached|exceeded)/i,
  /rate_limit_(?:exceeded|error)/i,
  /quota (?:has been )?(?:reached|exceeded|exhausted)/i,
  /quota will reset/i,
  /monthly google ai ultra allowance|allowance in third-party apps/i,
  /resource[_ ]exhausted/i,
  /too many requests/i,
  /\bhttp\s*429\b|\bstatus\s*429\b|\berror\s*429\b/i,
];

const SUBSCRIPTION_LIMIT_PATTERNS = [
  /you(?:'|’)?ve (?:hit|reached) your/i,
  /you have (?:hit|reached) your/i,
  /you have exhausted your capacity/i,
  /(?:usage|session|5-hour|five-hour|weekly|daily) limit/i,
  /usage_limit_(?:reached|exceeded)/i,
  /quota (?:has been )?(?:reached|exceeded|exhausted)/i,
  /quota will reset/i,
  /monthly google ai ultra allowance|allowance in third-party apps/i,
  /resource[_ ]exhausted/i,
];

const QUOTED_PROSE_PATTERN = /```|~~~|^\s*>|^\s{4,}\S|`/m;
const MAX_ASSISTANT_NOTICE_CHARS = 500;
const MAX_ERROR_NOTICE_CHARS = 1200;

export function parseAutoResumeState(raw: unknown): AutoResumeState | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const parsed = autoResumeStateSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

export function readAgentAutoResumeState(
  metadata: Readonly<Record<string, unknown>> | null | undefined,
): AutoResumeState | null {
  if (!metadata) return null;
  return (
    parseAutoResumeState(metadata[AUTO_RESUME_METADATA_KEY]) ??
    parseAutoResumeState(metadata[LEGACY_AUTO_RESUME_METADATA_KEY])
  );
}

export function isAutoResumeMessageId(messageId: string | null | undefined): boolean {
  return (
    typeof messageId === "string" &&
    (messageId.startsWith(AUTO_RESUME_MESSAGE_PREFIX) ||
      messageId.startsWith(LEGACY_AUTO_RESUME_MESSAGE_PREFIX) ||
      messageId.startsWith(ROUTE_FAILOVER_MESSAGE_PREFIX) ||
      messageId.startsWith(BOT_SWITCH_MESSAGE_PREFIX) ||
      messageId.startsWith(LEGACY_BOT_SWITCH_MESSAGE_PREFIX))
  );
}

export function buildAutoResumeMessageId(jobId: string, attempt: number): string {
  return `${AUTO_RESUME_MESSAGE_PREFIX}${jobId}:${attempt}`;
}

export function computeStaggerMs(agentId: string): number {
  let hash = 2166136261;
  for (let i = 0; i < agentId.length; i += 1) {
    hash ^= agentId.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0) % 30_000;
}

export function shouldWaitForReset(
  resetAtMs: number | null,
  nowMs: number,
  thresholdMs = AUTO_RESUME_WAIT_THRESHOLD_MS,
): boolean {
  if (resetAtMs === null) return false;
  const delta = resetAtMs - nowMs;
  return delta > 0 && delta < thresholdMs;
}

export function parseResetInstant(text: string, nowMs: number): number | null {
  const clamp = (ms: number): number | null => {
    if (!Number.isFinite(ms)) return null;
    if (ms <= nowMs || ms > nowMs + AUTO_RESUME_MAX_HORIZON_MS) return null;
    return ms;
  };

  const isoMatch = text.match(/\b(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2}))\b/);
  if (isoMatch) {
    const parsed = clamp(Date.parse(isoMatch[1]!));
    if (parsed !== null) return parsed;
  }

  const epochMatch = text.match(/\|(\d{10,13})\b/);
  if (epochMatch) {
    const num = Number(epochMatch[1]);
    const parsed = clamp(num < 1e12 ? num * 1000 : num);
    if (parsed !== null) return parsed;
  }

  const compoundMatch = text.match(
    /(?:reset(?:s)?|try again|retry|available)\s+(?:in|after)\s+(?:(\d+)\s*d(?:ays?)?\s*)?(?:(\d+)\s*h(?:ours?|rs?)?\s*)?(?:(\d+)\s*m(?:in(?:ute)?s?)?\s*)?(?:(\d+)\s*s(?:ec(?:ond)?s?)?)?\b/i,
  );
  if (compoundMatch && (compoundMatch[1] || compoundMatch[2] || compoundMatch[3] || compoundMatch[4])) {
    const days = Number(compoundMatch[1] ?? 0);
    const hours = Number(compoundMatch[2] ?? 0);
    const mins = Number(compoundMatch[3] ?? 0);
    const secs = Number(compoundMatch[4] ?? 0);
    const deltaMs = (((days * 24 + hours) * 60 + mins) * 60 + secs) * 1000;
    const parsed = clamp(nowMs + deltaMs);
    if (parsed !== null) return parsed;
  }

  const decimalRelMatch = text.match(
    /(?:reset(?:s)?|try again|retry|available)\s+(?:in|after)\s+(\d+(?:\.\d+)?)\s*(s|sec(?:ond)?s?|m|min(?:ute)?s?|h|hr|hours?)\b/i,
  );
  if (decimalRelMatch) {
    const amount = Number(decimalRelMatch[1]);
    const unit = decimalRelMatch[2]!.toLowerCase();
    const factor = unit.startsWith("h") ? 3_600_000 : unit.startsWith("m") ? 60_000 : 1000;
    const parsed = clamp(nowMs + Math.round(amount * factor));
    if (parsed !== null) return parsed;
  }

  const wallMatch = text.match(
    /resets?\s+(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)\s*(?:\(([^)]+)\))?/i,
  );
  if (wallMatch) {
    let hour = Number(wallMatch[1]);
    const minute = Number(wallMatch[2] ?? 0);
    const meridiem = wallMatch[3]!.toLowerCase();
    if (hour >= 1 && hour <= 12 && minute >= 0 && minute < 60) {
      if (meridiem === "am" && hour === 12) hour = 0;
      if (meridiem === "pm" && hour !== 12) hour += 12;
      const tz = wallMatch[4]?.trim();
      const candidate = resolveNextWallClockMs(nowMs, hour, minute, tz);
      if (candidate !== null) return clamp(candidate);
    }
  }

  return null;
}

function resolveNextWallClockMs(
  nowMs: number,
  targetHour: number,
  targetMinute: number,
  timeZone?: string,
): number | null {
  try {
    const fmt = new Intl.DateTimeFormat("en-US", {
      timeZone: timeZone || undefined,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    });
    const parts = Object.fromEntries(fmt.formatToParts(new Date(nowMs)).map((p) => [p.type, p.value]));
    const curHour = Number(parts.hour === "24" ? "0" : parts.hour);
    const curMinute = Number(parts.minute);
    const curTotal = curHour * 60 + curMinute;
    const targetTotal = targetHour * 60 + targetMinute;
    const deltaMins = targetTotal > curTotal ? targetTotal - curTotal : 24 * 60 - curTotal + targetTotal;
    return nowMs + deltaMins * 60_000;
  } catch {
    return null;
  }
}

function matchesLimitText(text: string, maxChars: number, rejectQuoted: boolean): boolean {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > maxChars) return false;
  if (rejectQuoted && QUOTED_PROSE_PATTERN.test(trimmed)) return false;
  if (NON_LIMIT_PATTERNS.some((pattern) => pattern.test(trimmed))) return false;
  return RENEWABLE_LIMIT_PATTERNS.some((pattern) => pattern.test(trimmed));
}

export function detectRateLimitStop(input: {
  outcome:
    | { kind: "completed" }
    | { kind: "failed"; error?: { message?: string; code?: string } | null }
    | { kind: "canceled"; reason?: string };
  errorMessages: readonly string[];
  closingAssistantText: string;
  nowMs: number;
}): DetectedLimitStop | null {
  if (input.outcome.kind === "canceled") return null;
  if (input.errorMessages.some((errText) => isCyberPolicyErrorText(errText))) return null;

  if (input.outcome.kind === "failed") {
    const code = (input.outcome.error?.code ?? "").trim();
    const message = (input.outcome.error?.message ?? "").trim();
    if (isCyberPolicyErrorCode(code) || isCyberPolicyErrorText(message)) return null;
    if (code && NON_LIMIT_CODES.test(code)) return null;
    if (message && NON_LIMIT_PATTERNS.some((pattern) => pattern.test(message))) return null;

    if (code && STRUCTURED_LIMIT_CODES.has(code.toLowerCase())) {
      const display = message || code;
      const resetAtMs = parseResetInstant(display, input.nowMs);
      const isSub =
        resetAtMs !== null ||
        SUBSCRIPTION_LIMIT_PATTERNS.some((pattern) => pattern.test(display)) ||
        /usage_limit|resource_exhausted/i.test(code);
      return {
        message: display.slice(0, 600),
        resetAtMs,
        structured: true,
        transient: !isSub,
      };
    }

    if (message && matchesLimitText(message, MAX_ERROR_NOTICE_CHARS, false)) {
      const resetAtMs = parseResetInstant(message, input.nowMs);
      const isSub =
        resetAtMs !== null || SUBSCRIPTION_LIMIT_PATTERNS.some((pattern) => pattern.test(message));
      return {
        message: message.slice(0, 600),
        resetAtMs,
        structured: true,
        transient: !isSub,
      };
    }
  }

  for (const errText of input.errorMessages) {
    if (matchesLimitText(errText, MAX_ERROR_NOTICE_CHARS, false)) {
      const resetAtMs = parseResetInstant(errText, input.nowMs);
      const isSub =
        resetAtMs !== null || SUBSCRIPTION_LIMIT_PATTERNS.some((pattern) => pattern.test(errText));
      return {
        message: errText.trim().slice(0, 600),
        resetAtMs,
        structured: true,
        transient: !isSub,
      };
    }
  }

  const closing = input.closingAssistantText.trim();
  if (closing && matchesLimitText(closing, MAX_ASSISTANT_NOTICE_CHARS, true)) {
    const resetAtMs = parseResetInstant(closing, input.nowMs);
    const isSub =
      resetAtMs !== null || SUBSCRIPTION_LIMIT_PATTERNS.some((pattern) => pattern.test(closing));
    return {
      message: closing.slice(0, 600),
      resetAtMs,
      structured: false,
      transient: !isSub,
    };
  }

  return null;
}

export function checkAgentEligibility(input: {
  agent: {
    provider: string;
    cwd?: string | null;
    background?: boolean;
    internal?: boolean;
    archivedAt?: string | null;
    parentAgentId?: string | null;
    pendingPermissions?: readonly unknown[];
    attentionReason?: string | null;
    metadata?: Record<string, unknown> | null;
    labels?: Readonly<Record<string, string>> | null;
  };
  workspaceBackground: boolean;
}): EligibilityVerdict {
  const { agent, workspaceBackground } = input;
  if (agent.archivedAt) return { eligible: false, reason: "archived" };
  if (isHiddenHelperAgent(agent)) return { eligible: false, reason: "hidden_helper" };
  if (residentBot(agent)) return { eligible: false, reason: "bot" };
  if (agent.background === true || workspaceBackground) {
    return { eligible: false, reason: "background" };
  }
  if (agent.parentAgentId) {
    return { eligible: false, reason: "subagent" };
  }
  if (
    (agent.pendingPermissions && agent.pendingPermissions.length > 0) ||
    agent.attentionReason === "permission" ||
    hasPendingAskCard(agent.metadata?.[PENDING_CARD_METADATA_KEY])
  ) {
    return { eligible: false, reason: "pending_user" };
  }
  return { eligible: true };
}

export function selectApplicableWindows(
  provider: string,
  model: string | null | undefined,
  windows: readonly NormalizedUsageWindow[],
  providerMeta?: ReadonlyMap<string, ProviderRuntimeMeta> | readonly ProviderRuntimeMeta[] | null,
): NormalizedUsageWindow[] {
  if (windows.length === 0) return [];

  if (isAntigravityProvider(provider) || isAntigravityFamily(provider, providerMeta)) {
    const targetPrefix = isPartnerModel(model) ? "3p-" : "gemini-";
    const matched = windows.filter((w) => w.id.toLowerCase().startsWith(targetPrefix));
    return matched.length > 0 ? matched : windows.slice();
  }

  if (isClaudeFamily(provider, providerMeta)) {
    const modelLower = (model ?? "").toLowerCase();
    const matched = windows.filter((w) => {
      const id = w.id.toLowerCase();
      if (
        id === "five_hour" ||
        id === "5h" ||
        id === "session" ||
        id === "weekly" ||
        id === "seven_day"
      ) {
        return true;
      }
      if (id.startsWith("seven_day_")) {
        const suffix = id.slice("seven_day_".length);
        return modelLower.length > 0 && modelLower.includes(suffix);
      }
      if (id.startsWith("weekly_model_")) {
        const suffix = id.slice("weekly_model_".length);
        return modelLower.length > 0 && modelLower.includes(suffix);
      }
      return false;
    });
    return matched.length > 0 ? matched : windows.slice();
  }

  return windows.slice();
}

function resolveUsedPct(window: NormalizedUsageWindow): number | null {
  if (typeof window.usedPct === "number" && Number.isFinite(window.usedPct)) {
    return window.usedPct;
  }
  if (typeof window.remainingPct === "number" && Number.isFinite(window.remainingPct)) {
    return 100 - window.remainingPct;
  }
  return null;
}

function parseFutureResetMs(resetsAt: string | null, nowMs: number): number | null {
  if (!resetsAt) return null;
  const ms = Date.parse(resetsAt);
  if (!Number.isFinite(ms)) return null;
  if (ms <= nowMs || ms > nowMs + AUTO_RESUME_MAX_HORIZON_MS) return null;
  return ms;
}

export function evaluateUsageReadiness(input: {
  provider: string;
  model: string | null | undefined;
  reports: readonly NormalizedUsageReport[];
  nowMs: number;
  providerMeta?: ReadonlyMap<string, ProviderRuntimeMeta> | readonly ProviderRuntimeMeta[] | null;
  weeklyCutoffPct?: number;
  sessionCutoffPct?: number;
  excludeFreePlans?: boolean;
  allowCreditsBurn?: boolean;
  knownProtectedProviders?: ReadonlySet<string> | null;
  knownCreditsProviders?: ReadonlySet<string> | null;
  creditsBurnStale?: boolean;
  snapshotFetchedAtMs?: number | null;
  creditsBurnFreshTtlMs?: number;
}): UsageReadiness {
  const { provider, model, reports, nowMs, providerMeta } = input;
  const excludeFree = input.excludeFreePlans !== false;
  const isCodex = isCodexFamily(provider, providerMeta);
  const matching = reports.filter((r) => matchesUsage(r, provider, model));
  const monthly = isOmpUltra(provider, model) && ultraMonthlyWindow(matching, nowMs);
  if (monthly && monthly.exhausted) {
    return { status: "exhausted", windowId: "monthly", windowLabel: "Google AI Ultra monthly", resetsAtMs: monthly.reset };
  }

  if (
    excludeFree &&
    isCodex &&
    (matching.some((r) => isProtectedPaidCreditsReport(r)) ||
      Boolean(input.knownProtectedProviders?.has(provider)))
  ) {
    return {
      status: "blocked",
      reason: "protected_credits",
      detail: "检测到 Free 计划或受保护 credits 账户，跳过自动续跑以防误扣",
    };
  }

  if (hasConflictingUsageReports(matching)) {
    return {
      status: "unverifiable",
      detail: `检测到多条冲突的 ${provider} 配额来源，暂不自动续跑`,
    };
  }

  const report = matching[0];
  if (!report || report.status !== "available") {
    return {
      status: "unverifiable",
      detail: `未能读取 ${provider} 实时配额`,
    };
  }

  const applicable = selectApplicableWindows(provider, model, report.windows, providerMeta);
  const measured = applicable
    .map((window) => ({ window, usedPct: resolveUsedPct(window) }))
    .filter((entry): entry is { window: NormalizedUsageWindow; usedPct: number } => entry.usedPct !== null);

  if (measured.length === 0) {
    return {
      status: "unverifiable",
      detail: `${provider} 未返回可判定的配额窗口`,
    };
  }

  const creditsRemaining = isCodex ? getCodexCreditsRemaining(report) : null;
  const allowCreditsBurn = input.allowCreditsBurn === true;
  const creditsFresh = isCreditsBurnReportFresh({
    report,
    nowMs,
    creditsBurnStale: input.creditsBurnStale,
    snapshotFetchedAtMs: input.snapshotFetchedAtMs,
    freshTtlMs: input.creditsBurnFreshTtlMs,
  });
  const canBurnCreditsNow =
    isCodex &&
    allowCreditsBurn &&
    creditsFresh &&
    isPaidSubscriptionPlanReport(report) &&
    !isProtectedPaidCreditsReport(report) &&
    creditsRemaining !== null &&
    creditsRemaining > 0;

  // Paid-subscription credits cutoff protection is decoupled from `excludeFreePlans` and remains
  // active whenever verified positive credits cannot be burned (including when `allowCreditsBurn`
  // is enabled but credits dropped to 0).
  const enforceCutoff =
    isCodex &&
    (creditsRemaining !== null ||
      Boolean(input.knownCreditsProviders?.has(provider)) ||
      allowCreditsBurn);
  const weeklyThreshold = enforceCutoff ? (input.weeklyCutoffPct ?? 95) : 100;
  const sessionThreshold = enforceCutoff ? (input.sessionCutoffPct ?? 95) : 100;

  const exhausted = measured.filter((entry) => {
    const isSession =
      /5h|five_hour|session/i.test(entry.window.id) ||
      ((entry.window.durationSeconds ?? 0) > 0 && (entry.window.durationSeconds ?? 0) < 86_400);
    const threshold = isSession ? sessionThreshold : weeklyThreshold;
    return entry.usedPct >= threshold;
  });
  if (canBurnCreditsNow) {
    const { weekly, session } = selectPoolWindows(provider, model ?? "", report.windows, "codex");
    const usingCreditsBurn =
      (weekly && (resolveUsedPct(weekly) ?? 0) >= weeklyThreshold) ||
      (session && (resolveUsedPct(session) ?? 0) >= sessionThreshold);
    if (usingCreditsBurn) return { status: "ready", windowLabel: "Credits", usingCreditsBurn: true };
  }
  if (exhausted.length > 0 && !canBurnCreditsNow) {
    let chosen = exhausted[0]!;
    let latestResetMs = parseFutureResetMs(chosen.window.resetsAt, nowMs);
    for (const candidate of exhausted.slice(1)) {
      const candidateResetMs = parseFutureResetMs(candidate.window.resetsAt, nowMs);
      if (candidateResetMs !== null && (latestResetMs === null || candidateResetMs > latestResetMs)) {
        chosen = candidate;
        latestResetMs = candidateResetMs;
      }
    }
    return {
      status: "exhausted",
      windowId: chosen.window.id,
      windowLabel: chosen.window.label,
      resetsAtMs: latestResetMs,
    };
  }

  const tightest = measured.slice().sort((a, b) => b.usedPct - a.usedPct)[0]!;
  return {
    status: "ready",
    windowLabel: tightest.window.label,
  };
}

export function formatUsageSummaryLines(reports: readonly NormalizedUsageReport[]): string[] {
  const lines: string[] = [];
  for (const report of reports) {
    if (report.status !== "available") continue;
    const plan = report.planLabel ? ` (${report.planLabel})` : "";
    const windows = report.windows
      .map((w) => {
        const used = resolveUsedPct(w);
        const pct = used !== null ? `${Math.round(used)}% used` : "unknown";
        const reset = w.resetsAt ? ` resets ${w.resetsAt}` : "";
        return `${w.label}: ${pct}${reset}`;
      })
      .join("; ");
    const credits = report.balances
      .filter((b) => typeof b.remaining === "number" && b.remaining > 0)
      .map((b) => `${b.label}=${b.remaining} ${b.unit}`)
      .join(", ");
    const suffix = credits ? ` [balances: ${credits}]` : "";
    lines.push(`- ${report.sourceId}${plan}: ${windows || "no windows"}${suffix}`);
  }
  return lines;
}

export function computeDueAtMs(params: {
  resetAtMs: number | null;
  transient: boolean;
  attempts: number;
  verifyChecks: number;
  verifying: boolean;
  agentId: string;
  nowMs: number;
}): number {
  const { resetAtMs, transient, attempts, verifyChecks, verifying, agentId, nowMs } = params;
  const stagger = computeStaggerMs(agentId);
  if (resetAtMs !== null && resetAtMs > nowMs) {
    return Math.max(nowMs + AUTO_RESUME_MIN_DELAY_MS, resetAtMs + AUTO_RESUME_GRACE_MS + stagger);
  }
  if (verifying) {
    const idx = Math.min(verifyChecks, AUTO_RESUME_VERIFY_BACKOFF_MS.length - 1);
    return nowMs + AUTO_RESUME_VERIFY_BACKOFF_MS[idx]! + stagger;
  }
  if (transient) {
    const idx = Math.min(attempts, AUTO_RESUME_TRANSIENT_BACKOFF_MS.length - 1);
    return nowMs + AUTO_RESUME_TRANSIENT_BACKOFF_MS[idx]! + stagger;
  }
  return nowMs + AUTO_RESUME_VERIFY_BACKOFF_MS[0]! + stagger;
}

export function formatAutoResumeCountdown(dueAtMs: number, nowMs: number): string {
  const diffMs = dueAtMs - nowMs;
  if (diffMs <= 30_000) return "即将检查";
  const mins = Math.ceil(diffMs / 60_000);
  if (mins < 60) return `剩 ${mins} 分钟`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  if (hours < 24) {
    return remMins > 0 ? `剩 ${hours} 小时 ${remMins} 分` : `剩 ${hours} 小时`;
  }
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours > 0 ? `剩 ${days} 天 ${remHours} 小时` : `剩 ${days} 天`;
}

export function formatShortCountdown(dueAtMs: number, nowMs: number): string {
  const diffMs = dueAtMs - nowMs;
  if (diffMs <= 30_000) return "即将";
  const mins = Math.ceil(diffMs / 60_000);
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  if (hours < 24) {
    return remMins > 0 ? `${hours}h${remMins}m` : `${hours}h`;
  }
  return `${Math.floor(hours / 24)}d`;
}

export function formatWallClock(tsMs: number): string {
  const date = new Date(tsMs);
  if (!Number.isFinite(date.getTime())) return "";
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

export function formatBadgeLabel(state: AutoResumeState, nowMs: number): string {
  if (state.mode === "delegated") {
    return state.delegatedBot ? `已交 ${state.delegatedBot} 切模` : "已交 Bot 切模";
  }
  if (state.status === "resuming") return "正在续跑";
  const dueMs = Date.parse(state.dueAt);
  const short = Number.isFinite(dueMs) ? formatShortCountdown(dueMs, nowMs) : "";
  if (state.status === "verifying") return short ? `核验余量 ${short}` : "核验余量";
  return short ? `等重置 ${short}` : "等待重置";
}

export function buildRouteFailoverPrompt(params: {
  routeName: string;
  fromProvider: string;
  fromModel: string | null;
  toProvider: string;
  toModel: string;
  reason: string;
}): string {
  const from = params.fromModel ? `${params.fromProvider}/${params.fromModel}` : params.fromProvider;
  return `[智能路由自动切模] 当前会话所属路由「${params.routeName}」的原模型 ${from} 触及配额限额（${params.reason}），已自动原地切换至同路由健康订阅候选 ${params.toProvider}/${params.toModel} 续跑。请先核对当前上下文与磁盘/仓库最新状态，严格继续未完成步骤，严禁重复已完成的写入或外部副作用。请沿用当前对话语言继续。`;
}
