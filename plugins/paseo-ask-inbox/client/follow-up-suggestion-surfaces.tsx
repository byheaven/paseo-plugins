import type { PluginTheme } from "@getpaseo/plugin";
import {
  useAgent,
  useComposers,
  type PluginChatFooterItemProps,
  type PluginClientContext,
  type PluginComposerPillItemProps,
} from "@getpaseo/plugin/client";
import { Icon, useToast } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Pressable, Text, View } from "react-native";
import {
  PENDING_CARD_METADATA_KEY,
  PENDING_CARDS_METADATA_KEY,
} from "../shared/ask-card";
import type { FollowUpSuggestion } from "../shared/follow-up-suggestion";
import { useEmbeddedChatSlot } from "./embedded-chat-slot";
import {
  acceptFollowUpIntoComposer,
  dismissFollowUpSuggestion,
  useFollowUpSuggestion,
  useHasActiveFooterCard,
} from "./follow-up-suggestion-store";
import {
  ASK_INBOX_ACTIONS,
  OptionalShortcut,
  useOptionalActionHandler,
  useOptionalActionScope,
} from "./inbox-actions";
import { resolveLiveComposerOnHost } from "./rpc-bridge";
import { useSettledCards } from "./settled-card-store";
import { accentTextColor, typeScale } from "./theme";
import {
  inspectActiveWebComposer,
  subscribeWebComposerFocus,
  type WebComposerFocusState,
} from "./web";

const SUGGESTION_PILL_HEIGHT = 32;
const PILL_TRACK_SETTLE_MS = 400;

interface SuggestionPillTrackState {
  readonly mounted: Map<string, number>;
  readonly listeners: Set<() => void>;
}

const PILL_TRACK_KEY = Symbol.for("paseo-ask-inbox.follow-up-pill-tracks.v1");

function getPillTracks(): SuggestionPillTrackState {
  const g = globalThis as typeof globalThis & { [PILL_TRACK_KEY]?: SuggestionPillTrackState };
  g[PILL_TRACK_KEY] ??= { mounted: new Map(), listeners: new Set() };
  return g[PILL_TRACK_KEY];
}

function trackKey(serverId: string, agentId: string): string {
  return `${serverId}::${agentId}`;
}

function notifyPillTracks(): void {
  for (const listener of getPillTracks().listeners) listener();
}

