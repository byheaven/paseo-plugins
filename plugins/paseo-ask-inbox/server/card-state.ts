import { createHash } from "node:crypto";
import type { RpcInput } from "@getpaseo/plugin";
import type {
  PluginHandlerContext,
  PluginHookAgent,
  PluginHookEvents,
  PluginHookPayload,
} from "@getpaseo/plugin/server";
import { z } from "zod";
import {
  DISMISSED_CARD_METADATA_KEY,
  DISMISSED_CARDS_METADATA_KEY,
  LAST_ERROR_METADATA_KEY,
  MAX_DISMISSED_CARDS,
  MAX_PENDING_CARDS,
  MAX_STRUCTURED_CARD_TURNS,
  PENDING_CARD_METADATA_KEY,
  PENDING_CARDS_METADATA_KEY,
  PENDING_CARDS_SYNC_METADATA_KEY,
  STRUCTURED_CARD_TURNS_METADATA_KEY,
  UNPUBLISHED_CARDS_METADATA_KEY,
  anchorRank,
  askCardDataSchema,
  cardOpenedAt,
  CARD_ANSWER_MESSAGE_ID_PREFIX,
  formatCardAnswerWithAnchor,
  formatPermissionDisplayTitle,
  formatPermissionInputPreview,
  isProvisionalSettledCard,
  isReplyOwnedByStructuredCard,
  normalizeAskCardOriginTurnId,
  parseLastErrorMetadata,
  parseMetadataTimestampMs,
  parseSettledCards,
  parseStructuredCardTurnsMetadata,
  reconcileDismissedCardsWithLegacyMirror,
  reconcilePendingCardsWithLegacyMirror,
  sortPendingCardsChronologically,
  withUniqueQuestionIds,
  type AskCardData,
  type PermissionTitleLike,
  type StructuredCardTurnRecord,
} from "../shared/ask-card";
import {
  historyQuestionAnswerSchema,
  inferHistoryAnswersFromResponseText,
  normalizeHistoryLedgerRecord,
  trimHistoryPreview,
  type HistoryLedgerRecord,
} from "../shared/history";
import { formatQuestionSnapshotMarkdown } from "../shared/history-resolver";
import {
  extractRawNativeOptionLabelsByLetter,
  findRawNativeQuestionTitle,
  parseNativeQuestionRequest,
} from "../shared/native-questions";
import {
  PARENT_AGENT_ID_LABEL_KEY,
  isHiddenHelperAgent,
  residentBot,
} from "../shared/bot-identity";
import { SMART_ROUTER_AUTO_BYPASS_REMOVAL_ACTION_ID } from "../shared/label-guards";
import { classifyBusinessProject, extractScheduleId } from "../shared/project-classifier";
import {
  collectCompactionTurnIds,
  isCompactionTurn,
  isCompactionTurnId,
} from "../shared/compaction";
import {
  findExplicitCardAnswers,
  firstHumanReply,
  isPlainFollowUp,
  type HumanReply,
} from "../shared/human-reply";
import { parseReplyQuestions, summarizeQuestionTitle } from "../shared/question-parser";
import {
  dedupeAnswerDisplayPrefixes,
  stripOptionLetterPrefix,
  stripQuestionNumberPrefix,
} from "../shared/question-prefix";
import { resolveFailureKind, type FailureKind } from "../shared/rate-limit";
import { parseErrorRetrySummary } from "../shared/recovery-contract";
import { extractLatestAssistantReply, extractPriorUnreadReport, parseReportBlocks, summarizeReport } from "../shared/report-blocks";
import {
  ASK_INBOX_RECEIPT_UNKNOWN,
  ASK_INBOX_SEND_REJECTED,
  type actOnAskCardRpc,
  type resolveAskCardRpc,
  type retryCardSpinOffRpc,
  type sendTextQuestionRpc,
  type settleReportRpc,
} from "../shared/rpc";
import type { QuestionDraftPayload } from "../shared/drafts";
import type { ProjectGroupRule } from "../shared/settings";
import {
  HISTORY_METADATA_KEY,
  READ_AT_METADATA_KEY,
  type ErrorInboxItem,
  type HistoryQuestionAnswer,
  type MetadataJsonValue,
  type NativeQuestionInboxItem,
  type ParsedQuestion,
  type PermissionInboxItem,
  type ProjectedTimelineRow,
  type ReportInboxItem,
  type ReportTimelineCursor,
  type TextQuestionInboxItem,
} from "../shared/types";
import { isUserFacingReply } from "../shared/reply-source";
import {
  decisionFeedbackValueSchema,
  formatChosenAnswerSnapshot,
  mergeQuestionFeedbackMaps,
  sanitizeFeedbackText,
  type QuestionFeedbackMap,
} from "../shared/decision-feedback";
import type {
  ServerDecisionFeedbackStore,
  SetDecisionFeedbackInput,
  SetDecisionFeedbackResult,
  SetQuestionFeedbackBatchInput,
  SetQuestionFeedbackBatchResult,
} from "./decision-feedback-store";
import type { ServerSettledCardStore } from "./settled-card-store";
import { buildSettledCard, locateCards } from "./settled-cards";
import { classifySendRejection } from "./send-rejection";
import type { ServerSpinOffDispatcher } from "./spin-off-handoff";
import type {
  ServerMessageOutbox,
  StructuredCardOutboxEntry,
  TextQuestionOutboxEntry,
} from "./message-outbox";

type Paseo = PluginHandlerContext["paseo"];
type AgentHandle = ReturnType<Paseo["agents"]["ref"]>;
type Agent = NonNullable<Awaited<ReturnType<AgentHandle["refresh"]>>>["agent"];
type TimelinePage = Awaited<ReturnType<AgentHandle["timeline"]["refetch"]>>;

const registrationSchema = askCardDataSchema.extend({
  origin: z
    .object({
      turnId: z.string().nullable(),
      cursor: z.object({ epoch: z.string(), seq: z.number().int().nonnegative() }),
    })
    .optional(),
  submission: z.string().optional(),
  submissionDisplayText: z.string().optional(),
  submissionAnswers: z.record(z.string(), historyQuestionAnswerSchema).optional(),
  submissionQuestionFeedback: z.record(z.string().min(1).max(64), decisionFeedbackValueSchema).optional(),
  submissionFeedbackOpId: z.string().min(1).max(128).optional(),
});
type PendingCard = z.infer<typeof registrationSchema>;
type SettledStatus = Exclude<AskCardData["status"], "pending">;

export interface CardStateCallbacks {
  readonly settledCards?: Pick<
    ServerSettledCardStore,
    "list" | "getCard" | "openPlaces" | "place" | "record" | "remove" | "applySpinOffDispatch"
  >;
  readonly outbox?: ServerMessageOutbox;
  readonly spinOffDispatcher?: ServerSpinOffDispatcher;
  /** Persistent server.paseo used for detached background outbox/spin-off/settlement work after RPC return. */
  readonly backgroundPaseo?: Paseo;
  /**
   * False for non-owner scoped callers: forbids delegating post-return background work
   * (outbox, spin-off enqueue/kick, detached settlement/placement) to the owner service identity.
   */
  readonly allowBackgroundService?: boolean;
  /** False to bypass the async message outbox and send synchronously on caller handle. */
  readonly useAsyncOutbox?: boolean;
  readonly isWorkspaceArchiving?: (workspaceId: string | null | undefined) => boolean;
  readonly onCardAccepted?: (agentId: string, cardId: string) => void;
  readonly onCardSettled?: (agentId: string, cardId: string, status: SettledStatus) => void;
  readonly onCardDeliveryFailed?: (
    agentId: string,
    cardId: string,
    error: string,
    draftPayload?: QuestionDraftPayload,
    agentTitle?: string,
  ) => Promise<void> | void;
  readonly onCardDeliveryUncertain?: (
    agentId: string,
    cardId: string,
    error: string,
    agentTitle?: string,
  ) => Promise<void> | void;
  readonly onTextQuestionAccepted?: (agentId: string, fingerprint: string) => void;
  readonly onTextQuestionDeliveryFailed?: (
    agentId: string,
    fingerprint: string,
    error: string,
    draftPayload?: QuestionDraftPayload,
    agentTitle?: string,
  ) => Promise<void> | void;
  readonly onErrorCleared?: (agentId: string) => void;
  readonly onReportSettled?: (agentId: string) => void;
  readonly onTextQuestionSettled?: (agentId: string, fingerprint: string) => void;
  readonly getTrackedReport?: (agentId: string) => ReportInboxItem | null;
  readonly getTrackedTextQuestion?: (agentId: string) => TextQuestionInboxItem | null;
  readonly getTrackedError?: (agentId: string) => ErrorInboxItem | null;
  readonly isMaybeReportAgent?: (agentId: string) => boolean;
  readonly getScheduleName?: (scheduleId: string) => Promise<string | undefined>;
  readonly isReportSchedule?: (scheduleId: string) => Promise<boolean> | boolean;
  readonly onHistoryRecorded?: (record: HistoryLedgerRecord) => unknown;
  readonly onHistoryDismissedReopened?: (agentId: string, cardId?: string) => unknown;
  readonly setDecisionFeedback?: (input: SetDecisionFeedbackInput) => Promise<SetDecisionFeedbackResult>;
  readonly setQuestionFeedbackBatch?: (
    input: SetQuestionFeedbackBatchInput,
  ) => Promise<SetQuestionFeedbackBatchResult>;
  readonly getProjectRules?: () => readonly ProjectGroupRule[];
  readonly getPromptTitlePathMarkers?: () => readonly string[];
}

const agentWrites = new Map<string, Promise<void>>();

function serialize<T>(
  agentId: string,
  work: (settleAfterReply: (settlement: Promise<unknown>) => void) => Promise<T>,
): Promise<T> {
  // Release the caller at native acceptance while retaining exclusive ownership of the metadata patch.
  let settlement: Promise<void> | undefined;
  const result = (agentWrites.get(agentId) ?? Promise.resolve()).then(() =>
    work(pending => {
      settlement = pending.then(
        () => {},
        () => console.warn("Ask Inbox could not settle an accepted answer. Reconcile it from the queue or timeline.", agentId),
      );
    }),
  );
  const tail = result.then(
    () => settlement,
    () => settlement,
  );
  agentWrites.set(agentId, tail);
  void tail.then(() => {
    if (agentWrites.get(agentId) === tail) agentWrites.delete(agentId);
  });
  return result;
}

interface AgentProjectMeta {
  readonly workspaceTitle?: string | null;
  readonly projectName?: string | null;
}

function extractProjectMeta(
  project: { readonly workspaceName?: string | null; readonly projectName?: string | null } | null | undefined,
): AgentProjectMeta {
  return {
    workspaceTitle: project?.workspaceName?.trim() || null,
    projectName: project?.projectName?.trim() || null,
  };
}

function normalizeBotWorkspaceTitle(
  bot: ReturnType<typeof residentBot>,
  meta?: AgentProjectMeta,
): string | null {
  const raw = meta?.workspaceTitle?.trim() || meta?.projectName?.trim() || null;
  return bot && raw?.toLowerCase() === "bot" ? null : raw;
}

async function refreshAgentContext(
  handle: AgentHandle,
): Promise<{ readonly agent: Agent; readonly projectMeta: AgentProjectMeta }> {
  const snapshot = await handle.refresh();
  if (!snapshot) throw new Error("会话暂时不可用，请稍后重试");
  return { agent: snapshot.agent, projectMeta: extractProjectMeta(snapshot.project) };
}

function parsePersistedCard(raw: unknown): PendingCard | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const parsed = registrationSchema.safeParse(raw);
  if (!parsed.success) return null;
  const card = normalizeAskCardOriginTurnId(parsed.data, raw);
  return { ...card, questions: withUniqueQuestionIds(card.questions) };
}

function storedPendingCards(agent: Pick<Agent, "metadata">): PendingCard[] {
  return reconcilePendingCardsWithLegacyMirror(agent.metadata, parsePersistedCard);
}

function storedDismissedCards(agent: Pick<Agent, "metadata">): PendingCard[] {
  return reconcileDismissedCardsWithLegacyMirror(agent.metadata, parsePersistedCard);
}

function hasRawPendingCardMetadata(agent: Pick<Agent, "metadata">): boolean {
  const meta = agent.metadata;
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) return false;
  return Boolean(meta[PENDING_CARDS_METADATA_KEY] || meta[PENDING_CARD_METADATA_KEY]);
}

function pendingMetadataNeedsHeal(
  agent: Pick<Agent, "metadata">,
  live: readonly PendingCard[],
): boolean {
  const meta = agent.metadata;
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) return false;
  const rawList = meta[PENDING_CARDS_METADATA_KEY];
  const rawLegacy = meta[PENDING_CARD_METADATA_KEY];
  if (!Array.isArray(rawList)) {
    const legacy = parsePersistedCard(rawLegacy);
    return Boolean(legacy && legacy.status !== "pending");
  }
  if (rawList.length !== live.length) return true;
  const rawSync = meta[PENDING_CARDS_SYNC_METADATA_KEY];
  const hasSync = Boolean(rawSync && typeof rawSync === "object" && !Array.isArray(rawSync));
  if (!hasSync) return false;
  const expectedMirrorId = live.length > 0 ? live[live.length - 1]!.cardId : null;
  const legacyCard = parsePersistedCard(rawLegacy);
  if (expectedMirrorId === null) {
    return rawLegacy !== null && rawLegacy !== undefined;
  }
  return !legacyCard || legacyCard.cardId !== expectedMirrorId || legacyCard.status !== "pending";
}

function mergeStructuredCardTurns(
  existingMeta: Readonly<Record<string, unknown>> | null | undefined,
  cards: readonly Pick<PendingCard, "cardId" | "createdAt" | "originTurnId" | "origin">[],
): StructuredCardTurnRecord[] {
  const existing = parseStructuredCardTurnsMetadata(existingMeta);
  const byKey = new Map<string, StructuredCardTurnRecord>();
  const keyOf = (entry: StructuredCardTurnRecord) =>
    entry.cardId ? `card:${entry.cardId}` : `turn:${entry.turnId ?? ""}:${entry.createdAt}`;
  for (const entry of existing) {
    byKey.set(keyOf(entry), entry);
  }
  for (const card of cards) {
    const turnId = card.origin?.turnId ?? card.originTurnId ?? null;
    const prev = byKey.get(`card:${card.cardId}`);
    byKey.set(`card:${card.cardId}`, {
      cardId: card.cardId,
      turnId: turnId ?? prev?.turnId ?? null,
      createdAt: card.createdAt,
    });
  }
  return [...byKey.values()].slice(-MAX_STRUCTURED_CARD_TURNS);
}

function buildStructuredCardTurnsPatch(
  existingMeta: Readonly<Record<string, unknown>> | null | undefined,
  cards: readonly Pick<PendingCard, "cardId" | "createdAt" | "originTurnId" | "origin">[],
): Record<string, MetadataJsonValue> {
  if (cards.length === 0) return {};
  const merged = mergeStructuredCardTurns(existingMeta, cards);
  if (merged.length === 0) return {};
  return {
    [STRUCTURED_CARD_TURNS_METADATA_KEY]: merged as unknown as MetadataJsonValue,
  };
}

function buildPendingCardsPatch(cards: readonly PendingCard[]): Record<string, MetadataJsonValue> {
  if (cards.length === 0) {
    return {
      [PENDING_CARDS_METADATA_KEY]: null,
      [PENDING_CARD_METADATA_KEY]: null,
      [PENDING_CARDS_SYNC_METADATA_KEY]: null,
    };
  }
  const ordered = sortPendingCardsChronologically(cards);
  const mirror = ordered[ordered.length - 1]!;
  return {
    [PENDING_CARDS_METADATA_KEY]: ordered as unknown as MetadataJsonValue,
    [PENDING_CARD_METADATA_KEY]: mirror as unknown as MetadataJsonValue,
    [PENDING_CARDS_SYNC_METADATA_KEY]: { mirrorCardId: mirror.cardId },
  };
}

function buildDismissedCardsPatch(cards: readonly PendingCard[]): Record<string, MetadataJsonValue> {
  if (cards.length === 0) {
    return {
      [DISMISSED_CARDS_METADATA_KEY]: null,
      [DISMISSED_CARD_METADATA_KEY]: null,
    };
  }
  const bounded = cards.slice(0, MAX_DISMISSED_CARDS);
  return {
    [DISMISSED_CARDS_METADATA_KEY]: bounded as unknown as MetadataJsonValue,
    [DISMISSED_CARD_METADATA_KEY]: bounded[0] as unknown as MetadataJsonValue,
  };
}

function stripCardAnchorPrefix(text: string): string {
  const trimmed = text.trim();
  const match = /^>\s*回复提问卡：[^\r\n]*\r?\n\r?\n([\s\S]+)$/.exec(trimmed);
  return match ? match[1]!.trim() : trimmed;
}

function hasLaterConversationActivity(
  page: TimelinePage,
  agent: Agent,
  card: PendingCard,
): boolean {
  const cardOriginTurnId = card.origin?.turnId ?? card.originTurnId ?? null;
  if (agent.activeTurn?.turnId && cardOriginTurnId && agent.activeTurn.turnId !== cardOriginTurnId) {
    return true;
  }
  if ((agent.status === "running" || agent.status === "initializing") && !card.awaitingTurnEnd) {
    return true;
  }
  const compactionTurns = collectCompactionTurnIds(page.entries);
  const cardCreatedMs = Date.parse(card.createdAt);
  const cursorSeq = card.origin?.cursor?.seq;
  const cursorEpoch = card.origin?.cursor?.epoch;

  for (const row of page.entries) {
    if (row.turnId && compactionTurns.has(row.turnId)) continue;
    const rowMs = Date.parse(row.timestamp);
    const isAfterCursor =
      cursorSeq !== undefined && cursorEpoch && page.epoch === cursorEpoch
        ? row.seqStart > cursorSeq
        : Number.isFinite(cardCreatedMs) && Number.isFinite(rowMs) && rowMs > cardCreatedMs;
    if (!isAfterCursor) continue;
    if (row.item.type === "user_message") {
      const msgId = row.item.clientMessageId ?? row.item.messageId;
      if (msgId !== sendId(card)) return true;
      continue;
    }
    if (row.item.type !== "assistant_message") continue;
    if (typeof row.item.text === "string" && row.item.text.trim().startsWith("[System Error]")) {
      continue;
    }
    if (cardOriginTurnId && row.turnId && row.turnId !== cardOriginTurnId) {
      return true;
    }
  }
  return false;
}

async function currentPendingCards(handle: AgentHandle, agent: Agent): Promise<PendingCard[]> {
  const live = storedPendingCards(agent);
  if (pendingMetadataNeedsHeal(agent, live)) {
    const dismissed = storedDismissedCards(agent);
    await handle.setMetadata({
      ...buildPendingCardsPatch(live),
      ...buildDismissedCardsPatch(dismissed),
      ...buildStructuredCardTurnsPatch(agent.metadata, [...live, ...dismissed]),
    });
  }
  return live;
}

function idle(agent: Agent): boolean {
  return !agent.activeTurn && agent.status !== "running" && agent.status !== "initializing";
}

function sendId(card: Pick<PendingCard, "cardId">): string {
  return CARD_ANSWER_MESSAGE_ID_PREFIX + card.cardId;
}

