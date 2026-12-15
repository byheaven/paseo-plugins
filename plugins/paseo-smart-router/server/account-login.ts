import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ProviderRuntimeMeta } from "../shared/provider-family";
import type {
  AccountLoginFlow,
  AccountLoginSessionView,
  AccountLoginStatus,
} from "../shared/rpc";
import {
  buildToolEnv,
  inspectAntigravityIsolatedHome,
  inspectClaudeIsolatedHome,
  inspectCodexIsolatedHome,
  probeIsolatedAntigravityProfile,
  probeIsolatedCodexProfile,
  readHostProviderMetaResult,
  shellQuote,
  verifyExistingPrivateDirNoSymlink,
} from "./profile-usage-probe";

export type SupportedLoginFamily = "codex" | "claude" | "better-paseo-antigravity";

const MAX_ACTIVE_LOGIN_SESSIONS = 4;
const DEFAULT_LOGIN_TTL_MS = 10 * 60_000;
const DEFAULT_STARTUP_TIMEOUT_MS = 15_000;
const TERMINAL_RETENTION_MS = 5 * 60_000;
const MAX_OUTPUT_BUFFER_CHARS = 64 * 1024;
const KILL_GRACE_MS = 1_500;

const ALLOWED_OAUTH_ORIGINS: Record<SupportedLoginFamily, ReadonlySet<string>> = {
  codex: new Set(["https://auth.openai.com"]),
  "better-paseo-antigravity": new Set(["https://accounts.google.com"]),
  claude: new Set(["https://claude.ai", "https://console.anthropic.com"]),
};

const CODEX_STRIP_ENV_KEYS = ["OPENAI_API_KEY", "OPENAI_BASE_URL"] as const;
const CLAUDE_STRIP_ENV_KEYS = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_AUTH_TOKEN",
] as const;
const AGY_STRIP_ENV_KEYS = [
  "AGY_ADC_AUTH",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "CLOUDSDK_CONFIG",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_GEMINI_BASE_URL",
  "GEMINI_HOME",
  "GEMINI_CLI_HOME",
  "ANTIGRAVITY_HOME",
] as const;

