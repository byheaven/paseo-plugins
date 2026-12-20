import { execFile, spawn } from "node:child_process";
import { lstat, readFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { REPO_AUTH_CACHE_FILE } from "../shared/design";
import type { RepoPolicyStatus } from "../shared/rpc";
import type { DesignCanvasConfig } from "../shared/settings";
import { withCrossProcessLock } from "./fs-lock";
import { resolveCatalogRootDir } from "./home-catalog";
import { resolvePaseoHome } from "./paths";
import { writeFileAtomic } from "./store";

const execFileAsync = promisify(execFile);

const DEFAULT_CMD_TIMEOUT_MS = 25_000;
const DEFAULT_MAX_OUTPUT_BYTES = 24 * 1024 * 1024;
const VISIBILITY_CACHE_TTL_MS = 5 * 60_000;
const PERSISTED_AUTH_TTL_MS = 15 * 60_000;

export interface CommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export interface CommandOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  stdin?: string | Buffer;
  maxBuffer?: number;
}

export interface CommandRunner {
  run(cmd: string, args: readonly string[], options?: CommandOptions): Promise<CommandResult>;
  runBuffer(
    cmd: string,
    args: readonly string[],
    options?: CommandOptions,
  ): Promise<{ stdout: Buffer; stderr: string; exitCode: number }>;
}

/** Default safe command runner using direct argv execution (never shell interpolation) with bounded output. */
export const defaultCommandRunner: CommandRunner = {
  async run(cmd, args, options = {}) {
    if (options.stdin !== undefined) {
      const res = await this.runBuffer(cmd, args, options);
      return { stdout: res.stdout.toString("utf8"), stderr: res.stderr, exitCode: res.exitCode };
    }
    try {
      const { stdout, stderr } = await execFileAsync(cmd, [...args], {
        cwd: options.cwd,
        env: options.env ? { ...process.env, ...options.env } : process.env,
        timeout: options.timeoutMs ?? DEFAULT_CMD_TIMEOUT_MS,
        maxBuffer: options.maxBuffer ?? 8 * 1024 * 1024,
      });
      return { stdout: String(stdout), stderr: String(stderr), exitCode: 0 };
    } catch (error) {
      const err = error as NodeJS.ErrnoException & {
        stdout?: string | Buffer;
        stderr?: string | Buffer;
        code?: number | string;
      };
      return {
        stdout: err.stdout ? String(err.stdout) : "",
        stderr: err.stderr ? String(err.stderr) : err.message || String(error),
        exitCode: typeof err.code === "number" ? err.code : 1,
      };
    }
  },

  async runBuffer(cmd, args, options = {}) {
    const maxBytes = options.maxBuffer ?? DEFAULT_MAX_OUTPUT_BYTES;
    return new Promise((resolve) => {
      const child = spawn(cmd, [...args], {
        cwd: options.cwd,
        env: options.env ? { ...process.env, ...options.env } : process.env,
        stdio: ["pipe", "pipe", "pipe"],
      });
      const outChunks: Buffer[] = [];
      const errChunks: Buffer[] = [];
      let totalOutBytes = 0;
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          child.kill("SIGTERM");
          resolve({
            stdout: Buffer.concat(outChunks),
            stderr: `${Buffer.concat(errChunks).toString("utf8")}\nCommand timed out`.trim(),
            exitCode: 124,
          });
        }
      }, options.timeoutMs ?? DEFAULT_CMD_TIMEOUT_MS);

      child.stdout.on("data", (chunk: Buffer) => {
        totalOutBytes += chunk.length;
        if (totalOutBytes > maxBytes) {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            child.kill("SIGTERM");
            resolve({
              stdout: Buffer.alloc(0),
              stderr: `Command output exceeded ${maxBytes} byte limit`,
              exitCode: 1,
            });
          }
          return;
        }
        outChunks.push(chunk);
      });
      child.stderr.on("data", (chunk: Buffer) => {
        if (errChunks.length < 64) errChunks.push(chunk);
      });
      child.on("error", (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ stdout: Buffer.concat(outChunks), stderr: err.message, exitCode: 1 });
      });
      child.on("close", (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({
          stdout: Buffer.concat(outChunks),
          stderr: Buffer.concat(errChunks).toString("utf8"),
          exitCode: code ?? 1,
        });
      });

      if (options.stdin !== undefined) {
        child.stdin.end(options.stdin);
      } else {
        child.stdin.end();
      }
    });
  },
};

export interface DetectedGitHubRepo {
  repoRoot: string;
  /** Credential-free normalized remote URL used for isolated bare transport repo configuration. */
  remoteUrl: string;
  owner: string;
  repo: string;
  /** Canonical lowercased `owner/repo` key. */
  repositoryId: string;
  /** Display `owner/repo` preserving original casing. */
  nameWithOwner: string;
  defaultBranch: string | null;
}

const VALID_SEGMENT = /^[A-Za-z0-9_.-]+$/;

