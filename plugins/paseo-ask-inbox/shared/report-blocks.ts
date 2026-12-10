import { formatDailyBoardSummary, parseDailyBoard } from "./daily-board";
import { collectCompactionTurnIds, isCompactionUserMessage } from "./compaction";
import { fingerprintString, isSystemEnvelope } from "./question-parser";
import type { ProjectedTimelineRow, ReportBlock, ReportBlockKind } from "./types";

const MAX_QUOTE_LEN = 220;
const MAX_SUMMARY_LEN = 120;

export function isNoReplyText(text: string): boolean {
  const cleaned = text.trim().replace(/^[`*_\s]+|[`*_\s.。!！]+$/g, "");
  return cleaned === "NO_REPLY";
}

function cleanQuoteExcerpt(markdown: string): string {
  const stripped = markdown
    .replace(/^#{1,6}\s+/, "")
    .replace(/^\s*>\s?/gm, "")
    .replace(/```[\w-]*\n?/g, "")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
  if (stripped.length <= MAX_QUOTE_LEN) return stripped;
  return `${stripped.slice(0, MAX_QUOTE_LEN - 1)}…`;
}

function makeBlock(index: number, kind: ReportBlockKind, markdown: string, level?: number): ReportBlock {
  const trimmed = markdown.trim();
  const quoteText = cleanQuoteExcerpt(trimmed) || trimmed.slice(0, MAX_QUOTE_LEN);
  return {
    id: `blk-${index}-${fingerprintString(trimmed)}`,
    kind,
    ...(level !== undefined ? { level } : {}),
    markdown: trimmed,
    quoteText,
  };
}

function isFenceOpen(line: string): { marker: string; length: number } | null {
  const match = /^ {0,3}(`{3,}|~{3,})/.exec(line);
  if (!match) return null;
  return { marker: match[1]!.charAt(0), length: match[1]!.length };
}

function isFenceClose(line: string, fence: { marker: string; length: number }): boolean {
  const match = /^ {0,3}(`+|~+)[ \t]*$/.exec(line);
  return Boolean(match && match[1]!.charAt(0) === fence.marker && match[1]!.length >= fence.length);
}

function isHeadingLine(line: string): number | null {
  const match = /^ {0,3}(#{1,6})\s+\S/.exec(line);
  return match ? match[1]!.length : null;
}

function isHorizontalRule(line: string): boolean {
  return /^ {0,3}(?:[-*_][ \t]*){3,}$/.test(line);
}

function isTableLine(line: string): boolean {
  const trimmed = line.trim();
  return trimmed.includes("|") && (/^\|/.test(trimmed) || /\|$/.test(trimmed));
}

function isListItemStart(line: string): boolean {
  return /^ {0,3}(?:[-*+]|\d+[.)])\s+\S/.test(line);
}

function isBlockquoteLine(line: string): boolean {
  return /^ {0,3}>/.test(line);
}

export function parseReportBlocks(source: string): ReportBlock[] {
  const lines = source.split(/\r\n|\r|\n/);
  const blocks: ReportBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    if (!line.trim() || isHorizontalRule(line)) {
      i += 1;
      continue;
    }

    const fence = isFenceOpen(line);
    if (fence) {
      const buf = [line];
      i += 1;
      while (i < lines.length) {
        buf.push(lines[i]!);
        if (isFenceClose(lines[i]!, fence)) {
          i += 1;
          break;
        }
        i += 1;
      }
      blocks.push(makeBlock(blocks.length, "code", buf.join("\n")));
      continue;
    }

    const headingLevel = isHeadingLine(line);
    if (headingLevel !== null) {
      blocks.push(makeBlock(blocks.length, "heading", line, headingLevel));
      i += 1;
      continue;
    }

    if (isTableLine(line)) {
      const buf = [line];
      i += 1;
      while (i < lines.length && lines[i]!.trim() && isTableLine(lines[i]!)) {
        buf.push(lines[i]!);
        i += 1;
      }
      blocks.push(makeBlock(blocks.length, "table", buf.join("\n")));
      continue;
    }

    if (isBlockquoteLine(line)) {
      const buf = [line];
      i += 1;
      while (i < lines.length && isBlockquoteLine(lines[i]!)) {
        buf.push(lines[i]!);
        i += 1;
      }
      blocks.push(makeBlock(blocks.length, "quote", buf.join("\n")));
      continue;
    }

    if (isListItemStart(line)) {
      const buf = [line];
      i += 1;
      while (i < lines.length) {
        const next = lines[i]!;
        if (!next.trim()) break;
        if (
          isListItemStart(next) ||
          isHeadingLine(next) !== null ||
          isFenceOpen(next) ||
          isTableLine(next) ||
          isHorizontalRule(next)
        ) {
          break;
        }
        if (/^(?: {2,}|\t)/.test(next) || !isBlockquoteLine(next)) {
          buf.push(next);
          i += 1;
          continue;
        }
        break;
      }
      blocks.push(makeBlock(blocks.length, "list-item", buf.join("\n")));
      continue;
    }

    const buf = [line];
    i += 1;
    while (i < lines.length) {
      const next = lines[i]!;
      if (
        !next.trim() ||
        isHorizontalRule(next) ||
        isHeadingLine(next) !== null ||
        isFenceOpen(next) ||
        isTableLine(next) ||
        isBlockquoteLine(next) ||
        isListItemStart(next)
      ) {
        break;
      }
      buf.push(next);
      i += 1;
    }
    blocks.push(makeBlock(blocks.length, "paragraph", buf.join("\n")));
  }

  return blocks;
}

export function summarizeReport(blocks: readonly ReportBlock[], rawText: string): string {
  const board = parseDailyBoard(rawText, blocks);
  if (board) {
    const boardSummary = formatDailyBoardSummary(board);
    if (boardSummary.length <= MAX_SUMMARY_LEN) return boardSummary;
    return `${boardSummary.slice(0, MAX_SUMMARY_LEN - 1)}…`;
  }
  const firstMeaningful =
    blocks.find((blk) => blk.kind === "heading" || blk.kind === "paragraph" || blk.kind === "list-item") ??
    blocks[0];
  const candidate = (firstMeaningful?.quoteText ?? rawText).replace(/\s+/g, " ").trim();
  if (candidate.length <= MAX_SUMMARY_LEN) return candidate;
  return `${candidate.slice(0, MAX_SUMMARY_LEN - 1)}…`;
}

export function formatAnnotatedReply(
  blocks: readonly ReportBlock[],
  annotations: Readonly<Record<string, string>>,
  generalNote: string,
): string {
  const sections: string[] = [];
  for (const block of blocks) {
    const note = annotations[block.id]?.trim();
    if (!note) continue;
    const quoted = block.quoteText
      .split(/\r?\n/)
      .map((line) => `> ${line}`)
      .join("\n");
    sections.push(`${quoted}\n\n${note}`);
  }
  const trimmedGeneral = generalNote.trim();
  if (trimmedGeneral) {
    sections.push(trimmedGeneral);
  }
  return sections.join("\n\n");
}

export function extractLatestAssistantReply(
  entries: readonly ProjectedTimelineRow[],
  lastUserMessageAtMs: number,
): { repliedAtMs: number; repliedAtIso: string; replyText: string } | null {
  const compactionTurns = collectCompactionTurnIds(entries);
  let lastAssistantIndex = -1;
  let lastAssistantAtMs = 0;
  let lastAssistantAtIso = "";
  let lastAssistantText = "";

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
    }
  }

  if (lastAssistantIndex < 0 || !lastAssistantText.trim()) return null;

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
  };
}
