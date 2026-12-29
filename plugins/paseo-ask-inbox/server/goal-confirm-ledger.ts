import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { GoalConfirmedBaseline } from "../shared/project-overview";
import type { GoalConfirmPrimaryItemResult } from "../shared/goal-confirm";

const MAX_BATCH_LEDGER_ENTRIES = 500;
const MAX_CANCELED_BATCH_ENTRIES = 500;

export interface ConfirmBatchLedgerEntry {
  readonly batchId: string;
  readonly reviewLabel: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly postRevision?: string;
  readonly items: Record<string, GoalConfirmPrimaryItemResult>;
}

interface ConfirmBatchLedgerFile {
  readonly version: 1;
  readonly batches: Record<string, ConfirmBatchLedgerEntry>;
  readonly canceledBatches?: Record<string, string>;
}

interface GoalConfirmBaselinesFile {
  readonly version: 1;
  readonly baselines: Record<string, GoalConfirmedBaseline>;
}

export interface ConfirmTxJournal {
  readonly version: 1;
  readonly finalized: boolean;
  readonly batchId: string;
  readonly reviewLabel: string;
  readonly preFileSha256: string;
  readonly postFileSha256: string;
  readonly appliedItems: Record<string, GoalConfirmPrimaryItemResult>;
  readonly updatedBaselines: Record<string, GoalConfirmedBaseline>;
  readonly removedBaselineKeys: string[];
  readonly createdAt: string;
}

export function baselineKey(projectKey: string, goalId: string): string {
  return `${projectKey}:${goalId}`;
}

function resolvePluginDataDir(paseoHome?: string): string {
  const base = paseoHome?.trim() || process.env.PASEO_HOME?.trim() || join(homedir(), ".paseo");
  return join(base, "plugin-data", "paseo-ask-inbox");
}

async function atomicWriteJson(filePath: string, data: unknown): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    await writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    await rename(tmp, filePath);
  } catch (err) {
    await unlink(tmp).catch(() => {});
    throw err;
  }
}

function isEnoent(err: unknown): boolean {
  return Boolean(err && typeof err === "object" && (err as NodeJS.ErrnoException).code === "ENOENT");
}

/**
 * Reads a persisted JSON ledger strictly: only `ENOENT` maps to `null` (first run).
 * Any I/O error, JSON syntax corruption, or schema/version mismatch throws so subsequent
 * writes fail closed instead of clobbering existing baselines or idempotency ledgers.
 */
