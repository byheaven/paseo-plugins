import {
  DISPATCH_LABEL_KEYS,
  isDispatchedOrScheduledSession,
  isNativeModeGuardExcludedHelper,
} from "./agent-helpers";
import { hasGuardLabel, isEnabledFlag } from "./label-guards";
import type { ProviderBaseFamily } from "./provider-family";
import {
  CREDITS_BURN_FAST_SUMMARY,
  hasNoCreditsBurnOptOut,
  type CodexFastReason,
} from "./route-metadata";
import {
  DEFAULT_EXPIRING_MIN_REMAINING_PCT,
  DEFAULT_EXPIRING_WINDOW_HOURS,
  parseStrictIsoTzMs,
  type CodexFastPolicyConfig,
  type RoutingPolicyConfig,
} from "./settings";
import {
  isWeeklySubscriptionWindow,
  type NormalizedUsageReport,
  type NormalizedUsageWindow,
} from "./usage-types";

const MIN_HOURS_TO_RESET = 0.25;
const EARLY_RESET_CLOCK_SKEW_GRACE_MS = 5 * 60_000;

export type CodexFastSessionKind = "foreground" | "background";

export type CodexFastDetail =
  | "disabled"
  | "credits_burn_no_fast"
  | "persistent_no_fast"
  | "early_reset_sprint"
  | "expiring_sprint"
  | "background_standard"
  | "used_cutoff"
  | "foreground_healthy"
  | "default_on_no_usage";

export interface CodexFastDecision {
  fastOn: boolean;
  serviceTier: string;
  reason: CodexFastReason;
  detail?: CodexFastDetail;
  aheadPp: number | null;
  usedPct: number | null;
  elapsedPct: number | null;
  remainingHours: number | null;
  summary: string;
}

export interface ActiveCodexEarlyReset {
  active: boolean;
  resetAtMs: number | null;
  hoursToReset: number | null;
  declaredAtMs: number | null;
  superseded: boolean;
}

