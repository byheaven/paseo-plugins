import { z } from "zod";
import { projectGroupRuleSchema } from "./settings";

export const BOT_PORTRAIT_SHAPES = [
  "bean",
  "square",
  "cushion",
  "bun",
  "diamond",
  "arch",
  "riverStone",
  "pudding",
] as const;

export type BotPortraitShape = (typeof BOT_PORTRAIT_SHAPES)[number];

export const botPortraitSchema = z.enum(BOT_PORTRAIT_SHAPES);

export const BOT_COLOR_SWATCHES = [
  "#EC9BAD",
  "#F0D695",
  "#83CBAC",
  "#9BC4E2",
  "#C4A8E0",
  "#F2B494",
  "#A8D5BA",
  "#B8C5D6",
] as const;

export const DEFAULT_BOT_COLOR = "#83CBAC";
export const DEFAULT_BOT_PORTRAIT: BotPortraitShape = "bean";

export const BOT_IDENTITY_PREFIX = "ask-inbox:";
export const ASK_INBOX_BOT_ID_META_KEY = "ask-inbox.bot-id";
export const ASK_INBOX_BOT_THREAD_META_KEY = "ask-inbox.bot-thread";
export const ASK_INBOX_BOT_CLAUDE_AGENT_META_KEY = "ask-inbox.bot-claude-agent";
export const ASK_INBOX_BOT_RULE_INJECT_META_KEY = "ask-inbox.bot-rule-inject";
/** On a draft only: the Bot it belongs to and the engine chosen in it. The host drops it on create. */
export const ASK_INBOX_BOT_DRAFT_META_KEY = "ask-inbox.bot-draft";
export const MAX_BOT_HISTORY_IDS = 50;
export const MAX_BOT_SIDE_TOPIC_IDS = 200;
export const MAX_BOT_RULE_FILES = 24;
export const MAX_BOT_PROJECT_MATCHES = 16;

export const botColorSchema = z
  .string()
  .trim()
  .regex(/^#[0-9A-Fa-f]{6}$/, "Color must be a 6-digit hex value like #83CBAC");

export const botIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9._-]+$/, "Bot id may contain only ASCII letters, digits, '.', '_', or '-'");

export const botNameSchema = z.string().trim().min(1).max(64);

export const botClaudeAgentSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(
    /^[A-Za-z0-9._-]+$/,
    "Claude agent name may contain only ASCII letters, digits, '.', '_', or '-'",
  );

export const botAgentConfigSchema = z
  .object({
    provider: z.string().trim().min(1).max(160).optional(),
    model: z.string().trim().min(1).max(160).optional(),
    modeId: z.string().trim().min(1).max(120).optional(),
    thinkingOptionId: z.string().trim().min(1).max(120).optional(),
    profileId: z.string().trim().min(1).max(128).optional(),
    options: z.record(z.string(), z.union([z.string().max(512), z.boolean()])).optional(),
  })
  .refine((value) => Boolean(value.provider || value.profileId), {
    message: "agentConfig requires provider or profileId",
  });

export type BotAgentConfig = z.output<typeof botAgentConfigSchema>;

export const botUnreadEntrySchema = z.object({
  agentId: z.string().min(1).max(128),
  turnId: z.string().max(160).optional(),
  failed: z.boolean().default(false),
  updatedAtMs: z.number().int().nonnegative(),
});

export type BotUnreadEntry = z.output<typeof botUnreadEntrySchema>;

export const botPendingRotationSchema = z.object({
  opId: z.string().min(1).max(96),
  oldAgentId: z.string().min(1).max(128).nullable(),
  newAgentId: z.string().min(1).max(128),
  stage: z.enum(["creating", "archiving"]),
  startedAtMs: z.number().int().nonnegative(),
});

export type BotPendingRotation = z.output<typeof botPendingRotationSchema>;

const previousMetadataValueSchema = z.union([
  z.string(),
  z.number(),
  z.boolean(),
  z.null(),
]);

export const botImportMetadataSnapshotSchema = z.record(
  z.string(),
  z.record(z.string(), previousMetadataValueSchema),
);

