import {
  useComposers,
  usePaseo,
  type PluginClientContext,
  type PluginComposerPillItemProps,
  type PluginComposerPillPopoverProps,
} from "@getpaseo/plugin/client";
import { Icon, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  clearSessionAnnotations,
  formatPendingSessionAnnotations,
  getEditingAnnotationId,
  listSessionAnnotations,
  removeAnnotation,
  sendAnnotationsWithComposerMerge,
  useChatAnnotationStoreVersion,
  useInlineChatAnnotationsEnabled,
} from "./chat-annotation-store";
import { typeScale } from "./theme";

const openSummaryPopovers = new Set<string>();
const summaryPopoverListeners = new Set<() => void>();

function setSummaryPopoverOpen(sessionKey: string, open: boolean): void {
  const prev = openSummaryPopovers.has(sessionKey);
  if (open === prev) return;
  if (open) {
    openSummaryPopovers.add(sessionKey);
  } else {
    openSummaryPopovers.delete(sessionKey);
  }
  for (const listener of summaryPopoverListeners) {
    listener();
  }
}

function useIsSummaryPopoverOpen(sessionKey: string): boolean {
  const [open, setOpen] = useState(() => openSummaryPopovers.has(sessionKey));
  useEffect(() => {
    const sync = () => setOpen(openSummaryPopovers.has(sessionKey));
    sync();
    summaryPopoverListeners.add(sync);
    return () => {
      summaryPopoverListeners.delete(sync);
    };
  }, [sessionKey]);
  return open;
}

function truncatePreview(text: string, maxLen: number): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  if (oneLine.length <= maxLen) return oneLine;
  return `${oneLine.slice(0, maxLen - 1)}…`;
}

