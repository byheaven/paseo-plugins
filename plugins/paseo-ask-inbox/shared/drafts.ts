import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";
import { decisionFeedbackValueSchema, type DecisionFeedbackValue } from "./decision-feedback";
import type {
  HistoryGroupMode,
  HistoryTypeFilter,
  InboxAnswerDraft,
  InboxGroupMode,
  InboxTypeFilter,
  InboxViewMode,
} from "./types";

export const DRAFT_MAX_ENTRIES = 80;
export const DRAFT_MAX_TOMBSTONES = 200;
export const DRAFT_MAX_BYTES_PER_ENTRY = 16 * 1024;
export const DRAFT_TTL_MS = 14 * 24 * 60 * 60 * 1000;
export const DRAFT_ABSENT_GRACE_MS = 5 * 60 * 1000;

export const questionAnswerSelectionSchema = z.object({
  letters: z.array(z.string().max(8)).max(16),
  customText: z.string().max(12_000),
  useCustom: z.boolean(),
  skipped: z.boolean().optional(),
});

export const questionFeedbackDraftEntrySchema = z.object({
  feedback: decisionFeedbackValueSchema.nullable(),
  updatedAt: z.number().int().nonnegative(),
});
export type QuestionFeedbackDraftEntry = z.output<typeof questionFeedbackDraftEntrySchema>;
export type QuestionFeedbackDraftMap = Record<string, QuestionFeedbackDraftEntry>;

export const questionDraftPayloadSchema = z.object({
  kind: z.literal("question"),
  answers: z.record(z.string(), questionAnswerSelectionSchema),
  activeIndex: z.number().int().min(0).max(64),
  holdBeforeSend: z.boolean().default(false),
  decisionFeedback: decisionFeedbackValueSchema.optional(),
  questionFeedback: z.record(z.string().min(1).max(64), questionFeedbackDraftEntrySchema).optional(),
  openedAt: z.string().max(64).optional(),
  spinOffSelected: z.boolean().optional(),
});

export const reportDraftPayloadSchema = z.object({
  kind: z.literal("report"),
  annotations: z.record(z.string(), z.string().max(8_000)),
  generalNote: z.string().max(12_000),
  editingBlockId: z.string().max(128).nullable(),
  displayMode: z.enum(["board", "raw"]),
});

export const permissionDraftPayloadSchema = z.object({
  kind: z.literal("permission"),
  denyReason: z.string().max(8_000),
  decisionFeedback: decisionFeedbackValueSchema.optional(),
});

export const errorDraftPayloadSchema = z.object({
  kind: z.literal("error"),
  followUp: z.string().max(8_000),
});

export const inboxDraftPayloadSchema = z.discriminatedUnion("kind", [
  questionDraftPayloadSchema,
  reportDraftPayloadSchema,
  permissionDraftPayloadSchema,
  errorDraftPayloadSchema,
]);

export type QuestionDraftPayload = z.output<typeof questionDraftPayloadSchema>;
export type ReportDraftPayload = z.output<typeof reportDraftPayloadSchema>;
export type PermissionDraftPayload = z.output<typeof permissionDraftPayloadSchema>;
export type ErrorDraftPayload = z.output<typeof errorDraftPayloadSchema>;
export type InboxDraftPayload = z.output<typeof inboxDraftPayloadSchema>;
export type InboxDraftKind = InboxDraftPayload["kind"];

export const inboxDraftRecordSchema = z.object({
  fingerprint: z.string().min(1).max(320),
  serverId: z.string().min(1).max(128),
  agentId: z.string().min(1).max(128),
  workspaceId: z.string().max(128).nullable().optional(),
  payload: inboxDraftPayloadSchema,
  updatedAt: z.number().int().nonnegative(),
});

export type InboxDraftRecord = z.output<typeof inboxDraftRecordSchema>;

export const hostDraftsSnapshotSchema = z.object({
  serverId: z.string().min(1).max(128),
  revision: z.number().int().nonnegative(),
  generatedAtMs: z.number().int().nonnegative(),
  drafts: z.record(z.string(), inboxDraftRecordSchema),
  deletedAt: z.record(z.string(), z.number().int().nonnegative()),
});

