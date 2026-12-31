import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  formatSpinOffLabel,
  type AskCardSpinOffDispatch,
  type AskCardSpinOffTopic,
} from "../shared/spin-off";
import { accentTextColor, typeScale } from "./theme";

export interface SpinOffToggleRowProps {
  readonly topic: AskCardSpinOffTopic;
  readonly checked: boolean;
  readonly disabled?: boolean;
  readonly compact?: boolean;
  readonly dense?: boolean;
  readonly theme: PluginTheme;
  readonly toggleProps: Record<string, unknown>;
}

/**
 * Quiet, unchecked-by-default footer toggle for handing off an adjacent/upstream topic
 * to the owning Manager Bot alongside the user's primary card answer.
 */
export function SpinOffToggleRow({
  topic,
  checked,
  disabled = false,
  compact = false,
  dense = false,
  theme,
  toggleProps,
}: SpinOffToggleRowProps) {
  const [expanded, setExpanded] = useState(false);
  const colors = theme.colors;
  const accentText = accentTextColor(theme);
  const type = typeScale(theme, compact);
  const label = formatSpinOffLabel(topic);
  const showDistinctQuestion = Boolean(
    topic.title?.trim() && topic.title.trim() !== topic.question.trim(),
  );

  return (
    <View
      testID="ask-card-spin-off-row"
      style={{
        borderRadius: dense ? 8 : 9,
        borderWidth: 1,
        borderColor: checked ? accentText : colors.border,
        backgroundColor: checked ? colors.surface2 : colors.surface0,
        overflow: "hidden",
        opacity: disabled ? 0.55 : 1,
      }}
    >
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: dense ? 6 : 8,
          paddingLeft: dense ? 9 : 11,
          paddingRight: dense ? 4 : 6,
          paddingVertical: dense ? 6 : 7,
        }}
      >
        <Pressable
          testID="ask-card-spin-off-toggle"
          accessibilityRole="checkbox"
          accessibilityLabel={`顺带转交管家探讨：${label}`}
          accessibilityState={{ checked, disabled }}
          disabled={disabled}
          {...toggleProps}
          style={{
            flex: 1,
            minWidth: 0,
            flexDirection: "row",
            alignItems: "center",
            gap: dense ? 7 : 8,
          }}
        >
          <View
            style={{
              width: 16,
              height: 16,
              borderRadius: 4,
              borderWidth: 1.25,
              borderColor: checked ? colors.accent : colors.foregroundMuted,
              backgroundColor: checked ? colors.accent : colors.surface1,
              alignItems: "center",
              justifyContent: "center",
              flexShrink: 0,
              opacity: checked ? 1 : 0.72,
            }}
          >
            {checked ? <Icon name="Check" size={11} color={colors.accentForeground} /> : null}
          </View>
          <Text
            numberOfLines={dense ? 1 : 2}
            style={{
              flex: 1,
              minWidth: 0,
              flexShrink: 1,
              color: checked ? colors.foreground : colors.foregroundMuted,
              fontSize: dense ? type.caption : type.sm,
              lineHeight: type.lineHeight(dense ? type.caption : type.sm, 1.38),
              fontWeight: checked ? "600" : "400",
            }}
          >
            <Text
              style={{
                color: checked ? accentText : colors.foregroundMuted,
                fontWeight: "600",
              }}
            >
              顺带转交管家：
            </Text>
            {label}
          </Text>
        </Pressable>

        <Pressable
          testID="ask-card-spin-off-expand"
          accessibilityRole="button"
          accessibilityLabel={expanded ? "收起衍生话题详情" : "查看衍生话题详情"}
          accessibilityState={{ expanded }}
          hitSlop={6}
          onPress={() => setExpanded((prev) => !prev)}
          style={({ pressed }) => ({
            width: dense ? 24 : 26,
            height: dense ? 24 : 26,
            borderRadius: 6,
            alignItems: "center",
            justifyContent: "center",
            backgroundColor: pressed ? colors.surface2 : "transparent",
            flexShrink: 0,
          })}
        >
          <Icon
            name={expanded ? "ChevronUp" : "ChevronDown"}
            size={14}
            color={colors.foregroundMuted}
          />
        </Pressable>
      </View>

      {expanded ? (
        <View
          testID="ask-card-spin-off-detail"
          style={{
            paddingHorizontal: dense ? 10 : 12,
            paddingTop: 7,
            paddingBottom: dense ? 8 : 10,
            borderTopWidth: 1,
            borderTopColor: colors.border,
            gap: 4,
          }}
        >
          {showDistinctQuestion ? (
            <Text
              style={{
                color: colors.foreground,
                fontSize: dense ? type.caption : type.sm,
                lineHeight: type.lineHeight(dense ? type.caption : type.sm, 1.42),
                fontWeight: "500",
              }}
            >
              {topic.question}
            </Text>
          ) : null}
          <Text
            style={{
              color: colors.foregroundMuted,
              fontSize: dense ? type.caption : type.sm,
              lineHeight: type.lineHeight(dense ? type.caption : type.sm, 1.45),
            }}
          >
            {topic.context}
          </Text>
        </View>
      ) : null}
    </View>
  );
}

