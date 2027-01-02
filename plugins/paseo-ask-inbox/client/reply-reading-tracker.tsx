import { useComposers, type PluginChatFooterItemProps } from "@getpaseo/plugin/client";
import { useLayoutEffect, useRef, useSyncExternalStore } from "react";
import { AppState, View } from "react-native";
import { useOptionalActionScope } from "./inbox-actions";
import { markChatOnScreen, useReplyFoldEnabled } from "./reply-fold-store";
import { usesTouchLayout } from "./web";

function subscribeAppState(onChange: () => void): () => void {
  const subscription = AppState.addEventListener("change", onChange);
  return () => subscription.remove();
}

/** A brief "inactive", such as Control Center over the app, does not count as leaving. */
function isAppInForeground(): boolean {
  return AppState.currentState !== "background";
}

/**
 * Tells the fold store while this chat is in front of the user. Paseo has no such signal for
 * plugins and keeps chats mounted when they are hidden, so this joins three that it does have:
 * - the app is in the foreground;
 * - the plugin screen or panel around an embedded chat is the one in use (the action scope);
 * - the focused chat is this one, or the chat takes up space. React Native measures everything
 *   under a hidden panel as 0 wide, and the focus moves only after the panel is hidden or shown.
 *
 * In a browser a hidden chat is suspended, which runs the cleanup below.
 */
function TouchChatReadingTracker({ agentId, host }: PluginChatFooterItemProps) {
  const markerRef = useRef<View>(null);
  const inForeground = useSyncExternalStore(subscribeAppState, isAppInForeground, isAppInForeground);
  const surfaceInUse = useOptionalActionScope("chat-reading") !== null;
  const focused = useComposers({ focused: true })[0];
  const own = useComposers({ agentId })[0];
  const isFocusedChat = focused !== undefined && focused === own;
  const anyChatFocused = focused !== undefined;

  useLayoutEffect(() => {
    if (!inForeground || !surfaceInUse) return;
    if (isFocusedChat) return markChatOnScreen(host.id, agentId);
    let cancelled = false;
    let leave: (() => void) | undefined;
    markerRef.current?.measure((_x, _y, width) => {
      if (!cancelled && width > 0) leave = markChatOnScreen(host.id, agentId);
    });
    return () => {
      cancelled = true;
      leave?.();
    };
  }, [agentId, anyChatFocused, host.id, inForeground, isFocusedChat, surfaceInUse]);

  return (
    <View
      ref={markerRef}
      collapsable={false}
      pointerEvents="none"
      style={{ width: "100%", height: 0 }}
    />
  );
}

export function ChatReadingTracker(props: PluginChatFooterItemProps) {
  const enabled = useReplyFoldEnabled(props.host.id);
  return enabled && usesTouchLayout(props.layout) ? <TouchChatReadingTracker {...props} /> : null;
}
