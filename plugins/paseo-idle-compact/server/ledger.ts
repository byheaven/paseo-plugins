import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  ENGINE_KINDS,
  type CompactionOutcome,
  type CompactionTrigger,
  type EngineKind,
} from "../shared/config";

export interface CompactionLedgerRecord {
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
      if (code === "ENOENT" || code === "ENOTDIR") {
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
    } catch {
      await rename(this.filePath, `${this.filePath}.corrupt-${Date.now()}`).catch(() => {});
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

  async recordAttempt(input: {
    atMs?: number;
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
    const record: CompactionLedgerRecord = {
      id: `${input.agentId}:${atMs}:${Math.random().toString(36).slice(2, 8)}`,
      atMs,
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
  ): Promise<boolean> {
    await this.ensureLoaded();
    const record = this.findLatestCompaction(agentId);
    if (!record || observedAtMs < record.atMs) return false;
    const effectivePre =
      typeof overridePreTokens === "number" && overridePreTokens > record.preTokens
        ? Math.round(overridePreTokens)
        : record.preTokens;
    const cleanPost = Math.max(0, Math.round(postTokens));
    if (effectivePre <= 0 || cleanPost >= effectivePre) return false;
    if (record.postTokens !== null) return false;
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
  ): Promise<boolean> {
    await this.ensureLoaded();
    const record = this.findLatestCompaction(agentId);
    if (!record || observedAtMs <= record.atMs || record.savedContextTokens === null) {
      return false;
    }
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

  private findLatestCompaction(agentId: string): CompactionLedgerRecord | null {
    for (const item of this.data.records) {
      if (item.agentId === agentId && item.outcome === "compacted") {
        return item;
      }
    }
    return null;
  }

  private persist(): Promise<void> {
    const payload = JSON.stringify(this.data, null, 2);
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
