import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/ui";
import type { ReactNode } from "react";
import { Text, View } from "react-native";
import {
  formatQuestionHeading,
  stripOptionLetterPrefix,
} from "../shared/question-prefix";
import type { HistoryQuestionAnswer, ParsedQuestion } from "../shared/types";
import { accentTextColor, typeScale } from "./theme";

interface QuestionRecordProps {
  readonly question: ParsedQuestion;
  readonly displayNumber: number | null;
  readonly answer?: HistoryQuestionAnswer;
  readonly theme: PluginTheme;
  readonly compact: boolean;
  /** Inside a card that already has a frame and a status, only the choice stands out. */
  readonly inline?: boolean;
  readonly trailing?: ReactNode;
}

/** One asked question as it stood, with every option and what the person chose. */
export function QuestionRecord({
  question,
  displayNumber,
  answer,
  theme,
  compact,
  inline = false,
  trailing,
}: QuestionRecordProps) {
  const colors = theme.colors;
  const type = typeScale(theme, compact);
  const accentText = accentTextColor(theme);
  const letters = answer?.letters ?? [];
  const note = answer?.customText?.trim() ?? "";
  const skipped = answer?.skipped === true;

  let status: { label: string; color: string } | null = null;
  if (skipped) status = { label: "已跳过", color: colors.foregroundMuted };
  else if (inline) status = null;
  else if (letters.length > 0) status = { label: `已选 ${letters.join("+")}`, color: accentText };
  else if (note) status = { label: "自定义回复", color: accentText };

  return (
    <View
      testID={`inbox-history-question-${question.id}`}
      style={[
        { gap: inline ? 8 : 10 },
        !inline && {
          borderRadius: 12,
          borderWidth: 1,
          borderColor: colors.border,
          backgroundColor: colors.surface1,
          padding: compact ? 14 : 16,
        },
      ]}
    >
      <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 8 }}>
        <Text
          selectable
          style={{
            flex: 1,
            color: colors.foreground,
            fontSize: type.content,
            lineHeight: type.lineHeight(type.content, 1.45),
            fontWeight: "600",
          }}
        >
          {formatQuestionHeading(question.title, displayNumber)}
        </Text>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 5, marginTop: 1, flexShrink: 0 }}>
          {question.multiSelect ? (
            <Tag color={colors.foregroundMuted} fill={colors.surface2} size={type.badge}>
              可多选
            </Tag>
          ) : null}
          {status ? (
            <Tag
              color={status.color}
              fill={colors.surface0}
              border={colors.border}
              size={type.badge}
            >
              {status.label}
            </Tag>
          ) : null}
          {trailing}
        </View>
      </View>

      {question.options.length > 0 ? (
        <View style={{ gap: inline ? 2 : 7 }}>
          {question.options.map((option) => {
            const chosen = letters.includes(option.letter.toUpperCase());
            const quiet = inline && !chosen;
            const frame = chosen ? colors.accent : quiet ? "transparent" : colors.border;
            return (
              <View
                key={option.letter}
                testID={`inbox-history-option-${question.id}-${option.letter}`}
                accessibilityState={{ selected: chosen }}
                style={{
                  paddingHorizontal: inline ? 10 : 12,
                  paddingVertical: inline ? 7 : 10,
                  borderRadius: 9,
                  borderWidth: chosen ? 1.5 : 1,
                  borderColor: frame,
                  backgroundColor: chosen
                    ? colors.surface2
                    : quiet
                      ? "transparent"
                      : colors.surface0,
                  flexDirection: "row",
                  alignItems: "flex-start",
                  gap: 10,
                }}
              >
                <View
                  style={{
                    width: 24,
                    height: 24,
                    borderRadius: question.multiSelect ? 6 : 12,
                    borderWidth: 1,
                    borderColor: chosen ? colors.accent : colors.border,
                    backgroundColor: chosen ? colors.accent : colors.surface1,
                    alignItems: "center",
                    justifyContent: "center",
                    marginTop: 1,
                  }}
                >
                  <Text
                    style={{
                      color: chosen ? colors.accentForeground : colors.foregroundMuted,
                      fontSize: type.caption,
                      fontWeight: "700",
                    }}
                  >
                    {option.letter}
                  </Text>
                </View>

                <View style={{ flex: 1, gap: 3 }}>
                  <View
                    style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6 }}
                  >
                    <Text
                      selectable
                      style={{
                        flexShrink: 1,
                        color: quiet ? colors.foregroundMuted : colors.foreground,
                        fontSize: type.base,
                        lineHeight: type.lineHeight(type.base, 1.45),
                        fontWeight: chosen ? "600" : "500",
                      }}
                    >
                      {stripOptionLetterPrefix(option.label, option.letter)}
                    </Text>
                    {chosen ? (
                      <Tag
                        color={colors.accentForeground}
                        fill={colors.accent}
                        size={type.badge}
                        icon="Check"
                      >
                        已选
                      </Tag>
                    ) : null}
                    {option.recommended ? (
                      <Tag
                        color={inline ? colors.foregroundMuted : accentText}
                        border={inline ? colors.border : accentText}
                        fill={colors.surface1}
                        size={type.badge}
                      >
                        推荐
                      </Tag>
                    ) : null}
                  </View>
                  {option.description ? (
                    <Text
                      selectable
                      style={{
                        color: colors.foregroundMuted,
                        fontSize: type.sm,
                        lineHeight: type.lineHeight(type.sm, 1.45),
                      }}
                    >
                      {option.description}
                    </Text>
                  ) : null}
                </View>
              </View>
            );
          })}
        </View>
      ) : null}

      {note ? (
        <View
          style={{
            borderLeftWidth: 2,
            borderLeftColor: colors.accent,
            backgroundColor: colors.surface0,
            paddingHorizontal: 11,
            paddingVertical: 8,
            borderRadius: 6,
            gap: 3,
          }}
        >
          <Text style={{ color: accentText, fontSize: type.caption, fontWeight: "600" }}>
            {letters.length > 0 ? "补充说明" : "自定义回复"}
          </Text>
          <Text
            selectable
            style={{
              color: colors.foreground,
              fontSize: type.base,
              lineHeight: type.lineHeight(type.base, 1.45),
            }}
          >
            {note}
          </Text>
        </View>
      ) : null}
    </View>
  );
}

function Tag({
  color,
  fill,
  border,
  size,
  icon,
  children,
}: {
  readonly color: string;
  readonly fill: string;
  readonly border?: string;
  readonly size: number;
  readonly icon?: "Check";
  readonly children: ReactNode;
}) {
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 3,
        paddingHorizontal: 6,
        paddingVertical: 1,
        borderRadius: 5,
        borderWidth: 1,
        borderColor: border ?? fill,
        backgroundColor: fill,
      }}
    >
      {icon ? <Icon name={icon} size={10} color={color} /> : null}
      <Text style={{ color, fontSize: size, fontWeight: "600" }}>{children}</Text>
    </View>
  );
}
