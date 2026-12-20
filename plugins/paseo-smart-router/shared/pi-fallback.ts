import { z } from "zod";
import { detectRateLimitStop } from "./auto-resume";
import type { ProviderRuntimeMeta } from "./provider-family";
import { compareSameFamilyHealthySlots, evaluateSameFamilySlots } from "./routing-engine";
import type { HostProviderCatalogEntry } from "./rpc";
import type { SmartRouterConfig } from "./settings";
import {
  LEGACY_PI_FALLBACK_METADATA_KEY,
  PI_FALLBACK_MESSAGE_PREFIX,
  PI_FALLBACK_METADATA_KEY,
} from "./route-metadata";
import type { NormalizedUsageReport } from "./usage-types";

export { PI_FALLBACK_METADATA_KEY, LEGACY_PI_FALLBACK_METADATA_KEY, PI_FALLBACK_MESSAGE_PREFIX };

export const PI_FALLBACK_COOLDOWN_MS = 5 * 60_000;

export type PiFallbackReason = "oauth_expired" | "quota_exhausted";

export const piFallbackRecordSchema = z.object({
  at: z.string().min(1).max(64),
  turnId: z.string().max(128).nullable(),
  reason: z.enum(["oauth_expired", "quota_exhausted"]),
  fromModel: z.string().min(1).max(128),
  toProvider: z.string().min(1).max(96),
  toModel: z.string().min(1).max(128),
});

export type PiFallbackRecord = z.output<typeof piFallbackRecordSchema>;

const GOOGLE_AI_ULTRA_PREFIX = "google-ai-ultra/";

const NON_FALLBACK_HARD_PATTERNS = [
  /context[ _-](?:length|window|size)/i,
  /(?:prompt|input) is too long/i,
  /maximum context/i,
  /too many (?:input )?tokens/i,
  /invalid_request_error|model.*not supported|unknown model/i,
  /\bENOSPC\b|no space left on device|disk full/i,
  /canceled by (?:user|provider)|interrupted by user|\bAbortError\b/i,
];

const PI_OAUTH_EXPIRED_PATTERNS = [
  /no credentials for provider:\s*google-ai-ultra/i,
  /run\s+`?\/login(?:\s+google-ai-ultra)?`?/i,
  /sign in again/i,
  /oauth[\s_-]*(?:token\s+)?(?:expired|revoked|invalid)/i,
  /\b(?:invalid_grant|unauthorized_client)\b|Google sign-in ended/i,
  /(?:access|refresh|auth)\s+token\s+(?:has\s+)?expired/i,
  /authentication failed|not authenticated|login required|requires sign-in/i,
  /\b(?:http|status|error|api error:?)\s*401\b|\bunauthorized\b/i,
];

const PI_QUOTA_EXHAUSTED_PATTERNS = [
  /monthly google ai ultra allowance/i,
  /allowance in third-party apps/i,
  /quota (?:has been )?(?:reached|exceeded|exhausted)/i,
  /resource[_ ]exhausted/i,
  /\b(?:http|status|error|api error:?)\s*429\b/i,
];

export function parsePiFallbackRecord(raw: unknown): PiFallbackRecord | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const parsed = piFallbackRecordSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

export function isPiGoogleUltraModel(model: string | null | undefined): boolean {
  if (typeof model !== "string") return false;
  return model.trim().toLowerCase().startsWith(GOOGLE_AI_ULTRA_PREFIX);
}

export function isPiGoogleUltraSession(
  provider: string | null | undefined,
  model: string | null | undefined,
): boolean {
  return (provider === "pi" || provider === "omp") && isPiGoogleUltraModel(model);
}

export function detectPiGoogleUltraFallback(input: {
  outcome:
    | { kind: "completed" }
    | { kind: "failed"; error?: { message?: string; code?: string } | null }
    | { kind: "canceled"; reason?: string };
  errorMessages: readonly string[];
  closingAssistantText?: string;
  isCompactionTurn?: boolean;
  nowMs: number;
}): { reason: PiFallbackReason; message: string } | null {
  if (input.isCompactionTurn || input.outcome.kind === "canceled") return null;

  const primary = input.outcome.kind === "failed" ? (input.outcome.error?.message ?? "").trim() : "";
  const code = input.outcome.kind === "failed" ? (input.outcome.error?.code ?? "") : "";
  const candidates = [primary, code, ...input.errorMessages].filter((m) => m.length > 0);
  const combined = candidates.join("\n").trim();
  const display = (primary || input.errorMessages[0] || "").slice(0, 600);

  if (combined && NON_FALLBACK_HARD_PATTERNS.some((pattern) => pattern.test(combined))) {
    return null;
  }

  if (combined && PI_OAUTH_EXPIRED_PATTERNS.some((pattern) => pattern.test(combined))) {
    return {
      reason: "oauth_expired",
      message: display || "Google AI Ultra OAuth session expired",
    };
  }

  const rateLimit = detectRateLimitStop({
    outcome: input.outcome,
    errorMessages: input.errorMessages,
    closingAssistantText: input.closingAssistantText ?? "",
    nowMs: input.nowMs,
  });
  if (rateLimit) {
    return { reason: "quota_exhausted", message: rateLimit.message };
  }

  if (combined && PI_QUOTA_EXHAUSTED_PATTERNS.some((pattern) => pattern.test(combined))) {
    return {
      reason: "quota_exhausted",
      message: display || "Google AI Ultra monthly allowance exhausted",
    };
  }

  return null;
}