export function stripAnsiEscapes(raw: string): string {
  // Strip CSI (`\x1b[...m`) and OSC (`\x1b]...\x07` / `\x1b\\`) escape sequences.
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

export function extractVerificationUrl(
  family: SupportedLoginFamily,
  rawOutput: string,
): string | null {
  const clean = stripAnsiEscapes(rawOutput);
  const matches = clean.match(/https:\/\/[^\s"'<>]+/g);
  if (!matches) return null;
  for (const candidate of matches) {
    const valid = validateOAuthUrl(family, candidate);
    if (valid) return valid;
  }
  return null;
}

export function extractCodexDeviceCode(rawOutput: string): string | null {
  const clean = stripAnsiEscapes(rawOutput);
  const lines = clean.split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    // Codex device codes are short uppercase alphanumeric pairs separated by a hyphen
    // (e.g. "33DK-HOZ4P"); require at least one digit to avoid matching plain prose.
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

function redactFallbackPath(absPath: string): string {
  const home = homedir().replace(/[\\/]+$/u, "");
  if (absPath.startsWith(`${home}/`)) {
    return `~${absPath.slice(home.length)}`;
  }
  return absPath;
}

function buildFallbackCommand(family: SupportedLoginFamily, isolatedHome: string): string {
  const quoted = shellQuote(redactFallbackPath(isolatedHome));
  if (family === "codex") {
    return `CODEX_HOME=${quoted} codex login --device-auth`;
  }
  if (family === "claude") {
    return `CLAUDE_CONFIG_DIR=${quoted} claude auth login --claudeai`;
  }
  return `env -u AGY_ADC_AUTH -u GOOGLE_APPLICATION_CREDENTIALS HOME=${quoted} AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 agy login --no-browser`;
}

function flowForFamily(family: SupportedLoginFamily): AccountLoginFlow {
  if (family === "codex") return "device_code";
  if (family === "better-paseo-antigravity") return "url_and_code";
  return "url_with_optional_code";
}

function classifySanitizedLoginFailure(
  rawOutput: string,
  exitCode: number | null,
  spawnErrCode?: string,
): string {
  if (spawnErrCode === "ENOENT") {
    return "本机未找到对应官方 CLI，请确认已安装并在 PATH 中可用。";
  }
  const clean = stripAnsiEscapes(rawOutput);
  if (/expired|invalid[_ -]?code|invalid[_ -]?grant|bad verification/i.test(clean)) {
    return "授权码无效或已过期，请重新发起登录。";
  }
  if (/cancel|denied|access_denied/i.test(clean)) {
    return "登录已在浏览器或终端中被取消。";
  }
  if (/network|enotfound|econnrefused|timed?\s*out|tls|certificate/i.test(clean)) {
    return "连接官方登录服务失败，请检查本机网络或代理后重试。";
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
}

interface LoginSessionRecord {
  sessionId: string;
  providerId: string;
  family: SupportedLoginFamily;
  flow: AccountLoginFlow;
  status: AccountLoginStatus;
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
  killTimer: ReturnType<typeof setTimeout> | null;
  outputBuf: string;
  readyResolvers: Array<() => void>;
}

export interface AccountLoginManagerOptions {
  loginTtlMs?: number;
  startupTimeoutMs?: number;
  now?: () => number;
  onLoginSucceeded?: (providerId: string) => void;
  resolveTarget?: (providerId: string) => Promise<ResolvedLoginTarget>;
  spawnCli?: (
    cmd: string,
    args: string[],
    options: { cwd: string; env: Record<string, string>; detached: boolean },
  ) => ChildProcess;
  verifyPostLogin?: (
    target: ResolvedLoginTarget,
  ) => Promise<{ ok: boolean; accountLabel: string | null; error?: string }>;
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
    throw new Error(`内置主槽位「${providerId}」请继续使用本机默认 CLI 登录，插件内登录仅用于隔离账号槽位。`);
  }
  if (entry.hasApiKeyEnv || entry.billingMode === "metered") {
    throw new Error(`槽位「${providerId}」为按量 API 槽位，无需 OAuth 登录。`);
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
        : `槽位「${providerId}」未配置独立隔离目录，已拒绝登录以防覆盖默认主账号。`,
    );
  }
  const dirOk = await verifyExistingPrivateDirNoSymlink(entry.isolatedHomePath);
  if (!dirOk) {
    throw new Error(`槽位「${providerId}」的隔离目录校验未通过（不存在、含符号链接或权限异常）。`);
  }
  if (entry.baseFamily === "better-paseo-antigravity") {
    const appDataOk = await verifyExistingPrivateDirNoSymlink(
      join(entry.isolatedHomePath, ".gemini", "antigravity-cli"),
    );
    if (!appDataOk) {
      throw new Error(`Antigravity 槽位「${providerId}」的隔离应用目录校验未通过，请重新创建槽位。`);
    }
  }
  return {
    providerId: entry.id,
    family: entry.baseFamily,
    isolatedHome: entry.isolatedHomePath,
    label: entry.label,
  };
}

async function defaultVerifyPostLogin(
  target: ResolvedLoginTarget,
): Promise<{ ok: boolean; accountLabel: string | null; error?: string }> {
  if (target.family === "codex") {
    const inspected = await inspectCodexIsolatedHome(target.isolatedHome);
    if (inspected.authStatus !== "authenticated" || inspected.hasApiKey) {
      return {
        ok: false,
        accountLabel: null,
        error: "未在隔离目录检测到有效的 Codex 订阅凭据文件，请重试。",
      };
    }
    const probe = await probeIsolatedCodexProfile(target.providerId, target.isolatedHome).catch(
      () => null,
    );
    return { ok: true, accountLabel: probe?.accountLabel ?? null };
  }

  if (target.family === "better-paseo-antigravity") {
    const inspected = await inspectAntigravityIsolatedHome(target.isolatedHome);
    if (!inspected.hasIsolatedCredentials) {
      return {
        ok: false,
        accountLabel: null,
        error: "未在隔离目录检测到 Antigravity 文件凭据（已拒绝回落系统钥匙串或默认主账号）。",
      };
    }
    const probe = await probeIsolatedAntigravityProfile(
      target.providerId,
      target.isolatedHome,
    ).catch(() => null);
    return {
      ok: true,
      accountLabel: probe?.accountLabel ?? null,
    };
  }

  const inspected = await inspectClaudeIsolatedHome(target.isolatedHome);
  if (inspected.authStatus !== "authenticated") {
    return {
      ok: false,
      accountLabel: null,
      error: "未在隔离目录检测到有效的 Claude 凭据文件，请重试。",
    };
  }
  return { ok: true, accountLabel: null };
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
        CODEX_STRIP_ENV_KEYS,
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
        AGY_STRIP_ENV_KEYS,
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
      CLAUDE_STRIP_ENV_KEYS,
    ),
  };
}

export class AccountLoginManager {
  private readonly sessions = new Map<string, LoginSessionRecord>();
  private readonly loginTtlMs: number;
  private readonly startupTimeoutMs: number;
  private readonly now: () => number;
  private readonly onLoginSucceeded?: (providerId: string) => void;
  private readonly resolveTarget: (providerId: string) => Promise<ResolvedLoginTarget>;
  private readonly spawnCli: NonNullable<AccountLoginManagerOptions["spawnCli"]>;
  private readonly verifyPostLogin: NonNullable<AccountLoginManagerOptions["verifyPostLogin"]>;
  private disposed = false;

  constructor(options: AccountLoginManagerOptions = {}) {
    this.loginTtlMs = options.loginTtlMs ?? DEFAULT_LOGIN_TTL_MS;
    this.startupTimeoutMs = options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
    this.now = options.now ?? (() => Date.now());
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

  private isActive(status: AccountLoginStatus): boolean {
    return status === "starting" || status === "awaiting_user" || status === "verifying";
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
    return {
      sessionId: rec.sessionId,
      providerId: rec.providerId,
      family: rec.family,
      flow: rec.flow,
      status: rec.status,
      verificationUrl: rec.verificationUrl,
      userCode: rec.userCode,
      message: rec.message,
      fallbackCommand: rec.fallbackCommand,
      startedAt: new Date(rec.startedAtMs).toISOString(),
      expiresAt: new Date(rec.expiresAtMs).toISOString(),
      accountLabel: rec.accountLabel,
    };
  }

  private flushReady(rec: LoginSessionRecord): void {
    const list = rec.readyResolvers.splice(0, rec.readyResolvers.length);
    for (const fn of list) fn();
  }

  private stopChild(rec: LoginSessionRecord): void {
    if (rec.ttlTimer) {
      clearTimeout(rec.ttlTimer);
      rec.ttlTimer = null;
    }
    const child = rec.child;
    if (!child || child.exitCode !== null || child.killed) return;
    killChildTree(child, "SIGTERM");
    if (rec.killTimer) clearTimeout(rec.killTimer);
    rec.killTimer = setTimeout(() => {
      rec.killTimer = null;
      if (child.exitCode === null) {
        killChildTree(child, "SIGKILL");
      }
    }, KILL_GRACE_MS);
  }

  private finalizeTerminal(
    rec: LoginSessionRecord,
    status: "succeeded" | "failed" | "canceled",
    message: string,
    accountLabel?: string | null,
  ): void {
    if (!this.isActive(rec.status)) return;
    if (rec.ttlTimer) {
      clearTimeout(rec.ttlTimer);
      rec.ttlTimer = null;
    }
    if (rec.killTimer) {
      clearTimeout(rec.killTimer);
      rec.killTimer = null;
    }
    rec.status = status;
    rec.message = message;
    rec.finishedAtMs = this.now();
    if (accountLabel !== undefined) rec.accountLabel = accountLabel;
    rec.child = null;
    this.flushReady(rec);
  }

  async start(providerId: string): Promise<AccountLoginSessionView> {
    if (this.disposed) {
      throw new Error("插件正在重载，请稍后重试登录。");
    }
    this.pruneExpiredRecords();

    const target = await this.resolveTarget(providerId);

    // Cancel any existing active login session for this exact providerId first.
    for (const existing of this.sessions.values()) {
      if (existing.providerId === target.providerId && this.isActive(existing.status)) {
        this.cancelRecord(existing, "已由新的登录会话替代。");
      }
    }

    let activeCount = 0;
    for (const existing of this.sessions.values()) {
      if (this.isActive(existing.status)) activeCount += 1;
    }
    if (activeCount >= MAX_ACTIVE_LOGIN_SESSIONS) {
      throw new Error("当前已有过多进行中的登录会话，请先完成或取消其他登录。");
    }

    const nowMs = this.now();
    const sessionId = randomUUID();
    const flow = flowForFamily(target.family);
    const rec: LoginSessionRecord = {
      sessionId,
      providerId: target.providerId,
      family: target.family,
      flow,
      status: "starting",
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
      killTimer: null,
      outputBuf: "",
      readyResolvers: [],
    };
    this.sessions.set(sessionId, rec);

    const spec = buildCliSpec(target);
    const child = this.spawnCli(spec.cmd, spec.args, {
      cwd: spec.cwd,
      env: spec.env,
      detached: process.platform !== "win32",
    });
    rec.child = child;
    child.stdin?.on("error", () => {});

    const onChunk = (chunk: Buffer | string) => {
      if (!this.isActive(rec.status)) return;
      const piece = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      if (rec.outputBuf.length < MAX_OUTPUT_BUFFER_CHARS) {
        rec.outputBuf += piece.slice(0, MAX_OUTPUT_BUFFER_CHARS - rec.outputBuf.length);
      }
      if (!rec.verificationUrl) {
        rec.verificationUrl = extractVerificationUrl(rec.family, rec.outputBuf);
      }
      if (rec.family === "codex" && !rec.userCode) {
        rec.userCode = extractCodexDeviceCode(rec.outputBuf);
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

    child.stdout?.on("data", onChunk);
    child.stderr?.on("data", onChunk);

    child.once("error", (err: NodeJS.ErrnoException) => {
      this.finalizeTerminal(
        rec,
        "failed",
        classifySanitizedLoginFailure(rec.outputBuf, null, err.code),
      );
    });

    child.once("close", (code) => {
      if (!this.isActive(rec.status)) return;
      if (code !== 0) {
        this.finalizeTerminal(
          rec,
          "failed",
          classifySanitizedLoginFailure(rec.outputBuf, code),
        );
        return;
      }
      rec.status = "verifying";
      rec.message = "官方登录已完成，正在核验隔离凭据与账号信息…";
      void this.verifyPostLogin(target)
        .then((verified) => {
          if (!this.isActive(rec.status)) return;
          if (!verified.ok) {
            this.finalizeTerminal(
              rec,
              "failed",
              verified.error ?? "未在隔离目录检测到有效凭据文件。",
            );
            return;
          }
          const who = verified.accountLabel ? `（${verified.accountLabel}）` : "";
          this.finalizeTerminal(
            rec,
            "succeeded",
            `登录成功${who}，配额与路由正在自动刷新。`,
            verified.accountLabel,
          );
          try {
            this.onLoginSucceeded?.(target.providerId);
          } catch {
          }
        })
        .catch(() => {
          this.finalizeTerminal(rec, "failed", "核验隔离凭据时出错，请刷新账号列表确认状态。");
        });
    });

    rec.ttlTimer = setTimeout(() => {
      if (!this.isActive(rec.status)) return;
      this.stopChild(rec);
      this.finalizeTerminal(rec, "failed", "登录超时（超过 10 分钟），已自动取消，请重试。");
    }, this.loginTtlMs);

    // Wait briefly until the CLI prints the OAuth URL / device code (or finishes/fails early).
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
      this.stopChild(rec);
      this.finalizeTerminal(
        rec,
        "failed",
        "官方 CLI 未在限定时间内输出有效的登录链接，请稍后重试或展开下方终端命令手动登录。",
      );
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

  submit(sessionId: string, rawCode: string): AccountLoginSessionView {
    const rec = this.sessions.get(sessionId);
    if (!rec) {
      throw new Error("登录会话不存在或已过期，请重新发起登录。");
    }
    if (rec.flow === "device_code") {
      throw new Error("Codex 设备码登录无需回传授权码，请在浏览器输入页面上的验证码即可。");
    }
    if (rec.status !== "awaiting_user" || !rec.child?.stdin) {
      throw new Error("当前登录会话不在等待输入授权码的状态。");
    }
    const cleanCode = sanitizeSubmittedAuthCode(rawCode);
    try {
      rec.child.stdin.write(`${cleanCode}\n`);
    } catch {
      throw new Error("无法将授权码发送给登录进程，请重新发起登录。");
    }
    rec.status = "verifying";
    rec.message = "已提交授权码，正在等待官方 CLI 验证完成…";
    return this.toView(rec);
  }

  private cancelRecord(rec: LoginSessionRecord, message: string): boolean {
    if (!this.isActive(rec.status)) return false;
    this.stopChild(rec);
    this.finalizeTerminal(rec, "canceled", message);
    return true;
  }

  cancel(sessionId: string): { canceled: boolean } {
    const rec = this.sessions.get(sessionId);
    if (!rec) return { canceled: false };
    return { canceled: this.cancelRecord(rec, "已取消登录。") };
  }

  dispose(): void {
    this.disposed = true;
    for (const rec of this.sessions.values()) {
      if (this.isActive(rec.status)) {
        this.cancelRecord(rec, "插件重载，登录会话已终止。");
      } else {
        if (rec.ttlTimer) clearTimeout(rec.ttlTimer);
        if (rec.killTimer) clearTimeout(rec.killTimer);
      }
    }
    this.sessions.clear();
  }
}