function firstUserReply(
  handle: AgentHandle,
  card: Pick<PendingCard, "origin" | "createdAt"> & { cardId?: string },
) {
  return firstHumanReply(handle.timeline, {
    createdAt: card.createdAt,
    cursor: card.origin?.cursor,
    cardId: card.cardId,
  });
}

function hasSubmission(card: PendingCard): boolean {
  return Boolean(card.submissionDisplayText || card.submission);
}

function unknownReceipt(): Error {
  return new Error(`${ASK_INBOX_RECEIPT_UNKNOWN} 回复回执尚未确认，请勿重复发送`);
}

function sendRejectionReason(error: unknown, agentId: string): string | null {
  return classifySendRejection(error, agentId);
}

async function rollbackPendingSubmission(
  handle: AgentHandle,
  card: PendingCard,
  withCard: (next: PendingCard) => Record<string, MetadataJsonValue>,
): Promise<boolean> {
  try {
    await handle.setMetadata(withCard(card));
    return true;
  } catch {
    const current = await handle.refresh().catch(() => null);
    if (!current || current.agent.id !== handle.id) return false;
    const liveCard = storedPendingCards(current.agent).find((c) => c.cardId === card.cardId);
    return !!liveCard && cardOpenedAt(liveCard) === cardOpenedAt(card) && !hasSubmission(liveCard);
  }
}

async function findExplicitCardSubmissions(
  handle: AgentHandle,
  cards: readonly PendingCard[],
  options: {
    readonly onIncomplete?: () => void;
    readonly inspectActivity?: (page: TimelinePage) => void;
    readonly requireQueueForAbsence?: boolean;
  } = {},
): Promise<Map<string, string>> {
  const matches = new Map<string, string>();
  if (!cards.length) return matches;

  // A queued message may become a timeline entry between reads. Check the queue first.
  const queue = new Map<string, string>();
  let queueUnavailable = false;
  if (handle.queue?.list) {
    try {
      const state = await handle.queue.list();
      for (const item of state.items) queue.set(item.id, item.text);
    } catch {
      queueUnavailable = true;
    }
  } else if (options.requireQueueForAbsence) {
    queueUnavailable = true;
  }
  const needTimeline = cards.filter(card => {
    const id = sendId(card);
    if (!queue.has(id)) return true;
    matches.set(card.cardId, queue.get(id) || card.submissionDisplayText || card.submission || "");
    return false;
  });
  if (!needTimeline.length) return matches;

  try {
    const timelineMatches = await findExplicitCardAnswers(
      {
        async refetch(optionsForPage) {
          const page = await handle.timeline.refetch(optionsForPage);
          if (options.requireQueueForAbsence && page.agent?.id !== handle.id) throw unknownReceipt();
          if (!page.error && !page.gap && !page.staleCursor) options.inspectActivity?.(page);
          return page;
        },
      },
      needTimeline.map(card => ({
        cardId: card.cardId,
        createdAt: card.createdAt,
        cursor: card.origin?.cursor,
      })),
    );
    for (const [cardId, reply] of timelineMatches) matches.set(cardId, reply.text);
  } catch (error) {
    if (!options.onIncomplete) throw error;
    options.onIncomplete();
    console.warn("Ask Inbox could not read the timeline. Pending answers will be checked again on reconciliation.");
  }
  if (queueUnavailable && matches.size < cards.length) {
    if (!options.onIncomplete) throw new Error("无法核对会话队列，请稍后刷新");
    options.onIncomplete();
  }
  return matches;
}

async function findExplicitCardSubmission(
  handle: AgentHandle,
  card: PendingCard,
  inspectActivity?: (page: TimelinePage) => void,
  options?: { readonly requireQueueForAbsence?: boolean },
): Promise<string | undefined> {
  try {
    const matches = await findExplicitCardSubmissions(handle, [card], {
      inspectActivity,
      requireQueueForAbsence: options?.requireQueueForAbsence,
    });
    return matches.get(card.cardId);
  } catch (error) {
    if (hasSubmission(card)) throw unknownReceipt();
    throw error;
  }
}

const MAX_FEEDBACK_OP_ID_LEN = 128;

function boundFeedbackOpId(raw: string): string {
  if (raw.length <= MAX_FEEDBACK_OP_ID_LEN) return raw;
  return `fop:${createHash("sha256").update(raw).digest("hex").slice(0, 32)}`;
}

function buildQuestionFeedbackOpId(opBase: string, questionId: string): string {
  const direct = `${opBase}:${questionId}`;
  if (direct.length <= MAX_FEEDBACK_OP_ID_LEN) return direct;
  const digest = createHash("sha256").update(`${opBase}\0${questionId}`).digest("hex").slice(0, 32);
  return `qop:${digest}`;
}

async function commitQuestionFeedbackForCard(
  agentId: string,
  targetCard: AskCardData,
  qFeedbackMap: Record<string, "skip_next_time"> | undefined,
  opBase: string,
  settledAt: string,
  resolvedAnswers: Record<string, HistoryQuestionAnswer> | undefined,
  callbacks?: CardStateCallbacks,
): Promise<{ saved?: boolean; map?: QuestionFeedbackMap; retryableError?: string }> {
  const entries = Object.entries(qFeedbackMap ?? {}).filter(
    ([, val]) => val === "skip_next_time",
  );
  if (entries.length === 0 || !callbacks?.setQuestionFeedbackBatch) return {};
  const openedAt = cardOpenedAt(targetCard);
  const initialItems = entries.flatMap(([qId, val]) => {
    const qIdx = targetCard.questions.findIndex((q) => q.id === qId);
    if (qIdx < 0) return [];
    const q = targetCard.questions[qIdx]!;
    const ans = resolvedAnswers?.[q.id];
    const chosenAnswer = formatChosenAnswerSnapshot(q, ans);
    return [
      {
        questionId: q.id,
        questionIndex: qIdx,
        questionTitle: sanitizeFeedbackText(q.title, 240),
        ...(chosenAnswer ? { chosenAnswer } : {}),
        feedback: val,
        expectedVersion: 0,
        opId: buildQuestionFeedbackOpId(opBase, q.id),
      },
    ];
  });
  if (initialItems.length === 0) return {};

  let remainingItems = initialItems;
  while (remainingItems.length > 0) {
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    let rejected = false;
    const batchWrite = callbacks
      .setQuestionFeedbackBatch({
        agentId,
        cardId: targetCard.cardId,
        ledgerEntryId: `${agentId}:${targetCard.cardId}:answered`,
        openedAt,
        settledAt,
        items: remainingItems,
      })
      .catch(() => {
        rejected = true;
        return null;
      });
    const batchRes = await Promise.race([
      batchWrite,
      new Promise<null>((resolve) => {
        timeoutHandle = setTimeout(() => resolve(null), 2_000);
      }),
    ]);
    if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);
    if (!batchRes) {
      return {
        saved: false,
        retryableError: rejected
          ? "Question feedback store rejected write"
          : "Question feedback store timed out",
      };
    }
    if (batchRes.ok) {
      const map: Record<string, { feedback: "skip_next_time" | null; version: number }> = {};
      for (const res of batchRes.results) {
        map[res.questionId] = { feedback: res.feedback, version: res.version };
      }
      return { saved: true, map };
    }
    if (batchRes.conflict) {
      // Preserve atomic store semantics while retrying only targets not yet modified by the user.
      const conflictedIds = new Set(
        batchRes.results.filter((res) => res.conflict).map((res) => res.questionId),
      );
      const nextItems = remainingItems.filter((item) => !conflictedIds.has(item.questionId));
      if (nextItems.length === 0 || nextItems.length === remainingItems.length) {
        return { saved: true };
      }
      remainingItems = nextItems;
      continue;
    }
    return {
      saved: false,
      ...(batchRes.retryable
        ? { retryableError: batchRes.error || "Failed to persist question feedback" }
        : {}),
    };
  }
  return { saved: true };
}

async function attachRecoveredQuestionFeedback(
  agentId: string,
  card: PendingCard,
  options: {
    readonly callbacks?: CardStateCallbacks;
    readonly fallbackFeedback?: Record<string, "skip_next_time">;
    readonly fallbackOpId?: string;
    readonly settledAt?: string;
  } = {},
): Promise<PendingCard> {
  const qFeedback = card.submissionQuestionFeedback ?? options.fallbackFeedback;
  if (!qFeedback || Object.keys(qFeedback).length === 0) return card;
  const opBase =
    card.submissionFeedbackOpId ??
    options.fallbackOpId ??
    `answer:${card.cardId}:${cardOpenedAt(card)}`;
  const settledAt = options.settledAt ?? new Date().toISOString();
  const committed = await commitQuestionFeedbackForCard(
    agentId,
    card,
    qFeedback,
    opBase,
    settledAt,
    card.submissionAnswers,
    options.callbacks,
  );
  return committed.map ? { ...card, questionFeedback: committed.map } : card;
}

async function historyAgent(agent: Agent, callbacks?: CardStateCallbacks): Promise<Agent> {
  const id = extractScheduleId(agent.labels);
  const title = id && await callbacks?.getScheduleName?.(id);
  return title ? { ...agent, title } : agent;
}

function buildCardHistoryRecords(
  agent: Agent,
  card: PendingCard,
  action: "answered" | "dismissed",
  handledAt: string,
  answer?: string,
  explicitAnswers?: Record<string, HistoryQuestionAnswer>,
  callbacks?: CardStateCallbacks,
  projectMeta?: AgentProjectMeta,
): {
  metadataRecord: Record<string, MetadataJsonValue>;
  ledgerRecord: HistoryLedgerRecord;
} {
  const bot = residentBot(agent);
  const project = classifyBusinessProject({
    cwd: agent.cwd,
    projectName: projectMeta?.projectName,
    workspaceTitle: normalizeBotWorkspaceTitle(bot, projectMeta),
    agentTitle: agent.title,
    bot,
    rules: callbacks?.getProjectRules?.(),
    promptTitlePathMarkers: callbacks?.getPromptTitlePathMarkers?.(),
  });
  const title = (agent.title?.trim() || agent.id.slice(0, 8)).slice(0, 120);
  const firstQuestion = card.questions[0]!;
  const summary = summarizeQuestionTitle(
    stripQuestionNumberPrefix(firstQuestion.title, firstQuestion.number),
  );
  const scheduleId = extractScheduleId(agent.labels);
  const handledAtMs = Date.parse(handledAt) || Date.now();
  const contextText = (card.context ?? "").trim();
  const askedPromptText = formatQuestionSnapshotMarkdown({
    questions: card.questions,
    precedingContext: contextText,
  });
  const responseText = answer?.trim() ?? "";
  const responsePreview = responseText ? trimHistoryPreview(responseText) : "";
  const resolvedAnswers =
    explicitAnswers && Object.keys(explicitAnswers).length > 0
      ? explicitAnswers
      : responseText
        ? inferHistoryAnswersFromResponseText(card.questions, responseText)
        : undefined;
  const hasAnswers = Boolean(resolvedAnswers && Object.keys(resolvedAnswers).length > 0);
  const openedAt = cardOpenedAt(card);

  const metadataRecord: Record<string, MetadataJsonValue> = {
    kind: "structured-question",
    action,
    handledAt,
    replyAtIso: card.createdAt,
    openedAt,
    title,
    projectKey: project.key,
    projectLabel: project.label,
    isBot: bot !== null,
    scheduleId,
    summary,
    cardId: card.cardId,
    ...(card.decisionFeedback !== undefined ? { decisionFeedback: card.decisionFeedback } : {}),
    ...(card.decisionFeedbackVersion !== undefined
      ? { decisionFeedbackVersion: card.decisionFeedbackVersion }
      : {}),
    ...(card.questionFeedback ? { questionFeedback: card.questionFeedback as unknown as MetadataJsonValue } : {}),
    ...(card.spinOffTopic ? { spinOffTopic: card.spinOffTopic as unknown as MetadataJsonValue } : {}),
    ...(card.spinOffDispatch ? { spinOffDispatch: card.spinOffDispatch as unknown as MetadataJsonValue } : {}),
    questions: card.questions as unknown as MetadataJsonValue,
    ...(hasAnswers ? { answers: resolvedAnswers as unknown as MetadataJsonValue } : {}),
    ...(contextText ? { contextText: contextText.slice(0, 2400) } : {}),
    ...(responsePreview ? { responsePreview } : {}),
    ...(responseText ? { responseText: responseText.slice(0, 4000) } : {}),
    askedPromptText,
  };

  const ledgerRecord: HistoryLedgerRecord = {
    id: `${agent.id}:${card.cardId}:${action}`,
    agentId: agent.id,
    workspaceId: agent.workspaceId ?? null,
    provider: agent.provider,
    kind: "structured-question",
    action,
    handledAtMs,
    replyAtIso: card.createdAt,
    openedAt,
    title,
    projectKey: project.key,
    projectLabel: project.label,
    summary,
    responsePreview,
    responseText: responseText.slice(0, 16_000),
    contextText: contextText.slice(0, 8_000),
    askedPromptText,
    questions: card.questions,
    ...(hasAnswers ? { answers: resolvedAnswers } : {}),
    cardId: card.cardId,
    ...(card.decisionFeedback !== undefined ? { decisionFeedback: card.decisionFeedback } : {}),
    ...(card.decisionFeedbackVersion !== undefined
      ? { decisionFeedbackVersion: card.decisionFeedbackVersion }
      : {}),
    ...(card.questionFeedback ? { questionFeedback: card.questionFeedback } : {}),
    ...(card.spinOffTopic ? { spinOffTopic: card.spinOffTopic } : {}),
    ...(card.spinOffDispatch ? { spinOffDispatch: card.spinOffDispatch } : {}),
    isBot: bot !== null,
    scheduleId,
  };

  return { metadataRecord, ledgerRecord };
}

async function settleCard(
  handle: AgentHandle,
  agent: Agent,
  pendingCards: readonly PendingCard[],
  card: PendingCard,
  status: SettledStatus,
  options: {
    readonly answer?: string;
    readonly callbacks?: CardStateCallbacks;
    readonly explicitAnswers?: Record<string, HistoryQuestionAnswer>;
    readonly projectMeta?: AgentProjectMeta;
    /** The card as an earlier reply already reported it. */
    readonly settled?: AskCardData;
  } = {},
): Promise<{
  readonly agent: Agent;
  readonly cards: PendingCard[];
}> {
  const { answer, callbacks, explicitAnswers } = options;
  if (status === "answered") {
    try {
      callbacks?.onCardAccepted?.(agent.id, card.cardId);
    } catch {
      console.warn("Ask Inbox could not update an accepted card. Refresh the inbox.", agent.id);
    }
  }
  let projectMeta = options.projectMeta;
  if (
    projectMeta === undefined &&
    ((answer && (status === "answered" || status === "superseded")) || status === "dismissed") &&
    residentBot(agent)?.source === "paseo-bots"
  ) {
    const refreshed = await handle.refresh().catch(() => null);
    projectMeta = extractProjectMeta(refreshed?.project);
  }
  const settled =
    options.settled ??
    buildSettledCard(card, {
      status,
      settledAt: new Date().toISOString(),
      answer,
      answers: explicitAnswers,
    });
  const answeredAt = settled.answeredAt!;
  const remaining = pendingCards.filter((candidate) => candidate.cardId !== card.cardId);
  const existingDismissed = storedDismissedCards(agent).filter(
    (candidate) => candidate.cardId !== card.cardId,
  );
  const patch: Record<string, MetadataJsonValue> = {
    ...buildPendingCardsPatch(remaining),
    ...buildStructuredCardTurnsPatch(agent.metadata, [card, ...remaining]),
  };
  let recordedLedger: HistoryLedgerRecord | null = null;

  if (answer && (status === "answered" || status === "superseded")) {
    const built = buildCardHistoryRecords(
      await historyAgent(agent, callbacks),
      card,
      "answered",
      answeredAt,
      answer,
      explicitAnswers,
      callbacks,
      projectMeta,
    );
    recordedLedger = built.ledgerRecord;
    patch[HISTORY_METADATA_KEY] = built.metadataRecord;
    if (existingDismissed.length !== storedDismissedCards(agent).length) {
      Object.assign(patch, buildDismissedCardsPatch(existingDismissed));
    }
  } else if (status === "dismissed") {
    const {
      submission: _ignoredSubmission,
      submissionDisplayText: _ignoredDisplay,
      submissionAnswers: _ignoredAnswers,
      submissionQuestionFeedback: _ignoredQuestionFeedback,
      submissionFeedbackOpId: _ignoredFeedbackOpId,
      awaitingTurnEnd: _ignoredAwaiting,
      ...reopenable
    } = card;
    const built = buildCardHistoryRecords(
      await historyAgent(agent, callbacks),
      card,
      "dismissed",
      answeredAt,
      undefined,
      undefined,
      callbacks,
      projectMeta,
    );
    recordedLedger = built.ledgerRecord;
    Object.assign(
      patch,
      buildDismissedCardsPatch([{ ...reopenable, status: "pending" }, ...existingDismissed]),
    );
    patch[HISTORY_METADATA_KEY] = built.metadataRecord;
  } else if (existingDismissed.length !== storedDismissedCards(agent).length) {
    Object.assign(patch, buildDismissedCardsPatch(existingDismissed));
  }

  // Shown before the open card goes away, so no app ever has neither.
  if (callbacks?.settledCards && !(await saveCards(callbacks.settledCards, agent.id, [settled]))) {
    const waiting = agent.metadata?.[UNPUBLISHED_CARDS_METADATA_KEY];
    patch[UNPUBLISHED_CARDS_METADATA_KEY] = [
      ...(Array.isArray(waiting) ? waiting : []),
      JSON.parse(JSON.stringify(settled)),
    ];
  }
  try {
    await handle.setMetadata(patch);
  } catch (error) {
    if (status === "answered") throw error;
    // The host can apply a write and then fail to say so.
    const current = await handle.refresh().catch(() => null);
    if (!current) throw error;
    if (storedPendingCards(current.agent).some(({ cardId }) => cardId === card.cardId)) {
      await callbacks?.settledCards?.remove(agent.id, [card.cardId]);
      throw error;
    }
  }
  if (recordedLedger) {
    const recorded = Promise.resolve(callbacks?.onHistoryRecorded?.(recordedLedger)).catch(() => {
      console.warn("Ask Inbox could not append decision history. The latest decision remains in agent metadata.", agent.id);
    });
    // A dismissal can be reopened and removed immediately. Answers have immutable ledger IDs.
    if (status === "dismissed") await recorded;
  }
  callbacks?.onCardSettled?.(agent.id, card.cardId, status);
  // The next card settled in the same pass must build on this patch, not on the older snapshot.
  return {
    agent: { ...agent, metadata: { ...agent.metadata, ...patch } },
    cards: remaining,
  };
}

/** Whether the cards are on disk. They are shown either way. */
async function saveCards(
  store: NonNullable<CardStateCallbacks["settledCards"]>,
  agentId: string,
  cards: readonly AskCardData[],
): Promise<boolean> {
  try {
    return await (await store.record(agentId, cards)).saved;
  } catch (error) {
    console.warn("Ask Inbox could not read the settled cards of", agentId, error);
    return false;
  }
}

