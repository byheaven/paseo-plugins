import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, useToast } from "@getpaseo/plugin/client/ui";
import { useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  cardOpenedAt,
  formatCardAnchorLabel,
  isProvisionalSettledCard,
  type AskCardData,
} from "../shared/ask-card";
import { formatChosenAnswerSnapshot } from "../shared/decision-feedback";
import { inferHistoryAnswersFromResponseText } from "../shared/history";
import { formatAnswerText } from "../shared/question-parser";
import { dedupeAnswerDisplayPrefixes } from "../shared/question-prefix";
import { formatCalendarTimestamp } from "../shared/time-buckets";
import type { HistoryQuestionAnswer, ParsedQuestion } from "../shared/types";
import { DecisionFeedbackButton } from "./decision-feedback-button";
import {
  useCardMarkedQuestionsSummary,
  useHostDecisionFeedbackSupported,
  useHostPerQuestionFeedbackSupported,
  useQuestionDecisionFeedback,
} from "./decision-feedback-store";
import {
  toggleDecisionFeedbackOnHost,
  toggleQuestionDecisionFeedbackOnHost,
} from "./inbox-data";
import { resolveUncertainOutboxOnHost, retryCardSpinOffOnHost } from "./rpc-bridge";
import { QuestionRecord } from "./question-record";
import { QuestionStrip, type QuestionState } from "./question-strip";
import { SettledSpinOffBanner } from "./spin-off-toggle";
import { typeScale } from "./theme";

export type SettledCardStatus = Exclude<AskCardData["status"], "pending"> | "stale";

interface SettledAskCardProps {
  readonly hostId?: string;
  readonly agentId?: string;
  readonly data: AskCardData;
  readonly status: SettledCardStatus;
  readonly theme: PluginTheme;
  readonly compact: boolean;
}

function unansweredLabel({ data, status }: SettledAskCardProps): string | null {
  if (status === "dismissed") return "已忽略";
  if (status === "stale") return "此题已处理";
  return status === "superseded" && data.reason === "replacement" ? "已被新问题替换" : null;
}

/** A settled question card as part of the conversation. Reading it never sends or edits anything. */
export function SettledAskCard(props: SettledAskCardProps) {
  const label = unansweredLabel(props);
  return label ? <UnansweredBar {...props} label={label} /> : <AnsweredCard {...props} />;
}

function SettledQuestionFeedbackToggle({
  hostId,
  agentId,
  data,
  question,
  questionIndex,
  answer,
  theme,
  compact,
}: {
  readonly hostId: string;
  readonly agentId: string;
  readonly data: AskCardData;
  readonly question: ParsedQuestion;
  readonly questionIndex: number;
  readonly answer?: HistoryQuestionAnswer;
  readonly theme: PluginTheme;
  readonly compact: boolean;
}) {
  const toast = useToast();
  const openedAt = cardOpenedAt(data);
  const isSingleQuestion = data.questions.length === 1;
  const {
    active,
    questionFeedback,
    questionVersion,
    legacyCardActive,
    legacyCardVersion,
  } = useQuestionDecisionFeedback({
    serverId: hostId,
    agentId,
    cardId: data.cardId,
    openedAt,
    questionId: question.id,
    isSingleQuestion,
    fallbackQuestionFeedback: data.questionFeedback,
    fallbackCardFeedback: data.decisionFeedback,
    fallbackCardVersion: data.decisionFeedbackVersion,
  });
  const [toggling, setToggling] = useState(false);

  const handleToggle = async () => {
    if (toggling) return;
    const nextFeedback = active ? null : "skip_next_time";
    setToggling(true);
    try {
      const result = await toggleQuestionDecisionFeedbackOnHost({
        serverId: hostId,
        agentId,
        cardId: data.cardId,
        openedAt,
        ...(data.answeredAt ? { settledAt: data.answeredAt } : {}),
        questionId: question.id,
        questionIndex,
        questionTitle: question.title,
        chosenAnswer: formatChosenAnswerSnapshot(question, answer),
        nextFeedback,
        expectedVersion: questionVersion,
        questionRecordActive: questionFeedback === "skip_next_time",
        ...(nextFeedback === null && legacyCardActive
          ? { alsoRevokeLegacyCard: { expectedVersion: legacyCardVersion } }
          : {}),
      });
      if (result.conflict) {
        toast.show("标注已在其他设备更新，已同步最新状态", { variant: "info" });
      } else {
        toast.show(
          result.feedback === "skip_next_time" ? "已标：下次不再问" : "已取消标注",
          { variant: "default" },
        );
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "保存标注失败");
    } finally {
      setToggling(false);
    }
  };

  return (
    <DecisionFeedbackButton
      active={active}
      busy={toggling}
      compact={compact}
      size="sm"
      theme={theme}
      testID={`settled-card-decision-feedback-toggle-${question.id}`}
      onPress={() => void handleToggle()}
    />
  );
}