/** Strips embedded username/password tokens from HTTP(S) URLs so bare sync repos never persist credentials. */
export function stripRemoteUrlCredentials(remoteUrl: string): string {
  const trimmed = remoteUrl.trim();
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      parsed.username = "";
      parsed.password = "";
      return parsed.toString();
    } catch {
      return trimmed;
    }
  }
  return trimmed;
}

/**
 * Parses a GitHub HTTPS or SSH remote URL into `{ owner, repo, repositoryId, nameWithOwner }`.
 * Returns null for non-GitHub remotes or malformed paths.
 */
export function parseGitHubRemoteUrl(remoteUrl: string): {
  owner: string;
  repo: string;
  repositoryId: string;
  nameWithOwner: string;
} | null {
  const trimmed = remoteUrl.trim();
  if (!trimmed) return null;
  let pathPart: string | null = null;

  const sshMatch = /^(?:ssh:\/\/)?git@github\.com[:/](.+?)(?:\.git)?\/?$/i.exec(trimmed);
  if (sshMatch) {
    pathPart = sshMatch[1]!;
  } else {
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== "https:" && parsed.protocol !== "http:" && parsed.protocol !== "ssh:") return null;
      if (parsed.hostname.toLowerCase() !== "github.com") return null;
      pathPart = parsed.pathname.replace(/^\/+/, "").replace(/\.git$/i, "").replace(/\/+$/, "");
    } catch {
      return null;
    }
  }

  if (!pathPart) return null;
  const parts = pathPart.split("/");
  if (parts.length !== 2) return null;
  const [owner, repo] = parts;
  if (!owner || !repo || owner === "." || owner === ".." || repo === "." || repo === "..") return null;
  if (!VALID_SEGMENT.test(owner) || !VALID_SEGMENT.test(repo)) return null;
  const nameWithOwner = `${owner}/${repo}`;
  return { owner, repo, repositoryId: nameWithOwner.toLowerCase(), nameWithOwner };
}

export async function detectDefaultBranchFromGit(
  workspaceRoot: string,
  runner: CommandRunner = defaultCommandRunner,
): Promise<string | null> {
  const sym = await runner.run("git", ["-C", workspaceRoot, "symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"]);
  if (sym.exitCode === 0) {
    const ref = sym.stdout.trim();
    const prefix = "refs/remotes/origin/";
    if (ref.startsWith(prefix)) {
      const branch = ref.slice(prefix.length).trim();
      if (branch) return branch;
    }
  }
  for (const candidate of ["main", "master"]) {
    const check = await runner.run("git", [
      "-C",
      workspaceRoot,
      "show-ref",
      "--verify",
      "--quiet",
      `refs/remotes/origin/${candidate}`,
    ]);
    if (check.exitCode === 0) return candidate;
  }
  return null;
}

/** Detects whether a workspace belongs to a GitHub repository via its `origin` remote. */
export async function detectGitHubRepo(
  workspaceRoot: string,
  options?: {
    runner?: CommandRunner;
    /** Optional test-only override for local bare git remotes. */
    remoteOverride?: { remoteUrl: string; nameWithOwner: string; defaultBranch?: string | null };
  },
): Promise<DetectedGitHubRepo | null> {
  const runner = options?.runner ?? defaultCommandRunner;
  const top = await runner.run("git", ["-C", workspaceRoot, "rev-parse", "--show-toplevel"]);
  if (top.exitCode !== 0 || !top.stdout.trim()) return null;
  const repoRoot = top.stdout.trim();

  if (options?.remoteOverride) {
    const [owner, repo] = options.remoteOverride.nameWithOwner.split("/");
    if (!owner || !repo) return null;
    const defaultBranch =
      options.remoteOverride.defaultBranch ?? (await detectDefaultBranchFromGit(workspaceRoot, runner));
    return {
      repoRoot,
      remoteUrl: stripRemoteUrlCredentials(options.remoteOverride.remoteUrl),
      owner,
      repo,
      repositoryId: `${owner}/${repo}`.toLowerCase(),
      nameWithOwner: `${owner}/${repo}`,
      defaultBranch,
    };
  }

  // Verify ALL fetch URLs AND ALL push URLs resolve to the exact same GitHub repository (H2).
  const fetchRemote = await runner.run("git", ["-C", workspaceRoot, "remote", "get-url", "--all", "origin"]);
  if (fetchRemote.exitCode !== 0) return null;
  const fetchUrls = fetchRemote.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (fetchUrls.length === 0) return null;
  const rawUrl = fetchUrls[0]!;
  const parsed = parseGitHubRemoteUrl(rawUrl);
  if (!parsed) return null;
  for (const url of fetchUrls.slice(1)) {
    const parsedExtra = parseGitHubRemoteUrl(url);
    if (!parsedExtra || parsedExtra.repositoryId !== parsed.repositoryId) return null;
  }

  const pushRemote = await runner.run("git", ["-C", workspaceRoot, "remote", "get-url", "--push", "--all", "origin"]);
  if (pushRemote.exitCode !== 0) return null;
  const pushUrls = pushRemote.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (pushUrls.length === 0) return null;
  for (const rawPush of pushUrls) {
    const parsedPush = parseGitHubRemoteUrl(rawPush);
    if (!parsedPush || parsedPush.repositoryId !== parsed.repositoryId) {
      return null;
    }
  }

  const defaultBranch = await detectDefaultBranchFromGit(workspaceRoot, runner);
  return {
    repoRoot,
    remoteUrl: stripRemoteUrlCredentials(rawUrl),
    ...parsed,
    defaultBranch,
  };
}

