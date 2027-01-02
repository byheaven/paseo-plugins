import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";
import { MAX_RESOURCE_LOCKS, RESOURCE_LOCK_NAME_RE } from "./cluster";
import { modelFamilySchema, providerBaseFamilySchema } from "./provider-family";
import {
  DEFAULT_RUNTIME_ALERTS_POLICY,
  isIsolatedRuntimeAlertsInvalid,
  isolateRuntimeAlertsInRawSettings,
  markIsolatedRuntimeAlertsInvalid,
  parseRuntimeAlertsIsolated,
  type RuntimeAlertsPolicy,
} from "./runtime-alerts";

export const SMART_ROUTER_PROVIDER_ID = "smart-router";

export const safeProviderOptionsSchema = z
  .object({
    service_tier: z.string().trim().min(1).max(32).optional(),
    plan_mode: z.boolean().optional(),
    reasoning_effort: z.string().trim().min(1).max(32).optional(),
    effort: z.string().trim().min(1).max(32).optional(),
    fast_mode: z.boolean().optional(),
  })
  .strict();

export type SafeProviderOptions = z.output<typeof safeProviderOptionsSchema>;

export const routeTierSchema = z.enum(["primary", "secondary", "fallback"]);
export type RouteTier = z.output<typeof routeTierSchema>;

export const routeStrategySchema = z.enum(["expiring", "priority"]);
export type RouteStrategy = z.output<typeof routeStrategySchema>;

export const exhaustionBehaviorSchema = z.enum([
  "fail_open_subscription",
  "allow_fallback_tier",
  "fail_closed",
]);
export type ExhaustionBehavior = z.output<typeof exhaustionBehaviorSchema>;

export const routeCandidateSchema = z.object({
  id: z.string().trim().min(1).max(64).optional(),
  provider: z.string().trim().min(1).max(96),
  model: z.string().trim().min(1).max(128),
  modeId: z.string().trim().min(1).max(64).optional(),
  thinkingOptionId: z.string().trim().min(1).max(64).optional(),
  tier: routeTierSchema.default("primary"),
  providerOptions: safeProviderOptionsSchema.optional(),
  enabled: z.boolean().default(true),
});

export type RouteCandidate = z.output<typeof routeCandidateSchema>;

export const routeFailoverPolicySchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("inherit") }),
  z.object({ mode: z.literal("wait_only") }),
  z.object({
    mode: z.literal("custom"),
    minWaitMinutes: z.number().int().min(0).max(1440),
  }),
]);

export type RouteFailoverPolicy = z.output<typeof routeFailoverPolicySchema>;

export const smartRouteConfigSchema = z.object({
  id: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .regex(/^[a-z0-9][a-z0-9._-]*$/i, "Route ID must use letters, digits, ., _, or -"),
  name: z.string().trim().min(1).max(64),
  description: z.string().trim().max(240).default(""),
  strategy: routeStrategySchema.default("expiring"),
  failoverPolicy: routeFailoverPolicySchema.optional(),
  candidates: z.array(routeCandidateSchema).max(20).default([]),
});

export type SmartRouteConfig = z.output<typeof smartRouteConfigSchema>;

export const codexFastPolicySchema = z.object({
  enabled: z.boolean().default(true),
  disableUsedPct: z.number().min(50).max(100).default(90),
  /** Optional strict ISO-8601 + timezone deadline for an externally announced early Codex reset. */
  earlyResetAt: z.string().trim().max(64).optional(),
  /** Optional strict ISO-8601 + timezone timestamp recording when `earlyResetAt` was declared. */
  earlyResetDeclaredAt: z.string().trim().max(64).optional(),
  fastValue: z.enum(["priority", "default"]).default("priority"),
  normalValue: z.enum(["default", "flex"]).default("default"),
  // Legacy v1 hysteresis fields retained optional for backward-compatible parsing & rollback.
  disableAheadPp: z.number().min(0).max(100).optional(),
  resumeAheadPp: z.number().min(0).max(100).optional(),
  sprintHours: z.number().min(0).max(168).optional(),
  sprintMinRemainingPct: z.number().min(0).max(100).optional(),
});

export type CodexFastPolicyConfig = z.output<typeof codexFastPolicySchema>;

export const DEFAULT_WEEKLY_CUTOFF_PCT = 98;
export const DEFAULT_SESSION_CUTOFF_PCT = 98;
export const DEFAULT_EXPIRING_WINDOW_HOURS = 48;
export const DEFAULT_EXPIRING_MIN_REMAINING_PCT = 2;
export const PROMOTION_SESSION_LIMIT_PCT = 60;
/** Hard safety ceiling for paid subscriptions carrying credits without verified `allowCreditsBurn`. */
export const PROTECTED_CREDITS_MAX_CUTOFF_PCT = 98;
export const DEFAULT_MANAGER_BRAKE_MAX_SHELL_CALLS_PER_TURN = 6;

export const managerInlineBrakePolicySchema = z.object({
  enabled: z.boolean().default(false),
  allowedWriteRoots: z.array(z.string().trim().min(1).max(512)).max(16).default([]),
  maxShellCallsPerTurn: z
    .number()
    .int()
    .min(0)
    .max(50)
    .default(DEFAULT_MANAGER_BRAKE_MAX_SHELL_CALLS_PER_TURN),
});

