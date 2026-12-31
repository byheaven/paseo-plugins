import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";
import { askCardDataSchema, askCardOriginSchema, askCardStatusSchema } from "./ask-card";
import {
  ANNOTATION_OPS_MAX_PER_CALL,
  annotationApplyResultSchema,
  annotationDeleteSchema,
  annotationOpsSchema,
  annotationSessionEventSchema,
  chatAnnotationEntrySchema,
} from "./chat-annotation-record";
import { followUpSuggestionEventSchema } from "./follow-up-suggestion";
import {
  decisionFeedbackRecordSchema,
  decisionFeedbackValueSchema,
} from "./decision-feedback";
import {
  hostDraftsSnapshotSchema,
  inboxDraftPayloadSchema,
  questionDraftPayloadSchema,
} from "./drafts";
import {
  historyLedgerRecordSchema,
  historyQuestionAnswerSchema,
  hostHistorySnapshotSchema,
} from "./history";
import { hostInboxSnapshotSchema } from "./inbox-snapshot";
import {
  executionItemOutcomeSchema,
  goalHorizonSchema,
  goalStatusSchema,
  hostProjectOverviewSnapshotSchema,
  MAX_PROPOSAL_CATEGORY_LENGTH,
  quickCaptureItemSchema,
  visionPrStatusSchema,
} from "./project-overview";
import {
  goalConfirmCardSchema,
  goalConfirmDecisionSchema,
  goalConfirmPrimaryItemResultSchema,
  hostGoalConfirmSnapshotSchema,
  MAX_GOAL_CONFIRM_ITEMS,
  MAX_GOAL_CONFIRM_SUMMARY_CHARS,
} from "./goal-confirm";
import {
  bwsSecretMetadataSchema,
  hostSecretRuntimeSnapshotSchema,
  proactiveSecretSubmitInputSchema,
  secretActionInputSchema,
  secretActionOutputSchema,
} from "./secret-request";
import {
  botAgentConfigSchema,
  botClaudeAgentSchema,
  botClientSummarySchema,
  botColorSchema,
  botIdSchema,
  botNameSchema,
  botPortraitSchema,
  botRuleFilePreviewSchema,
  hostBotsSnapshotSchema,
  legacyImportPreviewItemSchema,
  MAX_BOT_PROJECT_MATCHES,
  MAX_BOT_RULE_FILES,
} from "./bots";
import { sealedEnvelopeSchema, sealingTicketSchema } from "./secret-seal";

export const readLinkedFileRpc = defineRpc({
  name: "ask-inbox.read-file",
  input: z.object({
    path: z.string().min(1).max(2048),
    lineStart: z.number().int().positive().optional(),
    lineEnd: z.number().int().positive().optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    title: z.string(),
    path: z.string(),
    relativePath: z.string(),
    language: z.string(),
    content: z.string(),
    truncated: z.boolean(),
    lineCount: z.number().int().nonnegative(),
    error: z.string().optional(),
  }),
});

export const listSchedulesMetaRpc = defineRpc({
  name: "ask-inbox.list-schedules",
  input: z.object({}),
  output: z.object({
    schedules: z.array(
      z.object({
        id: z.string(),
        name: z.string(),
        archiveOnFinish: z.boolean(),
      }),
    ),
  }),
});

export const resolveAskCardRpc = defineRpc({
  name: "ask-inbox.resolve-card",
  input: z.object({
    agentId: z.string().min(1).max(128),
    cardId: z.string().min(1).max(96),
    status: askCardStatusSchema.exclude(["pending"]),
    answeredText: z.string().max(2000).optional(),
    cardData: askCardDataSchema.optional(),
  }),
  output: z.object({
    ok: z.boolean(),
  }),
});

export const respondPermissionRpc = defineRpc({
  name: "ask-inbox.respond-permission",
  input: z.object({
    agentId: z.string().min(1).max(128),
    requestId: z.string().min(1).max(128),
    behavior: z.enum(["allow", "deny"]),
    denyReason: z.string().max(1000).optional(),
  }),
  output: z.object({
    status: z.enum(["sent", "stale"]),
    message: z.string().max(240).optional(),
  }),
});

export const ASK_INBOX_SEND_REJECTED = "ASK_INBOX_SEND_REJECTED";
export const ASK_INBOX_RECEIPT_UNKNOWN = "ASK_INBOX_RECEIPT_UNKNOWN";

/** The opening this device showed, so a late request cannot settle a card that was reopened since. */
const cardOpeningSchema = z.string().max(64).optional();

export const actOnAskCardRpc = defineRpc({
  name: "ask-inbox.act-on-card",
  input: z.discriminatedUnion("action", [
    z.object({
      action: z.literal("answer"),
      agentId: z.string().min(1).max(128),
      cardId: z.string().min(1).max(96),
      answerText: z.string().trim().min(1).max(64000),
      answers: z.record(z.string(), historyQuestionAnswerSchema).optional(),
      openedAt: cardOpeningSchema,
      decisionFeedback: decisionFeedbackValueSchema.optional(),
      questionFeedback: z.record(z.string().min(1).max(64), decisionFeedbackValueSchema).optional(),
      feedbackOpId: z.string().min(1).max(128).optional(),
      asyncDelivery: z.boolean().optional(),
      draftPayload: questionDraftPayloadSchema.optional(),
    }),
    z.object({
      action: z.literal("dismiss"),
      agentId: z.string().min(1).max(128),
      cardId: z.string().min(1).max(96),
      openedAt: cardOpeningSchema,
    }),
    z.object({
      action: z.literal("reopen"),
      agentId: z.string().min(1).max(128),
      cardId: z.string().min(1).max(96).optional(),
    }),
  ]),
  output: z.object({
    status: z.enum(["answered", "dismissed", "reopened", "stale"]),
    openedAt: z.string().max(64).optional(),
    settledAt: z.string().max(64).optional(),
    feedbackSaved: z.boolean().optional(),
    feedbackStatus: z.enum(["saved", "pending", "failed"]).optional(),
    deliveryStatus: z.enum(["queued", "delivered"]).optional(),
    attemptId: z.string().max(128).optional(),
    deliveryRevision: z.number().int().nonnegative().optional(),
  }),
});

