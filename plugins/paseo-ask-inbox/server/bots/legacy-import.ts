import { access, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import {
  ASK_INBOX_BOT_ID_META_KEY,
  ASK_INBOX_BOT_THREAD_META_KEY,
  BOT_PORTRAIT_SHAPES,
  DEFAULT_BOT_COLOR,
  DEFAULT_BOT_PORTRAIT,
  MAX_BOT_HISTORY_IDS,
  MAX_BOT_SIDE_TOPIC_IDS,
  botIdentityValue,
  type BotAgentConfig,
  type BotPortraitShape,
  type BotRecord,
  type BotUnreadEntry,
  type LegacyImportPreviewItem,
} from "../../shared/bots";

const LEGACY_ASSISTANTS_RELATIVE = ["plugin-data", "personal-assistants", "assistants.json"] as const;
const LEGACY_BOTS_DIR_RELATIVE = ["plugin-data", "personal-assistants", "bots"] as const;
const AUTO_RULE_FILENAMES = ["AGENTS.md", "CLAUDE.md", "GEMINI.md"] as const;
const TRACKED_IMPORT_METADATA_KEYS = [
  "bot-identity.id",
  "bot-identity.role",
  "bot-identity.primary",
  ASK_INBOX_BOT_ID_META_KEY,
  ASK_INBOX_BOT_THREAD_META_KEY,
] as const;

const legacyUnreadSchema = z
  .object({
    id: z.string().trim().min(1).max(160).optional(),
    failed: z.boolean().optional(),
    agentId: z.string().trim().min(1).max(128).optional(),
  })
  .passthrough();

const legacyAssistantEntrySchema = z
  .object({
    id: z.string().trim().min(1).max(128),
    name: z.string().trim().min(1).max(80),
    primary: z.boolean().optional(),
    role: z.string().max(16_000).optional(),
    portrait: z.string().optional(),
    color: z.string().optional(),
    agentId: z.string().trim().min(1).max(128).nullable().optional(),
    history: z.array(z.string().trim().min(1).max(128)).optional(),
    mcpChatWorkspaceId: z.string().trim().min(1).max(128).nullable().optional(),
    mcpSecondaryChats: z.array(z.string().trim().min(1).max(128)).optional(),
    agentConfig: z.unknown().optional(),
    archivedAt: z.string().nullable().optional(),
    archived: z.boolean().optional(),
    unread: legacyUnreadSchema.nullable().optional(),
  })
  .passthrough();

export type LegacyAssistantEntry = z.output<typeof legacyAssistantEntrySchema>;

export interface LegacyImportAgentHandle {
  refresh(): Promise<{
    agent?: {
      id: string;
      workspaceId?: string | null;
      cwd?: string | null;
      archivedAt?: string | null;
      metadata?: Readonly<Record<string, unknown>> | null;
    } | null;
  } | null>;
  setMetadata(patch: Record<string, unknown>): Promise<unknown>;
}

export interface LegacyImportPaseoLike {
  agents: {
    ref(agentId: string): LegacyImportAgentHandle;
  };
}

export interface PendingImportMetadataStamp {
  readonly botId: string;
  readonly agentId: string;
  readonly patch: Record<string, unknown>;
}

export function resolvePaseoHomeDir(override?: string): string {
  return override?.trim() || process.env.PASEO_HOME?.trim() || join(homedir(), ".paseo");
}

function normalizePortrait(raw: string | undefined): BotPortraitShape {
  if (raw && (BOT_PORTRAIT_SHAPES as readonly string[]).includes(raw)) {
    return raw as BotPortraitShape;
  }
  return DEFAULT_BOT_PORTRAIT;
}

function normalizeColor(raw: string | undefined): string {
  return raw && /^#[0-9A-Fa-f]{6}$/.test(raw.trim()) ? raw.trim() : DEFAULT_BOT_COLOR;
}

function normalizeAgentConfig(raw: unknown): BotAgentConfig | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const provider = typeof obj.provider === "string" && obj.provider.trim() ? obj.provider.trim() : undefined;
  const profileId = typeof obj.profileId === "string" && obj.profileId.trim() ? obj.profileId.trim() : undefined;
  if (!provider && !profileId) return null;
  const model = typeof obj.model === "string" && obj.model.trim() ? obj.model.trim() : undefined;
  const modeId = typeof obj.modeId === "string" && obj.modeId.trim() ? obj.modeId.trim() : undefined;
  const thinkingOptionId =
    typeof obj.thinkingOptionId === "string" && obj.thinkingOptionId.trim()
      ? obj.thinkingOptionId.trim()
      : undefined;
  let options: Record<string, string | boolean> | undefined;
  if (obj.options && typeof obj.options === "object" && !Array.isArray(obj.options)) {
    const cleaned: Record<string, string | boolean> = {};
    for (const [k, v] of Object.entries(obj.options as Record<string, unknown>)) {
      if (typeof v === "string" || typeof v === "boolean") cleaned[k] = v;
    }
    if (Object.keys(cleaned).length > 0) options = cleaned;
  }
  return {
    ...(provider ? { provider } : {}),
    ...(profileId ? { profileId } : {}),
    ...(model ? { model } : {}),
    ...(modeId ? { modeId } : {}),
    ...(thinkingOptionId ? { thinkingOptionId } : {}),
    ...(options ? { options } : {}),
  };
}

