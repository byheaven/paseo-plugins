import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import {
  chatAnnotationEntrySchema,
  type ChatAnnotationEntry,
} from "../shared/chat-annotation-record";
import { decisionFeedbackValueSchema } from "../shared/decision-feedback";
import { isConnectionOrTimeoutError } from "../shared/delivery-error";
import { questionDraftPayloadSchema, type QuestionDraftPayload } from "../shared/drafts";
import { historyQuestionAnswerSchema } from "../shared/history";
import type { HistoryQuestionAnswer } from "../shared/types";
import { dedupeAnswerDisplayPrefixes } from "../shared/question-prefix";

type Paseo = PluginHandlerContext["paseo"];
type AgentHandle = ReturnType<Paseo["agents"]["ref"]>;
type LiveAgent = NonNullable<Awaited<ReturnType<AgentHandle["refresh"]>>>["agent"];

const OUTBOX_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const OUTBOX_MAX_TERMINAL_ENTRIES = 300;
const TIMELINE_SCAN_LIMIT = 128;

export const outboxDeliveryStateSchema = z.enum([
  "queued",
  "delivering",
  "delivered",
  "failed",
  "uncertain",
  "restored",
  "abandoned",
]);

export type OutboxDeliveryState = z.output<typeof outboxDeliveryStateSchema>;

export const outboxProjectionStateSchema = z.enum(["pending", "done"]);
export type OutboxProjectionState = z.output<typeof outboxProjectionStateSchema>;

const cursorSchema = z.object({
  epoch: z.string().min(1).max(128),
  seq: z.number().int().nonnegative(),
});

const outboxBaseShape = {
  id: z.string().min(1).max(160),
  revision: z.number().int().nonnegative(),
  agentId: z.string().min(1).max(128),
  workspaceId: z.string().max(128).nullable(),
  messageId: z.string().min(1).max(240),
  outgoingText: z.string().min(1).max(128_000),
  deliveryState: outboxDeliveryStateSchema,
  projectionState: outboxProjectionStateSchema,
  deliveryError: z.string().max(1000).optional(),
  deliveryFailedAt: z.string().max(64).optional(),
  createdAtMs: z.number().int().nonnegative(),
  updatedAtMs: z.number().int().nonnegative(),
  sentAtMs: z.number().int().nonnegative().optional(),
  deliveredAtMs: z.number().int().nonnegative().optional(),
};

const structuredCardOutboxSchema = z.object({
  ...outboxBaseShape,
  kind: z.literal("structured-card"),
  cardId: z.string().min(1).max(96),
  openedAt: z.string().min(1).max(64),
  answerText: z.string().min(1).max(64_000),
  answers: z.record(z.string(), historyQuestionAnswerSchema).optional(),
  questionFeedback: z.record(z.string().min(1).max(64), decisionFeedbackValueSchema).optional(),
  decisionFeedback: decisionFeedbackValueSchema.optional(),
  feedbackOpId: z.string().min(1).max(128).optional(),
  draftPayload: questionDraftPayloadSchema.optional(),
  settledAt: z.string().min(1).max(64),
});

const reportTargetSchema = z.object({
  replyAtIso: z.string().min(1).max(64),
  cursor: cursorSchema.optional(),
  reportTitle: z.string().max(240).optional(),
  reportSummary: z.string().max(400).optional(),
  reportText: z.string().max(64_000).optional(),
});

const annotationOutboxSchema = z.object({
  ...outboxBaseShape,
  kind: z.literal("annotation"),
  sourceDrafts: z.array(chatAnnotationEntrySchema),
  sentIds: z.array(z.string().min(1).max(400)),
  sentAt: z.number().finite(),
  mergedComposerText: z.string().max(64_000),
  reportTarget: reportTargetSchema.optional(),
});

const textQuestionOutboxSchema = z.object({
  ...outboxBaseShape,
  kind: z.literal("text-question"),
  fingerprint: z.string().min(1).max(320),
  askedAt: z.number().int().nonnegative(),
  replyText: z.string().max(64_000),
  cursor: cursorSchema.optional(),
  answerText: z.string().min(1).max(64_000),
  answers: z.record(z.string(), historyQuestionAnswerSchema).optional(),
  questionFeedback: z.record(z.string().min(1).max(64), decisionFeedbackValueSchema).optional(),
  feedbackOpId: z.string().min(1).max(128).optional(),
  draftPayload: questionDraftPayloadSchema.optional(),
});

export const outboxEntrySchema = z.discriminatedUnion("kind", [
  structuredCardOutboxSchema,
  annotationOutboxSchema,
  textQuestionOutboxSchema,
]);

export type StructuredCardOutboxEntry = z.output<typeof structuredCardOutboxSchema>;
export type AnnotationOutboxEntry = z.output<typeof annotationOutboxSchema>;
export type TextQuestionOutboxEntry = z.output<typeof textQuestionOutboxSchema>;
export type OutboxEntry = z.output<typeof outboxEntrySchema>;

const outboxFileSchema = z.object({
  version: z.literal(1),
  nextRevision: z.number().int().nonnegative().default(1),
  entries: z.array(outboxEntrySchema).default([]),
});

export type MessageReceiptCheck =
  | { readonly status: "present"; readonly repliedAt?: string; readonly text?: string }
  | { readonly status: "absent" }
  | { readonly status: "unknown" };

