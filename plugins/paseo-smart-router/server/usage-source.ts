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
  resolveModelFamily,
  resolveProviderBaseFamily,
  type ModelFamily,
  type ProviderBaseFamily,
  type ProviderRuntimeMeta,
} from "../shared/provider-family";
import {
  compareSameFamilyHealthySlots,
  evaluateCodexFastDecision,
  evaluateSameFamilySlots,
  isReportObservedAtStale,
  partitionSameFamilyTargets,
  resolveVerifiedSameFamily,
  type SameFamilySlotEvaluation,
  type SlotAccountIdentity,
} from "../shared/routing-engine";
import {
  SMART_ROUTER_PROVIDER_ID,
  isAuthorizedExpiringFreeCredits,
  parseStrictIsoTzMs,
  type ProviderControlConfig,
  type SmartRouterConfig,
} from "../shared/settings";
import {
  getCodexCreditsRemaining,
  hasConflictingUsageReports,
  isProtectedPaidCreditsReport,
  isSparkQuotaWindow,
} from "../shared/usage-types";
import { poolOrder, poolTiming } from "../shared/pool-order";
import {
  isMajorOutageSeverity,
  providerStatusFamilyLabel,
} from "../shared/provider-status";
import { resolveHostRoute } from "./omp-auth";
import type { ClusterHealthCollector } from "./cluster-health";
import { isUltraReport } from "../shared/omp-quota";
import type { CooldownStore } from "./cooldown-store";
import type { ProviderStatusCollector } from "./provider-status";
import type { SmartRouterUsageCache } from "./usage-cache";

type Paseo = PluginHandlerContext["paseo"];

const summaryInputSchema = z.object({
  kind: z.literal("host-summary"),
});

const SENSITIVE_SUMMARY_RE =
  /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}|\S+@\S+\.\S+|(?:~|\/(?:Users|home|Volumes|private|tmp|var|opt|etc|Applications))\/[^\s,;:)"'<>]+|[A-Za-z]:\\[^\s,;:)"'<>]+/gi;

function sanitizeSummaryText(raw: string): string {
  return raw
    .replace(SENSITIVE_SUMMARY_RE, "")
    .replace(/\s{2,}/g, " ")
    .replace(/^[\s·\-–]+|[\s·\-–]+$/g, "");
}

function sanitizeSummaryId(raw: string): string {
  const cleaned = sanitizeSummaryText(raw);
  return cleaned || "slot";
}

function shortProviderTag(
  sourceId: string,
  metaMap?: ReadonlyMap<string, ProviderRuntimeMeta>,
): string {
  if (sourceId === "better-paseo-antigravity" || sourceId === "antigravity") return "AGY";
  if (sourceId === "claude") return "Claude";
  if (sourceId === "codex") return "Codex";
  const rawLabel = metaMap?.get(sourceId)?.label?.trim();
  const cleanLabel = rawLabel ? sanitizeSummaryText(rawLabel) : "";
  if (cleanLabel && cleanLabel !== sourceId) return cleanLabel;
  return sanitizeSummaryText(sourceId) || sourceId;
}

function formatCreditsCompact(credits: number): string {
  return `${Math.round(credits).toLocaleString("en-US")} credits`;
}

function formatPctBrief(value: number): string {
  return value > 0 && value < 10 && Math.abs(value - Math.round(value)) >= 0.05
    ? Number(value.toFixed(1)).toString()
    : String(Math.round(value));
}

function formatSlotQuotaBrief(
  ev: SameFamilySlotEvaluation,
  control: ProviderControlConfig | undefined,
  nowMs: number,
  accountKey: string | null,
  revokedCreditsProviders?: ReadonlySet<string> | null,
): string {
  const parts: string[] = [];
  if (ev.evaluation.weeklyRemainingPct !== null) {
    parts.push(`Weekly ${formatPctBrief(ev.evaluation.weeklyRemainingPct)}% rem`);
  }
  if (ev.evaluation.sessionRemainingPct !== null) {
    parts.push(`5h ${formatPctBrief(ev.evaluation.sessionRemainingPct)}% rem`);
  }
  if (typeof ev.evaluation.creditsRemaining === "number" && ev.evaluation.creditsRemaining > 0) {
    parts.push(formatCreditsCompact(ev.evaluation.creditsRemaining));
    if (control?.allowCreditsBurn === true) {
      parts.push(
        isAuthorizedExpiringFreeCredits(control, {
          nowMs,
          accountKey,
          providerId: ev.provider,
          revokedProviders: revokedCreditsProviders,
        })
          ? "burn ON (expiring free)"
          : "burn ON",
      );
    } else {
      parts.push("burn OFF");
    }
  }
  const timing = poolTiming(ev.evaluation, nowMs);
  if (timing) parts.push(timing);
  return parts.join(" · ");
}

