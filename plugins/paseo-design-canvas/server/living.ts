import { createHash, randomBytes } from "node:crypto";
import { lstat, mkdir, readdir, readFile, realpath, rm } from "node:fs/promises";
import path from "node:path";
import {
  type CanvasFile,
  COMMENTS_FILE,
  isOpen,
  type LivingDesign,
  type LivingRuntimeState,
  type LivingRuntimeStatus,
  type Manifest,
  MANIFEST_FILE,
} from "../shared/design";
import type { LivingCheckItem } from "../shared/rpc";
import type { DesignCanvasConfig } from "../shared/settings";
import { TWEAKS_CSS, TWEAKS_FILE } from "../shared/tweaks";
import {
  type CommandRunner,
  defaultCommandRunner,
  detectDefaultBranchFromGit,
  detectGitHubRepo,
  getBoundRepoNodeId,
} from "./github-guard";
import { hasUnresolvedConflict } from "./github-sync";
import { PathError, resolvePaseoHome } from "./paths";
import * as store from "./store";
import {
  captureDesignSnapshot,
  installBundleAtomically,
  MAX_BUNDLE_BYTES,
  MAX_BUNDLE_FILES,
  parseRemoteDesignBundle,
} from "./sync-bundle";
import type { PaseoApi } from "./workspace";

export const CANDIDATE_READY_MARKER = ".candidate-ready.json";
const CANDIDATE_READY_MARKER_MAX_BYTES = 8 * 1024;
const COMMIT_SHA_RE = /^[a-f0-9]{7,40}$/;
const MAX_ATTEMPTS_PER_TARGET = 2;
const MAX_ACTIVE_PER_REPO = 1;
const STALE_RUNNING_MS = 15 * 60_000;
const MAX_PERSISTED_PATHS = 64;
const MAX_PERSISTED_ERROR = 500;

export const APPLYABLE_CANDIDATE_STATUSES: ReadonlySet<LivingRuntimeStatus> = new Set([
  "candidate_ready",
  "blocked_by_open_comments",
  "blocked_by_local_changes",
  "blocked_by_conflict",
  "blocked_by_unreadable_state",
]);

/**
 * Verifies host-local authorization before automatic Living Design background execution or
 * auto-installation (C2). Remote pulls, remote replacements, repo identity changes, designId
 * changes, or watchPaths/sourceRef edits never inherit automatic execution authority.
 */
export function evaluateLivingExecutionAuth(input: {
  canvas: CanvasFile | null;
  slug: string;
  manifest: Manifest;
  repositoryId: string | null;
  repoNodeId: string | null;
}): { authorized: boolean; reason: string | null } {
  const living = input.manifest.living;
  if (!living) return { authorized: false, reason: "Design does not have Living Design tracking enabled." };
  const auth = input.canvas?.livingAuth?.[input.slug];
  if (!auth || !auth.authorized) {
    return {
      authorized: false,
      reason: "Background Living Design catch-up requires explicit local authorization on this host.",
    };
  }
  const expectedHash = store.computeLivingConfigHash(living);
  if (auth.livingConfigHash !== expectedHash) {
    return {
      authorized: false,
      reason: "Living Design watchPaths or sourceRef changed since local authorization.",
    };
  }
  if ((auth.designId ?? null) !== (input.manifest.designId ?? null)) {
    return {
      authorized: false,
      reason: "Design identity changed since local Living Design authorization.",
    };
  }
  const authRepoId = auth.repositoryId ?? null;
  const curRepoId = input.repositoryId ?? null;
  if (authRepoId !== curRepoId) {
    return {
      authorized: false,
      reason: "Repository origin changed since local Living Design authorization.",
    };
  }
  const authNodeId = auth.repoNodeId ?? null;
  const curNodeId = input.repoNodeId ?? null;
  if (authNodeId && curNodeId && authNodeId !== curNodeId) {
    return {
      authorized: false,
      reason: "Immutable GitHub repository ID changed since local Living Design authorization.",
    };
  }
  if (authNodeId && !curNodeId) {
    return {
      authorized: false,
      reason: "Bound GitHub repository identity could not be verified for Living Design execution.",
    };
  }
  return { authorized: true, reason: null };
}

export interface CandidateReadyMarker {
  targetCommit: string;
  completedAt?: number;
  raw?: string;
}

/** Reads and validates `.candidate-ready.json` strictly (non-symlink regular file with valid `targetCommit`). */
export async function readCandidateReadyMarker(candidateDir: string): Promise<CandidateReadyMarker | null> {
  try {
    const dirInfo = await lstat(candidateDir);
    if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) return null;
    const markerPath = path.join(candidateDir, CANDIDATE_READY_MARKER);
    const markerInfo = await lstat(markerPath);
    if (markerInfo.isSymbolicLink() || !markerInfo.isFile() || markerInfo.size > CANDIDATE_READY_MARKER_MAX_BYTES) {
      return null;
    }
    const raw = await readFile(markerPath, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const record = parsed as Record<string, unknown>;
    if (typeof record.targetCommit !== "string" || !COMMIT_SHA_RE.test(record.targetCommit)) return null;
    if (record.completedAt !== undefined && (typeof record.completedAt !== "number" || !Number.isFinite(record.completedAt))) {
      return null;
    }
    return {
      targetCommit: record.targetCommit,
      ...(record.completedAt !== undefined ? { completedAt: record.completedAt } : {}),
      raw,
    };
  } catch {
    return null;
  }
}

function sameMarkerIdentity(a: CandidateReadyMarker, b: CandidateReadyMarker | null): boolean {
  return Boolean(
    b &&
      b.targetCommit === a.targetCommit &&
      b.completedAt === a.completedAt &&
      b.raw === a.raw,
  );
}

class CandidateSwapAbortedError extends Error {
  constructor(
    readonly result: { status: LivingRuntimeStatus; appliedCommit: null; reason: string },
  ) {
    super(result.reason);
  }
}

const EXITED_AGENT_STATUSES: ReadonlySet<string> = new Set([
  "idle",
  "completed",
  "stopped",
  "archived",
  "failed",
  "error",
  "cancelled",
  "closed",
]);

