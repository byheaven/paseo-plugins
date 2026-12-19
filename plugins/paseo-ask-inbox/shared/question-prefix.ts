const BOLD_CLOSE_AFTER_DELIM = /^[ \t\u00A0\u3000]*\*\*/;

function normalizeAsciiLetter(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length !== 1) return "";
  const code = trimmed.charCodeAt(0);
  if (code >= 0xff21 && code <= 0xff3a) {
    return String.fromCharCode(code - 0xff21 + 65);
  }
  if (code >= 0xff41 && code <= 0xff5a) {
    return String.fromCharCode(code - 0xff41 + 65);
  }
  const upper = trimmed.toUpperCase();
  return /^[A-Z]$/.test(upper) ? upper : "";
}

function toAsciiDigits(raw: string): string {
  return raw.replace(/[０-９]/g, (ch) => String(ch.charCodeAt(0) - 0xff10));
}

function finalizeStripped(
  rest: string,
  hasLeadingBold: boolean,
  boldClosed: boolean,
): string | null {
  const trimmed = rest.trim();
  if (!trimmed) return null;
  if (hasLeadingBold && !boldClosed) {
    // Reject stripping when nothing remains inside an unclosed leading bold span.
    if (!trimmed.replace(/\*\*/g, "").trim()) return null;
    return `**${trimmed}`;
  }
  return trimmed;
}

interface DelimiterTailOptions {
  readonly hasLeadingBold: boolean;
  readonly boldClosed: boolean;
  readonly allowNumericAfterColon: boolean;
  readonly isNumericToken: boolean;
  readonly targetLetter?: string;
}

function consumeDelimitedTail(afterToken: string, options: DelimiterTailOptions): string | null {
  let pos = 0;
  let boldClosed = options.boldClosed;
  let closedAfterDelim = false;

  if (options.hasLeadingBold && !boldClosed && afterToken.startsWith("**")) {
    pos += 2;
    boldClosed = true;
  }

  const delim = afterToken[pos];
  if (!delim) return null;

  const advanceBoldAfterDelim = (slice: string): string => {
    if (options.hasLeadingBold && !boldClosed) {
      const closeMatch = BOLD_CLOSE_AFTER_DELIM.exec(slice);
      if (closeMatch) {
        boldClosed = true;
        closedAfterDelim = true;
        return slice.slice(closeMatch[0].length);
      }
    }
    return slice;
  };

  if (delim === ".") {
    const rest = advanceBoldAfterDelim(afterToken.slice(pos + 1));
    if (!rest) return null;
    if (!closedAfterDelim && !/\s/.test(rest[0]!) && /[A-Za-z0-9０-９_./-]/.test(rest[0]!)) {
      return null;
    }
    return finalizeStripped(rest, options.hasLeadingBold, boldClosed);
  }

  if (delim === "．") {
    const rest = advanceBoldAfterDelim(afterToken.slice(pos + 1));
    if (!rest) return null;
    if (!closedAfterDelim && options.isNumericToken && /^[0-9０-９]/.test(rest)) {
      return null;
    }
    return finalizeStripped(rest, options.hasLeadingBold, boldClosed);
  }

  if (delim === "、") {
    const rest = advanceBoldAfterDelim(afterToken.slice(pos + 1));
    const afterTrimmed = rest.trimStart();
    if (!afterTrimmed) return null;
    // In Chinese prose, "、" often joins sibling items ("A、B 两组都保留", "1、3、5") rather than
    // marking a standalone list prefix; keep coordinated series intact unless bold/Q explicitly marks a prefix.
    if (!closedAfterDelim) {
      if (options.isNumericToken) {
        if (!options.allowNumericAfterColon && /^[0-9０-９]/.test(afterTrimmed)) {
          return null;
        }
      } else {
        const siblingLetter = /^([A-Za-zＡ-Ｚａ-ｚ])(?![A-Za-z0-9_])/.exec(afterTrimmed);
        if (
          siblingLetter &&
          normalizeAsciiLetter(siblingLetter[1]!) !== (options.targetLetter ?? "")
        ) {
          return null;
        }
      }
    }
    return finalizeStripped(rest, options.hasLeadingBold, boldClosed);
  }

  if (delim === ")" || delim === "）") {
    const rest = advanceBoldAfterDelim(afterToken.slice(pos + 1));
    if (!rest) return null;
    if (delim === ")" && !closedAfterDelim && !/\s/.test(rest[0]!) && /[A-Za-z0-9_]/.test(rest[0]!)) {
      return null;
    }
    return finalizeStripped(rest, options.hasLeadingBold, boldClosed);
  }

  if (delim === ":") {
    const rest = advanceBoldAfterDelim(afterToken.slice(pos + 1));
    if (!rest) return null;
    if (!closedAfterDelim && !/\s/.test(rest[0]!)) {
      const blocked = options.allowNumericAfterColon
        ? /[\\/:]/.test(rest[0]!)
        : /[A-Za-z0-9０-９_\\/:]/.test(rest[0]!);
      if (blocked) return null;
    }
    return finalizeStripped(rest, options.hasLeadingBold, boldClosed);
  }

  if (delim === "：") {
    const rest = advanceBoldAfterDelim(afterToken.slice(pos + 1));
    if (!rest) return null;
    if (
      !closedAfterDelim &&
      !options.allowNumericAfterColon &&
      options.isNumericToken &&
      /^[0-9０-９]/.test(rest)
    ) {
      return null;
    }
    return finalizeStripped(rest, options.hasLeadingBold, boldClosed);
  }

  return null;
}