export type ManagerInlineBrakePolicyConfig = z.output<typeof managerInlineBrakePolicySchema>;

export const TOP_LEVEL_ROLE_PROMPT_FAMILIES = [
  "antigravity",
  "better-paseo-antigravity",
  "codex",
  "omp",
] as const;

export const topLevelRolePromptPolicySchema = z.object({
  enabled: z.boolean().default(false),
  promptFilePath: z.string().trim().min(1).max(512),
  families: z
    .array(z.enum(TOP_LEVEL_ROLE_PROMPT_FAMILIES))
    .min(1)
    .max(4)
    .default(["antigravity", "codex"]),
});

export type TopLevelRolePromptPolicyConfig = z.output<typeof topLevelRolePromptPolicySchema>;

export const cloudGeminiExpiringWakePolicySchema = z.object({
  enabled: z.boolean().default(false),
  expiringWindowHours: z.number().min(1).max(168).default(36),
  minWeeklyRemainingPct: z.number().min(5).max(95).default(30),
  maxSessionUsedPct: z.number().min(20).max(100).default(75),
  cooldownMinutes: z.number().int().min(30).max(1440).default(240),
  /** Maximum wakes allowed per weekly reset cycle (default 1 prevents repeated 4h wake spam). */
  maxWakesPerCycle: z.number().int().min(1).max(12).default(1),
  /**
   * Minimum weekly quota consumption increase (percentage points) required after a previous wake
   * before another wake is allowed in the same weekly cycle (applies when maxWakesPerCycle > 1).
   */
  minProgressDeltaPp: z.number().min(0.1).max(50).default(1),
  /**
   * Optional host-private directory inside $HOME containing pending unconsumed JSON digest items.
   * When set, unreadable/symlink paths fail closed and counts exceeding maxPendingBacklog suppress
   * waking live without locking the weekly cycle.
   */
  backlogDir: z.string().trim().min(1).max(512).optional(),
  maxPendingBacklog: z.number().int().min(0).max(1000).default(15),
  targetBotMatch: z.string().trim().min(1).max(64).optional(),
  targetAgentId: z.string().trim().min(1).max(128).optional(),
  targetServerId: z.string().trim().min(1).max(96).optional(),
});

export type CloudGeminiExpiringWakePolicyConfig = z.output<
  typeof cloudGeminiExpiringWakePolicySchema
>;

export const cloudGeminiPolicySchema = z.object({
  enabled: z.boolean().default(false),
  chromeProfileDir: z.string().trim().min(1).max(512),
  accountIndex: z.number().int().min(0).max(9).optional(),
  refreshIntervalMinutes: z.number().int().min(5).max(120).default(10),
  expiringWake: cloudGeminiExpiringWakePolicySchema.optional(),
});

export type CloudGeminiPolicyConfig = z.output<typeof cloudGeminiPolicySchema>;

export const providerStatusPolicySchema = z.object({
  enabled: z.boolean().default(true),
  demoteOnMajorOutage: z.boolean().default(true),
  pollIntervalMinutes: z.number().int().min(2).max(60).default(5),
});

export type ProviderStatusPolicyConfig = z.output<typeof providerStatusPolicySchema>;

export const exitGateModeSchema = z.enum(["off", "shadow", "enforce"]);
export type ExitGateMode = z.output<typeof exitGateModeSchema>;

export const exitGatesPolicySchema = z.object({
  ruleReadGuard: z.boolean().default(false),
  turnExitMode: exitGateModeSchema.default("off"),
  askCardMode: exitGateModeSchema.default("off"),
});

export type ExitGatesPolicyConfig = z.output<typeof exitGatesPolicySchema>;

export const routingPolicySchema = z.object({
  weeklyCutoffPct: z.number().min(50).max(100).default(DEFAULT_WEEKLY_CUTOFF_PCT),
  sessionCutoffPct: z.number().min(50).max(100).default(DEFAULT_SESSION_CUTOFF_PCT),
  expiringWindowHours: z.number().min(1).max(168).default(DEFAULT_EXPIRING_WINDOW_HOURS),
  expiringMinRemainingPct: z.number().min(0).max(100).default(DEFAULT_EXPIRING_MIN_REMAINING_PCT),
  excludeFreePlans: z.boolean().default(true),
  exhaustionBehavior: exhaustionBehaviorSchema.default("fail_open_subscription"),
  nativeUnattendedModeGuard: z.boolean().default(false),
  requireChildBillingProtection: z.boolean().optional(),
  promptGuard: z.object({
    enabled: z.boolean(),
    expiresAt: z.iso.datetime({ offset: true }),
    dispatchObserve: z.boolean().optional().catch(undefined),
  }).optional().catch(undefined),
  exitGates: exitGatesPolicySchema.optional().catch(undefined),
  freshContextAdvisory: z
    .union([z.boolean(), z.undefined()])
    .catch(false)
    .transform((value) => value ?? true),
  claudeBypassCompoundRemoval: z.boolean().default(false),
  antigravitySubagentWaitGuard: z.boolean().default(true),
  streamRunawayGuard: z.boolean().default(true),
  antigravityManagerInlineBrake: managerInlineBrakePolicySchema.optional(),
  topLevelRolePrompt: topLevelRolePromptPolicySchema.optional(),
  cloudGemini: cloudGeminiPolicySchema.optional(),
  providerStatus: providerStatusPolicySchema.default(() => providerStatusPolicySchema.parse({})),
  codexFast: codexFastPolicySchema.default(() => codexFastPolicySchema.parse({})),
});

