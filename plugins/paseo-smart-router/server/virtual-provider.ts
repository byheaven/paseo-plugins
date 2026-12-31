import { createHash } from "node:crypto";
import {
  PROVIDER_PROTOCOL_VERSION,
  negotiateProviderCapabilities,
  type ProviderCatalog,
  type ProviderConnection,
  type ProviderEvent,
  type ProviderInput,
  type ProviderModel,
  type ProviderRegistration,
} from "@getpaseo/plugin/server/provider";
import { SMART_ROUTER_DEFAULT_MODE_ID, SMART_ROUTER_MODES } from "../shared/mode-mapping";
import {
  isCodexFamily,
  type ProviderCooldownEntry,
  type ProviderRuntimeMeta,
} from "../shared/provider-family";
import { shortProviderName } from "../shared/route-metadata";
import type { HostProviderCatalogEntry } from "../shared/rpc";
import { SMART_ROUTER_PROVIDER_ID, parseStrictIsoTzMs, type SmartRouterConfig } from "../shared/settings";
import {
  SMART_ROUTER_AUTO_THINKING_ID,
  buildRouteThinkingOptions,
} from "../shared/thinking-mapping";
import type { NormalizedUsageReport } from "../shared/usage-types";
import type { ProviderServiceStatus, ProviderStatusFamily } from "../shared/provider-status";
import { resolveHostRoute } from "./omp-auth";
import type { CooldownStore } from "./cooldown-store";
import type { ProviderStatusCollector } from "./provider-status";
import type { HostProvidersState, SmartRouterUsageCache } from "./usage-cache";

const SUPPORTED_CAPABILITIES = ["prompt.message", "session.configure"] as const;

export interface SmartRouterCatalogInput {
  config: SmartRouterConfig;
  reports: readonly NormalizedUsageReport[];
  hostProviders: HostProvidersState;
  providerMeta?: readonly ProviderRuntimeMeta[];
  providerMetaUnavailable?: boolean;
  knownProtectedProviders?: ReadonlySet<string>;
  knownCreditsProviders?: ReadonlySet<string>;
  revokedCreditsProviders?: ReadonlySet<string>;
  cooldowns?: readonly ProviderCooldownEntry[];
  codexFastPrevState?: boolean;
  codexFastPrevStateByProvider?: Readonly<Record<string, boolean>>;
  reboundedAfterDeclaredAtByProvider?: ReadonlyMap<string, boolean> | null;
  providerStatuses?: Readonly<Partial<Record<ProviderStatusFamily, ProviderServiceStatus>>>;
  nowMs: number;
}

export function formatFallbackModelLabel(modelId: string): string {
  const stripped = modelId.replace(/^[^/]+\//, "").trim();
  if (!stripped) return modelId;
  if (/^gpt-/i.test(stripped)) {
    const parts = stripped.split("-");
    return parts
      .map((part, index) => {
        if (index === 0) return "GPT";
        if (/^[0-9]/.test(part)) return part;
        return part.charAt(0).toUpperCase() + part.slice(1);
      })
      .join("-");
  }
  const tokens = stripped.split("-");
  const formatted: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (
      /^[0-9]+$/.test(token) &&
      i > 0 &&
      /^[0-9]+$/.test(tokens[i - 1]!) &&
      tokens[0]?.toLowerCase() === "claude"
    ) {
      formatted[formatted.length - 1] = `${formatted[formatted.length - 1]}.${token}`;
      continue;
    }
    if (/^[0-9]/.test(token)) {
      formatted.push(token);
    } else if (/^(?:ai|pro|max|mini|nano)$/i.test(token)) {
      formatted.push(token.toUpperCase() === "AI" ? "AI" : token.charAt(0).toUpperCase() + token.slice(1));
    } else {
      formatted.push(token.charAt(0).toUpperCase() + token.slice(1));
    }
  }
  return formatted.join(" ");
}

function resolveDisplayModelLabel(
  catalog: readonly HostProviderCatalogEntry[],
  providerId: string,
  modelId: string,
): string {
  const entry = catalog.find((item) => item.id === providerId);
  const discovered = entry?.models.find((m) => m.id === modelId)?.label?.trim();
  if (discovered && discovered !== modelId) return discovered;
  return formatFallbackModelLabel(modelId);
}

function resolveDisplayProviderLabel(
  catalog: readonly HostProviderCatalogEntry[],
  providerId: string,
): string {
  return (
    shortProviderName(providerId) ??
    (catalog.find((item) => item.id === providerId)?.label?.trim() || providerId)
  );
}