const PREFERRED_NATIVE_FAMILIES: ReadonlyArray<{
  key: "openai" | "anthropic" | "google";
  label: string;
  baseFamily: ProviderBaseFamily;
  modelFamily: ModelFamily;
}> = [
  { key: "openai", label: "Preferred · OpenAI", baseFamily: "codex", modelFamily: "openai" },
  { key: "anthropic", label: "Preferred · Anthropic", baseFamily: "claude", modelFamily: "anthropic" },
  { key: "google", label: "Preferred · Google", baseFamily: "better-paseo-antigravity", modelFamily: "google" },
];

function resolveRepresentativeFamilyModel(params: {
  baseFamily: ProviderBaseFamily;
  modelFamily?: ModelFamily;
  slotIds?: ReadonlySet<string>;
  routes: SmartRouterConfig["routes"];
  metaMap: ReadonlyMap<string, ProviderRuntimeMeta>;
  providerMetaUnavailable: boolean;
  catalog: ReadonlyArray<{ id: string; models: ReadonlyArray<{ id: string }> }>;
}): string {
  const matchesTargetModelFamily = (providerId: string, modelId: string): boolean => {
    if (!params.modelFamily) return true;
    return resolveModelFamily(providerId, modelId, params.metaMap) === params.modelFamily;
  };
  for (const route of params.routes) {
    for (const cand of route.candidates) {
      if (cand.enabled === false || !cand.model?.trim()) continue;
      if (params.slotIds && !params.slotIds.has(cand.provider)) continue;
      const fam = resolveVerifiedSameFamily({
        providerId: cand.provider,
        metaMap: params.metaMap,
        providerMetaUnavailable: params.providerMetaUnavailable,
      });
      if (fam === params.baseFamily && matchesTargetModelFamily(cand.provider, cand.model.trim())) {
        return cand.model.trim();
      }
    }
  }
  for (const entry of params.catalog) {
    if (params.slotIds && !params.slotIds.has(entry.id)) continue;
    const fam = resolveVerifiedSameFamily({
      providerId: entry.id,
      metaMap: params.metaMap,
      providerMetaUnavailable: params.providerMetaUnavailable,
    });
    if (fam === params.baseFamily) {
      const matched = entry.models.find((m) => matchesTargetModelFamily(entry.id, m.id));
      if (matched) return matched.id;
    }
  }
  return "";
}

