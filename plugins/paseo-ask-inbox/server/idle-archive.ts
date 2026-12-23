import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { access, lstat, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { residentBot } from "../shared/bot-identity";
import type { HostInboxSnapshot } from "../shared/inbox-snapshot";
import { extractPendingReplyFromTimeline } from "../shared/question-parser";
import type { AskInboxConfig } from "../shared/settings";
import { isSensitivePath } from "./file-reader";
import {
  hasBlockingAgentState,
  hasOpenAgentTab,
  type ScheduleCleanupAgent,
  type TimelineEntryLike,
} from "./schedule-cleanup";
import { listActiveScheduleTargets, type ActiveScheduleTargets } from "./schedule-meta";

type Paseo = PluginHandlerContext["paseo"];

export const DAY_MS = 24 * 60 * 60 * 1000;
const MINUTE_MS = 60_000;
const INITIAL_SWEEP_DELAY_MS = 2 * MINUTE_MS;
const MAX_FUTURE_SKEW_MS = 5 * MINUTE_MS;
const GIT_TIMEOUT_MS = 15_000;
const MAX_SNAPSHOT_FILE_BYTES = 10 * 1024 * 1024;
const MAX_INSPECTED_IGNORED_ENTRIES = 500;
const PAGE_LIMIT = 200;
const MAX_PAGES = 25;

const GIT_IN_PROGRESS_SENTINELS = [
  "MERGE_HEAD",
  "REBASE_HEAD",
  "CHERRY_PICK_HEAD",
  "BISECT_LOG",
  "rebase-merge",
  "rebase-apply",
] as const;

const PURE_PACKAGE_CACHE_SEGMENTS = new Set([
  "node_modules",
  "deriveddata",
  ".swiftpm",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".venv",
  ".turbo",
  ".vite",
  ".parcel-cache",
]);

const INSPECTABLE_BUILD_IGNORED_DIRS = new Set([
  "dist",
  "build",
  "out",
  ".next",
  ".build",
  "coverage",
]);

const SAFE_IGNORED_SINGLE_FILES = new Set([".ds_store", "paseo.json"]);
const LOCAL_DB_FILE_PATTERN = /\.(?:sqlite|sqlite3|db)(?:-(?:wal|shm))?$/i;

export interface IdleArchiveScript {
  readonly lifecycle?: string | null;
  readonly status?: string | null;
  readonly running?: boolean;
}

export interface IdleArchiveWorkspace {
  readonly id: string;
  readonly name?: string | null;
  readonly projectDisplayName?: string | null;
  readonly workspaceDirectory?: string | null;
  readonly workspaceKind?: string | null;
  readonly worktreeSlug?: string | null;
  readonly pinnedAt?: string | null;
  readonly labels?: readonly string[] | null;
  readonly background?: boolean;
  readonly archivingAt?: string | null;
  readonly archivedAt?: string | null;
  readonly status?: string | null;
  readonly setupStatus?: string | null;
  readonly heartbeatCount?: number | null;
  readonly scripts?: readonly IdleArchiveScript[] | null;
  readonly activityAt?: string | null;
  readonly statusEnteredAt?: string | null;
  readonly lastUserMessageAt?: string | null;
  readonly createdAt?: string | null;
  readonly metadata?: Readonly<Record<string, unknown>> | null;
}

export interface IdleArchiveAgent extends ScheduleCleanupAgent {
  readonly heartbeatCount?: number | null;
}

export interface IdleArchiveTerminal {
  readonly id?: string;
  readonly workspaceId?: string | null;
  readonly cwd?: string | null;
  readonly status?: string | null;
  readonly exitedAt?: string | null;
}

export interface IdleArchiveArchiveResult {
  readonly archivedAt?: string | null;
  readonly error?: string | null;
  readonly warnings?: readonly unknown[] | null;
}

export interface IdleArchiveHost {
  listWorkspaces(): Promise<{ readonly complete: boolean; readonly workspaces: IdleArchiveWorkspace[] }>;
  listAgents(): Promise<{ readonly complete: boolean; readonly agents: IdleArchiveAgent[] }>;
  listActiveTerminals(): Promise<{ readonly readable: boolean; readonly terminals: IdleArchiveTerminal[] }>;
  hasUnansweredTimelineQuestion(agent: IdleArchiveAgent): Promise<{ readonly readable: boolean; readonly pending: boolean }>;
  refreshWorkspace(workspaceId: string): Promise<IdleArchiveWorkspace | null>;
  setMetadata(workspaceId: string, patch: Record<string, unknown>): Promise<void>;
  archive(workspaceId: string): Promise<IdleArchiveArchiveResult>;
}

export interface WorktreeSnapshotReceipt {
  readonly branchRef: string;
  readonly prevHead: string;
  readonly newHead: string;
  readonly directory: string;
}

export type WorktreePrepOutcome =
  | { readonly action: "clean" }
  | { readonly action: "snapshotted"; readonly receipt: WorktreeSnapshotReceipt }
  | { readonly action: "skip"; readonly reason: string };

export interface IdleArchiveSweepSummary {
  readonly abortedReason?: string;
  readonly archived: string[];
  readonly snapshotted: string[];
  readonly skipped: Array<{ readonly workspaceId: string; readonly reason: string }>;
  readonly failed: Array<{ readonly workspaceId: string; readonly error: string }>;
}

export interface IdleArchiveDeps {
  readonly getConfig: () => AskInboxConfig;
  readonly getInboxSnapshot: (paseo: Paseo) => Promise<{
    readonly snapshot: HostInboxSnapshot;
    readonly incomplete: boolean;
    readonly failedAgentIds: ReadonlySet<string>;
  }>;
  readonly getPendingAnnotationState: () => Promise<{
    readonly readable: boolean;
    readonly agentIds: readonly string[];
  }>;
  readonly listScheduleTargets?: () => Promise<ActiveScheduleTargets>;
  readonly createHost?: (paseo: Paseo) => IdleArchiveHost;
  readonly prepareWorktree?: (
    directory: string,
    options: { readonly allowSnapshot: boolean; readonly reverifySafe: () => Promise<boolean> },
  ) => Promise<WorktreePrepOutcome>;
  readonly rollbackSnapshot?: (receipt: WorktreeSnapshotReceipt) => Promise<void>;
  readonly now?: () => number;
  readonly log?: (message: string) => void;
  readonly warn?: (message: string, error?: unknown) => void;
}

interface ExecResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

function runGit(
  cwd: string,
  args: readonly string[],
  options?: {
    readonly stdinText?: string;
    readonly env?: Record<string, string>;
    readonly literalPathspecs?: boolean;
    readonly timeoutMs?: number;
  },
): Promise<ExecResult> {
  return new Promise((resolvePromise, rejectPromise) => {
    const fullArgs = [
      ...(options?.literalPathspecs ? ["--literal-pathspecs"] : []),
      "-C",
      cwd,
      ...args,
    ];
    const child = spawn("git", fullArgs, {
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", ...(options?.env ?? {}) },
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill("SIGKILL");
      rejectPromise(new Error(`git ${args[0] ?? ""} timed out`));
    }, options?.timeoutMs ?? GIT_TIMEOUT_MS);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rejectPromise(err);
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise({ code: code ?? 1, stdout, stderr });
    });
    if (options?.stdinText !== undefined) {
      child.stdin.write(options.stdinText);
    }
    child.stdin.end();
  });
}

