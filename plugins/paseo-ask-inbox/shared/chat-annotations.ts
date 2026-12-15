import { z } from "zod";
import { fingerprintString, isSystemEnvelope } from "./question-parser";

export const CHAT_ANNOTATION_TIMELINE_KIND = "ask-inbox-chat-message";
export const CHAT_ANNOTATION_TIMELINE_VERSION = 1;

export const chatAnnotationTimelineDataSchema = z.object({
  text: z.string(),
  messageId: z.string().optional(),
  contentHash: z.string(),
});

export type ChatAnnotationTimelineData = z.output<typeof chatAnnotationTimelineDataSchema>;

export type ChatBlockKind =
  | "heading"
  | "paragraph"
  | "list-item"
  | "quote"
  | "code"
  | "table"
  | "math"
  | "hr";

export interface ChatBlock {
  readonly id: string;
  readonly index: number;
  readonly kind: ChatBlockKind;
  readonly level?: number;
  readonly markdown: string;
  readonly quoteText: string;
  readonly annotatable: boolean;
  readonly swipeable: boolean;
  readonly listOrdered?: boolean;
  readonly listNumber?: number;
}

export interface ChatAnnotationEntry {
  readonly id: string;
  readonly serverId: string;
  readonly agentId: string;
  readonly messageKey: string;
  readonly messageOrder: number;
  readonly blockId: string;
  readonly blockIndex: number;
  readonly blockKind: ChatBlockKind;
  readonly quoteText: string;
  readonly fullBlockQuoteText: string;
  readonly isPartialQuote: boolean;
  readonly note: string;
  readonly createdAt: number;
  readonly updatedAt: number;
}

const MAX_BLOCK_QUOTE_LEN = 260;
const MAX_SELECTION_QUOTE_LEN = 600;
const MAX_CODE_QUOTE_LINES = 10;
const MAX_TABLE_QUOTE_LINES = 5;

function isFenceOpen(line: string): { indent: number; marker: string; length: number } | null {
  const match = /^( *)((`{3,}|~{3,}))/.exec(line);
  if (!match) return null;
  const indent = match[1]!.length;
  const run = match[2]!;
  const marker = run.charAt(0);
  // Backtick info strings cannot contain backticks in CommonMark.
  if (marker === "`" && line.slice(indent + run.length).includes("`")) {
    return null;
  }
  return { indent, marker, length: run.length };
}

function isTopLevelFenceOpen(line: string): { marker: string; length: number } | null {
  const fence = isFenceOpen(line);
  if (!fence || fence.indent > 3) return null;
  return { marker: fence.marker, length: fence.length };
}

function isFenceClose(line: string, fence: { marker: string; length: number }, maxIndent = 3): boolean {
  const match = /^( *)(`+|~+)[ \t]*$/.exec(line);
  if (!match) return false;
  return (
    match[1]!.length <= maxIndent &&
    match[2]!.charAt(0) === fence.marker &&
    match[2]!.length >= fence.length
  );
}

function isHeadingLine(line: string): number | null {
  const match = /^ {0,3}(#{1,6})(?:\s|$)/.exec(line);
  if (!match) return null;
  // Require at least one non-space character after `#` to treat as ATX heading.
  if (!/^ {0,3}#{1,6}\s+\S/.test(line)) return null;
  return match[1]!.length;
}

function isHorizontalRule(line: string): boolean {
  return /^ {0,3}(?:[-*_][ \t]*){3,}$/.test(line);
}

function isMathFenceLine(line: string): boolean {
  return /^ {0,3}\$\$[ \t]*$/.test(line);
}

function isTableSeparatorLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes("-")) return false;
  if (!/^\|?[\s:|-]+\|?$/.test(trimmed)) return false;
  const cells = trimmed.replace(/^\||\|$/g, "").split("|");
  return cells.length >= 1 && cells.some((cell) => /^[\s]*:?-{3,}:?[\s]*$/.test(cell));
}

function hasTablePipes(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes("|")) return false;
  return /^\|/.test(trimmed) || /\|$/.test(trimmed) || /\S\s*\|\s*\S/.test(trimmed);
}

