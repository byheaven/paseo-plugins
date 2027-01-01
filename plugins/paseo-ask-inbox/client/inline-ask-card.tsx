import type { PluginTheme } from "@getpaseo/plugin";
import type {
  PluginChatFooterItemProps,
  PluginTimelineItemProps,
} from "@getpaseo/plugin/client";
import { useAgent, useComposers } from "@getpaseo/plugin/client";
import { Icon, useToast } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  DISMISSED_CARD_METADATA_KEY,
  PENDING_CARD_METADATA_KEY,
  PENDING_CARDS_METADATA_KEY,
  PENDING_CARDS_SYNC_METADATA_KEY,
  cardOpenedAt,
  formatCardAnchorLabel,
  isPendingCardVisible,
  isSettledBy,
  parsePendingCardsMetadata,
  selectFooterActiveCard,
  type AskCardAnswerData,
  type AskCardCallData,
  type AskCardData,
} from "../shared/ask-card";
import { buildStructuredCardFingerprint } from "../shared/drafts";
import { answerFor, hasAnswer, isSkipped } from "../shared/question-deck";
import { formatAnswerText } from "../shared/question-parser";
import {
  formatQuestionHeading,
  stripOptionLetterPrefix,
  stripQuestionNumberPrefix,
} from "../shared/question-prefix";
import { HISTORY_METADATA_KEY, type InboxAnswerDraft } from "../shared/types";
import type { DecisionFeedbackValue } from "../shared/decision-feedback";
import { OriginalMessageButton, RecalledContext, useCardRecall } from "./card-recall";
import { DecisionFeedbackButton } from "./decision-feedback-button";
import { useHostPerQuestionFeedbackSupported } from "./decision-feedback-store";
import { useEmbeddedChatSlot, type EmbeddedChatSlot } from "./embedded-chat-slot";
import { dismissInlineAskCard, submitInlineAskCardAnswer } from "./inbox-data";
import { NativeDeviceDraftBridge } from "./native-draft-bridge";
import { QuestionAnswerInput } from "./question-answer-input";
import { QuestionStrip } from "./question-strip";
import { isHostSpinOffTopicExplicitlyUnsupported } from "./rpc-bridge";
import { SettledAskCard, type SettledCardStatus } from "./settled-ask-card";
import { useSettledCards } from "./settled-card-store";
import { SpinOffToggleRow } from "./spin-off-toggle";
import { useQuestionDeck } from "./use-question-deck";
import { accentTextColor, typeScale } from "./theme";
import { doublePressStyle } from "./web";

let chatFooterActiveCount = 0;

export function registerChatFooterAskCardActive(): () => void {
  chatFooterActiveCount += 1;
  return () => {
    chatFooterActiveCount = Math.max(0, chatFooterActiveCount - 1);
  };
}

function usePendingCards(agentId: string) {
  const snapshot = useAgent(agentId, (entry) => ({
    status: entry.status,
    pendingCardsRaw: entry.metadata?.[PENDING_CARDS_METADATA_KEY] ?? null,
    pendingCardRaw: entry.metadata?.[PENDING_CARD_METADATA_KEY] ?? null,
    pendingCardsSyncRaw: entry.metadata?.[PENDING_CARDS_SYNC_METADATA_KEY] ?? null,
    dismissedCardRaw: entry.metadata?.[DISMISSED_CARD_METADATA_KEY] ?? null,
    historyRaw: entry.metadata?.[HISTORY_METADATA_KEY] ?? null,
  }));
  const pendingCards = useMemo(
    () =>
      snapshot
        ? parsePendingCardsMetadata({
            [PENDING_CARDS_METADATA_KEY]: snapshot.pendingCardsRaw,
            [PENDING_CARD_METADATA_KEY]: snapshot.pendingCardRaw,
            [PENDING_CARDS_SYNC_METADATA_KEY]: snapshot.pendingCardsSyncRaw,
            [DISMISSED_CARD_METADATA_KEY]: snapshot.dismissedCardRaw,
            [HISTORY_METADATA_KEY]: snapshot.historyRaw,
          })
        : [],
    [snapshot],
  );
  return { snapshot, pendingCards };
}

function cardInstanceKey(
  card: Pick<AskCardData, "cardId" | "createdAt" | "reopenedAt" | "deliveryFailedAt" | "deliveryRevision">,
): string {
  return `${card.cardId}:${card.reopenedAt ?? card.createdAt}:${card.deliveryRevision ?? 0}:${card.deliveryFailedAt ?? ""}`;
}

/**
 * Runs inside the embedded conversation's own host bundle so cross-host composer submissions
 * (where AskInboxScreen lives on another host) still record local reply intent on every platform.
 */
