import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join, sep } from "node:path";
import {
  isFamilyDisabled,
  type AccountLifecycleState,
  type AccountRefreshState,
  type ProviderBaseFamily,
} from "../shared/provider-family";
import type {
  AccountLoginFlow,
  AccountLoginSessionView,
  AccountLoginStatus,
  AccountStateChangeReason,
} from "../shared/rpc";
import {
  inspectAntigravityIsolatedHome,
  inspectClaudeIsolatedHome,
  inspectCodexIsolatedHome,
  probeCodexAppServerSnapshot,
  probeIsolatedAntigravityProfile,
  probeIsolatedClaudeAuth,
  readClaudeHomeIdentity,
  readCodexHomeIdentity,
} from "./engine-profile-probes";
import {
  AGY_CONFLICTING_AUTH_ENV_KEYS,
  CLAUDE_STRIP_AUTH_ENV_KEYS,
  CODEX_STRIP_AUTH_ENV_KEYS,
  buildToolEnv,
  resolveCanonicalPathKey,
  shellQuote,
  verifyExistingPrivateDirNoSymlink,
  type VerifyPrivateDirOptions,
} from "./isolated-home-guard";
import { resolvePaseoHome } from "./paths";
import { readHostProviderMetaResult } from "./provider-profile-store";

export type SupportedLoginFamily = "codex" | "claude" | "better-paseo-antigravity";

export interface PostLoginRefreshOutcome {
  ok: boolean;
  refreshedUsage: boolean;
  error?: string;
}

const MAX_ACTIVE_LOGIN_SESSIONS = 4;
const DEFAULT_LOGIN_TTL_MS = 10 * 60_000;
const DEFAULT_STARTUP_TIMEOUT_MS = 15_000;
const TERMINAL_RETENTION_MS = 5 * 60_000;
const MAX_OUTPUT_BUFFER_CHARS = 64 * 1024;
const DEFAULT_KILL_GRACE_MS = 1_500;
const DEFAULT_POST_LOGIN_REFRESH_WAIT_MS = 6_000;

const ALLOWED_OAUTH_ORIGINS: Record<SupportedLoginFamily, ReadonlySet<string>> = {
  codex: new Set(["https://auth.openai.com"]),
  "better-paseo-antigravity": new Set(["https://accounts.google.com"]),
  claude: new Set(["https://claude.ai", "https://console.anthropic.com"]),
};

export function stripAnsiEscapes(raw: string): string {
  return raw
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, "");
}

export function validateOAuthUrl(
  family: SupportedLoginFamily,
  rawUrl: string,
): string | null {
  const cleaned = rawUrl.trim().replace(/[.,;)>]+$/u, "");
  if (!cleaned || cleaned.length > 2048 || /[\u0000-\u001f\u007f\s]/.test(cleaned)) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(cleaned);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password) {
    return null;
  }
  if (!ALLOWED_OAUTH_ORIGINS[family].has(parsed.origin)) {
    return null;
  }
  return parsed.href;
}

export function extractCompleteLines(rawOutput: string): string[] {
  const clean = stripAnsiEscapes(rawOutput);
  const lastNl = clean.lastIndexOf("\n");
  if (lastNl < 0) return [];
  return clean.slice(0, lastNl).split(/\r?\n/);
}