export type RoutingPolicyConfig = z.output<typeof routingPolicySchema>;

export const DEFAULT_THAW_BELOW_PCT = 85;
export const DEFAULT_REBOUND_MIN_DROP_PP = 25;
export const DEFAULT_REBOUND_MIN_REMAINING_PCT = 40;
export const DEFAULT_REBOUND_MIN_URGENCY_PCT_PER_HOUR = 0.8;
export const DEFAULT_REBOUND_MANAGER_COOLDOWN_MINUTES = 360;

export const DEFAULT_EXPIRING_PUMP_MIN_REMAINING_PCT = 15;
export const DEFAULT_EXPIRING_PUMP_CREDITS_WINDOW_HOURS = 168;
export const DEFAULT_EXPIRING_PUMP_MIN_CREDITS_REMAINING = 100;
export const DEFAULT_EXPIRING_PUMP_BASE_COOLDOWN_MINUTES = 90;
export const DEFAULT_EXPIRING_PUMP_IDLE_BACKOFF_MINUTES = 360;
export const DEFAULT_EXPIRING_PUMP_MIN_IDLE_MINUTES = 10;
export const DEFAULT_EXPIRING_PUMP_ACTIVITY_OBSERVE_MINUTES = 20;

export const expiringSurplusPumpPolicySchema = z.object({
  enabled: z.boolean().default(true),
  minSubscriptionRemainingPct: z
    .number()
    .min(2)
    .max(95)
    .default(DEFAULT_EXPIRING_PUMP_MIN_REMAINING_PCT),
  creditsExpiringWindowHours: z
    .number()
    .min(1)
    .max(720)
    .default(DEFAULT_EXPIRING_PUMP_CREDITS_WINDOW_HOURS),
  minCreditsRemaining: z
    .number()
    .min(1)
    .max(1_000_000)
    .default(DEFAULT_EXPIRING_PUMP_MIN_CREDITS_REMAINING),
  baseCooldownMinutes: z
    .number()
    .int()
    .min(15)
    .max(1440)
    .default(DEFAULT_EXPIRING_PUMP_BASE_COOLDOWN_MINUTES),
  idleBackoffMinutes: z
    .number()
    .int()
    .min(60)
    .max(1440)
    .default(DEFAULT_EXPIRING_PUMP_IDLE_BACKOFF_MINUTES),
  /** Deprecated and ignored at runtime; expiring pools pump under objective backpressure without a pool-idle wait. */
  minIdleMinutes: z
    .number()
    .int()
    .min(0)
    .max(240)
    .default(DEFAULT_EXPIRING_PUMP_MIN_IDLE_MINUTES),
  activityObserveMinutes: z
    .number()
    .int()
    .min(5)
    .max(120)
    .default(DEFAULT_EXPIRING_PUMP_ACTIVITY_OBSERVE_MINUTES),
  /** Deprecated and ignored at runtime; rolling_timer_unactivated always checks active 3p sessions across online hosts. */
  respectPeerBusyForSharedFamilies: z.boolean().default(true),
});

export type ExpiringSurplusPumpPolicyConfig = z.output<typeof expiringSurplusPumpPolicySchema>;

export const quotaReboundTargetSchema = z.object({
  botMatch: z.string().trim().min(1).max(64),
  agentId: z.string().trim().min(1).max(128).optional(),
  serverId: z.string().trim().min(1).max(96).optional(),
  families: z.array(modelFamilySchema).max(4).optional(),
  requireLocalHost: z.boolean().default(true),
});

export type QuotaReboundTargetConfig = z.output<typeof quotaReboundTargetSchema>;

export const quotaReboundPolicySchema = z.object({
  enabled: z.boolean().default(true),
  minDropPp: z.number().min(5).max(95).default(DEFAULT_REBOUND_MIN_DROP_PP),
  minRemainingPct: z.number().min(10).max(95).default(DEFAULT_REBOUND_MIN_REMAINING_PCT),
  thawBelowPct: z.number().min(10).max(95).default(DEFAULT_THAW_BELOW_PCT),
  managerWakeEnabled: z.boolean().default(false),
  managerMinUrgencyPctPerHour: z
    .number()
    .min(0.1)
    .max(20)
    .default(DEFAULT_REBOUND_MIN_URGENCY_PCT_PER_HOUR),
  managerCooldownMinutes: z
    .number()
    .int()
    .min(30)
    .max(1440)
    .default(DEFAULT_REBOUND_MANAGER_COOLDOWN_MINUTES),
  managerTargets: z.array(quotaReboundTargetSchema).max(8).default([]),
  qualityBrakePath: z.string().trim().min(1).max(512).optional(),
  expiringPump: expiringSurplusPumpPolicySchema.default(() =>
    expiringSurplusPumpPolicySchema.parse({}),
  ),
});

export type QuotaReboundPolicyConfig = z.output<typeof quotaReboundPolicySchema>;

