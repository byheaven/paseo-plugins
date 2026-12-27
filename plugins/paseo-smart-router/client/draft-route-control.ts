import { isMajorOutageSeverity } from "../shared/provider-status";
import {
  isDraftOverrideEligibleStatus,
  type DraftRouteOverride,
  type RouteReasonCode,
} from "../shared/route-metadata";
import type {
  CandidatePreview,
  HostProviderCatalogEntry,
  RoutePreview,
  RouterPreviewOutput,
} from "../shared/rpc";
import { SMART_ROUTER_PROVIDER_ID, type RouteTier } from "../shared/settings";
import {
  TIER_LABEL,
  candidateHealth,
  formatAgo,
  modelLabel,
  optionLabel,
  reasonLabel,
  shortProviderLabel,
} from "./format";

/** The JSON the draft carries under `SMART_ROUTER_DRAFT_OVERRIDE_METADATA_KEY`. */
export type DraftOverridePin = {
  routeId: string;
  candidateIndex: number;
  provider: string;
  model: string;
};

export type DraftRouteIntent =
  | { kind: "auto" }
  | { kind: "pin"; pin: DraftOverridePin }
  | { kind: "keep" }
  | { kind: "refresh" }
  | { kind: "settings" };

export interface DraftRouteChoice {
  value: string;
  label: string;
  description?: string;
  intent: DraftRouteIntent;
}

export type DraftRouteIcon = "GitBranch" | "Pin" | "TriangleAlert";
export type DraftRouteTone = "muted" | "accent" | "warning";

export interface DraftRouteControlView {
  /** Always one of `choices`' values, so the host control never falls back to its title. */
  value: string;
  icon: DraftRouteIcon;
  tone: DraftRouteTone;
  choices: DraftRouteChoice[];
}

export type PreviewStatus = "loading" | "error" | "ready";

const AUTO_VALUE = "auto";
const PINNED_VALUE = "pinned";
const REFRESH_VALUE = "refresh";
const SETTINGS_VALUE = "settings";

function candidateValue(index: number): string {
  return `candidate:${index}`;
}

function isOverrideEligible(
  candidate: Pick<CandidatePreview, "status" | "hasProtectedCredits">,
): boolean {
  return isDraftOverrideEligibleStatus(candidate.status, candidate.hasProtectedCredits === true);
}

const DEGRADED_REASONS: ReadonlySet<RouteReasonCode> = new Set([
  "secondary_fallback",
  "fallback_tier",
  "fail_open_exhausted",
  "usage_unavailable",
]);

const TIER_RANK: Record<RouteTier, number> = { primary: 0, secondary: 1, fallback: 2 };

/** The route the server will resolve for this draft's model, by the same lookup rules. */
export function findPreviewRoute(
  routes: readonly RoutePreview[],
  modelId: string | null | undefined,
): RoutePreview | null {
  if (routes.length === 0) return null;
  const trimmed = modelId?.trim() || "";
  if (!trimmed || trimmed === "default") return routes[0] ?? null;
  const wanted = trimmed.toLowerCase();
  return (
    routes.find((route) => route.routeId.toLowerCase() === wanted) ??
    routes.find((route) => route.routeName.toLowerCase() === wanted) ??
    null
  );
}

/** The candidate index the server will honor for `override`, or null when it falls back to automatic. */
function matchOverrideCandidate(
  override: DraftRouteOverride,
  candidates: readonly CandidatePreview[],
): number | null {
  const index = override.candidateIndex;
  if (typeof index === "number") {
    const byIndex = candidates[index];
    if (byIndex && byIndex.provider === override.provider && byIndex.model === override.model) {
      return isOverrideEligible(byIndex) ? index : null;
    }
  }
  const found = candidates.findIndex(
    (candidate) =>
      candidate.provider === override.provider &&
      candidate.model === override.model &&
      isOverrideEligible(candidate),
  );
  return found === -1 ? null : found;
}

function sameRoute(override: DraftRouteOverride, routeId: string): boolean {
  return override.routeId.toLowerCase() === routeId.toLowerCase();
}

/**
 * A pin left on a draft that has since moved off the router. Off the router the server never reads
 * it, so it would ride into the new agent's saved metadata. A pin for another route needs no
 * cleanup: the server ignores it and strips it at send. A null provider is a draft still loading.
 */
export function shouldDropDraftOverride(input: {
  context: "agent" | "draft" | "new-workspace";
  provider: string | null;
  override: DraftRouteOverride | null;
}): boolean {
  const { context, provider, override } = input;
  return context !== "agent" && override !== null && provider !== null && provider !== SMART_ROUTER_PROVIDER_ID;
}

function findWinnerCandidate(route: RoutePreview): CandidatePreview | null {
  const { winner } = route;
  if (!winner) return null;
  return (
    route.candidates.find(
      (candidate) =>
        candidate.provider === winner.provider &&
        candidate.model === winner.model &&
        candidate.tier === winner.tier,
    ) ?? null
  );
}

