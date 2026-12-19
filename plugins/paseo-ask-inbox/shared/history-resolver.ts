import { askUserAsyncInputSchema, normalizeAskUserQuestions } from "./ask-card";
import { collectCompactionTurnIds, isCompactionUserMessage } from "./compaction";
import { parseNativeQuestionRequest } from "./native-questions";
import { isSystemEnvelope, parseReplyQuestions } from "./question-parser";
import {
  formatQuestionHeading,
  stripOptionLetterPrefix,
  stripQuestionNumberPrefix,
} from "./question-prefix";
import type {
  InboxItemKind,
  ParsedOption,
  ParsedQuestion,
  ProjectedTimelineRow,
  QuestionInboxItem,
} from "./types";

const MAX_ASKED_SNAPSHOT_LEN = 12_000;
const MAX_CONTEXT_SNAPSHOT_LEN = 2_400;
const TIMESTAMP_MATCH_TOLERANCE_MS = 5_000;
const HANDLED_TIME_SLACK_MS = 10_000;

export interface ResolvedHistoryDetail {
  askedText: string;
  userReplyText: string;
  followUpText: string;
  matchedOriginal: boolean;
  recoveredQuestions?: ParsedQuestion[];
  recoveredContext?: string;
}

function parseTs(value: string | null | undefined): number {
  if (!value) return 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

export function formatQuestionSnapshotMarkdown(
  item: Pick<QuestionInboxItem, "questions" | "precedingContext">,
): string {
  const sections: string[] = [];
  const context = item.precedingContext.trim();
  if (context) {
    sections.push(
      context.length > MAX_CONTEXT_SNAPSHOT_LEN
        ? `${context.slice(0, MAX_CONTEXT_SNAPSHOT_LEN - 1)}…`
        : context,
    );
  }

  for (let i = 0; i < item.questions.length; i++) {
    const q = item.questions[i]!;
    const displayNumber = q.number !== null ? q.number : item.questions.length > 1 ? i + 1 : null;
    const lines = [`**${formatQuestionHeading(q.title, displayNumber)}**`];
    for (const opt of q.options) {
      const cleanLabel = stripOptionLetterPrefix(opt.label, opt.letter);
      const hasRecText = /推荐|recommended/i.test(cleanLabel);
      const rec = opt.recommended && !hasRecText ? "（推荐）" : "";
      const desc = opt.description ? `：${opt.description}` : "";
      lines.push(`- **${opt.letter}.** ${cleanLabel}${rec}${desc}`);
    }
    sections.push(lines.join("\n"));
  }

  const combined = sections.join("\n\n").trim();
  if (combined.length <= MAX_ASKED_SNAPSHOT_LEN) return combined;
  return `${combined.slice(0, MAX_ASKED_SNAPSHOT_LEN - 1)}…`;
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function unwrapToolInputObject(detail: unknown): Record<string, unknown> | null {
  if (!isObjectRecord(detail)) return null;
  let candidate: unknown = detail.input ?? detail.arguments;
  if (typeof candidate === "string") {
    try {
      candidate = JSON.parse(candidate);
    } catch {
      return null;
    }
  }
  if (!isObjectRecord(candidate)) return null;
  if (isObjectRecord(candidate.Arguments)) {
    return candidate.Arguments;
  }
  if (isObjectRecord(candidate.arguments)) {
    return candidate.arguments;
  }
  return candidate;
}

function extractCardIdFromToolOutput(detail: unknown): string | null {
  if (!isObjectRecord(detail)) return null;
  const output = detail.output;
  if (isObjectRecord(output)) {
    const structured = isObjectRecord(output.structuredContent)
      ? output.structuredContent
      : output;
    if (typeof structured.cardId === "string" && structured.cardId.trim()) {
      return structured.cardId.trim();
    }
    if (typeof output.text === "string") {
      const match = /\(cardId:\s*([^)\s]+)\)/.exec(output.text);
      if (match?.[1]) return match[1].trim();
    }
  } else if (typeof output === "string") {
    const match = /\(cardId:\s*([^)\s]+)\)/.exec(output);
    if (match?.[1]) return match[1].trim();
  }
  return null;
}

