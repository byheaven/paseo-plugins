import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { resolvePaseoHome } from "./markdown-writer";

export type DispatchKind = "item" | "vision-pr" | "capture";
export type DispatchState =
  | "pending-send"
  | "queued-to-bot"
  | "delivery-unknown"
  | "in-progress"
  | "pr-open"
  | "merged"
  | "closed"
  | "done"
  | "dropped"
  | "failed";

export interface DispatchRecord {
  readonly dispatchId: string;
  readonly messageId?: string;
  readonly generation: number;
  readonly kind: DispatchKind;
  readonly itemKey: string;
  readonly projectKey: string;
  readonly revision: string;
  readonly intendedTarget: string;
  readonly state: DispatchState;
  readonly botServerId?: string | null;
  readonly botAgentId?: string;
  readonly botName?: string;
  readonly proposalPath?: string;
  readonly proposalSha256?: string;
  readonly baseCommitSha?: string;
  readonly baseBlobSha?: string;
  readonly prNumber?: number;
  readonly prUrl?: string;
  readonly outcome?: "adopted" | "adjusted" | "dropped" | "reverted";
  readonly settledAt?: string;
  readonly error?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

interface LedgerFile {
  readonly version: 1;
  readonly records: DispatchRecord[];
}

const VALID_DISPATCH_KINDS = new Set<DispatchKind>(["item", "vision-pr", "capture"]);
const VALID_DISPATCH_STATES = new Set<DispatchState>([
  "pending-send",
  "queued-to-bot",
  "delivery-unknown",
  "in-progress",
  "pr-open",
  "merged",
  "closed",
  "done",
  "dropped",
  "failed",
]);
const VALID_DISPATCH_OUTCOMES = new Set<NonNullable<DispatchRecord["outcome"]>>([
  "adopted",
  "adjusted",
  "dropped",
  "reverted",
]);
const ACTIVE_STATES = new Set<DispatchState>([
  "pending-send",
  "queued-to-bot",
  "delivery-unknown",
  "in-progress",
  "pr-open",
]);
const MAX_LEDGER_RECORDS = 500;

export function isNewerDispatchRecord(
  candidate: DispatchRecord,
  current: DispatchRecord,
): boolean {
  if (candidate.generation !== current.generation) {
    return candidate.generation > current.generation;
  }
  return candidate.updatedAt > current.updatedAt;
}

function isOptionalString(value: unknown): boolean {
  return value === undefined || typeof value === "string";
}

function isValidDispatchRecord(value: unknown): value is DispatchRecord {
  if (!value || typeof value !== "object") return false;
  const rec = value as Record<string, unknown>;
  return (
    typeof rec.dispatchId === "string" &&
    rec.dispatchId.length > 0 &&
    typeof rec.generation === "number" &&
    Number.isInteger(rec.generation) &&
    rec.generation >= 1 &&
    typeof rec.kind === "string" &&
    VALID_DISPATCH_KINDS.has(rec.kind as DispatchKind) &&
    typeof rec.itemKey === "string" &&
    rec.itemKey.length > 0 &&
    typeof rec.projectKey === "string" &&
    rec.projectKey.length > 0 &&
    typeof rec.revision === "string" &&
    typeof rec.intendedTarget === "string" &&
    typeof rec.state === "string" &&
    VALID_DISPATCH_STATES.has(rec.state as DispatchState) &&
    typeof rec.createdAt === "string" &&
    rec.createdAt.length > 0 &&
    typeof rec.updatedAt === "string" &&
    rec.updatedAt.length > 0 &&
    isOptionalString(rec.messageId) &&
    (rec.botServerId === undefined ||
      rec.botServerId === null ||
      typeof rec.botServerId === "string") &&
    isOptionalString(rec.botAgentId) &&
    isOptionalString(rec.botName) &&
    isOptionalString(rec.proposalPath) &&
    isOptionalString(rec.proposalSha256) &&
    isOptionalString(rec.baseCommitSha) &&
    isOptionalString(rec.baseBlobSha) &&
    (rec.prNumber === undefined ||
      (typeof rec.prNumber === "number" && Number.isInteger(rec.prNumber) && rec.prNumber >= 1)) &&
    isOptionalString(rec.prUrl) &&
    (rec.outcome === undefined ||
      (typeof rec.outcome === "string" &&
        VALID_DISPATCH_OUTCOMES.has(rec.outcome as NonNullable<DispatchRecord["outcome"]>))) &&
    isOptionalString(rec.settledAt) &&
    isOptionalString(rec.error)
  );
}

/**
 * Capacity pruning with two invariants:
 * 1. Drop superseded historical generations first so pruning can NEVER re-expose an older generation's state.
 * 2. Only drop terminal sole-records afterwards; never drop any active latest record.
 */
function trimLedgerRecords(records: readonly DispatchRecord[]): DispatchRecord[] {
  if (records.length <= MAX_LEDGER_RECORDS) return [...records];
  const latestByItem = new Map<string, DispatchRecord>();
  for (const rec of records) {
    const prev = latestByItem.get(rec.itemKey);
    if (!prev || isNewerDispatchRecord(rec, prev)) {
      latestByItem.set(rec.itemKey, rec);
    }
  }

  const excess = records.length - MAX_LEDGER_RECORDS;
  const dropIndices = new Set<number>();

  // Pass 1: prune oldest superseded generations first.
  for (let i = 0; i < records.length && dropIndices.size < excess; i += 1) {
    const rec = records[i]!;
    if (latestByItem.get(rec.itemKey) !== rec) {
      dropIndices.add(i);
    }
  }

  // Pass 2: prune oldest terminal latest records (now guaranteed sole record for their itemKey).
  for (let i = 0; i < records.length && dropIndices.size < excess; i += 1) {
    if (dropIndices.has(i)) continue;
    const rec = records[i]!;
    if (!ACTIVE_STATES.has(rec.state)) {
      dropIndices.add(i);
    }
  }

  return records.filter((_, idx) => !dropIndices.has(idx));
}

export class DispatchLedger {
  private readonly filePath: string;
  private queue: Promise<unknown> = Promise.resolve();
  private cache: DispatchRecord[] | null = null;

