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
  }, 4_000);
  warmupTimer.unref?.();

  const stopSettings = settings.subscribe((state) => {
    if (state.status === "ready") {
      tracker.applySettings(state.values);
    }
  });

  const stopTurnBefore = server.addHook("agent.turn.before", async ({ agent }, { paseo }) => {
    tracker.rememberPaseo(paseo);
    tracker.onTurnStarted(agent);
  });

  const stopTurnAfter = server.addHook(
    "agent.turn.after",
    async ({ agent, outcome, turnId }, { paseo }) => {
      tracker.rememberPaseo(paseo);
      await tracker.onTurnEnded(agent, outcome, turnId, paseo);
    },
  );

  const stopArchive = server.addHook("agent.archive.after", async ({ agent }) => {
    tracker.cancelAgent(agent.id, true);
  });

  const stopClose = server.addHook("agent.close.after", async ({ agent }) => {
    tracker.cancelAgent(agent.id, true);
  });

  server.handle(idleCompactStatusRpc, async (_input, { paseo }) => {
    await tracker.hydrateAgents(paseo);
    return tracker.snapshot();
  });

  server.handle(idleCompactDashboardRpc, async ({ range }) => {
    return tracker.getDashboard(range);
  });

  server.handle(idleCompactEventsSub, async (_input, { paseo, push, signal }) => {
    if (tracker.isHydrated()) {
      await push(tracker.snapshot());
      void tracker.hydrateAgents(paseo);
    } else {
      await tracker.hydrateAgents(paseo);
      await push(tracker.snapshot());
    }
    const unsubscribe = tracker.subscribe((snapshot) => {
      void push(snapshot);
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
    stopTurnBefore();
    stopTurnAfter();
    stopArchive();
    stopClose();
    tracker.dispose();
  };
}
