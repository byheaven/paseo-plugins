import type { PluginHandlerContext, PluginHookPayload, PluginHookResult } from "@getpaseo/plugin/server";
import type { JsonValue } from "@getpaseo/protocol/agent-types";
import {
  hasNativeModeGuardOptOut,
  isDispatchedOrScheduledSession,
  isNativeModeGuardExcludedHelper,
} from "../shared/agent-helpers";
import { resolveDirectNativeMode, resolveNativeModeForProvider } from "../shared/mode-mapping";
import {
  buildProviderMetaMap,
  deriveAccountLifecycleState,
  isCodexFamily,
  isFamilyDisabled,
  resolveEffectiveBillingMode,
  resolveKnownFamilyOrFailClosed,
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
  AGY_SUBAGENT_WAIT_GUARD_METADATA_KEY,
  NATIVE_MODE_GUARD_METADATA_KEY,
  SMART_ROUTER_DRAFT_OVERRIDE_METADATA_KEY,
  SMART_ROUTER_ROUTE_METADATA_KEY,
  isDraftOverrideEligibleStatus,
  parseDraftRouteOverride,
  readNativeModeGuardRecord,
  type DraftRouteOverride,
  type RouteProvenance,
} from "../shared/route-metadata";
import {
  evaluateCodexFastDecision,
  resolveSmartRoute,
  type CandidateEvaluation,
  type CodexFastDecision,
  type ResolvedRouteWinner,
} from "../shared/routing-engine";
import type { CodexFastSummary, RoutePreview, RouterPreviewOutput } from "../shared/rpc";
import {
  SMART_ROUTER_PROVIDER_ID,
  type SmartRouteConfig,
  type SmartRouterConfig,
} from "../shared/settings";
import {
  lookupModelThinkingOptionIds,
  resolveEffectiveThinkingOption,
} from "../shared/thinking-mapping";
import { isProtectedPaidCreditsReport, type NormalizedUsageReport } from "../shared/usage-types";
import type { CooldownStore } from "./cooldown-store";
import type { DecisionLogStore } from "./decision-log";
import {
  AGY_CONFLICTING_AUTH_ENV_KEYS,
  CLAUDE_STRIP_AUTH_ENV_KEYS,
  CODEX_STRIP_AUTH_ENV_KEYS,
  redactHostHomePrefix,
} from "./isolated-home-guard";
import type { SmartRouterUsageCache } from "./usage-cache";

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
        isDraftOverrideEligibleStatus(e.status),
    );
  }
  if (!matched || !isDraftOverrideEligibleStatus(matched.status)) {
    return null;
  }

  const { candidate } = matched;
  const mergedOptions: Record<string, unknown> = { ...(candidate.providerOptions ?? {}) };
  let codexFast: CodexFastDecision | null = null;
  const metaMap = buildProviderMetaMap(providerMeta);
  const report = reports.find((r) => r.sourceId === candidate.provider);
  const billingMode = resolveEffectiveBillingMode({
    providerId: candidate.provider,
    controlBillingMode: config.providerControls[candidate.provider]?.billingMode,
    meta: metaMap.get(candidate.provider) ?? null,
    reportBillingHint: report?.billingHint ?? null,
  });
  if (isCodexFamily(candidate.provider, metaMap) && billingMode !== "metered") {
    const codexReport = reports.find((r) => r.sourceId === candidate.provider);
    const providerPrevFast =
      prevFastOnByProvider && Object.hasOwn(prevFastOnByProvider, candidate.provider)
        ? prevFastOnByProvider[candidate.provider]
        : prevFastOn;
    codexFast = evaluateCodexFastDecision({
      policy: config.policy.codexFast,
      report: codexReport,
      nowMs,
      prevFastOn: providerPrevFast,
    });
    if (config.policy.codexFast.enabled) {
      mergedOptions.service_tier = codexFast.serviceTier;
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

export async function handleAgentCreateBefore(
  payload: AgentCreatePayload,
  context: {
    paseo: Paseo;
    getConfig: () => SmartRouterConfig;
    usageCache: SmartRouterUsageCache;
    decisionLog: DecisionLogStore;
    cooldownStore?: CooldownStore;
    now?: () => number;
    isAgySubagentWaitGuardEnabled?: () => boolean;
  },
): Promise<AgentCreateResult> {
  const { request } = payload;
  const config = context.getConfig();
  const disabledFamilies = config.cluster.disabledFamilies;
  const agyWaitGuardEnabled = context.isAgySubagentWaitGuardEnabled
    ? context.isAgySubagentWaitGuardEnabled()
    : config.policy.antigravitySubagentWaitGuard === true;

  if (request.config.provider !== SMART_ROUTER_PROVIDER_ID) {
    const rawRequestEnv = request.env;
    const rawLegacyConfigEnv = (request.config as { env?: Record<string, string> }).env;
    const hasAnyEnv =
      Boolean(rawRequestEnv && Object.keys(rawRequestEnv).length > 0) ||
      Boolean(rawLegacyConfigEnv && Object.keys(rawLegacyConfigEnv).length > 0);
    const guardEnabled = config.policy.nativeUnattendedModeGuard === true;
    const requestWithRuntimeFields = request as typeof request & {
      background?: boolean;
      labels?: Record<string, string>;
    };
    const guardSyncEligible =
      guardEnabled &&
      !isNativeModeGuardExcludedHelper({
        internal: request.config.internal,
        background: requestWithRuntimeFields.background,
        cwd: request.config.cwd,
        metadata: request.metadata,
        labels: requestWithRuntimeFields.labels,
      }) &&
      !hasNativeModeGuardOptOut({
        metadata: request.metadata,
        labels: requestWithRuntimeFields.labels,
      });

    const needMeta =
      disabledFamilies.length > 0 || hasAnyEnv || guardSyncEligible || agyWaitGuardEnabled;
    const providerMeta = needMeta ? await context.usageCache.getProviderMeta() : [];

    if (disabledFamilies.length > 0) {
      const metaUnavailable = context.usageCache.peekProviderMetaUnavailable();
      const directFamily = resolveKnownFamilyOrFailClosed(
        request.config.provider,
        providerMeta,
        metaUnavailable,
      );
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

    let modified = false;
    const nextConfig = { ...request.config } as typeof request.config & {
      env?: Record<string, string>;
    };
    let nextEnv = request.env;
    let envChanged = false;
    let nextMetadata = request.metadata;

    // Protect direct sessions targeting an isolated custom provider from session-env overrides
    // on BOTH the official SDK `request.env` and any legacy `request.config.env`.
    if (hasAnyEnv) {
      const targetMeta = providerMeta.find((m) => m.id === request.config.provider);
      if (targetMeta?.isCustomProfile && targetMeta.isolatedHomePath) {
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

    if (guardSyncEligible) {
      const existingGuard = readNativeModeGuardRecord(request.metadata);
      const requestedMode =
        typeof request.config.modeId === "string" ? request.config.modeId.trim() : "";
      const userDowngradedPreviouslyGuarded = Boolean(
        existingGuard?.toModeId && requestedMode && requestedMode !== existingGuard.toModeId,
      );
      const workspaceBackground = userDowngradedPreviouslyGuarded
        ? false
        : await isWorkspaceBackground(context.paseo, request.workspaceId);
      const excludedByWorkspace =
        !userDowngradedPreviouslyGuarded &&
        isNativeModeGuardExcludedHelper({
          internal: request.config.internal,
          background: requestWithRuntimeFields.background,
          workspaceBackground,
          cwd: request.config.cwd,
          metadata: request.metadata,
          labels: requestWithRuntimeFields.labels,
        });

      if (!userDowngradedPreviouslyGuarded && !excludedByWorkspace) {
        const hostProviders = await context.usageCache.getHostProviders(context.paseo).catch(() => null);
        const targetCatalog = hostProviders?.catalog.find((c) => c.id === request.config.provider);
        const isDispatched = isDispatchedOrScheduledSession({
          metadata: request.metadata,
          labels: requestWithRuntimeFields.labels,
        });
        const resolvedDirectMode = resolveDirectNativeMode({
          requestedModeId: request.config.modeId,
          providerOptions: request.config.providerOptions,
          targetProvider: request.config.provider,
          providerModes: targetCatalog?.modes,
          providerMeta,
          isDispatchedOrScheduled: isDispatched,
        });
        if (resolvedDirectMode.changed) {
          modified = true;
          nextConfig.modeId = resolvedDirectMode.modeId;
          if (
            resolvedDirectMode.extraProviderOptions &&
            Object.keys(resolvedDirectMode.extraProviderOptions).length > 0
          ) {
            nextConfig.providerOptions = {
              ...(nextConfig.providerOptions ?? {}),
              ...resolvedDirectMode.extraProviderOptions,
            };
          }
          const nowMs = context.now ? context.now() : Date.now();
          nextMetadata = {
            ...(request.metadata ?? {}),
            [NATIVE_MODE_GUARD_METADATA_KEY]: {
              reason: resolvedDirectMode.reason,
              fromModeId: request.config.modeId ?? null,
              toModeId: resolvedDirectMode.modeId,
              at: new Date(nowMs).toISOString(),
            } as unknown as JsonValue,
          };
        }
      }
    }

    if (
      shouldStampAgySubagentWaitGuard({
        settingsReady: true,
        policyEnabled: agyWaitGuardEnabled,
        provider: request.config.provider,
        providerMeta,
        internal: request.config.internal,
        background: requestWithRuntimeFields.background,
        metadata: nextMetadata,
      }) &&
      !nextMetadata?.[AGY_SUBAGENT_WAIT_GUARD_METADATA_KEY]
    ) {
      modified = true;
      nextMetadata = {
        ...(nextMetadata ?? {}),
        [AGY_SUBAGENT_WAIT_GUARD_METADATA_KEY]: {
          version: AGY_SUBAGENT_WAIT_GUARD_VERSION,
        } as unknown as JsonValue,
      };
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
    throw new Error(
      `Smart Router 未找到路由「${request.config.model || "default"}」，请先在「设置 → 插件 → 智能路由」配置对应路由。`,
    );
  }

  const [
    reports,
    hostProviders,
    prevFastOn,
    prevFastOnByProvider,
    knownProtectedProviders,
    cooldowns,
  ] = await Promise.all([
    context.usageCache.getUsageForCreateHook(context.paseo),
    context.usageCache.getHostProviders(context.paseo),
    context.usageCache.getCodexFastPrevState(),
    context.usageCache.getCodexFastPrevStateByProvider(),
    context.usageCache.getKnownProtectedProviders(),
    context.cooldownStore ? context.cooldownStore.listActive(nowMs) : Promise.resolve([]),
  ]);
  const providerMeta = await context.usageCache.getProviderMeta();

  const resolved = resolveSmartRoute({
    route,
    policy: config.policy,
    reports,
    availableProviders: hostProviders.snapshotLoaded ? hostProviders.availableProviders : null,
    disabledProviders: hostProviders.disabledProviders,
    disabledFamilies,
    providerControls: config.providerControls,
    providerMeta,
    providerMetaUnavailable: context.usageCache.peekProviderMetaUnavailable(),
    knownProtectedProviders,
    cooldowns,
    nowMs,
    codexFastPrevState: prevFastOn,
    codexFastPrevStateByProvider: prevFastOnByProvider,
  });

  const draftOverride = parseDraftRouteOverride(
    request.metadata?.[SMART_ROUTER_DRAFT_OVERRIDE_METADATA_KEY],
  );
  const manualWinner = resolveDraftOverrideWinner({
    override: draftOverride,
    route,
    evaluations: resolved.evaluations,
    config,
    reports,
    providerMeta,
    nowMs,
    prevFastOn,
    prevFastOnByProvider,
  });

  if (!manualWinner && !resolved.ok) {
    throw new Error(resolved.error);
  }

  const winner = manualWinner ?? (resolved.ok ? resolved.winner : null)!;
  if (
    winner.codexFast &&
    isCodexFamily(winner.provider, providerMeta) &&
    config.policy.codexFast.enabled
  ) {
    void context.usageCache.setCodexFastState(winner.codexFast.fastOn, winner.provider);
  }

  const targetProviderCatalog = hostProviders.catalog.find((c) => c.id === winner.provider);
  const resolvedMode = resolveNativeModeForProvider({
    requestedModeId: request.config.modeId,
    targetProvider: winner.provider,
    candidateModeId: winner.modeId,
    providerModes: targetProviderCatalog?.modes,
    providerMeta,
  });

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

  let finalReasonSummary = winner.reasonSummary;
  if (resolvedThinking.source === "clamped" && resolvedThinking.clampedFrom && resolvedThinking.thinkingOptionId) {
    finalReasonSummary = `${finalReasonSummary} · 思考等级 ${resolvedThinking.clampedFrom} 已适配为 ${resolvedThinking.thinkingOptionId}`;
  } else if (resolvedThinking.source === "unsupported" && resolvedThinking.clampedFrom) {
    finalReasonSummary = `${finalReasonSummary} · 目标模型不支持思考等级 ${resolvedThinking.clampedFrom}`;
  }

  const decidedAt = new Date(nowMs).toISOString();
  const provenance: RouteProvenance = {
    routeId: route.id,
    routeName: route.name,
    decidedAt,
    provider: winner.provider,
    model: winner.model,
    modeId: resolvedMode.modeId ?? null,
    thinkingOptionId: resolvedThinking.thinkingOptionId ?? null,
    serviceTier:
      typeof mergedProviderOptions.service_tier === "string"
        ? mergedProviderOptions.service_tier
        : null,
    codexFastReason: winner.codexFast?.reason ?? null,
    tier: winner.tier,
    reason: winner.reason,
    reasonSummary: finalReasonSummary,
    quotaSummary: winner.quotaSummary,
    switches: [],
  };

  const nextConfig = { ...request.config } as typeof request.config & {
    env?: Record<string, string>;
  };
  nextConfig.provider = winner.provider as typeof nextConfig.provider;
  nextConfig.model = winner.model;

  // Strip session-level isolation env overrides on BOTH official SDK `request.env` and legacy `config.env`
  // so caller env cannot flip AGY_CLI_FORCE_FILE_TOKEN_STORAGE or redirect CODEX_HOME / CLAUDE_CONFIG_DIR.
  const winnerMeta = providerMeta.find((m) => m.id === winner.provider);
  let nextEnv = request.env;
  let envChanged = false;
  if (winnerMeta?.isCustomProfile && winnerMeta.isolatedHomePath) {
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

  // Strip deprecated featureValues and set clean providerOptions from resolved winner + mode.
  delete nextConfig.featureValues;
  if (Object.keys(mergedProviderOptions).length > 0) {
    nextConfig.providerOptions = mergedProviderOptions;
  } else {
    delete nextConfig.providerOptions;
  }

  const nextMetadata: Record<string, JsonValue> = {
    ...(request.metadata ?? {}),
    [SMART_ROUTER_ROUTE_METADATA_KEY]: provenance as unknown as JsonValue,
  };
  delete nextMetadata[SMART_ROUTER_DRAFT_OVERRIDE_METADATA_KEY];
  const routedRequestWithRuntimeFields = request as typeof request & { background?: boolean };
  if (
    shouldStampAgySubagentWaitGuard({
      settingsReady: true,
      policyEnabled: agyWaitGuardEnabled,
      provider: winner.provider,
      providerMeta,
      internal: request.config.internal,
      background: routedRequestWithRuntimeFields.background,
      metadata: nextMetadata,
    }) &&
    !nextMetadata[AGY_SUBAGENT_WAIT_GUARD_METADATA_KEY]
  ) {
    nextMetadata[AGY_SUBAGENT_WAIT_GUARD_METADATA_KEY] = {
      version: AGY_SUBAGENT_WAIT_GUARD_VERSION,
    } as unknown as JsonValue;
  }

  void context.decisionLog.append({
    at: decidedAt,
    kind: "create",
    routeId: route.id,
    routeName: route.name,
    agentTitle: request.config.title ?? null,
    provider: winner.provider,
    model: winner.model,
    thinkingOptionId: resolvedThinking.thinkingOptionId ?? null,
    serviceTier: provenance.serviceTier ?? null,
    tier: winner.tier,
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
    const [
      reports,
      hostProviders,
      prevFastOn,
      prevFastOnByProvider,
      knownProtectedProviders,
      cooldowns,
      recentDecisions,
      retainedAccountDirs,
    ] = await Promise.all([
      params.usageCache.refreshUsage(params.paseo, { forceRefresh: forceUsage }),
      params.usageCache.getHostProviders(params.paseo),
      params.usageCache.getCodexFastPrevState(),
      params.usageCache.getCodexFastPrevStateByProvider(),
      params.usageCache.getKnownProtectedProviders(),
      params.cooldownStore ? params.cooldownStore.listActive(nowMs) : Promise.resolve([]),
      params.decisionLog.list(30),
      params.discoverRetainedDirs
        ? params.discoverRetainedDirs().catch(() => [] as RetainedAccountDir[])
        : Promise.resolve([] as RetainedAccountDir[]),
    ]);
    // Resolve providerMeta AFTER usage & host provider snapshots settle so runtime authStatus and
    // accountLabel merge against freshly probed reports rather than pre-login cached reports.
    const providerMeta = await params.usageCache.getProviderMeta(forceUsage);
    const endEpoch = params.stateEpoch?.currentEpoch();
    const effectiveDisabledFamilies = resolveDisabledFamilies(activeConfig);
    return {
      startEpoch,
      endEpoch,
      activeConfig,
      nowMs,
      reports,
      hostProviders,
      prevFastOn,
      prevFastOnByProvider,
      knownProtectedProviders,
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
    hostProviders,
    prevFastOn,
    prevFastOnByProvider,
    knownProtectedProviders,
    cooldowns,
    recentDecisions,
    retainedAccountDirs,
    providerMeta,
    effectiveDisabledFamilies,
  } = snap;

  // Clear stale post-login refresh degradation once a subsequent verified refresh returns valid
  // finite quota windows (guarding against stale pre-login cache entries via timestamp).
  if (params.accountLogin?.clearProviderRefreshState) {
    const metaById = new Map(providerMeta.map((m) => [m.id, m]));
    const usageFetchedAtIso = params.usageCache.getLastFetchedAtIso();
    const usageFetchedAtMs = usageFetchedAtIso ? Date.parse(usageFetchedAtIso) : Number.NaN;
    for (const r of reports) {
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

  const availableSet = hostProviders.snapshotLoaded ? hostProviders.availableProviders : null;

  const routes: RoutePreview[] = activeConfig.routes.map((route) => {
    const resolved = resolveSmartRoute({
      route,
      policy: activeConfig.policy,
      reports,
      availableProviders: availableSet,
      disabledProviders: hostProviders.disabledProviders,
      disabledFamilies: effectiveDisabledFamilies,
      providerControls: activeConfig.providerControls,
      providerMeta,
      providerMetaUnavailable: params.usageCache.peekProviderMetaUnavailable(),
      knownProtectedProviders,
      cooldowns,
      nowMs,
      codexFastPrevState: prevFastOn,
      codexFastPrevStateByProvider: prevFastOnByProvider,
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
      if (r.status !== "available") return false;
      if (!isCodexFamily(r.sourceId, metaMap)) return false;
      if (isFamilyDisabled("codex", effectiveDisabledFamilies)) return false;
      if (hostProviders.disabledProviders.has(r.sourceId)) return false;
      if (activeConfig.providerControls[r.sourceId]?.paused) return false;
      const billing = resolveEffectiveBillingMode({
        providerId: r.sourceId,
        controlBillingMode: activeConfig.providerControls[r.sourceId]?.billingMode,
        meta: metaMap.get(r.sourceId) ?? null,
        reportBillingHint: r.billingHint ?? null,
      });
      if (billing === "metered") return false;
      if (activeConfig.policy.excludeFreePlans && isProtectedPaidCreditsReport(r)) return false;
      return true;
    })
    .sort((a, b) => (a.sourceId === "codex" ? -1 : b.sourceId === "codex" ? 1 : 0));

  const codexFastByProvider: Record<string, CodexFastSummary> = {};
  for (const r of codexCandidates) {
    if (Object.hasOwn(codexFastByProvider, r.sourceId)) continue;
    const providerPrevFast = Object.hasOwn(prevFastOnByProvider, r.sourceId)
      ? prevFastOnByProvider[r.sourceId]
      : prevFastOn;
    const d = evaluateCodexFastDecision({
      policy: activeConfig.policy.codexFast,
      report: r,
      nowMs,
      prevFastOn: providerPrevFast,
    });
    codexFastByProvider[r.sourceId] = {
      fastOn: d.fastOn,
      serviceTier: d.serviceTier,
      reason: d.reason,
      aheadPp: d.aheadPp,
      usedPct: d.usedPct,
      summary: d.summary,
    };
  }

  const primaryCodexId = codexCandidates[0]?.sourceId;
  const codexFast = primaryCodexId ? codexFastByProvider[primaryCodexId] ?? null : null;

  const reportById = new Map<string, NormalizedUsageReport>();
  for (const r of reports) {
    if (!reportById.has(r.sourceId)) reportById.set(r.sourceId, r);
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
      const lifecycleState = deriveAccountLifecycleState({
        enabled: m.enabled,
        familyDisabledOnHost,
        authStatus: m.authStatus,
        billingMode: m.billingMode,
        hasApiKeyEnv: m.hasApiKeyEnv,
        isCustomProfile: m.isCustomProfile,
        hostAvailable: hostProviders.availableProviders.has(m.id),
        activeLoginStatus: params.accountLogin?.getActiveLoginStatus(m.id) ?? null,
        refreshState: params.accountLogin?.getLatestRefreshState(m.id) ?? null,
        usageReportStatus: report?.status ?? null,
        recentlyReattached: params.recentlyReattachedIds?.has(m.id) ?? false,
      });
      return {
        ...m,
        familyDisabledOnHost,
        lifecycleState,
        isolatedHomePath: redactHostHomePrefix(m.isolatedHomePath),
      };
    }),
    cooldowns,
    recentDecisions,
    codexFast,
    codexFastByProvider,
  };
}
