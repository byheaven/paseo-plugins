import type { PluginTheme } from "@getpaseo/plugin";
import { getPaseoClient, useComposers, usePaseo } from "@getpaseo/plugin/client";
import { Icon, Markdown, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Pressable, Text, TextInput, View } from "react-native";
import { appendAnnotationsToPrompt } from "../shared/chat-annotations";
import { activeQuestionFeedbackFromDraft } from "../shared/drafts";
import { isTapFromPreviousItem } from "../shared/inbox-navigation";
import { formatAnswerText } from "../shared/question-parser";
import {
  formatDiskBytes,
  formatWallClock,
  isRateLimitErrorItem,
} from "../shared/recovery-contract";
import type {
  ErrorInboxItem,
  InboxItem,
  LinkedFileRef,
  NativeQuestionInboxItem,
  ReportInboxItem,
  TextQuestionInboxItem,
} from "../shared/types";
import { useSendAnnotations } from "./annotation-bar";
import { useAnnotationSession, type AnnotationSession } from "./chat-annotation-store";
import type { DerivedHostState } from "./cross-host-store";
import { deleteLocalDraft, upsertLocalDraft, useItemDraft } from "./draft-store";
import type {
  EmbeddedCardSettledEvent,
  EmbeddedChatConnection,
} from "./embedded-chat-slot";
import { ErrorCard } from "./error-card";
import {
  errorItemPresentation,
  hasLowDiskWarning,
  resolveErrorActionFollowUp,
} from "./error-diagnostics";
import {
  acknowledgeErrorItem,
  clearOptimisticAnswered,
  dismissNativeQuestion,
  dismissTextQuestion,
  handoffErroredAgentToBotAction,
  markInboxItemAnswered,
  markReportAsRead,
  reloadAgentForNativeQuestion,
  retryErroredAgent,
  sendInboxAnswer,
} from "./inbox-data";
import {
  chatUnavailableNotice,
  InboxPaneHeader,
  isHostLiveForChat,
} from "./inbox-pane-header";
import { isAgentChatSupported, LiveChatPane } from "./live-chat-pane";
import { useLiveItemSettlement } from "./live-item-settlement";
import {
  NATIVE_TAP_INTENT_TTL_MS,
  recordLocalNativeReplyTapIntent,
  recordLocalPermissionIntent,
  recordLocalReplyIntent,
} from "./local-action-tracker";
import { PermissionCard } from "./permission-card";
import { QuestionCard } from "./question-card";
import { formatLegacyReportResidualText, migrateLegacyReportDraft } from "./report-legacy-draft";
import {
  getHostPaseoClient,
  hostSupportsAsyncOutbox,
  resolveLiveComposerOnHost,
  resolveUncertainOutboxOnHost,
} from "./rpc-bridge";
import { SecretInboxCard } from "./secret-card";
import { isChatFooterSecretCardActive } from "./secret-runtime-store";
import { GoalConfirmCardPanel } from "./goal-confirm-card";
import { isChatFooterGoalConfirmCardActive } from "./goal-confirm-store";
import { accentTextColor, typeScale } from "./theme";

export interface InboxItemPaneProps {
  readonly item: InboxItem;
  readonly screenHostId?: string;
  readonly notification?: "request" | "chat";
  readonly noticeStatus?: ReactNode;
  /** The inbox snapshot no longer lists this item; live chat verifies whether the user settled it. */
  readonly departed: boolean;
  /** Another inbox item now active for the same conversation. */
  readonly successor: InboxItem | null;
  readonly hostState: DerivedHostState | undefined;
  readonly theme: PluginTheme;
  readonly compact: boolean;
  readonly hasNext: boolean;
  readonly nowMs: number;
  readonly onOpenAgent: (item: InboxItem) => void;
  readonly onOpenFile: (item: InboxItem, ref: LinkedFileRef) => void;
  readonly onHandled: (item: InboxItem) => void;
  readonly onLiveReplied: (item: InboxItem, localAction: boolean) => void;
  readonly onLiveResolved: (item: InboxItem, localAction: boolean) => void;
  readonly onClosed: (item: InboxItem) => void;
  readonly onSuperseded: (successor: InboxItem) => void;
  readonly onBusyChange: (busy: boolean, fingerprint?: string) => void;
  readonly onSkip: (item: InboxItem) => void;
  readonly onSelectCard?: (cardId: string) => void;
}

function composerPlaceholderFor(item: InboxItem): string {
  switch (item.kind) {
    case "secret-request":
      return "请在上方凭据卡片中完成输入或授权…";
    case "goal-confirm":
      return "请在上方目标确认卡中逐条点选确认…";
    case "report":
    case "text-question":
      return "直接回复，或在上文选段批注…";
    case "structured-question":
    case "native-question":
      return "可在上方选择，或直接在此回复…";
    case "permission":
      return "可在上方审批，或直接追问细节…";
    case "error":
      return isRateLimitErrorItem(item)
        ? "输入切模或续跑说明直接发送，或点上方操作…"
        : "输入排查指示直接发送，或点上方操作…";
  }
}

