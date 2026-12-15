import { spawn } from "node:child_process";
import { access, lstat, mkdir, readFile, rename, symlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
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
  if (trimmed.startsWith("~/")) return join(homedir(), trimmed.slice(2));
  return resolve(trimmed);
}

function extractUrlHost(raw: string | undefined): string | null {
  if (!raw?.trim()) return null;
  try {
    return new URL(raw.trim()).host || null;
  } catch {
    return null;
  }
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

export async function readHostProviderMeta(): Promise<ProviderRuntimeMeta[]> {
  const configPath = join(resolvePaseoHome(), "config.json");
  let parsed: { agents?: { providers?: Record<string, unknown> } } = {};
  try {
    const raw = await readFile(configPath, "utf8");
    parsed = JSON.parse(raw.replace(/^\uFEFF/, "")) as {
      agents?: { providers?: Record<string, unknown> };
    };
  } catch {
    return [];
  }

  const providersObj = parsed.agents?.providers;
  if (!providersObj || typeof providersObj !== "object") return [];

  const result: ProviderRuntimeMeta[] = [];
  for (const [id, rawEntry] of Object.entries(providersObj)) {
    if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) continue;
    const entry = rawEntry as Record<string, unknown>;
    const extendsProvider =
      typeof entry.extends === "string" && entry.extends.trim() ? entry.extends.trim() : null;
    const env =
      entry.env && typeof entry.env === "object" && !Array.isArray(entry.env)
        ? (entry.env as Record<string, unknown>)
        : undefined;
    const baseFamily = inferBaseFamilyFromId(id, extendsProvider);
    const hasApiKeyEnv = detectApiKeyEnv(env);
    const baseUrlRaw =
      (typeof env?.OPENAI_BASE_URL === "string" ? env.OPENAI_BASE_URL : undefined) ??
      (typeof env?.ANTHROPIC_BASE_URL === "string" ? env.ANTHROPIC_BASE_URL : undefined);
    const isolatedHomeRaw =
      (typeof env?.CODEX_HOME === "string" ? env.CODEX_HOME : undefined) ??
      (typeof env?.CLAUDE_CONFIG_DIR === "string" ? env.CLAUDE_CONFIG_DIR : undefined) ??
      (typeof env?.GEMINI_HOME === "string" ? env.GEMINI_HOME : undefined) ??
      (typeof env?.ANTIGRAVITY_HOME === "string" ? env.ANTIGRAVITY_HOME : undefined);
    const isolatedHomePath = isolatedHomeRaw ? expandHomePath(isolatedHomeRaw) : null;
    const isCustomProfile = Boolean(extendsProvider) || !RESERVED_PROVIDER_IDS.has(id);
    const label =
      typeof entry.label === "string" && entry.label.trim() ? entry.label.trim() : id;

    let authStatus: ProviderRuntimeMeta["authStatus"] = "unknown";
    if (hasApiKeyEnv) {
      authStatus = "authenticated";
    } else if (baseFamily === "codex" && isolatedHomePath) {
      authStatus = (await fileExists(join(isolatedHomePath, "auth.json")))
        ? "authenticated"
        : "unauthenticated";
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
      baseUrlHost: extractUrlHost(baseUrlRaw),
      isolatedHomePath,
      authStatus,
      accountLabel: null,
    });
  }

  return result;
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
    let gotAccount = false;
    let gotLimits = false;

    const finish = (report: NormalizedUsageReport) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        child.kill("SIGTERM");
      } catch {
      }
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

    const finalizeIfReady = () => {
      if (!gotAccount || !gotLimits) return;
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
        windows,
        balances,
      });
    };

    child.stdout?.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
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
          accountResult =
            msg.result && typeof msg.result === "object"
              ? (msg.result as Record<string, unknown>)
              : null;
          finalizeIfReady();
        } else if (msg.id === 3) {
          gotLimits = true;
          limitsResult =
            msg.result && typeof msg.result === "object"
              ? (msg.result as Record<string, unknown>)
              : null;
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

    child.on("exit", () => {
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
        authStatus: "unknown",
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
      authStatus: windows.length > 0 ? "authenticated" : "unknown",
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
  existingSourceIds: ReadonlySet<string>,
): Promise<NormalizedUsageReport[]> {
  const targets = metaList.filter(
    (m) =>
      m.enabled &&
      m.isCustomProfile &&
      !m.hasApiKeyEnv &&
      m.billingMode !== "metered" &&
      Boolean(m.isolatedHomePath) &&
      !existingSourceIds.has(m.id),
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

async function prepareIsolatedCodexHome(targetDir: string): Promise<void> {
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
  const configToml = join(targetDir, "config.toml");
  if (!(await fileExists(configToml))) {
    const content = [
      'service_tier = "fast"',
      "project_doc_max_bytes = 65536",
      'sandbox_mode = "danger-full-access"',
      'approval_policy = "never"',
      "check_for_update_on_startup = false",
      "",
    ].join("\n");
    await writeFile(configToml, content, { mode: 0o600 });
  }
}

async function readLocalPaseoConfig(): Promise<Record<string, unknown>> {
  const configPath = join(resolvePaseoHome(), "config.json");
  const raw = await readFile(configPath, "utf8");
  return JSON.parse(raw.replace(/^\uFEFF/, "")) as Record<string, unknown>;
}

async function writeLocalPaseoConfigAndReload(config: Record<string, unknown>): Promise<void> {
  const configPath = join(resolvePaseoHome(), "config.json");
  const tmp = `${configPath}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  await rename(tmp, configPath);
  await execCommand("paseo", ["reload", "--json"], {
    timeout: 12_000,
    env: buildToolEnv(),
  }).catch(() => {});
}

export async function manageNativeProviderProfile(
  input: ManageProviderProfileInput,
): Promise<{ ok: boolean; id: string; message: string; loginHint: string | null }> {
  const config = await readLocalPaseoConfig();
  const agents =
    config.agents && typeof config.agents === "object" && !Array.isArray(config.agents)
      ? (config.agents as Record<string, unknown>)
      : {};
  const providers =
    agents.providers && typeof agents.providers === "object" && !Array.isArray(agents.providers)
      ? (agents.providers as Record<string, unknown>)
      : {};

  if (input.action === "set_enabled") {
    const existing =
      providers[input.id] && typeof providers[input.id] === "object"
        ? { ...(providers[input.id] as Record<string, unknown>) }
        : {};
    existing.enabled = input.enabled;
    providers[input.id] = existing;
    config.agents = { ...agents, providers };
    await writeLocalPaseoConfigAndReload(config);
    return {
      ok: true,
      id: input.id,
      message: input.enabled ? `已在主机启用 ${input.id}` : `已在主机禁用 ${input.id}`,
      loginHint: null,
    };
  }

  if (input.action === "delete") {
    if (RESERVED_PROVIDER_IDS.has(input.id)) {
      throw new Error(`内置 Provider「${input.id}」不能删除，请改用禁用或临时停用。`);
    }
    if (!Object.hasOwn(providers, input.id)) {
      return { ok: true, id: input.id, message: `未找到 ${input.id}`, loginHint: null };
    }
    delete providers[input.id];
    config.agents = { ...agents, providers };
    await writeLocalPaseoConfigAndReload(config);
    return {
      ok: true,
      id: input.id,
      message: `已从 Paseo 配置移除 ${input.id}（本机凭据目录已保留）`,
      loginHint: null,
    };
  }

  // upsert
  if (RESERVED_PROVIDER_IDS.has(input.id)) {
    throw new Error(`ID「${input.id}」为保留内置名称，请使用如 codex-work / claude-api 等自定义 ID。`);
  }

  const prev =
    providers[input.id] && typeof providers[input.id] === "object"
      ? (providers[input.id] as Record<string, unknown>)
      : null;
  const prevEnv =
    prev?.env && typeof prev.env === "object" && !Array.isArray(prev.env)
      ? { ...(prev.env as Record<string, string>) }
      : {};

  const env: Record<string, string> = { ...prevEnv };
  let loginHint: string | null = null;

  if (input.extendsProvider === "codex") {
    const targetHome = expandHomePath(
      input.isolatedHomePath?.trim() || `~/.${input.id}`,
    );
    await prepareIsolatedCodexHome(targetHome);
    env.CODEX_HOME = targetHome;
    if (input.kind === "api_key") {
      const key = input.apiKey?.trim() || prevEnv.OPENAI_API_KEY;
      if (!key) throw new Error("请填写 OpenAI / 兼容接口 API Key。");
      env.OPENAI_API_KEY = key;
      if (input.baseUrl?.trim()) env.OPENAI_BASE_URL = input.baseUrl.trim();
      else delete env.OPENAI_BASE_URL;
    } else {
      delete env.OPENAI_API_KEY;
      delete env.OPENAI_BASE_URL;
      loginHint = `CODEX_HOME=${targetHome} codex login`;
    }
  } else if (input.extendsProvider === "claude") {
    if (input.kind === "api_key") {
      const key = input.apiKey?.trim() || prevEnv.ANTHROPIC_API_KEY;
      if (!key) throw new Error("请填写 Anthropic / 兼容接口 API Key。");
      env.ANTHROPIC_API_KEY = key;
      if (input.baseUrl?.trim()) env.ANTHROPIC_BASE_URL = input.baseUrl.trim();
      else delete env.ANTHROPIC_BASE_URL;
    } else {
      const targetHome = expandHomePath(
        input.isolatedHomePath?.trim() || `~/.${input.id}`,
      );
      await mkdir(targetHome, { recursive: true, mode: 0o700 });
      env.CLAUDE_CONFIG_DIR = targetHome;
      delete env.ANTHROPIC_API_KEY;
      delete env.ANTHROPIC_BASE_URL;
      loginHint = `CLAUDE_CONFIG_DIR=${targetHome} claude`;
    }
  } else if (input.extendsProvider === "better-paseo-antigravity") {
    const prefix = "better-paseo-antigravity-";
    if (!input.id.startsWith(prefix) || !/^[a-z0-9][a-z0-9-]*$/.test(input.id.slice(prefix.length))) {
      throw new Error(
        `Antigravity 隔离槽位 ID 必须以 "${prefix}" 开头（例如 better-paseo-antigravity-alt）。`,
      );
    }
    const targetHome = expandHomePath(
      input.isolatedHomePath?.trim() || `~/.${input.id}`,
    );
    await mkdir(targetHome, { recursive: true, mode: 0o700 });
    env.GEMINI_HOME = targetHome;
    env.ANTIGRAVITY_HOME = targetHome;
    loginHint = `GEMINI_HOME=${targetHome} agy login`;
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
  await writeLocalPaseoConfigAndReload(config);

  return {
    ok: true,
    id: input.id,
    message:
      input.kind === "api_key"
        ? `已保存按量 API 槽位「${input.label}」（密钥仅存本机 Paseo 配置）`
        : `已保存隔离账号槽位「${input.label}」`,
    loginHint,
  };
}
