import { poolOrder, poolTiming } from "./pool-order";
import { appliesToModel, isOmpUltra, matchesUsage, ultraMonthlyWindow } from "./omp-quota";
import { antigravityPoolForModel, classifyAntigravityPool } from "./antigravity-pool";
import {
  buildProviderMetaMap,
  isAntigravityFamily,
  isClaudeFamily,
  isCodexFamily,
  resolveEffectiveBillingMode,
  resolveProviderBaseFamily,
  resolveModelFamily,
  type ModelFamily,
  toDisabledFamilySet,
  type ProviderBaseFamily,
  type ProviderCooldownEntry,
  type ProviderRuntimeMeta,
} from "./provider-family";
import {
  hasCodexCreditsExposure,
  getCodexCreditsRemaining,
  hasConflictingUsageReports,
  hasPaidSubscriptionCredits,
  hasSubscriptionQuotaWindows,
  isFiveHourSessionWindow,
  isFreePlanReport,
  isPaidSubscriptionPlanReport,
  isPartnerModel,
  isProtectedPaidCreditsReport,
  isWeeklySubscriptionWindow,
  type NormalizedUsageReport,
  type NormalizedUsageWindow,
} from "./usage-types";
import {
  classifyCodexFastSessionKind,
  evaluateCodexFastDecision,
  evaluateEffectiveExpiringWindow,
  resolveActiveCodexEarlyReset,
  type CodexFastDecision,
  type CodexFastDetail,
  type CodexFastSessionKind,
} from "./codex-fast";
import type { RouteReasonCode } from "./route-metadata";
import {
  isMajorOutageSeverity,
  lookupFreshProviderStatus,
  providerStatusFamilyLabel,
  type ProviderServiceStatus,
  type ProviderStatusFamily,
} from "./provider-status";
import {
  PROMOTION_SESSION_LIMIT_PCT,
  PROTECTED_CREDITS_MAX_CUTOFF_PCT,
  isBlockedByNoCreditsBurn,
  type ProviderControlConfig,
  type RouteCandidate,
  type RouteTier,
  type RoutingPolicyConfig,
  type SmartRouteConfig,
} from "./settings";

export {
  classifyCodexFastSessionKind,
  evaluateCodexFastDecision,
  evaluateEffectiveExpiringWindow,
  resolveActiveCodexEarlyReset,
  type CodexFastDecision,
  type CodexFastDetail,
  type CodexFastSessionKind,
};

const MIN_HOURS_TO_RESET = 0.25;
const TIER_ORDER: readonly RouteTier[] = ["primary", "secondary", "fallback"];
const BUILTIN_SUBSCRIPTION_PROVIDERS = new Set([
  "codex",
  "claude",
  "better-paseo-antigravity",
  "antigravity",
  "omp",
  "pi",
]);

export type CandidateHealthStatus =
  | "healthy"
  | "session_exhausted"
  | "weekly_exhausted"
  | "usage_unknown"
  | "disabled_on_host"
  | "unavailable_on_host"
  | "protected_free_plan"
  | "candidate_disabled"
  | "paused_globally"
  | "in_cooldown"
  | "unauthenticated"
  | "metered_gated"
  | "excluded";

export interface CandidateEvaluation {
  candidate: RouteCandidate;
  index: number;
  status: CandidateHealthStatus;
  baseFamily?: ProviderBaseFamily;
  modelFamily: ModelFamily;
  unactivated?: boolean;
  deadlineMs?: number | null;
  isMetered?: boolean;
  hasProtectedCredits?: boolean;
  disableFailOpen?: boolean;
  creditsRemaining?: number | null;
  usingCreditsBurn?: boolean;
  weeklyUsedPct: number | null;
  weeklyRemainingPct: number | null;
  weeklyResetsAt: string | null;
  hoursToReset: number | null;
  sessionUsedPct: number | null;
  sessionRemainingPct: number | null;
  isExpiring: boolean;
  eligibleForPromotion?: boolean;
  burnUrgency: number | null;
  skipReason: string | null;
  quotaSummary: string | null;
  serviceStatus?: ProviderServiceStatus | null;
  demotedByServiceOutage?: boolean;
}

export interface ResolvedRouteWinner {
  candidate: RouteCandidate;
  provider: string;
  model: string;
  modeId: string | null;
  thinkingOptionId: string | null;
  providerOptions: Record<string, unknown>;
  tier: RouteTier;
  reason: RouteReasonCode;
  reasonSummary: string;
  quotaSummary: string | null;
  codexFast: CodexFastDecision | null;
}

export type RouteResolutionResult =
  | {
      ok: true;
      route: SmartRouteConfig;
      winner: ResolvedRouteWinner;
      evaluations: CandidateEvaluation[];
      warning: string | null;
    }
  | {
      ok: false;
      route: SmartRouteConfig;
      error: string;
      evaluations: CandidateEvaluation[];
    };

export interface ResolveRouteInput {
  unauthenticatedCandidates?: readonly RouteCandidate[];
  route: SmartRouteConfig;
  policy: RoutingPolicyConfig;
  reports: readonly NormalizedUsageReport[];
  availableProviders?: ReadonlySet<string> | null;
  catalog?: readonly { id: string; models: readonly { id: string }[] }[];
  disabledProviders?: ReadonlySet<string> | null;
  disabledFamilies?: ReadonlySet<ProviderBaseFamily> | readonly ProviderBaseFamily[] | null;
  providerControls?: Readonly<Record<string, ProviderControlConfig>> | null;
  providerMeta?: ReadonlyMap<string, ProviderRuntimeMeta> | readonly ProviderRuntimeMeta[] | null;
  providerMetaUnavailable?: boolean;
  knownProtectedProviders?: ReadonlySet<string> | null;
  knownCreditsProviders?: ReadonlySet<string> | null;
  cooldowns?: readonly ProviderCooldownEntry[] | null;
  preferSameFamily?: ModelFamily | null;
  forbidMetered?: boolean;
  nowMs: number;
  codexFastPrevState?: boolean;
  codexFastPrevStateByProvider?: Readonly<Record<string, boolean>> | null;
  excludeCandidates?: ReadonlyArray<{ provider: string; model?: string | null }>;
  requireHealthy?: boolean;
  /** Reject credits-burn eligibility when cached reports are stale (P1 #3 / P1 #4). */
  creditsBurnStale?: boolean;
  /** Freshness window in ms for credits-burn `observedAt` checks (default 60s). */
  creditsBurnFreshTtlMs?: number;
  /** Enforce strict surplus stop (95% normal / 98% expiring, no metered, no fail-open, no paid credits). */
  strictNoCreditsBurn?: boolean;
  /** Optional per-provider live anonymous account key lookup for `creditsAccountKey` enforcement. */
  getAccountKey?: (providerId: string) => string | null;
  /** Revocation prevents credit use in all modes and excludes the slot in strict mode. */
  revokedCreditsProviders?: ReadonlySet<string> | null;
  /** Scenario classification for Codex Fast (`foreground` default vs `background` surplus/scheduled). */
  sessionKind?: CodexFastSessionKind;
  /** Effective thinking option ID (e.g. `"persistent"`) when already known at route resolution time. */
  thinkingOptionId?: string | null;
  /** Explicit caller-pinned `service_tier`; when non-empty, dynamic Codex Fast preserves it untouched. */
  callerPinnedServiceTier?: string | null;
  /** Per-provider marker when a confirmed rebound already landed after `earlyResetDeclaredAt`. */
  reboundedAfterDeclaredAtByProvider?: ReadonlyMap<string, boolean> | null;
  /** Optional fresh official provider service statuses used for major-outage soft-demotion & warnings. */
  providerStatuses?: Readonly<Partial<Record<ProviderStatusFamily, ProviderServiceStatus>>> | null;
  /**
   * Verified pure-subscription `(provider::model)` candidate keys (Claude/Codex only, launch
   * path only) eligible for bounded in-memory grace during transient usage-probe unavailability,
   * strictly after all live-healthy subscription tiers and strictly before metered APIs.
   */
  pureSubGraceCandidateKeys?: ReadonlySet<string> | null;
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

function parseFutureMs(iso: string | null | undefined, nowMs: number): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms) || ms <= nowMs) return null;
  return ms;
}

function formatDurationCompact(hours: number): string {
  if (!Number.isFinite(hours) || hours <= 0) return "即将重置";
  if (hours < 1) return `${Math.max(1, Math.round(hours * 60))} 分钟`;
  if (hours < 24) return `${hours.toFixed(hours < 10 ? 1 : 0)} 小时`;
  return `${(hours / 24).toFixed(1)} 天`;
}

function formatCreditsCompact(remaining: number): string {
  return Math.round(remaining).toLocaleString("en-US");
}

function isSessionLikeWindow(window: NormalizedUsageWindow): boolean {
  return (
    /5h|five_hour|session/i.test(window.id) ||
    ((window.durationSeconds ?? 0) > 0 && (window.durationSeconds ?? 0) < 86_400)
  );
}

