import { spawn } from "node:child_process";
import { access, lstat, realpath } from "node:fs/promises";
import { basename, join, resolve, sep } from "node:path";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { residentBot } from "../shared/bot-identity";
import type { HostInboxSnapshot } from "../shared/inbox-snapshot";
import type { AskInboxConfig } from "../shared/settings";
import {
  hasBlockingAgentState,
  hasOpenAgentTab,
  type ScheduleCleanupAgent,
} from "./schedule-cleanup";
import { listActiveScheduleTargets, type ActiveScheduleTargets } from "./schedule-meta";

type Paseo = PluginHandlerContext["paseo"];

export const DAY_MS = 24 * 60 * 60 * 1000;
const MINUTE_MS = 60_000;
const INITIAL_SWEEP_DELAY_MS = 2 * MINUTE_MS;
const MAX_FUTURE_SKEW_MS = 5 * MINUTE_MS;
const GIT_TIMEOUT_MS = 15_000;
const MAX_SNAPSHOT_FILE_BYTES = 10 * 1024 * 1024;
const PAGE_LIMIT = 200;
const MAX_PAGES = 25;

const ACTIVE_WORKSPACE_STATUSES = new Set(["running", "waiting", "needs_input"]);
const GIT_IN_PROGRESS_SENTINELS = [
  "MERGE_HEAD",
  "REBASE_HEAD",
  "CHERRY_PICK_HEAD",
  "BISECT_LOG",
  "rebase-merge",
  "rebase-apply",
] as const;

const REBUILDABLE_IGNORED_SEGMENTS = new Set([
  "node_modules",
  ".next",
  ".turbo",
  ".vite",
  ".cache",
  ".parcel-cache",
  "dist",
  "build",
  "out",
  ".wrangler",
  ".build",
  "deriveddata",
  ".swiftpm",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".venv",
  "coverage",
  ".ds_store",
  "paseo.json",
]);

const SENSITIVE_BASENAME_PATTERNS = [
  /^\.env(?:\..+)?$/i,
  /\.(?:pem|key|p12|pfx|keystore|jks|kdbx)$/i,
  /^id_(?:rsa|ed25519|ecdsa|dsa)(?:\.pub)?$/i,
  /(?:^|[._-])(?:secrets?|credentials?)\.(?:json|ya?ml|toml|env|ini|txt)$/i,
  /^\.(?:npmrc|netrc)$/i,
  /\.(?:sqlite|sqlite3|db)(?:-(?:wal|shm))?$/i,
] as const;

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
  readonly scripts?: ReadonlyArray<{ readonly status?: string | null; readonly running?: boolean }> | null;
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
  listWorkspaces(): Promise<IdleArchiveWorkspace[]>;
  listAgents(): Promise<IdleArchiveAgent[]>;
  listActiveTerminals(): Promise<{ readonly readable: boolean; readonly terminals: IdleArchiveTerminal[] }>;
  refreshWorkspace(workspaceId: string): Promise<IdleArchiveWorkspace | null>;
  setMetadata(workspaceId: string, patch: Record<string, unknown>): Promise<void>;
  archive(workspaceId: string): Promise<IdleArchiveArchiveResult>;
}