function subscribePillTracks(listener: () => void): () => void {
  const { listeners } = getPillTracks();
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function useWebComposerFocusState(enabled: boolean): WebComposerFocusState {
  const [state, setState] = useState<WebComposerFocusState>(() =>
    enabled ? inspectActiveWebComposer() : { composerFocused: false, isComposing: false, domText: null },
  );
  useEffect(() => {
    if (!enabled) {
      setState({ composerFocused: false, isComposing: false, domText: null });
      return;
    }
    setState(inspectActiveWebComposer());
    return subscribeWebComposerFocus((next) => setState(next));
  }, [enabled]);
  return state;
}

function useFollowUpEligibility(serverId: string, agentId: string) {
  const suggestion = useFollowUpSuggestion(serverId, agentId);
  const composers = useComposers({ agentId });
  const latestComposers = useRef(composers);
  latestComposers.current = composers;
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const agentMeta = useAgent(agentId, (entry) => ({
    status: entry.status,
    hasRawPendingCard: Boolean(
      entry.metadata?.[PENDING_CARDS_METADATA_KEY] || entry.metadata?.[PENDING_CARD_METADATA_KEY],
    ),
    pendingPermissionsCount: entry.pendingPermissions?.length ?? 0,
  }));
  const { ready: settledCardsReady } = useSettledCards(serverId, agentId);
  const hasActiveFooterCard = useHasActiveFooterCard(serverId, agentId);

  const getComposer = useCallback(
    () =>
      resolveLiveComposerOnHost(serverId, agentId) ??
      (mounted.current ? latestComposers.current[0] : undefined),
    [agentId, serverId],
  );

  const agentComposer = composers[0];
  const isBusy = agentMeta?.status === "running" || agentMeta?.status === "initializing";
  const hasUnresolvedCardUncertainty = Boolean(agentMeta?.hasRawPendingCard && !settledCardsReady);
  const hasPendingPermissions = (agentMeta?.pendingPermissionsCount ?? 0) > 0;
  const hasRawComposerText = (agentComposer?.prompt.length ?? 0) > 0;
  /** Paseo lists no composer for an archived session, which takes no more messages. */
  const canSend = composers.length > 0;

  const visible = Boolean(
    suggestion &&
      canSend &&
      !isBusy &&
      !hasRawComposerText &&
      !hasActiveFooterCard &&
      !hasUnresolvedCardUncertainty &&
      !hasPendingPermissions,
  );

  return {
    suggestion,
    visible,
    agentComposer,
    getComposer,
  };
}

export function FollowUpSuggestionBar({
  suggestion,
  theme,
  compact,
  showShortcutBadge,
  fullWidth,
  onAccept,
  onDismiss,
}: {
  readonly suggestion: FollowUpSuggestion;
  readonly theme: PluginTheme;
  readonly compact: boolean;
  readonly showShortcutBadge: boolean;
  readonly fullWidth?: boolean;
  readonly onAccept: () => void;
  readonly onDismiss: () => void;
}) {
  const colors = theme.colors;
  const type = typeScale(theme, compact);
  const accent = accentTextColor(theme);

  return (
    <View
      testID="follow-up-suggestion-bar"
      style={{
        height: SUGGESTION_PILL_HEIGHT,
        maxWidth: fullWidth ? "100%" : compact ? 224 : 440,
        flexShrink: 1,
        minWidth: 0,
        flexDirection: "row",
        alignItems: "center",
        alignSelf: "flex-start",
        backgroundColor: colors.surface1,
        borderWidth: 1,
        borderColor: colors.border,
        borderRadius: 999,
        paddingHorizontal: 3,
        gap: 2,
        shadowColor: "#000000",
        shadowOpacity: 0.16,
        shadowRadius: 6,
        shadowOffset: { width: 0, height: 1 },
      }}
    >
      <Pressable
        testID="follow-up-suggestion-accept"
        accessibilityRole="button"
        accessibilityLabel={`填入建议追问：${suggestion.question}`}
        hitSlop={{ top: 8, bottom: 8 }}
        onPress={onAccept}
        style={({ pressed }) => ({
          height: 24,
          flexShrink: 1,
          minWidth: 0,
          paddingHorizontal: compact ? 8 : 10,
          borderRadius: 999,
          backgroundColor: pressed ? colors.surface2 : "transparent",
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
        })}
      >
        <Icon name="Sparkles" size={13} color={accent} />
        <Text
          selectable={false}
          numberOfLines={1}
          ellipsizeMode="tail"
          style={{
            flexShrink: 1,
            minWidth: 0,
            color: colors.foreground,
            fontSize: type.caption,
            fontWeight: "500",
          }}
        >
          {suggestion.question}
        </Text>
        {showShortcutBadge && !compact ? (
          <View style={{ marginLeft: 2, flexShrink: 0 }}>
            <OptionalShortcut action={ASK_INBOX_ACTIONS.acceptFollowUp} />
          </View>
        ) : null}
      </Pressable>

      <View
        style={{
          width: 1,
          height: 14,
          flexShrink: 0,
          backgroundColor: colors.border,
          marginHorizontal: 1,
        }}
      />

      <Pressable
        testID="follow-up-suggestion-dismiss"
        accessibilityRole="button"
        accessibilityLabel="忽略建议追问"
        hitSlop={8}
        onPress={onDismiss}
        style={({ pressed }) => ({
          width: 24,
          height: 24,
          flexShrink: 0,
          borderRadius: 999,
          alignItems: "center",
          justifyContent: "center",
          backgroundColor: pressed ? colors.surface2 : "transparent",
        })}
      >
        <Icon name="X" size={12} color={colors.foregroundMuted} />
      </Pressable>
    </View>
  );
}

function FollowUpSuggestionPill({
  agentId,
  host,
  theme,
  layout,
}: PluginComposerPillItemProps) {
  const toast = useToast();
  const { suggestion, visible, agentComposer, getComposer } = useFollowUpEligibility(
    host.id,
    agentId,
  );
  const focusedComposers = useComposers({ focused: true });
  const isFocusedAgent = Boolean(agentComposer && focusedComposers[0] === agentComposer);
  const isWeb = layout.platform === "web";
  const webFocus = useWebComposerFocusState(isWeb && visible && isFocusedAgent);

  useEffect(() => {
    const key = trackKey(host.id, agentId);
    const { mounted } = getPillTracks();
    mounted.set(key, (mounted.get(key) ?? 0) + 1);
    notifyPillTracks();
    return () => {
      const remaining = (mounted.get(key) ?? 1) - 1;
      if (remaining > 0) mounted.set(key, remaining);
      else mounted.delete(key);
      notifyPillTracks();
    };
  }, [agentId, host.id]);

  const tabScopeActive = Boolean(
    visible && isFocusedAgent && (!isWeb || (webFocus.composerFocused && !webFocus.isComposing)),
  );
  const scope = useOptionalActionScope("follow-up-suggestion", { active: tabScopeActive });

  const acceptFromClick = useCallback(() => {
    if (!suggestion) return;
    const live = isWeb ? inspectActiveWebComposer() : { composerFocused: false, isComposing: false, domText: null };
    const result = acceptFollowUpIntoComposer({
      composer: getComposer(),
      question: suggestion.question,
      domText: isWeb && live.composerFocused ? live.domText : null,
      isComposing: live.isComposing,
      onDismiss: () => dismissFollowUpSuggestion(host.id, agentId, suggestion.id),
    });
    if (result === "non-empty") {
      toast.show("输入框已有内容，未覆盖", { variant: "info" });
    }
  }, [agentId, getComposer, host.id, isWeb, suggestion, toast]);

  useOptionalActionHandler(
    ASK_INBOX_ACTIONS.acceptFollowUp,
    () => {
      if (!visible || !suggestion || !isFocusedAgent) return { handled: false };
      const live = isWeb
        ? inspectActiveWebComposer()
        : { composerFocused: true, isComposing: false, domText: null };
      if (isWeb && (!live.composerFocused || live.isComposing)) {
        return { handled: false };
      }
      const result = acceptFollowUpIntoComposer({
        composer: getComposer(),
        question: suggestion.question,
        domText: live.domText,
        isComposing: live.isComposing,
        onDismiss: () => dismissFollowUpSuggestion(host.id, agentId, suggestion.id),
      });
      if (result !== "accepted") return { handled: false };
    },
    { scope, enabled: tabScopeActive },
  );

  if (!visible || !suggestion) return null;
  return (
    <FollowUpSuggestionBar
      suggestion={suggestion}
      theme={theme}
      compact={layout.compact}
      showShortcutBadge={!layout.compact}
      onAccept={acceptFromClick}
      onDismiss={() => dismissFollowUpSuggestion(host.id, agentId, suggestion.id)}
    />
  );
}

function FollowUpSuggestionChatFooter({
  agentId,
  host,
  theme,
  layout,
}: PluginChatFooterItemProps) {
  const toast = useToast();
  const slot = useEmbeddedChatSlot();
  const { suggestion, visible, getComposer } = useFollowUpEligibility(host.id, agentId);
  const key = trackKey(host.id, agentId);
  const hasPillTrack = useSyncExternalStore(
    subscribePillTracks,
    () => getPillTracks().mounted.has(key),
    () => getPillTracks().mounted.has(key),
  );
  const [settled, setSettled] = useState(false);

  useEffect(() => {
    const timer = setTimeout(() => setSettled(true), PILL_TRACK_SETTLE_MS);
    return () => clearTimeout(timer);
  }, []);

  const isWeb = layout.platform === "web";
  const acceptFromClick = useCallback(() => {
    if (!suggestion) return;
    const live = isWeb ? inspectActiveWebComposer() : { composerFocused: false, isComposing: false, domText: null };
    const result = acceptFollowUpIntoComposer({
      composer: getComposer(),
      question: suggestion.question,
      domText: isWeb && live.composerFocused ? live.domText : null,
      isComposing: live.isComposing,
      onDismiss: () => dismissFollowUpSuggestion(host.id, agentId, suggestion.id),
    });
    if (result === "non-empty") {
      toast.show("输入框已有内容，未覆盖", { variant: "info" });
    }
  }, [agentId, getComposer, host.id, isWeb, suggestion, toast]);

  // Inside embedded Inbox chat (slot !== null), an open background agent tab must not suppress it.
  const shownInTabPillTrack = slot === null && (hasPillTrack || !settled);
  if (!visible || !suggestion || shownInTabPillTrack) return null;

  return (
    <View style={{ paddingVertical: 6 }}>
      <FollowUpSuggestionBar
        suggestion={suggestion}
        theme={theme}
        compact={layout.compact}
        showShortcutBadge={false}
        fullWidth
        onAccept={acceptFromClick}
        onDismiss={() => dismissFollowUpSuggestion(host.id, agentId, suggestion.id)}
      />
    </View>
  );
}

export function registerFollowUpSuggestionSurfaces(client: PluginClientContext): () => void {
  const removers: Array<() => void> = [];
  if (typeof client.addComposerPillItem === "function") {
    removers.push(
      client.addComposerPillItem({
        id: "follow-up-suggestion",
        title: "建议追问",
        Component: FollowUpSuggestionPill,
      }),
    );
  }
  if (client.addChatFooterItem) {
    removers.push(
      client.addChatFooterItem({
        id: "follow-up-suggestion-footer",
        Component: FollowUpSuggestionChatFooter,
      }),
    );
  }
  return () => {
    for (const remove of removers) remove();
  };
}