function EmbeddedComposerSubmitObserver({
  agentId,
  slot,
}: {
  readonly agentId: string;
  readonly slot: EmbeddedChatSlot;
}) {
  const composers = useComposers({ agentId });
  const prompt = composers[0]?.prompt ?? "";
  const prevRef = useRef<{ agentId: string; prompt: string }>({ agentId, prompt: "" });

  useEffect(() => {
    const prev = prevRef.current;
    if (prev.agentId !== agentId) {
      prevRef.current = { agentId, prompt };
      return;
    }
    if (prev.prompt.trim().length > 0 && prompt.trim().length === 0) {
      if (!slot.consumeSuppressedComposerClear?.()) {
        slot.onComposerSubmit?.(prev.prompt.trim());
      }
    }
    prevRef.current = { agentId, prompt };
  }, [agentId, prompt, slot]);

  return null;
}

export function ChatFooterAskCard({
  agentId,
  theme,
  host,
  layout,
}: PluginChatFooterItemProps) {
  const slot = useEmbeddedChatSlot();
  const preferredCardId = slot?.preferredCardId ?? null;
  const embeddedOnSelectCard = slot?.onSelectCard;
  const isControlledByInbox = typeof embeddedOnSelectCard === "function";
  const { snapshot, pendingCards } = usePendingCards(agentId);
  const { cards: settledCards } = useSettledCards(host.id, agentId);
  const shownHereRef = useRef<Set<string>>(new Set());

  const visibleCards = useMemo(
    () =>
      snapshot
        ? pendingCards.filter(
            (card) =>
              isPendingCardVisible(card, snapshot.status) &&
              !isSettledBy(card, settledCards.get(card.cardId)),
          )
        : [],
    [pendingCards, settledCards, snapshot],
  );

  const [submitting, setSubmitting] = useState<AskCardData | null>(null);
  const [localSelectedCardId, setLocalSelectedCardId] = useState<string | null>(preferredCardId);
  const [locallySettledKeys, setLocallySettledKeys] = useState<readonly string[]>([]);
  const visibleInstanceKeysRef = useRef<Set<string>>(new Set());
  visibleInstanceKeysRef.current = new Set(visibleCards.map(cardInstanceKey));

  useEffect(() => {
    setLocallySettledKeys((prev) => {
      if (prev.length === 0) return prev;
      const liveKeys = new Set(visibleCards.map(cardInstanceKey));
      const next = prev.filter((key) => liveKeys.has(key));
      return next.length === prev.length ? prev : next;
    });
  }, [visibleCards]);

  const activeVisibleCards = useMemo(() => {
    if (locallySettledKeys.length === 0) return visibleCards;
    const settled = new Set(locallySettledKeys);
    return visibleCards.filter((card) => !settled.has(cardInstanceKey(card)));
  }, [locallySettledKeys, visibleCards]);

  const chosen = useMemo(
    () =>
      isControlledByInbox && preferredCardId
        ? activeVisibleCards.find((card) => card.cardId === preferredCardId)
        : selectFooterActiveCard(activeVisibleCards, localSelectedCardId, preferredCardId),
    [activeVisibleCards, isControlledByInbox, localSelectedCardId, preferredCardId],
  );

  // The agent metadata stream can lag the refreshed inbox. Never substitute a sibling card.
  const isSettled = (card: AskCardData) => isSettledBy(card, settledCards.get(card.cardId));
  // Once the conversation shows a sent card, the next one takes over without awaiting the reply.
  const waiting =
    submitting &&
    !isSettled(submitting) &&
    (!isControlledByInbox || preferredCardId === submitting.cardId);
  const activeCard = waiting ? submitting : slot?.noticeCard === undefined ? chosen : slot.noticeCard;
  for (const { cardId } of visibleCards) shownHereRef.current.add(cardId);
  // Until the host found their place in the conversation, cards settled here stay where they were.
  const unplaced = isControlledByInbox
    ? []
    : [...settledCards.values()].filter(
        (card) => !card.anchor && shownHereRef.current.has(card.cardId),
      );
  const unplacedCards = unplaced.map((card) => (
    <SettledCardInPlace
      key={card.cardId}
      hostId={host.id}
      agentId={agentId}
      card={card}
      theme={theme}
      compact={layout.compact}
    />
  ));
  const isActiveCardShown = Boolean(
    activeCard &&
      !isSettled(activeCard) &&
      !locallySettledKeys.includes(cardInstanceKey(activeCard)),
  );

  const composerObserver = slot?.onComposerSubmit ? (
    <EmbeddedComposerSubmitObserver agentId={agentId} slot={slot} />
  ) : null;

  if (!isActiveCardShown || !activeCard) {
    if (!composerObserver && unplaced.length === 0) return null;
    return (
      <>
        {composerObserver}
        {unplacedCards}
      </>
    );
  }

  const isAgentRunning = snapshot?.status === "running" || snapshot?.status === "initializing";
  const activeInstanceKey = cardInstanceKey(activeCard);
  const handleSelectCard = (cardId: string) => {
    if (isControlledByInbox) {
      embeddedOnSelectCard(cardId);
      return;
    }
    setLocalSelectedCardId(cardId);
  };
  const handleLocalSettled = (settledCard: AskCardData) => {
    const key = cardInstanceKey(settledCard);
    // If authoritative metadata already removed this exact card instance before the RPC
    // resolved, do not record a stale local hide entry that could mask a future reopen.
    if (visibleInstanceKeysRef.current.has(key)) {
      setLocallySettledKeys((prev) => (prev.includes(key) ? prev : [...prev, key]));
    }
    if (!isControlledByInbox) {
      setLocalSelectedCardId((prev) => (prev === settledCard.cardId ? null : prev));
    }
  };

  return (
    <>
      {composerObserver}
      {unplacedCards}
      <InlineQuestion
        key={activeInstanceKey}
        agentId={agentId}
        hostId={host.id}
        data={activeCard}
        theme={theme}
        compact={layout.compact}
        hideSettled
        agentRunning={isAgentRunning}
        switcherCards={activeVisibleCards.length > 1 ? activeVisibleCards : undefined}
        onSelectCard={handleSelectCard}
        onSubmitting={setSubmitting}
        onCardLocallySettled={() => handleLocalSettled(activeCard)}
      />
    </>
  );
}

