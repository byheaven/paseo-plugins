import { randomUUID } from "node:crypto";
import type { PluginHandlerContext, PluginHookPayload, PluginHookResult } from "@getpaseo/plugin/server";
import { DEFERRED_DEFAULT, attachedChild, isReadOnlyCapabilitySession, isReadOnlyDispatch, shouldAutoProtectChildBilling } from "./dispatch-guard";
import type { JsonValue } from "@getpaseo/protocol/agent-types";
import { hasGuardLabel } from "../shared/label-guards";
import {
  NATIVE_MODE_GUARD_OPT_OUT_METADATA_KEY,
  hasNativeModeGuardOptOut,
  isDispatchedOrScheduledSession,
  isNativeModeGuardExcludedHelper,
  shouldGuardDispatch,
  wasGuardedModeDowngraded,
} from "../shared/agent-helpers";
import { resolveDirectNativeMode, resolveDispatchUpgrade, resolveNativeModeForProvider, resolveUnattendedMode } from "../shared/mode-mapping";
import {
  buildProviderMetaMap,
  deriveAccountLifecycleState,
  isAntigravityFamily,
  isClaudeFamily,
  isCodexFamily,
  isFamilyDisabled,
  resolveKnownFamilyOrFailClosed,
  resolveProviderBaseFamily,
  type AccountRefreshState,
  type ProviderBaseFamily,
  type ProviderRuntimeMeta,
  type RetainedAccountDir,
} from "../shared/provider-family";
import {
  AGY_SUBAGENT_WAIT_GUARD_VERSION,
  shouldStampAgySubagentWaitGuard,
} from "../shared/agy-subagent-wait-guard";
import {
  buildTopLevelRolePromptStamp,
  shouldStampTopLevelRolePrompt,
} from "./top-level-role-prompt";
import {
  AGY_SUBAGENT_WAIT_GUARD_METADATA_KEY,
  TOP_LEVEL_ROLE_PROMPT_METADATA_KEY,
  CODEX_CREDITS_TIER_PROVIDER_KEY,
  CODEX_FAST_MANAGED_METADATA_KEY,
  CODEX_FAST_PINNED_METADATA_KEY,
  RECOVERY_SWITCHES_METADATA_KEY,
  nativeModeGuardPatch,
  SMART_ROUTER_DIRECT_REROUTE_METADATA_KEY,
  SMART_ROUTER_DRAFT_OVERRIDE_METADATA_KEY,
  SMART_ROUTER_NO_CREDITS_BURN_METADATA_KEY,
  SMART_ROUTER_ROUTE_METADATA_KEY,
  SMART_ROUTER_TARGET_MODEL_METADATA_KEY,
  hasDirectRerouteOptOut,
  hasNoCreditsBurnOptOut,
  isDraftOverrideEligibleStatus,
  parseDraftRouteOverride,
  parseRecoverySwitches,
  parseRouteProvenance,
  parseTargetModelHint,
  stripCreditsBurnFromControls,
  type DraftRouteOverride,
  type RouteProvenance,
} from "../shared/route-metadata";
import {
  classifyCodexFastSessionKind,
  evaluateCodexFastDecision,
  evaluateEffectiveExpiringWindow,
  evaluateSameFamilySlots,
  isReportObservedAtStale,
  resolveProviderBillingMode,
  resolveVerifiedSameFamily,
  selectPoolWindows,
  selectSameFamilyDirectReroute,
  type CandidateEvaluation,
  type CodexFastDecision,
  type CodexFastSessionKind,
  type ResolvedRouteWinner,
  type SlotAccountIdentity,
} from "../shared/routing-engine";
import type { CodexFastSummary, RoutePreview, RouterPreviewOutput } from "../shared/rpc";
import {
  SMART_ROUTER_PROVIDER_ID,
  canBurnCreditsForSession,
  diagnoseNoCreditsBurnBlock,
  isBlockedByNoCreditsBurn,
  parseStrictIsoTzMs,
  type SmartRouteConfig,
  type SmartRouterConfig,
} from "../shared/settings";
import {
  lookupModelThinkingOptionIds,
  resolveEffectiveThinkingOption,
} from "../shared/thinking-mapping";
import { antigravityPoolForModel, isAntigravityPoolSessionOptional } from "../shared/antigravity-pool";
import { evaluateUsageReadiness, formatStrictReadinessDenial } from "../shared/auto-resume";
import { appliesToModel, matchesUsage } from "../shared/omp-quota";
import {
  hasFiniteWindowReading,
  hasCodexCreditsExposure,
  hasPaidSubscriptionCredits,
  hasSubscriptionQuotaWindows,
  getCodexCreditsRemaining,
  hasConflictingUsageReports,
  isFiveHourSessionWindow,
  isFreePlanReport,
  isProtectedPaidCreditsReport,
  isWeeklySubscriptionWindow,
  type NormalizedUsageReport,
  type NormalizedUsageWindow,
} from "../shared/usage-types";
import { isCreditsBurnReportFresh } from "../shared/routing-engine";
import { refreshForRecovery, type AgentHandle } from "./resume-lifecycle";
import { hasAntigravityNoCreditsLaunch } from "./account-identity";
import { resolveHostRoute } from "./omp-auth";
import type { CooldownStore } from "./cooldown-store";
import type { DecisionLogStore } from "./decision-log";
import type { ProviderStatusCollector } from "./provider-status";
import {
  AGY_CONFLICTING_AUTH_ENV_KEYS,
  CLAUDE_STRIP_AUTH_ENV_KEYS,
  CODEX_STRIP_AUTH_ENV_KEYS,
  EXPLICIT_CREDENTIAL_OR_ENDPOINT_ENV_KEYS,
  redactHostHomePrefix,
} from "./isolated-home-guard";
import {
  CREDITS_BURN_FRESH_WAIT_BUDGET_MS,
  type SmartRouterUsageCache,
  type UsageSnapshot,
} from "./usage-cache";

type Paseo = PluginHandlerContext["paseo"];
type AgentCreatePayload = PluginHookPayload<"agent.create.before">;
type AgentCreateResult = PluginHookResult<"agent.create.before">;

const ISOLATION_PROTECTED_ENV_KEYS = new Set<string>([
  "CODEX_HOME",
  "CLAUDE_CONFIG_DIR",
  "AGY_CLI_FORCE_FILE_TOKEN_STORAGE",
  "HOME",
  "USERPROFILE",
  ...CODEX_STRIP_AUTH_ENV_KEYS,
  ...CLAUDE_STRIP_AUTH_ENV_KEYS,
  ...AGY_CONFLICTING_AUTH_ENV_KEYS,
]);

function stripIsolationOverrideEnv(
  env: Record<string, string> | undefined,
): { changed: boolean; nextEnv: Record<string, string> | undefined } {
  if (!env || typeof env !== "object") return { changed: false, nextEnv: env };
  const next: Record<string, string> = {};
  let changed = false;
  for (const [k, v] of Object.entries(env)) {
    if (ISOLATION_PROTECTED_ENV_KEYS.has(k.toUpperCase())) {
      changed = true;
      continue;
    }
    next[k] = v;
  }
  if (!changed) return { changed: false, nextEnv: env };
  return { changed: true, nextEnv: Object.keys(next).length > 0 ? next : undefined };
}

export function findRouteForModel(
  config: SmartRouterConfig,
  modelId: string | null | undefined,
): SmartRouteConfig | null {
  if (config.routes.length === 0) return null;
  const trimmed = modelId?.trim() || "";
  if (!trimmed || trimmed === "default") {
    return config.routes[0] ?? null;
  }
  const exact = config.routes.find((r) => r.id.toLowerCase() === trimmed.toLowerCase());
  if (exact) return exact;
  const byName = config.routes.find((r) => r.name.toLowerCase() === trimmed.toLowerCase());
  return byName ?? null;
}

function resolveDraftOverrideWinner(params: {
  override: DraftRouteOverride | null;
  route: SmartRouteConfig;
  evaluations: readonly CandidateEvaluation[];
  config: SmartRouterConfig;
  reports: readonly NormalizedUsageReport[];
  providerMeta: readonly ProviderRuntimeMeta[];
  nowMs: number;
  prevFastOn: boolean | undefined;
  prevFastOnByProvider?: Readonly<Record<string, boolean>>;
  knownProtectedProviders?: ReadonlySet<string> | null;
  knownCreditsProviders?: ReadonlySet<string> | null;
  strictNoCreditsBurn?: boolean;
  sessionKind?: CodexFastSessionKind;
  thinkingOptionId?: string | null;
  callerPinnedServiceTier?: string | null;
  reboundedAfterDeclaredAt?: boolean;
}): ResolvedRouteWinner | null {
  const {
    override,
    route,
    evaluations,
    config,
    reports,
    providerMeta,
    nowMs,
    prevFastOn,
    prevFastOnByProvider,
  } = params;
  if (!override) return null;
  if (override.routeId.toLowerCase() !== route.id.toLowerCase()) return null;
  const strict = params.strictNoCreditsBurn === true;

  let matched: CandidateEvaluation | undefined;
  if (typeof override.candidateIndex === "number") {
    const byIndex = evaluations[override.candidateIndex];
    if (
      byIndex &&
      byIndex.candidate.provider === override.provider &&
      byIndex.candidate.model === override.model
    ) {
      matched = byIndex;
    }
  }
  if (!matched) {
    matched = evaluations.find(
      (e) =>
        e.candidate.provider === override.provider &&
        e.candidate.model === override.model &&
        isDraftOverrideEligibleStatus(e.status, e.hasProtectedCredits, strict),
    );
  }
  if (!matched || !isDraftOverrideEligibleStatus(matched.status, matched.hasProtectedCredits, strict)) {
    return null;
  }

  const { candidate } = matched;
  const mergedOptions: Record<string, unknown> = { ...(candidate.providerOptions ?? {}) };
  let codexFast: CodexFastDecision | null = null;
  const metaMap = buildProviderMetaMap(providerMeta);
  const matchingReports = reports.filter((r) => r.sourceId === candidate.provider);
  const billingMode = resolveProviderBillingMode({
    providerId: candidate.provider,
    controlBillingMode: config.providerControls[candidate.provider]?.billingMode,
    meta: metaMap.get(candidate.provider) ?? null,
    matchingReports,
    knownProtectedProviders: params.knownProtectedProviders,
    knownCreditsProviders: params.knownCreditsProviders,
  });
  if (isCodexFamily(candidate.provider, metaMap) && billingMode !== "metered") {
    const pinnedTier = params.callerPinnedServiceTier?.trim();
    if (pinnedTier) {
      mergedOptions.service_tier = pinnedTier;
    } else {
      const codexReport = matchingReports.length === 1 ? matchingReports[0] : undefined;
      const providerPrevFast =
        prevFastOnByProvider && Object.hasOwn(prevFastOnByProvider, candidate.provider)
          ? prevFastOnByProvider[candidate.provider]
          : candidate.provider === "codex"
            ? prevFastOn
            : undefined;
      codexFast = evaluateCodexFastDecision({
        policy: config.policy.codexFast,
        routingPolicy: config.policy,
        report: codexReport,
        nowMs,
        prevFastOn: providerPrevFast,
        usingCreditsBurn: matched.usingCreditsBurn,
        sessionKind: params.sessionKind ?? (strict ? "background" : "foreground"),
        thinkingOptionId: params.thinkingOptionId ?? candidate.thinkingOptionId ?? null,
        reboundedAfterDeclaredAt: params.reboundedAfterDeclaredAt,
      });
      if (config.policy.codexFast.enabled) {
        mergedOptions.service_tier = codexFast.serviceTier;
      }
    }
  }

  const quotaNote = matched.quotaSummary ? `（${matched.quotaSummary}）` : "";
  return {
    candidate,
    provider: candidate.provider,
    model: candidate.model,
    modeId: candidate.modeId?.trim() || null,
    thinkingOptionId: candidate.thinkingOptionId?.trim() || null,
    providerOptions: mergedOptions,
    tier: candidate.tier,
    reason: "manual_override",
    reasonSummary: `本次新建会话手动指定候选${quotaNote}`,
    quotaSummary: matched.quotaSummary,
    codexFast,
  };
}

async function isWorkspaceBackground(
  paseo: Paseo | null | undefined,
  workspaceId: string | null | undefined,
): Promise<boolean> {
  if (!workspaceId || typeof paseo?.workspaces?.ref !== "function") return false;
  try {
    const ws = await paseo.workspaces.ref(workspaceId).refresh();
    return Boolean((ws as { background?: boolean } | null)?.background === true);
  } catch {
    return false;
  }
}

function hasExplicitApiCredentialEnv(
  env: Record<string, string> | null | undefined,
): boolean {
  if (!env) return false;
  for (const [k, v] of Object.entries(env)) {
    if (EXPLICIT_CREDENTIAL_OR_ENDPOINT_ENV_KEYS.has(k.toUpperCase()) && v.trim().length > 0) {
      return true;
    }
  }
  return false;
}

const SAME_FAMILY_REROUTE_FAMILIES = new Set<ProviderBaseFamily>([
  "codex",
  "claude",
  "better-paseo-antigravity",
]);

// A newer revision can withdraw a verified reading, but cannot add one after the dispatch wait.
function finalUsageSnapshot(cache: SmartRouterUsageCache, initial: UsageSnapshot): UsageSnapshot {
  const latest = cache.peekUsageSnapshot(initial.reports);
  return latest.isExpired ? { ...latest, reports: [], fetchedAtMs: 0 } : latest;
}

