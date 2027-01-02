import { z } from "zod";
import {
  MIN_REAL_AGY_RESET_EPOCH_MS,
  antigravityPoolForModel,
  antigravityPoolForWindowId,
  classifyAntigravityPool,
  type AntigravityPoolId,
  type ClassifiedAntigravityPool,
} from "./antigravity-pool";
import { evaluateEffectiveExpiringWindow } from "./codex-fast";
import { isOmpUltra, matchesUsage } from "./omp-quota";
import {
  buildProviderMetaMap,
  cooldownModelPoolSchema,
  isAntigravityFamily,
  isClaudeFamily,
  isCodexFamily,
  isFamilyDisabled,
  providerBaseFamilySchema,
  resolveModelFamily,
  resolveProviderBaseFamily,
  type CooldownModelPool,
  type CooldownWindowKind,
  type ModelFamily,
  type ProviderBaseFamily,
  type ProviderCooldownEntry,
  type ProviderRuntimeMeta,
} from "./provider-family";
import {
  DEFAULT_EXPIRING_PUMP_CREDITS_WINDOW_HOURS,
  DEFAULT_EXPIRING_PUMP_MIN_CREDITS_REMAINING,
  DEFAULT_EXPIRING_PUMP_MIN_REMAINING_PCT,
  DEFAULT_REBOUND_MIN_DROP_PP,
  DEFAULT_REBOUND_MIN_REMAINING_PCT,
  DEFAULT_REBOUND_MIN_URGENCY_PCT_PER_HOUR,
  DEFAULT_SESSION_CUTOFF_PCT,
  DEFAULT_THAW_BELOW_PCT,
  DEFAULT_WEEKLY_CUTOFF_PCT,
  isBlockedByNoCreditsBurn,
  resolveAuthorizedExpiringFreeCreditsExpiresAtMs,
  type ExpiringSurplusPumpPolicyConfig,
  type ProviderControlConfig,
  type QuotaReboundPolicyConfig,
  type RoutingPolicyConfig,
} from "./settings";
import { isCreditsBurnReportFresh } from "./routing-engine";
import {
  getCodexCreditsRemaining,
  getCodexCreditsState,
  hasConflictingUsageReports,
  isFiveHourSessionWindow,
  isPaidSubscriptionPlanReport,
  isPartnerModel,
  isProtectedPaidCreditsReport,
  isSpecialtyQuotaWindow,
  isThirtyDayFreeWindow,
  isWeeklySubscriptionWindow,
  type CodexCreditsState,
  type NormalizedUsageReport,
  type NormalizedUsageWindow,
} from "./usage-types";

export const MAX_EVIDENCE_AGE_MS = 5 * 60_000;
export const CREDITS_PUMP_FRESH_TTL_MS = 60_000;
export const CREDITS_PUMP_MAX_FUTURE_SKEW_MS = 5_000;
export const MAX_FUTURE_SKEW_MS = 60_000;
export const MAX_CONFIRMATION_SPAN_MS = 30 * 60_000;
export const MAX_IDLE_POLL_GAP_MS = 15 * 60_000;
export const RESET_JITTER_TOLERANCE_MS = 15 * 60_000;
export const RESET_CYCLE_BUCKET_MS = 15 * 60_000;
export const HIGH_WATER_SPIKE_THRESHOLD_PP = 25;
export const SURPLUS_NORMAL_STOP_PCT = 95;
export const SURPLUS_EXPIRING_STOP_PCT = 98;
export const MANAGER_SHORT_WINDOW_MAX_USED_PCT = 85;
export const MIN_URGENCY_DELTA_PCT_PER_HOUR = 0.25;
export const BASELINE_URGENCY_MULTIPLIER = 1.35;
export const DEFERRED_SHORT_WINDOW_MAX_AGE_MS = 6 * 3_600_000;

export type EvidenceSourceKind = "cli" | "direct_probe" | "antigravity" | "omp_supplement";
export type TrackedWindowKind = "session" | "weekly" | "monthly";

export interface WindowSampleEvidence {
  windowId: string;
  label: string;
  windowKind: TrackedWindowKind;
  modelPool?: CooldownModelPool;
  usedPct: number;
  remainingPct: number;
  resetsAtMs: number | null;
  durationSeconds: number | null;
  fiveHourDisabled?: boolean;
}

export interface ProviderObservationEvidence {
  provider: string;
  accountKey: string | null;
  sourceKind: EvidenceSourceKind;
  probeId: string;
  /** Monotonic refresh cycle sequence so CLI + direct probe inside one refresh cannot double-confirm (H2). */
  refreshSeq?: number;
  probeStartedAtMs: number;
  observedAtMs: number;
  isConflicting: boolean;
  isMetered: boolean;
  isFreeOrProtected: boolean;
  hasPaidCredits: boolean;
  creditsState?: CodexCreditsState;
  creditsRemaining?: number | null;
  creditsObservedAtMs?: number | null;
  ompGoogleUltra?: boolean;
  authStatus: "authenticated" | "unauthenticated" | "unknown";
  planLabel: string | null;
  windows: readonly WindowSampleEvidence[];
}

export const pendingHighWaterSchema = z.object({
  firstRefreshSeq: z.number().int().optional(),
  usedPct: z.number().min(0).max(100),
  observedAtMs: z.number(),
  probeId: z.string().min(1).max(128),
  resetsAtMs: z.number().nullable(),
});

export const pendingReboundSchema = z.object({
  firstRefreshSeq: z.number().int().optional(),
  firstObservedAtMs: z.number(),
  firstProbeId: z.string().min(1).max(128),
  firstUsedPct: z.number().min(0).max(100),
  firstRemainingPct: z.number().min(0).max(100),
  firstResetsAtMs: z.number().nullable(),
  fromHighWaterUsedPct: z.number().min(0).max(100),
  fromResetsAtMs: z.number().nullable(),
});

export const deferredShortWindowWakeSchema = z.object({
  reboundKind: z.enum(["early_rebound", "scheduled_reset"]),
  dropEpisode: z.number().int().min(1),
  fromHighWaterUsedPct: z.number().min(0).max(100),
  reboundedUsedPct: z.number().min(0).max(100),
  reboundedRemainingPct: z.number().min(0).max(100),
  resetsAtMs: z.number().nullable(),
  fromResetsAtMs: z.number().nullable(),
  confirmedAtMs: z.number(),
  modelPool: cooldownModelPoolSchema.optional(),
});

export const quotaReboundWindowRecordSchema = z.object({
  provider: z.string().min(1).max(96),
  accountKey: z.string().min(1).max(128),
  windowId: z.string().min(1).max(96),
  windowKind: z.enum(["session", "weekly", "monthly"]),
  modelPool: cooldownModelPoolSchema.optional(),
  highWaterUsedPct: z.number().min(0).max(100),
  highWaterAtMs: z.number(),
  confirmedBaseline: z.boolean().default(false),
  resetsAtMs: z.number().nullable(),
  lastUsedPct: z.number().min(0).max(100),
  lastObservedAtMs: z.number(),
  lastProbeId: z.string().min(1).max(128),
  lastRefreshSeq: z.number().int().optional(),
  dropEpisode: z.number().int().min(0).default(0),
  pendingHighWater: pendingHighWaterSchema.nullable().optional(),
  pendingRebound: pendingReboundSchema.nullable().optional(),
  lastReboundAtMs: z.number().nullable().optional(),
  deferredShortWindowWake: deferredShortWindowWakeSchema.nullable().optional(),
});

export type QuotaReboundWindowRecord = z.output<typeof quotaReboundWindowRecordSchema>;

export const providerWindowCapabilitiesSchema = z.object({
  hasFiveHourWindow: z.boolean().default(false),
  hasWeeklyWindow: z.boolean().default(false),
  hasMonthlyWindow: z.boolean().default(false),
  hasGeminiPool: z.boolean().default(false),
  hasPartnerPool: z.boolean().default(false),
  updatedAtMs: z.number(),
});

export type ProviderWindowCapabilities = z.output<typeof providerWindowCapabilitiesSchema>;

export const quotaReboundDeliveryRecordSchema = z.object({
  status: z.enum(["claimed", "confirmed", "uncertain"]),
  targetKey: z.string().min(1).max(200),
  messageId: z.string().min(1).max(128),
  claimedAtMs: z.number(),
  confirmedAtMs: z.number().nullable().optional(),
});

export type QuotaReboundDeliveryRecord = z.output<typeof quotaReboundDeliveryRecordSchema>;

export interface ConfirmedQuotaReboundEvent {
  provider: string;
  accountKey: string;
  windowId: string;
  windowKind: TrackedWindowKind;
  modelPool?: CooldownModelPool;
  reboundKind: "early_rebound" | "scheduled_reset";
  fromHighWaterUsedPct: number;
  usedPct: number;
  remainingPct: number;
  dropPp: number;
  resetsAtMs: number | null;
  fromResetsAtMs: number | null;
  durationSeconds: number | null;
  observedAtMs: number;
  dropEpisode: number;
  urgencyBefore: number | null;
  urgencyAfter: number | null;
  baselineUrgency: number | null;
  hoursToReset: number | null;
  deferredResume?: boolean;
}

export function windowStateKey(provider: string, accountKey: string, windowId: string): string {
  return `${provider}::${accountKey}::${windowId}`;
}

export function capabilityKey(provider: string, accountKey: string): string {
  return `${provider}::${accountKey}`;
}

export function resetCycleBucket(resetsAtMs: number | null): string {
  if (resetsAtMs === null || !Number.isFinite(resetsAtMs)) return "none";
  return String(Math.round(resetsAtMs / RESET_CYCLE_BUCKET_MS));
}

export function formatUnactivatedCandidateKey(provider: string, accountKey: string): string {
  return `unactivated:${provider}:${accountKey}:3p-weekly`;
}

export function extractUnactivatedCandidateKeys(text: string | null | undefined): string[] {
  if (!text) return [];
  const matches = text.match(/unactivated:[^|,\s]+:3p-weekly/g);
  return matches ? Array.from(new Set(matches)) : [];
}

export function parseUnactivatedCandidateKey(
  key: string,
): { provider: string; accountKey: string } | null {
  if (!key.startsWith("unactivated:") || !key.endsWith(":3p-weekly")) return null;
  const inner = key.slice("unactivated:".length, -":3p-weekly".length);
  const colonIdx = inner.indexOf(":");
  if (colonIdx <= 0 || colonIdx === inner.length - 1) return null;
  return {
    provider: inner.slice(0, colonIdx),
    accountKey: inner.slice(colonIdx + 1),
  };
}

export function isSameResetCycle(a: number | null, b: number | null): boolean {
  if (a === null || b === null) return false;
  return Math.abs(a - b) <= RESET_JITTER_TOLERANCE_MS;
}

export function isFreshObservationTime(observedAtMs: number, nowMs: number): boolean {
  if (!Number.isFinite(observedAtMs)) return false;
  const age = nowMs - observedAtMs;
  return age >= -MAX_FUTURE_SKEW_MS && age <= MAX_EVIDENCE_AGE_MS;
}

