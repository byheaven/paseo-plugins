import { z } from "zod";
import {
  resolveProviderBaseFamily,
  type ProviderFamilyLookup,
} from "./provider-family";
import { CYBER_POLICY_FAILOVER_METADATA_KEY } from "./route-metadata";
import type { HostProviderCatalogEntry } from "./rpc";
import {
  SMART_ROUTER_PROVIDER_ID,
  type RouteCandidate,
  type RoutingPolicyConfig,
  type SmartRouteConfig,
} from "./settings";
import { isAntigravityProvider, type NormalizedUsageReport } from "./usage-types";

export { CYBER_POLICY_FAILOVER_METADATA_KEY };

export const CYBER_POLICY_FAILOVER_COOLDOWN_MS = 10 * 60_000;
export const CYBER_POLICY_FAILOVER_MAX_SWITCHES = 2;
export const CYBER_POLICY_ANTIGRAVITY_MAX_AGE_MS = 5 * 60_000;

export const cyberPolicyFailoverRecordSchema = z.object({
  at: z.string().min(1).max(64),
  turnId: z.string().max(128).nullable(),
  fromProvider: z.string().min(1).max(96),
  fromModel: z.string().max(128).nullable(),
  toProvider: z.string().min(1).max(96),
  toModel: z.string().min(1).max(128),
  count: z.number().int().min(1).max(10).default(1),
});

export type CyberPolicyFailoverRecord = z.output<typeof cyberPolicyFailoverRecordSchema>;

export interface DetectedCyberPolicyStop {
  message: string;
  code: string | null;
}

const CYBER_POLICY_EXACT_CODE = /^cyber[_-]?policy$/i;

