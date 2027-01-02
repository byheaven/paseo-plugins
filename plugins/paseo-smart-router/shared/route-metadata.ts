import { z } from "zod";
import type { DirectNativeModeChangeReason } from "./mode-mapping";
import type { FailureKind } from "./rate-limit";
import {
  clearCreditsAuthorization,
  isBlockedByNoCreditsBurn,
  routeTierSchema,
  type ProviderControlConfig,
  type SmartRouteConfig,
} from "./settings";

export const SMART_ROUTER_ROUTE_METADATA_KEY = "smart-router.route";
export const SMART_ROUTER_TARGET_MODEL_METADATA_KEY = "smart-router.targetModel";
export const SMART_ROUTER_DIRECT_REROUTE_METADATA_KEY = "smart-router.directReroute";
export const SMART_ROUTER_NO_CREDITS_BURN_METADATA_KEY = "smart-router.noCreditsBurn";
export const SMART_ROUTER_NO_CREDITS_BURN_LABEL_KEY = "smart-router.no-credits-burn";
export const SMART_ROUTER_DRAFT_OVERRIDE_METADATA_KEY = "smart-router.draftOverride";
export const CODEX_CREDITS_TIER_PROVIDER_KEY = "smart-router.creditsTierProvider";
export const CODEX_FAST_MANAGED_METADATA_KEY = "smart-router.codexFastManaged";
export const CODEX_FAST_PINNED_METADATA_KEY = "smart-router.codexFastPinned";
export const NATIVE_MODE_GUARD_METADATA_KEY = "smart-router.nativeModeGuard";
export const CODEX_SUBAGENT_WAIT_GUARD_METADATA_KEY = "smart-router.codexSubagentWaitGuard";
export const DISPATCH_BATCH_METADATA_KEY = "smart-router.dispatchBatch";
export const OPENING_RULE_GUIDANCE_METADATA_KEY = "smart-router.openingRuleGuidance";
export const READONLY_CAPABILITY_METADATA_KEY = "smart-router.readonlyCapability";
export const AGY_SUBAGENT_WAIT_GUARD_METADATA_KEY = "smart-router.agySubagentWaitGuard";
export const TOP_LEVEL_ROLE_PROMPT_METADATA_KEY = "smart-router.topLevelRolePrompt";
export const TOP_LEVEL_ROLE_PROMPT_OPT_OUT_METADATA_KEY = "smart-router.noRolePrompt";
export const TOP_LEVEL_ROLE_PROMPT_OPT_OUT_LABEL_KEY = "smart-router.no-role-prompt";
export {
  STREAM_GUARD_LAST_TRIP_METADATA_KEY,
  STREAM_GUARD_OPT_OUT_LABEL_KEY,
  STREAM_GUARD_OPT_OUT_METADATA_KEY,
} from "./stream-guard";
export const HANDLED_DISCONNECT_AT_METADATA_KEY = "smart-router.handledDisconnectAt";
export const RECOVERY_CLAIM_METADATA_KEY = "smart-router.recoveryClaim";
export const RECOVERY_SWITCHES_METADATA_KEY = "smart-router.recoverySwitches";
export const DELEGATED_STOP_HISTORY_METADATA_KEY = "smart-router.lastDelegatedStop";
export const INTERRUPTED_TASK_RECOVERY_METADATA_KEY = "smart-router.interruptedTaskRecovery";

export const AUTO_RESUME_METADATA_KEY = "smart-router.autoResume";
export const LEGACY_AUTO_RESUME_METADATA_KEY = "ask-inbox.autoResume";

export const ERROR_RETRY_METADATA_KEY = "smart-router.errorRetry";
export const LEGACY_ERROR_RETRY_METADATA_KEY = "ask-inbox.errorRetry";

export const PI_FALLBACK_METADATA_KEY = "smart-router.piFallback";
export const LEGACY_PI_FALLBACK_METADATA_KEY = "ask-inbox.piFallback";

export const CYBER_POLICY_FAILOVER_METADATA_KEY = "smart-router.cyberPolicyFailover";

export const DISMISSED_STOP_METADATA_KEY = "smart-router.dismissedQuotaStop";
export const LEGACY_DISMISSED_STOP_METADATA_KEY = "ask-inbox.dismissedQuotaStop";

