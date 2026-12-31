import type { PluginTheme } from "@getpaseo/plugin";
import {
  useAgent,
  useComposers,
  type PluginChatFooterItemProps,
  type PluginClientContext,
  type PluginComposerPillItemProps,
  type PluginOpenScreenInput,
} from "@getpaseo/plugin/client";
import { Icon, useToast } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Pressable, Text, View } from "react-native";
import type { FollowUpSuggestion } from "../shared/follow-up-suggestion";
import { ASK_INBOX_SCREEN_ID } from "../shared/types";
import { useEmbeddedChatSlot } from "./embedded-chat-slot";
import {
  acceptFollowUpIntoComposer,
  dismissFollowUpSuggestion,
  shouldShowFollowUpSuggestion,
  spawnFollowUpTopic,
  useFollowUpSuggestionState,
} from "./follow-up-suggestion-store";
import {
  ASK_INBOX_ACTIONS,
  OptionalShortcut,
  useOptionalActionHandler,
  useOptionalActionScope,
} from "./inbox-actions";
import { focusAgentOnHost, resolveLiveComposerOnHost } from "./rpc-bridge";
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
  const { suggestion, retainedDuringActiveTurn } = useFollowUpSuggestionState(serverId, agentId);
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
    pendingPermissionsCount: entry.pendingPermissions?.length ?? 0,
  }));

  const getComposer = useCallback(
    () =>
      resolveLiveComposerOnHost(serverId, agentId) ??
      (mounted.current ? latestComposers.current[0] : undefined),
    [agentId, serverId],
  );

  const agentComposer = composers[0];
  const isBusy = agentMeta?.status === "running" || agentMeta?.status === "initializing";
  const hasPendingPermissions = (agentMeta?.pendingPermissionsCount ?? 0) > 0;
  const hasRawComposerText = (agentComposer?.prompt.length ?? 0) > 0;
  /** Paseo lists no composer for an archived session, which takes no more messages. */
  const canSend = composers.length > 0;

  const visible = shouldShowFollowUpSuggestion({
    suggestion,
    canSend,
    isBusy,
    retainedDuringActiveTurn,
    hasRawComposerText,
    hasPendingPermissions,
  });

  return {
    suggestion,
    visible,
    agentComposer,
    getComposer,
  };
}

function useSpawnFollowUpTopic(params: {
  readonly serverId: string;
  readonly agentId: string;
  readonly suggestion: FollowUpSuggestion | null;
  readonly navigation?: PluginComposerPillItemProps["navigation"];
  readonly openScreen: (input: PluginOpenScreenInput) => void;
}) {
  const { serverId, agentId, suggestion, navigation, openScreen } = params;
  const toast = useToast();
  const [spawning, setSpawning] = useState(false);
  const inFlightRef = useRef(false);
  const mountedRef = useRef(true);
  const navSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    navSeqRef.current += 1;
    return () => {
      mountedRef.current = false;
      navSeqRef.current += 1;
    };
  }, [agentId, serverId]);

  const spawn = useCallback(async () => {
    if (!suggestion || inFlightRef.current) return;
    inFlightRef.current = true;
    setSpawning(true);
    const seq = ++navSeqRef.current;
    try {
      const result = await spawnFollowUpTopic(serverId, agentId, suggestion.id);
      if (!mountedRef.current) return;
      if (!result.ok || !result.agentId) {
        if (result.stale) {
          toast.show(result.error || "该追问建议已过期", { variant: "info" });
        } else {
          toast.error(result.error || "开启新话题失败");
        }
        return;
      }
      // Do not steal focus if the user switched away while the host was spawning.
      if (navSeqRef.current !== seq) return;
      const targetAgentId = result.agentId;
      if (navigation?.openAgent) {
        navigation.openAgent({ agentId: targetAgentId, serverId });
        return;
      }
      const focused = await focusAgentOnHost(serverId, targetAgentId).catch(() => false);
      if (focused || !mountedRef.current || navSeqRef.current !== seq) return;
      openScreen({
        screenId: ASK_INBOX_SCREEN_ID,
        params: {
          jumpAgentId: targetAgentId,
          jumpServerId: serverId,
          focusAt: String(Date.now()),
        },
      });
    } finally {
      inFlightRef.current = false;
      if (mountedRef.current) setSpawning(false);
    }
  }, [agentId, navigation, openScreen, serverId, suggestion, toast]);

  return { spawning, spawn };
}