export const setDecisionFeedbackRpc = defineRpc({
  name: "ask-inbox.decision-feedback.set",
  input: z
    .object({
      agentId: z.string().min(1).max(128),
      cardId: z.string().min(1).max(96).optional(),
      ledgerEntryId: z.string().min(1).max(180).optional(),
      openedAt: z.string().max(64).optional(),
      settledAt: z.string().max(64).optional(),
      feedback: decisionFeedbackValueSchema.nullable(),
      expectedVersion: z.number().int().nonnegative().optional(),
      opId: z.string().min(1).max(128),
    })
    .superRefine((data, ctx) => {
      if (!data.cardId?.trim() && !data.ledgerEntryId?.trim()) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["cardId"],
          message: "cardId or ledgerEntryId is required",
        });
      }
    }),
  output: z.object({
    ok: z.boolean(),
    conflict: z.boolean().optional(),
    key: z.string(),
    feedback: decisionFeedbackValueSchema.nullable(),
    version: z.number().int().nonnegative(),
    updatedAtMs: z.number().int().nonnegative(),
    error: z.string().optional(),
  }),
});

export const setQuestionFeedbackItemInputSchema = z.object({
  questionId: z.string().trim().min(1).max(64),
  questionIndex: z.number().int().nonnegative().optional(),
  questionTitle: z.string().max(240).optional(),
  chosenAnswer: z.string().max(240).optional(),
  feedback: decisionFeedbackValueSchema.nullable(),
  expectedVersion: z.number().int().nonnegative().optional(),
  opId: z.string().min(1).max(128),
});

export const setQuestionFeedbackItemOutputSchema = z.object({
  ok: z.boolean(),
  conflict: z.boolean().optional(),
  key: z.string(),
  parentKey: z.string().optional(),
  questionId: z.string(),
  feedback: decisionFeedbackValueSchema.nullable(),
  version: z.number().int().nonnegative(),
  updatedAtMs: z.number().int().nonnegative(),
  error: z.string().optional(),
});

export const setQuestionFeedbackRpc = defineRpc({
  name: "ask-inbox.decision-feedback.set-questions",
  input: z
    .object({
      agentId: z.string().min(1).max(128),
      cardId: z.string().min(1).max(96).optional(),
      ledgerEntryId: z.string().min(1).max(180).optional(),
      openedAt: z.string().max(64).optional(),
      settledAt: z.string().max(64).optional(),
      items: z.array(setQuestionFeedbackItemInputSchema).min(1).max(16),
    })
    .superRefine((data, ctx) => {
      if (!data.cardId?.trim() && !data.ledgerEntryId?.trim()) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["cardId"],
          message: "cardId or ledgerEntryId is required",
        });
      }
    }),
  output: z.object({
    ok: z.boolean(),
    conflict: z.boolean().optional(),
    results: z.array(setQuestionFeedbackItemOutputSchema),
    error: z.string().optional(),
  }),
});

export const decisionFeedbackEventSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("snapshot"),
    supportsPerQuestionFeedback: z.boolean().optional(),
    generatedAtMs: z.number().int().nonnegative().optional(),
    records: z.array(decisionFeedbackRecordSchema),
  }),
  z.object({
    kind: z.literal("change"),
    records: z.array(decisionFeedbackRecordSchema),
  }),
]);

export type DecisionFeedbackEvent = z.output<typeof decisionFeedbackEventSchema>;

export const decisionFeedbackEventsSub = defineSubscription({
  name: "ask-inbox.decision-feedback.events",
  input: z.object({}),
  event: decisionFeedbackEventSchema,
});

export const askCardOriginRpc = defineRpc({
  name: "ask-inbox.card-origin",
  input: z.object({
    agentId: z.string().min(1).max(128),
    cardId: z.string().min(1).max(96),
    createdAt: z.iso.datetime(),
    originTurnId: z.string().nullable().optional(),
  }),
  output: askCardOriginSchema,
});

export const restorePendingCardsRpc = defineRpc({
  name: "ask-inbox.restore-pending",
  input: z.object({}),
  output: z.object({ failed: z.number().int().nonnegative() }),
});

export const handoffErroredAgentRpc = defineRpc({
  name: "ask-inbox.handoff-error-to-bot",
  input: z.object({
    agentId: z.string().min(1).max(128),
    errorMessage: z.string().min(1).max(1200),
    occurredAtIso: z.string().max(64).optional(),
    turnId: z.string().max(128).nullable().optional(),
    note: z.string().max(4000).optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    botServerId: z.string().nullable().optional(),
    botName: z.string(),
    botAgentId: z.string(),
  }),
});

