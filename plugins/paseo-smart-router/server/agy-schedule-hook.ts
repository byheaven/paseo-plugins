import { randomBytes } from "node:crypto";
import { unlinkSync } from "node:fs";
import { chmod, lstat, mkdir, open, readdir, readFile, realpath, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { inferBaseFamilyFromId, isAntigravityFamily } from "../shared/provider-family";
import {
  expandHomePath,
  fileExists,
  normalizePathKey,
  resolveMergedProviderEnv,
  writeFileAtomicExclusive,
} from "./isolated-home-guard";
import {
  AGY_MCP_NORMALIZE_HOOK_ENTRY,
  AGY_MCP_NORMALIZE_HOOK_KEY,
  AGY_MCP_NORMALIZE_SENTINEL_DIRNAME,
} from "./agy-mcp-normalize-hook";
import { AGY_EXIT_GATES_HOOK_ENTRY, AGY_EXIT_GATES_HOOK_KEY } from "./exit-gate-broker";
import { AGY_MANAGER_BRAKE_SENTINEL_DIRNAME, managerBrakeToolHook } from "./manager-brake";
import { resolvePaseoHome } from "./paths";

export {
  AGY_EXIT_GATES_HOOK_ENTRY,
  AGY_EXIT_GATES_HOOK_KEY,
  AGY_MCP_NORMALIZE_HOOK_ENTRY,
  AGY_MCP_NORMALIZE_HOOK_KEY,
  AGY_MCP_NORMALIZE_SENTINEL_DIRNAME,
};
export const AGY_SCHEDULE_HOOK_KEY = "paseo-smart-router-ban-schedule";
export const AGY_MANAGER_BRAKE_HOOK_KEY = "paseo-smart-router-manager-brake";
export const AGY_SCHEDULE_SENTINEL_DIRNAME = "agy-ban-schedule.d";
export const AGY_RUN_TIMEOUT_SENTINEL_DIRNAME = "agy-run-timeout.d";
export const AGY_DEFAULT_RUN_COMMAND_NOTIFICATION_TIMEOUT_SECONDS = 180;
const MARKER_SUFFIX = ".enabled";
const MARKER_PID_RE = /^pid-(\d+)-[0-9a-f]+\.enabled$/;

export const AGY_SCHEDULE_HOOK_REASON =
  '[SR:AGY_SCHEDULE_BAN] Antigravity built-in schedule is disabled in Paseo sessions because it holds the ACP turn open and blocks incoming subagent callbacks and send_agent_prompt messages. What passes: (1) end your turn with no tool calls to wait for subagents or peer replies; or (2) call Paseo MCP via call_mcp_tool with ServerName: "paseo" and ToolName: "create_heartbeat" (timed wakeup), "subscribe_change_request" (PR/CI wait), or "create_schedule" (recurring job).';

const DENY_PAYLOAD_JSON = JSON.stringify({
  decision: "deny",
  reason: AGY_SCHEDULE_HOOK_REASON,
});

// Pure POSIX sh command executed by Antigravity CLI via `sh -c`:
// - Drains stdin so the parent never sees SIGPIPE.
// - Emits empty stdout + exit 0 (true no-op, never `decision: "allow"`) when PASEO_AGENT_ID is
//   unset (non-Paseo CLI/IDE sessions) or when no per-instance marker exists under this host's
//   `agy-ban-schedule.d/` directory.
// - Resolves PASEO_HOME with ${HOME}/.paseo fallback to stay aligned with `resolvePaseoHome()`.
function guardedHook(payload: string): string {
  return `cat >/dev/null; h="\${PASEO_HOME:-\${HOME:+\${HOME}/.paseo}}"; ` +
  `if [ -n "\${PASEO_AGENT_ID:-}" ] && [ -n "$h" ]; then ` +
  `for f in "$h/plugin-data/paseo-smart-router/${AGY_SCHEDULE_SENTINEL_DIRNAME}/"*${MARKER_SUFFIX}; do ` +
  `if [ -f "$f" ]; then printf '%s\\n' '${payload}'; break; fi; done; fi`;
}

export const AGY_SCHEDULE_HOOK_COMMAND = guardedHook(DENY_PAYLOAD_JSON);

function computeRunCommandOverwrite(fs: { readFileSync(fd: number, enc: string): string }, defaultSec: number) {
  let parsed: { toolCall?: { args?: Record<string, unknown> } };
  try {
    parsed = JSON.parse(fs.readFileSync(0, "utf8"));
  } catch {
    return;
  }
  const args = parsed?.toolCall?.args;
  if (!args || typeof args !== "object" || Array.isArray(args)) return;
  if (args.IsDaemon === true) return;
  const rawTimeout = args.NotificationTimeoutSeconds;
  const hasTimeout = typeof rawTimeout === "number" && Number.isFinite(rawTimeout) && rawTimeout > 0;
  if (!hasTimeout) {
    process.stdout.write(`${JSON.stringify({ overwrite: { NotificationTimeoutSeconds: defaultSec } })}\n`);
  }
}

const runCommandNodeProgram = `(${computeRunCommandOverwrite.toString()})(require("node:fs"),${AGY_DEFAULT_RUN_COMMAND_NOTIFICATION_TIMEOUT_SECONDS})`;

// Injects default NotificationTimeoutSeconds for non-daemon run_command calls in Paseo sessions.
const runCommandGuardCommand =
  'if [ -z "${PASEO_AGENT_ID:-}" ]; then cat >/dev/null; exit 0; fi; ' +
  't=0; h="${PASEO_HOME:-${HOME:+${HOME}/.paseo}}"; ' +
  `if [ -n "$h" ]; then for f in "$h/plugin-data/paseo-smart-router/${AGY_RUN_TIMEOUT_SENTINEL_DIRNAME}/"*${MARKER_SUFFIX}; do if [ -f "$f" ]; then t=1; break; fi; done; fi; ` +
  'if [ "$t" = 0 ]; then cat >/dev/null; exit 0; fi; ' +
  `exec node -e '${runCommandNodeProgram.replaceAll("'", "'\\''")}'`;

export const AGY_SCHEDULE_HOOK_ENTRY = {
  PreToolUse: [
    {
      matcher: "^schedule$",
      hooks: [
        {
          type: "command",
          command: AGY_SCHEDULE_HOOK_COMMAND,
          timeout: 5,
        },
      ],
    },
    {
      matcher: "^run_command$",
      hooks: [{ type: "command", command: runCommandGuardCommand, timeout: 5 }],
    },
  ],
} as const;

// Separate top-level key so older daemons syncing `paseo-smart-router-ban-schedule` never clobber the Manager brake.
export const AGY_MANAGER_BRAKE_HOOK_ENTRY = {
  PreToolUse: [managerBrakeToolHook(AGY_MANAGER_BRAKE_SENTINEL_DIRNAME)],
} as const;

const AGY_ENV_HOME_KEYS = ["GEMINI_HOME", "GEMINI_CLI_HOME", "ANTIGRAVITY_HOME"] as const;

export interface AgyScheduleHookSyncResult {
  readonly syncedPaths: readonly string[];
  readonly errors: readonly string[];
}

export interface AgyScheduleHookStatus {
  readonly enabled: boolean;
  readonly syncedPaths: readonly string[];
  readonly errors: readonly string[];
}

function tokenizeCommand(command: unknown): string[] {
  if (Array.isArray(command)) {
    return command.filter((item): item is string => typeof item === "string" && item.length > 0);
  }
  if (typeof command !== "string" || !command.trim()) return [];
  const tokens: string[] = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(command)) !== null) {
    const token = match[1] ?? match[2] ?? match[3];
    if (token) tokens.push(token);
  }
  return tokens;
}

