import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import type {
  PluginAccount,
  PluginCallOrigin,
  PluginHandlerContext,
  PluginHookAgent,
  PluginHookEvents,
  PluginHookPayload,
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
  finalizeOutboxStructuredCardDelivered,
  finalizeOutboxTextQuestionDelivered,
  isAutoBypassRemovalResolution,
  isSystemPermissionCancellation,
  markOutboxStructuredCardUncertain,
  placeSettledCards,
  reconcileTurn,
  recordResolvedPermissionHistory,
  resolveLegacyCard,
  restorePendingCards,
  retryCardSpinOff,
  rollbackOutboxStructuredCardFailed,
  rollbackOutboxTextQuestionFailed,
  sendTextQuestionViaOutbox,
  settleReportOnServer,
  verifyTextQuestionBeforeDispatch,
  type CardStateCallbacks,
} from "./server/card-state";
import { BotService } from "./server/bots/bot-service";
import { ServerDraftStore } from "./server/draft-store";
import { handoffErroredAgentToBot } from "./server/error-handoff";
import { readLinkedFile } from "./server/file-reader";
import { ServerHistoryStore } from "./server/history-store";
import { attachGoalConfirmTool, GoalConfirmService } from "./server/goal-confirm-service";
import { IdleArchiveCoordinator } from "./server/idle-archive";
import { InboxIndexer } from "./server/inbox-indexer";
import {
  ServerMessageOutbox,
  type AnnotationOutboxEntry,
} from "./server/message-outbox";
import { NoticeQueue } from "./server/notice-queue";
import { AskNotifier } from "./server/notifier";
import { ProjectOverviewService } from "./server/project-overview-service";
import {
  createProjectlessRemoteHosts,
  hasOwnerGradeAccount,
  isLivePluginWorkerRuntime,
} from "./server/projectless-paseo";
import { ScheduleCleanupCoordinator } from "./server/schedule-cleanup";
import { getRetainedRuns, listScheduleMeta, localScheduleTitle, SCHEDULE_TITLE_KEY } from "./server/schedule-meta";
import {
  SCHEDULE_OUTCOME_GUIDANCE_KEY,
  attachScheduleOutcomeTool,
  createScheduleOutcomeTool,
} from "./server/schedule-outcome-tool";
import { SecretRuntimeService } from "./server/secret-runtime/service";
import { ServerSettledCardStore } from "./server/settled-card-store";
import { readCardOrigin } from "./server/settled-cards";
import { formatSpinOffLabel, ServerSpinOffDispatcher } from "./server/spin-off-handoff";
import {
  FAILURE_SETTLE_DELAY_MS,
  MAX_FAILURE_SETTLE_WAIT_MS,
} from "./server/turn-failure-settle";
import { cardOpenedAt, isProvisionalSettledCard, type SettledCardChange } from "./shared/ask-card";
import { mergeAnnotationsWithComposerText } from "./shared/chat-annotations";
import type { AnnotationSessionEvent, ChatAnnotationEntry } from "./shared/chat-annotation-record";
import { buildStructuredCardFingerprint } from "./shared/drafts";
import type { HostGoalConfirmSnapshot } from "./shared/goal-confirm";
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
  tryParseAskInboxConfig,
  type AskInboxConfig,
} from "./shared/settings";
import { RsiAlertEmitter } from "./server/rsi-alert-emitter";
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
  botsArchiveRpc,
  botsArchiveTopicRpc,
  botsCreateRpc,
  botsDetectLegacyRpc,
  botsEnsureMainRpc,
  botsEventsSub,
  botsImportLegacyRpc,
  botsMarkViewedRpc,
  botsReadRuleFileRpc,
  botsRestoreRpc,
  botsRotateMainRpc,
  botsSnapshotRpc,
  botsUndoImportRpc,
  botsUpdateRpc,
  decisionFeedbackEventsSub,
  deleteDraftRpc,
  draftEventsSub,
  goalConfirmCancelIntentRpc,
  goalConfirmClaimDispatchRpc,
  goalConfirmCommitIntentRpc,
  goalConfirmDismissRpc,
  goalConfirmEventsSub,
  goalConfirmRecordPartialRpc,
  goalConfirmSaveDraftRpc,
  goalConfirmSettleRpc,
  goalConfirmSnapshotRpc,
  goalConfirmStatusRpc,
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
  overviewGoalConfirmBatchRpc,
  overviewGoalConfirmBatchStatusRpc,
  overviewGoalConfirmCancelBatchRpc,
  overviewMutateGoalRpc,
  overviewResetBrakeRpc,
  overviewSettleItemRpc,
  overviewSnapshotRpc,
  overviewVisionReadRpc,
  overviewVisionSaveRpc,
  readLinkedFileRpc,
  resolveAskCardRpc,
  resolveUncertainOutboxRpc,
  respondPermissionRpc,
  restoreFailedAnnotationsRpc,
  restorePendingCardsRpc,
  retryCardSpinOffRpc,
  retryFailedAnnotationsRpc,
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
  sendAnnotationsRpc,
  sendTextQuestionRpc,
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

// Subscribe before loading. Full snapshots can supersede one another while the client is busy.
async function streamLatestSnapshot<T extends { revision: number }>(
  { signal, push }: { signal: AbortSignal; push: (snapshot: T) => Promise<void> },
  subscribe: (publish: (snapshot: T) => void) => () => void,
  load: () => Promise<T>,
) {
  let latest: T | null = null;
  let wake: (() => void) | undefined;
  const stop = () => wake?.();
  const publish = (snapshot: T) => {
    if (!latest || snapshot.revision > latest.revision) latest = snapshot;
    wake?.();
  };
  const unsubscribe = subscribe(publish);
  signal.addEventListener("abort", stop);
  try {
    publish(await load());
    while (!signal.aborted) {
      if (!latest) {
        await new Promise<void>(resolve => { wake = resolve; });
        wake = undefined;
        continue;
      }
      const next: T = latest;
      latest = null;
      await push(next);
    }
  } finally {
    signal.removeEventListener("abort", stop);
    unsubscribe();
  }
}

