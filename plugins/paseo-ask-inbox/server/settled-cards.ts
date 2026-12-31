import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type {
  AskCardAnchor,
  AskCardData,
  AskCardOrigin,
  AskCardSpinOffDispatch,
} from "../shared/ask-card";
import type { DecisionFeedbackValue, QuestionFeedbackMap } from "../shared/decision-feedback";
import { makeMessageContentHash } from "../shared/chat-annotations";
import type { HistoryLedgerRecord } from "../shared/history";
import { asyncQuestionTool } from "../shared/native-questions";
import { isSystemEnvelope } from "../shared/question-parser";
import { isNoReplyText } from "../shared/report-blocks";
import type { HistoryQuestionAnswer } from "../shared/types";

type Timeline = ReturnType<PluginHandlerContext["paseo"]["agents"]["ref"]>["timeline"];
type TimelinePage = Awaited<ReturnType<Timeline["refetch"]>>;
type TimelineEntry = TimelinePage["entries"][number];

const PAGE_ROWS = 200;
/** 10,000 rows. The longest conversations have about half of that. */
const MAX_PAGES = 50;
const CLOCK_SLACK_MS = 60_000;
const MAX_ID_LENGTH = 256;

export interface AskedCard {
  readonly cardId: string;
  readonly createdAt: string;
  readonly originTurnId?: string | null;
}

/** What placing a card needs from a timeline row. Tool output, the bulk of a conversation, is left out. */
interface Row {
  readonly turnId: string | null;
  readonly at: string;
  readonly startsPart: boolean;
  readonly posted: readonly string[];
  readonly callId?: string;
  readonly reply?: {
    readonly messageId?: string;
    readonly contentHash: string;
    readonly text: string;
  };
}

export function buildSettledCard(
  card: AskCardData,
  settlement: {
    readonly status: Exclude<AskCardData["status"], "pending">;
    readonly settledAt: string;
    readonly answer?: string;
    readonly answers?: Record<string, HistoryQuestionAnswer>;
    readonly anchor?: AskCardAnchor | null;
    readonly decisionFeedback?: DecisionFeedbackValue | null;
    readonly decisionFeedbackVersion?: number;
    readonly questionFeedback?: QuestionFeedbackMap;
    readonly spinOffDispatch?: AskCardSpinOffDispatch;
  },
): AskCardData {
  const {
    status,
    settledAt,
    answer = "",
    answers = {},
    anchor,
    decisionFeedback,
    decisionFeedbackVersion,
    questionFeedback,
    spinOffDispatch,
  } = settlement;
  const resolvedSpinOffDispatch = spinOffDispatch ?? card.spinOffDispatch;
  return {
    cardId: card.cardId,
    createdAt: card.createdAt,
    ...(card.reopenedAt ? { reopenedAt: card.reopenedAt } : {}),
    ...(card.summary ? { summary: card.summary } : {}),
    ...(card.reason ? { reason: card.reason } : {}),
    ...(card.replacesCardId ? { replacesCardId: card.replacesCardId } : {}),
    questions: card.questions,
    status,
    answeredAt: settledAt,
    ...(card.originTurnId ? { originTurnId: card.originTurnId } : {}),
    ...(answer ? { answeredText: answer.slice(0, 2_000) } : {}),
    ...(Object.keys(answers).length ? { answers } : {}),
    ...(anchor === undefined ? {} : { anchor }),
    ...(decisionFeedback !== undefined
      ? { decisionFeedback }
      : card.decisionFeedback !== undefined
        ? { decisionFeedback: card.decisionFeedback }
        : {}),
    ...(decisionFeedbackVersion !== undefined
      ? { decisionFeedbackVersion }
      : card.decisionFeedbackVersion !== undefined
        ? { decisionFeedbackVersion: card.decisionFeedbackVersion }
        : {}),
    ...(questionFeedback !== undefined
      ? { questionFeedback }
      : card.questionFeedback !== undefined
        ? { questionFeedback: card.questionFeedback }
        : {}),
    ...(card.spinOffTopic ? { spinOffTopic: card.spinOffTopic } : {}),
    ...(resolvedSpinOffDispatch ? { spinOffDispatch: resolvedSpinOffDispatch } : {}),
  };
}

