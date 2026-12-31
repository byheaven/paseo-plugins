import { z } from "zod";
import {
  decisionFeedbackValueSchema,
  mergeQuestionFeedbackMaps,
  questionFeedbackMapSchema,
} from "./decision-feedback";
import { estimateUtf8Bytes } from "./drafts";
import {
  dedupeAnswerDisplayPrefixes,
  stripOptionLetterPrefix,
  stripQuestionNumberPrefix,
} from "./question-prefix";
import { failureKindSchema } from "./recovery-contract";
import {
  askCardSpinOffDispatchSchema,
  askCardSpinOffTopicSchema,
  mergeSpinOffDispatch,
  type AskCardSpinOffDispatch,
  type AskCardSpinOffTopic,
} from "./spin-off";
import { CALENDAR_TIME_BUCKETS, resolveCalendarTimeBucket } from "./time-buckets";
import {
  HISTORY_WINDOW_MS,
  type HistoryGroupMode,
  type HistoryQuestionAnswer,
  type HistoryTypeFilter,
  type InboxAnswerDraft,
  type InboxHistoryAction,
  type InboxHistoryEntry,
  type PersistedInboxItemKind,
  type ParsedQuestion,
} from "./types";

export const HISTORY_LEDGER_MAX_ITEMS_PER_HOST = 200;
export const HISTORY_MAX_BYTES_PER_ENTRY = 48 * 1024;
export const HISTORY_RESPONSE_PREVIEW_LEN = 320;

export const inboxItemKindSchema = z.enum([
  "structured-question",
  "text-question",
  "native-question",
  "permission",
  "error",
  "report",
]);

export const inboxHistoryActionSchema = z.enum([
  "answered",
  "dismissed",
  "annotated",
  "read",
  "approved",
  "denied",
  "retried",
  "delegated",
  "acknowledged",
]);

export const historyOptionSchema = z.object({
  letter: z.string().min(1).max(8),
  label: z.string().min(1).max(320),
  description: z.string().max(1200).optional(),
  recommended: z.boolean(),
});

export const historyQuestionSchema = z.object({
  id: z.string().min(1).max(64),
  number: z.number().int().positive().nullable(),
  title: z.string().min(1).max(800),
  options: z.array(historyOptionSchema).max(16),
  multiSelect: z.boolean(),
  allowCustom: z.boolean(),
});

export const historyQuestionAnswerSchema = z.object({
  letters: z.array(z.string().max(8)).max(16),
  customText: z.string().max(8_000),
  skipped: z.boolean().optional(),
});

export const historyLedgerRecordSchema = z.object({
  id: z.string().min(1).max(180),
  agentId: z.string().min(1).max(128),
  workspaceId: z.string().max(128).nullable().default(null),
  provider: z.string().max(64).default(""),
  kind: inboxItemKindSchema,
  failureKind: failureKindSchema.optional(),
  action: inboxHistoryActionSchema,
  handledAtMs: z.number().int().nonnegative(),
  replyAtIso: z.string().max(64).nullable().default(null),
  title: z.string().max(160),
  projectKey: z.string().max(64),
  projectLabel: z.string().max(64),
  summary: z.string().max(240),
  responsePreview: z.string().max(400).default(""),
  responseText: z.string().max(16_000).default(""),
  contextText: z.string().max(8_000).default(""),
  askedPromptText: z.string().max(16_000).default(""),
  questions: z.array(historyQuestionSchema).max(16).optional(),
  answers: z.record(z.string(), historyQuestionAnswerSchema).optional(),
  cardId: z.string().max(96).optional(),
  openedAt: z.string().max(64).optional(),
  decisionFeedback: decisionFeedbackValueSchema.nullable().optional(),
  decisionFeedbackVersion: z.number().int().nonnegative().optional(),
  questionFeedback: questionFeedbackMapSchema.optional(),
  spinOffTopic: askCardSpinOffTopicSchema.optional(),
  spinOffDispatch: askCardSpinOffDispatchSchema.optional(),
  isBot: z.boolean().default(false),
  scheduleId: z.string().max(128).nullable().default(null),
});

export type HistoryLedgerRecord = z.output<typeof historyLedgerRecordSchema>;

export const hostHistorySnapshotSchema = z.object({
  serverId: z.string().min(1).max(128),
  hostLabel: z.string().max(128),
  generatedAtMs: z.number().int().nonnegative(),
  supportsDecisionFeedback: z.boolean().optional(),
  supportsPerQuestionFeedback: z.boolean().optional(),
  entries: z.array(historyLedgerRecordSchema),
});

