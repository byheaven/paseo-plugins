import type { PluginComposerPillItemProps } from "@getpaseo/plugin/client";
import { focusManager } from "@tanstack/react-query";
import { useEffect, useSyncExternalStore } from "react";
import type { ResolvedCrossHostBot } from "../shared/bot-ownership";
import { useCrossHostBots } from "./bot-data";
import { botThreadKind } from "./bot-hooks";
import { autoFollowBotKey } from "./bot-store";
import { markBotViewedOnHost } from "./rpc-bridge";
import { useIsInboxSidebarViewActive } from "./sidebar-view-state";

function subscribeAppFocus(onChange: () => void): () => void {
  return focusManager.subscribe(onChange);
}

function isAppFocused(): boolean {
  return focusManager.isFocused();
}

/** Draws nothing. A pill item is mounted exactly while its chat is on screen. */
export function BotChatTracker({ host, agentId }: PluginComposerPillItemProps) {
  const { bots } = useCrossHostBots();
  const entry = bots.find(
    (candidate) => candidate.serverId === host.id && botThreadKind(candidate.bot, agentId) !== null,
  );
  return entry ? <TrackedBotChat entry={entry} agentId={agentId} /> : null;
}

function TrackedBotChat({
  entry,
  agentId,
}: {
  readonly entry: ResolvedCrossHostBot;
  readonly agentId: string;
}) {
  const { bot, key, serverId } = entry;
  const inboxSidebarActive = useIsInboxSidebarViewActive();
  const appFocused = useSyncExternalStore(subscribeAppFocus, isAppFocused, isAppFocused);
  const unreadAt = bot.unreadByAgent[agentId]?.updatedAtMs;

  useEffect(() => {
    if (appFocused && unreadAt !== undefined) void markBotViewedOnHost(serverId, bot.id, agentId);
  }, [appFocused, unreadAt, serverId, bot.id, agentId]);
  // The inbox sidebar follows the active tab itself. The default sidebar cannot see it.
  useEffect(() => {
    if (!inboxSidebarActive) autoFollowBotKey(key, `${serverId}:${agentId}`);
  }, [inboxSidebarActive, key, serverId, agentId]);

  return null;
}