export function settledCardFromHistory(record: HistoryLedgerRecord): unknown {
  if (record.kind !== "structured-question" || !record.cardId) return null;
  if (record.action !== "answered" && record.action !== "dismissed") return null;
  const settledAt = new Date(record.handledAtMs).toISOString();
  const createdAt = record.replyAtIso ?? settledAt;
  const reopenedAt =
    record.openedAt && record.openedAt !== createdAt ? record.openedAt : undefined;
  return {
    cardId: record.cardId,
    createdAt,
    ...(reopenedAt ? { reopenedAt } : {}),
    summary: record.summary || undefined,
    questions: record.questions,
    status: record.action,
    answeredAt: settledAt,
    answeredText: record.responseText.slice(0, 2_000) || undefined,
    answers: record.answers,
    ...(record.decisionFeedback !== undefined ? { decisionFeedback: record.decisionFeedback } : {}),
    ...(record.decisionFeedbackVersion !== undefined
      ? { decisionFeedbackVersion: record.decisionFeedbackVersion }
      : {}),
    ...(record.questionFeedback ? { questionFeedback: record.questionFeedback } : {}),
    ...(record.spinOffTopic ? { spinOffTopic: record.spinOffTopic } : {}),
    ...(record.spinOffDispatch ? { spinOffDispatch: record.spinOffDispatch } : {}),
  };
}

/** How the ask tool, in every version so far, names the card in its result. */
const POSTED_CARD = /\(cardId: ([\w-]+)\)/g;

function extractStructuredPostedCardId(detail: unknown): string | null {
  if (!detail || typeof detail !== "object" || Array.isArray(detail)) return null;
  const output = (detail as { output?: unknown }).output;
  if (!output || typeof output !== "object" || Array.isArray(output)) return null;
  const record = output as Record<string, unknown>;
  const structured =
    record.structuredContent &&
    typeof record.structuredContent === "object" &&
    !Array.isArray(record.structuredContent)
      ? (record.structuredContent as Record<string, unknown>)
      : record;
  return typeof structured.cardId === "string" && /^[\w-]+$/.test(structured.cardId)
    ? structured.cardId
    : null;
}

function toRow({ item, turnId, timestamp }: TimelineEntry): Row {
  const row = { turnId: turnId ?? null, at: timestamp, startsPart: false, posted: [] };
  if (item.type === "user_message") return { ...row, startsPart: true };
  if (item.type === "assistant_message") {
    if (!item.text.trim() || isSystemEnvelope(item.text) || isNoReplyText(item.text)) return row;
    // The app drops carriage returns before a message reaches a plugin.
    const contentHash = makeMessageContentHash(item.text.replace(/\r/g, ""));
    const named = item.messageId && item.messageId.length <= MAX_ID_LENGTH;
    return {
      ...row,
      reply: { contentHash, text: item.text, ...(named ? { messageId: item.messageId } : {}) },
    };
  }
  if (item.type !== "tool_call") return row;
  // The app shows another agent's message as if a person had sent it.
  if (item.agentMessage?.event === "message") return { ...row, startsPart: true };
  const isAskCall = asyncQuestionTool(item) === "ask_user_async";
  const structuredCardId = isAskCall ? extractStructuredPostedCardId(item.detail) : null;
  let posted: string[];
  if (structuredCardId) {
    posted = [structuredCardId];
  } else {
    const text = JSON.stringify(item);
    // Some agents call the tool through a wrapper, so its name can be anywhere in the call.
    posted = text.includes("ask_user_async")
      ? Array.from(text.matchAll(POSTED_CARD), (match) => match[1]!)
      : [];
  }
  return { ...row, posted, ...(item.callId.length <= MAX_ID_LENGTH ? { callId: item.callId } : {}) };
}

