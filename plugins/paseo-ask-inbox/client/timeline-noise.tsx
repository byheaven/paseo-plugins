import type { PluginTheme } from "@getpaseo/plugin";
import type { PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { Icon, Markdown } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { TaskCommTimelineData } from "../shared/timeline-noise";
import { accentTextColor, typeScale } from "./theme";

function directionGlyph(direction: TaskCommTimelineData["direction"]): string {
  switch (direction) {
    case "dispatch":
      return "✦";
    case "outgoing":
      return "↗";
    case "handoff":
    case "incoming":
    default:
      return "↙";
  }
}

function glyphColor(data: TaskCommTimelineData, theme: PluginTheme): string {
  if (data.event === "errored" || data.status === "failed") {
    return theme.colors.statusDanger;
  }
  if (data.event === "permission-required") {
    return theme.colors.statusWarning;
  }
  if (data.status === "running") {
    return accentTextColor(theme);
  }
  return theme.colors.foregroundMuted;
}

function formatClockTime(date: Date): string {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) return "";
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

// Paseo's addTimelineRenderer requires typeof Component === "function" (React.memo returns an object).
export function TaskCommTimelineRow({
  item,
  theme,
  layout,
  host,
  workspaceId,
  navigation,
  timestamp,
}: PluginTimelineItemProps<TaskCommTimelineData>) {
  const [expanded, setExpanded] = useState(false);
  const { data } = item;
  const colors = theme.colors;
  const type = typeScale(theme, layout.compact);
  const iconTone = glyphColor(data, theme);
  const timeText = formatClockTime(timestamp);
  const canOpenTarget = Boolean(data.targetAgentId && navigation?.openAgent);

  const handleOpenTarget = () => {
    if (!data.targetAgentId || !navigation?.openAgent) return;
    navigation.openAgent({
      agentId: data.targetAgentId,
      serverId: data.targetServerId || host.id,
    });
  };

  return (
    <View testID={`task-comm-row-${data.direction}`} style={{ paddingVertical: 1 }}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        accessibilityLabel={`${data.title}：${data.summary}`}
        onPress={() => setExpanded((prev) => !prev)}
        style={({ pressed }) => ({
          minHeight: layout.compact ? 34 : 28,
          paddingHorizontal: 6,
          paddingVertical: layout.compact ? 5 : 4,
          borderRadius: 6,
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
          backgroundColor: pressed ? colors.surface2 : "transparent",
        })}
      >
        <Text
          selectable={false}
          style={{
            width: 14,
            textAlign: "center",
            color: iconTone,
            fontSize: type.caption,
            fontWeight: "600",
          }}
        >
          {directionGlyph(data.direction)}
        </Text>

        <Text
          numberOfLines={1}
          style={{
            maxWidth: layout.compact ? "42%" : "32%",
            flexShrink: 0,
            color: colors.foreground,
            fontSize: type.sm,
            lineHeight: type.lineHeight(type.sm, 1.3),
            fontWeight: "600",
          }}
        >
          {data.title}
        </Text>

        <Text
          numberOfLines={1}
          style={{
            flex: 1,
            minWidth: 0,
            color: data.status === "failed" || data.event === "errored" ? colors.statusDanger : colors.foregroundMuted,
            fontSize: type.sm,
            lineHeight: type.lineHeight(type.sm, 1.3),
          }}
        >
          {data.summary}
        </Text>

        {timeText ? (
          <Text
            selectable={false}
            style={{
              flexShrink: 0,
              color: colors.foregroundMuted,
              fontSize: type.badge,
              fontVariant: ["tabular-nums"],
            }}
          >
            {timeText}
          </Text>
        ) : null}

        <Icon
          name={expanded ? "ChevronUp" : "ChevronDown"}
          size={12}
          color={colors.foregroundMuted}
        />
      </Pressable>

      {expanded ? (
        <View
          testID="task-comm-expanded-body"
          style={{
            marginLeft: 12,
            marginTop: 4,
            marginBottom: 8,
            paddingLeft: 12,
            paddingRight: 8,
            paddingVertical: 6,
            borderLeftWidth: 2,
            borderLeftColor:
              data.event === "errored" || data.status === "failed"
                ? colors.statusDanger
                : colors.border,
            gap: 8,
          }}
        >
          <Markdown workspace={workspaceId}>{data.fullMarkdown}</Markdown>

          {data.errorText ? (
            <Text style={{ color: colors.statusDanger, fontSize: type.caption }}>
              {data.errorText}
            </Text>
          ) : null}

          {canOpenTarget ? (
            <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`打开任务 ${data.title}`}
                testID="task-comm-open-target"
                onPress={handleOpenTarget}
                style={({ pressed }) => ({
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 4,
                  paddingHorizontal: 9,
                  paddingVertical: 4,
                  borderRadius: 6,
                  borderWidth: 1,
                  borderColor: colors.border,
                  backgroundColor: pressed ? colors.surface2 : colors.surface0,
                })}
              >
                <Icon name="ExternalLink" size={12} color={colors.foregroundMuted} />
                <Text
                  selectable={false}
                  style={{ color: colors.foreground, fontSize: type.caption, fontWeight: "500" }}
                >
                  打开任务
                </Text>
              </Pressable>
            </View>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}
