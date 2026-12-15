import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";
import { autoResumeSnapshotSchema } from "./auto-resume";
import { clusterStatusOutputSchema, hostHealthSnapshotSchema } from "./cluster";
import { errorRetrySnapshotSchema } from "./error-retry";
import {
  providerCooldownEntrySchema,
  providerRuntimeMetaSchema,
} from "./provider-family";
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

export const codexFastSummarySchema = z.object({
  fastOn: z.boolean(),
  serviceTier: z.string(),
  reason: codexFastReasonSchema,
  aheadPp: z.number().nullable(),
  usedPct: z.number().nullable(),
  summary: z.string(),
});

export type CodexFastSummary = z.output<typeof codexFastSummarySchema>;

export const routerPreviewOutputSchema = z.object({
  generatedAt: z.string(),
  usageFetchedAt: z.string().nullable(),
  routes: z.array(routePreviewSchema),
  usage: z.array(normalizedUsageReportSchema),
  providers: z.array(hostProviderCatalogEntrySchema),
  providerProfiles: z.array(providerRuntimeMetaSchema).default([]),
  cooldowns: z.array(providerCooldownEntrySchema).default([]),
  recentDecisions: z.array(routeDecisionEntrySchema),
  codexFast: codexFastSummarySchema.nullable(),
  codexFastByProvider: z.record(z.string(), codexFastSummarySchema).default({}),
});

export type RouterPreviewOutput = z.output<typeof routerPreviewOutputSchema>;

export const hostHealthRpc = defineRpc({
  name: "smart-router.host-health",
  input: z.object({
    refresh: z.boolean().optional(),
  }),
  output: hostHealthSnapshotSchema,
});

export const clusterStatusRpc = defineRpc({
  name: "smart-router.cluster-status",
  input: z.object({
    refresh: z.boolean().optional(),
  }),
  output: clusterStatusOutputSchema,
});

export const clearCooldownRpc = defineRpc({
  name: "smart-router.clear-cooldown",
  input: z.object({
    provider: z.string().min(1).max(96),
  }),
  output: z.object({ cleared: z.boolean() }),
});

export const manageProviderProfileInputSchema = z
  .discriminatedUnion("action", [
    z.object({
      action: z.literal("create"),
      id: z
        .string()
        .trim()
        .min(2)
        .max(64)
        .regex(
          /^[a-z](?:[a-z0-9-]*[a-z0-9])?$/,
          "Provider ID must start with a lowercase letter, end with a letter or digit, and use only lowercase letters, digits, or hyphens",
        ),
      extendsProvider: z.enum(["codex", "claude", "better-paseo-antigravity"]),
      label: z.string().trim().min(1).max(80),
      kind: z.enum(["subscription_isolated", "api_key"]),
      isolatedHomePath: z.string().trim().max(512).optional(),
      apiKey: z.string().trim().max(512).optional(),
      baseUrl: z.string().trim().max(256).optional(),
      enabled: z.boolean().default(true),
    }),
    z.object({
      action: z.literal("set_enabled"),
      id: z.string().trim().min(1).max(96),
      enabled: z.boolean(),
    }),
    z.object({
      action: z.literal("delete"),
      id: z.string().trim().min(1).max(96),
    }),
  ])
  .superRefine((val, ctx) => {
    if (
      val.action === "create" &&
      val.extendsProvider === "better-paseo-antigravity" &&
      val.kind === "api_key"
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["kind"],
        message: "Antigravity 仅支持隔离订阅账号，不支持按量 API Key 槽位。",
      });
    }
  });

export type ManageProviderProfileInput = z.input<typeof manageProviderProfileInputSchema>;

export const manageProviderProfileRpc = defineRpc({
  name: "smart-router.manage-provider-profile",
  input: manageProviderProfileInputSchema,
  output: z.object({
    ok: z.boolean(),
    id: z.string(),
    message: z.string(),
    loginHint: z.string().nullable().default(null),
    restartRequired: z.boolean().default(false),
  }),
});

export const accountLoginFlowSchema = z.enum([
  "device_code",
  "url_and_code",
  "url_with_optional_code",
]);
export type AccountLoginFlow = z.output<typeof accountLoginFlowSchema>;

export const accountLoginStatusSchema = z.enum([
  "starting",
  "awaiting_user",
  "verifying",
  "succeeded",
  "failed",
  "canceled",
]);
export type AccountLoginStatus = z.output<typeof accountLoginStatusSchema>;

export const accountLoginSessionViewSchema = z.object({
  sessionId: z.string(),
  providerId: z.string(),
  family: z.enum(["codex", "claude", "better-paseo-antigravity"]),
  flow: accountLoginFlowSchema,
  status: accountLoginStatusSchema,
  verificationUrl: z.string().nullable(),
  userCode: z.string().nullable(),
  message: z.string(),
  fallbackCommand: z.string().nullable(),
  startedAt: z.string(),
  expiresAt: z.string(),
  accountLabel: z.string().nullable(),
});
export type AccountLoginSessionView = z.output<typeof accountLoginSessionViewSchema>;

export const accountLoginStartRpc = defineRpc({
  name: "smart-router.account-login.start",
  input: z.object({
    providerId: z.string().trim().min(1).max(96),
  }),
  output: accountLoginSessionViewSchema,
});

export const accountLoginStatusRpc = defineRpc({
  name: "smart-router.account-login.status",
  input: z.object({
    sessionId: z.string().trim().min(1).max(128),
  }),
  output: accountLoginSessionViewSchema,
});

export const accountLoginSubmitRpc = defineRpc({
  name: "smart-router.account-login.submit",
  input: z.object({
    sessionId: z.string().trim().min(1).max(128),
    code: z.string().trim().min(1).max(2048),
  }),
  output: accountLoginSessionViewSchema,
});

export const accountLoginCancelRpc = defineRpc({
  name: "smart-router.account-login.cancel",
  input: z.object({
    sessionId: z.string().trim().min(1).max(128),
  }),
  output: z.object({
    canceled: z.boolean(),
  }),
});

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
