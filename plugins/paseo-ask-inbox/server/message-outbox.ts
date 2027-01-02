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
import { questionDraftPayloadSchema, type QuestionDraftPayload } from "../shared/drafts";
import { historyQuestionAnswerSchema } from "../shared/history";
import { askCardSpinOffTopicSchema, type AskCardSpinOffTopic } from "../shared/spin-off";
import type { HistoryQuestionAnswer } from "../shared/types";
import { dedupeAnswerDisplayPrefixes } from "../shared/question-prefix";
import { classifySendRejection } from "./send-rejection";

type Paseo = PluginHandlerContext["paseo"];
type AgentHandle = ReturnType<Paseo["agents"]["ref"]>;
type LiveAgent = NonNullable<Awaited<ReturnType<AgentHandle["refresh"]>>>["agent"];

const OUTBOX_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const OUTBOX_MAX_TERMINAL_ENTRIES = 300;
const TIMELINE_SCAN_LIMIT = 128;
// Must strictly exceed the maximum formatted size of 200 legal annotations (8k note + 4k quote) + 64k composer.
const OUTBOX_MAX_OUTGOING_TEXT_CHARS = 3_000_000;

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
  outgoingText: z.string().min(1).max(OUTBOX_MAX_OUTGOING_TEXT_CHARS),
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
  dispatchSpinOff: z.boolean().optional(),
  spinOffTopic: askCardSpinOffTopicSchema.optional(),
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

