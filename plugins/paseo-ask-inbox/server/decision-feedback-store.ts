import { appendFile, chmod, copyFile, mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";
import { cardOpenedAt, type AskCardData } from "../shared/ask-card";
import {
  DECISION_FEEDBACK_MAX_RECORDS,
  DECISION_FEEDBACK_RETENTION_MS,
  buildDecisionFeedbackKey,
  buildLegacyCardFeedbackKey,
  buildQuestionDecisionFeedbackKey,
  computeDecisionOutcomeStats,
  decisionEventSchema,
  decisionFeedbackRecordSchema,
  isDecisionHistoryKind,
  mergeQuestionFeedbackMaps,
  sanitizeFeedbackText,
  type DecisionEvent,
  type DecisionFeedbackRecord,
  type DecisionFeedbackValue,
  type QuestionFeedbackMap,
} from "../shared/decision-feedback";
import type { HistoryLedgerRecord } from "../shared/history";

const rawFeedbackFileSchema = z.object({
  version: z.literal(1),
  nextSeq: z.number().int().positive().optional(),
  records: z.record(z.string(), z.unknown()).default({}),
});

interface FeedbackDiskFile {
  version: 1;
  nextSeq: number;
  records: Record<string, DecisionFeedbackRecord>;
}

export interface ServerDecisionFeedbackStoreOptions {
  readonly feedbackPath?: string;
  readonly eventLogPath?: string;
  readonly now?: () => number;
  readonly retentionMs?: number;
  readonly maxRecords?: number;
}

export interface SetDecisionFeedbackInput {
  readonly agentId: string;
  readonly cardId?: string;
  readonly ledgerEntryId?: string;
  readonly openedAt?: string;
  readonly settledAt?: string;
  readonly feedback: DecisionFeedbackValue | null;
  readonly expectedVersion?: number;
  readonly opId: string;
}

export interface SetDecisionFeedbackResult {
  readonly ok: boolean;
  readonly conflict?: boolean;
  readonly retryable?: boolean;
  readonly key: string;
  readonly feedback: DecisionFeedbackValue | null;
  readonly version: number;
  readonly updatedAtMs: number;
  readonly record?: DecisionFeedbackRecord;
  readonly error?: string;
}

export interface SetQuestionFeedbackItemInput {
  readonly questionId: string;
  readonly questionIndex?: number;
  readonly questionTitle?: string;
  readonly chosenAnswer?: string;
  readonly feedback: DecisionFeedbackValue | null;
  readonly expectedVersion?: number;
  readonly opId: string;
}

export interface SetQuestionFeedbackBatchInput {
  readonly agentId: string;
  readonly cardId?: string;
  readonly ledgerEntryId?: string;
  readonly openedAt?: string;
  readonly settledAt?: string;
  readonly items: readonly SetQuestionFeedbackItemInput[];
}

export interface SetQuestionFeedbackItemResult {
  readonly ok: boolean;
  readonly conflict?: boolean;
  readonly key: string;
  readonly parentKey?: string;
  readonly questionId: string;
  readonly feedback: DecisionFeedbackValue | null;
  readonly version: number;
  readonly updatedAtMs: number;
  readonly record?: DecisionFeedbackRecord;
  readonly error?: string;
}

export interface SetQuestionFeedbackBatchResult {
  readonly ok: boolean;
  readonly conflict?: boolean;
  readonly retryable?: boolean;
  readonly results: readonly SetQuestionFeedbackItemResult[];
  readonly records: readonly DecisionFeedbackRecord[];
  readonly error?: string;
}

type FeedbackListener = (record: DecisionFeedbackRecord) => void;

function resolvePaseoHome(): string {
  const fromEnv = process.env.PASEO_HOME?.trim();
  return fromEnv || join(homedir(), ".paseo");
}

function defaultFeedbackPath(): string {
  return join(resolvePaseoHome(), "plugin-data", "paseo-ask-inbox", "decision-feedback.json");
}

function defaultEventLogPath(): string {
  return join(resolvePaseoHome(), "plugin-data", "paseo-ask-inbox", "decision-events.jsonl");
}

async function writeFileAtomic0600(filePath: string, content: string): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
  const handle = await open(tmpPath, "wx", 0o600);
  let closed = false;
  try {
    await handle.writeFile(content, "utf8");
    await handle.sync().catch(() => {});
    await handle.close();
    closed = true;
    await rename(tmpPath, filePath);
  } catch (error) {
    if (!closed) await handle.close().catch(() => {});
    await rm(tmpPath, { force: true }).catch(() => {});
    throw error;
  }
}

async function appendLine0600(filePath: string, line: string): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  await appendFile(filePath, `${line}\n`, { encoding: "utf8", mode: 0o600 });
  await chmod(filePath, 0o600).catch(() => {});
}