export const botImportRecordSchema = z.object({
  source: z.literal("personal-assistants"),
  sourceId: z.string().min(1).max(128),
  importedAtMs: z.number().int().nonnegative(),
  previousMetadataByAgent: botImportMetadataSnapshotSchema.default({}),
});

export type BotImportRecord = z.output<typeof botImportRecordSchema>;

export const botRecordSchema = z.object({
  id: botIdSchema,
  name: botNameSchema,
  primary: z.boolean().default(false),
  portrait: botPortraitSchema.default(DEFAULT_BOT_PORTRAIT),
  color: botColorSchema.default(DEFAULT_BOT_COLOR),
  workspaceDir: z.string().trim().max(1024).default(""),
  workspaceId: z.string().trim().max(128).nullable().default(null),
  ruleFiles: z.array(z.string().trim().min(1).max(1024)).max(MAX_BOT_RULE_FILES).default([]),
  injectRuleFiles: z.boolean().default(false),
  claudeAgent: botClaudeAgentSchema.nullable().default(null),
  instructions: z.string().max(16_000).default(""),
  projectMatch: z.array(z.string().trim().min(1).max(256)).max(MAX_BOT_PROJECT_MATCHES).default([]),
  agentConfig: botAgentConfigSchema.nullable().default(null),
  mainAgentId: z.string().trim().max(128).nullable().default(null),
  sideTopicAgentIds: z.array(z.string().min(1).max(128)).max(MAX_BOT_SIDE_TOPIC_IDS).default([]),
  historyAgentIds: z.array(z.string().min(1).max(128)).max(MAX_BOT_HISTORY_IDS).default([]),
  unreadByAgent: z.record(z.string(), botUnreadEntrySchema).default({}),
  viewedAtByAgent: z.record(z.string(), z.number().int().nonnegative()).default({}),
  pendingRotation: botPendingRotationSchema.nullable().default(null),
  order: z.number().int().min(0).max(9999).default(0),
  createdAtMs: z.number().int().nonnegative(),
  updatedAtMs: z.number().int().nonnegative(),
  archivedAtMs: z.number().int().nonnegative().nullable().default(null),
  importedFrom: botImportRecordSchema.optional(),
});

export type BotRecord = z.output<typeof botRecordSchema>;

export const botsStoreDocumentSchema = z.object({
  version: z.literal(1).default(1),
  bots: z.array(botRecordSchema).default([]),
});

export type BotsStoreDocument = z.output<typeof botsStoreDocumentSchema>;

export const botClientSummarySchema = z.object({
  id: botIdSchema,
  name: botNameSchema,
  primary: z.boolean(),
  portrait: botPortraitSchema,
  color: botColorSchema,
  workspaceDir: z.string(),
  effectiveWorkspaceDir: z.string(),
  workspaceId: z.string().nullable(),
  ruleFiles: z.array(z.string()),
  injectRuleFiles: z.boolean().default(false),
  claudeAgent: botClaudeAgentSchema.nullable().default(null),
  instructions: z.string(),
  projectMatch: z.array(z.string()),
  agentConfig: botAgentConfigSchema.nullable(),
  mainAgentId: z.string().nullable(),
  sideTopicAgentIds: z.array(z.string()),
  historyAgentIds: z.array(z.string()),
  unreadByAgent: z.record(z.string(), botUnreadEntrySchema),
  unreadCount: z.number().int().nonnegative(),
  hasFailedUnread: z.boolean(),
  order: z.number().int().nonnegative(),
  createdAtMs: z.number().int().nonnegative(),
  updatedAtMs: z.number().int().nonnegative(),
  archivedAtMs: z.number().int().nonnegative().nullable(),
  importedFromSource: z.literal("personal-assistants").optional(),
});

export type BotClientSummary = z.output<typeof botClientSummarySchema>;

export const hostBotsSnapshotSchema = z.object({
  serverId: z.string().min(1).max(128),
  hostLabel: z.string().max(128),
  instanceId: z.string().max(128).optional(),
  revision: z.number().int().nonnegative(),
  generatedAtMs: z.number().int().nonnegative(),
  bots: z.array(botClientSummarySchema),
  archivedBots: z.array(botClientSummarySchema),
  legacyImport: z.object({
    available: z.boolean(),
    totalCount: z.number().int().nonnegative(),
    pendingCount: z.number().int().nonnegative(),
    importedCount: z.number().int().nonnegative(),
  }),
  projectRules: z.array(projectGroupRuleSchema).default([]),
});