/**
 * Unifies raw provider window IDs into canonical IDs across cooldown writes, wait jobs,
 * and pre-merge observation reads (F4), while keeping model-specific weekly windows
 * (`seven_day_*` / `weekly_model_*`) and Antigravity pools (`gemini-*` / `3p-*`) distinct.
 */
export function canonicalizeWindowId(params: {
  provider: string;
  rawId: string | null | undefined;
  windowKind?: TrackedWindowKind | "unknown";
  ompGoogleUltra?: boolean;
  providerMeta?: ReadonlyMap<string, ProviderRuntimeMeta> | readonly ProviderRuntimeMeta[] | null;
}): string | null {
  const rawId = params.rawId?.trim().toLowerCase() ?? "";
  if (!rawId) return null;
  if (params.ompGoogleUltra || rawId === "monthly" || /month/i.test(rawId)) {
    return "monthly";
  }
  const family = resolveProviderBaseFamily(params.provider, params.providerMeta);
  if (family === "better-paseo-antigravity" || isAntigravityFamily(params.provider, params.providerMeta)) {
    return rawId;
  }
  if (family === "claude" || isClaudeFamily(params.provider, params.providerMeta)) {
    if (rawId === "five_hour" || rawId === "5h" || rawId === "session") return "five_hour";
    if (rawId === "weekly" || rawId === "seven_day" || rawId === "7d") return "weekly";
    if (rawId.startsWith("seven_day_") || rawId.startsWith("weekly_model_")) return rawId;
    if (params.windowKind === "session") return "five_hour";
    if (params.windowKind === "weekly") return "weekly";
    return rawId;
  }
  if (
    rawId === "five_hour" ||
    rawId === "5h" ||
    rawId === "session" ||
    params.windowKind === "session"
  ) {
    return "five_hour";
  }
  if (
    rawId === "weekly" ||
    rawId === "seven_day" ||
    rawId === "7d" ||
    rawId === "week" ||
    params.windowKind === "weekly"
  ) {
    return "weekly";
  }
  return rawId;
}

export function canonicalizeWindowEvidence(params: {
  provider: string;
  windows: readonly NormalizedUsageWindow[];
  ompGoogleUltra?: boolean;
  providerMeta?: ReadonlyMap<string, ProviderRuntimeMeta> | readonly ProviderRuntimeMeta[] | null;
}): WindowSampleEvidence[] {
  const { provider, windows, ompGoogleUltra, providerMeta } = params;
  const family = resolveProviderBaseFamily(provider, providerMeta);
  const out = new Map<string, WindowSampleEvidence>();

  for (const w of windows) {
    if (isSpecialtyQuotaWindow(w)) continue;
    const isOmpMonthly =
      provider === "omp" && ompGoogleUltra === true && w.id.trim().toLowerCase() === "monthly";
    if (!isOmpMonthly && isThirtyDayFreeWindow(w)) continue;

    const rawUsed =
      typeof w.usedPct === "number" && Number.isFinite(w.usedPct) ? w.usedPct : null;
    const rawRem =
      typeof w.remainingPct === "number" && Number.isFinite(w.remainingPct) ? w.remainingPct : null;
    if (rawUsed === null && rawRem === null) continue;

    let usedPct: number;
    let remainingPct: number;
    if (isOmpMonthly && rawUsed !== null && rawUsed > 100) {
      // Valid over-quota OMP Ultra monthly readings (e.g. 105% / -5% or 0%) normalize to 100/0.
      if (rawRem !== null && rawRem > 0) continue;
      if (rawRem !== null && rawRem < 0 && Math.abs(rawUsed + rawRem - 100) > 2) continue;
      usedPct = 100;
      remainingPct = 0;
    } else if (isOmpMonthly && rawUsed === null && rawRem !== null && rawRem < 0) {
      usedPct = 100;
      remainingPct = 0;
    } else {
      // Reject out-of-range or internally inconsistent percentage readings (M3).
      if (rawUsed !== null && (rawUsed < 0 || rawUsed > 100)) continue;
      if (rawRem !== null && (rawRem < 0 || rawRem > 100)) continue;
      if (rawUsed !== null && rawRem !== null && Math.abs(rawUsed + rawRem - 100) > 2) continue;
      usedPct = rawUsed !== null ? rawUsed : 100 - rawRem!;
      remainingPct = rawRem !== null ? rawRem : 100 - rawUsed!;
    }
    const rawId = w.id.trim().toLowerCase();
    const isAgyProvider =
      family === "better-paseo-antigravity" || isAntigravityFamily(provider, providerMeta);
    const resetsAtMs = w.resetsAt ? Date.parse(w.resetsAt) : Number.NaN;
    const validResetMs =
      Number.isFinite(resetsAtMs) && (!isAgyProvider || resetsAtMs >= MIN_REAL_AGY_RESET_EPOCH_MS)
        ? resetsAtMs
        : null;
    const durationSeconds =
      typeof w.durationSeconds === "number" && Number.isFinite(w.durationSeconds) && w.durationSeconds > 0
        ? w.durationSeconds
        : null;

    let windowId: string;
    let windowKind: TrackedWindowKind;
    let modelPool: CooldownModelPool | undefined;

    if (isOmpMonthly) {
      windowId = "monthly";
      windowKind = "monthly";
    } else if (family === "better-paseo-antigravity" || isAntigravityFamily(provider, providerMeta)) {
      if (rawId === "gemini-weekly" || rawId === "gemini-5h" || rawId === "3p-weekly" || rawId === "3p-5h") {
        windowId = rawId;
        modelPool = rawId.startsWith("3p-") ? "3p" : "gemini";
        windowKind = rawId.endsWith("-5h") ? "session" : "weekly";
      } else {
        continue;
      }
    } else if (family === "claude" || isClaudeFamily(provider, providerMeta)) {
      if (rawId === "five_hour" || rawId === "5h" || rawId === "session") {
        windowId = "five_hour";
        windowKind = "session";
      } else if (rawId === "weekly" || rawId === "seven_day") {
        windowId = "weekly";
        windowKind = "weekly";
      } else if (rawId.startsWith("seven_day_") || rawId.startsWith("weekly_model_")) {
        windowId = rawId;
        windowKind = "weekly";
      } else if (isFiveHourSessionWindow(w)) {
        windowId = "five_hour";
        windowKind = "session";
      } else if (isWeeklySubscriptionWindow(w)) {
        windowId = "weekly";
        windowKind = "weekly";
      } else {
        continue;
      }
    } else if (family === "codex" || isCodexFamily(provider, providerMeta)) {
      if (isFiveHourSessionWindow(w)) {
        windowId = "five_hour";
        windowKind = "session";
      } else if (isWeeklySubscriptionWindow(w)) {
        windowId = "weekly";
        windowKind = "weekly";
      } else {
        continue;
      }
    } else {
      if (isFiveHourSessionWindow(w)) {
        windowId = "five_hour";
        windowKind = "session";
      } else if (isWeeklySubscriptionWindow(w)) {
        windowId = "weekly";
        windowKind = "weekly";
      } else {
        continue;
      }
    }

    // If duplicate canonical keys appear in a single raw report, keep the stricter (higher usedPct,
    // breaking ties by latest valid reset timestamp).
    const existing = out.get(windowId);
    if (
      !existing ||
      usedPct > existing.usedPct ||
      (usedPct === existing.usedPct && (validResetMs ?? 0) > (existing.resetsAtMs ?? 0))
    ) {
      out.set(windowId, {
        windowId,
        label: w.label?.trim() || windowId,
        windowKind,
        ...(modelPool ? { modelPool } : {}),
        usedPct,
        remainingPct,
        resetsAtMs: validResetMs,
        durationSeconds,
        ...(w.fiveHourDisabled === true || existing?.fiveHourDisabled === true
          ? { fiveHourDisabled: true }
          : {}),
      });
    } else if (w.fiveHourDisabled === true && existing.fiveHourDisabled !== true) {
      out.set(windowId, { ...existing, fiveHourDisabled: true });
    }
  }

  return Array.from(out.values());
}

export function updateCapabilitiesFromSample(
  existing: ProviderWindowCapabilities | undefined,
  sample: ProviderObservationEvidence,
  nowMs: number,
): ProviderWindowCapabilities {
  const next: ProviderWindowCapabilities = existing
    ? { ...existing, updatedAtMs: nowMs }
    : {
        hasFiveHourWindow: false,
        hasWeeklyWindow: false,
        hasMonthlyWindow: false,
        hasGeminiPool: false,
        hasPartnerPool: false,
        updatedAtMs: nowMs,
      };
  for (const w of sample.windows) {
    if (w.windowKind === "session") next.hasFiveHourWindow = true;
    if (w.windowKind === "weekly") next.hasWeeklyWindow = true;
    if (w.windowKind === "monthly") next.hasMonthlyWindow = true;
    if (w.modelPool === "gemini") next.hasGeminiPool = true;
    if (w.modelPool === "3p") next.hasPartnerPool = true;
  }
  return next;
}

/**
 * Exact-string legacy whitelist for pre-upgrade cooldown records lacking `trigger`/`windowKind` (H4).
 * Generic or unrecognized reasons never qualify for auto-thaw.
 */
export function classifyLegacyCooldownForThaw(
  entry: ProviderCooldownEntry,
): { windowKind: TrackedWindowKind; modelPool?: CooldownModelPool } | null {
  if (entry.trigger !== undefined) return null;
  const reason = entry.reason.trim();
  if (entry.scope === "google-ai-ultra") {
    return reason === "Google AI Ultra 月度额度达限" ? { windowKind: "monthly" } : null;
  }
  if (reason === "周额度已用满") {
    return { windowKind: "weekly", ...(entry.modelPool ? { modelPool: entry.modelPool } : {}) };
  }
  if (reason === "5h 窗口已用满") {
    return { windowKind: "session", ...(entry.modelPool ? { modelPool: entry.modelPool } : {}) };
  }
  return null;
}

export type CooldownThawSampleVerdict =
  | {
      eligible: true;
      observedAtMs: number;
      probeId: string;
      accountKey: string | null;
      windowKind: TrackedWindowKind;
      modelPool?: CooldownModelPool;
    }
  | { eligible: false; resetPending: boolean; reason: string };

