import { appendFile, chmod, mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";
import { cardOpenedAt, type AskCardData } from "../shared/ask-card";
import {
  DECISION_FEEDBACK_MAX_RECORDS,
  DECISION_FEEDBACK_RETENTION_MS,
  buildDecisionFeedbackKey,
  buildLegacyCardFeedbackKey,
  computeDecisionOutcomeStats,
  decisionEventSchema,
  decisionFeedbackRecordSchema,
  isDecisionHistoryKind,
  type DecisionEvent,
  type DecisionFeedbackRecord,
  type DecisionFeedbackValue,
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
  readonly key: string;
  readonly feedback: DecisionFeedbackValue | null;
  readonly version: number;
  readonly updatedAtMs: number;
  readonly record?: DecisionFeedbackRecord;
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
  private pendingCorruptRecovery = false;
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
        if (feedbackCorrupt) {
          this.pendingCorruptRecovery = true;
          await rename(this.feedbackPath, `${this.feedbackPath}.corrupt-${nowMs}`).catch(() => {});
        }
      } catch (error) {
        if (!isEnoent(error)) {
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

      const recoverFromWal = feedbackCorrupt || this.pendingCorruptRecovery;
      if (recoverFromWal && feedbackWalEvents.length > 0) {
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
          if (prev && prev.version > ev.feedbackVersion) continue;
          loadedRecords.set(ev.key, {
            key: ev.key,
            agentId: ev.agentId,
            ...(ev.cardId ? { cardId: ev.cardId } : {}),
            ...(ev.ledgerEntryId ? { ledgerEntryId: ev.ledgerEntryId } : {}),
            ...(ev.openedAt ? { openedAt: ev.openedAt } : {}),
            ...(ev.settledAt ? { settledAt: ev.settledAt } : {}),
            feedback: ev.decisionFeedback,
            version: ev.feedbackVersion,
            updatedAtMs: ev.tsMs,
          });
        }
      }

      this.records.clear();
      for (const [k, v] of loadedRecords) this.records.set(k, v);
      this.pruneRecordsMap(this.records, nowMs);
      this.settledEventKeys.clear();
      for (const k of loadedSettledKeys) this.settledEventKeys.add(k);
      this.nextSeq = Math.max(persistedNextSeq, maxLogSeq + 1);

      // Keep loadPromise active and loaded=false until compaction finishes so concurrent writers
      // wait instead of being clobbered by pre-write watermark/log atomic renames.
      if (!this.disposed && (recoverFromWal || (logExisted && (prunedAny || needsNewlineFix)))) {
        const watermarkPayload: FeedbackDiskFile = {
          version: 1,
          nextSeq: this.nextSeq,
          records: Object.fromEntries(this.records.entries()),
        };
        let watermarkSaved = false;
        try {
          await writeFileAtomic0600(this.feedbackPath, JSON.stringify(watermarkPayload));
          watermarkSaved = true;
          this.pendingCorruptRecovery = false;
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
      if (exact) return exact;
    }
    // Only match a legacy openedAt-less key when the lookup itself has no distinct openedAt,
    // so reopening a card with a fresh openedAt never inherits stale feedback.
    if (params.cardId && (!params.openedAt || !params.openedAt.trim())) {
      const legacy = this.records.get(buildLegacyCardFeedbackKey(params.agentId, params.cardId));
      if (legacy) return legacy;
    }
    if (params.ledgerEntryId) {
      const byEntry = this.records.get(`entry:${params.agentId.trim()}:${params.ledgerEntryId.trim()}`);
      if (byEntry) return byEntry;
    }
    return undefined;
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
    if (!stored) return record;
    const incomingVersion = record.decisionFeedbackVersion ?? -1;
    if (stored.version < incomingVersion) return record;
    return {
      ...record,
      ...(openedAt ? { openedAt } : {}),
      decisionFeedback: stored.feedback,
      decisionFeedbackVersion: stored.version,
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
    if (!stored) return card;
    const incomingVersion = card.decisionFeedbackVersion ?? -1;
    if (stored.version < incomingVersion) return card;
    return {
      ...card,
      decisionFeedback: stored.feedback,
      decisionFeedbackVersion: stored.version,
    };
  }

  async setFeedback(input: SetDecisionFeedbackInput): Promise<SetDecisionFeedbackResult> {
    return this.serialize(async () => {
      try {
        await this.ensureLoaded();
      } catch (error) {
        return {
          ok: false,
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

      let existing = this.records.get(key);
      // Migrate a legacy openedAt-less record once when first updated with openedAt.
      let migratedFromLegacyKey: string | null = null;
      if (!existing && input.cardId && input.openedAt) {
        const legacyKey = buildLegacyCardFeedbackKey(input.agentId, input.cardId);
        const legacy = this.records.get(legacyKey);
        if (legacy && (!legacy.openedAt || legacy.openedAt === input.openedAt)) {
          existing = legacy;
          migratedFromLegacyKey = legacyKey;
        }
      }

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
      const nextRecord: DecisionFeedbackRecord = {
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

      // Stage candidate state off-line so concurrent readers never observe uncommitted writes.
      const nextRecords = new Map(this.records);
      if (migratedFromLegacyKey && migratedFromLegacyKey !== key) {
        nextRecords.delete(migratedFromLegacyKey);
      }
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
      };

      try {
        // WAL order: append log first, then atomically commit authoritative JSON state.
        await this.appendEventLine(JSON.stringify(event));
        this.nextSeq = nextSeqAfter;
        await writeFileAtomic0600(this.feedbackPath, JSON.stringify(diskPayload));
      } catch (error) {
        return {
          ok: false,
          key: existing?.key ?? key,
          feedback: existing?.feedback ?? null,
          version: currentVersion,
          updatedAtMs: existing?.updatedAtMs ?? 0,
          error: error instanceof Error ? error.message : "Failed to persist decision feedback",
        };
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