  constructor(options?: { readonly paseoHome?: string }) {
    this.filePath = join(
      resolvePaseoHome(options?.paseoHome),
      "plugin-data",
      "paseo-ask-inbox",
      "overview-dispatches.json",
    );
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn, fn);
    this.queue = next.then(
      () => {},
      () => {},
    );
    return next;
  }

  private async loadUnlocked(): Promise<DispatchRecord[]> {
    if (this.cache) return this.cache;
    let content: string;
    try {
      content = await readFile(this.filePath, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        this.cache = [];
        return this.cache;
      }
      throw new Error(
        `交办账本无法读取，已停止操作以防重复派发：${err instanceof Error ? err.message : String(err)}`,
      );
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(content);
    } catch {
      throw new Error("交办账本已损坏（JSON 解析失败），已停止操作以防重复派发");
    }
    if (
      !parsed ||
      typeof parsed !== "object" ||
      (parsed as Partial<LedgerFile>).version !== 1 ||
      !Array.isArray((parsed as Partial<LedgerFile>).records) ||
      !(parsed as Partial<LedgerFile>).records!.every(isValidDispatchRecord)
    ) {
      throw new Error("交办账本格式已损坏，已停止操作以防重复派发");
    }
    this.cache = (parsed as LedgerFile).records;
    return this.cache;
  }