export const inboxSnapshotRpc = defineRpc({
  name: "ask-inbox.snapshot",
  input: z.object({
    refresh: z.boolean().optional(),
  }),
  output: hostInboxSnapshotSchema,
});

export const inboxEventsSub = defineSubscription({
  name: "ask-inbox.items.events",
  input: z.object({}),
  event: hostInboxSnapshotSchema,
});

export const upsertDraftRpc = defineRpc({
  name: "ask-inbox.draft.upsert",
  input: z.object({
    fingerprint: z.string().min(1).max(320),
    agentId: z.string().min(1).max(128),
    workspaceId: z.string().max(128).nullable().optional(),
    payload: inboxDraftPayloadSchema,
    updatedAt: z.number().int().nonnegative(),
  }),
  output: z.object({
    ok: z.boolean(),
    updatedAt: z.number().int().nonnegative(),
    ignored: z.boolean().optional(),
  }),
});

export const deleteDraftRpc = defineRpc({
  name: "ask-inbox.draft.delete",
  input: z.object({
    fingerprint: z.string().min(1).max(320),
    deletedAt: z.number().int().nonnegative().optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    deletedAt: z.number().int().nonnegative(),
  }),
});

export const draftEventsSub = defineSubscription({
  name: "ask-inbox.drafts.events",
  input: z.object({}),
  event: hostDraftsSnapshotSchema,
});

export const historyListRpc = defineRpc({
  name: "ask-inbox.history.list",
  input: z.object({}),
  output: hostHistorySnapshotSchema,
});

export const historyAppendRpc = defineRpc({
  name: "ask-inbox.history.append",
  input: z.object({
    record: historyLedgerRecordSchema,
  }),
  output: z.object({
    ok: z.boolean(),
  }),
});

export const historyRemoveDismissedRpc = defineRpc({
  name: "ask-inbox.history.remove-dismissed",
  input: z.object({
    agentId: z.string().min(1).max(128),
    cardId: z.string().max(96).optional(),
    entryId: z.string().max(200).optional(),
    kind: z.enum(["structured-question", "native-question", "text-question", "report"]).optional(),
    replyAtIso: z.string().max(64).optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    removed: z.number().int().nonnegative(),
  }),
});

/** Agent ids name files on the host, so only characters that are safe in a file name pass. */
const annotationAgentIdSchema = z
  .string()
  .max(128)
  .regex(/^[A-Za-z0-9_-]+$/);

export const annotationSessionEventsSub = defineSubscription({
  name: "ask-inbox.annotations.events",
  input: z.object({ agentId: annotationAgentIdSchema }),
  event: annotationSessionEventSchema,
});

export const applyAnnotationOpsRpc = defineRpc({
  name: "ask-inbox.annotations.apply",
  input: annotationOpsSchema.extend({ agentId: annotationAgentIdSchema }),
  output: annotationApplyResultSchema,
});

/**
 * The snapshot can come in several events, and replaces everything known before. A dropped connection
 * can start another one halfway.
 */
export const settledCardEventSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("snapshot"),
    first: z.boolean(),
    done: z.boolean(),
    cards: z.array(askCardDataSchema),
  }),
  z.object({
    kind: z.literal("change"),
    upserts: z.array(askCardDataSchema),
    removes: z.array(z.string()),
  }),
]);

export type SettledCardEvent = z.output<typeof settledCardEventSchema>;

export const settledCardEventsSub = defineSubscription({
  name: "ask-inbox.settled-cards.events",
  input: z.object({ agentId: annotationAgentIdSchema }),
  event: settledCardEventSchema,
});

export const followUpSuggestionEventsSub = defineSubscription({
  name: "ask-inbox.follow-up-suggestion.events",
  permissions: ["workspace.read"],
  input: z.object({ agentId: annotationAgentIdSchema }),
  event: followUpSuggestionEventSchema,
});

export const dismissFollowUpSuggestionRpc = defineRpc({
  name: "ask-inbox.follow-up-suggestion.dismiss",
  permissions: ["workspace.write"],
  input: z.object({
    agentId: annotationAgentIdSchema,
    suggestionId: z.string().min(1).max(160),
  }),
  output: z.object({
    ok: z.boolean(),
  }),
});

export const spawnFollowUpTopicRpc = defineRpc({
  name: "ask-inbox.follow-up-suggestion.spawn-topic",
  permissions: ["workspace.write"],
  input: z.object({
    agentId: annotationAgentIdSchema,
    suggestionId: z.string().min(1).max(160),
  }),
  output: z.object({
    ok: z.boolean(),
    agentId: z.string().optional(),
    workspaceId: z.string().nullable().optional(),
    botId: z.string().nullable().optional(),
    deduplicated: z.boolean().optional(),
    stale: z.boolean().optional(),
    error: z.string().optional(),
  }),
});

export const settleReportRpc = defineRpc({
  name: "ask-inbox.settle-report",
  input: z.object({
    agentId: z.string().min(1).max(128),
    action: z.enum(["read", "replied"]),
    replyAtIso: z.string().min(1).max(64),
    cursor: z
      .object({
        epoch: z.string().min(1).max(128),
        seq: z.number().int().nonnegative(),
      })
      .optional(),
    reportTitle: z.string().max(240).optional(),
    reportSummary: z.string().max(400).optional(),
    reportText: z.string().max(64_000).optional(),
    handledAtMs: z.number().int().nonnegative().optional(),
  }),
  output: z.object({
    status: z.enum(["replied", "read", "already-settled", "open", "not-found"]),
    readAtIso: z.string().optional(),
    replyText: z.string().optional(),
    replyClientMessageId: z.string().nullable().optional(),
  }),
});