export function selectPoolWindows(
  provider: string,
  model: string,
  windows: readonly NormalizedUsageWindow[],
  baseFamily?: ProviderBaseFamily,
): {
  weekly: NormalizedUsageWindow | null;
  session: NormalizedUsageWindow | null;
} {
  if (windows.length === 0) return { weekly: null, session: null };
  const family = baseFamily ?? resolveProviderBaseFamily(provider);

  if (family === "better-paseo-antigravity" || isAntigravityFamily(provider)) {
    const prefix = isPartnerModel(model) ? "3p-" : "gemini-";
    const hasScopedPools = windows.some((w) => {
      const low = w.id.toLowerCase();
      return low.startsWith("3p-") || low.startsWith("gemini-");
    });
    const scoped = windows.filter((w) => w.id.toLowerCase().startsWith(prefix));
    // Never cross-borrow Gemini quota for Claude/GPT (3p) candidates (or vice versa) when
    // pool-scoped windows are present.
    const pool = hasScopedPools ? scoped : windows;
    if (pool.length === 0) return { weekly: null, session: null };
    const weekly =
      pool.find((w) => /weekly|7d|week/i.test(w.id)) ??
      pool.find((w) => (w.durationSeconds ?? 0) >= 86_400) ??
      null;
    const session =
      pool.find((w) => /5h|five_hour|session/i.test(w.id)) ??
      pool.find((w) => {
        const d = w.durationSeconds ?? 0;
        return d > 0 && d < 86_400;
      }) ??
      null;
    return { weekly, session };
  }

  if (family === "claude" || isClaudeFamily(provider)) {
    const lowerModel = model.toLowerCase();
    const specificWeekly = lowerModel
      ? (windows.find((w) => {
          const id = w.id.toLowerCase();
          if (id.startsWith("seven_day_")) {
            const suffix = id.slice("seven_day_".length);
            return suffix.length > 0 && lowerModel.includes(suffix);
          }
          if (id.startsWith("weekly_model_")) {
            const suffix = id.slice("weekly_model_".length);
            return suffix.length > 0 && lowerModel.includes(suffix);
          }
          return false;
        }) ?? null)
      : null;
    const globalWeekly =
      windows.find((w) => /^(?:weekly|seven_day)$/i.test(w.id)) ??
      windows.find(
        (w) =>
          !/^(?:seven_day_|weekly_model_)/i.test(w.id) &&
          (/week/i.test(w.id) || (w.durationSeconds ?? 0) >= 86_400),
      ) ??
      null;
    // Never let a non-exhausted model-specific weekly window hide an exhausted global weekly
    // window, or vice versa: always enforce the more constrained (higher usedPct) of the two.
    let weekly: NormalizedUsageWindow | null = globalWeekly ?? specificWeekly;
    if (globalWeekly && specificWeekly) {
      const globalUsed = resolveUsedPct(globalWeekly);
      const specUsed = resolveUsedPct(specificWeekly);
      if (specUsed !== null && (globalUsed === null || specUsed > globalUsed)) {
        weekly = specificWeekly;
      } else {
        weekly = globalWeekly;
      }
    }
    const session =
      windows.find((w) => /^(?:five_hour|session|5h)$/i.test(w.id)) ??
      windows.find((w) => {
        const d = w.durationSeconds ?? 0;
        return d > 0 && d < 86_400;
      }) ??
      null;
    return { weekly, session };
  }

  if (family === "codex") {
    const weekly = windows.find((w) => isWeeklySubscriptionWindow(w)) ?? null;
    const session = windows.find((w) => w !== weekly && isFiveHourSessionWindow(w)) ?? null;
    return { weekly, session };
  }

  const weekly =
    windows.find((w) => /weekly|seven_day|week/i.test(w.id)) ??
    windows.find(
      (w) => (w.durationSeconds ?? 0) >= 3 * 86_400 && (w.durationSeconds ?? 0) <= 14 * 86_400,
    ) ??
    windows.find((w) => (w.durationSeconds ?? 0) >= 86_400) ??
    windows.find((w) => !isSessionLikeWindow(w)) ??
    null;
  const session = windows.find((w) => w !== weekly && isSessionLikeWindow(w)) ?? null;

  return { weekly, session };
}

function isExcludedCandidate(
  candidate: RouteCandidate,
  excludeCandidates?: ReadonlyArray<{ provider: string; model?: string | null }>,
): boolean {
  if (!excludeCandidates || excludeCandidates.length === 0) return false;
  return excludeCandidates.some((ex) => {
    if (ex.provider !== candidate.provider) return false;
    if (!ex.model) return true;
    return ex.model === candidate.model;
  });
}

function findActiveCooldown(
  candidate: RouteCandidate,
  cooldowns: readonly ProviderCooldownEntry[] | null | undefined,
  nowMs: number,
): { entry: ProviderCooldownEntry; remainingHours: number } | null {
  if (!cooldowns || cooldowns.length === 0) return null;
  for (const entry of cooldowns) {
    if (!appliesToModel(entry, candidate.provider, candidate.model)) continue;
    const untilMs = parseFutureMs(entry.untilIso, nowMs);
    if (untilMs !== null) {
      return { entry, remainingHours: (untilMs - nowMs) / 3_600_000 };
    }
  }
  return null;
}

export function resolveProviderBillingMode(params: {
  providerId: string;
  controlBillingMode?: "auto" | "subscription" | "metered";
  meta?: ProviderRuntimeMeta | null;
  matchingReports?: readonly NormalizedUsageReport[];
  knownProtectedProviders?: ReadonlySet<string> | null;
  knownCreditsProviders?: ReadonlySet<string> | null;
}): "subscription" | "metered" {
  const reports = params.matchingReports ?? [];
  const baseFamily = params.meta?.baseFamily ?? resolveProviderBaseFamily(params.providerId);
  const anyReportMetered = reports.some(
    (r) =>
      r.billingHint === "metered" ||
      (typeof r.planLabel === "string" &&
        /\bmetered\b|pay[- ]?as[- ]?you[- ]?go/i.test(r.planLabel)),
  );
  const hasRealMeteredCredentials =
    params.meta?.billingMode === "metered" ||
    params.meta?.hasApiKeyEnv === true ||
    anyReportMetered;
  const protectNonApiSubscription =
    baseFamily === "codex" &&
    !hasRealMeteredCredentials &&
    (reports.length === 0 ||
      Boolean(params.knownProtectedProviders?.has(params.providerId)) ||
      Boolean(params.knownCreditsProviders?.has(params.providerId)) ||
      reports.some(
        (r) =>
          isProtectedPaidCreditsReport(r) ||
          hasPaidSubscriptionCredits(r) ||
          (r.status === "available" &&
            r.billingHint !== "metered" &&
            hasSubscriptionQuotaWindows(r)),
      ));
  return resolveEffectiveBillingMode({
    providerId: params.providerId,
    controlBillingMode: params.controlBillingMode,
    meta: params.meta,
    reportBillingHint: anyReportMetered ? "metered" : null,
    protectNonApiSubscription,
  });
}

