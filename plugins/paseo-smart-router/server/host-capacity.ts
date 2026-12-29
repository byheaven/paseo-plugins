import { constants } from "node:fs";
import { access, opendir, realpath, stat, statfs } from "node:fs/promises";
import { join, sep } from "node:path";
import type { HostHealthSnapshot } from "../shared/cluster";
import type { SmartRouterConfig } from "../shared/settings";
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