export async function handleAgentCreateBefore(
  payload: AgentCreatePayload,
  context: {
    paseo: Paseo;
    getConfig: () => SmartRouterConfig;
    usageCache: SmartRouterUsageCache;
    decisionLog: DecisionLogStore;
    cooldownStore?: CooldownStore;
    providerStatus?: ProviderStatusCollector;
    now?: () => number;
    isAgySubagentWaitGuardEnabled?: () => boolean;
    callerAgentId?: string;
    routedLaunch?: boolean;
    scheduledLaunch?: boolean;
    isSettingsUsable?: () => boolean;
    checkAntigravityNoCredits?: (providerId: string) => Promise<boolean>;
    homeDir?: string;
  },
): Promise<AgentCreateResult> {
  const { request } = payload;
  const config = context.getConfig();
  const disabledFamilies = config.cluster.disabledFamilies;
  const agyWaitGuardEnabled = context.isAgySubagentWaitGuardEnabled
    ? context.isAgySubagentWaitGuardEnabled()
    : config.policy.antigravitySubagentWaitGuard === true;

  const runtime = request as typeof request & {
    background?: boolean;
    labels?: Record<string, string>;
    parentAgentId?: string | null;
    detached?: boolean;
    initialPrompt?: string;
  };
  const title = request.config.title ?? null;
  const text = [runtime.initialPrompt, request.config.systemPrompt].filter(Boolean).join("\n");
  const settingsUsableForChild = context.isSettingsUsable ? context.isSettingsUsable() : true;
  const autoProtectChild = shouldAutoProtectChildBilling(
    runtime,
    title,
    text,
    settingsUsableForChild ? config.policy.requireChildBillingProtection : true,
  );
  // An agent caller can also create a detached tab. Only a parent link proves billing scope.
  const agentLaunch = attachedChild(runtime) || Boolean(context.callerAgentId) || context.scheduledLaunch === true;
  const usesDefaultMode = request.config.providerOptions?.plan_mode !== true &&
    (!request.config.modeId?.trim() ||
      (request.config.provider === SMART_ROUTER_PROVIDER_ID && request.config.modeId.trim() === "auto"));
  const readOnly = isReadOnlyCapabilitySession(runtime) || (agentLaunch && isReadOnlyDispatch(title, text));
  const deferDefault = (agentLaunch || context.routedLaunch) && config.policy.nativeUnattendedModeGuard &&
    !readOnly && !runtime.initialPrompt && usesDefaultMode && !hasNativeModeGuardOptOut(runtime);
  const session = {
    internal: request.config.internal,
    background: runtime.background,
    parentAgentId: runtime.parentAgentId,
    metadata: request.metadata,
    labels: runtime.labels,
    currentModeId: request.config.modeId,
    options: request.config.providerOptions,
  };

  if (request.config.provider !== SMART_ROUTER_PROVIDER_ID) {
    const rawRequestEnv = request.env;
    const rawLegacyConfigEnv = (request.config as { env?: Record<string, string> }).env;
    const hasAnyEnv =
      Boolean(rawRequestEnv && Object.keys(rawRequestEnv).length > 0) ||
      Boolean(rawLegacyConfigEnv && Object.keys(rawLegacyConfigEnv).length > 0);
    const guardEnabled = config.policy.nativeUnattendedModeGuard === true;
    const guardSyncEligible = guardEnabled && !readOnly && !deferDefault && !isNativeModeGuardExcludedHelper(session) &&
      !hasNativeModeGuardOptOut(session) && !wasGuardedModeDowngraded(session);

    const hasInheritedRouteProvenance = Boolean(
      parseRouteProvenance(request.metadata?.[SMART_ROUTER_ROUTE_METADATA_KEY]),
    );
    const settingsUsableInitial = context.isSettingsUsable ? context.isSettingsUsable() : true;
    const directNoCreditsBurn =
      hasNoCreditsBurnOptOut(request.metadata, runtime.labels) || autoProtectChild;
    if (directNoCreditsBurn && !settingsUsableInitial) {
      throw new Error(
        "[SR:STRICT_BILLING_GUARD] 本机智能路由配置不可用，无法验证严格不烧付费 credits（smart-router.noCreditsBurn）准入条件，已拒绝直接启动。",
      );
    }
    const callerOptions = request.config.providerOptions ?? {};
    const rawPinnedTier = callerOptions.service_tier ?? request.config.featureValues?.service_tier;
    const pinnedTier =
      typeof rawPinnedTier === "string" && rawPinnedTier.trim().length > 0
        ? rawPinnedTier.trim()
        : undefined;
    const checkNativeFast =
      config.policy.codexFast.enabled &&
      typeof pinnedTier !== "string";
    const needMeta =
      disabledFamilies.length > 0 ||
      hasAnyEnv ||
      guardSyncEligible ||
      agyWaitGuardEnabled ||
      directNoCreditsBurn ||
      (settingsUsableInitial &&
        !request.config.internal &&
        (checkNativeFast || (!hasDirectRerouteOptOut(request.metadata) && !hasInheritedRouteProvenance)));
    let providerMeta = needMeta ? await context.usageCache.getProviderMeta() : [];

    const metaUnavailableInitial = context.usageCache.peekProviderMetaUnavailable();
    const directFamily = resolveKnownFamilyOrFailClosed(
      request.config.provider,
      providerMeta,
      metaUnavailableInitial,
    );

    if (disabledFamilies.length > 0) {
      if (directFamily === null) {
        throw new Error(
          `主机配置元数据暂不可读，无法确认自定义槽位「${request.config.provider}」是否属于本机禁用引擎族，已拒绝直接启动。`,
        );
      }
      if (isFamilyDisabled(directFamily, disabledFamilies)) {
        throw new Error(
          `本机策略已禁用 ${directFamily} 引擎族，禁止直接启动「${request.config.provider}」会话。`,
        );
      }
    }

    // Option B: Same-family auto-reroute for direct native provider launches.
    // Phase 1: gather ALL required async probes (usage snapshot, host catalog, meta, cooldown
    // hydration, and workspace background check) WITHOUT mutating state or logging decisions yet.
    const initialMetaMap = buildProviderMetaMap(providerMeta);
    const verifiedInitialFamily = resolveVerifiedSameFamily({
      providerId: request.config.provider,
      metaMap: initialMetaMap,
      providerMetaUnavailable: metaUnavailableInitial,
    });
    const initialTargetMeta = initialMetaMap.get(request.config.provider) ?? null;
    const hasCallerApiOverride =
      hasExplicitApiCredentialEnv(rawRequestEnv) || hasExplicitApiCredentialEnv(rawLegacyConfigEnv);
    const hasOtherMetaSibling =
      verifiedInitialFamily !== null &&
      providerMeta.some(
        (m) =>
          m.id !== request.config.provider &&
          m.baseFamily === verifiedInitialFamily &&
          m.enabled &&
          !m.hasApiKeyEnv &&
          m.billingMode !== "metered",
      );
    const baseFamilyMeta =
      verifiedInitialFamily !== null ? (initialMetaMap.get(verifiedInitialFamily) ?? null) : null;
    const hasImplicitBaseSibling =
      verifiedInitialFamily !== null &&
      request.config.provider !== verifiedInitialFamily &&
      (!baseFamilyMeta ||
        (baseFamilyMeta.enabled &&
          !baseFamilyMeta.hasApiKeyEnv &&
          baseFamilyMeta.billingMode !== "metered"));
    const eligibleSubscription =
      settingsUsableInitial &&
      verifiedInitialFamily !== null &&
      SAME_FAMILY_REROUTE_FAMILIES.has(verifiedInitialFamily) &&
      !request.config.internal &&
      !hasCallerApiOverride &&
      !hasInheritedRouteProvenance &&
      !initialTargetMeta?.hasApiKeyEnv &&
      initialTargetMeta?.billingMode !== "metered";
    const canAttemptDirectReroute =
      eligibleSubscription &&
      !hasDirectRerouteOptOut(request.metadata) &&
      (hasOtherMetaSibling || hasImplicitBaseSibling);

    const canManageDirectCodexFast =
      settingsUsableInitial &&
      verifiedInitialFamily === "codex" &&
      !request.config.internal &&
      !hasCallerApiOverride &&
      !initialTargetMeta?.hasApiKeyEnv &&
      initialTargetMeta?.billingMode !== "metered" &&
      checkNativeFast;
    const guardNativeFast =
      canManageDirectCodexFast &&
      (eligibleSubscription || config.providerControls[request.config.provider]?.allowCreditsBurn === true);
    let usageSnapshot: UsageSnapshot | null = null;
    let hostProvidersForDirect: Awaited<
      ReturnType<SmartRouterUsageCache["getHostProviders"]>
    > | null = null;
    let prevFastOn: boolean | undefined;
    let prevFastOnByProvider: Record<string, boolean> = {};
    let knownProtectedProviders = new Set<string>();
    let knownCreditsProviders = new Set<string>();

    const directAntigravity =
      (eligibleSubscription || directNoCreditsBurn) &&
      isAntigravityFamily(request.config.provider, providerMeta);
    const needDirectUsageSnapshot =
      (canAttemptDirectReroute ||
        (canManageDirectCodexFast &&
          config.providerControls[request.config.provider]?.allowCreditsBurn === true) ||
        directAntigravity) &&
      verifiedInitialFamily !== null;
    if (needDirectUsageSnapshot || directNoCreditsBurn) {
      const probeNowMs = context.now ? context.now() : Date.now();
      const [snap, hp, fastPrev, fastPrevMap] = await Promise.all([
        context.usageCache.getUsageSnapshotForCreateHook(context.paseo, {
          skipBackgroundRefresh: true,
          antigravityProviders: directAntigravity
            ? canAttemptDirectReroute
              ? "all"
              : [request.config.provider]
            : [],
        }),
        canAttemptDirectReroute
          ? context.usageCache.getHostProviders(context.paseo)
          : context.usageCache.peekHostProviders(),
        context.usageCache.getCodexFastPrevState(),
        context.usageCache.getCodexFastPrevStateByProvider(),
        context.cooldownStore ? context.cooldownStore.listActive(probeNowMs) : Promise.resolve([]),
      ]);
      usageSnapshot = snap;
      hostProvidersForDirect = hp;
      prevFastOn = fastPrev;
      prevFastOnByProvider = fastPrevMap;
      const [kProtected, kCredits, freshMeta] = await Promise.all([
        context.usageCache.getKnownProtectedProviders(),
        context.usageCache.getKnownCreditsProviders(),
        context.usageCache.getProviderMeta(),
      ]);
      knownProtectedProviders = kProtected;
      knownCreditsProviders = kCredits;
      providerMeta = freshMeta;

      // If the cached host snapshot came from cold-start loading / `listAvailable` fallback or has
      // empty models on an available same-family slot, force one fresh snapshot before the final
      // synchronous barrier so explicit-model compatibility checks use live model lists.
      if (canAttemptDirectReroute && request.config.model?.trim()) {
        const preliminaryMetaMap = buildProviderMetaMap(providerMeta);
        const missingSameFamilyModels =
          hostProvidersForDirect.catalogSource !== "snapshot" ||
          hostProvidersForDirect.catalog.some(
            (entry) =>
              entry.available &&
              !entry.disabled &&
              entry.models.length === 0 &&
              resolveVerifiedSameFamily({
                providerId: entry.id,
                metaMap: preliminaryMetaMap,
                providerMetaUnavailable: context.usageCache.peekProviderMetaUnavailable(),
              }) === verifiedInitialFamily,
          );
        if (missingSameFamilyModels) {
          hostProvidersForDirect = await context.usageCache.getHostProviders(context.paseo, {
            forceRefresh: true,
          });
        }
      }

      // Both native and rerouted slots use the same bounded refresh, only for a prospective burn.
      if (
        verifiedInitialFamily !== null &&
        !usageSnapshot.isExpired &&
        (hostProvidersForDirect.snapshotLoaded || guardNativeFast || directNoCreditsBurn)
      ) {
        const preConfig = context.getConfig();
        const preMetaUnavailable = context.usageCache.peekProviderMetaUnavailable();
        const preMetaMap = buildProviderMetaMap(providerMeta);
        const preSlotIds = new Set<string>([request.config.provider]);
        for (const m of providerMeta) {
          if (
            resolveVerifiedSameFamily({
              providerId: m.id,
              metaMap: preMetaMap,
              providerMetaUnavailable: preMetaUnavailable,
            }) === verifiedInitialFamily &&
            m.enabled &&
            !m.hasApiKeyEnv &&
            m.billingMode !== "metered"
          ) {
            preSlotIds.add(m.id);
          }
        }
        for (const availId of hostProvidersForDirect.availableProviders) {
          if (
            resolveVerifiedSameFamily({
              providerId: availId,
              metaMap: preMetaMap,
              providerMetaUnavailable: preMetaUnavailable,
            }) === verifiedInitialFamily
          ) {
            const m = preMetaMap.get(availId);
            if (!m || (m.enabled && !m.hasApiKeyEnv && m.billingMode !== "metered")) {
              preSlotIds.add(availId);
            }
          }
        }
        const preModels = new Map<string, ReadonlySet<string>>();
        for (const entry of hostProvidersForDirect.catalog) {
          if (entry.models.length > 0) {
            preModels.set(entry.id, new Set(entry.models.map((m) => m.id)));
          }
        }
        const preReportBySource = new Map<string, NormalizedUsageReport>();
        for (const r of usageSnapshot.reports) {
          if (!preReportBySource.has(r.sourceId)) preReportBySource.set(r.sourceId, r);
        }
        const preIdentity = (providerId: string): SlotAccountIdentity | null => {
          const accountId =
            usageSnapshot!.slotAccountIds.get(providerId) ??
            context.usageCache.getSlotResolvedAccountId(providerId) ??
            null;
          const accountLabel =
            preReportBySource.get(providerId)?.accountLabel ??
            preMetaMap.get(providerId)?.accountLabel ??
            null;
          return accountId || accountLabel ? { accountId, accountLabel } : null;
        };
        const preCooldowns = context.cooldownStore
          ? context.cooldownStore.peekActive(probeNowMs)
          : [];
        const preDeclaredAtMs = parseStrictIsoTzMs(
          preConfig.policy.codexFast.earlyResetDeclaredAt,
        );
        const preReboundedByProvider =
          context.usageCache.peekReboundedProvidersAfter(preDeclaredAtMs);
        const preWithoutStaleBlock = selectSameFamilyDirectReroute({
          requestedProvider: request.config.provider,
          requestedModel: request.config.model,
          baseFamily: verifiedInitialFamily,
          slotIds: canAttemptDirectReroute ? Array.from(preSlotIds) : [],
          routes: preConfig.routes,
          policy: preConfig.policy,
          reports: usageSnapshot.reports,
          availableProviders: hostProvidersForDirect.snapshotLoaded
            ? hostProvidersForDirect.availableProviders
            : null,
          disabledProviders: hostProvidersForDirect.disabledProviders,
          disabledFamilies: preConfig.cluster.disabledFamilies,
          providerControls: preConfig.providerControls,
          providerMeta,
          providerMetaUnavailable: preMetaUnavailable,
          knownProtectedProviders,
          knownCreditsProviders,
          revokedCreditsProviders: context.usageCache.peekRevokedCreditsBurnProviders(),
          strictNoCreditsBurn: directNoCreditsBurn,
          getAccountKey: id => context.usageCache.getStableAccountKey(id),
          reboundedAfterDeclaredAtByProvider: preReboundedByProvider,
          cooldowns: preCooldowns,
          nowMs: probeNowMs,
          supportedModelsByProvider: preModels,
          requireModelCompatibility: true,
          getSlotAccountIdentity: preIdentity,
          reportsExpired: false,
          reportsStale: false,
          creditsBurnFreshTtlMs: Number.POSITIVE_INFINITY,
        });
        const targetUsesBurn =
          preWithoutStaleBlock.reroute && preWithoutStaleBlock.targetEvaluation.usingCreditsBurn;
        const requestedUsesBurn =
          preWithoutStaleBlock.requestedEvaluation?.usingCreditsBurn === true;
        if (targetUsesBurn || requestedUsesBurn) {
          const relevantProvider = targetUsesBurn
            ? preWithoutStaleBlock.targetProvider
            : request.config.provider;
          const relevantReport = preReportBySource.get(relevantProvider);
          const relevantObservedStale = isReportObservedAtStale(relevantReport, probeNowMs, 60_000);
          if (!usageSnapshot.isFresh || relevantObservedStale) {
            await context.usageCache.getUsageSnapshotForCreateHook(context.paseo, {
              requireFresh: true,
              forceRefresh: true,
              waitBudgetMs: CREDITS_BURN_FRESH_WAIT_BUDGET_MS,
            });
          }
        } else if (!usageSnapshot.isFresh) {
          // Non-burning path: kick off a single non-blocking background refresh with zero wait.
          context.usageCache.scheduleBackgroundRefresh(0);
        }
      }
    }

    // Complete workspace-background and host-provider probes BEFORE the final synchronous barrier
    // so zero awaits remain after authorization is evaluated (P0 #2).
    let workspaceBackground = false;
    if (guardSyncEligible || canManageDirectCodexFast) {
      workspaceBackground = await isWorkspaceBackground(context.paseo, request.workspaceId);
      if (guardSyncEligible && !hostProvidersForDirect) {
        hostProvidersForDirect = await context.usageCache
          .getHostProviders(context.paseo)
          .catch(() => null);
      }
    }

    // Refresh lightweight local credential & account-identity files before the final synchronous
    // barrier so mid-TTL API key or subscription account switches take effect immediately.
    const directCreditsProviders = Object.entries(context.getConfig().providerControls)
      .filter(([, ctrl]) => ctrl?.allowCreditsBurn === true || ctrl?.creditsKind === "expiring_free")
      .map(([id]) => id);
    const directDiskCheck = await context.usageCache
      .refreshDefaultHomeApiKeys({ creditsProviders: directCreditsProviders })
      .catch(() => ({ verified: false, accountKeysByProvider: {}, revocationSeqByProvider: {} }));

    // Pre-check Antigravity zero-paid-credits launch config before the synchronous barrier when
    // `smart-router.noCreditsBurn` is active on an Antigravity direct launch (F1).
    const directAgyNoCreditsAllowed = new Map<string, boolean>();
    if (directNoCreditsBurn && isAntigravityFamily(request.config.provider, providerMeta)) {
      if (!request.config.model?.trim()) {
        throw new Error(
          '严格 Antigravity 会话须指定模型，才能核实所属配额池。请传入 provider: "antigravity/<model>"（如 "antigravity/gemini-4-neon"），或改用智能路由（如 "smart-router/feature"）。',
        );
      }
      const checkNoG1 =
        context.checkAntigravityNoCredits ??
        ((providerId: string) => hasAntigravityNoCreditsLaunch(providerId));
      const agySlots = new Set<string>([request.config.provider]);
      for (const m of providerMeta) {
        if (m.baseFamily === "better-paseo-antigravity" && m.enabled) agySlots.add(m.id);
      }
      await Promise.all(
        Array.from(agySlots).map(async (id) => {
          directAgyNoCreditsAllowed.set(id, await checkNoG1(id).catch(() => false));
        }),
      );
    }

    // === FINAL SYNCHRONOUS VERIFICATION BARRIER (ZERO AWAITS BELOW THIS LINE · P0 #2) ===
    const finalNowMs = context.now ? context.now() : Date.now();
    const finalConfig = context.getConfig();
    const finalSettingsUsable = context.isSettingsUsable ? context.isSettingsUsable() : true;
    const finalDisabledFamilies = finalConfig.cluster.disabledFamilies;
    const finalMetaUnavailable =
      context.usageCache.peekProviderMetaUnavailable() || !directDiskCheck.verified;
    const peekedMeta = context.usageCache.peekProviderMeta();
    const finalProviderMeta = peekedMeta.length > 0 ? peekedMeta : providerMeta;
    const finalMetaMap = buildProviderMetaMap(finalProviderMeta);
    const finalDirectFamily = resolveKnownFamilyOrFailClosed(
      request.config.provider,
      finalProviderMeta,
      finalMetaUnavailable,
    );
    if (finalDisabledFamilies.length > 0) {
      if (finalDirectFamily === null) {
        throw new Error(
          `主机配置元数据暂不可读，无法确认自定义槽位「${request.config.provider}」是否属于本机禁用引擎族，已拒绝直接启动。`,
        );
      }
      if (isFamilyDisabled(finalDirectFamily, finalDisabledFamilies)) {
        throw new Error(
          `本机策略已禁用 ${finalDirectFamily} 引擎族，禁止直接启动「${request.config.provider}」会话。`,
        );
      }
    }

    let effectiveProvider = request.config.provider as string;
    let modified = false;
    const nextConfig = { ...request.config } as typeof request.config & {
      env?: Record<string, string>;
    };
    let nextEnv = request.env;
    let envChanged = false;
    let nextMetadata = request.metadata;
    if (readOnly) {
      nextMetadata = { ...nextMetadata, [NATIVE_MODE_GUARD_OPT_OUT_METADATA_KEY]: true };
      modified = true;
    }
    let reroutedDirect = false;
    let directFast: CodexFastDecision | null = null;
    let pendingDecisionLogEntry: Parameters<DecisionLogStore["append"]>[0] | null = null;

    const finalVerifiedFamily = resolveVerifiedSameFamily({
      providerId: request.config.provider,
      metaMap: finalMetaMap,
      providerMetaUnavailable: finalMetaUnavailable,
    });

    // Re-read live host catalog at the final synchronous barrier so mid-wait disables, model
    // removals, or invalidations take effect immediately instead of relying on pre-wait state (P1 #5).
    const liveHostProvidersForDirect = hostProvidersForDirect
      ? context.usageCache.peekHostProviders()
      : null;
    const canReroute = canAttemptDirectReroute && liveHostProvidersForDirect?.snapshotLoaded === true;

    if (
      (canReroute || guardNativeFast) &&
      liveHostProvidersForDirect &&
      finalSettingsUsable &&
      finalVerifiedFamily !== null &&
      !isFamilyDisabled(finalVerifiedFamily, finalDisabledFamilies) &&
      usageSnapshot !== null
    ) {
      // If background refresh updated the cache while we waited, switch atomically to the latest snapshot (P0 #3).
      const finalSnapshot = finalUsageSnapshot(context.usageCache, usageSnapshot);
      const finalCooldowns = context.cooldownStore
        ? context.cooldownStore.peekActive(finalNowMs)
        : [];
      const finalKnownProtected = context.usageCache.peekKnownProtectedProviders();
      const finalKnownCredits = context.usageCache.peekKnownCreditsProviders();
      const effectiveKnownProtected =
        finalKnownProtected.size > 0 ? finalKnownProtected : knownProtectedProviders;
      const effectiveKnownCredits =
        finalKnownCredits.size > 0 ? finalKnownCredits : knownCreditsProviders;

      const sameFamilySlotIds = new Set<string>([request.config.provider]);
      for (const m of finalProviderMeta) {
        const verifiedM = resolveVerifiedSameFamily({
          providerId: m.id,
          metaMap: finalMetaMap,
          providerMetaUnavailable: finalMetaUnavailable,
        });
        if (
          verifiedM === finalVerifiedFamily &&
          m.enabled &&
          !m.hasApiKeyEnv &&
          m.billingMode !== "metered"
        ) {
          sameFamilySlotIds.add(m.id);
        }
      }
      for (const availId of liveHostProvidersForDirect.availableProviders) {
        const verifiedAvail = resolveVerifiedSameFamily({
          providerId: availId,
          metaMap: finalMetaMap,
          providerMetaUnavailable: finalMetaUnavailable,
        });
        if (verifiedAvail === finalVerifiedFamily) {
          const m = finalMetaMap.get(availId);
          if (!m || (m.enabled && !m.hasApiKeyEnv && m.billingMode !== "metered")) {
            sameFamilySlotIds.add(availId);
          }
        }
      }

      const supportedModelsByProvider = new Map<string, ReadonlySet<string>>();
      for (const entry of liveHostProvidersForDirect.catalog) {
        if (entry.models.length > 0) {
          supportedModelsByProvider.set(
            entry.id,
            new Set(entry.models.map((m) => m.id)),
          );
        }
      }
      const reportBySource = new Map<string, NormalizedUsageReport>();
      for (const r of finalSnapshot.reports) {
        if (!reportBySource.has(r.sourceId)) reportBySource.set(r.sourceId, r);
      }
      const getSlotAccountIdentity = (providerId: string): SlotAccountIdentity | null => {
        const accountId =
          finalSnapshot.slotAccountIds.get(providerId) ??
          context.usageCache.getSlotResolvedAccountId(providerId) ??
          null;
        const accountLabel =
          reportBySource.get(providerId)?.accountLabel ??
          finalMetaMap.get(providerId)?.accountLabel ??
          null;
        if (!accountId && !accountLabel) return null;
        return { accountId, accountLabel };
      };

      // Recompute snapshot freshness strictly from the snapshot's own `fetchedAtMs` at finalNowMs (P0 #3).
      const snapshotAgeMs =
        finalSnapshot.fetchedAtMs > 0
          ? finalNowMs - finalSnapshot.fetchedAtMs
          : Number.POSITIVE_INFINITY;
      const snapshotFresh = finalSnapshot.reports.length > 0 && snapshotAgeMs <= 60_000;
      const snapshotExpired =
        finalSnapshot.isExpired ||
        finalSnapshot.reports.length === 0 ||
        finalSnapshot.fetchedAtMs <= 0 ||
        snapshotAgeMs > 5 * 60_000;

      const noCreditsBurn = directNoCreditsBurn;
      const getAccountKey = (providerId: string): string | null =>
        context.usageCache.getStableAccountKey(providerId, nextConfig.model);
      const directRevocations = context.usageCache.peekRevokedCreditsBurnProviders();
      const effectiveDirectControls = noCreditsBurn
        ? stripCreditsBurnFromControls(finalConfig.providerControls, {
            nowMs: finalNowMs,
            getAccountKey,
            revokedProviders: directRevocations,
          })
        : finalConfig.providerControls;

      const disabledProviders = new Set(liveHostProvidersForDirect.disabledProviders);
      if (directNoCreditsBurn && finalVerifiedFamily === "better-paseo-antigravity") {
        for (const id of sameFamilySlotIds) {
          if (directAgyNoCreditsAllowed.get(id) !== true) disabledProviders.add(id);
        }
      }
      const directDeclaredAtMs = parseStrictIsoTzMs(
        finalConfig.policy.codexFast.earlyResetDeclaredAt,
      );
      const directReboundedByProvider =
        context.usageCache.peekReboundedProvidersAfter(directDeclaredAtMs);
      const reroute = selectSameFamilyDirectReroute({
        requestedProvider: request.config.provider,
        requestedModel: request.config.model,
        baseFamily: finalVerifiedFamily,
        slotIds: canReroute ? Array.from(sameFamilySlotIds) : [],
        routes: finalConfig.routes,
        policy: finalConfig.policy,
        reports: finalSnapshot.reports,
        availableProviders: liveHostProvidersForDirect.snapshotLoaded
          ? liveHostProvidersForDirect.availableProviders
          : null,
        disabledProviders,
        disabledFamilies: finalDisabledFamilies,
        providerControls: effectiveDirectControls,
        providerMeta: finalProviderMeta,
        providerMetaUnavailable: finalMetaUnavailable,
        knownProtectedProviders: effectiveKnownProtected,
        knownCreditsProviders: effectiveKnownCredits,
        revokedCreditsProviders: directRevocations,
        cooldowns: finalCooldowns,
        nowMs: finalNowMs,
        supportedModelsByProvider,
        requireModelCompatibility: true,
        getSlotAccountIdentity,
        reportsExpired: snapshotExpired,
        reportsStale: !snapshotFresh,
        strictNoCreditsBurn: noCreditsBurn,
        getAccountKey,
        reboundedAfterDeclaredAtByProvider: directReboundedByProvider,
      });

      if (reroute.reroute) {
        effectiveProvider = reroute.targetProvider;
        nextConfig.provider = effectiveProvider as typeof nextConfig.provider;
        modified = true;
        reroutedDirect = true;
      }

      const directCreditsBlockReason = noCreditsBurn
        ? diagnoseNoCreditsBurnBlock(finalConfig.providerControls[effectiveProvider], {
            nowMs: finalNowMs,
            accountKey: getAccountKey(effectiveProvider),
            providerId: effectiveProvider,
            revokedProviders: directRevocations,
          })
        : null;
      if (directCreditsBlockReason) {
        throw new Error(
          `[SR:STRICT_BILLING_GUARD] 目标槽位「${effectiveProvider}」被严格计费保护（smart-router.noCreditsBurn）拒绝：${directCreditsBlockReason}。可改用智能路由（如 provider: "smart-router/feature"）或切换至已通过校验的纯订阅槽位。`,
        );
      }

      const target = reroute.reroute ? reroute.targetEvaluation : reroute.requestedEvaluation;
      const directTargetMeta = finalMetaMap.get(effectiveProvider) ?? null;
      const directControl = finalConfig.providerControls[effectiveProvider];
      const targetUnverifiedCreditsBurn =
        directControl?.allowCreditsBurn === true &&
        target?.usingCreditsBurn !== true &&
        target?.status !== "healthy";
      const directSlotEligibleForFast =
        !hasCallerApiOverride &&
        !hasInheritedRouteProvenance &&
        directControl?.paused !== true &&
        directTargetMeta?.enabled !== false &&
        directTargetMeta?.authStatus !== "unauthenticated" &&
        target?.status !== "protected_free_plan" &&
        target?.status !== "disabled_on_host" &&
        target?.status !== "unavailable_on_host" &&
        target?.status !== "paused_globally" &&
        target?.status !== "unauthenticated" &&
        !targetUnverifiedCreditsBurn;
      if (
        finalVerifiedFamily === "codex" &&
        finalConfig.policy.codexFast.enabled &&
        typeof pinnedTier !== "string" &&
        directSlotEligibleForFast &&
        (reroute.reroute || canManageDirectCodexFast || target?.usingCreditsBurn === true)
      ) {
        const matches = finalSnapshot.reports.filter((r) => r.sourceId === effectiveProvider);
        const directBilling = resolveProviderBillingMode({
          providerId: effectiveProvider,
          controlBillingMode: directControl?.billingMode,
          meta: directTargetMeta,
          matchingReports: matches,
          knownProtectedProviders: effectiveKnownProtected,
          knownCreditsProviders: effectiveKnownCredits,
        });
        if (directBilling !== "metered") {
          const directSessionKind = classifyCodexFastSessionKind({
            ...session,
            workspaceBackground,
          });
          directFast = evaluateCodexFastDecision({
            policy: finalConfig.policy.codexFast,
            routingPolicy: finalConfig.policy,
            report: matches.length === 1 ? matches[0] : undefined,
            nowMs: finalNowMs,
            usingCreditsBurn: target?.usingCreditsBurn,
            sessionKind: directSessionKind,
            thinkingOptionId: nextConfig.thinkingOptionId ?? null,
            reboundedAfterDeclaredAt: context.usageCache.hasConfirmedReboundAfter(
              effectiveProvider,
              directDeclaredAtMs,
              getAccountKey(effectiveProvider),
            ),
            prevFastOn: prevFastOnByProvider[effectiveProvider] ??
              (effectiveProvider === "codex" ? prevFastOn : undefined),
          });
          nextConfig.providerOptions = { ...callerOptions, service_tier: directFast.serviceTier };
          nextMetadata = {
            ...(nextMetadata ?? {}),
            [CODEX_FAST_MANAGED_METADATA_KEY]: {
              provider: effectiveProvider,
              serviceTier: directFast.serviceTier,
              sessionKind: directSessionKind,
            } as unknown as JsonValue,
            ...(directFast.reason === "credits_burn_no_fast"
              ? { [CODEX_CREDITS_TIER_PROVIDER_KEY]: effectiveProvider }
              : {}),
          };
          modified = true;
        }
      }

      if (reroute.reroute) {
        const decidedAt = new Date(finalNowMs).toISOString();
        nextMetadata = {
          ...(nextMetadata ?? {}),
          [SMART_ROUTER_DIRECT_REROUTE_METADATA_KEY]: {
            fromProvider: request.config.provider,
            toProvider: effectiveProvider,
            reason: reroute.triggerReason,
            at: decidedAt,
          } as unknown as JsonValue,
        };

        const loggedModel = nextConfig.model?.trim() || "(default)";
        pendingDecisionLogEntry = {
          at: decidedAt,
          kind: "create",
          routeId: `direct:${finalVerifiedFamily}`,
          routeName: "直连同家族切换",
          agentTitle: request.config.title ?? null,
          provider: effectiveProvider,
          model: loggedModel,
          thinkingOptionId: nextConfig.thinkingOptionId ?? null,
          serviceTier: directFast?.serviceTier ?? (typeof pinnedTier === "string" ? pinnedTier : null),
          codexFastReason: directFast?.reason,
          tier: null,
          reason: "direct_same_family_reroute",
          reasonSummary: `直连 ${request.config.provider} 不可用（${reroute.triggerReason}），已同家族切换至 ${effectiveProvider}`,
          quotaSummary: reroute.targetEvaluation.quotaSummary,
          fromProvider: request.config.provider,
          fromModel: nextConfig.model?.trim() || null,
        };
      }
    }

    // Cover direct native Codex launches even when reroute/host-provider catalog was unavailable or
    // skipped (e.g. `directReroute: false` or single-account host). Caller-pinned `service_tier`
    // stays completely untouched (no metadata mutation), and unverified credits-burn/Free/paused/
    // unauthenticated/metered/inherited-route slots stay fail-closed.
    if (
      !directFast &&
      typeof pinnedTier !== "string" &&
      finalVerifiedFamily === "codex" &&
      finalSettingsUsable &&
      !request.config.internal &&
      !hasCallerApiOverride &&
      !hasInheritedRouteProvenance &&
      finalConfig.policy.codexFast.enabled &&
      finalConfig.providerControls[effectiveProvider]?.paused !== true
    ) {
      const fallbackMeta = finalMetaMap.get(effectiveProvider) ?? null;
      const fallbackControl = finalConfig.providerControls[effectiveProvider];
      if (fallbackMeta?.enabled !== false && fallbackMeta?.authStatus !== "unauthenticated") {
        const fallbackSnap = usageSnapshot
          ? finalUsageSnapshot(context.usageCache, usageSnapshot)
          : context.usageCache.peekUsageSnapshot();
        const fallbackMatches = fallbackSnap.reports.filter((r) => r.sourceId === effectiveProvider);
        const fallbackKnownProtected = context.usageCache.peekKnownProtectedProviders();
        const fallbackKnownCredits = context.usageCache.peekKnownCreditsProviders();
        const effectiveFallbackProtected =
          fallbackKnownProtected.size > 0 ? fallbackKnownProtected : knownProtectedProviders;
        const effectiveFallbackCredits =
          fallbackKnownCredits.size > 0 ? fallbackKnownCredits : knownCreditsProviders;
        const fallbackBilling = resolveProviderBillingMode({
          providerId: effectiveProvider,
          controlBillingMode: fallbackControl?.billingMode,
          meta: fallbackMeta,
          matchingReports: fallbackMatches,
          knownProtectedProviders: effectiveFallbackProtected,
          knownCreditsProviders: effectiveFallbackCredits,
        });
        const fallbackFreeOrProtected =
          finalConfig.policy.excludeFreePlans &&
          (effectiveFallbackProtected.has(effectiveProvider) ||
            fallbackMatches.some((r) => isProtectedPaidCreditsReport(r)));
        const fallbackReport =
          !fallbackSnap.isExpired && fallbackMatches.length === 1 ? fallbackMatches[0] : undefined;
        const fallbackRevokedCredits = context.usageCache.peekRevokedCreditsBurnProviders();
        const fallbackAcctKey = context.usageCache.getStableAccountKey(
          effectiveProvider,
          nextConfig.model,
        );
        const fallbackAllowBurn = canBurnCreditsForSession(fallbackControl, directNoCreditsBurn, {
          nowMs: finalNowMs,
          accountKey: fallbackAcctKey,
          providerId: effectiveProvider,
          revokedProviders: fallbackRevokedCredits,
        });
        const fallbackHasCreditsRisk =
          fallbackControl?.allowCreditsBurn === true ||
          fallbackRevokedCredits.has(effectiveProvider) ||
          effectiveFallbackCredits.has(effectiveProvider) ||
          fallbackMatches.some((r) => hasPaidSubscriptionCredits(r));

        let fallbackUsingCreditsBurn = false;
        let fallbackCreditsBlocked = false;
        if (fallbackHasCreditsRisk) {
          const readiness = evaluateUsageReadiness({
            provider: effectiveProvider,
            model: nextConfig.model,
            reports: fallbackSnap.reports,
            nowMs: finalNowMs,
            providerMeta: finalProviderMeta,
            weeklyCutoffPct: finalConfig.policy.weeklyCutoffPct,
            sessionCutoffPct: finalConfig.policy.sessionCutoffPct,
            excludeFreePlans: finalConfig.policy.excludeFreePlans,
            enforceStrictRecoveryGuards: true,
            allowCreditsBurn: fallbackAllowBurn,
            strictNoCreditsBurn: directNoCreditsBurn,
            revokedCreditsProviders: fallbackRevokedCredits,
            knownProtectedProviders: effectiveFallbackProtected,
            knownCreditsProviders: effectiveFallbackCredits,
            snapshotFetchedAtMs: fallbackSnap.fetchedAtMs > 0 ? fallbackSnap.fetchedAtMs : null,
            creditsBurnFreshTtlMs: 60_000,
          });
          if (readiness.status === "ready" && readiness.usingCreditsBurn) {
            fallbackUsingCreditsBurn = true;
          } else if (readiness.status !== "ready") {
            // Unverified/revoked/stale-68s/exhausted credits-bearing slot: fail closed (H3).
            fallbackCreditsBlocked = true;
          }
        }
        if (
          fallbackBilling !== "metered" &&
          !fallbackFreeOrProtected &&
          !fallbackCreditsBlocked
        ) {
          const directSessionKind = classifyCodexFastSessionKind({
            ...session,
            workspaceBackground,
          });
          const fallbackDeclaredAtMs = parseStrictIsoTzMs(
            finalConfig.policy.codexFast.earlyResetDeclaredAt,
          );
          directFast = evaluateCodexFastDecision({
            policy: finalConfig.policy.codexFast,
            routingPolicy: finalConfig.policy,
            report: fallbackReport,
            nowMs: finalNowMs,
            usingCreditsBurn: fallbackUsingCreditsBurn,
            sessionKind: directSessionKind,
            thinkingOptionId: nextConfig.thinkingOptionId ?? null,
            reboundedAfterDeclaredAt: context.usageCache.hasConfirmedReboundAfter(
              effectiveProvider,
              fallbackDeclaredAtMs,
              fallbackAcctKey,
            ),
            prevFastOn:
              prevFastOnByProvider[effectiveProvider] ??
              (effectiveProvider === "codex" ? prevFastOn : undefined),
          });
          nextConfig.providerOptions = { ...callerOptions, service_tier: directFast.serviceTier };
          nextMetadata = {
            ...(nextMetadata ?? {}),
            [CODEX_FAST_MANAGED_METADATA_KEY]: {
              provider: effectiveProvider,
              serviceTier: directFast.serviceTier,
              sessionKind: directSessionKind,
            } as unknown as JsonValue,
            ...(directFast.reason === "credits_burn_no_fast"
              ? { [CODEX_CREDITS_TIER_PROVIDER_KEY]: effectiveProvider }
              : {}),
          };
          modified = true;
        }
      }
    }

    // Unconditional final strict admission barrier for `smart-router.noCreditsBurn: true` (C1):
    // cannot be bypassed by disabling Fast, pinning service_tier, opting out of direct reroute,
    // lacking same-family siblings, or expired/unverifiable quota snapshots.
    if (directNoCreditsBurn) {
      if (!finalSettingsUsable || !directDiskCheck.verified) {
        throw new Error(
          "[SR:STRICT_BILLING_GUARD] 本机智能路由配置不可用或正在刷新，无法验证严格不烧付费 credits（smart-router.noCreditsBurn）准入条件，已拒绝直接启动。",
        );
      }
      const strictControl = finalConfig.providerControls[effectiveProvider];
      const strictTargetMeta = finalMetaMap.get(effectiveProvider) ?? null;
      const strictAcctKey = context.usageCache.getStableAccountKey(
        effectiveProvider,
        nextConfig.model,
      );
      const strictRevokedCredits = context.usageCache.peekRevokedCreditsBurnProviders();
      if (strictControl?.paused === true) {
        throw new Error(`[SR:STRICT_BILLING_GUARD] 目标槽位「${effectiveProvider}」已全局停用，严格会话拒绝直接启动。`);
      }
      const strictSnap = usageSnapshot
        ? finalUsageSnapshot(context.usageCache, usageSnapshot)
        : context.usageCache.peekUsageSnapshot();
      const strictSnapAgeMs =
        strictSnap.fetchedAtMs > 0 ? finalNowMs - strictSnap.fetchedAtMs : Number.POSITIVE_INFINITY;
      const strictSnapExpired =
        strictSnap.isExpired ||
        strictSnap.reports.length === 0 ||
        strictSnap.fetchedAtMs <= 0 ||
        strictSnapAgeMs > 5 * 60_000;
      const strictMatching = strictSnap.reports.filter((r) =>
        matchesUsage(r, effectiveProvider, nextConfig.model),
      );
      const strictKnownProtected = context.usageCache.peekKnownProtectedProviders();
      const strictKnownCredits = context.usageCache.peekKnownCreditsProviders();
      const effectiveStrictKnownProtected =
        strictKnownProtected.size > 0 ? strictKnownProtected : knownProtectedProviders;
      const effectiveStrictKnownCredits =
        strictKnownCredits.size > 0 ? strictKnownCredits : knownCreditsProviders;
      const singleStrictReport = strictMatching.length === 1 ? strictMatching[0] : undefined;
      const strictHasCreditsBalance =
        strictMatching.some(hasCodexCreditsExposure) ||
        effectiveStrictKnownCredits.has(effectiveProvider);
      const strictCreditsFresh =
        singleStrictReport !== undefined &&
        singleStrictReport.status === "available" &&
        isCreditsBurnReportFresh({
          report: singleStrictReport,
          nowMs: finalNowMs,
          snapshotFetchedAtMs: strictSnap.fetchedAtMs > 0 ? strictSnap.fetchedAtMs : null,
          freshTtlMs: 60_000,
        });
      const strictBlockReason = diagnoseNoCreditsBurnBlock(strictControl, {
        nowMs: finalNowMs,
        accountKey: strictAcctKey,
        providerId: effectiveProvider,
        revokedProviders: strictRevokedCredits,
        hasCreditsBalance: strictHasCreditsBalance,
        creditsFresh: strictCreditsFresh,
      });
      if (strictBlockReason) {
        throw new Error(
          `[SR:STRICT_BILLING_GUARD] 目标槽位「${effectiveProvider}」被严格计费保护（smart-router.noCreditsBurn）拒绝：${strictBlockReason}。可改用智能路由（如 provider: "smart-router/feature"）或切换至其他已就绪纯订阅槽位。`,
        );
      }
      const strictBilling = resolveProviderBillingMode({
        providerId: effectiveProvider,
        controlBillingMode: strictControl?.billingMode,
        meta: strictTargetMeta,
        matchingReports: strictMatching,
        knownProtectedProviders: effectiveStrictKnownProtected,
        knownCreditsProviders: effectiveStrictKnownCredits,
      });
      if (hasCallerApiOverride || strictBilling === "metered") {
        throw new Error(
          `[SR:STRICT_BILLING_GUARD] 当前会话标记为严禁消耗付费 credits/按量计费（smart-router.noCreditsBurn），拒绝进入按量槽位「${effectiveProvider}」。`,
        );
      }
      const strictCooldowns = context.cooldownStore
        ? context.cooldownStore.peekActive(finalNowMs)
        : [];
      if (strictCooldowns.some((c) => appliesToModel(c, effectiveProvider, nextConfig.model))) {
        throw new Error(
          `[SR:STRICT_BILLING_GUARD] 目标槽位「${effectiveProvider}」当前处于限额冷却中，严格会话拒绝直接启动。`,
        );
      }
      if (hasConflictingUsageReports(strictMatching)) {
        throw new Error(
          `[SR:STRICT_BILLING_GUARD] 目标槽位「${effectiveProvider}」配额读数存在冲突，严格会话拒绝直接启动。`,
        );
      }
      if (
        isAntigravityFamily(effectiveProvider, finalProviderMeta) &&
        directAgyNoCreditsAllowed.get(effectiveProvider) !== true
      ) {
        throw new Error(
          `[SR:STRICT_BILLING_GUARD] 目标 Antigravity 槽位「${effectiveProvider}」未显式配置唯一的 --settings '{"useG1Credits":false}' 启动参数，严格会话拒绝启动。`,
        );
      }
      const strictAllowFreeCredits = canBurnCreditsForSession(strictControl, true, {
        nowMs: finalNowMs,
        accountKey: strictAcctKey,
        providerId: effectiveProvider,
        revokedProviders: strictRevokedCredits,
      });
      const isStrictAgy = isAntigravityFamily(effectiveProvider, finalProviderMeta);
      const strictBaseFamily = resolveProviderBaseFamily(effectiveProvider, finalProviderMeta);
      const strictWeeklyWin = singleStrictReport
        ? (selectPoolWindows(
            effectiveProvider,
            nextConfig.model ?? "",
            singleStrictReport.windows,
            strictBaseFamily,
          ).weekly ??
            (isStrictAgy
              ? undefined
              : singleStrictReport.windows.find((w) => isWeeklySubscriptionWindow(w))))
        : undefined;
      const strictWeeklyResetMs =
        strictWeeklyWin?.resetsAt && Number.isFinite(Date.parse(strictWeeklyWin.resetsAt))
          ? Date.parse(strictWeeklyWin.resetsAt)
          : null;
      const strictWeeklyRemPct =
        typeof strictWeeklyWin?.remainingPct === "number"
          ? strictWeeklyWin.remainingPct
          : typeof strictWeeklyWin?.usedPct === "number"
            ? Math.max(0, 100 - strictWeeklyWin.usedPct)
            : null;
      const strictObsMs =
        singleStrictReport?.observedAt && Number.isFinite(Date.parse(singleStrictReport.observedAt))
          ? Date.parse(singleStrictReport.observedAt)
          : null;
      const strictDeclaredAtMs = parseStrictIsoTzMs(
        finalConfig.policy.codexFast.earlyResetDeclaredAt,
      );
      const strictIsExpiring = evaluateEffectiveExpiringWindow({
        baseFamily: strictBaseFamily,
        upstreamResetMs: strictWeeklyResetMs,
        durationSeconds: strictWeeklyWin?.durationSeconds ?? null,
        remainingPct: strictWeeklyRemPct,
        observedAtMs: strictObsMs,
        reboundedAfterDeclaredAt: context.usageCache.hasConfirmedReboundAfter(
          effectiveProvider,
          strictDeclaredAtMs,
          strictAcctKey,
        ),
        policy: finalConfig.policy,
        nowMs: finalNowMs,
      }).isExpiring;
      const strictWeeklyCutoffPct = Math.min(finalConfig.policy.weeklyCutoffPct, strictIsExpiring ? 98 : 95);
      const strictSessionCutoffPct = Math.min(finalConfig.policy.sessionCutoffPct, 95);
      const tryDirectGrace = () =>
        evaluatePureSubscriptionLaunchGrace({
          mode: "launch",
          provider: effectiveProvider,
          model: nextConfig.model,
          config: finalConfig,
          settingsUsable: finalSettingsUsable,
          usageCache: context.usageCache,
          cooldownStore: context.cooldownStore,
          nowMs: finalNowMs,
          hasExplicitApiEnv: hasCallerApiOverride,
          matchingReports: strictMatching,
          snapExpired: strictSnapExpired,
          knownProtected: effectiveStrictKnownProtected,
          knownCredits: effectiveStrictKnownCredits,
          revokedCredits: strictRevokedCredits,
          weeklyCutoffPct: strictWeeklyCutoffPct,
          sessionCutoffPct: strictSessionCutoffPct,
          providerMeta: finalProviderMeta,
          metaUnavailable: finalMetaUnavailable,
          labels: runtime.labels,
          metadata: nextMetadata,
        });
      let directAdmittedViaGrace = false;
      if (strictSnapExpired) {
        const grace = tryDirectGrace();
        if (grace.eligible) {
          directAdmittedViaGrace = true;
          console.warn(
            `[smart-router:strict-grace] admitting direct launch for ${effectiveProvider} (${grace.summary})`,
          );
        } else {
          throw new Error(
            `[SR:STRICT_BILLING_GUARD] 目标槽位「${effectiveProvider}」配额读数已过期或缺失，严格会话拒绝直接启动。`,
          );
        }
      }
      if (!directAdmittedViaGrace) {
        const strictReadiness = evaluateUsageReadiness({
          provider: effectiveProvider,
          model: nextConfig.model,
          reports: strictSnap.reports,
          nowMs: finalNowMs,
          providerMeta: finalProviderMeta,
          weeklyCutoffPct: strictWeeklyCutoffPct,
          sessionCutoffPct: strictSessionCutoffPct,
          excludeFreePlans: true,
          enforceStrictRecoveryGuards: true,
          allowCreditsBurn: strictAllowFreeCredits,
          strictNoCreditsBurn: true,
          revokedCreditsProviders: strictRevokedCredits,
          knownProtectedProviders: effectiveStrictKnownProtected,
          knownCreditsProviders: effectiveStrictKnownCredits,
          snapshotFetchedAtMs: strictSnap.fetchedAtMs > 0 ? strictSnap.fetchedAtMs : null,
          creditsBurnFreshTtlMs: 60_000,
        });
        if (strictReadiness.status !== "ready") {
          const grace =
            strictReadiness.status === "unverifiable" ? tryDirectGrace() : { eligible: false as const, reason: "not_transient" };
          if (grace.eligible) {
            console.warn(
              `[smart-router:strict-grace] admitting direct launch for ${effectiveProvider} (${grace.summary})`,
            );
          } else {
            throw new Error(
              formatStrictReadinessDenial(effectiveProvider, strictReadiness, {
                verb: "拒绝直接启动",
                mode: "launch",
                weeklyCutoffPct: strictWeeklyCutoffPct,
                sessionCutoffPct: strictSessionCutoffPct,
              }),
            );
          }
        } else if (strictReadiness.usingCreditsBurn) {
          const remCredits = singleStrictReport ? getCodexCreditsRemaining(singleStrictReport) : null;
          if (
            !strictAllowFreeCredits ||
            remCredits === null ||
            remCredits <= 0 ||
            !isCreditsBurnReportFresh({
              report: singleStrictReport,
              nowMs: finalNowMs,
              snapshotFetchedAtMs: strictSnap.fetchedAtMs > 0 ? strictSnap.fetchedAtMs : null,
              freshTtlMs: 60_000,
            })
          ) {
            throw new Error(
              `[SR:STRICT_BILLING_GUARD] 目标槽位「${effectiveProvider}」的临期免费 credits 余额读数已过期或耗尽，严格会话拒绝直接启动。`,
            );
          }
        }
      }
      if (
        (autoProtectChild && nextMetadata?.[SMART_ROUTER_NO_CREDITS_BURN_METADATA_KEY] !== true) ||
        nextMetadata?.[SMART_ROUTER_FRESH_LAUNCH_METADATA_KEY] !== true
      ) {
        modified = true;
        nextMetadata = {
          ...(nextMetadata ?? {}),
          ...(autoProtectChild ? { [SMART_ROUTER_NO_CREDITS_BURN_METADATA_KEY]: true } : {}),
          [SMART_ROUTER_FRESH_LAUNCH_METADATA_KEY]: true,
        };
      }
    }

    // Protect direct sessions targeting an isolated custom provider, ANY direct same-family
    // rerouted session, AND any strict `noCreditsBurn` native launch (so CODEX_HOME/CLAUDE_CONFIG_DIR
    // overrides can never divert execution away from the admitted account) on BOTH `request.env`
    // and legacy `config.env`.
    if (hasAnyEnv) {
      const targetMeta = finalMetaMap.get(effectiveProvider);
      const shouldStripDirectEnv =
        reroutedDirect ||
        directNoCreditsBurn ||
        Boolean(targetMeta?.isCustomProfile && targetMeta.isolatedHomePath);
      if (shouldStripDirectEnv) {
        const strippedReq = stripIsolationOverrideEnv(rawRequestEnv);
        const strippedCfg = stripIsolationOverrideEnv(rawLegacyConfigEnv);
        if (strippedReq.changed || strippedCfg.changed) {
          modified = true;
          if (strippedCfg.changed) {
            if (strippedCfg.nextEnv) nextConfig.env = strippedCfg.nextEnv;
            else delete nextConfig.env;
          }
          if (strippedReq.changed) {
            nextEnv = strippedReq.nextEnv ?? {};
            envChanged = true;
          }
        }
      }
    }

    const effectiveGuardEnabled =
      finalSettingsUsable && finalConfig.policy.nativeUnattendedModeGuard === true;
    if (guardSyncEligible && effectiveGuardEnabled &&
        !isNativeModeGuardExcludedHelper({ ...session, workspaceBackground })) {
      const targetCatalog = hostProvidersForDirect?.catalog.find(
        (c) => c.id === effectiveProvider,
      );
      const resolvedDirectMode = resolveDirectNativeMode({
        requestedModeId: request.config.modeId,
        providerOptions: nextConfig.providerOptions,
        targetProvider: effectiveProvider,
        providerModes: targetCatalog?.modes,
        providerMeta: finalProviderMeta,
        isDispatchedOrScheduled: isDispatchedOrScheduledSession(session),
      });
      if (resolvedDirectMode.changed) {
        modified = true;
        nextConfig.modeId = resolvedDirectMode.modeId;
        if (resolvedDirectMode.extraProviderOptions) {
          nextConfig.providerOptions = { ...nextConfig.providerOptions, ...resolvedDirectMode.extraProviderOptions };
        }
        nextMetadata = {
          ...nextMetadata,
          ...nativeModeGuardPatch(resolvedDirectMode, request.config.modeId, finalNowMs),
        };
      }
    }

    if (effectiveGuardEnabled && (readOnly || deferDefault) && !request.config.modeId?.trim()) {
      nextConfig.modeId = resolveNativeModeForProvider({
        requestedModeId: "default", targetProvider: effectiveProvider, providerMeta: finalProviderMeta,
      }).modeId;
      if (deferDefault && nextConfig.modeId) nextMetadata = { ...nextMetadata, [DEFERRED_DEFAULT]: nextConfig.modeId };
      modified = true;
    }
    // The official provider defaults to full access even when unattended mode is opted out.
    if (effectiveProvider === "antigravity" && !nextConfig.modeId?.trim()) {
      nextConfig.modeId = "default";
      modified = true;
    }

    // Persist admitted Antigravity `{provider, model}` on direct launches so `agent.open.before`
    // (whose SDK request omits `model` and delivers labels late) verifies the exact `gemini`/`3p`
    // pool for both quota and cooldown isolation (F1).
    if (
      isAntigravityFamily(effectiveProvider, finalProviderMeta) &&
      typeof nextConfig.model === "string" &&
      nextConfig.model.trim()
    ) {
      const existingHint = parseTargetModelHint(
        nextMetadata?.[SMART_ROUTER_TARGET_MODEL_METADATA_KEY],
        effectiveProvider,
      );
      if (existingHint !== nextConfig.model.trim()) {
        modified = true;
        nextMetadata = {
          ...(nextMetadata ?? {}),
          [SMART_ROUTER_TARGET_MODEL_METADATA_KEY]: {
            provider: effectiveProvider,
            model: nextConfig.model.trim(),
          } as unknown as JsonValue,
        };
      }
    }

    const effectiveAgyWaitGuardEnabled = context.isAgySubagentWaitGuardEnabled
      ? context.isAgySubagentWaitGuardEnabled()
      : finalSettingsUsable && finalConfig.policy.antigravitySubagentWaitGuard === true;
    if (
      shouldStampAgySubagentWaitGuard({
        settingsReady: true,
        policyEnabled: effectiveAgyWaitGuardEnabled,
        provider: effectiveProvider,
        providerMeta: finalProviderMeta,
        internal: request.config.internal,
        background: runtime.background,
        metadata: nextMetadata,
      }) &&
      !nextMetadata?.[AGY_SUBAGENT_WAIT_GUARD_METADATA_KEY]
    ) {
      modified = true;
      nextMetadata = {
        ...(nextMetadata ?? {}),
        [AGY_SUBAGENT_WAIT_GUARD_METADATA_KEY]: { version: AGY_SUBAGENT_WAIT_GUARD_VERSION },
      };
    }

    if (
      !nextMetadata?.[TOP_LEVEL_ROLE_PROMPT_METADATA_KEY] &&
      (await shouldStampTopLevelRolePrompt({
        settingsReady: finalSettingsUsable,
        policy: finalConfig.policy.topLevelRolePrompt,
        cwd: request.config.cwd,
        systemPrompt: request.config.systemPrompt,
        internal: request.config.internal,
        background: runtime.background,
        parentAgentId: runtime.parentAgentId,
        metadata: nextMetadata,
        labels: runtime.labels,
        homeDir: context.homeDir,
      }))
    ) {
      modified = true;
      nextMetadata = {
        ...(nextMetadata ?? {}),
        [TOP_LEVEL_ROLE_PROMPT_METADATA_KEY]: buildTopLevelRolePromptStamp("pending") as unknown as JsonValue,
      };
    }

    // Commit side effects ONLY after final synchronous verification succeeded (P0 #2).
    if (directFast) {
      void context.usageCache.rememberCodexFastPace(directFast, effectiveProvider);
    }
    if (pendingDecisionLogEntry) {
      void context.decisionLog.append(pendingDecisionLogEntry);
    }

    if (!modified) return undefined;
    return {
      ...request,
      config: nextConfig,
      ...(envChanged ? { env: nextEnv } : {}),
      ...(nextMetadata !== request.metadata ? { metadata: nextMetadata } : {}),
    };
  }

  const nowMs = context.now ? context.now() : Date.now();
  const route = findRouteForModel(config, request.config.model);
  if (!route) {
    const routeIds = config.routes
      .filter((r) => Boolean(r.id) && r.candidates.some((c) => c.enabled !== false))
      .map((r) => r.id);
    const availableHint =
      routeIds.length > 0
        ? `当前已配置含启用候选的路由：${routeIds.map((id) => `"smart-router/${id}"`).join("、")}。`
        : "请先在「设置 → 插件 → 智能路由」配置含启用候选的对应路由。";
    throw new Error(`[SR:STRICT_BILLING_GUARD] Smart Router 未找到路由「${request.config.model || "default"}」。${availableHint}`);
  }

  const [routeSnap, initialHostProviders, prevFastOn, prevFastOnByProvider] =
    await Promise.all([
      context.usageCache.getUsageSnapshotForCreateHook(context.paseo, {
        skipBackgroundRefresh: true,
        antigravityProviders: route.candidates
          .filter(c => c.enabled && !config.providerControls[c.provider]?.paused)
          .map(c => c.provider),
      }),
      context.usageCache.getHostProviders(context.paseo),
      context.usageCache.getCodexFastPrevState(),
      context.usageCache.getCodexFastPrevStateByProvider(),
      context.cooldownStore ? context.cooldownStore.listActive(nowMs) : Promise.resolve([]),
    ]);
  // Read persisted protection/credits state and runtime meta AFTER usage resolves so cold starts
  // and post-refresh updates stay consistent (H10).
  const [knownProtectedProviders, knownCreditsProviders, providerMeta] = await Promise.all([
    context.usageCache.getKnownProtectedProviders(),
    context.usageCache.getKnownCreditsProviders(),
    context.usageCache.getProviderMeta(),
  ]);

  // Check whether the prospective winner (or manual draft override) relies on paid credits burn
  // from stale data (>60s or stale upstream observedAt); if so, force ONE bounded live refresh
  // before the final synchronous selection barrier (P1 #3).
  const preConfig = context.getConfig();
  const preRoute = findRouteForModel(preConfig, request.config.model);
  const draftOverride = parseDraftRouteOverride(
    request.metadata?.[SMART_ROUTER_DRAFT_OVERRIDE_METADATA_KEY],
  );
  if (preRoute && !routeSnap.isExpired) {
    const preCooldowns = context.cooldownStore ? context.cooldownStore.peekActive(nowMs) : [];
    const preResolved = resolveHostRoute({
      catalog: initialHostProviders.catalog,
      route: preRoute,
      policy: preConfig.policy,
      reports: routeSnap.reports,
      availableProviders: initialHostProviders.snapshotLoaded
        ? initialHostProviders.availableProviders
        : null,
      disabledProviders: initialHostProviders.disabledProviders,
      disabledFamilies: preConfig.cluster.disabledFamilies,
      providerControls: preConfig.providerControls,
      providerMeta,
      providerMetaUnavailable: context.usageCache.peekProviderMetaUnavailable(),
      knownProtectedProviders,
      knownCreditsProviders,
      revokedCreditsProviders: context.usageCache.peekRevokedCreditsBurnProviders(),
      cooldowns: preCooldowns,
      providerStatuses: context.providerStatus?.peekFreshStatuses(nowMs),
      nowMs,
      codexFastPrevState: prevFastOn,
      codexFastPrevStateByProvider: prevFastOnByProvider,
      creditsBurnStale: false,
      creditsBurnFreshTtlMs: Number.POSITIVE_INFINITY,
    });
    const preBurnProvider =
      (draftOverride &&
        preResolved.evaluations.find(
          (e) =>
            e.candidate.provider === draftOverride.provider &&
            e.candidate.model === draftOverride.model &&
            e.usingCreditsBurn,
        )?.candidate.provider) ??
      (preResolved.ok &&
      preResolved.evaluations.find(
        (e) =>
          e.candidate.provider === preResolved.winner.provider &&
          e.candidate.model === preResolved.winner.model &&
          e.usingCreditsBurn,
      )?.candidate.provider) ??
      null;
    if (preBurnProvider) {
      const rep = routeSnap.reports.find((r) => r.sourceId === preBurnProvider);
      const obsStale = isReportObservedAtStale(rep, nowMs, 60_000);
      if (!routeSnap.isFresh || obsStale) {
        await context.usageCache.getUsageSnapshotForCreateHook(context.paseo, {
          requireFresh: true,
          forceRefresh: true,
          waitBudgetMs: CREDITS_BURN_FRESH_WAIT_BUDGET_MS,
        });
      }
    } else if (!routeSnap.isFresh) {
      context.usageCache.scheduleBackgroundRefresh(0);
    }
  }

  // Refresh lightweight local credential & account-identity files before the final synchronous
  // barrier so mid-TTL API key or subscription account switches take effect immediately.
  const routeCreditsProviders = Object.entries(context.getConfig().providerControls)
    .filter(([, ctrl]) => ctrl?.allowCreditsBurn === true || ctrl?.creditsKind === "expiring_free")
    .map(([id]) => id);
  const routeDiskCheck = await context.usageCache
    .refreshDefaultHomeApiKeys({ creditsProviders: routeCreditsProviders })
    .catch(() => ({ verified: false, accountKeysByProvider: {}, revocationSeqByProvider: {} }));

  const routeCallerOptions = request.config.providerOptions ?? {};
  const rawRoutePinnedTier =
    routeCallerOptions.service_tier ?? request.config.featureValues?.service_tier;
  const routeCallerPinnedTier =
    typeof rawRoutePinnedTier === "string" && rawRoutePinnedTier.trim().length > 0
      ? rawRoutePinnedTier.trim()
      : null;
  const routeHasCodexCandidate = route.candidates.some(
    (c) => c.enabled !== false && isCodexFamily(c.provider, providerMeta),
  );
  const routeWorkspaceBackground =
    routeHasCodexCandidate && config.policy.codexFast.enabled && !routeCallerPinnedTier
      ? await isWorkspaceBackground(context.paseo, request.workspaceId)
      : false;

  // Final synchronous selection barrier for virtual routes & manual pins (P1 #3 / P1 #5).
  const routeNoCreditsBurnPre =
    hasNoCreditsBurnOptOut(request.metadata, runtime.labels) || autoProtectChild;
  const routeAgyNoCreditsAllowed = new Map<string, boolean>();
  if (routeNoCreditsBurnPre) {
    const checkNoG1 =
      context.checkAntigravityNoCredits ??
      ((providerId: string) => hasAntigravityNoCreditsLaunch(providerId));
    const agyRouteProviders = Array.from(
      new Set(
        route.candidates
          .filter((c) => c.enabled !== false && isAntigravityFamily(c.provider, providerMeta))
          .map((c) => c.provider),
      ),
    );
    await Promise.all(
      agyRouteProviders.map(async (id) => {
        routeAgyNoCreditsAllowed.set(id, await checkNoG1(id).catch(() => false));
      }),
    );
  }

  const finalRouteNowMs = context.now ? context.now() : Date.now();
  const latestConfig = context.getConfig();
  const latestDisabledFamilies = latestConfig.cluster.disabledFamilies;
  const latestRoute = findRouteForModel(latestConfig, request.config.model);
  if (!latestRoute) {
    const routeIds = latestConfig.routes
      .filter((r) => Boolean(r.id) && r.candidates.some((c) => c.enabled !== false))
      .map((r) => r.id);
    const availableHint =
      routeIds.length > 0
        ? `当前已配置含启用候选的路由：${routeIds.map((id) => `"smart-router/${id}"`).join("、")}。`
        : "请先在「设置 → 插件 → 智能路由」配置含启用候选的对应路由。";
    throw new Error(`[SR:STRICT_BILLING_GUARD] Smart Router 未找到路由「${request.config.model || "default"}」。${availableHint}`);
  }
  const latestAgyWaitGuardEnabled = context.isAgySubagentWaitGuardEnabled
    ? context.isAgySubagentWaitGuardEnabled()
    : latestConfig.policy.antigravitySubagentWaitGuard === true;

  const finalRouteSnap = finalUsageSnapshot(context.usageCache, routeSnap);
  const reports = finalRouteSnap.reports;
  const liveRouteHostProviders = context.usageCache.peekHostProviders();
  const hostProviders = liveRouteHostProviders.snapshotLoaded
    ? liveRouteHostProviders
    : initialHostProviders;
  const peekedRouteMeta = context.usageCache.peekProviderMeta();
  const finalProviderMeta = peekedRouteMeta.length > 0 ? peekedRouteMeta : providerMeta;
  const finalRouteCooldowns = context.cooldownStore
    ? context.cooldownStore.peekActive(finalRouteNowMs)
    : [];
  const finalKnownProtected = context.usageCache.peekKnownProtectedProviders();
  const finalKnownCredits = context.usageCache.peekKnownCreditsProviders();
  const routeSnapAgeMs =
    finalRouteSnap.fetchedAtMs > 0
      ? finalRouteNowMs - finalRouteSnap.fetchedAtMs
      : Number.POSITIVE_INFINITY;
  const routeCreditsBurnStale = finalRouteSnap.reports.length === 0 || routeSnapAgeMs > 60_000;

  const routeNoCreditsBurn =
    hasNoCreditsBurnOptOut(request.metadata, runtime.labels) || autoProtectChild;
  if (routeNoCreditsBurn && !routeDiskCheck.verified) {
    throw new Error(
      "[SR:STRICT_BILLING_GUARD] 本机配置元数据正在更新，无法验证严格不烧付费 credits（smart-router.noCreditsBurn）准入条件，已拒绝启动。",
    );
  }
  const routeRevokedCredits = context.usageCache.peekRevokedCreditsBurnProviders();
  const routeKnownProtectedEff =
    finalKnownProtected.size > 0 ? finalKnownProtected : knownProtectedProviders;
  const routeKnownCreditsEff =
    finalKnownCredits.size > 0 ? finalKnownCredits : knownCreditsProviders;
  const routeMetaUnavailable =
    context.usageCache.peekProviderMetaUnavailable() || !routeDiskCheck.verified;
  const routeSnapExpired =
    finalRouteSnap.isExpired ||
    finalRouteSnap.reports.length === 0 ||
    finalRouteSnap.fetchedAtMs <= 0 ||
    routeSnapAgeMs > 5 * 60_000;
  const routePureSubGraceCandidateKeys = new Set<string>();
  if (routeDiskCheck.verified && (context.isSettingsUsable?.() ?? true)) {
    const routeWeeklyCutoff = Math.min(latestConfig.policy.weeklyCutoffPct, 95);
    const routeSessionCutoff = Math.min(latestConfig.policy.sessionCutoffPct, 95);
    const checkedGraceKeys = new Set<string>();
    for (const cand of latestRoute.candidates) {
      if (cand.enabled === false) continue;
      const candKey = `${cand.provider}::${cand.model}`;
      if (checkedGraceKeys.has(candKey)) continue;
      checkedGraceKeys.add(candKey);
      const candMatching = reports.filter((r) => matchesUsage(r, cand.provider, cand.model));
      const grace = evaluatePureSubscriptionLaunchGrace({
        mode: "launch",
        provider: cand.provider,
        model: cand.model,
        config: latestConfig,
        settingsUsable: context.isSettingsUsable?.() ?? true,
        usageCache: context.usageCache,
        cooldownStore: context.cooldownStore,
        nowMs: finalRouteNowMs,
        hasExplicitApiEnv: hasExplicitApiCredentialEnv(request.env),
        matchingReports: candMatching,
        snapExpired: routeSnapExpired,
        knownProtected: routeKnownProtectedEff,
        knownCredits: routeKnownCreditsEff,
        revokedCredits: routeRevokedCredits,
        weeklyCutoffPct: routeWeeklyCutoff,
        sessionCutoffPct: routeSessionCutoff,
        providerMeta: finalProviderMeta,
        metaUnavailable: routeMetaUnavailable,
        labels: runtime.labels,
        metadata: request.metadata,
      });
      if (grace.eligible) {
        routePureSubGraceCandidateKeys.add(candKey);
      }
    }
  }
  const getRouteAccountKey = (providerId: string): string | null =>
    context.usageCache.getStableAccountKey(providerId);
  const effectiveRouteControls = routeNoCreditsBurn
    ? stripCreditsBurnFromControls(latestConfig.providerControls, {
        nowMs: finalRouteNowMs,
        getAccountKey: getRouteAccountKey,
        revokedProviders: routeRevokedCredits,
      })
    : latestConfig.providerControls;
  const effectiveRouteConfig = routeNoCreditsBurn
    ? { ...latestConfig, providerControls: effectiveRouteControls }
    : latestConfig;

  const effectiveRouteDisabledProviders = new Set(hostProviders.disabledProviders);
  if (routeNoCreditsBurn) {
    for (const [agyId, allowed] of routeAgyNoCreditsAllowed.entries()) {
      if (!allowed) effectiveRouteDisabledProviders.add(agyId);
    }
  }

  const routeSessionKind = classifyCodexFastSessionKind({
    ...session,
    workspaceBackground: routeWorkspaceBackground,
  });
  const routeDeclaredAtMs = parseStrictIsoTzMs(latestConfig.policy.codexFast.earlyResetDeclaredAt);
  const routeReboundedByProvider = context.usageCache.peekReboundedProvidersAfter(routeDeclaredAtMs);

  const resolved = resolveHostRoute({
    catalog: hostProviders.catalog,
    route: latestRoute,
    policy: latestConfig.policy,
    reports,
    availableProviders: hostProviders.snapshotLoaded ? hostProviders.availableProviders : null,
    disabledProviders: effectiveRouteDisabledProviders,
    disabledFamilies: latestDisabledFamilies,
    providerControls: effectiveRouteControls,
    providerMeta: finalProviderMeta,
    providerMetaUnavailable: routeMetaUnavailable,
    knownProtectedProviders: routeKnownProtectedEff,
    knownCreditsProviders: routeKnownCreditsEff,
    cooldowns: finalRouteCooldowns,
    providerStatuses: context.providerStatus?.peekFreshStatuses(finalRouteNowMs),
    nowMs: finalRouteNowMs,
    codexFastPrevState: prevFastOn,
    codexFastPrevStateByProvider: prevFastOnByProvider,
    creditsBurnStale: routeCreditsBurnStale,
    creditsBurnFreshTtlMs: 60_000,
    strictNoCreditsBurn: routeNoCreditsBurn,
    pureSubGraceCandidateKeys: routePureSubGraceCandidateKeys.size > 0 ? routePureSubGraceCandidateKeys : null,
    getAccountKey: getRouteAccountKey,
    revokedCreditsProviders: routeRevokedCredits,
    sessionKind: routeSessionKind,
    thinkingOptionId: request.config.thinkingOptionId ?? null,
    callerPinnedServiceTier: routeCallerPinnedTier,
    reboundedAfterDeclaredAtByProvider: routeReboundedByProvider,
  });

  const manualWinner = resolveDraftOverrideWinner({
    override: draftOverride,
    route: latestRoute,
    evaluations: resolved.evaluations,
    config: effectiveRouteConfig,
    reports,
    providerMeta: finalProviderMeta,
    nowMs: finalRouteNowMs,
    prevFastOn,
    prevFastOnByProvider,
    knownProtectedProviders:
      finalKnownProtected.size > 0 ? finalKnownProtected : knownProtectedProviders,
    knownCreditsProviders:
      finalKnownCredits.size > 0 ? finalKnownCredits : knownCreditsProviders,
    strictNoCreditsBurn: routeNoCreditsBurn,
    sessionKind: routeSessionKind,
    thinkingOptionId: request.config.thinkingOptionId ?? null,
    callerPinnedServiceTier: routeCallerPinnedTier,
    reboundedAfterDeclaredAt: draftOverride
      ? routeReboundedByProvider.get(draftOverride.provider) === true
      : false,
  });

  if (!manualWinner && !resolved.ok) {
    if (routeNoCreditsBurn && !resolved.error.startsWith("[SR:")) {
      throw new Error(`[SR:STRICT_BILLING_GUARD] ${resolved.error}`);
    }
    throw new Error(resolved.error);
  }

  const winner = manualWinner ?? (resolved.ok ? resolved.winner : null)!;
  if (routeNoCreditsBurn) {
    const winnerReports = reports.filter((r) => matchesUsage(r, winner.provider, winner.model));
    const singleWinnerReport = winnerReports.length === 1 ? winnerReports[0] : undefined;
    const effectiveRouteKnownCredits =
      finalKnownCredits.size > 0 ? finalKnownCredits : knownCreditsProviders;
    const winnerHasCredits =
      winnerReports.some(hasCodexCreditsExposure) ||
      effectiveRouteKnownCredits.has(winner.provider);
    const winnerCreditsFresh =
      singleWinnerReport !== undefined &&
      singleWinnerReport.status === "available" &&
      isCreditsBurnReportFresh({
        report: singleWinnerReport,
        nowMs: finalRouteNowMs,
        creditsBurnStale: routeCreditsBurnStale,
        freshTtlMs: 60_000,
      });
    if (
      isAntigravityFamily(winner.provider, finalProviderMeta) &&
      routeAgyNoCreditsAllowed.get(winner.provider) !== true
    ) {
      throw new Error(
        `[SR:STRICT_BILLING_GUARD] 目标 Antigravity 槽位「${winner.provider}」未显式配置唯一的 --settings '{"useG1Credits":false}' 启动参数，严格会话拒绝路由。`,
      );
    }
    const winnerBlockReason = diagnoseNoCreditsBurnBlock(latestConfig.providerControls[winner.provider], {
      nowMs: finalRouteNowMs,
      accountKey: getRouteAccountKey(winner.provider),
      providerId: winner.provider,
      revokedProviders: routeRevokedCredits,
      hasCreditsBalance: winnerHasCredits,
      creditsFresh: winnerCreditsFresh,
    });
    if (winnerBlockReason) {
      throw new Error(
        `[SR:STRICT_BILLING_GUARD] 目标槽位「${winner.provider}」被严格计费保护（smart-router.noCreditsBurn）拒绝：${winnerBlockReason}。可切换至其他已就绪纯订阅槽位或刷新配额后重试。`,
      );
    }
  }

  const targetProviderCatalog = hostProviders.catalog.find((c) => c.id === winner.provider);
  const target = {
    targetProvider: winner.provider,
    providerModes: targetProviderCatalog?.modes,
    providerMeta: finalProviderMeta,
  };
  const requestedModeId = session.options?.plan_mode === true ? "plan" : session.currentModeId;
  const original = resolveNativeModeForProvider({ ...target, requestedModeId, candidateModeId: winner.modeId });
  const unattendedDefault = usesDefaultMode && original.modeId &&
    (original.modeId === resolveUnattendedMode(target) ||
      target.providerModes?.some(m => m.id === original.modeId && m.isUnattended));
  const deferRouted = unattendedDefault && deferDefault && latestConfig.policy.nativeUnattendedModeGuard &&
    (context.isSettingsUsable?.() ?? true);
  const mapped = deferRouted || (readOnly && usesDefaultMode)
    ? resolveNativeModeForProvider({ ...target, requestedModeId: "default" }) : original;
  const upgrade = !readOnly && !deferRouted && latestConfig.policy.nativeUnattendedModeGuard &&
    (context.isSettingsUsable?.() ?? true) && shouldGuardDispatch(session)
    ? resolveDispatchUpgrade({
        ...target,
        requestedModeId: mapped.modeId,
        providerOptions: { ...winner.providerOptions, ...mapped.extraProviderOptions },
      })
    : null;
  const resolvedMode = upgrade ?? mapped;
  // Open can supply the first read-only labels even when native upgrades are disabled.
  const modeChange = upgrade ?? (unattendedDefault && !deferRouted && !readOnly && original.modeId
    ? { reason: "default_unattended" as const, modeId: original.modeId }
    : null);

  const supportedThinkingIds = lookupModelThinkingOptionIds(
    hostProviders.catalog,
    winner.provider,
    winner.model,
  );
  const resolvedThinking = resolveEffectiveThinkingOption({
    requestedThinkingOptionId: request.config.thinkingOptionId,
    winnerDefaultThinkingOptionId: winner.thinkingOptionId,
    supportedThinkingOptionIds: supportedThinkingIds,
  });

  const mergedProviderOptions: Record<string, unknown> = {
    ...winner.providerOptions,
    ...(resolvedMode.extraProviderOptions ?? {}),
  };

  const winnerEval = resolved.evaluations.find(
    (e) => e.candidate.provider === winner.provider && e.candidate.model === winner.model,
  );
  let finalCodexFast = winner.codexFast;
  if (
    !routeCallerPinnedTier &&
    latestConfig.policy.codexFast.enabled &&
    isCodexFamily(winner.provider, finalProviderMeta) &&
    finalCodexFast !== null &&
    (resolvedThinking.thinkingOptionId ?? null) !==
      (request.config.thinkingOptionId ?? winner.thinkingOptionId ?? null)
  ) {
    const winnerReports = reports.filter((r) => r.sourceId === winner.provider);
    finalCodexFast = evaluateCodexFastDecision({
      policy: latestConfig.policy.codexFast,
      routingPolicy: latestConfig.policy,
      report: winnerReports.length === 1 ? winnerReports[0] : undefined,
      nowMs: finalRouteNowMs,
      usingCreditsBurn: winnerEval?.usingCreditsBurn === true,
      sessionKind: routeSessionKind,
      thinkingOptionId: resolvedThinking.thinkingOptionId ?? null,
      reboundedAfterDeclaredAt: routeReboundedByProvider.get(winner.provider) === true,
    });
    mergedProviderOptions.service_tier = finalCodexFast.serviceTier;
  }
  if (routeCallerPinnedTier) {
    mergedProviderOptions.service_tier = routeCallerPinnedTier;
  }
  if (finalCodexFast) {
    void context.usageCache.rememberCodexFastPace(finalCodexFast, winner.provider);
  }

  let finalReasonSummary = winner.reasonSummary;
  if (resolvedThinking.source === "clamped" && resolvedThinking.clampedFrom && resolvedThinking.thinkingOptionId) {
    finalReasonSummary = `${finalReasonSummary} · 思考等级 ${resolvedThinking.clampedFrom} 已适配为 ${resolvedThinking.thinkingOptionId}`;
  } else if (resolvedThinking.source === "unsupported" && resolvedThinking.clampedFrom) {
    finalReasonSummary = `${finalReasonSummary} · 目标模型不支持思考等级 ${resolvedThinking.clampedFrom}`;
  }

  const decidedAt = new Date(nowMs).toISOString();
  const decisionId = randomUUID().slice(0, 12);
  const provenance: RouteProvenance = {
    decisionId,
    routeId: latestRoute.id,
    routeName: latestRoute.name,
    decidedAt,
    provider: winner.provider,
    model: winner.model,
    modeId: resolvedMode.modeId ?? null,
    thinkingOptionId: resolvedThinking.thinkingOptionId ?? null,
    serviceTier:
      typeof mergedProviderOptions.service_tier === "string"
        ? mergedProviderOptions.service_tier
        : null,
    codexFastReason: finalCodexFast?.reason ?? null,
    tier: winner.tier,
    reason: winner.reason,
    reasonSummary: finalReasonSummary,
    quotaSummary: winner.quotaSummary,
    isMetered: winnerEval?.isMetered === true,
    usingCreditsBurn: winnerEval?.usingCreditsBurn === true,
    strictBilling: routeNoCreditsBurn,
    switches: [],
  };

  const nextConfig = { ...request.config } as typeof request.config & {
    env?: Record<string, string>;
  };
  nextConfig.provider = winner.provider as typeof nextConfig.provider;
  nextConfig.model = winner.model;

  // Strip session-level isolation env overrides on BOTH official SDK `request.env` and legacy `config.env`
  // for all smart-routed Codex/Claude/AGY winners (both default and isolated custom slots) so caller env
  // cannot redirect execution away from the account whose quota Smart Router authorized (C3).
  const winnerMeta = finalProviderMeta.find((m) => m.id === winner.provider);
  const shouldStripRoutedEnv =
    Boolean(winnerMeta?.isCustomProfile && winnerMeta.isolatedHomePath) ||
    isCodexFamily(winner.provider, finalProviderMeta) ||
    isClaudeFamily(winner.provider, finalProviderMeta) ||
    isAntigravityFamily(winner.provider, finalProviderMeta);
  let nextEnv = request.env;
  let envChanged = false;
  if (shouldStripRoutedEnv) {
    if (request.env) {
      const strippedReq = stripIsolationOverrideEnv(request.env);
      if (strippedReq.changed) {
        nextEnv = strippedReq.nextEnv ?? {};
        envChanged = true;
      }
    }
    if (nextConfig.env) {
      const strippedCfg = stripIsolationOverrideEnv(nextConfig.env);
      if (strippedCfg.changed) {
        if (strippedCfg.nextEnv) {
          nextConfig.env = strippedCfg.nextEnv;
        } else {
          delete nextConfig.env;
        }
      }
    }
  }

  if (resolvedMode.modeId) {
    nextConfig.modeId = resolvedMode.modeId;
  } else {
    delete nextConfig.modeId;
  }

  if (resolvedThinking.thinkingOptionId) {
    nextConfig.thinkingOptionId = resolvedThinking.thinkingOptionId;
  } else {
    delete nextConfig.thinkingOptionId;
  }

  // Paseo 0.15–0.22 mirrors `providerOptions` into `featureValues` before `agent.create.before`
  // and folds deleted `featureValues` keys back as explicit null patches over `providerOptions`
  // (`foldHookFeatureValues`). Preserve any incoming `featureValues` key that survives in
  // `mergedProviderOptions` (such as explicit `service_tier` or `plan_mode`) while stripping stale keys (H2).
  const preservedFeatureValues: Record<string, unknown> = {};
  if (request.config.featureValues) {
    for (const key of Object.keys(request.config.featureValues)) {
      if (Object.hasOwn(mergedProviderOptions, key)) {
        preservedFeatureValues[key] = mergedProviderOptions[key];
      }
    }
  }
  if (Object.keys(preservedFeatureValues).length > 0) {
    nextConfig.featureValues = preservedFeatureValues;
  } else {
    delete nextConfig.featureValues;
  }
  if (Object.keys(mergedProviderOptions).length > 0) {
    nextConfig.providerOptions = mergedProviderOptions;
  } else {
    delete nextConfig.providerOptions;
  }

  const nextMetadata: Record<string, JsonValue> = {
    ...(request.metadata ?? {}),
    ...(autoProtectChild ? { [SMART_ROUTER_NO_CREDITS_BURN_METADATA_KEY]: true } : {}),
    ...(routeNoCreditsBurn ? { [SMART_ROUTER_FRESH_LAUNCH_METADATA_KEY]: true } : {}),
    ...(readOnly && { [NATIVE_MODE_GUARD_OPT_OUT_METADATA_KEY]: true }),
    ...(deferRouted && mapped.modeId ? { [DEFERRED_DEFAULT]: mapped.modeId } : {}),
    [SMART_ROUTER_ROUTE_METADATA_KEY]: provenance as unknown as JsonValue,
    ...(modeChange ? nativeModeGuardPatch(modeChange, upgrade ? requestedModeId ?? mapped.modeId : requestedModeId, nowMs) : {}),
  };
  if (routeCallerPinnedTier) {
    nextMetadata[CODEX_FAST_PINNED_METADATA_KEY] = true;
  } else if (finalCodexFast && latestConfig.policy.codexFast.enabled) {
    nextMetadata[CODEX_FAST_MANAGED_METADATA_KEY] = {
      provider: winner.provider,
      serviceTier: finalCodexFast.serviceTier,
      sessionKind: routeSessionKind,
    } as unknown as JsonValue;
  }
  if (finalCodexFast?.reason === "credits_burn_no_fast") {
    nextMetadata[CODEX_CREDITS_TIER_PROVIDER_KEY] = winner.provider;
  }
  delete nextMetadata[SMART_ROUTER_DRAFT_OVERRIDE_METADATA_KEY];
  delete nextMetadata[SMART_ROUTER_DIRECT_REROUTE_METADATA_KEY];
  if (
    shouldStampAgySubagentWaitGuard({
      settingsReady: true,
      policyEnabled: latestAgyWaitGuardEnabled,
      provider: winner.provider,
      providerMeta,
      internal: request.config.internal,
      background: runtime.background,
      metadata: nextMetadata,
    }) &&
    !nextMetadata[AGY_SUBAGENT_WAIT_GUARD_METADATA_KEY]
  ) {
    nextMetadata[AGY_SUBAGENT_WAIT_GUARD_METADATA_KEY] = { version: AGY_SUBAGENT_WAIT_GUARD_VERSION };
  }

  if (
    !nextMetadata[TOP_LEVEL_ROLE_PROMPT_METADATA_KEY] &&
    (await shouldStampTopLevelRolePrompt({
      settingsReady: true,
      policy: latestConfig.policy.topLevelRolePrompt,
      cwd: request.config.cwd,
      systemPrompt: request.config.systemPrompt,
      internal: request.config.internal,
      background: runtime.background,
      parentAgentId: runtime.parentAgentId,
      metadata: nextMetadata,
      labels: runtime.labels,
      homeDir: context.homeDir,
    }))
  ) {
    nextMetadata[TOP_LEVEL_ROLE_PROMPT_METADATA_KEY] = buildTopLevelRolePromptStamp("pending") as unknown as JsonValue;
  }

  void context.decisionLog.append({
    id: decisionId,
    at: decidedAt,
    kind: "create",
    routeId: latestRoute.id,
    routeName: latestRoute.name,
    agentTitle: request.config.title ?? null,
    provider: winner.provider,
    model: winner.model,
    thinkingOptionId: resolvedThinking.thinkingOptionId ?? null,
    serviceTier: provenance.serviceTier ?? null,
    codexFastReason: provenance.codexFastReason,
    tier: winner.tier,
    warning: resolved.ok ? resolved.warning : null,
    isMetered: winnerEval?.isMetered,
    usingCreditsBurn: winnerEval?.usingCreditsBurn,
    thinkingClampedFrom: resolvedThinking.clampedFrom,
    reason: winner.reason,
    reasonSummary: finalReasonSummary,
    quotaSummary: winner.quotaSummary,
  });

  return {
    ...request,
    config: nextConfig,
    ...(envChanged ? { env: nextEnv } : {}),
    metadata: nextMetadata,
  };
}