function evaluateCandidate(
  candidate: RouteCandidate,
  index: number,
  input: ResolveRouteInput,
  metaMap: ReadonlyMap<string, ProviderRuntimeMeta>,
  disabledFamilySet: ReadonlySet<ProviderBaseFamily>,
): CandidateEvaluation {
  const meta = metaMap.get(candidate.provider) ?? null;
  const baseFamily = resolveProviderBaseFamily(candidate.provider, metaMap);
  const control = input.providerControls?.[candidate.provider];
  const matchingReports = input.reports.filter((r) => matchesUsage(r, candidate.provider, candidate.model));
  const hasConflictingDuplicateReports = hasConflictingUsageReports(matchingReports);
  const report = hasConflictingDuplicateReports ? undefined : matchingReports[0];
  const anyReportMetered = matchingReports.some((r) => r.billingHint === "metered");
  const hasRealMeteredCredentials =
    meta?.billingMode === "metered" || meta?.hasApiKeyEnv === true || anyReportMetered;
  // Manual `billingMode: "metered"` must not bypass subscription cutoff, persisted credits/free
  // protection, or Fast pacing on a non-API-key Codex slot.
  const billingMode = resolveProviderBillingMode({
    providerId: candidate.provider,
    controlBillingMode: control?.billingMode,
    meta,
    matchingReports,
    knownProtectedProviders: input.knownProtectedProviders,
    knownCreditsProviders: input.knownCreditsProviders,
  });
  const isMetered = billingMode === "metered";
  const allowCreditsBurn = control?.allowCreditsBurn === true;
  const creditsRemaining =
    baseFamily === "codex" && !hasRealMeteredCredentials && report?.status === "available"
      ? getCodexCreditsRemaining(report)
      : null;
  const creditsReportFresh = isCreditsBurnReportFresh({
    report,
    nowMs: input.nowMs,
    creditsBurnStale: input.creditsBurnStale,
    freshTtlMs: input.creditsBurnFreshTtlMs,
  });
  const canBurnCreditsNow =
    baseFamily === "codex" &&
    !hasRealMeteredCredentials &&
    allowCreditsBurn &&
    !input.revokedCreditsProviders?.has(candidate.provider) &&
    creditsReportFresh &&
    report !== undefined &&
    report.status === "available" &&
    isPaidSubscriptionPlanReport(report) &&
    !isProtectedPaidCreditsReport(report) &&
    creditsRemaining !== null &&
    creditsRemaining > 0;
  // Paid-subscription credits protection is decoupled from `policy.excludeFreePlans` and always
  // guards against fail-open / manual-pin spillover unless verified positive credits remain with
  // explicit `allowCreditsBurn`.
  const hasCreditsBalance =
    matchingReports.some(hasCodexCreditsExposure) || Boolean(input.knownCreditsProviders?.has(candidate.provider));
  const hasProtectedCredits =
    baseFamily === "codex" &&
    !hasRealMeteredCredentials &&
    !canBurnCreditsNow &&
    (hasCreditsBalance || allowCreditsBurn);

  const serviceStatus =
    input.policy.providerStatus?.enabled !== false
      ? lookupFreshProviderStatus(input.providerStatuses, baseFamily, input.nowMs, {
          providerId: candidate.provider,
          modelId: candidate.model,
        })
      : null;

  const base: CandidateEvaluation = {
    candidate,
    index,
    status: "usage_unknown",
    baseFamily,
    modelFamily: resolveModelFamily(candidate.provider, candidate.model, metaMap),
    isMetered,
    ...(hasProtectedCredits ? { hasProtectedCredits: true } : {}),
    ...(creditsRemaining !== null ? { creditsRemaining } : {}),
    ...(serviceStatus ? { serviceStatus } : {}),
    weeklyUsedPct: null,
    weeklyRemainingPct: null,
    weeklyResetsAt: null,
    hoursToReset: null,
    sessionUsedPct: null,
    sessionRemainingPct: null,
    isExpiring: false,
    burnUrgency: null,
    skipReason: null,
    quotaSummary: null,
  };

  if (candidate.enabled === false) {
    return { ...base, status: "candidate_disabled", skipReason: "候选已停用" };
  }

  if (control?.paused === true) {
    return { ...base, status: "paused_globally", skipReason: "该账号已全局临时停用" };
  }

  if (
    input.strictNoCreditsBurn && (
      input.knownProtectedProviders?.has(candidate.provider) ||
      (baseFamily !== "codex" && hasCreditsBalance) ||
      isBlockedByNoCreditsBurn(control, {
        nowMs: input.nowMs,
        accountKey: input.getAccountKey?.(candidate.provider),
        providerId: candidate.provider,
        revokedProviders: input.revokedCreditsProviders,
        hasCreditsBalance,
        creditsFresh: creditsReportFresh && report?.status === "available",
      })
    )
  ) {
    return {
      ...base,
      status: "paused_globally",
      skipReason: "当前会话严禁消耗自费或未授权 credits，已跳过该槽位",
    };
  }

  if (isExcludedCandidate(candidate, input.excludeCandidates)) {
    return { ...base, status: "excluded", skipReason: "当前限额来源，本次跳过" };
  }

  if (disabledFamilySet.has(baseFamily) || meta?.familyDisabledOnHost === true) {
    return {
      ...base,
      status: "disabled_on_host",
      skipReason: `本机策略已禁用 ${baseFamily} 引擎族`,
    };
  }

  if (meta?.enabled === false || input.disabledProviders?.has(candidate.provider)) {
    return { ...base, status: "disabled_on_host", skipReason: `本机已禁用 ${candidate.provider}` };
  }

  if (input.availableProviders && !input.availableProviders.has(candidate.provider)) {
    return { ...base, status: "unavailable_on_host", skipReason: `本机不可用 ${candidate.provider}` };
  }

  if (input.providerMetaUnavailable && !BUILTIN_SUBSCRIPTION_PROVIDERS.has(candidate.provider)) {
    return {
      ...base,
      status: "unavailable_on_host",
      skipReason: `主机配置元数据暂不可读，跳过自定义槽位 ${candidate.provider}`,
      quotaSummary: "配置未读",
    };
  }

  const explicitUnauthenticated =
    input.unauthenticatedCandidates?.includes(candidate) ||
    meta?.authStatus === "unauthenticated" ||
    Boolean(meta?.usesExternalOAuthToken) ||
    Boolean(meta?.invalidHomeConfig) ||
    matchingReports.some((r) => r.authStatus === "unauthenticated");
  const unverifiedCustomIsolated =
    Boolean(meta?.isCustomProfile && !meta.hasApiKeyEnv && !isMetered) &&
    meta?.authStatus !== "authenticated" &&
    report?.authStatus !== "authenticated" &&
    report?.status !== "available";
  if (explicitUnauthenticated || unverifiedCustomIsolated) {
    return {
      ...base,
      status: "unauthenticated",
      skipReason: `账号 ${candidate.provider} 尚未登录或缺少认证凭据`,
      quotaSummary: "未登录",
    };
  }

  // Always enforce Free / paid-credits protection before cooldown or metered checks
  // so neither cooldown nor a manual billing override can expose a protected free/credits account.
  const protectedPlan = baseFamily === "codex"
    ? matchingReports.some(isProtectedPaidCreditsReport) || input.knownProtectedProviders?.has(candidate.provider)
    : matchingReports.some(r => isFreePlanReport(r) || /\btrial\b/i.test(r.planLabel ?? ""));
  if (input.policy.excludeFreePlans && !meta?.hasApiKeyEnv && !anyReportMetered && protectedPlan) {
    return {
      ...base,
      status: "protected_free_plan",
      skipReason: baseFamily === "codex"
        ? "检测到 Free 计划或付费 credits 账户，已隔离保护"
        : "检测到 Free / 试用计划账户，已隔离保护",
    };
  }

  if (hasConflictingDuplicateReports) {
    return {
      ...base,
      status: "unavailable_on_host",
      skipReason: `检测到多条冲突的 ${candidate.provider} 配额来源，已暂停自动选择`,
      quotaSummary: "来源冲突",
    };
  }

  const ompMonthly = isOmpUltra(candidate.provider, candidate.model)
    ? ultraMonthlyWindow(matchingReports, input.nowMs, input.policy.weeklyCutoffPct)
    : null;
  if (ompMonthly) {
    let ompCutoffPct = input.policy.weeklyCutoffPct;
    if (input.strictNoCreditsBurn) {
      const remPct = Math.max(0, 100 - ompMonthly.used);
      const hrsLeft =
        ompMonthly.reset !== null && ompMonthly.reset > input.nowMs
          ? (ompMonthly.reset - input.nowMs) / 3_600_000
          : null;
      const ompExpiring =
        hrsLeft !== null &&
        hrsLeft <= input.policy.expiringWindowHours &&
        remPct > input.policy.expiringMinRemainingPct;
      ompCutoffPct = Math.min(ompCutoffPct, ompExpiring ? 98 : 95);
    }
    if (ompMonthly.used >= ompCutoffPct) {
      return {
        ...base,
        status: "in_cooldown",
        skipReason: "Google AI Ultra 月度额度已达上限",
        quotaSummary: `月度额度 ≥ ${ompCutoffPct}%`,
      };
    }
  }

  const activeCooldown = findActiveCooldown(candidate, input.cooldowns, input.nowMs);
  if (activeCooldown) {
    const rem = formatDurationCompact(activeCooldown.remainingHours);
    return {
      ...base,
      status: "in_cooldown",
      skipReason: `冷却中（剩 ${rem}）${activeCooldown.entry.reason ? ` · ${activeCooldown.entry.reason}` : ""}`,
      quotaSummary: `冷却中 · 剩 ${rem}`,
    };
  }

  if (isMetered) {
    const allowedAuto =
      !input.forbidMetered &&
      !input.strictNoCreditsBurn &&
      input.policy.exhaustionBehavior === "allow_fallback_tier";
    if (!allowedAuto) {
      return {
        ...base,
        status: "metered_gated",
        skipReason: input.forbidMetered
          ? "会话自动切模不自动启用按量 API"
          : "按量 API 未开启自动兜底（可在策略开启或本次手动指定）",
        quotaSummary: "按量 API",
      };
    }
    return {
      ...base,
      status: "healthy",
      quotaSummary: "按量 API",
    };
  }

  if (!report || report.status !== "available") {
    return {
      ...base,
      status: candidate.provider === "antigravity" ? "unavailable_on_host" : "usage_unknown",
      skipReason: "无实时配额读数",
      quotaSummary: "配额未知",
    };
  }

  const { weekly, session } = selectPoolWindows(
    candidate.provider,
    candidate.model,
    report.windows,
    baseFamily,
  );
  const weeklyUsedPct = weekly ? resolveUsedPct(weekly) : null;
  const weeklyRemainingPct = weekly ? resolveRemainingPct(weekly) : null;
  const weeklyResetMs = weekly ? parseFutureMs(weekly.resetsAt, input.nowMs) : null;
  const observedAtMs =
    report.observedAt && Number.isFinite(Date.parse(report.observedAt))
      ? Date.parse(report.observedAt)
      : null;
  const effectiveExpiring = evaluateEffectiveExpiringWindow({
    baseFamily,
    upstreamResetMs: weeklyResetMs,
    durationSeconds: weekly?.durationSeconds ?? null,
    remainingPct: weeklyRemainingPct,
    observedAtMs,
    reboundedAfterDeclaredAt: input.reboundedAfterDeclaredAtByProvider?.get(candidate.provider) === true,
    policy: input.policy,
    nowMs: input.nowMs,
  });
  const hoursToReset = effectiveExpiring.hoursToReset;

  const sessionUsedPct = session ? resolveUsedPct(session) : null;
  const sessionRemainingPct = session ? resolveRemainingPct(session) : null;

  const formatRemainingPct = (value: number): string =>
    value > 0 && value < 10 && Math.abs(value - Math.round(value)) >= 0.05
      ? Number(value.toFixed(1)).toString()
      : String(Math.round(value));

  const isAgyFamily =
    baseFamily === "better-paseo-antigravity" || isAntigravityFamily(candidate.provider, metaMap);

  const summaryParts: string[] = [];
  if (weeklyRemainingPct !== null) {
    const resetSuffix =
      hoursToReset !== null
        ? ` / ${effectiveExpiring.isEarlyReset ? "提前重置 " : ""}${formatDurationCompact(hoursToReset)}`
        : "";
    summaryParts.push(`周余 ${formatRemainingPct(weeklyRemainingPct)}%${resetSuffix}`);
  }
  if (sessionRemainingPct !== null) {
    summaryParts.push(`5h 余 ${formatRemainingPct(sessionRemainingPct)}%`);
  }
  const quotaSummary = summaryParts.length > 0 ? summaryParts.join(" · ") : "配额未知";

  const isSurplusExpiring = effectiveExpiring.isExpiring;

  let effectiveWeeklyCutoff = hasProtectedCredits
    ? Math.min(input.policy.weeklyCutoffPct, PROTECTED_CREDITS_MAX_CUTOFF_PCT)
    : input.policy.weeklyCutoffPct;
  let effectiveSessionCutoff = hasProtectedCredits
    ? Math.min(input.policy.sessionCutoffPct, PROTECTED_CREDITS_MAX_CUTOFF_PCT)
    : input.policy.sessionCutoffPct;

  if (input.strictNoCreditsBurn) {
    effectiveWeeklyCutoff = Math.min(effectiveWeeklyCutoff, isSurplusExpiring ? 98 : 95);
    effectiveSessionCutoff = Math.min(effectiveSessionCutoff, 95);
  }

  if (isAgyFamily) {
    const hasAnySessionWindowInReport = report.windows.some((w) => {
      const low = w.id.trim().toLowerCase();
      return low === "gemini-5h" || low === "3p-5h";
    });
    const isLegacyBetterPaseoProvider =
      candidate.provider === "better-paseo-antigravity" ||
      candidate.provider.startsWith("better-paseo-antigravity-");
    const agyPool = classifyAntigravityPool({
      pool: antigravityPoolForModel(candidate.model),
      windows: report.windows,
      nowMs: input.nowMs,
      weeklyCutoffPct: effectiveWeeklyCutoff,
      sessionCutoffPct: effectiveSessionCutoff,
      requireSessionWindow:
        !isLegacyBetterPaseoProvider ||
        input.strictNoCreditsBurn === true ||
        hasAnySessionWindowInReport,
    });
    if (agyPool.kind === "missing" || agyPool.kind === "incomplete") {
      return {
        ...base,
        status: "unavailable_on_host",
        weeklyUsedPct: agyPool.weeklyUsedPct,
        weeklyRemainingPct: agyPool.weeklyRemainingPct,
        weeklyResetsAt: agyPool.weekly?.resetsAt ?? null,
        hoursToReset,
        sessionUsedPct: agyPool.sessionUsedPct,
        sessionRemainingPct: agyPool.sessionRemainingPct,
        skipReason: "当前模型缺少周或 5h 配额读数",
        quotaSummary,
      };
    }
    if (agyPool.kind === "exhausted_weekly") {
      const fiveHourDisabled = agyPool.weekly?.fiveHourDisabled === true;
      return {
        ...base,
        status: "weekly_exhausted",
        ...(agyPool.weeklyUsedPct! >= 100 ? { disableFailOpen: true } : {}),
        weeklyUsedPct: agyPool.weeklyUsedPct,
        weeklyRemainingPct: agyPool.weeklyRemainingPct,
        weeklyResetsAt: agyPool.weekly?.resetsAt ?? null,
        hoursToReset,
        sessionUsedPct: agyPool.sessionUsedPct,
        sessionRemainingPct: agyPool.sessionRemainingPct,
        skipReason: fiveHourDisabled
          ? `周已用 ${Math.round(agyPool.weeklyUsedPct!)}% ≥ ${effectiveWeeklyCutoff}% 熔断线（5h 窗口已停用）`
          : `周已用 ${Math.round(agyPool.weeklyUsedPct!)}% ≥ ${effectiveWeeklyCutoff}% 熔断线`,
        quotaSummary,
      };
    }
    if (agyPool.kind === "exhausted_session") {
      return {
        ...base,
        status: "session_exhausted",
        weeklyUsedPct: agyPool.weeklyUsedPct,
        weeklyRemainingPct: agyPool.weeklyRemainingPct,
        weeklyResetsAt: agyPool.weekly?.resetsAt ?? null,
        hoursToReset,
        sessionUsedPct: agyPool.sessionUsedPct,
        sessionRemainingPct: agyPool.sessionRemainingPct,
        skipReason: `5h 窗口已用 ${Math.round(agyPool.sessionUsedPct!)}% ≥ ${effectiveSessionCutoff}%`,
        quotaSummary,
      };
    }
    if (agyPool.kind === "unactivated") {
      return {
        ...base,
        status: "healthy",
        weeklyUsedPct: agyPool.weeklyUsedPct,
        weeklyRemainingPct: agyPool.weeklyRemainingPct,
        weeklyResetsAt: agyPool.weekly?.resetsAt ?? null,
        hoursToReset,
        sessionUsedPct: agyPool.sessionUsedPct,
        sessionRemainingPct: agyPool.sessionRemainingPct,
        isExpiring: false,
        burnUrgency: null,
        unactivated: true,
        quotaSummary: "周余 100% · 待首个会话开启计时",
      };
    }
  }

  if (weeklyUsedPct === null && sessionUsedPct === null) {
    return {
      ...base,
      status: "usage_unknown",
      skipReason: "未返回有效配额窗口",
      quotaSummary,
    };
  }

  const weeklyExhausted = weeklyUsedPct !== null && weeklyUsedPct >= effectiveWeeklyCutoff;
  const sessionExhausted =
    sessionUsedPct !== null && sessionUsedPct >= effectiveSessionCutoff;

  if (weeklyExhausted || sessionExhausted) {
    // Paid subscription with verified positive credits + explicit per-slot `allowCreditsBurn`:
    // stay healthy while verified credits > 0, never admit Free plans, and revert to normal cutoff
    // the moment credits hit 0 or become unverifiable.
    if (canBurnCreditsNow && creditsRemaining !== null) {
      const exhaustedLabel =
        weeklyExhausted && weeklyUsedPct! >= 100
          ? "周额度已用尽"
          : sessionExhausted && sessionUsedPct! >= 100
            ? "5h 已用尽"
            : weeklyExhausted
              ? `周达 ${Math.round(weeklyUsedPct!)}% 熔断`
              : `5h 达 ${Math.round(sessionUsedPct!)}% 熔断`;
      return {
        ...base,
        status: "healthy",
        usingCreditsBurn: true,
        weeklyUsedPct,
        weeklyRemainingPct,
        weeklyResetsAt: weekly?.resetsAt ?? null,
        hoursToReset,
        sessionUsedPct,
        sessionRemainingPct,
        isExpiring: false,
        burnUrgency: null,
        quotaSummary: `${exhaustedLabel} · 改用 credits（剩 ${formatCreditsCompact(creditsRemaining)}）`,
      };
    }

    if (weeklyExhausted) {
      return {
        ...base,
        status: "weekly_exhausted",
        weeklyUsedPct,
        weeklyRemainingPct,
        weeklyResetsAt: weekly?.resetsAt ?? null,
        hoursToReset,
        sessionUsedPct,
        sessionRemainingPct,
        skipReason: `周已用 ${Math.round(weeklyUsedPct!)}% ≥ ${effectiveWeeklyCutoff}% 熔断线${hasProtectedCredits ? "（已保护剩余 credits）" : ""}`,
        quotaSummary,
      };
    }

    return {
      ...base,
      status: "session_exhausted",
      weeklyUsedPct,
      weeklyRemainingPct,
      weeklyResetsAt: weekly?.resetsAt ?? null,
      hoursToReset,
      sessionUsedPct,
      sessionRemainingPct,
      skipReason: `5h 窗口已用 ${Math.round(sessionUsedPct!)}% ≥ ${effectiveSessionCutoff}%${hasProtectedCredits ? "（已保护剩余 credits）" : ""}`,
      quotaSummary,
    };
  }

  const isExpiring = effectiveExpiring.isExpiring;
  // Ordinary admission can use a different short quota. Only a 5h reading proves spare capacity.
  const hasFiveHourHeadroom = session !== null && isFiveHourSessionWindow(session) &&
    (session.durationSeconds == null || session.durationSeconds === 5 * 3_600) &&
    !weekly?.fiveHourDisabled && !session.fiveHourDisabled &&
    (!session.resetsAt || parseFutureMs(session.resetsAt, input.nowMs) !== null) &&
    sessionUsedPct !== null && sessionUsedPct < PROMOTION_SESSION_LIMIT_PCT;
  // Only this path has passed subscription admission without relying on a credit balance.
  const eligibleForPromotion = candidate.tier === "secondary" && isExpiring && hasFiveHourHeadroom &&
    !protectedPlan && (!serviceStatus || serviceStatus.severity === "operational") &&
    hoursToReset !== null && hoursToReset <= input.policy.expiringWindowHours;

  const burnUrgency =
    weeklyRemainingPct !== null && hoursToReset !== null ? weeklyRemainingPct / hoursToReset : null;

  return {
    ...base,
    status: "healthy",
    weeklyUsedPct,
    weeklyRemainingPct,
    weeklyResetsAt: weekly?.resetsAt ?? null,
    hoursToReset,
    sessionUsedPct,
    sessionRemainingPct,
    isExpiring,
    ...(eligibleForPromotion ? { eligibleForPromotion } : {}),
    deadlineMs: effectiveExpiring.effectiveResetMs,
    burnUrgency,
    quotaSummary,
  };
}

