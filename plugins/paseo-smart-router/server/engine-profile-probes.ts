import { spawn } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { z } from "zod";
import { constants } from "node:fs";
import { chmod, lstat, mkdir, open, readdir, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join, relative, resolve, sep } from "node:path";
import { execCommand } from "@getpaseo/plugin/server";
import { resolvePluginDataDir } from "./paths";
import { derivePersistentAntigravityIdentity } from "./account-identity";
import {
  isFamilyDisabled,
  type ProviderBaseFamily,
  type ProviderRuntimeMeta,
} from "../shared/provider-family";
import {
  isSparkRateLimitBucket,
  type CodexResetCreditItem,
  type CodexResetCreditsSummary,
  type NormalizedUsageBalance,
  type NormalizedUsageReport,
  type NormalizedUsageWindow,
} from "../shared/usage-types";
import { parseAntigravityResetTime } from "../shared/antigravity-pool";
import {
  AGY_APP_DATA_DIR_NAME,
  AGY_SESSION_SETTINGS,
  CLAUDE_STRIP_AUTH_ENV_KEYS,
  CODEX_STRIP_AUTH_ENV_KEYS,
  buildToolEnv,
  expandHomePath,
  isSameInode,
  readRegularNonSymlinkFileDetailed,
  resolveCanonicalPathKey,
  verifyExistingPrivateDirNoSymlink,
  extractUrlHost,
} from "./isolated-home-guard";

const CODEX_PROBE_TIMEOUT_MS = 7_000;
const CODEX_SIGKILL_GRACE_MS = 1_500;
const MAX_PROBE_STDOUT_BYTES = 256 * 1024;
const CLAUDE_AUTH_PROBE_TIMEOUT_MS = 8_000;
// Known Antigravity CLI file-backed OAuth credential names (agy 1.5.x).
const AGY_OAUTH_TOKEN_FILE_RE = /^antigravity-oauth-token(?:-[a-z0-9._-]+)?$/i;

export interface LocalAccountIdentity {
  accountId: string | null;
  email: string | null;
  isApiKey: boolean;
  hasApiKeyCredentials?: boolean;
  claudeExtraUsage?: "enabled" | "disabled";
}

