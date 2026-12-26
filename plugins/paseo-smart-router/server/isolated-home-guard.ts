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
  rmdir,
  stat,
} from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  ISOLATED_ACCOUNTS_ROOT_DIR,
  canonicalAccountFamilyDir,
  defaultIsolatedAccountRelativePath,
  type ProviderBaseFamily,
} from "../shared/provider-family";

export const AGY_APP_DATA_DIR_NAME = "antigravity-cli";
export const AGY_SESSION_SETTINGS = JSON.stringify({ useG1Credits: false });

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
  "ANTHROPIC_PROFILE",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_REFRESH_TOKEN",
  "CLAUDE_CODE_OAUTH_SCOPES",
  "CLAUDE_SECURESTORAGE_CONFIG_DIR",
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

/**
 * Unified list of explicit caller API-key, auth-token, cloud-provider, and custom endpoint env
 * overrides across all supported families. Excludes HOME/config-directory overrides (`CODEX_HOME`,
 * `CLAUDE_CONFIG_DIR`, `GEMINI_HOME`, etc.), which remain isolated separately.
 */
export const EXPLICIT_CREDENTIAL_OR_ENDPOINT_ENV_KEYS: ReadonlySet<string> = new Set<string>([
  ...CODEX_STRIP_AUTH_ENV_KEYS,
  ...CLAUDE_STRIP_AUTH_ENV_KEYS.filter((k) => k !== "CLAUDE_SECURESTORAGE_CONFIG_DIR"),
  "AGY_ADC_AUTH",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "CLOUDSDK_CONFIG",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_GEMINI_BASE_URL",
]);

