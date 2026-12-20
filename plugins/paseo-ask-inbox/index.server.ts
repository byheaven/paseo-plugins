import type {
  PluginHandlerContext,
  PluginHookEvents,
  PluginServerContext,
} from "@getpaseo/plugin/server";
import { ServerAnnotationStore } from "./server/annotation-store";
import { attachAskTool, CARD_GUIDANCE_KEY, createAskUserAsyncTool } from "./server/ask-tool";
import {
  actOnAskCard,
  clearPendingCardsForWorkspaceOnArchive,
  clearPendingCardsOnArchive,
  reconcileTurn,
  recordResolvedPermissionHistory,
  resolveLegacyCard,
  restorePendingCards,
  settleReportOnServer,
  type CardStateCallbacks,
} from "./server/card-state";
import { ServerDraftStore } from "./server/draft-store";
import { handoffErroredAgentToBot } from "./server/error-handoff";
import { readLinkedFile } from "./server/file-reader";
import { ServerHistoryStore } from "./server/history-store";
import { InboxIndexer } from "./server/inbox-indexer";
import { AskNotifier } from "./server/notifier";
import { ScheduleCleanupCoordinator } from "./server/schedule-cleanup";
import { listScheduleMeta, localScheduleTitle } from "./server/schedule-meta";
import {
  evaluateSettledFailure,
  FAILURE_CLAIM_POLL_INTERVAL_MS,
  FAILURE_SETTLE_DELAY_MS,
  MAX_FAILURE_SETTLE_WAIT_MS,
} from "./server/turn-failure-settle";
import type { AnnotationSessionEvent } from "./shared/chat-annotation-record";
import { isHiddenHelperAgent } from "./shared/bot-identity";
import {
  askInboxSettings,
  DEFAULT_ASK_INBOX_CONFIG,
  parseAskInboxConfig,
  type AskInboxConfig,
} from "./shared/settings";
import {
  actOnAskCardRpc,
  annotationSessionEventsSub,
  applyAnnotationOpsRpc,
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
  settleReportRpc,
  upsertDraftRpc,
} from "./shared/rpc";

const RESTORE_COOLDOWN_MS = 30_000;

function untilAborted(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) resolve();
    else signal.addEventListener("abort", () => resolve(), { once: true });
  });
}

