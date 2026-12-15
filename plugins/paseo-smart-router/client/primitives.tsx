import { Icon, TextInput } from "@getpaseo/plugin/client/ui";
import type { ReactNode } from "react";
import {
  Platform,
  Pressable,
  Text,
  View,
  type PressableStateCallbackType,
  type StyleProp,
  type TextInputProps,
  type ViewStyle,
} from "react-native";
import { tint, toneColor, typeScale, type Theme, type Tone } from "./theme";

const MONOSPACE = Platform.select({ ios: "Menlo", default: "monospace" });

// React Native Web reports hover on the Pressable state; native platforms omit it.
function isHovered(state: PressableStateCallbackType): boolean {
  return (state as PressableStateCallbackType & { hovered?: boolean }).hovered === true;
}

export function Badge({
  theme,
  label,
  tone = "muted",
  icon,
  solid = false,
}: {
  theme: Theme;
  label: string;
  tone?: Tone;
  icon?: string;
  solid?: boolean;
}) {
  const { colors } = theme;
  const type = typeScale(theme);
  const isLight = (theme as Theme & { mode?: string }).mode === "light";
  const color = toneColor(colors, tone);
  const lightTonedFg =
    tone === "success"
      ? "#15803d"
      : tone === "warning"
        ? "#b45309"
        : tone === "danger"
          ? "#b91c1c"
          : tone === "accent"
            ? "#1d4ed8"
            : colors.foreground;
  const foreground = solid
    ? colors.accentForeground
    : tone === "muted"
      ? isLight
        ? colors.foreground
        : colors.foregroundMuted
      : isLight
        ? lightTonedFg
        : color;
  const background = solid
    ? color
    : tone === "muted"
      ? colors.surface2
      : tint(color, isLight ? 0.12 : 0.14, colors.surface2);
  const borderColor = solid
    ? "transparent"
    : tone === "muted"
      ? isLight
        ? colors.border
        : "transparent"
      : tint(color, isLight ? 0.24 : 0.18, colors.border);
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        alignSelf: "flex-start",
        gap: 4,
        paddingHorizontal: 7,
        paddingVertical: 2,
        borderRadius: 999,
        borderWidth: borderColor === "transparent" ? 0 : 1,
        borderColor,
        backgroundColor: background,
      }}
    >
      {icon ? <Icon name={icon} size={type.caption} color={foreground} /> : null}
      <Text
        numberOfLines={1}
        style={{ color: foreground, fontSize: type.caption, fontWeight: "600", lineHeight: type.caption + 5 }}
      >
        {label}
      </Text>
    </View>
  );
}

export type ButtonVariant = "primary" | "secondary" | "danger" | "ghost";

export function Button({
  theme,
  compact,
  label,
  onPress,
  variant = "secondary",
  icon,
  disabled = false,
  busy = false,
  busyLabel,
  accessibilityLabel,
  grow = false,
}: {
  theme: Theme;
  compact: boolean;
  label: string;
  onPress(): void;
  variant?: ButtonVariant;
  icon?: string;
  disabled?: boolean;
  busy?: boolean;
  busyLabel?: string;
  accessibilityLabel?: string;
  grow?: boolean;
}) {
  const { colors } = theme;
  const type = typeScale(theme);
  const inert = disabled || busy;
  const foreground =
    variant === "primary"
      ? colors.accentForeground
      : variant === "danger"
        ? colors.statusDanger
        : colors.foreground;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? label}
      accessibilityState={{ disabled: inert, busy }}
      disabled={inert}
      onPress={onPress}
      style={(state) => {
        const hot = state.pressed || isHovered(state);
        const base: ViewStyle = {
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "center",
          gap: 6,
          minHeight: compact ? 44 : 34,
          paddingHorizontal: variant === "ghost" ? 8 : 14,
          borderRadius: 8,
          opacity: inert ? 0.5 : 1,
          ...(grow ? { flexGrow: 1, flexBasis: 0 } : {}),
        };
        if (variant === "primary") {
          return { ...base, backgroundColor: colors.accent, opacity: inert ? 0.5 : state.pressed ? 0.85 : 1 };
        }
        if (variant === "ghost") {
          return {
            ...base,
            paddingHorizontal: 10,
            backgroundColor: hot
              ? colors.surface2
              : tint(colors.foreground, 0.06, "transparent"),
          };
        }
        return {
          ...base,
          borderWidth: 1,
          borderColor: variant === "danger" ? tint(colors.statusDanger, 0.4, colors.border) : colors.border,
          backgroundColor: hot
            ? variant === "danger"
              ? tint(colors.statusDanger, 0.1, colors.surface2)
              : colors.surface2
            : colors.surface1,
        };
      }}
    >
      {icon ? <Icon name={icon} size={type.sm} color={foreground} /> : null}
      <Text numberOfLines={1} style={{ color: foreground, fontSize: type.sm, fontWeight: "600" }}>
        {busy && busyLabel ? busyLabel : label}
      </Text>
    </Pressable>
  );
}

