import { isCompactionUserMessage } from "./compaction";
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

function isMachinePrompt(text: string): boolean {
  const value = text.trim();
  if (/^<(?:system-reminder|chat-history-summary|paseo-system)\b/.test(value)) return true;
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

function isMatchingReply(item: TimelineItem, cardId?: string): item is TimelineItem & { readonly text: string } {
  if (!isHumanMessage(item)) return false;
  const replyId = item.clientMessageId ?? item.messageId;
  if (cardId && replyId?.startsWith("ask-inbox:answer:") && replyId !== "ask-inbox:answer:" + cardId) {
    return false;
  }
  return true;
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
    for (let i = chronological.length - 1; i >= 0; i--) {
      if (isMatchingAnchorAssistant(chronological[i]!, anchorText, created)) {
        anchorIdx = i;
        break;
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

function isExplicitCardAnswerItem(
  item: TimelineItem,
  expectedId: string,
): item is TimelineItem & { readonly text: string } {
  if (item.type !== "user_message" || typeof item.text !== "string") return false;
  return item.clientMessageId === expectedId || item.messageId === expectedId;
}

/**
 * Finds an explicit interactive-card submission (`ask-inbox:answer:<cardId>`) recorded in the
 * timeline. Never matches annotations, bare quotes, or freeform chat messages.
 */
export async function findExplicitCardAnswer(
  timeline: TimelineReader,
  target: {
    readonly cardId: string;
    readonly createdAt: string;
    readonly cursor?: TimelineCursor;
  },
): Promise<HumanReply | undefined> {
  const expectedId = `ask-inbox:answer:${target.cardId}`;
  const { cursor } = target;
  const created = Date.parse(target.createdAt);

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
        if (isExplicitCardAnswerItem(row.item, expectedId)) {
          return toHumanReply(row, row.item.text);
        }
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
    for (const row of page.entries) {
      if (isExplicitCardAnswerItem(row.item, expectedId)) {
        return toHumanReply(row, row.item.text);
      }
    }
    const allBeforeCard =
      page.entries.length > 0 &&
      Number.isFinite(created) &&
      page.entries.every((row) => {
        const ts = Date.parse(row.timestamp);
        return Number.isFinite(ts) && ts < created - 60_000;
      });
    if (allBeforeCard || !page.hasOlder || !page.startCursor) {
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

  return undefined;
}