/** The host can report the turn that just ended as active for a moment longer. */
function isAskingTurnActive(
  agent: Agent,
  { originTurnId }: Pick<AskCardData, "originTurnId">,
  endedTurnId?: string | null,
): boolean {
  return !!originTurnId && originTurnId !== endedTurnId && agent.activeTurn?.turnId === originTurnId;
}

function askingTurnId(card: Pick<PendingCard, "originTurnId"> & Partial<Pick<PendingCard, "origin">>) {
  return card.origin?.turnId ?? card.originTurnId;
}

/**
 * Moves cards that wait in metadata into the store: from an earlier version, or from a moment when the
 * disk refused them. Whatever cannot be read or checked now stays there for the next time.
 */
async function adoptWaitingCards(
  handle: AgentHandle,
  agent: Agent,
  store: NonNullable<CardStateCallbacks["settledCards"]>,
): Promise<void> {
  const raw = agent.metadata?.[UNPUBLISHED_CARDS_METADATA_KEY];
  if (!Array.isArray(raw)) return;
  const waiting = raw.map((value) => ({ value, card: parseSettledCards([value])[0] }));
  const dismissed = waiting.flatMap(({ card }) => (card?.status === "dismissed" ? [card] : []));
  // An earlier version never connected a later answer to a card that had been ignored.
  const answers = await findExplicitCardSubmissions(handle, dismissed).catch(() => null);
  const adopted = waiting.flatMap(({ value, card }) => {
    if (!card || (card.status === "dismissed" && !answers)) return [];
    const submitted = card.status === "dismissed" ? answers?.get(card.cardId) : undefined;
    const answer = submitted === undefined ? undefined : stripCardAnchorPrefix(submitted);
    const settled = buildSettledCard(card, {
      status: answer === undefined ? (card.status as SettledStatus) : "answered",
      settledAt: card.answeredAt ?? new Date().toISOString(),
      answer: answer ?? card.answeredText,
      answers: card.answers,
      anchor: card.anchor,
    });
    return [{ value, settled }];
  });
  if (!adopted.length) return;
  const saved = await saveCards(store, agent.id, adopted.map(({ settled }) => settled));
  if (!saved || agent.archivedAt) return;
  const done = new Set(adopted.map(({ value }) => value));
  const left = raw.filter((value) => !done.has(value));
  await handle.setMetadata({ [UNPUBLISHED_CARDS_METADATA_KEY]: left.length ? left : null });
}

/** Runs inside the agent's serialized work, and brings the store in line with the open cards. */
async function reconcileSettledCards(
  handle: AgentHandle,
  callbacks?: CardStateCallbacks,
): Promise<void> {
  const store = callbacks?.settledCards;
  if (!store) return;
  try {
    const { agent } = await refreshAgentContext(handle);
    await adoptWaitingCards(handle, agent, store);
    const settled = await store.list(agent.id);
    // The plugin can stop halfway through ignoring or reopening a card. The open card is the truth.
    for (const { cardId, reopenedAt } of storedPendingCards(agent)) {
      const previous = settled.find(card => card.cardId === cardId);
      if (previous?.status === "dismissed" || previous?.reason === "replacement") {
        await store.remove(agent.id, [cardId]);
      } else if (
        previous &&
        isProvisionalSettledCard(previous) &&
        !(await callbacks?.outbox?.hasActiveForCard(agent.id, cardId))
      ) {
        await store.remove(agent.id, [cardId]);
      }
      if (previous?.status === "dismissed" || reopenedAt) await callbacks?.onHistoryDismissedReopened?.(agent.id, cardId);
    }
  } catch (error) {
    warnUnplaced(handle.id, error);
  }
}

function warnUnplaced(agentId: string, error: unknown): void {
  console.warn(
    "Ask Inbox could not bring settled cards up to date. The next turn or visit tries again.",
    agentId,
    error instanceof Error ? error.message : String(error),
  );
}

const placing = new Map<string, Promise<void>>();
/** The end of a turn can reach the timeline a little late, so an early miss is not the last word. */
const PLACE_AGAIN_MS = 24 * 60 * 60 * 1_000;

/**
 * Finds the place of every open and settled card that needs one. An open card gets its place when its
 * turn ends, so it is known by the time a person answers. Reading a long conversation takes a while,
 * so this never holds up the agent's serialized work.
 */
function findPlaces(
  handle: AgentHandle,
  callbacks?: CardStateCallbacks,
  endedTurnId?: string | null,
): Promise<void> {
  const store = callbacks?.settledCards;
  if (!store) return Promise.resolve();
  const run = (placing.get(handle.id) ?? Promise.resolve()).then(async () => {
    try {
      const { agent } = await refreshAgentContext(handle);
      const openCards = storedPendingCards(agent);
      const open = new Set(openCards.map(({ cardId }) => cardId));
      const places = await store.openPlaces(agent.id);
      const settled = (await store.list(agent.id)).filter(({ cardId }) => !open.has(cardId));
      const cards = [
        ...openCards.map((card) => ({ ...card, anchor: places.get(card.cardId) })),
        ...settled,
      ]
        .map((card) => ({ ...card, originTurnId: askingTurnId(card) }))
        .filter((card) => {
          if (isAskingTurnActive(agent, card, endedTurnId)) return false;
          if (endedTurnId && card.originTurnId === endedTurnId) return true;
          const rank = anchorRank(card.anchor);
          const recent = Date.now() - Date.parse(card.createdAt) < PLACE_AGAIN_MS;
          return rank === 0 || (rank < 3 && recent);
        });
      if (cards.length) await store.place(agent.id, await locateCards(handle.timeline, cards), open);
    } catch (error) {
      warnUnplaced(handle.id, error);
    }
  });
  placing.set(handle.id, run);
  void run.then(() => {
    if (placing.get(handle.id) === run) placing.delete(handle.id);
  });
  return run;
}

function scheduleFindPlaces(
  handle: AgentHandle,
  callbacks?: CardStateCallbacks,
  endedTurnId?: string | null,
): Promise<void> {
  if (callbacks?.allowBackgroundService === false) {
    return findPlaces(handle, callbacks, endedTurnId);
  }
  const targetHandle = callbacks?.backgroundPaseo?.agents.ref(handle.id) ?? handle;
  void findPlaces(targetHandle, callbacks, endedTurnId);
  return Promise.resolve();
}

export async function placeSettledCards(
  paseo: Paseo,
  agentId: string,
  callbacks?: CardStateCallbacks,
): Promise<void> {
  const handle = paseo.agents.ref(agentId);
  await serialize(agentId, () => reconcileSettledCards(handle, callbacks));
  await findPlaces(handle, callbacks);
}

function shouldReleaseAwaitingTurnEnd(
  card: PendingCard,
  params: {
    readonly agentIsIdle: boolean;
    readonly liveActiveTurnId: string | null;
    readonly eventTurnId: string | null;
    readonly finished: boolean;
  },
): boolean {
  if (!card.awaitingTurnEnd) return false;
  if (params.agentIsIdle) return true;
  const cardOriginTurnId = card.origin?.turnId ?? card.originTurnId ?? null;
  if (params.finished && params.eventTurnId !== null && cardOriginTurnId === params.eventTurnId) {
    return true;
  }
  if (
    params.liveActiveTurnId !== null &&
    cardOriginTurnId !== null &&
    cardOriginTurnId !== params.liveActiveTurnId
  ) {
    return true;
  }
  return false;
}

function repeatsDecision(older: AskCardData, newer: AskCardData): boolean {
  if (newer.replacesCardId) return newer.replacesCardId === older.cardId;
  // Positional IDs repeat on every card. A reused key such as "scope" alone is not a revision.
  const titles = new Map(newer.questions.map(q => [q.id, q.title]));
  const shared = older.questions.filter(({ id }) =>
    !/^(?:q(?:uestion)?[-_ ]?)?\d+$/i.test(id) && titles.has(id),
  );
  if (shared.length * 2 <= Math.max(older.questions.length, newer.questions.length)) return false;
  if (shared.length === 1 && (!older.summary || older.summary !== newer.summary)) return false;
  return shared.some(({ id, title }) => titles.get(id) === title);
}

async function replacedCards(
  agent: Agent,
  pending: readonly PendingCard[],
  settled: readonly AskCardData[],
  followUps: readonly number[],
  outbox?: ServerMessageOutbox,
): Promise<PendingCard[]> {
  const turns = new Map(parseStructuredCardTurnsMetadata(agent.metadata).map(c => [c.cardId, c.turnId]));
  const turnOf = (card: AskCardData) => askingTurnId(card) ?? turns.get(card.cardId);
  const replaced = new Set<PendingCard>();
  const confirmedSettled = settled.filter(card => !isProvisionalSettledCard(card));
  const decisions = sortPendingCardsChronologically([
    ...pending.filter(card => !card.awaitingTurnEnd && !card.reopenedAt),
    ...confirmedSettled.filter(card => card.status === "answered"),
  ]);
  for (const newer of decisions) {
    const asked = Date.parse(newer.createdAt);
    const nextTurn = turnOf(newer);
    const matches = pending.filter(older => {
      if (older.cardId === newer.cardId || older.awaitingTurnEnd || older.reopenedAt || replaced.has(older)) {
        return false;
      }
      const opened = Date.parse(older.createdAt);
      if (!(opened < asked)) return false;
      const priorTurn = turnOf(older);
      const progressed = priorTurn && nextTurn
        ? priorTurn !== nextTurn
        : followUps.some(at => at > opened && at < asked);
      return progressed && repeatsDecision(older, newer);
    });
    // Never guess which concurrent card a revision replaces, or discard an uncertain submission.
    const [match] = matches;
    if (
      !match ||
      matches.length !== 1 ||
      hasSubmission(match) ||
      (await outbox?.hasActiveForCard(agent.id, match.cardId))
    ) continue;
    if (confirmedSettled.some(card => card.cardId === match.cardId && card.status === "answered")) continue;
    if (!newer.replacesCardId && confirmedSettled.some(card =>
      card.cardId !== match.cardId && turnOf(card) && turnOf(card) === turnOf(match) && repeatsDecision(card, newer)
    )) continue;
    replaced.add(match);
  }
  return [...replaced];
}

async function savedCards(agent: Agent, callbacks?: CardStateCallbacks): Promise<AskCardData[]> {
  const settled = await callbacks?.settledCards?.list(agent.id);
  return [...(settled ?? []), ...parseSettledCards(agent.metadata?.[UNPUBLISHED_CARDS_METADATA_KEY])];
}

async function reconcilePendingCardsList(
  handle: AgentHandle,
  snapshot: Agent,
  options: {
    readonly eventTurnId: string | null;
    readonly finished: boolean;
    readonly beforeAction?: boolean;
    readonly callbacks?: CardStateCallbacks;
    readonly projectMeta?: AgentProjectMeta;
  },
): Promise<{ agent: Agent; cards: PendingCard[] }> {
  let agent = snapshot;
  let cards = await currentPendingCards(handle, agent);
  if (cards.length === 0) return { agent, cards };

  // A stale device may act before the first restore, even after the revision was answered elsewhere.
  if (options.beforeAction) {
    const known = await savedCards(agent, options.callbacks);
    const possible = [...cards, ...known.filter(card => card.status === "answered")];
    if (!possible.some(next => cards.some(old =>
      Date.parse(old.createdAt) < Date.parse(next.createdAt) && repeatsDecision(old, next)
    ))) return { agent, cards };
  }

  // A transient timeline read error on one older page must never block turn release or new cards.
  let checked = true;
  const followUps: number[] = [];
  const submissions = await findExplicitCardSubmissions(handle, cards, {
    onIncomplete: options.beforeAction ? undefined : () => { checked = false; },
    inspectActivity: page => {
      for (const row of page.entries) {
        if (isPlainFollowUp(row.item)) followUps.push(Date.parse(row.timestamp));
      }
    },
  });
  for (const card of [...cards]) {
    const submitted = submissions.get(card.cardId);
    if (submitted === undefined) continue;
    const displayText = card.submissionDisplayText ?? stripCardAnchorPrefix(submitted);
    const recoveredCard = await attachRecoveredQuestionFeedback(agent.id, card, {
      callbacks: options.callbacks,
    });
    ({ agent, cards } = await settleCard(handle, agent, cards, recoveredCard, "answered", {
      answer: displayText,
      callbacks: options.callbacks,
      explicitAnswers: recoveredCard.submissionAnswers,
      projectMeta: options.projectMeta,
    }));
  }

  if (!cards.length) return { agent, cards };
  const liveActiveTurnId = agent.activeTurn?.turnId ?? null;
  const releaseParams = {
    agentIsIdle: idle(agent),
    liveActiveTurnId,
    eventTurnId: options.eventTurnId,
    finished: options.finished,
  };
  let mutated = false;
  cards = cards.map((card) => {
    if (shouldReleaseAwaitingTurnEnd(card, releaseParams)) {
      mutated = true;
      const { awaitingTurnEnd: _cleared, ...rest } = card;
      const resolvedOriginTurnId =
        rest.origin?.turnId ?? rest.originTurnId ?? (options.finished ? options.eventTurnId : null);
      if (resolvedOriginTurnId && !rest.originTurnId) {
        return {
          ...rest,
          originTurnId: resolvedOriginTurnId,
          ...(rest.origin ? { origin: { ...rest.origin, turnId: resolvedOriginTurnId } } : {}),
        };
      }
      return rest;
    }
    // Upgraded legacy card whose own origin turn is currently still streaming: withhold until turn end.
    const cardOriginTurnId = card.origin?.turnId ?? card.originTurnId ?? null;
    if (
      !card.awaitingTurnEnd &&
      !releaseParams.agentIsIdle &&
      liveActiveTurnId !== null &&
      cardOriginTurnId === liveActiveTurnId
    ) {
      mutated = true;
      return { ...card, awaitingTurnEnd: true };
    }
    return card;
  });
  if (checked) {
    const settled = await savedCards(agent, options.callbacks).catch(error => {
      if (options.beforeAction) throw error;
      warnUnplaced(agent.id, error);
      return null;
    });
    const replaced = settled
      ? await replacedCards(agent, cards, settled, followUps, options.callbacks?.outbox)
      : [];
    for (const card of replaced) {
      ({ agent, cards } = await settleCard(
        handle, agent, cards, { ...card, reason: "replacement" }, "superseded",
        { callbacks: options.callbacks },
      ));
    }
    // Settlement already committed the release and legacy mirror in the same write.
    if (replaced.length) {
      if (options.beforeAction) await scheduleFindPlaces(handle, options.callbacks);
      return { agent, cards };
    }
  }
  if (mutated) {
    const patch = {
      ...buildPendingCardsPatch(cards),
      ...buildStructuredCardTurnsPatch(agent.metadata, cards),
    };
    await handle.setMetadata(patch);
    agent = { ...agent, metadata: { ...agent.metadata, ...patch } };
  }
  return { agent, cards };
}

export function registerAskCard(
  paseo: Paseo,
  agentId: string,
  card: AskCardData,
  callbacks?: CardStateCallbacks,
) {
  return serialize(agentId, async () => {
    const handle = paseo.agents.ref(agentId);
    const page = await handle.timeline.refetch({
      direction: "tail",
      projection: "projected",
      limit: 1,
    });
    if (page.error || !page.agent) throw new Error(page.error || "会话暂时不可用");
    if (page.agent.archivedAt || isHiddenHelperAgent(page.agent))
      throw new Error("此会话不接收待答卡");

    const { agent, cards: existing } = await reconcilePendingCardsList(handle, page.agent, {
      eventTurnId: page.agent.activeTurn?.turnId ?? null,
      finished: false,
      callbacks,
    });
    const withoutSameId = existing.filter((candidate) => candidate.cardId !== card.cardId);
    if (withoutSameId.length >= MAX_PENDING_CARDS) {
      throw new Error(
        `当前会话未答卡片已达 ${MAX_PENDING_CARDS} 张上限，请先处理或忽略旧卡片后再发起新提问`,
      );
    }

    const originTurnId = page.agent.activeTurn?.turnId ?? null;
    const origin = {
      turnId: originTurnId,
      cursor: { epoch: page.epoch, seq: page.window.maxSeq },
    };
    const inActiveTurn =
      Boolean(page.agent.activeTurn) ||
      page.agent.status === "running" ||
      page.agent.status === "initializing";
    const nextCard: PendingCard = {
      ...card,
      originTurnId,
      origin,
      ...(inActiveTurn ? { awaitingTurnEnd: true } : {}),
    };
    const nextCards = [...withoutSameId, nextCard];
    await handle.setMetadata({
      ...buildPendingCardsPatch(nextCards),
      ...buildStructuredCardTurnsPatch(agent.metadata, nextCards),
    });
    return nextCard;
  });
}

export function shouldClearStoredErrorOnTurn(params: {
  readonly storedTurnId: string | null;
  readonly turnId: string | null;
  readonly finished: boolean;
  readonly outcomeKind?: string;
}): boolean {
  // A recovery plugin can report a CLI failure before this same turn's completed hook.
  if (params.storedTurnId && params.turnId === params.storedTurnId) return false;
  return !params.finished || (params.outcomeKind === "completed" && Boolean(params.turnId && params.storedTurnId));
}

async function isCurrentCompactionTurn(
  handle: AgentHandle,
  turnId: string | null,
): Promise<boolean> {
  if (isCompactionTurnId(turnId)) return true;
  const page = await handle.timeline
    .refetch({ direction: "tail", limit: 1, wholeTurns: true })
    .catch(() => null);
  if (!page || page.error || !Array.isArray(page.entries)) return false;
  return isCompactionTurn(page.entries, turnId);
}

function parseMetadataIsoMs(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value !== "string" || !value.trim()) return 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function readAgentReadAt(agent: Agent): { ms: number; iso: string } {
  const raw = agent.metadata?.[READ_AT_METADATA_KEY];
  const ms = parseMetadataIsoMs(raw);
  if (ms <= 0) return { ms: 0, iso: "" };
  return {
    ms,
    iso: typeof raw === "string" && raw.trim() ? raw : new Date(ms).toISOString(),
  };
}

function buildReportHistoryRecords(params: {
  agent: Agent;
  action: "read" | "annotated";
  replyAtIso: string;
  reportTitle?: string;
  reportSummary?: string;
  reportText?: string;
  responseText?: string;
  handledAtMs: number;
  callbacks?: CardStateCallbacks;
  projectMeta?: AgentProjectMeta;
}): {
  metadataRecord: Record<string, MetadataJsonValue>;
  ledgerRecord: HistoryLedgerRecord;
} {
  const { agent, action, replyAtIso, handledAtMs, callbacks, projectMeta } = params;
  const handledAt = new Date(handledAtMs).toISOString();
  const bot = residentBot(agent);
  const scheduleId = extractScheduleId(agent.labels);
  const project = classifyBusinessProject({
    cwd: agent.cwd,
    projectName: projectMeta?.projectName,
    workspaceTitle: normalizeBotWorkspaceTitle(bot, projectMeta),
    agentTitle: params.reportTitle ?? agent.title,
    bot,
    contentPreview: params.reportText,
    rules: callbacks?.getProjectRules?.(),
    promptTitlePathMarkers: callbacks?.getPromptTitlePathMarkers?.(),
  });
  const title = (params.reportTitle?.trim() || agent.title?.trim() || agent.id.slice(0, 8)).slice(
    0,
    120,
  );
  const rawReportText = (params.reportText ?? "").trim();
  const summary = (
    params.reportSummary?.trim() ||
    (rawReportText ? summarizeReport(parseReportBlocks(rawReportText), rawReportText) : "") ||
    "定时汇报"
  ).slice(0, 180);
  const responseText = (params.responseText ?? "").trim();
  const responsePreview = responseText ? trimHistoryPreview(responseText) : "";

  const metadataRecord: Record<string, MetadataJsonValue> = {
    kind: "report",
    action,
    handledAt,
    replyAtIso,
    title,
    projectKey: project.key,
    projectLabel: project.label,
    isBot: bot !== null,
    scheduleId,
    summary,
    ...(responsePreview ? { responsePreview } : {}),
    ...(responseText ? { responseText: responseText.slice(0, 4000) } : {}),
    ...(rawReportText ? { askedPromptText: rawReportText.slice(0, 8_000) } : {}),
  };

  const ledgerRecord: HistoryLedgerRecord = {
    id: `${agent.id}:${replyAtIso || String(handledAtMs)}:${action}`,
    agentId: agent.id,
    workspaceId: agent.workspaceId ?? null,
    provider: agent.provider,
    kind: "report",
    action,
    handledAtMs,
    replyAtIso,
    title,
    projectKey: project.key,
    projectLabel: project.label,
    summary,
    responsePreview,
    responseText: responseText.slice(0, 16_000),
    contextText: "",
    askedPromptText: rawReportText.slice(0, 24_000),
    isBot: bot !== null,
    scheduleId,
  };

  return { metadataRecord, ledgerRecord };
}