export function evaluateCooldownThawCandidate(params: {
  entry: ProviderCooldownEntry;
  sample: ProviderObservationEvidence;
  nowMs: number;
  thawBelowPct?: number;
  weeklyCutoffPct?: number;
  sessionCutoffPct?: number;
  capabilities?: ProviderWindowCapabilities;
  providerMeta?: ReadonlyMap<string, ProviderRuntimeMeta> | readonly ProviderRuntimeMeta[] | null;
}): CooldownThawSampleVerdict {
  const { entry, sample, nowMs } = params;
  if (sample.provider !== entry.provider) {
    return { eligible: false, resetPending: false, reason: "provider_mismatch" };
  }
  if (entry.scope === "google-ai-ultra" && sample.ompGoogleUltra !== true) {
    return { eligible: false, resetPending: false, reason: "scope_mismatch" };
  }
  if (!entry.scope && sample.provider === "omp" && sample.ompGoogleUltra === true) {
    return { eligible: false, resetPending: false, reason: "scope_mismatch" };
  }
  if (sample.isConflicting || sample.authStatus === "unauthenticated" || sample.isFreeOrProtected) {
    return { eligible: false, resetPending: true, reason: "untrusted_sample" };
  }
  if (!isFreshObservationTime(sample.observedAtMs, nowMs)) {
    return { eligible: false, resetPending: false, reason: "stale_or_future_sample" };
  }

  const setAtMs = Date.parse(entry.setAt);
  if (!Number.isFinite(setAtMs)) {
    return { eligible: false, resetPending: false, reason: "invalid_set_at" };
  }
  // Causality guard (H2): sample must have been observed strictly after the cooldown was set,
  // and local probes must also have STARTED strictly after setAt.
  if (sample.observedAtMs <= setAtMs) {
    return { eligible: false, resetPending: false, reason: "pre_stop_observation" };
  }
  if (
    (sample.sourceKind === "direct_probe" || sample.sourceKind === "antigravity") &&
    sample.probeStartedAtMs <= setAtMs
  ) {
    return { eligible: false, resetPending: false, reason: "probe_started_before_stop" };
  }

  const thawBelow = params.thawBelowPct ?? DEFAULT_THAW_BELOW_PCT;
  const weeklyCutoff = params.weeklyCutoffPct ?? DEFAULT_WEEKLY_CUTOFF_PCT;
  const sessionCutoff = params.sessionCutoffPct ?? DEFAULT_SESSION_CUTOFF_PCT;

  let targetKind: TrackedWindowKind | null = null;
  let targetPool: CooldownModelPool | undefined = entry.modelPool;
  let requireNewCycle = false;

  if (entry.trigger === "explicit_error") {
    // Explicit rejections (OMP and non-OMP) NEVER thaw on same-cycle low readings (H3).
    if (entry.scope === "google-ai-ultra") {
      targetKind = "monthly";
    } else if (entry.windowKind === "weekly" || entry.windowKind === "session" || entry.windowKind === "monthly") {
      targetKind = entry.windowKind;
    } else {
      return { eligible: false, resetPending: false, reason: "explicit_error_untyped" };
    }
    requireNewCycle = true;
  } else if (entry.trigger === "threshold") {
    if (entry.scope === "google-ai-ultra") {
      targetKind = "monthly";
    } else if (entry.windowKind === "weekly" || entry.windowKind === "session" || entry.windowKind === "monthly") {
      targetKind = entry.windowKind;
    } else {
      return { eligible: false, resetPending: false, reason: "threshold_unknown_window" };
    }
  } else {
    const legacy = classifyLegacyCooldownForThaw(entry);
    if (!legacy) {
      return { eligible: false, resetPending: false, reason: "legacy_non_whitelisted" };
    }
    targetKind = legacy.windowKind;
    targetPool = legacy.modelPool;
  }

  // Validate Antigravity pool completeness BEFORE selecting/thawing so a partially consumed
  // weekly window missing its non-disabled 5h sibling never triggers a premature thaw (F9).
  const isAgyEntry = isAntigravityFamily(entry.provider, params.providerMeta);
  const agyClassifiedByPool = new Map<AntigravityPoolId, ClassifiedAntigravityPool<WindowSampleEvidence>>();
  if (isAgyEntry) {
    const inferredPool =
      targetPool ?? (entry.windowId ? antigravityPoolForWindowId(entry.windowId) ?? undefined : undefined);
    const requiredPools: AntigravityPoolId[] = inferredPool ? [inferredPool] : ["gemini", "3p"];
    for (const pool of requiredPools) {
      const classified = classifyAntigravityPool({
        pool,
        windows: sample.windows,
        nowMs,
        weeklyCutoffPct: weeklyCutoff,
        sessionCutoffPct: sessionCutoff,
      });
      if (classified.kind === "missing" || classified.kind === "incomplete") {
        return { eligible: false, resetPending: false, reason: "incomplete_antigravity_pools" };
      }
      agyClassifiedByPool.set(pool, classified);
    }
  }

  // Select target window(s) strictly matching the cooled scope, pool, and window kind (H5, H6, F4).
  let targetWindows: WindowSampleEvidence[] = [];
  if (entry.windowId) {
    const canonicalEntryWindowId = canonicalizeWindowId({
      provider: entry.provider,
      rawId: entry.windowId,
      windowKind: targetKind,
      ompGoogleUltra: entry.scope === "google-ai-ultra",
      providerMeta: params.providerMeta,
    });
    const exact = sample.windows.find(
      (w) =>
        w.windowId === entry.windowId ||
        (canonicalEntryWindowId !== null && w.windowId === canonicalEntryWindowId),
    );
    if (exact) {
      targetWindows = [exact];
    } else if (isAgyEntry && !requireNewCycle && targetKind === "session") {
      const reqPool =
        targetPool ??
        (canonicalEntryWindowId ? antigravityPoolForWindowId(canonicalEntryWindowId) : null);
      const classified = reqPool ? agyClassifiedByPool.get(reqPool) : undefined;
      if (classified && classified.kind === "unactivated" && classified.weekly) {
        targetWindows = [classified.weekly];
      }
    }
  } else if (targetKind === "monthly") {
    targetWindows = sample.windows.filter((w) => w.windowKind === "monthly");
  } else if (targetPool) {
    targetWindows = sample.windows.filter(
      (w) => w.windowKind === targetKind && w.modelPool === targetPool,
    );
    if (targetWindows.length === 0 && isAgyEntry && !requireNewCycle && targetKind === "session") {
      const classified = agyClassifiedByPool.get(targetPool);
      if (classified && classified.kind === "unactivated" && classified.weekly) {
        targetWindows = [classified.weekly];
      }
    }
  } else {
    targetWindows = sample.windows.filter((w) => w.windowKind === targetKind);
    // For unscoped Antigravity cooldowns, both known pools must be present when both pools exist.
    if (isAgyEntry) {
      const hasGemini = targetWindows.some((w) => w.modelPool === "gemini");
      const hasPartner = targetWindows.some((w) => w.modelPool === "3p");
      if (
        !hasPartner &&
        !requireNewCycle &&
        targetKind === "session" &&
        agyClassifiedByPool.get("3p")?.kind === "unactivated" &&
        agyClassifiedByPool.get("3p")?.weekly
      ) {
        targetWindows = [...targetWindows, agyClassifiedByPool.get("3p")!.weekly!];
      }
      if (
        !targetWindows.some((w) => w.modelPool === "gemini") ||
        !targetWindows.some((w) => w.modelPool === "3p")
      ) {
        return { eligible: false, resetPending: false, reason: "incomplete_antigravity_pools" };
      }
    }
  }

  if (targetWindows.length === 0) {
    return { eligible: false, resetPending: false, reason: "missing_target_window" };
  }

  const cutoff = targetKind === "session" ? sessionCutoff : weeklyCutoff;
  const effectiveThreshold = Math.min(thawBelow, cutoff);

  if (requireNewCycle) {
    // F5: Only an explicit provider reset boundary proves a new billing cycle; never treat
    // a fallback protection deadline (`untilIso`) as a real cycle boundary.
    const prevBoundaryMs = entry.resetsAt ? Date.parse(entry.resetsAt) : Number.NaN;
    if (!Number.isFinite(prevBoundaryMs)) {
      return { eligible: false, resetPending: false, reason: "explicit_error_missing_boundary" };
    }
    const allAdvanced = targetWindows.every(
      (w) => w.resetsAtMs !== null && w.resetsAtMs > prevBoundaryMs + RESET_JITTER_TOLERANCE_MS,
    );
    if (!allAdvanced) {
      return { eligible: false, resetPending: true, reason: "explicit_error_same_cycle" };
    }
  }

  for (const w of targetWindows) {
    if (w.usedPct >= effectiveThreshold) {
      return { eligible: false, resetPending: true, reason: "above_thaw_threshold" };
    }
  }

  return {
    eligible: true,
    observedAtMs: sample.observedAtMs,
    probeId: sample.probeId,
    accountKey: sample.accountKey,
    windowKind: targetKind,
    ...(targetPool ? { modelPool: targetPool } : {}),
  };
}

export interface StrictSubscriptionAdmissionResult {
  admitted: boolean;
  reason: string;
  isExpiring: boolean;
  shortWindowUsedPct: number | null;
  longWindowUsedPct: number | null;
}

/**
 * Strict subscription-only admission gate shared by Priority 1 early rebound resume and Priority 2
 * Manager surplus wakeup (C1, C3, H6). Never permits `allowCreditsBurn: true` slots, metered/Free
 * accounts, fail-open overrides, or missing historically-observed short windows.
 */
