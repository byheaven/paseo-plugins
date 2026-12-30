import type { PluginTheme } from "@getpaseo/plugin";
import {
  useComposers,
  usePaseo,
  type PluginChatFooterItemProps,
  type PluginClientContext,
  type PluginComposerPillItemProps,
  type PluginComposerPillPopoverProps,
} from "@getpaseo/plugin/client";
import { Modal, ScrollView } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { View } from "react-native";
import {
  AnnotationBar,
  AnnotationList,
  shouldShowAnnotationBar,
  useSendAnnotations,
} from "./annotation-bar";
import { useAnnotationSession, useInlineChatAnnotationsEnabled } from "./chat-annotation-store";
import { useEmbeddedChatSlot, type EmbeddedChatConnection } from "./embedded-chat-slot";
import { resolveLiveComposerOnHost } from "./rpc-bridge";
import {
  EMBEDDED_ANNOTATION_BAR_HEIGHT_PX,
  setEmbeddedChatBarVisible,
  type EmbeddedChatAnchor,
} from "./web";

const MODAL_INSET = 24;
const NARROW_COMPOSER_WIDTH = 520;
/** An agent tab mounts its pill track right after its transcript; wait for it before filling in. */
const PILL_TRACK_SETTLE_MS = 400;

export function useComposerAccess(serverId: string, agentId: string) {
  const composers = useComposers({ agentId });
  const latest = useRef(composers);
  latest.current = composers;
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const getComposer = useCallback(
    () =>
      resolveLiveComposerOnHost(serverId, agentId) ??
      (mounted.current ? latest.current[0] : undefined),
    [agentId, serverId],
  );
  return {
    paseo: usePaseo(),
    getComposer,
    hasComposerText: (composers[0]?.prompt.trim().length ?? 0) > 0,
    /** Paseo lists no composer for an archived session, which takes no more messages. */
    canSend: composers.length > 0,
  };
}

interface PillTrackState {
  mounted: Map<string, number>;
  openLists: Set<string>;
  listeners: Set<() => void>;
}

const pillTracks: PillTrackState = {
  mounted: new Map(),
  openLists: new Set(),
  listeners: new Set(),
};

function notifyPillTracks(): void {
  for (const listener of pillTracks.listeners) listener();
}

function subscribePillTracks(listener: () => void): () => void {
  pillTracks.listeners.add(listener);
  return () => {
    pillTracks.listeners.delete(listener);
  };
}

function AnnotationListPopover({
  theme,
  host,
  layout,
  agentId,
  close,
}: PluginComposerPillPopoverProps) {
  const session = useAnnotationSession(host.id, agentId);
  const access = useComposerAccess(host.id, agentId);
  const send = useSendAnnotations(host.id, agentId, access);

  useEffect(() => {
    pillTracks.openLists.add(agentId);
    notifyPillTracks();
    return () => {
      pillTracks.openLists.delete(agentId);
      notifyPillTracks();
    };
  }, [agentId]);

  return (
    <View style={{ flex: 1, minHeight: 0 }}>
      <ScrollView style={{ flex: 1 }}>
        <AnnotationList
          serverId={host.id}
          agentId={agentId}
          session={session}
          theme={theme}
          compact={layout.compact}
          inset={14}
          canSend={access.canSend}
          hasComposerText={access.hasComposerText}
          getComposer={access.getComposer}
          onSend={(entries) => {
            void send(entries).then((sent) => {
              if (sent) close();
            });
          }}
        />
      </ScrollView>
    </View>
  );
}

function AnnotationPill({
  agentId,
  host,
  theme,
  layout,
  openPopover,
}: PluginComposerPillItemProps) {
  const enabled = useInlineChatAnnotationsEnabled(host.id);
  const session = useAnnotationSession(host.id, agentId);
  const access = useComposerAccess(host.id, agentId);
  const send = useSendAnnotations(host.id, agentId, access);
  const listOpen = useSyncExternalStore(subscribePillTracks, () =>
    pillTracks.openLists.has(agentId),
  );

  useEffect(() => {
    pillTracks.mounted.set(agentId, (pillTracks.mounted.get(agentId) ?? 0) + 1);
    notifyPillTracks();
    return () => {
      const remaining = (pillTracks.mounted.get(agentId) ?? 1) - 1;
      if (remaining > 0) pillTracks.mounted.set(agentId, remaining);
      else pillTracks.mounted.delete(agentId);
      notifyPillTracks();
    };
  }, [agentId]);

  if (!enabled || !shouldShowAnnotationBar(session)) return null;
  return (
    <AnnotationBar
      session={session}
      theme={theme}
      compact={layout.compact}
      listOpen={listOpen}
      canSend={access.canSend}
      hasComposerText={access.hasComposerText}
      onToggleList={() => openPopover(AnnotationListPopover)}
      onSend={(entries) => void send(entries)}
    />
  );
}

