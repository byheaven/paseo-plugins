import { constants as fsConstants } from "node:fs";
import { lstat, open, readFile, realpath } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { PluginHookAgent, PluginHandlerContext } from "@getpaseo/plugin/server";
import { extractParentAgentLink, SCHEDULE_ID_LABEL_KEY, SCHEDULE_RUN_LABEL_KEY } from "../shared/agent-helpers";
import { identifyBot, isHiddenHelperAgent, PARENT_AGENT_ID_LABEL_KEY } from "../shared/bot-identity";
import { hasGuardLabel, isEnabledFlag } from "../shared/label-guards";
import {
  isClaudeFamily,
  resolveProviderBaseFamily,
  type ProviderBaseFamily,
  type ProviderRuntimeMeta,
} from "../shared/provider-family";
import {
  TOP_LEVEL_ROLE_PROMPT_METADATA_KEY,
  TOP_LEVEL_ROLE_PROMPT_OPT_OUT_LABEL_KEY,
  TOP_LEVEL_ROLE_PROMPT_OPT_OUT_METADATA_KEY,
  readTopLevelRolePromptStamp,
  type TopLevelRolePromptEligibility,
} from "../shared/route-metadata";
import type { TopLevelRolePromptPolicyConfig } from "../shared/settings";

export const TOP_LEVEL_ROLE_PROMPT_VERSION = 1;
export const TOP_LEVEL_ROLE_PROMPT_MARKER = "[Paseo Top-Level Role Contract]";
export const MAX_ROLE_PROMPT_BYTES = 64 * 1024;

const YAML_FRONTMATTER_RE = /^---\n(?:[\s\S]*?\n)?---(?:\n|$)/;
const MAX_ANCESTOR_WALK_DEPTH = 64;
const KNOWN_BUILTIN_PROVIDERS = new Set([
  "antigravity",
  "better-paseo-antigravity",
  "claude",
  "codex",
  "omp",
  "pi",
]);

function hasNonEmptyString(value: unknown): boolean {
  return typeof value === "string" && value.trim().length > 0;
}

export function normalizeRolePromptText(raw: string): string {
  const withoutBom = raw.startsWith("\uFEFF") ? raw.slice(1) : raw;
  const normalized = withoutBom.replace(/\r\n/g, "\n");
  return normalized.replace(YAML_FRONTMATTER_RE, "").trim();
}

export function hasTopLevelRolePromptOptOut(input: {
  readonly metadata?: Readonly<Record<string, unknown>> | null;
  readonly labels?: Readonly<Record<string, string>> | null;
}): boolean {
  return (
    isEnabledFlag(input.metadata?.[TOP_LEVEL_ROLE_PROMPT_OPT_OUT_METADATA_KEY]) ||
    isEnabledFlag(input.metadata?.[TOP_LEVEL_ROLE_PROMPT_OPT_OUT_LABEL_KEY]) ||
    hasGuardLabel(input.labels, TOP_LEVEL_ROLE_PROMPT_OPT_OUT_LABEL_KEY, isEnabledFlag) ||
    hasGuardLabel(input.labels, TOP_LEVEL_ROLE_PROMPT_OPT_OUT_METADATA_KEY, isEnabledFlag)
  );
}

export function hasScheduleGuardLabel(
  labels: Readonly<Record<string, string>> | null | undefined,
): boolean {
  return (
    hasGuardLabel(labels, SCHEDULE_ID_LABEL_KEY) ||
    hasGuardLabel(labels, SCHEDULE_RUN_LABEL_KEY)
  );
}

export function hasParentAgentSignal(input: {
  readonly parentAgentId?: string | null;
  readonly labels?: Readonly<Record<string, string>> | null;
}): boolean {
  return (
    extractParentAgentLink(input) !== null ||
    hasGuardLabel(input.labels, PARENT_AGENT_ID_LABEL_KEY)
  );
}