export function evaluateStrictSubscriptionAdmission(params: {
  provider: string;
  model: string | null | undefined;
  sample: ProviderObservationEvidence | undefined;
  policy: RoutingPolicyConfig;
  providerControls?: Readonly<Record<string, ProviderControlConfig>> | null;
  providerMeta?: ReadonlyMap<string, ProviderRuntimeMeta> | readonly ProviderRuntimeMeta[] | null;
  disabledProviders?: ReadonlySet<string> | null;
  disabledFamilies?: ReadonlySet<ProviderBaseFamily> | readonly ProviderBaseFamily[] | null;
  knownProtectedProviders?: ReadonlySet<string> | null;
  knownCreditsProviders?: ReadonlySet<string> | null;
  revokedCreditsProviders?: ReadonlySet<string> | null;
  getAccountKey?: (providerId: string) => string | null;
  cooldowns?: readonly ProviderCooldownEntry[] | null;
  capabilities?: ProviderWindowCapabilities;
  requiredBlockingWindowIds?: readonly string[];
  reboundedAfterDeclaredAtKeys?: ReadonlySet<string> | null;
  nowMs: number;
  requireShortWindowHeadroomForManager?: boolean;
}): StrictSubscriptionAdmissionResult {
  const deny = (
    reason: string,
    shortWindowUsedPct: number | null = null,
    longWindowUsedPct: number | null = null,
  ): StrictSubscriptionAdmissionResult => ({
    admitted: false,
    reason,
    isExpiring: false,
    shortWindowUsedPct,
    longWindowUsedPct,
  });

  const { provider, model, sample, policy, nowMs } = params;
  const control = params.providerControls?.[provider];
  const hasCreditsBalance = Boolean(
    sample?.hasPaidCredits ||
      sample?.creditsState === "positive" ||
      sample?.creditsState === "unknown" ||
      params.knownCreditsProviders?.has(provider),
  );
  const creditsFresh = sample
    ? isFreshCreditsObservationTime(sample.creditsObservedAtMs ?? sample.observedAtMs, nowMs)
    : false;
  // Whole-slot exclusion for revoked, paid, unmarked, expired, stale-balance, unauthorized-credits,
  // or account-mismatched slots; pure subscription slots and freshly verified authorized
  // `expiring_free` bonus credits slots remain eligible when their windows pass.
  const liveAccountKey = params.getAccountKey ? params.getAccountKey(provider) : sample?.accountKey;
  if (
    isBlockedByNoCreditsBurn(control, {
      nowMs,
      accountKey: liveAccountKey,
      sampleAccountKey: sample?.accountKey ?? null,
      providerId: provider,
      revokedProviders: params.revokedCreditsProviders,
      hasCreditsBalance,
      creditsFresh,
    })
  ) {
    return deny("credits_burn_slot_excluded");
  }
  if (control?.paused === true) return deny("paused_globally");
  if (params.disabledProviders?.has(provider)) return deny("disabled_on_host");
  const family = resolveProviderBaseFamily(provider, params.providerMeta);
  if (isFamilyDisabled(family, params.disabledFamilies)) return deny("family_disabled_on_host");
  if (params.knownProtectedProviders?.has(provider)) return deny("protected_account");

  const meta =
    params.providerMeta instanceof Map
      ? params.providerMeta.get(provider)
      : Array.isArray(params.providerMeta)
        ? params.providerMeta.find((m) => m.id === provider)
        : undefined;
  if (meta?.enabled === false) return deny("disabled_in_meta");
  if (meta?.hasApiKeyEnv || meta?.billingMode === "metered" || control?.billingMode === "metered") {
    return deny("metered_slot_excluded");
  }
  if (meta?.authStatus === "unauthenticated") return deny("unauthenticated");

  if (!sample) return deny("missing_fresh_sample");
  if (!sample.accountKey) return deny("missing_account_identity");
  if (sample.isConflicting) return deny("conflicting_reports");
  if (sample.isMetered || sample.isFreeOrProtected) return deny("non_subscription_slot");
  if (sample.authStatus === "unauthenticated") return deny("unauthenticated_sample");
  if (!isFreshObservationTime(sample.observedAtMs, nowMs)) return deny("stale_sample");

  // Active cooldown check (pool-aware for Antigravity, scope-aware for OMP Ultra).
  // Track whether ONLY session cooldown(s) block so callers can defer weekly rebounds cleanly (F10).
  let matchedAnyCooldown = false;
  let matchedNonSessionCooldown = false;
  for (const cd of params.cooldowns ?? []) {
    const untilMs = Date.parse(cd.untilIso);
    if (!Number.isFinite(untilMs) || untilMs <= nowMs) continue;
    if (cd.provider !== provider) continue;
    if (cd.scope === "google-ai-ultra") {
      if (isOmpUltra(provider, model) || sample.ompGoogleUltra === true) {
        return deny("in_cooldown");
      }
      continue;
    }
    if (cd.modelPool) {
      if (!model || !model.trim()) return deny("in_cooldown_unknown_pool");
      const targetPool: CooldownModelPool = isPartnerModel(model) ? "3p" : "gemini";
      if (cd.modelPool !== targetPool) continue;
    }
    matchedAnyCooldown = true;
    if (cd.windowKind !== "session") {
      matchedNonSessionCooldown = true;
    }
  }
  if (matchedNonSessionCooldown) {
    return deny("in_cooldown");
  }

  // Select applicable windows with strict completeness guarantees (H6, F9).
  let applicable: WindowSampleEvidence[] = [];
  let agyPoolClassified: ClassifiedAntigravityPool<WindowSampleEvidence> | null = null;
  if (family === "better-paseo-antigravity" || isAntigravityFamily(provider, params.providerMeta)) {
    if (!model || !model.trim()) return deny("antigravity_unknown_model_pool");
    const targetPool = antigravityPoolForModel(model);
    const classified = classifyAntigravityPool({
      pool: targetPool,
      windows: sample.windows,
      nowMs,
      weeklyCutoffPct: policy.weeklyCutoffPct,
      sessionCutoffPct: policy.sessionCutoffPct,
    });
    if (classified.kind === "missing" || classified.kind === "incomplete" || !classified.weekly) {
      return deny("incomplete_antigravity_pool_windows");
    }
    agyPoolClassified = classified;
    applicable = [classified.weekly, ...(classified.session ? [classified.session] : [])];
  } else if (provider === "omp" && (isOmpUltra(provider, model) || sample.ompGoogleUltra === true)) {
    const monthly = sample.windows.find((w) => w.windowKind === "monthly");
    if (!monthly) return deny("missing_monthly_window");
    applicable = [monthly];
  } else if (family === "claude" || isClaudeFamily(provider, params.providerMeta)) {
    const lowerModel = (model ?? "").trim().toLowerCase();
    const globalWeekly = sample.windows.find((w) => w.windowId === "weekly");
    const fiveHour = sample.windows.find((w) => w.windowId === "five_hour");
    const modelSpecific = lowerModel
      ? sample.windows.filter((w) => {
          if (w.windowId.startsWith("seven_day_")) {
            return lowerModel.includes(w.windowId.slice("seven_day_".length));
          }
          if (w.windowId.startsWith("weekly_model_")) {
            return lowerModel.includes(w.windowId.slice("weekly_model_".length));
          }
          return false;
        })
      : [];
    if (!globalWeekly && modelSpecific.length === 0) return deny("missing_claude_weekly");
    if (params.capabilities?.hasFiveHourWindow && !fiveHour) {
      return deny("missing_expected_five_hour_window");
    }
    applicable = [
      ...(globalWeekly ? [globalWeekly] : []),
      ...modelSpecific,
      ...(fiveHour ? [fiveHour] : []),
    ];
  } else {
    // Codex and other subscription providers: ProLite may legitimately have weekly-only,
    // while accounts that historically emitted five_hour must include it (H6).
    const weekly = sample.windows.find((w) => w.windowKind === "weekly");
    const fiveHour = sample.windows.find((w) => w.windowKind === "session");
    if (params.capabilities?.hasWeeklyWindow && !weekly) {
      return deny("missing_expected_weekly_window");
    }
    if (params.capabilities?.hasFiveHourWindow && !fiveHour) {
      return deny("missing_expected_five_hour_window");
    }
    if (!weekly && !fiveHour) return deny("missing_subscription_windows");
    applicable = [...(weekly ? [weekly] : []), ...(fiveHour ? [fiveHour] : [])];
  }

  // F8 & F9: Ensure every recorded blocking window ID on a waiting job is present in the fresh
  // sample, waiving an absent same-pool Antigravity `*-5h` window ONLY when the pool is
  // explicitly proven unactivated or `fiveHourDisabled` after reset.
  if (params.requiredBlockingWindowIds && params.requiredBlockingWindowIds.length > 0) {
    for (const rawReqId of params.requiredBlockingWindowIds) {
      const canonicalReqId =
        canonicalizeWindowId({
          provider,
          rawId: rawReqId,
          ompGoogleUltra: sample.ompGoogleUltra === true,
          providerMeta: params.providerMeta,
        }) ?? rawReqId;
      const found = sample.windows.find(
        (w) => w.windowId === rawReqId || w.windowId === canonicalReqId,
      );
      if (!found) {
        const reqPool = antigravityPoolForWindowId(canonicalReqId);
        const canWaiveDisabledFiveHour =
          agyPoolClassified !== null &&
          reqPool === agyPoolClassified.pool &&
          canonicalReqId === `${reqPool}-5h` &&
          (agyPoolClassified.kind === "unactivated" ||
            agyPoolClassified.weekly?.fiveHourDisabled === true);
        if (canWaiveDisabledFiveHour) {
          continue;
        }
        return deny("missing_required_blocking_window");
      }
      if (!applicable.includes(found)) {
        applicable = [...applicable, found];
      }
    }
  }

  let anyExpiring = false;
  let maxShortUsed: number | null = null;
  let maxLongUsed: number | null = null;

  // Check long-horizon windows before returning short-window cooldown/stop deferral (F10).
  for (const w of applicable) {
    if (w.windowKind === "session") continue;
    maxLongUsed = maxLongUsed === null ? w.usedPct : Math.max(maxLongUsed, w.usedPct);
    const winKey = sample.accountKey ? windowStateKey(provider, sample.accountKey, w.windowId) : null;
    const effective = evaluateEffectiveExpiringWindow({
      baseFamily: family,
      upstreamResetMs: w.resetsAtMs,
      durationSeconds: w.durationSeconds,
      remainingPct: w.remainingPct,
      observedAtMs: sample.observedAtMs,
      reboundedAfterDeclaredAt: Boolean(winKey && params.reboundedAfterDeclaredAtKeys?.has(winKey)),
      policy,
      nowMs,
    });
    const isExpiring = effective.isExpiring;
    if (isExpiring) anyExpiring = true;

    const longLimit = isExpiring
      ? Math.min(SURPLUS_EXPIRING_STOP_PCT, policy.weeklyCutoffPct)
      : Math.min(SURPLUS_NORMAL_STOP_PCT, policy.weeklyCutoffPct);
    if (w.usedPct >= longLimit) {
      return deny("long_window_above_stop", maxShortUsed, maxLongUsed);
    }
  }

  if (matchedAnyCooldown) {
    return deny("in_cooldown_session", maxShortUsed, maxLongUsed);
  }

  for (const w of applicable) {
    if (w.windowKind !== "session") continue;
    maxShortUsed = maxShortUsed === null ? w.usedPct : Math.max(maxShortUsed, w.usedPct);
    const sessionLimit = params.requireShortWindowHeadroomForManager
      ? Math.min(MANAGER_SHORT_WINDOW_MAX_USED_PCT, SURPLUS_NORMAL_STOP_PCT, policy.sessionCutoffPct)
      : Math.min(SURPLUS_NORMAL_STOP_PCT, policy.sessionCutoffPct);
    if (w.usedPct >= sessionLimit) {
      return deny("session_window_above_stop", maxShortUsed, maxLongUsed);
    }
  }

  return {
    admitted: true,
    reason: "ok",
    isExpiring: anyExpiring,
    shortWindowUsedPct: maxShortUsed,
    longWindowUsedPct: maxLongUsed,
  };
}

export function computeWindowUrgency(params: {
  remainingPct: number;
  resetsAtMs: number | null;
  nowMs: number;
  windowKind: TrackedWindowKind;
  durationSeconds: number | null;
}): { urgency: number | null; baseline: number | null; hoursToReset: number | null } {
  if (params.windowKind === "session") {
    return { urgency: null, baseline: null, hoursToReset: null };
  }
  const windowHours =
    params.durationSeconds && params.durationSeconds > 0
      ? params.durationSeconds / 3600
      : params.windowKind === "monthly"
        ? 30 * 24
        : 7 * 24;
  const baseline = 100 / windowHours;
  if (params.resetsAtMs === null || params.resetsAtMs <= params.nowMs) {
    return { urgency: null, baseline, hoursToReset: null };
  }
  const hoursToReset = Math.max(0.25, (params.resetsAtMs - params.nowMs) / 3_600_000);
  const urgency = params.remainingPct / hoursToReset;
  return { urgency, baseline, hoursToReset };
}

