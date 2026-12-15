import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  access,
  chmod,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  symlink,
} from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { execCommand } from "@getpaseo/plugin/server";
import {
  defaultIsolatedAccountRelativePath,
  inferBaseFamilyFromId,
  type ProviderBaseFamily,
  type ProviderRuntimeMeta,
} from "../shared/provider-family";
import type { ManageProviderProfileInput } from "../shared/rpc";
import type {
  NormalizedUsageBalance,
  NormalizedUsageReport,
  NormalizedUsageWindow,
} from "../shared/usage-types";
import { resolvePaseoHome } from "./paths";

const CODEX_PROBE_TIMEOUT_MS = 7_000;
const CODEX_SIGKILL_GRACE_MS = 1_500;
const MAX_PROBE_STDOUT_BYTES = 256 * 1024;
const AGY_PROBE_TIMEOUT_MS = 12_000;
const AGY_APP_DATA_DIR_NAME = "antigravity-cli";
const AGY_SESSION_SETTINGS = JSON.stringify({ useG1Credits: false });
const AGY_USAGE_PROBE_SETTINGS = JSON.stringify({
  useG1Credits: false,
  disableSlashCommands: false,
});
// Known Antigravity CLI file-backed OAuth credential names (agy 1.5.x).
const AGY_OAUTH_TOKEN_FILE_RE = /^antigravity-oauth-token(?:-[a-z0-9._-]+)?$/i;
export const CODEX_STRIP_AUTH_ENV_KEYS = [
  "OPENAI_API_KEY",
  "OPENAI_BASE_URL",
  "OPENAI_ACCESS_TOKEN",
  "CODEX_API_KEY",
  "CODEX_ACCESS_TOKEN",
  "CHATGPT_ACCESS_TOKEN",
] as const;

export const CLAUDE_STRIP_AUTH_ENV_KEYS = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_REFRESH_TOKEN",
  "CLAUDE_CODE_OAUTH_SCOPES",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
] as const;

