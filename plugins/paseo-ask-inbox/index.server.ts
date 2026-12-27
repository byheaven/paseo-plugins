import type {
  PluginHandlerContext,
  PluginHookEvents,
  PluginServerContext,
} from "@getpaseo/plugin/server";
import { ServerAnnotationStore } from "./server/annotation-store";
import { ServerDecisionFeedbackStore } from "./server/decision-feedback-store";
import {
  attachAskTool,
  CARD_GUIDANCE_KEY,
  createAskUserAsyncTool,
  SECRET_GUIDANCE_KEY,
} from "./server/ask-tool";
import {
  actOnAskCard,
  clearPendingCardsForWorkspaceOnArchive,
  clearPendingCardsOnArchive,
  isAutoBypassRemovalResolution,
  isSystemPermissionCancellation,
  placeSettledCards,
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
import { IdleArchiveCoordinator } from "./server/idle-archive";
import { InboxIndexer } from "./server/inbox-indexer";
import { NoticeQueue } from "./server/notice-queue";
import { AskNotifier } from "./server/notifier";
import { ProjectOverviewService } from "./server/project-overview-service";
import { wrapPluginServerForProjectless } from "./server/projectless-paseo";
import { ScheduleCleanupCoordinator } from "./server/schedule-cleanup";
import { getRetainedRuns, listScheduleMeta, localScheduleTitle, SCHEDULE_TITLE_KEY } from "./server/schedule-meta";
import { SecretRuntimeService } from "./server/secret-runtime/service";
import { ServerSettledCardStore } from "./server/settled-card-store";
import { readCardOrigin } from "./server/settled-cards";
import {
  FAILURE_SETTLE_DELAY_MS,
  MAX_FAILURE_SETTLE_WAIT_MS,
} from "./server/turn-failure-settle";
import type { SettledCardChange } from "./shared/ask-card";
import type { AnnotationSessionEvent } from "./shared/chat-annotation-record";
import type { HostInboxSnapshot } from "./shared/inbox-snapshot";
import type { HostProjectOverviewSnapshot } from "./shared/project-overview";
import type { HostSecretRuntimeSnapshot } from "./shared/secret-request";
import { isHiddenHelperAgent } from "./shared/bot-identity";
import {
  detectRateLimitStop,
  isVetoedRateLimitFailure,
  type FailureKind,
} from "./shared/rate-limit";
import {
  askInboxSettings,
  DEFAULT_ASK_INBOX_CONFIG,
  parseAskInboxConfig,
  type AskInboxConfig,
} from "./shared/settings";
import {
  formatChosenAnswerSnapshot,
  isFeedbackEligibleAction,
  sanitizeFeedbackText,
  type DecisionFeedbackRecord,
} from "./shared/decision-feedback";
import {
  actOnAskCardRpc,
  annotationSessionEventsSub,
  applyAnnotationOpsRpc,
  askCardOriginRpc,
  decisionFeedbackEventsSub,
  deleteDraftRpc,
  draftEventsSub,
  handoffErroredAgentRpc,
  historyAppendRpc,
  historyListRpc,
  historyRemoveDismissedRpc,
  inboxEventsSub,
  inboxSnapshotRpc,
  listSchedulesMetaRpc,
  overviewCaptureAddRpc,
  overviewCaptureUndoRpc,
  overviewDispatchItemRpc,
  overviewEventsSub,
  overviewMutateGoalRpc,
  overviewResetBrakeRpc,
  overviewSettleItemRpc,
  overviewSnapshotRpc,
  overviewVisionReadRpc,
  overviewVisionSaveRpc,
  readLinkedFileRpc,
  resolveAskCardRpc,
  respondPermissionRpc,
  restorePendingCardsRpc,
  secretActRpc,
  secretKeychainClearRpc,
  secretKeychainSetRpc,
  secretKeychainStatusRpc,
  secretKeychainTicketRpc,
  secretListBwsRpc,
  secretProactiveSubmitRpc,
  secretProactiveTicketRpc,
  secretRevokeLeaseRpc,
  secretRuntimeEventsSub,
  secretRuntimeSnapshotRpc,
  setDecisionFeedbackRpc,
  setQuestionFeedbackRpc,
  settledCardEventsSub,
  settleReportRpc,
  upsertDraftRpc,
} from "./shared/rpc";

const RESTORE_COOLDOWN_MS = 30_000;
const SNAPSHOT_CARDS = 50;

function untilAborted(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) resolve();
    else signal.addEventListener("abort", () => resolve(), { once: true });
  });
}