interface RouteCatalogSnapshot {
  model: ProviderModel;
  signaturePart: Record<string, unknown>;
}

function buildRouteCatalogSnapshots(input: SmartRouterCatalogInput): RouteCatalogSnapshot[] {
  const {
    config,
    reports,
    hostProviders,
    providerMeta,
    providerMetaUnavailable,
    knownProtectedProviders,
    knownCreditsProviders,
    revokedCreditsProviders,
    cooldowns,
    codexFastPrevState,
    codexFastPrevStateByProvider,
    reboundedAfterDeclaredAtByProvider,
    providerStatuses,
    nowMs,
  } = input;
  const availableProviders = hostProviders.snapshotLoaded
    ? hostProviders.availableProviders
    : hostProviders.availableProviders.size > 0
      ? hostProviders.availableProviders
      : null;

  return config.routes.map((route) => {
    const resolved = resolveHostRoute({
      catalog: hostProviders.catalog,
      route,
      policy: config.policy,
      reports,
      availableProviders,
      disabledProviders: hostProviders.disabledProviders,
      disabledFamilies: config.cluster.disabledFamilies,
      providerControls: config.providerControls,
      providerMeta,
      providerMetaUnavailable,
      knownProtectedProviders,
      knownCreditsProviders,
      revokedCreditsProviders,
      cooldowns,
      nowMs,
      codexFastPrevState,
      codexFastPrevStateByProvider,
      reboundedAfterDeclaredAtByProvider,
      providerStatuses,
    });

    const winnerThinking = resolved.ok ? resolved.winner.thinkingOptionId : null;
    const thinking = buildRouteThinkingOptions({
      route,
      winnerThinkingOptionId: winnerThinking,
      hostCatalog: hostProviders.catalog,
      availableProviders,
      disabledProviders: hostProviders.disabledProviders,
    });

    if (resolved.ok) {
      const { winner } = resolved;
      const modelDisplay = resolveDisplayModelLabel(
        hostProviders.catalog,
        winner.provider,
        winner.model,
      );
      const providerDisplay = resolveDisplayProviderLabel(hostProviders.catalog, winner.provider);
      const serviceTier =
        typeof winner.providerOptions.service_tier === "string"
          ? winner.providerOptions.service_tier
          : null;
      const fastTag =
        isCodexFamily(winner.provider, providerMeta) && serviceTier
          ? serviceTier === config.policy.codexFast.fastValue
            ? "Fast"
            : "标准"
          : null;
      const descParts = [
        providerDisplay,
        winner.thinkingOptionId,
        fastTag,
        route.description || null,
      ].filter((part): part is string => Boolean(part && part.trim()));

      return {
        model: {
          id: route.id,
          label: `${route.name} · ${modelDisplay}`,
          description: descParts.join(" · "),
          thinkingOptions: thinking.options,
          defaultThinkingOptionId: thinking.defaultOptionId,
        },
        signaturePart: {
          id: route.id,
          name: route.name,
          description: route.description,
          strategy: route.strategy,
          winnerProvider: winner.provider,
          winnerModel: winner.model,
          winnerDisplay: modelDisplay,
          winnerThinking: winner.thinkingOptionId,
          serviceTier,
          thinkingOptions: thinking.options.map((t) => [t.id, t.label]),
        },
      };
    }

    const unavailableLabel =
      route.candidates.length === 0 ? `${route.name} · 未配置候选` : `${route.name} · 不可用`;
    return {
      model: {
        id: route.id,
        label: unavailableLabel,
        description: resolved.error,
        isSelectable: false,
        thinkingOptions: thinking.options,
        defaultThinkingOptionId: thinking.defaultOptionId,
      },
      signaturePart: {
        id: route.id,
        name: route.name,
        description: route.description,
        strategy: route.strategy,
        winnerProvider: null,
        winnerModel: null,
        error: resolved.error,
        thinkingOptions: thinking.options.map((t) => [t.id, t.label]),
      },
    };
  });
}

