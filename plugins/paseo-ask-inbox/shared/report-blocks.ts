import { collectCompactionTurnIds, isCompactionUserMessage } from "./compaction";
import { tokenizeMarkdownBlocks } from "./markdown-blocks";
import { asyncQuestionTool } from "./native-questions";
import { fingerprintString, isSystemEnvelope } from "./question-parser";
import { buildConciseBlockQuote, cleanPlainExcerpt } from "./quote-anchor";
import type { ProjectedTimelineRow, ReportBlock, ReportBlockKind } from "./types";

const MAX_SUMMARY_LEN = 120;

export function isNoReplyText(text: string): boolean {
  const cleaned = text.trim().replace(/^[`*_\s]+|[`*_\s.。!！]+$/g, "");
  return cleaned === "NO_REPLY";
}

function makeBlock(index: number, kind: ReportBlockKind, markdown: string, level?: number): ReportBlock {
  const trimmed = markdown.trim();
  const quoteText = buildConciseBlockQuote(kind, trimmed) || cleanPlainExcerpt(trimmed, 58);
  return {
    id: `blk-${index}-${fingerprintString(trimmed)}`,
    kind,
    ...(level !== undefined ? { level } : {}),
    markdown: trimmed,
    quoteText,
  };
}

/**
 * Adapts the shared Markdown block tokenizer to the closed `ReportBlockKind` snapshot
 * contract (dropping `hr`, mapping `math` to `paragraph`, and preserving `blk-` IDs).
 */
export function parseReportBlocks(source: string): ReportBlock[] {
  const blocks: ReportBlock[] = [];
  for (const token of tokenizeMarkdownBlocks(source)) {
    if (token.kind === "hr") continue;
    const kind: ReportBlockKind = token.kind === "math" ? "paragraph" : token.kind;
    blocks.push(makeBlock(blocks.length, kind, token.markdown, token.level));
  }
  return blocks;
}

export function summarizeReport(blocks: readonly ReportBlock[], rawText: string): string {
  const firstMeaningful =
    blocks.find((blk) => blk.kind === "heading" || blk.kind === "paragraph" || blk.kind === "list-item") ??
    blocks[0];
  return cleanPlainExcerpt(firstMeaningful?.markdown ?? rawText, MAX_SUMMARY_LEN);
}

export interface ExtractedAssistantReply {
  repliedAtMs: number;
  repliedAtIso: string;
  replyText: string;
  seqStart?: number;
  messageId?: string;
  turnId?: string | null;
}

export function turnHasAsyncQuestion(entries: readonly ProjectedTimelineRow[], turnId?: string | null): boolean {
  return Boolean(turnId && entries.some(row => row.turnId === turnId &&
    row.item.type === "tool_call" && asyncQuestionTool(row.item) === "request_user_input_async"));
}

export function extractLatestAssistantReply(
  entries: readonly ProjectedTimelineRow[],
  lastUserMessageAtMs: number,
): ExtractedAssistantReply | null {
  const compactionTurns = collectCompactionTurnIds(entries);
  let lastAssistantIndex = -1;
  let lastAssistantAtMs = 0;
  let lastAssistantAtIso = "";
  let lastAssistantText = "";
  let lastAssistantSeqStart: number | undefined;
  let lastAssistantMessageId: string | undefined;
  let lastAssistantTurnId: string | null | undefined;

  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    if (entry.turnId && compactionTurns.has(entry.turnId)) continue;
    const item = entry.item;
    if (
      item.type === "assistant_message" &&
      typeof item.text === "string" &&
      !isSystemEnvelope(item.text)
    ) {
      const ts = Date.parse(entry.timestamp);
      lastAssistantIndex = i;
      lastAssistantAtMs = Number.isFinite(ts) ? ts : 0;
      lastAssistantAtIso = entry.timestamp || "";
      lastAssistantText = item.text;
      lastAssistantSeqStart = typeof entry.seqStart === "number" ? entry.seqStart : undefined;
      lastAssistantMessageId =
        typeof item.messageId === "string" && item.messageId.trim() ? item.messageId : undefined;
      lastAssistantTurnId = entry.turnId ?? null;
    }
  }

  if (lastAssistantIndex < 0 || !lastAssistantText.trim()) return null;
  if (turnHasAsyncQuestion(entries, lastAssistantTurnId)) return null;

  let trailingIgnoredUserMs = 0;
  for (let i = lastAssistantIndex + 1; i < entries.length; i++) {
    const entry = entries[i]!;
    if (entry.item.type === "user_message") {
      const isIgnored =
        isCompactionUserMessage(entry.item) ||
        (typeof entry.item.text === "string" && isSystemEnvelope(entry.item.text));
      if (!isIgnored) {
        return null;
      }
      const ts = Date.parse(entry.timestamp);
      if (Number.isFinite(ts) && ts > trailingIgnoredUserMs) {
        trailingIgnoredUserMs = ts;
      }
    }
  }

  const allowedUserBoundaryMs =
    trailingIgnoredUserMs > 0
      ? Math.max(lastAssistantAtMs + 1000, trailingIgnoredUserMs + 5_000)
      : lastAssistantAtMs + 1000;
  if (
    lastUserMessageAtMs > 0 &&
    lastAssistantAtMs > 0 &&
    lastUserMessageAtMs > allowedUserBoundaryMs
  ) {
    return null;
  }

  const resolvedMs = lastAssistantAtMs || Date.now();
  return {
    repliedAtMs: resolvedMs,
    repliedAtIso: lastAssistantAtIso || new Date(resolvedMs).toISOString(),
    replyText: lastAssistantText,
    ...(lastAssistantSeqStart !== undefined ? { seqStart: lastAssistantSeqStart } : {}),
    ...(lastAssistantMessageId ? { messageId: lastAssistantMessageId } : {}),
    ...(lastAssistantTurnId !== undefined ? { turnId: lastAssistantTurnId } : {}),
  };
}

/**
 * Finds the most recent substantive unread assistant report that precedes a trailing user message,
 * so server-side turn hooks can still settle a report even if the indexer cache missed it.
 */
export function extractPriorUnreadReport(
  entries: readonly ProjectedTimelineRow[],
  existingReadAtMs: number,
): ExtractedAssistantReply | null {
  const compactionTurns = collectCompactionTurnIds(entries);
  let sawLaterUserMessage = false;
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i]!;
    if (entry.turnId && compactionTurns.has(entry.turnId)) continue;
    const item = entry.item;
    if (item.type === "user_message" && typeof item.text === "string") {
      if (!isCompactionUserMessage(item) && !isSystemEnvelope(item.text)) {
        sawLaterUserMessage = true;
      }
      continue;
    }
    if (!sawLaterUserMessage) continue;
    if (
      item.type === "assistant_message" &&
      typeof item.text === "string" &&
      item.text.trim() &&
      !isSystemEnvelope(item.text) &&
      !isNoReplyText(item.text)
    ) {
      const ts = Date.parse(entry.timestamp);
      if (!Number.isFinite(ts) || ts <= 0) continue;
      if (existingReadAtMs > 0 && ts <= existingReadAtMs + 1000) return null;
      return {
        repliedAtMs: ts,
        repliedAtIso: entry.timestamp || new Date(ts).toISOString(),
        replyText: item.text,
        ...(entry.turnId ? { turnId: entry.turnId } : {}),
        ...(typeof entry.seqStart === "number" ? { seqStart: entry.seqStart } : {}),
        ...(typeof item.messageId === "string" && item.messageId.trim()
          ? { messageId: item.messageId }
          : {}),
      };
    }
  }
  return null;
}