function ReportLegacyDraftStrip({
  item,
  canChat,
  theme,
  compact,
}: {
  readonly item: ReportInboxItem;
  readonly canChat: boolean;
  readonly theme: PluginTheme;
  readonly compact: boolean;
}) {
  const colors = theme.colors;
  const type = typeScale(theme, compact);
  const toast = useToast();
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

  if (!legacyResidual) return null;

  const handleInsert = () => {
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

  return (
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
              onPress={handleInsert}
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
  );
}

function TextQuestionDraftRecoveryStrip({
  item,
  theme,
  compact,
}: {
  readonly item: TextQuestionInboxItem;
  readonly theme: PluginTheme;
  readonly compact: boolean;
}) {
  const colors = theme.colors;
  const type = typeScale(theme, compact);
  const toast = useToast();
  const savedDraft = useItemDraft(item.fingerprint, "question");
  const formatted = useMemo(() => {
    if (!savedDraft) return "";
    return formatAnswerText(item.questions, savedDraft.answers).trim();
  }, [item.questions, savedDraft]);

  if (!formatted) return null;

  const handleInsert = () => {
    const composer = resolveLiveComposerOnHost(item.serverId, item.agentId);
    if (!composer) {
      toast.error("当前回复框暂不可用，请稍后重试");
      return;
    }
    composer.setPrompt(appendAnnotationsToPrompt(composer.prompt, formatted));
    const hasQuestionFeedback =
      Object.keys(activeQuestionFeedbackFromDraft(savedDraft?.questionFeedback)).length > 0;
    if (hasQuestionFeedback || savedDraft?.decisionFeedback === "skip_next_time") {
      upsertLocalDraft({
        fingerprint: item.fingerprint,
        serverId: item.serverId,
        agentId: item.agentId,
        workspaceId: item.workspaceId,
        payload: {
          kind: "question",
          answers: {},
          activeIndex: 0,
          holdBeforeSend: false,
          ...(hasQuestionFeedback && savedDraft?.questionFeedback
            ? { questionFeedback: savedDraft.questionFeedback }
            : {}),
          ...(savedDraft?.decisionFeedback === "skip_next_time"
            ? { decisionFeedback: "skip_next_time" }
            : {}),
        },
        immediate: true,
      });
    } else {
      deleteLocalDraft(item.fingerprint, { serverId: item.serverId });
    }
    toast.show("已将暂存草稿填入回复框", { variant: "success" });
  };

  return (
    <View
      testID="inbox-text-question-draft-recovery"
      style={{
        paddingHorizontal: compact ? 12 : 16,
        paddingVertical: 8,
        borderBottomWidth: 1,
        borderBottomColor: colors.border,
        backgroundColor: colors.surface1,
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "space-between",
        gap: 8,
      }}
    >
      <Text numberOfLines={1} style={{ flex: 1, color: colors.foregroundMuted, fontSize: type.caption }}>
        已保留草稿：{formatted.replace(/\n+/g, " · ")}
      </Text>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
        <Pressable
          accessibilityRole="button"
          onPress={handleInsert}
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
        <Pressable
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
          <Text style={{ color: colors.foregroundMuted, fontSize: type.caption }}>清除</Text>
        </Pressable>
      </View>
    </View>
  );
}

function NativeQuestionDraftRecoveryStrip({
  item,
  busy,
  theme,
  compact,
  onSubmitDraft,
}: {
  readonly item: NativeQuestionInboxItem;
  readonly busy: boolean;
  readonly theme: PluginTheme;
  readonly compact: boolean;
  readonly onSubmitDraft: () => void;
}) {
  const colors = theme.colors;
  const type = typeScale(theme, compact);
  const savedDraft = useItemDraft(item.fingerprint, "question");
  const formatted = useMemo(() => {
    if (!savedDraft) return "";
    return formatAnswerText(item.questions, savedDraft.answers).trim();
  }, [item.questions, savedDraft]);

  if (!formatted) return null;

  return (
    <View
      testID="inbox-native-question-draft-recovery"
      style={{
        paddingHorizontal: compact ? 12 : 16,
        paddingVertical: 8,
        borderBottomWidth: 1,
        borderBottomColor: colors.border,
        backgroundColor: colors.surface1,
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "space-between",
        gap: 8,
      }}
    >
      <Text numberOfLines={2} style={{ flex: 1, color: colors.foreground, fontSize: type.caption }}>
        已保留离线草稿：{formatted.replace(/\n+/g, " · ")}
      </Text>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
        <Pressable
          testID="inbox-native-question-draft-submit"
          accessibilityRole="button"
          disabled={busy}
          onPress={onSubmitDraft}
          style={({ pressed }) => ({
            minHeight: compact ? 32 : 26,
            paddingHorizontal: 10,
            borderRadius: 6,
            backgroundColor: colors.accent,
            justifyContent: "center",
            opacity: busy ? 0.5 : pressed ? 0.85 : 1,
          })}
        >
          <Text style={{ color: colors.accentForeground, fontSize: type.caption, fontWeight: "600" }}>
            {busy ? "发送中…" : "直接提交草稿"}
          </Text>
        </Pressable>
        <Pressable
          testID="inbox-native-question-draft-discard"
          accessibilityRole="button"
          disabled={busy}
          onPress={() => deleteLocalDraft(item.fingerprint, { serverId: item.serverId })}
          style={({ pressed }) => ({
            minHeight: compact ? 32 : 26,
            paddingHorizontal: 8,
            borderRadius: 6,
            backgroundColor: pressed ? colors.surface2 : "transparent",
            justifyContent: "center",
            opacity: busy ? 0.5 : 1,
          })}
        >
          <Text style={{ color: colors.foregroundMuted, fontSize: type.caption }}>清除</Text>
        </Pressable>
      </View>
    </View>
  );
}

function DormantNativeQuestionStrip({
  item,
  busy,
  theme,
  compact,
  onWake,
}: {
  readonly item: NativeQuestionInboxItem;
  readonly busy: boolean;
  readonly theme: PluginTheme;
  readonly compact: boolean;
  readonly onWake: () => void;
}) {
  const colors = theme.colors;
  const accentText = accentTextColor(theme);
  const type = typeScale(theme, compact);
  return (
    <View
      testID="inbox-native-wake-strip"
      style={{
        paddingHorizontal: compact ? 12 : 16,
        paddingVertical: 9,
        borderBottomWidth: 1,
        borderBottomColor: colors.border,
        backgroundColor: colors.surface1,
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "space-between",
        gap: 10,
      }}
    >
      <View style={{ flex: 1, flexDirection: "row", alignItems: "center", gap: 7, minWidth: 0 }}>
        <Icon name="Clock" size={14} color={accentText} />
        <Text
          numberOfLines={2}
          style={{
            flex: 1,
            color: colors.foreground,
            fontSize: type.caption,
            lineHeight: type.lineHeight(type.caption, 1.45),
          }}
        >
          该会话处于休眠状态，唤醒后即可在对话流中直接答题
        </Text>
      </View>
      <Pressable
        testID="inbox-native-wake"
        accessibilityRole="button"
        disabled={busy}
        onPress={onWake}
        style={({ pressed }) => ({
          minHeight: compact ? 34 : 28,
          paddingHorizontal: 12,
          borderRadius: 7,
          backgroundColor: colors.accent,
          alignItems: "center",
          justifyContent: "center",
          opacity: busy ? 0.5 : pressed ? 0.85 : 1,
        })}
      >
        <Text style={{ color: colors.accentForeground, fontSize: type.caption, fontWeight: "600" }}>
          {busy ? "唤醒中…" : "唤醒会话"}
        </Text>
      </Pressable>
    </View>
  );
}

function TextQuestionUncertainStrip({
  item,
  busy,
  theme,
  compact,
  onResolved,
}: {
  readonly item: TextQuestionInboxItem;
  readonly busy: boolean;
  readonly theme: PluginTheme;
  readonly compact: boolean;
  readonly onResolved: (status: "delivered" | "queued") => void;
}) {
  const colors = theme.colors;
  const type = typeScale(theme, compact);
  const toast = useToast();
  const [resolving, setResolving] = useState(false);

  if (item.deliveryStatus !== "uncertain" || !item.deliveryAttemptId) return null;
  const outboxId = item.deliveryAttemptId;

  const handleResolve = async (action: "recheck" | "retry" | "abandon") => {
    if (busy || resolving) return;
    setResolving(true);
    try {
      const res = await resolveUncertainOutboxOnHost(item.serverId, {
        agentId: item.agentId,
        outboxId,
        action,
      });
      if (!res.ok) {
        toast.error(res.error ?? "操作失败");
      } else if (res.deliveryStatus === "delivered") {
        toast.show("已确认回复送达", { variant: "success" });
        onResolved("delivered");
      } else if (res.deliveryStatus === "queued") {
        toast.show("已重新加入投递队列", { variant: "info" });
        onResolved("queued");
      } else if (res.deliveryStatus === "abandoned") {
        toast.show("已退回修改，可重新发送", { variant: "default" });
      } else {
        toast.show("尚未在队列或对话中看到回执", { variant: "info" });
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "操作失败");
    } finally {
      setResolving(false);
    }
  };

  const disabled = busy || resolving;
  const btnHeight = compact ? 34 : 26;
  return (
    <View
      testID="inbox-text-question-uncertain-strip"
      style={{
        paddingHorizontal: compact ? 12 : 16,
        paddingVertical: 9,
        borderBottomWidth: 1,
        borderBottomColor: colors.statusWarning,
        backgroundColor: colors.surface1,
        gap: 8,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
        <Icon name="AlertTriangle" size={14} color={colors.statusWarning} />
        <Text
          style={{
            flex: 1,
            color: colors.foreground,
            fontSize: type.caption,
            lineHeight: type.lineHeight(type.caption, 1.45),
          }}
        >
          {item.deliveryError || "回复回执尚未确认，暂不自动重发。"}
        </Text>
      </View>
      <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6 }}>
        <Pressable
          testID="inbox-text-uncertain-recheck"
          accessibilityRole="button"
          disabled={disabled}
          onPress={() => void handleResolve("recheck")}
          style={({ pressed }) => ({
            minHeight: btnHeight,
            paddingHorizontal: 10,
            borderRadius: 6,
            borderWidth: 1,
            borderColor: colors.border,
            backgroundColor: pressed ? colors.surface2 : colors.surface0,
            justifyContent: "center",
            opacity: disabled ? 0.5 : 1,
          })}
        >
          <Text style={{ color: colors.foreground, fontSize: type.caption, fontWeight: "500" }}>
            核对状态
          </Text>
        </Pressable>
        <Pressable
          testID="inbox-text-uncertain-retry"
          accessibilityRole="button"
          disabled={disabled}
          onPress={() => void handleResolve("retry")}
          style={({ pressed }) => ({
            minHeight: btnHeight,
            paddingHorizontal: 10,
            borderRadius: 6,
            backgroundColor: colors.accent,
            justifyContent: "center",
            opacity: disabled ? 0.5 : pressed ? 0.85 : 1,
          })}
        >
          <Text style={{ color: colors.accentForeground, fontSize: type.caption, fontWeight: "600" }}>
            确认重发
          </Text>
        </Pressable>
        <Pressable
          testID="inbox-text-uncertain-abandon"
          accessibilityRole="button"
          disabled={disabled}
          onPress={() => void handleResolve("abandon")}
          style={({ pressed }) => ({
            minHeight: btnHeight,
            paddingHorizontal: 8,
            borderRadius: 6,
            backgroundColor: pressed ? colors.surface2 : "transparent",
            justifyContent: "center",
            opacity: disabled ? 0.5 : 1,
          })}
        >
          <Text style={{ color: colors.foregroundMuted, fontSize: type.caption }}>
            退回修改
          </Text>
        </Pressable>
      </View>
    </View>
  );
}

function tryGetLivePaseoClient(serverId: string): {
  readonly client: ReturnType<typeof getPaseoClient> | null;
  readonly disconnected: boolean;
} {
  try {
    return { client: getPaseoClient(serverId) ?? null, disconnected: false };
  } catch {
    return { client: null, disconnected: true };
  }
}

function UnsentNotesStrip({
  item,
  screenHostId,
  targetOnline,
  chatConnection,
  session,
  busy,
  theme,
  compact,
  onMarkRead,
  onAnnotationsAccepted,
}: {
  readonly item: InboxItem;
  readonly screenHostId?: string;
  readonly targetOnline: boolean;
  readonly chatConnection: EmbeddedChatConnection | null;
  readonly session: AnnotationSession;
  readonly busy: boolean;
  readonly theme: PluginTheme;
  readonly compact: boolean;
  readonly onMarkRead: () => void;
  readonly onAnnotationsAccepted?: () => void;
}) {
  const colors = theme.colors;
  const type = typeScale(theme, compact);
  const toast = useToast();
  const minHeight = compact ? 38 : 28;
  // Local hooks belong only to the Inbox screen's host; never leak them to cross-host items.
  const isLocalHost = screenHostId !== undefined && item.serverId === screenHostId;
  const localComposers = useComposers({ agentId: item.agentId });
  const localPaseo = usePaseo();
  const latestLocalComposers = useRef(localComposers);
  latestLocalComposers.current = localComposers;
  const remoteComposer = resolveLiveComposerOnHost(item.serverId, item.agentId);
  const liveClient = tryGetLivePaseoClient(item.serverId);
  const targetHostLive = targetOnline && !liveClient.disconnected;
  const resolveTargetPaseo = useCallback(() => {
    if (!targetOnline) return null;
    const current = tryGetLivePaseoClient(item.serverId);
    if (current.disconnected) return null;
    return (
      chatConnection?.paseo ??
      current.client ??
      getHostPaseoClient(item.serverId) ??
      (isLocalHost ? localPaseo : null)
    );
  }, [chatConnection, isLocalHost, item.serverId, localPaseo, targetOnline]);
  const targetPaseo = targetHostLive
    ? (chatConnection?.paseo ??
        liveClient.client ??
        getHostPaseoClient(item.serverId) ??
        (isLocalHost ? localPaseo : null))
    : null;
  const getComposer = useCallback(() => {
    if (chatConnection) return chatConnection.getComposer();
    const live = resolveLiveComposerOnHost(item.serverId, item.agentId);
    if (live) return live;
    return isLocalHost ? latestLocalComposers.current[0] : undefined;
  }, [chatConnection, isLocalHost, item.agentId, item.serverId]);
  const hasLiveComposer = chatConnection
    ? chatConnection.canSend
    : Boolean(remoteComposer ?? (isLocalHost ? localComposers[0] : undefined));
  const canSend =
    targetHostLive &&
    hasLiveComposer &&
    Boolean(targetPaseo || hostSupportsAsyncOutbox(item.serverId));
  const reportTarget =
    item.kind === "report"
      ? {
          replyAtIso: item.lastReplyAtIso,
          ...(item.cursor ? { cursor: item.cursor } : {}),
          reportTitle: item.agentTitle,
          reportSummary: item.summary,
          reportText: item.replyText,
        }
      : undefined;
  const send = useSendAnnotations(item.serverId, item.agentId, {
    paseo: targetPaseo,
    getPaseo: resolveTargetPaseo,
    getComposer,
    ...(reportTarget ? { reportTarget } : {}),
    ...(onAnnotationsAccepted ? { onAnnotationsAccepted } : {}),
  });
  const handleSendNotes = useCallback(() => {
    if (!targetOnline) {
      toast.error("目标主机当前离线，暂无法发送批注");
      return;
    }
    const current = tryGetLivePaseoClient(item.serverId);
    if (current.disconnected) {
      toast.error("目标主机当前已断开，暂无法发送批注");
      return;
    }
    const liveTarget =
      chatConnection?.paseo ??
      current.client ??
      getHostPaseoClient(item.serverId) ??
      (isLocalHost ? localPaseo : null);
    if (!liveTarget && !hostSupportsAsyncOutbox(item.serverId)) {
      toast.error("目标主机当前不可达，暂无法发送批注");
      return;
    }
    void send(session.pending);
  }, [chatConnection, isLocalHost, item.serverId, localPaseo, send, session.pending, targetOnline, toast]);
  const cannotSend = busy || session.sending || !canSend;

  return (
    <View
      testID="inbox-unsent-notes-strip"
      accessibilityLiveRegion="polite"
      style={{
        paddingLeft: compact ? 14 : 16,
        paddingRight: compact ? 8 : 12,
        paddingVertical: 6,
        borderBottomWidth: 1,
        borderBottomColor: colors.border,
        backgroundColor: colors.surface1,
        flexDirection: "row",
        flexWrap: "wrap",
        alignItems: "center",
        gap: 6,
      }}
    >
      <Text
        style={{
          flexGrow: 1,
          color: colors.foreground,
          fontSize: type.sm,
          lineHeight: type.lineHeight(type.sm, 1.4),
        }}
      >
        还有 {session.pending.length} 条批注没发送
      </Text>
      <View style={{ flexDirection: "row", gap: 6 }}>
        <Pressable
          testID="inbox-unsent-notes-mark-read"
          accessibilityRole="button"
          disabled={busy || session.sending}
          onPress={onMarkRead}
          style={({ pressed }) => ({
            minHeight,
            paddingHorizontal: 10,
            borderRadius: 8,
            backgroundColor: pressed ? colors.surface2 : "transparent",
            justifyContent: "center",
            opacity: busy ? 0.5 : 1,
          })}
        >
          <Text style={{ color: colors.foregroundMuted, fontSize: type.sm, fontWeight: "500" }}>
            不发，标为已阅
          </Text>
        </Pressable>
        <Pressable
          testID="inbox-unsent-notes-send"
          accessibilityRole="button"
          disabled={cannotSend}
          onPress={handleSendNotes}
          style={({ pressed }) => ({
            minHeight,
            paddingHorizontal: 12,
            borderRadius: 8,
            backgroundColor: colors.accent,
            justifyContent: "center",
            opacity: cannotSend ? 0.5 : pressed ? 0.85 : 1,
          })}
        >
          <Text style={{ color: colors.accentForeground, fontSize: type.sm, fontWeight: "600" }}>
            发送批注
          </Text>
        </Pressable>
      </View>
    </View>
  );
}

function ErrorDiagnosticStrip({
  item,
  theme,
  compact,
  busyAction,
  onRetry,
  onHandoff,
  onAck,
}: {
  readonly item: ErrorInboxItem;
  readonly theme: PluginTheme;
  readonly compact: boolean;
  readonly busyAction: "retry" | "handoff" | "ack" | null;
  readonly onRetry: () => void;
  readonly onHandoff: () => void;
  readonly onAck: () => void;
}) {
  const colors = theme.colors;
  const accentText = accentTextColor(theme);
  const type = typeScale(theme, compact);
  const toast = useToast();
  const [expanded, setExpanded] = useState(false);
  const legacyDraft = useItemDraft(item.fingerprint, "error");
  const legacyFollowUp = legacyDraft?.followUp?.trim() ?? "";

  useEffect(() => {
    setExpanded(false);
  }, [item.fingerprint]);

  const summary = item.retrySummary;
  const pres = errorItemPresentation(item);
  const rawChipText = pres.chipText;
  const chipText =
    rawChipText &&
    summary &&
    pres.headlineTitle.includes(`${summary.attempts}/${summary.maxAttempts}`)
      ? null
      : rawChipText;
  const hasDiskWarn = !pres.isRateLimit && hasLowDiskWarning(summary);
  const expandThreshold = compact ? 48 : 90;
  const hasExtraDetails = Boolean(
    pres.headlineDetail ||
      hasDiskWarn ||
      (summary && summary.history.length > 0) ||
      item.errorMessage.length > expandThreshold ||
      item.errorMessage.includes("\n"),
  );
  const toneColor = pres.tone === "warning" ? colors.statusWarning : colors.statusDanger;
  const disabled = busyAction !== null;
  const btnHeight = compact ? 34 : 30;

  const handleInsertLegacyFollowUp = () => {
    if (!legacyFollowUp) return;
    const composer = resolveLiveComposerOnHost(item.serverId, item.agentId);
    if (!composer) {
      toast.error("当前回复框暂不可用，点击「重试继续」仍会自动带上该指示");
      return;
    }
    composer.setPrompt(appendAnnotationsToPrompt(composer.prompt, legacyFollowUp));
    deleteLocalDraft(item.fingerprint, { serverId: item.serverId });
    toast.show("已将暂存指示填入回复框", { variant: "success" });
  };

  return (
    <View
      testID="inbox-error-strip"
      style={{
        paddingHorizontal: compact ? 12 : 16,
        paddingVertical: compact ? 10 : 11,
        borderBottomWidth: 1,
        borderBottomColor: colors.border,
        backgroundColor: colors.surface1,
        gap: 8,
      }}
    >
      <View
        style={{
          flexDirection: "row",
          alignItems: "flex-start",
          justifyContent: "space-between",
          gap: 10,
        }}
      >
        <View style={{ flex: 1, minWidth: 0, gap: 4 }}>
          <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6 }}>
            <Icon
              name={pres.iconName}
              size={15}
              color={toneColor}
            />
            <Text style={{ color: toneColor, fontSize: type.sm, fontWeight: "600", flexShrink: 1 }}>
              {pres.headlineTitle}
            </Text>
            {chipText ? (
              <View
                style={{
                  paddingHorizontal: 6,
                  paddingVertical: 1,
                  borderRadius: 5,
                  borderWidth: 1,
                  borderColor: toneColor,
                  backgroundColor: colors.surface0,
                }}
              >
                <Text style={{ color: toneColor, fontSize: type.badge, fontWeight: "600" }}>
                  {chipText}
                </Text>
              </View>
            ) : null}
          </View>

          {hasExtraDetails ? (
            <Pressable
              accessibilityRole="button"
              onPress={() => setExpanded((prev) => !prev)}
              style={{ flexDirection: "row", alignItems: "flex-start", gap: 6 }}
            >
              <Text
                numberOfLines={2}
                style={{
                  flex: 1,
                  color: colors.foreground,
                  fontSize: type.caption,
                  lineHeight: type.lineHeight(type.caption, 1.45),
                }}
              >
                {item.errorMessage}
              </Text>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 2, paddingTop: 1 }}>
                <Text style={{ color: colors.foregroundMuted, fontSize: type.badge }}>
                  {expanded ? "收起" : "详情"}
                </Text>
                <Icon
                  name={expanded ? "ChevronUp" : "ChevronDown"}
                  size={13}
                  color={colors.foregroundMuted}
                />
              </View>
            </Pressable>
          ) : (
            <View style={{ flexDirection: "row", alignItems: "flex-start" }}>
              <Text
                selectable
                numberOfLines={2}
                style={{
                  flex: 1,
                  color: colors.foreground,
                  fontSize: type.caption,
                  lineHeight: type.lineHeight(type.caption, 1.45),
                }}
              >
                {item.errorMessage}
              </Text>
            </View>
          )}
        </View>
      </View>

      {expanded ? (
        <ScrollView
          style={{
            maxHeight: compact ? 240 : 300,
            borderRadius: 8,
            borderWidth: 1,
            borderColor: colors.border,
            backgroundColor: colors.surface0,
            paddingHorizontal: 10,
            paddingVertical: 8,
          }}
          showsVerticalScrollIndicator
          contentContainerStyle={{ gap: 6, paddingBottom: 4 }}
        >
          {item.errorMessage.length > expandThreshold || item.errorMessage.includes("\n") ? (
            <Text
              selectable
              style={{
                color: colors.foreground,
                fontSize: type.caption,
                lineHeight: type.lineHeight(type.caption, 1.45),
              }}
            >
              {item.errorMessage}
            </Text>
          ) : null}
          {pres.headlineDetail ? (
            <Text style={{ color: colors.foregroundMuted, fontSize: type.caption, lineHeight: type.lineHeight(type.caption, 1.45) }}>
              {pres.headlineDetail}
            </Text>
          ) : null}
          {hasDiskWarn && typeof summary?.diskFreeBytes === "number" ? (
            <View
              style={{
                paddingHorizontal: 10,
                paddingVertical: 7,
                borderRadius: 7,
                backgroundColor: colors.surface2,
                flexDirection: "row",
                alignItems: "center",
                gap: 6,
              }}
            >
              <Icon name="HardDrive" size={13} color={colors.statusWarning} />
              <Text style={{ color: colors.statusWarning, fontSize: type.caption, flex: 1 }}>
                主机剩余空间偏低（仅剩 {formatDiskBytes(summary.diskFreeBytes)}），可能影响后续稳定运行
              </Text>
            </View>
          ) : null}
          {summary && summary.history.length > 0 ? (
            <View style={{ gap: 5 }}>
              <Text style={{ color: colors.foregroundMuted, fontSize: type.badge, fontWeight: "600" }}>
                自动重试记录（{summary.history.length} 条）
              </Text>
              {summary.history.map((entry, idx) => {
                const tsMs = Date.parse(entry.at);
                const clock = Number.isFinite(tsMs) ? formatWallClock(tsMs) : "";
                const label = entry.attempt === 0 ? "首次失败" : `第 ${entry.attempt} 次重试`;
                return (
                  <View
                    key={`${entry.attempt}-${idx}`}
                    style={{
                      paddingHorizontal: 9,
                      paddingVertical: 6,
                      borderRadius: 7,
                      backgroundColor: colors.surface1,
                      borderWidth: 1,
                      borderColor: colors.border,
                      gap: 2,
                    }}
                  >
                    <Text
                      style={{
                        color: colors.foregroundMuted,
                        fontSize: type.badge,
                        fontWeight: "600",
                        fontVariant: ["tabular-nums"],
                      }}
                    >
                      {label}
                      {clock ? ` · ${clock}` : ""}
                    </Text>
                    <Text
                      selectable
                      style={{ color: colors.foreground, fontSize: type.caption, lineHeight: type.lineHeight(type.caption, 1.45) }}
                    >
                      {entry.error}
                    </Text>
                  </View>
                );
              })}
            </View>
          ) : null}
        </ScrollView>
      ) : null}

      {legacyFollowUp ? (
        <View
          style={{
            paddingHorizontal: 9,
            paddingVertical: 6,
            borderRadius: 7,
            backgroundColor: colors.surface0,
            borderWidth: 1,
            borderColor: colors.border,
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
          }}
        >
          <Text numberOfLines={1} style={{ flex: 1, color: colors.foregroundMuted, fontSize: type.badge }}>
            重试/交办将附带暂存指示：{legacyFollowUp}
          </Text>
          <Pressable accessibilityRole="button" onPress={handleInsertLegacyFollowUp}>
            <Text style={{ color: accentText, fontSize: type.badge, fontWeight: "600" }}>
              填入回复框
            </Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            onPress={() => deleteLocalDraft(item.fingerprint, { serverId: item.serverId })}
          >
            <Text style={{ color: colors.foregroundMuted, fontSize: type.badge }}>清除</Text>
          </Pressable>
        </View>
      ) : null}

      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          flexWrap: "wrap",
          gap: 8,
        }}
      >
        <Pressable
          testID="inbox-error-ack"
          accessibilityRole="button"
          disabled={disabled}
          onPress={onAck}
          style={({ pressed }) => ({
            minHeight: btnHeight,
            paddingHorizontal: 11,
            borderRadius: 7,
            borderWidth: 1,
            borderColor: colors.border,
            backgroundColor: pressed ? colors.surface2 : colors.surface0,
            alignItems: "center",
            justifyContent: "center",
            opacity: disabled ? 0.5 : 1,
          })}
        >
          <Text style={{ color: colors.foreground, fontSize: type.caption, fontWeight: "500" }}>
            {busyAction === "ack" ? "处理中…" : "知道了"}
          </Text>
        </Pressable>

        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          {!item.isBot ? (
            <Pressable
              testID="inbox-error-handoff"
              accessibilityRole="button"
              disabled={disabled}
              onPress={onHandoff}
              style={({ pressed }) => ({
                minHeight: btnHeight,
                paddingHorizontal: 11,
                borderRadius: 7,
                borderWidth: 1,
                borderColor: colors.border,
                backgroundColor: pressed ? colors.surface2 : colors.surface0,
                flexDirection: "row",
                alignItems: "center",
                gap: 5,
                opacity: disabled ? 0.5 : 1,
              })}
            >
              <Icon name="Shuffle" size={13} color={colors.foregroundMuted} />
              <Text style={{ color: colors.foreground, fontSize: type.caption, fontWeight: "500" }}>
                {busyAction === "handoff" ? "交办中…" : "交 Bot 切模"}
              </Text>
            </Pressable>
          ) : null}
          <Pressable
            testID="inbox-error-retry"
            accessibilityRole="button"
            disabled={disabled}
            onPress={onRetry}
            style={({ pressed }) => ({
              minHeight: btnHeight,
              paddingHorizontal: 13,
              borderRadius: 7,
              backgroundColor: colors.accent,
              flexDirection: "row",
              alignItems: "center",
              gap: 5,
              opacity: disabled ? 0.5 : pressed ? 0.85 : 1,
            })}
          >
            <Icon name="RotateCw" size={13} color={colors.accentForeground} />
            <Text style={{ color: colors.accentForeground, fontSize: type.caption, fontWeight: "600" }}>
              {busyAction === "retry" ? "发送中…" : pres.isRateLimit ? "继续尝试" : "重试继续"}
            </Text>
          </Pressable>
        </View>
      </View>
    </View>
  );
}