function AnnotationBarWithList({
  serverId,
  agentId,
  theme,
  compact,
  access,
}: {
  serverId: string;
  agentId: string;
  theme: PluginTheme;
  compact: boolean;
  access: EmbeddedChatConnection;
}) {
  const session = useAnnotationSession(serverId, agentId);
  const send = useSendAnnotations(serverId, agentId, access);
  const [listOpen, setListOpen] = useState(false);
  const shared = {
    session,
    theme,
    compact,
    canSend: access.canSend,
    hasComposerText: access.hasComposerText,
  };

  return (
    <>
      <AnnotationBar
        {...shared}
        listOpen={listOpen}
        onToggleList={() => setListOpen(true)}
        onSend={(entries) => void send(entries)}
      />
      <Modal title="本会话的批注" open={listOpen} onOpenChange={setListOpen}>
        <Modal.Content contentContainerStyle={{ padding: 0, gap: 0 }}>
          <AnnotationList
            {...shared}
            inset={MODAL_INSET}
            serverId={serverId}
            agentId={agentId}
            getComposer={access.getComposer}
            onSend={(entries) => {
              void send(entries).then((sent) => {
                if (sent) setListOpen(false);
              });
            }}
          />
        </Modal.Content>
      </Modal>
    </>
  );
}

/**
 * Paseo shows composer pills only in an agent's own tab. Every other place that shows the
 * conversation, such as the Inbox, still renders chat footers, so the bar reaches it from here:
 * pinned above the composer when the surrounding pane can place it, at the end of the chat
 * otherwise.
 */
function AnnotationChatFooter({ agentId, host, theme, layout }: PluginChatFooterItemProps) {
  const enabled = useInlineChatAnnotationsEnabled(host.id);
  const visible = shouldShowAnnotationBar(useAnnotationSession(host.id, agentId));
  const { paseo, getComposer, hasComposerText, canSend } = useComposerAccess(host.id, agentId);
  const slot = useEmbeddedChatSlot();
  const hasPillTrack = useSyncExternalStore(subscribePillTracks, () =>
    pillTracks.mounted.has(agentId),
  );
  const [settled, setSettled] = useState(false);

  useEffect(() => {
    const timer = setTimeout(() => setSettled(true), PILL_TRACK_SETTLE_MS);
    return () => clearTimeout(timer);
  }, []);

  const connect = slot?.connect;
  useEffect(() => {
    if (!connect || !enabled) return;
    connect({ paseo, getComposer, hasComposerText, canSend });
  }, [canSend, connect, enabled, getComposer, hasComposerText, paseo]);
  useEffect(() => () => connect?.(null), [connect, enabled]);

  const shownElsewhere = slot ? slot.pinsBar : hasPillTrack || !settled;
  if (!enabled || !visible || shownElsewhere) return null;
  return (
    <View style={{ paddingVertical: 8 }}>
      <AnnotationBarWithList
        serverId={host.id}
        agentId={agentId}
        theme={theme}
        compact={layout.compact}
        access={{ paseo, getComposer, hasComposerText, canSend }}
      />
    </View>
  );
}

/** The bar for a chat embedded in one of this plugin's panes, floating above its composer. */
export function PinnedAnnotationBar({
  serverId,
  agentId,
  connection,
  anchor,
  paneNode,
  theme,
}: {
  serverId: string;
  agentId: string;
  connection: EmbeddedChatConnection;
  anchor: EmbeddedChatAnchor;
  paneNode: unknown;
  theme: PluginTheme;
}) {
  const visible = shouldShowAnnotationBar(useAnnotationSession(serverId, agentId));

  useEffect(() => {
    setEmbeddedChatBarVisible(paneNode, visible);
    return () => setEmbeddedChatBarVisible(paneNode, false);
  }, [paneNode, visible]);

  if (!visible) return null;
  return (
    <View
      style={{
        position: "absolute",
        left: 0,
        right: 0,
        bottom: anchor.bottom,
        height: EMBEDDED_ANNOTATION_BAR_HEIGHT_PX,
        backgroundColor: theme.colors.surface0,
        paddingLeft: anchor.left,
        paddingRight: 16,
        justifyContent: "center",
      }}
    >
      <AnnotationBarWithList
        serverId={serverId}
        agentId={agentId}
        theme={theme}
        compact={anchor.width < NARROW_COMPOSER_WIDTH}
        access={connection}
      />
    </View>
  );
}

export function registerAnnotationSurfaces(client: PluginClientContext): () => void {
  const removers: Array<() => void> = [];
  if (typeof client.addComposerPillItem === "function") {
    removers.push(
      client.addComposerPillItem({
        id: "chat-annotations-bar",
        title: "批注",
        Component: AnnotationPill,
      }),
    );
  }
  if (client.addChatFooterItem) {
    removers.push(
      client.addChatFooterItem({ id: "chat-annotations-footer", Component: AnnotationChatFooter }),
    );
  }
  return () => {
    for (const remove of removers) remove();
  };
}