export interface SettledSpinOffBannerProps {
  readonly topic?: AskCardSpinOffTopic;
  readonly dispatch?: AskCardSpinOffDispatch;
  readonly retrying?: boolean;
  readonly onRetry?: () => void;
  readonly compact?: boolean;
  readonly theme: PluginTheme;
}

/** Displays spin-off Manager handoff status on settled cards and history records when opted in. */
export function SettledSpinOffBanner({
  topic,
  dispatch,
  retrying = false,
  onRetry,
  compact = false,
  theme,
}: SettledSpinOffBannerProps) {
  const [expanded, setExpanded] = useState(false);
  if (!dispatch) return null;

  const colors = theme.colors;
  const type = typeScale(theme, compact);
  const label = topic ? formatSpinOffLabel(topic) : "衍生话题";
  const isFailed = dispatch.status === "failed";
  const isPending = dispatch.status === "pending";
  const statusHeadline = isPending
    ? `衍生话题待转交管家 · ${label}`
    : isFailed
      ? `衍生话题未转交 · ${label}`
      : `已转交 ${dispatch.botName?.trim() || "归属管家"} · ${label}`;

  return (
    <View
      testID={`settled-card-spin-off-${dispatch.status}`}
      style={{
        borderRadius: 8,
        borderWidth: 1,
        borderColor: isFailed ? colors.statusWarning : colors.border,
        backgroundColor: colors.surface0,
        paddingHorizontal: 10,
        paddingVertical: 8,
        gap: 6,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
        <Icon
          name={isFailed ? "AlertTriangle" : isPending ? "Clock" : "CornerDownRight"}
          size={13}
          color={
            isFailed
              ? colors.statusWarning
              : isPending
                ? colors.foregroundMuted
                : colors.statusSuccess
          }
        />
        <Text
          numberOfLines={expanded ? undefined : 2}
          style={{
            flex: 1,
            minWidth: 0,
            flexShrink: 1,
            color: isFailed ? colors.foreground : colors.foregroundMuted,
            fontSize: type.caption,
            lineHeight: type.lineHeight(type.caption, 1.42),
            fontWeight: isFailed ? "500" : "400",
          }}
        >
          {statusHeadline}
        </Text>
        {topic ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={expanded ? "收起衍生话题背景" : "查看衍生话题背景"}
            accessibilityState={{ expanded }}
            hitSlop={6}
            onPress={() => setExpanded((prev) => !prev)}
            style={({ pressed }) => ({
              width: 24,
              height: 24,
              borderRadius: 6,
              alignItems: "center",
              justifyContent: "center",
              backgroundColor: pressed ? colors.surface2 : "transparent",
            })}
          >
            <Icon
              name={expanded ? "ChevronUp" : "ChevronDown"}
              size={13}
              color={colors.foregroundMuted}
            />
          </Pressable>
        ) : null}
      </View>

      {isFailed && dispatch.error ? (
        <Text
          style={{
            color: colors.statusWarning,
            fontSize: type.caption,
            lineHeight: type.lineHeight(type.caption, 1.4),
          }}
        >
          {dispatch.error}
        </Text>
      ) : null}

      {expanded && topic ? (
        <View
          style={{
            paddingTop: 4,
            borderTopWidth: 1,
            borderTopColor: colors.border,
            gap: 3,
          }}
        >
          {topic.title?.trim() && topic.title.trim() !== topic.question.trim() ? (
            <Text
              style={{
                color: colors.foreground,
                fontSize: type.caption,
                lineHeight: type.lineHeight(type.caption, 1.4),
                fontWeight: "500",
              }}
            >
              {topic.question}
            </Text>
          ) : null}
          <Text
            style={{
              color: colors.foregroundMuted,
              fontSize: type.caption,
              lineHeight: type.lineHeight(type.caption, 1.42),
            }}
          >
            {topic.context}
          </Text>
        </View>
      ) : null}

      {isFailed && onRetry ? (
        <View style={{ flexDirection: "row", alignItems: "center" }}>
          <Pressable
            testID="settled-card-spin-off-retry"
            accessibilityRole="button"
            accessibilityLabel="重试转交衍生话题"
            disabled={retrying}
            onPress={onRetry}
            style={({ pressed }) => ({
              paddingHorizontal: 9,
              paddingVertical: 4,
              borderRadius: 6,
              borderWidth: 1,
              borderColor: colors.statusWarning,
              backgroundColor: pressed ? colors.surface2 : colors.surface1,
              opacity: retrying ? 0.5 : 1,
            })}
          >
            <Text
              style={{
                color: colors.foreground,
                fontSize: type.caption,
                fontWeight: "600",
              }}
            >
              {retrying ? "转交中…" : "重试转交"}
            </Text>
          </Pressable>
        </View>
      ) : null}
    </View>
  );
}
