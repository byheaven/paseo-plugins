import type { RpcInput } from "@getpaseo/plugin";
import type { PluginHandlerContext, PluginHookAgent } from "@getpaseo/plugin/server";
import { z } from "zod";
import {
  DISMISSED_CARD_METADATA_KEY,
  DISMISSED_CARDS_METADATA_KEY,
  LAST_ERROR_METADATA_KEY,
  MAX_DISMISSED_CARDS,
  MAX_PENDING_CARDS,
  PENDING_CARD_METADATA_KEY,
  PENDING_CARDS_METADATA_KEY,
  QUESTION_DISMISSED_AT_METADATA_KEY,
  askCardDataSchema,
  formatCardAnswerWithAnchor,
  parseLastErrorMetadata,
  sortPendingCardsChronologically,
  type AskCardData,
} from "../shared/ask-card";
import {
  historyQuestionAnswerSchema,
  inferHistoryAnswersFromResponseText,
  trimHistoryPreview,
  type HistoryLedgerRecord,
} from "../shared/history";
import { formatQuestionSnapshotMarkdown } from "../shared/history-resolver";
import {
  classifyBusinessProject,
  extractBotId,
  extractScheduleId,
  isHiddenHelperAgent,
} from "../shared/project-classifier";
import {
  collectCompactionTurnIds,
  isCompactionTurn,
  isCompactionTurnId,
} from "../shared/compaction";
import { findExplicitCardAnswer, firstHumanReply } from "../shared/human-reply";
import { parseReplyQuestions, summarizeQuestionTitle } from "../shared/question-parser";
import { extractPriorUnreadReport, parseReportBlocks, summarizeReport } from "../shared/report-blocks";
import type { actOnAskCardRpc, resolveAskCardRpc, settleReportRpc } from "../shared/rpc";
import type { ProjectGroupRule } from "../shared/settings";
import {
  HISTORY_METADATA_KEY,
  READ_AT_METADATA_KEY,
  type HistoryQuestionAnswer,
  type MetadataJsonValue,
  type ReportInboxItem,
  type ReportTimelineCursor,
} from "../shared/types";

type Paseo = PluginHandlerContext["paseo"];
type AgentHandle = ReturnType<Paseo["agents"]["ref"]>;
type Agent = NonNullable<Awaited<ReturnType<AgentHandle["refresh"]>>>["agent"];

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
});
type PendingCard = z.infer<typeof registrationSchema>;
type SettledStatus = Exclude<AskCardData["status"], "pending">;

export interface CardStateCallbacks {
  readonly onCardSettled?: (agentId: string, cardId: string, status: SettledStatus) => void;
  readonly onErrorCleared?: (agentId: string) => void;
  readonly onReportSettled?: (agentId: string) => void;
  readonly getTrackedReport?: (agentId: string) => ReportInboxItem | null;
  readonly isMaybeReportAgent?: (agentId: string) => boolean;
  readonly isReportSchedule?: (scheduleId: string) => Promise<boolean> | boolean;
  readonly onHistoryRecorded?: (record: HistoryLedgerRecord) => unknown;
  readonly onHistoryDismissedReopened?: (agentId: string, cardId?: string) => unknown;
  readonly getProjectRules?: () => readonly ProjectGroupRule[];
  readonly getPromptTitlePathMarkers?: () => readonly string[];
}

const agentWrites = new Map<string, Promise<void>>();

function serialize<T>(agentId: string, work: () => Promise<T>): Promise<T> {
  const result = (agentWrites.get(agentId) ?? Promise.resolve()).then(work);
  const tail = result.then(
    () => {},
    () => {},
  );
  agentWrites.set(agentId, tail);
  void tail.then(() => {
    if (agentWrites.get(agentId) === tail) agentWrites.delete(agentId);
  });
  return result;
}

async function refreshAgent(handle: AgentHandle): Promise<Agent> {
  const snapshot = await handle.refresh();
  if (!snapshot) throw new Error("会话暂时不可用，请稍后重试");
  return snapshot.agent;
}