function extractGeminiDirFromCommand(command: unknown, home: string): string | null {
  const args = tokenizeCommand(command);
  let lastGeminiDir: string | null = null;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if ((arg === "--gemini-dir" || arg === "--gemini_dir") && i + 1 < args.length) {
      lastGeminiDir = args[i + 1]!;
      i += 1;
    } else if (arg.startsWith("--gemini-dir=")) {
      lastGeminiDir = arg.slice("--gemini-dir=".length);
    } else if (arg.startsWith("--gemini_dir=")) {
      lastGeminiDir = arg.slice("--gemini_dir=".length);
    }
  }
  if (!lastGeminiDir || !lastGeminiDir.trim()) return null;
  const trimmed = lastGeminiDir.trim();
  if (trimmed === "~" || trimmed.startsWith("~/") || isAbsolute(trimmed)) {
    return expandHomePath(trimmed, home);
  }
  return resolve(home, trimmed);
}

function isConfinedWithin(realRoot: string, realCandidate: string): boolean {
  const rel = relative(realRoot, realCandidate);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    return code === "EPERM";
  }
}

export async function discoverAntigravityGeminiDirs(options?: {
  readonly paseoHome?: string;
  readonly homeOverride?: string;
  readonly forceIncludeDefault?: boolean;
}): Promise<string[]> {
  const home = resolve(options?.homeOverride ?? homedir());
  const paseoHome = resolve(options?.paseoHome ?? resolvePaseoHome());
  const defaultGeminiDir = join(home, ".gemini");

  const candidates = new Set<string>();
  const addCandidate = (dir: string | null | undefined) => {
    if (!dir) return;
    const resolved = resolve(dir);
    if (!isConfinedWithin(home, resolved)) return;
    candidates.add(resolved);
  };

  let hasConfiguredAgyProvider = false;
  try {
    const raw = await readFile(join(paseoHome, "config.json"), "utf8");
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, "")) as {
      agents?: { providers?: Record<string, unknown> };
    };
    const providersObj = parsed?.agents?.providers;
    if (isPlainObject(providersObj)) {
      for (const [id, rawEntry] of Object.entries(providersObj)) {
        if (!isPlainObject(rawEntry)) continue;
        const extendsProvider =
          typeof rawEntry.extends === "string" && rawEntry.extends.trim()
            ? rawEntry.extends.trim()
            : null;
        const isAgy =
          isAntigravityFamily(id) ||
          inferBaseFamilyFromId(id, extendsProvider) === "better-paseo-antigravity";
        if (!isAgy) continue;
        if (rawEntry.enabled !== false) {
          hasConfiguredAgyProvider = true;
        }

        const env = resolveMergedProviderEnv(providersObj, id);
        const cmdDir = extractGeminiDirFromCommand(rawEntry.command, home);
        if (cmdDir) addCandidate(cmdDir);

        if (typeof env.HOME === "string" && env.HOME.trim()) {
          addCandidate(join(expandHomePath(env.HOME, home), ".gemini"));
        }
        for (const envKey of AGY_ENV_HOME_KEYS) {
          const val = env[envKey];
          if (typeof val === "string" && val.trim()) {
            const expanded = expandHomePath(val, home);
            addCandidate(expanded);
            if (!expanded.endsWith(`${sep}.gemini`) && !expanded.endsWith("/.gemini")) {
              addCandidate(join(expanded, ".gemini"));
            }
          }
        }
      }
    }
  } catch {
    // Missing or unreadable config.json: still evaluate default ~/.gemini below.
  }

  if (
    options?.forceIncludeDefault === true ||
    hasConfiguredAgyProvider ||
    (await fileExists(defaultGeminiDir))
  ) {
    addCandidate(defaultGeminiDir);
  }

  return Array.from(candidates);
}

