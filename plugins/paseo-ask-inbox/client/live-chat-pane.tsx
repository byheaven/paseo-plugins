import type { PluginTheme } from "@getpaseo/plugin";
import * as PluginUi from "@getpaseo/plugin/client/ui";
import type { AgentChatProps } from "@getpaseo/plugin/client/ui";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentType,
  type ReactNode,
} from "react";
import { Platform, Pressable, Text, View, type GestureResponderEvent } from "react-native";
import { PinnedAnnotationBar } from "./annotation-surfaces";
import {
  EmbeddedChatSlotContext,
  type EmbeddedCardSettledEvent,
  type EmbeddedChatConnection,
  type EmbeddedChatSlot,
} from "./embedded-chat-slot";
import { useScrollToLatestReplyTopEnabled } from "./entry-scroll-store";
import { isCrispNativeTap, type NativeTapStartPoint } from "./local-action-tracker";
import { typeScale } from "./theme";
import {
  attachEntryScrollAnchorInPane,
  focusEmbeddedComposerInPane,
  observeEmbeddedChatAnchor,
  observeEmbeddedLocalIntents,
  type EmbeddedChatAnchor,
  type EntryScrollAttachmentHandle,
} from "./web";

const uiExports = PluginUi as unknown as {
  AgentChat?: ComponentType<AgentChatProps>;
};

const HostAgentChat = typeof uiExports.AgentChat === "function" ? uiExports.AgentChat : null;

export function isAgentChatSupported(): boolean {
  return HostAgentChat !== null;
}

export interface LiveChatPaneProps {
  agentId: string;
  serverId: string;
  theme: PluginTheme;
  compact: boolean;
  composerMode?: "none" | "all";
  placeholder?: string;
  preferredCardId?: string | null;
  noticeCard?: EmbeddedChatSlot["noticeCard"];
  onSelectCard?: (cardId: string) => void;
  onCardSettled?: (event: EmbeddedCardSettledEvent) => void;
  onCardBusyChange?: (fingerprint: string, busy: boolean) => void;
  onConnectionChange?: (connection: EmbeddedChatConnection | null) => void;
  onAnnotationSelectionChange?: EmbeddedChatSlot["onAnnotationSelectionChange"];
  reportTarget?: EmbeddedChatSlot["reportTarget"];
  onAnnotationsAccepted?: EmbeddedChatSlot["onAnnotationsAccepted"];
  onLocalComposerSubmit?: (text: string) => void;
  onConsumeSuppressedComposerClear?: () => boolean;
  onLocalPermissionAction?: () => void;
  onLocalNativeTap?: () => void;
  onOpenAgent: () => void;
}