function Questions({
  hostId,
  agentId,
  data,
  theme,
  compact,
  answers,
  canToggleFeedback = false,
  markedQuestionIds,
}: Pick<SettledAskCardProps, "hostId" | "agentId" | "data" | "theme" | "compact"> & {
  readonly answers?: AskCardData["answers"];
  readonly canToggleFeedback?: boolean;
  readonly markedQuestionIds?: ReadonlySet<string>;
}) {
  const { questions } = data;
  const [selected, setSelected] = useState(0);
  // A chat read at its end stays pinned there, so a card that shrinks and grows would move its buttons.
  const [tallest, setTallest] = useState(0);
  const index = Math.min(selected, questions.length - 1);
  const question = questions[index]!;
  const isDeck = questions.length > 1;
  const stateOf = ({ id }: { readonly id: string }): QuestionState => {
    const answer = answers?.[id];
    if (!answer) return null;
    return answer.skipped ? "skipped" : "answered";
  };
  return (
    <View style={{ gap: compact ? 10 : 12 }}>
      {isDeck ? (
        <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 8 }}>
          <View style={{ flex: 1 }}>
            <QuestionStrip
              questions={questions}
              index={index}
              stateOf={stateOf}
              markedNoAsk={
                markedQuestionIds ? (q) => markedQuestionIds.has(q.id) : undefined
              }
              pressProps={(at) => ({ onPress: () => setSelected(at) })}
              theme={theme}
              compact={compact}
            />
          </View>
          <View style={{ flexDirection: "row", gap: 2 }}>
            <StepButton
              label="上一题"
              icon="ChevronLeft"
              disabled={index === 0}
              onPress={() => setSelected(index - 1)}
              theme={theme}
              compact={compact}
            />
            <StepButton
              label="下一题"
              icon="ChevronRight"
              disabled={index === questions.length - 1}
              onPress={() => setSelected(index + 1)}
              theme={theme}
              compact={compact}
            />
          </View>
        </View>
      ) : null}
      <View
        style={isDeck ? { minHeight: tallest } : null}
        onLayout={({ nativeEvent }) =>
          setTallest((height) => Math.max(height, nativeEvent.layout.height))
        }
      >
        <QuestionRecord
          key={question.id}
          inline
          question={question}
          displayNumber={isDeck ? question.number : null}
          answer={answers?.[question.id]}
          theme={theme}
          compact={compact}
          trailing={
            canToggleFeedback && hostId && agentId ? (
              <SettledQuestionFeedbackToggle
                hostId={hostId}
                agentId={agentId}
                data={data}
                question={question}
                questionIndex={index}
                answer={answers?.[question.id]}
                theme={theme}
                compact={compact}
              />
            ) : undefined
          }
        />
      </View>
    </View>
  );
}

function StepButton({
  label,
  icon,
  disabled,
  onPress,
  theme,
  compact,
}: Pick<SettledAskCardProps, "theme" | "compact"> & {
  readonly label: string;
  readonly icon: "ChevronLeft" | "ChevronRight";
  readonly disabled: boolean;
  readonly onPress: () => void;
}) {
  const size = compact ? 34 : 28;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled }}
      disabled={disabled}
      hitSlop={4}
      onPress={onPress}
      style={({ pressed }) => ({
        width: size,
        height: size,
        borderRadius: 8,
        alignItems: "center",
        justifyContent: "center",
        backgroundColor: pressed ? theme.colors.surface2 : "transparent",
        opacity: disabled ? 0.35 : 1,
      })}
    >
      <Icon name={icon} size={16} color={theme.colors.foregroundMuted} />
    </Pressable>
  );
}

