import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, ProviderIcon } from "@getpaseo/plugin/client/ui";
import { useEffect, useState, type ReactNode } from "react";
import { Pressable, Text, View } from "react-native";
import type { InboxItem } from "../shared/types";
import type { DerivedHostState } from "./cross-host-store";
import { hasHostClient } from "./inbox-data";
import { isAgentChatSupported } from "./live-chat-pane";
import { accentTextColor, formatShortWait, typeScale } from "./theme";

export function isHostLiveForChat(
  serverId: string,
  hostState: DerivedHostState | undefined,
): boolean {
  if (!hasHostClient(serverId)) return false;
  if (!hostState) return true;
  if (hostState.status !== "online") return false;
  if (hostState.phase === "failed" || hostState.phase === "timeout") return false;
  return hostState.canMutate;
}

/** A live chat rides out a brief reconnect; offline, failed, or timed-out hosts degrade to cache. */
export function useCanEmbedLiveChat(
  item: Pick<InboxItem, "serverId" | "agentId">,
  hostState: DerivedHostState | undefined,
): boolean {
  const agentKey = `${item.serverId}:${item.agentId}`;
  const live = isHostLiveForChat(item.serverId, hostState);
  const status = hostState?.status ?? "online";
  const phase = hostState?.phase ?? "idle";
  const transientReconnect =
    (status === "connecting" || status === "idle") && phase !== "timeout" && phase !== "failed";
  const [openedChat, setOpenedChat] = useState<string | null>(null);

  useEffect(() => {
    if (live) setOpenedChat(agentKey);
    else if (!transientReconnect) setOpenedChat(null);
  }, [agentKey, live, transientReconnect]);

  if (!isAgentChatSupported()) return false;
  if (live) return true;
  return openedChat === agentKey && transientReconnect;
}

export function chatUnavailableNotice(
  item: Pick<InboxItem, "kind" | "hostLabel">,
  hostState: DerivedHostState | undefined,
): string {
  const label = hostState?.label || item.hostLabel;
  if (!isAgentChatSupported()) {
    return item.kind === "report"
      ? "当前客户端不支持内嵌对话，可打开原对话回复"
      : "当前客户端不支持内嵌对话，已切换为精简操作视图。";
  }
  if (!hostState) {
    return `${label} 暂不可达，以下为本地缓存；草稿会自动保留，恢复连接后可继续操作。`;
  }
  if (hostState.status === "connecting" || hostState.status === "idle") {
    return hostState.phase === "timeout"
      ? `${label} 连接超时，以下为本地缓存；草稿会自动保留，恢复连接后可继续操作。`
      : `正在连接 ${label}，以下为本地缓存；草稿会自动保留，连上后可继续操作。`;
  }
  if (hostState.status === "online") {
    return `${label} 连接中断，以下为本地缓存；草稿会自动保留，恢复连接后可继续操作。`;
  }
  return item.kind === "report"
    ? `${label} 离线，主机上线后可回复`
    : `${label} 当前离线，以下为本地缓存；草稿会自动保留，待主机上线后再提交。`;
}

export interface InboxPaneHeaderProps {
  readonly item: InboxItem;
  readonly hostState: DerivedHostState | undefined;
  readonly theme: PluginTheme;
  readonly compact: boolean;
  readonly hasNext: boolean;
  readonly nowMs: number;
  readonly busy?: boolean;
  readonly onOpenAgent: () => void;
  readonly onSkip: () => void;
  readonly trailingAction?: ReactNode;
}

function headerStatusBadge(
  item: InboxItem,
  theme: PluginTheme,
): { readonly label: string; readonly color: string } {
  const colors = theme.colors;
  const accentText = accentTextColor(theme);
  if (item.kind === "permission") {
    return { label: "待审批", color: colors.statusWarning };
  }
  if (item.kind === "error") {
    return { label: "出错", color: colors.statusDanger };
  }
  if (item.kind === "report") {
    return { label: "汇报", color: accentText };
  }
  return {
    label: item.questions.length > 1 ? `待答 · ${item.questions.length} 题` : "待答",
    color: accentText,
  };
}

export function InboxPaneHeader({
  item,
  hostState,
  theme,
  compact,
  hasNext,
  nowMs,
  busy = false,
  onOpenAgent,
  onSkip,
  trailingAction,
}: InboxPaneHeaderProps) {
  const colors = theme.colors;
  const type = typeScale(theme, compact);
  const badge = headerStatusBadge(item, theme);
  const meta = [
    ...(compact ? [] : [item.projectLabel]),
    hostState?.label || item.hostLabel,
    ...(item.askedAt > 0 ? [formatShortWait(item.askedAt, nowMs)] : []),
  ].join(" · ");
  const actionHeight = compact ? 38 : 30;

  return (
    <View
      testID="inbox-pane-header"
      style={{
        paddingLeft: compact ? 14 : 16,
        paddingRight: compact ? 8 : 12,
        paddingVertical: compact ? 8 : 9,
        borderBottomWidth: 1,
        borderBottomColor: colors.border,
        backgroundColor: colors.surface1,
        flexDirection: "row",
        alignItems: "center",
        gap: 10,
      }}
    >
      <ProviderIcon
        provider={item.provider}
        hostId={item.serverId}
        size={compact ? 17 : 15}
        color={colors.foregroundMuted}
      />
      <View
        style={{
          flex: 1,
          minWidth: 0,
          flexDirection: compact ? "column" : "row",
          alignItems: compact ? "stretch" : "center",
          gap: compact ? 1 : 8,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 1, minWidth: 0 }}>
          <Text
            numberOfLines={1}
            style={{ flexShrink: 1, color: colors.foreground, fontSize: type.base, fontWeight: "600" }}
          >
            {item.agentTitle}
          </Text>
          {badge ? (
            <View
              style={{
                paddingHorizontal: 6,
                paddingVertical: 1,
                borderRadius: 5,
                borderWidth: 1,
                borderColor: badge.color,
                backgroundColor: colors.surface0,
              }}
            >
              <Text style={{ color: badge.color, fontSize: type.badge, fontWeight: "700" }}>
                {badge.label}
              </Text>
            </View>
          ) : null}
        </View>
        <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: type.caption }}>
          {meta}
        </Text>
      </View>

      <View style={{ flexDirection: "row", alignItems: "center", gap: compact ? 2 : 4 }}>
        <Pressable
          testID="inbox-pane-open-tab"
          accessibilityRole="button"
          accessibilityLabel="在标签页打开原对话"
          onPress={onOpenAgent}
          style={({ pressed }) => ({
            width: actionHeight,
            height: actionHeight,
            borderRadius: 8,
            backgroundColor: pressed ? colors.surface2 : "transparent",
            alignItems: "center",
            justifyContent: "center",
          })}
        >
          <Icon name="ExternalLink" size={14} color={colors.foregroundMuted} />
        </Pressable>
        {hasNext ? (
          <Pressable
            testID={item.kind === "report" ? "inbox-report-skip" : "inbox-item-skip"}
            accessibilityRole="button"
            accessibilityLabel="跳过到下一条"
            disabled={busy}
            onPress={onSkip}
            style={({ pressed }) => ({
              minHeight: actionHeight,
              paddingHorizontal: 10,
              borderRadius: 8,
              backgroundColor: pressed ? colors.surface2 : "transparent",
              justifyContent: "center",
              opacity: busy ? 0.5 : 1,
            })}
          >
            <Text style={{ color: colors.foregroundMuted, fontSize: type.sm, fontWeight: "500" }}>
              跳过
            </Text>
          </Pressable>
        ) : null}
        {trailingAction}
      </View>
    </View>
  );
}