export function mapPiGoogleUltraToAntigravity(
  piModel: string,
  thinkingOptionId?: string | null,
): { model: string; thinkingOptionId: string | null } {
  const trimmed = piModel.trim();
  const stripped = trimmed.toLowerCase().startsWith(GOOGLE_AI_ULTRA_PREFIX)
    ? trimmed.slice(GOOGLE_AI_ULTRA_PREFIX.length)
    : trimmed;

  const model =
    stripped === "gemini-3.5-flash-lite" ? "gemini-helium" : stripped || "gemini-4-neon";

  const normalizedThinking = thinkingOptionId?.trim().toLowerCase() || null;
  if (!normalizedThinking || normalizedThinking === "off") {
    return { model, thinkingOptionId: null };
  }

  if (model === "gemini-4-carbon") {
    if (normalizedThinking === "xhigh" || normalizedThinking === "max") {
      return { model, thinkingOptionId: "high" };
    }
    if (normalizedThinking === "minimal") {
      return { model, thinkingOptionId: "low" };
    }
    return { model, thinkingOptionId: normalizedThinking };
  }

  if (normalizedThinking === "max") return { model, thinkingOptionId: "xhigh" };
  if (normalizedThinking === "minimal") return { model, thinkingOptionId: "low" };
  return { model, thinkingOptionId: normalizedThinking };
}

export const ANTIGRAVITY_FALLBACK_PROVIDERS = ["better-paseo-antigravity", "antigravity"] as const;

export function selectAntigravityFallbackTarget(input: {
  model: string;
  thinkingOptionId?: string | null;
  catalog: readonly HostProviderCatalogEntry[];
  config: SmartRouterConfig;
  providerMeta?: readonly ProviderRuntimeMeta[];
  reports: readonly NormalizedUsageReport[];
  disabledProviders: ReadonlySet<string>;
  nowMs: number;
}): HostProviderCatalogEntry | null {
  const slotIds = ANTIGRAVITY_FALLBACK_PROVIDERS.filter(id => {
    const entry = input.catalog.find(row => row.id === id);
    if (!entry?.available || entry.disabled) return false;
    const model = entry.models.find(row => row.id === input.model);
    if (!model) return false;
    if (input.thinkingOptionId && !model.thinkingOptions?.some(t => t.id === input.thinkingOptionId)) {
      return false;
    }
    const report = input.reports.find(row => row.sourceId === id);
    const observed = Date.parse(report?.observedAt ?? "");
    return observed <= input.nowMs && input.nowMs - observed <= 5 * 60_000;
  });
  const { routes, policy, providerControls, cluster } = input.config;
  const healthy = evaluateSameFamilySlots({
    baseFamily: "better-paseo-antigravity", slotIds, routes, policy, providerControls,
    disabledFamilies: cluster.disabledFamilies, disabledProviders: input.disabledProviders,
    model: input.model, providerMeta: input.providerMeta, reports: input.reports,
    nowMs: input.nowMs, enforceFreeBan: true,
  }).filter(slot => slot.evaluation.status === "healthy" && !slot.evaluation.isMetered);
  const target = healthy.sort(compareSameFamilyHealthySlots)[0];
  return input.catalog.find(entry => entry.id === target?.provider) ?? null;
}

export function buildPiFallbackPrompt(params: {
  reason: PiFallbackReason;
  targetProvider: string;
  targetModel: string;
  sourceProvider?: string;
}): string {
  const isOmp = params.sourceProvider === "omp";
  const label = isOmp ? "OMP" : "Pi";
  const loginCmd = isOmp ? "omp login google-ai-ultra && touch ~/.omp/agent/google-ai-ultra.login" : "pi /login google-ai-ultra";
  if (params.reason === "oauth_expired") {
    return `[系统自动回退] ${label} 的 google-ai-ultra OAuth 登录已过期（7 天有效期），已自动原地切换至 ${params.targetProvider}/${params.targetModel} 继续执行。请先核对当前上下文与磁盘最新状态，严格继续未完成步骤，严禁重复已完成的写入或外部副作用；请在合适时机提醒用户在终端执行 \`${loginCmd}\` 续期。请沿用当前对话语言继续。`;
  }
  return `[系统自动回退] ${label} 的 google-ai-ultra 独立月度额度已触及上限，已自动原地切换至 ${params.targetProvider}/${params.targetModel} 继续执行。请先核对当前上下文与磁盘最新状态，严格继续未完成步骤，严禁重复已完成的写入或外部副作用。请沿用当前对话语言继续。`;
}