function isQuestionToolCall(item: ProjectedTimelineRow["item"]): boolean {
  if (item.type !== "tool_call") return false;
  const toolName = (item.mcp?.tool || item.name || "").trim().toLowerCase();
  return (
    toolName === "ask_user_async" ||
    toolName === "request_user_input_async" ||
    toolName === "request_user_input" ||
    toolName === "ask_user_question" ||
    toolName.endsWith(":ask_user_async") ||
    toolName.endsWith(".ask_user_async")
  );
}

export function extractQuestionsFromToolCallItem(item: ProjectedTimelineRow["item"]): {
  questions: ParsedQuestion[];
  context: string;
  cardId: string | null;
} | null {
  if (!isQuestionToolCall(item)) return null;
  const inputObj = unwrapToolInputObject(item.detail);
  if (!inputObj) return null;

  const parsedAsk = askUserAsyncInputSchema.safeParse(inputObj);
  if (parsedAsk.success) {
    return {
      questions: normalizeAskUserQuestions(parsedAsk.data.questions),
      context: parsedAsk.data.context?.trim() ?? "",
      cardId: extractCardIdFromToolOutput(item.detail),
    };
  }

  const nativeQuestions = parseNativeQuestionRequest({
    id: "tool-call",
    kind: "question",
    name: item.mcp?.tool || item.name || "request_user_input_async",
    input: inputObj,
    title: typeof inputObj.title === "string" ? inputObj.title : undefined,
    description: typeof inputObj.description === "string" ? inputObj.description : undefined,
  });
  if (nativeQuestions.length > 0) {
    return {
      questions: nativeQuestions,
      context:
        typeof inputObj.context === "string"
          ? inputObj.context.trim()
          : typeof inputObj.description === "string"
            ? inputObj.description.trim()
            : "",
      cardId: extractCardIdFromToolOutput(item.detail),
    };
  }

  return null;
}

export function parseQuestionsFromHistoryMarkdown(markdown: string): {
  questions: ParsedQuestion[];
  context: string;
} | null {
  const trimmed = markdown.trim();
  if (!trimmed) return null;

  const blocks = trimmed.split(/\n{2,}/);
  const questions: ParsedQuestion[] = [];
  const contextBlocks: string[] = [];

  for (const block of blocks) {
    const lines = block.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    if (lines.length === 0) continue;

    const headerMatch = /^\*\*(?:([0-9]+)\.\s+)?([\s\S]+?)\*\*$/.exec(lines[0]!);
    if (headerMatch && lines.length >= 2) {
      const options: ParsedOption[] = [];
      let allOptionsValid = true;
      for (let i = 1; i < lines.length; i++) {
        const optMatch = /^-\s+\*\*([A-H])\.\*\*\s+([\s\S]+)$/.exec(lines[i]!);
        if (!optMatch) {
          allOptionsValid = false;
          break;
        }
        const letter = optMatch[1]!;
        let rest = stripOptionLetterPrefix(optMatch[2]!.trim(), letter);
        let description: string | undefined;
        const descSep = rest.indexOf("：");
        if (descSep > 0) {
          description = rest.slice(descSep + 1).trim() || undefined;
          rest = rest.slice(0, descSep).trim();
        }
        const recommended = /（推荐）|\(recommended\)/i.test(rest);
        const withoutRec =
          rest
            .replace(/^\s*(?:（推荐）|\(recommended\))\s*/i, "")
            .replace(/\s*(?:（推荐）|\(recommended\))\s*$/i, "")
            .trim() || rest;
        const label = stripOptionLetterPrefix(withoutRec, letter);
        options.push({
          letter,
          label,
          ...(description ? { description } : {}),
          recommended,
        });
      }
      if (allOptionsValid && options.length > 0) {
        const num = headerMatch[1] ? Number(headerMatch[1]) : questions.length + 1;
        const resolvedNum = Number.isFinite(num) && num > 0 ? num : questions.length + 1;
        const cleanTitle = stripQuestionNumberPrefix(headerMatch[2]!.trim(), resolvedNum);
        questions.push({
          id: `q-${questions.length + 1}`,
          number: resolvedNum,
          title: cleanTitle,
          options,
          multiSelect: /(?:可多选|多选)/i.test(cleanTitle),
          allowCustom: true,
        });
        continue;
      }
    }

    if (questions.length === 0) {
      contextBlocks.push(block);
    }
  }

  if (questions.length > 0) {
    return {
      questions,
      context: contextBlocks.join("\n\n").trim(),
    };
  }

  const fromReplyParser = parseReplyQuestions(trimmed);
  if (fromReplyParser && fromReplyParser.questions.length > 0) {
    const hasOptions = fromReplyParser.questions.some((q) => q.options.length > 0);
    if (hasOptions) {
      return {
        questions: fromReplyParser.questions,
        context: fromReplyParser.precedingContext,
      };
    }
  }

  return null;
}