export const AGY_CONFLICTING_AUTH_ENV_KEYS = [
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

const RESERVED_PROVIDER_IDS = new Set([
  "codex",
  "claude",
  "better-paseo-antigravity",
  "antigravity",
  "smart-router",
  "omp",
  "pi",
  "copilot",
  "opencode",
  "muse",
]);

const FORBIDDEN_ISOLATED_DIR_NAMES = new Set([
  ".codex",
  ".claude",
  ".gemini",
  ".paseo",
  ".ssh",
  ".aws",
  ".config",
  ".gnupg",
  ".kube",
  ".git",
]);

let configWriteTail: Promise<void> = Promise.resolve();

async function withConfigWriteLock<T>(work: () => Promise<T>): Promise<T> {
  const result = configWriteTail.then(work);
  configWriteTail = result.then(
    () => {},
    () => {},
  );
  return result;
}

export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

async function writeFileAtomicExclusive(
  targetPath: string,
  content: string,
  mode = 0o600,
): Promise<void> {
  await mkdir(dirname(targetPath), { recursive: true, mode: 0o700 });
  const tmp = `${targetPath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    handle = await open(tmp, "wx", mode);
    await handle.writeFile(content, "utf8");
    await handle.close();
    handle = null;
    await rename(tmp, targetPath);
  } catch (err) {
    if (handle) {
      await handle.close().catch(() => {});
    }
    await rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

export function buildToolEnv(
  extra?: Record<string, string>,
  stripKeys?: readonly string[],
): Record<string, string> {
  const home = homedir();
  const extraPath = [`${home}/.local/bin`, "/opt/homebrew/bin", "/usr/local/bin"].join(":");
  const basePath = process.env.PATH ?? "/usr/bin:/bin";
  const stripped = new Set((stripKeys ?? []).map((k) => k.toUpperCase()));
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (typeof v !== "string") continue;
    if (stripped.has(k.toUpperCase())) continue;
    env[k] = v;
  }
  env.PATH = `${extraPath}:${basePath}`;
  if (extra) {
    for (const [k, v] of Object.entries(extra)) {
      env[k] = v;
    }
  }
  return env;
}

export function normalizePathKey(absPath: string): string {
  const normalized = resolve(absPath).replace(/[\\/]+$/u, "");
  return process.platform === "darwin" || process.platform === "win32"
    ? normalized.toLowerCase()
    : normalized;
}

export async function resolveCanonicalPathKey(absPath: string): Promise<string> {
  try {
    return normalizePathKey(await realpath(absPath));
  } catch {
    return normalizePathKey(absPath);
  }
}

async function isSameInode(pathA: string, pathB: string): Promise<boolean> {
  try {
    const [a, b] = await Promise.all([stat(pathA), stat(pathB)]);
    return a.dev === b.dev && a.ino === b.ino && a.ino !== 0;
  } catch {
    return false;
  }
}

export async function verifyExistingPrivateDirNoSymlink(
  targetDir: string,
  homeOverride?: string,
): Promise<boolean> {
  const home = resolve(homeOverride ?? homedir());
  const abs = resolve(targetDir);
  const rel = relative(home, abs);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return false;
  const segments = rel.split(sep).filter(Boolean);
  const topSegment = segments[0] ?? "";
  if (FORBIDDEN_ISOLATED_DIR_NAMES.has(topSegment.toLowerCase())) return false;
  const topAbs = join(home, topSegment);
  for (const forbidden of FORBIDDEN_ISOLATED_DIR_NAMES) {
    if (await isSameInode(topAbs, join(home, forbidden))) return false;
  }
  const uid = typeof process.getuid === "function" ? process.getuid() : null;
  let cur = home;
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]!;
    const isFinal = i === segments.length - 1;
    cur = join(cur, seg);
    try {
      const st = await lstat(cur);
      if (st.isSymbolicLink() || !st.isDirectory()) return false;
      if (uid !== null && st.uid !== uid) return false;
      if (process.platform !== "win32" && isFinal && (st.mode & 0o077) !== 0) return false;
    } catch {
      return false;
    }
  }
  const realHome = await realpath(home).catch(() => home);
  const realAbs = await realpath(abs).catch(() => abs);
  const realRel = relative(realHome, realAbs);
  return Boolean(realRel) && !realRel.startsWith("..") && !isAbsolute(realRel);
}

async function ensurePrivateDirNoSymlink(targetDir: string, homeRoot: string): Promise<void> {
  const home = resolve(homeRoot);
  const abs = resolve(targetDir);
  const rel = relative(home, abs);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error("隔离目录必须位于当前用户主目录下。");
  }
  const segments = rel.split(sep).filter(Boolean);
  let cur = home;
  const uid = typeof process.getuid === "function" ? process.getuid() : null;
  for (const seg of segments) {
    cur = join(cur, seg);
    try {
      const st = await lstat(cur);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new Error(`目标目录「${cur}」不安全（符号链接或非目录）。`);
      }
      if (uid !== null && st.uid !== uid) {
        throw new Error(`目标目录「${cur}」不属于当前用户。`);
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code !== "ENOENT") throw err;
      await mkdir(cur, { mode: 0o700 });
      await chmod(cur, 0o700).catch(() => {});
      const st = await lstat(cur);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new Error(`目标目录「${cur}」创建后校验失败。`);
      }
    }
  }
  await chmod(abs, 0o700).catch(() => {});
}

function expandHomePath(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === "~") return homedir();
  if (trimmed.startsWith("~/")) return resolve(homedir(), trimmed.slice(2));
  return resolve(trimmed);
}

export async function resolveConfinedIsolatedDir(
  rawInput: string | undefined,
  family: ProviderBaseFamily | string,
  slotId: string,
  homeOverride?: string,
): Promise<string> {
  const home = resolve(homeOverride ?? homedir());
  const requested = rawInput?.trim() || defaultIsolatedAccountRelativePath(family, slotId);
  if (/[\u0000-\u001f\u007f]/.test(requested)) {
    throw new Error("隔离目录路径包含非法控制字符。");
  }
  if (process.platform !== "win32" && requested.includes("\\")) {
    throw new Error("隔离目录路径在 POSIX 平台上不允许包含反斜杠。");
  }
  const resolved =
    requested === "~"
      ? home
      : requested.startsWith("~/")
        ? resolve(home, requested.slice(2))
        : resolve(requested);
  const rel = relative(home, resolved);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error("隔离目录必须位于当前用户主目录下，不允许越界到外部路径。");
  }
  const segments = rel.split(sep).filter(Boolean);
  const topSegment = segments[0] ?? "";
  if (FORBIDDEN_ISOLATED_DIR_NAMES.has(topSegment.toLowerCase())) {
    throw new Error(`不允许复用保留目录「~/${topSegment}」，请使用独立的隔离目录名称。`);
  }
  // Defense against case-insensitive filesystem aliases (e.g. .GIT -> .git on macOS APFS).
  const topAbs = join(home, topSegment);
  for (const forbidden of FORBIDDEN_ISOLATED_DIR_NAMES) {
    if (await isSameInode(topAbs, join(home, forbidden))) {
      throw new Error(`不允许复用保留目录「~/${forbidden}」，请使用独立的隔离目录名称。`);
    }
  }

  // Reject symlinks, wrong owner, or permissive modes on existing ancestors/target, and reject non-empty targets.
  const uid = typeof process.getuid === "function" ? process.getuid() : null;
  let current = home;
  let deepestExisting = home;
  for (let i = 0; i < segments.length; i += 1) {
    current = join(current, segments[i]!);
    const isFinal = i === segments.length - 1;
    try {
      const st = await lstat(current);
      if (st.isSymbolicLink()) {
        throw new Error(`目标路径「${current}」包含符号链接，请改用真实的私有目录。`);
      }
      if (!st.isDirectory()) {
        throw new Error(`目标路径「${current}」已存在且不是目录。`);
      }
      if (uid !== null && st.uid !== uid) {
        throw new Error(`目标路径「${current}」不属于当前用户，已拒绝复用。`);
      }
      if (process.platform !== "win32" && isFinal && (st.mode & 0o077) !== 0) {
        throw new Error(`已存在目录「${current}」权限过于宽松（需为 0700），请更换目录或先收紧权限。`);
      }
      deepestExisting = current;
      if (isFinal) {
        const items = await readdir(current);
        if (items.length > 0) {
          throw new Error(`隔离目录「${resolved}」已存在且非空，请换一个新的目录避免覆盖现有凭据。`);
        }
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code !== "ENOENT") {
        throw err;
      }
      break;
    }
  }

  // Re-verify canonical realpath of the deepest existing ancestor stays inside realpath(home).
  const realHome = await realpath(home).catch(() => home);
  const realAncestor = await realpath(deepestExisting).catch(() => deepestExisting);
  const realRel = relative(realHome, realAncestor);
  if (realRel.startsWith("..") || isAbsolute(realRel)) {
    throw new Error("隔离目录真实路径越出用户主目录边界。");
  }

  return resolved;
}

function extractUrlHost(raw: string | undefined): string | null {
  if (!raw?.trim()) return null;
  try {
    return new URL(raw.trim()).host || null;
  } catch {
    return null;
  }
}

function normalizeOpenAIBaseUrl(raw: string): string {
  const trimmed = raw.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("Base URL 格式无效，请填写完整的 http(s):// 地址。");
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error("Base URL 仅支持 http:// 或 https:// 协议。");
  }
  const noTrailing = trimmed.replace(/\/+$/u, "");
  return noTrailing.endsWith("/v1") ? noTrailing : `${noTrailing}/v1`;
}

function detectApiKeyEnv(env: Record<string, unknown> | undefined): boolean {
  if (!env) return false;
  for (const [k, v] of Object.entries(env)) {
    if (typeof v !== "string" || !v.trim()) continue;
    if (
      k === "OPENAI_API_KEY" ||
      k === "ANTHROPIC_API_KEY" ||
      k === "GEMINI_API_KEY" ||
      k.endsWith("_API_KEY")
    ) {
      return true;
    }
  }
  return false;
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function readRegularNonSymlinkFile(filePath: string): Promise<string | null> {
  try {
    const st = await lstat(filePath);
    if (st.isSymbolicLink() || !st.isFile()) return null;
    return await readFile(filePath, "utf8");
  } catch {
    return null;
  }
}

export async function inspectCodexIsolatedHome(isolatedHome: string): Promise<{
  authStatus: ProviderRuntimeMeta["authStatus"];
  hasApiKey: boolean;
  baseUrlHost: string | null;
}> {
  let authStatus: ProviderRuntimeMeta["authStatus"] = "unauthenticated";
  let hasApiKey = false;
  let baseUrlHost: string | null = null;

  const rawAuth = await readRegularNonSymlinkFile(join(isolatedHome, "auth.json"));
  if (rawAuth !== null) {
    try {
      const parsed = JSON.parse(rawAuth) as Record<string, unknown>;
      if (typeof parsed.OPENAI_API_KEY === "string" && parsed.OPENAI_API_KEY.trim().length > 0) {
        authStatus = "authenticated";
        hasApiKey = true;
      } else if (
        (parsed.tokens && typeof parsed.tokens === "object") ||
        (typeof parsed.access_token === "string" && parsed.access_token.trim().length > 0)
      ) {
        authStatus = "authenticated";
      }
    } catch {
      authStatus = "unauthenticated";
    }
  }

  const rawToml = await readRegularNonSymlinkFile(join(isolatedHome, "config.toml"));
  if (rawToml !== null) {
    const match = rawToml.match(/^\s*base_url\s*=\s*"([^"]+)"/m);
    if (match?.[1]) {
      baseUrlHost = extractUrlHost(match[1]);
    }
  }

  return { authStatus, hasApiKey, baseUrlHost };
}

export async function inspectClaudeIsolatedHome(isolatedHome: string): Promise<{
  authStatus: ProviderRuntimeMeta["authStatus"];
  hasApiKey: boolean;
  baseUrlHost: string | null;
}> {
  let hasApiKey = false;
  let baseUrlHost: string | null = null;
  let hasSettingsAuth = false;

  const rawSettings = await readRegularNonSymlinkFile(join(isolatedHome, "settings.json"));
  if (rawSettings !== null) {
    try {
      const parsed = JSON.parse(rawSettings) as { env?: Record<string, unknown> };
      const env = parsed?.env;
      if (env && typeof env === "object") {
        if (typeof env.ANTHROPIC_API_KEY === "string" && env.ANTHROPIC_API_KEY.trim().length > 0) {
          hasApiKey = true;
          hasSettingsAuth = true;
        }
        if (typeof env.ANTHROPIC_BASE_URL === "string" && env.ANTHROPIC_BASE_URL.trim().length > 0) {
          baseUrlHost = extractUrlHost(env.ANTHROPIC_BASE_URL);
        }
      }
    } catch {
    }
  }

  if (hasSettingsAuth) {
    return { authStatus: "authenticated", hasApiKey, baseUrlHost };
  }

  // Never treat `.claude.json` alone as proof of authentication (failed logins still create it).
  // Require a regular non-symlink `.credentials.json` with valid JSON; macOS Keychain-backed
  // logins without `.credentials.json` stay `unknown` until verified by `claude auth status`.
  const rawCreds = await readRegularNonSymlinkFile(join(isolatedHome, ".credentials.json"));
  if (rawCreds !== null && rawCreds.trim().length > 2) {
    try {
      const parsed = JSON.parse(rawCreds);
      if (parsed && typeof parsed === "object") {
        return { authStatus: "authenticated", hasApiKey: false, baseUrlHost };
      }
    } catch {
    }
  }
  return {
    authStatus: "unauthenticated",
    hasApiKey: false,
    baseUrlHost,
  };
}

export async function probeIsolatedClaudeAuth(
  claudeConfigDir: string,
  signal?: AbortSignal,
): Promise<{ authenticated: boolean; accountLabel: string | null }> {
  if (signal?.aborted) return { authenticated: false, accountLabel: null };
  try {
    const res = await execCommand("claude", ["auth", "status", "--json"], {
      cwd: claudeConfigDir,
      timeout: 8_000,
      signal,
      env: buildToolEnv(
        { CLAUDE_CONFIG_DIR: claudeConfigDir, NO_COLOR: "1" },
        CLAUDE_STRIP_AUTH_ENV_KEYS,
      ),
    });
    const parsed = JSON.parse(res.stdout.trim() || "{}") as Record<string, unknown>;
    if (parsed.loggedIn === true) {
      const email =
        typeof parsed.email === "string" && parsed.email.trim() ? parsed.email.trim() : null;
      return { authenticated: true, accountLabel: email };
    }
    return { authenticated: false, accountLabel: null };
  } catch {
    return { authenticated: false, accountLabel: null };
  }
}

export function extractAntigravityIsolatedHome(
  command: unknown,
  env: Record<string, unknown>,
  homeOverride?: string,
): string | null {
  // File-backed token storage must be explicitly forced; otherwise `agy` may fall back to the OS keyring.
  if (env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE !== "1") {
    return null;
  }
  const home = resolve(homeOverride ?? homedir());
  const homeKey = normalizePathKey(home);

  if (Array.isArray(command)) {
    const args = command.filter((item): item is string => typeof item === "string");
    let lastGeminiDir: string | null = null;
    let lastAppDataDir: string | null = null;
    let hasUnsupportedCliDirName = false;
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i]!;
      if ((arg === "--gemini-dir" || arg === "--gemini_dir") && i + 1 < args.length) {
        lastGeminiDir = args[i + 1]!;
        i += 1;
      } else if (arg.startsWith("--gemini-dir=")) {
        lastGeminiDir = arg.slice("--gemini-dir=".length);
      } else if (arg.startsWith("--gemini_dir=")) {
        lastGeminiDir = arg.slice("--gemini_dir=".length);
      } else if ((arg === "--app-data-dir" || arg === "--app_data_dir") && i + 1 < args.length) {
        lastAppDataDir = args[i + 1]!;
        i += 1;
      } else if (arg.startsWith("--app-data-dir=")) {
        lastAppDataDir = arg.slice("--app-data-dir=".length);
      } else if (arg.startsWith("--app_data_dir=")) {
        lastAppDataDir = arg.slice("--app_data_dir=".length);
      } else if (arg === "--cli_dir_name" || arg.startsWith("--cli_dir_name=")) {
        hasUnsupportedCliDirName = true;
      }
    }

    if (hasUnsupportedCliDirName) return null;
    if (lastAppDataDir !== null && lastAppDataDir !== AGY_APP_DATA_DIR_NAME) {
      return null;
    }
    if (lastGeminiDir && lastGeminiDir.trim()) {
      const expanded = expandHomePath(lastGeminiDir);
      const normalized = expanded.replace(/[\\/]+$/u, "");
      if (normalized.endsWith(`${sep}.gemini`) || normalized.endsWith("/.gemini")) {
        const accountRoot = dirname(normalized);
        if (normalizePathKey(accountRoot) === homeKey) {
          return null;
        }
        const rel = relative(home, accountRoot);
        if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
          return null;
        }
        return accountRoot;
      }
      return null;
    }
  }

  if (typeof env.HOME === "string" && env.HOME.trim()) {
    const candidate = expandHomePath(env.HOME);
    if (normalizePathKey(candidate) === homeKey) return null;
    const rel = relative(home, candidate);
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) return null;
    return candidate;
  }
  return null;
}

export async function inspectAntigravityIsolatedHome(
  accountDir: string,
  homeOverride?: string,
): Promise<{
  hasIsolatedCredentials: boolean;
  authStatus: ProviderRuntimeMeta["authStatus"];
}> {
  const home = resolve(homeOverride ?? homedir());
  const absAccount = resolve(accountDir);
  const rel = relative(home, absAccount);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
    return { hasIsolatedCredentials: false, authStatus: "unauthenticated" };
  }

  // Re-verify every directory boundary from home down to <accountDir>/.gemini/antigravity-cli is a
  // real non-symlink directory (never following replaced symlinks).
  const geminiDir = join(absAccount, ".gemini");
  const appDataDir = join(geminiDir, AGY_APP_DATA_DIR_NAME);
  if (await isSameInode(geminiDir, join(home, ".gemini"))) {
    return { hasIsolatedCredentials: false, authStatus: "unauthenticated" };
  }
  const fullRel = relative(home, appDataDir);
  let cur = home;
  for (const seg of fullRel.split(sep).filter(Boolean)) {
    cur = join(cur, seg);
    try {
      const st = await lstat(cur);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        return { hasIsolatedCredentials: false, authStatus: "unauthenticated" };
      }
    } catch {
      return { hasIsolatedCredentials: false, authStatus: "unauthenticated" };
    }
  }

  let names: string[];
  try {
    names = await readdir(appDataDir);
  } catch {
    return { hasIsolatedCredentials: false, authStatus: "unauthenticated" };
  }
  for (const name of names) {
    if (!AGY_OAUTH_TOKEN_FILE_RE.test(name)) continue;
    try {
      const st = await lstat(join(appDataDir, name));
      if (!st.isSymbolicLink() && st.isFile() && st.size > 0) {
        // Presence of a token file enables live verification, but never proves auth by itself;
        // live `probeIsolatedAntigravityProfile` upgrades status to `authenticated` on real probe.
        return { hasIsolatedCredentials: true, authStatus: "unknown" };
      }
    } catch {
    }
  }
  return { hasIsolatedCredentials: false, authStatus: "unauthenticated" };
}

export interface HostProviderMetaResult {
  meta: ProviderRuntimeMeta[];
  readError: boolean;
}

export async function readHostProviderMetaResult(): Promise<HostProviderMetaResult> {
  const configPath = join(resolvePaseoHome(), "config.json");
  let parsed: { agents?: { providers?: Record<string, unknown> } } = {};
  try {
    const raw = await readFile(configPath, "utf8");
    parsed = JSON.parse(raw.replace(/^\uFEFF/, "")) as {
      agents?: { providers?: Record<string, unknown> };
    };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    return { meta: [], readError: code !== "ENOENT" };
  }

  const providersObj = parsed.agents?.providers;
  if (!providersObj || typeof providersObj !== "object") {
    return { meta: [], readError: false };
  }

  const resolveMergedEnv = (
    entryId: string,
    visited = new Set<string>(),
  ): Record<string, unknown> => {
    if (visited.has(entryId)) return {};
    visited.add(entryId);
    const rawEntry = providersObj[entryId];
    if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) return {};
    const entry = rawEntry as Record<string, unknown>;
    const parentId =
      typeof entry.extends === "string" && entry.extends.trim() ? entry.extends.trim() : null;
    const parentEnv = parentId ? resolveMergedEnv(parentId, visited) : {};
    const ownEnv =
      entry.env && typeof entry.env === "object" && !Array.isArray(entry.env)
        ? (entry.env as Record<string, unknown>)
        : {};
    return { ...parentEnv, ...ownEnv };
  };

  const result: ProviderRuntimeMeta[] = [];
  for (const [id, rawEntry] of Object.entries(providersObj)) {
    if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) continue;
    const entry = rawEntry as Record<string, unknown>;
    const extendsProvider =
      typeof entry.extends === "string" && entry.extends.trim() ? entry.extends.trim() : null;
    const env = resolveMergedEnv(id);
    const baseFamily = inferBaseFamilyFromId(id, extendsProvider);
    let hasApiKeyEnv = detectApiKeyEnv(env);
    let baseUrlHost = extractUrlHost(
      (typeof env.OPENAI_BASE_URL === "string" ? env.OPENAI_BASE_URL : undefined) ??
        (typeof env.ANTHROPIC_BASE_URL === "string" ? env.ANTHROPIC_BASE_URL : undefined),
    );
    let agyIsolatedHome: string | null = null;
    let isolatedHomePath: string | null = null;
    if (baseFamily === "codex") {
      if (typeof env.CODEX_HOME === "string" && env.CODEX_HOME.trim()) {
        isolatedHomePath = expandHomePath(env.CODEX_HOME);
      }
    } else if (baseFamily === "claude") {
      if (typeof env.CLAUDE_CONFIG_DIR === "string" && env.CLAUDE_CONFIG_DIR.trim()) {
        isolatedHomePath = expandHomePath(env.CLAUDE_CONFIG_DIR);
      }
    } else if (baseFamily === "better-paseo-antigravity") {
      agyIsolatedHome = extractAntigravityIsolatedHome(entry.command, env);
      isolatedHomePath = agyIsolatedHome;
    }
    const isCustomProfile = Boolean(extendsProvider) || !RESERVED_PROVIDER_IDS.has(id);
    const label =
      typeof entry.label === "string" && entry.label.trim() ? entry.label.trim() : id;

    let authStatus: ProviderRuntimeMeta["authStatus"] = "unknown";
    if (baseFamily === "codex" && isolatedHomePath) {
      const inspected = await inspectCodexIsolatedHome(isolatedHomePath);
      if (inspected.hasApiKey) hasApiKeyEnv = true;
      if (!baseUrlHost && inspected.baseUrlHost) baseUrlHost = inspected.baseUrlHost;
      authStatus = hasApiKeyEnv ? "authenticated" : inspected.authStatus;
    } else if (baseFamily === "claude" && isolatedHomePath) {
      const inspected = await inspectClaudeIsolatedHome(isolatedHomePath);
      if (inspected.hasApiKey) hasApiKeyEnv = true;
      if (!baseUrlHost && inspected.baseUrlHost) baseUrlHost = inspected.baseUrlHost;
      authStatus = hasApiKeyEnv ? "authenticated" : inspected.authStatus;
    } else if (hasApiKeyEnv) {
      authStatus = "authenticated";
    } else if (baseFamily === "better-paseo-antigravity" && isCustomProfile) {
      if (agyIsolatedHome) {
        const inspected = await inspectAntigravityIsolatedHome(agyIsolatedHome);
        authStatus = inspected.authStatus;
      } else {
        // Legacy or unverified custom Antigravity slots lacking `--gemini-dir` + forced file token
        // storage must not be silently auto-routed as authenticated.
        authStatus = "unauthenticated";
      }
    }

    result.push({
      id,
      label,
      extendsProvider,
      baseFamily,
      enabled: entry.enabled !== false,
      isCustomProfile,
      billingMode: hasApiKeyEnv ? "metered" : "subscription",
      hasApiKeyEnv,
      baseUrlHost,
      isolatedHomePath,
      authStatus,
      accountLabel: null,
    });
  }

  return { meta: result, readError: false };
}

export async function readHostProviderMeta(): Promise<ProviderRuntimeMeta[]> {
  const res = await readHostProviderMetaResult();
  return res.meta;
}

function parseCodexRateLimitWindow(
  raw: Record<string, unknown> | null | undefined,
  fallbackId: string,
): NormalizedUsageWindow | null {
  if (!raw || typeof raw !== "object") return null;
  const usedPct =
    typeof raw.usedPercent === "number" && Number.isFinite(raw.usedPercent)
      ? raw.usedPercent
      : null;
  if (usedPct === null) return null;
  const mins =
    typeof raw.windowDurationMins === "number" && Number.isFinite(raw.windowDurationMins)
      ? raw.windowDurationMins
      : null;
  const durationSeconds = mins !== null ? mins * 60 : null;
  let id = fallbackId;
  let label = fallbackId;
  if (mins === 10080) {
    id = "weekly";
    label = "Weekly";
  } else if (mins === 300) {
    id = "5h";
    label = "5h";
  } else if (mins === 43200) {
    id = "2592000s";
    label = "30-day";
  } else if (mins !== null && mins > 0) {
    id = `${mins * 60}s`;
    label = `${mins}m`;
  }
  const resetsAtNum =
    typeof raw.resetsAt === "number" && Number.isFinite(raw.resetsAt) ? raw.resetsAt : null;
  const resetsAt =
    resetsAtNum !== null
      ? new Date(resetsAtNum > 1e12 ? resetsAtNum : resetsAtNum * 1000).toISOString()
      : typeof raw.resetsAt === "string" && raw.resetsAt.trim()
        ? raw.resetsAt.trim()
        : null;

  return {
    id,
    label,
    usedPct,
    remainingPct: Math.max(0, Math.min(100, 100 - usedPct)),
    resetsAt,
    ...(durationSeconds !== null ? { durationSeconds } : {}),
  };
}

export async function probeIsolatedCodexProfile(
  providerId: string,
  codexHome: string,
  signal?: AbortSignal,
): Promise<NormalizedUsageReport> {
  if (signal?.aborted) {
    return {
      sourceId: providerId,
      status: "unavailable",
      planLabel: null,
      accountLabel: null,
      authStatus: "unknown",
      windows: [],
      balances: [],
    };
  }
  const authPath = join(codexHome, "auth.json");
  const authStat = await lstat(authPath).catch(() => null);
  if (!authStat || authStat.isSymbolicLink() || !authStat.isFile()) {
    return {
      sourceId: providerId,
      status: "unavailable",
      planLabel: null,
      accountLabel: null,
      authStatus: "unauthenticated",
      windows: [],
      balances: [],
    };
  }

  return new Promise<NormalizedUsageReport>((resolveProbe) => {
    const child = spawn("codex", ["app-server", "--stdio"], {
      env: buildToolEnv({ CODEX_HOME: codexHome }, CODEX_STRIP_AUTH_ENV_KEYS),
      stdio: ["pipe", "pipe", "ignore"],
    });

    let settled = false;
    let buf = "";
    let accountResult: Record<string, unknown> | null = null;
    let limitsResult: Record<string, unknown> | null = null;
    let accountError = false;
    let limitsError = false;
    let gotAccount = false;
    let gotLimits = false;
    let killTimer: ReturnType<typeof setTimeout> | null = null;

    const cleanupChild = () => {
      try {
        child.stdin?.end();
      } catch {
      }
      if (child.exitCode === null && !child.killed) {
        try {
          child.kill("SIGTERM");
        } catch {
        }
        killTimer = setTimeout(() => {
          if (child.exitCode === null) {
            try {
              child.kill("SIGKILL");
            } catch {
            }
          }
        }, CODEX_SIGKILL_GRACE_MS);
        killTimer.unref?.();
      }
    };

    const onAbort = () => {
      finish({
        sourceId: providerId,
        status: "unavailable",
        planLabel: null,
        accountLabel: null,
        authStatus: "unknown",
        windows: [],
        balances: [],
      });
    };

    const finish = (report: NormalizedUsageReport) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      cleanupChild();
      resolveProbe(report);
    };

    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }

    const timer = setTimeout(() => {
      finish({
        sourceId: providerId,
        status: "error",
        planLabel: null,
        accountLabel: null,
        authStatus: "unknown",
        windows: [],
        balances: [],
      });
    }, CODEX_PROBE_TIMEOUT_MS);

    child.stdin?.on("error", () => {});

    const finalizeIfReady = () => {
      if (!gotAccount || !gotLimits) return;
      if (accountError) {
        finish({
          sourceId: providerId,
          status: "error",
          planLabel: null,
          accountLabel: null,
          authStatus: "unknown",
          windows: [],
          balances: [],
        });
        return;
      }

      const acct =
        accountResult?.account && typeof accountResult.account === "object"
          ? (accountResult.account as Record<string, unknown>)
          : null;
      if (!acct) {
        finish({
          sourceId: providerId,
          status: "unavailable",
          planLabel: null,
          accountLabel: null,
          authStatus: "unauthenticated",
          windows: [],
          balances: [],
        });
        return;
      }

      // Codex app-server explicitly marks API-key authentication with `account.type === "apiKey"`.
      if (acct.type === "apiKey") {
        finish({
          sourceId: providerId,
          status: "available",
          planLabel: "apiKey",
          accountLabel: null,
          authStatus: "authenticated",
          billingHint: "metered",
          windows: [],
          balances: [],
        });
        return;
      }

      if (limitsError) {
        finish({
          sourceId: providerId,
          status: "error",
          planLabel: typeof acct.planType === "string" ? acct.planType.trim() || null : null,
          accountLabel: typeof acct.email === "string" ? acct.email.trim() || null : null,
          authStatus: "authenticated",
          windows: [],
          balances: [],
        });
        return;
      }

      const email = typeof acct.email === "string" && acct.email.trim() ? acct.email.trim() : null;
      const planType =
        typeof acct.planType === "string" && acct.planType.trim() ? acct.planType.trim() : null;
      const rateLimits =
        limitsResult?.rateLimits && typeof limitsResult.rateLimits === "object"
          ? (limitsResult.rateLimits as Record<string, unknown>)
          : null;

      const windows: NormalizedUsageWindow[] = [];
      const primary = parseCodexRateLimitWindow(
        rateLimits?.primary as Record<string, unknown> | undefined,
        "primary",
      );
      const secondary = parseCodexRateLimitWindow(
        rateLimits?.secondary as Record<string, unknown> | undefined,
        "secondary",
      );
      if (primary) windows.push(primary);
      if (secondary && !windows.some((w) => w.id === secondary.id)) windows.push(secondary);

      const balances: NormalizedUsageBalance[] = [];
      let hasUnknownCredits = false;
      const credits =
        rateLimits?.credits && typeof rateLimits.credits === "object"
          ? (rateLimits.credits as Record<string, unknown>)
          : null;
      if (credits) {
        const rawBal = credits.balance;
        const balNum =
          typeof rawBal === "number"
            ? rawBal
            : typeof rawBal === "string" && rawBal.trim()
              ? Number(rawBal)
              : null;
        if (balNum !== null && Number.isFinite(balNum)) {
          balances.push({
            id: "credits",
            label: "Credits",
            remaining: balNum,
            unit: "credits",
          });
        } else if (credits.hasCredits === true && credits.unlimited !== true) {
          hasUnknownCredits = true;
          balances.push({
            id: "credits",
            label: "Credits",
            remaining: null,
            unit: "credits",
          });
        }
      }

      const planLabel =
        (typeof rateLimits?.planType === "string" && rateLimits.planType.trim()) || planType;

      finish({
        sourceId: providerId,
        status: "available",
        planLabel: planLabel || null,
        accountLabel: email,
        authStatus: "authenticated",
        ...(hasUnknownCredits ? { hasUnknownCredits: true } : {}),
        windows,
        balances,
      });
    };

    child.stdout?.on("data", (chunk: Buffer) => {
      if (settled) return;
      buf += chunk.toString("utf8");
      if (buf.length > MAX_PROBE_STDOUT_BYTES) {
        finish({
          sourceId: providerId,
          status: "error",
          planLabel: null,
          accountLabel: null,
          authStatus: "unknown",
          windows: [],
          balances: [],
        });
        return;
      }
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(trimmed) as Record<string, unknown>;
        } catch {
          continue;
        }
        if (msg.id === 1) {
          try {
            child.stdin?.write(
              `${JSON.stringify({ jsonrpc: "2.0", method: "initialized", params: {} })}\n` +
                `${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "account/read", params: {} })}\n` +
                `${JSON.stringify({ jsonrpc: "2.0", id: 3, method: "account/rateLimits/read", params: {} })}\n`,
            );
          } catch {
          }
        } else if (msg.id === 2) {
          gotAccount = true;
          if (msg.error) {
            accountError = true;
          } else {
            accountResult =
              msg.result && typeof msg.result === "object"
                ? (msg.result as Record<string, unknown>)
                : null;
          }
          finalizeIfReady();
        } else if (msg.id === 3) {
          gotLimits = true;
          if (msg.error) {
            limitsError = true;
          } else {
            limitsResult =
              msg.result && typeof msg.result === "object"
                ? (msg.result as Record<string, unknown>)
                : null;
          }
          finalizeIfReady();
        }
      }
    });

    child.on("error", () => {
      finish({
        sourceId: providerId,
        status: "error",
        planLabel: null,
        accountLabel: null,
        authStatus: "unknown",
        windows: [],
        balances: [],
      });
    });

    child.on("close", () => {
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = null;
      }
      if (!settled) {
        finish({
          sourceId: providerId,
          status: "error",
          planLabel: null,
          accountLabel: null,
          authStatus: "unknown",
          windows: [],
          balances: [],
        });
      }
    });

    try {
      child.stdin?.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            clientInfo: { name: "paseo-smart-router", version: "1.0.0" },
            capabilities: {},
          },
        })}\n`,
      );
    } catch {
      finish({
        sourceId: providerId,
        status: "error",
        planLabel: null,
        accountLabel: null,
        authStatus: "unknown",
        windows: [],
        balances: [],
      });
    }
  });
}

