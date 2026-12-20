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

const ACTIVE_STATES = new Set<DispatchState>([
  "pending-send",
  "queued-to-bot",
  "delivery-unknown",
  "in-progress",
  "pr-open",
]);
const MAX_LEDGER_RECORDS = 500;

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
    try {
      const raw = JSON.parse(await readFile(this.filePath, "utf8")) as Partial<LedgerFile>;
      this.cache = Array.isArray(raw?.records) ? raw.records : [];
    } catch {
      this.cache = [];
    }
    return this.cache;
  }

  private async saveUnlocked(records: DispatchRecord[]): Promise<void> {
    const trimmed =
      records.length > MAX_LEDGER_RECORDS ? records.slice(records.length - MAX_LEDGER_RECORDS) : records;
    this.cache = trimmed;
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
        if (!best || rec.generation > best.generation || rec.updatedAt > best.updatedAt) {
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
      const dispatchId =
        params.fixedDispatchId?.trim() ||
        `disp-${Date.now().toString(36)}-${randomBytes(4).toString("hex")}`;
      const next: DispatchRecord = {
        dispatchId,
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
