import { z } from "zod";
import { askCardDataSchema } from "./ask-card";
import { errorRetrySummarySchema, failureKindSchema } from "./recovery-contract";
import type {
  InboxItem,
  InboxItemKind,
  PersistedInboxItem,
  PrimaryReturnCandidate,
  PrimaryReturnTarget,
} from "./types";

const parsedOptionSchema = z.object({
  letter: z.string(),
  label: z.string(),
  description: z.string().optional(),
  recommended: z.boolean(),
});

const parsedQuestionSchema = z.object({
  id: z.string(),
  number: z.number().nullable(),
  title: z.string(),
  options: z.array(parsedOptionSchema),
  multiSelect: z.boolean(),
  allowCustom: z.boolean(),
});

const reportBlockSchema = z.object({
  id: z.string(),
  kind: z.enum(["heading", "paragraph", "list-item", "quote", "code", "table"]),
  level: z.number().optional(),
  markdown: z.string(),
  quoteText: z.string(),
});

const inboxItemBaseShape = {
  fingerprint: z.string(),
  serverId: z.string(),
  hostLabel: z.string(),
  agentId: z.string(),
  workspaceId: z.string().nullable(),
  agentTitle: z.string(),
  workspaceTitle: z.string().nullable(),
  provider: z.string(),
  projectKey: z.string(),
  projectLabel: z.string(),
  projectOrder: z.number(),
  isBot: z.boolean(),
  scheduleId: z.string().nullable(),
  askedAt: z.number(),
};

const questionBaseShape = {
  ...inboxItemBaseShape,
  questions: z.array(parsedQuestionSchema),
  precedingContext: z.string(),
  replyPromptSummary: z.string(),
};

export const inboxItemSchema: z.ZodType<PersistedInboxItem> = z.discriminatedUnion("kind", [
  z.object({
    ...questionBaseShape,
    kind: z.literal("structured-question"),
    cardId: z.string(),
    createdAtIso: z.string(),
    cardData: askCardDataSchema,
  }),
  z.object({
    ...questionBaseShape,
    kind: z.literal("text-question"),
    replySource: z.union([
      z.literal("standalone"),
      z.object({ parentAgentId: z.string().min(1), parentServerId: z.string().nullable() }),
    ]).optional(),
    replyText: z.string(),
    cursor: z
      .object({
        epoch: z.string(),
        seq: z.number().int().nonnegative(),
      })
      .optional(),
    deliveryStatus: z.enum(["failed", "uncertain"]).optional(),
    deliveryError: z.string().max(1000).optional(),
    deliveryFailedAt: z.string().max(64).optional(),
    deliveryAttemptId: z.string().max(128).optional(),
    deliveryRevision: z.number().int().nonnegative().optional(),
  }),
  z.object({
    ...questionBaseShape,
    kind: z.literal("native-question"),
    requestId: z.string(),
    requestName: z.string(),
    rawInput: z.record(z.string(), z.unknown()),
    requiresReloadBeforeRespond: z.boolean().optional(),
  }),
  z.object({
    ...inboxItemBaseShape,
    kind: z.literal("permission"),
    requestId: z.string(),
    requestKind: z.string(),
    requestName: z.string(),
    requestTitle: z.string(),
    description: z.string(),
    inputPreview: z.string(),
    rawInput: z.record(z.string(), z.unknown()),
  }),
  z.object({
    ...inboxItemBaseShape,
    kind: z.literal("error"),
    errorMessage: z.string(),
    scheduleToolFailure: z.boolean().optional(),
    occurredAtIso: z.string(),
    turnId: z.string().nullable(),
    failureKind: failureKindSchema.optional(),
    retrySummary: errorRetrySummarySchema.optional(),
  }),
  z.object({
    ...inboxItemBaseShape,
    kind: z.literal("report"),
    replyText: z.string(),
    summary: z.string(),
    blocks: z.array(reportBlockSchema),
    lastReplyAtIso: z.string(),
    cursor: z
      .object({
        epoch: z.string(),
        seq: z.number().int().nonnegative(),
      })
      .optional(),
    replyMessageId: z.string().optional(),
  }),
]);

export const primaryReturnTargetSchema: z.ZodType<PrimaryReturnTarget> = z.object({
  serverId: z.string(),
  agentId: z.string(),
  label: z.string(),
});

export const primaryReturnCandidateSchema: z.ZodType<PrimaryReturnCandidate> = z.object({
  serverId: z.string(),
  agentId: z.string(),
  label: z.string(),
  source: z.enum(["personal-assistants", "custom", "paseo-bots"]),
});

export const hostInboxSnapshotSchema = z.object({
  serverId: z.string(),
  hostLabel: z.string(),
  generatedAtMs: z.number(),
  instanceId: z.string().optional(),
  revision: z.number().int().nonnegative(),
  items: z.array(inboxItemSchema),
  workspaceActivityAtMs: z.record(z.string(), z.number().int().positive()).optional(),
  awaitingWorkspaceIds: z.array(z.string()).optional(),
  rateLimitedAgentIds: z.array(z.string()).optional(),
  pendingAnnotationAgentIds: z.array(z.string()).optional(),
  supportsDecisionFeedback: z.boolean().optional(),
  supportsPerQuestionFeedback: z.boolean().optional(),
  supportsAsyncOutbox: z.boolean().optional(),
  supportsSpinOffTopic: z.boolean().optional(),
  primaryReturnTarget: primaryReturnTargetSchema.nullable(),
  primaryReturnCandidates: z.array(primaryReturnCandidateSchema).optional(),
});

export type HostInboxSnapshot = z.output<typeof hostInboxSnapshotSchema>;

export function shortHostLabel(label: string, stripPrefix?: string): string {
  const trimmed = label.trim();
  const prefix = stripPrefix?.trim() ?? "";
  if (prefix && trimmed.toLowerCase().startsWith(prefix.toLowerCase())) {
    const rest = trimmed.slice(prefix.length).trim();
    if (rest) return rest;
  }
  return trimmed || label;
}

function priorityRank(kind: InboxItemKind): number {
  if (kind === "secret-request") return -1;
  if (kind === "permission") return 0;
  if (kind === "error") return 1;
  if (kind === "report") return 3;
  return 2;
}

export function sortInboxItems<T extends InboxItem>(items: T[]): T[] {
  return items.sort((a, b) => {
    const rankDiff = priorityRank(a.kind) - priorityRank(b.kind);
    if (rankDiff !== 0) return rankDiff;
    if (a.askedAt !== b.askedAt) return a.askedAt - b.askedAt;
    return a.fingerprint.localeCompare(b.fingerprint);
  });
}
