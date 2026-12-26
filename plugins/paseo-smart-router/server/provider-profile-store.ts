import { lstat, readdir, readFile, rm, rmdir, symlink } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { execCommand } from "@getpaseo/plugin/server";
import {
  ISOLATED_ACCOUNTS_ROOT_DIR,
  canonicalAccountFamilyDir,
  deriveAccountLifecycleState,
  inferBaseFamilyFromId,
  isFamilyDisabled,
  type AccountLifecycleState,
  type ProviderBaseFamily,
  type ProviderRuntimeMeta,
  type RetainedAccountDir,
} from "../shared/provider-family";
import {
  manageProviderProfileInputSchema,
  type ManageProviderProfileInput,
} from "../shared/rpc";
import {
  inspectAntigravityIsolatedHome,
  inspectClaudeIsolatedHome,
  inspectCodexIsolatedHome,
  inspectDefaultHomeApiKey,
} from "./engine-profile-probes";
import {
  AGY_APP_DATA_DIR_NAME,
  AGY_SESSION_SETTINGS,
  RESERVED_PROVIDER_IDS,
  assertIsolatedDirUniqueAcrossProviders,
  buildToolEnv,
  ensurePrivateDirNoSymlink,
  expandHomePath,
  extractAntigravityIsolatedHome,
  extractUrlHost,
  fileExists,
  normalizeHttpBaseUrl,
  normalizeOpenAIBaseUrl,
  readRegularNonSymlinkFileDetailed,
  redactHostHomePrefix,
  resolveConfinedIsolatedDir,
  resolveMergedProviderEnv,
  shellQuote,
  verifyExistingPrivateDirNoSymlink,
  writeFileAtomicExclusive,
} from "./isolated-home-guard";
import { OMP_DATABASE, ompDatabasePath } from "./omp-auth";
import { resolvePaseoHome } from "./paths";

let configWriteTail: Promise<void> = Promise.resolve();

async function withConfigWriteLock<T>(work: () => Promise<T>): Promise<T> {
  const result = configWriteTail.then(work);
  configWriteTail = result.then(
    () => {},
    () => {},
  );
  return result;
}

const FAMILY_API_KEY_ENV_ALLOWLIST: Readonly<
  Partial<Record<ProviderBaseFamily, readonly string[]>>
> = {
  codex: ["OPENAI_API_KEY", "CODEX_API_KEY"],
  claude: ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"],
  "better-paseo-antigravity": ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
};

const FAMILY_LEGACY_CREDENTIAL_ENV_KEYS: Readonly<
  Partial<Record<ProviderBaseFamily, readonly string[]>>
> = {
  codex: ["OPENAI_API_KEY", "CODEX_API_KEY", "OPENAI_ACCESS_TOKEN", "CODEX_ACCESS_TOKEN"],
  claude: ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"],
};

const FAMILY_BASE_URL_ENV_KEY: Readonly<Partial<Record<ProviderBaseFamily, string>>> = {
  codex: "OPENAI_BASE_URL",
  claude: "ANTHROPIC_BASE_URL",
};

function hasNonEmptyEnvValue(env: Record<string, unknown> | undefined, key: string): boolean {
  if (!env) return false;
  const v = env[key];
  return typeof v === "string" && v.trim().length > 0;
}

function resolveProviderBaseFamilyInConfig(
  providers: Record<string, unknown>,
  id: string,
): ProviderBaseFamily {
  const visited = new Set<string>();
  let currentId: string | null = id;
  while (currentId && !visited.has(currentId)) {
    visited.add(currentId);
    const rawEntry: unknown = providers[currentId];
    const entry: Record<string, unknown> | null =
      rawEntry && typeof rawEntry === "object" && !Array.isArray(rawEntry)
        ? (rawEntry as Record<string, unknown>)
        : null;
    const extendsProvider: string | null =
      typeof entry?.extends === "string" && entry.extends.trim() ? entry.extends.trim() : null;
    const direct = inferBaseFamilyFromId(currentId, extendsProvider);
    if (direct !== "other") return direct;
    currentId = extendsProvider;
  }
  return "other";
}

function detectApiKeyEnv(
  env: Record<string, unknown> | undefined,
  baseFamily?: ProviderBaseFamily,
): boolean {
  if (!env) return false;
  const allowlist = baseFamily ? FAMILY_API_KEY_ENV_ALLOWLIST[baseFamily] : undefined;
  if (allowlist) {
    return allowlist.some((key) => hasNonEmptyEnvValue(env, key));
  }
  if (baseFamily === "omp" || baseFamily === "pi") {
    return false;
  }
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

function readLegacyFamilyBaseUrl(
  env: Record<string, unknown> | undefined,
  baseFamily: ProviderBaseFamily,
): string | undefined {
  if (!env) return undefined;
  const key = FAMILY_BASE_URL_ENV_KEY[baseFamily];
  if (key) {
    const val = env[key];
    return typeof val === "string" && val.trim() ? val.trim() : undefined;
  }
  if (baseFamily === "other") {
    const openai = typeof env.OPENAI_BASE_URL === "string" && env.OPENAI_BASE_URL.trim()
      ? env.OPENAI_BASE_URL.trim()
      : undefined;
    if (openai) return openai;
    return typeof env.ANTHROPIC_BASE_URL === "string" && env.ANTHROPIC_BASE_URL.trim()
      ? env.ANTHROPIC_BASE_URL.trim()
      : undefined;
  }
  return undefined;
}

function assertNoParentCredentialEnvConflict(
  providers: Record<string, unknown>,
  extendsProvider: string | null,
  baseFamily: ProviderBaseFamily,
  options?: { checkBaseUrl?: boolean },
): void {
  if (!extendsProvider) return;
  const parentEnv = resolveMergedProviderEnv(providers, extendsProvider);
  const credKeys = FAMILY_LEGACY_CREDENTIAL_ENV_KEYS[baseFamily] ?? [];
  const conflictingCred = credKeys.find((key) => hasNonEmptyEnvValue(parentEnv, key));
  if (conflictingCred) {
    throw new Error(
      `该槽位从父配置「${extendsProvider}」继承了凭据环境变量 ${conflictingCred}，无法安全隔离凭据，请先清理父配置中的环境变量。`,
    );
  }
  if (options?.checkBaseUrl) {
    const baseUrlKey = FAMILY_BASE_URL_ENV_KEY[baseFamily];
    if (baseUrlKey && hasNonEmptyEnvValue(parentEnv, baseUrlKey)) {
      throw new Error(
        `该槽位从父配置「${extendsProvider}」继承了端点环境变量 ${baseUrlKey}，无法安全覆盖端点，请先清理父配置中的环境变量。`,
      );
    }
  }
}

function stripLegacyFamilyEnvFromEntry(
  entry: Record<string, unknown>,
  baseFamily: ProviderBaseFamily,
): void {
  const rawEnv = entry.env;
  if (!rawEnv || typeof rawEnv !== "object" || Array.isArray(rawEnv)) return;
  const nextEnv = { ...(rawEnv as Record<string, unknown>) };
  let changed = false;
  for (const key of FAMILY_LEGACY_CREDENTIAL_ENV_KEYS[baseFamily] ?? []) {
    if (Object.hasOwn(nextEnv, key)) {
      delete nextEnv[key];
      changed = true;
    }
  }
  const baseUrlKey = FAMILY_BASE_URL_ENV_KEY[baseFamily];
  if (baseUrlKey && Object.hasOwn(nextEnv, baseUrlKey)) {
    delete nextEnv[baseUrlKey];
    changed = true;
  }
  if (changed) {
    entry.env = nextEnv;
  }
}

export interface HostProviderMetaResult {
  meta: ProviderRuntimeMeta[];
  readError: boolean;
}

export interface ReadHostProviderMetaOptions {
  paseoHome?: string;
  homeOverride?: string;
  platform?: NodeJS.Platform;
  disabledFamilies?: ReadonlySet<ProviderBaseFamily> | readonly ProviderBaseFamily[];
}

export async function readHostProviderMetaResult(
  options?: ReadHostProviderMetaOptions,
): Promise<HostProviderMetaResult> {
  const configPath = join(options?.paseoHome ?? resolvePaseoHome(), "config.json");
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

  const result: ProviderRuntimeMeta[] = [];
  for (const [id, rawEntry] of Object.entries(providersObj)) {
    if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) continue;
    const entry = rawEntry as Record<string, unknown>;
    const extendsProvider =
      typeof entry.extends === "string" && entry.extends.trim() ? entry.extends.trim() : null;
    const env = resolveMergedProviderEnv(providersObj, id);
    const baseFamily = resolveProviderBaseFamilyInConfig(providersObj, id);
    let hasApiKeyEnv = detectApiKeyEnv(env, baseFamily);
    let baseUrlHost = extractUrlHost(readLegacyFamilyBaseUrl(env, baseFamily));
    let agyIsolatedHome: string | null = null;
    let isolatedHomePath: string | null = null;
    if (baseFamily === "codex") {
      if (typeof env.CODEX_HOME === "string" && env.CODEX_HOME.trim()) {
        isolatedHomePath = expandHomePath(env.CODEX_HOME, options?.homeOverride);
      }
    } else if (baseFamily === "claude") {
      if (typeof env.CLAUDE_CONFIG_DIR === "string" && env.CLAUDE_CONFIG_DIR.trim()) {
        isolatedHomePath = expandHomePath(env.CLAUDE_CONFIG_DIR, options?.homeOverride);
      }
    } else if (baseFamily === "better-paseo-antigravity") {
      agyIsolatedHome = extractAntigravityIsolatedHome(entry.command, env, options?.homeOverride);
      isolatedHomePath = agyIsolatedHome;
    }
    const isCustomProfile = Boolean(extendsProvider) || !RESERVED_PROVIDER_IDS.has(id);
    const label =
      typeof entry.label === "string" && entry.label.trim() ? entry.label.trim() : id;

    let authStatus: ProviderRuntimeMeta["authStatus"] = "unknown";
    if (baseFamily === "codex" && isolatedHomePath) {
      const inspected = await inspectCodexIsolatedHome(isolatedHomePath, {
        homeOverride: options?.homeOverride,
      });
      if (inspected.hasApiKey) hasApiKeyEnv = true;
      if (!baseUrlHost && inspected.baseUrlHost) baseUrlHost = inspected.baseUrlHost;
      authStatus = inspected.unsafePath
        ? "unauthenticated"
        : hasApiKeyEnv
          ? "authenticated"
          : inspected.authStatus;
    } else if (baseFamily === "claude" && isolatedHomePath) {
      const inspected = await inspectClaudeIsolatedHome(isolatedHomePath, {
        platform: options?.platform,
        homeOverride: options?.homeOverride,
      });
      if (inspected.hasApiKey) hasApiKeyEnv = true;
      if (!baseUrlHost && inspected.baseUrlHost) baseUrlHost = inspected.baseUrlHost;
      authStatus = inspected.unsafePath
        ? "unauthenticated"
        : hasApiKeyEnv
          ? "authenticated"
          : inspected.authStatus;
    } else if (!isolatedHomePath && (baseFamily === "codex" || baseFamily === "claude")) {
      if (hasApiKeyEnv) {
        authStatus = "authenticated";
      } else {
        const inspected = await inspectDefaultHomeApiKey(baseFamily, {
          homeOverride: options?.homeOverride,
        });
        if (inspected.isApiKey) {
          hasApiKeyEnv = true;
          authStatus = inspected.hasCredentials ? "authenticated" : "unauthenticated";
        }
      }
    } else if (hasApiKeyEnv) {
      authStatus = "authenticated";
    } else if (baseFamily === "better-paseo-antigravity" && isCustomProfile) {
      if (agyIsolatedHome) {
        const inspected = await inspectAntigravityIsolatedHome(
          agyIsolatedHome,
          options?.homeOverride,
        );
        authStatus = inspected.authStatus;
      } else {
        authStatus = "unauthenticated";
      }
    }

    result.push({
      ...(id === "omp" ? { [OMP_DATABASE]: ompDatabasePath(env, entry.command) } : {}),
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
      familyDisabledOnHost: isFamilyDisabled(baseFamily, options?.disabledFamilies),
    });
  }

  return { meta: result, readError: false };
}