export function FollowUpSuggestionBar({
  suggestion,
  theme,
  compact,
  showShortcutBadge,
  fullWidth,
  spawning = false,
  onAccept,
  onSpawnTopic,
  onDismiss,
}: {
  readonly suggestion: FollowUpSuggestion;
  readonly theme: PluginTheme;
  readonly compact: boolean;
  readonly showShortcutBadge: boolean;
  readonly fullWidth?: boolean;
  readonly spawning?: boolean;
  readonly onAccept: () => void;
  readonly onSpawnTopic?: () => void;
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
        maxWidth: fullWidth ? "100%" : compact ? 236 : 490,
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
        disabled={spawning}
        hitSlop={{ top: 8, bottom: 8 }}
        onPress={onAccept}
        style={({ pressed }) => ({
          height: 24,
          flexShrink: 1,
          minWidth: 0,
          paddingHorizontal: compact ? 8 : 10,
          borderRadius: 999,
          backgroundColor: pressed ? colors.surface2 : "transparent",
          opacity: spawning ? 0.55 : 1,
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

      {onSpawnTopic ? (
        <>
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
            testID="follow-up-suggestion-new-topic"
            accessibilityRole="button"
            accessibilityLabel={`带着建议追问开启新话题：${suggestion.question}`}
            accessibilityState={{ busy: spawning, disabled: spawning }}
            disabled={spawning}
            hitSlop={{ top: 8, bottom: 8, left: 2, right: 2 }}
            onPress={onSpawnTopic}
            style={({ pressed }) => ({
              height: 24,
              ...(compact ? { width: 26, justifyContent: "center" as const } : { paddingHorizontal: 8 }),
              flexShrink: 0,
              borderRadius: 999,
              backgroundColor: pressed ? colors.surface2 : "transparent",
              opacity: spawning ? 0.5 : 1,
              flexDirection: "row",
              alignItems: "center",
              gap: 4,
            })}
          >
            <Icon name="SquarePen" size={compact ? 13 : 12} color={accent} />
            {!compact ? (
              <Text
                selectable={false}
                style={{
                  color: accent,
                  fontSize: type.caption,
                  fontWeight: "600",
                }}
              >
                {spawning ? "开启中…" : "新话题"}
              </Text>
            ) : null}
          </Pressable>
        </>
      ) : null}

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
        disabled={spawning}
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
          opacity: spawning ? 0.45 : 1,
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
  navigation,
  openScreen,
}: PluginComposerPillItemProps) {
  const toast = useToast();
  const { suggestion, visible, agentComposer, getComposer } = useFollowUpEligibility(
    host.id,
    agentId,
  );
  const { spawning, spawn } = useSpawnFollowUpTopic({
    serverId: host.id,
    agentId,
    suggestion,
    navigation,
    openScreen,
  });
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

  // Native mobile runtimes cannot verify composer focus or IME state, so Tab binds only on web/desktop.
  const tabScopeActive = Boolean(
    isWeb && visible && !spawning && isFocusedAgent && webFocus.composerFocused && !webFocus.isComposing,
  );
  const scope = useOptionalActionScope("follow-up-suggestion", { active: tabScopeActive });

  const acceptFromClick = useCallback(() => {
    if (!suggestion || spawning) return;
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
  }, [agentId, getComposer, host.id, isWeb, spawning, suggestion, toast]);

  useOptionalActionHandler(
    ASK_INBOX_ACTIONS.acceptFollowUp,
    () => {
      if (!isWeb || !visible || spawning || !suggestion || !isFocusedAgent) return { handled: false };
      const live = inspectActiveWebComposer();
      if (!live.composerFocused || live.isComposing) {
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
      showShortcutBadge={isWeb && !layout.compact}
      spawning={spawning}
      onAccept={acceptFromClick}
      onSpawnTopic={() => void spawn()}
      onDismiss={() => dismissFollowUpSuggestion(host.id, agentId, suggestion.id)}
    />
  );
}

function FollowUpSuggestionChatFooter({
  agentId,
  host,
  theme,
  layout,
  navigation,
  openScreen,
}: PluginChatFooterItemProps) {
  const toast = useToast();
  const slot = useEmbeddedChatSlot();
  const { suggestion, visible, getComposer } = useFollowUpEligibility(host.id, agentId);
  const { spawning, spawn } = useSpawnFollowUpTopic({
    serverId: host.id,
    agentId,
    suggestion,
    navigation,
    openScreen,
  });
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
    if (!suggestion || spawning) return;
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
  }, [agentId, getComposer, host.id, isWeb, spawning, suggestion, toast]);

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
        spawning={spawning}
        onAccept={acceptFromClick}
        onSpawnTopic={() => void spawn()}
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
