import type { PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { Markdown } from "@getpaseo/plugin/client/ui";
import { useMemo } from "react";
import { View } from "react-native";
import { parseChatBlocks, type ChatAnnotationTimelineData } from "../shared/chat-annotations";
import { isNoReplyText } from "../shared/report-blocks";
import { useInlineChatAnnotationsEnabled } from "./chat-annotation-store";
import { ChatAnnotatableMessage } from "./chat-message-annotator";
import { blockSpacing, FoldableReply, useFoldableSections } from "./foldable-reply";
import { SettledCardInPlace } from "./inline-ask-card";
import { replyFoldKey } from "./reply-fold-store";
import { useCardsUnderMessage } from "./settled-card-store";
import { usesTouchLayout } from "./web";

/** An agent's reply, followed by the settled question cards it asked. */
export function ChatMessageWithCards(props: PluginTimelineItemProps<ChatAnnotationTimelineData>) {
  const { agentId, host, item, layout, theme, timestamp } = props;
  const annotated = useInlineChatAnnotationsEnabled(host.id);
  const cards = useCardsUnderMessage(host.id, agentId, {
    messageId: item.data.messageId,
    contentHash: item.data.contentHash,
    timestampMs: timestamp.getTime(),
  });
  const hideNoReplyBody = isNoReplyText(item.data.text);
  return (
    <>
      {hideNoReplyBody ? null : annotated ? (
        <ChatAnnotatableMessage {...props} />
      ) : (
        <PlainMessage {...props} />
      )}
      {cards.map((card) => (
        <SettledCardInPlace
          key={card.cardId}
          hostId={host.id}
          agentId={agentId}
          card={card}
          theme={theme}
          compact={layout.compact}
        />
      ))}
    </>
  );
}

/** The reply without annotations: as Paseo shows it, except that a long one can fold. */
function PlainMessage({
  agentId,
  host,
  item,
  layout,
  theme,
}: PluginTimelineItemProps<ChatAnnotationTimelineData>) {
  const { text, contentHash } = item.data;
  const blocks = useMemo(() => parseChatBlocks(text), [text]);
  const sections = useFoldableSections(host.id, usesTouchLayout(layout), blocks);
  return (
    <View testID="ask-inbox-chat-message-body" style={{ paddingVertical: 10 }}>
      {sections ? (
        <FoldableReply
          foldKey={replyFoldKey(host.id, agentId, contentHash)}
          sections={sections}
          renderBlock={(block, previous) => (
            <View key={block.id} style={{ marginTop: blockSpacing(block, previous) }}>
              <Markdown>{block.markdown}</Markdown>
            </View>
          )}
          theme={theme}
          compact={layout.compact}
        />
      ) : (
        <Markdown>{text}</Markdown>
      )}
    </View>
  );
}
