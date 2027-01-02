import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";
import {
  DEFAULT_RUNTIME_ALERTS_POLICY,
  isIsolatedRuntimeAlertsInvalid,
  isolateRuntimeAlertsInRawSettings,
  markIsolatedRuntimeAlertsInvalid,
  parseRuntimeAlertsIsolated,
  type RuntimeAlertsPolicy,
} from "./runtime-alerts";

export const GITHUB_REPO_PATTERN = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
export const OVERVIEW_PROJECT_KEY_PATTERN = /^[A-Za-z0-9._-]+$/;
const DAILY_TEMPLATE_PLACEHOLDER = "{YYYY-MM-DD}";
const MARKDOWN_EXT_PATTERN = /\.(?:md|markdown)$/i;
const ATX_HEADING_PATTERN = /^#{1,6}[ \t]+\S/;
const ADAPTER_UNSAFE_CMD_RE = /[\s;|&$`<>\\*?[\]{}()'"!\0]/;

export const captureDispatchModeSchema = z.enum(["immediate", "scheduled"]);
export type CaptureDispatchMode = z.output<typeof captureDispatchModeSchema>;

function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export const projectGroupRuleSchema = z.object({
  key: z.string().trim().min(1).max(64),
  label: z.string().trim().min(1).max(64),
  order: z.number().int().min(0).max(999).default(50),
  repoNames: z.array(z.string().trim().min(1).max(128)).default([]),
  pathFragments: z.array(z.string().trim().min(1).max(256)).default([]),
  keywords: z.array(z.string().trim().min(1).max(128)).default([]),
  matchPrimaryBot: z.boolean().default(false),
  botId: z.string().trim().min(1).max(64).optional(),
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
    botId: z.string().trim().min(1).max(64).optional(),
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
    captureDailyTemplate: z.string().trim().max(512).default(""),
    captureAdapterCommand: z.string().trim().max(512).default(""),
    captureTimeZone: z.string().trim().min(1).max(64).optional(),
    captureSectionHeading: z.string().trim().min(1).max(128).optional(),
    captureDispatchMode: captureDispatchModeSchema.default("immediate"),
    captureReservedTokens: z.array(z.string().trim().min(1).max(64)).max(16).default([]),
    captureBotId: z.string().trim().min(1).max(64).optional(),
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
    if (val.captureDailyTemplate) {
      const tpl = val.captureDailyTemplate;
      const hasValidRoot = tpl.startsWith("/") || tpl.startsWith("~/") || tpl.startsWith("~\\");
      const hasTraversal = /(?:^|[\\/])\.\.(?:$|[\\/])/.test(tpl) || tpl.includes("\0");
      const expandedSample = tpl.replaceAll(DAILY_TEMPLATE_PLACEHOLDER, "2026-01-01");
      if (
        !tpl.includes(DAILY_TEMPLATE_PLACEHOLDER) ||
        !hasValidRoot ||
        hasTraversal ||
        !MARKDOWN_EXT_PATTERN.test(expandedSample)
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["captureDailyTemplate"],
          message:
            "captureDailyTemplate must be an absolute or ~/ Markdown path containing {YYYY-MM-DD} without '..'",
        });
      }
    }
    if (val.captureTimeZone && !isValidTimeZone(val.captureTimeZone)) {
      ctx.addIssue({
        code: "custom",
        path: ["captureTimeZone"],
        message: `Invalid IANA timeZone: ${val.captureTimeZone}`,
      });
    }
    if (
      val.captureSectionHeading &&
      (/[\r\n]/.test(val.captureSectionHeading) || !ATX_HEADING_PATTERN.test(val.captureSectionHeading))
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["captureSectionHeading"],
        message: "captureSectionHeading must be a single-line ATX Markdown heading (e.g. '## Quick Capture')",
      });
    }
    if (val.captureAdapterCommand) {
      const cmd = val.captureAdapterCommand;
      const hasValidRoot = cmd.startsWith("/") || cmd.startsWith("~/") || cmd.startsWith("~\\");
      const hasTraversal = /(?:^|[\\/])\.\.(?:$|[\\/])/.test(cmd);
      if (!hasValidRoot || hasTraversal || ADAPTER_UNSAFE_CMD_RE.test(cmd)) {
        ctx.addIssue({
          code: "custom",
          path: ["captureAdapterCommand"],
          message:
            "captureAdapterCommand must be a single absolute or ~/ executable path without '..', spaces, or shell metacharacters",
        });
      }
      if (val.captureDispatchMode !== "scheduled") {
        ctx.addIssue({
          code: "custom",
          path: ["captureDispatchMode"],
          message: "captureAdapterCommand requires captureDispatchMode='scheduled'",
        });
      }
    }
  });

export type ProjectOverviewConfig = z.output<typeof projectOverviewConfigSchema>;

export const DEFAULT_PROJECT_OVERVIEW_CONFIG: ProjectOverviewConfig =
  projectOverviewConfigSchema.parse({});

const KEYCHAIN_SERVICE_RE = /^[A-Za-z0-9._-]{1,128}$/;
const SAFE_BINARY_RE = /^(?:[A-Za-z0-9._-]+|(?:\/|~\/)[A-Za-z0-9._/@+-]+)$/;

export const secretRuntimeConfigSchema = z
  .object({
    enabled: z.boolean().default(true),
    keychainService: z
      .string()
      .trim()
      .regex(KEYCHAIN_SERVICE_RE, "Invalid Keychain service identifier")
      .default("com.paseo.ask-inbox.host-sudo-password"),
    bwsAccessTokenKeychainService: z
      .string()
      .trim()
      .regex(KEYCHAIN_SERVICE_RE, "Invalid Bitwarden Keychain service identifier")
      .default("bws-access-token"),
    bwsBinary: z
      .string()
      .trim()
      .regex(SAFE_BINARY_RE, "Invalid bws binary name or path")
      .default("bws"),
    sudoLeaseMinutes: z.number().int().min(1).max(5).default(5),
    pendingTimeoutMinutes: z.number().int().min(1).max(30).default(10),
  })
  .strict();

export type SecretRuntimeConfig = z.output<typeof secretRuntimeConfigSchema>;

export const DEFAULT_SECRET_RUNTIME_CONFIG: SecretRuntimeConfig =
  secretRuntimeConfigSchema.parse({});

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

export const askInboxSettingsSchema = z.object({
  inlineChatAnnotations: z.boolean().default(true),
  scrollToLatestReplyTop: z.boolean().default(true),
  foldLongReplies: z.boolean().default(true),
  hostLabelStripPrefix: z.string().max(64).default(""),
  extraAllowedRoots: z.array(z.string().trim().min(1).max(512)).default([]),
  // Legacy documents must remain readable until the host removes the mapping.
  localScheduleWorkspaceTitles: z.record(z.string(), z.string().trim().min(1).max(56)).optional(),
  projectRules: z.array(projectGroupRuleSchema).default([]),
  handoffGuidance: z.string().max(2000).default(""),
  promptTitlePathMarkers: z.array(z.string().trim().min(1).max(256)).default([]),
  projectOverview: projectOverviewConfigSchema.default(DEFAULT_PROJECT_OVERVIEW_CONFIG),
  idleArchiveEnabled: z.boolean().default(false),
  idleArchiveDays: z.number().int().min(1).max(365).default(3),
  idleArchiveIntervalMinutes: z.number().int().min(5).max(1440).default(180),
  idleArchiveOptOutLabel: z.string().trim().max(64).default("keep"),
  idleArchiveSnapshotDirtyWorktrees: z.boolean().default(false),
  secretRuntime: secretRuntimeConfigSchema.default(DEFAULT_SECRET_RUNTIME_CONFIG),
  runtimeAlerts: isolatedRuntimeAlertsSchema,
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

export function tryParseAskInboxConfig(raw: unknown): {
  config: AskInboxConfig;
  runtimeAlertsInvalid: boolean;
} {
  const preInvalid =
    Boolean(raw && typeof raw === "object" && !Array.isArray(raw)) &&
    isIsolatedRuntimeAlertsInvalid((raw as Record<string, unknown>).runtimeAlerts);
  const { sanitized, alerts } = isolateRuntimeAlertsInRawSettings(raw ?? {});
  const invalid = preInvalid || alerts.invalid;
  const parsed = askInboxSettingsSchema.safeParse(sanitized ?? {});
  if (parsed.success) {
    return { config: parsed.data, runtimeAlertsInvalid: invalid };
  }
  if (!sanitized || typeof sanitized !== "object" || Array.isArray(sanitized)) {
    return { config: DEFAULT_ASK_INBOX_CONFIG, runtimeAlertsInvalid: invalid };
  }
  const record = sanitized as Record<string, unknown>;
  const shape = askInboxSettingsSchema.shape;
  return {
    runtimeAlertsInvalid: invalid,
    config: {
      inlineChatAnnotations: parseField(
        shape.inlineChatAnnotations,
        record.inlineChatAnnotations,
        DEFAULT_ASK_INBOX_CONFIG.inlineChatAnnotations,
      ),
      scrollToLatestReplyTop: parseField(
        shape.scrollToLatestReplyTop,
        record.scrollToLatestReplyTop,
        DEFAULT_ASK_INBOX_CONFIG.scrollToLatestReplyTop,
      ),
      foldLongReplies: parseField(
        shape.foldLongReplies,
        record.foldLongReplies,
        DEFAULT_ASK_INBOX_CONFIG.foldLongReplies,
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
      idleArchiveEnabled: parseField(
        shape.idleArchiveEnabled,
        record.idleArchiveEnabled,
        DEFAULT_ASK_INBOX_CONFIG.idleArchiveEnabled,
      ),
      idleArchiveDays: parseField(
        shape.idleArchiveDays,
        record.idleArchiveDays,
        DEFAULT_ASK_INBOX_CONFIG.idleArchiveDays,
      ),
      idleArchiveIntervalMinutes: parseField(
        shape.idleArchiveIntervalMinutes,
        record.idleArchiveIntervalMinutes,
        DEFAULT_ASK_INBOX_CONFIG.idleArchiveIntervalMinutes,
      ),
      idleArchiveOptOutLabel: parseField(
        shape.idleArchiveOptOutLabel,
        record.idleArchiveOptOutLabel,
        DEFAULT_ASK_INBOX_CONFIG.idleArchiveOptOutLabel,
      ),
      idleArchiveSnapshotDirtyWorktrees: parseField(
        shape.idleArchiveSnapshotDirtyWorktrees,
        record.idleArchiveSnapshotDirtyWorktrees,
        DEFAULT_ASK_INBOX_CONFIG.idleArchiveSnapshotDirtyWorktrees,
      ),
      secretRuntime: parseField(
        shape.secretRuntime,
        record.secretRuntime,
        DEFAULT_ASK_INBOX_CONFIG.secretRuntime,
      ),
      runtimeAlerts: alerts.config,
    },
  };
}

export function parseAskInboxConfig(raw: unknown): AskInboxConfig {
  return tryParseAskInboxConfig(raw).config;
}
