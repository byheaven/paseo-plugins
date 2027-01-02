import type { PluginClientContext } from "@getpaseo/plugin/client";
import {
  makeMessageContentHash,
  parseChatBlocks,
  transformAssistantMessageForAnnotations,
} from "../shared/chat-annotations";
import { MIN_REPLY_CHARS, planReplySections } from "../shared/reply-sections";
import {
  isReplyFoldEnabled,
  noteReplyFinished,
  noteReplyStreaming,
  subscribeReplyFoldEnabled,
} from "./reply-fold-store";
import { isTouchClient } from "./web";

/**
 * Follows replies as they stream, and hands long ones to this plugin's renderer while annotations,
 * which otherwise replace every reply, are off.
 */
export function registerReplyFolding(client: Pick<PluginClientContext, "addTimelineTransformer">) {
  let serverId = "";
  let annotationsEnabled = true;
  let removeFoldOnly: (() => void) | null = null;
  const touch = isTouchClient() && typeof client.addTimelineTransformer === "function";

  const removeReading = touch
    ? client.addTimelineTransformer({
        id: "ask-inbox-reply-reading",
        query: { itemType: "assistant_message" },
        transform({ item, phase }) {
          if (!isReplyFoldEnabled(serverId)) return undefined;
          if (phase === "streaming") noteReplyStreaming(item);
          else if (item.text.length > MIN_REPLY_CHARS) {
            noteReplyFinished(item, makeMessageContentHash(item.text));
          }
          return undefined;
        },
      })
    : () => {};

  const refresh = () => {
    const wanted = touch && !annotationsEnabled && isReplyFoldEnabled(serverId);
    if (wanted && !removeFoldOnly) {
      removeFoldOnly = client.addTimelineTransformer({
        id: "ask-inbox-reply-folding",
        query: { itemType: "assistant_message" },
        transform: (input) =>
          input.phase === "complete" && planReplySections(parseChatBlocks(input.item.text))
            ? transformAssistantMessageForAnnotations(input)
            : undefined,
      });
    } else if (!wanted && removeFoldOnly) {
      removeFoldOnly();
      removeFoldOnly = null;
    }
  };

  const unsubscribe = subscribeReplyFoldEnabled(refresh);
  return {
    setHost(id: string) {
      serverId = id;
      refresh();
    },
    setAnnotationsEnabled(enabled: boolean) {
      annotationsEnabled = enabled;
      refresh();
    },
    dispose() {
      unsubscribe();
      removeReading();
      removeFoldOnly?.();
      removeFoldOnly = null;
    },
  };
}