export async function readHostProviderMeta(
  options?: ReadHostProviderMetaOptions,
): Promise<ProviderRuntimeMeta[]> {
  const res = await readHostProviderMetaResult(options);
  return res.meta;
}

const RETAINED_FAMILIES: readonly {
  family: "codex" | "claude" | "better-paseo-antigravity";
  idPrefix: string;
}[] = [
  { family: "codex", idPrefix: "codex-" },
  { family: "claude", idPrefix: "claude-" },
  { family: "better-paseo-antigravity", idPrefix: "better-paseo-antigravity-" },
];

export async function discoverRetainedAccountDirs(options?: {
  paseoHome?: string;
  homeOverride?: string;
  platform?: NodeJS.Platform;
  disabledFamilies?: ReadonlySet<ProviderBaseFamily> | readonly ProviderBaseFamily[];
}): Promise<RetainedAccountDir[]> {
  const home = resolve(options?.homeOverride ?? homedir());
  const configPath = join(options?.paseoHome ?? resolvePaseoHome(), "config.json");
  let providersObj: Record<string, unknown> = {};
  try {
    const raw = await readFile(configPath, "utf8");
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, "")) as {
      agents?: { providers?: Record<string, unknown> };
    };
    if (parsed.agents?.providers && typeof parsed.agents.providers === "object") {
      providersObj = parsed.agents.providers;
    }
  } catch {
  }

  const retained: RetainedAccountDir[] = [];
  for (const { family, idPrefix } of RETAINED_FAMILIES) {
    if (isFamilyDisabled(family, options?.disabledFamilies)) continue;
    const familyDir = join(home, ISOLATED_ACCOUNTS_ROOT_DIR, canonicalAccountFamilyDir(family));
    let entries: string[];
    try {
      const st = await lstat(familyDir);
      if (st.isSymbolicLink() || !st.isDirectory()) continue;
      entries = await readdir(familyDir);
    } catch {
      continue;
    }

    for (const slug of entries.sort()) {
      if (slug.length > 64 || !/^[a-z0-9][a-z0-9._-]*$/i.test(slug)) continue;
      const absDir = join(familyDir, slug);
      if (!(await verifyExistingPrivateDirNoSymlink(absDir, home))) continue;
      try {
        await assertIsolatedDirUniqueAcrossProviders(providersObj, absDir, {
          homeOverride: home,
        });
      } catch {
        continue;
      }

      let hasCredentials = false;
      let detectedKind: RetainedAccountDir["detectedKind"] = "unknown";
      if (family === "codex") {
        const inspected = await inspectCodexIsolatedHome(absDir, { homeOverride: home });
        if (inspected.unsafePath) continue;
        hasCredentials = inspected.authStatus === "authenticated";
        detectedKind = inspected.hasApiKey
          ? "api_key"
          : hasCredentials
            ? "subscription_isolated"
            : "unknown";
      } else if (family === "claude") {
        const inspected = await inspectClaudeIsolatedHome(absDir, {
          platform: options?.platform,
          homeOverride: home,
        });
        if (inspected.unsafePath) continue;
        hasCredentials =
          inspected.authStatus === "authenticated" || inspected.hasCredentialsFile === true;
        detectedKind = inspected.hasApiKey
          ? "api_key"
          : hasCredentials || inspected.authStatus === "unknown"
            ? "subscription_isolated"
            : "unknown";
      } else {
        const inspected = await inspectAntigravityIsolatedHome(absDir, home);
        if (inspected.unsafePath) continue;
        hasCredentials = inspected.hasIsolatedCredentials;
        detectedKind = "subscription_isolated";
      }

      const normalizedSlug = slug
        .toLowerCase()
        .replace(/[^a-z0-9-]+/g, "-")
        .replace(/^-+|-+$/g, "");
      if (!normalizedSlug) continue;
      const suggestedId = `${idPrefix}${normalizedSlug}`.slice(0, 64);

      retained.push({
        family,
        slug,
        suggestedId,
        redactedPath: redactHostHomePrefix(absDir, home) ?? absDir,
        hasCredentials,
        detectedKind,
        lifecycleState: "deleted_dir_retained",
      });
    }
  }
  return retained;
}

