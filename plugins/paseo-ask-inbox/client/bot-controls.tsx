import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useState, type ReactNode } from "react";
import { Pressable, Text, View, type PressableProps } from "react-native";
import { accentTextColor, typeScale } from "./theme";

export const MONO_FONT = "Menlo, Consolas, monospace";

export interface BotControlTheme {
  readonly theme: PluginTheme;
  readonly compact: boolean;
}

export function BotActionButton({
  icon,
  label,
  onPress,
  tone = "accent",
  disabled = false,
  accessibilityLabel,
  testID,
  theme,
  compact,
}: BotControlTheme & {
  readonly icon?: string;
  readonly label: string;
  readonly onPress: () => void;
  readonly tone?: "accent" | "primary" | "muted" | "danger";
  readonly disabled?: boolean;
  readonly accessibilityLabel?: string;
  readonly testID?: string;
}) {
  const { colors } = theme;
  const type = typeScale(theme, compact);
  const color = {
    accent: accentTextColor(theme),
    primary: colors.accentForeground,
    muted: colors.foregroundMuted,
    danger: colors.statusDanger,
  }[tone];
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? label}
      accessibilityState={{ disabled }}
      testID={testID}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => ({
        minHeight: compact ? 44 : 28,
        paddingHorizontal: 9,
        borderRadius: 7,
        flexDirection: "row",
        alignItems: "center",
        gap: 5,
        flexShrink: 0,
        opacity: disabled ? 0.5 : pressed && tone === "primary" ? 0.85 : 1,
        backgroundColor:
          tone === "primary" ? colors.accent : pressed ? colors.surface2 : "transparent",
      })}
    >
      {icon ? <Icon name={icon} size={compact ? 16 : 14} color={color} /> : null}
      <Text style={{ color, fontSize: type.sm, fontWeight: tone === "muted" ? "500" : "600" }}>
        {label}
      </Text>
    </Pressable>
  );
}

/** A secondary icon button. It appears on hover or keyboard focus, and always on touch layouts. */
export function RevealIconButton({
  icon,
  label,
  revealed,
  onPress,
  size = 26,
  style,
  testID,
  theme,
  compact,
}: BotControlTheme & {
  readonly icon: string;
  readonly label: string;
  readonly revealed: boolean;
  readonly onPress: NonNullable<PressableProps["onPress"]>;
  readonly size?: number;
  readonly style?: { position: "absolute"; top: number; right: number };
  readonly testID?: string;
}) {
  const { colors } = theme;
  const [focused, setFocused] = useState(false);
  const visible = compact || revealed || focused;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      testID={testID}
      onPress={onPress}
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
      style={({ pressed }) => ({
        ...style,
        width: compact ? 44 : size,
        height: compact ? 44 : size,
        borderRadius: 9,
        alignItems: "center",
        justifyContent: "center",
        flexShrink: 0,
        opacity: visible ? 1 : 0,
        backgroundColor: pressed || style ? colors.surface0 : "transparent",
      })}
    >
      <Icon name={icon} size={compact ? 16 : 13} color={colors.foregroundMuted} />
    </Pressable>
  );
}

export function BotToggle({
  value,
  disabled = false,
  label,
  onChange,
  theme,
  compact,
}: BotControlTheme & {
  readonly value: boolean;
  readonly disabled?: boolean;
  readonly label: string;
  readonly onChange: (value: boolean) => void;
}) {
  const { colors } = theme;
  return (
    <Pressable
      accessibilityRole="switch"
      accessibilityLabel={label}
      accessibilityState={{ checked: value, disabled }}
      disabled={disabled}
      onPress={() => onChange(!value)}
      style={{ minHeight: compact ? 44 : 28, justifyContent: "center", opacity: disabled ? 0.6 : 1 }}
    >
      <View
        style={{
          width: 34,
          height: 20,
          borderRadius: 10,
          padding: 2,
          alignItems: value ? "flex-end" : "flex-start",
          backgroundColor: value ? colors.accent : colors.border,
        }}
      >
        <View
          style={{
            width: 16,
            height: 16,
            borderRadius: 8,
            backgroundColor: value ? colors.accentForeground : colors.surface0,
          }}
        />
      </View>
    </Pressable>
  );
}

export function BotNote({
  children,
  tone = "muted",
  theme,
  compact,
}: BotControlTheme & { readonly children: ReactNode; readonly tone?: "muted" | "danger" }) {
  const type = typeScale(theme, compact);
  return (
    <Text
      style={{
        color: tone === "danger" ? theme.colors.statusDanger : theme.colors.foregroundMuted,
        fontSize: type.caption,
        lineHeight: type.lineHeight(type.caption, 1.45),
      }}
    >
      {children}
    </Text>
  );
}
