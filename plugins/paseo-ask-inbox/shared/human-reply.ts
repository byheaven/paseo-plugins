import { CARD_ANSWER_MESSAGE_ID_PREFIX } from "./ask-card";
import { isCompactionUserMessage } from "./compaction";
import { SYSTEM_ENVELOPE_LEADING_TAGS } from "./question-parser";
import { isRecoverySyntheticMessageId } from "./recovery-contract";

interface TimelineCursor {
  readonly epoch: string;
  readonly seq: number;
}

interface TimelineItem {
  readonly type: string;
  readonly text?: unknown;
  readonly messageId?: string | null;
  readonly clientMessageId?: string | null;
}

interface TimelinePage {
  readonly error: string | null;
  readonly epoch: string;
  readonly staleCursor: boolean;
  readonly gap: boolean;
  readonly startCursor: TimelineCursor | null;
  readonly endCursor: TimelineCursor | null;
  readonly hasOlder: boolean;
  readonly hasNewer: boolean;
  readonly entries: ReadonlyArray<{
    readonly seqStart: number;
    readonly timestamp: string;
    readonly item: TimelineItem;
  }>;
}

/** The part of an agent handle's `timeline` this needs; server and app handles both satisfy it. */
interface TimelineReader {
  refetch(options: {
    direction: "tail" | "before" | "after";
    projection: "projected";
    cursor?: TimelineCursor;
    limit: number;
  }): Promise<TimelinePage>;
}

export interface HumanReply {
  readonly text: string;
  readonly messageId: string | null;
  readonly clientMessageId: string | null;
  readonly repliedAt: string;
}

const MACHINE_PROMPT_LEADING_RE = new RegExp(
  `^<(?:${[...SYSTEM_ENVELOPE_LEADING_TAGS, "paseo-system"].join("|")})\\b`,
);

function isMachinePrompt(text: string): boolean {
  const value = text.trim();
  if (MACHINE_PROMPT_LEADING_RE.test(value)) return true;
  return /(?:^|\n\n)<paseo-message\s+[^>]*\bkind="(?:agent-message|agent-notification|change-request-update|schedule)"[^>]*(?:\/>|>[\s\S]*<\/paseo-message>)$/.test(
    value,
  );
}

function isHumanMessage(item: TimelineItem): item is TimelineItem & { readonly text: string } {
  return (
    item.type === "user_message" &&
    typeof item.text === "string" &&
    !isRecoverySyntheticMessageId(item.clientMessageId) &&
    !isRecoverySyntheticMessageId(item.messageId) &&
    !isCompactionUserMessage(item) &&
    !isMachinePrompt(item.text)
  );
}

export function extractCardAnswerId(
  item: Pick<TimelineItem, "messageId" | "clientMessageId">,
): string | null {
  if (item.clientMessageId?.startsWith(CARD_ANSWER_MESSAGE_ID_PREFIX)) {
    return item.clientMessageId;
  }
  if (item.messageId?.startsWith(CARD_ANSWER_MESSAGE_ID_PREFIX)) {
    return item.messageId;
  }
  return null;
}

function isMatchingReply(item: TimelineItem, cardId?: string): item is TimelineItem & { readonly text: string } {
  if (!isHumanMessage(item)) return false;
  const cardAnswerId = extractCardAnswerId(item);
  if (cardAnswerId && (!cardId || cardAnswerId !== `${CARD_ANSWER_MESSAGE_ID_PREFIX}${cardId}`)) {
    return false;
  }
  return true;
}

export function isPlainFollowUp(item: TimelineItem): boolean {
  return isMatchingReply(item) && !!item.text.trim() && !item.text.trimStart().startsWith(">") &&
    ![item.clientMessageId, item.messageId].some(id => id?.startsWith("ask-inbox-note-"));
}

function isMatchingAnchorAssistant(
  row: TimelinePage["entries"][number],
  anchorText: string,
  createdMs: number,
): boolean {
  if (row.item.type !== "assistant_message" || typeof row.item.text !== "string") return false;
  if (row.item.text.trim() !== anchorText) return false;
  const rowMs = Date.parse(row.timestamp);
  if (!Number.isFinite(createdMs) || !Number.isFinite(rowMs)) return true;
  return Math.abs(rowMs - createdMs) <= 60_000;
}

function toHumanReply(row: TimelinePage["entries"][number], text: string): HumanReply {
  return {
    text,
    messageId: row.item.messageId ?? null,
    clientMessageId: row.item.clientMessageId ?? null,
    repliedAt: row.timestamp,
  };
}