export default function contribute(server: PluginServerContext) {
  const settings =
    typeof server.registerSettings === "function"
      ? server.registerSettings(askInboxSettings)
      : null;
  let currentConfig: AskInboxConfig = DEFAULT_ASK_INBOX_CONFIG;
  const getConfig = () => currentConfig;

  const notifier = new AskNotifier(server);
  const scheduleCleanup = new ScheduleCleanupCoordinator();
  const draftStore = new ServerDraftStore();
  const historyStore = new ServerHistoryStore({ getConfig });
  let hostServerId: string | undefined;
  const resolveHostServerId = async (paseo: PluginHandlerContext["paseo"]) => {
    if (hostServerId) return hostServerId;
    const listed = await paseo.hosts.list().catch(() => null);
    if (listed?.self?.serverId) hostServerId = listed.self.serverId;
    return hostServerId;
  };
  let triggerAnnotationIndexRefresh = () => {};
  const annotationStore = new ServerAnnotationStore({
    getServerId: () => hostServerId,
    onPendingAgentsChanged: () => triggerAnnotationIndexRefresh(),
  });
  const inboxIndexer = new InboxIndexer({
    getConfig,
    getPendingAnnotationAgentIds: () => annotationStore.listPendingAgentIds(),
  });
  triggerAnnotationIndexRefresh = () => inboxIndexer.scheduleRefreshIfKnown(80);
  const pendingFailureTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const pendingPermissionRequests = new Map<
    string,
    PluginHookEvents["agent.permission.before"]["request"]
  >();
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

  const settingsReady = settings?.read().then(applySettingsState).catch(() => {});

  const stopSettings = settings
    ? settings.subscribe((state) => {
        applySettingsState(state);
      })
    : () => {};

  const stopDraftReconcile = inboxIndexer.subscribe((snapshot) => {
    if (snapshot.serverId) hostServerId = snapshot.serverId;
    const activeFingerprints = new Set(snapshot.items.map((item) => item.fingerprint));
    void draftStore.reconcileWithActiveFingerprints(activeFingerprints, snapshot.serverId);
  });

  const getScheduleName = (scheduleId: string) => inboxIndexer.getScheduleName(scheduleId);
  const makeCardCallbacks = (
    paseo: Parameters<typeof restorePendingCards>[0],
  ): CardStateCallbacks => ({
    onCardSettled: (agentId, cardId) => {
      void draftStore.deleteStructuredCard(agentId, cardId, paseo);
    },
    onErrorCleared: (agentId) => {
      inboxIndexer.clearTrackedError(agentId);
      void draftStore.deleteForAgent(agentId, ["error"], paseo);
    },
    onReportSettled: (agentId) => {
      inboxIndexer.clearTrackedReport(agentId);
      inboxIndexer.invalidateAgent(agentId);
      inboxIndexer.scheduleRefresh(paseo, 40);
    },
    onTextQuestionSettled: (agentId, fingerprint) => {
      inboxIndexer.clearTrackedTextQuestion(agentId);
      void draftStore.delete(fingerprint, undefined, paseo).catch(() => {});
      inboxIndexer.invalidateAgent(agentId);
      inboxIndexer.scheduleRefresh(paseo, 40);
    },
    getTrackedReport: (agentId) => inboxIndexer.getTrackedReport(agentId),
    getTrackedTextQuestion: (agentId) => inboxIndexer.getTrackedTextQuestion(agentId),
    getTrackedError: (agentId) => inboxIndexer.getTrackedError(agentId),
    isMaybeReportAgent: (agentId) => inboxIndexer.isMaybeReportAgent(agentId),
    getScheduleName,
    isReportSchedule: (scheduleId) => inboxIndexer.isReportSchedule(scheduleId),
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
    await untilAborted(signal);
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
    await untilAborted(signal);
    unsubscribe();
  });
  server.handle(applyAnnotationOpsRpc, async ({ agentId, upserts, deletes }, { paseo }) => {
    await resolveHostServerId(paseo);
    return annotationStore.apply(agentId, { upserts, deletes });
  });
  server.handle(annotationSessionEventsSub, async ({ agentId }, { paseo, push, signal }) => {
    await resolveHostServerId(paseo);
    // Subscribe before reading so a note saved in between arrives after the snapshot, not never.
    const queued: AnnotationSessionEvent[] = [];
    let ready = false;
    const unsubscribe = annotationStore.subscribe(agentId, (event) => {
      if (ready) void push(event);
      else queued.push(event);
    });
    try {
      await push(await annotationStore.snapshot(agentId));
      while (queued.length > 0) {
        const next = queued.shift()!;
        await push(next);
      }
      ready = true;
      await untilAborted(signal);
    } finally {
      unsubscribe();
    }
  });
  server.handle(handoffErroredAgentRpc, async (input, { paseo }) => {
    cancelPendingFailureSettle(input.agentId);
    const result = await handoffErroredAgentToBot(input, paseo, {
      getConfig,
      getScheduleName,
      onHistoryRecorded: (record) => historyStore.append(record),
    });
    await draftStore.deleteForAgent(input.agentId, ["error"], paseo).catch(() => {});
    inboxIndexer.invalidateAgent(input.agentId);
    inboxIndexer.scheduleRefresh(paseo, 40);
    return result;
  });
  server.handle(historyListRpc, async (_, { paseo }) => historyStore.getSnapshot(paseo));
  server.handle(historyAppendRpc, async ({ record }) => historyStore.append(record));
  server.handle(historyRemoveDismissedRpc, async ({ agentId, cardId, entryId, kind, replyAtIso }) =>
    historyStore.removeDismissed(agentId, { cardId, entryId, kind, replyAtIso }),
  );
  server.handle(settleReportRpc, async (input, { paseo }) =>
    settleReportOnServer(input, paseo, makeCardCallbacks(paseo)),
  );

  // A changed prompt on refresh reopens the session. Keep each generation's launch stable.
  const stopCreateBefore = server.addHook("agent.create.before", async ({ request }) => {
    if (request.config.internal || request.config.mcpServers?.paseo) return;
    return { ...request, metadata: { ...request.metadata, [CARD_GUIDANCE_KEY]: 1 } };
  });

  const stopOpenBefore = server.addHook("agent.open.before", async ({ request }, { paseo }) => {
    if (request.purpose === "history" || isHiddenHelperAgent(request)) return;
    const workspaceId = request.workspaceId;
    if (workspaceId && request.reason === "create" && request.labels["paseo.schedule-run"]) {
      // Read the unbound run before the daemon records the agent. Never fail the open.
      const deadline = new AbortController();
      const timer = setTimeout(() => deadline.abort(), 1500);
      const nameWorkspace = async () => {
        await settingsReady;
        const title = await localScheduleTitle(request, getConfig());
        if (title && !disposed && !deadline.signal.aborted) {
          await paseo.workspaces.ref(workspaceId).setTitle(title);
        }
      };
      await Promise.race([
        nameWorkspace(),
        new Promise<never>((_, reject) => {
          deadline.signal.addEventListener("abort", () => reject(new Error("Title update timed out")), { once: true });
        }),
      ])
        .catch((error) => console.warn("Could not name scheduled workspace", workspaceId, error))
        .finally(() => clearTimeout(timer));
    }
    return attachAskTool(request, askUserAsyncTool);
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
          await notifier.onTurnCompleted(agent, turnId, paseo, (check) => {
            // Completed turns have no recovery claim to poll during a slow provider probe.
            const timer = setTimeout(() => {
              pendingFailureTimers.delete(agent.id);
              if (disposed) return;
              void check().catch((error) => {
                console.warn("Ask Inbox warning check failed", agent.id, turnId, error);
              });
            }, MAX_FAILURE_SETTLE_WAIT_MS);
            pendingFailureTimers.set(agent.id, timer);
          });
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
    notifier.cancelPermissionNotices(agent.id);
    inboxIndexer.invalidateAgent(agent.id);
    inboxIndexer.scheduleRefresh(paseo, 120);
  });
  const stopArchive = server.addHook("agent.archive.after", async ({ agent }, { paseo }) => {
    cancelPendingFailureSettle(agent.id);
    notifier.cancelPermissionNotices(agent.id);
    for (const key of Array.from(pendingPermissionRequests.keys())) {
      if (key.startsWith(`${agent.id}:`)) pendingPermissionRequests.delete(key);
    }
    const cleared = await clearPendingCardsOnArchive(paseo, agent.id, makeCardCallbacks(paseo), {
      archivedAt: (agent as { archivedAt?: string | null }).archivedAt ?? null,
    }).catch(() => false);
    if (cleared) {
      await draftStore.deleteForAgent(agent.id, undefined, paseo);
    }
    inboxIndexer.invalidateAgent(agent.id);
    inboxIndexer.scheduleRefresh(paseo, 120);
  });
  const stopWorkspaceArchive = server.addHook(
    "workspace.archive.after",
    async ({ workspace }, { paseo }) => {
      await clearPendingCardsForWorkspaceOnArchive(
        paseo,
        workspace.id,
        makeCardCallbacks(paseo),
        { archivedAt: workspace.archivedAt },
      ).catch(() => {});
      const liveWorkspace = await paseo.workspaces
        .ref(workspace.id)
        .refresh()
        .catch(() => undefined);
      if (liveWorkspace === null || Boolean(liveWorkspace?.archivingAt)) {
        await draftStore.deleteForWorkspace(workspace.id, paseo);
      }
      inboxIndexer.scheduleRefresh(paseo, 120);
    },
  );

  const stopPermissionBefore = server.addHook(
    "agent.permission.before",
    async ({ agent, request }, { paseo }) => {
      const reqKey = `${agent.id}:${request.id}`;
      pendingPermissionRequests.set(reqKey, request);
      if (pendingPermissionRequests.size > 200) {
        const oldestKey = pendingPermissionRequests.keys().next().value;
        if (oldestKey) pendingPermissionRequests.delete(oldestKey);
      }
      inboxIndexer.invalidateAgent(agent.id);
      inboxIndexer.scheduleRefresh(paseo, 40);
      await notifier.onPermissionRequested(agent, request, paseo);
    },
  );

  const stopPermissionAfter = server.addHook(
    "agent.permission.after",
    async ({ agent, requestId, resolution }, { paseo }) => {
      if (requestId) {
        notifier.cancelPermissionNotices(agent.id, requestId);
        const reqKey = `${agent.id}:${requestId}`;
        const rawRequest = pendingPermissionRequests.get(reqKey) ?? null;
        pendingPermissionRequests.delete(reqKey);
        const trackedItem = inboxIndexer.getTrackedPermission(agent.id, requestId);
        inboxIndexer.clearTrackedPermission(agent.id, requestId);
        await draftStore.deleteForPermission(agent.id, requestId, paseo);
        if (trackedItem || rawRequest) {
          await recordResolvedPermissionHistory(
            { agent, requestId, resolution, trackedItem, rawRequest },
            paseo,
            makeCardCallbacks(paseo),
          ).catch((error) => {
            console.warn("Ask Inbox failed to record resolved permission history", agent.id, requestId, error);
          });
        }
      }
      inboxIndexer.invalidateAgent(agent.id);
      inboxIndexer.scheduleRefresh(paseo, 40);
    },
  );

  return () => {
    disposed = true;
    notifier.cancelPermissionNotices();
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
    stopCreateBefore();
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