/** Adds the annotation bar that Paseo's own tabs show above the composer but embeds leave out. */
function AnnotatedAgentChat({
  serverId,
  agentId,
  preferredCardId,
  noticeCard,
  onSelectCard,
  theme,
  onCardSettled,
  onCardBusyChange,
  onConnectionChange,
  onAnnotationSelectionChange,
  reportTarget,
  onAnnotationsAccepted,
  onLocalComposerSubmit,
  onConsumeSuppressedComposerClear,
  onLocalPermissionAction,
  onLocalNativeTap,
  children,
}: {
  serverId: string;
  agentId: string;
  preferredCardId?: string | null;
  noticeCard?: EmbeddedChatSlot["noticeCard"];
  onSelectCard?: (cardId: string) => void;
  theme: PluginTheme;
  onCardSettled?: (event: EmbeddedCardSettledEvent) => void;
  onCardBusyChange?: (fingerprint: string, busy: boolean) => void;
  onConnectionChange?: (connection: EmbeddedChatConnection | null) => void;
  onAnnotationSelectionChange?: EmbeddedChatSlot["onAnnotationSelectionChange"];
  reportTarget?: EmbeddedChatSlot["reportTarget"];
  onAnnotationsAccepted?: EmbeddedChatSlot["onAnnotationsAccepted"];
  onLocalComposerSubmit?: (text: string) => void;
  onConsumeSuppressedComposerClear?: () => boolean;
  onLocalPermissionAction?: () => void;
  onLocalNativeTap?: () => void;
  children: ReactNode;
}) {
  const paneRef = useRef<View>(null);
  const entryScrollHandleRef = useRef<EntryScrollAttachmentHandle | null>(null);
  const scrollToLatestReplyTop = useScrollToLatestReplyTopEnabled(serverId);
  const scrollToLatestReplyTopRef = useRef(scrollToLatestReplyTop);
  scrollToLatestReplyTopRef.current = scrollToLatestReplyTop;
  const [connection, setConnection] = useState<EmbeddedChatConnection | null>(null);
  const [anchor, setAnchor] = useState<EmbeddedChatAnchor | null>(null);
  const [pinsBar, setPinsBar] = useState(Platform.OS === "web");
  const cardSettledRef = useRef(onCardSettled);
  cardSettledRef.current = onCardSettled;
  const cardBusyRef = useRef(onCardBusyChange);
  cardBusyRef.current = onCardBusyChange;
  const connectionChangeRef = useRef(onConnectionChange);
  connectionChangeRef.current = onConnectionChange;
  const composerSubmitRef = useRef(onLocalComposerSubmit);
  composerSubmitRef.current = onLocalComposerSubmit;
  const consumeSuppressedRef = useRef(onConsumeSuppressedComposerClear);
  consumeSuppressedRef.current = onConsumeSuppressedComposerClear;
  const permissionActionRef = useRef(onLocalPermissionAction);
  permissionActionRef.current = onLocalPermissionAction;
  const nativeTapRef = useRef(onLocalNativeTap);
  nativeTapRef.current = onLocalNativeTap;
  const touchStartRef = useRef<NativeTapStartPoint | null>(null);

  // The transcript exists once its footer connects, and a remounted one connects again.
  useEffect(() => {
    if (Platform.OS !== "web" || !connection) return;
    return observeEmbeddedChatAnchor(paneRef.current, (next) => {
      setAnchor(next);
      setPinsBar(next !== null);
    });
  }, [connection]);

  useEffect(() => {
    if (Platform.OS !== "web") return;
    return observeEmbeddedLocalIntents(paneRef.current, {
      onComposerSubmit: (text) => composerSubmitRef.current?.(text),
      onPermissionAction: () => permissionActionRef.current?.(),
    });
  }, [serverId, agentId]);

  useEffect(() => {
    if (Platform.OS !== "web") return;
    const handle = attachEntryScrollAnchorInPane({
      paneNode: paneRef.current,
      hostId: serverId,
      agentId,
      enabled: scrollToLatestReplyTopRef.current,
    });
    entryScrollHandleRef.current = handle;
    return () => {
      handle.detach();
      if (entryScrollHandleRef.current === handle) {
        entryScrollHandleRef.current = null;
      }
    };
  }, [serverId, agentId]);

  useEffect(() => {
    if (Platform.OS !== "web") return;
    entryScrollHandleRef.current?.update({ enabled: scrollToLatestReplyTop });
  }, [scrollToLatestReplyTop]);

  const connect = useCallback((next: EmbeddedChatConnection | null) => {
    setConnection(next);
    connectionChangeRef.current?.(next);
  }, []);
  useEffect(() => () => connectionChangeRef.current?.(null), []);
  const focusComposer = useCallback(() => focusEmbeddedComposerInPane(paneRef.current), []);
  const handleCardSettled = useCallback((event: EmbeddedCardSettledEvent) => {
    cardSettledRef.current?.(event);
  }, []);
  const handleCardBusyChange = useCallback((fingerprint: string, busy: boolean) => {
    cardBusyRef.current?.(fingerprint, busy);
  }, []);
  const handleComposerSubmit = useCallback((text: string) => {
    composerSubmitRef.current?.(text);
  }, []);
  const handleConsumeSuppressedComposerClear = useCallback(
    () => consumeSuppressedRef.current?.() ?? false,
    [],
  );
  const handleNativeTouchStart = useCallback((event: GestureResponderEvent) => {
    if (Platform.OS === "web") return;
    const ne = event.nativeEvent;
    const touches = ne.touches ?? [];
    touchStartRef.current = {
      x: ne.pageX,
      y: ne.pageY,
      atMs: Date.now(),
      multiTouch: touches.length > 1,
    };
  }, []);
  const handleNativeTouchCancel = useCallback(() => {
    touchStartRef.current = null;
  }, []);
  const handleNativeTouchEnd = useCallback((event: GestureResponderEvent) => {
    if (Platform.OS === "web") return;
    const start = touchStartRef.current;
    touchStartRef.current = null;
    const ne = event.nativeEvent;
    if (isCrispNativeTap(start, { x: ne.pageX, y: ne.pageY, atMs: Date.now() })) {
      nativeTapRef.current?.();
    }
  }, []);
  const slot = useMemo<EmbeddedChatSlot>(
    () => ({
      pinsBar,
      connect,
      focusComposer,
      preferredCardId,
      noticeCard,
      onSelectCard,
      onAnnotationSelectionChange,
      ...(reportTarget ? { reportTarget } : {}),
      ...(onAnnotationsAccepted ? { onAnnotationsAccepted } : {}),
      ...(onCardSettled ? { onCardSettled: handleCardSettled } : {}),
      ...(onCardBusyChange ? { onCardBusyChange: handleCardBusyChange } : {}),
      ...(onLocalComposerSubmit ? { onComposerSubmit: handleComposerSubmit } : {}),
      ...(onConsumeSuppressedComposerClear
        ? { consumeSuppressedComposerClear: handleConsumeSuppressedComposerClear }
        : {}),
    }),
    [
      connect,
      focusComposer,
      handleCardBusyChange,
      handleCardSettled,
      handleComposerSubmit,
      handleConsumeSuppressedComposerClear,
      onAnnotationsAccepted,
      onCardBusyChange,
      onCardSettled,
      onConsumeSuppressedComposerClear,
      onLocalComposerSubmit,
      onAnnotationSelectionChange,
      onSelectCard,
      pinsBar,
      preferredCardId,
      noticeCard,
      reportTarget,
    ],
  );

  return (
    <View
      ref={paneRef}
      style={{ flex: 1, minHeight: 0 }}
      {...(Platform.OS !== "web"
        ? {
            onTouchStart: handleNativeTouchStart,
            onTouchEnd: handleNativeTouchEnd,
            onTouchCancel: handleNativeTouchCancel,
          }
        : {})}
    >
      <EmbeddedChatSlotContext.Provider value={slot}>{children}</EmbeddedChatSlotContext.Provider>
      {connection && anchor ? (
        <PinnedAnnotationBar
          serverId={serverId}
          agentId={agentId}
          connection={connection}
          anchor={anchor}
          paneNode={paneRef.current}
          theme={theme}
        />
      ) : null}
    </View>
  );
}