export function parseAntigravityUsagePayload(
  raw: unknown,
): { windows: NormalizedUsageWindow[]; accountLabel: string | null } {
  if (!raw || typeof raw !== "object") return { windows: [], accountLabel: null };
  const parsed = raw as Record<string, unknown>;
  const windows: NormalizedUsageWindow[] = [];

  const appendBucket = (bucket: Record<string, unknown>, groupName?: string) => {
    if (bucket.disabled === true) return;
    const remFrac =
      typeof bucket.remaining_fraction === "number" && Number.isFinite(bucket.remaining_fraction)
        ? bucket.remaining_fraction
        : null;
    if (remFrac === null || remFrac < 0 || remFrac > 1) return;
    const rawId = typeof bucket.id === "string" ? bucket.id.trim().toLowerCase() : "";
    const poolHint = `${groupName ?? ""} ${String(bucket.pool ?? bucket.label ?? bucket.name ?? rawId)}`.toLowerCase();
    const is3p = rawId.startsWith("3p-") || /claude|gpt|3p|non.?gemini/i.test(poolHint);
    const windowHint = `${String(bucket.window ?? "")} ${String(bucket.name ?? "")} ${rawId}`.toLowerCase();
    const isWeekly = /week|7d/i.test(windowHint);
    const isFiveHour = /\b5h\b|five[_ -]?hour|5[_ -]?hour|5h$/i.test(windowHint);
    // Reject unknown periods (e.g. monthly/daily) rather than silently bucketing them into 5h.
    if (!isWeekly && !isFiveHour) return;
    const id = `${is3p ? "3p" : "gemini"}-${isWeekly ? "weekly" : "5h"}`;
    if (windows.some((w) => w.id === id)) return;
    const remainingPct = Math.max(0, Math.min(100, remFrac * 100));
    windows.push({
      id,
      label: groupName
        ? `${groupName} · ${String(bucket.window ?? bucket.name ?? (isWeekly ? "weekly" : "5h"))}`
        : String(bucket.label ?? bucket.name ?? id),
      usedPct: Math.max(0, Math.min(100, 100 - remainingPct)),
      remainingPct,
      resetsAt: typeof bucket.reset_time === "string" && bucket.reset_time ? bucket.reset_time : null,
      durationSeconds: isWeekly ? 604800 : 18000,
    });
  };

  // Standard `agy --output-format json --print /usage` shape requires status=SUCCESS,
  // num_turns=0, and command.name="usage".
  const command =
    parsed.command && typeof parsed.command === "object"
      ? (parsed.command as Record<string, unknown>)
      : null;
  if (
    parsed.status === "SUCCESS" &&
    parsed.num_turns === 0 &&
    command?.name === "usage"
  ) {
    const cmdData =
      command.data && typeof command.data === "object"
        ? (command.data as Record<string, unknown>)
        : null;
    if (Array.isArray(cmdData?.groups)) {
      for (const rawGroup of cmdData.groups) {
        if (!rawGroup || typeof rawGroup !== "object") continue;
        const g = rawGroup as Record<string, unknown>;
        const groupName = typeof g.name === "string" ? g.name.trim() : undefined;
        if (!Array.isArray(g.buckets)) continue;
        for (const b of g.buckets) {
          if (b && typeof b === "object") appendBucket(b as Record<string, unknown>, groupName);
        }
      }
    }
  }

  // Fallback flat `buckets[]` shape (only when not a failed command report).
  if (
    windows.length === 0 &&
    parsed.status !== "ERROR" &&
    !command &&
    Array.isArray(parsed.buckets)
  ) {
    for (const b of parsed.buckets) {
      if (b && typeof b === "object") appendBucket(b as Record<string, unknown>);
    }
  }

  const accountLabel =
    typeof parsed.email === "string" && parsed.email.trim() ? parsed.email.trim() : null;
  return { windows, accountLabel };
}

