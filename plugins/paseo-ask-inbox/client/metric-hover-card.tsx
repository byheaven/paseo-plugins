import type { PluginTheme } from "@getpaseo/plugin";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Platform, Pressable, Text, View, type PointerEvent } from "react-native";
import type { FormattedMetricDisplay } from "../shared/project-overview";
import { accentTextColor, typeScale } from "./theme";
import { isPreviewAnchor, showHoverPreview } from "./web";

export interface HoverInfoPayload {
  readonly title: string;
  readonly headline?: string;
  readonly detail?: string;
  readonly updatedAt?: string;
  readonly staleWarning?: string;
}

function formatUpdatedTimestamp(iso: string | undefined): string | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso.slice(0, 16).replace("T", " ");
  const d = new Date(ms);
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const min = String(d.getMinutes()).padStart(2, "0");
  return `${mm}-${dd} ${hh}:${min}`;
}

export function buildMetricHoverPayload(
  roleLabel: string,
  metric: FormattedMetricDisplay,
): HoverInfoPayload {
  const fullName = metric.name ? `${roleLabel} · ${metric.name}` : roleLabel;
  const headline = [metric.fullValue, metric.fullDelta].filter(Boolean).join(" · ");
  const staleWarning =
    metric.isStale && metric.staleDays !== null
      ? `已 ${metric.staleDays} 天未刷新，注意核对最新数据源`
      : undefined;
  return {
    title: fullName,
    headline,
    ...(metric.detail ? { detail: metric.detail } : {}),
    ...(metric.updatedAt ? { updatedAt: metric.updatedAt } : {}),
    ...(staleWarning ? { staleWarning } : {}),
  };
}

interface FloatingTarget {
  readonly key: string;
  readonly anchor: unknown;
  readonly payload: HoverInfoPayload;
}

/**
 * WCAG 1.4.13 hovercard controller for desktop metrics & truncated summaries:
 * 160ms open delay prevents accidental sweep flicker, 240ms close buffer lets pointer
 * enter the floating card to read/copy, Escape closes immediately.
 */
export function useBoardHoverCard(enabled: boolean) {
  const [target, setTarget] = useState<FloatingTarget | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const cancelTimer = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const close = useCallback(() => {
    cancelTimer();
    setTarget(null);
  }, [cancelTimer]);

  const schedule = useCallback(
    (run: () => void, delayMs: number) => {
      cancelTimer();
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        run();
      }, delayMs);
    },
    [cancelTimer],
  );

  useEffect(() => cancelTimer, [cancelTimer]);
  useEffect(() => {
    if (!enabled) close();
  }, [enabled, close]);

  const enterTrigger = useCallback(
    (event: PointerEvent, key: string, payload: HoverInfoPayload) => {
      if (!enabled || Platform.OS !== "web" || event.nativeEvent.pointerType === "touch") return;
      const anchor = event.currentTarget;
      if (!isPreviewAnchor(anchor)) return;
      cancelTimer();
      if (target?.key === key && target.anchor === anchor) return;
      schedule(() => setTarget({ key, anchor, payload }), target ? 120 : 160);
    },
    [enabled, cancelTimer, schedule, target],
  );

  const leaveTrigger = useCallback(
    (event: PointerEvent) => {
      if (!enabled || Platform.OS !== "web" || event.nativeEvent.pointerType === "touch") return;
      schedule(close, 240);
    },
    [enabled, schedule, close],
  );

  const enterPanel = useCallback(() => {
    cancelTimer();
  }, [cancelTimer]);

  const approachPanel = useCallback(() => {
    if (timerRef.current !== null) {
      schedule(close, 360);
    }
  }, [schedule, close]);

  return {
    target,
    enterTrigger,
    leaveTrigger,
    enterPanel,
    approachPanel,
    close,
  };
}

export type BoardHoverCardController = ReturnType<typeof useBoardHoverCard>;

