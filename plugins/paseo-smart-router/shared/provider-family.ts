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

export const modelFamilySchema = z.enum(["openai", "anthropic", "google", "other"]);
export type ModelFamily = z.output<typeof modelFamilySchema>;

export function resolveModelFamily(
  providerId: string,
  model?: string | null,
  metaMap?: ProviderFamilyLookup,
): ModelFamily {
  const m = (model ?? "").trim().toLowerCase();
  if (m) {
    if (/(?:^|\/)(?:claude|anthropic)|(?:claude|opus|sonnet|haiku)/i.test(m)) return "anthropic";
    if (/(?:^|\/)(?:openai|codex)|(?:^|\/)(?:gpt-|o[134](?:[-.]|$)|chatgpt-)/i.test(m)) return "openai";
    if (/(?:^|\/)(?:google-ai-ultra|google|gemini)/i.test(m)) return "google";
  }
  const base = resolveProviderBaseFamily(providerId, metaMap);
  if (base === "codex") return "openai";
  if (base === "claude") return "anthropic";
  if (base === "better-paseo-antigravity") return "google";
  return "other";
}

export const providerBillingModeSchema = z.enum(["subscription", "metered"]);
export type ProviderBillingMode = z.output<typeof providerBillingModeSchema>;

export const providerAuthStatusSchema = z.enum(["authenticated", "unauthenticated", "unknown"]);
export type ProviderAuthStatus = z.output<typeof providerAuthStatusSchema>;

export const accountRefreshStateSchema = z.enum([
  "idle",
  "refreshing",
  "ready",
  "auth_only",
  "timed_out",
  "failed",
]);
export type AccountRefreshState = z.output<typeof accountRefreshStateSchema>;

export const accountLifecycleStateSchema = z.enum([
  "created_unauthenticated",
  "unavailable",
  "logging_in",
  "authenticated_refreshing",
  "authenticated_ready",
  "authenticated_refresh_degraded",
  "disabled",
  "deleted_dir_retained",
  "reattached",
]);
export type AccountLifecycleState = z.output<typeof accountLifecycleStateSchema>;

export const retainedAccountDirSchema = z.object({
  family: z.enum(["codex", "claude", "better-paseo-antigravity"]),
  slug: z.string().min(1).max(64),
  suggestedId: z.string().min(1).max(96),
  redactedPath: z.string().min(1).max(512),
  hasCredentials: z.boolean(),
  detectedKind: z.enum(["subscription_isolated", "api_key", "unknown"]),
  lifecycleState: z.literal("deleted_dir_retained").default("deleted_dir_retained"),
});
export type RetainedAccountDir = z.output<typeof retainedAccountDirSchema>;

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
  /** Source of `isolatedHomePath` (`"managed"` denotes Paseo `<paseoHome>/providers/<id>`). */
  isolatedHomeOrigin: z.enum(["env", "managed", "custom"]).optional(),
  /** True when Paseo native `oauth_token` or explicit OAuth token env overrides disk CLI login. */
  usesExternalOAuthToken: z.boolean().optional(),
  /** True when Paseo native instance directory/env config is invalid and must fail closed. */
  invalidHomeConfig: z.boolean().optional(),
  authStatus: providerAuthStatusSchema.default("unknown"),
  accountLabel: z.string().max(160).nullable().default(null),
  /** Local anonymous account hash (`acct:...`) when available; never contains emails or raw IDs. */
  accountKey: z.string().max(128).nullable().optional(),
  /** True when server-side revocation currently blocks credits authorization for this slot. */
  creditsAuthRevoked: z.boolean().optional(),
  familyDisabledOnHost: z.boolean().optional(),
  lifecycleState: accountLifecycleStateSchema.optional(),
});

export type ProviderRuntimeMeta = z.output<typeof providerRuntimeMetaSchema>;

export const cooldownWindowKindSchema = z.enum(["session", "weekly", "monthly", "unknown"]);
export type CooldownWindowKind = z.output<typeof cooldownWindowKindSchema>;

export const cooldownModelPoolSchema = z.enum(["gemini", "3p"]);
export type CooldownModelPool = z.output<typeof cooldownModelPoolSchema>;

