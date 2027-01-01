import { z } from "zod";
import { decisionFeedbackValueSchema, questionFeedbackMapSchema } from "./decision-feedback";
import { historyQuestionAnswerSchema } from "./history";
import { fingerprintString } from "./question-parser";
import { stripOptionLetterPrefix, stripQuestionNumberPrefix } from "./question-prefix";
import type { FailureKind } from "./rate-limit";
import {
  askCardSpinOffDispatchSchema,
  askCardSpinOffTopicSchema,
  type AskCardSpinOffDispatch,
  type AskCardSpinOffTopic,
} from "./spin-off";
import type { ParsedOption, ParsedQuestion } from "./types";

export {
  askCardSpinOffDispatchSchema,
  askCardSpinOffTopicSchema,
  type AskCardSpinOffDispatch,
  type AskCardSpinOffTopic,
};

export const ASK_CARD_TIMELINE_KIND = "ask-card";

export const ASK_CARD_TIMELINE_VERSION = 1;

/** Stands in for the tool call of a question whose turn ended without a reply. */
export const ASK_CARD_CALL_TIMELINE_KIND = "ask-card-call";

/** Stands in for the message that carried a card's answer to the agent. */
export const ASK_CARD_ANSWER_TIMELINE_KIND = "ask-card-answer";

export const askCardAnswerDataSchema = z.object({ cardId: z.string(), text: z.string() });

export type AskCardAnswerData = z.output<typeof askCardAnswerDataSchema>;

export const askCardCallDataSchema = z.object({ callId: z.string(), cardId: z.string() });

export type AskCardCallData = z.output<typeof askCardCallDataSchema>;

/** The message that carries a card's answer has this and the card's id as its own id. */
export const CARD_ANSWER_MESSAGE_ID_PREFIX = "ask-inbox:answer:";

export const PENDING_CARD_METADATA_KEY = "ask-inbox.pendingCard";

export const PENDING_CARDS_METADATA_KEY = "ask-inbox.pendingCards";

export const PENDING_CARDS_SYNC_METADATA_KEY = "ask-inbox.pendingCardsSync";

export const QUESTION_DISMISSED_AT_METADATA_KEY = "ask-inbox.questionDismissedAt";

export const DISMISSED_CARD_METADATA_KEY = "ask-inbox.dismissedCard";

export const DISMISSED_CARDS_METADATA_KEY = "ask-inbox.dismissedCards";

/** Earlier versions kept settled cards here until their chat row was written. Now only imported. */
export const UNPUBLISHED_CARDS_METADATA_KEY = "ask-inbox.unpublishedCards";

export const STRUCTURED_CARD_TURNS_METADATA_KEY = "ask-inbox.structuredCardTurns";

export const MAX_PENDING_CARDS = 50;

export const MAX_DISMISSED_CARDS = 20;

export const MAX_STRUCTURED_CARD_TURNS = 30;

export const LAST_ERROR_METADATA_KEY = "ask-inbox.lastError";

export const ERROR_ACK_AT_METADATA_KEY = "ask-inbox.errorAckAt";

export const askCardOptionSchema = z.object({
  letter: z.string().min(1).max(4),
  label: z.string().min(1).max(200),
  description: z.string().max(480).optional(),
  recommended: z.boolean(),
});

export const askCardQuestionSchema = z.object({
  id: z.string().min(1).max(64),
  number: z.number().int().positive(),
  title: z.string().min(1).max(480),
  options: z.array(askCardOptionSchema).max(8),
  multiSelect: z.boolean(),
  allowCustom: z.boolean(),
});

export const askCardStatusSchema = z.enum(["pending", "answered", "dismissed", "superseded"]);

/**
 * Where a settled card shows: under one assistant message, or in place of the question's tool call
 * when its turn ended without a reply.
 */
export const askCardAnchorSchema = z.union([
  z.object({ callId: z.string().min(1).max(256) }),
  z.object({
    messageId: z.string().max(256).optional(),
    /** Another reply has the same id and text, so the time decides. */
    repeated: z.boolean().optional(),
    contentHash: z.string().max(64),
    at: z.string().max(64),
  }),
]);

export type AskCardAnchor = z.output<typeof askCardAnchorSchema>;

