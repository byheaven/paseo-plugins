import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createAskUserAsyncTool } from "./server/ask-tool";
import { AutoResumeCoordinator } from "./server/auto-resume";
import { ErrorRetryCoordinator, handoffErroredAgentToBot } from "./server/error-retry";
import {
  actOnAskCard,
  reconcileTurn,
  resolveLegacyCard,
  restorePendingCards,
  type CardStateCallbacks,
} from "./server/card-state";
import { ServerDraftStore } from "./server/draft-store";
import { readLinkedFile } from "./server/file-reader";
import { InboxIndexer } from "./server/inbox-indexer";
import { AskNotifier } from "./server/notifier";
import { PiFallbackCoordinator } from "./server/pi-fallback";
import { ScheduleCleanupCoordinator } from "./server/schedule-cleanup";
import { listScheduleMeta } from "./server/schedule-meta";
import { createSwitchAgentProviderTool } from "./server/switch-tool";
import { isHiddenHelperAgent } from "./shared/project-classifier";
import {
  askInboxSettings,
  DEFAULT_ASK_INBOX_CONFIG,
  parseAskInboxConfig,
  type AskInboxConfig,
} from "./shared/settings";
import {
  actOnAskCardRpc,
  autoResumeEventsSub,
  cancelAutoResumeRpc,
  cancelErrorRetryRpc,
  deleteDraftRpc,
  draftEventsSub,
  errorRetryEventsSub,
  handoffErroredAgentRpc,
  inboxEventsSub,
  inboxSnapshotRpc,
  listSchedulesMetaRpc,
  readLinkedFileRpc,
  resolveAskCardRpc,
  restorePendingCardsRpc,
  triggerErrorRetryNowRpc,
  upsertDraftRpc,
} from "./shared/rpc";

const RESTORE_COOLDOWN_MS = 30_000;