function isEnoent(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && (error as NodeJS.ErrnoException).code === "ENOENT");
}

function settledEventDedupeKey(params: {
  readonly key: string;
  readonly ledgerEntryId?: string | null;
  readonly action?: string | null;
  readonly openedAt?: string | null;
}): string {
  const base = params.ledgerEntryId?.trim() || `${params.key}|${params.action ?? ""}`;
  return `${base}|${params.openedAt?.trim() ?? ""}`;
}

function recordOpenedAtForHistory(record: Pick<HistoryLedgerRecord, "kind" | "openedAt" | "replyAtIso">): string | undefined {
  // Only structured and text questions are scoped by opening timestamp; native/permission requests use unique requestId.
  if (record.kind === "native-question" || record.kind === "permission") {
    return undefined;
  }
  if (record.openedAt && record.openedAt.trim()) return record.openedAt.trim();
  if (record.kind === "structured-question" && record.replyAtIso && record.replyAtIso.trim()) {
    return record.replyAtIso.trim();
  }
  return undefined;
}

export class ServerDecisionFeedbackStore {
  private readonly feedbackPath: string;
  private readonly eventLogPath: string;
  private readonly now: () => number;
  private readonly retentionMs: number;
  private readonly maxRecords: number;

  private readonly records = new Map<string, DecisionFeedbackRecord>();
  private readonly settledEventKeys = new Set<string>();
  private readonly listeners = new Set<FeedbackListener>();
  private nextSeq = 1;
  private loaded = false;
  private needsLeadingNewline = false;
  private loadPromise: Promise<void> | null = null;
  private queue: Promise<void> = Promise.resolve();
  private disposed = false;

  constructor(options: ServerDecisionFeedbackStoreOptions = {}) {
    this.feedbackPath = options.feedbackPath ?? defaultFeedbackPath();
    this.eventLogPath = options.eventLogPath ?? defaultEventLogPath();
    this.now = options.now ?? Date.now;
    this.retentionMs = options.retentionMs ?? DECISION_FEEDBACK_RETENTION_MS;
    this.maxRecords = options.maxRecords ?? DECISION_FEEDBACK_MAX_RECORDS;
  }

  private serialize<T>(work: () => Promise<T>): Promise<T> {
    if (this.disposed) return Promise.reject(new Error("Feedback store is closing. Retry on the replacement worker."));
    const run = this.queue.then(work, work);
    this.queue = run.then(
      () => {},
      () => {},
    );
    return run;
  }

  private async appendEventLine(line: string): Promise<void> {
    const payload = this.needsLeadingNewline ? `\n${line}` : line;
    try {
      await appendLine0600(this.eventLogPath, payload);
      this.needsLeadingNewline = false;
    } catch (error) {
      // A partial write may have left an unterminated line; force a leading newline on the next append.
      this.needsLeadingNewline = true;
      throw error;
    }
  }

