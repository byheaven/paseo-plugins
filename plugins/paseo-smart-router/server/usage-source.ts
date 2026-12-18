import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import {
  toneFromUsedPct,
  type UsageDetail,
  type UsageReport,
  type UsageSourceRegistration,
  type UsageWindow,
} from "@getpaseo/plugin/server/usage";
import { z } from "zod";
import {
  buildProviderMetaMap,
  isCodexFamily,
  isFamilyDisabled,
  resolveProviderBaseFamily,
  type ProviderRuntimeMeta,
} from "../shared/provider-family";
import {
  evaluateCodexFastDecision,
  resolveProviderBillingMode,
  resolveSmartRoute,
} from "../shared/routing-engine";
import { SMART_ROUTER_PROVIDER_ID, type SmartRouterConfig } from "../shared/settings";
import { hasConflictingUsageReports, isProtectedPaidCreditsReport } from "../shared/usage-types";
import type { ClusterHealthCollector } from "./cluster-health";
import type { CooldownStore } from "./cooldown-store";
import type { SmartRouterUsageCache } from "./usage-cache";

type Paseo = PluginHandlerContext["paseo"];

const summaryInputSchema = z.object({
  kind: z.literal("host-summary"),
});

function shortProviderTag(
  sourceId: string,
  metaMap?: ReadonlyMap<string, ProviderRuntimeMeta>,
): string {
  if (sourceId === "better-paseo-antigravity" || sourceId === "antigravity") return "AGY";
  if (sourceId === "claude") return "Claude";
  if (sourceId === "codex") return "Codex";
  const label = metaMap?.get(sourceId)?.label?.trim();
  if (label && label !== sourceId) return label;
  return sourceId;
}