export interface RepoVisibilityInfo {
  visibility: "private" | "public" | "unknown";
  repoNodeId: string | null;
  defaultBranch: string | null;
  checkedAt: number;
  error: string | null;
}

const persistedRepoAuthEntrySchema = z.object({
  repositoryId: z.string().min(1),
  status: z.enum(["verified", "revoked"]).default("verified"),
  repoNodeId: z.string().min(1).nullable().optional(),
  visibility: z.enum(["private", "public"]).optional(),
  defaultBranch: z.string().nullable().optional(),
  verifiedAt: z.number().int().min(0).optional(),
  revokedAt: z.number().int().min(0).optional(),
  revision: z.number().int().min(0).default(1),
});

const repoIdentityBindingSchema = z.object({
  repoNodeId: z.string().min(1),
  boundAt: z.number().int().min(0),
});

export interface PersistedRepoAuthEntry {
  repositoryId: string;
  repoNodeId: string;
  visibility: "private" | "public";
  defaultBranch?: string | null;
  verifiedAt: number;
}

const persistedRepoAuthFileSchema = z.object({
  version: z.literal(1),
  repos: z.record(z.string(), persistedRepoAuthEntrySchema).default({}),
  bindings: z.record(z.string(), repoIdentityBindingSchema).default({}),
});
type PersistedRepoAuthFile = z.infer<typeof persistedRepoAuthFileSchema>;

const visibilityCache = new Map<string, RepoVisibilityInfo>();
const revokedInMemory = new Map<string, number>();

function cacheKey(paseoHome: string, repositoryId: string): string {
  return `${path.resolve(paseoHome)}::${repositoryId.trim().toLowerCase()}`;
}

export function clearVisibilityCache(): void {
  visibilityCache.clear();
  revokedInMemory.clear();
}

type PersistedAuthReadResult =
  | { status: "missing"; data: PersistedRepoAuthFile }
  | { status: "ok"; data: PersistedRepoAuthFile }
  | { status: "corrupt" };

async function readPersistedRepoAuthFileStrict(rootDir: string): Promise<PersistedAuthReadResult> {
  const file = path.join(rootDir, REPO_AUTH_CACHE_FILE);
  try {
    const info = await lstat(file);
    if (info.isSymbolicLink() || !info.isFile()) return { status: "corrupt" };
    const parsed = persistedRepoAuthFileSchema.safeParse(JSON.parse(await readFile(file, "utf8")));
    if (!parsed.success) return { status: "corrupt" };
    return { status: "ok", data: parsed.data };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return { status: "missing", data: { version: 1, repos: {}, bindings: {} } };
    }
    return { status: "corrupt" };
  }
}

export async function getBoundRepoNodeId(
  repositoryId: string,
  paseoHome = resolvePaseoHome(),
): Promise<string | null> {
  try {
    const rootDir = await resolveCatalogRootDir(paseoHome);
    const read = await readPersistedRepoAuthFileStrict(rootDir);
    if (read.status !== "ok") return null;
    const key = repositoryId.trim().toLowerCase();
    return read.data.bindings[key]?.repoNodeId ?? null;
  } catch {
    return null;
  }
}

/** Explicitly rebinds a repository name to a new immutable GitHub repository ID after an intentional recreation/transfer. */
export async function rebindRepoIdentity(
  repositoryId: string,
  newRepoNodeId: string,
  paseoHome = resolvePaseoHome(),
  now: () => number = Date.now,
): Promise<void> {
  const key = repositoryId.trim().toLowerCase();
  const cleanId = newRepoNodeId.trim();
  if (!cleanId) throw new Error("New immutable repository ID must be non-empty.");
  const memKey = cacheKey(paseoHome, key);
  visibilityCache.delete(memKey);
  const rootDir = await resolveCatalogRootDir(paseoHome);
  await withCrossProcessLock(path.join(rootDir, ".repo-auth-cache.lock"), async (assertHeld) => {
    const read = await readPersistedRepoAuthFileStrict(rootDir);
    const current: PersistedRepoAuthFile =
      read.status === "ok" || read.status === "missing" ? read.data : { version: 1, repos: {}, bindings: {} };
    const prev = current.repos[key];
    current.bindings[key] = { repoNodeId: cleanId, boundAt: now() };
    current.repos[key] = {
      repositoryId: key,
      status: "revoked",
      repoNodeId: cleanId,
      revokedAt: now(),
      revision: (prev?.revision ?? 0) + 1,
    };
    await assertHeld();
    await writeFileAtomic(
      path.join(rootDir, REPO_AUTH_CACHE_FILE),
      `${JSON.stringify({ version: 1, repos: current.repos, bindings: current.bindings }, null, 2)}\n`,
    );
  });
}