export const askCardDataSchema = z.object({
  cardId: z.string().min(1).max(96),
  createdAt: z.string().min(1).max(64),
  context: z.string().max(2400).optional(),
  summary: z.string().max(240).optional(),
  questions: z.array(askCardQuestionSchema).min(1).max(8),
  status: askCardStatusSchema,
  answeredText: z.string().max(2000).optional(),
  answeredAt: z.string().max(64).optional(),
  answers: z.record(z.string(), historyQuestionAnswerSchema).optional(),
  replacesCardId: z.string().min(1).max(96).optional(),
  reason: z.enum(["replacement", "relocated"]).optional(),
  /** Null once the question is known to be gone from the conversation. */
  anchor: askCardAnchorSchema.nullable().optional(),
  originTurnId: z.string().nullable().optional(),
  awaitingTurnEnd: z.boolean().optional(),
  reopenedAt: z.string().max(64).optional(),
  decisionFeedback: decisionFeedbackValueSchema.nullable().optional(),
  decisionFeedbackVersion: z.number().int().nonnegative().optional(),
  questionFeedback: questionFeedbackMapSchema.optional(),
  /** Present on provisional settled cards while host outbox delivery is in flight or unverified. */
  deliveryStatus: z.enum(["delivering", "uncertain"]).optional(),
  /** Last confirmed background delivery error attached when a failed submission rolls back to pending. */
  deliveryError: z.string().max(1000).optional(),
  deliveryFailedAt: z.string().max(64).optional(),
  deliveryAttemptId: z.string().max(128).optional(),
  deliveryRevision: z.number().int().nonnegative().optional(),
  /** Optional high-value adjacent/upstream topic the user may opt to hand off to the owning Manager Bot on submit. */
  spinOffTopic: askCardSpinOffTopicSchema.optional(),
  /** Outcome recorded only when the user checked the spin-off toggle on submit. */
  spinOffDispatch: askCardSpinOffDispatchSchema.optional(),
});

export type AskCardData = z.output<typeof askCardDataSchema>;

export function isProvisionalSettledCard(
  card: Pick<AskCardData, "deliveryStatus"> | null | undefined,
): boolean {
  return card?.deliveryStatus === "delivering" || card?.deliveryStatus === "uncertain";
}

export const askCardOriginSchema = z.object({
  /** Later messages stand between the card and the reply that asked it. */
  buried: z.boolean(),
  /** Null when the asking turn wrote no reply, or the conversation no longer has it. */
  original: z.object({ text: z.string(), at: z.string() }).nullable(),
});

export type AskCardOrigin = z.output<typeof askCardOriginSchema>;

export const askUserAsyncOptionInputSchema = z
  .object({
    label: z
      .string()
      .min(1)
      .max(160)
      .describe(
        "Required option text (1-160 chars) without a leading letter prefix like 'A.' (assigned automatically).",
      ),
    description: z
      .string()
      .max(400)
      .optional()
      .describe("Optional concise option rationale (<=400 chars; put long analysis in your final reply)."),
    recommended: z.boolean().optional(),
  })
  .describe(
    'Option object: { label: "Option text", description?: "<=400 chars", recommended?: true } (object, not a plain string).',
  );

export const askUserAsyncQuestionInputSchema = z
  .object({
    id: z.string().min(1).max(48).optional(),
    title: z
      .string()
      .min(1)
      .max(400)
      .describe(
        "Required question text (1-400 chars; use field name 'title', not 'question') without a leading question number like '1.' (assigned automatically).",
      ),
    multiSelect: z.boolean().optional(),
    allowCustom: z.boolean().optional(),
    options: z
      .array(askUserAsyncOptionInputSchema)
      .max(8)
      .optional()
      .describe(
        'Optional array of 0-8 option objects (omit or [] for free-text): [{ label: "Option text", description?: "<=400 chars", recommended?: true }].',
      ),
  })
  .describe(
    'Question object: { title: "Question text", options?: [{ label: "Option A", recommended: true }] }.',
  );