export type HostHistorySnapshot = z.output<typeof hostHistorySnapshotSchema>;

export interface HistorySection {
  readonly key: string;
  readonly label: string;
  readonly items: readonly InboxHistoryEntry[];
}

export interface HistoryTypeCounts {
  readonly all: number;
  readonly questions: number;
  readonly approvals: number;
  readonly reports: number;
  readonly errors: number;
  readonly dismissed: number;
}

export function trimHistoryPreview(value: string, maxLen = HISTORY_RESPONSE_PREVIEW_LEN): string {
  const cleaned = value.replace(/\s+/g, " ").trim();
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, maxLen - 1)}…`;
}

export function buildHistoryAnswersFromDraft(
  questions: readonly ParsedQuestion[],
  draft: InboxAnswerDraft,
): Record<string, HistoryQuestionAnswer> {
  const result: Record<string, HistoryQuestionAnswer> = {};
  for (const question of questions) {
    const sel = draft[question.id];
    if (!sel) continue;
    const trimmedCustom = sel.customText.trim();
    if (sel.skipped) {
      result[question.id] = { letters: [], customText: "", skipped: true };
      continue;
    }
    if (sel.letters.length === 0 && !trimmedCustom) continue;
    result[question.id] = {
      letters: sel.letters.slice(),
      customText: trimmedCustom,
    };
  }
  return result;
}

function normalizeLetterToken(raw: string): string {
  const trimmed = raw.trim().toUpperCase();
  if (!trimmed) return "";
  const code = trimmed.charCodeAt(0);
  if (code >= 0xff21 && code <= 0xff28) {
    return String.fromCharCode(code - 0xff21 + 65);
  }
  return trimmed;
}

function normalizeTextForCompare(text: string): string {
  return text.replace(/\s+/g, " ").trim().toLowerCase();
}

function parseAnswerSegmentForQuestion(
  question: ParsedQuestion,
  rawSegment: string,
): HistoryQuestionAnswer | null {
  const trimmed = rawSegment.trim();
  if (!trimmed) return null;

  if (/^(?:跳过|skip(?:ped)?)$/i.test(trimmed)) {
    return { letters: [], customText: "", skipped: true };
  }

  let body = trimmed;
  let customText = "";

  const inlineNote = /^(.*?)[（(]补充[：:]\s*([\s\S]+?)[）)]$/.exec(body);
  if (inlineNote) {
    body = inlineNote[1]!.trim();
    customText = inlineNote[2]!.trim();
  } else {
    const blockNote = /^([\s\S]*?)\n+\s*补充[：:]\s*([\s\S]+)$/.exec(body);
    if (blockNote) {
      body = blockNote[1]!.trim();
      customText = blockNote[2]!.trim();
    }
  }

  const validLetters = new Set(question.options.map((opt) => opt.letter.toUpperCase()));
  const letters: string[] = [];
  const addLetter = (candidate: string) => {
    const normalized = normalizeLetterToken(candidate);
    if (validLetters.has(normalized) && !letters.includes(normalized)) {
      letters.push(normalized);
    }
  };

  if (question.options.length > 0) {
    const parts = body.split(/\s*\+\s*/);
    let allMatchedOptions = parts.length > 0;
    for (const part of parts) {
      const piece = part.trim();
      if (!piece) {
        allMatchedOptions = false;
        break;
      }
      const letterOnly = /^([A-HＡ-Ｈ])$/i.exec(piece);
      if (letterOnly) {
        const letter = normalizeLetterToken(letterOnly[1]!);
        if (validLetters.has(letter)) {
          addLetter(letter);
          continue;
        }
      }
      const letterWithLabel = /^([A-HＡ-Ｈ])[.、)）:：\s]\s*(.*)$/i.exec(piece);
      if (letterWithLabel) {
        const letter = normalizeLetterToken(letterWithLabel[1]!);
        if (validLetters.has(letter)) {
          addLetter(letter);
          continue;
        }
      }
      const normPiece = normalizeTextForCompare(piece);
      const exactLabelMatch = question.options.find(
        (opt) =>
          normalizeTextForCompare(opt.label) === normPiece ||
          normalizeTextForCompare(stripOptionLetterPrefix(opt.label, opt.letter)) ===
            normalizeTextForCompare(stripOptionLetterPrefix(piece, opt.letter)),
      );
      if (exactLabelMatch) {
        addLetter(exactLabelMatch.letter);
        continue;
      }
      allMatchedOptions = false;
    }

    if (!allMatchedOptions && letters.length === 0) {
      // Handle compact form like "A：自定义说明", "A，补充说明", or "A+B（补充）：说明"
      const colonNote = /^([A-HＡ-Ｈ](?:\s*\+\s*[A-HＡ-Ｈ])*)(?:[（(]补充[）)])?[：:，,]\s*([\s\S]+)$/i.exec(
        body,
      );
      if (colonNote) {
        for (const tok of colonNote[1]!.split(/\s*\+\s*/)) {
          addLetter(tok);
        }
        if (letters.length > 0) {
          customText = [customText, colonNote[2]!.trim()].filter(Boolean).join("\n");
        }
      }
    }

    if (letters.length === 0) {
      // Native question format: "Option label (custom note)" or "Option A, Option B: custom"
      const parenNote = /^(.*?)\s*\(([^()]+)\)$/.exec(body);
      const candidateLabelsRaw = parenNote ? parenNote[1]!.trim() : body;
      const matchedFromList: string[] = [];
      for (const token of candidateLabelsRaw.split(/\s*,\s*/)) {
        const normTok = normalizeTextForCompare(token);
        const found = question.options.find(
          (opt) =>
            normalizeTextForCompare(opt.label) === normTok ||
            normalizeTextForCompare(stripOptionLetterPrefix(opt.label, opt.letter)) ===
              normalizeTextForCompare(stripOptionLetterPrefix(token, opt.letter)),
        );
        if (found && !matchedFromList.includes(found.letter)) {
          matchedFromList.push(found.letter);
        }
      }
      if (matchedFromList.length > 0) {
        letters.push(...matchedFromList);
        if (parenNote) {
          customText = [customText, parenNote[2]!.trim()].filter(Boolean).join("\n");
        }
      }
    }

    if (letters.length === 0 && !customText) {
      customText = trimmed;
    }
  } else {
    customText = trimmed;
  }

  return {
    letters,
    customText,
  };
}

export function inferHistoryAnswersFromResponseText(
  questions: readonly ParsedQuestion[],
  responseText: string,
): Record<string, HistoryQuestionAnswer> {
  const cleaned = responseText.trim();
  if (!cleaned || questions.length === 0) return {};

  if (questions.length === 1) {
    const parsed = parseAnswerSegmentForQuestion(questions[0]!, cleaned);
    return parsed ? { [questions[0]!.id]: parsed } : {};
  }

  const questionByNumber = new Map<number, ParsedQuestion>();
  for (let i = 0; i < questions.length; i++) {
    const q = questions[i]!;
    questionByNumber.set(q.number ?? i + 1, q);
  }

  const answers: Record<string, HistoryQuestionAnswer> = {};
  const lines = cleaned.split(/\r?\n/);

  const mergeAnswer = (q: ParsedQuestion, next: HistoryQuestionAnswer) => {
    const existing = answers[q.id];
    if (!existing) {
      answers[q.id] = next;
      return;
    }
    if (next.skipped && existing.letters.length === 0 && !existing.customText) {
      answers[q.id] = { letters: [], customText: "", skipped: true };
      return;
    }
    const mergedLetters = existing.letters.slice();
    for (const letter of next.letters) {
      if (!mergedLetters.includes(letter)) mergedLetters.push(letter);
    }
    const mergedCustom = [existing.customText, next.customText]
      .map((s) => s.trim())
      .filter((s, idx, arr) => s.length > 0 && arr.indexOf(s) === idx)
      .join("\n");
    answers[q.id] = {
      letters: mergedLetters,
      customText: mergedCustom,
    };
  };

  let lastMatchedQuestion: ParsedQuestion | null = null;
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    // 1) Compact multi-token line like "1A 2B+C 3A"
    const compactTokens = line.split(/[ \t,，;；]+/).filter(Boolean);
    if (
      compactTokens.length > 0 &&
      compactTokens.every((tok) => /^([0-9]+)\s*([A-HＡ-Ｈ](?:\+[A-HＡ-Ｈ])*)$/i.test(tok))
    ) {
      let matchedAny = false;
      for (const tok of compactTokens) {
        const m = /^([0-9]+)\s*([A-HＡ-Ｈ](?:\+[A-HＡ-Ｈ])*)$/i.exec(tok);
        if (!m) continue;
        const q = questionByNumber.get(Number(m[1]));
        if (!q) continue;
        const parsed = parseAnswerSegmentForQuestion(q, m[2]!);
        if (parsed) {
          mergeAnswer(q, parsed);
          matchedAny = true;
        }
      }
      if (matchedAny) {
        lastMatchedQuestion = null;
        continue;
      }
    }

    // 2) Compact note line like "1A：自定义说明" or "1A（补充）：说明"
    const compactNote = /^([0-9]+)([A-HＡ-Ｈ](?:\+[A-HＡ-Ｈ])*)(?:[（(]补充[）)])?[：:]\s*(.+)$/i.exec(
      line,
    );
    if (compactNote) {
      const q = questionByNumber.get(Number(compactNote[1]));
      if (q) {
        const parsed = parseAnswerSegmentForQuestion(
          q,
          `${compactNote[2]}（补充：${compactNote[3]}）`,
        );
        if (parsed) {
          mergeAnswer(q, parsed);
          lastMatchedQuestion = q;
          continue;
        }
      }
    }

    // 3) Numbered line: "1. A. Label..." or "2：跳过" or "Q1: A..."
    const numbered = /^(?:Q)?([0-9]+)[.、)）:：]\s*(.+)$/i.exec(line);
    if (numbered) {
      const q = questionByNumber.get(Number(numbered[1]));
      if (q) {
        const parsed = parseAnswerSegmentForQuestion(q, numbered[2]!);
        if (parsed) {
          mergeAnswer(q, parsed);
          lastMatchedQuestion = q;
          continue;
        }
      }
    }

    // 4) Continuation supplementary line for previous numbered question
    if (lastMatchedQuestion) {
      const supp = /^补充[：:]\s*(.+)$/.exec(line);
      if (supp) {
        mergeAnswer(lastMatchedQuestion, { letters: [], customText: supp[1]!.trim() });
      }
    }
  }

  return answers;
}

function clampText(value: string, maxLen: number): string {
  if (value.length <= maxLen) return value;
  return maxLen <= 1 ? value.slice(0, maxLen) : `${value.slice(0, maxLen - 1)}…`;
}

function clampNonEmpty(value: string, maxLen: number, fallback: string): string {
  const trimmed = value.trim();
  if (!trimmed) return fallback.slice(0, maxLen);
  return clampText(trimmed, maxLen);
}

function normalizeSpinOffTopicForHistory(
  raw: AskCardSpinOffTopic | undefined,
): AskCardSpinOffTopic | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const question = typeof raw.question === "string" ? clampText(raw.question.trim(), 400) : "";
  const context = typeof raw.context === "string" ? clampText(raw.context.trim(), 1600) : "";
  if (!question || !context) return undefined;
  const title =
    typeof raw.title === "string" && raw.title.trim()
      ? clampText(raw.title.trim(), 120)
      : undefined;
  return { ...(title ? { title } : {}), question, context };
}

function normalizeSpinOffDispatchForHistory(
  raw: AskCardSpinOffDispatch | undefined,
): AskCardSpinOffDispatch | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  if (raw.status !== "pending" && raw.status !== "sent" && raw.status !== "failed") {
    return undefined;
  }
  return {
    status: raw.status,
    ...(typeof raw.botName === "string" && raw.botName.trim()
      ? { botName: clampText(raw.botName.trim(), 120) }
      : {}),
    ...(raw.botServerId === null
      ? { botServerId: null }
      : typeof raw.botServerId === "string" && raw.botServerId.trim()
        ? { botServerId: clampText(raw.botServerId.trim(), 128) }
        : {}),
    ...(typeof raw.botAgentId === "string" && raw.botAgentId.trim()
      ? { botAgentId: clampText(raw.botAgentId.trim(), 128) }
      : {}),
    ...(typeof raw.sentAt === "string" && raw.sentAt.trim()
      ? { sentAt: clampText(raw.sentAt.trim(), 64) }
      : {}),
    ...(typeof raw.error === "string" && raw.error.trim()
      ? { error: clampText(raw.error.trim(), 600) }
      : {}),
  };
}

/**
 * Normalizes a history ledger record so every field strictly satisfies `historyLedgerRecordSchema`
 * constraints (e.g. long Codex native questions >800 chars, long option labels/descriptions, or
 * oversized answer text) before persisting or reloading.
 */
export function normalizeHistoryLedgerRecord(record: HistoryLedgerRecord): HistoryLedgerRecord {
  const normalizedQuestions = Array.isArray(record.questions)
    ? record.questions.slice(0, 16).map((q, idx) => {
        const number =
          typeof q.number === "number" && Number.isInteger(q.number) && q.number > 0
            ? q.number
            : null;
        const displayNumber = number ?? (record.questions!.length > 1 ? idx + 1 : null);
        return {
          id: clampNonEmpty(q.id, 64, `q-${idx + 1}`),
          number,
          title: clampNonEmpty(
            stripQuestionNumberPrefix(q.title, displayNumber),
            800,
            `问题 ${idx + 1}`,
          ),
          options: Array.isArray(q.options)
            ? q.options.slice(0, 16).map((opt, optIdx) => {
                const letter = clampNonEmpty(
                  opt.letter,
                  8,
                  String.fromCharCode(65 + (optIdx % 26)),
                );
                return {
                  letter,
                  label: clampNonEmpty(
                    stripOptionLetterPrefix(opt.label, letter),
                    320,
                    `选项 ${optIdx + 1}`,
                  ),
                  ...(typeof opt.description === "string"
                    ? { description: clampText(opt.description, 1_200) }
                    : {}),
                  recommended: Boolean(opt.recommended),
                };
              })
            : [],
          multiSelect: Boolean(q.multiSelect),
          allowCustom: Boolean(q.allowCustom),
        };
      })
    : undefined;

  let normalizedAnswers: Record<string, HistoryQuestionAnswer> | undefined;
  if (record.answers && typeof record.answers === "object" && !Array.isArray(record.answers)) {
    const entries = Object.entries(record.answers).slice(0, 32);
    if (entries.length > 0) {
      normalizedAnswers = {};
      for (const [key, ans] of entries) {
        if (!ans || typeof ans !== "object") continue;
        const safeKey = clampNonEmpty(key, 64, "q");
        normalizedAnswers[safeKey] = {
          letters: Array.isArray(ans.letters)
            ? ans.letters
                .filter((l): l is string => typeof l === "string" && l.length > 0)
                .slice(0, 16)
                .map((l) => l.slice(0, 8))
            : [],
          customText: typeof ans.customText === "string" ? clampText(ans.customText, 8_000) : "",
          ...(ans.skipped ? { skipped: true } : {}),
        };
      }
      if (Object.keys(normalizedAnswers).length === 0) {
        normalizedAnswers = undefined;
      }
    }
  }

  const candidate: HistoryLedgerRecord = {
    id: clampNonEmpty(record.id, 180, `${record.agentId || "agent"}:${record.handledAtMs}`),
    agentId: clampNonEmpty(record.agentId, 128, "unknown"),
    workspaceId:
      typeof record.workspaceId === "string" ? clampText(record.workspaceId, 128) : null,
    provider: typeof record.provider === "string" ? clampText(record.provider, 64) : "",
    kind: record.kind,
    ...(record.failureKind === "error" || record.failureKind === "rate_limit"
      ? { failureKind: record.failureKind }
      : {}),
    action: record.action,
    handledAtMs:
      typeof record.handledAtMs === "number" && Number.isFinite(record.handledAtMs) && record.handledAtMs >= 0
        ? Math.floor(record.handledAtMs)
        : 0,
    replyAtIso:
      typeof record.replyAtIso === "string" && record.replyAtIso.trim()
        ? clampText(record.replyAtIso.trim(), 64)
        : null,
    title: clampText(record.title ?? "", 160),
    projectKey: clampText(record.projectKey ?? "", 64),
    projectLabel: clampText(record.projectLabel ?? "", 64),
    summary: clampText(
      normalizedQuestions?.[0]
        ? stripQuestionNumberPrefix(record.summary ?? "", normalizedQuestions[0].number ?? 1)
        : (record.summary ?? ""),
      240,
    ),
    responsePreview: clampText(
      dedupeAnswerDisplayPrefixes(record.responsePreview ?? ""),
      400,
    ),
    responseText: clampText(record.responseText ?? "", 16_000),
    contextText: clampText(record.contextText ?? "", 8_000),
    askedPromptText: clampText(record.askedPromptText ?? "", 16_000),
    ...(normalizedQuestions ? { questions: normalizedQuestions } : {}),
    ...(normalizedAnswers ? { answers: normalizedAnswers } : {}),
    ...(typeof record.cardId === "string" && record.cardId.trim()
      ? { cardId: clampText(record.cardId.trim(), 96) }
      : {}),
    ...(typeof record.openedAt === "string" && record.openedAt.trim()
      ? { openedAt: clampText(record.openedAt.trim(), 64) }
      : {}),
    ...(record.decisionFeedback === "skip_next_time" || record.decisionFeedback === null
      ? { decisionFeedback: record.decisionFeedback }
      : {}),
    ...(typeof record.decisionFeedbackVersion === "number" &&
    Number.isInteger(record.decisionFeedbackVersion) &&
    record.decisionFeedbackVersion >= 0
      ? { decisionFeedbackVersion: record.decisionFeedbackVersion }
      : {}),
    ...(record.questionFeedback && questionFeedbackMapSchema.safeParse(record.questionFeedback).success
      ? { questionFeedback: record.questionFeedback }
      : {}),
    ...(normalizeSpinOffTopicForHistory(record.spinOffTopic)
      ? { spinOffTopic: normalizeSpinOffTopicForHistory(record.spinOffTopic)! }
      : {}),
    ...(normalizeSpinOffDispatchForHistory(record.spinOffDispatch)
      ? { spinOffDispatch: normalizeSpinOffDispatchForHistory(record.spinOffDispatch)! }
      : {}),
    isBot: Boolean(record.isBot),
    scheduleId:
      typeof record.scheduleId === "string" && record.scheduleId.trim()
        ? clampText(record.scheduleId.trim(), 128)
        : null,
  };

  return historyLedgerRecordSchema.parse(candidate);
}

export function fitHistoryRecordWithinByteLimit(
  record: HistoryLedgerRecord,
  maxBytes = HISTORY_MAX_BYTES_PER_ENTRY,
): HistoryLedgerRecord {
  const normalized = normalizeHistoryLedgerRecord(record);
  if (estimateUtf8Bytes(normalized) <= maxBytes) return normalized;

  let next: HistoryLedgerRecord = { ...normalized };
  if (next.askedPromptText.length > 2_000) {
    next = { ...next, askedPromptText: `${next.askedPromptText.slice(0, 1_999)}…` };
    if (estimateUtf8Bytes(next) <= maxBytes) return next;
  }
  if (next.contextText.length > 1_200) {
    next = { ...next, contextText: `${next.contextText.slice(0, 1_199)}…` };
    if (estimateUtf8Bytes(next) <= maxBytes) return next;
  }
  if (next.askedPromptText.length > 0 && next.questions && next.questions.length > 0) {
    next = { ...next, askedPromptText: "" };
    if (estimateUtf8Bytes(next) <= maxBytes) return next;
  }
  if (next.contextText.length > 0) {
    next = { ...next, contextText: "" };
    if (estimateUtf8Bytes(next) <= maxBytes) return next;
  }
  if (next.responseText.length > 2_000) {
    next = { ...next, responseText: `${next.responseText.slice(0, 1_999)}…` };
  }
  return next;
}

/** An ignored card that was reopened and answered has one outcome. */
function dropReopenedDismissals<
  Entry extends Pick<InboxHistoryEntry, "agentId" | "cardId" | "action" | "handledAtMs"> & {
    readonly serverId?: string;
  },
>(entries: readonly Entry[]): Entry[] {
  const key = ({ serverId, agentId, cardId }: Entry) => JSON.stringify([serverId, agentId, cardId]);
  const answeredAt = new Map<string, number>();
  for (const entry of entries) {
    if (!entry.cardId || entry.action !== "answered") continue;
    answeredAt.set(key(entry), Math.max(entry.handledAtMs, answeredAt.get(key(entry)) ?? 0));
  }
  return entries.filter(
    (entry) =>
      !entry.cardId ||
      entry.action !== "dismissed" ||
      entry.handledAtMs > (answeredAt.get(key(entry)) ?? 0),
  );
}

export function pruneHistoryRecords(
  records: readonly HistoryLedgerRecord[],
  nowMs: number,
  options: {
    maxItems?: number;
    windowMs?: number;
  } = {},
): HistoryLedgerRecord[] {
  const maxItems = options.maxItems ?? HISTORY_LEDGER_MAX_ITEMS_PER_HOST;
  const windowMs = options.windowMs ?? HISTORY_WINDOW_MS;
  const cutoff = nowMs - windowMs;

  const byId = new Map<string, HistoryLedgerRecord>();
  for (const raw of records) {
    if (!Number.isFinite(raw.handledAtMs) || raw.handledAtMs <= 0) continue;
    if (raw.handledAtMs < cutoff) continue;
    const bounded = fitHistoryRecordWithinByteLimit(raw);
    const prev = byId.get(bounded.id);
    if (!prev || bounded.handledAtMs >= prev.handledAtMs) {
      byId.set(bounded.id, bounded);
    }
  }

  return dropReopenedDismissals(Array.from(byId.values()))
    .sort((a, b) => b.handledAtMs - a.handledAtMs || a.id.localeCompare(b.id))
    .slice(0, maxItems);
}

const DEDUP_TIME_SLACK_MS = 15_000;

function isSameHistoryEvent(a: InboxHistoryEntry, b: InboxHistoryEntry): boolean {
  if (a.serverId !== b.serverId || a.agentId !== b.agentId) return false;
  if (a.cardId && b.cardId) {
    return a.cardId === b.cardId && a.action === b.action;
  }
  if (
    a.action === b.action &&
    a.kind === b.kind &&
    Math.abs(a.handledAtMs - b.handledAtMs) <= DEDUP_TIME_SLACK_MS
  ) {
    return true;
  }
  return false;
}

export function mergeHostHistoryEntries(params: {
  readonly ledgerEntries: readonly InboxHistoryEntry[];
  readonly legacyEntries: readonly InboxHistoryEntry[];
  readonly archivedByAgentId?: ReadonlyMap<string, boolean>;
}): InboxHistoryEntry[] {
  const merged: InboxHistoryEntry[] = [];

  for (const ledger of params.ledgerEntries) {
    const liveArchived = params.archivedByAgentId?.get(ledger.agentId);
    merged.push(
      liveArchived !== undefined ? { ...ledger, archived: liveArchived } : ledger,
    );
  }

  for (const legacy of params.legacyEntries) {
    const matchedIdx = merged.findIndex((candidate) => isSameHistoryEvent(candidate, legacy));
    if (matchedIdx >= 0) {
      const existing = merged[matchedIdx]!;
      const existingVer = existing.decisionFeedbackVersion ?? -1;
      const legacyVer = legacy.decisionFeedbackVersion ?? -1;
      const preferLegacyFeedback =
        legacyVer > existingVer ||
        (legacyVer === existingVer &&
          existing.decisionFeedback === undefined &&
          legacy.decisionFeedback !== undefined);
      const mergedFeedback = preferLegacyFeedback
        ? legacy.decisionFeedback
        : existing.decisionFeedback;
      const mergedFeedbackVersion = preferLegacyFeedback
        ? legacy.decisionFeedbackVersion
        : existing.decisionFeedbackVersion;
      const mergedQuestionFeedback = mergeQuestionFeedbackMaps(
        legacy.questionFeedback,
        existing.questionFeedback,
      );
      const mergedSpinOffDispatch = mergeSpinOffDispatch(
        legacy.spinOffDispatch,
        existing.spinOffDispatch,
      );
      merged[matchedIdx] = {
        ...existing,
        ...(existing.failureKind || legacy.failureKind
          ? { failureKind: existing.failureKind ?? legacy.failureKind }
          : {}),
        ...(existing.openedAt || legacy.openedAt
          ? { openedAt: existing.openedAt ?? legacy.openedAt }
          : {}),
        ...(mergedFeedback !== undefined ? { decisionFeedback: mergedFeedback } : {}),
        ...(mergedFeedbackVersion !== undefined
          ? { decisionFeedbackVersion: mergedFeedbackVersion }
          : {}),
        ...(mergedQuestionFeedback ? { questionFeedback: mergedQuestionFeedback } : {}),
        ...(existing.spinOffTopic || legacy.spinOffTopic
          ? { spinOffTopic: existing.spinOffTopic ?? legacy.spinOffTopic }
          : {}),
        ...(mergedSpinOffDispatch ? { spinOffDispatch: mergedSpinOffDispatch } : {}),
        archived: existing.archived || legacy.archived,
        questions: existing.questions && existing.questions.length > 0 ? existing.questions : legacy.questions,
        answers:
          existing.answers && Object.keys(existing.answers).length > 0
            ? existing.answers
            : legacy.answers,
        responseText: existing.responseText || legacy.responseText || legacy.responsePreview,
        responsePreview: existing.responsePreview || legacy.responsePreview,
        askedPromptText: existing.askedPromptText || legacy.askedPromptText,
        contextText: existing.contextText || legacy.contextText,
      };
      continue;
    }
    merged.push(legacy);
  }

  return dropReopenedDismissals(merged).sort((a, b) => b.handledAtMs - a.handledAtMs || a.id.localeCompare(b.id));
}

export function isQuestionHistoryKind(kind: PersistedInboxItemKind): boolean {
  return (
    kind === "structured-question" ||
    kind === "text-question" ||
    kind === "native-question"
  );
}

export function matchesHistoryTypeFilter(
  entry: Pick<InboxHistoryEntry, "kind" | "action">,
  filter: HistoryTypeFilter,
): boolean {
  if (filter === "all") return true;
  if (filter === "questions") return isQuestionHistoryKind(entry.kind);
  if (filter === "approvals") return entry.kind === "permission";
  if (filter === "reports") return entry.kind === "report";
  if (filter === "errors") return entry.kind === "error";
  if (filter === "dismissed") return entry.action === "dismissed";
  return true;
}

export function countHistoryTypes(entries: readonly InboxHistoryEntry[]): HistoryTypeCounts {
  let questions = 0;
  let approvals = 0;
  let reports = 0;
  let errors = 0;
  let dismissed = 0;
  for (const entry of entries) {
    if (isQuestionHistoryKind(entry.kind)) questions += 1;
    if (entry.kind === "permission") approvals += 1;
    if (entry.kind === "report") reports += 1;
    if (entry.kind === "error") errors += 1;
    if (entry.action === "dismissed") dismissed += 1;
  }
  return {
    all: entries.length,
    questions,
    approvals,
    reports,
    errors,
    dismissed,
  };
}

function buildEntrySearchHaystack(entry: InboxHistoryEntry): string {
  const parts: string[] = [
    entry.title,
    entry.projectLabel,
    entry.hostLabel,
    entry.summary,
    entry.responsePreview,
    entry.responseText,
    entry.contextText,
    entry.askedPromptText,
  ];
  if (entry.questions) {
    for (const q of entry.questions) {
      parts.push(q.title);
      for (const opt of q.options) {
        parts.push(opt.letter, opt.label);
        if (opt.description) parts.push(opt.description);
      }
    }
  }
  return parts.join("\n").toLowerCase();
}

export function filterHistoryEntries(
  entries: readonly InboxHistoryEntry[],
  options: {
    readonly typeFilter: HistoryTypeFilter;
    readonly query: string;
  },
): InboxHistoryEntry[] {
  const tokens = options.query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);

  return entries.filter((entry) => {
    if (!matchesHistoryTypeFilter(entry, options.typeFilter)) return false;
    if (tokens.length === 0) return true;
    const haystack = buildEntrySearchHaystack(entry);
    return tokens.every((token) => haystack.includes(token));
  });
}

export function groupHistoryEntries(
  entries: readonly InboxHistoryEntry[],
  groupMode: HistoryGroupMode,
  nowMs: number,
): HistorySection[] {
  if (entries.length === 0) return [];

  if (groupMode === "time") {
    const byBucket = new Map<string, InboxHistoryEntry[]>();
    for (const entry of entries) {
      const bucket = resolveCalendarTimeBucket(entry.handledAtMs, nowMs);
      const list = byBucket.get(bucket);
      if (list) list.push(entry);
      else byBucket.set(bucket, [entry]);
    }
    const sections: HistorySection[] = [];
    for (const spec of CALENDAR_TIME_BUCKETS) {
      const items = byBucket.get(spec.key);
      if (items && items.length > 0) {
        sections.push({ key: spec.key, label: spec.label, items });
      }
    }
    return sections;
  }

  const map = new Map<string, { key: string; label: string; latestMs: number; items: InboxHistoryEntry[] }>();
  for (const entry of entries) {
    const key = groupMode === "project" ? entry.projectKey : entry.serverId;
    const label = groupMode === "project" ? entry.projectLabel : entry.hostLabel;
    const existing = map.get(key);
    if (existing) {
      existing.items.push(entry);
      if (entry.handledAtMs > existing.latestMs) existing.latestMs = entry.handledAtMs;
    } else {
      map.set(key, { key, label, latestMs: entry.handledAtMs, items: [entry] });
    }
  }

  return Array.from(map.values())
    .sort((a, b) => b.latestMs - a.latestMs || a.label.localeCompare(b.label, "zh-CN"))
    .map(({ key, label, items }) => ({ key, label, items }));
}

export function isValidHistoryAction(value: string): value is InboxHistoryAction {
  return inboxHistoryActionSchema.safeParse(value).success;
}