function buildWinner(
  chosen: CandidateEvaluation,
  reason: RouteReasonCode,
  reasonSummary: string,
  input: ResolveRouteInput,
  metaMap: ReadonlyMap<string, ProviderRuntimeMeta>,
): ResolvedRouteWinner {
  const { candidate } = chosen;
  const mergedOptions: Record<string, unknown> = { ...(candidate.providerOptions ?? {}) };
  let codexFast: CodexFastDecision | null = null;

  if (isCodexFamily(candidate.provider, metaMap) && !chosen.isMetered) {
    const pinnedTier = input.callerPinnedServiceTier?.trim();
    if (pinnedTier) {
      mergedOptions.service_tier = pinnedTier;
    } else {
      const codexReport = input.reports.find((r) => r.sourceId === candidate.provider);
      const prevFastOn =
        input.codexFastPrevStateByProvider &&
        Object.hasOwn(input.codexFastPrevStateByProvider, candidate.provider)
          ? input.codexFastPrevStateByProvider[candidate.provider]
          : candidate.provider === "codex"
            ? input.codexFastPrevState
            : undefined;
      codexFast = evaluateCodexFastDecision({
        policy: input.policy.codexFast,
        routingPolicy: input.policy,
        report: codexReport,
        usingCreditsBurn: chosen.usingCreditsBurn,
        sessionKind: input.sessionKind ?? (input.strictNoCreditsBurn ? "background" : "foreground"),
        thinkingOptionId: input.thinkingOptionId ?? candidate.thinkingOptionId ?? null,
        reboundedAfterDeclaredAt:
          input.reboundedAfterDeclaredAtByProvider?.get(candidate.provider) === true,
        nowMs: input.nowMs,
        prevFastOn,
      });
      if (input.policy.codexFast.enabled) {
        mergedOptions.service_tier = codexFast.serviceTier;
      }
    }
  }

  return {
    candidate,
    provider: candidate.provider,
    model: candidate.model,
    modeId: candidate.modeId?.trim() || null,
    thinkingOptionId: candidate.thinkingOptionId?.trim() || null,
    providerOptions: mergedOptions,
    tier: candidate.tier,
    reason,
    reasonSummary,
    quotaSummary: chosen.quotaSummary,
    codexFast,
  };
}

function pickFromHealthy(
  healthy: CandidateEvaluation[],
  strategy: SmartRouteConfig["strategy"],
  preferSameFamily?: ModelFamily | null,
): { chosen: CandidateEvaluation; reason: RouteReasonCode; summary: string } {
  // Always prioritize non-metered subscriptions over metered API candidates in the same tier.
  const subscriptions = healthy.filter((e) => !e.isMetered);
  let pool = subscriptions.length > 0 ? subscriptions : healthy;

  // Secondary and fallback tiers follow configured escape order, including during in-route failover.
  const orderedEscapeTier =
    pool[0]!.candidate.tier === "secondary" || pool[0]!.candidate.tier === "fallback";
  if (!orderedEscapeTier && preferSameFamily && preferSameFamily !== "other") {
    const sameFamily = pool.filter((e) => e.modelFamily === preferSameFamily);
    if (sameFamily.length > 0) {
      pool = sameFamily;
    }
  }

  // Within the selected candidate pool, prefer healthy subscription quota over burning paid credits.
  const nonCreditsBurn = pool.filter((e) => !e.usingCreditsBurn);
  const narrowedByCreditsBurn = nonCreditsBurn.length > 0 && nonCreditsBurn.length < pool.length;
  if (nonCreditsBurn.length > 0) {
    pool = nonCreditsBurn;
  }

  if (orderedEscapeTier || strategy === "priority" || (pool.length === 1 && !narrowedByCreditsBurn)) {
    const chosen = pool[0]!;
    const reason: RouteReasonCode =
      chosen.candidate.tier === "primary"
        ? "primary_order"
        : chosen.candidate.tier === "secondary"
          ? "secondary_fallback"
          : "fallback_tier";
    const summary =
      chosen.candidate.tier === "primary"
        ? `主力顺位命中${chosen.quotaSummary ? `（${chosen.quotaSummary}）` : ""}`
        : chosen.candidate.tier === "secondary"
          ? `主力不可用或已满，降级备选${chosen.quotaSummary ? `（${chosen.quotaSummary}）` : ""}`
          : `降级兜底池${chosen.quotaSummary ? `（${chosen.quotaSummary}）` : ""}`;
    return { chosen, reason, summary };
  }

  const sorted = pool.slice().sort((a, b) => {
    if (a.isExpiring !== b.isExpiring) return a.isExpiring ? -1 : 1;
    const urgA = a.burnUrgency ?? -1;
    const urgB = b.burnUrgency ?? -1;
    if (urgA !== urgB) return urgB - urgA;
    return a.index - b.index;
  });

  const chosen = sorted[0]!;
  if (chosen.isExpiring) {
    const hrs = chosen.hoursToReset !== null ? formatDurationCompact(chosen.hoursToReset) : "即将";
    const remVal = chosen.weeklyRemainingPct ?? 0;
    const remText =
      remVal > 0 && remVal < 10 && Math.abs(remVal - Math.round(remVal)) >= 0.05
        ? Number(remVal.toFixed(1)).toString()
        : String(Math.round(remVal));
    return {
      chosen,
      reason: "expiring",
      summary: `临近重置优先（余 ${remText}% / ${hrs}）`,
    };
  }
  if (chosen.burnUrgency !== null) {
    return {
      chosen,
      reason: "burn_urgency",
      summary: `快过期紧迫度领先（${chosen.burnUrgency.toFixed(2)}%/h · ${chosen.quotaSummary ?? ""}）`,
    };
  }
  return {
    chosen,
    reason: chosen.candidate.tier === "primary" ? "primary_order" : "secondary_fallback",
    summary: `按同层顺位命中${chosen.quotaSummary ? `（${chosen.quotaSummary}）` : ""}`,
  };
}

