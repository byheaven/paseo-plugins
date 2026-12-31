import { useAgent, type PluginComposerPillItemProps } from "@getpaseo/plugin/client";
import { ComposerPill } from "@getpaseo/plugin/client/ui";
import { focusManager } from "@tanstack/react-query";
import { useCallback, useEffect, useSyncExternalStore } from "react";
import type { ResolvedCrossHostBot } from "../shared/bot-ownership";
import { BotComposerPopover, topicTitle } from "./bot-control-popover";
import { useCrossHostBots } from "./bot-data";
import { botThreadKind, type BotThreadKind } from "./bot-hooks";
import { useBotPortraitIcon } from "./bot-portrait";
import { autoFollowBotKey } from "./bot-store";
import { markBotViewedOnHost } from "./rpc-bridge";
import { useIsInboxSidebarViewActive } from "./sidebar-view-state";

function subscribeAppFocus(onChange: () => void): () => void {
  return focusManager.subscribe(onChange);
}

function isAppFocused(): boolean {
  return focusManager.isFocused();
}

export function BotComposerPill(props: PluginComposerPillItemProps) {
  const { bots } = useCrossHostBots();
  for (const entry of bots) {
    if (entry.serverId !== props.host.id) continue;
    const thread = botThreadKind(entry.bot, props.agentId);
    if (thread) return <BotPill {...props} entry={entry} thread={thread} />;
  }
  return null;
}

function BotPill({
  agentId,
  entry,
  thread,
  openPopover,
}: PluginComposerPillItemProps & {
  readonly entry: ResolvedCrossHostBot;
  readonly thread: BotThreadKind;
}) {
  const { bot, key, serverId } = entry;
  const icon = useBotPortraitIcon(bot.portrait, bot.color);
  const title = useAgent(agentId, (agent) => agent.title);
  const inboxSidebarActive = useIsInboxSidebarViewActive();
  const appFocused = useSyncExternalStore(subscribeAppFocus, isAppFocused, isAppFocused);
  const unreadAt = bot.unreadByAgent[agentId]?.updatedAtMs;

  // The pill is mounted only while its chat is on screen, so a reply that lands here has been seen.
  useEffect(() => {
    if (appFocused && unreadAt !== undefined) void markBotViewedOnHost(serverId, bot.id, agentId);
  }, [appFocused, unreadAt, serverId, bot.id, agentId]);
  // The inbox sidebar follows the active tab itself. The default sidebar cannot see it.
  useEffect(() => {
    if (!inboxSidebarActive) autoFollowBotKey(key, `${serverId}:${agentId}`);
  }, [inboxSidebarActive, key, serverId, agentId]);

  const threadLabel =
    thread === "main" ? "主会话" : thread === "history" ? "历史" : topicTitle(title, bot.name);
  const label = `${bot.name} · ${threadLabel}`;
  const open = useCallback(() => openPopover(BotComposerPopover), [openPopover]);
  return <ComposerPill icon={icon} label={label} title={`${label}，打开 Bot 控台`} onPress={open} />;
}
