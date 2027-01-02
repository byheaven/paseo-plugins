import { constants } from "node:fs";
import { access, lstat, open, opendir, realpath, stat, statfs } from "node:fs/promises";
import { join, sep } from "node:path";
import {
  MAX_RESOURCE_LOCKS,
  sanitizeResourceLockName,
  type HostHealthSnapshot,
  type ResourceLockStatus,
} from "../shared/cluster";
import type { ResourceLockEntry, SmartRouterConfig } from "../shared/settings";
import { expandHomePath } from "./isolated-home-guard";
import { resolvePaseoHome } from "./paths";

type Worktree = NonNullable<HostHealthSnapshot["worktree"]>;
const worktreeFaults = {
  unmounted: "卷未挂载",
  not_writable: "目录不可写",
  unavailable: "目录缺失或无法访问",
  timeout: "检查超时",
};

type ProcessLoad = {
  matches: string[];
  cpuCores: number | null;
  rssGiB: number | null;
};
type Measurements = Pick<HostHealthSnapshot, "runningAgents" | "freeDiskGiB"> & {
  cpuCores: number;
  cpuBusyPct: number;
  availableMemoryGiB: number;
  memoryPressure: boolean;
  worktree: Worktree;
};

export async function freeSpaceGiB(path: string): Promise<number | null> {
  try {
    const fs = await statfs(path);
    const bytes = Number(fs.bavail) * Number(fs.bsize);
    return Number.isFinite(bytes) && bytes >= 0 ? Math.floor(bytes * 10 / 1024 ** 3) / 10 : null;
  } catch {
    return null;
  }
}

async function checkWorktree(root: string, volumes: string): Promise<Worktree> {
  try {
    const target = await realpath(root);
    const dir = await stat(target);
    if (!dir.isDirectory()) return { status: "unavailable", freeDiskGiB: null };
    if (target.startsWith(volumes + sep)) {
      const volume = join(volumes, target.slice(volumes.length + 1).split(sep)[0]);
      const [mount, parent] = await Promise.all([stat(volume), stat(volumes)]);
      // An empty directory left by a detached disk can still pass access(W_OK).
      if (mount.dev === parent.dev || dir.dev !== mount.dev) {
        return { status: "unmounted", freeDiskGiB: null };
      }
    }
    await access(target, constants.W_OK | constants.X_OK);
    // A privacy-restricted process may pass mode checks but be unable to open the directory.
    const handle = await opendir(target);
    await handle.close();
    const freeDiskGiB = await freeSpaceGiB(target);
    return { status: freeDiskGiB === null ? "unavailable" : "ready", freeDiskGiB };
  } catch (error) {
    const denied = ["EACCES", "EPERM", "EROFS"].includes((error as NodeJS.ErrnoException).code ?? "");
    return { status: denied ? "not_writable" : "unavailable", freeDiskGiB: null };
  }
}