/** Older versions kept only the text of the answer. Show that text too unless the choices say it all. */
function readAnswer(data: AskCardData, status: SettledCardStatus) {
  const text = (data.answeredText ?? "").trim();
  if (data.answers) return { answers: data.answers, reply: "" };
  if (status !== "answered") return { answers: {}, reply: text };
  const inferred = inferHistoryAnswersFromResponseText(data.questions, text);
  const draft = Object.fromEntries(
    Object.entries(inferred).map(([id, answer]) => [
      id,
      { ...answer, skipped: answer.skipped === true, useCustom: !answer.letters.length },
    ]),
  );
  const compact = (value: string) => dedupeAnswerDisplayPrefixes(value).replace(/\s+/g, "");
  const exact = [true, false].some(
    (includeOptionLabels) =>
      compact(formatAnswerText(data.questions, draft, { includeOptionLabels })) === compact(text),
  );
  if (exact) return { answers: inferred, reply: "" };
  const choices = Object.fromEntries(
    Object.entries(inferred).map(([id, answer]) => [id, { ...answer, customText: "" }]),
  );
  return { answers: choices, reply: text };
}

function AnsweredCard({ hostId, agentId, data, status, theme, compact }: SettledAskCardProps) {
  const colors = theme.colors;
  const type = typeScale(theme, compact);
  const toast = useToast();
  const { answers, reply } = useMemo(() => readAnswer(data, status), [data, status]);
  const settledAtMs = Date.parse(data.answeredAt ?? "");
  const openedAt = cardOpenedAt(data);
  const isProvisional = isProvisionalSettledCard(data);
  const isDelivering = data.deliveryStatus === "delivering";
  const isUncertain = data.deliveryStatus === "uncertain";
  const eligible =
    !isProvisional &&
    Boolean(hostId && agentId) &&
    (status === "answered" || status === "superseded");
  const [resolvingUncertain, setResolvingUncertain] = useState(false);
  const [retryingSpinOff, setRetryingSpinOff] = useState(false);

  const handleRetrySpinOff = async () => {
    if (!hostId || !agentId || retryingSpinOff) return;
    setRetryingSpinOff(true);
    try {
      const res = await retryCardSpinOffOnHost(hostId, {
        agentId,
        cardId: data.cardId,
        openedAt,
      });
      if (res.ok && res.status === "sent") {
        toast.show(`已交办 ${res.botName || "项目协调者"}`, { variant: "success" });
      } else {
        toast.error(res.error ?? "重试交办失败");
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "重试交办失败");
    } finally {
      setRetryingSpinOff(false);
    }
  };

  const handleResolveUncertain = async (action: "recheck" | "retry" | "abandon") => {
    if (!hostId || !agentId || !data.deliveryAttemptId || resolvingUncertain) return;
    setResolvingUncertain(true);
    try {
      const res = await resolveUncertainOutboxOnHost(hostId, {
        agentId,
        outboxId: data.deliveryAttemptId,
        action,
      });
      if (!res.ok) {
        toast.error(res.error ?? "操作失败");
      } else if (res.deliveryStatus === "delivered") {
        toast.show("已确认回复送达", { variant: "success" });
      } else if (res.deliveryStatus === "queued") {
        toast.show("已重新加入投递队列", { variant: "info" });
      } else if (res.deliveryStatus === "abandoned") {
        toast.show("已退回待答卡，可修改后重新发送", { variant: "default" });
      } else {
        toast.show("尚未在队列或对话中看到回执", { variant: "info" });
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "操作失败");
    } finally {
      setResolvingUncertain(false);
    }
  };
  const legacyFeedbackSupported = useHostDecisionFeedbackSupported(hostId ?? "");
  const perQuestionSupported = useHostPerQuestionFeedbackSupported(hostId ?? "");
  const questionIds = useMemo(() => data.questions.map((q) => q.id), [data.questions]);
  const summary = useCardMarkedQuestionsSummary({
    serverId: hostId ?? "",
    agentId: agentId ?? "",
    cardId: data.cardId,
    openedAt,
    questionIds,
    fallbackQuestionFeedback: data.questionFeedback,
    fallbackCardFeedback: data.decisionFeedback,
    fallbackCardVersion: data.decisionFeedbackVersion,
  });
  const showLegacyMultiRevoke =
    eligible &&
    legacyFeedbackSupported &&
    data.questions.length > 1 &&
    summary.legacyCardActive;
  const [revokingLegacy, setRevokingLegacy] = useState(false);

  const handleRevokeLegacyCard = async () => {
    if (!hostId || !agentId || revokingLegacy) return;
    setRevokingLegacy(true);
    try {
      const result = await toggleDecisionFeedbackOnHost({
        serverId: hostId,
        agentId,
        cardId: data.cardId,
        openedAt,
        ...(data.answeredAt ? { settledAt: data.answeredAt } : {}),
        nextFeedback: null,
        expectedVersion: summary.legacyCardVersion,
      });
      if (result.conflict) {
        toast.show("标注已在其他设备更新，已同步最新状态", { variant: "info" });
      } else {
        toast.show("已取消旧版整卡标注", { variant: "default" });
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "取消标注失败");
    } finally {
      setRevokingLegacy(false);
    }
  };

  return (
    <View
      testID="ask-card-answered"
      style={{
        marginVertical: compact ? 4 : 8,
        borderRadius: compact ? 12 : 14,
        borderWidth: 1,
        borderColor: colors.border,
        backgroundColor: colors.surface1,
        padding: compact ? 12 : 16,
        gap: compact ? 10 : 12,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
        <Icon
          name={isUncertain ? "AlertTriangle" : isDelivering ? "Clock" : "CheckCircle2"}
          size={15}
          color={
            isUncertain
              ? colors.statusWarning
              : isDelivering
                ? colors.foregroundMuted
                : colors.statusSuccess
          }
        />
        <Text
          style={{
            flex: 1,
            color: isUncertain ? colors.statusWarning : colors.foreground,
            fontSize: type.sm,
            fontWeight: "600",
          }}
        >
          {isUncertain
            ? "回执待确认"
            : isDelivering
              ? "投递中…"
              : status === "superseded"
                ? "已通过对话回复"
                : "已回复"}
          {data.questions.length > 1 ? ` · ${data.questions.length} 题` : ""}
        </Text>
        {!isProvisional && Number.isFinite(settledAtMs) ? (
          <Text style={{ color: colors.foregroundMuted, fontSize: type.sm }}>
            {formatCalendarTimestamp(settledAtMs, Date.now())}
            {status === "answered" ? " 提交" : ""}
          </Text>
        ) : null}
        {showLegacyMultiRevoke ? (
          <DecisionFeedbackButton
            active={true}
            busy={revokingLegacy}
            compact={compact}
            size="sm"
            theme={theme}
            label="已标整卡（旧版）：点击取消"
            testID="settled-card-legacy-decision-feedback-revoke"
            onPress={() => void handleRevokeLegacyCard()}
          />
        ) : null}
      </View>
      {isUncertain ? (
        <View
          testID="settled-card-uncertain-banner"
          style={{
            paddingHorizontal: 10,
            paddingVertical: 8,
            borderRadius: 8,
            borderWidth: 1,
            borderColor: colors.statusWarning,
            backgroundColor: colors.surface0,
            gap: 8,
          }}
        >
          <Text style={{ color: colors.foreground, fontSize: type.caption, lineHeight: type.lineHeight(type.caption, 1.45) }}>
            {data.deliveryError || "回执尚未确认，暂不自动重发。"}
          </Text>
          {data.deliveryAttemptId && hostId && agentId ? (
            <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6 }}>
              <Pressable
                accessibilityRole="button"
                disabled={resolvingUncertain}
                onPress={() => void handleResolveUncertain("recheck")}
                style={({ pressed }) => ({
                  paddingHorizontal: 9,
                  paddingVertical: 4,
                  borderRadius: 6,
                  borderWidth: 1,
                  borderColor: colors.border,
                  backgroundColor: pressed ? colors.surface2 : colors.surface1,
                  opacity: resolvingUncertain ? 0.5 : 1,
                })}
              >
                <Text style={{ color: colors.foreground, fontSize: type.caption, fontWeight: "500" }}>
                  核对状态
                </Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                disabled={resolvingUncertain}
                onPress={() => void handleResolveUncertain("retry")}
                style={({ pressed }) => ({
                  paddingHorizontal: 9,
                  paddingVertical: 4,
                  borderRadius: 6,
                  backgroundColor: colors.accent,
                  opacity: resolvingUncertain ? 0.5 : pressed ? 0.85 : 1,
                })}
              >
                <Text style={{ color: colors.accentForeground, fontSize: type.caption, fontWeight: "600" }}>
                  确认重发
                </Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                disabled={resolvingUncertain}
                onPress={() => void handleResolveUncertain("abandon")}
                style={({ pressed }) => ({
                  paddingHorizontal: 8,
                  paddingVertical: 4,
                  borderRadius: 6,
                  backgroundColor: pressed ? colors.surface2 : "transparent",
                  opacity: resolvingUncertain ? 0.5 : 1,
                })}
              >
                <Text style={{ color: colors.foregroundMuted, fontSize: type.caption }}>
                  退回修改
                </Text>
              </Pressable>
            </View>
          ) : null}
        </View>
      ) : null}
      <Questions
        hostId={hostId}
        agentId={agentId}
        data={data}
        answers={answers}
        theme={theme}
        compact={compact}
        canToggleFeedback={eligible && perQuestionSupported}
        markedQuestionIds={perQuestionSupported ? summary.markedQuestionIds : undefined}
      />
      {reply ? (
        <Text
          selectable
          style={{
            color: colors.foreground,
            fontSize: type.base,
            lineHeight: type.lineHeight(type.base, 1.45),
          }}
        >
          {dedupeAnswerDisplayPrefixes(reply)}
        </Text>
      ) : null}
      {data.spinOffDispatch ? (
        <SettledSpinOffBanner
          topic={data.spinOffTopic}
          dispatch={data.spinOffDispatch}
          retrying={retryingSpinOff}
          onRetry={
            data.spinOffDispatch.status === "failed" && !isProvisional && hostId && agentId
              ? () => void handleRetrySpinOff()
              : undefined
          }
          compact={compact}
          theme={theme}
        />
      ) : null}
    </View>
  );
}

