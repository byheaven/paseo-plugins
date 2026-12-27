import { z } from "zod";
import { stripOptionLetterPrefix } from "./question-prefix";
import type { HistoryQuestionAnswer, InboxHistoryAction, ParsedQuestion, PersistedInboxItemKind } from "./types";

export const DECISION_FEEDBACK_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
export const DECISION_FEEDBACK_MAX_RECORDS = 5_000;
export const QUESTION_FEEDBACK_KEY_PREFIX = "qfb:v1:";

export const decisionFeedbackValueSchema = z.enum(["skip_next_time"]);
export type DecisionFeedbackValue = z.output<typeof decisionFeedbackValueSchema>;

export const questionFeedbackEntrySchema = z.object({
  feedback: decisionFeedbackValueSchema.nullable(),
  version: z.number().int().nonnegative(),
});
export type QuestionFeedbackEntry = z.output<typeof questionFeedbackEntrySchema>;

export const questionFeedbackMapSchema = z.record(
  z.string().min(1).max(64),
  questionFeedbackEntrySchema,
);
export type QuestionFeedbackMap = z.output<typeof questionFeedbackMapSchema>;

export const decisionFeedbackRecordSchema = z.object({
  key: z.string().min(1).max(1024),
  parentKey: z.string().min(1).max(512).optional(),
  agentId: z.string().min(1).max(128),
  cardId: z.string().min(1).max(96).optional(),
  ledgerEntryId: z.string().min(1).max(180).optional(),
  openedAt: z.string().max(64).optional(),
  settledAt: z.string().max(64).optional(),
  questionId: z.string().min(1).max(64).optional(),
  questionIndex: z.number().int().nonnegative().optional(),
  questionTitle: z.string().max(240).optional(),
  chosenAnswer: z.string().max(240).optional(),
  feedback: decisionFeedbackValueSchema.nullable(),
  version: z.number().int().nonnegative(),
  updatedAtMs: z.number().int().nonnegative(),
  lastOpId: z.string().max(128).optional(),
});

export type DecisionFeedbackRecord = z.output<typeof decisionFeedbackRecordSchema>;

export const decisionEventKindSchema = z.enum([
  "structured-question",
  "native-question",
  "text-question",
  "permission",
]);

export type DecisionEventKind = z.output<typeof decisionEventKindSchema>;

export const decisionEventSchema = z.object({
  seq: z.number().int().positive(),
  tsMs: z.number().int().nonnegative(),
  eventType: z.enum(["decision_settled", "decision_feedback"]),
  key: z.string().min(1).max(1024),
  parentKey: z.string().min(1).max(512).optional(),
  agentId: z.string().min(1).max(128),
  cardId: z.string().min(1).max(96).optional(),
  ledgerEntryId: z.string().min(1).max(180).optional(),
  openedAt: z.string().max(64).optional(),
  settledAt: z.string().max(64).optional(),
  questionId: z.string().min(1).max(64).optional(),
  questionIndex: z.number().int().nonnegative().optional(),
  questionTitle: z.string().max(240).optional(),
  chosenAnswer: z.string().max(240).optional(),
  kind: decisionEventKindSchema.optional(),
  action: z.string().max(32).optional(),
  isBot: z.boolean().optional(),
  scheduleId: z.string().max(128).nullable().optional(),
  projectKey: z.string().max(64).optional(),
  summary: z.string().max(240).optional(),
  questionCount: z.number().int().nonnegative().optional(),
  allRecommended: z.boolean().nullable().optional(),
  hasCustomText: z.boolean().optional(),
  nonRecommendedCount: z.number().int().nonnegative().optional(),
  decisionFeedback: decisionFeedbackValueSchema.nullable().optional(),
  feedbackVersion: z.number().int().nonnegative().optional(),
  lastOpId: z.string().max(128).optional(),
});

export type DecisionEvent = z.output<typeof decisionEventSchema>;

export function isDecisionHistoryKind(kind: PersistedInboxItemKind | string): kind is DecisionEventKind {
  return (
    kind === "structured-question" ||
    kind === "native-question" ||
    kind === "text-question" ||
    kind === "permission"
  );
}

export function isFeedbackEligibleAction(
  kind: PersistedInboxItemKind | string,
  action: InboxHistoryAction | string,
): boolean {
  if (!isDecisionHistoryKind(kind)) return false;
  if (kind === "permission") return action === "approved" || action === "denied";
  return action === "answered" || action === "superseded";
}

