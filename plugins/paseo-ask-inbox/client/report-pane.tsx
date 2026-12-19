import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, Markdown, ProviderIcon, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useRef, useState } from "react";
import { Pressable, Text, TextInput, View } from "react-native";
import { appendAnnotationsToPrompt } from "../shared/chat-annotations";
import type { InboxItem, ReportInboxItem } from "../shared/types";
import { useAnnotationSession } from "./chat-annotation-store";
import type { DerivedHostState } from "./cross-host-store";
import { deleteLocalDraft, upsertLocalDraft, useItemDraft } from "./draft-store";
import {
  clearOptimisticAnswered,
  hasHostClient,
  markInboxItemAnswered,
  markReportAsRead,
  settleReportIfReplied,
  watchReportConversation,
} from "./inbox-data";
import { isAgentChatSupported, LiveChatPane } from "./live-chat-pane";
import { formatLegacyReportResidualText, migrateLegacyReportDraft } from "./report-legacy-draft";
import { resolveLiveComposerOnHost } from "./rpc-bridge";
import { formatShortWait, typeScale } from "./theme";

const SETTLE_RETRY_MS = 3_000;

export interface ReportPaneProps {
  item: ReportInboxItem;
  /** The inbox no longer lists this report; only its conversation can tell why. */
  departed: boolean;
  /** What the inbox now lists for the same conversation. */
  successor: InboxItem | null;
  hostState: DerivedHostState | undefined;
  theme: PluginTheme;
  compact: boolean;
  hasNext: boolean;
  nowMs: number;
  onOpenAgent: () => void;
  onHandled: (item: ReportInboxItem) => void;
  onReplied: (item: ReportInboxItem) => void;
  onClosed: (item: ReportInboxItem) => void;
  onSuperseded: (successor: InboxItem) => void;
  onSkip: (item: ReportInboxItem) => void;
}

/**
 * Watches the report's conversation for a confirmed human reply or external closure. Any new turn
 * removes the report from the snapshot, so the pane stays put until the timeline confirms whether
 * the user replied, and while unsent annotation drafts remain.
 */
function useReportSettlement({
  item,
  departed,
  successor,
  canWatch,
  markingFpRef,
  markingDoneSeq,
  onReplied,
  onClosed,
  onSuperseded,
}: Pick<
  ReportPaneProps,
  "item" | "departed" | "successor" | "onReplied" | "onClosed" | "onSuperseded"
> & {
  canWatch: boolean;
  markingFpRef: { readonly current: string | null };
  markingDoneSeq: number;
}): void {
  const hasUnsentNotes = useAnnotationSession(item.serverId, item.agentId).pending.length > 0;
  const [verdict, setVerdict] = useState<{
    fingerprint: string;
    replied: boolean;
    gen: number;
  } | null>(null);
  const callbacks = useRef({ onReplied, onClosed, onSuperseded });
  callbacks.current = { onReplied, onClosed, onSuperseded };
  const departedRef = useRef(departed);
  departedRef.current = departed;
  const requiredGenRef = useRef(0);
  const checkSeqRef = useRef(0);
  const checkTriggerRef = useRef<((force?: boolean) => void) | null>(null);
  const pendingWhileMarkingRef = useRef(false);

  useEffect(() => {
    requiredGenRef.current += 1;
    pendingWhileMarkingRef.current = false;
    setVerdict(null);
  }, [item.fingerprint]);

  useEffect(() => {
    if (!canWatch) return;
    let live = true;
    let checking = false;
    let recheck = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const isMarkingThis = () => markingFpRef.current === item.fingerprint;

    const check = async () => {
      if (isMarkingThis()) {
        pendingWhileMarkingRef.current = true;
        return;
      }
      if (checking) {
        recheck = true;
        return;
      }
      checking = true;
      const startedGen = ++checkSeqRef.current;
      const outcome = await settleReportIfReplied(item).catch(() => null);
      checking = false;
      if (!live) return;
      if (isMarkingThis()) {
        pendingWhileMarkingRef.current = true;
        return;
      }
      if (outcome === "closed") {
        if (startedGen >= requiredGenRef.current) {
          callbacks.current.onClosed(item);
        }
      } else if (outcome) {
        if (startedGen >= requiredGenRef.current || outcome === "replied") {
          setVerdict({
            fingerprint: item.fingerprint,
            replied: outcome === "replied",
            gen: startedGen,
          });
        }
      } else if (departedRef.current) {
        retry ??= setTimeout(() => {
          retry = undefined;
          void check();
        }, SETTLE_RETRY_MS);
      }
      if (recheck) {
        recheck = false;
        void check();
      }
    };
    checkTriggerRef.current = () => {
      void check();
    };
    const stopWatching = watchReportConversation(item, () => void check());
    return () => {
      live = false;
      checkTriggerRef.current = null;
      clearTimeout(retry);
      stopWatching();
    };
  }, [canWatch, item.fingerprint, markingFpRef]);

  useEffect(() => {
    if (!departed) return;
    // Invalidate any pre-departure "open" verdict before probing why the report left the snapshot.
    requiredGenRef.current = checkSeqRef.current + 1;
    setVerdict((prev) => (prev && prev.replied ? prev : null));
    if (canWatch) checkTriggerRef.current?.(true);
  }, [canWatch, departed, item.fingerprint]);

  useEffect(() => {
    if (markingDoneSeq === 0 || !canWatch) return;
    if (pendingWhileMarkingRef.current || departedRef.current) {
      pendingWhileMarkingRef.current = false;
      checkTriggerRef.current?.(true);
    }
  }, [markingDoneSeq, canWatch]);

  useEffect(() => {
    if (!verdict || verdict.fingerprint !== item.fingerprint) return;
    if (verdict.replied) {
      if (!hasUnsentNotes) callbacks.current.onReplied(item);
    } else if (departed && successor && verdict.gen >= requiredGenRef.current) {
      callbacks.current.onSuperseded(successor);
    }
  }, [departed, verdict, hasUnsentNotes, item.fingerprint, successor?.fingerprint]);
}

