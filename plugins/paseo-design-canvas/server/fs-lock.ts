import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";

export class LockOwnershipLostError extends Error {
  constructor(message = "Cross-process lock ownership was lost before operation completed") {
    super(message);
    this.name = "LockOwnershipLostError";
  }
}

export class LockTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LockTimeoutError";
  }
}

interface LockOwnerRecord {
  token: string;
  pid: number;
  updatedAt: number;
}

export interface CrossProcessLockOptions {
  staleMs?: number;
  renewMs?: number;
  waitMs?: number;
  pollMs?: number;
  /** Optional lifecycle hook invoked during renewal right before overwriting owner.json (for deterministic concurrency tests). */
  onBeforeRenewWrite?: () => Promise<void>;
}

const DEFAULT_STALE_MS = 2 * 60_000;
const DEFAULT_RENEW_MS = 20_000;
const DEFAULT_WAIT_MS = 15_000;
const DEFAULT_POLL_MS = 40;
const RECLAIM_LOCK_STALE_MS = 10_000;

const inProcessQueues = new Map<string, Promise<unknown>>();

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    return code === "EPERM";
  }
}

async function readOwnerRecord(ownerFile: string): Promise<LockOwnerRecord | null> {
  try {
    const raw = await readFile(ownerFile, "utf8");
    const parsed = JSON.parse(raw) as Partial<LockOwnerRecord>;
    if (
      typeof parsed.token === "string" &&
      parsed.token.length > 0 &&
      typeof parsed.pid === "number" &&
      typeof parsed.updatedAt === "number"
    ) {
      return { token: parsed.token, pid: parsed.pid, updatedAt: parsed.updatedAt };
    }
    return null;
  } catch {
    return null;
  }
}

