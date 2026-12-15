import { z } from "zod";

export const providerBaseFamilySchema = z.enum([
  "codex",
  "claude",
  "better-paseo-antigravity",
  "omp",
  "pi",
  "other",
]);

export type ProviderBaseFamily = z.output<typeof providerBaseFamilySchema>;

export const providerBillingModeSchema = z.enum(["subscription", "metered"]);
export type ProviderBillingMode = z.output<typeof providerBillingModeSchema>;

export const providerAuthStatusSchema = z.enum(["authenticated", "unauthenticated", "unknown"]);
export type ProviderAuthStatus = z.output<typeof providerAuthStatusSchema>;

export const providerRuntimeMetaSchema = z.object({
  id: z.string().min(1).max(96),
  label: z.string().min(1).max(128),
  extendsProvider: z.string().min(1).max(96).nullable().default(null),
  baseFamily: providerBaseFamilySchema,
  enabled: z.boolean().default(true),
  isCustomProfile: z.boolean().default(false),
  billingMode: providerBillingModeSchema.default("subscription"),
  hasApiKeyEnv: z.boolean().default(false),
  baseUrlHost: z.string().max(128).nullable().default(null),
  isolatedHomePath: z.string().max(512).nullable().default(null),
  authStatus: providerAuthStatusSchema.default("unknown"),
  accountLabel: z.string().max(160).nullable().default(null),
});

export type ProviderRuntimeMeta = z.output<typeof providerRuntimeMetaSchema>;

export const providerCooldownEntrySchema = z.object({
  provider: z.string().min(1).max(96),
  untilIso: z.string().min(1).max(64),
  reason: z.string().max(240),
  setAt: z.string().min(1).max(64),
});

export type ProviderCooldownEntry = z.output<typeof providerCooldownEntrySchema>;

export function inferBaseFamilyFromId(
  providerId: string,
  extendsProvider?: string | null,
): ProviderBaseFamily {
  const candidates = [extendsProvider, providerId];
  for (const raw of candidates) {
    const id = raw?.trim().toLowerCase() ?? "";
    if (!id) continue;
    if (id === "codex" || id.startsWith("codex-")) return "codex";
    if (id === "claude" || id.startsWith("claude-")) return "claude";
    if (
      id === "better-paseo-antigravity" ||
      id.startsWith("better-paseo-antigravity-") ||
      id === "antigravity" ||
      id.startsWith("antigravity-")
    ) {
      return "better-paseo-antigravity";
    }
    if (id === "omp" || id.startsWith("omp-")) return "omp";
    if (id === "pi" || id.startsWith("pi-")) return "pi";
  }
  return "other";
}

export function resolveProviderBaseFamily(
  providerId: string,
  metaMap?: ReadonlyMap<string, ProviderRuntimeMeta> | readonly ProviderRuntimeMeta[] | null,
): ProviderBaseFamily {
  if (metaMap) {
    const entry =
      metaMap instanceof Map
        ? metaMap.get(providerId)
        : (metaMap as readonly ProviderRuntimeMeta[]).find((item) => item.id === providerId);
    if (entry) return entry.baseFamily;
  }
  return inferBaseFamilyFromId(providerId);
}

export function isCodexFamily(
  providerId: string,
  metaMap?: ReadonlyMap<string, ProviderRuntimeMeta> | readonly ProviderRuntimeMeta[] | null,
): boolean {
  return resolveProviderBaseFamily(providerId, metaMap) === "codex";
}

export function isClaudeFamily(
  providerId: string,
  metaMap?: ReadonlyMap<string, ProviderRuntimeMeta> | readonly ProviderRuntimeMeta[] | null,
): boolean {
  return resolveProviderBaseFamily(providerId, metaMap) === "claude";
}

export function isAntigravityFamily(
  providerId: string,
  metaMap?: ReadonlyMap<string, ProviderRuntimeMeta> | readonly ProviderRuntimeMeta[] | null,
): boolean {
  return resolveProviderBaseFamily(providerId, metaMap) === "better-paseo-antigravity";
}

export function buildProviderMetaMap(
  list: readonly ProviderRuntimeMeta[] | undefined | null,
): Map<string, ProviderRuntimeMeta> {
  const map = new Map<string, ProviderRuntimeMeta>();
  if (!list) return map;
  for (const item of list) {
    map.set(item.id, item);
  }
  return map;
}

export function resolveEffectiveBillingMode(params: {
  providerId: string;
  controlBillingMode?: "auto" | "subscription" | "metered";
  meta?: ProviderRuntimeMeta | null;
}): ProviderBillingMode {
  if (params.controlBillingMode === "metered") return "metered";
  if (params.controlBillingMode === "subscription") return "subscription";
  if (params.meta?.billingMode === "metered" || params.meta?.hasApiKeyEnv) return "metered";
  return "subscription";
}
