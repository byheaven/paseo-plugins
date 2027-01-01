import { defineRpc, defineSettings, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

export const ENGINE_KINDS = ["antigravity", "claude", "codex", "omp", "pi"] as const;
export const engineKindSchema = z.enum(ENGINE_KINDS);
export type EngineKind = z.output<typeof engineKindSchema>;

export function normalizeEngine(provider: string): EngineKind | null {
  switch (provider) {
    case "antigravity":
    case "better-paseo-antigravity":
      return "antigravity";
    case "claude":
      return "claude";
    case "codex":
      return "codex";
    case "omp":
      return "omp";
    case "pi":
      return "pi";
    default:
      return null;
  }
}

// Telemetry classification admits Codex account-alias providers (e.g. codex-byheaven, codex-oldspaper)
// without enabling automatic or manual compaction for aliases whose compaction policy stays gated by normalizeEngine.
export function normalizeTelemetryEngine(provider: string): EngineKind | null {
  const exact = normalizeEngine(provider);
  if (exact) return exact;
  if (/^codex-[a-z0-9._-]+$/i.test(provider)) return "codex";
  return null;
}

export const sessionKindSchema = z.enum(["bot", "task", "scheduled"]);
export type SessionKind = z.output<typeof sessionKindSchema>;

export const autoOverrideSchema = z.enum(["default", "on", "off"]);
export type AutoOverride = z.output<typeof autoOverrideSchema>;

export const cacheStatusSchema = z.object({
  kind: z.enum(["implicit", "ttl", "unknown"]),
  lastCallAtMs: z.number().nullable(),
  hitPercent: z.number().int().min(0).max(100).nullable(),
  turnHitPercent: z.number().int().min(0).max(100).nullable(),
  turnCallCount: z.number().int().min(0).nullable(),
  ttlMinutes: z.number().int().positive().nullable(),
  expiresAtMs: z.number().nullable(),
});
export type CacheStatus = z.output<typeof cacheStatusSchema>;

export const idleCompactSettings = defineSettings({
  id: "idle-compact",
  scope: "host",
  version: 1,
  schema: z.object({
    dryRun: z.boolean().default(false),
    showPillBelowThreshold: z.boolean().default(true),
    tokenThreshold: z.number().int().min(50_000).max(2_000_000).default(200_000),
    antigravityIdleMinutes: z.number().int().min(0).max(240).default(30),
    claudeIdleMinutes: z.number().int().min(0).max(240).default(50),
    codexIdleMinutes: z.number().int().min(0).max(240).default(30),
    ompIdleMinutes: z.number().int().min(0).max(240).default(0),
    piIdleMinutes: z.number().int().min(0).max(240).default(30),
    antigravityInputUsdPerMillion: z.number().min(0).max(100).default(2),
    claudeInputUsdPerMillion: z.number().min(0).max(100).default(5),
    codexInputUsdPerMillion: z.number().min(0).max(100).default(2.5),
    ompInputUsdPerMillion: z.number().min(0).max(100).default(2),
    piInputUsdPerMillion: z.number().min(0).max(100).default(2),
  }),
});

export type IdleCompactConfig = z.output<typeof idleCompactSettings.schema>;

export const trackedSessionSchema = z.object({
  agentId: z.string(),
  workspaceId: z.string().nullable(),
  title: z.string().nullable(),
  provider: z.string(),
  model: z.string().nullable(),
  sessionKind: sessionKindSchema,
  autoOverride: autoOverrideSchema,
  autoEnabled: z.boolean(),
  isRunning: z.boolean(),
  turnId: z.string().nullable(),
  usedTokens: z.number(),
  completedAtMs: z.number(),
  dueAtMs: z.number().nullable(),
  compactedAtMs: z.number().nullable(),
  cacheStatus: cacheStatusSchema.nullable(),
  state: z.enum(["monitoring", "scheduled", "compacted", "dry_run", "skipped", "failed"]),
  reason: z.string().optional(),
});

export type TrackedSession = z.output<typeof trackedSessionSchema>;

export const compactionTriggerSchema = z.enum(["auto", "manual"]);
export type CompactionTrigger = z.output<typeof compactionTriggerSchema>;

export const compactionOutcomeSchema = z.enum(["compacted", "dry_run", "skipped", "failed"]);
export type CompactionOutcome = z.output<typeof compactionOutcomeSchema>;

export const actionRecordSchema = z.object({
  atMs: z.number(),
  agentId: z.string(),
  title: z.string().nullable(),
  provider: z.string(),
  turnId: z.string().nullable(),
  usedTokens: z.number(),
  outcome: compactionOutcomeSchema,
  reason: z.string().optional(),
});

export const statusSnapshotSchema = z.object({
  nowMs: z.number(),
  config: idleCompactSettings.schema,
  tracked: z.array(trackedSessionSchema),
  recentActions: z.array(actionRecordSchema),
});

export type StatusSnapshot = z.output<typeof statusSnapshotSchema>;

export const dashboardRangeSchema = z.enum(["7d", "30d", "all"]);
export type DashboardRange = z.output<typeof dashboardRangeSchema>;

export const verificationStateSchema = z.enum(["pending", "verified", "unverified"]);
export type VerificationState = z.output<typeof verificationStateSchema>;

export const dashboardCompactionEventSchema = z.object({
  id: z.string(),
  atMs: z.number(),
  agentId: z.string(),
  title: z.string().nullable(),
  engine: engineKindSchema,
  provider: z.string(),
  model: z.string().nullable(),
  trigger: compactionTriggerSchema,
  outcome: compactionOutcomeSchema,
  reason: z.string().optional(),
  attemptId: z.string().optional(),
  verificationState: verificationStateSchema.optional(),
  preTokens: z.number(),
  postTokens: z.number().nullable(),
  savedContextTokens: z.number().nullable(),
  postCompactCalls: z.number(),
  postCompactWarmCalls: z.number(),
  postCompactColdCalls: z.number(),
  postCompactSavedTokens: z.number(),
  estimatedSavingsUsd: z.number(),
});
export type DashboardCompactionEvent = z.output<typeof dashboardCompactionEventSchema>;

export const entrySplitSchema = z.object({
  warmHitPercent: z.number().int().min(0).max(100).nullable(),
  warmCachedTokens: z.number().min(0),
  warmTotalTokens: z.number().min(0),
  warmTurnCount: z.number().int().min(0),
  coldHitPercent: z.number().int().min(0).max(100).nullable(),
  coldCachedTokens: z.number().min(0),
  coldTotalTokens: z.number().min(0),
  coldTurnCount: z.number().int().min(0),
});
export type EntrySplit = z.output<typeof entrySplitSchema>;

export const engineDashboardStatsSchema = z.object({
  engine: engineKindSchema,
  autoCount: z.number(),
  manualCount: z.number(),
  skippedCount: z.number(),
  failedCount: z.number(),
  dryRunCount: z.number(),
  measuredCompactionCount: z.number(),
  shedContextTokens: z.number(),
  postCompactCalls: z.number(),
  postCompactSavedTokens: z.number(),
  estimatedSavingsUsd: z.number(),
  entryHitPercent: z.number().int().min(0).max(100).nullable(),
  turnHitPercent: z.number().int().min(0).max(100).nullable(),
  entryCachedTokens: z.number(),
  entryTotalTokens: z.number(),
  allCachedTokens: z.number(),
  allTotalTokens: z.number(),
  turnCount: z.number(),
  callCount: z.number(),
  entrySplit: entrySplitSchema.optional(),
});
export type EngineDashboardStats = z.output<typeof engineDashboardStatsSchema>;

export const dailyDashboardBucketSchema = z.object({
  date: z.string(),
  autoCount: z.number(),
  manualCount: z.number(),
  entryHitPercent: z.number().int().min(0).max(100).nullable(),
  turnHitPercent: z.number().int().min(0).max(100).nullable(),
  entryCachedTokens: z.number(),
  entryTotalTokens: z.number(),
  allCachedTokens: z.number(),
  allTotalTokens: z.number(),
  turnCount: z.number(),
  shedContextTokens: z.number(),
  postCompactSavedTokens: z.number(),
  estimatedSavingsUsd: z.number(),
  entrySplit: entrySplitSchema.optional(),
});
export type DailyDashboardBucket = z.output<typeof dailyDashboardBucketSchema>;

export const hostDashboardSchema = z.object({
  refreshState: z.enum(["refreshing", "failed"]).optional(),
  generatedAtMs: z.number(),
  ledgerStartedAtMs: z.number(),
  range: dashboardRangeSchema,
  config: idleCompactSettings.schema,
  compactions: z.object({
    autoCount: z.number(),
    manualCount: z.number(),
    skippedCount: z.number(),
    failedCount: z.number(),
    dryRunCount: z.number(),
    measuredCount: z.number(),
    shedContextTokens: z.number(),
    postCompactCalls: z.number(),
    postCompactSavedTokens: z.number(),
    estimatedSavingsUsd: z.number(),
  }),
  cache: z.object({
    entryHitPercent: z.number().int().min(0).max(100).nullable(),
    turnHitPercent: z.number().int().min(0).max(100).nullable(),
    entryCachedTokens: z.number(),
    entryTotalTokens: z.number(),
    allCachedTokens: z.number(),
    allTotalTokens: z.number(),
    turnCount: z.number(),
    callCount: z.number(),
    entrySplit: entrySplitSchema.optional(),
  }),
  byEngine: z.array(engineDashboardStatsSchema),
  daily: z.array(dailyDashboardBucketSchema),
  recentEvents: z.array(dashboardCompactionEventSchema),
});
export type HostDashboardSnapshot = z.output<typeof hostDashboardSchema>;

export const idleCompactStatusRpc = defineRpc({
  name: "idle-compact.status",
  input: z.object({
    agentId: z.string().optional(),
  }),
  output: statusSnapshotSchema,
});

export const idleCompactDashboardRpc = defineRpc({
  name: "idle-compact.dashboard",
  input: z.object({
    range: dashboardRangeSchema.default("30d"),
    force: z.boolean().optional(),
    allowPending: z.boolean().optional(),
  }),
  output: z.union([hostDashboardSchema, z.object({ pending: z.literal(true) })]),
});

export const idleCompactEventsSub = defineSubscription({
  name: "idle-compact.events",
  input: z.object({}),
  event: statusSnapshotSchema,
});

export const idleCompactSweepRpc = defineRpc({
  name: "idle-compact.sweep",
  input: z.object({}),
  output: z.object({
    checked: z.number(),
    triggered: z.number(),
  }),
});

export const idleCompactNowRpc = defineRpc({
  name: "idle-compact.compact-now",
  input: z.object({
    agentId: z.string(),
  }),
  output: z.object({
    ok: z.boolean(),
    message: z.string(),
  }),
});

export const idleCompactCancelRpc = defineRpc({
  name: "idle-compact.cancel",
  input: z.object({
    agentId: z.string(),
  }),
  output: z.object({
    ok: z.boolean(),
  }),
});

export const idleCompactSetSessionAutoRpc = defineRpc({
  name: "idle-compact.set-session-auto",
  input: z.object({
    agentId: z.string(),
    enabled: z.boolean(),
  }),
  output: z.object({
    ok: z.boolean(),
    autoEnabled: z.boolean(),
    autoOverride: autoOverrideSchema,
    message: z.string(),
  }),
});