const outboxFileEnvelopeSchema = z.object({
  version: z.literal(1),
  nextRevision: z.number().int().nonnegative().default(1),
  entries: z.array(z.unknown()).default([]),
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
  readonly verifyUncertainProjection?: (entry: OutboxEntry, paseo: Paseo) => Promise<boolean>;
  readonly onCorruptQuarantine?: () => void;
  readonly onAnnotationRetried?: (entry: AnnotationOutboxEntry, paseo: Paseo) => Promise<void>;
  readonly onTextQuestionRetried?: (entry: TextQuestionOutboxEntry, paseo: Paseo) => Promise<void> | void;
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

export const classifyOutboxSendRejection = classifySendRejection;

function isPrunableTerminalEntry(entry: OutboxEntry): boolean {
  if (entry.projectionState !== "done") return false;
  if (entry.deliveryState === "delivered" || entry.deliveryState === "restored") return true;
  // Abandoned annotations stay recoverable in AnnotationList until retried or restored.
  if (entry.deliveryState === "abandoned") return entry.kind !== "annotation";
  return false;
}

function logicalTargetKey(entry: OutboxEntry): string | null {
  if (entry.kind === "structured-card") {
    return `card:${entry.agentId}:${entry.cardId}:${entry.openedAt}`;
  }
  if (entry.kind === "text-question") {
    return `text:${entry.agentId}:${entry.fingerprint}`;
  }
  return null;
}

function collectSupersededFailedIds(entries: Iterable<OutboxEntry>): Set<string> {
  const list = Array.isArray(entries) ? entries : [...entries];
  const maxDeliveredRev = new Map<string, number>();
  for (const entry of list) {
    if (entry.deliveryState !== "delivered") continue;
    const key = logicalTargetKey(entry);
    if (!key) continue;
    const prev = maxDeliveredRev.get(key) ?? -1;
    if (entry.revision > prev) maxDeliveredRev.set(key, entry.revision);
  }
  const superseded = new Set<string>();
  for (const entry of list) {
    if (entry.deliveryState !== "failed" || entry.projectionState !== "done") continue;
    const key = logicalTargetKey(entry);
    if (!key) continue;
    const deliveredRev = maxDeliveredRev.get(key);
    if (deliveredRev !== undefined && deliveredRev > entry.revision) {
      superseded.add(entry.id);
    }
  }
  return superseded;
}

function awaitsReceipt(state: OutboxDeliveryState): boolean {
  return state === "delivering" || state === "uncertain";
}

function isActiveDeliveryState(state: OutboxDeliveryState): boolean {
  return state === "queued" || awaitsReceipt(state);
}

function isBlockerEntry(entry: OutboxEntry, supersededFailed?: ReadonlySet<string>): boolean {
  if (isActiveDeliveryState(entry.deliveryState) || entry.projectionState === "pending") {
    return true;
  }
  if (entry.deliveryState === "failed") {
    // Structured-card and text-question failures project back into the inbox immediately; once
    // projectionState is "done", open inbox items protect active questions while superseded or
    // stale failures must not permanently block IdleArchive.
    return entry.kind === "annotation" && !supersededFailed?.has(entry.id);
  }
  return false;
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
  private readonly activeProjections = new Map<string, Promise<void>>();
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

  async ensureLoaded(): Promise<void> {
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
        const envelope = outboxFileEnvelopeSchema.parse(JSON.parse(raw));
        this.nextRevision = Math.max(1, envelope.nextRevision);
        const validEntries: OutboxEntry[] = [];
        let corruptEntries = 0;
        for (const rawEntry of envelope.entries) {
          const parsedEntry = outboxEntrySchema.safeParse(rawEntry);
          if (parsedEntry.success) {
            validEntries.push(parsedEntry.data);
          } else {
            corruptEntries += 1;
            console.error("Ask Inbox skipped an unreadable message-outbox entry", parsedEntry.error);
          }
        }
        // Older files can put requeued annotations ahead of a send still awaiting its
        // receipt. Restore those blockers first, preserving order within each group.
        validEntries.sort((a, b) => Number(awaitsReceipt(b.deliveryState)) - Number(awaitsReceipt(a.deliveryState)));
        for (const entry of validEntries) {
          this.entries.set(entry.id, entry);
          if (entry.revision >= this.nextRevision) {
            this.nextRevision = entry.revision + 1;
          }
        }
        if (corruptEntries > 0) {
          // Keep healthy entries recoverable while failing archive guards closed and preserving a backup.
          this.unreadable = true;
          await writeAtomicDurable(`${this.filePath}.corrupt-${this.now()}`, raw).catch(() => {});
          this.handlers.onCorruptQuarantine?.();
        } else {
          this.unreadable = false;
        }
      } catch (error) {
        this.unreadable = true;
        await rename(this.filePath, `${this.filePath}.corrupt-${this.now()}`).catch(() => {});
        console.error("Ask Inbox set aside an unreadable message-outbox file", error);
        this.handlers.onCorruptQuarantine?.();
      }
      this.loaded = true;
      this.loadPromise = null;
    })();
    return this.loadPromise;
  }

  private pruneDoneTerminalEntries(): void {
    const cutoff = this.now() - OUTBOX_RETENTION_MS;
    const supersededFailed = collectSupersededFailedIds(this.entries.values());
    for (const id of supersededFailed) {
      this.entries.delete(id);
    }
    const terminal: OutboxEntry[] = [];
    for (const entry of this.entries.values()) {
      if (isPrunableTerminalEntry(entry)) {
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

  async hasActiveForCard(agentId: string, cardId: string): Promise<boolean> {
    await this.ensureLoaded();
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

  private findActiveCardEntryLocked(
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

  async findActiveCardEntry(
    agentId: string,
    cardId: string,
    openedAt: string,
  ): Promise<StructuredCardOutboxEntry | null> {
    await this.ensureLoaded();
    return this.findActiveCardEntryLocked(agentId, cardId, openedAt);
  }

  async hasActiveForTextQuestion(agentId: string, fingerprint: string): Promise<boolean> {
    await this.ensureLoaded();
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
    readonly status: "failed" | "uncertain";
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
      if (!latest || entry.revision > latest.revision) {
        latest = entry;
      }
    }
    if (!latest) return null;
    if (latest.deliveryState === "uncertain") {
      return {
        status: "uncertain",
        error: latest.deliveryError || "回执尚未确认，暂不自动重发",
        failedAt: latest.deliveryFailedAt ?? new Date(latest.updatedAtMs).toISOString(),
        attemptId: latest.id,
        revision: latest.revision,
      };
    }
    if (
      (latest.deliveryState === "failed" || latest.deliveryState === "abandoned") &&
      latest.deliveryError &&
      latest.deliveryFailedAt
    ) {
      return {
        status: "failed",
        error: latest.deliveryError,
        failedAt: latest.deliveryFailedAt,
        attemptId: latest.id,
        revision: latest.revision,
      };
    }
    return null;
  }

  listUncertainTextQuestions(): TextQuestionOutboxEntry[] {
    const result: TextQuestionOutboxEntry[] = [];
    for (const entry of this.entries.values()) {
      if (entry.kind === "text-question" && entry.deliveryState === "uncertain") {
        result.push(entry);
      }
    }
    return result;
  }

  hasPendingProjections(): boolean {
    for (const entry of this.entries.values()) {
      if (entry.projectionState === "pending") return true;
    }
    return false;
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
    const supersededFailed = collectSupersededFailedIds(this.entries.values());
    const ids = new Set<string>();
    for (const entry of this.entries.values()) {
      if (isBlockerEntry(entry, supersededFailed)) ids.add(entry.agentId);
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
    readonly dispatchSpinOff?: boolean;
    readonly spinOffTopic?: AskCardSpinOffTopic;
    readonly settledAt: string;
  }): Promise<{ readonly entry: StructuredCardOutboxEntry; readonly deduplicated: boolean }> {
    await this.ensureLoaded();
    return this.withAgentMutex(params.agentId, async () => {
      if (this.disposed) throw new Error("插件正在重载，请稍后重试");
      this.assertNotArchiving(params.workspaceId);

      const existing = this.findActiveCardEntryLocked(params.agentId, params.cardId, params.openedAt);
      if (existing) {
        if (existing.deliveryState === "uncertain") {
          throw new Error("ASK_INBOX_RECEIPT_UNKNOWN 回复回执尚未确认，请先核对、重发或退回修改");
        }
        if (
          dedupeAnswerDisplayPrefixes(existing.answerText) ===
            dedupeAnswerDisplayPrefixes(params.answerText) &&
          Boolean(existing.dispatchSpinOff) === Boolean(params.dispatchSpinOff)
        ) {
          return { entry: existing, deduplicated: true };
        }
        throw new Error("ASK_INBOX_SEND_REJECTED 已有另一份回复正在投递，请稍候");
      }

      const nowMs = this.now();
      const entry: StructuredCardOutboxEntry = outboxEntrySchema.parse({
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
        ...(params.dispatchSpinOff ? { dispatchSpinOff: true } : {}),
        ...(params.spinOffTopic ? { spinOffTopic: params.spinOffTopic } : {}),
        settledAt: params.settledAt,
      }) as StructuredCardOutboxEntry;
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
        if (existing.id === params.messageId || existing.messageId === params.messageId) {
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
      // Prevent cross-session storage collisions when two different agents submit the same messageId.
      let entryId = params.messageId;
      while (this.entries.has(entryId)) {
        entryId = createOutboxId("outbox-note", nowMs);
      }
      const entry: AnnotationOutboxEntry = outboxEntrySchema.parse({
        kind: "annotation",
        id: entryId,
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
      }) as AnnotationOutboxEntry;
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
          if (existing.deliveryState === "uncertain") {
            throw new Error("ASK_INBOX_RECEIPT_UNKNOWN 该回复回执尚未确认，请先核对、重发或退回修改");
          }
          if (existing.answerText.trim() === params.answerText.trim()) {
            return { entry: existing, deduplicated: true };
          }
          throw new Error("ASK_INBOX_SEND_REJECTED 已有另一份回复正在投递，请稍候");
        }
      }

      const nowMs = this.now();
      const entry: TextQuestionOutboxEntry = outboxEntrySchema.parse({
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
      }) as TextQuestionOutboxEntry;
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
    const initial = await this.withAgentMutex(agentId, async () => {
      if (this.disposed) return { kind: "done" as const, res: { ok: false as const, error: "插件正在重载，请稍后重试" } };
      const existing = this.entries.get(outboxId);
      if (!existing || existing.kind !== "annotation" || existing.agentId !== agentId) {
        return { kind: "done" as const, res: { ok: false as const, error: "未找到失败的批注发送记录" } };
      }
      if (existing.deliveryState !== "failed" && existing.deliveryState !== "abandoned") {
        return {
          kind: "done" as const,
          res: {
            ok: existing.deliveryState === "queued" || existing.deliveryState === "delivering",
            entry: existing,
            ...(existing.deliveryState === "delivered"
              ? { error: "这批批注已经送达" }
              : existing.deliveryState === "restored"
                ? { error: "这批批注已还原为草稿" }
                : existing.deliveryState === "uncertain"
                  ? { error: "请先核对该批注的投递状态" }
                  : {}),
          },
        };
      }
      this.assertNotArchiving(existing.workspaceId);
      return { kind: "proceed" as const, entry: existing };
    });
    if (initial.kind === "done") return initial.res;

    const candidate = initial.entry;
    // An abandoned send came from an unverified receipt; verify absence on host before assigning a new messageId.
    if (candidate.deliveryState === "abandoned") {
      const handle = paseo.agents.ref(agentId);
      const receipt = await verifyMessageReceipt(handle, candidate.messageId, candidate.createdAtMs, {
        requireQueueForAbsence: true,
      });
      if (receipt.status === "present") {
        const delivered = await this.transitionAndProjectIfUnchanged(
          candidate,
          {
            deliveryState: "delivered",
            deliveredAtMs: this.now(),
            deliveryError: undefined,
            deliveryFailedAt: undefined,
          },
          paseo,
        );
        if (delivered && delivered.kind === "annotation") {
          this.kick(agentId, paseo);
          return { ok: true, entry: delivered };
        }
        const latest = await this.withAgentMutex(agentId, async () => this.entries.get(outboxId));
        if (latest && latest.kind === "annotation") {
          return {
            ok: latest.deliveryState === "delivered" || latest.deliveryState === "queued" || latest.deliveryState === "delivering",
            entry: latest,
          };
        }
        return { ok: false, error: "未找到失败的批注发送记录" };
      }
      if (receipt.status !== "absent") {
        return {
          ok: false,
          entry: candidate,
          error: "暂时无法核实队列与时间线，暂不允许重发以免重复执行",
        };
      }
    }

    const updated = await this.withAgentMutex(agentId, async () => {
      if (this.disposed) return { ok: false as const, error: "插件正在重载，请稍后重试" };
      const existing = this.entries.get(outboxId);
      if (!existing || existing.kind !== "annotation" || existing.agentId !== agentId) {
        return { ok: false as const, error: "未找到失败的批注发送记录" };
      }
      if (existing.revision !== candidate.revision) {
        return {
          ok: existing.deliveryState === "queued" || existing.deliveryState === "delivering" || existing.deliveryState === "delivered",
          entry: existing,
          ...(existing.deliveryState === "restored" ? { error: "这批批注已还原为草稿" } : {}),
        };
      }
      this.assertNotArchiving(existing.workspaceId);
      const nowMs = this.now();
      const next: AnnotationOutboxEntry = {
        ...existing,
        // Use a fresh Paseo wire messageId after verified absence to avoid stale rejected keys.
        messageId: `ask-inbox-note-${nowMs.toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
        revision: this.allocateRevision(),
        deliveryState: "queued",
        projectionState: "pending",
        deliveryError: undefined,
        deliveryFailedAt: undefined,
        updatedAtMs: nowMs,
      };
      // A definite rejection or abandoned attempt left the active queue; its new send joins the tail.
      this.entries.delete(existing.id);
      this.entries.set(next.id, next);
      try {
        await this.persist();
      } catch (error) {
        this.entries.set(existing.id, existing);
        throw error;
      }
      return { ok: true as const, entry: next, shouldProjectRetry: true as const };
    });
    if (updated.ok && "shouldProjectRetry" in updated && updated.shouldProjectRetry) {
      await this.handlers.onAnnotationRetried?.(updated.entry, paseo);
      this.kick(agentId, paseo);
    }
    return {
      ok: updated.ok,
      ...("entry" in updated && updated.entry ? { entry: updated.entry } : {}),
      ...("error" in updated && updated.error ? { error: updated.error } : {}),
    };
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
    let projectionDone!: () => void;
    const projectionGate = new Promise<void>((resolve) => {
      projectionDone = resolve;
    });
    const claimed = await this.withAgentMutex(agentId, async () => {
      if (this.disposed) return { ok: false as const, error: "插件正在重载，请稍后重试" };
      const existing = this.entries.get(outboxId);
      if (!existing || existing.kind !== "annotation" || existing.agentId !== agentId) {
        return { ok: false as const, error: "未找到失败的批注发送记录" };
      }
      if (existing.deliveryState !== "failed" && existing.deliveryState !== "abandoned") {
        return {
          ok: false as const,
          error:
            existing.deliveryState === "restored"
              ? "这批批注已经还原为草稿"
              : "只有确认未送达或已放弃的批注才能还原为草稿",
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
      try {
        await this.persist();
      } catch (error) {
        this.entries.set(existing.id, existing);
        throw error;
      }
      this.activeProjections.set(restored.id, projectionGate);
      return { ok: true as const, restored };
    });

    if (!claimed.ok) {
      projectionDone();
      return { ok: false, error: claimed.error };
    }

    const { restored } = claimed;
    try {
      const applied = await this.handlers.onAnnotationRestored?.(restored, paseo);
      await this.withAgentMutex(agentId, async () => {
        if (this.disposed) return;
        const latest = this.entries.get(restored.id);
        if (latest && latest.revision === restored.revision) {
          this.entries.set(restored.id, {
            ...latest,
            projectionState: "done",
            updatedAtMs: this.now(),
          });
          await this.persist().catch(() => {});
        }
      });
      return {
        ok: true,
        upserts: applied?.upserts ?? [],
        deletes: applied?.deletes ?? [],
        ...(restored.mergedComposerText ? { composerText: restored.mergedComposerText } : {}),
      };
    } finally {
      if (this.activeProjections.get(restored.id) === projectionGate) {
        this.activeProjections.delete(restored.id);
      }
      projectionDone();
    }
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
    const initial = await this.withAgentMutex(agentId, async () => {
      if (this.disposed) return { kind: "done" as const, res: { ok: false as const, error: "插件正在重载，请稍后重试" } };
      const entry = this.entries.get(outboxId);
      if (!entry || entry.agentId !== agentId) {
        return { kind: "done" as const, res: { ok: false as const, error: "未找到对应的投递记录" } };
      }
      if (entry.deliveryState !== "uncertain") {
        return {
          kind: "done" as const,
          res: {
            ok: true as const,
            deliveryStatus: entry.deliveryState === "restored" ? ("abandoned" as const) : entry.deliveryState,
          },
        };
      }
      return { kind: "proceed" as const, entry };
    });
    if (initial.kind === "done") return initial.res;

    const entry = initial.entry;
    // Perform host receipt lookup strictly outside withAgentMutex to avoid blocking fast enqueues or inverting lock order.
    const handle = paseo.agents.ref(agentId);
    const receipt = await verifyMessageReceipt(handle, entry.messageId, entry.createdAtMs, {
      requireQueueForAbsence: true,
    });
    if (this.disposed) {
      return { ok: false, error: "插件正在重载，请稍后重试" };
    }

    if (receipt.status === "present") {
      const delivered = await this.transitionAndProjectIfUnchanged(
        entry,
        {
          deliveryState: "delivered",
          deliveredAtMs: this.now(),
          deliveryError: undefined,
          deliveryFailedAt: undefined,
        },
        paseo,
      );
      if (delivered) {
        this.kick(agentId, paseo);
        return { ok: true, deliveryStatus: "delivered" };
      }
      const latest = await this.withAgentMutex(agentId, async () => this.entries.get(outboxId));
      if (!latest) return { ok: false, error: "未找到对应的投递记录" };
      return {
        ok: true,
        deliveryStatus: latest.deliveryState === "restored" ? "abandoned" : latest.deliveryState,
      };
    }

    if (action === "recheck") {
      return { ok: true, deliveryStatus: "uncertain" };
    }

    if (action === "retry") {
      if (receipt.status !== "absent") {
        return {
          ok: false,
          deliveryStatus: "uncertain",
          error: "暂时无法核实队列与时间线，暂不允许重发以免重复执行",
        };
      }
      const retryCommit = await this.withAgentMutex(agentId, async () => {
        if (this.disposed) return { kind: "done" as const, res: { ok: false as const, error: "插件正在重载，请稍后重试" } };
        const latest = this.entries.get(outboxId);
        if (!latest || latest.agentId !== agentId) {
          return { kind: "done" as const, res: { ok: false as const, error: "未找到对应的投递记录" } };
        }
        if (latest.revision !== entry.revision || latest.deliveryState !== "uncertain") {
          return {
            kind: "done" as const,
            res: {
              ok: true as const,
              deliveryStatus: latest.deliveryState === "restored" ? ("abandoned" as const) : latest.deliveryState,
            },
          };
        }
        const nowMs = this.now();
        const retried: OutboxEntry = {
          ...latest,
          messageId:
            latest.kind === "annotation"
              ? `ask-inbox-note-${nowMs.toString(36)}-${Math.random().toString(36).slice(2, 10)}`
              : latest.messageId,
          revision: this.allocateRevision(),
          deliveryState: "queued",
          projectionState: "pending",
          deliveryError: undefined,
          deliveryFailedAt: undefined,
          updatedAtMs: nowMs,
        };
        this.entries.set(retried.id, retried);
        try {
          await this.persist();
        } catch (error) {
          this.entries.set(latest.id, latest);
          throw error;
        }
        return { kind: "retried" as const, retried };
      });
      if (retryCommit.kind === "done") return retryCommit.res;
      if (retryCommit.retried.kind === "annotation") {
        await this.handlers.onAnnotationRetried?.(retryCommit.retried, paseo);
      } else if (retryCommit.retried.kind === "text-question") {
        await this.handlers.onTextQuestionRetried?.(retryCommit.retried, paseo);
      }
      this.kick(agentId, paseo);
      return { ok: true, deliveryStatus: "queued" };
    }

    // action === "abandon": commit under mutex and project outside mutex to prevent lock-order inversion with card-state.
    const abandoned = await this.transitionAndProjectIfUnchanged(
      entry,
      {
        deliveryState: "abandoned",
        deliveryError: "已手动放弃该未确认投递",
        deliveryFailedAt: new Date(this.now()).toISOString(),
      },
      paseo,
    );
    if (abandoned) {
      this.kick(agentId, paseo);
      return { ok: true, deliveryStatus: "abandoned" };
    }
    const latest = await this.withAgentMutex(agentId, async () => this.entries.get(outboxId));
    if (!latest) return { ok: false, error: "未找到对应的投递记录" };
    return {
      ok: true,
      deliveryStatus: latest.deliveryState === "restored" ? "abandoned" : latest.deliveryState,
    };
  }

  kick(agentId: string, paseo?: Paseo): void {
    if (this.disposed) return;
    // Detached background drains MUST prefer persistent servicePaseo over caller-scoped ctx.paseo.
    const api = this.servicePaseo ?? paseo;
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

  /**
   * Commits a transition only if `entry` still has the exact `revision` and `deliveryState`
   * observed before async I/O, then runs its projection outside the mutex while guarded against
   * concurrent duplicate projections.
   */
  private async transitionAndProjectIfUnchanged(
    expected: OutboxEntry,
    patch: Partial<Pick<OutboxEntry, "deliveryState" | "deliveryError" | "deliveryFailedAt" | "deliveredAtMs" | "sentAtMs">>,
    paseo: Paseo,
    extraGuard?: () => boolean,
  ): Promise<OutboxEntry | null> {
    let projectionDone!: () => void;
    const projectionGate = new Promise<void>((resolve) => {
      projectionDone = resolve;
    });
    const next = await this.withAgentMutex(expected.agentId, async () => {
      if (this.disposed) return null;
      if (extraGuard && !extraGuard()) return null;
      const latest = this.entries.get(expected.id);
      if (
        !latest ||
        latest.revision !== expected.revision ||
        latest.deliveryState !== expected.deliveryState
      ) {
        return null;
      }
      const committed: OutboxEntry = {
        ...latest,
        ...patch,
        revision: this.allocateRevision(),
        projectionState: "pending",
        updatedAtMs: this.now(),
      };
      this.entries.set(committed.id, committed);
      try {
        await this.persist();
      } catch (error) {
        this.entries.set(latest.id, latest);
        throw error;
      }
      this.activeProjections.set(committed.id, projectionGate);
      return committed;
    });

    if (!next) {
      projectionDone();
      return null;
    }

    try {
      if (this.disposed) return next;
      await this.runProjection(next, paseo);
      return await this.withAgentMutex(next.agentId, async () => {
        if (this.disposed) return next;
        const latest = this.entries.get(next.id);
        if (!latest || latest.revision !== next.revision) return latest ?? next;
        const done: OutboxEntry = { ...latest, projectionState: "done", updatedAtMs: this.now() };
        this.entries.set(done.id, done);
        await this.persist().catch(() => {});
        return done;
      });
    } catch (error) {
      // Keep projectionState: "pending" when projection fails so recovery retries cleanly.
      console.warn("Ask Inbox outbox projection deferred after error:", next.id, error);
      return next;
    } finally {
      if (this.activeProjections.get(next.id) === projectionGate) {
        this.activeProjections.delete(next.id);
      }
      projectionDone();
    }
  }

  private async completePendingProjection(
    agentId: string,
    entryId: string,
    paseo: Paseo,
    options: { readonly allowUncertain?: boolean } = {},
  ): Promise<void> {
    let projectionDone!: () => void;
    const projectionGate = new Promise<void>((resolve) => {
      projectionDone = resolve;
    });
    const claim = await this.withAgentMutex(agentId, async () => {
      if (this.disposed) return { kind: "skip" as const };
      const inFlight = this.activeProjections.get(entryId);
      if (inFlight) return { kind: "await" as const, promise: inFlight };
      const latest = this.entries.get(entryId);
      if (!latest || latest.projectionState !== "pending") return { kind: "skip" as const };
      const eligible =
        latest.deliveryState === "delivered" ||
        latest.deliveryState === "failed" ||
        latest.deliveryState === "restored" ||
        latest.deliveryState === "abandoned" ||
        (options.allowUncertain === true && latest.deliveryState === "uncertain");
      if (!eligible) return { kind: "skip" as const };
      this.activeProjections.set(latest.id, projectionGate);
      return { kind: "run" as const, entry: latest };
    });

    if (claim.kind === "skip") {
      projectionDone();
      return;
    }
    if (claim.kind === "await") {
      projectionDone();
      await claim.promise;
      return;
    }

    const target = claim.entry;
    try {
      await this.runProjection(target, paseo);
      await this.withAgentMutex(agentId, async () => {
        if (this.disposed) return;
        const latest = this.entries.get(target.id);
        if (!latest || latest.revision !== target.revision) return;
        this.entries.set(latest.id, {
          ...latest,
          projectionState: "done",
          updatedAtMs: this.now(),
        });
        await this.persist().catch(() => {});
      });
    } finally {
      if (this.activeProjections.get(target.id) === projectionGate) {
        this.activeProjections.delete(target.id);
      }
      projectionDone();
    }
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
        // `handle.send()` has NOT been attempted yet, so any pre-send refresh error is a
        // definite non-delivery (never an ambiguous `uncertain` receipt).
        const reason = classifyOutboxSendRejection(error, agentId) ?? "发送前无法核对会话状态，请重试";
        await this.transitionAndProjectIfUnchanged(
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

      if (this.disposed) return;

      if (!liveAgent || liveAgent.id !== agentId || liveAgent.archivedAt) {
        await this.transitionAndProjectIfUnchanged(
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
          await this.transitionAndProjectIfUnchanged(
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
        if (!latest || latest.revision !== head.revision || latest.deliveryState !== "queued") {
          return null;
        }
        const next: OutboxEntry = {
          ...latest,
          revision: this.allocateRevision(),
          deliveryState: "delivering",
          sentAtMs: this.now(),
          updatedAtMs: this.now(),
        };
        this.entries.set(next.id, next);
        try {
          await this.persist();
        } catch (error) {
          this.entries.set(latest.id, latest);
          throw error;
        }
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
          await this.transitionAndProjectIfUnchanged(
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
          await this.transitionAndProjectIfUnchanged(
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
        await this.transitionAndProjectIfUnchanged(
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
      await this.transitionAndProjectIfUnchanged(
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
    const supersededFailed = collectSupersededFailedIds(this.entries.values());
    const agentIds = new Set<string>();
    for (const entry of this.entries.values()) {
      if (isBlockerEntry(entry, supersededFailed)) agentIds.add(entry.agentId);
    }
    for (const agentId of agentIds) {
      if (this.disposed) return;
      await this.reconcileAgent(agentId, paseo);
    }
  }

  async reconcileAgent(agentId: string, paseo: Paseo): Promise<void> {
    if (this.disposed) return;
    await this.ensureLoaded();
    const candidateIds = await this.withAgentMutex(agentId, async () => {
      const supersededFailed = collectSupersededFailedIds(this.entries.values());
      return [...this.entries.values()]
        .filter((e) => e.agentId === agentId && isBlockerEntry(e, supersededFailed))
        .map((e) => e.id);
    });
    if (candidateIds.length === 0) return;

    const handle = paseo.agents.ref(agentId);
    let shouldKick = false;

    for (const itemId of candidateIds) {
      if (this.disposed) return;
      const current = await this.withAgentMutex(agentId, async () => this.entries.get(itemId));
      if (!current) continue;

      if (
        (current.deliveryState === "delivered" ||
          current.deliveryState === "failed" ||
          current.deliveryState === "restored" ||
          current.deliveryState === "abandoned") &&
        current.projectionState === "pending"
      ) {
        try {
          await this.completePendingProjection(agentId, current.id, paseo);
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
          const moved = await this.transitionAndProjectIfUnchanged(
            current,
            {
              deliveryState: "delivered",
              deliveredAtMs: this.now(),
              deliveryError: undefined,
              deliveryFailedAt: undefined,
            },
            paseo,
            () => !this.activeWorkers.has(agentId),
          );
          if (moved) shouldKick = true;
        } else {
          // Never auto-replay a crashed `delivering` send (provider may have accepted without receipt).
          await this.transitionAndProjectIfUnchanged(
            current,
            {
              deliveryState: "uncertain",
              deliveryError: "插件重载期间投递状态未确认，暂不自动重发",
            },
            paseo,
            () => !this.activeWorkers.has(agentId),
          );
        }
        continue;
      }

      if (current.deliveryState === "uncertain") {
        const receipt = await verifyMessageReceipt(handle, current.messageId, current.createdAtMs);
        if (this.disposed) return;
        if (receipt.status === "present") {
          const moved = await this.transitionAndProjectIfUnchanged(
            current,
            {
              deliveryState: "delivered",
              deliveredAtMs: this.now(),
              deliveryError: undefined,
              deliveryFailedAt: undefined,
            },
            paseo,
          );
          if (moved) shouldKick = true;
        } else {
          // Repair missing uncertain projections even on upgraded pre-fix `uncertain/done` records.
          if (
            current.projectionState === "done" &&
            this.handlers.verifyUncertainProjection
          ) {
            const intact = await this.handlers
              .verifyUncertainProjection(current, paseo)
              .catch(() => true);
            if (!intact && !this.disposed) {
              await this.withAgentMutex(agentId, async () => {
                const latest = this.entries.get(current.id);
                if (
                  latest &&
                  latest.revision === current.revision &&
                  latest.deliveryState === "uncertain" &&
                  latest.projectionState === "done"
                ) {
                  this.entries.set(latest.id, {
                    ...latest,
                    projectionState: "pending",
                    updatedAtMs: this.now(),
                  });
                  await this.persist().catch(() => {});
                }
              });
            }
          }
          await this.completePendingProjection(agentId, current.id, paseo, {
            allowUncertain: true,
          }).catch((error) => {
            console.warn("Ask Inbox outbox uncertain projection deferred:", current.id, error);
          });
        }
        continue;
      }

      if (current.deliveryState === "queued") {
        const receipt = await verifyMessageReceipt(handle, current.messageId, current.createdAtMs);
        if (this.disposed) return;
        if (receipt.status === "present") {
          const moved = await this.transitionAndProjectIfUnchanged(
            current,
            {
              deliveryState: "delivered",
              deliveredAtMs: this.now(),
              deliveryError: undefined,
              deliveryFailedAt: undefined,
            },
            paseo,
          );
          if (moved) shouldKick = true;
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
      await this.transitionAndProjectIfUnchanged(
        entry,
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