function sanitizeBotIdFromSource(sourceId: string, existingIds: ReadonlySet<string>): string {
  const cleaned = sourceId.replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 64) || "imported-bot";
  if (!existingIds.has(cleaned)) return cleaned;
  for (let i = 2; i < 100; i += 1) {
    const candidate = `${cleaned.slice(0, 58)}-${i}`;
    if (!existingIds.has(candidate)) return candidate;
  }
  return `bot-${Date.now().toString(36)}`;
}

async function discoverWorkspaceRuleFiles(workspaceDir: string): Promise<string[]> {
  if (!workspaceDir) return [];
  const found: string[] = [];
  for (const name of AUTO_RULE_FILENAMES) {
    const full = join(workspaceDir, name);
    try {
      await access(full);
      found.push(full);
    } catch {
      // Optional rule file not present.
    }
  }
  return found;
}

function snapshotTrackedMetadata(
  rawMetadata: Readonly<Record<string, unknown>> | null | undefined,
): Record<string, string | number | boolean | null> {
  const snap: Record<string, string | number | boolean | null> = {};
  for (const key of TRACKED_IMPORT_METADATA_KEYS) {
    const val = rawMetadata?.[key];
    if (
      typeof val === "string" ||
      typeof val === "number" ||
      typeof val === "boolean" ||
      val === null
    ) {
      snap[key] = val;
    } else {
      snap[key] = null;
    }
  }
  return snap;
}

function isAgentNotFoundError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error ?? "");
  return /not[\s_-]?found|no such agent|unknown agent|does not exist/i.test(msg);
}

export async function readLegacyAssistants(paseoHome?: string): Promise<LegacyAssistantEntry[]> {
  const filePath = join(resolvePaseoHomeDir(paseoHome), ...LEGACY_ASSISTANTS_RELATIVE);
  try {
    const raw = JSON.parse(await readFile(filePath, "utf8")) as unknown;
    if (!Array.isArray(raw)) return [];
    const entries: LegacyAssistantEntry[] = [];
    for (const item of raw) {
      const parsed = legacyAssistantEntrySchema.safeParse(item);
      if (parsed.success) entries.push(parsed.data);
    }
    return entries;
  } catch {
    return [];
  }
}

export function findMatchingImportedBot(
  entry: LegacyAssistantEntry,
  existingBots: readonly BotRecord[],
): BotRecord | undefined {
  return existingBots.find(
    (bot) =>
      bot.importedFrom?.sourceId === entry.id ||
      bot.id === entry.id ||
      (Boolean(entry.agentId) && bot.mainAgentId === entry.agentId),
  );
}

export async function detectLegacyAssistants(
  existingBots: readonly BotRecord[],
  paseoHome?: string,
): Promise<{
  readonly available: boolean;
  readonly totalCount: number;
  readonly pendingCount: number;
  readonly importedCount: number;
  readonly items: LegacyImportPreviewItem[];
}> {
  const entries = await readLegacyAssistants(paseoHome);
  const items: LegacyImportPreviewItem[] = entries.map((entry) => {
    const alreadyImported = Boolean(findMatchingImportedBot(entry, existingBots));
    return {
      sourceId: entry.id,
      name: entry.name.trim(),
      primary: entry.primary === true && !entry.archivedAt && entry.archived !== true,
      portrait: normalizePortrait(entry.portrait),
      color: normalizeColor(entry.color),
      agentId: entry.agentId ?? null,
      historyCount: entry.history?.length ?? 0,
      secondaryChatCount: entry.mcpSecondaryChats?.length ?? 0,
      alreadyImported,
    };
  });
  const importedCount = items.filter((item) => item.alreadyImported).length;
  return {
    available: items.length > 0,
    totalCount: items.length,
    pendingCount: items.length - importedCount,
    importedCount,
    items,
  };
}

