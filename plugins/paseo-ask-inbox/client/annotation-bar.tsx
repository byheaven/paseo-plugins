import type { PluginTheme } from "@getpaseo/plugin";
import type { PluginComposer, PluginPaseoApi } from "@getpaseo/plugin/client";
import { Icon, useToast } from "@getpaseo/plugin/client/ui";
import { useCallback, useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { ChatAnnotationEntry } from "../shared/chat-annotation-record";
import { formatContextualTimestamp } from "../shared/time-buckets";
import {
  removeAnnotations,
  sendAnnotations,
  shouldShowAnnotationBar,
  type AnnotationSession,
} from "./chat-annotation-store";
import { assertHostOnlineForMutation } from "./inbox-data";
import { typeScale } from "./theme";

export { shouldShowAnnotationBar };

/** Matches Paseo's own composer pills, whose track reserves exactly this height. */
const ANNOTATION_BAR_HEIGHT = 32;

const COLLAPSED_NOTE_LINES = 2;

export interface AnnotationSender {
  readonly paseo: PluginPaseoApi;
  readonly getComposer: () => PluginComposer | undefined;
}

export function useSendAnnotations(
  serverId: string,
  agentId: string,
  sender: AnnotationSender,
): (entries: readonly ChatAnnotationEntry[]) => Promise<boolean> {
  const toast = useToast();
  const { paseo, getComposer } = sender;
  return useCallback(
    async (entries) => {
      try {
        assertHostOnlineForMutation(serverId);
        const result = await sendAnnotations({
          paseo,
          serverId,
          agentId,
          entries,
          getComposer,
          requireComposer: true,
        });
        if (!result) return false;
        const sent = entries.length === 1 ? "批注" : ` ${entries.length} 条批注`;
        toast.show(result.mergedComposer ? `已合并输入框内容并发送${sent}` : `已发送${sent}`, {
          variant: "success",
        });
        return true;
      } catch (error) {
        toast.error(error instanceof Error ? error.message : "发送批注失败");
        return false;
      }
    },
    [agentId, getComposer, paseo, serverId, toast],
  );
}

function pendingForBar(session: AnnotationSession): readonly ChatAnnotationEntry[] {
  return session.pending;
}

function formatBarLabel(pendingCount: number, sentCount: number, compact: boolean): string {
  if (pendingCount > 0 && sentCount > 0) {
    return `待发 ${pendingCount} · 已发 ${sentCount}`;
  }
  if (pendingCount > 0) {
    return compact ? `待发 (${pendingCount})` : `待发批注 (${pendingCount})`;
  }
  return compact ? `已发 (${sentCount})` : `已发批注 (${sentCount})`;
}

export function AnnotationBar({
  session,
  theme,
  compact,
  listOpen,
  canSend,
  hasComposerText,
  onToggleList,
  onSend,
}: {
  session: AnnotationSession;
  theme: PluginTheme;
  compact: boolean;
  listOpen: boolean;
  canSend: boolean;
  hasComposerText: boolean;
  onToggleList: () => void;
  onSend: (entries: readonly ChatAnnotationEntry[]) => void;
}) {
  const colors = theme.colors;
  const type = typeScale(theme, compact);
  const pending = pendingForBar(session);
  const hasPending = pending.length > 0;
  const count = hasPending ? pending.length : session.sent.length;
  const label = formatBarLabel(pending.length, session.sent.length, compact);

  return (
    <View
      testID="chat-annotations-summary-bar"
      style={{
        height: ANNOTATION_BAR_HEIGHT,
        flexDirection: "row",
        alignItems: "center",
        alignSelf: "flex-start",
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
        accessibilityLabel={
          hasPending ? `查看并管理 ${count} 条待发批注` : `查看本会话已发送的 ${count} 条批注`
        }
        accessibilityState={{ expanded: listOpen }}
        hitSlop={{ top: 8, bottom: 8 }}
        onPress={onToggleList}
        style={({ pressed }) => ({
          height: 24,
          paddingHorizontal: compact ? 8 : 10,
          borderRadius: 999,
          backgroundColor: pressed ? colors.surface2 : "transparent",
          flexDirection: "row",
          alignItems: "center",
          gap: 5,
        })}
      >
        <Icon
          name="MessageSquareText"
          size={13}
          color={hasPending ? colors.accent : colors.foregroundMuted}
        />
        <Text
          selectable={false}
          style={{
            color: hasPending ? colors.foreground : colors.foregroundMuted,
            fontSize: type.caption,
            fontWeight: hasPending ? "600" : "500",
          }}
        >
          {label}
        </Text>
        <Icon
          name={listOpen ? "ChevronDown" : "ChevronUp"}
          size={12}
          color={colors.foregroundMuted}
        />
      </Pressable>

      {hasPending && canSend ? (
        <>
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
            disabled={session.sending}
            hitSlop={{ top: 8, bottom: 8 }}
            onPress={() => onSend(pending)}
            style={({ pressed }) => ({
              height: 24,
              paddingHorizontal: compact ? 9 : 11,
              borderRadius: 999,
              backgroundColor: colors.accent,
              flexDirection: "row",
              alignItems: "center",
              gap: 4,
              opacity: session.sending ? 0.55 : pressed ? 0.85 : 1,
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
              {session.sending ? "发送中…" : compact ? "发送" : "直接发送"}
            </Text>
          </Pressable>
        </>
      ) : null}
    </View>
  );
}

function quotePreview(text: string): string {
  const cleanedLines = text
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => {
      if (!line) return false;
      if (/^(?:`{3,}|~{3,})/.test(line)) return false;
      if (/^\|?[\s:|-]+\|?$/.test(line) && line.includes("---")) return false;
      return true;
    })
    .map((line) =>
      line
        .replace(/^\|\s*/, "")
        .replace(/\s*\|$/, "")
        .replace(/\s*\|\s*/g, " · "),
    );
  return cleanedLines.join(" ").replace(/\s+/g, " ").trim() || text.replace(/\s+/g, " ").trim();
}

function AnnotationListRow({
  entry,
  theme,
  compact,
  inset,
  disabled,
  onRemove,
}: {
  entry: ChatAnnotationEntry;
  theme: PluginTheme;
  compact: boolean;
  inset: number;
  disabled: boolean;
  onRemove: () => void;
}) {
  const colors = theme.colors;
  const type = typeScale(theme, compact);
  const [expanded, setExpanded] = useState(false);
  const sent = entry.sentAt !== undefined;

  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "flex-start",
        gap: 4,
        paddingLeft: inset,
        paddingRight: inset - 6,
      }}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={expanded ? "收起批注全文" : "展开批注全文"}
        onPress={() => setExpanded((value) => !value)}
        style={{ flex: 1, minWidth: 0, gap: 3, paddingVertical: 8 }}
      >
        <Text
          numberOfLines={expanded ? undefined : 1}
          style={{ color: colors.foregroundMuted, fontSize: type.caption }}
        >
          {quotePreview(entry.quoteText)}
        </Text>
        <Text
          numberOfLines={expanded ? undefined : COLLAPSED_NOTE_LINES}
          style={{
            color: colors.foreground,
            fontSize: type.sm,
            lineHeight: type.lineHeight(type.sm, 1.42),
          }}
        >
          {entry.note}
        </Text>
        {sent ? (
          <Text style={{ color: colors.foregroundMuted, fontSize: type.badge }}>
            {formatContextualTimestamp(entry.sentAt, Date.now())}
          </Text>
        ) : null}
      </Pressable>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={sent ? "移除这条批注记录" : "删除这条待发批注"}
        hitSlop={8}
        disabled={disabled}
        onPress={onRemove}
        style={({ pressed }) => ({
          marginTop: 6,
          padding: 5,
          borderRadius: 6,
          backgroundColor: pressed ? colors.surface2 : "transparent",
        })}
      >
        <Icon name="X" size={13} color={colors.foregroundMuted} />
      </Pressable>
    </View>
  );
}

function PendingActions({
  theme,
  compact,
  canSend,
  sending,
  onClear,
  onSend,
}: {
  theme: PluginTheme;
  compact: boolean;
  canSend: boolean;
  sending: boolean;
  onClear: () => void;
  onSend: () => void;
}) {
  const colors = theme.colors;
  const type = typeScale(theme, compact);
  const minHeight = compact ? 36 : 28;

  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="清空全部待发批注"
        disabled={sending}
        onPress={onClear}
        style={({ pressed }) => ({
          minHeight,
          justifyContent: "center",
          paddingHorizontal: 10,
          borderRadius: 999,
          backgroundColor: pressed ? colors.surface2 : "transparent",
          opacity: sending ? 0.5 : 1,
        })}
      >
        <Text selectable={false} style={{ color: colors.foregroundMuted, fontSize: type.caption }}>
          清空
        </Text>
      </Pressable>
      {canSend ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="直接发送全部批注"
          disabled={sending}
          onPress={onSend}
          style={({ pressed }) => ({
            minHeight,
            paddingHorizontal: 12,
            borderRadius: 999,
            backgroundColor: colors.accent,
            flexDirection: "row",
            alignItems: "center",
            gap: 5,
            opacity: sending ? 0.55 : pressed ? 0.85 : 1,
          })}
        >
          <Icon name="Send" size={12} color={colors.accentForeground} />
          <Text
            selectable={false}
            style={{ color: colors.accentForeground, fontSize: type.caption, fontWeight: "600" }}
          >
            {sending ? "发送中…" : "直接发送"}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}

/** Everything annotated in one session: drafts first, then sent notes with the newest on top. */
export function AnnotationList({
  serverId,
  agentId,
  session,
  theme,
  compact,
  inset,
  canSend,
  hasComposerText,
  onSend,
}: {
  serverId: string;
  agentId: string;
  session: AnnotationSession;
  theme: PluginTheme;
  compact: boolean;
  inset: number;
  canSend: boolean;
  hasComposerText: boolean;
  onSend: (entries: readonly ChatAnnotationEntry[]) => void;
}) {
  const colors = theme.colors;
  const type = typeScale(theme, compact);
  const { pending, sending } = session;
  const sent = [...session.sent].sort((a, b) => (b.sentAt ?? 0) - (a.sentAt ?? 0));
  const sectionTitle = {
    color: colors.foregroundMuted,
    fontSize: type.caption,
    fontWeight: "600",
  } as const;
  const renderRow = (entry: ChatAnnotationEntry) => (
    <AnnotationListRow
      key={entry.id}
      entry={entry}
      theme={theme}
      compact={compact}
      inset={inset}
      disabled={sending}
      onRemove={() => removeAnnotations(serverId, agentId, [entry.id])}
    />
  );

  if (pending.length === 0 && sent.length === 0) {
    return (
      <Text style={{ padding: inset, color: colors.foregroundMuted, fontSize: type.sm }}>
        这个会话还没有批注
      </Text>
    );
  }

  return (
    <View testID="chat-annotations-list" style={{ paddingVertical: 8 }}>
      {pending.length > 0 ? (
        <View>
          <View
            style={{
              paddingLeft: inset,
              paddingRight: inset - 2,
              paddingVertical: 4,
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
            }}
          >
            <Text style={sectionTitle}>待发 {pending.length}</Text>
            <PendingActions
              theme={theme}
              compact={compact}
              canSend={canSend}
              sending={sending}
              onClear={() =>
                removeAnnotations(
                  serverId,
                  agentId,
                  pending.map((entry) => entry.id),
                )
              }
              onSend={() => onSend(pending)}
            />
          </View>
          {hasComposerText && canSend ? (
            <Text
              style={{
                paddingHorizontal: inset,
                paddingBottom: 4,
                color: colors.foregroundMuted,
                fontSize: type.caption,
              }}
            >
              输入框里的文字会一起发出
            </Text>
          ) : null}
          {pending.map(renderRow)}
        </View>
      ) : null}
      {pending.length > 0 && sent.length > 0 ? (
        <View style={{ height: 1, marginVertical: 8, backgroundColor: colors.border }} />
      ) : null}
      {sent.length > 0 ? (
        <View>
          <Text style={[sectionTitle, { paddingHorizontal: inset, paddingVertical: 4 }]}>
            已发送 {sent.length}
          </Text>
          {sent.map(renderRow)}
        </View>
      ) : null}
    </View>
  );
}
