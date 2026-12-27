// Shared by every plugin: edit common/shared/bot-identity.ts, then run `node scripts/sync-common.mjs`.
// The public contract is docs/bot-identity.md.

import { hasGuardLabel } from "./label-guards";

export const PARENT_AGENT_ID_LABEL_KEY = "paseo.parent-agent-id";

type Markers = Readonly<Record<string, unknown>> | null | undefined;

export interface BotSession {
  readonly metadata?: Markers;
  readonly labels?: Markers;
  readonly parentAgentId?: string | null;
}

export type BotSource = "personal-assistants" | "custom" | "paseo-bots";

const BOT_ROLES = ["resident", "helper", "routine", "delegated"] as const;
export type BotRole = (typeof BOT_ROLES)[number];

export interface BotIdentity {
  readonly source: BotSource;
  readonly role: BotRole;
  readonly botId: string | null;
  readonly isPrimary: boolean;
}

export interface ReportToTarget {
  readonly chatId: string;
  readonly markedAt: string;
  readonly markedAtMs: number;
}

export interface ReportWorkspace {
  readonly projectRootPath?: string | null;
  readonly workspaceDirectory?: string | null;
  readonly metadata?: Markers;
}

const STRICT_ISO_DATETIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?Z$/;
const MAX_GROUP_KEY_LEN = 64;