function knownQuota(candidate: CandidatePreview | null): string | null {
  const summary = candidate?.quotaSummary?.trim();
  return summary && summary !== "配额未知" ? summary : null;
}

/** Compact inline quota text so candidate rows fit cleanly on one line without mid-word clipping. */
function compactQuota(summary: string | null): string | null {
  if (!summary) return null;
  return summary
    .replace(/\s*\/\s*/g, "/")
    .replace(/周余\s*/g, "周")
    .replace(/\b5h\s*余\s*/g, "5h ")
    .replace(/(\d+(?:\.\d+)?)\s+天/g, "$1天")
    .replace(/(\d+(?:\.\d+)?)\s+小时/g, "$1h")
    .replace(/\s+·\s+/g, " · ");
}

function autoChoice(
  route: RoutePreview,
  providers: readonly HostProviderCatalogEntry[],
  hasActivePin: boolean,
): DraftRouteChoice {
  const { winner } = route;
  if (!route.ok || !winner) {
    return {
      value: AUTO_VALUE,
      label: hasActivePin ? "恢复自动（无可用模型）" : "自动 · 无可用模型",
      description: route.error ?? "这条路由此刻选不出可用模型，发送会失败",
      intent: { kind: "auto" },
    };
  }
  const winnerCandidate = findWinnerCandidate(route);
  const model = modelLabel(providers, winner.provider, winner.model);
  const weekly = winnerCandidate?.weeklyRemainingPct ?? null;
  const session = winnerCandidate?.sessionRemainingPct ?? null;
  const headroom =
    weekly !== null
      ? `周余 ${Math.round(weekly)}%`
      : session !== null
        ? `5h ${Math.round(session)}%`
        : null;

  if (hasActivePin) {
    return {
      value: AUTO_VALUE,
      label: `恢复自动（${model}）`,
      description: [reasonLabel(winner.reason), headroom].filter(Boolean).join(" · "),
      intent: { kind: "auto" },
    };
  }
  if (DEGRADED_REASONS.has(winner.reason)) {
    return {
      value: AUTO_VALUE,
      label: `自动 · ${reasonLabel(winner.reason)}`,
      description: [model, compactQuota(knownQuota(winnerCandidate))].filter(Boolean).join(" · "),
      intent: { kind: "auto" },
    };
  }
  return {
    value: AUTO_VALUE,
    label: headroom ? `自动 · ${headroom}` : "自动",
    description: `${model} · ${reasonLabel(winner.reason)}`,
    intent: { kind: "auto" },
  };
}

function candidateStatus(candidate: CandidatePreview): string | null {
  const quota = compactQuota(knownQuota(candidate));
  const svcTag = candidate.demotedByServiceOutage
    ? "官方故障避让"
    : candidate.serviceStatus && candidate.serviceStatus.severity !== "operational"
      ? isMajorOutageSeverity(candidate.serviceStatus.severity)
        ? "官方重大故障"
        : "官方降级"
      : null;
  if (candidate.status === "healthy") {
    return [svcTag, quota].filter(Boolean).join(" · ") || null;
  }
  const health = candidateHealth(candidate.status).label;
  const exhausted = candidate.status === "weekly_exhausted" || candidate.status === "session_exhausted";
  return exhausted && quota ? `${health} · ${quota}` : health;
}

interface ListedCandidate {
  index: number;
  candidate: CandidatePreview;
  label: string;
  showsProvider: boolean;
}

/** Model names, widened with the engine and then the thinking level only where two would read alike. */
function listCandidates(
  route: RoutePreview,
  providers: readonly HostProviderCatalogEntry[],
): ListedCandidate[] {
  const listed: ListedCandidate[] = route.candidates
    .map((candidate, index) => ({
      index,
      candidate,
      label: modelLabel(providers, candidate.provider, candidate.model),
      showsProvider: false,
    }))
    .filter((entry) => isOverrideEligible(entry.candidate))
    .sort(
      (a, b) => TIER_RANK[a.candidate.tier] - TIER_RANK[b.candidate.tier] || a.index - b.index,
    );

  const widen = (extra: (entry: ListedCandidate) => string | null, marksProvider: boolean) => {
    const counts = new Map<string, number>();
    for (const entry of listed) counts.set(entry.label, (counts.get(entry.label) ?? 0) + 1);
    for (const entry of listed) {
      if ((counts.get(entry.label) ?? 0) < 2) continue;
      const suffix = extra(entry);
      if (!suffix) continue;
      entry.label = `${entry.label} · ${suffix}`;
      if (marksProvider) entry.showsProvider = true;
    }
  };
  widen((entry) => shortProviderLabel(providers, entry.candidate.provider), true);
  widen((entry) => {
    const catalog = providers.find((item) => item.id === entry.candidate.provider);
    return (
      optionLabel(catalog?.thinkingOptions, entry.candidate.thinkingOptionId) ??
      optionLabel(catalog?.modes, entry.candidate.modeId) ??
      `#${entry.index + 1}`
    );
  }, false);
  return listed;
}