function consumeParenthesizedTail(
  openParen: string,
  afterCloseParen: string,
  options: Omit<DelimiterTailOptions, "boldClosed">,
): string | null {
  let rest = afterCloseParen;
  let boldClosed = false;
  let closedAfterDelim = false;

  if (options.hasLeadingBold) {
    const closeMatch = BOLD_CLOSE_AFTER_DELIM.exec(rest);
    if (closeMatch) {
      rest = rest.slice(closeMatch[0].length);
      boldClosed = true;
      closedAfterDelim = true;
    }
  }

  if (rest && /^[.．、:：]/.test(rest)) {
    return consumeDelimitedTail(rest, {
      ...options,
      boldClosed,
    });
  }

  if (!rest) return null;
  if (
    openParen === "(" &&
    !closedAfterDelim &&
    !/\s/.test(rest[0]!) &&
    /[A-Za-z0-9_]/.test(rest[0]!)
  ) {
    return null;
  }
  return finalizeStripped(rest, options.hasLeadingBold, boldClosed);
}

function stripSingleOptionLetterPrefix(text: string, targetLetter: string): string | null {
  const hasLeadingBold = text.startsWith("**");
  const body = hasLeadingBold ? text.slice(2).trimStart() : text;
  if (!body) return null;

  const parenMatch = /^([（(])[ \t\u00A0\u3000]*([A-Za-zＡ-Ｚａ-ｚ])[ \t\u00A0\u3000]*([）)])/.exec(
    body,
  );
  if (
    parenMatch &&
    ((parenMatch[1] === "(" && parenMatch[3] === ")") ||
      (parenMatch[1] === "（" && parenMatch[3] === "）")) &&
    normalizeAsciiLetter(parenMatch[2]!) === targetLetter
  ) {
    return consumeParenthesizedTail(parenMatch[1]!, body.slice(parenMatch[0].length), {
      hasLeadingBold,
      allowNumericAfterColon: false,
      isNumericToken: false,
      targetLetter,
    });
  }

  const letterMatch = /^([A-Za-zＡ-Ｚａ-ｚ])/.exec(body);
  if (!letterMatch || normalizeAsciiLetter(letterMatch[1]!) !== targetLetter) {
    return null;
  }

  return consumeDelimitedTail(body.slice(letterMatch[0].length), {
    hasLeadingBold,
    boldClosed: false,
    allowNumericAfterColon: false,
    isNumericToken: false,
    targetLetter,
  });
}