export const recoveryPolicySchema = z.object({
  enabled: z.boolean().default(true),
  routeFailoverEnabled: z.boolean().default(true),
  routeFailoverMinWaitMinutes: z.number().int().min(0).max(1440).default(30),
  /** Deprecated compatibility mirror synced >= 30 on write for pre-unification plugin rollback. */
  botHandoffThresholdMinutes: z.number().int().min(0).max(1440).default(30),
  piFallbackEnabled: z.boolean().default(true),
  errorRetryEnabled: z.boolean().default(true),
  quotaRebound: quotaReboundPolicySchema.default(() => quotaReboundPolicySchema.parse({})),
});

export type RecoveryPolicyConfig = z.output<typeof recoveryPolicySchema>;

export type EffectiveRouteWaitPolicy =
  | { kind: "wait_only" }
  | { kind: "threshold"; minutes: number };

export function resolveUnifiedWaitMinutes(recovery: Pick<RecoveryPolicyConfig, "routeFailoverMinWaitMinutes">): number {
  const value = recovery.routeFailoverMinWaitMinutes;
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 30;
}

export function resolveEffectiveRouteWaitPolicy(
  route: Pick<SmartRouteConfig, "failoverPolicy"> | null | undefined,
  recovery: Pick<RecoveryPolicyConfig, "routeFailoverMinWaitMinutes">,
): EffectiveRouteWaitPolicy {
  const override = route?.failoverPolicy;
  if (override?.mode === "wait_only") return { kind: "wait_only" };
  if (override?.mode === "custom") return { kind: "threshold", minutes: override.minWaitMinutes };
  return { kind: "threshold", minutes: resolveUnifiedWaitMinutes(recovery) };
}

export function normalizeSmartRouterConfigForWrite(config: SmartRouterConfig): SmartRouterConfig {
  const unifiedWait = resolveUnifiedWaitMinutes(config.recovery);
  const rawEarlyReset = config.policy.codexFast.earlyResetAt?.trim();
  const validEarlyResetMs = rawEarlyReset ? parseStrictIsoTzMs(rawEarlyReset) : null;
  const rawDeclaredAt = config.policy.codexFast.earlyResetDeclaredAt?.trim();
  const validDeclaredAtMs = rawDeclaredAt ? parseStrictIsoTzMs(rawDeclaredAt) : null;
  const hasValidEarlyResetPair =
    validEarlyResetMs !== null &&
    Number.isFinite(validEarlyResetMs) &&
    validDeclaredAtMs !== null &&
    Number.isFinite(validDeclaredAtMs) &&
    validDeclaredAtMs < validEarlyResetMs;
  const {
    earlyResetAt: _dropEarly,
    earlyResetDeclaredAt: _dropDecl,
    disableAheadPp: _dropDisableAhead,
    resumeAheadPp: _dropResumeAhead,
    sprintHours: _dropSprintHours,
    sprintMinRemainingPct: _dropSprintRem,
    ...cleanCodexFast
  } = config.policy.codexFast;
  const normalizedProviderControls: SmartRouterConfig["providerControls"] = {};
  for (const [id, ctrl] of Object.entries(config.providerControls)) {
    if (ctrl.creditsKind === "expiring_free") {
      const expMs = parseCreditsExpiresAtMs(ctrl.creditsExpiresAt);
      const structurallyComplete =
        ctrl.allowCreditsBurn === true &&
        expMs !== null &&
        Number.isFinite(expMs) &&
        Boolean(ctrl.creditsAccountKey?.trim());
      if (!structurallyComplete) {
        // Strip incomplete expiring_free metadata on write so even a rollback to older plugin
        // binaries cannot resurrect loose authorization, while preserving allowCreditsBurn.
        const {
          creditsKind: _dropKind,
          creditsExpiresAt: _dropExp,
          creditsAccountKey: _dropAcct,
          ...restCtrl
        } = ctrl;
        normalizedProviderControls[id] = restCtrl;
        continue;
      }
      normalizedProviderControls[id] = {
        ...ctrl,
        creditsExpiresAt: ctrl.creditsExpiresAt!.trim(),
        creditsAccountKey: ctrl.creditsAccountKey!.trim(),
      };
      continue;
    }
    normalizedProviderControls[id] = ctrl;
  }
  return {
    ...config,
    providerControls: normalizedProviderControls,
    policy: {
      ...config.policy,
      codexFast: {
        ...cleanCodexFast,
        ...(hasValidEarlyResetPair && rawEarlyReset && rawDeclaredAt
          ? {
              earlyResetAt: rawEarlyReset,
              earlyResetDeclaredAt: rawDeclaredAt,
            }
          : {}),
      },
    },
    routes: config.routes.map((route) => {
      if (route.failoverPolicy?.mode === "inherit") {
        const { failoverPolicy: _omitted, ...rest } = route;
        return rest;
      }
      return route;
    }),
    recovery: {
      ...config.recovery,
      routeFailoverMinWaitMinutes: unifiedWait,
      // Older plugin releases enforce min(30) on botHandoffThresholdMinutes; clamp mirror so rollback parses cleanly.
      botHandoffThresholdMinutes: Math.max(30, unifiedWait),
    },
  };
}