export const askUserAsyncInputSchema = z.object({
  replacesCardId: z.string().trim().min(1).max(96).optional().describe(
    "When revising an unanswered card from an earlier turn, supply its returned cardId. Omit for independent questions.",
  ),
  summary: z.string().max(200).optional(),
  context: z
    .string()
    .max(2400)
    .optional()
    .describe(
      "Concise background shown inside the Unified Inbox card; put full in-chat conclusions and analysis in your final reply after calling this tool so Paseo keeps them expanded.",
    ),
  questions: z
    .array(askUserAsyncQuestionInputSchema)
    .min(1)
    .max(8)
    .describe(
      'Required array of 1-8 question objects, e.g. [{ title: "Choose approach", options: [{ label: "Option A", description: "<=400 chars", recommended: true }] }].',
    ),
  spinOffTopic: askCardSpinOffTopicSchema
    .optional()
    .describe(
      "Optional higher-leverage follow-up AI question or adjacent/upstream topic (including any Serendipity follow-up question) worth exploring separately without derailing this card. Populate here when calling ask_user_async rather than writing a copyable 'ask AI' prompt in prose; `question` renders directly in the unchecked-by-default card footer while `context` (1-1600 chars, objective facts) stays collapsible. Never call ask_user_async solely for a spinOffTopic.",
    ),
});

export type AskUserAsyncInput = z.output<typeof askUserAsyncInputSchema>;

export interface PersistedErrorRecord {
  turnId: string | null;
  message: string;
  occurredAt: string;
  retrySummary?: unknown;
  failureKind?: FailureKind;
  notifiedDirectly?: boolean;
}

function hasRecommendedCue(text: string): boolean {
  return /(?:(?<!不)推荐|(?<!\bnot[ \t]+)(?<![\w-])recommended\b)/i.test(text);
}

function stripRecommendedLabelCue(label: string): string {
  const cleaned = label
    .replace(/^\s*(?:[（(]\s*(?:推荐|recommended)\s*[）)])\s*/i, "")
    .replace(/\s*(?:[（(]\s*(?:推荐|recommended)\s*[）)])\s*$/i, "")
    .trim();
  return cleaned || label;
}

/** Answers are stored by question id, so a repeated id would make one choice answer both questions. */
export function withUniqueQuestionIds<Question extends { readonly id: string }>(
  questions: readonly Question[],
): Question[] {
  const used = new Set<string>();
  return questions.map((question, index) => {
    let { id } = question;
    while (used.has(id)) id = `${id.slice(0, 48)}-${index + 1}`;
    used.add(id);
    return id === question.id ? question : { ...question, id };
  });
}

export function normalizeAskUserQuestions(
  rawQuestions: AskUserAsyncInput["questions"],
): ParsedQuestion[] {
  const questions = rawQuestions.map((raw, qIndex) => {
    const questionNumber = qIndex + 1;
    const rawOptions = raw.options ?? [];
    const options: ParsedOption[] = rawOptions.slice(0, 8).map((opt, oIndex) => {
      const letter = String.fromCharCode(65 + oIndex);
      const rawLabel = opt.label.trim();
      const description = opt.description?.trim() || undefined;
      const recommended =
        opt.recommended === true ||
        hasRecommendedCue(rawLabel) ||
        (description ? hasRecommendedCue(description) : false);
      let label = recommended ? stripRecommendedLabelCue(rawLabel) : rawLabel;
      label = stripOptionLetterPrefix(label, letter);
      if (recommended) {
        label = stripRecommendedLabelCue(label);
      }
      return {
        letter,
        label,
        ...(description ? { description } : {}),
        recommended,
      };
    });

    return {
      id: raw.id?.trim() || `q-${questionNumber}`,
      number: questionNumber,
      title: stripQuestionNumberPrefix(raw.title, questionNumber),
      options,
      multiSelect: raw.multiSelect === true,
      allowCustom: raw.allowCustom !== false,
    };
  });
  return withUniqueQuestionIds(questions);
}

export function parseMetadataTimestampMs(raw: unknown): number {
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw !== "string" || !raw.trim()) return 0;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : 0;
}

export function isQuestionReplyDismissed(replyAtMs: number, dismissedAtRaw: unknown): boolean {
  const dismissedAtMs = parseMetadataTimestampMs(dismissedAtRaw);
  return dismissedAtMs > 0 && replyAtMs > 0 && replyAtMs <= dismissedAtMs;
}