export const overviewSnapshotRpc = defineRpc({
  name: "ask-inbox.overview.snapshot",
  input: z.object({
    refresh: z.boolean().optional(),
    recover: z.boolean().optional(),
  }),
  output: hostProjectOverviewSnapshotSchema,
});

export const overviewEventsSub = defineSubscription({
  name: "ask-inbox.overview.events",
  input: z.object({}),
  event: hostProjectOverviewSnapshotSchema,
});

export const overviewMutateGoalRpc = defineRpc({
  name: "ask-inbox.overview.goal.mutate",
  input: z.discriminatedUnion("action", [
    z.object({
      action: z.literal("add"),
      projectKey: z.string().min(1).max(64),
      title: z.string().trim().min(1).max(200),
      note: z.string().max(600).optional(),
      horizon: goalHorizonSchema.optional(),
      period: z.string().max(32).optional(),
      confirmSource: z.string().max(80).optional(),
      expectedRevision: z.string().max(128).optional(),
    }),
    z.object({
      action: z.literal("update"),
      projectKey: z.string().min(1).max(64),
      goalId: z.string().min(1).max(64),
      title: z.string().trim().min(1).max(200),
      note: z.string().max(600).nullable().optional(),
      horizon: goalHorizonSchema.nullable().optional(),
      period: z.string().max(32).nullable().optional(),
      status: goalStatusSchema.optional(),
      confirmSource: z.string().max(80).optional(),
      expectedRevision: z.string().min(1).max(128),
    }),
    z.object({
      action: z.literal("delete"),
      projectKey: z.string().min(1).max(64),
      goalId: z.string().min(1).max(64),
      expectedRevision: z.string().min(1).max(128),
    }),
    z.object({
      action: z.literal("reorder"),
      projectKey: z.string().min(1).max(64),
      orderedGoalIds: z.array(z.string().min(1).max(64)).min(1).max(50),
      expectedRevision: z.string().min(1).max(128),
    }),
  ]),
  output: z.object({
    ok: z.boolean(),
    goalId: z.string().optional(),
    archived: z.boolean().optional(),
    revision: z.string().optional(),
    error: z.string().optional(),
  }),
});

export const overviewGoalConfirmBatchRpc = defineRpc({
  name: "ask-inbox.overview.goals.confirm-batch",
  input: z.object({
    batchId: z.string().min(1).max(160),
    reviewLabel: z.string().trim().min(1).max(80),
    decisions: z.array(goalConfirmDecisionSchema).min(1).max(MAX_GOAL_CONFIRM_ITEMS),
  }),
  output: z.object({
    ok: z.boolean(),
    canceled: z.boolean().optional(),
    revision: z.string().optional(),
    results: z.array(goalConfirmPrimaryItemResultSchema),
    appliedCount: z.number().int().nonnegative(),
    conflictCount: z.number().int().nonnegative(),
    error: z.string().optional(),
  }),
});

export const overviewGoalConfirmBatchStatusRpc = defineRpc({
  name: "ask-inbox.overview.goals.confirm-batch-status",
  input: z.object({
    batchId: z.string().min(1).max(160),
  }),
  output: z.object({
    batchId: z.string().optional(),
    liveRevision: z.string().optional(),
    found: z.boolean(),
    canceled: z.boolean().optional(),
    revision: z.string().optional(),
    results: z.array(goalConfirmPrimaryItemResultSchema),
  }),
});

export const overviewGoalConfirmCancelBatchRpc = defineRpc({
  name: "ask-inbox.overview.goals.cancel-batch",
  input: z.object({
    batchId: z.string().min(1).max(160),
  }),
  output: z.object({
    ok: z.boolean(),
    alreadyWritten: z.boolean(),
    revision: z.string().optional(),
    results: z.array(goalConfirmPrimaryItemResultSchema),
    error: z.string().optional(),
  }),
});

export const overviewDispatchItemRpc = defineRpc({
  name: "ask-inbox.overview.item.dispatch",
  input: z
    .object({
      projectKey: z.string().min(1).max(64),
      goalId: z.string().max(64).optional(),
      itemKey: z.string().min(1).max(200),
      title: z.string().trim().min(1).max(240),
      note: z.string().max(1000).optional(),
      url: z.string().max(512).optional(),
      force: z.boolean().optional(),
    })
    .superRefine((data, ctx) => {
      if (data.itemKey.startsWith("md:") && !data.goalId?.trim()) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["goalId"],
          message: "Markdown 条目交办必须提供非空 goalId",
        });
      }
    }),
  output: z.object({
    ok: z.boolean(),
    dispatchId: z.string().optional(),
    botServerId: z.string().nullable().optional(),
    botAgentId: z.string().optional(),
    botName: z.string().optional(),
    deliveryUnknown: z.boolean().optional(),
    error: z.string().optional(),
  }),
});

export const overviewSettleItemRpc = defineRpc({
  name: "ask-inbox.overview.item.settle",
  input: z.object({
    projectKey: z.string().min(1).max(64),
    goalId: z.string().min(1).max(64),
    itemId: z.string().min(1).max(64),
    status: z.enum(["done", "dropped"]),
    outcome: executionItemOutcomeSchema,
  }),
  output: z.object({
    ok: z.boolean(),
    error: z.string().optional(),
  }),
});