export function qualifiesForManagerUrgency(params: {
  event: ConfirmedQuotaReboundEvent;
  policy: RoutingPolicyConfig;
  reboundPolicy: QuotaReboundPolicyConfig;
}): boolean {
  const { event, policy, reboundPolicy } = params;
  if (event.windowKind === "session") return false;
  if (event.urgencyAfter === null || event.baselineUrgency === null || event.hoursToReset === null) {
    return false;
  }
  const isEarlyOrExpiring =
    event.reboundKind === "early_rebound" || event.hoursToReset <= policy.expiringWindowHours;
  if (!isEarlyOrExpiring) return false;

  const minUrgency = Math.max(
    reboundPolicy.managerMinUrgencyPctPerHour ?? DEFAULT_REBOUND_MIN_URGENCY_PCT_PER_HOUR,
    event.baselineUrgency * BASELINE_URGENCY_MULTIPLIER,
  );
  if (event.urgencyAfter < minUrgency) return false;
  // F6: Never treat missing prior urgency as 0; require provable urgency increase.
  if (event.urgencyBefore === null) return false;
  return event.urgencyAfter - event.urgencyBefore >= MIN_URGENCY_DELTA_PCT_PER_HOUR;
}

/**
 * Pure per-window state transition for high-water tracking, upward spike filtering (M3),
 * and double-reading rebound confirmation (H1, H2, M2).
 */
export function stepWindowReboundState(params: {
  existing: QuotaReboundWindowRecord | undefined;
  provider: string;
  accountKey: string;
  window: WindowSampleEvidence;
  observedAtMs: number;
  probeId: string;
  refreshSeq: number;
  nowMs: number;
  reboundPolicy: QuotaReboundPolicyConfig;
  cutoffPct: number;
}): {
  next: QuotaReboundWindowRecord;
  confirmed: ConfirmedQuotaReboundEvent | null;
  changed: boolean;
} {
  const { existing, provider, accountKey, window: w, observedAtMs, probeId, refreshSeq, nowMs, reboundPolicy, cutoffPct } =
    params;
  const minDropPp = reboundPolicy.minDropPp ?? DEFAULT_REBOUND_MIN_DROP_PP;
  const minRemainingPct = reboundPolicy.minRemainingPct ?? DEFAULT_REBOUND_MIN_REMAINING_PCT;

  // F6: Reject stale or future-skewed readings BEFORE any state transition.
  if (!Number.isSafeInteger(refreshSeq) || !isFreshObservationTime(observedAtMs, nowMs)) {
    return {
      next:
        existing ??
        {
          provider,
          accountKey,
          windowId: w.windowId,
          windowKind: w.windowKind,
          ...(w.modelPool ? { modelPool: w.modelPool } : {}),
          highWaterUsedPct: w.usedPct,
          highWaterAtMs: observedAtMs,
          confirmedBaseline: false,
          resetsAtMs: w.resetsAtMs,
          lastUsedPct: w.usedPct,
          lastObservedAtMs: observedAtMs,
          lastProbeId: probeId,
          dropEpisode: 0,
          pendingHighWater: null,
          pendingRebound: null,
          lastReboundAtMs: null,
          deferredShortWindowWake: null,
        },
      confirmed: null,
      changed: false,
    };
  }

  if (!existing) {
    return {
      next: {
        provider,
        accountKey,
        windowId: w.windowId,
        windowKind: w.windowKind,
        ...(w.modelPool ? { modelPool: w.modelPool } : {}),
        highWaterUsedPct: w.usedPct,
        highWaterAtMs: observedAtMs,
        confirmedBaseline: false,
        resetsAtMs: w.resetsAtMs,
        lastUsedPct: w.usedPct,
        lastObservedAtMs: observedAtMs,
        lastProbeId: probeId,
        lastRefreshSeq: refreshSeq,
        dropEpisode: 0,
        pendingHighWater: null,
        pendingRebound: null,
        lastReboundAtMs: null,
        deferredShortWindowWake: null,
      },
      confirmed: null,
      changed: true,
    };
  }

  // Reject out-of-order, cached-identical, or same-probe readings (H1, H2).
  if (
    observedAtMs <= existing.lastObservedAtMs ||
    probeId === existing.lastProbeId ||
    (existing.lastRefreshSeq !== undefined && refreshSeq <= existing.lastRefreshSeq)
  ) {
    return { next: existing, confirmed: null, changed: false };
  }

  const next: QuotaReboundWindowRecord = {
    ...existing,
    ...(w.modelPool ? { modelPool: w.modelPool } : {}),
    lastUsedPct: w.usedPct,
    lastObservedAtMs: observedAtMs,
    lastProbeId: probeId,
    lastRefreshSeq: refreshSeq,
  };

  // Cold-start baseline confirmation: if the first-ever reading was a transient spike (e.g. 99 -> 8),
  // adopt the lower reading as the real initial baseline without firing a fake rebound (M3).
  if (!existing.confirmedBaseline) {
    if (existing.highWaterUsedPct - w.usedPct >= minDropPp) {
      next.highWaterUsedPct = w.usedPct;
      next.highWaterAtMs = observedAtMs;
      next.resetsAtMs = w.resetsAtMs;
      next.confirmedBaseline = false;
      next.pendingHighWater = null;
      next.pendingRebound = null;
      return { next, confirmed: null, changed: true };
    }
    if (w.usedPct - existing.highWaterUsedPct >= HIGH_WATER_SPIKE_THRESHOLD_PP) {
      next.pendingHighWater = {
        firstRefreshSeq: refreshSeq,
        usedPct: w.usedPct,
        observedAtMs,
        probeId,
        resetsAtMs: w.resetsAtMs,
      };
      next.confirmedBaseline = true;
      return { next, confirmed: null, changed: true };
    }
    next.highWaterUsedPct = Math.max(existing.highWaterUsedPct, w.usedPct);
    if (w.usedPct >= existing.highWaterUsedPct) {
      next.highWaterAtMs = observedAtMs;
    }
    if (w.resetsAtMs !== null) next.resetsAtMs = w.resetsAtMs;
    next.confirmedBaseline = true;
    next.pendingHighWater = null;
    next.pendingRebound = null;
    return { next, confirmed: null, changed: true };
  }

  // Upward readings (usedPct >= current highWater): guard against single-poll fake spike (M3: 8->99->8->8).
  if (w.usedPct >= existing.highWaterUsedPct) {
    next.pendingRebound = null;
    const jumpPp = w.usedPct - existing.highWaterUsedPct;
    if (jumpPp >= HIGH_WATER_SPIKE_THRESHOLD_PP) {
      const prevPending = existing.pendingHighWater;
      if (
        prevPending &&
        prevPending.firstRefreshSeq !== undefined &&
        refreshSeq > prevPending.firstRefreshSeq &&
        prevPending.probeId !== probeId &&
        observedAtMs > prevPending.observedAtMs &&
        observedAtMs - prevPending.observedAtMs <= MAX_CONFIRMATION_SPAN_MS
      ) {
        // Two independent high readings confirm the upward jump!
        next.highWaterUsedPct = Math.min(prevPending.usedPct, w.usedPct);
        next.highWaterAtMs = observedAtMs;
        next.resetsAtMs = w.resetsAtMs ?? prevPending.resetsAtMs ?? existing.resetsAtMs;
        next.pendingHighWater = null;
      } else {
        next.pendingHighWater = {
          firstRefreshSeq: refreshSeq,
          usedPct: w.usedPct,
          observedAtMs,
          probeId,
          resetsAtMs: w.resetsAtMs,
        };
      }
    } else {
      next.highWaterUsedPct = w.usedPct;
      next.highWaterAtMs = observedAtMs;
      if (w.resetsAtMs !== null) next.resetsAtMs = w.resetsAtMs;
      next.pendingHighWater = null;
    }
    return { next, confirmed: null, changed: true };
  }

  // Any drop below current highWater clears an unconfirmed upward spike.
  next.pendingHighWater = null;

  // Check rebound candidate against confirmed high-water.
  const dropPp = existing.highWaterUsedPct - w.usedPct;
  const meetsDrop = dropPp >= minDropPp && w.remainingPct >= minRemainingPct && w.usedPct < cutoffPct;

  if (meetsDrop) {
    const pending = existing.pendingRebound;
    if (
      pending &&
      pending.firstRefreshSeq !== undefined &&
      refreshSeq > pending.firstRefreshSeq &&
      pending.firstProbeId !== probeId &&
      observedAtMs > pending.firstObservedAtMs &&
      observedAtMs - pending.firstObservedAtMs <= MAX_CONFIRMATION_SPAN_MS
    ) {
      // Confirmed on 2nd independent fresh reading!
      const fromHighWater = pending.fromHighWaterUsedPct;
      const fromResetsAtMs = pending.fromResetsAtMs;
      const sameCycle = isSameResetCycle(fromResetsAtMs, w.resetsAtMs);
      const arrivedEarly =
        fromResetsAtMs !== null && pending.firstObservedAtMs < fromResetsAtMs - RESET_JITTER_TOLERANCE_MS;
      const reboundKind: "early_rebound" | "scheduled_reset" =
        sameCycle || arrivedEarly ? "early_rebound" : "scheduled_reset";

      const beforeUrg = computeWindowUrgency({
        remainingPct: Math.max(0, 100 - fromHighWater),
        resetsAtMs: fromResetsAtMs,
        nowMs: pending.firstObservedAtMs,
        windowKind: w.windowKind,
        durationSeconds: w.durationSeconds,
      });
      const afterUrg = computeWindowUrgency({
        remainingPct: w.remainingPct,
        resetsAtMs: w.resetsAtMs,
        nowMs: observedAtMs,
        windowKind: w.windowKind,
        durationSeconds: w.durationSeconds,
      });

      const nextEpisode = (existing.dropEpisode ?? 0) + 1;
      // Consume old high-water immediately so subsequent polls never re-trigger the same drop (M2).
      next.highWaterUsedPct = w.usedPct;
      next.highWaterAtMs = observedAtMs;
      next.resetsAtMs = w.resetsAtMs;
      next.dropEpisode = nextEpisode;
      next.pendingRebound = null;
      next.lastReboundAtMs = observedAtMs;

      const confirmed: ConfirmedQuotaReboundEvent = {
        provider,
        accountKey,
        windowId: w.windowId,
        windowKind: w.windowKind,
        ...(w.modelPool ? { modelPool: w.modelPool } : {}),
        reboundKind,
        fromHighWaterUsedPct: fromHighWater,
        usedPct: w.usedPct,
        remainingPct: w.remainingPct,
        dropPp: fromHighWater - w.usedPct,
        resetsAtMs: w.resetsAtMs,
        fromResetsAtMs,
        durationSeconds: w.durationSeconds,
        observedAtMs,
        dropEpisode: nextEpisode,
        urgencyBefore: beforeUrg.urgency,
        urgencyAfter: afterUrg.urgency,
        baselineUrgency: afterUrg.baseline,
        hoursToReset: afterUrg.hoursToReset,
      };
      return { next, confirmed, changed: true };
    }

    // Reading #1 meeting rebound criteria: hold highWater steady until 2nd independent reading confirms.
    next.pendingRebound = {
      firstRefreshSeq: refreshSeq,
      firstObservedAtMs: observedAtMs,
      firstProbeId: probeId,
      firstUsedPct: w.usedPct,
      firstRemainingPct: w.remainingPct,
      firstResetsAtMs: w.resetsAtMs,
      fromHighWaterUsedPct: existing.highWaterUsedPct,
      fromResetsAtMs: existing.resetsAtMs,
    };
    return { next, confirmed: null, changed: true };
  }

  // Reading did NOT meet rebound criteria -> discard any pendingRebound (defeats 99->0->99 glitch!).
  next.pendingRebound = null;

  // Normal small cycle rollover (e.g. 15% -> 2% after reset time passed): update baseline cleanly.
  if (
    existing.resetsAtMs !== null &&
    w.resetsAtMs !== null &&
    w.resetsAtMs > existing.resetsAtMs + RESET_JITTER_TOLERANCE_MS &&
    observedAtMs >= existing.resetsAtMs - RESET_JITTER_TOLERANCE_MS
  ) {
    next.highWaterUsedPct = w.usedPct;
    next.highWaterAtMs = observedAtMs;
    next.resetsAtMs = w.resetsAtMs;
  }

  return { next, confirmed: null, changed: true };
}