export function buildSmartRouterCatalog(input: SmartRouterCatalogInput): ProviderCatalog {
  const snapshots = buildRouteCatalogSnapshots(input);
  const models: ProviderModel[] =
    snapshots.length > 0
      ? snapshots.map((s) => s.model)
      : [
          {
            id: "default",
            label: "未配置路由（请在设置中添加）",
            description: "前往 Settings → Plugins → 智能路由 配置你的模型路由",
            isSelectable: false,
            thinkingOptions: [
              {
                id: SMART_ROUTER_AUTO_THINKING_ID,
                label: "自动",
                description: "跟随发送时实际命中模型的默认思考等级",
                isDefault: true,
              },
            ],
            defaultThinkingOptionId: SMART_ROUTER_AUTO_THINKING_ID,
          },
        ];

  const defaultModel = models[0];
  return {
    models,
    modes: [...SMART_ROUTER_MODES],
    thinkingOptions: defaultModel?.thinkingOptions ?? [],
    defaultModel: defaultModel?.id,
    defaultMode: SMART_ROUTER_DEFAULT_MODE_ID,
    defaultThinkingOption: defaultModel?.defaultThinkingOptionId ?? SMART_ROUTER_AUTO_THINKING_ID,
  };
}

export function computeSmartRouterCatalogSignature(input: SmartRouterCatalogInput): string {
  const snapshots = buildRouteCatalogSnapshots(input);
  const pausedProviders = Object.entries(input.config.providerControls)
    .filter(([, ctrl]) => ctrl.paused)
    .map(([id]) => id)
    .sort();
  const creditsBurnProviders = Object.entries(input.config.providerControls)
    .filter(([, ctrl]) => ctrl.allowCreditsBurn)
    .map(([id]) => id)
    .sort();
  const activeCooldowns = (input.cooldowns ?? [])
    .map((c) => `${c.provider}:${c.untilIso}`)
    .sort();
  const disabledFamilies = [...input.config.cluster.disabledFamilies].sort();
  const reboundedProviders = Array.from(input.reboundedAfterDeclaredAtByProvider?.entries() ?? [])
    .filter(([, rebounded]) => rebounded)
    .map(([id]) => id)
    .sort();
  const activeServiceAlerts = Object.entries(input.providerStatuses ?? {})
    .filter(([, s]) => s && s.severity !== "operational")
    .map(([fam, s]) => `${fam}:${s!.severity}`)
    .sort();
  const payload = {
    modes: SMART_ROUTER_MODES.map((m) => m.id),
    defaultMode: SMART_ROUTER_DEFAULT_MODE_ID,
    pausedProviders,
    creditsBurnProviders,
    disabledFamilies,
    reboundedProviders,
    activeCooldowns,
    activeServiceAlerts,
    routes: snapshots.map((s) => s.signaturePart),
  };
  return createHash("sha1").update(JSON.stringify(payload)).digest("hex").slice(0, 12);
}

export function buildSmartRouterCatalogInput(params: {
  config: SmartRouterConfig;
  usageCache: SmartRouterUsageCache;
  cooldownStore?: CooldownStore;
  providerStatus?: ProviderStatusCollector;
  nowMs: number;
}): SmartRouterCatalogInput {
  const { config, usageCache, cooldownStore, providerStatus, nowMs } = params;
  const declaredAtMs = parseStrictIsoTzMs(config.policy.codexFast.earlyResetDeclaredAt);
  return {
    config,
    reports: usageCache.peekReports(),
    hostProviders: usageCache.peekHostProviders(),
    providerMeta: usageCache.peekProviderMeta(),
    providerMetaUnavailable: usageCache.peekProviderMetaUnavailable(),
    knownProtectedProviders: usageCache.peekKnownProtectedProviders(),
    knownCreditsProviders: usageCache.peekKnownCreditsProviders(),
    revokedCreditsProviders: usageCache.peekRevokedCreditsBurnProviders(),
    cooldowns: cooldownStore?.peekActive(nowMs) ?? [],
    codexFastPrevState: usageCache.peekCodexFastPrevState(),
    codexFastPrevStateByProvider: usageCache.peekCodexFastPrevStateByProvider(),
    reboundedAfterDeclaredAtByProvider: usageCache.peekReboundedProvidersAfter(declaredAtMs),
    providerStatuses: providerStatus?.peekFreshStatuses(nowMs) ?? {},
    nowMs,
  };
}