function useIsOpen(agentId: string, card: AskCardData): boolean {
  const { pendingCards } = usePendingCards(agentId);
  const open = pendingCards.find(({ cardId }) => cardId === card.cardId);
  return !!open && !isSettledBy(open, card);
}

interface SettledCardInPlaceProps {
  readonly hostId?: string;
  readonly agentId: string;
  readonly card: AskCardData;
  readonly theme: PluginTheme;
  readonly compact: boolean;
}

export function SettledCardInPlace({ hostId, agentId, card, theme, compact }: SettledCardInPlaceProps) {
  const open = useIsOpen(agentId, card);
  if (open || card.status === "pending") return null;
  return (
    <SettledAskCard
      hostId={hostId}
      agentId={agentId}
      data={card}
      status={card.status}
      theme={theme}
      compact={compact}
    />
  );
}

/** The card of a question that its turn ended on, in place of the question's tool call. */
export function AskCardCall({
  agentId,
  host,
  item,
  theme,
  layout,
}: PluginTimelineItemProps<AskCardCallData>) {
  const { cards } = useSettledCards(host.id, agentId);
  const card = cards.get(item.data.cardId);
  // A forked conversation has the same tool call, but not the card.
  if (!card?.anchor || !("callId" in card.anchor) || card.anchor.callId !== item.data.callId) {
    return null;
  }
  return (
    <SettledCardInPlace
      hostId={host.id}
      agentId={agentId}
      card={card}
      theme={theme}
      compact={layout.compact}
    />
  );
}

/** The message that carried a card's answer. The card already shows it, so the text only stands in for a missing card. */
export function AskCardAnswer({
  agentId,
  host,
  item,
  theme,
  layout,
}: PluginTimelineItemProps<AskCardAnswerData>) {
  const { cardId, text } = item.data;
  const { pendingCards } = usePendingCards(agentId);
  const { cards, ready } = useSettledCards(host.id, agentId);
  const card = cards.get(cardId);
  // The message can arrive before the host says that its card is settled.
  const isSending = pendingCards.some((pending) => pending.cardId === cardId);
  const isShown = card?.status === "answered" && card.anchor !== null;
  if (isSending || isShown || (!card && !ready)) return null;
  const type = typeScale(theme, layout.compact);
  return (
    <View
      testID="ask-card-answer-text"
      style={{
        alignSelf: "flex-end",
        maxWidth: "85%",
        paddingHorizontal: 14,
        paddingVertical: 10,
        borderRadius: 14,
        backgroundColor: theme.colors.surface2,
      }}
    >
      <Text
        selectable
        style={{
          color: theme.colors.foreground,
          fontSize: type.base,
          lineHeight: type.lineHeight(type.base, 1.45),
        }}
      >
        {text}
      </Text>
    </View>
  );
}