const CYBER_POLICY_INLINE_CODE = /\bcode\s*[:=]\s*["']?(cyber[_-]?policy)["']?\b/i;
const CYBER_POLICY_JSON_CODE = /"code"\s*:\s*"(cyber[_-]?policy)"/i;

const CYBER_POLICY_TEXT_PATTERNS = [
  /flagged\s+for\s+possible\s+cybersecurity\s+risk/i,
  /apply\s+for\s+daybreak\s+access/i,
  /more\s+cyber\s+permissive\s+safeguards/i,
  /platform\.openai\.com\/settings\/organization\/status-and-access/i,
  CYBER_POLICY_INLINE_CODE,
  CYBER_POLICY_JSON_CODE,
  /\bcyber(?:Policy|_policy)\b/i,
];

const OPENAI_MODEL_PATTERN =
  /^(?:openai(?:-[a-z0-9._-]+)?\/|codex\/|gpt-[a-z0-9]|o[134](?:[-.]|$)|chatgpt-)/i;

const BUILTIN_NON_OPENAI_PROVIDERS = new Set([
  "antigravity",
  "better-paseo-antigravity",
  "claude",
  "omp",
  "pi",
]);

export function parseCyberPolicyFailoverRecord(raw: unknown): CyberPolicyFailoverRecord | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const parsed = cyberPolicyFailoverRecordSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

export function isCyberPolicyErrorCode(code: string | null | undefined): boolean {
  const trimmed = code?.trim() ?? "";
  return trimmed.length > 0 && CYBER_POLICY_EXACT_CODE.test(trimmed);
}

export function isCyberPolicyErrorText(text: string | null | undefined): boolean {
  const trimmed = text?.trim() ?? "";
  if (!trimmed) return false;
  return CYBER_POLICY_TEXT_PATTERNS.some((pattern) => pattern.test(trimmed));
}

function extractInlineCyberPolicyCode(text: string): string | null {
  const inline = CYBER_POLICY_INLINE_CODE.exec(text) ?? CYBER_POLICY_JSON_CODE.exec(text);
  return inline?.[1] ?? null;
}

export function detectCyberPolicyStop(input: {
  outcome:
    | { kind: "completed" }
    | { kind: "failed"; error?: { message?: string; code?: string } | null }
    | { kind: "canceled"; reason?: string };
  errorMessages: readonly string[];
  isCompactionTurn?: boolean;
}): DetectedCyberPolicyStop | null {
  if (input.isCompactionTurn || input.outcome.kind !== "failed") return null;

  const rawCode = (input.outcome.error?.code ?? "").trim();
  const primary = (input.outcome.error?.message ?? "").trim();
  const candidates = [primary, ...input.errorMessages].filter((m) => m.length > 0);
  const combined = candidates.join("\n").trim();

  const matchedByCode = isCyberPolicyErrorCode(rawCode);
  const matchedByText = isCyberPolicyErrorText(combined);
  if (!matchedByCode && !matchedByText) return null;

  const detectedCode =
    (matchedByCode ? rawCode : null) ??
    extractInlineCyberPolicyCode(combined) ??
    (/\bcyber_policy\b/i.test(combined) ? "cyber_policy" : "cyberPolicy");

  const matchedMessage =
    (primary && isCyberPolicyErrorText(primary) ? primary : null) ??
    input.errorMessages.find((msg) => isCyberPolicyErrorText(msg)) ??
    primary ??
    input.errorMessages[0] ??
    "OpenAI cyberPolicy blocked this request";

  return {
    message: matchedMessage.trim().slice(0, 600),
    code: detectedCode,
  };
}

export function isOpenAiModel(model: string | null | undefined): boolean {
  const trimmed = model?.trim() ?? "";
  if (!trimmed) return false;
  return OPENAI_MODEL_PATTERN.test(trimmed);
}

export function isOpenAiSourceSession(
  provider: string,
  model?: string | null,
  providerMeta?: ProviderFamilyLookup,
): boolean {
  return resolveProviderBaseFamily(provider, providerMeta) === "codex" || isOpenAiModel(model);
}

/**
 * Computes the strict lower index bound (exclusive) for untagged (`turnId == null`) timeline rows
 * such as native `[System Error]` messages so stale rows from an earlier turn can never bleed into
 * a subsequent autonomous turn that has no preceding `user_message`.
 */
export function minUntaggedRowIndex(
  entries: readonly unknown[],
  turnId: string | null,
): number {
  let firstThisTurnIdx = -1;
  let lastOtherTurnIdx = -1;
  let lastUserIdx = -1;

  for (let i = 0; i < entries.length; i += 1) {
    const raw = entries[i];
    if (!raw || typeof raw !== "object") continue;
    const row = raw as { turnId?: string | null; item?: { type?: string } };
    if (row.item?.type === "user_message") lastUserIdx = i;
    if (!row.turnId) continue;
    if (turnId && row.turnId === turnId) {
      if (firstThisTurnIdx < 0) firstThisTurnIdx = i;
    } else if (turnId && row.turnId !== turnId) {
      lastOtherTurnIdx = i;
    }
  }

  if (turnId) {
    if (firstThisTurnIdx < 0) return Number.POSITIVE_INFINITY;
    return Math.max(firstThisTurnIdx, lastOtherTurnIdx, lastUserIdx);
  }
  return lastUserIdx >= 0 ? lastUserIdx : Number.POSITIVE_INFINITY;
}

export function isOpenAiTarget(
  provider: string,
  model?: string | null,
  providerMeta?: ProviderFamilyLookup,
  providerMetaUnavailable = false,
): boolean {
  if (resolveProviderBaseFamily(provider, providerMeta) === "codex") return true;
  if (isOpenAiModel(model)) return true;
  // Fail closed when host provider metadata cannot be read and provider is a custom/unknown slot
  // that could be an `extends: codex` profile with a non-prefixed ID.
  if (
    providerMetaUnavailable &&
    !BUILTIN_NON_OPENAI_PROVIDERS.has(provider) &&
    resolveProviderBaseFamily(provider) === "other"
  ) {
    return true;
  }
  return false;
}

export function isAntigravityReportFresh(
  providerId: string,
  reports: readonly NormalizedUsageReport[],
  nowMs: number,
  providerMeta?: ProviderFamilyLookup,
): boolean {
  if (
    !isAntigravityProvider(providerId) &&
    resolveProviderBaseFamily(providerId, providerMeta) !== "better-paseo-antigravity"
  ) {
    return true;
  }
  const matching = reports.filter((r) => r.sourceId === providerId);
  if (matching.length === 0) return false;
  return matching.every((report) => {
    if (!report.observedAt) return true;
    const observed = Date.parse(report.observedAt);
    if (!Number.isFinite(observed)) return false;
    return observed <= nowMs + 5_000 && nowMs - observed <= CYBER_POLICY_ANTIGRAVITY_MAX_AGE_MS;
  });
}

export function collectConfiguredNonOpenAiCandidates(input: {
  routes: readonly SmartRouteConfig[];
  policy: RoutingPolicyConfig;
  providerMeta?: ProviderFamilyLookup;
  providerMetaUnavailable?: boolean;
  excludeProviders?: ReadonlySet<string>;
  skipRouteId?: string | null;
}): RouteCandidate[] {
  const allowFallbackTier = input.policy.exhaustionBehavior === "allow_fallback_tier";
  const tiers: readonly RouteCandidate["tier"][] = allowFallbackTier
    ? ["primary", "secondary", "fallback"]
    : ["primary", "secondary"];
  const seen = new Set<string>();
  const collected: RouteCandidate[] = [];

  for (const tier of tiers) {
    for (const route of input.routes) {
      if (input.skipRouteId && route.id === input.skipRouteId) continue;
      for (const candidate of route.candidates) {
        if (candidate.enabled === false || candidate.tier !== tier) continue;
        if (input.excludeProviders?.has(candidate.provider)) continue;
        if (
          isOpenAiTarget(
            candidate.provider,
            candidate.model,
            input.providerMeta,
            input.providerMetaUnavailable,
          )
        ) {
          continue;
        }
        const key = `${candidate.provider}::${candidate.model}`;
        if (seen.has(key)) continue;
        seen.add(key);
        collected.push(candidate);
      }
    }
  }
  return collected;
}

function catalogProviderPriority(
  entry: HostProviderCatalogEntry,
  providerMeta?: ProviderFamilyLookup,
): number {
  const family = resolveProviderBaseFamily(entry.id, providerMeta);
  if (entry.id === "antigravity") return 0;
  if (entry.id.startsWith("antigravity-")) return 1;
  if (entry.id === "better-paseo-antigravity" || entry.id.startsWith("better-paseo-antigravity-")) {
    return 2;
  }
  if (family === "better-paseo-antigravity") return 2;
  if (entry.id === "claude") return 3;
  if (family === "claude") return 4;
  if (entry.id === "omp") return 5;
  if (entry.id === "pi") return 6;
  return 7;
}

function rankCatalogModel(
  providerId: string,
  modelId: string,
  providerMeta?: ProviderFamilyLookup,
): number {
  const low = modelId.toLowerCase();
  const family = resolveProviderBaseFamily(providerId, providerMeta);
  if (isAntigravityProvider(providerId) || family === "better-paseo-antigravity") {
    if (low === "gemini-4-neon") return 0;
    if (low === "gemini-4-carbon") return 1;
    if (low.startsWith("gemini-") && !low.includes("helium") && !low.includes("flash-lite")) {
      return 2;
    }
    if (low.startsWith("gemini-")) return 3;
    if (low.includes("claude-opus")) return 4;
    if (low.includes("claude-sonnet")) return 5;
    return 6;
  }
  if (family === "claude") {
    if (low.includes("opus")) return 0;
    if (low.includes("sonnet")) return 1;
    return 2;
  }
  if (providerId === "omp" || providerId === "pi") {
    if (low === "google-ai-ultra/gemini-4-neon") return 0;
    if (low.startsWith("google-ai-ultra/")) return 1;
    if (low.startsWith("anthropic/")) return 2;
    return 3;
  }
  return 0;
}

export function collectCatalogNonOpenAiCandidates(input: {
  catalog: readonly HostProviderCatalogEntry[];
  providerMeta?: ProviderFamilyLookup;
  providerMetaUnavailable?: boolean;
  excludeProviders?: ReadonlySet<string>;
}): RouteCandidate[] {
  const sortedProviders = input.catalog
    .filter(
      (entry) =>
        entry.available &&
        !entry.disabled &&
        entry.id !== SMART_ROUTER_PROVIDER_ID &&
        !input.excludeProviders?.has(entry.id) &&
        !isOpenAiTarget(entry.id, null, input.providerMeta, input.providerMetaUnavailable),
    )
    .slice()
    .sort((a, b) => {
      const diff =
        catalogProviderPriority(a, input.providerMeta) -
        catalogProviderPriority(b, input.providerMeta);
      return diff !== 0 ? diff : a.id.localeCompare(b.id);
    });

  const candidates: RouteCandidate[] = [];
  const seen = new Set<string>();
  for (const entry of sortedProviders) {
    const models = entry.models
      .map((model, index) => ({ model, index }))
      .filter(({ model }) => !isOpenAiModel(model.id))
      .sort((a, b) => {
        const diff =
          rankCatalogModel(entry.id, a.model.id, input.providerMeta) -
          rankCatalogModel(entry.id, b.model.id, input.providerMeta);
        return diff !== 0 ? diff : a.index - b.index;
      });

    for (const { model } of models) {
      const key = `${entry.id}::${model.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      candidates.push({
        provider: entry.id,
        model: model.id,
        tier: "primary",
        enabled: true,
      });
    }
  }
  return candidates;
}

export function buildCyberPolicyFailoverPrompt(params: {
  fromProvider: string;
  fromModel: string | null;
  toProvider: string;
  toModel: string;
  routeName?: string | null;
}): string {
  const from = params.fromModel ? `${params.fromProvider}/${params.fromModel}` : params.fromProvider;
  const scope = params.routeName ? `路由「${params.routeName}」中的` : "";
  return `[智能路由跨家族切模] 上一回合在${scope}原模型 ${from} 上因上游策略拦截（cyberPolicy）中断，已停止原模型重试并原地切换至非 OpenAI 订阅候选 ${params.toProvider}/${params.toModel} 继续执行。请先核对当前上下文与磁盘/仓库最新状态，严格继续原任务中尚未完成的步骤，严禁重复已完成的写入、命令或外部副作用；如对任何外部副作用状态不确定，请先核实或向用户确认后再执行。请沿用当前对话语言继续。`;
}

export type CyberPolicyTerminalReason =
  | "no_healthy_target"
  | "loop_guard"
  | "switch_failed"
  | "failover_disabled"
  | "side_effect_blocked";

export function buildCyberPolicyTerminalMessage(params: {
  reason: CyberPolicyTerminalReason;
  detail?: string | null;
  rawError: string;
}): string {
  const excerpt = params.rawError.replace(/\s+/g, " ").trim().slice(0, 220);
  const detailSuffix = params.detail?.trim() ? `（${params.detail.trim()}）` : "";
  switch (params.reason) {
    case "side_effect_blocked":
      return `OpenAI 触发 cyberPolicy 策略拦截且中断回合存在未落盘高风险操作${detailSuffix}，已暂停自动跨家族切模与重试。请先核实外部状态后手动切换至非 OpenAI 模型继续。原始错误：${excerpt}`.slice(
        0,
        600,
      );
    case "loop_guard":
      return `OpenAI 触发 cyberPolicy 策略拦截，但本会话近期已执行过跨家族自动切模${detailSuffix}，为防止循环切模已停止自动切换与重试。请手动检查并切换模型继续任务。原始错误：${excerpt}`.slice(
        0,
        600,
      );
    case "failover_disabled":
      return `OpenAI 触发 cyberPolicy 策略拦截，已跳过原模型重试（当前主机未开启自动切模）。请手动切换至非 OpenAI 模型（如 Antigravity / Claude）继续任务。原始错误：${excerpt}`.slice(
        0,
        600,
      );
    case "switch_failed":
      return `OpenAI 触发 cyberPolicy 策略拦截，已跳过原模型重试，但原地切换至非 OpenAI 槽位失败${detailSuffix}。请手动切换至非 OpenAI 模型继续任务。原始错误：${excerpt}`.slice(
        0,
        600,
      );
    case "no_healthy_target":
      return `OpenAI 触发 cyberPolicy 策略拦截，已跳过原模型重试；本机暂无健康的非 OpenAI 订阅槽位可自动切换${detailSuffix}，请手动切换至非 OpenAI 模型（如 Antigravity / Claude）继续任务。原始错误：${excerpt}`.slice(
        0,
        600,
      );
  }
}