export const expiringPumpConfirmRecordSchema = z.object({
  firstObservedAtMs: z.number(),
  firstRefreshSeq: z.number().int().nullable().default(null),
  firstProbeId: z.string().min(1).max(128),
  lastObservedAtMs: z.number(),
  lastRefreshSeq: z.number().int().nullable().default(null),
  lastProbeId: z.string().min(1).max(128),
  resetsAtMs: z.number().nullable().optional(),
  confirmed: z.boolean().default(false),
});

export type ExpiringPumpConfirmRecord = z.output<typeof expiringPumpConfirmRecordSchema>;

export const expiringPumpTargetStateSchema = z.object({
  lastWakeAtMs: z.number().nullable().default(null),
  lastWakeMessageId: z.string().nullable().default(null),
  lastWakeDeliveryKey: z.string().nullable().default(null),
  lastWakeStatus: z.enum(["none", "awaiting_outcome", "productive", "no_new_work"]).default("none"),
  observeDeadlineMs: z.number().nullable().default(null),
  cooldownUntilMs: z.number().default(0),
  consecutiveNoWorkWakes: z.number().int().min(0).default(0),
  baselineAgentKeys: z.array(z.string()).max(600).default([]),
  lastCandidateSummary: z.string().max(400).nullable().default(null),
  // Structured control-plane mirrors added alongside legacy `lastCandidateSummary` for rollback safety (F19).
  settledPools: z.array(z.string().max(512)).max(600).optional(),
  unactivatedKeys: z.array(z.string().max(512)).max(600).optional(),
});

export type ExpiringPumpTargetState = z.output<typeof expiringPumpTargetStateSchema>;

// Older v1 readers keep the target-level guard and ignore the per-pool details.
const pumpDeliverySchema = quotaReboundDeliveryRecordSchema.extend({
  pools: z.array(z.object({
    provider: z.string().min(1),
    accountKey: z.string().min(1),
    baseFamily: providerBaseFamilySchema,
    modelPool: cooldownModelPoolSchema.optional(),
    unactivated: z.boolean(),
    cooldownUntilMs: z.number(),
    productive: z.boolean(),
  })).nonempty().optional(),
  targetAgentId: z.string().min(1).max(128).optional(),
  sentAtMs: z.number().nullable().optional(),
  baselineAgentKeys: z.array(z.string()).max(600).optional(),
  observeDeadlineMs: z.number().nullable().optional(),
  managerGrace: z.boolean().optional(),
});
export type PumpDelivery = z.output<typeof pumpDeliverySchema>;
export type PumpPool = NonNullable<PumpDelivery["pools"]>[number];

export const persistedExpiringPumpStateSchema = z.object({
  version: z.literal(1),
  idleSinceMs: z.number().nullable().default(null),
  consecutiveIdlePolls: z.number().int().min(0).default(0),
  lastIdleCheckAtMs: z.number().nullable().default(null),
  lastIdleRefreshSeq: z.number().int().nullable().default(null),
  lastActiveAtMs: z.number().nullable().default(null),
  confirmations: z.record(z.string(), expiringPumpConfirmRecordSchema).default({}),
  deliveries: z.record(z.string(), pumpDeliverySchema).default({}),
  targets: z.record(z.string(), expiringPumpTargetStateSchema).default({}),
  updatedAt: z.string().optional(),
});

export type PersistedExpiringPumpState = z.output<typeof persistedExpiringPumpStateSchema>;

export type ExpiringSurplusCandidate =
  | {
      kind: "subscription_expiring";
      candidateKey: string;
      provider: string;
      accountKey: string;
      baseFamily: ProviderBaseFamily;
      modelFamily: ModelFamily;
      modelPool?: CooldownModelPool;
      windowId: string;
      windowKind: "weekly" | "monthly";
      usedPct: number;
      remainingPct: number;
      /** Strictly raw upstream reset timestamp (never overwritten by policy earlyResetAt · H8). */
      resetsAtMs: number | null;
      /** Effective deadline driving urgency/display (upstream reset or active earlyResetAt). */
      effectiveResetMs: number;
      hoursToReset: number;
      burnUrgency: number;
      shortWindowUsedPct: number | null;
      observedAtMs: number;
      refreshSeq?: number;
      probeId: string;
    }
  | {
      kind: "expiring_free_credits";
      candidateKey: string;
      provider: string;
      accountKey: string;
      baseFamily: ProviderBaseFamily;
      modelFamily: ModelFamily;
      creditsRemaining: number;
      creditsExpiresAtMs: number;
      hoursToExpiry: number;
      shortWindowUsedPct: number | null;
      observedAtMs: number;
      creditsObservedAtMs: number;
      refreshSeq?: number;
      probeId: string;
    }
  | {
      kind: "rolling_timer_unactivated";
      candidateKey: string;
      provider: string;
      accountKey: string;
      baseFamily: ProviderBaseFamily;
      modelFamily: ModelFamily;
      modelPool: "3p";
      windowId: "3p-weekly";
      windowKind: "weekly";
      usedPct: number;
      remainingPct: number;
      resetsAtMs: null;
      shortWindowUsedPct: number | null;
      observedAtMs: number;
      refreshSeq?: number;
      probeId: string;
    };

export interface BusyAgentShape {
  status?: string | null;
  archivedAt?: string | null;
  internal?: boolean | null;
  activeTurn?: unknown;
  nextTurnPending?: boolean | null;
  backgroundWork?: { count?: number | null; runningCount?: number | null } | null;
  waitingOn?: number | null;
  localWaitingOn?: number | null;
  pendingPermissions?: readonly unknown[] | null;
}

/**
 * True only when a resident Manager is actively executing or queued to execute its own turn
 * (or blocked on a pending permission on its own turn). Control-plane wait subscriptions
 * (`waitingOn`, `localWaitingOn`) and `backgroundWork` handles persist while a Manager is idle
 * between turns and must never block wakes or occupy worker pools.
 */
export function isManagerTurnExecuting(agent: BusyAgentShape): boolean {
  if (agent.archivedAt) return false;
  if (agent.status === "running" || agent.status === "initializing") return true;
  if (agent.activeTurn) return true;
  if (agent.nextTurnPending === true) return true;
  if (agent.status !== "closed" && Array.isArray(agent.pendingPermissions) && agent.pendingPermissions.length > 0) {
    return true;
  }
  return false;
}

/**
 * Worker-plane busy predicate aligned with Paseo runtime fields (H4):
 * treats running/initializing turns, queued next turns, counted running background work
 * (`runningCount ?? count`, excluding heartbeat-only `runningCount: 0` items),
 * waiting subscriptions (`waitingOn` / `localWaitingOn`), and pending permission requests as busy.
 */
export function isAgentBusyForIdlePump(agent: BusyAgentShape): boolean {
  if (isManagerTurnExecuting(agent)) return true;
  if (agent.archivedAt) return false;
  const countedBackgroundWork = agent.backgroundWork?.runningCount ?? agent.backgroundWork?.count ?? 0;
  if (countedBackgroundWork > 0) return true;
  if (agent.status !== "closed") {
    if ((agent.waitingOn ?? 0) > 0 || (agent.localWaitingOn ?? 0) > 0) return true;
  }
  return false;
}

export function isFreshCreditsObservationTime(observedAtMs: number | null | undefined, nowMs: number): boolean {
  if (typeof observedAtMs !== "number" || !Number.isFinite(observedAtMs)) return false;
  if (typeof nowMs !== "number" || !Number.isFinite(nowMs)) return false;
  const age = nowMs - observedAtMs;
  return age >= -CREDITS_PUMP_MAX_FUTURE_SKEW_MS && age <= CREDITS_PUMP_FRESH_TTL_MS;
}

function representativeModelForPool(
  provider: string,
  modelPool: CooldownModelPool | undefined,
  ompGoogleUltra?: boolean,
): string {
  if (provider === "omp" && ompGoogleUltra) return "google-ai-ultra/gemini-4-neon";
  if (modelPool === "3p") return "claude-opus";
  if (modelPool === "gemini") return "gemini-4-neon";
  return "";
}

function resolveVerifiedModelForPool(params: {
  provider: string;
  modelPool: CooldownModelPool | undefined;
  ompGoogleUltra?: boolean;
  supportedModelsByProvider?: ReadonlyMap<string, readonly string[]> | null;
  metaMap: ReadonlyMap<string, ProviderRuntimeMeta>;
  requireAnthropicForPartner?: boolean;
}): string | null {
  const { provider, modelPool, ompGoogleUltra, supportedModelsByProvider, metaMap } = params;
  if (isAntigravityFamily(provider, metaMap) && supportedModelsByProvider && modelPool) {
    const models = supportedModelsByProvider.get(provider);
    if (!models || models.length === 0) return null;
    if (modelPool === "3p") {
      const anthropic = models.find((m) => resolveModelFamily(provider, m, metaMap) === "anthropic");
      if (anthropic) return anthropic;
      if (params.requireAnthropicForPartner) return null;
      return models.find((m) => isPartnerModel(m)) ?? null;
    }
    return models.find((m) => resolveModelFamily(provider, m, metaMap) === "google") ?? null;
  }
  return representativeModelForPool(provider, modelPool, ompGoogleUltra);
}

/**
 * Pure evaluator producing all currently qualifying expiring surplus candidates across
 * (1) Antigravity 3p post-reset unactivated rolling-timer ignition (mutually exclusive with
 *     normal expiring windows),
 * (2) pure subscription expiring windows, and
 * (3) explicitly authorized `expiring_free` credits slots.
 * Enforces per-pool live routing-report agreement (H1, F10), catalog model proof (F10),
 * 60s credits freshness, account-key binding (C3), short-window headroom, and strict exclusion
 * of paid/unmarked/expired/revoked credits.
 */
