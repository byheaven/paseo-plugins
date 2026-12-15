import {
  toneFromUsedPct,
  type UsageDetail,
  type UsageReport,
  type UsageSourceRegistration,
  type UsageWindow,
} from "@getpaseo/plugin/server/usage";
import { z } from "zod";
import { evaluateCodexFastDecision, resolveSmartRoute } from "../shared/routing-engine";
import { SMART_ROUTER_PROVIDER_ID, type SmartRouterConfig } from "../shared/settings";
import { isProtectedPaidCreditsReport } from "../shared/usage-types";
import type { SmartRouterUsageCache } from "./usage-cache";

const summaryInputSchema = z.object({
  kind: z.literal("host-summary"),
});

function shortProviderTag(sourceId: string): string {
  if (sourceId === "better-paseo-antigravity" || sourceId === "antigravity") return "AGY";
  if (sourceId === "claude") return "Claude";
  if (sourceId === "codex") return "Codex";
  return sourceId;
}

export function createSmartRouterUsageSource(params: {
  getConfig: () => SmartRouterConfig;
  usageCache: SmartRouterUsageCache;
}): UsageSourceRegistration {
  const { getConfig, usageCache } = params;

  const buildReport = async (): Promise<UsageReport> => {
    const config = getConfig();
    const nowMs = Date.now();
    // Read cached reports without spawning `paseo usage ls` synchronously inside discover/fetch
    // so the daemon's own usage collector never deadlocks on itself.
    const reports = usageCache.peekReports();
    if (usageCache.isStale()) {
      usageCache.scheduleBackgroundRefresh(200);
    }
    const [hostProviders, prevFastOn] = await Promise.all([
      usageCache.getHostProviders(null),
      usageCache.getCodexFastPrevState(),
    ]);

    const referencedProviders = new Set<string>();
    for (const route of config.routes) {
      for (const cand of route.candidates) {
        if (cand.enabled !== false) referencedProviders.add(cand.provider);
      }
    }

    const windows: UsageWindow[] = [];
    for (const report of reports) {
      if (report.status !== "available") continue;
      if (hostProviders.disabledProviders.has(report.sourceId)) continue;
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
        report.sourceId === "codex" &&
        isProtectedPaidCreditsReport(report)
      ) {
        continue;
      }

      const tag = shortProviderTag(report.sourceId);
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
        availableProviders:
          hostProviders.availableProviders.size > 0 ? hostProviders.availableProviders : null,
        disabledProviders: hostProviders.disabledProviders,
        nowMs,
        codexFastPrevState: prevFastOn,
      });
      if (resolved.ok) {
        const w = resolved.winner;
        const thinking = w.thinkingOptionId ? ` (${w.thinkingOptionId})` : "";
        const tier =
          w.codexFast && w.provider === "codex" ? ` · ${w.codexFast.serviceTier}` : "";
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

    const codexReport = reports.find((r) => r.sourceId === "codex");
    if (
      codexReport &&
      codexReport.status === "available" &&
      !hostProviders.disabledProviders.has("codex") &&
      !(config.policy.excludeFreePlans && isProtectedPaidCreditsReport(codexReport))
    ) {
      const fast = evaluateCodexFastDecision({
        policy: config.policy.codexFast,
        report: codexReport,
        nowMs,
        prevFastOn,
      });
      details.push({
        id: "codex-fast",
        label: "Codex Fast",
        value: `${fast.serviceTier} (${fast.summary})`,
        tone: fast.fastOn ? "ok" : "warning",
      });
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