function extractLegacyOriginTurnId(raw: unknown): string | null | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const origin = (raw as Record<string, unknown>).origin;
  if (!origin || typeof origin !== "object" || Array.isArray(origin)) return undefined;
  const turnId = (origin as Record<string, unknown>).turnId;
  return typeof turnId === "string" && turnId.trim() ? turnId.trim() : null;
}

export function normalizeAskCardOriginTurnId<
  T extends { readonly originTurnId?: string | null; readonly origin?: { readonly turnId?: string | null } },
>(card: T, raw?: unknown): T {
  const existing = typeof card.originTurnId === "string" && card.originTurnId.trim()
    ? card.originTurnId.trim()
    : null;
  if (existing) return card;
  const fromTypedOrigin =
    typeof card.origin?.turnId === "string" && card.origin.turnId.trim()
      ? card.origin.turnId.trim()
      : null;
  const fromRaw = fromTypedOrigin ?? extractLegacyOriginTurnId(raw);
  if (fromRaw) {
    return { ...card, originTurnId: fromRaw };
  }
  return card;
}

function parseAnyCardMetadata(raw: unknown): AskCardData | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const parsed = askCardDataSchema.safeParse(raw);
  if (!parsed.success) return null;
  const card = normalizeAskCardOriginTurnId(parsed.data, raw);
  return { ...card, questions: withUniqueQuestionIds(card.questions) };
}

export function parsePendingCardMetadata(raw: unknown): AskCardData | null {
  const card = parseAnyCardMetadata(raw);
  return card && card.status === "pending" ? card : null;
}

export function parseSettledCards(raw: unknown): AskCardData[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((entry) => {
    const card = parseAnyCardMetadata(entry);
    return card && card.status !== "pending" ? [card] : [];
  });
}

export interface SettledCardChange {
  readonly upserts: readonly AskCardData[];
  readonly removes: readonly string[];
}

type Settlement = Pick<AskCardData, "answeredAt">;

export function isNewerSettlement(card: Settlement, than: Settlement): boolean {
  return parseMetadataTimestampMs(card.answeredAt) > parseMetadataTimestampMs(than.answeredAt);
}

/** Content hashes of `NO_REPLY` and common Markdown-wrapped forms, excluded from settled-card anchors. */
export const NO_REPLY_ANCHOR_CONTENT_HASH = fingerprintString("NO_REPLY");
export const NO_REPLY_ANCHOR_CONTENT_HASHES: ReadonlySet<string> = new Set(
  [
    "NO_REPLY",
    "`NO_REPLY`",
    "**NO_REPLY**",
    "*NO_REPLY*",
    "_NO_REPLY_",
    "__NO_REPLY__",
    "NO_REPLY.",
    "NO_REPLY。",
    "NO_REPLY!",
    "NO_REPLY！",
    "`NO_REPLY`.",
    "**NO_REPLY**.",
  ].map((text) => fingerprintString(text)),
);

/** A reply is a better place than the question's tool call, and any place is better than none. */
export function anchorRank(anchor: AskCardAnchor | null | undefined): number {
  if (anchor === undefined) return 0;
  if (anchor === null) return 1;
  if ("contentHash" in anchor && NO_REPLY_ANCHOR_CONTENT_HASHES.has(anchor.contentHash)) return 0;
  return "callId" in anchor ? 2 : 3;
}

/** Names one opening of a card: an ignored card that is reopened is a new one. */
export function cardOpenedAt(card: Pick<AskCardData, "createdAt" | "reopenedAt">): string {
  return card.reopenedAt ?? card.createdAt;
}

/** An open card and its settled copy overlap for a moment. The later event is the truth. */
export function isSettledBy(
  open: Pick<AskCardData, "createdAt" | "reopenedAt">,
  settled: Settlement | undefined,
): boolean {
  return (
    !!settled &&
    parseMetadataTimestampMs(settled.answeredAt) >=
      parseMetadataTimestampMs(cardOpenedAt(open))
  );
}

