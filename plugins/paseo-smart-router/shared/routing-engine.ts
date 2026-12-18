import {
  buildProviderMetaMap,
  isAntigravityFamily,
  isClaudeFamily,
  isCodexFamily,
  resolveEffectiveBillingMode,
  resolveProviderBaseFamily,
  toDisabledFamilySet,
  type ProviderBaseFamily,
  type ProviderCooldownEntry,
  type ProviderRuntimeMeta,
} from "./provider-family";
import {
  getCodexCreditsRemaining,
  hasConflictingUsageReports,
  hasPaidSubscriptionCredits,
  hasSubscriptionQuotaWindows,
  isFiveHourSessionWindow,
  isPaidSubscriptionPlanReport,
  isPartnerModel,
  isProtectedPaidCreditsReport,
  isWeeklySubscriptionWindow,
  type NormalizedUsageReport,
  type NormalizedUsageWindow,
} from "./usage-types";
import type { CodexFastReason, RouteReasonCode } from "./route-metadata";
import type {
  CodexFastPolicyConfig,
  ProviderControlConfig,
  RouteCandidate,
  RouteTier,
  RoutingPolicyConfig,
  SmartRouteConfig,
} from "./settings";

const DEFAULT_WEEKLY_WINDOW_MS = 7 * 24 * 3_600_000;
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
  isMetered?: boolean;
  hasProtectedCredits?: boolean;
  creditsRemaining?: number | null;
  usingCreditsBurn?: boolean;
  weeklyUsedPct: number | null;
  weeklyRemainingPct: number | null;
  weeklyResetsAt: string | null;
  hoursToReset: number | null;
  sessionUsedPct: number | null;
  sessionRemainingPct: number | null;
  isExpiring: boolean;
  burnUrgency: number | null;
  skipReason: string | null;
  quotaSummary: string | null;
}

