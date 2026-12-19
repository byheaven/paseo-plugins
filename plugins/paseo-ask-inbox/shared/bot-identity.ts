// Shared by every plugin: edit common/shared/bot-identity.ts, then run `node scripts/sync-common.mjs`.
// The public contract is docs/bot-identity.md.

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

function text(markers: Markers, key: string): string | null {
  const value = markers?.[key];
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function marked(markers: Markers, key: string): boolean {
  return markers?.[key] === true || text(markers, key) !== null;
}

function identity(source: BotSource, role: BotRole, botId: string | null, isPrimary = false): BotIdentity {
  return { source, role, botId, isPrimary };
}

// https://github.com/zwmmm/personal-assistants
function readPersonalAssistants({ metadata }: BotSession): BotIdentity | null {
  const source = "personal-assistants";
  const extractorFor = "personal-assistants.memory-extractor";
  if (marked(metadata, extractorFor)) return identity(source, "helper", text(metadata, extractorFor));
  if (marked(metadata, "personal-assistants.event-run")) return identity(source, "routine", null);
  const delegatedTo = text(metadata, "personal-assistants.delegated-bot-id");
  if (delegatedTo || text(metadata, "personal-assistants.delegation-task-id")) {
    return identity(source, "delegated", delegatedTo);
  }
  if (marked(metadata, "personal-assistants.unverified-hub-launch")) return null;
  const botId = text(metadata, "personal-assistants.bot-id");
  return botId ? identity(source, "resident", botId, botId === "primary") : null;
}

// https://github.com/oliexe/paseo-bots
function readPaseoBots({ labels }: BotSession): BotIdentity | null {
  const source = "paseo-bots";
  const botId = text(labels, "paseo-bots.bot");
  if (marked(labels, "paseo-bots.helper")) return identity(source, "helper", botId);
  if (marked(labels, "paseo-bots.routine")) return identity(source, "routine", botId);
  if (marked(labels, "paseo-bots.asked-by")) return identity(source, "delegated", botId);
  return botId ? identity(source, "resident", botId) : null;
}

const CUSTOM_PREFIX = "bot-identity.";

function readCustom({ metadata, labels }: BotSession): BotIdentity | null {
  // One carrier describes the whole identity, so a stale label cannot complete newer metadata.
  const markers = [metadata, labels].find(
    (carrier) => carrier && Object.keys(carrier).some((key) => key.startsWith(CUSTOM_PREFIX)),
  );
  const botId = text(markers, `${CUSTOM_PREFIX}id`);
  if (!markers || !botId) return null;
  const rawRole = markers[`${CUSTOM_PREFIX}role`] ?? "resident";
  const role = BOT_ROLES.find((known) => known === rawRole);
  if (!role) return null;
  const primary = markers[`${CUSTOM_PREFIX}primary`];
  return identity("custom", role, botId, role === "resident" && (primary === true || primary === "true"));
}

export function identifyBot(session: BotSession): BotIdentity | null {
  const found = [readPersonalAssistants(session), readCustom(session), readPaseoBots(session)]
    .filter((bot) => bot !== null);
  const bot = found.find(({ role }) => role !== "resident") ?? found[0] ?? null;
  const hasParent = text(session.labels, PARENT_AGENT_ID_LABEL_KEY) ?? session.parentAgentId?.trim();
  return bot?.role === "resident" && hasParent ? null : bot;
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

export function botGroupKey(bot: BotIdentity): string {
  // Saved inbox history already uses the unqualified key for Personal Assistants.
  return bot.source === "personal-assistants" ? `bot:${bot.botId}` : `bot:${bot.source}:${bot.botId}`;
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
export function pickPrimary<T extends { readonly bot: BotIdentity }>(chats: readonly T[]): T | null {
  const primaries = chats.filter(({ bot }) => bot.isPrimary);
  const existing = primaries.find(({ bot }) => bot.source === "personal-assistants");
  return existing ?? (primaries.length === 1 ? primaries[0]! : null);
}

/** The bot chat a paseo-bots project agent reports to. Callers must check it is a live resident bot. */
export function reportTargetChatId(session: BotSession & { readonly id: string }): string | null {
  const marker = session.metadata?.["paseo-bots.report-to"];
  if (!marker || typeof marker !== "object") return null;
  const { chatId, markedAt } = marker as Record<string, unknown>;
  if (typeof chatId !== "string" || !chatId.trim() || chatId === session.id) return null;
  if (typeof markedAt !== "string" || !Number.isFinite(Date.parse(markedAt))) return null;
  return text(session.labels, "paseo-bots.report-on-finish") === "false" ? null : chatId;
}