export function LiveChatPane({
  agentId,
  serverId,
  theme,
  compact,
  composerMode = "all",
  placeholder = "直接回复，或在上文选段批注…",
  preferredCardId,
  noticeCard,
  onSelectCard,
  onCardSettled,
  onCardBusyChange,
  onConnectionChange,
  onAnnotationSelectionChange,
  reportTarget,
  onAnnotationsAccepted,
  onLocalComposerSubmit,
  onConsumeSuppressedComposerClear,
  onLocalPermissionAction,
  onLocalNativeTap,
  onOpenAgent,
}: LiveChatPaneProps) {
  const colors = theme.colors;
  const type = typeScale(theme, compact);

  return (
    <View style={{ flex: 1, minHeight: 0, backgroundColor: colors.surface0 }}>
      {HostAgentChat ? (
        <AnnotatedAgentChat
          key={`${serverId}:${agentId}`}
          serverId={serverId}
          agentId={agentId}
          preferredCardId={preferredCardId}
          noticeCard={noticeCard}
          onSelectCard={onSelectCard}
          theme={theme}
          onCardSettled={onCardSettled}
          onCardBusyChange={onCardBusyChange}
          onConnectionChange={onConnectionChange}
          onAnnotationSelectionChange={onAnnotationSelectionChange}
          reportTarget={reportTarget}
          onAnnotationsAccepted={onAnnotationsAccepted}
          onLocalComposerSubmit={onLocalComposerSubmit}
          onConsumeSuppressedComposerClear={onConsumeSuppressedComposerClear}
          onLocalPermissionAction={onLocalPermissionAction}
          onLocalNativeTap={onLocalNativeTap}
        >
          <HostAgentChat
            agentId={agentId}
            hostId={serverId}
            composer={{ controls: composerMode, placeholder }}
            testID="ask-inbox-agent-chat"
          />
        </AnnotatedAgentChat>
      ) : (
        <View
          style={{
            flex: 1,
            alignItems: "center",
            justifyContent: "center",
            padding: 24,
            gap: 12,
          }}
        >
          <Text style={{ color: colors.foregroundMuted, fontSize: type.sm, textAlign: "center" }}>
            当前客户端版本不支持内嵌实时对话，请在原标签页查看。
          </Text>
          <Pressable
            accessibilityRole="button"
            onPress={onOpenAgent}
            style={({ pressed }) => ({
              minHeight: 36,
              paddingHorizontal: 14,
              borderRadius: 8,
              backgroundColor: colors.accent,
              opacity: pressed ? 0.85 : 1,
              alignItems: "center",
              justifyContent: "center",
            })}
          >
            <Text style={{ color: colors.accentForeground, fontSize: type.sm, fontWeight: "600" }}>
              打开原对话
            </Text>
          </Pressable>
        </View>
      )}
    </View>
  );
}