function stripSingleQuestionNumberPrefix(text: string, expectedDigits: string): string | null {
  const hasLeadingBold = text.startsWith("**");
  const body = hasLeadingBold ? text.slice(2).trimStart() : text;
  if (!body) return null;

  const parenMatch =
    /^([（(])[ \t\u00A0\u3000]*([QqＱｑ])?([0-9０-９]+)[ \t\u00A0\u3000]*([）)])/.exec(body);
  if (
    parenMatch &&
    ((parenMatch[1] === "(" && parenMatch[4] === ")") ||
      (parenMatch[1] === "（" && parenMatch[4] === "）")) &&
    toAsciiDigits(parenMatch[3]!) === expectedDigits
  ) {
    return consumeParenthesizedTail(parenMatch[1]!, body.slice(parenMatch[0].length), {
      hasLeadingBold,
      allowNumericAfterColon: Boolean(parenMatch[2]),
      isNumericToken: true,
    });
  }

  const numMatch = /^([QqＱｑ])?([0-9０-９]+)/.exec(body);
  if (!numMatch || toAsciiDigits(numMatch[2]!) !== expectedDigits) {
    return null;
  }

  return consumeDelimitedTail(body.slice(numMatch[0].length), {
    hasLeadingBold,
    boldClosed: false,
    allowNumericAfterColon: Boolean(numMatch[1]),
    isNumericToken: true,
  });
}

/**
 * Strips explicit leading option markers matching `letter` (case-insensitive, half/full-width,
 * optional Markdown bold wrapping, and repeated prefixes) while preserving normal prose such as
 * `A/B test`, `A-B`, `A、B 两组都保留`, `AI 助手`, `C++`, `A 方案`, drive paths, and pure-marker labels.
 */
export function stripOptionLetterPrefix(label: string, letter: string): string {
  const trimmed = label.trim();
  if (!trimmed) return "";
  const target = normalizeAsciiLetter(letter);
  if (!target) return trimmed;

  let current = trimmed;
  // Every successful strip strictly shortens `current`, guaranteeing O(n) termination and full idempotency.
  while (true) {
    const next = stripSingleOptionLetterPrefix(current, target);
    if (!next || next.length >= current.length) break;
    current = next;
  }
  return current;
}

/**
 * Strips explicit leading question number markers matching `questionNumber` (including `Q1.`,
 * full-width digits/punctuation, bold wrapping, and repeated prefixes) while preserving decimals,
 * versions, years, percentages, ratios, coordinated numbers (`1、3、5`), quarter labels (`Q1 目标`),
 * and pure-marker titles.
 */
export function stripQuestionNumberPrefix(
  title: string,
  questionNumber: number | null | undefined,
): string {
  const trimmed = title.trim();
  if (!trimmed) return "";
  if (
    typeof questionNumber !== "number" ||
    !Number.isSafeInteger(questionNumber) ||
    questionNumber <= 0
  ) {
    return trimmed;
  }

  const expectedDigits = String(questionNumber);
  let current = trimmed;
  while (true) {
    const next = stripSingleQuestionNumberPrefix(current, expectedDigits);
    if (!next || next.length >= current.length) break;
    current = next;
  }
  return current;
}

export function formatLabeledOptionText(letter: string, label: string): string {
  const cleanLabel = stripOptionLetterPrefix(label, letter);
  return cleanLabel ? `${letter}. ${cleanLabel}` : letter;
}

export function formatQuestionHeading(
  title: string,
  displayNumber: number | null | undefined,
): string {
  const cleanTitle = stripQuestionNumberPrefix(title, displayNumber);
  if (
    typeof displayNumber === "number" &&
    Number.isSafeInteger(displayNumber) &&
    displayNumber > 0
  ) {
    return `${displayNumber}. ${cleanTitle}`;
  }
  return cleanTitle;
}

/**
 * Deduplicates legacy `B. B. ...` / `1. B. B. ...` option-prefix repetition inside already-formatted
 * answer summaries (collapsed cards, history previews, and retry equivalence checks) while leaving
 * raw user prose, supplementary notes, and non-prefix anti-cases untouched.
 */
export function dedupeAnswerDisplayPrefixes(text: string): string {
  if (!text) return text;
  const parts = text.split(/(\r?\n| \+ | · | (?=\d+\. [A-H]\. ))/);
  return parts
    .map((part, idx) => {
      if (idx % 2 === 1) return part;
      const match = /^((?:\d+\. )?)([A-H])\. ([\s\S]+)$/.exec(part);
      if (!match) return part;
      const numPrefix = match[1]!;
      const letter = match[2]!;
      const rest = match[3]!;
      return `${numPrefix}${letter}. ${stripOptionLetterPrefix(rest, letter)}`;
    })
    .join("");
}
