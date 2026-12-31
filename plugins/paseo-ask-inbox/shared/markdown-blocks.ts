import type { CHAT_BLOCK_KINDS } from "./chat-annotation-record";

export type MarkdownBlockKind = (typeof CHAT_BLOCK_KINDS)[number];

export interface MarkdownBlockToken {
  readonly kind: MarkdownBlockKind;
  readonly markdown: string;
  readonly level?: number;
  readonly listOrdered?: boolean;
  readonly listNumber?: number;
}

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

function isFenceClose(
  line: string,
  fence: { marker: string; length: number },
  maxIndent = 3,
): boolean {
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

/**
 * Shared block-level Markdown tokenizer used by both inline chat annotations and
 * scheduled report previews.
 */
export function tokenizeMarkdownBlocks(source: string): MarkdownBlockToken[] {
  const lines = source.split(/\r\n|\r|\n/);
  const tokens: MarkdownBlockToken[] = [];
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
      tokens.push({ kind: "hr", markdown: line.trim() });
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
      tokens.push({ kind: "code", markdown: buf.join("\n").trim() });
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
      tokens.push({ kind: "math", markdown: buf.join("\n").trim() });
      continue;
    }

    const headingLevel = isHeadingLine(line);
    if (headingLevel !== null) {
      resetOrderedRun();
      tokens.push({ kind: "heading", markdown: line.trim(), level: headingLevel });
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
      tokens.push({ kind: "table", markdown: buf.join("\n").trim() });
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
      tokens.push({ kind: "quote", markdown: buf.join("\n").trim() });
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

      tokens.push({
        kind: "list-item",
        markdown: buf.join("\n").trim(),
        listOrdered: listMarker.ordered,
        ...(listNumber !== undefined ? { listNumber } : {}),
      });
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
    tokens.push({ kind: "paragraph", markdown: buf.join("\n").trim() });
  }

  return tokens;
}
