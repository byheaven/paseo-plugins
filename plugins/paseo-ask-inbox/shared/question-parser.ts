import { collectCompactionTurnIds, isCompactionUserMessage } from "./compaction";
import {
  formatLabeledOptionText,
  stripOptionLetterPrefix,
  stripQuestionNumberPrefix,
} from "./question-prefix";
import type {
  InboxAnswerDraft,
  ParsedOption,
  ParsedQuestion,
  ParsedReplyQuestions,
  ProjectedTimelineRow,
} from "./types";

const REPLY_MARKER = "❓ 待你回复";
const MAX_PREVIEW_LEN = 120;

interface IndexedLine {
  text: string;
  index: number;
}

interface RawSection {
  number: number | null;
  lines: IndexedLine[];
}

function stripLeadingDecorations(line: string, stripHeadings: boolean): string {
  let value = line.trim();
  if (stripHeadings) {
    while (value.startsWith("#")) value = value.slice(1);
    value = value.trimStart();
  }
  if ((value.startsWith("-") || value.startsWith("*")) && !value.startsWith("**")) {
    value = value.slice(1).trimStart();
  }
  if (value.startsWith("**")) {
    value = value.slice(2);
  }
  return value;
}

function stripTrailingBold(text: string): string {
  return text.replace(/\*\*\s*$/, "").trim();
}

function parseQuestionHeader(line: string): { number: number; title: string } | null {
  const value = stripLeadingDecorations(line, true);
  const qMatch = /^Q([0-9０-９]+)(?:\*\*)?[)）.、:：·\s]+\s*(.*)$/i.exec(value);
  if (qMatch && qMatch[2]!.trim()) {
    const digits = qMatch[1]!.replace(/[０-９]/g, (ch) => String(ch.charCodeAt(0) - 0xff10));
    const num = Number(digits);
    if (Number.isSafeInteger(num) && num > 0) {
      return { number: num, title: stripTrailingBold(qMatch[2]!) };
    }
  }
  const numMatch = /^([0-9０-９]+)(?:\*\*)?[)）.、]\s*(.*)$/.exec(value);
  if (!numMatch || !numMatch[2]!.trim()) return null;
  const digits = numMatch[1]!.replace(/[０-９]/g, (ch) => String(ch.charCodeAt(0) - 0xff10));
  const num = Number(digits);
  if (!Number.isSafeInteger(num) || num <= 0) return null;
  return { number: num, title: stripTrailingBold(numMatch[2]!) };
}

function parseOptionLine(line: string): { letter: string; label: string } | null {
  const value = stripLeadingDecorations(line, false);
  const standard = /^([A-HＡ-Ｈ])(?:\*\*)?(?:[)）.、:：]|[ \t　]+)(.*)$/.exec(value);
  if (standard) {
    const label = stripTrailingBold(standard[2]!);
    if (!label) return null;
    const code = standard[1]!.charCodeAt(0);
    const letter = String.fromCharCode(code >= 0xff21 ? code - 0xff21 + 65 : code);
    return { letter, label };
  }
  const parentheticalRec = /^([A-HＡ-Ｈ])（推荐）(?:\*\*)?[：:.\s]*(.*)$/.exec(value);
  if (parentheticalRec) {
    const rest = stripTrailingBold(parentheticalRec[2]!);
    const code = parentheticalRec[1]!.charCodeAt(0);
    const letter = String.fromCharCode(code >= 0xff21 ? code - 0xff21 + 65 : code);
    return { letter, label: rest ? `${rest}（推荐）` : "（推荐）" };
  }
  return null;
}

function hasRecommendedMarker(text: string): boolean {
  return /(?:(?<!不)推荐|(?<!\bnot[ \t]+)(?<![\w-])recommended\b)(?=[ \t]*(?:[)）\]】,，.。:：!！]|$))/i.test(
    text,
  );
}

function parseStandaloneRecommendation(
  line: string,
): { number?: number; letter: string } | null {
  const value = stripLeadingDecorations(line, false).replace(/\*\*\s*$/, "").trim();
  if (!value) return null;
  const match =
    /^(?:(?:我|我们)?(?:推荐|建议)(?:选)?|Recommended|Recommendation)[ \t]*[:：]?[ \t]*(?:([0-9０-９]+)[ \t]*[)）.、:：]?[ \t]*)?([A-HＡ-Ｈ])(?:[ \t]*[.,;:!?，。；：！？]|$)/i.exec(
      value,
    );
  if (!match) return null;
  const letterRaw = match[2]!.toUpperCase();
  const code = letterRaw.charCodeAt(0);
  const letter = String.fromCharCode(code >= 0xff21 ? code - 0xff21 + 65 : code);
  if (match[1]) {
    const digits = match[1].replace(/[０-９]/g, (ch) => String(ch.charCodeAt(0) - 0xff10));
    const num = Number(digits);
    if (Number.isSafeInteger(num) && num > 0) return { number: num, letter };
  }
  return { letter };
}