function ChatAnnotationsSummaryPopover({
  theme,
  host,
  layout,
  agentId,
  close,
}: PluginComposerPillPopoverProps) {
  useChatAnnotationStoreVersion();
  const colors = theme.colors;
  const type = typeScale(theme, layout.compact);
  const composers = useComposers({ agentId });
  const composersRef = useRef(composers);
  composersRef.current = composers;
  const hasComposerText = (composers[0]?.prompt.trim().length ?? 0) > 0;
  const paseo = usePaseo();
  const toast = useToast();
  const [sending, setSending] = useState(false);
  const sessionKey = `${host.id}::${agentId}`;

  useEffect(() => {
    setSummaryPopoverOpen(sessionKey, true);
    return () => {
      setSummaryPopoverOpen(sessionKey, false);
    };
  }, [sessionKey]);

  const entries = listSessionAnnotations(host.id, agentId);
  const messageRank = useMemo(() => {
    const order = new Map<string, number>();
    for (const entry of entries) {
      if (!order.has(entry.messageKey)) {
        order.set(entry.messageKey, order.size + 1);
      }
    }
    return order;
  }, [entries]);
  const isCrossMessage = messageRank.size > 1;

  const handleSendAll = async () => {
    if (sending) return;
    const { entries: pending, formatted } = formatPendingSessionAnnotations(host.id, agentId);
    if (!formatted) {
      close();
      return;
    }
    setSending(true);
    try {
      const { mergedComposer } = await sendAnnotationsWithComposerMerge({
        paseo,
        agentId,
        formattedAnnotations: formatted,
        composer: composersRef.current[0],
        getLatestComposer: () => composersRef.current[0],
        onSent: () => clearSessionAnnotations(host.id, agentId),
      });
      toast.show(
        mergedComposer
          ? `已合并输入框内容并发送 ${pending.length} 条批注`
          : `已发送 ${pending.length} 条批注`,
        { variant: "success" },
      );
      close();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "发送批注失败");
    } finally {
      setSending(false);
    }
  };

  if (entries.length === 0) {
    return (
      <View style={{ padding: 16 }}>
        <Text style={{ color: colors.foregroundMuted, fontSize: type.sm }}>
          当前会话暂无待发批注
        </Text>
      </View>
    );
  }

  return (
    <View style={{ flex: 1, minHeight: 0, backgroundColor: colors.surface0 }}>
      <View
        style={{
          paddingHorizontal: 14,
          paddingVertical: 11,
          borderBottomWidth: 1,
          borderBottomColor: colors.border,
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 10,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
          <Icon name="MessageSquareText" size={14} color={colors.accent} />
          <Text style={{ color: colors.foreground, fontSize: type.base, fontWeight: "600" }}>
            {layout.compact ? `共 ${entries.length} 条` : `待发批注 (${entries.length})`}
          </Text>
          {isCrossMessage ? (
            <Text style={{ color: colors.foregroundMuted, fontSize: type.caption }}>
              · 跨 {messageRank.size} 条回复
            </Text>
          ) : null}
        </View>

        <Pressable
          accessibilityRole="button"
          accessibilityLabel="清空全部待发批注"
          disabled={sending}
          onPress={() => {
            clearSessionAnnotations(host.id, agentId);
            close();
          }}
          style={({ pressed }) => ({
            paddingHorizontal: 8,
            paddingVertical: 4,
            borderRadius: 6,
            backgroundColor: pressed ? colors.surface2 : "transparent",
            opacity: sending ? 0.5 : 1,
          })}
        >
          <Text style={{ color: colors.foregroundMuted, fontSize: type.caption }}>清空</Text>
        </Pressable>
      </View>

      <ScrollView
        style={{ flex: 1, minHeight: 0 }}
        contentContainerStyle={{ padding: 12, gap: 8 }}
        keyboardShouldPersistTaps="handled"
      >
        {entries.map((entry, idx) => (
          <View
            key={entry.id}
            style={{
              paddingHorizontal: 10,
              paddingVertical: 8,
              borderRadius: 8,
              borderWidth: 1,
              borderColor: colors.border,
              backgroundColor: colors.surface1,
              gap: 5,
            }}
          >
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 8,
              }}
            >
              <Text
                numberOfLines={1}
                style={{
                  flex: 1,
                  color: colors.foregroundMuted,
                  fontSize: type.caption,
                }}
              >
                {isCrossMessage ? `回复 #${messageRank.get(entry.messageKey) ?? 1} · ` : `${idx + 1}. `}
                {truncatePreview(entry.quoteText, 56)}
              </Text>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="移除此条批注"
                hitSlop={6}
                disabled={sending}
                onPress={() => {
                  removeAnnotation(entry.serverId, entry.agentId, entry.id);
                  if (entries.length <= 1) close();
                }}
                style={({ pressed }) => ({
                  padding: 3,
                  borderRadius: 5,
                  backgroundColor: pressed ? colors.surface2 : "transparent",
                })}
              >
                <Icon name="X" size={13} color={colors.foregroundMuted} />
              </Pressable>
            </View>

            <Text
              style={{
                color: colors.foreground,
                fontSize: type.sm,
                lineHeight: type.lineHeight(type.sm, 1.42),
              }}
            >
              {entry.note}
            </Text>
          </View>
        ))}
      </ScrollView>

      <View
        style={{
          paddingHorizontal: 12,
          paddingVertical: 10,
          borderTopWidth: 1,
          borderTopColor: colors.border,
          backgroundColor: colors.surface1,
          flexDirection: "row",
          alignItems: "center",
          justifyContent: hasComposerText ? "space-between" : "flex-end",
          gap: 8,
        }}
      >
        {hasComposerText ? (
          <Text
            numberOfLines={1}
            style={{ flex: 1, color: colors.foregroundMuted, fontSize: type.caption }}
          >
            将合并输入框文字
          </Text>
        ) : null}

        <Pressable
          accessibilityRole="button"
          accessibilityLabel={
            hasComposerText ? "直接发送全部批注（将合并输入框文字）" : "直接发送全部批注"
          }
          disabled={sending}
          onPress={() => void handleSendAll()}
          style={({ pressed }) => ({
            minHeight: 34,
            paddingHorizontal: 14,
            borderRadius: 8,
            backgroundColor: colors.accent,
            flexDirection: "row",
            alignItems: "center",
            gap: 5,
            opacity: sending ? 0.55 : pressed ? 0.85 : 1,
          })}
        >
          <Icon name="Send" size={13} color={colors.accentForeground} />
          <Text style={{ color: colors.accentForeground, fontSize: type.sm, fontWeight: "600" }}>
            {sending ? "发送中…" : "直接发送"}
          </Text>
        </Pressable>
      </View>
    </View>
  );
}