export const botMatchRuleSchema = z.object({
  key: z.string().trim().min(1).max(64),
  label: z.string().trim().max(64).default(""),
  repoNames: z.array(z.string().trim().min(1).max(128)).default([]),
  pathFragments: z.array(z.string().trim().min(1).max(256)).default([]),
  keywords: z.array(z.string().trim().min(1).max(128)).default([]),
  matchPrimaryBot: z.boolean().default(false),
  botMatch: z.string().trim().max(64).optional(),
});

export type BotMatchRule = z.output<typeof botMatchRuleSchema>;

export const botHandoffConfigSchema = z.object({
  handoffGuidance: z.string().max(2000).default(""),
  botRules: z.array(botMatchRuleSchema).default([]),
});

export type BotHandoffConfig = z.output<typeof botHandoffConfigSchema>;

export const creditsKindSchema = z.enum(["paid", "expiring_free"]);
export type CreditsKind = z.output<typeof creditsKindSchema>;

const rawProviderControlSchema = z.object({
  paused: z.boolean().default(false),
  billingMode: z.enum(["auto", "subscription", "metered"]).default("auto"),
  allowCreditsBurn: z.boolean().default(false),
  creditsKind: creditsKindSchema.optional(),
  /** Strict ISO-8601+TZ expiry required for `expiring_free`; missing, malformed, or past values fail closed per slot. */
  creditsExpiresAt: z.string().trim().max(64).optional(),
  /** Local anonymous account hash (`acct:...`) required to bind `expiring_free` authorization to one account. */
  creditsAccountKey: z.string().trim().min(1).max(128).optional(),
  note: z.string().trim().max(160).default(""),
});

function sanitizeRawProviderControl(raw: unknown): unknown {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
  const obj = raw as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (
      k === "allowCreditsBurn" ||
      k === "creditsKind" ||
      k === "creditsExpiresAt" ||
      k === "creditsAccountKey"
    ) {
      continue;
    }
    if (v !== undefined) out[k] = v;
  }
  const allowCreditsBurn = typeof obj.allowCreditsBurn === "boolean" ? obj.allowCreditsBurn : false;
  out.allowCreditsBurn = allowCreditsBurn;

  const rawKind = obj.creditsKind;
  const validKind = rawKind === "paid" || rawKind === "expiring_free" ? rawKind : undefined;
  const rawExp = typeof obj.creditsExpiresAt === "string" ? obj.creditsExpiresAt.trim() : undefined;
  const rawAcct = typeof obj.creditsAccountKey === "string" ? obj.creditsAccountKey.trim() : undefined;
  const validAcct = rawAcct && rawAcct.length <= 128 ? rawAcct : undefined;

  if (validKind === "expiring_free") {
    const expMs = rawExp && rawExp.length <= 64 ? parseCreditsExpiresAtMs(rawExp) : null;
    if (
      allowCreditsBurn &&
      rawExp &&
      expMs !== null &&
      Number.isFinite(expMs) &&
      validAcct
    ) {
      out.creditsKind = "expiring_free";
      out.creditsExpiresAt = rawExp;
      out.creditsAccountKey = validAcct;
    }
    // Structurally incomplete expiring_free omits credits metadata completely (zero `undefined`
    // properties for host `z.json()` compatibility and rollback-safe even on direct settings RPC writes).
  } else if (validKind === "paid") {
    out.creditsKind = "paid";
  }
  return out;
}

export const providerControlSchema = z.preprocess(
  sanitizeRawProviderControl,
  rawProviderControlSchema,
);

export type ProviderControlConfig = z.output<typeof rawProviderControlSchema>;

export type CreditsAuthContext = {
  nowMs?: number;
  accountKey?: string | null;
  /** Optional observation-sample account key; when provided, must match both `creditsAccountKey` and live `accountKey`. */
  sampleAccountKey?: string | null;
  providerId?: string;
  revokedProviders?: ReadonlySet<string> | null;
  /** True when the slot carries positive extra credits (`hasPaidCredits`, `creditsRemaining > 0`, or `knownCreditsProviders`). */
  hasCreditsBalance?: boolean;
  /** When explicitly `false`, a credits-bearing/burning slot's reading is stale or unavailable and fails closed under strict mode. */
  creditsFresh?: boolean;
};

const STRICT_ISO_TZ_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(Z|([+-])(\d{2}):(\d{2}))$/;

/**
 * Parses an ISO-8601 timestamp with explicit timezone strictly:
 * - `undefined` -> `null` (omitted)
 * - blank/whitespace string, missing timezone, or calendar-invalid date (e.g. `2027-02-30T12:00:00Z`)
 *   -> `Number.NaN` (fails closed).
 */