export type HostBotsSnapshot = z.output<typeof hostBotsSnapshotSchema>;

export const legacyImportPreviewItemSchema = z.object({
  sourceId: z.string(),
  name: z.string(),
  primary: z.boolean(),
  portrait: botPortraitSchema,
  color: botColorSchema,
  agentId: z.string().nullable(),
  historyCount: z.number().int().nonnegative(),
  secondaryChatCount: z.number().int().nonnegative(),
  alreadyImported: z.boolean(),
});

export type LegacyImportPreviewItem = z.output<typeof legacyImportPreviewItemSchema>;

export const botRuleFilePreviewSchema = z.object({
  ok: z.boolean(),
  path: z.string(),
  title: z.string(),
  relativePath: z.string(),
  language: z.string(),
  content: z.string(),
  truncated: z.boolean(),
  lineCount: z.number().int().nonnegative(),
  error: z.string().optional(),
});

export type BotRuleFilePreview = z.output<typeof botRuleFilePreviewSchema>;

export function botIdentityValue(botId: string): string {
  return `${BOT_IDENTITY_PREFIX}${botId}`;
}

export function botRefKey(serverId: string, botId: string): string {
  return `${serverId}:${botId}`;
}

export function summarizeBotRecord(
  record: BotRecord,
  effectiveWorkspaceDir: string,
): BotClientSummary {
  const unreadEntries = Object.values(record.unreadByAgent);
  return {
    id: record.id,
    name: record.name,
    primary: record.primary,
    portrait: record.portrait,
    color: record.color,
    workspaceDir: record.workspaceDir,
    effectiveWorkspaceDir,
    workspaceId: record.workspaceId,
    ruleFiles: [...record.ruleFiles],
    injectRuleFiles: record.injectRuleFiles,
    claudeAgent: record.claudeAgent,
    instructions: record.instructions,
    projectMatch: [...record.projectMatch],
    agentConfig: record.agentConfig ? { ...record.agentConfig } : null,
    mainAgentId: record.mainAgentId,
    sideTopicAgentIds: [...record.sideTopicAgentIds],
    historyAgentIds: [...record.historyAgentIds],
    unreadByAgent: { ...record.unreadByAgent },
    unreadCount: unreadEntries.length,
    hasFailedUnread: unreadEntries.some((entry) => entry.failed),
    order: record.order,
    createdAtMs: record.createdAtMs,
    updatedAtMs: record.updatedAtMs,
    archivedAtMs: record.archivedAtMs,
    ...(record.importedFrom ? { importedFromSource: record.importedFrom.source } : {}),
  };
}

