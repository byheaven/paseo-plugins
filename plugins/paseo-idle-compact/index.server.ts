import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  idleCompactCancelRpc,
  idleCompactDashboardRpc,
  idleCompactEventsSub,
  idleCompactNowRpc,
  idleCompactSetSessionAutoRpc,
  idleCompactSettings,
  idleCompactStatusRpc,
  idleCompactSweepRpc,
} from "./shared/config";
import { IdleCompactTracker } from "./server/tracker";
import { wrapPluginServerForProjectless } from "./server/projectless-paseo";

export default function contribute(rawServer: PluginServerContext) {
  const { server, resolveOwnerPaseo, dispose: disposeProjectless } = wrapPluginServerForProjectless(rawServer, {
    pluginId: "paseo-idle-compact",
  });
  const servicePaseo = server.paseo ?? null;
  const settings = server.registerSettings(idleCompactSettings);
  const tracker = new IdleCompactTracker(settings, undefined, undefined, servicePaseo);

  void tracker.syncSettings();
  if (servicePaseo) {
    void tracker.ensureWatchingAgents(servicePaseo);
  }

  const warmupTimer = setTimeout(() => {
    void tracker.warmDashboardCache().catch(() => {});
  }, 1_000);
  warmupTimer.unref?.();

  const stopSettings = settings.subscribe((state) => {
    if (state.status === "ready") {
      tracker.applySettings(state.values, servicePaseo ?? undefined);
    }
  });

  const stopCreateAfter = server.addHook("agent.create.after", async ({ agent }, { paseo }) => {
    const api = servicePaseo ?? paseo;
    tracker.onAgentCreated(agent);
    void tracker.ensureWatchingAgents(api);
  });

  const stopTurnBefore = server.addHook("agent.turn.before", async ({ agent }, { paseo }) => {
    const api = servicePaseo ?? paseo;
    tracker.onTurnStarted(agent);
    void tracker.ensureWatchingAgents(api);
  });

  const stopTurnAfter = server.addHook(
    "agent.turn.after",
    async ({ agent, outcome, turnId }, { paseo }) => {
      const api = servicePaseo ?? paseo;
      void tracker.ensureWatchingAgents(api);
      await tracker.onTurnEnded(agent, outcome, turnId, api);
    },
  );

  const stopArchive = server.addHook("agent.archive.after", async ({ agent }) => {
    tracker.cancelAgent(agent.id, true);
  });

  const stopWorkspaceArchive = server.addHook("workspace.archive.after", async ({ workspace }) => {
    tracker.cancelWorkspace(workspace.id);
  });

  const stopClose = server.addHook("agent.close.after", async ({ agent }, { paseo }) => {
    await tracker.onAgentClosed(agent.id, servicePaseo ?? paseo);
  });

  server.handle(idleCompactStatusRpc, async ({ agentId }, ctx) => {
    const api = servicePaseo ?? resolveOwnerPaseo(ctx);
    void tracker.ensureWatchingAgents(api);
    if (agentId) {
      await tracker.ensureAgent(agentId, api);
    }
    await tracker.hydrateAgents(api);
    return tracker.snapshot();
  });

  server.handle(idleCompactDashboardRpc, ({ range, ...options }) =>
    tracker.getDashboardResponse(range, options),
  );

  server.handle(idleCompactEventsSub, async (_input, ctx) => {
    const { push, signal } = ctx;
    const api = servicePaseo ?? resolveOwnerPaseo(ctx);
    void tracker.ensureWatchingAgents(api);
    const safePush = async (snapshot: ReturnType<typeof tracker.snapshot>) => {
      if (signal.aborted) return;
      await push(snapshot).catch(() => {});
    };
    const unsubscribe = tracker.subscribe((snapshot) => {
      void safePush(snapshot);
    });
    const current = tracker.snapshot();
    if (tracker.isHydrated() || current.tracked.length > 0) {
      await safePush(current);
    }
    void tracker.hydrateAgents(api).catch((error) => {
      console.warn("[paseo-idle-compact] hydrateAgents failed on subscription:", error);
    });
    await new Promise<void>((resolve) => {
      if (signal.aborted) {
        resolve();
        return;
      }
      signal.addEventListener("abort", () => resolve(), { once: true });
    });
    unsubscribe();
  });

  server.handle(idleCompactSweepRpc, async (_input, ctx) => {
    return tracker.sweepAll(servicePaseo ?? resolveOwnerPaseo(ctx));
  });

  server.handle(idleCompactNowRpc, async ({ agentId }, ctx) => {
    return tracker.compactNow(agentId, resolveOwnerPaseo(ctx));
  });

  server.handle(idleCompactCancelRpc, async ({ agentId }) => {
    return { ok: tracker.cancelAgent(agentId) };
  });

  server.handle(idleCompactSetSessionAutoRpc, async ({ agentId, enabled }, ctx) => {
    return tracker.setSessionAuto(agentId, enabled, resolveOwnerPaseo(ctx));
  });

  return async () => {
    clearTimeout(warmupTimer);
    stopSettings();
    stopCreateAfter();
    stopTurnBefore();
    stopTurnAfter();
    stopArchive();
    stopWorkspaceArchive();
    stopClose();
    tracker.dispose();
    await disposeProjectless();
  };
}