function historyRecordsReportReply(agent: Agent, replyAtIso: string): boolean {
  const raw = agent.metadata?.[HISTORY_METADATA_KEY];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const record = raw as Record<string, unknown>;
  if (record.kind !== "report" || record.action !== "annotated") return false;
  if (!replyAtIso) return true;
  if (typeof record.replyAtIso !== "string") return false;
  if (record.replyAtIso === replyAtIso) return true;
  const recordedMs = parseMetadataIsoMs(record.replyAtIso);
  const targetMs = parseMetadataIsoMs(replyAtIso);
  return recordedMs > 0 && targetMs > 0 && Math.abs(recordedMs - targetMs) <= 1000;
}

async function settleReportSerialized(
  handle: AgentHandle,
  agent: Agent,
  input: {
    readonly action: "read" | "replied";
    readonly replyAtIso: string;
    readonly cursor?: ReportTimelineCursor;
    readonly reportTitle?: string;
    readonly reportSummary?: string;
    readonly reportText?: string;
    readonly handledAtMs?: number;
  },
  callbacks?: CardStateCallbacks,
  projectMeta?: AgentProjectMeta,
): Promise<{
  status: "replied" | "read" | "already-settled" | "open";
  readAtIso?: string;
  replyText?: string;
  replyClientMessageId?: string | null;
}> {
  const existingRead = readAgentReadAt(agent);
  const targetReplyMs = parseMetadataIsoMs(input.replyAtIso);
  const alreadyRead =
    existingRead.ms > 0 && targetReplyMs > 0 && targetReplyMs <= existingRead.ms + 1000;

  if (input.action === "read") {
    if (agent.archivedAt || alreadyRead) {
      callbacks?.onReportSettled?.(agent.id);
      return {
        status: "already-settled",
        ...(existingRead.iso ? { readAtIso: existingRead.iso } : {}),
      };
    }
    const nextReadAtIso =
      targetReplyMs > existingRead.ms
        ? input.replyAtIso
        : existingRead.iso || input.replyAtIso;
    const { metadataRecord, ledgerRecord } = buildReportHistoryRecords({
      agent: await historyAgent(agent, callbacks),
      action: "read",
      replyAtIso: input.replyAtIso,
      reportTitle: input.reportTitle,
      reportSummary: input.reportSummary,
      reportText: input.reportText,
      handledAtMs: input.handledAtMs || Date.now(),
      callbacks,
      projectMeta,
    });
    await handle.setMetadata({
      [READ_AT_METADATA_KEY]: nextReadAtIso,
      [HISTORY_METADATA_KEY]: metadataRecord,
    });
    await callbacks?.onHistoryRecorded?.(ledgerRecord);
    callbacks?.onReportSettled?.(agent.id);
    return { status: "read", readAtIso: nextReadAtIso };
  }

  // action === "replied"
  if (alreadyRead) {
    callbacks?.onReportSettled?.(agent.id);
    const reply = await firstHumanReply(handle.timeline, {
      createdAt: input.replyAtIso,
      cursor: input.cursor,
      anchorText: input.reportText,
    }).catch(() => undefined);
    if (reply || historyRecordsReportReply(agent, input.replyAtIso)) {
      return {
        status: "replied",
        ...(existingRead.iso ? { readAtIso: existingRead.iso } : {}),
        ...(reply
          ? {
              replyText: reply.text,
              replyClientMessageId: reply.clientMessageId ?? reply.messageId ?? null,
            }
          : {}),
      };
    }
    return {
      status: "already-settled",
      ...(existingRead.iso ? { readAtIso: existingRead.iso } : {}),
    };
  }

  const reply = await firstHumanReply(handle.timeline, {
    createdAt: input.replyAtIso,
    cursor: input.cursor,
    anchorText: input.reportText,
  });
  if (!reply) {
    if (agent.archivedAt) {
      callbacks?.onReportSettled?.(agent.id);
      return { status: "already-settled" };
    }
    return { status: "open" };
  }

  const nextReadAtIso =
    targetReplyMs > existingRead.ms
      ? input.replyAtIso
      : existingRead.iso || input.replyAtIso;
  const handledAtMs = parseMetadataIsoMs(reply.repliedAt) || Date.now();
  const { metadataRecord, ledgerRecord } = buildReportHistoryRecords({
    agent: await historyAgent(agent, callbacks),
    action: "annotated",
    replyAtIso: input.replyAtIso,
    reportTitle: input.reportTitle,
    reportSummary: input.reportSummary,
    reportText: input.reportText,
    responseText: reply.text,
    handledAtMs,
    callbacks,
    projectMeta,
  });
  await handle.setMetadata({
    [READ_AT_METADATA_KEY]: nextReadAtIso,
    [HISTORY_METADATA_KEY]: metadataRecord,
  });
  await callbacks?.onHistoryRecorded?.(ledgerRecord);
  callbacks?.onReportSettled?.(agent.id);
  return {
    status: "replied",
    readAtIso: nextReadAtIso,
    replyText: reply.text,
    replyClientMessageId: reply.clientMessageId ?? reply.messageId ?? null,
  };
}

export function settleReportOnServer(
  input: RpcInput<typeof settleReportRpc>,
  paseo: Paseo,
  callbacks?: CardStateCallbacks,
): Promise<{
  status: "replied" | "read" | "already-settled" | "open" | "not-found";
  readAtIso?: string;
  replyText?: string;
  replyClientMessageId?: string | null;
}> {
  return serialize(input.agentId, async () => {
    const handle = paseo.agents.ref(input.agentId);
    let snapshot: Awaited<ReturnType<AgentHandle["refresh"]>> | null;
    try {
      snapshot = await handle.refresh();
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error ?? "");
      if (/not found|unknown agent|no such agent|404/i.test(msg)) {
        return { status: "not-found" as const };
      }
      throw error;
    }
    if (!snapshot) return { status: "not-found" as const };
    return settleReportSerialized(
      handle,
      snapshot.agent,
      input,
      callbacks,
      extractProjectMeta(snapshot.project),
    );
  });
}

async function reconcileReportOnTurn(
  handle: AgentHandle,
  agent: Agent,
  callbacks?: CardStateCallbacks,
  projectMeta?: AgentProjectMeta,
): Promise<void> {
  if (agent.archivedAt || isHiddenHelperAgent(agent)) return;
  const tracked = callbacks?.getTrackedReport?.(agent.id) ?? null;
  if (tracked) {
    await settleReportSerialized(
      handle,
      agent,
      {
        action: "replied",
        replyAtIso: tracked.lastReplyAtIso,
        cursor: tracked.cursor,
        reportTitle: tracked.agentTitle,
        reportSummary: tracked.summary,
        reportText: tracked.replyText,
      },
      callbacks,
      projectMeta,
    );
    return;
  }

  const scheduleId = extractScheduleId(agent.labels);
  if (!scheduleId) return;
  if (callbacks?.isReportSchedule) {
    const eligible = await callbacks.isReportSchedule(scheduleId);
    if (!eligible) return;
  }
  const page = await handle.timeline
    .refetch({ direction: "tail", projection: "projected", limit: 30 })
    .catch(() => null);
  if (!page || page.error || page.gap || page.staleCursor || !Array.isArray(page.entries)) {
    return;
  }
  const existingRead = readAgentReadAt(agent);
  const prior = extractPriorUnreadReport(
    page.entries as unknown as Parameters<typeof extractPriorUnreadReport>[0],
    existingRead.ms,
  );
  if (!prior || isReplyOwnedByStructuredCard(agent.metadata, prior.turnId, prior.repliedAtMs)) return;
  if (parseReplyQuestions(prior.replyText) || parseReportBlocks(prior.replyText).length === 0) {
    return;
  }
  await settleReportSerialized(
    handle,
    agent,
    {
      action: "replied",
      replyAtIso: prior.repliedAtIso,
      ...(page.epoch && prior.seqStart !== undefined
        ? { cursor: { epoch: page.epoch, seq: prior.seqStart } }
        : {}),
      reportText: prior.replyText,
    },
    callbacks,
  );
}

function historyRecordsEvent(
  agent: Agent,
  kind: string,
  replyAtIso: string,
): boolean {
  const raw = agent.metadata?.[HISTORY_METADATA_KEY];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const record = raw as Record<string, unknown>;
  if (record.kind !== kind) return false;
  if (!replyAtIso || typeof record.replyAtIso !== "string") return false;
  if (record.replyAtIso === replyAtIso) return true;
  const recordedMs = parseMetadataIsoMs(record.replyAtIso);
  const targetMs = parseMetadataIsoMs(replyAtIso);
  return recordedMs > 0 && targetMs > 0 && Math.abs(recordedMs - targetMs) <= 1000;
}

function buildTextQuestionHistoryRecords(params: {
  agent: Agent;
  tracked: TextQuestionInboxItem;
  responseText: string;
  explicitAnswers?: Record<string, HistoryQuestionAnswer>;
  handledAtMs: number;
  callbacks?: CardStateCallbacks;
  projectMeta?: AgentProjectMeta;
}): {
  metadataRecord: Record<string, MetadataJsonValue>;
  ledgerRecord: HistoryLedgerRecord;
} {
  const { agent, tracked, handledAtMs, callbacks, projectMeta } = params;
  const handledAt = new Date(handledAtMs).toISOString();
  const askedAtIso = new Date(tracked.askedAt).toISOString();
  const bot = residentBot(agent);
  const project = tracked.projectKey
    ? { key: tracked.projectKey, label: tracked.projectLabel }
    : classifyBusinessProject({
        cwd: agent.cwd,
        projectName: projectMeta?.projectName,
        workspaceTitle: normalizeBotWorkspaceTitle(bot, projectMeta),
        agentTitle: tracked.agentTitle || agent.title,
        bot,
        contentPreview: tracked.replyText,
        rules: callbacks?.getProjectRules?.(),
        promptTitlePathMarkers: callbacks?.getPromptTitlePathMarkers?.(),
      });
  const title = (tracked.agentTitle || agent.title?.trim() || agent.id.slice(0, 8)).slice(0, 120);
  const firstTrackedQuestion = tracked.questions[0];
  const summary = summarizeQuestionTitle(
    firstTrackedQuestion
      ? stripQuestionNumberPrefix(firstTrackedQuestion.title, firstTrackedQuestion.number)
      : "待回复",
  );
  const responseText = params.responseText.trim();
  const responsePreview = responseText ? trimHistoryPreview(responseText) : "";
  const contextText = tracked.precedingContext.trim();
  const askedPromptText = formatQuestionSnapshotMarkdown(tracked);
  const inferred =
    params.explicitAnswers && Object.keys(params.explicitAnswers).length > 0
      ? params.explicitAnswers
      : responseText
        ? inferHistoryAnswersFromResponseText(tracked.questions, responseText)
        : undefined;
  const hasAnswers = Boolean(inferred && Object.keys(inferred).length > 0);

  const metadataRecord: Record<string, MetadataJsonValue> = {
    kind: "text-question",
    action: "answered",
    handledAt,
    replyAtIso: askedAtIso,
    title,
    projectKey: project.key,
    projectLabel: project.label,
    isBot: tracked.isBot,
    scheduleId: tracked.scheduleId,
    summary,
    questions: tracked.questions as unknown as MetadataJsonValue,
    ...(hasAnswers ? { answers: inferred as unknown as MetadataJsonValue } : {}),
    ...(contextText ? { contextText: contextText.slice(0, 2400) } : {}),
    ...(responsePreview ? { responsePreview } : {}),
    ...(responseText ? { responseText: responseText.slice(0, 4000) } : {}),
    askedPromptText,
  };

  const ledgerRecord: HistoryLedgerRecord = {
    id: `${agent.id}:${askedAtIso}:answered`,
    agentId: agent.id,
    workspaceId: agent.workspaceId ?? tracked.workspaceId ?? null,
    provider: agent.provider || tracked.provider,
    kind: "text-question",
    action: "answered",
    handledAtMs,
    replyAtIso: askedAtIso,
    title,
    projectKey: project.key,
    projectLabel: project.label,
    summary,
    responsePreview,
    responseText: responseText.slice(0, 16_000),
    contextText: contextText.slice(0, 8_000),
    askedPromptText: askedPromptText.slice(0, 16_000),
    questions: tracked.questions,
    ...(hasAnswers ? { answers: inferred } : {}),
    isBot: tracked.isBot,
    scheduleId: tracked.scheduleId,
  };

  return { metadataRecord, ledgerRecord };
}

function buildErrorRetriedHistoryRecords(params: {
  agent: Agent;
  lastError: {
    readonly message: string;
    readonly occurredAt: string;
    readonly failureKind?: FailureKind;
    readonly retrySummary?: unknown;
  };
  responseText: string;
  handledAtMs: number;
  callbacks?: CardStateCallbacks;
  projectMeta?: AgentProjectMeta;
}): {
  metadataRecord: Record<string, MetadataJsonValue>;
  ledgerRecord: HistoryLedgerRecord;
} {
  const { agent, lastError, handledAtMs, callbacks, projectMeta } = params;
  const handledAt = new Date(handledAtMs).toISOString();
  const bot = residentBot(agent);
  const scheduleId = extractScheduleId(agent.labels);
  const project = classifyBusinessProject({
    cwd: agent.cwd,
    projectName: projectMeta?.projectName,
    workspaceTitle: normalizeBotWorkspaceTitle(bot, projectMeta),
    agentTitle: agent.title,
    bot,
    rules: callbacks?.getProjectRules?.(),
    promptTitlePathMarkers: callbacks?.getPromptTitlePathMarkers?.(),
  });
  const title = (agent.title?.trim() || agent.id.slice(0, 8)).slice(0, 120);
  const summary = lastError.message.slice(0, 180);
  const responseText = params.responseText.trim();
  const responsePreview = responseText ? trimHistoryPreview(responseText) : "";
  const failureKind = resolveFailureKind({
    explicit: lastError.failureKind,
    message: lastError.message,
    retrySummary: parseErrorRetrySummary(lastError.retrySummary),
  });
  const isRateLimit = failureKind === "rate_limit";
  const askedPromptText = `${isRateLimit ? "**额度受限**" : "**执行出错**"}\n\n${lastError.message}`;

  const metadataRecord: Record<string, MetadataJsonValue> = {
    kind: "error",
    failureKind,
    action: "retried",
    handledAt,
    replyAtIso: lastError.occurredAt,
    title,
    projectKey: project.key,
    projectLabel: project.label,
    isBot: bot !== null,
    scheduleId,
    summary,
    ...(responsePreview ? { responsePreview } : {}),
    ...(responseText ? { responseText: responseText.slice(0, 4000) } : {}),
    askedPromptText: askedPromptText.slice(0, 4000),
  };

  const ledgerRecord: HistoryLedgerRecord = {
    id: `${agent.id}:${lastError.occurredAt || String(handledAtMs)}:retried`,
    agentId: agent.id,
    workspaceId: agent.workspaceId ?? null,
    provider: agent.provider,
    kind: "error",
    failureKind,
    action: "retried",
    handledAtMs,
    replyAtIso: lastError.occurredAt || null,
    title,
    projectKey: project.key,
    projectLabel: project.label,
    summary,
    responsePreview,
    responseText: responseText.slice(0, 16_000),
    contextText: "",
    askedPromptText: askedPromptText.slice(0, 16_000),
    isBot: bot !== null,
    scheduleId,
  };

  return { metadataRecord, ledgerRecord };
}