export function BoardHoverCardSurface({
  controller,
  theme,
}: {
  readonly controller: BoardHoverCardController;
  readonly theme: PluginTheme;
}) {
  const panelRef = useRef<View>(null);
  const target = controller.target;
  const anchor = target?.anchor;
  const { close, approachPanel, enterPanel } = controller;
  const colors = theme.colors;
  const type = typeScale(theme, false);

  useLayoutEffect(() => {
    if (!anchor) return;
    return showHoverPreview(panelRef.current, anchor, {
      close,
      approachPanel,
      holdEditing: () => {},
      enterPanel,
    });
  }, [anchor, close, approachPanel, enterPanel]);

  const updatedLabel = formatUpdatedTimestamp(target?.payload.updatedAt);

  return (
    <View
      ref={panelRef}
      collapsable={false}
      testID="overview-hover-card"
      role="region"
      accessibilityLabel={target?.payload.title ?? "详情说明"}
      onPointerEnter={controller.enterPanel}
      onPointerLeave={controller.leaveTrigger}
      style={{
        display: anchor ? "flex" : "none",
        position: "absolute",
        paddingHorizontal: 6,
        overflow: "visible",
        backgroundColor: "transparent",
        zIndex: 40,
      }}
    >
      <View
        style={{
          width: 320,
          maxWidth: 360,
          borderRadius: 11,
          borderWidth: 1,
          borderColor: colors.border,
          backgroundColor: colors.surface1,
          padding: 13,
          gap: 7,
          shadowColor: "#000",
          shadowOpacity: 0.28,
          shadowRadius: 14,
          shadowOffset: { width: 0, height: 6 },
        }}
      >
        {target ? (
          <>
            <Text style={{ color: colors.foregroundMuted, fontSize: type.badge, fontWeight: "600" }}>
              {target.payload.title}
            </Text>
            {target.payload.headline ? (
              <Text
                selectable
                style={{
                  color: colors.foreground,
                  fontSize: type.sm,
                  fontWeight: "600",
                  lineHeight: type.lineHeight(type.sm, 1.45),
                }}
              >
                {target.payload.headline}
              </Text>
            ) : null}
            {target.payload.detail ? (
              <Text
                selectable
                style={{
                  color: colors.foreground,
                  opacity: 0.9,
                  fontSize: type.caption,
                  lineHeight: type.lineHeight(type.caption, 1.55),
                }}
              >
                {target.payload.detail}
              </Text>
            ) : null}
            {target.payload.staleWarning ? (
              <Text
                style={{
                  color: colors.statusWarning,
                  fontSize: type.badge,
                  fontWeight: "500",
                }}
              >
                {target.payload.staleWarning}
              </Text>
            ) : null}
            {updatedLabel ? (
              <Text style={{ color: colors.foregroundMuted, fontSize: type.badge }}>
                更新于 {updatedLabel}
              </Text>
            ) : null}
          </>
        ) : null}
      </View>
    </View>
  );
}

/** Inline tap-revealed detail card for mobile / touch devices where hover does not exist. */
export function InlineInfoPopover({
  payload,
  theme,
  compact,
  onClose,
}: {
  readonly payload: HoverInfoPayload;
  readonly theme: PluginTheme;
  readonly compact: boolean;
  readonly onClose: () => void;
}) {
  const colors = theme.colors;
  const accentText = accentTextColor(theme);
  const type = typeScale(theme, compact);
  const updatedLabel = formatUpdatedTimestamp(payload.updatedAt);

  return (
    <View
      testID="overview-inline-info-popover"
      style={{
        borderRadius: 9,
        borderWidth: 1,
        borderColor: colors.border,
        backgroundColor: colors.surface0,
        padding: 11,
        gap: 6,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
        <Text style={{ color: colors.foregroundMuted, fontSize: type.badge, fontWeight: "600", flex: 1 }}>
          {payload.title}
        </Text>
        <Pressable accessibilityRole="button" onPress={onClose} hitSlop={8}>
          <Text style={{ color: accentText, fontSize: type.badge, fontWeight: "600" }}>收起</Text>
        </Pressable>
      </View>
      {payload.detail ? (
        <Text
          selectable
          style={{
            color: colors.foreground,
            fontSize: type.caption,
            lineHeight: type.lineHeight(type.caption, 1.55),
          }}
        >
          {payload.detail}
        </Text>
      ) : payload.headline ? (
        <Text style={{ color: colors.foreground, fontSize: type.caption }}>{payload.headline}</Text>
      ) : null}
      {payload.staleWarning ? (
        <Text style={{ color: colors.statusWarning, fontSize: type.badge }}>
          {payload.staleWarning}
        </Text>
      ) : null}
      {updatedLabel ? (
        <Text style={{ color: colors.foregroundMuted, fontSize: type.badge }}>
          更新于 {updatedLabel}
        </Text>
      ) : null}
    </View>
  );
}