export type WorktreePrepOutcome =
  | { readonly action: "clean" }
  | { readonly action: "snapshotted"; readonly prevHead: string; readonly directory: string }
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
  readonly rollbackSnapshot?: (directory: string, prevHead: string) => Promise<void>;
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
  stdinText?: string,
  timeoutMs = GIT_TIMEOUT_MS,
): Promise<ExecResult> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn("git", ["-C", cwd, ...args], {
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill("SIGKILL");
      rejectPromise(new Error(`git ${args[0] ?? ""} timed out`));
    }, timeoutMs);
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
    if (stdinText !== undefined) {
      child.stdin.write(stdinText);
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

function isRunningScript(script: { readonly status?: string | null; readonly running?: boolean }): boolean {
  if (script.running === true) return true;
  const st = (script.status ?? "").toLowerCase();
  return st === "running" || st === "starting" || st === "initializing";
}

function isLiveTerminal(terminal: IdleArchiveTerminal): boolean {
  if (terminal.exitedAt) return false;
  const st = (terminal.status ?? "").toLowerCase();
  return st !== "exited" && st !== "closed" && st !== "stopped";
}

function isRebuildableIgnoredPath(relPath: string): boolean {
  const clean = relPath.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (!clean) return false;
  const segments = clean.split("/");
  for (const seg of segments) {
    if (REBUILDABLE_IGNORED_SEGMENTS.has(seg.toLowerCase())) return true;
  }
  return segments[segments.length - 1]!.toLowerCase().endsWith(".tsbuildinfo");
}

export function isSensitiveSnapshotPath(relPath: string): boolean {
  const clean = relPath.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (!clean) return true;
  const base = basename(clean);
  if (SENSITIVE_BASENAME_PATTERNS.some((pattern) => pattern.test(base))) return true;
  return false;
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

async function validateSnapshotPaths(
  directory: string,
  dirtyPaths: readonly string[],
): Promise<string | null> {
  const rootReal = await realpath(directory);
  const rootPrefix = rootReal.endsWith(sep) ? rootReal : `${rootReal}${sep}`;

  // Reject any submodule entry in the index.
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
      // Deleted tracked files won't exist on disk; allow deletion snapshots.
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

  try {
    if (await hasGitOperationInProgress(directory)) {
      return { action: "skip", reason: "git_operation_in_progress" };
    }

    const symRef = await runGit(directory, ["symbolic-ref", "-q", "HEAD"]);
    const isDetached = symRef.code !== 0;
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
    for (const entry of entries) {
      if (entry.x === "!" && entry.y === "!") {
        if (!isRebuildableIgnoredPath(entry.path)) {
          return { action: "skip", reason: "ignored_files" };
        }
        continue;
      }
      if (isConflictCode(entry.x, entry.y)) {
        return { action: "skip", reason: "git_conflict" };
      }
      dirtyPaths.add(entry.path);
      if (entry.origPath) dirtyPaths.add(entry.origPath);
    }

    if (dirtyPaths.size === 0) {
      return { action: "clean" };
    }

    if (!options.allowSnapshot || isDetached) {
      return { action: "skip", reason: isDetached ? "detached_dirty" : "dirty" };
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

    const addRes = await runGit(
      directory,
      ["add", "-A", "--pathspec-from-file=-", "--pathspec-file-nul"],
      `${scannedList.join("\0")}\0`,
    );
    if (addRes.code !== 0) {
      await runGit(directory, ["reset", "--mixed", "HEAD"]).catch(() => {});
      return { action: "skip", reason: "git_add_failed" };
    }

    // Ensure no concurrent file appeared or remained unstaged after staging exact scanned paths.
    const postAddStatus = await runGit(directory, [
      "status",
      "--porcelain=v1",
      "-z",
      "--untracked-files=all",
      "--ignore-submodules=none",
    ]);
    if (postAddStatus.code !== 0) {
      await runGit(directory, ["reset", "--mixed", "HEAD"]).catch(() => {});
      return { action: "skip", reason: "git_error" };
    }
    for (const entry of parsePorcelainV1Z(postAddStatus.stdout)) {
      if (entry.x === "?" || entry.y !== " ") {
        await runGit(directory, ["reset", "--mixed", "HEAD"]).catch(() => {});
        return { action: "skip", reason: "concurrent_change" };
      }
    }

    // Verify staged files match scanned paths and staged blob sizes stay within limit.
    const cachedNames = await runGit(directory, ["diff", "--cached", "--name-only", "-z"]);
    if (cachedNames.code !== 0) {
      await runGit(directory, ["reset", "--mixed", "HEAD"]).catch(() => {});
      return { action: "skip", reason: "git_error" };
    }
    const stagedFiles = cachedNames.stdout.split("\0").filter(Boolean);
    if (stagedFiles.length === 0) {
      return { action: "clean" };
    }
    const allowedSet = new Set(scannedList);
    for (const staged of stagedFiles) {
      if (!allowedSet.has(staged) || isSensitiveSnapshotPath(staged)) {
        await runGit(directory, ["reset", "--mixed", "HEAD"]).catch(() => {});
        return { action: "skip", reason: "staged_mismatch" };
      }
      const sizeRes = await runGit(directory, ["cat-file", "-s", `:${staged}`]);
      if (sizeRes.code === 0) {
        const blobBytes = Number.parseInt(sizeRes.stdout.trim(), 10);
        if (!Number.isFinite(blobBytes) || blobBytes > MAX_SNAPSHOT_FILE_BYTES) {
          await runGit(directory, ["reset", "--mixed", "HEAD"]).catch(() => {});
          return { action: "skip", reason: "oversized_blob" };
        }
      }
    }

    const commitRes = await runGit(directory, [
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "user.name=Paseo Idle Archive",
      "-c",
      "user.email=paseo-idle-archive@local",
      "commit",
      "--no-verify",
      "--no-gpg-sign",
      "-m",
      "wip: auto-snapshot before idle archive",
    ]);
    if (commitRes.code !== 0) {
      await runGit(directory, ["reset", "--mixed", "HEAD"]).catch(() => {});
      return { action: "skip", reason: "git_commit_failed" };
    }

    const finalStatus = await runGit(directory, [
      "status",
      "--porcelain=v1",
      "-z",
      "--untracked-files=all",
      "--ignore-submodules=none",
    ]);
    if (finalStatus.code !== 0 || parsePorcelainV1Z(finalStatus.stdout).length > 0) {
      await runGit(directory, ["reset", "--mixed", prevHead]).catch(() => {});
      return { action: "skip", reason: "post_commit_dirty" };
    }

    return { action: "snapshotted", prevHead, directory };
  } catch {
    return { action: "skip", reason: "git_error" };
  }
}

export async function rollbackWorktreeSnapshot(directory: string, prevHead: string): Promise<void> {
  await runGit(directory, ["reset", "--mixed", prevHead]);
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
        cursor = page.pageInfo.hasMore ? (page.pageInfo.nextCursor ?? undefined) : undefined;
        if (!cursor) break;
      }
      return entries;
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
        cursor = page.pageInfo.hasMore ? (page.pageInfo.nextCursor ?? undefined) : undefined;
        if (!cursor) break;
      }
      return entries;
    },
    async listActiveTerminals() {
      const terminalsApi = (
        paseo as unknown as {
          terminals?: {
            list?: (input?: unknown) => Promise<{
              entries?: IdleArchiveTerminal[];
              terminals?: IdleArchiveTerminal[];
            }>;
          };
        }
      ).terminals;
      if (typeof terminalsApi?.list !== "function") {
        return { readable: true, terminals: [] };
      }
      try {
        const result = await terminalsApi.list({});
        const list = Array.isArray(result?.entries)
          ? result.entries
          : Array.isArray(result?.terminals)
            ? result.terminals
            : [];
        return { readable: true, terminals: list };
      } catch {
        return { readable: false, terminals: [] };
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

  if (workspace.archivedAt) return { eligible: false, reason: "archived" };
  if (workspace.archivingAt) return { eligible: false, reason: "archiving" };
  if (workspace.pinnedAt) return { eligible: false, reason: "pinned" };
  if (workspace.status && ACTIVE_WORKSPACE_STATUSES.has(workspace.status)) {
    return { eligible: false, reason: `status_${workspace.status}` };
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
    const run = this.runSweep(paseo, config);
    this.inFlight = run;
    try {
      return await run;
    } finally {
      if (this.inFlight === run) this.inFlight = null;
    }
  }

  private async runSweep(paseo: Paseo, config: AskInboxConfig): Promise<IdleArchiveSweepSummary> {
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
    }));
    if (!scheduleTargets.readable) {
      this.log("[paseo-ask-inbox] idle-archive aborted: schedules unreadable");
      return { ...summary, abortedReason: "schedules_unreadable" };
    }

    const [workspaces, agents, terminalState] = await Promise.all([
      host.listWorkspaces(),
      host.listAgents(),
      host.listActiveTerminals(),
    ]);
    if (!terminalState.readable) {
      this.log("[paseo-ask-inbox] idle-archive aborted: terminals unreadable");
      return { ...summary, abortedReason: "terminals_unreadable" };
    }

    const grouped = groupAgentsByWorkspace(workspaces, agents);
    const nowMs = this.now();

    for (const workspace of workspaces) {
      if (this.disposed) break;
      const evaluation = evaluateWorkspaceProtection({
        workspace,
        agents: grouped.get(workspace.id) ?? [],
        allWorkspaces: workspaces,
        config,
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

      const reverifyFresh = async (): Promise<{
        readonly safe: boolean;
        readonly idleDays: number;
        readonly reason?: string;
      }> => {
        const [freshWs, freshAgents, freshTerminals, freshInbox, freshAnn, freshSched] =
          await Promise.all([
            host.refreshWorkspace(workspace.id).catch(() => null),
            host.listAgents().catch(() => null),
            host.listActiveTerminals().catch(() => ({ readable: false, terminals: [] })),
            this.getInboxSnapshot(paseo).catch(() => null),
            this.getPendingAnnotationState().catch(() => ({ readable: false, agentIds: [] as readonly string[] })),
            this.listScheduleTargets().catch(() => ({
              readable: false,
              agentIds: new Set<string>(),
              workspaceIds: new Set<string>(),
            })),
          ]);
        if (
          !freshWs ||
          !freshAgents ||
          !freshTerminals.readable ||
          !freshInbox ||
          freshInbox.incomplete ||
          !freshAnn.readable ||
          !freshSched.readable
        ) {
          return { safe: false, idleDays: 0, reason: "fresh_read_failed" };
        }
        const freshGrouped = groupAgentsByWorkspace([freshWs], freshAgents);
        const recheck = evaluateWorkspaceProtection({
          workspace: freshWs,
          agents: freshGrouped.get(freshWs.id) ?? [],
          allWorkspaces: workspaces,
          config: this.getConfig(),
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
        return { safe: true, idleDays: recheck.idleDays };
      };

      let snapshotInfo: { readonly prevHead: string; readonly directory: string } | null = null;
      if (isPaseoOwnedWorktree(workspace)) {
        const prep = await this.prepareWorktree(workspace.workspaceDirectory ?? "", {
          allowSnapshot: config.idleArchiveSnapshotDirtyWorktrees,
          reverifySafe: async () => (await reverifyFresh()).safe,
        });
        if (prep.action === "skip") {
          summary.skipped.push({ workspaceId: workspace.id, reason: prep.reason });
          continue;
        }
        if (prep.action === "snapshotted") {
          snapshotInfo = { prevHead: prep.prevHead, directory: prep.directory };
        }
      }

      const finalCheck = await reverifyFresh();
      if (!finalCheck.safe) {
        if (snapshotInfo) {
          await this.rollbackSnapshot(snapshotInfo.directory, snapshotInfo.prevHead).catch((err) => {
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
        if (snapshotInfo) {
          await this.rollbackSnapshot(snapshotInfo.directory, snapshotInfo.prevHead).catch((err) => {
            this.warn(`[paseo-ask-inbox] failed to rollback WIP snapshot for ${workspace.id}`, err);
          });
        }
        const message = error instanceof Error ? error.message : String(error);
        this.warn(`[paseo-ask-inbox] idle-archive failed for ${workspace.id}: ${message}`);
        summary.failed.push({ workspaceId: workspace.id, error: message });
        continue;
      }

      const hasWarnings = Array.isArray(archiveResult.warnings) && archiveResult.warnings.length > 0;
      if (archiveResult.error || hasWarnings || !archiveResult.archivedAt) {
        if (snapshotInfo) {
          await this.rollbackSnapshot(snapshotInfo.directory, snapshotInfo.prevHead).catch((err) => {
            this.warn(`[paseo-ask-inbox] failed to rollback WIP snapshot for ${workspace.id}`, err);
          });
        }
        const message = archiveResult.error ?? (hasWarnings ? "archive_warnings" : "archive_not_confirmed");
        this.warn(`[paseo-ask-inbox] idle-archive blocked for ${workspace.id}: ${message}`);
        summary.failed.push({ workspaceId: workspace.id, error: message });
        continue;
      }

      if (snapshotInfo) summary.snapshotted.push(workspace.id);
      summary.archived.push(workspace.id);
      this.log(
        `[paseo-ask-inbox] idle-archived ${workspace.projectDisplayName ?? ""}/${workspace.name ?? workspace.id} after ${Math.floor(finalCheck.idleDays)} idle days${snapshotInfo ? " (wip snapshot)" : ""}`,
      );
    }

    return summary;
  }
}
