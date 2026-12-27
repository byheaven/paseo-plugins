import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, useToast } from "@getpaseo/plugin/client/ui";
import { useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { cardOpenedAt, formatCardAnchorLabel, type AskCardData } from "../shared/ask-card";
import { inferHistoryAnswersFromResponseText } from "../shared/history";
import { formatAnswerText } from "../shared/question-parser";
import { dedupeAnswerDisplayPrefixes } from "../shared/question-prefix";
import { formatCalendarTimestamp } from "../shared/time-buckets";
import { DecisionFeedbackButton } from "./decision-feedback-button";
import {
  useDecisionFeedback,
  useHostDecisionFeedbackSupported,
} from "./decision-feedback-store";
import { toggleDecisionFeedbackOnHost } from "./inbox-data";
import { QuestionRecord } from "./question-record";
import { QuestionStrip, type QuestionState } from "./question-strip";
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

function Questions({
  data,
  theme,
  compact,
  answers,
}: Pick<SettledAskCardProps, "data" | "theme" | "compact"> & {
  readonly answers?: AskCardData["answers"];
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
  const canToggleFeedback =
    Boolean(hostId && agentId) && (status === "answered" || status === "superseded");
  const feedbackSupported = useHostDecisionFeedbackSupported(hostId ?? "");
  const { feedback, version } = useDecisionFeedback({
    serverId: hostId ?? "",
    agentId: agentId ?? "",
    cardId: data.cardId,
    openedAt,
    fallbackFeedback: data.decisionFeedback,
    fallbackVersion: data.decisionFeedbackVersion,
  });
  const [toggling, setToggling] = useState(false);

  const handleToggleFeedback = async () => {
    if (!hostId || !agentId || toggling) return;
    const nextFeedback = feedback === "skip_next_time" ? null : "skip_next_time";
    setToggling(true);
    try {
      const result = await toggleDecisionFeedbackOnHost({
        serverId: hostId,
        agentId,
        cardId: data.cardId,
        openedAt,
        ...(data.answeredAt ? { settledAt: data.answeredAt } : {}),
        nextFeedback,
        expectedVersion: version,
      });
      if (result.conflict) {
        toast.show("标注已在其他设备更新，已同步最新状态", { variant: "info" });
      } else {
        toast.show(
          result.feedback === "skip_next_time" ? "已标：下次同类直接做" : "已取消标注",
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
        <Icon name="CheckCircle2" size={15} color={colors.statusSuccess} />
        <Text style={{ flex: 1, color: colors.foreground, fontSize: type.sm, fontWeight: "600" }}>
          {status === "superseded" ? "已通过对话回复" : "已回复"}
          {data.questions.length > 1 ? ` · ${data.questions.length} 题` : ""}
        </Text>
        {Number.isFinite(settledAtMs) ? (
          <Text style={{ color: colors.foregroundMuted, fontSize: type.sm }}>
            {formatCalendarTimestamp(settledAtMs, Date.now())}
            {status === "answered" ? " 提交" : ""}
          </Text>
        ) : null}
        {canToggleFeedback && feedbackSupported ? (
          <DecisionFeedbackButton
            active={feedback === "skip_next_time"}
            busy={toggling}
            compact={compact}
            size="sm"
            theme={theme}
            testID="settled-card-decision-feedback-toggle"
            onPress={() => void handleToggleFeedback()}
          />
        ) : null}
      </View>
      <Questions data={data} answers={answers} theme={theme} compact={compact} />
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