export const DISMISSED_RETRY_METADATA_KEY = "smart-router.dismissedErrorRetry";
export const LEGACY_DISMISSED_RETRY_METADATA_KEY = "ask-inbox.dismissedErrorRetry";

// Shared failure handoff contract read by paseo-ask-inbox ErrorCard and Inbox indexer.
export const LAST_ERROR_METADATA_KEY = "ask-inbox.lastError";
export const ERROR_ACK_AT_METADATA_KEY = "ask-inbox.errorAckAt";
export const PENDING_CARD_METADATA_KEY = "ask-inbox.pendingCard";
export const PENDING_CARDS_METADATA_KEY = "ask-inbox.pendingCards";
export const PENDING_CARDS_SYNC_METADATA_KEY = "ask-inbox.pendingCardsSync";
export const DISMISSED_CARD_METADATA_KEY = "ask-inbox.dismissedCard";

export const AUTO_RESUME_MESSAGE_PREFIX = "smart-router:auto-resume:";
export const LEGACY_AUTO_RESUME_MESSAGE_PREFIX = "ask-inbox:auto-resume:";

export const ROUTE_FAILOVER_MESSAGE_PREFIX = "smart-router:route-failover:";

export const BOT_SWITCH_MESSAGE_PREFIX = "smart-router:bot-switch:";
export const LEGACY_BOT_SWITCH_MESSAGE_PREFIX = "ask-inbox:bot-switch:";

export const ERROR_RETRY_MESSAGE_PREFIX = "smart-router:error-retry:";
export const LEGACY_ERROR_RETRY_MESSAGE_PREFIX = "ask-inbox:error-retry:";

export const PI_FALLBACK_MESSAGE_PREFIX = "smart-router:pi-fallback:";
export const LEGACY_PI_FALLBACK_MESSAGE_PREFIX = "ask-inbox:pi-fallback:";

export const routeReasonCodeSchema = z.enum([
  "expiring",
  "burn_urgency",
  "primary_order",
  "secondary_fallback",
  "fallback_tier",
  "usage_unavailable",
  "fail_open_exhausted",
  "mid_session_failover",
  "manual_override",
  "direct_same_family_reroute",
]);

export type RouteReasonCode = z.output<typeof routeReasonCodeSchema>;

export const CREDITS_BURN_FAST_SUMMARY = "正在消耗 credits，已关闭 Fast";

export const codexFastReasonSchema = z.enum([
  "credits_burn_no_fast",
  "expiring_sprint",
  "pace_throttled",
  "used_cutoff",
  "pace_healthy",
  "hysteresis_hold",
  "default_on_no_usage",
  "disabled",
]);

export type CodexFastReason = z.output<typeof codexFastReasonSchema>;

export interface CodexFastManagedMetadata {
  provider: string;
  serviceTier: string;
  sessionKind: "foreground" | "background";
}

export function parseCodexFastManagedMetadata(raw: unknown): CodexFastManagedMetadata | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const provider = typeof rec.provider === "string" ? rec.provider.trim() : "";
  const serviceTier = typeof rec.serviceTier === "string" ? rec.serviceTier.trim() : "";
  const sessionKind =
    rec.sessionKind === "background" || rec.sessionKind === "foreground"
      ? rec.sessionKind
      : null;
  if (!provider || !serviceTier || !sessionKind) return null;
  return { provider, serviceTier, sessionKind };
}

export const routeSwitchTriggerSchema = z.enum([
  "quota_failover",
  "direct_same_family_failover",
  "pi_fallback",
  "cyber_policy_failover",
  "bot_switch",
]);

export type RouteSwitchTrigger = z.output<typeof routeSwitchTriggerSchema>;

export const routeSwitchEventSchema = z.object({
  at: z.string().min(1).max(64),
  fromProvider: z.string().min(1).max(96),
  fromModel: z.string().max(128).nullable(),
  toProvider: z.string().min(1).max(96),
  toModel: z.string().min(1).max(128),
  reason: z.string().min(1).max(240),
  trigger: routeSwitchTriggerSchema.default("quota_failover"),
});

export type RouteSwitchEvent = z.output<typeof routeSwitchEventSchema>;

export const recoverySwitchRecordSchema = z.object({
  id: z.string().min(1).max(96),
  at: z.string().min(1).max(64),
  status: z.enum(["pending", "committed"]).default("committed"),
  trigger: routeSwitchTriggerSchema,
  fromProvider: z.string().min(1).max(96),
  fromModel: z.string().max(128).nullable(),
  toProvider: z.string().min(1).max(96),
  toModel: z.string().min(1).max(128),
});