  private async ensureLoaded(): Promise<void> {
    if (this.loaded) return;
    if (this.loadPromise) return this.loadPromise;
    this.loadPromise = (async () => {
      const nowMs = this.now();
      const cutoff = nowMs - this.retentionMs;
      const loadedRecords = new Map<string, DecisionFeedbackRecord>();
      const loadedSettledKeys = new Set<string>();
      let persistedNextSeq = 1;
      let maxLogSeq = 0;
      let feedbackCorrupt = false;
      let feedbackMissing = false;

      try {
        const rawText = await readFile(this.feedbackPath, "utf8");
        try {
          const parsed = rawFeedbackFileSchema.safeParse(JSON.parse(rawText));
          if (!parsed.success) {
            feedbackCorrupt = true;
          } else {
            if (parsed.data.nextSeq && parsed.data.nextSeq > persistedNextSeq) {
              persistedNextSeq = parsed.data.nextSeq;
            }
            for (const rawRecord of Object.values(parsed.data.records)) {
              const valid = decisionFeedbackRecordSchema.safeParse(rawRecord);
              if (!valid.success) continue;
              if (valid.data.updatedAtMs < cutoff) continue;
              loadedRecords.set(valid.data.key, valid.data);
            }
          }
        } catch {
          feedbackCorrupt = true;
        }
      } catch (error) {
        if (isEnoent(error)) {
          feedbackMissing = true;
        } else {
          this.loadPromise = null;
          throw error;
        }
      }

      let prunedAny = false;
      let needsNewlineFix = false;
      const keptLines: string[] = [];
      const feedbackWalEvents: DecisionEvent[] = [];
      let logExisted = false;
      try {
        const rawLog = await readFile(this.eventLogPath, "utf8");
        logExisted = true;
        needsNewlineFix = rawLog.length > 0 && !rawLog.endsWith("\n");
        for (const line of rawLog.split(/\r?\n/)) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          try {
            const parsedEvent = decisionEventSchema.safeParse(JSON.parse(trimmed));
            if (!parsedEvent.success) {
              prunedAny = true;
              continue;
            }
            const ev = parsedEvent.data;
            if (ev.seq > maxLogSeq) maxLogSeq = ev.seq;
            if (ev.tsMs < cutoff) {
              prunedAny = true;
              continue;
            }
            keptLines.push(JSON.stringify(ev));
            if (ev.eventType === "decision_feedback") {
              feedbackWalEvents.push(ev);
            } else if (ev.eventType === "decision_settled") {
              loadedSettledKeys.add(
                settledEventDedupeKey({
                  key: ev.key,
                  ledgerEntryId: ev.ledgerEntryId,
                  action: ev.action,
                  openedAt: ev.openedAt,
                }),
              );
            }
          } catch {
            prunedAny = true;
          }
        }
      } catch (error) {
        if (!isEnoent(error)) {
          this.loadPromise = null;
          throw error;
        }
      }

      // Uniformly replay committed events whenever the snapshot is missing, corrupt, or behind the log.
      let replayedFromLog = false;
      if (feedbackWalEvents.length > 0) {
        feedbackWalEvents.sort((a, b) => a.seq - b.seq);
        for (const ev of feedbackWalEvents) {
          if (
            ev.eventType !== "decision_feedback" ||
            ev.feedbackVersion === undefined ||
            ev.decisionFeedback === undefined
          ) {
            continue;
          }
          const prev = loadedRecords.get(ev.key);
          if (prev && prev.version >= ev.feedbackVersion) continue;
          const rebuilt: DecisionFeedbackRecord = {
            key: ev.key,
            ...(ev.parentKey ? { parentKey: ev.parentKey } : {}),
            agentId: ev.agentId,
            ...(ev.cardId ? { cardId: ev.cardId } : {}),
            ...(ev.ledgerEntryId ? { ledgerEntryId: ev.ledgerEntryId } : {}),
            ...(ev.openedAt ? { openedAt: ev.openedAt } : {}),
            ...(ev.settledAt ? { settledAt: ev.settledAt } : {}),
            ...(ev.questionId ? { questionId: ev.questionId } : {}),
            ...(ev.questionIndex !== undefined ? { questionIndex: ev.questionIndex } : {}),
            ...(ev.questionTitle ? { questionTitle: ev.questionTitle } : {}),
            ...(ev.chosenAnswer ? { chosenAnswer: ev.chosenAnswer } : {}),
            feedback: ev.decisionFeedback,
            version: ev.feedbackVersion,
            updatedAtMs: ev.tsMs,
            ...(ev.lastOpId ? { lastOpId: ev.lastOpId } : {}),
          };
          const validRebuilt = decisionFeedbackRecordSchema.safeParse(rebuilt);
          if (validRebuilt.success) {
            loadedRecords.set(validRebuilt.data.key, validRebuilt.data);
            replayedFromLog = true;
          }
        }
      }

      this.records.clear();
      for (const [k, v] of loadedRecords) this.records.set(k, v);
      this.pruneRecordsMap(this.records, nowMs);
      this.settledEventKeys.clear();
      for (const k of loadedSettledKeys) this.settledEventKeys.add(k);
      this.nextSeq = Math.max(persistedNextSeq, maxLogSeq + 1);

      const needsSnapshotWrite =
        feedbackCorrupt ||
        replayedFromLog ||
        (logExisted && (prunedAny || needsNewlineFix));

      // Keep loadPromise active and loaded=false until compaction finishes so concurrent writers
      // wait instead of being clobbered by pre-write watermark/log atomic renames.
      if (!this.disposed && needsSnapshotWrite) {
        const watermarkPayload: FeedbackDiskFile = {
          version: 1,
          nextSeq: this.nextSeq,
          records: Object.fromEntries(this.records.entries()),
        };
        let watermarkSaved = false;
        try {
          // Keep the recovery signal on disk until the replacement is durable, even across restarts.
          if (feedbackCorrupt && !feedbackMissing) {
            await copyFile(this.feedbackPath, `${this.feedbackPath}.corrupt-${nowMs}`);
          }
          await writeFileAtomic0600(this.feedbackPath, JSON.stringify(watermarkPayload));
          watermarkSaved = true;
        } catch {
          watermarkSaved = false;
        }
        // Only compact/prune the event log after the watermark (including nextSeq) is durably persisted.
        if (logExisted && (prunedAny || needsNewlineFix)) {
          if (watermarkSaved) {
            const body = keptLines.length > 0 ? `${keptLines.join("\n")}\n` : "";
            try {
              await writeFileAtomic0600(this.eventLogPath, body);
              this.needsLeadingNewline = false;
            } catch {
              if (needsNewlineFix) this.needsLeadingNewline = true;
            }
          } else if (needsNewlineFix) {
            this.needsLeadingNewline = true;
          }
        }
      } else if (needsNewlineFix) {
        this.needsLeadingNewline = true;
      }

      this.loaded = true;
      this.loadPromise = null;
    })();
    return this.loadPromise;
  }

  private pruneRecordsMap(target: Map<string, DecisionFeedbackRecord>, nowMs: number): void {
    const cutoff = nowMs - this.retentionMs;
    for (const [key, rec] of Array.from(target.entries())) {
      if (rec.updatedAtMs < cutoff) {
        target.delete(key);
      }
    }
    if (target.size > this.maxRecords) {
      const ordered = Array.from(target.values()).sort(
        (a, b) => b.updatedAtMs - a.updatedAtMs || a.key.localeCompare(b.key),
      );
      const keep = new Set(ordered.slice(0, this.maxRecords).map((rec) => rec.key));
      for (const key of Array.from(target.keys())) {
        if (!keep.has(key)) target.delete(key);
      }
    }
  }

  private lookupSync(params: {
    readonly agentId: string;
    readonly cardId?: string | null;
    readonly ledgerEntryId?: string | null;
    readonly openedAt?: string | null;
  }): DecisionFeedbackRecord | undefined {
    const primaryKey = buildDecisionFeedbackKey(params);
    if (primaryKey) {
      const exact = this.records.get(primaryKey);
      if (exact && !exact.questionId) return exact;
    }
    // Only match a legacy openedAt-less key when the lookup itself has no distinct openedAt,
    // so reopening a card with a fresh openedAt never inherits stale feedback.
    if (params.cardId && (!params.openedAt || !params.openedAt.trim())) {
      const legacy = this.records.get(buildLegacyCardFeedbackKey(params.agentId, params.cardId));
      if (legacy && !legacy.questionId) return legacy;
    }
    if (params.ledgerEntryId) {
      const byEntry = this.records.get(`entry:${params.agentId.trim()}:${params.ledgerEntryId.trim()}`);
      if (byEntry && !byEntry.questionId) {
        if (!params.openedAt || !byEntry.openedAt || byEntry.openedAt === params.openedAt) {
          return byEntry;
        }
      }
    }
    return undefined;
  }

  private lookupQuestionMapSync(params: {
    readonly agentId: string;
    readonly cardId?: string | null;
    readonly ledgerEntryId?: string | null;
    readonly openedAt?: string | null;
  }): QuestionFeedbackMap | undefined {
    const agentId = params.agentId.trim();
    if (!agentId) return undefined;
    const cardId = typeof params.cardId === "string" ? params.cardId.trim() : "";
    const openedAt = typeof params.openedAt === "string" ? params.openedAt.trim() : "";
    const ledgerEntryId = typeof params.ledgerEntryId === "string" ? params.ledgerEntryId.trim() : "";
    const primaryParent = buildDecisionFeedbackKey(params);
    const entryParent = ledgerEntryId ? `entry:${agentId}:${ledgerEntryId}` : null;
    const result: Record<string, { feedback: DecisionFeedbackValue | null; version: number }> = {};

    for (const rec of this.records.values()) {
      if (!rec.questionId || rec.agentId !== agentId) continue;
      const matchesCard = Boolean(
        cardId &&
          rec.cardId === cardId &&
          (openedAt ? rec.openedAt === openedAt : !rec.openedAt),
      );
      const matchesEntry = Boolean(
        entryParent &&
          (rec.parentKey === entryParent || rec.ledgerEntryId === ledgerEntryId) &&
          (!openedAt || !rec.openedAt || rec.openedAt === openedAt),
      );
      const matchesParent = Boolean(primaryParent && rec.parentKey === primaryParent);
      if (!matchesParent && !matchesCard && !matchesEntry) continue;
      const prev = result[rec.questionId];
      if (!prev || rec.version > prev.version) {
        result[rec.questionId] = { feedback: rec.feedback, version: rec.version };
      }
    }

    return Object.keys(result).length > 0 ? result : undefined;
  }

  async listAll(): Promise<DecisionFeedbackRecord[]> {
    await this.ensureLoaded();
    return Array.from(this.records.values()).sort(
      (a, b) => b.updatedAtMs - a.updatedAtMs || a.key.localeCompare(b.key),
    );
  }

  subscribe(listener: FeedbackListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notify(record: DecisionFeedbackRecord): void {
    for (const listener of this.listeners) {
      try {
        listener(record);
      } catch {
      }
    }
  }

  async overlayHistory(record: HistoryLedgerRecord): Promise<HistoryLedgerRecord> {
    await this.ensureLoaded();
    return this.overlayHistorySync(record);
  }

  overlayHistorySync(record: HistoryLedgerRecord): HistoryLedgerRecord {
    const openedAt = recordOpenedAtForHistory(record);
    const stored = this.lookupSync({
      agentId: record.agentId,
      cardId: record.cardId,
      ledgerEntryId: record.id,
      openedAt,
    });
    const storedQuestions = this.lookupQuestionMapSync({
      agentId: record.agentId,
      cardId: record.cardId,
      ledgerEntryId: record.id,
      openedAt,
    });
    const mergedQuestions = mergeQuestionFeedbackMaps(record.questionFeedback, storedQuestions);
    const incomingVersion = record.decisionFeedbackVersion ?? -1;
    const applyCardLevel = Boolean(stored && stored.version >= incomingVersion);
    if (!applyCardLevel && !mergedQuestions) return record;
    return {
      ...record,
      ...(openedAt ? { openedAt } : {}),
      ...(applyCardLevel && stored
        ? {
            decisionFeedback: stored.feedback,
            decisionFeedbackVersion: stored.version,
          }
        : {}),
      ...(mergedQuestions ? { questionFeedback: mergedQuestions } : {}),
    };
  }

  async overlayCard(agentId: string, card: AskCardData): Promise<AskCardData> {
    await this.ensureLoaded();
    return this.overlayCardSync(agentId, card);
  }

  overlayCardSync(agentId: string, card: AskCardData): AskCardData {
    const openedAt = cardOpenedAt(card);
    const stored = this.lookupSync({
      agentId,
      cardId: card.cardId,
      openedAt,
    });
    const storedQuestions = this.lookupQuestionMapSync({
      agentId,
      cardId: card.cardId,
      openedAt,
    });
    const mergedQuestions = mergeQuestionFeedbackMaps(card.questionFeedback, storedQuestions);
    const incomingVersion = card.decisionFeedbackVersion ?? -1;
    const applyCardLevel = Boolean(stored && stored.version >= incomingVersion);
    if (!applyCardLevel && !mergedQuestions) return card;
    return {
      ...card,
      ...(applyCardLevel && stored
        ? {
            decisionFeedback: stored.feedback,
            decisionFeedbackVersion: stored.version,
          }
        : {}),
      ...(mergedQuestions ? { questionFeedback: mergedQuestions } : {}),
    };
  }

  async setFeedback(input: SetDecisionFeedbackInput): Promise<SetDecisionFeedbackResult> {
    return this.serialize(async () => {
      try {
        await this.ensureLoaded();
      } catch (error) {
        return {
          ok: false,
          retryable: true,
          key: "",
          feedback: null,
          version: 0,
          updatedAtMs: 0,
          error: error instanceof Error ? error.message : "Failed to load decision feedback store",
        };
      }
      const key = buildDecisionFeedbackKey(input);
      if (!key) {
        return {
          ok: false,
          key: "",
          feedback: null,
          version: 0,
          updatedAtMs: 0,
          error: "Missing decision target identifier",
        };
      }

      const existing = this.records.get(key);
      if (existing?.lastOpId && existing.lastOpId === input.opId) {
        return {
          ok: true,
          key: existing.key,
          feedback: existing.feedback,
          version: existing.version,
          updatedAtMs: existing.updatedAtMs,
          record: existing,
        };
      }

      const currentVersion = existing?.version ?? 0;
      const clearingExpiredRecord =
        !existing &&
        input.feedback === null &&
        input.expectedVersion !== undefined &&
        input.expectedVersion > 0;
      if (
        !clearingExpiredRecord &&
        input.expectedVersion !== undefined &&
        input.expectedVersion !== currentVersion
      ) {
        return {
          ok: false,
          conflict: true,
          key: existing?.key ?? key,
          feedback: existing?.feedback ?? null,
          version: currentVersion,
          updatedAtMs: existing?.updatedAtMs ?? 0,
          ...(existing ? { record: existing } : {}),
          error: "Decision feedback version conflict",
        };
      }

      const nowMs = this.now();
      const nextVersion = clearingExpiredRecord
        ? (input.expectedVersion ?? 0) + 1
        : currentVersion + 1;
      const candidate: DecisionFeedbackRecord = {
        key,
        agentId: input.agentId.trim(),
        ...(input.cardId?.trim()
          ? { cardId: input.cardId.trim() }
          : existing?.cardId
            ? { cardId: existing.cardId }
            : {}),
        ...(input.ledgerEntryId?.trim()
          ? { ledgerEntryId: input.ledgerEntryId.trim() }
          : existing?.ledgerEntryId
            ? { ledgerEntryId: existing.ledgerEntryId }
            : {}),
        ...(input.openedAt?.trim()
          ? { openedAt: input.openedAt.trim() }
          : existing?.openedAt
            ? { openedAt: existing.openedAt }
            : {}),
        ...(input.settledAt?.trim()
          ? { settledAt: input.settledAt.trim() }
          : existing?.settledAt
            ? { settledAt: existing.settledAt }
            : {}),
        feedback: input.feedback,
        version: nextVersion,
        updatedAtMs: nowMs,
        lastOpId: input.opId,
      };
      const parsedRecord = decisionFeedbackRecordSchema.safeParse(candidate);
      if (!parsedRecord.success) {
        return {
          ok: false,
          key,
          feedback: existing?.feedback ?? null,
          version: currentVersion,
          updatedAtMs: existing?.updatedAtMs ?? 0,
          error: "Decision feedback record failed validation",
        };
      }
      const nextRecord = parsedRecord.data;

      // Stage candidate state off-line so concurrent readers never observe uncommitted writes.
      const nextRecords = new Map(this.records);
      nextRecords.set(key, nextRecord);
      this.pruneRecordsMap(nextRecords, nowMs);

      const eventSeq = this.nextSeq;
      const nextSeqAfter = eventSeq + 1;
      const diskPayload: FeedbackDiskFile = {
        version: 1,
        nextSeq: nextSeqAfter,
        records: Object.fromEntries(nextRecords.entries()),
      };
      const event: DecisionEvent = {
        seq: eventSeq,
        tsMs: nowMs,
        eventType: "decision_feedback",
        key: nextRecord.key,
        agentId: nextRecord.agentId,
        ...(nextRecord.cardId ? { cardId: nextRecord.cardId } : {}),
        ...(nextRecord.ledgerEntryId ? { ledgerEntryId: nextRecord.ledgerEntryId } : {}),
        ...(nextRecord.openedAt ? { openedAt: nextRecord.openedAt } : {}),
        ...(nextRecord.settledAt ? { settledAt: nextRecord.settledAt } : {}),
        decisionFeedback: nextRecord.feedback,
        feedbackVersion: nextRecord.version,
        ...(nextRecord.lastOpId ? { lastOpId: nextRecord.lastOpId } : {}),
      };

      try {
        // Single authoritative commit point: atomic JSON rename first, so failed writes never emit ghost events.
        await writeFileAtomic0600(this.feedbackPath, JSON.stringify(diskPayload));
        this.nextSeq = nextSeqAfter;
      } catch (error) {
        return {
          ok: false,
          retryable: true,
          key: existing?.key ?? key,
          feedback: existing?.feedback ?? null,
          version: currentVersion,
          updatedAtMs: existing?.updatedAtMs ?? 0,
          error: error instanceof Error ? error.message : "Failed to persist decision feedback",
        };
      }

      try {
        await this.appendEventLine(JSON.stringify(event));
      } catch (error) {
        console.warn("Ask Inbox committed decision feedback snapshot but could not append event log:", error);
      }

      // Publish committed state to memory and subscribers ONLY after durable commit succeeds.
      this.records.clear();
      for (const [k, v] of nextRecords) this.records.set(k, v);
      if (!this.disposed) {
        this.notify(nextRecord);
      }
      return {
        ok: true,
        key: nextRecord.key,
        feedback: nextRecord.feedback,
        version: nextRecord.version,
        updatedAtMs: nextRecord.updatedAtMs,
        record: nextRecord,
      };
    });
  }

  async setFeedbackBatch(input: SetQuestionFeedbackBatchInput): Promise<SetQuestionFeedbackBatchResult> {
    return this.serialize(async () => {
      try {
        await this.ensureLoaded();
      } catch (error) {
        return {
          ok: false,
          retryable: true,
          results: [],
          records: [],
          error: error instanceof Error ? error.message : "Failed to load decision feedback store",
        };
      }
      const parentKey = buildDecisionFeedbackKey(input);
      if (!parentKey || input.items.length === 0) {
        return {
          ok: false,
          results: [],
          records: [],
          error: "Missing decision target identifier or question items",
        };
      }

      const seenQuestionIds = new Set<string>();
      for (const item of input.items) {
        const qId = item.questionId.trim();
        if (!qId || seenQuestionIds.has(qId)) {
          return {
            ok: false,
            results: [],
            records: [],
            error: "Duplicate or empty questionId in batch",
          };
        }
        seenQuestionIds.add(qId);
      }

      const nowMs = this.now();
      const nextRecords = new Map(this.records);
      const changedRecords: DecisionFeedbackRecord[] = [];
      const itemResults: SetQuestionFeedbackItemResult[] = [];
      let hadConflict = false;

      for (const item of input.items) {
        const questionId = item.questionId.trim();
        const key = buildQuestionDecisionFeedbackKey({
          agentId: input.agentId,
          cardId: input.cardId,
          ledgerEntryId: input.ledgerEntryId,
          openedAt: input.openedAt,
          questionId,
        });
        if (!key) {
          return {
            ok: false,
            results: [],
            records: [],
            error: `Invalid question target key for ${questionId}`,
          };
        }

        const existing = nextRecords.get(key);
        if (existing?.lastOpId && existing.lastOpId === item.opId) {
          itemResults.push({
            ok: true,
            key: existing.key,
            parentKey: existing.parentKey ?? parentKey,
            questionId,
            feedback: existing.feedback,
            version: existing.version,
            updatedAtMs: existing.updatedAtMs,
            record: existing,
          });
          continue;
        }

        const currentVersion = existing?.version ?? 0;
        const clearingExpiredRecord =
          !existing &&
          item.feedback === null &&
          item.expectedVersion !== undefined &&
          item.expectedVersion > 0;
        if (
          !clearingExpiredRecord &&
          item.expectedVersion !== undefined &&
          item.expectedVersion !== currentVersion
        ) {
          hadConflict = true;
          itemResults.push({
            ok: false,
            conflict: true,
            key: existing?.key ?? key,
            parentKey: existing?.parentKey ?? parentKey,
            questionId,
            feedback: existing?.feedback ?? null,
            version: currentVersion,
            updatedAtMs: existing?.updatedAtMs ?? 0,
            ...(existing ? { record: existing } : {}),
            error: "Decision feedback version conflict",
          });
          continue;
        }

        const nextVersion = clearingExpiredRecord
          ? (item.expectedVersion ?? 0) + 1
          : currentVersion + 1;
        const cleanTitle = sanitizeFeedbackText(item.questionTitle, 240);
        const cleanAnswer = sanitizeFeedbackText(item.chosenAnswer, 240);
        const candidate: DecisionFeedbackRecord = {
          key,
          parentKey,
          agentId: input.agentId.trim(),
          ...(input.cardId?.trim()
            ? { cardId: input.cardId.trim() }
            : existing?.cardId
              ? { cardId: existing.cardId }
              : {}),
          ...(input.ledgerEntryId?.trim()
            ? { ledgerEntryId: input.ledgerEntryId.trim() }
            : existing?.ledgerEntryId
              ? { ledgerEntryId: existing.ledgerEntryId }
              : {}),
          ...(input.openedAt?.trim()
            ? { openedAt: input.openedAt.trim() }
            : existing?.openedAt
              ? { openedAt: existing.openedAt }
              : {}),
          ...(input.settledAt?.trim()
            ? { settledAt: input.settledAt.trim() }
            : existing?.settledAt
              ? { settledAt: existing.settledAt }
              : {}),
          questionId,
          ...(item.questionIndex !== undefined
            ? { questionIndex: item.questionIndex }
            : existing?.questionIndex !== undefined
              ? { questionIndex: existing.questionIndex }
              : {}),
          ...(cleanTitle
            ? { questionTitle: cleanTitle }
            : existing?.questionTitle
              ? { questionTitle: existing.questionTitle }
              : {}),
          ...(cleanAnswer
            ? { chosenAnswer: cleanAnswer }
            : existing?.chosenAnswer
              ? { chosenAnswer: existing.chosenAnswer }
              : {}),
          feedback: item.feedback,
          version: nextVersion,
          updatedAtMs: nowMs,
          lastOpId: item.opId,
        };
        const parsedRecord = decisionFeedbackRecordSchema.safeParse(candidate);
        if (!parsedRecord.success) {
          return {
            ok: false,
            results: [],
            records: [],
            error: `Question feedback record failed validation for ${questionId}`,
          };
        }
        const nextRecord = parsedRecord.data;
        nextRecords.set(key, nextRecord);
        changedRecords.push(nextRecord);
        itemResults.push({
          ok: true,
          key: nextRecord.key,
          parentKey: nextRecord.parentKey ?? parentKey,
          questionId,
          feedback: nextRecord.feedback,
          version: nextRecord.version,
          updatedAtMs: nextRecord.updatedAtMs,
          record: nextRecord,
        });
      }

      if (hadConflict) {
        return {
          ok: false,
          conflict: true,
          results: itemResults,
          records: [],
          error: "Decision feedback version conflict",
        };
      }

      if (changedRecords.length === 0) {
        return {
          ok: true,
          results: itemResults,
          records: [],
        };
      }

      this.pruneRecordsMap(nextRecords, nowMs);
      const baseSeq = this.nextSeq;
      const nextSeqAfter = baseSeq + changedRecords.length;
      const diskPayload: FeedbackDiskFile = {
        version: 1,
        nextSeq: nextSeqAfter,
        records: Object.fromEntries(nextRecords.entries()),
      };
      const events: DecisionEvent[] = changedRecords.map((rec, idx) => ({
        seq: baseSeq + idx,
        tsMs: rec.updatedAtMs,
        eventType: "decision_feedback",
        key: rec.key,
        ...(rec.parentKey ? { parentKey: rec.parentKey } : {}),
        agentId: rec.agentId,
        ...(rec.cardId ? { cardId: rec.cardId } : {}),
        ...(rec.ledgerEntryId ? { ledgerEntryId: rec.ledgerEntryId } : {}),
        ...(rec.openedAt ? { openedAt: rec.openedAt } : {}),
        ...(rec.settledAt ? { settledAt: rec.settledAt } : {}),
        ...(rec.questionId ? { questionId: rec.questionId } : {}),
        ...(rec.questionIndex !== undefined ? { questionIndex: rec.questionIndex } : {}),
        ...(rec.questionTitle ? { questionTitle: rec.questionTitle } : {}),
        ...(rec.chosenAnswer ? { chosenAnswer: rec.chosenAnswer } : {}),
        decisionFeedback: rec.feedback,
        feedbackVersion: rec.version,
        ...(rec.lastOpId ? { lastOpId: rec.lastOpId } : {}),
      }));

      try {
        await writeFileAtomic0600(this.feedbackPath, JSON.stringify(diskPayload));
        this.nextSeq = nextSeqAfter;
      } catch (error) {
        return {
          ok: false,
          retryable: true,
          results: [],
          records: [],
          error: error instanceof Error ? error.message : "Failed to persist question feedback",
        };
      }

      try {
        await this.appendEventLine(events.map((ev) => JSON.stringify(ev)).join("\n"));
      } catch (error) {
        console.warn("Ask Inbox committed question feedback snapshot but could not append event log:", error);
      }

      this.records.clear();
      for (const [k, v] of nextRecords) this.records.set(k, v);
      if (!this.disposed) {
        for (const rec of changedRecords) {
          this.notify(rec);
        }
      }

      return {
        ok: true,
        results: itemResults,
        records: changedRecords,
      };
    });
  }

  async recordDecisionSettled(record: HistoryLedgerRecord): Promise<void> {
    if (!isDecisionHistoryKind(record.kind)) return;
    const eventKind = record.kind;
    return this.serialize(async () => {
      try {
        await this.ensureLoaded();
      } catch (error) {
        console.warn("Ask Inbox could not load decision feedback store before recording event:", error);
        return;
      }
      const openedAt = recordOpenedAtForHistory(record);
      const key = buildDecisionFeedbackKey({
        agentId: record.agentId,
        cardId: record.cardId,
        ledgerEntryId: record.id,
        openedAt,
      });
      if (!key) return;
      const settledAt =
        record.handledAtMs > 0 ? new Date(record.handledAtMs).toISOString() : new Date(this.now()).toISOString();
      const dedupeKey = settledEventDedupeKey({
        key,
        ledgerEntryId: record.id,
        action: record.action,
        openedAt,
      });
      if (this.settledEventKeys.has(dedupeKey)) return;

      const overlaid = this.overlayHistorySync(record);
      const stats = computeDecisionOutcomeStats(overlaid.questions, overlaid.answers, overlaid.action);
      const event: DecisionEvent = {
        seq: this.nextSeq,
        tsMs: overlaid.handledAtMs > 0 ? overlaid.handledAtMs : this.now(),
        eventType: "decision_settled",
        key,
        agentId: overlaid.agentId,
        ...(overlaid.cardId ? { cardId: overlaid.cardId } : {}),
        ledgerEntryId: overlaid.id,
        ...(openedAt ? { openedAt } : {}),
        settledAt,
        kind: eventKind,
        action: overlaid.action,
        isBot: overlaid.isBot,
        scheduleId: overlaid.scheduleId,
        projectKey: overlaid.projectKey,
        summary: overlaid.summary.slice(0, 240),
        questionCount: stats.questionCount,
        allRecommended: stats.allRecommended,
        hasCustomText: stats.hasCustomText,
        nonRecommendedCount: stats.nonRecommendedCount,
        ...(overlaid.decisionFeedback !== undefined
          ? { decisionFeedback: overlaid.decisionFeedback }
          : {}),
        ...(overlaid.decisionFeedbackVersion !== undefined
          ? { feedbackVersion: overlaid.decisionFeedbackVersion }
          : {}),
      };
      try {
        await this.appendEventLine(JSON.stringify(event));
        this.nextSeq += 1;
        this.settledEventKeys.add(dedupeKey);
      } catch (error) {
        console.warn("Ask Inbox could not append decision event log:", error);
      }
    });
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.listeners.clear();
    await Promise.all([
      this.loadPromise?.catch(() => {}),
      this.queue,
    ]);
  }
}