function refreshChoice(description: string): DraftRouteChoice {
  return { value: REFRESH_VALUE, label: "↻ 刷新实时配额", description, intent: { kind: "refresh" } };
}

function freshness(usageFetchedAt: string | null, nowMs: number): string {
  const ago = formatAgo(usageFetchedAt, nowMs);
  if (!ago) return "还没有读到配额";
  return ago === "刚刚" ? "刚刚更新" : `${ago}更新`;
}

const SETTINGS_CHOICE: DraftRouteChoice = {
  value: SETTINGS_VALUE,
  label: "打开路由设置",
  intent: { kind: "settings" },
};

function pendingView(
  status: Exclude<PreviewStatus, "ready">,
  override: DraftRouteOverride | null,
): DraftRouteControlView {
  const description = status === "error" ? "暂时读不到实时配额" : "正在读取实时配额…";
  const choices: DraftRouteChoice[] = [
    { value: AUTO_VALUE, label: "自动", description, intent: { kind: "auto" } },
  ];
  if (override) {
    choices.push({
      value: PINNED_VALUE,
      label: `改用 ${override.model}`,
      description,
      intent: { kind: "keep" },
    });
  }
  if (status === "error") {
    choices.push(refreshChoice("上次读取失败"));
  }
  return {
    value: override ? PINNED_VALUE : AUTO_VALUE,
    icon: override ? "Pin" : "GitBranch",
    tone: override ? "accent" : "muted",
    choices,
  };
}

/**
 * Everything the draft composer's route control shows: an automatic choice that names the live
 * winner and why, every candidate this draft may pin with its live quota and health, and the
 * current selection, which always reflects what the server will do at send.
 */
export function resolveDraftRouteControl(input: {
  status: PreviewStatus;
  preview: RouterPreviewOutput | null | undefined;
  modelId: string | null;
  override: DraftRouteOverride | null;
  nowMs: number;
}): DraftRouteControlView {
  const { status, preview, modelId, override, nowMs } = input;
  if (status === "error" && !preview) return pendingView("error", override);
  if (!preview) return pendingView("loading", override);

  const route = findPreviewRoute(preview.routes, modelId);
  if (!route) {
    return {
      value: AUTO_VALUE,
      icon: "TriangleAlert",
      tone: "warning",
      choices: [
        {
          value: AUTO_VALUE,
          label: preview.routes.length === 0 ? "未配置路由" : "找不到这条路由",
          description: "发送会失败，先在路由设置里配置",
          intent: { kind: "auto" },
        },
        SETTINGS_CHOICE,
      ],
    };
  }

  const { providers } = preview;
  const pinnedHere = override && sameRoute(override, route.routeId) ? override : null;
  const honoredIndex = pinnedHere ? matchOverrideCandidate(pinnedHere, route.candidates) : null;
  const auto = autoChoice(route, providers, honoredIndex !== null);

  const choices: DraftRouteChoice[] = [auto];
  if (pinnedHere && honoredIndex === null) {
    choices.push({
      value: PINNED_VALUE,
      label: `改用 ${modelLabel(providers, pinnedHere.provider, pinnedHere.model)}（已失效）`,
      description: "该候选当前不可用，发送时将回退为自动选择",
      intent: { kind: "keep" },
    });
  }
  const resetCreditsByProvider = new Map<string, number>();
  for (const rep of preview.usage) {
    if (rep.status === "available" && rep.resetCredits && rep.resetCredits.availableCount > 0) {
      resetCreditsByProvider.set(rep.sourceId, rep.resetCredits.availableCount);
    }
  }
  for (const entry of listCandidates(route, providers)) {
    const { candidate, index } = entry;
    const resetCreditCount = resetCreditsByProvider.get(candidate.provider) ?? 0;
    choices.push({
      value: candidateValue(index),
      label: `改用 ${entry.label}`,
      description: [
        TIER_LABEL[candidate.tier],
        candidateStatus(candidate),
        resetCreditCount > 0 ? `${resetCreditCount}张重置券` : null,
        entry.showsProvider ? null : shortProviderLabel(providers, candidate.provider),
      ]
        .filter(Boolean)
        .join(" · "),
      intent: {
        kind: "pin",
        pin: {
          routeId: route.routeId,
          candidateIndex: index,
          provider: candidate.provider,
          model: candidate.model,
        },
      },
    });
  }
  choices.push(refreshChoice(freshness(preview.usageFetchedAt, nowMs)));
  if (!route.ok) choices.push(SETTINGS_CHOICE);

  if (honoredIndex !== null) {
    return { value: candidateValue(honoredIndex), icon: "Pin", tone: "accent", choices };
  }
  if (pinnedHere) {
    return { value: PINNED_VALUE, icon: "TriangleAlert", tone: "warning", choices };
  }
  return {
    value: AUTO_VALUE,
    icon: route.ok ? "GitBranch" : "TriangleAlert",
    tone: route.ok ? "muted" : "warning",
    choices,
  };
}