/**
 * Phase 1 (read-only): builds Bot records and snapshots exact prior metadata BEFORE any agent
 * mutation happens, so the caller can persist recovery snapshots to disk before stamping metadata.
 */
export async function prepareImportedBotRecords(params: {
  readonly existingBots: readonly BotRecord[];
  readonly paseo: LegacyImportPaseoLike;
  readonly paseoHome?: string;
  readonly nowMs?: number;
}): Promise<{
  readonly created: BotRecord[];
  readonly pendingStamps: PendingImportMetadataStamp[];
  readonly skippedCount: number;
}> {
  const paseoHome = resolvePaseoHomeDir(params.paseoHome);
  const entries = await readLegacyAssistants(paseoHome);
  const nowMs = params.nowMs ?? Date.now();
  const usedIds = new Set(params.existingBots.map((bot) => bot.id));
  const hasExistingActivePrimary = params.existingBots.some(
    (bot) => bot.archivedAtMs === null && bot.primary,
  );
  let nextOrder =
    params.existingBots.reduce((max, bot) => Math.max(max, bot.order), -1) + 1;

  const created: BotRecord[] = [];
  const pendingStamps: PendingImportMetadataStamp[] = [];
  let skippedCount = 0;

  for (const entry of entries) {
    if (findMatchingImportedBot(entry, [...params.existingBots, ...created])) {
      skippedCount += 1;
      continue;
    }

    const botId = sanitizeBotIdFromSource(entry.id, usedIds);
    usedIds.add(botId);

    const parsedArchivedMs =
      entry.archivedAt && Number.isFinite(Date.parse(entry.archivedAt))
        ? Date.parse(entry.archivedAt)
        : entry.archived === true
          ? nowMs
          : null;
    const isArchived = parsedArchivedMs !== null;

    const fallbackWorkspaceDir = join(paseoHome, ...LEGACY_BOTS_DIR_RELATIVE, entry.id, "workspace");
    let workspaceDir = fallbackWorkspaceDir;
    let workspaceId: string | null = entry.mcpChatWorkspaceId ?? null;
    const previousMetadataByAgent: Record<string, Record<string, string | number | boolean | null>> = {};

    const primary =
      !isArchived &&
      entry.primary === true &&
      !hasExistingActivePrimary &&
      !created.some((b) => b.archivedAtMs === null && b.primary);

    let mainAgentId: string | null = entry.agentId ?? null;
    const rawSideTopicIds: string[] = [];
    const historySet = new Set<string>();

    if (mainAgentId) {
      const liveMain = await params.paseo.agents
        .ref(mainAgentId)
        .refresh()
        .catch(() => null);
      const agent = liveMain?.agent;
      if (agent?.id === mainAgentId) {
        if (agent.cwd?.trim()) workspaceDir = agent.cwd.trim();
        if (agent.workspaceId?.trim()) workspaceId = agent.workspaceId.trim();
        if (agent.archivedAt) {
          historySet.add(mainAgentId);
          mainAgentId = null;
        } else if (!isArchived) {
          previousMetadataByAgent[mainAgentId] = snapshotTrackedMetadata(agent.metadata);
          pendingStamps.push({
            botId,
            agentId: mainAgentId,
            patch: {
              "bot-identity.id": botIdentityValue(botId),
              "bot-identity.role": "resident",
              "bot-identity.primary": primary ? true : null,
              [ASK_INBOX_BOT_ID_META_KEY]: botId,
              [ASK_INBOX_BOT_THREAD_META_KEY]: "main",
            },
          });
        }
      }
    }

    for (const secondaryId of entry.mcpSecondaryChats ?? []) {
      if (!secondaryId || secondaryId === mainAgentId) continue;
      const liveSecondary = await params.paseo.agents
        .ref(secondaryId)
        .refresh()
        .catch(() => null);
      const secAgent = liveSecondary?.agent;
      if (secAgent?.id === secondaryId && !secAgent.archivedAt) {
        if (rawSideTopicIds.length < MAX_BOT_SIDE_TOPIC_IDS) {
          rawSideTopicIds.push(secondaryId);
          if (!isArchived) {
            previousMetadataByAgent[secondaryId] = snapshotTrackedMetadata(secAgent.metadata);
            pendingStamps.push({
              botId,
              agentId: secondaryId,
              patch: {
                "bot-identity.id": botIdentityValue(botId),
                "bot-identity.role": "resident",
                [ASK_INBOX_BOT_ID_META_KEY]: botId,
                [ASK_INBOX_BOT_THREAD_META_KEY]: "topic",
              },
            });
          }
        } else {
          historySet.add(secondaryId);
        }
      } else {
        historySet.add(secondaryId);
      }
    }

    for (const histId of entry.history ?? []) {
      if (histId && histId !== mainAgentId && !rawSideTopicIds.includes(histId)) {
        historySet.add(histId);
      }
    }

    const unreadByAgent: Record<string, BotUnreadEntry> = {};
    if (!isArchived && entry.unread) {
      const unreadAgentId = entry.unread.agentId?.trim() || mainAgentId;
      if (
        unreadAgentId &&
        (unreadAgentId === mainAgentId || rawSideTopicIds.includes(unreadAgentId))
      ) {
        unreadByAgent[unreadAgentId] = {
          agentId: unreadAgentId,
          ...(entry.unread.id ? { turnId: entry.unread.id } : {}),
          failed: entry.unread.failed === true,
          updatedAtMs: nowMs,
        };
      }
    }

    const ruleFiles = await discoverWorkspaceRuleFiles(workspaceDir);
    const record: BotRecord = {
      id: botId,
      name: entry.name.trim().slice(0, 64),
      primary,
      portrait: normalizePortrait(entry.portrait),
      color: normalizeColor(entry.color),
      workspaceDir,
      workspaceId,
      ruleFiles,
      injectRuleFiles: false,
      claudeAgent: null,
      instructions: (entry.role ?? "").trim().slice(0, 16_000),
      projectMatch: [],
      agentConfig: normalizeAgentConfig(entry.agentConfig),
      mainAgentId,
      sideTopicAgentIds: rawSideTopicIds,
      historyAgentIds: Array.from(historySet).slice(0, MAX_BOT_HISTORY_IDS),
      unreadByAgent,
      viewedAtByAgent: {},
      pendingRotation: null,
      order: nextOrder,
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
      archivedAtMs: parsedArchivedMs,
      importedFrom: {
        source: "personal-assistants",
        sourceId: entry.id,
        importedAtMs: nowMs,
        previousMetadataByAgent,
      },
    };
    nextOrder += 1;
    created.push(record);
  }

  return { created, pendingStamps, skippedCount };
}