export async function buildRouterPreview(params: {
  paseo: Paseo;
  config: SmartRouterConfig;
  getConfig?: () => SmartRouterConfig;
  usageCache: SmartRouterUsageCache;
  decisionLog: DecisionLogStore;
  cooldownStore?: CooldownStore;
  providerStatus?: ProviderStatusCollector;
  refreshUsage?: boolean;
  now?: () => number;
  authoritativeDisabledFamilies?: readonly ProviderBaseFamily[];
  getAuthoritativeDisabledFamilies?: () => readonly ProviderBaseFamily[];
  accountLogin?: {
    getActiveLoginStatus(providerId: string): "starting" | "awaiting_user" | "verifying" | null;
    getLatestRefreshState(providerId: string): AccountRefreshState | null;
    getLatestRefreshStateUpdatedAt?(providerId: string): number | null;
    clearProviderRefreshState?(providerId: string): void;
  };
  stateEpoch?: { instanceId: string; currentEpoch: () => number };
  recentlyReattachedIds?: ReadonlySet<string>;
  revokedCreditsProviders?: ReadonlySet<string>;
  discoverRetainedDirs?: () => Promise<RetainedAccountDir[]>;
}): Promise<RouterPreviewOutput> {
  const resolveDisabledFamilies = (activeConfig: SmartRouterConfig): ProviderBaseFamily[] => [
    ...(params.getAuthoritativeDisabledFamilies
      ? params.getAuthoritativeDisabledFamilies()
      : params.authoritativeDisabledFamilies ?? activeConfig.cluster.disabledFamilies),
  ];

  const gatherOnce = async (forceUsage: boolean) => {
    const startEpoch = params.stateEpoch?.currentEpoch();
    const activeConfig = params.getConfig ? params.getConfig() : params.config;
    const nowMs = params.now ? params.now() : Date.now();
    const previewCreditsProviders = Object.entries(activeConfig.providerControls)
      .filter(([, ctrl]) => ctrl?.allowCreditsBurn === true || ctrl?.creditsKind === "expiring_free")
      .map(([id]) => id);
    await params.usageCache
      .refreshDefaultHomeApiKeys({ creditsProviders: previewCreditsProviders })
      .catch(() => {});
    const [
      hostProviders,
      prevFastOn,
      prevFastOnByProvider,
      cooldowns,
      recentDecisions,
      retainedAccountDirs,
    ] = await Promise.all([
      params.usageCache.getHostProviders(params.paseo),
      params.usageCache.getCodexFastPrevState(),
      params.usageCache.getCodexFastPrevStateByProvider(),
      params.cooldownStore ? params.cooldownStore.listActive(nowMs) : Promise.resolve([]),
      params.decisionLog.list(30),
      params.discoverRetainedDirs
        ? params.discoverRetainedDirs().catch(() => [] as RetainedAccountDir[])
        : Promise.resolve([] as RetainedAccountDir[]),
      params.usageCache.refreshUsage(params.paseo, {
        forceRefresh: forceUsage,
        antigravityProviders: "all",
        forceAntigravity: forceUsage,
        backgroundAntigravity: !forceUsage,
      }),
      forceUsage && params.providerStatus
        ? params.providerStatus.refresh({ force: true }).catch(() => ({}))
        : Promise.resolve({}),
    ]);
    // Resolve persisted protection/credits state and providerMeta AFTER usage & host provider
    // snapshots settle so fresh reports and healed state are reflected consistently (H10).
    const [knownProtectedProviders, knownCreditsProviders, providerMeta] = await Promise.all([
      params.usageCache.getKnownProtectedProviders(),
      params.usageCache.getKnownCreditsProviders(),
      params.usageCache.getProviderMeta(forceUsage),
    ]);
    const { usageSnapshot, displayCredits } = params.usageCache.peekUsageForDisplay();
    const endEpoch = params.stateEpoch?.currentEpoch();
    const effectiveDisabledFamilies = resolveDisabledFamilies(activeConfig);
    return {
      startEpoch,
      endEpoch,
      activeConfig,
      nowMs,
      reports: usageSnapshot.reports,
      displayCredits,
      hostProviders,
      prevFastOn,
      prevFastOnByProvider,
      knownProtectedProviders,
      knownCreditsProviders,
      cooldowns,
      recentDecisions,
      retainedAccountDirs,
      providerMeta,
      effectiveDisabledFamilies,
    };
  };

  let snap = await gatherOnce(params.refreshUsage === true);
  // Bounded single retry when a real mutation landed mid-read so live preview re-reads current
  // config together with matching epoch instead of stamping a new epoch onto stale routes (H8).
  if (
    params.stateEpoch &&
    snap.startEpoch !== undefined &&
    snap.endEpoch !== undefined &&
    snap.endEpoch !== snap.startEpoch
  ) {
    snap = await gatherOnce(false);
  }

  const {
    startEpoch,
    activeConfig,
    nowMs,
    reports,
    displayCredits,
    hostProviders,
    prevFastOn,
    prevFastOnByProvider,
    knownProtectedProviders,
    knownCreditsProviders,
    cooldowns,
    recentDecisions,
    retainedAccountDirs,
    providerMeta,
    effectiveDisabledFamilies,
  } = snap;

  const reportCountById = new Map<string, number>();
  for (const r of reports) {
    reportCountById.set(r.sourceId, (reportCountById.get(r.sourceId) ?? 0) + 1);
  }

  // Clear stale post-login refresh degradation once a subsequent verified, non-conflicting refresh
  // returns valid finite quota windows (guarding against stale pre-login cache entries via timestamp).
  if (params.accountLogin?.clearProviderRefreshState) {
    const metaById = new Map(providerMeta.map((m) => [m.id, m]));
    const usageFetchedAtIso = params.usageCache.getLastFetchedAtIso();
    const usageFetchedAtMs = usageFetchedAtIso ? Date.parse(usageFetchedAtIso) : Number.NaN;
    for (const r of reports) {
      if ((reportCountById.get(r.sourceId) ?? 0) > 1) continue;
      if (r.status !== "available") continue;
      const meta = metaById.get(r.sourceId);
      if (meta && meta.authStatus !== "authenticated") continue;
      const hasFiniteWindow = r.windows.some(
        (w) =>
          (typeof w.usedPct === "number" && Number.isFinite(w.usedPct)) ||
          (typeof w.remainingPct === "number" && Number.isFinite(w.remainingPct)),
      );
      if (!hasFiniteWindow) continue;
      const latest = params.accountLogin.getLatestRefreshState(r.sourceId);
      if (latest !== "timed_out" && latest !== "failed") continue;
      const degradedAtMs = params.accountLogin.getLatestRefreshStateUpdatedAt?.(r.sourceId) ?? null;
      if (
        degradedAtMs !== null &&
        params.refreshUsage !== true &&
        (!Number.isFinite(usageFetchedAtMs) || usageFetchedAtMs < degradedAtMs)
      ) {
        continue;
      }
      params.accountLogin.clearProviderRefreshState(r.sourceId);
    }
  }

  const freshProviderStatuses = params.providerStatus?.peekFreshStatuses(nowMs) ?? {};
  const previewInputs = {
    policy: activeConfig.policy,
    reports,
    availableProviders: hostProviders.snapshotLoaded ? hostProviders.availableProviders : null,
    disabledProviders: hostProviders.disabledProviders,
    disabledFamilies: effectiveDisabledFamilies,
    providerControls: activeConfig.providerControls,
    providerMeta,
    providerMetaUnavailable: params.usageCache.peekProviderMetaUnavailable(),
    knownProtectedProviders,
    knownCreditsProviders,
    revokedCreditsProviders: params.usageCache.peekRevokedCreditsBurnProviders(),
    cooldowns,
    providerStatuses: freshProviderStatuses,
    nowMs,
    ...displayCredits,
  };

  const previewDeclaredAtMs = parseStrictIsoTzMs(
    activeConfig.policy.codexFast.earlyResetDeclaredAt,
  );
  const previewReboundedByProvider =
    params.usageCache.peekReboundedProvidersAfter(previewDeclaredAtMs);

  const routes: RoutePreview[] = activeConfig.routes.map((route) => {
    const resolved = resolveHostRoute({
      catalog: hostProviders.catalog,
      route,
      ...previewInputs,
      codexFastPrevState: prevFastOn,
      codexFastPrevStateByProvider: prevFastOnByProvider,
      reboundedAfterDeclaredAtByProvider: previewReboundedByProvider,
    });

    const candidates = resolved.evaluations.map((e) => ({
      provider: e.candidate.provider,
      model: e.candidate.model,
      modeId: e.candidate.modeId ?? null,
      thinkingOptionId: e.candidate.thinkingOptionId ?? null,
      tier: e.candidate.tier,
      status: e.status,
      weeklyRemainingPct: e.weeklyRemainingPct,
      sessionRemainingPct: e.sessionRemainingPct,
      weeklyResetsAt: e.weeklyResetsAt,
      hoursToReset: e.hoursToReset,
      isExpiring: e.isExpiring,
      burnUrgency: e.burnUrgency,
      skipReason: e.skipReason,
      quotaSummary: e.quotaSummary,
      ...(e.hasProtectedCredits ? { hasProtectedCredits: true } : {}),
      ...(e.serviceStatus ? { serviceStatus: e.serviceStatus } : {}),
      ...(e.demotedByServiceOutage ? { demotedByServiceOutage: true } : {}),
    }));

    if (!resolved.ok) {
      return {
        routeId: route.id,
        routeName: route.name,
        description: route.description,
        strategy: route.strategy,
        ok: false,
        winner: null,
        warning: null,
        error: resolved.error,
        candidates,
      };
    }

    const w = resolved.winner;
    return {
      routeId: route.id,
      routeName: route.name,
      description: route.description,
      strategy: route.strategy,
      ok: true,
      winner: {
        provider: w.provider,
        model: w.model,
        modeId: w.modeId,
        thinkingOptionId: w.thinkingOptionId,
        serviceTier:
          typeof w.providerOptions.service_tier === "string"
            ? w.providerOptions.service_tier
            : null,
        codexFastReason: w.codexFast?.reason ?? null,
        codexFastSummary: w.codexFast?.summary ?? null,
        tier: w.tier,
        reason: w.reason,
        reasonSummary: w.reasonSummary,
        quotaSummary: w.quotaSummary,
      },
      warning: resolved.warning,
      error: null,
      candidates,
    };
  });

  const metaMap = buildProviderMetaMap(providerMeta);
  const codexCandidates = reports
    .filter((r) => {
      if ((reportCountById.get(r.sourceId) ?? 0) > 1) return false;
      if (r.status !== "available") return false;
      if (!isCodexFamily(r.sourceId, metaMap)) return false;
      if (isFamilyDisabled("codex", effectiveDisabledFamilies)) return false;
      if (hostProviders.disabledProviders.has(r.sourceId)) return false;
      if (activeConfig.providerControls[r.sourceId]?.paused) return false;
      const billing = resolveProviderBillingMode({
        providerId: r.sourceId,
        controlBillingMode: activeConfig.providerControls[r.sourceId]?.billingMode,
        meta: metaMap.get(r.sourceId) ?? null,
        matchingReports: [r],
        knownProtectedProviders,
        knownCreditsProviders,
      });
      if (billing === "metered") return false;
      if (
        activeConfig.policy.excludeFreePlans &&
        (isProtectedPaidCreditsReport(r) || knownProtectedProviders.has(r.sourceId))
      ) {
        return false;
      }
      return true;
    })
    .sort((a, b) => (a.sourceId === "codex" ? -1 : b.sourceId === "codex" ? 1 : 0));

  // A slot may be absent from every route, or lose to a healthy subscription peer.
  const codexSlots = evaluateSameFamilySlots({
    baseFamily: "codex",
    slotIds: codexCandidates.map((r) => r.sourceId),
    routes: activeConfig.routes,
    ...previewInputs,
    providerMeta: metaMap,
    reboundedAfterDeclaredAtByProvider: previewReboundedByProvider,
  });
  const burning = new Set(codexSlots.filter((s) => s.evaluation.usingCreditsBurn).map((s) => s.provider));
  const codexFastByProvider: Record<string, CodexFastSummary> = {};
  for (const r of codexCandidates) {
    if (Object.hasOwn(codexFastByProvider, r.sourceId)) continue;
    const providerPrevFast = Object.hasOwn(prevFastOnByProvider, r.sourceId)
      ? prevFastOnByProvider[r.sourceId]
      : r.sourceId === "codex"
        ? prevFastOn
        : undefined;
    const d = evaluateCodexFastDecision({
      policy: activeConfig.policy.codexFast,
      routingPolicy: activeConfig.policy,
      report: r,
      usingCreditsBurn: burning.has(r.sourceId),
      sessionKind: "foreground",
      reboundedAfterDeclaredAt: previewReboundedByProvider.get(r.sourceId) === true,
      nowMs,
      prevFastOn: providerPrevFast,
    });
    codexFastByProvider[r.sourceId] = {
      fastOn: d.fastOn,
      serviceTier: d.serviceTier,
      reason: d.reason,
      ...(d.detail ? { detail: d.detail } : {}),
      aheadPp: d.aheadPp,
      usedPct: d.usedPct,
      summary: d.summary,
    };
  }

  const primaryCodexId = codexCandidates[0]?.sourceId;
  const codexFast = primaryCodexId ? codexFastByProvider[primaryCodexId] ?? null : null;

  const reportById = new Map<string, NormalizedUsageReport>();
  for (const r of reports) {
    if ((reportCountById.get(r.sourceId) ?? 0) === 1 && !reportById.has(r.sourceId)) {
      reportById.set(r.sourceId, r);
    }
  }

  return {
    generatedAt: new Date(nowMs).toISOString(),
    usageFetchedAt: params.usageCache.getLastFetchedAtIso(),
    ...(params.stateEpoch
      ? {
          instanceId: params.stateEpoch.instanceId,
          stateEpoch: startEpoch ?? params.stateEpoch.currentEpoch(),
        }
      : {}),
    disabledFamilies: effectiveDisabledFamilies,
    retainedAccountDirs,
    routes,
    usage: reports,
    providers: hostProviders.catalog,
    providerProfiles: providerMeta.map((m) => {
      const familyDisabledOnHost = isFamilyDisabled(m.baseFamily, effectiveDisabledFamilies);
      const report = reportById.get(m.id);
      const effectiveRevoked =
        params.revokedCreditsProviders?.has(m.id) === true ||
        params.usageCache.peekRevokedCreditsBurnProviders().has(m.id);
      const lifecycleState = deriveAccountLifecycleState({
        enabled: m.enabled,
        familyDisabledOnHost,
        authStatus: m.authStatus,
        billingMode: m.billingMode,
        hasApiKeyEnv: m.hasApiKeyEnv,
        isCustomProfile: m.isCustomProfile,
        hostAvailable: hostProviders.snapshotLoaded
          ? hostProviders.availableProviders.has(m.id)
          : undefined,
        activeLoginStatus: params.accountLogin?.getActiveLoginStatus(m.id) ?? null,
        refreshState: params.accountLogin?.getLatestRefreshState(m.id) ?? null,
        usageReportStatus: report?.status ?? null,
        recentlyReattached: params.recentlyReattachedIds?.has(m.id) ?? false,
      });
      return {
        ...m,
        creditsAuthRevoked: effectiveRevoked,
        familyDisabledOnHost,
        lifecycleState,
        isolatedHomePath: redactHostHomePrefix(m.isolatedHomePath),
      };
    }),
    cooldowns,
    providerStatuses: freshProviderStatuses,
    recentDecisions,
    codexFast,
    codexFastByProvider,
  };
}