function parseTomlTableHeader(trimmed: string): string[] | null {
  const isArrayTable = trimmed.startsWith("[[");
  let pos = isArrayTable ? 2 : 1;
  const segments: string[] = [];

  const skipWs = () => {
    while (pos < trimmed.length && (trimmed[pos] === " " || trimmed[pos] === "\t")) pos += 1;
  };

  while (true) {
    skipWs();
    if (pos >= trimmed.length) return null;
    const ch = trimmed[pos]!;
    if (ch === '"') {
      pos += 1;
      let val = "";
      let closed = false;
      while (pos < trimmed.length) {
        const c = trimmed[pos]!;
        if (c === "\\") {
          if (pos + 1 >= trimmed.length) return null;
          val += trimmed[pos + 1]!;
          pos += 2;
          continue;
        }
        if (c === '"') {
          pos += 1;
          closed = true;
          break;
        }
        val += c;
        pos += 1;
      }
      if (!closed) return null;
      segments.push(val);
    } else if (ch === "'") {
      pos += 1;
      const end = trimmed.indexOf("'", pos);
      if (end === -1) return null;
      segments.push(trimmed.slice(pos, end));
      pos = end + 1;
    } else {
      const start = pos;
      while (pos < trimmed.length && /[A-Za-z0-9_-]/.test(trimmed[pos]!)) pos += 1;
      if (pos === start) return null;
      segments.push(trimmed.slice(start, pos));
    }

    skipWs();
    if (trimmed[pos] === ".") {
      pos += 1;
      continue;
    }
    break;
  }

  if (segments.length === 0) return null;
  if (isArrayTable) {
    if (trimmed.slice(pos, pos + 2) !== "]]") return null;
    pos += 2;
  } else {
    if (trimmed[pos] !== "]") return null;
    pos += 1;
  }
  skipWs();
  if (pos < trimmed.length && trimmed[pos] !== "#") return null;
  return segments;
}

function advanceTomlLineState(
  line: string,
  state: { multilineDelim: '"""' | "'''" | null; bracketDepth: number },
): void {
  let pos = 0;
  let singleQuote: '"' | "'" | null = null;
  while (pos < line.length) {
    if (state.multilineDelim) {
      if (state.multilineDelim === '"""' && line[pos] === "\\") {
        pos += 2;
        continue;
      }
      if (line.startsWith(state.multilineDelim, pos)) {
        pos += 3;
        state.multilineDelim = null;
        continue;
      }
      pos += 1;
      continue;
    }

    if (singleQuote) {
      if (singleQuote === '"' && line[pos] === "\\") {
        pos += 2;
        continue;
      }
      if (line[pos] === singleQuote) {
        singleQuote = null;
      }
      pos += 1;
      continue;
    }

    const ch = line[pos]!;
    if (ch === "#") break;
    if (line.startsWith('"""', pos)) {
      state.multilineDelim = '"""';
      pos += 3;
      continue;
    }
    if (line.startsWith("'''", pos)) {
      state.multilineDelim = "'''";
      pos += 3;
      continue;
    }
    if (ch === '"' || ch === "'") {
      singleQuote = ch;
      pos += 1;
      continue;
    }
    if (ch === "[") {
      state.bracketDepth += 1;
    } else if (ch === "]") {
      state.bracketDepth -= 1;
      if (state.bracketDepth < 0) {
        throw new Error("现有 config.toml 包含未匹配的方括号，已中止编辑以避免覆盖其他配置。");
      }
    }
    pos += 1;
  }
  if (singleQuote) {
    throw new Error("现有 config.toml 包含未闭合的字符串，已中止编辑以避免覆盖其他配置。");
  }
}

function validateTomlKeyValueLine(trimmed: string): boolean {
  let pos = 0;
  const skipWs = () => {
    while (pos < trimmed.length && (trimmed[pos] === " " || trimmed[pos] === "\t")) pos += 1;
  };
  let segCount = 0;
  while (true) {
    skipWs();
    if (pos >= trimmed.length) return false;
    const ch = trimmed[pos]!;
    if (ch === '"') {
      pos += 1;
      let closed = false;
      while (pos < trimmed.length) {
        const c = trimmed[pos]!;
        if (c === "\\") {
          if (pos + 1 >= trimmed.length) return false;
          pos += 2;
          continue;
        }
        if (c === '"') {
          pos += 1;
          closed = true;
          break;
        }
        pos += 1;
      }
      if (!closed) return false;
      segCount += 1;
    } else if (ch === "'") {
      pos += 1;
      const end = trimmed.indexOf("'", pos);
      if (end === -1) return false;
      pos = end + 1;
      segCount += 1;
    } else {
      const start = pos;
      while (pos < trimmed.length && /[A-Za-z0-9_-]/.test(trimmed[pos]!)) pos += 1;
      if (pos === start) return false;
      segCount += 1;
    }
    skipWs();
    if (trimmed[pos] === ".") {
      pos += 1;
      continue;
    }
    break;
  }
  if (segCount === 0 || trimmed[pos] !== "=") return false;
  pos += 1;
  skipWs();
  if (pos >= trimmed.length || trimmed[pos] === "#") return false;
  return true;
}

/**
 * Section-aware field patcher for Codex `config.toml` used during safe edits. Preserves all
 * unrelated top-level keys, comments, and `[sections]` (including quoted headers such as
 * `[projects."/path"]`, `[profiles.*]`, and `[mcp_servers.*]`) while updating/removing only
 * top-level `model_provider` and `[model_providers.custom]`.
 * Rejects malformed headers, key-value lines, or unclosed strings/arrays so corrupt TOML files are never overwritten.
 */
