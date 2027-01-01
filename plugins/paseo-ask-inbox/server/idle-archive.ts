import { writeHealth } from "./health-file";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { access, constants, lstat, opendir, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { residentBot } from "../shared/bot-identity";
import type { HostInboxSnapshot } from "../shared/inbox-snapshot";
import { extractParentAgentLink } from "../shared/project-classifier";
import { extractPendingReplyFromTimeline } from "../shared/question-parser";
import type { AskInboxConfig } from "../shared/settings";
import { isSensitivePath } from "./file-reader";
import { latestActivityMs } from "./inbox-indexer";
import { confirmedParentArchive } from "./idle-archive-orphans";
import { blockingAgentReason, hasBlockingAgentState, hasRetentionLabel, type ArchiveAgent, type IdleWorkspaceAgents } from "./archive-agent";
import type { ProjectedTimelineRow } from "../shared/types";
import { listActiveScheduleTargets, type ActiveScheduleTargets } from "./schedule-meta";

type Paseo = PluginHandlerContext["paseo"];

export const DAY_MS = 24 * 60 * 60 * 1000;
const MINUTE_MS = 60_000;
const INITIAL_SWEEP_DELAY_MS = 2 * MINUTE_MS;
const MAX_FUTURE_SKEW_MS = 5 * MINUTE_MS;
const GIT_TIMEOUT_MS = 15_000;
const MAX_SNAPSHOT_FILE_BYTES = 10 * 1024 * 1024;
const MAX_INSPECTED_IGNORED_ENTRIES = 25_000;
const MAX_IGNORED_DEPTH = 64;
const MAX_GIT_OUTPUT = 16 * 1024 * 1024;
const PAGE_LIMIT = 200;
const MAX_PAGES = 25;
const MAX_RETAINED_WORKSPACES = 64;

const GIT_IN_PROGRESS_SENTINELS = [
  "MERGE_HEAD",
  "CHERRY_PICK_HEAD",
  "REVERT_HEAD",
  "sequencer",
  "index.lock",
  "BISECT_LOG",
  "rebase-merge",
  "rebase-apply",
  "REBASE_HEAD",
] as const;

const LOCAL_DB_FILE_PATTERN =
  /\.(?:sqlite3?|db3?|s3db|duckdb)(?:[-.](?:wal|shm|journal|bak))?$/i;

export interface IdleArchiveScript {
  readonly lifecycle?: string | null;
  readonly status?: string | null;
  readonly running?: boolean;
}

export interface IdleArchiveWorkspace {
  readonly id: string;
  readonly projectId?: string | null;
  readonly isPaseoOwnedDirectory?: boolean;
  readonly name?: string | null;
  readonly title?: string | null;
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
  readonly waitingOn?: number;
  readonly scripts?: readonly IdleArchiveScript[] | null;
  readonly activityAt?: string | null;
  readonly statusEnteredAt?: string | null;
  readonly lastUserMessageAt?: string | null;
  readonly createdAt?: string | null;
  readonly metadata?: Readonly<Record<string, unknown>> | null;
}

export type IdleArchiveAgent = ArchiveAgent;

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
  hasUnansweredTimelineQuestion(agent: IdleArchiveAgent, idleWorkspace?: IdleWorkspaceAgents): Promise<{
    readonly readable: boolean;
    readonly pending: boolean;
    readonly activityMs?: number;
  }>;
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

interface ArchiveBlocker {
  readonly reason: string;
  readonly detail?: string;
}

export type WorktreePrepOutcome =
  | { readonly action: "clean" }
  | { readonly action: "snapshotted"; readonly receipt: WorktreeSnapshotReceipt }
  | ({ readonly action: "skip" } & ArchiveBlocker);

export interface IdleArchiveSweepSummary {
  readonly abortedReason?: string;
  readonly archived: string[];
  readonly archivedOrphans: string[];
  readonly snapshotted: string[];
  readonly skipped: Array<{ readonly workspaceId: string } & ArchiveBlocker>;
  readonly failed: Array<{ readonly workspaceId: string; readonly error: string }>;
}

export interface IdleArchiveDeps {
  readonly dataDir?: string;
  readonly paseoHome?: string;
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
  readonly getActiveSecretState?: () => Promise<{
    readonly readable: boolean;
    readonly agentIds: readonly string[];
    readonly workspaceIds: readonly string[];
  }>;
  readonly getActiveOutboxState?: () => Promise<{
    readonly readable: boolean;
    readonly agentIds: readonly string[];
  }>;
  readonly getProtectedBotWorkspaceIds?: () => ReadonlySet<string>;
  readonly listScheduleTargets?: () => Promise<ActiveScheduleTargets>;
  readonly beforeSweep?: (paseo: Paseo) => Promise<void>;
  readonly onCorruptScheduleAbort?: (consecutiveAborts: number, offendingFiles: readonly string[]) => void;
  readonly onSweepHealthy?: () => void;
  readonly createHost?: (paseo: Paseo) => IdleArchiveHost;
  readonly prepareWorktree?: typeof prepareWorktreeForArchive;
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
      if (settled) return;
      if (stdout.length + chunk.length > MAX_GIT_OUTPUT) {
        settled = true;
        clearTimeout(timer);
        child.kill("SIGKILL");
        rejectPromise(new Error("Git output exceeded the archive inspection budget"));
        return;
      }
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      if (stderr.length < MAX_GIT_OUTPUT) stderr += chunk;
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

function isLocalCheckout(workspace: IdleArchiveWorkspace): boolean {
  return !!workspace.projectId && !workspace.isPaseoOwnedDirectory && !workspace.worktreeSlug &&
    (workspace.workspaceKind === "directory" || workspace.workspaceKind === "local_checkout");
}

function isPersonalAssistantsBotsRoot(directory: string | null | undefined): boolean {
  const normalized = normalizePath(directory).replace(/\\/g, "/");
  return (
    normalized.endsWith("/plugin-data/personal-assistants/bots") ||
    normalized.includes("/plugin-data/paseo-ask-inbox/bots/") ||
    normalized.endsWith("/plugin-data/paseo-ask-inbox/bots")
  );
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

function isPrivateFilePath(relPath: string): boolean {
  const clean = relPath.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (!clean) return true;
  const normalized = join(sep, clean);
  return isSensitivePath(normalized) || basename(normalized).toLowerCase().startsWith(".env");
}

export function isSensitiveSnapshotPath(relPath: string): boolean {
  return isPrivateFilePath(relPath) || LOCAL_DB_FILE_PATTERN.test(relPath.replace(/[\\/]+$/, ""));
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
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function gitOperationBlocker(directory: string): Promise<string | null> {
  const gitDirRes = await runGit(directory, ["rev-parse", "--git-dir"]);
  const rawGitDir = gitDirRes.stdout.trim();
  if (gitDirRes.code !== 0 || !rawGitDir) return "git_dir_unreadable";
  const gitDir = resolve(directory, rawGitDir);
  for (const sentinel of GIT_IN_PROGRESS_SENTINELS) {
    try {
      await lstat(join(gitDir, sentinel));
      return sentinel;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return null;
}

// A conflict resolution can rewrite the patch itself. Follow only subsequent
// commits and amendments, never a reset or a different rewrite of the branch.
async function isFinishedRebase(directory: string, branchRef: string): Promise<boolean> {
  const path = await runGit(directory, ["rev-parse", "--git-path", "REBASE_HEAD"]);
  if (path.code !== 0 || !path.stdout.trim()) return false;
  const marker = resolve(directory, path.stdout.trim());
  const info = await lstat(marker);
  if (!info.isFile() || info.size > 65) return false;
  const old = (await readFile(marker, "utf8")).trim();
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(old)) return false;
  const contained = await runGit(directory, ["merge-base", "--is-ancestor", old, "HEAD"]);
  if (contained.code === 0) return true;
  if (contained.code !== 1 || !branchRef.startsWith("refs/heads/")) return false;
  const history = await runGit(directory, ["reflog", "show", "-64", "--format=%H%x09%gs", branchRef]);
  if (history.code !== 0) return false;
  const entries = history.stdout.trimEnd().split("\n").map(line => line.split("\t"));
  const finish = entries.findIndex(([, message]) =>
    !message?.startsWith("commit: ") && !message?.startsWith("commit (amend): "));
  if (!entries[finish]?.[1]?.startsWith("rebase (finish): " + branchRef + " onto ")) return false;
  const priorTip = entries[finish + 1]?.[0];
  return !!priorTip && (await runGit(directory, ["merge-base", "--is-ancestor", old, priorTip])).code === 0;
}

const BUILD_OUTPUT_DIRS = new Set([".build", ".swiftpm", "DerivedData", ".next", ".turbo", "dist"]);

// Despite the extension this Xcode output is a plist of test durations.
// Accept only that structure, never SQLite or other data with the same name.
async function isXcodeTestTimings(file: string): Promise<boolean> {
  if ((await lstat(file)).size > MAX_SNAPSHOT_FILE_BYTES) return false;
  const xml = (await readFile(file, "utf8")).trim().replace(/>\s+</g, "><");
  const header = '<?xml version="1.0" encoding="UTF-8"?>' +
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">' +
    '<plist version="1.0"><dict><key>FormatVersion</key><integer>1</integer><key>Store</key>';
  const footer = "</dict></plist>";
  if (!xml.startsWith(header) || !xml.endsWith(footer)) return false;
  const store = xml.slice(header.length, -footer.length);
  if (store === "<dict/>") return true;
  if (!store.startsWith("<dict>")) return false;

  // Test identifiers can include nested suites. Only timing records may end a path.
  const identifier = /<key>[^<>]+<\/key><dict>/y;
  const timing = /<key>mrnet<\/key><real>\d+(?:\.\d+)?(?:[Ee][+-]?\d+)?<\/real><\/dict>/y;
  let offset = "<dict>".length;
  function readGroup(depth: number): boolean {
    if (depth > MAX_IGNORED_DEPTH) return false;
    timing.lastIndex = offset;
    if (depth >= 2 && timing.test(store)) {
      offset = timing.lastIndex;
      return true;
    }
    const start = offset;
    while (!store.startsWith("</dict>", offset)) {
      identifier.lastIndex = offset;
      if (!identifier.test(store)) return false;
      offset = identifier.lastIndex;
      if (!readGroup(depth + 1)) return false;
    }
    if (offset === start) return false;
    offset += "</dict>".length;
    return true;
  }
  return readGroup(0) && offset === store.length;
}

async function isBuildDatabase(root: string, path: string): Promise<boolean> {
  if (/(?:^|\/)DerivedData\/TestResults\/metadata\.db$/.test(path)) {
    return isXcodeTestTimings(join(root, path));
  }
  const database = path.replace(/-(?:wal|shm|journal)$/, "");
  if (!/(?:^|\/)\.build\/build\.db$/.test(database) &&
      !/(?:^|\/)(?:\.build|DerivedData)\/(?:[^/]+\/)*Intermediates\.noindex\/XCBuildData\/build\.db$/.test(database)) {
    return false;
  }
  if (database === path) return true;
  // Only the regular build database can establish ownership of a SQLite sidecar.
  const file = join(root, database);
  const entry = await lstat(file);
  if (!entry.isFile() || !(entry.mode & 0o444)) return false;
  await access(file, constants.R_OK);
  return true;
}

// Git can report a whole ignored directory or just its children. Stream both forms
// and keep checking hazards even in output that need not count against the ordinary scan.
async function ignoredEntryBlocker(directory: string, paths: readonly string[]): Promise<string | null> {
  if (!paths.length) return null;
  const root = await realpath(directory);
  let inspected = 0;

  async function visit(path: string, output: boolean): Promise<string | null> {
    const segments = path.split("/");
    if (segments.length > MAX_IGNORED_DEPTH) return "depth_limit";
    if (path.includes("\uFFFD") || segments.some(part => !part || part === "." || part === "..")) return "invalid_path";
    if (!output && ++inspected > MAX_INSPECTED_IGNORED_ENTRIES) return "entry_limit";
    const fullPath = join(root, path);
    const entry = await lstat(fullPath);
    if (segments.some(part => part.toLowerCase() === ".git")) return "nested_repository";
    if (isPrivateFilePath(path)) return "sensitive_path";
    if (LOCAL_DB_FILE_PATTERN.test(path) && (!entry.isFile() || !(await isBuildDatabase(root, path)))) {
      return "local_database";
    }

    if (entry.isSymbolicLink()) {
      if (BUILD_OUTPUT_DIRS.has(basename(fullPath)) || basename(fullPath) === "node_modules") return "unsafe_link";
      const target = await realpath(fullPath);
      if (!target.startsWith(root + sep) || isSensitiveSnapshotPath(relative(root, target))) return "unsafe_link";
      const linked = await lstat(target);
      if (!linked.isFile()) {
        // SwiftPM aliases the selected product directory. Never traverse a directory link.
        const cache = dirname(fullPath);
        if (!linked.isDirectory() || basename(cache) !== ".build" || !/^(debug|release)$/.test(basename(fullPath)) ||
            !target.startsWith(cache + sep) || await realpath(cache) !== cache) return "unsafe_link";
      }
      if (!(linked.mode & 0o444)) return "unreadable";
    } else if (!entry.isFile() && !entry.isDirectory()) {
      return "special_file";
    }
    if (!(entry.mode & 0o444)) return "unreadable";
    await access(fullPath, constants.R_OK);
    if (!entry.isDirectory()) return null;
    if (await realpath(fullPath) !== fullPath) return "unsafe_link";
    const name = basename(fullPath);
    if (name === "node_modules") return null;
    const generated = output || BUILD_OUTPUT_DIRS.has(name) ||
      (name === "tmp" && basename(dirname(fullPath)) === ".wrangler");
    for await (const child of await opendir(fullPath)) {
      const blocker = await visit(path + "/" + child.name, generated);
      if (blocker) return blocker;
    }
    return null;
  }

  try {
    for (const raw of paths) {
      const path = raw.replace(/\/$/, "");
      const parents = path.split("/").slice(0, -1);
      let parent = root;
      let output = false;
      for (const part of parents) {
        if (!part || part === "." || part === "..") return "invalid_path";
        parent = join(parent, part);
        if (!BUILD_OUTPUT_DIRS.has(part)) continue;
        const dir = await lstat(parent);
        if (!dir.isDirectory() || await realpath(parent) !== parent) return "unsafe_link";
        if (!(dir.mode & 0o444)) return "unreadable";
        await access(parent, constants.R_OK);
        output = true;
      }
      if (parent !== root && await realpath(parent) !== parent) return "unsafe_link";
      const blocker = await visit(path, output);
      if (blocker) return blocker;
    }
    return null;
  } catch {
    return "unreadable";
  }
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

// A squash can have a different parent and commit ID. Require the entire
// base-to-tip delta in one default-branch commit, including paths, modes and
// both blob IDs. Patch IDs alone would conflate whitespace changes.
async function mergedDetachedTip(directory: string, head: string): Promise<boolean> {
  const upstream = await runGit(directory, ["rev-parse", "--verify", "refs/remotes/origin/HEAD^{commit}"]);
  if (upstream.code !== 0) return false;
  const tip = upstream.stdout.trim();
  const common = await runGit(directory, ["merge-base", "--all", head, tip]);
  const base = common.stdout.trim();
  if (common.code !== 0 || !/^[0-9a-f]+$/.test(base)) return false;
  if (base === head) return true;

  const raw = ["--raw", "-z", "--no-abbrev", "--no-renames", "--ignore-submodules=none", "--no-ext-diff", "--no-textconv"];
  const delta = await runGit(directory, ["diff", ...raw, base, head, "--"]);
  if (delta.code !== 0 || delta.stderr || !delta.stdout || delta.stdout.includes("\uFFFD")) return false;
  // A double NUL cannot occur inside a raw diff. Mark every commit explicitly
  // so an empty commit cannot add a terminator to an adjacent diff.
  const history = await runGit(directory, [
    "log", ...raw, "--first-parent", "--no-merges", "--format=%x00%x00commit", base + ".." + tip, "--",
  ]);
  return history.code === 0 && !history.stderr && history.stdout.split("\0\0commit\0").includes("\n" + delta.stdout);
}

// Validate the immutable snapshot, not the working copy that was scanned
// before git add. Only a workspace version copied from its committed manifest
// can pass. Dependency resolution, file modes and other local edits cannot.
async function isBunWorkspaceVersionRefresh(directory: string, head: string, tree: string): Promise<boolean> {
  const changes = await runGit(directory, ["diff", "--raw", "--no-abbrev", "--no-renames", "-z", head, tree, "--"]);
  const match = /^:100644 100644 ([a-f0-9]+) ([a-f0-9]+) M\0bun\.lock\0$/.exec(changes.stdout);
  if (changes.code !== 0 || !match) return false;
  const [before, after] = await Promise.all(match.slice(1).map(oid => runGit(directory, ["cat-file", "blob", oid])));
  if (before.code || after.code || before.stdout.includes("\uFFFD") || after.stdout.includes("\uFFFD")) return false;
  const oldLines = before.stdout.split("\n");
  const lines = after.stdout.split("\n");
  if (lines.length !== oldLines.length) return false;
  const start = lines.indexOf('  "workspaces": {');
  const end = lines.indexOf("  },", start);
  if (start < 0 || end < 0) return false;
  const versionLine = /^      "version": "([^"]+)",$/;
  let refreshed = false;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i] === oldLines[i]) continue;
    if (i < start + 3 || i >= end) return false;
    const workspace = /^    "([\w@./-]+)": \{$/.exec(lines[i - 2]!)?.[1];
    const name = /^      "name": "([^"]+)",$/.exec(lines[i - 1]!)?.[1];
    const version = versionLine.exec(lines[i]!)?.[1];
    if (!workspace || workspace.split("/").some(part => !part || part === "." || part === "..") ||
        !name || !version || !versionLine.test(oldLines[i]!)) return false;
    const manifest = await runGit(directory, ["cat-file", "blob", head + ":" + workspace + "/package.json"]);
    if (manifest.code !== 0) return false;
    const pkg = JSON.parse(manifest.stdout);
    if (pkg.name !== name || pkg.version !== version) return false;
    refreshed = true;
  }
  return refreshed;
}