export const overviewResetBrakeRpc = defineRpc({
  name: "ask-inbox.overview.brake.reset",
  input: z.object({
    projectKey: z.string().min(1).max(64),
    category: z.string().min(1).max(MAX_PROPOSAL_CATEGORY_LENGTH).optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    error: z.string().optional(),
  }),
});

export const overviewVisionReadRpc = defineRpc({
  name: "ask-inbox.overview.vision.read",
  input: z.object({
    projectKey: z.string().min(1).max(64),
  }),
  output: z.object({
    ok: z.boolean(),
    projectKey: z.string(),
    projectLabel: z.string(),
    editMode: z.enum(["direct", "bot-pr", "readonly"]),
    canWrite: z.boolean(),
    writeBlockedReason: z.string().optional(),
    sectionHeading: z.string().optional(),
    content: z.string(),
    fullRevision: z.string(),
    sectionRevision: z.string().optional(),
    baseCommitSha: z.string().optional(),
    baseBlobSha: z.string().optional(),
    targetBranch: z.string().optional(),
    localCheckoutDirty: z.boolean().optional(),
    lastModifiedMs: z.number().nonnegative(),
    prStatus: visionPrStatusSchema.optional(),
    error: z.string().optional(),
  }),
});

export const overviewVisionSaveRpc = defineRpc({
  name: "ask-inbox.overview.vision.save",
  input: z.object({
    projectKey: z.string().min(1).max(64),
    content: z.string().max(524_288),
    expectedFullRevision: z.string().max(128),
    expectedSectionRevision: z.string().max(128).optional(),
    baseCommitSha: z.string().max(128).optional(),
    baseBlobSha: z.string().max(128).optional(),
    summary: z.string().max(240).optional(),
    force: z.boolean().optional(),
  }),
  output: z.object({
    status: z.enum(["saved", "pr-dispatched", "delivery-unknown", "conflict", "error"]),
    fullRevision: z.string().optional(),
    sectionRevision: z.string().optional(),
    currentContent: z.string().optional(),
    baseCommitSha: z.string().optional(),
    baseBlobSha: z.string().optional(),
    prStatus: visionPrStatusSchema.optional(),
    error: z.string().optional(),
  }),
});

export const overviewCaptureAddRpc = defineRpc({
  name: "ask-inbox.overview.capture.add",
  input: z.object({
    text: z.string().trim().min(1).max(8_000),
    clientRequestId: z
      .string()
      .trim()
      .min(1)
      .max(96)
      .regex(/^[A-Za-z0-9._-]+$/, "Invalid clientRequestId format"),
  }),
  output: z.object({
    ok: z.boolean(),
    item: quickCaptureItemSchema.optional(),
    deduplicated: z.boolean().optional(),
    error: z.string().optional(),
  }),
});

export const overviewCaptureUndoRpc = defineRpc({
  name: "ask-inbox.overview.capture.undo",
  input: z.object({
    captureId: z.string().trim().min(1).max(64),
  }),
  output: z.object({
    ok: z.boolean(),
    removed: z.boolean().optional(),
    error: z.string().optional(),
  }),
});

export const secretRuntimeSnapshotRpc = defineRpc({
  name: "ask-inbox.secret.snapshot",
  input: z.object({
    refreshCapabilities: z.boolean().optional(),
  }),
  output: hostSecretRuntimeSnapshotSchema,
});

export const secretRuntimeEventsSub = defineSubscription({
  name: "ask-inbox.secret.events",
  input: z.object({}),
  event: hostSecretRuntimeSnapshotSchema,
});

export const secretActRpc = defineRpc({
  name: "ask-inbox.secret.act",
  input: secretActionInputSchema,
  output: secretActionOutputSchema,
});

export const secretRevokeLeaseRpc = defineRpc({
  name: "ask-inbox.secret.revoke-lease",
  input: z.object({
    agentId: z.string().min(1).max(128),
  }),
  output: z.object({
    revoked: z.boolean(),
  }),
});

export const secretProactiveTicketRpc = defineRpc({
  name: "ask-inbox.secret.proactive-ticket",
  input: z.object({
    agentId: z.string().min(1).max(128),
  }),
  output: z.object({
    ticket: sealingTicketSchema,
    bwsAvailable: z.boolean(),
  }),
});

export const secretProactiveSubmitRpc = defineRpc({
  name: "ask-inbox.secret.proactive-submit",
  input: proactiveSecretSubmitInputSchema,
  output: z.object({
    ok: z.boolean(),
    grantId: z.string().optional(),
    warning: z.string().optional(),
  }),
});

export const secretKeychainStatusRpc = defineRpc({
  name: "ask-inbox.secret.keychain.status",
  input: z.object({
    refresh: z.boolean().optional(),
  }),
  output: z.object({
    supported: z.boolean(),
    available: z.boolean(),
    bwsAvailable: z.boolean(),
    bwsItemCount: z.number().int().nonnegative().nullable(),
    hostLabel: z.string(),
    error: z.string().optional(),
  }),
});

export const secretKeychainTicketRpc = defineRpc({
  name: "ask-inbox.secret.keychain.ticket",
  input: z.object({}),
  output: z.object({
    ticket: sealingTicketSchema,
  }),
});