export function sortPendingCardsChronologically<T extends { readonly createdAt: string }>(
  cards: readonly T[],
): T[] {
  return cards
    .map((card, index) => ({ card, index, ts: parseMetadataTimestampMs(card.createdAt) }))
    .sort((a, b) => {
      if (a.ts !== b.ts) return a.ts - b.ts;
      return a.index - b.index;
    })
    .map((entry) => entry.card);
}

function readRawCardIdentity(raw: unknown): {
  readonly cardId: string;
  readonly status: string | null;
} | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const cardId = typeof obj.cardId === "string" && obj.cardId.trim() ? obj.cardId.trim() : "";
  if (!cardId) return null;
  const status = typeof obj.status === "string" ? obj.status : null;
  return { cardId, status };
}

function readLegacySettledMirrorAction(
  metadata: Readonly<Record<string, unknown>>,
  expectedMirrorId: string,
): "answered" | "dismissed" | null {
  const rawDismissed = readRawCardIdentity(metadata[DISMISSED_CARD_METADATA_KEY]);
  if (rawDismissed?.cardId === expectedMirrorId) return "dismissed";
  const rawHistory = metadata["ask-inbox.history"];
  if (rawHistory && typeof rawHistory === "object" && !Array.isArray(rawHistory)) {
    const obj = rawHistory as Record<string, unknown>;
    if (obj.cardId === expectedMirrorId) {
      if (obj.action === "dismissed") return "dismissed";
      if (obj.action === "answered") return "answered";
    }
  }
  return null;
}

function readPendingCardsSyncMirrorId(
  metadata: Readonly<Record<string, unknown>>,
): { readonly present: boolean; readonly mirrorCardId: string | null } {
  const raw = metadata[PENDING_CARDS_SYNC_METADATA_KEY];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { present: false, mirrorCardId: null };
  }
  const mirrorCardId = (raw as Record<string, unknown>).mirrorCardId;
  if (typeof mirrorCardId === "string" && mirrorCardId.trim()) {
    return { present: true, mirrorCardId: mirrorCardId.trim() };
  }
  if (mirrorCardId === null) {
    return { present: true, mirrorCardId: null };
  }
  return { present: false, mirrorCardId: null };
}

/**
 * Reconciles `ask-inbox.pendingCards` with legacy single-slot `ask-inbox.pendingCard` writes so
 * downgrading to an older host (which updates only `pendingCard`/`dismissedCard`/`history`) and
 * upgrading back neither resurrects explicitly settled cards nor drops cards created while downgraded.
 */
export function reconcilePendingCardsWithLegacyMirror<
  T extends {
    readonly cardId: string;
    readonly createdAt: string;
    readonly status: AskCardData["status"];
  },
>(
  metadata: Readonly<Record<string, unknown>> | null | undefined,
  parseCard: (raw: unknown) => T | null,
): T[] {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return [];
  const rawList = metadata[PENDING_CARDS_METADATA_KEY];
  const rawLegacy = metadata[PENDING_CARD_METADATA_KEY];
  if (!Array.isArray(rawList)) {
    const legacy = parseCard(rawLegacy);
    return legacy && legacy.status === "pending" ? [legacy] : [];
  }

  const byId = new Map<string, T>();
  for (const raw of rawList) {
    const card = parseCard(raw);
    if (!card || card.status !== "pending") continue;
    byId.set(card.cardId, card);
  }
  let ordered = sortPendingCardsChronologically([...byId.values()]);
  const sync = readPendingCardsSyncMirrorId(metadata);
  const expectedMirrorId = sync.present
    ? sync.mirrorCardId
    : (ordered.length > 0 ? ordered[ordered.length - 1]!.cardId : null);
  const legacyId = readRawCardIdentity(rawLegacy);
  const legacyCard = parseCard(rawLegacy);

  if (!legacyId) {
    // Only treat an absent legacy mirror as an old-host settlement when `pendingCardsSync`
    // proves the mirror was previously written by a multi-card host.
    if (sync.present && expectedMirrorId !== null) {
      ordered = ordered.filter((card) => card.cardId !== expectedMirrorId);
    }
    return ordered;
  }

  if (expectedMirrorId !== null && legacyId.cardId === expectedMirrorId) {
    if (legacyId.status !== "pending") {
      return ordered.filter((card) => card.cardId !== expectedMirrorId);
    }
    return ordered;
  }

  // Without `pendingCardsSync`, an older stale `pendingCard` alongside a newer `pendingCards`
  // array is treated as unmigrated legacy residue rather than a downgrade write.
  if (!sync.present) {
    return ordered;
  }

  // Legacy mirror diverges from `expectedMirrorId` (older host wrote a different card while downgraded).
  if (expectedMirrorId !== null) {
    const mirrorSettled = readLegacySettledMirrorAction(metadata, expectedMirrorId);
    if (mirrorSettled !== null) {
      ordered = ordered.filter((card) => card.cardId !== expectedMirrorId);
    }
  }
  if (
    legacyCard &&
    legacyCard.status === "pending" &&
    !ordered.some((card) => card.cardId === legacyCard.cardId)
  ) {
    ordered = sortPendingCardsChronologically([...ordered, legacyCard]);
  }
  return ordered;
}

