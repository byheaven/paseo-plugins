const MAX_SHORT_PROSE_CHARS = 58;
const PROSE_HEAD_CHARS = 36;
const PROSE_TAIL_CHARS = 18;
const MAX_CODE_PREVIEW_LINES = 2;
const MAX_CODE_LINE_CHARS = 76;
const MAX_TABLE_LINE_CHARS = 80;

export type QuoteBlockKind =
  | "heading"
  | "paragraph"
  | "list-item"
  | "quote"
  | "code"
  | "table"
  | "math"
  | "hr";

function isAsciiWordChar(ch: string | undefined): boolean {
  return Boolean(ch && /^[A-Za-z0-9]$/.test(ch));
}

function clipChars(text: string, maxChars: number): string {
  const chars = Array.from(text);
  if (chars.length <= maxChars) return text;
  return `${chars.slice(0, Math.max(1, maxChars - 1)).join("").trimEnd()}…`;
}

function snapHeadBoundary(chars: readonly string[], limit: number): string {
  const raw = chars.slice(0, limit).join("");
  if (isAsciiWordChar(chars[limit - 1]) && isAsciiWordChar(chars[limit])) {
    const lastSpace = raw.lastIndexOf(" ");
    if (lastSpace >= Math.floor(limit * 0.65)) {
      return raw.slice(0, lastSpace).trimEnd();
    }
  }
  return raw.trimEnd();
}

function snapTailBoundary(chars: readonly string[], limit: number): string {
  const start = Math.max(0, chars.length - limit);
  const raw = chars.slice(start).join("");
  if (start > 0 && isAsciiWordChar(chars[start - 1]) && isAsciiWordChar(chars[start])) {
    const firstSpace = raw.indexOf(" ");
    if (firstSpace > 0 && firstSpace <= Math.floor(limit * 0.45)) {
      return raw.slice(firstSpace + 1).trimStart();
    }
  }
  return raw.trimStart();
}

/**
 * Keeps short blocks verbatim and compresses long prose blocks into a single-line head…tail
 * anchor so the agent locates the exact paragraph without paying full-paragraph token cost.
 */
export function compactHeadTailText(text: string): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (!normalized) return "";
  const chars = Array.from(normalized);
  if (chars.length <= MAX_SHORT_PROSE_CHARS) return normalized;
  const head = snapHeadBoundary(chars, PROSE_HEAD_CHARS);
  const tail = snapTailBoundary(chars, PROSE_TAIL_CHARS);
  if (!tail) return `${head}…`;
  return `${head}…${tail}`;
}

export function stripMarkdownForExcerpt(markdown: string): string {
  return markdown
    .trim()
    .replace(/^#{1,6}\s+/, "")
    .replace(/^\s*>\s?/gm, "")
    .replace(/^\s*[-*+]\s+/, "")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

export function cleanPlainExcerpt(markdown: string, maxChars: number): string {
  const stripped = stripMarkdownForExcerpt(markdown.replace(/```[\w-]*\n?/g, ""));
  return clipChars(stripped, maxChars);
}

function isFenceLine(line: string): boolean {
  return /^ {0,3}(?:`{3,}|~{3,})/.test(line);
}

function isClosingFenceLine(line: string): boolean {
  return /^ {0,3}(?:`{3,}|~{3,})[ \t]*$/.test(line);
}

function isTableSeparatorRow(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes("-")) return false;
  if (!/^\|?[\s:|-]+\|?$/.test(trimmed)) return false;
  const cells = trimmed.replace(/^\||\|$/g, "").split("|");
  return cells.length >= 1 && cells.some((cell) => /^[\s]*:?-{3,}:?[\s]*$/.test(cell));
}

function buildConciseCodeQuote(markdown: string): string {
  const lines = markdown.trim().split(/\r?\n/);
  if (lines.length === 0) return "";
  const hasOpeningFence = isFenceLine(lines[0] ?? "");
  if (!hasOpeningFence) {
    const nonEmpty = lines.map((line) => line.trimEnd()).filter((line) => line.trim().length > 0);
    if (nonEmpty.length === 0) return "";
    const kept = nonEmpty.slice(0, MAX_CODE_PREVIEW_LINES).map((line) => clipChars(line, MAX_CODE_LINE_CHARS));
    return nonEmpty.length > MAX_CODE_PREVIEW_LINES ? [...kept, "…"].join("\n") : kept.join("\n");
  }

  const open = clipChars(lines[0]!.trim(), MAX_CODE_LINE_CHARS);
  const last = lines[lines.length - 1] ?? "";
  const hasClosingFence = lines.length > 1 && isClosingFenceLine(last);
  const closing = hasClosingFence ? last.trim() : open.startsWith("~~~") ? "~~~" : "```";
  const rawBody = lines.slice(1, hasClosingFence ? lines.length - 1 : lines.length);

  // Already-compact anchors ending with an ellipsis stay unchanged on re-entry.
  if (
    rawBody.length <= MAX_CODE_PREVIEW_LINES + 1 &&
    rawBody[rawBody.length - 1]?.trim() === "…" &&
    rawBody.every((line) => Array.from(line).length <= MAX_CODE_LINE_CHARS)
  ) {
    return [open, ...rawBody, closing].join("\n");
  }

  const nonEmptyBody = rawBody.filter((line) => line.trim().length > 0);
  const kept = nonEmptyBody
    .slice(0, MAX_CODE_PREVIEW_LINES)
    .map((line) => clipChars(line.trimEnd(), MAX_CODE_LINE_CHARS));
  const truncated = nonEmptyBody.length > MAX_CODE_PREVIEW_LINES;
  return truncated ? [open, ...kept, "…", closing].join("\n") : [open, ...kept, closing].join("\n");
}

function buildConciseTableQuote(markdown: string): string {
  const lines = markdown
    .trim()
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length === 0) return "";

  // Preserve already-compact table anchors verbatim when re-serialized.
  if (
    lines.length <= 3 &&
    lines[lines.length - 1]!.startsWith("…") &&
    lines.every((line) => Array.from(line).length <= MAX_TABLE_LINE_CHARS)
  ) {
    return lines.join("\n");
  }

  const header = clipChars(lines[0]!, MAX_TABLE_LINE_CHARS);
  const rest = lines.slice(1).filter((line) => !isTableSeparatorRow(line) && !line.startsWith("…"));
  if (rest.length === 0) return header;
  const firstRow = clipChars(rest[0]!, MAX_TABLE_LINE_CHARS);
  if (rest.length === 1) return [header, firstRow].join("\n");
  return [header, firstRow, `…（共 ${rest.length} 行）`].join("\n");
}

function buildConciseMathQuote(markdown: string): string {
  const trimmed = markdown.trim();
  if (!trimmed) return "";
  const fenced = /^\$\$[\s\S]*\$\$$/.test(trimmed);
  const inner = fenced ? trimmed.replace(/^\$\$\s*|\s*\$\$$/g, "").trim() : trimmed;
  const compact = compactHeadTailText(inner);
  if (!compact) return "";
  return fenced ? `$$ ${compact} $$` : compact;
}

export function buildConciseBlockQuote(kind: QuoteBlockKind, markdown: string): string {
  const trimmed = markdown.trim();
  if (!trimmed || kind === "hr") return "";
  if (kind === "code") return buildConciseCodeQuote(trimmed);
  if (kind === "table") return buildConciseTableQuote(trimmed);
  if (kind === "math") return buildConciseMathQuote(trimmed);
  const stripped = stripMarkdownForExcerpt(trimmed);
  return compactHeadTailText(stripped || trimmed);
}