/** Single source of truth for whether a persisted Living candidate is complete, bound to its targetCommit & designId, and applyable. */
export async function isLivingCandidateReady(
  state: LivingRuntimeState | null | undefined,
  slug: string,
  storageRoot?: string,
): Promise<boolean> {
  if (!state?.candidateDir || !state.targetCommit) return false;
  if (!APPLYABLE_CANDIDATE_STATUSES.has(state.status)) return false;
  const marker = await readCandidateReadyMarker(state.candidateDir);
  if (!marker || marker.targetCommit !== state.targetCommit) return false;
  try {
    const files = await readCandidateDirectoryFiles(state.candidateDir, {
      expectedTargetCommit: state.targetCommit,
      expectedMarker: marker,
    });
    if (!files) return false;
    const parsed = parseRemoteDesignBundle(slug, files);
    const stateDesignId = state.designId ?? null;
    if (storageRoot) {
      const liveRead = await store.readManifest(storageRoot, slug);
      if (!liveRead.manifest || !liveRead.manifest.living) return false;
      const liveDesignId = liveRead.manifest.designId ?? null;
      if (liveDesignId) {
        if (parsed.designId !== liveDesignId) return false;
        if (stateDesignId && stateDesignId !== liveDesignId) return false;
      } else if (stateDesignId && parsed.designId !== stateDesignId) {
        return false;
      }
    } else if (stateDesignId && parsed.designId !== stateDesignId) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

async function readCandidateDirectoryFiles(
  candidateDir: string,
  options: { expectedTargetCommit: string; expectedMarker?: CandidateReadyMarker },
): Promise<Map<string, Buffer> | null> {
  const initialMarker = await readCandidateReadyMarker(candidateDir);
  if (!initialMarker || initialMarker.targetCommit !== options.expectedTargetCommit) return null;
  if (options.expectedMarker && !sameMarkerIdentity(options.expectedMarker, initialMarker)) return null;

  const out = new Map<string, Buffer>();
  let totalBytes = 0;

  async function walk(cur: string): Promise<void> {
    const entries = await readdir(cur, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name === ".DS_Store" || entry.name === CANDIDATE_READY_MARKER || entry.name.endsWith(".tmp")) continue;
      const full = path.join(cur, entry.name);
      const st = await lstat(full);
      if (st.isSymbolicLink()) throw new Error(`Refusing symlink in candidate directory: ${entry.name}`);
      if (st.isDirectory()) {
        await walk(full);
      } else if (st.isFile()) {
        if (out.size >= MAX_BUNDLE_FILES) {
          throw new Error(`Candidate exceeds ${MAX_BUNDLE_FILES} file limit`);
        }
        if (totalBytes + st.size > MAX_BUNDLE_BYTES) {
          throw new Error(`Candidate exceeds ${MAX_BUNDLE_BYTES / 1024 / 1024} MB size limit`);
        }
        const bytes = await readFile(full);
        totalBytes += bytes.length;
        if (totalBytes > MAX_BUNDLE_BYTES) {
          throw new Error(`Candidate exceeds ${MAX_BUNDLE_BYTES / 1024 / 1024} MB size limit`);
        }
        const rel = path.relative(candidateDir, full).split(path.sep).join("/");
        out.set(rel, bytes);
      }
    }
  }
  await walk(candidateDir);

  // Re-verify marker identity after reading all candidate files to prevent mid-read target swaps.
  const finalMarker = await readCandidateReadyMarker(candidateDir);
  if (!sameMarkerIdentity(initialMarker, finalMarker)) return null;

  return out.has(MANIFEST_FILE) ? out : null;
}

const livingLocks = new Map<string, Promise<unknown>>();

function withLivingLock<T>(storageRoot: string, task: () => Promise<T>): Promise<T> {
  const key = path.resolve(storageRoot);
  const prev = livingLocks.get(key) ?? Promise.resolve();
  const next = prev.then(task, task);
  livingLocks.set(key, next);
  const cleanup = () => {
    if (livingLocks.get(key) === next) livingLocks.delete(key);
  };
  next.then(cleanup, cleanup);
  return next;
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

function clampPaths(paths: readonly string[]): string[] {
  return paths.slice(0, MAX_PERSISTED_PATHS).map((p) => p.slice(0, 512));
}

function clampError(err: string | null | undefined): string | null {
  return err ? err.slice(0, MAX_PERSISTED_ERROR) : null;
}

/**
 * Deterministic matcher for repo-relative watch paths supporting exact files, directory prefixes
 * (`src/ui/` or `src/ui`), and simple globs (`**`, `*`, `?`) without backtracking regexes.
 */
export function matchWatchPath(filePath: string, pattern: string): boolean {
  const normFile = filePath.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
  const normPat = pattern.replace(/\\/g, "/").replace(/^\.\//, "");
  if (!normFile || !normPat) return false;

  const hasGlob = normPat.includes("*") || normPat.includes("?");
  if (!hasGlob) {
    const cleanPat = normPat.replace(/\/+$/, "");
    return normFile === cleanPat || normFile.startsWith(`${cleanPat}/`);
  }

  const fileSegs = normFile.split("/");
  const patSegs = normPat.replace(/\/+$/, "").split("/");
  return matchSegments(fileSegs, 0, patSegs, 0);
}

function matchSingleSegment(str: string, pat: string): boolean {
  let si = 0;
  let pi = 0;
  let starPi = -1;
  let starSi = 0;
  while (si < str.length) {
    if (pi < pat.length && (pat[pi] === "?" || pat[pi] === str[si])) {
      si++;
      pi++;
    } else if (pi < pat.length && pat[pi] === "*") {
      starPi = pi;
      starSi = si;
      pi++;
    } else if (starPi !== -1) {
      pi = starPi + 1;
      starSi++;
      si = starSi;
    } else {
      return false;
    }
  }
  while (pi < pat.length && pat[pi] === "*") pi++;
  return pi === pat.length;
}

function matchSegments(fileSegs: readonly string[], fi: number, patSegs: readonly string[], pi: number): boolean {
  while (pi < patSegs.length) {
    const pat = patSegs[pi]!;
    if (pat === "**") {
      while (pi + 1 < patSegs.length && patSegs[pi + 1] === "**") pi++;
      if (pi === patSegs.length - 1) return true;
      for (let k = fi; k <= fileSegs.length; k++) {
        if (matchSegments(fileSegs, k, patSegs, pi + 1)) return true;
      }
      return false;
    }
    if (fi >= fileSegs.length) return false;
    if (!matchSingleSegment(fileSegs[fi]!, pat)) return false;
    fi++;
    pi++;
  }
  return fi === fileSegs.length;
}

export function matchWatchPaths(changedFiles: readonly string[], watchPaths: readonly string[]): string[] {
  const matched: string[] = [];
  for (const file of changedFiles) {
    if (watchPaths.some((pat) => matchWatchPath(file, pat))) {
      matched.push(file);
    }
  }
  return [...new Set(matched)].sort();
}

/** Parses `git status --porcelain -z -uall` NUL-delimited output safely (handles spaces, renames, UTF-8). */
function parsePorcelainZPaths(stdout: string): string[] {
  const tokens = stdout.split("\0");
  const out: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const entry = tokens[i]!;
    if (entry.length < 4) continue;
    const status = entry.slice(0, 2);
    const filePath = entry.slice(3);
    if (filePath) out.push(filePath);
    // For renames/copies (`R` or `C`), the next NUL token is the original source path.
    if ((status[0] === "R" || status[0] === "C" || status[1] === "R" || status[1] === "C") && i + 1 < tokens.length) {
      i += 1;
      const orig = tokens[i]!;
      if (orig) out.push(orig);
    }
  }
  return out;
}

/** Parses `git diff --name-only -z` NUL-delimited output safely. */
function parseDiffZPaths(stdout: string): string[] {
  return stdout.split("\0").filter(Boolean);
}

export interface WorktreeLivingReport {
  slug: string;
  living: LivingDesign;
  status: "fresh" | "stale" | "unknown";
  headCommit: string | null;
  changedCommittedPaths: string[];
  changedDirtyPaths: string[];
  reason: string | null;
}

/**
 * In-PR / authoring worktree staleness inspection: purely local check comparing
 * `living.reflectedCommit` against `HEAD` plus dirty working-tree files. Never performs network calls.
 */
export async function inspectLivingForWorktree(
  workspaceRoot: string,
  slug: string,
  living: LivingDesign,
  runner: CommandRunner = defaultCommandRunner,
): Promise<WorktreeLivingReport> {
  const headRes = await runner.run("git", ["-C", workspaceRoot, "rev-parse", "--verify", "HEAD"]);
  const headCommit = headRes.exitCode === 0 && headRes.stdout.trim() ? headRes.stdout.trim() : null;

  const statusRes = await runner.run("git", ["-C", workspaceRoot, "status", "--porcelain", "-z", "-uall"]);
  if (statusRes.exitCode !== 0) {
    return {
      slug,
      living,
      status: "unknown",
      headCommit,
      changedCommittedPaths: [],
      changedDirtyPaths: [],
      reason: statusRes.stderr.trim() || "git status failed",
    };
  }
  const changedDirtyPaths = matchWatchPaths(parsePorcelainZPaths(statusRes.stdout), living.watchPaths);

  if (!living.reflectedCommit) {
    return {
      slug,
      living,
      status: "unknown",
      headCommit,
      changedCommittedPaths: [],
      changedDirtyPaths,
      reason:
        "reflectedCommit is unset; confirm design reflects current code and call design_set_living with markReflected=true.",
    };
  }

  if (!headCommit) {
    return {
      slug,
      living,
      status: "unknown",
      headCommit: null,
      changedCommittedPaths: [],
      changedDirtyPaths,
      reason: "Workspace has no Git HEAD commit.",
    };
  }

  const exists = await runner.run("git", [
    "-C",
    workspaceRoot,
    "cat-file",
    "-e",
    `${living.reflectedCommit}^{commit}`,
  ]);
  if (exists.exitCode !== 0) {
    return {
      slug,
      living,
      status: "unknown",
      headCommit,
      changedCommittedPaths: [],
      changedDirtyPaths,
      reason: `Baseline commit ${living.reflectedCommit.slice(0, 7)} is not present in this clone (shallow or rebased history).`,
    };
  }

  const diffRes = await runner.run("git", [
    "-C",
    workspaceRoot,
    "diff",
    "--name-only",
    "-z",
    living.reflectedCommit,
    headCommit,
    "--",
  ]);
  if (diffRes.exitCode !== 0) {
    return {
      slug,
      living,
      status: "unknown",
      headCommit,
      changedCommittedPaths: [],
      changedDirtyPaths,
      reason: diffRes.stderr.trim() || "git diff failed",
    };
  }

  const changedCommittedPaths = matchWatchPaths(parseDiffZPaths(diffRes.stdout), living.watchPaths);
  const stale = changedCommittedPaths.length > 0 || changedDirtyPaths.length > 0;
  return {
    slug,
    living,
    status: stale ? "stale" : "fresh",
    headCommit,
    changedCommittedPaths,
    changedDirtyPaths,
    reason: null,
  };
}

export type AutoInstallSafetyResult =
  | { safe: true; liveDigest: string; manifest: Manifest }
  | {
      safe: false;
      status:
        | "blocked_by_open_comments"
        | "blocked_by_local_changes"
        | "blocked_by_conflict"
        | "blocked_by_unreadable_state"
        | "superseded";
      reason: string;
    };

/**
 * Strict overwrite-protection gate evaluated BEFORE starting a background catch-up AND inside the
 * per-design exclusive lock immediately before installing any candidate.
 * Never swallows corrupt `comments.json`, blocks on any open (`pending`/`sent`) comment, blocks on
 * unresolved sync conflicts (even across offline errors), and requires matching `expectedStartDigest`.
 */
export async function evaluateAutoInstallSafety(
  storageRoot: string,
  slug: string,
  expectedStartDigest?: string | null,
  options?: { requireStartDigest?: boolean; allowOverrideLocalChanges?: boolean },
): Promise<AutoInstallSafetyResult> {
  const manifestRead = await store.readManifest(storageRoot, slug);
  if (!manifestRead.manifest) {
    return { safe: false, status: "blocked_by_unreadable_state", reason: manifestRead.error };
  }
  if (!manifestRead.manifest.living) {
    return {
      safe: false,
      status: "superseded",
      reason: "Living Design tracking is no longer enabled on this design.",
    };
  }

  // Strict comments read — never fall back to an empty list when comments.json is unreadable or corrupt.
  let comments;
  try {
    comments = await store.readComments(storageRoot, slug);
  } catch (error) {
    return {
      safe: false,
      status: "blocked_by_unreadable_state",
      reason: `Cannot verify open comments safely (${describe(error)}).`,
    };
  }

  const openCount = comments.comments.filter(isOpen).length;
  if (openCount > 0) {
    return {
      safe: false,
      status: "blocked_by_open_comments",
      reason: `${openCount} open comment(s) exist on "${slug}"; automatic overwrite is blocked to protect user feedback.`,
    };
  }

  let canvas;
  try {
    canvas = await store.readCanvasFileStrict(storageRoot);
  } catch (error) {
    return {
      safe: false,
      status: "blocked_by_unreadable_state",
      reason: `Cannot read canvas.json safely (${describe(error)}).`,
    };
  }
  if (hasUnresolvedConflict(canvas?.syncState?.[slug])) {
    return {
      safe: false,
      status: "blocked_by_conflict",
      reason: `Design "${slug}" has an unresolved GitHub sync conflict; resolve it before applying a Living update.`,
    };
  }

  let liveSnap;
  try {
    liveSnap = await captureDesignSnapshot(storageRoot, slug);
  } catch (error) {
    return {
      safe: false,
      status: "blocked_by_unreadable_state",
      reason: `Cannot capture live design snapshot safely (${describe(error)}).`,
    };
  }

  if (options?.requireStartDigest && !expectedStartDigest) {
    return {
      safe: false,
      status: "blocked_by_unreadable_state",
      reason: "Candidate is missing its baseline startDigest; refusing automatic overwrite.",
    };
  }

  if (expectedStartDigest && liveSnap.contentDigest !== expectedStartDigest && !options?.allowOverrideLocalChanges) {
    return {
      safe: false,
      status: "blocked_by_local_changes",
      reason: `Design "${slug}" was modified locally while the background refresh was running; preserving user changes.`,
    };
  }

  return { safe: true, liveDigest: liveSnap.contentDigest, manifest: manifestRead.manifest };
}

async function resolveCandidatesBase(paseoHome = resolvePaseoHome()): Promise<string> {
  const resolvedHome = path.resolve(paseoHome);
  try {
    const info = await lstat(resolvedHome);
    if (info.isSymbolicLink()) throw new PathError(`Refusing symlinked Paseo home: ${resolvedHome}`);
  } catch (error) {
    if (!isMissing(error)) throw error;
    await mkdir(resolvedHome, { recursive: true });
  }
  const realHome = await realpath(resolvedHome);
  const base = path.join(realHome, "design-canvas-candidates");
  try {
    const info = await lstat(base);
    if (info.isSymbolicLink() || !info.isDirectory()) throw new PathError(`Unsafe candidates dir: ${base}`);
  } catch (error) {
    if (!isMissing(error)) throw error;
    await mkdir(base).catch((err) => {
      if ((err as NodeJS.ErrnoException | null)?.code !== "EEXIST") throw err;
    });
  }
  const realBase = await realpath(base);
  if (!within(realHome, realBase)) throw new PathError(`Candidates dir escapes Paseo home: ${base}`);
  return realBase;
}

/** Resolves a unique symlink-safe candidate staging dir under `<PASEO_HOME>/design-canvas-candidates/...`. */
export async function resolveCandidateDir(
  storageRoot: string,
  slug: string,
  targetCommit: string,
  paseoHome = resolvePaseoHome(),
  runId?: string,
): Promise<string> {
  const realCandidatesBase = await resolveCandidatesBase(paseoHome);
  const rootHash = createHash("sha1").update(path.resolve(storageRoot)).digest("hex").slice(0, 12);
  const shortSha = targetCommit.slice(0, 12);
  const leaf = runId ? `${shortSha}-${runId.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 16)}` : shortSha;
  const segments = [rootHash, slug, leaf];
  let current = realCandidatesBase;
  for (const seg of segments) {
    const next = path.join(current, seg);
    try {
      const info = await lstat(next);
      if (info.isSymbolicLink() || !info.isDirectory()) {
        throw new PathError(`Unsafe candidate staging path: ${next}`);
      }
      const realNext = await realpath(next);
      if (!within(realCandidatesBase, realNext)) throw new PathError(`Candidate dir escapes base: ${next}`);
      current = realNext;
    } catch (error) {
      if (!isMissing(error)) throw error;
      await mkdir(next).catch((err) => {
        if ((err as NodeJS.ErrnoException | null)?.code !== "EEXIST") throw err;
      });
      const realNext = await realpath(next);
      if (!within(realCandidatesBase, realNext)) throw new PathError(`Candidate dir escapes base: ${next}`);
      current = realNext;
    }
  }
  return current;
}

/** Safely deletes a candidate directory ONLY after proving it resides strictly inside `<PASEO_HOME>/design-canvas-candidates/`. */
async function safeRemoveCandidateDir(candidateDir: string, paseoHome = resolvePaseoHome()): Promise<void> {
  try {
    const base = await resolveCandidatesBase(paseoHome);
    const info = await lstat(candidateDir).catch(() => null);
    if (!info || info.isSymbolicLink() || !info.isDirectory()) return;
    const realTarget = await realpath(candidateDir);
    if (!within(base, realTarget) || realTarget === base) return;
    await rm(realTarget, { recursive: true, force: true });
  } catch {
    // Ignore cleanup errors on already-removed staging directories.
  }
}

async function persistLivingState(
  storageRoot: string,
  slug: string,
  state: LivingRuntimeState,
  meta?: store.CanvasMetaUpdate,
): Promise<void> {
  const sanitized: LivingRuntimeState = {
    ...state,
    changedPaths: state.changedPaths ? clampPaths(state.changedPaths) : [],
    lastError: clampError(state.lastError),
  };
  await store.updateCanvasMetadata(
    storageRoot,
    (current) => ({
      ...current,
      livingState: {
        ...(current.livingState ?? {}),
        [slug]: sanitized,
      },
    }),
    meta,
  );
}

async function tryPersistLivingState(
  storageRoot: string,
  slug: string,
  state: LivingRuntimeState,
  meta?: store.CanvasMetaUpdate,
): Promise<boolean> {
  try {
    await persistLivingState(storageRoot, slug, state, meta);
    return true;
  } catch {
    return false;
  }
}

async function readCanvasFileDistinguishingMissing(
  storageRoot: string,
): Promise<{ canvas: CanvasFile | null; unreadable: boolean }> {
  try {
    const canvas = await store.readCanvasFileStrict(storageRoot);
    return { canvas, unreadable: false };
  } catch (error) {
    if (isMissing(error)) return { canvas: null, unreadable: false };
    return { canvas: null, unreadable: true };
  }
}

/**
 * Installs a staged Living Design candidate atomically INSIDE the per-design exclusive lock.
 * - Re-verifies every overwrite-protection condition atomically right before swapping.
 * - Rejects incomplete candidates (missing declared artboard HTML files or mismatched `designId`).
 * - Always preserves verified live `comments.json` (resolved decision history) and user tweaks
 *   so background candidate generation can never drop historical decisions or tweaks.
 * - Never bypasses open comments or corrupt comments even when `force: true` is passed; `force`
 *   only allows overriding `blocked_by_local_changes` after explicit user confirmation.
 */
export async function installLivingCandidate(input: {
  storageRoot: string;
  workspaceRoot?: string | null;
  workspaceId?: string | null;
  slug: string;
  candidateDir?: string | null;
  targetCommit?: string | null;
  expectedStartDigest?: string | null;
  /** Deprecated: `.candidate-ready.json` with matching `targetCommit` is always required on every apply path. */
  requireReadyMarker?: boolean;
  /** Internal: only auto-settle (after confirming background agent exited) may install from `running` status. */
  allowRunningState?: boolean;
  /** Internal: binds auto-settle authorization to the exact confirmed running instance (`runId`). */
  expectedRunId?: string | null;
  /** Internal: binds auto-settle authorization to the exact confirmed-exited background agent ID. */
  expectedBackgroundAgentId?: string | null;
  /** Internal: live origin ref resolver checked inside the design lock before installing. */
  verifyCurrentOriginSha?: () => Promise<string | null>;
  /** Internal: host-local authorization check required for automatic background installation (C2). */
  verifyLocalAuth?: (canvas: CanvasFile | null, manifest: Manifest) => { authorized: boolean; reason: string | null };
  /** Allows explicit user confirmation to override `blocked_by_local_changes`; NEVER bypasses open/corrupt comments. */
  force?: boolean;
  paseoHome?: string;
  now?: () => number;
}): Promise<{ status: LivingRuntimeStatus; appliedCommit: string | null; reason: string | null }> {
  const now = input.now ?? Date.now;
  const paseoHome = input.paseoHome ?? resolvePaseoHome();
  const meta: store.CanvasMetaUpdate = {
    workspaceId: input.workspaceId,
    workspaceRoot: input.workspaceRoot,
  };

  return store.withDesignLock(input.storageRoot, input.slug, async () => {
    const canvas = await store.readCanvasFileStrict(input.storageRoot).catch(() => null);
    const existingState = canvas?.livingState?.[input.slug];
    const candidateDir = input.candidateDir ?? existingState?.candidateDir ?? null;
    const stateTargetCommit = existingState?.targetCommit ?? null;
    const targetCommit = input.targetCommit ?? stateTargetCommit;
    const expectedStartDigest =
      input.expectedStartDigest !== undefined ? input.expectedStartDigest : (existingState?.startDigest ?? null);
    const safeRefusalStatus = (fallback: LivingRuntimeStatus = "failed"): LivingRuntimeStatus =>
      existingState?.status && existingState.status !== "applied" ? existingState.status : fallback;

    if (!candidateDir) {
      return {
        status: existingState?.status === "superseded" ? "superseded" : "failed",
        appliedCommit: null,
        reason: "No staged candidate directory found.",
      };
    }

    if (!targetCommit || !COMMIT_SHA_RE.test(targetCommit)) {
      return {
        status: safeRefusalStatus("failed"),
        appliedCommit: null,
        reason: "Candidate target commit is missing or invalid.",
      };
    }

    const normalizedCandidateDir = path.resolve(candidateDir);
    const normalizedStateCandidateDir = existingState?.candidateDir ? path.resolve(existingState.candidateDir) : null;
    const usingStateCandidate = Boolean(
      normalizedStateCandidateDir && (!input.candidateDir || normalizedCandidateDir === normalizedStateCandidateDir),
    );

    const isRunningAuthorized = (state: LivingRuntimeState | null | undefined): boolean =>
      Boolean(
        input.allowRunningState &&
          state?.status === "running" &&
          state.runId &&
          input.expectedRunId &&
          state.runId === input.expectedRunId &&
          state.backgroundAgentId &&
          input.expectedBackgroundAgentId &&
          state.backgroundAgentId === input.expectedBackgroundAgentId,
      );

    // Auto-settle paths require the staged state entry AND its persisted startDigest baseline to still match on disk.
    if (input.allowRunningState) {
      if (!existingState) {
        return {
          status: "failed",
          appliedCommit: null,
          reason: "Staged candidate state is no longer present.",
        };
      }
      if (!existingState.startDigest) {
        return {
          status: "blocked_by_unreadable_state",
          appliedCommit: null,
          reason: "Persisted startDigest baseline is missing; refusing auto-install.",
        };
      }
      if (input.expectedStartDigest !== undefined && existingState.startDigest !== input.expectedStartDigest) {
        return {
          status: "blocked_by_local_changes",
          appliedCommit: null,
          reason: "Persisted startDigest baseline changed while awaiting background agent exit.",
        };
      }
    }

    // Always enforce persisted state status when a state entry exists so explicit candidateDir paths cannot bypass running/failed/superseded/applied states.
    if (existingState) {
      const statusAllowed = APPLYABLE_CANDIDATE_STATUSES.has(existingState.status) || isRunningAuthorized(existingState);
      if (!statusAllowed) {
        return {
          status: safeRefusalStatus("failed"),
          appliedCommit: null,
          reason: `Candidate is not ready to apply (status: ${existingState.status}).`,
        };
      }
      if (normalizedStateCandidateDir && normalizedCandidateDir !== normalizedStateCandidateDir) {
        return {
          status: safeRefusalStatus("failed"),
          appliedCommit: null,
          reason: "Candidate directory does not match staged state.",
        };
      }
    }
    if (usingStateCandidate && input.targetCommit && stateTargetCommit && input.targetCommit !== stateTargetCommit) {
      return {
        status: safeRefusalStatus("failed"),
        appliedCommit: null,
        reason: `Candidate target commit (${input.targetCommit.slice(0, 7)}) does not match staged state (${stateTargetCommit.slice(0, 7)}).`,
      };
    }

    // Require a valid ready marker bound to targetCommit before reading or mutating any state/files.
    const marker = await readCandidateReadyMarker(candidateDir);
    if (!marker || marker.targetCommit !== targetCommit) {
      return {
        status: safeRefusalStatus("failed"),
        appliedCommit: null,
        reason: !marker
          ? "Candidate is not ready yet (missing or invalid ready marker)."
          : `Candidate ready marker (${marker.targetCommit.slice(0, 7)}) does not match expected target (${targetCommit.slice(0, 7)}).`,
      };
    }

    const matchesOwnedState = (freshState: LivingRuntimeState | undefined): boolean => {
      if (!existingState && !freshState) return !input.allowRunningState;
      if (!freshState) return false;
      const freshDir = freshState.candidateDir ? path.resolve(freshState.candidateDir) : null;
      const freshStatusAllowed =
        APPLYABLE_CANDIDATE_STATUSES.has(freshState.status) || isRunningAuthorized(freshState);
      const sameTarget = freshState.targetCommit === targetCommit;
      const sameRunId = !existingState || freshState.runId === existingState.runId;
      const sameBgId = !existingState || freshState.backgroundAgentId === existingState.backgroundAgentId;
      const sameDesignId = !existingState || freshState.designId === existingState.designId;
      const sameStartDigest = !existingState || freshState.startDigest === existingState.startDigest;
      return Boolean(
        freshStatusAllowed &&
          freshDir &&
          freshDir === normalizedCandidateDir &&
          sameTarget &&
          sameRunId &&
          sameBgId &&
          sameDesignId &&
          sameStartDigest,
      );
    };

    const handleOriginMismatchIfOwned = async (
      liveOriginSha: string,
      freshState: LivingRuntimeState | undefined,
    ): Promise<{ status: LivingRuntimeStatus; appliedCommit: null; reason: string }> => {
      if (!matchesOwnedState(freshState)) {
        return {
          status: freshState?.status && freshState.status !== "applied" ? freshState.status : "failed",
          appliedCommit: null,
          reason: "Candidate state or run identity changed before superseding.",
        };
      }
      const msg = `Candidate for ${targetCommit.slice(0, 7)} was superseded by ${liveOriginSha.slice(0, 7)}.`;
      const persisted = await tryPersistLivingState(
        input.storageRoot,
        input.slug,
        {
          status: "superseded",
          designId: existingState?.designId ?? null,
          runId: null,
          targetCommit: liveOriginSha,
          startDigest: null,
          candidateDir: null,
          changedPaths: existingState?.changedPaths ?? [],
          lastCheckedAt: now(),
          lastError: msg,
          attempts: 0,
          backgroundAgentId: null,
          updatedAt: now(),
        },
        meta,
      );
      if (!persisted) {
        return {
          status: safeRefusalStatus("failed"),
          appliedCommit: null,
          reason: "Could not persist superseded candidate state.",
        };
      }
      return { status: "superseded", appliedCommit: null, reason: msg };
    };

    if (input.verifyCurrentOriginSha) {
      const liveOriginSha = await input.verifyCurrentOriginSha().catch(() => null);
      const freshRead = await readCanvasFileDistinguishingMissing(input.storageRoot);
      if (freshRead.unreadable) {
        return {
          status: "blocked_by_unreadable_state",
          appliedCommit: null,
          reason: "Canvas metadata became unreadable before installation.",
        };
      }
      const freshState = freshRead.canvas?.livingState?.[input.slug];
      if (hasUnresolvedConflict(freshRead.canvas?.syncState?.[input.slug])) {
        return {
          status: "blocked_by_conflict",
          appliedCommit: null,
          reason: "Design has an unresolved GitHub sync conflict; resolve the sync conflict before installing.",
        };
      }
      if (!matchesOwnedState(freshState)) {
        return {
          status: freshState?.status && freshState.status !== "applied" ? freshState.status : "failed",
          appliedCommit: null,
          reason: "Candidate state, targetCommit, or run identity changed before installation.",
        };
      }
      if (!liveOriginSha) {
        return {
          status: safeRefusalStatus("failed"),
          appliedCommit: null,
          reason: "Origin tracking ref is unavailable; keeping candidate parked.",
        };
      }
      if (liveOriginSha !== targetCommit) {
        return handleOriginMismatchIfOwned(liveOriginSha, freshState);
      }
    }

    let candidateFiles: Map<string, Buffer> | null = null;
    try {
      candidateFiles = await readCandidateDirectoryFiles(candidateDir, {
        expectedTargetCommit: marker.targetCommit,
        expectedMarker: marker,
      });
    } catch (error) {
      const msg = describe(error);
      if (input.allowRunningState) {
        const persisted = await tryPersistLivingState(
          input.storageRoot,
          input.slug,
          {
            status: "failed",
            designId: existingState?.designId ?? null,
            runId: existingState?.runId ?? null,
            targetCommit,
            startDigest: expectedStartDigest,
            candidateDir,
            changedPaths: existingState?.changedPaths ?? [],
            lastCheckedAt: existingState?.lastCheckedAt ?? now(),
            lastError: `Candidate read failed: ${msg}`,
            attempts: existingState?.attempts ?? 1,
            backgroundAgentId: existingState?.backgroundAgentId ?? null,
            updatedAt: now(),
          },
          meta,
        );
        return {
          status: persisted ? "failed" : safeRefusalStatus("failed"),
          appliedCommit: null,
          reason: persisted ? msg : `Could not persist failed candidate state: ${msg}`,
        };
      }
      return { status: safeRefusalStatus("failed"), appliedCommit: null, reason: msg };
    }

    if (!candidateFiles) {
      return {
        status: safeRefusalStatus("failed"),
        appliedCommit: null,
        reason: "Candidate directory is incomplete or not ready yet.",
      };
    }

    // Validate full bundle completeness (including EVERY declared artboard HTML file).
    let parsed;
    try {
      parsed = parseRemoteDesignBundle(input.slug, candidateFiles);
    } catch (error) {
      const msg = describe(error);
      if (input.allowRunningState) {
        const persisted = await tryPersistLivingState(
          input.storageRoot,
          input.slug,
          {
            status: "failed",
            designId: existingState?.designId ?? null,
            runId: existingState?.runId ?? null,
            targetCommit,
            startDigest: expectedStartDigest,
            candidateDir,
            changedPaths: existingState?.changedPaths ?? [],
            lastCheckedAt: existingState?.lastCheckedAt ?? now(),
            lastError: `Candidate validation failed: ${msg}`,
            attempts: existingState?.attempts ?? 1,
            backgroundAgentId: existingState?.backgroundAgentId ?? null,
            updatedAt: now(),
          },
          meta,
        );
        return {
          status: persisted ? "failed" : safeRefusalStatus("failed"),
          appliedCommit: null,
          reason: persisted ? msg : `Could not persist failed candidate state: ${msg}`,
        };
      }
      return { status: safeRefusalStatus("failed"), appliedCommit: null, reason: msg };
    }

    // Re-check ALL overwrite-protection preconditions inside the exclusive per-design lock!
    const safety = await evaluateAutoInstallSafety(input.storageRoot, input.slug, expectedStartDigest, {
      requireStartDigest: !input.force,
      allowOverrideLocalChanges: Boolean(input.force),
    });
    if (!safety.safe) {
      if (input.allowRunningState) {
        const persisted = await tryPersistLivingState(
          input.storageRoot,
          input.slug,
          {
            status: safety.status,
            designId: existingState?.designId ?? null,
            runId: existingState?.runId ?? null,
            targetCommit,
            startDigest: expectedStartDigest,
            candidateDir,
            changedPaths: existingState?.changedPaths ?? [],
            lastCheckedAt: now(),
            lastError: safety.reason,
            attempts: existingState?.attempts ?? 1,
            backgroundAgentId: existingState?.backgroundAgentId ?? null,
            updatedAt: now(),
          },
          meta,
        );
        return {
          status: persisted ? safety.status : safeRefusalStatus("failed"),
          appliedCommit: null,
          reason: persisted ? safety.reason : `Could not persist blocked candidate state: ${safety.reason}`,
        };
      }
      // Manual apply refusal stays side-effect free (getSyncStatus derives live blocked status dynamically).
      return { status: safety.status, appliedCommit: null, reason: safety.reason };
    }

    // Refuse mismatched or missing design identity whenever live design (or staged state) carries a designId.
    const liveDesignId = safety.manifest.designId ?? null;
    const stateDesignId = existingState?.designId ?? null;
    const explicitDifferentDesignId = Boolean(liveDesignId && parsed.designId && parsed.designId !== liveDesignId);
    const designIdMismatch =
      (liveDesignId && (parsed.designId !== liveDesignId || (stateDesignId && stateDesignId !== liveDesignId))) ||
      (!liveDesignId && stateDesignId && parsed.designId !== stateDesignId);
    if (designIdMismatch) {
      const msg = `Candidate designId (${parsed.designId ?? "missing"}) does not match live design (${liveDesignId ?? stateDesignId}).`;
      if (input.allowRunningState) {
        const persisted = await tryPersistLivingState(
          input.storageRoot,
          input.slug,
          {
            status: "superseded",
            designId: liveDesignId,
            runId: existingState?.runId ?? null,
            targetCommit,
            startDigest: expectedStartDigest,
            candidateDir: null,
            changedPaths: [],
            lastCheckedAt: now(),
            lastError: msg,
            attempts: 0,
            backgroundAgentId: null,
            updatedAt: now(),
          },
          meta,
        );
        if (persisted) {
          // Only preserve the baseline cleanup when both live and candidate carry explicit conflicting designIds (never expand deletion).
          if (explicitDifferentDesignId) {
            await safeRemoveCandidateDir(candidateDir, paseoHome);
          }
          return { status: "superseded", appliedCommit: null, reason: msg };
        }
        return {
          status: safeRefusalStatus("failed"),
          appliedCommit: null,
          reason: `Could not persist superseded candidate state: ${msg}`,
        };
      }
      return { status: safeRefusalStatus("superseded"), appliedCommit: null, reason: msg };
    }

    // Preserve verified live comments.json (resolved decision history) & user tweaks files unconditionally!
    const liveDir = path.join(input.storageRoot, input.slug);
    const filesToInstall = new Map<string, Buffer>(parsed.files);
    for (const preservedFile of [COMMENTS_FILE, TWEAKS_FILE, TWEAKS_CSS]) {
      const liveBytes = await readFile(path.join(liveDir, preservedFile)).catch(() => null);
      if (liveBytes) {
        filesToInstall.set(preservedFile, liveBytes);
      }
    }

    const preservedLiving = parsed.manifest.living ?? safety.manifest.living;
    const updatedManifest: Manifest = {
      ...parsed.manifest,
      ...(liveDesignId ? { designId: liveDesignId } : {}),
      ...(preservedLiving
        ? {
            living: {
              ...preservedLiving,
              reflectedCommit: marker.targetCommit,
            },
          }
        : {}),
    };
    filesToInstall.set(MANIFEST_FILE, Buffer.from(`${JSON.stringify(updatedManifest, null, 2)}\n`, "utf8"));

    const verifyStateOriginAndMarker = async (): Promise<void> => {
      const liveOriginSha = input.verifyCurrentOriginSha
        ? await input.verifyCurrentOriginSha().catch(() => null)
        : undefined;
      const freshRead = await readCanvasFileDistinguishingMissing(input.storageRoot);
      if (freshRead.unreadable) {
        throw new CandidateSwapAbortedError({
          status: "blocked_by_unreadable_state",
          appliedCommit: null,
          reason: "Canvas metadata became unreadable before installation.",
        });
      }
      const freshState = freshRead.canvas?.livingState?.[input.slug];
      if (hasUnresolvedConflict(freshRead.canvas?.syncState?.[input.slug])) {
        throw new CandidateSwapAbortedError({
          status: "blocked_by_conflict",
          appliedCommit: null,
          reason: "Design has an unresolved GitHub sync conflict; resolve the sync conflict before installing.",
        });
      }
      if (!matchesOwnedState(freshState)) {
        throw new CandidateSwapAbortedError({
          status: freshState?.status && freshState.status !== "applied" ? freshState.status : "failed",
          appliedCommit: null,
          reason: "Candidate state, targetCommit, or run identity changed before installation.",
        });
      }
      if (input.allowRunningState && input.verifyLocalAuth) {
        const authCheck = input.verifyLocalAuth(freshRead.canvas, safety.manifest);
        if (!authCheck.authorized) {
          throw new CandidateSwapAbortedError({
            status: "candidate_ready",
            appliedCommit: null,
            reason: authCheck.reason ?? "Local Living Design authorization is missing.",
          });
        }
      }
      if (input.verifyCurrentOriginSha) {
        if (!liveOriginSha) {
          throw new CandidateSwapAbortedError({
            status: safeRefusalStatus("failed"),
            appliedCommit: null,
            reason: "Origin tracking ref is unavailable; keeping candidate parked.",
          });
        }
        if (liveOriginSha !== targetCommit) {
          throw new CandidateSwapAbortedError(await handleOriginMismatchIfOwned(liveOriginSha, freshState));
        }
      }
      const confirmedMarker = await readCandidateReadyMarker(candidateDir);
      if (!sameMarkerIdentity(marker, confirmedMarker)) {
        throw new CandidateSwapAbortedError({
          status: safeRefusalStatus("failed"),
          appliedCommit: null,
          reason: "Candidate ready marker changed before installation.",
        });
      }
    };

    try {
      await installBundleAtomically(input.storageRoot, input.slug, filesToInstall, {
        mode: "replace-existing",
        expectedExistingDigest: safety.liveDigest,
        allowOverwriteShared: false,
        beforeSharedWrites: async () => {
          // Verify origin, state, marker, and live content/comments/conflicts BEFORE writing any shared files or mutating canvas.json.
          await verifyStateOriginAndMarker();
          const finalSafety = await evaluateAutoInstallSafety(input.storageRoot, input.slug, expectedStartDigest, {
            requireStartDigest: !input.force,
            allowOverrideLocalChanges: Boolean(input.force),
          });
          if (!finalSafety.safe) {
            throw new CandidateSwapAbortedError({
              status: finalSafety.status,
              appliedCommit: null,
              reason: finalSafety.reason,
            });
          }
          if (finalSafety.liveDigest !== safety.liveDigest) {
            throw new CandidateSwapAbortedError({
              status: "blocked_by_local_changes",
              appliedCommit: null,
              reason: "Live design changed concurrently before installation swap.",
            });
          }
        },
        beforeSwap: async () => {
          // Re-verify origin, persisted state, and marker AFTER shared writes and immediately before live directory swap.
          await verifyStateOriginAndMarker();
        },
        afterSwap: async () => {
          // Persist applied state BEFORE backupDir cleanup; if persistence fails, installBundleAtomically rolls targetDir back from backupDir.
          await persistLivingState(
            input.storageRoot,
            input.slug,
            {
              status: "applied",
              designId: liveDesignId,
              runId: null,
              targetCommit,
              startDigest: null,
              candidateDir: null,
              changedPaths: [],
              lastCheckedAt: now(),
              lastError: null,
              attempts: 0,
              backgroundAgentId: null,
              updatedAt: now(),
            },
            meta,
          );
        },
        meta,
      });
    } catch (err) {
      if (err instanceof CandidateSwapAbortedError) {
        return err.result;
      }
      return {
        status: safeRefusalStatus("failed"),
        appliedCommit: null,
        reason: `Candidate installation failed and was rolled back: ${describe(err)}`,
      };
    }
    await safeRemoveCandidateDir(candidateDir, paseoHome);

    return { status: "applied", appliedCommit: targetCommit, reason: null };
  });
}

/** Discards a parked candidate staging directory safely inside the per-design exclusive lock without touching the live design. */
export async function discardLivingCandidate(input: {
  storageRoot: string;
  workspaceRoot?: string | null;
  workspaceId?: string | null;
  slug: string;
  paseoHome?: string;
  now?: () => number;
}): Promise<{ status: LivingRuntimeStatus }> {
  const now = input.now ?? Date.now;
  const paseoHome = input.paseoHome ?? resolvePaseoHome();
  return store.withDesignLock(input.storageRoot, input.slug, async () => {
    const canvas = await store.readCanvasFileStrict(input.storageRoot).catch(() => null);
    const existing = canvas?.livingState?.[input.slug];
    await persistLivingState(
      input.storageRoot,
      input.slug,
      {
        status: "stale",
        designId: existing?.designId ?? null,
        runId: null,
        targetCommit: existing?.targetCommit ?? null,
        startDigest: null,
        candidateDir: null,
        changedPaths: existing?.changedPaths ?? [],
        lastCheckedAt: now(),
        lastError: null,
        attempts: existing?.attempts ?? 0,
        backgroundAgentId: null,
        updatedAt: now(),
      },
      { workspaceId: input.workspaceId, workspaceRoot: input.workspaceRoot },
    );
    if (existing?.candidateDir) {
      await safeRemoveCandidateDir(existing.candidateDir, paseoHome);
    }
    return { status: "stale" };
  });
}

export interface CheckLivingInput {
  storageRoot: string;
  workspaceRoot: string;
  workspaceId?: string | null;
  config: DesignCanvasConfig;
  slug?: string;
  /** When true, fetches `origin/<targetBranch>` first so post-merge commits are observed. */
  fetchOrigin?: boolean;
  /** When true and `config.livingCatchupEnabled`, spawns bounded background candidate generation. */
  triggerCatchup?: boolean;
  paseo?: PaseoApi;
  paseoHome?: string;
  runner?: CommandRunner;
  now?: () => number;
}

/**
 * Evaluates Living Design status across a workspace cleanly separating:
 * - Trigger A (local worktree `HEAD` + dirty files)
 * - Trigger B (remote tracked `origin/<living.sourceRef || defaultBranch>` post-merge catch-up)
 * Serialized per storage root so concurrent opens never spawn duplicate background refreshes.
 */
export async function checkLivingDesigns(
  input: CheckLivingInput,
): Promise<{ defaultBranch: string | null; items: LivingCheckItem[] }> {
  return withLivingLock(input.storageRoot, async () => {
    const runner = input.runner ?? defaultCommandRunner;
    const now = input.now ?? Date.now;
    const paseoHome = input.paseoHome ?? resolvePaseoHome();
    const meta: store.CanvasMetaUpdate = { workspaceId: input.workspaceId, workspaceRoot: input.workspaceRoot };

    const repo = await detectGitHubRepo(input.workspaceRoot, { runner }).catch(() => null);
    const repoNodeId = repo ? await getBoundRepoNodeId(repo.repositoryId, paseoHome) : null;
    const defaultBranch = repo?.defaultBranch ?? (await detectDefaultBranchFromGit(input.workspaceRoot, runner));

    const slugs = input.slug ? [input.slug] : await store.listSlugs(input.storageRoot).catch(() => []);
    const fetchedBranches = new Set<string>();
    const originShaByBranch = new Map<string, string | null>();

    async function resolveOriginBranchSha(branch: string | null, opts?: { fresh?: boolean }): Promise<string | null> {
      if (!branch) return null;
      if (!opts?.fresh && originShaByBranch.has(branch)) return originShaByBranch.get(branch) ?? null;
      if (input.fetchOrigin && !fetchedBranches.has(branch)) {
        fetchedBranches.add(branch);
        await runner
          .run("git", ["-C", input.workspaceRoot, "fetch", "--no-tags", "--", "origin", branch])
          .catch(() => {});
      }
      const rev = await runner.run("git", [
        "-C",
        input.workspaceRoot,
        "rev-parse",
        "--verify",
        `refs/remotes/origin/${branch}`,
      ]);
      const sha = rev.exitCode === 0 && rev.stdout.trim() ? rev.stdout.trim() : null;
      originShaByBranch.set(branch, sha);
      return sha;
    }

    const initialCanvasRead = await readCanvasFileDistinguishingMissing(input.storageRoot);
    const canvas = initialCanvasRead.canvas;
    const items: LivingCheckItem[] = [];

    if (initialCanvasRead.unreadable) {
      for (const slug of slugs) {
        const read = await store.readManifest(input.storageRoot, slug);
        if (!read.manifest?.living) continue;
        items.push({
          slug,
          status: "blocked_by_unreadable_state",
          reflectedCommit: read.manifest.living.reflectedCommit,
          targetCommit: null,
          changedPaths: [],
          dirtyPaths: [],
          candidateReady: false,
          error: "Canvas metadata is unreadable or corrupt.",
        });
      }
      return { defaultBranch, items };
    }

    let activeRunning = 0;
    for (const state of Object.values(canvas?.livingState ?? {})) {
      if (state.status === "running" && now() - state.updatedAt < STALE_RUNNING_MS) {
        activeRunning += 1;
      }
    }

    for (const slug of slugs) {
      const read = await store.readManifest(input.storageRoot, slug);
      const living = read.manifest?.living;
      if (!read.manifest || !living) continue;

      const targetBranch = living.sourceRef?.trim() || defaultBranch;
      let originTargetSha = await resolveOriginBranchSha(targetBranch);
      const prevState = canvas?.livingState?.[slug];

      // Distinguish running / exited / unknown background agent state; default to unknown for running candidates
      // so auto-settle ONLY proceeds once exit is explicitly confirmed for the tracked backgroundAgentId.
      let bgAgentState: "running" | "exited" | "unknown" = prevState?.status === "running" ? "unknown" : "exited";
      if (prevState?.status === "running" && prevState.backgroundAgentId && input.paseo) {
        const refreshed = await input.paseo.agents.ref(prevState.backgroundAgentId).refresh().catch(() => null);
        const agentStatus = refreshed?.agent?.status;
        if (agentStatus === "running" || agentStatus === "initializing") {
          bgAgentState = "running";
        } else if (typeof agentStatus === "string" && EXITED_AGENT_STATUSES.has(agentStatus)) {
          bgAgentState = "exited";
        } else {
          bgAgentState = "unknown";
        }
        // Re-resolve origin ref after awaiting agent status so advances during refresh are observed before settling.
        originTargetSha = await resolveOriginBranchSha(targetBranch, { fresh: true });
      }

      // If a previous background refresh wrote a ready marker + complete candidate for the CURRENT origin target (and agent exit is confirmed), settle it.
      const candidateMatchesOrigin = Boolean(
        prevState?.targetCommit && originTargetSha && prevState.targetCommit === originTargetSha,
      );
      const canSettleStatus =
        prevState?.status === "candidate_ready" ||
        (prevState?.status === "running" && Boolean(prevState.runId) && Boolean(prevState.backgroundAgentId) && bgAgentState === "exited");
      if (prevState?.candidateDir && candidateMatchesOrigin && canSettleStatus) {
        const candidateFiles = await readCandidateDirectoryFiles(prevState.candidateDir, {
          expectedTargetCommit: prevState.targetCommit!,
        }).catch(() => null);
        if (candidateFiles) {
          const autoExecAuth = evaluateLivingExecutionAuth({
            canvas,
            slug,
            manifest: read.manifest,
            repositoryId: repo?.repositoryId ?? null,
            repoNodeId,
          });
          if (!input.config.livingCatchupEnabled || !autoExecAuth.authorized) {
            // Validate bundle + designId BEFORE parking so incomplete/mismatched candidates are never parked as candidate_ready!
            let candidateValid = true;
            try {
              const parsedCandidate = parseRemoteDesignBundle(slug, candidateFiles);
              const liveDesignId = read.manifest.designId ?? null;
              const stateDesignId = prevState.designId ?? null;
              if (
                (liveDesignId && (parsedCandidate.designId !== liveDesignId || (stateDesignId && stateDesignId !== liveDesignId))) ||
                (!liveDesignId && stateDesignId && parsedCandidate.designId !== stateDesignId)
              ) {
                candidateValid = false;
              }
            } catch {
              candidateValid = false;
            }
            if (candidateValid) {
              // Respect user's disabled catch-up toggle: park as candidate_ready inside design lock only if manifest, Living config, and run identity still match!
              const parkResult = await store.withDesignLock(input.storageRoot, slug, async () => {
                const liveRead = await readCanvasFileDistinguishingMissing(input.storageRoot);
                if (liveRead.unreadable) {
                  return {
                    status: "blocked_by_unreadable_state" as LivingRuntimeStatus,
                    targetCommit: prevState.targetCommit ?? originTargetSha,
                    changedPaths: prevState.changedPaths ?? [],
                    ready: false,
                    error: "Canvas metadata is unreadable or corrupt.",
                  };
                }
                const liveManifestRead = await store.readManifest(input.storageRoot, slug);
                const liveState = liveRead.canvas?.livingState?.[slug];
                const manifestStillValid = Boolean(
                  liveManifestRead.manifest &&
                    liveManifestRead.manifest.living &&
                    liveManifestRead.manifest.designId === read.manifest!.designId &&
                    JSON.stringify(liveManifestRead.manifest.living) === JSON.stringify(living),
                );
                const sameRun =
                  liveState &&
                  liveState.status === prevState.status &&
                  liveState.runId === prevState.runId &&
                  liveState.backgroundAgentId === prevState.backgroundAgentId &&
                  liveState.targetCommit === prevState.targetCommit &&
                  liveState.candidateDir === prevState.candidateDir &&
                  liveState.designId === prevState.designId &&
                  liveState.startDigest === prevState.startDigest;
                if (!manifestStillValid || !sameRun) {
                  const ready = liveState ? await isLivingCandidateReady(liveState, slug, input.storageRoot) : false;
                  return {
                    status: !manifestStillValid ? ("superseded" as LivingRuntimeStatus) : (liveState?.status ?? prevState.status),
                    targetCommit: liveState?.targetCommit ?? prevState.targetCommit ?? originTargetSha,
                    changedPaths: liveState?.changedPaths ?? prevState.changedPaths ?? [],
                    ready,
                    error: !manifestStillValid
                      ? "Living Design configuration or design identity changed before parking candidate."
                      : (liveState?.lastError ?? null),
                  };
                }
                const persisted = await tryPersistLivingState(
                  input.storageRoot,
                  slug,
                  {
                    ...liveState,
                    status: "candidate_ready",
                    lastCheckedAt: now(),
                    updatedAt: now(),
                  },
                  meta,
                );
                const latestRead = await readCanvasFileDistinguishingMissing(input.storageRoot);
                const latestState = latestRead.canvas?.livingState?.[slug] ?? null;
                const ready =
                  persisted && !latestRead.unreadable && latestState
                    ? await isLivingCandidateReady(latestState, slug, input.storageRoot)
                    : false;
                return {
                  status: latestState?.status ?? liveState.status,
                  targetCommit: latestState?.targetCommit ?? liveState.targetCommit ?? originTargetSha,
                  changedPaths: latestState?.changedPaths ?? liveState.changedPaths ?? [],
                  ready,
                  error:
                    persisted && !latestRead.unreadable && latestState
                      ? null
                      : "Could not persist or verify candidate_ready state.",
                };
              });
              items.push({
                slug,
                status: parkResult.status,
                reflectedCommit: living.reflectedCommit,
                targetCommit: parkResult.targetCommit,
                changedPaths: parkResult.changedPaths,
                dirtyPaths: [],
                candidateReady: parkResult.ready,
                error: parkResult.error,
              });
              continue;
            }
          } else {
            const settled = await installLivingCandidate({
              storageRoot: input.storageRoot,
              workspaceRoot: input.workspaceRoot,
              workspaceId: input.workspaceId,
              slug,
              candidateDir: prevState.candidateDir,
              targetCommit: prevState.targetCommit,
              expectedStartDigest: prevState.startDigest,
              requireReadyMarker: true,
              allowRunningState: true,
              expectedRunId: prevState.runId ?? null,
              expectedBackgroundAgentId: prevState.backgroundAgentId ?? null,
              verifyCurrentOriginSha: () => resolveOriginBranchSha(targetBranch, { fresh: true }),
              verifyLocalAuth: (liveCanvas, liveManifest) =>
                evaluateLivingExecutionAuth({
                  canvas: liveCanvas,
                  slug,
                  manifest: liveManifest,
                  repositoryId: repo?.repositoryId ?? null,
                  repoNodeId,
                }),
              paseoHome,
              now,
            });
            const latestRead = await readCanvasFileDistinguishingMissing(input.storageRoot);
            const latestState = latestRead.canvas?.livingState?.[slug] ?? null;
            const ready =
              !latestRead.unreadable && latestState
                ? await isLivingCandidateReady(latestState, slug, input.storageRoot)
                : false;
            items.push({
              slug,
              status: settled.status,
              reflectedCommit: settled.appliedCommit ?? living.reflectedCommit,
              targetCommit: latestState?.targetCommit ?? prevState.targetCommit ?? originTargetSha,
              changedPaths: latestState?.changedPaths ?? prevState.changedPaths ?? [],
              dirtyPaths: [],
              candidateReady: ready,
              error: settled.reason,
            });
            continue;
          }
        }
      }

      // Compute Trigger A (local worktree) and Trigger B (origin/<targetBranch>) INDEPENDENTLY.
      const worktreeReport = await inspectLivingForWorktree(input.workspaceRoot, slug, living, runner);

      let originStatus: "fresh" | "stale" | "unknown" = "unknown";
      let originChangedPaths: string[] = [];
      let originError: string | null = null;

      if (originTargetSha && living.reflectedCommit) {
        const exists = await runner.run("git", [
          "-C",
          input.workspaceRoot,
          "cat-file",
          "-e",
          `${living.reflectedCommit}^{commit}`,
        ]);
        if (exists.exitCode !== 0) {
          originStatus = "unknown";
          originError = `Baseline commit ${living.reflectedCommit.slice(0, 7)} is not present in this clone.`;
        } else {
          const diff = await runner.run("git", [
            "-C",
            input.workspaceRoot,
            "diff",
            "--name-only",
            "-z",
            living.reflectedCommit,
            originTargetSha,
            "--",
          ]);
          if (diff.exitCode !== 0) {
            originStatus = "unknown";
            originError = diff.stderr.trim() || "git diff against origin failed";
          } else {
            originChangedPaths = matchWatchPaths(parseDiffZPaths(diff.stdout), living.watchPaths);
            originStatus = originChangedPaths.length > 0 ? "stale" : "fresh";
          }
        }
      }

      // Preserve active running state ONLY when it belongs to the current designId (also when agent exit is unconfirmed or origin ref is temporarily unavailable).
      const prevMatchesDesign = !read.manifest.designId || !prevState?.designId || prevState.designId === read.manifest.designId;
      const stillRunningSameTarget =
        prevMatchesDesign &&
        prevState?.status === "running" &&
        (bgAgentState === "running" ||
          (now() - prevState.updatedAt < STALE_RUNNING_MS && bgAgentState !== "exited") ||
          (originTargetSha === null && Boolean(prevState.candidateDir))) &&
        (originTargetSha === null || prevState.targetCommit === originTargetSha);
      if (stillRunningSameTarget) {
        items.push({
          slug,
          status: "running",
          reflectedCommit: living.reflectedCommit,
          targetCommit: originTargetSha ?? prevState.targetCommit ?? null,
          changedPaths: originChangedPaths.length > 0 ? originChangedPaths : (prevState.changedPaths ?? []),
          dirtyPaths: worktreeReport.changedDirtyPaths,
          candidateReady: false,
          error: null,
        });
        continue;
      }

      // Preserve parked blocked/ready candidate awaiting explicit user review on the same targetCommit
      // (or while origin ref is temporarily unavailable). If the marker disappeared on a known matching
      // targetCommit, fall through so bounded recovery can re-stage or refresh state cleanly.
      if (
        prevState?.candidateDir &&
        (candidateMatchesOrigin || originTargetSha === null) &&
        APPLYABLE_CANDIDATE_STATUSES.has(prevState.status)
      ) {
        const ready = await isLivingCandidateReady(prevState, slug, input.storageRoot);
        if (ready || originTargetSha === null) {
          items.push({
            slug,
            status: prevState.status,
            reflectedCommit: living.reflectedCommit,
            targetCommit: originTargetSha ?? prevState.targetCommit ?? null,
            changedPaths: originChangedPaths.length > 0 ? originChangedPaths : (prevState.changedPaths ?? []),
            dirtyPaths: worktreeReport.changedDirtyPaths,
            candidateReady: ready,
            error: prevState.lastError ?? null,
          });
          continue;
        }
      }

      // Trigger B fires ONLY when origin/<targetBranch> itself has watched changes (`originStatus === "stale"`).
      let reportedStatus: LivingRuntimeStatus =
        originStatus === "stale"
          ? "stale"
          : worktreeReport.status === "stale"
            ? "stale"
            : originStatus === "fresh" || worktreeReport.status === "fresh"
              ? "fresh"
              : "unknown";
      let reportedError: string | null = originError ?? worktreeReport.reason;
      const combinedChanged = originChangedPaths.length > 0 ? originChangedPaths : worktreeReport.changedCommittedPaths;
      let reportedTarget = originStatus === "stale" ? originTargetSha : (worktreeReport.headCommit ?? originTargetSha);
      let reportedReflectedCommit = living.reflectedCommit;
      let reportedCandidateReady = false;

      // Re-verify live manifest and livingState under the per-design lock before mutating state or reserving a spawn,
      // preventing stale pre-await snapshots from clobbering concurrent manual installs or spawning duplicate runs.
      const decision = await store.withDesignLock(input.storageRoot, slug, async () => {
        const freshManifestRead = await store.readManifest(input.storageRoot, slug);
        const freshLiving = freshManifestRead.manifest?.living;
        const freshCanvasRead = await readCanvasFileDistinguishingMissing(input.storageRoot);
        if (freshCanvasRead.unreadable) {
          return {
            kind: "done" as const,
            item: {
              slug,
              status: "blocked_by_unreadable_state" as LivingRuntimeStatus,
              reflectedCommit: freshLiving?.reflectedCommit ?? living.reflectedCommit,
              targetCommit: reportedTarget,
              changedPaths: combinedChanged,
              dirtyPaths: worktreeReport.changedDirtyPaths,
              candidateReady: false,
              error: "Canvas metadata is unreadable or corrupt.",
            },
          };
        }
        const liveState = freshCanvasRead.canvas?.livingState?.[slug];
        const manifestChanged =
          !freshManifestRead.manifest ||
          freshManifestRead.manifest.designId !== read.manifest!.designId ||
          JSON.stringify(freshLiving ?? null) !== JSON.stringify(living);
        const stateChanged =
          liveState?.updatedAt !== prevState?.updatedAt ||
          liveState?.status !== prevState?.status ||
          liveState?.runId !== prevState?.runId ||
          liveState?.backgroundAgentId !== prevState?.backgroundAgentId ||
          liveState?.candidateDir !== prevState?.candidateDir;
        if (manifestChanged || stateChanged) {
          const liveReflected = freshLiving?.reflectedCommit ?? living.reflectedCommit;
          const becameFresh = Boolean(liveReflected && originTargetSha && liveReflected === originTargetSha);
          const ready =
            !becameFresh && liveState ? await isLivingCandidateReady(liveState, slug, input.storageRoot) : false;
          return {
            kind: "done" as const,
            item: {
              slug,
              status: becameFresh ? ("fresh" as LivingRuntimeStatus) : (liveState?.status ?? reportedStatus),
              reflectedCommit: liveReflected,
              targetCommit: liveState?.targetCommit ?? reportedTarget,
              changedPaths: becameFresh ? [] : (liveState?.changedPaths ?? combinedChanged),
              dirtyPaths: worktreeReport.changedDirtyPaths,
              candidateReady: ready,
              error: becameFresh ? null : (liveState?.lastError ?? null),
            },
          };
        }

        const liveMatchesDesign =
          !read.manifest!.designId || !liveState?.designId || liveState.designId === read.manifest!.designId;
        const effectiveActiveRunning =
          !liveMatchesDesign && liveState?.status === "running" && now() - liveState.updatedAt < STALE_RUNNING_MS
            ? Math.max(0, activeRunning - 1)
            : activeRunning;
        const sameTargetAttempts =
          liveMatchesDesign && liveState?.targetCommit && originTargetSha && liveState.targetCommit === originTargetSha
            ? (liveState.attempts ?? 0)
            : 0;

        // Preserve retry-exhausted failed state when originTargetSha is temporarily unavailable (never reset attempts until a new target is confirmed).
        if (
          liveMatchesDesign &&
          originTargetSha === null &&
          liveState?.status === "failed" &&
          (liveState.attempts ?? 0) >= MAX_ATTEMPTS_PER_TARGET
        ) {
          return {
            kind: "done" as const,
            item: {
              slug,
              status: "failed" as LivingRuntimeStatus,
              reflectedCommit: living.reflectedCommit,
              targetCommit: liveState.targetCommit ?? null,
              changedPaths: liveState.changedPaths ?? combinedChanged,
              dirtyPaths: worktreeReport.changedDirtyPaths,
              candidateReady: false,
              error: liveState.lastError ?? null,
            },
          };
        }

        // Preserve / persist terminal retry-exhausted state BEFORE catch-up scheduling checks so it stays stable
        // regardless of triggerCatchup, sibling activeRunning, or whether a failed attempt left candidateDir set.
        if (
          liveMatchesDesign &&
          originTargetSha &&
          liveState?.targetCommit === originTargetSha &&
          sameTargetAttempts >= MAX_ATTEMPTS_PER_TARGET
        ) {
          if (liveState.status === "failed") {
            return {
              kind: "done" as const,
              item: {
                slug,
                status: "failed" as LivingRuntimeStatus,
                reflectedCommit: living.reflectedCommit,
                targetCommit: originTargetSha,
                changedPaths: combinedChanged,
                dirtyPaths: worktreeReport.changedDirtyPaths,
                candidateReady: false,
                error: liveState.lastError ?? null,
              },
            };
          }
          if (liveState.candidateDir && (APPLYABLE_CANDIDATE_STATUSES.has(liveState.status) || liveState.status === "running")) {
            const exhaustedMsg = "Candidate is invalid and retry limit for this target commit has been reached.";
            const persisted = await tryPersistLivingState(
              input.storageRoot,
              slug,
              {
                status: "failed",
                designId: read.manifest!.designId ?? null,
                runId: null,
                targetCommit: originTargetSha,
                startDigest: null,
                candidateDir: null,
                changedPaths: combinedChanged,
                lastCheckedAt: now(),
                lastError: exhaustedMsg,
                attempts: sameTargetAttempts,
                backgroundAgentId: null,
                updatedAt: now(),
              },
              meta,
            );
            const ready = persisted ? false : await isLivingCandidateReady(liveState, slug, input.storageRoot);
            return {
              kind: "done" as const,
              item: {
                slug,
                status: persisted ? ("failed" as LivingRuntimeStatus) : liveState.status,
                reflectedCommit: living.reflectedCommit,
                targetCommit: persisted ? originTargetSha : (liveState.targetCommit ?? originTargetSha),
                changedPaths: combinedChanged,
                dirtyPaths: worktreeReport.changedDirtyPaths,
                candidateReady: ready,
                error: persisted ? exhaustedMsg : "Could not persist failed candidate state.",
              },
            };
          }
        }

        const execAuth = evaluateLivingExecutionAuth({
          canvas: freshCanvasRead.canvas,
          slug,
          manifest: freshManifestRead.manifest!,
          repositoryId: repo?.repositoryId ?? null,
          repoNodeId,
        });

        if (
          input.triggerCatchup &&
          input.config.livingCatchupEnabled &&
          execAuth.authorized &&
          originStatus === "stale" &&
          originTargetSha &&
          originChangedPaths.length > 0 &&
          input.paseo &&
          input.workspaceId &&
          effectiveActiveRunning < MAX_ACTIVE_PER_REPO &&
          sameTargetAttempts < MAX_ATTEMPTS_PER_TARGET
        ) {
          const safety = await evaluateAutoInstallSafety(input.storageRoot, slug);
          if (!safety.safe) {
            const persisted = await tryPersistLivingState(
              input.storageRoot,
              slug,
              {
                status: safety.status,
                designId: read.manifest!.designId ?? null,
                runId: null,
                targetCommit: originTargetSha,
                startDigest: null,
                candidateDir: null,
                changedPaths: originChangedPaths,
                lastCheckedAt: now(),
                lastError: safety.reason,
                attempts: sameTargetAttempts,
                backgroundAgentId: null,
                updatedAt: now(),
              },
              meta,
            );
            return {
              kind: "done" as const,
              item: {
                slug,
                status: persisted ? safety.status : (liveState?.status ?? reportedStatus),
                reflectedCommit: living.reflectedCommit,
                targetCommit: persisted ? originTargetSha : (liveState?.targetCommit ?? reportedTarget),
                changedPaths: originChangedPaths,
                dirtyPaths: worktreeReport.changedDirtyPaths,
                candidateReady: persisted
                  ? false
                  : liveState
                    ? await isLivingCandidateReady(liveState, slug, input.storageRoot)
                    : false,
                error: persisted ? safety.reason : "Could not persist blocked Living Design state.",
              },
            };
          }
          const runId = randomBytes(4).toString("hex");
          const candidateDir = await resolveCandidateDir(
            input.storageRoot,
            slug,
            originTargetSha,
            paseoHome,
            runId,
          );
          const reserved = await tryPersistLivingState(
            input.storageRoot,
            slug,
            {
              status: "running",
              designId: read.manifest!.designId ?? null,
              runId,
              targetCommit: originTargetSha,
              startDigest: safety.liveDigest,
              candidateDir,
              changedPaths: originChangedPaths,
              lastCheckedAt: now(),
              lastError: null,
              attempts: sameTargetAttempts + 1,
              backgroundAgentId: null,
              updatedAt: now(),
            },
            meta,
          );
          if (!reserved) {
            return {
              kind: "done" as const,
              item: {
                slug,
                status: liveState?.status ?? reportedStatus,
                reflectedCommit: living.reflectedCommit,
                targetCommit: liveState?.targetCommit ?? reportedTarget,
                changedPaths: combinedChanged,
                dirtyPaths: worktreeReport.changedDirtyPaths,
                candidateReady: liveState ? await isLivingCandidateReady(liveState, slug, input.storageRoot) : false,
                error: "Could not persist running Living Design reservation.",
              },
            };
          }
          activeRunning += 1;
          return {
            kind: "spawn" as const,
            runId,
            candidateDir,
            liveDigest: safety.liveDigest,
            sameTargetAttempts,
            originTargetSha,
          };
        }

        if (reportedStatus === "stale" || reportedStatus === "fresh" || reportedStatus === "unknown") {
          const supersededOldCandidate = Boolean(
            liveState?.candidateDir && originTargetSha && liveState.targetCommit && liveState.targetCommit !== originTargetSha,
          );
          const nextStatus: LivingRuntimeStatus = supersededOldCandidate ? "superseded" : reportedStatus;
          const nextTarget = supersededOldCandidate ? originTargetSha : reportedTarget;
          const nextError = supersededOldCandidate
            ? `Candidate for ${liveState!.targetCommit!.slice(0, 7)} was superseded by ${originTargetSha!.slice(0, 7)}.`
            : reportedError;
          const persisted = await tryPersistLivingState(
            input.storageRoot,
            slug,
            {
              status: nextStatus,
              designId: read.manifest!.designId ?? null,
              runId: null,
              targetCommit: nextTarget,
              startDigest: null,
              candidateDir: null,
              changedPaths: combinedChanged,
              lastCheckedAt: now(),
              lastError: nextError,
              attempts: supersededOldCandidate ? 0 : liveMatchesDesign && liveState?.targetCommit === nextTarget ? (liveState.attempts ?? 0) : 0,
              backgroundAgentId: null,
              updatedAt: now(),
            },
            meta,
          );
          if (persisted) {
            return {
              kind: "done" as const,
              item: {
                slug,
                status: nextStatus,
                reflectedCommit: living.reflectedCommit,
                targetCommit: nextTarget,
                changedPaths: combinedChanged,
                dirtyPaths: worktreeReport.changedDirtyPaths,
                candidateReady: false,
                error: nextError,
              },
            };
          }
          const ready = liveState ? await isLivingCandidateReady(liveState, slug, input.storageRoot) : false;
          return {
            kind: "done" as const,
            item: {
              slug,
              status: liveState?.status ?? reportedStatus,
              reflectedCommit: living.reflectedCommit,
              targetCommit: liveState?.targetCommit ?? reportedTarget,
              changedPaths: combinedChanged,
              dirtyPaths: worktreeReport.changedDirtyPaths,
              candidateReady: ready,
              error: "Could not persist updated Living Design state.",
            },
          };
        }

        return {
          kind: "done" as const,
          item: {
            slug,
            status: reportedStatus,
            reflectedCommit: reportedReflectedCommit,
            targetCommit: reportedTarget,
            changedPaths: combinedChanged,
            dirtyPaths: worktreeReport.changedDirtyPaths,
            candidateReady: reportedCandidateReady,
            error: reportedError,
          },
        };
      });

      if (decision.kind === "done") {
        items.push(decision.item);
        continue;
      }

      const { runId, candidateDir, liveDigest, sameTargetAttempts } = decision;
      const spawnTargetSha = decision.originTargetSha;
      const designPath = path.join(input.storageRoot, slug);
      reportedStatus = "running";
      reportedTarget = spawnTargetSha;
      reportedError = null;

      const prompt = [
        `Background Living Design catch-up for "${read.manifest.title}" (${slug}).`,
        `Watched files changed on ${targetBranch} between ${living.reflectedCommit?.slice(0, 7)} and ${spawnTargetSha.slice(0, 7)}:`,
        ...originChangedPaths.slice(0, 20).map((p) => `- ${p}`),
        "",
        `Read the current design in ${designPath}/ and the git diff between ${living.reflectedCommit} and ${spawnTargetSha} in ${input.workspaceRoot}.`,
        `Write a complete, updated portable copy (design.json, EVERY artboard HTML file declared in design.json, and assets/) ONLY into the staging directory:`,
        `  ${candidateDir}/`,
        `STRICT RULES:`,
        `1. NEVER modify ${designPath}/ directly — Design Canvas verifies zero open comments and unchanged local state before atomically installing from ${candidateDir}/ (and automatically preserves live comments.json and tweaks).`,
        `2. Preserve existing data-dc-id attributes, designId, tweaks, and living.watchPaths in design.json.`,
        `3. Keep pages 100% offline/self-contained with zero external URLs.`,
        `4. As your FINAL step ONLY after every artboard HTML file is completely written, create ${path.join(candidateDir, CANDIDATE_READY_MARKER)} with JSON: {"targetCommit":"${spawnTargetSha}","completedAt":${now()}}.`,
      ].join("\n");

      try {
        const snapshot = await input.paseo!.providers.snapshot().catch(() => null);
        const firstProvider = snapshot?.entries?.find((p) => p.enabled && (p.models?.length ?? 0) > 0);
        const pickedModel = firstProvider?.models?.find((m) => m.isDefault) ?? firstProvider?.models?.[0];
        if (!firstProvider || !pickedModel?.id) {
          throw new Error("No available AI model is configured on this host for background catch-up.");
        }
        // Re-verify reservation, Living config, and host-local authorization inside design lock right before spawning.
        const stillReserved = await store.withDesignLock(input.storageRoot, slug, async () => {
          const checkCanvas = await readCanvasFileDistinguishingMissing(input.storageRoot);
          const checkManifest = await store.readManifest(input.storageRoot, slug);
          const cur = checkCanvas.canvas?.livingState?.[slug];
          if (
            checkCanvas.unreadable ||
            !cur ||
            cur.status !== "running" ||
            cur.runId !== runId ||
            cur.candidateDir !== candidateDir ||
            cur.targetCommit !== spawnTargetSha ||
            !checkManifest.manifest ||
            checkManifest.manifest.designId !== read.manifest!.designId ||
            JSON.stringify(checkManifest.manifest.living ?? null) !== JSON.stringify(living)
          ) {
            return false;
          }
          return evaluateLivingExecutionAuth({
            canvas: checkCanvas.canvas,
            slug,
            manifest: checkManifest.manifest,
            repositoryId: repo?.repositoryId ?? null,
            repoNodeId,
          }).authorized;
        });
        if (!stillReserved) {
          activeRunning = Math.max(0, activeRunning - 1);
          const latestRead = await readCanvasFileDistinguishingMissing(input.storageRoot);
          const latestState = latestRead.canvas?.livingState?.[slug];
          reportedStatus = latestState?.status ?? "stale";
          reportedTarget = latestState?.targetCommit ?? spawnTargetSha;
          reportedError = "Background refresh reservation was discarded or superseded before launch.";
        } else {
          const created = await input.paseo!.workspaces.ref(input.workspaceId!).agents.create({
            title: `Living refresh: ${read.manifest.title}`,
            background: true,
            autoArchive: true,
            labels: { "design-canvas/living-refresh": "true" },
            config: { provider: `${firstProvider.provider}/${pickedModel.id}` },
            prompt,
          });
          const bindOutcome = await store.withDesignLock(input.storageRoot, slug, async () => {
            const checkCanvas = await readCanvasFileDistinguishingMissing(input.storageRoot);
            const checkManifest = await store.readManifest(input.storageRoot, slug);
            const cur = checkCanvas.canvas?.livingState?.[slug];
            const stillOwned = Boolean(
              !checkCanvas.unreadable &&
                cur &&
                cur.status === "running" &&
                cur.runId === runId &&
                cur.candidateDir === candidateDir &&
                cur.targetCommit === spawnTargetSha &&
                checkManifest.manifest?.living &&
                checkManifest.manifest.designId === read.manifest!.designId &&
                JSON.stringify(checkManifest.manifest.living) === JSON.stringify(living),
            );
            if (!stillOwned) {
              return {
                persisted: false,
                lostOwnership: true,
                status: cur?.status ?? ("stale" as LivingRuntimeStatus),
                targetCommit: cur?.targetCommit ?? spawnTargetSha,
                reason: "Reservation or Living config changed while launching background agent.",
              };
            }
            const ok = await tryPersistLivingState(
              input.storageRoot,
              slug,
              {
                status: "running",
                designId: read.manifest!.designId ?? null,
                runId,
                targetCommit: spawnTargetSha,
                startDigest: liveDigest,
                candidateDir,
                changedPaths: originChangedPaths,
                lastCheckedAt: now(),
                lastError: null,
                attempts: sameTargetAttempts + 1,
                backgroundAgentId: created.id,
                updatedAt: now(),
              },
              meta,
            );
            return {
              persisted: ok,
              lostOwnership: false,
              status: "running" as LivingRuntimeStatus,
              targetCommit: spawnTargetSha,
              reason: ok ? null : "Could not persist backgroundAgentId for running Living refresh.",
            };
          });
          if (bindOutcome.lostOwnership) {
            activeRunning = Math.max(0, activeRunning - 1);
            reportedStatus = bindOutcome.status;
            reportedTarget = bindOutcome.targetCommit;
            reportedError = bindOutcome.reason;
          } else if (!bindOutcome.persisted) {
            reportedError = bindOutcome.reason;
          }
        }
      } catch (spawnErr) {
        activeRunning = Math.max(0, activeRunning - 1);
        const spawnMsg = `Could not start background refresh: ${describe(spawnErr)}`;
        const failOutcome = await store.withDesignLock(input.storageRoot, slug, async () => {
          const checkCanvas = await readCanvasFileDistinguishingMissing(input.storageRoot);
          const checkManifest = await store.readManifest(input.storageRoot, slug);
          const cur = checkCanvas.canvas?.livingState?.[slug];
          const stillOwned = Boolean(
            !checkCanvas.unreadable &&
              cur &&
              cur.status === "running" &&
              cur.runId === runId &&
              cur.candidateDir === candidateDir &&
              cur.targetCommit === spawnTargetSha &&
              checkManifest.manifest?.living &&
              checkManifest.manifest.designId === read.manifest!.designId &&
              JSON.stringify(checkManifest.manifest.living) === JSON.stringify(living),
          );
          if (!stillOwned) {
            return {
              status: cur?.status ?? ("stale" as LivingRuntimeStatus),
              targetCommit: cur?.targetCommit ?? spawnTargetSha,
              error: cur?.lastError ?? null,
            };
          }
          const persisted = await tryPersistLivingState(
            input.storageRoot,
            slug,
            {
              status: "failed",
              designId: read.manifest!.designId ?? null,
              runId: null,
              targetCommit: spawnTargetSha,
              startDigest: liveDigest,
              candidateDir: null,
              changedPaths: originChangedPaths,
              lastCheckedAt: now(),
              lastError: spawnMsg,
              attempts: sameTargetAttempts + 1,
              backgroundAgentId: null,
              updatedAt: now(),
            },
            meta,
          );
          if (persisted) {
            await safeRemoveCandidateDir(candidateDir, paseoHome);
            return { status: "failed" as LivingRuntimeStatus, targetCommit: spawnTargetSha, error: spawnMsg };
          }
          return {
            status: "running" as LivingRuntimeStatus,
            targetCommit: spawnTargetSha,
            error: `Could not persist spawn failure: ${spawnMsg}`,
          };
        });
        reportedStatus = failOutcome.status;
        reportedTarget = failOutcome.targetCommit;
        reportedError = failOutcome.error;
      }

      items.push({
        slug,
        status: reportedStatus,
        reflectedCommit: reportedReflectedCommit,
        targetCommit: reportedTarget,
        changedPaths: combinedChanged,
        dirtyPaths: worktreeReport.changedDirtyPaths,
        candidateReady: reportedCandidateReady,
        error: reportedError,
      });
    }

    return { defaultBranch, items };
  });
}