export function reconcileDismissedCardsWithLegacyMirror<
  T extends {
    readonly cardId: string;
    readonly createdAt: string;
    readonly status: AskCardData["status"];
  },
>(
  metadata: Readonly<Record<string, unknown>> | null | undefined,
  parseCard: (raw: unknown) => T | null,
  activePendingCardIds?: ReadonlySet<string>,
): T[] {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return [];
  const pendingIds =
    activePendingCardIds ??
    new Set(reconcilePendingCardsWithLegacyMirror(metadata, parseCard).map((card) => card.cardId));

  const seen = new Set<string>();
  const result: T[] = [];
  const prepend = (card: T | null) => {
    if (!card || seen.has(card.cardId) || pendingIds.has(card.cardId)) return;
    seen.add(card.cardId);
    result.unshift(card);
  };
  const append = (card: T | null) => {
    if (!card || seen.has(card.cardId) || pendingIds.has(card.cardId)) return;
    seen.add(card.cardId);
    result.push(card);
  };

  const rawList = metadata[DISMISSED_CARDS_METADATA_KEY];
  if (Array.isArray(rawList)) {
    for (const raw of rawList) {
      append(parseCard(raw));
    }
  }

  const legacyDismissed = parseCard(metadata[DISMISSED_CARD_METADATA_KEY]);
  if (legacyDismissed && !seen.has(legacyDismissed.cardId) && !pendingIds.has(legacyDismissed.cardId)) {
    prepend(legacyDismissed);
  }

  // If an older host dismissed the mirrored pending card and then posted a new card (clearing
  // `dismissedCard`), recover the dismissed card from the untouched `pendingCards` array + history.
  const rawPendingList = metadata[PENDING_CARDS_METADATA_KEY];
  if (Array.isArray(rawPendingList)) {
    const parsedRawPending: T[] = [];
    for (const raw of rawPendingList) {
      const card = parseCard(raw);
      if (card) parsedRawPending.push(card);
    }
    const sortedRaw = sortPendingCardsChronologically(parsedRawPending);
    const expectedMirror = sortedRaw[sortedRaw.length - 1];
    if (expectedMirror && !pendingIds.has(expectedMirror.cardId) && !seen.has(expectedMirror.cardId)) {
      const legacyPendingId = readRawCardIdentity(metadata[PENDING_CARD_METADATA_KEY]);
      const mirrorDismissed =
        (legacyPendingId?.cardId === expectedMirror.cardId &&
          legacyPendingId.status === "dismissed") ||
        readLegacySettledMirrorAction(metadata, expectedMirror.cardId) === "dismissed";
      if (mirrorDismissed) {
        prepend({ ...expectedMirror, status: "pending" });
      }
    }
  }

  return result;
}

/**
 * Parses all pending structured cards from agent metadata, reconciling any legacy
 * single-card writes performed while downgraded.
 */
export function parsePendingCardsMetadata(
  metadata: Readonly<Record<string, unknown>> | null | undefined,
): AskCardData[] {
  return reconcilePendingCardsWithLegacyMirror(metadata, parseAnyCardMetadata);
}