export type HostDraftsSnapshot = z.output<typeof hostDraftsSnapshotSchema>;

export const inboxViewStateSchema = z.object({
  selectedFingerprint: z.string().max(320).nullable().default(null),
  viewMode: z.enum(["pending", "projects", "history"]).default("pending"),
  groupMode: z.enum(["project", "host", "time"]).default("project"),
  typeFilter: z
    .enum(["all", "secrets", "approvals", "errors", "questions", "reports"])
    .default("all"),
  historyGroupMode: z.enum(["time", "project", "host"]).default("time"),
  historyTypeFilter: z
    .enum(["all", "questions", "approvals", "reports", "errors", "dismissed"])
    .default("all"),
});

export interface InboxViewState {
  selectedFingerprint: string | null;
  viewMode: InboxViewMode;
  groupMode: InboxGroupMode;
  typeFilter: InboxTypeFilter;
  historyGroupMode: HistoryGroupMode;
  historyTypeFilter: HistoryTypeFilter;
}

export const DEFAULT_INBOX_VIEW_STATE: InboxViewState = {
  selectedFingerprint: null,
  viewMode: "pending",
  groupMode: "project",
  typeFilter: "all",
  historyGroupMode: "time",
  historyTypeFilter: "all",
};

export const deviceDraftsCacheSchema = z.object({
  drafts: z.record(z.string(), inboxDraftRecordSchema).default({}),
  deletedAt: z.record(z.string(), z.number().int().nonnegative()).default({}),
  viewState: inboxViewStateSchema.default(DEFAULT_INBOX_VIEW_STATE),
});

export type DeviceDraftsCache = z.output<typeof deviceDraftsCacheSchema>;

export const draftsDeviceSettings = defineSettings({
  id: "drafts-cache",
  scope: "device",
  version: 1,
  schema: deviceDraftsCacheSchema,
});

export function buildStructuredCardFingerprint(
  serverId: string,
  agentId: string,
  cardId: string,
): string {
  return `card:${serverId}:${agentId}:${cardId}`;
}

export function normalizeQuestionAnswers(answers: InboxAnswerDraft): InboxAnswerDraft {
  const cleaned: InboxAnswerDraft = {};
  for (const [qId, sel] of Object.entries(answers)) {
    if (!sel) continue;
    const hasContent =
      sel.letters.length > 0 || sel.customText.length > 0 || sel.skipped === true;
    if (!hasContent) continue;
    cleaned[qId] = {
      letters: sel.letters.slice(),
      customText: sel.customText,
      useCustom: sel.useCustom,
      ...(sel.skipped ? { skipped: true } : {}),
    };
  }
  return cleaned;
}

export function activeQuestionFeedbackFromDraft(
  questionFeedback: Readonly<QuestionFeedbackDraftMap> | undefined,
): Record<string, DecisionFeedbackValue> {
  if (!questionFeedback) return {};
  const active: Record<string, DecisionFeedbackValue> = {};
  for (const [qId, entry] of Object.entries(questionFeedback)) {
    const cleanId = qId.trim();
    if (cleanId && entry?.feedback === "skip_next_time") {
      active[cleanId] = "skip_next_time";
    }
  }
  return active;
}

export function normalizeQuestionFeedbackDraft(
  questionFeedback: Readonly<QuestionFeedbackDraftMap> | undefined,
): QuestionFeedbackDraftMap | undefined {
  if (!questionFeedback) return undefined;
  const cleaned: QuestionFeedbackDraftMap = {};
  for (const [qId, entry] of Object.entries(questionFeedback)) {
    const cleanId = qId.trim();
    if (!cleanId || !entry) continue;
    cleaned[cleanId] = {
      feedback: entry.feedback === "skip_next_time" ? "skip_next_time" : null,
      updatedAt: Number.isFinite(entry.updatedAt) && entry.updatedAt >= 0 ? Math.floor(entry.updatedAt) : 0,
    };
  }
  return Object.keys(cleaned).length > 0 ? cleaned : undefined;
}