function isTableStart(lines: readonly string[], index: number): boolean {
  const current = lines[index];
  if (!current || !hasTablePipes(current)) return false;
  const next = lines[index + 1];
  if (next && isTableSeparatorLine(next)) return true;
  // Also allow pipe-bounded tables whose separator appears later or is malformed.
  const trimmed = current.trim();
  return /^\|.*\|$/.test(trimmed);
}

function isTableContinuationLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed) return false;
  return trimmed.includes("|") && !isHeadingLine(line) && !isTopLevelFenceOpen(line);
}

function isBlockquoteLine(line: string): boolean {
  return /^ {0,3}>/.test(line);
}

interface ParsedListMarker {
  readonly indent: string;
  readonly ordered: boolean;
  readonly number?: number;
  readonly delimiter: string;
  readonly rest: string;
}

function parseTopLevelListMarker(line: string): ParsedListMarker | null {
  const ordered = /^( {0,3})(\d+)([.)])(\s+\S.*)$/.exec(line);
  if (ordered) {
    return {
      indent: ordered[1]!,
      ordered: true,
      number: Number.parseInt(ordered[2]!, 10),
      delimiter: ordered[3]!,
      rest: ordered[4]!,
    };
  }
  const unordered = /^( {0,3})([-*+])(\s+\S.*)$/.exec(line);
  if (unordered) {
    return {
      indent: unordered[1]!,
      ordered: false,
      delimiter: unordered[2]!,
      rest: unordered[3]!,
    };
  }
  return null;
}

function leadingSpaces(line: string): number {
  let count = 0;
  for (let idx = 0; idx < line.length; idx += 1) {
    const ch = line.charCodeAt(idx);
    if (ch === 32) count += 1;
    else if (ch === 9) count += 4;
    else break;
  }
  return count;
}

function isIndentedContinuation(line: string, parentIndent: number): boolean {
  return leadingSpaces(line) >= parentIndent + 2;
}

function buildCodeQuote(markdown: string): string {
  const lines = markdown.trim().split(/\r?\n/);
  if (lines.length <= MAX_CODE_QUOTE_LINES + 2) {
    return markdown.trim();
  }
  const open = lines[0] ?? "```";
  const last = lines[lines.length - 1] ?? "";
  const hasClosingFence = /^ {0,3}(?:`{3,}|~{3,})[ \t]*$/.test(last);
  const body = lines.slice(1, hasClosingFence ? lines.length - 1 : lines.length);
  const kept = body.slice(0, MAX_CODE_QUOTE_LINES);
  const closing = hasClosingFence ? last : open.startsWith("~~~") ? "~~~" : "```";
  return [open, ...kept, "…", closing].join("\n");
}

function buildTableQuote(markdown: string): string {
  const lines = markdown
    .trim()
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length <= MAX_TABLE_QUOTE_LINES) {
    return lines.join("\n");
  }
  return [...lines.slice(0, MAX_TABLE_QUOTE_LINES), "…"].join("\n");
}