export function parseDismissedCardsMetadata(
  metadata: Readonly<Record<string, unknown>> | null | undefined,
): AskCardData[] {
  return reconcileDismissedCardsWithLegacyMirror(metadata, parseAnyCardMetadata);
}

export interface StructuredCardTurnRecord {
  readonly cardId?: string;
  readonly turnId: string | null;
  readonly createdAt: string;
}

export function parseStructuredCardTurnsMetadata(
  metadata: Readonly<Record<string, unknown>> | null | undefined,
): StructuredCardTurnRecord[] {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return [];
  const rawList = metadata[STRUCTURED_CARD_TURNS_METADATA_KEY];
  if (!Array.isArray(rawList)) return [];
  const records: StructuredCardTurnRecord[] = [];
  for (const raw of rawList) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const obj = raw as Record<string, unknown>;
    const createdAt = typeof obj.createdAt === "string" && obj.createdAt.trim() ? obj.createdAt.trim() : "";
    const turnId = typeof obj.turnId === "string" && obj.turnId.trim() ? obj.turnId.trim() : null;
    const cardId = typeof obj.cardId === "string" && obj.cardId.trim() ? obj.cardId.trim() : undefined;
    if (!createdAt && !turnId) continue;
    records.push({ ...(cardId ? { cardId } : {}), turnId, createdAt });
  }
  return records;
}

export function isReplyOwnedByStructuredCard(
  metadata: Readonly<Record<string, unknown>> | null | undefined,
  replyTurnId: string | null | undefined,
  replyAtMs: number,
): boolean {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return false;
  if (
    parsePendingCardsMetadata(metadata).some((card) =>
      cardMatchesReplyTurn(card, replyTurnId, replyAtMs),
    )
  ) {
    return true;
  }
  if (
    parseDismissedCardsMetadata(metadata).some((card) =>
      cardMatchesReplyTurn(card, replyTurnId, replyAtMs),
    )
  ) {
    return true;
  }
  const legacyCard = parseAnyCardMetadata(metadata[PENDING_CARD_METADATA_KEY]);
  if (legacyCard && cardMatchesReplyTurn(legacyCard, replyTurnId, replyAtMs)) {
    return true;
  }
  if (
    parseStructuredCardTurnsMetadata(metadata).some((entry) =>
      cardMatchesReplyTurn(
        { createdAt: entry.createdAt, originTurnId: entry.turnId },
        replyTurnId,
        replyAtMs,
      ),
    )
  ) {
    return true;
  }
  return false;
}

/**
 * Hides a card only while its own originating turn is still streaming its reply.
 * Already-finished cards stay visible and clickable even while the agent runs a side turn.
 */
export function isPendingCardVisible(
  card: Pick<AskCardData, "awaitingTurnEnd">,
  agentStatus: string | null | undefined,
): boolean {
  if (!card.awaitingTurnEnd) return true;
  return agentStatus !== "running" && agentStatus !== "initializing";
}

export function cardMatchesReplyTurn(
  card: Pick<AskCardData, "createdAt" | "originTurnId">,
  replyTurnId: string | null | undefined,
  replyAtMs: number,
): boolean {
  if (card.originTurnId && replyTurnId) {
    return card.originTurnId === replyTurnId;
  }
  const createdMs = parseMetadataTimestampMs(card.createdAt);
  return createdMs > 0 && replyAtMs > 0 && Math.abs(createdMs - replyAtMs) <= 60_000;
}

export function formatCardAnchorLabel(
  card: Pick<AskCardData, "summary" | "questions">,
  maxLen = 48,
): string {
  const firstQuestion = card.questions[0];
  const rawCandidate = (card.summary?.trim() || firstQuestion?.title?.trim() || "待确认问题").replace(
    /\s+/g,
    " ",
  );
  const raw = stripQuestionNumberPrefix(rawCandidate, firstQuestion?.number ?? 1).trim();
  const base = raw || "待确认问题";
  if (base.length <= maxLen) return base;
  return `${base.slice(0, Math.max(1, maxLen - 1))}…`;
}

export function formatCardAnswerWithAnchor(
  card: Pick<AskCardData, "summary" | "questions">,
  answerText: string,
  needsAnchor: boolean,
): string {
  if (!needsAnchor) return answerText;
  const label = formatCardAnchorLabel(card, 72);
  return `> 回复提问卡：${label}\n\n${answerText}`;
}

