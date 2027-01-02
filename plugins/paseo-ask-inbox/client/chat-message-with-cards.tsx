import type { PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { Markdown } from "@getpaseo/plugin/client/ui";
import { View } from "react-native";
import type { ChatAnnotationTimelineData } from "../shared/chat-annotations";
import { isNoReplyText } from "../shared/report-blocks";
import { useInlineChatAnnotationsEnabled } from "./chat-annotation-store";
import { ChatAnnotatableMessage } from "./chat-message-annotator";
import { SettledCardInPlace } from "./inline-ask-card";
import { useCardsUnderMessage } from "./settled-card-store";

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
        <View testID="ask-inbox-chat-message-body" style={{ paddingVertical: 10 }}>
          <Markdown>{item.data.text}</Markdown>
        </View>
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
