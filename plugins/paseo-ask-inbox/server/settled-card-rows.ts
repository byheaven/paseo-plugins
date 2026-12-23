import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import {
  ASK_CARD_TIMELINE_KIND,
  ASK_CARD_TIMELINE_VERSION,
  DISMISSED_CARDS_METADATA_KEY,
  parseSettledCards,
  UNPUBLISHED_CARDS_METADATA_KEY,
  type AskCardData,
} from "../shared/ask-card";
import type { HistoryQuestionAnswer, MetadataJsonValue } from "../shared/types";

type AgentHandle = ReturnType<PluginHandlerContext["paseo"]["agents"]["ref"]>;
type Metadata = Readonly<Record<string, unknown>> | null | undefined;
type RowPlace = Pick<AskCardData, "rowId" | "rowPlaced">;

/** The host rejects a row whose data is larger. */
const MAX_ROW_BYTES = 64 * 1024;
const MAX_WAITING_CARDS = 200;
const WRITE_TIMEOUT_MS = 1_500;
const SHORTENED = "…（完整内容见你的回复消息）";

function byteLength(card: AskCardData): number {
  return Buffer.byteLength(JSON.stringify(card));
}

function withNoteLimit(card: AskCardData, limit: number): AskCardData {
  if (!card.answers) return card;
  const answers = Object.entries(card.answers).map(([id, answer]) => {
    const { customText } = answer;
    const shortened =
      customText.length > limit ? `${customText.slice(0, limit)}${SHORTENED}` : customText;
    return [id, { ...answer, customText: shortened }] as const;
  });
  return { ...card, answers: Object.fromEntries(answers) };
}

/** The answer itself is also a message, so notes and descriptions can shrink before any choice does. */
function fitRow(card: AskCardData): AskCardData {
  if (byteLength(card) <= MAX_ROW_BYTES) return card;
  for (const limit of [6_000, 4_000, 2_000, 1_000]) {
    const shortened = withNoteLimit(card, limit);
    if (byteLength(shortened) <= MAX_ROW_BYTES) return shortened;
  }
  const plain = {
    ...card,
    questions: card.questions.map((question) => ({
      ...question,
      options: question.options.map(({ description: _dropped, ...option }) => option),
    })),
  };
  const shortened = withNoteLimit(plain, 1_000);
  return byteLength(shortened) <= MAX_ROW_BYTES ? shortened : withNoteLimit(plain, 200);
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
  const { status, settledAt, answer = "", answers = {} } = settlement;
  return {
    ...fitRow({
      cardId: card.cardId,
      createdAt: card.createdAt,
      ...(card.summary ? { summary: card.summary } : {}),
      questions: card.questions,
      status,
      answeredAt: settledAt,
      // Apps from before structured answers read only the text.
      ...(answer ? { answeredText: answer.slice(0, 2_000) } : {}),
      ...(Object.keys(answers).length ? { answers } : {}),
    }),
    ...rowPlaceOf(card),
  };
}

export function rowPlaceOf({ rowId, rowPlaced }: RowPlace): RowPlace {
  return { ...(rowId ? { rowId } : {}), ...(rowPlaced ? { rowPlaced } : {}) };
}

async function writeRow(handle: AgentHandle, rowId: string, data: AskCardData): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      handle.timeline.append({
        type: "plugin",
        id: rowId,
        kind: ASK_CARD_TIMELINE_KIND,
        version: ASK_CARD_TIMELINE_VERSION,
        data: data as unknown as MetadataJsonValue,
      }),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("timeline write timed out")), WRITE_TIMEOUT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The host folds every row between a prompt and that turn's last reply into Steps, so a row first
 * written during a turn would vanish when it ends. Returns a mark that changes with every prompt,
 * or null while a turn runs or a queued message is about to start one.
 */
async function restingMark(
  handle: AgentHandle,
  endedTurnId?: string | null,
): Promise<string | null> {
  const agent = (await handle.refresh())?.agent;
  if (!agent || agent.archivedAt) return null;
  // The host can report the turn that just ended as active for a moment longer.
  const running = agent.activeTurn
    ? agent.activeTurn.turnId !== endedTurnId
    : endedTurnId === undefined && (agent.status === "running" || agent.status === "initializing");
  if (running) return null;
  if (handle.queue?.list) {
    const queue = await handle.queue.list();
    // Stopping a turn holds the queue until the person continues, so nothing is about to start.
    if (queue.items.length > 0 && !queue.held) return null;
  }
  return `at:${agent.lastUserMessageAt ?? ""}`;
}

