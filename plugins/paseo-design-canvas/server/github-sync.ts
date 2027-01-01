import { createHash, randomBytes } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  type DesignSyncState,
  type DesignSyncStatus,
  hasLivingTracking,
  isOpen,
  MANIFEST_FILE,
  manifestSchema,
  REMOTE_CATALOG_PATH,
  type RemoteCatalogFile,
  slugSchema,
} from "../shared/design";
import type { ArtboardView, RepoPolicyStatus, SyncDesignOutcome } from "../shared/rpc";
import type { DesignCanvasConfig } from "../shared/settings";
import { hasVideo } from "../shared/video";
import {
  checkRepoPublishPolicy,
  type CommandRunner,
  defaultCommandRunner,
  type DetectedGitHubRepo,
  detectGitHubRepo,
  getBoundRepoNodeId,
  type RepoPolicyDecision,
  resolveGitIdentity,
} from "./github-guard";
import { withCrossProcessLock } from "./fs-lock";
import {
  mergeRemoteScopeIntoLocalCatalog,
  parseRemoteCatalogStrict,
  serializeRemoteCatalog,
} from "./home-catalog";
import { keepFiles } from "./history";
import { inlineBundleHtmlFromMemory, prepareHtmlForPngExport } from "./inline";
import { PathError, resolvePaseoHome } from "./paths";
import * as store from "./store";
import {
  captureDesignSnapshot,
  computeArtboardSnapshotHash,
  type DesignSnapshot,
  installBundleAtomically,
  MAX_BUNDLE_BYTES,
  type ParsedRemoteBundle,
  parseRemoteDesignBundle,
  SHARED_PREFIX,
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

export class SyncAbortedByConfigError extends Error {
  constructor(
    readonly policy: RepoPolicyStatus,
    message: string,
  ) {
    super(message);
  }
}

/**
 * Synchronous config gate executed inside `withRepoLock` immediately before every push, PR comment,
 * or pull install so flipping sync off (or disabling automatic/public sync) aborts in-flight work.
 */
export function checkSyncConfigGate(input: {
  config: DesignCanvasConfig;
  repositoryId: string;
  visibility: "private" | "public" | "unknown";
  automatic?: boolean;
}): { allowed: true } | { allowed: false; policy: RepoPolicyStatus; reason: string } {
  if (input.config.githubSyncMode === "off") {
    return {
      allowed: false,
      policy: "sync_off",
      reason: "GitHub sync is turned off in Design Canvas settings.",
    };
  }
  if (input.automatic && input.config.githubSyncMode !== "auto-private") {
    return {
      allowed: false,
      policy: input.visibility === "private" ? "allowed_private" : "allowed_public",
      reason: "Automatic GitHub sync is disabled in manual sync mode.",
    };
  }
  if (input.visibility === "public") {
    const allowSet = new Set(input.config.allowedPublicRepos.map((item) => item.trim().toLowerCase()));
    if (!allowSet.has(input.repositoryId.trim().toLowerCase())) {
      return {
        allowed: false,
        policy: "blocked_public",
        reason: `Public repository ${input.repositoryId} is protected unless allowlisted in Design Canvas settings.`,
      };
    }
  }
  if (input.visibility === "unknown") {
    return {
      allowed: false,
      policy: "blocked_unknown",
      reason: `Repository visibility for ${input.repositoryId} is unknown (fail-closed).`,
    };
  }
  return { allowed: true };
}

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

export function repoSyncHash(repositoryId: string, repoNodeId?: string | null): string {
  const seed = repoNodeId?.trim()
    ? `${repositoryId.toLowerCase()}::${repoNodeId.trim()}`
    : repositoryId.toLowerCase();
  return createHash("sha1").update(seed).digest("hex").slice(0, 16);
}

/**
 * Serializes all Git orphan-branch and PR Decision Card operations for a repository both in-process
 * and across processes via an atomic two-phase reclaimable lock with pre-write ownership checks (H10).
 */
export async function withRepoLock<T>(
  repositoryId: string,
  paseoHome: string,
  task: (assertHeld: () => Promise<void>) => Promise<T>,
): Promise<T> {
  const key = repositoryId.toLowerCase();
  const syncRoot = await resolveSyncRootDir(paseoHome);
  const lockDir = path.join(syncRoot, `${repoSyncHash(key)}.lock`);
  return withCrossProcessLock(lockDir, task, {
    staleMs: STALE_LOCK_MS,
    renewMs: LOCK_RENEW_MS,
    waitMs: 25_000,
    pollMs: 60,
  });
}

const BARE_IDENTITY_FILE = ".repo-identity.json";

async function readBareRepoIdentity(
  bareDir: string,
): Promise<{ repositoryId: string; repoNodeId: string | null } | null> {
  try {
    const raw = await readFile(path.join(bareDir, BARE_IDENTITY_FILE), "utf8");
    const parsed = JSON.parse(raw) as { repositoryId?: unknown; repoNodeId?: unknown };
    if (typeof parsed.repositoryId !== "string" || !parsed.repositoryId) return null;
    return {
      repositoryId: parsed.repositoryId.toLowerCase(),
      repoNodeId: typeof parsed.repoNodeId === "string" && parsed.repoNodeId.trim() ? parsed.repoNodeId.trim() : null,
    };
  } catch {
    return null;
  }
}

async function verifyBareOriginUrls(
  bareDir: string,
  expectedRemoteUrl: string,
  runner: CommandRunner,
): Promise<boolean> {
  const fetchRes = await runner.run("git", ["--git-dir", bareDir, "remote", "get-url", "--all", "origin"]);
  if (fetchRes.exitCode !== 0) return false;
  const fetchUrls = fetchRes.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (fetchUrls.length !== 1 || fetchUrls[0] !== expectedRemoteUrl) return false;

  const pushRes = await runner.run("git", ["--git-dir", bareDir, "remote", "get-url", "--push", "--all", "origin"]);
  if (pushRes.exitCode !== 0) return false;
  const pushUrls = pushRes.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (pushUrls.length !== 1 || pushUrls[0] !== expectedRemoteUrl) return false;
  return true;
}

/** Ensures an isolated bare Git transport repo exists for `repo` (isolated by immutable `repoNodeId` when present, H1/H2). */
export async function ensureBareSyncRepo(
  repo: DetectedGitHubRepo,
  options?: { paseoHome?: string; runner?: CommandRunner; repoNodeId?: string | null },
): Promise<string> {
  const runner = options?.runner ?? defaultCommandRunner;
  const paseoHome = options?.paseoHome ?? resolvePaseoHome();
  const syncRoot = await resolveSyncRootDir(paseoHome);
  const boundNodeId = options?.repoNodeId ?? (await getBoundRepoNodeId(repo.repositoryId, paseoHome));
  const bareDir = path.join(syncRoot, `${repoSyncHash(repo.repositoryId, boundNodeId)}.git`);
  const headFile = path.join(bareDir, "HEAD");

  let initialized = false;
  try {
    const info = await lstat(bareDir);
    if (info.isSymbolicLink()) throw new PathError(`Refusing symlinked bare sync repo: ${bareDir}`);
    initialized = (await lstat(headFile)).isFile();
  } catch (error) {
    if (!isMissing(error)) throw error;
  }

  if (initialized && boundNodeId) {
    const existingIdentity = await readBareRepoIdentity(bareDir);
    if (existingIdentity?.repoNodeId && existingIdentity.repoNodeId !== boundNodeId) {
      throw new SyncTransportError(
        `Bare mirror ${bareDir} belongs to repository ID ${existingIdentity.repoNodeId}, not ${boundNodeId}.`,
      );
    }
  }

  if (!initialized) {
    await mkdir(bareDir, { recursive: true });
    const init = await runner.run("git", ["init", "--bare", bareDir]);
    if (init.exitCode !== 0) {
      throw new SyncTransportError(`Failed to initialize sync transport repo: ${init.stderr.trim()}`);
    }
  }

  // Strictly enforce a SINGLE fetch URL and SINGLE push URL equal to repo.remoteUrl (H2).
  const urlsAligned = await verifyBareOriginUrls(bareDir, repo.remoteUrl, runner);
  if (!urlsAligned) {
    await runner.run("git", ["--git-dir", bareDir, "remote", "remove", "origin"]).catch(() => {});
    const add = await runner.run("git", ["--git-dir", bareDir, "remote", "add", "origin", repo.remoteUrl]);
    if (add.exitCode !== 0) {
      throw new SyncTransportError(`Failed to configure sync remote: ${add.stderr.trim()}`);
    }
    const verifiedAfterReset = await verifyBareOriginUrls(bareDir, repo.remoteUrl, runner);
    if (!verifiedAfterReset) {
      throw new SyncTransportError("Failed to verify aligned fetch and push URLs on sync bare mirror.");
    }
  }

  if (boundNodeId) {
    await store
      .writeFileAtomic(
        path.join(bareDir, BARE_IDENTITY_FILE),
        `${JSON.stringify({ repositoryId: repo.repositoryId, repoNodeId: boundNodeId }, null, 2)}\n`,
      )
      .catch(() => {});
  }

  return bareDir;
}

/**
 * Unified final push authorization gate executed inside `withRepoLock` immediately before EVERY
 * `git push` (H2): re-verifies lock ownership, actual workspace/repo URLs (all fetch + push URLs),
 * bare mirror URLs, latest settings, live GitHub visibility, and immutable repository ID parity.
 */
async function verifyFinalPushAuthorization(input: {
  assertHeld: () => Promise<void>;
  repo: DetectedGitHubRepo;
  verifyWorkspaceRoot: string;
  bareDir: string;
  expectedRepoNodeId: string | null;
  getConfig: () => DesignCanvasConfig;
  automatic?: boolean;
  paseoHome: string;
  runner: CommandRunner;
  now: () => number;
  remoteOverride?: { remoteUrl: string; nameWithOwner: string; defaultBranch?: string | null };
}): Promise<{ ok: true; policy: RepoPolicyDecision } | { ok: false; policy: RepoPolicyDecision; reason: string }> {
  await input.assertHeld();
  const latestConfig = input.getConfig();
  const freshRepo = await detectGitHubRepo(input.verifyWorkspaceRoot, {
    runner: input.runner,
    remoteOverride: input.remoteOverride,
  });
  if (!freshRepo || freshRepo.repositoryId !== input.repo.repositoryId) {
    return {
      ok: false,
      policy: {
        allowed: false,
        autoAllowed: false,
        policy: "non_github",
        visibility: "unknown",
        repoNodeId: null,
        defaultBranch: null,
        reason: `Workspace GitHub origin changed or push URLs became ambiguous before push for ${input.repo.nameWithOwner}.`,
      },
      reason: `Workspace GitHub origin changed or push URLs became ambiguous before push for ${input.repo.nameWithOwner}.`,
    };
  }
  const bareUrlsOk = await verifyBareOriginUrls(input.bareDir, freshRepo.remoteUrl, input.runner);
  if (!bareUrlsOk) {
    return {
      ok: false,
      policy: {
        allowed: false,
        autoAllowed: false,
        policy: "blocked_unknown",
        visibility: "unknown",
        repoNodeId: null,
        defaultBranch: freshRepo.defaultBranch,
        reason: `Bare mirror push URLs for ${freshRepo.nameWithOwner} do not match verified origin.`,
      },
      reason: `Bare mirror push URLs for ${freshRepo.nameWithOwner} do not match verified origin.`,
    };
  }
  const livePolicy = await checkRepoPublishPolicy(freshRepo, latestConfig, {
    runner: input.runner,
    now: input.now,
    refreshVisibility: true,
    paseoHome: input.paseoHome,
  });
  if (!livePolicy.allowed || (input.automatic && !livePolicy.autoAllowed)) {
    return {
      ok: false,
      policy: livePolicy,
      reason: livePolicy.reason ?? `GitHub push blocked by policy (${livePolicy.policy}).`,
    };
  }
  if (input.expectedRepoNodeId && livePolicy.repoNodeId && livePolicy.repoNodeId !== input.expectedRepoNodeId) {
    return {
      ok: false,
      policy: {
        ...livePolicy,
        allowed: false,
        autoAllowed: false,
        policy: "blocked_unknown",
      },
      reason: `Repository immutable GitHub ID changed during operation (${input.expectedRepoNodeId} -> ${livePolicy.repoNodeId}).`,
    };
  }
  await input.assertHeld();
  return { ok: true, policy: livePolicy };
}

const ZERO_LIVING_HASH = "0".repeat(64);

async function recordRemoteLivingUnauth(
  storageRoot: string,
  slug: string,
  bundle: ParsedRemoteBundle,
  repo: DetectedGitHubRepo,
  repoNodeId: string | null,
  source: "remote_pull" | "remote_sync",
  meta: store.CanvasMetaUpdate | undefined,
  now: () => number,
): Promise<void> {
  await store.recordLivingAuth(
    storageRoot,
    slug,
    {
      authorized: false,
      repositoryId: repo.repositoryId,
      repoNodeId,
      designId: bundle.designId ?? null,
      livingConfigHash: bundle.manifest.living
        ? store.computeLivingConfigHash(bundle.manifest.living, bundle.manifest.livingScopes)
        : ZERO_LIVING_HASH,
      authorizedAt: now(),
      source,
    },
    meta,
  );
}

/**
 * Single locked remote-install chokepoint for all pull paths:
 * - Re-checks lock ownership and latest sync config before staging, before writes, and before swap.
 * - Revokes host-local Living auto-execution authority BEFORE writing shared files or installing
 *   remote files into `<storageRoot>/<slug>` (so revocation failure installs zero remote files, and
 *   post-revocation install failure leaves the slug explicitly unauthorized).
 */
async function installRemoteBundleLocked(input: {
  storageRoot: string;
  slug: string;
  bundle: ParsedRemoteBundle;
  repo: DetectedGitHubRepo;
  repoNodeId: string | null;
  visibility: "private" | "public" | "unknown";
  source: "remote_pull" | "remote_sync";
  mode: "create-new" | "replace-existing";
  expectedExistingDigest?: string | null;
  allowOverwriteShared?: boolean;
  /** When the pushed content was last edited. */
  editedAt?: number;
  /** Set when there is a copy to replace: it is kept as an older version. */
  keepReplaced?: { editedAt: number };
  meta?: store.CanvasMetaUpdate;
  assertHeld: () => Promise<void>;
  getConfig: () => DesignCanvasConfig;
  automatic?: boolean;
  now: () => number;
}) {
  await input.assertHeld();
  const preGate = checkSyncConfigGate({
    config: input.getConfig(),
    repositoryId: input.repo.repositoryId,
    visibility: input.visibility,
    automatic: input.automatic,
  });
  if (!preGate.allowed) {
    throw new SyncAbortedByConfigError(preGate.policy, preGate.reason);
  }

  const installed = await installBundleAtomically(input.storageRoot, input.slug, input.bundle.files, {
    mode: input.mode,
    expectedExistingDigest: input.expectedExistingDigest,
    allowOverwriteShared: input.allowOverwriteShared,
    editedAt: input.editedAt,
    keepReplaced: input.keepReplaced,
    meta: input.meta,
    beforeSharedWrites: async () => {
      await input.assertHeld();
      const liveGate = checkSyncConfigGate({
        config: input.getConfig(),
        repositoryId: input.repo.repositoryId,
        visibility: input.visibility,
        automatic: input.automatic,
      });
      if (!liveGate.allowed) {
        throw new SyncAbortedByConfigError(liveGate.policy, liveGate.reason);
      }
      await recordRemoteLivingUnauth(
        input.storageRoot,
        input.slug,
        input.bundle,
        input.repo,
        input.repoNodeId,
        input.source,
        input.meta,
        input.now,
      );
    },
    beforeSwap: async () => {
      await input.assertHeld();
      const swapGate = checkSyncConfigGate({
        config: input.getConfig(),
        repositoryId: input.repo.repositoryId,
        visibility: input.visibility,
        automatic: input.automatic,
      });
      if (!swapGate.allowed) {
        throw new SyncAbortedByConfigError(swapGate.policy, swapGate.reason);
      }
    },
  });
  await store.forgetRemoval(input.storageRoot, input.slug);
  return installed;
}

/**
 * Final locked push chokepoint invoked AFTER `buildBareCommit` and immediately before `git push`
 * with zero async gap between reading live config and spawning `git push`.
 */
async function pushBareCommitChecked(input: {
  bareDir: string;
  commitSha: string;
  assertHeld: () => Promise<void>;
  getConfig: () => DesignCanvasConfig;
  repositoryId: string;
  visibility: "private" | "public" | "unknown";
  automatic?: boolean;
  runner: CommandRunner;
}): Promise<
  | { status: "ok" }
  | { status: "non_fast_forward" }
  | { status: "aborted"; policy: RepoPolicyStatus; reason: string }
> {
  await input.assertHeld();
  const gate = checkSyncConfigGate({
    config: input.getConfig(),
    repositoryId: input.repositoryId,
    visibility: input.visibility,
    automatic: input.automatic,
  });
  if (!gate.allowed) {
    return { status: "aborted", policy: gate.policy, reason: gate.reason };
  }
  const pushed = await pushDesignBranchFastForward(input.bareDir, input.commitSha, input.runner);
  return { status: pushed };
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
      if ("files" in mutation && mutation.files) refuseVideo(mutation.files);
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

/** Clips are material that is not published yet; nothing made from them, posters included, leaves for GitHub. */
export class VideoStaysLocalError extends Error {
  constructor() {
    super("Designs with video stay on this computer and are never sent to GitHub.");
  }
}

/** Every commit this plugin pushes is built from files that passed here. */
function refuseVideo(files: ReadonlyMap<string, Buffer>): void {
  for (const [name, data] of files) {
    if (name !== MANIFEST_FILE) continue;
    const manifest = manifestSchema.safeParse(JSON.parse(data.toString("utf8")));
    if (hasVideo(manifest.data)) throw new VideoStaysLocalError();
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

const EDITED_TRAILER = "Design-Edited";

/** Records when each design was last edited, since a commit's own date only says when it was pushed. */
function syncCommitMessage(edits: ReadonlyArray<{ slug: string; editedAt: number }>): string {
  const slugs = edits.map(({ slug }) => slug).join(", ");
  const trailers = edits.map(({ slug, editedAt }) => `${EDITED_TRAILER}: ${slug} ${editedAt}`);
  return [`design-canvas: sync ${slugs}`, "", ...trailers].join("\n");
}

export interface PushedVersion {
  commit: string;
  editedAt: number;
}

/** The commits that changed a design on the synced branch, newest first. */
export async function listPushedVersions(
  bareDir: string,
  commit: string,
  slug: string,
  limit: number,
  runner: CommandRunner = defaultCommandRunner,
): Promise<PushedVersion[]> {
  const path = `${DESIGNS_TREE_PREFIX}/${slug}`;
  const log = await runner.run("git", [
    "--git-dir",
    bareDir,
    "log",
    `-${limit}`,
    "--format=%H%x1f%ct%x1f%B%x1e",
    commit,
    "--",
    path,
  ]);
  if (log.exitCode !== 0) throw new SyncTransportError(log.stderr.trim() || `Failed to read the history of ${slug}`);
  return log.stdout.split("\x1e").flatMap((record) => {
    const [sha, seconds, message] = record.trim().split("\x1f");
    if (!sha || !seconds) return [];
    const trailer = message
      ?.split("\n")
      .map((line) => line.split(" "))
      .find(([key, name]) => key === `${EDITED_TRAILER}:` && name === slug);
    const recorded = Number(trailer?.[2]);
    // Git dates have whole seconds.
    const pushedAt = Number(seconds) * 1000 + 999;
    // An edit cannot be newer than its own push; a clock that says so is wrong.
    return [{ commit: sha, editedAt: recorded > 0 ? Math.min(recorded, pushedAt) : pushedAt }];
  });
}

/** The local mirror of a repository's designs, without touching the network. */
export async function findDesignMirror(
  repositoryId: string,
  repoNodeId: string | null,
  options?: { paseoHome?: string; runner?: CommandRunner },
): Promise<{ bareDir: string; commit: string } | null> {
  const runner = options?.runner ?? defaultCommandRunner;
  const key = repositoryId.trim().toLowerCase();
  const bareDir = await findExistingBareSyncRepo(key, options?.paseoHome ?? resolvePaseoHome(), repoNodeId);
  if (!bareDir) return null;
  const rev = await runner.run("git", ["--git-dir", bareDir, "rev-parse", "--verify", REMOTE_BRANCH_REF]);
  const commit = rev.exitCode === 0 ? rev.stdout.trim() : "";
  return commit ? { bareDir, commit } : null;
}

/** When the bytes in a snapshot were last edited, including design-system files it pulls in. */
async function snapshotEditedAt(storageRoot: string, slug: string, snapshot: DesignSnapshot): Promise<number> {
  const shared = [...snapshot.files.keys()].filter((name) => name.startsWith(SHARED_PREFIX));
  const times = await Promise.all(
    shared.map((name) =>
      stat(path.join(storageRoot, name.slice(SHARED_PREFIX.length))).then(
        (info) => Math.round(info.mtimeMs),
        () => 0,
      ),
    ),
  );
  return Math.max(await store.designUpdatedAt(storageRoot, slug), ...times);
}

/** An agent writes a design file by file; until every page exists, other computers could not read it. */
function isComplete(snapshot: DesignSnapshot): boolean {
  return snapshot.manifest.artboards.every(({ file }) => snapshot.files.has(file));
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
  /** Designs that already have a folder elsewhere in the project, so this one must not add another. */
  isHeldElsewhere?: (slug: string, designId: string | null) => boolean;
  automatic?: boolean;
  /** The repository the designs belong to; nothing happens when the directory points to another one by now. */
  expectedRepositoryId?: string;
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
  if (input.expectedRepositoryId && repo?.repositoryId !== input.expectedRepositoryId) {
    throw new Error(`${input.workspaceRoot} no longer belongs to ${input.expectedRepositoryId}.`);
  }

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

  return withRepoLock(repo.repositoryId, paseoHome, async (assertHeld) => {
    const repoNodeId = initialPolicy.repoNodeId ?? null;
    const bareDir = await ensureBareSyncRepo(repo, { paseoHome, runner, repoNodeId });
    const identity = await resolveGitIdentity(input.workspaceRoot, runner);
    const meta: store.CanvasMetaUpdate = {
      workspaceId: input.workspaceId,
      workspaceRoot: input.workspaceRoot,
    };
    const pulledCommitsAcrossAttempts = new Map<string, string | null>();
    const withPulledHistory = (items: SyncDesignOutcome[]): SyncDesignOutcome[] =>
      items.map((item) =>
        item.action === "noop" && pulledCommitsAcrossAttempts.has(item.slug)
          ? { ...item, action: "pulled" as const, commit: pulledCommitsAcrossAttempts.get(item.slug) ?? item.commit }
          : item,
      );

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
      const activeNodeId = currentPolicy.repoNodeId ?? repoNodeId;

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
      const sortedCandidateSlugs = [...candidateSlugs].sort();

      for (let idx = 0; idx < sortedCandidateSlugs.length; idx++) {
        const slug = sortedCandidateSlugs[idx]!;
        const rawPrev = canvas?.syncState?.[slug];
        const prevState =
          rawPrev?.repositoryId === repo.repositoryId &&
          (!rawPrev.repoNodeId || !activeNodeId || rawPrev.repoNodeId === activeNodeId)
            ? rawPrev
            : undefined;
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

        // Neither direction: an older copy without the clips must not replace this one either.
        if (localSnap && hasVideo(localSnap.manifest)) {
          outcomes.push({ slug, action: "noop", commit: null, error: null });
          continue;
        }

        let remoteBundle: ParsedRemoteBundle | null = null;
        let remoteEditedAt: number | undefined;
        if (remoteCommit && remoteSlugs.has(slug)) {
          try {
            remoteBundle = await readRemoteDesignBundle(bareDir, remoteCommit, slug, runner);
            remoteEditedAt = (await listPushedVersions(bareDir, remoteCommit, slug, 1, runner))[0]?.editedAt;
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

        if (remoteBundle && !localSnap && !input.slug) {
          const removed = canvas?.removed?.[slug];
          const deletedHere = removed && (!removed.designId || removed.designId === remoteBundle.designId);
          if (deletedHere || input.isHeldElsewhere?.(slug, remoteBundle.designId)) {
            outcomes.push({ slug, action: "noop", commit: remoteCommit, error: null });
            continue;
          }
        }

        const classified = classifyThreeWay(
          baselineDigest,
          localSnap?.contentDigest ?? null,
          remoteBundle?.contentDigest ?? null,
          {
            baselineDesignId: prevState?.designId ?? null,
            localDesignId: localSnap?.designId ?? null,
            remoteDesignId: remoteBundle?.designId ?? null,
          },
        );

        // Two computers edited the same design: the later edit is the current version and the other one is kept.
        // Without an ID, only an earlier sync shows that two designs with one name are the same.
        let decision = classified;
        let unpushedEditedAt: number | undefined;
        const isSameDesign = localSnap?.designId === remoteBundle?.designId && Boolean(localSnap?.designId ?? baselineDigest);
        if (classified === "conflict" && localSnap && remoteBundle && isSameDesign) {
          const localEditedAt = await snapshotEditedAt(input.storageRoot, slug, localSnap);
          if (localEditedAt >= (remoteEditedAt ?? 0)) {
            await keepFiles(input.storageRoot, slug, remoteBundle.files, {
              editedAt: remoteEditedAt ?? 0,
              digest: remoteBundle.contentDigest,
            });
            decision = "push_local";
          } else {
            unpushedEditedAt = localEditedAt;
            decision = "pull_remote";
          }
        }

        if (decision === "noop" || decision === "baseline_aligned") {
          const digest = localSnap?.contentDigest ?? remoteBundle?.contentDigest ?? baselineDigest;
          if (digest && (decision === "baseline_aligned" || prevState?.lastStatus !== "synced" || hasUnresolvedConflict(prevState))) {
            stateUpdates.set(slug, {
              repositoryId: repo.repositoryId,
              repoNodeId: activeNodeId,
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
            await installRemoteBundleLocked({
              storageRoot: input.storageRoot,
              slug,
              bundle: remoteBundle,
              repo,
              repoNodeId: activeNodeId,
              visibility: currentPolicy.visibility,
              source: "remote_sync",
              mode: localSnap ? "replace-existing" : "create-new",
              expectedExistingDigest: localSnap?.contentDigest ?? null,
              allowOverwriteShared: false,
              editedAt: remoteEditedAt,
              ...(localSnap
                ? { keepReplaced: { editedAt: unpushedEditedAt ?? (await snapshotEditedAt(input.storageRoot, slug, localSnap)) } }
                : {}),
              meta,
              assertHeld,
              getConfig: readLatestConfig,
              automatic: input.automatic,
              now,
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
            const syncedState: DesignSyncState = {
              repositoryId: repo.repositoryId,
              repoNodeId: activeNodeId,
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
            };
            stateUpdates.set(slug, syncedState);
            // Persist pulled baseline immediately so a subsequent non_fast_forward retry never re-reads a stale pre-pull baseline.
            await persistSyncStates(input.storageRoot, new Map([[slug, syncedState]]), meta);
            pulledCommitsAcrossAttempts.set(slug, remoteCommit);
            outcomes.push({ slug, action: "pulled", commit: remoteCommit, error: null });
          } catch (error) {
            if (error instanceof SyncAbortedByConfigError) {
              outcomes.push({ slug, action: "blocked", commit: null, error: error.message });
              for (const pending of toPush) {
                outcomes.push({ slug: pending.slug, action: "blocked", commit: null, error: error.message });
              }
              for (const remainingSlug of sortedCandidateSlugs.slice(idx + 1)) {
                outcomes.push({ slug: remainingSlug, action: "blocked", commit: null, error: error.message });
              }
              await persistSyncStates(input.storageRoot, stateUpdates, meta).catch(() => {});
              return {
                repositoryId: repo.repositoryId,
                policy: error.policy,
                policyReason: error.message,
                remoteCommit,
                results: outcomes,
              };
            }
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
          if (!isComplete(localSnap)) {
            outcomes.push({ slug, action: "noop", commit: remoteCommit, error: null });
            continue;
          }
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
          results: withPulledHistory(outcomes),
        };
      }

      const finalAuth = await verifyFinalPushAuthorization({
        assertHeld,
        repo,
        verifyWorkspaceRoot: input.workspaceRoot,
        bareDir,
        expectedRepoNodeId: activeNodeId,
        getConfig: readLatestConfig,
        automatic: input.automatic,
        paseoHome,
        runner,
        now,
        remoteOverride: input.remoteOverride,
      });
      if (!finalAuth.ok) {
        await persistSyncStates(input.storageRoot, stateUpdates, meta).catch(() => {});
        return {
          repositoryId: repo.repositoryId,
          policy: finalAuth.policy.policy,
          policyReason: finalAuth.reason,
          remoteCommit,
          results: [
            ...outcomes,
            ...toPush.map(({ slug }) => ({
              slug,
              action: "blocked" as const,
              commit: null,
              error: finalAuth.reason,
            })),
          ],
        };
      }

      const mutations: TreePrefixMutation[] = toPush.map(({ slug, snapshot }) => ({
        prefix: `${DESIGNS_TREE_PREFIX}/${slug}/`,
        files: snapshot.files,
      }));
      const edits = await Promise.all(
        toPush.map(async ({ slug, snapshot }) => ({
          slug,
          editedAt: await snapshotEditedAt(input.storageRoot, slug, snapshot),
        })),
      );
      const newCommit = await buildBareCommit(
        bareDir,
        remoteCommit,
        mutations,
        identity,
        syncCommitMessage(edits),
        runner,
      );
      const pushRes = await pushBareCommitChecked({
        bareDir,
        commitSha: newCommit,
        assertHeld,
        getConfig: readLatestConfig,
        repositoryId: repo.repositoryId,
        visibility: finalAuth.policy.visibility,
        automatic: input.automatic,
        runner,
      });
      if (pushRes.status === "aborted") {
        await persistSyncStates(input.storageRoot, stateUpdates, meta).catch(() => {});
        return {
          repositoryId: repo.repositoryId,
          policy: pushRes.policy,
          policyReason: pushRes.reason,
          remoteCommit,
          results: [
            ...outcomes,
            ...toPush.map(({ slug }) => ({
              slug,
              action: "blocked" as const,
              commit: null,
              error: pushRes.reason,
            })),
          ],
        };
      }
      if (pushRes.status === "non_fast_forward") {
        if (attempt < MAX_PUSH_RETRIES) {
          if (stateUpdates.size > 0) {
            await persistSyncStates(input.storageRoot, stateUpdates, meta).catch(() => {});
          }
          continue;
        }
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
          repoNodeId: finalAuth.policy.repoNodeId ?? activeNodeId,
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
        results: withPulledHistory(outcomes),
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

  return withRepoLock(repo.repositoryId, paseoHome, async (assertHeld) => {
    const repoNodeId = policy.repoNodeId ?? null;
    const bareDir = await ensureBareSyncRepo(repo, { paseoHome, runner, repoNodeId });
    const identity = await resolveGitIdentity(input.workspaceRoot, runner);
    const meta: store.CanvasMetaUpdate = { workspaceId: input.workspaceId, workspaceRoot: input.workspaceRoot };

    const canvas = await store.readCanvasFileStrict(input.storageRoot).catch(() => null);
    const rawRecorded = canvas?.syncState?.[input.slug];
    const recorded =
      rawRecorded?.repositoryId === repo.repositoryId &&
      (!rawRecorded.repoNodeId || !repoNodeId || rawRecorded.repoNodeId === repoNodeId)
        ? rawRecorded
        : undefined;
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
      const activeNodeId = freshPolicy.repoNodeId ?? repoNodeId;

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
        await installRemoteBundleLocked({
          storageRoot: input.storageRoot,
          slug: input.slug,
          bundle: remoteBundle,
          repo,
          repoNodeId: activeNodeId,
          visibility: freshPolicy.visibility,
          source: "remote_sync",
          mode: localExists ? "replace-existing" : "create-new",
          expectedExistingDigest: localExists ? expectedLocalDigest : null,
          allowOverwriteShared: true,
          ...(localExists
            ? { keepReplaced: { editedAt: await store.designUpdatedAt(input.storageRoot, input.slug) } }
            : {}),
          meta,
          assertHeld,
          getConfig: readLatestConfig,
          automatic: false,
          now,
        });
        await persistSyncStates(
          input.storageRoot,
          new Map([
            [
              input.slug,
              {
                repositoryId: repo.repositoryId,
                repoNodeId: activeNodeId,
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
      if (hasVideo(snapshot.manifest)) throw new VideoStaysLocalError();
      if (expectedLocalDigest && snapshot.contentDigest !== expectedLocalDigest) {
        throw new Error("Local copy changed after the conflict was detected; sync again before keeping local.");
      }

      if (!isComplete(snapshot)) throw new Error(`Design "${input.slug}" has pages that are not written yet.`);

      if (fetched.commit && remoteBundle && remoteBundle.designId === snapshot.designId) {
        const [latest] = await listPushedVersions(bareDir, fetched.commit, input.slug, 1, runner);
        await keepFiles(input.storageRoot, input.slug, remoteBundle.files, {
          editedAt: latest?.editedAt ?? 0,
          digest: remoteBundle.contentDigest,
        });
      }

      const finalAuth = await verifyFinalPushAuthorization({
        assertHeld,
        repo,
        verifyWorkspaceRoot: input.workspaceRoot,
        bareDir,
        expectedRepoNodeId: activeNodeId,
        getConfig: readLatestConfig,
        automatic: false,
        paseoHome,
        runner,
        now,
        remoteOverride: input.remoteOverride,
      });
      if (!finalAuth.ok) throw new Error(finalAuth.reason);

      const newCommit = await buildBareCommit(
        bareDir,
        fetched.commit,
        [{ prefix: `${DESIGNS_TREE_PREFIX}/${input.slug}/`, files: snapshot.files }],
        identity,
        `design-canvas: resolve conflict keeping local ${input.slug}`,
        runner,
      );
      const pushed = await pushBareCommitChecked({
        bareDir,
        commitSha: newCommit,
        assertHeld,
        getConfig: readLatestConfig,
        repositoryId: repo.repositoryId,
        visibility: finalAuth.policy.visibility,
        automatic: false,
        runner,
      });
      if (pushed.status === "aborted") {
        throw new SyncAbortedByConfigError(pushed.policy, pushed.reason);
      }
      if (pushed.status === "non_fast_forward") {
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
              repoNodeId: finalAuth.policy.repoNodeId ?? activeNodeId,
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

  return withRepoLock(repo.repositoryId, paseoHome, async (assertHeld) => {
    const repoNodeId = policy.repoNodeId ?? null;
    const bareDir = await ensureBareSyncRepo(repo, { paseoHome, runner, repoNodeId });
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
        // Fail closed on commit drift unless we can prove THIS slug's content/identity stayed unchanged.
        const priorBundle = await readRemoteDesignBundle(bareDir, input.expectedRemoteCommit, input.slug, runner).catch(
          () => null,
        );
        const unchangedFromPrior =
          Boolean(priorBundle) &&
          priorBundle!.contentDigest === remoteBundle.contentDigest &&
          (priorBundle!.designId ?? null) === (remoteBundle.designId ?? null);
        const unchangedFromRecorded =
          !priorBundle &&
          recorded?.baseCommit === input.expectedRemoteCommit &&
          Boolean(recorded?.baseContentDigest) &&
          remoteBundle.contentDigest === recorded!.baseContentDigest;
        if (!unchangedFromPrior && !unchangedFromRecorded) {
          throw new Error(
            `Remote design "${input.slug}" changed since commit ${input.expectedRemoteCommit.slice(0, 7)}; sync before deleting.`,
          );
        }
      }

      const finalAuth = await verifyFinalPushAuthorization({
        assertHeld,
        repo,
        verifyWorkspaceRoot: input.workspaceRoot,
        bareDir,
        expectedRepoNodeId: repoNodeId,
        getConfig: readLatestConfig,
        automatic: false,
        paseoHome,
        runner,
        now,
        remoteOverride: input.remoteOverride,
      });
      if (!finalAuth.ok) throw new Error(finalAuth.reason);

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
      const pushed = await pushBareCommitChecked({
        bareDir,
        commitSha: newCommit,
        assertHeld,
        getConfig: readLatestConfig,
        repositoryId: repo.repositoryId,
        visibility: finalAuth.policy.visibility,
        automatic: false,
        runner,
      });
      if (pushed.status === "aborted") {
        throw new SyncAbortedByConfigError(pushed.policy, pushed.reason);
      }
      if (pushed.status === "non_fast_forward") {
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
  assertHeld?: () => Promise<void>;
  remoteOverride?: { remoteUrl: string; nameWithOwner: string; defaultBranch?: string | null };
}): Promise<{ commit: string; snapshot: DesignSnapshot; visibility: "private" | "public" | "unknown" }> {
  const runner = input.runner ?? defaultCommandRunner;
  const now = input.now ?? Date.now;
  const paseoHome = input.paseoHome ?? resolvePaseoHome();
  const assertHeld = input.assertHeld ?? (async () => {});
  const identity = await resolveGitIdentity(input.workspaceRoot, runner);
  const meta: store.CanvasMetaUpdate = { workspaceId: input.workspaceId, workspaceRoot: input.workspaceRoot };

  for (let attempt = 1; attempt <= MAX_PUSH_RETRIES; attempt++) {
    const policy = await checkRepoPublishPolicy(input.repo, input.getConfig(), {
      runner,
      now,
      refreshVisibility: true,
      paseoHome,
    });
    if (!policy.allowed) {
      throw new Error(policy.reason ?? "Publishing designs to GitHub is blocked for this repository.");
    }
    const activeNodeId = policy.repoNodeId ?? null;
    const bareDir = await ensureBareSyncRepo(input.repo, { paseoHome, runner, repoNodeId: activeNodeId });

    const fetched = await fetchDesignBranch(bareDir, runner);
    const canvas = await store.readCanvasFileStrict(input.storageRoot).catch(() => null);
    const rawPrev = canvas?.syncState?.[input.slug];
    const prevState =
      rawPrev?.repositoryId === input.repo.repositoryId &&
      (!rawPrev.repoNodeId || !activeNodeId || rawPrev.repoNodeId === activeNodeId)
        ? rawPrev
        : undefined;

    if (hasUnresolvedConflict(prevState)) {
      throw new Error(
        `Design "${input.slug}" has an unresolved GitHub sync conflict. Resolve the conflict before publishing to a PR.`,
      );
    }

    const snapshot = await captureDesignSnapshot(input.storageRoot, input.slug, { now });
    if (hasVideo(snapshot.manifest)) throw new VideoStaysLocalError();
    if (!isComplete(snapshot)) {
      const missing = snapshot.manifest.artboards
        .filter(({ file }) => !snapshot.files.has(file))
        .map(({ file }) => file);
      throw new Error(
        `Design "${input.slug}" is incomplete (missing ${missing.join(", ")}); write all declared artboard files before publishing.`,
      );
    }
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

    const finalAuth = await verifyFinalPushAuthorization({
      assertHeld,
      repo: input.repo,
      verifyWorkspaceRoot: input.workspaceRoot,
      bareDir,
      expectedRepoNodeId: activeNodeId,
      getConfig: input.getConfig,
      automatic: false,
      paseoHome,
      runner,
      now,
      remoteOverride: input.remoteOverride,
    });
    if (!finalAuth.ok) {
      throw new Error(finalAuth.reason);
    }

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
    const pushed = await pushBareCommitChecked({
      bareDir,
      commitSha: newCommit,
      assertHeld,
      getConfig: input.getConfig,
      repositoryId: input.repo.repositoryId,
      visibility: finalAuth.policy.visibility,
      automatic: false,
      runner,
    });
    if (pushed.status === "aborted") {
      throw new SyncAbortedByConfigError(pushed.policy, pushed.reason);
    }
    if (pushed.status === "non_fast_forward") {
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
            repoNodeId: finalAuth.policy.repoNodeId ?? activeNodeId,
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

    return { commit: newCommit, snapshot, visibility: finalAuth.policy.visibility };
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
 * AND matches the immutable `repoNodeId` binding (H1; never mutates disk during read-only Home listing).
 */
export async function findExistingBareSyncRepo(
  repositoryId: string,
  paseoHome = resolvePaseoHome(),
  repoNodeId?: string | null,
): Promise<string | null> {
  const syncRoot = await resolveSyncRootDir(paseoHome);
  const key = repositoryId.trim().toLowerCase();
  const effectiveNodeId = repoNodeId ?? (await getBoundRepoNodeId(key, paseoHome));
  const candidates = effectiveNodeId
    ? [path.join(syncRoot, `${repoSyncHash(key, effectiveNodeId)}.git`)]
    : [path.join(syncRoot, `${repoSyncHash(key)}.git`)];

  for (const bareDir of candidates) {
    try {
      const dirInfo = await lstat(bareDir);
      if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) continue;
      const headInfo = await lstat(path.join(bareDir, "HEAD"));
      if (headInfo.isSymbolicLink() || !headInfo.isFile()) continue;
      const identity = await readBareRepoIdentity(bareDir);
      if (effectiveNodeId && identity?.repoNodeId && identity.repoNodeId !== effectiveNodeId) continue;
      if (identity && identity.repositoryId !== key) continue;
      return bareDir;
    } catch {
      continue;
    }
  }
  return null;
}

export interface RemoteDiscoveredDesign {
  slug: string;
  designId: string | null;
  title: string;
  kind: "prototype" | "wireframe" | "one-pager" | "slides" | "other" | null;
  artboards: number;
  openComments: number;
  hasLiving: boolean;
  madeWith?: string;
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
 * Memoizes clean reads by `(bareDir, commitSha)` and NEVER caches transient Git/I/O failures (M5).
 */
export async function readCachedRemoteRepoIndex(
  repositoryId: string,
  options?: { paseoHome?: string; runner?: CommandRunner; repoNodeId?: string | null },
): Promise<CachedRemoteRepoIndex | null> {
  const runner = options?.runner ?? defaultCommandRunner;
  const paseoHome = options?.paseoHome ?? resolvePaseoHome();
  const key = repositoryId.trim().toLowerCase();
  const bareDir = await findExistingBareSyncRepo(key, paseoHome, options?.repoNodeId);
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
  let transientReadFailure = false;
  try {
    const readCat = await readRemoteCatalogStrict(bareDir, commit, runner);
    if (readCat.status === "ok") catalog = readCat.catalog;
    else if (readCat.status === "corrupt") catalogError = readCat.error;
  } catch (error) {
    catalogError = describe(error);
    transientReadFailure = true;
  }

  let slugs: string[];
  try {
    slugs = await listRemoteDesignSlugs(bareDir, commit, runner);
  } catch {
    // Transient git/I/O read error: never cache an empty design list for this commit (M5).
    return null;
  }

  const designs: RemoteDiscoveredDesign[] = [];

  for (const slug of slugs) {
    // Per design, so catalog-only or sibling-design pushes never change an untouched design's time or order.
    const [latest] = await listPushedVersions(bareDir, commit, slug, 1, runner).catch(() => []);
    const designUpdatedAt = latest?.editedAt ?? commitTimeMs;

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
        hasLiving: hasLivingTracking(bundle.manifest),
        madeWith: bundle.manifest.madeWith,
        updatedAt: designUpdatedAt,
        remoteCommit: commit,
        contentDigest: bundle.contentDigest,
        coverVersion: `${commit.slice(0, 12)}-${bundle.contentDigest.slice(0, 12)}`,
        error: null,
      });
    } catch (error) {
      if (error instanceof SyncTransportError) {
        transientReadFailure = true;
      }
      designs.push({
        slug,
        designId: null,
        title: slug,
        kind: null,
        artboards: 0,
        openComments: 0,
        hasLiving: false,
        updatedAt: designUpdatedAt,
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
  if (!transientReadFailure) {
    const prefix = `${path.resolve(bareDir)}::`;
    for (const existingKey of remoteRepoIndexCache.keys()) {
      if (existingKey.startsWith(prefix)) remoteRepoIndexCache.delete(existingKey);
    }
    remoteRepoIndexCache.set(cacheKey, index);
  }
  return index;
}

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MAX_REMOTE_COVER_PNG_BYTES = 4 * 1024 * 1024;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;

/**
 * Reads a strictly sandboxed cover preview for a remote-only design from the local bare mirror:
 * - For native image covers (`asImage: true`): uses a verified PNG snapshot from `snapshots/<slug>/`
 *   ONLY when `manifest.json` matches the current first artboard's `file`, `contentHash`, and
 *   SHA-256 `pngSha256` (M4) plus PNG magic bytes and size bounds.
 * - For web covers (`asImage: false`): inlines CSS/images strictly from the in-memory bundle (zero
 *   host filesystem reads) and runs `prepareHtmlForPngExport()` so ZERO scripts execute (`staticOnly: true`).
 */
export async function readRemoteDesignCover(
  repositoryId: string,
  slug: string,
  options?: { paseoHome?: string; runner?: CommandRunner; asImage?: boolean; repoNodeId?: string | null },
): Promise<{ cover: ArtboardView | null; dataUrl: string | null; version: string | null }> {
  const runner = options?.runner ?? defaultCommandRunner;
  const paseoHome = options?.paseoHome ?? resolvePaseoHome();
  const bareDir = await findExistingBareSyncRepo(repositoryId.trim().toLowerCase(), paseoHome, options?.repoNodeId);
  if (!bareDir) return { cover: null, dataUrl: null, version: null };

  const rev = await runner.run("git", ["--git-dir", bareDir, "rev-parse", "--verify", REMOTE_BRANCH_REF]);
  if (rev.exitCode !== 0 || !rev.stdout.trim()) return { cover: null, dataUrl: null, version: null };
  const commit = rev.stdout.trim();

  const bundle = await readRemoteDesignBundle(bareDir, commit, slug, runner).catch(() => null);
  const first = bundle?.manifest.artboards[0];
  if (!bundle || !first) return { cover: null, dataUrl: null, version: null };

  const coverVersion = `${commit.slice(0, 12)}-${bundle.contentDigest.slice(0, 12)}`;
  const rawHtml = bundle.files.get(first.file);
  if (!rawHtml) return { cover: null, dataUrl: null, version: coverVersion };

  if (options?.asImage) {
    const inlinedForHash = await inlineBundleHtmlFromMemory(rawHtml.toString("utf8"), first.file, bundle.files, {
      inlineScripts: true,
    });
    const expectedContentHash = computeArtboardSnapshotHash(first.width, first.height, inlinedForHash);
    const snapManifest = (await readRemoteJsonBlob(
      bareDir,
      commit,
      `${SNAPSHOTS_TREE_PREFIX}/${slug}/manifest.json`,
      runner,
    )) as {
      artboards?: Array<{
        id?: unknown;
        file?: unknown;
        contentHash?: unknown;
        pngFile?: unknown;
        pngSha256?: unknown;
      }>;
    } | null;
    const snapEntry = snapManifest?.artboards?.find((b) => b.id === first.id);
    if (
      snapEntry &&
      snapEntry.file === first.file &&
      snapEntry.contentHash === expectedContentHash &&
      typeof snapEntry.pngFile === "string" &&
      snapEntry.pngFile.length > 0 &&
      !/[/\\]|\.\./.test(snapEntry.pngFile) &&
      typeof snapEntry.pngSha256 === "string" &&
      SHA256_HEX_RE.test(snapEntry.pngSha256)
    ) {
      const pngRel = `${SNAPSHOTS_TREE_PREFIX}/${slug}/${snapEntry.pngFile}`;
      const pngBytes = await readRemoteRawBlob(bareDir, commit, pngRel, runner);
      if (
        pngBytes &&
        pngBytes.length >= 16 &&
        pngBytes.length <= MAX_REMOTE_COVER_PNG_BYTES &&
        pngBytes.subarray(0, 8).equals(PNG_MAGIC)
      ) {
        const actualSha = createHash("sha256").update(pngBytes).digest("hex");
        if (actualSha === snapEntry.pngSha256) {
          return {
            cover: null,
            dataUrl: `data:image/png;base64,${pngBytes.toString("base64")}`,
            version: coverVersion,
          };
        }
      }
    }
    return { cover: null, dataUrl: null, version: coverVersion };
  }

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
  remoteOverride?: { remoteUrl: string; nameWithOwner: string; defaultBranch?: string | null };
}

export interface SyncHealth {
  catalogSyncLastError: "catalog_sync_failed" | null;
  archiveSyncLastError: "archive_sync_failed" | null;
  updatedAt: number;
}

export async function readSyncHealth(repositoryId: string, paseoHome = resolvePaseoHome()): Promise<SyncHealth> {
  const root = await resolveSyncRootDir(paseoHome);
  const file = path.join(root, repoSyncHash(repositoryId) + ".sync-health.json");
  try {
    const info = await lstat(file);
    if (!info.isFile() || info.size > 4096) throw new Error("Invalid sync health file.");
    const { syncHealth } = JSON.parse(await readFile(file, "utf8"));
    if (!Number.isSafeInteger(syncHealth?.updatedAt)) throw new Error("Invalid sync health timestamp.");
    return {
      catalogSyncLastError: syncHealth.catalogSyncLastError ? "catalog_sync_failed" : null,
      archiveSyncLastError: syncHealth.archiveSyncLastError ? "archive_sync_failed" : null,
      updatedAt: syncHealth.updatedAt,
    };
  } catch (error) {
    if (!isMissing(error)) throw error;
    return { catalogSyncLastError: null, archiveSyncLastError: null, updatedAt: 0 };
  }
}

export async function recordSyncHealth(
  repositoryId: string,
  patch: Partial<Pick<SyncHealth, "catalogSyncLastError" | "archiveSyncLastError">>,
  paseoHome = resolvePaseoHome(),
): Promise<void> {
  try {
    const root = await resolveSyncRootDir(paseoHome);
    const file = path.join(root, repoSyncHash(repositoryId) + ".sync-health.json");
    await withCrossProcessLock(file + ".lock", async assertHeld => {
      const current = await readSyncHealth(repositoryId, paseoHome);
      const syncHealth = { ...current, ...patch, updatedAt: Date.now() };
      await assertHeld();
      await store.writeFileAtomic(file, JSON.stringify({ syncHealth }));
    });
  } catch {
    console.warn("[design-canvas] Cannot persist sync health. Check the local sync directory.");
  }
}

export interface SyncCatalogResult {
  repositoryId: string;
  policy: RepoPolicyStatus;
  policyReason: string | null;
  fetched: boolean;
  pushed: boolean;
  localChanged: boolean;
  commit: string | null;
  error: string | null;
}

/**
 * Synchronizes `catalog/home.json` for a single verified GitHub repository using field-level LWW
 * merge and exact-path bare commit replacement (preserving all `designs/`, `snapshots/`, and any
 * sibling files under `catalog/`). Enforces fail-closed live visibility verification + immutable
 * repository identity inside `withRepoLock`, plus `verifyFinalPushAuthorization` right before push (H1/H2/H4).
 */
export async function syncCatalogWithRemote(input: SyncCatalogInput): Promise<SyncCatalogResult> {
  const record = (failed: boolean) => recordSyncHealth(input.repo.repositoryId, {
    catalogSyncLastError: failed ? "catalog_sync_failed" : null,
  }, input.paseoHome);
  try {
    const result = await runCatalogSync(input);
    const expectedPolicySkip =
      result.policy === "sync_off" ||
      result.policy === "blocked_public" ||
      (input.automatic === true && result.policyReason !== null && result.error === null && result.policy !== "blocked_unknown");
    if (!expectedPolicySkip) {
      await record(Boolean(result.error || result.policy === "blocked_unknown" || !result.fetched));
    }
    return result;
  } catch (error) {
    await record(true);
    throw error;
  }
}

async function runCatalogSync(input: SyncCatalogInput): Promise<SyncCatalogResult> {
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
      policyReason:
        prePolicy.reason ??
        (input.automatic && !prePolicy.autoAllowed ? "Automatic sync is disabled in manual sync mode." : null),
      fetched: false,
      pushed: false,
      localChanged: false,
      commit: null,
      error: null,
    };
  }

  return withRepoLock(input.repo.repositoryId, paseoHome, async (assertHeld) => {
    const repoNodeId = prePolicy.repoNodeId ?? null;
    const bareDir = await ensureBareSyncRepo(input.repo, { paseoHome, runner, repoNodeId });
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
          policyReason:
            livePolicy.reason ??
            (input.automatic && !livePolicy.autoAllowed ? "Automatic sync is disabled in manual sync mode." : null),
          fetched: false,
          pushed: false,
          localChanged: false,
          commit: null,
          error: null,
        };
      }
      const activeNodeId = livePolicy.repoNodeId ?? repoNodeId;

      const fetched = await fetchDesignBranch(bareDir, runner);
      lastRepoFetchAt.set(input.repo.repositoryId, now());

      const postFetchGate = checkSyncConfigGate({
        config: readLatestConfig(),
        repositoryId: input.repo.repositoryId,
        visibility: livePolicy.visibility,
        automatic: input.automatic,
      });
      if (!postFetchGate.allowed) {
        return {
          repositoryId: input.repo.repositoryId,
          policy: postFetchGate.policy,
          policyReason: postFetchGate.reason,
          fetched: true,
          pushed: false,
          localChanged: false,
          commit: fetched.commit,
          error: null,
        };
      }

      let remoteCatalog: RemoteCatalogFile | null = null;
      if (fetched.commit) {
        const readRes = await readRemoteCatalogStrict(bareDir, fetched.commit, runner);
        if (readRes.status === "corrupt") {
          return {
            repositoryId: input.repo.repositoryId,
            policy: livePolicy.policy,
            policyReason: null,
            fetched: true,
            pushed: false,
            localChanged: false,
            commit: fetched.commit,
            error: `Refusing to overwrite corrupt remote ${REMOTE_CATALOG_PATH}: ${readRes.error}`,
          };
        }
        if (readRes.status === "ok") remoteCatalog = readRes.catalog;
      }

      await assertHeld();
      const preMergeGate = checkSyncConfigGate({
        config: readLatestConfig(),
        repositoryId: input.repo.repositoryId,
        visibility: livePolicy.visibility,
        automatic: input.automatic,
      });
      if (!preMergeGate.allowed) {
        return {
          repositoryId: input.repo.repositoryId,
          policy: preMergeGate.policy,
          policyReason: preMergeGate.reason,
          fetched: true,
          pushed: false,
          localChanged: false,
          commit: fetched.commit,
          error: null,
        };
      }

      const mergedRes = await mergeRemoteScopeIntoLocalCatalog({
        repositoryId: input.repo.repositoryId,
        repoNodeId: activeNodeId,
        remoteCatalog,
        paseoHome,
      });

      if (!mergedRes.remoteNeedsUpdate) {
        return {
          repositoryId: input.repo.repositoryId,
          policy: livePolicy.policy,
          policyReason: null,
          fetched: true,
          pushed: false,
          localChanged: mergedRes.localChanged,
          commit: fetched.commit,
          error: null,
        };
      }

      const finalAuth = await verifyFinalPushAuthorization({
        assertHeld,
        repo: input.repo,
        verifyWorkspaceRoot: input.repo.repoRoot,
        bareDir,
        expectedRepoNodeId: activeNodeId,
        getConfig: readLatestConfig,
        automatic: input.automatic,
        paseoHome,
        runner,
        now,
        remoteOverride: input.remoteOverride,
      });
      if (!finalAuth.ok) {
        return {
          repositoryId: input.repo.repositoryId,
          policy: finalAuth.policy.policy,
          policyReason: finalAuth.reason,
          fetched: true,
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

      const pushRes = await pushBareCommitChecked({
        bareDir,
        commitSha: newCommit,
        assertHeld,
        getConfig: readLatestConfig,
        repositoryId: input.repo.repositoryId,
        visibility: finalAuth.policy.visibility,
        automatic: input.automatic,
        runner,
      });
      if (pushRes.status === "aborted") {
        return {
          repositoryId: input.repo.repositoryId,
          policy: pushRes.policy,
          policyReason: pushRes.reason,
          fetched: true,
          pushed: false,
          localChanged: mergedRes.localChanged,
          commit: fetched.commit,
          error: null,
        };
      }
      if (pushRes.status === "ok") {
        lastRepoFetchAt.set(input.repo.repositoryId, now());
        return {
          repositoryId: input.repo.repositoryId,
          policy: finalAuth.policy.policy,
          policyReason: null,
          fetched: true,
          pushed: true,
          localChanged: mergedRes.localChanged,
          commit: newCommit,
          error: null,
        };
      }
      if (attempt === MAX_PUSH_RETRIES) {
        return {
          repositoryId: input.repo.repositoryId,
          policy: finalAuth.policy.policy,
          policyReason: null,
          fetched: true,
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
      fetched: false,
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
      let cfg: DesignCanvasConfig;
      try {
        cfg = input.getReadyConfig ? await input.getReadyConfig() : input.getConfig();
      } catch {
        await recordSyncHealth(key, { catalogSyncLastError: "catalog_sync_failed" }, input.paseoHome);
        return;
      }
      // Background catalog pushes run strictly in auto-private mode; manual mode stays local-only until Sync (H4).
      if (cfg.githubSyncMode !== "auto-private") return;
      await syncCatalogWithRemote({
        repo: input.repo,
        config: cfg,
        getConfig: input.getConfig,
        automatic: true,
        paseoHome: input.paseoHome,
      });
    })().catch(() => console.warn("[design-canvas] Catalog sync failed. Check repository access and retry sync."));
  }, 1_200);
  catalogSyncTimers.set(key, timer);
}

/**
 * Dedicated single-design pull-only installation from a verified GitHub repo's `design-canvas`
 * branch into a target workspace's storage root (C2/H1/H2/H7).
 * - Re-verifies target workspace GitHub origin & push URLs inside the lock.
 * - Rejects stale remote cards when `expectedCommit` / `expectedDesignId` / `expectedContentDigest` diverge.
 * - NEVER uploads unrelated local designs, NEVER overwrites colliding local folders, and explicitly
 *   revokes host-local Living auto-execution authority on every pulled bundle.
 */
export async function pullRemoteDesignOnly(input: {
  repo: DetectedGitHubRepo;
  storageRoot: string;
  workspaceId?: string | null;
  workspaceRoot: string;
  slug: string;
  expectedDesignId?: string | null;
  expectedCommit?: string | null;
  expectedContentDigest?: string | null;
  config: DesignCanvasConfig;
  getConfig?: () => DesignCanvasConfig;
  meta?: store.CanvasMetaUpdate;
  paseoHome?: string;
  runner?: CommandRunner;
  now?: () => number;
  remoteOverride?: { remoteUrl: string; nameWithOwner: string; defaultBranch?: string | null };
}): Promise<{ slug: string; commit: string; alreadyLocal: boolean }> {
  const runner = input.runner ?? defaultCommandRunner;
  const now = input.now ?? Date.now;
  const paseoHome = input.paseoHome ?? resolvePaseoHome();
  const readLatestConfig = () => (input.getConfig ? input.getConfig() : input.config);

  return withRepoLock(input.repo.repositoryId, paseoHome, async (assertHeld) => {
    // Re-verify the ACTUAL target workspace directory resolves to the exact authorized repository (H2).
    const wsRepo = await detectGitHubRepo(input.workspaceRoot, {
      runner,
      remoteOverride: input.remoteOverride,
    });
    if (!wsRepo || wsRepo.repositoryId !== input.repo.repositoryId) {
      throw new Error(
        `Target workspace does not match authorized GitHub repository "${input.repo.nameWithOwner}".`,
      );
    }

    const livePolicy = await checkRepoPublishPolicy(wsRepo, readLatestConfig(), {
      runner,
      now,
      refreshVisibility: true,
      paseoHome,
    });
    if (!livePolicy.allowed) {
      throw new Error(livePolicy.reason ?? `Sync policy (${livePolicy.policy}) blocks pulling from ${wsRepo.nameWithOwner}.`);
    }
    const activeNodeId = livePolicy.repoNodeId ?? null;

    const bareDir = await ensureBareSyncRepo(wsRepo, { paseoHome, runner, repoNodeId: activeNodeId });
    const fetched = await fetchDesignBranch(bareDir, runner);
    lastRepoFetchAt.set(wsRepo.repositoryId, now());
    if (!fetched.commit) {
      throw new Error(`No remote design-canvas branch found on ${wsRepo.nameWithOwner}.`);
    }

    const bundle = await readRemoteDesignBundle(bareDir, fetched.commit, input.slug, runner);
    if (!bundle) {
      throw new Error(`Design "${input.slug}" was not found on ${wsRepo.nameWithOwner} (${DESIGN_CANVAS_BRANCH}).`);
    }
    if (input.expectedDesignId && bundle.designId !== input.expectedDesignId) {
      throw new Error(
        `Remote design "${input.slug}" identity (${bundle.designId ?? "missing"}) does not match expected design (${input.expectedDesignId}). Refresh Design Home and retry.`,
      );
    }
    if (input.expectedContentDigest && bundle.contentDigest !== input.expectedContentDigest) {
      throw new Error(
        `Remote design "${input.slug}" changed on GitHub since Design Home was loaded. Refresh Design Home and retry.`,
      );
    }
    if (input.expectedCommit && fetched.commit !== input.expectedCommit && !input.expectedContentDigest) {
      const priorBundle = await readRemoteDesignBundle(bareDir, input.expectedCommit, input.slug, runner).catch(
        () => null,
      );
      if (
        !priorBundle ||
        priorBundle.contentDigest !== bundle.contentDigest ||
        (priorBundle.designId ?? null) !== (bundle.designId ?? null)
      ) {
        throw new Error(
          `Remote design "${input.slug}" changed after commit ${input.expectedCommit.slice(0, 7)}. Refresh Design Home and retry.`,
        );
      }
    }

    // Open locally ONLY if BOTH strict identity AND portable content digest prove identical copies (H7).
    const existingLocal = await store.readManifest(input.storageRoot, input.slug);
    if (existingLocal.manifest) {
      const idsStrictlyMatch =
        Boolean(bundle.designId && existingLocal.manifest.designId && existingLocal.manifest.designId === bundle.designId) ||
        (!bundle.designId && !existingLocal.manifest.designId && !input.expectedDesignId);
      if (idsStrictlyMatch) {
        const localSnap = await captureDesignSnapshot(input.storageRoot, input.slug, { now }).catch(() => null);
        if (localSnap && localSnap.contentDigest === bundle.contentDigest) {
          return { slug: input.slug, commit: fetched.commit, alreadyLocal: true };
        }
      }
      throw new TargetDirectoryCollisionError(
        `A different local design or modified local copy already occupies "${input.slug}/" in this workspace.`,
      );
    }

    const installed = await installRemoteBundleLocked({
      storageRoot: input.storageRoot,
      slug: input.slug,
      bundle,
      repo: wsRepo,
      repoNodeId: activeNodeId,
      visibility: livePolicy.visibility,
      source: "remote_pull",
      mode: "create-new",
      editedAt: (await listPushedVersions(bareDir, fetched.commit, input.slug, 1, runner).catch(() => []))[0]?.editedAt,
      meta: {
        ...input.meta,
        workspaceId: input.workspaceId ?? input.meta?.workspaceId,
        workspaceRoot: input.workspaceRoot,
        repositoryId: wsRepo.repositoryId,
      },
      assertHeld,
      getConfig: readLatestConfig,
      automatic: false,
      now,
    });

    await persistSyncStates(
      input.storageRoot,
      new Map([
        [
          input.slug,
          {
            repositoryId: wsRepo.repositoryId,
            repoNodeId: activeNodeId,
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
