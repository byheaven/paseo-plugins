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
import { SMART_ROUTER_PROVIDER_ID, type SmartRouterConfig } from "../shared/settings";

const SUPPORTED_CAPABILITIES = ["prompt.message", "session.configure"] as const;

function buildCatalog(config: SmartRouterConfig): ProviderCatalog {
  const models: ProviderModel[] =
    config.routes.length > 0
      ? config.routes.map((route) => ({
          id: route.id,
          label: route.name,
          description:
            route.description ||
            `${route.strategy === "expiring" ? "快过期优先" : "顺位优先"} · ${route.candidates.filter((c) => c.enabled !== false).length} 个候选`,
        }))
      : [
          {
            id: "default",
            label: "未配置路由（请在设置中添加）",
            description: "前往 Settings → Plugins → 智能路由 配置你的模型路由",
          },
        ];

  return {
    models,
    modes: [{ id: "auto", label: "Auto" }],
    thinkingOptions: [],
    defaultModel: models[0]?.id,
    defaultMode: "auto",
  };
}

function catalogHash(config: SmartRouterConfig): string {
  const signature = config.routes.map((r) => ({
    id: r.id,
    name: r.name,
    description: r.description,
    strategy: r.strategy,
    count: r.candidates.filter((c) => c.enabled !== false).length,
  }));
  return createHash("sha1").update(JSON.stringify(signature)).digest("hex").slice(0, 12);
}

export function createSmartRouterProvider(
  getConfig: () => SmartRouterConfig,
): ProviderRegistration {
  return {
    id: SMART_ROUTER_PROVIDER_ID,
    label: "Smart Router",
    icon: "assets/provider-icon.svg",
    description:
      "Virtual routing provider: rewrites new sessions into the best available native provider and model based on live quota and host policy.",
    catalogRefresh: "on_demand",
    async getCatalogCacheKey() {
      return `smart-router:${catalogHash(getConfig())}`;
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
            emit({
              type: "catalog",
              requestId: input.requestId,
              catalog: buildCatalog(getConfig()),
            });
            return;
          }

          if (input.type === "session.open") {
            const isDraftControlsProbe =
              input.config.persist === false ||
              Object.keys(input.config.mcpServers ?? {}).length === 0;
            if (isDraftControlsProbe) {
              const sessionId = `smart-router-probe-${++sessionCounter}`;
              const catalog = buildCatalog(getConfig());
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
                  model: input.config.model ?? catalog.defaultModel,
                  mode: input.config.mode ?? catalog.defaultMode,
                  models: catalog.models,
                  modes: catalog.modes,
                  thinkingOptions: [],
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