/** A row that an earlier version wrote for a question card. */
export function InlineAskCard({
  agentId,
  host,
  item,
  theme,
  layout,
}: PluginTimelineItemProps<AskCardData>) {
  const { data } = item;
  const { cards, ready, isRemoved } = useSettledCards(host.id, agentId);
  const known = cards.get(data.cardId);
  if (data.reason === "relocated") return null;
  if (data.status !== "pending") {
    // Such rows can stand at the end of the chat, so they only serve cards that have no place at all.
    if (!ready || (known && known.anchor !== null) || isRemoved(data.cardId)) return null;
    return (
      <SettledCardInPlace
        hostId={host.id}
        agentId={agentId}
        card={known ?? data}
        theme={theme}
        compact={layout.compact}
      />
    );
  }
  // The chat footer owns pending cards wherever the app has one.
  if (chatFooterActiveCount > 0 || known) return null;
  return (
    <InlineQuestion
      key={`${data.cardId}:${cardOpenedAt(data)}`}
      agentId={agentId}
      hostId={host.id}
      data={data}
      theme={theme}
      compact={layout.compact}
      hideSettled={false}
    />
  );
}

interface InlineQuestionProps {
  agentId: string;
  hostId: string;
  data: AskCardData;
  theme: PluginTheme;
  compact: boolean;
  hideSettled: boolean;
  agentRunning?: boolean;
  switcherCards?: readonly AskCardData[];
  onSelectCard?: (cardId: string) => void;
  onCardLocallySettled?: () => void;
  onSubmitting?: (card: AskCardData | null) => void;
}

