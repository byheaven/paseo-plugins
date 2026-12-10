import type { PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { ScrollView } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { View, type PointerEvent } from "react-native";
import type { InboxItem } from "../shared/types";
import { isPreviewAnchor, showHoverPreview } from "./web";

interface PreviewTarget {
  fingerprint: string;
  anchor: unknown;
}

interface HoverTransition {
  run: () => void;
  delay: number;
  handle: ReturnType<typeof setTimeout> | null;
}

export function useInboxPreview(enabled: boolean, items: InboxItem[]) {
  const [target, setTarget] = useState<PreviewTarget | null>(null);
  const timer = useRef<HoverTransition | null>(null);
  const editing = useRef(false);
  const cancelTimer = useCallback(() => {
    if (timer.current?.handle != null) clearTimeout(timer.current.handle);
    timer.current = null;
  }, []);
  const schedule = useCallback(
    (run: () => void, delay: number) => {
      cancelTimer();
      const handle = editing.current
        ? null
        : setTimeout(() => {
            timer.current = null;
            run();
          }, delay);
      timer.current = { run, delay, handle };
    },
    [cancelTimer],
  );
  const approachPanel = useCallback(() => {
    if (timer.current) schedule(timer.current.run, Math.max(timer.current.delay, 360));
  }, [schedule]);
  const holdEditing = useCallback(
    (hold: boolean) => {
      if (editing.current === hold) return;
      editing.current = hold;
      if (timer.current) schedule(timer.current.run, timer.current.delay);
    },
    [schedule],
  );
  const close = useCallback(() => {
    cancelTimer();
    setTarget(null);
  }, [cancelTimer]);
  useEffect(() => cancelTimer, [cancelTimer]);
  useEffect(() => {
    if (!enabled || (target && !items.some((item) => item.fingerprint === target.fingerprint)))
      close();
  }, [enabled, target, items, close]);

  const enterRow = (event: PointerEvent, fingerprint?: string) => {
    const anchor = event.currentTarget;
    if (
      !enabled ||
      !fingerprint ||
      event.nativeEvent.pointerType === "touch" ||
      !isPreviewAnchor(anchor)
    )
      return;
    cancelTimer();
    if (target?.anchor === anchor && target.fingerprint === fingerprint) return;
    schedule(() => setTarget({ fingerprint, anchor }), target ? 160 : 180);
  };
  const leave = (event: PointerEvent) => {
    if (enabled && event.nativeEvent.pointerType !== "touch") schedule(close, 240);
  };
  const select = (fingerprint: string) => {
    cancelTimer();
    setTarget((previous) => (previous ? { ...previous, fingerprint } : null));
  };

  return {
    target,
    enterRow,
    enterPanel: cancelTimer,
    approachPanel,
    holdEditing,
    leave,
    close,
    select,
  };
}

export type InboxPreview = ReturnType<typeof useInboxPreview>;

export function HoverPreviewSurface({
  preview,
  theme,
  children,
}: {
  preview: InboxPreview;
  theme: PluginSidebarItemProps["theme"];
  children: ReactNode;
}) {
  const panel = useRef<View>(null);
  const anchor = preview.target?.anchor;
  const { close, approachPanel, holdEditing, enterPanel } = preview;
  useLayoutEffect(() => {
    if (anchor)
      return showHoverPreview(panel.current, anchor, {
        close,
        approachPanel,
        holdEditing,
        enterPanel,
      });
  }, [anchor, close, approachPanel, holdEditing, enterPanel]);
  return (
    <View
      ref={panel}
      collapsable={false}
      testID="ask-inbox-hover-preview"
      role="region"
      accessibilityLabel="收件箱预览"
      onPointerEnter={preview.enterPanel}
      onPointerLeave={preview.leave}
      style={{
        display: anchor ? "flex" : "none",
        position: "absolute",
        paddingHorizontal: 6,
        overflow: "visible",
        backgroundColor: "transparent",
      }}
    >
      <View
        style={{
          flexShrink: 1,
          backgroundColor: theme.colors.surface1,
          borderRadius: 12,
          borderWidth: 1,
          borderColor: theme.colors.border,
          shadowColor: theme.colors.foreground,
          shadowOpacity: 0.15,
          shadowRadius: 12,
          shadowOffset: { width: 0, height: 4 },
        }}
      >
        <ScrollView keyboardShouldPersistTaps="handled" style={{ flexGrow: 0, borderRadius: 12 }}>
          {children}
        </ScrollView>
      </View>
    </View>
  );
}
