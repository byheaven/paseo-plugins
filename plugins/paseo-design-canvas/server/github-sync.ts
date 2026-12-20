import { createHash, randomBytes } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  type DesignSyncState,
  type DesignSyncStatus,
  isOpen,
  REMOTE_CATALOG_PATH,
  type RemoteCatalogFile,
  slugSchema,
} from "../shared/design";
import type { ArtboardView, RepoPolicyStatus, SyncDesignOutcome } from "../shared/rpc";
import type { DesignCanvasConfig } from "../shared/settings";
import {
  checkRepoPublishPolicy,
  type CommandRunner,
  defaultCommandRunner,
  type DetectedGitHubRepo,
  detectGitHubRepo,
  resolveGitIdentity,
} from "./github-guard";
import {
  mergeRemoteScopeIntoLocalCatalog,
  parseRemoteCatalogStrict,
  serializeRemoteCatalog,
} from "./home-catalog";
import { inlineBundleHtmlFromMemory, prepareHtmlForPngExport } from "./inline";
import { PathError, resolvePaseoHome } from "./paths";
import * as store from "./store";
import {
  captureDesignSnapshot,
  type DesignSnapshot,
  installBundleAtomically,
  MAX_BUNDLE_BYTES,
  type ParsedRemoteBundle,
  parseRemoteDesignBundle,
  SharedDependencyConflictError,
  TargetDirectoryCollisionError,
} from "./sync-bundle";

export const DESIGN_CANVAS_BRANCH = "design-canvas";
export const DESIGNS_TREE_PREFIX = "designs";
export const SNAPSHOTS_TREE_PREFIX = "snapshots";
const MAX_PUSH_RETRIES = 3;
const STALE_LOCK_MS = 5 * 60_000;
const LOCK_RENEW_MS = 30_000;

export class SyncTransportError extends Error {}

export type ThreeWayDecision =
  | "noop"
  | "baseline_aligned"
  | "push_local"
  | "pull_remote"
  | "conflict"
  | "remote_deleted_conflict"
  | "local_missing_remote_exists";

export interface ThreeWayIdentityContext {
  baselineDesignId?: string | null;
  localDesignId?: string | null;
  remoteDesignId?: string | null;
}

/**
 * Pure 3-way content-digest classifier (B = last synced baseline, L = local, R = remote) bound to
 * design identity. Guarantees zero silent overwrites when both sides diverged, refuses silent
 * resurrection after explicit remote deletion, and refuses cross-design slug collisions.
 */
export function classifyThreeWay(
  baselineDigest: string | null,
  localDigest: string | null,
  remoteDigest: string | null,
  ids?: ThreeWayIdentityContext,
): ThreeWayDecision {
  // Different design identities sharing a slug must always be resolved explicitly.
  if (ids?.localDesignId && ids?.remoteDesignId && ids.localDesignId !== ids.remoteDesignId) {
    return "conflict";
  }

  // If the local slug was recreated with a brand-new designId, it does NOT inherit the old design's baseline.
  const identityMismatchWithBaseline = Boolean(
    ids?.baselineDesignId && ids?.localDesignId && ids.baselineDesignId !== ids.localDesignId,
  );
  const effectiveBaseline = identityMismatchWithBaseline ? null : baselineDigest;

  if (localDigest && remoteDigest) {
    if (localDigest === remoteDigest) {
      return effectiveBaseline === localDigest ? "noop" : "baseline_aligned";
    }
    if (effectiveBaseline !== null && localDigest === effectiveBaseline && remoteDigest !== effectiveBaseline) {
      return "pull_remote";
    }
    if (effectiveBaseline !== null && localDigest !== effectiveBaseline && remoteDigest === effectiveBaseline) {
      return "push_local";
    }
    return "conflict";
  }
  if (localDigest && !remoteDigest) {
    // If this design previously synced to GitHub and disappeared remotely, surface an explicit conflict
    // instead of silently resurrecting a remote deletion.
    if (effectiveBaseline !== null) {
      return "remote_deleted_conflict";
    }
    return "push_local";
  }
  if (!localDigest && remoteDigest) {
    return baselineDigest !== null ? "local_missing_remote_exists" : "pull_remote";
  }
  return "noop";
}

export function hasUnresolvedConflict(state: DesignSyncState | undefined | null): boolean {
  if (!state) return false;
  return Boolean(
    state.unresolvedConflict ||
      state.lastStatus === "conflict" ||
      state.conflictRemoteCommit ||
      state.conflictRemoteDigest,
  );
}

function buildTransientFailureState(
  prev: DesignSyncState | undefined,
  repositoryId: string,
  transientStatus: DesignSyncStatus,
  error: string | null,
): DesignSyncState {
  const stillConflicted = hasUnresolvedConflict(prev);
  return {
    repositoryId,
    designId: prev?.designId,
    baseCommit: prev?.baseCommit ?? null,
    baseContentDigest: prev?.baseContentDigest ?? null,
    lastSuccessfulSyncAt: prev?.lastSuccessfulSyncAt ?? null,
    lastStatus: stillConflicted ? "conflict" : transientStatus,
    lastError: error ? error.slice(0, 500) : null,
    unresolvedConflict: stillConflicted,
    conflictReason: prev?.conflictReason ?? null,
    conflictLocalDigest: prev?.conflictLocalDigest ?? null,
    conflictRemoteCommit: prev?.conflictRemoteCommit ?? null,
    conflictRemoteDigest: prev?.conflictRemoteDigest ?? null,
  };
}

function within(base: string, target: string): boolean {
  const rel = path.relative(base, target);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Resolves `<PASEO_HOME>/design-canvas-sync/` with symlink-safe containment. */
export async function resolveSyncRootDir(paseoHome = resolvePaseoHome()): Promise<string> {
  const resolvedHome = path.resolve(paseoHome);
  try {
    const info = await lstat(resolvedHome);
    if (info.isSymbolicLink()) throw new PathError(`Refusing symlinked Paseo home: ${resolvedHome}`);
  } catch (error) {
    if (!isMissing(error)) throw error;
    await mkdir(resolvedHome, { recursive: true });
  }
  const realHome = await realpath(resolvedHome);
  const syncRoot = path.join(realHome, "design-canvas-sync");
  try {
    const info = await lstat(syncRoot);
    if (info.isSymbolicLink()) throw new PathError(`Refusing symlinked sync dir: ${syncRoot}`);
    if (!info.isDirectory()) throw new PathError(`Sync root is not a directory: ${syncRoot}`);
    const realSync = await realpath(syncRoot);
    if (!within(realHome, realSync)) throw new PathError(`Sync dir escapes Paseo home: ${syncRoot}`);
    return realSync;
  } catch (error) {
    if (!isMissing(error)) throw error;
    await mkdir(syncRoot).catch((mkdirErr) => {
      if ((mkdirErr as NodeJS.ErrnoException | null)?.code !== "EEXIST") throw mkdirErr;
    });
    const info = await lstat(syncRoot);
    if (info.isSymbolicLink() || !info.isDirectory()) throw new PathError(`Invalid sync dir: ${syncRoot}`);
    const realSync = await realpath(syncRoot);
    if (!within(realHome, realSync)) throw new PathError(`Sync dir escapes Paseo home: ${syncRoot}`);
    return realSync;
  }
}

export function repoSyncHash(repositoryId: string): string {
  return createHash("sha1").update(repositoryId.toLowerCase()).digest("hex").slice(0, 16);
}

const inProcessRepoLocks = new Map<string, Promise<unknown>>();

/**
 * Serializes all Git orphan-branch and PR Decision Card operations for a repository both in-process
 * and across processes via an owner-verified lockfile with heartbeat renewal.
 */
export async function withRepoLock<T>(
  repositoryId: string,
  paseoHome: string,
  task: () => Promise<T>,
): Promise<T> {
  const key = repositoryId.toLowerCase();
  const prev = inProcessRepoLocks.get(key) ?? Promise.resolve();
  const next = prev.then(
    () => runWithFsLock(key, paseoHome, task),
    () => runWithFsLock(key, paseoHome, task),
  );
  inProcessRepoLocks.set(key, next);
  const cleanup = () => {
    if (inProcessRepoLocks.get(key) === next) inProcessRepoLocks.delete(key);
  };
  next.then(cleanup, cleanup);
  return next;
}

async function runWithFsLock<T>(key: string, paseoHome: string, task: () => Promise<T>): Promise<T> {
  const syncRoot = await resolveSyncRootDir(paseoHome);
  const lockDir = path.join(syncRoot, `${repoSyncHash(key)}.lock`);
  const ownerFile = path.join(lockDir, "owner.json");
  const token = `${process.pid}-${randomBytes(8).toString("hex")}`;
  const deadline = Date.now() + 25_000;

  while (true) {
    try {
      await mkdir(lockDir);
      await writeFile(ownerFile, JSON.stringify({ token, pid: process.pid, updatedAt: Date.now() }), "utf8");
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException | null)?.code !== "EEXIST") throw error;
      let stale = false;
      try {
        const raw = await readFile(ownerFile, "utf8");
        const parsed = JSON.parse(raw) as { updatedAt?: number };
        if (typeof parsed.updatedAt === "number" && Date.now() - parsed.updatedAt > STALE_LOCK_MS) {
          stale = true;
        }
      } catch {
        const info = await stat(lockDir).catch(() => null);
        if (info && Date.now() - info.mtimeMs > STALE_LOCK_MS) stale = true;
      }
      if (stale) {
        await rm(lockDir, { recursive: true, force: true }).catch(() => {});
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for sync lock on ${key}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 60));
    }
  }

  const renewTimer = setInterval(() => {
    void writeFile(ownerFile, JSON.stringify({ token, pid: process.pid, updatedAt: Date.now() }), "utf8").catch(
      () => {},
    );
  }, LOCK_RENEW_MS);

  try {
    return await task();
  } finally {
    clearInterval(renewTimer);
    try {
      const raw = await readFile(ownerFile, "utf8");
      const parsed = JSON.parse(raw) as { token?: string };
      if (parsed.token === token) {
        await rm(lockDir, { recursive: true, force: true }).catch(() => {});
      }
    } catch {
      // Lock already removed or superseded by another owner after timeout.
    }
  }
}

