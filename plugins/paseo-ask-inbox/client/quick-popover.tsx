import type { PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { Icon, useToast } from "@getpaseo/plugin/client/ui";
import { useRef, useState, type ReactNode } from "react";
import { Pressable, Text, View } from "react-native";
import { cardOpenedAt } from "../shared/ask-card";
import type { DecisionFeedbackValue } from "../shared/decision-feedback";
import { answerFor, hasAnswer, isSkipped } from "../shared/question-deck";
import { formatQuestionHeading, stripOptionLetterPrefix } from "../shared/question-prefix";
import { isRateLimitErrorItem } from "../shared/recovery-contract";
import {
  ASK_INBOX_SCREEN_ID,
  type ErrorInboxItem,
  type InboxAnswerDraft,
  type InboxItem,
  type PermissionInboxItem,
  type QuestionInboxItem,
  type ReportInboxItem,
} from "../shared/types";
import {
  acknowledgeErrorItem,
  clearOptimisticAnswered,
  dismissNativeQuestion,
  dismissStructuredQuestion,
  dismissTextQuestion,
  markInboxItemAnswered,
  markReportAsRead,
  respondPermissionApproval,
  retryErroredAgent,
  sendInboxAnswer,
} from "./inbox-data";
import { DecisionFeedbackButton } from "./decision-feedback-button";
import {
  useHostDecisionFeedbackSupported,
  useHostPerQuestionFeedbackSupported,
} from "./decision-feedback-store";
import { upsertLocalDraft, useItemDraft } from "./draft-store";
import { HoverPreviewSurface, type InboxPreview } from "./hover-preview";
import { QuestionAnswerInput } from "./question-answer-input";
import { isHostSpinOffTopicExplicitlyUnsupported, resolveUncertainOutboxOnHost } from "./rpc-bridge";
import { SecretRequestCard } from "./secret-card";
import { GoalConfirmCardPanel } from "./goal-confirm-card";
import { useAgentSecretState } from "./secret-runtime-store";
import { SpinOffToggleRow } from "./spin-off-toggle";
import { onFirstPress, useQuestionDeck } from "./use-question-deck";
import { doublePressStyle, maximumPreviewHeight } from "./web";
import { typeScale } from "./theme";

interface QuickPreviewProps extends Pick<PluginSidebarItemProps, "theme" | "openScreen"> {
  preview: InboxPreview;
}

export function QuickInboxPopover(props: QuickPreviewProps) {
  const activeFingerprint = props.preview.target?.fingerprint;
  const activeIndex = activeFingerprint
    ? props.preview.items.findIndex((item) => item.fingerprint === activeFingerprint)
    : -1;
  const activeItem = props.preview.target?.submitting ?? props.preview.items[activeIndex];

  return (
    <HoverPreviewSurface preview={props.preview} theme={props.theme}>
      {activeItem ? (
        <QuickPreviewItem
          key={activeItem.fingerprint}
          {...props}
          currentItem={activeItem}
          itemIndex={activeIndex}
        />
      ) : null}
    </HoverPreviewSurface>
  );
}

function QuickPreviewBody({ deck, children }: { deck: boolean; children: ReactNode }) {
  const [minHeight, setMinHeight] = useState(0);
  return (
    <View
      onLayout={deck ? ({ nativeEvent }) => {
        const height = Math.min(maximumPreviewHeight, Math.ceil(nativeEvent.layout.height));
        setMinHeight((previous) => Math.max(previous, height));
      } : undefined}
      style={{ padding: 12, gap: 10, minHeight: deck ? minHeight : undefined }}
    >
      {children}
    </View>
  );
}

function QuickPreviewItem({
  currentItem,
  itemIndex,
  theme,
  openScreen,
  preview,
}: QuickPreviewProps & { currentItem: InboxItem; itemIndex: number }) {
  const colors = theme.colors;
  const type = typeScale(theme);
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [resolvingUncertain, setResolvingUncertain] = useState(false);
  const busyRef = useRef(false);
  const sending = Boolean(preview.target?.submitting);
  const isUncertainTextQuestion =
    currentItem.kind === "text-question" &&
    currentItem.deliveryStatus === "uncertain" &&
    Boolean(currentItem.deliveryAttemptId);
  const questionLocked = busy || isUncertainTextQuestion || resolvingUncertain;

  const openFullInbox = () => {
    preview.close();
    openScreen({
      screenId: ASK_INBOX_SCREEN_ID,
      params: {
        serverId: currentItem.serverId,
        agentId: currentItem.agentId,
        fingerprint: currentItem.fingerprint,
        focusAt: String(Date.now()),
      },
    });
  };

  const handleAnswerSubmit = async (
    item: QuestionInboxItem,
    targetDraft: InboxAnswerDraft,
    questionFeedback?: Record<string, DecisionFeedbackValue>,
    dispatchSpinOff?: boolean,
  ) => {
    if (
      busyRef.current ||
      resolvingUncertain ||
      (item.kind === "text-question" && item.deliveryStatus === "uncertain")
    ) {
      return;
    }
    busyRef.current = true;
    setBusy(true);
    preview.submitting(item);
    const requestSpinOff = Boolean(
      dispatchSpinOff &&
        item.kind === "structured-question" &&
        item.cardData.spinOffTopic &&
        !isHostSpinOffTopicExplicitlyUnsupported(item.serverId),
    );
    try {
      const result = await sendInboxAnswer(
        item,
        targetDraft,
        questionFeedback,
        requestSpinOff,
      );
      markInboxItemAnswered(item.fingerprint);
      const isInfo =
        result.status === "stale" ||
        result.feedbackSaved === false ||
        result.spinOffUnsupported ||
        result.spinOffStatus === "failed";
      toast.show(
        result.status === "stale"
          ? result.message ?? "该对话已更新"
          : result.feedbackSaved === false
            ? `已发送给 ${item.agentTitle}（标注暂未保存）`
            : result.spinOffUnsupported
              ? `已发送给 ${item.agentTitle}（当前主机暂不支持自动交办延伸议题）`
              : result.spinOffStatus === "failed"
                ? `已发送给 ${item.agentTitle}（延伸议题未交办成功，可在卡片上重试）`
                : result.spinOffStatus === "sent"
                  ? `已发送给 ${item.agentTitle}，延伸议题已交办 ${result.spinOffBotName || "项目协调者"}`
                  : result.spinOffStatus === "pending"
                    ? `已发送给 ${item.agentTitle}，延伸议题将同步交办`
                    : `已发送给 ${item.agentTitle}`,
        { variant: isInfo ? "info" : "success" },
      );
      preview.finish(item, true);
    } catch (error) {
      preview.finish(item, false);
      clearOptimisticAnswered(item.fingerprint);
      toast.error(error instanceof Error ? error.message : "发送失败");
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const handleDismissQuestion = async (item: QuestionInboxItem) => {
    if (
      busyRef.current ||
      resolvingUncertain ||
      (item.kind === "text-question" && item.deliveryStatus === "uncertain")
    ) {
      return;
    }
    busyRef.current = true;
    setBusy(true);
    try {
      if (item.kind === "native-question") {
        if ((await dismissNativeQuestion(item)) === "stale") {
          toast.show("此题已处理", { variant: "info" });
          return;
        }
      } else if (item.kind === "structured-question") {
        if ((await dismissStructuredQuestion(item)) === "stale") {
          toast.show("此题已处理", { variant: "info" });
          return;
        }
      } else {
        await dismissTextQuestion(item);
      }
      toast.show(`已忽略：${item.agentTitle}`, { variant: "default" });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "忽略失败");
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const handleMarkReportRead = async (item: ReportInboxItem) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    try {
      const result = await markReportAsRead(item);
      markInboxItemAnswered(item.fingerprint);
      toast.show(
        result.status === "stale" || result.status === "queued"
          ? result.message ?? "该汇报已处理"
          : `已阅：${item.agentTitle}`,
        { variant: result.status === "stale" || result.status === "queued" ? "info" : "default" },
      );
    } catch (error) {
      clearOptimisticAnswered(item.fingerprint);
      toast.error(error instanceof Error ? error.message : "标记已读失败");
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const handlePermissionDecision = async (
    item: PermissionInboxItem,
    behavior: "allow" | "deny",
    decisionFeedback?: DecisionFeedbackValue,
  ) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    try {
      const result = await respondPermissionApproval(item, behavior, undefined, decisionFeedback);
      markInboxItemAnswered(item.fingerprint);
      toast.show(
        result.status === "stale"
          ? result.message ?? "该审批已处理"
          : result.feedbackSaved === false
            ? `${behavior === "allow" ? "已允许" : "已拒绝"} ${item.agentTitle}（标注暂未保存）`
            : behavior === "allow"
              ? `已允许 ${item.agentTitle}`
              : `已拒绝 ${item.agentTitle}`,
        { variant: result.status === "stale" || result.feedbackSaved === false ? "info" : "success" },
      );
    } catch (error) {
      clearOptimisticAnswered(item.fingerprint);
      toast.error(error instanceof Error ? error.message : "提交审批失败");
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const handleErrorAction = async (item: ErrorInboxItem, retry: boolean) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    const rateLimited = isRateLimitErrorItem(item);
    try {
      const result = retry ? await retryErroredAgent(item) : await acknowledgeErrorItem(item);
      markInboxItemAnswered(item.fingerprint);
      toast.show(
        result.status === "stale"
          ? result.message ?? (rateLimited ? "这条限额提醒已处理" : "这条错误已处理")
          : retry
            ? `已让 ${item.agentTitle} 继续执行`
            : rateLimited
              ? `已确认额度受限：${item.agentTitle}`
              : `已忽略出错：${item.agentTitle}`,
        { variant: result.status === "stale" ? "info" : retry ? "success" : "default" },
      );
    } catch (error) {
      clearOptimisticAnswered(item.fingerprint);
      toast.error(error instanceof Error ? error.message : "操作失败");
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const secretState = useAgentSecretState(currentItem.serverId, currentItem.agentId);
  const feedbackSupported = useHostDecisionFeedbackSupported(currentItem.serverId);
  const perQuestionFeedbackSupported = useHostPerQuestionFeedbackSupported(currentItem.serverId);
  const permissionDraft = useItemDraft(currentItem.fingerprint, "permission");
  const permissionFeedback = permissionDraft?.decisionFeedback;
  const togglePermissionFeedback = () => {
    if (busy || currentItem.kind !== "permission") return;
    const nextFeedback: DecisionFeedbackValue | undefined =
      permissionFeedback === "skip_next_time" ? undefined : "skip_next_time";
    upsertLocalDraft({
      fingerprint: currentItem.fingerprint,
      serverId: currentItem.serverId,
      agentId: currentItem.agentId,
      workspaceId: currentItem.workspaceId,
      payload: {
        kind: "permission",
        denyReason: permissionDraft?.denyReason ?? "",
        ...(nextFeedback ? { decisionFeedback: nextFeedback } : {}),
      },
      immediate: true,
    });
  };
  const handleResolveUncertain = async (action: "recheck" | "retry" | "abandon") => {
    if (
      busyRef.current ||
      resolvingUncertain ||
      currentItem.kind !== "text-question" ||
      !currentItem.deliveryAttemptId
    ) {
      return;
    }
    setResolvingUncertain(true);
    try {
      const res = await resolveUncertainOutboxOnHost(currentItem.serverId, {
        agentId: currentItem.agentId,
        outboxId: currentItem.deliveryAttemptId,
        action,
      });
      if (!res.ok) {
        toast.error(res.error ?? "操作失败");
      } else if (res.deliveryStatus === "delivered") {
        markInboxItemAnswered(currentItem.fingerprint);
        toast.show("已确认回复送达", { variant: "success" });
        preview.finish(currentItem, true);
      } else if (res.deliveryStatus === "queued") {
        markInboxItemAnswered(currentItem.fingerprint);
        toast.show("已重新加入投递队列", { variant: "info" });
        preview.finish(currentItem, true);
      } else if (res.deliveryStatus === "abandoned") {
        toast.show("已退回修改，可重新发送", { variant: "default" });
      } else {
        toast.show("尚未在队列或对话中看到回执", { variant: "info" });
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "操作失败");
    } finally {
      setResolvingUncertain(false);
    }
  };

  const questions = "questions" in currentItem ? currentItem.questions : [];
  const deck = useQuestionDeck(
    {
      fingerprint: currentItem.fingerprint,
      serverId: currentItem.serverId,
      agentId: currentItem.agentId,
      workspaceId: currentItem.workspaceId,
      ...(currentItem.kind === "structured-question"
        ? { openedAt: cardOpenedAt(currentItem.cardData) }
        : {}),
    },
    questions,
    busy || resolvingUncertain,
    (draft, questionFeedback, dispatchSpinOff) => {
      if ("questions" in currentItem) {
        void handleAnswerSubmit(currentItem, draft, questionFeedback, dispatchSpinOff);
      }
    },
    undefined,
    { draftOnly: isUncertainTextQuestion || resolvingUncertain },
  );
  const question = questions[deck.index];
  const spinOffTopic =
    currentItem.kind === "structured-question" ? currentItem.cardData.spinOffTopic : undefined;
  const showSpinOffToggle = Boolean(
    spinOffTopic && !isHostSpinOffTopicExplicitlyUnsupported(currentItem.serverId),
  );

  return (
    <QuickPreviewBody deck={questions.length > 1}>
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
        }}
      >
        <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
          <Text
            numberOfLines={1}
            style={{ color: colors.foreground, fontSize: type.base, fontWeight: "600" }}
          >
            {currentItem.agentTitle}
          </Text>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
            <Text style={{ color: colors.accent, fontSize: type.badge, fontWeight: "600" }}>
              {currentItem.projectLabel}
            </Text>
            <Text style={{ color: colors.foregroundMuted, fontSize: type.badge}}>
              · {currentItem.hostLabel}
            </Text>
            <Text style={{ color: colors.foregroundMuted, fontSize: type.badge}}>
              ·{" "}
              {currentItem.kind === "secret-request"
                ? "凭据"
                : currentItem.kind === "goal-confirm"
                  ? "目标确认"
                  : currentItem.kind === "report"
                  ? "汇报"
                  : currentItem.kind === "permission"
                    ? "审批"
                    : currentItem.kind === "error"
                      ? isRateLimitErrorItem(currentItem)
                        ? "额度受限"
                        : "出错"
                      : "提问"}
            </Text>
          </View>
        </View>

        {preview.items.length > 1 && itemIndex >= 0 ? (
          <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="上一条"
              disabled={busy || itemIndex === 0}
              onPress={() => {
                const prevItem = preview.items[Math.max(0, itemIndex - 1)];
                if (prevItem) preview.select(prevItem.fingerprint);
              }}
              style={{
                width: 26,
                height: 26,
                borderRadius: 6,
                borderWidth: 1,
                borderColor: colors.border,
                alignItems: "center",
                justifyContent: "center",
                opacity: itemIndex === 0 ? 0.35 : 1,
              }}
            >
              <Icon name="ArrowLeft" size={13} color={colors.foreground} />
            </Pressable>
            <Text style={{ color: colors.foregroundMuted, fontSize: type.badge}}>
              {itemIndex + 1}/{preview.items.length}
            </Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="下一条"
              disabled={busy || itemIndex >= preview.items.length - 1}
              onPress={() => {
                const nextItem = preview.items[Math.min(preview.items.length - 1, itemIndex + 1)];
                if (nextItem) preview.select(nextItem.fingerprint);
              }}
              style={{
                width: 26,
                height: 26,
                borderRadius: 6,
                borderWidth: 1,
                borderColor: colors.border,
                alignItems: "center",
                justifyContent: "center",
                opacity: itemIndex >= preview.items.length - 1 ? 0.35 : 1,
              }}
            >
              <Icon name="ArrowRight" size={13} color={colors.foreground} />
            </Pressable>
          </View>
        ) : null}
      </View>

      {currentItem.kind === "secret-request" ? (
        <SecretRequestCard
          request={currentItem.request}
          bwsAvailable={secretState.bwsAvailable}
          theme={theme}
          compact={true}
          onSettled={() => preview.finish(currentItem, true)}
        />
      ) : currentItem.kind === "goal-confirm" ? (
        <GoalConfirmCardPanel
          key={`${currentItem.card.serverId}:${currentItem.card.cardId}:${currentItem.card.openedAt}`}
          card={currentItem.card}
          theme={theme}
          compact={true}
          onSettled={() => preview.finish(currentItem, true)}
        />
      ) : currentItem.kind === "permission" ? (
        <View style={{ gap: 10 }}>
          <View
            style={{
              padding: 10,
              borderRadius: 8,
              borderWidth: 1,
              borderColor: colors.statusWarning,
              backgroundColor: colors.surface1,
              gap: 6,
            }}
          >
            <Text style={{ color: colors.statusWarning, fontSize: type.caption, fontWeight: "700" }}>
              待审批 · {currentItem.requestTitle}
            </Text>
            <Text
              numberOfLines={4}
              style={{ color: colors.foreground, fontSize: type.sm, lineHeight: type.lineHeight(type.sm, 1.45)}}
            >
              {currentItem.description || currentItem.inputPreview || currentItem.requestName}
            </Text>
          </View>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
            {feedbackSupported ? (
              <DecisionFeedbackButton
                active={permissionFeedback === "skip_next_time"}
                disabled={busy}
                size="sm"
                theme={theme}
                testID="quick-popover-permission-feedback-toggle"
                onPress={togglePermissionFeedback}
              />
            ) : null}
            <Pressable
              accessibilityRole="button"
              disabled={busy}
              onPress={onFirstPress(() =>
                void handlePermissionDecision(currentItem, "deny", permissionFeedback),
              )}
              style={({ pressed }) => ({
                flex: 1,
                minHeight: 34,
                borderRadius: 8,
                borderWidth: 1,
                borderColor: colors.statusDanger,
                backgroundColor: pressed ? colors.surface2 : colors.surface1,
                alignItems: "center",
                justifyContent: "center",
                opacity: busy ? 0.5 : 1,
              })}
            >
              <Text style={{ color: colors.statusDanger, fontSize: type.sm, fontWeight: "600" }}>
                拒绝
              </Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              disabled={busy}
              onPress={onFirstPress(() =>
                void handlePermissionDecision(currentItem, "allow", permissionFeedback),
              )}
              style={({ pressed }) => ({
                flex: 1,
                minHeight: 34,
                borderRadius: 8,
                backgroundColor: colors.accent,
                alignItems: "center",
                justifyContent: "center",
                opacity: busy ? 0.5 : pressed ? 0.85 : 1,
              })}
            >
              <Text style={{ color: colors.accentForeground, fontSize: type.sm, fontWeight: "600" }}>
                允许执行
              </Text>
            </Pressable>
          </View>
        </View>
      ) : currentItem.kind === "error" ? (
        (() => {
          const rateLimited = isRateLimitErrorItem(currentItem);
          const toneColor = rateLimited ? colors.statusWarning : colors.statusDanger;
          return (
            <View style={{ gap: 10 }}>
              <View
                style={{
                  padding: 10,
                  borderRadius: 8,
                  borderWidth: 1,
                  borderColor: toneColor,
                  backgroundColor: colors.surface1,
                  gap: 6,
                }}
              >
                <Text style={{ color: toneColor, fontSize: type.caption, fontWeight: "700" }}>
                  {rateLimited
                    ? "额度受限"
                    : currentItem.retrySummary?.disposition === "exhausted"
                      ? `执行出错 · 已自动重试 ${currentItem.retrySummary.attempts}/${currentItem.retrySummary.maxAttempts}`
                      : currentItem.retrySummary?.disposition === "low_disk"
                        ? "执行出错 · 磁盘空间不足"
                        : currentItem.retrySummary?.disposition === "side_effect_blocked"
                          ? "执行出错 · 含未落盘高风险操作"
                          : "执行出错"}
                </Text>
                <Text
                  numberOfLines={4}
                  style={{ color: colors.foreground, fontSize: type.sm, lineHeight: type.lineHeight(type.sm, 1.45)}}
                >
                  {currentItem.errorMessage}
                </Text>
              </View>
              {showSpinOffToggle && spinOffTopic ? (
                <SpinOffToggleRow
                  topic={spinOffTopic}
                  checked={deck.spinOffSelected}
                  disabled={busy}
                  dense={true}
                  theme={theme}
                  toggleProps={deck.spinOffButtonProps}
                />
              ) : null}

              <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                <Pressable
                  accessibilityRole="button"
                  disabled={busy}
                  onPress={onFirstPress(() => void handleErrorAction(currentItem, false))}
                  style={({ pressed }) => ({
                    flex: 1,
                    minHeight: 34,
                    borderRadius: 8,
                    borderWidth: 1,
                    borderColor: colors.border,
                    backgroundColor: pressed ? colors.surface2 : colors.surface1,
                    alignItems: "center",
                    justifyContent: "center",
                    opacity: busy ? 0.5 : 1,
                  })}
                >
                  <Text style={{ color: colors.foreground, fontSize: type.sm, fontWeight: "500" }}>
                    知道了
                  </Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  disabled={busy}
                  onPress={onFirstPress(() => void handleErrorAction(currentItem, true))}
                  style={({ pressed }) => ({
                    flex: 1,
                    minHeight: 34,
                    borderRadius: 8,
                    backgroundColor: colors.accent,
                    alignItems: "center",
                    justifyContent: "center",
                    opacity: busy ? 0.5 : pressed ? 0.85 : 1,
                  })}
                >
                  <Text style={{ color: colors.accentForeground, fontSize: type.sm, fontWeight: "600" }}>
                    {rateLimited ? "继续尝试" : "重试继续"}
                  </Text>
                </Pressable>
              </View>
            </View>
          );
        })()
      ) : currentItem.kind === "report" ? (
        <View style={{ gap: 10 }}>
          <View
            style={{
              padding: 10,
              borderRadius: 8,
              borderWidth: 1,
              borderColor: colors.border,
              backgroundColor: colors.surface1,
              gap: 6,
            }}
          >
            <Text
              numberOfLines={5}
              style={{ color: colors.foreground, fontSize: type.base, lineHeight: type.lineHeight(type.base, 1.45)}}
            >
              {currentItem.summary || currentItem.replyText.slice(0, 220)}
            </Text>
          </View>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
            <Pressable
              accessibilityRole="button"
              disabled={busy}
              onPress={onFirstPress(() => void handleMarkReportRead(currentItem))}
              style={({ pressed }) => ({
                flex: 1,
                minHeight: 34,
                borderRadius: 8,
                borderWidth: 1,
                borderColor: colors.border,
                backgroundColor: pressed ? colors.surface2 : colors.surface1,
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "center",
                gap: 5,
                opacity: busy ? 0.5 : 1,
              })}
            >
              <Icon name="Check" size={13} color={colors.foreground} />
              <Text style={{ color: colors.foreground, fontSize: type.sm, fontWeight: "500" }}>
                已阅
              </Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              onPress={openFullInbox}
              style={({ pressed }) => ({
                flex: 1,
                minHeight: 34,
                borderRadius: 8,
                backgroundColor: colors.accent,
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "center",
                gap: 5,
                opacity: pressed ? 0.85 : 1,
              })}
            >
              <Icon name="ExternalLink" size={13} color={colors.accentForeground} />
              <Text style={{ color: colors.accentForeground, fontSize: type.sm, fontWeight: "600" }}>
                打开对话
              </Text>
            </Pressable>
          </View>
        </View>
      ) : question ? (
        (() => {
          const sel = answerFor(deck.draft, question);
          const fillRecLabel = deck.answeredCount + deck.skippedCount === 0 ? "全选推荐" : "其余按推荐";
          return (
            <View style={{ gap: 8 }}>
              <View
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 6,
                  flexWrap: "wrap",
                }}
              >
                <View style={{ flexDirection: "row", alignItems: "center", gap: 5, flexWrap: "wrap", flex: 1 }}>
                  {currentItem.questions.length > 1
                    ? currentItem.questions.map((q, idx) => {
                        const done = hasAnswer(q, deck.draft);
                        const skipped = isSkipped(q, deck.draft);
                        const active = idx === deck.index;
                        const marked =
                          perQuestionFeedbackSupported && deck.isQuestionFeedbackActive(q.id);
                        return (
                          <Pressable
                            key={q.id}
                            accessibilityRole="button"
                            accessibilityLabel={`第 ${q.number ?? idx + 1} 题，${done ? "已答" : skipped ? "已跳过" : "待答"}${marked ? "，已标不再问" : ""}`}
                            accessibilityState={{ selected: active }}
                            disabled={busy}
                            {...deck.buttonProps(() => deck.goTo(idx))}
                            style={{
                              paddingHorizontal: 8,
                              paddingVertical: 2,
                              borderRadius: 10,
                              borderWidth: 1,
                              borderColor: active || done ? colors.accent : colors.border,
                              backgroundColor: active ? colors.accent : colors.surface1,
                              flexDirection: "row",
                              alignItems: "center",
                              gap: 3,
                              opacity: skipped && !active ? 0.72 : 1,
                            }}
                          >
                            <Text
                              style={{
                                color: active
                                  ? colors.accentForeground
                                  : skipped
                                    ? colors.foregroundMuted
                                    : colors.foreground,
                                fontSize: type.badge,
                                fontWeight: "600",
                              }}
                            >
                              {q.number ?? idx + 1}
                              {done ? " ✓" : skipped ? " 跳" : ""}
                            </Text>
                            {marked ? (
                              <Icon
                                name="MessageCircleOff"
                                size={10}
                                color={active ? colors.accentForeground : colors.accent}
                              />
                            ) : null}
                          </Pressable>
                        );
                      })
                    : null}
                </View>

                <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
                  {deck.isDeck && deck.recommendedRemaining > 0 && !isUncertainTextQuestion ? (
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={`${fillRecLabel}（仅填入预览，不自动发送）`}
                      disabled={questionLocked}
                      {...deck.fillRecommendedButtonProps}
                      style={({ pressed }) => ({
                        paddingHorizontal: 7,
                        paddingVertical: 3,
                        borderRadius: 6,
                        borderWidth: 1,
                        borderColor: colors.accent,
                        backgroundColor: pressed ? colors.surface2 : colors.surface0,
                        opacity: questionLocked ? 0.5 : 1,
                      })}
                    >
                      <Text style={{ color: colors.accent, fontSize: type.badge, fontWeight: "600" }}>
                        {fillRecLabel}
                      </Text>
                    </Pressable>
                  ) : null}
                  {!isUncertainTextQuestion ? (
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel="忽略此条提问"
                      disabled={questionLocked}
                      {...deck.buttonProps(() => void handleDismissQuestion(currentItem))}
                      style={({ pressed }) => ({
                        paddingHorizontal: 7,
                        paddingVertical: 3,
                        borderRadius: 6,
                        borderWidth: 1,
                        borderColor: colors.border,
                        backgroundColor: pressed ? colors.surface2 : colors.surface0,
                        opacity: questionLocked ? 0.5 : 1,
                      })}
                    >
                      <Text style={{ color: colors.foregroundMuted, fontSize: type.badge}}>忽略</Text>
                    </Pressable>
                  ) : null}
                </View>
              </View>

              {isUncertainTextQuestion && currentItem.kind === "text-question" ? (
                <View
                  testID="quick-popover-text-question-uncertain-banner"
                  style={{
                    padding: 8,
                    borderRadius: 8,
                    borderWidth: 1,
                    borderColor: colors.statusWarning,
                    backgroundColor: colors.surface1,
                    gap: 6,
                  }}
                >
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
                    <Icon name="AlertTriangle" size={13} color={colors.statusWarning} />
                    <Text style={{ color: colors.statusWarning, fontSize: type.caption, fontWeight: "600" }}>
                      回复回执待确认
                    </Text>
                  </View>
                  <Text style={{ color: colors.foreground, fontSize: type.caption, lineHeight: type.lineHeight(type.caption, 1.4) }}>
                    {currentItem.deliveryError || "回执尚未确认，暂不自动重发。"}
                  </Text>
                  <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 5 }}>
                    <Pressable
                      accessibilityRole="button"
                      disabled={busy || resolvingUncertain}
                      onPress={() => void handleResolveUncertain("recheck")}
                      style={({ pressed }) => ({
                        paddingHorizontal: 8,
                        paddingVertical: 4,
                        borderRadius: 6,
                        borderWidth: 1,
                        borderColor: colors.border,
                        backgroundColor: pressed ? colors.surface2 : colors.surface0,
                        opacity: busy || resolvingUncertain ? 0.5 : 1,
                      })}
                    >
                      <Text style={{ color: colors.foreground, fontSize: type.badge, fontWeight: "500" }}>
                        核对状态
                      </Text>
                    </Pressable>
                    <Pressable
                      accessibilityRole="button"
                      disabled={busy || resolvingUncertain}
                      onPress={() => void handleResolveUncertain("retry")}
                      style={({ pressed }) => ({
                        paddingHorizontal: 8,
                        paddingVertical: 4,
                        borderRadius: 6,
                        backgroundColor: colors.accent,
                        opacity: busy || resolvingUncertain ? 0.5 : pressed ? 0.85 : 1,
                      })}
                    >
                      <Text style={{ color: colors.accentForeground, fontSize: type.badge, fontWeight: "600" }}>
                        确认重发
                      </Text>
                    </Pressable>
                    <Pressable
                      accessibilityRole="button"
                      disabled={busy || resolvingUncertain}
                      onPress={() => void handleResolveUncertain("abandon")}
                      style={({ pressed }) => ({
                        paddingHorizontal: 7,
                        paddingVertical: 4,
                        borderRadius: 6,
                        backgroundColor: pressed ? colors.surface2 : "transparent",
                        opacity: busy || resolvingUncertain ? 0.5 : 1,
                      })}
                    >
                      <Text style={{ color: colors.foregroundMuted, fontSize: type.badge }}>
                        退回修改
                      </Text>
                    </Pressable>
                  </View>
                </View>
              ) : null}

              <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 6 }}>
                <Text style={{ flex: 1, color: colors.foreground, fontSize: type.content, fontWeight: "600", lineHeight: type.lineHeight(type.content, 1.45)}}>
                  {formatQuestionHeading(question.title, question.number)}
                </Text>
                <View style={{ flexDirection: "row", alignItems: "center", gap: 4, flexShrink: 0 }}>
                  {deck.currentSkipped ? (
                    <Text style={{ color: colors.foregroundMuted, fontSize: type.badge, fontWeight: "600" }}>
                      已跳过
                    </Text>
                  ) : null}
                  {perQuestionFeedbackSupported ? (
                    <DecisionFeedbackButton
                      active={deck.currentQuestionFeedbackActive}
                      disabled={busy}
                      size="sm"
                      theme={theme}
                      testID={`quick-popover-decision-feedback-toggle-${question.id}`}
                      onPress={() => deck.toggleQuestionFeedback(question.id)}
                    />
                  ) : null}
                </View>
              </View>

              {question.options.length > 0 ? (
                <View style={{ gap: 6 }}>
                  {question.options.map((option) => {
                    const selected = sel.letters.includes(option.letter);
                    return (
                      <Pressable
                        key={option.letter}
                        accessibilityRole="button"
                        accessibilityState={{ selected, disabled: questionLocked }}
                        disabled={questionLocked}
                        {...deck.optionButtonProps(option.letter)}
                        style={({ pressed }) => ({
                          ...doublePressStyle,
                          paddingHorizontal: 10,
                          paddingVertical: 8,
                          borderRadius: 8,
                          borderWidth: selected ? 1.5 : 1,
                          borderColor: selected ? colors.accent : colors.border,
                          backgroundColor: selected || pressed ? colors.surface2 : colors.surface1,
                          flexDirection: "row",
                          alignItems: "flex-start",
                          gap: 8,
                        })}
                      >
                        <Text
                          style={{
                            color: selected ? colors.accent : colors.foregroundMuted,
                            fontSize: type.sm,
                            fontWeight: "700",
                            marginTop: 2,
                          }}
                        >
                          {option.letter}
                        </Text>
                        <View style={{ flex: 1, gap: 2 }}>
                          {(() => {
                            const cleanLabel = stripOptionLetterPrefix(option.label, option.letter);
                            return (
                              <Text
                                numberOfLines={2}
                                style={{
                                  color: colors.foreground,
                                  fontSize: type.base,
                                  lineHeight: type.lineHeight(type.base, 1.45),
                                  fontWeight: selected ? "600" : "500",
                                }}
                              >
                                {cleanLabel}
                                {option.recommended && !/推荐|recommended/i.test(cleanLabel) ? "（推荐）" : ""}
                              </Text>
                            );
                          })()}
                          {option.description ? (
                            <Text
                              numberOfLines={2}
                              style={{
                                color: colors.foregroundMuted,
                                fontSize: type.caption,
                                lineHeight: type.lineHeight(type.caption, 1.45),
                              }}
                            >
                              {option.description}
                            </Text>
                          ) : null}
                        </View>
                      </Pressable>
                    );
                  })}
                </View>
              ) : null}

              {question.allowCustom || question.options.length === 0 ? (
                <QuestionAnswerInput
                  onPrimary={deck.activate}
                  editable={!questionLocked}
                  numberOfLines={2}
                  accessibilityLabel="快速补充或回复"
                  value={sel.customText}
                  onChangeText={deck.updateText}
                  placeholder="补充说明或自定义回复…"
                  placeholderTextColor={colors.foregroundMuted}
                  style={{
                    minHeight: 38,
                    paddingHorizontal: 10,
                    paddingVertical: 7,
                    borderRadius: 8,
                    borderWidth: 1,
                    borderColor: colors.border,
                    backgroundColor: colors.surface1,
                    color: colors.foreground,
                    fontSize: type.base,
                  }}
                />
              ) : null}

              {showSpinOffToggle && spinOffTopic ? (
                <SpinOffToggleRow
                  topic={spinOffTopic}
                  checked={deck.spinOffSelected}
                  disabled={busy}
                  dense={true}
                  theme={theme}
                  toggleProps={deck.spinOffButtonProps}
                />
              ) : null}

              <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                <Pressable
                  accessibilityRole="button"
                  onPress={openFullInbox}
                  style={({ pressed }) => ({
                    flex: 1,
                    minHeight: 34,
                    borderRadius: 8,
                    borderWidth: 1,
                    borderColor: colors.border,
                    backgroundColor: pressed ? colors.surface2 : colors.surface1,
                    alignItems: "center",
                    justifyContent: "center",
                  })}
                >
                  <Text style={{ color: colors.foreground, fontSize: type.sm, fontWeight: "500" }}>
                    完整上下文
                  </Text>
                </Pressable>
                {deck.isDeck ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={deck.currentSkipped ? "取消跳过此题" : "跳过此题"}
                    disabled={busy}
                    {...deck.skipButtonProps}
                    style={({ pressed }) => ({
                      minHeight: 34,
                      paddingHorizontal: 10,
                      borderRadius: 8,
                      borderWidth: 1,
                      borderColor: deck.currentSkipped ? colors.accent : colors.border,
                      backgroundColor: pressed ? colors.surface2 : colors.surface1,
                      alignItems: "center",
                      justifyContent: "center",
                      opacity: busy ? 0.5 : 1,
                    })}
                  >
                    <Text
                      style={{
                        color: deck.currentSkipped ? colors.accent : colors.foregroundMuted,
                        fontSize: type.sm,
                        fontWeight: "500",
                      }}
                    >
                      {deck.currentSkipped ? "取消跳过" : "跳过此题"}
                    </Text>
                  </Pressable>
                ) : null}
                <Pressable
                  accessibilityRole="button"
                  accessibilityState={{ busy: sending }}
                  accessibilityLabel={sending ? "发送中…" : deck.action.label}
                  disabled={!deck.enabled || isUncertainTextQuestion || resolvingUncertain}
                  {...deck.primaryButtonProps}
                  style={({ pressed }) => ({
                    flex: 1,
                    minHeight: 34,
                    borderRadius: 8,
                    backgroundColor: colors.accent,
                    alignItems: "center",
                    justifyContent: "center",
                    opacity:
                      (!deck.enabled || isUncertainTextQuestion || resolvingUncertain) && !sending
                        ? 0.4
                        : pressed
                          ? 0.85
                          : 1,
                  })}
                >
                  <Text style={{ color: colors.accentForeground, fontSize: type.sm, fontWeight: "600" }}>
                    {sending ? "发送中…" : deck.action.label}
                  </Text>
                </Pressable>
              </View>
            </View>
          );
        })()
      ) : null}
    </QuickPreviewBody>
  );
}