export function mergeQuestionFeedbackDraftMaps(
  existing: Readonly<QuestionFeedbackDraftMap> | undefined,
  incoming: Readonly<QuestionFeedbackDraftMap> | undefined,
): QuestionFeedbackDraftMap | undefined {
  if (!existing && !incoming) return undefined;
  const merged: QuestionFeedbackDraftMap = {};
  if (existing) {
    for (const [qId, entry] of Object.entries(existing)) {
      merged[qId] = entry;
    }
  }
  if (incoming) {
    for (const [qId, entry] of Object.entries(incoming)) {
      const prev = merged[qId];
      if (!prev || entry.updatedAt > prev.updatedAt) {
        merged[qId] = entry;
      } else if (entry.updatedAt === prev.updatedAt && prev.feedback !== null && entry.feedback === null) {
        merged[qId] = entry;
      }
    }
  }
  return Object.keys(merged).length > 0 ? merged : undefined;
}

export function mergeInboxDraftRecords(
  existing: InboxDraftRecord,
  incoming: InboxDraftRecord,
): InboxDraftRecord {
  const winner = incoming.updatedAt >= existing.updatedAt ? incoming : existing;
  const loser = winner === incoming ? existing : incoming;
  if (winner.payload.kind !== "question" || loser.payload.kind !== "question") {
    return winner;
  }
  const sameOpening =
    !winner.payload.openedAt ||
    !loser.payload.openedAt ||
    winner.payload.openedAt === loser.payload.openedAt;
  if (!sameOpening) {
    return winner;
  }
  const mergedQuestionFeedback = mergeQuestionFeedbackDraftMaps(
    loser.payload.questionFeedback,
    winner.payload.questionFeedback,
  );
  if (
    JSON.stringify(mergedQuestionFeedback ?? null) ===
    JSON.stringify(winner.payload.questionFeedback ?? null)
  ) {
    return winner;
  }
  return {
    ...winner,
    payload: {
      ...winner.payload,
      ...(mergedQuestionFeedback ? { questionFeedback: mergedQuestionFeedback } : {}),
    },
  };
}

export function questionDraftPayload(
  answers: InboxAnswerDraft,
  activeIndex: number,
  decisionFeedback?: DecisionFeedbackValue,
  openedAt?: string,
  questionFeedback?: Readonly<QuestionFeedbackDraftMap>,
  spinOffSelected?: boolean,
): QuestionDraftPayload {
  const cleaned = normalizeQuestionAnswers(answers);
  const normalizedOpenedAt = typeof openedAt === "string" && openedAt.trim() ? openedAt.trim() : undefined;
  const normalizedQuestionFeedback = normalizeQuestionFeedbackDraft(questionFeedback);
  const hasActiveQfb = Object.keys(activeQuestionFeedbackFromDraft(normalizedQuestionFeedback)).length > 0;
  return {
    kind: "question",
    answers: cleaned,
    activeIndex,
    // Older installations sharing this draft send on tap unless told to hold.
    holdBeforeSend: Object.keys(cleaned).length > 0,
    ...(decisionFeedback ? { decisionFeedback } : {}),
    ...(normalizedQuestionFeedback && (hasActiveQfb || Object.keys(cleaned).length > 0 || activeIndex > 0)
      ? { questionFeedback: normalizedQuestionFeedback }
      : {}),
    ...(normalizedOpenedAt ? { openedAt: normalizedOpenedAt } : {}),
    ...(spinOffSelected === true ? { spinOffSelected: true } : {}),
  };
}