export interface MessageOutboxHandlers {
  readonly verifyBeforeDispatch?: (
    entry: OutboxEntry,
    agent: LiveAgent,
    paseo: Paseo,
  ) => Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string }>;
  readonly onDelivered: (entry: OutboxEntry, paseo: Paseo) => Promise<void>;
  readonly onFailed: (entry: OutboxEntry, paseo: Paseo) => Promise<void>;
  readonly onUncertain: (entry: OutboxEntry, paseo: Paseo) => Promise<void>;
  readonly onAnnotationRetried?: (entry: AnnotationOutboxEntry, paseo: Paseo) => Promise<void>;
  readonly onAnnotationRestored?: (
    entry: AnnotationOutboxEntry,
    paseo: Paseo,
  ) => Promise<{
    readonly upserts: ChatAnnotationEntry[];
    readonly deletes: { readonly id: string; readonly deletedAt: number }[];
  }>;
  readonly onAbandoned?: (entry: OutboxEntry, paseo: Paseo) => Promise<void>;
  readonly isWorkspaceArchiving?: (workspaceId: string | null | undefined) => boolean;
}

export interface MessageOutboxOptions {
  readonly filePath?: string;
  readonly now?: () => number;
  readonly handlers: MessageOutboxHandlers;
}

function defaultFilePath(): string {
  const home = process.env.PASEO_HOME?.trim() || join(homedir(), ".paseo");
  return join(home, "plugin-data", "paseo-ask-inbox", "message-outbox.json");
}

function isMissingFile(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === "ENOENT";
}