export type RecoverySwitchRecord = z.output<typeof recoverySwitchRecordSchema>;

export function parseRecoverySwitches(raw: unknown): RecoverySwitchRecord[] {
  if (!Array.isArray(raw)) return [];
  const parsed: RecoverySwitchRecord[] = [];
  for (const item of raw) {
    const res = recoverySwitchRecordSchema.safeParse(item);
    if (res.success) parsed.push(res.data);
  }
  return parsed;
}

export function countRecentRecoverySwitches(
  records: readonly RecoverySwitchRecord[],
  nowMs: number,
  windowMs: number,
): RecoverySwitchRecord[] {
  return records.filter((rec) => {
    const atMs = Date.parse(rec.at);
    return Number.isFinite(atMs) && nowMs - atMs < windowMs && nowMs - atMs >= -60_000;
  });
}

export const delegatedStopHistorySchema = z.object({
  at: z.string().min(1).max(64),
  stoppedAt: z.string().min(1).max(64),
  stopTurnId: z.string().max(128).nullable().optional(),
  provider: z.string().min(1).max(96),
  model: z.string().max(128).nullable(),
});

export type DelegatedStopHistory = z.output<typeof delegatedStopHistorySchema>;

export function parseDelegatedStopHistory(raw: unknown): DelegatedStopHistory | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const parsed = delegatedStopHistorySchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

export const routeProvenanceSchema = z.object({
  decisionId: z.string().min(1).max(64).optional(),
  routeId: z.string().min(1).max(64),
  routeName: z.string().min(1).max(64),
  decidedAt: z.string().min(1).max(64),
  provider: z.string().min(1).max(96),
  model: z.string().min(1).max(128),
  modeId: z.string().max(64).nullable().optional(),
  thinkingOptionId: z.string().max(64).nullable().optional(),
  serviceTier: z.string().max(32).nullable().optional(),
  codexFastReason: codexFastReasonSchema.nullable().optional(),
  tier: routeTierSchema.default("primary"),
  reason: routeReasonCodeSchema,
  reasonSummary: z.string().min(1).max(240),
  quotaSummary: z.string().max(240).nullable().optional(),
  isMetered: z.boolean().optional(),
  usingCreditsBurn: z.boolean().optional(),
  strictBilling: z.boolean().optional(),
  switches: z.array(routeSwitchEventSchema).max(10).default([]),
});

export type RouteProvenance = z.output<typeof routeProvenanceSchema>;

export const routeDecisionEntrySchema = z.object({
  id: z.string().min(1).max(64),
  at: z.string().min(1).max(64),
  kind: z.enum(["create", "failover", "pi_fallback"]),
  routeId: z.string().max(64).nullable(),
  routeName: z.string().max(64).nullable(),
  agentId: z.string().max(128).nullable().optional(),
  agentTitle: z.string().max(160).nullable().optional(),
  provider: z.string().min(1).max(96),
  model: z.string().min(1).max(128),
  thinkingOptionId: z.string().max(64).nullable().optional(),
  serviceTier: z.string().max(32).nullable().optional(),
  codexFastReason: codexFastReasonSchema.nullable().optional(),
  tier: routeTierSchema.nullable().optional(),
  warning: z.string().nullable().optional(),
  isMetered: z.boolean().optional(),
  usingCreditsBurn: z.boolean().optional(),
  thinkingClampedFrom: z.string().nullable().optional(),
  reason: routeReasonCodeSchema,
  reasonSummary: z.string().min(1).max(240),
  quotaSummary: z.string().max(240).nullable().optional(),
  fromProvider: z.string().max(96).nullable().optional(),
  fromModel: z.string().max(128).nullable().optional(),
});

export type RouteDecisionEntry = z.output<typeof routeDecisionEntrySchema>;

export const directRerouteProvenanceSchema = z.object({
  fromProvider: z.string().min(1).max(96),
  toProvider: z.string().min(1).max(96),
  reason: z.string().min(1).max(240),
  at: z.string().min(1).max(64),
});

export type DirectRerouteProvenance = z.output<typeof directRerouteProvenanceSchema>;

export function parseDirectRerouteProvenance(raw: unknown): DirectRerouteProvenance | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const parsed = directRerouteProvenanceSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