function isHostLiveForReport(
  item: ReportInboxItem,
  hostState: DerivedHostState | undefined,
): boolean {
  if (!hasHostClient(item.serverId)) return false;
  if (!hostState) return true;
  if (hostState.status !== "online") return false;
  if (hostState.phase === "failed" || hostState.phase === "timeout") return false;
  return hostState.canMutate;
}

/** A live chat rides out a brief reconnect; offline, failed, or timed-out hosts degrade to cache. */
function useCanChat(item: ReportInboxItem, hostState: DerivedHostState | undefined): boolean {
  const agentKey = `${item.serverId}:${item.agentId}`;
  const live = isHostLiveForReport(item, hostState);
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

function unavailableNotice(item: ReportInboxItem, hostState: DerivedHostState | undefined): string {
  const label = hostState?.label || item.hostLabel;
  if (!isAgentChatSupported()) {
    return "当前客户端不支持内嵌对话，可打开原对话回复";
  }
  if (!hostState) {
    return `${label} 暂不可达，恢复连接后可回复`;
  }
  if (hostState.status === "connecting" || hostState.status === "idle") {
    return hostState.phase === "timeout"
      ? `${label} 连接超时，恢复连接后可回复`
      : `正在连接 ${label}，连上后可回复`;
  }
  if (hostState.status === "online") {
    return `${label} 连接中断，恢复连接后可回复`;
  }
  return `${label} 离线，主机上线后可回复`;
}

export function ReportPane(props: ReportPaneProps) {
  const { item, hostState, theme, compact, hasNext, nowMs, onOpenAgent, onHandled, onSkip } = props;
  const colors = theme.colors;
  const type = typeScale(theme, compact);
  const toast = useToast();
  const [markingFp, setMarkingFp] = useState<string | null>(null);
  const [markingDoneSeq, setMarkingDoneSeq] = useState(0);
  const markingFpRef = useRef<string | null>(null);
  const activeFingerprintRef = useRef(item.fingerprint);
  activeFingerprintRef.current = item.fingerprint;

  const marking = markingFp === item.fingerprint;
  const canChat = useCanChat(item, hostState);
  const canWatch = isHostLiveForReport(item, hostState);
  useReportSettlement({ ...props, canWatch, markingFpRef, markingDoneSeq });

  const legacyDraft = useItemDraft(item.fingerprint, "report");
  useEffect(() => {
    if (!legacyDraft) return;
    const { migratedCount } = migrateLegacyReportDraft(item);
    if (migratedCount > 0) {
      toast.show(`已恢复 ${migratedCount} 条旧版汇报批注`, { variant: "info" });
    }
  }, [item.fingerprint, legacyDraft, toast]);

  const legacyResidual = useMemo(
    () => formatLegacyReportResidualText(legacyDraft, item),
    [legacyDraft, item],
  );
  const [recoveryText, setRecoveryText] = useState(legacyResidual);
  useEffect(() => {
    setRecoveryText(legacyResidual);
  }, [item.fingerprint, legacyResidual]);

  const handleInsertLegacyRecovery = () => {
    const text = recoveryText.trim();
    if (!text) {
      deleteLocalDraft(item.fingerprint, { serverId: item.serverId });
      return;
    }
    const composer = resolveLiveComposerOnHost(item.serverId, item.agentId);
    if (!composer) {
      toast.error("当前回复框暂不可用，请先复制内容或等待连接恢复");
      return;
    }
    composer.setPrompt(appendAnnotationsToPrompt(composer.prompt, text));
    deleteLocalDraft(item.fingerprint, { serverId: item.serverId });
    toast.show("已填入回复框并清理旧草稿", { variant: "success" });
  };

  const handleMarkRead = async () => {
    const targetItem = item;
    if (markingFpRef.current === targetItem.fingerprint) return;
    markingFpRef.current = targetItem.fingerprint;
    setMarkingFp(targetItem.fingerprint);
    try {
      const result = await markReportAsRead(targetItem);
      markInboxItemAnswered(targetItem.fingerprint);
      if (result.message) toast.show(result.message, { variant: "info" });
      onHandled(targetItem);
    } catch (error) {
      clearOptimisticAnswered(targetItem.fingerprint);
      toast.error(error instanceof Error ? error.message : "标记已阅失败");
    } finally {
      if (markingFpRef.current === targetItem.fingerprint) {
        markingFpRef.current = null;
      }
      setMarkingFp((prev) => (prev === targetItem.fingerprint ? null : prev));
      if (activeFingerprintRef.current === targetItem.fingerprint) {
        setMarkingDoneSeq((seq) => seq + 1);
      }
    }
  };

  const meta = [
    ...(compact ? [] : [item.projectLabel]),
    hostState?.label || item.hostLabel,
    ...(item.askedAt > 0 ? [formatShortWait(item.askedAt, nowMs)] : []),
  ].join(" · ");
  const actionHeight = compact ? 38 : 30;

  return (
    <View testID="inbox-report-pane" style={{ flex: 1, minHeight: 0, backgroundColor: colors.surface0 }}>
      <View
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
        <ProviderIcon provider={item.provider} size={compact ? 17 : 15} />
        <View
          style={{
            flex: 1,
            minWidth: 0,
            flexDirection: compact ? "column" : "row",
            alignItems: compact ? "stretch" : "baseline",
            gap: compact ? 1 : 8,
          }}
        >
          <Text
            numberOfLines={1}
            style={{ flexShrink: 1, color: colors.foreground, fontSize: type.base, fontWeight: "600" }}
          >
            {item.agentTitle}
          </Text>
          <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: type.caption }}>
            {meta}
          </Text>
        </View>

        <View style={{ flexDirection: "row", alignItems: "center", gap: compact ? 2 : 4 }}>
          <Pressable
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
              testID="inbox-report-skip"
              accessibilityRole="button"
              accessibilityLabel="跳过到下一条"
              disabled={marking}
              onPress={() => onSkip(item)}
              style={({ pressed }) => ({
                minHeight: actionHeight,
                paddingHorizontal: 10,
                borderRadius: 8,
                backgroundColor: pressed ? colors.surface2 : "transparent",
                justifyContent: "center",
              })}
            >
              <Text style={{ color: colors.foregroundMuted, fontSize: type.sm, fontWeight: "500" }}>
                跳过
              </Text>
            </Pressable>
          ) : null}
          <Pressable
            testID="inbox-report-mark-read"
            accessibilityRole="button"
            accessibilityLabel={hasNext ? "标为已阅并看下一条" : "标为已阅"}
            disabled={marking}
            onPress={() => void handleMarkRead()}
            style={({ pressed }) => ({
              minHeight: actionHeight,
              marginLeft: 4,
              paddingHorizontal: 12,
              borderRadius: 8,
              backgroundColor: colors.accent,
              flexDirection: "row",
              alignItems: "center",
              gap: 5,
              opacity: marking ? 0.5 : pressed ? 0.85 : 1,
            })}
          >
            <Icon name="Check" size={13} color={colors.accentForeground} />
            <Text style={{ color: colors.accentForeground, fontSize: type.sm, fontWeight: "600" }}>
              已阅
            </Text>
          </Pressable>
        </View>
      </View>

      {legacyResidual ? (
        <View
          testID="inbox-report-legacy-draft"
          style={{
            paddingHorizontal: compact ? 12 : 16,
            paddingVertical: 10,
            borderBottomWidth: 1,
            borderBottomColor: colors.border,
            backgroundColor: colors.surface1,
            gap: 8,
          }}
        >
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
            <Text style={{ color: colors.foreground, fontSize: type.caption, fontWeight: "600" }}>
              已保留旧版汇报补充说明（可编辑）
            </Text>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
              {canChat ? (
                <Pressable
                  testID="inbox-report-legacy-insert"
                  accessibilityRole="button"
                  onPress={handleInsertLegacyRecovery}
                  style={({ pressed }) => ({
                    minHeight: 26,
                    paddingHorizontal: 10,
                    borderRadius: 6,
                    backgroundColor: colors.accent,
                    justifyContent: "center",
                    opacity: pressed ? 0.85 : 1,
                  })}
                >
                  <Text style={{ color: colors.accentForeground, fontSize: type.caption, fontWeight: "600" }}>
                    填入回复框
                  </Text>
                </Pressable>
              ) : null}
              <Pressable
                testID="inbox-report-legacy-discard"
                accessibilityRole="button"
                onPress={() => deleteLocalDraft(item.fingerprint, { serverId: item.serverId })}
                style={({ pressed }) => ({
                  minHeight: 26,
                  paddingHorizontal: 8,
                  borderRadius: 6,
                  backgroundColor: pressed ? colors.surface2 : "transparent",
                  justifyContent: "center",
                })}
              >
                <Text style={{ color: colors.foregroundMuted, fontSize: type.caption }}>
                  清除旧草稿
                </Text>
              </Pressable>
            </View>
          </View>
          <TextInput
            value={recoveryText}
            onChangeText={(nextText) => {
              setRecoveryText(nextText);
              if (legacyDraft) {
                upsertLocalDraft({
                  fingerprint: item.fingerprint,
                  serverId: item.serverId,
                  agentId: item.agentId,
                  workspaceId: item.workspaceId,
                  payload: { ...legacyDraft, generalNote: nextText, annotations: {} },
                });
              }
            }}
            multiline
            style={{
              minHeight: 44,
              maxHeight: 110,
              paddingHorizontal: 10,
              paddingVertical: 6,
              borderRadius: 8,
              borderWidth: 1,
              borderColor: colors.border,
              backgroundColor: colors.surface0,
              color: colors.foreground,
              fontSize: type.sm,
            }}
          />
        </View>
      ) : null}

      {canChat ? (
        <LiveChatPane
          agentId={item.agentId}
          serverId={item.serverId}
          hostLabel={item.hostLabel}
          theme={theme}
          compact={compact}
          hideHeader
          composerMode="all"
          placeholder="直接回复，或在上文选段批注…"
          onOpenAgent={onOpenAgent}
        />
      ) : (
        <View testID="inbox-report-cached" style={{ flex: 1, minHeight: 0 }}>
          <ScrollView
            key={item.fingerprint}
            style={{ flex: 1, minHeight: 0 }}
            contentContainerStyle={{
              width: "100%",
              maxWidth: 780,
              alignSelf: "center",
              paddingHorizontal: compact ? 16 : 24,
              paddingVertical: compact ? 14 : 20,
            }}
          >
            <Markdown>{item.replyText}</Markdown>
          </ScrollView>
          <View
            style={{
              paddingHorizontal: compact ? 14 : 20,
              paddingVertical: 10,
              borderTopWidth: 1,
              borderTopColor: colors.border,
              backgroundColor: colors.surface1,
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "center",
              gap: 6,
            }}
          >
            <Icon name="Clock" size={13} color={colors.foregroundMuted} />
            <Text
              style={{
                flexShrink: 1,
                color: colors.foregroundMuted,
                fontSize: type.caption,
                lineHeight: type.lineHeight(type.caption, 1.45),
              }}
            >
              {unavailableNotice(item, hostState)}
            </Text>
          </View>
        </View>
      )}
    </View>
  );
}
