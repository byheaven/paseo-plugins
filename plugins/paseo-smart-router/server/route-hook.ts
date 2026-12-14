import type { PluginHandlerContext, PluginHookPayload, PluginHookResult } from "@getpaseo/plugin/server";
import type { JsonValue } from "@getpaseo/protocol/agent-types";
import {
  SMART_ROUTER_ROUTE_METADATA_KEY,
  type RouteProvenance,
} from "../shared/route-metadata";
import { evaluateCodexFastDecision, resolveSmartRoute } from "../shared/routing-engine";
import type { RoutePreview, RouterPreviewOutput } from "../shared/rpc";
import {
  SMART_ROUTER_PROVIDER_ID,
  type SmartRouteConfig,
  type SmartRouterConfig,
} from "../shared/settings";
import { isProtectedPaidCreditsReport } from "../shared/usage-types";
import type { DecisionLogStore } from "./decision-log";
import type { SmartRouterUsageCache } from "./usage-cache";

type Paseo = PluginHandlerContext["paseo"];
type AgentCreatePayload = PluginHookPayload<"agent.create.before">;
type AgentCreateResult = PluginHookResult<"agent.create.before">;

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

export async function handleAgentCreateBefore(
  payload: AgentCreatePayload,
  context: {
    paseo: Paseo;
    getConfig: () => SmartRouterConfig;
    usageCache: SmartRouterUsageCache;
    decisionLog: DecisionLogStore;
    now?: () => number;
  },
): Promise<AgentCreateResult> {
  const { request } = payload;
  if (request.config.provider !== SMART_ROUTER_PROVIDER_ID) {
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

  const [reports, hostProviders, prevFastOn] = await Promise.all([
    context.usageCache.getUsageForCreateHook(context.paseo),
    context.usageCache.getHostProviders(context.paseo),
    context.usageCache.getCodexFastPrevState(),
  ]);

  const resolved = resolveSmartRoute({
    route,
    policy: config.policy,
    reports,
    availableProviders:
      hostProviders.availableProviders.size > 0 ? hostProviders.availableProviders : null,
    disabledProviders: hostProviders.disabledProviders,
    nowMs,
    codexFastPrevState: prevFastOn,
  });

  if (!resolved.ok) {
    throw new Error(resolved.error);
  }

  const { winner } = resolved;
  if (winner.codexFast && winner.provider === "codex" && config.policy.codexFast.enabled) {
    void context.usageCache.setCodexFastState(winner.codexFast.fastOn);
  }

  const decidedAt = new Date(nowMs).toISOString();
  const provenance: RouteProvenance = {
    routeId: route.id,
    routeName: route.name,
    decidedAt,
    provider: winner.provider,
    model: winner.model,
    modeId: winner.modeId,
    thinkingOptionId: winner.thinkingOptionId,
    serviceTier:
      typeof winner.providerOptions.service_tier === "string"
        ? winner.providerOptions.service_tier
        : null,
    codexFastReason: winner.codexFast?.reason ?? null,
    tier: winner.tier,
    reason: winner.reason,
    reasonSummary: winner.reasonSummary,
    quotaSummary: winner.quotaSummary,
    switches: [],
  };

  const nextConfig = { ...request.config };
  nextConfig.provider = winner.provider as typeof nextConfig.provider;
  nextConfig.model = winner.model;

  if (winner.modeId) {
    nextConfig.modeId = winner.modeId;
  } else if (nextConfig.modeId === "auto") {
    delete nextConfig.modeId;
  }

  if (winner.thinkingOptionId) {
    nextConfig.thinkingOptionId = winner.thinkingOptionId;
  } else {
    delete nextConfig.thinkingOptionId;
  }

  // Strip deprecated featureValues and set clean providerOptions from resolved winner.
  delete nextConfig.featureValues;
  if (Object.keys(winner.providerOptions).length > 0) {
    nextConfig.providerOptions = { ...winner.providerOptions };
  } else {
    delete nextConfig.providerOptions;
  }

  const nextMetadata: Record<string, JsonValue> = {
    ...(request.metadata ?? {}),
    [SMART_ROUTER_ROUTE_METADATA_KEY]: provenance as unknown as JsonValue,
  };

  void context.decisionLog.append({
    at: decidedAt,
    kind: "create",
    routeId: route.id,
    routeName: route.name,
    agentTitle: request.config.title ?? null,
    provider: winner.provider,
    model: winner.model,
    thinkingOptionId: winner.thinkingOptionId,
    serviceTier: provenance.serviceTier ?? null,
    tier: winner.tier,
    reason: winner.reason,
    reasonSummary: winner.reasonSummary,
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
  refreshUsage?: boolean;
  now?: () => number;
}): Promise<RouterPreviewOutput> {
  const nowMs = params.now ? params.now() : Date.now();
  const [reports, hostProviders, prevFastOn, recentDecisions] = await Promise.all([
    params.usageCache.refreshUsage(params.paseo, { forceRefresh: params.refreshUsage === true }),
    params.usageCache.getHostProviders(params.paseo),
    params.usageCache.getCodexFastPrevState(),
    params.decisionLog.list(30),
  ]);

  const availableSet =
    hostProviders.availableProviders.size > 0 ? hostProviders.availableProviders : null;

  const routes: RoutePreview[] = params.config.routes.map((route) => {
    const resolved = resolveSmartRoute({
      route,
      policy: params.config.policy,
      reports,
      availableProviders: availableSet,
      disabledProviders: hostProviders.disabledProviders,
      nowMs,
      codexFastPrevState: prevFastOn,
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

  const codexReport = reports.find((r) => r.sourceId === "codex");
  const codexEligible =
    codexReport &&
    codexReport.status === "available" &&
    !hostProviders.disabledProviders.has("codex") &&
    !(params.config.policy.excludeFreePlans && isProtectedPaidCreditsReport(codexReport));
  const codexFast = codexEligible
    ? (() => {
        const d = evaluateCodexFastDecision({
          policy: params.config.policy.codexFast,
          report: codexReport,
          nowMs,
          prevFastOn,
        });
        return {
          fastOn: d.fastOn,
          serviceTier: d.serviceTier,
          reason: d.reason,
          aheadPp: d.aheadPp,
          usedPct: d.usedPct,
          summary: d.summary,
        };
      })()
    : null;

  return {
    generatedAt: new Date(nowMs).toISOString(),
    usageFetchedAt: params.usageCache.getLastFetchedAtIso(),
    routes,
    usage: reports,
    providers: hostProviders.catalog,
    recentDecisions,
    codexFast,
  };
}
