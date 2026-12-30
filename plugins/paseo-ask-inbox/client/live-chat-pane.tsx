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
import { Platform, Pressable, Text, View } from "react-native";
import { PinnedAnnotationBar } from "./annotation-surfaces";
import {
  EmbeddedChatSlotContext,
  type EmbeddedCardSettledEvent,
  type EmbeddedChatConnection,
  type EmbeddedChatSlot,
} from "./embedded-chat-slot";
import { typeScale } from "./theme";
import {
  focusEmbeddedComposerInPane,
  observeEmbeddedChatAnchor,
  observeEmbeddedLocalIntents,
  type EmbeddedChatAnchor,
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
  onAnnotationSelectionChange?: EmbeddedChatSlot["onAnnotationSelectionChange"];
  reportTarget?: EmbeddedChatSlot["reportTarget"];
  onAnnotationsAccepted?: EmbeddedChatSlot["onAnnotationsAccepted"];
  onLocalComposerSubmit?: (text: string) => void;
  onLocalPermissionAction?: () => void;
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
  onAnnotationSelectionChange,
  reportTarget,
  onAnnotationsAccepted,
  onLocalComposerSubmit,
  onLocalPermissionAction,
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
  onAnnotationSelectionChange?: EmbeddedChatSlot["onAnnotationSelectionChange"];
  reportTarget?: EmbeddedChatSlot["reportTarget"];
  onAnnotationsAccepted?: EmbeddedChatSlot["onAnnotationsAccepted"];
  onLocalComposerSubmit?: (text: string) => void;
  onLocalPermissionAction?: () => void;
  children: ReactNode;
}) {
  const paneRef = useRef<View>(null);
  const [connection, setConnection] = useState<EmbeddedChatConnection | null>(null);
  const [anchor, setAnchor] = useState<EmbeddedChatAnchor | null>(null);
  const [pinsBar, setPinsBar] = useState(Platform.OS === "web");
  const cardSettledRef = useRef(onCardSettled);
  cardSettledRef.current = onCardSettled;
  const cardBusyRef = useRef(onCardBusyChange);
  cardBusyRef.current = onCardBusyChange;
  const composerSubmitRef = useRef(onLocalComposerSubmit);
  composerSubmitRef.current = onLocalComposerSubmit;
  const permissionActionRef = useRef(onLocalPermissionAction);
  permissionActionRef.current = onLocalPermissionAction;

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

  const connect = useCallback((next: EmbeddedChatConnection | null) => setConnection(next), []);
  const focusComposer = useCallback(() => focusEmbeddedComposerInPane(paneRef.current), []);
  const handleCardSettled = useCallback((event: EmbeddedCardSettledEvent) => {
    cardSettledRef.current?.(event);
  }, []);
  const handleCardBusyChange = useCallback((fingerprint: string, busy: boolean) => {
    cardBusyRef.current?.(fingerprint, busy);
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
    }),
    [
      connect,
      focusComposer,
      handleCardBusyChange,
      handleCardSettled,
      onAnnotationsAccepted,
      onCardBusyChange,
      onCardSettled,
      onAnnotationSelectionChange,
      onSelectCard,
      pinsBar,
      preferredCardId,
      noticeCard,
      reportTarget,
    ],
  );

  return (
    <View ref={paneRef} style={{ flex: 1, minHeight: 0 }}>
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
  onAnnotationSelectionChange,
  reportTarget,
  onAnnotationsAccepted,
  onLocalComposerSubmit,
  onLocalPermissionAction,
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
          onAnnotationSelectionChange={onAnnotationSelectionChange}
          reportTarget={reportTarget}
          onAnnotationsAccepted={onAnnotationsAccepted}
          onLocalComposerSubmit={onLocalComposerSubmit}
          onLocalPermissionAction={onLocalPermissionAction}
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
