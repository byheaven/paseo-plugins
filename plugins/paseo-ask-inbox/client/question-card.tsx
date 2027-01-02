import type { PluginTheme } from "@getpaseo/plugin";
import {
  Icon,
  Markdown,
  ScrollView,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { cardOpenedAt } from "../shared/ask-card";
import { answerFor, hasAnswer, isSkipped } from "../shared/question-deck";
import { extractFileLinks } from "../shared/file-links";
import { formatAnswerText } from "../shared/question-parser";
import { formatQuestionHeading, stripOptionLetterPrefix } from "../shared/question-prefix";
import type {
  InboxAnswerDraft,
  LinkedFileRef,
  ParsedQuestion,
  QuestionInboxItem,
} from "../shared/types";
import type { DecisionFeedbackValue } from "../shared/decision-feedback";
import { DecisionFeedbackButton } from "./decision-feedback-button";
import { useHostPerQuestionFeedbackSupported } from "./decision-feedback-store";
import { EngineIcon } from "./engine-icon";
import { FileLinksBar } from "./file-modal";
import {
  clearOptimisticAnswered,
  dismissNativeQuestion,
  dismissStructuredQuestion,
  dismissTextQuestion,
  markInboxItemAnswered,
  sendInboxAnswer,
} from "./inbox-data";
import { resolveNativeAnswerValue } from "./native-questions";
import { QuestionAnswerInput } from "./question-answer-input";
import {
  isHostSpinOffTopicExplicitlyUnsupported,
  resolveUncertainOutboxOnHost,
} from "./rpc-bridge";
import { SpinOffToggleRow } from "./spin-off-toggle";
import { useQuestionDeck } from "./use-question-deck";
import { accentTextColor, typeScale } from "./theme";
import { doublePressStyle } from "./web";

function formatWaitAge(askedAt: number, nowMs: number): string {
  const diffSec = Math.max(0, Math.floor((nowMs - askedAt) / 1000));
  if (diffSec < 60) return "刚刚";
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins} 分钟前`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours} 小时前`;
  return `${Math.floor(hours / 24)} 天前`;
}

function previewOutgoingAnswer(item: QuestionInboxItem, draft: InboxAnswerDraft): string {
  if (item.kind === "structured-question") {
    return formatAnswerText(item.questions, draft, { includeOptionLabels: true }).replace(/\n+/g, " · ");
  }
  if (item.kind === "text-question") {
    return formatAnswerText(item.questions, draft).replace(/\n+/g, " · ");
  }
  const parts: string[] = [];
  for (let i = 0; i < item.questions.length; i++) {
    const q = item.questions[i]!;
    const val = resolveNativeAnswerValue(q, draft);
    if (val) {
      parts.push(item.questions.length > 1 ? `${i + 1}. ${val}` : val);
    }
  }
  return parts.join(" · ");
}

export interface QuestionCardProps {
  item: QuestionInboxItem;
  theme: PluginTheme;
  compact: boolean;
  hasNext: boolean;
  offline?: boolean;
  onOpenAgent: (item: QuestionInboxItem) => void;
  onOpenFile: (ref: LinkedFileRef) => void;
  onAnsweredOrStale: (item: QuestionInboxItem) => void;
  onBusyChange: (busy: boolean) => void;
  onSkip: (item: QuestionInboxItem) => void;
}

export function QuestionCard(props: QuestionCardProps) {
  return <InboxQuestion key={props.item.fingerprint} {...props} />;
}