export function evaluateExpiringPumpCandidates(params: {
  samples: readonly ProviderObservationEvidence[];
  reports: readonly NormalizedUsageReport[];
  policy: RoutingPolicyConfig;
  pumpPolicy: ExpiringSurplusPumpPolicyConfig;
  providerControls?: Readonly<Record<string, ProviderControlConfig>> | null;
  providerMeta?: ReadonlyMap<string, ProviderRuntimeMeta> | readonly ProviderRuntimeMeta[] | null;
  supportedModelsByProvider?: ReadonlyMap<string, readonly string[]> | null;
  disabledProviders?: ReadonlySet<string> | null;
  disabledFamilies?: ReadonlySet<ProviderBaseFamily> | readonly ProviderBaseFamily[] | null;
  knownProtectedProviders?: ReadonlySet<string> | null;
  knownCreditsProviders?: ReadonlySet<string> | null;
  revokedCreditsProviders?: ReadonlySet<string> | null;
  getAccountKey?: (providerId: string) => string | null;
  snapshotFetchedAtMs?: number | null;
  cooldowns?: readonly ProviderCooldownEntry[] | null;
  getCapabilities?: (provider: string, accountKey: string) => ProviderWindowCapabilities | undefined;
  pendingReboundWindowKeys?: ReadonlySet<string> | null;
  reboundedAfterDeclaredAtKeys?: ReadonlySet<string> | null;
  nowMs: number;
}): ExpiringSurplusCandidate[] {
  const { samples, reports, policy, pumpPolicy, nowMs } = params;
  const metaMap =
    params.providerMeta instanceof Map
      ? params.providerMeta
      : buildProviderMetaMap(params.providerMeta as readonly ProviderRuntimeMeta[] | undefined);
  const minSubRemainingPct = Math.max(
    policy.expiringMinRemainingPct,
    pumpPolicy.minSubscriptionRemainingPct ?? DEFAULT_EXPIRING_PUMP_MIN_REMAINING_PCT,
  );
  const creditsWindowHours =
    pumpPolicy.creditsExpiringWindowHours ?? DEFAULT_EXPIRING_PUMP_CREDITS_WINDOW_HOURS;
  const minCreditsRemaining =
    pumpPolicy.minCreditsRemaining ?? DEFAULT_EXPIRING_PUMP_MIN_CREDITS_REMAINING;

  const out: ExpiringSurplusCandidate[] = [];
  const seenKeys = new Set<string>();

  for (const sample of samples) {
    if (
      !sample.accountKey ||
      sample.isConflicting ||
      sample.isMetered ||
      sample.isFreeOrProtected ||
      sample.authStatus === "unauthenticated" ||
      !isFreshObservationTime(sample.observedAtMs, nowMs)
    ) {
      continue;
    }

    const provider = sample.provider;
    const control = params.providerControls?.[provider];
    if (control?.paused === true) continue;
    if (params.disabledProviders?.has(provider)) continue;
    const baseFamily = resolveProviderBaseFamily(provider, metaMap);
    if (isFamilyDisabled(baseFamily, params.disabledFamilies)) continue;
    if (params.knownProtectedProviders?.has(provider)) continue;
    const meta = metaMap.get(provider);
    if (meta?.enabled === false) continue;
    if (meta?.hasApiKeyEnv || meta?.billingMode === "metered" || control?.billingMode === "metered") {
      continue;
    }
    if (meta?.authStatus === "unauthenticated") continue;

    // 1) Pure subscription expiring windows (weekly or OMP Ultra monthly).
    // Strictly exclude any slot carrying extra credits, configured with `allowCreditsBurn`, or revoked
    // from the pure-subscription branch (authorized `expiring_free` slots are evaluated in branch 2).
    const slotCarriesOrAllowsCredits = Boolean(
      control?.allowCreditsBurn === true ||
        sample.hasPaidCredits ||
        sample.creditsState === "positive" ||
        params.knownCreditsProviders?.has(provider) ||
        params.revokedCreditsProviders?.has(provider),
    );
    // 0) Antigravity 3p post-reset unactivated rolling-timer ignition (F5, F10):
    // Mutually exclusive with normal expiring windows; requires 100% full 3p weekly pool with
    // unstarted 7-day timer, live report per-pool agreement, catalog Anthropic model proof, and
    // strict zero-credits subscription admission.
    const isAgyProvider = isAntigravityFamily(provider, metaMap);
    if (isAgyProvider && !slotCarriesOrAllowsCredits) {
      const samplePool3p = classifyAntigravityPool({
        pool: "3p",
        windows: sample.windows,
        nowMs,
        weeklyCutoffPct: policy.weeklyCutoffPct,
        sessionCutoffPct: policy.sessionCutoffPct,
      });
      if (samplePool3p.kind === "unactivated") {
        const winKey = windowStateKey(provider, sample.accountKey, "3p-weekly");
        const repModel = resolveVerifiedModelForPool({
          provider,
          modelPool: "3p",
          supportedModelsByProvider: params.supportedModelsByProvider,
          metaMap,
          requireAnthropicForPartner: true,
        });
        if (repModel && !params.pendingReboundWindowKeys?.has(winKey)) {
          const matchingReports = reports.filter((r) => matchesUsage(r, provider, repModel));
          const liveReport =
            matchingReports.length === 1 && !hasConflictingUsageReports(matchingReports)
              ? matchingReports[0]!
              : null;
          const reportPool3p =
            liveReport && liveReport.status === "available"
              ? classifyAntigravityPool({
                  pool: "3p",
                  windows: liveReport.windows,
                  nowMs,
                  weeklyCutoffPct: policy.weeklyCutoffPct,
                  sessionCutoffPct: policy.sessionCutoffPct,
                })
              : null;
          if (reportPool3p?.kind === "unactivated") {
            const admission = evaluateStrictSubscriptionAdmission({
              provider,
              model: repModel,
              sample,
              policy,
              providerControls: params.providerControls,
              providerMeta: metaMap,
              disabledProviders: params.disabledProviders,
              disabledFamilies: params.disabledFamilies,
              knownProtectedProviders: params.knownProtectedProviders,
              knownCreditsProviders: params.knownCreditsProviders,
              revokedCreditsProviders: params.revokedCreditsProviders,
              getAccountKey: params.getAccountKey,
              cooldowns: params.cooldowns,
              capabilities: params.getCapabilities?.(provider, sample.accountKey),
              nowMs,
              requireShortWindowHeadroomForManager: true,
            });
            const candidateKey = formatUnactivatedCandidateKey(provider, sample.accountKey);
            if (admission.admitted && !seenKeys.has(candidateKey)) {
              seenKeys.add(candidateKey);
              out.push({
                kind: "rolling_timer_unactivated",
                candidateKey,
                provider,
                accountKey: sample.accountKey,
                baseFamily,
                modelFamily: resolveModelFamily(provider, repModel, metaMap),
                modelPool: "3p",
                windowId: "3p-weekly",
                windowKind: "weekly",
                usedPct: samplePool3p.weeklyUsedPct ?? 0,
                remainingPct: samplePool3p.weeklyRemainingPct ?? 100,
                resetsAtMs: null,
                shortWindowUsedPct: admission.shortWindowUsedPct,
                observedAtMs: sample.observedAtMs,
                ...(sample.refreshSeq !== undefined ? { refreshSeq: sample.refreshSeq } : {}),
                probeId: sample.probeId,
              });
            }
          }
        }
      }
    }

    const longWindows = slotCarriesOrAllowsCredits
      ? []
      : sample.windows.filter(
          (w): w is WindowSampleEvidence & { windowKind: "weekly" | "monthly" } =>
            w.windowKind === "weekly" || w.windowKind === "monthly",
        );
    for (const w of longWindows) {
      const winKey = windowStateKey(provider, sample.accountKey, w.windowId);
      const effectiveExpiring = evaluateEffectiveExpiringWindow({
        baseFamily,
        upstreamResetMs: w.resetsAtMs,
        durationSeconds: w.durationSeconds,
        remainingPct: w.remainingPct,
        observedAtMs: sample.observedAtMs,
        reboundedAfterDeclaredAt: params.reboundedAfterDeclaredAtKeys?.has(winKey) === true,
        policy,
        nowMs,
      });
      const rawUpstreamResetMs =
        w.resetsAtMs !== null && Number.isFinite(w.resetsAtMs) && w.resetsAtMs > nowMs
          ? w.resetsAtMs
          : null;
      const effectiveDeadlineMs =
        effectiveExpiring.effectiveResetMs !== null && effectiveExpiring.effectiveResetMs > nowMs
          ? effectiveExpiring.effectiveResetMs
          : rawUpstreamResetMs;
      if (effectiveDeadlineMs === null || effectiveDeadlineMs <= nowMs) continue;
      if (isAgyProvider && w.modelPool) {
        const samplePool = classifyAntigravityPool({
          pool: w.modelPool,
          windows: sample.windows,
          nowMs,
          weeklyCutoffPct: policy.weeklyCutoffPct,
          sessionCutoffPct: policy.sessionCutoffPct,
        });
        // Keep unactivated/incomplete/exhausted Antigravity pools strictly excluded from normal
        // expiring surplus candidates (F5 mutual exclusivity).
        if (samplePool.kind !== "healthy") continue;
      }
      if (params.pendingReboundWindowKeys?.has(winKey)) continue;

      if (!effectiveExpiring.isExpiring) continue;
      if (w.remainingPct <= policy.expiringMinRemainingPct || w.remainingPct < minSubRemainingPct) {
        continue;
      }
      const hoursToReset = effectiveExpiring.hoursToReset ?? (effectiveDeadlineMs - nowMs) / 3_600_000;

      const repModel = resolveVerifiedModelForPool({
        provider,
        modelPool: w.modelPool,
        ompGoogleUltra: sample.ompGoogleUltra,
        supportedModelsByProvider: params.supportedModelsByProvider,
        metaMap,
      });
      if (repModel === null) continue;
      const matchingReports = reports.filter((r) => matchesUsage(r, provider, repModel));
      if (matchingReports.length !== 1 || hasConflictingUsageReports(matchingReports)) continue;
      if (matchingReports[0]!.status !== "available") continue;
      if (isAgyProvider && w.modelPool) {
        const reportPool = classifyAntigravityPool({
          pool: w.modelPool,
          windows: matchingReports[0]!.windows,
          nowMs,
          weeklyCutoffPct: policy.weeklyCutoffPct,
          sessionCutoffPct: policy.sessionCutoffPct,
        });
        if (reportPool.kind !== "healthy") continue;
      }

      const admission = evaluateStrictSubscriptionAdmission({
        provider,
        model: repModel,
        sample,
        policy,
        providerControls: params.providerControls,
        providerMeta: metaMap,
        disabledProviders: params.disabledProviders,
        disabledFamilies: params.disabledFamilies,
        knownProtectedProviders: params.knownProtectedProviders,
        knownCreditsProviders: params.knownCreditsProviders,
        revokedCreditsProviders: params.revokedCreditsProviders,
        getAccountKey: params.getAccountKey,
        cooldowns: params.cooldowns,
        capabilities: params.getCapabilities?.(provider, sample.accountKey),
        reboundedAfterDeclaredAtKeys: params.reboundedAfterDeclaredAtKeys,
        nowMs,
        requireShortWindowHeadroomForManager: true,
      });
      if (!admission.admitted || !admission.isExpiring) continue;

      const candidateKey = `sub:${provider}:${sample.accountKey}:${w.windowId}`;
      if (seenKeys.has(candidateKey)) continue;
      seenKeys.add(candidateKey);

      const urgency = effectiveExpiring.isEarlyReset || rawUpstreamResetMs === null
        ? { urgency: w.remainingPct / Math.max(0.25, hoursToReset) }
        : computeWindowUrgency({
            remainingPct: w.remainingPct,
            resetsAtMs: rawUpstreamResetMs,
            nowMs,
            windowKind: w.windowKind,
            durationSeconds: w.durationSeconds,
          });

      out.push({
        kind: "subscription_expiring",
        candidateKey,
        provider,
        accountKey: sample.accountKey,
        baseFamily,
        modelFamily: resolveModelFamily(provider, repModel, metaMap),
        ...(w.modelPool ? { modelPool: w.modelPool } : {}),
        windowId: w.windowId,
        windowKind: w.windowKind,
        usedPct: w.usedPct,
        remainingPct: w.remainingPct,
        resetsAtMs: rawUpstreamResetMs,
        effectiveResetMs: effectiveDeadlineMs,
        hoursToReset,
        burnUrgency: urgency.urgency ?? w.remainingPct / Math.max(0.25, hoursToReset),
        shortWindowUsedPct: admission.shortWindowUsedPct,
        observedAtMs: sample.observedAtMs,
        ...(sample.refreshSeq !== undefined ? { refreshSeq: sample.refreshSeq } : {}),
        probeId: sample.probeId,
      });
    }

    // 2) Explicitly authorized expiring free bonus credits (Codex paid subscription slots only).
    const liveAccountKey = params.getAccountKey ? params.getAccountKey(provider) : sample.accountKey;
    const expiresAtMs = isCodexFamily(provider, metaMap)
      ? resolveAuthorizedExpiringFreeCreditsExpiresAtMs(control, {
          nowMs,
          accountKey: liveAccountKey,
          sampleAccountKey: sample.accountKey,
          providerId: provider,
          revokedProviders: params.revokedCreditsProviders,
        })
      : null;
    if (expiresAtMs !== null) {
      const creditsObservedAtMs = sample.creditsObservedAtMs ?? sample.observedAtMs;
      if (!isFreshCreditsObservationTime(creditsObservedAtMs, nowMs)) continue;
      if (
        sample.creditsState !== "positive" ||
        typeof sample.creditsRemaining !== "number" ||
        !Number.isFinite(sample.creditsRemaining) ||
        sample.creditsRemaining < minCreditsRemaining
      ) {
        continue;
      }

      // Live routing-report agreement (H1): routing cache must also agree on fresh positive credits with zero conflict.
      const matchingReports = reports.filter((r) => matchesUsage(r, provider, null));
      if (matchingReports.length !== 1) continue;
      const liveReport = matchingReports[0]!;
      if (
        liveReport.status !== "available" ||
        !isPaidSubscriptionPlanReport(liveReport) ||
        isProtectedPaidCreditsReport(liveReport) ||
        getCodexCreditsState(liveReport) !== "positive" ||
        !isCreditsBurnReportFresh({
          report: liveReport,
          nowMs,
          snapshotFetchedAtMs: params.snapshotFetchedAtMs,
          freshTtlMs: CREDITS_PUMP_FRESH_TTL_MS,
        })
      ) {
        continue;
      }
      const liveCredits = getCodexCreditsRemaining(liveReport);
      if (liveCredits === null || liveCredits < minCreditsRemaining) continue;
      const effectiveCredits = Math.min(sample.creditsRemaining, liveCredits);

      const hoursToExpiry = (expiresAtMs - nowMs) / 3_600_000;
      if (hoursToExpiry > creditsWindowHours) continue;

      // Respect active cooldowns and short-window starvation guard (when 5h window exists).
      const hasActiveCooldown = (params.cooldowns ?? []).some((cd) => {
        const untilMs = Date.parse(cd.untilIso);
        return Number.isFinite(untilMs) && untilMs > nowMs && cd.provider === provider && !cd.scope;
      });
      if (hasActiveCooldown) continue;

      const fiveHour = sample.windows.find((w) => w.windowKind === "session");
      const caps = params.getCapabilities?.(provider, sample.accountKey);
      if (caps?.hasFiveHourWindow && !fiveHour) continue;
      const sessionLimit = Math.min(
        MANAGER_SHORT_WINDOW_MAX_USED_PCT,
        SURPLUS_NORMAL_STOP_PCT,
        policy.sessionCutoffPct,
      );
      if (fiveHour && fiveHour.usedPct >= sessionLimit) continue;

      const candidateKey = `credits:${provider}:${sample.accountKey}:${expiresAtMs}`;
      if (seenKeys.has(candidateKey)) continue;
      seenKeys.add(candidateKey);

      out.push({
        kind: "expiring_free_credits",
        candidateKey,
        provider,
        accountKey: sample.accountKey,
        baseFamily,
        modelFamily: resolveModelFamily(provider, null, metaMap),
        creditsRemaining: effectiveCredits,
        creditsExpiresAtMs: expiresAtMs,
        hoursToExpiry,
        shortWindowUsedPct: fiveHour ? fiveHour.usedPct : null,
        observedAtMs: sample.observedAtMs,
        creditsObservedAtMs,
        ...(sample.refreshSeq !== undefined ? { refreshSeq: sample.refreshSeq } : {}),
        probeId: sample.probeId,
      });
    }
  }

  // Deterministic urgency ordering: shortest expiry / highest burn urgency first.
  const urgencyScore = (c: ExpiringSurplusCandidate): number => {
    if (c.kind === "subscription_expiring") return c.burnUrgency;
    if (c.kind === "expiring_free_credits") {
      return 100 / Math.max(0.25, c.hoursToExpiry);
    }
    return 100 / (7 * 24);
  };
  out.sort((a, b) => {
    const urgA = urgencyScore(a);
    const urgB = urgencyScore(b);
    if (Math.abs(urgA - urgB) > 1e-6) return urgB - urgA;
    return a.candidateKey.localeCompare(b.candidateKey);
  });

  return out;
}

