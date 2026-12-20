import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const GITHUB_REPO_PATTERN = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
export const OVERVIEW_PROJECT_KEY_PATTERN = /^[A-Za-z0-9._-]+$/;

export const projectGroupRuleSchema = z.object({
  key: z.string().trim().min(1).max(64),
  label: z.string().trim().min(1).max(64),
  order: z.number().int().min(0).max(999).default(50),
  repoNames: z.array(z.string().trim().min(1).max(128)).default([]),
  pathFragments: z.array(z.string().trim().min(1).max(256)).default([]),
  keywords: z.array(z.string().trim().min(1).max(128)).default([]),
  matchPrimaryBot: z.boolean().default(false),
  botMatch: z.string().trim().max(64).optional(),
});

export type ProjectGroupRule = z.output<typeof projectGroupRuleSchema>;

export const projectOverviewGithubQuerySchema = z.object({
  id: z.string().trim().min(1).max(64),
  state: z.enum(["open", "closed"]).default("open"),
  labels: z.array(z.string().trim().min(1).max(64)).max(12).default([]),
  excludeLabels: z.array(z.string().trim().min(1).max(64)).max(12).default([]),
  itemKind: z.enum(["idea", "decision", "backlog"]).default("backlog"),
  autonomy: z.enum(["auto", "manual", "blocked"]).default("manual"),
  limit: z.number().int().min(1).max(200).default(100),
});

export type ProjectOverviewGithubQuery = z.output<typeof projectOverviewGithubQuerySchema>;

export const projectOverviewGithubSourceSchema = z.object({
  id: z.string().trim().min(1).max(64),
  repo: z.string().trim().regex(GITHUB_REPO_PATTERN, "Expected owner/repo"),
  queries: z.array(projectOverviewGithubQuerySchema).min(1).max(10),
  pollIntervalMs: z.number().int().min(60_000).max(3_600_000).default(300_000),
});

export type ProjectOverviewGithubSource = z.output<typeof projectOverviewGithubSourceSchema>;

export const projectOverviewVisionSchema = z
  .object({
    path: z.string().trim().min(1).max(512),
    sectionHeading: z.string().trim().min(1).max(128).optional(),
    editMode: z.enum(["direct", "bot-pr", "readonly"]).default("direct"),
    targetBranch: z.string().trim().min(1).max(128).optional(),
  })
  .superRefine((val, ctx) => {
    if (val.editMode === "bot-pr" && val.sectionHeading) {
      ctx.addIssue({
        code: "custom",
        path: ["sectionHeading"],
        message: "bot-pr Vision mode does not support sectionHeading",
      });
    }
  });

export type ProjectOverviewVisionConfig = z.output<typeof projectOverviewVisionSchema>;

export const projectOverviewProjectSchema = z
  .object({
    key: z
      .string()
      .trim()
      .min(1)
      .max(64)
      .regex(OVERVIEW_PROJECT_KEY_PATTERN, "Expected ASCII key [A-Za-z0-9._-]"),
    label: z.string().trim().min(1).max(64),
    order: z.number().int().min(0).max(999).default(50),
    summary: z.string().trim().max(240).optional(),
    teamRepo: z.boolean().default(false),
    botMatch: z.string().trim().min(1).max(64).optional(),
    botServerId: z.string().trim().min(1).max(128).optional(),
    matchPrimaryBot: z.boolean().default(false),
    vision: projectOverviewVisionSchema.optional(),
    githubSources: z.array(projectOverviewGithubSourceSchema).max(6).default([]),
  })
  .superRefine((val, ctx) => {
    if (val.teamRepo && val.vision?.editMode === "direct") {
      ctx.addIssue({
        code: "custom",
        path: ["vision", "editMode"],
        message: "teamRepo projects cannot use direct Vision write mode",
      });
    }
  });

export type ProjectOverviewProjectConfig = z.output<typeof projectOverviewProjectSchema>;