export interface CodexFastDecision {
  fastOn: boolean;
  serviceTier: string;
  reason: CodexFastReason;
  aheadPp: number | null;
  usedPct: number | null;
  elapsedPct: number | null;
  remainingHours: number | null;
  summary: string;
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
  route: SmartRouteConfig;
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
  preferSameFamily?: ProviderBaseFamily | null;
  forbidMetered?: boolean;
  nowMs: number;
  codexFastPrevState?: boolean;
  codexFastPrevStateByProvider?: Readonly<Record<string, boolean>> | null;
  excludeCandidates?: ReadonlyArray<{ provider: string; model?: string | null }>;
  requireHealthy?: boolean;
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
    const specificWeekly = windows.find((w) => {
      const id = w.id.toLowerCase();
      if (!id.startsWith("seven_day_")) return false;
      const suffix = id.slice("seven_day_".length);
      return suffix.length > 0 && lowerModel.includes(suffix);
    });
    const weekly =
      specificWeekly ??
      windows.find((w) => /^(?:weekly|seven_day)$/i.test(w.id)) ??
      windows.find((w) => /week/i.test(w.id) || (w.durationSeconds ?? 0) >= 86_400) ??
      null;
    const session =
      windows.find((w) => /^(?:five_hour|session|5h)$/i.test(w.id)) ??
      windows.find((w) => {
        const d = w.durationSeconds ?? 0;
        return d > 0 && d < 86_400;
      }) ??
      null;
    return { weekly, session };
  }

  if (baseFamily === "codex" || provider === "codex") {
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

export function evaluateCodexFastDecision(input: {
  policy: CodexFastPolicyConfig;
  report: NormalizedUsageReport | undefined;
  nowMs: number;
  prevFastOn?: boolean;
}): CodexFastDecision {
  const { policy, report, nowMs, prevFastOn } = input;
  if (!policy.enabled) {
    return {
      fastOn: false,
      serviceTier: policy.normalValue,
      reason: "disabled",
      aheadPp: null,
      usedPct: null,
      elapsedPct: null,
      remainingHours: null,
      summary: "动态 Codex Fast 已关闭",
    };
  }

  if (!report || report.status !== "available") {
    return {
      fastOn: true,
      serviceTier: policy.fastValue,
      reason: "default_on_no_usage",
      aheadPp: null,
      usedPct: null,
      elapsedPct: null,
      remainingHours: null,
      summary: "无实时周额度读数，默认开启 Fast",
    };
  }

  const { weekly } = selectPoolWindows("codex", "", report.windows, "codex");
  const usedPct = weekly ? resolveUsedPct(weekly) : null;
  const remainingPct = weekly ? resolveRemainingPct(weekly) : null;
  const resetMs = weekly ? parseFutureMs(weekly.resetsAt, nowMs) : null;

  if (usedPct === null || remainingPct === null || resetMs === null) {
    return {
      fastOn: true,
      serviceTier: policy.fastValue,
      reason: "default_on_no_usage",
      aheadPp: null,
      usedPct,
      elapsedPct: null,
      remainingHours: null,
      summary: "周窗口不完整，默认开启 Fast",
    };
  }

  const windowMs =
    typeof weekly?.durationSeconds === "number" && weekly.durationSeconds > 0
      ? weekly.durationSeconds * 1000
      : DEFAULT_WEEKLY_WINDOW_MS;
  const remainingMs = Math.max(0, resetMs - nowMs);
  const remainingHours = remainingMs / 3_600_000;
  const elapsedPct = clamp(((windowMs - remainingMs) / windowMs) * 100, 0, 100);
  const aheadPp = usedPct - elapsedPct;

  if (remainingHours <= policy.sprintHours && remainingPct > policy.sprintMinRemainingPct) {
    return {
      fastOn: true,
      serviceTier: policy.fastValue,
      reason: "expiring_sprint",
      aheadPp,
      usedPct,
      elapsedPct,
      remainingHours,
      summary: `临近重置冲刺（剩 ${formatDurationCompact(remainingHours)} / 余 ${Math.round(remainingPct)}%），开启 Fast`,
    };
  }

  if (usedPct >= policy.disableUsedPct) {
    return {
      fastOn: false,
      serviceTier: policy.normalValue,
      reason: "used_cutoff",
      aheadPp,
      usedPct,
      elapsedPct,
      remainingHours,
      summary: `周已用 ${Math.round(usedPct)}% ≥ ${policy.disableUsedPct}%，降为标准档`,
    };
  }

  if (aheadPp >= policy.disableAheadPp) {
    return {
      fastOn: false,
      serviceTier: policy.normalValue,
      reason: "pace_throttled",
      aheadPp,
      usedPct,
      elapsedPct,
      remainingHours,
      summary: `周进度超前 +${Math.round(aheadPp)}pp ≥ +${policy.disableAheadPp}pp，降为标准档`,
    };
  }

  if (aheadPp <= policy.resumeAheadPp) {
    const roundedAhead = Math.round(aheadPp);
    const summary =
      usedPct <= 5
        ? "周额度充足"
        : roundedAhead <= 0
          ? "周消耗节奏平稳"
          : `周消耗略快（+${roundedAhead}pp）`;
    return {
      fastOn: true,
      serviceTier: policy.fastValue,
      reason: "pace_healthy",
      aheadPp,
      usedPct,
      elapsedPct,
      remainingHours,
      summary,
    };
  }

  const held = prevFastOn ?? true;
  return {
    fastOn: held,
    serviceTier: held ? policy.fastValue : policy.normalValue,
    reason: "hysteresis_hold",
    aheadPp,
    usedPct,
    elapsedPct,
    remainingHours,
    summary: `周进度 +${Math.round(aheadPp)}pp 位于滞回区，维持${held ? " Fast" : "标准档"}`,
  };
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
  providerId: string,
  cooldowns: readonly ProviderCooldownEntry[] | null | undefined,
  nowMs: number,
): { entry: ProviderCooldownEntry; remainingHours: number } | null {
  if (!cooldowns || cooldowns.length === 0) return null;
  for (const entry of cooldowns) {
    if (entry.provider !== providerId) continue;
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
  const anyReportMetered = reports.some((r) => r.billingHint === "metered");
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
  const matchingReports = input.reports.filter((r) => r.sourceId === candidate.provider);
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
  const canBurnCreditsNow =
    baseFamily === "codex" &&
    !hasRealMeteredCredentials &&
    allowCreditsBurn &&
    report !== undefined &&
    report.status === "available" &&
    isPaidSubscriptionPlanReport(report) &&
    !isProtectedPaidCreditsReport(report) &&
    creditsRemaining !== null &&
    creditsRemaining > 0;
  // Paid-subscription credits protection is decoupled from `policy.excludeFreePlans` and always
  // guards against fail-open / manual-pin spillover unless verified positive credits remain with
  // explicit `allowCreditsBurn`.
  const hasProtectedCredits =
    baseFamily === "codex" &&
    !hasRealMeteredCredentials &&
    !canBurnCreditsNow &&
    (creditsRemaining !== null ||
      Boolean(input.knownCreditsProviders?.has(candidate.provider)) ||
      allowCreditsBurn);

  const base: CandidateEvaluation = {
    candidate,
    index,
    status: "usage_unknown",
    baseFamily,
    isMetered,
    ...(hasProtectedCredits ? { hasProtectedCredits: true } : {}),
    ...(creditsRemaining !== null ? { creditsRemaining } : {}),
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

  if (input.disabledProviders?.has(candidate.provider)) {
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
    meta?.authStatus === "unauthenticated" ||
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

  // Always enforce Free / paid-credits protection for Codex-family accounts before cooldown or metered checks
  // so neither cooldown nor a manual billing override can expose a protected free/credits account.
  if (
    input.policy.excludeFreePlans &&
    baseFamily === "codex" &&
    !meta?.hasApiKeyEnv &&
    !anyReportMetered &&
    (matchingReports.some((r) => isProtectedPaidCreditsReport(r)) ||
      Boolean(input.knownProtectedProviders?.has(candidate.provider)))
  ) {
    return {
      ...base,
      status: "protected_free_plan",
      skipReason: "检测到 Free 计划或付费 credits 账户，已隔离保护",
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

  const activeCooldown = findActiveCooldown(candidate.provider, input.cooldowns, input.nowMs);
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
      !input.forbidMetered && input.policy.exhaustionBehavior === "allow_fallback_tier";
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
      status: "usage_unknown",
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
  const hoursToReset =
    weeklyResetMs !== null
      ? Math.max(MIN_HOURS_TO_RESET, (weeklyResetMs - input.nowMs) / 3_600_000)
      : null;

  const sessionUsedPct = session ? resolveUsedPct(session) : null;
  const sessionRemainingPct = session ? resolveRemainingPct(session) : null;

  const summaryParts: string[] = [];
  if (weeklyRemainingPct !== null) {
    const resetSuffix = hoursToReset !== null ? ` / ${formatDurationCompact(hoursToReset)}` : "";
    summaryParts.push(`周余 ${Math.round(weeklyRemainingPct)}%${resetSuffix}`);
  }
  if (sessionRemainingPct !== null) {
    summaryParts.push(`5h 余 ${Math.round(sessionRemainingPct)}%`);
  }
  const quotaSummary = summaryParts.length > 0 ? summaryParts.join(" · ") : "配额未知";

  if (weeklyUsedPct === null && sessionUsedPct === null) {
    return {
      ...base,
      status: "usage_unknown",
      skipReason: "未返回有效配额窗口",
      quotaSummary,
    };
  }

  const weeklyExhausted = weeklyUsedPct !== null && weeklyUsedPct >= input.policy.weeklyCutoffPct;
  const sessionExhausted =
    sessionUsedPct !== null && sessionUsedPct >= input.policy.sessionCutoffPct;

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
        skipReason: `周已用 ${Math.round(weeklyUsedPct!)}% ≥ ${input.policy.weeklyCutoffPct}% 熔断线${hasProtectedCredits ? "（已保护剩余 credits）" : ""}`,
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
      skipReason: `5h 窗口已用 ${Math.round(sessionUsedPct!)}% ≥ ${input.policy.sessionCutoffPct}%${hasProtectedCredits ? "（已保护剩余 credits）" : ""}`,
      quotaSummary,
    };
  }

  const isExpiring =
    hoursToReset !== null &&
    weeklyRemainingPct !== null &&
    hoursToReset <= input.policy.expiringWindowHours &&
    weeklyRemainingPct > input.policy.expiringMinRemainingPct;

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
      report: codexReport,
      nowMs: input.nowMs,
      prevFastOn,
    });
    if (input.policy.codexFast.enabled) {
      mergedOptions.service_tier = codexFast.serviceTier;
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
  preferSameFamily?: ProviderBaseFamily | null,
): { chosen: CandidateEvaluation; reason: RouteReasonCode; summary: string } {
  // Always prioritize non-metered subscriptions over metered API candidates in the same tier.
  const subscriptions = healthy.filter((e) => !e.isMetered);
  let pool = subscriptions.length > 0 ? subscriptions : healthy;

  // During mid-session failover, prefer switching to another healthy account of the same provider family first.
  if (preferSameFamily) {
    const sameFamily = pool.filter((e) => e.baseFamily === preferSameFamily);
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

  if (strategy === "priority" || (pool.length === 1 && !narrowedByCreditsBurn)) {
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
    if (Math.abs(urgA - urgB) > 1e-6) return urgB - urgA;
    return a.index - b.index;
  });

  const chosen = sorted[0]!;
  if (chosen.isExpiring) {
    const hrs = chosen.hoursToReset !== null ? formatDurationCompact(chosen.hoursToReset) : "即将";
    return {
      chosen,
      reason: "expiring",
      summary: `临近重置优先（余 ${Math.round(chosen.weeklyRemainingPct ?? 0)}% / ${hrs}）`,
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

  const hasExhaustedOrExcludedSubscription = evaluations.some(
    (e) =>
      !e.isMetered &&
      (e.candidate.tier === "primary" || e.candidate.tier === "secondary") &&
      (e.status === "weekly_exhausted" ||
        e.status === "session_exhausted" ||
        e.status === "in_cooldown" ||
        e.status === "excluded"),
  );

  // Pass 1: Always exhaust qualifying subscription candidates across ALL tiers (primary -> secondary -> fallback)
  // before ever considering any metered API candidate.
  for (const tier of TIER_ORDER) {
    if (
      tier === "fallback" &&
      (hasExhaustedOrExcludedSubscription || input.requireHealthy === true) &&
      policy.exhaustionBehavior !== "allow_fallback_tier"
    ) {
      continue;
    }

    const tierSubs = evaluations.filter((e) => e.candidate.tier === tier && !e.isMetered);
    if (tierSubs.length === 0) continue;

    const healthySubs = tierSubs.filter((e) => e.status === "healthy");
    if (healthySubs.length > 0) {
      const { chosen, reason, summary } = pickFromHealthy(
        healthySubs,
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

    if (input.requireHealthy || policy.exhaustionBehavior === "fail_closed") continue;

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

  // Pass 2: Approved metered API slots only when explicitly opted in via allow_fallback_tier
  // and never during automatic mid-session failover (`forbidMetered`).
  if (!input.forbidMetered && policy.exhaustionBehavior === "allow_fallback_tier") {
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

  if (input.requireHealthy || policy.exhaustionBehavior === "fail_closed") {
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
  // never entering cooldown slots, never spilling onto credits-protected accounts, and never auto-escalating into metered API slots.
  const subscriptionFailOpen =
    evaluations.find(
      (e) =>
        !e.isMetered &&
        !e.hasProtectedCredits &&
        (e.candidate.tier === "primary" || e.candidate.tier === "secondary") &&
        e.status === "usage_unknown",
    ) ??
    evaluations.find(
      (e) =>
        !e.isMetered &&
        !e.hasProtectedCredits &&
        (e.candidate.tier === "primary" || e.candidate.tier === "secondary") &&
        (e.status === "weekly_exhausted" || e.status === "session_exhausted"),
    );
  const anyFailOpen =
    subscriptionFailOpen ??
    evaluations.find(
      (e) =>
        !e.isMetered &&
        !e.hasProtectedCredits &&
        (e.status === "weekly_exhausted" ||
          e.status === "session_exhausted" ||
          e.status === "usage_unknown"),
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