async function readBackTo(timeline: Timeline, oldest: number): Promise<Row[]> {
  const pages: Row[][] = [];
  if (typeof timeline.pages === "function") {
    let epoch: string | null = null;
    for await (const page of timeline.pages({
      direction: "tail",
      projection: "projected",
      limit: PAGE_ROWS,
    })) {
      if (page.error) throw new Error(page.error);
      epoch ??= page.epoch;
      if (page.staleCursor || page.gap || page.epoch !== epoch) {
        throw new Error("Timeline changed while reading");
      }
      pages.unshift(page.entries.map(toRow));
      const first = page.entries[0];
      // A later tool call can quote a card, so only the time of asking ends the search.
      if (!first || Date.parse(first.timestamp) < oldest || pages.length >= MAX_PAGES) break;
    }
    return pages.flat();
  }

  let page = await timeline.refetch({
    direction: "tail",
    projection: "projected",
    limit: PAGE_ROWS,
  });
  const { epoch } = page;
  for (;;) {
    if (page.error) throw new Error(page.error);
    if (page.staleCursor || page.gap || page.epoch !== epoch) {
      throw new Error("Timeline changed while reading");
    }
    pages.unshift(page.entries.map(toRow));
    const first = page.entries[0];
    const cursor = page.startCursor;
    // A later tool call can quote a card, so only the time of asking ends the search.
    if (!first || Date.parse(first.timestamp) < oldest || !page.hasOlder || !cursor) break;
    if (pages.length >= MAX_PAGES) break;
    page = await timeline.refetch({
      direction: "before",
      projection: "projected",
      cursor,
      limit: PAGE_ROWS,
    });
    if (page.startCursor && page.startCursor.seq >= cursor.seq) break;
  }
  return pages.flat();
}

function findQuestion(rows: readonly Row[], { cardId, createdAt, originTurnId }: AskedCard) {
  const created = Date.parse(createdAt);
  // Any later tool output can quote a card. Only its own turn, or its own moment, asked it.
  const asked = rows.findIndex(
    ({ posted, turnId, at }) =>
      posted.includes(cardId) &&
      (originTurnId && turnId
        ? turnId === originTurnId
        : Math.abs(Date.parse(at) - created) <= CLOCK_SLACK_MS),
  );
  if (asked >= 0 || !originTurnId) return asked;
  return rows.findIndex(({ turnId, at }) => turnId === originTurnId && Date.parse(at) >= created);
}

/** The part of the conversation that asked a card: its question, its last reply, and what came later. */
function findAskingPart(rows: readonly Row[], card: AskedCard) {
  const start = findQuestion(rows, card);
  const question = rows[start];
  if (!question) return null;
  let turnId = question.turnId;
  let last: Row | undefined;
  let end = start;
  for (; end < rows.length; end += 1) {
    const row = rows[end]!;
    // The app folds everything before a part's last reply into Steps, and starts a new part here.
    if (row.startsPart || (row.turnId && turnId && row.turnId !== turnId)) break;
    turnId ??= row.turnId;
    if (row.reply) last = row;
  }
  return { question, last, later: rows.slice(end) };
}

function locate(rows: readonly Row[], card: AskedCard): AskCardAnchor | null {
  const part = findAskingPart(rows, card);
  if (!part) return null;
  const { question, last } = part;
  if (!last?.reply) {
    return question.posted.includes(card.cardId) && question.callId
      ? { callId: question.callId }
      : null;
  }
  const { messageId, contentHash } = last.reply;
  const repeated =
    !!messageId &&
    rows.some(
      (row) =>
        row !== last && row.reply?.messageId === messageId && row.reply.contentHash === contentHash,
    );
  return {
    ...(messageId ? { messageId } : {}),
    ...(repeated ? { repeated } : {}),
    contentHash,
    at: last.at,
  };
}

function oldestRowOf(cards: readonly AskedCard[]): number {
  return Math.min(...cards.map(({ createdAt }) => Date.parse(createdAt))) - CLOCK_SLACK_MS;
}

/** The reply an open card was asked in, and whether the card at the end of the chat still stands under it. */
export async function readCardOrigin(timeline: Timeline, card: AskedCard): Promise<AskCardOrigin> {
  const part = findAskingPart(await readBackTo(timeline, oldestRowOf([card])), card);
  if (!part) return { buried: true, original: null };
  const { last, later } = part;
  return {
    buried: later.some(({ startsPart, reply }) => startsPart || reply),
    original: last?.reply ? { text: last.reply.text, at: last.at } : null,
  };
}

/**
 * Where each card belongs in its conversation: under the reply that ended the asking turn, else in
 * place of the question's own tool call, else nowhere (null).
 */
export async function locateCards(
  timeline: Timeline,
  cards: readonly AskedCard[],
): Promise<Map<string, AskCardAnchor | null>> {
  if (!cards.length) return new Map();
  const rows = await readBackTo(timeline, oldestRowOf(cards));
  return new Map(cards.map((card) => [card.cardId, locate(rows, card)]));
}