/** Ensures an isolated bare Git transport repo exists for `repo` (never touching workspace repos or storing credentials). */
export async function ensureBareSyncRepo(
  repo: DetectedGitHubRepo,
  options?: { paseoHome?: string; runner?: CommandRunner },
): Promise<string> {
  const runner = options?.runner ?? defaultCommandRunner;
  const syncRoot = await resolveSyncRootDir(options?.paseoHome ?? resolvePaseoHome());
  const bareDir = path.join(syncRoot, `${repoSyncHash(repo.repositoryId)}.git`);
  const headFile = path.join(bareDir, "HEAD");

  let initialized = false;
  try {
    const info = await lstat(bareDir);
    if (info.isSymbolicLink()) throw new PathError(`Refusing symlinked bare sync repo: ${bareDir}`);
    initialized = (await lstat(headFile)).isFile();
  } catch (error) {
    if (!isMissing(error)) throw error;
  }

  if (!initialized) {
    await mkdir(bareDir, { recursive: true });
    const init = await runner.run("git", ["init", "--bare", bareDir]);
    if (init.exitCode !== 0) {
      throw new SyncTransportError(`Failed to initialize sync transport repo: ${init.stderr.trim()}`);
    }
  }

  const currentOrigin = await runner.run("git", ["--git-dir", bareDir, "remote", "get-url", "origin"]);
  if (currentOrigin.exitCode !== 0) {
    const add = await runner.run("git", ["--git-dir", bareDir, "remote", "add", "origin", repo.remoteUrl]);
    if (add.exitCode !== 0) {
      throw new SyncTransportError(`Failed to configure sync remote: ${add.stderr.trim()}`);
    }
  } else if (currentOrigin.stdout.trim() !== repo.remoteUrl) {
    const set = await runner.run("git", ["--git-dir", bareDir, "remote", "set-url", "origin", repo.remoteUrl]);
    if (set.exitCode !== 0) {
      throw new SyncTransportError(`Failed to update sync remote URL: ${set.stderr.trim()}`);
    }
  }

  // Ensure push URL always matches the validated fetch remote URL (prevents divergent pushurl hijacking).
  const currentPush = await runner.run("git", ["--git-dir", bareDir, "remote", "get-url", "--push", "origin"]);
  if (currentPush.exitCode === 0 && currentPush.stdout.trim() !== repo.remoteUrl) {
    const setPush = await runner.run("git", [
      "--git-dir",
      bareDir,
      "remote",
      "set-url",
      "--push",
      "origin",
      repo.remoteUrl,
    ]);
    if (setPush.exitCode !== 0) {
      throw new SyncTransportError(`Failed to align sync push URL: ${setPush.stderr.trim()}`);
    }
  }

  return bareDir;
}

const REMOTE_BRANCH_REF = `refs/remotes/origin/${DESIGN_CANVAS_BRANCH}`;

/** Fetches the remote `design-canvas` orphan branch into the isolated bare sync repo. */
export async function fetchDesignBranch(
  bareDir: string,
  runner: CommandRunner = defaultCommandRunner,
): Promise<{ commit: string | null; exists: boolean }> {
  const res = await runner.run("git", [
    "--git-dir",
    bareDir,
    "fetch",
    "--no-tags",
    "--",
    "origin",
    `+refs/heads/${DESIGN_CANVAS_BRANCH}:${REMOTE_BRANCH_REF}`,
  ]);

  if (res.exitCode !== 0) {
    const lower = res.stderr.toLowerCase();
    if (
      lower.includes("couldn't find remote ref") ||
      lower.includes("could not find remote ref")
    ) {
      await runner.run("git", ["--git-dir", bareDir, "update-ref", "-d", REMOTE_BRANCH_REF]).catch(() => {});
      return { commit: null, exists: false };
    }
    throw new SyncTransportError(res.stderr.trim() || "Failed to fetch design-canvas branch from origin");
  }

  const rev = await runner.run("git", ["--git-dir", bareDir, "rev-parse", "--verify", REMOTE_BRANCH_REF]);
  if (rev.exitCode !== 0 || !rev.stdout.trim()) {
    throw new SyncTransportError(`Fetched ${DESIGN_CANVAS_BRANCH} but could not resolve ref: ${rev.stderr.trim()}`);
  }
  return { commit: rev.stdout.trim(), exists: true };
}

/**
 * Lists valid design slugs stored under `designs/` at `commit`.
 * Strictly distinguishes an absent `designs/` directory from a Git read failure (which throws).
 */
export async function listRemoteDesignSlugs(
  bareDir: string,
  commit: string,
  runner: CommandRunner = defaultCommandRunner,
): Promise<string[]> {
  const checkTop = await runner.run("git", ["--git-dir", bareDir, "ls-tree", "-z", commit, "--", DESIGNS_TREE_PREFIX]);
  if (checkTop.exitCode !== 0) {
    throw new SyncTransportError(`Failed to inspect remote tree at ${commit.slice(0, 7)}: ${checkTop.stderr.trim()}`);
  }
  if (!checkTop.stdout.trim()) return [];

  const res = await runner.run("git", [
    "--git-dir",
    bareDir,
    "ls-tree",
    "-z",
    "--name-only",
    `${commit}:${DESIGNS_TREE_PREFIX}`,
  ]);
  if (res.exitCode !== 0) {
    throw new SyncTransportError(`Failed to list remote designs at ${commit.slice(0, 7)}: ${res.stderr.trim()}`);
  }
  return res.stdout
    .split("\0")
    .filter((name) => name.length > 0 && slugSchema.safeParse(name).success)
    .sort();
}

/**
 * Reads and validates a single design's portable files from `designs/<slug>/` at `commit`.
 * Checks blob sizes BEFORE buffering into memory and throws SyncTransportError on any Git failure
 * (never misclassifying read errors as missing remote designs).
 */
export async function readRemoteDesignBundle(
  bareDir: string,
  commit: string,
  slug: string,
  runner: CommandRunner = defaultCommandRunner,
): Promise<ParsedRemoteBundle | null> {
  const prefix = `${DESIGNS_TREE_PREFIX}/${slug}/`;
  const tree = await runner.run("git", [
    "--git-dir",
    bareDir,
    "ls-tree",
    "-l",
    "-r",
    "-z",
    commit,
    "--",
    `${DESIGNS_TREE_PREFIX}/${slug}`,
  ]);
  if (tree.exitCode !== 0) {
    throw new SyncTransportError(`Failed to inspect remote design "${slug}": ${tree.stderr.trim()}`);
  }
  if (!tree.stdout) return null;

  const entries = tree.stdout.split("\0").filter(Boolean);
  if (entries.length === 0) return null;

  const rawFiles = new Map<string, Buffer>();
  let totalBytes = 0;

  for (const entry of entries) {
    const tabIdx = entry.indexOf("\t");
    if (tabIdx === -1) continue;
    const meta = entry.slice(0, tabIdx).trim().split(/\s+/);
    const fullPath = entry.slice(tabIdx + 1);
    const mode = meta[0];
    const type = meta[1];
    const sha = meta[2];
    const sizeStr = meta[3];
    if (type !== "blob" || !sha || mode === "120000") continue;
    if (!fullPath.startsWith(prefix)) continue;

    const declaredSize = sizeStr && sizeStr !== "-" ? Number.parseInt(sizeStr, 10) : 0;
    if (Number.isFinite(declaredSize) && declaredSize > 0) {
      if (totalBytes + declaredSize > MAX_BUNDLE_BYTES) {
        throw new SyncTransportError(`Remote design "${slug}" exceeds ${MAX_BUNDLE_BYTES / 1024 / 1024} MB bundle limit`);
      }
    }

    const relPath = fullPath.slice(prefix.length);
    const remaining = Math.max(1, MAX_BUNDLE_BYTES - totalBytes);
    const blob = await runner.runBuffer("git", ["--git-dir", bareDir, "cat-file", "blob", sha], {
      maxBuffer: remaining + 1024,
    });
    if (blob.exitCode !== 0) {
      throw new SyncTransportError(`Failed to read remote blob ${fullPath}: ${blob.stderr.trim()}`);
    }
    totalBytes += blob.stdout.length;
    if (totalBytes > MAX_BUNDLE_BYTES) {
      throw new SyncTransportError(`Remote design "${slug}" exceeds ${MAX_BUNDLE_BYTES / 1024 / 1024} MB bundle limit`);
    }
    rawFiles.set(relPath, blob.stdout);
  }
  if (rawFiles.size === 0) return null;
  return parseRemoteDesignBundle(slug, rawFiles);
}

/** Reads a JSON file from `snapshots/<slug>/manifest.json` on `commit`, if present. */
export async function readRemoteJsonBlob(
  bareDir: string,
  commit: string,
  treePath: string,
  runner: CommandRunner = defaultCommandRunner,
): Promise<unknown | null> {
  const res = await runner.run("git", ["--git-dir", bareDir, "cat-file", "blob", `${commit}:${treePath}`]);
  if (res.exitCode !== 0) return null;
  try {
    return JSON.parse(res.stdout);
  } catch {
    return null;
  }
}

/** Reads raw bytes of a blob at `<commit>:<treePath>` (used to reuse verified unchanged PR PNGs). */
export async function readRemoteRawBlob(
  bareDir: string,
  commit: string,
  treePath: string,
  runner: CommandRunner = defaultCommandRunner,
): Promise<Buffer | null> {
  const res = await runner.runBuffer("git", ["--git-dir", bareDir, "cat-file", "blob", `${commit}:${treePath}`], {
    maxBuffer: 8 * 1024 * 1024,
  });
  if (res.exitCode !== 0) return null;
  return res.stdout;
}

export interface TreePrefixMutation {
  /** Directory prefix ending with `/` (e.g. `designs/checkout/` or `snapshots/checkout/`). */
  prefix: string;
  /** Replacement files relative to `prefix`, or `null` to delete everything under `prefix`. */
  files: ReadonlyMap<string, Buffer> | null;
}

export interface ExactFileMutation {
  /** Exact repository-relative path (e.g. `catalog/home.json`). Never removes sibling paths. */
  exactPath: string;
  /** Replacement bytes, or `null` to delete only `exactPath`. */
  data: Buffer | null;
}

export type BareTreeMutation = TreePrefixMutation | ExactFileMutation;

/**
 * Constructs a new Git commit on the isolated bare sync repo replacing ONLY the specified path
 * prefixes or exact file paths while preserving every other file in `parentCommit` (or creating an
 * orphan root commit when `parentCommit` is null). Uses a disposable `GIT_INDEX_FILE` — zero
 * working tree needed.
 */