/**
 * Takes the card's place in the conversation with a row no app shows. The visible state replaces it
 * later, because a row keeps its place for life. A place that may be inside a turn is given up.
 */
export async function reserveCardRow(
  handle: AgentHandle,
  card: AskCardData,
  endedTurnId?: string | null,
): Promise<{ readonly place: RowPlace; readonly outcome: "placed" | "busy" | "failed" }> {
  if (card.rowPlaced) return { place: rowPlaceOf(card), outcome: "placed" };
  const elsewhere = { rowId: `${card.cardId}:${Date.now().toString(36)}` };
  try {
    const before = await restingMark(handle, endedTurnId);
    if (!before) return { place: rowPlaceOf(card), outcome: "busy" };
    const rowId = card.rowId ?? card.cardId;
    await writeRow(handle, rowId, {
      cardId: card.cardId,
      createdAt: card.createdAt,
      rowId,
      questions: card.questions.slice(0, 1),
      status: "pending",
      reason: "relocated",
    });
    return before === (await restingMark(handle, endedTurnId))
      ? { place: { rowId, rowPlaced: true }, outcome: "placed" }
      : { place: elsewhere, outcome: "busy" };
  } catch {
    // The write may still land later, at a place nobody checked.
    return { place: elsewhere, outcome: "failed" };
  }
}

export function waitingCards(metadata: Metadata): AskCardData[] {
  return parseSettledCards(metadata?.[UNPUBLISHED_CARDS_METADATA_KEY]);
}

function waitingCardsPatch(cards: readonly AskCardData[]): Record<string, MetadataJsonValue> {
  return {
    [UNPUBLISHED_CARDS_METADATA_KEY]: cards.length
      ? (cards.slice(-MAX_WAITING_CARDS) as unknown as MetadataJsonValue)
      : null,
  };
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
  return waitingCardsPatch(add ? [...next, add] : next);
}

/** An ignored card can be reopened, and must then find the row it already has. */
function dismissedPlacesPatch(
  metadata: Metadata,
  places: ReadonlyMap<string, RowPlace>,
): Record<string, MetadataJsonValue> {
  const stored = metadata?.[DISMISSED_CARDS_METADATA_KEY];
  if (!Array.isArray(stored)) return {};
  let changed = false;
  const next = stored.map((card: unknown) => {
    const place =
      card && typeof card === "object" && "cardId" in card
        ? places.get(String(card.cardId))
        : undefined;
    if (!place) return card;
    changed = true;
    return { ...(card as object), ...place };
  });
  return changed ? { [DISMISSED_CARDS_METADATA_KEY]: next as MetadataJsonValue } : {};
}

/** Returns false when a row could not be written although the conversation rests. */
export async function publishWaitingCards(
  handle: AgentHandle,
  endedTurnId?: string | null,
): Promise<boolean> {
  const agent = (await handle.refresh())?.agent;
  const waiting = waitingCards(agent?.metadata);
  if (!agent || agent.archivedAt || !waiting.length) return true;
  const remaining: AskCardData[] = [];
  const places = new Map<string, RowPlace>();
  let busy = false;
  let failed = false;
  for (const card of waiting) {
    if (busy && !card.rowPlaced) {
      remaining.push(card);
      continue;
    }
    const { place, outcome } = await reserveCardRow(handle, card, endedTurnId);
    const { rowPlaced: _placed, ...data } = { ...card, rowId: place.rowId };
    const written =
      outcome === "placed" &&
      (await writeRow(handle, data.rowId ?? card.cardId, data).then(
        () => true,
        () => false,
      ));
    if (written || place.rowId !== card.rowId || place.rowPlaced !== card.rowPlaced) {
      places.set(card.cardId, place);
    }
    if (written) continue;
    busy ||= outcome === "busy";
    failed ||= outcome !== "busy";
    remaining.push({ ...data, ...place });
  }
  if (places.size) {
    await handle.setMetadata({
      ...waitingCardsPatch(remaining),
      ...dismissedPlacesPatch(agent.metadata, places),
    });
  }
  return !failed;
}
