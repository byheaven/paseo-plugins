import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/ui";
import { memo, useMemo } from "react";
import { View } from "react-native";
import { buildBotPortraitSvg, type BotClientSummary, type BotPortraitShape } from "../shared/bots";

export type BotStatus = "running" | "error" | "unread" | "idle";

export const BOT_STATUS_LABEL: Readonly<Record<BotStatus, string>> = {
  running: "运行中",
  error: "出错",
  unread: "未读",
  idle: "空闲",
};

export function resolveBotStatus(
  serverId: string,
  bot: Pick<BotClientSummary, "mainAgentId" | "sideTopicAgentIds" | "unreadByAgent">,
  runningAgentKeys: ReadonlySet<string>,
): BotStatus {
  const isRunning = (agentId: string) => runningAgentKeys.has(`${serverId}:${agentId}`);
  const unread = Object.values(bot.unreadByAgent);
  // A retry clears its own failure from view as soon as it starts.
  if (unread.some((entry) => entry.failed && !isRunning(entry.agentId))) return "error";
  if ([bot.mainAgentId, ...bot.sideTopicAgentIds].some((id) => id !== null && isRunning(id))) {
    return "running";
  }
  return unread.length > 0 ? "unread" : "idle";
}

export function botStatusColor(status: BotStatus, colors: PluginTheme["colors"]): string | null {
  if (status === "running") return colors.statusSuccess;
  if (status === "error") return colors.statusDanger;
  if (status === "unread") return colors.foreground;
  return null;
}

export function useBotPortraitIcon(portrait: BotPortraitShape, color: string) {
  return useMemo(() => ({ svg: buildBotPortraitSvg(portrait, color) }), [portrait, color]);
}

export interface BotPortraitProps {
  readonly portrait: BotPortraitShape;
  readonly color: string;
  readonly size: number;
  readonly status?: BotStatus;
  /** Surface behind the portrait; it separates the status dot from the body. */
  readonly backdrop?: string;
  readonly theme: PluginTheme;
}

export const BotPortrait = memo(function BotPortrait({
  portrait,
  color,
  size,
  status = "idle",
  backdrop,
  theme,
}: BotPortraitProps) {
  const icon = useBotPortraitIcon(portrait, color);
  const dotColor = botStatusColor(status, theme.colors);
  const dotSize = Math.max(8, Math.round(size * 0.3));
  return (
    <View style={{ width: size, height: size, flexShrink: 0 }}>
      <Icon icon={icon} size={size} />
      {dotColor ? (
        <View
          testID={`bot-status-${status}`}
          style={{
            position: "absolute",
            right: 0,
            bottom: 0,
            width: dotSize,
            height: dotSize,
            borderRadius: dotSize / 2,
            borderWidth: 2,
            borderColor: backdrop ?? theme.colors.surface1,
            backgroundColor: dotColor,
          }}
        />
      ) : null}
    </View>
  );
});