export function patchCodexConfigToml(existingToml: string, rawBaseUrl: string): string {
  const normalizedBaseUrl = rawBaseUrl.trim() ? normalizeOpenAIBaseUrl(rawBaseUrl) : "";
  const lines = existingToml.replace(/\r\n/g, "\n").split("\n");

  interface TomlBlock {
    header: string | null;
    segments: string[] | null;
    lines: Array<{ text: string; topLevelReady: boolean }>;
  }
  const blocks: TomlBlock[] = [{ header: null, segments: null, lines: [] }];
  const scanState: { multilineDelim: '"""' | "'''" | null; bracketDepth: number } = {
    multilineDelim: null,
    bracketDepth: 0,
  };

  for (const line of lines) {
    const trimmed = line.trim();
    const atTopLevel = scanState.multilineDelim === null && scanState.bracketDepth === 0;
    if (atTopLevel && trimmed.startsWith("[") && !trimmed.startsWith("#")) {
      const segments = parseTomlTableHeader(trimmed);
      if (!segments) {
        throw new Error("现有 config.toml 包含无法安全解析的节标题，已中止编辑以避免覆盖其他配置。");
      }
      blocks.push({ header: line, segments, lines: [] });
      continue;
    }
    if (atTopLevel && trimmed.length > 0 && !trimmed.startsWith("#")) {
      if (!validateTomlKeyValueLine(trimmed)) {
        throw new Error("现有 config.toml 包含语法损坏的配置行，已中止编辑以避免覆盖其他配置。");
      }
    }
    blocks[blocks.length - 1]!.lines.push({ text: line, topLevelReady: atTopLevel });
    advanceTomlLineState(line, scanState);
  }

  if (scanState.multilineDelim !== null || scanState.bracketDepth !== 0) {
    throw new Error("现有 config.toml 存在未闭合的多行字符串或数组，已中止编辑以避免覆盖其他配置。");
  }

  // Update top-level preamble: preserve everything except managed `model_provider` line.
  const top = blocks[0]!;
  let replacedModelProvider = false;
  const nextTopLines: Array<{ text: string; topLevelReady: boolean }> = [];
  for (const entry of top.lines) {
    const mpMatch = entry.topLevelReady ? /^(\s*)model_provider\s*=\s*(.+)$/.exec(entry.text) : null;
    if (mpMatch) {
      if (normalizedBaseUrl) {
        if (!replacedModelProvider) {
          nextTopLines.push({ text: 'model_provider = "custom"', topLevelReady: true });
          replacedModelProvider = true;
        }
      } else {
        // When reverting custom base URL to official default, remove `model_provider = "custom"`;
        // keep any other user-configured provider intact.
        const val = mpMatch[2]!.replace(/\s+#.*$/, "").trim();
        if (val !== '"custom"' && val !== "'custom'") {
          nextTopLines.push(entry);
        }
      }
      continue;
    }
    nextTopLines.push(entry);
  }
  if (normalizedBaseUrl && !replacedModelProvider) {
    while (nextTopLines.length > 0 && nextTopLines[nextTopLines.length - 1]!.text.trim() === "") {
      nextTopLines.pop();
    }
    nextTopLines.push({ text: 'model_provider = "custom"', topLevelReady: true });
  }
  top.lines = nextTopLines;

  const isManagedCustomProvider = (segments: string[] | null): boolean =>
    segments !== null &&
    segments.length >= 2 &&
    segments[0] === "model_providers" &&
    segments[1] === "custom";

  // Drop existing `[model_providers.custom]` (and any subtables) while keeping every other section verbatim.
  const keptBlocks = blocks.filter((b) => !isManagedCustomProvider(b.segments));
  if (normalizedBaseUrl) {
    keptBlocks.push({
      header: "[model_providers.custom]",
      segments: ["model_providers", "custom"],
      lines: [
        { text: 'name = "Custom OpenAI-Compatible API"', topLevelReady: true },
        { text: `base_url = ${JSON.stringify(normalizedBaseUrl)}`, topLevelReady: true },
        { text: 'wire_api = "responses"', topLevelReady: true },
        { text: "requires_openai_auth = true", topLevelReady: true },
      ],
    });
  }

  const rendered: string[] = [];
  for (let i = 0; i < keptBlocks.length; i += 1) {
    const block = keptBlocks[i]!;
    if (block.header !== null) {
      if (rendered.length > 0 && rendered[rendered.length - 1]!.trim() !== "") {
        rendered.push("");
      }
      rendered.push(block.header);
    }
    for (const entry of block.lines) rendered.push(entry.text);
  }
  while (rendered.length > 0 && rendered[rendered.length - 1]!.trim() === "") {
    rendered.pop();
  }
  return `${rendered.join("\n")}\n`;
}

interface PreparedIsolatedArtifacts {
  createdDirs: string[];
  createdFiles: string[];
}

async function cleanupPreparedIsolatedArtifacts(artifacts: PreparedIsolatedArtifacts): Promise<void> {
  for (const filePath of [...artifacts.createdFiles].reverse()) {
    await rm(filePath, { force: true }).catch(() => {});
  }
  // Remove created directories innermost-to-outermost with non-recursive rmdir so concurrent
  // sibling files or slots under a shared parent directory are never deleted.
  for (const dirPath of [...artifacts.createdDirs].reverse()) {
    await rmdir(dirPath).catch(() => {});
  }
}

async function prepareIsolatedCodexHome(
  targetDir: string,
  homeRoot: string,
  options?: {
    apiKey?: string;
    baseUrl?: string;
    reattach?: boolean;
    preserveExistingConfig?: boolean;
    onBeforeWrite?: (filePath: string) => void;
  },
): Promise<PreparedIsolatedArtifacts> {
  const artifacts: PreparedIsolatedArtifacts = { createdDirs: [], createdFiles: [] };
  const normalizedBaseUrl =
    options?.baseUrl !== undefined && options.baseUrl.trim()
      ? normalizeOpenAIBaseUrl(options.baseUrl)
      : undefined;

  try {
    if (!options?.reattach) {
      const { createdDirs } = await ensurePrivateDirNoSymlink(targetDir, homeRoot);
      artifacts.createdDirs.push(...createdDirs);
      const defaultCodexHome = join(homeRoot, ".codex");
      for (const name of ["AGENTS.md", "agents", "skills", "plugins", "rules"]) {
        const src = join(defaultCodexHome, name);
        const dst = join(targetDir, name);
        if ((await fileExists(src)) && !(await fileExists(dst))) {
          try {
            await lstat(dst);
          } catch {
            try {
              await symlink(src, dst);
              artifacts.createdFiles.push(dst);
            } catch {
            }
          }
        }
      }
    }

    // On re-attach without explicit credential writes, leave existing files/dir completely untouched.
    if (options?.reattach && !options.apiKey && options.baseUrl === undefined) {
      return artifacts;
    }

    // Validate and prepare both config.toml and auth.json before writing either file so a
    // validation failure in one never leaves partial writes in the other.
    let pendingConfigToml: { path: string; content: string; created: boolean } | null = null;
    const configTomlPath = join(targetDir, "config.toml");
    if (!options?.reattach || options.baseUrl !== undefined) {
      if (options?.preserveExistingConfig) {
        const prev = await readRegularNonSymlinkFileDetailed(configTomlPath);
        if (prev.kind === "unsafe_symlink") {
          throw new Error("目标 config.toml 为不安全符号链接，拒绝写入。");
        }
        if (prev.kind === "unreadable") {
          throw new Error("现有 config.toml 不可读，已中止编辑以避免覆盖或丢失原有配置。");
        }
        const existingContent =
          prev.kind === "ok"
            ? prev.content
            : "project_doc_max_bytes = 65536\ncheck_for_update_on_startup = false\n";
        const patched = patchCodexConfigToml(existingContent, normalizedBaseUrl ?? "");
        pendingConfigToml = {
          path: configTomlPath,
          content: patched,
          created: prev.kind === "missing",
        };
      } else {
        const lines = [
          "project_doc_max_bytes = 65536",
          "check_for_update_on_startup = false",
        ];
        if (normalizedBaseUrl) {
          lines.push(
            'model_provider = "custom"',
            "",
            "[model_providers.custom]",
            'name = "Custom OpenAI-Compatible API"',
            `base_url = ${JSON.stringify(normalizedBaseUrl)}`,
            'wire_api = "responses"',
            "requires_openai_auth = true",
          );
        }
        lines.push("");
        pendingConfigToml = {
          path: configTomlPath,
          content: lines.join("\n"),
          created: true,
        };
      }
    }

    let pendingAuthJson: { path: string; content: string; created: boolean } | null = null;
    if (options?.apiKey) {
      const authPath = join(targetDir, "auth.json");
      let authObj: Record<string, unknown> = {};
      let createdAuth = !options.preserveExistingConfig;
      if (options.preserveExistingConfig) {
        const prev = await readRegularNonSymlinkFileDetailed(authPath);
        if (prev.kind === "unsafe_symlink") {
          throw new Error("目标 auth.json 为不安全符号链接，拒绝写入。");
        }
        if (prev.kind === "unreadable") {
          throw new Error("现有 auth.json 不可读，已中止编辑以避免覆盖或丢失原有凭据。");
        }
        if (prev.kind === "missing") {
          createdAuth = true;
        } else if (prev.kind === "ok") {
          try {
            const parsed = JSON.parse(prev.content);
            if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
              throw new Error("invalid");
            }
            authObj = { ...(parsed as Record<string, unknown>) };
          } catch {
            throw new Error("现有 auth.json 格式损坏，已中止编辑以避免覆盖其他凭据字段。");
          }
        }
      }
      authObj.OPENAI_API_KEY = options.apiKey;
      // Always pin auth_mode="apikey" when writing an API key so leftover subscription fields
      // such as personal_access_token cannot reclassify the slot back to subscription.
      authObj.auth_mode = "apikey";
      pendingAuthJson = {
        path: authPath,
        content: `${JSON.stringify(authObj, null, 2)}\n`,
        created: createdAuth,
      };
    }

    if (pendingConfigToml) {
      options?.onBeforeWrite?.(pendingConfigToml.path);
      await writeFileAtomicExclusive(pendingConfigToml.path, pendingConfigToml.content, 0o600);
      if (pendingConfigToml.created) artifacts.createdFiles.push(pendingConfigToml.path);
    }
    if (pendingAuthJson) {
      options?.onBeforeWrite?.(pendingAuthJson.path);
      await writeFileAtomicExclusive(pendingAuthJson.path, pendingAuthJson.content, 0o600);
      if (pendingAuthJson.created) artifacts.createdFiles.push(pendingAuthJson.path);
    }
    return artifacts;
  } catch (err) {
    if (!options?.reattach) {
      await cleanupPreparedIsolatedArtifacts(artifacts);
    }
    throw err;
  }
}