export async function recordVerifiedRepoAuth(
  entry: PersistedRepoAuthEntry,
  paseoHome = resolvePaseoHome(),
  now: () => number = Date.now,
): Promise<{ ok: true } | { ok: false; identityMismatch: boolean; boundRepoNodeId: string | null; reason: string }> {
  const key = entry.repositoryId.trim().toLowerCase();
  const cleanNodeId = entry.repoNodeId.trim();
  if (!cleanNodeId) {
    return { ok: false, identityMismatch: false, boundRepoNodeId: null, reason: "Missing immutable GitHub repository ID." };
  }
  const memKey = cacheKey(paseoHome, key);
  const rootDir = await resolveCatalogRootDir(paseoHome);
  return withCrossProcessLock(path.join(rootDir, ".repo-auth-cache.lock"), async (assertHeld) => {
    const read = await readPersistedRepoAuthFileStrict(rootDir);
    if (read.status === "corrupt") {
      revokedInMemory.set(memKey, now());
      visibilityCache.delete(memKey);
      return {
        ok: false,
        identityMismatch: false,
        boundRepoNodeId: null,
        reason: "Persisted repository authorization cache is unreadable (fail-closed).",
      };
    }
    const current = read.data;
    const existingBinding = current.bindings[key];
    if (existingBinding && existingBinding.repoNodeId !== cleanNodeId) {
      // Immutable repository ID changed for the same owner/repo name: fail closed and revoke cached access (H1).
      const prev = current.repos[key];
      current.repos[key] = {
        repositoryId: key,
        status: "revoked",
        repoNodeId: existingBinding.repoNodeId,
        revokedAt: now(),
        revision: (prev?.revision ?? 0) + 1,
      };
      revokedInMemory.set(memKey, now());
      visibilityCache.delete(memKey);
      await assertHeld();
      await writeFileAtomic(
        path.join(rootDir, REPO_AUTH_CACHE_FILE),
        `${JSON.stringify({ version: 1, repos: current.repos, bindings: current.bindings }, null, 2)}\n`,
      );
      return {
        ok: false,
        identityMismatch: true,
        boundRepoNodeId: existingBinding.repoNodeId,
        reason: `GitHub repository ID for ${key} changed (${existingBinding.repoNodeId} -> ${cleanNodeId}). Explicit rebind is required before reading or syncing.`,
      };
    }

    if (!existingBinding) {
      current.bindings[key] = { repoNodeId: cleanNodeId, boundAt: entry.verifiedAt };
    }
    const prev = current.repos[key];
    current.repos[key] = {
      repositoryId: key,
      status: "verified",
      repoNodeId: cleanNodeId,
      visibility: entry.visibility,
      defaultBranch: entry.defaultBranch ?? null,
      verifiedAt: entry.verifiedAt,
      revision: (prev?.revision ?? 0) + 1,
    };
    await assertHeld();
    await writeFileAtomic(
      path.join(rootDir, REPO_AUTH_CACHE_FILE),
      `${JSON.stringify({ version: 1, repos: current.repos, bindings: current.bindings }, null, 2)}\n`,
    );
    revokedInMemory.delete(memKey);
    return { ok: true as const };
  });
}

export async function invalidateVerifiedRepoAuth(
  repositoryId: string,
  paseoHome = resolvePaseoHome(),
  now: () => number = Date.now,
): Promise<boolean> {
  const key = repositoryId.trim().toLowerCase();
  const memKey = cacheKey(paseoHome, key);
  visibilityCache.delete(memKey);
  revokedInMemory.set(memKey, now());
  try {
    const rootDir = await resolveCatalogRootDir(paseoHome);
    await withCrossProcessLock(path.join(rootDir, ".repo-auth-cache.lock"), async (assertHeld) => {
      const read = await readPersistedRepoAuthFileStrict(rootDir);
      if (read.status === "corrupt") {
        throw new Error("Persisted repo auth cache is corrupt; keeping in-memory fail-closed revocation.");
      }
      const current = read.data;
      const prev = current.repos[key];
      current.repos[key] = {
        repositoryId: key,
        status: "revoked",
        ...(prev?.repoNodeId ? { repoNodeId: prev.repoNodeId } : {}),
        revokedAt: now(),
        revision: (prev?.revision ?? 0) + 1,
      };
      await assertHeld();
      await writeFileAtomic(
        path.join(rootDir, REPO_AUTH_CACHE_FILE),
        `${JSON.stringify({ version: 1, repos: current.repos, bindings: current.bindings }, null, 2)}\n`,
      );
    });
    return true;
  } catch {
    // In-memory revocation stays active so fail-closed reads remain blocked even on disk error.
    return false;
  }
}

