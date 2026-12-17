import { randomBytes } from "node:crypto";
import { readFileSync, unlinkSync } from "node:fs";
import { chmod, lstat, mkdir, readFile, realpath, rm, stat } from "node:fs/promises";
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
import { resolvePaseoHome } from "./paths";

export const AGY_SCHEDULE_HOOK_KEY = "paseo-smart-router-ban-schedule";
export const AGY_SCHEDULE_SENTINEL_FILENAME = "agy-ban-schedule.enabled";

export const AGY_SCHEDULE_HOOK_REASON =
  "Antigravity built-in schedule is disabled in Paseo sessions because it holds the ACP turn open and blocks incoming subagent callbacks and send_agent_prompt messages. End your turn to wait for subagents or peer replies, or use Paseo native create_heartbeat, subscribe_change_request, or Paseo schedules for timed or external waits.";

const DENY_PAYLOAD_JSON = JSON.stringify({
  decision: "deny",
  reason: AGY_SCHEDULE_HOOK_REASON,
});

// Pure POSIX sh command executed by Antigravity CLI via `sh -c`:
// - Drains stdin so the parent never sees SIGPIPE.
// - Emits empty stdout + exit 0 (true no-op, never `decision: "allow"`) when PASEO_AGENT_ID is
//   unset (non-Paseo CLI/IDE sessions) or when the Paseo host's sentinel file is absent.
// - Resolves PASEO_HOME with ${HOME}/.paseo fallback to stay aligned with `resolvePaseoHome()`.
export const AGY_SCHEDULE_HOOK_COMMAND =
  `cat >/dev/null; h="\${PASEO_HOME:-\${HOME:+\${HOME}/.paseo}}"; ` +
  `if [ -n "\${PASEO_AGENT_ID:-}" ] && [ -n "$h" ] && [ -f "$h/plugin-data/paseo-smart-router/${AGY_SCHEDULE_SENTINEL_FILENAME}" ]; then ` +
  `printf '%s\\n' '${DENY_PAYLOAD_JSON}'; fi`;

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
  ],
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
 * and any isolated custom Antigravity `--gemini-dir` roots.
 *
 * - Installs a single namespaced key (`paseo-smart-router-ban-schedule`) in `<gemini-dir>/config/hooks.json`
 *   gated by `<PASEO_HOME>/plugin-data/paseo-smart-router/agy-ban-schedule.enabled` and `PASEO_AGENT_ID`.
 * - Hot-reloads immediately on both newly created and already-running standing Antigravity ACP sessions
 *   without reopening or restarting sessions.
 * - Multi-daemon safe: toggling OFF or disposing only removes this daemon's own sentinel file (and on
 *   `dispose()`, only when the sentinel matches this instance's ownership token) without deleting the
 *   shared hook key from `hooks.json`.
 */
