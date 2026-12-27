import { readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type {
  PluginHandlerContext,
  PluginHookPayload,
} from "@getpaseo/plugin/server";
import { hasNativeModeGuardOptOut } from "../shared/agent-helpers";
import {
  SMART_ROUTER_AUTO_BYPASS_REMOVAL_ACTION_ID,
  isClaudeCompoundDangerousRemovalRequest,
  type ClaudePermissionRequestLike,
} from "../shared/label-guards";
import type { ProviderRuntimeMeta } from "../shared/provider-family";
import type { SmartRouterConfig } from "../shared/settings";
import { expandHomePath } from "./isolated-home-guard";
import { resolvePaseoHome } from "./paths";

type Paseo = PluginHandlerContext["paseo"];
type PermissionBeforePayload = PluginHookPayload<"agent.permission.before">;

const DEFAULT_RETRY_DELAYS_MS = [0, 50, 250] as const;
const SEND_THROTTLE_MS = 2_000;
const MAX_TRACKED_KEYS = 256;

const delay = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function defaultManagedSettingsPath(platform = process.platform): string {
  if (platform === "darwin") {
    return "/Library/Application Support/ClaudeCode/managed-settings.json";
  }
  if (platform === "win32") {
    return "C:\\ProgramData\\ClaudeCode\\managed-settings.json";
  }
  return "/etc/claude-code/managed-settings.json";
}

function hasNonEmptyRuleValue(value: unknown): boolean {
  if (value === undefined || value === null || value === false) return false;
  if (Array.isArray(value)) return value.length > 0;
  if (isPlainObject(value)) return Object.keys(value).length > 0;
  return true;
}

async function inspectClaudeSettingsFileClean(filePath: string): Promise<boolean> {
  let raw: string;
  try {
    raw = await readFile(filePath, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") return true;
    return false;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return false;
  }
  if (!isPlainObject(parsed)) return false;

  if (parsed.disableBypassPermissionsMode) return false;

  if (parsed.permissions !== undefined) {
    if (!isPlainObject(parsed.permissions)) return false;
    if (hasNonEmptyRuleValue(parsed.permissions.ask)) return false;
    if (parsed.permissions.disableBypassPermissionsMode) return false;
  }

  if (parsed.hooks !== undefined) {
    if (!isPlainObject(parsed.hooks)) return false;
    if (hasNonEmptyRuleValue(parsed.hooks.PreToolUse)) return false;
  }

  return true;
}

async function inspectManagedSettingsDropInDirClean(managedSettingsPath: string): Promise<boolean> {
  const dropInDir = join(dirname(managedSettingsPath), "managed-settings.d");
  let entries: string[];
  try {
    entries = await readdir(dropInDir);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") return true;
    return false;
  }
  for (const name of entries) {
    if (!name.endsWith(".json")) continue;
    const clean = await inspectClaudeSettingsFileClean(join(dropInDir, name));
    if (!clean) return false;
  }
  return true;
}

async function resolveLinkedWorktreeMainRoot(dir: string): Promise<string | null> {
  const dotGit = join(dir, ".git");
  let info;
  try {
    info = await stat(dotGit);
  } catch {
    return null;
  }
  if (!info.isFile()) return null;
  const content = await readFile(dotGit, "utf8").catch(() => "");
  const match = /^\s*gitdir:\s*(.+?)\s*$/m.exec(content);
  if (!match?.[1]) return null;
  const gitDir = resolve(dir, match[1]);
  const worktreesMarker = `${join(".git", "worktrees")}`;
  const markerIdx = gitDir.lastIndexOf(worktreesMarker);
  if (markerIdx <= 0) return null;
  return dirname(gitDir.slice(0, markerIdx + ".git".length));
}

async function collectAncestorClaudeSettingsPaths(
  cwd: string | null | undefined,
): Promise<string[]> {
  if (!cwd || typeof cwd !== "string" || !cwd.trim()) return [];
  const files = new Set<string>();
  const visitedDirs = new Set<string>();
  const queue: string[] = [resolve(cwd)];

  while (queue.length > 0) {
    let dir = queue.shift()!;
    while (dir && !visitedDirs.has(dir)) {
      visitedDirs.add(dir);
      files.add(join(dir, ".claude", "settings.json"));
      files.add(join(dir, ".claude", "settings.local.json"));
      const mainRoot = await resolveLinkedWorktreeMainRoot(dir);
      if (mainRoot && !visitedDirs.has(mainRoot)) {
        queue.push(mainRoot);
      }
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  return Array.from(files);
}

function hasDisallowedProviderOverrides(entry: Record<string, unknown>): boolean {
  if (entry.settings !== undefined && entry.settings !== null) return true;
  if (Array.isArray(entry.extraArgs) && entry.extraArgs.length > 0) return true;
  if (isPlainObject(entry.extraArgs) && Object.keys(entry.extraArgs).length > 0) return true;
  if (Array.isArray(entry.args) && entry.args.length > 0) return true;
  const optionsObj = isPlainObject(entry.providerOptions)
    ? entry.providerOptions
    : isPlainObject(entry.options)
      ? entry.options
      : null;
  if (
    optionsObj &&
    ((optionsObj.settings !== undefined && optionsObj.settings !== null) ||
      (optionsObj.extraArgs !== undefined && optionsObj.extraArgs !== null))
  ) {
    return true;
  }
  return false;
}

interface ResolvedNativeClaudeConfig {
  readonly ok: boolean;
  readonly claudeConfigDirs: readonly string[];
}

async function resolveNativeClaudeConfig(params: {
  providerId: string;
  providerMeta: readonly ProviderRuntimeMeta[];
  homeDir: string;
  paseoHome: string;
  launchConfigDir?: string | null;
}): Promise<ResolvedNativeClaudeConfig> {
  const defaultDir =
    typeof process.env.CLAUDE_CONFIG_DIR === "string" && process.env.CLAUDE_CONFIG_DIR.trim()
      ? expandHomePath(process.env.CLAUDE_CONFIG_DIR.trim(), params.homeDir)
      : join(params.homeDir, ".claude");

  let providersObj: Record<string, unknown> = {};
  const configPath = join(params.paseoHome, "config.json");
  try {
    const raw = await readFile(configPath, "utf8");
    const parsed = JSON.parse(raw);
    if (!isPlainObject(parsed)) return { ok: false, claudeConfigDirs: [] };
    const agents = parsed.agents;
    if (agents !== undefined) {
      if (!isPlainObject(agents)) return { ok: false, claudeConfigDirs: [] };
      if (agents.providers !== undefined) {
        if (!isPlainObject(agents.providers)) return { ok: false, claudeConfigDirs: [] };
        providersObj = agents.providers;
      }
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code !== "ENOENT") return { ok: false, claudeConfigDirs: [] };
  }

  const metaById = new Map(params.providerMeta.map((entry) => [entry.id, entry]));

  // Walk provider inheritance chain: only built-in "claude" or profiles strictly extending "claude" qualify.
  const visited = new Set<string>();
  const chain: string[] = [];
  let cursor: string | null = params.providerId;
  let reachedNativeClaude = false;
  while (cursor && !visited.has(cursor)) {
    visited.add(cursor);
    chain.push(cursor);
    if (cursor === "claude") {
      reachedNativeClaude = true;
      break;
    }
    const cfgEntry: unknown = providersObj[cursor];
    const cfgExtends: string | null =
      isPlainObject(cfgEntry) && typeof cfgEntry.extends === "string" && cfgEntry.extends.trim()
        ? cfgEntry.extends.trim()
        : null;
    const metaExtends: string | null = metaById.get(cursor)?.extendsProvider?.trim() || null;
    if (cfgExtends && metaExtends && cfgExtends !== metaExtends) {
      return { ok: false, claudeConfigDirs: [] };
    }
    cursor = cfgExtends ?? metaExtends;
  }
  if (!reachedNativeClaude) {
    return { ok: false, claudeConfigDirs: [] };
  }

  // Fresh config.json is authoritative; also inspect any cached isolatedHomePath and launch override
  // so stale caches can never hide active restrictions in the real config directory.
  const dirs = new Set<string>();
  let configDir = defaultDir;
  let explicitConfigDir = false;
  for (let i = chain.length - 1; i >= 0; i -= 1) {
    const id = chain[i]!;
    const rawEntry = providersObj[id];
    if (rawEntry !== undefined) {
      if (!isPlainObject(rawEntry)) return { ok: false, claudeConfigDirs: [] };
      if (hasDisallowedProviderOverrides(rawEntry)) {
        return { ok: false, claudeConfigDirs: [] };
      }
      const env = isPlainObject(rawEntry.env) ? rawEntry.env : null;
      if (env && typeof env.CLAUDE_CONFIG_DIR === "string" && env.CLAUDE_CONFIG_DIR.trim()) {
        configDir = expandHomePath(env.CLAUDE_CONFIG_DIR.trim(), params.homeDir);
        explicitConfigDir = true;
      }
    }
    const meta = metaById.get(id);
    if (meta?.isolatedHomePath?.trim()) {
      const metaDir = expandHomePath(meta.isolatedHomePath.trim(), params.homeDir);
      dirs.add(metaDir);
      if (!explicitConfigDir) {
        configDir = metaDir;
      }
    }
  }
  dirs.add(configDir);
  if (params.launchConfigDir?.trim()) {
    dirs.add(expandHomePath(params.launchConfigDir.trim(), params.homeDir));
  }

  return { ok: true, claudeConfigDirs: Array.from(dirs) };
}

function hasDisallowedLiveOptions(options: Record<string, unknown> | null | undefined): boolean {
  if (!options) return false;
  return (
    (options.settings !== undefined && options.settings !== null) ||
    (options.extraArgs !== undefined && options.extraArgs !== null) ||
    (options.hooks !== undefined && options.hooks !== null) ||
    (options.permissionPromptToolName !== undefined && options.permissionPromptToolName !== null)
  );
}

interface PendingPermissionLike extends ClaudePermissionRequestLike {
  readonly id: string;
}

interface LiveAgentLike {
  readonly id?: string;
  readonly provider: string;
  readonly cwd?: string | null;
  readonly status?: string;
  readonly archivedAt?: string | null;
  readonly currentModeId?: string | null;
  readonly labels?: Readonly<Record<string, string>> | null;
  readonly metadata?: Readonly<Record<string, unknown>> | null;
  readonly options?: Record<string, unknown> | null;
  readonly pendingPermissions?: readonly PendingPermissionLike[] | null;
}

export type PermissionBeforeDecision = { readonly type: "allow" };

export interface ClaudeBypassRemovalDeps {
  readonly getConfig: () => SmartRouterConfig;
  readonly isSettingsUsable?: () => boolean;
  readonly getProviderMeta?: () => Promise<readonly ProviderRuntimeMeta[]>;
  readonly tryClaimRequest?: (agentId: string, requestId: string) => boolean;
  readonly releaseClaimedRequest?: (agentId: string, requestId: string) => void;
  readonly homeDir?: string;
  readonly paseoHome?: string;
  readonly managedSettingsPath?: string;
  readonly retryDelaysMs?: readonly number[];
}

export class ClaudeBypassRemovalCoordinator {
  private readonly inFlightGen = new Map<string, number>();
  private readonly recentAttempts = new Map<string, number>();
  private readonly launchEnvByAgent = new Map<
    string,
    { readonly claudeConfigDir?: string; readonly unsafeOverride?: boolean }
  >();
  private generation = 0;
  private disposed = false;

  constructor(private readonly deps: ClaudeBypassRemovalDeps) {}

  private isEnabled(): boolean {
    return (
      !this.disposed &&
      this.deps.isSettingsUsable?.() !== false &&
      this.deps.getConfig().policy.claudeBypassCompoundRemoval === true
    );
  }

  private rememberAttempt(key: string, nowMs: number): void {
    this.recentAttempts.set(key, nowMs);
    while (this.recentAttempts.size > MAX_TRACKED_KEYS) {
      const oldest = this.recentAttempts.keys().next().value;
      if (!oldest) break;
      this.recentAttempts.delete(oldest);
    }
  }

  onOpenBefore(request: { readonly agentId: string; readonly env?: Readonly<Record<string, string>> }): void {
    const env = request.env;
    if (!env) return;
    const rawDir = typeof env.CLAUDE_CONFIG_DIR === "string" ? env.CLAUDE_CONFIG_DIR.trim() : "";
    const unsafeOverride = Boolean(
      (typeof env.CLAUDE_SETTINGS === "string" && env.CLAUDE_SETTINGS.trim()) ||
      (typeof env.CLAUDE_CODE_SETTINGS === "string" && env.CLAUDE_CODE_SETTINGS.trim()),
    );
    if (!rawDir && !unsafeOverride) {
      this.launchEnvByAgent.delete(request.agentId);
      return;
    }
    this.launchEnvByAgent.set(request.agentId, {
      ...(rawDir ? { claudeConfigDir: rawDir } : {}),
      ...(unsafeOverride ? { unsafeOverride: true } : {}),
    });
    while (this.launchEnvByAgent.size > MAX_TRACKED_KEYS) {
      const oldest = this.launchEnvByAgent.keys().next().value;
      if (!oldest) break;
      this.launchEnvByAgent.delete(oldest);
    }
  }

  onAgentEnded(agentId: string): void {
    this.launchEnvByAgent.delete(agentId);
  }

  private isLiveAgentEligible(
    live: LiveAgentLike | undefined,
    agentId: string,
    expectedProvider: string,
  ): live is LiveAgentLike {
    if (!live) return false;
    return !(
      (live.id && live.id !== agentId) ||
      live.archivedAt ||
      live.status === "closed" ||
      live.provider !== expectedProvider ||
      hasNativeModeGuardOptOut(live) ||
      live.currentModeId !== "bypassPermissions" ||
      hasDisallowedLiveOptions(live.options)
    );
  }

  private async verifyCleanPolicy(live: LiveAgentLike, agentId: string): Promise<boolean> {
    if (hasDisallowedLiveOptions(live.options)) return false;
    const launchEnv = this.launchEnvByAgent.get(agentId);
    if (launchEnv?.unsafeOverride) return false;

    const homeDir = this.deps.homeDir ?? homedir();
    const paseoHome = this.deps.paseoHome ?? resolvePaseoHome();
    const providerMeta = this.deps.getProviderMeta
      ? await this.deps.getProviderMeta().catch(() => [] as readonly ProviderRuntimeMeta[])
      : [];

    const resolved = await resolveNativeClaudeConfig({
      providerId: live.provider,
      providerMeta,
      homeDir,
      paseoHome,
      launchConfigDir: launchEnv?.claudeConfigDir ?? null,
    });
    if (!resolved.ok) return false;

    const managedPath = this.deps.managedSettingsPath ?? defaultManagedSettingsPath();
    if (!(await inspectManagedSettingsDropInDirClean(managedPath))) return false;

    const paths = new Set<string>([
      managedPath,
      ...(await collectAncestorClaudeSettingsPaths(live.cwd)),
    ]);
    for (const dir of resolved.claudeConfigDirs) {
      paths.add(join(dir, "settings.json"));
      paths.add(join(dir, "settings.local.json"));
    }

    for (const filePath of paths) {
      const clean = await inspectClaudeSettingsFileClean(filePath);
      if (!clean) return false;
    }
    return true;
  }

  private async tryApprove(
    agentId: string,
    requestId: string,
    expectedProvider: string,
    paseo: Paseo,
    expectedGeneration: number,
    hookRequest?: PendingPermissionLike,
  ): Promise<PermissionBeforeDecision | undefined> {
    if (!this.isEnabled() || expectedGeneration !== this.generation) return undefined;
    const key = `${agentId}:${requestId}`;
    if (this.inFlightGen.get(key) === expectedGeneration) return undefined;
    const lastAttempt = this.recentAttempts.get(key);
    if (lastAttempt !== undefined && Date.now() - lastAttempt < SEND_THROTTLE_MS) return undefined;
    this.inFlightGen.set(key, expectedGeneration);

    try {
      const handle = paseo.agents.ref(agentId);
      const delays = this.deps.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
      for (const ms of delays) {
        if (ms > 0) await delay(ms);
        if (!this.isEnabled() || expectedGeneration !== this.generation) return undefined;

        const refreshed = await handle.refresh().catch(() => null);
        const live = refreshed?.agent as LiveAgentLike | undefined;
        if (!live) continue;
        if (!this.isLiveAgentEligible(live, agentId, expectedProvider)) {
          return undefined;
        }

        const pending = live.pendingPermissions?.find((item) => item.id === requestId);
        const seenInPending = Boolean(pending);
        if (pending) {
          if (!isClaudeCompoundDangerousRemovalRequest(pending)) return undefined;
        } else if (!hookRequest) {
          // A recovery scan only answers permissions still pending on the daemon.
          continue;
        } else if (!isClaudeCompoundDangerousRemovalRequest(hookRequest)) {
          return undefined;
        }

        const policyClean = await this.verifyCleanPolicy(live, agentId);
        if (!policyClean) return undefined;
        if (!this.isEnabled() || expectedGeneration !== this.generation) return undefined;

        // Re-verify live agent mode, opt-out, options, and pending state after async settings I/O (TOCTOU).
        const rechecked = (await handle.refresh().catch(() => null))?.agent as
          | LiveAgentLike
          | undefined;
        if (!this.isLiveAgentEligible(rechecked, agentId, expectedProvider)) {
          return undefined;
        }
        if (!this.isEnabled() || expectedGeneration !== this.generation) return undefined;

        const recheckedPending = rechecked.pendingPermissions?.find((item) => item.id === requestId);
        if (recheckedPending) {
          if (!isClaudeCompoundDangerousRemovalRequest(recheckedPending)) return undefined;
          if (this.deps.tryClaimRequest && !this.deps.tryClaimRequest(agentId, requestId)) {
            return undefined;
          }
          try {
            await handle.respondToPermission({
              requestId,
              response: {
                behavior: "allow",
                selectedActionId: SMART_ROUTER_AUTO_BYPASS_REMOVAL_ACTION_ID,
              },
            });
            this.rememberAttempt(key, Date.now());
          } catch (error) {
            this.deps.releaseClaimedRequest?.(agentId, requestId);
            console.warn(
              "[smart-router:claude-bypass-removal] failed to auto-approve compound removal",
              agentId,
              requestId,
              error,
            );
          }
          return undefined;
        }

        if (!hookRequest || seenInPending) {
          return undefined;
        }

        // Paseo >=0.22.5 awaits agent.permission.before before inserting into pendingPermissions;
        // returning { type: "allow" } resolves pre-broadcast with zero popup or Inbox card flash.
        if (this.deps.tryClaimRequest && !this.deps.tryClaimRequest(agentId, requestId)) {
          return undefined;
        }
        this.rememberAttempt(key, Date.now());
        return { type: "allow" };
      }
      return undefined;
    } finally {
      if (this.inFlightGen.get(key) === expectedGeneration) {
        this.inFlightGen.delete(key);
      }
    }
  }

  async onPermissionBefore(
    { agent, request }: PermissionBeforePayload,
    paseo: Paseo,
  ): Promise<PermissionBeforeDecision | undefined> {
    if (!this.isEnabled()) return undefined;
    if (hasNativeModeGuardOptOut(agent)) return undefined;
    if (!isClaudeCompoundDangerousRemovalRequest(request)) return undefined;
    return this.tryApprove(agent.id, request.id, agent.provider, paseo, this.generation, request);
  }

  async recover(paseo: Paseo): Promise<void> {
    if (!this.isEnabled()) return;
    const generation = this.generation;
    let cursor: string | undefined;
    do {
      const page = await paseo.agents.list({
        includeBackground: true,
        page: { limit: 100, cursor },
      });
      if (generation !== this.generation || !this.isEnabled()) return;
      const tasks: Array<Promise<PermissionBeforeDecision | undefined>> = [];
      for (const { agent } of page.entries) {
        if (
          agent.archivedAt ||
          agent.status === "closed" ||
          agent.currentModeId !== "bypassPermissions" ||
          hasNativeModeGuardOptOut(agent)
        ) {
          continue;
        }
        for (const req of agent.pendingPermissions ?? []) {
          if (req.id && isClaudeCompoundDangerousRemovalRequest(req)) {
            tasks.push(this.tryApprove(agent.id, req.id, agent.provider, paseo, generation));
          }
        }
      }
      if (tasks.length > 0) await Promise.all(tasks);
      cursor = page.pageInfo?.hasMore ? (page.pageInfo.nextCursor ?? undefined) : undefined;
    } while (cursor && generation === this.generation && this.isEnabled());
  }

  reset(): void {
    this.generation += 1;
    this.recentAttempts.clear();
  }

  dispose(): void {
    this.disposed = true;
    this.launchEnvByAgent.clear();
    this.reset();
  }
}