/**
 * Checks whether a cached repository visibility verification is still valid AND authorized under
 * current settings (`githubSyncMode !== "off"`, private or allowlisted public, within TTL,
 * non-revoked, and matching durable immutable repository ID binding).
 * Used strictly for local bare-mirror reads (list_home / remote covers) without blocking network I/O.
 */
export async function checkCachedRepoReadAuth(
  repositoryId: string,
  config: DesignCanvasConfig,
  options?: { paseoHome?: string; now?: () => number },
): Promise<RepoPolicyDecision & { repoNodeId: string | null; verifiedAt: number | null }> {
  const key = repositoryId.trim().toLowerCase();
  const now = options?.now ?? Date.now;
  const paseoHome = options?.paseoHome ?? resolvePaseoHome();
  const memKey = cacheKey(paseoHome, key);

  if (config.githubSyncMode === "off") {
    return {
      allowed: false,
      autoAllowed: false,
      policy: "sync_off",
      visibility: "unknown",
      defaultBranch: null,
      repoNodeId: null,
      verifiedAt: null,
      reason: "GitHub sync is turned off in Design Canvas settings.",
    };
  }

  if (revokedInMemory.has(memKey)) {
    return {
      allowed: false,
      autoAllowed: false,
      policy: "blocked_unknown",
      visibility: "unknown",
      defaultBranch: null,
      repoNodeId: null,
      verifiedAt: null,
      reason: "Repository authorization was revoked and requires fresh verification.",
    };
  }

  // Always check persisted revocation & durable binding first so disk revocations beat stale memory cache (H3).
  let persistedFile: PersistedRepoAuthFile | null = null;
  try {
    const rootDir = await resolveCatalogRootDir(paseoHome);
    const read = await readPersistedRepoAuthFileStrict(rootDir);
    if (read.status === "corrupt") {
      return {
        allowed: false,
        autoAllowed: false,
        policy: "blocked_unknown",
        visibility: "unknown",
        defaultBranch: null,
        repoNodeId: null,
        verifiedAt: null,
        reason: "Persisted repository authorization cache is unreadable (fail-closed).",
      };
    }
    persistedFile = read.data;
  } catch {
    return {
      allowed: false,
      autoAllowed: false,
      policy: "blocked_unknown",
      visibility: "unknown",
      defaultBranch: null,
      repoNodeId: null,
      verifiedAt: null,
      reason: "Unable to read repository authorization cache (fail-closed).",
    };
  }

  const persistedEntry = persistedFile.repos[key];
  const boundNodeId = persistedFile.bindings[key]?.repoNodeId ?? null;
  if (persistedEntry?.status === "revoked") {
    visibilityCache.delete(memKey);
    return {
      allowed: false,
      autoAllowed: false,
      policy: "blocked_unknown",
      visibility: "unknown",
      defaultBranch: null,
      repoNodeId: null,
      verifiedAt: null,
      reason: "Repository authorization was revoked and requires fresh verification.",
    };
  }

  let visibility: "private" | "public" | "unknown" = "unknown";
  let repoNodeId: string | null = null;
  let defaultBranch: string | null = null;
  let verifiedAt: number | null = null;

  const mem = visibilityCache.get(memKey);
  if (
    mem &&
    mem.visibility !== "unknown" &&
    mem.repoNodeId &&
    (!boundNodeId || boundNodeId === mem.repoNodeId) &&
    now() - mem.checkedAt < PERSISTED_AUTH_TTL_MS
  ) {
    visibility = mem.visibility;
    repoNodeId = mem.repoNodeId;
    defaultBranch = mem.defaultBranch;
    verifiedAt = mem.checkedAt;
  } else if (
    persistedEntry &&
    persistedEntry.status === "verified" &&
    persistedEntry.visibility &&
    persistedEntry.repoNodeId &&
    typeof persistedEntry.verifiedAt === "number" &&
    (!boundNodeId || boundNodeId === persistedEntry.repoNodeId) &&
    now() - persistedEntry.verifiedAt < PERSISTED_AUTH_TTL_MS
  ) {
    visibility = persistedEntry.visibility;
    repoNodeId = persistedEntry.repoNodeId;
    defaultBranch = persistedEntry.defaultBranch ?? null;
    verifiedAt = persistedEntry.verifiedAt;
  }

  if (visibility === "unknown" || !repoNodeId) {
    return {
      allowed: false,
      autoAllowed: false,
      policy: "blocked_unknown",
      visibility: "unknown",
      defaultBranch,
      repoNodeId: null,
      verifiedAt: null,
      reason: "Repository visibility has not been verified recently (fail-closed).",
    };
  }

  if (visibility === "private") {
    return {
      allowed: true,
      autoAllowed: config.githubSyncMode === "auto-private",
      policy: "allowed_private",
      visibility: "private",
      defaultBranch,
      repoNodeId,
      verifiedAt,
      reason: null,
    };
  }

  const allowSet = new Set(config.allowedPublicRepos.map((item) => item.trim().toLowerCase()));
  if (allowSet.has(key)) {
    return {
      allowed: true,
      autoAllowed: config.githubSyncMode === "auto-private",
      policy: "allowed_public",
      visibility: "public",
      defaultBranch,
      repoNodeId,
      verifiedAt,
      reason: null,
    };
  }

  return {
    allowed: false,
    autoAllowed: false,
    policy: "blocked_public",
    visibility: "public",
    defaultBranch,
    repoNodeId,
    verifiedAt,
    reason: `Public repository ${repositoryId} is protected unless allowlisted in Design Canvas settings.`,
  };
}