export interface StrictSlotAdmissionSyncResult {
  admitted: boolean;
  reason: string;
  usingCreditsBurn: boolean;
  usedPureSubGrace?: boolean;
  report?: NormalizedUsageReport;
}

export const PURE_SUB_GRACE_MAX_AGE_MS = 6 * 3_600_000;
export const PURE_SUB_GRACE_MAX_USED_PCT = 90;
const PURE_SUB_GRACE_FUTURE_SKEW_MS = 60_000;
const PUMP_MESSAGE_ID_LABEL_KEY = "smart-router.pump-message-id";
export const SMART_ROUTER_FRESH_LAUNCH_METADATA_KEY = "smart-router.freshLaunch";

export type PureSubscriptionLaunchGraceResult =
  | { readonly eligible: true; readonly summary: string; readonly lkgObservedAtMs: number }
  | { readonly eligible: false; readonly reason: string };

/**
 * Single launch-only bounded grace evaluator for verified pure-subscription Claude/Codex slots
 * during transient usage-probe outages. Never authorizes Antigravity, switches, auto-resume,
 * error-retry, credits burn, or surplus/pump expansion.
 */
export function evaluatePureSubscriptionLaunchGrace(params: {
  mode: "launch" | "other";
  provider: string;
  model?: string | null;
  config: SmartRouterConfig;
  settingsUsable: boolean;
  usageCache: SmartRouterUsageCache;
  cooldownStore?: CooldownStore;
  nowMs: number;
  hasExplicitApiEnv?: boolean;
  matchingReports: readonly NormalizedUsageReport[];
  snapExpired: boolean;
  knownProtected: ReadonlySet<string>;
  knownCredits: ReadonlySet<string>;
  revokedCredits: ReadonlySet<string>;
  weeklyCutoffPct: number;
  sessionCutoffPct: number;
  providerMeta?: readonly ProviderRuntimeMeta[];
  metaUnavailable?: boolean;
  labels?: Readonly<Record<string, string>> | null;
  metadata?: Readonly<Record<string, unknown>> | null;
}): PureSubscriptionLaunchGraceResult {
  const reject = (reason: string): PureSubscriptionLaunchGraceResult => ({
    eligible: false,
    reason,
  });
  if (params.mode !== "launch") return reject("not_launch");
  if (!params.settingsUsable) return reject("settings_unusable");
  // H5: Never admit surplus pump dispatches under launch grace.
  if (
    hasGuardLabel(params.labels, PUMP_MESSAGE_ID_LABEL_KEY) ||
    Boolean(params.metadata?.[PUMP_MESSAGE_ID_LABEL_KEY]) ||
    Boolean(params.metadata?.["smart-router.pumpMessageId"])
  ) {
    return reject("surplus_pump_excluded");
  }

  const { provider, model, config, usageCache, nowMs } = params;
  const control = config.providerControls[provider];
  if (control?.paused === true) return reject("paused");
  if (control?.allowCreditsBurn === true || control?.creditsKind === "expiring_free") {
    return reject("credits_enabled");
  }

  const providerMeta = params.providerMeta ?? usageCache.peekProviderMeta();
  const metaUnavailable = params.metaUnavailable ?? usageCache.peekProviderMetaUnavailable();
  const metaMap = buildProviderMetaMap(providerMeta);
  const targetMeta = metaMap.get(provider) ?? null;
  const family = resolveKnownFamilyOrFailClosed(provider, providerMeta, metaUnavailable);
  if (family !== "claude" && family !== "codex") return reject("unsupported_family");
  if (isFamilyDisabled(family, config.cluster.disabledFamilies)) return reject("family_disabled");

  if (
    targetMeta?.enabled === false ||
    targetMeta?.authStatus === "unauthenticated" ||
    targetMeta?.billingMode === "metered" ||
    targetMeta?.hasApiKeyEnv ||
    targetMeta?.usesExternalOAuthToken ||
    targetMeta?.invalidHomeConfig ||
    params.hasExplicitApiEnv ||
    control?.billingMode === "metered"
  ) {
    return reject("not_pure_subscription");
  }
  if (
    usageCache.hasRefreshDetectedApiKey(provider) ||
    usageCache.hasUnverifiedCredentials(provider, family, Boolean(targetMeta?.isolatedHomePath)) ||
    ((provider === "codex" || provider === "claude") &&
      !targetMeta?.isolatedHomePath &&
      usageCache.hasDefaultHomeApiKey(family))
  ) {
    return reject("api_key_or_unverified_credentials");
  }
  if (
    params.knownProtected.has(provider) ||
    params.knownCredits.has(provider) ||
    params.revokedCredits.has(provider)
  ) {
    return reject("credits_or_protected_exposure");
  }

  const cooldowns = params.cooldownStore ? params.cooldownStore.peekActive(nowMs) : [];
  if (cooldowns.some((c) => appliesToModel(c, provider, model ?? null))) {
    return reject("in_cooldown");
  }

  if (hasConflictingUsageReports(params.matchingReports)) {
    return reject("conflicting_reports");
  }
  for (const r of params.matchingReports) {
    if (
      r.authStatus === "unauthenticated" ||
      r.billingHint === "metered" ||
      isFreePlanReport(r) ||
      isProtectedPaidCreditsReport(r) ||
      hasCodexCreditsExposure(r)
    ) {
      return reject("report_disqualifies_pure_sub");
    }
    if (!params.snapExpired && r.status === "available" && hasSubscriptionQuotaWindows(r)) {
      return reject("live_report_present");
    }
  }

  const liveDiskAccountKey = usageCache.getDiskConfirmedAccountKey(provider);
  if (!liveDiskAccountKey) return reject("disk_identity_unconfirmed");
  if (family === "claude" && usageCache.peekDiskClaudeExtraUsage(provider) !== "disabled") {
    return reject("claude_extra_usage_unverified");
  }

  const lkg = usageCache.peekLastKnownGoodPureSub(provider);
  if (!lkg) return reject("no_lkg");
  if (lkg.family !== family || lkg.accountKey !== liveDiskAccountKey) {
    return reject("lkg_identity_mismatch");
  }
  if (!Number.isFinite(lkg.observedAtMs) || lkg.observedAtMs > nowMs + PURE_SUB_GRACE_FUTURE_SKEW_MS) {
    return reject("lkg_future_timestamp");
  }
  const ageMs = Math.max(0, nowMs - lkg.observedAtMs);
  if (ageMs > PURE_SUB_GRACE_MAX_AGE_MS) return reject("lkg_expired");
  if (lkg.windows.length === 0) return reject("lkg_no_windows");

  // H4: Evaluate per-model pool windows using selectPoolWindows(), falling back to the most
  // conservative (highest usedPct) window across the slot whenever model is unknown.
  const syntheticWindows: NormalizedUsageWindow[] = lkg.windows.map((w) => ({
    id: w.id,
    label: w.id,
    usedPct: w.usedPct,
    remainingPct: Math.max(0, 100 - w.usedPct),
    resetsAt: w.resetsAtMs !== null ? new Date(w.resetsAtMs).toISOString() : null,
    ...(typeof w.durationSeconds === "number" ? { durationSeconds: w.durationSeconds } : {}),
  }));
  const weeklyLimit = Math.min(params.weeklyCutoffPct, PURE_SUB_GRACE_MAX_USED_PCT);
  const sessionLimit = Math.min(params.sessionCutoffPct, PURE_SUB_GRACE_MAX_USED_PCT);

  let weeklyUsedPct: number | null = null;
  let sessionUsedPct: number | null = null;
  let sessionResetsAtMs: number | null = null;
  if (model && model.trim()) {
    const selected = selectPoolWindows(provider, model.trim(), syntheticWindows, family);
    weeklyUsedPct = selected.weekly?.usedPct ?? null;
    sessionUsedPct = selected.session?.usedPct ?? null;
    sessionResetsAtMs = selected.session?.resetsAt ? Date.parse(selected.session.resetsAt) : null;
  } else {
    for (const w of syntheticWindows) {
      if (isWeeklySubscriptionWindow(w) && w.usedPct !== null) {
        weeklyUsedPct = weeklyUsedPct === null ? w.usedPct : Math.max(weeklyUsedPct, w.usedPct);
      } else if (isFiveHourSessionWindow(w) && w.usedPct !== null) {
        if (sessionUsedPct === null || w.usedPct > sessionUsedPct) {
          sessionUsedPct = w.usedPct;
          sessionResetsAtMs = w.resetsAt ? Date.parse(w.resetsAt) : null;
        }
      }
    }
  }
  if (weeklyUsedPct === null && sessionUsedPct === null) {
    return reject("lkg_no_applicable_windows");
  }
  if (weeklyUsedPct !== null && weeklyUsedPct >= weeklyLimit) {
    return reject("lkg_weekly_near_limit");
  }
  if (sessionUsedPct !== null) {
    const sessionStillActive =
      sessionResetsAtMs === null || !Number.isFinite(sessionResetsAtMs) || sessionResetsAtMs > nowMs;
    if (sessionStillActive && sessionUsedPct >= sessionLimit) {
      return reject("lkg_session_near_limit");
    }
    if (!sessionStillActive && sessionUsedPct >= sessionLimit && weeklyUsedPct === null) {
      return reject("lkg_missing_weekly_after_session_reset");
    }
  }

  const ageMins = Math.round(ageMs / 60_000);
  const weeklyPart = weeklyUsedPct !== null ? `weeklyUsed=${Math.round(weeklyUsedPct)}%` : "weekly=n/a";
  const sessionPart = sessionUsedPct !== null ? `5hUsed=${Math.round(sessionUsedPct)}%` : "5h=n/a";
  return {
    eligible: true,
    lkgObservedAtMs: lkg.observedAtMs,
    summary: `family=${family} lkgAge=${ageMins}m ${weeklyPart} ${sessionPart}`,
  };
}