export function createSmartRouterProvider(params: {
  getConfig: () => SmartRouterConfig;
  usageCache: SmartRouterUsageCache;
  cooldownStore?: CooldownStore;
  providerStatus?: ProviderStatusCollector;
  now?: () => number;
  onCatalogServed?: (signature: string) => void;
}): ProviderRegistration {
  const { getConfig, usageCache, cooldownStore, providerStatus, onCatalogServed } = params;
  const now = params.now ?? Date.now;

  const snapshotInput = (): SmartRouterCatalogInput =>
    buildSmartRouterCatalogInput({
      config: getConfig(),
      usageCache,
      cooldownStore,
      providerStatus,
      nowMs: now(),
    });

  return {
    id: SMART_ROUTER_PROVIDER_ID,
    label: "Smart Router",
    icon: "assets/provider-icon.svg",
    description:
      "Virtual routing provider: rewrites new sessions into the best available native provider and model based on live quota and host policy.",
    catalogRefresh: "on_demand",
    async getCatalogCacheKey() {
      return `smart-router:${computeSmartRouterCatalogSignature(snapshotInput())}`;
    },
    async status() {
      return { available: true };
    },
    async connect(request): Promise<ProviderConnection> {
      const capabilities = negotiateProviderCapabilities(
        request.capabilities,
        SUPPORTED_CAPABILITIES,
      );
      const listeners = new Set<(event: ProviderEvent) => void>();
      let sessionCounter = 0;

      const emit = (event: ProviderEvent) => {
        for (const listener of listeners) {
          try {
            listener(event);
          } catch {
          }
        }
      };

      return {
        version: PROVIDER_PROTOCOL_VERSION,
        capabilities,
        onEvent(listener) {
          listeners.add(listener);
          return () => {
            listeners.delete(listener);
          };
        },
        async send(input: ProviderInput) {
          if (input.type === "catalog") {
            const snap = snapshotInput();
            const catalog = buildSmartRouterCatalog(snap);
            onCatalogServed?.(computeSmartRouterCatalogSignature(snap));
            emit({
              type: "catalog",
              requestId: input.requestId,
              catalog,
            });
            return;
          }

          if (input.type === "session.open") {
            const isDraftControlsProbe =
              input.config.persist === false ||
              Object.keys(input.config.mcpServers ?? {}).length === 0;
            if (isDraftControlsProbe) {
              const sessionId = `smart-router-probe-${++sessionCounter}`;
              const catalog = buildSmartRouterCatalog(snapshotInput());
              const requestedModelId = input.config.model ?? catalog.defaultModel;
              const selectedModel =
                catalog.models.find((m) => m.id === requestedModelId) ?? catalog.models[0];
              const thinkingOptions = selectedModel?.thinkingOptions ?? catalog.thinkingOptions ?? [];
              const defaultThinking =
                selectedModel?.defaultThinkingOptionId ??
                catalog.defaultThinkingOption ??
                SMART_ROUTER_AUTO_THINKING_ID;
              const requestedThinking = input.config.thinkingOption;
              const activeThinking =
                requestedThinking && thinkingOptions.some((t) => t.id === requestedThinking)
                  ? requestedThinking
                  : defaultThinking;
              const requestedMode = input.config.mode;
              const activeMode =
                requestedMode && catalog.modes.some((m) => m.id === requestedMode)
                  ? requestedMode
                  : catalog.defaultMode ?? SMART_ROUTER_DEFAULT_MODE_ID;

              emit({
                type: "session.opened",
                requestId: input.requestId,
                sessionId,
                capabilities,
                restoration: "core",
                cwd: input.config.cwd,
              });
              emit({
                type: "session.config",
                sessionId,
                config: {
                  model: selectedModel?.id ?? catalog.defaultModel,
                  mode: activeMode,
                  thinkingOption: activeThinking,
                  models: catalog.models,
                  modes: catalog.modes,
                  thinkingOptions,
                  controls: [],
                  providerOptions: {},
                },
              });
              emit({
                type: "session.ready",
                requestId: input.requestId,
                sessionId,
              });
              return;
            }

            emit({
              type: "request.failed",
              requestId: input.requestId,
              error: {
                code: "smart_router_unrewritten",
                message:
                  "Smart Router 虚拟 Provider 仅负责新建会话路由改写。请确认已在「设置 → 插件 → 智能路由」配置路由，且不要直接中途切换至此虚拟 Provider。",
              },
            });
            return;
          }

          if (input.type === "session.close") {
            emit({
              type: "session.closed",
              sessionId: input.sessionId,
            });
            if (input.requestId) {
              emit({ type: "request.completed", requestId: input.requestId });
            }
            return;
          }

          if ("requestId" in input && typeof input.requestId === "string") {
            emit({ type: "request.completed", requestId: input.requestId });
          }
        },
        async close() {
          listeners.clear();
        },
      };
    },
  };
}
