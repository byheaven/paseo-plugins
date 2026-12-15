import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createAskUserAsyncTool } from "./server/ask-tool";
import {
  actOnAskCard,
  reconcileTurn,
  resolveLegacyCard,
  restorePendingCards,
  type CardStateCallbacks,
} from "./server/card-state";
import { ServerDraftStore } from "./server/draft-store";
import { handoffErroredAgentToBot } from "./server/error-handoff";
import { readLinkedFile } from "./server/file-reader";
import { ServerHistoryStore } from "./server/history-store";
import { InboxIndexer } from "./server/inbox-indexer";
import { AskNotifier } from "./server/notifier";
import { ScheduleCleanupCoordinator } from "./server/schedule-cleanup";
import { listScheduleMeta } from "./server/schedule-meta";
import {
  evaluateSettledFailure,
  FAILURE_CLAIM_POLL_INTERVAL_MS,
  FAILURE_SETTLE_DELAY_MS,
  MAX_FAILURE_SETTLE_WAIT_MS,
} from "./server/turn-failure-settle";
import { isHiddenHelperAgent } from "./shared/project-classifier";
import {
  askInboxSettings,
  DEFAULT_ASK_INBOX_CONFIG,
  parseAskInboxConfig,
  type AskInboxConfig,
} from "./shared/settings";
import {
  actOnAskCardRpc,
  deleteDraftRpc,
  draftEventsSub,
  handoffErroredAgentRpc,
  historyAppendRpc,
  historyListRpc,
  historyRemoveDismissedRpc,
  inboxEventsSub,
  inboxSnapshotRpc,
  listSchedulesMetaRpc,
  readLinkedFileRpc,
  resolveAskCardRpc,
  restorePendingCardsRpc,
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
  const scheduleCleanup = new ScheduleCleanupCoordinator();
  const inboxIndexer = new InboxIndexer({ getConfig });
  const draftStore = new ServerDraftStore();
  const historyStore = new ServerHistoryStore({ getConfig });
  const pendingFailureTimers = new Map<string, ReturnType<typeof setTimeout>>();
  let disposed = false;

  const cancelPendingFailureSettle = (agentId: string) => {
    const existing = pendingFailureTimers.get(agentId);
    if (existing !== undefined) {
      clearTimeout(existing);
      pendingFailureTimers.delete(agentId);
    }
  };

  const applySettingsState = (state: { status: string; values?: AskInboxConfig }) => {
    currentConfig =
      state.status === "ready" && state.values
        ? parseAskInboxConfig(state.values)
        : DEFAULT_ASK_INBOX_CONFIG;
    inboxIndexer.invalidateAllForSettingsChange();
    historyStore.invalidateHostIdentity();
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
    onHistoryRecorded: (record) => historyStore.append(record),
    onHistoryDismissedReopened: (agentId, cardId) =>
      historyStore.removeDismissed(agentId, cardId),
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
  server.handle(handoffErroredAgentRpc, async (input, { paseo }) => {
    cancelPendingFailureSettle(input.agentId);
    const result = await handoffErroredAgentToBot(input, paseo, {
      getConfig,
      onHistoryRecorded: (record) => historyStore.append(record),
    });
    await draftStore.deleteForAgent(input.agentId, ["error"], paseo).catch(() => {});
    inboxIndexer.invalidateAgent(input.agentId);
    inboxIndexer.scheduleRefresh(paseo, 40);
    return result;
  });
  server.handle(historyListRpc, async (_, { paseo }) => historyStore.getSnapshot(paseo));
  server.handle(historyAppendRpc, async ({ record }) => historyStore.append(record));
  server.handle(historyRemoveDismissedRpc, async ({ agentId, cardId }) =>
    historyStore.removeDismissed(agentId, cardId),
  );

  const stopOpenBefore = server.addHook("agent.open.before", async ({ request }) => {
    if (request.purpose === "history" || isHiddenHelperAgent(request)) return;
    return {
      ...request,
      tools: [...request.tools, askUserAsyncTool],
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
      cancelPendingFailureSettle(agent.id);
      await reconcileTurn(paseo, agent, turnId, false, undefined, makeCardCallbacks(paseo));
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
      if (outcome.kind === "completed") {
        cancelPendingFailureSettle(agent.id);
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
        inboxIndexer.invalidateAgent(agent.id);
        inboxIndexer.scheduleRefresh(paseo, 40);
        return;
      }

      if (outcome.kind === "failed") {
        // Yield briefly so companion recovery plugins (e.g. paseo-smart-router) can
        // claim auto-resume/failover/retry or attach retrySummary before we notify.
        // If a synchronous recoveryClaim is still in progress (e.g. live quota probe),
        // continue polling cleanly up to MAX_FAILURE_SETTLE_WAIT_MS.
        const fallbackMessage =
          outcome.error && typeof outcome.error.message === "string"
            ? outcome.error.message
            : "执行异常中断";
        const failedAtMs = Date.now();
        cancelPendingFailureSettle(agent.id);

        const scheduleCheck = (delayMs: number) => {
          const timer = setTimeout(() => {
            pendingFailureTimers.delete(agent.id);
            if (disposed) return;
            void (async () => {
              let rescheduled = false;
              try {
                const nowMs = Date.now();
                const refreshed = (await paseo.agents.ref(agent.id).refresh().catch(() => null))
                  ?.agent ?? null;
                const timedOut = nowMs - failedAtMs >= MAX_FAILURE_SETTLE_WAIT_MS;
                const decision = evaluateSettledFailure({
                  refreshed,
                  turnId,
                  fallbackMessage,
                  failedAtMs,
                  nowMs,
                  ignorePendingClaim: timedOut,
                });
                if (!decision.notify && decision.reason === "claim_pending" && !timedOut) {
                  rescheduled = true;
                  scheduleCheck(FAILURE_CLAIM_POLL_INTERVAL_MS);
                  return;
                }
                if (decision.notify) {
                  await notifier.onTurnFailed(
                    refreshed ?? agent,
                    turnId,
                    decision.message,
                    paseo,
                    decision.retrySummary ? { retrySummary: decision.retrySummary } : undefined,
                  );
                }
              } catch (error) {
                console.warn("Ask Inbox settled failure check failed", agent.id, turnId, error);
              } finally {
                if (!disposed && !rescheduled) {
                  inboxIndexer.invalidateAgent(agent.id);
                  inboxIndexer.scheduleRefresh(paseo, 40);
                }
              }
            })();
          }, delayMs);
          pendingFailureTimers.set(agent.id, timer);
        };

        scheduleCheck(FAILURE_SETTLE_DELAY_MS);
        return;
      }

      inboxIndexer.invalidateAgent(agent.id);
      inboxIndexer.scheduleRefresh(paseo, 40);
    },
  );

  const stopClose = server.addHook("agent.close.after", async ({ agent }, { paseo }) => {
    cancelPendingFailureSettle(agent.id);
    inboxIndexer.invalidateAgent(agent.id);
    inboxIndexer.scheduleRefresh(paseo, 120);
  });
  const stopArchive = server.addHook("agent.archive.after", async ({ agent }, { paseo }) => {
    cancelPendingFailureSettle(agent.id);
    await draftStore.deleteForAgent(agent.id, undefined, paseo);
    inboxIndexer.invalidateAgent(agent.id);
    inboxIndexer.scheduleRefresh(paseo, 120);
  });
  const stopWorkspaceArchive = server.addHook(
    "workspace.archive.after",
    async ({ workspace }, { paseo }) => {
      await draftStore.deleteForWorkspace(workspace.id, paseo);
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
    disposed = true;
    for (const timer of pendingFailureTimers.values()) {
      clearTimeout(timer);
    }
    pendingFailureTimers.clear();
    stopSettings();
    stopDraftReconcile();
    draftStore.dispose();
    historyStore.dispose();
    inboxIndexer.dispose();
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