function storedPendingCards(agent: Pick<Agent, "metadata">): PendingCard[] {
  const meta = agent.metadata;
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) return [];
  const rawList = meta[PENDING_CARDS_METADATA_KEY];
  if (Array.isArray(rawList)) {
    const byId = new Map<string, PendingCard>();
    for (const raw of rawList) {
      const parsed = registrationSchema.safeParse(raw);
      if (!parsed.success) continue;
      byId.set(parsed.data.cardId, parsed.data);
    }
    return sortPendingCardsChronologically([...byId.values()]);
  }
  const legacy = registrationSchema.safeParse(meta[PENDING_CARD_METADATA_KEY]);
  return legacy.success ? [legacy.data] : [];
}

function storedDismissedCards(agent: Pick<Agent, "metadata">): PendingCard[] {
  const meta = agent.metadata;
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) return [];
  const rawList = meta[DISMISSED_CARDS_METADATA_KEY];
  if (Array.isArray(rawList)) {
    const seen = new Set<string>();
    const list: PendingCard[] = [];
    for (const raw of rawList) {
      const parsed = registrationSchema.safeParse(raw);
      if (!parsed.success || seen.has(parsed.data.cardId)) continue;
      seen.add(parsed.data.cardId);
      list.push(parsed.data);
    }
    return list;
  }
  const legacy = registrationSchema.safeParse(meta[DISMISSED_CARD_METADATA_KEY]);
  return legacy.success ? [legacy.data] : [];
}

