import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import { isHiddenHelperAgent } from "./shared/agent-helpers";
import { RECOVERY_CLAIM_METADATA_KEY } from "./shared/route-metadata";
import {
  autoResumeEventsSub,
  cancelAutoResumeRpc,
  cancelErrorRetryRpc,
  errorRetryEventsSub,
  routerDecisionsRpc,
  routerPreviewRpc,
  triggerErrorRetryNowRpc,
} from "./shared/rpc";
import {
  DEFAULT_SMART_ROUTER_CONFIG,
  SMART_ROUTER_PROVIDER_ID,
  parseSmartRouterConfig,
  smartRouterSettings,
  type SmartRouterConfig,
} from "./shared/settings";
import { AutoResumeCoordinator } from "./server/auto-resume";
import { DecisionLogStore } from "./server/decision-log";
import { ErrorRetryCoordinator } from "./server/error-retry";
import { createFailureReporter } from "./server/failure-reporter";
import { PiFallbackCoordinator } from "./server/pi-fallback";
import { buildRouterPreview, handleAgentCreateBefore } from "./server/route-hook";
import { createSwitchAgentProviderTool } from "./server/switch-tool";
import { SmartRouterUsageCache } from "./server/usage-cache";
import { createSmartRouterUsageSource } from "./server/usage-source";
import {
  computeSmartRouterCatalogSignature,
  createSmartRouterProvider,
} from "./server/virtual-provider";