export const providerCooldownEntrySchema = z.object({
  scope: z.literal("google-ai-ultra").optional(),
  provider: z.string().min(1).max(96),
  untilIso: z.string().min(1).max(64),
  reason: z.string().max(240),
  setAt: z.string().min(1).max(64),
  trigger: z.enum(["threshold", "explicit_error"]).optional(),
  observedUsedPct: z.number().min(0).max(100).optional(),
  windowKind: cooldownWindowKindSchema.optional(),
  windowId: z.string().min(1).max(96).optional(),
  modelPool: cooldownModelPoolSchema.optional(),
  resetsAt: z.string().min(1).max(64).optional(),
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

type FamilyEntry = Pick<ProviderRuntimeMeta, "id" | "baseFamily">;
export type ProviderFamilyLookup = ReadonlyMap<string, FamilyEntry> | readonly FamilyEntry[] | null;

export function resolveProviderBaseFamily(
  providerId: string,
  metaMap?: ProviderFamilyLookup,
): ProviderBaseFamily {
  if (metaMap) {
    const entry =
      metaMap instanceof Map
        ? metaMap.get(providerId)
        : (metaMap as readonly FamilyEntry[]).find((item) => item.id === providerId);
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
  reportBillingHint?: ProviderBillingMode | null;
  /**
   * When true, a non-API-key slot has persisted or live subscription/credits/protection evidence
   * (or unverifiable cold-start Codex state), so manual `controlBillingMode: "metered"` must not
   * bypass subscription cutoff, credits protection, or Fast pacing.
   */
  protectNonApiSubscription?: boolean;
}): ProviderBillingMode {
  // Detected API-key / metered credentials cannot be weakened to "subscription" by user overrides.
  if (
    params.meta?.billingMode === "metered" ||
    params.meta?.hasApiKeyEnv ||
    params.reportBillingHint === "metered"
  ) {
    return "metered";
  }
  if (params.controlBillingMode === "metered") {
    if (params.protectNonApiSubscription) return "subscription";
    return "metered";
  }
  return "subscription";
}

/**
 * Convert upstream rate-limit or error text into a short safe category string so raw provider
 * responses (which can embed bearer tokens, API keys, URLs, or account info) never persist to
 * cooldown files, RPC previews, decision logs, or failover prompts.
 */
export function sanitizeCooldownReason(raw: string | null | undefined): string {
  const text = (raw ?? "").trim();
  if (!text) return "触发限额冷却";
  if (text === "Google AI Ultra 月度额度达限") return text;
  if (/5h|five[_ -]?hour|session/i.test(text) && /已用满|exhausted|limit|quota|100%/i.test(text)) {
    return "5h 窗口已用满";
  }
  if (/week|7d|seven[_ -]?day|周/i.test(text) && /已用满|exhausted|limit|quota|100%/i.test(text)) {
    return "周额度已用满";
  }
  if (/429|rate[_ -]?limit|too many requests|throttl|quota|usage[_ -]?limit|resource[_ -]?exhausted/i.test(text)) {
    return "触发上游限额或速率限制";
  }
  if (/已用满/.test(text) && text.length <= 48 && !/https?:\/\/|sk-|bearer|token|key|@/i.test(text)) {
    return text;
  }
  return "临时配额受限";
}

export const ISOLATED_ACCOUNTS_ROOT_DIR = ".ai-accounts";

export function canonicalAccountFamilyDir(family: ProviderBaseFamily | string): string {
  const low = family.trim().toLowerCase();
  if (isAntigravityFamily(low)) {
    return "antigravity";
  }
  if (low === "codex" || low.startsWith("codex-")) return "codex";
  if (low === "claude" || low.startsWith("claude-")) return "claude";
  if (low === "omp" || low.startsWith("omp-")) return "omp";
  if (low === "pi" || low.startsWith("pi-")) return "pi";
  return low.replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "other";
}

export function deriveAccountSlotSlug(family: ProviderBaseFamily | string, slotId: string): string {
  const familyDir = canonicalAccountFamilyDir(family);
  let raw = slotId.trim().toLowerCase();
  const prefixes =
    familyDir === "antigravity"
      ? ["better-paseo-antigravity-", "antigravity-"]
      : [`${familyDir}-`];
  for (const prefix of prefixes) {
    if (raw.startsWith(prefix)) {
      raw = raw.slice(prefix.length);
      break;
    }
  }
  const clean = raw.replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  return clean || "alt";
}

export function defaultIsolatedAccountRelativePath(
  family: ProviderBaseFamily | string,
  slotId: string,
): string {
  const familyDir = canonicalAccountFamilyDir(family);
  const slotSlug = deriveAccountSlotSlug(family, slotId);
  return `~/${ISOLATED_ACCOUNTS_ROOT_DIR}/${familyDir}/${slotSlug}`;
}

export function toDisabledFamilySet(
  families: ReadonlySet<ProviderBaseFamily> | readonly ProviderBaseFamily[] | null | undefined,
): ReadonlySet<ProviderBaseFamily> {
  if (!families) return new Set<ProviderBaseFamily>();
  return Array.isArray(families) ? new Set(families) : (families as ReadonlySet<ProviderBaseFamily>);
}

export function isFamilyDisabled(
  family: ProviderBaseFamily,
  disabledFamilies:
    | ReadonlySet<ProviderBaseFamily>
    | readonly ProviderBaseFamily[]
    | null
    | undefined,
): boolean {
  if (!disabledFamilies) return false;
  return Array.isArray(disabledFamilies)
    ? disabledFamilies.includes(family)
    : (disabledFamilies as ReadonlySet<ProviderBaseFamily>).has(family);
}

export function isBuiltinOrPrefixedProviderId(providerId: string): boolean {
  return inferBaseFamilyFromId(providerId) !== "other";
}

export function resolveKnownFamilyOrFailClosed(
  providerId: string,
  metaMap?: ReadonlyMap<string, ProviderRuntimeMeta> | readonly ProviderRuntimeMeta[] | null,
  metaUnavailable = false,
): ProviderBaseFamily | null {
  if (metaMap) {
    const entry =
      metaMap instanceof Map
        ? metaMap.get(providerId)
        : (metaMap as readonly ProviderRuntimeMeta[]).find((item) => item.id === providerId);
    if (entry) return entry.baseFamily;
  }
  const inferred = inferBaseFamilyFromId(providerId);
  if (inferred !== "other") return inferred;
  return metaUnavailable ? null : "other";
}

export function deriveAccountLifecycleState(params: {
  enabled: boolean;
  familyDisabledOnHost?: boolean;
  authStatus: ProviderAuthStatus;
  billingMode?: ProviderBillingMode;
  hasApiKeyEnv?: boolean;
  isCustomProfile?: boolean;
  hostAvailable?: boolean;
  activeLoginStatus?: "starting" | "awaiting_user" | "verifying" | null;
  refreshState?: AccountRefreshState | null;
  usageReportStatus?: "available" | "unavailable" | "error" | null;
  recentlyReattached?: boolean;
}): AccountLifecycleState {
  if (!params.enabled || params.familyDisabledOnHost) {
    return "disabled";
  }
  // Once credentials are verified and post-login refresh is active, both login view and preview
  // surface `authenticated_refreshing` consistently (even while login status is still `verifying`).
  if (params.refreshState === "refreshing") {
    return "authenticated_refreshing";
  }
  if (
    params.activeLoginStatus === "starting" ||
    params.activeLoginStatus === "awaiting_user" ||
    params.activeLoginStatus === "verifying"
  ) {
    return "logging_in";
  }

  const isAuthenticated =
    params.authStatus !== "unauthenticated" &&
    (params.authStatus === "authenticated" ||
      params.hasApiKeyEnv === true ||
      params.billingMode === "metered" ||
      (!params.isCustomProfile &&
        (params.usageReportStatus === "available" || params.hostAvailable === true)));

  if (isAuthenticated) {
    if (
      params.refreshState === "timed_out" ||
      params.refreshState === "failed" ||
      params.usageReportStatus === "error"
    ) {
      return "authenticated_refresh_degraded";
    }
    return "authenticated_ready";
  }

  // Built-in Paseo engines whose CLI is unavailable on this host are not pending login.
  if (!params.isCustomProfile && params.hostAvailable === false) {
    return "unavailable";
  }

  if (params.recentlyReattached) {
    return "reattached";
  }
  return "created_unauthenticated";
}
