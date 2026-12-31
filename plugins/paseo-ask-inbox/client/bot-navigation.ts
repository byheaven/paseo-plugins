import type { PluginHostNavigationActions, PluginOpenScreenInput } from "@getpaseo/plugin/client";
import type { ResolvedCrossHostBot } from "../shared/bot-ownership";
import { ASK_INBOX_SCREEN_ID } from "../shared/types";
import {
  beginBotNavigation,
  commitBotNavigationTarget,
  getCrossHostBotsSnapshotNow,
  getLastActiveAgentForBot,
  isCurrentBotNavigation,
} from "./bot-store";
import {
  createBotTopicOnHost,
  ensureBotMainOnHost,
  focusAgentOnHost,
  markBotViewedOnHost,
  rotateBotMainOnHost,
} from "./rpc-bridge";
import { openWebDraftTab } from "./web";

/** How one surface opens native agent tabs. Command Center and shortcuts have only `openScreen`. */
export interface BotNavigationSurface {
  /**
   * Resolves false when this surface cannot show the agent. A `fresh` agent may still be syncing:
   * after waiting for one, check `isCurrent` before opening it.
   */
  openAgent?(
    serverId: string,
    agentId: string,
    options: { readonly fresh: boolean; readonly isCurrent: () => boolean },
  ): boolean | Promise<boolean>;
  /** Whether the agent is known to be open and unarchived, so its host need not be asked. */
  isAgentLive?(serverId: string, agentId: string): boolean;
  openScreen(input: PluginOpenScreenInput): void;
  /**
   * Opens a blank draft tab. Resolves false when this app cannot. Left out in compact layouts: they
   * do not run `BotDraftItem`, so the draft would start with the user's engine, not the Bot's.
   */
  openDraft?(serverId: string, workspaceId: string): Promise<boolean>;
  notify?(message: string): void;
}

/** `superseded`: the user has since moved elsewhere, so this request must not steal the view. */
export type BotNavigationOutcome = "opened" | "selected" | "superseded" | "failed";

export function hostNavigationSurface(input: {
  readonly navigation?: Pick<PluginHostNavigationActions, "openAgent">;
  readonly openScreen: BotNavigationSurface["openScreen"];
  readonly compact: boolean;
  readonly notify?: BotNavigationSurface["notify"];
}): BotNavigationSurface {
  const { navigation, openScreen, compact, notify } = input;
  return {
    openScreen,
    notify,
    ...(compact
      ? {}
      : {
          openDraft: (serverId: string, workspaceId: string) =>
            openWebDraftTab({ serverId, workspaceId }),
        }),
    ...(navigation
      ? {
          openAgent(serverId: string, agentId: string) {
            navigation.openAgent({ agentId, serverId });
            return true;
          },
        }
      : {}),
  };
}

function agentKey(serverId: string, agentId: string): string {
  return `${serverId}:${agentId}`;
}