function isOpusPool(e: CandidateEvaluation): boolean {
  return e.modelFamily === "anthropic" &&
    (e.baseFamily === "claude" || e.baseFamily === "better-paseo-antigravity") &&
    /(?:^|[-/])opus(?:-|$)/i.test(e.candidate.model);
}

function selectRoutePool(
  selection: ReturnType<typeof pickFromHealthy>,
  evaluations: CandidateEvaluation[],
  input: ResolveRouteInput,
): ReturnType<typeof pickFromHealthy> {
  const anchor = selection.chosen;
  const first = anchor.candidate;
  const opus = isOpusPool(anchor);
  const design = input.route.id === "design" && opus;
  // Cold start and listAvailable carry provider IDs without model evidence.
  const catalog = input.catalog?.some(slot => slot.models.length > 0) ? input.catalog : null;
  // Design consumes its own Opus pool on either strategy. Only borrowing another pool needs promotion.
  const designPool = design && first.tier !== "fallback";
  const promotions: CandidateEvaluation[] = [];
  const peers = [anchor];
  for (const e of evaluations) {
    if (e === anchor || e.status !== "healthy" || e.isMetered) continue;
    const candidate = e.candidate;
    if (catalog && !catalog.some(slot =>
      slot.id === candidate.provider && slot.models.some(model => model.id === candidate.model))) continue;
    const sameTier = candidate.tier === first.tier;
    const equivalent = sameTier && e.baseFamily === anchor.baseFamily && candidate.model === first.model;
    const opusPeer = opus && isOpusPool(e) &&
      (sameTier || (designPool && candidate.tier !== "fallback"));
    if ((equivalent || opusPeer) && e.modelFamily === anchor.modelFamily && e.modelFamily !== "other" &&
        candidate.provider !== first.provider && candidate.thinkingOptionId === first.thinkingOptionId) {
      peers.push(e);
    } else if (e.eligibleForPromotion && (!input.preferSameFamily || input.preferSameFamily === "other" ||
        e.modelFamily === input.preferSameFamily)) {
      promotions.push(e);
    }
  }
  if (input.route.strategy === "expiring" && first.tier === "primary" && promotions.length &&
      !peers.some(e => e.isExpiring) &&
      !evaluations.some(e => e.candidate.tier === "primary" && e.status === "healthy" && e.isExpiring)) {
    peers.push(...promotions);
  }
  if (peers.length < 2) return selection;
  const purpose = design ? "design" : "route";
  peers.sort((a, b) => poolOrder(a, b, purpose).order || a.index - b.index);
  const chosen = peers[0]!;
  const basis = poolOrder(chosen, peers[1]!, purpose).reason;
  const keptOrder = basis === "configured order" || basis === "design tie-break";
  const reason = chosen.isExpiring ? "expiring"
    : keptOrder && chosen === anchor ? selection.reason : "burn_urgency";
  const summary = [basis, poolTiming(chosen, input.nowMs)].filter(Boolean).join(" · ");
  return { chosen, reason, summary };
}

export function resolveSmartRoute(input: ResolveRouteInput): RouteResolutionResult {
  const { route, policy } = input;
  const metaMap =
    input.providerMeta instanceof Map
      ? input.providerMeta
      : buildProviderMetaMap(input.providerMeta as readonly ProviderRuntimeMeta[] | undefined);

  const disabledFamilySet = toDisabledFamilySet(input.disabledFamilies);
  const evaluations = route.candidates.map((candidate, index) =>
    evaluateCandidate(candidate, index, input, metaMap, disabledFamilySet),
  );

  const allowUnprobedFallbackTier =
    !input.forbidMetered &&
    !input.strictNoCreditsBurn &&
    policy.exhaustionBehavior === "allow_fallback_tier";

  const demoteMajorOutage =
    policy.providerStatus?.enabled !== false && policy.providerStatus?.demoteOnMajorOutage !== false;
  const isMajorOutageCandidate = (e: CandidateEvaluation): boolean =>
    demoteMajorOutage && isMajorOutageSeverity(e.serviceStatus?.severity);
  const nonOutageEvaluations = demoteMajorOutage
    ? evaluations.filter((e) => !isMajorOutageCandidate(e))
    : evaluations;

  const formatServiceStatusWarning = (chosen: CandidateEvaluation, allOutageFallback: boolean): string | null => {
    const svc = chosen.serviceStatus;
    if (!svc || svc.severity === "operational") return null;
    const famLabel = providerStatusFamilyLabel(svc.family);
    const compText =
      svc.affectedComponents.length > 0 ? `（${svc.affectedComponents.join("、")}）` : "";
    if (allOutageFallback && isMajorOutageSeverity(svc.severity)) {
      return `所有健康订阅均存在官方重大故障，已按原顺位兜底启动（${famLabel}${compText}：${svc.summary ?? "重大故障"}）`;
    }
    if (svc.severity === "minor") {
      return `${famLabel} 官方状态页报告轻微降级${compText}，保留原顺位，临期也不提前`;
    }
    return null;
  };

  // Pass 1: Exhaust qualifying subscription candidates across ALL tiers (primary -> secondary -> fallback)
  // before ever considering any metered API candidate. When official status reports a major/critical
  // outage on a family, soft-demote those healthy candidates strictly behind healthy non-outage
  // subscriptions (never leaking to `usage_unknown` or metered APIs, and excluding outage peers from
  // `selectRoutePool` so EDF never resurrects a major-outage candidate over a healthy alternative).
  const demotedFamilies = new Set<string>();
  let deferredForMajorOutage = false;
  for (let tierIdx = 0; tierIdx < TIER_ORDER.length; tierIdx += 1) {
    const tier = TIER_ORDER[tierIdx]!;
    const tierSubs = evaluations.filter((e) => e.candidate.tier === tier && !e.isMetered);
    if (tierSubs.length === 0) continue;

    const healthySubs = tierSubs.filter((e) => e.status === "healthy");
    if (healthySubs.length > 0) {
      const healthyNonOutage = demoteMajorOutage
        ? healthySubs.filter((e) => !isMajorOutageCandidate(e))
        : healthySubs;
      const healthyOutage = demoteMajorOutage
        ? healthySubs.filter((e) => isMajorOutageCandidate(e))
        : [];

      if (healthyNonOutage.length > 0) {
        for (const demoted of healthyOutage) {
          demoted.demotedByServiceOutage = true;
          if (demoted.serviceStatus) {
            demotedFamilies.add(providerStatusFamilyLabel(demoted.serviceStatus.family));
          }
        }
        const { chosen, reason, summary } = selectRoutePool(
          pickFromHealthy(healthyNonOutage, route.strategy, input.preferSameFamily),
          nonOutageEvaluations,
          input,
        );
        const demoteSuffix =
          demotedFamilies.size > 0
            ? ` · 已避开 ${Array.from(demotedFamilies).join("、")} 官方重大故障`
            : "";
        return {
          ok: true,
          route,
          winner: buildWinner(chosen, reason, `${summary}${demoteSuffix}`, input, metaMap),
          evaluations,
          warning: formatServiceStatusWarning(chosen, false),
        };
      }

      // All healthy candidates in this tier are experiencing a major official outage. Defer ONLY
      // if a later tier has at least one healthy non-outage subscription; otherwise select from
      // this tier's healthy subscriptions as an all-outage fallback (never leaking to unknown/metered).
      const laterTiers = TIER_ORDER.slice(tierIdx + 1);
      const laterHasHealthyNonOutage = laterTiers.some((laterTier) =>
        evaluations.some(
          (e) =>
            e.candidate.tier === laterTier &&
            !e.isMetered &&
            e.status === "healthy" &&
            !isMajorOutageCandidate(e),
        ),
      );
      if (laterHasHealthyNonOutage) {
        deferredForMajorOutage = true;
        for (const demoted of healthyOutage) {
          demoted.demotedByServiceOutage = true;
          if (demoted.serviceStatus) {
            demotedFamilies.add(providerStatusFamilyLabel(demoted.serviceStatus.family));
          }
        }
        continue;
      }

      const { chosen, reason, summary } = selectRoutePool(
        pickFromHealthy(healthySubs, route.strategy, input.preferSameFamily),
        evaluations,
        input,
      );
      return {
        ok: true,
        route,
        winner: buildWinner(chosen, reason, summary, input, metaMap),
        evaluations,
        warning: formatServiceStatusWarning(chosen, true),
      };
    }

    if (tier === "fallback" && !allowUnprobedFallbackTier) {
      continue;
    }

    if (
      deferredForMajorOutage ||
      input.requireHealthy ||
      input.strictNoCreditsBurn ||
      policy.exhaustionBehavior === "fail_closed"
    ) {
      continue;
    }

    const unknownAvailable = tierSubs.filter(
      (e) => e.status === "usage_unknown" && !e.hasProtectedCredits,
    );
    const exhaustedInTier = tierSubs.filter(
      (e) =>
        e.status === "weekly_exhausted" ||
        e.status === "session_exhausted" ||
        e.status === "in_cooldown",
    );

    if (unknownAvailable.length > 0 && exhaustedInTier.length === 0) {
      const chosen = unknownAvailable[0]!;
      return {
        ok: true,
        route,
        winner: buildWinner(
          chosen,
          "usage_unavailable",
          "配额读数暂不可用，按主顺位无延迟启动",
          input,
          metaMap,
        ),
        evaluations,
        warning: null,
      };
    }
  }

  // Pass 1.5: Bounded pure-subscription launch grace (strictly launch-only via caller-verified
  // `(provider::model)` pool set, checked only after every live-healthy subscription tier and
  // strictly before metered fallback).
  if (
    !input.requireHealthy &&
    input.pureSubGraceCandidateKeys &&
    input.pureSubGraceCandidateKeys.size > 0
  ) {
    for (const tier of TIER_ORDER) {
      const graceSubs = evaluations.filter(
        (e) =>
          e.candidate.tier === tier &&
          !e.isMetered &&
          e.status === "usage_unknown" &&
          !e.hasProtectedCredits &&
          input.pureSubGraceCandidateKeys!.has(`${e.candidate.provider}::${e.candidate.model}`),
      );
      if (graceSubs.length > 0) {
        const chosen = graceSubs[0]!;
        return {
          ok: true,
          route,
          winner: buildWinner(
            chosen,
            "usage_unavailable",
            "实时配额暂不可读，已按近 6h 核验纯订阅快照宽限放行",
            input,
            metaMap,
          ),
          evaluations,
          warning: `目标纯订阅槽位「${chosen.candidate.provider}」实时配额暂不可读，已启用 6h 有界宽限放行`,
        };
      }
    }
  }

  // Pass 2: Approved metered API slots only when explicitly opted in via allow_fallback_tier
  // and never during automatic mid-session failover (`forbidMetered`).
  if (!input.forbidMetered && !input.strictNoCreditsBurn && policy.exhaustionBehavior === "allow_fallback_tier") {
    for (const tier of TIER_ORDER) {
      const healthyMetered = evaluations.filter(
        (e) => e.candidate.tier === tier && e.isMetered && e.status === "healthy",
      );
      if (healthyMetered.length > 0) {
        const { chosen, reason, summary } = pickFromHealthy(
          healthyMetered,
          route.strategy,
          input.preferSameFamily,
        );
        return {
          ok: true,
          route,
          winner: buildWinner(chosen, reason, summary, input, metaMap),
          evaluations,
          warning: null,
        };
      }
    }
  }

  if (input.requireHealthy || input.strictNoCreditsBurn || policy.exhaustionBehavior === "fail_closed") {
    const hasAnyHostCandidate = evaluations.some(
      (e) =>
        e.status === "weekly_exhausted" ||
        e.status === "session_exhausted" ||
        e.status === "in_cooldown" ||
        e.status === "usage_unknown" ||
        e.status === "metered_gated",
    );
    return {
      ok: false,
      route,
      error: hasAnyHostCandidate
        ? `路由「${route.name}」所有可用订阅池均已达熔断阈值（≥${policy.weeklyCutoffPct}%）、5h 耗尽、冷却中或按量未授权`
        : `路由「${route.name}」在本机没有可用的候选引擎`,
      evaluations,
    };
  }

  // Fail-open strictly within host-available non-free, unpaused, uncooled, authenticated subscription candidates,
  // never entering cooldown slots, never spilling onto credits-protected accounts, never launching into an
  // upstream-disabled 0%-remaining Antigravity pool, and never auto-escalating into metered API slots.
  const canFailOpenExhausted = (e: CandidateEvaluation): boolean =>
    !e.isMetered &&
    !e.hasProtectedCredits &&
    !e.disableFailOpen &&
    (e.status === "weekly_exhausted" || e.status === "session_exhausted");
  const hasRemainingBuffer = (e: CandidateEvaluation): boolean =>
    (e.weeklyRemainingPct === null || e.weeklyRemainingPct > 0) &&
    (e.sessionRemainingPct === null || e.sessionRemainingPct > 0);
  const subscriptionFailOpen =
    evaluations.find(
      (e) =>
        !e.isMetered &&
        !e.hasProtectedCredits &&
        !e.disableFailOpen &&
        (e.candidate.tier === "primary" || e.candidate.tier === "secondary") &&
        e.status === "usage_unknown",
    ) ??
    evaluations.find(
      (e) =>
        (e.candidate.tier === "primary" || e.candidate.tier === "secondary") &&
        canFailOpenExhausted(e) &&
        hasRemainingBuffer(e),
    ) ??
    evaluations.find(
      (e) =>
        (e.candidate.tier === "primary" || e.candidate.tier === "secondary") &&
        canFailOpenExhausted(e),
    );
  const anyFailOpen =
    subscriptionFailOpen ??
    evaluations.find(
      (e) =>
        !e.isMetered &&
        !e.hasProtectedCredits &&
        !e.disableFailOpen &&
        (e.candidate.tier !== "fallback" || allowUnprobedFallbackTier) &&
        e.status === "usage_unknown",
    ) ??
    evaluations.find(
      (e) =>
        canFailOpenExhausted(e) &&
        hasRemainingBuffer(e) &&
        (e.candidate.tier !== "fallback" || allowUnprobedFallbackTier),
    ) ??
    evaluations.find(
      (e) =>
        canFailOpenExhausted(e) &&
        (e.candidate.tier !== "fallback" || allowUnprobedFallbackTier),
    );

  if (!anyFailOpen) {
    return {
      ok: false,
      route,
      error: `路由「${route.name}」在本机没有任何可用的订阅候选（请检查账号冷却、停用、登录状态或按量兜底策略）`,
      evaluations,
    };
  }

  const warning = `所有订阅池均已达 ${policy.weeklyCutoffPct}% 熔断或 5h 耗尽，已按主顺位降级启动（未切入按量付费 API）`;
  return {
    ok: true,
    route,
    winner: buildWinner(anyFailOpen, "fail_open_exhausted", warning, input, metaMap),
    evaluations,
    warning,
  };
}