export function extractVerificationUrl(
  family: SupportedLoginFamily,
  rawOutput: string,
): string | null {
  const lines = extractCompleteLines(rawOutput);
  for (const line of lines) {
    const matches = line.match(/https:\/\/[^\s"'<>]+/g);
    if (!matches) continue;
    for (const candidate of matches) {
      const valid = validateOAuthUrl(family, candidate);
      if (valid) return valid;
    }
  }
  return null;
}

export function extractCodexDeviceCode(rawOutput: string): string | null {
  const lines = extractCompleteLines(rawOutput);
  for (const line of lines) {
    const trimmed = line.trim();
    if (/^[A-Z0-9]{3,6}-[A-Z0-9]{4,8}$/.test(trimmed) && /\d/.test(trimmed)) {
      return trimmed;
    }
  }
  return null;
}

export function sanitizeSubmittedAuthCode(rawCode: string): string {
  const stripped = rawCode.replace(/[\r\n\0]/g, "").trim();
  if (!stripped || stripped.length > 2048) {
    throw new Error("授权码为空或超出允许长度，请重新粘贴完整的授权码或回调链接。");
  }
  return stripped;
}

export function formatShellHomePath(absPath: string, homeOverride?: string): string {
  const home = (homeOverride ?? homedir()).replace(/[\\/]+$/u, "");
  if (absPath.startsWith(`${home}/`)) {
    const suffix = absPath.slice(home.length);
    const escaped = suffix.replace(/(["\\$`])/g, "\\$1");
    return `"$HOME${escaped}"`;
  }
  return shellQuote(absPath);
}

export function buildFallbackCommand(
  family: SupportedLoginFamily,
  isolatedHome: string,
  homeOverride?: string,
): string {
  const quoted = formatShellHomePath(isolatedHome, homeOverride);
  if (family === "codex") {
    return `CODEX_HOME=${quoted} codex login --device-auth`;
  }
  if (family === "claude") {
    return `env -u CLAUDE_CODE_OAUTH_TOKEN -u CLAUDE_CODE_OAUTH_REFRESH_TOKEN -u CLAUDE_SECURESTORAGE_CONFIG_DIR -u ANTHROPIC_PROFILE -u ANTHROPIC_API_KEY CLAUDE_CONFIG_DIR=${quoted} claude auth login --claudeai`;
  }
  return `env -u AGY_ADC_AUTH -u GOOGLE_APPLICATION_CREDENTIALS HOME=${quoted} AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 agy login --no-browser`;
}

function flowForFamily(family: SupportedLoginFamily): AccountLoginFlow {
  if (family === "codex") return "device_code";
  if (family === "better-paseo-antigravity") return "url_and_code";
  return "url_with_optional_code";
}

export function classifySanitizedLoginFailure(
  stderrOutput: string,
  stdoutOutput: string,
  exitCode: number | null,
  spawnErrCode?: string,
): string {
  if (spawnErrCode === "ENOENT") {
    return "本机未找到对应官方 CLI，请确认已安装并在 PATH 中可用。";
  }
  const cleanErr = stripAnsiEscapes(stderrOutput);
  const cleanOut = stripAnsiEscapes(stdoutOutput).replace(
    /Continue only if you started this login in Codex\.[^\n]*/gi,
    "",
  );
  const combined = `${cleanErr}\n${cleanOut}`;
  if (/expired|invalid[_ -]?code|invalid[_ -]?grant|bad verification/i.test(combined)) {
    return "授权码无效或已过期，请重新发起登录。";
  }
  if (
    /network|enotfound|econnrefused|econnreset|etimedout|timed?\s*out|tls|certificate|fetch failed/i.test(
      combined,
    )
  ) {
    return "连接官方登录服务失败，请检查本机网络或代理后重试。";
  }
  if (/login cancelled|cancelled by user|access_denied|authorization denied|user denied/i.test(combined)) {
    return "登录已在浏览器或终端中被取消。";
  }
  return exitCode !== null
    ? `官方登录进程异常退出（code ${exitCode}），可重试或展开下方终端命令排查。`
    : "官方登录进程意外中止，请重试。";
}

function killChildTree(child: ChildProcess, signal: NodeJS.Signals): void {
  const pid = child.pid;
  if (pid && process.platform !== "win32") {
    try {
      process.kill(-pid, signal);
      return;
    } catch {
    }
  }
  try {
    child.kill(signal);
  } catch {
  }
}

export interface ResolvedLoginTarget {
  providerId: string;
  family: SupportedLoginFamily;
  isolatedHome: string;
  label: string;
  allowPaseoManagedDir?: VerifyPrivateDirOptions["allowPaseoManagedDir"];
}

interface LoginSessionRecord {
  sessionId: string;
  providerId: string;
  providerInstanceGen: number;
  homeKey: string;
  family: SupportedLoginFamily;
  flow: AccountLoginFlow;
  status: AccountLoginStatus;
  refreshState: AccountRefreshState;
  verificationUrl: string | null;
  userCode: string | null;
  message: string;
  fallbackCommand: string;
  startedAtMs: number;
  expiresAtMs: number;
  finishedAtMs: number | null;
  accountLabel: string | null;
  isolatedHome: string;
  child: ChildProcess | null;
  ttlTimer: ReturnType<typeof setTimeout> | null;
  abortController: AbortController;
  stdoutBuf: string;
  stderrBuf: string;
  readyResolvers: Array<() => void>;
}

export interface AccountLoginManagerOptions {
  loginTtlMs?: number;
  startupTimeoutMs?: number;
  killGraceMs?: number;
  postLoginRefreshWaitMs?: number;
  now?: () => number;
  getDisabledFamilies?: () =>
    | ReadonlySet<ProviderBaseFamily>
    | readonly ProviderBaseFamily[];
  getStateEpoch?: () => { instanceId: string; stateEpoch: number };
  onLifecycleEvent?: (reason: AccountStateChangeReason, providerId: string) => void;
  onLoginSucceeded?: (
    providerId: string,
    verified: { accountLabel: string | null; accountId?: string | null },
    context?: { isCurrent: () => boolean },
  ) => PostLoginRefreshOutcome | void | Promise<PostLoginRefreshOutcome | void>;
  resolveTarget?: (providerId: string) => Promise<ResolvedLoginTarget>;
  spawnCli?: (
    cmd: string,
    args: string[],
    options: { cwd: string; env: Record<string, string>; detached: boolean },
  ) => ChildProcess;
  verifyPostLogin?: (
    target: ResolvedLoginTarget,
    signal: AbortSignal,
  ) => Promise<{ ok: boolean; accountLabel: string | null; accountId?: string | null; error?: string }>;
}

async function defaultResolveLoginTarget(providerId: string): Promise<ResolvedLoginTarget> {
  const { meta, readError } = await readHostProviderMetaResult();
  if (readError) {
    throw new Error("无法读取本机 Paseo 配置文件，暂不能发起登录。");
  }
  const entry = meta.find((m) => m.id === providerId);
  if (!entry) {
    throw new Error(`未找到槽位「${providerId}」，请刷新列表后重试。`);
  }
  if (!entry.enabled) {
    throw new Error(`槽位「${providerId}」在本机已禁用，请勿对禁用槽位发起登录。`);
  }
  if (!entry.isCustomProfile) {
    throw new Error(
      `内置主槽位「${providerId}」请继续使用本机默认 CLI 登录，插件内登录仅用于隔离账号槽位。`,
    );
  }
  if (entry.hasApiKeyEnv || entry.billingMode === "metered") {
    throw new Error(`槽位「${providerId}」为按量 API 槽位，无需 OAuth 登录。`);
  }
  if (entry.usesExternalOAuthToken) {
    throw new Error(`槽位「${providerId}」配置了外部 OAuth Token 凭据，不支持插件内 CLI 登录。`);
  }
  if (entry.invalidHomeConfig) {
    throw new Error(`槽位「${providerId}」的隔离目录配置冲突（如空环境变量覆盖），请先修复 Paseo 配置后再登录。`);
  }
  if (
    entry.baseFamily !== "codex" &&
    entry.baseFamily !== "claude" &&
    entry.baseFamily !== "better-paseo-antigravity"
  ) {
    throw new Error(`暂不支持在插件内为引擎「${entry.baseFamily}」发起登录。`);
  }
  if (!entry.isolatedHomePath) {
    throw new Error(
      entry.baseFamily === "better-paseo-antigravity"
        ? `槽位「${providerId}」缺少受支持的隔离目录配置（需含 --gemini-dir 与文件凭据隔离），请先重建槽位。`
        : `槽位「${providerId}」未配置对应引擎的独立隔离目录，已拒绝登录以防覆盖默认主账号。`,
    );
  }
  const allowPaseoManagedDir =
    entry.isolatedHomeOrigin === "managed"
      ? { paseoHome: resolvePaseoHome(), providerId: entry.id }
      : undefined;
  const dirOk = await verifyExistingPrivateDirNoSymlink(entry.isolatedHomePath, {
    allowPaseoManagedDir,
  });
  if (!dirOk) {
    throw new Error(`槽位「${providerId}」的隔离目录校验未通过（不存在、含符号链接或权限非 0700）。`);
  }

  const targetKey = await resolveCanonicalPathKey(entry.isolatedHomePath);
  for (const other of meta) {
    if (other.id === entry.id || !other.isolatedHomePath) continue;
    const otherKey = await resolveCanonicalPathKey(other.isolatedHomePath);
    if (
      otherKey === targetKey ||
      targetKey.startsWith(`${otherKey}${sep}`) ||
      otherKey.startsWith(`${targetKey}${sep}`)
    ) {
      throw new Error(
        `槽位「${providerId}」与另一槽位「${other.id}」的隔离目录重叠，已拒绝登录以防凭据串用。`,
      );
    }
  }

  if (entry.baseFamily === "better-paseo-antigravity") {
    const appDataOk = await verifyExistingPrivateDirNoSymlink(
      join(entry.isolatedHomePath, ".gemini", "antigravity-cli"),
    );
    if (!appDataOk) {
      throw new Error(`Antigravity 槽位「${providerId}」的隔离应用目录校验未通过，请重新创建槽位。`);
    }
    const agyInspect = await inspectAntigravityIsolatedHome(entry.isolatedHomePath);
    if (agyInspect.unsafePath) {
      throw new Error(`槽位「${providerId}」的隔离目录包含不安全的符号链接凭据文件，已拒绝发起登录。`);
    }
  } else if (entry.baseFamily === "claude") {
    const claudeInspect = await inspectClaudeIsolatedHome(entry.isolatedHomePath, {
      allowPaseoManagedDir,
    });
    if (claudeInspect.unsafePath) {
      throw new Error(`槽位「${providerId}」的隔离目录包含不安全的符号链接凭据文件，已拒绝发起登录。`);
    }
  } else if (entry.baseFamily === "codex") {
    const codexInspect = await inspectCodexIsolatedHome(entry.isolatedHomePath, {
      allowPaseoManagedDir,
    });
    if (codexInspect.unsafePath) {
      throw new Error(`槽位「${providerId}」的隔离目录包含不安全的符号链接凭据文件，已拒绝发起登录。`);
    }
  }
  return {
    providerId: entry.id,
    family: entry.baseFamily,
    isolatedHome: entry.isolatedHomePath,
    label: entry.label,
    ...(allowPaseoManagedDir ? { allowPaseoManagedDir } : {}),
  };
}

export async function defaultVerifyPostLogin(
  target: ResolvedLoginTarget,
  signal: AbortSignal,
): Promise<{ ok: boolean; accountLabel: string | null; accountId?: string | null; error?: string }> {
  if (signal.aborted) {
    return { ok: false, accountLabel: null, error: "登录核验已取消。" };
  }
  const dirOk = await verifyExistingPrivateDirNoSymlink(target.isolatedHome, {
    allowPaseoManagedDir: target.allowPaseoManagedDir,
  });
  if (!dirOk) {
    return {
      ok: false,
      accountLabel: null,
      error: "隔离目录安全边界校验失败（路径、符号链接或权限异常）。",
    };
  }
  if (signal.aborted) {
    return { ok: false, accountLabel: null, error: "登录核验已取消。" };
  }

  if (target.family === "codex") {
    const inspected = await inspectCodexIsolatedHome(target.isolatedHome, {
      allowPaseoManagedDir: target.allowPaseoManagedDir,
    });
    if (inspected.unsafePath || inspected.authStatus !== "authenticated" || inspected.hasApiKey) {
      return {
        ok: false,
        accountLabel: null,
        error: "未在隔离目录检测到有效的 Codex 订阅凭据文件，请重试。",
      };
    }
    if (signal.aborted) {
      return { ok: false, accountLabel: null, error: "登录核验已取消。" };
    }
    const [snapshot, localIdentity] = await Promise.all([
      probeCodexAppServerSnapshot(target.isolatedHome, signal, {
        allowPaseoManagedDir: target.allowPaseoManagedDir,
      }),
      readCodexHomeIdentity(target.isolatedHome, {
        allowPaseoManagedDir: target.allowPaseoManagedDir,
      }).catch(() => null),
    ]);
    if (snapshot.authStatus !== "authenticated" || snapshot.isApiKey) {
      return {
        ok: false,
        accountLabel: null,
        error: "Codex 官方探针未确认该隔离目录处于有效订阅登录态，请重试登录。",
      };
    }
    if (
      snapshot.accountId &&
      localIdentity?.accountId &&
      snapshot.accountId.trim().toLowerCase() !== localIdentity.accountId.trim().toLowerCase()
    ) {
      return {
        ok: false,
        accountLabel: null,
        error: "Codex 探针返回的账号 ID 与隔离目录凭据不一致，核验已拒绝。",
      };
    }
    return {
      ok: true,
      accountLabel: snapshot.email ?? localIdentity?.email ?? null,
      accountId: snapshot.accountId ?? localIdentity?.accountId ?? null,
    };
  }

  if (target.family === "better-paseo-antigravity") {
    const inspected = await inspectAntigravityIsolatedHome(target.isolatedHome);
    if (inspected.unsafePath || !inspected.hasIsolatedCredentials) {
      return {
        ok: false,
        accountLabel: null,
        error: "未在隔离目录检测到 Antigravity 文件凭据（已拒绝回落系统钥匙串或默认主账号）。",
      };
    }
    if (signal.aborted) {
      return { ok: false, accountLabel: null, error: "登录核验已取消。" };
    }
    const probe = await probeIsolatedAntigravityProfile(
      target.providerId,
      target.isolatedHome,
      signal,
    );
    if (probe.authStatus !== "authenticated") {
      return {
        ok: false,
        accountLabel: null,
        error: "Antigravity 官方 CLI 未确认该隔离目录登录有效，请重试。",
      };
    }
    return { ok: true, accountLabel: probe.accountLabel ?? null };
  }

  const inspected = await inspectClaudeIsolatedHome(target.isolatedHome, {
    allowPaseoManagedDir: target.allowPaseoManagedDir,
  });
  if (inspected.unsafePath) {
    return {
      ok: false,
      accountLabel: null,
      error: "隔离目录包含不安全的符号链接凭据文件，核验已拒绝。",
    };
  }
  if (inspected.hasApiKey) {
    return {
      ok: false,
      accountLabel: null,
      error: "检测到该目录为按量 API 配置而非 Claude 订阅登录。",
    };
  }
  if (signal.aborted) {
    return { ok: false, accountLabel: null, error: "登录核验已取消。" };
  }
  const claudeProbe = await probeIsolatedClaudeAuth(target.isolatedHome, signal, {
    allowPaseoManagedDir: target.allowPaseoManagedDir,
  });
  if (claudeProbe.outcome === "error") {
    return {
      ok: false,
      accountLabel: null,
      error: "Claude 官方状态校验调用失败或返回异常，无法确认隔离登录状态，请重试。",
    };
  }
  if (!claudeProbe.authenticated || claudeProbe.isMetered) {
    return {
      ok: false,
      accountLabel: null,
      error: claudeProbe.isMetered
        ? "检测到 Claude 登录为 API Key/第三方计费凭据，而非订阅账号。"
        : "Claude 官方状态校验未确认登录成功（忽略了普通配置文件 .claude.json），请重试。",
    };
  }
  const localClaudeIdentity = await readClaudeHomeIdentity(target.isolatedHome, {
    isDefaultHome: false,
    allowPaseoManagedDir: target.allowPaseoManagedDir,
  }).catch(() => null);
  return {
    ok: true,
    accountLabel: claudeProbe.accountLabel ?? localClaudeIdentity?.email ?? null,
    accountId: localClaudeIdentity?.accountId ?? null,
  };
}

function buildCliSpec(target: ResolvedLoginTarget): {
  cmd: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
} {
  if (target.family === "codex") {
    return {
      cmd: "codex",
      args: ["login", "--device-auth"],
      cwd: target.isolatedHome,
      env: buildToolEnv(
        {
          CODEX_HOME: target.isolatedHome,
          NO_COLOR: "1",
        },
        CODEX_STRIP_AUTH_ENV_KEYS,
      ),
    };
  }
  if (target.family === "better-paseo-antigravity") {
    return {
      cmd: "agy",
      args: ["login", "--no-browser"],
      cwd: target.isolatedHome,
      env: buildToolEnv(
        {
          HOME: target.isolatedHome,
          USERPROFILE: target.isolatedHome,
          AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
          NO_COLOR: "1",
        },
        AGY_CONFLICTING_AUTH_ENV_KEYS,
      ),
    };
  }
  return {
    cmd: "claude",
    args: ["auth", "login", "--claudeai"],
    cwd: target.isolatedHome,
    env: buildToolEnv(
      {
        CLAUDE_CONFIG_DIR: target.isolatedHome,
        BROWSER: "/usr/bin/true",
        NO_COLOR: "1",
      },
      CLAUDE_STRIP_AUTH_ENV_KEYS,
    ),
  };
}

function deriveLoginSessionLifecycle(rec: LoginSessionRecord): AccountLifecycleState {
  if (rec.status === "starting" || rec.status === "awaiting_user") {
    return "logging_in";
  }
  if (rec.status === "verifying") {
    return rec.refreshState === "refreshing" ? "authenticated_refreshing" : "logging_in";
  }
  if (rec.status === "succeeded") {
    if (rec.refreshState === "timed_out" || rec.refreshState === "failed") {
      return "authenticated_refresh_degraded";
    }
    if (rec.refreshState === "refreshing") {
      return "authenticated_refreshing";
    }
    return "authenticated_ready";
  }
  return "created_unauthenticated";
}

function formatPostLoginSuccessMessage(
  accountLabel: string | null,
  refreshState: AccountRefreshState,
): string {
  const who = accountLabel ? `（${accountLabel}）` : "";
  if (refreshState === "ready") {
    return `登录成功${who}，账号状态与配额已更新。`;
  }
  if (refreshState === "auth_only") {
    return `登录成功${who}，账号认证状态已更新（暂未获取到实时配额窗口）。`;
  }
  if (refreshState === "timed_out") {
    return `登录已验证${who}，后台仍在刷新状态与配额，请稍候或手动刷新。`;
  }
  if (refreshState === "failed") {
    return `登录已验证${who}，但状态与配额刷新失败，请稍后手动刷新。`;
  }
  return `登录已验证${who}。`;
}

export class AccountLoginManager {
  private readonly sessions = new Map<string, LoginSessionRecord>();
  private readonly latestStartSeqByProvider = new Map<string, number>();
  private readonly providerInstanceGen = new Map<string, number>();
  private readonly mutatingProviders = new Set<string>();
  private readonly latestRefreshStateByProvider = new Map<
    string,
    { state: AccountRefreshState; updatedAtMs: number }
  >();
  private readonly reapingChildren = new Map<ChildProcess, ReturnType<typeof setTimeout>>();
  private readonly sigkilledChildren = new WeakSet<ChildProcess>();
  private readonly liveReapingChildrenByKey = new Map<string, Set<ChildProcess>>();
  private startSeqCounter = 0;
  private readonly loginTtlMs: number;
  private readonly startupTimeoutMs: number;
  private readonly killGraceMs: number;
  private readonly postLoginRefreshWaitMs: number;
  private readonly now: () => number;
  private readonly getDisabledFamilies?: AccountLoginManagerOptions["getDisabledFamilies"];
  private readonly getStateEpoch?: AccountLoginManagerOptions["getStateEpoch"];
  private readonly onLifecycleEvent?: AccountLoginManagerOptions["onLifecycleEvent"];
  private readonly onLoginSucceeded?: AccountLoginManagerOptions["onLoginSucceeded"];
  private readonly resolveTarget: (providerId: string) => Promise<ResolvedLoginTarget>;
  private readonly spawnCli: NonNullable<AccountLoginManagerOptions["spawnCli"]>;
  private readonly verifyPostLogin: NonNullable<AccountLoginManagerOptions["verifyPostLogin"]>;
  private disposed = false;

  constructor(options: AccountLoginManagerOptions = {}) {
    this.loginTtlMs = options.loginTtlMs ?? DEFAULT_LOGIN_TTL_MS;
    this.startupTimeoutMs = options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
    this.killGraceMs = options.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
    this.postLoginRefreshWaitMs =
      options.postLoginRefreshWaitMs ?? DEFAULT_POST_LOGIN_REFRESH_WAIT_MS;
    this.now = options.now ?? (() => Date.now());
    this.getDisabledFamilies = options.getDisabledFamilies;
    this.getStateEpoch = options.getStateEpoch;
    this.onLifecycleEvent = options.onLifecycleEvent;
    this.onLoginSucceeded = options.onLoginSucceeded;
    this.resolveTarget = options.resolveTarget ?? defaultResolveLoginTarget;
    this.spawnCli =
      options.spawnCli ??
      ((cmd, args, opts) =>
        spawn(cmd, args, {
          cwd: opts.cwd,
          env: opts.env,
          detached: opts.detached,
          stdio: ["pipe", "pipe", "pipe"],
        }));
    this.verifyPostLogin = options.verifyPostLogin ?? defaultVerifyPostLogin;
  }

  private currentProviderGen(providerId: string): number {
    return this.providerInstanceGen.get(providerId) ?? 0;
  }

  private isActive(status: AccountLoginStatus): boolean {
    return status === "starting" || status === "awaiting_user" || status === "verifying";
  }

  getActiveLoginStatus(providerId: string): "starting" | "awaiting_user" | "verifying" | null {
    this.pruneExpiredRecords();
    for (const rec of this.sessions.values()) {
      if (rec.providerId === providerId && this.isActive(rec.status)) {
        return rec.status as "starting" | "awaiting_user" | "verifying";
      }
    }
    return null;
  }

  getLatestRefreshState(providerId: string): AccountRefreshState | null {
    return this.latestRefreshStateByProvider.get(providerId)?.state ?? null;
  }

  getLatestRefreshStateUpdatedAt(providerId: string): number | null {
    return this.latestRefreshStateByProvider.get(providerId)?.updatedAtMs ?? null;
  }

  clearProviderRefreshState(providerId: string): void {
    this.latestRefreshStateByProvider.delete(providerId);
  }

  private pruneExpiredRecords(): void {
    const nowMs = this.now();
    for (const [id, rec] of this.sessions.entries()) {
      if (
        !this.isActive(rec.status) &&
        rec.finishedAtMs !== null &&
        nowMs - rec.finishedAtMs > TERMINAL_RETENTION_MS
      ) {
        this.sessions.delete(id);
      }
    }
  }

  private toView(rec: LoginSessionRecord): AccountLoginSessionView {
    const epochInfo = this.getStateEpoch?.();
    return {
      sessionId: rec.sessionId,
      providerId: rec.providerId,
      family: rec.family,
      flow: rec.flow,
      status: rec.status,
      refreshState: rec.refreshState,
      lifecycleState: deriveLoginSessionLifecycle(rec),
      verificationUrl: rec.verificationUrl,
      userCode: rec.userCode,
      message: rec.message,
      fallbackCommand: rec.fallbackCommand,
      startedAt: new Date(rec.startedAtMs).toISOString(),
      expiresAt: new Date(rec.expiresAtMs).toISOString(),
      accountLabel: rec.accountLabel,
      ...(epochInfo
        ? { instanceId: epochInfo.instanceId, stateEpoch: epochInfo.stateEpoch }
        : {}),
    };
  }

  private flushReady(rec: LoginSessionRecord): void {
    const list = rec.readyResolvers.splice(0, rec.readyResolvers.length);
    for (const fn of list) fn();
  }

  private isChildExited(child: ChildProcess | null): boolean {
    return !child || child.exitCode !== null || child.signalCode !== null;
  }

  private removeTrackedReapChild(keys: readonly string[], child: ChildProcess): void {
    for (const key of keys) {
      const set = this.liveReapingChildrenByKey.get(key);
      if (!set) continue;
      set.delete(child);
      if (set.size === 0) this.liveReapingChildrenByKey.delete(key);
    }
  }

  private reapRecordChild(rec: LoginSessionRecord, child: ChildProcess | null): Promise<boolean> {
    if (this.isChildExited(child) || !child) {
      return Promise.resolve(true);
    }
    const keys = Array.from(new Set([`provider:${rec.providerId}`, `home:${rec.homeKey}`]));
    for (const key of keys) {
      let set = this.liveReapingChildrenByKey.get(key);
      if (!set) {
        set = new Set();
        this.liveReapingChildrenByKey.set(key, set);
      }
      set.add(child);
    }
    // Keep the child tracked until it actually exits/closes (never clear on reap timeout) so
    // subsequent login starts or config mutations stay blocked while the process is still alive.
    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      child.removeListener("exit", cleanup);
      child.removeListener("close", cleanup);
      this.removeTrackedReapChild(keys, child);
    };
    child.once("exit", cleanup);
    child.once("close", cleanup);
    if (this.isChildExited(child)) {
      cleanup();
      return Promise.resolve(true);
    }
    return this.reapChild(child);
  }

  private async awaitPendingReaps(keys: readonly string[], errMessage: string): Promise<void> {
    const uniqueKeys = Array.from(new Set(keys.filter(Boolean)));
    const liveChildren = new Set<ChildProcess>();
    for (const key of uniqueKeys) {
      const set = this.liveReapingChildrenByKey.get(key);
      if (!set) continue;
      for (const child of Array.from(set)) {
        if (this.isChildExited(child)) {
          set.delete(child);
        } else {
          liveChildren.add(child);
        }
      }
      if (set.size === 0) this.liveReapingChildrenByKey.delete(key);
    }
    if (liveChildren.size === 0) return;
    const results = await Promise.all(Array.from(liveChildren, (child) => this.reapChild(child)));
    if (results.some((exited) => !exited) || Array.from(liveChildren).some((c) => !this.isChildExited(c))) {
      throw new Error(errMessage);
    }
  }

  private reapChild(child: ChildProcess | null): Promise<boolean> {
    if (this.isChildExited(child) || !child) {
      return Promise.resolve(true);
    }
    const waitExit = new Promise<boolean>((resolve) => {
      let done = false;
      const finish = (exited: boolean) => {
        if (done) return;
        done = true;
        clearTimeout(guard);
        child.removeListener("exit", onExit);
        child.removeListener("close", onExit);
        resolve(exited);
      };
      const onExit = () => finish(true);
      const guard = setTimeout(() => finish(this.isChildExited(child)), this.killGraceMs + 300);
      guard.unref?.();
      child.once("exit", onExit);
      child.once("close", onExit);
    });

    if (!this.reapingChildren.has(child)) {
      const clearReap = () => {
        const t = this.reapingChildren.get(child);
        if (t) {
          clearTimeout(t);
          this.reapingChildren.delete(child);
        }
      };
      child.once("exit", clearReap);
      child.once("close", clearReap);

      if (this.sigkilledChildren.has(child)) {
        killChildTree(child, "SIGKILL");
        if (this.isChildExited(child)) {
          clearReap();
          return Promise.resolve(true);
        }
        return waitExit;
      }

      killChildTree(child, "SIGTERM");
      if (this.isChildExited(child)) {
        clearReap();
        return Promise.resolve(true);
      }

      const timer = setTimeout(() => {
        this.reapingChildren.delete(child);
        if (!this.isChildExited(child)) {
          this.sigkilledChildren.add(child);
          killChildTree(child, "SIGKILL");
        }
      }, this.killGraceMs);
      timer.unref?.();
      this.reapingChildren.set(child, timer);
    }

    return waitExit;
  }

  private finalizeTerminal(
    rec: LoginSessionRecord,
    status: "succeeded" | "failed" | "canceled",
    message: string,
    accountLabel?: string | null,
    refreshState?: AccountRefreshState,
  ): void {
    if (!this.isActive(rec.status)) return;
    if (rec.ttlTimer) {
      clearTimeout(rec.ttlTimer);
      rec.ttlTimer = null;
    }
    if (status !== "succeeded" && !rec.abortController.signal.aborted) {
      rec.abortController.abort();
    }
    rec.status = status;
    rec.message = message;
    rec.finishedAtMs = this.now();
    if (accountLabel !== undefined) rec.accountLabel = accountLabel;
    if (refreshState !== undefined) {
      rec.refreshState = refreshState;
    } else if (status === "canceled" || status === "failed") {
      rec.refreshState = "idle";
    }
    rec.child = null;
    this.flushReady(rec);

    if (this.currentProviderGen(rec.providerId) === rec.providerInstanceGen) {
      if (status === "succeeded") {
        this.latestRefreshStateByProvider.set(rec.providerId, {
          state: rec.refreshState,
          updatedAtMs: this.now(),
        });
        this.onLifecycleEvent?.(
          rec.refreshState === "timed_out" || rec.refreshState === "failed"
            ? "login_refresh_degraded"
            : "login_refresh_completed",
          rec.providerId,
        );
      } else if (status === "failed") {
        this.latestRefreshStateByProvider.delete(rec.providerId);
        this.onLifecycleEvent?.("login_failed", rec.providerId);
      } else {
        this.latestRefreshStateByProvider.delete(rec.providerId);
        this.onLifecycleEvent?.("login_canceled", rec.providerId);
      }
    }
  }

  async start(providerId: string): Promise<AccountLoginSessionView> {
    if (this.disposed) {
      throw new Error("插件正在重载，请稍后重试登录。");
    }
    if (this.mutatingProviders.has(providerId)) {
      throw new Error(`槽位「${providerId}」正在变更或移除中，请稍后重试登录。`);
    }
    this.pruneExpiredRecords();

    const startSeq = ++this.startSeqCounter;
    this.latestStartSeqByProvider.set(providerId, startSeq);
    const providerGen = this.currentProviderGen(providerId);

    const target = await this.resolveTarget(providerId);

    if (this.mutatingProviders.has(providerId)) {
      throw new Error(`槽位「${providerId}」正在变更或移除中，已中止本次登录启动。`);
    }
    if (isFamilyDisabled(target.family, this.getDisabledFamilies?.())) {
      throw new Error(`本机策略已禁用 ${target.family} 引擎族，禁止发起登录。`);
    }

    if (this.disposed) {
      throw new Error("插件正在重载，已中止本次登录启动。");
    }
    if (
      this.latestStartSeqByProvider.get(providerId) !== startSeq ||
      this.currentProviderGen(providerId) !== providerGen
    ) {
      throw new Error("已有更新的登录请求或槽位变更取代了本次启动，请重试。");
    }

    const homeKey = await resolveCanonicalPathKey(target.isolatedHome);
    if (isFamilyDisabled(target.family, this.getDisabledFamilies?.())) {
      throw new Error(`本机策略已禁用 ${target.family} 引擎族，禁止发起登录。`);
    }
    if (
      this.disposed ||
      this.mutatingProviders.has(providerId) ||
      this.latestStartSeqByProvider.get(providerId) !== startSeq ||
      this.currentProviderGen(providerId) !== providerGen
    ) {
      throw new Error("登录启动已被取消或被新请求替代。");
    }

    const reapKeys = [`provider:${target.providerId}`, `home:${homeKey}`];
    for (const existing of this.sessions.values()) {
      if (
        this.isActive(existing.status) &&
        (existing.providerId === target.providerId || existing.homeKey === homeKey)
      ) {
        this.cancelRecord(existing, "已由新的登录会话替代。");
      }
    }
    await this.awaitPendingReaps(
      reapKeys,
      "上一个登录进程未能及时退出，已中止本次登录启动以避免凭据目录并发冲突。",
    );

    if (
      this.disposed ||
      this.mutatingProviders.has(providerId) ||
      this.latestStartSeqByProvider.get(providerId) !== startSeq ||
      this.currentProviderGen(providerId) !== providerGen ||
      isFamilyDisabled(target.family, this.getDisabledFamilies?.())
    ) {
      throw new Error("登录启动已被取消或被新请求替代。");
    }

    let activeCount = 0;
    for (const existing of this.sessions.values()) {
      if (this.isActive(existing.status)) activeCount += 1;
    }
    if (activeCount >= MAX_ACTIVE_LOGIN_SESSIONS) {
      throw new Error("当前已有过多进行中的登录会话，请先完成或取消其他登录。");
    }

    // Advance providerInstanceGen so any earlier session's late post-login refresh callback is fenced out.
    const sessionGen = this.currentProviderGen(target.providerId) + 1;
    this.providerInstanceGen.set(target.providerId, sessionGen);
    this.latestRefreshStateByProvider.delete(target.providerId);

    const nowMs = this.now();
    const sessionId = randomUUID();
    const flow = flowForFamily(target.family);
    const rec: LoginSessionRecord = {
      sessionId,
      providerId: target.providerId,
      providerInstanceGen: sessionGen,
      homeKey,
      family: target.family,
      flow,
      status: "starting",
      refreshState: "idle",
      verificationUrl: null,
      userCode: null,
      message: "正在启动官方 CLI 登录流程…",
      fallbackCommand: buildFallbackCommand(target.family, target.isolatedHome),
      startedAtMs: nowMs,
      expiresAtMs: nowMs + this.loginTtlMs,
      finishedAtMs: null,
      accountLabel: null,
      isolatedHome: target.isolatedHome,
      child: null,
      ttlTimer: null,
      abortController: new AbortController(),
      stdoutBuf: "",
      stderrBuf: "",
      readyResolvers: [],
    };
    this.sessions.set(sessionId, rec);
    this.onLifecycleEvent?.("login_started", target.providerId);

    const spec = buildCliSpec(target);
    let child: ChildProcess;
    try {
      child = this.spawnCli(spec.cmd, spec.args, {
        cwd: spec.cwd,
        env: spec.env,
        detached: process.platform !== "win32",
      });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      this.finalizeTerminal(rec, "failed", classifySanitizedLoginFailure("", "", null, code));
      return this.toView(rec);
    }

    rec.child = child;
    child.stdin?.on("error", () => {});

    const parseBufferedOutput = () => {
      if (!this.isActive(rec.status)) return;
      if (!rec.verificationUrl) {
        rec.verificationUrl =
          extractVerificationUrl(rec.family, rec.stdoutBuf) ??
          extractVerificationUrl(rec.family, rec.stderrBuf);
      }
      if (rec.family === "codex" && !rec.userCode) {
        rec.userCode =
          extractCodexDeviceCode(rec.stdoutBuf) ?? extractCodexDeviceCode(rec.stderrBuf);
      }
      const promptReady =
        rec.flow === "device_code"
          ? Boolean(rec.verificationUrl && rec.userCode)
          : Boolean(rec.verificationUrl);
      if (promptReady && rec.status === "starting") {
        rec.status = "awaiting_user";
        rec.message =
          rec.flow === "device_code"
            ? "请在浏览器打开授权页并输入下方一次性验证码，完成后将自动识别。"
            : rec.flow === "url_and_code"
              ? "请在浏览器完成 Google 登录，然后将页面显示的授权码或完整回调链接粘贴提交。"
              : "请在浏览器完成 Claude 登录；如页面给出授权码请粘贴提交，本机浏览器通常会自动完成。";
        this.flushReady(rec);
      }
    };

    child.stdout?.on("data", (chunk: Buffer | string) => {
      if (!this.isActive(rec.status)) return;
      const piece = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      if (rec.stdoutBuf.length < MAX_OUTPUT_BUFFER_CHARS) {
        rec.stdoutBuf += piece.slice(0, MAX_OUTPUT_BUFFER_CHARS - rec.stdoutBuf.length);
      }
      parseBufferedOutput();
    });

    child.stderr?.on("data", (chunk: Buffer | string) => {
      if (!this.isActive(rec.status)) return;
      const piece = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      if (rec.stderrBuf.length < MAX_OUTPUT_BUFFER_CHARS) {
        rec.stderrBuf += piece.slice(0, MAX_OUTPUT_BUFFER_CHARS - rec.stderrBuf.length);
      }
      parseBufferedOutput();
    });

    child.once("error", (err: NodeJS.ErrnoException) => {
      this.finalizeTerminal(
        rec,
        "failed",
        classifySanitizedLoginFailure(rec.stderrBuf, rec.stdoutBuf, null, err.code),
      );
    });

    child.once("close", (code) => {
      if (!this.isActive(rec.status) || rec.abortController.signal.aborted) return;
      if (this.currentProviderGen(rec.providerId) !== rec.providerInstanceGen) {
        this.finalizeTerminal(rec, "canceled", "槽位已变更或被移除，本次登录已终止。");
        return;
      }
      if (code !== 0) {
        this.finalizeTerminal(
          rec,
          "failed",
          classifySanitizedLoginFailure(rec.stderrBuf, rec.stdoutBuf, code),
        );
        return;
      }
      rec.status = "verifying";
      rec.message = "官方登录已完成，正在核验隔离凭据与账号信息…";
      const signal = rec.abortController.signal;
      void this.verifyPostLogin(target, signal)
        .then(async (verified) => {
          if (
            !this.isActive(rec.status) ||
            signal.aborted ||
            this.currentProviderGen(rec.providerId) !== rec.providerInstanceGen
          ) {
            return;
          }
          if (!verified.ok) {
            this.finalizeTerminal(
              rec,
              "failed",
              verified.error ?? "未在隔离目录检测到有效凭据文件。",
            );
            return;
          }

          rec.accountLabel = verified.accountLabel;
          rec.refreshState = "refreshing";
          rec.message = "凭据已核验，正在刷新配额与路由状态…";
          this.latestRefreshStateByProvider.set(rec.providerId, {
            state: "refreshing",
            updatedAtMs: this.now(),
          });
          this.onLifecycleEvent?.("login_verified", target.providerId);

          let finalRefreshState: AccountRefreshState = "auth_only";
          if (this.onLoginSucceeded) {
            let syncError = false;
            let hookOutcome: Promise<PostLoginRefreshOutcome | void> | null = null;
            try {
              const isCurrent = () =>
                !this.disposed &&
                this.currentProviderGen(rec.providerId) === rec.providerInstanceGen;
              const ret = this.onLoginSucceeded(
                target.providerId,
                {
                  accountLabel: verified.accountLabel,
                  ...(verified.accountId !== undefined ? { accountId: verified.accountId } : {}),
                },
                { isCurrent },
              );
              if (ret && typeof (ret as PromiseLike<PostLoginRefreshOutcome | void>).then === "function") {
                hookOutcome = Promise.resolve(ret);
              } else {
                const resolved = ret as PostLoginRefreshOutcome | void;
                if (resolved && typeof resolved === "object") {
                  finalRefreshState = !resolved.ok
                    ? "failed"
                    : resolved.refreshedUsage
                      ? "ready"
                      : "auth_only";
                } else {
                  finalRefreshState = "ready";
                }
              }
            } catch {
              syncError = true;
              finalRefreshState = "failed";
            }

            if (!syncError && hookOutcome) {
              const settledOutcome = await new Promise<
                | { kind: "resolved"; value: PostLoginRefreshOutcome | void }
                | { kind: "rejected" }
                | { kind: "timed_out" }
                | { kind: "aborted" }
              >((resolve) => {
                let done = false;
                const finish = (
                  result:
                    | { kind: "resolved"; value: PostLoginRefreshOutcome | void }
                    | { kind: "rejected" }
                    | { kind: "timed_out" }
                    | { kind: "aborted" },
                ) => {
                  if (done) return;
                  done = true;
                  clearTimeout(timer);
                  signal.removeEventListener("abort", onAbort);
                  resolve(result);
                };
                const onAbort = () => finish({ kind: "aborted" });
                const timer = setTimeout(
                  () => finish({ kind: "timed_out" }),
                  this.postLoginRefreshWaitMs,
                );
                timer.unref?.();
                if (signal.aborted) {
                  finish({ kind: "aborted" });
                  return;
                }
                signal.addEventListener("abort", onAbort, { once: true });
                void hookOutcome!.then(
                  (value) => finish({ kind: "resolved", value }),
                  () => finish({ kind: "rejected" }),
                );
              });

              if (settledOutcome.kind === "aborted") return;
              if (settledOutcome.kind === "timed_out") {
                finalRefreshState = "timed_out";
                // Reflect late completion truthfully if background refresh eventually settles.
                void hookOutcome.then(
                  (lateVal) => {
                    if (
                      this.disposed ||
                      this.currentProviderGen(rec.providerId) !== rec.providerInstanceGen
                    ) {
                      return;
                    }
                    const nextState: AccountRefreshState =
                      lateVal && typeof lateVal === "object"
                        ? !lateVal.ok
                          ? "failed"
                          : lateVal.refreshedUsage
                            ? "ready"
                            : "auth_only"
                        : "ready";
                    if (rec.status === "succeeded" && rec.refreshState === "timed_out") {
                      rec.refreshState = nextState;
                      rec.message = formatPostLoginSuccessMessage(rec.accountLabel, nextState);
                    }
                    this.latestRefreshStateByProvider.set(rec.providerId, {
                      state: nextState,
                      updatedAtMs: this.now(),
                    });
                    this.onLifecycleEvent?.(
                      nextState === "failed" ? "login_refresh_degraded" : "login_refresh_completed",
                      rec.providerId,
                    );
                  },
                  () => {
                    if (
                      this.disposed ||
                      this.currentProviderGen(rec.providerId) !== rec.providerInstanceGen
                    ) {
                      return;
                    }
                    if (rec.status === "succeeded" && rec.refreshState === "timed_out") {
                      rec.refreshState = "failed";
                      rec.message = formatPostLoginSuccessMessage(rec.accountLabel, "failed");
                    }
                    this.latestRefreshStateByProvider.set(rec.providerId, {
                      state: "failed",
                      updatedAtMs: this.now(),
                    });
                    this.onLifecycleEvent?.("login_refresh_degraded", rec.providerId);
                  },
                );
              } else if (settledOutcome.kind === "rejected") {
                finalRefreshState = "failed";
              } else {
                const val = settledOutcome.value;
                if (val && typeof val === "object") {
                  finalRefreshState = !val.ok
                    ? "failed"
                    : val.refreshedUsage
                      ? "ready"
                      : "auth_only";
                } else {
                  finalRefreshState = "ready";
                }
              }
            }
          }

          if (
            !this.isActive(rec.status) ||
            signal.aborted ||
            this.currentProviderGen(rec.providerId) !== rec.providerInstanceGen
          ) {
            return;
          }
          this.finalizeTerminal(
            rec,
            "succeeded",
            formatPostLoginSuccessMessage(verified.accountLabel, finalRefreshState),
            verified.accountLabel,
            finalRefreshState,
          );
        })
        .catch(() => {
          if (!this.isActive(rec.status) || signal.aborted) return;
          this.finalizeTerminal(rec, "failed", "核验隔离凭据时出错，请刷新账号列表确认状态。");
        });
    });

    rec.ttlTimer = setTimeout(() => {
      if (!this.isActive(rec.status)) return;
      const c = rec.child;
      this.finalizeTerminal(rec, "failed", "登录超时（超过 10 分钟），已自动取消，请重试。");
      void this.reapRecordChild(rec, c);
    }, this.loginTtlMs);
    rec.ttlTimer.unref?.();

    if (rec.status === "starting") {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          const idx = rec.readyResolvers.indexOf(done);
          if (idx >= 0) rec.readyResolvers.splice(idx, 1);
          resolve();
        }, this.startupTimeoutMs);
        const done = () => {
          clearTimeout(timer);
          resolve();
        };
        rec.readyResolvers.push(done);
      });
    }

    if (rec.status === "starting") {
      const c = rec.child;
      this.finalizeTerminal(
        rec,
        "failed",
        "官方 CLI 未在限定时间内输出有效的登录链接，请稍后重试或展开下方终端命令手动登录。",
      );
      void this.reapRecordChild(rec, c);
    }

    return this.toView(rec);
  }

  getStatus(sessionId: string): AccountLoginSessionView {
    this.pruneExpiredRecords();
    const rec = this.sessions.get(sessionId);
    if (!rec) {
      throw new Error("登录会话不存在或已过期，请重新发起登录。");
    }
    return this.toView(rec);
  }

  async submit(sessionId: string, rawCode: string): Promise<AccountLoginSessionView> {
    const rec = this.sessions.get(sessionId);
    if (!rec) {
      throw new Error("登录会话不存在或已过期，请重新发起登录。");
    }
    if (rec.flow === "device_code") {
      throw new Error("Codex 设备码登录无需回传授权码，请在浏览器输入页面上的验证码即可。");
    }
    const stdin = rec.child?.stdin;
    if (
      rec.status !== "awaiting_user" ||
      !rec.child ||
      rec.child.exitCode !== null ||
      !stdin ||
      stdin.destroyed ||
      stdin.writableEnded
    ) {
      throw new Error("当前登录会话已结束或未在等待输入授权码，请重新发起登录。");
    }
    const cleanCode = sanitizeSubmittedAuthCode(rawCode);
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const onError = (err: Error) => {
        if (settled) return;
        settled = true;
        reject(err);
      };
      stdin.once("error", onError);
      try {
        stdin.write(`${cleanCode}\n`, (err) => {
          stdin.removeListener("error", onError);
          if (settled) return;
          settled = true;
          if (err) reject(err);
          else resolve();
        });
      } catch (err) {
        stdin.removeListener("error", onError);
        if (!settled) {
          settled = true;
          reject(err);
        }
      }
    }).catch(() => {
      throw new Error("登录进程输入通道已关闭，无法提交授权码，请重新发起登录。");
    });

    if (rec.status === "awaiting_user") {
      rec.status = "verifying";
      rec.message = "已提交授权码，正在等待官方 CLI 验证完成…";
    }
    return this.toView(rec);
  }

  private cancelRecord(rec: LoginSessionRecord, message: string): Promise<boolean> | null {
    if (!this.isActive(rec.status)) return null;
    const child = rec.child;
    this.finalizeTerminal(rec, "canceled", message);
    return this.reapRecordChild(rec, child);
  }

  cancel(sessionId: string): { canceled: boolean } {
    const rec = this.sessions.get(sessionId);
    if (!rec) return { canceled: false };
    const wait = this.cancelRecord(rec, "已取消登录。");
    return { canceled: wait !== null };
  }

  async runWithProviderMutationLock<T>(
    providerId: string,
    work: () => Promise<T>,
    message = "槽位配置已变更或移除，登录会话已取消。",
  ): Promise<T> {
    this.mutatingProviders.add(providerId);
    try {
      await this.cancelAndWaitForProvider(providerId, message);
      return await work();
    } finally {
      this.mutatingProviders.delete(providerId);
    }
  }

  async cancelAndWaitForProvider(
    providerId: string,
    message = "槽位配置已变更或移除，登录会话已取消。",
  ): Promise<void> {
    this.providerInstanceGen.set(providerId, this.currentProviderGen(providerId) + 1);
    this.latestRefreshStateByProvider.delete(providerId);
    const reapKeys = [`provider:${providerId}`];
    for (const rec of this.sessions.values()) {
      if (rec.providerId === providerId) {
        reapKeys.push(`home:${rec.homeKey}`);
        if (this.isActive(rec.status)) {
          this.cancelRecord(rec, message);
        }
      }
    }
    await this.awaitPendingReaps(
      reapKeys,
      `槽位「${providerId}」原有登录进程未能及时退出，已中止配置变更以防并发冲突。`,
    );
  }

  cancelByFamily(family: ProviderBaseFamily): void {
    for (const rec of this.sessions.values()) {
      if (rec.family === family && this.isActive(rec.status)) {
        this.providerInstanceGen.set(rec.providerId, this.currentProviderGen(rec.providerId) + 1);
        this.latestRefreshStateByProvider.delete(rec.providerId);
        void this.cancelRecord(rec, `本机策略已禁用 ${family} 引擎族，登录会话已终止。`);
      }
    }
  }

  dispose(): void {
    this.disposed = true;
    for (const rec of this.sessions.values()) {
      if (this.isActive(rec.status)) {
        void this.cancelRecord(rec, "插件重载，登录会话已终止。");
      } else if (rec.ttlTimer) {
        clearTimeout(rec.ttlTimer);
        rec.ttlTimer = null;
      }
    }
    this.sessions.clear();
    this.latestRefreshStateByProvider.clear();
  }
}