/**
 * Pure two-refresh-cycle confirmation tracker for expiring pump candidates (H2).
 * Prevents a single-poll glitch (e.g. 87% -> 84% or transient credits probe) or two probes inside
 * the same refresh cycle from firing a wakeup.
 */
export function stepExpiringPumpConfirmations(params: {
  existing: ReadonlyMap<string, ExpiringPumpConfirmRecord>;
  candidates: readonly ExpiringSurplusCandidate[];
  /** Providers actually refreshed in this cycle; absent keys from refreshed providers are reset. */
  refreshedProviders?: ReadonlySet<string> | null;
  nowMs: number;
}): {
  next: Map<string, ExpiringPumpConfirmRecord>;
  confirmed: ExpiringSurplusCandidate[];
  changed: boolean;
} {
  const { existing, candidates, refreshedProviders, nowMs } = params;
  const next = new Map<string, ExpiringPumpConfirmRecord>();
  const currentKeys = new Set(candidates.map((c) => c.candidateKey));
  let changed = false;

  // Retain unexpired confirmations for providers NOT refreshed in this partial tick (e.g. AGY vs base).
  for (const [key, rec] of existing) {
    if (currentKeys.has(key)) continue;
    const parts = key.split(":");
    const provider = parts[1] ?? "";
    const wasRefreshed = !refreshedProviders || refreshedProviders.has(provider);
    if (wasRefreshed || nowMs - rec.lastObservedAtMs > MAX_CONFIRMATION_SPAN_MS) {
      changed = true;
      continue;
    }
    next.set(key, rec);
  }

  const confirmed: ExpiringSurplusCandidate[] = [];

  for (const cand of candidates) {
    const prev = existing.get(cand.candidateKey);
    const seq = typeof cand.refreshSeq === "number" ? cand.refreshSeq : null;
    const candResetMs =
      cand.kind === "subscription_expiring"
        ? cand.resetsAtMs
        : cand.kind === "expiring_free_credits"
          ? cand.creditsExpiresAtMs
          : null;
    const sameCycle =
      !prev ||
      (prev.resetsAtMs === null && candResetMs === null) ||
      (prev.resetsAtMs !== undefined &&
        prev.resetsAtMs !== null &&
        candResetMs !== null &&
        (cand.kind === "expiring_free_credits"
          ? prev.resetsAtMs === candResetMs
          : isSameResetCycle(prev.resetsAtMs, candResetMs)));
    const gapSinceLast = prev ? cand.observedAtMs - prev.lastObservedAtMs : 0;
    const gapFromNow = prev ? nowMs - prev.lastObservedAtMs : 0;
    const confirmationExpired = Boolean(
      prev &&
        (gapSinceLast < 0 ||
          gapSinceLast > MAX_CONFIRMATION_SPAN_MS ||
          gapFromNow > MAX_CONFIRMATION_SPAN_MS),
    );
    if (!prev || !sameCycle || confirmationExpired) {
      next.set(cand.candidateKey, {
        firstObservedAtMs: cand.observedAtMs,
        firstRefreshSeq: seq,
        firstProbeId: cand.probeId,
        lastObservedAtMs: cand.observedAtMs,
        lastRefreshSeq: seq,
        lastProbeId: cand.probeId,
        resetsAtMs: candResetMs,
        confirmed: false,
      });
      changed = true;
      continue;
    }

    // Block same-cycle double-probing (CLI + direct probe share one refreshSeq in-process),
    // while allowing cross-restart confirmation when refreshSeq resets to 1 with a new probeId (F5).
    const sameInProcessCycle =
      seq !== null && prev.firstRefreshSeq !== null && seq === prev.firstRefreshSeq;
    const distinctRefresh = !sameInProcessCycle && cand.probeId !== prev.firstProbeId;
    const strictlyNewerObs = cand.observedAtMs > prev.firstObservedAtMs;
    const withinSpan = cand.observedAtMs - prev.firstObservedAtMs <= MAX_CONFIRMATION_SPAN_MS;

    if (prev.confirmed) {
      const updated: ExpiringPumpConfirmRecord = {
        ...prev,
        lastObservedAtMs: Math.max(prev.lastObservedAtMs, cand.observedAtMs),
        lastRefreshSeq: seq ?? prev.lastRefreshSeq,
        lastProbeId: cand.probeId,
        resetsAtMs: candResetMs,
      };
      next.set(cand.candidateKey, updated);
      if (updated.lastObservedAtMs !== prev.lastObservedAtMs || updated.lastProbeId !== prev.lastProbeId) {
        changed = true;
      }
      confirmed.push(cand);
      continue;
    }

    if (distinctRefresh && strictlyNewerObs && withinSpan) {
      next.set(cand.candidateKey, {
        ...prev,
        lastObservedAtMs: cand.observedAtMs,
        lastRefreshSeq: seq,
        lastProbeId: cand.probeId,
        resetsAtMs: candResetMs,
        confirmed: true,
      });
      changed = true;
      confirmed.push(cand);
    } else if (!withinSpan) {
      // Previous observation expired; restart 2-cycle confirmation window cleanly.
      next.set(cand.candidateKey, {
        firstObservedAtMs: cand.observedAtMs,
        firstRefreshSeq: seq,
        firstProbeId: cand.probeId,
        lastObservedAtMs: cand.observedAtMs,
        lastRefreshSeq: seq,
        lastProbeId: cand.probeId,
        resetsAtMs: candResetMs,
        confirmed: false,
      });
      changed = true;
    } else {
      // Same refresh cycle or identical upstream timestamp: hold unconfirmed without advancing.
      next.set(cand.candidateKey, prev);
    }
  }

  return { next, confirmed, changed };
}