export type SessionOrigin =
  | { kind: "routed_active"; routeMeta: RouteProvenance; route: SmartRouteConfig }
  | { kind: "routed_missing"; routeMeta: RouteProvenance }
  | { kind: "direct_opted_out" }
  | { kind: "direct_rerouted"; directMeta: DirectRerouteProvenance }
  | { kind: "direct_native" };

export function classifySessionOrigin(
  metadata: Readonly<Record<string, unknown>> | null | undefined,
  routes: readonly SmartRouteConfig[],
): SessionOrigin {
  const directMeta = parseDirectRerouteProvenance(
    metadata?.[SMART_ROUTER_DIRECT_REROUTE_METADATA_KEY],
  );
  if (directMeta) {
    return { kind: "direct_rerouted", directMeta };
  }
  const routeMeta = parseRouteProvenance(metadata?.[SMART_ROUTER_ROUTE_METADATA_KEY]);
  if (routeMeta) {
    const route = routes.find((r) => r.id === routeMeta.routeId);
    return route
      ? { kind: "routed_active", routeMeta, route }
      : { kind: "routed_missing", routeMeta };
  }
  if (hasDirectRerouteOptOut(metadata)) {
    return { kind: "direct_opted_out" };
  }
  return { kind: "direct_native" };
}

export function hasDirectRerouteOptOut(
  metadata: Record<string, unknown> | null | undefined,
): boolean {
  if (!metadata) return false;
  const raw = metadata[SMART_ROUTER_DIRECT_REROUTE_METADATA_KEY];
  if (raw === false || raw === "off" || raw === "disabled") return true;
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const rec = raw as Record<string, unknown>;
    if (rec.optOut === true || rec.enabled === false) return true;
  }
  return false;
}

const SMART_ROUTER_NO_CREDITS_BURN_UNDERSCORE_ALIAS = "smart_router_no_credits_burn";

// Narrow quote/underscore normalization strictly for the restrictive billing guard (never for opt-outs).
function billingGuardToken(raw: string): string {
  const token = raw.trim();
  if (
    token.length >= 2 &&
    ((token.startsWith('"') && token.endsWith('"')) ||
      (token.startsWith("'") && token.endsWith("'")))
  ) {
    return token.slice(1, -1).trim();
  }
  return token;
}

export function hasNoCreditsBurnOptOut(
  metadata: Readonly<Record<string, unknown>> | null | undefined,
  labels?: Readonly<Record<string, string>> | null,
): boolean {
  const metaVal = metadata?.[SMART_ROUTER_NO_CREDITS_BURN_METADATA_KEY];
  if (metaVal === true || metaVal === "true" || metaVal === "1") return true;
  if (!labels) return false;
  return Object.entries(labels).some(([name, value]) => {
    const key = billingGuardToken(name);
    if (
      key !== SMART_ROUTER_NO_CREDITS_BURN_LABEL_KEY &&
      key !== SMART_ROUTER_NO_CREDITS_BURN_UNDERSCORE_ALIAS
    ) {
      return false;
    }
    return typeof value === "string" && /^(true|1)$/i.test(billingGuardToken(value));
  });
}

export function stripCreditsBurnFromControls(
  controls: Readonly<Record<string, ProviderControlConfig>>,
  opts?: {
    nowMs?: number;
    getAccountKey?: (providerId: string) => string | null;
    revokedProviders?: ReadonlySet<string> | null;
  },
): Record<string, ProviderControlConfig> {
  const out: Record<string, ProviderControlConfig> = {};
  const nowMs = opts?.nowMs ?? Date.now();
  for (const [id, ctrl] of Object.entries(controls)) {
    const accountKey = opts?.getAccountKey ? opts.getAccountKey(id) : undefined;
    // Exclude paid, unmarked, expired, revoked, or account-mismatched credits-burn slots completely under
    // `smart-router.noCreditsBurn: true`, while preserving explicitly authorized `expiring_free` slots.
    out[id] = isBlockedByNoCreditsBurn(ctrl, {
      nowMs,
      accountKey,
      providerId: id,
      revokedProviders: opts?.revokedProviders,
    })
      ? { ...clearCreditsAuthorization(ctrl), paused: true }
      : ctrl;
  }
  return out;
}