function text(markers: Markers, key: string): string | null {
  const value = markers?.[key];
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function marked(markers: Markers, key: string): boolean {
  return markers?.[key] === true || text(markers, key) !== null;
}

// Personal Assistants working flags historically excluded any truthy or non-empty value.
function paWorkingFlagPresent(markers: Markers, key: string): boolean {
  const value = markers?.[key];
  return value !== undefined && value !== null && value !== false && value !== "";
}

function identity(source: BotSource, role: BotRole, botId: string | null, isPrimary = false): BotIdentity {
  return { source, role, botId, isPrimary };
}

// https://github.com/zwmmm/personal-assistants
function readPersonalAssistants({ metadata }: BotSession): BotIdentity | null {
  const source = "personal-assistants";
  const extractorFor = "personal-assistants.memory-extractor";
  if (paWorkingFlagPresent(metadata, extractorFor)) return identity(source, "helper", text(metadata, extractorFor));
  if (paWorkingFlagPresent(metadata, "personal-assistants.event-run")) return identity(source, "routine", null);
  if (
    paWorkingFlagPresent(metadata, "personal-assistants.delegated-bot-id") ||
    paWorkingFlagPresent(metadata, "personal-assistants.delegation-task-id")
  ) {
    return identity(source, "delegated", text(metadata, "personal-assistants.delegated-bot-id"));
  }
  if (paWorkingFlagPresent(metadata, "personal-assistants.unverified-hub-launch")) return null;
  const botId = text(metadata, "personal-assistants.bot-id");
  return botId ? identity(source, "resident", botId, botId === "primary") : null;
}

// https://github.com/oliexe/paseo-bots
function readPaseoBots({ labels }: BotSession): BotIdentity | null {
  const source = "paseo-bots";
  const botId = text(labels, "paseo-bots.bot");
  const isMarked = (value: unknown) => value === true || (typeof value === "string" && value.trim().length > 0);
  if (hasGuardLabel(labels, "paseo-bots.helper", isMarked)) return identity(source, "helper", botId);
  if (hasGuardLabel(labels, "paseo-bots.routine", isMarked)) return identity(source, "routine", botId);
  if (hasGuardLabel(labels, "paseo-bots.asked-by", isMarked)) return identity(source, "delegated", botId);
  return botId ? identity(source, "resident", botId) : null;
}

const CUSTOM_PREFIX = "bot-identity.";

function readCustomCarrier({ metadata, labels }: BotSession): Markers {
  // One carrier describes the whole identity, so a stale label cannot complete newer metadata.
  return [metadata, labels].find(
    (carrier) => carrier && Object.keys(carrier).some((key) => key.startsWith(CUSTOM_PREFIX)),
  );
}

function readCustomRole(markers: Markers): BotRole | null {
  if (!markers) return null;
  const rawRole = markers[`${CUSTOM_PREFIX}role`];
  if (rawRole === undefined) return "resident";
  return BOT_ROLES.find((known) => known === rawRole) ?? null;
}

function isCustomPrimaryFlag(markers: Markers): boolean {
  const primary = markers?.[`${CUSTOM_PREFIX}primary`];
  return primary === true || primary === "true";
}

function readCustom(session: BotSession): BotIdentity | null {
  const markers = readCustomCarrier(session);
  const botId = text(markers, `${CUSTOM_PREFIX}id`);
  if (!markers || !botId) return null;
  const role = readCustomRole(markers);
  if (!role) return null;
  return identity("custom", role, botId, role === "resident" && isCustomPrimaryFlag(markers));
}

function isCustomPrimaryNomination(session: BotSession): boolean {
  const markers = readCustomCarrier(session);
  if (!markers || !isCustomPrimaryFlag(markers)) return false;
  if (readCustomRole(markers) !== "resident") return false;
  const idKey = `${CUSTOM_PREFIX}id`;
  return markers[idKey] === undefined || text(markers, idKey) !== null;
}

export function identifyBot(session: BotSession): BotIdentity | null {
  const found = [readPersonalAssistants(session), readPaseoBots(session), readCustom(session)]
    .filter((bot) => bot !== null);
  let bot = found.find(({ role }) => role !== "resident") ?? found[0] ?? null;
  const hasParent =
    hasGuardLabel(session.labels, PARENT_AGENT_ID_LABEL_KEY) ||
    Boolean(session.parentAgentId?.trim());
  if (bot?.role === "resident" && hasParent) return null;
  if (bot?.source === "paseo-bots" && bot.role === "resident" && isCustomPrimaryNomination(session)) {
    bot = { ...bot, isPrimary: true };
  }
  return bot;
}

/** The bot whose own conversation this is. Work done for a bot, or inside its folder, has none. */
export function residentBot(session: BotSession): BotIdentity | null {
  const bot = identifyBot(session);
  return bot?.role === "resident" ? bot : null;
}

export function isHiddenHelperAgent(
  agent: BotSession & { readonly background?: boolean; readonly internal?: boolean },
): boolean {
  const role = identifyBot(agent)?.role;
  return agent.internal === true || role === "helper" || (agent.background === true && role !== "resident");
}

/** Whether a bot session can still receive turns (excludes archived and non-resumable closed chats). */
export function isLiveBotChat(agent: {
  readonly archivedAt?: string | null;
  readonly status?: string | null;
  readonly persistence?: { readonly sessionId?: string | null } | null;
}): boolean {
  if (agent.archivedAt) return false;
  if (agent.status !== "closed") return true;
  const sessionId = agent.persistence?.sessionId;
  return typeof sessionId === "string" && sessionId.trim().length > 0;
}

function hashKey64(value: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 0x01000193);
    h2 = Math.imul(h2 ^ (code + i), 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0).toString(16).padStart(8, "0")}`;
}

export function botGroupKey(bot: BotIdentity): string {
  const id = bot.botId ?? "";
  // Saved inbox history already uses `bot:<id>` for Personal Assistants; other sources use a
  // disjoint prefix so PA ids like `custom:lead` can never collide with custom ids.
  const raw = bot.source === "personal-assistants" ? `bot:${id}` : `bot/${bot.source}:${id}`;
  if (raw.length <= MAX_GROUP_KEY_LEN) return raw;
  return `bot~${bot.source}:${hashKey64(raw)}`;
}

export function botDisplayName(
  bot: BotIdentity,
  titles: { readonly agentTitle?: string | null; readonly workspaceTitle?: string | null },
): string {
  const chatName = titles.agentTitle?.trim();
  // A paseo-bots chat is titled by topic; its workspace carries the bot's name.
  const name = bot.source === "paseo-bots" ? titles.workspaceTitle?.trim() || chatName : chatName;
  return name || (bot.isPrimary ? "Primary Bot" : "Bot");
}

/** A Personal Assistants primary wins; otherwise exactly one chat must declare itself primary. */
export function pickPrimary<T extends { readonly bot: Pick<BotIdentity, "source" | "isPrimary"> }>(
  chats: readonly T[],
): T | null {
  const primaries = chats.filter(({ bot }) => bot.isPrimary);
  const existing = primaries.find(({ bot }) => bot.source === "personal-assistants");
  return existing ?? (primaries.length === 1 ? primaries[0]! : null);
}

function isStrictIsoDatetime(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const match = STRICT_ISO_DATETIME.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    return false;
  }
  const date = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day &&
    date.getUTCHours() === hour &&
    date.getUTCMinutes() === minute &&
    date.getUTCSeconds() === second
  );
}

export function parseReportTo(metadata: Markers): ReportToTarget | null {
  const marker = metadata?.["paseo-bots.report-to"];
  if (!marker || typeof marker !== "object" || Array.isArray(marker)) return null;
  const { chatId, markedAt } = marker as Record<string, unknown>;
  if (typeof chatId !== "string" || chatId.length === 0 || chatId.length > 200 || !chatId.trim()) {
    return null;
  }
  if (!isStrictIsoDatetime(markedAt)) return null;
  const markedAtMs = Date.parse(markedAt);
  return Number.isFinite(markedAtMs) ? { chatId, markedAt, markedAtMs } : null;
}

function normalizePath(value: string | null | undefined): string {
  return (value ?? "").replace(/[\\/]+$/, "");
}

/** A worktree has its own directory under the project; a main checkout is the project root itself. */
export function isWorktreeWorkspace(workspace: ReportWorkspace | null | undefined): boolean {
  const dir = normalizePath(workspace?.workspaceDirectory);
  const root = normalizePath(workspace?.projectRootPath);
  return Boolean(dir && root && dir !== root);
}

export function reportsDisabled({ labels }: BotSession): boolean {
  return hasGuardLabel(labels, "paseo-bots.report-on-finish", value => value === "false");
}

/** The bot chat a paseo-bots project agent reports to. Callers must check it is a live active paseo-bots chat. */
export function reportTargetChatId(
  session: BotSession & { readonly id: string; readonly createdAt?: string | null },
  workspace?: ReportWorkspace | null,
): string | null {
  if (reportsDisabled(session)) return null;
  const own = parseReportTo(session.metadata);
  if (own && own.chatId !== session.id) return own.chatId;
  if (!workspace || !isWorktreeWorkspace(workspace)) return null;
  const fromWorkspace = parseReportTo(workspace.metadata);
  if (!fromWorkspace || fromWorkspace.chatId === session.id) return null;
  const createdAtMs = typeof session.createdAt === "string" ? Date.parse(session.createdAt) : Number.NaN;
  return Number.isFinite(createdAtMs) && createdAtMs > fromWorkspace.markedAtMs
    ? fromWorkspace.chatId
    : null;
}