export function parseStrictIsoTzMs(raw: string | undefined): number | null {
  if (raw === undefined) return null;
  const trimmed = raw.trim();
  const match = STRICT_ISO_TZ_RE.exec(trimmed);
  if (!match) return Number.NaN;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const fracStr = match[7] ?? "";
  const ms = fracStr ? Number(fracStr.padEnd(3, "0")) : 0;
  if (month < 1 || month > 12 || day < 1 || day > 31) return Number.NaN;
  if (hour > 23 || minute > 59 || second > 59) return Number.NaN;

  // Verify real calendar date (rejects rolled-over dates like Feb 30 or Apr 31).
  const checkDate = new Date(Date.UTC(year, month - 1, day, hour, minute, second, ms));
  if (
    checkDate.getUTCFullYear() !== year ||
    checkDate.getUTCMonth() !== month - 1 ||
    checkDate.getUTCDate() !== day ||
    checkDate.getUTCHours() !== hour ||
    checkDate.getUTCMinutes() !== minute ||
    checkDate.getUTCSeconds() !== second
  ) {
    return Number.NaN;
  }

  let offsetMs = 0;
  if (match[8] !== "Z") {
    const sign = match[9] === "-" ? -1 : 1;
    const offH = Number(match[10]);
    const offM = Number(match[11]);
    if (offH > 23 || offM > 59) return Number.NaN;
    offsetMs = sign * (offH * 60 + offM) * 60_000;
  }
  const epochMs = checkDate.getTime() - offsetMs;
  return Number.isFinite(epochMs) ? epochMs : Number.NaN;
}

export function parseCreditsExpiresAtMs(raw: string | undefined): number | null {
  return parseStrictIsoTzMs(raw);
}

/**
 * Resolves the validated future expiry timestamp (ms) for an explicitly authorized `expiring_free`
 * credits slot, returning `null` (fail-closed to conservative `"paid"` protection) unless:
 * - `allowCreditsBurn === true` AND `creditsKind === "expiring_free"`
 * - not revoked (`ctx.providerId` not in `ctx.revokedProviders`)
 * - `nowMs` is finite
 * - `creditsExpiresAt` is a present, valid, unexpired strict ISO-8601+TZ timestamp (`> nowMs`)
 * - `creditsAccountKey` is non-empty and equals live `ctx.accountKey` (and `ctx.sampleAccountKey` when provided).
 */
export function resolveAuthorizedExpiringFreeCreditsExpiresAtMs(
  control:
    | Pick<
        ProviderControlConfig,
        "allowCreditsBurn" | "creditsKind" | "creditsExpiresAt" | "creditsAccountKey"
      >
    | null
    | undefined,
  ctx?: CreditsAuthContext,
): number | null {
  if (control?.allowCreditsBurn !== true) return null;
  if (control.creditsKind !== "expiring_free") return null;
  if (ctx?.providerId && ctx.revokedProviders?.has(ctx.providerId)) return null;
  const nowMs = ctx?.nowMs ?? Date.now();
  if (typeof nowMs !== "number" || !Number.isFinite(nowMs)) return null;
  const expiresAtMs = parseCreditsExpiresAtMs(control.creditsExpiresAt);
  if (expiresAtMs === null || !Number.isFinite(expiresAtMs) || expiresAtMs <= nowMs) {
    return null;
  }
  const bound = control.creditsAccountKey?.trim() ?? "";
  const live = ctx?.accountKey?.trim() ?? "";
  if (!bound || !live || bound !== live) return null;
  if (ctx?.sampleAccountKey !== undefined) {
    const sampleAcct = ctx.sampleAccountKey?.trim() ?? "";
    if (!sampleAcct || sampleAcct !== bound) return null;
  }
  return expiresAtMs;
}

/**
 * True ONLY when a slot satisfies the unified fail-closed `expiring_free` contract:
 * `allowCreditsBurn: true`, `creditsKind: "expiring_free"`, not revoked, valid unexpired
 * strict ISO-8601+TZ `creditsExpiresAt`, and matched non-empty `creditsAccountKey`.
 */
export function isAuthorizedExpiringFreeCredits(
  control:
    | Pick<
        ProviderControlConfig,
        "allowCreditsBurn" | "creditsKind" | "creditsExpiresAt" | "creditsAccountKey"
      >
    | null
    | undefined,
  ctx?: CreditsAuthContext,
): boolean {
  return resolveAuthorizedExpiringFreeCreditsExpiresAtMs(control, ctx) !== null;
}

/**
 * Explain the single concrete reason a slot is blocked under `smart-router.noCreditsBurn: true`,
 * or return `null` when admitted. Never includes raw account identifiers or credentials.
 */