/**
 * Shared synchronous strict admission barrier for `smart-router.noCreditsBurn: true` sessions
 * across `agent.open.before`, `auto-resume` pre-send, and `error-retry` pre-send (Findings #4, #5, #7).
 * Verifies live settings usability, disabled families, metered/free bans, active cooldowns,
 * whole-slot credits isolation, live balance & 60s freshness, and strict 95%/98% readiness.
 */
export function verifyStrictSlotAdmissionSync(params: {
  provider: string;
  model?: string | null;
  config: SmartRouterConfig;
  settingsUsable: boolean;
  usageCache: SmartRouterUsageCache;
  cooldownStore?: CooldownStore;
  nowMs: number;
  hasExplicitApiEnv?: boolean;
  knownProtectedFallback?: ReadonlySet<string> | null;
  knownCreditsFallback?: ReadonlySet<string> | null;
  usageSnapshotOverride?: UsageSnapshot | null;
  allowLaunchGrace?: boolean;
  labels?: Readonly<Record<string, string>> | null;
  metadata?: Readonly<Record<string, unknown>> | null;
}): StrictSlotAdmissionSyncResult {
  const deny = (reason: string): StrictSlotAdmissionSyncResult => ({
    admitted: false,
    reason,
    usingCreditsBurn: false,
  });

  if (!params.settingsUsable) {
    return deny("本机智能路由配置不可用，无法验证严格不烧付费 credits（smart-router.noCreditsBurn）准入条件");
  }
  const { provider, model, config, usageCache, nowMs } = params;
  const control = config.providerControls[provider];
  if (control?.paused === true) {
    return deny(`目标槽位「${provider}」已全局停用`);
  }

  const providerMeta = usageCache.peekProviderMeta();
  const metaUnavailable = usageCache.peekProviderMetaUnavailable();
  const metaMap = buildProviderMetaMap(providerMeta);
  const targetMeta = metaMap.get(provider) ?? null;
  const disabledFamilies = config.cluster.disabledFamilies;
  const family = resolveKnownFamilyOrFailClosed(provider, providerMeta, metaUnavailable);
  if (family === null || isFamilyDisabled(family, disabledFamilies)) {
    return deny(`目标槽位「${provider}」所属引擎族在本机已禁用或不可读`);
  }
  if (targetMeta?.authStatus === "unauthenticated") return deny("目标槽位未登录");

  const snap = params.usageSnapshotOverride ?? usageCache.peekUsageSnapshot();
  const snapAgeMs =
    snap.fetchedAtMs > 0 ? nowMs - snap.fetchedAtMs : Number.POSITIVE_INFINITY;
  const snapExpired =
    snap.isExpired || snap.reports.length === 0 || snap.fetchedAtMs <= 0 || snapAgeMs > 5 * 60_000;
  const matching = snap.reports.filter((r) => matchesUsage(r, provider, model ?? null));
  if (hasConflictingUsageReports(matching)) {
    return deny(`目标槽位「${provider}」实时配额读数存在冲突`);
  }

  const knownProtectedPeek = usageCache.peekKnownProtectedProviders();
  const knownCreditsPeek = usageCache.peekKnownCreditsProviders();
  const knownProtected =
    knownProtectedPeek.size > 0
      ? knownProtectedPeek
      : (params.knownProtectedFallback ?? new Set<string>());
  const knownCredits =
    knownCreditsPeek.size > 0
      ? knownCreditsPeek
      : (params.knownCreditsFallback ?? new Set<string>());
  const revokedCredits = usageCache.peekRevokedCreditsBurnProviders();

  const tryOpenGrace = (weeklyCutoffPct: number, sessionCutoffPct: number): StrictSlotAdmissionSyncResult | null => {
    if (params.allowLaunchGrace !== true) return null;
    const grace = evaluatePureSubscriptionLaunchGrace({
      mode: "launch",
      provider,
      model,
      config,
      settingsUsable: params.settingsUsable,
      usageCache,
      cooldownStore: params.cooldownStore,
      nowMs,
      hasExplicitApiEnv: params.hasExplicitApiEnv,
      matchingReports: matching,
      snapExpired,
      knownProtected,
      knownCredits,
      revokedCredits,
      weeklyCutoffPct,
      sessionCutoffPct,
      providerMeta,
      metaUnavailable,
      labels: params.labels,
      metadata: params.metadata,
    });
    if (!grace.eligible) return null;
    console.warn(`[smart-router:strict-grace] admitting launch open for ${provider} (${grace.summary})`);
    return {
      admitted: true,
      reason: "admitted_pure_sub_grace",
      usingCreditsBurn: false,
      usedPureSubGrace: true,
    };
  };

  if (snapExpired) {
    const graceResult = tryOpenGrace(
      Math.min(config.policy.weeklyCutoffPct, 95),
      Math.min(config.policy.sessionCutoffPct, 95),
    );
    if (graceResult) return graceResult;
    return deny(`目标槽位「${provider}」实时配额读数已过期、缺失或存在冲突`);
  }

  const billing = resolveProviderBillingMode({
    providerId: provider,
    controlBillingMode: control?.billingMode,
    meta: targetMeta,
    matchingReports: matching,
    knownProtectedProviders: knownProtected,
    knownCreditsProviders: knownCredits,
  });
  if (params.hasExplicitApiEnv || billing === "metered") {
    return deny(`目标槽位「${provider}」属于按量付费 API，严格会话禁止准入`);
  }

  if (isAntigravityFamily(provider, providerMeta) && (!model || !model.trim())) {
    return deny(`目标 Antigravity 槽位「${provider}」未提供模型标识，无法确认所属配额池（Gemini / 3p）`);
  }

  const cooldowns = params.cooldownStore ? params.cooldownStore.peekActive(nowMs) : [];
  if (cooldowns.some((c) => appliesToModel(c, provider, model ?? null))) {
    return deny(`目标槽位「${provider}」当前处于限额冷却中`);
  }

  const accountKey = usageCache.getStableAccountKey(provider, model ?? null);
  const singleReport = matching.length === 1 ? matching[0] : undefined;
  const creditsRemaining =
    singleReport && singleReport.status === "available"
      ? getCodexCreditsRemaining(singleReport)
      : null;
  const hasCreditsBalance = matching.some(hasCodexCreditsExposure) || knownCredits.has(provider);
  const creditsFresh =
    singleReport !== undefined &&
    singleReport.status === "available" &&
    isCreditsBurnReportFresh({
      report: singleReport,
      nowMs,
      snapshotFetchedAtMs: snap.fetchedAtMs > 0 ? snap.fetchedAtMs : null,
      freshTtlMs: 60_000,
    });

  const openCreditsBlockReason = diagnoseNoCreditsBurnBlock(control, {
    nowMs,
    accountKey,
    providerId: provider,
    revokedProviders: revokedCredits,
    hasCreditsBalance,
    creditsFresh,
  });
  if (openCreditsBlockReason) {
    return deny(
      `目标槽位「${provider}」未通过严格 credits 隔离校验：${openCreditsBlockReason}。可改用智能路由（如 provider: "smart-router/feature"）或切换至其他已就绪纯订阅槽位`,
    );
  }

  const allowFreeCredits = canBurnCreditsForSession(control, true, {
    nowMs,
    accountKey,
    providerId: provider,
    revokedProviders: revokedCredits,
  });
  const isAgyProvider = isAntigravityFamily(provider, providerMeta);
  const strictBaseFamily = resolveProviderBaseFamily(provider, providerMeta);
  const weeklyWin = singleReport
    ? (selectPoolWindows(
        provider,
        model ?? "",
        singleReport.windows,
        strictBaseFamily,
      ).weekly ??
        (isAgyProvider ? undefined : singleReport.windows.find((w) => isWeeklySubscriptionWindow(w))))
    : undefined;
  const weeklyResetMs =
    weeklyWin?.resetsAt && Number.isFinite(Date.parse(weeklyWin.resetsAt))
      ? Date.parse(weeklyWin.resetsAt)
      : null;
  const weeklyRemPct =
    typeof weeklyWin?.remainingPct === "number"
      ? weeklyWin.remainingPct
      : typeof weeklyWin?.usedPct === "number"
        ? Math.max(0, 100 - weeklyWin.usedPct)
        : null;
  const singleReportObsMs =
    singleReport?.observedAt && Number.isFinite(Date.parse(singleReport.observedAt))
      ? Date.parse(singleReport.observedAt)
      : null;
  const syncDeclaredAtMs = parseStrictIsoTzMs(config.policy.codexFast.earlyResetDeclaredAt);
  const isExpiring = evaluateEffectiveExpiringWindow({
    baseFamily: strictBaseFamily,
    upstreamResetMs: weeklyResetMs,
    durationSeconds: weeklyWin?.durationSeconds ?? null,
    remainingPct: weeklyRemPct,
    observedAtMs: singleReportObsMs,
    reboundedAfterDeclaredAt: usageCache.hasConfirmedReboundAfter(
      provider,
      syncDeclaredAtMs,
      accountKey,
    ),
    policy: config.policy,
    nowMs,
  }).isExpiring;

  const openWeeklyCutoffPct = Math.min(config.policy.weeklyCutoffPct, isExpiring ? 98 : 95);
  const openSessionCutoffPct = Math.min(config.policy.sessionCutoffPct, 95);
  const readiness = evaluateUsageReadiness({
    provider,
    model: model ?? null,
    reports: snap.reports,
    nowMs,
    providerMeta,
    weeklyCutoffPct: openWeeklyCutoffPct,
    sessionCutoffPct: openSessionCutoffPct,
    excludeFreePlans: true,
    enforceStrictRecoveryGuards: true,
    allowCreditsBurn: allowFreeCredits,
    strictNoCreditsBurn: true,
    revokedCreditsProviders: revokedCredits,
    knownProtectedProviders: knownProtected,
    knownCreditsProviders: knownCredits,
    snapshotFetchedAtMs: snap.fetchedAtMs > 0 ? snap.fetchedAtMs : null,
    creditsBurnFreshTtlMs: 60_000,
  });

  if (readiness.status !== "ready") {
    if (readiness.status === "unverifiable") {
      const graceResult = tryOpenGrace(openWeeklyCutoffPct, openSessionCutoffPct);
      if (graceResult) return graceResult;
    }
    return deny(
      formatStrictReadinessDenial(provider, readiness, {
        verb: "拒绝打开",
        mode: "launch",
        weeklyCutoffPct: openWeeklyCutoffPct,
        sessionCutoffPct: openSessionCutoffPct,
      }),
    );
  }

  if (readiness.usingCreditsBurn) {
    if (!allowFreeCredits || !creditsFresh || creditsRemaining === null || creditsRemaining <= 0) {
      return deny(`目标槽位「${provider}」的临期免费 credits 余额已过期或耗尽`);
    }
  }

  return {
    admitted: true,
    reason: "admitted",
    usingCreditsBurn: readiness.usingCreditsBurn === true,
    report: singleReport,
  };
}