export const RESERVED_PROVIDER_IDS = new Set([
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

export const FORBIDDEN_ISOLATED_DIR_NAMES = new Set([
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

export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

export async function writeFileAtomicExclusive(
  targetPath: string,
  content: string,
  mode = 0o600,
): Promise<void> {
  await mkdir(dirname(targetPath), { recursive: true, mode: 0o700 });
  try {
    const existing = await lstat(targetPath);
    if (existing.isSymbolicLink() || !existing.isFile()) {
      throw new Error(`目标文件「${targetPath}」不安全（符号链接或非普通文件）。`);
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code !== "ENOENT") throw err;
  }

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

export async function isSameInode(pathA: string, pathB: string): Promise<boolean> {
  try {
    const [a, b] = await Promise.all([stat(pathA), stat(pathB)]);
    return a.dev === b.dev && a.ino === b.ino && a.ino !== 0;
  } catch {
    return false;
  }
}

export function expandHomePath(raw: string, homeOverride?: string): string {
  const home = resolve(homeOverride ?? homedir());
  const trimmed = raw.trim();
  if (trimmed === "~") return home;
  if (trimmed.startsWith("~/")) return resolve(home, trimmed.slice(2));
  return resolve(trimmed);
}

export function redactHostHomePrefix(
  pathValue: string | null,
  homeOverride?: string,
): string | null {
  if (!pathValue) return null;
  const home = resolve(homeOverride ?? homedir()).replace(/[\\/]+$/u, "");
  if (pathValue === home) return "~";
  if (pathValue.startsWith(`${home}/`) || pathValue.startsWith(`${home}\\`)) {
    return `~${pathValue.slice(home.length)}`;
  }
  return pathValue;
}

export function extractUrlHost(raw: string | undefined): string | null {
  if (!raw?.trim()) return null;
  try {
    return new URL(raw.trim()).host || null;
  } catch {
    return null;
  }
}

export function normalizeHttpBaseUrl(raw: string): string {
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
  return trimmed;
}

export function normalizeOpenAIBaseUrl(raw: string): string {
  const validated = normalizeHttpBaseUrl(raw);
  const noTrailing = validated.replace(/\/+$/u, "");
  return noTrailing.endsWith("/v1") ? noTrailing : `${noTrailing}/v1`;
}

export async function fileExists(targetPath: string): Promise<boolean> {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
}

export type RegularFileReadResult =
  | { kind: "ok"; content: string }
  | { kind: "missing" }
  | { kind: "unsafe_symlink" }
  | { kind: "unreadable" };

export async function readRegularNonSymlinkFileDetailed(
  filePath: string,
): Promise<RegularFileReadResult> {
  try {
    const st = await lstat(filePath);
    if (st.isSymbolicLink() || !st.isFile()) {
      return { kind: "unsafe_symlink" };
    }
    const content = await readFile(filePath, "utf8");
    return { kind: "ok", content };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT") return { kind: "missing" };
    return { kind: "unreadable" };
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

export async function ensurePrivateDirNoSymlink(
  targetDir: string,
  homeRoot: string,
): Promise<{ createdDirs: string[] }> {
  const home = resolve(homeRoot);
  const abs = resolve(targetDir);
  const rel = relative(home, abs);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error("隔离目录必须位于当前用户主目录下。");
  }
  const segments = rel.split(sep).filter(Boolean);
  let cur = home;
  const uid = typeof process.getuid === "function" ? process.getuid() : null;
  const createdDirs: string[] = [];
  try {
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
        try {
          await mkdir(cur, { mode: 0o700 });
          createdDirs.push(cur);
        } catch (mkdirErr) {
          const mkdirCode = (mkdirErr as NodeJS.ErrnoException | null)?.code;
          if (mkdirCode !== "EEXIST") throw mkdirErr;
        }
        await chmod(cur, 0o700).catch(() => {});
        const st = await lstat(cur);
        if (st.isSymbolicLink() || !st.isDirectory()) {
          throw new Error(`目标目录「${cur}」创建后校验失败。`);
        }
        if (uid !== null && st.uid !== uid) {
          throw new Error(`目标目录「${cur}」不属于当前用户。`);
        }
      }
    }
    await chmod(abs, 0o700).catch(() => {});
    return { createdDirs };
  } catch (err) {
    for (const dir of [...createdDirs].reverse()) {
      await rmdir(dir).catch(() => {});
    }
    throw err;
  }
}

export async function resolveConfinedIsolatedDir(
  rawInput: string | undefined,
  family: ProviderBaseFamily | string,
  slotId: string,
  options?: string | { homeOverride?: string; reattachExistingDir?: boolean },
): Promise<string> {
  const homeOverride = typeof options === "string" ? options : options?.homeOverride;
  const reattachExistingDir =
    typeof options === "object" && options?.reattachExistingDir === true;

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
  const topAbs = join(home, topSegment);
  for (const forbidden of FORBIDDEN_ISOLATED_DIR_NAMES) {
    if (await isSameInode(topAbs, join(home, forbidden))) {
      throw new Error(`不允许复用保留目录「~/${forbidden}」，请使用独立的隔离目录名称。`);
    }
  }

  // Confine opt-in re-attachment strictly to managed `~/${ISOLATED_ACCOUNTS_ROOT_DIR}/${familyDir}/<slot>`
  // so arbitrary non-empty private directories under `$HOME` can never be attached.
  if (reattachExistingDir) {
    const familyDir = canonicalAccountFamilyDir(family);
    const managedFamilyRoot = resolve(home, ISOLATED_ACCOUNTS_ROOT_DIR, familyDir);
    const relToFamily = relative(managedFamilyRoot, resolved);
    if (!relToFamily || relToFamily.startsWith("..") || isAbsolute(relToFamily)) {
      throw new Error(
        `重新挂载仅支持 ~/${ISOLATED_ACCOUNTS_ROOT_DIR}/${familyDir}/ 下的已有隔离目录。`,
      );
    }
  }

  const uid = typeof process.getuid === "function" ? process.getuid() : null;
  let current = home;
  let deepestExisting = home;
  let targetExists = false;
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
        throw new Error(
          `已存在目录「${current}」权限过于宽松（需为 0700），请更换目录或先收紧权限。`,
        );
      }
      deepestExisting = current;
      if (isFinal) {
        targetExists = true;
        if (!reattachExistingDir) {
          const items = await readdir(current);
          if (items.length > 0) {
            throw new Error(
              `隔离目录「${resolved}」已存在且非空，请换一个新的目录（或显式启用重新挂载）避免覆盖现有凭据。`,
            );
          }
        }
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code !== "ENOENT") {
        throw err;
      }
      if (reattachExistingDir) {
        throw new Error(`未找到待重新挂载的已有目录「${resolved}」。`);
      }
      break;
    }
  }

  if (reattachExistingDir && !targetExists) {
    throw new Error(`未找到待重新挂载的已有目录「${resolved}」。`);
  }

  const realHome = await realpath(home).catch(() => home);
  const realAncestor = await realpath(deepestExisting).catch(() => deepestExisting);
  const realRel = relative(realHome, realAncestor);
  if (realRel.startsWith("..") || isAbsolute(realRel)) {
    throw new Error("隔离目录真实路径越出用户主目录边界。");
  }

  return resolved;
}

export function extractAntigravityIsolatedHome(
  command: unknown,
  env: Record<string, unknown>,
  homeOverride?: string,
): string | null {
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
      const expanded = expandHomePath(lastGeminiDir, home);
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
    const candidate = expandHomePath(env.HOME, home);
    if (normalizePathKey(candidate) === homeKey) return null;
    const rel = relative(home, candidate);
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) return null;
    return candidate;
  }
  return null;
}