function InlineQuestion({
  agentId,
  hostId,
  data,
  theme,
  compact,
  hideSettled,
  agentRunning = false,
  switcherCards,
  onSelectCard,
  onCardLocallySettled,
  onSubmitting,
}: InlineQuestionProps) {
  const colors = theme.colors;
  const accentText = accentTextColor(theme);
  const type = typeScale(theme, compact);
  const toast = useToast();
  const slot = useEmbeddedChatSlot();

  const [submitted, setSubmitted] = useState<InboxAnswerDraft | null>(null);
  const sending = submitted !== null;
  const [dismissing, setDismissing] = useState(false);
  const [localSettled, setLocalSettled] = useState<{
    status: SettledCardStatus;
    settledAt: string;
    answeredText?: string;
    spinOffDispatch?: AskCardData["spinOffDispatch"];
  } | null>(null);
  const [errorText, setErrorText] = useState<string | null>(data.deliveryError ?? null);
  const sendingRef = useRef(false);

  useEffect(() => {
    if (data.deliveryError) {
      setErrorText(data.deliveryError);
    }
  }, [data.deliveryError, data.deliveryFailedAt, data.deliveryRevision]);

  const recall = useCardRecall(hostId, agentId, data, { enabled: hideSettled, agentRunning });
  const feedbackSupported = useHostPerQuestionFeedbackSupported(hostId);
  const showSpinOffToggle = Boolean(
    data.spinOffTopic && !isHostSpinOffTopicExplicitlyUnsupported(hostId),
  );
  const isDeck = data.questions.length > 1;
  const cardFingerprint = buildStructuredCardFingerprint(hostId, agentId, data.cardId);
  const deck = useQuestionDeck(
    {
      fingerprint: cardFingerprint,
      serverId: hostId,
      agentId,
      openedAt: cardOpenedAt(data),
    },
    data.questions,
    sending || dismissing,
    submitDraft,
    () => setErrorText(null),
  );
  const { index: safeIndex, answeredCount, skippedCount } = deck;
  const draft = submitted ?? deck.draft;
  const currentQuestion = data.questions[safeIndex]!;
  const fillRecLabel = answeredCount + skippedCount === 0 ? "全选推荐" : "其余按推荐";

  const previewText = useMemo(
    () => formatAnswerText(data.questions, draft, { includeOptionLabels: true }).replace(/\n+/g, " · "),
    [data.questions, draft],
  );

  if (localSettled) {
    if (hideSettled) return null;
    return (
      <SettledAskCard
        hostId={hostId}
        agentId={agentId}
        data={{
          ...data,
          answeredAt: localSettled.settledAt,
          answeredText: localSettled.answeredText,
          ...(localSettled.spinOffDispatch
            ? { spinOffDispatch: localSettled.spinOffDispatch }
            : {}),
        }}
        status={localSettled.status}
        theme={theme}
        compact={compact}
      />
    );
  }

  async function submitDraft(
    targetDraft: InboxAnswerDraft,
    questionFeedback?: Record<string, DecisionFeedbackValue>,
    dispatchSpinOff?: boolean,
  ) {
    if (sendingRef.current || dismissing) return;
    sendingRef.current = true;
    slot?.onCardBusyChange?.(cardFingerprint, true);
    onSubmitting?.(data);
    setSubmitted(targetDraft);
    setErrorText(null);
    const requestSpinOff = Boolean(dispatchSpinOff && showSpinOffToggle);
    try {
      const result = await submitInlineAskCardAnswer({
        serverId: hostId,
        agentId,
        cardData: data,
        draft: targetDraft,
        questionFeedback,
        ...(requestSpinOff ? { dispatchSpinOff: true } : {}),
      });
      if (result.status === "stale") {
        setLocalSettled({ status: "stale", settledAt: new Date().toISOString() });
        onCardLocallySettled?.();
        if (slot?.onCardSettled) {
          slot.onCardSettled({
            fingerprint: cardFingerprint,
            status: "stale",
            message: result.message ?? "该对话已更新",
          });
        } else {
          toast.show(result.message ?? "该对话已更新", { variant: "info" });
        }
        return;
      }
      if (result.feedbackSaved === false) {
        toast.show("回复已发送，但「下次不再问」标注暂未保存", { variant: "info" });
      }
      if (result.spinOffUnsupported) {
        toast.show("回复已发送，当前主机版本暂不支持自动交办延伸议题", { variant: "info" });
      } else if (result.spinOffStatus === "failed") {
        toast.show("回复已发送，但延伸议题暂未交办成功（可在卡片上重试）", { variant: "info" });
      } else if (result.spinOffStatus === "sent") {
        toast.show(`延伸议题已交办 ${result.spinOffBotName || "项目协调者"}`, {
          variant: "success",
        });
      }
      const settledAt = new Date().toISOString();
      const localSpinOffDispatch: AskCardData["spinOffDispatch"] = result.spinOffStatus
        ? {
            status: result.spinOffStatus,
            ...(result.spinOffBotName ? { botName: result.spinOffBotName } : {}),
            ...(result.spinOffError ? { error: result.spinOffError } : {}),
          }
        : undefined;
      setLocalSettled({
        status: "answered",
        settledAt,
        answeredText: result.answerText,
        ...(localSpinOffDispatch ? { spinOffDispatch: localSpinOffDispatch } : {}),
      });
      onCardLocallySettled?.();
      slot?.onCardSettled?.({
        fingerprint: cardFingerprint,
        status: "answered",
        answerText: result.answerText,
      });
    } catch (error) {
      setErrorText(error instanceof Error ? error.message : "发送失败");
    } finally {
      sendingRef.current = false;
      onSubmitting?.(null);
      setSubmitted(null);
      slot?.onCardBusyChange?.(cardFingerprint, false);
    }
  }

  const handleDismiss = async () => {
    if (sendingRef.current || dismissing) return;
    slot?.onCardBusyChange?.(cardFingerprint, true);
    setDismissing(true);
    setErrorText(null);
    try {
      const status = await dismissInlineAskCard({ serverId: hostId, agentId, cardData: data });
      setLocalSettled({ status, settledAt: new Date().toISOString() });
      onCardLocallySettled?.();
      slot?.onCardSettled?.({
        fingerprint: cardFingerprint,
        status,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "操作失败";
      setErrorText(message);
      toast.error(message);
    } finally {
      setDismissing(false);
      slot?.onCardBusyChange?.(cardFingerprint, false);
    }
  };

  const selection = answerFor(draft, currentQuestion);

  return (
    <View
      style={{
        marginVertical: compact ? 4 : 8,
        borderRadius: compact ? 12 : 14,
        borderWidth: 1,
        borderColor: colors.border,
        backgroundColor: colors.surface1,
        padding: compact ? 10 : 16,
        gap: compact ? 8 : 12,
      }}
    >
      <NativeDeviceDraftBridge />
      {switcherCards && switcherCards.length > 1 && onSelectCard ? (
        <View
          testID="ask-card-footer-switcher"
          style={{
            paddingBottom: 10,
            borderBottomWidth: 1,
            borderBottomColor: colors.border,
            gap: 6,
          }}
        >
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
            }}
          >
            <Text
              style={{
                color: colors.foregroundMuted,
                fontSize: type.caption,
                fontWeight: "600",
              }}
            >
              本会话待答 · {switcherCards.length} 张
            </Text>
            {agentRunning ? (
              <Text style={{ color: colors.foregroundMuted, fontSize: type.badge }}>
                对话运行中 · 提交将排队
              </Text>
            ) : null}
          </View>
          <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6 }}>
            {switcherCards.map((card, idx) => {
              const isSelected = card.cardId === data.cardId;
              const shortLabel = formatCardAnchorLabel(card, compact ? 14 : 24);
              return (
                <Pressable
                  key={card.cardId}
                  testID={`ask-card-switcher-tab-${idx + 1}`}
                  accessibilityRole="button"
                  accessibilityLabel={`切换到第 ${idx + 1} 张待答卡：${formatCardAnchorLabel(card, 48)}`}
                  accessibilityState={{ selected: isSelected }}
                  disabled={sending || dismissing}
                  onPress={() => onSelectCard(card.cardId)}
                  style={({ pressed }) => ({
                    maxWidth: compact ? 176 : 240,
                    paddingHorizontal: 9,
                    paddingVertical: 5,
                    borderRadius: 8,
                    borderWidth: 1,
                    borderColor: isSelected ? colors.accent : colors.border,
                    backgroundColor: isSelected
                      ? colors.surface2
                      : pressed
                        ? colors.surface2
                        : colors.surface0,
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 5,
                  })}
                >
                  <Text
                    style={{
                      color: isSelected ? colors.accent : colors.foregroundMuted,
                      fontSize: type.caption,
                      fontWeight: "700",
                    }}
                  >
                    {idx + 1}
                  </Text>
                  <Text
                    numberOfLines={1}
                    style={{
                      flexShrink: 1,
                      color: isSelected ? colors.foreground : colors.foregroundMuted,
                      fontSize: type.caption,
                      fontWeight: isSelected ? "600" : "500",
                    }}
                  >
                    {shortLabel}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </View>
      ) : null}
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          flexWrap: "wrap",
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
          <View
            style={{
              width: 8,
              height: 8,
              borderRadius: 4,
              backgroundColor: accentText,
            }}
          />
          <Text style={{ color: colors.foreground, fontSize: type.sm, fontWeight: "600" }}>
            {isDeck
              ? skippedCount > 0
                ? `待确认 · 已答 ${answeredCount} · 跳过 ${skippedCount} / ${data.questions.length}`
                : `待确认 · ${answeredCount}/${data.questions.length} 题`
              : "待你选择"}
          </Text>
          {currentQuestion.multiSelect ? (
            <Text style={{ color: colors.foregroundMuted, fontSize: type.caption}}>· 可多选</Text>
          ) : null}
          {agentRunning && !(switcherCards && switcherCards.length > 1) ? (
            <Text style={{ color: colors.foregroundMuted, fontSize: type.caption }}>
              · 运行中，提交将排队
            </Text>
          ) : null}
        </View>

        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          {recall.original ? (
            <OriginalMessageButton original={recall.original} theme={theme} compact={compact} />
          ) : null}
          {isDeck && deck.recommendedRemaining > 0 ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`${fillRecLabel}（仅填入预览，不自动发送）`}
              disabled={sending || dismissing}
              {...deck.fillRecommendedButtonProps}
              style={({ pressed }) => ({
                minHeight: compact ? 30 : 26,
                paddingHorizontal: 9,
                paddingVertical: 4,
                borderRadius: 6,
                borderWidth: 1,
                borderColor: accentText,
                backgroundColor: pressed ? colors.surface2 : colors.surface0,
                justifyContent: "center",
                opacity: sending || dismissing ? 0.5 : 1,
              })}
            >
              <Text style={{ color: accentText, fontSize: type.badge, fontWeight: "600" }}>
                {fillRecLabel}
              </Text>
            </Pressable>
          ) : null}
          <Pressable
            accessibilityRole="button"
            disabled={sending || dismissing}
            {...deck.buttonProps(() => void handleDismiss())}
            style={({ pressed }) => ({
              minHeight: compact ? 30 : 26,
              paddingHorizontal: 8,
              paddingVertical: 4,
              borderRadius: 6,
              backgroundColor: pressed ? colors.surface2 : "transparent",
              justifyContent: "center",
              opacity: sending || dismissing ? 0.5 : 1,
            })}
          >
            <Text style={{ color: colors.foregroundMuted, fontSize: type.caption}}>忽略</Text>
          </Pressable>
        </View>
      </View>

      {recall.context ? (
        <RecalledContext context={recall.context} theme={theme} compact={compact} />
      ) : null}

      {isDeck ? (
        <QuestionStrip
          questions={data.questions}
          index={safeIndex}
          stateOf={(question) =>
            hasAnswer(question, draft)
              ? "answered"
              : isSkipped(question, draft)
                ? "skipped"
                : "open"
          }
          markedNoAsk={
            feedbackSupported ? (q) => deck.isQuestionFeedbackActive(q.id) : undefined
          }
          pressProps={(at) => deck.buttonProps(() => deck.goTo(at))}
          theme={theme}
          compact={compact}
          disabled={sending || dismissing}
        />
      ) : null}

      <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 8 }}>
        <Text
          style={{
            flex: 1,
            color: colors.foreground,
            fontSize: compact ? type.base : type.lg,
            lineHeight: type.lineHeight(compact ? type.base : type.lg, 1.42),
            fontWeight: "600",
          }}
        >
          {isDeck
            ? formatQuestionHeading(currentQuestion.title, currentQuestion.number)
            : stripQuestionNumberPrefix(currentQuestion.title, currentQuestion.number)}
        </Text>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6, marginTop: 1, flexShrink: 0 }}>
          {deck.currentSkipped ? (
            <View
              style={{
                paddingHorizontal: 7,
                paddingVertical: 2,
                borderRadius: 6,
                backgroundColor: colors.surface2,
              }}
            >
              <Text style={{ color: colors.foregroundMuted, fontSize: type.badge, fontWeight: "600" }}>
                已跳过
              </Text>
            </View>
          ) : null}
          {feedbackSupported ? (
            <DecisionFeedbackButton
              active={deck.currentQuestionFeedbackActive}
              disabled={sending || dismissing}
              compact={compact}
              size="sm"
              theme={theme}
              testID={`inline-card-decision-feedback-toggle-${currentQuestion.id}`}
              onPress={() => deck.toggleQuestionFeedback(currentQuestion.id)}
            />
          ) : null}
        </View>
      </View>

      {currentQuestion.options.length > 0 ? (
        <View style={{ gap: compact ? 6 : 8 }}>
          {currentQuestion.options.map((opt) => {
            const selected = selection.letters.includes(opt.letter);
            return (
              <Pressable
                key={opt.letter}
                accessibilityRole="button"
                accessibilityState={{ selected, busy: sending && selected }}
                disabled={sending || dismissing}
                {...deck.optionButtonProps(opt.letter)}
                style={({ pressed }) => ({
                  ...doublePressStyle,
                  paddingHorizontal: compact ? 10 : 12,
                  paddingVertical: compact ? 8 : 11,
                  borderRadius: 10,
                  borderWidth: 1,
                  borderColor: selected ? accentText : colors.border,
                  backgroundColor: selected
                    ? colors.surface2
                    : pressed
                      ? colors.surface2
                      : colors.surface0,
                  flexDirection: "row",
                  alignItems: "flex-start",
                  gap: compact ? 8 : 10,
                  opacity: (sending && !selected) || dismissing ? 0.6 : 1,
                })}
              >
                <View
                  style={{
                    width: 24,
                    height: 24,
                    borderRadius: currentQuestion.multiSelect ? 6 : 12,
                    borderWidth: 1,
                    borderColor: selected ? colors.accent : colors.border,
                    backgroundColor: selected ? colors.accent : colors.surface1,
                    alignItems: "center",
                    justifyContent: "center",
                    marginTop: 1,
                  }}
                >
                  <Text
                    style={{
                      color: selected ? colors.accentForeground : colors.foreground,
                      fontSize: type.caption,
                      fontWeight: "700",
                    }}
                  >
                    {opt.letter}
                  </Text>
                </View>

                <View style={{ flex: 1, gap: 3 }}>
                  <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6 }}>
                    <Text
                      style={{
                        color: colors.foreground,
                        fontSize: type.content,
                        lineHeight: type.lineHeight(type.content, 1.45),
                        fontWeight: selected ? "600" : "500",
                        flexShrink: 1,
                      }}
                    >
                      {stripOptionLetterPrefix(opt.label, opt.letter)}
                    </Text>
                    {opt.recommended ? (
                      <View
                        style={{
                          paddingHorizontal: 6,
                          paddingVertical: 1,
                          borderRadius: 5,
                          backgroundColor: colors.surface2,
                          borderWidth: 1,
                          borderColor: accentText,
                        }}
                      >
                        <Text style={{ color: accentText, fontSize: type.badge, fontWeight: "600" }}>
                          推荐
                        </Text>
                      </View>
                    ) : null}
                  </View>
                  {opt.description ? (
                    <Text
                      style={{
                        color: colors.foregroundMuted,
                        fontSize: compact ? type.sm : type.base,
                        lineHeight: type.lineHeight(compact ? type.sm : type.base, 1.4),
                      }}
                    >
                      {opt.description}
                    </Text>
                  ) : null}
                </View>
              </Pressable>
            );
          })}
        </View>
      ) : null}

      {currentQuestion.allowCustom || currentQuestion.options.length === 0 ? (
        <QuestionAnswerInput
          accessibilityLabel="补充说明或自定义回复"
          onPrimary={deck.activate}
          value={selection.customText}
          onChangeText={deck.updateText}
          placeholder={
            currentQuestion.options.length > 0
              ? "可补充说明，或直接输入你的决定…"
              : "直接输入你的回复…"
          }
          placeholderTextColor={colors.foregroundMuted}
          editable={!sending && !dismissing}
          style={{
            minHeight: compact ? 36 : 42,
            maxHeight: compact ? 84 : 120,
            paddingHorizontal: compact ? 10 : 12,
            paddingVertical: compact ? 7 : 9,
            borderRadius: 9,
            borderWidth: 1,
            borderColor: selection.customText.trim() ? accentText : colors.border,
            backgroundColor: colors.surface0,
            color: colors.foreground,
            fontSize: compact ? type.sm : type.content,
            lineHeight: type.lineHeight(compact ? type.sm : type.content, 1.4),
          }}
        />
      ) : null}

      {errorText ? (
        <View
          testID="inline-ask-card-delivery-error"
          style={{
            paddingHorizontal: 10,
            paddingVertical: 8,
            borderRadius: 8,
            borderWidth: 1,
            borderColor: colors.statusDanger,
            backgroundColor: colors.surface0,
            flexDirection: "row",
            alignItems: "flex-start",
            gap: 6,
          }}
        >
          <Icon name="AlertCircle" size={14} color={colors.statusDanger} />
          <Text
            accessibilityRole="alert"
            style={{
              flex: 1,
              color: colors.statusDanger,
              fontSize: type.sm,
              lineHeight: type.lineHeight(type.sm, 1.4),
            }}
          >
            {errorText}
          </Text>
        </View>
      ) : null}

      {showSpinOffToggle && data.spinOffTopic ? (
        <SpinOffToggleRow
          topic={data.spinOffTopic}
          checked={deck.spinOffSelected}
          disabled={sending || dismissing}
          compact={compact}
          theme={theme}
          toggleProps={deck.spinOffButtonProps}
        />
      ) : null}

      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 10,
          paddingTop: 4,
          borderTopWidth: 1,
          borderTopColor: colors.border,
        }}
      >
        <Text
          numberOfLines={1}
          style={{ flex: 1, color: colors.foregroundMuted, fontSize: type.sm}}
        >
          {deck.action.kind === "send" && deck.action.enabled && previewText
            ? `将发送：${previewText}`
            : isDeck && skippedCount === data.questions.length
              ? "已跳过全部题目，改答任一题或点忽略"
              : isDeck
                ? skippedCount > 0
                  ? `已答 ${answeredCount} · 跳过 ${skippedCount} / ${data.questions.length}`
                  : `已答 ${answeredCount} / ${data.questions.length}`
                : "点选选项或输入说明后发送"}
        </Text>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          {isDeck ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={deck.currentSkipped ? "取消跳过此题" : "跳过此题"}
              disabled={sending || dismissing}
              {...deck.skipButtonProps}
              style={({ pressed }) => ({
                minHeight: 38,
                paddingHorizontal: 12,
                borderRadius: 9,
                borderWidth: 1,
                borderColor: deck.currentSkipped ? accentText : colors.border,
                backgroundColor: pressed ? colors.surface2 : colors.surface0,
                alignItems: "center",
                justifyContent: "center",
                opacity: sending || dismissing ? 0.5 : 1,
              })}
            >
              <Text
                style={{
                  color: deck.currentSkipped ? accentText : colors.foregroundMuted,
                  fontSize: type.sm,
                  fontWeight: "500",
                }}
              >
                {deck.currentSkipped ? "取消跳过" : "跳过此题"}
              </Text>
            </Pressable>
          ) : null}
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ busy: sending }}
            accessibilityLabel={sending ? "发送中…" : deck.action.label}
            disabled={!deck.enabled}
            {...deck.primaryButtonProps}
            style={({ pressed }) => ({
              minHeight: compact ? 34 : 38,
              paddingHorizontal: compact ? 14 : 16,
              borderRadius: 9,
              backgroundColor: colors.accent,
              alignItems: "center",
              justifyContent: "center",
              flexDirection: "row",
              gap: 6,
              opacity: !deck.enabled && !sending ? 0.4 : pressed ? 0.85 : 1,
            })}
          >
            <Icon name={deck.action.kind === "send" ? "Send" : "ArrowRight"} size={14} color={colors.accentForeground} />
            <Text style={{ color: colors.accentForeground, fontSize: type.base, fontWeight: "600" }}>
              {sending ? "发送中…" : deck.action.label}
            </Text>
          </Pressable>
        </View>
      </View>
    </View>
  );
}