function extractNativeResolutionAnswers(
  questions: readonly ParsedQuestion[],
  resolution: PluginHookEvents["agent.permission.after"]["resolution"],
  rawInput?: unknown,
): {
  responseText: string;
  answers?: Record<string, HistoryQuestionAnswer>;
} {
  if (resolution.behavior !== "allow") {
    return { responseText: "" };
  }
  const updated =
    resolution.updatedInput &&
    typeof resolution.updatedInput === "object" &&
    !Array.isArray(resolution.updatedInput)
      ? (resolution.updatedInput as Record<string, unknown>)
      : null;
  const rawAnswers =
    updated?.answers && typeof updated.answers === "object" && !Array.isArray(updated.answers)
      ? (updated.answers as Record<string, unknown>)
      : null;
  if (!rawAnswers) return { responseText: "" };

  const parts: string[] = [];
  const structured: Record<string, HistoryQuestionAnswer> = {};
  for (let i = 0; i < questions.length; i += 1) {
    const q = questions[i]!;
    const rawTitleFromUpdated = findRawNativeQuestionTitle(updated, q.id, i);
    const rawTitleFromRequest = findRawNativeQuestionTitle(rawInput, q.id, i);
    // Prefer exact upstream raw question titles before the normalized title fallback so two
    // questions that normalize to the same text (e.g. "1. 要部署吗？" and "要部署吗？") never collide.
    const candidates = [
      rawAnswers[q.id],
      ...(rawTitleFromUpdated ? [rawAnswers[rawTitleFromUpdated]] : []),
      ...(rawTitleFromRequest ? [rawAnswers[rawTitleFromRequest]] : []),
      rawAnswers[q.title],
      rawAnswers[String(i)],
    ];
    const matchedRaw = candidates.find((v) => typeof v === "string" && v.trim().length > 0);
    if (typeof matchedRaw !== "string") continue;
    const value = matchedRaw.trim();
    parts.push(questions.length > 1 ? `${i + 1}. ${value}` : value);

    const rawOptionLabels = extractRawNativeOptionLabelsByLetter(updated, q.id, i);
    for (const [letter, rawLabel] of extractRawNativeOptionLabelsByLetter(rawInput, q.id, i)) {
      if (!rawOptionLabels.has(letter)) rawOptionLabels.set(letter, rawLabel);
    }

    const lowerValue = value.toLowerCase();
    const rawLabelMatches = q.options.filter((opt) => {
      const rawOpt = rawOptionLabels.get(opt.letter);
      return rawOpt !== undefined && rawOpt.toLowerCase() === lowerValue;
    });
    const exactLetterOrLabelMatches = q.options.filter(
      (opt) => opt.letter === value || opt.label.trim().toLowerCase() === lowerValue,
    );
    const prefixedLabelMatches = q.options.filter((opt) => {
      const strippedVal = stripOptionLetterPrefix(value, opt.letter);
      if (strippedVal === value) return false;
      return strippedVal.toLowerCase() === stripOptionLetterPrefix(opt.label, opt.letter).toLowerCase();
    });
    const uniqueCleanMatches = q.options.filter(
      (opt) => stripOptionLetterPrefix(opt.label, opt.letter).toLowerCase() === lowerValue,
    );

    const exactOpt =
      rawLabelMatches.length === 1
        ? rawLabelMatches[0]
        : exactLetterOrLabelMatches.length === 1
          ? exactLetterOrLabelMatches[0]
          : prefixedLabelMatches.length === 1
            ? prefixedLabelMatches[0]
            : uniqueCleanMatches.length === 1
              ? uniqueCleanMatches[0]
              : undefined;

    if (exactOpt) {
      structured[q.id] = { letters: [exactOpt.letter], customText: "" };
    } else {
      const parenNote = /^(.*?)\s*\(([^()]+)\)$/.exec(value);
      const rawCandidateList = parenNote ? parenNote[1]!.trim() : value;
      const rawTokens = rawCandidateList.split(/\s*,\s*/).filter(Boolean);
      const matchedRawLetters: string[] = [];
      let allRawTokensMatched = rawTokens.length > 1;
      if (allRawTokensMatched) {
        for (const tok of rawTokens) {
          const lowerTok = tok.toLowerCase();
          const matchedOpts = q.options.filter((opt) => {
            const rawOpt = rawOptionLabels.get(opt.letter);
            return rawOpt !== undefined && rawOpt.toLowerCase() === lowerTok;
          });
          if (matchedOpts.length === 1 && !matchedRawLetters.includes(matchedOpts[0]!.letter)) {
            matchedRawLetters.push(matchedOpts[0]!.letter);
          } else {
            allRawTokensMatched = false;
            break;
          }
        }
      }
      if (allRawTokensMatched && matchedRawLetters.length > 0) {
        structured[q.id] = {
          letters: matchedRawLetters,
          customText: parenNote ? parenNote[2]!.trim() : "",
        };
      } else {
        const inferred = inferHistoryAnswersFromResponseText([q], value);
        if (inferred[q.id]) {
          structured[q.id] = inferred[q.id]!;
        } else {
          structured[q.id] = { letters: [], customText: value };
        }
      }
    }
  }

  return {
    responseText: parts.join(" · "),
    ...(Object.keys(structured).length > 0 ? { answers: structured } : {}),
  };
}

const SYSTEM_PERMISSION_CANCEL_MESSAGES = new Set([
  "turn failed",
  "interrupted",
  "permission request canceled",
  "permission request cancelled",
  "permission request aborted",
  "resolved by provider",
  "session replaced after rewind",
  "removed by rewind",
  "turn canceled",
  "turn cancelled",
  "turn interrupted",
  "agent closed",
  "agent archived",
  "session closed",
  "omp closed the question.",
  "opencode no longer has this request.",
  "the user answered with a message instead of approving. their message follows.",
  "the user sent a message instead of approving.",
]);

/**
 * Paseo emits `agent.permission.after` with a synthetic `behavior: "deny"` when a turn fails,
 * is interrupted, rewound, closed, or superseded by a chat message. Those are system lifecycle
 * cancellations, never explicit user decisions.
 */
export function isSystemPermissionCancellation(
  resolution: PluginHookEvents["agent.permission.after"]["resolution"],
): boolean {
  if (resolution.behavior !== "deny") return false;
  const msg = typeof resolution.message === "string" ? resolution.message.trim().toLowerCase() : "";
  if (!msg) return false;
  return SYSTEM_PERMISSION_CANCEL_MESSAGES.has(msg);
}

export function isAutoBypassRemovalResolution(
  resolution: PluginHookEvents["agent.permission.after"]["resolution"],
): boolean {
  return (
    resolution.behavior === "allow" &&
    (resolution as { selectedActionId?: unknown }).selectedActionId ===
      SMART_ROUTER_AUTO_BYPASS_REMOVAL_ACTION_ID
  );
}

function hasParentAgent(agent: {
  readonly id: string;
  readonly parentAgentId?: string | null;
  readonly labels?: Readonly<Record<string, string>> | null;
}): boolean {
  const fromField =
    typeof agent.parentAgentId === "string" ? agent.parentAgentId.trim() : "";
  if (fromField && fromField !== agent.id) return true;
  const fromLabelRaw = agent.labels?.[PARENT_AGENT_ID_LABEL_KEY];
  const fromLabel = typeof fromLabelRaw === "string" ? fromLabelRaw.trim() : "";
  return Boolean(fromLabel && fromLabel !== agent.id);
}

export function recordResolvedPermissionHistory(
  params: {
    readonly agent: PluginHookAgent;
    readonly requestId: string;
    readonly resolution: PluginHookEvents["agent.permission.after"]["resolution"];
    readonly trackedItem?: PermissionInboxItem | NativeQuestionInboxItem | null;
    readonly rawRequest?: PluginHookPayload<"agent.permission.before">["request"] | null;
    readonly verifiedHumanActor?: boolean;
  },
  paseo: Paseo,
  callbacks?: CardStateCallbacks,
): Promise<HistoryLedgerRecord | null> {
  if (isHiddenHelperAgent(params.agent)) return Promise.resolve(null);
  const { requestId, resolution, trackedItem, rawRequest, verifiedHumanActor } = params;
  if (!trackedItem && !rawRequest) return Promise.resolve(null);
  if (isSystemPermissionCancellation(resolution)) return Promise.resolve(null);
  if (isAutoBypassRemovalResolution(resolution)) return Promise.resolve(null);
  // Parent agents can resolve descendant permissions/questions via respond_to_permission,
  // and agent.permission.after carries no actor provenance unless confirmed via Inbox RPC.
  if (!verifiedHumanActor && hasParentAgent(params.agent)) return Promise.resolve(null);

  return serialize(params.agent.id, async () => {
    const handle = paseo.agents.ref(params.agent.id);
    const refreshed = await refreshAgentContext(handle).catch(() => null);
    if (!refreshed) return null;
    const { projectMeta } = refreshed;
    const agent = trackedItem ? refreshed.agent : await historyAgent(refreshed.agent, callbacks);
    if (agent.archivedAt || isHiddenHelperAgent(agent) || (!verifiedHumanActor && hasParentAgent(agent))) {
      return null;
    }

    const isQuestion = trackedItem
      ? trackedItem.kind === "native-question"
      : rawRequest?.kind === "question";
    const action = isQuestion
      ? resolution.behavior === "allow"
        ? ("answered" as const)
        : ("dismissed" as const)
      : resolution.behavior === "allow"
        ? ("approved" as const)
        : ("denied" as const);

    const existingMeta = agent.metadata?.[HISTORY_METADATA_KEY];
    if (existingMeta && typeof existingMeta === "object" && !Array.isArray(existingMeta)) {
      const rec = existingMeta as Record<string, unknown>;
      if (rec.cardId === requestId && rec.action === action) {
        return null;
      }
    }

    const handledAtMs = Date.now();
    const handledAt = new Date(handledAtMs).toISOString();
    const bot = residentBot(agent);
    const scheduleId = trackedItem?.scheduleId ?? extractScheduleId(agent.labels);
    const project = trackedItem
      ? { key: trackedItem.projectKey, label: trackedItem.projectLabel }
      : classifyBusinessProject({
          cwd: agent.cwd,
          projectName: projectMeta.projectName,
          workspaceTitle: normalizeBotWorkspaceTitle(bot, projectMeta),
          agentTitle: agent.title,
          bot,
          rules: callbacks?.getProjectRules?.(),
          promptTitlePathMarkers: callbacks?.getPromptTitlePathMarkers?.(),
        });
    const title = (trackedItem?.agentTitle || agent.title?.trim() || agent.id.slice(0, 8)).slice(
      0,
      120,
    );

    if (isQuestion) {
      const questions =
        trackedItem?.kind === "native-question"
          ? trackedItem.questions
          : rawRequest
            ? parseNativeQuestionRequest(rawRequest)
            : [];
      const contextText = (
        trackedItem?.kind === "native-question"
          ? trackedItem.precedingContext
          : (rawRequest?.description ?? "")
      ).trim();
      const firstNativeQuestion = questions[0];
      const summary = summarizeQuestionTitle(
        firstNativeQuestion
          ? stripQuestionNumberPrefix(firstNativeQuestion.title, firstNativeQuestion.number ?? 1)
          : "原生提问",
      );
      const askedPromptText = formatQuestionSnapshotMarkdown({
        questions,
        precedingContext: contextText,
      });
      const extracted = extractNativeResolutionAnswers(
        questions,
        resolution,
        trackedItem?.kind === "native-question" ? trackedItem.rawInput : rawRequest?.input,
      );
      const responseText = extracted.responseText;
      const responsePreview = responseText ? trimHistoryPreview(responseText) : "";

      const metadataRecord: Record<string, MetadataJsonValue> = {
        kind: "native-question",
        action,
        handledAt,
        title,
        projectKey: project.key,
        projectLabel: project.label,
        isBot: trackedItem?.isBot ?? bot !== null,
        scheduleId,
        summary,
        cardId: requestId,
        ...(questions.length > 0 ? { questions: questions as unknown as MetadataJsonValue } : {}),
        ...(extracted.answers
          ? { answers: extracted.answers as unknown as MetadataJsonValue }
          : {}),
        ...(contextText ? { contextText: contextText.slice(0, 2400) } : {}),
        ...(responsePreview ? { responsePreview } : {}),
        ...(responseText ? { responseText: responseText.slice(0, 4000) } : {}),
        askedPromptText,
      };

      const ledgerRecord = normalizeHistoryLedgerRecord({
        id: `${agent.id}:${requestId}:${action}`,
        agentId: agent.id,
        workspaceId: agent.workspaceId ?? trackedItem?.workspaceId ?? null,
        provider: agent.provider,
        kind: "native-question",
        action,
        handledAtMs,
        replyAtIso: null,
        title,
        projectKey: project.key,
        projectLabel: project.label,
        summary,
        responsePreview,
        responseText: responseText.slice(0, 16_000),
        contextText: contextText.slice(0, 8_000),
        askedPromptText: askedPromptText.slice(0, 16_000),
        ...(questions.length > 0 ? { questions } : {}),
        ...(extracted.answers ? { answers: extracted.answers } : {}),
        cardId: requestId,
        isBot: trackedItem?.isBot ?? bot !== null,
        scheduleId,
      });

      await handle.setMetadata({ [HISTORY_METADATA_KEY]: metadataRecord }).catch(() => {});
      await Promise.resolve(callbacks?.onHistoryRecorded?.(ledgerRecord)).catch(() => {});
      return ledgerRecord;
    }

    const rawInput =
      trackedItem?.kind === "permission"
        ? trackedItem.rawInput
        : rawRequest?.input && typeof rawRequest.input === "object" && !Array.isArray(rawRequest.input)
          ? (rawRequest.input as Record<string, unknown>)
          : {};
    const requestTitle =
      trackedItem?.kind === "permission"
        ? trackedItem.requestTitle
        : rawRequest
          ? formatPermissionDisplayTitle(rawRequest as PermissionTitleLike)
          : "权限审批";
    const description =
      trackedItem?.kind === "permission"
        ? trackedItem.description
        : (rawRequest?.description?.trim() ?? "");
    const inputPreview =
      trackedItem?.kind === "permission"
        ? trackedItem.inputPreview
        : formatPermissionInputPreview(requestTitle, rawInput);
    const lines = [`**待审批：${requestTitle}**`];
    if (description) lines.push(description);
    if (inputPreview) lines.push(`\`\`\`\n${inputPreview}\n\`\`\``);
    const askedPromptText = lines.join("\n\n");
    const denyMessage =
      resolution.behavior === "deny" && typeof resolution.message === "string"
        ? resolution.message.trim()
        : "";
    const responseText =
      resolution.behavior === "allow"
        ? `允许 · ${requestTitle}`
        : `拒绝 · ${denyMessage || requestTitle}`;
    const responsePreview = trimHistoryPreview(responseText);

    const metadataRecord: Record<string, MetadataJsonValue> = {
      kind: "permission",
      action,
      handledAt,
      title,
      projectKey: project.key,
      projectLabel: project.label,
      isBot: trackedItem?.isBot ?? bot !== null,
      scheduleId,
      summary: requestTitle,
      cardId: requestId,
      responsePreview,
      responseText: responseText.slice(0, 4000),
      askedPromptText: askedPromptText.slice(0, 4000),
    };

    const ledgerRecord = normalizeHistoryLedgerRecord({
      id: `${agent.id}:${requestId}:${action}`,
      agentId: agent.id,
      workspaceId: agent.workspaceId ?? trackedItem?.workspaceId ?? null,
      provider: agent.provider,
      kind: "permission",
      action,
      handledAtMs,
      replyAtIso: null,
      title,
      projectKey: project.key,
      projectLabel: project.label,
      summary: requestTitle,
      responsePreview,
      responseText: responseText.slice(0, 16_000),
      contextText: "",
      askedPromptText: askedPromptText.slice(0, 16_000),
      cardId: requestId,
      isBot: trackedItem?.isBot ?? bot !== null,
      scheduleId,
    });

    await handle.setMetadata({ [HISTORY_METADATA_KEY]: metadataRecord }).catch(() => {});
    await Promise.resolve(callbacks?.onHistoryRecorded?.(ledgerRecord)).catch(() => {});
    return ledgerRecord;
  });
}

async function reconcileTextQuestionOnTurn(
  handle: AgentHandle,
  agent: Agent,
  callbacks?: CardStateCallbacks,
  projectMeta?: AgentProjectMeta,
): Promise<boolean> {
  if (agent.archivedAt || isHiddenHelperAgent(agent)) return false;
  const tracked = callbacks?.getTrackedTextQuestion?.(agent.id) ?? null;
  if (!tracked) return false;
  // While an async outbox answer is active for this question, let exact-messageId settlement own history.
  if (await callbacks?.outbox?.hasActiveForTextQuestion(agent.id, tracked.fingerprint)) {
    return false;
  }
  const askedAtIso = new Date(tracked.askedAt).toISOString();
  const reply = await firstHumanReply(handle.timeline, {
    createdAt: askedAtIso,
    ...(tracked.cursor ? { cursor: tracked.cursor } : {}),
    anchorText: tracked.replyText,
  });
  if (!reply) return false;

  if (!historyRecordsEvent(agent, "text-question", askedAtIso)) {
    const handledAtMs = parseMetadataIsoMs(reply.repliedAt) || Date.now();
    const { metadataRecord, ledgerRecord } = buildTextQuestionHistoryRecords({
      agent,
      tracked,
      responseText: reply.text,
      handledAtMs,
      callbacks,
      projectMeta,
    });
    await handle.setMetadata({ [HISTORY_METADATA_KEY]: metadataRecord }).catch(() => {});
    await Promise.resolve(callbacks?.onHistoryRecorded?.(ledgerRecord)).catch(() => {});
  }
  callbacks?.onTextQuestionSettled?.(agent.id, tracked.fingerprint);
  return true;
}

export function reconcileTurn(
  paseo: Paseo,
  eventAgent: PluginHookAgent,
  turnId: string | null,
  finished: boolean,
  outcomeKind?: string,
  callbacks?: CardStateCallbacks,
) {
  if (isHiddenHelperAgent(eventAgent)) return;
  const maybeReport = Boolean(
    callbacks?.getTrackedReport?.(eventAgent.id) || callbacks?.isMaybeReportAgent?.(eventAgent.id),
  );
  const hasPendingCardMetadata = Boolean(
    eventAgent.metadata?.[PENDING_CARDS_METADATA_KEY] ||
      eventAgent.metadata?.[PENDING_CARD_METADATA_KEY],
  );
  const hasTrackedTextQuestion = Boolean(callbacks?.getTrackedTextQuestion?.(eventAgent.id));
  const hasTrackedError = Boolean(callbacks?.getTrackedError?.(eventAgent.id));
  if (
    !finished &&
    !hasPendingCardMetadata &&
    !eventAgent.metadata?.[LAST_ERROR_METADATA_KEY] &&
    !maybeReport &&
    !hasTrackedTextQuestion &&
    !hasTrackedError
  )
    return;
  return serialize(eventAgent.id, async () => {
    const handle = paseo.agents.ref(eventAgent.id);
    const { agent, projectMeta } = await refreshAgentContext(handle);
    const lastError = parseLastErrorMetadata(agent.metadata?.[LAST_ERROR_METADATA_KEY]);
    const trackedError = callbacks?.getTrackedError?.(eventAgent.id) ?? null;
    const activeError = lastError
      ? {
          source: "stored" as const,
          message: lastError.message,
          occurredAt: lastError.occurredAt,
          turnId: lastError.turnId,
        }
      : trackedError
        ? {
            source: "tracked" as const,
            message: trackedError.errorMessage,
            occurredAt:
              trackedError.occurredAtIso ||
              (trackedError.askedAt > 0 ? new Date(trackedError.askedAt).toISOString() : ""),
            turnId: trackedError.turnId,
          }
        : null;
    const compactionTurn = activeError ? await isCurrentCompactionTurn(handle, turnId) : false;
    if (activeError && !compactionTurn) {
      const occurredMs = Date.parse(activeError.occurredAt);
      let humanReplyForError: HumanReply | undefined;
      let replyLookupFailed = false;
      if (Number.isFinite(occurredMs) && occurredMs > 0) {
        try {
          humanReplyForError = await firstUserReply(handle, {
            createdAt: activeError.occurredAt,
          });
        } catch {
          replyLookupFailed = true;
        }
      }
      const turnRecovered =
        shouldClearStoredErrorOnTurn({
          storedTurnId: activeError.turnId,
          turnId,
          finished,
          outcomeKind,
        }) ||
        (finished &&
          outcomeKind === "completed" &&
          (!turnId || !activeError.turnId) &&
          Number.isFinite(occurredMs) &&
          occurredMs > 0 &&
          (await hasLaterRecoveredReply(handle, {
            turnId: activeError.turnId,
            occurredAt: activeError.occurredAt,
          })));
      // If timeline lookup transiently failed while the turn is only starting (not yet finished),
      // keep stored error metadata intact so the next finished turn can still capture the user's
      // reply into Decision History instead of wiping metadata silently.
      const shouldClear =
        Boolean(humanReplyForError) || (turnRecovered && (!replyLookupFailed || finished));
      if (shouldClear) {
        const patch: Record<string, MetadataJsonValue> = {};
        if (lastError) {
          patch[LAST_ERROR_METADATA_KEY] = null;
        }
        let retriedLedger: HistoryLedgerRecord | null = null;
        if (
          humanReplyForError &&
          !historyRecordsEvent(agent, "error", activeError.occurredAt)
        ) {
          const built = buildErrorRetriedHistoryRecords({
            agent: await historyAgent(agent, callbacks),
            lastError: {
              message: activeError.message,
              occurredAt: activeError.occurredAt,
              failureKind: lastError?.failureKind ?? trackedError?.failureKind,
              retrySummary: lastError?.retrySummary ?? trackedError?.retrySummary,
            },
            responseText: humanReplyForError.text,
            handledAtMs: parseMetadataIsoMs(humanReplyForError.repliedAt) || Date.now(),
            callbacks,
            projectMeta,
          });
          patch[HISTORY_METADATA_KEY] = built.metadataRecord;
          retriedLedger = built.ledgerRecord;
        }
        if (Object.keys(patch).length > 0) {
          await handle.setMetadata(patch);
        }
        if (retriedLedger) {
          await Promise.resolve(callbacks?.onHistoryRecorded?.(retriedLedger)).catch(() => {});
        }
        callbacks?.onErrorCleared?.(agent.id);
      }
    }
    try {
      await reconcilePendingCardsList(handle, agent, {
        eventTurnId: turnId,
        finished,
        callbacks,
        projectMeta,
      });
    } catch (error) {
      console.warn(
        "Ask Inbox card turn reconciliation failed:",
        agent.id,
        error instanceof Error ? error.message : String(error),
      );
    }
    if (finished) {
      await reconcileSettledCards(handle, callbacks);
      await scheduleFindPlaces(handle, callbacks, turnId);
    }
    if (!hasTrackedTextQuestion && !maybeReport && !extractScheduleId(agent.labels)) return;
    const tracked = callbacks?.getTrackedTextQuestion?.(agent.id);
    if (!(await isUserFacingReply(paseo, agent, { tracked }))) return;
    if (await reconcileTextQuestionOnTurn(handle, agent, callbacks, projectMeta)) {
      return;
    }
    await reconcileReportOnTurn(handle, agent, callbacks, projectMeta);
  });
}