interface CachedHookStat {
  readonly mtimeMs: number;
  readonly size: number;
}

/**
 * Manages the host-scoped Antigravity `PreToolUse` schedule ban hook across default `~/.gemini`
 * and any isolated custom Antigravity `--gemini-dir` roots on macOS/Linux.
 *
 * - Installs a single namespaced key (`paseo-smart-router-ban-schedule`) in `<gemini-dir>/config/hooks.json`
 *   gated by per-instance marker files under `<PASEO_HOME>/plugin-data/paseo-smart-router/agy-ban-schedule.d/`
 *   and `PASEO_AGENT_ID`.
 * - Per-instance marker files eliminate single-file read-then-unlink TOCTOU races across overlapping
 *   plugin reload instances: `dispose()` removes only this instance's own marker file.
 * - Multi-daemon safe: toggling OFF or disposing only touches markers inside this daemon's own
 *   `<PASEO_HOME>` without deleting the shared hook key from `hooks.json`.
 */
export class AgyScheduleHookManager {
  private readonly paseoHome: string;
  private readonly home: string;
  private readonly platform: NodeJS.Platform;
  private readonly logger: Pick<Console, "warn" | "log">;
  private readonly markerFilename: string;
  private syncChain: Promise<void> = Promise.resolve();
  private cachedHookStats = new Map<string, CachedHookStat>();
  private cachedConfigStat: CachedHookStat | null = null;
  private desiredEnabled = false;
  private desiredEpoch = 0;
  private pendingDisableCleanup = false;
  private lastSyncedPaths: string[] = [];
  private lastErrors: string[] = [];
  private win32Warned = false;
  private disposed = false;

  constructor(options?: {
    readonly paseoHome?: string;
    readonly homeOverride?: string;
    readonly platform?: NodeJS.Platform;
    readonly logger?: Pick<Console, "warn" | "log">;
  }) {
    this.home = resolve(options?.homeOverride ?? homedir());
    this.paseoHome = resolve(options?.paseoHome ?? resolvePaseoHome());
    this.platform = options?.platform ?? process.platform;
    this.logger = options?.logger ?? console;
    this.markerFilename = `pid-${process.pid}-${randomBytes(8).toString("hex")}${MARKER_SUFFIX}`;
  }

