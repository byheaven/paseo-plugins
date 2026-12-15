import type { HostProviderCatalogEntry } from "./rpc";
import type { SmartRouteConfig } from "./settings";

export const SMART_ROUTER_AUTO_THINKING_ID = "auto";

export interface SmartRouterThinkingOption {
  id: string;
  label: string;
  description?: string;
  isDefault?: boolean;
}

const FULL_THINKING_RANK: readonly string[] = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
  "persistent",
];

const STANDARD_THINKING_TIERS = new Set<string>([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);

const DEFAULT_FALLBACK_TIERS: readonly string[] = ["low", "medium", "high", "xhigh", "max"];

const THINKING_LABEL_BY_ID: Readonly<Record<string, string>> = {
  off: "Off",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  // Paseo's formatThinkingOptionLabel localizes `xhigh` to "Extra High" natively.
  xhigh: "xhigh",
  max: "Max",
  ultra: "Ultra",
  persistent: "Persistent",
};

function thinkingRank(id: string): number {
  const index = FULL_THINKING_RANK.indexOf(id.toLowerCase());
  return index === -1 ? Number.POSITIVE_INFINITY : index;
}

const AUTO_THINKING_DISPLAY: Readonly<Record<string, string>> = {
  xhigh: "extra high",
};

export function formatAutoThinkingLabel(winnerThinkingOptionId: string | null | undefined): string {
  const tier = winnerThinkingOptionId?.trim().toLowerCase();
  if (!tier || tier === SMART_ROUTER_AUTO_THINKING_ID) {
    return "自动";
  }
  const display = AUTO_THINKING_DISPLAY[tier] ?? tier;
  return `自动 (${display})`;
}

export function lookupModelThinkingOptionIds(
  catalog: readonly HostProviderCatalogEntry[] | undefined,
  providerId: string,
  modelId: string,
): readonly string[] | null {
  const provider = catalog?.find((entry) => entry.id === providerId);
  if (!provider) return null;
  const model = provider.models.find((m) => m.id === modelId);
  if (model && Array.isArray(model.thinkingOptions)) {
    return model.thinkingOptions.map((t) => t.id);
  }
  if (provider.thinkingOptions.length > 0) {
    return provider.thinkingOptions.map((t) => t.id);
  }
  return null;
}

export function buildRouteThinkingOptions(input: {
  route: SmartRouteConfig;
  winnerThinkingOptionId: string | null | undefined;
  hostCatalog?: readonly HostProviderCatalogEntry[];
  availableProviders?: ReadonlySet<string> | null;
  disabledProviders?: ReadonlySet<string> | null;
}): {
  options: SmartRouterThinkingOption[];
  defaultOptionId: string;
} {
  const { route, winnerThinkingOptionId, hostCatalog, availableProviders, disabledProviders } =
    input;
  const discovered = new Set<string>();
  const configuredExplicit = new Set<string>();

  for (const candidate of route.candidates) {
    if (candidate.enabled === false) continue;
    if (disabledProviders?.has(candidate.provider)) continue;
    if (availableProviders && availableProviders.size > 0 && !availableProviders.has(candidate.provider)) {
      continue;
    }

    const configuredTier = candidate.thinkingOptionId?.trim();
    if (configuredTier && configuredTier !== SMART_ROUTER_AUTO_THINKING_ID) {
      configuredExplicit.add(configuredTier);
    }

    const supported = lookupModelThinkingOptionIds(hostCatalog, candidate.provider, candidate.model);
    if (supported) {
      for (const tier of supported) {
        if (STANDARD_THINKING_TIERS.has(tier)) {
          discovered.add(tier);
        }
      }
    }
  }

  const tierIds = new Set<string>(
    discovered.size > 0 ? discovered : DEFAULT_FALLBACK_TIERS,
  );
  for (const tier of configuredExplicit) {
    tierIds.add(tier);
  }

  const sortedTiers = Array.from(tierIds).sort((a, b) => {
    const rankDiff = thinkingRank(a) - thinkingRank(b);
    if (rankDiff !== 0) return rankDiff;
    return a.localeCompare(b);
  });

  const autoOption: SmartRouterThinkingOption = {
    id: SMART_ROUTER_AUTO_THINKING_ID,
    label: formatAutoThinkingLabel(winnerThinkingOptionId),
    description: "跟随发送时实际命中模型的默认思考等级",
    isDefault: true,
  };

  const explicitOptions: SmartRouterThinkingOption[] = sortedTiers.map((id) => ({
    id,
    label: THINKING_LABEL_BY_ID[id.toLowerCase()] ?? id,
  }));

  return {
    options: [autoOption, ...explicitOptions],
    defaultOptionId: SMART_ROUTER_AUTO_THINKING_ID,
  };
}

export interface ResolvedThinkingSelection {
  thinkingOptionId: string | undefined;
  clampedFrom: string | null;
  source: "auto" | "override" | "clamped" | "unsupported";
}

function clampToSupported(
  requested: string,
  supportedIds: readonly string[],
  fallbackId: string | undefined,
): string | undefined {
  const reqRank = thinkingRank(requested);
  if (!Number.isFinite(reqRank)) {
    if (fallbackId && supportedIds.includes(fallbackId)) return fallbackId;
    return supportedIds[0];
  }

  let bestId: string | undefined;
  let bestDist = Number.POSITIVE_INFINITY;
  let bestRank = Number.POSITIVE_INFINITY;

  for (const candidateId of supportedIds) {
    const candRank = thinkingRank(candidateId);
    if (!Number.isFinite(candRank)) continue;
    const dist = Math.abs(candRank - reqRank);
    // Prefer closer tier; on a tie, prefer the lower tier to avoid unexpected cost escalation.
    if (dist < bestDist || (dist === bestDist && candRank < bestRank)) {
      bestDist = dist;
      bestRank = candRank;
      bestId = candidateId;
    }
  }

  if (bestId) return bestId;
  if (fallbackId && supportedIds.includes(fallbackId)) return fallbackId;
  return supportedIds[0];
}

export function resolveEffectiveThinkingOption(input: {
  requestedThinkingOptionId: string | null | undefined;
  winnerDefaultThinkingOptionId: string | null | undefined;
  supportedThinkingOptionIds?: readonly string[] | null;
}): ResolvedThinkingSelection {
  const requested = input.requestedThinkingOptionId?.trim() || "";
  const winnerDefault = input.winnerDefaultThinkingOptionId?.trim() || undefined;
  const supported = input.supportedThinkingOptionIds;

  if (!requested || requested === SMART_ROUTER_AUTO_THINKING_ID) {
    if (!winnerDefault) {
      return { thinkingOptionId: undefined, clampedFrom: null, source: "auto" };
    }
    if (Array.isArray(supported)) {
      if (supported.length === 0) {
        return { thinkingOptionId: undefined, clampedFrom: null, source: "auto" };
      }
      if (!supported.includes(winnerDefault)) {
        return {
          thinkingOptionId: clampToSupported(winnerDefault, supported, undefined),
          clampedFrom: null,
          source: "auto",
        };
      }
    }
    return { thinkingOptionId: winnerDefault, clampedFrom: null, source: "auto" };
  }

  if (!Array.isArray(supported)) {
    return { thinkingOptionId: requested, clampedFrom: null, source: "override" };
  }
  if (supported.length === 0) {
    return { thinkingOptionId: undefined, clampedFrom: requested, source: "unsupported" };
  }
  if (supported.includes(requested)) {
    return { thinkingOptionId: requested, clampedFrom: null, source: "override" };
  }

  const clamped = clampToSupported(requested, supported, winnerDefault);
  return {
    thinkingOptionId: clamped,
    clampedFrom: requested,
    source: "clamped",
  };
}