async function hasLaterRecoveredReply(
  handle: AgentHandle,
  lastError: { readonly turnId: string | null; readonly occurredAt: string },
): Promise<boolean> {
  const occurredMs = Date.parse(lastError.occurredAt);
  if (!Number.isFinite(occurredMs) || occurredMs <= 0) return false;
  const page = await handle.timeline.refetch({
    direction: "tail",
    projection: "projected",
    limit: 20,
  });
  if (page.error) return false;
  const compactionTurns = collectCompactionTurnIds(page.entries);
  return page.entries.some((row) => {
    if (row.turnId && compactionTurns.has(row.turnId)) return false;
    if (row.item.type !== "assistant_message") return false;
    if (row.item.text.trim().startsWith("[System Error]")) return false;
    if (lastError.turnId && row.turnId === lastError.turnId) return false;
    const rowMs = Date.parse(row.timestamp);
    return Number.isFinite(rowMs) && rowMs > occurredMs;
  });
}

export async function restorePendingCards(paseo: Paseo, callbacks?: CardStateCallbacks) {
  let cursor: string | undefined;
  let failed = 0;
  do {
    const result = await paseo.agents.list({
      includeBackground: true,
      page: { limit: 200, cursor },
    });
    for (const { agent: snapshot } of result.entries) {
      const hasStoredCard = hasRawPendingCardMetadata(snapshot);
      const hasStoredError = Boolean(
        parseLastErrorMetadata(snapshot.metadata?.[LAST_ERROR_METADATA_KEY]),
      );
      const hasWaitingCard = Boolean(snapshot.metadata?.[UNPUBLISHED_CARDS_METADATA_KEY]);
      if ((!hasStoredCard && !hasStoredError && !hasWaitingCard) || snapshot.archivedAt || isHiddenHelperAgent(snapshot))
        continue;
      try {
        await serialize(snapshot.id, async () => {
          const handle = paseo.agents.ref(snapshot.id);
          const { agent, projectMeta } = await refreshAgentContext(handle);
          if (agent.archivedAt || isHiddenHelperAgent(agent)) return;
          const lastError = parseLastErrorMetadata(agent.metadata?.[LAST_ERROR_METADATA_KEY]);
          if (
            lastError &&
            agent.status !== "error" &&
            agent.attentionReason !== "error" &&
            (agent.status === "running" ||
              agent.status === "initializing" ||
              (agent.attentionReason === "finished" &&
                Date.parse(agent.attentionTimestamp ?? "") > Date.parse(lastError.occurredAt)) ||
              (await hasLaterRecoveredReply(handle, lastError)) ||
              (await firstUserReply(handle, { createdAt: lastError.occurredAt })))
          ) {
            await handle.setMetadata({ [LAST_ERROR_METADATA_KEY]: null });
            callbacks?.onErrorCleared?.(agent.id);
          }
          await reconcilePendingCardsList(handle, agent, {
            eventTurnId: null,
            finished: false,
            callbacks,
            projectMeta,
          });
          await reconcileSettledCards(handle, callbacks);
          await scheduleFindPlaces(handle, callbacks);
        });
      } catch (error) {
        failed++;
        console.warn(
          "Ask Inbox could not restore agent",
          snapshot.id,
          error instanceof Error ? error.message : "restore failed",
        );
      }
    }
    cursor = result.pageInfo.hasMore ? (result.pageInfo.nextCursor ?? undefined) : undefined;
  } while (cursor);
  return { failed };
}

export function clearPendingCardsOnArchive(
  paseo: Paseo,
  agentId: string,
  callbacks?: CardStateCallbacks,
  options?: {
    readonly archivedAt?: string | null;
    readonly workspaceId?: string | null;
  },
): Promise<boolean> {
  return serialize(agentId, async () => {
    const handle = paseo.agents.ref(agentId);
    const snapshot = await handle.refresh();
    const agent = snapshot?.agent;
    if (!agent) return false;

    let archiveCutoffIso: string | null = agent.archivedAt ?? null;
    if (!archiveCutoffIso) {
      if (!options?.workspaceId) {
        // Delayed archive event arrived after the agent was unarchived: never wipe live cards.
        return false;
      }
      const ws = await paseo.workspaces
        ?.ref(options.workspaceId)
        .refresh()
        .catch(() => undefined);
      const workspaceStillArchived = ws === null || Boolean(ws && ws.archivingAt);
      if (!workspaceStillArchived) {
        return false;
      }
      archiveCutoffIso = options.archivedAt ?? null;
    }

    const meta = agent.metadata;
    const hadAny = Boolean(
      meta?.[PENDING_CARDS_METADATA_KEY] ||
        meta?.[PENDING_CARD_METADATA_KEY] ||
        meta?.[DISMISSED_CARDS_METADATA_KEY] ||
        meta?.[DISMISSED_CARD_METADATA_KEY],
    );
    if (!hadAny) return true;

    const archiveCutoffMs = parseMetadataTimestampMs(archiveCutoffIso ?? options?.archivedAt);
    const pendingBefore = storedPendingCards(agent);
    const dismissedBefore = storedDismissedCards(agent);
    const isCoveredByArchive = (card: PendingCard) => {
      if (archiveCutoffMs <= 0) return true;
      const createdMs = parseMetadataTimestampMs(card.createdAt);
      return createdMs <= 0 || createdMs <= archiveCutoffMs;
    };

    const clearedPending = pendingBefore.filter(isCoveredByArchive);
    const remainingPending = pendingBefore.filter((card) => !isCoveredByArchive(card));
    const clearedDismissed = dismissedBefore.filter(isCoveredByArchive);
    const remainingDismissed = dismissedBefore.filter((card) => !isCoveredByArchive(card));

    if (
      clearedPending.length === 0 &&
      clearedDismissed.length === 0 &&
      pendingBefore.length + dismissedBefore.length > 0
    ) {
      return false;
    }

    await handle.setMetadata({
      ...buildPendingCardsPatch(remainingPending),
      ...buildDismissedCardsPatch(remainingDismissed),
      ...buildStructuredCardTurnsPatch(meta, [...clearedPending, ...clearedDismissed]),
    });

    for (const card of clearedPending) {
      callbacks?.onCardSettled?.(agentId, card.cardId, "dismissed");
    }
    return true;
  });
}

const MAX_ARCHIVE_SCAN_PAGES = 100;

export async function clearPendingCardsForWorkspaceOnArchive(
  paseo: Paseo,
  workspaceId: string,
  callbacks?: CardStateCallbacks,
  options?: { readonly archivedAt?: string | null },
): Promise<void> {
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  for (let pageIndex = 0; pageIndex < MAX_ARCHIVE_SCAN_PAGES; pageIndex += 1) {
    const result = await paseo.agents
      .list({
        includeBackground: true,
        filter: { includeArchived: true, workspaceId },
        page: { limit: 200, ...(cursor ? { cursor } : {}) },
      })
      .catch(() => null);
    if (!result) break;
    for (const { agent } of result.entries) {
      if (agent.workspaceId !== workspaceId) continue;
      const meta = agent.metadata;
      if (
        meta?.[PENDING_CARDS_METADATA_KEY] ||
        meta?.[PENDING_CARD_METADATA_KEY] ||
        meta?.[DISMISSED_CARDS_METADATA_KEY] ||
        meta?.[DISMISSED_CARD_METADATA_KEY]
      ) {
        await clearPendingCardsOnArchive(paseo, agent.id, callbacks, {
          archivedAt: agent.archivedAt ?? options?.archivedAt ?? null,
          workspaceId,
        }).catch(() => {});
      }
    }
    const nextCursor = result.pageInfo.hasMore ? (result.pageInfo.nextCursor ?? undefined) : undefined;
    if (!nextCursor || seenCursors.has(nextCursor)) break;
    seenCursors.add(nextCursor);
    cursor = nextCursor;
  }
}