function normalizePath(value: string | null | undefined): string {
  return (value ?? "").replace(/[\\/]+$/, "");
}

function isPaseoOwnedWorktree(workspace: IdleArchiveWorkspace): boolean {
  return workspace.workspaceKind === "worktree" && Boolean(workspace.worktreeSlug);
}

function hasAnyOpenTabFlag(record: Readonly<Record<string, unknown>> | null | undefined): boolean {
  if (!record) return false;
  const stringified: Record<string, string> = {};
  for (const [key, value] of Object.entries(record)) {
    if (!key.startsWith("paseo.open-agent-tab.")) continue;
    if (value === true) stringified[key] = "true";
    else if (typeof value === "string") stringified[key] = value;
    else if (typeof value === "number" && value !== 0) stringified[key] = String(value);
  }
  return hasOpenAgentTab(stringified);
}

function isPersonalAssistantsBotsRoot(directory: string | null | undefined): boolean {
  const normalized = normalizePath(directory).replace(/\\/g, "/");
  return normalized.endsWith("/plugin-data/personal-assistants/bots");
}

function isRunningScript(script: IdleArchiveScript): boolean {
  if (script.running === true) return true;
  const lifecycle = (script.lifecycle ?? "").toLowerCase();
  if (lifecycle === "running" || lifecycle === "starting" || lifecycle === "initializing") {
    return true;
  }
  const status = (script.status ?? "").toLowerCase();
  return status === "running" || status === "starting" || status === "initializing";
}

function isLiveTerminal(terminal: IdleArchiveTerminal): boolean {
  if (terminal.exitedAt) return false;
  const st = (terminal.status ?? "").toLowerCase();
  return st !== "exited" && st !== "closed" && st !== "stopped";
}

export function isSensitiveSnapshotPath(relPath: string): boolean {
  const clean = relPath.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (!clean) return true;
  const normalized = clean.split("/").join(sep);
  if (isSensitivePath(normalized)) return true;
  return LOCAL_DB_FILE_PATTERN.test(clean);
}

interface ParsedPorcelainEntry {
  readonly x: string;
  readonly y: string;
  readonly path: string;
  readonly origPath?: string;
}

export function parsePorcelainV1Z(stdout: string): ParsedPorcelainEntry[] {
  const entries: ParsedPorcelainEntry[] = [];
  const tokens = stdout.split("\0");
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (!token) continue;
    if (token.length < 4 || token[2] !== " ") continue;
    const x = token[0]!;
    const y = token[1]!;
    const path = token.slice(3);
    if (x === "R" || x === "C" || y === "R" || y === "C") {
      const origPath = tokens[i + 1];
      i += 1;
      entries.push({ x, y, path, origPath });
    } else {
      entries.push({ x, y, path });
    }
  }
  return entries;
}

function isConflictCode(x: string, y: string): boolean {
  return x === "U" || y === "U" || (x === "A" && y === "A") || (x === "D" && y === "D");
}