async function prepareIsolatedClaudeHome(
  targetDir: string,
  homeRoot: string,
  options?: {
    apiKey?: string;
    baseUrl?: string;
    reattach?: boolean;
    preserveExistingSettings?: boolean;
    onBeforeWrite?: (filePath: string) => void;
  },
): Promise<PreparedIsolatedArtifacts> {
  const artifacts: PreparedIsolatedArtifacts = { createdDirs: [], createdFiles: [] };
  const normalizedBaseUrl =
    options?.baseUrl !== undefined && options.baseUrl.trim()
      ? normalizeHttpBaseUrl(options.baseUrl)
      : undefined;

  try {
    if (!options?.reattach) {
      const { createdDirs } = await ensurePrivateDirNoSymlink(targetDir, homeRoot);
      artifacts.createdDirs.push(...createdDirs);
    }
    if (options?.reattach && !options.apiKey) {
      return artifacts;
    }
    if (options?.apiKey) {
      const settingsPath = join(targetDir, "settings.json");
      let rootObj: Record<string, unknown> = {};
      let existingEnv: Record<string, unknown> = {};
      let createdSettings = !options.preserveExistingSettings;
      if (options.preserveExistingSettings) {
        const prev = await readRegularNonSymlinkFileDetailed(settingsPath);
        if (prev.kind === "unsafe_symlink") {
          throw new Error("目标 settings.json 为不安全符号链接，拒绝写入。");
        }
        if (prev.kind === "unreadable") {
          throw new Error("现有 settings.json 不可读，已中止编辑以避免覆盖或丢失原有配置。");
        }
        if (prev.kind === "missing") {
          createdSettings = true;
        } else if (prev.kind === "ok") {
          let parsed: unknown;
          try {
            parsed = JSON.parse(prev.content);
          } catch {
            throw new Error("现有 settings.json 格式损坏，已中止编辑以避免覆盖其他配置。");
          }
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            throw new Error("现有 settings.json 根节点格式异常，已中止编辑以避免覆盖其他配置。");
          }
          rootObj = { ...(parsed as Record<string, unknown>) };
          if (rootObj.env !== undefined) {
            if (!rootObj.env || typeof rootObj.env !== "object" || Array.isArray(rootObj.env)) {
              throw new Error("现有 settings.json 的 env 字段格式异常，已中止编辑以避免覆盖其他配置。");
            }
            existingEnv = { ...(rootObj.env as Record<string, unknown>) };
          }
        }
      }

      const nextEnv: Record<string, unknown> = {
        ...existingEnv,
        ANTHROPIC_API_KEY: options.apiKey,
      };
      delete nextEnv.ANTHROPIC_AUTH_TOKEN;
      if (options.baseUrl !== undefined) {
        if (normalizedBaseUrl) {
          nextEnv.ANTHROPIC_BASE_URL = normalizedBaseUrl;
        } else {
          delete nextEnv.ANTHROPIC_BASE_URL;
        }
      }
      rootObj.env = nextEnv;
      options?.onBeforeWrite?.(settingsPath);
      await writeFileAtomicExclusive(settingsPath, `${JSON.stringify(rootObj, null, 2)}\n`, 0o600);
      if (createdSettings) artifacts.createdFiles.push(settingsPath);
    }
    return artifacts;
  } catch (err) {
    if (!options?.reattach) {
      await cleanupPreparedIsolatedArtifacts(artifacts);
    }
    throw err;
  }
}

async function prepareIsolatedAntigravityHome(
  targetDir: string,
  homeRoot: string,
  options?: { reattach?: boolean },
): Promise<PreparedIsolatedArtifacts> {
  const artifacts: PreparedIsolatedArtifacts = { createdDirs: [], createdFiles: [] };
  const geminiDir = join(targetDir, ".gemini");
  const appDataDir = join(geminiDir, AGY_APP_DATA_DIR_NAME);
  try {
    const { createdDirs } = await ensurePrivateDirNoSymlink(appDataDir, homeRoot);
    artifacts.createdDirs.push(...createdDirs);
    const defaultGeminiDir = join(homeRoot, ".gemini");
    for (const name of ["AGENTS.md", "GEMINI.md", "config"]) {
      const src = join(defaultGeminiDir, name);
      const dst = join(geminiDir, name);
      if ((await fileExists(src)) && !(await fileExists(dst))) {
        try {
          await lstat(dst);
        } catch {
          try {
            await symlink(src, dst);
            artifacts.createdFiles.push(dst);
          } catch {
          }
        }
      }
    }
    if (options?.reattach) {
      const ok = await verifyExistingPrivateDirNoSymlink(appDataDir, homeRoot);
      if (!ok) {
        throw new Error("Antigravity 隔离目录内的应用凭据目录安全校验未通过。");
      }
    }
    return artifacts;
  } catch (err) {
    if (!options?.reattach) {
      await cleanupPreparedIsolatedArtifacts(artifacts);
    }
    throw err;
  }
}

async function validateReattachDirCompatibility(params: {
  targetDir: string;
  family: "codex" | "claude" | "better-paseo-antigravity";
  kind: "subscription_isolated" | "api_key";
  homeRoot: string;
  platform?: NodeJS.Platform;
}): Promise<void> {
  const { targetDir, family, kind, homeRoot, platform } = params;
  const hasCodexAuth = (await readRegularNonSymlinkFileDetailed(join(targetDir, "auth.json"))).kind !== "missing";
  const hasClaudeCreds =
    (await readRegularNonSymlinkFileDetailed(join(targetDir, ".credentials.json"))).kind !== "missing";
  const hasAgyDir = await fileExists(join(targetDir, ".gemini", AGY_APP_DATA_DIR_NAME));

  if (family === "codex") {
    if (hasClaudeCreds || hasAgyDir) {
      throw new Error("待重新挂载的目录包含其他引擎的凭据结构，已拒绝跨引擎挂载。");
    }
    const inspected = await inspectCodexIsolatedHome(targetDir, { homeOverride: homeRoot });
    if (inspected.unsafePath) {
      throw new Error("待重新挂载的 Codex 目录包含不安全的符号链接凭据文件。");
    }
    if (kind === "subscription_isolated" && inspected.hasApiKey) {
      throw new Error("该保留目录为按量 API 槽位目录，请改用「按量 API Key」模式重新挂载。");
    }
    if (kind === "api_key" && !inspected.hasApiKey) {
      throw new Error("重新挂载按量 API 槽位仅支持指向已有有效 API 凭据目录；如需新写密钥请新建槽位或挂载后编辑。");
    }
    return;
  }

  if (family === "claude") {
    if (hasCodexAuth || hasAgyDir) {
      throw new Error("待重新挂载的目录包含其他引擎的凭据结构，已拒绝跨引擎挂载。");
    }
    const inspected = await inspectClaudeIsolatedHome(targetDir, {
      platform,
      homeOverride: homeRoot,
    });
    if (inspected.unsafePath) {
      throw new Error("待重新挂载的 Claude 目录包含不安全的符号链接凭据文件。");
    }
    if (kind === "subscription_isolated" && inspected.hasApiKey) {
      throw new Error("该保留目录为按量 API 槽位目录，请改用「按量 API Key」模式重新挂载。");
    }
    if (kind === "api_key" && !inspected.hasApiKey) {
      throw new Error("重新挂载按量 API 槽位仅支持指向已有有效 API 凭据目录；如需新写密钥请新建槽位或挂载后编辑。");
    }
    return;
  }

  if (hasCodexAuth || hasClaudeCreds) {
    throw new Error("待重新挂载的目录包含其他引擎的凭据结构，已拒绝跨引擎挂载。");
  }
  const inspected = await inspectAntigravityIsolatedHome(targetDir, homeRoot);
  if (inspected.unsafePath) {
    throw new Error("待重新挂载的 Antigravity 目录包含不安全的符号链接或目录结构。");
  }
}

async function readLocalPaseoConfigRaw(paseoHome: string): Promise<{
  configPath: string;
  raw: string;
  parsed: Record<string, unknown>;
}> {
  const configPath = join(paseoHome, "config.json");
  const raw = await readFile(configPath, "utf8");
  const parsed = JSON.parse(raw.replace(/^\uFEFF/, "")) as Record<string, unknown>;
  return { configPath, raw, parsed };
}

export type ReloadPaseoConfigFn = () => Promise<{ restartRequired: boolean }>;

async function defaultReloadPaseoConfig(): Promise<{ restartRequired: boolean }> {
  const reloadRes = await execCommand("paseo", ["reload", "--json"], {
    timeout: 12_000,
    env: buildToolEnv(),
  });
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
    throw new Error(parsedReload.error);
  }
  const restartRequired =
    Array.isArray(parsedReload?.restartRequiredPaths) &&
    parsedReload.restartRequiredPaths.length > 0;
  return { restartRequired };
}

class ConfigReloadRollbackError extends Error {
  readonly configRollbackFailed = true;
}

async function writeLocalPaseoConfigAndReload(
  configPath: string,
  config: Record<string, unknown>,
  previousRaw: string,
  reloadConfig: ReloadPaseoConfigFn,
): Promise<{ restartRequired: boolean }> {
  await writeFileAtomicExclusive(configPath, `${JSON.stringify(config, null, 2)}\n`, 0o600);
  try {
    return await reloadConfig();
  } catch (err) {
    const reloadMsg = err instanceof Error ? err.message : "unknown error";
    try {
      await writeFileAtomicExclusive(configPath, previousRaw, 0o600);
    } catch (rollbackErr) {
      const rollbackMsg = rollbackErr instanceof Error ? rollbackErr.message : "unknown error";
      throw new ConfigReloadRollbackError(
        `Paseo 配置重载失败（${reloadMsg}），且回滚 config.json 失败（${rollbackMsg}）；已保留相关目录以避免悬空引用。`,
      );
    }
    throw new Error(`Paseo 配置重载失败，已自动回滚 config.json（${reloadMsg}）。`);
  }
}