type Paseo = PluginHandlerContext["paseo"];

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(smartRouterSettings);
  let currentConfig: SmartRouterConfig = DEFAULT_SMART_ROUTER_CONFIG;
  let lastPaseo: Paseo | null = null;
  let publishedCatalogSig = "";
  let catalogRefreshInFlight = false;
  let catalogRefreshQueued = false;

  const getConfig = () => currentConfig;
  const usageCache = new SmartRouterUsageCache();
  const decisionLog = new DecisionLogStore();
  const reporter = createFailureReporter(server);
  const switchAgentProviderTool = createSwitchAgentProviderTool();

  const piFallback = new PiFallbackCoordinator({
    usageCache,
    decisionLog,
  });
  const autoResume = new AutoResumeCoordinator(reporter, {
    getConfig,
    usageCache,
    decisionLog,
  });
  const errorRetry = new ErrorRetryCoordinator(reporter, {
    isEnabled: () => currentConfig.recovery.enabled && currentConfig.recovery.errorRetryEnabled,
  });

  const triggerCatalogRefresh = () => {
    const api = lastPaseo;
    if (!api) return;
    if (catalogRefreshInFlight) {
      catalogRefreshQueued = true;
      return;
    }
    catalogRefreshInFlight = true;
    void api.providers
      .refresh({ providers: [SMART_ROUTER_PROVIDER_ID as never] })
      .catch(() => {})
      .finally(() => {
        catalogRefreshInFlight = false;
        if (catalogRefreshQueued) {
          catalogRefreshQueued = false;
          triggerCatalogRefresh();
        }
      });
  };

  const syncCatalogIfChanged = () => {
    const nextSig = computeSmartRouterCatalogSignature({
      config: currentConfig,
      reports: usageCache.peekReports(),
      hostProviders: usageCache.peekHostProviders(),
      codexFastPrevState: usageCache.peekCodexFastPrevState(),
      nowMs: Date.now(),
    });
    if (!lastPaseo) return;
    if (nextSig !== publishedCatalogSig) {
      publishedCatalogSig = nextSig;
      triggerCatalogRefresh();
    }
  };

  const bindPaseo = (paseo: Paseo) => {
    lastPaseo = paseo;
    usageCache.rememberPaseo(paseo);
    syncCatalogIfChanged();
  };

  const applySettingsState = (state: { status: string; values?: SmartRouterConfig }) => {
    currentConfig =
      state.status === "ready" && state.values
        ? parseSmartRouterConfig(state.values)
        : DEFAULT_SMART_ROUTER_CONFIG;
    syncCatalogIfChanged();
  };

  void settings
    .read()
    .then(applySettingsState)
    .catch(() => {});
  const stopSettings = settings.subscribe((state) => {
    applySettingsState(state);
  });
  const stopUsageSub = usageCache.subscribe(() => {
    syncCatalogIfChanged();
  });

  usageCache.startBackgroundWarmup();
  autoResume.start();

  server.registerProvider(
    createSmartRouterProvider({
      getConfig,
      usageCache,
      onCatalogServed: (sig) => {
        publishedCatalogSig = sig;
      },
    }),
  );
  server.registerUsageSource(createSmartRouterUsageSource({ getConfig, usageCache }));

  server.handle(routerPreviewRpc, async (input, { paseo }) => {
    bindPaseo(paseo);
    const effectiveConfig = input.draftConfig
      ? parseSmartRouterConfig(input.draftConfig)
      : currentConfig;
    return buildRouterPreview({
      paseo,
      config: effectiveConfig,
      usageCache,
      decisionLog,
      refreshUsage: input.refreshUsage,
    });
  });

  server.handle(routerDecisionsRpc, async (input) => ({
    decisions: await decisionLog.list(input.limit ?? 30),
  }));

  server.handle(cancelAutoResumeRpc, async (input, { paseo }) => {
    lastPaseo = paseo;
    return autoResume.cancel(input, paseo);
  });

  server.handle(autoResumeEventsSub, async (_input, { paseo, push, signal }) => {
    bindPaseo(paseo);
    await autoResume.recover(paseo).catch((error) => {
      console.warn("[smart-router] auto-resume recovery failed", error);
    });
    if (!signal.aborted) await push(autoResume.snapshot());
    if (signal.aborted) return;
    const unsubscribe = autoResume.subscribe((snapshot) => {
      if (!signal.aborted) void push(snapshot).catch(() => {});
    });
    await new Promise<void>((resolve) => {
      if (signal.aborted) return resolve();
      signal.addEventListener("abort", () => resolve(), { once: true });
    });
    unsubscribe();
  });

  server.handle(cancelErrorRetryRpc, async (input, { paseo }) => {
    lastPaseo = paseo;
    return errorRetry.cancel(input, paseo);
  });

  server.handle(triggerErrorRetryNowRpc, async (input, { paseo }) => {
    lastPaseo = paseo;
    return errorRetry.triggerNow(input, paseo);
  });

  server.handle(errorRetryEventsSub, async (_input, { paseo, push, signal }) => {
    bindPaseo(paseo);
    await errorRetry.recover(paseo).catch((error) => {
      console.warn("[smart-router] error-retry recovery failed", error);
    });
    if (!signal.aborted) await push(errorRetry.snapshot());
    if (signal.aborted) return;
    const unsubscribe = errorRetry.subscribe((snapshot) => {
      if (!signal.aborted) void push(snapshot).catch(() => {});
    });
    await new Promise<void>((resolve) => {
      if (signal.aborted) return resolve();
      signal.addEventListener("abort", () => resolve(), { once: true });
    });
    unsubscribe();
  });

  const stopCreateBefore = server.addHook("agent.create.before", async (payload, { paseo }) => {
    bindPaseo(paseo);
    return handleAgentCreateBefore(payload, {
      paseo,
      getConfig,
      usageCache,
      decisionLog,
    });
  });

  const stopOpenBefore = server.addHook("agent.open.before", async ({ request }, { paseo }) => {
    bindPaseo(paseo);
    if (request.purpose === "history" || isHiddenHelperAgent(request)) return;
    if (request.tools.some((t) => t.name === switchAgentProviderTool.name)) return;
    return {
      ...request,
      tools: [...request.tools, switchAgentProviderTool],
    };
  });

  const stopTurnBefore = server.addHook("agent.turn.before", async ({ agent }, { paseo }) => {
    lastPaseo = paseo;
    usageCache.rememberPaseo(paseo);
    await Promise.all([
      autoResume.onTurnBefore(agent, paseo),
      errorRetry.onTurnBefore(agent, paseo),
    ]);
  });

  const stopTurnAfter = server.addHook(
    "agent.turn.after",
    async ({ agent, outcome, turnId }, { paseo }) => {
      lastPaseo = paseo;
      usageCache.rememberPaseo(paseo);
      if (!currentConfig.recovery.enabled) return;

      const claimActive = outcome.kind === "failed" && !isHiddenHelperAgent(agent);
      if (claimActive) {
        const nowMs = Date.now();
        await paseo.agents
          .ref(agent.id)
          .setMetadata({
            [RECOVERY_CLAIM_METADATA_KEY]: {
              turnId: turnId ?? null,
              claimedAt: new Date(nowMs).toISOString(),
              expiresAt: new Date(nowMs + 30_000).toISOString(),
            },
          })
          .catch(() => {});
      }

      try {
        let piFallbackHandled = false;
        if (currentConfig.recovery.piFallbackEnabled) {
          try {
            const res = await piFallback.onTurnAfter({ agent, outcome, turnId }, paseo);
            piFallbackHandled = res.handled;
          } catch (error) {
            console.warn("[smart-router] pi-fallback hook failed", agent.id, turnId, error);
          }
        }

        let autoResumeHandled = false;
        if (!piFallbackHandled) {
          try {
            const res = await autoResume.onTurnAfter({ agent, outcome, turnId }, paseo);
            autoResumeHandled = res.handled;
          } catch (error) {
            console.warn("[smart-router] auto-resume hook failed", agent.id, turnId, error);
          }
        }

        if (piFallbackHandled || autoResumeHandled) {
          try {
            await errorRetry.onQuotaTakeover(agent, paseo);
          } catch (error) {
            console.warn("[smart-router] error-retry quota takeover failed", agent.id, turnId, error);
          }
        } else if (currentConfig.recovery.errorRetryEnabled) {
          try {
            await errorRetry.onTurnAfter({ agent, outcome, turnId }, paseo);
          } catch (error) {
            console.warn("[smart-router] error-retry hook failed", agent.id, turnId, error);
          }
        }
      } finally {
        if (claimActive) {
          await paseo.agents
            .ref(agent.id)
            .setMetadata({ [RECOVERY_CLAIM_METADATA_KEY]: null })
            .catch(() => {});
        }
      }
    },
  );

  const stopClose = server.addHook("agent.close.after", async ({ agent }, { paseo }) => {
    lastPaseo = paseo;
    await Promise.all([
      autoResume.onAgentEnded(agent, paseo),
      errorRetry.onAgentEnded(agent, paseo),
    ]);
  });

  const stopArchive = server.addHook("agent.archive.after", async ({ agent }, { paseo }) => {
    lastPaseo = paseo;
    await Promise.all([
      autoResume.onAgentEnded(agent, paseo),
      errorRetry.onAgentEnded(agent, paseo),
    ]);
  });

  const stopWorkspaceArchive = server.addHook(
    "workspace.archive.after",
    async ({ workspace }, { paseo }) => {
      lastPaseo = paseo;
      await Promise.all([
        autoResume.onWorkspaceArchived(workspace.id, paseo),
        errorRetry.onWorkspaceArchived(workspace.id, paseo),
      ]);
    },
  );

  return () => {
    stopUsageSub();
    stopSettings();
    usageCache.dispose();
    autoResume.dispose();
    errorRetry.dispose();
    stopCreateBefore();
    stopOpenBefore();
    stopTurnBefore();
    stopTurnAfter();
    stopClose();
    stopArchive();
    stopWorkspaceArchive();
  };
}