export function diagnoseNoCreditsBurnBlock(
  control:
    | Pick<
        ProviderControlConfig,
        "allowCreditsBurn" | "creditsKind" | "creditsExpiresAt" | "creditsAccountKey"
      >
    | null
    | undefined,
  ctx?: CreditsAuthContext,
): string | null {
  if (ctx?.providerId && ctx.revokedProviders?.has(ctx.providerId)) {
    return "该槽位的临期免费 credits 授权已撤销";
  }
  if (control?.allowCreditsBurn === true) {
    if (control.creditsKind !== "expiring_free") {
      return control.creditsKind === "paid"
        ? "该槽位开启了自费 credits（creditsKind=paid），严格会话仅允许纯订阅或临期免费 credits"
        : "该槽位开启了自费 credits 消耗（allowCreditsBurn=true 且未声明 creditsKind=expiring_free）";
    }
    const nowMs = ctx?.nowMs ?? Date.now();
    if (typeof nowMs !== "number" || !Number.isFinite(nowMs)) {
      return "当前时钟无效，无法校验临期免费 credits 过期时间";
    }
    const expiresAtMs = parseCreditsExpiresAtMs(control.creditsExpiresAt);
    if (expiresAtMs === null || !Number.isFinite(expiresAtMs)) {
      return "临期免费 credits 缺少合法的 ISO-8601+时区过期时间（creditsExpiresAt）";
    }
    if (expiresAtMs <= nowMs) {
      return `临期免费 credits 授权已过期（到期时间：${control.creditsExpiresAt}）`;
    }
    const bound = control.creditsAccountKey?.trim() ?? "";
    const live = ctx?.accountKey?.trim() ?? "";
    if (!bound) {
      return "临期免费 credits 授权未绑定账号标识（creditsAccountKey 为空）";
    }
    if (!live) {
      return "未能识别目标槽位当前实时账号身份，无法核验 creditsAccountKey";
    }
    if (bound !== live) {
      return "目标槽位当前账号身份与已授权 creditsAccountKey 不匹配";
    }
    if (ctx?.sampleAccountKey !== undefined) {
      const sampleAcct = ctx.sampleAccountKey?.trim() ?? "";
      if (!sampleAcct || sampleAcct !== bound) {
        return "配额采样所属账号身份与已授权 creditsAccountKey 不匹配";
      }
    }
    if (ctx?.creditsFresh === false) {
      return "临期免费 credits 缺少 60s 内的可信新鲜余额采样（读数过期或尚未刷新），请刷新配额后再试";
    }
    return null;
  }
  if (ctx?.hasCreditsBalance === true) {
    return "该槽位存在或无法排除 extra credits 余额（含未知余额）且未开启临期免费授权（allowCreditsBurn）";
  }
  return null;
}

/**
 * Unified whole-slot strict admission predicate for `smart-router.noCreditsBurn: true`:
 * - Any revoked provider slot is excluded.
 * - Any slot with `allowCreditsBurn: true` is excluded unless currently authorized as valid
 *   `expiring_free` AND (when `creditsFresh` is provided) backed by a fresh credits reading.
 * - Any slot WITHOUT `allowCreditsBurn: true` that carries positive extra credits
 *   (`hasCreditsBalance === true`) is excluded as a whole slot so strict/surplus sessions
 *   only enter pure-subscription slots or freshly verified authorized `expiring_free` slots.
 */
export function isBlockedByNoCreditsBurn(
  control:
    | Pick<
        ProviderControlConfig,
        "allowCreditsBurn" | "creditsKind" | "creditsExpiresAt" | "creditsAccountKey"
      >
    | null
    | undefined,
  ctx?: CreditsAuthContext,
): boolean {
  return diagnoseNoCreditsBurnBlock(control, ctx) !== null;
}

export function canBurnCreditsForSession(
  control:
    | Pick<
        ProviderControlConfig,
        "allowCreditsBurn" | "creditsKind" | "creditsExpiresAt" | "creditsAccountKey"
      >
    | null
    | undefined,
  noCreditsBurn: boolean,
  ctx?: CreditsAuthContext,
): boolean {
  if (control?.allowCreditsBurn !== true) return false;
  if (ctx?.providerId && ctx.revokedProviders?.has(ctx.providerId)) return false;
  return !noCreditsBurn || isAuthorizedExpiringFreeCredits(control, ctx);
}

export function clearCreditsAuthorization(
  control: ProviderControlConfig,
): ProviderControlConfig {
  const {
    creditsKind: _kind,
    creditsExpiresAt: _exp,
    creditsAccountKey: _acct,
    ...rest
  } = control;
  return {
    ...rest,
    allowCreditsBurn: false,
  };
}

export const clusterHostRoleSchema = z.enum(["auto", "interactive", "compute"]);
export type ClusterHostRole = z.output<typeof clusterHostRoleSchema>;

export const resourceLockEntrySchema = z.object({
  name: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .regex(
      RESOURCE_LOCK_NAME_RE,
      "Resource lock name must be a sanitized label without paths or emails",
    ),
  path: z.string().trim().min(1).max(512),
});

export type ResourceLockEntry = z.output<typeof resourceLockEntrySchema>;

export const clusterConfigSchema = z.object({
  enabled: z.boolean().default(true),
  hostRole: clusterHostRoleSchema.default("auto"),
  preferredForHeavy: z.boolean().default(false),
  disabledFamilies: z
    .array(providerBaseFamilySchema)
    .max(8)
    .default([])
    .transform((items) => Array.from(new Set(items))),
  busyProcessPatterns: z.array(z.string().trim().min(1).max(120)).max(16).default([]),
  /** Optional host-private local lock entries (empty by default; stripped on JSON export). */
  resourceLocks: z.array(resourceLockEntrySchema).max(MAX_RESOURCE_LOCKS).default([]),
  maxCpuBusyPct: z.number().min(20).max(100).default(75),
  minAvailableMemoryGiB: z.number().min(0.5).max(128).default(4),
  minFreeDiskGiB: z.number().min(1).max(1024).default(15),
  /** Deprecated and ignored at runtime; objective hardware headroom governs wakeups. */
  maxRunningAgents: z.number().int().min(1).max(32).optional(),
  hostNote: z.string().trim().max(200).default(""),
});

export type ClusterConfig = z.output<typeof clusterConfigSchema>;