export function sanitizeFeedbackText(raw: string | null | undefined, maxLen = 240): string | undefined {
  if (typeof raw !== "string") return undefined;
  const collapsed = raw.replace(/\s+/g, " ").trim();
  if (!collapsed) return undefined;
  return collapsed.length <= maxLen ? collapsed : `${collapsed.slice(0, maxLen - 1)}…`;
}

export function formatChosenAnswerSnapshot(
  question: Pick<ParsedQuestion, "options"> | undefined,
  answer: Pick<HistoryQuestionAnswer, "letters" | "customText" | "skipped"> | undefined,
): string | undefined {
  if (!answer) return undefined;
  if (answer.skipped) return "已跳过";
  const letters = (answer.letters ?? [])
    .map((letter) => letter.trim().toUpperCase())
    .filter((letter) => letter.length > 0);
  const custom = sanitizeFeedbackText(answer.customText, 180);
  const optionParts = letters.map((letter) => {
    const matched = question?.options.find((opt) => opt.letter.trim().toUpperCase() === letter);
    if (!matched) return letter;
    const cleanLabel = stripOptionLetterPrefix(matched.label, matched.letter).trim();
    return cleanLabel ? `${letter}. ${cleanLabel}` : letter;
  });
  if (optionParts.length > 0 && custom) {
    return sanitizeFeedbackText(`${optionParts.join(" + ")} · ${custom}`, 240);
  }
  if (optionParts.length > 0) {
    return sanitizeFeedbackText(optionParts.join(" + "), 240);
  }
  return custom;
}

/**
 * Computes a deterministic identity shared by pending submission, settled chat cards, and history rows.
 * Structured cards bind to `openedAt` so reopening a dismissed card creates a distinct key.
 */
export function buildDecisionFeedbackKey(params: {
  readonly agentId: string;
  readonly cardId?: string | null;
  readonly ledgerEntryId?: string | null;
  readonly openedAt?: string | null;
}): string | null {
  const agentId = params.agentId.trim();
  if (!agentId) return null;
  const cardId = typeof params.cardId === "string" ? params.cardId.trim() : "";
  const openedAt = typeof params.openedAt === "string" ? params.openedAt.trim() : "";
  if (cardId) {
    return openedAt ? `card:${agentId}:${cardId}:${openedAt}` : `card:${agentId}:${cardId}`;
  }
  const ledgerEntryId = typeof params.ledgerEntryId === "string" ? params.ledgerEntryId.trim() : "";
  if (ledgerEntryId) {
    return `entry:${agentId}:${ledgerEntryId}`;
  }
  return null;
}

/**
 * Computes a collision-free versioned identity for one question inside a decision card or history row.
 * Percent-encoding every tuple element prevents delimiters inside `cardId`, `openedAt`, or `questionId`
 * from colliding with another target or with legacy card-level keys.
 */
export function buildQuestionDecisionFeedbackKey(params: {
  readonly agentId: string;
  readonly cardId?: string | null;
  readonly ledgerEntryId?: string | null;
  readonly openedAt?: string | null;
  readonly questionId: string;
}): string | null {
  const agentId = params.agentId.trim();
  const questionId = params.questionId.trim();
  if (!agentId || !questionId) return null;
  const cardId = typeof params.cardId === "string" ? params.cardId.trim() : "";
  const openedAt = typeof params.openedAt === "string" ? params.openedAt.trim() : "";
  if (cardId) {
    return `${QUESTION_FEEDBACK_KEY_PREFIX}card:${encodeURIComponent(agentId)}:${encodeURIComponent(cardId)}:${encodeURIComponent(openedAt)}:${encodeURIComponent(questionId)}`;
  }
  const ledgerEntryId = typeof params.ledgerEntryId === "string" ? params.ledgerEntryId.trim() : "";
  if (ledgerEntryId) {
    return `${QUESTION_FEEDBACK_KEY_PREFIX}entry:${encodeURIComponent(agentId)}:${encodeURIComponent(ledgerEntryId)}:${encodeURIComponent(questionId)}`;
  }
  return null;
}