function UnansweredBar({
  data,
  theme,
  compact,
  label,
}: SettledAskCardProps & { readonly label: string }) {
  const [expanded, setExpanded] = useState(false);
  const colors = theme.colors;
  const type = typeScale(theme, compact);
  const title = formatCardAnchorLabel(data, 160);

  return (
    <View
      testID="ask-card-dismissed"
      style={{
        marginVertical: 4,
        borderRadius: 10,
        backgroundColor: colors.surface1,
        overflow: "hidden",
      }}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${label}：${title}`}
        accessibilityState={{ expanded }}
        onPress={() => setExpanded((open) => !open)}
        style={({ pressed }) => ({
          minHeight: compact ? 44 : 36,
          paddingHorizontal: 12,
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          backgroundColor: pressed ? colors.surface2 : "transparent",
        })}
      >
        <Icon name="MinusCircle" size={14} color={colors.foregroundMuted} />
        <Text
          numberOfLines={1}
          style={{ flex: 1, color: colors.foregroundMuted, fontSize: type.sm }}
        >
          {label} · {title}
        </Text>
        <Icon
          name={expanded ? "ChevronUp" : "ChevronDown"}
          size={14}
          color={colors.foregroundMuted}
        />
      </Pressable>
      {expanded ? (
        <View style={{ paddingHorizontal: compact ? 12 : 16, paddingTop: 4, paddingBottom: 14 }}>
          <Questions data={data} theme={theme} compact={compact} />
        </View>
      ) : null}
    </View>
  );
}