export class AgyScheduleHookManager {
  private readonly paseoHome: string;
  private readonly home: string;
  private readonly platform: NodeJS.Platform;
  private readonly logger: Pick<Console, "warn" | "log">;
  private readonly instanceToken: string;
  private syncChain: Promise<void> = Promise.resolve();
  private cachedHookStats = new Map<string, CachedHookStat>();
  private cachedConfigStat: CachedHookStat | null = null;
  private desiredEnabled = false;
  private desiredEpoch = 0;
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
    this.instanceToken = `${process.pid}:${randomBytes(8).toString("hex")}`;
  }

  getSentinelPath(): string {
    return join(
      this.paseoHome,
      "plugin-data",
      "paseo-smart-router",
      AGY_SCHEDULE_SENTINEL_FILENAME,
    );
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

    // Verify existing path (allowing `<slot>/.gemini/config` symlinked to `~/.gemini/config`)
    // or create `<gemini-dir>/config` safely without crossing symlinks outside `realHome`.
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

    // Create missing parent chain safely within realHome.
    const rel = relative(this.home, configDir);
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
      throw new Error(`config directory escapes user home: ${configDir}`);
    }
    const segments = rel.split(sep).filter(Boolean);
    let cur = this.home;
    for (const seg of segments) {
      cur = join(cur, seg);
      try {
        const st = await lstat(cur);
        if (st.isSymbolicLink()) {
          const target = await realpath(cur);
          if (!isConfinedWithin(realHome, target)) {
            throw new Error(`symlink escapes user home: ${cur}`);
          }
          const targetStat = await stat(target);
          if (!targetStat.isDirectory()) {
            throw new Error(`symlink target is not a directory: ${cur}`);
          }
          if (uid !== null && targetStat.uid !== uid) {
            throw new Error(`symlink target is not owned by current user: ${cur}`);
          }
        } else if (!st.isDirectory()) {
          throw new Error(`path component is not a directory: ${cur}`);
        } else if (uid !== null && st.uid !== uid) {
          throw new Error(`path component is not owned by current user: ${cur}`);
        }
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | null)?.code;
        if (code !== "ENOENT") throw err;
        await mkdir(cur, { mode: 0o700 });
      }
    }

    const realCreated = await realpath(configDir);
    if (!isConfinedWithin(realHome, realCreated)) {
      throw new Error(`created config directory escapes user home: ${configDir}`);
    }
    return realCreated;
  }

  private async upsertHooksFile(realHooksPath: string): Promise<void> {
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
      JSON.stringify(doc[AGY_SCHEDULE_HOOK_KEY]) === JSON.stringify(AGY_SCHEDULE_HOOK_ENTRY);
    if (alreadyInstalled && existingStat) {
      this.cachedHookStats.set(realHooksPath, {
        mtimeMs: existingStat.mtimeMs,
        size: existingStat.size,
      });
      return;
    }

    doc[AGY_SCHEDULE_HOOK_KEY] = AGY_SCHEDULE_HOOK_ENTRY;
    const serialized = `${JSON.stringify(doc, null, 2)}\n`;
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
  }

  private async removeOwnedSentinelAsync(): Promise<void> {
    const sentinelPath = this.getSentinelPath();
    try {
      const content = await readFile(sentinelPath, "utf8");
      if (content.trim() === this.instanceToken) {
        await rm(sentinelPath, { force: true });
      }
    } catch {
      // Missing or unreadable sentinel: nothing to remove.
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
        if (options.enabled && !this.win32Warned) {
          this.win32Warned = true;
          this.logger.log(
            "[smart-router:agy-schedule-hook] PreToolUse hooks.json enforcement is skipped on win32; creation-time prompt guidance remains active",
          );
        }
        return { syncedPaths: [], errors: [] };
      }

      const sentinelPath = this.getSentinelPath();
      if (!options.enabled) {
        this.lastSyncedPaths = [];
        this.lastErrors = [];
        this.cachedHookStats.clear();
        this.cachedConfigStat = null;
        await rm(sentinelPath, { force: true }).catch(() => {});
        return { syncedPaths: [], errors: [] };
      }

      try {
        await writeFileAtomicExclusive(sentinelPath, `${this.instanceToken}\n`, 0o600);
      } catch (err) {
        if (this.disposed || this.desiredEpoch !== options.expectedEpoch) {
          return { syncedPaths: [], errors: [] };
        }
        throw err;
      }
      if (this.disposed || this.desiredEpoch !== options.expectedEpoch) {
        await this.removeOwnedSentinelAsync();
        return { syncedPaths: [], errors: [] };
      }

      const realHome = await realpath(this.home).catch(() => this.home);
      const configStat = await stat(join(this.paseoHome, "config.json")).catch(() => null);
      const geminiDirs = await discoverAntigravityGeminiDirs({
        paseoHome: this.paseoHome,
        homeOverride: this.home,
        forceIncludeDefault: options.forceIncludeDefault,
      });

      const seenRealHooks = new Set<string>();
      const syncedPaths: string[] = [];
      const errors: string[] = [];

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
          await this.removeOwnedSentinelAsync();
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
   * Cheap self-healing check triggered on Antigravity session open/turn events.
   * Skips JSON parsing and writes when both our host sentinel and all cached hooks.json files
   * remain unchanged. Bound to `desiredEpoch` so an in-flight check can never resurrect the
   * sentinel after a concurrent toggle OFF or `dispose()`.
   */
  async ensureSynced(options?: { readonly forceIncludeDefault?: boolean }): Promise<void> {
    if (this.disposed || !this.desiredEnabled || this.platform === "win32") return;
    const opEpoch = this.desiredEpoch;

    const needsSync = async (): Promise<boolean> => {
      if (this.disposed || !this.desiredEnabled || this.desiredEpoch !== opEpoch) return false;
      try {
        const sentinelContent = await readFile(this.getSentinelPath(), "utf8");
        if (sentinelContent.trim() !== this.instanceToken) return true;
      } catch {
        return true;
      }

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

      if (this.cachedHookStats.size === 0) return true;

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

    if (!(await needsSync())) return;
    if (this.disposed || !this.desiredEnabled || this.desiredEpoch !== opEpoch) return;
    await this.executeSync({
      enabled: true,
      forceIncludeDefault: options?.forceIncludeDefault,
      expectedEpoch: opEpoch,
    });
  }

  /**
   * Synchronous cleanup so disabling or removing the plugin immediately removes THIS instance's
   * sentinel before the plugin subprocess exits, without racing a newly started replacement instance
   * or deleting the shared `hooks.json` key used by any other Paseo daemon on the same machine.
   */
  dispose(): void {
    this.disposed = true;
    this.desiredEnabled = false;
    this.desiredEpoch += 1;
    this.cachedHookStats.clear();
    this.cachedConfigStat = null;
    const sentinelPath = this.getSentinelPath();
    try {
      const content = readFileSync(sentinelPath, "utf8");
      if (content.trim() === this.instanceToken) {
        unlinkSync(sentinelPath);
      }
    } catch {
      // Already absent or unreadable.
    }
  }
}
