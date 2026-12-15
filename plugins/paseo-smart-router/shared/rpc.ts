import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";
import { autoResumeSnapshotSchema } from "./auto-resume";
import { errorRetrySnapshotSchema } from "./error-retry";
import {
  codexFastReasonSchema,
  routeDecisionEntrySchema,
  routeReasonCodeSchema,
} from "./route-metadata";
import { routeTierSchema, smartRouterSettingsSchema } from "./settings";
import { normalizedUsageReportSchema } from "./usage-types";

export const candidatePreviewSchema = z.object({
  provider: z.string(),
  model: z.string(),
  modeId: z.string().nullable(),
  thinkingOptionId: z.string().nullable(),
  tier: routeTierSchema,
  status: z.string(),
  weeklyRemainingPct: z.number().nullable(),
  sessionRemainingPct: z.number().nullable(),
  weeklyResetsAt: z.string().nullable().optional(),
  hoursToReset: z.number().nullable(),
  isExpiring: z.boolean(),
  burnUrgency: z.number().nullable(),
  skipReason: z.string().nullable(),
  quotaSummary: z.string().nullable(),
});

export type CandidatePreview = z.output<typeof candidatePreviewSchema>;

export const routePreviewSchema = z.object({
  routeId: z.string(),
  routeName: z.string(),
  description: z.string(),
  strategy: z.enum(["expiring", "priority"]),
  ok: z.boolean(),
  winner: z
    .object({
      provider: z.string(),
      model: z.string(),
      modeId: z.string().nullable(),
      thinkingOptionId: z.string().nullable(),
      serviceTier: z.string().nullable(),
      codexFastReason: codexFastReasonSchema.nullable(),
      codexFastSummary: z.string().nullable(),
      tier: routeTierSchema,
      reason: routeReasonCodeSchema,
      reasonSummary: z.string(),
      quotaSummary: z.string().nullable(),
    })
    .nullable(),
  warning: z.string().nullable(),
  error: z.string().nullable(),
  candidates: z.array(candidatePreviewSchema),
});

export type RoutePreview = z.output<typeof routePreviewSchema>;

export const hostProviderCatalogEntrySchema = z.object({
  id: z.string(),
  label: z.string(),
  available: z.boolean(),
  disabled: z.boolean(),
  models: z.array(
    z.object({
      id: z.string(),
      label: z.string(),
      thinkingOptions: z.array(z.object({ id: z.string(), label: z.string() })).optional(),
      defaultThinkingOptionId: z.string().nullable().optional(),
    }),
  ),
  modes: z.array(
    z.object({
      id: z.string(),
      label: z.string(),
      permissionTier: z.string().optional(),
      isUnattended: z.boolean().optional(),
    }),
  ),
  thinkingOptions: z.array(z.object({ id: z.string(), label: z.string() })),
});

export type HostProviderCatalogEntry = z.output<typeof hostProviderCatalogEntrySchema>;

export const routerPreviewOutputSchema = z.object({
  generatedAt: z.string(),
  usageFetchedAt: z.string().nullable(),
  routes: z.array(routePreviewSchema),
  usage: z.array(normalizedUsageReportSchema),
  providers: z.array(hostProviderCatalogEntrySchema),
  recentDecisions: z.array(routeDecisionEntrySchema),
  codexFast: z
    .object({
      fastOn: z.boolean(),
      serviceTier: z.string(),
      reason: codexFastReasonSchema,
      aheadPp: z.number().nullable(),
      usedPct: z.number().nullable(),
      summary: z.string(),
    })
    .nullable(),
});

export type RouterPreviewOutput = z.output<typeof routerPreviewOutputSchema>;

export const routerPreviewRpc = defineRpc({
  name: "smart-router.preview",
  input: z.object({
    refreshUsage: z.boolean().optional(),
    draftConfig: smartRouterSettingsSchema.optional(),
  }),
  output: routerPreviewOutputSchema,
});

export const routerDecisionsRpc = defineRpc({
  name: "smart-router.decisions",
  input: z.object({
    limit: z.number().int().min(1).max(100).optional(),
  }),
  output: z.object({
    decisions: z.array(routeDecisionEntrySchema),
  }),
});

export const autoResumeEventsSub = defineSubscription({
  name: "smart-router.auto-resume.events",
  input: z.object({}),
  event: autoResumeSnapshotSchema,
});

export const cancelAutoResumeRpc = defineRpc({
  name: "smart-router.cancel-auto-resume",
  input: z.object({
    agentId: z.string().min(1).max(128),
    jobId: z.string().min(1).max(96),
    replacementAgentId: z.string().min(1).max(128).optional(),
  }),
  output: z.object({ canceled: z.boolean() }),
});

export const errorRetryEventsSub = defineSubscription({
  name: "smart-router.error-retry.events",
  input: z.object({}),
  event: errorRetrySnapshotSchema,
});

export const cancelErrorRetryRpc = defineRpc({
  name: "smart-router.cancel-error-retry",
  input: z.object({
    agentId: z.string().min(1).max(128),
    jobId: z.string().min(1).max(96),
    replacementAgentId: z.string().min(1).max(128).optional(),
  }),
  output: z.object({ canceled: z.boolean() }),
});

export const triggerErrorRetryNowRpc = defineRpc({
  name: "smart-router.trigger-error-retry-now",
  input: z.object({
    agentId: z.string().min(1).max(128),
    jobId: z.string().min(1).max(96),
  }),
  output: z.object({ triggered: z.boolean() }),
});