export const secretKeychainSetRpc = defineRpc({
  name: "ask-inbox.secret.keychain.set",
  input: z.object({
    ticketId: z.string().min(8).max(96),
    sealed: sealedEnvelopeSchema,
  }),
  output: z.object({
    ok: z.boolean(),
    available: z.boolean(),
    error: z.string().optional(),
  }),
});

export const secretKeychainClearRpc = defineRpc({
  name: "ask-inbox.secret.keychain.clear",
  input: z.object({}),
  output: z.object({
    ok: z.boolean(),
    cleared: z.boolean(),
    error: z.string().optional(),
  }),
});

export const secretListBwsRpc = defineRpc({
  name: "ask-inbox.secret.bws.list",
  input: z.object({
    refresh: z.boolean().optional(),
  }),
  output: z.object({
    available: z.boolean(),
    items: z.array(bwsSecretMetadataSchema),
    error: z.string().optional(),
  }),
});

export const goalConfirmSnapshotRpc = defineRpc({
  name: "ask-inbox.goal-confirm.snapshot",
  input: z.object({}),
  output: hostGoalConfirmSnapshotSchema,
});

export const goalConfirmEventsSub = defineSubscription({
  name: "ask-inbox.goal-confirm.events",
  input: z.object({}),
  event: hostGoalConfirmSnapshotSchema,
});

export const goalConfirmSaveDraftRpc = defineRpc({
  name: "ask-inbox.goal-confirm.save-draft",
  input: z.object({
    cardId: z.string().min(1).max(96),
    openedAt: z.number().int().nonnegative(),
    expectedIntentVersion: z.number().int().nonnegative(),
    decisions: z.record(z.string(), goalConfirmDecisionSchema),
  }),
  output: z.object({
    ok: z.boolean(),
    card: goalConfirmCardSchema.optional(),
    error: z.string().optional(),
  }),
});

export const goalConfirmCommitIntentRpc = defineRpc({
  name: "ask-inbox.goal-confirm.commit-intent",
  input: z.object({
    cardId: z.string().min(1).max(96),
    openedAt: z.number().int().nonnegative(),
    expectedIntentVersion: z.number().int().nonnegative(),
    decisions: z.array(goalConfirmDecisionSchema).min(1).max(MAX_GOAL_CONFIRM_ITEMS),
  }),
  output: z.object({
    ok: z.boolean(),
    card: goalConfirmCardSchema.optional(),
    error: z.string().optional(),
  }),
});

export const goalConfirmClaimDispatchRpc = defineRpc({
  name: "ask-inbox.goal-confirm.claim-dispatch",
  input: z.object({
    cardId: z.string().min(1).max(96),
    openedAt: z.number().int().nonnegative(),
    expectedIntentVersion: z.number().int().nonnegative(),
    primaryHostId: z.string().min(1).optional(),
    batchId: z.string().min(1).max(160),
  }),
  output: z.object({
    ok: z.boolean(),
    card: goalConfirmCardSchema.optional(),
    error: z.string().optional(),
  }),
});

export const goalConfirmCancelIntentRpc = defineRpc({
  name: "ask-inbox.goal-confirm.cancel-intent",
  input: z.object({
    cardId: z.string().min(1).max(96),
    openedAt: z.number().int().nonnegative(),
    expectedIntentVersion: z.number().int().nonnegative(),
    primaryCanceledProof: z.boolean().optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    card: goalConfirmCardSchema.optional(),
    error: z.string().optional(),
  }),
});

export const goalConfirmRecordPartialRpc = defineRpc({
  name: "ask-inbox.goal-confirm.record-partial",
  input: z.object({
    cardId: z.string().min(1).max(96),
    openedAt: z.number().int().nonnegative(),
    expectedIntentVersion: z.number().int().nonnegative(),
    primaryHostId: z.string().min(1).optional(),
    batchId: z.string().min(1).max(160),
    results: z.array(goalConfirmPrimaryItemResultSchema),
    postOverviewRevision: z.string().optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    card: goalConfirmCardSchema.optional(),
    error: z.string().optional(),
  }),
});

export const goalConfirmSettleRpc = defineRpc({
  name: "ask-inbox.goal-confirm.settle",
  input: z.object({
    cardId: z.string().min(1).max(96),
    openedAt: z.number().int().nonnegative(),
    expectedIntentVersion: z.number().int().nonnegative(),
    primaryHostId: z.string().min(1).optional(),
    batchId: z.string().min(1).max(160),
    results: z.array(goalConfirmPrimaryItemResultSchema).min(1).max(MAX_GOAL_CONFIRM_ITEMS),
    formattedSummary: z.string().min(1).max(MAX_GOAL_CONFIRM_SUMMARY_CHARS),
  }),
  output: z.object({
    status: z.enum(["delivered", "rejected", "unknown", "stale"]),
    card: goalConfirmCardSchema.optional(),
    error: z.string().optional(),
  }),
});

export const goalConfirmStatusRpc = defineRpc({
  name: "ask-inbox.goal-confirm.status",
  input: z.object({
    cardId: z.string().min(1).max(96),
    openedAt: z.number().int().nonnegative(),
  }),
  output: z.object({
    status: z.enum(["delivered", "pending-delivery", "pending", "cancelled", "unknown"]),
    card: goalConfirmCardSchema.optional(),
  }),
});