function findUserReplyAndFollowUp(
  rows: readonly ProjectedTimelineRow[],
  startIndex: number,
  compactionTurns: ReadonlySet<string>,
): { userReplyText: string; followUpText: string } {
  let userReplyText = "";
  let userReplyIdx = -1;
  for (let i = startIndex + 1; i < rows.length; i++) {
    const row = rows[i]!;
    if (
      row.item.type === "user_message" &&
      typeof row.item.text === "string" &&
      row.item.text.trim() &&
      !isSystemEnvelope(row.item.text) &&
      !isCompactionUserMessage(row.item)
    ) {
      userReplyText = row.item.text;
      userReplyIdx = i;
      break;
    }
  }

  let followUpText = "";
  if (userReplyIdx >= 0) {
    const followUpChunks: string[] = [];
    for (let i = userReplyIdx + 1; i < rows.length; i++) {
      const row = rows[i]!;
      if (row.turnId && compactionTurns.has(row.turnId)) continue;
      if (
        row.item.type === "user_message" &&
        typeof row.item.text === "string" &&
        row.item.text.trim() &&
        !isSystemEnvelope(row.item.text) &&
        !isCompactionUserMessage(row.item)
      ) {
        break;
      }
      if (
        row.item.type === "assistant_message" &&
        typeof row.item.text === "string" &&
        row.item.text.trim() &&
        !isSystemEnvelope(row.item.text)
      ) {
        followUpChunks.push(row.item.text.trim());
      }
    }
    followUpText = followUpChunks.join("\n\n");
  }

  return { userReplyText, followUpText };
}