export function IconButton({
  theme,
  compact,
  icon,
  label,
  onPress,
  disabled = false,
  tone,
}: {
  theme: Theme;
  compact: boolean;
  icon: string;
  label: string;
  onPress(): void;
  disabled?: boolean;
  tone?: Tone;
}) {
  const { colors } = theme;
  const size = compact ? 40 : 28;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled }}
      disabled={disabled}
      hitSlop={compact ? 0 : 4}
      onPress={onPress}
      style={(state) => ({
        width: size,
        height: size,
        alignItems: "center",
        justifyContent: "center",
        borderRadius: 6,
        opacity: disabled ? 0.35 : 1,
        backgroundColor: state.pressed || isHovered(state) ? colors.surface2 : "transparent",
      })}
    >
      <Icon name={icon} size={15} color={tone ? toneColor(colors, tone) : colors.foregroundMuted} />
    </Pressable>
  );
}

export function Segmented<Value extends string>({
  theme,
  compact,
  value,
  options,
  onChange,
  accessibilityLabel,
}: {
  theme: Theme;
  compact: boolean;
  value: Value;
  options: readonly { value: Value; label: string }[];
  onChange(value: Value): void;
  accessibilityLabel: string;
}) {
  const { colors } = theme;
  const type = typeScale(theme);
  return (
    <View
      accessibilityRole="radiogroup"
      accessibilityLabel={accessibilityLabel}
      style={{
        flexDirection: "row",
        alignSelf: "flex-start",
        padding: 2,
        gap: 2,
        borderRadius: 8,
        backgroundColor: colors.surface2,
      }}
    >
      {options.map((option) => {
        const selected = option.value === value;
        return (
          <Pressable
            key={option.value}
            accessibilityRole="radio"
            accessibilityLabel={option.label}
            accessibilityState={{ selected, checked: selected }}
            onPress={() => {
              if (!selected) onChange(option.value);
            }}
            style={(state) => ({
              minHeight: compact ? 36 : 26,
              justifyContent: "center",
              paddingHorizontal: 10,
              borderRadius: 6,
              backgroundColor: selected
                ? colors.surface0
                : isHovered(state) || state.pressed
                  ? colors.surface1
                  : "transparent",
              borderWidth: 1,
              borderColor: selected ? colors.border : "transparent",
            })}
          >
            <Text
              numberOfLines={1}
              style={{
                color: selected ? colors.foreground : colors.foregroundMuted,
                fontSize: type.caption + 0.5,
                fontWeight: selected ? "600" : "500",
              }}
            >
              {option.label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

export function Meter({ theme, pct, tone }: { theme: Theme; pct: number | null; tone: Tone }) {
  const { colors } = theme;
  const width = pct === null ? 0 : Math.min(100, Math.max(pct > 0 ? 2 : 0, pct));
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={{ height: 4, borderRadius: 2, backgroundColor: colors.surface2, overflow: "hidden" }}
    >
      <View
        style={{
          width: `${width}%`,
          height: 4,
          borderRadius: 2,
          backgroundColor: toneColor(colors, tone),
        }}
      />
    </View>
  );
}

export function KeyValue({
  theme,
  label,
  children,
}: {
  theme: Theme;
  label: string;
  children: ReactNode;
}) {
  const type = typeScale(theme);
  return (
    <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 12 }}>
      <Text style={{ width: 64, color: theme.colors.foregroundMuted, fontSize: type.caption + 0.5, lineHeight: 18 }}>
        {label}
      </Text>
      <View style={{ flex: 1, minWidth: 0 }}>
        {typeof children === "string" ? (
          <Text style={{ color: theme.colors.foreground, fontSize: type.caption + 0.5, lineHeight: 18 }}>
            {children}
          </Text>
        ) : (
          children
        )}
      </View>
    </View>
  );
}

export function Field({
  theme,
  label,
  hint,
  error,
  trailing,
  children,
}: {
  theme: Theme;
  label: string;
  hint?: string | null;
  error?: string | null;
  trailing?: ReactNode;
  children: ReactNode;
}) {
  const { colors } = theme;
  const type = typeScale(theme);
  return (
    <View style={{ gap: 6 }}>
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
        <Text style={{ color: colors.foreground, fontSize: type.sm, fontWeight: "600" }}>{label}</Text>
        {trailing}
      </View>
      {children}
      {error ? (
        <Text style={{ color: colors.statusDanger, fontSize: type.caption, lineHeight: 17 }}>{error}</Text>
      ) : hint ? (
        <Text style={{ color: colors.foregroundMuted, fontSize: type.caption, lineHeight: 17 }}>{hint}</Text>
      ) : null}
    </View>
  );
}

export function TextField({
  theme,
  compact,
  invalid = false,
  multiline = false,
  monospace = false,
  minHeight,
  style,
  ...props
}: Omit<TextInputProps, "style"> & {
  theme: Theme;
  compact: boolean;
  invalid?: boolean;
  monospace?: boolean;
  minHeight?: number;
  style?: StyleProp<ViewStyle>;
}) {
  const { colors } = theme;
  const type = typeScale(theme);
  return (
    <TextInput
      {...props}
      multiline={multiline}
      placeholderTextColor={colors.foregroundMuted}
      autoCapitalize="none"
      autoCorrect={false}
      style={[
        {
          minHeight: minHeight ?? (compact ? 44 : 34),
          paddingHorizontal: 10,
          paddingVertical: multiline ? 8 : 6,
          borderRadius: 8,
          borderWidth: 1,
          borderColor: invalid ? colors.statusDanger : colors.border,
          backgroundColor: colors.surface0,
          color: colors.foreground,
          fontSize: monospace ? type.caption + 0.5 : type.sm,
          ...(monospace ? { fontFamily: MONOSPACE } : {}),
          ...(multiline ? { textAlignVertical: "top" as const } : {}),
        },
        style,
      ]}
    />
  );
}

export function Notice({
  theme,
  tone,
  icon,
  children,
  action,
}: {
  theme: Theme;
  tone: Tone;
  icon: string;
  children: ReactNode;
  action?: ReactNode;
}) {
  const { colors } = theme;
  const type = typeScale(theme);
  const color = toneColor(colors, tone);
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "flex-start",
        gap: 8,
        padding: 10,
        borderRadius: 8,
        backgroundColor: tint(color, 0.1, colors.surface2),
      }}
    >
      <View style={{ paddingTop: 2 }}>
        <Icon name={icon} size={14} color={color} />
      </View>
      <View style={{ flex: 1, minWidth: 0, gap: 6 }}>
        {typeof children === "string" ? (
          <Text style={{ color: colors.foreground, fontSize: type.caption + 0.5, lineHeight: 18 }}>
            {children}
          </Text>
        ) : (
          children
        )}
        {action}
      </View>
    </View>
  );
}