export const goalConfirmDismissRpc = defineRpc({
  name: "ask-inbox.goal-confirm.dismiss",
  input: z.object({
    cardId: z.string().min(1).max(96),
    openedAt: z.number().int().nonnegative(),
    expectedIntentVersion: z.number().int().nonnegative().optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    card: goalConfirmCardSchema.optional(),
    error: z.string().optional(),
  }),
});

export const sendAnnotationsRpc = defineRpc({
  name: "ask-inbox.annotations.send",
  input: z.object({
    agentId: annotationAgentIdSchema,
    messageId: z.string().min(1).max(160),
    entries: z.array(chatAnnotationEntrySchema).min(1).max(ANNOTATION_OPS_MAX_PER_CALL),
    composerText: z.string().max(64_000).optional(),
    reportTarget: z
      .object({
        replyAtIso: z.string().min(1).max(64),
        cursor: z
          .object({
            epoch: z.string().min(1).max(128),
            seq: z.number().int().nonnegative(),
          })
          .optional(),
        reportTitle: z.string().max(240).optional(),
        reportSummary: z.string().max(400).optional(),
        reportText: z.string().max(64_000).optional(),
      })
      .optional(),
  }),
  output: z.object({
    ok: z.literal(true),
    outboxId: z.string().min(1).max(160),
    messageId: z.string().min(1).max(160),
    deliveryStatus: z.enum(["queued", "delivering", "delivered"]),
    deliveryRevision: z.number().int().nonnegative(),
    mergedComposer: z.boolean(),
    deduplicated: z.boolean().optional(),
    upserts: z.array(chatAnnotationEntrySchema),
    deletes: z.array(annotationDeleteSchema),
  }),
});

export const retryFailedAnnotationsRpc = defineRpc({
  name: "ask-inbox.annotations.retry-failed",
  input: z.object({
    agentId: annotationAgentIdSchema,
    outboxId: z.string().min(1).max(160),
  }),
  output: z.object({
    ok: z.boolean(),
    deliveryStatus: z.enum(["queued", "delivering", "delivered", "failed", "uncertain"]).optional(),
    deliveryRevision: z.number().int().nonnegative().optional(),
    upserts: z.array(chatAnnotationEntrySchema).optional(),
    deletes: z.array(annotationDeleteSchema).optional(),
    error: z.string().optional(),
  }),
});

export const restoreFailedAnnotationsRpc = defineRpc({
  name: "ask-inbox.annotations.restore-failed",
  input: z.object({
    agentId: annotationAgentIdSchema,
    outboxId: z.string().min(1).max(160),
  }),
  output: z.object({
    ok: z.boolean(),
    upserts: z.array(chatAnnotationEntrySchema).optional(),
    deletes: z.array(annotationDeleteSchema).optional(),
    composerText: z.string().optional(),
    error: z.string().optional(),
  }),
});

export const sendTextQuestionRpc = defineRpc({
  name: "ask-inbox.text-question.send",
  input: z.object({
    agentId: z.string().min(1).max(128),
    fingerprint: z.string().min(1).max(320),
    askedAt: z.number().int().nonnegative(),
    replyText: z.string().max(64_000),
    cursor: z
      .object({
        epoch: z.string().min(1).max(128),
        seq: z.number().int().nonnegative(),
      })
      .optional(),
    answerText: z.string().trim().min(1).max(64_000),
    answers: z.record(z.string(), historyQuestionAnswerSchema).optional(),
    questionFeedback: z.record(z.string().min(1).max(64), decisionFeedbackValueSchema).optional(),
    feedbackOpId: z.string().min(1).max(128).optional(),
    draftPayload: questionDraftPayloadSchema.optional(),
  }),
  output: z.object({
    status: z.enum(["sent", "stale"]),
    message: z.string().max(240).optional(),
    deliveryStatus: z.enum(["queued", "delivered"]).optional(),
    attemptId: z.string().max(128).optional(),
    deliveryRevision: z.number().int().nonnegative().optional(),
    feedbackStatus: z.enum(["saved", "pending", "failed"]).optional(),
  }),
});

export const resolveUncertainOutboxRpc = defineRpc({
  name: "ask-inbox.outbox.resolve-uncertain",
  input: z.object({
    agentId: z.string().min(1).max(128),
    outboxId: z.string().min(1).max(160),
    action: z.enum(["recheck", "retry", "abandon"]),
  }),
  output: z.object({
    ok: z.boolean(),
    deliveryStatus: z.enum(["queued", "delivering", "delivered", "failed", "uncertain", "abandoned"]).optional(),
    error: z.string().optional(),
  }),
});

// --- Self-authored Bot Control Plane RPCs ---

export const botsSnapshotRpc = defineRpc({
  name: "ask-inbox.bots.snapshot",
  permissions: ["workspace.read"],
  input: z.object({}),
  output: hostBotsSnapshotSchema,
});

export const botsEventsSub = defineSubscription({
  name: "ask-inbox.bots.events",
  permissions: ["workspace.read"],
  input: z.object({}),
  event: hostBotsSnapshotSchema,
});

export const botsReadRuleFileRpc = defineRpc({
  name: "ask-inbox.bots.read-rule-file",
  permissions: ["workspace.read"],
  input: z.object({
    botId: botIdSchema,
    path: z.string().trim().min(1).max(1024),
  }),
  output: botRuleFilePreviewSchema,
});

