import { z } from "zod";

export const normalizedUsageWindowSchema = z.object({
  id: z.string(),
  label: z.string(),
  usedPct: z.number().nullable(),
  remainingPct: z.number().nullable(),
  resetsAt: z.string().nullable(),
  durationSeconds: z.number().nullable().optional(),
  fiveHourDisabled: z.boolean().optional(),
});

export type NormalizedUsageWindow = z.output<typeof normalizedUsageWindowSchema>;

export const normalizedUsageBalanceSchema = z.object({
  id: z.string(),
  label: z.string(),
  remaining: z.number().nullable(),
  unit: z.string(),
});

export type NormalizedUsageBalance = z.output<typeof normalizedUsageBalanceSchema>;

export const normalizedUsageReportSchema = z.object({
  sourceId: z.string(),
  status: z.enum(["available", "unavailable", "error"]),
  planLabel: z.string().nullable(),
  accountLabel: z.string().nullable().optional(),
  ompGoogleUltra: z.boolean().optional(),
  ompGoogleProblem: z.enum(["rejected", "expired"]).optional(),
  authStatus: z.enum(["authenticated", "unauthenticated", "unknown"]).optional(),
  billingHint: z.enum(["subscription", "metered"]).optional(),
  hasUnknownCredits: z.boolean().optional(),
  observedAt: z.string().nullable().optional(),
  windows: z.array(normalizedUsageWindowSchema),
  balances: z.array(normalizedUsageBalanceSchema),
});

export type NormalizedUsageReport = z.output<typeof normalizedUsageReportSchema>;

export function isAntigravityProvider(provider: string): boolean {
  const lower = provider.trim().toLowerCase();
  return (
    lower === "better-paseo-antigravity" ||
    lower.startsWith("better-paseo-antigravity-") ||
    lower === "antigravity" ||
    lower.startsWith("antigravity-")
  );
}

export function isPartnerModel(model: string | null | undefined): boolean {
  if (!model) return false;
  return /(?:claude|opus|sonnet|haiku|gpt|o1|o3|o4|openai)/i.test(model);
}

export function hasFiniteWindowReading(window: NormalizedUsageWindow): boolean {
  return (
    (typeof window.usedPct === "number" && Number.isFinite(window.usedPct)) ||
    (typeof window.remainingPct === "number" && Number.isFinite(window.remainingPct))
  );
}

export function isThirtyDayFreeWindow(window: NormalizedUsageWindow): boolean {
  return (
    window.id === "2592000s" ||
    (typeof window.durationSeconds === "number" &&
      Number.isFinite(window.durationSeconds) &&
      window.durationSeconds >= 28 * 86_400)
  );
}

/**
 * Codex emits feature-scoped specialty windows such as `code_review:weekly` alongside general
 * `five_hour` / `weekly` subscription windows. Specialty windows must NOT prove general
 * subscription eligibility or substitute for general model quota.
 */
export function isSpecialtyQuotaWindow(window: NormalizedUsageWindow): boolean {
  const id = window.id.trim().toLowerCase();
  return id.includes(":") || /^code[_-]?review(?:[_-]|$)/i.test(id);
}

export function isFiveHourSessionWindow(window: NormalizedUsageWindow): boolean {
  if (isThirtyDayFreeWindow(window) || isSpecialtyQuotaWindow(window)) return false;
  if (typeof window.durationSeconds === "number" && Number.isFinite(window.durationSeconds)) {
    return window.durationSeconds >= 3_600 && window.durationSeconds <= 12 * 3_600;
  }
  return /five[_-]?hour|\b5h\b|5[_-]?hour/i.test(window.id);
}

export function isWeeklySubscriptionWindow(window: NormalizedUsageWindow): boolean {
  if (isThirtyDayFreeWindow(window) || isSpecialtyQuotaWindow(window)) return false;
  if (typeof window.durationSeconds === "number" && Number.isFinite(window.durationSeconds)) {
    return window.durationSeconds >= 3 * 86_400 && window.durationSeconds <= 14 * 86_400;
  }
  return /weekly|seven[_-]?day|\b7d\b|week/i.test(window.id);
}

export function hasSubscriptionQuotaWindows(report: NormalizedUsageReport): boolean {
  return report.windows.some(
    (w) =>
      hasFiniteWindowReading(w) &&
      !isThirtyDayFreeWindow(w) &&
      !isSpecialtyQuotaWindow(w) &&
      (isFiveHourSessionWindow(w) || isWeeklySubscriptionWindow(w)),
  );
}

export function isFreePlanReport(report: NormalizedUsageReport): boolean {
  if (report.planLabel && /\bfree\b/i.test(report.planLabel)) return true;
  if (
    report.sourceId === "omp" &&
    (report.ompGoogleUltra ?? report.windows.some((w) => w.id === "monthly"))
  ) {
    return false;
  }
  return report.windows.some(isThirtyDayFreeWindow);
}

export function isPaidSubscriptionPlanReport(report: NormalizedUsageReport): boolean {
  if (isFreePlanReport(report)) return false;
  if (!report.planLabel || !report.planLabel.trim()) return false;
  return hasSubscriptionQuotaWindows(report);
}