export interface EffectiveExpiringEvaluation {
  isExpiring: boolean;
  isEarlyReset: boolean;
  upstreamExpiring: boolean;
  effectiveResetMs: number | null;
  hoursToReset: number | null;
  earlyReset: ActiveCodexEarlyReset;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function resolveUsedPct(window: NormalizedUsageWindow): number | null {
  if (typeof window.usedPct === "number" && Number.isFinite(window.usedPct)) {
    return clamp(window.usedPct, 0, 100);
  }
  if (typeof window.remainingPct === "number" && Number.isFinite(window.remainingPct)) {
    return clamp(100 - window.remainingPct, 0, 100);
  }
  return null;
}

function resolveRemainingPct(window: NormalizedUsageWindow): number | null {
  if (typeof window.remainingPct === "number" && Number.isFinite(window.remainingPct)) {
    return clamp(window.remainingPct, 0, 100);
  }
  if (typeof window.usedPct === "number" && Number.isFinite(window.usedPct)) {
    return clamp(100 - window.usedPct, 0, 100);
  }
  return null;
}

export function formatCodexFastDurationCompact(hours: number): string {
  if (!Number.isFinite(hours) || hours <= 0) return "即将重置";
  if (hours < 1) return `${Math.max(1, Math.round(hours * 60))} 分钟`;
  if (hours < 24) return `${hours.toFixed(hours < 10 ? 1 : 0)} 小时`;
  return `${(hours / 24).toFixed(1)} 天`;
}

/** Local ISO-8601 timestamp with explicit timezone offset for tomorrow at 08:00 (M3). */
export function nextTomorrowMorningEightIso(nowMs: number): string {
  const pad2 = (value: number) => String(value).padStart(2, "0");
  const target = new Date(nowMs);
  target.setDate(target.getDate() + 1);
  target.setHours(8, 0, 0, 0);
  const offsetMin = -target.getTimezoneOffset();
  const sign = offsetMin >= 0 ? "+" : "-";
  const absMin = Math.abs(offsetMin);
  return `${target.getFullYear()}-${pad2(target.getMonth() + 1)}-${pad2(target.getDate())}T08:00:00${sign}${pad2(Math.floor(absMin / 60))}:${pad2(absMin % 60)}`;
}

export function classifyCodexFastSessionKind(input: {
  parentAgentId?: string | null;
  internal?: boolean;
  background?: boolean;
  workspaceBackground?: boolean;
  metadata?: Readonly<Record<string, unknown>> | null;
  labels?: Readonly<Record<string, string>> | null;
}): CodexFastSessionKind {
  if (hasNoCreditsBurnOptOut(input.metadata, input.labels)) return "background";
  if (input.background === true || input.workspaceBackground === true) return "background";
  if (hasGuardLabel(input.labels, "autonomous_rsi", isEnabledFlag)) return "background";
  if (isDispatchedOrScheduledSession(input)) return "background";
  // Quoted dispatch markers can lower pacing, but cannot authorize unattended mode.
  if (DISPATCH_LABEL_KEYS.some(key => hasGuardLabel(input.labels, key))) return "background";
  if (isNativeModeGuardExcludedHelper(input)) return "background";
  return "foreground";
}

export function resolveActiveCodexEarlyReset(params: {
  policy: Pick<CodexFastPolicyConfig, "earlyResetAt" | "earlyResetDeclaredAt">;
  upstreamResetMs?: number | null;
  durationSeconds?: number | null;
  observedAtMs?: number | null;
  reboundedAfterDeclaredAt?: boolean;
  nowMs: number;
}): ActiveCodexEarlyReset {
  const inactive = (superseded = false, declaredAtMs: number | null = null): ActiveCodexEarlyReset => ({
    active: false,
    resetAtMs: null,
    hoursToReset: null,
    declaredAtMs,
    superseded,
  });

  const earlyResetMs = parseStrictIsoTzMs(params.policy.earlyResetAt);
  if (earlyResetMs === null || !Number.isFinite(earlyResetMs) || earlyResetMs <= params.nowMs) {
    return inactive(false, null);
  }

  // Require a valid paired declaration timestamp strictly before earlyResetAt and not in the future
  // (beyond minor clock skew) so missing, malformed, or future declarations can never activate sprint
  // or elevate strict 95% -> 98% subscription admission (H8).
  const parsedDeclaredAtMs = parseStrictIsoTzMs(params.policy.earlyResetDeclaredAt);
  if (
    parsedDeclaredAtMs === null ||
    !Number.isFinite(parsedDeclaredAtMs) ||
    parsedDeclaredAtMs >= earlyResetMs ||
    parsedDeclaredAtMs > params.nowMs + EARLY_RESET_CLOCK_SKEW_GRACE_MS
  ) {
    return inactive(false, null);
  }
  const declaredAtMs = parsedDeclaredAtMs;

  if (params.reboundedAfterDeclaredAt === true) {
    return inactive(true, declaredAtMs);
  }

  // Per-account self-supersession: only cancel when a fresh post-declaration sample provides an
  // explicit finite observation timestamp > declaredAt, upstream reset, and positive duration
  // whose inferred cycle start is strictly after declaration.
  if (
    typeof params.observedAtMs === "number" &&
    Number.isFinite(params.observedAtMs) &&
    params.observedAtMs > declaredAtMs &&
    typeof params.upstreamResetMs === "number" &&
    Number.isFinite(params.upstreamResetMs) &&
    typeof params.durationSeconds === "number" &&
    Number.isFinite(params.durationSeconds) &&
    params.durationSeconds > 0
  ) {
    const inferredWindowStartMs = params.upstreamResetMs - params.durationSeconds * 1000;
    if (inferredWindowStartMs > declaredAtMs + EARLY_RESET_CLOCK_SKEW_GRACE_MS) {
      return inactive(true, declaredAtMs);
    }
  }

  return {
    active: true,
    resetAtMs: earlyResetMs,
    hoursToReset: Math.max(MIN_HOURS_TO_RESET, (earlyResetMs - params.nowMs) / 3_600_000),
    declaredAtMs,
    superseded: false,
  };
}

export function evaluateEffectiveExpiringWindow(params: {
  baseFamily: ProviderBaseFamily;
  upstreamResetMs: number | null;
  durationSeconds?: number | null;
  remainingPct: number | null;
  observedAtMs?: number | null;
  reboundedAfterDeclaredAt?: boolean;
  policy: Pick<
    RoutingPolicyConfig,
    "expiringWindowHours" | "expiringMinRemainingPct" | "codexFast"
  >;
  nowMs: number;
}): EffectiveExpiringEvaluation {
  const validUpstreamMs =
    typeof params.upstreamResetMs === "number" &&
    Number.isFinite(params.upstreamResetMs) &&
    params.upstreamResetMs > params.nowMs
      ? params.upstreamResetMs
      : null;

  const upstreamHours =
    validUpstreamMs !== null
      ? Math.max(MIN_HOURS_TO_RESET, (validUpstreamMs - params.nowMs) / 3_600_000)
      : null;
  const rawUpstreamHours =
    validUpstreamMs !== null ? (validUpstreamMs - params.nowMs) / 3_600_000 : null;
  const hasMinRemaining =
    params.remainingPct !== null &&
    Number.isFinite(params.remainingPct) &&
    params.remainingPct > params.policy.expiringMinRemainingPct;
  const upstreamExpiring =
    rawUpstreamHours !== null &&
    rawUpstreamHours <= params.policy.expiringWindowHours &&
    hasMinRemaining;

  const earlyReset =
    params.baseFamily === "codex"
      ? resolveActiveCodexEarlyReset({
          policy: params.policy.codexFast,
          upstreamResetMs: validUpstreamMs,
          durationSeconds: params.durationSeconds,
          observedAtMs: params.observedAtMs,
          reboundedAfterDeclaredAt: params.reboundedAfterDeclaredAt,
          nowMs: params.nowMs,
        })
      : {
          active: false,
          resetAtMs: null,
          hoursToReset: null,
          declaredAtMs: null,
          superseded: false,
        };

  const earlyResetExpiring = earlyReset.active && hasMinRemaining;
  const effectiveResetMs =
    earlyReset.active && earlyReset.resetAtMs !== null
      ? validUpstreamMs !== null
        ? Math.min(validUpstreamMs, earlyReset.resetAtMs)
        : earlyReset.resetAtMs
      : validUpstreamMs;
  const hoursToReset =
    effectiveResetMs !== null
      ? Math.max(MIN_HOURS_TO_RESET, (effectiveResetMs - params.nowMs) / 3_600_000)
      : upstreamHours;

  return {
    isExpiring: upstreamExpiring || earlyResetExpiring,
    isEarlyReset: earlyResetExpiring && (!upstreamExpiring || (earlyReset.resetAtMs ?? Infinity) <= (validUpstreamMs ?? Infinity)),
    upstreamExpiring,
    effectiveResetMs,
    hoursToReset,
    earlyReset,
  };
}

export function evaluateCodexFastDecision(input: {
  policy: CodexFastPolicyConfig;
  routingPolicy?: Pick<RoutingPolicyConfig, "expiringWindowHours" | "expiringMinRemainingPct">;
  report: NormalizedUsageReport | undefined;
  nowMs: number;
  prevFastOn?: boolean;
  usingCreditsBurn?: boolean;
  sessionKind?: CodexFastSessionKind;
  thinkingOptionId?: string | null;
  reboundedAfterDeclaredAt?: boolean;
}): CodexFastDecision {
  const { policy, report, nowMs } = input;
  const sessionKind: CodexFastSessionKind = input.sessionKind ?? "foreground";
  // Hard standard tier guard: never allow a tampered/imported normalValue ("priority") to
  // subvert credits-burn, persistent, or non-fast standard tier downgrades (H4).
  const rawNormal = typeof policy.normalValue === "string" ? policy.normalValue.trim() : "";
  const safeNormalTier = rawNormal === "default" || rawNormal === "flex" ? rawNormal : "default";

  if (!policy.enabled || input.usingCreditsBurn === true) {
    return {
      fastOn: false,
      serviceTier: input.usingCreditsBurn === true ? "default" : safeNormalTier,
      reason: policy.enabled ? "credits_burn_no_fast" : "disabled",
      detail: policy.enabled ? "credits_burn_no_fast" : "disabled",
      aheadPp: null,
      usedPct: null,
      elapsedPct: null,
      remainingHours: null,
      summary: policy.enabled ? CREDITS_BURN_FAST_SUMMARY : "动态 Codex Fast 已关闭",
    };
  }

  if (input.thinkingOptionId?.trim().toLowerCase() === "persistent") {
    return {
      fastOn: false,
      serviceTier: "default",
      reason: "pace_throttled",
      detail: "persistent_no_fast",
      aheadPp: null,
      usedPct: null,
      elapsedPct: null,
      remainingHours: null,
      summary: "persistent 长程模式，使用标准档",
    };
  }

  const expiringWindowHours =
    input.routingPolicy?.expiringWindowHours ?? DEFAULT_EXPIRING_WINDOW_HOURS;
  const expiringMinRemainingPct =
    input.routingPolicy?.expiringMinRemainingPct ?? DEFAULT_EXPIRING_MIN_REMAINING_PCT;

  const weekly =
    report && report.status === "available"
      ? (report.windows.find((w) => isWeeklySubscriptionWindow(w)) ?? null)
      : null;
  const usedPct = weekly ? resolveUsedPct(weekly) : null;
  const remainingPct = weekly ? resolveRemainingPct(weekly) : null;
  const upstreamResetMs =
    weekly?.resetsAt && Number.isFinite(Date.parse(weekly.resetsAt))
      ? Date.parse(weekly.resetsAt)
      : null;
  const observedAtMs =
    report?.observedAt && Number.isFinite(Date.parse(report.observedAt))
      ? Date.parse(report.observedAt)
      : null;

  const effective = evaluateEffectiveExpiringWindow({
    baseFamily: "codex",
    upstreamResetMs,
    durationSeconds: weekly?.durationSeconds ?? null,
    remainingPct,
    observedAtMs,
    reboundedAfterDeclaredAt: input.reboundedAfterDeclaredAt,
    policy: {
      expiringWindowHours,
      expiringMinRemainingPct,
      codexFast: policy,
    },
    nowMs,
  });

  const sprintWhenMissingReport =
    effective.earlyReset.active &&
    (!report || report.status !== "available" || remainingPct === null);

  if (effective.isExpiring || sprintWhenMissingReport) {
    const hrs = effective.hoursToReset ?? effective.earlyReset.hoursToReset ?? 0;
    const isEarly = effective.isEarlyReset || sprintWhenMissingReport;
    const remNote = remainingPct !== null ? ` / 余 ${Math.round(remainingPct)}%` : "";
    return {
      fastOn: true,
      serviceTier: policy.fastValue,
      reason: "expiring_sprint",
      detail: isEarly ? "early_reset_sprint" : "expiring_sprint",
      aheadPp: null,
      usedPct,
      elapsedPct: null,
      remainingHours: hrs,
      summary: isEarly
        ? `提前重置冲刺（剩 ${formatCodexFastDurationCompact(hrs)}${remNote}），开启 Fast`
        : `临期冲刺（剩 ${formatCodexFastDurationCompact(hrs)}${remNote}），开启 Fast`,
    };
  }

  if (sessionKind === "background") {
    return {
      fastOn: false,
      serviceTier: safeNormalTier,
      reason: "pace_throttled",
      detail: "background_standard",
      aheadPp: null,
      usedPct,
      elapsedPct: null,
      remainingHours: effective.hoursToReset,
      summary: "后台/盈余任务，非临期使用标准档",
    };
  }

  if (!report || report.status !== "available" || usedPct === null) {
    return {
      fastOn: true,
      serviceTier: policy.fastValue,
      reason: "default_on_no_usage",
      detail: "default_on_no_usage",
      aheadPp: null,
      usedPct,
      elapsedPct: null,
      remainingHours: effective.hoursToReset,
      summary: "无实时周额度读数，前台默认开启 Fast",
    };
  }

  if (usedPct >= policy.disableUsedPct) {
    return {
      fastOn: false,
      serviceTier: safeNormalTier,
      reason: "used_cutoff",
      detail: "used_cutoff",
      aheadPp: null,
      usedPct,
      elapsedPct: null,
      remainingHours: effective.hoursToReset,
      summary: `周已用 ${Math.round(usedPct)}% ≥ ${policy.disableUsedPct}%，降为标准档`,
    };
  }

  return {
    fastOn: true,
    serviceTier: policy.fastValue,
    reason: "pace_healthy",
    detail: "foreground_healthy",
    aheadPp: null,
    usedPct,
    elapsedPct: null,
    remainingHours: effective.hoursToReset,
    summary:
      usedPct <= 5
        ? "前台任务 · 周额度充足"
        : `前台任务（周已用 ${Math.round(usedPct)}%），开启 Fast`,
  };
}