export async function probeIsolatedAntigravityProfile(
  providerId: string,
  accountDir: string,
  signal?: AbortSignal,
): Promise<NormalizedUsageReport> {
  if (signal?.aborted) {
    return {
      sourceId: providerId,
      status: "unavailable",
      planLabel: null,
      accountLabel: null,
      authStatus: "unknown",
      windows: [],
      balances: [],
    };
  }
  // Never invoke `agy` unless an actual isolated OAuth token file exists inside a verified
  // non-symlink `<accountDir>/.gemini/antigravity-cli`; prevents falling back to Keychain or ~/.gemini.
  const inspected = await inspectAntigravityIsolatedHome(accountDir);
  if (!inspected.hasIsolatedCredentials || signal?.aborted) {
    return {
      sourceId: providerId,
      status: "unavailable",
      planLabel: null,
      accountLabel: null,
      authStatus: "unauthenticated",
      windows: [],
      balances: [],
    };
  }

  const isolatedEnv = buildToolEnv(
    {
      HOME: accountDir,
      USERPROFILE: accountDir,
      AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
    },
    AGY_CONFLICTING_AUTH_ENV_KEYS,
  );

  try {
    const [usageRes, loginRes] = await Promise.allSettled([
      execCommand(
        "agy",
        ["--settings", AGY_USAGE_PROBE_SETTINGS, "--output-format", "json", "--print", "/usage"],
        {
          cwd: accountDir,
          timeout: AGY_PROBE_TIMEOUT_MS,
          signal,
          env: isolatedEnv,
        },
      ),
      execCommand("agy", ["login", "--status"], {
        cwd: accountDir,
        timeout: 6_000,
        signal,
        env: isolatedEnv,
      }),
    ]);

    let accountLabel: string | null = null;
    if (loginRes.status === "fulfilled") {
      const match = /Signed in as\s+([^\s(]+)/i.exec(loginRes.value.stdout);
      if (match?.[1]) accountLabel = match[1].trim();
    }

    if (usageRes.status !== "fulfilled" || !usageRes.value.stdout.trim()) {
      return {
        sourceId: providerId,
        status: accountLabel ? "error" : "unavailable",
        planLabel: null,
        accountLabel,
        authStatus: accountLabel ? "authenticated" : "unauthenticated",
        windows: [],
        balances: [],
      };
    }

    const parsed = JSON.parse(usageRes.value.stdout) as Record<string, unknown>;
    const { windows, accountLabel: usageEmail } = parseAntigravityUsagePayload(parsed);
    const resolvedEmail = accountLabel ?? usageEmail;
    return {
      sourceId: providerId,
      status: windows.length > 0 ? "available" : "unavailable",
      planLabel: null,
      accountLabel: resolvedEmail,
      authStatus: windows.length > 0 || resolvedEmail ? "authenticated" : "unauthenticated",
      windows,
      balances: [],
    };
  } catch {
    return {
      sourceId: providerId,
      status: "error",
      planLabel: null,
      accountLabel: null,
      authStatus: "unknown",
      windows: [],
      balances: [],
    };
  }
}

export async function probeExtendedProfileUsages(
  metaList: readonly ProviderRuntimeMeta[],
  availableSourceIds: ReadonlySet<string>,
): Promise<NormalizedUsageReport[]> {
  const targets = metaList.filter(
    (m) =>
      m.enabled &&
      m.isCustomProfile &&
      !m.hasApiKeyEnv &&
      m.billingMode !== "metered" &&
      Boolean(m.isolatedHomePath) &&
      !availableSourceIds.has(m.id),
  );
  if (targets.length === 0) return [];

  const settled = await Promise.allSettled(
    targets.map((meta) => {
      if (meta.baseFamily === "codex" && meta.isolatedHomePath) {
        return probeIsolatedCodexProfile(meta.id, meta.isolatedHomePath);
      }
      if (meta.baseFamily === "better-paseo-antigravity" && meta.isolatedHomePath) {
        return probeIsolatedAntigravityProfile(meta.id, meta.isolatedHomePath);
      }
      return Promise.resolve(null);
    }),
  );

  const reports: NormalizedUsageReport[] = [];
  for (const item of settled) {
    if (item.status === "fulfilled" && item.value) {
      reports.push(item.value);
    }
  }
  return reports;
}

async function prepareIsolatedCodexHome(
  targetDir: string,
  options?: { apiKey?: string; baseUrl?: string },
): Promise<void> {
  await ensurePrivateDirNoSymlink(targetDir, homedir());
  const defaultCodexHome = join(homedir(), ".codex");
  for (const name of ["AGENTS.md", "agents", "skills", "plugins", "rules"]) {
    const src = join(defaultCodexHome, name);
    const dst = join(targetDir, name);
    if ((await fileExists(src)) && !(await fileExists(dst))) {
      try {
        await lstat(dst);
      } catch {
        await symlink(src, dst).catch(() => {});
      }
    }
  }

  // Keep native Codex permission defaults (never write danger-full-access / approval_policy="never");
  // Paseo session modeId controls runtime permissions cleanly per conversation.
  const lines = [
    "project_doc_max_bytes = 65536",
    "check_for_update_on_startup = false",
  ];
  if (options?.baseUrl) {
    const normalized = normalizeOpenAIBaseUrl(options.baseUrl);
    lines.push(
      'model_provider = "custom"',
      "",
      "[model_providers.custom]",
      'name = "Custom OpenAI-Compatible API"',
      `base_url = ${JSON.stringify(normalized)}`,
      'wire_api = "responses"',
      "requires_openai_auth = true",
    );
  }
  lines.push("");
  await writeFileAtomicExclusive(join(targetDir, "config.toml"), lines.join("\n"), 0o600);

  if (options?.apiKey) {
    // Store Codex API key strictly in isolated 0600 auth.json, NEVER inside ~/.paseo/config.json.
    await writeFileAtomicExclusive(
      join(targetDir, "auth.json"),
      `${JSON.stringify({ OPENAI_API_KEY: options.apiKey }, null, 2)}\n`,
      0o600,
    );
  }
}

async function prepareIsolatedClaudeHome(
  targetDir: string,
  options?: { apiKey?: string; baseUrl?: string },
): Promise<void> {
  await ensurePrivateDirNoSymlink(targetDir, homedir());
  if (options?.apiKey) {
    const env: Record<string, string> = {
      ANTHROPIC_API_KEY: options.apiKey,
    };
    if (options.baseUrl?.trim()) {
      const parsed = new URL(options.baseUrl.trim());
      if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
        throw new Error("Base URL 仅支持 http:// 或 https:// 协议。");
      }
      env.ANTHROPIC_BASE_URL = options.baseUrl.trim();
    }
    // Store Claude API key strictly in isolated 0600 settings.json, NEVER inside ~/.paseo/config.json.
    await writeFileAtomicExclusive(
      join(targetDir, "settings.json"),
      `${JSON.stringify({ env }, null, 2)}\n`,
      0o600,
    );
  }
}

