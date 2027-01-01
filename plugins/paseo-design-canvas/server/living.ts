import { createHash, randomBytes } from "node:crypto";
import { lstat, mkdir, readdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  type CanvasFile,
  COMMENTS_FILE,
  commentsFileSchema,
  hasLivingTracking,
  isOpen,
  type LivingDesign,
  type LivingRuntimeState,
  type LivingRuntimeStatus,
  type LivingScopes,
  type Manifest,
  MANIFEST_FILE,
} from "../shared/design";
import { buildStableMessageId } from "../shared/prompts";
import type { LivingBaselineSnapshot, LivingCheckItem } from "../shared/rpc";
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
import { noteSync } from "./authors";
import { keepSnapshot } from "./history";
import {
  archiveAgentConfirmed,
  disallowedLivingAgentReason,
  isAgentTurnActiveOrQueued,
  LIVING_REFRESH_LABEL,
  type LivingAgentSnapshot,
  LivingDispatchAmbiguousError,
  probeAgentMessageAccepted,
  spawnVerifiedLivingAgent,
} from "./living-agent";
import {
  analyzeLivingImpact,
  classifyArtboardKind,
  type ResolvedLivingModel,
  resolveLivingModelConfig,
  resolveLivingTarget,
} from "./living-impact";
import { PathError, resolvePaseoHome } from "./paths";
import * as store from "./store";
import {
  captureDesignSnapshot,
  type DesignSnapshot,
  firstChangedFile,
  installBundleAtomically,
  MAX_BUNDLE_BYTES,
  MAX_BUNDLE_FILES,
  parseRemoteDesignBundle,
  readMovedOutDesign,
} from "./sync-bundle";
import { type PaseoApi, probeWorkspaceState } from "./workspace";

export const CANDIDATE_READY_MARKER = ".candidate-ready.json";
const CANDIDATE_READY_MARKER_MAX_BYTES = 16 * 1024;
const COMMIT_SHA_RE = /^[a-f0-9]{7,40}$/;
const STALE_RUNNING_MS = 15 * 60_000;
const REFRESH_DEADLINE_MS = 10 * 60_000;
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
  const expectedHash = store.computeLivingConfigHash(living, input.manifest.livingScopes);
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
  runId?: string;
  selectedArtboardIds?: string[];
  unchangedArtboards?: Record<string, string>;
  completedAt?: number;
  raw?: string;
}

export interface BoundRefreshLookup {
  slug: string;
  state: LivingRuntimeState;
}

/** Finds the active Living Design HTML refresh run bound strictly to `agentId` (and optional `workspaceId`). */
export async function findBoundRefreshForAgent(input: {
  storageRoot: string;
  agentId: string;
  workspaceId?: string | null;
}): Promise<BoundRefreshLookup | null> {
  const { canvas } = await readCanvasFileDistinguishingMissing(input.storageRoot);
  if (!canvas?.livingState) return null;
  for (const [slug, state] of Object.entries(canvas.livingState)) {
    if (!state || state.status !== "running" || state.backgroundAgentId !== input.agentId) continue;
    if (input.workspaceId && state.workspaceId && state.workspaceId !== input.workspaceId) continue;
    return { slug, state };
  }
  return null;
}

export interface CommitLivingRefreshResult {
  slug: string;
  runId: string;
  targetCommit: string;
  selectedArtboardIds: string[];
  unchangedArtboards: Record<string, string>;
  candidateDir: string;
  completedAt: number;
}

/**
 * Structured host-side commit invoked by the least-privilege `design_commit_refresh` tool on
 * `design-canvas/living-refresh` background sessions (F21). Validates agent/workspace binding and
 * writes `.candidate-ready.json` atomically inside the bound staging directory while keeping
 * direct `.candidate-ready.json` reads as a fallback for one release.
 */
