import type { PluginTheme } from "@getpaseo/plugin";
import type {
  PluginChatFooterItemProps,
  PluginTimelineItemProps,
} from "@getpaseo/plugin/client";
import { useAgent } from "@getpaseo/plugin/client";
import { Icon, useToast } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  DISMISSED_CARD_METADATA_KEY,
  PENDING_CARD_METADATA_KEY,
  PENDING_CARDS_METADATA_KEY,
  PENDING_CARDS_SYNC_METADATA_KEY,
  formatCardAnchorLabel,
  isPendingCardVisible,
  parsePendingCardsMetadata,
  selectFooterActiveCard,
  type AskCardData,
} from "../shared/ask-card";
import { buildStructuredCardFingerprint } from "../shared/drafts";
import { answerFor, hasAnswer, isSkipped } from "../shared/question-deck";
import { formatAnswerText } from "../shared/question-parser";
import {
  dedupeAnswerDisplayPrefixes,
  formatLabeledOptionText,
  formatQuestionHeading,
  stripOptionLetterPrefix,
  stripQuestionNumberPrefix,
} from "../shared/question-prefix";
import { HISTORY_METADATA_KEY, type InboxAnswerDraft } from "../shared/types";
import { useEmbeddedChatSlot } from "./embedded-chat-slot";
import { dismissInlineAskCard, submitInlineAskCardAnswer } from "./inbox-data";
import { NativeDeviceDraftBridge } from "./native-draft-bridge";
import { QuestionAnswerInput } from "./question-answer-input";
import { useQuestionDeck } from "./use-question-deck";
import { accentTextColor, typeScale } from "./theme";

let chatFooterActiveCount = 0;

export function registerChatFooterAskCardActive(): () => void {
  chatFooterActiveCount += 1;
  return () => {
    chatFooterActiveCount = Math.max(0, chatFooterActiveCount - 1);
  };
}

function cardInstanceKey(card: Pick<AskCardData, "cardId" | "createdAt" | "reopenedAt">): string {
  return `${card.cardId}:${card.reopenedAt ?? card.createdAt}`;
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

  const visibleCards = useMemo(
    () =>
      snapshot
        ? pendingCards.filter((card) => isPendingCardVisible(card, snapshot.status))
        : [],
    [pendingCards, snapshot],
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
  const waiting = submitting && (!isControlledByInbox || preferredCardId === submitting.cardId);
  const activeCard = waiting ? submitting : slot?.noticeCard === undefined ? chosen : slot.noticeCard;
  if (!activeCard || locallySettledKeys.includes(cardInstanceKey(activeCard))) return null;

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
  );
}