async function prepareIsolatedAntigravityHome(targetDir: string): Promise<void> {
  const geminiDir = join(targetDir, ".gemini");
  const appDataDir = join(geminiDir, AGY_APP_DATA_DIR_NAME);
  await ensurePrivateDirNoSymlink(appDataDir, homedir());
  // Inherit shared user rules/skills/MCP config without touching antigravity-cli credentials.
  const defaultGeminiDir = join(homedir(), ".gemini");
  for (const name of ["AGENTS.md", "GEMINI.md", "config"]) {
    const src = join(defaultGeminiDir, name);
    const dst = join(geminiDir, name);
    if ((await fileExists(src)) && !(await fileExists(dst))) {
      try {
        await lstat(dst);
      } catch {
        await symlink(src, dst).catch(() => {});
      }
    }
  }
}

export async function assertIsolatedDirUniqueAcrossProviders(
  providers: Record<string, unknown>,
  candidateDir: string,
): Promise<void> {
  const candidateKey = await resolveCanonicalPathKey(candidateDir);
  for (const [existingId, rawEntry] of Object.entries(providers)) {
    if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) continue;
    const entry = rawEntry as Record<string, unknown>;
    const env =
      entry.env && typeof entry.env === "object" && !Array.isArray(entry.env)
        ? (entry.env as Record<string, unknown>)
        : {};
    const existingRaw =
      (typeof env.CODEX_HOME === "string" ? env.CODEX_HOME : undefined) ??
      (typeof env.CLAUDE_CONFIG_DIR === "string" ? env.CLAUDE_CONFIG_DIR : undefined) ??
      extractAntigravityIsolatedHome(entry.command, env) ??
      (typeof env.GEMINI_HOME === "string" ? env.GEMINI_HOME : undefined) ??
      (typeof env.ANTIGRAVITY_HOME === "string" ? env.ANTIGRAVITY_HOME : undefined) ??
      undefined;
    if (!existingRaw) continue;
    const existingKey = await resolveCanonicalPathKey(expandHomePath(existingRaw));
    if (
      existingKey === candidateKey ||
      candidateKey.startsWith(`${existingKey}${sep}`) ||
      existingKey.startsWith(`${candidateKey}${sep}`)
    ) {
      throw new Error(
        `隔离目录「${candidateDir}」与已有槽位「${existingId}」的目录冲突或重叠，请改用不同的槽位 ID 或独立目录。`,
      );
    }
  }
}

