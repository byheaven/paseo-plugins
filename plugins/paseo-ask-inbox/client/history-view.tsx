import type { PluginTheme } from "@getpaseo/plugin";
import {
  Icon,
  Loading,
  Markdown,
  ProviderIcon,
  ScrollView,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { extractFileLinks } from "../shared/file-links";
import type { InboxHistoryAction, InboxHistoryEntry, LinkedFileRef } from "../shared/types";
import { FileLinksBar } from "./file-modal";
import {
  fetchAgentHistoryContent,
  markHistoryReportUnread,
  restoreDismissedHistoryQuestion,
} from "./inbox-data";
import { isAgentChatSupported, LiveChatPane } from "./live-chat-pane";

function formatHandledAge(handledAtMs: number, nowMs: number): string {
  const mins = Math.max(0, Math.floor((nowMs - handledAtMs) / 60_000));
  if (mins < 1) return "刚刚";
  if (mins < 60) return `${mins} 分钟前`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours} 小时前`;
  return `${Math.floor(hours / 24)} 天前`;
}

function actionLabel(action: InboxHistoryAction): string {
  if (action === "answered") return "已回答";
  if (action === "dismissed") return "已忽略";
  if (action === "annotated") return "已批注";
  if (action === "approved") return "已允许";
  if (action === "denied") return "已拒绝";
  if (action === "retried") return "已重试";
  if (action === "delegated") return "已交 Bot";
  if (action === "acknowledged") return "已确认";
  return "已读";
}

export interface HistoryViewProps {
  entries: readonly InboxHistoryEntry[];
  isLoading: boolean;
  theme: PluginTheme;
  compact: boolean;
  onOpenAgent: (serverId: string, agentId: string) => void;
  onOpenFile: (entry: InboxHistoryEntry, ref: LinkedFileRef) => void;
  onMarkedUnread: (entry: InboxHistoryEntry) => void;
}

export function HistoryView({
  entries,
  isLoading,
  theme,
  compact,
  onOpenAgent,
  onOpenFile,
  onMarkedUnread,
}: HistoryViewProps) {
  const colors = theme.colors;
  const toast = useToast();
  const [selectedId, setSelectedId] = useState<string | null>(() => entries[0]?.id ?? null);
  const [mobileListOpen, setMobileListOpen] = useState(false);
  const [followUpOpen, setFollowUpOpen] = useState(false);
  const [detailMode, setDetailMode] = useState<"summary" | "chat">("summary");
  const [restoring, setRestoring] = useState(false);
  const supportsAgentChat = isAgentChatSupported();
  const nowMs = Date.now();

  useEffect(() => {
    if (entries.length === 0) return;
    if (selectedId && entries.some((entry) => entry.id === selectedId)) return;
    setSelectedId(entries[0]!.id);
  }, [entries, selectedId]);

  const activeEntry = useMemo<InboxHistoryEntry | null>(() => {
    if (entries.length === 0) return null;
    if (selectedId) {
      const found = entries.find((entry) => entry.id === selectedId);
      if (found) return found;
    }
    return entries[0] ?? null;
  }, [entries, selectedId]);

  useEffect(() => {
    setFollowUpOpen(false);
  }, [activeEntry?.id]);

  const activeIndex = activeEntry
    ? entries.findIndex((entry) => entry.id === activeEntry.id)
    : -1;

  const contentQuery = useQuery({
    queryKey: [
      "paseo-ask-inbox",
      "history-detail",
      activeEntry?.id ?? "",
      activeEntry?.replyAtIso ?? "",
    ],
    enabled: Boolean(activeEntry),
    staleTime: 30_000,
    queryFn: async () => {
      if (!activeEntry) return null;
      return fetchAgentHistoryContent(activeEntry);
    },
  });

  const askedMarkdown = contentQuery.data?.askedText || activeEntry?.askedPromptText || "";
  const followUpMarkdown = contentQuery.data?.followUpText || "";

  const detailFileLinks = useMemo(() => {
    const combined = [askedMarkdown, followUpMarkdown].filter(Boolean).join("\n\n");
    return extractFileLinks(combined);
  }, [askedMarkdown, followUpMarkdown]);

  const handleMarkUnread = async (entry: InboxHistoryEntry) => {
    if (restoring) return;
    setRestoring(true);
    try {
      await markHistoryReportUnread(entry);
      toast.show(`已重标为未读：${entry.title}`, { variant: "success" });
      onMarkedUnread(entry);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "操作失败");
    } finally {
      setRestoring(false);
    }
  };

  const handleRestoreDismissed = async (entry: InboxHistoryEntry) => {
    if (restoring) return;
    setRestoring(true);
    try {
      const result = await restoreDismissedHistoryQuestion(entry);
      if (result.status === "stale") {
        toast.show(result.message ?? "该对话已有新进展", { variant: "info" });
        return;
      }
      toast.show(`已恢复到待处理：${entry.title}`, { variant: "success" });
      onMarkedUnread(entry);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "恢复失败");
    } finally {
      setRestoring(false);
    }
  };

  if (isLoading && entries.length === 0) {
    return (
      <View style={{ flex: 1, alignItems: "center", justifyContent: "center" }}>
        <Loading />
      </View>
    );
  }

  if (entries.length === 0) {
    return (
      <View
        style={{
          flex: 1,
          alignItems: "center",
          justifyContent: "center",
          padding: 32,
          gap: 10,
        }}
      >
        <Icon name="History" size={30} color={colors.foregroundMuted} />
        <Text style={{ color: colors.foreground, fontSize: 16, fontWeight: "600" }}>
          暂无历史记录
        </Text>
        <Text style={{ color: colors.foregroundMuted, fontSize: 14 }}>
          在收件箱中回答、忽略、批注或标为已读的条目会保留最近 30 天（最多 50 条）
        </Text>
      </View>
    );
  }

  const renderRow = (entry: InboxHistoryEntry) => {
    const selected = activeEntry?.id === entry.id;
    return (
      <Pressable
        key={entry.id}
        accessibilityRole="button"
        accessibilityState={{ selected }}
        onPress={() => {
          setSelectedId(entry.id);
          setMobileListOpen(false);
        }}
        style={({ pressed }) => ({
          paddingHorizontal: 11,
          paddingVertical: 10,
          borderRadius: 10,
          borderWidth: 1,
          borderColor: selected ? colors.accent : "transparent",
          backgroundColor: selected
            ? colors.surface2
            : pressed
              ? colors.surface2
              : "transparent",
          gap: 4,
        })}
      >
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 6,
          }}
        >
          <Text
            numberOfLines={1}
            style={{
              flex: 1,
              color: colors.foreground,
              fontSize: 13,
              fontWeight: selected ? "600" : "500",
            }}
          >
            {entry.title}
          </Text>
          <Text style={{ color: colors.foregroundMuted, fontSize: 11 }}>
            {formatHandledAge(entry.handledAtMs, nowMs)}
          </Text>
        </View>
        {entry.responsePreview || entry.summary ? (
          <Text
            numberOfLines={1}
            style={{ color: colors.foregroundMuted, fontSize: 12, lineHeight: 16 }}
          >
            {entry.responsePreview ? `回复：${entry.responsePreview}` : entry.summary}
          </Text>
        ) : null}
        <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 5, marginTop: 2 }}>
          <View
            style={{
              paddingHorizontal: 5,
              paddingVertical: 1,
              borderRadius: 4,
              backgroundColor: colors.surface0,
            }}
          >
            <Text style={{ color: colors.foreground, fontSize: 10, fontWeight: "600" }}>
              {entry.projectLabel}
            </Text>
          </View>
          <View
            style={{
              paddingHorizontal: 5,
              paddingVertical: 1,
              borderRadius: 4,
              backgroundColor: colors.surface0,
            }}
          >
            <Text style={{ color: colors.foregroundMuted, fontSize: 10, fontWeight: "600" }}>
              {entry.hostLabel}
            </Text>
          </View>
          <Text
            style={{
              color: entry.action === "dismissed" ? colors.foregroundMuted : colors.accent,
              fontSize: 10,
              fontWeight: "600",
            }}
          >
            {actionLabel(entry.action)}
          </Text>
        </View>
      </Pressable>
    );
  };

  const padH = compact ? 14 : 24;

  const renderDetail = (entry: InboxHistoryEntry) => {
    const displayedResponse = entry.responsePreview || contentQuery.data?.userReplyText || "";
    return (
      <View style={{ flex: 1, minHeight: 0, backgroundColor: colors.surface0 }}>
        <View
          style={{
            paddingHorizontal: padH,
            paddingVertical: compact ? 12 : 16,
            borderBottomWidth: 1,
            borderBottomColor: colors.border,
            gap: 8,
          }}
        >
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 10,
            }}
          >
            <View style={{ flex: 1, flexDirection: "row", alignItems: "center", gap: 8, minWidth: 0 }}>
              <ProviderIcon provider={entry.provider} size={17} />
              <Text
                numberOfLines={1}
                style={{
                  flexShrink: 1,
                  color: colors.foreground,
                  fontSize: compact ? 16 : 17,
                  fontWeight: "600",
                }}
              >
                {entry.title}
              </Text>
            </View>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
              {supportsAgentChat ? (
                <View
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    borderRadius: 7,
                    borderWidth: 1,
                    borderColor: colors.border,
                    backgroundColor: colors.surface1,
                    padding: 2,
                    gap: 2,
                  }}
                >
                  {(
                    [
                      { id: "summary", label: "摘要" },
                      { id: "chat", label: "原对话" },
                    ] as const
                  ).map((opt) => {
                    const active = detailMode === opt.id;
                    return (
                      <Pressable
                        key={opt.id}
                        accessibilityRole="button"
                        accessibilityState={{ selected: active }}
                        onPress={() => setDetailMode(opt.id)}
                        style={{
                          paddingHorizontal: 8,
                          paddingVertical: 4,
                          borderRadius: 5,
                          backgroundColor: active ? colors.surface2 : "transparent",
                        }}
                      >
                        <Text
                          style={{
                            color: active ? colors.foreground : colors.foregroundMuted,
                            fontSize: 12,
                            fontWeight: active ? "600" : "500",
                          }}
                        >
                          {opt.label}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              ) : null}
              {entry.kind === "report" && !entry.archived ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="重标为未读"
                  disabled={restoring}
                  onPress={() => void handleMarkUnread(entry)}
                  style={({ pressed }) => ({
                    minHeight: 34,
                    paddingHorizontal: 10,
                    borderRadius: 8,
                    borderWidth: 1,
                    borderColor: colors.border,
                    backgroundColor: pressed ? colors.surface2 : colors.surface1,
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 5,
                    opacity: restoring ? 0.5 : 1,
                  })}
                >
                  <Icon name="RotateCcw" size={13} color={colors.foreground} />
                  <Text style={{ color: colors.foreground, fontSize: 12, fontWeight: "500" }}>
                    重标未读
                  </Text>
                </Pressable>
              ) : entry.action === "dismissed" &&
                !entry.archived &&
                (entry.kind === "structured-question" || entry.kind === "text-question") ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="恢复到待处理"
                  disabled={restoring}
                  onPress={() => void handleRestoreDismissed(entry)}
                  style={({ pressed }) => ({
                    minHeight: 34,
                    paddingHorizontal: 10,
                    borderRadius: 8,
                    borderWidth: 1,
                    borderColor: colors.border,
                    backgroundColor: pressed ? colors.surface2 : colors.surface1,
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 5,
                    opacity: restoring ? 0.5 : 1,
                  })}
                >
                  <Icon name="RotateCcw" size={13} color={colors.foreground} />
                  <Text style={{ color: colors.foreground, fontSize: 12, fontWeight: "500" }}>
                    恢复待办
                  </Text>
                </Pressable>
              ) : null}
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="打开原对话"
                onPress={() => onOpenAgent(entry.serverId, entry.agentId)}
                style={({ pressed }) => ({
                  minHeight: 34,
                  paddingHorizontal: 10,
                  borderRadius: 8,
                  borderWidth: 1,
                  borderColor: colors.border,
                  backgroundColor: pressed ? colors.surface2 : colors.surface1,
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 5,
                })}
              >
                <Icon name="ExternalLink" size={13} color={colors.foregroundMuted} />
                <Text style={{ color: colors.foreground, fontSize: 12, fontWeight: "500" }}>
                  打开对话
                </Text>
              </Pressable>
            </View>
          </View>

          <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6 }}>
            <View
              style={{
                paddingHorizontal: 7,
                paddingVertical: 2,
                borderRadius: 5,
                backgroundColor: colors.surface2,
              }}
            >
              <Text style={{ color: colors.foreground, fontSize: 11, fontWeight: "600" }}>
                {entry.projectLabel}
              </Text>
            </View>
            <View
              style={{
                paddingHorizontal: 7,
                paddingVertical: 2,
                borderRadius: 5,
                backgroundColor: colors.surface1,
                borderWidth: 1,
                borderColor: colors.border,
              }}
            >
              <Text style={{ color: colors.foregroundMuted, fontSize: 11, fontWeight: "500" }}>
                {entry.hostLabel}
              </Text>
            </View>
            <View
              style={{
                paddingHorizontal: 7,
                paddingVertical: 2,
                borderRadius: 5,
                backgroundColor: colors.surface2,
              }}
            >
              <Text
                style={{
                  color: entry.action === "dismissed" ? colors.foregroundMuted : colors.accent,
                  fontSize: 11,
                  fontWeight: "600",
                }}
              >
                {actionLabel(entry.action)}
              </Text>
            </View>
            {entry.archived ? (
              <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>· 已归档</Text>
            ) : null}
            <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>
              · {formatHandledAge(entry.handledAtMs, nowMs)}
            </Text>
          </View>
        </View>

        {detailMode === "chat" && supportsAgentChat ? (
          <LiveChatPane
            agentId={entry.agentId}
            serverId={entry.serverId}
            hostLabel={entry.hostLabel}
            theme={theme}
            compact={compact}
            hideHeader
            composerMode="none"
            placeholder="继续追问该历史会话…"
            onOpenAgent={() => onOpenAgent(entry.serverId, entry.agentId)}
          />
        ) : (
        <ScrollView
          style={{ flex: 1, minHeight: 0 }}
          contentContainerStyle={{
            paddingHorizontal: padH,
            paddingVertical: compact ? 14 : 20,
            gap: 16,
            maxWidth: 780,
            width: "100%",
            alignSelf: "center",
          }}
        >
          {displayedResponse ? (
            <View
              style={{
                borderRadius: 10,
                borderWidth: 1,
                borderColor: colors.accent,
                backgroundColor: colors.surface1,
                padding: 14,
                gap: 6,
              }}
            >
              <Text style={{ color: colors.accent, fontSize: 12, fontWeight: "600" }}>
                {entry.action === "annotated" ? "已发送批注" : "已发送回复"}
              </Text>
              <Text style={{ color: colors.foreground, fontSize: 16, lineHeight: 24 }}>
                {displayedResponse}
              </Text>
            </View>
          ) : null}

          {detailFileLinks.length > 0 ? (
            <View
              style={{
                borderRadius: 10,
                borderWidth: 1,
                borderColor: colors.border,
                backgroundColor: colors.surface1,
                paddingHorizontal: 14,
                paddingVertical: 10,
                gap: 4,
              }}
            >
              <Text style={{ color: colors.foregroundMuted, fontSize: 12, fontWeight: "600" }}>
                相关文件（点击直接预览）
              </Text>
              <FileLinksBar
                links={detailFileLinks}
                theme={theme}
                onOpenFile={(ref) => onOpenFile(entry, ref)}
              />
            </View>
          ) : null}

          <View
            style={{
              borderRadius: 10,
              borderWidth: 1,
              borderColor: colors.border,
              backgroundColor: colors.surface1,
              padding: 16,
              gap: 10,
            }}
          >
            <Text style={{ color: colors.foregroundMuted, fontSize: 13, fontWeight: "600" }}>
              {entry.kind === "report" ? "原汇报内容" : "原提问与选项"}
            </Text>
            {contentQuery.isPending && !askedMarkdown ? (
              <View style={{ paddingVertical: 20, alignItems: "center" }}>
                <Loading />
              </View>
            ) : askedMarkdown ? (
              <View style={{ alignItems: "stretch", gap: 8 }}>
                <Markdown>{askedMarkdown}</Markdown>
              </View>
            ) : (
              <Text style={{ color: colors.foregroundMuted, fontSize: 15, lineHeight: 22 }}>
                {entry.summary || "未能加载原始消息，可点击右上角「打开对话」查看完整记录。"}
              </Text>
            )}
          </View>

          {followUpMarkdown ? (
            <View
              style={{
                borderRadius: 10,
                borderWidth: 1,
                borderColor: colors.border,
                backgroundColor: colors.surface1,
                overflow: "hidden",
              }}
            >
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ expanded: followUpOpen }}
                onPress={() => setFollowUpOpen((prev) => !prev)}
                style={{
                  minHeight: 40,
                  paddingHorizontal: 16,
                  paddingVertical: 10,
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 8,
                }}
              >
                <Text style={{ color: colors.foregroundMuted, fontSize: 13, fontWeight: "600" }}>
                  收到回复后的后续答复
                </Text>
                <Icon
                  name={followUpOpen ? "ChevronUp" : "ChevronDown"}
                  size={15}
                  color={colors.foregroundMuted}
                />
              </Pressable>
              {followUpOpen ? (
                <View
                  style={{
                    paddingHorizontal: 16,
                    paddingBottom: 16,
                    paddingTop: 10,
                    borderTopWidth: 1,
                    borderTopColor: colors.border,
                    alignItems: "stretch",
                  }}
                >
                  <Markdown>{followUpMarkdown}</Markdown>
                </View>
              ) : null}
            </View>
          ) : null}
        </ScrollView>
        )}
      </View>
    );
  };

  if (compact) {
    return (
      <View style={{ flex: 1, minHeight: 0 }}>
        {entries.length > 1 ? (
          <View
            style={{
              borderBottomWidth: 1,
              borderBottomColor: colors.border,
              backgroundColor: colors.surface1,
            }}
          >
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ expanded: mobileListOpen }}
              onPress={() => setMobileListOpen((prev) => !prev)}
              style={{
                minHeight: 42,
                paddingHorizontal: 14,
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
              }}
            >
              <Text style={{ color: colors.foregroundMuted, fontSize: 13, fontWeight: "500" }}>
                历史第 {activeIndex + 1} / {entries.length} 条
              </Text>
              <Icon
                name={mobileListOpen ? "ChevronUp" : "ChevronDown"}
                size={15}
                color={colors.foregroundMuted}
              />
            </Pressable>
            {mobileListOpen ? (
              <ScrollView style={{ maxHeight: 240 }} contentContainerStyle={{ padding: 8, gap: 4 }}>
                {entries.map(renderRow)}
              </ScrollView>
            ) : null}
          </View>
        ) : null}
        {activeEntry ? renderDetail(activeEntry) : null}
      </View>
    );
  }

  return (
    <View style={{ flex: 1, minHeight: 0, flexDirection: "row" }}>
      <View
        style={{
          width: 280,
          borderRightWidth: 1,
          borderRightColor: colors.border,
          backgroundColor: colors.surface1,
        }}
      >
        <ScrollView contentContainerStyle={{ padding: 10, gap: 4 }}>
          {entries.map(renderRow)}
        </ScrollView>
      </View>
      <View style={{ flex: 1, minHeight: 0 }}>
        {activeEntry ? renderDetail(activeEntry) : null}
      </View>
    </View>
  );
}