function relativeLuminanceHex(hex: string): number {
  const m = /^#([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return 0.5;
  const raw = m[1]!;
  const channels = [
    parseInt(raw.slice(0, 2), 16),
    parseInt(raw.slice(2, 4), 16),
    parseInt(raw.slice(4, 6), 16),
  ].map((c) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * channels[0]! + 0.7152 * channels[1]! + 0.0722 * channels[2]!;
}

function sanitizeHexColor(color: string): string {
  return /^#[0-9A-Fa-f]{6}$/.test(color.trim()) ? color.trim() : DEFAULT_BOT_COLOR;
}

interface SvgPortraitSpec {
  readonly body: (fill: string) => string;
  readonly eyes: (eyeFill: string) => string;
}

const PORTRAIT_SVGS: Record<BotPortraitShape, SvgPortraitSpec> = {
  bean: {
    body: (fill) =>
      `<g transform="rotate(-9 24 24)"><rect x="4.5" y="6" width="39" height="36" rx="18" fill="${fill}"/></g>`,
    eyes: (eye) =>
      `<rect x="14" y="16.5" width="4.2" height="10.8" rx="2.1" fill="${eye}"/><rect x="22.5" y="16.5" width="4.2" height="10.8" rx="2.1" fill="${eye}"/>`,
  },
  square: {
    body: (fill) =>
      `<g transform="rotate(6 24 24)"><rect x="6" y="6" width="36" height="36" rx="11" fill="${fill}"/></g>`,
    eyes: (eye) =>
      `<rect x="17.5" y="18.5" width="6.2" height="10" rx="3.1" fill="${eye}"/><rect x="28" y="18.5" width="6.2" height="10" rx="3.1" fill="${eye}"/>`,
  },
  cushion: {
    body: (fill) =>
      `<rect x="5" y="5.5" width="38" height="37" rx="12.5" fill="${fill}"/>`,
    eyes: (eye) =>
      `<rect x="14" y="15.5" width="4.6" height="10.6" rx="2.3" fill="${eye}"/><rect x="23" y="15.5" width="4.6" height="10.6" rx="2.3" fill="${eye}"/>`,
  },
  bun: {
    body: (fill) =>
      `<path d="M24 8 C35.5 8 44.5 16.5 44.5 27.5 C44.5 35.5 39 40.5 31 40.5 L17 40.5 C9 40.5 3.5 35.5 3.5 27.5 C3.5 16.5 12.5 8 24 8 Z" fill="${fill}"/>`,
    eyes: (eye) =>
      `<rect x="16.5" y="18.8" width="9.6" height="4.4" rx="2.2" fill="${eye}"/><rect x="30.2" y="18.8" width="9.6" height="4.4" rx="2.2" fill="${eye}"/>`,
  },
  diamond: {
    body: (fill) =>
      `<g transform="rotate(43 24 24)"><rect x="9" y="9" width="30" height="30" rx="8.8" fill="${fill}"/></g>`,
    eyes: (eye) =>
      `<rect x="17.5" y="22.5" width="4.4" height="7.4" rx="2.2" fill="${eye}"/><rect x="26.1" y="22.5" width="4.4" height="7.4" rx="2.2" fill="${eye}"/>`,
  },
  arch: {
    body: (fill) =>
      `<path d="M8 20.5 C8 11.4 15.2 4.5 24 4.5 C32.8 4.5 40 11.4 40 20.5 L40 34 C40 38.4 36.4 42 32 42 L16 42 C11.6 42 8 38.4 8 34 Z" fill="${fill}"/>`,
    eyes: (eye) =>
      `<rect x="18.8" y="22.5" width="3.8" height="9.2" rx="1.9" fill="${eye}"/><rect x="26.8" y="22.5" width="3.8" height="9.2" rx="1.9" fill="${eye}"/>`,
  },
  riverStone: {
    body: (fill) =>
      `<g transform="rotate(-10 24 24)"><rect x="5" y="7" width="38" height="34.5" rx="17" fill="${fill}"/></g>`,
    eyes: (eye) =>
      `<rect x="14" y="15" width="3.6" height="12" rx="1.8" fill="${eye}"/><rect x="22" y="15" width="6.2" height="12" rx="3.1" fill="${eye}"/>`,
  },
  pudding: {
    body: (fill) =>
      `<path d="M12.5 8 L35.5 8 C40.5 8 44 12.2 44 17.5 L44 25.5 C44 35.2 36.5 41.5 24 41.5 C11.5 41.5 4 35.2 4 25.5 L4 17.5 C4 12.2 7.5 8 12.5 8 Z" fill="${fill}"/>`,
    eyes: (eye) =>
      `<rect x="10.5" y="22" width="9" height="5.8" rx="2.9" fill="${eye}"/><rect x="23.8" y="22" width="10.8" height="5.8" rx="2.9" fill="${eye}"/>`,
  },
};

/** Static inline SVG portrait compatible with Paseo's cross-platform `<Icon icon={{ svg }} />` renderer. */
export function buildBotPortraitSvg(portrait: BotPortraitShape, rawColor: string): string {
  const fill = sanitizeHexColor(rawColor);
  const eyeFill = relativeLuminanceHex(fill) > 0.18 ? "#15231D" : "#FFFAF3";
  const spec = PORTRAIT_SVGS[portrait] ?? PORTRAIT_SVGS[DEFAULT_BOT_PORTRAIT];
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48" width="48" height="48">${spec.body(fill)}${spec.eyes(eyeFill)}</svg>`;
}