async function readLocalPaseoConfigRaw(): Promise<{
  raw: string;
  parsed: Record<string, unknown>;
}> {
  const configPath = join(resolvePaseoHome(), "config.json");
  const raw = await readFile(configPath, "utf8");
  const parsed = JSON.parse(raw.replace(/^\uFEFF/, "")) as Record<string, unknown>;
  return { raw, parsed };
}

async function writeLocalPaseoConfigAndReload(
  config: Record<string, unknown>,
  previousRaw: string,
): Promise<{ restartRequired: boolean }> {
  const configPath = join(resolvePaseoHome(), "config.json");
  await writeFileAtomicExclusive(configPath, `${JSON.stringify(config, null, 2)}\n`, 0o600);

  let reloadRes: { stdout: string; stderr: string };
  try {
    reloadRes = await execCommand("paseo", ["reload", "--json"], {
      timeout: 12_000,
      env: buildToolEnv(),
    });
  } catch (err) {
    await writeFileAtomicExclusive(configPath, previousRaw, 0o600).catch(() => {});
    throw new Error(
      `Paseo 配置重载调用失败，已自动回滚 config.json（${err instanceof Error ? err.message : "unknown error"}）。`,
    );
  }

  let parsedReload: {
    appliedPaths?: unknown;
    restartRequiredPaths?: unknown;
    error?: unknown;
  } | null = null;
  if (reloadRes.stdout.trim()) {
    try {
      parsedReload = JSON.parse(reloadRes.stdout) as {
        appliedPaths?: unknown;
        restartRequiredPaths?: unknown;
        error?: unknown;
      };
    } catch {
    }
  }

  if (parsedReload && typeof parsedReload.error === "string" && parsedReload.error) {
    await writeFileAtomicExclusive(configPath, previousRaw, 0o600).catch(() => {});
    throw new Error(`Paseo 未接受配置更新，已自动回滚 config.json：${parsedReload.error}`);
  }

  const restartRequired =
    Array.isArray(parsedReload?.restartRequiredPaths) &&
    parsedReload.restartRequiredPaths.length > 0;
  return { restartRequired };
}