/** The first message a person sent to the conversation after `createdAt` (or `cursor`), as its host recorded it. */
export async function firstHumanReply(
  timeline: TimelineReader,
  after: {
    readonly createdAt: string;
    readonly cursor?: TimelineCursor;
    readonly cardId?: string;
    readonly anchorText?: string;
  },
): Promise<HumanReply | undefined> {
  const { cursor, cardId } = after;
  const anchorText = after.anchorText?.trim() || "";
  const created = Date.parse(after.createdAt);

  if (cursor) {
    let page = await timeline.refetch({
      direction: "after",
      projection: "projected",
      cursor,
      limit: 128,
    });
    if (page.error) throw new Error(page.error);
    let intact = !page.staleCursor && !page.gap && page.epoch === cursor.epoch;
    while (intact) {
      for (const row of page.entries) {
        if (row.seqStart <= cursor.seq) continue;
        if (!isMatchingReply(row.item, cardId)) continue;
        return toHumanReply(row, row.item.text);
      }
      if (!page.hasNewer || !page.endCursor) return undefined;
      page = await timeline.refetch({
        direction: "after",
        projection: "projected",
        cursor: page.endCursor,
        limit: 128,
      });
      if (page.error) throw new Error(page.error);
      intact = !page.staleCursor && !page.gap && page.epoch === cursor.epoch;
    }
  }

  let page = await timeline.refetch({ direction: "tail", projection: "projected", limit: 128 });
  if (page.error) throw new Error(page.error);
  if (page.staleCursor || page.gap) {
    throw new Error("Timeline tail is incomplete");
  }
  const tailEpoch = page.epoch;
  const pages: TimelinePage["entries"][] = [];

  for (;;) {
    pages.push(page.entries);
    const foundAnchor =
      anchorText.length > 0 &&
      page.entries.some((row) => isMatchingAnchorAssistant(row, anchorText, created));
    const allStrictlyBefore =
      !anchorText &&
      page.entries.length > 0 &&
      Number.isFinite(created) &&
      page.entries.every((row) => {
        const ts = Date.parse(row.timestamp);
        return Number.isFinite(ts) && ts < created;
      });
    const allBeforeAnchorWindow =
      Boolean(anchorText) &&
      page.entries.length > 0 &&
      Number.isFinite(created) &&
      page.entries.every((row) => {
        const ts = Date.parse(row.timestamp);
        return Number.isFinite(ts) && ts < created - 60_000;
      });

    if (foundAnchor || allStrictlyBefore || allBeforeAnchorWindow || !page.hasOlder || !page.startCursor) {
      break;
    }
    page = await timeline.refetch({
      direction: "before",
      projection: "projected",
      cursor: page.startCursor,
      limit: 128,
    });
    if (page.error) throw new Error(page.error);
    if (page.staleCursor || page.gap || page.epoch !== tailEpoch) {
      throw new Error("Timeline changed while scanning");
    }
  }

  const chronological: TimelinePage["entries"][number][] = [];
  for (let i = pages.length - 1; i >= 0; i--) {
    chronological.push(...pages[i]!);
  }

  let anchorIdx = -1;
  if (anchorText) {
    let bestDelta = Number.POSITIVE_INFINITY;
    for (let i = 0; i < chronological.length; i++) {
      const row = chronological[i]!;
      if (!isMatchingAnchorAssistant(row, anchorText, created)) continue;
      if (!Number.isFinite(created)) {
        // Without a timestamp anchor, fall back to the most recent matching assistant message.
        anchorIdx = i;
        continue;
      }
      const rowMs = Date.parse(row.timestamp);
      const delta = Number.isFinite(rowMs) ? Math.abs(rowMs - created) : Number.POSITIVE_INFINITY;
      // Pick the closest timestamp match (preferring the earlier occurrence on exact tie) so an
      // earlier question never jumps across its own reply onto a later identical question.
      if (delta < bestDelta) {
        bestDelta = delta;
        anchorIdx = i;
      }
    }
  }

  if (anchorIdx >= 0) {
    for (let i = anchorIdx + 1; i < chronological.length; i++) {
      const row = chronological[i]!;
      if (isMatchingReply(row.item, cardId)) {
        return toHumanReply(row, row.item.text);
      }
    }
    return undefined;
  }

  for (const row of chronological) {
    const rowMs = Date.parse(row.timestamp);
    if (!Number.isFinite(rowMs) || rowMs <= created) continue;
    if (isMatchingReply(row.item, cardId)) {
      return toHumanReply(row, row.item.text);
    }
  }
  return undefined;
}

function extractExplicitCardAnswerId(
  item: TimelineItem,
  pendingByExpectedId: ReadonlyMap<string, unknown>,
): string | null {
  if (item.type !== "user_message" || typeof item.text !== "string") return null;
  if (item.clientMessageId && pendingByExpectedId.has(item.clientMessageId)) {
    return item.clientMessageId;
  }
  if (item.messageId && pendingByExpectedId.has(item.messageId)) {
    return item.messageId;
  }
  return null;
}

export interface ExplicitCardAnswerTarget {
  readonly cardId: string;
  readonly createdAt: string;
  readonly cursor?: TimelineCursor;
}

/**
 * Finds explicit interactive-card submissions (`ask-inbox:answer:<cardId>`) for a batch of cards
 * in a single shared timeline scan. Never matches annotations, bare quotes, or freeform messages.
 */
