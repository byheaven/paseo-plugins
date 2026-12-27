import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon, Markdown, Modal } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { AskCardData, AskCardOrigin } from "../shared/ask-card";
import { stripMarkdownForExcerpt } from "../shared/quote-anchor";
import { askCardOriginRpc } from "../shared/rpc";
import { formatContextualTimestamp } from "../shared/time-buckets";
import { typeScale } from "./theme";

const COLLAPSED_LINES = 3;
/** Always reserved, so whether the text fits never changes the width it is measured in. */
const CHEVRON_WIDTH = 24;

export interface CardRecall {
  readonly context: { readonly text: string; readonly askedAt: string } | null;
  readonly original: AskCardOrigin["original"];
}

const NOTHING_TO_RECALL: CardRecall = { context: null, original: null };

/** What a card at the end of the chat has to bring back, once the reply it was asked in is no longer right above it. */
export function useCardRecall(
  hostId: string,
  agentId: string,
  card: AskCardData,
  { enabled, agentRunning }: { readonly enabled: boolean; readonly agentRunning: boolean },
): CardRecall {
  const readOrigin = useRpc(askCardOriginRpc);
  const { cardId, createdAt, originTurnId } = card;
  const { data, isError, refetch } = useQuery({
    queryKey: ["paseo-ask-inbox", "card-origin", hostId, agentId, cardId],
    queryFn: () => readOrigin({ agentId, cardId, createdAt, originTurnId }),
    enabled,
    retry: 1,
    staleTime: Number.POSITIVE_INFINITY,
  });
  // A reply that was pushed away stays away, so a long conversation is read back only once.
  const settled = data?.buried === true && data.original !== null;
  useEffect(() => {
    if (enabled && !settled) void refetch();
  }, [agentRunning, enabled, refetch, settled]);

  if (!enabled || (data ? !data.buried : !isError)) return NOTHING_TO_RECALL;
  const original = data?.original ?? null;
  const text = card.context?.trim();
  return { context: text ? { text, askedAt: original?.at ?? createdAt } : null, original };
}

/** React Native for web does not report wrapped lines, so this errs on the side of too many. */
function estimateLines(text: string, fontSize: number, width: number): number {
  const ems = Array.from(text).reduce((sum, char) => sum + (char.charCodeAt(0) < 0x2e80 ? 0.6 : 1), 0);
  return (ems * fontSize * 1.05) / width;
}

interface RecallProps {
  readonly theme: PluginTheme;
  readonly compact: boolean;
}

export function RecalledContext({
  context,
  theme,
  compact,
}: RecallProps & { readonly context: NonNullable<CardRecall["context"]> }) {
  const [expanded, setExpanded] = useState(false);
  const [width, setWidth] = useState(0);
  const { colors } = theme;
  const type = typeScale(theme, compact);
  // A background says "tonight" or "yesterday", which only reads right next to when it was written.
  const asked = formatContextualTimestamp(Date.parse(context.askedAt), Date.now());
  const excerpt = `${asked} · ${stripMarkdownForExcerpt(context.text)}`;
  const hasLink = /\]\(|https?:\/\//.test(context.text);
  const canExpand =
    hasLink || width === 0 || estimateLines(excerpt, type.sm, width) > COLLAPSED_LINES;
  const toggle = () => setExpanded((open) => !open);
  return (
    <View testID="ask-card-context" style={{ flexDirection: "row", alignItems: "flex-start", gap: 8 }}>
      <View
        style={{
          width: 2,
          alignSelf: "stretch",
          borderRadius: 1,
          backgroundColor: colors.foregroundMuted,
          opacity: 0.4,
        }}
      />
      <View
        style={{ flex: 1, paddingVertical: 2 }}
        onLayout={({ nativeEvent }) => setWidth(nativeEvent.layout.width)}
      >
        {expanded ? (
          <>
            <Text style={{ color: colors.foregroundMuted, fontSize: type.caption }}>{asked}</Text>
            <Markdown>{context.text}</Markdown>
          </>
        ) : (
          <Text
            numberOfLines={canExpand ? COLLAPSED_LINES : undefined}
            onPress={canExpand ? toggle : undefined}
            style={{
              color: colors.foregroundMuted,
              fontSize: type.sm,
              lineHeight: type.lineHeight(type.sm, 1.45),
            }}
          >
            {excerpt}
          </Text>
        )}
      </View>
      <View style={{ width: CHEVRON_WIDTH }}>
        {canExpand ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={expanded ? "收起背景" : "展开背景"}
            accessibilityState={{ expanded }}
            hitSlop={12}
            onPress={toggle}
            style={({ pressed }) => ({
              height: 24,
              alignItems: "center",
              justifyContent: "center",
              opacity: pressed ? 0.6 : 1,
            })}
          >
            <Icon
              name={expanded ? "ChevronUp" : "ChevronDown"}
              size={15}
              color={colors.foregroundMuted}
            />
          </Pressable>
        ) : null}
      </View>
    </View>
  );
}

/** Paseo cannot scroll a chat to one of its messages for a plugin, so the message comes to the card. */
export function OriginalMessageButton({
  original,
  theme,
  compact,
}: RecallProps & { readonly original: NonNullable<AskCardOrigin["original"]> }) {
  const [open, setOpen] = useState(false);
  const { colors } = theme;
  const type = typeScale(theme, compact);
  return (
    <>
      <Pressable
        testID="ask-card-original"
        accessibilityRole="button"
        accessibilityLabel="查看原消息"
        onPress={() => setOpen(true)}
        style={({ pressed }) => ({
          minHeight: compact ? 30 : 26,
          paddingHorizontal: 8,
          paddingVertical: 4,
          borderRadius: 6,
          backgroundColor: pressed ? colors.surface2 : "transparent",
          flexDirection: "row",
          alignItems: "center",
          gap: 4,
        })}
      >
        <Icon name="MessageSquareText" size={13} color={colors.foregroundMuted} />
        <Text style={{ color: colors.foregroundMuted, fontSize: type.caption }}>原消息</Text>
      </Pressable>
      {open ? (
        <Modal
          open
          title={`原消息 · ${formatContextualTimestamp(Date.parse(original.at), Date.now())}`}
          onOpenChange={setOpen}
        >
          <Modal.Content contentContainerStyle={{ paddingHorizontal: 20, paddingVertical: 16 }}>
            <Markdown>{original.text}</Markdown>
          </Modal.Content>
        </Modal>
      ) : null}
    </>
  );
}
