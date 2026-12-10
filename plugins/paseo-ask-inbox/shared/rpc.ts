import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";
import { askCardDataSchema, askCardStatusSchema } from "./ask-card";
import { autoResumeSnapshotSchema } from "./auto-resume";
import { hostDraftsSnapshotSchema, inboxDraftPayloadSchema } from "./drafts";
import { errorRetrySnapshotSchema } from "./error-retry";
import { hostInboxSnapshotSchema } from "./inbox-snapshot";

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

export const actOnAskCardRpc = defineRpc({
  name: "ask-inbox.act-on-card",
  input: z.discriminatedUnion("action", [
    z.object({
      action: z.literal("answer"),
      agentId: z.string().min(1).max(128),
      cardId: z.string().min(1).max(96),
      answerText: z.string().trim().min(1).max(64000),
    }),
    z.object({
      action: z.literal("dismiss"),
      agentId: z.string().min(1).max(128),
      cardId: z.string().min(1).max(96),
    }),
    z.object({
      action: z.literal("reopen"),
      agentId: z.string().min(1).max(128),
      cardId: z.string().min(1).max(96).optional(),
    }),
  ]),
  output: z.object({ status: z.enum(["answered", "dismissed", "reopened", "stale"]) }),
});

export const restorePendingCardsRpc = defineRpc({
  name: "ask-inbox.restore-pending",
  input: z.object({}),
  output: z.object({ failed: z.number().int().nonnegative() }),
});

export const autoResumeEventsSub = defineSubscription({
  name: "ask-inbox.auto-resume.events",
  input: z.object({}),
  event: autoResumeSnapshotSchema,
});

export const cancelAutoResumeRpc = defineRpc({
  name: "ask-inbox.cancel-auto-resume",
  input: z.object({
    agentId: z.string().min(1).max(128),
    jobId: z.string().min(1).max(96),
    replacementAgentId: z.string().min(1).max(128).optional(),
  }),
  output: z.object({ canceled: z.boolean() }),
});

export const errorRetryEventsSub = defineSubscription({
  name: "ask-inbox.error-retry.events",
  input: z.object({}),
  event: errorRetrySnapshotSchema,
});

export const cancelErrorRetryRpc = defineRpc({
  name: "ask-inbox.cancel-error-retry",
  input: z.object({
    agentId: z.string().min(1).max(128),
    jobId: z.string().min(1).max(96),
    replacementAgentId: z.string().min(1).max(128).optional(),
  }),
  output: z.object({ canceled: z.boolean() }),
});

export const triggerErrorRetryNowRpc = defineRpc({
  name: "ask-inbox.trigger-error-retry-now",
  input: z.object({
    agentId: z.string().min(1).max(128),
    jobId: z.string().min(1).max(96),
  }),
  output: z.object({ triggered: z.boolean() }),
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