export async function probeWorktree(
  root = join(resolvePaseoHome(), "worktrees"),
  volumes = "/Volumes",
): Promise<Worktree> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      checkWorktree(root, volumes),
      new Promise<Worktree>((resolve) => {
        timer = setTimeout(() => resolve({ status: "timeout", freeDiskGiB: null }), 1500);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export function assessHostCapacity(
  limits: SmartRouterConfig["cluster"],
  sample: Measurements,
  processes: ProcessLoad,
): Pick<HostHealthSnapshot, "state" | "reason" | "headroom"> {
  const { worktree, cpuCores, cpuBusyPct, availableMemoryGiB, memoryPressure, freeDiskGiB } = sample;
  // ps reports 100% per core over a longer window. Both readings include the same builds.
  const usedCores = Math.max(cpuCores * cpuBusyPct / 100, processes.cpuCores ?? 0);
  const cpuRoom = cpuCores * limits.maxCpuBusyPct / 100 - usedCores;
  const memRoom = availableMemoryGiB - limits.minAvailableMemoryGiB;
  const headroom = {
    cpuCores: Math.max(0, cpuRoom),
    memoryGiB: memoryPressure ? 0 : Math.max(0, memRoom),
    processCpuCores: processes.cpuCores,
    processRssGiB: processes.rssGiB,
  };
  const faults: string[] = [];
  if (worktree.status !== "ready") faults.push(`工作树不可用（${worktreeFaults[worktree.status]}）`);
  if (freeDiskGiB === null) faults.push("主目录磁盘读数不可用");
  if (processes.cpuCores === null) faults.push("构建进程占用未知，请检查进程探测和匹配规则");
  if (sample.runningAgents === null) faults.push("运行中任务计数不可读");
  if (faults.length) return { state: "degraded", reason: faults.join(" · "), headroom };

  const pressure: string[] = [];
  if (cpuRoom <= 0) pressure.push(`CPU 占用 ${usedCores.toFixed(1)}/${cpuCores} 核，达到 ${limits.maxCpuBusyPct}% 上限`);
  if (memoryPressure) pressure.push("系统内存压力偏高");
  if (memRoom < 0) pressure.push(`可用内存约 ${availableMemoryGiB} GiB < ${limits.minAvailableMemoryGiB} GiB`);
  if (freeDiskGiB !== null && freeDiskGiB < limits.minFreeDiskGiB) {
    pressure.push(`主目录磁盘余量 ${freeDiskGiB} GiB < ${limits.minFreeDiskGiB} GiB`);
  }
  if (worktree.freeDiskGiB !== null && worktree.freeDiskGiB < limits.minFreeDiskGiB) {
    pressure.push(`工作树磁盘余量 ${worktree.freeDiskGiB} GiB < ${limits.minFreeDiskGiB} GiB`);
  }
  if (pressure.length) return { state: "resource_pressure", reason: pressure.join(" · "), headroom };
  return {
    state: "ready",
    reason: `可用余量 ${cpuRoom.toFixed(1)} 核、${memRoom.toFixed(1)} GiB`,
    headroom,
  };
}

const RESOURCE_LOCK_PROBE_TIMEOUT_MS = 1_000;
const MAX_RESOURCE_LOCK_FILE_BYTES = 16 * 1024;
const LOCK_DIR_METADATA_FILES = ["lock.json", "owner.json", "meta.json", "info.json", "pid"] as const;
const MIN_REASONABLE_LOCK_TIMESTAMP_MS = Date.parse("2000-01-01T00:00:00Z");

export interface ParsedResourceLockMetadata {
  pid: number | null;
  startedAtMs: number | null;
}

function parsePositivePid(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value > 0 && value <= 4_194_304 ? value : null;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!/^\d{1,10}$/.test(trimmed)) return null;
    const parsed = Number(trimmed);
    return Number.isSafeInteger(parsed) && parsed > 0 && parsed <= 4_194_304 ? parsed : null;
  }
  return null;
}

function parseLockTimestampMs(value: unknown, nowMs: number): number | null {
  let ms: number | null = null;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (/^\d{10,13}$/.test(trimmed)) {
      const n = Number(trimmed);
      ms = trimmed.length <= 10 ? n * 1000 : n;
    } else {
      const parsed = Date.parse(trimmed);
      ms = Number.isFinite(parsed) ? parsed : null;
    }
  } else if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    ms = value > 1e11 ? value : value > 1e9 ? value * 1000 : null;
  }
  if (
    ms === null ||
    !Number.isFinite(ms) ||
    ms < MIN_REASONABLE_LOCK_TIMESTAMP_MS ||
    ms > nowMs + 60_000
  ) {
    return null;
  }
  return ms;
}

export function parseResourceLockMetadata(raw: string, nowMs: number): ParsedResourceLockMetadata {
  const trimmed = raw.trim();
  if (!trimmed) return { pid: null, startedAtMs: null };

  const barePid = parsePositivePid(trimmed);
  if (barePid !== null) {
    return { pid: barePid, startedAtMs: null };
  }

  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const rec = parsed as Record<string, unknown>;
        const pid =
          parsePositivePid(rec.pid) ??
          parsePositivePid(rec.ownerPid) ??
          parsePositivePid(rec.holderPid);
        const startedAtMs =
          parseLockTimestampMs(rec.acquiredAt, nowMs) ??
          parseLockTimestampMs(rec.startedAt, nowMs) ??
          parseLockTimestampMs(rec.createdAt, nowMs) ??
          parseLockTimestampMs(rec.timestamp, nowMs) ??
          parseLockTimestampMs(rec.acquiredAtMs, nowMs) ??
          parseLockTimestampMs(rec.startedAtMs, nowMs);
        return { pid, startedAtMs };
      }
    } catch {
      // Fall through to line-based PID check for partial or non-JSON text.
    }
  }

  const kvPid = /^\s*(?:pid|owner_pid|holder_pid)\s*[:=]\s*(\d{1,10})\s*$/im.exec(trimmed);
  if (kvPid) {
    return { pid: parsePositivePid(kvPid[1]), startedAtMs: null };
  }

  return { pid: null, startedAtMs: null };
}