export function resolveHistoryDetailFromTimeline(
  rows: readonly ProjectedTimelineRow[],
  options: {
    kind: InboxItemKind;
    replyAtIso?: string | null;
    handledAtMs?: number;
    askedPromptText?: string;
    cardId?: string;
  },
): ResolvedHistoryDetail | null {
  const compactionTurns = collectCompactionTurnIds(rows);
  const cleanAssistants: Array<{ index: number; ts: number; text: string }> = [];
  const questionToolCalls: Array<{
    index: number;
    ts: number;
    questions: ParsedQuestion[];
    context: string;
    cardId: string | null;
  }> = [];

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    if (row.turnId && compactionTurns.has(row.turnId)) continue;
    if (
      row.item.type === "assistant_message" &&
      typeof row.item.text === "string" &&
      row.item.text.trim() &&
      !isSystemEnvelope(row.item.text)
    ) {
      cleanAssistants.push({
        index: i,
        ts: parseTs(row.timestamp),
        text: row.item.text,
      });
    } else if (row.item.type === "tool_call") {
      const extracted = extractQuestionsFromToolCallItem(row.item);
      if (extracted && extracted.questions.length > 0) {
        questionToolCalls.push({
          index: i,
          ts: parseTs(row.timestamp),
          ...extracted,
        });
      }
    }
  }

  const snapshot = options.askedPromptText?.trim() ?? "";
  const targetMs = parseTs(options.replyAtIso);
  const handledMs = options.handledAtMs ?? 0;

  let matchedToolCall: (typeof questionToolCalls)[number] | null = null;
  if (
    questionToolCalls.length > 0 &&
    (options.kind === "structured-question" || options.kind === "native-question")
  ) {
    if (options.cardId) {
      matchedToolCall = questionToolCalls.find((tc) => tc.cardId === options.cardId) ?? null;
    }
    if (!matchedToolCall && targetMs > 0) {
      let bestDelta = Number.POSITIVE_INFINITY;
      for (const tc of questionToolCalls) {
        if (tc.ts <= 0) continue;
        const delta = Math.abs(tc.ts - targetMs);
        if (delta <= 30_000 && delta < bestDelta) {
          bestDelta = delta;
          matchedToolCall = tc;
        }
      }
    }
    if (!matchedToolCall && handledMs > 0) {
      for (let i = questionToolCalls.length - 1; i >= 0; i--) {
        const tc = questionToolCalls[i]!;
        if (tc.ts <= 0 || tc.ts <= handledMs + HANDLED_TIME_SLACK_MS) {
          matchedToolCall = tc;
          break;
        }
      }
    }
    if (!matchedToolCall && questionToolCalls.length === 1) {
      matchedToolCall = questionToolCalls[0]!;
    }
  }

  const parsedFromSnapshot = snapshot ? parseQuestionsFromHistoryMarkdown(snapshot) : null;
  const recoveredQuestions =
    matchedToolCall?.questions ?? parsedFromSnapshot?.questions ?? undefined;
  const recoveredContext = matchedToolCall?.context || parsedFromSnapshot?.context || "";

  if (
    (options.kind === "native-question" ||
      options.kind === "structured-question" ||
      options.kind === "permission" ||
      options.kind === "error") &&
    (snapshot || matchedToolCall)
  ) {
    let anchorIndex = matchedToolCall?.index ?? -1;
    let pairedAssistantText = "";

    if (matchedToolCall) {
      // Find the assistant final reply emitted immediately after ask_user_async (before user reply)
      for (let i = matchedToolCall.index + 1; i < rows.length; i++) {
        const row = rows[i]!;
        if (row.turnId && compactionTurns.has(row.turnId)) continue;
        if (
          row.item.type === "user_message" &&
          typeof row.item.text === "string" &&
          row.item.text.trim() &&
          !isSystemEnvelope(row.item.text) &&
          !isCompactionUserMessage(row.item)
        ) {
          break;
        }
        if (
          row.item.type === "assistant_message" &&
          typeof row.item.text === "string" &&
          row.item.text.trim() &&
          !isSystemEnvelope(row.item.text)
        ) {
          pairedAssistantText = pairedAssistantText
            ? `${pairedAssistantText}\n\n${row.item.text.trim()}`
            : row.item.text.trim();
          anchorIndex = i;
        }
      }
    } else if (handledMs > 0) {
      for (let i = cleanAssistants.length - 1; i >= 0; i--) {
        const candidate = cleanAssistants[i]!;
        if (candidate.ts > 0 && candidate.ts <= handledMs + HANDLED_TIME_SLACK_MS) {
          anchorIndex = candidate.index;
          pairedAssistantText = candidate.text.trim();
          break;
        }
      }
    }

    const replyAndFollowUp =
      anchorIndex >= 0
        ? findUserReplyAndFollowUp(rows, anchorIndex, compactionTurns)
        : {
            userReplyText: "",
            followUpText:
              cleanAssistants.find(
                (entry) => handledMs <= 0 || entry.ts >= handledMs - TIMESTAMP_MATCH_TOLERANCE_MS,
              )?.text ?? "",
          };

    const effectiveAskedText =
      snapshot ||
      (matchedToolCall
        ? formatQuestionSnapshotMarkdown({
            questions: matchedToolCall.questions,
            precedingContext: pairedAssistantText || matchedToolCall.context,
          })
        : pairedAssistantText);

    return {
      askedText: effectiveAskedText,
      userReplyText: replyAndFollowUp.userReplyText,
      followUpText: replyAndFollowUp.followUpText,
      matchedOriginal: true,
      ...(recoveredQuestions ? { recoveredQuestions } : {}),
      ...(pairedAssistantText || recoveredContext
        ? { recoveredContext: pairedAssistantText || recoveredContext }
        : {}),
    };
  }

  if (cleanAssistants.length === 0) {
    if (!snapshot) return null;
    return {
      askedText: snapshot,
      userReplyText: "",
      followUpText: "",
      matchedOriginal: true,
      ...(recoveredQuestions ? { recoveredQuestions } : {}),
      ...(recoveredContext ? { recoveredContext } : {}),
    };
  }

  let matched: { index: number; ts: number; text: string } | null = null;
  let matchedOriginal = false;

  if (targetMs > 0) {
    let bestDelta = Number.POSITIVE_INFINITY;
    for (const candidate of cleanAssistants) {
      if (candidate.ts <= 0) continue;
      const delta = Math.abs(candidate.ts - targetMs);
      if (delta <= TIMESTAMP_MATCH_TOLERANCE_MS && delta < bestDelta) {
        bestDelta = delta;
        matched = candidate;
      }
    }
    if (matched) matchedOriginal = true;
  }

  if (!matched && options.kind !== "report") {
    for (let i = cleanAssistants.length - 1; i >= 0; i--) {
      const candidate = cleanAssistants[i]!;
      if (handledMs > 0 && candidate.ts > 0 && candidate.ts > handledMs + HANDLED_TIME_SLACK_MS) {
        continue;
      }
      if (parseReplyQuestions(candidate.text)) {
        matched = candidate;
        matchedOriginal = true;
        break;
      }
    }
    if (!matched) {
      for (let i = cleanAssistants.length - 1; i >= 0; i--) {
        if (parseReplyQuestions(cleanAssistants[i]!.text)) {
          matched = cleanAssistants[i]!;
          matchedOriginal = true;
          break;
        }
      }
    }
  }

  if (!matched && snapshot) {
    return {
      askedText: snapshot,
      userReplyText: "",
      followUpText: cleanAssistants[cleanAssistants.length - 1]?.text ?? "",
      matchedOriginal: true,
      ...(recoveredQuestions ? { recoveredQuestions } : {}),
      ...(recoveredContext ? { recoveredContext } : {}),
    };
  }

  if (!matched && handledMs > 0) {
    for (let i = cleanAssistants.length - 1; i >= 0; i--) {
      const candidate = cleanAssistants[i]!;
      if (candidate.ts > 0 && candidate.ts <= handledMs + HANDLED_TIME_SLACK_MS) {
        matched = candidate;
        matchedOriginal = true;
        break;
      }
    }
  }

  if (!matched) {
    matched = cleanAssistants[cleanAssistants.length - 1]!;
  }

  const { userReplyText, followUpText } = findUserReplyAndFollowUp(
    rows,
    matched.index,
    compactionTurns,
  );

  const parsedFromMatched =
    options.kind !== "report" ? parseReplyQuestions(matched.text) : null;
  const finalRecoveredQuestions =
    recoveredQuestions ??
    (parsedFromMatched && parsedFromMatched.questions.some((q) => q.options.length > 0)
      ? parsedFromMatched.questions
      : undefined);
  const finalRecoveredContext =
    recoveredContext || parsedFromMatched?.precedingContext || "";

  return {
    askedText: matched.text,
    userReplyText,
    followUpText,
    matchedOriginal,
    ...(finalRecoveredQuestions ? { recoveredQuestions: finalRecoveredQuestions } : {}),
    ...(finalRecoveredContext ? { recoveredContext: finalRecoveredContext } : {}),
  };
}