export function buildDecisionFeedbackTargetKey(params: {
  readonly agentId: string;
  readonly cardId?: string | null;
  readonly ledgerEntryId?: string | null;
  readonly openedAt?: string | null;
  readonly questionId?: string | null;
}): string | null {
  const questionId = typeof params.questionId === "string" ? params.questionId.trim() : "";
  if (questionId) {
    return buildQuestionDecisionFeedbackKey({ ...params, questionId });
  }
  return buildDecisionFeedbackKey(params);
}

export function buildLegacyCardFeedbackKey(agentId: string, cardId: string): string {
  return `card:${agentId.trim()}:${cardId.trim()}`;
}

export function mergeQuestionFeedbackMaps(
  existing: QuestionFeedbackMap | undefined,
  incoming: QuestionFeedbackMap | undefined,
): QuestionFeedbackMap | undefined {
  if (!existing && !incoming) return undefined;
  const merged: Record<string, QuestionFeedbackEntry> = {};
  if (existing) {
    for (const [qId, entry] of Object.entries(existing)) {
      merged[qId] = entry;
    }
  }
  if (incoming) {
    for (const [qId, entry] of Object.entries(incoming)) {
      const prev = merged[qId];
      if (!prev || entry.version > prev.version) {
        merged[qId] = entry;
      } else if (entry.version === prev.version && prev.feedback === null && entry.feedback !== null) {
        merged[qId] = prev;
      }
    }
  }
  return Object.keys(merged).length > 0 ? merged : undefined;
}

export interface DecisionOutcomeStats {
  readonly questionCount: number;
  readonly allRecommended: boolean | null;
  readonly hasCustomText: boolean;
  readonly nonRecommendedCount: number;
}

/**
 * Computes strict outcome telemetry for settled decisions.
 * `allRecommended` is `true` only when every question has recommended option(s), every question
 * is answered without skips or custom text, and the selected letters equal the recommended set.
 */
export interface DecisionQuestionShape {
  readonly id: string;
  readonly options: ReadonlyArray<{
    readonly letter?: string;
    readonly recommended?: boolean;
  }>;
}

export function computeDecisionOutcomeStats(
  questions: readonly DecisionQuestionShape[] | undefined,
  answers: Readonly<Record<string, HistoryQuestionAnswer>> | undefined,
  action: string,
): DecisionOutcomeStats {
  const qList: readonly DecisionQuestionShape[] = Array.isArray(questions) ? questions : [];
  const questionCount = qList.length;
  if (questionCount === 0 || action !== "answered" || !answers || typeof answers !== "object") {
    return {
      questionCount,
      allRecommended: null,
      hasCustomText: false,
      nonRecommendedCount: 0,
    };
  }

  let hasCustomText = false;
  let nonRecommendedCount = 0;
  let allQuestionsHaveRecommended = true;
  let allExactRecommended = true;

  for (const question of qList) {
    const recLetters = new Set(
      question.options
        .filter((opt) => opt.recommended && typeof opt.letter === "string" && opt.letter.trim().length > 0)
        .map((opt) => (opt.letter ?? "").trim().toUpperCase()),
    );
    if (recLetters.size === 0) {
      allQuestionsHaveRecommended = false;
    }

    const ans = answers[question.id];
    if (!ans || ans.skipped) {
      allExactRecommended = false;
      continue;
    }

    const customText = (ans.customText ?? "").trim();
    if (customText.length > 0) {
      hasCustomText = true;
      allExactRecommended = false;
    }

    const chosen = new Set(
      (ans.letters ?? [])
        .map((letter) => letter.trim().toUpperCase())
        .filter((letter) => letter.length > 0),
    );
    if (chosen.size === 0) {
      allExactRecommended = false;
      if (recLetters.size > 0 && customText.length > 0) {
        nonRecommendedCount += 1;
      }
      continue;
    }

    if (recLetters.size > 0) {
      const exactMatch =
        chosen.size === recLetters.size &&
        Array.from(chosen).every((letter) => recLetters.has(letter));
      if (!exactMatch) {
        allExactRecommended = false;
        nonRecommendedCount += 1;
      }
    }
  }

  return {
    questionCount,
    allRecommended: allQuestionsHaveRecommended ? allExactRecommended : null,
    hasCustomText,
    nonRecommendedCount,
  };
}

export function createDecisionFeedbackOpId(): string {
  const rand = Math.random().toString(36).slice(2, 10);
  return `df-${Date.now().toString(36)}-${rand}`;
}