export const draftRouteOverrideSchema = z.object({
  routeId: z.string().trim().min(1).max(64),
  candidateIndex: z.number().int().min(0).max(50).optional(),
  provider: z.string().trim().min(1).max(96),
  model: z.string().trim().min(1).max(128),
});

export type DraftRouteOverride = z.output<typeof draftRouteOverrideSchema>;

export const DRAFT_OVERRIDE_INELIGIBLE_STATUSES: ReadonlySet<string> = new Set([
  "disabled_on_host",
  "unavailable_on_host",
  "protected_free_plan",
  "candidate_disabled",
  "paused_globally",
  "in_cooldown",
  "unauthenticated",
]);

export function isDraftOverrideEligibleStatus(
  status: string,
  hasProtectedCredits = false,
  strictNoCreditsBurn = false,
): boolean {
  if (strictNoCreditsBurn) return status === "healthy";
  if (DRAFT_OVERRIDE_INELIGIBLE_STATUSES.has(status)) return false;
  if (hasProtectedCredits && status !== "healthy") return false;
  return true;
}

const SHORT_PROVIDER_LABELS: Readonly<Record<string, string>> = {
  "better-paseo-antigravity": "Antigravity",
  antigravity: "Antigravity",
  claude: "Claude",
  codex: "Codex",
  pi: "Pi",
  omp: "Oh My Pi",
};

/** Compact display label for known engines where the host catalog name is verbose. */
export function shortProviderName(providerId: string): string | null {
  return Object.hasOwn(SHORT_PROVIDER_LABELS, providerId) ? SHORT_PROVIDER_LABELS[providerId]! : null;
}

export function parseDraftRouteOverride(raw: unknown): DraftRouteOverride | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const parsed = draftRouteOverrideSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

export function parseRouteProvenance(raw: unknown): RouteProvenance | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const parsed = routeProvenanceSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

export interface LastErrorMetadata {
  turnId: string | null;
  message: string;
  occurredAt: string;
  failureKind?: FailureKind;
  notifiedDirectly?: boolean;
  retrySummary?: Record<string, unknown>;
}

export function parseLastErrorMetadata(raw: unknown): LastErrorMetadata | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.message !== "string" || !obj.message.trim()) return null;
  if (typeof obj.occurredAt !== "string" || !obj.occurredAt.trim()) return null;
  const failureKind: FailureKind | undefined =
    obj.failureKind === "rate_limit" || obj.failureKind === "error" ? obj.failureKind : undefined;
  return {
    turnId: typeof obj.turnId === "string" && obj.turnId.trim() ? obj.turnId.trim() : null,
    message: obj.message.trim(),
    occurredAt: obj.occurredAt.trim(),
    ...(failureKind ? { failureKind } : {}),
    ...(obj.notifiedDirectly === true ? { notifiedDirectly: true } : {}),
    ...(obj.retrySummary && typeof obj.retrySummary === "object" && !Array.isArray(obj.retrySummary)
      ? { retrySummary: obj.retrySummary as Record<string, unknown> }
      : {}),
  };
}

export interface RecoveryClaimMetadata {
  claimId?: string;
  turnId: string | null;
  claimedAt: string;
  expiresAt: string;
}

export function parseRecoveryClaimMetadata(raw: unknown): RecoveryClaimMetadata | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const claimedAt = typeof obj.claimedAt === "string" ? obj.claimedAt.trim() : "";
  const expiresAt = typeof obj.expiresAt === "string" ? obj.expiresAt.trim() : "";
  if (!claimedAt && !expiresAt) return null;
  const claimId = typeof obj.claimId === "string" && obj.claimId.trim() ? obj.claimId.trim() : undefined;
  const turnId = typeof obj.turnId === "string" && obj.turnId.trim() ? obj.turnId.trim() : null;
  return { ...(claimId ? { claimId } : {}), turnId, claimedAt, expiresAt };
}

const KNOWN_ASK_CARD_STATUSES = new Set(["pending", "answered", "dismissed", "superseded"]);

export function hasPendingAskCard(raw: unknown): boolean {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const obj = raw as Record<string, unknown>;
  return typeof obj.cardId === "string" && obj.cardId.trim().length > 0 && obj.status === "pending";
}

function readRawAskCardIdentity(
  raw: unknown,
): { readonly cardId: string; readonly status: string; readonly createdAt: string } | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const cardId = typeof obj.cardId === "string" ? obj.cardId.trim() : "";
  const status = typeof obj.status === "string" ? obj.status : "";
  if (!cardId) return null;
  const createdAt = typeof obj.createdAt === "string" ? obj.createdAt : "";
  return { cardId, status, createdAt };
}