async function readJsonStrict<T>(
  filePath: string,
  validate: (parsed: unknown) => T,
): Promise<T | null> {
  let raw: string;
  try {
    raw = await readFile(filePath, "utf8");
  } catch (err) {
    if (isEnoent(err)) return null;
    throw new Error(
      `无法读取目标确认持久化文件（${filePath}）：${err instanceof Error ? err.message : String(err)}`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(
      `目标确认持久化文件格式损坏（${filePath}）：${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return validate(parsed);
}

function validateBaselinesFile(parsed: unknown): GoalConfirmBaselinesFile {
  if (
    !parsed ||
    typeof parsed !== "object" ||
    (parsed as Record<string, unknown>).version !== 1 ||
    typeof (parsed as Record<string, unknown>).baselines !== "object" ||
    !(parsed as Record<string, unknown>).baselines ||
    Array.isArray((parsed as Record<string, unknown>).baselines)
  ) {
    throw new Error("目标确认基线文件版本或结构无效，已阻止覆盖");
  }
  return parsed as GoalConfirmBaselinesFile;
}

function validateBatchLedgerFile(parsed: unknown): ConfirmBatchLedgerFile {
  const rec = parsed as Record<string, unknown> | null;
  if (
    !rec ||
    typeof rec !== "object" ||
    rec.version !== 1 ||
    typeof rec.batches !== "object" ||
    !rec.batches ||
    Array.isArray(rec.batches)
  ) {
    throw new Error("目标确认幂等账本版本或结构无效，已阻止覆盖");
  }
  if (
    rec.canceledBatches !== undefined &&
    (typeof rec.canceledBatches !== "object" ||
      !rec.canceledBatches ||
      Array.isArray(rec.canceledBatches))
  ) {
    throw new Error("目标确认取消账本结构无效，已阻止覆盖");
  }
  return parsed as ConfirmBatchLedgerFile;
}

function validateJournalFile(parsed: unknown): ConfirmTxJournal {
  const rec = parsed as Record<string, unknown> | null;
  if (
    !rec ||
    typeof rec !== "object" ||
    rec.version !== 1 ||
    typeof rec.finalized !== "boolean"
  ) {
    throw new Error("目标确认事务日志版本或结构无效，已阻止继续写入");
  }
  return parsed as ConfirmTxJournal;
}

/**
 * Crash-safe Primary persistence for goal confirmation baselines, batch idempotency/cancel ledger,
 * and write-ahead transaction journal (always invoked inside SerializedMarkdownWriter's single lock).
 */
export class GoalConfirmPrimaryLedger {
  private readonly baselinesPath: string;
  private readonly ledgerPath: string;
  private readonly journalPath: string;

  constructor(options?: { readonly paseoHome?: string }) {
    const dir = resolvePluginDataDir(options?.paseoHome);
    this.baselinesPath = join(dir, "goal-confirm-baselines.json");
    this.ledgerPath = join(dir, "confirm-batch-ledger.json");
    this.journalPath = join(dir, "confirm-tx-journal.json");
  }

  async readBaselines(): Promise<Record<string, GoalConfirmedBaseline>> {
    const parsed = await readJsonStrict(this.baselinesPath, validateBaselinesFile);
    if (!parsed) return {};
    return { ...parsed.baselines };
  }

  private async readLedgerFile(): Promise<{
    batches: Record<string, ConfirmBatchLedgerEntry>;
    canceledBatches: Record<string, string>;
  }> {
    const parsed = await readJsonStrict(this.ledgerPath, validateBatchLedgerFile);
    if (!parsed) return { batches: {}, canceledBatches: {} };
    return {
      batches: { ...parsed.batches },
      canceledBatches: { ...(parsed.canceledBatches ?? {}) },
    };
  }

  async readBatchLedger(): Promise<Record<string, ConfirmBatchLedgerEntry>> {
    const { batches } = await this.readLedgerFile();
    return batches;
  }

  async readBatchEntry(batchId: string): Promise<ConfirmBatchLedgerEntry | null> {
    const { batches } = await this.readLedgerFile();
    return batches[batchId] ?? null;
  }

  async isBatchCanceled(batchId: string): Promise<boolean> {
    const { canceledBatches } = await this.readLedgerFile();
    return Boolean(canceledBatches[batchId]);
  }

  async markBatchCanceled(batchId: string): Promise<void> {
    const { batches, canceledBatches } = await this.readLedgerFile();
    canceledBatches[batchId] = new Date().toISOString();
    const keys = Object.entries(canceledBatches);
    if (keys.length > MAX_CANCELED_BATCH_ENTRIES) {
      keys.sort((a, b) => a[1].localeCompare(b[1]));
      const toDrop = keys.length - MAX_CANCELED_BATCH_ENTRIES;
      for (let i = 0; i < toDrop; i += 1) {
        delete canceledBatches[keys[i]![0]];
      }
    }
    await atomicWriteJson(this.ledgerPath, {
      version: 1,
      batches,
      canceledBatches,
    } satisfies ConfirmBatchLedgerFile);
  }

  async readPendingJournal(): Promise<ConfirmTxJournal | null> {
    const parsed = await readJsonStrict(this.journalPath, validateJournalFile);
    if (!parsed || parsed.finalized) return null;
    return parsed;
  }

  async writePendingJournal(journal: Omit<ConfirmTxJournal, "version" | "finalized">): Promise<void> {
    const payload: ConfirmTxJournal = {
      version: 1,
      finalized: false,
      ...journal,
    };
    await atomicWriteJson(this.journalPath, payload);
  }

  async clearJournal(): Promise<void> {
    await atomicWriteJson(this.journalPath, {
      version: 1,
      finalized: true,
      batchId: "",
      reviewLabel: "",
      preFileSha256: "",
      postFileSha256: "",
      appliedItems: {},
      updatedBaselines: {},
      removedBaselineKeys: [],
      createdAt: new Date().toISOString(),
    } satisfies ConfirmTxJournal);
  }

  async commitJournalArtifacts(journal: Pick<
    ConfirmTxJournal,
    "batchId" | "reviewLabel" | "postFileSha256" | "appliedItems" | "updatedBaselines" | "removedBaselineKeys"
  >): Promise<void> {
    const nowIso = new Date().toISOString();
    const baselines = await this.readBaselines();
    for (const k of journal.removedBaselineKeys) {
      delete baselines[k];
    }
    for (const [k, v] of Object.entries(journal.updatedBaselines)) {
      baselines[k] = v;
    }
    await atomicWriteJson(this.baselinesPath, {
      version: 1,
      baselines,
    } satisfies GoalConfirmBaselinesFile);

    if (Object.keys(journal.appliedItems).length > 0 && journal.batchId) {
      const { batches, canceledBatches } = await this.readLedgerFile();
      const prev = batches[journal.batchId];
      batches[journal.batchId] = {
        batchId: journal.batchId,
        reviewLabel: journal.reviewLabel,
        createdAt: prev?.createdAt ?? nowIso,
        updatedAt: nowIso,
        postRevision: journal.postFileSha256 || prev?.postRevision,
        items: {
          ...(prev?.items ?? {}),
          ...journal.appliedItems,
        },
      };
      const entries = Object.values(batches);
      if (entries.length > MAX_BATCH_LEDGER_ENTRIES) {
        entries.sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));
        const toDrop = entries.length - MAX_BATCH_LEDGER_ENTRIES;
        for (let i = 0; i < toDrop; i += 1) {
          delete batches[entries[i]!.batchId];
        }
      }
      await atomicWriteJson(this.ledgerPath, {
        version: 1,
        batches,
        canceledBatches,
      } satisfies ConfirmBatchLedgerFile);
    }

    await this.clearJournal();
  }

  async upsertBaseline(key: string, baseline: GoalConfirmedBaseline): Promise<void> {
    const baselines = await this.readBaselines();
    baselines[key] = baseline;
    await atomicWriteJson(this.baselinesPath, {
      version: 1,
      baselines,
    } satisfies GoalConfirmBaselinesFile);
  }

  async deleteBaseline(key: string): Promise<void> {
    const baselines = await this.readBaselines();
    if (!(key in baselines)) return;
    delete baselines[key];
    await atomicWriteJson(this.baselinesPath, {
      version: 1,
      baselines,
    } satisfies GoalConfirmBaselinesFile);
  }

  /**
   * Reconciles any incomplete write-ahead journal against the live Markdown SHA-256
   * strictly inside the single file lock before running ANY Markdown read/mutation.
   */
  async recoverPendingTx(
    liveFileSha256: string,
  ): Promise<{ ok: true; recovered: boolean } | { ok: false; error: string }> {
    const pending = await this.readPendingJournal();
    if (!pending) return { ok: true, recovered: false };
    if (liveFileSha256 === pending.postFileSha256) {
      await this.commitJournalArtifacts(pending);
      return { ok: true, recovered: true };
    }
    if (liveFileSha256 === pending.preFileSha256) {
      await this.clearJournal();
      return { ok: true, recovered: false };
    }
    return {
      ok: false,
      error: "检测到上次目标确认写入异常中断且总览文件已有外部变更，请刷新核对后再试",
    };
  }
}