async function writeOwnerAtomically(lockDir: string, ownerFile: string, record: LockOwnerRecord): Promise<void> {
  const tmp = path.join(lockDir, `.owner-${process.pid}-${randomBytes(4).toString("hex")}.tmp`);
  await writeFile(tmp, JSON.stringify(record), "utf8");
  try {
    await rename(tmp, ownerFile);
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
}

async function isLockStale(
  lockDir: string,
  ownerFile: string,
  staleMs: number,
): Promise<{ stale: boolean; observedToken: string | null }> {
  const owner = await readOwnerRecord(ownerFile);
  if (owner) {
    if (!isProcessAlive(owner.pid) || Date.now() - owner.updatedAt > staleMs) {
      return { stale: true, observedToken: owner.token };
    }
    return { stale: false, observedToken: owner.token };
  }
  const info = await stat(lockDir).catch(() => null);
  if (!info) return { stale: false, observedToken: null };
  // Give a fresh mkdir a short grace window before owner.json lands, then treat missing owner as stale.
  const graceMs = Math.min(staleMs, 5_000);
  return { stale: Date.now() - info.mtimeMs > graceMs, observedToken: null };
}

interface DirIdentity {
  dev: number;
  ino: number;
}

function sameDirIdentity(a: DirIdentity | null, b: DirIdentity | null): boolean {
  return Boolean(a && b && a.dev === b.dev && a.ino === b.ino);
}

/**
 * Coordinates stale reclamation, owner renewal, and release under `${lockDir}.reclaim.lock` so a
 * slow renewer or exiting holder can never overwrite or delete a reclaimed peer's lock directory.
 */
async function withReclaimMutex<T>(
  lockDir: string,
  work: () => Promise<T>,
  waitMs = 2_000,
): Promise<{ acquired: boolean; value?: T }> {
  const reclaimLock = `${lockDir}.reclaim.lock`;
  const deadline = Date.now() + waitMs;
  while (true) {
    try {
      await mkdir(reclaimLock);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException | null)?.code !== "EEXIST") return { acquired: false };
      const info = await stat(reclaimLock).catch(() => null);
      if (info && Date.now() - info.mtimeMs > RECLAIM_LOCK_STALE_MS) {
        await rm(reclaimLock, { recursive: true, force: true }).catch(() => {});
        if (waitMs > 0 && Date.now() < deadline) continue;
        return { acquired: false };
      }
      if (waitMs <= 0 || Date.now() >= deadline) return { acquired: false };
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  try {
    return { acquired: true, value: await work() };
  } finally {
    await rm(reclaimLock, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Reclaims a stale lock directory strictly inside a secondary `.reclaim.lock` mutex, re-checking
 * that the lock still belongs to the exact stale owner before removal so concurrent waiters can
 * NEVER delete a brand-new lock acquired by another process.
 */
async function tryReclaimStaleLock(
  lockDir: string,
  ownerFile: string,
  expectedToken: string | null,
  staleMs: number,
): Promise<boolean> {
  const result = await withReclaimMutex(
    lockDir,
    async () => {
      try {
        const check = await isLockStale(lockDir, ownerFile, staleMs);
        if (!check.stale) return false;
        if (expectedToken !== null && check.observedToken !== expectedToken) return false;
        if (expectedToken === null && check.observedToken !== null) return false;
        await rm(lockDir, { recursive: true, force: true });
        return true;
      } catch {
        return false;
      }
    },
    0,
  );
  return Boolean(result.acquired && result.value);
}

async function acquireAndRun<T>(
  lockDir: string,
  task: (assertHeld: () => Promise<void>) => Promise<T>,
  options?: CrossProcessLockOptions,
): Promise<T> {
  const staleMs = options?.staleMs ?? DEFAULT_STALE_MS;
  const renewMs = options?.renewMs ?? DEFAULT_RENEW_MS;
  const waitMs = options?.waitMs ?? DEFAULT_WAIT_MS;
  const pollMs = options?.pollMs ?? DEFAULT_POLL_MS;
  const ownerFile = path.join(lockDir, "owner.json");
  const token = `${process.pid}-${randomBytes(8).toString("hex")}`;
  const deadline = Date.now() + waitMs;
  let acquiredStat: DirIdentity;

  while (true) {
    try {
      await mkdir(lockDir);
      const createdInfo = await stat(lockDir);
      acquiredStat = { dev: createdInfo.dev, ino: createdInfo.ino };
      await writeOwnerAtomically(lockDir, ownerFile, { token, pid: process.pid, updatedAt: Date.now() });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException | null)?.code !== "EEXIST") throw error;
      if (Date.now() >= deadline) {
        throw new LockTimeoutError(`Timed out waiting for lock ${lockDir}`);
      }
      const { stale, observedToken } = await isLockStale(lockDir, ownerFile, staleMs);
      if (stale) {
        const reclaimed = await tryReclaimStaleLock(lockDir, ownerFile, observedToken, staleMs);
        if (reclaimed && Date.now() < deadline) continue;
      }
      if (Date.now() >= deadline) {
        throw new LockTimeoutError(`Timed out waiting for lock ${lockDir}`);
      }
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
  }

  const isStillOwnedOnDisk = async (): Promise<boolean> => {
    const [curInfo, current] = await Promise.all([stat(lockDir).catch(() => null), readOwnerRecord(ownerFile)]);
    return Boolean(curInfo && sameDirIdentity(curInfo, acquiredStat) && current && current.token === token);
  };

  let ownershipLost = false;
  let released = false;
  let renewInFlight: Promise<void> | null = null;
  const renewTimer = setInterval(() => {
    if (ownershipLost || released || renewInFlight) return;
    renewInFlight = (async () => {
      try {
        if (released || ownershipLost) return;
        if (!(await isStillOwnedOnDisk())) {
          ownershipLost = true;
          clearInterval(renewTimer);
          return;
        }
        if (options?.onBeforeRenewWrite) {
          await options.onBeforeRenewWrite();
        }
        if (released || ownershipLost) return;
        await withReclaimMutex(lockDir, async () => {
          if (released || ownershipLost) return;
          if (!(await isStillOwnedOnDisk())) {
            ownershipLost = true;
            clearInterval(renewTimer);
            return;
          }
          await writeOwnerAtomically(lockDir, ownerFile, { token, pid: process.pid, updatedAt: Date.now() });
        });
      } catch {
        // Ignore transient renewal errors; assertHeld verifies before writes.
      } finally {
        renewInFlight = null;
      }
    })();
  }, renewMs);
  const timerObj = renewTimer as unknown as { unref?: () => void };
  if (typeof timerObj.unref === "function") timerObj.unref();

  const assertHeld = async (): Promise<void> => {
    if (ownershipLost || !(await isStillOwnedOnDisk())) {
      ownershipLost = true;
      clearInterval(renewTimer);
      throw new LockOwnershipLostError(`Lost lock ownership for ${lockDir}`);
    }
  };

  try {
    return await task(assertHeld);
  } finally {
    released = true;
    clearInterval(renewTimer);
    const pendingRenew = renewInFlight as Promise<void> | null;
    if (pendingRenew) {
      await pendingRenew.catch(() => {});
    }
    try {
      await withReclaimMutex(lockDir, async () => {
        if (await isStillOwnedOnDisk()) {
          await rm(lockDir, { recursive: true, force: true }).catch(() => {});
        }
      });
    } catch {
      // Already cleaned or reclaimed.
    }
  }
}

/**
 * Serializes work both within the current process and across processes using an atomic directory
 * mutex with two-phase stale reclamation and pre-write ownership verification.
 */
export function withCrossProcessLock<T>(
  lockDir: string,
  task: (assertHeld: () => Promise<void>) => Promise<T>,
  options?: CrossProcessLockOptions,
): Promise<T> {
  const key = path.resolve(lockDir);
  const prev = inProcessQueues.get(key) ?? Promise.resolve();
  const next = prev.then(
    () => acquireAndRun(key, task, options),
    () => acquireAndRun(key, task, options),
  );
  inProcessQueues.set(key, next);
  const cleanup = () => {
    if (inProcessQueues.get(key) === next) inProcessQueues.delete(key);
  };
  next.then(cleanup, cleanup);
  return next;
}