function readPendingCardsSyncMirror(
  metadata: Readonly<Record<string, unknown>>,
): { readonly present: boolean; readonly mirrorCardId: string | null } {
  const raw = metadata[PENDING_CARDS_SYNC_METADATA_KEY];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { present: false, mirrorCardId: null };
  }
  const mirrorCardId = (raw as Record<string, unknown>).mirrorCardId;
  if (typeof mirrorCardId === "string" && mirrorCardId.trim()) {
    return { present: true, mirrorCardId: mirrorCardId.trim() };
  }
  if (mirrorCardId === null) {
    return { present: true, mirrorCardId: null };
  }
  return { present: false, mirrorCardId: null };
}

function isLegacyMirrorSettled(
  metadata: Readonly<Record<string, unknown>>,
  expectedMirrorId: string,
): boolean {
  const dismissed = readRawAskCardIdentity(metadata[DISMISSED_CARD_METADATA_KEY]);
  if (dismissed?.cardId === expectedMirrorId) return true;
  const rawHistory = metadata["ask-inbox.history"];
  if (rawHistory && typeof rawHistory === "object" && !Array.isArray(rawHistory)) {
    const obj = rawHistory as Record<string, unknown>;
    if (obj.cardId === expectedMirrorId && (obj.action === "dismissed" || obj.action === "answered")) {
      return true;
    }
  }
  return false;
}

/**
 * Mirrors paseo-ask-inbox multi-card reconciliation (`pendingCards` + `pendingCardsSync` + legacy
 * `pendingCard`), failing closed (true) when `pendingCards` is unreadable or contains an unknown
 * status so automatic recovery never wakes an agent while a user question may still be unanswered.
 */
export function hasAnyPendingAskCard(
  metadata: Readonly<Record<string, unknown>> | null | undefined,
): boolean {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return false;
  const rawLegacy = metadata[PENDING_CARD_METADATA_KEY];
  const hasListKey = PENDING_CARDS_METADATA_KEY in metadata && metadata[PENDING_CARDS_METADATA_KEY] != null;
  if (!hasListKey) {
    const legacy = readRawAskCardIdentity(rawLegacy);
    if (legacy && !KNOWN_ASK_CARD_STATUSES.has(legacy.status)) return true;
    return hasPendingAskCard(rawLegacy);
  }
  const rawList = metadata[PENDING_CARDS_METADATA_KEY];
  if (!Array.isArray(rawList)) return true;

  const byId = new Map<string, { readonly cardId: string; readonly createdAt: string }>();
  for (const item of rawList) {
    const parsed = readRawAskCardIdentity(item);
    if (!parsed || !KNOWN_ASK_CARD_STATUSES.has(parsed.status)) return true;
    if (parsed.status !== "pending") continue;
    byId.set(parsed.cardId, { cardId: parsed.cardId, createdAt: parsed.createdAt });
  }

  let ordered = [...byId.values()].sort((a, b) => {
    const cmp = (Date.parse(a.createdAt) || 0) - (Date.parse(b.createdAt) || 0);
    return cmp !== 0 ? cmp : a.cardId.localeCompare(b.cardId);
  });

  const sync = readPendingCardsSyncMirror(metadata);
  const expectedMirrorId = sync.present
    ? sync.mirrorCardId
    : (ordered.length > 0 ? ordered[ordered.length - 1]!.cardId : null);
  const legacy = readRawAskCardIdentity(rawLegacy);
  if (legacy && !KNOWN_ASK_CARD_STATUSES.has(legacy.status)) return true;

  if (!legacy) {
    if (sync.present && expectedMirrorId !== null) {
      ordered = ordered.filter((c) => c.cardId !== expectedMirrorId);
    }
    return ordered.length > 0;
  }

  if (expectedMirrorId !== null && legacy.cardId === expectedMirrorId) {
    if (legacy.status !== "pending") {
      ordered = ordered.filter((c) => c.cardId !== expectedMirrorId);
    }
    return ordered.length > 0;
  }

  if (!sync.present) {
    return ordered.length > 0;
  }

  if (expectedMirrorId !== null && isLegacyMirrorSettled(metadata, expectedMirrorId)) {
    ordered = ordered.filter((c) => c.cardId !== expectedMirrorId);
  }
  if (legacy.status === "pending" && !ordered.some((c) => c.cardId === legacy.cardId)) {
    ordered.push({ cardId: legacy.cardId, createdAt: legacy.createdAt });
  }
  return ordered.length > 0;
}