async function resolveMutatedSlotLifecycle(params: {
  id: string;
  providers: Record<string, unknown>;
  entry: Record<string, unknown>;
  baseFamily: ProviderBaseFamily;
  disabledFamilies?: ReadonlySet<ProviderBaseFamily> | readonly ProviderBaseFamily[];
  homeRoot: string;
  platform?: NodeJS.Platform;
}): Promise<AccountLifecycleState> {
  const { id, providers, entry, baseFamily, disabledFamilies, homeRoot, platform } = params;
  const enabled = entry.enabled !== false;
  const familyDisabledOnHost = isFamilyDisabled(baseFamily, disabledFamilies);
  if (!enabled || familyDisabledOnHost) return "disabled";

  const mergedEnv = resolveMergedProviderEnv(providers, id);
  let hasApiKey = detectApiKeyEnv(mergedEnv, baseFamily);
  let authStatus: ProviderRuntimeMeta["authStatus"] = hasApiKey ? "authenticated" : "unknown";
  const isCustomProfile =
    Boolean(typeof entry.extends === "string" && entry.extends.trim()) ||
    !RESERVED_PROVIDER_IDS.has(id);

  if (baseFamily === "codex" && typeof mergedEnv.CODEX_HOME === "string" && mergedEnv.CODEX_HOME.trim()) {
    const inspected = await inspectCodexIsolatedHome(expandHomePath(mergedEnv.CODEX_HOME, homeRoot), {
      homeOverride: homeRoot,
    });
    if (inspected.hasApiKey) hasApiKey = true;
    authStatus = inspected.unsafePath
      ? "unauthenticated"
      : hasApiKey
        ? "authenticated"
        : inspected.authStatus;
  } else if (
    baseFamily === "claude" &&
    typeof mergedEnv.CLAUDE_CONFIG_DIR === "string" &&
    mergedEnv.CLAUDE_CONFIG_DIR.trim()
  ) {
    const inspected = await inspectClaudeIsolatedHome(
      expandHomePath(mergedEnv.CLAUDE_CONFIG_DIR, homeRoot),
      { platform, homeOverride: homeRoot },
    );
    if (inspected.hasApiKey) hasApiKey = true;
    authStatus = inspected.unsafePath
      ? "unauthenticated"
      : hasApiKey
        ? "authenticated"
        : inspected.authStatus;
  } else if (baseFamily === "better-paseo-antigravity" && isCustomProfile) {
    const agyHome = extractAntigravityIsolatedHome(entry.command, mergedEnv, homeRoot);
    if (agyHome) {
      const inspected = await inspectAntigravityIsolatedHome(agyHome, homeRoot);
      authStatus = inspected.authStatus;
    } else {
      authStatus = "unauthenticated";
    }
  }

  return deriveAccountLifecycleState({
    enabled,
    familyDisabledOnHost,
    authStatus,
    billingMode: hasApiKey ? "metered" : "subscription",
    hasApiKeyEnv: hasApiKey,
    isCustomProfile,
  });
}

export interface ManageNativeProviderProfileOptions {
  disabledFamilies?: ReadonlySet<ProviderBaseFamily> | readonly ProviderBaseFamily[];
  getDisabledFamilies?: () => ReadonlySet<ProviderBaseFamily> | readonly ProviderBaseFamily[];
  canRegisterAntigravityProfiles?: () => Promise<boolean>;
  onBeforeMutateProvider?: (providerId: string) => void | Promise<void>;
  withProviderMutationLock?: <T>(providerId: string, work: () => Promise<T>) => Promise<T>;
  paseoHome?: string;
  homeOverride?: string;
  platform?: NodeJS.Platform;
  reloadConfig?: ReloadPaseoConfigFn;
}

export interface ManageNativeProviderProfileResult {
  ok: boolean;
  id: string;
  message: string;
  loginHint: string | null;
  restartRequired: boolean;
  lifecycleState: AccountLifecycleState;
  reattached?: boolean;
}