  private async saveUnlocked(records: DispatchRecord[]): Promise<void> {
    const trimmed = trimLedgerRecords(records);
    await mkdir(dirname(this.filePath), { recursive: true });
    const tmpPath = `${this.filePath}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
    const payload: LedgerFile = { version: 1, records: trimmed };
    await writeFile(tmpPath, JSON.stringify(payload, null, 2), "utf8");
    try {
      await rename(tmpPath, this.filePath);
    } catch (err) {
      await unlink(tmpPath).catch(() => {});
      throw err;
    }
    // Only update in-memory cache AFTER disk persistence succeeds.
    this.cache = trimmed;
  }

  async list(): Promise<readonly DispatchRecord[]> {
    return this.enqueue(async () => [...(await this.loadUnlocked())]);
  }

  async latestForItem(itemKey: string): Promise<DispatchRecord | null> {
    return this.enqueue(async () => {
      const records = await this.loadUnlocked();
      let best: DispatchRecord | null = null;
      for (const rec of records) {
        if (rec.itemKey !== itemKey) continue;
        if (!best || isNewerDispatchRecord(rec, best)) {
          best = rec;
        }
      }
      return best;
    });
  }

  async latestVisionPr(projectKey: string): Promise<DispatchRecord | null> {
    return this.latestForItem(`vision-pr:${projectKey}`);
  }

  /**
   * B3: Persist durable dispatch identity BEFORE calling send().
   * Blocks duplicate dispatches while an active/unknown dispatch exists unless force=true.
   */
  async beginDispatch(params: {
    readonly kind: DispatchKind;
    readonly itemKey: string;
    readonly projectKey: string;
    readonly revision: string;
    readonly intendedTarget: string;
    readonly force?: boolean;
    readonly fixedDispatchId?: string;
    readonly messageId?: string;
    readonly proposalPath?: string;
    readonly proposalSha256?: string;
    readonly baseCommitSha?: string;
    readonly baseBlobSha?: string;
    readonly nowIso?: string;
  }): Promise<{ ok: true; record: DispatchRecord } | { ok: false; existing: DispatchRecord; error: string }> {
    return this.enqueue(async () => {
      const records = await this.loadUnlocked();
      const matching = records.filter((r) => r.itemKey === params.itemKey);
      const latest = matching.reduce<DispatchRecord | null>(
        (best, cur) => (!best || cur.generation > best.generation ? cur : best),
        null,
      );

      if (latest && ACTIVE_STATES.has(latest.state) && !params.force) {
        const msg =
          latest.state === "delivery-unknown" || latest.state === "pending-send"
            ? "上一次投递状态不明，请先对账确认或选择强制重派（避免重复执行）"
            : "该条目已有进行中或已排队的交办记录";
        return { ok: false, existing: latest, error: msg };
      }

      const nowIso = params.nowIso ?? new Date().toISOString();
      const generation = (latest?.generation ?? 0) + 1;
      const requestedFixedId = params.fixedDispatchId?.trim();
      const dispatchId =
        requestedFixedId && !records.some((r) => r.dispatchId === requestedFixedId)
          ? requestedFixedId
          : `${requestedFixedId ? `${requestedFixedId}:g${generation}` : `disp-${Date.now().toString(36)}-${randomBytes(4).toString("hex")}`}`;
      const messageId = params.messageId?.trim() || undefined;
      const next: DispatchRecord = {
        dispatchId,
        ...(messageId ? { messageId } : {}),
        generation,
        kind: params.kind,
        itemKey: params.itemKey,
        projectKey: params.projectKey,
        revision: params.revision,
        intendedTarget: params.intendedTarget,
        state: "pending-send",
        ...(params.proposalPath ? { proposalPath: params.proposalPath } : {}),
        ...(params.proposalSha256 ? { proposalSha256: params.proposalSha256 } : {}),
        ...(params.baseCommitSha ? { baseCommitSha: params.baseCommitSha } : {}),
        ...(params.baseBlobSha ? { baseBlobSha: params.baseBlobSha } : {}),
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      await this.saveUnlocked([...records, next]);
      return { ok: true, record: next };
    });
  }

  async updateDispatch(
    dispatchId: string,
    patch: Partial<
      Pick<
        DispatchRecord,
        | "state"
        | "botServerId"
        | "botAgentId"
        | "botName"
        | "proposalPath"
        | "proposalSha256"
        | "prNumber"
        | "prUrl"
        | "outcome"
        | "settledAt"
        | "error"
      >
    >,
    nowIso = new Date().toISOString(),
  ): Promise<DispatchRecord | null> {
    return this.enqueue(async () => {
      const records = await this.loadUnlocked();
      const idx = records.findIndex((r) => r.dispatchId === dispatchId);
      if (idx === -1) return null;
      const current = records[idx]!;
      // B3: Never let a stale generation overwrite a newer generation's item state.
      const newerExists = records.some(
        (r) => r.itemKey === current.itemKey && r.generation > current.generation,
      );
      if (newerExists && (patch.state === "queued-to-bot" || patch.state === "in-progress")) {
        return current;
      }
      const updated: DispatchRecord = {
        ...current,
        ...patch,
        updatedAt: nowIso,
      };
      const nextRecords = records.slice();
      nextRecords[idx] = updated;
      await this.saveUnlocked(nextRecords);
      return updated;
    });
  }
}