export function isEmptyDraftPayload(payload: InboxDraftPayload): boolean {
  switch (payload.kind) {
    case "question": {
      const hasAnySelection = Object.values(payload.answers).some(
        (sel) => sel.letters.length > 0 || sel.customText.length > 0 || sel.skipped === true,
      );
      const hasAnyQuestionFeedback =
        Object.keys(activeQuestionFeedbackFromDraft(payload.questionFeedback)).length > 0;
      return (
        !hasAnySelection &&
        payload.activeIndex === 0 &&
        !payload.holdBeforeSend &&
        !payload.decisionFeedback &&
        !hasAnyQuestionFeedback &&
        !payload.spinOffSelected
      );
    }
    case "report": {
      const hasAnyNote = Object.values(payload.annotations).some((note) => note.length > 0);
      return (
        !hasAnyNote &&
        payload.generalNote.length === 0 &&
        payload.editingBlockId === null &&
        payload.displayMode === "board"
      );
    }
    case "permission":
      return payload.denyReason.length === 0 && !payload.decisionFeedback;
    case "error":
      return payload.followUp.length === 0;
  }
}

export function hasVisibleDraftContent(payload: InboxDraftPayload | null | undefined): boolean {
  if (!payload) return false;
  switch (payload.kind) {
    case "question":
      return Object.values(payload.answers).some(
        (sel) =>
          sel.letters.length > 0 ||
          sel.customText.trim().length > 0 ||
          sel.skipped === true,
      );
    case "report":
      return (
        Object.values(payload.annotations).some((note) => note.trim().length > 0) ||
        payload.generalNote.trim().length > 0
      );
    case "permission":
      return payload.denyReason.trim().length > 0;
    case "error":
      return payload.followUp.trim().length > 0;
  }
}

export function estimateUtf8Bytes(value: unknown): number {
  const json = typeof value === "string" ? value : JSON.stringify(value);
  let bytes = 0;
  for (let i = 0; i < json.length; i += 1) {
    const code = json.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < json.length) {
      bytes += 4;
      i += 1;
    } else bytes += 3;
  }
  return bytes;
}

export function isDraftPayloadWithinByteLimit(payload: InboxDraftPayload): boolean {
  return estimateUtf8Bytes(payload) <= DRAFT_MAX_BYTES_PER_ENTRY;
}

export function pruneDraftCollections(params: {
  drafts: Map<string, InboxDraftRecord>;
  deletedAt: Map<string, number>;
  nowMs: number;
  maxEntries?: number;
  maxTombstones?: number;
  ttlMs?: number;
}): boolean {
  const maxEntries = params.maxEntries ?? DRAFT_MAX_ENTRIES;
  const maxTombstones = params.maxTombstones ?? DRAFT_MAX_TOMBSTONES;
  const ttlMs = params.ttlMs ?? DRAFT_TTL_MS;
  const cutoff = params.nowMs - ttlMs;
  let changed = false;

  for (const [fp, record] of Array.from(params.drafts.entries())) {
    const tombstone = params.deletedAt.get(fp);
    if (
      record.updatedAt < cutoff ||
      isEmptyDraftPayload(record.payload) ||
      (tombstone !== undefined && tombstone >= record.updatedAt)
    ) {
      params.drafts.delete(fp);
      changed = true;
    }
  }

  if (params.drafts.size > maxEntries) {
    const ordered = Array.from(params.drafts.values()).sort(
      (a, b) => b.updatedAt - a.updatedAt,
    );
    const keep = new Set(ordered.slice(0, maxEntries).map((item) => item.fingerprint));
    for (const fp of Array.from(params.drafts.keys())) {
      if (!keep.has(fp)) {
        params.drafts.delete(fp);
        changed = true;
      }
    }
  }

  for (const [fp, ts] of Array.from(params.deletedAt.entries())) {
    if (ts < cutoff) {
      params.deletedAt.delete(fp);
      changed = true;
    }
  }

  if (params.deletedAt.size > maxTombstones) {
    const ordered = Array.from(params.deletedAt.entries()).sort((a, b) => b[1] - a[1]);
    const keep = new Set(ordered.slice(0, maxTombstones).map(([fp]) => fp));
    for (const fp of Array.from(params.deletedAt.keys())) {
      if (!keep.has(fp)) {
        params.deletedAt.delete(fp);
        changed = true;
      }
    }
  }

  return changed;
}