export async function buildBareCommit(
  bareDir: string,
  parentCommit: string | null,
  mutations: readonly BareTreeMutation[],
  identity: { name: string; email: string },
  message: string,
  runner: CommandRunner = defaultCommandRunner,
): Promise<string> {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "paseo-dc-idx-"));
  const indexFile = path.join(tmpDir, "index");
  const env = {
    GIT_INDEX_FILE: indexFile,
    GIT_AUTHOR_NAME: identity.name,
    GIT_AUTHOR_EMAIL: identity.email,
    GIT_COMMITTER_NAME: identity.name,
    GIT_COMMITTER_EMAIL: identity.email,
  };

  try {
    if (parentCommit) {
      const readTree = await runner.run("git", ["--git-dir", bareDir, "read-tree", parentCommit], { env });
      if (readTree.exitCode !== 0) {
        throw new SyncTransportError(`git read-tree failed: ${readTree.stderr.trim()}`);
      }
    }

    const indexOps: string[] = [];

    if (parentCommit) {
      const existingList = await runner.run("git", ["--git-dir", bareDir, "ls-files", "-z"], { env });
      if (existingList.exitCode !== 0) {
        throw new SyncTransportError(`git ls-files failed: ${existingList.stderr.trim()}`);
      }
      const existingPaths = existingList.stdout.split("\0").filter(Boolean);
      for (const existingPath of existingPaths) {
        const matched = mutations.some((m) =>
          "exactPath" in m ? existingPath === m.exactPath : existingPath.startsWith(m.prefix),
        );
        if (matched) {
          indexOps.push(`0 0000000000000000000000000000000000000000\t${existingPath}`);
        }
      }
    }

    for (const mutation of mutations) {
      if ("exactPath" in mutation) {
        if (!mutation.data) continue;
        const hashed = await runner.run("git", ["--git-dir", bareDir, "hash-object", "-w", "--stdin"], {
          stdin: mutation.data,
        });
        if (hashed.exitCode !== 0 || !hashed.stdout.trim()) {
          throw new SyncTransportError(`git hash-object failed for ${mutation.exactPath}: ${hashed.stderr.trim()}`);
        }
        indexOps.push(`100644 ${hashed.stdout.trim()}\t${mutation.exactPath}`);
        continue;
      }
      if (!mutation.files) continue;
      const sorted = [...mutation.files.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
      for (const [relPath, data] of sorted) {
        const hashed = await runner.run("git", ["--git-dir", bareDir, "hash-object", "-w", "--stdin"], {
          stdin: data,
        });
        if (hashed.exitCode !== 0 || !hashed.stdout.trim()) {
          throw new SyncTransportError(`git hash-object failed for ${relPath}: ${hashed.stderr.trim()}`);
        }
        const blobSha = hashed.stdout.trim();
        indexOps.push(`100644 ${blobSha}\t${mutation.prefix}${relPath}`);
      }
    }

    if (indexOps.length > 0) {
      const update = await runner.run("git", ["--git-dir", bareDir, "update-index", "--index-info"], {
        env,
        stdin: `${indexOps.join("\n")}\n`,
      });
      if (update.exitCode !== 0) {
        throw new SyncTransportError(`git update-index failed: ${update.stderr.trim()}`);
      }
    }

    const tree = await runner.run("git", ["--git-dir", bareDir, "write-tree"], { env });
    if (tree.exitCode !== 0 || !tree.stdout.trim()) {
      throw new SyncTransportError(`git write-tree failed: ${tree.stderr.trim()}`);
    }
    const treeSha = tree.stdout.trim();

    const commitArgs = [
      "--git-dir",
      bareDir,
      "commit-tree",
      treeSha,
      ...(parentCommit ? ["-p", parentCommit] : []),
      "-m",
      message,
    ];
    const commit = await runner.run("git", commitArgs, { env });
    if (commit.exitCode !== 0 || !commit.stdout.trim()) {
      throw new SyncTransportError(`git commit-tree failed: ${commit.stderr.trim()}`);
    }
    return commit.stdout.trim();
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

/** Pushes a commit strictly fast-forward (never force-pushing) to `refs/heads/design-canvas`. */
export async function pushDesignBranchFastForward(
  bareDir: string,
  commitSha: string,
  runner: CommandRunner = defaultCommandRunner,
): Promise<"ok" | "non_fast_forward"> {
  const push = await runner.run("git", [
    "--git-dir",
    bareDir,
    "push",
    "--",
    "origin",
    `${commitSha}:refs/heads/${DESIGN_CANVAS_BRANCH}`,
  ]);
  if (push.exitCode === 0) {
    await runner
      .run("git", ["--git-dir", bareDir, "update-ref", REMOTE_BRANCH_REF, commitSha])
      .catch(() => {});
    return "ok";
  }
  const lower = push.stderr.toLowerCase();
  if (
    lower.includes("non-fast-forward") ||
    lower.includes("fetch first") ||
    lower.includes("already exists") ||
    lower.includes("[rejected]")
  ) {
    return "non_fast_forward";
  }
  throw new SyncTransportError(push.stderr.trim() || "Failed to push design-canvas branch");
}

async function persistSyncStates(
  storageRoot: string,
  updates: ReadonlyMap<string, DesignSyncState>,
  meta?: store.CanvasMetaUpdate,
): Promise<void> {
  if (updates.size === 0) return;
  await store.updateCanvasMetadata(
    storageRoot,
    (current) => {
      const nextSync = { ...(current.syncState ?? {}) };
      for (const [slug, state] of updates.entries()) {
        nextSync[slug] = state;
      }
      return { ...current, syncState: nextSync };
    },
    meta,
  );
}

export interface SyncWorkspaceInput {
  storageRoot: string;
  workspaceRoot: string;
  workspaceId?: string | null;
  config: DesignCanvasConfig;
  /** Optional dynamic config getter re-checked inside the lock before committing/pushing. */
  getConfig?: () => DesignCanvasConfig;
  slug?: string;
  allowPullNew?: boolean;
  automatic?: boolean;
  paseoHome?: string;
  runner?: CommandRunner;
  now?: () => number;
  remoteOverride?: { remoteUrl: string; nameWithOwner: string; defaultBranch?: string | null };
}

export interface SyncWorkspaceResult {
  repositoryId: string | null;
  policy: RepoPolicyStatus;
  policyReason: string | null;
  remoteCommit: string | null;
  results: SyncDesignOutcome[];
}

/**
 * Executes 3-way content-digest sync (`B / L / R`) between local `<storageRoot>` and the repo's
 * `design-canvas` orphan branch for one slug or all slugs. Re-verifies live visibility policy
 * before every write, preserves unresolved conflicts across network failures, and never mutates
 * the business repository's working tree.
 */
export async function syncWorkspaceDesigns(input: SyncWorkspaceInput): Promise<SyncWorkspaceResult> {
  const runner = input.runner ?? defaultCommandRunner;
  const now = input.now ?? Date.now;
  const paseoHome = input.paseoHome ?? resolvePaseoHome();
  const readLatestConfig = () => input.getConfig?.() ?? input.config;

  const repo = await detectGitHubRepo(input.workspaceRoot, {
    runner,
    remoteOverride: input.remoteOverride,
  });

  // Always verify fresh live visibility before any remote sync/push (never trust stale cache for writes).
  const initialPolicy = await checkRepoPublishPolicy(repo, readLatestConfig(), {
    runner,
    now,
    refreshVisibility: true,
    paseoHome,
  });

  if (!repo || !initialPolicy.allowed || (input.automatic && !initialPolicy.autoAllowed)) {
    const blockedStatus: DesignSyncStatus =
      initialPolicy.policy === "blocked_public"
        ? "public_blocked"
        : initialPolicy.policy === "blocked_unknown"
          ? "offline"
          : "local_only";
    const targetSlugs = input.slug ? [input.slug] : await store.listSlugs(input.storageRoot).catch(() => []);
    if (repo && targetSlugs.length > 0 && (await store.isInitialized(input.storageRoot).catch(() => false))) {
      const existing = await store.readCanvasFileStrict(input.storageRoot).catch(() => null);
      const updates = new Map<string, DesignSyncState>();
      for (const slug of targetSlugs) {
        updates.set(
          slug,
          buildTransientFailureState(existing?.syncState?.[slug], repo.repositoryId, blockedStatus, initialPolicy.reason),
        );
      }
      await persistSyncStates(input.storageRoot, updates, {
        workspaceId: input.workspaceId,
        workspaceRoot: input.workspaceRoot,
      }).catch(() => {});
    }
    return {
      repositoryId: repo?.repositoryId ?? null,
      policy: initialPolicy.policy,
      policyReason: initialPolicy.reason,
      remoteCommit: null,
      results: targetSlugs.map((slug) => ({
        slug,
        action: "blocked",
        commit: null,
        error: initialPolicy.reason,
      })),
    };
  }

  return withRepoLock(repo.repositoryId, paseoHome, async () => {
    const bareDir = await ensureBareSyncRepo(repo, { paseoHome, runner });
    const identity = await resolveGitIdentity(input.workspaceRoot, runner);
    const meta: store.CanvasMetaUpdate = {
      workspaceId: input.workspaceId,
      workspaceRoot: input.workspaceRoot,
    };

    for (let attempt = 1; attempt <= MAX_PUSH_RETRIES; attempt++) {
      // Re-verify latest settings and visibility policy inside the lock on every attempt.
      const currentPolicy = await checkRepoPublishPolicy(repo, readLatestConfig(), {
        runner,
        now,
        refreshVisibility: attempt > 1,
        paseoHome,
      });
      if (!currentPolicy.allowed || (input.automatic && !currentPolicy.autoAllowed)) {
        return {
          repositoryId: repo.repositoryId,
          policy: currentPolicy.policy,
          policyReason: currentPolicy.reason,
          remoteCommit: null,
          results: [],
        };
      }

      let fetched: { commit: string | null; exists: boolean };
      let remoteSlugs: Set<string>;
      try {
        fetched = await fetchDesignBranch(bareDir, runner);
        remoteSlugs = new Set(
          fetched.commit ? await listRemoteDesignSlugs(bareDir, fetched.commit, runner) : [],
        );
      } catch (error) {
        const message = describe(error);
        const slugs = input.slug ? [input.slug] : await store.listSlugs(input.storageRoot).catch(() => []);
        if (slugs.length > 0 && (await store.isInitialized(input.storageRoot).catch(() => false))) {
          const canvas = await store.readCanvasFileStrict(input.storageRoot).catch(() => null);
          const updates = new Map<string, DesignSyncState>();
          for (const slug of slugs) {
            updates.set(
              slug,
              buildTransientFailureState(canvas?.syncState?.[slug], repo.repositoryId, "offline", message),
            );
          }
          await persistSyncStates(input.storageRoot, updates, meta).catch(() => {});
        }
        return {
          repositoryId: repo.repositoryId,
          policy: currentPolicy.policy,
          policyReason: message,
          remoteCommit: null,
          results: slugs.map((slug) => ({ slug, action: "error", commit: null, error: message })),
        };
      }

      const remoteCommit = fetched.commit;
      const canvas = await store.readCanvasFileStrict(input.storageRoot).catch(() => null);
      const localSlugs = new Set(await store.listSlugs(input.storageRoot).catch(() => []));

      const candidateSlugs = new Set<string>();
      if (input.slug) {
        candidateSlugs.add(input.slug);
      } else {
        for (const s of localSlugs) candidateSlugs.add(s);
        if (input.allowPullNew !== false) {
          for (const s of remoteSlugs) candidateSlugs.add(s);
        }
      }

      const toPush: Array<{ slug: string; snapshot: DesignSnapshot }> = [];
      const outcomes: SyncDesignOutcome[] = [];
      const stateUpdates = new Map<string, DesignSyncState>();

      for (const slug of [...candidateSlugs].sort()) {
        const prevState =
          canvas?.syncState?.[slug]?.repositoryId === repo.repositoryId ? canvas.syncState[slug] : undefined;
        const baselineDigest = prevState?.baseContentDigest ?? null;

        let localSnap: DesignSnapshot | null = null;
        if (localSlugs.has(slug)) {
          try {
            localSnap = await captureDesignSnapshot(input.storageRoot, slug, { now });
          } catch (error) {
            const msg = describe(error);
            outcomes.push({ slug, action: "error", commit: remoteCommit, error: msg });
            stateUpdates.set(
              slug,
              buildTransientFailureState(prevState, repo.repositoryId, "error", msg),
            );
            continue;
          }
        }

        let remoteBundle: ParsedRemoteBundle | null = null;
        if (remoteCommit && remoteSlugs.has(slug)) {
          try {
            remoteBundle = await readRemoteDesignBundle(bareDir, remoteCommit, slug, runner);
          } catch (error) {
            const msg = describe(error);
            outcomes.push({ slug, action: "error", commit: remoteCommit, error: msg });
            stateUpdates.set(
              slug,
              buildTransientFailureState(prevState, repo.repositoryId, "error", msg),
            );
            continue;
          }
        }

        const decision = classifyThreeWay(
          baselineDigest,
          localSnap?.contentDigest ?? null,
          remoteBundle?.contentDigest ?? null,
          {
            baselineDesignId: prevState?.designId ?? null,
            localDesignId: localSnap?.designId ?? null,
            remoteDesignId: remoteBundle?.designId ?? null,
          },
        );

        if (decision === "noop" || decision === "baseline_aligned") {
          const digest = localSnap?.contentDigest ?? remoteBundle?.contentDigest ?? baselineDigest;
          if (digest && (decision === "baseline_aligned" || prevState?.lastStatus !== "synced" || hasUnresolvedConflict(prevState))) {
            stateUpdates.set(slug, {
              repositoryId: repo.repositoryId,
              designId: localSnap?.designId ?? remoteBundle?.designId ?? prevState?.designId,
              baseCommit: remoteCommit ?? prevState?.baseCommit ?? null,
              baseContentDigest: digest,
              lastSuccessfulSyncAt: now(),
              lastStatus: "synced",
              lastError: null,
              unresolvedConflict: false,
              conflictReason: null,
              conflictLocalDigest: null,
              conflictRemoteCommit: null,
              conflictRemoteDigest: null,
            });
          }
          outcomes.push({ slug, action: decision, commit: remoteCommit, error: null });
          continue;
        }

        if (decision === "local_missing_remote_exists") {
          outcomes.push({
            slug,
            action: "local_missing_remote_exists",
            commit: remoteCommit,
            error: "Design exists on GitHub but was removed or trashed locally; remote copy left untouched.",
          });
          continue;
        }

        if (decision === "conflict" || decision === "remote_deleted_conflict") {
          const msg =
            decision === "remote_deleted_conflict"
              ? "Design was deleted on GitHub since your last sync. Choose Keep local to re-publish or remove it locally."
              : "Both local and GitHub copies changed independently (or have different design IDs). Choose Keep local or Accept remote to resolve.";
          stateUpdates.set(slug, {
            repositoryId: repo.repositoryId,
            designId: localSnap?.designId ?? prevState?.designId,
            baseCommit: prevState?.baseCommit ?? null,
            baseContentDigest: baselineDigest,
            lastSuccessfulSyncAt: prevState?.lastSuccessfulSyncAt ?? null,
            lastStatus: "conflict",
            lastError: msg,
            unresolvedConflict: true,
            conflictReason: msg,
            conflictLocalDigest: localSnap?.contentDigest ?? null,
            conflictRemoteCommit: remoteCommit,
            conflictRemoteDigest: remoteBundle?.contentDigest ?? null,
          });
          outcomes.push({ slug, action: "conflict", commit: remoteCommit, error: msg });
          continue;
        }

        if (decision === "pull_remote" && remoteBundle) {
          if (!localSnap && input.allowPullNew === false) {
            outcomes.push({ slug, action: "noop", commit: remoteCommit, error: null });
            continue;
          }
          try {
            await installBundleAtomically(input.storageRoot, slug, remoteBundle.files, {
              mode: localSnap ? "replace-existing" : "create-new",
              expectedExistingDigest: localSnap?.contentDigest ?? null,
              allowOverwriteShared: false,
              meta,
            });
            // Re-capture installed snapshot to verify local disk matches the exact remote digest before advancing baseline.
            const verified = await captureDesignSnapshot(input.storageRoot, slug, { now });
            if (verified.contentDigest !== remoteBundle.contentDigest) {
              const msg = "Installed copy differs from remote digest after shared dependency check; resolve conflict explicitly.";
              stateUpdates.set(slug, {
                repositoryId: repo.repositoryId,
                designId: remoteBundle.designId ?? prevState?.designId,
                baseCommit: prevState?.baseCommit ?? null,
                baseContentDigest: baselineDigest,
                lastSuccessfulSyncAt: prevState?.lastSuccessfulSyncAt ?? null,
                lastStatus: "conflict",
                lastError: msg,
                unresolvedConflict: true,
                conflictReason: msg,
                conflictLocalDigest: verified.contentDigest,
                conflictRemoteCommit: remoteCommit,
                conflictRemoteDigest: remoteBundle.contentDigest,
              });
              outcomes.push({ slug, action: "conflict", commit: remoteCommit, error: msg });
              continue;
            }
            stateUpdates.set(slug, {
              repositoryId: repo.repositoryId,
              designId: remoteBundle.designId ?? prevState?.designId,
              baseCommit: remoteCommit,
              baseContentDigest: remoteBundle.contentDigest,
              lastSuccessfulSyncAt: now(),
              lastStatus: "synced",
              lastError: null,
              unresolvedConflict: false,
              conflictReason: null,
              conflictLocalDigest: null,
              conflictRemoteCommit: null,
              conflictRemoteDigest: null,
            });
            outcomes.push({ slug, action: "pulled", commit: remoteCommit, error: null });
          } catch (error) {
            const msg = describe(error);
            if (error instanceof SharedDependencyConflictError || error instanceof TargetDirectoryCollisionError) {
              stateUpdates.set(slug, {
                repositoryId: repo.repositoryId,
                designId: localSnap?.designId ?? remoteBundle.designId ?? prevState?.designId,
                baseCommit: prevState?.baseCommit ?? null,
                baseContentDigest: baselineDigest,
                lastSuccessfulSyncAt: prevState?.lastSuccessfulSyncAt ?? null,
                lastStatus: "conflict",
                lastError: msg,
                unresolvedConflict: true,
                conflictReason: msg,
                conflictLocalDigest: localSnap?.contentDigest ?? null,
                conflictRemoteCommit: remoteCommit,
                conflictRemoteDigest: remoteBundle.contentDigest,
              });
              outcomes.push({ slug, action: "conflict", commit: remoteCommit, error: msg });
            } else {
              stateUpdates.set(slug, buildTransientFailureState(prevState, repo.repositoryId, "error", msg));
              outcomes.push({ slug, action: "error", commit: remoteCommit, error: msg });
            }
          }
          continue;
        }

        if (decision === "push_local" && localSnap) {
          toPush.push({ slug, snapshot: localSnap });
        }
      }

      if (toPush.length === 0) {
        await persistSyncStates(input.storageRoot, stateUpdates, meta).catch(() => {});
        return {
          repositoryId: repo.repositoryId,
          policy: currentPolicy.policy,
          policyReason: null,
          remoteCommit,
          results: outcomes,
        };
      }

      const mutations: TreePrefixMutation[] = toPush.map(({ slug, snapshot }) => ({
        prefix: `${DESIGNS_TREE_PREFIX}/${slug}/`,
        files: snapshot.files,
      }));
      const slugList = toPush.map((item) => item.slug).join(", ");
      const newCommit = await buildBareCommit(
        bareDir,
        remoteCommit,
        mutations,
        identity,
        `design-canvas: sync ${slugList}`,
        runner,
      );
      const pushRes = await pushDesignBranchFastForward(bareDir, newCommit, runner);
      if (pushRes === "non_fast_forward") {
        if (attempt < MAX_PUSH_RETRIES) continue;
        for (const { slug, snapshot } of toPush) {
          const prevState = canvas?.syncState?.[slug];
          const msg = "Remote design-canvas branch changed concurrently during push; retry sync to reconcile.";
          stateUpdates.set(slug, {
            repositoryId: repo.repositoryId,
            designId: snapshot.designId ?? prevState?.designId,
            baseCommit: prevState?.baseCommit ?? null,
            baseContentDigest: prevState?.baseContentDigest ?? null,
            lastSuccessfulSyncAt: prevState?.lastSuccessfulSyncAt ?? null,
            lastStatus: "conflict",
            lastError: msg,
            unresolvedConflict: true,
            conflictReason: msg,
            conflictLocalDigest: snapshot.contentDigest,
            conflictRemoteCommit: remoteCommit,
            conflictRemoteDigest: null,
          });
          outcomes.push({ slug, action: "conflict", commit: remoteCommit, error: msg });
        }
        await persistSyncStates(input.storageRoot, stateUpdates, meta).catch(() => {});
        return {
          repositoryId: repo.repositoryId,
          policy: currentPolicy.policy,
          policyReason: null,
          remoteCommit,
          results: outcomes,
        };
      }

      for (const { slug, snapshot } of toPush) {
        stateUpdates.set(slug, {
          repositoryId: repo.repositoryId,
          designId: snapshot.designId ?? undefined,
          baseCommit: newCommit,
          baseContentDigest: snapshot.contentDigest,
          lastSuccessfulSyncAt: now(),
          lastStatus: "synced",
          lastError: null,
          unresolvedConflict: false,
          conflictReason: null,
          conflictLocalDigest: null,
          conflictRemoteCommit: null,
          conflictRemoteDigest: null,
        });
        outcomes.push({ slug, action: "pushed", commit: newCommit, error: null });
      }
      await persistSyncStates(input.storageRoot, stateUpdates, meta);
      return {
        repositoryId: repo.repositoryId,
        policy: currentPolicy.policy,
        policyReason: null,
        remoteCommit: newCommit,
        results: outcomes,
      };
    }

    return {
      repositoryId: repo.repositoryId,
      policy: initialPolicy.policy,
      policyReason: "Sync exhausted fast-forward retries",
      remoteCommit: null,
      results: [],
    };
  });
}

/**
 * Resolves a recorded sync conflict explicitly while verifying that neither the remote target nor
 * local version changed silently since the conflict was presented to the user.
 */
export async function resolveDesignConflict(input: {
  storageRoot: string;
  workspaceRoot: string;
  workspaceId?: string | null;
  config: DesignCanvasConfig;
  getConfig?: () => DesignCanvasConfig;
  slug: string;
  strategy: "keep-local" | "accept-remote";
  expectedRemoteCommit?: string | null;
  expectedRemoteDigest?: string | null;
  expectedLocalDigest?: string | null;
  paseoHome?: string;
  runner?: CommandRunner;
  now?: () => number;
  remoteOverride?: { remoteUrl: string; nameWithOwner: string; defaultBranch?: string | null };
}): Promise<{ slug: string; action: "pushed" | "pulled" | "noop"; commit: string | null }> {
  const runner = input.runner ?? defaultCommandRunner;
  const now = input.now ?? Date.now;
  const paseoHome = input.paseoHome ?? resolvePaseoHome();
  const readLatestConfig = () => input.getConfig?.() ?? input.config;

  const repo = await detectGitHubRepo(input.workspaceRoot, { runner, remoteOverride: input.remoteOverride });
  const policy = await checkRepoPublishPolicy(repo, readLatestConfig(), { runner, now, refreshVisibility: true, paseoHome });
  if (!repo || !policy.allowed) {
    throw new Error(policy.reason ?? "GitHub sync is not allowed for this repository.");
  }

  return withRepoLock(repo.repositoryId, paseoHome, async () => {
    const bareDir = await ensureBareSyncRepo(repo, { paseoHome, runner });
    const identity = await resolveGitIdentity(input.workspaceRoot, runner);
    const meta: store.CanvasMetaUpdate = { workspaceId: input.workspaceId, workspaceRoot: input.workspaceRoot };

    const canvas = await store.readCanvasFileStrict(input.storageRoot).catch(() => null);
    const recorded =
      canvas?.syncState?.[input.slug]?.repositoryId === repo.repositoryId ? canvas.syncState[input.slug] : undefined;
    if (!hasUnresolvedConflict(recorded)) {
      throw new Error(`Design "${input.slug}" has no active sync conflict to resolve. Run Sync first.`);
    }

    const expectedRemoteDigest =
      input.expectedRemoteDigest !== undefined ? input.expectedRemoteDigest : (recorded?.conflictRemoteDigest ?? null);
    const expectedLocalDigest =
      input.expectedLocalDigest !== undefined ? input.expectedLocalDigest : (recorded?.conflictLocalDigest ?? null);

    for (let attempt = 1; attempt <= MAX_PUSH_RETRIES; attempt++) {
      const freshPolicy = await checkRepoPublishPolicy(repo, readLatestConfig(), {
        runner,
        now,
        refreshVisibility: attempt > 1,
        paseoHome,
      });
      if (!freshPolicy.allowed) throw new Error(freshPolicy.reason ?? "GitHub sync is not allowed.");

      const fetched = await fetchDesignBranch(bareDir, runner);
      const remoteBundle = fetched.commit
        ? await readRemoteDesignBundle(bareDir, fetched.commit, input.slug, runner)
        : null;
      const currentRemoteDigest = remoteBundle?.contentDigest ?? null;

      // Reject if the remote copy of THIS slug changed since the user inspected the conflict.
      if (expectedRemoteDigest !== currentRemoteDigest) {
        await persistSyncStates(
          input.storageRoot,
          new Map([
            [
              input.slug,
              {
                repositoryId: repo.repositoryId,
                designId: recorded?.designId,
                baseCommit: recorded?.baseCommit ?? null,
                baseContentDigest: recorded?.baseContentDigest ?? null,
                lastSuccessfulSyncAt: recorded?.lastSuccessfulSyncAt ?? null,
                lastStatus: "conflict",
                lastError: "GitHub copy changed again before conflict resolution finished; review and retry.",
                unresolvedConflict: true,
                conflictReason: "GitHub copy changed again before conflict resolution finished.",
                conflictLocalDigest: recorded?.conflictLocalDigest ?? null,
                conflictRemoteCommit: fetched.commit,
                conflictRemoteDigest: currentRemoteDigest,
              },
            ],
          ]),
          meta,
        ).catch(() => {});
        throw new Error("GitHub copy of this design changed while resolving the conflict. Review the updated state and retry.");
      }

      if (input.strategy === "accept-remote") {
        if (!fetched.commit || !remoteBundle) {
          throw new Error(`Design "${input.slug}" does not exist on remote branch ${DESIGN_CANVAS_BRANCH}.`);
        }
        const localExists = (await store.listSlugs(input.storageRoot).catch(() => [] as string[])).includes(input.slug);
        await installBundleAtomically(input.storageRoot, input.slug, remoteBundle.files, {
          mode: localExists ? "replace-existing" : "create-new",
          expectedExistingDigest: localExists ? expectedLocalDigest : null,
          allowOverwriteShared: true,
          meta,
        });
        await persistSyncStates(
          input.storageRoot,
          new Map([
            [
              input.slug,
              {
                repositoryId: repo.repositoryId,
                designId: remoteBundle.designId ?? recorded?.designId,
                baseCommit: fetched.commit,
                baseContentDigest: remoteBundle.contentDigest,
                lastSuccessfulSyncAt: now(),
                lastStatus: "synced",
                lastError: null,
                unresolvedConflict: false,
                conflictReason: null,
                conflictLocalDigest: null,
                conflictRemoteCommit: null,
                conflictRemoteDigest: null,
              },
            ],
          ]),
          meta,
        );
        return { slug: input.slug, action: "pulled", commit: fetched.commit };
      }

      // keep-local
      const snapshot = await captureDesignSnapshot(input.storageRoot, input.slug, { now });
      if (expectedLocalDigest && snapshot.contentDigest !== expectedLocalDigest) {
        throw new Error("Local copy changed after the conflict was detected; sync again before keeping local.");
      }

      const newCommit = await buildBareCommit(
        bareDir,
        fetched.commit,
        [{ prefix: `${DESIGNS_TREE_PREFIX}/${input.slug}/`, files: snapshot.files }],
        identity,
        `design-canvas: resolve conflict keeping local ${input.slug}`,
        runner,
      );
      const pushed = await pushDesignBranchFastForward(bareDir, newCommit, runner);
      if (pushed === "non_fast_forward") {
        if (attempt < MAX_PUSH_RETRIES) continue;
        throw new Error("Remote branch changed concurrently while resolving conflict; try again.");
      }
      await persistSyncStates(
        input.storageRoot,
        new Map([
          [
            input.slug,
            {
              repositoryId: repo.repositoryId,
              designId: snapshot.designId ?? undefined,
              baseCommit: newCommit,
              baseContentDigest: snapshot.contentDigest,
              lastSuccessfulSyncAt: now(),
              lastStatus: "synced",
              lastError: null,
              unresolvedConflict: false,
              conflictReason: null,
              conflictLocalDigest: null,
              conflictRemoteCommit: null,
              conflictRemoteDigest: null,
            },
          ],
        ]),
        meta,
      );
      return { slug: input.slug, action: "pushed", commit: newCommit };
    }
    return { slug: input.slug, action: "noop", commit: null };
  });
}

/**
 * Explicitly deletes `designs/<slug>/` and `snapshots/<slug>/` from the remote `design-canvas`
 * branch. Verifies remote version matches `expectedRemoteCommit` (when provided) so unseen remote
 * edits are never silently wiped. Never invoked automatically by local `trashDesign()`.
 */
export async function deleteRemoteDesignBundle(input: {
  storageRoot: string;
  workspaceRoot: string;
  workspaceId?: string | null;
  config: DesignCanvasConfig;
  getConfig?: () => DesignCanvasConfig;
  slug: string;
  expectedRemoteCommit?: string | null;
  paseoHome?: string;
  runner?: CommandRunner;
  now?: () => number;
  remoteOverride?: { remoteUrl: string; nameWithOwner: string; defaultBranch?: string | null };
}): Promise<{ slug: string; deleted: boolean; commit: string | null }> {
  const runner = input.runner ?? defaultCommandRunner;
  const now = input.now ?? Date.now;
  const paseoHome = input.paseoHome ?? resolvePaseoHome();
  const readLatestConfig = () => input.getConfig?.() ?? input.config;

  const repo = await detectGitHubRepo(input.workspaceRoot, { runner, remoteOverride: input.remoteOverride });
  const policy = await checkRepoPublishPolicy(repo, readLatestConfig(), { runner, now, refreshVisibility: true, paseoHome });
  if (!repo || !policy.allowed) {
    throw new Error(policy.reason ?? "GitHub sync is not allowed for this repository.");
  }

  return withRepoLock(repo.repositoryId, paseoHome, async () => {
    const bareDir = await ensureBareSyncRepo(repo, { paseoHome, runner });
    const identity = await resolveGitIdentity(input.workspaceRoot, runner);
    const canvas = await store.readCanvasFileStrict(input.storageRoot).catch(() => null);
    const recorded =
      canvas?.syncState?.[input.slug]?.repositoryId === repo.repositoryId ? canvas.syncState[input.slug] : undefined;

    for (let attempt = 1; attempt <= MAX_PUSH_RETRIES; attempt++) {
      const fetched = await fetchDesignBranch(bareDir, runner);
      if (!fetched.commit) return { slug: input.slug, deleted: false, commit: null };
      const remoteBundle = await readRemoteDesignBundle(bareDir, fetched.commit, input.slug, runner);
      if (!remoteBundle) {
        return { slug: input.slug, deleted: false, commit: fetched.commit };
      }
      if (input.expectedRemoteCommit && fetched.commit !== input.expectedRemoteCommit) {
        // Only allow commit drift if THIS slug's content didn't change on GitHub.
        if (recorded?.baseContentDigest && remoteBundle.contentDigest !== recorded.baseContentDigest) {
          throw new Error(
            `Remote design "${input.slug}" changed since commit ${input.expectedRemoteCommit.slice(0, 7)}; sync before deleting.`,
          );
        }
      }

      const newCommit = await buildBareCommit(
        bareDir,
        fetched.commit,
        [
          { prefix: `${DESIGNS_TREE_PREFIX}/${input.slug}/`, files: null },
          { prefix: `${SNAPSHOTS_TREE_PREFIX}/${input.slug}/`, files: null },
        ],
        identity,
        `design-canvas: delete ${input.slug}`,
        runner,
      );
      const pushed = await pushDesignBranchFastForward(bareDir, newCommit, runner);
      if (pushed === "non_fast_forward") {
        if (attempt < MAX_PUSH_RETRIES) continue;
        throw new Error("Remote branch changed concurrently during remote delete; try again.");
      }
      await store
        .updateCanvasMetadata(
          input.storageRoot,
          (current) => {
            const nextSync = { ...(current.syncState ?? {}) };
            delete nextSync[input.slug];
            return { ...current, syncState: nextSync };
          },
          { workspaceId: input.workspaceId, workspaceRoot: input.workspaceRoot },
        )
        .catch(() => {});
      return { slug: input.slug, deleted: true, commit: newCommit };
    }
    return { slug: input.slug, deleted: false, commit: null };
  });
}

/**
 * Atomically verifies 3-way sync safety (refusing to overwrite unseen remote edits or unresolved
 * conflicts!) and commits both `designs/<slug>/` and `snapshots/<slug>/` in ONE fast-forward
 * commit on `design-canvas`. Must be called inside `withRepoLock`.
 */
export async function commitDesignAndSnapshotsLocked(input: {
  storageRoot: string;
  workspaceRoot: string;
  workspaceId?: string | null;
  repo: DetectedGitHubRepo;
  slug: string;
  getConfig: () => DesignCanvasConfig;
  prepareSnapshots: (
    bareDir: string,
    parentCommit: string | null,
    snapshot: DesignSnapshot,
  ) => Promise<ReadonlyMap<string, Buffer>>;
  message: string;
  paseoHome?: string;
  runner?: CommandRunner;
  now?: () => number;
}): Promise<{ commit: string; snapshot: DesignSnapshot }> {
  const runner = input.runner ?? defaultCommandRunner;
  const now = input.now ?? Date.now;
  const bareDir = await ensureBareSyncRepo(input.repo, { paseoHome: input.paseoHome ?? resolvePaseoHome(), runner });
  const identity = await resolveGitIdentity(input.workspaceRoot, runner);
  const meta: store.CanvasMetaUpdate = { workspaceId: input.workspaceId, workspaceRoot: input.workspaceRoot };

  for (let attempt = 1; attempt <= MAX_PUSH_RETRIES; attempt++) {
    const policy = await checkRepoPublishPolicy(input.repo, input.getConfig(), {
      runner,
      now,
      refreshVisibility: true,
    });
    if (!policy.allowed) {
      throw new Error(policy.reason ?? "Publishing designs to GitHub is blocked for this repository.");
    }

    const fetched = await fetchDesignBranch(bareDir, runner);
    const canvas = await store.readCanvasFileStrict(input.storageRoot).catch(() => null);
    const prevState =
      canvas?.syncState?.[input.slug]?.repositoryId === input.repo.repositoryId
        ? canvas.syncState[input.slug]
        : undefined;

    if (hasUnresolvedConflict(prevState)) {
      throw new Error(
        `Design "${input.slug}" has an unresolved GitHub sync conflict. Resolve the conflict before publishing to a PR.`,
      );
    }

    const snapshot = await captureDesignSnapshot(input.storageRoot, input.slug, { now });
    const remoteBundle = fetched.commit
      ? await readRemoteDesignBundle(bareDir, fetched.commit, input.slug, runner)
      : null;

    const decision = classifyThreeWay(
      prevState?.baseContentDigest ?? null,
      snapshot.contentDigest,
      remoteBundle?.contentDigest ?? null,
      {
        baselineDesignId: prevState?.designId ?? null,
        localDesignId: snapshot.designId ?? null,
        remoteDesignId: remoteBundle?.designId ?? null,
      },
    );

    if (decision === "conflict" || decision === "pull_remote" || decision === "remote_deleted_conflict") {
      const msg =
        decision === "pull_remote"
          ? `GitHub has a newer version of "${input.slug}". Sync first so publishing does not overwrite newer remote changes.`
          : decision === "remote_deleted_conflict"
            ? `"${input.slug}" was deleted on GitHub since your last sync. Resolve the sync conflict before publishing.`
            : `"${input.slug}" diverged between local and GitHub. Resolve the sync conflict before publishing.`;
      await persistSyncStates(
        input.storageRoot,
        new Map([
          [
            input.slug,
            {
              repositoryId: input.repo.repositoryId,
              designId: snapshot.designId ?? prevState?.designId,
              baseCommit: prevState?.baseCommit ?? null,
              baseContentDigest: prevState?.baseContentDigest ?? null,
              lastSuccessfulSyncAt: prevState?.lastSuccessfulSyncAt ?? null,
              lastStatus: "conflict",
              lastError: msg,
              unresolvedConflict: true,
              conflictReason: msg,
              conflictLocalDigest: snapshot.contentDigest,
              conflictRemoteCommit: fetched.commit,
              conflictRemoteDigest: remoteBundle?.contentDigest ?? null,
            },
          ],
        ]),
        meta,
      ).catch(() => {});
      throw new Error(msg);
    }

    const snapshotFiles = await input.prepareSnapshots(bareDir, fetched.commit, snapshot);

    const newCommit = await buildBareCommit(
      bareDir,
      fetched.commit,
      [
        { prefix: `${DESIGNS_TREE_PREFIX}/${snapshot.slug}/`, files: snapshot.files },
        { prefix: `${SNAPSHOTS_TREE_PREFIX}/${snapshot.slug}/`, files: snapshotFiles },
      ],
      identity,
      input.message,
      runner,
    );
    const pushed = await pushDesignBranchFastForward(bareDir, newCommit, runner);
    if (pushed === "non_fast_forward") {
      if (attempt < MAX_PUSH_RETRIES) continue;
      throw new Error("Remote design-canvas branch changed concurrently while publishing PR snapshot; retry.");
    }

    await persistSyncStates(
      input.storageRoot,
      new Map([
        [
          snapshot.slug,
          {
            repositoryId: input.repo.repositoryId,
            designId: snapshot.designId ?? undefined,
            baseCommit: newCommit,
            baseContentDigest: snapshot.contentDigest,
            lastSuccessfulSyncAt: now(),
            lastStatus: "synced",
            lastError: null,
            unresolvedConflict: false,
            conflictReason: null,
            conflictLocalDigest: null,
            conflictRemoteCommit: null,
            conflictRemoteDigest: null,
          },
        ],
      ]),
      meta,
    );

    return { commit: newCommit, snapshot };
  }
  throw new Error("Exhausted fast-forward retries while publishing PR snapshot.");
}

// ---- Debounced Background Auto-Sync (Never invoked during 1.5s/2.5s UI polling) ----------

const debouncedTimers = new Map<string, ReturnType<typeof setTimeout>>();
const lastAutoOpenSyncAt = new Map<string, number>();
const AUTO_SYNC_DEBOUNCE_MS = 6_000;
const AUTO_OPEN_COOLDOWN_MS = 60_000;

export function scheduleAutoSync(input: {
  storageRoot: string;
  workspaceRoot: string;
  workspaceId?: string | null;
  slug?: string;
  getConfig: () => DesignCanvasConfig;
  getReadyConfig?: () => Promise<DesignCanvasConfig>;
  reason: "mutation" | "open";
}): void {
  const key = `${path.resolve(input.storageRoot)}::${input.slug ?? "*"}`;
  if (input.reason === "open") {
    const last = lastAutoOpenSyncAt.get(key) ?? 0;
    if (Date.now() - last < AUTO_OPEN_COOLDOWN_MS) return;
    lastAutoOpenSyncAt.set(key, Date.now());
  }

  const prev = debouncedTimers.get(key);
  if (prev) clearTimeout(prev);
  const timer = setTimeout(() => {
    debouncedTimers.delete(key);
    void (async () => {
      const cfg = input.getReadyConfig ? await input.getReadyConfig() : input.getConfig();
      if (cfg.githubSyncMode !== "auto-private") return;
      await syncWorkspaceDesigns({
        storageRoot: input.storageRoot,
        workspaceRoot: input.workspaceRoot,
        workspaceId: input.workspaceId,
        config: cfg,
        getConfig: input.getConfig,
        slug: input.slug,
        allowPullNew: input.reason === "open",
        automatic: true,
      });
    })().catch(() => {});
  }, input.reason === "open" ? 1_200 : AUTO_SYNC_DEBOUNCE_MS);
  debouncedTimers.set(key, timer);
}

// ---- Multi-Machine Home Catalog Sync, Cached Remote Asset Discovery & Pull-Only ----------

export type RemoteCatalogReadResult =
  | { status: "missing" }
  | { status: "ok"; catalog: RemoteCatalogFile }
  | { status: "corrupt"; error: string };

/**
 * Reads `catalog/home.json` from `commit` strictly: distinguishes absent blob (`missing`),
 * invalid JSON/schema (`corrupt`), and git transport/I/O failures (throws `SyncTransportError`).
 */
export async function readRemoteCatalogStrict(
  bareDir: string,
  commit: string,
  runner: CommandRunner = defaultCommandRunner,
): Promise<RemoteCatalogReadResult> {
  const treeCheck = await runner.run("git", ["--git-dir", bareDir, "ls-tree", "-z", commit, "--", REMOTE_CATALOG_PATH]);
  if (treeCheck.exitCode !== 0) {
    throw new SyncTransportError(`Failed to inspect ${REMOTE_CATALOG_PATH} at ${commit.slice(0, 7)}: ${treeCheck.stderr.trim()}`);
  }
  if (!treeCheck.stdout.trim()) return { status: "missing" };

  const blob = await runner.run("git", ["--git-dir", bareDir, "cat-file", "blob", `${commit}:${REMOTE_CATALOG_PATH}`]);
  if (blob.exitCode !== 0) {
    throw new SyncTransportError(`Failed to read ${REMOTE_CATALOG_PATH}: ${blob.stderr.trim()}`);
  }
  try {
    const catalog = parseRemoteCatalogStrict(blob.stdout, `${commit.slice(0, 7)}:${REMOTE_CATALOG_PATH}`);
    return { status: "ok", catalog };
  } catch (error) {
    return { status: "corrupt", error: describe(error) };
  }
}

/**
 * Resolves the local bare mirror directory for `repositoryId` ONLY if it already exists on disk
 * (never creates or mutates a bare repo during read-only Home listing).
 */
export async function findExistingBareSyncRepo(
  repositoryId: string,
  paseoHome = resolvePaseoHome(),
): Promise<string | null> {
  const syncRoot = await resolveSyncRootDir(paseoHome);
  const bareDir = path.join(syncRoot, `${repoSyncHash(repositoryId)}.git`);
  try {
    const dirInfo = await lstat(bareDir);
    if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) return null;
    const headInfo = await lstat(path.join(bareDir, "HEAD"));
    if (headInfo.isSymbolicLink() || !headInfo.isFile()) return null;
    return bareDir;
  } catch {
    return null;
  }
}

export interface RemoteDiscoveredDesign {
  slug: string;
  designId: string | null;
  title: string;
  kind: "prototype" | "wireframe" | "one-pager" | "slides" | "other" | null;
  artboards: number;
  openComments: number;
  hasLiving: boolean;
  updatedAt: number;
  remoteCommit: string;
  contentDigest: string;
  coverVersion: string;
  error: string | null;
}

export interface CachedRemoteRepoIndex {
  repositoryId: string;
  commit: string;
  commitTimeMs: number;
  catalog: RemoteCatalogFile | null;
  catalogError: string | null;
  designs: RemoteDiscoveredDesign[];
}

const remoteRepoIndexCache = new Map<string, CachedRemoteRepoIndex>();
const lastRepoFetchAt = new Map<string, number>();

export function clearRemoteRepoIndexCache(): void {
  remoteRepoIndexCache.clear();
  lastRepoFetchAt.clear();
}

export function getLastRepoFetchAt(repositoryId: string): number | null {
  return lastRepoFetchAt.get(repositoryId.toLowerCase()) ?? null;
}

/**
 * Reads cached remote designs and `catalog/home.json` from an already-fetched local bare repo's
 * `refs/remotes/origin/design-canvas` WITHOUT running network I/O or touching any working tree.
 * Results are memoized in memory by `(repositoryId, commitSha)` so 8s Home polling spawns zero git
 * subprocesses when the commit has not changed.
 */
export async function readCachedRemoteRepoIndex(
  repositoryId: string,
  options?: { paseoHome?: string; runner?: CommandRunner },
): Promise<CachedRemoteRepoIndex | null> {
  const runner = options?.runner ?? defaultCommandRunner;
  const paseoHome = options?.paseoHome ?? resolvePaseoHome();
  const key = repositoryId.trim().toLowerCase();
  const bareDir = await findExistingBareSyncRepo(key, paseoHome);
  if (!bareDir) return null;

  const rev = await runner.run("git", ["--git-dir", bareDir, "rev-parse", "--verify", REMOTE_BRANCH_REF]);
  if (rev.exitCode !== 0 || !rev.stdout.trim()) return null;
  const commit = rev.stdout.trim();

  const cacheKey = `${path.resolve(bareDir)}::${commit}`;
  const cached = remoteRepoIndexCache.get(cacheKey);
  if (cached) return cached;

  const timeRes = await runner.run("git", ["--git-dir", bareDir, "show", "-s", "--format=%ct", commit]);
  const commitSeconds = Number.parseInt(timeRes.stdout.trim(), 10);
  const commitTimeMs = Number.isFinite(commitSeconds) && commitSeconds > 0 ? commitSeconds * 1000 : 0;

  let catalog: RemoteCatalogFile | null = null;
  let catalogError: string | null = null;
  try {
    const readCat = await readRemoteCatalogStrict(bareDir, commit, runner);
    if (readCat.status === "ok") catalog = readCat.catalog;
    else if (readCat.status === "corrupt") catalogError = readCat.error;
  } catch (error) {
    catalogError = describe(error);
  }

  const slugs = await listRemoteDesignSlugs(bareDir, commit, runner).catch(() => [] as string[]);
  const designs: RemoteDiscoveredDesign[] = [];

  for (const slug of slugs) {
    try {
      const bundle = await readRemoteDesignBundle(bareDir, commit, slug, runner);
      if (!bundle) continue;
      designs.push({
        slug,
        designId: bundle.designId,
        title: bundle.manifest.title,
        kind: bundle.manifest.kind,
        artboards: bundle.manifest.artboards.length,
        openComments: bundle.comments.comments.filter(isOpen).length,
        hasLiving: Boolean(bundle.manifest.living?.watchPaths?.length),
        updatedAt: commitTimeMs,
        remoteCommit: commit,
        contentDigest: bundle.contentDigest,
        coverVersion: `${commit.slice(0, 12)}-${bundle.contentDigest.slice(0, 12)}`,
        error: null,
      });
    } catch (error) {
      designs.push({
        slug,
        designId: null,
        title: slug,
        kind: null,
        artboards: 0,
        openComments: 0,
        hasLiving: false,
        updatedAt: commitTimeMs,
        remoteCommit: commit,
        contentDigest: "",
        coverVersion: commit.slice(0, 12),
        error: describe(error),
      });
    }
  }

  const index: CachedRemoteRepoIndex = {
    repositoryId: key,
    commit,
    commitTimeMs,
    catalog,
    catalogError,
    designs,
  };
  // Prune older commits for this bareDir to keep memory bounded.
  const prefix = `${path.resolve(bareDir)}::`;
  for (const existingKey of remoteRepoIndexCache.keys()) {
    if (existingKey.startsWith(prefix)) remoteRepoIndexCache.delete(existingKey);
  }
  remoteRepoIndexCache.set(cacheKey, index);
  return index;
}

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MAX_REMOTE_COVER_PNG_BYTES = 4 * 1024 * 1024;

/**
 * Reads a strictly sandboxed cover preview for a remote-only design from the local bare mirror:
 * - For native image covers (`asImage: true`): uses a verified PNG snapshot from `snapshots/<slug>/`
 *   when its snapshot manifest matches the current first artboard (magic bytes + size checked).
 * - For web covers (`asImage: false`): inlines CSS/images strictly from the in-memory bundle (zero
 *   host filesystem reads) and runs `prepareHtmlForPngExport()` so ZERO scripts execute (`staticOnly: true`).
 */
export async function readRemoteDesignCover(
  repositoryId: string,
  slug: string,
  options?: { paseoHome?: string; runner?: CommandRunner; asImage?: boolean },
): Promise<{ cover: ArtboardView | null; dataUrl: string | null; version: string | null }> {
  const runner = options?.runner ?? defaultCommandRunner;
  const paseoHome = options?.paseoHome ?? resolvePaseoHome();
  const bareDir = await findExistingBareSyncRepo(repositoryId.trim().toLowerCase(), paseoHome);
  if (!bareDir) return { cover: null, dataUrl: null, version: null };

  const rev = await runner.run("git", ["--git-dir", bareDir, "rev-parse", "--verify", REMOTE_BRANCH_REF]);
  if (rev.exitCode !== 0 || !rev.stdout.trim()) return { cover: null, dataUrl: null, version: null };
  const commit = rev.stdout.trim();

  const bundle = await readRemoteDesignBundle(bareDir, commit, slug, runner).catch(() => null);
  const first = bundle?.manifest.artboards[0];
  if (!bundle || !first) return { cover: null, dataUrl: null, version: null };

  const coverVersion = `${commit.slice(0, 12)}-${bundle.contentDigest.slice(0, 12)}`;

  // Check verified PNG snapshot from snapshots/<slug>/ (only if manifest hash matches current bundle!).
  if (options?.asImage) {
    const snapManifest = (await readRemoteJsonBlob(
      bareDir,
      commit,
      `${SNAPSHOTS_TREE_PREFIX}/${slug}/manifest.json`,
      runner,
    )) as { artboards?: Array<{ id?: string; file?: string; pngPath?: string }> } | null;
    const snapEntry = snapManifest?.artboards?.find((b) => b.id === first.id);
    const pngRel = snapEntry?.pngPath || `${SNAPSHOTS_TREE_PREFIX}/${slug}/${first.id}.png`;
    if (pngRel.startsWith(`${SNAPSHOTS_TREE_PREFIX}/${slug}/`) && !pngRel.includes("..")) {
      const pngBytes = await readRemoteRawBlob(bareDir, commit, pngRel, runner);
      if (
        pngBytes &&
        pngBytes.length >= 16 &&
        pngBytes.length <= MAX_REMOTE_COVER_PNG_BYTES &&
        pngBytes.subarray(0, 8).equals(PNG_MAGIC)
      ) {
        return {
          cover: null,
          dataUrl: `data:image/png;base64,${pngBytes.toString("base64")}`,
          version: coverVersion,
        };
      }
    }
    return { cover: null, dataUrl: null, version: coverVersion };
  }

  const rawHtml = bundle.files.get(first.file);
  if (!rawHtml) return { cover: null, dataUrl: null, version: coverVersion };
  const inlined = await inlineBundleHtmlFromMemory(rawHtml.toString("utf8"), first.file, bundle.files);
  const safeHtml = prepareHtmlForPngExport(inlined);
  return {
    cover: {
      ...first,
      html: safeHtml,
      error: null,
      version: coverVersion,
      contentVersion: coverVersion,
      staticOnly: true,
      source: bundle.contentDigest.slice(0, 16),
    },
    dataUrl: null,
    version: coverVersion,
  };
}

export interface SyncCatalogInput {
  repo: DetectedGitHubRepo;
  config: DesignCanvasConfig;
  getConfig?: () => DesignCanvasConfig;
  automatic?: boolean;
  paseoHome?: string;
  runner?: CommandRunner;
  now?: () => number;
}

export interface SyncCatalogResult {
  repositoryId: string;
  policy: RepoPolicyStatus;
  policyReason: string | null;
  pushed: boolean;
  localChanged: boolean;
  commit: string | null;
  error: string | null;
}

/**
 * Synchronizes `catalog/home.json` for a single verified GitHub repository using field-level LWW
 * merge and exact-path bare commit replacement (preserving all `designs/`, `snapshots/`, and any
 * sibling files under `catalog/`). Enforces fail-closed live visibility verification inside
 * `withRepoLock`, plus `autoAllowed` for background automatic syncs.
 */
export async function syncCatalogWithRemote(input: SyncCatalogInput): Promise<SyncCatalogResult> {
  const runner = input.runner ?? defaultCommandRunner;
  const now = input.now ?? Date.now;
  const paseoHome = input.paseoHome ?? resolvePaseoHome();
  const readLatestConfig = () => (input.getConfig ? input.getConfig() : input.config);

  const prePolicy = await checkRepoPublishPolicy(input.repo, readLatestConfig(), {
    runner,
    now,
    refreshVisibility: true,
    paseoHome,
  });
  if (!prePolicy.allowed || (input.automatic && !prePolicy.autoAllowed)) {
    return {
      repositoryId: input.repo.repositoryId,
      policy: prePolicy.policy,
      policyReason: prePolicy.reason,
      pushed: false,
      localChanged: false,
      commit: null,
      error: null,
    };
  }

  return withRepoLock(input.repo.repositoryId, paseoHome, async () => {
    const bareDir = await ensureBareSyncRepo(input.repo, { paseoHome, runner });
    const identity = await resolveGitIdentity(input.repo.repoRoot, runner);

    for (let attempt = 1; attempt <= MAX_PUSH_RETRIES; attempt++) {
      const livePolicy = await checkRepoPublishPolicy(input.repo, readLatestConfig(), {
        runner,
        now,
        refreshVisibility: true,
        paseoHome,
      });
      if (!livePolicy.allowed || (input.automatic && !livePolicy.autoAllowed)) {
        return {
          repositoryId: input.repo.repositoryId,
          policy: livePolicy.policy,
          policyReason: livePolicy.reason,
          pushed: false,
          localChanged: false,
          commit: null,
          error: null,
        };
      }

      const fetched = await fetchDesignBranch(bareDir, runner);
      lastRepoFetchAt.set(input.repo.repositoryId, now());

      let remoteCatalog: RemoteCatalogFile | null = null;
      if (fetched.commit) {
        const readRes = await readRemoteCatalogStrict(bareDir, fetched.commit, runner);
        if (readRes.status === "corrupt") {
          return {
            repositoryId: input.repo.repositoryId,
            policy: livePolicy.policy,
            policyReason: null,
            pushed: false,
            localChanged: false,
            commit: fetched.commit,
            error: `Refusing to overwrite corrupt remote ${REMOTE_CATALOG_PATH}: ${readRes.error}`,
          };
        }
        if (readRes.status === "ok") remoteCatalog = readRes.catalog;
      }

      const mergedRes = await mergeRemoteScopeIntoLocalCatalog({
        repositoryId: input.repo.repositoryId,
        remoteCatalog,
        paseoHome,
      });

      if (!mergedRes.remoteNeedsUpdate) {
        return {
          repositoryId: input.repo.repositoryId,
          policy: livePolicy.policy,
          policyReason: null,
          pushed: false,
          localChanged: mergedRes.localChanged,
          commit: fetched.commit,
          error: null,
        };
      }

      const payload = Buffer.from(serializeRemoteCatalog(mergedRes.merged), "utf8");
      const newCommit = await buildBareCommit(
        bareDir,
        fetched.commit,
        [{ exactPath: REMOTE_CATALOG_PATH, data: payload }],
        identity,
        "design-canvas: sync home catalog",
        runner,
      );

      const pushRes = await pushDesignBranchFastForward(bareDir, newCommit, runner);
      if (pushRes === "ok") {
        lastRepoFetchAt.set(input.repo.repositoryId, now());
        return {
          repositoryId: input.repo.repositoryId,
          policy: livePolicy.policy,
          policyReason: null,
          pushed: true,
          localChanged: mergedRes.localChanged,
          commit: newCommit,
          error: null,
        };
      }
      if (attempt === MAX_PUSH_RETRIES) {
        return {
          repositoryId: input.repo.repositoryId,
          policy: livePolicy.policy,
          policyReason: null,
          pushed: false,
          localChanged: mergedRes.localChanged,
          commit: fetched.commit,
          error: "Remote design-canvas branch updated concurrently; catalog sync will retry.",
        };
      }
    }
    return {
      repositoryId: input.repo.repositoryId,
      policy: prePolicy.policy,
      policyReason: null,
      pushed: false,
      localChanged: false,
      commit: null,
      error: "Exhausted catalog sync retries.",
    };
  });
}

const catalogSyncTimers = new Map<string, ReturnType<typeof setTimeout>>();

export function scheduleCatalogSync(input: {
  repo: DetectedGitHubRepo;
  getConfig: () => DesignCanvasConfig;
  getReadyConfig?: () => Promise<DesignCanvasConfig>;
  paseoHome?: string;
}): void {
  const key = input.repo.repositoryId;
  const prev = catalogSyncTimers.get(key);
  if (prev) clearTimeout(prev);
  const timer = setTimeout(() => {
    catalogSyncTimers.delete(key);
    void (async () => {
      const cfg = input.getReadyConfig ? await input.getReadyConfig() : input.getConfig();
      if (cfg.githubSyncMode === "off") return;
      await syncCatalogWithRemote({
        repo: input.repo,
        config: cfg,
        getConfig: input.getConfig,
        automatic: false, // User-initiated Pin/Archive/Category click is an explicit user mutation
        paseoHome: input.paseoHome,
      });
    })().catch(() => {});
  }, 1_200);
  catalogSyncTimers.set(key, timer);
}

/**
 * Dedicated single-design pull-only installation from a verified GitHub repo's `design-canvas`
 * branch into a target workspace's storage root (B4). NEVER uploads unrelated local designs, NEVER
 * overwrites an existing local folder (`mode: "create-new"`), and NEVER executes Living catch-up.
 */
export async function pullRemoteDesignOnly(input: {
  repo: DetectedGitHubRepo;
  storageRoot: string;
  workspaceId?: string | null;
  workspaceRoot: string;
  slug: string;
  expectedDesignId?: string | null;
  expectedCommit?: string | null;
  config: DesignCanvasConfig;
  getConfig?: () => DesignCanvasConfig;
  meta?: store.CanvasMetaUpdate;
  paseoHome?: string;
  runner?: CommandRunner;
  now?: () => number;
}): Promise<{ slug: string; commit: string; alreadyLocal: boolean }> {
  const runner = input.runner ?? defaultCommandRunner;
  const now = input.now ?? Date.now;
  const paseoHome = input.paseoHome ?? resolvePaseoHome();
  const readLatestConfig = () => (input.getConfig ? input.getConfig() : input.config);

  return withRepoLock(input.repo.repositoryId, paseoHome, async () => {
    const livePolicy = await checkRepoPublishPolicy(input.repo, readLatestConfig(), {
      runner,
      now,
      refreshVisibility: true,
      paseoHome,
    });
    if (!livePolicy.allowed) {
      throw new Error(livePolicy.reason ?? `Sync policy (${livePolicy.policy}) blocks pulling from ${input.repo.nameWithOwner}.`);
    }

    const bareDir = await ensureBareSyncRepo(input.repo, { paseoHome, runner });
    const fetched = await fetchDesignBranch(bareDir, runner);
    lastRepoFetchAt.set(input.repo.repositoryId, now());
    if (!fetched.commit) {
      throw new Error(`No remote design-canvas branch found on ${input.repo.nameWithOwner}.`);
    }
    if (input.expectedCommit && fetched.commit !== input.expectedCommit) {
      // Allow forward progress ONLY if the requested slug still matches expectedDesignId (if provided).
    }

    const bundle = await readRemoteDesignBundle(bareDir, fetched.commit, input.slug, runner);
    if (!bundle) {
      throw new Error(`Design "${input.slug}" was not found on ${input.repo.nameWithOwner} (${DESIGN_CANVAS_BRANCH}).`);
    }
    if (input.expectedDesignId && bundle.designId && bundle.designId !== input.expectedDesignId) {
      throw new Error(
        `Remote design "${input.slug}" identity (${bundle.designId}) does not match expected design (${input.expectedDesignId}).`,
      );
    }

    // If this exact design is already installed locally in this workspace, open directly without clobbering.
    const existingLocal = await store.readManifest(input.storageRoot, input.slug);
    if (existingLocal.manifest) {
      if (
        !bundle.designId ||
        !existingLocal.manifest.designId ||
        existingLocal.manifest.designId === bundle.designId
      ) {
        return { slug: input.slug, commit: fetched.commit, alreadyLocal: true };
      }
      throw new TargetDirectoryCollisionError(
        `A different local design already occupies "${input.slug}/" in this workspace.`,
      );
    }

    const installed = await installBundleAtomically(input.storageRoot, input.slug, bundle.files, {
      mode: "create-new",
      meta: {
        ...input.meta,
        workspaceId: input.workspaceId ?? input.meta?.workspaceId,
        workspaceRoot: input.workspaceRoot,
        repositoryId: input.repo.repositoryId,
      },
    });

    await persistSyncStates(
      input.storageRoot,
      new Map([
        [
          input.slug,
          {
            repositoryId: input.repo.repositoryId,
            designId: installed.manifest.designId ?? bundle.designId ?? undefined,
            baseCommit: fetched.commit,
            baseContentDigest: installed.contentDigest,
            lastSuccessfulSyncAt: now(),
            lastStatus: "synced",
            lastError: null,
            unresolvedConflict: false,
            conflictReason: null,
            conflictLocalDigest: null,
            conflictRemoteCommit: null,
            conflictRemoteDigest: null,
          },
        ],
      ]),
      input.meta,
    );

    return { slug: input.slug, commit: fetched.commit, alreadyLocal: false };
  });
}