export function selectFooterActiveCard(
  cards: readonly AskCardData[],
  selectedCardId: string | null,
  preferredCardId?: string | null,
): AskCardData | null {
  if (cards.length === 0) return null;
  if (preferredCardId) {
    const preferred = cards.find((card) => card.cardId === preferredCardId);
    if (preferred) return preferred;
  }
  if (selectedCardId) {
    const selected = cards.find((card) => card.cardId === selectedCardId);
    if (selected) return selected;
  }
  return cards[cards.length - 1] ?? null;
}

export function parseLastErrorMetadata(raw: unknown): PersistedErrorRecord | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const message = typeof obj.message === "string" ? obj.message.trim() : "";
  const occurredAt = typeof obj.occurredAt === "string" ? obj.occurredAt.trim() : "";
  if (!message || !occurredAt) return null;
  const turnId = typeof obj.turnId === "string" && obj.turnId.trim() ? obj.turnId.trim() : null;
  const failureKind: FailureKind | undefined =
    obj.failureKind === "rate_limit" || obj.failureKind === "error" ? obj.failureKind : undefined;
  return {
    turnId,
    message,
    occurredAt,
    ...(obj.retrySummary && typeof obj.retrySummary === "object" && !Array.isArray(obj.retrySummary)
      ? { retrySummary: obj.retrySummary }
      : {}),
    ...(failureKind ? { failureKind } : {}),
    ...(obj.notifiedDirectly === true ? { notifiedDirectly: true } : {}),
  };
}

export interface PermissionMcpIdentity {
  readonly server?: string | null;
  readonly tool?: string | null;
}

export interface PermissionTitleLike {
  readonly name?: string | null;
  readonly title?: string | null;
  readonly mcp?: PermissionMcpIdentity | null;
}

const GENERIC_MCP_WRAPPER_NAME = /^(?:call_mcp_tool|mcp|tool_call|codexmcpelicitation)$/i;

export function formatMcpIdentity(mcp: PermissionMcpIdentity | null | undefined): string {
  if (!mcp || typeof mcp !== "object") return "";
  const server = typeof mcp.server === "string" ? mcp.server.trim() : "";
  const tool = typeof mcp.tool === "string" ? mcp.tool.trim() : "";
  if (server && tool) return `${server}.${tool}`;
  return tool || server;
}

export function formatPermissionDisplayTitle(request: PermissionTitleLike): string {
  const mcpLabel = formatMcpIdentity(request.mcp);
  const title = typeof request.title === "string" ? request.title.trim() : "";
  const name = typeof request.name === "string" ? request.name.trim() : "";
  if (mcpLabel) {
    if (!title || GENERIC_MCP_WRAPPER_NAME.test(title) || title === name) {
      return mcpLabel;
    }
    if (title.includes(mcpLabel)) return title;
    return `${mcpLabel} · ${title}`;
  }
  return title || name || "操作审批";
}

export function formatPermissionInputPreview(
  name: string,
  input: Record<string, unknown> | null | undefined,
): string {
  if (!input || typeof input !== "object") return "";
  const command =
    typeof input.command === "string"
      ? input.command.trim()
      : typeof input.CommandLine === "string"
        ? input.CommandLine.trim()
        : "";
  if (command) return command;

  const pathValue =
    typeof input.file_path === "string"
      ? input.file_path.trim()
      : typeof input.path === "string"
        ? input.path.trim()
        : typeof input.Path === "string"
          ? input.Path.trim()
          : "";
  if (pathValue) return pathValue;

  const urlValue = typeof input.url === "string" ? input.url.trim() : "";
  if (urlValue) return urlValue;

  const entries = Object.entries(input)
    .filter(([, val]) => val !== undefined && val !== null && val !== "")
    .slice(0, 6)
    .map(([key, val]) => {
      const rendered =
        typeof val === "string"
          ? val.length > 140
            ? `${val.slice(0, 139)}…`
            : val
          : JSON.stringify(val);
      return `${key}: ${rendered}`;
    });
  if (entries.length === 0) return name;
  return entries.join("\n");
}
