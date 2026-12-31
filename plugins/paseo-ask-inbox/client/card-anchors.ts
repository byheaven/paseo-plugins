import type { PluginClientContext } from "@getpaseo/plugin/client";
import {
  ASK_CARD_ANSWER_TIMELINE_KIND,
  ASK_CARD_CALL_TIMELINE_KIND,
  CARD_ANSWER_MESSAGE_ID_PREFIX,
} from "../shared/ask-card";
import { transformAssistantMessageForAnnotations } from "../shared/chat-annotations";
import { extractCardAnswerId } from "../shared/human-reply";
import { listAnchors, subscribeSettledCards } from "./settled-card-store";

/**
 * Hands the message that carried a card's answer to `AskCardAnswer`, which leaves it out where the card
 * shows the answer. The row itself has to stay: the host starts a turn, and folds its steps, at that row.
 */
export function registerCardAnswers(client: Pick<PluginClientContext, "addTimelineTransformer">) {
  if (typeof client.addTimelineTransformer !== "function") return () => {};
  return client.addTimelineTransformer({
    id: "ask-inbox-card-answers",
    query: { itemType: "user_message" },
    transform({ item }) {
      const cardId = extractCardAnswerId(item)?.slice(CARD_ANSWER_MESSAGE_ID_PREFIX.length);
      if (!cardId) return undefined;
      const data = { cardId, text: item.text };
      return { items: [{ type: "plugin", kind: ASK_CARD_ANSWER_TIMELINE_KIND, version: 1, data }] };
    },
  });
}

/**
 * Lets settled cards show inside the conversation. The host caches what a transformer returned for a
 * message until the set of transformers changes, so every change here registers under a new id.
 */
export function registerCardAnchors(client: Pick<PluginClientContext, "addTimelineTransformer">) {
  let serverId: string | null = null;
  let annotationsEnabled = true;
  let generation = 0;
  let signature = "";
  let remove = () => {};

  const refresh = () => {
    if (!serverId || typeof client.addTimelineTransformer !== "function") return;
    const replies = new Set<string>();
    const calls = new Map<string, Set<string>>();
    for (const { card, anchor } of listAnchors(serverId)) {
      if ("callId" in anchor) {
        calls.set(anchor.callId, (calls.get(anchor.callId) ?? new Set()).add(card.cardId));
        // Annotations already replace every reply, with the same renderer.
      } else if (!annotationsEnabled) {
        replies.add(anchor.contentHash);
      }
    }
    const next = JSON.stringify([
      [...replies].sort(),
      [...calls].map(([callId, cardIds]) => [callId, ...[...cardIds].sort()].join(" ")).sort(),
    ]);
    if (next === signature) return;
    signature = next;
    generation += 1;
    const removeOld = remove;
    const removals: (() => void)[] = [];
    if (replies.size) {
      removals.push(
        client.addTimelineTransformer({
          id: `ask-inbox-card-replies-${generation}`,
          query: { itemType: "assistant_message" },
          transform(input) {
            const result = transformAssistantMessageForAnnotations(input, {
              keepNoReplyIf: (hash) => replies.has(hash),
            });
            const data = result?.items[0]?.data;
            return data && replies.has(data.contentHash) ? result : undefined;
          },
        }),
      );
    }
    if (calls.size) {
      removals.push(
        client.addTimelineTransformer({
          id: `ask-inbox-card-calls-${generation}`,
          query: { itemType: "tool_call" },
          transform({ item }) {
            const cardIds = calls.get(item.callId);
            if (!cardIds) return undefined;
            // Conversations can share a call id, so the call must also name the card.
            const text = JSON.stringify(item);
            const cardId = [...cardIds].find((id) => text.includes(id));
            if (!cardId) return undefined;
            const data = { callId: item.callId, cardId };
            return { items: [{ type: "plugin", kind: ASK_CARD_CALL_TIMELINE_KIND, version: 1, data }] };
          },
        }),
      );
    }
    remove = () => {
      for (const removal of removals) removal();
    };
    removeOld();
  };

  const unsubscribe = subscribeSettledCards(refresh);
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
      remove();
      remove = () => {};
    },
  };
}