export async function actOnAskCard(
  input: RpcInput<typeof actOnAskCardRpc>,
  paseo: Paseo,
  callbacks?: CardStateCallbacks,
) {
  let spinOffKeyToKick: string | null = null;
  const result = await serialize(input.agentId, async (settleAfterReply) => {
    const handle = paseo.agents.ref(input.agentId);
    const { agent: snapshot, projectMeta } = await refreshAgentContext(handle);
    if (snapshot.id !== input.agentId) throw new Error("会话已变更，请刷新收件箱");
    if (snapshot.archivedAt || isHiddenHelperAgent(snapshot)) throw new Error("此会话当前无法处理回复");
    const { agent, cards } = await reconcilePendingCardsList(handle, snapshot, {
      eventTurnId: null, finished: false, beforeAction: true, callbacks, projectMeta,
    });

    if (input.action === "reopen") {
      const dismissedList = storedDismissedCards(agent);
      if (dismissedList.length === 0) return { status: "stale" as const };
      const hasMultiCardDismissedSchema = Array.isArray(
        agent.metadata?.[DISMISSED_CARDS_METADATA_KEY],
      );
      let dismissed: PendingCard | undefined;
      if (input.cardId) {
        dismissed = dismissedList.find((candidate) => candidate.cardId === input.cardId);
      } else if (!hasMultiCardDismissedSchema && dismissedList.length === 1) {
        dismissed = dismissedList[0];
      } else {
        return { status: "stale" as const };
      }
      if (!dismissed) return { status: "stale" as const };
      if (cards.some(candidate => candidate.cardId === dismissed.cardId)) return { status: "stale" as const };

      const remainingDismissed = dismissedList.filter(
        (candidate) => candidate.cardId !== dismissed!.cardId,
      );
      const lateSubmission = await findExplicitCardSubmission(handle, dismissed);
      if (lateSubmission !== undefined) {
        const answer = stripCardAnchorPrefix(lateSubmission);
        const settledAt = new Date().toISOString();
        const inferredAnswers = answer
          ? inferHistoryAnswersFromResponseText(dismissed.questions, answer)
          : undefined;
        const resolvedAnswers =
          inferredAnswers && Object.keys(inferredAnswers).length > 0 ? inferredAnswers : undefined;
        const settled = buildSettledCard(dismissed, {
          status: "answered",
          settledAt,
          answer,
          answers: resolvedAnswers,
        });
        const built = buildCardHistoryRecords(
          await historyAgent(agent, callbacks),
          dismissed,
          "answered",
          settledAt,
          answer,
          resolvedAnswers,
          callbacks,
          projectMeta,
        );
        const patch: Record<string, MetadataJsonValue> = {
          ...buildDismissedCardsPatch(remainingDismissed),
          ...buildStructuredCardTurnsPatch(agent.metadata, [dismissed, ...remainingDismissed]),
          [HISTORY_METADATA_KEY]: built.metadataRecord,
        };
        if (callbacks?.settledCards && !(await saveCards(callbacks.settledCards, agent.id, [settled]))) {
          const waiting = agent.metadata?.[UNPUBLISHED_CARDS_METADATA_KEY];
          patch[UNPUBLISHED_CARDS_METADATA_KEY] = [
            ...(Array.isArray(waiting) ? waiting : []),
            JSON.parse(JSON.stringify(settled)),
          ];
        }
        await handle.setMetadata(patch);
        await Promise.resolve(
          callbacks?.onHistoryDismissedReopened?.(agent.id, dismissed.cardId),
        ).catch(() => {});
        await Promise.resolve(callbacks?.onHistoryRecorded?.(built.ledgerRecord)).catch(() => {
          console.warn("Ask Inbox could not append decision history. The latest decision remains in agent metadata.", agent.id);
        });
        callbacks?.onCardSettled?.(agent.id, dismissed.cardId, "answered");
        await scheduleFindPlaces(handle, callbacks);
        return { status: "stale" as const };
      }
      if (cards.length >= MAX_PENDING_CARDS) {
        throw new Error(
          `当前会话未答卡片已达 ${MAX_PENDING_CARDS} 张上限，请先处理或忽略旧卡片后再恢复`,
        );
      }
      const { awaitingTurnEnd: _cleared, spinOffDispatch: _clearedSpinOff, ...reopenBase } = dismissed;
      const restored: PendingCard = {
        ...reopenBase,
        status: "pending",
        reopenedAt: new Date().toISOString(),
      };
      const nextCards = sortPendingCardsChronologically([...cards, restored]);
      const patch: Record<string, MetadataJsonValue> = {
        ...buildPendingCardsPatch(nextCards),
        ...buildDismissedCardsPatch(remainingDismissed),
        ...buildStructuredCardTurnsPatch(agent.metadata, nextCards),
      };
      const latestHistory = agent.metadata?.[HISTORY_METADATA_KEY];
      if (
        latestHistory &&
        typeof latestHistory === "object" &&
        !Array.isArray(latestHistory) &&
        (latestHistory as Record<string, unknown>).cardId === dismissed.cardId &&
        (latestHistory as Record<string, unknown>).action === "dismissed"
      ) {
        patch[HISTORY_METADATA_KEY] = null;
      }
      await handle.setMetadata(patch);
      await callbacks?.settledCards?.remove(agent.id, [dismissed.cardId]);
      await Promise.resolve(
        callbacks?.onHistoryDismissedReopened?.(agent.id, dismissed.cardId),
      ).catch(() => {});
      await scheduleFindPlaces(handle, callbacks);
      return { status: "reopened" as const };
    }

    const card = cards.find((candidate) => candidate.cardId === input.cardId);
    if (!card) return { status: "stale" as const };
    if (input.openedAt && input.openedAt !== cardOpenedAt(card)) {
      const reason = "这张卡刚被重新打开，请核对后再试";
      throw new Error(input.action === "answer" ? `${ASK_INBOX_SEND_REJECTED} ${reason}` : reason);
    }
    if (input.action === "dismiss" && hasSubmission(card) && !input.openedAt) {
      throw new Error("请刷新收件箱后再忽略");
    }
    let needsAnchor = cards.length > 1;
    const existingSubmission = await findExplicitCardSubmission(
      handle,
      card,
      (page) => {
        needsAnchor ||= hasLaterConversationActivity(page, agent, card);
      },
      { requireQueueForAbsence: input.action === "dismiss" && hasSubmission(card) },
    );
    const acceptAnswer = async (submittedCard: PendingCard, answer: string, settled?: AskCardData) => {
      if (callbacks?.allowBackgroundService === false) {
        try {
          await settleCard(handle, agent, cards, submittedCard, "answered", {
            answer,
            callbacks,
            explicitAnswers: submittedCard.submissionAnswers,
            projectMeta,
            settled,
          });
          await findPlaces(handle, callbacks);
        } catch {
          console.warn("Ask Inbox could not settle an accepted answer. Reconcile it from the queue or timeline.", agent.id);
        }
        return;
      }
      const settleHandle = callbacks?.backgroundPaseo?.agents.ref(agent.id) ?? handle;
      settleAfterReply(settleCard(settleHandle, agent, cards, submittedCard, "answered", {
        answer,
        callbacks,
        explicitAnswers: submittedCard.submissionAnswers,
        projectMeta,
        settled,
      }).then(() => { void findPlaces(settleHandle, callbacks); }));
    };

    if (existingSubmission !== undefined) {
      const recoveredCard = await attachRecoveredQuestionFeedback(agent.id, card, {
        callbacks,
        fallbackFeedback: input.action === "answer" ? input.questionFeedback : undefined,
        fallbackOpId: input.action === "answer" ? input.feedbackOpId : undefined,
      });
      await acceptAnswer(
        recoveredCard,
        card.submissionDisplayText ?? stripCardAnchorPrefix(existingSubmission),
      );
      return { status: "stale" as const };
    }

    if (input.action === "dismiss") {
      if (callbacks?.outbox) {
        const activeEntry = await callbacks.outbox.findActiveCardEntry(
          agent.id,
          card.cardId,
          cardOpenedAt(card),
        );
        if (activeEntry) {
          throw new Error(
            activeEntry.deliveryState === "uncertain"
              ? "该卡片回执待确认，请先核对、确认重发或退回后再操作"
              : "该卡片正在投递中，请等待结果后再操作",
          );
        }
        if (await callbacks.outbox.hasActiveForCard(agent.id, card.cardId)) {
          throw new Error("该卡片正在投递中，请等待结果后再操作");
        }
      }
      if (hasSubmission(card)) {
        let alreadySettled: AskCardData[];
        try {
          alreadySettled = await savedCards(agent, callbacks);
        } catch {
          throw unknownReceipt();
        }
        const answered = alreadySettled.find(
          (candidate) =>
            candidate.cardId === card.cardId &&
            candidate.status === "answered" &&
            !isProvisionalSettledCard(candidate) &&
            cardOpenedAt(candidate) === cardOpenedAt(card),
        );
        if (answered) {
          const recoveredCard = await attachRecoveredQuestionFeedback(agent.id, card, {
            callbacks,
            settledAt: answered.answeredAt,
          });
          await settleCard(handle, agent, cards, recoveredCard, "answered", {
            answer: answered.answeredText ?? card.submissionDisplayText ?? "",
            callbacks,
            explicitAnswers: answered.answers ?? card.submissionAnswers,
            projectMeta,
            settled: recoveredCard.questionFeedback
              ? { ...answered, questionFeedback: recoveredCard.questionFeedback }
              : answered,
          });
          await scheduleFindPlaces(handle, callbacks);
          return { status: "stale" as const };
        }
      }
      await settleCard(handle, agent, cards, card, "dismissed", { callbacks, projectMeta });
      await scheduleFindPlaces(handle, callbacks);
      return { status: "dismissed" as const };
    }

    const answer = input.answerText.trim();
    if (!answer) throw new Error("请先选择选项或输入回复内容");
    if (input.questionFeedback) {
      const validIds = new Set(card.questions.map((q) => q.id));
      for (const qId of Object.keys(input.questionFeedback)) {
        if (!validIds.has(qId)) {
          throw new Error(`${ASK_INBOX_SEND_REJECTED} 标注题目不在当前问题卡内`);
        }
      }
    }

    const outbox =
      callbacks?.allowBackgroundService === false || callbacks?.useAsyncOutbox === false
        ? undefined
        : callbacks?.outbox;
    const hasRequestedFeedback = Boolean(
      (input.questionFeedback && Object.keys(input.questionFeedback).length > 0) ||
        input.decisionFeedback,
    );
    const shouldDispatchSpinOff = Boolean(input.dispatchSpinOff && card.spinOffTopic);
    const shouldUseAsyncOutbox = Boolean(outbox) && input.asyncDelivery === true;

    if (outbox) {
      const activeEntry = await outbox.findActiveCardEntry(agent.id, card.cardId, cardOpenedAt(card));
      if (activeEntry) {
        if (activeEntry.deliveryState === "uncertain") {
          throw unknownReceipt();
        }
        if (
          dedupeAnswerDisplayPrefixes(activeEntry.answerText) ===
            dedupeAnswerDisplayPrefixes(answer) &&
          Boolean(activeEntry.dispatchSpinOff) === shouldDispatchSpinOff
        ) {
          const entryHasFeedback = Boolean(
            (activeEntry.questionFeedback && Object.keys(activeEntry.questionFeedback).length > 0) ||
              activeEntry.decisionFeedback,
          );
          return {
            status: "answered" as const,
            openedAt: activeEntry.openedAt,
            settledAt: activeEntry.settledAt,
            deliveryStatus: activeEntry.deliveryState === "delivered" ? ("delivered" as const) : ("queued" as const),
            attemptId: activeEntry.id,
            deliveryRevision: activeEntry.revision,
            ...(entryHasFeedback ? { feedbackStatus: "pending" as const } : {}),
            ...(activeEntry.dispatchSpinOff ? { spinOffStatus: "pending" as const } : {}),
          };
        }
        throw new Error(`${ASK_INBOX_SEND_REJECTED} 已有另一份回复正在投递，请稍候`);
      }
    }

    if (card.submission) {
      const recorded = card.submissionDisplayText ?? stripCardAnchorPrefix(card.submission);
      if (dedupeAnswerDisplayPrefixes(recorded) !== dedupeAnswerDisplayPrefixes(answer)) {
        throw new Error("已有另一份回复等待确认，请刷新");
      }
      if (!handle.queue?.list || recorded === answer || dedupeAnswerDisplayPrefixes(recorded) !== answer) {
        throw unknownReceipt();
      }
      needsAnchor ||= stripCardAnchorPrefix(card.submission) !== card.submission;
    } else if (hasSubmission(card)) {
      throw unknownReceipt();
    }

    // Legacy restore replays the wire-text 'submission' field. Retain only the answer for recovery.
    const {
      submission: _legacy,
      deliveryError: _prevError,
      deliveryFailedAt: _prevFailedAt,
      deliveryAttemptId: _prevAttemptId,
      deliveryRevision: _prevRevision,
      ...original
    } = card;
    const answers = input.answers ?? card.submissionAnswers;
    const effectiveFeedbackOpId = input.feedbackOpId ?? `answer:${card.cardId}:${cardOpenedAt(card)}`;
    const withCard = (next: PendingCard) =>
      buildPendingCardsPatch(
        cards.map(candidate => candidate.cardId === card.cardId ? next : candidate),
      );
    const pending: PendingCard = {
      ...original,
      submissionDisplayText: answer,
      ...(answers ? { submissionAnswers: answers } : {}),
      ...(input.questionFeedback && Object.keys(input.questionFeedback).length > 0
        ? {
            submissionQuestionFeedback: input.questionFeedback,
            submissionFeedbackOpId: effectiveFeedbackOpId,
          }
        : {}),
    };
    const outgoingText = formatCardAnswerWithAnchor(card, answer, needsAnchor);

    if (shouldUseAsyncOutbox && outbox) {
      if (callbacks?.isWorkspaceArchiving?.(agent.workspaceId)) {
        throw new Error(`${ASK_INBOX_SEND_REJECTED} 该工作区正在归档，暂无法发送回复`);
      }
      const settledAt = new Date().toISOString();
      const openedAt = cardOpenedAt(pending);
      // Persist durable outbox intent FIRST so recovery has one authoritative source of truth.
      const { entry } = await outbox.enqueueStructuredCard({
        agentId: agent.id,
        workspaceId: agent.workspaceId ?? null,
        cardId: pending.cardId,
        openedAt,
        messageId: sendId(pending),
        outgoingText,
        answerText: answer,
        ...(answers ? { answers } : {}),
        ...(input.questionFeedback && Object.keys(input.questionFeedback).length > 0
          ? { questionFeedback: input.questionFeedback }
          : {}),
        ...(input.decisionFeedback ? { decisionFeedback: input.decisionFeedback } : {}),
        ...(hasRequestedFeedback ? { feedbackOpId: effectiveFeedbackOpId } : {}),
        ...(input.draftPayload ? { draftPayload: input.draftPayload } : {}),
        ...(shouldDispatchSpinOff ? { dispatchSpinOff: true, spinOffTopic: pending.spinOffTopic } : {}),
        settledAt,
      });

      await handle.setMetadata(withCard(pending)).catch(() => {});

      const provisionalSettled: AskCardData = {
        ...buildSettledCard(pending, {
          status: "answered",
          settledAt,
          answer,
          answers,
          ...(shouldDispatchSpinOff ? { spinOffDispatch: { status: "pending" } } : {}),
        }),
        deliveryStatus: "delivering",
        deliveryAttemptId: entry.id,
        deliveryRevision: entry.revision,
      };
      await callbacks?.settledCards?.record(agent.id, [provisionalSettled]).catch(() => {});
      try {
        callbacks?.onCardAccepted?.(agent.id, pending.cardId);
      } catch {
        console.warn("Ask Inbox could not hide an accepted card. Refresh the inbox.", agent.id);
      }
      outbox.kick(agent.id, callbacks?.backgroundPaseo ?? paseo);
      return {
        status: "answered" as const,
        openedAt,
        settledAt,
        deliveryStatus: "queued" as const,
        attemptId: entry.id,
        deliveryRevision: entry.revision,
        ...(hasRequestedFeedback ? { feedbackStatus: "pending" as const } : {}),
        ...(shouldDispatchSpinOff ? { spinOffStatus: "pending" as const } : {}),
      };
    }

    try {
      await handle.setMetadata(withCard(pending));
    } catch {
      // The write may have landed. Only allow immediate retry when rollback is confirmed clean.
      const rolledBack = await rollbackPendingSubmission(handle, card, withCard);
      if (!rolledBack) throw unknownReceipt();
      throw new Error(`${ASK_INBOX_SEND_REJECTED} 回复未发出，请重试`);
    }
    try {
      await handle.send(outgoingText, { messageId: sendId(card), activeTurnBehavior: "queue" });
    } catch (error) {
      const reason = sendRejectionReason(error, agent.id);
      if (!reason) throw unknownReceipt();
      // A host can report failure while flushing an already admitted message.
      const received = await findExplicitCardSubmission(handle, pending, undefined, {
        requireQueueForAbsence: true,
      });
      if (received !== undefined || !(await rollbackPendingSubmission(handle, card, withCard))) {
        throw unknownReceipt();
      }
      throw new Error(`${ASK_INBOX_SEND_REJECTED} ${reason}`);
    }

    const settledAt = new Date().toISOString();
    const openedAt = cardOpenedAt(pending);
    let feedbackSaved: boolean | undefined;
    let feedbackVersion: number | undefined;
    let appliedFeedback: AskCardData["decisionFeedback"];
    let appliedQuestionFeedback: QuestionFeedbackMap | undefined;
    if (input.questionFeedback && Object.keys(input.questionFeedback).length > 0) {
      const batchOutcome = await commitQuestionFeedbackForCard(
        agent.id,
        pending,
        input.questionFeedback,
        effectiveFeedbackOpId,
        settledAt,
        answers,
        callbacks,
      );
      feedbackSaved = batchOutcome.saved;
      appliedQuestionFeedback = batchOutcome.map;
    }
    if (input.decisionFeedback && callbacks?.setDecisionFeedback) {
      // Legacy scalar client path: process independently even when questionFeedback is also supplied.
      let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
      const fbWrite = callbacks
        .setDecisionFeedback({
          agentId: agent.id,
          cardId: pending.cardId,
          ledgerEntryId: `${agent.id}:${pending.cardId}:answered`,
          openedAt,
          settledAt,
          feedback: input.decisionFeedback,
          expectedVersion: 0,
          opId: boundFeedbackOpId(effectiveFeedbackOpId),
        })
        .catch(() => null);
      const fbRes = await Promise.race([
        fbWrite,
        new Promise<null>((resolve) => {
          timeoutHandle = setTimeout(() => resolve(null), 2_000);
        }),
      ]);
      if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);
      if (fbRes?.ok) {
        feedbackSaved = feedbackSaved !== false;
        appliedFeedback = fbRes.feedback;
        feedbackVersion = fbRes.version;
      } else {
        feedbackSaved = false;
      }
    }
    let spinOffDispatch: AskCardData["spinOffDispatch"];
    if (shouldDispatchSpinOff && pending.spinOffTopic) {
      if (callbacks?.allowBackgroundService === false) {
        spinOffDispatch = {
          status: "failed",
          error: "当前调用权限不足，无法后台交办延伸议题",
        };
      } else if (callbacks?.spinOffDispatcher) {
        const queued = await callbacks.spinOffDispatcher
          .enqueue({
            agentId: agent.id,
            cardId: pending.cardId,
            openedAt,
            spinOffTopic: pending.spinOffTopic,
            answerSummary: answer,
          })
          .catch(() => null);
        if (queued) {
          if (queued.entry.state !== "sent") {
            spinOffKeyToKick = queued.key;
          }
          spinOffDispatch = queued.entry.result ?? { status: "pending" };
        } else {
          spinOffDispatch = { status: "failed", error: "未能写入延伸议题交办队列，请在卡片上重试" };
        }
      }
    }
    const pendingWithFeedback: PendingCard = {
      ...pending,
      ...(appliedFeedback !== undefined
        ? {
            decisionFeedback: appliedFeedback,
            decisionFeedbackVersion: feedbackVersion,
          }
        : {}),
      ...(appliedQuestionFeedback ? { questionFeedback: appliedQuestionFeedback } : {}),
      ...(spinOffDispatch ? { spinOffDispatch } : {}),
    };
    const settled = buildSettledCard(pendingWithFeedback, {
      status: "answered",
      settledAt,
      answer,
      answers,
      ...(appliedFeedback !== undefined ? { decisionFeedback: appliedFeedback } : {}),
      ...(feedbackVersion !== undefined ? { decisionFeedbackVersion: feedbackVersion } : {}),
      ...(appliedQuestionFeedback ? { questionFeedback: appliedQuestionFeedback } : {}),
      ...(spinOffDispatch ? { spinOffDispatch } : {}),
    });
    // The device learns of the settled card before this call returns, so it never shows neither.
    await callbacks?.settledCards?.record(agent.id, [settled]).catch(() => {});
    await acceptAnswer(pendingWithFeedback, answer, settled);
    return {
      status: "answered" as const,
      openedAt,
      settledAt,
      ...(feedbackSaved !== undefined ? { feedbackSaved } : {}),
      ...(spinOffDispatch ? { spinOffStatus: spinOffDispatch.status } : {}),
      ...(spinOffDispatch?.botName ? { spinOffBotName: spinOffDispatch.botName } : {}),
      ...(spinOffDispatch?.error ? { spinOffError: spinOffDispatch.error } : {}),
    };
  });
  // Kick spin-off delivery strictly outside serialize() so remote Manager scans never block primary settlement or RPC return.
  if (spinOffKeyToKick && callbacks?.allowBackgroundService !== false && callbacks?.spinOffDispatcher) {
    callbacks.spinOffDispatcher.kick(spinOffKeyToKick, callbacks.backgroundPaseo ?? paseo);
  }
  return result;
}

export function resolveLegacyCard(
  input: RpcInput<typeof resolveAskCardRpc>,
  paseo: Paseo,
  callbacks?: CardStateCallbacks,
) {
  return serialize(input.agentId, async () => {
    const handle = paseo.agents.ref(input.agentId);
    const { agent: snapshot, projectMeta } = await refreshAgentContext(handle);
    if (snapshot.archivedAt || isHiddenHelperAgent(snapshot)) return { ok: false };
    const { agent, cards } = await reconcilePendingCardsList(handle, snapshot, {
      eventTurnId: null, finished: false, beforeAction: true, callbacks, projectMeta,
    });
    const card = cards.find((candidate) => candidate.cardId === input.cardId);
    if (!card) return { ok: false };
    const submitted = await findExplicitCardSubmission(handle, card);
    if (input.status === "dismissed" && !hasSubmission(card)) {
      if (await callbacks?.outbox?.hasActiveForCard(agent.id, card.cardId)) return { ok: false };
      if (submitted !== undefined) {
        const recoveredCard = await attachRecoveredQuestionFeedback(agent.id, card, { callbacks });
        await settleCard(handle, agent, cards, recoveredCard, "answered", {
          answer: card.submissionDisplayText ?? stripCardAnchorPrefix(submitted),
          callbacks,
          explicitAnswers: recoveredCard.submissionAnswers,
          projectMeta,
        });
        await scheduleFindPlaces(handle, callbacks);
        return { ok: false };
      }
      await settleCard(handle, agent, cards, card, "dismissed", { callbacks, projectMeta });
      await scheduleFindPlaces(handle, callbacks);
      return { ok: true };
    }
    if (submitted === undefined) return { ok: false };
    const recoveredCard = await attachRecoveredQuestionFeedback(agent.id, card, { callbacks });
    await settleCard(handle, agent, cards, recoveredCard, "answered", {
      answer: card.submissionDisplayText ?? stripCardAnchorPrefix(submitted),
      callbacks,
      explicitAnswers: recoveredCard.submissionAnswers,
      projectMeta,
    });
    await scheduleFindPlaces(handle, callbacks);
    return { ok: true };
  });
}

export async function finalizeOutboxStructuredCardDelivered(
  entry: StructuredCardOutboxEntry,
  paseo: Paseo,
  callbacks?: CardStateCallbacks,
): Promise<void> {
  let spinOffKeyToKick: string | null = null;
  try {
    await serialize(entry.agentId, async () => {
      const handle = paseo.agents.ref(entry.agentId);
      // Propagate transient refresh failures so outbox keeps projectionState "pending" and retries.
      const refreshed = await refreshAgentContext(handle);
      const { agent, projectMeta } = refreshed;
      const cards = await currentPendingCards(handle, agent);
      const pendingCard = cards.find(
        (c) => c.cardId === entry.cardId && cardOpenedAt(c) === entry.openedAt,
      );

      const effectiveFeedbackOpId =
        entry.feedbackOpId ?? `answer:${entry.cardId}:${entry.openedAt}`;
      let appliedFeedback: AskCardData["decisionFeedback"];
      let feedbackVersion: number | undefined;
      let appliedQuestionFeedback: QuestionFeedbackMap | undefined;

      const commitEntryFeedback = async (targetCard?: AskCardData): Promise<string | undefined> => {
        let retryableError: string | undefined;
        if (entry.questionFeedback && Object.keys(entry.questionFeedback).length > 0 && targetCard) {
          const outcome = await commitQuestionFeedbackForCard(
            agent.id,
            targetCard,
            entry.questionFeedback,
            effectiveFeedbackOpId,
            entry.settledAt,
            entry.answers,
            callbacks,
          );
          appliedQuestionFeedback = outcome.map;
          if (outcome.retryableError) retryableError = outcome.retryableError;
        }
        if (entry.decisionFeedback && callbacks?.setDecisionFeedback) {
          let rejected = false;
          const fbRes = await callbacks
            .setDecisionFeedback({
              agentId: agent.id,
              cardId: entry.cardId,
              ledgerEntryId: `${agent.id}:${entry.cardId}:answered`,
              openedAt: entry.openedAt,
              settledAt: entry.settledAt,
              feedback: entry.decisionFeedback,
              expectedVersion: 0,
              opId: boundFeedbackOpId(effectiveFeedbackOpId),
            })
            .catch(() => {
              rejected = true;
              return null;
            });
          if (fbRes?.ok) {
            appliedFeedback = fbRes.feedback;
            feedbackVersion = fbRes.version;
          } else if (rejected || (!fbRes?.conflict && fbRes?.retryable)) {
            retryableError ??= fbRes?.error || "Failed to persist decision feedback";
          }
        }
        return retryableError;
      };

      if (pendingCard) {
        const retryableFeedbackError = await commitEntryFeedback(pendingCard);

        const spinOffTopic = pendingCard.spinOffTopic ?? entry.spinOffTopic;
        const shouldEnqueueSpinOff = Boolean(
          entry.dispatchSpinOff &&
            spinOffTopic &&
            !agent.archivedAt &&
            !isHiddenHelperAgent(agent) &&
            callbacks?.spinOffDispatcher,
        );
        const pendingSpinOffDispatch: AskCardData["spinOffDispatch"] = shouldEnqueueSpinOff
          ? { status: "pending" }
          : undefined;

        const enriched: PendingCard = {
          ...pendingCard,
          ...(appliedFeedback !== undefined
            ? { decisionFeedback: appliedFeedback, decisionFeedbackVersion: feedbackVersion }
            : {}),
          ...(appliedQuestionFeedback ? { questionFeedback: appliedQuestionFeedback } : {}),
          ...(pendingSpinOffDispatch ? { spinOffDispatch: pendingSpinOffDispatch } : {}),
        };
        const finalizedSettled: AskCardData = {
          ...buildSettledCard(enriched, {
            status: "answered",
            settledAt: entry.settledAt,
            answer: entry.answerText,
            answers: entry.answers,
            ...(appliedFeedback !== undefined ? { decisionFeedback: appliedFeedback } : {}),
            ...(feedbackVersion !== undefined ? { decisionFeedbackVersion: feedbackVersion } : {}),
            ...(appliedQuestionFeedback ? { questionFeedback: appliedQuestionFeedback } : {}),
            ...(pendingSpinOffDispatch ? { spinOffDispatch: pendingSpinOffDispatch } : {}),
          }),
          deliveryAttemptId: entry.id,
          deliveryRevision: entry.revision,
        };
        await settleCard(handle, agent, cards, enriched, "answered", {
          answer: entry.answerText,
          callbacks,
          explicitAnswers: entry.answers,
          projectMeta,
          settled: finalizedSettled,
        });
        if (shouldEnqueueSpinOff && spinOffTopic && callbacks?.spinOffDispatcher) {
          const queued = await callbacks.spinOffDispatcher
            .enqueue({
              agentId: agent.id,
              cardId: entry.cardId,
              openedAt: entry.openedAt,
              spinOffTopic,
              answerSummary: entry.answerText,
            })
            .catch(() => null);
          if (queued) spinOffKeyToKick = queued.key;
        }
        await scheduleFindPlaces(handle, callbacks);
        if (retryableFeedbackError) throw new Error(retryableFeedbackError);
        return;
      }

      // Already settled (for example by an overlapping turn hook): preserve feedback and clear provisional state.
      const settledList = callbacks?.settledCards ? await callbacks.settledCards.list(agent.id) : [];
      const existingSettled = settledList.find(
        (c) => c.cardId === entry.cardId && cardOpenedAt(c) === entry.openedAt,
      );
      const retryableFeedbackError =
        !existingSettled || existingSettled.status === "answered"
          ? await commitEntryFeedback(existingSettled)
          : undefined;
      const nextQuestionFeedback =
        existingSettled && appliedQuestionFeedback
          ? mergeQuestionFeedbackMaps(existingSettled.questionFeedback, appliedQuestionFeedback)
          : existingSettled?.questionFeedback;
      const hasScalarFeedbackUpdate = Boolean(
        existingSettled &&
          appliedFeedback !== undefined &&
          (existingSettled.decisionFeedback !== appliedFeedback ||
            existingSettled.decisionFeedbackVersion !== feedbackVersion),
      );
      const hasQuestionFeedbackUpdate = Boolean(
        existingSettled &&
          appliedQuestionFeedback &&
          nextQuestionFeedback &&
          Object.keys(appliedQuestionFeedback).some(
            (qId) =>
              existingSettled.questionFeedback?.[qId]?.feedback !==
                nextQuestionFeedback[qId]?.feedback ||
              existingSettled.questionFeedback?.[qId]?.version !==
                nextQuestionFeedback[qId]?.version,
          ),
      );
      const hasFeedbackUpdate = hasScalarFeedbackUpdate || hasQuestionFeedbackUpdate;
      const spinOffTopic = existingSettled?.spinOffTopic ?? entry.spinOffTopic;
      const canEnqueueSpinOffForSettled = Boolean(
        entry.dispatchSpinOff &&
          spinOffTopic &&
          existingSettled &&
          existingSettled.status === "answered" &&
          !agent.archivedAt &&
          !isHiddenHelperAgent(agent) &&
          existingSettled.spinOffDispatch?.status !== "sent" &&
          callbacks?.spinOffDispatcher,
      );
      if (
        existingSettled &&
        (isProvisionalSettledCard(existingSettled) || canEnqueueSpinOffForSettled || hasFeedbackUpdate)
      ) {
        const { deliveryStatus: _cleared, deliveryError: _clearedErr, ...clean } = existingSettled;
        const nextSpinOffDispatch =
          existingSettled.spinOffDispatch ?? (canEnqueueSpinOffForSettled ? { status: "pending" as const } : undefined);
        await callbacks?.settledCards?.record(agent.id, [
          {
            ...clean,
            ...(hasScalarFeedbackUpdate
              ? { decisionFeedback: appliedFeedback, decisionFeedbackVersion: feedbackVersion }
              : {}),
            ...(hasQuestionFeedbackUpdate && nextQuestionFeedback
              ? { questionFeedback: nextQuestionFeedback }
              : {}),
            ...(spinOffTopic ? { spinOffTopic } : {}),
            ...(nextSpinOffDispatch ? { spinOffDispatch: nextSpinOffDispatch } : {}),
            deliveryAttemptId: entry.id,
            deliveryRevision: entry.revision,
          },
        ]);
      }
      if (canEnqueueSpinOffForSettled && spinOffTopic && callbacks?.spinOffDispatcher) {
        const queued = await callbacks.spinOffDispatcher
          .enqueue({
            agentId: agent.id,
            cardId: entry.cardId,
            openedAt: entry.openedAt,
            spinOffTopic,
            answerSummary: entry.answerText,
          })
          .catch(() => null);
        if (queued) spinOffKeyToKick = queued.key;
      }
      callbacks?.onCardSettled?.(agent.id, entry.cardId, "answered");
      if (retryableFeedbackError) throw new Error(retryableFeedbackError);
    });
  } finally {
    // Kick background spin-off delivery strictly outside serialize() so remote host scans never stall the agent FIFO.
    if (spinOffKeyToKick && callbacks?.spinOffDispatcher) {
      callbacks.spinOffDispatcher.kick(spinOffKeyToKick, callbacks.backgroundPaseo ?? paseo);
    }
  }
}