export interface RepoPolicyDecision {
  allowed: boolean;
  autoAllowed: boolean;
  policy: RepoPolicyStatus;
  visibility: "private" | "public" | "unknown";
  repoNodeId?: string | null;
  defaultBranch: string | null;
  reason: string | null;
}

/**
 * Evaluates whether Design Canvas is authorized to push/sync or publish PR cards to `repo`.
 * Strictly fail-closed: requires GitHub `nameWithOwner` parity AND immutable repository `id` (H1),
 * rejects identity changes until explicitly rebound, refuses public/unknown repos unless allowlisted,
 * and persists both verifications and revocations across processes (H3).
 */
export async function checkRepoPublishPolicy(
  repo: DetectedGitHubRepo | null,
  config: DesignCanvasConfig,
  options?: {
    runner?: CommandRunner;
    /** Must be true for every actual remote write/push so stale cached visibility never bypasses policy. */
    refreshVisibility?: boolean;
    now?: () => number;
    /** Skip network lookup if uncached (used only by lightweight local UI status reads). */
    localOnly?: boolean;
    paseoHome?: string;
  },
): Promise<RepoPolicyDecision> {
  if (!repo) {
    return {
      allowed: false,
      autoAllowed: false,
      policy: "non_github",
      visibility: "unknown",
      repoNodeId: null,
      defaultBranch: null,
      reason: "Workspace does not have a GitHub origin remote.",
    };
  }
  if (config.githubSyncMode === "off") {
    return {
      allowed: false,
      autoAllowed: false,
      policy: "sync_off",
      visibility: "unknown",
      repoNodeId: null,
      defaultBranch: repo.defaultBranch,
      reason: "GitHub sync is turned off in Design Canvas settings.",
    };
  }

  const now = options?.now ?? Date.now;
  const runner = options?.runner ?? defaultCommandRunner;
  const paseoHome = options?.paseoHome ?? resolvePaseoHome();
  const memKey = cacheKey(paseoHome, repo.repositoryId);

  if (options?.localOnly) {
    const cachedAuth = await checkCachedRepoReadAuth(repo.repositoryId, config, { paseoHome, now });
    return {
      allowed: cachedAuth.allowed,
      autoAllowed: cachedAuth.autoAllowed,
      policy: cachedAuth.policy,
      visibility: cachedAuth.visibility,
      repoNodeId: cachedAuth.repoNodeId,
      defaultBranch: cachedAuth.defaultBranch ?? repo.defaultBranch,
      reason: cachedAuth.reason,
    };
  }

  const cached = !revokedInMemory.has(memKey) ? visibilityCache.get(memKey) : undefined;
  let info: RepoVisibilityInfo | null =
    cached &&
    cached.repoNodeId &&
    !options?.refreshVisibility &&
    now() - cached.checkedAt < VISIBILITY_CACHE_TTL_MS
      ? cached
      : null;

  if (!info) {
    const view = await runner.run("gh", [
      "repo",
      "view",
      repo.nameWithOwner,
      "--json",
      "visibility,isPrivate,nameWithOwner,defaultBranchRef,id",
    ]);
    if (view.exitCode === 0) {
      try {
        const parsed = JSON.parse(view.stdout) as {
          id?: string;
          visibility?: string;
          isPrivate?: boolean;
          nameWithOwner?: string;
          defaultBranchRef?: { name?: string } | null;
        };
        const returnedName = typeof parsed.nameWithOwner === "string" ? parsed.nameWithOwner.trim().toLowerCase() : "";
        const repoNodeId = typeof parsed.id === "string" ? parsed.id.trim() : "";

        if (!returnedName || returnedName !== repo.repositoryId) {
          await invalidateVerifiedRepoAuth(repo.repositoryId, paseoHome, now);
          info = {
            visibility: "unknown",
            repoNodeId: null,
            defaultBranch: repo.defaultBranch,
            checkedAt: now(),
            error: returnedName
              ? `GitHub returned repository "${parsed.nameWithOwner}" which does not match origin "${repo.nameWithOwner}".`
              : `GitHub response for "${repo.nameWithOwner}" omitted nameWithOwner (fail-closed).`,
          };
        } else if (!repoNodeId) {
          await invalidateVerifiedRepoAuth(repo.repositoryId, paseoHome, now);
          info = {
            visibility: "unknown",
            repoNodeId: null,
            defaultBranch: repo.defaultBranch,
            checkedAt: now(),
            error: `GitHub response for "${repo.nameWithOwner}" omitted immutable repository id (fail-closed).`,
          };
        } else {
          const visRaw = typeof parsed.visibility === "string" ? parsed.visibility.toUpperCase() : "";
          const isPrivate =
            typeof parsed.isPrivate === "boolean"
              ? parsed.isPrivate
              : visRaw === "PRIVATE" || visRaw === "INTERNAL";
          const isPublic =
            typeof parsed.isPrivate === "boolean" ? !parsed.isPrivate : visRaw === "PUBLIC";
          const visibility: "private" | "public" | "unknown" = isPrivate
            ? "private"
            : isPublic
              ? "public"
              : "unknown";
          const checkedAt = now();
          const defaultBranch = parsed.defaultBranchRef?.name?.trim() || repo.defaultBranch;

          if (visibility === "unknown") {
            await invalidateVerifiedRepoAuth(repo.repositoryId, paseoHome, now);
            info = {
              visibility: "unknown",
              repoNodeId: null,
              defaultBranch,
              checkedAt,
              error: "Could not determine repository visibility from GitHub.",
            };
          } else {
            const recorded = await recordVerifiedRepoAuth(
              {
                repositoryId: repo.repositoryId,
                repoNodeId,
                visibility,
                defaultBranch,
                verifiedAt: checkedAt,
              },
              paseoHome,
              now,
            );
            if (!recorded.ok) {
              info = {
                visibility: "unknown",
                repoNodeId: null,
                defaultBranch,
                checkedAt,
                error: recorded.reason,
              };
            } else {
              info = {
                visibility,
                repoNodeId,
                defaultBranch,
                checkedAt,
                error: null,
              };
              visibilityCache.set(memKey, info);
            }
          }
        }
      } catch (error) {
        await invalidateVerifiedRepoAuth(repo.repositoryId, paseoHome, now);
        info = {
          visibility: "unknown",
          repoNodeId: null,
          defaultBranch: repo.defaultBranch,
          checkedAt: now(),
          error: `Unexpected gh repo view output: ${error instanceof Error ? error.message : String(error)}`,
        };
      }
    } else {
      // Never retain a stale "private" entry after a failed live visibility check.
      await invalidateVerifiedRepoAuth(repo.repositoryId, paseoHome, now);
      info = {
        visibility: "unknown",
        repoNodeId: null,
        defaultBranch: repo.defaultBranch,
        checkedAt: now(),
        error: view.stderr.trim() || "Unable to verify repository visibility via gh CLI.",
      };
    }
  }

  if (!info || info.visibility === "unknown" || !info.repoNodeId) {
    return {
      allowed: false,
      autoAllowed: false,
      policy: "blocked_unknown",
      visibility: "unknown",
      repoNodeId: null,
      defaultBranch: info?.defaultBranch ?? repo.defaultBranch,
      reason:
        info?.error ??
        "Repository visibility has not been verified yet. Run Sync to verify GitHub access (fail-closed).",
    };
  }

  if (info.visibility === "private") {
    return {
      allowed: true,
      autoAllowed: config.githubSyncMode === "auto-private",
      policy: "allowed_private",
      visibility: "private",
      repoNodeId: info.repoNodeId,
      defaultBranch: info.defaultBranch ?? repo.defaultBranch,
      reason: null,
    };
  }

  const allowSet = new Set(config.allowedPublicRepos.map((item) => item.trim().toLowerCase()));
  if (allowSet.has(repo.repositoryId)) {
    return {
      allowed: true,
      autoAllowed: config.githubSyncMode === "auto-private",
      policy: "allowed_public",
      visibility: "public",
      repoNodeId: info.repoNodeId,
      defaultBranch: info.defaultBranch ?? repo.defaultBranch,
      reason: null,
    };
  }

  return {
    allowed: false,
    autoAllowed: false,
    policy: "blocked_public",
    visibility: "public",
    repoNodeId: info.repoNodeId,
    defaultBranch: info.defaultBranch ?? repo.defaultBranch,
    reason: `Public repository ${repo.nameWithOwner} is protected from automatic design pushes. Add "${repo.nameWithOwner}" to Allowed public repos in Design Canvas settings to opt in.`,
  };
}