export interface SameFamilySlotEvaluation {
  provider: string;
  baseFamily: ProviderBaseFamily;
  evaluation: CandidateEvaluation;
  routeTierRank: number;
  routeOrder: number;
  candidateOrder: number;
}

export interface EvaluateSameFamilySlotsInput {
  baseFamily: ProviderBaseFamily;
  slotIds: readonly string[];
  model?: string | null;
  routes: readonly SmartRouteConfig[];
  policy: RoutingPolicyConfig;
  reports: readonly NormalizedUsageReport[];
  availableProviders?: ReadonlySet<string> | null;
  disabledProviders?: ReadonlySet<string> | null;
  disabledFamilies?: ReadonlySet<ProviderBaseFamily> | readonly ProviderBaseFamily[] | null;
  providerControls?: Readonly<Record<string, ProviderControlConfig>> | null;
  providerMeta?: ReadonlyMap<string, ProviderRuntimeMeta> | readonly ProviderRuntimeMeta[] | null;
  providerMetaUnavailable?: boolean;
  knownProtectedProviders?: ReadonlySet<string> | null;
  knownCreditsProviders?: ReadonlySet<string> | null;
  cooldowns?: readonly ProviderCooldownEntry[] | null;
  nowMs: number;
  /** Unconditionally enforce Free-plan exclusion (required for auto-reroute & preferred summaries). */
  enforceFreeBan?: boolean;
  creditsBurnStale?: boolean;
  creditsBurnFreshTtlMs?: number;
  strictNoCreditsBurn?: boolean;
  getAccountKey?: (providerId: string) => string | null;
  revokedCreditsProviders?: ReadonlySet<string> | null;
  reboundedAfterDeclaredAtByProvider?: ReadonlyMap<string, boolean> | null;
}

function buildRoutePriorityMap(
  routes: readonly SmartRouteConfig[],
  model: string | undefined,
  meta: ReadonlyMap<string, ProviderRuntimeMeta>,
): Map<string, { tierRank: number; routeOrder: number; candidateOrder: number }> {
  const rankMap = new Map<string, { tierRank: number; routeOrder: number; candidateOrder: number }>();
  const tierRankOf = (tier: RouteTier): number =>
    tier === "primary" ? 0 : tier === "secondary" ? 1 : 2;
  for (let rIdx = 0; rIdx < routes.length; rIdx++) {
    const route = routes[rIdx]!;
    for (let cIdx = 0; cIdx < route.candidates.length; cIdx++) {
      const cand = route.candidates[cIdx]!;
      if (cand.enabled === false) continue;
      if (model && resolveModelFamily(cand.provider, cand.model, meta) !== resolveModelFamily(cand.provider, model, meta)) continue;
      const candidateRank = {
        tierRank: tierRankOf(cand.tier),
        routeOrder: rIdx,
        candidateOrder: cIdx,
      };
      const existing = rankMap.get(cand.provider);
      if (
        !existing ||
        candidateRank.tierRank < existing.tierRank ||
        (candidateRank.tierRank === existing.tierRank &&
          (candidateRank.routeOrder < existing.routeOrder ||
            (candidateRank.routeOrder === existing.routeOrder &&
              candidateRank.candidateOrder < existing.candidateOrder)))
      ) {
        rankMap.set(cand.provider, candidateRank);
      }
    }
  }
  return rankMap;
}

export function compareSameFamilyHealthySlots(
  a: SameFamilySlotEvaluation,
  b: SameFamilySlotEvaluation,
): number {
  const { order } = poolOrder(a.evaluation, b.evaluation);
  if (order) return order;

  if (a.routeTierRank !== b.routeTierRank) return a.routeTierRank - b.routeTierRank;
  if (a.routeOrder !== b.routeOrder) return a.routeOrder - b.routeOrder;
  if (a.candidateOrder !== b.candidateOrder) return a.candidateOrder - b.candidateOrder;

  // Break ties between unranked slots independently of discovery order.
  const aRem = a.evaluation.weeklyRemainingPct ?? a.evaluation.sessionRemainingPct ?? -1;
  const bRem = b.evaluation.weeklyRemainingPct ?? b.evaluation.sessionRemainingPct ?? -1;
  if (bRem !== aRem) return bRem - aRem;
  const aSes = a.evaluation.sessionRemainingPct ?? -1;
  const bSes = b.evaluation.sessionRemainingPct ?? -1;
  if (bSes !== aSes) return bSes - aSes;

  return a.provider.localeCompare(b.provider);
}

/**
 * Shared pure evaluator for all slots within a single model family, used identically by
 * `smart-router:host-summary` (preferred native slot) and `agent.create.before` (same-family
 * direct-slot auto-reroute) so both surfaces always agree 100%.
 */