export const projectOverviewConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    writeMode: z.enum(["primary", "replica", "readonly"]).default("readonly"),
    overviewPath: z.string().trim().max(512).default(""),
    capturePath: z.string().trim().max(512).default(""),
    captureBotMatch: z.string().trim().min(1).max(64).optional(),
    captureBotServerId: z.string().trim().min(1).max(128).optional(),
    captureMatchPrimaryBot: z.boolean().default(true),
    maxAgentProposalsPerProject: z.number().int().min(1).max(20).default(5),
    projects: z.array(projectOverviewProjectSchema).max(24).default([]),
  })
  .superRefine((val, ctx) => {
    const seen = new Set<string>();
    for (let i = 0; i < val.projects.length; i += 1) {
      const normalized = val.projects[i]!.key.toLowerCase();
      if (seen.has(normalized)) {
        ctx.addIssue({
          code: "custom",
          path: ["projects", i, "key"],
          message: `Duplicate project key: ${val.projects[i]!.key}`,
        });
      }
      seen.add(normalized);
    }
  });

export type ProjectOverviewConfig = z.output<typeof projectOverviewConfigSchema>;

export const DEFAULT_PROJECT_OVERVIEW_CONFIG: ProjectOverviewConfig =
  projectOverviewConfigSchema.parse({});

export const askInboxSettingsSchema = z.object({
  inlineChatAnnotations: z.boolean().default(true),
  hostLabelStripPrefix: z.string().max(64).default(""),
  extraAllowedRoots: z.array(z.string().trim().min(1).max(512)).default([]),
  localScheduleWorkspaceTitles: z.record(z.string(), z.string().trim().min(1).max(56)).optional(),
  projectRules: z.array(projectGroupRuleSchema).default([]),
  handoffGuidance: z.string().max(2000).default(""),
  promptTitlePathMarkers: z.array(z.string().trim().min(1).max(256)).default([]),
  projectOverview: projectOverviewConfigSchema.default(DEFAULT_PROJECT_OVERVIEW_CONFIG),
});

export type AskInboxConfig = z.output<typeof askInboxSettingsSchema>;

export const askInboxSettings = defineSettings({
  id: "ask-inbox",
  scope: "host",
  version: 1,
  schema: askInboxSettingsSchema,
});

export const DEFAULT_ASK_INBOX_CONFIG: AskInboxConfig = askInboxSettingsSchema.parse({});

function parseField<T>(schema: z.ZodType<T>, value: unknown, fallback: T): T {
  const parsed = schema.safeParse(value);
  return parsed.success ? parsed.data : fallback;
}

export function parseAskInboxConfig(raw: unknown): AskInboxConfig {
  const parsed = askInboxSettingsSchema.safeParse(raw ?? {});
  if (parsed.success) return parsed.data;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return DEFAULT_ASK_INBOX_CONFIG;
  }
  const record = raw as Record<string, unknown>;
  const shape = askInboxSettingsSchema.shape;
  return {
    inlineChatAnnotations: parseField(
      shape.inlineChatAnnotations,
      record.inlineChatAnnotations,
      DEFAULT_ASK_INBOX_CONFIG.inlineChatAnnotations,
    ),
    hostLabelStripPrefix: parseField(
      shape.hostLabelStripPrefix,
      record.hostLabelStripPrefix,
      DEFAULT_ASK_INBOX_CONFIG.hostLabelStripPrefix,
    ),
    extraAllowedRoots: parseField(
      shape.extraAllowedRoots,
      record.extraAllowedRoots,
      DEFAULT_ASK_INBOX_CONFIG.extraAllowedRoots,
    ),
    localScheduleWorkspaceTitles: parseField(
      shape.localScheduleWorkspaceTitles,
      record.localScheduleWorkspaceTitles,
      DEFAULT_ASK_INBOX_CONFIG.localScheduleWorkspaceTitles,
    ),
    projectRules: parseField(
      shape.projectRules,
      record.projectRules,
      DEFAULT_ASK_INBOX_CONFIG.projectRules,
    ),
    handoffGuidance: parseField(
      shape.handoffGuidance,
      record.handoffGuidance,
      DEFAULT_ASK_INBOX_CONFIG.handoffGuidance,
    ),
    promptTitlePathMarkers: parseField(
      shape.promptTitlePathMarkers,
      record.promptTitlePathMarkers,
      DEFAULT_ASK_INBOX_CONFIG.promptTitlePathMarkers,
    ),
    projectOverview: parseField(
      shape.projectOverview,
      record.projectOverview,
      DEFAULT_ASK_INBOX_CONFIG.projectOverview,
    ),
  };
}