export default function contribute(server: PluginServerContext) {
  const hostServerIdInitial =
    typeof server.host?.id === "string" && server.host.id.trim() ? server.host.id.trim() : undefined;
  const remoteProjectless = createProjectlessRemoteHosts({
    pluginId: "paseo-ask-inbox",
    hostServerId: hostServerIdInitial,
  });
  const settings =
    typeof server.registerSettings === "function"
      ? server.registerSettings(askInboxSettings)
      : null;
  let currentConfig: AskInboxConfig = DEFAULT_ASK_INBOX_CONFIG;
  const getConfig = () => currentConfig;
  const hasNativeServerPaseo = Boolean(server.paseo);
  const rawServerPaseo = server.paseo ?? null;
  let servicePaseo: PluginHandlerContext["paseo"] | null = rawServerPaseo
    ? remoteProjectless.wrapPaseo(rawServerPaseo)
    : null;
  let hostServerId: string | undefined = hostServerIdInitial;
  const resolveHostServerId = async (paseo: PluginHandlerContext["paseo"]) => {
    if (hostServerId) return hostServerId;
    const listed = await paseo.hosts.list().catch(() => null);
    if (listed?.self?.serverId) hostServerId = listed.self.serverId;
    return hostServerId;
  };
  const isOwnerCaller = (
    ctx: Pick<PluginHandlerContext, "paseo"> & {
      readonly account?: PluginAccount;
      readonly origin?: PluginCallOrigin;
    },
  ): boolean => {
    if (ctx.account !== undefined || ctx.origin !== undefined) {
      return hasOwnerGradeAccount(ctx.account, ctx.origin);
    }
    // Unit-test harnesses that omit `ctx.account` distinguish owner vs non-owner by sharing `server.paseo`.
    return (
      !isLivePluginWorkerRuntime() &&
      Boolean(servicePaseo && (ctx.paseo === servicePaseo || ctx.paseo === rawServerPaseo))
    );
  };
  // Strictly for unit-test harnesses that omit `server.paseo`; no-op on live Paseo >=0.22.5.
  const ensureServicePaseo = (candidate?: PluginHandlerContext["paseo"] | null) => {
    if (!hasNativeServerPaseo && !servicePaseo && candidate) {
      servicePaseo = remoteProjectless.wrapPaseo(candidate);
      idleArchive.adopt(servicePaseo);
      scheduleCleanup.adopt(servicePaseo);
      secretRuntime.adoptPaseo(servicePaseo);
      messageOutbox.adoptPaseo(servicePaseo);
      spinOffDispatcher.adoptPaseo(servicePaseo);
      void prepareBots(servicePaseo);
    }
    return servicePaseo ?? candidate ?? null;
  };

  const resolvedDataDir =
    typeof server.dataDir === "string" && server.dataDir.trim()
      ? server.dataDir.trim()
      : join(process.env.PASEO_HOME?.trim() || join(homedir(), ".paseo"), "plugin-data", "paseo-ask-inbox");

  let runtimeAlertsInvalid = false;
  const rsiAlerts = new RsiAlertEmitter({
    pluginId: "paseo-ask-inbox",
    dataDir: resolvedDataDir,
    getConfig: () => currentConfig.runtimeAlerts,
    isConfigInvalid: () => runtimeAlertsInvalid,
    getPaseo: () => servicePaseo,
    getSelfServerId: async () => (servicePaseo ? (await resolveHostServerId(servicePaseo)) ?? null : hostServerId ?? null),
  });
  void rsiAlerts.recoverPendingClaims().catch(() => {});

  const botService = new BotService({
    dataDir: resolvedDataDir,
    getHostIdentity: () => ({
      serverId: hostServerId ?? server.host?.id ?? "local",
      hostLabel: server.host?.label?.trim() || hostServerId || "Local",
    }),
    getConfig,
    onHealthAlert: (ev) => {
      if (disposed) return;
      if (ev.kind === "corrupt_bots") {
        void rsiAlerts
          .recordImmediate({
            eventClass: "hard_invariant_breach",
            code: "state_corruption",
            detailCode: "corrupt_bots",
            domainKey: "bots.json",
            dedupeKey: "corrupt_bots",
          })
          .catch(() => {});
      } else {
        void rsiAlerts
          .recordControlPlaneFailure({
            code: "bot_bootstrap_failed",
            attemptId: ev.attemptId,
            domainKey: "bot_bootstrap",
            detailCode: "timeout",
          })
          .catch(() => {});
      }
    },
  });

  const prepareBots = async (paseo: PluginHandlerContext["paseo"]) => {
    await botService.recoverPendingRotations(paseo).catch(() => {});
    await botService.bindWorkspaces(paseo).catch(() => {});
  };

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
  const overviewService = new ProjectOverviewService({
    getConfig,
    persistentPaseo: servicePaseo,
  });
  const goalConfirmService = new GoalConfirmService({
    getServerId: () => hostServerId,
    onCorruptStore: () => {
      if (disposed) return;
      void rsiAlerts
        .recordImmediate({
          eventClass: "hard_invariant_breach",
          code: "state_corruption",
          detailCode: "goal_confirm_store",
          domainKey: "goal-confirm-cards.json",
          dedupeKey: "goal-confirm-corrupt",
        })
        .catch(() => {});
    },
    onCardPosted: (card, paseo) => {
      inboxIndexer.invalidateAgent(card.agentId);
      inboxIndexer.scheduleRefresh(servicePaseo ?? paseo, 30);
      void server.notifications
        ?.send({
          title: `待确认项目目标 · ${card.reviewLabel}`,
          body: `${card.items.length} 项需逐条点选确认`,
        })
        .catch(() => {});
    },
  });
  const confirmProjectGoalsTool = goalConfirmService.createTool();
  let triggerAnnotationIndexRefresh = () => {};
  const annotationStore = new ServerAnnotationStore({
    getServerId: () => hostServerId,
    onPendingAgentsChanged: () => triggerAnnotationIndexRefresh(),
  });
  let isWorkspaceArchiving = (_workspaceId: string | null | undefined) => false;
  const buildSentAnnotationEntries = (
    entry: AnnotationOutboxEntry,
    status: ChatAnnotationEntry["deliveryStatus"],
    error?: string,
  ): ChatAnnotationEntry[] =>
    entry.sourceDrafts.map((draft, idx) => ({
      ...draft,
      serverId: hostServerId ?? draft.serverId,
      agentId: entry.agentId,
      id: entry.sentIds[idx] ?? `sent-${entry.id}-${idx}`,
      sentAt: entry.sentAt,
      updatedAt: Math.max(Date.now(), entry.sentAt, draft.updatedAt + 1),
      outboxId: entry.id,
      ...(status !== undefined ? { deliveryStatus: status } : {}),
      ...(error !== undefined ? { deliveryError: error } : {}),
      deliveryRevision: entry.revision,
      ...(entry.mergedComposerText ? { hasMergedComposer: true } : {}),
    }));

  const notifyDeliveryIssue = (key: string, title: string, body: string) => {
    void server.notifications
      ?.send({
        key,
        title,
        body: body.slice(0, 240),
      })
      .catch(() => {});
  };

  let settingsReady: Promise<void> | undefined;
  const spinOffDispatcher = new ServerSpinOffDispatcher({
    filePath: join(resolvedDataDir, "spin-off-dispatches.json"),
    getConfig,
    waitReady: () => settingsReady ?? Promise.resolve(),
    onCorruptQuarantine: () => {
      if (disposed) return;
      void rsiAlerts
        .recordImmediate({
          eventClass: "hard_invariant_breach",
          code: "state_corruption",
          detailCode: "spin_off_ledger",
          domainKey: "spin-off-dispatches.json",
          dedupeKey: "spin-off-corrupt",
        })
        .catch(() => {});
    },
    onDispatchUpdated: async ({ agentId, cardId, openedAt, dispatch, topic, agentTitle }) => {
      await Promise.all([
        settledCards.applySpinOffDispatch(agentId, cardId, openedAt, dispatch).catch(() => false),
        historyStore.applySpinOffDispatch(agentId, cardId, openedAt, dispatch).catch(() => false),
      ]);
      if (dispatch.status === "sent") {
        void rsiAlerts.recordControlPlaneSuccess("bot_handoff_failed", "spin_off").catch(() => {});
      } else if (dispatch.status === "failed") {
        const label = formatSpinOffLabel(topic).slice(0, 80);
        notifyDeliveryIssue(
          `spinoff:failed:${agentId}:${cardId}:${openedAt}`,
          agentTitle ? `延伸议题交办失败 · ${agentTitle}` : "延伸议题交办失败",
          `${label}：${dispatch.error || "请打开原卡片重试交办"}`,
        );
        const errMsg = dispatch.error ?? "";
        if (!/已归档|已取消/.test(errMsg)) {
          void rsiAlerts
            .recordControlPlaneFailure({
              code: "bot_handoff_failed",
              attemptId: `${agentId}:${cardId}:${openedAt}`,
              domainKey: "spin_off",
              detailCode: "spin_off_failed",
              error: errMsg,
              origin: { agentId, title: agentTitle },
            })
            .catch(() => {});
        }
      }
    },
  });

  const messageOutbox: ServerMessageOutbox = new ServerMessageOutbox({
    handlers: {
      isWorkspaceArchiving: (wsId) => isWorkspaceArchiving(wsId),
      verifyBeforeDispatch: async (entry, agent, paseo) => {
        if (entry.kind === "text-question") {
          return verifyTextQuestionBeforeDispatch(entry, agent, paseo);
        }
        return { ok: true };
      },
      onDelivered: async (entry, paseo) => {
        void rsiAlerts.recordControlPlaneSuccess("outbox_delivery_failed", entry.kind).catch(() => {});
        const api = servicePaseo ?? paseo;
        if (entry.kind === "structured-card") {
          await finalizeOutboxStructuredCardDelivered(entry, api, makeCardCallbacks(api));
          return;
        }
        if (entry.kind === "text-question") {
          await finalizeOutboxTextQuestionDelivered(entry, api, makeCardCallbacks(api));
          return;
        }
        await resolveHostServerId(api);
        await annotationStore.applyTrusted(entry.agentId, {
          upserts: buildSentAnnotationEntries(entry, undefined, undefined),
          deletes: [],
        });
        if (entry.reportTarget) {
          await settleReportOnServer(
            {
              agentId: entry.agentId,
              action: "replied",
              replyAtIso: entry.reportTarget.replyAtIso,
              ...(entry.reportTarget.cursor ? { cursor: entry.reportTarget.cursor } : {}),
              ...(entry.reportTarget.reportTitle ? { reportTitle: entry.reportTarget.reportTitle } : {}),
              ...(entry.reportTarget.reportSummary
                ? { reportSummary: entry.reportTarget.reportSummary }
                : {}),
              ...(entry.reportTarget.reportText ? { reportText: entry.reportTarget.reportText } : {}),
            },
            api,
            makeCardCallbacks(api),
          ).catch(() => {});
        }
      },
      onFailed: async (entry, paseo) => {
        const errText = entry.deliveryError ?? "";
        if (!/会话已归档|未发送/.test(errText)) {
          void rsiAlerts
            .recordControlPlaneFailure({
              code: "outbox_delivery_failed",
              attemptId: entry.id,
              domainKey: entry.kind,
              detailCode: entry.kind,
              error: errText,
              origin: { agentId: entry.agentId },
            })
            .catch(() => {});
        }
        const api = servicePaseo ?? paseo;
        if (entry.kind === "structured-card") {
          await rollbackOutboxStructuredCardFailed(entry, api, makeCardCallbacks(api));
          return;
        }
        if (entry.kind === "text-question") {
          await rollbackOutboxTextQuestionFailed(entry, api, makeCardCallbacks(api));
          return;
        }
        await resolveHostServerId(api);
        const reason = entry.deliveryError || "批注发送失败，请重试";
        await annotationStore.applyTrusted(entry.agentId, {
          upserts: buildSentAnnotationEntries(entry, "failed", reason),
          deletes: [],
        });
        notifyDeliveryIssue(`outbox:annotation:failed:${entry.id}`, "批注未送达", reason);
      },
      onUncertain: async (entry, paseo) => {
        const api = servicePaseo ?? paseo;
        const reason = entry.deliveryError || "回执尚未确认，暂不自动重发";
        if (entry.kind === "structured-card") {
          await markOutboxStructuredCardUncertain(entry, api, makeCardCallbacks(api));
          return;
        }
        if (entry.kind === "text-question") {
          inboxIndexer.unacceptTextQuestion(entry.agentId, entry.fingerprint);
          notifyDeliveryIssue(`outbox:text:uncertain:${entry.id}`, "回复回执待确认", reason);
          return;
        }
        await resolveHostServerId(api);
        await annotationStore.applyTrusted(entry.agentId, {
          upserts: buildSentAnnotationEntries(entry, "uncertain", reason),
          deletes: [],
        });
        notifyDeliveryIssue(`outbox:annotation:uncertain:${entry.id}`, "批注回执待确认", reason);
      },
      verifyUncertainProjection: async (entry) => {
        if (entry.kind !== "structured-card") return true;
        const list = await settledCards.list(entry.agentId);
        const existing = list.find(
          (c) => c.cardId === entry.cardId && cardOpenedAt(c) === entry.openedAt,
        );
        if (!existing) return false;
        if (!isProvisionalSettledCard(existing)) return true;
        return (
          existing.deliveryStatus === "uncertain" &&
          existing.deliveryAttemptId === entry.id
        );
      },
      onCorruptQuarantine: () => {
        if (disposed) return;
        void rsiAlerts
          .recordImmediate({
            eventClass: "hard_invariant_breach",
            code: "state_corruption",
            detailCode: "message_outbox",
            domainKey: "message-outbox.json",
            dedupeKey: "message-outbox-corrupt",
          })
          .catch(() => {});
      },
      onAnnotationRetried: async (entry, paseo) => {
        await resolveHostServerId(servicePaseo ?? paseo);
        await annotationStore.applyTrusted(entry.agentId, {
          upserts: buildSentAnnotationEntries(entry, "delivering", undefined),
          deletes: [],
        });
      },
      onTextQuestionRetried: (entry) => {
        inboxIndexer.acceptTextQuestion(entry.agentId, entry.fingerprint);
      },
      onAnnotationRestored: async (entry, paseo) => {
        await resolveHostServerId(servicePaseo ?? paseo);
        const maxDraftUpdatedAt = entry.sourceDrafts.reduce(
          (max, draft) => Math.max(max, draft.updatedAt),
          0,
        );
        const restoreTs = Math.max(entry.updatedAtMs, entry.sentAt + 1, maxDraftUpdatedAt + 2);
        const serverId = hostServerId ?? entry.sourceDrafts[0]?.serverId ?? "local";
        // Deterministic draft IDs and timestamps per (outboxId, revision, idx) keep crash/reload
        // replay strictly idempotent while preserving subsequent user edits and deletes (LWW).
        const upserts: ChatAnnotationEntry[] = entry.sourceDrafts.map((draft, idx) => {
          const digest = createHash("sha256")
            .update(`${entry.id}:${entry.revision}:${idx}`)
            .digest("hex")
            .slice(0, 16);
          return {
            id: `note-restored-${digest}-${idx}`,
            serverId,
            agentId: entry.agentId,
            messageKey: draft.messageKey,
            messageOrder: draft.messageOrder,
            blockId: draft.blockId,
            blockIndex: draft.blockIndex,
            blockKind: draft.blockKind,
            quoteText: draft.quoteText,
            fullBlockQuoteText: draft.fullBlockQuoteText,
            isPartialQuote: draft.isPartialQuote,
            ...(draft.quoteStart !== undefined ? { quoteStart: draft.quoteStart } : {}),
            note: draft.note,
            createdAt: restoreTs + idx,
            updatedAt: restoreTs,
          };
        });
        const deletes = entry.sentIds.map((id) => ({ id, deletedAt: restoreTs }));
        const applied = await annotationStore.applyTrusted(entry.agentId, { upserts, deletes });
        return { upserts: applied.upserts, deletes: applied.deletes };
      },
      onAbandoned: async (entry, paseo) => {
        const api = servicePaseo ?? paseo;
        if (entry.kind === "structured-card") {
          await rollbackOutboxStructuredCardFailed(entry, api, makeCardCallbacks(api));
          return;
        }
        if (entry.kind === "text-question") {
          await rollbackOutboxTextQuestionFailed(entry, api, makeCardCallbacks(api));
          return;
        }
        await resolveHostServerId(api);
        await annotationStore.applyTrusted(entry.agentId, {
          upserts: buildSentAnnotationEntries(
            entry,
            "failed",
            entry.deliveryError || "已放弃未确认投递，可重试或还原草稿",
          ),
          deletes: [],
        });
      },
    },
  });
  const inboxIndexer: InboxIndexer = new InboxIndexer({
    getConfig,
    persistentPaseo: servicePaseo,
    loadSchedules: (forceRefresh) => listScheduleMeta(forceRefresh, servicePaseo),
    getPendingAnnotationAgentIds: () => annotationStore.listPendingAgentIds(),
    getPendingGoalConfirmCards: () => goalConfirmService.listPendingCardsSummary(),
    ensureOutboxLoaded: () => messageOutbox.ensureLoaded(),
    hasActiveForCard: (agentId, cardId) => messageOutbox.hasActiveForCard(agentId, cardId),
    listUncertainTextQuestions: () => messageOutbox.listUncertainTextQuestions(),
    getTextQuestionDeliveryFailure: (agentId, fp) =>
      messageOutbox.getLatestTextQuestionFailure(agentId, fp),
    waitForReply: (agent, id) =>
      notifier.readingAsyncQuestion(agent.id, id) ||
      notices.waitingForReply(agent.id, id, agent.status, agent.activeTurn?.turnId),
    isSettlingFailure: (agentId) => notices.isSettlingFailure(agentId),
    isClaimReleased: (agentId, claimKey) => notices.isClaimReleased(agentId, claimKey),
    onPublished: (snapshot, paseo) => notices.published(snapshot, servicePaseo ?? paseo),
  });
  const notifier = new AskNotifier((notice, paseo) => notices.enqueue(notice, servicePaseo ?? paseo));
  const notices: NoticeQueue = new NoticeQueue(server.notifications, inboxIndexer, notifier);
  const secretRuntime = new SecretRuntimeService({
    getConfig,
    notifications: server.notifications,
    isWorkspaceArchiving: (workspaceId) => isWorkspaceArchiving(workspaceId),
    onAlertEvent: (ev) => {
      if (disposed) return;
      if (ev.ok) {
        void rsiAlerts.recordControlPlaneSuccess("secret_runtime_failed", ev.detailCode).catch(() => {});
      } else {
        void rsiAlerts
          .recordControlPlaneFailure({
            code: "secret_runtime_failed",
            attemptId: ev.attemptId,
            domainKey: ev.detailCode,
            detailCode: ev.detailCode,
          })
          .catch(() => {});
      }
    },
  });
  const archiveReaders = {
    getInboxSnapshot: async (paseo: PluginHandlerContext["paseo"]) => {
      const api = servicePaseo ?? paseo;
      const snapshot = await inboxIndexer.getSnapshot(api, { force: true });
      const health = inboxIndexer.getLastScanHealth();
      return {
        snapshot,
        incomplete: health.incomplete,
        failedAgentIds: health.failedAgentIds,
      };
    },
    getPendingAnnotationState: async () => {
      try {
        const [annotationIds, goalConfirmIds] = await Promise.all([
          annotationStore.listPendingAgentIds(),
          goalConfirmService.listPendingAgentIds(),
        ]);
        const merged = Array.from(new Set([...annotationIds, ...goalConfirmIds]));
        return { readable: !annotationStore.hasPendingIndexErrors(), agentIds: merged };
      } catch {
        return { readable: false, agentIds: [] };
      }
    },
    getActiveSecretState: async () => secretRuntime.getActiveBlockerState(),
    getActiveOutboxState: async () => messageOutbox.getActiveBlockerState(),
    getProtectedBotWorkspaceIds: () => botService.getProtectedWorkspaceIds(),
  };
  const scheduleCleanup = new ScheduleCleanupCoordinator({
    getHostServerId: resolveHostServerId,
    getRuns: async id => {
      await settingsReady;
      return getRetainedRuns(id, undefined, currentConfig.localScheduleWorkspaceTitles, servicePaseo);
    },
    getOptOutLabel: () => currentConfig.idleArchiveOptOutLabel,
    ...archiveReaders,
  });
  const idleArchive = new IdleArchiveCoordinator({
    dataDir: resolvedDataDir,
    getConfig,
    ...archiveReaders,
    beforeSweep: paseo => scheduleCleanup.reconcile(servicePaseo ?? paseo),
    onCorruptScheduleAbort: (consecutiveAborts, offendingFiles) => {
      if (disposed) return;
      void rsiAlerts
        .recordImmediate({
          eventClass: "hard_invariant_breach",
          code: "aborted_corrupt_schedule",
          detailCode: `consecutive_${consecutiveAborts}`,
          domainKey: "idle_archive",
          dedupeKey: `aborted:${offendingFiles.join(",")}`,
        })
        .catch(() => {});
    },
    onSweepHealthy: () => {
      if (disposed) return;
      void rsiAlerts.recordControlPlaneSuccess("aborted_corrupt_schedule", "idle_archive").catch(() => {});
      void rsiAlerts.observeProcessMemory().catch(() => {});
    },
  });
  isWorkspaceArchiving = (workspaceId) =>
    idleArchive.isWorkspaceArchiving(workspaceId) || scheduleCleanup.isWorkspaceArchiving(workspaceId);
  if (servicePaseo) {
    idleArchive.adopt(servicePaseo);
    scheduleCleanup.adopt(servicePaseo);
    secretRuntime.adoptPersistentPaseo(servicePaseo);
    messageOutbox.adoptPaseo(servicePaseo);
    spinOffDispatcher.adoptPaseo(servicePaseo);
    void messageOutbox.recover(servicePaseo).catch(() => {});
    void prepareBots(servicePaseo);
  }
  triggerAnnotationIndexRefresh = () => inboxIndexer.scheduleRefreshIfKnown(80);
  type PermissionRequest = PluginHookPayload<"agent.permission.before">["request"];
  let permissionEventSeq = 0;
  const pendingPermissionRequests = new Map<
    string,
    { readonly request: PermissionRequest; readonly seq: number }
  >();
  type PermissionResolution = PluginHookEvents["agent.permission.after"]["resolution"];
  type PermissionAgentLike = Pick<PluginHookAgent, "id"> & Partial<PluginHookAgent>;
  const recentPermissionResolutions = new Map<
    string,
    {
      readonly resolution: PermissionResolution;
      readonly agent: PermissionAgentLike;
      readonly resolvedAtMs: number;
    }
  >();
  const handledPermissionHistoryKeys = new Set<string>();
  const inFlightPermissionHistoryKeys = new Set<string>();
  const permissionResolutionWaiters = new Map<
    string,
    Set<(resolution: PermissionResolution) => void>
  >();
  const rememberPermissionResolution = (
    reqKey: string,
    resolution: PermissionResolution,
    agent: PermissionAgentLike,
  ) => {
    const now = Date.now();
    const existing = recentPermissionResolutions.get(reqKey);
    // Prefer richer hook agent metadata when merging cross-channel resolution events.
    const mergedAgent: PermissionAgentLike = {
      ...(existing?.agent ?? {}),
      ...agent,
      id: agent.id || existing?.agent.id || "",
      workspaceId: agent.workspaceId ?? existing?.agent.workspaceId ?? null,
      parentAgentId: agent.parentAgentId ?? existing?.agent.parentAgentId ?? null,
      provider: agent.provider || existing?.agent.provider || "",
      cwd: agent.cwd || existing?.agent.cwd || "",
      title: agent.title ?? existing?.agent.title ?? null,
      background: agent.background ?? existing?.agent.background ?? false,
      metadata: Object.keys(agent.metadata ?? {}).length > 0 ? agent.metadata : (existing?.agent.metadata ?? {}),
    };
    recentPermissionResolutions.set(reqKey, { resolution, agent: mergedAgent, resolvedAtMs: now });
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
    if (state.status === "ready" && state.values) {
      const parsed = tryParseAskInboxConfig(state.values);
      currentConfig = parsed.config;
      runtimeAlertsInvalid = parsed.runtimeAlertsInvalid;
    } else {
      currentConfig = DEFAULT_ASK_INBOX_CONFIG;
      runtimeAlertsInvalid = false;
    }
    void rsiAlerts.syncConfigHealth().catch(() => {});
    inboxIndexer.invalidateAllForSettingsChange();
    historyStore.invalidateHostIdentity();
    overviewService.invalidate();
    idleArchive.onSettingsChanged();
    secretRuntime.onSettingsChanged();
    botService.onSettingsChanged();
  };

  settingsReady = settings?.read().then(applySettingsState).catch(() => {});
  if (servicePaseo) {
    void spinOffDispatcher.recover(servicePaseo).catch(() => {});
  }

  const stopSettings = settings
    ? settings.subscribe((state) => {
        applySettingsState(state);
      })
    : () => {};

  const stopDraftReconcile = inboxIndexer.subscribe((snapshot) => {
    if (snapshot.serverId) hostServerId = snapshot.serverId;
    const activeFingerprints = new Set(snapshot.items.map((item) => item.fingerprint));
    void draftStore.reconcileWithActiveFingerprints(activeFingerprints, snapshot.serverId).catch(() => {});
    if (!disposed) {
      void rsiAlerts.observeProcessMemory().catch(() => {});
    }
  });

  const getScheduleName = (scheduleId: string) => inboxIndexer.getScheduleName(scheduleId);
  const clearCard = (agentId: string, cardId: string, paseo: PluginHandlerContext["paseo"]) => {
    notices.cancelCard(agentId, cardId);
    void draftStore.deleteStructuredCard(agentId, cardId, servicePaseo ?? paseo).catch(() => {});
  };
  const makeCardCallbacks = (
    paseo: Parameters<typeof restorePendingCards>[0],
    options: { readonly allowBackgroundService?: boolean; readonly useAsyncOutbox?: boolean } = {},
  ): CardStateCallbacks => {
    const allowBg = options.allowBackgroundService ?? true;
    const bgPaseo = allowBg ? (servicePaseo ?? paseo) : undefined;
    return {
    settledCards,
    ...(allowBg ? { outbox: messageOutbox, spinOffDispatcher } : {}),
    ...(bgPaseo ? { backgroundPaseo: bgPaseo } : {}),
    allowBackgroundService: allowBg,
    useAsyncOutbox: allowBg ? (options.useAsyncOutbox ?? true) : false,
    isWorkspaceArchiving: (wsId) => isWorkspaceArchiving(wsId),
    onCardAccepted: (agentId, cardId) => {
      notices.cancelCard(agentId, cardId);
      inboxIndexer.acceptCard(agentId, cardId);
    },
    onCardSettled: (agentId, cardId, status) => {
      if (bgPaseo) {
        scheduleCleanup.requestRecheck(bgPaseo);
        clearCard(agentId, cardId, bgPaseo);
      } else {
        notices.cancelCard(agentId, cardId);
        void draftStore.deleteStructuredCard(agentId, cardId, paseo).catch(() => {});
      }
      if (status === "superseded") inboxIndexer.acceptCard(agentId, cardId);
      inboxIndexer.invalidateAgent(agentId);
      if (bgPaseo) inboxIndexer.scheduleRefresh(bgPaseo, 30);
    },
    onCardDeliveryFailed: async (agentId, cardId, error, draftPayload, agentTitle) => {
      if (draftPayload) {
        const draftApi = bgPaseo ?? paseo;
        const serverId = await draftStore.resolveServerId(draftApi);
        await draftStore
          .restoreAfterFailure(
            {
              fingerprint: buildStructuredCardFingerprint(serverId, agentId, cardId),
              agentId,
              payload: draftPayload,
            },
            draftApi,
          )
          .catch(() => {});
      }
      inboxIndexer.unacceptCard(agentId, cardId);
      notifyDeliveryIssue(
        `outbox:card:failed:${agentId}:${cardId}`,
        agentTitle ? `回复未送达 · ${agentTitle}` : "回复未送达",
        error,
      );
    },
    onCardDeliveryUncertain: (_agentId, cardId, error, agentTitle) => {
      notifyDeliveryIssue(
        `outbox:card:uncertain:${cardId}`,
        agentTitle ? `回复回执待确认 · ${agentTitle}` : "回复回执待确认",
        error,
      );
    },
    onTextQuestionAccepted: (agentId, fingerprint) => {
      inboxIndexer.acceptTextQuestion(agentId, fingerprint);
    },
    onTextQuestionDeliveryFailed: async (agentId, fingerprint, error, draftPayload, agentTitle) => {
      if (draftPayload) {
        await draftStore
          .restoreAfterFailure(
            {
              fingerprint,
              agentId,
              payload: draftPayload,
            },
            bgPaseo ?? paseo,
          )
          .catch(() => {});
      }
      inboxIndexer.unacceptTextQuestion(agentId, fingerprint);
      notifyDeliveryIssue(
        `outbox:text:failed:${fingerprint}`,
        agentTitle ? `回复未送达 · ${agentTitle}` : "回复未送达",
        error,
      );
    },
    onErrorCleared: (agentId) => {
      inboxIndexer.clearTrackedError(agentId);
      void draftStore.deleteForAgent(agentId, ["error"], bgPaseo ?? paseo).catch(() => {});
    },
    onReportSettled: (agentId) => {
      inboxIndexer.clearTrackedReport(agentId);
      inboxIndexer.invalidateAgent(agentId);
      if (bgPaseo) inboxIndexer.scheduleRefresh(bgPaseo, 40);
    },
    onTextQuestionSettled: (agentId, fingerprint) => {
      if (bgPaseo) scheduleCleanup.requestRecheck(bgPaseo);
      inboxIndexer.clearTrackedTextQuestion(agentId);
      void draftStore.delete(fingerprint, undefined, bgPaseo ?? paseo).catch(() => {});
      inboxIndexer.invalidateAgent(agentId);
      if (bgPaseo) inboxIndexer.scheduleRefresh(bgPaseo, 40);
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
  };
  };

  let restoreInFlight: Promise<{ failed: number }> | null = null;
  let lastRestoreAtMs = 0;
  let lastRestoreResult: { failed: number } = { failed: 0 };

  const runCoalescedRestore = async (paseo: Parameters<typeof restorePendingCards>[0]) => {
    const bgPaseo = servicePaseo ?? paseo;
    const now = Date.now();
    if (restoreInFlight) return restoreInFlight;
    if (
      lastRestoreAtMs > 0 &&
      now - lastRestoreAtMs < RESTORE_COOLDOWN_MS &&
      lastRestoreResult.failed === 0 &&
      !messageOutbox.hasPendingProjections()
    ) {
      return lastRestoreResult;
    }
    const run = (async () => {
      await settingsReady;
      await messageOutbox.recover(bgPaseo).catch(() => {});
      await spinOffDispatcher.recover(bgPaseo).catch(() => {});
      const result = await restorePendingCards(paseo, makeCardCallbacks(bgPaseo));
      lastRestoreAtMs = Date.now();
      lastRestoreResult = result;
      inboxIndexer.scheduleRefresh(bgPaseo, 80);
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
      const bgPaseo = servicePaseo ?? paseo;
      inboxIndexer.invalidateAgent(agentId);
      inboxIndexer.scheduleRefresh(bgPaseo, 30);
    },
    (paseo) => makeCardCallbacks(servicePaseo ?? paseo),
  );
  const scheduleOutcomeTool = createScheduleOutcomeTool((agentId, paseo) => {
    const bgPaseo = servicePaseo ?? paseo;
    inboxIndexer.invalidateAgent(agentId);
    inboxIndexer.scheduleRefresh(bgPaseo, 30);
  });

  // readLinkedFileRpc and listSchedulesMetaRpc stay strictly caller-scoped.
  server.handle(readLinkedFileRpc, (input, { paseo }) =>
    readLinkedFile(input, { paseo, extraAllowedRoots: currentConfig.extraAllowedRoots }),
  );
  server.handle(listSchedulesMetaRpc, async (_, ctx) => ({
    schedules: await listScheduleMeta(false, ctx.paseo),
  }));
  server.handle(restorePendingCardsRpc, async (_, ctx) => {
    const isOwner = isOwnerCaller(ctx);
    if (isOwner) {
      const bgPaseo = ensureServicePaseo(ctx.paseo) ?? ctx.paseo;
      return runCoalescedRestore(bgPaseo);
    }
    await settingsReady;
    return restorePendingCards(
      ctx.paseo,
      makeCardCallbacks(ctx.paseo, { allowBackgroundService: false }),
    );
  });
  server.handle(inboxSnapshotRpc, async ({ refresh }, ctx) => {
    if (isOwnerCaller(ctx)) ensureServicePaseo(ctx.paseo);
    return inboxIndexer.getSnapshot(remoteProjectless.wrapCallerPaseo(ctx), { force: refresh === true });
  });
  server.handle(inboxEventsSub, async (_input, ctx) => {
    const isOwner = isOwnerCaller(ctx);
    const bgPaseo = isOwner ? (ensureServicePaseo(ctx.paseo) ?? ctx.paseo) : null;
    const reqPaseo = remoteProjectless.wrapCallerPaseo(ctx);
    return streamLatestSnapshot(ctx, publish => inboxIndexer.subscribe(publish), async () => {
      const initial = await inboxIndexer.ensureSnapshot(reqPaseo);
      if (bgPaseo && inboxIndexer.isStale()) inboxIndexer.scheduleRefresh(bgPaseo, 30);
      return initial;
    });
  });
  server.handle(actOnAskCardRpc, async (input, ctx) => {
    const isOwner = isOwnerCaller(ctx);
    const bgPaseo = isOwner ? (ensureServicePaseo(ctx.paseo) ?? ctx.paseo) : null;
    const paseo = remoteProjectless.wrapCallerPaseo(ctx);
    const result = await actOnAskCard(
      input,
      paseo,
      makeCardCallbacks(bgPaseo ?? paseo, { allowBackgroundService: isOwner, useAsyncOutbox: isOwner }),
    );
    if (input.action !== "reopen" && result.status === "stale") {
      if (bgPaseo) {
        void draftStore.deleteStructuredCard(input.agentId, input.cardId, bgPaseo).catch(() => {});
      } else {
        await draftStore.deleteStructuredCard(input.agentId, input.cardId, paseo).catch(() => {});
      }
    }
    inboxIndexer.invalidateAgent(input.agentId);
    if (bgPaseo) inboxIndexer.scheduleRefresh(bgPaseo, 30);
    return result;
  });
  server.handle(resolveAskCardRpc, async (input, ctx) => {
    const isOwner = isOwnerCaller(ctx);
    const bgPaseo = isOwner ? (ensureServicePaseo(ctx.paseo) ?? ctx.paseo) : null;
    const paseo = remoteProjectless.wrapCallerPaseo(ctx);
    const result = await resolveLegacyCard(
      input,
      paseo,
      makeCardCallbacks(bgPaseo ?? paseo, { allowBackgroundService: isOwner }),
    );
    if (result.ok) {
      await draftStore.deleteStructuredCard(input.agentId, input.cardId, bgPaseo ?? paseo);
    }
    inboxIndexer.invalidateAgent(input.agentId);
    if (bgPaseo) inboxIndexer.scheduleRefresh(bgPaseo, 30);
    return result;
  });
  server.handle(retryCardSpinOffRpc, async (input, ctx) => {
    await settingsReady;
    if (!isOwnerCaller(ctx)) {
      return { ok: false, status: "failed" as const, error: "当前调用权限不足，无法重试交办延伸议题" };
    }
    const bgPaseo = ensureServicePaseo(ctx.paseo) ?? ctx.paseo;
    const paseo = remoteProjectless.wrapCallerPaseo(ctx);
    return retryCardSpinOff(input, paseo, makeCardCallbacks(bgPaseo));
  });
  server.handle(askCardOriginRpc, ({ agentId, ...card }, ctx) =>
    readCardOrigin(ctx.paseo.agents.ref(agentId).timeline, card),
  );
  server.handle(upsertDraftRpc, async (input, ctx) =>
    draftStore.upsert(input, ctx.paseo),
  );
  server.handle(deleteDraftRpc, async (input, ctx) =>
    draftStore.delete(input.fingerprint, input.deletedAt, ctx.paseo),
  );
  server.handle(draftEventsSub, (_input, ctx) =>
    streamLatestSnapshot(ctx, publish => draftStore.subscribe(publish), () =>
      draftStore.getSnapshot(ctx.paseo)),
  );
  server.handle(applyAnnotationOpsRpc, async ({ agentId, upserts, deletes }, ctx) => {
    await resolveHostServerId(ctx.paseo);
    return annotationStore.apply(agentId, { upserts, deletes });
  });
  server.handle(sendAnnotationsRpc, async (input, ctx) => {
    const isOwner = isOwnerCaller(ctx);
    const bgPaseo = isOwner ? (ensureServicePaseo(ctx.paseo) ?? ctx.paseo) : null;
    const paseo = ctx.paseo;
    const resolvedServerId = (await resolveHostServerId(paseo)) ?? input.entries[0]?.serverId ?? "local";
    const handle = paseo.agents.ref(input.agentId);
    const refreshed = await handle.refresh().catch(() => null);
    if (!refreshed?.agent || refreshed.agent.id !== input.agentId || refreshed.agent.archivedAt) {
      throw new Error("当前会话已归档或暂不可发送");
    }
    const composerText = input.composerText ?? "";
    const { text, mergedComposer } = mergeAnnotationsWithComposerText(input.entries, composerText);
    const sentAt = Date.now();
    const sentIds = input.entries.map((_, idx) => `sent-${input.messageId}-${idx}`);

    if (!isOwner) {
      await handle.send(text, { activeTurnBehavior: "queue", messageId: input.messageId });
      const applied = await annotationStore.applyTrusted(input.agentId, {
        upserts: input.entries.map((entry, idx) => ({
          ...entry,
          serverId: resolvedServerId,
          agentId: input.agentId,
          id: sentIds[idx]!,
          sentAt,
          updatedAt: Math.max(sentAt, entry.updatedAt + 1),
        })),
        deletes: input.entries.map((entry) => ({ id: entry.id, deletedAt: entry.updatedAt })),
      });
      return {
        ok: true as const,
        outboxId: input.messageId,
        messageId: input.messageId,
        deliveryStatus: "delivered" as const,
        deliveryRevision: 0,
        mergedComposer,
        upserts: applied.upserts,
        deletes: applied.deletes,
      };
    }

    const { entry, deduplicated } = await messageOutbox.enqueueAnnotation({
      agentId: input.agentId,
      workspaceId: refreshed.agent.workspaceId ?? null,
      messageId: input.messageId,
      outgoingText: text,
      sourceDrafts: input.entries.map((draft) => ({
        ...draft,
        serverId: resolvedServerId,
        agentId: input.agentId,
      })),
      sentIds,
      sentAt,
      mergedComposerText: mergedComposer ? composerText : "",
      ...(input.reportTarget ? { reportTarget: input.reportTarget } : {}),
    });

    if (entry.deliveryState === "restored") {
      throw new Error("这批批注已还原为草稿，请重新发送");
    }
    if (entry.deliveryState === "abandoned") {
      throw new Error("这批批注已放弃投递，请在批注列表中重试或还原草稿");
    }
    if (entry.deliveryState === "failed") {
      throw new Error(entry.deliveryError || "这批批注先前发送失败，请在批注列表中重试或还原草稿");
    }
    if (entry.deliveryState === "uncertain") {
      throw new Error(entry.deliveryError || "这批批注回执待确认，请在批注列表中核对状态");
    }

    const initialStatus: ChatAnnotationEntry["deliveryStatus"] =
      entry.deliveryState === "delivered" ? undefined : "delivering";
    const applied = await annotationStore.applyTrusted(input.agentId, {
      upserts: buildSentAnnotationEntries(entry, initialStatus, entry.deliveryError),
      deletes: entry.sourceDrafts.map((draft) => ({ id: draft.id, deletedAt: draft.updatedAt })),
    });
    if (entry.deliveryState === "queued" && bgPaseo) {
      messageOutbox.kick(input.agentId, bgPaseo);
    }
    return {
      ok: true as const,
      outboxId: entry.id,
      messageId: entry.messageId,
      deliveryStatus:
        entry.deliveryState === "delivered"
          ? ("delivered" as const)
          : entry.deliveryState === "delivering"
            ? ("delivering" as const)
            : ("queued" as const),
      deliveryRevision: entry.revision,
      mergedComposer: Boolean(entry.mergedComposerText),
      ...(deduplicated ? { deduplicated: true } : {}),
      upserts: applied.upserts,
      deletes: applied.deletes,
    };
  });
  server.handle(retryFailedAnnotationsRpc, async ({ agentId, outboxId }, ctx) => {
    const bgPaseo = ensureServicePaseo(ctx.paseo) ?? ctx.paseo;
    if (!isOwnerCaller(ctx)) {
      return { ok: false, error: "当前调用权限不足，无法重试失败批注" };
    }
    const res = await messageOutbox.retryFailedAnnotation(agentId, outboxId, bgPaseo);
    if (!res.ok || !res.entry) {
      return { ok: false, error: res.error ?? "重试失败" };
    }
    const entries = await annotationStore.readEntries(agentId);
    const upserts = res.entry.sentIds
      .map((id) => entries.get(id))
      .filter((e): e is ChatAnnotationEntry => Boolean(e));
    return {
      ok: true,
      deliveryStatus: res.entry.deliveryState as "queued" | "delivering" | "delivered" | "failed" | "uncertain",
      deliveryRevision: res.entry.revision,
      upserts,
      deletes: [],
    };
  });
  server.handle(restoreFailedAnnotationsRpc, async ({ agentId, outboxId }, ctx) => {
    const bgPaseo = ensureServicePaseo(ctx.paseo) ?? ctx.paseo;
    if (!isOwnerCaller(ctx)) {
      return { ok: false, error: "当前调用权限不足，无法还原草稿" };
    }
    return messageOutbox.restoreFailedAnnotation(agentId, outboxId, bgPaseo);
  });
  server.handle(sendTextQuestionRpc, async (input, ctx) => {
    const isOwner = isOwnerCaller(ctx);
    const bgPaseo = isOwner ? (ensureServicePaseo(ctx.paseo) ?? ctx.paseo) : null;
    const result = await sendTextQuestionViaOutbox(
      input,
      ctx.paseo,
      makeCardCallbacks(bgPaseo ?? ctx.paseo, { allowBackgroundService: isOwner, useAsyncOutbox: isOwner }),
    );
    inboxIndexer.invalidateAgent(input.agentId);
    if (bgPaseo) inboxIndexer.scheduleRefresh(bgPaseo, 30);
    return result;
  });
  server.handle(resolveUncertainOutboxRpc, async ({ agentId, outboxId, action }, ctx) => {
    const bgPaseo = ensureServicePaseo(ctx.paseo) ?? ctx.paseo;
    if (!isOwnerCaller(ctx)) {
      return { ok: false, error: "当前调用权限不足，无法核对投递状态" };
    }
    const result = await messageOutbox.resolveUncertain(agentId, outboxId, action, bgPaseo);
    inboxIndexer.invalidateAgent(agentId);
    inboxIndexer.scheduleRefresh(bgPaseo, 30);
    return result;
  });
  server.handle(annotationSessionEventsSub, async ({ agentId }, ctx) => {
    const { push, signal } = ctx;
    await resolveHostServerId(ctx.paseo);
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
  server.handle(settledCardEventsSub, async ({ agentId }, ctx) => {
    const { push, signal } = ctx;
    const isOwner = isOwnerCaller(ctx);
    const bgPaseo = isOwner ? (ensureServicePaseo(ctx.paseo) ?? ctx.paseo) : null;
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
      if (bgPaseo) {
        void messageOutbox
          .reconcileAgent(agentId, bgPaseo)
          .catch(() => {})
          .finally(() => {
            void placeSettledCards(bgPaseo, agentId, makeCardCallbacks(bgPaseo));
          });
      } else {
        void placeSettledCards(
          ctx.paseo,
          agentId,
          makeCardCallbacks(ctx.paseo, { allowBackgroundService: false }),
        ).catch(() => {});
      }
      await untilAborted(signal);
    } finally {
      unsubscribe();
    }
  });
  server.handle(handoffErroredAgentRpc, async (input, ctx) => {
    const isOwner = isOwnerCaller(ctx);
    const bgPaseo = isOwner ? (ensureServicePaseo(ctx.paseo) ?? ctx.paseo) : null;
    const paseo = remoteProjectless.wrapCallerPaseo(ctx);
    notices.cancelTurn(input.agentId);
    const result = await handoffErroredAgentToBot(input, paseo, {
      getConfig,
      getScheduleName,
      onHistoryRecorded: (record) => historyStore.append(record),
    });
    await draftStore.deleteForAgent(input.agentId, ["error"], bgPaseo ?? paseo).catch(() => {});
    inboxIndexer.invalidateAgent(input.agentId);
    if (bgPaseo) inboxIndexer.scheduleRefresh(bgPaseo, 40);
    return result;
  });
  server.handle(historyListRpc, async (_, ctx) => historyStore.getSnapshot(ctx.paseo));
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
    if (settledCard && isProvisionalSettledCard(settledCard)) {
      return {
        ok: false,
        key: "",
        feedback: null,
        version: 0,
        updatedAtMs: 0,
        error: "回复投递中，送达后再标注",
      };
    }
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
    if (settledCard && isProvisionalSettledCard(settledCard)) {
      return { ok: false, results: [], error: "回复投递中，送达后再标注" };
    }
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
  server.handle(settleReportRpc, async (input, ctx) => {
    const isOwner = isOwnerCaller(ctx);
    const bgPaseo = isOwner ? (ensureServicePaseo(ctx.paseo) ?? ctx.paseo) : null;
    return settleReportOnServer(
      input,
      ctx.paseo,
      makeCardCallbacks(bgPaseo ?? ctx.paseo, { allowBackgroundService: isOwner }),
    );
  });
  server.handle(respondPermissionRpc, async (input, ctx) => {
    const isOwner = isOwnerCaller(ctx);
    const bgPaseo = isOwner ? (ensureServicePaseo(ctx.paseo) ?? ctx.paseo) : null;
    const paseo = ctx.paseo;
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

    const rawBefore =
      pendingPermissionRequests.get(reqKey)?.request ?? (pendingReq as unknown as PermissionRequest);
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
      bgPaseo ?? paseo,
      makeCardCallbacks(bgPaseo ?? paseo, { allowBackgroundService: isOwner }),
    ).catch((error) => {
      console.warn("Ask Inbox failed to record verified permission history", input.agentId, input.requestId, error);
    });
    return { status: "sent" as const };
  });
  server.handle(overviewSnapshotRpc, async ({ refresh, recover }, ctx) => {
    await settingsReady;
    const isOwner = isOwnerCaller(ctx);
    if (isOwner) ensureServicePaseo(ctx.paseo);
    return overviewService.getSnapshot(remoteProjectless.wrapCallerPaseo(ctx), {
      force: refresh === true,
      recover: recover === true,
      allowBackgroundService: isOwner,
    });
  });
  server.handle(overviewEventsSub, async (_input, ctx) => {
    const { push, signal } = ctx;
    await settingsReady;
    const isOwner = isOwnerCaller(ctx);
    if (isOwner) ensureServicePaseo(ctx.paseo);
    const reqPaseo = remoteProjectless.wrapCallerPaseo(ctx);
    let latest: HostProjectOverviewSnapshot | null = null;
    let wake: (() => void) | undefined;
    const stop = () => wake?.();
    signal.addEventListener("abort", stop);
    const unsubscribe = overviewService.subscribe((snapshot) => {
      latest = snapshot;
      wake?.();
    });
    try {
      const initial = await overviewService.ensureSnapshot(reqPaseo, {
        allowBackgroundService: isOwner,
      });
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
  server.handle(overviewMutateGoalRpc, async (input, ctx) => {
    await settingsReady;
    return overviewService.mutateGoal(input, remoteProjectless.wrapCallerPaseo(ctx));
  });
  server.handle(overviewGoalConfirmBatchRpc, async (input, ctx) => {
    await settingsReady;
    return overviewService.confirmGoalsBatch(input, remoteProjectless.wrapCallerPaseo(ctx));
  });
  server.handle(overviewGoalConfirmBatchStatusRpc, async ({ batchId }) => {
    await settingsReady;
    return overviewService.getConfirmBatchStatus(batchId);
  });
  server.handle(overviewGoalConfirmCancelBatchRpc, async ({ batchId }) => {
    await settingsReady;
    return overviewService.cancelConfirmBatch(batchId);
  });
  server.handle(goalConfirmSnapshotRpc, async (_input, ctx) => {
    ensureServicePaseo(ctx.paseo);
    return goalConfirmService.getSnapshot(remoteProjectless.wrapCallerPaseo(ctx));
  });
  server.handle(goalConfirmEventsSub, async (_input, ctx) => {
    const { push, signal } = ctx;
    ensureServicePaseo(ctx.paseo);
    const reqPaseo = remoteProjectless.wrapCallerPaseo(ctx);
    let latest: HostGoalConfirmSnapshot | null = null;
    let wake: (() => void) | undefined;
    const stop = () => wake?.();
    signal.addEventListener("abort", stop);
    const unsubscribe = goalConfirmService.subscribe((snapshot) => {
      latest = snapshot;
      wake?.();
    });
    try {
      const initial = await goalConfirmService.getSnapshot(reqPaseo);
      latest ??= initial;
      while (!signal.aborted) {
        if (!latest) {
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
          wake = undefined;
          continue;
        }
        const next: HostGoalConfirmSnapshot = latest;
        latest = null;
        await push(next);
      }
    } finally {
      signal.removeEventListener("abort", stop);
      unsubscribe();
    }
  });
  server.handle(goalConfirmSaveDraftRpc, (input) => goalConfirmService.saveDraft(input));
  server.handle(goalConfirmCommitIntentRpc, (input) => goalConfirmService.commitIntent(input));
  server.handle(goalConfirmClaimDispatchRpc, (input) => goalConfirmService.claimDispatch(input));
  server.handle(goalConfirmCancelIntentRpc, (input) => goalConfirmService.cancelIntent(input));
  server.handle(goalConfirmRecordPartialRpc, (input) => goalConfirmService.recordPartial(input));
  server.handle(goalConfirmSettleRpc, (input, ctx) => {
    ensureServicePaseo(ctx.paseo);
    return goalConfirmService.settle(input, remoteProjectless.wrapCallerPaseo(ctx));
  });
  server.handle(goalConfirmStatusRpc, (input, ctx) => {
    ensureServicePaseo(ctx.paseo);
    return goalConfirmService.getStatus(input, remoteProjectless.wrapCallerPaseo(ctx));
  });
  server.handle(goalConfirmDismissRpc, (input) => goalConfirmService.dismiss(input));
  server.handle(overviewDispatchItemRpc, async (input, ctx) => {
    await settingsReady;
    return overviewService.dispatchExecutionItem(input, remoteProjectless.wrapCallerPaseo(ctx), {
      allowBackgroundService: isOwnerCaller(ctx),
    });
  });
  server.handle(overviewSettleItemRpc, async (input, ctx) => {
    await settingsReady;
    return overviewService.settleExecutionItem(input, remoteProjectless.wrapCallerPaseo(ctx), {
      allowBackgroundService: isOwnerCaller(ctx),
    });
  });
  server.handle(overviewResetBrakeRpc, async ({ projectKey, category }, ctx) => {
    await settingsReady;
    return overviewService.resetProjectBrake(
      projectKey,
      remoteProjectless.wrapCallerPaseo(ctx),
      category,
      { allowBackgroundService: isOwnerCaller(ctx) },
    );
  });
  server.handle(overviewVisionReadRpc, async ({ projectKey }) => {
    await settingsReady;
    return overviewService.readVision(projectKey);
  });
  server.handle(overviewVisionSaveRpc, async (input, ctx) => {
    await settingsReady;
    return overviewService.saveVision(input, remoteProjectless.wrapCallerPaseo(ctx), {
      allowBackgroundService: isOwnerCaller(ctx),
    });
  });
  server.handle(overviewCaptureAddRpc, async (input, ctx) => {
    await settingsReady;
    return overviewService.addCapture(input, remoteProjectless.wrapCallerPaseo(ctx), {
      allowBackgroundService: isOwnerCaller(ctx),
    });
  });
  server.handle(overviewCaptureUndoRpc, async ({ captureId }, ctx) => {
    await settingsReady;
    return overviewService.undoCapture(captureId, remoteProjectless.wrapCallerPaseo(ctx), {
      allowBackgroundService: isOwnerCaller(ctx),
    });
  });

  server.handle(secretRuntimeSnapshotRpc, async ({ refreshCapabilities }, ctx) => {
    await settingsReady;
    ensureServicePaseo(ctx.paseo);
    return secretRuntime.getSnapshot(ctx.paseo, {
      refreshCapabilities: refreshCapabilities === true,
    });
  });
  server.handle(secretRuntimeEventsSub, async (_input, ctx) => {
    const { push, signal } = ctx;
    await settingsReady;
    ensureServicePaseo(ctx.paseo);
    const reqPaseo = ctx.paseo;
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
        const next: HostSecretRuntimeSnapshot = await secretRuntime.getSnapshot(reqPaseo);
        if (signal.aborted) break;
        await push(next);
      }
    } finally {
      signal.removeEventListener("abort", stop);
      unsubscribe();
    }
  });
  server.handle(secretActRpc, async (input, ctx) => {
    await settingsReady;
    ensureServicePaseo(ctx.paseo);
    return secretRuntime.handleAct(input, ctx.paseo);
  });
  server.handle(secretRevokeLeaseRpc, async ({ agentId }, ctx) => {
    ensureServicePaseo(ctx.paseo);
    return secretRuntime.handleRevokeLease(agentId);
  });
  server.handle(secretProactiveTicketRpc, async ({ agentId }, ctx) => {
    await settingsReady;
    ensureServicePaseo(ctx.paseo);
    return secretRuntime.handleProactiveTicket(agentId, ctx.paseo);
  });
  server.handle(secretProactiveSubmitRpc, async (input, ctx) => {
    await settingsReady;
    ensureServicePaseo(ctx.paseo);
    return secretRuntime.handleProactiveSubmit(input, ctx.paseo);
  });
  server.handle(secretKeychainStatusRpc, async ({ refresh }, ctx) => {
    await settingsReady;
    return secretRuntime.handleKeychainStatus(refresh, ctx.paseo);
  });
  server.handle(secretKeychainTicketRpc, async (_, ctx) => {
    await settingsReady;
    return secretRuntime.handleKeychainTicket(ctx.paseo);
  });
  server.handle(secretKeychainSetRpc, async (input, ctx) => {
    await settingsReady;
    return secretRuntime.handleKeychainSet(input, ctx.paseo);
  });
  server.handle(secretKeychainClearRpc, async (_, ctx) => {
    await settingsReady;
    return secretRuntime.handleKeychainClear(ctx.paseo);
  });
  server.handle(secretListBwsRpc, async ({ refresh }, ctx) => {
    await settingsReady;
    return secretRuntime.handleListBws(refresh, ctx.paseo);
  });

  // --- Self-authored Bot Control Plane RPCs & Subscriptions ---
  server.handle(botsSnapshotRpc, async (_input, ctx) => {
    await settingsReady;
    ensureServicePaseo(ctx.paseo);
    await resolveHostServerId(ctx.paseo);
    return botService.getSnapshot();
  });
  server.handle(botsEventsSub, async (_input, ctx) => {
    await settingsReady;
    ensureServicePaseo(ctx.paseo);
    await resolveHostServerId(ctx.paseo);
    return streamLatestSnapshot(
      ctx,
      (publish) => botService.subscribe(publish),
      () => botService.getSnapshot(),
    );
  });
  server.handle(botsReadRuleFileRpc, async ({ botId, path }, ctx) => {
    await settingsReady;
    return botService.readRuleFile(botId, path, ctx.paseo);
  });
  server.handle(botsCreateRpc, async (input, ctx) => {
    await settingsReady;
    return botService.createBot(input, ctx.paseo);
  });
  server.handle(botsUpdateRpc, async (input, ctx) => {
    await settingsReady;
    return botService.updateBot(input, ctx.paseo);
  });
  server.handle(botsArchiveRpc, async ({ botId }, ctx) => {
    await settingsReady;
    return botService.archiveBot(botId, ctx.paseo);
  });
  server.handle(botsRestoreRpc, async ({ botId }, ctx) => {
    await settingsReady;
    return botService.restoreBot(botId, ctx.paseo);
  });
  server.handle(botsEnsureMainRpc, async ({ botId }, ctx) => {
    await settingsReady;
    return botService.ensureMainSession(botId, ctx.paseo);
  });
  server.handle(botsRotateMainRpc, async ({ botId }, ctx) => {
    await settingsReady;
    return botService.rotateMainSession(botId, ctx.paseo);
  });
  server.handle(botsArchiveTopicRpc, async ({ botId, agentId }, ctx) => {
    await settingsReady;
    return botService.archiveSideTopic(botId, agentId, ctx.paseo);
  });
  server.handle(botsMarkViewedRpc, async ({ botId, agentId }) => {
    await settingsReady;
    return botService.markViewed(botId, agentId);
  });
  server.handle(botsDetectLegacyRpc, async () => {
    await settingsReady;
    return botService.detectLegacy();
  });
  server.handle(botsImportLegacyRpc, async (_input, ctx) => {
    await settingsReady;
    const result = await botService.importLegacy(ctx.paseo);
    inboxIndexer.invalidateAllForSettingsChange();
    inboxIndexer.scheduleRefresh(ensureServicePaseo(ctx.paseo) ?? ctx.paseo, 80);
    return result;
  });
  server.handle(botsUndoImportRpc, async (_input, ctx) => {
    await settingsReady;
    const result = await botService.undoLegacyImport(ctx.paseo);
    inboxIndexer.invalidateAllForSettingsChange();
    inboxIndexer.scheduleRefresh(ensureServicePaseo(ctx.paseo) ?? ctx.paseo, 80);
    return result;
  });

  // A changed prompt on refresh reopens the session. Keep each generation's launch stable.
  const stopCreateBefore = server.addHook("agent.create.before", async ({ request }) => {
    if (request.config.internal || request.config.mcpServers?.paseo) return;
    const withGuidance = {
      ...request,
      metadata: {
        ...request.metadata,
        [CARD_GUIDANCE_KEY]: 1,
        [SECRET_GUIDANCE_KEY]: 1,
        [SCHEDULE_OUTCOME_GUIDANCE_KEY]: 1,
      },
    };
    return botService.attachToAgentCreate(withGuidance);
  });

  const stopOpenBefore = server.addHook("agent.open.before", async ({ request }, { paseo }) => {
    const api = ensureServicePaseo(paseo) ?? paseo;
    if (request.purpose === "history" || isHiddenHelperAgent(request)) return;
    await settingsReady;
    const workspaceId = request.workspaceId;
    if (workspaceId && request.reason === "create" && request.labels["paseo.schedule-run"]) {
      // Read the unbound run before the daemon records the agent. Never fail the open.
      const deadline = new AbortController();
      const timer = setTimeout(() => deadline.abort(), 1500);
      const nameWorkspace = async () => {
        const handle = api.workspaces.ref(workspaceId);
        const workspace = await handle.refresh();
        if (!workspace || workspace.id !== workspaceId || workspace.metadata?.[SCHEDULE_TITLE_KEY]) return;
        const title = await localScheduleTitle(request, undefined, workspace.title, api);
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
    const withBotInstructions = await botService.attachToAgentOpen(request, api);
    const withAsk = attachAskTool(
      withBotInstructions,
      askUserAsyncTool,
      secretRuntime.getPromptGuidance(withBotInstructions),
    );
    const withGoalConfirm = attachGoalConfirmTool(withAsk, confirmProjectGoalsTool);
    const withScheduleOutcome = attachScheduleOutcomeTool(withGoalConfirm, scheduleOutcomeTool);
    return secretRuntime.attachToAgentOpen(withScheduleOutcome, api);
  });

  const stopCreateAfter = server.addHook("agent.create.after", async ({ agent }, { paseo }) => {
    const api = ensureServicePaseo(paseo) ?? paseo;
    await botService.onAgentCreated(agent, api).catch(() => {});
    if (!isHiddenHelperAgent(agent)) {
      inboxIndexer.scheduleRefresh(api, 150);
      overviewService.scheduleRefresh(api, 250);
    }
  });

  const stopTurnBefore = server.addHook(
    "agent.turn.before",
    async ({ agent, turnId }, { paseo }) => {
      const api = ensureServicePaseo(paseo) ?? paseo;
      secretRuntime.onTurnBefore(agent.id, turnId);
      botService.onTurnBefore(agent.id);
      notices.cancelTurn(agent.id);
      await messageOutbox.reconcileAgent(agent.id, api).catch(() => {});
      await reconcileTurn(api, agent, turnId, false, undefined, makeCardCallbacks(api));
      inboxIndexer.invalidateAgent(agent.id);
      inboxIndexer.scheduleRefresh(api, 60);
    },
  );

  const stopTurnAfter = server.addHook(
    "agent.turn.after",
    async ({ agent, outcome, turnId }, { paseo }) => {
      const api = ensureServicePaseo(paseo) ?? paseo;
      secretRuntime.onTurnAfter(agent.id);
      // Register failed-turn settle suppression before awaiting reconcileTurn so concurrent
      // snapshot refreshes cannot flash an unverified failure during smart-router takeover.
      let failedIsRateLimit = false;
      if (outcome.kind === "failed") {
        const detectedLimit = detectRateLimitStop({
          outcome: { kind: "failed", error: outcome.error },
          errorMessages: [],
          closingAssistantText: "",
          nowMs: Date.now(),
        });
        failedIsRateLimit = Boolean(detectedLimit);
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
          api,
          FAILURE_SETTLE_DELAY_MS,
          outcome.error?.message,
          initialFailureKind,
        );
      }
      try {
        await messageOutbox.reconcileAgent(agent.id, api).catch(() => {});
        await reconcileTurn(api, agent, turnId, true, outcome.kind, makeCardCallbacks(api));
      } catch (error) {
        console.warn("Ask Inbox could not reconcile turn", agent.id, turnId, error);
      }
      const nativeReply = notices.releaseTurn(agent.id, turnId, outcome.kind === "completed");
      inboxIndexer.invalidateAgent(agent.id);
      inboxIndexer.scheduleRefresh(api, 40);
      overviewService.scheduleRefresh(api, 250);
      if (agent.parentAgentId) scheduleCleanup.requestRecheck(api);
      if (outcome.kind === "completed") {
        notices.cancelTurn(agent.id);
        try {
          if (!nativeReply) {
            const result = await notifier.onTurnCompleted(agent, turnId, api, () => {
              notices.deferTurn(agent.id, turnId, "completed", api, MAX_FAILURE_SETTLE_WAIT_MS);
            });
            if (result === "awaiting-reply") notices.deferTurn(agent.id, turnId, "completed", api, 500);
          }
        } catch {
          notices.deferTurn(agent.id, turnId, "completed", api, 500);
        }
        try {
          const cleanupResult = await scheduleCleanup.onTurnCompleted(agent, turnId, api);
          const agentLabels = (agent as { labels?: Readonly<Record<string, string>> }).labels;
          const metaObj = agent.metadata as Readonly<Record<string, unknown>> | null | undefined;
          if (cleanupResult?.reason === "unrecovered_tool_error") {
            void rsiAlerts
              .recordImmediate({
                eventClass: "hard_invariant_breach",
                code: "masked_schedule_tool_failure",
                detailCode: "unrecovered_tool_error",
                domainKey: agentLabels?.["paseo.schedule-id"] ?? "schedule",
                dedupeKey: `${agent.id}:${turnId ?? "turn"}`,
                origin: {
                  agentId: agent.id,
                  title: agent.title,
                  labels: agentLabels,
                  metadata: metaObj,
                },
              })
              .catch(() => {});
          }
          // Event-driven 0/5 scheduled protocol futility detection (zero polling):
          // resets immediately on any structured `ask-inbox.scheduleOutcome`, wakes on 5th consecutive miss.
          const isTopLevelScheduled =
            Boolean(agentLabels?.["paseo.schedule-id"] || agentLabels?.["paseo.schedule-run"]) &&
            !agent.parentAgentId &&
            !agentLabels?.["paseo.parent-agent-id"];
          if (isTopLevelScheduled) {
            const schedOutcome = metaObj?.["ask-inbox.scheduleOutcome"];
            const hasStructuredOutcome = Boolean(
              schedOutcome &&
                typeof schedOutcome === "object" &&
                !Array.isArray(schedOutcome) &&
                typeof (schedOutcome as { outcome?: unknown }).outcome === "string",
            );
            if (hasStructuredOutcome) {
              void rsiAlerts
                .recordControlPlaneSuccess("protocol_adoption_futility", "set_schedule_outcome")
                .catch(() => {});
            } else {
              void rsiAlerts
                .recordControlPlaneFailure({
                  code: "protocol_adoption_futility",
                  attemptId: `${agent.id}:${turnId ?? "turn"}`,
                  domainKey: "set_schedule_outcome",
                  detailCode: "schedule_outcome_fallback",
                  thresholdOverride: 5,
                  origin: {
                    agentId: agent.id,
                    title: agent.title,
                    labels: agentLabels,
                    metadata: metaObj,
                  },
                })
                .catch(() => {});
            }
          }
        } catch (error) {
          console.warn("Ask Inbox schedule cleanup hook failed", agent.id, turnId, error);
        }
      }
      await botService
        .onTurnAfter({
          agentId: agent.id,
          turnId,
          outcomeKind: outcome.kind,
          isRateLimitFailure: failedIsRateLimit,
          paseo: api,
        })
        .catch(() => {});
    },
  );

  const stopClose = server.addHook("agent.close.after", async ({ agent }, { paseo }) => {
    const api = ensureServicePaseo(paseo) ?? paseo;
    secretRuntime.onAgentClosed(agent.id);
    if (agent.parentAgentId) scheduleCleanup.requestRecheck(api);
    notifier.cancelPermissionNotices(agent.id);
    notices.cancel(agent.id, undefined, true);
    inboxIndexer.invalidateAgent(agent.id);
    inboxIndexer.scheduleRefresh(api, 120);
    overviewService.scheduleRefresh(api, 250);
  });
  const stopArchive = server.addHook("agent.archive.after", async ({ agent }, { paseo }) => {
    const api = ensureServicePaseo(paseo) ?? paseo;
    secretRuntime.onAgentArchived(agent.id);
    await botService.onAgentArchived(agent.id).catch(() => {});
    await messageOutbox.onAgentArchived(agent.id, api).catch(() => {});
    if (agent.parentAgentId) scheduleCleanup.requestRecheck(api);
    notifier.cancelPermissionNotices(agent.id);
    notices.cancel(agent.id);
    for (const key of Array.from(pendingPermissionRequests.keys())) {
      if (key.startsWith(`${agent.id}:`)) pendingPermissionRequests.delete(key);
    }
    const cleared = await clearPendingCardsOnArchive(api, agent.id, makeCardCallbacks(api), {
      archivedAt: (agent as { archivedAt?: string | null }).archivedAt ?? null,
    }).catch(() => false);
    if (cleared) {
      await draftStore.deleteForAgent(agent.id, undefined, api);
    }
    inboxIndexer.invalidateAgent(agent.id);
    inboxIndexer.scheduleRefresh(api, 120);
    overviewService.scheduleRefresh(api, 250);
  });
  const stopWorkspaceArchive = server.addHook(
    "workspace.archive.after",
    async ({ workspace }, { paseo }) => {
      const api = ensureServicePaseo(paseo) ?? paseo;
      await clearPendingCardsForWorkspaceOnArchive(
        api,
        workspace.id,
        makeCardCallbacks(api),
        { archivedAt: workspace.archivedAt },
      ).catch(() => {});
      const liveWorkspace = await api.workspaces
        .ref(workspace.id)
        .refresh()
        .catch(() => undefined);
      if (liveWorkspace === null || Boolean(liveWorkspace?.archivingAt)) {
        await draftStore.deleteForWorkspace(workspace.id, api);
      }
      inboxIndexer.scheduleRefresh(api, 120);
    },
  );

  const rememberPendingPermission = (agentId: string, request: PermissionRequest) => {
    const reqKey = `${agentId}:${request.id}`;
    permissionEventSeq += 1;
    pendingPermissionRequests.set(reqKey, { request, seq: permissionEventSeq });
    if (pendingPermissionRequests.size > 200) {
      const oldestKey = pendingPermissionRequests.keys().next().value;
      if (oldestKey) pendingPermissionRequests.delete(oldestKey);
    }
  };

  const recordPermissionHistoryOnce = async (
    agent: PermissionAgentLike,
    requestId: string,
    resolution: PermissionResolution,
    rawRequest: PermissionRequest | null,
    api: PluginHandlerContext["paseo"],
  ) => {
    const reqKey = `${agent.id}:${requestId}`;
    if (handledPermissionHistoryKeys.has(reqKey) || inFlightPermissionHistoryKeys.has(reqKey)) return;
    const trackedItem = inboxIndexer.getTrackedPermission(agent.id, requestId);
    // Defer marking handled until either trackedItem or rawRequest is available so out-of-order
    // resolution-before-request delivery pairs cleanly instead of permanently dropping history.
    if (!trackedItem && !rawRequest) return;
    inFlightPermissionHistoryKeys.add(reqKey);
    try {
      inboxIndexer.clearTrackedPermission(agent.id, requestId);
      await draftStore.deleteForPermission(agent.id, requestId, api);
      const hookAgent: PluginHookAgent = {
        id: agent.id,
        workspaceId: agent.workspaceId ?? null,
        parentAgentId: agent.parentAgentId ?? null,
        provider: agent.provider ?? "",
        cwd: agent.cwd ?? "",
        title: agent.title ?? null,
        background: agent.background ?? false,
        metadata: agent.metadata ?? {},
      };
      await recordResolvedPermissionHistory(
        { agent: hookAgent, requestId, resolution, trackedItem, rawRequest },
        api,
        makeCardCallbacks(api),
      ).catch((error) => {
        console.warn("Ask Inbox failed to record resolved permission history", agent.id, requestId, error);
      });
      handledPermissionHistoryKeys.add(reqKey);
      while (handledPermissionHistoryKeys.size > 200) {
        const oldest = handledPermissionHistoryKeys.values().next().value;
        if (!oldest) break;
        handledPermissionHistoryKeys.delete(oldest);
      }
    } finally {
      inFlightPermissionHistoryKeys.delete(reqKey);
    }
  };

  const onPermissionSurfaced = async (
    agentId: string,
    request: PermissionRequest,
    api: PluginHandlerContext["paseo"],
  ) => {
    if (disposed || !agentId || !request?.id) return;
    const reqKey = `${agentId}:${request.id}`;
    const priorResolution = recentPermissionResolutions.get(reqKey);
    if (priorResolution && Date.now() - priorResolution.resolvedAtMs < 60_000) {
      pendingPermissionRequests.delete(reqKey);
      await recordPermissionHistoryOnce(
        priorResolution.agent,
        request.id,
        priorResolution.resolution,
        request,
        api,
      );
      inboxIndexer.invalidateAgent(agentId);
      inboxIndexer.scheduleRefresh(api, 40);
      overviewService.scheduleRefresh(api, 250);
      return;
    }
    rememberPendingPermission(agentId, request);
    inboxIndexer.invalidateAgent(agentId);
    inboxIndexer.scheduleRefresh(api, 40);
    overviewService.scheduleRefresh(api, 250);
    await notifier.onPermissionRequested({ id: agentId }, request, api);
  };

  const onPermissionResolved = async (
    agent: PermissionAgentLike,
    requestId: string,
    resolution: PermissionResolution,
    api: PluginHandlerContext["paseo"],
  ) => {
    if (disposed) return;
    scheduleCleanup.requestRecheck(api);
    if (requestId) {
      notifier.cancelPermissionNotices(agent.id, requestId);
      notices.cancel(agent.id, requestId);
      const reqKey = `${agent.id}:${requestId}`;
      rememberPermissionResolution(reqKey, resolution, agent);
      const rawRequest = pendingPermissionRequests.get(reqKey)?.request ?? null;
      pendingPermissionRequests.delete(reqKey);
      const mergedAgent = recentPermissionResolutions.get(reqKey)?.agent ?? agent;
      await recordPermissionHistoryOnce(mergedAgent, requestId, resolution, rawRequest, api);
    }
    inboxIndexer.invalidateAgent(agent.id);
    inboxIndexer.scheduleRefresh(api, 40);
    overviewService.scheduleRefresh(api, 250);
  };

  let permissionSnapshotCount = 0;
  let initialReconcileRetryTimer: ReturnType<typeof setTimeout> | null = null;
  let initialReconcileRetryAttempt = 0;
  let reconcileChain: Promise<void> = Promise.resolve();

  const clearInitialReconcileRetry = () => {
    if (initialReconcileRetryTimer !== null) {
      clearTimeout(initialReconcileRetryTimer);
      initialReconcileRetryTimer = null;
    }
  };

  const runReconcilePendingPermissions = async (
    api: PluginHandlerContext["paseo"],
    notifyNew: boolean,
  ) => {
    if (disposed) return;
    const scanStartSeq = permissionEventSeq;
    const livePendingKeys = new Set<string>();
    let completedFullScan = false;
    let sawPending = false;
    try {
      let cursor: string | undefined;
      for (let pageIndex = 0; pageIndex < 25 && !disposed; pageIndex += 1) {
        const page = await api.agents.list({
          includeBackground: true,
          page: { limit: 200, ...(cursor ? { cursor } : {}) },
        });
        for (const { agent } of page.entries) {
          if (disposed || agent.archivedAt || isHiddenHelperAgent(agent)) continue;
          for (const req of agent.pendingPermissions ?? []) {
            if (!req?.id) continue;
            const reqKey = `${agent.id}:${req.id}`;
            if (recentPermissionResolutions.has(reqKey)) continue;
            sawPending = true;
            livePendingKeys.add(reqKey);
            if (!pendingPermissionRequests.has(reqKey)) {
              rememberPendingPermission(agent.id, req as unknown as PermissionRequest);
              if (notifyNew) {
                inboxIndexer.invalidateAgent(agent.id);
                void notifier.onPermissionRequested(agent, req as unknown as PermissionRequest, api).catch(() => {});
              }
            }
          }
        }
        if (!page.pageInfo?.hasMore || !page.pageInfo.nextCursor) {
          completedFullScan = !disposed;
          break;
        }
        cursor = page.pageInfo.nextCursor;
      }
      if (completedFullScan) {
        initialReconcileRetryAttempt = 0;
        clearInitialReconcileRetry();
        for (const [key, entry] of Array.from(pendingPermissionRequests.entries())) {
          // Only prune requests that already existed before this scan began; never clobber
          // newer agent_permission_request events that surfaced while the scan was in flight.
          if (!livePendingKeys.has(key) && entry.seq <= scanStartSeq) {
            pendingPermissionRequests.delete(key);
            const sep = key.indexOf(":");
            if (sep > 0) {
              const agentId = key.slice(0, sep);
              const requestId = key.slice(sep + 1);
              notifier.cancelPermissionNotices(agentId, requestId);
              notices.cancel(agentId, requestId);
            }
          }
        }
      }
      if (sawPending && !disposed) {
        inboxIndexer.scheduleRefresh(api, 40);
      }
    } catch {
      if (!disposed && !notifyNew) {
        const retryMs = [1_000, 3_000, 5_000][initialReconcileRetryAttempt];
        if (retryMs !== undefined) {
          initialReconcileRetryAttempt += 1;
          clearInitialReconcileRetry();
          initialReconcileRetryTimer = setTimeout(() => {
            initialReconcileRetryTimer = null;
            scheduleSerializedReconcile(api, permissionSnapshotCount > 1);
          }, retryMs);
          initialReconcileRetryTimer.unref?.();
        }
      }
    }
  };

  const scheduleSerializedReconcile = (
    api: PluginHandlerContext["paseo"],
    notifyNew: boolean,
  ) => {
    reconcileChain = reconcileChain
      .then(() => runReconcilePendingPermissions(api, notifyNew))
      .catch(() => {});
  };

  // Observe post-broadcast permission events on persistent servicePaseo instead of hooking
  // blocking agent.permission.before (which runs before pendingPermissions is populated and
  // fires even for permissions auto-allowed by Smart Router).
  let stopPermissionEvents: (() => Promise<void>) | null = null;
  if (servicePaseo && typeof servicePaseo.observeEvents === "function") {
    const api = servicePaseo;
    const obs = api.observeEvents(["agent_permission_request", "agent_permission_resolved"]);
    const unsubObs = obs.subscribe({
      snapshot: () => {
        permissionSnapshotCount += 1;
        // Reconnect snapshots (>1) always notify newly surfaced approvals even if boot scan failed.
        scheduleSerializedReconcile(api, permissionSnapshotCount > 1);
      },
      update: (msg) => {
        if (disposed || !msg || typeof msg !== "object") return;
        if (msg.type === "agent_permission_request") {
          const payload = msg.payload as { agentId?: string; request?: PermissionRequest } | undefined;
          if (payload?.agentId && payload.request) {
            void onPermissionSurfaced(payload.agentId, payload.request, api).catch((error) => {
              console.warn("Ask Inbox failed to handle agent_permission_request", payload.agentId, error);
            });
          }
        } else if (msg.type === "agent_permission_resolved") {
          const payload = msg.payload as {
            agentId?: string;
            requestId?: string;
            resolution?: PermissionResolution;
          } | undefined;
          if (payload?.agentId && payload.requestId && payload.resolution) {
            void onPermissionResolved(
              { id: payload.agentId },
              payload.requestId,
              payload.resolution,
              api,
            ).catch((error) => {
              console.warn("Ask Inbox failed to handle agent_permission_resolved", payload.agentId, error);
            });
          }
        }
      },
    });
    stopPermissionEvents = async () => {
      unsubObs();
      await obs.release().catch(() => {});
    };
  }

  const stopPermissionAfter = server.addHook(
    "agent.permission.after",
    async ({ agent, requestId, resolution }, { paseo }) => {
      const api = ensureServicePaseo(paseo) ?? paseo;
      await onPermissionResolved(agent, requestId, resolution, api);
    },
  );

  return async () => {
    disposed = true;
    clearInitialReconcileRetry();
    notifier.cancelPermissionNotices();
    notices.dispose();
    stopSettings();
    stopDraftReconcile();
    // Flush durable outbox state before closing secondary stores without waiting on cold provider boots.
    const outboxSaved = messageOutbox.dispose();
    const spinOffSaved = spinOffDispatcher.dispose();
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
    stopPermissionAfter();
    // A replacement worker may read persisted files as soon as shutdown resolves.
    await Promise.all([
      stopPermissionEvents?.(),
      outboxSaved,
      spinOffSaved,
      draftsSaved,
      settledSaved,
      annotationsSaved,
      botService.dispose(),
      secretRuntime.dispose(),
      rsiAlerts.dispose(),
      remoteProjectless.dispose(),
    ]);
  };
}