export function evaluateSameFamilySlots(
  input: EvaluateSameFamilySlotsInput,
): SameFamilySlotEvaluation[] {
  const metaMap =
    input.providerMeta instanceof Map
      ? input.providerMeta
      : buildProviderMetaMap(input.providerMeta as readonly ProviderRuntimeMeta[] | undefined);
  const disabledFamilySet = toDisabledFamilySet(input.disabledFamilies);
  const routePriority = buildRoutePriorityMap(input.routes, input.model ?? undefined, metaMap);
  const effectivePolicy: RoutingPolicyConfig = input.enforceFreeBan
    ? { ...input.policy, excludeFreePlans: true }
    : input.policy;

  const uniqueIds = Array.from(new Set(input.slotIds));
  const synthRoute: SmartRouteConfig = {
    id: `same-family:${input.baseFamily}`,
    name: input.baseFamily,
    description: "",
    strategy: "priority",
    candidates: uniqueIds.map((id) => ({
      provider: id,
      model: input.model?.trim() || "",
      tier: "primary",
      enabled: true,
    })),
  };
  const evalInput: ResolveRouteInput = {
    route: synthRoute,
    policy: effectivePolicy,
    reports: input.reports,
    availableProviders: input.availableProviders,
    disabledProviders: input.disabledProviders,
    disabledFamilies: input.disabledFamilies,
    providerControls: input.providerControls,
    providerMeta: metaMap,
    providerMetaUnavailable: input.providerMetaUnavailable,
    knownProtectedProviders: input.knownProtectedProviders,
    knownCreditsProviders: input.knownCreditsProviders,
    cooldowns: input.cooldowns,
    nowMs: input.nowMs,
    requireHealthy: true,
    forbidMetered: true,
    creditsBurnStale: input.creditsBurnStale,
    creditsBurnFreshTtlMs: input.creditsBurnFreshTtlMs,
    strictNoCreditsBurn: input.strictNoCreditsBurn,
    getAccountKey: input.getAccountKey,
    revokedCreditsProviders: input.revokedCreditsProviders,
    reboundedAfterDeclaredAtByProvider: input.reboundedAfterDeclaredAtByProvider,
  };

  const results: SameFamilySlotEvaluation[] = [];
  for (let i = 0; i < synthRoute.candidates.length; i++) {
    const candidate = synthRoute.candidates[i]!;
    const evaluation = evaluateCandidate(candidate, i, evalInput, metaMap, disabledFamilySet);
    if (evaluation.baseFamily !== input.baseFamily) continue;
    const rank = routePriority.get(candidate.provider) ?? {
      tierRank: 3,
      routeOrder: Number.MAX_SAFE_INTEGER,
      candidateOrder: Number.MAX_SAFE_INTEGER,
    };
    results.push({
      provider: candidate.provider,
      baseFamily: evaluation.baseFamily,
      evaluation,
      routeTierRank: rank.tierRank,
      routeOrder: rank.routeOrder,
      candidateOrder: rank.candidateOrder,
    });
  }
  return results;
}

export interface SlotAccountIdentity {
  accountId: string | null;
  accountLabel: string | null;
}

/**
 * Pairwise underlying-account comparison shared across direct reroute, host-summary Preferred
 * selection, and mid-session auto-resume: compares explicit accountId when both sides have one,
 * and falls back to normalized accountLabel (email) when either side lacks an explicit accountId.
 */
export function isSameSlotAccountIdentity(
  a: SlotAccountIdentity | null | undefined,
  b: SlotAccountIdentity | null | undefined,
): boolean {
  if (!a || !b) return false;
  const aId = a.accountId?.trim().toLowerCase() || null;
  const bId = b.accountId?.trim().toLowerCase() || null;
  if (aId && bId) return aId === bId;
  const aLabel = a.accountLabel?.trim().toLowerCase() || null;
  const bLabel = b.accountLabel?.trim().toLowerCase() || null;
  return Boolean(aLabel && bLabel && aLabel === bLabel);
}

const EXACT_BUILTIN_SAME_FAMILY_IDS: Readonly<Record<string, ProviderBaseFamily>> = {
  codex: "codex",
  claude: "claude",
  antigravity: "better-paseo-antigravity",
  "better-paseo-antigravity": "better-paseo-antigravity",
};

/**
 * Returns the strictly verified base family of a slot for same-family auto-reroute / preferred
 * selection. Built-in IDs match exactly; custom slots MUST have loaded, authoritative config
 * metadata (never name-prefix heuristics when config metadata is missing or unreadable).
 */
export function resolveVerifiedSameFamily(params: {
  providerId: string;
  metaMap: ReadonlyMap<string, ProviderRuntimeMeta>;
  providerMetaUnavailable?: boolean;
}): ProviderBaseFamily | null {
  const exact = EXACT_BUILTIN_SAME_FAMILY_IDS[params.providerId];
  if (exact) return exact;
  if (params.providerMetaUnavailable) return null;
  const meta = params.metaMap.get(params.providerId);
  if (!meta) return null;
  if (
    meta.baseFamily === "codex" ||
    meta.baseFamily === "claude" ||
    meta.baseFamily === "better-paseo-antigravity"
  ) {
    return meta.baseFamily;
  }
  return null;
}

const DEFAULT_CREDITS_BURN_FRESH_TTL_MS = 60_000;
const MAX_OBSERVED_FUTURE_SKEW_MS = 5_000;

export function isReportObservedAtStale(
  report: NormalizedUsageReport | null | undefined,
  nowMs: number,
  freshTtlMs = DEFAULT_CREDITS_BURN_FRESH_TTL_MS,
): boolean {
  if (report?.creditsObservedAt !== undefined) {
    if (report.creditsObservedAt === null) return true;
    const creditsParsed = Date.parse(report.creditsObservedAt);
    if (!Number.isFinite(creditsParsed)) return true;
    if (creditsParsed - nowMs > MAX_OBSERVED_FUTURE_SKEW_MS || nowMs - creditsParsed > freshTtlMs) {
      return true;
    }
  }
  if (report?.observedAt == null) return false;
  if (typeof report.observedAt !== "string" || !report.observedAt.trim()) return true;
  const parsed = Date.parse(report.observedAt);
  if (!Number.isFinite(parsed)) return true;
  if (parsed - nowMs > MAX_OBSERVED_FUTURE_SKEW_MS) return true;
  return nowMs - parsed > freshTtlMs;
}

/**
 * Shared credits-burn freshness guard used uniformly across route selection, manual draft overrides,
 * direct same-family reroute, auto-resume, in-route failover, and error retry.
 */
export function isCreditsBurnReportFresh(params: {
  report: NormalizedUsageReport | null | undefined;
  nowMs: number;
  creditsBurnStale?: boolean;
  snapshotFetchedAtMs?: number | null;
  freshTtlMs?: number;
}): boolean {
  if (params.creditsBurnStale === true) return false;
  const freshTtlMs = params.freshTtlMs ?? DEFAULT_CREDITS_BURN_FRESH_TTL_MS;
  if (freshTtlMs === Number.POSITIVE_INFINITY) return true;
  if (params.report?.creditsObservedAt === null) return false;

  let hasTrustedTimestamp = params.creditsBurnStale === false;
  if (typeof params.snapshotFetchedAtMs === "number") {
    if (
      !Number.isFinite(params.snapshotFetchedAtMs) ||
      params.snapshotFetchedAtMs <= 0 ||
      params.snapshotFetchedAtMs - params.nowMs > MAX_OBSERVED_FUTURE_SKEW_MS ||
      params.nowMs - params.snapshotFetchedAtMs > freshTtlMs
    ) {
      return false;
    }
    hasTrustedTimestamp = true;
  }
  if (
    params.report?.creditsObservedAt !== undefined ||
    (params.report?.observedAt !== undefined && params.report.observedAt !== null)
  ) {
    if (isReportObservedAtStale(params.report, params.nowMs, freshTtlMs)) {
      return false;
    }
    hasTrustedTimestamp = true;
  }
  return hasTrustedTimestamp;
}

export interface FilterEligibleSameFamilyTargetsInput {
  evaluated: readonly SameFamilySlotEvaluation[];
  baseFamily: ProviderBaseFamily;
  reports: readonly NormalizedUsageReport[];
  metaMap: ReadonlyMap<string, ProviderRuntimeMeta>;
  providerMetaUnavailable?: boolean;
  cooldowns?: readonly ProviderCooldownEntry[] | null;
  nowMs: number;
  requestedProvider?: string | null;
  requestedModel?: string | null;
  supportedModelsByProvider?: ReadonlyMap<string, ReadonlySet<string>> | null;
  /** When true and requestedModel is non-empty, slots without explicit model proof are rejected. */
  requireModelCompatibility?: boolean;
  getSlotAccountIdentity?: (providerId: string) => SlotAccountIdentity | null;
  /** When true, cached reports are expired/invalidated and NO slot may be admitted. */
  reportsExpired?: boolean;
  /** When true, cached reports are NOT fresh enough to authorize paid credits burn. */
  creditsBurnStale?: boolean;
  creditsBurnFreshTtlMs?: number;
}

export type SameFamilyTargetExclusionReason =
  | "requested_slot"
  | "wrong_family"
  | "unverified_family"
  | "metered"
  | "not_healthy"
  | "reports_expired"
  | "stale_credits_balance"
  | "same_account_alias"
  | "cooldown_alias"
  | "model_incompatible";

export interface PartitionSameFamilyTargetsResult {
  eligible: SameFamilySlotEvaluation[];
  excludedReasons: Map<string, SameFamilyTargetExclusionReason>;
}

/**
 * Shared final eligibility partitioner used by BOTH `smart-router:host-summary` (`Preferred · <Family>`)
 * and `selectSameFamilyDirectReroute` (`agent.create.before`). Returning both `eligible` targets and
 * exact per-slot `excludedReasons` structurally prevents contradictory summaries such as
 * `none healthy (slot: healthy)`.
 */
