import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/ui";
import { Pressable, Text, View, type PressableProps } from "react-native";
import type { ParsedQuestion } from "../shared/types";
import { accentTextColor, typeScale } from "./theme";

export type QuestionState = "answered" | "skipped" | "open" | null;

const STATE_LABELS = { answered: "已答", skipped: "已跳过", open: "待答" } as const;

interface QuestionStripProps {
  readonly questions: readonly ParsedQuestion[];
  readonly index: number;
  readonly stateOf: (question: ParsedQuestion) => QuestionState;
  readonly markedNoAsk?: (question: ParsedQuestion) => boolean;
  readonly pressProps: (index: number) => Pick<PressableProps, "onPress">;
  readonly theme: PluginTheme;
  readonly compact: boolean;
  readonly disabled?: boolean;
}

/** The numbered steps of a card with several questions, the same before and after it is answered. */
export function QuestionStrip({
  questions,
  index,
  stateOf,
  markedNoAsk,
  pressProps,
  theme,
  compact,
  disabled = false,
}: QuestionStripProps) {
  const colors = theme.colors;
  const accentText = accentTextColor(theme);
  const type = typeScale(theme, compact);
  const size = compact ? 34 : 28;
  return (
    <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6 }}>
      {questions.map((question, at) => {
        const active = at === index;
        const state = stateOf(question);
        const marked = markedNoAsk?.(question) === true;
        const number = question.number ?? at + 1;
        return (
          <Pressable
            key={question.id}
            accessibilityRole="button"
            accessibilityLabel={`第 ${number} 题${state ? `，${STATE_LABELS[state]}` : ""}${marked ? "，已标不再问" : ""}`}
            accessibilityState={{ selected: active }}
            disabled={disabled}
            {...pressProps(at)}
            style={{
              minWidth: size,
              minHeight: size,
              paddingHorizontal: 10,
              paddingVertical: compact ? 6 : 5,
              borderRadius: 8,
              borderWidth: 1,
              borderColor: active ? accentText : colors.border,
              backgroundColor: active ? colors.surface2 : colors.surface0,
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "center",
              gap: 4,
              opacity: state === "skipped" && !active ? 0.72 : 1,
            }}
          >
            <Text
              style={{
                color: colors.foreground,
                fontSize: type.caption,
                fontWeight: active ? "700" : "500",
              }}
            >
              {number}
            </Text>
            {state === "answered" ? (
              <Icon name="Check" size={12} color={accentText} />
            ) : state === "skipped" ? (
              <Icon name="MinusCircle" size={12} color={colors.foregroundMuted} />
            ) : null}
            {marked ? (
              <Icon name="MessageCircleOff" size={11} color={accentText} />
            ) : null}
          </Pressable>
        );
      })}
    </View>
  );
}