function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    // EPERM indicates the process exists under another UID.
    return code === "EPERM";
  }
}

type SmallLockFileRead =
  | { kind: "ok"; content: string; mtimeMs: number }
  | { kind: "missing" }
  | { kind: "unreadable" };

async function readSmallNonSymlinkLockFile(
  filePath: string,
  signal?: AbortSignal,
): Promise<SmallLockFileRead> {
  if (signal?.aborted) return { kind: "unreadable" };
  const flags =
    constants.O_RDONLY |
    (typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0) |
    (typeof constants.O_NONBLOCK === "number" ? constants.O_NONBLOCK : 0);
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    handle = await open(filePath, flags);
    if (signal?.aborted) return { kind: "unreadable" };
    const fdStat = await handle.stat();
    if (signal?.aborted) return { kind: "unreadable" };
    if (!fdStat.isFile() || fdStat.size > MAX_RESOURCE_LOCK_FILE_BYTES) {
      return { kind: "unreadable" };
    }
    // Read completely up to MAX_RESOURCE_LOCK_FILE_BYTES + 1 so files growing past the cap
    // mid-read fail closed as unreadable instead of truncating JSON into a false busy state.
    const buf = Buffer.allocUnsafe(MAX_RESOURCE_LOCK_FILE_BYTES + 1);
    let totalRead = 0;
    while (totalRead <= MAX_RESOURCE_LOCK_FILE_BYTES) {
      if (signal?.aborted) return { kind: "unreadable" };
      const { bytesRead } = await handle.read(buf, totalRead, buf.length - totalRead, totalRead);
      if (bytesRead <= 0) break;
      totalRead += bytesRead;
    }
    if (totalRead > MAX_RESOURCE_LOCK_FILE_BYTES) {
      return { kind: "unreadable" };
    }
    return {
      kind: "ok",
      content: buf.subarray(0, totalRead).toString("utf8"),
      mtimeMs: fdStat.mtimeMs,
    };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") return { kind: "missing" };
    return { kind: "unreadable" };
  } finally {
    if (handle) {
      await handle.close().catch(() => {});
    }
  }
}

function lockAgeSeconds(nowMs: number, refMs: number): number {
  if (!Number.isFinite(nowMs) || !Number.isFinite(refMs)) return 0;
  return Math.max(0, Math.floor((nowMs - refMs) / 1000));
}