interface WorktreePrepOptions {
  readonly allowSnapshot: boolean;
  readonly reverifySafe: () => Promise<boolean>;
  readonly expectedDetachedSnapshot?: string;
}

export async function prepareWorktreeForArchive(
  directory: string,
  options: WorktreePrepOptions,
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
    const operation = await gitOperationBlocker(directory);
    if (operation && operation !== "REBASE_HEAD") {
      return { action: "skip", reason: "git_operation_in_progress", detail: operation };
    }

    const symRef = await runGit(directory, ["symbolic-ref", "-q", "HEAD"]);
    if (symRef.code !== 0 && symRef.code !== 1) return { action: "skip", reason: "git_error" };
    const isDetached = symRef.code === 1;
    const branchRef = isDetached ? "HEAD" : symRef.stdout.trim();
    const headRes = await runGit(directory, ["rev-parse", "--verify", "HEAD"]);
    const prevHead = headRes.stdout.trim();
    if (headRes.code !== 0 || !prevHead) return { action: "skip", reason: "unborn_head" };
    if (options.expectedDetachedSnapshot && (!isDetached || prevHead !== options.expectedDetachedSnapshot)) {
      return { action: "skip", reason: "state_changed" };
    }

    const statusRes = await runGit(directory, [
      "status",
      "--porcelain=v1",
      "-z",
      "--untracked-files=all",
      "--ignore-submodules=none",
      "--ignored=matching",
    ]);
    if (statusRes.code !== 0 || statusRes.stderr.trim() || statusRes.stdout.includes("\uFFFD")) {
      return { action: "skip", reason: "git_error" };
    }

    const entries = parsePorcelainV1Z(statusRes.stdout);
    const ignoredPaths: string[] = [];
    const dirtyPaths = new Set<string>();
    let hasPreStaged = false;
    for (const entry of entries) {
      if (entry.x === "!" && entry.y === "!") {
        ignoredPaths.push(entry.path);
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

    const detail = await ignoredEntryBlocker(directory, ignoredPaths);
    if (detail) return { action: "skip", reason: "ignored_files", detail };

    if (operation === "REBASE_HEAD" && (dirtyPaths.size || isDetached || !(await isFinishedRebase(directory, branchRef)))) {
      return { action: "skip", reason: "git_operation_in_progress", detail: operation };
    }
    if (isDetached && !options.expectedDetachedSnapshot) {
      const refs = await runGit(directory, [
        "for-each-ref", "--count=1", "--contains", prevHead, "refs/heads", "refs/remotes",
      ]);
      if (refs.code !== 0 || refs.stderr) return { action: "skip", reason: "git_error" };
      const referenced = !!refs.stdout.trim();
      if ((!referenced || dirtyPaths.size) && !(await mergedDetachedTip(directory, prevHead))) {
        return { action: "skip", reason: referenced ? "detached_dirty" : "detached_unreferenced" };
      }
    }
    if (dirtyPaths.size === 0) return { action: "clean" };
    if (isDetached && (!options.allowSnapshot || dirtyPaths.size !== 1 || !dirtyPaths.has("bun.lock"))) {
      return { action: "skip", reason: "detached_dirty" };
    }
    if (!options.allowSnapshot || (!isDetached && !branchRef.startsWith("refs/heads/"))) {
      return { action: "skip", reason: "dirty" };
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
    if (isDetached && !(await isBunWorkspaceVersionRefresh(directory, prevHead, treeOid))) {
      return { action: "skip", reason: "detached_dirty" };
    }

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

    // Paseo pins the archived HEAD in refs/paseo/kept-commits before worktree
    // removal. Never follow a concurrent checkout through a symbolic HEAD.
    if (isDetached && (await runGit(directory, ["symbolic-ref", "-q", "HEAD"])).code !== 1) {
      return { action: "skip", reason: "state_changed" };
    }
    const updateRefRes = await runGit(directory, [
      "update-ref", "--no-deref",
      "-m",
      "wip: auto-snapshot before idle archive",
      branchRef,
      newHead,
      prevHead,
    ]);
    if (updateRefRes.code !== 0) {
      return { action: "skip", reason: "concurrent_branch_update" };
    }

    // A two-tree merge refuses to replace conflicting staged edits made during the snapshot.
    const syncIdxRes = await runGit(directory, ["read-tree", "-i", "-m", prevHead, newHead]);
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
  if (receipt.branchRef === "HEAD" &&
      (await runGit(receipt.directory, ["symbolic-ref", "-q", "HEAD"])).code !== 1) return;
  const res = await runGit(receipt.directory, [
    "update-ref", "--no-deref",
    "-m",
    "wip: rollback idle archive snapshot",
    receipt.branchRef,
    receipt.prevHead,
    receipt.newHead,
  ]);
  if (res.code === 0) {
    await runGit(receipt.directory, ["read-tree", "-i", "-m", receipt.newHead, receipt.prevHead]).catch(() => {});
  }
}

export function createArchiveHost(paseo: Paseo): IdleArchiveHost {
  return {
    async listWorkspaces() {
      const entries: IdleArchiveWorkspace[] = [];
      let cursor: string | undefined;
      for (let pageIndex = 0; pageIndex < MAX_PAGES; pageIndex += 1) {
        const page = await paseo.workspaces.list({
          includeBackground: true,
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
          includeBackground: true,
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
    async hasUnansweredTimelineQuestion(agent, idleWorkspace) {
      try {
        const page = await paseo.agents.ref(agent.id).timeline.refetch({
          direction: "tail",
          projection: "projected",
          wholeTurns: true,
        });
        if (!page || page.error || page.gap || page.staleCursor || !Array.isArray(page.entries)) {
          return { readable: false, pending: true };
        }
        const liveAgent = page.agent ?? (await paseo.agents.ref(agent.id).refresh())?.agent;
        if (!liveAgent || liveAgent.id !== agent.id || liveAgent.archivedAt || liveAgent.workspaceId !== agent.workspaceId) {
          return { readable: false, pending: true };
        }
        const parent = extractParentAgentLink(agent);
        const currentParent = extractParentAgentLink(liveAgent);
        if (residentBot(liveAgent) || hasBlockingAgentState(liveAgent, { idleWorkspace }) ||
            parent?.parentAgentId !== currentParent?.parentAgentId || parent?.parentServerId !== currentParent?.parentServerId ||
            liveAgent.lastUserMessageAt !== agent.lastUserMessageAt || liveAgent.updatedAt !== agent.updatedAt) {
          return { readable: true, pending: true };
        }
        const rows = page.entries as unknown as ProjectedTimelineRow[];
        const rawLastUser = liveAgent.lastUserMessageAt ?? agent.lastUserMessageAt;
        const lastUserMs = rawLastUser ? Date.parse(rawLastUser) : 0;
        const pending = extractPendingReplyFromTimeline(
          rows,
          Number.isFinite(lastUserMs) ? lastUserMs : 0,
        );
        return { readable: true, pending: pending !== null, activityMs: latestActivityMs(rows) };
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
    agents.length ? null : workspace.statusEnteredAt,
    workspace.lastUserMessageAt,
    workspace.createdAt,
    indexedActivityMs,
  ];
  // Never let a clock fault masquerade as an ordinary storage refresh.
  if ([workspace.statusEnteredAt, ...agents.map(a => a.updatedAt)]
      .some(at => at && Date.parse(at) > nowMs + MAX_FUTURE_SKEW_MS)) {
    return { ok: false, reason: "future_timestamp" };
  }
  for (const agent of agents) {
    rawTimestamps.push(agent.lastUserMessageAt, agent.createdAt, agent.attentionTimestamp);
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

type ArchiveReaders = Pick<
  IdleArchiveDeps,
  | "getInboxSnapshot"
  | "getPendingAnnotationState"
  | "getActiveSecretState"
  | "getActiveOutboxState"
  | "getProtectedBotWorkspaceIds"
  | "listScheduleTargets"
>;

export async function readArchiveState(paseo: Paseo, host: IdleArchiveHost, readers: ArchiveReaders) {
  const [inbox, annotations, activeSecrets, activeOutbox, schedules, workspaces, agents, terminals] = await Promise.all([
    readers.getInboxSnapshot(paseo).catch(() => null),
    readers.getPendingAnnotationState().catch(() => null),
    readers.getActiveSecretState
      ? readers.getActiveSecretState().catch(() => null)
      : Promise.resolve({ readable: true, agentIds: [] as string[], workspaceIds: [] as string[] }),
    readers.getActiveOutboxState
      ? readers.getActiveOutboxState().catch(() => null)
      : Promise.resolve({ readable: true, agentIds: [] as string[] }),
    (readers.listScheduleTargets ?? listActiveScheduleTargets)().catch(() => null),
    host.listWorkspaces().catch(() => null),
    host.listAgents().catch(() => null),
    host.listActiveTerminals().catch(() => null),
  ]);
  if (!inbox) return { error: "inbox_snapshot_failed" } as const;
  if (inbox.incomplete) return { error: "inbox_scan_incomplete" } as const;
  if (!annotations?.readable) return { error: "annotations_unreadable" } as const;
  if (!activeSecrets?.readable) return { error: "secret_state_unreadable" } as const;
  if (!activeOutbox?.readable) return { error: "outbox_unreadable" } as const;
  if (!schedules?.readable) return { error: "schedules_unreadable" } as const;
  if (!workspaces?.complete || !agents?.complete) return { error: "incomplete_enumeration" } as const;
  if (!terminals?.readable) return { error: "terminals_unreadable" } as const;
  return {
    state: {
      allWorkspaces: workspaces.workspaces,
      allAgents: agents.agents,
      grouped: groupAgentsByWorkspace(workspaces.workspaces, agents.agents),
      inboxSnapshot: inbox.snapshot,
      failedInboxAgentIds: inbox.failedAgentIds,
      pendingAnnotationAgentIds: new Set(annotations.agentIds),
      activeSecretAgentIds: new Set(activeSecrets.agentIds),
      activeSecretWorkspaceIds: new Set(activeSecrets.workspaceIds),
      activeOutboxAgentIds: new Set(activeOutbox.agentIds),
      protectedBotWorkspaceIds: new Set(readers.getProtectedBotWorkspaceIds?.() ?? []),
      liveTerminals: terminals.terminals,
      scheduleTargets: schedules,
    },
  } as const;
}

type ArchiveState = NonNullable<Awaited<ReturnType<typeof readArchiveState>>["state"]>;

export function workspaceStateBlocker(workspace: IdleArchiveWorkspace, optOutLabel: string): string | null {
  // Restored tab labels and unread completion notices outlive the actual session.
  if (workspace.archivedAt) return "archived";
  if (workspace.archivingAt) return "archiving";
  if (workspace.pinnedAt) return "pinned";
  if (workspace.status !== "done" && workspace.status !== "attention") {
    const status = workspace.status ?? "unknown";
    return ["running", "waiting", "needs_input", "failed", "initializing"].includes(status) ? "status_" + status : "status_unknown";
  }
  if ((workspace.waitingOn ?? 0) > 0) return "awaiting_workspace";
  if (workspace.workspaceKind === "worktree" && (!workspace.worktreeSlug || !workspace.workspaceDirectory)) {
    return "missing_worktree";
  }
  if ((workspace.heartbeatCount ?? 0) > 0) {
    return "active_heartbeat";
  }
  if ((workspace.setupStatus ?? "").toLowerCase() === "running") {
    return "setup_running";
  }
  if ((workspace.scripts ?? []).some(isRunningScript)) {
    return "script_running";
  }

  if (hasRetentionLabel(workspace.labels ?? [], optOutLabel.trim())) return "opt_out_label";

  return null;
}

function scheduleBlocker(
  workspace: IdleArchiveWorkspace | null,
  agents: readonly IdleArchiveAgent[],
  scheduleTargets: ActiveScheduleTargets,
): ArchiveBlocker | null {
  const held = (key: string) => ({ reason: "schedule_target", detail: scheduleTargets.statuses?.get(key) ?? "unknown" });
  if (workspace && scheduleTargets.workspaceIds.has(workspace.id)) {
    return held(workspace.id);
  }

  const wsDir = normalizePath(workspace?.workspaceDirectory);
  if (wsDir && workspace && isPaseoOwnedWorktree(workspace)) {
    for (const schedCwd of scheduleTargets.cwds) {
      if (
        wsDir === schedCwd ||
        schedCwd.startsWith(`${wsDir}${sep}`) ||
        wsDir.startsWith(`${schedCwd}${sep}`)
      ) {
        return held(schedCwd);
      }
    }
  }

  for (const agent of agents) {
    if (scheduleTargets.agentIds.has(agent.id)) return held(agent.id);
  }
  return null;
}

export function workspaceBlocker(
  workspace: IdleArchiveWorkspace | null,
  agents: readonly IdleArchiveAgent[],
  state: ArchiveState,
  optOutLabel: string,
  supersededScheduleId?: string,
): string | null {
  return checkWorkspace(workspace, agents, state, optOutLabel, { supersededScheduleId })?.reason ?? null;
}

function checkWorkspace(
  workspace: IdleArchiveWorkspace | null,
  agents: readonly IdleArchiveAgent[],
  state: ArchiveState,
  optOutLabel: string,
  { supersededScheduleId, idleWorkspace }: { supersededScheduleId?: string; idleWorkspace?: IdleWorkspaceAgents },
): ArchiveBlocker | null {
  const {
    allWorkspaces,
    inboxSnapshot,
    failedInboxAgentIds,
    pendingAnnotationAgentIds,
    activeSecretAgentIds,
    activeSecretWorkspaceIds,
    activeOutboxAgentIds,
    liveTerminals,
    scheduleTargets,
  } = state;
  if (workspace && activeSecretWorkspaceIds.has(workspace.id)) {
    return { reason: "active_secret_request" };
  }
  if (workspace) {
    const blocker = workspaceStateBlocker(workspace, optOutLabel);
    if (blocker) return { reason: blocker };
    if (isPaseoOwnedWorktree(workspace) && hasSharedOrNestedDirectory(workspace, allWorkspaces)) {
      return { reason: "shared_directory" };
    }
  }
  const scheduled = scheduleBlocker(workspace, agents, scheduleTargets);
  if (scheduled) return scheduled;

  const wsDir = normalizePath(workspace?.workspaceDirectory);
  for (const terminal of liveTerminals) {
    if (!isLiveTerminal(terminal)) continue;
    if (terminal.workspaceId && terminal.workspaceId === workspace?.id) {
      return { reason: "live_terminal", detail: "workspace_owner" };
    }
    if (wsDir && terminal.cwd && (
      normalizePath(terminal.cwd) === wsDir ||
      (workspace && !isLocalCheckout(workspace) && terminal.cwd.startsWith(wsDir + sep))
    )) {
      const owner = terminal.workspaceId && allWorkspaces.find(ws => ws.id === terminal.workspaceId);
      if (workspace && isLocalCheckout(workspace) && owner && !owner.archivedAt && isLocalCheckout(owner)) continue;
      return { reason: "live_terminal", detail: owner ? "shared_path" : "unknown_owner" };
    }
  }

  if (
    isPersonalAssistantsBotsRoot(workspace?.workspaceDirectory) ||
    (workspace && state.protectedBotWorkspaceIds.has(workspace.id))
  ) {
    return { reason: "resident_bot" };
  }

  const agentIds = new Set<string>();
  for (const agent of agents) {
    agentIds.add(agent.id);
    if (hasRetentionLabel(Object.keys(agent.labels ?? {}), optOutLabel.trim()) || agent.pinnedAt) {
      return { reason: "opt_out_label" };
    }
    if (residentBot(agent) !== null) return { reason: "resident_bot" };
    const detail = blockingAgentReason(agent, { idleWorkspace });
    if (detail) return { reason: "agent_busy_or_pending", detail };
    if (failedInboxAgentIds.has(agent.id)) {
      return { reason: "inbox_scan_failed" };
    }
    if (pendingAnnotationAgentIds.has(agent.id)) {
      return { reason: "pending_annotation" };
    }
    if (activeSecretAgentIds.has(agent.id)) {
      return { reason: "active_secret_request" };
    }
    if (activeOutboxAgentIds.has(agent.id)) {
      return { reason: "active_outbox" };
    }
  }
  // The daemon can detach or archive children outside the requested workspace.
  if (state.allAgents.some(a => !a.archivedAt && !agentIds.has(a.id) &&
      agentIds.has(extractParentAgentLink(a)?.parentAgentId ?? ""))) {
    return { reason: "dependent_agent" };
  }

  if (workspace && inboxSnapshot.awaitingWorkspaceIds?.includes(workspace.id)) {
    return { reason: "awaiting_workspace" };
  }
  for (const item of inboxSnapshot.items) {
    if ((workspace && item.workspaceId === workspace.id) || agentIds.has(item.agentId)) {
      if (supersededScheduleId && item.kind === "report" && item.scheduleId === supersededScheduleId) continue;
      return { reason: `inbox_${item.kind}` };
    }
  }

  return null;
}

function evaluateWorkspaceProtection(
  workspace: IdleArchiveWorkspace,
  state: ArchiveState,
  config: AskInboxConfig,
  nowMs: number,
): ({ readonly eligible: false } & ArchiveBlocker) | { readonly eligible: true; readonly idleDays: number } {
  const { grouped, inboxSnapshot } = state;
  const agents = grouped.get(workspace.id) ?? [];
  if (!config.idleArchiveEnabled) return { eligible: false, reason: "disabled" };
  const blocker = checkWorkspace(workspace, agents, state, config.idleArchiveOptOutLabel, {
    idleWorkspace: { workspaceId: workspace.id, serverId: inboxSnapshot.serverId, members: agents },
  });
  if (blocker) return { eligible: false, ...blocker };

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

  return { eligible: true, idleDays };
}

function orphanBlocked(agent: IdleArchiveAgent, state: ArchiveState, optOut: string): boolean {
  const id = agent.workspaceId;
  return !id || state.allWorkspaces.some(ws => ws.id === id) ||
    agent.archivedAt != null || !!agent.internal || !!agent.lastError || agent.attentionReason === "error" ||
    !Array.isArray(agent.pendingPermissions) || !agent.updatedAt ||
    isPersonalAssistantsBotsRoot(agent.cwd) || state.activeSecretWorkspaceIds.has(id) ||
    state.protectedBotWorkspaceIds.has(id) ||
    state.scheduleTargets.workspaceIds.has(id) || state.inboxSnapshot.awaitingWorkspaceIds?.includes(id) ||
    state.inboxSnapshot.items.some(item => item.workspaceId === id) ||
    state.liveTerminals.some(t => t.workspaceId === id && isLiveTerminal(t)) ||
    !!checkWorkspace(null, [agent], state, optOut, {});
}

function sweepSummary(abortedReason?: string): IdleArchiveSweepSummary {
  return { abortedReason, archived: [], archivedOrphans: [], snapshotted: [], skipped: [], failed: [] };
}

export class IdleArchiveCoordinator {
  private paseo: Paseo | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private scheduledIntervalMinutes: number | null = null;
  private inFlight: Promise<IdleArchiveSweepSummary> | null = null;
  private readonly archivingWorkspaceIds = new Set<string>();
  private disposed = false;

  private readonly getConfig: IdleArchiveDeps["getConfig"];
  private readonly readers: IdleArchiveDeps;
  private readonly createHost: (paseo: Paseo) => IdleArchiveHost;
  private readonly prepareWorktree: NonNullable<IdleArchiveDeps["prepareWorktree"]>;
  private readonly rollbackSnapshot: NonNullable<IdleArchiveDeps["rollbackSnapshot"]>;
  private readonly now: () => number;
  private readonly log: (message: string) => void;
  private readonly warn: (message: string, error?: unknown) => void;

  constructor(deps: IdleArchiveDeps) {
    this.getConfig = deps.getConfig;
    this.readers = deps;
    this.createHost = deps.createHost ?? createArchiveHost;
    this.prepareWorktree = deps.prepareWorktree ?? prepareWorktreeForArchive;
    this.rollbackSnapshot = deps.rollbackSnapshot ?? rollbackWorktreeSnapshot;
    this.now = deps.now ?? Date.now;
    this.log = deps.log ?? ((msg) => console.warn(msg));
    this.warn = deps.warn ?? ((msg, err) => console.warn(msg, err ?? ""));
  }

  isWorkspaceArchiving(workspaceId: string | null | undefined): boolean {
    return Boolean(workspaceId && this.archivingWorkspaceIds.has(workspaceId));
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
    // Schedule replacement remains independent of the opt-in idle archive policy.
    const desired = this.paseo && (config.idleArchiveEnabled || this.readers.beforeSweep)
      ? config.idleArchiveIntervalMinutes : null;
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
        void this.sweep(this.paseo).catch(() => {
          this.warn("[paseo-ask-inbox] idle-archive sweep failed");
        });
      }
    }, delayMs);
  }

  async sweep(paseo: Paseo): Promise<IdleArchiveSweepSummary> {
    if (this.disposed) {
      return sweepSummary("disposed");
    }
    if (this.inFlight) {
      return sweepSummary("already_running");
    }
    const config = this.getConfig();
    if (!config.idleArchiveEnabled) {
      await this.readers.beforeSweep?.(paseo);
      return sweepSummary("disabled");
    }
    const run = this.sweepWithHealth(paseo);
    this.inFlight = run;
    try {
      return await run;
    } finally {
      if (this.inFlight === run) this.inFlight = null;
    }
  }

  private async sweepWithHealth(paseo: Paseo) {
    const { listScheduleTargets, paseoHome } = this.readers;
    const dataDir = this.readers.dataDir ?? (paseoHome && join(paseoHome, "plugin-data", "paseo-ask-inbox"));
    const offending = new Set<string>();
    let aborted = false;
    const summary = await this.runSweep(paseo, {
      ...this.readers,
      listScheduleTargets: async () => {
        const targets = await (listScheduleTargets ? listScheduleTargets() : listActiveScheduleTargets(paseoHome));
        if (!targets.readable) {
          aborted = true;
          for (const file of targets.offendingFiles ?? []) offending.add(file);
        }
        return targets;
      },
    });
    if (!dataDir || (summary.abortedReason && !aborted)) return summary;
    try {
      const file = "last-sweep.json";
      const previous = aborted
        ? await readFile(join(dataDir, file), "utf8").then(raw => JSON.parse(raw)?.consecutiveAborts).catch(() => 0)
        : 0;
      const nextConsecutive = aborted ? (Number.isSafeInteger(previous) ? previous : 0) + 1 : 0;
      const sortedOffending = [...offending].sort();
      await writeHealth(dataDir, file, {
        status: aborted ? "aborted_corrupt_schedule" : "ok",
        offendingFiles: sortedOffending,
        consecutiveAborts: nextConsecutive,
        timestamp: new Date(this.now()).toISOString(),
      });
      if (aborted && nextConsecutive >= 2) {
        this.readers.onCorruptScheduleAbort?.(nextConsecutive, sortedOffending);
      } else if (!aborted) {
        this.readers.onSweepHealthy?.();
      }
    } catch {
      this.warn("Could not write last-sweep.json. Check plugin data directory permissions.");
    }
    return summary;
  }

  private async archiveOrphan(
    paseo: Paseo, host: IdleArchiveHost, state: ArchiveState, agent: IdleArchiveAgent, workspaceId: string, readers: ArchiveReaders,
  ): Promise<string | null> {
    const config = this.getConfig();
    const optOut = config.idleArchiveOptOutLabel.trim();
    if (orphanBlocked(agent, state, optOut)) return "orphan_protected";
    const archive = confirmedParentArchive(agent, optOut, this.readers.paseoHome);
    if (!archive) return "archive_unverified";
    const stamp = Date.parse(archive);
    if (stamp > this.now() - config.idleArchiveDays * DAY_MS) return "recent";
    const timeline = await host.hasUnansweredTimelineQuestion(agent);
    if (!timeline.readable || !timeline.activityMs || timeline.activityMs > stamp) return "activity_unverified";
    if (timeline.pending) return "unanswered_timeline_question";

    this.archivingWorkspaceIds.add(workspaceId);
    try {
      const fresh = await readArchiveState(paseo, host, readers);
      if (fresh.error) return fresh.error;
      const listed = fresh.state.allAgents.find(a => a.id === agent.id);
      const ref = paseo.agents.ref(agent.id);
      const live = (await ref.refresh())?.agent;
      const current = this.getConfig();
      if (this.disposed || !current.idleArchiveEnabled || current.idleArchiveOptOutLabel.trim() !== optOut ||
          stamp > this.now() - current.idleArchiveDays * DAY_MS) return "state_changed";
      for (const member of [listed, live]) {
        if (!member || member.id !== agent.id || member.workspaceId !== workspaceId || member.cwd !== agent.cwd ||
            member.status !== agent.status || member.createdAt !== agent.createdAt ||
            member.updatedAt !== agent.updatedAt || member.lastUserMessageAt !== agent.lastUserMessageAt ||
            orphanBlocked(member, fresh.state, optOut)) return "state_changed";
      }
      if (confirmedParentArchive(agent, optOut, this.readers.paseoHome) !== archive) return "archive_unverified";
      return (await ref.archive()).archivedAt ? null : "archive_not_confirmed";
    } finally {
      this.archivingWorkspaceIds.delete(workspaceId);
    }
  }

  private async runSweep(paseo: Paseo, readers: ArchiveReaders): Promise<IdleArchiveSweepSummary> {
    const summary = sweepSummary();
    const host = this.createHost(paseo);

    await this.readers.beforeSweep?.(paseo);
    const initial = await readArchiveState(paseo, host, readers);
    if (initial.error) {
      this.log("[paseo-ask-inbox] idle-archive aborted: " + initial.error);
      return { ...summary, abortedReason: initial.error };
    }
    const { state } = initial;
    const workspaces = state.allWorkspaces;
    const nowMs = this.now();

    for (const workspace of workspaces) {
      if (this.disposed) break;
      const liveConfig = this.getConfig();
      if (!liveConfig.idleArchiveEnabled) {
        return { ...summary, abortedReason: "disabled_mid_sweep" };
      }

      const evaluation = evaluateWorkspaceProtection(workspace, state, liveConfig, nowMs);
      if (!evaluation.eligible) {
        if (evaluation.reason !== "recent") {
          summary.skipped.push({ workspaceId: workspace.id, reason: evaluation.reason, detail: evaluation.detail });
        }
        continue;
      }

      const expectedDir = normalizePath(workspace.workspaceDirectory);
      const members = state.grouped.get(workspace.id) ?? [];
      const idleWorkspace = { workspaceId: workspace.id, serverId: state.inboxSnapshot.serverId, members };
      const recheckLiveState = async (requireSnapshotEnabled: boolean): Promise<{
        readonly safe: boolean;
        readonly idleDays: number;
        readonly reason?: string;
        readonly detail?: string;
      }> => {
        const [freshWs, fresh] = await Promise.all([
          host.refreshWorkspace(workspace.id).catch(() => null),
          readArchiveState(paseo, host, readers),
        ]);
        if (this.disposed) {
          return { safe: false, idleDays: 0, reason: "disposed" };
        }
        const currentConfig = this.getConfig();
        if (!currentConfig.idleArchiveEnabled) {
          return { safe: false, idleDays: 0, reason: "disabled" };
        }
        if (fresh.error) {
          return { safe: false, idleDays: 0, reason: fresh.error };
        }
        if (!freshWs || freshWs.id !== workspace.id) {
          return { safe: false, idleDays: 0, reason: "fresh_read_failed" };
        }
        if (normalizePath(freshWs.workspaceDirectory) !== expectedDir ||
            freshWs.workspaceKind !== workspace.workspaceKind || freshWs.worktreeSlug !== workspace.worktreeSlug) {
          return { safe: false, idleDays: 0, reason: "directory_changed" };
        }
        const freshMembers = fresh.state.grouped.get(freshWs.id) ?? [];
        const listed = fresh.state.allWorkspaces.find(ws => ws.id === workspace.id);
        if (!listed || (requireSnapshotEnabled && !currentConfig.idleArchiveSnapshotDirtyWorktrees) ||
            freshMembers.length !== members.length ||
            !members.every(member => freshMembers.some(other => other.id === member.id &&
              other.updatedAt === member.updatedAt && other.lastUserMessageAt === member.lastUserMessageAt))) {
          return { safe: false, idleDays: 0, reason: "state_changed" };
        }
        const listedCheck = evaluateWorkspaceProtection(listed, fresh.state, currentConfig, this.now());
        if (!listedCheck.eligible) {
          return { safe: false, idleDays: 0, reason: listedCheck.reason, detail: listedCheck.detail };
        }
        const recheck = evaluateWorkspaceProtection(freshWs, fresh.state, currentConfig, this.now());
        if (!recheck.eligible) {
          return { safe: false, idleDays: 0, reason: recheck.reason, detail: recheck.detail };
        }
        return { safe: true, idleDays: recheck.idleDays };
      };

      let snapshotReceipt: WorktreeSnapshotReceipt | null = null;
      const reverifyFresh = async (requireSnapshotEnabled = false, final = false): Promise<{
        readonly safe: boolean;
        readonly idleDays: number;
        readonly reason?: string;
        readonly detail?: string;
      }> => {
        const cfg = this.getConfig();
        if (!cfg.idleArchiveEnabled) return { safe: false, idleDays: 0, reason: "disabled" };
        if (requireSnapshotEnabled && !cfg.idleArchiveSnapshotDirtyWorktrees) {
          return { safe: false, idleDays: 0, reason: "snapshot_disabled" };
        }
        // Independent unanswered text-question check without Inbox's 7-day display cutoff.
        let timelineMs = 0;
        for (const member of members) {
          const tl = await host.hasUnansweredTimelineQuestion(member, idleWorkspace);
          if (!tl.readable) {
            return { safe: false, idleDays: 0, reason: "timeline_unreadable" };
          }
          if (tl.pending) {
            return { safe: false, idleDays: 0, reason: "unanswered_timeline_question" };
          }
          // A load changes updatedAt and can move statusEnteredAt. A stale or
          // partial inbox index must never hide a real turn from this check.
          if (!tl.activityMs && Date.parse(member.updatedAt ?? "") > this.now() - cfg.idleArchiveDays * DAY_MS) {
            return { safe: false, idleDays: 0, reason: "activity_unverified" };
          }
          timelineMs = Math.max(timelineMs, tl.activityMs ?? 0);
        }
        if (timelineMs > this.now() - cfg.idleArchiveDays * DAY_MS) {
          return { safe: false, idleDays: 0, reason: "recent" };
        }
        // Recheck ignored output after potentially slow timeline and snapshot reads.
        if (final && isPaseoOwnedWorktree(workspace)) {
          const scan = await this.prepareWorktree(expectedDir, {
            allowSnapshot: false,
            reverifySafe: async () => false,
            expectedDetachedSnapshot: snapshotReceipt?.branchRef === "HEAD" ? snapshotReceipt.newHead : undefined,
          });
          if (scan.action !== "clean") {
            return scan.action === "skip"
              ? { safe: false, idleDays: 0, reason: scan.reason, detail: scan.detail }
              : { safe: false, idleDays: 0, reason: "state_changed" };
          }
        }
        const check = await recheckLiveState(requireSnapshotEnabled);
        const timelineDays = (this.now() - timelineMs) / DAY_MS;
        if (check.safe && timelineDays < this.getConfig().idleArchiveDays) {
          return { safe: false, idleDays: 0, reason: "recent" };
        }
        return { ...check, idleDays: Math.min(check.idleDays, timelineDays) };
      };

      const prePrepCheck = await reverifyFresh(false);
      if (!prePrepCheck.safe) {
        summary.skipped.push({ workspaceId: workspace.id, reason: prePrepCheck.reason ?? "state_changed", detail: prePrepCheck.detail });
        continue;
      }

      if (isPaseoOwnedWorktree(workspace)) {
        const allowSnapshot = this.getConfig().idleArchiveSnapshotDirtyWorktrees;
        const prep = await this.prepareWorktree(workspace.workspaceDirectory ?? "", {
          allowSnapshot,
          reverifySafe: async () => (await reverifyFresh(true)).safe,
        });
        if (prep.action === "skip") {
          summary.skipped.push({ workspaceId: workspace.id, reason: prep.reason, detail: prep.detail });
          continue;
        }
        if (prep.action === "snapshotted") {
          snapshotReceipt = prep.receipt;
        }
      }

      const rollback = async () => {
        if (snapshotReceipt) {
          await this.rollbackSnapshot(snapshotReceipt).catch(() => {
            this.warn("[paseo-ask-inbox] failed to rollback WIP snapshot");
          });
        }
      };
      const finalCheck = await reverifyFresh(!!snapshotReceipt, true);
      if (!finalCheck.safe) {
        await rollback();
        summary.skipped.push({ workspaceId: workspace.id, reason: finalCheck.reason ?? "state_changed", detail: finalCheck.detail });
        continue;
      }

      const archivedAtIso = new Date(this.now()).toISOString();
      await host
        .setMetadata(workspace.id, {
          "ask-inbox.idleArchivedAt": archivedAtIso,
          "ask-inbox.idleDays": Math.floor(finalCheck.idleDays),
        })
        .catch(() => {});

      // Re-run full live protection checks (config, workspace state, terminals, annotations,
      // schedules, secrets, and member activity) after the metadata write before archiving.
      this.archivingWorkspaceIds.add(workspace.id);
      let archiveResult: IdleArchiveArchiveResult;
      try {
        const postMetaCheck = await reverifyFresh(!!snapshotReceipt, true);
        if (!postMetaCheck.safe) {
          await rollback();
          if (postMetaCheck.reason === "disposed") break;
          summary.skipped.push({
            workspaceId: workspace.id,
            reason: postMetaCheck.reason ?? "state_changed",
            detail: postMetaCheck.detail,
          });
          continue;
        }
        archiveResult = await host.archive(workspace.id);
      } catch (error) {
        // Keep the local snapshot intact when archive outcome is unknown (e.g. RPC timeout after start).
        const message = error instanceof Error ? error.message : String(error);
        this.warn("[paseo-ask-inbox] idle-archive RPC failed");
        summary.failed.push({ workspaceId: workspace.id, error: message });
        continue;
      } finally {
        this.archivingWorkspaceIds.delete(workspace.id);
      }

      const hasWarnings = Array.isArray(archiveResult.warnings) && archiveResult.warnings.length > 0;
      if (archiveResult.error || hasWarnings || !archiveResult.archivedAt) {
        await rollback();
        const message = archiveResult.error ?? (hasWarnings ? "archive_warnings" : "archive_not_confirmed");
        this.warn("[paseo-ask-inbox] idle-archive not confirmed");
        summary.failed.push({ workspaceId: workspace.id, error: message });
        continue;
      }

      if (snapshotReceipt) summary.snapshotted.push(workspace.id);
      summary.archived.push(workspace.id);
    }

    const retained: Record<string, number> = {};
    const retainedDetails: Record<string, number> = {};
    const retainedWorkspaces: Array<{ workspaceId: string } & ArchiveBlocker> = [];
    let omitted = 0;
    const byId = new Map(workspaces.map(ws => [ws.id, ws]));
    const orphans = new Set<string>();
    for (const agent of state.allAgents) {
      const workspaceId = agent.workspaceId;
      if (this.disposed || !this.getConfig().idleArchiveEnabled) break;
      if (agent.archivedAt || !workspaceId || byId.has(workspaceId)) continue;
      const activity = computeLastActivityMs({ id: workspaceId }, [agent], undefined, nowMs);
      if (!activity.ok || nowMs - activity.lastActivityMs < this.getConfig().idleArchiveDays * DAY_MS) continue;
      try {
        const reason = await this.archiveOrphan(paseo, host, state, agent, workspaceId, readers);
        if (!reason) summary.archivedOrphans.push(agent.id);
        else if (reason !== "recent" && !orphans.has(workspaceId)) {
          orphans.add(workspaceId);
          summary.skipped.push({ workspaceId, reason });
        }
      } catch {
        summary.failed.push({ workspaceId, error: "orphan_archive_failed" });
      }
    }
    for (const { workspaceId, reason, detail } of summary.skipped) {
      const ws = byId.get(workspaceId);
      if (reason === "recent") continue;
      if (ws) {
        const activity = computeLastActivityMs(ws, state.grouped.get(ws.id) ?? [], state.inboxSnapshot.workspaceActivityAtMs?.[ws.id], nowMs);
        if (!activity.ok || nowMs - activity.lastActivityMs < this.getConfig().idleArchiveDays * DAY_MS) continue;
      }
      retained[reason] = (retained[reason] ?? 0) + 1;
      if (detail) {
        const category = reason + "." + detail;
        retainedDetails[category] = (retainedDetails[category] ?? 0) + 1;
      }
      if (retainedWorkspaces.length < MAX_RETAINED_WORKSPACES && /^wks_[0-9a-f]{16}$/.test(workspaceId)) {
        retainedWorkspaces.push({ workspaceId, reason, detail });
      } else omitted++;
    }
    this.log("[paseo-ask-inbox] idle-archive sweep " + JSON.stringify({
      archived: summary.archived.length, archivedOrphans: summary.archivedOrphans.length,
      retained, retainedDetails, retainedWorkspaces, omitted, failed: summary.failed.length,
    }));
    return summary;
  }
}