export function InlineAskCard(props: PluginTimelineItemProps<AskCardData>) {
  if (props.item.data.reason === "relocated") return null;
  // When native addChatFooterItem is active, it owns all pending cards;
  // keep timeline renderer strictly for already-settled historical cards.
  if (chatFooterActiveCount > 0 && props.item.data.status === "pending") return null;
  return (
    <InlineQuestion
      key={props.item.data.cardId}
      agentId={props.agentId}
      hostId={props.host.id}
      data={props.item.data}
      theme={props.theme}
      compact={props.layout.compact}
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
  onCardLocallySettled?: (cardId: string) => void;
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

  const [submitted, setSubmitted] = useState<{
    draft: InboxAnswerDraft;
    quick: boolean;
  } | null>(null);
  const sending = submitted !== null;
  const [dismissing, setDismissing] = useState(false);
  const [localSettled, setLocalSettled] = useState<{
    status: "answered" | "dismissed" | "stale";
    answeredText?: string;
  } | null>(null);
  const [expandedSettled, setExpandedSettled] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const sendingRef = useRef(false);
  useEffect(() => {
    if (data.status !== "pending") setLocalSettled(null);
  }, [data.status]);
  const effectiveStatus = data.status === "pending" ? localSettled?.status ?? data.status : data.status;
  const effectiveAnswer = data.answeredText ?? localSettled?.answeredText ?? "";

  const isDeck = data.questions.length > 1;
  const cardFingerprint = buildStructuredCardFingerprint(hostId, agentId, data.cardId);
  const deck = useQuestionDeck(
    {
      fingerprint: cardFingerprint,
      serverId: hostId,
      agentId,
    },
    data.questions,
    sending || dismissing,
    submitDraft,
    () => setErrorText(null),
  );
  const { index: safeIndex, holdBeforeSend, supportsQuickAutoSend, answeredCount, skippedCount } = deck;
  const draft = submitted?.draft ?? deck.draft;
  const currentQuestion = data.questions[safeIndex]!;
  const fillRecLabel = answeredCount + skippedCount === 0 ? "全选推荐" : "其余按推荐";

  const previewText = useMemo(
    () => formatAnswerText(data.questions, draft, { includeOptionLabels: true }).replace(/\n+/g, " · "),
    [data.questions, draft],
  );

  if (data.reason === "relocated") return null;

  if (effectiveStatus !== "pending") {
    if (hideSettled) return null;
    const statusLabel =
      effectiveStatus === "answered"
        ? "已回复"
        : effectiveStatus === "superseded"
          ? data.reason === "replacement" ? "已被新问题替换" : "已通过对话回复"
          : effectiveStatus === "stale" ? "此题已处理" : "已忽略";
    const statusIcon =
      effectiveStatus === "dismissed" ? "MinusCircle" : "CheckCircle2";
    const statusColor =
      effectiveStatus === "dismissed" ? colors.foregroundMuted : colors.statusSuccess;

    return (
      <View
        style={{
          marginVertical: 6,
          borderRadius: 12,
          borderWidth: 1,
          borderColor: colors.border,
          backgroundColor: colors.surface1,
          overflow: "hidden",
        }}
      >
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded: expandedSettled }}
          onPress={() => setExpandedSettled((prev) => !prev)}
          style={({ pressed }) => ({
            paddingHorizontal: 14,
            paddingVertical: 10,
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 10,
            backgroundColor: pressed ? colors.surface2 : "transparent",
          })}
        >
          <View style={{ flex: 1, flexDirection: "row", alignItems: "center", gap: 8, minWidth: 0 }}>
            <Icon name={statusIcon} size={16} color={statusColor} />
            <Text style={{ color: statusColor, fontSize: type.sm, fontWeight: "600" }}>
              {statusLabel}
            </Text>
            {effectiveAnswer ? (
              <Text
                numberOfLines={1}
                style={{ flex: 1, color: colors.foreground, fontSize: type.base, fontWeight: "500" }}
              >
                {dedupeAnswerDisplayPrefixes(effectiveAnswer).replace(/\n+/g, " · ")}
              </Text>
            ) : (
              <Text
                numberOfLines={1}
                style={{ flex: 1, color: colors.foregroundMuted, fontSize: type.sm}}
              >
                {data.questions[0]
                  ? stripQuestionNumberPrefix(data.questions[0].title, data.questions[0].number)
                  : data.summary ?? ""}
              </Text>
            )}
          </View>
          <Icon
            name={expandedSettled ? "ChevronUp" : "ChevronDown"}
            size={15}
            color={colors.foregroundMuted}
          />
        </Pressable>

        {expandedSettled ? (
          <View
            style={{
              paddingHorizontal: 14,
              paddingBottom: 12,
              paddingTop: 8,
              borderTopWidth: 1,
              borderTopColor: colors.border,
              gap: 10,
            }}
          >
            {data.questions.map((q) => (
              <View key={q.id} style={{ gap: 4 }}>
                <Text style={{ color: colors.foreground, fontSize: type.base, fontWeight: "600" }}>
                  {data.questions.length > 1
                    ? formatQuestionHeading(q.title, q.number)
                    : stripQuestionNumberPrefix(q.title, q.number)}
                </Text>
                {q.options.map((opt) => {
                  const cleanLabel = stripOptionLetterPrefix(opt.label, opt.letter);
                  return (
                    <Text
                      key={opt.letter}
                      style={{ color: colors.foregroundMuted, fontSize: type.sm, lineHeight: type.lineHeight(type.sm, 1.45)}}
                    >
                      {formatLabeledOptionText(opt.letter, opt.label)}
                      {opt.recommended && !/推荐|recommended/i.test(cleanLabel) ? "（推荐）" : ""}
                      {opt.description ? `：${opt.description}` : ""}
                    </Text>
                  );
                })}
              </View>
            ))}
          </View>
        ) : null}
      </View>
    );
  }

  async function submitDraft(targetDraft: InboxAnswerDraft, letter?: string) {
    if (sendingRef.current || dismissing) return;
    sendingRef.current = true;
    slot?.onCardBusyChange?.(cardFingerprint, true);
    onSubmitting?.(data);
    setSubmitted({ draft: targetDraft, quick: Boolean(letter) });
    setErrorText(null);
    try {
      const result = await submitInlineAskCardAnswer({
        serverId: hostId,
        agentId,
        cardData: data,
        draft: targetDraft,
      });
      if (result.status === "stale") {
        setLocalSettled({ status: "stale" });
        onCardLocallySettled?.(data.cardId);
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
      setLocalSettled({ status: "answered", answeredText: result.answerText });
      onCardLocallySettled?.(data.cardId);
      slot?.onCardSettled?.({
        fingerprint: cardFingerprint,
        status: "answered",
        answerText: result.answerText,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "发送失败";
      setErrorText(message);
      toast.error(message);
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
    try {
      const status = await dismissInlineAskCard({ serverId: hostId, agentId, cardData: data });
      setLocalSettled({ status });
      onCardLocallySettled?.(data.cardId);
      slot?.onCardSettled?.({
        fingerprint: cardFingerprint,
        status,
      });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "操作失败");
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
          {supportsQuickAutoSend ? (
            <Pressable
              accessibilityRole="button"
              disabled={sending || dismissing}
              onPress={() => deck.setHoldBeforeSend((prev) => !prev)}
              style={({ pressed }) => ({
                minHeight: compact ? 30 : 26,
                paddingHorizontal: 9,
                paddingVertical: 4,
                borderRadius: 6,
                borderWidth: 1,
                borderColor: holdBeforeSend ? accentText : colors.border,
                backgroundColor: pressed ? colors.surface2 : colors.surface0,
                justifyContent: "center",
              })}
            >
              <Text
                style={{
                  color: holdBeforeSend ? accentText : colors.foregroundMuted,
                  fontSize: type.badge,
                  fontWeight: "600",
                }}
              >
                {holdBeforeSend ? "选后补充" : "点选即发"}
              </Text>
            </Pressable>
          ) : null}

          <Pressable
            accessibilityRole="button"
            disabled={sending || dismissing}
            onPress={() => void handleDismiss()}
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

      {isDeck ? (
        <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6 }}>
          {data.questions.map((q, idx) => {
            const active = idx === safeIndex;
            const done = hasAnswer(q, draft);
            const skipped = isSkipped(q, draft);
            return (
              <Pressable
                key={q.id}
                accessibilityRole="button"
                accessibilityLabel={`第 ${q.number ?? idx + 1} 题，${done ? "已答" : skipped ? "已跳过" : "待答"}`}
                accessibilityState={{ selected: active }}
                disabled={sending || dismissing}
                onPress={() => deck.goTo(idx)}
                style={{
                  minWidth: compact ? 34 : 28,
                  minHeight: compact ? 34 : 28,
                  paddingHorizontal: compact ? 10 : 10,
                  paddingVertical: compact ? 6 : 5,
                  borderRadius: 8,
                  borderWidth: 1,
                  borderColor: active ? accentText : colors.border,
                  backgroundColor: active ? colors.surface2 : colors.surface0,
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "center",
                  gap: 4,
                  opacity: skipped && !active ? 0.72 : 1,
                }}
              >
                <Text
                  style={{
                    color: active ? colors.foreground : colors.foregroundMuted,
                    fontSize: type.caption,
                    fontWeight: active ? "700" : "500",
                  }}
                >
                  {q.number ?? idx + 1}
                </Text>
                {done ? (
                  <Icon name="Check" size={12} color={accentText} />
                ) : skipped ? (
                  <Icon name="MinusCircle" size={12} color={colors.foregroundMuted} />
                ) : null}
              </Pressable>
            );
          })}
        </View>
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
        {deck.currentSkipped ? (
          <View
            style={{
              paddingHorizontal: 7,
              paddingVertical: 2,
              borderRadius: 6,
              backgroundColor: colors.surface2,
              marginTop: 3,
            }}
          >
            <Text style={{ color: colors.foregroundMuted, fontSize: type.badge, fontWeight: "600" }}>
              已跳过
            </Text>
          </View>
        ) : null}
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
                    {submitted?.quick && selected ? (
                      <Text accessibilityLiveRegion="polite" style={{ color: accentText, fontSize: type.sm, fontWeight: "600" }}>
                        发送中…
                      </Text>
                    ) : opt.recommended ? (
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
        <Text style={{ color: colors.statusDanger, fontSize: type.sm}}>{errorText}</Text>
      ) : null}

      {(submitted ? !submitted.quick : !deck.quickSend || deck.enabled) ? (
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
      ) : null}
    </View>
  );
}
