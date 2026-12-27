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

const OWNERLESS_RECLAIM_GRACE_MS = 1_000;

interface DirIdentity {
  dev: number;
  ino: number;
}

function sameDirIdentity(a: DirIdentity | null, b: DirIdentity | null): boolean {
  return Boolean(a && b && a.dev === b.dev && a.ino === b.ino);
}

/**
 * Atomically publishes a non-empty lock directory containing `owner.json` via stage + rename so
 * the target path is never empty/ownerless and an already-occupied directory fails with
 * `EEXIST`/`ENOTEMPTY` at the kernel level.
 */
async function tryPublishOwnedDir(
  targetDir: string,
  record: LockOwnerRecord,
): Promise<{ ok: true; identity: DirIdentity } | { ok: false }> {
  const stageDir = `${targetDir}.stage-${process.pid}-${randomBytes(6).toString("hex")}`;
  try {
    await mkdir(stageDir);
    await writeFile(path.join(stageDir, "owner.json"), JSON.stringify(record), "utf8");
    const stagedInfo = await stat(stageDir);
    // Avoid overwriting a legacy empty directory left by an older version.
    if (await stat(targetDir).catch(() => null)) {
      await rm(stageDir, { recursive: true, force: true }).catch(() => {});
      return { ok: false };
    }
    await rename(stageDir, targetDir);
    return { ok: true, identity: { dev: stagedInfo.dev, ino: stagedInfo.ino } };
  } catch (error) {
    await rm(stageDir, { recursive: true, force: true }).catch(() => {});
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === "EEXIST" || code === "ENOTEMPTY" || code === "EISDIR") {
      return { ok: false };
    }
    throw error;
  }
}

/**
 * Coordinates initial lock publication, stale reclamation, owner renewal, and release under an
 * owned `${lockDir}.reclaim.lock` mutex with inode + token verification on both entry and release.
 */
async function withReclaimMutex<T>(
  lockDir: string,
  work: (assertReclaimHeld: () => Promise<boolean>) => Promise<T>,
  waitMs = 2_000,
): Promise<{ acquired: boolean; value?: T }> {
  const reclaimLock = `${lockDir}.reclaim.lock`;
  const reclaimOwnerFile = path.join(reclaimLock, "owner.json");
  const reclaimToken = `${process.pid}-${randomBytes(8).toString("hex")}`;
  const deadline = Date.now() + waitMs;
  let acquiredReclaimStat: DirIdentity;

  while (true) {
    const published = await tryPublishOwnedDir(reclaimLock, {
      token: reclaimToken,
      pid: process.pid,
      updatedAt: Date.now(),
    }).catch(() => null);
    if (published === null) return { acquired: false };
    if (published.ok) {
      acquiredReclaimStat = published.identity;
      break;
    }

    const [info, owner] = await Promise.all([
      stat(reclaimLock).catch(() => null),
      readOwnerRecord(reclaimOwnerFile),
    ]);
    const reclaimStale = owner
      ? !isProcessAlive(owner.pid) || Date.now() - owner.updatedAt > RECLAIM_LOCK_STALE_MS
      : Boolean(info && Date.now() - info.mtimeMs > OWNERLESS_RECLAIM_GRACE_MS);
    if (reclaimStale && info) {
      // Re-verify identity immediately before reclaiming a dead/stale `.reclaim.lock`.
      const [curInfo, curOwner] = await Promise.all([
        stat(reclaimLock).catch(() => null),
        readOwnerRecord(reclaimOwnerFile),
      ]);
      const sameOwner = owner ? curOwner?.token === owner.token : curOwner === null;
      if (curInfo && sameDirIdentity(curInfo, info) && sameOwner) {
        await rm(reclaimLock, { recursive: true, force: true }).catch(() => {});
        if (waitMs > 0 && Date.now() < deadline) continue;
        return { acquired: false };
      }
    }
    if (waitMs <= 0 || Date.now() >= deadline) return { acquired: false };
    await new Promise((resolve) => setTimeout(resolve, 10));
  }

  const assertReclaimHeld = async (): Promise<boolean> => {
    const [curInfo, curOwner] = await Promise.all([
      stat(reclaimLock).catch(() => null),
      readOwnerRecord(reclaimOwnerFile),
    ]);
    return Boolean(
      curInfo && sameDirIdentity(curInfo, acquiredReclaimStat) && curOwner && curOwner.token === reclaimToken,
    );
  };

  try {
    return { acquired: true, value: await work(assertReclaimHeld) };
  } finally {
    if (await assertReclaimHeld()) {
      await rm(reclaimLock, { recursive: true, force: true }).catch(() => {});
    }
  }
}

/**
 * Reclaims a stale lock directory strictly inside the owned `.reclaim.lock` mutex, verifying both
 * mutex ownership and stale target identity right before removal.
 */
async function tryReclaimStaleLock(
  lockDir: string,
  ownerFile: string,
  expectedToken: string | null,
  staleMs: number,
): Promise<boolean> {
  const result = await withReclaimMutex(
    lockDir,
    async (assertReclaimHeld) => {
      try {
        const check = await isLockStale(lockDir, ownerFile, staleMs);
        if (!check.stale) return false;
        if (expectedToken !== null && check.observedToken !== expectedToken) return false;
        if (expectedToken === null && check.observedToken !== null) return false;
        const targetInfo = await stat(lockDir).catch(() => null);
        if (!targetInfo) return false;
        if (!(await assertReclaimHeld())) return false;
        const [curInfo, curOwner] = await Promise.all([
          stat(lockDir).catch(() => null),
          readOwnerRecord(ownerFile),
        ]);
        const tokenMatches = expectedToken !== null ? curOwner?.token === expectedToken : curOwner === null;
        if (!curInfo || !sameDirIdentity(curInfo, targetInfo) || !tokenMatches) return false;
        if (!(await assertReclaimHeld())) return false;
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
    const publishAttempt = await withReclaimMutex(
      lockDir,
      async (assertReclaimHeld) => {
        if (!(await assertReclaimHeld())) return null;
        const published = await tryPublishOwnedDir(lockDir, {
          token,
          pid: process.pid,
          updatedAt: Date.now(),
        });
        return published.ok ? published.identity : null;
      },
      Math.min(200, Math.max(0, deadline - Date.now())),
    );
    if (publishAttempt.acquired && publishAttempt.value) {
      acquiredStat = publishAttempt.value;
      break;
    }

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
        await withReclaimMutex(lockDir, async (assertReclaimHeld) => {
          if (released || ownershipLost) return;
          if (!(await isStillOwnedOnDisk()) || !(await assertReclaimHeld())) {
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
      if (await isStillOwnedOnDisk()) {
        // Wait long enough for any orphaned `.reclaim.lock` to expire so release never silently abandons the lock.
        const releaseResult = await withReclaimMutex(
          lockDir,
          async (assertReclaimHeld) => {
            if ((await isStillOwnedOnDisk()) && (await assertReclaimHeld())) {
              await rm(lockDir, { recursive: true, force: true }).catch(() => {});
            }
          },
          RECLAIM_LOCK_STALE_MS + 2_000,
        );
        if (!releaseResult.acquired && (await isStillOwnedOnDisk())) {
          console.warn(`[design-canvas] Failed to acquire reclaim mutex while releasing lock ${lockDir}`);
        }
      }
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
