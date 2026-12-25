import { createHash, randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, open, rename, unlink } from "node:fs/promises";
import path from "node:path";
import { ENGINE_KINDS, type EngineKind } from "../shared/config";
import { resolveDefaultLedgerPath } from "./ledger";

export const MAX_SCAN_FILES_PER_ENGINE = 2_000;
export const MAX_SUMMARY_CACHE_FILES = 2 * MAX_SCAN_FILES_PER_ENGINE * ENGINE_KINDS.length;
export const MAX_SUMMARY_CACHE_BYTES = 32 * 1024 * 1024;
const MAX_ENTRY_BYTES = 2 * 1024 * 1024;
const MAX_INDEX_BYTES = 64 * 1024 * 1024;
const DAY_MS = 86_400_000;
// Bump when transcript parsing, full-file streaming bounds, or the 13 numeric bucket fields change.
const VERSION = 2;
export const BUCKET_STRIDE = 13;

export interface TranscriptFile {
  engine: EngineKind;
  filePath: string;
  size: number;
  mtimeMs: number;
}

interface Summary {
  size: number;
  mtimeMs: number;
  seenAt: number;
  data: Float64Array;
}

function digest(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

export function summaryKey(file: TranscriptFile): string {
  return digest(file.engine + "\0" + file.filePath);
}

export function summaryPath(homeDir?: string): string {
  const dir = homeDir === undefined
    ? path.dirname(resolveDefaultLedgerPath())
    : path.join(homeDir, ".paseo", "plugin-data", "paseo-idle-compact");
  return path.join(dir, "summaries.json");
}

async function secureDirectory(dir: string): Promise<boolean> {
  const info = await lstat(dir);
  if (!info.isDirectory()) return false;
  if ((info.mode & 0o777) !== 0o700) await chmod(dir, 0o700);
  return true;
}

async function readIndex(file: string): Promise<Map<string, Summary>> {
  const empty = new Map<string, Summary>();
  if (!await secureDirectory(path.dirname(file))) return empty;
  const info = await lstat(file);
  if (!info.isFile() || (info.mode & 0o077) !== 0 || info.size > MAX_INDEX_BYTES) return empty;
  const handle = await open(file, "r");
  let text: string;
  try {
    const { size } = await handle.stat();
    if (size > MAX_INDEX_BYTES) return empty;
    const buffer = Buffer.alloc(size);
    const { bytesRead } = await handle.read(buffer, 0, size, 0);
    if (bytesRead !== size) return empty;
    text = buffer.toString("utf8");
  } finally {
    await handle.close();
  }

  const raw = JSON.parse(text);
  if (raw?.version !== VERSION || !Array.isArray(raw.entries) ||
      raw.entries.length > MAX_SUMMARY_CACHE_FILES || digest(JSON.stringify(raw.entries)) !== raw.digest) return empty;
  const result = new Map<string, Summary>();
  let bytes = 0;
  for (const row of raw.entries) {
    if (!Array.isArray(row) || row.length !== 5) return empty;
    const [key, size, mtimeMs, seenAt, values] = row;
    if (typeof key !== "string" || !/^[a-f0-9]{64}$/.test(key) || result.has(key) ||
        !Number.isSafeInteger(size) || size <= 0 || !Number.isFinite(mtimeMs) ||
        !Number.isSafeInteger(seenAt) || !Array.isArray(values) ||
        values.length % BUCKET_STRIDE !== 0 || values.length * 8 > MAX_ENTRY_BYTES ||
        !values.every((n: unknown) => typeof n === "number" && Number.isFinite(n) && n >= 0)) return empty;
    bytes += values.length * 8;
    if (bytes > MAX_SUMMARY_CACHE_BYTES) return empty;
    result.set(key, { size, mtimeMs, seenAt, data: new Float64Array(values) });
  }
  return result;
}

export class SummaryIndex {
  private entries = new Map<string, Summary>();
  private bytes = 0;
  private dirty = false;
  private pending?: ReturnType<typeof setTimeout>;
  private writing = false;
  private disposed = false;

  constructor(readonly file: string) {}

  async load(): Promise<void> {
    try {
      this.entries = await readIndex(this.file);
      for (const entry of this.entries.values()) this.bytes += entry.data.byteLength;
    } catch {
      // Storage is optional. Rebuild exclusively from live candidates.
    }
  }

  stats() {
    return { fileCount: this.entries.size, bucketCount: this.bytes / (8 * BUCKET_STRIDE), totalBytes: this.bytes };
  }

  private remove(key: string): void {
    const old = this.entries.get(key);
    if (!old) return;
    this.bytes -= old.data.byteLength;
    this.entries.delete(key);
    this.dirty = true;
  }

  prune(now: number): void {
    for (const [key, entry] of this.entries) {
      if (now - entry.seenAt > 45 * DAY_MS || entry.seenAt > now + DAY_MS) this.remove(key);
    }
  }

  get(key: string, file: TranscriptFile, now: number): Float64Array | undefined {
    const entry = this.entries.get(key);
    if (!entry) return;
    if (file.size !== entry.size || file.mtimeMs !== entry.mtimeMs) {
      this.remove(key);
      return;
    }
    this.entries.delete(key);
    this.entries.set(key, entry);
    if (now - entry.seenAt >= DAY_MS) {
      entry.seenAt = now;
      this.dirty = true;
    }
    return entry.data;
  }

  put(key: string, file: TranscriptFile, data: Float64Array, active: ReadonlySet<string>): void {
    if (this.disposed || data.byteLength > MAX_ENTRY_BYTES) return;
    this.remove(key);
    // Evict other windows first. An oversized working set must not evict its own hits.
    for (const oldest of this.entries.keys()) {
      if (this.entries.size < MAX_SUMMARY_CACHE_FILES && this.bytes + data.byteLength <= MAX_SUMMARY_CACHE_BYTES) break;
      if (!active.has(oldest)) this.remove(oldest);
    }
    if (this.bytes + data.byteLength > MAX_SUMMARY_CACHE_BYTES || this.entries.size >= MAX_SUMMARY_CACHE_FILES) return;
    this.entries.set(key, { size: file.size, mtimeMs: file.mtimeMs, seenAt: Date.now(), data });
    this.bytes += data.byteLength;
    this.dirty = true;
  }

  scheduleWrite(): void {
    if (!this.dirty || this.pending || this.writing || this.disposed) return;
    this.pending = setTimeout(() => {
      this.pending = undefined;
      this.writing = true;
      this.dirty = false;
      void this.persist().then(
        () => {
          this.writing = false;
          this.scheduleWrite();
        },
        () => {
          this.writing = false;
          this.dirty = true;
        },
      );
    }, 250);
  }

  private async persist(): Promise<void> {
    const entries = Array.from(this.entries, ([key, e]) => [key, e.size, e.mtimeMs, e.seenAt, Array.from(e.data)]);
    const body = JSON.stringify(entries);
    const payload = `{"version":${VERSION},"digest":"${digest(body)}","entries":${body}}`;
    if (Buffer.byteLength(payload) > MAX_INDEX_BYTES) return;
    const dir = path.dirname(this.file);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    if (!await secureDirectory(dir)) return;
    const tmp = this.file + "." + randomUUID() + ".tmp";
    const handle = await open(tmp, "wx", 0o600);
    try {
      try {
        await handle.writeFile(payload);
      } finally {
        await handle.close();
      }
      if (this.disposed) await unlink(tmp);
      else await rename(tmp, this.file);
    } catch (error) {
      await unlink(tmp).catch(() => {});
      throw error;
    }
  }

  dispose(): void {
    this.disposed = true;
    clearTimeout(this.pending);
  }
}