export default function contribute(rawServer: PluginServerContext) {
  const { server, dispose: disposeProjectless } = wrapPluginServerForProjectless(rawServer, {
    pluginId: "paseo-ask-inbox",
  });
  const settings =
    typeof server.registerSettings === "function"
      ? server.registerSettings(askInboxSettings)
      : null;
  let currentConfig: AskInboxConfig = DEFAULT_ASK_INBOX_CONFIG;
  const getConfig = () => currentConfig;

  const draftStore = new ServerDraftStore();
  const decisionFeedbackStore = new ServerDecisionFeedbackStore();
  const historyStore = new ServerHistoryStore({
    getConfig,
    overlayFeedback: (record) => decisionFeedbackStore.overlayHistory(record),
    onDecisionSettled: (record) => decisionFeedbackStore.recordDecisionSettled(record),
  });
  const settledCards = new ServerSettledCardStore({
    readHistory: (agentId) => historyStore.listForAgent(agentId),
    overlayFeedback: (agentId, card) => decisionFeedbackStore.overlayCard(agentId, card),
  });
  const overviewService = new ProjectOverviewService({ getConfig });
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
  const inboxIndexer: InboxIndexer = new InboxIndexer({
    getConfig,
    getPendingAnnotationAgentIds: () => annotationStore.listPendingAgentIds(),
    waitForReply: (agent, id) =>
      notifier.readingAsyncQuestion(agent.id, id) ||
      notices.waitingForReply(agent.id, id, agent.status, agent.activeTurn?.turnId),
    isSettlingFailure: (agentId) => notices.isSettlingFailure(agentId),
    isClaimReleased: (agentId, claimKey) => notices.isClaimReleased(agentId, claimKey),
    onPublished: (snapshot, paseo) => notices.published(snapshot, paseo),
  });
  const notifier = new AskNotifier((notice, paseo) => notices.enqueue(notice, paseo));
  const notices: NoticeQueue = new NoticeQueue(server.notifications, inboxIndexer, notifier);
  let isWorkspaceArchiving = (_workspaceId: string | null | undefined) => false;
  const secretRuntime = new SecretRuntimeService({
    getConfig,
    notifications: server.notifications,
    isWorkspaceArchiving: (workspaceId) => isWorkspaceArchiving(workspaceId),
  });
  const archiveReaders = {
    getInboxSnapshot: async (paseo: PluginHandlerContext["paseo"]) => {
      const snapshot = await inboxIndexer.getSnapshot(paseo, { force: true });
      const health = inboxIndexer.getLastScanHealth();
      return {
        snapshot,
        incomplete: health.incomplete,
        failedAgentIds: health.failedAgentIds,
      };
    },
    getPendingAnnotationState: async () => {
      try {
        const agentIds = await annotationStore.listPendingAgentIds();
        return { readable: !annotationStore.hasPendingIndexErrors(), agentIds };
      } catch {
        return { readable: false, agentIds: [] };
      }
    },
    getActiveSecretState: async () => secretRuntime.getActiveBlockerState(),
  };
  const scheduleCleanup = new ScheduleCleanupCoordinator({
    getHostServerId: resolveHostServerId,
    getRuns: async id => {
      await settingsReady;
      return getRetainedRuns(id, undefined, currentConfig.localScheduleWorkspaceTitles);
    },
    getOptOutLabel: () => currentConfig.idleArchiveOptOutLabel,
    ...archiveReaders,
  });
  const idleArchive = new IdleArchiveCoordinator({
    getConfig, ...archiveReaders, beforeSweep: paseo => scheduleCleanup.reconcile(paseo),
  });
  isWorkspaceArchiving = (workspaceId) => idleArchive.isWorkspaceArchiving(workspaceId);
  const adoptArchiveHost = (paseo: PluginHandlerContext["paseo"]) => {
    idleArchive.adopt(paseo);
    scheduleCleanup.adopt(paseo);
  };
  triggerAnnotationIndexRefresh = () => inboxIndexer.scheduleRefreshIfKnown(80);
  const pendingPermissionRequests = new Map<
    string,
    PluginHookEvents["agent.permission.before"]["request"]
  >();
  type PermissionResolution = PluginHookEvents["agent.permission.after"]["resolution"];
  const recentPermissionResolutions = new Map<
    string,
    { readonly resolution: PermissionResolution; readonly resolvedAtMs: number }
  >();
  const permissionResolutionWaiters = new Map<
    string,
    Set<(resolution: PermissionResolution) => void>
  >();
  const rememberPermissionResolution = (
    reqKey: string,
    resolution: PermissionResolution,
  ) => {
    const now = Date.now();
    recentPermissionResolutions.set(reqKey, { resolution, resolvedAtMs: now });
    while (recentPermissionResolutions.size > 200) {
      const oldest = recentPermissionResolutions.keys().next().value;
      if (!oldest) break;
      recentPermissionResolutions.delete(oldest);
    }
    const waiters = permissionResolutionWaiters.get(reqKey);
    if (waiters) {
      permissionResolutionWaiters.delete(reqKey);
      for (const resolveWaiter of waiters) resolveWaiter(resolution);
    }
  };
  const waitForPermissionResolution = (
    reqKey: string,
    timeoutMs: number,
  ): { readonly promise: Promise<PermissionResolution | null>; readonly cancel: () => void } => {
    let done = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let resolver: ((res: PermissionResolution | null) => void) | null = null;
    const onResolved = (resolution: PermissionResolution) => {
      if (done) return;
      done = true;
      if (timer !== undefined) clearTimeout(timer);
      resolver?.(resolution);
    };
    let set = permissionResolutionWaiters.get(reqKey);
    if (!set) {
      set = new Set();
      permissionResolutionWaiters.set(reqKey, set);
    }
    set.add(onResolved);
    const cancel = () => {
      if (done) return;
      done = true;
      if (timer !== undefined) clearTimeout(timer);
      const existing = permissionResolutionWaiters.get(reqKey);
      existing?.delete(onResolved);
      if (existing && existing.size === 0) permissionResolutionWaiters.delete(reqKey);
      resolver?.(null);
    };
    const promise = new Promise<PermissionResolution | null>((resolve) => {
      resolver = resolve;
      timer = setTimeout(cancel, timeoutMs);
      timer.unref?.();
    });
    return { promise, cancel };
  };
  let disposed = false;

  const applySettingsState = (state: { status: string; values?: AskInboxConfig }) => {
    currentConfig =
      state.status === "ready" && state.values
        ? parseAskInboxConfig(state.values)
        : DEFAULT_ASK_INBOX_CONFIG;
    inboxIndexer.invalidateAllForSettingsChange();
    historyStore.invalidateHostIdentity();
    overviewService.invalidate();
    idleArchive.onSettingsChanged();
    secretRuntime.onSettingsChanged();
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
    void draftStore.reconcileWithActiveFingerprints(activeFingerprints, snapshot.serverId).catch(() => {});
  });

  const getScheduleName = (scheduleId: string) => inboxIndexer.getScheduleName(scheduleId);
  const clearCard = (agentId: string, cardId: string, paseo: PluginHandlerContext["paseo"]) => {
    notices.cancelCard(agentId, cardId);
    void draftStore.deleteStructuredCard(agentId, cardId, paseo).catch(() => {});
  };
  const makeCardCallbacks = (
    paseo: Parameters<typeof restorePendingCards>[0],
  ): CardStateCallbacks => ({
    settledCards,
    onCardAccepted: (agentId, cardId) => {
      clearCard(agentId, cardId, paseo);
      inboxIndexer.acceptCard(agentId, cardId);
    },
    onCardSettled: (agentId, cardId, status) => {
      scheduleCleanup.requestRecheck(paseo);
      if (status !== "answered") clearCard(agentId, cardId, paseo);
      if (status === "superseded") inboxIndexer.acceptCard(agentId, cardId);
      inboxIndexer.invalidateAgent(agentId);
      inboxIndexer.scheduleRefresh(paseo, 30);
    },
    onErrorCleared: (agentId) => {
      inboxIndexer.clearTrackedError(agentId);
      void draftStore.deleteForAgent(agentId, ["error"], paseo).catch(() => {});
    },
    onReportSettled: (agentId) => {
      inboxIndexer.clearTrackedReport(agentId);
      inboxIndexer.invalidateAgent(agentId);
      inboxIndexer.scheduleRefresh(paseo, 40);
    },
    onTextQuestionSettled: (agentId, fingerprint) => {
      scheduleCleanup.requestRecheck(paseo);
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
    setDecisionFeedback: async (input) => {
      const result = await decisionFeedbackStore.setFeedback(input);
      if (result.ok && result.record) {
        await Promise.all([
          historyStore.applyDecisionFeedback(result.record).catch(() => false),
          result.record.cardId
            ? settledCards
                .applyDecisionFeedback(
                  result.record.agentId,
                  result.record.cardId,
                  result.record.openedAt,
                  result.record.feedback,
                  result.record.version,
                  result.record.questionId,
                )
                .catch(() => false)
            : Promise.resolve(false),
        ]);
      }
      return result;
    },
    setQuestionFeedbackBatch: async (input) => {
      const result = await decisionFeedbackStore.setFeedbackBatch(input);
      if (result.ok && result.records.length > 0) {
        await Promise.all(
          result.records.flatMap((record) => [
            historyStore.applyDecisionFeedback(record).catch(() => false),
            record.cardId
              ? settledCards
                  .applyDecisionFeedback(
                    record.agentId,
                    record.cardId,
                    record.openedAt,
                    record.feedback,
                    record.version,
                    record.questionId,
                  )
                  .catch(() => false)
              : Promise.resolve(false),
          ]),
        );
      }
      return result;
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
  server.handle(inboxSnapshotRpc, async ({ refresh }, { paseo }) => {
    adoptArchiveHost(paseo);
    return inboxIndexer.getSnapshot(paseo, { force: refresh === true });
  });
  server.handle(inboxEventsSub, async (_input, { paseo, push, signal }) => {
    adoptArchiveHost(paseo);
    // Coalesce revisions while a push is in flight. A rejected push closes this subscription.
    let latest: HostInboxSnapshot | null = null;
    let wake: (() => void) | undefined;
    const stop = () => wake?.();
    signal.addEventListener("abort", stop);
    const unsubscribe = inboxIndexer.subscribe((snapshot) => {
      latest = snapshot;
      wake?.();
    });
    try {
      const initial = await inboxIndexer.ensureSnapshot(paseo);
      if (inboxIndexer.isStale()) inboxIndexer.scheduleRefresh(paseo, 30);
      latest ??= initial;
      while (!signal.aborted) {
        if (!latest) {
          await new Promise<void>(resolve => { wake = resolve; });
          wake = undefined;
          continue;
        }
        const next: HostInboxSnapshot = latest;
        latest = null;
        await push(next);
      }
    } finally {
      signal.removeEventListener("abort", stop);
      unsubscribe();
    }
  });
  server.handle(actOnAskCardRpc, async (input, { paseo }) => {
    const result = await actOnAskCard(input, paseo, makeCardCallbacks(paseo));
    if (input.action !== "reopen" && result.status === "stale") {
      void draftStore.deleteStructuredCard(input.agentId, input.cardId, paseo).catch(() => {});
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
  server.handle(askCardOriginRpc, ({ agentId, ...card }, { paseo }) =>
    readCardOrigin(paseo.agents.ref(agentId).timeline, card),
  );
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
  server.handle(settledCardEventsSub, async ({ agentId }, { paseo, push, signal }) => {
    // Subscribe before reading, so a card settled in between arrives after the snapshot, not never.
    const queued: SettledCardChange[] = [];
    let ready = false;
    const pushChange = async ({ upserts, removes }: SettledCardChange) =>
      push({ kind: "change", upserts: [...upserts], removes: [...removes] });
    const unsubscribe = settledCards.subscribe(agentId, (change) => {
      if (ready) void pushChange(change).catch(() => {});
      else queued.push(change);
    });
    try {
      const cards = await settledCards.list(agentId);
      for (let at = 0; at === 0 || at < cards.length; at += SNAPSHOT_CARDS) {
        const next = at + SNAPSHOT_CARDS;
        await push({
          kind: "snapshot",
          first: at === 0,
          done: next >= cards.length,
          cards: cards.slice(at, next),
        });
      }
      while (queued.length) await pushChange(queued.shift()!);
      ready = true;
      void placeSettledCards(paseo, agentId, makeCardCallbacks(paseo));
      await untilAborted(signal);
    } finally {
      unsubscribe();
    }
  });
  server.handle(handoffErroredAgentRpc, async (input, { paseo }) => {
    notices.cancelTurn(input.agentId);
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
  server.handle(setDecisionFeedbackRpc, async (input) => {
    const ledgerEntry = input.ledgerEntryId
      ? await historyStore.findById(input.ledgerEntryId)
      : null;
    if (ledgerEntry) {
      if (ledgerEntry.agentId !== input.agentId) {
        return {
          ok: false,
          key: "",
          feedback: null,
          version: 0,
          updatedAtMs: 0,
          error: "Decision target agent mismatch",
        };
      }
      if (input.cardId && ledgerEntry.cardId && ledgerEntry.cardId !== input.cardId) {
        return {
          ok: false,
          key: "",
          feedback: null,
          version: 0,
          updatedAtMs: 0,
          error: "Decision target card mismatch",
        };
      }
      if (!isFeedbackEligibleAction(ledgerEntry.kind, ledgerEntry.action)) {
        return {
          ok: false,
          key: "",
          feedback: null,
          version: 0,
          updatedAtMs: 0,
          error: "Item does not accept decision feedback",
        };
      }
    }
    const settledCard = input.cardId
      ? await settledCards.getCard(input.agentId, input.cardId)
      : null;
    if (settledCard && !isFeedbackEligibleAction("structured-question", settledCard.status)) {
      return {
        ok: false,
        key: "",
        feedback: null,
        version: 0,
        updatedAtMs: 0,
        error: "Dismissed card does not accept decision feedback",
      };
    }

    const resolvedCardId = input.cardId ?? ledgerEntry?.cardId;
    const resolvedOpenedAt =
      input.openedAt ??
      ledgerEntry?.openedAt ??
      (ledgerEntry?.kind === "structured-question" ? ledgerEntry.replyAtIso ?? undefined : undefined) ??
      (settledCard ? (settledCard.reopenedAt ?? settledCard.createdAt) : undefined);
    const resolvedSettledAt =
      input.settledAt ??
      settledCard?.answeredAt ??
      (ledgerEntry && ledgerEntry.handledAtMs > 0
        ? new Date(ledgerEntry.handledAtMs).toISOString()
        : undefined);

    const result = await decisionFeedbackStore.setFeedback({
      agentId: input.agentId,
      ...(resolvedCardId ? { cardId: resolvedCardId } : {}),
      ...(input.ledgerEntryId ? { ledgerEntryId: input.ledgerEntryId } : {}),
      ...(resolvedOpenedAt ? { openedAt: resolvedOpenedAt } : {}),
      ...(resolvedSettledAt ? { settledAt: resolvedSettledAt } : {}),
      feedback: input.feedback,
      ...(input.expectedVersion !== undefined ? { expectedVersion: input.expectedVersion } : {}),
      opId: input.opId,
    });
    if (result.ok && result.record) {
      await Promise.all([
        historyStore.applyDecisionFeedback(result.record).catch(() => false),
        result.record.cardId
          ? settledCards
              .applyDecisionFeedback(
                result.record.agentId,
                result.record.cardId,
                result.record.openedAt,
                result.record.feedback,
                result.record.version,
              )
              .catch(() => false)
          : Promise.resolve(false),
      ]);
    }
    return {
      ok: result.ok,
      ...(result.conflict ? { conflict: true } : {}),
      key: result.key,
      feedback: result.feedback,
      version: result.version,
      updatedAtMs: result.updatedAtMs,
      ...(result.error ? { error: result.error } : {}),
    };
  });
  server.handle(setQuestionFeedbackRpc, async (input) => {
    const ledgerEntry = input.ledgerEntryId
      ? await historyStore.findById(input.ledgerEntryId)
      : null;
    if (ledgerEntry) {
      if (ledgerEntry.agentId !== input.agentId) {
        return { ok: false, results: [], error: "Decision target agent mismatch" };
      }
      if (input.cardId && ledgerEntry.cardId && ledgerEntry.cardId !== input.cardId) {
        return { ok: false, results: [], error: "Decision target card mismatch" };
      }
      if (!isFeedbackEligibleAction(ledgerEntry.kind, ledgerEntry.action)) {
        return { ok: false, results: [], error: "Item does not accept decision feedback" };
      }
      if (ledgerEntry.kind === "permission") {
        return { ok: false, results: [], error: "Permission decisions do not have per-question targets" };
      }
    }
    const settledCard = input.cardId
      ? await settledCards.getCard(input.agentId, input.cardId)
      : null;
    if (settledCard && !isFeedbackEligibleAction("structured-question", settledCard.status)) {
      return { ok: false, results: [], error: "Dismissed card does not accept decision feedback" };
    }
    const settledOpenedAt = settledCard ? (settledCard.reopenedAt ?? settledCard.createdAt) : undefined;
    if (input.openedAt && settledOpenedAt && input.openedAt !== settledOpenedAt) {
      return { ok: false, results: [], error: "Decision target opening mismatch" };
    }
    const ledgerOpenedAt =
      ledgerEntry?.kind === "structured-question"
        ? (ledgerEntry.openedAt ?? ledgerEntry.replyAtIso ?? undefined)
        : ledgerEntry?.openedAt;
    if (
      ledgerEntry?.kind === "structured-question" &&
      input.openedAt &&
      ledgerOpenedAt &&
      input.openedAt !== ledgerOpenedAt
    ) {
      return { ok: false, results: [], error: "Decision target opening mismatch" };
    }

    const authoritativeQuestions = settledCard?.questions ?? ledgerEntry?.questions;
    const authoritativeAnswers = settledCard?.answers ?? ledgerEntry?.answers;
    const resolvedItems = [];
    for (const item of input.items) {
      const qId = item.questionId.trim();
      if (authoritativeQuestions && authoritativeQuestions.length > 0) {
        const qIdx = authoritativeQuestions.findIndex((q) => q.id === qId);
        if (qIdx < 0) {
          return {
            ok: false,
            results: [],
            error: `Unknown questionId '${qId}' for decision target`,
          };
        }
        const q = authoritativeQuestions[qIdx]!;
        const ans = authoritativeAnswers?.[q.id];
        const authoritativeAnswer = formatChosenAnswerSnapshot(q, ans);
        const finalAnswer = authoritativeAnswer ?? sanitizeFeedbackText(item.chosenAnswer, 240);
        resolvedItems.push({
          questionId: q.id,
          questionIndex: qIdx,
          questionTitle: sanitizeFeedbackText(q.title, 240),
          ...(finalAnswer ? { chosenAnswer: finalAnswer } : {}),
          feedback: item.feedback,
          ...(item.expectedVersion !== undefined ? { expectedVersion: item.expectedVersion } : {}),
          opId: item.opId,
        });
      } else {
        const cleanTitle = sanitizeFeedbackText(item.questionTitle, 240);
        const cleanAnswer = sanitizeFeedbackText(item.chosenAnswer, 240);
        resolvedItems.push({
          questionId: qId,
          ...(item.questionIndex !== undefined ? { questionIndex: item.questionIndex } : {}),
          ...(cleanTitle ? { questionTitle: cleanTitle } : {}),
          ...(cleanAnswer ? { chosenAnswer: cleanAnswer } : {}),
          feedback: item.feedback,
          ...(item.expectedVersion !== undefined ? { expectedVersion: item.expectedVersion } : {}),
          opId: item.opId,
        });
      }
    }

    const resolvedCardId = input.cardId ?? ledgerEntry?.cardId;
    const resolvedOpenedAt =
      input.openedAt ??
      ledgerOpenedAt ??
      settledOpenedAt;
    const resolvedSettledAt =
      input.settledAt ??
      settledCard?.answeredAt ??
      (ledgerEntry && ledgerEntry.handledAtMs > 0
        ? new Date(ledgerEntry.handledAtMs).toISOString()
        : undefined);

    const result = await decisionFeedbackStore.setFeedbackBatch({
      agentId: input.agentId,
      ...(resolvedCardId ? { cardId: resolvedCardId } : {}),
      ...(input.ledgerEntryId ? { ledgerEntryId: input.ledgerEntryId } : {}),
      ...(resolvedOpenedAt ? { openedAt: resolvedOpenedAt } : {}),
      ...(resolvedSettledAt ? { settledAt: resolvedSettledAt } : {}),
      items: resolvedItems,
    });
    if (result.ok && result.records.length > 0) {
      await Promise.all(
        result.records.flatMap((record) => [
          historyStore.applyDecisionFeedback(record).catch(() => false),
          record.cardId
            ? settledCards
                .applyDecisionFeedback(
                  record.agentId,
                  record.cardId,
                  record.openedAt,
                  record.feedback,
                  record.version,
                  record.questionId,
                )
                .catch(() => false)
            : Promise.resolve(false),
        ]),
      );
    }
    return {
      ok: result.ok,
      ...(result.conflict ? { conflict: true } : {}),
      results: result.results.map(({ record: _record, ...rest }) => rest),
      ...(result.error ? { error: result.error } : {}),
    };
  });
  server.handle(decisionFeedbackEventsSub, async (_input, { push, signal }) => {
    const queued: DecisionFeedbackRecord[] = [];
    let ready = false;
    const unsubscribe = decisionFeedbackStore.subscribe((record) => {
      if (ready) void push({ kind: "change", records: [record] }).catch(() => {});
      else queued.push(record);
    });
    try {
      const records = await decisionFeedbackStore.listAll();
      if (!signal.aborted) {
        await push({
          kind: "snapshot",
          supportsPerQuestionFeedback: true,
          generatedAtMs: Date.now(),
          records,
        });
      }
      while (queued.length > 0 && !signal.aborted) {
        await push({ kind: "change", records: [queued.shift()!] });
      }
      ready = true;
      await untilAborted(signal);
    } finally {
      unsubscribe();
    }
  });
  server.handle(settleReportRpc, async (input, { paseo }) =>
    settleReportOnServer(input, paseo, makeCardCallbacks(paseo)),
  );
  server.handle(respondPermissionRpc, async (input, { paseo }) => {
    const reqKey = `${input.agentId}:${input.requestId}`;
    const already = recentPermissionResolutions.get(reqKey);
    if (already && Date.now() - already.resolvedAtMs < 60_000) {
      return { status: "stale" as const, message: "该审批已处理，已从收件箱移除" };
    }

    const handle = paseo.agents.ref(input.agentId);
    const refreshed = await handle.refresh().catch(() => null);
    const liveAgent = refreshed?.agent;
    const pendingReq = liveAgent?.pendingPermissions?.find((p) => p.id === input.requestId);
    if (!liveAgent || !pendingReq) {
      return { status: "stale" as const, message: "该审批已处理，已从收件箱移除" };
    }

    const rawBefore = pendingPermissionRequests.get(reqKey) ?? (pendingReq as unknown as PluginHookEvents["agent.permission.before"]["request"]);
    const trackedBefore = inboxIndexer.getTrackedPermission(input.agentId, input.requestId);
    const waiter = waitForPermissionResolution(reqKey, 4_000);
    const response =
      input.behavior === "allow"
        ? ({ behavior: "allow" } as const)
        : ({ behavior: "deny", message: input.denyReason?.trim() || "用户拒绝" } as const);

    try {
      await handle.respondToPermission({ requestId: input.requestId, response });
    } catch (error) {
      waiter.cancel();
      const msg = error instanceof Error ? error.message : String(error ?? "");
      if (/not found|no pending permission|already resolved|unknown permission request/i.test(msg)) {
        return { status: "stale" as const, message: "该审批已处理，已从收件箱移除" };
      }
      throw error;
    }

    const resolution = await waiter.promise;
    if (!resolution) {
      const after = await handle.refresh().catch(() => null);
      const stillPending = after?.agent.pendingPermissions?.some((p) => p.id === input.requestId);
      if (stillPending) {
        throw new Error("暂未收到服务端审批确认，请重试");
      }
      return { status: "stale" as const, message: "该审批已处理，已从收件箱移除" };
    }

    if (
      isAutoBypassRemovalResolution(resolution) ||
      isSystemPermissionCancellation(resolution) ||
      resolution.behavior !== input.behavior
    ) {
      return { status: "stale" as const, message: "该审批已由系统或其他端处理，已从收件箱移除" };
    }

    // Confirm authoritative history for explicit human clicks (idempotent for top-level agents,
    // and fills child-agent clicks where agent.permission.after lacks actor provenance).
    await recordResolvedPermissionHistory(
      {
        agent: liveAgent as unknown as Parameters<typeof recordResolvedPermissionHistory>[0]["agent"],
        requestId: input.requestId,
        resolution,
        trackedItem: trackedBefore,
        rawRequest: rawBefore,
        verifiedHumanActor: true,
      },
      paseo,
      makeCardCallbacks(paseo),
    ).catch((error) => {
      console.warn("Ask Inbox failed to record verified permission history", input.agentId, input.requestId, error);
    });
    return { status: "sent" as const };
  });
  server.handle(overviewSnapshotRpc, async ({ refresh, recover }, { paseo }) => {
    await settingsReady;
    return overviewService.getSnapshot(paseo, {
      force: refresh === true,
      recover: recover === true,
    });
  });
  server.handle(overviewEventsSub, async (_input, { paseo, push, signal }) => {
    await settingsReady;
    let latest: HostProjectOverviewSnapshot | null = null;
    let wake: (() => void) | undefined;
    const stop = () => wake?.();
    signal.addEventListener("abort", stop);
    const unsubscribe = overviewService.subscribe((snapshot) => {
      latest = snapshot;
      wake?.();
    });
    try {
      const initial = await overviewService.ensureSnapshot(paseo);
      latest ??= initial;
      while (!signal.aborted) {
        if (!latest) {
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
          wake = undefined;
          continue;
        }
        const next: HostProjectOverviewSnapshot = latest;
        latest = null;
        await push(next);
      }
    } finally {
      signal.removeEventListener("abort", stop);
      unsubscribe();
    }
  });
  server.handle(overviewMutateGoalRpc, async (input, { paseo }) => {
    await settingsReady;
    return overviewService.mutateGoal(input, paseo);
  });
  server.handle(overviewDispatchItemRpc, async (input, { paseo }) => {
    await settingsReady;
    return overviewService.dispatchExecutionItem(input, paseo);
  });
  server.handle(overviewSettleItemRpc, async (input, { paseo }) => {
    await settingsReady;
    return overviewService.settleExecutionItem(input, paseo);
  });
  server.handle(overviewResetBrakeRpc, async ({ projectKey }, { paseo }) => {
    await settingsReady;
    return overviewService.resetProjectBrake(projectKey, paseo);
  });
  server.handle(overviewVisionReadRpc, async ({ projectKey }) => {
    await settingsReady;
    return overviewService.readVision(projectKey);
  });
  server.handle(overviewVisionSaveRpc, async (input, { paseo }) => {
    await settingsReady;
    return overviewService.saveVision(input, paseo);
  });
  server.handle(overviewCaptureAddRpc, async (input, { paseo }) => {
    await settingsReady;
    return overviewService.addCapture(input, paseo);
  });
  server.handle(overviewCaptureUndoRpc, async ({ captureId }, { paseo }) => {
    await settingsReady;
    return overviewService.undoCapture(captureId, paseo);
  });

  server.handle(secretRuntimeSnapshotRpc, async ({ refreshCapabilities }, { paseo }) => {
    await settingsReady;
    return secretRuntime.getSnapshot(paseo, {
      refreshCapabilities: refreshCapabilities === true,
    });
  });
  server.handle(secretRuntimeEventsSub, async (_input, { paseo, push, signal }) => {
    await settingsReady;
    let dirty = true;
    let wake: (() => void) | undefined;
    const stop = () => wake?.();
    signal.addEventListener("abort", stop);
    const unsubscribe = secretRuntime.subscribe(() => {
      dirty = true;
      wake?.();
    });
    try {
      while (!signal.aborted) {
        if (!dirty) {
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
          wake = undefined;
          continue;
        }
        dirty = false;
        const next: HostSecretRuntimeSnapshot = await secretRuntime.getSnapshot(paseo);
        if (signal.aborted) break;
        await push(next);
      }
    } finally {
      signal.removeEventListener("abort", stop);
      unsubscribe();
    }
  });
  server.handle(secretActRpc, async (input, { paseo }) => {
    await settingsReady;
    return secretRuntime.handleAct(input, paseo);
  });
  server.handle(secretRevokeLeaseRpc, async ({ agentId }, { paseo }) => {
    secretRuntime.adoptPaseo(paseo);
    return secretRuntime.handleRevokeLease(agentId);
  });
  server.handle(secretProactiveTicketRpc, async ({ agentId }, { paseo }) => {
    await settingsReady;
    return secretRuntime.handleProactiveTicket(agentId, paseo);
  });
  server.handle(secretProactiveSubmitRpc, async (input, { paseo }) => {
    await settingsReady;
    return secretRuntime.handleProactiveSubmit(input, paseo);
  });
  server.handle(secretKeychainStatusRpc, async ({ refresh }, { paseo }) => {
    await settingsReady;
    return secretRuntime.handleKeychainStatus(refresh, paseo);
  });
  server.handle(secretKeychainTicketRpc, async (_, { paseo }) => {
    await settingsReady;
    return secretRuntime.handleKeychainTicket(paseo);
  });
  server.handle(secretKeychainSetRpc, async (input, { paseo }) => {
    await settingsReady;
    return secretRuntime.handleKeychainSet(input, paseo);
  });
  server.handle(secretKeychainClearRpc, async (_, { paseo }) => {
    await settingsReady;
    return secretRuntime.handleKeychainClear(paseo);
  });
  server.handle(secretListBwsRpc, async ({ refresh }, { paseo }) => {
    await settingsReady;
    return secretRuntime.handleListBws(refresh, paseo);
  });

  // A changed prompt on refresh reopens the session. Keep each generation's launch stable.
  const stopCreateBefore = server.addHook("agent.create.before", async ({ request }) => {
    if (request.config.internal || request.config.mcpServers?.paseo) return;
    return {
      ...request,
      metadata: {
        ...request.metadata,
        [CARD_GUIDANCE_KEY]: 1,
        [SECRET_GUIDANCE_KEY]: 1,
      },
    };
  });

  const stopOpenBefore = server.addHook("agent.open.before", async ({ request }, { paseo }) => {
    if (request.purpose === "history" || isHiddenHelperAgent(request)) return;
    await settingsReady;
    const workspaceId = request.workspaceId;
    if (workspaceId && request.reason === "create" && request.labels["paseo.schedule-run"]) {
      // Read the unbound run before the daemon records the agent. Never fail the open.
      const deadline = new AbortController();
      const timer = setTimeout(() => deadline.abort(), 1500);
      const nameWorkspace = async () => {
        const handle = paseo.workspaces.ref(workspaceId);
        const workspace = await handle.refresh();
        if (!workspace || workspace.id !== workspaceId || workspace.metadata?.[SCHEDULE_TITLE_KEY]) return;
        const title = await localScheduleTitle(request, undefined, workspace.title);
        if (!title || disposed || deadline.signal.aborted) return;
        const latest = await handle.refresh();
        if (!latest || latest.title !== workspace.title || latest.metadata?.[SCHEDULE_TITLE_KEY] ||
            disposed || deadline.signal.aborted) return;
        // A schedule edit must not turn older generated titles into apparent manual renames.
        await handle.setTitle(title);
        await handle.setMetadata({ [SCHEDULE_TITLE_KEY]: title });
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
    const withAsk = attachAskTool(
      request,
      askUserAsyncTool,
      secretRuntime.getPromptGuidance(request),
    );
    return secretRuntime.attachToAgentOpen(withAsk, paseo);
  });

  const stopCreateAfter = server.addHook("agent.create.after", async ({ agent }, { paseo }) => {
    adoptArchiveHost(paseo);
    if (!isHiddenHelperAgent(agent)) {
      inboxIndexer.scheduleRefresh(paseo, 150);
      overviewService.scheduleRefresh(paseo, 250);
    }
  });

  const stopTurnBefore = server.addHook(
    "agent.turn.before",
    async ({ agent, turnId }, { paseo }) => {
      secretRuntime.adoptPaseo(paseo);
      secretRuntime.onTurnBefore(agent.id, turnId);
      notices.cancelTurn(agent.id);
      await reconcileTurn(paseo, agent, turnId, false, undefined, makeCardCallbacks(paseo));
      inboxIndexer.invalidateAgent(agent.id);
      inboxIndexer.scheduleRefresh(paseo, 60);
    },
  );

  const stopTurnAfter = server.addHook(
    "agent.turn.after",
    async ({ agent, outcome, turnId }, { paseo }) => {
      adoptArchiveHost(paseo);
      secretRuntime.adoptPaseo(paseo);
      secretRuntime.onTurnAfter(agent.id);
      // Register failed-turn settle suppression before awaiting reconcileTurn so concurrent
      // snapshot refreshes cannot flash an unverified failure during smart-router takeover.
      if (outcome.kind === "failed") {
        const detectedLimit = detectRateLimitStop({
          outcome: { kind: "failed", error: outcome.error },
          errorMessages: [],
          closingAssistantText: "",
          nowMs: Date.now(),
        });
        const initialFailureKind: FailureKind | undefined = detectedLimit
          ? "rate_limit"
          : isVetoedRateLimitFailure({
                code: outcome.error?.code,
                message: outcome.error?.message,
              })
            ? "error"
            : undefined;
        notices.deferTurn(
          agent.id,
          turnId,
          "failed",
          paseo,
          FAILURE_SETTLE_DELAY_MS,
          outcome.error?.message,
          initialFailureKind,
        );
      }
      try {
        await reconcileTurn(paseo, agent, turnId, true, outcome.kind, makeCardCallbacks(paseo));
      } catch (error) {
        console.warn("Ask Inbox could not reconcile turn", agent.id, turnId, error);
      }
      const nativeReply = notices.releaseTurn(agent.id, turnId, outcome.kind === "completed");
      inboxIndexer.invalidateAgent(agent.id);
      inboxIndexer.scheduleRefresh(paseo, 40);
      overviewService.scheduleRefresh(paseo, 250);
      if (agent.parentAgentId) scheduleCleanup.requestRecheck(paseo);
      if (outcome.kind === "completed") {
        notices.cancelTurn(agent.id);
        try {
          if (!nativeReply) {
            const result = await notifier.onTurnCompleted(agent, turnId, paseo, () => {
              notices.deferTurn(agent.id, turnId, "completed", paseo, MAX_FAILURE_SETTLE_WAIT_MS);
            });
            if (result === "awaiting-reply") notices.deferTurn(agent.id, turnId, "completed", paseo, 500);
          }
        } catch {
          notices.deferTurn(agent.id, turnId, "completed", paseo, 500);
        }
        try {
          await scheduleCleanup.onTurnCompleted(agent, turnId, paseo);
        } catch (error) {
          console.warn("Ask Inbox schedule cleanup hook failed", agent.id, turnId, error);
        }
      }
    },
  );

  const stopClose = server.addHook("agent.close.after", async ({ agent }, { paseo }) => {
    secretRuntime.onAgentClosed(agent.id);
    if (agent.parentAgentId) scheduleCleanup.requestRecheck(paseo);
    notifier.cancelPermissionNotices(agent.id);
    notices.cancel(agent.id, undefined, true);
    inboxIndexer.invalidateAgent(agent.id);
    inboxIndexer.scheduleRefresh(paseo, 120);
    overviewService.scheduleRefresh(paseo, 250);
  });
  const stopArchive = server.addHook("agent.archive.after", async ({ agent }, { paseo }) => {
    secretRuntime.onAgentArchived(agent.id);
    if (agent.parentAgentId) scheduleCleanup.requestRecheck(paseo);
    notifier.cancelPermissionNotices(agent.id);
    notices.cancel(agent.id);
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
    overviewService.scheduleRefresh(paseo, 250);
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
      overviewService.scheduleRefresh(paseo, 250);
      await notifier.onPermissionRequested(agent, request, paseo);
    },
  );

  const stopPermissionAfter = server.addHook(
    "agent.permission.after",
    async ({ agent, requestId, resolution }, { paseo }) => {
      scheduleCleanup.requestRecheck(paseo);
      if (requestId) {
        notifier.cancelPermissionNotices(agent.id, requestId);
        notices.cancel(agent.id, requestId);
        const reqKey = `${agent.id}:${requestId}`;
        rememberPermissionResolution(reqKey, resolution);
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
      overviewService.scheduleRefresh(paseo, 250);
    },
  );

  return async () => {
    disposed = true;
    notifier.cancelPermissionNotices();
    notices.dispose();
    stopSettings();
    stopDraftReconcile();
    const draftsSaved = draftStore.dispose();
    // Settled cards load history, and history appends can still emit decision events.
    const settledSaved = settledCards.dispose()
      .then(() => historyStore.dispose())
      .then(() => decisionFeedbackStore.dispose());
    const annotationsSaved = annotationStore.dispose();
    overviewService.dispose();
    inboxIndexer.dispose();
    idleArchive.dispose();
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
    // A replacement worker may read persisted files as soon as shutdown resolves.
    await Promise.all([
      draftsSaved,
      settledSaved,
      annotationsSaved,
      secretRuntime.dispose(),
      disposeProjectless(),
    ]);
  };
}
