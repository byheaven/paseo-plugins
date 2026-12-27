/**
 * What "one line" means for a desktop annotation. Units follow the content rather than the screen,
 * so resizing a window never changes what gets quoted: list items, table rows, code lines and short
 * paragraphs are taken whole, a long paragraph gives up the sentence under the pointer.
 */

export interface TextSpan {
  readonly start: number;
  readonly end: number;
}

export const WHOLE_LINE_MAX_CHARS = 60;

const PROTECTED_PAIRS = /`[^`]*`|（[^（）]*）|\([^()]*\)/g;
const CLAUSE_BREAK = /；[”’」』）)]*/g;

function trimSpan(text: string, start: number, end: number): TextSpan {
  let from = start;
  let to = end;
  while (from < to && /\s/.test(text[from]!)) from += 1;
  while (to > from && /\s/.test(text[to - 1]!)) to -= 1;
  return { start: from, end: to };
}

/** Sentence boundaries, plus full-width semicolons; never inside inline code or parentheses. */
export function splitSentences(text: string): TextSpan[] {
  const cuts = new Set<number>();
  if (typeof Intl !== "undefined" && typeof Intl.Segmenter === "function") {
    for (const part of new Intl.Segmenter("zh", { granularity: "sentence" }).segment(text)) {
      cuts.add(part.index);
    }
  }
  for (const match of text.matchAll(CLAUSE_BREAK)) cuts.add(match.index + match[0].length);
  for (const match of text.matchAll(PROTECTED_PAIRS)) {
    const end = match.index + match[0].length;
    for (const cut of cuts) if (cut > match.index && cut < end) cuts.delete(cut);
  }
  cuts.add(0);
  cuts.add(text.length);
  const ordered = [...cuts].sort((a, b) => a - b);
  const spans: TextSpan[] = [];
  for (let i = 1; i < ordered.length; i += 1) {
    const span = trimSpan(text, ordered[i - 1]!, ordered[i]!);
    if (span.end > span.start) spans.push(span);
  }
  return spans;
}

export function resolveProseSpan(line: string, offset: number): TextSpan {
  const whole = trimSpan(line, 0, line.length);
  if (Array.from(line.slice(whole.start, whole.end)).length <= WHOLE_LINE_MAX_CHARS) return whole;
  const sentences = splitSentences(line);
  return sentences.find((span) => offset < span.end) ?? sentences[sentences.length - 1] ?? whole;
}

/** Whitespace, code ticks and table pipes differ between rendered text, selections and stored quotes. */
const IGNORED_WHEN_MATCHING = /[\s`|]/;

function compact(text: string): { readonly text: string; readonly offsets: readonly number[] } {
  let out = "";
  const offsets: number[] = [];
  for (let i = 0; i < text.length; i += 1) {
    if (IGNORED_WHEN_MATCHING.test(text[i]!)) continue;
    out += text[i];
    offsets.push(i);
  }
  return { text: out, offsets };
}

export function toQuoteStart(text: string, offset: number): number {
  return compact(text.slice(0, offset)).text.length;
}

function unwrapQuote(quote: string): string {
  const fenced = /^(`{3,}|~{3,})[^\n]*\n([\s\S]*?)\n?\1$/.exec(quote.trim());
  return fenced ? fenced[2]! : quote;
}

/**
 * Finds a stored quote inside rendered text. `quoteStart` settles repeated text; without it, or
 * when the text has shifted, the nearest occurrence wins.
 */
export function locateQuote(text: string, quote: string, quoteStart?: number): TextSpan | null {
  const haystack = compact(text);
  const full = compact(unwrapQuote(quote)).text;
  const wanted = haystack.text.includes(full) ? full : full.replace(/…$/, "");
  if (!wanted) return null;
  let best = -1;
  for (let at = haystack.text.indexOf(wanted); at >= 0; at = haystack.text.indexOf(wanted, at + 1)) {
    if (best < 0 || Math.abs(at - (quoteStart ?? 0)) < Math.abs(best - (quoteStart ?? 0))) best = at;
  }
  if (best < 0) return null;
  return {
    start: haystack.offsets[best]!,
    end: haystack.offsets[best + wanted.length - 1]! + 1,
  };
}
