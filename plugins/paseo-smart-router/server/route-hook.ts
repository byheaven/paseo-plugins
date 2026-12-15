import { homedir } from "node:os";
import type { PluginHandlerContext, PluginHookPayload, PluginHookResult } from "@getpaseo/plugin/server";
import type { JsonValue } from "@getpaseo/protocol/agent-types";
import { resolveNativeModeForProvider } from "../shared/mode-mapping";
import {
  buildProviderMetaMap,
  isCodexFamily,
  resolveEffectiveBillingMode,
  type ProviderRuntimeMeta,
} from "../shared/provider-family";
import {
  SMART_ROUTER_DRAFT_OVERRIDE_METADATA_KEY,
  SMART_ROUTER_ROUTE_METADATA_KEY,
  isDraftOverrideEligibleStatus,
  parseDraftRouteOverride,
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
import type { SmartRouterUsageCache } from "./usage-cache";

type Paseo = PluginHandlerContext["paseo"];
type AgentCreatePayload = PluginHookPayload<"agent.create.before">;
type AgentCreateResult = PluginHookResult<"agent.create.before">;

const ISOLATION_PROTECTED_ENV_KEYS = new Set([
  "CODEX_HOME",
  "CLAUDE_CONFIG_DIR",
  "AGY_CLI_FORCE_FILE_TOKEN_STORAGE",
  "AGY_ADC_AUTH",
  "HOME",
  "USERPROFILE",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "CLOUDSDK_CONFIG",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_GEMINI_BASE_URL",
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "GEMINI_HOME",
  "GEMINI_CLI_HOME",
  "ANTIGRAVITY_HOME",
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

function redactHostHomePrefix(pathValue: string | null): string | null {
  if (!pathValue) return null;
  const home = homedir().replace(/[\\/]+$/u, "");
  if (pathValue === home) return "~";
  if (pathValue.startsWith(`${home}/`) || pathValue.startsWith(`${home}\\`)) {
    return `~${pathValue.slice(home.length)}`;
  }
  return pathValue;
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

export async function handleAgentCreateBefore(
  payload: AgentCreatePayload,
  context: {
    paseo: Paseo;
    getConfig: () => SmartRouterConfig;
    usageCache: SmartRouterUsageCache;
    decisionLog: DecisionLogStore;
    cooldownStore?: CooldownStore;
    now?: () => number;
  },
): Promise<AgentCreateResult> {
  const { request } = payload;
  if (request.config.provider !== SMART_ROUTER_PROVIDER_ID) {
    // Also protect direct sessions targeting an isolated custom provider from session-env overrides
    // that could disable file-backed isolation or swap credentials.
    const rawEnv = (request.config as { env?: Record<string, string> }).env;
    if (rawEnv && Object.keys(rawEnv).length > 0) {
      const providerMeta = await context.usageCache.getProviderMeta();
      const targetMeta = providerMeta.find((m) => m.id === request.config.provider);
      if (targetMeta?.isCustomProfile && targetMeta.isolatedHomePath) {
        const stripped = stripIsolationOverrideEnv(rawEnv);
        if (stripped.changed) {
          const nextConfig = { ...request.config } as typeof request.config & {
            env?: Record<string, string>;
          };
          if (stripped.nextEnv) {
            nextConfig.env = stripped.nextEnv;
          } else {
            delete nextConfig.env;
          }
          return { ...request, config: nextConfig };
        }
      }
    }
    return undefined;
  }

  const nowMs = context.now ? context.now() : Date.now();
  const config = context.getConfig();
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

  // Strip session-level isolation env overrides so caller env cannot flip AGY_CLI_FORCE_FILE_TOKEN_STORAGE
  // or redirect CODEX_HOME / CLAUDE_CONFIG_DIR on isolated provider slots.
  const winnerMeta = providerMeta.find((m) => m.id === winner.provider);
  if (winnerMeta?.isCustomProfile && winnerMeta.isolatedHomePath && nextConfig.env) {
    const stripped = stripIsolationOverrideEnv(nextConfig.env);
    if (stripped.changed) {
      if (stripped.nextEnv) {
        nextConfig.env = stripped.nextEnv;
      } else {
        delete nextConfig.env;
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
    metadata: nextMetadata,
  };
}

export async function buildRouterPreview(params: {
  paseo: Paseo;
  config: SmartRouterConfig;
  usageCache: SmartRouterUsageCache;
  decisionLog: DecisionLogStore;
  cooldownStore?: CooldownStore;
  refreshUsage?: boolean;
  now?: () => number;
}): Promise<RouterPreviewOutput> {
  const nowMs = params.now ? params.now() : Date.now();
  const [
    reports,
    hostProviders,
    prevFastOn,
    prevFastOnByProvider,
    knownProtectedProviders,
    cooldowns,
    recentDecisions,
  ] = await Promise.all([
    params.usageCache.refreshUsage(params.paseo, { forceRefresh: params.refreshUsage === true }),
    params.usageCache.getHostProviders(params.paseo),
    params.usageCache.getCodexFastPrevState(),
    params.usageCache.getCodexFastPrevStateByProvider(),
    params.usageCache.getKnownProtectedProviders(),
    params.cooldownStore ? params.cooldownStore.listActive(nowMs) : Promise.resolve([]),
    params.decisionLog.list(30),
  ]);
  // Resolve providerMeta AFTER usage & host provider snapshots settle so runtime authStatus and
  // accountLabel merge against freshly probed reports rather than pre-login cached reports.
  const providerMeta = await params.usageCache.getProviderMeta(params.refreshUsage === true);

  const availableSet = hostProviders.snapshotLoaded ? hostProviders.availableProviders : null;

  const routes: RoutePreview[] = params.config.routes.map((route) => {
    const resolved = resolveSmartRoute({
      route,
      policy: params.config.policy,
      reports,
      availableProviders: availableSet,
      disabledProviders: hostProviders.disabledProviders,
      providerControls: params.config.providerControls,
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
      if (hostProviders.disabledProviders.has(r.sourceId)) return false;
      if (params.config.providerControls[r.sourceId]?.paused) return false;
      const billing = resolveEffectiveBillingMode({
        providerId: r.sourceId,
        controlBillingMode: params.config.providerControls[r.sourceId]?.billingMode,
        meta: metaMap.get(r.sourceId) ?? null,
        reportBillingHint: r.billingHint ?? null,
      });
      if (billing === "metered") return false;
      if (params.config.policy.excludeFreePlans && isProtectedPaidCreditsReport(r)) return false;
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
      policy: params.config.policy.codexFast,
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

  return {
    generatedAt: new Date(nowMs).toISOString(),
    usageFetchedAt: params.usageCache.getLastFetchedAtIso(),
    routes,
    usage: reports,
    providers: hostProviders.catalog,
    providerProfiles: providerMeta.map((m) => ({
      ...m,
      isolatedHomePath: redactHostHomePrefix(m.isolatedHomePath),
    })),
    cooldowns,
    recentDecisions,
    codexFast,
    codexFastByProvider,
  };
}
