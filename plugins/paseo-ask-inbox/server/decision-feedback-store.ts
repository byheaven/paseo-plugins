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
  records: z.record(z.string(), z.unknown()).default({}),
});

interface FeedbackDiskFile {
  version: 1;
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
  try {
    await handle.writeFile(content, "utf8");
    await handle.sync().catch(() => {});
  } finally {
    await handle.close();
  }
  try {
    await rename(tmpPath, filePath);
  } catch (error) {
    await rm(tmpPath, { force: true }).catch(() => {});
    throw error;
  }
}

async function appendLine0600(filePath: string, line: string): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  await appendFile(filePath, `${line}\n`, { encoding: "utf8", mode: 0o600 });
  await chmod(filePath, 0o600).catch(() => {});
}

function recordOpenedAtForHistory(record: Pick<HistoryLedgerRecord, "kind" | "openedAt" | "replyAtIso">): string | undefined {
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

  private async ensureLoaded(): Promise<void> {
    if (this.loaded) return;
    if (this.loadPromise) return this.loadPromise;
    this.loadPromise = (async () => {
      const nowMs = this.now();
      const cutoff = nowMs - this.retentionMs;

      try {
        const rawText = await readFile(this.feedbackPath, "utf8");
        const parsed = rawFeedbackFileSchema.safeParse(JSON.parse(rawText));
        if (parsed.success) {
          for (const rawRecord of Object.values(parsed.data.records)) {
            const valid = decisionFeedbackRecordSchema.safeParse(rawRecord);
            if (!valid.success) continue;
            if (valid.data.updatedAtMs < cutoff) continue;
            this.records.set(valid.data.key, valid.data);
          }
          this.pruneMemory(nowMs);
        }
      } catch {
      }

      try {
        const rawLog = await readFile(this.eventLogPath, "utf8");
        const keptLines: string[] = [];
        let prunedAny = false;
        let maxSeq = 0;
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
            if (ev.seq > maxSeq) maxSeq = ev.seq;
            if (ev.tsMs < cutoff) {
              prunedAny = true;
              continue;
            }
            keptLines.push(JSON.stringify(ev));
            if (ev.eventType === "decision_settled") {
              this.settledEventKeys.add(`${ev.key}|${ev.action ?? ""}|${ev.settledAt ?? ""}`);
            }
          } catch {
            prunedAny = true;
          }
        }
        this.nextSeq = maxSeq + 1;
        if (prunedAny) {
          const body = keptLines.length > 0 ? `${keptLines.join("\n")}\n` : "";
          await writeFileAtomic0600(this.eventLogPath, body).catch(() => {});
        }
      } catch {
      } finally {
        this.loaded = true;
        this.loadPromise = null;
      }
    })();
    return this.loadPromise;
  }

  private pruneMemory(nowMs: number): void {
    const cutoff = nowMs - this.retentionMs;
    for (const [key, rec] of Array.from(this.records.entries())) {
      if (rec.updatedAtMs < cutoff) {
        this.records.delete(key);
      }
    }
    if (this.records.size > this.maxRecords) {
      const ordered = Array.from(this.records.values()).sort(
        (a, b) => b.updatedAtMs - a.updatedAtMs || a.key.localeCompare(b.key),
      );
      const keep = new Set(ordered.slice(0, this.maxRecords).map((rec) => rec.key));
      for (const key of Array.from(this.records.keys())) {
        if (!keep.has(key)) this.records.delete(key);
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
      await this.ensureLoaded();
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
      if (input.expectedVersion !== undefined && input.expectedVersion !== currentVersion) {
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
      const nextVersion = currentVersion + 1;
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

      const prevSnapshot = new Map(this.records);
      if (migratedFromLegacyKey && migratedFromLegacyKey !== key) {
        this.records.delete(migratedFromLegacyKey);
      }
      this.records.set(key, nextRecord);
      this.pruneMemory(nowMs);

      const diskPayload: FeedbackDiskFile = {
        version: 1,
        records: Object.fromEntries(this.records.entries()),
      };
      const event: DecisionEvent = {
        seq: this.nextSeq,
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
        await writeFileAtomic0600(this.feedbackPath, JSON.stringify(diskPayload));
        await appendLine0600(this.eventLogPath, JSON.stringify(event));
        this.nextSeq += 1;
      } catch (error) {
        // Restore memory state so no caller or subscriber observes an uncommitted mutation.
        this.records.clear();
        for (const [k, v] of prevSnapshot) this.records.set(k, v);
        return {
          ok: false,
          key: existing?.key ?? key,
          feedback: existing?.feedback ?? null,
          version: currentVersion,
          updatedAtMs: existing?.updatedAtMs ?? 0,
          error: error instanceof Error ? error.message : "Failed to persist decision feedback",
        };
      }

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
      await this.ensureLoaded();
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
      const dedupeKey = `${key}|${record.action}|${settledAt}`;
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
        await appendLine0600(this.eventLogPath, JSON.stringify(event));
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
    await this.queue;
  }
}