function decodeJwtPayloadNonSecret(jwt: string): Record<string, unknown> | null {
  const parts = jwt.split(".");
  if (parts.length < 2 || !parts[1]) return null;
  try {
    const raw = Buffer.from(parts[1], "base64url").toString("utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

export interface CodexAuthClassification {
  isApiKey: boolean;
  hasCredentials: boolean;
}

/**
 * Mirror `openai/codex` `AuthDotJson::resolved_mode()` precedence:
 * explicit `auth_mode` wins over residual `OPENAI_API_KEY`; when `auth_mode` is omitted,
 * personal access token wins over Bedrock/API-key fields, which win over ChatGPT tokens.
 */
export function classifyCodexAuthDotJson(
  parsed: Record<string, unknown>,
): CodexAuthClassification {
  const rawMode =
    typeof parsed.auth_mode === "string" ? parsed.auth_mode.trim().toLowerCase() : "";
  const hasOpenAiApiKeyField = typeof parsed.OPENAI_API_KEY === "string";
  const hasOpenAiApiKey = hasOpenAiApiKeyField && (parsed.OPENAI_API_KEY as string).trim().length > 0;
  const hasPersonalAccessToken =
    typeof parsed.personal_access_token === "string" &&
    parsed.personal_access_token.trim().length > 0;
  const hasBedrockApiKey =
    Boolean(parsed.bedrock_api_key) &&
    typeof parsed.bedrock_api_key === "object" &&
    !Array.isArray(parsed.bedrock_api_key);
  const hasBedrockAccessKeys =
    Boolean(parsed.bedrock_access_keys) &&
    typeof parsed.bedrock_access_keys === "object" &&
    !Array.isArray(parsed.bedrock_access_keys);
  const hasChatgptTokens =
    (Boolean(parsed.tokens) &&
      typeof parsed.tokens === "object" &&
      !Array.isArray(parsed.tokens)) ||
    (typeof parsed.access_token === "string" && parsed.access_token.trim().length > 0);

  if (rawMode) {
    if (rawMode === "apikey") {
      return { isApiKey: true, hasCredentials: hasOpenAiApiKey };
    }
    if (rawMode === "bedrockapikey") {
      return { isApiKey: true, hasCredentials: hasBedrockApiKey };
    }
    if (rawMode === "bedrockaccesskeys") {
      return { isApiKey: true, hasCredentials: hasBedrockAccessKeys };
    }
    if (rawMode === "chatgpt" || rawMode === "chatgptauthtokens") {
      return { isApiKey: false, hasCredentials: hasChatgptTokens };
    }
    if (rawMode === "personalaccesstoken") {
      return { isApiKey: false, hasCredentials: hasPersonalAccessToken };
    }
    return { isApiKey: false, hasCredentials: false };
  }

  if (hasPersonalAccessToken) {
    return { isApiKey: false, hasCredentials: true };
  }
  if (hasBedrockApiKey || hasBedrockAccessKeys) {
    return { isApiKey: true, hasCredentials: true };
  }
  if (hasOpenAiApiKeyField) {
    return { isApiKey: true, hasCredentials: hasOpenAiApiKey };
  }
  return { isApiKey: false, hasCredentials: hasChatgptTokens };
}

async function readDefaultHomeJsonFile(filePath: string): Promise<Record<string, unknown> | null> {
  const flags =
    constants.O_RDONLY | (typeof constants.O_NONBLOCK === "number" ? constants.O_NONBLOCK : 0);
  let fh: Awaited<ReturnType<typeof open>> | null = null;
  try {
    fh = await open(filePath, flags);
    const st = await fh.stat();
    if (!st.isFile() || st.size > MAX_PROBE_STDOUT_BYTES) return null;
    const raw = await fh.readFile({ encoding: "utf8" });
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  } finally {
    await fh?.close().catch(() => {});
  }
}

function hasClaudeSettingsApiCredential(env: Record<string, unknown> | undefined): boolean {
  if (!env || typeof env !== "object") return false;
  const apiKey = env.ANTHROPIC_API_KEY;
  if (typeof apiKey === "string" && apiKey.trim().length > 0) return true;
  const authToken = env.ANTHROPIC_AUTH_TOKEN;
  return typeof authToken === "string" && authToken.trim().length > 0;
}

/**
 * Read non-secret Codex identity metadata (`accountId`, `email`) from `<codexHome>/auth.json`
 * without ever exposing or logging credentials or tokens.
 */
export async function readCodexHomeIdentity(
  codexHome: string,
  options?: { allowSymlink?: boolean; homeOverride?: string },
): Promise<LocalAccountIdentity | null> {
  let parsed: Record<string, unknown> | null = null;
  const authPath = join(codexHome, "auth.json");
  if (options?.allowSymlink) {
    parsed = await readDefaultHomeJsonFile(authPath);
  } else {
    if (!(await verifyExistingPrivateDirNoSymlink(codexHome, options?.homeOverride))) {
      return null;
    }
    const authRead = await readRegularNonSymlinkFileDetailed(authPath);
    if (authRead.kind !== "ok") return null;
    try {
      const raw = JSON.parse(authRead.content);
      if (raw && typeof raw === "object" && !Array.isArray(raw)) {
        parsed = raw as Record<string, unknown>;
      }
    } catch {
      return null;
    }
  }
  if (!parsed) return null;
  try {
    const classified = classifyCodexAuthDotJson(parsed);
    if (classified.isApiKey) {
      return {
        accountId: null,
        email: null,
        isApiKey: true,
        hasApiKeyCredentials: classified.hasCredentials,
      };
    }
    const tokens =
      parsed.tokens && typeof parsed.tokens === "object" && !Array.isArray(parsed.tokens)
        ? (parsed.tokens as Record<string, unknown>)
        : null;
    let accountId =
      typeof tokens?.account_id === "string" && tokens.account_id.trim()
        ? tokens.account_id.trim()
        : null;
    let email: string | null = null;
    if (typeof tokens?.id_token === "string" && tokens.id_token.trim()) {
      const payload = decodeJwtPayloadNonSecret(tokens.id_token);
      if (payload) {
        if (typeof payload.email === "string" && payload.email.trim()) {
          email = payload.email.trim();
        }
        const authClaim = payload["https://api.openai.com/auth"];
        if (
          !accountId &&
          authClaim &&
          typeof authClaim === "object" &&
          !Array.isArray(authClaim)
        ) {
          const claimAcct = (authClaim as Record<string, unknown>).chatgpt_account_id;
          if (typeof claimAcct === "string" && claimAcct.trim()) {
            accountId = claimAcct.trim();
          }
        }
      }
    }
    if (!accountId && !email) return null;
    return { accountId, email, isApiKey: false };
  } catch {
    return null;
  }
}

/**
 * Read non-secret Claude identity metadata (`<accountUuid>.<organizationUuid>`, `email`) from
 * `<claudeConfigDir>/.claude.json` (or default `~/.claude.json`) without touching secrets.
 */
export async function readClaudeHomeIdentity(
  claudeConfigDir: string,
  options?: { isDefaultHome?: boolean; homeOverride?: string; allowSymlink?: boolean },
): Promise<LocalAccountIdentity | null> {
  if (!options?.allowSymlink && !options?.isDefaultHome) {
    if (!(await verifyExistingPrivateDirNoSymlink(claudeConfigDir, options?.homeOverride))) {
      return null;
    }
  }
  const settingsDir = options?.isDefaultHome
    ? join(options?.homeOverride ?? homedir(), ".claude")
    : claudeConfigDir;
  const settingsPath = join(settingsDir, "settings.json");
  let settingsParsed: { env?: Record<string, unknown> } | null = null;
  if (options?.allowSymlink) {
    settingsParsed = (await readDefaultHomeJsonFile(settingsPath)) as {
      env?: Record<string, unknown>;
    } | null;
  } else {
    const settingsRead = await readRegularNonSymlinkFileDetailed(settingsPath);
    if (settingsRead.kind === "ok") {
      try {
        settingsParsed = JSON.parse(settingsRead.content) as { env?: Record<string, unknown> };
      } catch {
      }
    }
  }
  if (hasClaudeSettingsApiCredential(settingsParsed?.env)) {
    return { accountId: null, email: null, isApiKey: true, hasApiKeyCredentials: true };
  }

  const jsonPath = options?.isDefaultHome
    ? join(options?.homeOverride ?? homedir(), ".claude.json")
    : join(claudeConfigDir, ".claude.json");
  const jsonRead = await readRegularNonSymlinkFileDetailed(jsonPath);
  if (jsonRead.kind !== "ok") return null;
  try {
    const parsed = JSON.parse(jsonRead.content) as Record<string, unknown>;
    const oauthAccount =
      parsed.oauthAccount &&
      typeof parsed.oauthAccount === "object" &&
      !Array.isArray(parsed.oauthAccount)
        ? (parsed.oauthAccount as Record<string, unknown>)
        : null;
    if (!oauthAccount) return null;
    const accountUuid =
      typeof oauthAccount.accountUuid === "string" && oauthAccount.accountUuid.trim()
        ? oauthAccount.accountUuid.trim()
        : "";
    const orgUuid =
      typeof oauthAccount.organizationUuid === "string" && oauthAccount.organizationUuid.trim()
        ? oauthAccount.organizationUuid.trim()
        : "";
    const email =
      typeof oauthAccount.emailAddress === "string" && oauthAccount.emailAddress.trim()
        ? oauthAccount.emailAddress.trim()
        : null;
    const accountId =
      accountUuid && orgUuid ? `${accountUuid}.${orgUuid}` : accountUuid || null;
    if (!accountId && !email) return null;
    const identity: LocalAccountIdentity = { accountId, email, isApiKey: false };
    if (oauthAccount.hasExtraUsageEnabled === true) identity.claudeExtraUsage = "enabled";
    if (accountUuid && orgUuid && oauthAccount.billingType === "stripe_subscription" &&
        oauthAccount.hasExtraUsageEnabled === false) {
      identity.claudeExtraUsage = "disabled";
    }
    return identity;
  } catch {
    return null;
  }
}

export function resolveDefaultCodexHomePath(options?: {
  configuredPath?: string | null;
  homeOverride?: string;
}): string {
  if (options?.configuredPath?.trim()) {
    return expandHomePath(options.configuredPath.trim(), options.homeOverride);
  }
  if (!options?.homeOverride && process.env.CODEX_HOME?.trim()) {
    return expandHomePath(process.env.CODEX_HOME.trim());
  }
  return join(options?.homeOverride ?? homedir(), ".codex");
}

export function resolveDefaultClaudeConfigTarget(options?: {
  configuredPath?: string | null;
  homeOverride?: string;
}): { dir: string; isDefaultHome: boolean } {
  if (options?.configuredPath?.trim()) {
    return {
      dir: expandHomePath(options.configuredPath.trim(), options.homeOverride),
      isDefaultHome: false,
    };
  }
  if (!options?.homeOverride && process.env.CLAUDE_CONFIG_DIR?.trim()) {
    return {
      dir: expandHomePath(process.env.CLAUDE_CONFIG_DIR.trim()),
      isDefaultHome: false,
    };
  }
  return {
    dir: options?.homeOverride ?? homedir(),
    isDefaultHome: true,
  };
}

export interface DefaultHomeApiKeyInspection {
  isApiKey: boolean;
  hasCredentials: boolean;
}

/**
 * Check whether the default Codex (`~/.codex/auth.json`) or Claude (`~/.claude/settings.json`)
 * credential file configures a metered API key, returning booleans only (never secrets).
 * Follows symlinks to regular files in the user's default home (e.g. dotfiles managers).
 */
export async function inspectDefaultHomeApiKey(
  family: "codex" | "claude",
  options?: { configuredPath?: string | null; homeOverride?: string },
): Promise<DefaultHomeApiKeyInspection> {
  if (family === "codex") {
    const codexHome = resolveDefaultCodexHomePath(options);
    const parsed = await readDefaultHomeJsonFile(join(codexHome, "auth.json"));
    if (!parsed) return { isApiKey: false, hasCredentials: false };
    const classified = classifyCodexAuthDotJson(parsed);
    return { isApiKey: classified.isApiKey, hasCredentials: classified.hasCredentials };
  }

  const target = resolveDefaultClaudeConfigTarget(options);
  const settingsDir = target.isDefaultHome
    ? join(options?.homeOverride ?? homedir(), ".claude")
    : target.dir;
  const parsed = (await readDefaultHomeJsonFile(join(settingsDir, "settings.json"))) as {
    env?: Record<string, unknown>;
  } | null;
  if (hasClaudeSettingsApiCredential(parsed?.env)) {
    return { isApiKey: true, hasCredentials: true };
  }
  return { isApiKey: false, hasCredentials: false };
}

export interface IsolatedHomeInspection {
  authStatus: ProviderRuntimeMeta["authStatus"];
  hasApiKey: boolean;
  baseUrlHost: string | null;
  unsafePath: boolean;
  hasCredentialsFile?: boolean;
}

export async function inspectCodexIsolatedHome(
  isolatedHome: string,
  options?: { homeOverride?: string },
): Promise<IsolatedHomeInspection> {
  if (!(await verifyExistingPrivateDirNoSymlink(isolatedHome, options?.homeOverride))) {
    return {
      authStatus: "unauthenticated",
      hasApiKey: false,
      baseUrlHost: null,
      unsafePath: true,
      hasCredentialsFile: false,
    };
  }
  let authStatus: ProviderRuntimeMeta["authStatus"] = "unauthenticated";
  let hasApiKey = false;
  let baseUrlHost: string | null = null;
  let unsafePath = false;

  const authRead = await readRegularNonSymlinkFileDetailed(join(isolatedHome, "auth.json"));
  if (authRead.kind === "unsafe_symlink") {
    unsafePath = true;
    authStatus = "unauthenticated";
  } else if (authRead.kind === "ok") {
    try {
      const parsed = JSON.parse(authRead.content) as Record<string, unknown>;
      const classified = classifyCodexAuthDotJson(parsed);
      if (classified.isApiKey && classified.hasCredentials) {
        authStatus = "authenticated";
        hasApiKey = true;
      } else if (!classified.isApiKey && classified.hasCredentials) {
        authStatus = "authenticated";
      }
    } catch {
      authStatus = "unauthenticated";
    }
  }

  const tomlRead = await readRegularNonSymlinkFileDetailed(join(isolatedHome, "config.toml"));
  if (tomlRead.kind === "unsafe_symlink") {
    unsafePath = true;
  } else if (tomlRead.kind === "ok") {
    const match = tomlRead.content.match(/^\s*base_url\s*=\s*"([^"]+)"/m);
    if (match?.[1]) {
      baseUrlHost = extractUrlHost(match[1]);
    }
  }

  return {
    authStatus: unsafePath ? "unauthenticated" : authStatus,
    hasApiKey: unsafePath ? false : hasApiKey,
    baseUrlHost,
    unsafePath,
    hasCredentialsFile: authRead.kind === "ok",
  };
}

function isValidClaudeCredentialsJson(parsed: unknown): boolean {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
  const obj = parsed as Record<string, unknown>;
  const oauth =
    obj.claudeAiOauth && typeof obj.claudeAiOauth === "object" && !Array.isArray(obj.claudeAiOauth)
      ? (obj.claudeAiOauth as Record<string, unknown>)
      : null;
  if (oauth) {
    if (
      (typeof oauth.accessToken === "string" && oauth.accessToken.trim().length > 0) ||
      (typeof oauth.refreshToken === "string" && oauth.refreshToken.trim().length > 0)
    ) {
      return true;
    }
  }
  if (
    (typeof obj.accessToken === "string" && obj.accessToken.trim().length > 0) ||
    (typeof obj.oauthToken === "string" && obj.oauthToken.trim().length > 0)
  ) {
    return true;
  }
  return false;
}

export async function inspectClaudeIsolatedHome(
  isolatedHome: string,
  options?: { platform?: NodeJS.Platform; homeOverride?: string; skipDirCheck?: boolean },
): Promise<IsolatedHomeInspection> {
  if (!options?.skipDirCheck) {
    if (!(await verifyExistingPrivateDirNoSymlink(isolatedHome, options?.homeOverride))) {
      return {
        authStatus: "unauthenticated",
        hasApiKey: false,
        baseUrlHost: null,
        unsafePath: true,
        hasCredentialsFile: false,
      };
    }
  }
  const effectivePlatform = options?.platform ?? process.platform;
  let hasApiKey = false;
  let baseUrlHost: string | null = null;
  let hasSettingsAuth = false;

  const settingsRead = await readRegularNonSymlinkFileDetailed(join(isolatedHome, "settings.json"));
  if (settingsRead.kind === "unsafe_symlink") {
    return {
      authStatus: "unauthenticated",
      hasApiKey: false,
      baseUrlHost: null,
      unsafePath: true,
      hasCredentialsFile: false,
    };
  }
  if (settingsRead.kind === "ok") {
    try {
      const parsed = JSON.parse(settingsRead.content) as { env?: Record<string, unknown> };
      const env = parsed?.env;
      if (env && typeof env === "object") {
        if (hasClaudeSettingsApiCredential(env)) {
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

  const credsRead = await readRegularNonSymlinkFileDetailed(
    join(isolatedHome, ".credentials.json"),
  );
  if (credsRead.kind === "unsafe_symlink") {
    return {
      authStatus: "unauthenticated",
      hasApiKey: false,
      baseUrlHost,
      unsafePath: true,
      hasCredentialsFile: false,
    };
  }

  if (hasSettingsAuth) {
    return {
      authStatus: "authenticated",
      hasApiKey,
      baseUrlHost,
      unsafePath: false,
      hasCredentialsFile: true,
    };
  }

  // Never treat `.claude.json` alone as proof of authentication (failed logins still create it).
  // Require a regular non-symlink `.credentials.json` with real OAuth token fields.
  if (credsRead.kind === "ok") {
    try {
      const parsed = JSON.parse(credsRead.content);
      if (isValidClaudeCredentialsJson(parsed)) {
        return {
          authStatus: "authenticated",
          hasApiKey: false,
          baseUrlHost,
          unsafePath: false,
          hasCredentialsFile: true,
        };
      }
    } catch {
    }
    return {
      authStatus: "unauthenticated",
      hasApiKey: false,
      baseUrlHost,
      unsafePath: false,
      hasCredentialsFile: false,
    };
  }

  // On macOS, Claude Code stores per-CLAUDE_CONFIG_DIR credentials in Keychain without writing
  // `.credentials.json`, so missing file stays `unknown` until verified by `claude auth status`.
  return {
    authStatus:
      credsRead.kind === "unreadable" || effectivePlatform === "darwin"
        ? "unknown"
        : "unauthenticated",
    hasApiKey: false,
    baseUrlHost,
    unsafePath: false,
    hasCredentialsFile: false,
  };
}

export interface ClaudeAuthProbeResult {
  outcome: "authenticated" | "unauthenticated" | "error";
  authenticated: boolean;
  accountLabel: string | null;
  authMethod: string | null;
  subscriptionType: string | null;
  isMetered: boolean;
}

export type ExecClaudeAuthFn = (
  cmd: string,
  args: string[],
  options: { cwd: string; timeout: number; signal?: AbortSignal; env: Record<string, string> },
) => Promise<{ stdout: string; stderr: string }>;

export async function probeIsolatedClaudeAuth(
  claudeConfigDir: string,
  signal?: AbortSignal,
  options?: {
    homeOverride?: string;
    platform?: NodeJS.Platform;
    execClaude?: ExecClaudeAuthFn;
    skipDirCheck?: boolean;
  },
): Promise<ClaudeAuthProbeResult> {
  const emptyError: ClaudeAuthProbeResult = {
    outcome: "error",
    authenticated: false,
    accountLabel: null,
    authMethod: null,
    subscriptionType: null,
    isMetered: false,
  };
  const emptyUnauth: ClaudeAuthProbeResult = {
    outcome: "unauthenticated",
    authenticated: false,
    accountLabel: null,
    authMethod: null,
    subscriptionType: null,
    isMetered: false,
  };

  if (signal?.aborted) return emptyError;

  if (!options?.skipDirCheck) {
    const dirOk = await verifyExistingPrivateDirNoSymlink(claudeConfigDir, options?.homeOverride);
    if (!dirOk) return emptyUnauth;
  }
  const inspected = await inspectClaudeIsolatedHome(claudeConfigDir, {
    platform: options?.platform,
    homeOverride: options?.homeOverride,
    skipDirCheck: options?.skipDirCheck,
  });
  if (inspected.unsafePath) return emptyUnauth;

  const runner: ExecClaudeAuthFn =
    options?.execClaude ??
    ((cmd, args, opts) => execCommand(cmd, args, opts));

  let stdout = "";
  try {
    const res = await runner("claude", ["auth", "status", "--json"], {
      cwd: claudeConfigDir,
      timeout: CLAUDE_AUTH_PROBE_TIMEOUT_MS,
      signal,
      env: buildToolEnv(
        { CLAUDE_CONFIG_DIR: claudeConfigDir, NO_COLOR: "1" },
        CLAUDE_STRIP_AUTH_ENV_KEYS,
      ),
    });
    stdout = res.stdout ?? "";
  } catch (err) {
    if (signal?.aborted) return emptyError;
    const errStdout =
      err && typeof err === "object" && typeof (err as { stdout?: unknown }).stdout === "string"
        ? (err as { stdout: string }).stdout
        : "";
    if (!errStdout.trim()) {
      return emptyError;
    }
    stdout = errStdout;
  }

  let parsed: Record<string, unknown>;
  try {
    const raw = JSON.parse(stdout.trim());
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return emptyError;
    }
    parsed = raw as Record<string, unknown>;
  } catch {
    return emptyError;
  }

  if (parsed.loggedIn === false) {
    return emptyUnauth;
  }
  if (parsed.loggedIn !== true) {
    return emptyError;
  }

  // If the CLI reports the active configDirectory, verify it matches this isolated dir
  // so leaked default-account credentials can never pass verification.
  if (typeof parsed.configDirectory === "string" && parsed.configDirectory.trim()) {
    const [expectedKey, reportedKey] = await Promise.all([
      resolveCanonicalPathKey(claudeConfigDir),
      resolveCanonicalPathKey(parsed.configDirectory.trim()),
    ]);
    if (expectedKey !== reportedKey) {
      return emptyError;
    }
  }

  const authMethod =
    typeof parsed.authMethod === "string" && parsed.authMethod.trim()
      ? parsed.authMethod.trim()
      : null;
  const isMetered = Boolean(
    authMethod && /api[_-]?key|bedrock|vertex|foundry|third[_-]?party/i.test(authMethod),
  );
  const email =
    typeof parsed.email === "string" && parsed.email.trim() ? parsed.email.trim() : null;
  const subscriptionType =
    (typeof parsed.subscriptionType === "string" && parsed.subscriptionType.trim()) ||
    (typeof parsed.planType === "string" && parsed.planType.trim()) ||
    null;

  return {
    outcome: "authenticated",
    authenticated: true,
    accountLabel: isMetered ? null : email,
    authMethod,
    subscriptionType,
    isMetered,
  };
}

export async function probeIsolatedClaudeProfile(
  providerId: string,
  claudeConfigDir: string,
  signal?: AbortSignal,
  options?: {
    homeOverride?: string;
    platform?: NodeJS.Platform;
    execClaude?: ExecClaudeAuthFn;
    skipDirCheck?: boolean;
  },
): Promise<NormalizedUsageReport> {
  const probe = await probeIsolatedClaudeAuth(claudeConfigDir, signal, options);
  if (probe.outcome === "authenticated") {
    if (probe.isMetered) {
      return {
        sourceId: providerId,
        status: "available",
        planLabel: probe.authMethod ?? "apiKey",
        accountLabel: null,
        authStatus: "authenticated",
        billingHint: "metered",
        windows: [],
        balances: [],
      };
    }
    // Auth verified cleanly without live quota windows: keep authStatus="authenticated" separate from
    // quota availability (`status: "unavailable"`) so UI/login never falsely claims quota windows exist.
    return {
      sourceId: providerId,
      status: "unavailable",
      planLabel: probe.subscriptionType,
      accountLabel: probe.accountLabel,
      authStatus: "authenticated",
      windows: [],
      balances: [],
    };
  }
  if (probe.outcome === "unauthenticated") {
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

export async function inspectAntigravityIsolatedHome(
  accountDir: string,
  homeOverride?: string,
): Promise<{
  hasIsolatedCredentials: boolean;
  authStatus: ProviderRuntimeMeta["authStatus"];
  unsafePath?: boolean;
}> {
  const home = resolve(homeOverride ?? homedir());
  const absAccount = resolve(accountDir);
  const rel = relative(home, absAccount);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
    return { hasIsolatedCredentials: false, authStatus: "unauthenticated", unsafePath: true };
  }

  // Missing account/appData directories simply indicate an unauthenticated slot, whereas any
  // existing directory must pass unified private-directory checks (confinement, ownership, 0700, no symlink).
  try {
    await lstat(absAccount);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    return code !== "ENOENT"
      ? { hasIsolatedCredentials: false, authStatus: "unauthenticated", unsafePath: true }
      : { hasIsolatedCredentials: false, authStatus: "unauthenticated" };
  }
  if (!(await verifyExistingPrivateDirNoSymlink(absAccount, home))) {
    return { hasIsolatedCredentials: false, authStatus: "unauthenticated", unsafePath: true };
  }

  const geminiDir = join(absAccount, ".gemini");
  const appDataDir = join(geminiDir, AGY_APP_DATA_DIR_NAME);
  if (await isSameInode(geminiDir, join(home, ".gemini"))) {
    return { hasIsolatedCredentials: false, authStatus: "unauthenticated", unsafePath: true };
  }
  try {
    const geminiStat = await lstat(geminiDir);
    if (geminiStat.isSymbolicLink() || !geminiStat.isDirectory()) {
      return { hasIsolatedCredentials: false, authStatus: "unauthenticated", unsafePath: true };
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    return code !== "ENOENT"
      ? { hasIsolatedCredentials: false, authStatus: "unauthenticated", unsafePath: true }
      : { hasIsolatedCredentials: false, authStatus: "unauthenticated" };
  }
  try {
    await lstat(appDataDir);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    return code !== "ENOENT"
      ? { hasIsolatedCredentials: false, authStatus: "unauthenticated", unsafePath: true }
      : { hasIsolatedCredentials: false, authStatus: "unauthenticated" };
  }
  if (!(await verifyExistingPrivateDirNoSymlink(appDataDir, home))) {
    return { hasIsolatedCredentials: false, authStatus: "unauthenticated", unsafePath: true };
  }

  let names: string[];
  try {
    names = await readdir(appDataDir);
  } catch {
    return { hasIsolatedCredentials: false, authStatus: "unauthenticated" };
  }
  let foundValidToken = false;
  for (const name of names) {
    if (!AGY_OAUTH_TOKEN_FILE_RE.test(name)) continue;
    try {
      const st = await lstat(join(appDataDir, name));
      if (st.isSymbolicLink() || !st.isFile()) {
        return { hasIsolatedCredentials: false, authStatus: "unauthenticated", unsafePath: true };
      }
      if (st.size > 0) {
        foundValidToken = true;
      }
    } catch {
      return { hasIsolatedCredentials: false, authStatus: "unauthenticated", unsafePath: true };
    }
  }
  if (foundValidToken) {
    return { hasIsolatedCredentials: true, authStatus: "unknown" };
  }
  return { hasIsolatedCredentials: false, authStatus: "unauthenticated" };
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

export const PROBED_ACCOUNT_ID_SYMBOL = Symbol.for("paseo-smart-router.probedAccountId");

export function attachProbedAccountId(
  report: NormalizedUsageReport,
  accountId: string | null | undefined,
): NormalizedUsageReport {
  const clean = accountId?.trim() || null;
  if (!clean) return report;
  Object.defineProperty(report, PROBED_ACCOUNT_ID_SYMBOL, {
    value: clean,
    enumerable: false,
    configurable: true,
  });
  return report;
}

export function readProbedAccountId(report: NormalizedUsageReport): string | null {
  const symVal = (report as unknown as Record<symbol, unknown>)[PROBED_ACCOUNT_ID_SYMBOL];
  if (typeof symVal === "string" && symVal.trim()) return symVal.trim();
  const fieldVal = (report as NormalizedUsageReport & { _accountId?: unknown })._accountId;
  if (typeof fieldVal === "string" && fieldVal.trim()) return fieldVal.trim();
  return null;
}

export interface CodexProfileProbeDetailedResult {
  report: NormalizedUsageReport;
  accountId: string | null;
}

export async function probeIsolatedCodexProfile(
  providerId: string,
  codexHome: string,
  signal?: AbortSignal,
  options?: { homeOverride?: string; codexCommand?: string; now?: () => number },
): Promise<NormalizedUsageReport> {
  const res = await probeIsolatedCodexProfileWithIdentity(providerId, codexHome, signal, options);
  return attachProbedAccountId(res.report, res.accountId);
}

function parseUnixTimestampIso(raw: unknown): string | null {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return new Date(raw > 1e12 ? raw : raw * 1000).toISOString();
  }
  if (typeof raw === "string" && raw.trim()) {
    const ms = Date.parse(raw.trim());
    return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : null;
  }
  return null;
}

/**
 * Parses `account/rateLimits/read`'s `rateLimitResetCredits` summary cleanly:
 * - Preserves `credits: null` vs `[]`.
 * - Filters detail items strictly to `status === "available"` and unexpired (`expiresAt > nowMs`).
 * - Drops opaque backend credit IDs from the public output.
 */
export function parseCodexResetCreditsSummary(
  raw: unknown,
  nowMs: number,
): CodexResetCreditsSummary | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const rawCount =
    typeof obj.availableCount === "number"
      ? obj.availableCount
      : typeof obj.availableCount === "string" && /^\d+$/.test(obj.availableCount.trim())
        ? Number(obj.availableCount.trim())
        : null;
  if (rawCount === null || !Number.isFinite(rawCount) || rawCount < 0) return null;
  const reportedCount = Math.floor(rawCount);

  if (obj.credits === null || obj.credits === undefined) {
    return {
      availableCount: reportedCount,
      credits: null,
      earliestExpiresAt: null,
    };
  }
  if (!Array.isArray(obj.credits)) {
    return {
      availableCount: reportedCount,
      credits: null,
      earliestExpiresAt: null,
    };
  }

  const availableItems: CodexResetCreditItem[] = [];
  let expiredAvailableCount = 0;
  let earliestMs = Number.POSITIVE_INFINITY;
  let earliestIso: string | null = null;

  for (const entry of obj.credits) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const item = entry as Record<string, unknown>;
    if (item.status !== "available") continue;
    const expiresAtIso = parseUnixTimestampIso(item.expiresAt);
    const expiresAtMs = expiresAtIso ? Date.parse(expiresAtIso) : null;
    if (expiresAtMs !== null && Number.isFinite(expiresAtMs) && expiresAtMs <= nowMs) {
      expiredAvailableCount += 1;
      continue;
    }
    if (expiresAtMs !== null && Number.isFinite(expiresAtMs) && expiresAtMs < earliestMs) {
      earliestMs = expiresAtMs;
      earliestIso = expiresAtIso;
    }
    const resetType = item.resetType === "codexRateLimits" ? "codexRateLimits" : "unknown";
    availableItems.push({
      resetType,
      grantedAt: parseUnixTimestampIso(item.grantedAt),
      expiresAt: expiresAtIso,
      title: typeof item.title === "string" && item.title.trim() ? item.title.trim().slice(0, 120) : null,
      description:
        typeof item.description === "string" && item.description.trim()
          ? item.description.trim().slice(0, 240)
          : null,
    });
  }

  // If the backend returned a full non-capped list where every available entry is already expired,
  // reduce count accordingly; otherwise preserve `reportedCount` minus locally verified expiries.
  const effectiveCount = Math.max(0, reportedCount - expiredAvailableCount);
  return {
    availableCount: effectiveCount,
    credits: availableItems,
    earliestExpiresAt: earliestIso,
  };
}

/**
 * Extracts non-Spark specialty rate-limit windows from `rateLimitsByLimitId` (excluding the
 * default `codex` bucket and all Spark buckets). Windows are prefixed with `<limitId>:` so
 * `isSpecialtyQuotaWindow` strictly excludes them from general subscription routing eligibility.
 */
export function parseCodexAdditionalRateLimitWindows(
  rateLimitsByLimitId: unknown,
): NormalizedUsageWindow[] {
  if (!rateLimitsByLimitId || typeof rateLimitsByLimitId !== "object" || Array.isArray(rateLimitsByLimitId)) {
    return [];
  }
  const out: NormalizedUsageWindow[] = [];
  const seenIds = new Set<string>();

  for (const [rawKey, rawVal] of Object.entries(rateLimitsByLimitId as Record<string, unknown>)) {
    if (!rawVal || typeof rawVal !== "object" || Array.isArray(rawVal)) continue;
    const snap = rawVal as Record<string, unknown>;
    const outerKey = rawKey.trim();
    const innerLimitId = typeof snap.limitId === "string" && snap.limitId.trim() ? snap.limitId.trim() : null;
    const limitId = innerLimitId || outerKey;
    const limitName =
      typeof snap.limitName === "string" && snap.limitName.trim() ? snap.limitName.trim() : null;
    const normalModelSlug =
      typeof snap.normalModelSlug === "string" && snap.normalModelSlug.trim()
        ? snap.normalModelSlug.trim()
        : null;
    if (!limitId || limitId.toLowerCase() === "codex" || outerKey.toLowerCase() === "codex") continue;
    if (
      isSparkRateLimitBucket({ limitId: outerKey, limitName, normalModelSlug }) ||
      isSparkRateLimitBucket({ limitId: innerLimitId, limitName, normalModelSlug })
    ) {
      continue;
    }

    const safePrefix = limitId.toLowerCase().replace(/[^a-z0-9._-]+/g, "_");
    const displayName = limitName || limitId;
    for (const [slotKey, fallback] of [
      ["primary", "primary"],
      ["secondary", "secondary"],
    ] as const) {
      const parsed = parseCodexRateLimitWindow(
        snap[slotKey] as Record<string, unknown> | undefined,
        fallback,
      );
      if (!parsed) continue;
      const scopedId = `${safePrefix}:${parsed.id}`;
      if (seenIds.has(scopedId)) continue;
      seenIds.add(scopedId);
      out.push({
        ...parsed,
        id: scopedId,
        label: `${displayName} · ${parsed.label}`,
      });
    }
  }

  return out;
}

export async function probeIsolatedCodexProfileWithIdentity(
  providerId: string,
  codexHome: string,
  signal?: AbortSignal,
  options?: {
    homeOverride?: string;
    codexCommand?: string;
    now?: () => number;
    allowSymlink?: boolean;
  },
): Promise<CodexProfileProbeDetailedResult> {
  const nowFn = options?.now ?? Date.now;
  if (signal?.aborted) {
    return {
      accountId: null,
      report: {
        sourceId: providerId,
        status: "unavailable",
        planLabel: null,
        accountLabel: null,
        authStatus: "unknown",
        windows: [],
        balances: [],
      },
    };
  }
  if (!options?.allowSymlink) {
    const dirOk = await verifyExistingPrivateDirNoSymlink(codexHome, options?.homeOverride);
    if (!dirOk) {
      return {
        accountId: null,
        report: {
          sourceId: providerId,
          status: "unavailable",
          planLabel: null,
          accountLabel: null,
          authStatus: "unauthenticated",
          windows: [],
          balances: [],
        },
      };
    }
    const authPath = join(codexHome, "auth.json");
    const authStat = await lstat(authPath).catch(() => null);
    if (!authStat || authStat.isSymbolicLink() || !authStat.isFile()) {
      return {
        accountId: null,
        report: {
          sourceId: providerId,
          status: "unavailable",
          planLabel: null,
          accountLabel: null,
          authStatus: "unauthenticated",
          windows: [],
          balances: [],
        },
      };
    }
  } else {
    const authFile = await readDefaultHomeJsonFile(join(codexHome, "auth.json"));
    if (!authFile) {
      return {
        accountId: null,
        report: {
          sourceId: providerId,
          status: "unavailable",
          planLabel: null,
          accountLabel: null,
          authStatus: "unauthenticated",
          windows: [],
          balances: [],
        },
      };
    }
  }

  return new Promise<CodexProfileProbeDetailedResult>((resolveProbe) => {
    const child = spawn(options?.codexCommand ?? "codex", ["app-server", "--stdio"], {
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
      finish(
        {
          sourceId: providerId,
          status: "unavailable",
          planLabel: null,
          accountLabel: null,
          authStatus: "unknown",
          windows: [],
          balances: [],
        },
        null,
      );
    };

    const finish = (report: NormalizedUsageReport, accountId: string | null = null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      cleanupChild();
      resolveProbe({ report, accountId });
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

      const workspaceRouting =
        accountResult?.workspaceRouting && typeof accountResult.workspaceRouting === "object"
          ? (accountResult.workspaceRouting as Record<string, unknown>)
          : null;
      const probedAccountId =
        (typeof limitsResult?.accountId === "string" && limitsResult.accountId.trim()) ||
        (typeof workspaceRouting?.chatgptAccountId === "string" &&
          workspaceRouting.chatgptAccountId.trim()) ||
        (typeof acct.accountId === "string" && acct.accountId.trim()) ||
        null;

      if (acct.type === "apiKey") {
        finish(
          {
            sourceId: providerId,
            status: "available",
            planLabel: "apiKey",
            accountLabel: null,
            authStatus: "authenticated",
            billingHint: "metered",
            observedAt: new Date(nowFn()).toISOString(),
            windows: [],
            balances: [],
          },
          null,
        );
        return;
      }

      if (limitsError) {
        finish(
          {
            sourceId: providerId,
            status: "error",
            planLabel: typeof acct.planType === "string" ? acct.planType.trim() || null : null,
            accountLabel: typeof acct.email === "string" ? acct.email.trim() || null : null,
            authStatus: "authenticated",
            windows: [],
            balances: [],
          },
          probedAccountId,
        );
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

      // Attach resetCredits and non-Spark specialty windows ONLY when the backend explicitly
      // returned a verified `accountId` for this response.
      const additionalWindows = probedAccountId
        ? parseCodexAdditionalRateLimitWindows(limitsResult?.rateLimitsByLimitId)
        : [];
      for (const extraWin of additionalWindows) {
        if (!windows.some((w) => w.id === extraWin.id)) {
          windows.push(extraWin);
        }
      }

      const resetCredits = probedAccountId
        ? parseCodexResetCreditsSummary(limitsResult?.rateLimitResetCredits, nowFn())
        : null;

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

      finish(
        {
          sourceId: providerId,
          status: "available",
          planLabel: planLabel || null,
          accountLabel: email,
          authStatus: "authenticated",
          observedAt: new Date(nowFn()).toISOString(),
          ...(hasUnknownCredits ? { hasUnknownCredits: true } : {}),
          ...(resetCredits ? { resetCredits } : {}),
          windows,
          balances,
        },
        probedAccountId,
      );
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

const agyEnvelope = z.object({
  status: z.literal("SUCCESS"),
  num_turns: z.literal(0),
  command: z.object({
    name: z.literal("usage"),
    data: z.object({ groups: z.array(z.object({ buckets: z.array(z.unknown()) })) }),
  }),
});

const agyWeeklyBucket = z.object({
  id: z.enum(["gemini-weekly", "3p-weekly"]),
  disabled: z.boolean().optional(),
  window: z.literal("weekly"),
  remaining_fraction: z.number().min(0).max(1),
  reset_time: z.string().nullish(),
});

const agyFiveHourBucket = z.object({
  id: z.enum(["gemini-5h", "3p-5h"]),
  disabled: z.boolean().optional(),
  window: z.literal("5h"),
  remaining_fraction: z.number().min(0).max(1).optional(),
  reset_time: z.string().nullish(),
});

export function parseAntigravityUsagePayload(
  raw: unknown,
): { windows: NormalizedUsageWindow[]; accountLabel: null } {
  const result = agyEnvelope.safeParse(raw);
  const windows: NormalizedUsageWindow[] = [];
  if (!result.success) return { windows, accountLabel: null };
  const buckets = result.data.command.data.groups.flatMap((group) => group.buckets);
  for (const pool of ["gemini", "3p"] as const) {
    const weeklyId = `${pool}-weekly`;
    const sessionId = `${pool}-5h`;
    const weeklyMatches = buckets.filter(
      (b) => b && typeof b === "object" && "id" in b && b.id === weeklyId,
    );
    const sessionMatches = buckets.filter(
      (b) => b && typeof b === "object" && "id" in b && b.id === sessionId,
    );
    if (weeklyMatches.length !== 1 || sessionMatches.length > 1) continue;

    const weeklyParsed = agyWeeklyBucket.safeParse(weeklyMatches[0]);
    if (!weeklyParsed.success || weeklyParsed.data.disabled) continue;

    let sessionWindow: NormalizedUsageWindow | null = null;
    let fiveHourDisabled = false;
    if (sessionMatches.length === 1) {
      const sessionParsed = agyFiveHourBucket.safeParse(sessionMatches[0]);
      if (!sessionParsed.success) continue;
      if (sessionParsed.data.disabled) {
        fiveHourDisabled = true;
      } else {
        if (typeof sessionParsed.data.remaining_fraction !== "number") continue;
        const remainingPct = sessionParsed.data.remaining_fraction * 100;
        sessionWindow = {
          id: sessionId,
          label: `${pool === "gemini" ? "Gemini" : "Claude / GPT"} · 5h`,
          usedPct: 100 - remainingPct,
          remainingPct,
          resetsAt: parseAntigravityResetTime(sessionParsed.data.reset_time),
          durationSeconds: 18_000,
        };
      }
    } else if (pool === "gemini" && weeklyParsed.data.remaining_fraction > 0) {
      // A missing Gemini 5h limit on a non-exhausted pool must not let its healthy sibling authorize a route.
      continue;
    }

    const weeklyRemainingPct = weeklyParsed.data.remaining_fraction * 100;
    const weeklyWindow: NormalizedUsageWindow = {
      id: weeklyId,
      label: `${pool === "gemini" ? "Gemini" : "Claude / GPT"} · weekly`,
      usedPct: 100 - weeklyRemainingPct,
      remainingPct: weeklyRemainingPct,
      resetsAt: parseAntigravityResetTime(weeklyParsed.data.reset_time),
      durationSeconds: 604_800,
      ...(fiveHourDisabled ? { fiveHourDisabled: true } : {}),
    };
    windows.push(weeklyWindow);
    if (sessionWindow) windows.push(sessionWindow);
  }
  return { windows, accountLabel: null };
}

export interface AntigravityReader {
  identity(home: string, isolated: boolean, signal?: AbortSignal): Promise<string | null>;
  usage(home: string, isolated: boolean, signal?: AbortSignal): Promise<NormalizedUsageWindow[]>;
}

const NO_BROWSER_SHIM_CONTENT = "#!/bin/sh\nexit 126\n";
const NO_BROWSER_SHIM_NAMES = ["open", "xdg-open"] as const;
const UNSAFE_PATH_CHARS_RE = /[\0\r\n]/;

function assertSafeShimPath(dirPath: string): void {
  if (!isAbsolute(dirPath) || dirPath.includes(delimiter) || UNSAFE_PATH_CHARS_RE.test(dirPath)) {
    throw new Error("No-browser guardrail path is invalid or contains PATH delimiter");
  }
}

async function ensurePrivateNonSymlinkDir(dirPath: string): Promise<void> {
  assertSafeShimPath(dirPath);
  const uid = typeof process.getuid === "function" ? process.getuid() : null;
  let st;
  try {
    st = await lstat(dirPath);
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
      await mkdir(dirPath, { recursive: true, mode: 0o700 });
      st = await lstat(dirPath);
    } else {
      throw error;
    }
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error("No-browser guardrail directory must be a real non-symlink directory");
  }
  if (uid !== null && st.uid !== uid) {
    throw new Error("No-browser guardrail directory must be owned by the current user");
  }
  if ((st.mode & 0o777) !== 0o700) {
    await chmod(dirPath, 0o700);
    st = await lstat(dirPath);
    if (st.isSymbolicLink() || !st.isDirectory() || (st.mode & 0o777) !== 0o700) {
      throw new Error("No-browser guardrail directory must enforce exact 0700 permissions");
    }
  }
}

async function verifyShimFileNoFollow(target: string, uid: number | null): Promise<boolean> {
  const flags =
    constants.O_RDONLY | (typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0);
  let fh: Awaited<ReturnType<typeof open>> | null = null;
  try {
    fh = await open(target, flags);
    const st = await fh.stat();
    if (!st.isFile()) return false;
    if (uid !== null && st.uid !== uid) return false;
    if ((st.mode & 0o777) !== 0o700) return false;
    if (st.size !== Buffer.byteLength(NO_BROWSER_SHIM_CONTENT, "utf8")) return false;
    const content = await fh.readFile("utf8");
    return content === NO_BROWSER_SHIM_CONTENT;
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
      return false;
    }
    throw error;
  } finally {
    await fh?.close().catch(() => {});
  }
}

/**
 * Prepares and verifies a private 0700 directory containing `open` and `xdg-open` no-op shims
 * (exit 126) so background quota probes can never launch a desktop browser during locked-keychain
 * or unauthenticated wakeups while keeping system Keychain tools (e.g. `/usr/bin/security`) intact.
 * Fails closed (throws) on POSIX whenever the guardrail cannot be established.
 */
export async function ensureNoBrowserBinDir(): Promise<string | null> {
  if (process.platform === "win32") return null;
  const uid = typeof process.getuid === "function" ? process.getuid() : null;
  const pluginDataDir = resolvePluginDataDir();
  await ensurePrivateNonSymlinkDir(pluginDataDir);
  const shimDir = join(pluginDataDir, "no-browser-bin");
  await ensurePrivateNonSymlinkDir(shimDir);

  for (const name of NO_BROWSER_SHIM_NAMES) {
    const target = join(shimDir, name);
    if (await verifyShimFileNoFollow(target, uid)) {
      continue;
    }
    const existing = await lstat(target).catch(() => null);
    if (existing && (existing.isSymbolicLink() || !existing.isFile())) {
      throw new Error(`No-browser guardrail shim path is unsafe: ${name}`);
    }
    const tmp = join(shimDir, `.${name}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
    let fh: Awaited<ReturnType<typeof open>> | null = null;
    try {
      fh = await open(tmp, "wx", 0o700);
      await fh.writeFile(NO_BROWSER_SHIM_CONTENT, "utf8");
      await fh.chmod(0o700);
      await fh.close();
      fh = null;
      await rename(tmp, target);
    } catch (error) {
      if (fh) await fh.close().catch(() => {});
      await rm(tmp, { force: true }).catch(() => {});
      throw error;
    }
    if (!(await verifyShimFileNoFollow(target, uid))) {
      throw new Error(`No-browser guardrail shim verification failed: ${name}`);
    }
  }
  return shimDir;
}

export async function buildAgyProbeEnv(
  home: string,
  isolated: boolean,
): Promise<Record<string, string>> {
  const env: Record<string, string> = {
    HOME: home,
    USERPROFILE: home,
    BROWSER: "",
    NO_BROWSER: "1",
  };
  const inherited = buildToolEnv();
  const keys = ["PATH", "USER", "USERNAME", "LOGNAME", "LANG", "LC_ALL", "TMPDIR", "TEMP", "TMP", "SystemRoot", "PATHEXT"];
  if (isolated) {
    env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = "1";
  } else {
    keys.push("SSH_CLIENT", "SSH_TTY", "SSH_CONNECTION", "AGY_CLI_FORCE_FILE_TOKEN_STORAGE",
      "DBUS_SESSION_BUS_ADDRESS", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_RUNTIME_DIR", "APPDATA", "LOCALAPPDATA");
  }
  for (const key of keys) {
    if (inherited[key]) env[key] = inherited[key];
  }
  const noBrowserBinDir = await ensureNoBrowserBinDir();
  if (process.platform !== "win32") {
    if (!noBrowserBinDir) {
      throw new Error("No-browser guardrail directory unavailable");
    }
    env.PATH = env.PATH ? `${noBrowserBinDir}${delimiter}${env.PATH}` : noBrowserBinDir;
  }
  return env;
}

async function agyProbeOptions(home: string, isolated: boolean, timeout: number, signal?: AbortSignal) {
  const env = await buildAgyProbeEnv(home, isolated);
  return { cwd: home, env, signal, timeout, maxBuffer: MAX_PROBE_STDOUT_BYTES };
}

const loginKey = randomBytes(32);

export function createAntigravityReader(agyCommand = "agy"): AntigravityReader {
  return {
    async identity(home, isolated, signal) {
      const result = await execCommand(
        agyCommand,
        ["login", "--status"],
        await agyProbeOptions(home, isolated, 5_000, signal),
      );
      const login = /Signed in as\s+([^\s(]+@[^\s(]+)/i.exec(result.stdout)?.[1];
      if (!login) return null;
      const persistent = await derivePersistentAntigravityIdentity(login).catch(() => null);
      if (persistent) return persistent.identity;
      return `ephemeral:${createHmac("sha256", loginKey).update(login.toLowerCase()).digest("hex")}`;
    },
    async usage(home, isolated, signal) {
      const result = await execCommand(
        agyCommand,
        ["--settings", AGY_SESSION_SETTINGS, "usage", "--json"],
        await agyProbeOptions(home, isolated, 10_000, signal),
      );
      return parseAntigravityUsagePayload(JSON.parse(result.stdout)).windows;
    },
  };
}

export const antigravityReader: AntigravityReader = createAntigravityReader();

// Login verification is separate from the quota read triggered by a successful login.
export async function probeIsolatedAntigravityProfile(
  providerId: string,
  accountDir: string,
  signal?: AbortSignal,
  options?: { homeOverride?: string },
): Promise<NormalizedUsageReport> {
  const inspected = await inspectAntigravityIsolatedHome(accountDir, options?.homeOverride);
  const identity = inspected.hasIsolatedCredentials && !signal?.aborted
    ? await antigravityReader.identity(accountDir, true, signal).catch(() => null)
    : null;
  return {
    sourceId: providerId,
    status: "unavailable",
    planLabel: null,
    accountLabel: null,
    authStatus: identity && !signal?.aborted ? "authenticated" : "unauthenticated",
    windows: [],
    balances: [],
  };
}

export async function probeExtendedProfileUsages(
  metaList: readonly ProviderRuntimeMeta[],
  availableSourceIds: ReadonlySet<string>,
  options?: {
    disabledFamilies?: ReadonlySet<ProviderBaseFamily> | readonly ProviderBaseFamily[];
    signal?: AbortSignal;
    homeOverride?: string;
    probeCodex?: (
      providerId: string,
      codexHome: string,
      signal?: AbortSignal,
    ) => Promise<NormalizedUsageReport>;
    probeClaude?: (
      providerId: string,
      claudeConfigDir: string,
      signal?: AbortSignal,
    ) => Promise<NormalizedUsageReport>;
  },
): Promise<NormalizedUsageReport[]> {
  const targets = metaList.filter(
    (m) =>
      m.enabled &&
      !m.familyDisabledOnHost &&
      !isFamilyDisabled(m.baseFamily, options?.disabledFamilies) &&
      m.isCustomProfile &&
      m.baseFamily !== "better-paseo-antigravity" &&
      !m.hasApiKeyEnv &&
      m.billingMode !== "metered" &&
      Boolean(m.isolatedHomePath) &&
      !availableSourceIds.has(m.id),
  );
  if (targets.length === 0) return [];

  const runCodex =
    options?.probeCodex ??
    ((id, dir, sig) =>
      probeIsolatedCodexProfile(id, dir, sig, { homeOverride: options?.homeOverride }));
  const runClaude =
    options?.probeClaude ??
    ((id, dir, sig) =>
      probeIsolatedClaudeProfile(id, dir, sig, { homeOverride: options?.homeOverride }));

  const settled = await Promise.allSettled(
    targets.map((meta) => {
      if (meta.baseFamily === "codex" && meta.isolatedHomePath) {
        return runCodex(meta.id, meta.isolatedHomePath, options?.signal);
      }
      if (meta.baseFamily === "claude" && meta.isolatedHomePath) {
        return runClaude(meta.id, meta.isolatedHomePath, options?.signal);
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

export interface CodexExtrasProbeResult {
  sourceId: string;
  accountId: string | null;
  resetCredits: CodexResetCreditsSummary | null;
  additionalWindows: NormalizedUsageWindow[];
  observedAt: string | null;
}

/**
 * Probes Codex `account/rateLimits/read` extras (`rateLimitResetCredits` + non-Spark additional
 * `rateLimitsByLimitId` windows) for enabled non-metered Codex slots (default + custom) whose
 * base usage came from Paseo CLI rather than a direct `probeExtendedProfileUsages` run.
 */
export async function probeCodexExtrasForSlots(
  metaList: readonly ProviderRuntimeMeta[],
  alreadyProbedSourceIds: ReadonlySet<string>,
  options?: {
    disabledFamilies?: ReadonlySet<ProviderBaseFamily> | readonly ProviderBaseFamily[];
    inspectDefaultHome?: boolean;
    homeOverride?: string;
    signal?: AbortSignal;
    probeWithIdentity?: (
      providerId: string,
      codexHome: string,
      signal?: AbortSignal,
      opts?: { homeOverride?: string; allowSymlink?: boolean },
    ) => Promise<CodexProfileProbeDetailedResult>;
  },
): Promise<CodexExtrasProbeResult[]> {
  if (isFamilyDisabled("codex", options?.disabledFamilies)) return [];
  const targets: Array<{ id: string; codexHome: string; allowSymlink: boolean }> = [];
  const seen = new Set<string>();

  for (const meta of metaList) {
    if (
      meta.baseFamily !== "codex" ||
      !meta.enabled ||
      meta.familyDisabledOnHost ||
      meta.hasApiKeyEnv ||
      meta.billingMode === "metered" ||
      meta.authStatus === "unauthenticated" ||
      alreadyProbedSourceIds.has(meta.id) ||
      seen.has(meta.id)
    ) {
      continue;
    }
    if (meta.isolatedHomePath) {
      seen.add(meta.id);
      targets.push({ id: meta.id, codexHome: meta.isolatedHomePath, allowSymlink: false });
    } else if (meta.id === "codex" && options?.inspectDefaultHome !== false) {
      seen.add("codex");
      targets.push({
        id: "codex",
        codexHome: resolveDefaultCodexHomePath({ homeOverride: options?.homeOverride }),
        allowSymlink: true,
      });
    }
  }

  if (
    !seen.has("codex") &&
    !alreadyProbedSourceIds.has("codex") &&
    options?.inspectDefaultHome !== false &&
    !metaList.some((m) => m.id === "codex")
  ) {
    targets.push({
      id: "codex",
      codexHome: resolveDefaultCodexHomePath({ homeOverride: options?.homeOverride }),
      allowSymlink: true,
    });
  }

  if (targets.length === 0) return [];

  const runner =
    options?.probeWithIdentity ??
    ((id, dir, sig, opts) => probeIsolatedCodexProfileWithIdentity(id, dir, sig, opts));

  const settled = await Promise.allSettled(
    targets.map(async (target) => {
      const res = await runner(target.id, target.codexHome, options?.signal, {
        homeOverride: options?.homeOverride,
        allowSymlink: target.allowSymlink,
      });
      if (res.report.status !== "available" || res.report.billingHint === "metered") {
        return null;
      }
      const additionalWindows = res.report.windows.filter((w) => w.id.includes(":"));
      if (!res.report.resetCredits && additionalWindows.length === 0) return null;
      return {
        sourceId: target.id,
        accountId: res.accountId,
        resetCredits: res.report.resetCredits ?? null,
        additionalWindows,
        observedAt: res.report.observedAt ?? null,
      } satisfies CodexExtrasProbeResult;
    }),
  );

  const out: CodexExtrasProbeResult[] = [];
  for (const item of settled) {
    if (item.status === "fulfilled" && item.value) {
      out.push(item.value);
    }
  }
  return out;
}
