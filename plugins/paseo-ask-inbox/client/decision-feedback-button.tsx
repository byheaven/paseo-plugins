import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/ui";
import { Platform, Pressable } from "react-native";
import { accentTextColor } from "./theme";

export interface DecisionFeedbackButtonProps {
  readonly active: boolean;
  readonly disabled?: boolean;
  readonly busy?: boolean;
  readonly compact?: boolean;
  readonly size?: "sm" | "md";
  readonly theme: PluginTheme;
  readonly label?: string;
  readonly testID?: string;
  readonly onPress: () => void;
}

/**
 * Quiet icon-only toggle marking a question or approval as "don't ask next time".
 * Keeps normal cards visually clean without adding persistent prose or extra steps.
 */
export function DecisionFeedbackButton({
  active,
  disabled = false,
  busy = false,
  compact = false,
  size = "sm",
  theme,
  label: labelOverride,
  testID = "decision-feedback-toggle",
  onPress,
}: DecisionFeedbackButtonProps) {
  const colors = theme.colors;
  const accentText = accentTextColor(theme);
  const boxSize = size === "md" ? (compact ? 36 : 38) : compact ? 32 : 26;
  const iconSize = size === "md" ? 15 : 14;
  const label =
    labelOverride ?? (active ? "已标：下次不再问（点击取消）" : "下次不再问");
  const webTooltip = Platform.OS === "web" ? ({ title: label } as Record<string, string>) : null;

  return (
    <Pressable
      testID={testID}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ selected: active, disabled: disabled || busy, busy }}
      disabled={disabled || busy}
      hitSlop={4}
      onPress={onPress}
      {...webTooltip}
      style={({ pressed }) => ({
        width: boxSize,
        height: boxSize,
        borderRadius: size === "md" ? 8 : 7,
        borderWidth: 1,
        borderColor: active ? accentText : pressed ? colors.border : "transparent",
        backgroundColor: active
          ? colors.surface2
          : pressed
            ? colors.surface2
            : "transparent",
        alignItems: "center",
        justifyContent: "center",
        opacity: disabled || busy ? 0.45 : active ? 1 : 0.72,
      })}
    >
      <Icon
        name="MessageCircleOff"
        size={iconSize}
        color={active ? accentText : colors.foregroundMuted}
      />
    </Pressable>
  );
}
