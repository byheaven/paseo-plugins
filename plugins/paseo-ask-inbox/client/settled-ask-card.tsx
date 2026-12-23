import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { formatCardAnchorLabel, type AskCardData } from "../shared/ask-card";
import { inferHistoryAnswersFromResponseText } from "../shared/history";
import { dedupeAnswerDisplayPrefixes } from "../shared/question-prefix";
import { formatContextualTimestamp } from "../shared/time-buckets";
import { QuestionRecord } from "./question-record";
import { typeScale } from "./theme";

export type SettledCardStatus = Exclude<AskCardData["status"], "pending"> | "stale";

interface SettledAskCardProps {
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
  const isDeck = data.questions.length > 1;
  return (
    <View style={{ gap: compact ? 14 : 18 }}>
      {data.questions.map((question) => (
        <QuestionRecord
          key={question.id}
          inline
          question={question}
          displayNumber={isDeck ? question.number : null}
          answer={answers?.[question.id]}
          theme={theme}
          compact={compact}
        />
      ))}
    </View>
  );
}

function AnsweredCard({ data, status, theme, compact }: SettledAskCardProps) {
  const colors = theme.colors;
  const type = typeScale(theme, compact);
  // Cards from older versions kept only the text of the answer.
  const answers = useMemo(
    () =>
      data.answers ??
      (status === "answered"
        ? inferHistoryAnswersFromResponseText(data.questions, data.answeredText ?? "")
        : {}),
    [data.answers, data.answeredText, data.questions, status],
  );
  const reply = Object.keys(answers).length ? "" : (data.answeredText ?? "").trim();
  const settledAtMs = Date.parse(data.answeredAt ?? "");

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
          <Text style={{ color: colors.foregroundMuted, fontSize: type.caption }}>
            {formatContextualTimestamp(settledAtMs, Date.now())}
          </Text>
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