export const runtimeAlertsSettingsSchema = z.object({
  enabled: z.boolean().default(DEFAULT_RUNTIME_ALERTS_POLICY.enabled),
  targetAgentId: z.string().trim().max(128).default(DEFAULT_RUNTIME_ALERTS_POLICY.targetAgentId),
  targetServerId: z.string().trim().max(128).default(DEFAULT_RUNTIME_ALERTS_POLICY.targetServerId),
  targetBotMatch: z.string().trim().max(128).default(DEFAULT_RUNTIME_ALERTS_POLICY.targetBotMatch),
  windowMinutes: z.number().int().min(5).max(1440).default(DEFAULT_RUNTIME_ALERTS_POLICY.windowMinutes),
  consecutiveThreshold: z
    .number()
    .int()
    .min(2)
    .max(20)
    .default(DEFAULT_RUNTIME_ALERTS_POLICY.consecutiveThreshold),
  perFingerprintCooldownMinutes: z
    .number()
    .int()
    .min(10)
    .max(1440)
    .default(DEFAULT_RUNTIME_ALERTS_POLICY.perFingerprintCooldownMinutes),
  globalMinIntervalMinutes: z
    .number()
    .int()
    .min(1)
    .max(240)
    .default(DEFAULT_RUNTIME_ALERTS_POLICY.globalMinIntervalMinutes),
});

export const isolatedRuntimeAlertsSchema = z
  .unknown()
  .optional()
  .transform((raw): RuntimeAlertsPolicy => {
    const res = parseRuntimeAlertsIsolated({ runtimeAlerts: raw });
    const out: RuntimeAlertsPolicy = { ...res.config };
    if (res.invalid) {
      markIsolatedRuntimeAlertsInvalid(out);
    }
    return out;
  });

export const smartRouterSettingsSchema = z.object({
  routes: z.array(smartRouteConfigSchema).max(32).default([]),
  policy: routingPolicySchema.default(() => routingPolicySchema.parse({})),
  recovery: recoveryPolicySchema.default(() => recoveryPolicySchema.parse({})),
  botHandoff: botHandoffConfigSchema.default(() => botHandoffConfigSchema.parse({})),
  providerControls: z.record(z.string().min(1).max(96), providerControlSchema).default({}),
  cluster: clusterConfigSchema.default(() => clusterConfigSchema.parse({})),
  runtimeAlerts: isolatedRuntimeAlertsSchema,
});

export type SmartRouterConfig = z.output<typeof smartRouterSettingsSchema>;

export const smartRouterSettings = defineSettings({
  id: "smart-router",
  scope: "host",
  version: 1,
  schema: smartRouterSettingsSchema,
});

export const DEFAULT_SMART_ROUTER_CONFIG: SmartRouterConfig = smartRouterSettingsSchema.parse({});

const SAFE_PROVIDER_OPTION_KEYS = new Set([
  "service_tier",
  "plan_mode",
  "reasoning_effort",
  "effort",
  "fast_mode",
]);

function stripDisallowedProviderOptions(raw: unknown): unknown {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
  const obj = raw as Record<string, unknown>;
  if (!Array.isArray(obj.routes)) return raw;
  return {
    ...obj,
    routes: obj.routes.map((route) => {
      if (!route || typeof route !== "object" || Array.isArray(route)) return route;
      const r = route as Record<string, unknown>;
      if (!Array.isArray(r.candidates)) return route;
      return {
        ...r,
        candidates: r.candidates.map((cand) => {
          if (!cand || typeof cand !== "object" || Array.isArray(cand)) return cand;
          const c = cand as Record<string, unknown>;
          if (!c.providerOptions || typeof c.providerOptions !== "object" || Array.isArray(c.providerOptions)) {
            return cand;
          }
          const clean: Record<string, unknown> = {};
          for (const [k, v] of Object.entries(c.providerOptions as Record<string, unknown>)) {
            if (SAFE_PROVIDER_OPTION_KEYS.has(k)) clean[k] = v;
          }
          if (Object.keys(clean).length === 0) {
            const { providerOptions: _dropped, ...rest } = c;
            return rest;
          }
          return { ...c, providerOptions: clean };
        }),
      };
    }),
  };
}

export function tryParseSmartRouterConfig(raw: unknown): {
  ok: boolean;
  config: SmartRouterConfig;
  runtimeAlertsInvalid: boolean;
} {
  const preInvalid =
    Boolean(raw && typeof raw === "object" && !Array.isArray(raw)) &&
    isIsolatedRuntimeAlertsInvalid((raw as Record<string, unknown>).runtimeAlerts);
  const { sanitized: alertIsolated, alerts } = isolateRuntimeAlertsInRawSettings(raw ?? {});
  const sanitized = stripDisallowedProviderOptions(alertIsolated);
  const parsed = smartRouterSettingsSchema.safeParse(sanitized);
  const invalid = preInvalid || alerts.invalid;
  return parsed.success
    ? { ok: true, config: parsed.data, runtimeAlertsInvalid: invalid }
    : { ok: false, config: DEFAULT_SMART_ROUTER_CONFIG, runtimeAlertsInvalid: invalid };
}

export function parseSmartRouterConfig(raw: unknown): SmartRouterConfig {
  return tryParseSmartRouterConfig(raw).config;
}

export function normalizeRouteId(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
}