function ChatAnnotationsSummaryBar({
  agentId,
  host,
  theme,
  layout,
  openPopover,
}: PluginComposerPillItemProps) {
  useChatAnnotationStoreVersion();
  const enabled = useInlineChatAnnotationsEnabled(host.id);
  const composers = useComposers({ agentId });
  const composersRef = useRef(composers);
  composersRef.current = composers;
  const hasComposerText = (composers[0]?.prompt.trim().length ?? 0) > 0;
  const paseo = usePaseo();
  const toast = useToast();
  const [sending, setSending] = useState(false);
  const sessionKey = `${host.id}::${agentId ?? ""}`;
  const popoverOpen = useIsSummaryPopoverOpen(sessionKey);

  if (!enabled || !agentId) return null;
  const entries = listSessionAnnotations(host.id, agentId);
  if (entries.length === 0) return null;
  const editingId = getEditingAnnotationId(host.id, agentId);
  // While the sole annotation is open in the inline editor right above, its own quick actions are
  // already visible; wait until it is saved (or another annotation exists) before showing the bar.
  if (entries.length === 1 && entries[0]?.id === editingId) return null;

  const colors = theme.colors;
  const type = typeScale(theme, layout.compact);
  const count = entries.length;

  const handleSendAll = async () => {
    if (sending) return;
    const { entries: pending, formatted } = formatPendingSessionAnnotations(host.id, agentId);
    if (!formatted) return;
    setSending(true);
    try {
      const { mergedComposer } = await sendAnnotationsWithComposerMerge({
        paseo,
        agentId,
        formattedAnnotations: formatted,
        composer: composersRef.current[0],
        getLatestComposer: () => composersRef.current[0],
        onSent: () => clearSessionAnnotations(host.id, agentId),
      });
      toast.show(
        mergedComposer
          ? `已合并输入框内容并发送 ${pending.length} 条批注`
          : `已发送 ${pending.length} 条批注`,
        { variant: "success" },
      );
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "发送批注失败");
    } finally {
      setSending(false);
    }
  };

  // Match Paseo's native ComposerTrackBar PILL_HEIGHT (32px) so native scroll-to-bottom clearance stays exact.
  return (
    <View
      testID="chat-annotations-summary-bar"
      style={{
        height: 32,
        flexDirection: "row",
        alignItems: "center",
        backgroundColor: colors.surface1,
        borderWidth: 1,
        borderColor: colors.border,
        borderRadius: 999,
        paddingHorizontal: 3,
        gap: 2,
        shadowColor: "#000000",
        shadowOpacity: 0.18,
        shadowRadius: 6,
        shadowOffset: { width: 0, height: 1 },
      }}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`查看并管理 ${count} 条待发批注`}
        disabled={sending}
        onPress={() => openPopover(ChatAnnotationsSummaryPopover)}
        style={({ pressed }) => ({
          height: 24,
          paddingHorizontal: layout.compact ? 8 : 10,
          borderRadius: 999,
          backgroundColor: pressed ? colors.surface2 : "transparent",
          flexDirection: "row",
          alignItems: "center",
          gap: 5,
          opacity: sending ? 0.5 : 1,
        })}
      >
        <Icon name="MessageSquareText" size={13} color={colors.accent} />
        <Text
          selectable={false}
          style={{
            color: colors.foreground,
            fontSize: type.caption,
            fontWeight: "600",
          }}
        >
          {layout.compact ? `批注 (${count})` : `待发批注 (${count})`}
        </Text>
        <Icon name={popoverOpen ? "ChevronDown" : "ChevronUp"} size={12} color={colors.foregroundMuted} />
      </Pressable>

      <View
        style={{
          width: 1,
          height: 14,
          backgroundColor: colors.border,
          marginHorizontal: 2,
        }}
      />

      <Pressable
        accessibilityRole="button"
        accessibilityLabel={
          hasComposerText
            ? `直接发送 ${count} 条批注（将合并输入框文字）`
            : `直接发送 ${count} 条批注`
        }
        disabled={sending}
        onPress={() => void handleSendAll()}
        style={({ pressed }) => ({
          height: 24,
          paddingHorizontal: layout.compact ? 9 : 11,
          borderRadius: 999,
          backgroundColor: colors.accent,
          flexDirection: "row",
          alignItems: "center",
          gap: 4,
          opacity: sending ? 0.55 : pressed ? 0.85 : 1,
        })}
      >
        <Icon name="Send" size={12} color={colors.accentForeground} />
        <Text
          selectable={false}
          style={{
            color: colors.accentForeground,
            fontSize: type.caption,
            fontWeight: "600",
          }}
        >
          {sending ? "发送中…" : layout.compact ? "发送" : "直接发送"}
        </Text>
      </Pressable>
    </View>
  );
}

export function registerChatAnnotationPills(client: PluginClientContext): () => void {
  if (typeof client.addComposerPillItem !== "function") {
    return () => {};
  }
  return client.addComposerPillItem({
    id: "chat-annotations-bar",
    title: "待发批注",
    Component: ChatAnnotationsSummaryBar,
  });
}