function isMultiSelectCue(text: string): boolean {
  return /(?:可多选|多选|select all that apply|choose multiple|pick multiple)/i.test(text);
}

function stripFencedAndQuotedLines(source: string): {
  lines: IndexedLine[];
  rawLines: string[];
  markerLineIndex: number;
  replyPromptSummary: string;
} {
  const rawLines = source.split(/\r\n|\r|\n/);
  const lines: IndexedLine[] = [];
  let fence: { marker: string; length: number } | null = null;
  let markerLineIndex = -1;
  let replyPromptSummary = "";

  for (let index = 0; index < rawLines.length; index++) {
    const line = rawLines[index]!;
    if (fence) {
      const closing = /^ {0,3}(`+|~+)[ \t]*$/.exec(line);
      if (
        closing &&
        closing[1]!.charAt(0) === fence.marker &&
        closing[1]!.length >= fence.length
      ) {
        fence = null;
      }
      continue;
    }
    const opening = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (opening) {
      fence = { marker: opening[1]!.charAt(0), length: opening[1]!.length };
      continue;
    }
    if (/^\s*>/.test(line)) continue;
    if (line.trim() === REPLY_MARKER) {
      markerLineIndex = index;
      const tail: string[] = [];
      for (let next = index + 1; next < rawLines.length; next++) {
        const candidate = rawLines[next]!.trim();
        if (!candidate) continue;
        tail.push(candidate);
        if (tail.length >= 2) break;
      }
      replyPromptSummary = tail.join(" ");
      break;
    }
    lines.push({ text: line, index });
  }

  return { lines, rawLines, markerLineIndex, replyPromptSummary };
}

function splitOptionLabelAndDescription(raw: string): {
  label: string;
  description?: string;
} {
  const colonIdx = raw.search(/[：:]\s*/);
  if (colonIdx > 0 && colonIdx <= 42) {
    const head = raw.slice(0, colonIdx).trim();
    const tail = raw.slice(colonIdx + 1).trim();
    if (head && tail) {
      return { label: head, description: tail };
    }
  }
  return { label: raw.trim() };
}

function buildContextExcerpt(rawLines: string[], firstQuestionLineIndex: number): string {
  if (firstQuestionLineIndex <= 0) return "";
  return rawLines
    .slice(0, firstQuestionLineIndex)
    .join("\n")
    .trim();
}

export const SYSTEM_ENVELOPE_LEADING_TAGS = [
  "system-reminder",
  "chat-history-summary",
] as const;

export function isSystemEnvelope(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.startsWith("<paseo-message")) return true;
  return SYSTEM_ENVELOPE_LEADING_TAGS.some((tag) => trimmed.startsWith(`<${tag}>`));
}

export function parseReplyQuestions(source: string): ParsedReplyQuestions | null {
  if (!source || !source.trim() || isSystemEnvelope(source)) return null;

  const { lines, rawLines, markerLineIndex, replyPromptSummary } =
    stripFencedAndQuotedLines(source);
  if (markerLineIndex < 0) return null;

  const sections: RawSection[] = [];
  let current: RawSection = { number: null, lines: [] };
  let sawNumbered = false;

  for (const line of lines) {
    const header = parseQuestionHeader(line.text);
    if (header) {
      if (sawNumbered) sections.push(current);
      sawNumbered = true;
      current = {
        number: header.number,
        lines: [{ text: header.title, index: line.index }],
      };
    } else {
      current.lines.push(line);
    }
  }
  sections.push(current);

  const questions: ParsedQuestion[] = [];
  const standaloneRecs: Array<{ number?: number; letter: string }> = [];
  let firstQuestionLineIndex = -1;
  let recommendedFound = false;

  for (const section of sections) {
    const options: ParsedOption[] = [];
    const optionLines: string[][] = [];
    const beforeLines: IndexedLine[] = [];
    const afterLines: string[] = [];
    let started = false;
    let inOptionContinuation = false;
    let invalid = false;

    for (const line of section.lines) {
      const opt = parseOptionLine(line.text);
      if (opt) {
        if (started && opt.letter <= options[options.length - 1]!.letter) {
          invalid = true;
        }
        started = true;
        inOptionContinuation = true;
        options.push({
          letter: opt.letter,
          label: opt.label,
          recommended: false,
        });
        optionLines.push([opt.label]);
      } else if (!started) {
        beforeLines.push(line);
      } else if (!line.text.trim()) {
        inOptionContinuation = false;
      } else {
        const rec = parseStandaloneRecommendation(line.text);
        if (rec) {
          standaloneRecs.push(rec);
          inOptionContinuation = false;
        } else if (inOptionContinuation) {
          optionLines[optionLines.length - 1]!.push(line.text.trim());
        } else {
          afterLines.push(line.text.trim());
        }
      }
    }

    if (invalid || options.length < 2) continue;

    for (let i = 0; i < options.length; i++) {
      const letter = options[i]!.letter;
      const fullText = stripOptionLetterPrefix(optionLines[i]!.join("\n").trim(), letter);
      const rec = hasRecommendedMarker(fullText);
      const split = splitOptionLabelAndDescription(fullText);
      options[i] = {
        letter,
        label: stripOptionLetterPrefix(split.label, letter),
        description: split.description,
        recommended: rec,
      };
      if (rec) recommendedFound = true;
    }

    let title = "";
    let sectionStartIndex = section.lines[0]?.index ?? 0;
    if (section.number !== null) {
      title = beforeLines
        .map((entry) => entry.text.trim())
        .filter(Boolean)
        .join("\n")
        .trim();
      sectionStartIndex = section.lines[0]?.index ?? 0;
    } else {
      const nonEmptyBefore = beforeLines.filter((entry) => entry.text.trim().length > 0);
      const lastBefore = nonEmptyBefore[nonEmptyBefore.length - 1];
      title = lastBefore ? stripTrailingBold(stripLeadingDecorations(lastBefore.text, true)) : "";
      sectionStartIndex = lastBefore ? lastBefore.index : section.lines[0]?.index ?? 0;
    }

    if (firstQuestionLineIndex === -1) {
      firstQuestionLineIndex = sectionStartIndex;
    }

    const combinedText = `${title}\n${afterLines.join("\n")}`;
    const qNumber = section.number;
    const normalizedTitle =
      qNumber !== null ? stripQuestionNumberPrefix(title, qNumber) : title;
    questions.push({
      id: `q-${questions.length + 1}`,
      number: qNumber,
      title: normalizedTitle || replyPromptSummary || "待确认问题",
      options,
      multiSelect: isMultiSelectCue(combinedText),
      allowCustom: true,
    });
  }

  for (const rec of standaloneRecs) {
    const targetQuestion =
      rec.number !== undefined
        ? questions.find((q, idx) => (q.number ?? idx + 1) === rec.number)
        : questions.length === 1
          ? questions[0]
          : undefined;
    const targetOption = targetQuestion?.options.find((opt) => opt.letter === rec.letter);
    if (targetOption) {
      targetOption.recommended = true;
      recommendedFound = true;
    }
  }

  if (questions.length > 0) {
    return {
      questions,
      precedingContext: buildContextExcerpt(rawLines, firstQuestionLineIndex),
      replyPromptSummary,
      hasReplyMarker: true,
      recommendedFound,
    };
  }

  const contextBeforeMarker = rawLines
    .slice(0, markerLineIndex)
    .join("\n")
    .trim();
  return {
    questions: [
      {
        id: "q-open",
        number: null,
        title: replyPromptSummary || "等待你的回复",
        options: [],
        multiSelect: false,
        allowCustom: true,
      },
    ],
    precedingContext: contextBeforeMarker,
    replyPromptSummary,
    hasReplyMarker: true,
    recommendedFound: false,
  };
}

export interface FormatAnswerTextOptions {
  readonly includeOptionLabels?: boolean;
}

function formatLabeledOptionChoices(question: ParsedQuestion, letters: readonly string[]): string {
  return letters
    .map((letter) => {
      const matched = question.options.find((opt) => opt.letter === letter);
      const label = matched?.label.trim();
      return label ? formatLabeledOptionText(letter, label) : letter;
    })
    .join(" + ");
}

export function formatAnswerText(
  questions: readonly ParsedQuestion[],
  draft: InboxAnswerDraft,
  options: FormatAnswerTextOptions = {},
): string {
  const multiple = questions.length > 1;
  if (options.includeOptionLabels) {
    const lines: string[] = [];
    for (let i = 0; i < questions.length; i++) {
      const question = questions[i]!;
      const selection = draft[question.id];
      if (!selection) continue;

      const effectiveNumber = question.number !== null ? question.number : multiple ? i + 1 : null;
      const numPrefix = effectiveNumber !== null ? `${effectiveNumber}. ` : "";
      const numLabel = effectiveNumber !== null ? String(effectiveNumber) : "";

      if (selection.skipped) {
        lines.push(numLabel ? `${numLabel}：跳过` : "跳过");
        continue;
      }

      const trimmedCustom = selection.customText.trim();
      if (question.options.length === 0) {
        if (trimmedCustom) {
          lines.push(multiple && numPrefix ? `${numPrefix}${trimmedCustom}` : trimmedCustom);
        }
        continue;
      }

      if (selection.letters.length > 0) {
        const chosen = formatLabeledOptionChoices(question, selection.letters);
        const head = `${multiple ? numPrefix : ""}${chosen}`;
        if (trimmedCustom) {
          lines.push(multiple ? `${head}（补充：${trimmedCustom}）` : `${head}\n\n补充：${trimmedCustom}`);
        } else {
          lines.push(head);
        }
        continue;
      }

      if (trimmedCustom) {
        lines.push(multiple && numPrefix ? `${numPrefix}${trimmedCustom}` : trimmedCustom);
      }
    }
    return lines.join("\n");
  }

  const shortTokens: string[] = [];
  const detailLines: string[] = [];

  for (let i = 0; i < questions.length; i++) {
    const question = questions[i]!;
    const selection = draft[question.id];
    if (!selection) continue;

    const effectiveNumber = question.number !== null ? question.number : multiple ? i + 1 : null;
    const prefix = effectiveNumber !== null ? String(effectiveNumber) : "";
    if (selection.skipped) {
      detailLines.push(prefix ? `${prefix}：跳过` : "跳过");
      continue;
    }
    const trimmedCustom = selection.customText.trim();

    if (question.options.length === 0) {
      if (trimmedCustom) {
        if (multiple && prefix) {
          detailLines.push(`${prefix}. ${trimmedCustom}`);
        } else {
          detailLines.push(trimmedCustom);
        }
      }
      continue;
    }

    if (selection.useCustom && trimmedCustom) {
      if (selection.letters.length > 0) {
        const token = `${prefix}${selection.letters.join("+")}`;
        shortTokens.push(token);
        detailLines.push(`${token}：${trimmedCustom}`);
      } else if (prefix) {
        detailLines.push(`${prefix}：${trimmedCustom}`);
      } else {
        detailLines.push(trimmedCustom);
      }
      continue;
    }

    if (selection.letters.length > 0) {
      shortTokens.push(`${prefix}${selection.letters.join("+")}`);
      if (trimmedCustom) {
        detailLines.push(`${prefix}${selection.letters.join("+")}（补充）：${trimmedCustom}`);
      }
    }
  }

  if (shortTokens.length > 0 && detailLines.length > 0) {
    return `${shortTokens.join(" ")}\n\n${detailLines.join("\n")}`;
  }
  if (shortTokens.length > 0) {
    return shortTokens.join(" ");
  }
  return detailLines.join("\n");
}

export function extractPendingReplyFromTimeline(
  entries: readonly ProjectedTimelineRow[],
  lastUserMessageAtMs: number,
): { askedAt: number; replyText: string; parsed: ParsedReplyQuestions } | null {
  const compactionTurns = collectCompactionTurnIds(entries);
  let lastAssistantIndex = -1;
  let lastAssistantAt = 0;
  let lastAssistantText = "";

  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    if (entry.turnId && compactionTurns.has(entry.turnId)) continue;
    const item = entry.item;
    if (item.type === "assistant_message" && typeof item.text === "string" && !isSystemEnvelope(item.text)) {
      const ts = Date.parse(entry.timestamp);
      lastAssistantIndex = i;
      lastAssistantAt = Number.isFinite(ts) ? ts : 0;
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
      ? Math.max(lastAssistantAt + 1000, trailingIgnoredUserMs + 5_000)
      : lastAssistantAt + 1000;
  if (lastUserMessageAtMs > 0 && lastAssistantAt > 0 && lastUserMessageAtMs > allowedUserBoundaryMs) {
    return null;
  }

  const parsed = parseReplyQuestions(lastAssistantText);
  if (!parsed) return null;

  return {
    askedAt: lastAssistantAt || Date.now(),
    replyText: lastAssistantText,
    parsed,
  };
}

export function fingerprintString(input: string): string {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

export function summarizeQuestionTitle(text: string): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  if (oneLine.length <= MAX_PREVIEW_LEN) return oneLine;
  return `${oneLine.slice(0, MAX_PREVIEW_LEN - 1)}…`;
}