export function needsProviderMetaRefresh(
  provider: string,
  providerMeta?: readonly ProviderRuntimeMeta[] | null,
): boolean {
  const normalized = provider.trim().toLowerCase();
  if (!normalized) return false;
  if (!providerMeta || providerMeta.length === 0) return true;
  if (KNOWN_BUILTIN_PROVIDERS.has(normalized)) return false;
  return !providerMeta.some((entry) => entry.id === provider);
}

function normalizeAllowedFamily(family: string): ProviderBaseFamily {
  return family === "antigravity" ? "better-paseo-antigravity" : (family as ProviderBaseFamily);
}

function isFamilyAllowedForRolePrompt(
  provider: string,
  policy: TopLevelRolePromptPolicyConfig,
  providerMeta?: readonly ProviderRuntimeMeta[] | null,
): boolean {
  const normalized = provider.trim().toLowerCase();
  if (!normalized) return false;
  if (!KNOWN_BUILTIN_PROVIDERS.has(normalized)) {
    const hasExactMeta = Boolean(providerMeta?.some((entry) => entry.id === provider));
    if (!hasExactMeta) return false;
  }
  if (isClaudeFamily(provider, providerMeta)) return false;
  const baseFamily = resolveProviderBaseFamily(provider, providerMeta);
  return policy.families.some((configured) => normalizeAllowedFamily(configured) === baseFamily);
}

function matchesBotDirectoryPattern(rawPath: string): boolean {
  const normalized = rawPath.replace(/\\/g, "/");
  return /(?:^|\/)personal-assistants\/bots(?:\/|$)/i.test(normalized);
}

