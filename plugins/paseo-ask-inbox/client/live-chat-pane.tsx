import type { PluginTheme } from "@getpaseo/plugin";
import * as PluginUi from "@getpaseo/plugin/client/ui";
import { Icon, ProviderIcon, type AgentChatProps } from "@getpaseo/plugin/client/ui";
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
  type EmbeddedChatConnection,
  type EmbeddedChatSlot,
} from "./embedded-chat-slot";
import { ASK_INBOX_ACTIONS, OptionalShortcut } from "./inbox-actions";
import { typeScale } from "./theme";
import {
  focusEmbeddedComposerInPane,
  observeEmbeddedChatAnchor,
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
  hostLabel: string;
  title?: string;
  provider?: string;
  theme: PluginTheme;
  compact: boolean;
  hideHeader?: boolean;
  composerMode?: "none" | "all";
  placeholder?: string;
  preferredCardId?: string | null;
  onSelectCard?: (cardId: string) => void;
  headerActions?: ReactNode;
  onOpenAgent: () => void;
}

/** Adds the annotation bar that Paseo's own tabs show above the composer but embeds leave out. */
function AnnotatedAgentChat({
  serverId,
  agentId,
  preferredCardId,
  onSelectCard,
  theme,
  children,
}: {
  serverId: string;
  agentId: string;
  preferredCardId?: string | null;
  onSelectCard?: (cardId: string) => void;
  theme: PluginTheme;
  children: ReactNode;
}) {
  const paneRef = useRef<View>(null);
  const [connection, setConnection] = useState<EmbeddedChatConnection | null>(null);
  const [anchor, setAnchor] = useState<EmbeddedChatAnchor | null>(null);
  const [pinsBar, setPinsBar] = useState(Platform.OS === "web");

  // The transcript exists once its footer connects, and a remounted one connects again.
  useEffect(() => {
    if (Platform.OS !== "web" || !connection) return;
    return observeEmbeddedChatAnchor(paneRef.current, (next) => {
      setAnchor(next);
      setPinsBar(next !== null);
    });
  }, [connection]);

  const connect = useCallback((next: EmbeddedChatConnection | null) => setConnection(next), []);
  const focusComposer = useCallback(() => focusEmbeddedComposerInPane(paneRef.current), []);
  const slot = useMemo<EmbeddedChatSlot>(
    () => ({ pinsBar, connect, focusComposer, preferredCardId, onSelectCard }),
    [connect, focusComposer, onSelectCard, pinsBar, preferredCardId],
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
  hostLabel,
  title,
  provider,
  theme,
  compact,
  hideHeader = false,
  composerMode = "none",
  placeholder = "直接追问或回复原对话…",
  preferredCardId,
  onSelectCard,
  headerActions,
  onOpenAgent,
}: LiveChatPaneProps) {
  const colors = theme.colors;
  const type = typeScale(theme, compact);

  return (
    <View style={{ flex: 1, minHeight: 0, backgroundColor: colors.surface0 }}>
      {!hideHeader ? (
        <View
          style={{
            paddingHorizontal: compact ? 12 : 14,
            paddingVertical: 9,
            borderBottomWidth: 1,
            borderBottomColor: colors.border,
            backgroundColor: colors.surface1,
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
          }}
        >
          <View style={{ flex: 1, flexDirection: "row", alignItems: "center", gap: 7, minWidth: 0 }}>
            {provider && title ? (
              <ProviderIcon provider={provider} size={15} />
            ) : (
              <View
                style={{
                  width: 7,
                  height: 7,
                  borderRadius: 4,
                  backgroundColor: colors.statusSuccess,
                }}
              />
            )}
            <Text
              numberOfLines={1}
              style={{
                flexShrink: 1,
                color: colors.foreground,
                fontSize: type.sm,
                fontWeight: "600",
              }}
            >
              {title ?? "实时对话"}
            </Text>
            <Text
              numberOfLines={1}
              style={{
                color: colors.foregroundMuted,
                fontSize: type.badge,
              }}
            >
              · {hostLabel}
            </Text>
          </View>

          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            {headerActions}
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="在标签页打开原对话"
              onPress={onOpenAgent}
              style={({ pressed }) => ({
                minHeight: 30,
                paddingHorizontal: 9,
                borderRadius: 7,
                borderWidth: 1,
                borderColor: colors.border,
                backgroundColor: pressed ? colors.surface2 : colors.surface0,
                flexDirection: "row",
                alignItems: "center",
                gap: 5,
              })}
            >
              <Icon name="ExternalLink" size={12} color={colors.foregroundMuted} />
              <Text style={{ color: colors.foreground, fontSize: type.caption, fontWeight: "500" }}>
                标签页
              </Text>
              {!compact ? <OptionalShortcut action={ASK_INBOX_ACTIONS.openAgent} /> : null}
            </Pressable>
          </View>
        </View>
      ) : null}

      {HostAgentChat ? (
        <AnnotatedAgentChat
          key={`${serverId}:${agentId}`}
          serverId={serverId}
          agentId={agentId}
          preferredCardId={preferredCardId}
          onSelectCard={onSelectCard}
          theme={theme}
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