  getSentinelDir(): string {
    return join(this.paseoHome, "plugin-data", "paseo-smart-router", AGY_SCHEDULE_SENTINEL_DIRNAME);
  }

  getMarkerPath(): string {
    return join(this.getSentinelDir(), this.markerFilename);
  }

  getRunTimeoutSentinelDir(): string {
    return join(this.paseoHome, "plugin-data", "paseo-smart-router", AGY_RUN_TIMEOUT_SENTINEL_DIRNAME);
  }

  getRunTimeoutMarkerPath(): string {
    return join(this.getRunTimeoutSentinelDir(), this.markerFilename);
  }

  getMcpNormalizeSentinelDir(): string {
    return join(this.paseoHome, "plugin-data", "paseo-smart-router", AGY_MCP_NORMALIZE_SENTINEL_DIRNAME);
  }

  getMcpNormalizeMarkerPath(): string {
    return join(this.getMcpNormalizeSentinelDir(), this.markerFilename);
  }

  getStatus(): AgyScheduleHookStatus {
    return {
      enabled: this.desiredEnabled && !this.disposed,
      syncedPaths: [...this.lastSyncedPaths],
      errors: [...this.lastErrors],
    };
  }

  private runSerialized<T>(work: () => Promise<T>): Promise<T> {
    const next = this.syncChain.then(work);
    this.syncChain = next.then(
      () => {},
      () => {},
    );
    return next;
  }

  private async resolveSafeRealConfigDir(geminiDir: string, realHome: string): Promise<string> {
    const configDir = join(geminiDir, "config");
    const uid = typeof process.getuid === "function" ? process.getuid() : null;

    // Allow `<slot>/.gemini/config` symlinked to `~/.gemini/config` while confining real path to `$HOME`.
    try {
      const realConfig = await realpath(configDir);
      if (!isConfinedWithin(realHome, realConfig)) {
        throw new Error(`config directory escapes user home: ${configDir}`);
      }
      const st = await stat(realConfig);
      if (!st.isDirectory()) {
        throw new Error(`config path is not a directory: ${configDir}`);
      }
      if (uid !== null && st.uid !== uid) {
        throw new Error(`config directory is not owned by current user: ${configDir}`);
      }
      return realConfig;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code !== "ENOENT") throw err;
    }