export interface ActivePullRequest {
  number: number;
  url: string;
  state: string;
  headRefName: string;
  baseRefName: string;
  isCrossRepository: boolean;
}

interface RawPrRecord {
  number?: number;
  url?: string;
  state?: string;
  headRefName?: string;
  baseRefName?: string;
  isCrossRepository?: boolean;
}

function validatePullRequestRecord(parsed: RawPrRecord, expectedRepo: string): ActivePullRequest | null {
  if (!parsed.number || !parsed.url) return null;
  if (parsed.isCrossRepository) {
    throw new Error(
      `PR #${parsed.number} is a cross-repository fork PR. Design Canvas refuses to push designs across repository boundaries automatically.`,
    );
  }
  const lowerUrl = parsed.url.toLowerCase();
  if (!lowerUrl.includes(`/${expectedRepo.toLowerCase()}/pull/`)) {
    throw new Error(
      `PR #${parsed.number} (${parsed.url}) does not belong to target repository ${expectedRepo}.`,
    );
  }
  return {
    number: parsed.number,
    url: parsed.url,
    state: parsed.state ?? "OPEN",
    headRefName: parsed.headRefName ?? "",
    baseRefName: parsed.baseRefName ?? "",
    isCrossRepository: false,
  };
}

/**
 * Resolves an explicit PR number OR the current branch's open PR on `repo`.
 * Never invokes invalid `gh pr view --repo <repo>` without a PR selector: when `prNumber` is
 * omitted, resolves the current branch via `git symbolic-ref --short HEAD` and queries
 * `gh pr list --repo <repo> --head <branch> --state open`.
 */