export const botsCreateRpc = defineRpc({
  name: "ask-inbox.bots.create",
  permissions: ["daemon.manage"],
  input: z.object({
    name: botNameSchema,
    portrait: botPortraitSchema.optional(),
    color: botColorSchema.optional(),
    primary: z.boolean().optional(),
    workspaceDir: z.string().trim().max(1024).optional(),
    ruleFiles: z.array(z.string().trim().min(1).max(1024)).max(MAX_BOT_RULE_FILES).optional(),
    injectRuleFiles: z.boolean().optional(),
    claudeAgent: botClaudeAgentSchema.nullable().optional(),
    instructions: z.string().max(16_000).optional(),
    projectMatch: z.array(z.string().trim().min(1).max(256)).max(MAX_BOT_PROJECT_MATCHES).optional(),
    agentConfig: botAgentConfigSchema.nullable().optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    bot: botClientSummarySchema.optional(),
    error: z.string().optional(),
  }),
});

export const botsUpdateRpc = defineRpc({
  name: "ask-inbox.bots.update",
  permissions: ["daemon.manage"],
  input: z.object({
    botId: botIdSchema,
    name: botNameSchema.optional(),
    portrait: botPortraitSchema.optional(),
    color: botColorSchema.optional(),
    primary: z.boolean().optional(),
    workspaceDir: z.string().trim().max(1024).optional(),
    ruleFiles: z.array(z.string().trim().min(1).max(1024)).max(MAX_BOT_RULE_FILES).optional(),
    injectRuleFiles: z.boolean().optional(),
    claudeAgent: botClaudeAgentSchema.nullable().optional(),
    instructions: z.string().max(16_000).optional(),
    projectMatch: z.array(z.string().trim().min(1).max(256)).max(MAX_BOT_PROJECT_MATCHES).optional(),
    agentConfig: botAgentConfigSchema.nullable().optional(),
    order: z.number().int().min(0).max(9999).optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    bot: botClientSummarySchema.optional(),
    workspaceRebound: z.boolean().optional(),
    error: z.string().optional(),
  }),
});

export const botsArchiveRpc = defineRpc({
  name: "ask-inbox.bots.archive",
  permissions: ["daemon.manage"],
  input: z.object({
    botId: botIdSchema,
  }),
  output: z.object({
    ok: z.boolean(),
    error: z.string().optional(),
  }),
});

export const botsRestoreRpc = defineRpc({
  name: "ask-inbox.bots.restore",
  permissions: ["daemon.manage"],
  input: z.object({
    botId: botIdSchema,
  }),
  output: z.object({
    ok: z.boolean(),
    bot: botClientSummarySchema.optional(),
    error: z.string().optional(),
  }),
});

export const botsEnsureMainRpc = defineRpc({
  name: "ask-inbox.bots.ensure-main",
  permissions: ["workspace.write"],
  input: z.object({
    botId: botIdSchema,
  }),
  output: z.object({
    ok: z.boolean(),
    agentId: z.string().optional(),
    workspaceId: z.string().nullable().optional(),
    created: z.boolean().optional(),
    error: z.string().optional(),
  }),
});

export const botsRotateMainRpc = defineRpc({
  name: "ask-inbox.bots.rotate-main",
  permissions: ["workspace.write"],
  input: z.object({
    botId: botIdSchema,
  }),
  output: z.object({
    ok: z.boolean(),
    agentId: z.string().optional(),
    previousAgentId: z.string().nullable().optional(),
    workspaceId: z.string().nullable().optional(),
    error: z.string().optional(),
  }),
});

export const botsCreateTopicRpc = defineRpc({
  name: "ask-inbox.bots.create-topic",
  permissions: ["workspace.write"],
  input: z.object({
    botId: botIdSchema,
    title: z.string().trim().min(1).max(80).optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    agentId: z.string().optional(),
    workspaceId: z.string().nullable().optional(),
    error: z.string().optional(),
  }),
});

export const botsArchiveTopicRpc = defineRpc({
  name: "ask-inbox.bots.archive-topic",
  permissions: ["workspace.write"],
  input: z.object({
    botId: botIdSchema,
    agentId: z.string().min(1).max(128),
  }),
  output: z.object({
    ok: z.boolean(),
    error: z.string().optional(),
  }),
});

export const botsMarkViewedRpc = defineRpc({
  name: "ask-inbox.bots.mark-viewed",
  permissions: ["workspace.write"],
  input: z.object({
    botId: botIdSchema,
    agentId: z.string().min(1).max(128).optional(),
  }),
  output: z.object({
    ok: z.boolean(),
  }),
});

export const botsDetectLegacyRpc = defineRpc({
  name: "ask-inbox.bots.detect-legacy",
  permissions: ["daemon.manage"],
  input: z.object({}),
  output: z.object({
    available: z.boolean(),
    items: z.array(legacyImportPreviewItemSchema),
  }),
});

export const botsImportLegacyRpc = defineRpc({
  name: "ask-inbox.bots.import-legacy",
  permissions: ["daemon.manage"],
  input: z.object({}),
  output: z.object({
    ok: z.boolean(),
    importedCount: z.number().int().nonnegative(),
    skippedCount: z.number().int().nonnegative(),
    bots: z.array(botClientSummarySchema),
    error: z.string().optional(),
  }),
});

export const botsUndoImportRpc = defineRpc({
  name: "ask-inbox.bots.undo-import",
  permissions: ["daemon.manage"],
  input: z.object({}),
  output: z.object({
    ok: z.boolean(),
    removedCount: z.number().int().nonnegative(),
    error: z.string().optional(),
  }),
});