export function createSmartRouterUsageSource(params: {
  getConfig: () => SmartRouterConfig;
  usageCache: SmartRouterUsageCache;
  cooldownStore?: CooldownStore;
  clusterHealth?: ClusterHealthCollector;
  getPaseo?: () => Paseo | null;
}): UsageSourceRegistration {
  const { getConfig, usageCache, cooldownStore, clusterHealth, getPaseo } = params;

  const buildReport = async (): Promise<UsageReport> => {
    const config = getConfig();
    const nowMs = Date.now();
    // Read cached reports and host provider snapshots synchronously without blocking inside
    // discover/fetch so the daemon's usage collector never stalls or deadlocks on itself.
    const reports = usageCache.peekReports();
    if (usageCache.isStale()) {
      usageCache.scheduleBackgroundRefresh(200);
    }
    const hostProviders = usageCache.peekHostProviders();
    if (usageCache.isHostProvidersStale()) {
      usageCache.scheduleBackgroundHostProvidersRefresh();
    }
    const providerMeta = usageCache.peekProviderMeta();
    const prevFastOn = usageCache.peekCodexFastPrevState();
    const prevFastOnByProvider = usageCache.peekCodexFastPrevStateByProvider();
    const knownProtectedProviders = usageCache.peekKnownProtectedProviders();
    const knownCreditsProviders = usageCache.peekKnownCreditsProviders();
    const cooldowns = cooldownStore ? cooldownStore.peekActive(nowMs) : [];
    const metaMap = buildProviderMetaMap(providerMeta);
    const reportsBySource = new Map<string, typeof reports>();
    for (const r of reports) {
      const list = reportsBySource.get(r.sourceId) ?? [];
      list.push(r);
      reportsBySource.set(r.sourceId, list);
    }

    const referencedProviders = new Set<string>();
    for (const route of config.routes) {
      for (const cand of route.candidates) {
        if (cand.enabled !== false) referencedProviders.add(cand.provider);
      }
    }

    const disabledFamilies = config.cluster.disabledFamilies;
    const windows: UsageWindow[] = [];
    for (const report of reports) {
      if (hasConflictingUsageReports(reportsBySource.get(report.sourceId) ?? [])) continue;
      if (report.status !== "available") continue;
      if (hostProviders.disabledProviders.has(report.sourceId)) continue;
      if (isFamilyDisabled(resolveProviderBaseFamily(report.sourceId, metaMap), disabledFamilies)) {
        continue;
      }
      if (config.providerControls[report.sourceId]?.paused) continue;
      if (
        referencedProviders.size > 0 &&
        !referencedProviders.has(report.sourceId) &&
        !hostProviders.availableProviders.has(report.sourceId)
      ) {
        continue;
      }
      if (
        referencedProviders.size === 0 &&
        hostProviders.availableProviders.size > 0 &&
        !hostProviders.availableProviders.has(report.sourceId)
      ) {
        continue;
      }
      if (
        config.policy.excludeFreePlans &&
        isCodexFamily(report.sourceId, metaMap) &&
        (isProtectedPaidCreditsReport(report) || knownProtectedProviders.has(report.sourceId))
      ) {
        continue;
      }

      const tag = shortProviderTag(report.sourceId, metaMap);
      for (const w of report.windows) {
        const usedPct =
          typeof w.usedPct === "number" && Number.isFinite(w.usedPct)
            ? w.usedPct
            : typeof w.remainingPct === "number" && Number.isFinite(w.remainingPct)
              ? 100 - w.remainingPct
              : null;
        const remainingPct =
          typeof w.remainingPct === "number" && Number.isFinite(w.remainingPct)
            ? w.remainingPct
            : usedPct !== null
              ? 100 - usedPct
              : null;
        windows.push({
          id: `${report.sourceId}:${w.id}`,
          label: `${tag} · ${w.label}`,
          shortLabel: `${tag} ${w.id}`,
          // Keep summary=false so aggregated pools stay out of Paseo's compact summary bar
          // while remaining 100% present in list_profiles inline usage JSON.
          summary: false,
          usedPct,
          remainingPct,
          resetsAt: w.resetsAt,
          ...(typeof w.durationSeconds === "number" && w.durationSeconds > 0
            ? { durationSeconds: w.durationSeconds }
            : {}),
          tone: toneFromUsedPct(usedPct),
        });
      }
    }

    const details: UsageDetail[] = [];
    for (const route of config.routes) {
      const resolved = resolveSmartRoute({
        route,
        policy: config.policy,
        reports,
        availableProviders: hostProviders.snapshotLoaded
          ? hostProviders.availableProviders
          : hostProviders.availableProviders.size > 0
            ? hostProviders.availableProviders
            : null,
        disabledProviders: hostProviders.disabledProviders,
        disabledFamilies,
        providerControls: config.providerControls,
        providerMeta,
        providerMetaUnavailable: usageCache.peekProviderMetaUnavailable(),
        knownProtectedProviders,
        knownCreditsProviders,
        cooldowns,
        nowMs,
        codexFastPrevState: prevFastOn,
        codexFastPrevStateByProvider: prevFastOnByProvider,
      });
      if (resolved.ok) {
        const w = resolved.winner;
        const thinking = w.thinkingOptionId ? ` (${w.thinkingOptionId})` : "";
        const tier =
          w.codexFast && isCodexFamily(w.provider, metaMap)
            ? ` · ${w.codexFast.serviceTier}`
            : "";
        details.push({
          id: `route:${route.id}`,
          label: `Route · ${route.name}`,
          value: `${w.provider}/${w.model}${thinking}${tier} [${w.reason}]`,
          tone: resolved.warning ? "warning" : "ok",
        });
      } else {
        details.push({
          id: `route:${route.id}`,
          label: `Route · ${route.name}`,
          value: resolved.error,
          tone: "danger",
        });
      }
    }

    const codexCandidates = reports
      .filter((r) => {
        if (hasConflictingUsageReports(reportsBySource.get(r.sourceId) ?? [])) return false;
        if (r.status !== "available") return false;
        if (!isCodexFamily(r.sourceId, metaMap)) return false;
        if (isFamilyDisabled("codex", disabledFamilies)) return false;
        if (hostProviders.disabledProviders.has(r.sourceId)) return false;
        if (config.providerControls[r.sourceId]?.paused) return false;
        const billing = resolveProviderBillingMode({
          providerId: r.sourceId,
          controlBillingMode: config.providerControls[r.sourceId]?.billingMode,
          meta: metaMap.get(r.sourceId) ?? null,
          matchingReports: [r],
          knownProtectedProviders,
          knownCreditsProviders,
        });
        if (billing === "metered") return false;
        if (
          config.policy.excludeFreePlans &&
          (isProtectedPaidCreditsReport(r) || knownProtectedProviders.has(r.sourceId))
        ) {
          return false;
        }
        return true;
      })
      .sort((a, b) => (a.sourceId === "codex" ? -1 : b.sourceId === "codex" ? 1 : 0));

    const codexReport = codexCandidates[0];
    if (codexReport) {
      const providerPrevFast = Object.hasOwn(prevFastOnByProvider, codexReport.sourceId)
        ? prevFastOnByProvider[codexReport.sourceId]
        : codexReport.sourceId === "codex"
          ? prevFastOn
          : undefined;
      const fast = evaluateCodexFastDecision({
        policy: config.policy.codexFast,
        report: codexReport,
        nowMs,
        prevFastOn: providerPrevFast,
      });
      details.push({
        id: "codex-fast",
        label:
          codexReport.sourceId === "codex"
            ? "Codex Fast"
            : `Codex Fast (${shortProviderTag(codexReport.sourceId, metaMap)})`,
        value: `${fast.serviceTier} (${fast.summary})`,
        tone: fast.fastOn ? "ok" : "warning",
      });
    }

    if (clusterHealth) {
      const cluster = clusterHealth.peekClusterStatus();
      const clusterAgeMs = clusterHealth.peekClusterAgeMs(nowMs);
      const isClusterExpired = clusterAgeMs !== null && clusterAgeMs > 60_000;
      const paseo = getPaseo?.() ?? null;
      if (paseo && cooldownStore && clusterHealth.isClusterStale(nowMs)) {
        void clusterHealth
          .collectClusterStatus({
            paseo,
            config,
            usageCache,
            cooldownStore,
            refresh: false,
            nowMs,
          })
          .catch(() => {});
      }
      if (cluster && cluster.hosts.length > 0) {
        const staleTag = isClusterExpired ? " [stale]" : "";
        for (const h of cluster.hosts) {
          const cpu = typeof h.cpuBusyPct === "number" ? `CPU ${h.cpuBusyPct}%` : "CPU ?";
          const mem =
            typeof h.availableMemoryGiB === "number"
              ? `~${h.availableMemoryGiB.toFixed(1)}GiB free`
              : "mem ?";
          const agents =
            typeof h.runningAgents === "number"
              ? `${h.runningAgents}/${h.maxRunningAgents} agents`
              : "? agents";
          details.push({
            id: `cluster-host:${h.serverId}`,
            label: `Cluster · ${h.label}`,
            value: `${h.state} (${cpu}, ${mem}, ${agents})${h.busyProcessMatches.length > 0 ? ` [${h.busyProcessMatches.join(",")}]` : ""}${staleTag}`,
            tone: isClusterExpired
              ? "warning"
              : h.state === "ready"
                ? "ok"
                : h.state === "offline"
                  ? "danger"
                  : "warning",
          });
        }
        const heavyRec = cluster.recommendations.heavyNonClaude;
        if (heavyRec.recommendedServerId) {
          details.push({
            id: "cluster-heavy-rec",
            label: "Cluster · Heavy Offload",
            value: `${heavyRec.recommendedLabel ?? heavyRec.recommendedServerId} (${heavyRec.recommendedServerId}) — ${heavyRec.reason}${staleTag}`,
            tone: isClusterExpired || heavyRec.fallbackToSelf ? "warning" : "ok",
          });
        }
      }
    }

    return {
      status: "available",
      planLabel: `${config.routes.length} routes`,
      observedAt: usageCache.getLastFetchedAtIso() ?? new Date(nowMs).toISOString(),
      windows,
      details,
    };
  };

  return {
    id: SMART_ROUTER_PROVIDER_ID,
    label: "Smart Router",
    icon: "assets/provider-icon.svg",
    provider: SMART_ROUTER_PROVIDER_ID,
    providers: [SMART_ROUTER_PROVIDER_ID],
    input: summaryInputSchema,
    refresh: "automatic",
    cacheTtlMs: 30_000,
    async discover(scope) {
      // Return host-summary only for target/session discovery (`list_profiles`), keeping Paseo's
      // global sidebar Usage panel and `paseo usage ls` free of duplicate Smart Router rows.
      if (scope.kind !== "session" || scope.provider !== SMART_ROUTER_PROVIDER_ID) {
        return [];
      }
      const hasCached = usageCache.peekReports().length > 0;
      const report = hasCached ? await buildReport() : undefined;
      if (!hasCached) {
        usageCache.scheduleBackgroundRefresh(200);
      }
      return [
        {
          key: "host-summary",
          label: "Active Pools & Routes",
          harness: "Smart Router",
          provider: SMART_ROUTER_PROVIDER_ID,
          input: { kind: "host-summary" },
          ...(report ? { report } : {}),
        },
      ];
    },
    async fetch() {
      return buildReport();
    },
  };
}
