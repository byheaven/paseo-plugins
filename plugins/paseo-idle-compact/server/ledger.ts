import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { z } from "zod";
import os from "node:os";
import path from "node:path";
import {
  ENGINE_KINDS,
  engineKindSchema,
  compactionTriggerSchema,
  verificationStateSchema,
  type VerificationState,
  type CompactionOutcome,
  type CompactionTrigger,
  type EngineKind,
} from "../shared/config";

const dispatchSchema = z.object({
  agentId: z.string(),
  workspaceId: z.string().nullable(),
  trigger: compactionTriggerSchema,
  sourceTurnId: z.string().nullable(),
  messageId: z.string().min(1),
  sentAtMs: z.number(),
  engine: engineKindSchema,
  provider: z.string(),
  model: z.string().nullable(),
  title: z.string().nullable(),
  preTokens: z.number(),
});

export type CompactionDispatch = z.output<typeof dispatchSchema>;

export interface CompactionLedgerRecord {
  attemptId?: string;
  lastCountedTurnId?: string;
  sourceTurnId?: string | null;
  verificationState?: VerificationState;
  id: string;
  atMs: number;
  agentId: string;
  title: string | null;
  engine: EngineKind;
  provider: string;
  model: string | null;
  trigger: CompactionTrigger;
  outcome: CompactionOutcome;
  reason?: string;
  preTokens: number;
  postTokens: number | null;
  savedContextTokens: number | null;
  postCompactWarmCalls: number;
  postCompactColdCalls: number;
}

export interface PersistedLedgerData {
  version: 1;
  startedAtMs: number;
  records: CompactionLedgerRecord[];
}

const MAX_PERSISTED_RECORDS = 500;

export function resolveDefaultLedgerPath(): string {
  const paseoHome = process.env.PASEO_HOME?.trim() || path.join(os.homedir(), ".paseo");
  return path.join(paseoHome, "plugin-data", "paseo-idle-compact", "ledger.json");
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function isEngineKind(value: unknown): value is EngineKind {
  return typeof value === "string" && (ENGINE_KINDS as readonly string[]).includes(value);
}

function isTrigger(value: unknown): value is CompactionTrigger {
  return value === "auto" || value === "manual";
}

function isOutcome(value: unknown): value is CompactionOutcome {
  return value === "compacted" || value === "dry_run" || value === "skipped" || value === "failed";
}

function sanitizeRecord(raw: unknown): CompactionLedgerRecord | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  if (
    typeof rec.id !== "string" ||
    typeof rec.atMs !== "number" ||
    !Number.isFinite(rec.atMs) ||
    typeof rec.agentId !== "string" ||
    !isEngineKind(rec.engine) ||
    typeof rec.provider !== "string" ||
    !isTrigger(rec.trigger) ||
    !isOutcome(rec.outcome) ||
    typeof rec.preTokens !== "number" ||
    !Number.isFinite(rec.preTokens)
  ) {
    return null;
  }
  const postTokens =
    typeof rec.postTokens === "number" && Number.isFinite(rec.postTokens) && rec.postTokens >= 0
      ? rec.postTokens
      : null;
  const savedContextTokens =
    typeof rec.savedContextTokens === "number" &&
    Number.isFinite(rec.savedContextTokens) &&
    rec.savedContextTokens >= 0
      ? rec.savedContextTokens
      : postTokens !== null
        ? Math.max(0, rec.preTokens - postTokens)
        : null;
  return {
    id: rec.id,
    lastCountedTurnId: typeof rec.lastCountedTurnId === "string" ? rec.lastCountedTurnId : undefined,
    attemptId: typeof rec.attemptId === "string" ? rec.attemptId : undefined,
    sourceTurnId: typeof rec.sourceTurnId === "string" ? rec.sourceTurnId : null,
    verificationState: verificationStateSchema.safeParse(rec.verificationState).data,
    atMs: rec.atMs,
    agentId: rec.agentId,
    title: typeof rec.title === "string" ? rec.title : null,
    engine: rec.engine,
    provider: rec.provider,
    model: typeof rec.model === "string" ? rec.model : null,
    trigger: rec.trigger,
    outcome: rec.outcome,
    reason: typeof rec.reason === "string" ? rec.reason : undefined,
    preTokens: Math.max(0, Math.round(rec.preTokens)),
    postTokens: postTokens !== null ? Math.round(postTokens) : null,
    savedContextTokens: savedContextTokens !== null ? Math.round(savedContextTokens) : null,
    postCompactWarmCalls:
      typeof rec.postCompactWarmCalls === "number" &&
      Number.isFinite(rec.postCompactWarmCalls) &&
      rec.postCompactWarmCalls >= 0
        ? Math.round(rec.postCompactWarmCalls)
        : 0,
    postCompactColdCalls:
      typeof rec.postCompactColdCalls === "number" &&
      Number.isFinite(rec.postCompactColdCalls) &&
      rec.postCompactColdCalls >= 0
        ? Math.round(rec.postCompactColdCalls)
        : 0,
  };
}

