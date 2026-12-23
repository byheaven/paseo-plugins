import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import {
  ASK_CARD_TIMELINE_KIND,
  ASK_CARD_TIMELINE_VERSION,
  parseSettledCards,
  UNPUBLISHED_CARDS_METADATA_KEY,
  type AskCardData,
} from "../shared/ask-card";
import { inferHistoryAnswersFromResponseText } from "../shared/history";
import type { HistoryQuestionAnswer, MetadataJsonValue } from "../shared/types";

type AgentHandle = ReturnType<PluginHandlerContext["paseo"]["agents"]["ref"]>;
type Metadata = Readonly<Record<string, unknown>> | null | undefined;

/** The host rejects larger rows. The rest covers the fields around the data. */
const MAX_ROW_BYTES = 60 * 1024;
const MAX_WAITING_CARDS = 20;
/** The person is waiting for their answer to go out, so the row may only delay it briefly. */
const WRITE_TIMEOUT_MS = 1_500;

function byteLength(card: AskCardData): number {
  return Buffer.byteLength(JSON.stringify(card));
}

function withNoteLimit(card: AskCardData, limit: number): AskCardData {
  if (!card.answers) return card;
  const answers = Object.entries(card.answers).map(([id, answer]) => {
    const { customText } = answer;
    const shortened = customText.length > limit ? `${customText.slice(0, limit - 1)}…` : customText;
    return [id, { ...answer, customText: shortened }] as const;
  });
  return { ...card, answers: Object.fromEntries(answers) };
}

/** The answer itself is also a message, so notes and descriptions can shrink before any choice does. */
function fitRow(card: AskCardData): AskCardData {
  let fitted = card;
  for (const limit of [4_000, 1_000]) {
    if (byteLength(fitted) <= MAX_ROW_BYTES) return fitted;
    fitted = withNoteLimit(fitted, limit);
  }
  if (byteLength(fitted) <= MAX_ROW_BYTES) return fitted;
  fitted = {
    ...fitted,
    questions: fitted.questions.map((question) => ({
      ...question,
      options: question.options.map(({ description: _dropped, ...option }) => option),
    })),
  };
  return byteLength(fitted) <= MAX_ROW_BYTES ? fitted : withNoteLimit(fitted, 200);
}

export function buildSettledCard(
  card: AskCardData,
  settlement: {
    readonly status: Exclude<AskCardData["status"], "pending">;
    readonly settledAt: string;
    readonly answer?: string;
    readonly answers?: Record<string, HistoryQuestionAnswer>;
  },
): AskCardData {
  const { status, settledAt, answer = "" } = settlement;
  const explicit = settlement.answers ?? {};
  const answers = Object.keys(explicit).length
    ? explicit
    : inferHistoryAnswersFromResponseText(card.questions, answer);
  return fitRow({
    cardId: card.cardId,
    createdAt: card.createdAt,
    ...(card.summary ? { summary: card.summary } : {}),
    questions: card.questions,
    status,
    answeredAt: settledAt,
    ...(Object.keys(answers).length
      ? { answers }
      : answer
        ? { answeredText: answer.slice(0, 2_000) }
        : {}),
  });
}

/** Each card owns one row for life. Writing it again replaces the state and keeps its place. */
async function writeCardRow(handle: AgentHandle, card: AskCardData): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const write = handle.timeline
      .append({
        type: "plugin",
        id: card.cardId,
        kind: ASK_CARD_TIMELINE_KIND,
        version: ASK_CARD_TIMELINE_VERSION,
        data: card as unknown as MetadataJsonValue,
      })
      .then(() => true);
    const expired = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), WRITE_TIMEOUT_MS);
    });
    return await Promise.race([write, expired]);
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The host folds every row between a prompt and that turn's last reply into Steps, so a card
 * written during a turn would vanish when it ends. A queued message starts the next turn at once.
 */
async function isResting(
  handle: AgentHandle,
  agent: { readonly status: string; readonly activeTurn?: { readonly turnId: string } | null },
  endedTurnId?: string | null,
): Promise<boolean> {
  // The host can report the turn that just ended as active for a moment longer.
  const running = agent.activeTurn
    ? agent.activeTurn.turnId !== endedTurnId
    : endedTurnId === undefined && (agent.status === "running" || agent.status === "initializing");
  if (running) return false;
  if (!handle.queue?.list) return true;
  const queue = await handle.queue.list().catch(() => null);
  return queue !== null && queue.items.length === 0;
}

export async function publishSettledCard(
  handle: AgentHandle,
  agent: Parameters<typeof isResting>[1],
  card: AskCardData,
): Promise<boolean> {
  return (await isResting(handle, agent)) && (await writeCardRow(handle, card));
}

/** A refused answer leaves the card open. Its row must not claim otherwise if the card is cleared later. */
export async function withdrawSettledCard(handle: AgentHandle, card: AskCardData): Promise<void> {
  const { answers: _answers, answeredText: _text, answeredAt: _at, ...open } = card;
  await writeCardRow(handle, { ...open, status: "pending" });
}

export function waitingCards(metadata: Metadata): AskCardData[] {
  return parseSettledCards(metadata?.[UNPUBLISHED_CARDS_METADATA_KEY]);
}

/** Records `add` as waiting for its row, or drops any earlier state of `cardId`. */
export function buildWaitingCardsPatch(
  metadata: Metadata,
  cardId: string,
  add?: AskCardData,
): Record<string, MetadataJsonValue> {
  const existing = waitingCards(metadata);
  const next = existing.filter((card) => card.cardId !== cardId);
  if (!add && next.length === existing.length) return {};
  if (add) next.push(add);
  return {
    [UNPUBLISHED_CARDS_METADATA_KEY]: next.length
      ? (next.slice(-MAX_WAITING_CARDS) as unknown as MetadataJsonValue)
      : null,
  };
}

export async function publishWaitingCards(
  handle: AgentHandle,
  endedTurnId?: string | null,
): Promise<void> {
  const agent = (await handle.refresh())?.agent;
  const waiting = waitingCards(agent?.metadata);
  if (!agent || agent.archivedAt || !waiting.length) return;
  if (!(await isResting(handle, agent, endedTurnId))) return;
  const remaining: AskCardData[] = [];
  for (const card of waiting) {
    if (remaining.length || !(await writeCardRow(handle, card))) remaining.push(card);
  }
  if (remaining.length === waiting.length) return;
  await handle.setMetadata({
    [UNPUBLISHED_CARDS_METADATA_KEY]: remaining.length
      ? (remaining as unknown as MetadataJsonValue)
      : null,
  });
}
