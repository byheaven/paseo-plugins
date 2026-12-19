import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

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

export const askInboxSettingsSchema = z.object({
  inlineChatAnnotations: z.boolean().default(true),
  hostLabelStripPrefix: z.string().max(64).default(""),
  extraAllowedRoots: z.array(z.string().trim().min(1).max(512)).default([]),
  localScheduleWorkspaceTitles: z.record(z.string(), z.string().trim().min(1).max(56)).optional(),
  projectRules: z.array(projectGroupRuleSchema).default([]),
  handoffGuidance: z.string().max(2000).default(""),
  promptTitlePathMarkers: z.array(z.string().trim().min(1).max(256)).default([]),
});

export type AskInboxConfig = z.output<typeof askInboxSettingsSchema>;

export const askInboxSettings = defineSettings({
  id: "ask-inbox",
  scope: "host",
  version: 1,
  schema: askInboxSettingsSchema,
});

export const DEFAULT_ASK_INBOX_CONFIG: AskInboxConfig = askInboxSettingsSchema.parse({});

export function parseAskInboxConfig(raw: unknown): AskInboxConfig {
  const parsed = askInboxSettingsSchema.safeParse(raw ?? {});
  return parsed.success ? parsed.data : DEFAULT_ASK_INBOX_CONFIG;
}