export async function detectActivePullRequest(
  workspaceRoot: string,
  repo: DetectedGitHubRepo,
  options?: { prNumber?: number; runner?: CommandRunner },
): Promise<ActivePullRequest | null> {
  const runner = options?.runner ?? defaultCommandRunner;

  if (options?.prNumber) {
    const res = await runner.run(
      "gh",
      [
        "pr",
        "view",
        String(options.prNumber),
        "--repo",
        repo.nameWithOwner,
        "--json",
        "number,url,state,headRefName,baseRefName,isCrossRepository",
      ],
      { cwd: workspaceRoot },
    );
    if (res.exitCode !== 0) {
      throw new Error(`Could not find PR #${options.prNumber} on ${repo.nameWithOwner}: ${res.stderr.trim()}`);
    }
    let parsed: RawPrRecord;
    try {
      parsed = JSON.parse(res.stdout) as RawPrRecord;
    } catch {
      throw new Error(`Unexpected gh pr view output for PR #${options.prNumber}.`);
    }
    return validatePullRequestRecord(parsed, repo.nameWithOwner);
  }

  const branchRes = await runner.run("git", ["-C", workspaceRoot, "symbolic-ref", "--quiet", "--short", "HEAD"]);
  const branch = branchRes.exitCode === 0 ? branchRes.stdout.trim() : "";
  if (!branch) {
    throw new Error("Workspace is in detached HEAD state; check out a branch or specify a PR number.");
  }

  const listRes = await runner.run(
    "gh",
    [
      "pr",
      "list",
      "--repo",
      repo.nameWithOwner,
      "--head",
      branch,
      "--state",
      "open",
      "--limit",
      "5",
      "--json",
      "number,url,state,headRefName,baseRefName,isCrossRepository",
    ],
    { cwd: workspaceRoot },
  );
  if (listRes.exitCode !== 0) {
    throw new Error(`Could not query open PRs for branch "${branch}" on ${repo.nameWithOwner}: ${listRes.stderr.trim()}`);
  }
  let items: RawPrRecord[];
  try {
    const parsed = JSON.parse(listRes.stdout);
    items = Array.isArray(parsed) ? (parsed as RawPrRecord[]) : [];
  } catch {
    throw new Error(`Unexpected gh pr list output for branch "${branch}".`);
  }
  if (items.length === 0) return null;

  // Prefer same-repo PR matching the exact head branch; if only a fork PR matches, fail explicitly.
  const sameRepo = items.find((item) => !item.isCrossRepository && item.headRefName === branch) ??
    items.find((item) => !item.isCrossRepository);
  if (!sameRepo) {
    return validatePullRequestRecord(items[0]!, repo.nameWithOwner);
  }
  return validatePullRequestRecord(sameRepo, repo.nameWithOwner);
}

/** Reads git author name/email from the workspace repo for clean orphan-branch commits. */
export async function resolveGitIdentity(
  workspaceRoot: string,
  runner: CommandRunner = defaultCommandRunner,
): Promise<{ name: string; email: string }> {
  const [nameRes, emailRes] = await Promise.all([
    runner.run("git", ["-C", workspaceRoot, "config", "--get", "user.name"]),
    runner.run("git", ["-C", workspaceRoot, "config", "--get", "user.email"]),
  ]);
  return {
    name: nameRes.exitCode === 0 && nameRes.stdout.trim() ? nameRes.stdout.trim() : "Paseo Design Canvas",
    email:
      emailRes.exitCode === 0 && emailRes.stdout.trim()
        ? emailRes.stdout.trim()
        : "design-canvas@localhost",
  };
}