type AdmissionSession = {
  provider: string;
  model?: string | null;
  runtimeInfo?: { model?: string | null } | null;
  metadata?: Readonly<Record<string, unknown>> | null;
  labels?: Readonly<Record<string, string>> | null;
};

export interface StrictAdmissionContext {
  usageCache?: SmartRouterUsageCache;
  cooldownStore?: CooldownStore;
  getConfig?: () => SmartRouterConfig;
  isSettingsUsable?: () => boolean;
  now?: () => number;
  checkAntigravityNoCredits?: (providerId: string) => Promise<boolean>;
  paseoHome?: string;
}

// Selection may fetch missing evidence. After reserving a switch or a send, only accept
// live evidence and re-read the session so a new restriction cannot be lost.
export async function verifyStrictSlotAdmission(
  session: AdmissionSession,
  target: { provider: string; model?: string | null },
  context: StrictAdmissionContext | undefined,
  options: { refresh?: Paseo; handle?: AgentHandle; required?: boolean; allowLaunchGrace?: boolean } = {},
): Promise<StrictSlotAdmissionSyncResult & { strict: boolean; stillAdmitted?: () => boolean }> {
  const deny = (reason: string) => ({ strict: true, admitted: false, reason, usingCreditsBurn: false });
  const { provider, model } = target;
  try {
    const live = options.handle ? await refreshForRecovery(options.handle) : session;
    if (!live || live.provider !== session.provider ||
        (options.handle && (live.model ?? live.runtimeInfo?.model) !== (session.model ?? session.runtimeInfo?.model))) {
      return deny("无法确认源会话的当前计费限制");
    }
    if (!options.required && !hasNoCreditsBurnOptOut(session.metadata, session.labels) &&
        !hasNoCreditsBurnOptOut(live.metadata, live.labels)) {
      return { strict: false, admitted: true, reason: "not_strict", usingCreditsBurn: false };
    }
    const cache = context?.usageCache;
    if (!cache || !context?.getConfig || context.isSettingsUsable?.() === false) {
      return deny("无法核实目标槽位实时配额与计费状态");
    }
    const now = context.now ?? Date.now;
    const strictCreditsProviders = Object.entries(context.getConfig().providerControls)
      .filter(([, ctrl]) => ctrl?.allowCreditsBurn === true || ctrl?.creditsKind === "expiring_free")
      .map(([id]) => id);
    const strictDiskCheck = await cache.refreshDefaultHomeApiKeys({
      creditsProviders: strictCreditsProviders,
    });
    if (!strictDiskCheck.verified) {
      return deny("无法核实目标槽位最新配置与本地凭据");
    }
    const meta = await cache.getProviderMeta();
    const isAgy = isAntigravityFamily(provider, meta);
    const initialSnap = cache.peekUsageSnapshot();
    const burn = context.getConfig().providerControls[provider]?.allowCreditsBurn === true;
    const hasTarget = initialSnap.reports.some(report => {
      if (!matchesUsage(report, provider, model) || report.status !== "available") return false;
      if (burn && isReportObservedAtStale(report, now(), 60_000)) return false;
      if (!isAgy) return report.windows.some(hasFiniteWindowReading);
      const pool = selectPoolWindows(provider, model ?? "", report.windows, resolveProviderBaseFamily(provider, meta));
      return Boolean(pool.weekly && hasFiniteWindowReading(pool.weekly) &&
        (isAntigravityPoolSessionOptional(antigravityPoolForModel(model), pool.weekly) ||
          (pool.session && hasFiniteWindowReading(pool.session))));
    });
    const needRefresh = !initialSnap.isFresh || !hasTarget;
    const usage = options.refresh && needRefresh
      ? await cache.getUsageSnapshotForCreateHook(options.refresh, {
          skipBackgroundRefresh: true,
          requireFresh: true,
          forceRefresh: burn || (!isAgy && !hasTarget),
          forceAntigravity: isAgy && !hasTarget,
          antigravityProviders: isAgy ? [provider] : [],
        })
      : initialSnap;
    const [knownProtected, knownCredits] = await Promise.all([
      cache.getKnownProtectedProviders(),
      cache.getKnownCreditsProviders(),
      context.cooldownStore?.listActive(now()),
    ]);
    if (isAgy || isAntigravityFamily(provider, cache.peekProviderMeta())) {
      const check = context.checkAntigravityNoCredits ??
        ((id: string) => hasAntigravityNoCreditsLaunch(id, context.paseoHome));
      if (!(await check(provider))) {
        return deny('目标 Antigravity 槽位「' + provider + '」未显式配置唯一的 --settings \'{"useG1Credits":false}\' 启动参数');
      }
    }
    const getConfig = context.getConfig;
    // Dispatch can wait on a final timeline read. Re-evaluate live restrictions after that await.
    const decide = () => verifyStrictSlotAdmissionSync({
      provider, model, usageCache: cache, config: getConfig(),
      settingsUsable: context.isSettingsUsable?.() ?? true,
      cooldownStore: context.cooldownStore, nowMs: now(),
      knownProtectedFallback: knownProtected, knownCreditsFallback: knownCredits,
      usageSnapshotOverride: finalUsageSnapshot(cache, usage),
      allowLaunchGrace: options.allowLaunchGrace === true,
      labels: live.labels ?? session.labels,
      metadata: live.metadata ?? session.metadata,
    });
    return { ...decide(), strict: true, stillAdmitted: () => decide().admitted };
  } catch {
    return deny("无法核实目标槽位启动配置与实时配额");
  }
}