export async function commitLivingRefresh(input: {
  storageRoot: string;
  workspaceId: string | null;
  agentId: string;
  selectedArtboardIds?: string[];
  unchangedArtboards?: Record<string, string>;
  paseoHome?: string;
  now?: () => number;
}): Promise<CommitLivingRefreshResult> {
  const now = input.now ?? Date.now;
  const paseoHome = input.paseoHome ?? resolvePaseoHome();
  const initialBound = await findBoundRefreshForAgent({
    storageRoot: input.storageRoot,
    agentId: input.agentId,
    workspaceId: input.workspaceId,
  });
  if (!initialBound) {
    throw new Error("This session is not bound to an active Living Design HTML refresh run.");
  }

  return store.withDesignLock(input.storageRoot, initialBound.slug, async () => {
    const fresh = await readCanvasFileDistinguishingMissing(input.storageRoot);
    const state = fresh.canvas?.livingState?.[initialBound.slug];
    if (!state || state.status !== "running" || state.backgroundAgentId !== input.agentId) {
      throw new Error(`Living refresh run for "${initialBound.slug}" is no longer running for this session.`);
    }
    if (input.workspaceId && state.workspaceId && state.workspaceId !== input.workspaceId) {
      throw new Error(`This refresh session is bound to workspace "${state.workspaceId}", not "${input.workspaceId}".`);
    }
    if (!state.candidateDir || !state.targetCommit || !COMMIT_SHA_RE.test(state.targetCommit) || !state.runId) {
      throw new Error(`Living refresh state for "${initialBound.slug}" is missing staging metadata.`);
    }
    const candidatesBase = await resolveCandidatesBase(paseoHome);
    const expectedCandidateDir = await resolveCandidateDir(
      input.storageRoot,
      initialBound.slug,
      state.targetCommit,
      paseoHome,
      state.runId,
    );
    const dirInfo = await lstat(state.candidateDir).catch(() => null);
    if (!dirInfo || dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) {
      throw new Error(`Staging directory for "${initialBound.slug}" is missing or invalid.`);
    }
    const realCandidateDir = await realpath(state.candidateDir).catch(() => null);
    if (
      !realCandidateDir ||
      !within(candidatesBase, realCandidateDir) ||
      realCandidateDir !== expectedCandidateDir
    ) {
      throw new Error(
        `Staging directory for "${initialBound.slug}" does not match the host-bound Living candidates root.`,
      );
    }

    const boundIds = state.selectedArtboardIds ?? [];
    const boundSet = new Set(boundIds);
    const requestedIds = input.selectedArtboardIds?.length ? [...new Set(input.selectedArtboardIds)] : [...boundIds];
    if (boundIds.length > 0) {
      if (requestedIds.length !== boundIds.length || requestedIds.some((id) => !boundSet.has(id))) {
        throw new Error(
          `selectedArtboardIds must match the bound refresh artboards (${boundIds.join(", ")}).`,
        );
      }
    }

    const sanitizedUnchanged: Record<string, string> = {};
    if (input.unchangedArtboards) {
      for (const [id, reason] of Object.entries(input.unchangedArtboards)) {
        if (boundSet.size > 0 && !boundSet.has(id)) {
          throw new Error(`Artboard "${id}" is not part of this refresh run (${boundIds.join(", ")}).`);
        }
        const trimmed = reason.trim().slice(0, 300);
        if (!trimmed) {
          throw new Error(`unchangedArtboards["${id}"] must provide a non-empty reason.`);
        }
        sanitizedUnchanged[id] = trimmed;
      }
    }

    const markerPath = path.join(realCandidateDir, CANDIDATE_READY_MARKER);
    const existingMarker = await lstat(markerPath).catch(() => null);
    if (existingMarker && (existingMarker.isSymbolicLink() || !existingMarker.isFile())) {
      throw new Error(`Refusing to overwrite non-regular ${CANDIDATE_READY_MARKER} marker.`);
    }

    const completedAt = now();
    const payload = {
      targetCommit: state.targetCommit,
      runId: state.runId,
      selectedArtboardIds: requestedIds,
      ...(Object.keys(sanitizedUnchanged).length > 0 ? { unchangedArtboards: sanitizedUnchanged } : {}),
      completedAt,
    };
    const serialized = `${JSON.stringify(payload)}\n`;
    const serializedBytes = Buffer.byteLength(serialized, "utf8");
    if (serializedBytes > CANDIDATE_READY_MARKER_MAX_BYTES) {
      throw new Error(
        `${CANDIDATE_READY_MARKER} payload (${serializedBytes} bytes) exceeds ${CANDIDATE_READY_MARKER_MAX_BYTES}-byte limit; shorten unchangedArtboards notes.`,
      );
    }
    const tmpPath = path.join(realCandidateDir, `.candidate-ready.${randomBytes(4).toString("hex")}.tmp`);
    try {
      await writeFile(tmpPath, serialized, { encoding: "utf8", mode: 0o600, flag: "wx" });
      await rename(tmpPath, markerPath);
    } catch (error) {
      await rm(tmpPath, { force: true }).catch(() => {});
      throw error;
    }

    const verified = await readCandidateReadyMarker(realCandidateDir);
    if (
      !verified ||
      verified.raw !== serialized ||
      verified.targetCommit !== state.targetCommit ||
      verified.runId !== state.runId ||
      verified.completedAt !== completedAt
    ) {
      throw new Error(`Failed to verify written ${CANDIDATE_READY_MARKER} marker identity.`);
    }

    await persistLivingState(input.storageRoot, initialBound.slug, { ...state, commitMode: "tool" });
    return {
      slug: initialBound.slug,
      runId: state.runId,
      targetCommit: state.targetCommit,
      selectedArtboardIds: requestedIds,
      unchangedArtboards: sanitizedUnchanged,
      candidateDir: realCandidateDir,
      completedAt,
    };
  });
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
    if (record.runId !== undefined && (typeof record.runId !== "string" || record.runId.length === 0 || record.runId.length > 64)) {
      return null;
    }
    let selectedArtboardIds: string[] | undefined;
    if (record.selectedArtboardIds !== undefined) {
      if (!Array.isArray(record.selectedArtboardIds) || !record.selectedArtboardIds.every((v) => typeof v === "string")) {
        return null;
      }
      selectedArtboardIds = record.selectedArtboardIds as string[];
    }
    let unchangedArtboards: Record<string, string> | undefined;
    if (record.unchangedArtboards !== undefined) {
      if (!record.unchangedArtboards || typeof record.unchangedArtboards !== "object" || Array.isArray(record.unchangedArtboards)) {
        return null;
      }
      unchangedArtboards = {};
      for (const [k, v] of Object.entries(record.unchangedArtboards as Record<string, unknown>)) {
        if (typeof v !== "string" || !v.trim()) return null;
        unchangedArtboards[k] = v.trim().slice(0, 300);
      }
    }
    return {
      targetCommit: record.targetCommit,
      ...(record.runId !== undefined ? { runId: record.runId } : {}),
      ...(selectedArtboardIds !== undefined ? { selectedArtboardIds } : {}),
      ...(unchangedArtboards !== undefined ? { unchangedArtboards } : {}),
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

const LIVING_REFRESH_PICKUP_MS = 10_000;
const SUCCESS_AGENT_STATUSES: ReadonlySet<string> = new Set([
  "idle",
  "completed",
  "stopped",
  "archived",
  // Paseo archives the background agent as soon as it is done, so this says nothing about how it went.
  "closed",
]);
const FAILED_AGENT_STATUSES: ReadonlySet<string> = new Set([
  "failed",
  "error",
  "cancelled",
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

export function withLivingLock<T>(storageRoot: string, task: () => Promise<T>): Promise<T> {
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
 * Impact analysis checks the tracked branch. Here only the worktree side of the fork
 * and dirty files count, since a recapture can already reflect commits ahead of HEAD.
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

  const fork = await runner.run("git", ["-C", workspaceRoot, "merge-base", living.reflectedCommit, headCommit]);
  const common = fork.stdout.trim();
  if (fork.exitCode !== 0 || !common) {
    return {
      slug,
      living,
      status: "unknown",
      headCommit,
      changedCommittedPaths: [],
      changedDirtyPaths,
      reason: `Cannot find a common ancestor of ${living.reflectedCommit.slice(0, 7)} and HEAD. Check for missing or shallow history.`,
    };
  }

  // After a squash, a local edit can already be present in the capture under a different commit.
  const bases = common === headCommit ? [] : [...new Set([common, living.reflectedCommit])];
  const diffs = await Promise.all(
    bases.map((base) => runner.run("git", ["-C", workspaceRoot, "diff", "--name-only", "-z", base, headCommit, "--"])),
  );
  const failed = diffs.find((diff) => diff.exitCode !== 0);
  if (failed) {
    return {
      slug,
      living,
      status: "unknown",
      headCommit,
      changedCommittedPaths: [],
      changedDirtyPaths,
      reason: failed.stderr.trim() || "git diff failed",
    };
  }

  const [local = [], sinceCapture] = diffs.map((diff) => parseDiffZPaths(diff.stdout));
  const different = sinceCapture && new Set(sinceCapture);
  const changedCommittedPaths = matchWatchPaths(different ? local.filter((p) => different.has(p)) : local, living.watchPaths);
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
  | { safe: true; liveDigest: string; manifest: Manifest; liveSnap: DesignSnapshot }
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
  options?: {
    requireStartDigest?: boolean;
    allowOverrideLocalChanges?: boolean;
    /** The refresh in question; feedback on and edits to artboards it does not replace never block it. */
    run?: Pick<LivingRuntimeState, "selectedArtboardIds" | "startFiles" | "startTracking">;
  },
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

  const tracking = options?.run?.startTracking;
  if (
    tracking &&
    ((manifestRead.manifest.living.sourceRef?.trim() || null) !== tracking.sourceRef ||
      Object.entries(tracking.baselines).some(([id, commit]) => baselineOf(manifestRead.manifest!, id) !== commit))
  ) {
    return {
      safe: false,
      status: "superseded",
      reason: "What these artboards follow, or the code they were last compared with, changed while the update ran.",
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

  const selected = options?.run?.selectedArtboardIds?.length ? new Set(options.run.selectedArtboardIds) : null;
  const openCount = comments.comments.filter((c) => isOpen(c) && (!selected || selected.has(c.anchor.artboardId))).length;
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

  const startFiles = selected ? options?.run?.startFiles : undefined;
  const changedUnderneath = startFiles
    ? manifestRead.manifest.artboards.some(
        (board) => selected!.has(board.id) && hashOf(liveSnap.files.get(board.file)) !== startFiles[board.file],
      )
    : liveSnap.contentDigest !== expectedStartDigest;
  if (expectedStartDigest && changedUnderneath && !options?.allowOverrideLocalChanges) {
    return {
      safe: false,
      status: "blocked_by_local_changes",
      reason: `Design "${slug}" was modified locally while the background refresh was running; preserving user changes.`,
    };
  }

  return { safe: true, liveDigest: liveSnap.contentDigest, manifest: manifestRead.manifest, liveSnap };
}

export function hashOf(bytes: Buffer | undefined): string | undefined {
  return bytes && createHash("sha256").update(bytes).digest("hex");
}

/**
 * Whether a refresh made against `commit` still leads to `target`. New upstream commits on top keep it
 * valid, since it only claims its own commit; a rewritten branch does not.
 */
export async function leadsToTarget(
  runner: CommandRunner,
  workspaceRoot: string,
  commit: string | null | undefined,
  target: string | null,
): Promise<boolean> {
  if (!commit || !target) return false;
  if (commit === target) return true;
  const res = await runner.run("git", ["-C", workspaceRoot, "merge-base", "--is-ancestor", commit, target]);
  return res.exitCode === 0;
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
export async function safeRemoveCandidateDir(candidateDir: string, paseoHome = resolvePaseoHome()): Promise<void> {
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

export async function persistLivingState(
  storageRoot: string,
  slug: string,
  state: LivingRuntimeState,
  meta?: store.CanvasMetaUpdate,
): Promise<void> {
  await store.updateDesignMetadata(
    storageRoot,
    slug,
    (current) => {
      const prev = current.livingState?.[slug];
      const sanitized: LivingRuntimeState = {
        ...state,
        commitMode: state.commitMode ?? (prev?.designId === state.designId &&
          state.runId === prev?.runId && state.targetCommit === prev?.targetCommit
          ? prev?.commitMode : undefined),
        changedPaths: state.changedPaths ? clampPaths(state.changedPaths) : [],
        lastError: clampError(state.lastError),
        recapture: state.recapture !== undefined ? state.recapture : (prev?.recapture ?? null),
        recaptureReservation:
          state.recaptureReservation !== undefined
            ? state.recaptureReservation
            : (prev?.recaptureReservation ?? null),
        undo: state.undo !== undefined ? state.undo : (prev?.undo ?? null),
      };
      return {
        ...current,
        livingState: {
          ...(current.livingState ?? {}),
          [slug]: sanitized,
        },
      };
    },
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

export async function readCanvasFileDistinguishingMissing(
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
  /** When true (default), refuses legacy whole-design candidates lacking selectedArtboardIds (C2). */
  requireIncremental?: boolean;
  /** Allows explicit user confirmation to override `blocked_by_local_changes` on legacy candidates; NEVER bypasses open/corrupt comments or incremental safety checks. */
  force?: boolean;
  paseo?: PaseoApi;
  paseoHome?: string;
  now?: () => number;
}): Promise<{
  status: LivingRuntimeStatus;
  appliedCommit: string | null;
  undoRunId?: string | null;
  reason: string | null;
}> {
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
    if (existingState?.runId && input.expectedRunId && existingState.runId !== input.expectedRunId) {
      return {
        status: safeRefusalStatus("failed"),
        appliedCommit: null,
        reason: `Candidate runId (${existingState.runId}) does not match expected run (${input.expectedRunId}).`,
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
    const selectedArtboardIds = existingState?.selectedArtboardIds?.length
      ? existingState.selectedArtboardIds
      : (marker.selectedArtboardIds ?? []);
    const isIncremental = selectedArtboardIds.length > 0;
    const startFiles = existingState?.startFiles;
    const run = { selectedArtboardIds, startFiles, startTracking: existingState?.startTracking };
    // Refuse legacy whole-design candidates lacking explicit selectedArtboardIds (C2) so upgraded hosts
    // never silently replace design metadata or unselected artboards.
    if (!isIncremental && input.requireIncremental !== false) {
      return {
        status: safeRefusalStatus("superseded"),
        appliedCommit: null,
        reason: "Legacy full-design candidate lacks selected artboards; discard it and start an incremental refresh.",
      };
    }
    const effectiveForce = isIncremental ? false : Boolean(input.force);
    if (isIncremental && existingState?.runId && marker.runId && marker.runId !== existingState.runId) {
      return {
        status: safeRefusalStatus("failed"),
        appliedCommit: null,
        reason: `Candidate ready marker runId (${marker.runId}) does not match staged run (${existingState.runId}).`,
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

    const verifyWorkerComplianceAndWorkspace = async (): Promise<string | null> => {
      if (!input.paseo) return null;
      if (input.workspaceId) {
        const wsState = await probeWorkspaceState(input.paseo, input.workspaceId).catch(() => "unknown" as const);
        if (wsState === "archived") {
          return "Workspace is archived or being archived; refusing Living Design install.";
        }
      }
      if (existingState?.backgroundAgentId) {
        const refreshed = await input.paseo.agents.ref(existingState.backgroundAgentId).refresh().catch(() => null);
        if (!refreshed?.agent) {
          return "Could not verify the Living Design worker session on this host before install.";
        }
        const violation = disallowedLivingAgentReason(refreshed.agent as LivingAgentSnapshot, {
          requested: existingState.requestedModel ?? undefined,
          workspaceId: existingState.workspaceId ?? input.workspaceId ?? undefined,
          requireConcreteModel: true,
        });
        if (violation) return violation;
      }
      return null;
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

    const initialComplianceViolation = await verifyWorkerComplianceAndWorkspace();
    if (initialComplianceViolation) {
      if (input.allowRunningState) {
        await tryPersistLivingState(
          input.storageRoot,
          input.slug,
          {
            status: "failed",
            designId: existingState?.designId ?? null,
            runId: null,
            targetCommit,
            startDigest: null,
            candidateDir: null,
            changedPaths: existingState?.changedPaths ?? [],
            lastCheckedAt: now(),
            lastError: initialComplianceViolation,
            backgroundAgentId: null,
            updatedAt: now(),
          },
          meta,
        );
        await safeRemoveCandidateDir(candidateDir, paseoHome);
      }
      return { status: "failed", appliedCommit: null, reason: initialComplianceViolation };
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
      requireStartDigest: !effectiveForce,
      allowOverrideLocalChanges: effectiveForce,
      run,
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
    let filesToInstall: Map<string, Buffer>;
    let updatedManifest: Manifest;
    let undo: { files: Map<string, Buffer>; record: LivingUndoRecord } | null = null;

    if (isIncremental) {
      // Live-snapshot base (Red-Team #5): start strictly from verified liveSnap.files, merge ONLY
      // selected HTML artboards + referenced new assets, reject any mutation to shared CSS / existing assets / untouched artboards!
      const liveArtboardById = new Map(safety.manifest.artboards.map((b) => [b.id, b]));
      const selectedFiles = new Set<string>();
      const selectedBoards: Array<{ id: string; file: string }> = [];
      for (const boardId of selectedArtboardIds) {
        const board = liveArtboardById.get(boardId);
        if (!board) {
          return {
            status: safeRefusalStatus("superseded"),
            appliedCommit: null,
            reason: `Selected artboard "${boardId}" no longer exists in live design.`,
          };
        }
        const kindRes = await classifyArtboardKind(
          liveDir,
          board.file,
          safety.manifest.livingScopes?.artboards?.[boardId]?.kind,
        );
        if (kindRes.kind === "screenshot") {
          return {
            status: safeRefusalStatus("failed"),
            appliedCommit: null,
            reason: `Refusing HTML overwrite on screenshot-backed artboard "${boardId}".`,
          };
        }
        selectedFiles.add(board.file);
        selectedBoards.push({ id: boardId, file: board.file });
      }

      const ignoredMetaFiles = new Set([MANIFEST_FILE, COMMENTS_FILE, TWEAKS_FILE, TWEAKS_CSS]);
      const updatedHtmlText: string[] = [];
      let anySelectedChangedOrAttested = true;

      for (const board of selectedBoards) {
        const candBytes = parsed.files.get(board.file);
        const liveBytes = safety.liveSnap.files.get(board.file);
        if (!candBytes || candBytes.length === 0) {
          return {
            status: safeRefusalStatus("failed"),
            appliedCommit: null,
            reason: `Candidate is missing selected artboard file "${board.file}".`,
          };
        }
        const changed = !liveBytes || !candBytes.equals(liveBytes);
        const attested = Boolean(marker.unchangedArtboards?.[board.id]?.trim());
        if (!changed && !attested) {
          anySelectedChangedOrAttested = false;
        }
        updatedHtmlText.push(candBytes.toString("utf8"));
      }
      if (!anySelectedChangedOrAttested) {
        return {
          status: safeRefusalStatus("failed"),
          appliedCommit: null,
          reason: "Candidate did not modify selected artboard HTML and provided no unchangedArtboards attestation.",
        };
      }

      const combinedUpdatedHtml = updatedHtmlText.join("\n");
      const newAssets = new Map<string, Buffer>();
      for (const [relPath, candBytes] of parsed.files.entries()) {
        if (ignoredMetaFiles.has(relPath) || selectedFiles.has(relPath)) continue;
        const liveBytes = safety.liveSnap.files.get(relPath);
        // The live design moved on while the refresh ran; the candidate just holds the older copy.
        const untouchedSinceStart = startFiles !== undefined && hashOf(candBytes) === startFiles[relPath];
        if (untouchedSinceStart && (liveBytes || !combinedUpdatedHtml.includes(relPath))) continue;
        if (liveBytes) {
          if (!candBytes.equals(liveBytes)) {
            return {
              status: safeRefusalStatus("failed"),
              appliedCommit: null,
              reason: `Candidate modified file outside selected artboards (${relPath}); refusing install to protect untouched artboards and shared styles.`,
            };
          }
        } else {
          if (!relPath.startsWith("assets/") || !combinedUpdatedHtml.includes(relPath)) {
            return {
              status: safeRefusalStatus("failed"),
              appliedCommit: null,
              reason: `Candidate added unreferenced or out-of-bounds file (${relPath}) outside selected artboards.`,
            };
          }
          newAssets.set(relPath, candBytes);
        }
      }

      filesToInstall = new Map<string, Buffer>(safety.liveSnap.files);
      for (const file of selectedFiles) {
        filesToInstall.set(file, parsed.files.get(file)!);
      }
      for (const [assetPath, bytes] of newAssets.entries()) {
        filesToInstall.set(assetPath, bytes);
      }

      const prevLiving = safety.manifest.living!;
      const prevScopes = safety.manifest.livingScopes;
      const nextArtboards: NonNullable<LivingScopes["artboards"]> = {
        ...(prevScopes?.artboards ?? {}),
      };
      for (const boardId of selectedArtboardIds) {
        nextArtboards[boardId] = {
          ...(nextArtboards[boardId] ?? {}),
          reflectedCommit: marker.targetCommit,
        };
      }
      const nextScopes: LivingScopes = {
        version: 1,
        ...(prevScopes?.sharedWatchPaths ? { sharedWatchPaths: prevScopes.sharedWatchPaths } : {}),
        ...(prevScopes?.ignorePaths ? { ignorePaths: prevScopes.ignorePaths } : {}),
        artboards: nextArtboards,
      };
      const allAligned = safety.manifest.artboards.every((b) => {
        const cfg = nextArtboards[b.id];
        const eff = cfg && "reflectedCommit" in cfg ? (cfg.reflectedCommit ?? null) : prevLiving.reflectedCommit;
        return eff === marker.targetCommit;
      });
      updatedManifest = {
        ...safety.manifest,
        ...(liveDesignId ? { designId: liveDesignId } : {}),
        living: {
          ...prevLiving,
          reflectedCommit: allAligned ? marker.targetCommit : prevLiving.reflectedCommit,
        },
        livingScopes: nextScopes,
      };
      filesToInstall.set(MANIFEST_FILE, Buffer.from(`${JSON.stringify(updatedManifest, null, 2)}\n`, "utf8"));
      const replaced = [...selectedFiles].filter((file) => safety.liveSnap.files.has(file));
      undo = {
        files: new Map(replaced.map((file) => [file, safety.liveSnap.files.get(file)!])),
        record: {
          replaced: Object.fromEntries(replaced.map((file) => [file, hashOf(filesToInstall.get(file))!])),
          added: Object.fromEntries([...newAssets].map(([file, bytes]) => [file, hashOf(bytes)!])),
          baselines: snapshotBaselines(safety.manifest, selectedArtboardIds),
          targetCommit: marker.targetCommit,
        },
      };
    } else {
      filesToInstall = new Map<string, Buffer>(parsed.files);
      for (const preservedFile of [COMMENTS_FILE, TWEAKS_FILE, TWEAKS_CSS]) {
        const liveBytes = await readFile(path.join(liveDir, preservedFile)).catch(() => null);
        if (liveBytes) {
          filesToInstall.set(preservedFile, liveBytes);
        }
      }

      const preservedLiving = parsed.manifest.living ?? safety.manifest.living;
      updatedManifest = {
        ...parsed.manifest,
        ...(liveDesignId ? { designId: liveDesignId } : {}),
        ...(safety.manifest.livingScopes ? { livingScopes: safety.manifest.livingScopes } : {}),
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
    }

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
      const complianceViolation = await verifyWorkerComplianceAndWorkspace();
      if (complianceViolation) {
        throw new CandidateSwapAbortedError({
          status: "failed",
          appliedCommit: null,
          reason: complianceViolation,
        });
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

    const undoRunId = undo && existingState?.runId ? existingState.runId : null;
    let undoDir: string | null = null;
    if (undo && undoRunId) {
      try {
        undoDir = await writeUndoBackup({ ...input, targetCommit, paseoHome, runId: undoRunId, ...undo });
      } catch (error) {
        // Nothing replaces an artboard without a way back.
        return {
          status: safeRefusalStatus("failed"),
          appliedCommit: null,
          reason: `Could not keep a copy of the current artboards for Undo: ${describe(error)}`,
        };
      }
    }
    const previousUndoDir = existingState?.undo?.dir ?? null;

    try {
      await installBundleAtomically(input.storageRoot, input.slug, filesToInstall, {
        mode: "replace-existing",
        expectedExistingDigest: safety.liveDigest,
        allowOverwriteShared: false,
        beforeSharedWrites: async () => {
          // Verify origin, state, marker, and live content/comments/conflicts BEFORE writing any shared files or mutating canvas.json.
          await verifyStateOriginAndMarker();
          const finalSafety = await evaluateAutoInstallSafety(input.storageRoot, input.slug, expectedStartDigest, {
            requireStartDigest: !effectiveForce,
            allowOverrideLocalChanges: effectiveForce,
            run,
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
        verifyBackupBeforeCommit: async (backupDir) => {
          // Atomic compare-and-swap verification on the moved-out live directory (C1):
          // catches any external writer that modified comments.json or unselected artboards
          // after `beforeSharedWrites` and rolls back the directory swap with zero data loss.
          const backupFiles = await readMovedOutDesign(backupDir).catch((error: unknown) => {
            throw new CandidateSwapAbortedError({
              status: "blocked_by_unreadable_state",
              appliedCommit: null,
              reason: `The design changed while the update was being installed (${describe(error)}).`,
            });
          });

          // Strict comments.json verification on the actual moved-out live copy.
          const backupComments = backupFiles.get(COMMENTS_FILE);
          if (backupComments) {
            let parsedComments;
            try {
              parsedComments = commentsFileSchema.parse(JSON.parse(backupComments.toString("utf8")));
            } catch (err) {
              throw new CandidateSwapAbortedError({
                status: "blocked_by_unreadable_state",
                appliedCommit: null,
                reason: `comments.json became unreadable concurrently before swap (${describe(err)}).`,
              });
            }
            const openNow = parsedComments.comments.filter(
              (c) => isOpen(c) && (!isIncremental || selectedArtboardIds.includes(c.anchor.artboardId)),
            ).length;
            if (openNow > 0) {
              throw new CandidateSwapAbortedError({
                status: "blocked_by_open_comments",
                appliedCommit: null,
                reason: `${openNow} open comment(s) were written concurrently before swap; preserved user feedback.`,
              });
            }
          }

          const changed = firstChangedFile(safety.liveSnap.files, backupFiles);
          if (changed) {
            throw new CandidateSwapAbortedError({
              status: "blocked_by_local_changes",
              appliedCommit: null,
              reason: `Live file "${changed}" changed concurrently before swap; preserving local edits.`,
            });
          }
        },
        afterSwap: async () => {
          // Persist applied state BEFORE backupDir cleanup; if persistence fails, installBundleAtomically rolls targetDir back from backupDir.
          await persistLivingState(
            input.storageRoot,
            input.slug,
            {
              status: "applied",
              commitMode: existingState?.commitMode ?? "disk_fallback",
              designId: liveDesignId,
              runId: null,
              targetCommit,
              startDigest: null,
              candidateDir: null,
              changedPaths: [],
              lastCheckedAt: now(),
              lastError: null,
              backgroundAgentId: null,
              undo: undoDir && undoRunId ? { runId: undoRunId, dir: undoDir } : null,
              updatedAt: now(),
            },
            meta,
          );
        },
        meta,
      });
    } catch (err) {
      if (undoDir) await safeRemoveCandidateDir(undoDir, paseoHome);
      if (err instanceof CandidateSwapAbortedError) {
        return err.result;
      }
      return {
        status: safeRefusalStatus("failed"),
        appliedCommit: null,
        reason: `Candidate installation failed and was rolled back: ${describe(err)}`,
      };
    }
    await noteSync(input.storageRoot, input.slug, filesToInstall);
    await safeRemoveCandidateDir(candidateDir, paseoHome);
    if (previousUndoDir) await safeRemoveCandidateDir(previousUndoDir, paseoHome);

    return { status: "applied", appliedCommit: targetCommit, undoRunId: undoDir ? undoRunId : null, reason: null };
  });
}

const UNDO_RECORD_FILE = "undo.json";

/** What it takes to reverse one refresh: hashes of what it wrote, and the baselines it advanced. */
interface LivingUndoRecord {
  replaced: Record<string, string>;
  added: Record<string, string>;
  baselines: BaselineSnapshot;
  /** The commit the update advanced its artboards to. */
  targetCommit: string;
}

async function writeUndoBackup(input: {
  storageRoot: string;
  slug: string;
  targetCommit: string;
  runId: string;
  paseoHome: string;
  files: ReadonlyMap<string, Buffer>;
  record: LivingUndoRecord;
}): Promise<string> {
  const dir = await resolveCandidateDir(input.storageRoot, input.slug, input.targetCommit, input.paseoHome, `undo${input.runId}`);
  for (const [file, bytes] of input.files) await writeFile(path.join(dir, file), bytes);
  await writeFile(path.join(dir, UNDO_RECORD_FILE), JSON.stringify(input.record));
  return dir;
}

function materializeNonScopedBaselines(manifest: Manifest, snapshot: BaselineSnapshot): Manifest {
  if (!manifest.living || manifest.living.reflectedCommit === snapshot.designReflectedCommit) {
    return manifest;
  }
  const scopedSet = new Set(Object.keys(snapshot.artboards));
  const materializedArtboards: NonNullable<LivingScopes["artboards"]> = {
    ...(manifest.livingScopes?.artboards ?? {}),
  };
  for (const board of manifest.artboards) {
    if (scopedSet.has(board.id)) continue;
    const existingEntry = materializedArtboards[board.id];
    if (!existingEntry || !("reflectedCommit" in existingEntry)) {
      materializedArtboards[board.id] = {
        ...(existingEntry ?? {}),
        reflectedCommit: baselineOf(manifest, board.id),
      };
    }
  }
  return {
    ...manifest,
    livingScopes: {
      version: 1,
      ...(manifest.livingScopes?.sharedWatchPaths
        ? { sharedWatchPaths: manifest.livingScopes.sharedWatchPaths }
        : {}),
      ...(manifest.livingScopes?.ignorePaths ? { ignorePaths: manifest.livingScopes.ignorePaths } : {}),
      artboards: materializedArtboards,
    },
  };
}

/** Puts back the artboards the last refresh replaced. Refuses once any of them was edited again. */
export async function undoLivingRefresh(input: {
  storageRoot: string;
  workspaceRoot?: string | null;
  workspaceId?: string | null;
  slug: string;
  runId: string;
  paseoHome?: string;
  now?: () => number;
}): Promise<void> {
  const now = input.now ?? Date.now;
  const paseoHome = input.paseoHome ?? resolvePaseoHome();
  const meta: store.CanvasMetaUpdate = { workspaceId: input.workspaceId, workspaceRoot: input.workspaceRoot };
  await store.withDesignLock(input.storageRoot, input.slug, async () => {
    const canvas = await store.readCanvasFileStrict(input.storageRoot);
    const state = canvas?.livingState?.[input.slug];
    if (!state?.undo || state.undo.runId !== input.runId || state.candidateDir) {
      throw new Error("This update can no longer be undone.");
    }
    const { dir } = state.undo;
    const record = JSON.parse(await readFile(path.join(dir, UNDO_RECORD_FILE), "utf8")) as LivingUndoRecord;
    const read = await store.readManifest(input.storageRoot, input.slug);
    if (!read.manifest?.living) throw new Error(read.error ?? "Living Design is no longer enabled on this design.");
    const live = await captureDesignSnapshot(input.storageRoot, input.slug);
    for (const [file, hash] of Object.entries(record.replaced)) {
      if (hashOf(live.files.get(file)) !== hash) {
        throw new Error("The updated artboards were edited since, so the update was kept.");
      }
    }
    if (Object.keys(record.baselines.artboards).some((id) => baselineOf(read.manifest!, id) !== record.targetCommit)) {
      throw new Error("The updated artboards were compared with newer code since, so the update was kept.");
    }

    const files = new Map(live.files);
    for (const file of Object.keys(record.replaced)) files.set(file, await readFile(path.join(dir, file)));
    const texts = [...files].filter(([file]) => /\.(html|css)$/.test(file)).map(([, bytes]) => bytes.toString("utf8"));
    for (const [file, hash] of Object.entries(record.added)) {
      if (hashOf(files.get(file)) === hash && !texts.some((text) => text.includes(file))) files.delete(file);
    }
    const manifest = withBaselines(materializeNonScopedBaselines(read.manifest, record.baselines), record.baselines);
    files.set(MANIFEST_FILE, Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, "utf8"));

    await installBundleAtomically(input.storageRoot, input.slug, files, {
      mode: "replace-existing",
      expectedExistingDigest: live.contentDigest,
      allowOverwriteShared: false,
      verifyBackupBeforeCommit: async (backupDir) => {
        if (firstChangedFile(live.files, await readMovedOutDesign(backupDir))) {
          throw new Error("The design was edited just now, so the update was kept. Try again.");
        }
      },
      afterSwap: () =>
        persistLivingState(input.storageRoot, input.slug, { ...state, status: "stale", undo: null, updatedAt: now() }, meta),
      meta,
    });
    await safeRemoveCandidateDir(dir, paseoHome);
  });
}

/**
 * Discards a parked candidate staging directory safely inside the per-design exclusive lock without
 * touching the live design. With `failure`, the run counts as failed instead of as never started.
 */
export async function discardLivingCandidate(input: {
  storageRoot: string;
  workspaceRoot?: string | null;
  workspaceId?: string | null;
  slug: string;
  expectedRunId?: string | null;
  failure?: string;
  paseoHome?: string;
  now?: () => number;
}): Promise<{ status: LivingRuntimeStatus; error: string | null }> {
  const now = input.now ?? Date.now;
  const paseoHome = input.paseoHome ?? resolvePaseoHome();
  return store.withDesignLock(input.storageRoot, input.slug, async () => {
    const canvas = await store.readCanvasFileStrict(input.storageRoot).catch(() => null);
    const existing = canvas?.livingState?.[input.slug];
    if (!existing || canvas?.removed?.[input.slug]) return { status: "stale", error: null };
    if (input.expectedRunId && existing.runId !== input.expectedRunId) {
      return {
        status: existing.status,
        error: `Candidate runId (${existing.runId}) does not match expected run (${input.expectedRunId}).`,
      };
    }
    const status = input.failure ? "failed" : "stale";
    await persistLivingState(
      input.storageRoot,
      input.slug,
      {
        status,
        designId: existing?.designId ?? null,
        runId: null,
        targetCommit: existing?.targetCommit ?? null,
        startDigest: null,
        candidateDir: null,
        selectedArtboardIds: undefined,
        staleArtboardIds: existing?.staleArtboardIds,
        resolvedModel: null,
        deadlineAt: null,
        changedPaths: existing?.changedPaths ?? [],
        lastCheckedAt: now(),
        lastError: input.failure ?? null,
        backgroundAgentId: null,
        updatedAt: now(),
      },
      { workspaceId: input.workspaceId, workspaceRoot: input.workspaceRoot },
    );
    if (existing?.candidateDir) {
      await safeRemoveCandidateDir(existing.candidateDir, paseoHome);
    }
    return { status, error: null };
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
): Promise<{ defaultBranch: string | null; items: LivingCheckItem[]; originFetched: boolean }> {
  return withLivingLock(input.storageRoot, async () => {
    const runner = input.runner ?? defaultCommandRunner;
    const now = input.now ?? Date.now;
    const paseoHome = input.paseoHome ?? resolvePaseoHome();
    const meta: store.CanvasMetaUpdate = { workspaceId: input.workspaceId, workspaceRoot: input.workspaceRoot };

    const repo = await detectGitHubRepo(input.workspaceRoot, { runner }).catch(() => null);
    const defaultBranch = repo?.defaultBranch ?? (await detectDefaultBranchFromGit(input.workspaceRoot, runner));

    const slugs = input.slug ? [input.slug] : await store.listSlugs(input.storageRoot).catch(() => []);
    let originFetched = false;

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
      return { defaultBranch, items, originFetched };
    }

    for (const slug of slugs) {
      const read = await store.readManifest(input.storageRoot, slug);
      const living = read.manifest?.living;
      if (!read.manifest || !living) continue;

      let prevState = canvas?.livingState?.[slug];

      // Reconcile any standalone screenshot recapture reservation left in `"sending"` (e.g. after an ambiguous send timeout).
      if (prevState?.recaptureReservation?.phase === "sending" && prevState.recaptureReservation.agentId && input.paseo) {
        const resv = prevState.recaptureReservation;
        const resvAgentId = resv.agentId!;
        const probe = await probeAgentMessageAccepted(input.paseo, resvAgentId, [resv.messageId ?? "", resv.runId]);
        if (probe.outcome === "accepted") {
          const violation = disallowedLivingAgentReason(probe.agent, {
            requested: resv.requestedModel ?? undefined,
            workspaceId: resv.workspaceId ?? input.workspaceId ?? undefined,
            requireConcreteModel: true,
          });
          if (violation) {
            const archived = await archiveAgentConfirmed(input.paseo, resvAgentId);
            await store.withDesignLock(input.storageRoot, slug, async () => {
              const freshRead = await readCanvasFileDistinguishingMissing(input.storageRoot);
              const cur = freshRead.canvas?.livingState?.[slug];
              if (!cur?.recaptureReservation || cur.recaptureReservation.runId !== resv.runId) return;
              if (archived) {
                await tryPersistLivingState(
                  input.storageRoot,
                  slug,
                  { ...cur, recaptureReservation: null, lastError: violation, updatedAt: now() },
                  meta,
                );
                if (resv.stagingDir) await safeRemoveCandidateDir(resv.stagingDir, paseoHome);
              }
            });
          } else if (probe.terminal) {
            await store.withDesignLock(input.storageRoot, slug, async () => {
              const freshRead = await readCanvasFileDistinguishingMissing(input.storageRoot);
              const cur = freshRead.canvas?.livingState?.[slug];
              if (!cur?.recaptureReservation || cur.recaptureReservation.runId !== resv.runId) return;
              await tryPersistLivingState(
                input.storageRoot,
                slug,
                { ...cur, recaptureReservation: null, updatedAt: now() },
                meta,
              );
              if (resv.stagingDir) await safeRemoveCandidateDir(resv.stagingDir, paseoHome);
            });
          } else {
            await store.withDesignLock(input.storageRoot, slug, async () => {
              const freshRead = await readCanvasFileDistinguishingMissing(input.storageRoot);
              const cur = freshRead.canvas?.livingState?.[slug];
              if (!cur?.recaptureReservation || cur.recaptureReservation.runId !== resv.runId) return;
              await tryPersistLivingState(
                input.storageRoot,
                slug,
                {
                  ...cur,
                  recapture: {
                    agentId: resvAgentId,
                    targetCommit: resv.targetCommit,
                    targetSource: resv.targetSource ?? null,
                    targetBranch: resv.targetBranch ?? null,
                    artboardIds: [...resv.artboardIds],
                    sentAt: resv.startedAt,
                    runId: resv.runId,
                    designId: resv.designId ?? null,
                    workspaceId: resv.workspaceId ?? input.workspaceId ?? undefined,
                    requestedModel: resv.requestedModel ?? null,
                    resolvedModel: resv.resolvedModel ?? null,
                    stagingDir: resv.stagingDir ?? undefined,
                    isolated: true,
                    startFiles: resv.startFiles,
                    startTracking: resv.startTracking,
                  },
                  recaptureReservation: null,
                  updatedAt: now(),
                },
                meta,
              );
            });
          }
          const refreshedCanvas = await readCanvasFileDistinguishingMissing(input.storageRoot);
          prevState = refreshedCanvas.canvas?.livingState?.[slug];
        } else if (probe.outcome === "not_accepted" && probe.terminal) {
          await store.withDesignLock(input.storageRoot, slug, async () => {
            const freshRead = await readCanvasFileDistinguishingMissing(input.storageRoot);
            const cur = freshRead.canvas?.livingState?.[slug];
            if (!cur?.recaptureReservation || cur.recaptureReservation.runId !== resv.runId) return;
            await tryPersistLivingState(
              input.storageRoot,
              slug,
              { ...cur, recaptureReservation: null, updatedAt: now() },
              meta,
            );
            if (resv.stagingDir) await safeRemoveCandidateDir(resv.stagingDir, paseoHome);
          });
          const refreshedCanvas = await readCanvasFileDistinguishingMissing(input.storageRoot);
          prevState = refreshedCanvas.canvas?.livingState?.[slug];
        }
      }

      const targetBranch = prevState?.targetBranch ?? (living.sourceRef?.trim() || defaultBranch);
      const preferredSource = prevState?.targetSource ?? (targetBranch ? "origin" : null);
      const initialTarget = await resolveLivingTarget({
        workspaceRoot: input.workspaceRoot,
        sourceBranch: targetBranch,
        preferredSource,
        fetchOrigin: Boolean(input.fetchOrigin),
        runner,
      });
      if (initialTarget.originFetched) originFetched = true;
      let originTargetSha = initialTarget.targetCommit;

      // Distinguish running / exited / failed / unknown background agent state; default to unknown for running candidates
      // so settlement ONLY proceeds once a clean exit is explicitly confirmed for the tracked backgroundAgentId.
      const isIncrementalCandidate = Boolean(prevState?.selectedArtboardIds?.length);
      const deadlineExceeded = Boolean(
        prevState?.status === "running" && prevState.deadlineAt && now() > prevState.deadlineAt,
      );
      let bgAgentState: "running" | "exited" | "failed" | "unknown" =
        prevState?.status === "running"
          ? prevState.dispatchPhase === "creating" && !prevState.backgroundAgentId
            ? "running"
            : "unknown"
          : "exited";
      let bgFailReason: string | null = null;

      if (prevState?.status === "running" && prevState.backgroundAgentId && input.paseo) {
        const refreshed = await input.paseo.agents.ref(prevState.backgroundAgentId).refresh().catch(() => null);
        const agentStatus = refreshed?.agent?.status;
        const policyViolation = refreshed?.agent
          ? disallowedLivingAgentReason(refreshed.agent as LivingAgentSnapshot, {
              requested: prevState.requestedModel ?? undefined,
              workspaceId: prevState.workspaceId ?? input.workspaceId ?? undefined,
              requireConcreteModel: true,
            })
          : null;

        let cachedHasMatchingMarker: boolean | null = null;
        const checkMatchingMarker = async (): Promise<boolean> => {
          if (cachedHasMatchingMarker !== null) return cachedHasMatchingMarker;
          const markerReady = prevState.candidateDir
            ? await readCandidateReadyMarker(prevState.candidateDir).catch(() => null)
            : null;
          cachedHasMatchingMarker = Boolean(
            markerReady &&
              markerReady.targetCommit === prevState.targetCommit &&
              (!prevState.runId || !markerReady.runId || markerReady.runId === prevState.runId),
          );
          return cachedHasMatchingMarker;
        };
        const isWithinPickupGrace = (): boolean => {
          const archived = Boolean((refreshed?.agent as LivingAgentSnapshot | null | undefined)?.archivedAt);
          if (archived || agentStatus !== "idle") return false;
          const pickupSince = prevState.sentAt ?? prevState.updatedAt;
          if (typeof pickupSince !== "number") return false;
          const elapsed = now() - pickupSince;
          return elapsed >= 0 && elapsed < LIVING_REFRESH_PICKUP_MS;
        };

        if (policyViolation) {
          bgAgentState = "failed";
          bgFailReason = policyViolation;
        } else if (prevState.dispatchPhase === "sending") {
          const hasMatchingMarker = await checkMatchingMarker();
          if (isAgentTurnActiveOrQueued(refreshed?.agent as LivingAgentSnapshot | null | undefined)) {
            bgAgentState = "running";
            // Promote dispatchPhase to "sent" now that host confirmed turn activity.
            await store.withDesignLock(input.storageRoot, slug, async () => {
              const liveRead = await readCanvasFileDistinguishingMissing(input.storageRoot);
              const cur = liveRead.canvas?.livingState?.[slug];
              if (!cur || cur.status !== "running" || cur.runId !== prevState?.runId || cur.dispatchPhase !== "sending") {
                return;
              }
              await tryPersistLivingState(
                input.storageRoot,
                slug,
                { ...cur, dispatchPhase: "sent", sentAt: cur.sentAt ?? now(), lastError: null, updatedAt: now() },
                meta,
              );
            });
          } else if (hasMatchingMarker) {
            bgAgentState = "exited";
          } else if (
            (typeof agentStatus === "string" && FAILED_AGENT_STATUSES.has(agentStatus)) ||
            Boolean((refreshed?.agent as LivingAgentSnapshot | null | undefined)?.archivedAt)
          ) {
            bgAgentState = "failed";
            bgFailReason = `Background Living refresh agent exited with status "${agentStatus ?? "archived"}".`;
          } else if (agentStatus === "idle") {
            if (prevState.lastError) {
              // startLivingRefresh already persisted an ambiguous send timeout; probe acceptance safely.
              const probe = await probeAgentMessageAccepted(input.paseo, prevState.backgroundAgentId, [
                prevState.dispatchMessageId ?? "",
                prevState.runId ?? "",
              ]);
              if (probe.outcome === "accepted") {
                bgAgentState = isWithinPickupGrace() ? "running" : "exited";
              } else if (probe.outcome === "not_accepted") {
                const confirmedDead = probe.terminal || (await archiveAgentConfirmed(input.paseo, prevState.backgroundAgentId));
                if (confirmedDead) {
                  bgAgentState = "failed";
                  bgFailReason = prevState.lastError;
                } else {
                  bgAgentState = "running";
                }
              } else {
                bgAgentState = "running";
              }
            } else {
              // Active in-flight dispatch between create() and send() — never fail an idle agent pre-send.
              bgAgentState = "running";
            }
          } else {
            bgAgentState = "unknown";
          }
        } else if (isAgentTurnActiveOrQueued(refreshed?.agent as LivingAgentSnapshot | null | undefined)) {
          bgAgentState = "running";
        } else if (typeof agentStatus === "string" && SUCCESS_AGENT_STATUSES.has(agentStatus)) {
          if (agentStatus === "idle" && !(await checkMatchingMarker()) && isWithinPickupGrace()) {
            bgAgentState = "running";
          } else {
            bgAgentState = "exited";
          }
        } else if (typeof agentStatus === "string" && FAILED_AGENT_STATUSES.has(agentStatus)) {
          bgAgentState = "failed";
          bgFailReason = `Background Living refresh agent exited with status "${agentStatus}".`;
        } else {
          bgAgentState = "unknown";
        }

        // Re-resolve target ref after awaiting agent status so advances during refresh are observed before settling (H4).
        const freshTarget = await resolveLivingTarget({
          workspaceRoot: input.workspaceRoot,
          sourceBranch: targetBranch,
          preferredSource,
          fetchOrigin: false,
          runner,
        });
        originTargetSha = freshTarget.targetCommit;
      }

      // Work that finished while nobody was looking still counts, however late it is noticed.
      if (deadlineExceeded && bgAgentState !== "exited" && bgAgentState !== "failed") {
        bgAgentState = "failed";
        bgFailReason = "Background Living refresh timed out before completion.";
      }

      const failRun = async (failErr: string): Promise<void> => {
        if (!prevState) return;
        await store.withDesignLock(input.storageRoot, slug, async () => {
          const liveRead = await readCanvasFileDistinguishingMissing(input.storageRoot);
          const cur = liveRead.canvas?.livingState?.[slug];
          if (!cur || cur.status !== "running" || cur.runId !== prevState.runId) return;
          await tryPersistLivingState(
            input.storageRoot,
            slug,
            {
              ...cur,
              status: "failed",
              runId: null,
              candidateDir: null,
              lastCheckedAt: now(),
              lastError: failErr,
              backgroundAgentId: null,
              updatedAt: now(),
            },
            meta,
          );
          if (cur.candidateDir) await safeRemoveCandidateDir(cur.candidateDir, paseoHome);
        });
        items.push({
          slug,
          status: "failed",
          reflectedCommit: living.reflectedCommit,
          targetCommit: originTargetSha ?? prevState.targetCommit ?? null,
          changedPaths: prevState.changedPaths ?? [],
          dirtyPaths: [],
          candidateReady: false,
          error: failErr,
        });
      };

      if (prevState?.status === "running" && bgAgentState === "failed") {
        await failRun(bgFailReason ?? "Background Living refresh failed.");
        continue;
      }

      // Never auto-install on canvas open/check (C2): a cleanly exited running candidate is ONLY parked as
      // `candidate_ready` awaiting explicit user Apply/Discard (and legacy candidates missing selectedArtboardIds
      // are never auto-installed or promoted).
      const candidateMatchesOrigin = await leadsToTarget(
        runner,
        input.workspaceRoot,
        prevState?.targetCommit,
        originTargetSha,
      );
      const canSettleStatus =
        prevState?.status === "candidate_ready" ||
        (prevState?.status === "running" && Boolean(prevState.runId) && Boolean(prevState.backgroundAgentId) && bgAgentState === "exited");
      if (prevState?.candidateDir && candidateMatchesOrigin && canSettleStatus && isIncrementalCandidate) {
        const candidateFiles = await readCandidateDirectoryFiles(prevState.candidateDir, {
          expectedTargetCommit: prevState.targetCommit!,
        }).catch(() => null);
        if (candidateFiles) {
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
                  commitMode: liveState.commitMode ?? "disk_fallback",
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
              staleArtboardIds: prevState.staleArtboardIds,
              totalArtboards: read.manifest.artboards.length,
              runId: prevState.runId ?? null,
              error: parkResult.error,
            });
            continue;
          }
        }
        if (prevState.status === "running") {
          await failRun("The refresh finished without a usable result.");
          continue;
        }
      }

      // Compute per-artboard impact (zero-LLM, noise-filtered, multi-baseline, `--name-status -z`) plus local worktree state.
      const impact = await analyzeLivingImpact({
        storageRoot: input.storageRoot,
        workspaceRoot: input.workspaceRoot,
        slug,
        config: input.config,
        fetchOrigin: false,
        paseo: input.paseo,
        paseoHome,
        runner,
        now,
      });
      const staleArtboardIds = impact.artboards.filter((b) => b.status === "stale").map((b) => b.artboardId);
      const impactChangedPaths = [
        ...new Set(impact.artboards.flatMap((b) => [...b.uiChangedPaths, ...b.sharedChangedPaths])),
      ].sort();
      const impactDirtyPaths = [...new Set(impact.artboards.flatMap((b) => b.dirtyPaths))].sort();
      // Preserve active running state ONLY when it belongs to the current designId (also when agent exit is unconfirmed or origin ref is temporarily unavailable).
      const prevMatchesDesign = !read.manifest.designId || !prevState?.designId || prevState.designId === read.manifest.designId;
      const stillRunningSameTarget =
        prevMatchesDesign &&
        prevState?.status === "running" &&
        !deadlineExceeded &&
        (bgAgentState === "running" ||
          (now() - prevState.updatedAt < STALE_RUNNING_MS && bgAgentState !== "exited" && bgAgentState !== "failed") ||
          (originTargetSha === null && Boolean(prevState.candidateDir))) &&
        (originTargetSha === null || candidateMatchesOrigin);
      if (stillRunningSameTarget && prevState) {
        items.push({
          slug,
          status: "running",
          reflectedCommit: living.reflectedCommit,
          targetCommit: prevState.targetCommit ?? originTargetSha,
          changedPaths: impactChangedPaths.length > 0 ? impactChangedPaths : (prevState.changedPaths ?? []),
          dirtyPaths: impactDirtyPaths,
          candidateReady: false,
          staleArtboardIds,
          totalArtboards: impact.totalArtboardCount,
          runId: prevState.runId ?? null,
          error: null,
        });
        continue;
      }

      // Preserve parked blocked/ready candidate awaiting explicit user review on the same targetCommit
      // (or while origin ref is temporarily unavailable).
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
            targetCommit: prevState.targetCommit ?? originTargetSha,
            changedPaths: impactChangedPaths.length > 0 ? impactChangedPaths : (prevState.changedPaths ?? []),
            dirtyPaths: impactDirtyPaths,
            candidateReady: ready,
            staleArtboardIds,
            totalArtboards: impact.totalArtboardCount,
            runId: prevState.runId ?? null,
            error: prevState.lastError ?? null,
          });
          continue;
        }
      }

      const reportedStatus: LivingRuntimeStatus =
        staleArtboardIds.length > 0
          ? "stale"
          : impact.artboards.some((b) => b.status === "unknown")
            ? "unknown"
            : impactDirtyPaths.length > 0 && !originTargetSha
              ? "stale"
              : "fresh";
      const reportedError: string | null = impact.error;
      const combinedChanged = impactChangedPaths;
      const reportedTarget = originTargetSha ?? impact.targetCommit;
      const reportedReflectedCommit = living.reflectedCommit;
      const reportedCandidateReady = false;

      // Re-verify live manifest and livingState under the per-design lock before persisting check state.
      // checkLivingDesigns NEVER spawns background LLM agents (zero-LLM on open; user explicitly starts refresh).
      const decision = await store.withDesignLock(input.storageRoot, slug, async () => {
        const freshManifestRead = await store.readManifest(input.storageRoot, slug);
        const freshLiving = freshManifestRead.manifest?.living;
        const freshCanvasRead = await readCanvasFileDistinguishingMissing(input.storageRoot);
        if (freshCanvasRead.unreadable) {
          return {
            slug,
            status: "blocked_by_unreadable_state" as LivingRuntimeStatus,
            reflectedCommit: freshLiving?.reflectedCommit ?? living.reflectedCommit,
            targetCommit: reportedTarget,
            changedPaths: combinedChanged,
            dirtyPaths: impactDirtyPaths,
            candidateReady: false,
            staleArtboardIds,
            totalArtboards: impact.totalArtboardCount,
            runId: null,
            error: "Canvas metadata is unreadable or corrupt.",
          };
        }
        const liveState = freshCanvasRead.canvas?.livingState?.[slug];
        const manifestChanged =
          !freshManifestRead.manifest ||
          freshManifestRead.manifest.designId !== read.manifest!.designId ||
          JSON.stringify(freshLiving ?? null) !== JSON.stringify(living);
        const stateChanged =
          liveState?.status !== prevState?.status ||
          liveState?.runId !== prevState?.runId ||
          liveState?.backgroundAgentId !== prevState?.backgroundAgentId ||
          liveState?.candidateDir !== prevState?.candidateDir;
        if (manifestChanged || stateChanged) {
          const liveReflected = freshLiving?.reflectedCommit ?? living.reflectedCommit;
          const becameFresh = Boolean(liveReflected && originTargetSha && liveReflected === originTargetSha && staleArtboardIds.length === 0);
          const ready =
            !becameFresh && liveState ? await isLivingCandidateReady(liveState, slug, input.storageRoot) : false;
          return {
            slug,
            status: becameFresh ? ("fresh" as LivingRuntimeStatus) : (liveState?.status ?? reportedStatus),
            reflectedCommit: liveReflected,
            targetCommit: liveState?.targetCommit ?? reportedTarget,
            changedPaths: becameFresh ? [] : (liveState?.changedPaths ?? combinedChanged),
            dirtyPaths: impactDirtyPaths,
            candidateReady: ready,
            staleArtboardIds: becameFresh ? [] : staleArtboardIds,
            totalArtboards: impact.totalArtboardCount,
            runId: liveState?.runId ?? null,
            error: becameFresh ? null : (liveState?.lastError ?? null),
          };
        }

        const liveMatchesDesign =
          !read.manifest!.designId || !liveState?.designId || liveState.designId === read.manifest!.designId;
        // A failed update stays visible until there is something newer to say.
        if (
          liveMatchesDesign &&
          liveState?.status === "failed" &&
          (originTargetSha === null || (liveState.targetCommit === originTargetSha && reportedStatus !== "fresh"))
        ) {
          return {
            slug,
            status: "failed" as LivingRuntimeStatus,
            reflectedCommit: living.reflectedCommit,
            targetCommit: liveState.targetCommit ?? null,
            changedPaths: combinedChanged,
            dirtyPaths: impactDirtyPaths,
            candidateReady: false,
            staleArtboardIds,
            totalArtboards: impact.totalArtboardCount,
            runId: null,
            error: liveState.lastError ?? null,
          };
        }

        if (reportedStatus === "stale" || reportedStatus === "fresh" || reportedStatus === "unknown") {
          const supersededOldCandidate = Boolean(
            liveState?.candidateDir && originTargetSha && liveState.targetCommit && !candidateMatchesOrigin,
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
              staleArtboardIds,
              changedPaths: combinedChanged,
              lastCheckedAt: now(),
              lastError: nextError,
              backgroundAgentId: null,
              updatedAt: now(),
            },
            meta,
          );
          if (persisted) {
            return {
              slug,
              status: nextStatus,
              reflectedCommit: living.reflectedCommit,
              targetCommit: nextTarget,
              changedPaths: combinedChanged,
              dirtyPaths: impactDirtyPaths,
              candidateReady: false,
              staleArtboardIds,
              totalArtboards: impact.totalArtboardCount,
              runId: null,
              error: nextError,
            };
          }
          const ready = liveState ? await isLivingCandidateReady(liveState, slug, input.storageRoot) : false;
          return {
            slug,
            status: liveState?.status ?? reportedStatus,
            reflectedCommit: living.reflectedCommit,
            targetCommit: liveState?.targetCommit ?? reportedTarget,
            changedPaths: combinedChanged,
            dirtyPaths: impactDirtyPaths,
            candidateReady: ready,
            staleArtboardIds,
            totalArtboards: impact.totalArtboardCount,
            runId: liveState?.runId ?? null,
            error: "Could not persist updated Living Design state.",
          };
        }

        return {
          slug,
          status: reportedStatus,
          reflectedCommit: reportedReflectedCommit,
          targetCommit: reportedTarget,
          changedPaths: combinedChanged,
          dirtyPaths: impactDirtyPaths,
          candidateReady: reportedCandidateReady,
          staleArtboardIds,
          totalArtboards: impact.totalArtboardCount,
          runId: null,
          error: reportedError,
        };
      });

      items.push(decision);
    }

    return { defaultBranch, items, originFetched };
  });
}

// ---- Incremental HTML refresh and alignment ---------

interface LocalAuthConfirmAnchors {
  authorizeLocal?: boolean;
  expectedDesignId?: string | null;
  expectedLivingConfigHash?: string;
  expectedTargetCommit?: string;
  expectedLiveDigest?: string;
}

/**
 * Verifies host-local Living execution authorization AND confirmation anchors inside `withDesignLock` (H2).
 * - Whenever ANY `expected*` anchor is passed (even if another window already authorized the design),
 *   verifies ALL supplied anchors against live manifest, live digest, and freshly resolved targetCommit.
 * - For first-time authorization (`authorizeLocal: true` when unauthorized), REQUIRES all four anchors
 *   (`expectedDesignId`, `expectedLivingConfigHash`, `expectedTargetCommit`, `expectedLiveDigest`).
 */
export async function ensureLocalLivingAuthLocked(input: {
  storageRoot: string;
  slug: string;
  manifest: Manifest;
  canvas: CanvasFile | null;
  repositoryId: string | null;
  repoNodeId: string | null;
  targetCommit: string | null;
  liveDigest: string;
  anchors: LocalAuthConfirmAnchors;
  meta: store.CanvasMetaUpdate;
  now: () => number;
}): Promise<void> {
  const liveDesignId = input.manifest.designId ?? null;
  const liveConfigHash = store.computeLivingConfigHash(input.manifest.living!, input.manifest.livingScopes);

  const check = evaluateLivingExecutionAuth({
    canvas: input.canvas,
    slug: input.slug,
    manifest: input.manifest,
    repositoryId: input.repositoryId,
    repoNodeId: input.repoNodeId,
  });

  if (!check.authorized && !input.anchors.authorizeLocal) {
    throw new Error(
      check.reason ??
        "This design requires explicit local confirmation on this host before running Living Design models.",
    );
  }

  // First-time local authorization MUST bind all four snapshot anchors (H2).
  if (!check.authorized && input.anchors.authorizeLocal) {
    if (
      input.anchors.expectedDesignId === undefined ||
      !input.anchors.expectedLivingConfigHash ||
      !input.anchors.expectedTargetCommit ||
      !input.anchors.expectedLiveDigest
    ) {
      throw new Error(
        "Local Living Design confirmation requires all four preview anchors (designId, livingConfigHash, targetCommit, liveDigest). Refresh preview and confirm again.",
      );
    }
  }

  // Always verify supplied anchors even when another window already granted authorization (H2).
  if (input.anchors.expectedDesignId !== undefined && input.anchors.expectedDesignId !== liveDesignId) {
    throw new Error(
      `Design identity changed before confirmation (expected ${input.anchors.expectedDesignId ?? "none"}, found ${liveDesignId ?? "none"}). Refresh preview and confirm again.`,
    );
  }
  if (input.anchors.expectedLivingConfigHash && input.anchors.expectedLivingConfigHash !== liveConfigHash) {
    throw new Error("Living Design configuration changed before confirmation. Refresh preview and confirm again.");
  }
  if (input.anchors.expectedTargetCommit && input.anchors.expectedTargetCommit !== input.targetCommit) {
    throw new Error("Target commit changed before confirmation. Refresh preview and confirm again.");
  }
  if (input.anchors.expectedLiveDigest && input.anchors.expectedLiveDigest !== input.liveDigest) {
    throw new Error("Design files changed locally before confirmation. Refresh preview and confirm again.");
  }

  if (!check.authorized) {
    await store.recordLivingAuth(
      input.storageRoot,
      input.slug,
      {
        authorized: true,
        repositoryId: input.repositoryId,
        repoNodeId: input.repoNodeId,
        designId: liveDesignId,
        livingConfigHash: liveConfigHash,
        authorizedAt: input.now(),
        source: "local_confirm",
      },
      input.meta,
    );
  }
}

/**
 * Starts a user-requested incremental Living Design refresh strictly for selected HTML artboards.
 * - Rejects screenshot-backed artboards, open comments, unresolved sync conflicts, and unauthorized remote pulls.
 * - Uses `resolveLivingModelConfig` (default `smart-router/mechanical`, strictly blocking `design`/Opus).
 * - Pre-copies verified live snapshot into `candidateDir` and enforces single-flight concurrency per design.
 */
export async function startLivingRefresh(input: {
  storageRoot: string;
  workspaceRoot: string;
  workspaceId: string;
  slug: string;
  artboardIds: string[];
  config: DesignCanvasConfig;
  getConfig?: () => DesignCanvasConfig;
  preResolvedModel?: ResolvedLivingModel;
  authorizeLocal?: boolean;
  expectedDesignId?: string | null;
  expectedLivingConfigHash?: string;
  expectedTargetCommit?: string;
  expectedLiveDigest?: string;
  paseo: PaseoApi;
  paseoHome?: string;
  runner?: CommandRunner;
  now?: () => number;
}): Promise<{
  slug: string;
  status: LivingRuntimeStatus;
  runId: string | null;
  targetCommit: string | null;
  selectedArtboardIds: string[];
  resolvedModel: string | null;
  error: string | null;
}> {
  const activeConfig = () => input.getConfig?.() ?? input.config;
  if (!activeConfig().livingCatchupEnabled) {
    throw new Error("Living Design is disabled in Design Canvas settings.");
  }
  const selectedIds = [...new Set(input.artboardIds)];
  if (selectedIds.length === 0) {
    throw new Error("Select at least one HTML artboard to refresh.");
  }

  const now = input.now ?? Date.now;
  const runner = input.runner ?? defaultCommandRunner;
  const paseoHome = input.paseoHome ?? resolvePaseoHome();
  const meta: store.CanvasMetaUpdate = { workspaceId: input.workspaceId, workspaceRoot: input.workspaceRoot };

  // Validate model policy BEFORE taking reservations.
  const model = input.preResolvedModel ?? (await resolveLivingModelConfig(input.paseo, activeConfig()));
  const impact = await analyzeLivingImpact({
    storageRoot: input.storageRoot,
    workspaceRoot: input.workspaceRoot,
    workspaceId: input.workspaceId,
    slug: input.slug,
    config: activeConfig(),
    fetchOrigin: false,
    paseo: input.paseo,
    paseoHome,
    runner,
    now,
  });
  if (!impact.hasLiving || !impact.targetCommit) {
    throw new Error(`Design "${input.slug}" has no valid Living target commit to refresh against.`);
  }

  const impactById = new Map(impact.artboards.map((b) => [b.artboardId, b]));
  for (const boardId of selectedIds) {
    const b = impactById.get(boardId);
    if (!b) throw new Error(`Artboard "${boardId}" does not exist in design "${input.slug}".`);
    if (b.kind === "screenshot") {
      throw new Error(
        `Artboard "${b.title}" (${boardId}) is screenshot-backed and cannot be refreshed by an HTML agent. Use Sync to launch a standalone screenshot recapture session or mark it aligned.`,
      );
    }
  }

  const repo = await detectGitHubRepo(input.workspaceRoot, { runner }).catch(() => null);
  const repoNodeId = repo ? await getBoundRepoNodeId(repo.repositoryId, paseoHome) : null;
  const targetCommit = impact.targetCommit;

  const reservation = await store.withDesignLock(input.storageRoot, input.slug, async () => {
    const manifestRead = await store.readManifest(input.storageRoot, input.slug);
    if (!manifestRead.manifest?.living) {
      throw new Error(`Design "${input.slug}" no longer has Living Design enabled.`);
    }
    const canvasRead = await readCanvasFileDistinguishingMissing(input.storageRoot);
    if (canvasRead.unreadable) {
      throw new Error("Canvas metadata is unreadable or corrupt.");
    }
    const safety = await evaluateAutoInstallSafety(input.storageRoot, input.slug, null, {
      run: { selectedArtboardIds: selectedIds },
    });
    if (!safety.safe) {
      throw new Error(safety.reason);
    }

    // Re-verify screenshot classification inside lock.
    const liveDir = path.join(input.storageRoot, input.slug);
    const manifestBoards = new Map(manifestRead.manifest.artboards.map((b) => [b.id, b]));
    for (const boardId of selectedIds) {
      const board = manifestBoards.get(boardId);
      if (!board) throw new Error(`Artboard "${boardId}" no longer exists in design.`);
      const kindRes = await classifyArtboardKind(
        liveDir,
        board.file,
        manifestRead.manifest.livingScopes?.artboards?.[boardId]?.kind,
      );
      if (kindRes.kind === "screenshot") {
        throw new Error(`Artboard "${board.title}" is screenshot-backed and cannot be refreshed with HTML.`);
      }
    }

    const lockedTarget = await resolveLivingTarget({
      workspaceRoot: input.workspaceRoot,
      sourceBranch: manifestRead.manifest.living.sourceRef?.trim() || impact.sourceBranch,
      preferredSource: impact.targetSource === "none" ? null : impact.targetSource,
      fetchOrigin: false,
      runner,
    });
    const resolvedTargetCommit = lockedTarget.targetCommit;
    if (!resolvedTargetCommit) {
      throw new Error("Target Git commit is no longer available.");
    }

    await ensureLocalLivingAuthLocked({
      storageRoot: input.storageRoot,
      slug: input.slug,
      manifest: manifestRead.manifest,
      canvas: canvasRead.canvas,
      repositoryId: repo?.repositoryId ?? null,
      repoNodeId,
      targetCommit: resolvedTargetCommit,
      liveDigest: safety.liveDigest,
      anchors: {
        authorizeLocal: input.authorizeLocal,
        expectedDesignId: input.expectedDesignId,
        expectedLivingConfigHash: input.expectedLivingConfigHash,
        expectedTargetCommit: input.expectedTargetCommit,
        expectedLiveDigest: input.expectedLiveDigest,
      },
      meta,
      now,
    });

    const curState = canvasRead.canvas?.livingState?.[input.slug];
    const sortedRequested = [...selectedIds].sort();
    const isRunningActive = Boolean(
      curState?.status === "running" &&
        curState.runId &&
        (!curState.deadlineAt || now() <= curState.deadlineAt) &&
        now() - curState.updatedAt < STALE_RUNNING_MS,
    );
    if (isRunningActive && curState) {
      const sortedCur = [...(curState.selectedArtboardIds ?? [])].sort();
      const exactSameRequest =
        curState.targetCommit === resolvedTargetCommit &&
        sortedCur.length === sortedRequested.length &&
        sortedCur.every((id, idx) => id === sortedRequested[idx]);
      if (exactSameRequest) {
        return {
          alreadyRunning: true as const,
          runId: curState.runId!,
          candidateDir: curState.candidateDir ?? "",
          targetCommit: curState.targetCommit ?? resolvedTargetCommit,
          selectedArtboardIds: curState.selectedArtboardIds ?? selectedIds,
          resolvedModel: curState.resolvedModel ?? model.provider,
          liveDigest: curState.startDigest ?? safety.liveDigest,
          manifest: manifestRead.manifest,
          liveSnap: safety.liveSnap,
        };
      }
      throw new Error(
        "Another Living refresh is already running for different artboards or a different commit. Wait for it to finish or discard it first.",
      );
    }
    if (curState && APPLYABLE_CANDIDATE_STATUSES.has(curState.status)) {
      const parkedReady = await isLivingCandidateReady(curState, input.slug, input.storageRoot).catch(() => false);
      if (parkedReady) {
        throw new Error(
          "A staged Living Design update is already waiting for review. Apply or discard it before starting a new refresh.",
        );
      }
    }

    const runId = `ref-${randomBytes(4).toString("hex")}`;
    const dispatchMessageId = buildStableMessageId("living-refresh", input.slug, [runId]);
    const requestedModel = { provider: model.provider, isRoute: model.isRoute };
    await keepSnapshot(input.storageRoot, input.slug, safety.liveSnap);
    const candidateDir = await resolveCandidateDir(input.storageRoot, input.slug, resolvedTargetCommit, paseoHome, runId);
    // Pre-copy verified live snapshot into candidateDir so untouched files stay byte-identical.
    for (const [relPath, bytes] of safety.liveSnap.files.entries()) {
      if (relPath.startsWith(".shared/")) continue;
      const dest = path.join(candidateDir, relPath);
      await mkdir(path.dirname(dest), { recursive: true });
      await writeFile(dest, bytes);
    }

    const deadlineAt = now() + REFRESH_DEADLINE_MS;
    const allChanged = [
      ...new Set(selectedIds.flatMap((id) => [...(impactById.get(id)?.uiChangedPaths ?? []), ...(impactById.get(id)?.sharedChangedPaths ?? [])])),
    ];
    await persistLivingState(
      input.storageRoot,
      input.slug,
      {
        status: "running",
        designId: manifestRead.manifest.designId ?? null,
        runId,
        workspaceId: input.workspaceId,
        targetCommit: resolvedTargetCommit,
        targetSource: lockedTarget.targetSource === "none" ? null : lockedTarget.targetSource,
        targetBranch: manifestRead.manifest.living.sourceRef?.trim() || impact.sourceBranch,
        startDigest: safety.liveDigest,
        candidateDir,
        selectedArtboardIds: selectedIds,
        staleArtboardIds: impact.artboards.filter((b) => b.status === "stale").map((b) => b.artboardId),
        requestedModel,
        resolvedModel: model.provider,
        dispatchPhase: "creating",
        sentAt: null,
        dispatchMessageId,
        deadlineAt,
        changedPaths: allChanged,
        lastCheckedAt: now(),
        lastError: null,
        backgroundAgentId: null,
        applyWhenReady: true,
        startFiles: Object.fromEntries([...safety.liveSnap.files].map(([file, bytes]) => [file, hashOf(bytes)!])),
        startTracking: {
          sourceRef: manifestRead.manifest.living.sourceRef?.trim() || null,
          baselines: Object.fromEntries(selectedIds.map((id) => [id, baselineOf(manifestRead.manifest!, id)])),
        },
        updatedAt: now(),
      },
      meta,
    );

    return {
      alreadyRunning: false as const,
      runId,
      dispatchMessageId,
      candidateDir,
      targetCommit: resolvedTargetCommit,
      selectedArtboardIds: selectedIds,
      resolvedModel: model.provider,
      liveDigest: safety.liveDigest,
      manifest: manifestRead.manifest,
      liveSnap: safety.liveSnap,
    };
  });

  if (reservation.alreadyRunning) {
    return {
      slug: input.slug,
      status: "running",
      runId: reservation.runId,
      targetCommit: reservation.targetCommit,
      selectedArtboardIds: reservation.selectedArtboardIds,
      resolvedModel: reservation.resolvedModel,
      error: null,
    };
  }

  const boardLines = selectedIds.map((id) => {
    const b = impactById.get(id)!;
    const head = `- ${b.artboardId} ("${b.title}") -> file: ${b.file}`;
    if (b.status === "unknown") {
      const paths = [...b.watchPaths, ...b.sharedWatchPaths].join(", ");
      return `${head} | no usable baseline: compare it with the code at ${targetCommit.slice(0, 7)} under: ${paths}`;
    }
    const files = [...b.uiChangedPaths, ...b.sharedChangedPaths].slice(0, 20).join(", ");
    return `${head} | baseline: ${b.reflectedCommit!.slice(0, 7)} -> ${targetCommit.slice(0, 7)} | changed code: ${files}`;
  });
  const designPath = path.join(input.storageRoot, input.slug);
  const prompt = [
    `Incremental Living Design refresh for "${reservation.manifest.title}" (${input.slug}).`,
    `Target commit: ${targetCommit} (branch: ${impact.sourceBranch ?? "main"}).`,
    `ONLY update the following selected HTML artboard(s):`,
    ...boardLines,
    ``,
    `The staging directory ALREADY contains a complete copy of the current design:`,
    `  ${reservation.candidateDir}/`,
    ``,
    `STRICT RULES:`,
    `1. NEVER modify ${designPath}/ or any repository files directly.`,
    `2. ONLY edit the selected artboard HTML file(s) inside ${reservation.candidateDir}/ (${selectedIds.map((id) => impactById.get(id)!.file).join(", ")}).`,
    `3. DO NOT modify any unselected artboard HTML files, styles.css, design.json, comments.json, tweaks.json, or tweaks.css — the installer rejects changes to files outside selected artboards! Put artboard-specific CSS adjustments inline inside each selected HTML file's <style> block.`,
    `4. Preserve existing data-dc-id attributes and keep pages 100% offline/self-contained with zero external URLs.`,
    `5. Read exact git diffs between each artboard's baseline commit and ${targetCommit} in ${input.workspaceRoot} (do not rely on dirty working-tree edits).`,
    `6. As your FINAL step after finishing the selected HTML edits, call the \`design_commit_refresh\` tool (passing \`unchangedArtboards: {"<id>":"<reason>"}\` for any selected artboard that needed zero HTML change after reading the diff). Only if \`design_commit_refresh\` is unavailable, fall back to writing ${path.join(reservation.candidateDir, CANDIDATE_READY_MARKER)} with JSON:`,
    `   {"targetCommit":"${targetCommit}","runId":"${reservation.runId}","selectedArtboardIds":${JSON.stringify(selectedIds)},"completedAt":${now()}}`,
  ].join("\n");

  try {
    const spawned = await spawnVerifiedLivingAgent({
      paseo: input.paseo,
      workspaceId: input.workspaceId,
      model,
      idempotencyKey: reservation.runId,
      title: `Living refresh: ${reservation.manifest.title}`,
      labels: { [LIVING_REFRESH_LABEL]: "true" },
      autoArchive: true,
      prompt,
      messageId: reservation.dispatchMessageId,
      getConfig: activeConfig,
      onAgentVerified: async ({ agentId, resolvedModel }) => {
        await store.withDesignLock(input.storageRoot, input.slug, async () => {
          const fresh = await readCanvasFileDistinguishingMissing(input.storageRoot);
          const cur = fresh.canvas?.livingState?.[input.slug];
          if (!cur || cur.status !== "running" || cur.runId !== reservation.runId) {
            throw new Error("Living refresh reservation was superseded before dispatch.");
          }
          await persistLivingState(
            input.storageRoot,
            input.slug,
            {
              ...cur,
              backgroundAgentId: agentId,
              resolvedModel,
              dispatchPhase: "sending",
              updatedAt: now(),
            },
            meta,
          );
        });
      },
    });
    await store.withDesignLock(input.storageRoot, input.slug, async () => {
      const fresh = await readCanvasFileDistinguishingMissing(input.storageRoot);
      const cur = fresh.canvas?.livingState?.[input.slug];
      if (!cur || cur.status !== "running" || cur.runId !== reservation.runId) return;
      await persistLivingState(
        input.storageRoot,
        input.slug,
        {
          ...cur,
          backgroundAgentId: spawned.agentId,
          resolvedModel: spawned.resolvedModel,
          dispatchPhase: "sent",
          sentAt: cur.sentAt ?? now(),
          lastError: null,
          updatedAt: now(),
        },
        meta,
      );
    });
    return {
      slug: input.slug,
      status: "running",
      runId: reservation.runId,
      targetCommit,
      selectedArtboardIds: selectedIds,
      resolvedModel: spawned.resolvedModel,
      error: null,
    };
  } catch (err) {
    const msg = `Could not start incremental Living refresh: ${describe(err)}`;
    if (err instanceof LivingDispatchAmbiguousError) {
      await store
        .withDesignLock(input.storageRoot, input.slug, async () => {
          const fresh = await readCanvasFileDistinguishingMissing(input.storageRoot);
          const cur = fresh.canvas?.livingState?.[input.slug];
          if (!cur || cur.status !== "running" || cur.runId !== reservation.runId) return;
          await persistLivingState(
            input.storageRoot,
            input.slug,
            {
              ...cur,
              backgroundAgentId: err.agentId,
              resolvedModel: err.resolvedModel,
              dispatchPhase: "sending",
              lastError: msg,
              updatedAt: now(),
            },
            meta,
          );
        })
        .catch(() => {});
      return {
        slug: input.slug,
        status: "running",
        runId: reservation.runId,
        targetCommit,
        selectedArtboardIds: selectedIds,
        resolvedModel: err.resolvedModel,
        error: msg,
      };
    }
    await store
      .withDesignLock(input.storageRoot, input.slug, async () => {
        const fresh = await readCanvasFileDistinguishingMissing(input.storageRoot);
        const cur = fresh.canvas?.livingState?.[input.slug];
        if (!cur || cur.runId !== reservation.runId) return;
        await persistLivingState(
          input.storageRoot,
          input.slug,
          {
            ...cur,
            status: "failed",
            runId: null,
            candidateDir: null,
            backgroundAgentId: null,
            dispatchPhase: undefined,
            sentAt: null,
            dispatchMessageId: null,
            lastError: msg,
            updatedAt: now(),
          },
          meta,
        );
        await safeRemoveCandidateDir(reservation.candidateDir, paseoHome);
      })
      .catch(() => {});
    return {
      slug: input.slug,
      status: "failed",
      runId: null,
      targetCommit,
      selectedArtboardIds: selectedIds,
      resolvedModel: model.provider,
      error: msg,
    };
  }
}

/**
 * Advances `reflectedCommit` baseline for specific artboard(s) (or all artboards when omitted)
 * to a verified committed Git SHA, invalidating any overlapping active/parked refresh candidate.
 * Never advances a commit baseline for dirty-only uncommitted changes and preserves `livingAuth` hash.
 */
export async function markLivingAligned(input: {
  storageRoot: string;
  workspaceRoot: string;
  workspaceId?: string | null;
  slug: string;
  artboardIds?: string[];
  targetCommit?: string;
  paseoHome?: string;
  runner?: CommandRunner;
  now?: () => number;
}): Promise<{
  slug: string;
  alignedArtboardIds: string[];
  targetCommit: string;
  allAligned: boolean;
  undoSnapshot: LivingBaselineSnapshot;
}> {
  const runner = input.runner ?? defaultCommandRunner;
  const now = input.now ?? Date.now;
  const paseoHome = input.paseoHome ?? resolvePaseoHome();
  const meta: store.CanvasMetaUpdate = { workspaceId: input.workspaceId, workspaceRoot: input.workspaceRoot };

  return store.withDesignLock(input.storageRoot, input.slug, async () => {
    const read = await store.readManifest(input.storageRoot, input.slug);
    if (!read.manifest || !hasLivingTracking(read.manifest) || !read.manifest.living) {
      throw new Error(`Design "${input.slug}" does not have Living Design enabled.`);
    }
    const manifest = read.manifest;
    const living = manifest.living!;

    let resolvedCommit = input.targetCommit?.trim() ?? null;
    if (!resolvedCommit) {
      const repo = await detectGitHubRepo(input.workspaceRoot, { runner }).catch(() => null);
      const defaultBranch = repo?.defaultBranch ?? (await detectDefaultBranchFromGit(input.workspaceRoot, runner));
      const branch = living.sourceRef?.trim() || defaultBranch;
      const target = await resolveLivingTarget({
        workspaceRoot: input.workspaceRoot,
        sourceBranch: branch,
        fetchOrigin: false,
        runner,
      });
      resolvedCommit = target.targetCommit;
    }
    if (!resolvedCommit || !COMMIT_SHA_RE.test(resolvedCommit)) {
      throw new Error("Cannot mark aligned: no committed Git target SHA is available (uncommitted dirty changes cannot set a baseline commit).");
    }

    const exists = await runner.run("git", ["-C", input.workspaceRoot, "cat-file", "-e", `${resolvedCommit}^{commit}`]);
    if (exists.exitCode !== 0) {
      throw new Error(`Target commit ${resolvedCommit.slice(0, 7)} does not exist in this Git repository.`);
    }

    const validIds = new Set(manifest.artboards.map((b) => b.id));
    const targetIds = input.artboardIds?.length
      ? [...new Set(input.artboardIds)].filter((id) => validIds.has(id))
      : manifest.artboards.map((b) => b.id);
    if (targetIds.length === 0) {
      throw new Error("No valid artboard IDs provided to mark aligned.");
    }

    const preAlignSnap = await captureDesignSnapshot(input.storageRoot, input.slug).catch(() => null);
    const prevScopes = manifest.livingScopes;
    const nextArtboards: NonNullable<LivingScopes["artboards"]> = {
      ...(prevScopes?.artboards ?? {}),
    };
    for (const id of targetIds) {
      nextArtboards[id] = {
        ...(nextArtboards[id] ?? {}),
        reflectedCommit: resolvedCommit,
      };
    }

    const allAligned = manifest.artboards.every((b) => {
      const cfg = nextArtboards[b.id];
      const eff = cfg && "reflectedCommit" in cfg ? (cfg.reflectedCommit ?? null) : living.reflectedCommit;
      return eff === resolvedCommit;
    });

    const nextScopes: LivingScopes = {
      version: 1,
      ...(prevScopes?.sharedWatchPaths ? { sharedWatchPaths: prevScopes.sharedWatchPaths } : {}),
      ...(prevScopes?.ignorePaths ? { ignorePaths: prevScopes.ignorePaths } : {}),
      artboards: nextArtboards,
    };

    const nextManifest: Manifest = {
      ...manifest,
      living: {
        ...living,
        reflectedCommit: allAligned ? resolvedCommit : living.reflectedCommit,
      },
      livingScopes: nextScopes,
    };
    await store.writeManifest(input.storageRoot, input.slug, nextManifest);
    const postAlignSnap = await captureDesignSnapshot(input.storageRoot, input.slug);

    // Invalidate overlapping active/parked candidates; for NON-overlapping candidates whose baseline
    // digest matched preAlignSnap, re-anchor startDigest so aligning another artboard never falsely
    // triggers blocked_by_local_changes (M2).
    const canvasRead = await readCanvasFileDistinguishingMissing(input.storageRoot);
    const curState = canvasRead.canvas?.livingState?.[input.slug];
    const alignedSet = new Set(targetIds);
    const hasActiveCandidate = Boolean(
      curState && (curState.status === "running" || APPLYABLE_CANDIDATE_STATUSES.has(curState.status)),
    );
    const overlapsCandidate = Boolean(
      hasActiveCandidate &&
        curState &&
        (!curState.selectedArtboardIds?.length ||
          curState.selectedArtboardIds.some((id) => alignedSet.has(id))),
    );

    if (overlapsCandidate && curState) {
      const oldCand = curState.candidateDir;
      await persistLivingState(
        input.storageRoot,
        input.slug,
        {
          ...curState,
          status: "superseded",
          runId: null,
          targetCommit: resolvedCommit,
          startDigest: null,
          candidateDir: null,
          selectedArtboardIds: undefined,
          backgroundAgentId: null,
          lastCheckedAt: now(),
          lastError: `Superseded after marking ${targetIds.length} artboard(s) aligned at ${resolvedCommit.slice(0, 7)}.`,
          updatedAt: now(),
        },
        meta,
      );
      if (oldCand) await safeRemoveCandidateDir(oldCand, paseoHome);
    } else if (hasActiveCandidate && curState && preAlignSnap && curState.startDigest === preAlignSnap.contentDigest) {
      const nextStale = (curState.staleArtboardIds ?? []).filter((id) => !alignedSet.has(id));
      await persistLivingState(
        input.storageRoot,
        input.slug,
        {
          ...curState,
          startDigest: postAlignSnap.contentDigest,
          staleArtboardIds: nextStale,
          updatedAt: now(),
        },
        meta,
      );
    } else if (allAligned && curState) {
      await persistLivingState(
        input.storageRoot,
        input.slug,
        {
          ...curState,
          status: "fresh",
          targetCommit: resolvedCommit,
          changedPaths: [],
          staleArtboardIds: [],
          lastCheckedAt: now(),
          lastError: null,
          updatedAt: now(),
        },
        meta,
      );
    }

    const isPartialAlign = targetIds.length < manifest.artboards.length;
    const scopedFileHashes: Record<string, string> = {};
    if (isPartialAlign) {
      const boardById = new Map(manifest.artboards.map((b) => [b.id, b]));
      for (const id of targetIds) {
        const board = boardById.get(id);
        const digest = board ? hashOf(postAlignSnap.files.get(board.file)) : undefined;
        if (board && digest) scopedFileHashes[board.file] = digest;
      }
    }

    return {
      slug: input.slug,
      alignedArtboardIds: targetIds,
      targetCommit: resolvedCommit,
      allAligned,
      undoSnapshot: {
        ...snapshotBaselines(manifest, targetIds),
        postAlignDigest: postAlignSnap.contentDigest,
        ...(isPartialAlign
          ? {
              scopedArtboardIds: [...targetIds],
              expectedAlignedCommit: resolvedCommit,
              scopedFileHashes,
            }
          : {}),
      },
    };
  });
}

type BaselineSnapshot = Omit<LivingBaselineSnapshot, "postAlignDigest">;

/** The commit an artboard was last known to match, or null when it was never compared. */
export function baselineOf(manifest: Manifest, artboardId: string): string | null {
  const own = manifest.livingScopes?.artboards?.[artboardId];
  return (own && "reflectedCommit" in own ? own.reflectedCommit : manifest.living?.reflectedCommit) ?? null;
}

function snapshotBaselines(manifest: Manifest, artboardIds: readonly string[]): BaselineSnapshot {
  const artboards: BaselineSnapshot["artboards"] = {};
  for (const id of artboardIds) {
    const entry = manifest.livingScopes?.artboards?.[id];
    artboards[id] =
      entry && "reflectedCommit" in entry ? { present: true, reflectedCommit: entry.reflectedCommit ?? null } : { present: false };
  }
  return { designReflectedCommit: manifest.living!.reflectedCommit, artboards };
}

/** Keeps "inherits the design's baseline" apart from an explicit empty one. */
function withBaselines(manifest: Manifest, snapshot: BaselineSnapshot): Manifest {
  const prevLiving = manifest.living!;
  const prevScopes = manifest.livingScopes;
  const nextArtboards: NonNullable<LivingScopes["artboards"]> = {
    ...(prevScopes?.artboards ?? {}),
  };

  for (const [id, entry] of Object.entries(snapshot.artboards)) {
    if (!manifest.artboards.some((board) => board.id === id)) continue;
    const existing = nextArtboards[id];
    if (entry.present) {
      nextArtboards[id] = {
        ...(existing ?? {}),
        reflectedCommit: entry.reflectedCommit ?? null,
      };
    } else if (existing) {
      const { reflectedCommit: _removed, ...rest } = existing;
      if (rest.watchPaths?.length || rest.kind) {
        nextArtboards[id] = rest;
      } else {
        delete nextArtboards[id];
      }
    }
  }

  const hasScopesData =
    Boolean(prevScopes?.sharedWatchPaths?.length) ||
    Boolean(prevScopes?.ignorePaths?.length) ||
    Object.keys(nextArtboards).length > 0;
  const nextScopes: LivingScopes | undefined = hasScopesData
    ? {
        version: 1,
        ...(prevScopes?.sharedWatchPaths ? { sharedWatchPaths: prevScopes.sharedWatchPaths } : {}),
        ...(prevScopes?.ignorePaths ? { ignorePaths: prevScopes.ignorePaths } : {}),
        artboards: nextArtboards,
      }
    : undefined;

  const { livingScopes: _oldScopes, ...restManifest } = manifest;
  return {
    ...restManifest,
    living: {
      ...prevLiving,
      reflectedCommit: snapshot.designReflectedCommit,
    },
    ...(nextScopes ? { livingScopes: nextScopes } : {}),
  };
}

/**
 * Atomically restores exact pre-alignment design-level and per-artboard baselines (M1),
 * distinguishing absent/inherited artboard baselines from explicit `null` baselines,
 * and refusing to overwrite if subsequent edits changed the design digest.
 */
export async function restoreLivingBaselines(input: {
  storageRoot: string;
  workspaceRoot: string;
  workspaceId?: string | null;
  slug: string;
  snapshot: LivingBaselineSnapshot;
  now?: () => number;
}): Promise<{ slug: string; restored: boolean }> {
  const now = input.now ?? Date.now;
  const meta: store.CanvasMetaUpdate = { workspaceId: input.workspaceId, workspaceRoot: input.workspaceRoot };

  return store.withDesignLock(input.storageRoot, input.slug, async () => {
    const read = await store.readManifest(input.storageRoot, input.slug);
    if (!read.manifest || !read.manifest.living) {
      throw new Error(`Design "${input.slug}" does not have Living Design enabled.`);
    }
    const currentSnap = await captureDesignSnapshot(input.storageRoot, input.slug);
    let restoredManifest: Manifest;
    if (currentSnap.contentDigest === input.snapshot.postAlignDigest) {
      restoredManifest = withBaselines(read.manifest, input.snapshot);
    } else if (input.snapshot.scopedArtboardIds?.length && input.snapshot.expectedAlignedCommit) {
      const scopedIds = input.snapshot.scopedArtboardIds;
      const scopedSet = new Set(scopedIds);
      const boardById = new Map(read.manifest.artboards.map((b) => [b.id, b]));
      for (const id of scopedIds) {
        if (!boardById.has(id) || baselineOf(read.manifest, id) !== input.snapshot.expectedAlignedCommit) {
          throw new Error("Design changed after marking aligned; undo skipped to preserve newer edits.");
        }
      }
      for (const [file, expectedHash] of Object.entries(input.snapshot.scopedFileHashes ?? {})) {
        if (hashOf(currentSnap.files.get(file)) !== expectedHash) {
          throw new Error("Design changed after marking aligned; undo skipped to preserve newer edits.");
        }
      }
      // Preserve non-scoped artboards' current baselines before reverting design-level reflectedCommit.
      const baseManifest = materializeNonScopedBaselines(read.manifest, input.snapshot);
      restoredManifest = withBaselines(baseManifest, input.snapshot);
    } else {
      throw new Error("Design changed after marking aligned; undo skipped to preserve newer edits.");
    }
    await store.writeManifest(input.storageRoot, input.slug, restoredManifest);
    const postRestoreSnap = await captureDesignSnapshot(input.storageRoot, input.slug);

    const canvasRead = await readCanvasFileDistinguishingMissing(input.storageRoot);
    const curState = canvasRead.canvas?.livingState?.[input.slug];
    if (
      curState &&
      (curState.status === "running" || APPLYABLE_CANDIDATE_STATUSES.has(curState.status)) &&
      curState.startDigest === currentSnap.contentDigest
    ) {
      await persistLivingState(
        input.storageRoot,
        input.slug,
        {
          ...curState,
          startDigest: postRestoreSnap.contentDigest,
          updatedAt: now(),
        },
        meta,
      );
    }

    return { slug: input.slug, restored: true };
  });
}