async function existsPath(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function hasGitOperationInProgress(directory: string): Promise<boolean> {
  const gitDirRes = await runGit(directory, ["rev-parse", "--git-dir"]);
  if (gitDirRes.code !== 0) return true;
  const rawGitDir = gitDirRes.stdout.trim();
  if (!rawGitDir) return true;
  const gitDir = resolve(directory, rawGitDir);
  for (const sentinel of GIT_IN_PROGRESS_SENTINELS) {
    if (await existsPath(join(gitDir, sentinel))) return true;
  }
  return false;
}

/**
 * Inspects an ignored entry reported by `git status --ignored=matching`.
 * Pure package caches (e.g. `node_modules`) are allowed directly; rebuildable build directories
 * (`dist`, `build`, `out`, `.next`, `.build`, `coverage`) are walked recursively (bounded) to
 * guarantee no hidden `.env`, keys, or local DBs sit inside them; all other ignored paths fail closed.
 */
async function isSafeIgnoredEntry(directory: string, rawPath: string): Promise<boolean> {
  const clean = rawPath.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (!clean) return false;
  if (isSensitiveSnapshotPath(clean)) return false;

  const segments = clean.split("/");
  const lastSegment = segments[segments.length - 1]!.toLowerCase();
  if (segments.some((seg) => PURE_PACKAGE_CACHE_SEGMENTS.has(seg.toLowerCase()))) {
    return true;
  }
  if (!rawPath.endsWith("/")) {
    if (SAFE_IGNORED_SINGLE_FILES.has(lastSegment) || lastSegment.endsWith(".tsbuildinfo")) {
      return true;
    }
    return false;
  }

  if (!INSPECTABLE_BUILD_IGNORED_DIRS.has(lastSegment)) {
    return false;
  }

  // Walk the ignored build directory to ensure no secret/DB files hide inside it.
  const queue: string[] = [clean];
  let inspected = 0;
  while (queue.length > 0) {
    const relDir = queue.pop()!;
    let children;
    try {
      children = await readdir(resolve(directory, relDir), { withFileTypes: true });
    } catch {
      return false;
    }
    for (const child of children) {
      inspected += 1;
      if (inspected > MAX_INSPECTED_IGNORED_ENTRIES) return false;
      const childRel = `${relDir}/${child.name}`;
      if (isSensitiveSnapshotPath(childRel)) return false;
      if (child.isSymbolicLink()) return false;
      if (child.isDirectory()) {
        if (!PURE_PACKAGE_CACHE_SEGMENTS.has(child.name.toLowerCase())) {
          queue.push(childRel);
        }
      }
    }
  }
  return true;
}

async function validateSnapshotPaths(
  directory: string,
  dirtyPaths: readonly string[],
): Promise<string | null> {
  const rootReal = await realpath(directory);
  const rootPrefix = rootReal.endsWith(sep) ? rootReal : `${rootReal}${sep}`;

  const stageRes = await runGit(directory, ["ls-files", "--stage", "-z"]);
  if (stageRes.code !== 0) return "git_error";
  for (const line of stageRes.stdout.split("\0")) {
    if (line.startsWith("160000 ")) return "submodule_present";
  }

  for (const relPath of dirtyPaths) {
    if (!relPath || relPath.endsWith("/")) return "unexpanded_path";
    if (isSensitiveSnapshotPath(relPath)) return "sensitive_file";
    const fullPath = resolve(directory, relPath);
    let info;
    try {
      info = await lstat(fullPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") continue;
      return "stat_failed";
    }
    if (info.isDirectory()) {
      if (await existsPath(join(fullPath, ".git"))) return "nested_repo";
      return "unexpected_directory";
    }
    if (info.isSymbolicLink()) {
      try {
        const targetReal = await realpath(fullPath);
        if (targetReal !== rootReal && !targetReal.startsWith(rootPrefix)) {
          return "external_symlink";
        }
      } catch {
        return "broken_symlink";
      }
    }
    if (info.isFile() && info.size > MAX_SNAPSHOT_FILE_BYTES) {
      return "oversized_file";
    }
  }
  return null;
}

export async function prepareWorktreeForArchive(
  directory: string,
  options: { readonly allowSnapshot: boolean; readonly reverifySafe: () => Promise<boolean> },
): Promise<WorktreePrepOutcome> {
  if (!directory) return { action: "skip", reason: "missing_directory" };
  try {
    const dirStat = await lstat(directory);
    if (!dirStat.isDirectory()) return { action: "skip", reason: "missing_directory" };
  } catch {
    return { action: "skip", reason: "missing_directory" };
  }

  const tempIndexPath = join(
    tmpdir(),
    `paseo-idle-archive-idx-${process.pid}-${randomBytes(6).toString("hex")}`,
  );
  try {
    if (await hasGitOperationInProgress(directory)) {
      return { action: "skip", reason: "git_operation_in_progress" };
    }

    const symRef = await runGit(directory, ["symbolic-ref", "-q", "HEAD"]);
    const isDetached = symRef.code !== 0;
    const branchRef = symRef.stdout.trim();
    if (isDetached) {
      const refsRes = await runGit(directory, [
        "for-each-ref",
        "--contains",
        "HEAD",
        "refs/heads",
        "refs/remotes",
      ]);
      if (refsRes.code !== 0 || !refsRes.stdout.trim()) {
        return { action: "skip", reason: "detached_unreferenced" };
      }
    }

    const statusRes = await runGit(directory, [
      "status",
      "--porcelain=v1",
      "-z",
      "--untracked-files=all",
      "--ignore-submodules=none",
      "--ignored=matching",
    ]);
    if (statusRes.code !== 0) return { action: "skip", reason: "git_error" };

    const entries = parsePorcelainV1Z(statusRes.stdout);
    const dirtyPaths = new Set<string>();
    let hasPreStaged = false;
    for (const entry of entries) {
      if (entry.x === "!" && entry.y === "!") {
        if (!(await isSafeIgnoredEntry(directory, entry.path))) {
          return { action: "skip", reason: "ignored_files" };
        }
        continue;
      }
      if (isConflictCode(entry.x, entry.y)) {
        return { action: "skip", reason: "git_conflict" };
      }
      if (entry.x !== " " && entry.x !== "?") {
        hasPreStaged = true;
      }
      dirtyPaths.add(entry.path);
      if (entry.origPath) dirtyPaths.add(entry.origPath);
    }

    if (dirtyPaths.size === 0) {
      return { action: "clean" };
    }

    if (!options.allowSnapshot || isDetached || !branchRef.startsWith("refs/heads/")) {
      return { action: "skip", reason: isDetached ? "detached_dirty" : "dirty" };
    }
    // Never overwrite or discard pre-existing staged index contents.
    if (hasPreStaged) {
      return { action: "skip", reason: "staged_changes_present" };
    }

    const scannedList = [...dirtyPaths].sort();
    const rejectReason = await validateSnapshotPaths(directory, scannedList);
    if (rejectReason) return { action: "skip", reason: rejectReason };

    if (!(await options.reverifySafe())) {
      return { action: "skip", reason: "state_changed" };
    }

    const headRes = await runGit(directory, ["rev-parse", "--verify", "HEAD"]);
    if (headRes.code !== 0 || !headRes.stdout.trim()) {
      return { action: "skip", reason: "unborn_head" };
    }
    const prevHead = headRes.stdout.trim();

    // Build the snapshot commit inside an isolated temporary index so the real worktree index is
    // untouched until the verified tree commits atomically via CAS update-ref.
    const isoEnv = { GIT_INDEX_FILE: tempIndexPath };
    const readTreeRes = await runGit(directory, ["read-tree", prevHead], { env: isoEnv });
    if (readTreeRes.code !== 0) return { action: "skip", reason: "git_index_failed" };

    const addRes = await runGit(
      directory,
      ["add", "-A", "--pathspec-from-file=-", "--pathspec-file-nul"],
      { stdinText: `${scannedList.join("\0")}\0`, env: isoEnv, literalPathspecs: true },
    );
    if (addRes.code !== 0) return { action: "skip", reason: "git_add_failed" };

    const diffTreeRes = await runGit(
      directory,
      ["diff-index", "--cached", "--name-only", "-z", prevHead],
      { env: isoEnv },
    );
    if (diffTreeRes.code !== 0) return { action: "skip", reason: "git_error" };
    const changedFiles = diffTreeRes.stdout.split("\0").filter(Boolean);
    if (changedFiles.length === 0) {
      // Do not treat disappeared/empty diffs as clean; re-check real working tree.
      return { action: "skip", reason: "empty_snapshot_diff" };
    }

    const allowedSet = new Set(scannedList);
    for (const changed of changedFiles) {
      if (!allowedSet.has(changed) || isSensitiveSnapshotPath(changed)) {
        return { action: "skip", reason: "staged_mismatch" };
      }
    }

    const writeTreeRes = await runGit(directory, ["write-tree"], { env: isoEnv });
    if (writeTreeRes.code !== 0 || !writeTreeRes.stdout.trim()) {
      return { action: "skip", reason: "git_write_tree_failed" };
    }
    const treeOid = writeTreeRes.stdout.trim();

    // Validate every changed entry in the immutable tree object (no submodules, blob size <= 10 MiB).
    const lsTreeRes = await runGit(
      directory,
      ["ls-tree", "-r", "-z", treeOid, "--", ...changedFiles],
      { literalPathspecs: true },
    );
    if (lsTreeRes.code !== 0) return { action: "skip", reason: "git_error" };
    for (const line of lsTreeRes.stdout.split("\0")) {
      if (!line) continue;
      const tabIdx = line.indexOf("\t");
      if (tabIdx <= 0) return { action: "skip", reason: "git_error" };
      const header = line.slice(0, tabIdx).split(" ");
      const mode = header[0];
      const objType = header[1];
      const oid = header[2];
      const entryPath = line.slice(tabIdx + 1);
      if (mode === "160000" || !oid) return { action: "skip", reason: "submodule_present" };
      if (isSensitiveSnapshotPath(entryPath)) return { action: "skip", reason: "sensitive_file" };
      if (objType === "blob") {
        const sizeRes = await runGit(directory, ["cat-file", "-s", oid]);
        if (sizeRes.code !== 0) return { action: "skip", reason: "blob_read_failed" };
        const blobBytes = Number.parseInt(sizeRes.stdout.trim(), 10);
        if (!Number.isFinite(blobBytes) || blobBytes > MAX_SNAPSHOT_FILE_BYTES) {
          return { action: "skip", reason: "oversized_blob" };
        }
      }
    }

    // Re-check right before creating the commit and moving the branch ref.
    if (!(await options.reverifySafe())) {
      return { action: "skip", reason: "state_changed" };
    }

    const commitTreeRes = await runGit(
      directory,
      ["commit-tree", treeOid, "-p", prevHead, "-m", "wip: auto-snapshot before idle archive"],
      {
        env: {
          GIT_AUTHOR_NAME: "Paseo Idle Archive",
          GIT_AUTHOR_EMAIL: "paseo-idle-archive",
          GIT_COMMITTER_NAME: "Paseo Idle Archive",
          GIT_COMMITTER_EMAIL: "paseo-idle-archive",
        },
      },
    );
    if (commitTreeRes.code !== 0 || !commitTreeRes.stdout.trim()) {
      return { action: "skip", reason: "git_commit_failed" };
    }
    const newHead = commitTreeRes.stdout.trim();

    // Atomic CAS ref update prevents clobbering any concurrent commit on this branch.
    const updateRefRes = await runGit(directory, [
      "update-ref",
      "-m",
      "wip: auto-snapshot before idle archive",
      branchRef,
      newHead,
      prevHead,
    ]);
    if (updateRefRes.code !== 0) {
      return { action: "skip", reason: "concurrent_branch_update" };
    }

    // Sync the worktree's index to the committed tree (without touching working tree files).
    const syncIdxRes = await runGit(directory, ["read-tree", newHead]);
    if (syncIdxRes.code !== 0) {
      await rollbackWorktreeSnapshot({ branchRef, prevHead, newHead, directory }).catch(() => {});
      return { action: "skip", reason: "git_index_sync_failed" };
    }

    const finalStatus = await runGit(directory, [
      "status",
      "--porcelain=v1",
      "-z",
      "--untracked-files=all",
      "--ignore-submodules=none",
    ]);
    if (finalStatus.code !== 0 || parsePorcelainV1Z(finalStatus.stdout).length > 0) {
      await rollbackWorktreeSnapshot({ branchRef, prevHead, newHead, directory }).catch(() => {});
      return { action: "skip", reason: "post_commit_dirty" };
    }

    return {
      action: "snapshotted",
      receipt: { branchRef, prevHead, newHead, directory },
    };
  } catch {
    return { action: "skip", reason: "git_error" };
  } finally {
    await rm(tempIndexPath, { force: true }).catch(() => {});
  }
}

/** Atomic CAS rollback: only reverts if the branch still points at our exact snapshot OID. */
export async function rollbackWorktreeSnapshot(receipt: WorktreeSnapshotReceipt): Promise<void> {
  const res = await runGit(receipt.directory, [
    "update-ref",
    "-m",
    "wip: rollback idle archive snapshot",
    receipt.branchRef,
    receipt.prevHead,
    receipt.newHead,
  ]);
  if (res.code === 0) {
    await runGit(receipt.directory, ["read-tree", receipt.prevHead]).catch(() => {});
  }
}

function createDefaultHost(paseo: Paseo): IdleArchiveHost {
  return {
    async listWorkspaces() {
      const entries: IdleArchiveWorkspace[] = [];
      let cursor: string | undefined;
      for (let pageIndex = 0; pageIndex < MAX_PAGES; pageIndex += 1) {
        const page = await paseo.workspaces.list({
          filter: { includeBackground: true },
          page: { limit: PAGE_LIMIT, cursor },
        });
        entries.push(...(page.entries as unknown as IdleArchiveWorkspace[]));
        if (!page.pageInfo.hasMore) {
          return { complete: true, workspaces: entries };
        }
        if (!page.pageInfo.nextCursor) {
          return { complete: false, workspaces: entries };
        }
        cursor = page.pageInfo.nextCursor;
      }
      return { complete: false, workspaces: entries };
    },
    async listAgents() {
      const entries: IdleArchiveAgent[] = [];
      let cursor: string | undefined;
      for (let pageIndex = 0; pageIndex < MAX_PAGES; pageIndex += 1) {
        const page = await paseo.agents.list({
          filter: { includeBackground: true },
          page: { limit: PAGE_LIMIT, cursor },
        });
        for (const row of page.entries) {
          entries.push(row.agent as unknown as IdleArchiveAgent);
        }
        if (!page.pageInfo.hasMore) {
          return { complete: true, agents: entries };
        }
        if (!page.pageInfo.nextCursor) {
          return { complete: false, agents: entries };
        }
        cursor = page.pageInfo.nextCursor;
      }
      return { complete: false, agents: entries };
    },
    async listActiveTerminals() {
      const terminalsApi = (
        paseo as unknown as {
          terminals?: {
            list?: (input?: unknown) => Promise<{
              entries?: IdleArchiveTerminal[];
              terminals?: IdleArchiveTerminal[];
              pageInfo?: { hasMore?: boolean; nextCursor?: string | null };
            }>;
          };
        }
      ).terminals;
      if (typeof terminalsApi?.list !== "function") {
        return { readable: false, terminals: [] };
      }
      try {
        const collected: IdleArchiveTerminal[] = [];
        let cursor: string | undefined;
        for (let pageIndex = 0; pageIndex < MAX_PAGES; pageIndex += 1) {
          const result = await terminalsApi.list(
            cursor ? { page: { limit: PAGE_LIMIT, cursor } } : {},
          );
          const list = Array.isArray(result?.entries)
            ? result.entries
            : Array.isArray(result?.terminals)
              ? result.terminals
              : null;
          if (!list) return { readable: false, terminals: [] };
          collected.push(...list);
          if (!result?.pageInfo?.hasMore) {
            return { readable: true, terminals: collected };
          }
          if (!result.pageInfo.nextCursor) {
            return { readable: false, terminals: [] };
          }
          cursor = result.pageInfo.nextCursor;
        }
        return { readable: false, terminals: [] };
      } catch {
        return { readable: false, terminals: [] };
      }
    },
    async hasUnansweredTimelineQuestion(agent) {
      try {
        const page = await paseo.agents.ref(agent.id).timeline.refetch({
          direction: "tail",
          projection: "projected",
          wholeTurns: true,
        });
        if (!page || page.error || !Array.isArray(page.entries)) {
          return { readable: false, pending: true };
        }
        const liveAgent = (page.agent ?? agent) as IdleArchiveAgent;
        if (liveAgent.archivedAt) return { readable: true, pending: false };
        if (hasBlockingAgentState(liveAgent) || hasOpenAgentTab(liveAgent.labels) || hasAnyOpenTabFlag(liveAgent.metadata)) {
          return { readable: true, pending: true };
        }
        const rows = page.entries as unknown as TimelineEntryLike[];
        const rawLastUser = liveAgent.lastUserMessageAt ?? agent.lastUserMessageAt;
        const lastUserMs = rawLastUser ? Date.parse(rawLastUser) : 0;
        const pending = extractPendingReplyFromTimeline(
          rows,
          Number.isFinite(lastUserMs) ? lastUserMs : 0,
        );
        return { readable: true, pending: pending !== null };
      } catch {
        return { readable: false, pending: true };
      }
    },
    async refreshWorkspace(workspaceId) {
      const refreshed = await paseo.workspaces.ref(workspaceId).refresh();
      return (refreshed as unknown as IdleArchiveWorkspace | null) ?? null;
    },
    async setMetadata(workspaceId, patch) {
      await paseo.workspaces.ref(workspaceId).setMetadata(
        patch as Parameters<ReturnType<Paseo["workspaces"]["ref"]>["setMetadata"]>[0],
      );
    },
    async archive(workspaceId) {
      const result = await paseo.workspaces.archive(workspaceId);
      return result as unknown as IdleArchiveArchiveResult;
    },
  };
}

function groupAgentsByWorkspace(
  workspaces: readonly IdleArchiveWorkspace[],
  agents: readonly IdleArchiveAgent[],
): Map<string, IdleArchiveAgent[]> {
  const byDir = new Map<string, string>();
  for (const ws of workspaces) {
    const dir = normalizePath(ws.workspaceDirectory);
    if (dir) byDir.set(dir, ws.id);
  }
  const grouped = new Map<string, IdleArchiveAgent[]>();
  for (const agent of agents) {
    if (agent.archivedAt) continue;
    const wsId = agent.workspaceId ?? (agent.cwd ? byDir.get(normalizePath(agent.cwd)) : undefined);
    if (!wsId) continue;
    const list = grouped.get(wsId) ?? [];
    list.push(agent);
    grouped.set(wsId, list);
  }
  return grouped;
}

function hasSharedOrNestedDirectory(
  target: IdleArchiveWorkspace,
  allWorkspaces: readonly IdleArchiveWorkspace[],
): boolean {
  const targetDir = normalizePath(target.workspaceDirectory);
  if (!targetDir) return false;
  for (const other of allWorkspaces) {
    if (other.id === target.id || other.archivedAt) continue;
    const otherDir = normalizePath(other.workspaceDirectory);
    if (!otherDir) continue;
    if (
      targetDir === otherDir ||
      targetDir.startsWith(`${otherDir}${sep}`) ||
      otherDir.startsWith(`${targetDir}${sep}`)
    ) {
      return true;
    }
  }
  return false;
}

export function computeLastActivityMs(
  workspace: IdleArchiveWorkspace,
  agents: readonly IdleArchiveAgent[],
  indexedActivityMs: number | undefined,
  nowMs: number,
): { readonly ok: true; readonly lastActivityMs: number } | { readonly ok: false; readonly reason: string } {
  const rawTimestamps: Array<string | number | null | undefined> = [
    workspace.activityAt,
    workspace.statusEnteredAt,
    workspace.lastUserMessageAt,
    workspace.createdAt,
    indexedActivityMs,
  ];
  for (const agent of agents) {
    rawTimestamps.push(agent.updatedAt, agent.lastUserMessageAt, agent.createdAt);
  }
  const parsed: number[] = [];
  for (const raw of rawTimestamps) {
    if (raw === null || raw === undefined || raw === "") continue;
    const ms = typeof raw === "number" ? raw : Date.parse(raw);
    if (!Number.isFinite(ms) || ms <= 0) continue;
    if (ms > nowMs + MAX_FUTURE_SKEW_MS) {
      return { ok: false, reason: "future_timestamp" };
    }
    parsed.push(ms);
  }
  if (parsed.length === 0) return { ok: false, reason: "no_activity" };
  return { ok: true, lastActivityMs: Math.max(...parsed) };
}

export function evaluateWorkspaceProtection(params: {
  readonly workspace: IdleArchiveWorkspace;
  readonly agents: readonly IdleArchiveAgent[];
  readonly allWorkspaces: readonly IdleArchiveWorkspace[];
  readonly config: AskInboxConfig;
  readonly inboxSnapshot: HostInboxSnapshot;
  readonly failedInboxAgentIds: ReadonlySet<string>;
  readonly pendingAnnotationAgentIds: ReadonlySet<string>;
  readonly liveTerminals: readonly IdleArchiveTerminal[];
  readonly scheduleTargets: ActiveScheduleTargets;
  readonly nowMs: number;
}): { readonly eligible: false; readonly reason: string } | { readonly eligible: true; readonly idleDays: number } {
  const {
    workspace,
    agents,
    allWorkspaces,
    config,
    inboxSnapshot,
    failedInboxAgentIds,
    pendingAnnotationAgentIds,
    liveTerminals,
    scheduleTargets,
    nowMs,
  } = params;

  if (!config.idleArchiveEnabled) return { eligible: false, reason: "disabled" };
  if (workspace.archivedAt) return { eligible: false, reason: "archived" };
  if (workspace.archivingAt) return { eligible: false, reason: "archiving" };
  if (workspace.pinnedAt) return { eligible: false, reason: "pinned" };
  if (workspace.status !== "done") {
    return { eligible: false, reason: `status_${workspace.status ?? "unknown"}` };
  }
  if ((workspace.heartbeatCount ?? 0) > 0) {
    return { eligible: false, reason: "active_heartbeat" };
  }
  if ((workspace.setupStatus ?? "").toLowerCase() === "running") {
    return { eligible: false, reason: "setup_running" };
  }
  if ((workspace.scripts ?? []).some(isRunningScript)) {
    return { eligible: false, reason: "script_running" };
  }

  const optOut = config.idleArchiveOptOutLabel.trim();
  if (optOut && (workspace.labels ?? []).includes(optOut)) {
    return { eligible: false, reason: "opt_out_label" };
  }

  if (hasAnyOpenTabFlag(workspace.metadata)) {
    return { eligible: false, reason: "open_tab" };
  }

  if (scheduleTargets.workspaceIds.has(workspace.id)) {
    return { eligible: false, reason: "schedule_target" };
  }

  const wsDir = normalizePath(workspace.workspaceDirectory);
  if (wsDir && isPaseoOwnedWorktree(workspace)) {
    for (const schedCwd of scheduleTargets.cwds) {
      if (
        wsDir === schedCwd ||
        schedCwd.startsWith(`${wsDir}${sep}`) ||
        wsDir.startsWith(`${schedCwd}${sep}`)
      ) {
        return { eligible: false, reason: "schedule_target" };
      }
    }
  }

  for (const terminal of liveTerminals) {
    if (!isLiveTerminal(terminal)) continue;
    if (terminal.workspaceId && terminal.workspaceId === workspace.id) {
      return { eligible: false, reason: "live_terminal" };
    }
    if (wsDir && terminal.cwd && normalizePath(terminal.cwd) === wsDir) {
      return { eligible: false, reason: "live_terminal" };
    }
  }

  if (agents.length === 0 && isPersonalAssistantsBotsRoot(workspace.workspaceDirectory)) {
    return { eligible: false, reason: "resident_bot" };
  }

  const agentIds = new Set<string>();
  for (const agent of agents) {
    agentIds.add(agent.id);
    if (residentBot(agent) !== null) return { eligible: false, reason: "resident_bot" };
    if (hasBlockingAgentState(agent)) return { eligible: false, reason: "agent_busy_or_pending" };
    if ((agent.heartbeatCount ?? 0) > 0) return { eligible: false, reason: "active_heartbeat" };
    if (hasOpenAgentTab(agent.labels) || hasAnyOpenTabFlag(agent.metadata)) {
      return { eligible: false, reason: "open_tab" };
    }
    if (scheduleTargets.agentIds.has(agent.id)) {
      return { eligible: false, reason: "schedule_target" };
    }
    if (failedInboxAgentIds.has(agent.id)) {
      return { eligible: false, reason: "inbox_scan_failed" };
    }
    if (pendingAnnotationAgentIds.has(agent.id)) {
      return { eligible: false, reason: "pending_annotation" };
    }
  }

  if (inboxSnapshot.awaitingWorkspaceIds?.includes(workspace.id)) {
    return { eligible: false, reason: "awaiting_workspace" };
  }
  for (const item of inboxSnapshot.items) {
    if (item.workspaceId === workspace.id || agentIds.has(item.agentId)) {
      return { eligible: false, reason: `inbox_${item.kind}` };
    }
  }

  const activity = computeLastActivityMs(
    workspace,
    agents,
    inboxSnapshot.workspaceActivityAtMs?.[workspace.id],
    nowMs,
  );
  if (!activity.ok) return { eligible: false, reason: activity.reason };

  const idleDays = Math.max(0, (nowMs - activity.lastActivityMs) / DAY_MS);
  if (idleDays < config.idleArchiveDays) {
    return { eligible: false, reason: "recent" };
  }

  if (isPaseoOwnedWorktree(workspace) && hasSharedOrNestedDirectory(workspace, allWorkspaces)) {
    return { eligible: false, reason: "shared_directory" };
  }

  return { eligible: true, idleDays };
}

export class IdleArchiveCoordinator {
  private paseo: Paseo | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private scheduledIntervalMinutes: number | null = null;
  private inFlight: Promise<IdleArchiveSweepSummary> | null = null;
  private disposed = false;

  private readonly getConfig: IdleArchiveDeps["getConfig"];
  private readonly getInboxSnapshot: IdleArchiveDeps["getInboxSnapshot"];
  private readonly getPendingAnnotationState: IdleArchiveDeps["getPendingAnnotationState"];
  private readonly listScheduleTargets: () => Promise<ActiveScheduleTargets>;
  private readonly createHost: (paseo: Paseo) => IdleArchiveHost;
  private readonly prepareWorktree: NonNullable<IdleArchiveDeps["prepareWorktree"]>;
  private readonly rollbackSnapshot: NonNullable<IdleArchiveDeps["rollbackSnapshot"]>;
  private readonly now: () => number;
  private readonly log: (message: string) => void;
  private readonly warn: (message: string, error?: unknown) => void;

  constructor(deps: IdleArchiveDeps) {
    this.getConfig = deps.getConfig;
    this.getInboxSnapshot = deps.getInboxSnapshot;
    this.getPendingAnnotationState = deps.getPendingAnnotationState;
    this.listScheduleTargets = deps.listScheduleTargets ?? (() => listActiveScheduleTargets());
    this.createHost = deps.createHost ?? createDefaultHost;
    this.prepareWorktree = deps.prepareWorktree ?? prepareWorktreeForArchive;
    this.rollbackSnapshot = deps.rollbackSnapshot ?? rollbackWorktreeSnapshot;
    this.now = deps.now ?? Date.now;
    this.log = deps.log ?? ((msg) => console.warn(msg));
    this.warn = deps.warn ?? ((msg, err) => console.warn(msg, err ?? ""));
  }

  adopt(paseo: Paseo): void {
    if (this.disposed || this.paseo) return;
    this.paseo = paseo;
    this.reschedule(true);
  }

  onSettingsChanged(): void {
    if (this.disposed) return;
    this.reschedule(false);
  }

  dispose(): void {
    this.disposed = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.scheduledIntervalMinutes = null;
  }

  private reschedule(initial: boolean): void {
    const config = this.getConfig();
    const desired = this.paseo && config.idleArchiveEnabled ? config.idleArchiveIntervalMinutes : null;
    if (desired === this.scheduledIntervalMinutes) return;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.scheduledIntervalMinutes = desired;
    if (desired === null) return;
    const delayMs = initial ? Math.min(INITIAL_SWEEP_DELAY_MS, desired * MINUTE_MS) : desired * MINUTE_MS;
    this.arm(delayMs, desired);
  }

  private arm(delayMs: number, intervalMinutes: number): void {
    this.timer = setTimeout(() => {
      if (this.disposed) return;
      if (this.scheduledIntervalMinutes === intervalMinutes) {
        this.arm(intervalMinutes * MINUTE_MS, intervalMinutes);
      }
      if (this.paseo) {
        void this.sweep(this.paseo).catch((error) => {
          this.warn("[paseo-ask-inbox] idle-archive sweep failed", error);
        });
      }
    }, delayMs);
  }

  async sweep(paseo: Paseo): Promise<IdleArchiveSweepSummary> {
    if (this.disposed) {
      return { abortedReason: "disposed", archived: [], snapshotted: [], skipped: [], failed: [] };
    }
    if (this.inFlight) {
      return { abortedReason: "already_running", archived: [], snapshotted: [], skipped: [], failed: [] };
    }
    const config = this.getConfig();
    if (!config.idleArchiveEnabled) {
      return { abortedReason: "disabled", archived: [], snapshotted: [], skipped: [], failed: [] };
    }
    const run = this.runSweep(paseo);
    this.inFlight = run;
    try {
      return await run;
    } finally {
      if (this.inFlight === run) this.inFlight = null;
    }
  }

  private async runSweep(paseo: Paseo): Promise<IdleArchiveSweepSummary> {
    const summary: IdleArchiveSweepSummary = {
      archived: [],
      snapshotted: [],
      skipped: [],
      failed: [],
    };
    const host = this.createHost(paseo);

    let inboxState;
    try {
      inboxState = await this.getInboxSnapshot(paseo);
    } catch (error) {
      this.warn("[paseo-ask-inbox] idle-archive aborted: inbox snapshot failed", error);
      return { ...summary, abortedReason: "inbox_snapshot_failed" };
    }
    if (inboxState.incomplete) {
      this.log("[paseo-ask-inbox] idle-archive aborted: inbox scan incomplete");
      return { ...summary, abortedReason: "inbox_scan_incomplete" };
    }

    const annotationState = await this.getPendingAnnotationState().catch(() => ({
      readable: false,
      agentIds: [] as readonly string[],
    }));
    if (!annotationState.readable) {
      this.log("[paseo-ask-inbox] idle-archive aborted: annotation index unreadable");
      return { ...summary, abortedReason: "annotations_unreadable" };
    }
    const pendingAnnotationAgentIds = new Set(annotationState.agentIds);

    const scheduleTargets = await this.listScheduleTargets().catch(() => ({
      readable: false,
      agentIds: new Set<string>(),
      workspaceIds: new Set<string>(),
      cwds: new Set<string>(),
    }));
    if (!scheduleTargets.readable) {
      this.log("[paseo-ask-inbox] idle-archive aborted: schedules unreadable");
      return { ...summary, abortedReason: "schedules_unreadable" };
    }

    const [wsList, agentList, terminalState] = await Promise.all([
      host.listWorkspaces(),
      host.listAgents(),
      host.listActiveTerminals(),
    ]);
    if (!wsList.complete || !agentList.complete) {
      this.log("[paseo-ask-inbox] idle-archive aborted: incomplete workspace/agent pagination");
      return { ...summary, abortedReason: "incomplete_enumeration" };
    }
    if (!terminalState.readable) {
      this.log("[paseo-ask-inbox] idle-archive aborted: terminals unreadable");
      return { ...summary, abortedReason: "terminals_unreadable" };
    }

    const workspaces = wsList.workspaces;
    const grouped = groupAgentsByWorkspace(workspaces, agentList.agents);
    const nowMs = this.now();

    for (const workspace of workspaces) {
      if (this.disposed) break;
      const liveConfig = this.getConfig();
      if (!liveConfig.idleArchiveEnabled) {
        return { ...summary, abortedReason: "disabled_mid_sweep" };
      }

      const evaluation = evaluateWorkspaceProtection({
        workspace,
        agents: grouped.get(workspace.id) ?? [],
        allWorkspaces: workspaces,
        config: liveConfig,
        inboxSnapshot: inboxState.snapshot,
        failedInboxAgentIds: inboxState.failedAgentIds,
        pendingAnnotationAgentIds,
        liveTerminals: terminalState.terminals,
        scheduleTargets,
        nowMs,
      });
      if (!evaluation.eligible) {
        if (evaluation.reason !== "recent") {
          summary.skipped.push({ workspaceId: workspace.id, reason: evaluation.reason });
        }
        continue;
      }

      const expectedDir = normalizePath(workspace.workspaceDirectory);
      const reverifyFresh = async (requireSnapshotEnabled = false): Promise<{
        readonly safe: boolean;
        readonly idleDays: number;
        readonly reason?: string;
      }> => {
        const cfg = this.getConfig();
        if (!cfg.idleArchiveEnabled) return { safe: false, idleDays: 0, reason: "disabled" };
        if (requireSnapshotEnabled && !cfg.idleArchiveSnapshotDirtyWorktrees) {
          return { safe: false, idleDays: 0, reason: "snapshot_disabled" };
        }
        const [freshWs, freshWsList, freshAgentList, freshTerminals, freshInbox, freshAnn, freshSched] =
          await Promise.all([
            host.refreshWorkspace(workspace.id).catch(() => null),
            host.listWorkspaces().catch(() => ({ complete: false, workspaces: [] })),
            host.listAgents().catch(() => ({ complete: false, agents: [] })),
            host.listActiveTerminals().catch(() => ({ readable: false, terminals: [] })),
            this.getInboxSnapshot(paseo).catch(() => null),
            this.getPendingAnnotationState().catch(() => ({ readable: false, agentIds: [] as readonly string[] })),
            this.listScheduleTargets().catch(() => ({
              readable: false,
              agentIds: new Set<string>(),
              workspaceIds: new Set<string>(),
              cwds: new Set<string>(),
            })),
          ]);
        if (
          !freshWs ||
          !freshWsList.complete ||
          !freshAgentList.complete ||
          !freshTerminals.readable ||
          !freshInbox ||
          freshInbox.incomplete ||
          !freshAnn.readable ||
          !freshSched.readable
        ) {
          return { safe: false, idleDays: 0, reason: "fresh_read_failed" };
        }
        if (normalizePath(freshWs.workspaceDirectory) !== expectedDir) {
          return { safe: false, idleDays: 0, reason: "directory_changed" };
        }
        const freshGrouped = groupAgentsByWorkspace([freshWs], freshAgentList.agents);
        const freshMembers = freshGrouped.get(freshWs.id) ?? [];
        const recheck = evaluateWorkspaceProtection({
          workspace: freshWs,
          agents: freshMembers,
          allWorkspaces: freshWsList.workspaces,
          config: cfg,
          inboxSnapshot: freshInbox.snapshot,
          failedInboxAgentIds: freshInbox.failedAgentIds,
          pendingAnnotationAgentIds: new Set(freshAnn.agentIds),
          liveTerminals: freshTerminals.terminals,
          scheduleTargets: freshSched,
          nowMs: this.now(),
        });
        if (!recheck.eligible) {
          return { safe: false, idleDays: 0, reason: recheck.reason };
        }
        // Independent unanswered text-question check without Inbox's 7-day display cutoff.
        for (const member of freshMembers) {
          if (member.background || member.internal) continue;
          const tl = await host.hasUnansweredTimelineQuestion(member);
          if (!tl.readable) {
            return { safe: false, idleDays: 0, reason: "timeline_unreadable" };
          }
          if (tl.pending) {
            return { safe: false, idleDays: 0, reason: "unanswered_timeline_question" };
          }
        }
        return { safe: true, idleDays: recheck.idleDays };
      };

      const prePrepCheck = await reverifyFresh(false);
      if (!prePrepCheck.safe) {
        summary.skipped.push({ workspaceId: workspace.id, reason: prePrepCheck.reason ?? "state_changed" });
        continue;
      }

      let snapshotReceipt: WorktreeSnapshotReceipt | null = null;
      if (isPaseoOwnedWorktree(workspace)) {
        const allowSnapshot = this.getConfig().idleArchiveSnapshotDirtyWorktrees;
        const prep = await this.prepareWorktree(workspace.workspaceDirectory ?? "", {
          allowSnapshot,
          reverifySafe: async () => (await reverifyFresh(true)).safe,
        });
        if (prep.action === "skip") {
          summary.skipped.push({ workspaceId: workspace.id, reason: prep.reason });
          continue;
        }
        if (prep.action === "snapshotted") {
          snapshotReceipt = prep.receipt;
        }
      }

      const finalCheck = await reverifyFresh(false);
      if (!finalCheck.safe) {
        if (snapshotReceipt) {
          await this.rollbackSnapshot(snapshotReceipt).catch((err) => {
            this.warn(`[paseo-ask-inbox] failed to rollback WIP snapshot for ${workspace.id}`, err);
          });
        }
        summary.skipped.push({ workspaceId: workspace.id, reason: finalCheck.reason ?? "state_changed" });
        continue;
      }

      const archivedAtIso = new Date(this.now()).toISOString();
      await host
        .setMetadata(workspace.id, {
          "ask-inbox.idleArchivedAt": archivedAtIso,
          "ask-inbox.idleDays": Math.floor(finalCheck.idleDays),
        })
        .catch(() => {});

      let archiveResult: IdleArchiveArchiveResult;
      try {
        archiveResult = await host.archive(workspace.id);
      } catch (error) {
        // Keep the local snapshot intact when archive outcome is unknown (e.g. RPC timeout after start).
        const message = error instanceof Error ? error.message : String(error);
        this.warn(`[paseo-ask-inbox] idle-archive threw for ${workspace.id}: ${message}`);
        summary.failed.push({ workspaceId: workspace.id, error: message });
        continue;
      }

      const hasWarnings = Array.isArray(archiveResult.warnings) && archiveResult.warnings.length > 0;
      if (archiveResult.error || hasWarnings || !archiveResult.archivedAt) {
        if (snapshotReceipt) {
          await this.rollbackSnapshot(snapshotReceipt).catch((err) => {
            this.warn(`[paseo-ask-inbox] failed to rollback WIP snapshot for ${workspace.id}`, err);
          });
        }
        const message = archiveResult.error ?? (hasWarnings ? "archive_warnings" : "archive_not_confirmed");
        this.warn(`[paseo-ask-inbox] idle-archive blocked for ${workspace.id}: ${message}`);
        summary.failed.push({ workspaceId: workspace.id, error: message });
        continue;
      }

      if (snapshotReceipt) summary.snapshotted.push(workspace.id);
      summary.archived.push(workspace.id);
      this.log(
        `[paseo-ask-inbox] idle-archived ${workspace.projectDisplayName ?? ""}/${workspace.name ?? workspace.id} after ${Math.floor(finalCheck.idleDays)} idle days${snapshotReceipt ? " (wip snapshot)" : ""}`,
      );
    }

    return summary;
  }
}