function createOutboxId(prefix: string, nowMs: number): string {
  return `${prefix}-${nowMs.toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export function classifyOutboxSendRejection(error: unknown, agentId: string): string | null {
  if (!(error instanceof Error) || !error.message.trim() || error.cause != null) return null;
  if (error.name === "DaemonRpcError") {
    if (!("requestType" in error) || error.requestType !== "send_agent_message_request") return null;
  } else if (error.name !== "Error") {
    return null;
  }
  const { message } = error;
  if (/agent_request_(?:outcome_unknown|key_conflict)/.test(message)) return null;
  const recipient = /^Agent (\S+) already has /.exec(message);
  if (recipient && recipient[1] !== agentId) return null;
  return isConnectionOrTimeoutError(error) ? null : message;
}

function isTerminalState(state: OutboxDeliveryState): boolean {
  return state === "delivered" || state === "restored" || state === "abandoned";
}

function awaitsReceipt(state: OutboxDeliveryState): boolean {
  return state === "delivering" || state === "uncertain";
}

function isActiveDeliveryState(state: OutboxDeliveryState): boolean {
  return state === "queued" || awaitsReceipt(state);
}

function isBlockerEntry(entry: OutboxEntry): boolean {
  return isActiveDeliveryState(entry.deliveryState) || entry.deliveryState === "failed" || entry.projectionState === "pending";
}

/**
 * Checks whether an exact `messageId` already reached Paseo's message queue or timeline.
 * Reads the queue first because a queued item may transition into the timeline between calls.
 */
export async function verifyMessageReceipt(
  handle: AgentHandle,
  messageId: string,
  createdAtMs: number,
  options: { readonly requireQueueForAbsence?: boolean } = {},
): Promise<MessageReceiptCheck> {
  let queueUnavailable = false;
  if (handle.queue?.list) {
    try {
      const state = await handle.queue.list();
      const queued = state.items.find((item) => item.id === messageId);
      if (queued) {
        return { status: "present", text: queued.text };
      }
    } catch {
      queueUnavailable = true;
    }
  } else if (options.requireQueueForAbsence) {
    queueUnavailable = true;
  }

  try {
    let page = await handle.timeline.refetch({
      direction: "tail",
      projection: "projected",
      limit: TIMELINE_SCAN_LIMIT,
    });
    if (page.error || page.gap || page.staleCursor) return { status: "unknown" };
    if (options.requireQueueForAbsence && page.agent?.id !== handle.id) {
      return { status: "unknown" };
    }
    const tailEpoch = page.epoch;
    const cutoffMs = createdAtMs > 0 ? createdAtMs - 60_000 : 0;

    for (;;) {
      for (const row of page.entries) {
        if (row.item.type !== "user_message") continue;
        const item = row.item as { text?: unknown; clientMessageId?: string | null; messageId?: string | null };
        if (item.clientMessageId === messageId || item.messageId === messageId) {
          return {
            status: "present",
            repliedAt: row.timestamp,
            text: typeof item.text === "string" ? item.text : undefined,
          };
        }
      }
      if (!page.hasOlder || !page.startCursor) break;
      if (
        cutoffMs > 0 &&
        page.entries.length > 0 &&
        page.entries.every((row) => {
          const ts = Date.parse(row.timestamp);
          return Number.isFinite(ts) && ts < cutoffMs;
        })
      ) {
        break;
      }
      page = await handle.timeline.refetch({
        direction: "before",
        projection: "projected",
        cursor: page.startCursor,
        limit: TIMELINE_SCAN_LIMIT,
      });
      if (page.error || page.gap || page.staleCursor || page.epoch !== tailEpoch) {
        return { status: "unknown" };
      }
    }
  } catch {
    return { status: "unknown" };
  }

  if (queueUnavailable) return { status: "unknown" };
  return { status: "absent" };
}

async function writeAtomicDurable(filePath: string, content: string): Promise<void> {
  const dir = dirname(filePath);
  await mkdir(dir, { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
  let fd: Awaited<ReturnType<typeof open>> | null = null;
  try {
    fd = await open(tmpPath, "w", 0o600);
    await fd.writeFile(content, "utf8");
    await fd.datasync().catch(() => fd?.sync().catch(() => {}));
    await fd.close();
    fd = null;
    await rename(tmpPath, filePath);
  } catch (error) {
    if (fd) await fd.close().catch(() => {});
    await rm(tmpPath, { force: true }).catch(() => {});
    throw error;
  }
}

export class ServerMessageOutbox {
  private readonly filePath: string;
  private readonly now: () => number;
  private readonly handlers: MessageOutboxHandlers;

  private readonly entries = new Map<string, OutboxEntry>();
  private readonly agentMutexes = new Map<string, Promise<void>>();
  private readonly activeWorkers = new Map<string, Promise<void>>();
  private nextRevision = 1;
  private loaded = false;
  private loadPromise: Promise<void> | null = null;
  private writeQueue: Promise<void> = Promise.resolve();
  private unreadable = false;
  private disposed = false;
  private servicePaseo: Paseo | null = null;

  constructor(options: MessageOutboxOptions) {
    this.filePath = options.filePath ?? defaultFilePath();
    this.now = options.now ?? Date.now;
    this.handlers = options.handlers;
  }

  adoptPaseo(paseo: Paseo): void {
    if (this.disposed) return;
    this.servicePaseo = paseo;
  }

  private async ensureLoaded(): Promise<void> {
    if (this.loaded) return;
    if (this.loadPromise) return this.loadPromise;
    this.loadPromise = (async () => {
      let raw: string;
      try {
        raw = await readFile(this.filePath, "utf8");
      } catch (error) {
        if (isMissingFile(error)) {
          this.unreadable = false;
          this.loaded = true;
          this.loadPromise = null;
          return;
        }
        this.unreadable = true;
        this.loadPromise = null;
        throw error;
      }
      try {
        const parsed = outboxFileSchema.parse(JSON.parse(raw));
        this.nextRevision = Math.max(1, parsed.nextRevision);
        // Older files can put requeued annotations ahead of a send still awaiting its
        // receipt. Restore those blockers first, preserving order within each group.
        parsed.entries.sort((a, b) => Number(awaitsReceipt(b.deliveryState)) - Number(awaitsReceipt(a.deliveryState)));
        for (const entry of parsed.entries) {
          this.entries.set(entry.id, entry);
          if (entry.revision >= this.nextRevision) {
            this.nextRevision = entry.revision + 1;
          }
        }
        this.unreadable = false;
      } catch (error) {
        this.unreadable = true;
        await rename(this.filePath, `${this.filePath}.corrupt-${this.now()}`).catch(() => {});
        console.error("Ask Inbox set aside an unreadable message-outbox file", error);
      }
      this.loaded = true;
      this.loadPromise = null;
    })();
    return this.loadPromise;
  }

  private pruneDoneTerminalEntries(): void {
    const cutoff = this.now() - OUTBOX_RETENTION_MS;
    const terminal: OutboxEntry[] = [];
    for (const entry of this.entries.values()) {
      if (isTerminalState(entry.deliveryState) && entry.projectionState === "done") {
        if (entry.updatedAtMs < cutoff) {
          this.entries.delete(entry.id);
        } else {
          terminal.push(entry);
        }
      }
    }
    if (terminal.length > OUTBOX_MAX_TERMINAL_ENTRIES) {
      terminal.sort((a, b) => a.updatedAtMs - b.updatedAtMs);
      const overflow = terminal.length - OUTBOX_MAX_TERMINAL_ENTRIES;
      for (let i = 0; i < overflow; i += 1) {
        this.entries.delete(terminal[i]!.id);
      }
    }
  }

  private persist(): Promise<void> {
    if (this.disposed) {
      return Promise.reject(new Error("Message outbox is closing. Retry on the replacement worker."));
    }
    this.pruneDoneTerminalEntries();
    const snapshot = JSON.stringify({
      version: 1 as const,
      nextRevision: this.nextRevision,
      entries: [...this.entries.values()],
    });
    const run = this.writeQueue
      .catch(() => {})
      .then(async () => {
        if (this.disposed) return;
        await writeAtomicDurable(this.filePath, snapshot);
      });
    this.writeQueue = run;
    return run;
  }

  private withAgentMutex<T>(agentId: string, work: () => Promise<T>): Promise<T> {
    const prev = this.agentMutexes.get(agentId) ?? Promise.resolve();
    const run = prev.catch(() => {}).then(work);
    const tail = run.then(
      () => {},
      () => {},
    );
    this.agentMutexes.set(agentId, tail);
    void tail.then(() => {
      if (this.agentMutexes.get(agentId) === tail) {
        this.agentMutexes.delete(agentId);
      }
    });
    return run;
  }

  private allocateRevision(): number {
    const rev = this.nextRevision;
    this.nextRevision += 1;
    return rev;
  }

  private assertNotArchiving(workspaceId: string | null | undefined): void {
    if (this.handlers.isWorkspaceArchiving?.(workspaceId)) {
      throw new Error("该工作区正在归档，暂无法发送消息");
    }
  }

  hasActiveForCard(agentId: string, cardId: string): boolean {
    for (const entry of this.entries.values()) {
      if (
        entry.kind === "structured-card" &&
        entry.agentId === agentId &&
        entry.cardId === cardId &&
        isActiveDeliveryState(entry.deliveryState)
      ) {
        return true;
      }
    }
    return false;
  }

  findActiveCardEntry(
    agentId: string,
    cardId: string,
    openedAt: string,
  ): StructuredCardOutboxEntry | null {
    for (const entry of this.entries.values()) {
      if (
        entry.kind === "structured-card" &&
        entry.agentId === agentId &&
        entry.cardId === cardId &&
        entry.openedAt === openedAt &&
        isActiveDeliveryState(entry.deliveryState)
      ) {
        return entry;
      }
    }
    return null;
  }

  hasActiveForTextQuestion(agentId: string, fingerprint: string): boolean {
    for (const entry of this.entries.values()) {
      if (
        entry.kind === "text-question" &&
        entry.agentId === agentId &&
        entry.fingerprint === fingerprint &&
        isActiveDeliveryState(entry.deliveryState)
      ) {
        return true;
      }
    }
    return false;
  }

  getLatestTextQuestionFailure(
    agentId: string,
    fingerprint: string,
  ): {
    readonly error: string;
    readonly failedAt: string;
    readonly attemptId: string;
    readonly revision: number;
  } | null {
    let latest: TextQuestionOutboxEntry | null = null;
    for (const entry of this.entries.values()) {
      if (
        entry.kind !== "text-question" ||
        entry.agentId !== agentId ||
        entry.fingerprint !== fingerprint
      ) {
        continue;
      }
      if (isActiveDeliveryState(entry.deliveryState) || entry.deliveryState === "delivered") {
        // Newer active or delivered attempt supersedes any prior failure.
        if (!latest || entry.revision > latest.revision) {
          latest = null;
        }
        continue;
      }
      if (entry.deliveryState === "failed" && entry.deliveryError && entry.deliveryFailedAt) {
        if (!latest || entry.revision > latest.revision) {
          latest = entry;
        }
      }
    }
    if (!latest?.deliveryError || !latest.deliveryFailedAt) return null;
    return {
      error: latest.deliveryError,
      failedAt: latest.deliveryFailedAt,
      attemptId: latest.id,
      revision: latest.revision,
    };
  }

  async getActiveBlockerState(): Promise<{
    readonly readable: boolean;
    readonly agentIds: readonly string[];
  }> {
    try {
      await this.ensureLoaded();
    } catch {
      return { readable: false, agentIds: [] };
    }
    if (this.unreadable) {
      return { readable: false, agentIds: [] };
    }
    const ids = new Set<string>();
    for (const entry of this.entries.values()) {
      if (isBlockerEntry(entry)) ids.add(entry.agentId);
    }
    return { readable: true, agentIds: [...ids].sort() };
  }

  async enqueueStructuredCard(params: {
    readonly agentId: string;
    readonly workspaceId: string | null;
    readonly cardId: string;
    readonly openedAt: string;
    readonly messageId: string;
    readonly outgoingText: string;
    readonly answerText: string;
    readonly answers?: Record<string, HistoryQuestionAnswer>;
    readonly questionFeedback?: Record<string, "skip_next_time">;
    readonly decisionFeedback?: "skip_next_time";
    readonly feedbackOpId?: string;
    readonly draftPayload?: QuestionDraftPayload;
    readonly settledAt: string;
  }): Promise<{ readonly entry: StructuredCardOutboxEntry; readonly deduplicated: boolean }> {
    await this.ensureLoaded();
    return this.withAgentMutex(params.agentId, async () => {
      if (this.disposed) throw new Error("插件正在重载，请稍后重试");
      this.assertNotArchiving(params.workspaceId);

      const existing = this.findActiveCardEntry(params.agentId, params.cardId, params.openedAt);
      if (existing) {
        if (
          dedupeAnswerDisplayPrefixes(existing.answerText) ===
          dedupeAnswerDisplayPrefixes(params.answerText)
        ) {
          return { entry: existing, deduplicated: true };
        }
        throw new Error("ASK_INBOX_SEND_REJECTED 已有另一份回复正在投递，请稍候");
      }

      const nowMs = this.now();
      const entry: StructuredCardOutboxEntry = {
        kind: "structured-card",
        id: createOutboxId("outbox-card", nowMs),
        revision: this.allocateRevision(),
        agentId: params.agentId,
        workspaceId: params.workspaceId,
        messageId: params.messageId,
        outgoingText: params.outgoingText,
        deliveryState: "queued",
        projectionState: "pending",
        createdAtMs: nowMs,
        updatedAtMs: nowMs,
        cardId: params.cardId,
        openedAt: params.openedAt,
        answerText: params.answerText,
        ...(params.answers ? { answers: params.answers } : {}),
        ...(params.questionFeedback ? { questionFeedback: params.questionFeedback } : {}),
        ...(params.decisionFeedback ? { decisionFeedback: params.decisionFeedback } : {}),
        ...(params.feedbackOpId ? { feedbackOpId: params.feedbackOpId } : {}),
        ...(params.draftPayload ? { draftPayload: params.draftPayload } : {}),
        settledAt: params.settledAt,
      };
      this.entries.set(entry.id, entry);
      try {
        await this.persist();
      } catch (error) {
        this.entries.delete(entry.id);
        throw error;
      }
      return { entry, deduplicated: false };
    });
  }

  async enqueueAnnotation(params: {
    readonly agentId: string;
    readonly workspaceId: string | null;
    readonly messageId: string;
    readonly outgoingText: string;
    readonly sourceDrafts: readonly ChatAnnotationEntry[];
    readonly sentIds: readonly string[];
    readonly sentAt: number;
    readonly mergedComposerText: string;
    readonly reportTarget?: AnnotationOutboxEntry["reportTarget"];
  }): Promise<{ readonly entry: AnnotationOutboxEntry; readonly deduplicated: boolean }> {
    await this.ensureLoaded();
    return this.withAgentMutex(params.agentId, async () => {
      if (this.disposed) throw new Error("插件正在重载，请稍后重试");
      this.assertNotArchiving(params.workspaceId);

      // Idempotent lookup by messageId or identical claimed (draftId, updatedAt) batch.
      const incomingSignature = params.sourceDrafts
        .map((d) => `${d.id}@${d.updatedAt}`)
        .sort()
        .join("|");
      const incomingDraftKeys = new Set(params.sourceDrafts.map((d) => `${d.id}@${d.updatedAt}`));

      for (const existing of this.entries.values()) {
        if (existing.kind !== "annotation" || existing.agentId !== params.agentId) continue;
        if (existing.messageId === params.messageId) {
          return { entry: existing, deduplicated: true };
        }
        if (
          existing.deliveryState === "queued" ||
          existing.deliveryState === "delivering" ||
          existing.deliveryState === "uncertain" ||
          existing.deliveryState === "delivered"
        ) {
          const existingSig = existing.sourceDrafts
            .map((d) => `${d.id}@${d.updatedAt}`)
            .sort()
            .join("|");
          if (existingSig === incomingSignature && existing.outgoingText === params.outgoingText) {
            return { entry: existing, deduplicated: true };
          }
          // Reject overlapping cross-device claim on the exact same draft versions.
          if (
            isActiveDeliveryState(existing.deliveryState) &&
            existing.sourceDrafts.some((d) => incomingDraftKeys.has(`${d.id}@${d.updatedAt}`))
          ) {
            throw new Error("这些批注正在另一端投递中，请稍候");
          }
        }
      }

      const nowMs = this.now();
      const entry: AnnotationOutboxEntry = {
        kind: "annotation",
        id: params.messageId,
        revision: this.allocateRevision(),
        agentId: params.agentId,
        workspaceId: params.workspaceId,
        messageId: params.messageId,
        outgoingText: params.outgoingText,
        deliveryState: "queued",
        projectionState: "pending",
        createdAtMs: nowMs,
        updatedAtMs: nowMs,
        sourceDrafts: [...params.sourceDrafts],
        sentIds: [...params.sentIds],
        sentAt: params.sentAt,
        mergedComposerText: params.mergedComposerText,
        ...(params.reportTarget ? { reportTarget: params.reportTarget } : {}),
      };
      this.entries.set(entry.id, entry);
      try {
        await this.persist();
      } catch (error) {
        this.entries.delete(entry.id);
        throw error;
      }
      return { entry, deduplicated: false };
    });
  }

  async enqueueTextQuestion(params: {
    readonly agentId: string;
    readonly workspaceId: string | null;
    readonly fingerprint: string;
    readonly askedAt: number;
    readonly replyText: string;
    readonly cursor?: { readonly epoch: string; readonly seq: number };
    readonly messageId: string;
    readonly answerText: string;
    readonly answers?: Record<string, HistoryQuestionAnswer>;
    readonly questionFeedback?: Record<string, "skip_next_time">;
    readonly feedbackOpId?: string;
    readonly draftPayload?: QuestionDraftPayload;
  }): Promise<{ readonly entry: TextQuestionOutboxEntry; readonly deduplicated: boolean }> {
    await this.ensureLoaded();
    return this.withAgentMutex(params.agentId, async () => {
      if (this.disposed) throw new Error("插件正在重载，请稍后重试");
      this.assertNotArchiving(params.workspaceId);

      for (const existing of this.entries.values()) {
        if (
          existing.kind === "text-question" &&
          existing.agentId === params.agentId &&
          existing.fingerprint === params.fingerprint &&
          isActiveDeliveryState(existing.deliveryState)
        ) {
          if (existing.answerText.trim() === params.answerText.trim()) {
            return { entry: existing, deduplicated: true };
          }
          throw new Error("ASK_INBOX_SEND_REJECTED 已有另一份回复正在投递，请稍候");
        }
      }

      const nowMs = this.now();
      const entry: TextQuestionOutboxEntry = {
        kind: "text-question",
        id: createOutboxId("outbox-text", nowMs),
        revision: this.allocateRevision(),
        agentId: params.agentId,
        workspaceId: params.workspaceId,
        messageId: params.messageId,
        outgoingText: params.answerText,
        deliveryState: "queued",
        projectionState: "pending",
        createdAtMs: nowMs,
        updatedAtMs: nowMs,
        fingerprint: params.fingerprint,
        askedAt: params.askedAt,
        replyText: params.replyText,
        ...(params.cursor ? { cursor: params.cursor } : {}),
        answerText: params.answerText,
        ...(params.answers ? { answers: params.answers } : {}),
        ...(params.questionFeedback ? { questionFeedback: params.questionFeedback } : {}),
        ...(params.feedbackOpId ? { feedbackOpId: params.feedbackOpId } : {}),
        ...(params.draftPayload ? { draftPayload: params.draftPayload } : {}),
      };
      this.entries.set(entry.id, entry);
      try {
        await this.persist();
      } catch (error) {
        this.entries.delete(entry.id);
        throw error;
      }
      return { entry, deduplicated: false };
    });
  }

  async retryFailedAnnotation(
    agentId: string,
    outboxId: string,
    paseo: Paseo,
  ): Promise<{
    readonly ok: boolean;
    readonly entry?: AnnotationOutboxEntry;
    readonly error?: string;
  }> {
    await this.ensureLoaded();
    const updated = await this.withAgentMutex(agentId, async () => {
      if (this.disposed) return { ok: false as const, error: "插件正在重载，请稍后重试" };
      const existing = this.entries.get(outboxId);
      if (!existing || existing.kind !== "annotation" || existing.agentId !== agentId) {
        return { ok: false as const, error: "未找到失败的批注发送记录" };
      }
      if (existing.deliveryState !== "failed") {
        return {
          ok: existing.deliveryState === "queued" || existing.deliveryState === "delivering",
          entry: existing,
          ...(existing.deliveryState === "delivered"
            ? { error: "这批批注已经送达" }
            : existing.deliveryState === "restored"
              ? { error: "这批批注已还原为草稿" }
              : {}),
        };
      }
      this.assertNotArchiving(existing.workspaceId);
      const nowMs = this.now();
      const next: AnnotationOutboxEntry = {
        ...existing,
        // Use a fresh Paseo wire messageId after a verified rejection to avoid stale rejected keys.
        messageId: `ask-inbox-note-${nowMs.toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
        revision: this.allocateRevision(),
        deliveryState: "queued",
        projectionState: "pending",
        deliveryError: undefined,
        deliveryFailedAt: undefined,
        updatedAtMs: nowMs,
      };
      // A definite rejection left the active queue. Its new send must join the tail,
      // unlike an uncertain retry, which still owns its place at the head.
      this.entries.delete(existing.id);
      this.entries.set(next.id, next);
      try {
        await this.persist();
      } catch (error) {
        this.entries.set(existing.id, existing);
        throw error;
      }
      await this.handlers.onAnnotationRetried?.(next, paseo);
      return { ok: true as const, entry: next };
    });
    if (updated.ok && updated.entry && updated.entry.deliveryState === "queued") {
      this.kick(agentId, paseo);
    }
    return updated;
  }

  async restoreFailedAnnotation(
    agentId: string,
    outboxId: string,
    paseo: Paseo,
  ): Promise<{
    readonly ok: boolean;
    readonly upserts?: ChatAnnotationEntry[];
    readonly deletes?: { readonly id: string; readonly deletedAt: number }[];
    readonly composerText?: string;
    readonly error?: string;
  }> {
    await this.ensureLoaded();
    return this.withAgentMutex(agentId, async () => {
      if (this.disposed) return { ok: false, error: "插件正在重载，请稍后重试" };
      const existing = this.entries.get(outboxId);
      if (!existing || existing.kind !== "annotation" || existing.agentId !== agentId) {
        return { ok: false, error: "未找到失败的批注发送记录" };
      }
      if (existing.deliveryState !== "failed") {
        return {
          ok: false,
          error:
            existing.deliveryState === "restored"
              ? "这批批注已经还原为草稿"
              : "只有确认未送达的批注才能还原为草稿",
        };
      }
      const nowMs = this.now();
      const restored: AnnotationOutboxEntry = {
        ...existing,
        revision: this.allocateRevision(),
        deliveryState: "restored",
        projectionState: "pending",
        updatedAtMs: nowMs,
      };
      this.entries.set(restored.id, restored);
      await this.persist();

      const applied = await this.handlers.onAnnotationRestored?.(restored, paseo);
      if (!this.disposed) {
        this.entries.set(restored.id, {
          ...restored,
          projectionState: "done",
          updatedAtMs: this.now(),
        });
        await this.persist().catch(() => {});
      }
      return {
        ok: true,
        upserts: applied?.upserts ?? [],
        deletes: applied?.deletes ?? [],
        ...(restored.mergedComposerText ? { composerText: restored.mergedComposerText } : {}),
      };
    });
  }

  async resolveUncertain(
    agentId: string,
    outboxId: string,
    action: "recheck" | "retry" | "abandon",
    paseo: Paseo,
  ): Promise<{
    readonly ok: boolean;
    readonly deliveryStatus?: "queued" | "delivering" | "delivered" | "failed" | "uncertain" | "abandoned";
    readonly error?: string;
  }> {
    await this.ensureLoaded();
    const outcome = await this.withAgentMutex(agentId, async () => {
      if (this.disposed) return { ok: false as const, error: "插件正在重载，请稍后重试" };
      const entry = this.entries.get(outboxId);
      if (!entry || entry.agentId !== agentId) {
        return { ok: false as const, error: "未找到对应的投递记录" };
      }
      if (entry.deliveryState !== "uncertain") {
        return {
          ok: true as const,
          deliveryStatus: entry.deliveryState === "restored" ? ("abandoned" as const) : entry.deliveryState,
        };
      }
      const handle = paseo.agents.ref(agentId);
      const receipt = await verifyMessageReceipt(handle, entry.messageId, entry.createdAtMs, {
        requireQueueForAbsence: true,
      });
      if (receipt.status === "present") {
        const delivered = await this.transitionAndProject(entry, {
          deliveryState: "delivered",
          deliveredAtMs: this.now(),
          deliveryError: undefined,
          deliveryFailedAt: undefined,
        }, paseo);
        return { ok: true as const, deliveryStatus: delivered.deliveryState as "delivered", shouldKick: true };
      }
      if (action === "recheck") {
        return { ok: true as const, deliveryStatus: "uncertain" as const };
      }
      if (action === "retry") {
        if (receipt.status !== "absent") {
          return {
            ok: false as const,
            deliveryStatus: "uncertain" as const,
            error: "暂时无法核实队列与时间线，暂不允许重发以免重复执行",
          };
        }
        const nowMs = this.now();
        const retried: OutboxEntry = {
          ...entry,
          messageId:
            entry.kind === "annotation"
              ? `ask-inbox-note-${nowMs.toString(36)}-${Math.random().toString(36).slice(2, 10)}`
              : entry.messageId,
          revision: this.allocateRevision(),
          deliveryState: "queued",
          projectionState: "pending",
          deliveryError: undefined,
          deliveryFailedAt: undefined,
          updatedAtMs: nowMs,
        };
        this.entries.set(retried.id, retried);
        await this.persist();
        if (retried.kind === "annotation") {
          await this.handlers.onAnnotationRetried?.(retried, paseo);
        }
        return { ok: true as const, deliveryStatus: "queued" as const, shouldKick: true };
      }
      // action === "abandon"
      const abandoned: OutboxEntry = {
        ...entry,
        revision: this.allocateRevision(),
        deliveryState: "abandoned",
        projectionState: "pending",
        deliveryError: "已手动放弃该未确认投递",
        deliveryFailedAt: new Date(this.now()).toISOString(),
        updatedAtMs: this.now(),
      };
      this.entries.set(abandoned.id, abandoned);
      await this.persist();
      await this.handlers.onAbandoned?.(abandoned, paseo);
      if (!this.disposed) {
        this.entries.set(abandoned.id, { ...abandoned, projectionState: "done", updatedAtMs: this.now() });
        await this.persist().catch(() => {});
      }
      return { ok: true as const, deliveryStatus: "abandoned" as const, shouldKick: true };
    });
    if ("shouldKick" in outcome && outcome.shouldKick) {
      this.kick(agentId, paseo);
    }
    return {
      ok: outcome.ok,
      ...("deliveryStatus" in outcome && outcome.deliveryStatus
        ? { deliveryStatus: outcome.deliveryStatus }
        : {}),
      ...("error" in outcome && outcome.error ? { error: outcome.error } : {}),
    };
  }

  kick(agentId: string, paseo?: Paseo): void {
    if (this.disposed) return;
    const api = paseo ?? this.servicePaseo;
    if (!api) return;
    if (this.activeWorkers.has(agentId)) return;
    const run = this.drainAgent(agentId, api).finally(() => {
      if (this.activeWorkers.get(agentId) === run) {
        this.activeWorkers.delete(agentId);
      }
      // If a new queued entry arrived right as the worker exited, restart cleanly.
      if (!this.disposed && this.hasDispatchableEntry(agentId)) {
        this.kick(agentId, api);
      }
    });
    this.activeWorkers.set(agentId, run);
  }

  private hasDispatchableEntry(agentId: string): boolean {
    const head = this.fifoHeadForAgent(agentId);
    return head?.deliveryState === "queued";
  }

  private fifoHeadForAgent(agentId: string): OutboxEntry | null {
    // Map insertion order survives updates and the persisted entries array. Wall time
    // can repeat or move backwards, and retries change an entry's revision.
    for (const entry of this.entries.values()) {
      if (entry.agentId === agentId && isActiveDeliveryState(entry.deliveryState)) return entry;
    }
    return null;
  }

  private async transitionAndProject(
    entry: OutboxEntry,
    patch: Partial<Pick<OutboxEntry, "deliveryState" | "deliveryError" | "deliveryFailedAt" | "deliveredAtMs" | "sentAtMs">>,
    paseo: Paseo,
  ): Promise<OutboxEntry> {
    const next: OutboxEntry = {
      ...entry,
      ...patch,
      revision: this.allocateRevision(),
      projectionState: "pending",
      updatedAtMs: this.now(),
    };
    this.entries.set(next.id, next);
    await this.persist();
    if (this.disposed) return next;
    await this.runProjection(next, paseo);
    if (!this.disposed) {
      const done: OutboxEntry = { ...next, projectionState: "done", updatedAtMs: this.now() };
      this.entries.set(done.id, done);
      await this.persist().catch(() => {});
      return done;
    }
    return next;
  }

  private async runProjection(entry: OutboxEntry, paseo: Paseo): Promise<void> {
    if (entry.deliveryState === "delivered") {
      await this.handlers.onDelivered(entry, paseo);
    } else if (entry.deliveryState === "failed") {
      await this.handlers.onFailed(entry, paseo);
    } else if (entry.deliveryState === "uncertain") {
      await this.handlers.onUncertain(entry, paseo);
    } else if (entry.deliveryState === "restored" && entry.kind === "annotation") {
      await this.handlers.onAnnotationRestored?.(entry, paseo);
    } else if (entry.deliveryState === "abandoned") {
      await this.handlers.onAbandoned?.(entry, paseo);
    }
  }

  private async drainAgent(agentId: string, paseo: Paseo): Promise<void> {
    await this.ensureLoaded();
    while (!this.disposed) {
      const head = await this.withAgentMutex(agentId, async () => {
        if (this.disposed) return null;
        return this.fifoHeadForAgent(agentId);
      });
      if (!head || head.deliveryState !== "queued") return;

      const handle = paseo.agents.ref(agentId);
      // Pre-send live check (never unarchive an archived session).
      let liveAgent: LiveAgent | null = null;
      try {
        const snap = await handle.refresh();
        liveAgent = snap?.agent ?? null;
      } catch (error) {
        const reason = classifyOutboxSendRejection(error, agentId);
        if (reason) {
          await this.transitionAndProject(
            head,
            {
              deliveryState: "failed",
              deliveryError: reason,
              deliveryFailedAt: new Date(this.now()).toISOString(),
            },
            paseo,
          );
          continue;
        }
        // Transient refresh error before send: mark uncertain so FIFO blocks until reconciled.
        await this.transitionAndProject(
          head,
          {
            deliveryState: "uncertain",
            deliveryError: "暂时无法核对会话状态，暂不自动重发",
          },
          paseo,
        );
        return;
      }

      if (this.disposed) return;

      if (!liveAgent || liveAgent.id !== agentId || liveAgent.archivedAt) {
        await this.transitionAndProject(
          head,
          {
            deliveryState: "failed",
            deliveryError: "会话已归档或不可用，未发送",
            deliveryFailedAt: new Date(this.now()).toISOString(),
          },
          paseo,
        );
        continue;
      }

      if (this.handlers.verifyBeforeDispatch) {
        const check = await this.handlers.verifyBeforeDispatch(head, liveAgent, paseo).catch(() => ({
          ok: true as const,
        }));
        if (this.disposed) return;
        if (!check.ok) {
          await this.transitionAndProject(
            head,
            {
              deliveryState: "failed",
              deliveryError: check.reason,
              deliveryFailedAt: new Date(this.now()).toISOString(),
            },
            paseo,
          );
          continue;
        }
      }

      // Persist `delivering` BEFORE calling handle.send so a crash mid-send never blindly replays.
      const delivering = await this.withAgentMutex(agentId, async () => {
        if (this.disposed) return null;
        const latest = this.entries.get(head.id);
        if (!latest || latest.deliveryState !== "queued") return null;
        const next: OutboxEntry = {
          ...latest,
          deliveryState: "delivering",
          sentAtMs: this.now(),
          updatedAtMs: this.now(),
        };
        this.entries.set(next.id, next);
        await this.persist();
        return next;
      });
      if (!delivering || this.disposed) return;

      try {
        await handle.send(delivering.outgoingText, {
          messageId: delivering.messageId,
          activeTurnBehavior: "queue",
        });
      } catch (error) {
        if (this.disposed) return;
        const reason = classifyOutboxSendRejection(error, agentId);
        const receipt = await verifyMessageReceipt(handle, delivering.messageId, delivering.createdAtMs, {
          requireQueueForAbsence: true,
        });
        if (this.disposed) return;
        if (receipt.status === "present") {
          await this.transitionAndProject(
            delivering,
            {
              deliveryState: "delivered",
              deliveredAtMs: this.now(),
              deliveryError: undefined,
              deliveryFailedAt: undefined,
            },
            paseo,
          );
          continue;
        }
        if (reason !== null && receipt.status === "absent") {
          await this.transitionAndProject(
            delivering,
            {
              deliveryState: "failed",
              deliveryError: reason,
              deliveryFailedAt: new Date(this.now()).toISOString(),
            },
            paseo,
          );
          continue;
        }
        await this.transitionAndProject(
          delivering,
          {
            deliveryState: "uncertain",
            deliveryError: "回执尚未确认，暂不自动重发",
          },
          paseo,
        );
        return;
      }

      if (this.disposed) return;
      await this.transitionAndProject(
        delivering,
        {
          deliveryState: "delivered",
          deliveredAtMs: this.now(),
          deliveryError: undefined,
          deliveryFailedAt: undefined,
        },
        paseo,
      );
    }
  }

  /**
   * Startup and periodic recovery: completes unfinished projections, checks `delivering` and
   * `uncertain` entries against queue+timeline (never blindly replaying `delivering`), and
   * resumes `queued` entries that never acquired send.
   */
  async recover(paseo: Paseo): Promise<void> {
    if (this.disposed) return;
    this.servicePaseo = paseo;
    await this.ensureLoaded();
    const agentIds = new Set<string>();
    for (const entry of this.entries.values()) {
      if (isBlockerEntry(entry)) agentIds.add(entry.agentId);
    }
    for (const agentId of agentIds) {
      if (this.disposed) return;
      await this.reconcileAgent(agentId, paseo);
    }
  }

  async reconcileAgent(agentId: string, paseo: Paseo): Promise<void> {
    if (this.disposed) return;
    await this.ensureLoaded();
    const snapshot = [...this.entries.values()]
      .filter((e) => e.agentId === agentId && isBlockerEntry(e));
    if (snapshot.length === 0) return;

    const handle = paseo.agents.ref(agentId);
    let shouldKick = false;

    for (const item of snapshot) {
      if (this.disposed) return;
      const current = this.entries.get(item.id);
      if (!current) continue;

      if (
        (current.deliveryState === "delivered" ||
          current.deliveryState === "failed" ||
          current.deliveryState === "restored" ||
          current.deliveryState === "abandoned") &&
        current.projectionState === "pending"
      ) {
        try {
          await this.runProjection(current, paseo);
          if (!this.disposed) {
            this.entries.set(current.id, {
              ...current,
              projectionState: "done",
              updatedAtMs: this.now(),
            });
            await this.persist().catch(() => {});
          }
        } catch (error) {
          console.warn("Ask Inbox outbox projection recovery deferred:", current.id, error);
        }
        continue;
      }

      if (current.deliveryState === "delivering") {
        // Active in-process worker owns this entry; only recover orphaned `delivering` from prior process.
        if (this.activeWorkers.has(agentId)) continue;
        const receipt = await verifyMessageReceipt(handle, current.messageId, current.createdAtMs, {
          requireQueueForAbsence: true,
        });
        if (this.disposed) return;
        if (receipt.status === "present") {
          await this.transitionAndProject(
            current,
            {
              deliveryState: "delivered",
              deliveredAtMs: this.now(),
              deliveryError: undefined,
              deliveryFailedAt: undefined,
            },
            paseo,
          );
          shouldKick = true;
        } else {
          // Never auto-replay a crashed `delivering` send (provider may have accepted without receipt).
          await this.transitionAndProject(
            current,
            {
              deliveryState: "uncertain",
              deliveryError: "插件重载期间投递状态未确认，暂不自动重发",
            },
            paseo,
          );
        }
        continue;
      }

      if (current.deliveryState === "uncertain") {
        const receipt = await verifyMessageReceipt(handle, current.messageId, current.createdAtMs);
        if (this.disposed) return;
        if (receipt.status === "present") {
          await this.transitionAndProject(
            current,
            {
              deliveryState: "delivered",
              deliveredAtMs: this.now(),
              deliveryError: undefined,
              deliveryFailedAt: undefined,
            },
            paseo,
          );
          shouldKick = true;
        } else if (current.projectionState === "pending") {
          await this.runProjection(current, paseo).catch(() => {});
          if (!this.disposed) {
            this.entries.set(current.id, {
              ...current,
              projectionState: "done",
              updatedAtMs: this.now(),
            });
            await this.persist().catch(() => {});
          }
        }
        continue;
      }

      if (current.deliveryState === "queued") {
        const receipt = await verifyMessageReceipt(handle, current.messageId, current.createdAtMs);
        if (this.disposed) return;
        if (receipt.status === "present") {
          await this.transitionAndProject(
            current,
            {
              deliveryState: "delivered",
              deliveredAtMs: this.now(),
              deliveryError: undefined,
              deliveryFailedAt: undefined,
            },
            paseo,
          );
        } else {
          shouldKick = true;
        }
      }
    }

    if (shouldKick && !this.disposed) {
      this.kick(agentId, paseo);
    }
  }

  /** Cancels undispatched queued entries on manual archive without unarchiving the session. */
  async onAgentArchived(agentId: string, paseo: Paseo): Promise<void> {
    if (this.disposed) return;
    await this.ensureLoaded();
    const queued = await this.withAgentMutex(agentId, async () => {
      return [...this.entries.values()].filter(
        (e) => e.agentId === agentId && e.deliveryState === "queued",
      );
    });
    for (const entry of queued) {
      if (this.disposed) return;
      const latest = this.entries.get(entry.id);
      if (!latest || latest.deliveryState !== "queued") continue;
      await this.transitionAndProject(
        latest,
        {
          deliveryState: "failed",
          deliveryError: "会话已归档，未发送",
          deliveryFailedAt: new Date(this.now()).toISOString(),
        },
        paseo,
      );
    }
  }

  /** Stops dispatching new work and awaits bounded disk flush without blocking on provider boots. */
  async dispose(): Promise<void> {
    this.disposed = true;
    await this.writeQueue.catch(() => {});
  }

  getEntryForTests(id: string): OutboxEntry | undefined {
    return this.entries.get(id);
  }

  listEntriesForTests(): OutboxEntry[] {
    return [...this.entries.values()];
  }
}