export async function manageNativeProviderProfile(
  rawInput: ManageProviderProfileInput,
  options?: ManageNativeProviderProfileOptions,
): Promise<ManageNativeProviderProfileResult> {
  const input = manageProviderProfileInputSchema.parse(rawInput);
  const paseoHome = options?.paseoHome ?? resolvePaseoHome();
  const homeRoot = resolve(options?.homeOverride ?? homedir());
  const reloadConfig = options?.reloadConfig ?? defaultReloadPaseoConfig;

  const runUnderMutationGuard = async <T>(
    providerId: string,
    work: () => Promise<T>,
  ): Promise<T> => {
    if (options?.withProviderMutationLock) {
      return options.withProviderMutationLock(providerId, work);
    }
    await options?.onBeforeMutateProvider?.(providerId);
    return work();
  };

  const readCurrentDisabledFamilies = () =>
    options?.getDisabledFamilies ? options.getDisabledFamilies() : options?.disabledFamilies;

  return withConfigWriteLock(async () => {
    const { configPath, raw: previousRaw, parsed: config } = await readLocalPaseoConfigRaw(paseoHome);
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
      const rawExisting = providers[input.id];
      const existing =
        rawExisting && typeof rawExisting === "object" && !Array.isArray(rawExisting)
          ? { ...(rawExisting as Record<string, unknown>) }
          : {};
      const extendsProvider =
        typeof existing.extends === "string" && existing.extends.trim()
          ? existing.extends.trim()
          : null;
      const baseFamily = resolveProviderBaseFamilyInConfig(providers, input.id);
      if (input.enabled && isFamilyDisabled(baseFamily, readCurrentDisabledFamilies())) {
        throw new Error(`本机策略已禁用 ${baseFamily} 引擎族，不能启用槽位「${input.id}」。`);
      }
      const applyToggle = async () => {
        if (input.enabled && isFamilyDisabled(baseFamily, readCurrentDisabledFamilies())) {
          throw new Error(`本机策略已禁用 ${baseFamily} 引擎族，不能启用槽位「${input.id}」。`);
        }
        existing.enabled = input.enabled;
        providers[input.id] = existing;
        config.agents = { ...agents, providers };
        return writeLocalPaseoConfigAndReload(configPath, config, previousRaw, reloadConfig);
      };
      const { restartRequired } = input.enabled
        ? await applyToggle()
        : await runUnderMutationGuard(input.id, applyToggle);
      const lifecycleState = await resolveMutatedSlotLifecycle({
        id: input.id,
        providers,
        entry: existing,
        baseFamily,
        disabledFamilies: readCurrentDisabledFamilies(),
        homeRoot,
        platform: options?.platform,
      });
      return {
        ok: true,
        id: input.id,
        message: input.enabled ? `已在主机启用 ${input.id}` : `已在主机禁用 ${input.id}`,
        loginHint: null,
        restartRequired,
        lifecycleState,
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
          lifecycleState: "deleted_dir_retained",
        };
      }
      const { restartRequired } = await runUnderMutationGuard(input.id, async () => {
        delete providers[input.id];
        config.agents = { ...agents, providers };
        return writeLocalPaseoConfigAndReload(configPath, config, previousRaw, reloadConfig);
      });
      return {
        ok: true,
        id: input.id,
        message: `已从 Paseo 配置移除 ${input.id}（本机凭据目录已保留，可稍后重新挂载）`,
        loginHint: null,
        restartRequired,
        lifecycleState: "deleted_dir_retained",
      };
    }

    if (input.action === "edit") {
      if (RESERVED_PROVIDER_IDS.has(input.id)) {
        throw new Error(`内置 Provider「${input.id}」不支持槽位编辑，请仅管理自定义隔离槽位。`);
      }
      if (!Object.hasOwn(providers, input.id)) {
        throw new Error(`未在配置中找到槽位「${input.id}」。`);
      }
      const rawExisting = providers[input.id];
      if (!rawExisting || typeof rawExisting !== "object" || Array.isArray(rawExisting)) {
        throw new Error(`槽位「${input.id}」配置格式异常，无法编辑。`);
      }
      const existing = { ...(rawExisting as Record<string, unknown>) };
      const extendsProvider =
        typeof existing.extends === "string" && existing.extends.trim()
          ? existing.extends.trim()
          : null;
      const baseFamily = resolveProviderBaseFamilyInConfig(providers, input.id);

      const isOnlyDisabling =
        input.enabled === false &&
        input.label === undefined &&
        input.apiKey === undefined &&
        input.baseUrl === undefined;
      if (isFamilyDisabled(baseFamily, readCurrentDisabledFamilies()) && !isOnlyDisabling) {
        throw new Error(`本机策略已禁用 ${baseFamily} 引擎族，不允许修改或启用槽位「${input.id}」。`);
      }

      const executeEdit = async () => {
        if (isFamilyDisabled(baseFamily, readCurrentDisabledFamilies()) && !isOnlyDisabling) {
          throw new Error(`本机策略已禁用 ${baseFamily} 引擎族，不允许修改或启用槽位「${input.id}」。`);
        }
        const backupsByPath = new Map<string, string | null>();
        const writtenPaths: string[] = [];
        const recordWrite = (filePath: string) => {
          if (!writtenPaths.includes(filePath)) writtenPaths.push(filePath);
        };
        try {
          if (input.apiKey !== undefined) {
            if (baseFamily !== "codex" && baseFamily !== "claude") {
              throw new Error(`槽位「${input.id}」所属引擎不支持按量 API 凭据编辑。`);
            }
            const mergedEnv = resolveMergedProviderEnv(providers, input.id);
            const ownEnv =
              existing.env && typeof existing.env === "object" && !Array.isArray(existing.env)
                ? (existing.env as Record<string, unknown>)
                : undefined;
            const legacyBaseUrl = readLegacyFamilyBaseUrl(ownEnv, baseFamily);
            const effectiveBaseUrl =
              input.baseUrl !== undefined ? input.baseUrl : legacyBaseUrl;

            assertNoParentCredentialEnvConflict(providers, extendsProvider, baseFamily, {
              checkBaseUrl: true,
            });

            if (effectiveBaseUrl !== undefined && effectiveBaseUrl.trim()) {
              if (baseFamily === "codex") {
                normalizeOpenAIBaseUrl(effectiveBaseUrl);
              } else {
                normalizeHttpBaseUrl(effectiveBaseUrl);
              }
            }

            const rawHome =
              baseFamily === "codex"
                ? typeof mergedEnv.CODEX_HOME === "string"
                  ? mergedEnv.CODEX_HOME
                  : null
                : typeof mergedEnv.CLAUDE_CONFIG_DIR === "string"
                  ? mergedEnv.CLAUDE_CONFIG_DIR
                  : null;
            if (!rawHome?.trim()) {
              throw new Error(`槽位「${input.id}」缺少隔离目录，无法安全更新 API 凭据。`);
            }
            const targetHome = expandHomePath(rawHome, homeRoot);
            const dirOk = await verifyExistingPrivateDirNoSymlink(targetHome, homeRoot);
            if (!dirOk) {
              throw new Error(`槽位「${input.id}」的隔离目录安全校验未通过，拒绝写入凭据。`);
            }
            await assertIsolatedDirUniqueAcrossProviders(providers, targetHome, {
              ignoreProviderId: input.id,
              homeOverride: homeRoot,
            });

            if (baseFamily === "codex") {
              const inspected = await inspectCodexIsolatedHome(targetHome, {
                homeOverride: homeRoot,
              });
              if (inspected.unsafePath) {
                throw new Error(`槽位「${input.id}」的隔离目录包含不安全的符号链接。`);
              }
              if (!inspected.hasApiKey && !detectApiKeyEnv(mergedEnv, baseFamily)) {
                throw new Error(`槽位「${input.id}」为订阅槽位，不允许通过编辑直接覆盖为按量 API 槽位。`);
              }
              const authPath = join(targetHome, "auth.json");
              const tomlPath = join(targetHome, "config.toml");
              const prevAuth = await readRegularNonSymlinkFileDetailed(authPath);
              if (prevAuth.kind === "unsafe_symlink") {
                throw new Error("目标 auth.json 为不安全符号链接，拒绝写入。");
              }
              if (prevAuth.kind === "unreadable") {
                throw new Error("现有 auth.json 不可读，已中止编辑以避免覆盖或丢失原有凭据。");
              }
              let prevToml: Awaited<ReturnType<typeof readRegularNonSymlinkFileDetailed>> | null =
                null;
              if (effectiveBaseUrl !== undefined) {
                prevToml = await readRegularNonSymlinkFileDetailed(tomlPath);
                if (prevToml.kind === "unsafe_symlink") {
                  throw new Error("目标 config.toml 为不安全符号链接，拒绝写入。");
                }
                if (prevToml.kind === "unreadable") {
                  throw new Error("现有 config.toml 不可读，已中止编辑以避免覆盖或丢失原有配置。");
                }
              }
              backupsByPath.set(authPath, prevAuth.kind === "ok" ? prevAuth.content : null);
              if (effectiveBaseUrl !== undefined && prevToml !== null) {
                backupsByPath.set(tomlPath, prevToml.kind === "ok" ? prevToml.content : null);
              }
              await prepareIsolatedCodexHome(targetHome, homeRoot, {
                apiKey: input.apiKey,
                ...(effectiveBaseUrl !== undefined ? { baseUrl: effectiveBaseUrl } : {}),
                reattach: true,
                preserveExistingConfig: true,
                onBeforeWrite: recordWrite,
              });
            } else {
              const inspected = await inspectClaudeIsolatedHome(targetHome, {
                platform: options?.platform,
                homeOverride: homeRoot,
              });
              if (inspected.unsafePath) {
                throw new Error(`槽位「${input.id}」的隔离目录包含不安全的符号链接。`);
              }
              if (!inspected.hasApiKey && !detectApiKeyEnv(mergedEnv, baseFamily)) {
                throw new Error(`槽位「${input.id}」为订阅槽位，不允许通过编辑直接覆盖为按量 API 槽位。`);
              }
              const settingsPath = join(targetHome, "settings.json");
              const prevSettings = await readRegularNonSymlinkFileDetailed(settingsPath);
              if (prevSettings.kind === "unsafe_symlink") {
                throw new Error("目标 settings.json 为不安全符号链接，拒绝写入。");
              }
              if (prevSettings.kind === "unreadable") {
                throw new Error("现有 settings.json 不可读，已中止编辑以避免覆盖或丢失原有配置。");
              }
              backupsByPath.set(
                settingsPath,
                prevSettings.kind === "ok" ? prevSettings.content : null,
              );
              await prepareIsolatedClaudeHome(targetHome, homeRoot, {
                apiKey: input.apiKey,
                ...(effectiveBaseUrl !== undefined ? { baseUrl: effectiveBaseUrl } : {}),
                reattach: true,
                preserveExistingSettings: true,
                onBeforeWrite: recordWrite,
              });
            }

            // Strip legacy credential/baseUrl env vars from config.json so isolated files are authoritative.
            stripLegacyFamilyEnvFromEntry(existing, baseFamily);
          }

          if (input.label !== undefined) {
            existing.label = input.label;
          }
          if (input.enabled !== undefined) {
            existing.enabled = input.enabled;
          }

          providers[input.id] = existing;
          config.agents = { ...agents, providers };
          return await writeLocalPaseoConfigAndReload(
            configPath,
            config,
            previousRaw,
            reloadConfig,
          );
        } catch (err) {
          // If config.json rollback also failed, keep newly written isolated credential files so
          // the migrated slot is never left with credentials missing in both places.
          if (!(err instanceof ConfigReloadRollbackError)) {
            for (const filePath of [...writtenPaths].reverse()) {
              const previous = backupsByPath.get(filePath) ?? null;
              if (previous !== null) {
                await writeFileAtomicExclusive(filePath, previous, 0o600).catch(() => {});
              } else {
                await rm(filePath, { force: true }).catch(() => {});
              }
            }
          }
          throw err;
        }
      };

      const needsLock = input.enabled === false || input.apiKey !== undefined;
      const { restartRequired } = needsLock
        ? await runUnderMutationGuard(input.id, executeEdit)
        : await executeEdit();

      const lifecycleState = await resolveMutatedSlotLifecycle({
        id: input.id,
        providers,
        entry: existing,
        baseFamily,
        disabledFamilies: readCurrentDisabledFamilies(),
        homeRoot,
        platform: options?.platform,
      });
      return {
        ok: true,
        id: input.id,
        message: `已更新槽位「${typeof existing.label === "string" ? existing.label : input.id}」配置${restartRequired ? "（需重启或重载对应插件生效）" : ""}`,
        loginHint: null,
        restartRequired,
        lifecycleState,
      };
    }

    // create (fresh or opt-in reattachExistingDir)
    const targetFamily = inferBaseFamilyFromId(input.id, input.extendsProvider);
    if (isFamilyDisabled(targetFamily, readCurrentDisabledFamilies())) {
      throw new Error(`本机策略已禁用 ${targetFamily} 引擎族，不允许创建或挂载该引擎槽位。`);
    }
    if (RESERVED_PROVIDER_IDS.has(input.id)) {
      throw new Error(
        `ID「${input.id}」为保留内置名称，请使用如 codex-work / claude-api 等自定义 ID。`,
      );
    }
    if (Object.hasOwn(providers, input.id)) {
      throw new Error(
        `槽位 ID「${input.id}」已存在，请使用编辑功能或先移除旧槽位，避免覆盖现有权限与凭据配置。`,
      );
    }

    const reattach = input.reattachExistingDir === true;
    if (reattach && (input.apiKey?.trim() || input.baseUrl?.trim())) {
      throw new Error(
        "重新挂载仅恢复绑定已有隔离目录并原样保留原凭据与端点；如需修改 API Key 或 Base URL，请挂载后使用编辑功能。",
      );
    }

    const env: Record<string, string> = {};
    let command: string[] | null = null;
    let loginHint: string | null = null;
    let extraRestartRequired = false;
    let preparedArtifacts: PreparedIsolatedArtifacts | null = null;

    if (input.extendsProvider === "codex" || input.extendsProvider === "claude") {
      assertNoParentCredentialEnvConflict(providers, input.extendsProvider, targetFamily, {
        checkBaseUrl: true,
      });
    }

    if (input.extendsProvider === "codex") {
      if (!reattach && input.kind === "api_key") {
        if (!input.apiKey?.trim()) throw new Error("请填写 OpenAI / 兼容接口 API Key。");
        if (input.baseUrl?.trim()) normalizeOpenAIBaseUrl(input.baseUrl.trim());
      }
      const targetHome = await resolveConfinedIsolatedDir(input.isolatedHomePath, "codex", input.id, {
        homeOverride: homeRoot,
        reattachExistingDir: reattach,
      });
      await assertIsolatedDirUniqueAcrossProviders(providers, targetHome, {
        homeOverride: homeRoot,
      });
      if (reattach) {
        // Strictly read-only re-attach: validate directory security & compatibility with zero writes or symlinks.
        if (!(await verifyExistingPrivateDirNoSymlink(targetHome, homeRoot))) {
          throw new Error("待重新挂载的 Codex 目录安全校验未通过。");
        }
        await validateReattachDirCompatibility({
          targetDir: targetHome,
          family: "codex",
          kind: input.kind,
          homeRoot,
          platform: options?.platform,
        });
      } else if (input.kind === "api_key") {
        const key = input.apiKey!.trim();
        preparedArtifacts = await prepareIsolatedCodexHome(targetHome, homeRoot, {
          apiKey: key,
          ...(input.baseUrl?.trim() ? { baseUrl: input.baseUrl.trim() } : {}),
        });
      } else {
        preparedArtifacts = await prepareIsolatedCodexHome(targetHome, homeRoot);
        loginHint = `CODEX_HOME=${shellQuote(targetHome)} codex login`;
      }
      env.CODEX_HOME = targetHome;
    } else if (input.extendsProvider === "claude") {
      if (!reattach && input.kind === "api_key") {
        if (!input.apiKey?.trim()) throw new Error("请填写 Anthropic / 兼容接口 API Key。");
        if (input.baseUrl?.trim()) normalizeHttpBaseUrl(input.baseUrl.trim());
      }
      const targetHome = await resolveConfinedIsolatedDir(input.isolatedHomePath, "claude", input.id, {
        homeOverride: homeRoot,
        reattachExistingDir: reattach,
      });
      await assertIsolatedDirUniqueAcrossProviders(providers, targetHome, {
        homeOverride: homeRoot,
      });
      if (reattach) {
        if (!(await verifyExistingPrivateDirNoSymlink(targetHome, homeRoot))) {
          throw new Error("待重新挂载的 Claude 目录安全校验未通过。");
        }
        await validateReattachDirCompatibility({
          targetDir: targetHome,
          family: "claude",
          kind: input.kind,
          homeRoot,
          platform: options?.platform,
        });
      } else if (input.kind === "api_key") {
        const key = input.apiKey!.trim();
        preparedArtifacts = await prepareIsolatedClaudeHome(targetHome, homeRoot, {
          apiKey: key,
          ...(input.baseUrl?.trim() ? { baseUrl: input.baseUrl.trim() } : {}),
        });
      } else {
        preparedArtifacts = await prepareIsolatedClaudeHome(targetHome, homeRoot);
        loginHint = `CLAUDE_CONFIG_DIR=${shellQuote(targetHome)} claude`;
      }
      env.CLAUDE_CONFIG_DIR = targetHome;
    } else if (input.extendsProvider === "better-paseo-antigravity") {
      if (input.kind === "api_key") {
        throw new Error("Antigravity 仅支持隔离订阅账号，不支持按量 API Key 槽位。");
      }
      const prefix = "better-paseo-antigravity-";
      if (
        !input.id.startsWith(prefix) ||
        !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(input.id.slice(prefix.length))
      ) {
        throw new Error(
          `Antigravity 隔离槽位 ID 必须以 "${prefix}" 开头并以字母或数字结尾（例如 better-paseo-antigravity-work）。`,
        );
      }
      // Paseo's bundled Antigravity provider registers only its own ID. Plugin IDs cannot be extended.
      if (!(await options?.canRegisterAntigravityProfiles?.().catch(() => false))) {
        throw new Error(
          "当前主机未提供 Antigravity 隔离槽位注册。请使用官方 antigravity 主账号，或启用支持隔离槽位的提供方再试。已有目录已保留。",
        );
      }
      const targetHome = await resolveConfinedIsolatedDir(
        input.isolatedHomePath,
        "better-paseo-antigravity",
        input.id,
        { homeOverride: homeRoot, reattachExistingDir: reattach },
      );
      await assertIsolatedDirUniqueAcrossProviders(providers, targetHome, {
        homeOverride: homeRoot,
      });
      if (reattach) {
        // Strictly read-only re-attach: verify security & compatibility without mkdir, chmod, or symlinks.
        if (!(await verifyExistingPrivateDirNoSymlink(targetHome, homeRoot))) {
          throw new Error("待重新挂载的 Antigravity 目录安全校验未通过。");
        }
        const appDataDir = join(targetHome, ".gemini", AGY_APP_DATA_DIR_NAME);
        if (await fileExists(appDataDir)) {
          const ok = await verifyExistingPrivateDirNoSymlink(appDataDir, homeRoot);
          if (!ok) {
            throw new Error("Antigravity 隔离目录内的应用凭据目录安全校验未通过。");
          }
        }
        await validateReattachDirCompatibility({
          targetDir: targetHome,
          family: "better-paseo-antigravity",
          kind: input.kind,
          homeRoot,
          platform: options?.platform,
        });
      } else {
        preparedArtifacts = await prepareIsolatedAntigravityHome(targetHome, homeRoot);
      }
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

    // Re-check host policy right before persisting Paseo config in case settings changed while probing dirs.
    if (isFamilyDisabled(targetFamily, readCurrentDisabledFamilies())) {
      if (preparedArtifacts) {
        await cleanupPreparedIsolatedArtifacts(preparedArtifacts);
      }
      throw new Error(`本机策略已禁用 ${targetFamily} 引擎族，不允许创建或挂载该引擎槽位。`);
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
    let restartRequired = false;
    try {
      const res = await writeLocalPaseoConfigAndReload(
        configPath,
        config,
        previousRaw,
        reloadConfig,
      );
      restartRequired = res.restartRequired;
    } catch (err) {
      if (preparedArtifacts && !(err instanceof ConfigReloadRollbackError)) {
        await cleanupPreparedIsolatedArtifacts(preparedArtifacts);
      }
      throw err;
    }
    const needsRestart = restartRequired || extraRestartRequired;
    const lifecycleState: AccountLifecycleState = reattach
      ? "reattached"
      : input.enabled === false
        ? "disabled"
        : input.kind === "api_key"
          ? "authenticated_ready"
          : "created_unauthenticated";

    return {
      ok: true,
      id: input.id,
      message: reattach
        ? `已重新挂载已有隔离目录至槽位「${input.label}」（原有凭据文件已原样保留）${needsRestart ? "，需重启或重载对应插件生效" : ""}`
        : input.kind === "api_key"
          ? `已保存按量 API 槽位「${input.label}」（密钥仅存本机隔离目录 0600，不进入 Paseo 配置传输或备份）${needsRestart ? "，需重启或重载对应插件生效" : ""}`
          : `已保存隔离账号槽位「${input.label}」${needsRestart ? "（需重启或重载对应插件生效）" : ""}`,
      loginHint: reattach ? null : loginHint,
      restartRequired: needsRestart,
      lifecycleState,
      reattached: reattach,
    };
  });
}