export function createSmartRouterUsageSource(params: {
  getConfig: () => SmartRouterConfig;
  isSettingsUsable?: () => boolean;
  usageCache: SmartRouterUsageCache;
  cooldownStore?: CooldownStore;
  clusterHealth?: ClusterHealthCollector;
  providerStatus?: ProviderStatusCollector;
  getPaseo?: () => Paseo | null;
  now?: () => number;
}): UsageSourceRegistration {
  const { getConfig, usageCache, cooldownStore, clusterHealth, providerStatus, getPaseo, now } = params;

  const buildReport = async (): Promise<UsageReport> => {
    const config = getConfig();
    const nowMs = now ? now() : Date.now();
    // Read atomic cached snapshot and host provider state synchronously without blocking inside
    // discover/fetch so the daemon's usage collector never stalls or deadlocks on itself.
    const { usageSnapshot, displayCredits } = usageCache.peekUsageForDisplay();
    const reports = usageSnapshot.reports;
    if (usageCache.isStale()) {
      usageCache.scheduleBackgroundRefresh(200);
    }
    const isUsageExpired = displayCredits.creditsBurnStale;
    const hostProviders = usageCache.peekHostProviders();
    if (usageCache.isHostProvidersStale()) {
      usageCache.scheduleBackgroundHostProvidersRefresh();
    }
    const providerMeta = usageCache.peekProviderMeta();
    const providerMetaUnavailable = usageCache.peekProviderMetaUnavailable();
    const prevFastOn = usageCache.peekCodexFastPrevState();
    const prevFastOnByProvider = usageCache.peekCodexFastPrevStateByProvider();
    const knownProtectedProviders = usageCache.peekKnownProtectedProviders();
    const knownCreditsProviders = usageCache.peekKnownCreditsProviders();
    const revokedCreditsProviders = usageCache.peekRevokedCreditsBurnProviders();
    const cooldowns = cooldownStore ? cooldownStore.peekActive(nowMs) : [];
    const metaMap = buildProviderMetaMap(providerMeta);
    const reportsBySource = new Map<string, typeof reports>();
    for (const r of reports) {
      const list = reportsBySource.get(r.sourceId) ?? [];
      list.push(r);
      reportsBySource.set(r.sourceId, list);
    }
    const needsLiveRecheck = (providerId: string): boolean =>
      !usageSnapshot.isFresh ||
      isReportObservedAtStale(reportsBySource.get(providerId)?.[0], nowMs, 60_000);

    const referencedProviders = new Set<string>();
    for (const route of config.routes) {
      for (const cand of route.candidates) {
        if (cand.enabled !== false) referencedProviders.add(cand.provider);
      }
    }

    const disabledFamilies = config.cluster.disabledFamilies;
    const windows: UsageWindow[] = [];
    const details: UsageDetail[] = [];

    if (isUsageExpired) {
      // Do not surface >5m expired windows, route winners, Preferred slots, or Codex Fast (P2 #17).
      details.push({
        id: "usage-freshness",
        label: "Usage Freshness",
        value: "stale (refreshing in background)",
        tone: "warning",
      });
    } else {
      for (const report of reports) {
        const peers = reportsBySource.get(report.sourceId) ?? [];
        if (hasConflictingUsageReports(peers.filter(r => isUltraReport(r) === isUltraReport(report)))) continue;
        if (report.status !== "available") continue;
        if (hostProviders.disabledProviders.has(report.sourceId)) continue;
        const meta = metaMap.get(report.sourceId) ?? null;
        if (meta && !meta.enabled) continue;
        if (isFamilyDisabled(resolveProviderBaseFamily(report.sourceId, metaMap), disabledFamilies)) {
          continue;
        }
        if (config.providerControls[report.sourceId]?.paused) continue;
        const isEnabledCustomSlot = Boolean(meta?.isCustomProfile && meta.enabled);
        if (
          !isEnabledCustomSlot &&
          referencedProviders.size > 0 &&
          !referencedProviders.has(report.sourceId) &&
          !hostProviders.availableProviders.has(report.sourceId)
        ) {
          continue;
        }
        if (
          !isEnabledCustomSlot &&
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
        const safeSourceId = sanitizeSummaryId(report.sourceId);
        for (const w of report.windows) {
          if (isSparkQuotaWindow(w)) continue;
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
          const cleanWindowId = report.sourceId === "omp" && !isUltraReport(report) && w.id === "monthly"
            ? "other-monthly" : sanitizeSummaryId(w.id);
          const cleanWindowLabel = sanitizeSummaryText(w.label) || cleanWindowId;
          windows.push({
            id: `${safeSourceId}:${cleanWindowId}`,
            label: `${tag} · ${cleanWindowLabel}`,
            shortLabel: `${tag} ${cleanWindowId}`,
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

        if (report.resetCredits && report.resetCredits.availableCount > 0) {
          const expIso = report.resetCredits.earliestExpiresAt;
          const expMs = expIso ? Date.parse(expIso) : Number.NaN;
          const hoursLeft = Number.isFinite(expMs) ? (expMs - nowMs) / 3_600_000 : null;
          const expSuffix =
            hoursLeft !== null && hoursLeft > 0
              ? ` (earliest expires in ${hoursLeft < 24 ? `${Math.max(1, Math.round(hoursLeft))}h` : `${(hoursLeft / 24).toFixed(1)}d`})`
              : "";
          details.push({
            id: `reset-credits:${safeSourceId}`,
            label: `${tag} · Reset Credits`,
            value: `${report.resetCredits.availableCount} available${expSuffix}`,
            tone: hoursLeft !== null && hoursLeft > 0 && hoursLeft <= 72 ? "warning" : "ok",
          });
        }
      }

      const availableProviders = hostProviders.snapshotLoaded
        ? hostProviders.availableProviders
        : hostProviders.availableProviders.size > 0
          ? hostProviders.availableProviders
          : null;

      const declaredAtMs = parseStrictIsoTzMs(config.policy.codexFast.earlyResetDeclaredAt);
      const reboundedByProvider = usageCache.peekReboundedProvidersAfter(declaredAtMs);
      const freshProviderStatuses = providerStatus?.peekFreshStatuses(nowMs) ?? {};

      for (const route of config.routes) {
        const resolved = resolveHostRoute({
          catalog: hostProviders.catalog,
          route,
          policy: config.policy,
          reports,
          availableProviders,
          disabledProviders: hostProviders.disabledProviders,
          disabledFamilies,
          providerControls: config.providerControls,
          providerMeta,
          providerMetaUnavailable,
          knownProtectedProviders,
          knownCreditsProviders,
          revokedCreditsProviders,
          cooldowns,
          providerStatuses: freshProviderStatuses,
          nowMs,
          codexFastPrevState: prevFastOn,
          codexFastPrevStateByProvider: prevFastOnByProvider,
          reboundedAfterDeclaredAtByProvider: reboundedByProvider,
          ...displayCredits,
        });
        const cleanRouteName = sanitizeSummaryText(route.name) || sanitizeSummaryId(route.id);
        if (resolved.ok) {
          const w = resolved.winner;
          const thinking = w.thinkingOptionId ? ` (${w.thinkingOptionId})` : "";
          const tier =
            w.codexFast && isCodexFamily(w.provider, metaMap)
              ? ` · ${w.codexFast.serviceTier}`
              : "";
          details.push({
            id: `route:${sanitizeSummaryId(route.id)}`,
            label: `Route · ${cleanRouteName}`,
            value: sanitizeSummaryText(`${w.provider}/${w.model}${thinking}${tier} [${w.reason}] · ${w.reasonSummary}`),
            tone: resolved.warning ? "warning" : "ok",
          });
        } else {
          details.push({
            id: `route:${sanitizeSummaryId(route.id)}`,
            label: `Route · ${cleanRouteName}`,
            value: sanitizeSummaryText(resolved.error) || "unavailable",
            tone: "danger",
          });
        }
      }

      // Collect all verified non-metered candidate slots per active native family and evaluate them
      // through the exact same pure helpers used by direct same-family auto-reroute (P2 #16).
      const slotIdsByFamily = new Map<ProviderBaseFamily, Set<string>>();
      const addCandidateSlot = (id: string) => {
        const fam = resolveVerifiedSameFamily({
          providerId: id,
          metaMap,
          providerMetaUnavailable,
        });
        if (!fam) return;
        if (isFamilyDisabled(fam, disabledFamilies)) return;
        if (hostProviders.disabledProviders.has(id)) return;
        const meta = metaMap.get(id) ?? null;
        if (meta && !meta.enabled) return;
        if (meta?.hasApiKeyEnv || meta?.billingMode === "metered") return;
        let set = slotIdsByFamily.get(fam);
        if (!set) {
          set = new Set<string>();
          slotIdsByFamily.set(fam, set);
        }
        set.add(id);
      };
      for (const meta of providerMeta) {
        if (meta.enabled) addCandidateSlot(meta.id);
      }
      for (const r of reports) {
        if (r.status === "available") addCandidateSlot(r.sourceId);
      }
      for (const id of hostProviders.availableProviders) {
        addCandidateSlot(id);
      }

      const supportedModelsByProvider = new Map<string, ReadonlySet<string>>();
      for (const entry of hostProviders.catalog) {
        if (entry.models.length > 0) {
          supportedModelsByProvider.set(
            entry.id,
            new Set(entry.models.map((m) => m.id)),
          );
        }
      }
      const getSlotAccountIdentity = (providerId: string): SlotAccountIdentity | null => {
        const accountId =
          usageSnapshot.slotAccountIds.get(providerId) ??
          usageCache.getSlotResolvedAccountId(providerId) ??
          null;
        const accountLabel =
          reportsBySource.get(providerId)?.[0]?.accountLabel ??
          metaMap.get(providerId)?.accountLabel ??
          null;
        if (!accountId && !accountLabel) return null;
        return { accountId, accountLabel };
      };

      let preferredCodex: SameFamilySlotEvaluation | undefined;
      const emittedPoolDetailIds = new Set<string>();
      const pushPoolDetail = (
        ev: SameFamilySlotEvaluation,
        detailId: string,
        labelSuffix = "",
      ) => {
        if (emittedPoolDetailIds.has(detailId)) return;
        emittedPoolDetailIds.add(detailId);
        const ctrl = config.providerControls[ev.provider];
        const acctKey = usageCache.getStableAccountKey(ev.provider);
        const brief = formatSlotQuotaBrief(ev, ctrl, nowMs, acctKey, revokedCreditsProviders);
        const statusText = ev.evaluation.usingCreditsBurn
          ? needsLiveRecheck(ev.provider)
            ? "burning credits · refreshing"
            : "burning credits"
          : ev.evaluation.status === "healthy"
            ? "healthy"
            : ev.evaluation.status;
        const rep = reportsBySource.get(ev.provider)?.[0];
        const cleanPlan = rep?.planLabel ? sanitizeSummaryText(rep.planLabel) : "";
        const planPrefix = cleanPlan ? `${cleanPlan} · ` : "";
        details.push({
          id: detailId,
          label: `Pool · ${shortProviderTag(ev.provider, metaMap)}${labelSuffix}`,
          value: sanitizeSummaryText(`${planPrefix}${statusText}${brief ? ` (${brief})` : ""}`),
          tone:
            ev.evaluation.status === "healthy"
              ? ev.evaluation.usingCreditsBurn
                ? "warning"
                : "ok"
              : "danger",
        });
      };

      const pushPreferred = (
        family: (typeof PREFERRED_NATIVE_FAMILIES)[number],
        ranked: SameFamilySlotEvaluation[],
      ) => {
        const best = ranked[0]!;
        const brief = formatSlotQuotaBrief(
          best,
          config.providerControls[best.provider],
          nowMs,
          usageCache.getStableAccountKey(best.provider),
          revokedCreditsProviders,
        );
        const mode = best.evaluation.usingCreditsBurn
          ? needsLiveRecheck(best.provider) ? "burning credits · refreshing" : "burning credits"
          : "healthy";
        const model = best.evaluation.candidate.model;
        const purpose = family.key === "anthropic" ? "review" : "route";
        const reason = ranked[1]
          ? poolOrder(best.evaluation, ranked[1].evaluation, purpose).reason
          : "only eligible pool";
        const notes = [mode, reason, brief, model && `model ${model}`].filter(Boolean);
        details.push({
          id: `preferred-native:${family.key}`,
          label: family.label,
          value: sanitizeSummaryText(`${best.provider} (${notes.join(" · ")})`),
          tone: best.evaluation.usingCreditsBurn ? "warning" : "ok",
        });
      };

      const evaluateFamilyTrack = (
        baseFamily: ProviderBaseFamily,
        slotIds: readonly string[],
        familyModel: string,
      ) => {
        const evaluated = evaluateSameFamilySlots({
          baseFamily,
          slotIds,
          model: familyModel,
          routes: config.routes,
          policy: config.policy,
          reports,
          availableProviders,
          disabledProviders: hostProviders.disabledProviders,
          disabledFamilies,
          providerControls: config.providerControls,
          providerMeta,
          providerMetaUnavailable,
          knownProtectedProviders,
          knownCreditsProviders,
          revokedCreditsProviders,
          cooldowns,
          nowMs,
          enforceFreeBan: true,
          reboundedAfterDeclaredAtByProvider: reboundedByProvider,
          ...displayCredits,
        });
        const visibleSlots = evaluated.filter(
          (ev) =>
            !ev.evaluation.isMetered &&
            ev.evaluation.status !== "protected_free_plan" &&
            ev.evaluation.status !== "disabled_on_host" &&
            ev.evaluation.status !== "unavailable_on_host",
        );
        const requireModelProof = hostProviders.snapshotLoaded && Boolean(familyModel);
        const { eligible: healthySorted, excludedReasons } = partitionSameFamilyTargets({
          evaluated,
          baseFamily,
          reports,
          metaMap,
          providerMetaUnavailable,
          cooldowns,
          nowMs,
          requestedModel: familyModel || null,
          supportedModelsByProvider: hostProviders.snapshotLoaded
            ? supportedModelsByProvider
            : null,
          requireModelCompatibility: requireModelProof,
          getSlotAccountIdentity,
          reportsExpired: isUsageExpired,
          ...displayCredits,
        });
        return { evaluated, visibleSlots, healthySorted, excludedReasons, familyModel };
      };

      for (const famSpec of PREFERRED_NATIVE_FAMILIES) {
        if (famSpec.key === "anthropic") {
          const claudeSlots = !isFamilyDisabled("claude", disabledFamilies)
            ? Array.from(slotIdsByFamily.get("claude") ?? [])
            : [];
          const agySlotsAll = !isFamilyDisabled("better-paseo-antigravity", disabledFamilies)
            ? Array.from(slotIdsByFamily.get("better-paseo-antigravity") ?? [])
            : [];
          const agyAnthropicModel =
            agySlotsAll.length > 0
              ? resolveRepresentativeFamilyModel({
                  baseFamily: "better-paseo-antigravity",
                  modelFamily: "anthropic",
                  slotIds: new Set(agySlotsAll),
                  routes: config.routes,
                  metaMap,
                  providerMetaUnavailable,
                  catalog: hostProviders.catalog,
                })
              : "";
          const agyAnthropicSlots = agyAnthropicModel
            ? agySlotsAll.filter((slotId) => {
                if (hostProviders.snapshotLoaded) {
                  const supported = supportedModelsByProvider.get(slotId);
                  return Boolean(supported?.has(agyAnthropicModel));
                }
                return config.routes.some((route) =>
                  route.candidates.some(
                    (c) =>
                      c.enabled !== false &&
                      c.provider === slotId &&
                      resolveModelFamily(slotId, c.model, metaMap) === "anthropic",
                  ),
                );
              })
            : [];

          if (claudeSlots.length === 0 && agyAnthropicSlots.length === 0) continue;

          const claudeModel =
            claudeSlots.length > 0
              ? resolveRepresentativeFamilyModel({
                  baseFamily: "claude",
                  modelFamily: "anthropic",
                  slotIds: new Set(claudeSlots),
                  routes: config.routes,
                  metaMap,
                  providerMetaUnavailable,
                  catalog: hostProviders.catalog,
                })
              : "";

          const claudeTrack =
            claudeSlots.length > 0
              ? evaluateFamilyTrack("claude", claudeSlots, claudeModel)
              : null;
          const agyTrack =
            agyAnthropicSlots.length > 0
              ? evaluateFamilyTrack(
                  "better-paseo-antigravity",
                  agyAnthropicSlots,
                  agyAnthropicModel,
                )
              : null;

          const combinedVisibleCount =
            (claudeTrack?.visibleSlots.length ?? 0) + (agyTrack?.visibleSlots.length ?? 0);
          const showPoolDetails =
            combinedVisibleCount > 1 ||
            Boolean(
              claudeTrack?.visibleSlots.some(
                (ev) =>
                  typeof ev.evaluation.creditsRemaining === "number" &&
                  ev.evaluation.creditsRemaining > 0,
              ),
            );
          if (showPoolDetails) {
            for (const ev of claudeTrack?.visibleSlots ?? []) {
              pushPoolDetail(ev, `pool:${sanitizeSummaryId(ev.provider)}`);
            }
            for (const ev of agyTrack?.visibleSlots ?? []) {
              pushPoolDetail(ev, `pool:${sanitizeSummaryId(ev.provider)}:3p`, " (3p)");
            }
          }

          const ranked = [
            ...(claudeTrack?.healthySorted ?? []),
            ...(agyTrack?.healthySorted ?? []),
          ].sort((a, b) =>
            poolOrder(a.evaluation, b.evaluation, "review").order || compareSameFamilyHealthySlots(a, b));

          if (ranked.length) {
            pushPreferred(famSpec, ranked);
          } else if (combinedVisibleCount > 0) {
            const parts: string[] = [];
            for (const ev of claudeTrack?.visibleSlots ?? []) {
              const excl = claudeTrack!.excludedReasons.get(ev.provider);
              const reasonText =
                excl && excl !== "not_healthy" ? excl : ev.evaluation.status;
              parts.push(`${sanitizeSummaryId(ev.provider)}: ${reasonText}`);
            }
            for (const ev of agyTrack?.visibleSlots ?? []) {
              const excl = agyTrack!.excludedReasons.get(ev.provider);
              const reasonText =
                excl && excl !== "not_healthy" ? excl : ev.evaluation.status;
              parts.push(`${sanitizeSummaryId(ev.provider)} (3p): ${reasonText}`);
            }
            details.push({
              id: `preferred-native:${famSpec.key}`,
              label: famSpec.label,
              value: `none healthy (${parts.join(", ")})`,
              tone: "danger",
            });
          }
          continue;
        }

        if (isFamilyDisabled(famSpec.baseFamily, disabledFamilies)) continue;
        const slotSet = slotIdsByFamily.get(famSpec.baseFamily);
        if (!slotSet || slotSet.size === 0) continue;
        const familyModel = resolveRepresentativeFamilyModel({
          baseFamily: famSpec.baseFamily,
          modelFamily: famSpec.modelFamily,
          slotIds: slotSet,
          routes: config.routes,
          metaMap,
          providerMetaUnavailable,
          catalog: hostProviders.catalog,
        });
        const { visibleSlots, healthySorted, excludedReasons } = evaluateFamilyTrack(
          famSpec.baseFamily,
          Array.from(slotSet),
          familyModel,
        );

        const showPoolDetails =
          visibleSlots.length > 1 ||
          visibleSlots.some(
            (ev) =>
              typeof ev.evaluation.creditsRemaining === "number" &&
              ev.evaluation.creditsRemaining > 0,
          );
        if (showPoolDetails) {
          for (const ev of visibleSlots) {
            pushPoolDetail(ev, `pool:${sanitizeSummaryId(ev.provider)}`);
          }
        }

        const best = healthySorted[0];
        if (best) {
          if (famSpec.baseFamily === "codex") {
            preferredCodex = best;
          }
          pushPreferred(famSpec, healthySorted);
        } else if (visibleSlots.length > 0) {
          const summary = visibleSlots
            .map((ev) => {
              const excl = excludedReasons.get(ev.provider);
              const reasonText =
                excl && excl !== "not_healthy" ? excl : ev.evaluation.status;
              return `${sanitizeSummaryId(ev.provider)}: ${reasonText}`;
            })
            .join(", ");
          details.push({
            id: `preferred-native:${famSpec.key}`,
            label: famSpec.label,
            value: `none healthy (${summary})`,
            tone: "danger",
          });
        }
      }

      // Compute Codex Fast strictly from the verified preferred healthy Codex slot (P2 #17).
      const codexList = preferredCodex
        ? (reportsBySource.get(preferredCodex.provider) ?? [])
        : [];
      const codexReport =
        preferredCodex &&
        !hasConflictingUsageReports(codexList) &&
        codexList[0]?.status === "available"
          ? codexList[0]
          : undefined;
      if (codexReport) {
        const providerPrevFast = Object.hasOwn(prevFastOnByProvider, codexReport.sourceId)
          ? prevFastOnByProvider[codexReport.sourceId]
          : codexReport.sourceId === "codex"
            ? prevFastOn
            : undefined;
        const fast = evaluateCodexFastDecision({
          policy: config.policy.codexFast,
          routingPolicy: config.policy,
          report: codexReport,
          usingCreditsBurn: preferredCodex?.evaluation.usingCreditsBurn === true,
          sessionKind: "foreground",
          reboundedAfterDeclaredAt: reboundedByProvider.get(codexReport.sourceId) === true,
          nowMs,
          prevFastOn: providerPrevFast,
        });
        const credits = getCodexCreditsRemaining(codexReport);
        const creditsNote =
          credits !== null && credits > 0 ? ` · ${formatCreditsCompact(credits)}` : "";
        details.push({
          id: "codex-fast",
          label:
            codexReport.sourceId === "codex"
              ? "Codex Fast"
              : `Codex Fast (${shortProviderTag(codexReport.sourceId, metaMap)})`,
          value: sanitizeSummaryText(`${fast.serviceTier} (${fast.summary}${creditsNote})`),
          tone: fast.fastOn ? "ok" : "warning",
        });
      }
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
              ? `${h.runningAgents} agents`
              : "? agents";
          const safeHostLabel = sanitizeSummaryText(h.label) || sanitizeSummaryId(h.serverId);
          const safeMatches = h.busyProcessMatches
            .map((m) => sanitizeSummaryText(m))
            .filter(Boolean);
          const safeBusyLocks = (h.resourceLocks ?? [])
            .filter((lock) => lock.state === "busy")
            .map((lock) => sanitizeSummaryText(lock.name))
            .filter(Boolean);
          const lockTag = safeBusyLocks.length > 0 ? ` [locks:${safeBusyLocks.join(",")}]` : "";
          details.push({
            id: `cluster-host:${sanitizeSummaryId(h.serverId)}`,
            label: `Cluster · ${safeHostLabel}`,
            value: sanitizeSummaryText(
              `${h.state} (${cpu}, ${mem}, ${agents}, worktree ${h.worktree?.status ?? "?"})${safeMatches.length > 0 ? ` [${safeMatches.join(",")}]` : ""}${lockTag}${staleTag}`,
            ),
            tone: isClusterExpired
              ? "warning"
              : h.state === "ready"
                ? "ok"
                : h.state === "offline"
                  ? "danger"
                  : "warning",
          });
          if (!h.isSelf && h.online && h.state === "ready" && h.readySubscriptionPools && h.readySubscriptionPools.length > 0) {
            const peerPoolSummary = h.readySubscriptionPools
              .map((pool) => {
                const remParts: string[] = [];
                if (pool.weeklyRemainingPct !== null) {
                  remParts.push(`Weekly ${formatPctBrief(pool.weeklyRemainingPct)}% rem`);
                }
                if (pool.sessionRemainingPct !== null) {
                  remParts.push(`5h ${formatPctBrief(pool.sessionRemainingPct)}% rem`);
                }
                const remText = remParts.length > 0 ? ` (${remParts.join(" · ")})` : "";
                return `${sanitizeSummaryId(pool.provider)}${remText}`;
              })
              .join(", ");
            if (peerPoolSummary) {
              details.push({
                id: `cluster-peer-pools:${sanitizeSummaryId(h.serverId)}`,
                label: `Peer · ${safeHostLabel}`,
                value: sanitizeSummaryText(`${peerPoolSummary}${staleTag}`),
                tone: isClusterExpired ? "warning" : "ok",
              });
            }
          }
        }
        const heavyRec = cluster.recommendations.heavyNonClaude;
        if (heavyRec.recommendedServerId) {
          const safeRecLabel =
            sanitizeSummaryText(heavyRec.recommendedLabel ?? "") ||
            sanitizeSummaryId(heavyRec.recommendedServerId);
          details.push({
            id: "cluster-heavy-rec",
            label: "Cluster · Heavy Offload",
            value: sanitizeSummaryText(
              `${safeRecLabel} (${sanitizeSummaryId(heavyRec.recommendedServerId)}) — ${heavyRec.reason}${staleTag}`,
            ),
            tone: isClusterExpired || heavyRec.fallbackToSelf ? "warning" : "ok",
          });
        }
      }
    }

    const activeServiceStatuses = providerStatus?.peekFreshStatuses(nowMs) ?? {};
    for (const fam of ["codex", "claude", "google"] as const) {
      const svc = activeServiceStatuses[fam];
      if (!svc || svc.severity === "operational") continue;
      const comps = svc.affectedComponents.length > 0 ? ` (${svc.affectedComponents.join(", ")})` : "";
      const summaryPart = svc.summary ? ` — ${sanitizeSummaryText(svc.summary)}` : "";
      details.push({
        id: `provider-status:${fam}`,
        label: `Status · ${providerStatusFamilyLabel(fam)}`,
        value: sanitizeSummaryText(`${svc.severity}${comps}${summaryPart}`),
        tone: isMajorOutageSeverity(svc.severity) ? "danger" : "warning",
      });
    }

    const lastFetchedAtIso =
      usageSnapshot.fetchedAtMs > 0 ? new Date(usageSnapshot.fetchedAtMs).toISOString() : null;
    return {
      status: "available",
      planLabel: `${config.routes.length} routes`,
      ...(lastFetchedAtIso ? { observedAt: lastFetchedAtIso } : {}),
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
    cacheTtlMs: 10_000,
    async discover(scope) {
      // Return host-summary only for target/session discovery (`list_profiles`), keeping Paseo's
      // global sidebar Usage panel and `paseo usage ls` free of duplicate Smart Router rows.
      if (scope.kind !== "session" || scope.provider !== SMART_ROUTER_PROVIDER_ID || params.isSettingsUsable?.() === false) {
        return [];
      }
      void usageCache.scheduleAntigravityRefresh(getPaseo?.());
      // After a failed refresh the last account can disappear while the summary
      // still needs to expose its stale status. Keep initial discovery lazy.
      const hasCached = usageCache.peekReports().length > 0 || usageCache.getReportsRevision() > 0;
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
      if (params.isSettingsUsable?.() === false) {
        return { status: "unavailable", problem: { kind: "no_quota", detail: "Smart Router settings are not ready." } };
      }
      void usageCache.scheduleAntigravityRefresh(getPaseo?.());
      return buildReport();
    },
  };
}