export function InboxItemPane(props: InboxItemPaneProps) {
  const {
    item,
    screenHostId,
    departed,
    successor,
    hostState,
    theme,
    compact,
    hasNext,
    nowMs,
    onOpenAgent,
    onOpenFile,
    onHandled,
    onLiveReplied,
    onLiveResolved,
    onClosed,
    onSuperseded,
    onBusyChange,
    onSkip,
    onSelectCard,
  } = props;
  const colors = theme.colors;
  const type = typeScale(theme, compact);
  const toast = useToast();

  const [busyAction, setBusyAction] = useState<
    "mark-read" | "dismiss" | "retry" | "handoff" | "ack" | "wake" | "submit-native-draft" | null
  >(null);
  const [busyDoneSeq, setBusyDoneSeq] = useState(0);
  const [unsentWarningFp, setUnsentWarningFp] = useState<string | null>(null);
  const shownRef = useRef({ fingerprint: item.fingerprint, atMs: Date.now() });
  if (shownRef.current.fingerprint !== item.fingerprint) {
    shownRef.current = { fingerprint: item.fingerprint, atMs: Date.now() };
  }
  const [reloadedLiveFp, setReloadedLiveFp] = useState<string | null>(null);
  const [mountedChatFp, setMountedChatFp] = useState<string | null>(null);
  const chatTargetKey = `${item.serverId}:${item.agentId}`;
  const [chatConnectionEntry, setChatConnectionEntry] = useState<{
    readonly key: string;
    readonly connection: EmbeddedChatConnection | null;
  } | null>(null);
  const chatConnection =
    chatConnectionEntry?.key === chatTargetKey ? chatConnectionEntry.connection : null;
  const handleChatConnectionChange = useCallback(
    (connection: EmbeddedChatConnection | null) => {
      setChatConnectionEntry({ key: chatTargetKey, connection });
    },
    [chatTargetKey],
  );
  const [pendingEmbeddedSettlement, setPendingEmbeddedSettlement] = useState<{
    fingerprint: string;
    event: EmbeddedCardSettledEvent;
  } | null>(null);
  const busyFpRef = useRef<string | null>(null);
  const settledFpRef = useRef<string | null>(null);
  const activeFingerprintRef = useRef(item.fingerprint);
  activeFingerprintRef.current = item.fingerprint;
  const suppressComposerIntentRef = useRef(false);

  const annotations = useAnnotationSession(item.serverId, item.agentId);
  const [selectingAnnotation, setSelectingAnnotation] = useState(false);
  const deferAdvance =
    selectingAnnotation || annotations.editing !== null || annotations.pending.length > 0;
  const errorDraft = useItemDraft(item.fingerprint, "error");
  const nativeDraft = useItemDraft(item.fingerprint, "question");
  const pinnedRequest = props.notification === "request";
  const canWatch = isHostLiveForChat(item.serverId, hostState);
  const canChat = canWatch && isAgentChatSupported() && !pinnedRequest;
  const isOfflineHost = !canWatch;

  useEffect(() => {
    settledFpRef.current = null;
    suppressComposerIntentRef.current = false;
    setBusyAction(null);
    setUnsentWarningFp(null);
    setPendingEmbeddedSettlement(null);
    setMountedChatFp(canChat ? item.fingerprint : null);
  }, [item.fingerprint]);

  useEffect(() => {
    if (canChat) {
      setMountedChatFp(item.fingerprint);
    }
  }, [canChat, item.fingerprint]);

  const consumeSuppressedComposerClear = useCallback(() => {
    if (!suppressComposerIntentRef.current) return false;
    suppressComposerIntentRef.current = false;
    return true;
  }, []);

  const emitSettledOnce = useCallback((fingerprint: string, callback: () => void) => {
    if (settledFpRef.current === fingerprint) return;
    settledFpRef.current = fingerprint;
    callback();
  }, []);

  const handleGuardedLiveReplied = useCallback(
    (targetItem: InboxItem, localAction: boolean) => {
      emitSettledOnce(targetItem.fingerprint, () => onLiveReplied(targetItem, localAction));
    },
    [emitSettledOnce, onLiveReplied],
  );

  const handleGuardedLiveResolved = useCallback(
    (targetItem: InboxItem, localAction: boolean) => {
      emitSettledOnce(targetItem.fingerprint, () => onLiveResolved(targetItem, localAction));
    },
    [emitSettledOnce, onLiveResolved],
  );

  const handleGuardedClosed = useCallback(
    (targetItem: InboxItem) => {
      emitSettledOnce(targetItem.fingerprint, () => onClosed(targetItem));
    },
    [emitSettledOnce, onClosed],
  );

  useLiveItemSettlement({
    item,
    deferAdvance,
    departed,
    successor,
    canWatch,
    busyFpRef,
    busyDoneSeq,
    onReplied: handleGuardedLiveReplied,
    onResolved: handleGuardedLiveResolved,
    onClosed: handleGuardedClosed,
    onSuperseded,
  });

  const handleReportAnnotationsAccepted = useCallback(() => {
    if (item.kind !== "report") return;
    markInboxItemAnswered(item.fingerprint);
    emitSettledOnce(item.fingerprint, () => onHandled(item));
  }, [emitSettledOnce, item, onHandled]);

  const reportAnnotationTarget = useMemo(
    () =>
      item.kind === "report"
        ? {
            replyAtIso: item.lastReplyAtIso,
            ...(item.cursor ? { cursor: item.cursor } : {}),
            reportTitle: item.agentTitle,
            reportSummary: item.summary,
            reportText: item.replyText,
          }
        : undefined,
    [item],
  );

  const handleCardBusyChange = useCallback(
    (fingerprint: string, busy: boolean) => {
      if (busy) {
        busyFpRef.current = fingerprint;
      } else if (busyFpRef.current === fingerprint) {
        busyFpRef.current = null;
        if (activeFingerprintRef.current === fingerprint) {
          setBusyDoneSeq((seq) => seq + 1);
        }
      }
      onBusyChange(busy, fingerprint);
    },
    [onBusyChange],
  );

  const handleLocalComposerSubmit = useCallback(
    (text: string) => {
      recordLocalReplyIntent(item.serverId, item.agentId, { text });
    },
    [item.serverId, item.agentId],
  );

  const handleLocalPermissionAction = useCallback(() => {
    if (item.kind === "permission" || item.kind === "native-question") {
      recordLocalPermissionIntent(item.serverId, item.agentId, item.requestId);
    }
  }, [item]);

  const handleLocalNativeTap = useCallback(() => {
    const now = Date.now();
    if (item.kind === "permission" || item.kind === "native-question") {
      recordLocalPermissionIntent(
        item.serverId,
        item.agentId,
        item.requestId,
        now,
        NATIVE_TAP_INTENT_TTL_MS,
      );
    }
    if (item.kind !== "permission") {
      recordLocalNativeReplyTapIntent(item.serverId, item.agentId, now, NATIVE_TAP_INTENT_TTL_MS);
    }
  }, [item]);

  const runBusy = async (
    action: NonNullable<typeof busyAction>,
    work: () => Promise<void>,
  ) => {
    const targetItem = item;
    if (busyFpRef.current === targetItem.fingerprint) return;
    busyFpRef.current = targetItem.fingerprint;
    setBusyAction(action);
    onBusyChange(true);
    try {
      await work();
    } finally {
      if (busyFpRef.current === targetItem.fingerprint) {
        busyFpRef.current = null;
      }
      setBusyAction((prev) => (prev === action ? null : prev));
      onBusyChange(false);
      if (activeFingerprintRef.current === targetItem.fingerprint) {
        setBusyDoneSeq((seq) => seq + 1);
      }
    }
  };

  const unsentNotes = annotations.pending.length;
  useEffect(() => {
    if (unsentNotes === 0) setUnsentWarningFp(null);
  }, [unsentNotes]);
  const showUnsentWarning =
    item.kind === "report" && unsentWarningFp === item.fingerprint && unsentNotes > 0;

  const handleMarkReportRead = () => {
    if (item.kind !== "report") return;
    if (isTapFromPreviousItem(shownRef.current.atMs, Date.now())) return;
    if (unsentNotes > 0 && !showUnsentWarning) {
      setUnsentWarningFp(item.fingerprint);
      return;
    }
    void runBusy("mark-read", async () => {
      try {
        const result = await markReportAsRead(item);
        markInboxItemAnswered(item.fingerprint);
        if (result.message) toast.show(result.message, { variant: "info" });
        emitSettledOnce(item.fingerprint, () => onHandled(item));
      } catch (error) {
        clearOptimisticAnswered(item.fingerprint);
        toast.error(error instanceof Error ? error.message : "标记已阅失败");
      }
    });
  };

  const handleDismissQuestion = () => {
    if (item.kind !== "text-question" && item.kind !== "native-question") {
      return;
    }
    void runBusy("dismiss", async () => {
      try {
        if (item.kind === "native-question") {
          const outcome = await dismissNativeQuestion(item);
          if (outcome === "stale") {
            toast.show("此题已处理", { variant: "info" });
            emitSettledOnce(item.fingerprint, () => onHandled(item));
            return;
          }
        } else {
          await dismissTextQuestion(item);
        }
        toast.show("已忽略此题", { variant: "default" });
        emitSettledOnce(item.fingerprint, () => onHandled(item));
      } catch (error) {
        toast.error(error instanceof Error ? error.message : "忽略失败");
      }
    });
  };

  const handleSubmitNativeDraft = () => {
    if (item.kind !== "native-question" || !nativeDraft) return;
    void runBusy("submit-native-draft", async () => {
      try {
        const activeQfb = activeQuestionFeedbackFromDraft(nativeDraft.questionFeedback);
        const result = await sendInboxAnswer(
          item,
          nativeDraft.answers,
          Object.keys(activeQfb).length > 0 ? activeQfb : undefined,
        );
        markInboxItemAnswered(item.fingerprint);
        toast.show(
          result.status === "stale"
            ? result.message ?? "该对话已更新"
            : result.feedbackSaved === false
              ? `已发送离线草稿给 ${item.agentTitle}（标注暂未保存）`
              : `已发送离线草稿给 ${item.agentTitle}`,
          { variant: result.status === "stale" || result.feedbackSaved === false ? "info" : "success" },
        );
        emitSettledOnce(item.fingerprint, () => onHandled(item));
      } catch (error) {
        clearOptimisticAnswered(item.fingerprint);
        toast.error(error instanceof Error ? error.message : "提交草稿失败");
      }
    });
  };

  const handleWakeNativeQuestion = () => {
    if (item.kind !== "native-question") return;
    void runBusy("wake", async () => {
      try {
        const outcome = await reloadAgentForNativeQuestion(item);
        if (outcome === "stale") {
          markInboxItemAnswered(item.fingerprint);
          toast.show("该提问已被处理，已从收件箱移除", { variant: "info" });
          emitSettledOnce(item.fingerprint, () => onHandled(item));
          return;
        }
        setReloadedLiveFp(item.fingerprint);
        toast.show("会话已唤醒，可在下方直接答题", { variant: "success" });
      } catch (error) {
        toast.error(error instanceof Error ? error.message : "唤醒会话失败");
      }
    });
  };

  const clearCapturedComposerIfUnchanged = (
    serverId: string,
    agentId: string,
    captured: string | null,
  ) => {
    if (!captured) return;
    const liveComposer = resolveLiveComposerOnHost(serverId, agentId);
    if (liveComposer && liveComposer.prompt === captured) {
      suppressComposerIntentRef.current = true;
      liveComposer.setPrompt("");
    }
  };

  const handleErrorRetry = () => {
    if (item.kind !== "error") return;
    void runBusy("retry", async () => {
      const liveComposer = resolveLiveComposerOnHost(item.serverId, item.agentId);
      const followUp = resolveErrorActionFollowUp({
        composerPrompt: liveComposer?.prompt,
        legacyDraftFollowUp: errorDraft?.followUp,
      });
      try {
        const result = await retryErroredAgent(item, followUp.text, {
          clearLocalDraft: followUp.usedLegacyDraft,
        });
        if (result.status === "sent") {
          clearCapturedComposerIfUnchanged(
            item.serverId,
            item.agentId,
            followUp.capturedComposerPrompt,
          );
        }
        markInboxItemAnswered(item.fingerprint);
        toast.show(
          result.status === "stale"
            ? result.message ?? (isRateLimitErrorItem(item) ? "这条限额提醒已处理" : "这条错误已处理")
            : `已让 ${item.agentTitle} 继续执行`,
          { variant: result.status === "stale" ? "info" : "success" },
        );
        emitSettledOnce(item.fingerprint, () => onHandled(item));
      } catch (error) {
        clearOptimisticAnswered(item.fingerprint);
        toast.error(error instanceof Error ? error.message : "发送重试失败");
      }
    });
  };

  const handleErrorHandoff = () => {
    if (item.kind !== "error") return;
    void runBusy("handoff", async () => {
      const liveComposer = resolveLiveComposerOnHost(item.serverId, item.agentId);
      const followUp = resolveErrorActionFollowUp({
        composerPrompt: liveComposer?.prompt,
        legacyDraftFollowUp: errorDraft?.followUp,
      });
      try {
        const result = await handoffErroredAgentToBotAction(item, followUp.text, {
          clearLocalDraft: followUp.usedLegacyDraft,
        });
        if (result.status === "sent") {
          clearCapturedComposerIfUnchanged(
            item.serverId,
            item.agentId,
            followUp.capturedComposerPrompt,
          );
        }
        markInboxItemAnswered(item.fingerprint);
        if (result.status === "stale") {
          toast.show(result.message, { variant: "info" });
        } else {
          toast.show(`已交由 ${result.botName} 评估切模接管`, { variant: "success" });
        }
        emitSettledOnce(item.fingerprint, () => onHandled(item));
      } catch (error) {
        clearOptimisticAnswered(item.fingerprint);
        toast.error(error instanceof Error ? error.message : "交办 Bot 切模失败");
      }
    });
  };

  const handleErrorAck = () => {
    if (item.kind !== "error") return;
    void runBusy("ack", async () => {
      try {
        const result = await acknowledgeErrorItem(item);
        markInboxItemAnswered(item.fingerprint);
        toast.show(
          result.status === "stale"
            ? result.message ?? (isRateLimitErrorItem(item) ? "这条限额提醒已处理" : "这条错误已处理")
            : `已标记处理：${item.agentTitle}`,
          { variant: result.status === "stale" ? "info" : "default" },
        );
        emitSettledOnce(item.fingerprint, () => onHandled(item));
      } catch (error) {
        clearOptimisticAnswered(item.fingerprint);
        toast.error(error instanceof Error ? error.message : "操作失败");
      }
    });
  };

  const finalizeEmbeddedSettlement = useCallback(
    (targetItem: InboxItem, event: EmbeddedCardSettledEvent) => {
      emitSettledOnce(targetItem.fingerprint, () => {
        if (event.status === "stale") {
          toast.show(event.message ?? "此题已处理", { variant: "info" });
        } else if (event.status === "dismissed") {
          toast.show("已忽略此题", { variant: "default" });
        } else {
          toast.show(`已发送给 ${targetItem.agentTitle}`, { variant: "success" });
        }
        onHandled(targetItem);
      });
    },
    [emitSettledOnce, onHandled, toast],
  );

  const handleEmbeddedCardSettled = useCallback(
    (event: EmbeddedCardSettledEvent) => {
      if (event.fingerprint !== item.fingerprint) return;
      if (deferAdvance) {
        setPendingEmbeddedSettlement({ fingerprint: item.fingerprint, event });
        toast.show("卡片已处理，可以继续批注", { variant: "info" });
        return;
      }
      finalizeEmbeddedSettlement(item, event);
    },
    [finalizeEmbeddedSettlement, deferAdvance, item, toast],
  );

  useEffect(() => {
    if (
      pendingEmbeddedSettlement &&
      pendingEmbeddedSettlement.fingerprint === item.fingerprint &&
      !deferAdvance
    ) {
      const pending = pendingEmbeddedSettlement;
      setPendingEmbeddedSettlement(null);
      finalizeEmbeddedSettlement(item, pending.event);
    }
  }, [finalizeEmbeddedSettlement, deferAdvance, item, pendingEmbeddedSettlement]);

  const handleTextUncertainResolved = useCallback(() => {
    markInboxItemAnswered(item.fingerprint);
    emitSettledOnce(item.fingerprint, () => onHandled(item));
  }, [emitSettledOnce, item, onHandled]);

  // Keep the open conversation and its drafts until the settlement observer can close it.
  const settlingNotice = Boolean(props.noticeStatus && departed && canChat && canWatch);
  if (props.noticeStatus && !settlingNotice) return props.noticeStatus;

  // Older clients with AgentChat but without addChatFooterItem need the standalone secret card (Finding #12).
  const needsStandaloneSecretCard =
    (item.kind === "secret-request" && !isChatFooterSecretCardActive()) ||
    (item.kind === "goal-confirm" && !isChatFooterGoalConfirmCardActive());
  const showCard = (!canChat && item.kind !== "report") || needsStandaloneSecretCard;
  const showOrPreserveLiveChat =
    !needsStandaloneSecretCard &&
    (canChat || (!pinnedRequest && mountedChatFp === item.fingerprint && isAgentChatSupported()));

  const showDormantWakeStrip =
    canChat &&
    item.kind === "native-question" &&
    Boolean(item.requiresReloadBeforeRespond) &&
    reloadedLiveFp !== item.fingerprint;

  const actionHeight = compact ? 38 : 30;
  // Live structured-question and native-question cards already render their own
  // dismiss/close buttons directly above the composer; keep header dismiss only
  // for plain text questions and dormant native questions that cannot yet render
  // their native form.
  const showHeaderDismiss =
    (item.kind === "text-question" && item.deliveryStatus !== "uncertain") ||
    showDormantWakeStrip;
  const trailingAction =
    item.kind === "report" ? (
      <Pressable
        testID="inbox-report-mark-read"
        accessibilityRole="button"
        accessibilityLabel={hasNext ? "标为已阅并看下一条" : "标为已阅"}
        disabled={busyAction !== null}
        onPress={() => {
          if (!showUnsentWarning) handleMarkReportRead();
        }}
        style={({ pressed }) => ({
          minHeight: actionHeight,
          marginLeft: 4,
          paddingHorizontal: 12,
          borderRadius: 8,
          backgroundColor: colors.accent,
          flexDirection: "row",
          alignItems: "center",
          gap: 5,
          opacity: busyAction !== null ? 0.5 : pressed ? 0.85 : 1,
        })}
      >
        <Icon name="Check" size={13} color={colors.accentForeground} />
        <Text style={{ color: colors.accentForeground, fontSize: type.sm, fontWeight: "600" }}>
          已阅
        </Text>
      </Pressable>
    ) : showHeaderDismiss ? (
      <Pressable
        testID="inbox-question-dismiss"
        accessibilityRole="button"
        accessibilityLabel="忽略此题"
        disabled={busyAction !== null}
        onPress={handleDismissQuestion}
        style={({ pressed }) => ({
          minHeight: actionHeight,
          paddingHorizontal: 10,
          borderRadius: 8,
          backgroundColor: pressed ? colors.surface2 : "transparent",
          justifyContent: "center",
          opacity: busyAction !== null ? 0.5 : 1,
        })}
      >
        <Text style={{ color: colors.foregroundMuted, fontSize: type.sm, fontWeight: "500" }}>
          {busyAction === "dismiss" ? "处理中…" : "忽略"}
        </Text>
      </Pressable>
    ) : null;

  // Render Offline fallback and LiveChatPane under one stable root so a previously mounted
  // LiveChatPane stays at the exact same React fiber slot (hidden via display:none) across
  // transient online -> timeout/offline -> online transitions, preserving QuestionFormCard state.
  return (
    <View
      testID={
        pinnedRequest
          ? "inbox-notification-request"
          : showCard
          ? "inbox-offline-fallback-pane"
          : item.kind === "report"
            ? "inbox-report-pane"
            : "inbox-item-pane"
      }
      style={{ flex: 1, minHeight: 0, backgroundColor: colors.surface0 }}
    >
      {showCard ? (
        <View style={{ flex: 1, minHeight: 0 }}>
          {!pinnedRequest || isOfflineHost ? <View
            testID="inbox-cached-host-notice"
            style={{
              paddingHorizontal: compact ? 14 : 20,
              paddingVertical: 7,
              borderBottomWidth: 1,
              borderBottomColor: colors.border,
              backgroundColor: colors.surface1,
              flexDirection: "row",
              alignItems: "center",
              gap: 6,
            }}
          >
            <Icon name="Clock" size={13} color={colors.foregroundMuted} />
            <Text
              style={{
                color: colors.foregroundMuted,
                fontSize: type.caption,
                flex: 1,
                lineHeight: type.lineHeight(type.caption, 1.45),
              }}
            >
              {chatUnavailableNotice(item, hostState)}
            </Text>
          </View> : null}
          <View style={{ flex: 1, minHeight: 0 }}>
            {item.kind === "secret-request" ? (
              <SecretInboxCard
                item={item}
                theme={theme}
                compact={compact}
                offline={isOfflineHost}
                onHandled={(handled) =>
                  emitSettledOnce(handled.fingerprint, () => onHandled(handled))
                }
              />
            ) : item.kind === "goal-confirm" ? (
              <View style={{ padding: compact ? 10 : 16 }}>
                <GoalConfirmCardPanel
                  key={`${item.card.serverId}:${item.card.cardId}:${item.card.openedAt}`}
                  card={item.card}
                  theme={theme}
                  compact={compact}
                  onSettled={() => emitSettledOnce(item.fingerprint, () => onHandled(item))}
                />
              </View>
            ) : item.kind === "permission" ? (
              <PermissionCard
                item={item}
                theme={theme}
                compact={compact}
                hasNext={hasNext}
                offline={isOfflineHost}
                onOpenAgent={onOpenAgent}
                onHandled={(handled) =>
                  emitSettledOnce(handled.fingerprint, () => onHandled(handled))
                }
                onBusyChange={onBusyChange}
                onSkip={onSkip}
              />
            ) : item.kind === "error" ? (
              <ErrorCard
                item={item}
                theme={theme}
                compact={compact}
                hasNext={hasNext}
                offline={isOfflineHost}
                onOpenAgent={onOpenAgent}
                onHandled={(handled) =>
                  emitSettledOnce(handled.fingerprint, () => onHandled(handled))
                }
                onBusyChange={onBusyChange}
                onSkip={onSkip}
              />
            ) : (
              <QuestionCard
                item={item}
                theme={theme}
                compact={compact}
                hasNext={hasNext}
                offline={isOfflineHost}
                onOpenAgent={onOpenAgent}
                onOpenFile={(ref) => onOpenFile(item, ref)}
                onAnsweredOrStale={(handled) =>
                  emitSettledOnce(handled.fingerprint, () => onHandled(handled))
                }
                onBusyChange={onBusyChange}
                onSkip={onSkip}
              />
            )}
          </View>
        </View>
      ) : (
        <>
          <InboxPaneHeader
            item={item}
            hostState={hostState}
            theme={theme}
            compact={compact}
            hasNext={hasNext}
            nowMs={nowMs}
            busy={busyAction !== null}
            onOpenAgent={() => onOpenAgent(item)}
            onSkip={() => onSkip(item)}
            trailingAction={settlingNotice ? null : trailingAction}
          />

          {item.kind === "report" ? (
            <ReportLegacyDraftStrip item={item} canChat={canChat} theme={theme} compact={compact} />
          ) : null}

          {showUnsentWarning ? (
            <UnsentNotesStrip
              item={item}
              screenHostId={screenHostId}
              targetOnline={isHostLiveForChat(item.serverId, hostState)}
              chatConnection={chatConnection}
              session={annotations}
              busy={busyAction !== null}
              theme={theme}
              compact={compact}
              onMarkRead={handleMarkReportRead}
              onAnnotationsAccepted={
                item.kind === "report" ? handleReportAnnotationsAccepted : undefined
              }
            />
          ) : null}

          {canChat && item.kind === "text-question" ? (
            <TextQuestionUncertainStrip
              item={item}
              busy={busyAction !== null}
              theme={theme}
              compact={compact}
              onResolved={handleTextUncertainResolved}
            />
          ) : null}

          {canChat && item.kind === "text-question" ? (
            <TextQuestionDraftRecoveryStrip item={item} theme={theme} compact={compact} />
          ) : null}

          {canChat && item.kind === "native-question" ? (
            <NativeQuestionDraftRecoveryStrip
              item={item}
              busy={busyAction === "submit-native-draft"}
              theme={theme}
              compact={compact}
              onSubmitDraft={handleSubmitNativeDraft}
            />
          ) : null}

          {showDormantWakeStrip && item.kind === "native-question" ? (
            <DormantNativeQuestionStrip
              item={item}
              busy={busyAction === "wake"}
              theme={theme}
              compact={compact}
              onWake={handleWakeNativeQuestion}
            />
          ) : null}

          {canChat && item.kind === "error" ? (
            <ErrorDiagnosticStrip
              item={item}
              theme={theme}
              compact={compact}
              busyAction={
                busyAction === "retry" || busyAction === "handoff" || busyAction === "ack"
                  ? busyAction
                  : null
              }
              onRetry={handleErrorRetry}
              onHandoff={handleErrorHandoff}
              onAck={handleErrorAck}
            />
          ) : null}
        </>
      )}

      {showOrPreserveLiveChat ? (
        <View style={canChat ? { flex: 1, minHeight: 0 } : { display: "none" }}>
          <LiveChatPane
            agentId={item.agentId}
            serverId={item.serverId}
            theme={theme}
            compact={compact}
            composerMode="all"
            placeholder={composerPlaceholderFor(item)}
            preferredCardId={item.kind === "structured-question" ? item.cardId : null}
            noticeCard={
              item.kind === "structured-question"
                ? departed ? null : item.cardData
                : props.notification ? null : undefined
            }
            onSelectCard={onSelectCard}
            onAnnotationSelectionChange={setSelectingAnnotation}
            reportTarget={reportAnnotationTarget}
            onAnnotationsAccepted={
              item.kind === "report" ? handleReportAnnotationsAccepted : undefined
            }
            onCardSettled={
              item.kind === "structured-question" ? handleEmbeddedCardSettled : undefined
            }
            onCardBusyChange={
              item.kind === "structured-question" ? handleCardBusyChange : undefined
            }
            onConnectionChange={handleChatConnectionChange}
            onLocalComposerSubmit={handleLocalComposerSubmit}
            onConsumeSuppressedComposerClear={consumeSuppressedComposerClear}
            onLocalPermissionAction={handleLocalPermissionAction}
            onLocalNativeTap={handleLocalNativeTap}
            onOpenAgent={() => onOpenAgent(item)}
          />
        </View>
      ) : null}

      {!canChat && item.kind === "report" ? (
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
              {chatUnavailableNotice(item, hostState)}
            </Text>
          </View>
        </View>
      ) : null}
    </View>
  );
}
