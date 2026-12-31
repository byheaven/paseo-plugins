import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/ui";
import type { ReactNode } from "react";
import { Pressable, Text, View } from "react-native";
import { isRateLimitErrorItem } from "../shared/recovery-contract";
import type { InboxItem } from "../shared/types";
import { EngineIcon } from "./engine-icon";
import type { DerivedHostState } from "./cross-host-store";
import { hasHostClient } from "./inbox-data";
import { isAgentChatSupported } from "./live-chat-pane";
import { accentTextColor, formatShortWait, typeScale } from "./theme";

export function isHostLiveForChat(
  serverId: string,
  hostState: DerivedHostState | undefined,
): boolean {
  return hostState?.canMutate === true && hasHostClient(serverId);
}

export function chatUnavailableNotice(
  item: Pick<InboxItem, "kind">,
  hostState: DerivedHostState | undefined,
): string {
  if (hostState?.canMutate && !isAgentChatSupported()) {
    return item.kind === "report"
      ? "当前客户端不支持内嵌对话，可打开原对话回复"
      : "当前客户端不支持内嵌对话，已切换为精简操作视图。";
  }
  return item.kind === "report"
    ? "这是缓存的汇报，暂时无法回复。"
    : "这是缓存内容，当前只能保存草稿。";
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
): { readonly label: string; readonly color: string; readonly borderColor?: string } {
  const colors = theme.colors;
  const accentText = accentTextColor(theme);
  if (item.kind === "secret-request") {
    const label =
      item.request.kind === "sudo"
        ? "sudo 授权"
        : item.request.kind === "terminal-input"
          ? "终端口令"
          : "凭据输入";
    return { label, color: colors.statusWarning };
  }
  if (item.kind === "goal-confirm") {
    return { label: `目标确认 · ${item.card.items.length} 项`, color: accentText };
  }
  if (item.kind === "permission") {
    return { label: "待审批", color: colors.statusWarning };
  }
  if (item.kind === "error") {
    return isRateLimitErrorItem(item)
      ? { label: "额度受限", color: colors.statusWarning }
      : { label: "出错", color: colors.statusDanger };
  }
  if (item.kind === "report") {
    return { label: "汇报", color: colors.foregroundMuted, borderColor: colors.border };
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
      <EngineIcon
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
                borderColor: badge.borderColor ?? badge.color,
                backgroundColor: colors.surface0,
              }}
            >
              <Text style={{ color: badge.color, fontSize: type.badge, fontWeight: item.kind === "report" ? "500" : "700" }}>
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