export function resolveMergedProviderEnv(
  providersObj: Record<string, unknown>,
  entryId: string,
  visited = new Set<string>(),
): Record<string, unknown> {
  if (visited.has(entryId)) return {};
  visited.add(entryId);
  const rawEntry = providersObj[entryId];
  if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) return {};
  const entry = rawEntry as Record<string, unknown>;
  const parentId =
    typeof entry.extends === "string" && entry.extends.trim() ? entry.extends.trim() : null;
  const parentEnv = parentId ? resolveMergedProviderEnv(providersObj, parentId, visited) : {};
  const ownEnv =
    entry.env && typeof entry.env === "object" && !Array.isArray(entry.env)
      ? (entry.env as Record<string, unknown>)
      : {};
  return { ...parentEnv, ...ownEnv };
}

export function extractAllProviderIsolatedHomes(
  entry: Record<string, unknown>,
  mergedEnv: Record<string, unknown>,
  homeOverride?: string,
): string[] {
  const candidates: string[] = [];
  for (const key of ["CODEX_HOME", "CLAUDE_CONFIG_DIR", "GEMINI_HOME", "ANTIGRAVITY_HOME"]) {
    const val = mergedEnv[key];
    if (typeof val === "string" && val.trim()) {
      candidates.push(expandHomePath(val, homeOverride));
    }
  }
  const agy = extractAntigravityIsolatedHome(entry.command, mergedEnv, homeOverride);
  if (agy) candidates.push(agy);
  return candidates;
}

export async function assertIsolatedDirUniqueAcrossProviders(
  providers: Record<string, unknown>,
  candidateDir: string,
  options?: { ignoreProviderId?: string; homeOverride?: string },
): Promise<void> {
  const candidateKey = await resolveCanonicalPathKey(candidateDir);
  for (const [existingId, rawEntry] of Object.entries(providers)) {
    if (options?.ignoreProviderId && existingId === options.ignoreProviderId) continue;
    if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) continue;
    const entry = rawEntry as Record<string, unknown>;
    const mergedEnv = resolveMergedProviderEnv(providers, existingId);
    const existingDirs = extractAllProviderIsolatedHomes(entry, mergedEnv, options?.homeOverride);
    for (const existingDir of existingDirs) {
      const existingKey = await resolveCanonicalPathKey(existingDir);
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
}