function buildPendingCardsPatch(cards: readonly PendingCard[]): Record<string, MetadataJsonValue> {
  if (cards.length === 0) {
    return {
      [PENDING_CARDS_METADATA_KEY]: null,
      [PENDING_CARD_METADATA_KEY]: null,
    };
  }
  const ordered = sortPendingCardsChronologically(cards);
  const mirror = ordered[ordered.length - 1]!;
  return {
    [PENDING_CARDS_METADATA_KEY]: ordered as unknown as MetadataJsonValue,
    [PENDING_CARD_METADATA_KEY]: mirror as unknown as MetadataJsonValue,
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

async function latestAssistantTimestampMs(handle: AgentHandle): Promise<number> {
  try {
    const page = await handle.timeline.refetch({
      direction: "tail",
      projection: "projected",
      limit: 20,
    });
    if (!page || page.error || !Array.isArray(page.entries)) return 0;
    let maxMs = 0;
    for (const row of page.entries) {
      if (row.item.type !== "assistant_message") continue;
      const ts = Date.parse(row.timestamp);
      if (Number.isFinite(ts) && ts > maxMs) maxMs = ts;
    }
    return maxMs;
  } catch {
    return 0;
  }
}

async function hasLaterAssistantTurn(handle: AgentHandle, card: PendingCard): Promise<boolean> {
  try {
    const page = await handle.timeline.refetch({
      direction: "tail",
      projection: "projected",
      limit: 20,
    });
    if (!page || page.error || !Array.isArray(page.entries)) return false;
    const compactionTurns = collectCompactionTurnIds(page.entries);
    const cardOriginTurnId = card.origin?.turnId ?? card.originTurnId ?? null;
    const cardCreatedMs = Date.parse(card.createdAt);
    const cursorSeq = card.origin?.cursor?.seq;
    const cursorEpoch = card.origin?.cursor?.epoch;

    let sawLaterNonCardUser = false;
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
        if (msgId !== sendId(card)) sawLaterNonCardUser = true;
        continue;
      }
      if (row.item.type !== "assistant_message") continue;
      if (typeof row.item.text === "string" && row.item.text.trim().startsWith("[System Error]")) {
        continue;
      }
      if (cardOriginTurnId && row.turnId && row.turnId !== cardOriginTurnId) {
        return true;
      }
      if (sawLaterNonCardUser) {
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

async function currentPendingCards(handle: AgentHandle, agent: Agent): Promise<PendingCard[]> {
  const stored = storedPendingCards(agent);
  const live = stored.filter((card) => card.status === "pending");
  if (live.length !== stored.length) {
    await handle.setMetadata(buildPendingCardsPatch(live));
  }
  return live;
}

function idle(agent: Agent): boolean {
  return !agent.activeTurn && agent.status !== "running" && agent.status !== "initializing";
}

function sendId(card: Pick<PendingCard, "cardId">): string {
  return "ask-inbox:answer:" + card.cardId;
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

async function findExplicitCardSubmission(
  handle: AgentHandle,
  card: Pick<PendingCard, "cardId" | "createdAt" | "origin" | "submission">,
): Promise<{ readonly source: "timeline" | "queue"; readonly text: string } | undefined> {
  const inTimeline = await findExplicitCardAnswer(handle.timeline, {
    cardId: card.cardId,
    createdAt: card.createdAt,
    cursor: card.origin?.cursor,
  });
  if (inTimeline) {
    return { source: "timeline", text: inTimeline.text };
  }
  const queueApi = (
    handle as AgentHandle & {
      queue?: { list?: () => Promise<{ items?: ReadonlyArray<{ id?: string; text?: string }> }> };
    }
  ).queue;
  if (typeof queueApi?.list === "function") {
    try {
      const state = await queueApi.list();
      const targetId = sendId(card);
      const queued = state?.items?.find((item) => item?.id === targetId);
      if (queued) {
        return { source: "queue", text: queued.text || card.submission || "" };
      }
    } catch {
      // Hosts without queue listing fall back to timeline-only detection.
    }
  }
  return undefined;
}

function buildCardHistoryRecords(
  agent: Agent,
  card: PendingCard,
  action: "answered" | "dismissed",
  handledAt: string,
  answer?: string,
  explicitAnswers?: Record<string, HistoryQuestionAnswer>,
  callbacks?: CardStateCallbacks,
): {
  metadataRecord: Record<string, MetadataJsonValue>;
  ledgerRecord: HistoryLedgerRecord;
} {
  const botId = extractBotId(agent);
  const project = classifyBusinessProject({
    cwd: agent.cwd,
    agentTitle: agent.title,
    botId,
    rules: callbacks?.getProjectRules?.(),
    promptTitlePathMarkers: callbacks?.getPromptTitlePathMarkers?.(),
  });
  const title = (agent.title?.trim() || agent.id.slice(0, 8)).slice(0, 120);
  const summary = summarizeQuestionTitle(card.questions[0]!.title);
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

  const metadataRecord: Record<string, MetadataJsonValue> = {
    kind: "structured-question",
    action,
    handledAt,
    replyAtIso: card.createdAt,
    title,
    projectKey: project.key,
    projectLabel: project.label,
    isBot: Boolean(botId),
    scheduleId,
    summary,
    cardId: card.cardId,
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
    isBot: Boolean(botId),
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
  } = {},
): Promise<PendingCard[]> {
  const { answer, callbacks, explicitAnswers } = options;
  const answeredAt = new Date().toISOString();
  const remaining = pendingCards.filter((candidate) => candidate.cardId !== card.cardId);
  const existingDismissed = storedDismissedCards(agent).filter(
    (candidate) => candidate.cardId !== card.cardId,
  );
  const patch: Record<string, MetadataJsonValue> = {
    ...buildPendingCardsPatch(remaining),
  };
  let recordedLedger: HistoryLedgerRecord | null = null;

  if (answer && (status === "answered" || status === "superseded")) {
    const built = buildCardHistoryRecords(
      agent,
      card,
      "answered",
      answeredAt,
      answer,
      explicitAnswers,
      callbacks,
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
      awaitingTurnEnd: _ignoredAwaiting,
      ...reopenable
    } = card;
    const built = buildCardHistoryRecords(
      agent,
      card,
      "dismissed",
      answeredAt,
      undefined,
      undefined,
      callbacks,
    );
    recordedLedger = built.ledgerRecord;
    Object.assign(
      patch,
      buildDismissedCardsPatch([{ ...reopenable, status: "pending" }, ...existingDismissed]),
    );
    patch[HISTORY_METADATA_KEY] = built.metadataRecord;
    if (remaining.length === 0) {
      const latestReplyMs = await latestAssistantTimestampMs(handle);
      const createdMs = Date.parse(card.createdAt);
      const dismissedAtMs = Math.max(
        Date.now(),
        Number.isFinite(createdMs) ? createdMs : 0,
        latestReplyMs,
      );
      patch[QUESTION_DISMISSED_AT_METADATA_KEY] = new Date(dismissedAtMs).toISOString();
    }
  } else if (existingDismissed.length !== storedDismissedCards(agent).length) {
    Object.assign(patch, buildDismissedCardsPatch(existingDismissed));
  }

  await handle.setMetadata(patch);
  if (recordedLedger) {
    await Promise.resolve(callbacks?.onHistoryRecorded?.(recordedLedger)).catch(() => {});
  }
  callbacks?.onCardSettled?.(agent.id, card.cardId, status);
  return remaining;
}

async function sendRecordedAnswer(
  handle: AgentHandle,
  agent: Agent,
  pendingCards: readonly PendingCard[],
  card: PendingCard,
  outgoingText: string,
  displayText: string,
  callbacks?: CardStateCallbacks,
  explicitAnswers?: Record<string, HistoryQuestionAnswer>,
): Promise<PendingCard[]> {
  await handle.send(outgoingText, { messageId: sendId(card), activeTurnBehavior: "queue" });
  return settleCard(handle, agent, pendingCards, card, "answered", {
    answer: displayText,
    callbacks,
    explicitAnswers,
  });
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

async function reconcilePendingCardsList(
  handle: AgentHandle,
  agent: Agent,
  options: {
    readonly eventTurnId: string | null;
    readonly finished: boolean;
    readonly releaseAwaiting: boolean;
    readonly callbacks?: CardStateCallbacks;
  },
): Promise<PendingCard[]> {
  let cards = await currentPendingCards(handle, agent);
  if (cards.length === 0) return cards;

  for (const card of [...cards]) {
    const submitted = await findExplicitCardSubmission(handle, card);
    if (!submitted) continue;
    const displayText = card.submissionDisplayText ?? stripCardAnchorPrefix(submitted.text);
    cards = await settleCard(handle, agent, cards, card, "answered", {
      answer: displayText,
      callbacks: options.callbacks,
      explicitAnswers: card.submissionAnswers,
    });
  }

  if (options.releaseAwaiting && cards.length > 0) {
    const releaseParams = {
      agentIsIdle: idle(agent),
      liveActiveTurnId: agent.activeTurn?.turnId ?? null,
      eventTurnId: options.eventTurnId,
      finished: options.finished,
    };
    let releasedAny = false;
    const nextCards = cards.map((card) => {
      if (!shouldReleaseAwaitingTurnEnd(card, releaseParams)) return card;
      releasedAny = true;
      const { awaitingTurnEnd: _cleared, ...rest } = card;
      return rest;
    });
    if (releasedAny) {
      await handle.setMetadata(buildPendingCardsPatch(nextCards));
      cards = nextCards;
    }
  }

  return cards;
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

    const existing = await reconcilePendingCardsList(handle, page.agent, {
      eventTurnId: page.agent.activeTurn?.turnId ?? null,
      finished: false,
      releaseAwaiting: true,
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
    await handle.setMetadata(buildPendingCardsPatch(nextCards));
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
}): {
  metadataRecord: Record<string, MetadataJsonValue>;
  ledgerRecord: HistoryLedgerRecord;
} {
  const { agent, action, replyAtIso, handledAtMs, callbacks } = params;
  const handledAt = new Date(handledAtMs).toISOString();
  const botId = extractBotId(agent);
  const scheduleId = extractScheduleId(agent.labels);
  const project = classifyBusinessProject({
    cwd: agent.cwd,
    agentTitle: params.reportTitle ?? agent.title,
    botId,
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
    isBot: Boolean(botId),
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
    isBot: Boolean(botId),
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
): Promise<{ status: "replied" | "read" | "already-settled" | "open"; readAtIso?: string }> {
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
      agent,
      action: "read",
      replyAtIso: input.replyAtIso,
      reportTitle: input.reportTitle,
      reportSummary: input.reportSummary,
      reportText: input.reportText,
      handledAtMs: input.handledAtMs || Date.now(),
      callbacks,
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
    if (historyRecordsReportReply(agent, input.replyAtIso)) {
      return {
        status: "replied",
        ...(existingRead.iso ? { readAtIso: existingRead.iso } : {}),
      };
    }
    const reply = await firstHumanReply(handle.timeline, {
      createdAt: input.replyAtIso,
      cursor: input.cursor,
      anchorText: input.reportText,
    }).catch(() => undefined);
    return {
      status: reply ? "replied" : "already-settled",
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
    agent,
    action: "annotated",
    replyAtIso: input.replyAtIso,
    reportTitle: input.reportTitle,
    reportSummary: input.reportSummary,
    reportText: input.reportText,
    responseText: reply.text,
    handledAtMs,
    callbacks,
  });
  await handle.setMetadata({
    [READ_AT_METADATA_KEY]: nextReadAtIso,
    [HISTORY_METADATA_KEY]: metadataRecord,
  });
  await callbacks?.onHistoryRecorded?.(ledgerRecord);
  callbacks?.onReportSettled?.(agent.id);
  return { status: "replied", readAtIso: nextReadAtIso };
}

export function settleReportOnServer(
  input: RpcInput<typeof settleReportRpc>,
  paseo: Paseo,
  callbacks?: CardStateCallbacks,
): Promise<{ status: "replied" | "read" | "already-settled" | "open" | "not-found"; readAtIso?: string }> {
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
    return settleReportSerialized(handle, snapshot.agent, input, callbacks);
  });
}

async function reconcileReportOnTurn(
  handle: AgentHandle,
  agent: Agent,
  callbacks?: CardStateCallbacks,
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
  if (!prior) return;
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
  if (
    !finished &&
    !hasPendingCardMetadata &&
    !eventAgent.metadata?.[LAST_ERROR_METADATA_KEY] &&
    !maybeReport
  )
    return;
  return serialize(eventAgent.id, async () => {
    const handle = paseo.agents.ref(eventAgent.id);
    const agent = await refreshAgent(handle);
    const lastError = parseLastErrorMetadata(agent.metadata?.[LAST_ERROR_METADATA_KEY]);
    const compactionTurn = lastError ? await isCurrentCompactionTurn(handle, turnId) : false;
    if (
      lastError &&
      !compactionTurn &&
      (shouldClearStoredErrorOnTurn({
        storedTurnId: lastError.turnId,
        turnId,
        finished,
        outcomeKind,
      }) ||
        (finished && outcomeKind === "completed" && (!turnId || !lastError.turnId) &&
          (await hasLaterRecoveredReply(handle, lastError))) ||
        (await firstUserReply(handle, { createdAt: lastError.occurredAt })))
    ) {
      await handle.setMetadata({ [LAST_ERROR_METADATA_KEY]: null });
      callbacks?.onErrorCleared?.(agent.id);
    }
    await reconcilePendingCardsList(handle, agent, {
      eventTurnId: turnId,
      finished,
      releaseAwaiting: true,
      callbacks,
    });
    await reconcileReportOnTurn(handle, agent, callbacks);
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
      const hasStoredCard = storedPendingCards(snapshot).length > 0;
      const hasStoredError = Boolean(
        parseLastErrorMetadata(snapshot.metadata?.[LAST_ERROR_METADATA_KEY]),
      );
      if ((!hasStoredCard && !hasStoredError) || snapshot.archivedAt || isHiddenHelperAgent(snapshot))
        continue;
      try {
        await serialize(snapshot.id, async () => {
          const handle = paseo.agents.ref(snapshot.id);
          const agent = await refreshAgent(handle);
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
          let cards = await reconcilePendingCardsList(handle, agent, {
            eventTurnId: null,
            finished: false,
            releaseAwaiting: true,
            callbacks,
          });
          if (cards.length === 0 || !idle(agent)) return;
          for (const card of [...cards]) {
            if (!card.submission) continue;
            const displayText = card.submissionDisplayText ?? stripCardAnchorPrefix(card.submission);
            cards = await sendRecordedAnswer(
              handle,
              agent,
              cards,
              card,
              card.submission,
              displayText,
              callbacks,
              card.submissionAnswers,
            );
          }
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
): Promise<void> {
  return serialize(agentId, async () => {
    const handle = paseo.agents.ref(agentId);
    const snapshot = await handle.refresh().catch(() => null);
    const agent = snapshot?.agent;
    const meta = agent?.metadata;
    const hadAny =
      !meta ||
      Boolean(
        meta[PENDING_CARDS_METADATA_KEY] ||
          meta[PENDING_CARD_METADATA_KEY] ||
          meta[DISMISSED_CARDS_METADATA_KEY] ||
          meta[DISMISSED_CARD_METADATA_KEY],
      );
    if (!hadAny) return;
    const clearedPending = agent ? storedPendingCards(agent) : [];
    await handle
      .setMetadata({
        [PENDING_CARDS_METADATA_KEY]: null,
        [PENDING_CARD_METADATA_KEY]: null,
        [DISMISSED_CARDS_METADATA_KEY]: null,
        [DISMISSED_CARD_METADATA_KEY]: null,
      })
      .catch(() => {});
    for (const card of clearedPending) {
      callbacks?.onCardSettled?.(agentId, card.cardId, "dismissed");
    }
  });
}

export async function clearPendingCardsForWorkspaceOnArchive(
  paseo: Paseo,
  workspaceId: string,
  callbacks?: CardStateCallbacks,
): Promise<void> {
  let cursor: string | undefined;
  for (let pageIndex = 0; pageIndex < 5; pageIndex += 1) {
    const result = await paseo.agents
      .list({
        includeBackground: true,
        filter: { includeArchived: true },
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
        await clearPendingCardsOnArchive(paseo, agent.id, callbacks).catch(() => {});
      }
    }
    cursor = result.pageInfo.hasMore ? (result.pageInfo.nextCursor ?? undefined) : undefined;
    if (!cursor) break;
  }
}

export function actOnAskCard(
  input: RpcInput<typeof actOnAskCardRpc>,
  paseo: Paseo,
  callbacks?: CardStateCallbacks,
) {
  return serialize(input.agentId, async () => {
    const handle = paseo.agents.ref(input.agentId);
    const agent = await refreshAgent(handle);
    if (agent.archivedAt || isHiddenHelperAgent(agent)) throw new Error("此会话当前无法处理回复");
    const cards = await currentPendingCards(handle, agent);

    if (input.action === "reopen") {
      const dismissedList = storedDismissedCards(agent);
      if (dismissedList.length === 0) return { status: "stale" as const };
      let dismissed: PendingCard | undefined;
      if (input.cardId) {
        dismissed = dismissedList.find((candidate) => candidate.cardId === input.cardId);
      } else if (dismissedList.length === 1) {
        dismissed = dismissedList[0];
      } else {
        return { status: "stale" as const };
      }
      if (!dismissed) return { status: "stale" as const };

      const remainingDismissed = dismissedList.filter(
        (candidate) => candidate.cardId !== dismissed!.cardId,
      );
      if (await findExplicitCardSubmission(handle, dismissed)) {
        await handle.setMetadata(buildDismissedCardsPatch(remainingDismissed));
        return { status: "stale" as const };
      }
      const withoutSameId = cards.filter((candidate) => candidate.cardId !== dismissed!.cardId);
      if (withoutSameId.length >= MAX_PENDING_CARDS) {
        throw new Error(
          `当前会话未答卡片已达 ${MAX_PENDING_CARDS} 张上限，请先处理或忽略旧卡片后再恢复`,
        );
      }
      const { awaitingTurnEnd: _cleared, ...reopenBase } = dismissed;
      const restored: PendingCard = { ...reopenBase, status: "pending" };
      const nextCards = sortPendingCardsChronologically([...withoutSameId, restored]);
      const patch: Record<string, MetadataJsonValue> = {
        ...buildPendingCardsPatch(nextCards),
        ...buildDismissedCardsPatch(remainingDismissed),
      };
      if (remainingDismissed.length === 0) {
        patch[QUESTION_DISMISSED_AT_METADATA_KEY] = null;
      }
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
      await Promise.resolve(
        callbacks?.onHistoryDismissedReopened?.(agent.id, dismissed.cardId),
      ).catch(() => {});
      return { status: "reopened" as const };
    }

    const card = cards.find((candidate) => candidate.cardId === input.cardId);
    if (!card) return { status: "stale" as const };
    const existingSubmission = await findExplicitCardSubmission(handle, card);
    if (existingSubmission) {
      const displayText = card.submissionDisplayText ?? stripCardAnchorPrefix(existingSubmission.text);
      await settleCard(handle, agent, cards, card, "answered", {
        answer: displayText,
        callbacks,
        explicitAnswers: card.submissionAnswers,
      });
      return { status: "stale" as const };
    }

    if (input.action === "dismiss") {
      if (card.submission) throw new Error("回复正在确认，请稍后刷新");
      await settleCard(handle, agent, cards, card, "dismissed", { callbacks });
      return { status: "dismissed" as const };
    }

    const answer = input.answerText.trim();
    if (!answer) throw new Error("请先选择选项或输入回复内容");
    if (card.submission) {
      const recordedDisplay = card.submissionDisplayText ?? stripCardAnchorPrefix(card.submission);
      if (recordedDisplay !== answer && card.submission !== answer) {
        throw new Error("已有另一份回复等待确认，请刷新");
      }
    }
    const needsAnchor = cards.length > 1 || (await hasLaterAssistantTurn(handle, card));
    const outgoingText = card.submission ?? formatCardAnswerWithAnchor(card, answer, needsAnchor);
    let workingCards = cards;
    if (!card.submission) {
      const updatedCard: PendingCard = {
        ...card,
        submission: outgoingText,
        submissionDisplayText: answer,
        ...(input.answers && Object.keys(input.answers).length > 0
          ? { submissionAnswers: input.answers }
          : {}),
      };
      workingCards = cards.map((candidate) =>
        candidate.cardId === card.cardId ? updatedCard : candidate,
      );
      await handle.setMetadata(buildPendingCardsPatch(workingCards));
    }
    await sendRecordedAnswer(
      handle,
      agent,
      workingCards,
      card,
      outgoingText,
      answer,
      callbacks,
      input.answers,
    );
    return { status: "answered" as const };
  });
}

export function resolveLegacyCard(
  input: RpcInput<typeof resolveAskCardRpc>,
  paseo: Paseo,
  callbacks?: CardStateCallbacks,
) {
  return serialize(input.agentId, async () => {
    const handle = paseo.agents.ref(input.agentId);
    const agent = await refreshAgent(handle);
    if (agent.archivedAt || isHiddenHelperAgent(agent)) return { ok: false };
    const cards = await currentPendingCards(handle, agent);
    const card = cards.find((candidate) => candidate.cardId === input.cardId);
    if (!card) return { ok: false };
    const submitted = await findExplicitCardSubmission(handle, card);
    if (input.status === "dismissed" && !card.submission) {
      if (submitted) {
        await settleCard(handle, agent, cards, card, "answered", {
          answer: card.submissionDisplayText ?? stripCardAnchorPrefix(submitted.text),
          callbacks,
          explicitAnswers: card.submissionAnswers,
        });
        return { ok: false };
      }
      await settleCard(handle, agent, cards, card, "dismissed", { callbacks });
      return { ok: true };
    }
    if (!submitted) return { ok: false };
    await settleCard(handle, agent, cards, card, "answered", {
      answer: card.submissionDisplayText ?? stripCardAnchorPrefix(submitted.text),
      callbacks,
      explicitAnswers: card.submissionAnswers,
    });
    return { ok: true };
  });
}