    const rel = relative(this.home, configDir);
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
      throw new Error(`config directory escapes user home: ${configDir}`);
    }
    const verifyComponent = async (targetPath: string) => {
      const st = await lstat(targetPath);
      if (st.isSymbolicLink()) {
        const target = await realpath(targetPath);
        if (!isConfinedWithin(realHome, target)) {
          throw new Error(`symlink escapes user home: ${targetPath}`);
        }
        const targetStat = await stat(target);
        if (!targetStat.isDirectory()) {
          throw new Error(`symlink target is not a directory: ${targetPath}`);
        }
        if (uid !== null && targetStat.uid !== uid) {
          throw new Error(`symlink target is not owned by current user: ${targetPath}`);
        }
      } else if (!st.isDirectory()) {
        throw new Error(`path component is not a directory: ${targetPath}`);
      } else if (uid !== null && st.uid !== uid) {
        throw new Error(`path component is not owned by current user: ${targetPath}`);
      }
    };

    const segments = rel.split(sep).filter(Boolean);
    let cur = this.home;
    for (const seg of segments) {
      cur = join(cur, seg);
      try {
        await verifyComponent(cur);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | null)?.code;
        if (code !== "ENOENT") throw err;
        try {
          await mkdir(cur, { mode: 0o700 });
        } catch (mkdirErr) {
          const mkdirCode = (mkdirErr as NodeJS.ErrnoException | null)?.code;
          if (mkdirCode !== "EEXIST") throw mkdirErr;
          await verifyComponent(cur);
        }
      }
    }

    const realCreated = await realpath(configDir);
    if (!isConfinedWithin(realHome, realCreated)) {
      throw new Error(`created config directory escapes user home: ${configDir}`);
    }
    return realCreated;
  }

  private async withHooksFileLock<T>(realHooksPath: string, work: () => Promise<T>): Promise<T> {
    const lockPath = `${realHooksPath}.smart-router.lock`;
    const deadlineMs = Date.now() + 2_500;
    let acquired = false;
    while (!acquired) {
      try {
        const fh = await open(lockPath, "wx", 0o600);
        await fh.writeFile(`${process.pid}\n`, "utf8").catch(() => {});
        await fh.close().catch(() => {});
        acquired = true;
        break;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | null)?.code;
        if (code !== "EEXIST") throw err;
        // Reclaim stale lock left behind by a crashed process.
        const st = await lstat(lockPath).catch(() => null);
        if (st && Date.now() - st.mtimeMs > 10_000) {
          await rm(lockPath, { force: true }).catch(() => {});
          continue;
        }
        if (Date.now() >= deadlineMs) {
          throw new Error(`timed out acquiring hooks.json lock: ${realHooksPath}`);
        }
        await new Promise((r) => setTimeout(r, 15));
      }
    }
    try {
      return await work();
    } finally {
      await rm(lockPath, { force: true }).catch(() => {});
    }
  }

  private async upsertHooksFile(realHooksPath: string): Promise<void> {
    await this.withHooksFileLock(realHooksPath, async () => {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        let existingMode = 0o600;
        let existingRaw: string | null = null;
        let existingStat: Awaited<ReturnType<typeof lstat>> | null = null;

        try {
          existingStat = await lstat(realHooksPath);
          if (existingStat.isSymbolicLink() || !existingStat.isFile()) {
            throw new Error(`refusing to modify symlink or non-regular hooks.json: ${realHooksPath}`);
          }
          existingMode = existingStat.mode & 0o777;
          existingRaw = await readFile(realHooksPath, "utf8");
        } catch (err) {
          const code = (err as NodeJS.ErrnoException | null)?.code;
          if (code !== "ENOENT") throw err;
        }

        let doc: Record<string, unknown> = {};
        if (existingRaw !== null && existingRaw.trim().length > 0) {
          let parsed: unknown;
          try {
            parsed = JSON.parse(existingRaw.replace(/^\uFEFF/, ""));
          } catch {
            throw new Error(`refusing to overwrite malformed hooks.json: ${realHooksPath}`);
          }
          if (!isPlainObject(parsed)) {
            throw new Error(`refusing to overwrite non-object hooks.json: ${realHooksPath}`);
          }
          doc = { ...parsed };
        }

        const alreadyInstalled =
          JSON.stringify(doc[AGY_SCHEDULE_HOOK_KEY]) === JSON.stringify(AGY_SCHEDULE_HOOK_ENTRY) &&
          JSON.stringify(doc[AGY_MANAGER_BRAKE_HOOK_KEY]) === JSON.stringify(AGY_MANAGER_BRAKE_HOOK_ENTRY) &&
          JSON.stringify(doc[AGY_MCP_NORMALIZE_HOOK_KEY]) === JSON.stringify(AGY_MCP_NORMALIZE_HOOK_ENTRY) &&
          JSON.stringify(doc[AGY_EXIT_GATES_HOOK_KEY]) === JSON.stringify(AGY_EXIT_GATES_HOOK_ENTRY);
        if (alreadyInstalled && existingStat) {
          this.cachedHookStats.set(realHooksPath, {
            mtimeMs: existingStat.mtimeMs,
            size: existingStat.size,
          });
          return;
        }

        doc[AGY_SCHEDULE_HOOK_KEY] = AGY_SCHEDULE_HOOK_ENTRY;
        doc[AGY_MANAGER_BRAKE_HOOK_KEY] = AGY_MANAGER_BRAKE_HOOK_ENTRY;
        doc[AGY_MCP_NORMALIZE_HOOK_KEY] = AGY_MCP_NORMALIZE_HOOK_ENTRY;
        doc[AGY_EXIT_GATES_HOOK_KEY] = AGY_EXIT_GATES_HOOK_ENTRY;
        const serialized = `${JSON.stringify(doc, null, 2)}\n`;
        // Re-check file version before commit in case an older lock-unaware daemon updated it concurrently (M6).
        if (attempt === 0) {
          const preCommitStat = await lstat(realHooksPath).catch(() => null);
          const changedConcurrently =
            existingStat === null
              ? preCommitStat !== null
              : preCommitStat === null ||
                preCommitStat.ino !== existingStat.ino ||
                preCommitStat.size !== existingStat.size ||
                preCommitStat.mtimeMs !== existingStat.mtimeMs;
          if (changedConcurrently) continue;
        }
        await writeFileAtomicExclusive(realHooksPath, serialized, existingMode);
        if (existingStat !== null && existingMode !== 0o600) {
          await chmod(realHooksPath, existingMode).catch(() => {});
        }
        const postStat = await stat(realHooksPath).catch(() => null);
        if (postStat) {
          this.cachedHookStats.set(realHooksPath, {
            mtimeMs: postStat.mtimeMs,
            size: postStat.size,
          });
        }
        return;
      }
    });
  }

  /** Prune stale markers left behind by SIGKILL-terminated earlier processes on this host. */
  private async pruneDeadProcessMarkers(dir = this.getSentinelDir()): Promise<void> {
    let entries: string[];
    try {
      entries = await readdir(dir);
    } catch {
      return;
    }
    for (const name of entries) {
      if (name === this.markerFilename) continue;
      const match = MARKER_PID_RE.exec(name);
      if (!match) continue;
      const pid = Number(match[1]);
      if (pid === process.pid || isProcessAlive(pid)) continue;
      await rm(join(dir, name), { force: true }).catch(() => {});
    }
  }

  private async ensureRunTimeoutMarker(): Promise<string | null> {
    if (this.disposed || this.platform === "win32") return null;
    const markerPath = this.getRunTimeoutMarkerPath();
    try {
      await writeFileAtomicExclusive(markerPath, `${this.markerFilename}\n`, 0o600);
      if (this.disposed) {
        await rm(markerPath, { force: true }).catch(() => {});
        return null;
      }
      await this.pruneDeadProcessMarkers(this.getRunTimeoutSentinelDir());
      return null;
    } catch (err) {
      if (this.disposed) {
        await rm(markerPath, { force: true }).catch(() => {});
        return null;
      }
      const message = err instanceof Error ? err.message : String(err);
      this.logger.warn("[smart-router:agy-schedule-hook] failed to write run-timeout marker:", message);
      return message;
    }
  }

  private async ensureMcpNormalizeMarker(): Promise<string | null> {
    if (this.disposed || this.platform === "win32") return null;
    const markerPath = this.getMcpNormalizeMarkerPath();
    try {
      await writeFileAtomicExclusive(markerPath, `${this.markerFilename}\n`, 0o600);
      if (this.disposed) {
        await rm(markerPath, { force: true }).catch(() => {});
        return null;
      }
      await this.pruneDeadProcessMarkers(this.getMcpNormalizeSentinelDir());
      return null;
    } catch (err) {
      if (this.disposed) {
        await rm(markerPath, { force: true }).catch(() => {});
        return null;
      }
      const message = err instanceof Error ? err.message : String(err);
      this.logger.warn("[smart-router:agy-schedule-hook] failed to write mcp-normalize marker:", message);
      return message;
    }
  }

  /**
   * Remove this host's active markers when the host policy is explicitly toggled OFF.
   * Reports any non-ENOENT removal failure and keeps `pendingDisableCleanup = true` for retry.
   */
  private async clearHostMarkersForDisable(): Promise<string[]> {
    const dir = this.getSentinelDir();
    const errors: string[] = [];

    // Always attempt to remove our own marker first.
    try {
      await rm(this.getMarkerPath());
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code !== "ENOENT") {
        errors.push(err instanceof Error ? err.message : String(err));
      }
    }

    // Clear any stale markers from dead processes in this host's sentinel directory;
    // leave any live sibling reload instance's marker untouched unless it's our own.
    try {
      const entries = await readdir(dir);
      for (const name of entries) {
        if (!name.endsWith(MARKER_SUFFIX) || name === this.markerFilename) continue;
        const match = MARKER_PID_RE.exec(name);
        if (match) {
          const pid = Number(match[1]);
          if (pid === process.pid || isProcessAlive(pid)) continue;
        }
        try {
          await rm(join(dir, name));
        } catch (err) {
          const code = (err as NodeJS.ErrnoException | null)?.code;
          if (code !== "ENOENT") {
            errors.push(err instanceof Error ? err.message : String(err));
          }
        }
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code !== "ENOENT") {
        errors.push(err instanceof Error ? err.message : String(err));
      }
    }

    return errors;
  }

  private async removeOwnMarkerAsync(): Promise<void> {
    try {
      await rm(this.getMarkerPath());
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code !== "ENOENT") {
        this.logger.warn(
          "[smart-router:agy-schedule-hook] failed to remove instance marker:",
          err instanceof Error ? err.message : String(err),
        );
      }
    }
  }

  async sync(options: {
    readonly enabled: boolean;
    readonly forceIncludeDefault?: boolean;
  }): Promise<AgyScheduleHookSyncResult> {
    if (this.disposed) {
      return { syncedPaths: [], errors: [] };
    }
    this.desiredEnabled = options.enabled;
    this.desiredEpoch += 1;
    const opEpoch = this.desiredEpoch;
    return this.executeSync({
      enabled: options.enabled,
      forceIncludeDefault: options.forceIncludeDefault,
      expectedEpoch: opEpoch,
    });
  }

  private async executeSync(options: {
    readonly enabled: boolean;
    readonly forceIncludeDefault?: boolean;
    readonly expectedEpoch: number;
  }): Promise<AgyScheduleHookSyncResult> {
    return this.runSerialized(async () => {
      if (this.disposed || this.desiredEpoch !== options.expectedEpoch) {
        return { syncedPaths: [], errors: [] };
      }

      if (this.platform === "win32") {
        this.lastSyncedPaths = [];
        this.lastErrors = [];
        this.pendingDisableCleanup = false;
        if (options.enabled && !this.win32Warned) {
          this.win32Warned = true;
          this.logger.log(
            "[smart-router:agy-schedule-hook] PreToolUse hooks.json enforcement is skipped on win32; creation-time prompt guidance remains active",
          );
        }
        return { syncedPaths: [], errors: [] };
      }

      const errors = options.enabled ? [] : await this.clearHostMarkersForDisable();
      this.pendingDisableCleanup = errors.length > 0;
      for (const message of errors) {
        this.logger.warn("[smart-router:agy-schedule-hook] failed to clear marker on disable:", message);
      }
      if (options.enabled) {
        const markerPath = this.getMarkerPath();
        try {
          await writeFileAtomicExclusive(markerPath, `${this.markerFilename}\n`, 0o600);
        } catch (err) {
          if (this.disposed || this.desiredEpoch !== options.expectedEpoch) {
            return { syncedPaths: [], errors: [] };
          }
          const message = err instanceof Error ? err.message : String(err);
          this.lastErrors = [message];
          this.logger.warn("[smart-router:agy-schedule-hook] failed to write marker:", message);
          return { syncedPaths: [], errors: [message] };
        }
        await this.pruneDeadProcessMarkers();
      }
      if (this.disposed || this.desiredEpoch !== options.expectedEpoch) {
        if (options.enabled) await this.removeOwnMarkerAsync();
        return { syncedPaths: [], errors };
      }

      // All daemons share the hook file. Only the per-home markers switch enforcement.
      this.cachedHookStats.clear();
      const timeoutMarkerError = await this.ensureRunTimeoutMarker();
      if (timeoutMarkerError) errors.push(timeoutMarkerError);
      const mcpNormalizeMarkerError = await this.ensureMcpNormalizeMarker();
      if (mcpNormalizeMarkerError) errors.push(mcpNormalizeMarkerError);

      const realHome = await realpath(this.home).catch(() => this.home);
      const configStat = await stat(join(this.paseoHome, "config.json")).catch(() => null);
      const geminiDirs = await discoverAntigravityGeminiDirs({
        paseoHome: this.paseoHome,
        homeOverride: this.home,
        forceIncludeDefault: options.forceIncludeDefault,
      });

      const seenRealHooks = new Set<string>();
      const syncedPaths: string[] = [];

      for (const geminiDir of geminiDirs) {
        if (this.disposed || this.desiredEpoch !== options.expectedEpoch) break;
        try {
          const realConfigDir = await this.resolveSafeRealConfigDir(geminiDir, realHome);
          const realHooksPath = join(realConfigDir, "hooks.json");
          const canonicalKey = normalizePathKey(realHooksPath);
          if (seenRealHooks.has(canonicalKey)) continue;
          seenRealHooks.add(canonicalKey);

          await this.upsertHooksFile(realHooksPath);
          syncedPaths.push(realHooksPath);
        } catch (err) {
          if (this.disposed || this.desiredEpoch !== options.expectedEpoch) break;
          const message = err instanceof Error ? err.message : String(err);
          errors.push(message);
          this.logger.warn("[smart-router:agy-schedule-hook] failed to sync hooks.json:", message);
        }
      }

      if (this.disposed || this.desiredEpoch !== options.expectedEpoch) {
        if (!this.desiredEnabled || this.disposed) {
          await this.removeOwnMarkerAsync();
        }
        return { syncedPaths: [], errors: [] };
      }

      this.cachedConfigStat = configStat
        ? { mtimeMs: configStat.mtimeMs, size: configStat.size }
        : null;
      this.lastSyncedPaths = syncedPaths;
      this.lastErrors = errors;
      return { syncedPaths, errors };
    });
  }

  /**
   * Cheap self-healing check awaited on Antigravity session create/open and triggered on turns.
   * Also retries any previously failed disable marker cleanup so OFF never silently sticks ON.
   */
  async ensureSessionGuard(): Promise<void> {
    await this.runSerialized(async () => {
      if (this.disposed || this.platform === "win32") throw new Error("Session hook unavailable");
      const markerErr = await this.ensureRunTimeoutMarker();
      if (markerErr) throw new Error(`Failed to activate run-timeout marker: ${markerErr}`);
      const normalizeErr = await this.ensureMcpNormalizeMarker();
      if (normalizeErr) throw new Error(`Failed to activate mcp-normalize marker: ${normalizeErr}`);
      const dir = await this.resolveSafeRealConfigDir(join(this.home, ".gemini"), await realpath(this.home));
      await this.upsertHooksFile(join(dir, "hooks.json"));
    });
  }

  async ensureSynced(options?: { readonly forceIncludeDefault?: boolean }): Promise<AgyScheduleHookSyncResult> {
    if (this.platform === "win32") return { syncedPaths: [], errors: [] };
    const needsSync = async (): Promise<boolean> => {
      if (this.pendingDisableCleanup || this.lastErrors.length) return true;
      if (this.desiredEnabled && !(await fileExists(this.getMarkerPath()))) return true;
      if (!(await fileExists(this.getRunTimeoutMarkerPath()))) return true;
      if (!(await fileExists(this.getMcpNormalizeMarkerPath()))) return true;

      const curConfig = await stat(join(this.paseoHome, "config.json")).catch(() => null);
      if (
        (curConfig === null) !== (this.cachedConfigStat === null) ||
        (curConfig &&
          this.cachedConfigStat &&
          (curConfig.mtimeMs !== this.cachedConfigStat.mtimeMs ||
            curConfig.size !== this.cachedConfigStat.size))
      ) {
        return true;
      }

      if (!this.lastSyncedPaths.length || !this.cachedHookStats.size) return true;

      if (options?.forceIncludeDefault) {
        const defaultHooks = join(this.home, ".gemini", "config", "hooks.json");
        const realDefaultDir = await realpath(dirname(defaultHooks)).catch(() => null);
        const realDefaultHooks = realDefaultDir ? join(realDefaultDir, "hooks.json") : defaultHooks;
        if (!this.cachedHookStats.has(realDefaultHooks)) return true;
      }

      for (const [hooksPath, prev] of this.cachedHookStats) {
        const cur = await stat(hooksPath).catch(() => null);
        if (!cur || cur.mtimeMs !== prev.mtimeMs || cur.size !== prev.size) return true;
      }
      return false;
    };

    // A settings change publishes its epoch before the queued file update. Never
    // authorize an open from a previous success while that update is pending.
    for (let attempt = 0; attempt < 3 && !this.disposed; attempt++) {
      const expectedEpoch = this.desiredEpoch;
      const cached = await this.runSerialized(async () => {
        if (this.disposed || expectedEpoch !== this.desiredEpoch || await needsSync()) return;
        return { syncedPaths: [...this.lastSyncedPaths], errors: [...this.lastErrors] };
      });
      if (this.disposed || expectedEpoch !== this.desiredEpoch) continue;
      const result = cached ?? await this.executeSync({
        enabled: this.desiredEnabled,
        forceIncludeDefault: options?.forceIncludeDefault,
        expectedEpoch,
      });
      if (!this.disposed && expectedEpoch === this.desiredEpoch) return result;
    }
    return { syncedPaths: [], errors: ["Antigravity hook configuration did not settle."] };
  }

  /**
   * Synchronous teardown removing strictly this instance's own marker file (zero TOCTOU race
   * with overlapping reload instances and zero mutation of shared `hooks.json`).
   */
  dispose(): void {
    this.disposed = true;
    this.desiredEnabled = false;
    this.desiredEpoch += 1;
    this.cachedHookStats.clear();
    this.cachedConfigStat = null;
    for (const markerPath of [
      this.getMarkerPath(),
      this.getRunTimeoutMarkerPath(),
      this.getMcpNormalizeMarkerPath(),
    ]) {
      try {
        unlinkSync(markerPath);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | null)?.code;
        if (code !== "ENOENT") {
          this.logger.warn(
            "[smart-router:agy-schedule-hook] failed to unlink instance marker on dispose:",
            err instanceof Error ? err.message : String(err),
          );
        }
      }
    }
  }
}
