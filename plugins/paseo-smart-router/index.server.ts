import { setTimeout as delay } from "node:timers/promises";
import { defineRpc } from "@getpaseo/plugin";
import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import { isHiddenHelperAgent } from "./shared/agent-helpers";
import { RECOVERY_CLAIM_METADATA_KEY } from "./shared/route-metadata";
import {
  accountLoginCancelRpc,
  accountLoginStartRpc,
  accountLoginStatusRpc,
  accountLoginSubmitRpc,
  autoResumeEventsSub,
  cancelAutoResumeRpc,
  cancelErrorRetryRpc,
  clearCooldownRpc,
  clusterStatusRpc,
  errorRetryEventsSub,
  hostHealthRpc,
  manageProviderProfileRpc,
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
import { AccountLoginManager } from "./server/account-login";
import { AutoResumeCoordinator } from "./server/auto-resume";
import { ClusterHealthCollector } from "./server/cluster-health";
import { createClusterRoutingTool } from "./server/cluster-tool";
import { CooldownStore } from "./server/cooldown-store";
import { DecisionLogStore } from "./server/decision-log";
import { ErrorRetryCoordinator } from "./server/error-retry";
import { createFailureReporter } from "./server/failure-reporter";
import { invokePluginRpc } from "./server/host-rpc";
import { PiFallbackCoordinator } from "./server/pi-fallback";
import { manageNativeProviderProfile } from "./server/profile-usage-probe";
import { buildRouterPreview, handleAgentCreateBefore } from "./server/route-hook";
import { createSwitchAgentProviderTool } from "./server/switch-tool";
import { SmartRouterUsageCache } from "./server/usage-cache";
import { createSmartRouterUsageSource } from "./server/usage-source";
import {
  computeSmartRouterCatalogSignature,
  createSmartRouterProvider,
} from "./server/virtual-provider";

type Paseo = PluginHandlerContext["paseo"];

const startRecoveryRpc = defineRpc({
  name: "smart-router.start-recovery",
  input: z.object({}),
  output: z.object({}),
});

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(smartRouterSettings);
  let currentConfig: SmartRouterConfig = DEFAULT_SMART_ROUTER_CONFIG;
  let lastPaseo: Paseo | null = null;
  let settingsReady = false;
  let publishedCatalogSig = "";
  let catalogRefreshInFlight = false;
  let catalogRefreshQueued = false;

  const getConfig = () => currentConfig;
  const usageCache = new SmartRouterUsageCache();
  const cooldownStore = new CooldownStore();
  const clusterHealth = new ClusterHealthCollector();
  const decisionLog = new DecisionLogStore();
  const accountLogin = new AccountLoginManager({
    onLoginSucceeded: () => {
      usageCache.invalidateHostProviders();
      clusterHealth.invalidate();
      const api = lastPaseo;
      if (api) {
        void usageCache
          .getHostProviders(api)
          .catch(() => {})
          .then(() => usageCache.refreshUsage(api, { forceRefresh: true }).catch(() => {}))
          .finally(() => syncCatalogIfChanged());
      } else {
        syncCatalogIfChanged();
      }
    },
  });
  const reporter = createFailureReporter(server);
  const switchAgentProviderTool = createSwitchAgentProviderTool();
  const clusterRoutingTool = createClusterRoutingTool({
    getConfig,
    usageCache,
    cooldownStore,
    clusterHealth,
  });

  const piFallback = new PiFallbackCoordinator({
    getConfig,
    usageCache,
    cooldownStore,
    decisionLog,
  });
  const autoResume = new AutoResumeCoordinator(reporter, {
    getConfig,
    usageCache,
    cooldownStore,
    decisionLog,
  });
  const handlingFailures = new Set<string>();
  const errorRetry = new ErrorRetryCoordinator(reporter, {
    handlingFailure: (id) => handlingFailures.has(id),
    isEnabled: () =>
      settingsReady && currentConfig.recovery.enabled && currentConfig.recovery.errorRetryEnabled,
    getConfig,
    cooldownStore,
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
    const nowMs = Date.now();
    const nextSig = computeSmartRouterCatalogSignature({
      config: currentConfig,
      reports: usageCache.peekReports(),
      hostProviders: usageCache.peekHostProviders(),
      providerMeta: usageCache.peekProviderMeta(),
      providerMetaUnavailable: usageCache.peekProviderMetaUnavailable(),
      knownProtectedProviders: usageCache.peekKnownProtectedProviders(),
      cooldowns: cooldownStore.peekActive(nowMs),
      codexFastPrevState: usageCache.peekCodexFastPrevState(),
      codexFastPrevStateByProvider: usageCache.peekCodexFastPrevStateByProvider(),
      nowMs,
    });
    if (!lastPaseo) return;
    if (nextSig !== publishedCatalogSig) {
      publishedCatalogSig = nextSig;
      triggerCatalogRefresh();
    }
  };

  let recoveryStarted = false;
  let bootstrapping = false;
  let disposed = false;
  const startRecovery = (paseo: Paseo) => {
    if (disposed || !settingsReady || recoveryStarted || !currentConfig.recovery.enabled) return;
    recoveryStarted = true;
    void Promise.all([
      autoResume.recover(paseo),
      currentConfig.recovery.errorRetryEnabled && errorRetry.recover(paseo),
    ]).catch((error) => {
      recoveryStarted = false;
      console.warn("[smart-router] startup recovery failed", error);
    });
  };

  const bindPaseo = (paseo: Paseo) => {
    lastPaseo = paseo;
    usageCache.rememberPaseo(paseo);
    syncCatalogIfChanged();
    startRecovery(paseo);
  };

  const applySettingsState = (state: { status: string; values?: SmartRouterConfig }) => {
    const previous = currentConfig.recovery;
    settingsReady = state.status === "ready";
    currentConfig =
      state.status === "ready" && state.values
        ? parseSmartRouterConfig(state.values)
        : DEFAULT_SMART_ROUTER_CONFIG;
    clusterHealth.invalidate();
    syncCatalogIfChanged();
    if (
      !previous.enabled ||
      (!previous.errorRetryEnabled && currentConfig.recovery.errorRetryEnabled)
    ) {
      recoveryStarted = false;
    }
    if (lastPaseo) {
      startRecovery(lastPaseo);
    } else if (settingsReady && currentConfig.recovery.enabled && !bootstrapping) {
      bootstrapping = true;
      void bootstrapRecovery().finally(() => {
        bootstrapping = false;
      });
    }
  };

  server.handle(startRecoveryRpc, async (_, { paseo }) => {
    bindPaseo(paseo);
    return {};
  });

  // The SDK supplies Paseo only to handlers, even on a daemon with no UI clients.
  const bootstrapRecovery = async () => {
    for (const wait of [250, 750, 2_000, 5_000]) {
      await delay(wait);
      if (disposed || !settingsReady || recoveryStarted || !currentConfig.recovery.enabled) return;
      if (lastPaseo) return startRecovery(lastPaseo);
      try {
        await invokePluginRpc({
          serverId: null,
          pluginId: "paseo-smart-router",
          method: startRecoveryRpc.name,
          input: {},
          timeoutMs: 2_000,
        });
        return;
      } catch {
        // The daemon can still be registering plugins during cold start.
      }
    }
    if (!disposed && !recoveryStarted) {
      console.warn("[smart-router] waiting for a Paseo handler to start recovery");
    }
  };
  void settings
    .read()
    .then(applySettingsState)
    .catch((error) => console.warn("[smart-router] recovery initialization failed", error));
  const stopSettings = settings.subscribe((state) => {
    applySettingsState(state);
  });
  const stopUsageSub = usageCache.subscribe(() => {
    syncCatalogIfChanged();
  });
  const stopCooldownSub = cooldownStore.subscribe(() => {
    clusterHealth.invalidate();
    syncCatalogIfChanged();
  });

  void cooldownStore.ensureLoaded().catch(() => {});
  usageCache.startBackgroundWarmup();
  autoResume.start();

  server.registerProvider(
    createSmartRouterProvider({
      getConfig,
      usageCache,
      cooldownStore,
      onCatalogServed: (sig) => {
        publishedCatalogSig = sig;
      },
    }),
  );
  server.registerUsageSource(
    createSmartRouterUsageSource({
      getConfig,
      usageCache,
      cooldownStore,
      clusterHealth,
      getPaseo: () => lastPaseo,
    }),
  );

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
      cooldownStore,
      refreshUsage: input.refreshUsage,
    });
  });

  server.handle(hostHealthRpc, async (input, { paseo }) => {
    bindPaseo(paseo);
    return clusterHealth.collectLocalHostHealth({
      paseo,
      config: currentConfig,
      usageCache,
      cooldownStore,
      refresh: input.refresh === true,
    });
  });

  server.handle(clusterStatusRpc, async (input, { paseo }) => {
    bindPaseo(paseo);
    return clusterHealth.collectClusterStatus({
      paseo,
      config: currentConfig,
      usageCache,
      cooldownStore,
      refresh: input.refresh === true,
    });
  });

  server.handle(clearCooldownRpc, async (input, { paseo }) => {
    bindPaseo(paseo);
    const cleared = await cooldownStore.clearCooldown(input.provider);
    if (cleared) syncCatalogIfChanged();
    return { cleared };
  });

  server.handle(manageProviderProfileRpc, async (input, { paseo }) => {
    bindPaseo(paseo);
    const result = await manageNativeProviderProfile(input);
    usageCache.invalidateHostProviders();
    clusterHealth.invalidate();
    await usageCache.getHostProviders(paseo).catch(() => {});
    void usageCache.refreshUsage(paseo, { forceRefresh: true }).catch(() => {});
    syncCatalogIfChanged();
    return result;
  });

  server.handle(accountLoginStartRpc, async (input, { paseo }) => {
    bindPaseo(paseo);
    return accountLogin.start(input.providerId);
  });

  server.handle(accountLoginStatusRpc, async (input, { paseo }) => {
    bindPaseo(paseo);
    return accountLogin.getStatus(input.sessionId);
  });

  server.handle(accountLoginSubmitRpc, async (input, { paseo }) => {
    bindPaseo(paseo);
    return accountLogin.submit(input.sessionId, input.code);
  });

  server.handle(accountLoginCancelRpc, async (input, { paseo }) => {
    bindPaseo(paseo);
    return accountLogin.cancel(input.sessionId);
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
    if (settingsReady && currentConfig.recovery.enabled) {
      await autoResume.recover(paseo).catch((error) => {
        console.warn("[smart-router] auto-resume recovery failed", error);
      });
    }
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
      cooldownStore,
    });
  });

  const stopOpenBefore = server.addHook("agent.open.before", async ({ request }, { paseo }) => {
    bindPaseo(paseo);
    if (request.purpose === "history" || isHiddenHelperAgent(request)) return;
    const extras = [switchAgentProviderTool, clusterRoutingTool].filter(
      (tool) => !request.tools.some((existing) => existing.name === tool.name),
    );
    if (extras.length === 0) return;
    return {
      ...request,
      tools: [...request.tools, ...extras],
    };
  });

  const stopTurnBefore = server.addHook("agent.turn.before", async ({ agent }, { paseo }) => {
    bindPaseo(paseo);
    await Promise.all([
      autoResume.onTurnBefore(agent, paseo),
      errorRetry.onTurnBefore(agent, paseo),
    ]);
  });

  const stopTurnAfter = server.addHook(
    "agent.turn.after",
    async ({ agent, outcome, turnId }, { paseo }) => {
      bindPaseo(paseo);
      if (!settingsReady || !currentConfig.recovery.enabled) return;

      const claimActive = outcome.kind === "failed" && !isHiddenHelperAgent(agent);
      if (claimActive) {
        handlingFailures.add(agent.id);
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
          handlingFailures.delete(agent.id);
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
    disposed = true;
    accountLogin.dispose();
    stopCooldownSub();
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