export const interruptedTaskRecoveryStatusSchema = z.enum([
  "reserved",
  "sent",
  "escalate_pending",
  "escalated",
]);
export type InterruptedTaskRecoveryStatus = z.output<typeof interruptedTaskRecoveryStatusSchema>;

export const interruptedTaskRecoveryChainSchema = z.object({
  chainAnchor: z.string().max(128),
  lastEventId: z.string().min(1).max(96),
  attempts: z.number().int().min(0).max(10),
  maxAttempts: z.number().int().min(1).max(10),
  lastTriggeredAt: z.string().min(1).max(64),
  status: interruptedTaskRecoveryStatusSchema.default("sent"),
  messageId: z.string().max(128).optional(),
  pendingErrorMessage: z.string().max(400).optional(),
});
export type InterruptedTaskRecoveryChain = z.output<typeof interruptedTaskRecoveryChainSchema>;

export function readInterruptedTaskRecoveryChain(
  metadata: Readonly<Record<string, unknown>> | null | undefined,
): InterruptedTaskRecoveryChain | null {
  const raw = metadata?.[INTERRUPTED_TASK_RECOVERY_METADATA_KEY];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const parsed = interruptedTaskRecoveryChainSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

export interface NativeModeGuardMetadataRecord {
  reason?: string;
  fromModeId?: string | null;
  toModeId?: string | null;
}

export function nativeModeGuardPatch(
  change: { modeId: string; reason: DirectNativeModeChangeReason },
  fromModeId: string | null | undefined,
  nowMs: number,
) {
  return {
    [NATIVE_MODE_GUARD_METADATA_KEY]: {
      reason: change.reason,
      fromModeId: fromModeId ?? null,
      toModeId: change.modeId,
      at: new Date(nowMs).toISOString(),
    },
  };
}

export function readNativeModeGuardRecord(
  metadata: Readonly<Record<string, unknown>> | null | undefined,
): NativeModeGuardMetadataRecord | null {
  const raw = metadata?.[NATIVE_MODE_GUARD_METADATA_KEY];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  return {
    reason: typeof rec.reason === "string" ? rec.reason : undefined,
    fromModeId: typeof rec.fromModeId === "string" && rec.fromModeId.trim() ? rec.fromModeId.trim() : null,
    toModeId: typeof rec.toModeId === "string" && rec.toModeId.trim() ? rec.toModeId.trim() : null,
  };
}

export interface AgySubagentWaitGuardStamp {
  version: number;
}

export function readAgySubagentWaitGuardStamp(
  metadata: Readonly<Record<string, unknown>> | null | undefined,
): AgySubagentWaitGuardStamp | null {
  const raw = metadata?.[AGY_SUBAGENT_WAIT_GUARD_METADATA_KEY];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const version = (raw as Record<string, unknown>).version;
  if (typeof version !== "number" || !Number.isInteger(version) || version < 1) return null;
  return { version };
}

export type TopLevelRolePromptEligibility = "pending" | "eligible" | "excluded";

export interface TopLevelRolePromptStamp {
  version: number;
  eligibility?: TopLevelRolePromptEligibility;
}

export function readTopLevelRolePromptStamp(
  metadata: Readonly<Record<string, unknown>> | null | undefined,
): TopLevelRolePromptStamp | null {
  const raw = metadata?.[TOP_LEVEL_ROLE_PROMPT_METADATA_KEY];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const version = rec.version;
  if (typeof version !== "number" || !Number.isInteger(version) || version < 1) return null;
  const eligibility =
    rec.eligibility === "pending" || rec.eligibility === "eligible" || rec.eligibility === "excluded"
      ? rec.eligibility
      : undefined;
  return eligibility ? { version, eligibility } : { version };
}

export function parseTargetModelHint(raw: unknown, expectedProvider: string): string | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as { provider?: unknown; model?: unknown };
  if (typeof rec.provider !== "string" || rec.provider.trim() !== expectedProvider) return null;
  if (typeof rec.model !== "string" || !rec.model.trim()) return null;
  return rec.model.trim();
}
