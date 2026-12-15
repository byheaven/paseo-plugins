import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  access,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  symlink,
} from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { execCommand } from "@getpaseo/plugin/server";
import {
  inferBaseFamilyFromId,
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
const AGY_PROBE_TIMEOUT_MS = 7_000;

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

function buildToolEnv(extra?: Record<string, string>): Record<string, string> {
  const home = homedir();
  const extraPath = [`${home}/.local/bin`, "/opt/homebrew/bin", "/usr/local/bin"].join(":");
  const basePath = process.env.PATH ?? "/usr/bin:/bin";
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (typeof v === "string") env[k] = v;
  }
  env.PATH = `${extraPath}:${basePath}`;
  if (extra) {
    for (const [k, v] of Object.entries(extra)) {
      env[k] = v;
    }
  }
  return env;
}

function expandHomePath(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === "~") return homedir();
  if (trimmed.startsWith("~/")) return resolve(homedir(), trimmed.slice(2));
  return resolve(trimmed);
}

async function resolveConfinedIsolatedDir(rawInput: string | undefined, slotId: string): Promise<string> {
  const home = resolve(homedir());
  const requested = rawInput?.trim() || `~/.${slotId}`;
  const resolved = expandHomePath(requested);
  const rel = relative(home, resolved);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error("隔离目录必须位于当前用户主目录下，不允许越界到外部路径。");
  }
  const topSegment = rel.split(/[\\/]/)[0] ?? "";
  if (FORBIDDEN_ISOLATED_DIR_NAMES.has(topSegment)) {
    throw new Error(`不允许复用保留目录「~/${topSegment}」，请使用独立的隔离目录名称。`);
  }

  // Reject symlinks along existing path components and reject non-empty existing directories on create.
  try {
    const st = await lstat(resolved);
    if (st.isSymbolicLink()) {
      throw new Error(`目标路径「${resolved}」是符号链接，请改用新的私有目录。`);
    }
    if (!st.isDirectory()) {
      throw new Error(`目标路径「${resolved}」已存在且不是目录。`);
    }
    const items = await readdir(resolved);
    if (items.length > 0) {
      throw new Error(`隔离目录「${resolved}」已存在且非空，请换一个新的目录避免覆盖现有凭据。`);
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code !== "ENOENT") {
      throw err;
    }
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

async function inspectCodexIsolatedHome(isolatedHome: string): Promise<{
  authStatus: ProviderRuntimeMeta["authStatus"];
  hasApiKey: boolean;
  baseUrlHost: string | null;
}> {
  let authStatus: ProviderRuntimeMeta["authStatus"] = "unauthenticated";
  let hasApiKey = false;
  let baseUrlHost: string | null = null;

  try {
    const rawAuth = await readFile(join(isolatedHome, "auth.json"), "utf8");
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

  try {
    const rawToml = await readFile(join(isolatedHome, "config.toml"), "utf8");
    const match = rawToml.match(/^\s*base_url\s*=\s*"([^"]+)"/m);
    if (match?.[1]) {
      baseUrlHost = extractUrlHost(match[1]);
    }
  } catch {
  }

  return { authStatus, hasApiKey, baseUrlHost };
}

async function inspectClaudeIsolatedHome(isolatedHome: string): Promise<{
  authStatus: ProviderRuntimeMeta["authStatus"];
  hasApiKey: boolean;
  baseUrlHost: string | null;
}> {
  let hasApiKey = false;
  let baseUrlHost: string | null = null;
  let hasSettingsAuth = false;

  try {
    const rawSettings = await readFile(join(isolatedHome, "settings.json"), "utf8");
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

  if (hasSettingsAuth) {
    return { authStatus: "authenticated", hasApiKey, baseUrlHost };
  }

  const hasCreds =
    (await fileExists(join(isolatedHome, ".credentials.json"))) ||
    (await fileExists(join(isolatedHome, ".claude.json")));
  return {
    authStatus: hasCreds ? "authenticated" : "unauthenticated",
    hasApiKey: false,
    baseUrlHost,
  };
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
    const isolatedHomeRaw =
      (typeof env.CODEX_HOME === "string" ? env.CODEX_HOME : undefined) ??
      (typeof env.CLAUDE_CONFIG_DIR === "string" ? env.CLAUDE_CONFIG_DIR : undefined) ??
      (typeof env.GEMINI_HOME === "string" ? env.GEMINI_HOME : undefined) ??
      (typeof env.ANTIGRAVITY_HOME === "string" ? env.ANTIGRAVITY_HOME : undefined);
    const isolatedHomePath = isolatedHomeRaw ? expandHomePath(isolatedHomeRaw) : null;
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
    } else if (baseFamily === "better-paseo-antigravity" && isolatedHomePath) {
      const exists = await fileExists(isolatedHomePath);
      if (!exists) {
        authStatus = "unauthenticated";
      } else {
        const files = await readdir(isolatedHomePath).catch(() => []);
        authStatus = files.length === 0 ? "unauthenticated" : "unknown";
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
): Promise<NormalizedUsageReport> {
  const authPath = join(codexHome, "auth.json");
  if (!(await fileExists(authPath))) {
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
      env: buildToolEnv({ CODEX_HOME: codexHome }),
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

    const finish = (report: NormalizedUsageReport) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanupChild();
      resolveProbe(report);
    };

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

export async function probeIsolatedAntigravityProfile(
  providerId: string,
  homePath: string,
): Promise<NormalizedUsageReport> {
  try {
    const res = await execCommand("agy", ["usage", "--json"], {
      timeout: AGY_PROBE_TIMEOUT_MS,
      env: buildToolEnv({ GEMINI_HOME: homePath, ANTIGRAVITY_HOME: homePath }),
    });
    if (!res.stdout.trim()) {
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
    const parsed = JSON.parse(res.stdout) as Record<string, unknown>;
    const buckets = Array.isArray(parsed.buckets) ? parsed.buckets : [];
    const windows: NormalizedUsageWindow[] = [];
    for (const raw of buckets) {
      if (!raw || typeof raw !== "object") continue;
      const b = raw as Record<string, unknown>;
      const remFrac =
        typeof b.remaining_fraction === "number" && Number.isFinite(b.remaining_fraction)
          ? b.remaining_fraction
          : null;
      if (remFrac === null) continue;
      const poolName = String(b.pool ?? b.label ?? b.id ?? "").toLowerCase();
      const is3p = /claude|gpt|3p|non.?gemini/i.test(poolName);
      const isWeekly = /week|7d/i.test(poolName);
      const id = `${is3p ? "3p" : "gemini"}-${isWeekly ? "weekly" : "5h"}`;
      const remainingPct = Math.max(0, Math.min(100, remFrac * 100));
      windows.push({
        id,
        label: String(b.label ?? id),
        usedPct: Math.max(0, Math.min(100, 100 - remainingPct)),
        remainingPct,
        resetsAt: typeof b.reset_time === "string" ? b.reset_time : null,
        durationSeconds: isWeekly ? 604800 : 18000,
      });
    }
    return {
      sourceId: providerId,
      status: windows.length > 0 ? "available" : "unavailable",
      planLabel: null,
      accountLabel: typeof parsed.email === "string" ? parsed.email : null,
      authStatus: windows.length > 0 ? "authenticated" : "unauthenticated",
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
  await mkdir(targetDir, { recursive: true, mode: 0o700 });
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
  await mkdir(targetDir, { recursive: true, mode: 0o700 });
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
    let loginHint: string | null = null;
    let extraRestartRequired = false;

    if (input.extendsProvider === "codex") {
      const targetHome = await resolveConfinedIsolatedDir(input.isolatedHomePath, input.id);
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
      const targetHome = await resolveConfinedIsolatedDir(input.isolatedHomePath, input.id);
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
      const prefix = "better-paseo-antigravity-";
      if (!input.id.startsWith(prefix) || !/^[a-z0-9][a-z0-9-]*$/.test(input.id.slice(prefix.length))) {
        throw new Error(
          `Antigravity 隔离槽位 ID 必须以 "${prefix}" 开头（例如 better-paseo-antigravity-alt）。`,
        );
      }
      const targetHome = await resolveConfinedIsolatedDir(input.isolatedHomePath, input.id);
      await mkdir(targetHome, { recursive: true, mode: 0o700 });
      env.GEMINI_HOME = targetHome;
      env.ANTIGRAVITY_HOME = targetHome;
      loginHint = `GEMINI_HOME=${shellQuote(targetHome)} agy login`;
      extraRestartRequired = true;
    }

    const nextEntry: Record<string, unknown> = {
      ...(input.extendsProvider === "better-paseo-antigravity"
        ? {}
        : { extends: input.extendsProvider }),
      label: input.label,
      enabled: input.enabled ?? true,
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
