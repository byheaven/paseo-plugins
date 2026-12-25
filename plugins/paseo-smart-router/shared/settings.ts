import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";
import { modelFamilySchema, providerBaseFamilySchema } from "./provider-family";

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
  disableAheadPp: z.number().min(0).max(100).default(25),
  resumeAheadPp: z.number().min(0).max(100).default(15),
  disableUsedPct: z.number().min(50).max(100).default(90),
  sprintHours: z.number().min(0).max(168).default(36),
  sprintMinRemainingPct: z.number().min(0).max(100).default(10),
  fastValue: z.string().trim().min(1).max(32).default("priority"),
  normalValue: z.string().trim().min(1).max(32).default("default"),
});

export type CodexFastPolicyConfig = z.output<typeof codexFastPolicySchema>;

export const DEFAULT_WEEKLY_CUTOFF_PCT = 98;
export const DEFAULT_SESSION_CUTOFF_PCT = 98;
export const DEFAULT_EXPIRING_MIN_REMAINING_PCT = 2;
/** Hard safety ceiling for paid subscriptions carrying credits without verified `allowCreditsBurn`. */
export const PROTECTED_CREDITS_MAX_CUTOFF_PCT = 98;

export const routingPolicySchema = z.object({
  weeklyCutoffPct: z.number().min(50).max(100).default(DEFAULT_WEEKLY_CUTOFF_PCT),
  sessionCutoffPct: z.number().min(50).max(100).default(DEFAULT_SESSION_CUTOFF_PCT),
  expiringWindowHours: z.number().min(1).max(168).default(24),
  expiringMinRemainingPct: z.number().min(0).max(100).default(DEFAULT_EXPIRING_MIN_REMAINING_PCT),
  excludeFreePlans: z.boolean().default(true),
  exhaustionBehavior: exhaustionBehaviorSchema.default("fail_open_subscription"),
  nativeUnattendedModeGuard: z.boolean().default(false),
  antigravitySubagentWaitGuard: z.boolean().default(true),
  antigravityScheduledDispatchOnly: z.boolean().optional(),
  codexFast: codexFastPolicySchema.default(() => codexFastPolicySchema.parse({})),
});

export type RoutingPolicyConfig = z.output<typeof routingPolicySchema>;

export const DEFAULT_THAW_BELOW_PCT = 85;
export const DEFAULT_REBOUND_MIN_DROP_PP = 25;
export const DEFAULT_REBOUND_MIN_REMAINING_PCT = 40;
export const DEFAULT_REBOUND_MIN_URGENCY_PCT_PER_HOUR = 0.8;
export const DEFAULT_REBOUND_MANAGER_COOLDOWN_MINUTES = 360;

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
  return {
    ...config,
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

export const providerControlSchema = z.object({
  paused: z.boolean().default(false),
  billingMode: z.enum(["auto", "subscription", "metered"]).default("auto"),
  allowCreditsBurn: z.boolean().default(false),
  note: z.string().trim().max(160).default(""),
});

export type ProviderControlConfig = z.output<typeof providerControlSchema>;

export const clusterHostRoleSchema = z.enum(["auto", "interactive", "compute"]);
export type ClusterHostRole = z.output<typeof clusterHostRoleSchema>;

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
  maxCpuBusyPct: z.number().min(20).max(100).default(75),
  minAvailableMemoryGiB: z.number().min(0.5).max(128).default(4),
  minFreeDiskGiB: z.number().min(1).max(1024).default(15),
  maxRunningAgents: z.number().int().min(1).max(32).default(2),
  hostNote: z.string().trim().max(200).default(""),
});

export type ClusterConfig = z.output<typeof clusterConfigSchema>;

export const smartRouterSettingsSchema = z.object({
  routes: z.array(smartRouteConfigSchema).max(32).default([]),
  policy: routingPolicySchema.default(() => routingPolicySchema.parse({})),
  recovery: recoveryPolicySchema.default(() => recoveryPolicySchema.parse({})),
  botHandoff: botHandoffConfigSchema.default(() => botHandoffConfigSchema.parse({})),
  providerControls: z.record(z.string().min(1).max(96), providerControlSchema).default({}),
  cluster: clusterConfigSchema.default(() => clusterConfigSchema.parse({})),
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
} {
  const sanitized = stripDisallowedProviderOptions(raw ?? {});
  const parsed = smartRouterSettingsSchema.safeParse(sanitized);
  return parsed.success
    ? { ok: true, config: parsed.data }
    : { ok: false, config: DEFAULT_SMART_ROUTER_CONFIG };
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