export type CodexCreditsState = "positive" | "zero" | "unknown" | "absent";

function isSpendingLimitBalance(balance: NormalizedUsageBalance): boolean {
  const id = balance.id.trim().toLowerCase();
  return /(?:^|[_-])(?:limit|cap|budget)(?:[_-]|$)/i.test(id) || /individual[_-]?limit/i.test(id);
}

function selectRealCodexCreditsBalances(
  balances: readonly NormalizedUsageBalance[],
): NormalizedUsageBalance[] {
  const creditsUnit = balances.filter((b) => b.unit.trim().toLowerCase() === "credits");
  if (creditsUnit.length === 0) return [];
  // Prefer the authoritative primary `credits` balance whenever present so secondary spending
  // caps (e.g. `individual_limit_credits: 11`) can never override an explicit `credits: 0`.
  const exactCredits = creditsUnit.filter((b) => b.id.trim().toLowerCase() === "credits");
  if (exactCredits.length > 0) return exactCredits;
  return creditsUnit.filter((b) => !isSpendingLimitBalance(b));
}

/**
 * Classifies Codex real credits balance cleanly into four states so an omitted `balances` field
 * (`"absent"`) never clears persisted `knownCreditsProviders` the way an explicit `0` (`"zero"`)
 * does, and spending caps (e.g. `individual_limit_credits`) are never mistaken for real credits.
 */
export function getCodexCreditsState(report: NormalizedUsageReport): CodexCreditsState {
  if (report.hasUnknownCredits === true) return "unknown";
  const realBalances = selectRealCodexCreditsBalances(report.balances);
  if (realBalances.length === 0) return "absent";
  let anyZero = false;
  let anyPositive = false;
  for (const b of realBalances) {
    if (b.remaining === null || typeof b.remaining !== "number" || !Number.isFinite(b.remaining)) {
      return "unknown";
    }
    if (b.remaining <= 0) {
      anyZero = true;
    } else {
      anyPositive = true;
    }
  }
  if (anyZero) return "zero";
  return anyPositive ? "positive" : "zero";
}

/**
 * Returns the positive finite real credits balance on a report, or `null` when none / zero / unknown.
 */
export function getCodexCreditsRemaining(report: NormalizedUsageReport): number | null {
  if (getCodexCreditsState(report) !== "positive") return null;
  let positive: number | null = null;
  for (const b of selectRealCodexCreditsBalances(report.balances)) {
    if (typeof b.remaining === "number" && Number.isFinite(b.remaining) && b.remaining > 0) {
      positive = positive === null ? b.remaining : Math.min(positive, b.remaining);
    }
  }
  return positive;
}

/**
 * True when a report must be unconditionally isolated under `policy.excludeFreePlans`:
 * - Free plans (`planLabel` matching `free` or 30-day free window `2592000s`)
 * - Accounts with unknown credits (`hasUnknownCredits` or `remaining === null`)
 * - Credits-only, unknown-plan, or windowless non-metered available accounts lacking valid
 *   5h/weekly paid subscription windows.
 *
 * Paid subscriptions (Plus/Pro/ProLite/Team with finite 5h/weekly windows) carrying positive
 * credits are NOT isolated here; their credits spillover protection is governed separately by
 * subscription cutoffs + per-slot `allowCreditsBurn`.
 */
export function isProtectedPaidCreditsReport(report: NormalizedUsageReport): boolean {
  if (isFreePlanReport(report)) return true;
  if (report.hasUnknownCredits === true) return true;
  const creditsState = getCodexCreditsState(report);
  if (creditsState === "unknown") return true;
  if (creditsState === "positive") {
    return !isPaidSubscriptionPlanReport(report);
  }
  if (
    report.status === "available" &&
    report.billingHint !== "metered" &&
    !hasSubscriptionQuotaWindows(report)
  ) {
    return true;
  }
  return false;
}

/**
 * True when a paid subscription report (not free/credits-only isolated) carries positive credits
 * that must not be burned automatically unless per-slot `allowCreditsBurn` is explicitly enabled.
 */
export function hasPaidSubscriptionCredits(report: NormalizedUsageReport): boolean {
  if (isProtectedPaidCreditsReport(report)) return false;
  if (!isPaidSubscriptionPlanReport(report)) return false;
  return getCodexCreditsState(report) === "positive";
}

/**
 * True when a report explicitly confirms zero credits (as opposed to omitting `balances`).
 */
export function hasConfirmedZeroCredits(report: NormalizedUsageReport): boolean {
  return getCodexCreditsState(report) === "zero";
}

/**
 * Multi-report conflict check for a single `sourceId`. `usage-cache` merges complementary
 * same-identity reports down to 1 entry, so >1 entries remaining for the same `sourceId`
 * indicate an unresolved identity, plan, protection, or billing conflict and must fail closed.
 */
export function hasConflictingUsageReports(
  matchingReports: readonly NormalizedUsageReport[],
): boolean {
  return matchingReports.length > 1;
}