/**
 * Enforces `smart-router.noCreditsBurn` / `smart-router.no-credits-burn=true` at `agent.open.before`
 * (where Paseo supplies BOTH `request.labels` and `request.metadata` before launching the harness
 * process), stripping any account-diverting environment overrides and blocking non-compliant slots
 * (Findings #2, #4, #7).
 */
export async function enforceStrictNoCreditsBurnAtOpen(
  request: {
    agentId?: string;
    provider: string;
    purpose: "interactive" | "history";
    reason?: string;
    title?: string | null;
    labels: Readonly<Record<string, string>>;
    metadata: Readonly<Record<string, unknown>>;
    env: Record<string, string>;
  },
  context: {
    paseo: Paseo;
    getConfig: () => SmartRouterConfig;
    usageCache: SmartRouterUsageCache;
    cooldownStore?: CooldownStore;
    isSettingsUsable?: () => boolean;
    now?: () => number;
    paseoHome?: string;
    checkAntigravityNoCredits?: (providerId: string) => Promise<boolean>;
    callerAgentId?: string;
    pendingAutoStrictChildren?: Set<string>;
    openedAgents?: Set<string>;
  },
): Promise<{ envChanged: boolean; nextEnv: Record<string, string>; autoProtected?: boolean }> {
  if (request.purpose === "history") {
    return { envChanged: false, nextEnv: request.env };
  }
  // Paseo supplies the actual parent labels here, before the provider process starts.
  // Automatically apply strict billing protection to attached children instead of rejecting for a missing label.
  let autoProtectAtOpen = false;
  if (request.reason === "create") {
    const configured = context.getConfig().policy.requireChildBillingProtection;
    const required = context.isSettingsUsable?.() === false ? true : configured ?? (context.callerAgentId ? true : undefined);
    autoProtectAtOpen = shouldAutoProtectChildBilling(request, request.title ?? null, "", required);
  }
  const pendingStrict = Boolean(
    request.agentId && context.pendingAutoStrictChildren?.has(request.agentId),
  );
  const strict =
    hasNoCreditsBurnOptOut(request.metadata, request.labels) ||
    autoProtectAtOpen ||
    pendingStrict;
  if (!strict) {
    return { envChanged: false, nextEnv: request.env };
  }
  if (autoProtectAtOpen && request.agentId) {
    context.pendingAutoStrictChildren?.add(request.agentId);
  }
  const hasExplicitApi = hasExplicitApiCredentialEnv(request.env);
  if (hasExplicitApi) {
    throw new Error(
      `[SR:STRICT_BILLING_GUARD] 当前会话标记为严禁消耗付费 credits/按量计费（smart-router.noCreditsBurn），拒绝携带外部 API 凭据启动「${request.provider}」。`,
    );
  }
  const stripped = stripIsolationOverrideEnv(request.env);
  const nextEnv = stripped.changed ? (stripped.nextEnv ?? {}) : request.env;

  const switchRecords = parseRecoverySwitches(
    request.metadata?.[RECOVERY_SWITCHES_METADATA_KEY],
  );
  const latest = switchRecords.at(-1);
  const matchingSwitch = latest?.toProvider === request.provider ? latest : undefined;
  const matchingPendingSwitch = matchingSwitch?.status === "pending" ? matchingSwitch : undefined;
  const hint = request.metadata?.[SMART_ROUTER_TARGET_MODEL_METADATA_KEY];
  const directTargetModel = parseTargetModelHint(hint, request.provider);
  // A manual switch is outside the recovery budget. It can replace the last committed
  // target without deleting the record used for counting recovery attempts.
  const superseded = directTargetModel && hint && typeof hint === "object" && "supersedes" in hint
    ? hint.supersedes : undefined;
  const matchingCommittedSwitch =
    matchingSwitch?.status === "committed" && matchingSwitch.id !== superseded ? matchingSwitch : undefined;
  const routeProv = parseRouteProvenance(request.metadata?.[SMART_ROUTER_ROUTE_METADATA_KEY]);
  let modelHint =
    matchingPendingSwitch?.toModel?.trim() ||
    matchingCommittedSwitch?.toModel?.trim() ||
    directTargetModel ||
    (routeProv?.provider === request.provider ? routeProv.model : null) ||
    null;

  // The UI can change the model without writing router metadata. During a pending
  // recovery the live handle still describes the old model, so the reservation wins.
  if (!matchingPendingSwitch && request.agentId &&
      isAntigravityFamily(request.provider, await context.usageCache.getProviderMeta())) {
    const live = await context.paseo?.agents?.ref?.(request.agentId)?.refresh?.().catch(() => null);
    if (live?.agent?.provider === request.provider) {
      modelHint = live.agent.model?.trim() || live.agent.runtimeInfo?.model?.trim() || modelHint;
    }
  }

  const alreadyOpened = Boolean(request.agentId && context.openedAgents?.has(request.agentId));
  const isSwitchOpen =
    alreadyOpened ||
    switchRecords.length > 0 ||
    Boolean(superseded) ||
    Boolean(routeProv && routeProv.switches.length > 0) ||
    request.metadata?.[CHILD_BILLING_INITIALIZED_METADATA_KEY] === true;
  // H5: Only confirmed first-time launches receive bounded grace; pre-existing strict metadata
  // without the transient freshLaunch stamp (e.g. legacy sessions being switched) requires live quota.
  const hasPersistedStrictWithoutFreshLaunch =
    request.metadata?.[SMART_ROUTER_NO_CREDITS_BURN_METADATA_KEY] === true &&
    request.metadata?.[SMART_ROUTER_FRESH_LAUNCH_METADATA_KEY] !== true;
  const allowLaunchGrace =
    request.reason === "create" &&
    !isSwitchOpen &&
    !hasPersistedStrictWithoutFreshLaunch;
  const check = await verifyStrictSlotAdmission(
    request,
    { provider: request.provider, model: modelHint },
    context,
    {
      refresh: context.paseo,
      required: true,
      allowLaunchGrace,
    },
  );
  if (!check.admitted) {
    const prefix = check.reason.startsWith("[SR:") ? "" : "[SR:STRICT_BILLING_GUARD] ";
    throw new Error(`${prefix}${check.reason}，严格会话拒绝打开。`);
  }
  if (request.agentId) {
    context.openedAgents?.add(request.agentId);
  }

  return {
    envChanged: stripped.changed,
    nextEnv,
    ...(autoProtectAtOpen || pendingStrict ? { autoProtected: true } : {}),
  };
}