export function errorText(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

async function showAgent(
  seq: number,
  entry: ResolvedCrossHostBot,
  agentId: string,
  surface: BotNavigationSurface,
  fresh: boolean,
): Promise<BotNavigationOutcome> {
  const { serverId, bot } = entry;
  if (!commitBotNavigationTarget(seq, agentKey(serverId, agentId))) return "superseded";
  void markBotViewedOnHost(serverId, bot.id, agentId);

  const isCurrent = () => isCurrentBotNavigation(seq);
  if (await surface.openAgent?.(serverId, agentId, { fresh, isCurrent })) return "opened";
  if (!isCurrent()) return "superseded";
  if (await focusAgentOnHost(serverId, agentId).catch(() => false)) return "opened";
  if (!isCurrent()) return "superseded";
  surface.openScreen({
    screenId: ASK_INBOX_SCREEN_ID,
    params: { jumpAgentId: agentId, jumpServerId: serverId, focusAt: String(Date.now()) },
  });
  return "opened";
}

async function requestThenShow(
  entry: ResolvedCrossHostBot,
  surface: BotNavigationSurface,
  request: () => Promise<{ ok: boolean; agentId?: string; created?: boolean; error?: string }>,
  failure: string,
): Promise<BotNavigationOutcome> {
  const seq = beginBotNavigation(entry.key);
  if (!entry.canMutate) {
    surface.notify?.(`${entry.hostLabel} 未连接，暂时打不开「${entry.bot.name}」`);
    return "selected";
  }
  try {
    const result = await request();
    if (!result.ok || !result.agentId) throw new Error(result.error || failure);
    if (!isCurrentBotNavigation(seq)) return "superseded";
    return await showAgent(seq, entry, result.agentId, surface, result.created !== false);
  } catch (error) {
    surface.notify?.(errorText(error, failure));
    return "failed";
  }
}

export async function openBotAgent(
  entry: ResolvedCrossHostBot,
  agentId: string,
  surface: BotNavigationSurface,
): Promise<BotNavigationOutcome> {
  const seq = beginBotNavigation(entry.key, agentKey(entry.serverId, agentId));
  try {
    return await showAgent(seq, entry, agentId, surface, false);
  } catch (error) {
    surface.notify?.(errorText(error, "打开会话失败"));
    return "failed";
  }
}

export async function openBotMain(
  entry: ResolvedCrossHostBot,
  surface: BotNavigationSurface,
): Promise<BotNavigationOutcome> {
  const { serverId, bot } = entry;
  if (bot.mainAgentId && surface.isAgentLive?.(serverId, bot.mainAgentId)) {
    return openBotAgent(entry, bot.mainAgentId, surface);
  }
  // The main session can be archived outside the plugin. Its host checks it and replaces it.
  return requestThenShow(
    entry,
    surface,
    () => ensureBotMainOnHost(serverId, bot.id),
    `打开「${bot.name}」失败`,
  );
}

/** Selects the Bot at once, then opens the tab last used with it, or its main session. */
export async function activateBot(
  entry: ResolvedCrossHostBot,
  surface: BotNavigationSurface,
): Promise<BotNavigationOutcome> {
  const { key, serverId, bot } = entry;
  const last = getLastActiveAgentForBot(key);
  const topicId = bot.sideTopicAgentIds.find((id) => agentKey(serverId, id) === last);
  if (topicId && entry.canMutate && surface.isAgentLive?.(serverId, topicId) !== false) {
    return openBotAgent(entry, topicId, surface);
  }
  return openBotMain(entry, surface);
}

/**
 * Opens a blank draft in the Bot's workspace. Its first message starts the session, which the host
 * then adopts as a side topic. An app without that route waits for the host to start one instead.
 */
export async function createAndOpenBotTopic(
  entry: ResolvedCrossHostBot,
  surface: BotNavigationSurface,
): Promise<BotNavigationOutcome> {
  const { serverId, bot } = entry;
  if (entry.canMutate && bot.workspaceId && surface.openDraft) {
    const seq = beginBotNavigation(entry.key);
    if (await surface.openDraft(serverId, bot.workspaceId)) return "opened";
    if (!isCurrentBotNavigation(seq)) return "superseded";
  }
  return requestThenShow(
    entry,
    surface,
    () => createBotTopicOnHost(serverId, bot.id),
    "新建话题失败",
  );
}

export function rotateAndOpenBotMain(
  entry: ResolvedCrossHostBot,
  surface: BotNavigationSurface,
): Promise<BotNavigationOutcome> {
  return requestThenShow(
    entry,
    surface,
    () => rotateBotMainOnHost(entry.serverId, entry.bot.id),
    "换新会话失败",
  );
}

export async function cycleNextBot(
  surface: BotNavigationSurface,
): Promise<BotNavigationOutcome | null> {
  const { bots, selectedBotKey } = getCrossHostBotsSnapshotNow();
  const current = bots.findIndex((entry) => entry.key === selectedBotKey);
  const next = bots[(current + 1) % bots.length];
  return next ? activateBot(next, surface) : null;
}

/** `slot` counts from 1, in the order the tiles are drawn. */
export async function selectBotSlot(
  slot: number,
  surface: BotNavigationSurface,
): Promise<BotNavigationOutcome | null> {
  const entry = getCrossHostBotsSnapshotNow().bots[slot - 1];
  return entry ? activateBot(entry, surface) : null;
}