export default function contribute(server: PluginServerContext) {
  const settings =
    typeof server.registerSettings === "function"
      ? server.registerSettings(askInboxSettings)
      : null;
  let currentConfig: AskInboxConfig = DEFAULT_ASK_INBOX_CONFIG;
  const getConfig = () => currentConfig;

  const notifier = new AskNotifier(server);
  const autoResume = new AutoResumeCoordinator(notifier, { getConfig });
  const piFallback = new PiFallbackCoordinator({
    onFallbackApplied: (agentId, _record, paseo) => {
      inboxIndexer.invalidateAgent(agentId);
      inboxIndexer.scheduleRefresh(paseo, 40);
    },
  });
  const scheduleCleanup = new ScheduleCleanupCoordinator();
  const inboxIndexer = new InboxIndexer({ getConfig });
  const draftStore = new ServerDraftStore();
  const errorRetry = new ErrorRetryCoordinator(notifier, {
    onStateChanged: (agentId, paseo) => {
      inboxIndexer.invalidateAgent(agentId);
      inboxIndexer.scheduleRefresh(paseo, 40);
    },
  });

  const applySettingsState = (state: { status: string; values?: AskInboxConfig }) => {
    currentConfig =
      state.status === "ready" && state.values
        ? parseAskInboxConfig(state.values)
        : DEFAULT_ASK_INBOX_CONFIG;
    inboxIndexer.invalidateAllForSettingsChange();
  };

  if (settings) {
    void settings
      .read()
      .then(applySettingsState)
      .catch(() => {});
  }

  const stopSettings = settings
    ? settings.subscribe((state) => {
        applySettingsState(state);
      })
    : () => {};

  autoResume.start();

  const stopDraftReconcile = inboxIndexer.subscribe((snapshot) => {
    const activeFingerprints = new Set(snapshot.items.map((item) => item.fingerprint));
    void draftStore.reconcileWithActiveFingerprints(activeFingerprints, snapshot.serverId);
  });

  const makeCardCallbacks = (
    paseo: Parameters<typeof restorePendingCards>[0],
  ): CardStateCallbacks => ({
    onCardSettled: (agentId, cardId) => {
      void draftStore.deleteStructuredCard(agentId, cardId, paseo);
    },
    onErrorCleared: (agentId) => {
      void draftStore.deleteForAgent(agentId, ["error"], paseo);
    },
    getProjectRules: () => currentConfig.projectRules,
    getPromptTitlePathMarkers: () => currentConfig.promptTitlePathMarkers,
  });

  let restoreInFlight: Promise<{ failed: number }> | null = null;
  let lastRestoreAtMs = 0;
  let lastRestoreResult: { failed: number } = { failed: 0 };

  const runCoalescedRestore = async (paseo: Parameters<typeof restorePendingCards>[0]) => {
    const now = Date.now();
    if (restoreInFlight) return restoreInFlight;
    if (lastRestoreAtMs > 0 && now - lastRestoreAtMs < RESTORE_COOLDOWN_MS) {
      return lastRestoreResult;
    }
    const run = (async () => {
      void autoResume.recover(paseo).catch((error) => {
        console.warn("Ask Inbox auto-resume recovery failed", error);
      });
      void errorRetry.recover(paseo).catch((error) => {
        console.warn("Ask Inbox error-retry recovery failed", error);
      });
      const result = await restorePendingCards(paseo, makeCardCallbacks(paseo));
      lastRestoreAtMs = Date.now();
      lastRestoreResult = result;
      inboxIndexer.scheduleRefresh(paseo, 80);
      return result;
    })();
    restoreInFlight = run;
    try {
      return await run;
    } finally {
      if (restoreInFlight === run) restoreInFlight = null;
    }
  };

  const askUserAsyncTool = createAskUserAsyncTool(
    notifier,
    (agentId, paseo) => {
      inboxIndexer.invalidateAgent(agentId);
      inboxIndexer.scheduleRefresh(paseo, 30);
    },
    makeCardCallbacks,
  );
  const switchAgentProviderTool = createSwitchAgentProviderTool();

  server.handle(readLinkedFileRpc, (input, { paseo }) =>
    readLinkedFile(input, { paseo, extraAllowedRoots: currentConfig.extraAllowedRoots }),
  );
  server.handle(listSchedulesMetaRpc, async () => ({
    schedules: await listScheduleMeta(),
  }));
  server.handle(restorePendingCardsRpc, async (_, { paseo }) => runCoalescedRestore(paseo));
  server.handle(inboxSnapshotRpc, async ({ refresh }, { paseo }) =>
    inboxIndexer.getSnapshot(paseo, { force: refresh === true }),
  );
  server.handle(inboxEventsSub, async (_input, { paseo, push, signal }) => {
    const cached = inboxIndexer.peekSnapshot();
    if (cached) {
      await push(cached);
      if (inboxIndexer.isStale()) {
        inboxIndexer.scheduleRefresh(paseo, 30);
      }
    } else {
      const initial = await inboxIndexer.ensureSnapshot(paseo);
      if (!signal.aborted) {
        await push(initial);
      }
    }
    if (signal.aborted) return;
    const unsubscribe = inboxIndexer.subscribe((snapshot) => {
      if (!signal.aborted) {
        void push(snapshot);
      }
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
  server.handle(actOnAskCardRpc, async (input, { paseo }) => {
    const result = await actOnAskCard(input, paseo, makeCardCallbacks(paseo));
    if (
      (input.action === "answer" || input.action === "dismiss") &&
      (result.status === "answered" || result.status === "dismissed" || result.status === "stale")
    ) {
      await draftStore.deleteStructuredCard(input.agentId, input.cardId, paseo);
    }
    inboxIndexer.invalidateAgent(input.agentId);
    inboxIndexer.scheduleRefresh(paseo, 30);
    return result;
  });
  server.handle(resolveAskCardRpc, async (input, { paseo }) => {
    const result = await resolveLegacyCard(input, paseo, makeCardCallbacks(paseo));
    if (result.ok) {
      await draftStore.deleteStructuredCard(input.agentId, input.cardId, paseo);
    }
    inboxIndexer.invalidateAgent(input.agentId);
    inboxIndexer.scheduleRefresh(paseo, 30);
    return result;
  });
  server.handle(upsertDraftRpc, async (input, { paseo }) => draftStore.upsert(input, paseo));
  server.handle(deleteDraftRpc, async (input, { paseo }) =>
    draftStore.delete(input.fingerprint, input.deletedAt, paseo),
  );
  server.handle(draftEventsSub, async (_input, { paseo, push, signal }) => {
    const initial = await draftStore.getSnapshot(paseo);
    if (!signal.aborted) {
      await push(initial);
    }
    if (signal.aborted) return;
    const unsubscribe = draftStore.subscribe((snapshot) => {
      if (!signal.aborted) {
        void push(snapshot);
      }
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
  server.handle(cancelAutoResumeRpc, async (input, { paseo }) => {
    const result = await autoResume.cancel(input, paseo);
    inboxIndexer.invalidateAgent(input.agentId);
    inboxIndexer.scheduleRefresh(paseo, 50);
    return result;
  });
  server.handle(autoResumeEventsSub, async (_input, { paseo, push, signal }) => {
    await autoResume.recover(paseo).catch((error) => {
      console.warn("Ask Inbox auto-resume recovery failed", error);
    });
    await push(autoResume.snapshot());
    const unsubscribe = autoResume.subscribe((snapshot) => {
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
  server.handle(cancelErrorRetryRpc, async (input, { paseo }) => {
    const result = await errorRetry.cancel(input, paseo);
    inboxIndexer.invalidateAgent(input.agentId);
    inboxIndexer.scheduleRefresh(paseo, 50);
    return result;
  });
  server.handle(triggerErrorRetryNowRpc, async (input, { paseo }) => {
    const result = await errorRetry.triggerNow(input, paseo);
    inboxIndexer.invalidateAgent(input.agentId);
    inboxIndexer.scheduleRefresh(paseo, 50);
    return result;
  });
  server.handle(errorRetryEventsSub, async (_input, { paseo, push, signal }) => {
    await errorRetry.recover(paseo).catch((error) => {
      console.warn("Ask Inbox error-retry recovery failed", error);
    });
    await push(errorRetry.snapshot());
    const unsubscribe = errorRetry.subscribe((snapshot) => {
      if (!signal.aborted) {
        void push(snapshot);
      }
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
  server.handle(handoffErroredAgentRpc, async (input, { paseo }) => {
    const result = await handoffErroredAgentToBot(input, paseo, { getConfig });
    await draftStore.deleteForAgent(input.agentId, ["error"], paseo).catch(() => {});
    inboxIndexer.invalidateAgent(input.agentId);
    inboxIndexer.scheduleRefresh(paseo, 40);
    return result;
  });

  const stopOpenBefore = server.addHook("agent.open.before", async ({ request }) => {
    if (request.purpose === "history" || isHiddenHelperAgent(request)) return;
    return {
      ...request,
      tools: [...request.tools, askUserAsyncTool, switchAgentProviderTool],
    };
  });

  const stopCreateAfter = server.addHook("agent.create.after", async ({ agent }, { paseo }) => {
    if (!isHiddenHelperAgent(agent)) {
      inboxIndexer.scheduleRefresh(paseo, 150);
    }
  });

  const stopTurnBefore = server.addHook(
    "agent.turn.before",
    async ({ agent, turnId }, { paseo }) => {
      await Promise.all([
        reconcileTurn(paseo, agent, turnId, false, undefined, makeCardCallbacks(paseo)),
        autoResume.onTurnBefore(agent, paseo),
        errorRetry.onTurnBefore(agent, paseo),
      ]);
      inboxIndexer.invalidateAgent(agent.id);
      inboxIndexer.scheduleRefresh(paseo, 60);
    },
  );

  const stopTurnAfter = server.addHook(
    "agent.turn.after",
    async ({ agent, outcome, turnId }, { paseo }) => {
      try {
        await reconcileTurn(paseo, agent, turnId, true, outcome.kind, makeCardCallbacks(paseo));
      } catch (error) {
        console.warn("Ask Inbox could not reconcile turn", agent.id, turnId, error);
      }
      let piFallbackHandled = false;
      try {
        const result = await piFallback.onTurnAfter({ agent, outcome, turnId }, paseo);
        piFallbackHandled = result.handled;
      } catch (error) {
        console.warn("Ask Inbox pi-fallback hook failed", agent.id, turnId, error);
      }
      let autoResumeHandled = false;
      if (!piFallbackHandled) {
        try {
          const result = await autoResume.onTurnAfter({ agent, outcome, turnId }, paseo);
          autoResumeHandled = result.handled;
        } catch (error) {
          console.warn("Ask Inbox auto-resume hook failed", agent.id, turnId, error);
        }
      }
      let errorRetryHandled = false;
      if (piFallbackHandled || autoResumeHandled) {
        try {
          await errorRetry.onQuotaTakeover(agent, paseo);
        } catch (error) {
          console.warn("Ask Inbox error-retry quota takeover cleanup failed", agent.id, turnId, error);
        }
      } else {
        try {
          const result = await errorRetry.onTurnAfter({ agent, outcome, turnId }, paseo);
          errorRetryHandled = result.handled;
        } catch (error) {
          console.warn("Ask Inbox error-retry hook failed", agent.id, turnId, error);
        }
      }
      if (!piFallbackHandled && !autoResumeHandled && !errorRetryHandled) {
        if (outcome.kind === "completed") {
          try {
            await notifier.onTurnCompleted(agent, turnId, paseo);
          } catch (error) {
            console.warn("Ask Inbox notifier hook failed", agent.id, turnId, error);
          }
          try {
            await scheduleCleanup.onTurnCompleted(agent, turnId, paseo);
          } catch (error) {
            console.warn("Ask Inbox schedule cleanup hook failed", agent.id, turnId, error);
          }
        } else if (outcome.kind === "failed") {
          const message =
            outcome.error && typeof outcome.error.message === "string"
              ? outcome.error.message
              : "执行异常中断";
          await notifier.onTurnFailed(agent, turnId, message, paseo);
        }
      }
      inboxIndexer.invalidateAgent(agent.id);
      inboxIndexer.scheduleRefresh(paseo, 40);
    },
  );

  const stopClose = server.addHook("agent.close.after", async ({ agent }, { paseo }) => {
    await Promise.all([
      autoResume.onAgentEnded(agent, paseo),
      errorRetry.onAgentEnded(agent, paseo),
    ]);
    inboxIndexer.invalidateAgent(agent.id);
    inboxIndexer.scheduleRefresh(paseo, 120);
  });
  const stopArchive = server.addHook("agent.archive.after", async ({ agent }, { paseo }) => {
    await Promise.all([
      autoResume.onAgentEnded(agent, paseo),
      errorRetry.onAgentEnded(agent, paseo),
      draftStore.deleteForAgent(agent.id, undefined, paseo),
    ]);
    inboxIndexer.invalidateAgent(agent.id);
    inboxIndexer.scheduleRefresh(paseo, 120);
  });
  const stopWorkspaceArchive = server.addHook(
    "workspace.archive.after",
    async ({ workspace }, { paseo }) => {
      await Promise.all([
        autoResume.onWorkspaceArchived(workspace.id, paseo),
        errorRetry.onWorkspaceArchived(workspace.id, paseo),
        draftStore.deleteForWorkspace(workspace.id, paseo),
      ]);
      inboxIndexer.scheduleRefresh(paseo, 120);
    },
  );

  const stopPermissionBefore = server.addHook(
    "agent.permission.before",
    async ({ agent, request }, { paseo }) => {
      await notifier.onPermissionRequested(agent, request);
      inboxIndexer.invalidateAgent(agent.id);
      inboxIndexer.scheduleRefresh(paseo, 40);
    },
  );

  const stopPermissionAfter = server.addHook(
    "agent.permission.after",
    async ({ agent, requestId }, { paseo }) => {
      if (requestId) {
        await draftStore.deleteForPermission(agent.id, requestId, paseo);
      }
      inboxIndexer.invalidateAgent(agent.id);
      inboxIndexer.scheduleRefresh(paseo, 40);
    },
  );

  return () => {
    stopSettings();
    stopDraftReconcile();
    draftStore.dispose();
    inboxIndexer.dispose();
    autoResume.dispose();
    errorRetry.dispose();
    scheduleCleanup.dispose();
    stopCreateAfter();
    stopClose();
    stopArchive();
    stopWorkspaceArchive();
    stopOpenBefore();
    stopTurnBefore();
    stopTurnAfter();
    stopPermissionBefore();
    stopPermissionAfter();
  };
}