export async function manageNativeProviderProfile(
  input: ManageProviderProfileInput,
): Promise<{
  ok: boolean;
  id: string;
  message: string;
  loginHint: string | null;
  restartRequired: boolean;
}> {
  return withConfigWriteLock(async () => {
    const { raw: previousRaw, parsed: config } = await readLocalPaseoConfigRaw();
    const agents =
      config.agents && typeof config.agents === "object" && !Array.isArray(config.agents)
        ? { ...(config.agents as Record<string, unknown>) }
        : {};
    const providers =
      agents.providers && typeof agents.providers === "object" && !Array.isArray(agents.providers)
        ? { ...(agents.providers as Record<string, unknown>) }
        : {};

    if (input.action === "set_enabled") {
      if (!Object.hasOwn(providers, input.id)) {
        throw new Error(`未在配置中找到 Provider「${input.id}」。`);
      }
      const existing =
        providers[input.id] && typeof providers[input.id] === "object"
          ? { ...(providers[input.id] as Record<string, unknown>) }
          : {};
      existing.enabled = input.enabled;
      providers[input.id] = existing;
      config.agents = { ...agents, providers };
      const { restartRequired } = await writeLocalPaseoConfigAndReload(config, previousRaw);
      return {
        ok: true,
        id: input.id,
        message: input.enabled ? `已在主机启用 ${input.id}` : `已在主机禁用 ${input.id}`,
        loginHint: null,
        restartRequired,
      };
    }

    if (input.action === "delete") {
      if (RESERVED_PROVIDER_IDS.has(input.id)) {
        throw new Error(`内置 Provider「${input.id}」不能删除，请改用禁用或临时停用。`);
      }
      if (!Object.hasOwn(providers, input.id)) {
        return {
          ok: true,
          id: input.id,
          message: `未找到 ${input.id}`,
          loginHint: null,
          restartRequired: false,
        };
      }
      delete providers[input.id];
      config.agents = { ...agents, providers };
      const { restartRequired } = await writeLocalPaseoConfigAndReload(config, previousRaw);
      return {
        ok: true,
        id: input.id,
        message: `已从 Paseo 配置移除 ${input.id}（本机凭据目录已保留）`,
        loginHint: null,
        restartRequired,
      };
    }

    // create — strictly refuse overwriting existing built-in or custom provider IDs.
    if (RESERVED_PROVIDER_IDS.has(input.id)) {
      throw new Error(
        `ID「${input.id}」为保留内置名称，请使用如 codex-work / claude-api 等自定义 ID。`,
      );
    }
    if (Object.hasOwn(providers, input.id)) {
      throw new Error(
        `槽位 ID「${input.id}」已存在，请先移除旧槽位或改用新的 ID，以避免覆盖现有权限与凭据配置。`,
      );
    }

    const env: Record<string, string> = {};
    let command: string[] | null = null;
    let loginHint: string | null = null;
    let extraRestartRequired = false;

    if (input.extendsProvider === "codex") {
      const targetHome = await resolveConfinedIsolatedDir(input.isolatedHomePath, "codex", input.id);
      await assertIsolatedDirUniqueAcrossProviders(providers, targetHome);
      if (input.kind === "api_key") {
        const key = input.apiKey?.trim();
        if (!key) throw new Error("请填写 OpenAI / 兼容接口 API Key。");
        await prepareIsolatedCodexHome(targetHome, {
          apiKey: key,
          ...(input.baseUrl?.trim() ? { baseUrl: input.baseUrl.trim() } : {}),
        });
      } else {
        await prepareIsolatedCodexHome(targetHome);
        loginHint = `CODEX_HOME=${shellQuote(targetHome)} codex login`;
      }
      // Keep ~/.paseo/config.json completely secret-free: pass ONLY the isolated CODEX_HOME directory.
      env.CODEX_HOME = targetHome;
    } else if (input.extendsProvider === "claude") {
      const targetHome = await resolveConfinedIsolatedDir(input.isolatedHomePath, "claude", input.id);
      await assertIsolatedDirUniqueAcrossProviders(providers, targetHome);
      if (input.kind === "api_key") {
        const key = input.apiKey?.trim();
        if (!key) throw new Error("请填写 Anthropic / 兼容接口 API Key。");
        await prepareIsolatedClaudeHome(targetHome, {
          apiKey: key,
          ...(input.baseUrl?.trim() ? { baseUrl: input.baseUrl.trim() } : {}),
        });
      } else {
        await prepareIsolatedClaudeHome(targetHome);
        loginHint = `CLAUDE_CONFIG_DIR=${shellQuote(targetHome)} claude`;
      }
      // Keep ~/.paseo/config.json completely secret-free: pass ONLY the isolated CLAUDE_CONFIG_DIR directory.
      env.CLAUDE_CONFIG_DIR = targetHome;
    } else if (input.extendsProvider === "better-paseo-antigravity") {
      if (input.kind === "api_key") {
        throw new Error("Antigravity 仅支持隔离订阅账号，不支持按量 API Key 槽位。");
      }
      const prefix = "better-paseo-antigravity-";
      if (!input.id.startsWith(prefix) || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(input.id.slice(prefix.length))) {
        throw new Error(
          `Antigravity 隔离槽位 ID 必须以 "${prefix}" 开头并以字母或数字结尾（例如 better-paseo-antigravity-work）。`,
        );
      }
      const targetHome = await resolveConfinedIsolatedDir(
        input.isolatedHomePath,
        "better-paseo-antigravity",
        input.id,
      );
      await assertIsolatedDirUniqueAcrossProviders(providers, targetHome);
      await prepareIsolatedAntigravityHome(targetHome);
      // Real agy isolation: `--gemini-dir <slot>/.gemini --app-data-dir antigravity-cli` plus
      // `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` and cleared `AGY_ADC_AUTH` so credentials never
      // fall back to Google Cloud ADC, the OS keyring, or ~/.gemini.
      command = [
        "agy",
        "--settings",
        AGY_SESSION_SETTINGS,
        "acp",
        "--disable-telemetry",
        "--gemini-dir",
        join(targetHome, ".gemini"),
        "--app-data-dir",
        AGY_APP_DATA_DIR_NAME,
      ];
      env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = "1";
      env.AGY_ADC_AUTH = "";
      loginHint = `env -u AGY_ADC_AUTH -u GOOGLE_APPLICATION_CREDENTIALS HOME=${shellQuote(targetHome)} AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 agy login`;
      extraRestartRequired = true;
    }

    const nextEntry: Record<string, unknown> = {
      ...(input.extendsProvider === "better-paseo-antigravity"
        ? {}
        : { extends: input.extendsProvider }),
      label: input.label,
      enabled: input.enabled ?? true,
      ...(command ? { command } : {}),
      env,
    };

    providers[input.id] = nextEntry;
    config.agents = { ...agents, providers };
    const { restartRequired } = await writeLocalPaseoConfigAndReload(config, previousRaw);
    const needsRestart = restartRequired || extraRestartRequired;

    return {
      ok: true,
      id: input.id,
      message:
        input.kind === "api_key"
          ? `已保存按量 API 槽位「${input.label}」（密钥仅存本机隔离目录 0600，不进入 Paseo 配置传输或备份）${needsRestart ? "，需重启或重载对应插件生效" : ""}`
          : `已保存隔离账号槽位「${input.label}」${needsRestart ? "（需重启或重载对应插件生效）" : ""}`,
      loginHint,
      restartRequired: needsRestart,
    };
  });
}
