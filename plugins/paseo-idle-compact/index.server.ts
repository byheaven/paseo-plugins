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

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(idleCompactSettings);
  const tracker = new IdleCompactTracker(settings);

  void tracker.syncSettings();

  const warmupTimer = setTimeout(() => {
    void tracker.warmDashboardCache().catch(() => {});
  }, 1_000);
  warmupTimer.unref?.();

  const stopSettings = settings.subscribe((state) => {
    if (state.status === "ready") {
      tracker.applySettings(state.values);
    }
  });

  const stopCreateAfter = server.addHook("agent.create.after", async ({ agent }, { paseo }) => {
    tracker.rememberPaseo(paseo);
    tracker.onAgentCreated(agent);
    void tracker.ensureWatchingAgents(paseo);
  });

  const stopTurnBefore = server.addHook("agent.turn.before", async ({ agent }, { paseo }) => {
    tracker.rememberPaseo(paseo);
    tracker.onTurnStarted(agent);
    void tracker.ensureWatchingAgents(paseo);
  });

  const stopTurnAfter = server.addHook(
    "agent.turn.after",
    async ({ agent, outcome, turnId }, { paseo }) => {
      tracker.rememberPaseo(paseo);
      void tracker.ensureWatchingAgents(paseo);
      await tracker.onTurnEnded(agent, outcome, turnId, paseo);
    },
  );

  const stopArchive = server.addHook("agent.archive.after", async ({ agent }) => {
    tracker.cancelAgent(agent.id, true);
  });

  const stopWorkspaceArchive = server.addHook("workspace.archive.after", async ({ workspace }) => {
    tracker.cancelWorkspace(workspace.id);
  });

  const stopClose = server.addHook("agent.close.after", async ({ agent }, { paseo }) => {
    tracker.rememberPaseo(paseo);
    await tracker.onAgentClosed(agent.id, paseo);
  });

  server.handle(idleCompactStatusRpc, async ({ agentId }, { paseo }) => {
    void tracker.ensureWatchingAgents(paseo);
    if (agentId) {
      await tracker.ensureAgent(agentId, paseo);
    }
    await tracker.hydrateAgents(paseo);
    return tracker.snapshot();
  });

  server.handle(idleCompactDashboardRpc, async ({ range, force, allowPending }) => {
    const result = tracker.getDashboard(range, { force });
    if (!allowPending || force) return result;
    // Older clients expect a complete snapshot even on a cold host.
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        result,
        new Promise<{ pending: true }>((resolve) => {
          timer = setTimeout(() => resolve({ pending: true }), 2_000);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  });

  server.handle(idleCompactEventsSub, async (_input, { paseo, push, signal }) => {
    void tracker.ensureWatchingAgents(paseo);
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
    void tracker.hydrateAgents(paseo);
    await new Promise<void>((resolve) => {
      if (signal.aborted) {
        resolve();
        return;
      }
      signal.addEventListener("abort", () => resolve(), { once: true });
    });
    unsubscribe();
  });

  server.handle(idleCompactSweepRpc, async (_input, { paseo }) => {
    return tracker.sweepAll(paseo);
  });

  server.handle(idleCompactNowRpc, async ({ agentId }, { paseo }) => {
    return tracker.compactNow(agentId, paseo);
  });

  server.handle(idleCompactCancelRpc, async ({ agentId }) => {
    return { ok: tracker.cancelAgent(agentId) };
  });

  server.handle(idleCompactSetSessionAutoRpc, async ({ agentId, enabled }, { paseo }) => {
    return tracker.setSessionAuto(agentId, enabled, paseo);
  });

  return () => {
    clearTimeout(warmupTimer);
    stopSettings();
    stopCreateAfter();
    stopTurnBefore();
    stopTurnAfter();
    stopArchive();
    stopWorkspaceArchive();
    stopClose();
    tracker.dispose();
  };
}