export async function findExplicitCardAnswers(
  timeline: TimelineReader,
  targets: readonly ExplicitCardAnswerTarget[],
): Promise<Map<string, HumanReply>> {
  const matches = new Map<string, HumanReply>();
  if (targets.length === 0) return matches;

  const pendingByExpectedId = new Map<
    string,
    ExplicitCardAnswerTarget & { readonly createdMs: number }
  >();
  for (const target of targets) {
    pendingByExpectedId.set(`${CARD_ANSWER_MESSAGE_ID_PREFIX}${target.cardId}`, {
      ...target,
      createdMs: Date.parse(target.createdAt),
    });
  }

  // Fast path: when every card shares one cursor epoch, walk forward once from the earliest cursor.
  const firstEpoch = targets[0]?.cursor?.epoch;
  if (firstEpoch && targets.every((t) => t.cursor?.epoch === firstEpoch)) {
    let earliestSeq = targets[0]!.cursor!.seq;
    for (const target of targets) {
      if (target.cursor!.seq < earliestSeq) earliestSeq = target.cursor!.seq;
    }
    let page = await timeline.refetch({
      direction: "after",
      projection: "projected",
      cursor: { epoch: firstEpoch, seq: earliestSeq },
      limit: 128,
    });
    if (page.error) throw new Error(page.error);
    let intact = !page.staleCursor && !page.gap && page.epoch === firstEpoch;
    while (intact) {
      for (const row of page.entries) {
        const expectedId = extractExplicitCardAnswerId(row.item, pendingByExpectedId);
        if (!expectedId) continue;
        const target = pendingByExpectedId.get(expectedId)!;
        if (target.cursor && row.seqStart <= target.cursor.seq) continue;
        matches.set(target.cardId, toHumanReply(row, (row.item as { text: string }).text));
        pendingByExpectedId.delete(expectedId);
      }
      if (pendingByExpectedId.size === 0 || !page.hasNewer) return matches;
      if (!page.endCursor) throw new Error("Missing cursor for newer timeline entries");
      page = await timeline.refetch({
        direction: "after",
        projection: "projected",
        cursor: page.endCursor,
        limit: 128,
      });
      if (page.error) throw new Error(page.error);
      intact = !page.staleCursor && !page.gap && page.epoch === firstEpoch;
    }
  }

  // Shared tail-backward fallback pass for all remaining unfound cards.
  let page = await timeline.refetch({ direction: "tail", projection: "projected", limit: 128 });
  if (page.error) throw new Error(page.error);
  if (page.staleCursor || page.gap) {
    throw new Error("Timeline tail is incomplete");
  }
  const tailEpoch = page.epoch;

  for (;;) {
    let minSeqOnPage = Number.POSITIVE_INFINITY;
    for (const row of page.entries) {
      if (row.seqStart < minSeqOnPage) minSeqOnPage = row.seqStart;
      const expectedId = extractExplicitCardAnswerId(row.item, pendingByExpectedId);
      if (!expectedId) continue;
      const target = pendingByExpectedId.get(expectedId)!;
      if (target.cursor && target.cursor.epoch === tailEpoch && row.seqStart <= target.cursor.seq) {
        continue;
      }
      matches.set(target.cardId, toHumanReply(row, (row.item as { text: string }).text));
      pendingByExpectedId.delete(expectedId);
    }
    if (pendingByExpectedId.size === 0 || !page.hasOlder) break;
    if (!page.startCursor) throw new Error("Missing cursor for older timeline entries");
    const allRemainingPastBoundary =
      page.entries.length > 0 &&
      Array.from(pendingByExpectedId.values()).every((target) => {
        if (target.cursor && target.cursor.epoch === tailEpoch) {
          return minSeqOnPage <= target.cursor.seq;
        }
        return (
          Number.isFinite(target.createdMs) &&
          page.entries.every((row) => {
            const ts = Date.parse(row.timestamp);
            return Number.isFinite(ts) && ts < target.createdMs - 60_000;
          })
        );
      });
    if (allRemainingPastBoundary) {
      break;
    }
    page = await timeline.refetch({
      direction: "before",
      projection: "projected",
      cursor: page.startCursor,
      limit: 128,
    });
    if (page.error) throw new Error(page.error);
    if (page.staleCursor || page.gap || page.epoch !== tailEpoch) {
      throw new Error("Timeline changed while scanning");
    }
  }

  return matches;
}

/**
 * Finds an explicit interactive-card submission (`ask-inbox:answer:<cardId>`) recorded in the
 * timeline. Never matches annotations, bare quotes, or freeform chat messages.
 */
export async function findExplicitCardAnswer(
  timeline: TimelineReader,
  target: ExplicitCardAnswerTarget,
): Promise<HumanReply | undefined> {
  const results = await findExplicitCardAnswers(timeline, [target]);
  return results.get(target.cardId);
}
