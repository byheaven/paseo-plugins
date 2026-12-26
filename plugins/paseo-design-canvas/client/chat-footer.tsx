import {
  type PluginChatFooterItemProps,
  type PluginClientContext,
  useAgent,
  useTranslation,
} from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { type ComponentType, useEffect, useLayoutEffect, useState, useSyncExternalStore } from "react";
import { Pressable, Text, View } from "react-native";
import type { DesignChange } from "../shared/events";
import { useDesignCover } from "./cover";
import type { DesignActivity } from "./design-activity";
import type { ConnectedDesignHostBridge } from "./host-bridge";
import { messages } from "./i18n";
import { openCanvasInWorkspace } from "./layout-helper";
import { designChosenAt, showNewDesign } from "./open";
import { Thumbnail } from "./thumbnail";

const RETRY_MS = 1_000;
const PREVIEW_HEIGHT = 176;

/**
 * Brings an agent's design to the user at the end of the chat it came from. With room beside the chat it opens
 * there once, and closing it is final; on a phone, where it would cover the chat, a preview waits for a tap.
 */
export function designFooter(
  client: PluginClientContext,
  bridge: ConnectedDesignHostBridge,
  activity: DesignActivity,
): ComponentType<PluginChatFooterItemProps> {
  return function DesignFooter(props) {
    const { agentId, layout, host } = props;
    const workspaceId = useAgent(agentId, (agent) => agent.workspaceId) ?? "";
    const changes = useSyncExternalStore(activity.subscribe, () => activity.changesIn(workspaceId));

    useLayoutEffect(() => {
      bridge.ensureHost(host.id, host.label);
    }, [host.id, host.label]);

    useEffect(() => {
      if (layout.compact || changes.length === 0) return;
      let retry: ReturnType<typeof setTimeout> | undefined;
      const open = () => {
        const chosenAt = designChosenAt(workspaceId);
        const isNew = (change: DesignChange) => change.changedAt > chosenAt && activity.shownAt(change) === null;
        const newest = changes.find(isNew);
        if (!newest) return;
        try {
          showNewDesign(client.workspaceLayout(workspaceId), newest);
        } catch {
          // The workspace is still loading on this device.
          retry = setTimeout(open, RETRY_MS);
          return;
        }
        for (const change of changes.filter(isNew)) activity.markShown(change, change.changedAt);
      };
      open();
      return () => clearTimeout(retry);
    }, [changes, layout.compact, workspaceId]);

    const unseen = useSyncExternalStore(
      activity.subscribe,
      () => changes.find((change) => (activity.shownAt(change) ?? 0) < change.changedAt) ?? null,
    );
    if (!layout.compact || !unseen) return null;
    return (
      <DesignPreview
        {...props}
        key={unseen.slug}
        change={unseen}
        onOpen={() => {
          openCanvasInWorkspace(client.workspaceLayout(workspaceId), {
            slug: unseen.slug,
            title: unseen.title,
            placement: "explorer",
          });
          activity.markShown(unseen, unseen.changedAt);
        }}
      />
    );
  };
}

function DesignPreview({
  agentId,
  theme,
  host,
  change,
  onOpen,
}: PluginChatFooterItemProps & { change: DesignChange; onOpen: () => void }) {
  const { colors } = theme;
  const { t } = useTranslation(messages);
  const [width, setWidth] = useState(0);
  const working = useAgent(agentId, (agent) => agent.status === "running");
  // While the agent is still drawing, the first picture is enough; the finished one follows.
  const [version, setVersion] = useState(change.changedAt);
  if (!working && version !== change.changedAt) setVersion(change.changedAt);

  const { slug, storageKey, workspaceId } = change;
  const cover = useDesignCover({
    identityKey: `${host.id}/${workspaceId}/${slug}`,
    coverToken: String(version),
    sources: [{ serverId: host.id, request: storageKey ? { slug, storageKey } : { slug, workspaceId } }],
    staticOnly: false,
    enabled: true,
  });

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={t("openPreview", { title: change.title })}
      testID="design-canvas-preview"
      onPress={onOpen}
      onLayout={(event) => setWidth(Math.round(event.nativeEvent.layout.width))}
      style={({ pressed }) => ({
        marginTop: 14,
        marginHorizontal: 8,
        borderRadius: 14,
        borderWidth: 1,
        borderColor: colors.border,
        backgroundColor: colors.surface1,
        overflow: "hidden",
        opacity: pressed ? 0.8 : 1,
      })}
    >
      {width > 0 ? (
        <Thumbnail
          cover={cover}
          width={width - 2}
          height={PREVIEW_HEIGHT}
          background={colors.surface2}
          foreground={colors.foreground}
          muted={colors.foregroundMuted}
          border={colors.border}
        />
      ) : (
        <View style={{ height: PREVIEW_HEIGHT }} />
      )}
      <View style={{ flexDirection: "row", alignItems: "center", gap: 10, paddingHorizontal: 14, minHeight: 46 }}>
        <Text numberOfLines={1} style={{ flex: 1, color: colors.foreground, fontSize: 15, fontWeight: "600" }}>
          {change.title}
        </Text>
        <Icon name="Maximize2" size={15} color={colors.foregroundMuted} />
      </View>
    </Pressable>
  );
}