export function buildBlockQuoteExcerpt(kind: ChatBlockKind, markdown: string): string {
  const trimmed = markdown.trim();
  if (!trimmed) return "";
  if (kind === "code") return buildCodeQuote(trimmed);
  if (kind === "table") return buildTableQuote(trimmed);
  if (kind === "math") {
    return trimmed.length <= MAX_BLOCK_QUOTE_LEN
      ? trimmed
      : `${trimmed.slice(0, MAX_BLOCK_QUOTE_LEN - 1)}…`;
  }
  const stripped = trimmed
    .replace(/^#{1,6}\s+/, "")
    .replace(/^\s*>\s?/gm, "")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (stripped.length <= MAX_BLOCK_QUOTE_LEN) return stripped;
  return `${stripped.slice(0, MAX_BLOCK_QUOTE_LEN - 1)}…`;
}

export function sanitizeSelectedQuote(raw: string): string {
  const cleaned = raw
    .replace(/\r\n?/g, "\n")
    .replace(/^\n+|\n+$/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (!cleaned) return "";
  if (cleaned.length <= MAX_SELECTION_QUOTE_LEN) return cleaned;
  return `${cleaned.slice(0, MAX_SELECTION_QUOTE_LEN - 1)}…`;
}

function makeChatBlock(params: {
  index: number;
  kind: ChatBlockKind;
  markdown: string;
  level?: number;
  listOrdered?: boolean;
  listNumber?: number;
}): ChatBlock {
  const trimmed = params.markdown.trim();
  const annotatable = params.kind !== "hr";
  const swipeable =
    params.kind === "paragraph" ||
    params.kind === "heading" ||
    params.kind === "list-item" ||
    params.kind === "quote" ||
    params.kind === "math";
  return {
    id: `cblk-${params.index}-${fingerprintString(trimmed)}`,
    index: params.index,
    kind: params.kind,
    ...(params.level !== undefined ? { level: params.level } : {}),
    markdown: trimmed,
    quoteText: annotatable ? buildBlockQuoteExcerpt(params.kind, trimmed) : "",
    annotatable,
    swipeable,
    ...(params.listOrdered !== undefined ? { listOrdered: params.listOrdered } : {}),
    ...(params.listNumber !== undefined ? { listNumber: params.listNumber } : {}),
  };
}

export function parseChatBlocks(source: string): ChatBlock[] {
  const lines = source.split(/\r\n|\r|\n/);
  const blocks: ChatBlock[] = [];
  let i = 0;
  let activeOrderedRun: { delimiter: string; nextNumber: number } | null = null;

  const resetOrderedRun = () => {
    activeOrderedRun = null;
  };

  while (i < lines.length) {
    const line = lines[i]!;
    if (!line.trim()) {
      i += 1;
      continue;
    }

    if (isHorizontalRule(line)) {
      resetOrderedRun();
      blocks.push(makeChatBlock({ index: blocks.length, kind: "hr", markdown: line }));
      i += 1;
      continue;
    }

    const fence = isTopLevelFenceOpen(line);
    if (fence) {
      resetOrderedRun();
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
      blocks.push(makeChatBlock({ index: blocks.length, kind: "code", markdown: buf.join("\n") }));
      continue;
    }

    if (isMathFenceLine(line)) {
      resetOrderedRun();
      const buf = [line];
      i += 1;
      while (i < lines.length) {
        buf.push(lines[i]!);
        if (isMathFenceLine(lines[i]!)) {
          i += 1;
          break;
        }
        i += 1;
      }
      blocks.push(makeChatBlock({ index: blocks.length, kind: "math", markdown: buf.join("\n") }));
      continue;
    }

    const headingLevel = isHeadingLine(line);
    if (headingLevel !== null) {
      resetOrderedRun();
      blocks.push(
        makeChatBlock({
          index: blocks.length,
          kind: "heading",
          markdown: line,
          level: headingLevel,
        }),
      );
      i += 1;
      continue;
    }

    if (isTableStart(lines, i)) {
      resetOrderedRun();
      const buf = [line];
      i += 1;
      while (i < lines.length && isTableContinuationLine(lines[i]!)) {
        buf.push(lines[i]!);
        i += 1;
      }
      blocks.push(makeChatBlock({ index: blocks.length, kind: "table", markdown: buf.join("\n") }));
      continue;
    }

    if (isBlockquoteLine(line)) {
      resetOrderedRun();
      const buf = [line];
      i += 1;
      while (i < lines.length && isBlockquoteLine(lines[i]!)) {
        buf.push(lines[i]!);
        i += 1;
      }
      blocks.push(makeChatBlock({ index: blocks.length, kind: "quote", markdown: buf.join("\n") }));
      continue;
    }

    const listMarker = parseTopLevelListMarker(line);
    if (listMarker) {
      let firstLine = line;
      let listNumber: number | undefined;
      if (listMarker.ordered && listMarker.number !== undefined) {
        if (activeOrderedRun && activeOrderedRun.delimiter === listMarker.delimiter) {
          listNumber = activeOrderedRun.nextNumber;
          activeOrderedRun = {
            delimiter: listMarker.delimiter,
            nextNumber: listNumber + 1,
          };
        } else {
          listNumber = listMarker.number;
          activeOrderedRun = {
            delimiter: listMarker.delimiter,
            nextNumber: listNumber + 1,
          };
        }
        firstLine = `${listMarker.indent}${listNumber}${listMarker.delimiter}${listMarker.rest}`;
      } else {
        resetOrderedRun();
      }

      const parentIndent = listMarker.indent.length;
      const buf = [firstLine];
      i += 1;
      let nestedFence: { marker: string; length: number; maxIndent: number } | null = null;

      while (i < lines.length) {
        const next = lines[i]!;

        if (nestedFence) {
          buf.push(next);
          if (isFenceClose(next, nestedFence, nestedFence.maxIndent)) {
            nestedFence = null;
          }
          i += 1;
          continue;
        }

        if (!next.trim()) {
          // Keep blank lines inside a list item only when followed by an indented continuation.
          let lookahead = i + 1;
          while (lookahead < lines.length && !lines[lookahead]!.trim()) {
            lookahead += 1;
          }
          if (lookahead < lines.length && isIndentedContinuation(lines[lookahead]!, parentIndent)) {
            while (i < lookahead) {
              buf.push(lines[i]!);
              i += 1;
            }
            continue;
          }
          break;
        }

        if (isIndentedContinuation(next, parentIndent)) {
          const innerFence = isFenceOpen(next);
          if (innerFence) {
            nestedFence = {
              marker: innerFence.marker,
              length: innerFence.length,
              maxIndent: innerFence.indent + 3,
            };
          }
          buf.push(next);
          i += 1;
          continue;
        }

        if (
          parseTopLevelListMarker(next) ||
          isHeadingLine(next) !== null ||
          isTopLevelFenceOpen(next) ||
          isMathFenceLine(next) ||
          isTableStart(lines, i) ||
          isHorizontalRule(next) ||
          isBlockquoteLine(next)
        ) {
          break;
        }

        buf.push(next);
        i += 1;
      }

      blocks.push(
        makeChatBlock({
          index: blocks.length,
          kind: "list-item",
          markdown: buf.join("\n"),
          listOrdered: listMarker.ordered,
          ...(listNumber !== undefined ? { listNumber } : {}),
        }),
      );
      continue;
    }

    resetOrderedRun();
    const buf = [line];
    i += 1;
    while (i < lines.length) {
      const next = lines[i]!;
      if (
        !next.trim() ||
        isHorizontalRule(next) ||
        isHeadingLine(next) !== null ||
        isTopLevelFenceOpen(next) ||
        isMathFenceLine(next) ||
        isTableStart(lines, i) ||
        isBlockquoteLine(next) ||
        parseTopLevelListMarker(next) !== null
      ) {
        break;
      }
      buf.push(next);
      i += 1;
    }
    blocks.push(
      makeChatBlock({
        index: blocks.length,
        kind: "paragraph",
        markdown: buf.join("\n"),
      }),
    );
  }

  return blocks;
}

export function toBlockquote(text: string): string {
  const normalized = text.replace(/\r\n?/g, "\n").trim();
  if (!normalized) return "";
  return normalized
    .split("\n")
    .map((line) => (line.length > 0 ? `> ${line}` : ">"))
    .join("\n");
}

export function formatBareQuote(quoteText: string): string {
  const quoted = toBlockquote(quoteText);
  return quoted ? `${quoted}\n\n` : "";
}

export function formatSingleAnnotation(quoteText: string, note: string): string {
  const quoted = toBlockquote(quoteText);
  const trimmedNote = note.trim();
  if (quoted && trimmedNote) return `${quoted}\n\n${trimmedNote}`;
  if (trimmedNote) return trimmedNote;
  return quoted;
}

export function sortChatAnnotations(
  entries: readonly ChatAnnotationEntry[],
): ChatAnnotationEntry[] {
  return [...entries].sort((a, b) => {
    if (a.messageOrder !== b.messageOrder) return a.messageOrder - b.messageOrder;
    if (a.blockIndex !== b.blockIndex) return a.blockIndex - b.blockIndex;
    return a.createdAt - b.createdAt;
  });
}

export function formatChatAnnotationsReply(entries: readonly ChatAnnotationEntry[]): string {
  const ordered = sortChatAnnotations(entries);
  const sections: string[] = [];
  for (const entry of ordered) {
    const formatted = formatSingleAnnotation(entry.quoteText, entry.note);
    if (formatted) sections.push(formatted);
  }
  return sections.join("\n\n");
}

export function appendAnnotationsToPrompt(
  existingPrompt: string,
  addition: string,
  options: { trailingBlankLine?: boolean } = {},
): string {
  const normalizedAddition = addition.replace(/\r\n?/g, "\n").trim();
  if (!normalizedAddition) return existingPrompt;
  const suffix = options.trailingBlankLine ? "\n\n" : "";
  if (!existingPrompt.trim()) {
    return `${normalizedAddition}${suffix}`;
  }
  const head = existingPrompt.replace(/\r\n?/g, "\n").replace(/\n+$/, "");
  return `${head}\n\n${normalizedAddition}${suffix}`;
}

export function makeMessageContentHash(text: string): string {
  return fingerprintString(text.trim());
}

export function buildWholeBlockAnnotationId(messageKey: string, blockId: string): string {
  return `${messageKey}::${blockId}`;
}

export function buildPartialAnnotationId(
  messageKey: string,
  blockId: string,
  selectedQuote: string,
): string {
  return `${messageKey}::${blockId}::sel-${fingerprintString(selectedQuote.trim())}`;
}

export const CHAT_ANNOTATION_TRANSFORMER_ID = "ask-inbox-chat-annotations";

export function transformAssistantMessageForAnnotations(input: {
  item: { type: "assistant_message"; text: string; messageId?: string };
  phase: "streaming" | "complete";
}): {
  items: Array<{
    type: "plugin";
    kind: typeof CHAT_ANNOTATION_TIMELINE_KIND;
    version: typeof CHAT_ANNOTATION_TIMELINE_VERSION;
    data: ChatAnnotationTimelineData;
  }>;
} | undefined {
  if (input.phase !== "complete") return undefined;
  const text = input.item.text;
  if (!text || !text.trim()) return undefined;
  if (isSystemEnvelope(text)) return undefined;
  return {
    items: [
      {
        type: "plugin",
        kind: CHAT_ANNOTATION_TIMELINE_KIND,
        version: CHAT_ANNOTATION_TIMELINE_VERSION,
        data: {
          text,
          ...(input.item.messageId ? { messageId: input.item.messageId } : {}),
          contentHash: makeMessageContentHash(text),
        },
      },
    ],
  };
}

export const SWIPE_LEFT_EDGE_GUARD_PX = 24;
export const SWIPE_RIGHT_EDGE_GUARD_PX = 16;
export const SWIPE_CAPTURE_DX_PX = 12;
export const SWIPE_CAPTURE_MAX_DY_PX = 16;
export const SWIPE_HORIZONTAL_RATIO = 1.8;
export const SWIPE_TRIGGER_DX_PX = 56;
export const SWIPE_FLICK_DX_PX = 36;
export const SWIPE_FLICK_VX = -0.45;
export const SWIPE_SOFT_LIMIT_PX = 72;
export const SWIPE_MAX_PULL_PX = 86;

export function shouldCaptureHorizontalSwipe(params: {
  x0: number;
  dx: number;
  dy: number;
  viewportWidth?: number;
}): boolean {
  const { x0, dx, dy, viewportWidth } = params;
  // Never steal system back-swipe / sidebar drawer edge gestures.
  if (x0 < SWIPE_LEFT_EDGE_GUARD_PX) return false;
  if (
    typeof viewportWidth === "number" &&
    viewportWidth > 0 &&
    viewportWidth - x0 < SWIPE_RIGHT_EDGE_GUARD_PX
  ) {
    return false;
  }
  // Left-swipe only: ignore right swipes so sidebar open gestures stay native.
  if (dx >= -SWIPE_CAPTURE_DX_PX) return false;
  const absDx = Math.abs(dx);
  const absDy = Math.abs(dy);
  if (absDy > SWIPE_CAPTURE_MAX_DY_PX) return false;
  return absDx >= absDy * SWIPE_HORIZONTAL_RATIO;
}

export function computeDampedSwipeOffset(dx: number): number {
  if (dx >= 0) return 0;
  const pull = -dx;
  if (pull <= SWIPE_SOFT_LIMIT_PX) return -pull;
  const extra = pull - SWIPE_SOFT_LIMIT_PX;
  const maxExtra = SWIPE_MAX_PULL_PX - SWIPE_SOFT_LIMIT_PX;
  const damped = maxExtra * (1 - Math.exp(-extra / 40));
  return -(SWIPE_SOFT_LIMIT_PX + damped);
}

export function shouldTriggerSwipeAnnotate(dx: number, vx: number): boolean {
  if (dx <= -SWIPE_TRIGGER_DX_PX) return true;
  return dx <= -SWIPE_FLICK_DX_PX && vx <= SWIPE_FLICK_VX;
}
