import { useAgent, type PluginChatFooterItemProps } from "@getpaseo/plugin/client";
import { useEffect, useRef } from "react";
import { Platform, View } from "react-native";
import { useScrollToLatestReplyTopEnabled } from "./entry-scroll-store";
import {
  attachEntryScrollAnchorFromDescendant,
  type EntryScrollAttachmentHandle,
} from "./web";

function WebChatFooterEntryScrollAnchor({ agentId, host }: PluginChatFooterItemProps) {
  const markerRef = useRef<View>(null);
  const handleRef = useRef<EntryScrollAttachmentHandle | null>(null);
  const enabled = useScrollToLatestReplyTopEnabled(host.id);
  const status = useAgent(agentId, (entry) => entry.status);
  const isRunning = status === "running" || status === "initializing";
  const latestStateRef = useRef({ enabled, isRunning });
  latestStateRef.current = { enabled, isRunning };

  useEffect(() => {
    const handle = attachEntryScrollAnchorFromDescendant({
      node: markerRef.current,
      hostId: host.id,
      agentId,
      enabled: latestStateRef.current.enabled,
      isRunning: latestStateRef.current.isRunning,
    });
    handleRef.current = handle;
    return () => {
      handle.detach();
      if (handleRef.current === handle) {
        handleRef.current = null;
      }
    };
  }, [agentId, host.id]);

  useEffect(() => {
    handleRef.current?.update({ enabled, isRunning });
  }, [enabled, isRunning]);

  return (
    <View
      ref={markerRef}
      collapsable={false}
      pointerEvents="none"
      style={{ height: 0, width: 0 }}
    />
  );
}

/** Desktop/web entry scroll anchor mounted inside every interactive agent chat. */
export function ChatFooterEntryScrollAnchor(props: PluginChatFooterItemProps) {
  if (Platform.OS !== "web") return null;
  return <WebChatFooterEntryScrollAnchor {...props} />;
}