function InboxQuestion({
  item,
  theme,
  compact,
  hasNext,
  offline = false,
  onOpenAgent,
  onOpenFile,
  onAnsweredOrStale,
  onBusyChange,
  onSkip,
}: QuestionCardProps) {
  const toast = useToast();
  const colors = theme.colors;
  const accentText = accentTextColor(theme);
  const type = typeScale(theme, compact);
  const persistedDeliveryError =
    item.kind === "structured-question"
      ? item.cardData.deliveryError
      : item.kind === "text-question"
        ? item.deliveryError
        : undefined;
  const persistedDeliveryRev =
    item.kind === "structured-question"
      ? item.cardData.deliveryRevision
      : item.kind === "text-question"
        ? item.deliveryRevision
        : undefined;
  const isUncertainTextQuestion =
    item.kind === "text-question" &&
    item.deliveryStatus === "uncertain" &&
    Boolean(item.deliveryAttemptId);
  const [contextOpen, setContextOpen] = useState(true);
  const [sending, setSending] = useState(false);
  const [dismissing, setDismissing] = useState(false);
  const [resolvingUncertain, setResolvingUncertain] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(
    isUncertainTextQuestion ? null : (persistedDeliveryError ?? null),
  );
  const [nowMs, setNowMs] = useState(() => Date.now());
  const sendingRef = useRef(false);
  useEffect(() => {
    if (isUncertainTextQuestion) {
      setErrorText(null);
    } else if (persistedDeliveryError) {
      setErrorText(persistedDeliveryError);
    }
  }, [isUncertainTextQuestion, persistedDeliveryError, persistedDeliveryRev]);
  useEffect(() => {
    const timer = setInterval(() => setNowMs(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);

  const isDeck = item.questions.length > 1;
  const feedbackSupported = useHostPerQuestionFeedbackSupported(item.serverId);
  const spinOffTopic = item.kind === "structured-question" ? item.cardData.spinOffTopic : undefined;
  const showSpinOffToggle = Boolean(
    spinOffTopic && !isHostSpinOffTopicExplicitlyUnsupported(item.serverId),
  );
  const deck = useQuestionDeck(
    {
      fingerprint: item.fingerprint,
      serverId: item.serverId,
      agentId: item.agentId,
      workspaceId: item.workspaceId,
      ...(item.kind === "structured-question" ? { openedAt: cardOpenedAt(item.cardData) } : {}),
    },
    item.questions,
    sending || dismissing || resolvingUncertain,
    submitDraft,
    () => setErrorText(null),
    { draftOnly: offline || isUncertainTextQuestion || resolvingUncertain },
  );
  const { draft, index: safeActiveIndex, answeredCount, skippedCount } = deck;
  const currentQuestion = item.questions[safeActiveIndex]!;
  const primaryDisabled = !deck.enabled || isUncertainTextQuestion || resolvingUncertain;
  const primaryLabel =
    offline && deck.action.kind === "send"
      ? "暂不可发送"
      : !isDeck && hasNext
        ? "发送并下一条"
        : deck.action.label;
  const fillRecLabel = answeredCount + skippedCount === 0 ? "全选推荐" : "其余按推荐";

  const previewText = useMemo(() => previewOutgoingAnswer(item, draft), [item, draft]);
  let footerHint = offline
    ? "选项和文字会自动保存"
    : "点选选项并可补充说明，或直接输入回复";
  if (isDeck && !offline) {
    footerHint =
      skippedCount === item.questions.length
        ? "已跳过全部题目，改答任一题或点忽略"
        : skippedCount > 0
          ? `已答 ${answeredCount} · 跳过 ${skippedCount} / ${item.questions.length}`
          : `已答 ${answeredCount} / ${item.questions.length}`;
  }
  if (!offline && deck.action.kind === "send" && deck.action.enabled && previewText) {
    footerHint = `将发送：${previewText}`;
  } else if (offline && previewText) {
    footerHint = `已暂存草稿：${previewText}`;
  }
  const contextLinks = useMemo(
    () => extractFileLinks(item.precedingContext),
    [item.precedingContext],
  );
  const questionLinks = useMemo(
    () => extractFileLinks(currentQuestion.title),
    [currentQuestion.title],
  );

  async function submitDraft(
    targetDraft: InboxAnswerDraft,
    questionFeedback?: Record<string, DecisionFeedbackValue>,
    dispatchSpinOff?: boolean,
  ) {
    if (
      offline ||
      sendingRef.current ||
      dismissing ||
      isUncertainTextQuestion ||
      resolvingUncertain
    ) {
      return;
    }
    sendingRef.current = true;
    onBusyChange(true);
    setSending(true);
    setErrorText(null);
    const requestSpinOff = Boolean(dispatchSpinOff && showSpinOffToggle);
    try {
      const result = await sendInboxAnswer(
        item,
        targetDraft,
        questionFeedback,
        requestSpinOff,
      );
      if (result.status === "stale") {
        markInboxItemAnswered(item.fingerprint);
        toast.show(result.message ?? "该对话已更新", { variant: "info" });
        onAnsweredOrStale(item);
        return;
      }
      markInboxItemAnswered(item.fingerprint);
      const warning =
        result.feedbackSaved === false
          ? `已发送给 ${item.agentTitle}（标注暂未保存）`
          : result.spinOffUnsupported
            ? `已发送给 ${item.agentTitle}（当前主机暂不支持自动交办延伸议题）`
            : result.spinOffStatus === "failed"
              ? `已发送给 ${item.agentTitle}（延伸议题未交办成功，可在卡片上重试）`
              : null;
      toast.show(
        warning ??
          (result.spinOffStatus === "sent"
            ? `已发送给 ${item.agentTitle}，延伸议题已交办 ${result.spinOffBotName || "项目协调者"}`
            : result.spinOffStatus === "pending"
              ? `已发送给 ${item.agentTitle}，延伸议题将同步交办`
              : `已发送给 ${item.agentTitle}`),
        { variant: warning ? "info" : "success" },
      );
      onAnsweredOrStale(item);
    } catch (error) {
      clearOptimisticAnswered(item.fingerprint);
      setErrorText(error instanceof Error ? error.message : "发送失败");
    } finally {
      sendingRef.current = false;
      setSending(false);
      onBusyChange(false);
    }
  }

  const handleResolveUncertain = async (action: "recheck" | "retry" | "abandon") => {
    if (
      offline ||
      resolvingUncertain ||
      item.kind !== "text-question" ||
      !item.deliveryAttemptId
    ) {
      return;
    }
    setResolvingUncertain(true);
    onBusyChange(true);
    try {
      const res = await resolveUncertainOutboxOnHost(item.serverId, {
        agentId: item.agentId,
        outboxId: item.deliveryAttemptId,
        action,
      });
      if (!res.ok) {
        toast.error(res.error ?? "操作失败");
      } else if (res.deliveryStatus === "delivered") {
        markInboxItemAnswered(item.fingerprint);
        toast.show("已确认回复送达", { variant: "success" });
        onAnsweredOrStale(item);
      } else if (res.deliveryStatus === "queued") {
        markInboxItemAnswered(item.fingerprint);
        toast.show("已重新加入投递队列", { variant: "info" });
        onAnsweredOrStale(item);
      } else if (res.deliveryStatus === "abandoned") {
        toast.show("已退回修改，可重新发送", { variant: "default" });
      } else {
        toast.show("尚未在队列或对话中看到回执", { variant: "info" });
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "操作失败");
    } finally {
      setResolvingUncertain(false);
      onBusyChange(false);
    }
  };

  const handleDismiss = async () => {
    if (offline || sendingRef.current || dismissing || isUncertainTextQuestion) return;
    onBusyChange(true);
    setDismissing(true);
    setErrorText(null);
    try {
      if (item.kind === "native-question") {
        if ((await dismissNativeQuestion(item)) === "stale") {
          toast.show("此题已处理", { variant: "info" });
          onAnsweredOrStale(item);
          return;
        }
      } else if (item.kind === "structured-question") {
        if (await dismissStructuredQuestion(item) === "stale") {
          toast.show("此题已处理", { variant: "info" });
          onAnsweredOrStale(item);
          return;
        }
      } else {
        await dismissTextQuestion(item);
      }
      toast.show("已忽略此题", { variant: "default" });
      onAnsweredOrStale(item);
    } catch (error) {
      const message = error instanceof Error ? error.message : "忽略失败";
      setErrorText(message);
      toast.error(message);
    } finally {
      setDismissing(false);
      onBusyChange(false);
    }
  };

  const hasContext = item.precedingContext.trim().length > 0;
  const padH = compact ? 14 : 24;
  const remainingBehind = isDeck ? item.questions.length - 1 - safeActiveIndex : 0;

  const renderQuestionBody = (question: ParsedQuestion, qIndex: number) => {
    const selection = answerFor(draft, question);
    const displayNumber =
      question.number !== null
        ? question.number
        : item.questions.length > 1
          ? qIndex + 1
          : null;
    const hasSelectedLetters = selection.letters.length > 0;

    return (
      <View style={{ gap: 14 }}>
        <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 10 }}>
          <Text
            style={{
              color: colors.foreground,
              fontSize: compact ? type.lg : type.lg + 1,
              fontWeight: "600",
              lineHeight: type.lineHeight(compact ? type.lg : type.lg + 1, 1.5),
              flex: 1,
            }}
          >
            {formatQuestionHeading(question.title, displayNumber)}
          </Text>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6, marginTop: 1, flexShrink: 0 }}>
            {isSkipped(question, draft) ? (
              <View
                style={{
                  paddingHorizontal: 8,
                  paddingVertical: 3,
                  borderRadius: 6,
                  backgroundColor: colors.surface2,
                }}
              >
                <Text style={{ color: colors.foregroundMuted, fontSize: type.caption, fontWeight: "500" }}>
                  已跳过
                </Text>
              </View>
            ) : null}
            {question.multiSelect ? (
              <View
                style={{
                  paddingHorizontal: 8,
                  paddingVertical: 3,
                  borderRadius: 6,
                  backgroundColor: colors.surface2,
                }}
              >
                <Text style={{ color: colors.foregroundMuted, fontSize: type.caption, fontWeight: "500" }}>
                  可多选
                </Text>
              </View>
            ) : null}
            {feedbackSupported ? (
              <DecisionFeedbackButton
                active={deck.isQuestionFeedbackActive(question.id)}
                disabled={sending || dismissing || offline}
                compact={compact}
                size="sm"
                theme={theme}
                testID={`inbox-card-decision-feedback-toggle-${question.id}`}
                onPress={() => deck.toggleQuestionFeedback(question.id)}
              />
            ) : null}
          </View>
        </View>

        {questionLinks.length > 0 ? (
          <FileLinksBar links={questionLinks} theme={theme} onOpenFile={onOpenFile} />
        ) : null}

        {question.options.length > 0 ? (
          <View style={{ gap: 10 }}>
            {question.options.map((option) => {
              const selected = selection.letters.includes(option.letter);
              return (
                <Pressable
                  key={option.letter}
                  accessibilityRole="button"
                  accessibilityState={{
                    selected,
                    disabled: sending || dismissing || isUncertainTextQuestion || resolvingUncertain,
                  }}
                  disabled={sending || dismissing || isUncertainTextQuestion || resolvingUncertain}
                  {...deck.optionButtonProps(option.letter)}
                  style={({ pressed }) => ({
                    ...doublePressStyle,
                    minHeight: 52,
                    paddingHorizontal: 14,
                    paddingVertical: 12,
                    borderRadius: 11,
                    borderWidth: selected ? 1.5 : 1,
                    borderColor: selected ? colors.accent : colors.border,
                    backgroundColor: selected
                      ? colors.surface2
                      : pressed
                        ? colors.surface2
                        : isDeck
                          ? colors.surface0
                          : colors.surface1,
                    flexDirection: "row",
                    alignItems: "flex-start",
                    gap: 12,
                    opacity: sending && !selected ? 0.55 : 1,
                  })}
                >
                  <View
                    style={{
                      width: 26,
                      height: 26,
                      borderRadius: question.multiSelect ? 6 : 13,
                      backgroundColor: selected ? colors.accent : colors.surface0,
                      borderWidth: 1,
                      borderColor: selected ? colors.accent : colors.border,
                      alignItems: "center",
                      justifyContent: "center",
                      marginTop: 1,
                    }}
                  >
                    <Text
                      style={{
                        color: selected ? colors.accentForeground : colors.foreground,
                        fontSize: type.sm,
                        fontWeight: "700",
                      }}
                    >
                      {option.letter}
                    </Text>
                  </View>

                  <View style={{ flex: 1, gap: 4 }}>
                    <View
                      style={{
                        flexDirection: "row",
                        alignItems: "center",
                        flexWrap: "wrap",
                        gap: 8,
                      }}
                    >
                      <Text
                        style={{
                          color: colors.foreground,
                          fontSize: type.lg,
                          fontWeight: selected ? "600" : "500",
                          lineHeight: type.lineHeight(type.lg, 1.5),
                          flexShrink: 1,
                        }}
                      >
                        {stripOptionLetterPrefix(option.label, option.letter)}
                      </Text>
                      {option.recommended ? (
                        <View
                          style={{
                            paddingHorizontal: 7,
                            paddingVertical: 2,
                            borderRadius: 5,
                            backgroundColor: colors.accent,
                          }}
                        >
                          <Text
                            style={{
                              color: colors.accentForeground,
                              fontSize: type.caption,
                              fontWeight: "600",
                            }}
                          >
                            推荐
                          </Text>
                        </View>
                      ) : null}
                    </View>
                    {option.description ? (
                      <Text
                        style={{
                          color: colors.foregroundMuted,
                          fontSize: type.content,
                          lineHeight: type.lineHeight(type.content, 1.45),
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
          <View style={{ gap: 6 }}>
            {hasSelectedLetters ? (
              <Text style={{ color: accentText, fontSize: type.caption, fontWeight: "600" }}>
                已选 {selection.letters.join("+")} · 可继续在下方补充说明
              </Text>
            ) : null}
            <QuestionAnswerInput
              onPrimary={deck.activate}
              editable={!sending && !dismissing && !isUncertainTextQuestion && !resolvingUncertain}
              accessibilityLabel={
                question.options.length > 0 ? "补充说明或自定义回复" : "输入你的回复"
              }
              value={selection.customText}
              onChangeText={deck.updateText}
              placeholder={
                hasSelectedLetters
                  ? `为 ${selection.letters.join("+")} 补充说明（可选）…`
                  : question.options.length > 0
                    ? "补充说明（可与选项同时生效），或直接用自己的话回复…"
                    : "输入你的回复…"
              }
              placeholderTextColor={colors.foregroundMuted}
              style={{
                minHeight: 50,
                maxHeight: 160,
                paddingHorizontal: 14,
                paddingVertical: 11,
                borderRadius: 10,
                borderWidth: selection.customText.trim().length > 0 ? 1.5 : 1,
                borderColor: selection.customText.trim().length > 0 ? colors.accent : colors.border,
                backgroundColor: isDeck ? colors.surface0 : colors.surface1,
                color: colors.foreground,
                fontSize: type.lg,
                lineHeight: type.lineHeight(type.lg, 1.5),
              }}
            />
          </View>
        ) : null}
      </View>
    );
  };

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
            <EngineIcon
              provider={item.provider}
              hostId={item.serverId}
              size={17}
              color={colors.foregroundMuted}
            />
            <Text
              numberOfLines={1}
              style={{
                flexShrink: 1,
                color: colors.foreground,
                fontSize: compact ? type.lg : type.lg + 1,
                fontWeight: "600",
              }}
            >
              {item.agentTitle}
            </Text>
          </View>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="打开原对话"
              onPress={() => onOpenAgent(item)}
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
              <Text style={{ color: colors.foreground, fontSize: type.caption, fontWeight: "500" }}>
                打开对话
              </Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="忽略本轮"
              disabled={offline || sending || dismissing || isUncertainTextQuestion}
              {...deck.buttonProps(() => void handleDismiss())}
              style={({ pressed }) => ({
                minHeight: 34,
                paddingHorizontal: 10,
                borderRadius: 8,
                borderWidth: 1,
                borderColor: colors.border,
                backgroundColor: pressed ? colors.surface2 : colors.surface0,
                justifyContent: "center",
                opacity: offline || sending || dismissing || isUncertainTextQuestion ? 0.45 : 1,
              })}
            >
              <Text style={{ color: colors.foregroundMuted, fontSize: type.caption}}>忽略</Text>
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
            <Text style={{ color: colors.foreground, fontSize: type.badge, fontWeight: "600" }}>
              {item.projectLabel}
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
            <Text style={{ color: colors.foregroundMuted, fontSize: type.badge, fontWeight: "500" }}>
              {item.hostLabel}
            </Text>
          </View>
          {item.isBot ? (
            <View
              style={{
                paddingHorizontal: 7,
                paddingVertical: 2,
                borderRadius: 5,
                backgroundColor: colors.surface2,
              }}
            >
              <Text style={{ color: accentText, fontSize: type.badge, fontWeight: "600" }}>Bot</Text>
            </View>
          ) : null}
          {item.workspaceTitle &&
          item.workspaceTitle !== item.agentTitle &&
          item.workspaceTitle !== item.projectLabel ? (
            <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: type.caption}}>
              {item.workspaceTitle}
            </Text>
          ) : null}
          {item.kind === "native-question" ? (
            <View
              style={{
                paddingHorizontal: 7,
                paddingVertical: 2,
                borderRadius: 5,
                backgroundColor: colors.surface2,
              }}
            >
              <Text style={{ color: accentText, fontSize: type.badge, fontWeight: "600" }}>
                原生提问
              </Text>
            </View>
          ) : null}
          <Text style={{ color: colors.foregroundMuted, fontSize: type.caption}}>
            · {formatWaitAge(item.askedAt, nowMs)}
          </Text>
        </View>
      </View>

      <ScrollView
        style={{ flex: 1, minHeight: 0 }}
        contentContainerStyle={{
          paddingHorizontal: padH,
          paddingVertical: compact ? 14 : 20,
          gap: 18,
          maxWidth: 780,
          width: "100%",
          alignSelf: "center",
        }}
      >
        {hasContext ? (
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
              accessibilityState={{ expanded: contextOpen }}
              onPress={() => setContextOpen((prev) => !prev)}
              style={{
                minHeight: 38,
                paddingHorizontal: 14,
                paddingVertical: 8,
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 8,
              }}
            >
              <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flex: 1 }}>
                <Icon name="FileText" size={14} color={colors.foregroundMuted} />
                <Text
                  numberOfLines={1}
                  style={{ color: colors.foregroundMuted, fontSize: type.sm, fontWeight: "600" }}
                >
                  回复上下文
                </Text>
              </View>
              <Icon
                name={contextOpen ? "ChevronUp" : "ChevronDown"}
                size={15}
                color={colors.foregroundMuted}
              />
            </Pressable>
            {contextOpen ? (
              <View
                style={{
                  paddingHorizontal: 16,
                  paddingBottom: 14,
                  paddingTop: 8,
                  borderTopWidth: 1,
                  borderTopColor: colors.border,
                  alignItems: "stretch",
                }}
              >
                <Markdown>{item.precedingContext}</Markdown>
                <FileLinksBar links={contextLinks} theme={theme} onOpenFile={onOpenFile} />
              </View>
            ) : null}
          </View>
        ) : null}

        {isDeck ? (
          <View style={{ gap: 10 }}>
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                flexWrap: "wrap",
                gap: 8,
              }}
            >
              <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6 }}>
                {item.questions.map((q, idx) => {
                  const answered = hasAnswer(q, draft);
                  const skipped = isSkipped(q, draft);
                  const marked = feedbackSupported && deck.isQuestionFeedbackActive(q.id);
                  const active = idx === safeActiveIndex;
                  const numLabel = q.number ?? idx + 1;
                  return (
                    <Pressable
                      key={q.id}
                      accessibilityRole="button"
                      accessibilityLabel={`第 ${q.number ?? idx + 1} 题，${answered ? "已答" : skipped ? "已跳过" : "待答"}${marked ? "，已标不再问" : ""}`}
                      accessibilityState={{ selected: active }}
                      disabled={sending || dismissing}
                      {...deck.buttonProps(() => deck.goTo(idx))}
                      style={{
                        minWidth: 34,
                        height: 30,
                        paddingHorizontal: 10,
                        borderRadius: 15,
                        borderWidth: active ? 1.5 : 1,
                        borderColor: active
                          ? colors.accent
                          : answered
                            ? colors.accent
                            : colors.border,
                        backgroundColor: active
                          ? colors.accent
                          : answered
                            ? colors.surface2
                            : colors.surface1,
                        flexDirection: "row",
                        alignItems: "center",
                        justifyContent: "center",
                        gap: 4,
                        opacity: skipped && !active ? 0.72 : 1,
                      }}
                    >
                      <Text
                        style={{
                          color: active
                            ? colors.accentForeground
                            : answered
                              ? colors.foreground
                              : colors.foregroundMuted,
                          fontSize: type.caption,
                          fontWeight: "600",
                        }}
                      >
                        {numLabel}
                      </Text>
                      {answered ? (
                        <Icon
                          name="Check"
                          size={12}
                          color={active ? colors.accentForeground : accentText}
                        />
                      ) : skipped ? (
                        <Icon
                          name="MinusCircle"
                          size={12}
                          color={active ? colors.accentForeground : colors.foregroundMuted}
                        />
                      ) : null}
                      {marked ? (
                        <Icon
                          name="MessageCircleOff"
                          size={11}
                          color={active ? colors.accentForeground : accentText}
                        />
                      ) : null}
                    </Pressable>
                  );
                })}
              </View>

              <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                {deck.recommendedRemaining > 0 ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={`${fillRecLabel}（仅填入预览，不自动发送）`}
                    disabled={sending || dismissing}
                    {...deck.fillRecommendedButtonProps}
                    style={({ pressed }) => ({
                      height: 30,
                      paddingHorizontal: 10,
                      borderRadius: 7,
                      borderWidth: 1,
                      borderColor: accentText,
                      backgroundColor: pressed ? colors.surface2 : colors.surface0,
                      alignItems: "center",
                      justifyContent: "center",
                      opacity: sending || dismissing ? 0.5 : 1,
                    })}
                  >
                    <Text style={{ color: accentText, fontSize: type.caption, fontWeight: "600" }}>
                      {fillRecLabel}
                    </Text>
                  </Pressable>
                ) : null}
                <Text style={{ color: colors.foregroundMuted, fontSize: type.sm}}>
                  第 {safeActiveIndex + 1} / {item.questions.length} 题
                </Text>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="上一题"
                  disabled={sending || dismissing || safeActiveIndex === 0}
                  {...deck.buttonProps(() => deck.goTo(safeActiveIndex - 1))}
                  style={({ pressed }) => ({
                    width: 30,
                    height: 30,
                    borderRadius: 7,
                    borderWidth: 1,
                    borderColor: colors.border,
                    backgroundColor: pressed ? colors.surface2 : colors.surface1,
                    alignItems: "center",
                    justifyContent: "center",
                    opacity: sending || dismissing || safeActiveIndex === 0 ? 0.35 : 1,
                  })}
                >
                  <Icon name="ArrowLeft" size={14} color={colors.foreground} />
                </Pressable>
              </View>
            </View>

            <View>
              <View
                style={{
                  borderRadius: 14,
                  borderWidth: 1,
                  borderColor: colors.border,
                  backgroundColor: colors.surface1,
                  padding: compact ? 14 : 20,
                }}
              >
                {renderQuestionBody(currentQuestion, safeActiveIndex)}
              </View>
              {remainingBehind >= 1 ? (
                <View
                  style={{
                    height: 8,
                    marginHorizontal: 14,
                    borderBottomLeftRadius: 12,
                    borderBottomRightRadius: 12,
                    borderWidth: 1,
                    borderTopWidth: 0,
                    borderColor: colors.border,
                    backgroundColor: colors.surface1,
                    opacity: 0.72,
                  }}
                />
              ) : null}
              {remainingBehind >= 2 ? (
                <View
                  style={{
                    height: 7,
                    marginHorizontal: 28,
                    borderBottomLeftRadius: 10,
                    borderBottomRightRadius: 10,
                    borderWidth: 1,
                    borderTopWidth: 0,
                    borderColor: colors.border,
                    backgroundColor: colors.surface2,
                    opacity: 0.48,
                  }}
                />
              ) : null}
            </View>
          </View>
        ) : (
          renderQuestionBody(currentQuestion, 0)
        )}

        {showSpinOffToggle && spinOffTopic ? (
          <SpinOffToggleRow
            topic={spinOffTopic}
            checked={deck.spinOffSelected}
            disabled={sending || dismissing}
            compact={compact}
            theme={theme}
            toggleProps={deck.spinOffButtonProps}
          />
        ) : null}

        {isUncertainTextQuestion && item.kind === "text-question" ? (
          <View
            testID="text-question-uncertain-banner"
            style={{
              padding: 12,
              borderRadius: 8,
              borderWidth: 1,
              borderColor: colors.statusWarning,
              backgroundColor: colors.surface1,
              gap: 8,
            }}
          >
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
              <Icon name="AlertTriangle" size={15} color={colors.statusWarning} />
              <Text
                style={{
                  color: colors.statusWarning,
                  fontSize: type.sm,
                  fontWeight: "600",
                }}
              >
                回复回执待确认
              </Text>
            </View>
            <Text
              accessibilityRole="alert"
              style={{
                color: colors.foreground,
                fontSize: type.caption,
                lineHeight: type.lineHeight(type.caption, 1.45),
              }}
            >
              {item.deliveryError || "回执尚未确认，暂不自动重发。"}
            </Text>
            <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6 }}>
              <Pressable
                accessibilityRole="button"
                disabled={offline || resolvingUncertain}
                onPress={() => void handleResolveUncertain("recheck")}
                style={({ pressed }) => ({
                  paddingHorizontal: 9,
                  paddingVertical: 5,
                  borderRadius: 6,
                  borderWidth: 1,
                  borderColor: colors.border,
                  backgroundColor: pressed ? colors.surface2 : colors.surface0,
                  opacity: offline || resolvingUncertain ? 0.5 : 1,
                })}
              >
                <Text style={{ color: colors.foreground, fontSize: type.caption, fontWeight: "500" }}>
                  核对状态
                </Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                disabled={offline || resolvingUncertain}
                onPress={() => void handleResolveUncertain("retry")}
                style={({ pressed }) => ({
                  paddingHorizontal: 9,
                  paddingVertical: 5,
                  borderRadius: 6,
                  backgroundColor: colors.accent,
                  opacity: offline || resolvingUncertain ? 0.5 : pressed ? 0.85 : 1,
                })}
              >
                <Text style={{ color: colors.accentForeground, fontSize: type.caption, fontWeight: "600" }}>
                  确认重发
                </Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                disabled={offline || resolvingUncertain}
                onPress={() => void handleResolveUncertain("abandon")}
                style={({ pressed }) => ({
                  paddingHorizontal: 8,
                  paddingVertical: 5,
                  borderRadius: 6,
                  backgroundColor: pressed ? colors.surface2 : "transparent",
                  opacity: offline || resolvingUncertain ? 0.5 : 1,
                })}
              >
                <Text style={{ color: colors.foregroundMuted, fontSize: type.caption }}>
                  退回修改
                </Text>
              </Pressable>
            </View>
          </View>
        ) : null}

        {errorText ? (
          <View
            style={{
              padding: 12,
              borderRadius: 8,
              borderWidth: 1,
              borderColor: colors.statusDanger,
              backgroundColor: colors.surface1,
            }}
          >
            <Text accessibilityRole="alert" style={{ color: colors.statusDanger, fontSize: type.base, lineHeight: type.lineHeight(type.base, 1.45) }}>
              {errorText}
            </Text>
          </View>
        ) : null}
      </ScrollView>

      <View
        style={{
          paddingHorizontal: padH,
          paddingVertical: 12,
          borderTopWidth: 1,
          borderTopColor: colors.border,
          backgroundColor: colors.surface1,
          flexDirection: compact ? "column" : "row",
          alignItems: compact ? "stretch" : "center",
          justifyContent: "space-between",
          gap: compact ? 8 : 10,
        }}
      >
        <View style={{ flex: compact ? undefined : 1, minWidth: 0 }}>
          <Text
            numberOfLines={1}
            style={{
              color:
                deck.action.kind === "send" && deck.action.enabled && previewText
                  ? colors.foreground
                  : colors.foregroundMuted,
              fontSize: type.base,
              fontWeight:
                deck.action.kind === "send" && deck.action.enabled && previewText ? "500" : "400",
            }}
          >
            {footerHint}
          </Text>
        </View>

        <View
          style={{
            flexDirection: "row",
            flexWrap: compact ? "wrap" : "nowrap",
            alignItems: "center",
            justifyContent: compact ? "flex-end" : "flex-start",
            gap: 8,
          }}
        >
          {hasNext ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="暂缓本条，先看下一条"
              disabled={sending || dismissing}
              {...deck.buttonProps(() => onSkip(item))}
              style={({ pressed }) => ({
                minHeight: 40,
                paddingHorizontal: 12,
                borderRadius: 8,
                borderWidth: 1,
                borderColor: colors.border,
                backgroundColor: pressed ? colors.surface2 : colors.surface0,
                justifyContent: "center",
                opacity: sending || dismissing ? 0.5 : 1,
              })}
            >
              <Text style={{ color: colors.foregroundMuted, fontSize: type.sm, fontWeight: "500" }}>
                先看下一条
              </Text>
            </Pressable>
          ) : null}

          {isDeck ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={deck.currentSkipped ? "取消跳过此题" : "跳过此题"}
              disabled={sending || dismissing}
              {...deck.skipButtonProps}
              style={({ pressed }) => ({
                minHeight: 40,
                paddingHorizontal: 12,
                borderRadius: 8,
                borderWidth: 1,
                borderColor: deck.currentSkipped ? accentText : colors.border,
                backgroundColor: pressed ? colors.surface2 : colors.surface0,
                justifyContent: "center",
                opacity: sending || dismissing ? 0.5 : 1,
              })}
            >
              <Text
                style={{
                  color: deck.currentSkipped ? accentText : colors.foregroundMuted,
                  fontSize: type.base,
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
            accessibilityLabel={sending ? "发送中…" : primaryLabel}
            disabled={primaryDisabled}
            {...deck.primaryButtonProps}
            style={({ pressed }) => ({
              minHeight: 40,
              paddingHorizontal: 16,
              borderRadius: 8,
              backgroundColor: colors.accent,
              justifyContent: "center",
              alignItems: "center",
              flexDirection: "row",
              gap: 6,
              opacity: primaryDisabled && !sending ? 0.4 : pressed ? 0.85 : 1,
            })}
          >
            <Icon name={deck.action.kind === "send" ? "Send" : "ArrowRight"} size={14} color={colors.accentForeground} />
            <Text
              style={{
                color: colors.accentForeground,
                fontSize: type.base,
                fontWeight: "600",
              }}
            >
              {sending ? "发送中…" : primaryLabel}
            </Text>
          </Pressable>
        </View>
      </View>
    </View>
  );
}