/** Phase 2: stamps metadata onto adopted agents ONLY after recovery snapshots are persisted on disk. */
export async function applyImportMetadataStamps(
  stamps: readonly PendingImportMetadataStamp[],
  paseo: LegacyImportPaseoLike,
): Promise<string[]> {
  const failures: string[] = [];
  for (const stamp of stamps) {
    try {
      await paseo.agents.ref(stamp.agentId).setMetadata(stamp.patch);
    } catch (error) {
      failures.push(
        `${stamp.agentId}: ${error instanceof Error ? error.message : String(error ?? "setMetadata failed")}`,
      );
    }
  }
  return failures;
}

/**
 * Restores pre-import metadata strictly per bot; bots with failed metadata writes are NOT marked
 * restored so their recovery records remain persisted for retry.
 */
export async function restoreMetadataOnUndoImport(
  importedBots: readonly BotRecord[],
  paseo: LegacyImportPaseoLike,
): Promise<{
  readonly restoredBotIds: Set<string>;
  readonly failedAgentsByBotId: Map<string, Record<string, Record<string, string | number | boolean | null>>>;
  readonly errors: string[];
}> {
  const restoredBotIds = new Set<string>();
  const failedAgentsByBotId = new Map<
    string,
    Record<string, Record<string, string | number | boolean | null>>
  >();
  const errors: string[] = [];

  for (const bot of importedBots) {
    const snapshots = bot.importedFrom?.previousMetadataByAgent ?? {};
    const remaining: Record<string, Record<string, string | number | boolean | null>> = {};
    for (const [agentId, previousPatch] of Object.entries(snapshots)) {
      if (!agentId || Object.keys(previousPatch).length === 0) continue;
      try {
        await paseo.agents.ref(agentId).setMetadata(previousPatch);
      } catch (error) {
        if (isAgentNotFoundError(error)) continue;
        remaining[agentId] = previousPatch;
        errors.push(
          `${bot.name} (${agentId}): ${error instanceof Error ? error.message : String(error ?? "restore failed")}`,
        );
      }
    }
    if (Object.keys(remaining).length === 0) {
      restoredBotIds.add(bot.id);
    } else {
      failedAgentsByBotId.set(bot.id, remaining);
    }
  }

  return { restoredBotIds, failedAgentsByBotId, errors };
}