async function inspectSingleResourceLock(
  name: string,
  rawPath: string,
  options: {
    nowMs: number;
    homeOverride?: string;
    isPidAlive: (pid: number) => boolean;
    signal?: AbortSignal;
  },
): Promise<ResourceLockStatus> {
  const { signal } = options;
  if (signal?.aborted) return { name, state: "unreadable", ageSeconds: null };
  const trimmedPath = rawPath.trim();
  if (!trimmedPath) return { name, state: "unreadable", ageSeconds: null };
  const targetPath = expandHomePath(trimmedPath, options.homeOverride);

  let st: Awaited<ReturnType<typeof lstat>>;
  try {
    st = await lstat(targetPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return { name, state: "idle", ageSeconds: null };
    }
    return { name, state: "unreadable", ageSeconds: null };
  }

  if (signal?.aborted || st.isSymbolicLink()) {
    return { name, state: "unreadable", ageSeconds: null };
  }

  if (st.isFile()) {
    const fileRes = await readSmallNonSymlinkLockFile(targetPath, signal);
    if (signal?.aborted) return { name, state: "unreadable", ageSeconds: null };
    if (fileRes.kind === "missing") return { name, state: "idle", ageSeconds: null };
    if (fileRes.kind === "unreadable") return { name, state: "unreadable", ageSeconds: null };
    const meta = parseResourceLockMetadata(fileRes.content, options.nowMs);
    if (meta.pid !== null && !options.isPidAlive(meta.pid)) {
      return { name, state: "idle", ageSeconds: null };
    }
    return {
      name,
      state: "busy",
      ageSeconds: lockAgeSeconds(options.nowMs, meta.startedAtMs ?? fileRes.mtimeMs),
    };
  }

  if (st.isDirectory()) {
    let dirHandle: Awaited<ReturnType<typeof opendir>> | null = null;
    try {
      // O(1) directory readability check without enumerating unbounded directory entries.
      dirHandle = await opendir(targetPath);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        return { name, state: "idle", ageSeconds: null };
      }
      return { name, state: "unreadable", ageSeconds: null };
    } finally {
      if (dirHandle) {
        await dirHandle.close().catch(() => {});
      }
    }

    let pid: number | null = null;
    let startedAtMs: number | null = null;
    let fallbackMtimeMs = st.mtimeMs;
    let sawMetadataFile = false;

    for (const candidate of LOCK_DIR_METADATA_FILES) {
      if (signal?.aborted) return { name, state: "unreadable", ageSeconds: null };
      const metaRes = await readSmallNonSymlinkLockFile(join(targetPath, candidate), signal);
      if (signal?.aborted) return { name, state: "unreadable", ageSeconds: null };
      if (metaRes.kind === "missing") continue;
      if (metaRes.kind === "unreadable") {
        return { name, state: "unreadable", ageSeconds: null };
      }
      sawMetadataFile = true;
      const parsed = parseResourceLockMetadata(metaRes.content, options.nowMs);
      if (pid === null && parsed.pid !== null) pid = parsed.pid;
      if (startedAtMs === null && parsed.startedAtMs !== null) startedAtMs = parsed.startedAtMs;
      fallbackMtimeMs = metaRes.mtimeMs;
      if (pid !== null && startedAtMs !== null) break;
    }

    if (signal?.aborted) return { name, state: "unreadable", ageSeconds: null };
    if (!sawMetadataFile) {
      try {
        const dirCheck = await lstat(targetPath);
        if (dirCheck.isSymbolicLink() || !dirCheck.isDirectory()) {
          return { name, state: "unreadable", ageSeconds: null };
        }
        fallbackMtimeMs = dirCheck.mtimeMs;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | null)?.code;
        if (code === "ENOENT" || code === "ENOTDIR") {
          return { name, state: "idle", ageSeconds: null };
        }
        return { name, state: "unreadable", ageSeconds: null };
      }
    }

    if (signal?.aborted) return { name, state: "unreadable", ageSeconds: null };
    if (pid !== null && !options.isPidAlive(pid)) {
      return { name, state: "idle", ageSeconds: null };
    }
    return {
      name,
      state: "busy",
      ageSeconds: lockAgeSeconds(options.nowMs, startedAtMs ?? fallbackMtimeMs),
    };
  }

  return { name, state: "unreadable", ageSeconds: null };
}

export async function probeResourceLocks(
  entries: readonly ResourceLockEntry[],
  options?: {
    nowMs?: number;
    homeOverride?: string;
    isPidAlive?: (pid: number) => boolean;
    timeoutMs?: number;
    signal?: AbortSignal;
  },
): Promise<ResourceLockStatus[]> {
  if (!entries.length) return [];
  const nowMs = options?.nowMs ?? Date.now();
  const isPidAlive = options?.isPidAlive ?? defaultIsPidAlive;
  const timeoutMs = options?.timeoutMs ?? RESOURCE_LOCK_PROBE_TIMEOUT_MS;

  const unique: Array<{ name: string; path: string }> = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    const safeName = sanitizeResourceLockName(entry.name);
    if (!safeName || seen.has(safeName)) continue;
    seen.add(safeName);
    unique.push({ name: safeName, path: entry.path });
    if (unique.length >= MAX_RESOURCE_LOCKS) break;
  }

  return Promise.all(
    unique.map(async ({ name, path }) => {
      if (timeoutMs <= 0 || options?.signal?.aborted) {
        return { name, state: "unreadable", ageSeconds: null };
      }
      const controller = new AbortController();
      const onParentAbort = () => controller.abort();
      options?.signal?.addEventListener("abort", onParentAbort, { once: true });
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          inspectSingleResourceLock(name, path, {
            nowMs,
            homeOverride: options?.homeOverride,
            isPidAlive,
            signal: controller.signal,
          }),
          new Promise<ResourceLockStatus>((resolve) => {
            const finishUnreadable = () => {
              controller.abort();
              resolve({ name, state: "unreadable", ageSeconds: null });
            };
            controller.signal.addEventListener("abort", finishUnreadable, { once: true });
            timer = setTimeout(finishUnreadable, timeoutMs);
          }),
        ]);
      } finally {
        clearTimeout(timer);
        options?.signal?.removeEventListener("abort", onParentAbort);
        controller.abort();
      }
    }),
  );
}