export const CHILD_BILLING_INITIALIZED_METADATA_KEY = "smart-router.childBillingInitialized";

/**
 * Persists strict billing protection on attached children in `agent.create.after` (outside
 * `create`/`open` hooks so creation-queue invariants stay intact) after reading live labels/metadata.
 * Also marks `childBillingInitialized` and clears `freshLaunch` so later provider switches
 * (`reason: "create"`) never receive initial-launch grace. Returns `false` if persistence failed
 * so callers retain pending strict enforcement (H1).
 */
export async function reconcileChildBillingOnCreateAfter(input: {
  agent: {
    id: string;
    title?: string | null;
    internal?: boolean;
    detached?: boolean;
    parentAgentId?: string | null;
    labels?: Readonly<Record<string, string>> | null;
    metadata?: Readonly<Record<string, unknown>> | null;
  };
  paseo: Paseo;
  config: SmartRouterConfig;
  settingsUsable: boolean;
  forceStrictFromOpen?: boolean;
}): Promise<boolean> {
  const { agent, paseo, config, settingsUsable, forceStrictFromOpen } = input;
  if (agent.internal) return false;
  const handle = paseo?.agents?.ref?.(agent.id);
  if (!handle || typeof handle.setMetadata !== "function") return false;
  const live = typeof handle.refresh === "function"
    ? (await handle.refresh().catch(() => null))?.agent
    : null;
  const mergedLabels = (live?.labels ?? agent.labels ?? undefined) as
    | Readonly<Record<string, string>>
    | undefined;
  const mergedMetadata = (live?.metadata ?? agent.metadata ?? undefined) as
    | Readonly<Record<string, unknown>>
    | undefined;
  const mergedParentAgentId =
    (live as { parentAgentId?: string | null } | undefined)?.parentAgentId ??
    agent.parentAgentId ??
    null;
  const mergedDetached =
    (live as { detached?: boolean } | undefined)?.detached ?? agent.detached;
  const mergedTitle =
    (live as { title?: string | null } | undefined)?.title ?? agent.title ?? null;

  const explicitStrict = hasNoCreditsBurnOptOut(mergedMetadata, mergedLabels);
  const autoProtected =
    forceStrictFromOpen === true ||
    shouldAutoProtectChildBilling(
      {
        detached: mergedDetached,
        parentAgentId: mergedParentAgentId,
        labels: mergedLabels,
        metadata: mergedMetadata,
      },
      mergedTitle,
      "",
      settingsUsable ? config.policy.requireChildBillingProtection : true,
    );
  if (!explicitStrict && !autoProtected) return false;

  if (
    mergedMetadata?.[SMART_ROUTER_NO_CREDITS_BURN_METADATA_KEY] === true &&
    mergedMetadata?.[CHILD_BILLING_INITIALIZED_METADATA_KEY] === true &&
    mergedMetadata?.[SMART_ROUTER_FRESH_LAUNCH_METADATA_KEY] !== true
  ) {
    return true;
  }

  try {
    await handle.setMetadata({
      [SMART_ROUTER_NO_CREDITS_BURN_METADATA_KEY]: true,
      [CHILD_BILLING_INITIALIZED_METADATA_KEY]: true,
      [SMART_ROUTER_FRESH_LAUNCH_METADATA_KEY]: null,
    });
    return true;
  } catch {
    return false;
  }
}