export class CompactionLedger {
  private readonly filePath: string;
  private data: PersistedLedgerData;
  private readonly lastSourceTurns = new Map<string, string>();
  private readonly dispatches = new Map<string, CompactionDispatch>();
  private loaded = false;
  private loadPromise: Promise<void> | null = null;
  private writeChain: Promise<void> = Promise.resolve();

  constructor(filePath = resolveDefaultLedgerPath(), nowMs = Date.now()) {
    this.filePath = filePath;
    this.data = {
      version: 1,
      startedAtMs: nowMs,
      records: [],
    };
  }

  async ensureLoaded(): Promise<void> {
    if (this.loaded) return;
    if (!this.loadPromise) {
      this.loadPromise = this.loadFromDisk();
    }
    await this.loadPromise;
  }

  private async loadFromDisk(): Promise<void> {
    let raw: string;
    try {
      raw = await readFile(this.filePath, "utf8");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code === "ENOENT") {
        this.loaded = true;
        return;
      }
      this.loadPromise = null;
      throw error;
    }
    try {
      const parsed = asRecord(JSON.parse(raw));
      if (!parsed || !Array.isArray(parsed.records)) {
        throw new Error("Malformed ledger JSON");
      }
      const sources = z.record(z.string(), z.string()).optional().parse(parsed.lastSourceTurns);
      const dispatches = z.array(dispatchSchema).optional().parse(parsed.dispatches);
      for (const [id, turn] of Object.entries(sources ?? {})) this.lastSourceTurns.set(id, turn);
      for (const item of dispatches ?? []) this.dispatches.set(item.agentId, item);
      const records = parsed.records
        .map(sanitizeRecord)
        .filter((item): item is CompactionLedgerRecord => item !== null)
        .sort((a, b) => b.atMs - a.atMs)
        .slice(0, MAX_PERSISTED_RECORDS);
      const startedAtMs =
        typeof parsed.startedAtMs === "number" && Number.isFinite(parsed.startedAtMs)
          ? parsed.startedAtMs
          : records.at(-1)?.atMs ?? this.data.startedAtMs;
      this.data = {
        version: 1,
        startedAtMs,
        records,
      };
    } catch (error) {
      const backup = this.filePath + ".corrupt-" + Date.now();
      console.warn("[paseo-idle-compact] Invalid ledger. Inspect the quarantined backup.", backup, error);
      try {
        await rename(this.filePath, backup);
        await writeFile(this.filePath + ".corrupt.json", JSON.stringify({
          backup: path.basename(backup), detectedAt: new Date().toISOString(),
        }), { mode: 0o600 });
      } catch (failure) {
        this.loadPromise = null;
        throw failure;
      }
    }
    this.loaded = true;
  }

  snapshot(): PersistedLedgerData {
    return {
      version: 1,
      startedAtMs: this.data.startedAtMs,
      records: this.data.records.map((item) => ({ ...item })),
    };
  }

  lastSourceTurn(agentId: string): string | undefined {
    return this.lastSourceTurns.get(agentId);
  }

  pendingDispatches(): CompactionDispatch[] {
    return Array.from(this.dispatches.values());
  }

  async reserveDispatch(dispatch: CompactionDispatch): Promise<void> {
    await this.ensureLoaded();
    this.dispatches.set(dispatch.agentId, dispatch);
    try {
      await this.persist();
    } catch (error) {
      this.dispatches.delete(dispatch.agentId);
      throw error;
    }
  }

  async releaseDispatch(agentId: string, messageId: string): Promise<void> {
    if (this.dispatches.get(agentId)?.messageId !== messageId) return;
    this.dispatches.delete(agentId);
    await this.persist();
  }

  latestCompaction(agentId: string): CompactionLedgerRecord | undefined {
    const match = this.data.records.find((entry) => entry.agentId === agentId && entry.outcome === "compacted");
    return match && { ...match };
  }

  hasAttempt(agentId: string, attemptId: string): boolean {
    return this.data.records.some((rec) => rec.agentId === agentId && rec.attemptId === attemptId);
  }

  async recordAttempt(input: {
    atMs?: number;
    attemptId?: string;
    sourceTurnId?: string | null;
    verificationState?: VerificationState;
    agentId: string;
    title: string | null;
    engine: EngineKind;
    provider: string;
    model: string | null;
    trigger: CompactionTrigger;
    outcome: CompactionOutcome;
    reason?: string;
    preTokens: number;
  }): Promise<CompactionLedgerRecord> {
    await this.ensureLoaded();
    const atMs = input.atMs ?? Date.now();
    if (input.attemptId) {
      const existing = this.data.records.find((rec) =>
        rec.agentId === input.agentId && rec.attemptId === input.attemptId);
      if (this.dispatches.get(input.agentId)?.messageId === input.attemptId) {
        this.dispatches.delete(input.agentId);
        if (existing) await this.persist();
      }
      if (existing) return { ...existing };
    }
    const record: CompactionLedgerRecord = {
      id: `${input.agentId}:${atMs}:${Math.random().toString(36).slice(2, 8)}`,
      atMs,
      attemptId: input.attemptId,
      sourceTurnId: input.sourceTurnId,
      verificationState: input.verificationState,
      agentId: input.agentId,
      title: input.title,
      engine: input.engine,
      provider: input.provider,
      model: input.model,
      trigger: input.trigger,
      outcome: input.outcome,
      reason: input.reason,
      preTokens: Math.max(0, Math.round(input.preTokens)),
      postTokens: null,
      savedContextTokens: null,
      postCompactWarmCalls: 0,
      postCompactColdCalls: 0,
    };
    if (record.outcome === "compacted" && record.sourceTurnId) {
      this.lastSourceTurns.set(record.agentId, record.sourceTurnId);
    }
    this.data.records.unshift(record);
    if (this.data.records.length > MAX_PERSISTED_RECORDS) {
      this.data.records.length = MAX_PERSISTED_RECORDS;
    }
    await this.persist();
    return { ...record };
  }

  async recordPostCompactTokens(
    agentId: string,
    postTokens: number,
    observedAtMs = Date.now(),
    overridePreTokens?: number | null,
    attemptId?: string,
  ): Promise<boolean> {
    await this.ensureLoaded();
    const record = this.findCompaction(agentId, attemptId);
    if (!record || observedAtMs < record.atMs) return false;
    const effectivePre =
      typeof overridePreTokens === "number" && overridePreTokens > record.preTokens
        ? Math.round(overridePreTokens)
        : record.preTokens;
    const cleanPost = Math.max(0, Math.round(postTokens));
    if (record.postTokens !== null) return false;
    if (!Number.isFinite(cleanPost) || cleanPost <= 0 || effectivePre <= 0 || cleanPost >= effectivePre) {
      if (record.verificationState === "pending") {
        record.verificationState = "unverified";
        await this.persist();
      }
      return false;
    }
    record.verificationState = "verified";
    record.preTokens = effectivePre;
    record.postTokens = cleanPost;
    record.savedContextTokens = Math.max(0, effectivePre - cleanPost);
    await this.persist();
    return true;
  }

  async recordPostCompactTurn(
    agentId: string,
    entryHitPercent: number | null,
    callCount: number,
    observedAtMs = Date.now(),
    attemptId?: string,
    turnId?: string,
  ): Promise<boolean> {
    await this.ensureLoaded();
    const record = this.findCompaction(agentId, attemptId);
    if (!record || observedAtMs <= record.atMs || record.savedContextTokens === null ||
        (turnId && record.lastCountedTurnId === turnId)) {
      return false;
    }
    record.lastCountedTurnId = turnId;
    const calls = Math.max(1, Math.round(callCount));
    if (entryHitPercent !== null && entryHitPercent < 50) {
      record.postCompactColdCalls += 1;
      record.postCompactWarmCalls += Math.max(0, calls - 1);
    } else {
      record.postCompactWarmCalls += calls;
    }
    await this.persist();
    return true;
  }

  private findCompaction(agentId: string, attemptId?: string): CompactionLedgerRecord | undefined {
    // Calls without an ID are only valid for legacy records.
    if (attemptId) {
      return this.data.records.find((item) =>
        item.agentId === agentId && item.attemptId === attemptId && item.outcome === "compacted");
    }
    const latest = this.data.records.find((item) => item.agentId === agentId && item.outcome === "compacted");
    return latest?.attemptId ? undefined : latest;
  }

  private persist(): Promise<void> {
    const payload = JSON.stringify({
      ...this.data,
      dispatches: this.pendingDispatches(),
      lastSourceTurns: Object.fromEntries(this.lastSourceTurns),
    }, null, 2);
    const next = this.writeChain.then(async () => {
      const dir = path.dirname(this.filePath);
      await mkdir(dir, { recursive: true });
      const tmpPath = `${this.filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
      try {
        await writeFile(tmpPath, payload, { encoding: "utf8", mode: 0o600 });
        await rename(tmpPath, this.filePath);
      } catch (error) {
        await rm(tmpPath, { force: true }).catch(() => {});
        throw error;
      }
    });
    this.writeChain = next.catch(() => undefined);
    return next;
  }
}