export function partitionSameFamilyTargets(
  input: FilterEligibleSameFamilyTargetsInput,
): PartitionSameFamilyTargetsResult {
  const excludedReasons = new Map<string, SameFamilyTargetExclusionReason>();
  if (input.reportsExpired) {
    for (const entry of input.evaluated) {
      excludedReasons.set(entry.provider, "reports_expired");
    }
    return { eligible: [], excludedReasons };
  }

  const reportBySource = new Map<string, NormalizedUsageReport>();
  for (const r of input.reports) {
    if (!reportBySource.has(r.sourceId)) reportBySource.set(r.sourceId, r);
  }

  const requestedIdentity = input.requestedProvider
    ? (input.getSlotAccountIdentity?.(input.requestedProvider) ?? null)
    : null;
  const requestedModel = input.requestedModel?.trim() || "";
  const cooledIdentities: SlotAccountIdentity[] = [];
  for (const cd of input.cooldowns ?? []) {
    const untilMs = Date.parse(cd.untilIso);
    if (!Number.isFinite(untilMs) || untilMs <= input.nowMs) continue;
    if (requestedModel && !appliesToModel(cd, cd.provider, requestedModel)) continue;
    const identity = input.getSlotAccountIdentity?.(cd.provider) ?? null;
    if (identity && (identity.accountId || identity.accountLabel)) {
      cooledIdentities.push(identity);
    }
  }

  const freshTtlMs = input.creditsBurnFreshTtlMs ?? DEFAULT_CREDITS_BURN_FRESH_TTL_MS;

  const eligible: SameFamilySlotEvaluation[] = [];
  for (const entry of input.evaluated) {
    if (input.requestedProvider && entry.provider === input.requestedProvider) {
      excludedReasons.set(entry.provider, "requested_slot");
      continue;
    }
    if (entry.baseFamily !== input.baseFamily) {
      excludedReasons.set(entry.provider, "wrong_family");
      continue;
    }
    const verifiedFamily = resolveVerifiedSameFamily({
      providerId: entry.provider,
      metaMap: input.metaMap,
      providerMetaUnavailable: input.providerMetaUnavailable,
    });
    if (verifiedFamily !== input.baseFamily) {
      excludedReasons.set(entry.provider, "unverified_family");
      continue;
    }
    if (entry.evaluation.isMetered) {
      excludedReasons.set(entry.provider, "metered");
      continue;
    }
    if (entry.evaluation.status !== "healthy") {
      excludedReasons.set(entry.provider, "not_healthy");
      continue;
    }

    const entryReport = reportBySource.get(entry.provider);
    // Never initiate paid credits burn without verified fresh balance observation (P0 #3).
    if (entry.evaluation.usingCreditsBurn) {
      if (
        !isCreditsBurnReportFresh({
          report: entryReport,
          nowMs: input.nowMs,
          creditsBurnStale: input.creditsBurnStale,
          freshTtlMs,
        })
      ) {
        excludedReasons.set(entry.provider, "stale_credits_balance");
        continue;
      }
    }

    // Exclude aliases sharing the same underlying account as the requested slot or any cooled slot (P1 #7).
    const siblingIdentity = input.getSlotAccountIdentity?.(entry.provider) ?? null;
    if (siblingIdentity) {
      if (requestedIdentity && isSameSlotAccountIdentity(requestedIdentity, siblingIdentity)) {
        excludedReasons.set(entry.provider, "same_account_alias");
        continue;
      }
      if (cooledIdentities.some((cooled) => isSameSlotAccountIdentity(cooled, siblingIdentity))) {
        excludedReasons.set(entry.provider, "cooldown_alias");
        continue;
      }
    }

    // Verify model compatibility when a concrete model is requested (P2 #15).
    if (requestedModel && input.supportedModelsByProvider) {
      const supported = input.supportedModelsByProvider.get(entry.provider);
      if (input.requireModelCompatibility) {
        if (!supported || supported.size === 0 || !supported.has(requestedModel)) {
          excludedReasons.set(entry.provider, "model_incompatible");
          continue;
        }
      } else if (supported && supported.size > 0 && !supported.has(requestedModel)) {
        excludedReasons.set(entry.provider, "model_incompatible");
        continue;
      }
    }

    eligible.push(entry);
  }

  eligible.sort(compareSameFamilyHealthySlots);
  return { eligible, excludedReasons };
}

export function filterEligibleSameFamilyTargets(
  input: FilterEligibleSameFamilyTargetsInput,
): SameFamilySlotEvaluation[] {
  return partitionSameFamilyTargets(input).eligible;
}

const DIRECT_REROUTE_TRIGGER_STATUSES: ReadonlySet<CandidateEvaluation["status"]> = new Set([
  "weekly_exhausted",
  "session_exhausted",
  "disabled_on_host",
  "unavailable_on_host",
  "paused_globally",
  "in_cooldown",
  "protected_free_plan",
  "unauthenticated",
]);

export type SameFamilyDirectRerouteResult =
  | {
      reroute: true;
      targetProvider: string;
      targetEvaluation: CandidateEvaluation;
      requestedEvaluation: CandidateEvaluation;
      triggerReason: string;
    }
  | {
      reroute: false;
      reason:
        | "unverified_family"
        | "reports_expired"
        | "requested_healthy"
        | "requested_usage_unknown"
        | "requested_metered"
        | "no_healthy_sibling";
      requestedEvaluation: CandidateEvaluation | null;
    };

export function selectSameFamilyDirectReroute(input: {
  requestedProvider: string;
  requestedModel?: string | null;
  baseFamily: ProviderBaseFamily;
  slotIds: readonly string[];
  routes: readonly SmartRouteConfig[];
  policy: RoutingPolicyConfig;
  reports: readonly NormalizedUsageReport[];
  availableProviders?: ReadonlySet<string> | null;
  disabledProviders?: ReadonlySet<string> | null;
  disabledFamilies?: ReadonlySet<ProviderBaseFamily> | readonly ProviderBaseFamily[] | null;
  providerControls?: Readonly<Record<string, ProviderControlConfig>> | null;
  providerMeta?: ReadonlyMap<string, ProviderRuntimeMeta> | readonly ProviderRuntimeMeta[] | null;
  providerMetaUnavailable?: boolean;
  knownProtectedProviders?: ReadonlySet<string> | null;
  knownCreditsProviders?: ReadonlySet<string> | null;
  revokedCreditsProviders?: ReadonlySet<string> | null;
  cooldowns?: readonly ProviderCooldownEntry[] | null;
  nowMs: number;
  /** Optional catalog model lists per provider to reject unknown/incompatible siblings (P2 #15). */
  supportedModelsByProvider?: ReadonlyMap<string, ReadonlySet<string>> | null;
  /** When true and requestedModel is non-empty, siblings without explicit model proof are rejected. */
  requireModelCompatibility?: boolean;
  /** Pairwise underlying account identity resolver for same-account and cooldown alias checks (P1 #7). */
  getSlotAccountIdentity?: (providerId: string) => SlotAccountIdentity | null;
  /** When true, cached reports are expired/invalidated and auto-reroute must fail closed (P1 #10). */
  reportsExpired?: boolean;
  /** When true, cached reports are stale so siblings requiring credits burn are excluded (P0 #3). */
  reportsStale?: boolean;
  creditsBurnFreshTtlMs?: number;
  strictNoCreditsBurn?: boolean;
  getAccountKey?: (providerId: string) => string | null;
  reboundedAfterDeclaredAtByProvider?: ReadonlyMap<string, boolean> | null;
}): SameFamilyDirectRerouteResult {
  if (input.reportsExpired) {
    return { reroute: false, reason: "reports_expired", requestedEvaluation: null };
  }
  const metaMap =
    input.providerMeta instanceof Map
      ? input.providerMeta
      : buildProviderMetaMap(input.providerMeta as readonly ProviderRuntimeMeta[] | undefined);
  // P0 #1: Never authorize auto-reroute for a custom slot whose family wasn't confirmed by loaded config.
  const verifiedRequestedFamily = resolveVerifiedSameFamily({
    providerId: input.requestedProvider,
    metaMap,
    providerMetaUnavailable: input.providerMetaUnavailable,
  });
  if (verifiedRequestedFamily !== input.baseFamily) {
    return { reroute: false, reason: "unverified_family", requestedEvaluation: null };
  }

  const allSlotIds = Array.from(new Set([input.requestedProvider, ...input.slotIds]));
  const evaluated = evaluateSameFamilySlots({
    baseFamily: input.baseFamily,
    slotIds: allSlotIds,
    model: input.requestedModel,
    routes: input.routes,
    policy: input.policy,
    reports: input.reports,
    availableProviders: input.availableProviders,
    disabledProviders: input.disabledProviders,
    disabledFamilies: input.disabledFamilies,
    providerControls: input.providerControls,
    providerMeta: metaMap,
    providerMetaUnavailable: input.providerMetaUnavailable,
    knownProtectedProviders: input.knownProtectedProviders,
    knownCreditsProviders: input.knownCreditsProviders,
    revokedCreditsProviders: input.revokedCreditsProviders,
    cooldowns: input.cooldowns,
    nowMs: input.nowMs,
    // Always ban Free/credits-only targets unconditionally even if excludeFreePlans=false (P1 #5).
    enforceFreeBan: true,
    creditsBurnStale: input.reportsStale,
    creditsBurnFreshTtlMs: input.creditsBurnFreshTtlMs,
    strictNoCreditsBurn: input.strictNoCreditsBurn,
    getAccountKey: input.getAccountKey,
    reboundedAfterDeclaredAtByProvider: input.reboundedAfterDeclaredAtByProvider,
  });

  const requestedEntry = evaluated.find((e) => e.provider === input.requestedProvider) ?? null;
  if (!requestedEntry) {
    return { reroute: false, reason: "no_healthy_sibling", requestedEvaluation: null };
  }
  const reqEval = requestedEntry.evaluation;
  if (reqEval.isMetered) {
    return { reroute: false, reason: "requested_metered", requestedEvaluation: reqEval };
  }
  if (reqEval.status === "healthy") {
    return { reroute: false, reason: "requested_healthy", requestedEvaluation: reqEval };
  }
  const shouldReroute =
    DIRECT_REROUTE_TRIGGER_STATUSES.has(reqEval.status) ||
    (reqEval.status === "usage_unknown" && reqEval.hasProtectedCredits === true);
  if (!shouldReroute) {
    return { reroute: false, reason: "requested_usage_unknown", requestedEvaluation: reqEval };
  }

  const healthySiblings = filterEligibleSameFamilyTargets({
    evaluated,
    baseFamily: input.baseFamily,
    reports: input.reports,
    metaMap,
    providerMetaUnavailable: input.providerMetaUnavailable,
    cooldowns: input.cooldowns,
    nowMs: input.nowMs,
    requestedProvider: input.requestedProvider,
    requestedModel: input.requestedModel,
    supportedModelsByProvider: input.supportedModelsByProvider,
    requireModelCompatibility: input.requireModelCompatibility,
    getSlotAccountIdentity: input.getSlotAccountIdentity,
    reportsExpired: input.reportsExpired,
    creditsBurnStale: input.reportsStale,
    creditsBurnFreshTtlMs: input.creditsBurnFreshTtlMs,
  });

  const chosen = healthySiblings[0];
  if (!chosen) {
    return { reroute: false, reason: "no_healthy_sibling", requestedEvaluation: reqEval };
  }

  return {
    reroute: true,
    targetProvider: chosen.provider,
    targetEvaluation: chosen.evaluation,
    requestedEvaluation: reqEval,
    triggerReason: reqEval.skipReason ?? reqEval.status,
  };
}