export async function isManagerWorkspaceCwd(
  cwd: string | null | undefined,
  homeDir: string = os.homedir(),
): Promise<boolean> {
  if (!cwd || !cwd.trim()) return false;
  if (matchesBotDirectoryPattern(cwd)) return true;

  let resolvedCwd: string;
  try {
    resolvedCwd = await realpath(cwd);
  } catch {
    resolvedCwd = path.resolve(cwd);
  }
  if (matchesBotDirectoryPattern(resolvedCwd)) return true;

  let resolvedHome: string | null = null;
  try {
    resolvedHome = await realpath(homeDir);
  } catch {
    resolvedHome = path.resolve(homeDir);
  }

  let current = resolvedCwd;
  for (let depth = 0; depth < MAX_ANCESTOR_WALK_DEPTH; depth += 1) {
    if (resolvedHome && current === resolvedHome) break;
    try {
      const raw = await readFile(path.join(current, ".claude", "settings.json"), "utf8");
      const parsed = JSON.parse(raw) as { agent?: unknown };
      if (typeof parsed?.agent === "string" && parsed.agent.trim().toLowerCase() === "manager") {
        return true;
      }
    } catch {
      // Continue walking upward.
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return false;
}

export interface TopLevelRolePromptIdentityInput {
  readonly cwd?: string | null;
  readonly internal?: boolean;
  readonly background?: boolean;
  readonly parentAgentId?: string | null;
  readonly metadata?: Readonly<Record<string, unknown>> | null;
  readonly labels?: Readonly<Record<string, string>> | null;
}

export async function isExcludedFromTopLevelRolePrompt(
  input: TopLevelRolePromptIdentityInput,
  options?: { readonly homeDir?: string },
): Promise<boolean> {
  if (isHiddenHelperAgent(input)) return true;
  if (identifyBot(input) !== null) return true;
  if (hasParentAgentSignal(input)) return true;
  if (hasTopLevelRolePromptOptOut(input)) return true;
  if (hasScheduleGuardLabel(input.labels)) return true;
  if (await isManagerWorkspaceCwd(input.cwd, options?.homeDir)) return true;
  return false;
}

export async function readSafeRolePromptFile(
  promptFilePath: string,
  homeDir: string = os.homedir(),
): Promise<string | null> {
  const rawPath = promptFilePath.trim();
  if (!rawPath) return null;
  const expanded =
    rawPath === "~"
      ? homeDir
      : rawPath.startsWith("~/") || rawPath.startsWith("~\\")
        ? path.join(homeDir, rawPath.slice(2))
        : rawPath;
  if (!path.isAbsolute(expanded)) return null;

  let resolvedHome: string;
  let resolvedFile: string;
  let expectedStat: Awaited<ReturnType<typeof lstat>>;
  try {
    resolvedHome = await realpath(homeDir);
    resolvedFile = await realpath(expanded);
    expectedStat = await lstat(resolvedFile);
  } catch {
    return null;
  }

  if (!expectedStat.isFile()) return null;
  const rel = path.relative(resolvedHome, resolvedFile);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return null;

  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    const openFlags =
      fsConstants.O_RDONLY |
      (typeof fsConstants.O_NONBLOCK === "number" ? fsConstants.O_NONBLOCK : 0) |
      (typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0);
    handle = await open(resolvedFile, openFlags);
    const info = await handle.stat();
    if (!info.isFile()) return null;
    if (info.dev !== expectedStat.dev || info.ino !== expectedStat.ino) return null;
    if (info.size <= 0 || info.size > MAX_ROLE_PROMPT_BYTES) return null;

    const buf = Buffer.alloc(MAX_ROLE_PROMPT_BYTES + 1);
    let totalRead = 0;
    while (totalRead < buf.length) {
      const { bytesRead } = await handle.read(buf, totalRead, buf.length - totalRead, null);
      if (bytesRead <= 0) break;
      totalRead += bytesRead;
      if (totalRead > MAX_ROLE_PROMPT_BYTES) return null;
    }
    if (totalRead <= 0 || totalRead > MAX_ROLE_PROMPT_BYTES) return null;

    const stripped = normalizeRolePromptText(buf.subarray(0, totalRead).toString("utf8"));
    return stripped.length > 0 ? stripped : null;
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

export async function hasSuppliedRolePrompt(
  systemPrompt: string | null | undefined,
  promptFilePath: string,
  homeDir?: string,
): Promise<boolean> {
  if (!hasNonEmptyString(systemPrompt)) return false;
  const text = systemPrompt as string;
  if (text.includes(TOP_LEVEL_ROLE_PROMPT_MARKER)) return true;
  const body = await readSafeRolePromptFile(promptFilePath, homeDir);
  if (!body) return false;
  return normalizeRolePromptText(text).includes(body);
}

export async function shouldStampTopLevelRolePrompt(input: TopLevelRolePromptIdentityInput & {
  readonly settingsReady: boolean;
  readonly policy?: TopLevelRolePromptPolicyConfig | null;
  readonly systemPrompt?: string | null;
  readonly homeDir?: string;
}): Promise<boolean> {
  if (!input.settingsReady || input.policy?.enabled !== true) return false;
  if (!hasNonEmptyString(input.policy.promptFilePath)) return false;
  if (await isExcludedFromTopLevelRolePrompt(input, { homeDir: input.homeDir })) return false;
  if (await hasSuppliedRolePrompt(input.systemPrompt, input.policy.promptFilePath, input.homeDir)) {
    return false;
  }
  return true;
}

export function buildTopLevelRolePromptStamp(
  eligibility: TopLevelRolePromptEligibility,
): { version: number; eligibility: TopLevelRolePromptEligibility } {
  return {
    version: TOP_LEVEL_ROLE_PROMPT_VERSION,
    eligibility,
  };
}

export interface TopLevelRolePromptOpenRequest extends TopLevelRolePromptIdentityInput {
  readonly agentId?: string;
  readonly provider: string;
  readonly purpose: string;
  readonly capabilities?: { readonly appendSystemPrompt?: boolean } | null;
  readonly appendSystemPrompt?: readonly string[];
}

export async function appendTopLevelRolePromptIfStamped(
  request: TopLevelRolePromptOpenRequest,
  policy: TopLevelRolePromptPolicyConfig | null | undefined,
  providerMeta?: readonly ProviderRuntimeMeta[] | null,
  options?: {
    readonly homeDir?: string;
    readonly settledExcluded?: Set<string>;
    readonly onSettleEligibility?: (eligibility: Exclude<TopLevelRolePromptEligibility, "pending">) => void | Promise<void>;
  },
): Promise<string[] | null> {
  if (request.purpose !== "interactive") return null;
  if (request.capabilities?.appendSystemPrompt === false) return null;
  if (!policy || policy.enabled !== true) return null;

  const stamp = readTopLevelRolePromptStamp(request.metadata);
  if (!stamp || stamp.version < TOP_LEVEL_ROLE_PROMPT_VERSION) return null;
  if (stamp.eligibility === "excluded") return null;
  const excluded = () => request.agentId && options?.settledExcluded?.has(request.agentId);
  if (excluded()) return null;

  // Paseo queues metadata writes behind this open. Only the background write may wait for persistence.
  const settle = async (eligibility: "eligible" | "excluded") => {
    await options?.onSettleEligibility?.(eligibility);
    // A late eligible write must not overwrite an exclusion discovered by create.after.
    if (eligibility === "eligible" && excluded()) await options?.onSettleEligibility?.("excluded");
  };

  if (await isExcludedFromTopLevelRolePrompt(request, { homeDir: options?.homeDir })) {
    if (request.agentId) options?.settledExcluded?.add(request.agentId);
    void settle("excluded").catch(() => {});
    return null;
  }

  if (excluded()) return null;
  if (stamp.eligibility !== "eligible") void settle("eligible").catch(() => {});

  if (!isFamilyAllowedForRolePrompt(request.provider, policy, providerMeta)) return null;

  const existing = Array.isArray(request.appendSystemPrompt) ? request.appendSystemPrompt : [];
  if (existing.some((entry) => typeof entry === "string" && entry.includes(TOP_LEVEL_ROLE_PROMPT_MARKER))) {
    return null;
  }

  const body = await readSafeRolePromptFile(policy.promptFilePath, options?.homeDir);
  if (!body || excluded()) return null;
  if (existing.some((entry) => typeof entry === "string" && normalizeRolePromptText(entry).includes(body))) {
    return null;
  }

  return [...existing, `${TOP_LEVEL_ROLE_PROMPT_MARKER}\n${body}`];
}

export async function reconcileTopLevelRolePromptOnCreateAfter(
  agent: Pick<PluginHookAgent, "id" | "parentAgentId" | "background" | "cwd" | "metadata">,
  paseo: PluginHandlerContext["paseo"],
  options?: {
    readonly homeDir?: string;
    readonly settledExcluded?: Set<string>;
  },
): Promise<boolean> {
  const stamp = readTopLevelRolePromptStamp(agent.metadata);
  if (!stamp || stamp.version < TOP_LEVEL_ROLE_PROMPT_VERSION) return false;
  if (stamp.eligibility === "excluded") {
    options?.settledExcluded?.add(agent.id);
    return false;
  }
  const excluded = await isExcludedFromTopLevelRolePrompt(
    {
      cwd: agent.cwd,
      background: agent.background,
      parentAgentId: agent.parentAgentId,
      metadata: agent.metadata,
    },
    { homeDir: options?.homeDir },
  );
  if (!excluded) return false;
  options?.settledExcluded?.add(agent.id);
  const handle = paseo?.agents?.ref?.(agent.id) as
    | { setMetadata?: (patch: Record<string, unknown>) => Promise<unknown> }
    | undefined;
  if (typeof handle?.setMetadata === "function") {
    await handle
      .setMetadata({
        [TOP_LEVEL_ROLE_PROMPT_METADATA_KEY]: buildTopLevelRolePromptStamp("excluded"),
      })
      .catch(() => {});
  }
  return true;
}