export function retryCardSpinOff(
  input: RpcInput<typeof retryCardSpinOffRpc>,
  paseo: Paseo,
  callbacks?: CardStateCallbacks,
): Promise<{
  ok: boolean;
  status?: "pending" | "sent" | "failed";
  botName?: string;
  error?: string;
}> {
  return serialize(input.agentId, async () => {
    if (!callbacks?.spinOffDispatcher || !callbacks?.settledCards) {
      return { ok: false, error: "当前主机暂不支持重试交办延伸议题" };
    }
    const handle = paseo.agents.ref(input.agentId);
    const refreshed = await refreshAgentContext(handle).catch(() => null);
    if (!refreshed || refreshed.agent.archivedAt || isHiddenHelperAgent(refreshed.agent)) {
      return { ok: false, error: "来源会话已归档或不可用，无法重试交办" };
    }
    const settled = await callbacks.settledCards.getCard(input.agentId, input.cardId);
    if (!settled || settled.status !== "answered" || cardOpenedAt(settled) !== input.openedAt) {
      return { ok: false, error: "未找到对应的已答提问卡" };
    }
    if (isProvisionalSettledCard(settled)) {
      return { ok: false, error: "主回复仍在投递中，送达后会自动交办" };
    }
    if (!settled.spinOffTopic) {
      return { ok: false, error: "该提问卡不包含延伸议题" };
    }
    if (!settled.spinOffDispatch) {
      return { ok: false, error: "该提问卡未勾选交办延伸议题" };
    }
    if (settled.spinOffDispatch.status === "sent") {
      return {
        ok: true,
        status: "sent" as const,
        ...(settled.spinOffDispatch.botName ? { botName: settled.spinOffDispatch.botName } : {}),
      };
    }
    const res = await callbacks.spinOffDispatcher.retry(
      {
        agentId: input.agentId,
        cardId: input.cardId,
        openedAt: input.openedAt,
        spinOffTopic: settled.spinOffTopic,
        answerSummary: settled.answeredText ?? "",
      },
      paseo,
    );
    return {
      ok: res.status === "sent",
      status: res.status,
      ...(res.botName ? { botName: res.botName } : {}),
      ...(res.error ? { error: res.error } : {}),
    };
  });
}

export function rollbackOutboxStructuredCardFailed(
  entry: StructuredCardOutboxEntry,
  paseo: Paseo,
  callbacks?: CardStateCallbacks,
): Promise<void> {
  return serialize(entry.agentId, async () => {
    const handle = paseo.agents.ref(entry.agentId);
    const refreshed = await refreshAgentContext(handle).catch(() => null);
    await callbacks?.settledCards?.remove(entry.agentId, [entry.cardId]).catch(() => {});
    const reason = entry.deliveryError || "消息未送达，请重试";
    let agentTitle: string | undefined;

    if (refreshed) {
      const { agent } = refreshed;
      agentTitle = agent.title?.trim() || undefined;
      const cards = await currentPendingCards(handle, agent);
      const target = cards.find(
        (c) => c.cardId === entry.cardId && cardOpenedAt(c) === entry.openedAt,
      );
      if (target) {
        const {
          submission: _s1,
          submissionDisplayText: _s2,
          submissionAnswers: _s3,
          submissionQuestionFeedback: _s4,
          submissionFeedbackOpId: _s5,
          ...base
        } = target;
        const rolledBack: PendingCard = {
          ...base,
          deliveryError: reason,
          deliveryFailedAt: entry.deliveryFailedAt ?? new Date().toISOString(),
          deliveryAttemptId: entry.id,
          deliveryRevision: entry.revision,
        };
        const patch = buildPendingCardsPatch(
          cards.map((c) => (c.cardId === target.cardId ? rolledBack : c)),
        );
        await handle.setMetadata(patch).catch(() => {});
      }
    }

    await callbacks?.onCardDeliveryFailed?.(
      entry.agentId,
      entry.cardId,
      reason,
      entry.draftPayload,
      agentTitle,
    );
  });
}

export function markOutboxStructuredCardUncertain(
  entry: StructuredCardOutboxEntry,
  paseo: Paseo,
  callbacks?: CardStateCallbacks,
): Promise<void> {
  return serialize(entry.agentId, async () => {
    const handle = paseo.agents.ref(entry.agentId);
    const reason = entry.deliveryError || "回执尚未确认，暂不自动重发";
    const settledList = callbacks?.settledCards
      ? await callbacks.settledCards.list(entry.agentId)
      : [];
    const existing = settledList.find(
      (c) => c.cardId === entry.cardId && cardOpenedAt(c) === entry.openedAt,
    );
    let agentTitle: string | undefined;

    if (existing && !isProvisionalSettledCard(existing)) {
      return;
    }

    if (existing && isProvisionalSettledCard(existing)) {
      const refreshed = await refreshAgentContext(handle).catch(() => null);
      agentTitle = refreshed?.agent.title?.trim() || undefined;
      if (
        existing.deliveryStatus !== "uncertain" ||
        existing.deliveryAttemptId !== entry.id ||
        existing.deliveryRevision !== entry.revision ||
        existing.deliveryError !== reason
      ) {
        await callbacks?.settledCards?.record(entry.agentId, [
          {
            ...existing,
            deliveryStatus: "uncertain",
            deliveryError: reason,
            deliveryAttemptId: entry.id,
            deliveryRevision: entry.revision,
          },
        ]);
      }
    } else if (!existing) {
      // Throw on transient refresh/record failures so the outbox keeps projectionState "pending" and retries.
      const refreshed = await refreshAgentContext(handle);
      agentTitle = refreshed.agent.title?.trim() || undefined;
      const cards = await currentPendingCards(handle, refreshed.agent);
      const pendingCard = cards.find(
        (c) => c.cardId === entry.cardId && cardOpenedAt(c) === entry.openedAt,
      );
      if (!pendingCard) {
        return;
      }
      const reconstructed: AskCardData = {
        ...buildSettledCard(pendingCard, {
          status: "answered",
          settledAt: entry.settledAt,
          answer: entry.answerText,
          answers: entry.answers,
          ...(entry.dispatchSpinOff ? { spinOffDispatch: { status: "pending" } } : {}),
        }),
        deliveryStatus: "uncertain",
        deliveryError: reason,
        deliveryAttemptId: entry.id,
        deliveryRevision: entry.revision,
      };
      await callbacks?.settledCards?.record(entry.agentId, [reconstructed]);
    }
    await callbacks?.onCardDeliveryUncertain?.(entry.agentId, entry.cardId, reason, agentTitle);
  });
}

async function readTextQuestionTail(handle: AgentHandle) {
  const page = await handle.timeline.refetch({
    direction: "tail",
    projection: "projected",
    limit: 20,
  });
  if (!page || page.error || page.gap || page.staleCursor || !Array.isArray(page.entries)) {
    return null;
  }
  return page;
}

export async function verifyTextQuestionBeforeDispatch(
  entry: TextQuestionOutboxEntry,
  agent: Agent,
  paseo: Paseo,
): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string }> {
  if (agent.archivedAt || isHiddenHelperAgent(agent)) {
    return { ok: false, reason: "会话已归档或不可用，未发送" };
  }
  const handle = paseo.agents.ref(entry.agentId);
  const page = await readTextQuestionTail(handle).catch(() => null);
  if (!page) return { ok: true };
  const lastUserMs = parseMetadataIsoMs(page.agent?.lastUserMessageAt ?? agent.lastUserMessageAt);
  const latestReply = extractLatestAssistantReply(
    page.entries as unknown as ProjectedTimelineRow[],
    lastUserMs,
  );
  if (!latestReply || latestReply.replyText !== entry.replyText) {
    return { ok: false, reason: "该对话已有新进展，未重复发送" };
  }
  return { ok: true };
}

export function sendTextQuestionViaOutbox(
  input: RpcInput<typeof sendTextQuestionRpc>,
  paseo: Paseo,
  callbacks: CardStateCallbacks,
): Promise<{
  status: "sent" | "stale";
  message?: string;
  deliveryStatus?: "queued" | "delivered";
  attemptId?: string;
  deliveryRevision?: number;
  feedbackStatus?: "saved" | "pending" | "failed";
}> {
  return serialize(input.agentId, async () => {
    const outbox =
      callbacks.allowBackgroundService === false || callbacks.useAsyncOutbox === false
        ? undefined
        : callbacks.outbox;
    const handle = paseo.agents.ref(input.agentId);
    const { agent } = await refreshAgentContext(handle);
    if (agent.id !== input.agentId) throw new Error("会话已变更，请刷新收件箱");
    if (agent.archivedAt || agent.status === "running" || agent.status === "initializing") {
      return { status: "stale" as const, message: "该会话正在运行或已归档，未发送" };
    }
    const page = await readTextQuestionTail(handle);
    if (!page) throw new Error("发送前无法核对最新对话状态，请重试");
    const lastUserMs = parseMetadataIsoMs(page.agent?.lastUserMessageAt ?? agent.lastUserMessageAt);
    const latestReply = extractLatestAssistantReply(
      page.entries as unknown as ProjectedTimelineRow[],
      lastUserMs,
    );
    if (!latestReply || latestReply.replyText !== input.replyText) {
      return { status: "stale" as const, message: "该对话已有新回复，未重复发送" };
    }

    const answerText = input.answerText.trim();
    const messageId = `ask-inbox:text-answer:${input.fingerprint}`;
    const hasFeedback = Boolean(
      input.questionFeedback && Object.keys(input.questionFeedback).length > 0,
    );

    if (!outbox) {
      // Scoped non-owner caller path: execute directly on caller-scoped handle without privilege escalation.
      await handle.send(answerText, { messageId, activeTurnBehavior: "queue" });
      return { status: "sent" as const, deliveryStatus: "delivered" as const };
    }

    if (callbacks.isWorkspaceArchiving?.(agent.workspaceId)) {
      throw new Error(`${ASK_INBOX_SEND_REJECTED} 该工作区正在归档，暂无法发送回复`);
    }

    const { entry } = await outbox.enqueueTextQuestion({
      agentId: input.agentId,
      workspaceId: agent.workspaceId ?? null,
      fingerprint: input.fingerprint,
      askedAt: input.askedAt,
      replyText: input.replyText,
      ...(input.cursor ? { cursor: input.cursor } : {}),
      messageId,
      answerText,
      ...(input.answers ? { answers: input.answers } : {}),
      ...(hasFeedback ? { questionFeedback: input.questionFeedback } : {}),
      ...(input.feedbackOpId ? { feedbackOpId: input.feedbackOpId } : {}),
      ...(input.draftPayload ? { draftPayload: input.draftPayload } : {}),
    });

    callbacks.onTextQuestionAccepted?.(input.agentId, input.fingerprint);
    outbox.kick(input.agentId, callbacks.backgroundPaseo ?? paseo);
    return {
      status: "sent" as const,
      deliveryStatus: entry.deliveryState === "delivered" ? ("delivered" as const) : ("queued" as const),
      attemptId: entry.id,
      deliveryRevision: entry.revision,
      ...(hasFeedback ? { feedbackStatus: "pending" as const } : {}),
    };
  });
}

export function finalizeOutboxTextQuestionDelivered(
  entry: TextQuestionOutboxEntry,
  paseo: Paseo,
  callbacks?: CardStateCallbacks,
): Promise<void> {
  return serialize(entry.agentId, async () => {
    const handle = paseo.agents.ref(entry.agentId);
    const refreshed = await refreshAgentContext(handle).catch(() => null);
    if (!refreshed) return;
    const { agent, projectMeta } = refreshed;
    const askedAtIso = new Date(entry.askedAt).toISOString();
    const handledAtMs = entry.deliveredAtMs ?? Date.now();

    const parsed = parseReplyQuestions(entry.replyText);
    const tracked: TextQuestionInboxItem = callbacks?.getTrackedTextQuestion?.(entry.agentId) ?? {
      fingerprint: entry.fingerprint,
      kind: "text-question",
      replySource: "standalone",
      serverId: "",
      hostLabel: "",
      agentId: entry.agentId,
      workspaceId: agent.workspaceId ?? null,
      agentTitle: agent.title?.trim() || entry.agentId.slice(0, 8),
      workspaceTitle: projectMeta.workspaceTitle ?? null,
      provider: agent.provider,
      projectKey: "",
      projectLabel: "",
      projectOrder: 99,
      isBot: residentBot(agent) !== null,
      scheduleId: extractScheduleId(agent.labels),
      askedAt: entry.askedAt,
      questions: parsed?.questions ?? [],
      precedingContext: parsed?.precedingContext ?? "",
      replyPromptSummary: parsed?.replyPromptSummary ?? "",
      replyText: entry.replyText,
      ...(entry.cursor ? { cursor: entry.cursor } : {}),
    };

    if (!historyRecordsEvent(agent, "text-question", askedAtIso)) {
      const { metadataRecord, ledgerRecord } = buildTextQuestionHistoryRecords({
        agent: await historyAgent(agent, callbacks),
        tracked,
        responseText: entry.answerText,
        explicitAnswers: entry.answers,
        handledAtMs,
        callbacks,
        projectMeta,
      });
      await handle.setMetadata({ [HISTORY_METADATA_KEY]: metadataRecord }).catch(() => {});
      await Promise.resolve(callbacks?.onHistoryRecorded?.(ledgerRecord)).catch(() => {});

      if (
        entry.questionFeedback &&
        Object.keys(entry.questionFeedback).length > 0 &&
        callbacks?.setQuestionFeedbackBatch
      ) {
        const opBase = entry.feedbackOpId ?? `text-answer:${entry.fingerprint}:${askedAtIso}`;
        const items = Object.entries(entry.questionFeedback)
          .filter(([, val]) => val === "skip_next_time")
          .flatMap(([qId, val]) => {
            const qIdx = tracked.questions.findIndex((q) => q.id === qId);
            if (qIdx < 0) return [];
            const q = tracked.questions[qIdx]!;
            const chosenAnswer = formatChosenAnswerSnapshot(q, entry.answers?.[q.id]);
            return [
              {
                questionId: q.id,
                questionIndex: qIdx,
                questionTitle: sanitizeFeedbackText(q.title, 240),
                ...(chosenAnswer ? { chosenAnswer } : {}),
                feedback: val,
                expectedVersion: 0,
                opId: `${opBase}:${q.id}`,
              },
            ];
          });
        if (items.length > 0) {
          await callbacks
            .setQuestionFeedbackBatch({
              agentId: entry.agentId,
              ledgerEntryId: ledgerRecord.id,
              openedAt: ledgerRecord.openedAt,
              settledAt: new Date(handledAtMs).toISOString(),
              items,
            })
            .catch(() => {});
        }
      }
    }

    callbacks?.onTextQuestionSettled?.(entry.agentId, entry.fingerprint);
  });
}

export function rollbackOutboxTextQuestionFailed(
  entry: TextQuestionOutboxEntry,
  paseo: Paseo,
  callbacks?: CardStateCallbacks,
): Promise<void> {
  return serialize(entry.agentId, async () => {
    const handle = paseo.agents.ref(entry.agentId);
    const refreshed = await refreshAgentContext(handle).catch(() => null);
    const agentTitle = refreshed?.agent.title?.trim() || undefined;
    const reason = entry.deliveryError || "消息未送达，请重试";
    await callbacks?.onTextQuestionDeliveryFailed?.(
      entry.agentId,
      entry.fingerprint,
      reason,
      entry.draftPayload,
      agentTitle,
    );
  });
}
