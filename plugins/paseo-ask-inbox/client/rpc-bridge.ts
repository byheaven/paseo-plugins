import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import { useRpc, type PluginClientContext } from "@getpaseo/plugin/client";
import { useCallback } from "react";
import type { HostBotsSnapshot } from "../shared/bots";
import type { AnnotationSessionEvent } from "../shared/chat-annotation-record";
import type { HostDraftsSnapshot } from "../shared/drafts";
import type { FollowUpSuggestionEvent } from "../shared/follow-up-suggestion";
import type { HostGoalConfirmSnapshot } from "../shared/goal-confirm";
import type { HistoryLedgerRecord, HostHistorySnapshot } from "../shared/history";
import type { HostInboxSnapshot } from "../shared/inbox-snapshot";
import type { HostProjectOverviewSnapshot } from "../shared/project-overview";
import type { HostSecretRuntimeSnapshot } from "../shared/secret-request";
import {
  actOnAskCardRpc,
  annotationSessionEventsSub,
  applyAnnotationOpsRpc,
  botsArchiveRpc,
  botsArchiveTopicRpc,
  botsCreateRpc,
  botsCreateTopicRpc,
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
  dismissFollowUpSuggestionRpc,
  draftEventsSub,
  followUpSuggestionEventsSub,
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
  resolveUncertainOutboxRpc,
  respondPermissionRpc,
  restoreFailedAnnotationsRpc,
  restorePendingCardsRpc,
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
  spawnFollowUpTopicRpc,
  upsertDraftRpc,
  type DecisionFeedbackEvent,
  type SettledCardEvent,
} from "../shared/rpc";
import {
  markHostBotsOffline,
  markHostBotsUnsupported,
  receiveHostBotsSnapshot,
  registerBotHost,
} from "./bot-store";
import { registerAnnotationTransport, type AnnotationTransport } from "./chat-annotation-store";
import { isUnsupportedRpcError as isUnsupportedSubscriptionError } from "./rpc-error";
import {
  clearHostDecisionFeedback,
  markHostDecisionFeedbackSupported,
  markHostPerQuestionFeedbackSupported,
  receiveDecisionFeedbackEvent,
} from "./decision-feedback-store";
import {
  markHostFollowUpSuggestionUnsupported,
  registerFollowUpSuggestionTransport,
  type FollowUpSuggestionTransport,
} from "./follow-up-suggestion-store";
import {
  registerSettledCardTransport,
  type SettledCardTransport,
} from "./settled-card-store";
import {
  attachWebInboxCacheLifecycle,
  getHostInboxSlot,
  getHostSnapshotPosition,
  getKnownHostSummary,
  markHostSubscriptionActive,
  markHostSubscriptionUnsupported,
  markHostSyncFailed,
  markHostSyncing,
  receiveHostSnapshot,
} from "./cross-host-store";
import {
  attachWebDraftLifecycle,
  markHostDraftSyncUnsupported,
  mergeRemoteDraftsSnapshot,
  reconcileLocalDraftsWithActiveItems,
  registerHostDraftTransport,
} from "./draft-store";
import {
  beginOverviewConnection,
  computeCrossHostOverviewState,
  endOverviewConnection,
  markHostOverviewOffline,
  markHostOverviewUnsettled,
  markHostOverviewUnsupported,
  receiveHostOverviewSnapshot,
  registerOverviewHost,
} from "./overview-store";
import {
  clearHostSecretSnapshot,
  markHostSecretRuntimeUnsupported,
  receiveHostSecretSnapshot,
} from "./secret-runtime-store";
import {
  clearHostGoalConfirmSnapshot,
  markHostGoalConfirmOffline,
  markHostGoalConfirmUnsupported,
  receiveHostGoalConfirmSnapshot,
} from "./goal-confirm-store";
import { webDraftStorageAdapter, webInboxCacheStorageAdapter } from "./web";

type ReadFileInput = RpcInput<typeof readLinkedFileRpc>;
type ReadFileOutput = RpcOutput<typeof readLinkedFileRpc>;
type ReadFileInvoker = (input: ReadFileInput) => Promise<ReadFileOutput>;

type ListSchedulesOutput = RpcOutput<typeof listSchedulesMetaRpc>;
type ListSchedulesInvoker = () => Promise<ListSchedulesOutput>;

type CardActionInput = RpcInput<typeof actOnAskCardRpc>;
type CardActionOutput = RpcOutput<typeof actOnAskCardRpc>;
type CardActionInvoker = (input: CardActionInput) => Promise<CardActionOutput>;

type HandoffErrorInput = RpcInput<typeof handoffErroredAgentRpc>;
type HandoffErrorOutput = RpcOutput<typeof handoffErroredAgentRpc>;
type HandoffErrorInvoker = (input: HandoffErrorInput) => Promise<HandoffErrorOutput>;

type SettleReportInput = RpcInput<typeof settleReportRpc>;
type SettleReportOutput = RpcOutput<typeof settleReportRpc>;
type SettleReportInvoker = (input: SettleReportInput) => Promise<SettleReportOutput>;

type RespondPermissionInput = RpcInput<typeof respondPermissionRpc>;
type RespondPermissionOutput = RpcOutput<typeof respondPermissionRpc>;
type RespondPermissionInvoker = (input: RespondPermissionInput) => Promise<RespondPermissionOutput>;

type SetDecisionFeedbackInput = RpcInput<typeof setDecisionFeedbackRpc>;
type SetDecisionFeedbackOutput = RpcOutput<typeof setDecisionFeedbackRpc>;
type SetQuestionFeedbackInput = RpcInput<typeof setQuestionFeedbackRpc>;
type SetQuestionFeedbackOutput = RpcOutput<typeof setQuestionFeedbackRpc>;

type OverviewGoalInput = RpcInput<typeof overviewMutateGoalRpc>;
type OverviewGoalOutput = RpcOutput<typeof overviewMutateGoalRpc>;
type OverviewDispatchInput = RpcInput<typeof overviewDispatchItemRpc>;
type OverviewDispatchOutput = RpcOutput<typeof overviewDispatchItemRpc>;
type OverviewSettleInput = RpcInput<typeof overviewSettleItemRpc>;
type OverviewSettleOutput = RpcOutput<typeof overviewSettleItemRpc>;
type OverviewResetBrakeOutput = RpcOutput<typeof overviewResetBrakeRpc>;
type OverviewVisionReadOutput = RpcOutput<typeof overviewVisionReadRpc>;
type OverviewVisionSaveInput = RpcInput<typeof overviewVisionSaveRpc>;
type OverviewVisionSaveOutput = RpcOutput<typeof overviewVisionSaveRpc>;
type OverviewCaptureAddInput = RpcInput<typeof overviewCaptureAddRpc>;
type OverviewCaptureAddOutput = RpcOutput<typeof overviewCaptureAddRpc>;
type OverviewCaptureUndoOutput = RpcOutput<typeof overviewCaptureUndoRpc>;
type SecretActInput = RpcInput<typeof secretActRpc>;
type SecretActOutput = RpcOutput<typeof secretActRpc>;
type SecretRevokeLeaseOutput = RpcOutput<typeof secretRevokeLeaseRpc>;
type SecretProactiveTicketOutput = RpcOutput<typeof secretProactiveTicketRpc>;
type SecretProactiveSubmitInput = RpcInput<typeof secretProactiveSubmitRpc>;
type SecretProactiveSubmitOutput = RpcOutput<typeof secretProactiveSubmitRpc>;
type SecretKeychainStatusOutput = RpcOutput<typeof secretKeychainStatusRpc>;
type SecretKeychainTicketOutput = RpcOutput<typeof secretKeychainTicketRpc>;
type SecretKeychainSetInput = RpcInput<typeof secretKeychainSetRpc>;
type SecretKeychainSetOutput = RpcOutput<typeof secretKeychainSetRpc>;
type SecretKeychainClearOutput = RpcOutput<typeof secretKeychainClearRpc>;
type SecretListBwsOutput = RpcOutput<typeof secretListBwsRpc>;

export interface ClientScheduleMeta {
  id: string;
  name: string;
  archiveOnFinish: boolean;
}

interface HostRpcBundle {
  registration: number;
  inboxEpoch: number;
  passiveRead?: {
    epoch: number;
    slot: ReturnType<typeof getHostInboxSlot>;
    request: Promise<HostInboxSnapshot>;
    readers: number;
  };
  overviewEpoch: number;
  secretEpoch: number;
  readFile: ReadFileInvoker;
  listSchedules: ListSchedulesInvoker;
  actOnCard: CardActionInvoker;
  handoffErroredAgent: HandoffErrorInvoker;
  settleReport: SettleReportInvoker;
  respondPermission?: RespondPermissionInvoker;
  fetchInboxSnapshot: (refresh?: boolean) => Promise<HostInboxSnapshot>;
  fetchOverviewSnapshot: (refresh?: boolean, recover?: boolean) => Promise<HostProjectOverviewSnapshot>;
  mutateOverviewGoal: (input: OverviewGoalInput) => Promise<OverviewGoalOutput>;
  dispatchOverviewItem: (input: OverviewDispatchInput) => Promise<OverviewDispatchOutput>;
  settleOverviewItem: (input: OverviewSettleInput) => Promise<OverviewSettleOutput>;
  resetOverviewBrake: (projectKey: string, category?: string) => Promise<OverviewResetBrakeOutput>;
  readOverviewVision: (projectKey: string) => Promise<OverviewVisionReadOutput>;
  saveOverviewVision: (input: OverviewVisionSaveInput) => Promise<OverviewVisionSaveOutput>;
  addOverviewCapture: (input: OverviewCaptureAddInput) => Promise<OverviewCaptureAddOutput>;
  undoOverviewCapture: (captureId: string) => Promise<OverviewCaptureUndoOutput>;
  fetchSecretSnapshot: (refreshCapabilities?: boolean) => Promise<HostSecretRuntimeSnapshot>;
  actOnSecret: (input: SecretActInput) => Promise<SecretActOutput>;
  revokeSudoLease: (agentId: string) => Promise<SecretRevokeLeaseOutput>;
  requestProactiveSecretTicket: (agentId: string) => Promise<SecretProactiveTicketOutput>;
  submitProactiveSecret: (input: SecretProactiveSubmitInput) => Promise<SecretProactiveSubmitOutput>;
  fetchKeychainStatus: (refresh?: boolean) => Promise<SecretKeychainStatusOutput>;
  requestKeychainTicket: () => Promise<SecretKeychainTicketOutput>;
  setKeychainPassword: (input: SecretKeychainSetInput) => Promise<SecretKeychainSetOutput>;
  clearKeychainPassword: () => Promise<SecretKeychainClearOutput>;
  listBwsSecrets: (refresh?: boolean) => Promise<SecretListBwsOutput>;
  fetchHistoryLedger: () => Promise<HostHistorySnapshot>;
  appendHistoryRecord: (record: HistoryLedgerRecord) => Promise<{ ok: boolean }>;
  setDecisionFeedback: (input: SetDecisionFeedbackInput) => Promise<SetDecisionFeedbackOutput>;
  setQuestionFeedback: (input: SetQuestionFeedbackInput) => Promise<SetQuestionFeedbackOutput>;
  removeDismissedHistory: (
    agentId: string,
    target?:
      | string
      | {
          readonly cardId?: string;
          readonly entryId?: string;
          readonly kind?: "structured-question" | "native-question" | "text-question" | "report";
          readonly replyAtIso?: string;
        },
  ) => Promise<{ ok: boolean; removed: number }>;
  getComposer: (agentId: string) => ReturnType<PluginClientContext["composers"]>[number] | undefined;
  focusAgent: (agentId: string) => Promise<boolean>;
  reconnectSubscriptions: () => void;
  // Optional for rolling-upgrade compatibility with mounted pre-upgrade bundles.
  goalConfirmEpoch?: number;
  confirmOverviewGoalsBatch?: (
    input: RpcInput<typeof overviewGoalConfirmBatchRpc>,
  ) => Promise<RpcOutput<typeof overviewGoalConfirmBatchRpc>>;
  getOverviewConfirmBatchStatus?: (
    batchId: string,
  ) => Promise<RpcOutput<typeof overviewGoalConfirmBatchStatusRpc>>;
  cancelOverviewConfirmBatch?: (
    batchId: string,
  ) => Promise<RpcOutput<typeof overviewGoalConfirmCancelBatchRpc>>;
  fetchGoalConfirmSnapshot?: () => Promise<HostGoalConfirmSnapshot>;
  saveGoalConfirmDraft?: (
    input: RpcInput<typeof goalConfirmSaveDraftRpc>,
  ) => Promise<RpcOutput<typeof goalConfirmSaveDraftRpc>>;
  commitGoalConfirmIntent?: (
    input: RpcInput<typeof goalConfirmCommitIntentRpc>,
  ) => Promise<RpcOutput<typeof goalConfirmCommitIntentRpc>>;
  claimGoalConfirmDispatch?: (
    input: RpcInput<typeof goalConfirmClaimDispatchRpc>,
  ) => Promise<RpcOutput<typeof goalConfirmClaimDispatchRpc>>;
  cancelGoalConfirmIntent?: (
    input: RpcInput<typeof goalConfirmCancelIntentRpc>,
  ) => Promise<RpcOutput<typeof goalConfirmCancelIntentRpc>>;
  recordGoalConfirmPartial?: (
    input: RpcInput<typeof goalConfirmRecordPartialRpc>,
  ) => Promise<RpcOutput<typeof goalConfirmRecordPartialRpc>>;
  settleGoalConfirm?: (
    input: RpcInput<typeof goalConfirmSettleRpc>,
  ) => Promise<RpcOutput<typeof goalConfirmSettleRpc>>;
  getGoalConfirmStatus?: (
    input: RpcInput<typeof goalConfirmStatusRpc>,
  ) => Promise<RpcOutput<typeof goalConfirmStatusRpc>>;
  dismissGoalConfirm?: (
    input: RpcInput<typeof goalConfirmDismissRpc>,
  ) => Promise<RpcOutput<typeof goalConfirmDismissRpc>>;
  sendAnnotations?: (
    input: RpcInput<typeof sendAnnotationsRpc>,
  ) => Promise<RpcOutput<typeof sendAnnotationsRpc>>;
  retryFailedAnnotations?: (
    input: RpcInput<typeof retryFailedAnnotationsRpc>,
  ) => Promise<RpcOutput<typeof retryFailedAnnotationsRpc>>;
  restoreFailedAnnotations?: (
    input: RpcInput<typeof restoreFailedAnnotationsRpc>,
  ) => Promise<RpcOutput<typeof restoreFailedAnnotationsRpc>>;
  sendTextQuestion?: (
    input: RpcInput<typeof sendTextQuestionRpc>,
  ) => Promise<RpcOutput<typeof sendTextQuestionRpc>>;
  resolveUncertainOutbox?: (
    input: RpcInput<typeof resolveUncertainOutboxRpc>,
  ) => Promise<RpcOutput<typeof resolveUncertainOutboxRpc>>;
  botsEpoch?: number;
  fetchBotsSnapshot?: () => Promise<HostBotsSnapshot>;
  readBotRuleFile?: (
    input: RpcInput<typeof botsReadRuleFileRpc>,
  ) => Promise<RpcOutput<typeof botsReadRuleFileRpc>>;
  createBot?: (
    input: RpcInput<typeof botsCreateRpc>,
  ) => Promise<RpcOutput<typeof botsCreateRpc>>;
  updateBot?: (
    input: RpcInput<typeof botsUpdateRpc>,
  ) => Promise<RpcOutput<typeof botsUpdateRpc>>;
  archiveBot?: (
    input: RpcInput<typeof botsArchiveRpc>,
  ) => Promise<RpcOutput<typeof botsArchiveRpc>>;
  restoreBot?: (
    input: RpcInput<typeof botsRestoreRpc>,
  ) => Promise<RpcOutput<typeof botsRestoreRpc>>;
  ensureBotMain?: (
    input: RpcInput<typeof botsEnsureMainRpc>,
  ) => Promise<RpcOutput<typeof botsEnsureMainRpc>>;
  rotateBotMain?: (
    input: RpcInput<typeof botsRotateMainRpc>,
  ) => Promise<RpcOutput<typeof botsRotateMainRpc>>;
  createBotTopic?: (
    input: RpcInput<typeof botsCreateTopicRpc>,
  ) => Promise<RpcOutput<typeof botsCreateTopicRpc>>;
  archiveBotTopic?: (
    input: RpcInput<typeof botsArchiveTopicRpc>,
  ) => Promise<RpcOutput<typeof botsArchiveTopicRpc>>;
  markBotViewed?: (
    input: RpcInput<typeof botsMarkViewedRpc>,
  ) => Promise<RpcOutput<typeof botsMarkViewedRpc>>;
  detectLegacyBots?: () => Promise<RpcOutput<typeof botsDetectLegacyRpc>>;
  importLegacyBots?: () => Promise<RpcOutput<typeof botsImportLegacyRpc>>;
  undoLegacyBotsImport?: () => Promise<RpcOutput<typeof botsUndoImportRpc>>;
}

interface SharedRpcBridgeState {
  nextRegistration?: number;
  pendingRegistrations?: Set<number>;
  hosts: Map<string, HostRpcBundle>;
  // Mounted v6 installations still register their callbacks here.
  connect: Set<() => Promise<void>>;
  scheduleCache: Map<string, { expiresAt: number; map: Map<string, ClientScheduleMeta> }>;
  hostWaiters?: Map<string, Set<(bundle: HostRpcBundle) => void>>;
  /** Per-host capability flag negotiated strictly from live host snapshots (re-negotiated on reconnect). */
  asyncOutboxSupportedHosts?: Map<string, boolean>;
}

const BRIDGE_KEY = Symbol.for("paseo-ask-inbox.rpc-bridge.v6");
const SCHEDULE_CACHE_TTL_MS = 30_000;
const METADATA_REGISTRATION_WAIT_MS = 1_500;
const SCHEDULE_RPC_TIMEOUT_MS = 3_000;
const ACTION_REGISTRATION_WAIT_MS = 3_000;
const FOCUS_REGISTRATION_WAIT_MS = 1_500;
const FILE_READ_TIMEOUT_MS = 8_000;

const sharedGlobal = globalThis as typeof globalThis & {
  [BRIDGE_KEY]?: SharedRpcBridgeState;
};

function getSharedState(): SharedRpcBridgeState {
  if (!sharedGlobal[BRIDGE_KEY]) {
    sharedGlobal[BRIDGE_KEY] = {
      hosts: new Map<string, HostRpcBundle>(),
      connect: new Set<() => Promise<void>>(),
      scheduleCache: new Map<string, { expiresAt: number; map: Map<string, ClientScheduleMeta> }>(),
      hostWaiters: new Map<string, Set<(bundle: HostRpcBundle) => void>>(),
    };
  }
  const state = sharedGlobal[BRIDGE_KEY]!;
  if (!state.hostWaiters) {
    state.hostWaiters = new Map<string, Set<(bundle: HostRpcBundle) => void>>();
  }
  if (!state.asyncOutboxSupportedHosts) {
    state.asyncOutboxSupportedHosts = new Map<string, boolean>();
  }
  return state;
}

function notifyHostWaiters(serverId: string, bundle: HostRpcBundle): void {
  const waiters = getSharedState().hostWaiters?.get(serverId);
  if (!waiters || waiters.size === 0) return;
  getSharedState().hostWaiters?.delete(serverId);
  for (const resolve of waiters) {
    resolve(bundle);
  }
}

function withBoundedTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  timeoutMessage: string,
): Promise<T> {
  if (timeoutMs <= 0) {
    return Promise.reject(new Error(timeoutMessage));
  }
  let timer: ReturnType<typeof setTimeout> | null = null;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(timeoutMessage)), timeoutMs);
    }),
  ]).finally(() => {
    if (timer !== null) clearTimeout(timer);
  });
}

type BundleWaitResult =
  | { status: "ready"; bundle: HostRpcBundle }
  | { status: "timeout" }
  | { status: "missing" };

function isHostId(serverId: string): boolean {
  return Boolean(serverId) && serverId === serverId.trim() && serverId !== "local";
}

function canAddressHost(serverId: string): boolean {
  const host = getKnownHostSummary(serverId);
  return isHostId(serverId) && (!host || host.status === "online");
}

function isCurrentBundle(serverId: string, bundle: HostRpcBundle): boolean {
  return getSharedState().hosts.get(serverId) === bundle && canAddressHost(serverId);
}

// A contribution can be replaced or go offline between resolving a waiter and sending its RPC.
function isCurrentTarget(
  serverId: string,
  result: BundleWaitResult,
): result is { status: "ready"; bundle: HostRpcBundle } {
  return result.status === "ready" && isCurrentBundle(serverId, result.bundle);
}

// Optional metadata must not stall fallback scans for hosts without the inbox plugin.
function metadataRegistrationWaitMs(serverId: string): number {
  return getSharedState().pendingRegistrations?.size && getHostInboxSlot(serverId)?.source !== "fallback"
    ? METADATA_REGISTRATION_WAIT_MS
    : 0;
}

function waitForHostRpcBundle(
  serverId: string,
  timeoutMs: number,
): Promise<BundleWaitResult> {
  if (!canAddressHost(serverId)) return Promise.resolve({ status: "missing" });
  const state = getSharedState();
  const immediate = state.hosts.get(serverId);
  if (immediate) return Promise.resolve({ status: "ready", bundle: immediate });
  if (timeoutMs <= 0) return Promise.resolve({ status: "timeout" });

  // Paseo may load the target's contribution after the first read. Only its registration wakes us.
  const waiters = state.hostWaiters!;
  return new Promise<BundleWaitResult>((resolve) => {
    const listeners = waiters.get(serverId) ?? new Set<(bundle: HostRpcBundle) => void>();
    const onRegistered = (bundle: HostRpcBundle) => {
      clearTimeout(timer);
      resolve({ status: "ready", bundle });
    };
    const timer = setTimeout(() => {
      listeners.delete(onRegistered);
      if (!listeners.size && waiters.get(serverId) === listeners) waiters.delete(serverId);
      resolve({ status: "timeout" });
    }, timeoutMs);
    listeners.add(onRegistered);
    waiters.set(serverId, listeners);
  });
}

// Paseo handles transport reconnects. Only a terminated subscription needs a fresh handle.
const RESUBSCRIBE_BACKOFF_MS = [1_000, 2_000, 4_000, 8_000, 10_000] as const;

function openResilientSubscription<T>(params: {
  start: (
    onEvent: (event: T) => void,
    onClosed: (info: { error?: unknown }) => void,
  ) => { readonly ready: Promise<unknown>; release(): Promise<void> };
  onEvent: (event: T) => void;
  onDisconnected: (error: unknown) => void;
  onUnsupported: () => void;
  isDisposed: () => boolean;
  canReconnect: () => boolean;
}): {
  reconnectNow: () => void;
  release: () => void;
} {
  let activeSub: { readonly ready: Promise<unknown>; release(): Promise<void> } | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let attempt = 0;
  let unsupported = false;
  let generation = 0;

  const clearTimer = () => {
    if (retryTimer !== null) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
  };

  const scheduleReconnect = () => {
    if (params.isDisposed() || unsupported || retryTimer !== null || !params.canReconnect()) return;
    const delay =
      RESUBSCRIBE_BACKOFF_MS[Math.min(attempt, RESUBSCRIBE_BACKOFF_MS.length - 1)] ?? 10_000;
    attempt += 1;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      if (params.canReconnect()) open();
    }, delay);
  };

  const handleFailure = (gen: number, error: unknown) => {
    if (gen !== generation || params.isDisposed()) return;
    generation += 1;
    if (activeSub) {
      const stale = activeSub;
      activeSub = null;
      void stale.release().catch(() => {});
    }
    if (error && isUnsupportedSubscriptionError(error)) {
      unsupported = true;
      clearTimer();
      params.onUnsupported();
      return;
    }
    params.onDisconnected(error);
    scheduleReconnect();
  };

  const open = () => {
    if (params.isDisposed() || unsupported) return;
    clearTimer();
    if (activeSub) {
      const prev = activeSub;
      activeSub = null;
      void prev.release().catch(() => {});
    }
    const gen = ++generation;
    let sub: ReturnType<typeof params.start>;
    try {
      sub = params.start(
        (event) => {
          if (gen !== generation || params.isDisposed()) return;
          attempt = 0;
          params.onEvent(event);
        },
        ({ error }) => handleFailure(gen, error),
      );
    } catch (error) {
      handleFailure(gen, error);
      return;
    }
    if (gen === generation) activeSub = sub;
    else void sub.release().catch(() => {});
    void sub.ready.catch((error) => {
      handleFailure(gen, error);
    });
  };

  open();

  return {
    reconnectNow: () => {
      if (params.isDisposed() || unsupported || activeSub || !params.canReconnect()) return;
      attempt = 0;
      open();
    },
    release: () => {
      generation += 1;
      clearTimer();
      if (activeSub) {
        const sub = activeSub;
        activeSub = null;
        void sub.release().catch(() => {});
      }
    },
  };
}

export function connectInboxHostRpc(
  client: PluginClientContext,
  options: {
    onRegistered?: (serverId: string) => void;
  } = {},
): () => void {
  const state = getSharedState();
  let hostId: string | null = null;
  let disposed = false;
  let inboxStreamUnsupported = false;
  let draftStreamUnsupported = false;
  let overviewStreamUnsupported = false;
  let secretStreamUnsupported = false;
  let feedbackStreamUnsupported = false;
  let pendingOverview: HostProjectOverviewSnapshot | null = null;
  let pendingSecretSnapshot: HostSecretRuntimeSnapshot | null = null;
  let pendingGoalConfirmSnapshot: HostGoalConfirmSnapshot | null = null;
  let goalConfirmStreamUnsupported = false;
  let pendingBotsSnapshot: HostBotsSnapshot | null = null;
  let botsStreamUnsupported = false;
  const pendingFeedbackEvents: DecisionFeedbackEvent[] = [];
  let releaseDraftTransport: (() => void) | null = null;
  let releaseAnnotationTransport: (() => void) | null = null;
  let releaseSettledCardTransport: (() => void) | null = null;
  let releaseFollowUpSuggestionTransport: (() => void) | null = null;
  const chatWatches = new Set<{ reconnectNow: () => void }>();
  const releaseWebDraftLifecycle = attachWebDraftLifecycle(webDraftStorageAdapter);
  const releaseWebInboxCacheLifecycle = attachWebInboxCacheLifecycle(webInboxCacheStorageAdapter);

  let inboxResilient: ReturnType<typeof openResilientSubscription<HostInboxSnapshot>> | null = null;
  let draftsResilient: ReturnType<typeof openResilientSubscription<HostDraftsSnapshot>> | null = null;
  let overviewResilient: ReturnType<
    typeof openResilientSubscription<HostProjectOverviewSnapshot>
  > | null = null;
  let secretResilient: ReturnType<
    typeof openResilientSubscription<HostSecretRuntimeSnapshot>
  > | null = null;
  let goalConfirmResilient: ReturnType<
    typeof openResilientSubscription<HostGoalConfirmSnapshot>
  > | null = null;
  let feedbackResilient: ReturnType<
    typeof openResilientSubscription<DecisionFeedbackEvent>
  > | null = null;
  let botsResilient: ReturnType<
    typeof openResilientSubscription<HostBotsSnapshot>
  > | null = null;

  state.nextRegistration = (state.nextRegistration ?? 0) + 1;
  const bundle: HostRpcBundle = {
    registration: state.nextRegistration,
    inboxEpoch: 0,
    overviewEpoch: 0,
    secretEpoch: 0,
    goalConfirmEpoch: 0,
    botsEpoch: 0,
    readFile: (input) => client.rpc(readLinkedFileRpc, input),
    listSchedules: () => client.rpc(listSchedulesMetaRpc, {}),
    actOnCard: (input) => client.rpc(actOnAskCardRpc, input),
    handoffErroredAgent: (input) => client.rpc(handoffErroredAgentRpc, input),
    settleReport: (input) => client.rpc(settleReportRpc, input),
    respondPermission: (input) => client.rpc(respondPermissionRpc, input),
    fetchInboxSnapshot: (refresh = false) => client.rpc(inboxSnapshotRpc, { refresh }),
    fetchOverviewSnapshot: (refresh = false, recover = false) =>
      client.rpc(overviewSnapshotRpc, { refresh, ...(recover ? { recover: true } : {}) }),
    mutateOverviewGoal: (input) => client.rpc(overviewMutateGoalRpc, input),
    confirmOverviewGoalsBatch: (input) => client.rpc(overviewGoalConfirmBatchRpc, input),
    getOverviewConfirmBatchStatus: (batchId) =>
      client.rpc(overviewGoalConfirmBatchStatusRpc, { batchId }),
    cancelOverviewConfirmBatch: (batchId) =>
      client.rpc(overviewGoalConfirmCancelBatchRpc, { batchId }),
    fetchGoalConfirmSnapshot: () => client.rpc(goalConfirmSnapshotRpc, {}),
    saveGoalConfirmDraft: (input) => client.rpc(goalConfirmSaveDraftRpc, input),
    commitGoalConfirmIntent: (input) => client.rpc(goalConfirmCommitIntentRpc, input),
    claimGoalConfirmDispatch: (input) => client.rpc(goalConfirmClaimDispatchRpc, input),
    cancelGoalConfirmIntent: (input) => client.rpc(goalConfirmCancelIntentRpc, input),
    recordGoalConfirmPartial: (input) => client.rpc(goalConfirmRecordPartialRpc, input),
    settleGoalConfirm: (input) => client.rpc(goalConfirmSettleRpc, input),
    getGoalConfirmStatus: (input) => client.rpc(goalConfirmStatusRpc, input),
    dismissGoalConfirm: (input) => client.rpc(goalConfirmDismissRpc, input),
    sendAnnotations: (input) => client.rpc(sendAnnotationsRpc, input),
    retryFailedAnnotations: (input) => client.rpc(retryFailedAnnotationsRpc, input),
    restoreFailedAnnotations: (input) => client.rpc(restoreFailedAnnotationsRpc, input),
    sendTextQuestion: (input) => client.rpc(sendTextQuestionRpc, input),
    resolveUncertainOutbox: (input) => client.rpc(resolveUncertainOutboxRpc, input),
    fetchBotsSnapshot: () => client.rpc(botsSnapshotRpc, {}),
    readBotRuleFile: (input) => client.rpc(botsReadRuleFileRpc, input),
    createBot: (input) => client.rpc(botsCreateRpc, input),
    updateBot: (input) => client.rpc(botsUpdateRpc, input),
    archiveBot: (input) => client.rpc(botsArchiveRpc, input),
    restoreBot: (input) => client.rpc(botsRestoreRpc, input),
    ensureBotMain: (input) => client.rpc(botsEnsureMainRpc, input),
    rotateBotMain: (input) => client.rpc(botsRotateMainRpc, input),
    createBotTopic: (input) => client.rpc(botsCreateTopicRpc, input),
    archiveBotTopic: (input) => client.rpc(botsArchiveTopicRpc, input),
    markBotViewed: (input) => client.rpc(botsMarkViewedRpc, input),
    detectLegacyBots: () => client.rpc(botsDetectLegacyRpc, {}),
    importLegacyBots: () => client.rpc(botsImportLegacyRpc, {}),
    undoLegacyBotsImport: () => client.rpc(botsUndoImportRpc, {}),
    dispatchOverviewItem: (input) => client.rpc(overviewDispatchItemRpc, input),
    settleOverviewItem: (input) => client.rpc(overviewSettleItemRpc, input),
    resetOverviewBrake: (projectKey, category) =>
      client.rpc(overviewResetBrakeRpc, { projectKey, ...(category ? { category } : {}) }),
    readOverviewVision: (projectKey) => client.rpc(overviewVisionReadRpc, { projectKey }),
    saveOverviewVision: (input) => client.rpc(overviewVisionSaveRpc, input),
    addOverviewCapture: (input) => client.rpc(overviewCaptureAddRpc, input),
    undoOverviewCapture: (captureId) => client.rpc(overviewCaptureUndoRpc, { captureId }),
    fetchSecretSnapshot: (refreshCapabilities = false) =>
      client.rpc(secretRuntimeSnapshotRpc, { refreshCapabilities }),
    actOnSecret: (input) => client.rpc(secretActRpc, input),
    revokeSudoLease: (agentId) => client.rpc(secretRevokeLeaseRpc, { agentId }),
    requestProactiveSecretTicket: (agentId) => client.rpc(secretProactiveTicketRpc, { agentId }),
    submitProactiveSecret: (input) => client.rpc(secretProactiveSubmitRpc, input),
    fetchKeychainStatus: (refresh = false) => client.rpc(secretKeychainStatusRpc, { refresh }),
    requestKeychainTicket: () => client.rpc(secretKeychainTicketRpc, {}),
    setKeychainPassword: (input) => client.rpc(secretKeychainSetRpc, input),
    clearKeychainPassword: () => client.rpc(secretKeychainClearRpc, {}),
    listBwsSecrets: (refresh = false) => client.rpc(secretListBwsRpc, { refresh }),
    fetchHistoryLedger: () => client.rpc(historyListRpc, {}),
    appendHistoryRecord: (record) => client.rpc(historyAppendRpc, { record }),
    setDecisionFeedback: (input) => client.rpc(setDecisionFeedbackRpc, input),
    setQuestionFeedback: (input) => client.rpc(setQuestionFeedbackRpc, input),
    removeDismissedHistory: (agentId, target) => {
      const selector = typeof target === "string" ? { cardId: target } : target;
      return client.rpc(historyRemoveDismissedRpc, {
        agentId,
        ...(selector?.cardId ? { cardId: selector.cardId } : {}),
        ...(selector?.entryId ? { entryId: selector.entryId } : {}),
        ...(selector?.kind ? { kind: selector.kind } : {}),
        ...(selector?.replyAtIso ? { replyAtIso: selector.replyAtIso } : {}),
      });
    },
    getComposer: (agentId) =>
      typeof client.composers === "function" ? client.composers({ agentId })[0] : undefined,
    focusAgent: async (agentId) => {
      const target = client.composers({ agentId })[0];
      if (!target) return false;
      try {
        await target.focus();
        return true;
      } catch {
        return false;
      }
    },
    reconnectSubscriptions: () => {
      inboxResilient?.reconnectNow();
      draftsResilient?.reconnectNow();
      overviewResilient?.reconnectNow();
      secretResilient?.reconnectNow();
      goalConfirmResilient?.reconnectNow();
      feedbackResilient?.reconnectNow();
      botsResilient?.reconnectNow();
      for (const watch of chatWatches) watch.reconnectNow();
    },
  };

  const isDisposed = () => disposed || (hostId !== null && state.hosts.get(hostId) !== bundle);
  const canReconnect = () => hostId
    ? canAddressHost(hostId)
    : state.pendingRegistrations?.has(bundle.registration) === true;

  const annotationTransport: AnnotationTransport = {
    watch: (agentId, onEvent) => {
      const watch = openResilientSubscription<AnnotationSessionEvent>({
        start: (push, onClosed) =>
          client.subscribe(annotationSessionEventsSub, { agentId }, push, { onClosed }),
        onEvent,
        onDisconnected: () => {},
        onUnsupported: () => {},
        isDisposed,
        canReconnect,
      });
      chatWatches.add(watch);
      return {
        release: () => {
          chatWatches.delete(watch);
          watch.release();
        },
      };
    },
    apply: (agentId, ops) => client.rpc(applyAnnotationOpsRpc, { agentId, ...ops }),
    supportsAsyncSend: () =>
      Boolean(hostId && getSharedState().asyncOutboxSupportedHosts?.get(hostId) === true),
    send: (input) => client.rpc(sendAnnotationsRpc, input),
    retryFailed: (agentId, outboxId) =>
      client.rpc(retryFailedAnnotationsRpc, { agentId, outboxId }),
    restoreFailed: (agentId, outboxId) =>
      client.rpc(restoreFailedAnnotationsRpc, { agentId, outboxId }),
    resolveUncertain: (agentId, outboxId, action) =>
      client.rpc(resolveUncertainOutboxRpc, { agentId, outboxId, action }),
  };

  const settledCardTransport: SettledCardTransport = {
    watch: (agentId, onEvent, onUnavailable) => {
      const watch = openResilientSubscription<SettledCardEvent>({
        start: (push, onClosed) =>
          client.subscribe(settledCardEventsSub, { agentId }, push, { onClosed }),
        onEvent,
        onDisconnected: onUnavailable,
        onUnsupported: onUnavailable,
        isDisposed,
        canReconnect,
      });
      chatWatches.add(watch);
      return {
        release: () => {
          chatWatches.delete(watch);
          watch.release();
        },
      };
    },
  };

  const followUpSuggestionTransport: FollowUpSuggestionTransport = {
    watch: (agentId, onEvent, onUnavailable) => {
      const watch = openResilientSubscription<FollowUpSuggestionEvent>({
        start: (push, onClosed) =>
          client.subscribe(followUpSuggestionEventsSub, { agentId }, push, { onClosed }),
        onEvent,
        onDisconnected: onUnavailable,
        onUnsupported: () => {
          if (hostId) markHostFollowUpSuggestionUnsupported(hostId);
          onUnavailable();
        },
        isDisposed,
        canReconnect,
      });
      chatWatches.add(watch);
      return {
        release: () => {
          chatWatches.delete(watch);
          watch.release();
        },
      };
    },
    dismiss: (agentId, suggestionId) =>
      client.rpc(dismissFollowUpSuggestionRpc, { agentId, suggestionId }),
    spawnTopic: (agentId, suggestionId) =>
      client.rpc(spawnFollowUpTopicRpc, { agentId, suggestionId }),
  };

  state.pendingRegistrations ??= new Set<number>();
  state.pendingRegistrations.add(bundle.registration);
  beginOverviewConnection(bundle.registration);
  const finishRegistration = () => {
    clearTimeout(identityDeadline);
    state.pendingRegistrations?.delete(bundle.registration);
    // A slow, unidentified peer may still be a second primary until its overview is ruled out.
    if (hostId || disposed || overviewStreamUnsupported) endOverviewConnection(bundle.registration);
  };
  const identityDeadline = setTimeout(finishRegistration, METADATA_REGISTRATION_WAIT_MS);

  const registerHost = (resolvedId: string): boolean => {
    if (disposed || !isHostId(resolvedId)) return false;
    const current = state.hosts.get(resolvedId);
    if (hostId) return hostId === resolvedId && current === bundle;
    hostId = resolvedId;
    if (current && current.registration > bundle.registration) {
      finishRegistration();
      return false;
    }
    state.hosts.set(resolvedId, bundle);
    state.scheduleCache.delete(resolvedId);
    releaseDraftTransport = registerHostDraftTransport(resolvedId, {
      upsertDraft: (input) => client.rpc(upsertDraftRpc, input),
      deleteDraft: (input) => client.rpc(deleteDraftRpc, input),
    });
    if (draftStreamUnsupported) markHostDraftSyncUnsupported(resolvedId);
    releaseAnnotationTransport = registerAnnotationTransport(resolvedId, annotationTransport);
    releaseSettledCardTransport = registerSettledCardTransport(resolvedId, settledCardTransport);
    releaseFollowUpSuggestionTransport = registerFollowUpSuggestionTransport(
      resolvedId,
      followUpSuggestionTransport,
    );
    if (inboxStreamUnsupported) markHostSubscriptionUnsupported(resolvedId);
    else markHostSubscriptionActive(resolvedId, false);
    if (pendingOverview?.serverId === resolvedId) {
      receiveHostOverviewSnapshot(pendingOverview, bundle.registration);
    } else {
      registerOverviewHost(resolvedId, bundle.registration);
    }
    pendingOverview = null;
    if (overviewStreamUnsupported) markHostOverviewUnsupported(resolvedId, bundle.registration);
    if (pendingSecretSnapshot?.serverId === resolvedId) {
      receiveHostSecretSnapshot(
        pendingSecretSnapshot,
        bundle.registration * 1_000_000 + bundle.secretEpoch,
      );
    }
    pendingSecretSnapshot = null;
    if (secretStreamUnsupported) markHostSecretRuntimeUnsupported(resolvedId);
    if (pendingGoalConfirmSnapshot?.serverId === resolvedId) {
      receiveHostGoalConfirmSnapshot(
        pendingGoalConfirmSnapshot,
        bundle.registration * 1_000_000 + (bundle.goalConfirmEpoch ?? 0),
      );
    }
    pendingGoalConfirmSnapshot = null;
    if (goalConfirmStreamUnsupported) markHostGoalConfirmUnsupported(resolvedId);
    if (pendingBotsSnapshot?.serverId === resolvedId) {
      receiveHostBotsSnapshot(pendingBotsSnapshot, bundle.registration);
    } else {
      registerBotHost(resolvedId, bundle.registration);
    }
    pendingBotsSnapshot = null;
    if (botsStreamUnsupported) markHostBotsUnsupported(resolvedId, bundle.registration);
    if (feedbackStreamUnsupported) {
      markHostDecisionFeedbackSupported(resolvedId, false);
    } else if (pendingFeedbackEvents.length > 0) {
      for (const ev of pendingFeedbackEvents.splice(0, pendingFeedbackEvents.length)) {
        receiveDecisionFeedbackEvent(resolvedId, ev, bundle.registration);
      }
    }
    if (!state.pendingRegistrations?.has(bundle.registration)) bundle.reconnectSubscriptions();
    finishRegistration();
    notifyHostWaiters(resolvedId, bundle);
    options.onRegistered?.(resolvedId);
    void client
      .rpc(restorePendingCardsRpc, {})
      .then(({ failed }) => {
        if (failed) console.warn("Ask Inbox recovery incomplete", resolvedId, failed);
      })
      .catch((error) => console.warn("Ask Inbox recovery unavailable", resolvedId, error));
    return true;
  };

  inboxResilient = openResilientSubscription<HostInboxSnapshot>({
    start: (onEvent, onClosed) => client.subscribe(inboxEventsSub, {}, onEvent, { onClosed }),
    onEvent: (snapshot) => {
      if (!registerHost(snapshot.serverId)) return;
      if (
        snapshot.supportsDecisionFeedback === true &&
        typeof bundle.setDecisionFeedback === "function"
      ) {
        markHostDecisionFeedbackSupported(snapshot.serverId, true);
      }
      if (
        snapshot.supportsPerQuestionFeedback === true &&
        typeof bundle.setQuestionFeedback === "function"
      ) {
        markHostPerQuestionFeedbackSupported(snapshot.serverId, true);
      }
      state.asyncOutboxSupportedHosts?.set(
        snapshot.serverId,
        snapshot.supportsAsyncOutbox === true &&
          typeof bundle.sendAnnotations === "function" &&
          typeof bundle.sendTextQuestion === "function",
      );
      if (!receiveHostSnapshot(snapshot, "subscription")) return;
      reconcileLocalDraftsWithActiveItems(
        snapshot.serverId,
        new Set(snapshot.items.map((item) => item.fingerprint)),
      );
    },
    onDisconnected: () => {
      bundle.inboxEpoch += 1;
      if (hostId) {
        state.asyncOutboxSupportedHosts?.delete(hostId);
        markHostSubscriptionActive(hostId, false);
      }
    },
    onUnsupported: () => {
      inboxStreamUnsupported = true;
      if (hostId) markHostSubscriptionUnsupported(hostId);
    },
    isDisposed,
    canReconnect,
  });

  draftsResilient = openResilientSubscription<HostDraftsSnapshot>({
    start: (onEvent, onClosed) => client.subscribe(draftEventsSub, {}, onEvent, { onClosed }),
    onEvent: (snapshot) => {
      if (!registerHost(snapshot.serverId)) return;
      mergeRemoteDraftsSnapshot(snapshot);
    },
    onDisconnected: () => {},
    onUnsupported: () => {
      draftStreamUnsupported = true;
      if (hostId) markHostDraftSyncUnsupported(hostId);
    },
    isDisposed,
    canReconnect,
  });

  overviewResilient = openResilientSubscription<HostProjectOverviewSnapshot>({
    start: (onEvent, onClosed) => client.subscribe(overviewEventsSub, {}, onEvent, { onClosed }),
    onEvent: (snapshot) => {
      if (!isHostId(snapshot.serverId)) return;
      // Overview roles must belong to this installation before they can affect writing.
      if (!hostId) pendingOverview = snapshot;
      else if (hostId === snapshot.serverId) receiveHostOverviewSnapshot(snapshot, bundle.registration);
    },
    onDisconnected: () => {
      bundle.overviewEpoch += 1;
      pendingOverview = null;
      if (hostId) markHostOverviewUnsettled(hostId, bundle.registration);
    },
    onUnsupported: () => {
      overviewStreamUnsupported = true;
      pendingOverview = null;
      if (hostId) markHostOverviewUnsupported(hostId, bundle.registration);
      else if (!state.pendingRegistrations?.has(bundle.registration)) endOverviewConnection(bundle.registration);
    },
    isDisposed,
    canReconnect,
  });

  secretResilient = openResilientSubscription<HostSecretRuntimeSnapshot>({
    start: (onEvent, onClosed) => client.subscribe(secretRuntimeEventsSub, {}, onEvent, { onClosed }),
    onEvent: (snapshot) => {
      if (!isHostId(snapshot.serverId)) return;
      if (!hostId) pendingSecretSnapshot = snapshot;
      else if (hostId === snapshot.serverId) {
        receiveHostSecretSnapshot(
          snapshot,
          bundle.registration * 1_000_000 + bundle.secretEpoch,
        );
      }
    },
    onDisconnected: () => {
      bundle.secretEpoch += 1;
      pendingSecretSnapshot = null;
      if (hostId) {
        clearHostSecretSnapshot(hostId, bundle.registration * 1_000_000 + bundle.secretEpoch);
      }
    },
    onUnsupported: () => {
      secretStreamUnsupported = true;
      pendingSecretSnapshot = null;
      if (hostId) markHostSecretRuntimeUnsupported(hostId);
    },
    isDisposed,
    canReconnect,
  });

  goalConfirmResilient = openResilientSubscription<HostGoalConfirmSnapshot>({
    start: (onEvent, onClosed) => client.subscribe(goalConfirmEventsSub, {}, onEvent, { onClosed }),
    onEvent: (snapshot) => {
      if (!isHostId(snapshot.serverId)) return;
      if (!hostId) pendingGoalConfirmSnapshot = snapshot;
      else if (hostId === snapshot.serverId) {
        receiveHostGoalConfirmSnapshot(
          snapshot,
          bundle.registration * 1_000_000 + (bundle.goalConfirmEpoch ?? 0),
        );
      }
    },
    onDisconnected: () => {
      bundle.goalConfirmEpoch = (bundle.goalConfirmEpoch ?? 0) + 1;
      pendingGoalConfirmSnapshot = null;
      if (hostId) {
        // Keep last authoritative cards cached during transient disconnect; clear only on definitive snapshot.
        markHostGoalConfirmOffline(
          hostId,
          bundle.registration * 1_000_000 + (bundle.goalConfirmEpoch ?? 0),
        );
      }
    },
    onUnsupported: () => {
      goalConfirmStreamUnsupported = true;
      pendingGoalConfirmSnapshot = null;
      if (hostId) markHostGoalConfirmUnsupported(hostId);
    },
    isDisposed,
    canReconnect,
  });

  feedbackResilient = openResilientSubscription<DecisionFeedbackEvent>({
    start: (onEvent, onClosed) =>
      client.subscribe(decisionFeedbackEventsSub, {}, onEvent, { onClosed }),
    onEvent: (event) => {
      if (!hostId) {
        if (event.kind === "snapshot") {
          pendingFeedbackEvents.length = 0;
        }
        pendingFeedbackEvents.push(event);
        return;
      }
      receiveDecisionFeedbackEvent(hostId, event, bundle.registration);
    },
    onDisconnected: () => {},
    onUnsupported: () => {
      feedbackStreamUnsupported = true;
      pendingFeedbackEvents.length = 0;
      if (hostId) markHostDecisionFeedbackSupported(hostId, false);
    },
    isDisposed,
    canReconnect,
  });

  botsResilient = openResilientSubscription<HostBotsSnapshot>({
    start: (onEvent, onClosed) => client.subscribe(botsEventsSub, {}, onEvent, { onClosed }),
    onEvent: (snapshot) => {
      if (!isHostId(snapshot.serverId)) return;
      if (!hostId) {
        pendingBotsSnapshot = snapshot;
        void registerHost(snapshot.serverId);
        return;
      }
      if (hostId === snapshot.serverId) {
        receiveHostBotsSnapshot(snapshot, bundle.registration);
      }
    },
    onDisconnected: () => {
      bundle.botsEpoch = (bundle.botsEpoch ?? 0) + 1;
      pendingBotsSnapshot = null;
      if (hostId) markHostBotsOffline(hostId, bundle.registration);
    },
    onUnsupported: () => {
      botsStreamUnsupported = true;
      pendingBotsSnapshot = null;
      if (hostId) markHostBotsUnsupported(hostId, bundle.registration);
    },
    isDisposed,
    canReconnect,
  });

  // The installation exposes self through its directory even when the data streams are slow.
  async function identifyInstallation() {
    let directory;
    try {
      directory = await client.paseo.hosts.list();
    } catch {
      // Inbox and draft events can still register this installation.
      finishRegistration();
      return;
    }
    const { self } = directory;
    if (!self || !registerHost(self.serverId)) {
      finishRegistration();
      return;
    }
    if (!inboxStreamUnsupported && !getHostInboxSlot(self.serverId)) {
      markHostSyncing(self.serverId, "subscription");
    }
  }

  if (!hostId) void identifyInstallation();

  return () => {
    releaseAnnotationTransport?.();
    releaseAnnotationTransport = null;
    releaseSettledCardTransport?.();
    releaseSettledCardTransport = null;
    releaseFollowUpSuggestionTransport?.();
    releaseFollowUpSuggestionTransport = null;
    disposed = true;
    inboxResilient?.release();
    draftsResilient?.release();
    overviewResilient?.release();
    secretResilient?.release();
    goalConfirmResilient?.release();
    feedbackResilient?.release();
    botsResilient?.release();
    releaseDraftTransport?.();
    releaseDraftTransport = null;
    releaseWebDraftLifecycle();
    releaseWebInboxCacheLifecycle();
    finishRegistration();
    if (hostId && state.hosts.get(hostId) === bundle) {
      state.hosts.delete(hostId);
      state.asyncOutboxSupportedHosts?.delete(hostId);
      markHostSubscriptionActive(hostId, false);
      markHostOverviewOffline(hostId, bundle.registration);
      bundle.secretEpoch += 1;
      clearHostSecretSnapshot(hostId, bundle.registration * 1_000_000 + bundle.secretEpoch);
      bundle.goalConfirmEpoch = (bundle.goalConfirmEpoch ?? 0) + 1;
      clearHostGoalConfirmSnapshot(
        hostId,
        bundle.registration * 1_000_000 + (bundle.goalConfirmEpoch ?? 0),
      );
      clearHostDecisionFeedback(hostId);
      markHostBotsOffline(hostId, bundle.registration);
    }
  };
}

export function hasHostRpcBundle(serverId: string): boolean {
  return isHostId(serverId) && getSharedState().hosts.has(serverId);
}

/** Reads the host's live composer snapshot without relying on a possibly unmounted component ref. */
export function resolveLiveComposerOnHost(
  serverId: string,
  agentId: string,
): ReturnType<PluginClientContext["composers"]>[number] | undefined {
  return getSharedState().hosts.get(serverId)?.getComposer(agentId);
}

export function ensureHostSubscription(serverId: string): void {
  if (canAddressHost(serverId)) getSharedState().hosts.get(serverId)?.reconnectSubscriptions();
}

export async function refreshHostInboxOnServer(
  serverId: string,
  force = true,
  timeoutMs = 5_000,
): Promise<HostInboxSnapshot | null> {
  if (!hasHostRpcBundle(serverId) && getHostInboxSlot(serverId)?.source === "fallback") return null;
  const deadline = Date.now() + timeoutMs;
  // Leave room for a legacy scan when Paseo has no installation for this host.
  const registrationMs = getSharedState().pendingRegistrations?.size
    ? timeoutMs
    : Math.min(timeoutMs, METADATA_REGISTRATION_WAIT_MS);
  const waited = await waitForHostRpcBundle(serverId, registrationMs);
  if (waited.status === "timeout") {
    if (registrationMs < timeoutMs) return null;
    throw new Error("HOST_SNAPSHOT_TIMEOUT");
  }
  if (!isCurrentTarget(serverId, waited)) {
    return null;
  }

  const remainingMs = deadline - Date.now();
  if (remainingMs <= 0) {
    throw new Error("HOST_SNAPSHOT_TIMEOUT");
  }

  const { bundle } = waited;
  const { inboxEpoch } = bundle;
  const start = getHostSnapshotPosition(serverId);
  const replaced = () => !isCurrentBundle(serverId, bundle) || bundle.inboxEpoch !== inboxEpoch;
  const slot = getHostInboxSlot(serverId);
  const pending = bundle.passiveRead;
  let read: HostRpcBundle["passiveRead"];
  try {
    // The sidebar and open inbox can hit the same fallback deadline. Keep caller timeouts independent.
    if (force) {
      bundle.passiveRead = undefined;
    } else {
      read = pending && pending.epoch === inboxEpoch && pending.slot === slot
        ? pending
        : { epoch: inboxEpoch, slot, request: bundle.fetchInboxSnapshot(false), readers: 0 };
      read.readers++;
      bundle.passiveRead = read;
    }
    const snapshot = await withBoundedTimeout(
      read?.request ?? bundle.fetchInboxSnapshot(true), remainingMs, "HOST_SNAPSHOT_TIMEOUT",
    );
    if (replaced() || snapshot.serverId !== serverId) return null;
    const latest = getHostSnapshotPosition(serverId);
    if (!force && latest !== start && getHostInboxSlot(serverId)?.snapshot === snapshot) return snapshot;
    // The first event of a new process can win before we ever learn the previous process ID.
    if (
      (latest !== start && latest?.instanceId !== snapshot.instanceId) ||
      !receiveHostSnapshot(snapshot, "rpc")
    ) {
      return latest !== start ? getHostInboxSlot(serverId)?.snapshot ?? null : null;
    }
    return snapshot;
  } catch (error) {
    if (replaced() || start !== getHostSnapshotPosition(serverId)) return null;
    if (isUnsupportedSubscriptionError(error)) {
      markHostSubscriptionUnsupported(serverId);
      return null;
    }
    if (error instanceof Error && error.message === "HOST_SNAPSHOT_TIMEOUT") {
      throw error;
    }
    markHostSyncFailed(
      serverId,
      error instanceof Error ? error.message : "refresh failed",
      "rpc",
    );
    return null;
  } finally {
    if (read && --read.readers === 0 && bundle.passiveRead === read) bundle.passiveRead = undefined;
  }
}

export async function fetchHostScheduleMap(
  serverId: string,
  forceRefresh = false,
  options: {
    connectWaitMs?: number;
    rpcTimeoutMs?: number;
  } = {},
): Promise<Map<string, ClientScheduleMeta>> {
  const state = getSharedState();
  const now = Date.now();
  const cached = state.scheduleCache.get(serverId);
  if (!forceRefresh && cached && cached.expiresAt > now) {
    return cached.map;
  }

  const waited = await waitForHostRpcBundle(
    serverId,
    options.connectWaitMs ?? metadataRegistrationWaitMs(serverId),
  );
  if (!isCurrentTarget(serverId, waited)) {
    return cached?.map ?? new Map<string, ClientScheduleMeta>();
  }

  try {
    const result = await withBoundedTimeout(
      waited.bundle.listSchedules(),
      options.rpcTimeoutMs ?? SCHEDULE_RPC_TIMEOUT_MS,
      "HOST_SCHEDULES_TIMEOUT",
    );
    if (!isCurrentTarget(serverId, waited)) return new Map<string, ClientScheduleMeta>();
    const map = new Map<string, ClientScheduleMeta>();
    for (const item of result.schedules) {
      map.set(item.id, item);
    }
    state.scheduleCache.set(serverId, {
      expiresAt: Date.now() + SCHEDULE_CACHE_TTL_MS,
      map,
    });
    return map;
  } catch {
    return cached?.map ?? new Map<string, ClientScheduleMeta>();
  }
}

export async function actOnCardOnHost(
  serverId: string,
  input: CardActionInput,
  connectWaitMs = ACTION_REGISTRATION_WAIT_MS,
): Promise<CardActionOutput> {
  const waited = await waitForHostRpcBundle(serverId, connectWaitMs);
  if (!isCurrentTarget(serverId, waited)) {
    throw new Error("此主机的收件箱连接尚未就绪，请稍后重试");
  }
  return waited.bundle.actOnCard(input);
}

export async function handoffErroredAgentOnHost(
  serverId: string,
  input: HandoffErrorInput,
  connectWaitMs = ACTION_REGISTRATION_WAIT_MS,
): Promise<HandoffErrorOutput> {
  const waited = await waitForHostRpcBundle(serverId, connectWaitMs);
  if (!isCurrentTarget(serverId, waited)) {
    throw new Error("此主机的收件箱连接尚未就绪，请稍后重试");
  }
  return waited.bundle.handoffErroredAgent(input);
}

export async function focusAgentOnHost(
  serverId: string,
  agentId: string,
  connectWaitMs = FOCUS_REGISTRATION_WAIT_MS,
): Promise<boolean> {
  const waited = await waitForHostRpcBundle(serverId, connectWaitMs);
  if (!isCurrentTarget(serverId, waited)) return false;
  return waited.bundle.focusAgent(agentId);
}

export async function fetchHostHistoryLedger(
  serverId: string,
  options: {
    connectWaitMs?: number;
    rpcTimeoutMs?: number;
  } = {},
): Promise<HostHistorySnapshot | null> {
  const waited = await waitForHostRpcBundle(
    serverId,
    options.connectWaitMs ?? metadataRegistrationWaitMs(serverId),
  );
  if (!isCurrentTarget(serverId, waited)) return null;
  try {
    return await withBoundedTimeout(
      waited.bundle.fetchHistoryLedger(),
      options.rpcTimeoutMs ?? 4_000,
      "HOST_HISTORY_TIMEOUT",
    );
  } catch {
    return null;
  }
}

export async function settleReportOnHost(
  serverId: string,
  input: SettleReportInput,
  connectWaitMs = ACTION_REGISTRATION_WAIT_MS,
): Promise<{ supported: true; result: SettleReportOutput } | { supported: false }> {
  const waited = await waitForHostRpcBundle(serverId, connectWaitMs);
  if (!isCurrentTarget(serverId, waited)) {
    throw new Error("HOST_RPC_UNREACHABLE");
  }
  if (typeof waited.bundle.settleReport !== "function") {
    return { supported: false };
  }
  try {
    const result = await withBoundedTimeout(
      waited.bundle.settleReport(input),
      10_000,
      "HOST_SETTLE_REPORT_TIMEOUT",
    );
    if (
      !result ||
      (result.status !== "replied" &&
        result.status !== "read" &&
        result.status !== "already-settled" &&
        result.status !== "open" &&
        result.status !== "not-found")
    ) {
      return { supported: false };
    }
    return { supported: true, result };
  } catch (error) {
    if (isUnsupportedSubscriptionError(error)) {
      return { supported: false };
    }
    throw error;
  }
}

export async function respondPermissionOnHost(
  serverId: string,
  input: RespondPermissionInput,
  connectWaitMs = ACTION_REGISTRATION_WAIT_MS,
): Promise<{ supported: true; result: RespondPermissionOutput } | { supported: false }> {
  const waited = await waitForHostRpcBundle(serverId, connectWaitMs);
  if (!isCurrentTarget(serverId, waited)) {
    throw new Error("HOST_RPC_UNREACHABLE");
  }
  if (typeof waited.bundle.respondPermission !== "function") {
    return { supported: false };
  }
  try {
    const result = await withBoundedTimeout(
      waited.bundle.respondPermission(input),
      10_000,
      "HOST_RESPOND_PERMISSION_TIMEOUT",
    );
    if (!result || (result.status !== "sent" && result.status !== "stale")) {
      return { supported: false };
    }
    return { supported: true, result };
  } catch (error) {
    if (isUnsupportedSubscriptionError(error)) {
      return { supported: false };
    }
    throw error;
  }
}

export async function appendHistoryOnHostStrict(
  serverId: string,
  record: HistoryLedgerRecord,
  connectWaitMs = metadataRegistrationWaitMs(serverId),
): Promise<{ supported: boolean; ok: boolean }> {
  const waited = await waitForHostRpcBundle(serverId, connectWaitMs);
  if (!isCurrentTarget(serverId, waited)) {
    throw new Error("HOST_HISTORY_UNREACHABLE");
  }
  if (typeof waited.bundle.appendHistoryRecord !== "function") {
    return { supported: false, ok: false };
  }
  try {
    const result = await withBoundedTimeout(
      waited.bundle.appendHistoryRecord(record),
      4_000,
      "HOST_HISTORY_APPEND_TIMEOUT",
    );
    if (typeof result?.ok !== "boolean") {
      return { supported: false, ok: false };
    }
    return { supported: true, ok: result.ok };
  } catch (error) {
    if (isUnsupportedSubscriptionError(error)) {
      return { supported: false, ok: false };
    }
    throw error;
  }
}

export async function appendHistoryOnHost(
  serverId: string,
  record: HistoryLedgerRecord,
  connectWaitMs = metadataRegistrationWaitMs(serverId),
): Promise<boolean> {
  const waited = await waitForHostRpcBundle(serverId, connectWaitMs);
  if (!isCurrentTarget(serverId, waited)) return false;
  try {
    const result = await withBoundedTimeout(
      waited.bundle.appendHistoryRecord(record),
      4_000,
      "HOST_HISTORY_APPEND_TIMEOUT",
    );
    return result.ok;
  } catch {
    return false;
  }
}

export async function removeDismissedHistoryOnHost(
  serverId: string,
  agentId: string,
  target?:
    | string
    | {
        readonly cardId?: string;
        readonly entryId?: string;
        readonly kind?: "structured-question" | "native-question" | "text-question" | "report";
        readonly replyAtIso?: string;
      },
  connectWaitMs = metadataRegistrationWaitMs(serverId),
): Promise<boolean> {
  const waited = await waitForHostRpcBundle(serverId, connectWaitMs);
  if (!isCurrentTarget(serverId, waited)) return false;
  try {
    const result = await withBoundedTimeout(
      waited.bundle.removeDismissedHistory(agentId, target),
      4_000,
      "HOST_HISTORY_REMOVE_TIMEOUT",
    );
    return result.ok;
  } catch {
    return false;
  }
}

export function clearScheduleMetaCache(): void {
  getSharedState().scheduleCache.clear();
}

export function resetRpcBridgeForTests(): void {
  const state = getSharedState();
  state.hosts.clear();
  state.connect.clear();
  state.scheduleCache.clear();
  state.hostWaiters?.clear();
  state.pendingRegistrations?.clear();
  state.asyncOutboxSupportedHosts?.clear();
}

export function hostSupportsAsyncOutbox(serverId: string): boolean {
  const state = getSharedState();
  const bundle = state.hosts.get(serverId);
  return Boolean(
    bundle &&
      state.asyncOutboxSupportedHosts?.get(serverId) === true &&
      typeof bundle.sendAnnotations === "function" &&
      typeof bundle.sendTextQuestion === "function",
  );
}

export async function sendTextQuestionOnHost(
  serverId: string,
  input: RpcInput<typeof sendTextQuestionRpc>,
  connectWaitMs = ACTION_REGISTRATION_WAIT_MS,
): Promise<RpcOutput<typeof sendTextQuestionRpc>> {
  const waited = await waitForHostRpcBundle(serverId, connectWaitMs);
  if (!isCurrentTarget(serverId, waited) || typeof waited.bundle.sendTextQuestion !== "function") {
    throw new Error("此主机的收件箱连接尚未就绪，请稍后重试");
  }
  return waited.bundle.sendTextQuestion(input);
}

export async function resolveUncertainOutboxOnHost(
  serverId: string,
  input: RpcInput<typeof resolveUncertainOutboxRpc>,
  connectWaitMs = ACTION_REGISTRATION_WAIT_MS,
): Promise<RpcOutput<typeof resolveUncertainOutboxRpc>> {
  const waited = await waitForHostRpcBundle(serverId, connectWaitMs);
  if (
    !isCurrentTarget(serverId, waited) ||
    typeof waited.bundle.resolveUncertainOutbox !== "function"
  ) {
    return { ok: false, error: "此主机暂不支持该操作或当前不可达" };
  }
  return withBoundedTimeout(waited.bundle.resolveUncertainOutbox(input), 10_000, "核对投递状态超时");
}

export async function refreshOverviewOnConnectedHosts(force = true): Promise<void> {
  const entries = Array.from(getSharedState().hosts.entries());
  await Promise.all(
    entries.map(async ([serverId, bundle]) => {
      if (!canAddressHost(serverId)) return;
      const reg = bundle.registration;
      const epoch = bundle.overviewEpoch;
      try {
        const snap = await withBoundedTimeout(
          bundle.fetchOverviewSnapshot(force, false),
          8_000,
          "HOST_OVERVIEW_TIMEOUT",
        );
        // Drop stale refresh responses if host disconnected, re-registered, or overview stream dropped while in flight.
        if (!isCurrentBundle(serverId, bundle) || bundle.overviewEpoch !== epoch) {
          return;
        }
        if (snap && snap.serverId === serverId && serverId !== "local") {
          receiveHostOverviewSnapshot(snap, reg);
        }
      } catch {
        // Older host or transient error; keep existing snapshot.
      }
    }),
  );
}

/** Triggers pending capture recovery ONLY after all connected hosts report roles and a unique online primary is confirmed. */
export async function recoverOverviewCapturesOnPrimary(serverId: string): Promise<boolean> {
  const state = computeCrossHostOverviewState();
  if (!state.recoveryReady || state.multiPrimaryConflict || state.primaryHostId !== serverId) {
    return false;
  }
  const bundle = getSharedState().hosts.get(serverId);
  if (!bundle || !canAddressHost(serverId)) return false;
  const reg = bundle.registration;
  const epoch = bundle.overviewEpoch;
  try {
    const snap = await withBoundedTimeout(
      bundle.fetchOverviewSnapshot(false, true),
      8_000,
      "HOST_OVERVIEW_TIMEOUT",
    );
    if (!isCurrentBundle(serverId, bundle) || bundle.overviewEpoch !== epoch) {
      return false;
    }
    if (snap && snap.serverId === serverId && serverId !== "local") {
      receiveHostOverviewSnapshot(snap, reg);
    }
    return true;
  } catch {
    return false;
  }
}

export async function mutateOverviewGoalOnHost(
  serverId: string,
  input: OverviewGoalInput,
): Promise<OverviewGoalOutput> {
  const waited = await waitForHostRpcBundle(serverId, ACTION_REGISTRATION_WAIT_MS);
  if (!isCurrentTarget(serverId, waited)) {
    return { ok: false, error: "主写入主机当前不可达，请稍后重试" };
  }
  return withBoundedTimeout(waited.bundle.mutateOverviewGoal(input), 10_000, "保存目标超时");
}

export async function confirmOverviewGoalsBatchOnHost(
  serverId: string,
  input: RpcInput<typeof overviewGoalConfirmBatchRpc>,
): Promise<RpcOutput<typeof overviewGoalConfirmBatchRpc>> {
  const waited = await waitForHostRpcBundle(serverId, ACTION_REGISTRATION_WAIT_MS);
  if (!isCurrentTarget(serverId, waited)) {
    return {
      ok: false,
      results: [],
      appliedCount: 0,
      conflictCount: 0,
      error: "主写入主机当前离线或不可达",
    };
  }
  if (typeof waited.bundle.confirmOverviewGoalsBatch !== "function") {
    return {
      ok: false,
      results: [],
      appliedCount: 0,
      conflictCount: 0,
      error: "主写入主机尚未升级，暂无法写回目标确认，请先更新主写入主机",
    };
  }
  return withBoundedTimeout(
    waited.bundle.confirmOverviewGoalsBatch(input),
    15_000,
    "写回目标确认超时",
  );
}

export async function refreshOverviewSnapshotOnPrimary(
  serverId: string,
): Promise<HostProjectOverviewSnapshot | null> {
  const bundle = getSharedState().hosts.get(serverId);
  if (!bundle || !canAddressHost(serverId)) return null;
  const reg = bundle.registration;
  const epoch = bundle.overviewEpoch;
  try {
    const snap = await withBoundedTimeout(
      bundle.fetchOverviewSnapshot(true, false),
      8_000,
      "HOST_OVERVIEW_TIMEOUT",
    );
    if (!isCurrentBundle(serverId, bundle) || bundle.overviewEpoch !== epoch) {
      return null;
    }
    if (snap && snap.serverId === serverId && serverId !== "local") {
      receiveHostOverviewSnapshot(snap, reg);
      return snap;
    }
    return null;
  } catch {
    return null;
  }
}

export async function getOverviewConfirmBatchStatusOnHost(
  serverId: string,
  batchId: string,
): Promise<
  | ({ readonly ok: true } & RpcOutput<typeof overviewGoalConfirmBatchStatusRpc>)
  | { readonly ok: false; readonly error: string }
> {
  const waited = await waitForHostRpcBundle(serverId, ACTION_REGISTRATION_WAIT_MS);
  if (!isCurrentTarget(serverId, waited) || typeof waited.bundle.getOverviewConfirmBatchStatus !== "function") {
    return { ok: false, error: "主写入主机当前不可达或版本较旧" };
  }
  try {
    const epoch = waited.bundle.overviewEpoch;
    const res = await withBoundedTimeout(
      waited.bundle.getOverviewConfirmBatchStatus(batchId),
      8_000,
      "查询目标确认批次超时",
    );
    if (!isCurrentTarget(serverId, waited) || epoch !== waited.bundle.overviewEpoch) {
      return { ok: false, error: "主写入机连接已变更，请重新核对批次" };
    }
    return { ok: true, ...res };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : "查询目标确认批次超时",
    };
  }
}

export async function cancelOverviewConfirmBatchOnHost(
  serverId: string,
  batchId: string,
): Promise<RpcOutput<typeof overviewGoalConfirmCancelBatchRpc>> {
  const waited = await waitForHostRpcBundle(serverId, ACTION_REGISTRATION_WAIT_MS);
  if (!isCurrentTarget(serverId, waited) || typeof waited.bundle.cancelOverviewConfirmBatch !== "function") {
    return {
      ok: false,
      alreadyWritten: false,
      results: [],
      error: "主写入主机当前不可达或版本较旧，无法确认取消状态",
    };
  }
  try {
    return await withBoundedTimeout(
      waited.bundle.cancelOverviewConfirmBatch(batchId),
      8_000,
      "取消主写入批次超时",
    );
  } catch (err) {
    return {
      ok: false,
      alreadyWritten: false,
      results: [],
      error: err instanceof Error ? err.message : "取消主写入批次超时",
    };
  }
}

export async function claimGoalConfirmDispatchOnHost(
  serverId: string,
  input: RpcInput<typeof goalConfirmClaimDispatchRpc>,
): Promise<RpcOutput<typeof goalConfirmClaimDispatchRpc>> {
  const waited = await waitForHostRpcBundle(serverId, ACTION_REGISTRATION_WAIT_MS);
  if (!isCurrentTarget(serverId, waited) || typeof waited.bundle.claimGoalConfirmDispatch !== "function") {
    return { ok: false, error: "提问主机当前不可达，暂缓发送" };
  }
  return withBoundedTimeout(waited.bundle.claimGoalConfirmDispatch(input), 8_000, "领取写回权超时");
}

export async function saveGoalConfirmDraftOnHost(
  serverId: string,
  input: RpcInput<typeof goalConfirmSaveDraftRpc>,
): Promise<RpcOutput<typeof goalConfirmSaveDraftRpc>> {
  const waited = await waitForHostRpcBundle(serverId, ACTION_REGISTRATION_WAIT_MS);
  if (!isCurrentTarget(serverId, waited) || typeof waited.bundle.saveGoalConfirmDraft !== "function") {
    return { ok: false, error: "提问主机当前不可达" };
  }
  return withBoundedTimeout(waited.bundle.saveGoalConfirmDraft(input), 8_000, "保存确认草稿超时");
}

export async function commitGoalConfirmIntentOnHost(
  serverId: string,
  input: RpcInput<typeof goalConfirmCommitIntentRpc>,
): Promise<RpcOutput<typeof goalConfirmCommitIntentRpc>> {
  const waited = await waitForHostRpcBundle(serverId, ACTION_REGISTRATION_WAIT_MS);
  if (!isCurrentTarget(serverId, waited) || typeof waited.bundle.commitGoalConfirmIntent !== "function") {
    return { ok: false, error: "提问主机当前不可达，请稍后重试" };
  }
  return withBoundedTimeout(waited.bundle.commitGoalConfirmIntent(input), 10_000, "锁定确认意图超时");
}

export async function cancelGoalConfirmIntentOnHost(
  serverId: string,
  input: RpcInput<typeof goalConfirmCancelIntentRpc>,
): Promise<RpcOutput<typeof goalConfirmCancelIntentRpc>> {
  const waited = await waitForHostRpcBundle(serverId, ACTION_REGISTRATION_WAIT_MS);
  if (!isCurrentTarget(serverId, waited) || typeof waited.bundle.cancelGoalConfirmIntent !== "function") {
    return { ok: false, error: "提问主机当前不可达" };
  }
  return withBoundedTimeout(waited.bundle.cancelGoalConfirmIntent(input), 8_000, "取消待写回状态超时");
}

export async function recordGoalConfirmPartialOnHost(
  serverId: string,
  input: RpcInput<typeof goalConfirmRecordPartialRpc>,
): Promise<RpcOutput<typeof goalConfirmRecordPartialRpc>> {
  const waited = await waitForHostRpcBundle(serverId, ACTION_REGISTRATION_WAIT_MS);
  if (!isCurrentTarget(serverId, waited) || typeof waited.bundle.recordGoalConfirmPartial !== "function") {
    return { ok: false, error: "提问主机当前不可达" };
  }
  return withBoundedTimeout(waited.bundle.recordGoalConfirmPartial(input), 8_000, "回写部分结果超时");
}

export async function settleGoalConfirmOnHost(
  serverId: string,
  input: RpcInput<typeof goalConfirmSettleRpc>,
): Promise<RpcOutput<typeof goalConfirmSettleRpc>> {
  const waited = await waitForHostRpcBundle(serverId, ACTION_REGISTRATION_WAIT_MS);
  if (!isCurrentTarget(serverId, waited) || typeof waited.bundle.settleGoalConfirm !== "function") {
    return { status: "unknown", error: "提问主机当前不可达" };
  }
  return withBoundedTimeout(waited.bundle.settleGoalConfirm(input), 15_000, "发送确认回执超时");
}

export async function getGoalConfirmStatusOnHost(
  serverId: string,
  input: RpcInput<typeof goalConfirmStatusRpc>,
): Promise<RpcOutput<typeof goalConfirmStatusRpc>> {
  const waited = await waitForHostRpcBundle(serverId, ACTION_REGISTRATION_WAIT_MS);
  if (!isCurrentTarget(serverId, waited) || typeof waited.bundle.getGoalConfirmStatus !== "function") {
    return { status: "unknown" };
  }
  return withBoundedTimeout(waited.bundle.getGoalConfirmStatus(input), 8_000, "查询确认回执状态超时");
}

export async function dismissGoalConfirmOnHost(
  serverId: string,
  input: RpcInput<typeof goalConfirmDismissRpc>,
): Promise<RpcOutput<typeof goalConfirmDismissRpc>> {
  const waited = await waitForHostRpcBundle(serverId, ACTION_REGISTRATION_WAIT_MS);
  if (!isCurrentTarget(serverId, waited) || typeof waited.bundle.dismissGoalConfirm !== "function") {
    return { ok: false, error: "提问主机当前不可达" };
  }
  return withBoundedTimeout(waited.bundle.dismissGoalConfirm(input), 8_000, "关闭确认卡超时");
}

export function hostSupportsGoalConfirmBatch(serverId: string | null): boolean {
  if (!serverId) return false;
  const bundle = getSharedState().hosts.get(serverId);
  return Boolean(
    bundle &&
      typeof bundle.confirmOverviewGoalsBatch === "function" &&
      typeof bundle.cancelOverviewConfirmBatch === "function",
  );
}

export async function dispatchOverviewItemOnHost(
  serverId: string,
  input: OverviewDispatchInput,
): Promise<OverviewDispatchOutput> {
  const waited = await waitForHostRpcBundle(serverId, ACTION_REGISTRATION_WAIT_MS);
  if (!isCurrentTarget(serverId, waited)) {
    return { ok: false, error: "主写入主机当前不可达，请稍后重试" };
  }
  return withBoundedTimeout(waited.bundle.dispatchOverviewItem(input), 15_000, "交办超时");
}

export async function settleOverviewItemOnHost(
  serverId: string,
  input: OverviewSettleInput,
): Promise<OverviewSettleOutput> {
  const waited = await waitForHostRpcBundle(serverId, ACTION_REGISTRATION_WAIT_MS);
  if (!isCurrentTarget(serverId, waited)) {
    return { ok: false, error: "主写入主机当前不可达，请稍后重试" };
  }
  return withBoundedTimeout(waited.bundle.settleOverviewItem(input), 10_000, "结案操作超时");
}

export async function resetOverviewBrakeOnHost(
  serverId: string,
  projectKey: string,
  category?: string,
): Promise<OverviewResetBrakeOutput> {
  const waited = await waitForHostRpcBundle(serverId, ACTION_REGISTRATION_WAIT_MS);
  if (!isCurrentTarget(serverId, waited)) {
    return { ok: false, error: "主写入主机当前不可达，请稍后重试" };
  }
  return withBoundedTimeout(waited.bundle.resetOverviewBrake(projectKey, category), 10_000, "恢复自主超时");
}

export async function readOverviewVisionOnHost(
  serverId: string,
  projectKey: string,
): Promise<OverviewVisionReadOutput> {
  const waited = await waitForHostRpcBundle(serverId, ACTION_REGISTRATION_WAIT_MS);
  if (!isCurrentTarget(serverId, waited)) {
    return {
      ok: false,
      projectKey,
      projectLabel: projectKey,
      editMode: "readonly",
      canWrite: false,
      content: "",
      fullRevision: "",
      lastModifiedMs: 0,
      error: "目标主机尚未连接，暂时无法读取 Vision",
    };
  }
  return withBoundedTimeout(waited.bundle.readOverviewVision(projectKey), 10_000, "读取 Vision 超时");
}

export async function saveOverviewVisionOnHost(
  serverId: string,
  input: OverviewVisionSaveInput,
): Promise<OverviewVisionSaveOutput> {
  const waited = await waitForHostRpcBundle(serverId, ACTION_REGISTRATION_WAIT_MS);
  if (!isCurrentTarget(serverId, waited)) {
    return { status: "error", error: "主写入主机当前离线，请稍后重试" };
  }
  return withBoundedTimeout(waited.bundle.saveOverviewVision(input), 15_000, "保存 Vision 超时");
}

export async function addOverviewCaptureOnHost(
  serverId: string,
  input: OverviewCaptureAddInput,
): Promise<OverviewCaptureAddOutput> {
  const waited = await waitForHostRpcBundle(serverId, ACTION_REGISTRATION_WAIT_MS);
  if (!isCurrentTarget(serverId, waited)) {
    return { ok: false, error: "主写入主机当前离线，请稍后重试" };
  }
  return withBoundedTimeout(waited.bundle.addOverviewCapture(input), 15_000, "记录速记超时");
}

export async function undoOverviewCaptureOnHost(
  serverId: string,
  captureId: string,
): Promise<OverviewCaptureUndoOutput> {
  const waited = await waitForHostRpcBundle(serverId, ACTION_REGISTRATION_WAIT_MS);
  if (!isCurrentTarget(serverId, waited)) {
    return { ok: false, error: "主写入主机当前离线，请稍后重试" };
  }
  return withBoundedTimeout(waited.bundle.undoOverviewCapture(captureId), 10_000, "撤销速记超时");
}

export async function actOnSecretRequestOnHost(
  serverId: string,
  input: SecretActInput,
): Promise<SecretActOutput> {
  const waited = await waitForHostRpcBundle(serverId, ACTION_REGISTRATION_WAIT_MS);
  if (!isCurrentTarget(serverId, waited)) {
    throw new Error("目标主机当前不可达，请稍后重试");
  }
  return withBoundedTimeout(waited.bundle.actOnSecret(input), 15_000, "凭据授权请求超时");
}

export async function revokeSudoLeaseOnHost(
  serverId: string,
  agentId: string,
): Promise<SecretRevokeLeaseOutput> {
  const waited = await waitForHostRpcBundle(serverId, ACTION_REGISTRATION_WAIT_MS);
  if (!isCurrentTarget(serverId, waited)) {
    throw new Error("目标主机当前不可达");
  }
  return withBoundedTimeout(waited.bundle.revokeSudoLease(agentId), 8_000, "撤销授权超时");
}

export async function requestProactiveSecretTicketOnHost(
  serverId: string,
  agentId: string,
): Promise<SecretProactiveTicketOutput> {
  const waited = await waitForHostRpcBundle(serverId, ACTION_REGISTRATION_WAIT_MS);
  if (!isCurrentTarget(serverId, waited)) {
    throw new Error("目标主机当前不可达，请稍后重试");
  }
  return withBoundedTimeout(waited.bundle.requestProactiveSecretTicket(agentId), 8_000, "获取加密票据超时");
}

export async function submitProactiveSecretOnHost(
  serverId: string,
  input: SecretProactiveSubmitInput,
): Promise<SecretProactiveSubmitOutput> {
  const waited = await waitForHostRpcBundle(serverId, ACTION_REGISTRATION_WAIT_MS);
  if (!isCurrentTarget(serverId, waited)) {
    throw new Error("目标主机当前不可达，请稍后重试");
  }
  return withBoundedTimeout(waited.bundle.submitProactiveSecret(input), 15_000, "提交一次性密钥超时");
}

export async function fetchHostKeychainStatus(
  serverId: string,
  refresh = false,
): Promise<SecretKeychainStatusOutput> {
  const waited = await waitForHostRpcBundle(serverId, ACTION_REGISTRATION_WAIT_MS);
  if (!isCurrentTarget(serverId, waited)) {
    throw new Error("当前主机连接尚未就绪");
  }
  return withBoundedTimeout(waited.bundle.fetchKeychainStatus(refresh), 15_000, "读取本机安全状态超时");
}

export async function requestHostKeychainTicket(
  serverId: string,
): Promise<SecretKeychainTicketOutput> {
  const waited = await waitForHostRpcBundle(serverId, ACTION_REGISTRATION_WAIT_MS);
  if (!isCurrentTarget(serverId, waited)) {
    throw new Error("当前主机连接尚未就绪");
  }
  return withBoundedTimeout(waited.bundle.requestKeychainTicket(), 8_000, "获取安全票据超时");
}

export async function setHostKeychainPassword(
  serverId: string,
  input: SecretKeychainSetInput,
): Promise<SecretKeychainSetOutput> {
  const waited = await waitForHostRpcBundle(serverId, ACTION_REGISTRATION_WAIT_MS);
  if (!isCurrentTarget(serverId, waited)) {
    return { ok: false, available: false, error: "当前主机连接尚未就绪" };
  }
  return withBoundedTimeout(waited.bundle.setKeychainPassword(input), 15_000, "写入 Keychain 超时");
}

export async function clearHostKeychainPassword(
  serverId: string,
): Promise<SecretKeychainClearOutput> {
  const waited = await waitForHostRpcBundle(serverId, ACTION_REGISTRATION_WAIT_MS);
  if (!isCurrentTarget(serverId, waited)) {
    return { ok: false, cleared: false, error: "当前主机连接尚未就绪" };
  }
  return withBoundedTimeout(waited.bundle.clearKeychainPassword(), 10_000, "清除 Keychain 超时");
}

export async function listHostBwsSecrets(
  serverId: string,
  refresh = false,
): Promise<SecretListBwsOutput> {
  const waited = await waitForHostRpcBundle(serverId, ACTION_REGISTRATION_WAIT_MS);
  if (!isCurrentTarget(serverId, waited)) {
    return { available: false, items: [], error: "目标主机当前不可达" };
  }
  return withBoundedTimeout(waited.bundle.listBwsSecrets(refresh), 15_000, "读取 Bitwarden 列表超时");
}

export async function refreshHostSecretSnapshot(
  serverId: string,
  refreshCapabilities = false,
): Promise<HostSecretRuntimeSnapshot | null> {
  const waited = await waitForHostRpcBundle(serverId, ACTION_REGISTRATION_WAIT_MS);
  if (!isCurrentTarget(serverId, waited)) return null;
  const { bundle } = waited;
  const { secretEpoch } = bundle;
  const epochToken = bundle.registration * 1_000_000 + secretEpoch;
  try {
    const snap = await withBoundedTimeout(
      bundle.fetchSecretSnapshot(refreshCapabilities),
      8_000,
      "HOST_SECRET_SNAPSHOT_TIMEOUT",
    );
    // Reject late responses if host disconnected, re-registered, or stream epoch advanced (Finding #10).
    if (!isCurrentBundle(serverId, bundle) || bundle.secretEpoch !== secretEpoch) {
      return null;
    }
    if (snap && snap.serverId === serverId) {
      receiveHostSecretSnapshot(snap, epochToken);
      return snap;
    }
    return null;
  } catch (error) {
    if (!isCurrentBundle(serverId, bundle) || bundle.secretEpoch !== secretEpoch) {
      return null;
    }
    if (isUnsupportedSubscriptionError(error)) {
      markHostSecretRuntimeUnsupported(serverId);
    }
    return null;
  }
}

export async function setDecisionFeedbackOnHost(
  serverId: string,
  input: SetDecisionFeedbackInput,
  connectWaitMs = ACTION_REGISTRATION_WAIT_MS,
): Promise<SetDecisionFeedbackOutput> {
  const waited = await waitForHostRpcBundle(serverId, connectWaitMs);
  if (!isCurrentTarget(serverId, waited)) {
    throw new Error("目标主机当前不可达，标注未保存");
  }
  if (typeof waited.bundle.setDecisionFeedback !== "function") {
    markHostDecisionFeedbackSupported(serverId, false);
    throw new Error("当前主机插件版本暂不支持决策标注，请先更新该主机插件");
  }
  try {
    return await withBoundedTimeout(
      waited.bundle.setDecisionFeedback(input),
      8_000,
      "保存决策标注超时",
    );
  } catch (error) {
    if (isUnsupportedSubscriptionError(error)) {
      markHostDecisionFeedbackSupported(serverId, false);
      throw new Error("当前主机插件版本暂不支持决策标注，请先更新该主机插件");
    }
    throw error;
  }
}

export async function setQuestionFeedbackOnHost(
  serverId: string,
  input: SetQuestionFeedbackInput,
  connectWaitMs = ACTION_REGISTRATION_WAIT_MS,
): Promise<SetQuestionFeedbackOutput> {
  const waited = await waitForHostRpcBundle(serverId, connectWaitMs);
  if (!isCurrentTarget(serverId, waited)) {
    throw new Error("目标主机当前不可达，标注未保存");
  }
  if (typeof waited.bundle.setQuestionFeedback !== "function") {
    markHostPerQuestionFeedbackSupported(serverId, false);
    throw new Error("当前主机插件版本暂不支持按题标注，请先更新该主机插件");
  }
  try {
    return await withBoundedTimeout(
      waited.bundle.setQuestionFeedback(input),
      8_000,
      "保存按题标注超时",
    );
  } catch (error) {
    if (isUnsupportedSubscriptionError(error)) {
      markHostPerQuestionFeedbackSupported(serverId, false);
      throw new Error("当前主机插件版本暂不支持按题标注，请先更新该主机插件");
    }
    throw error;
  }
}

export function useReadLinkedFile(): (
  serverId: string,
  input: ReadFileInput,
) => Promise<ReadFileOutput> {
  const localInvoke = useRpc(readLinkedFileRpc);

  return useCallback(
    async (serverId: string, input: ReadFileInput): Promise<ReadFileOutput> => {
      const target = getSharedState().hosts.get(serverId);
      if (target) {
        try {
          const result = await withBoundedTimeout(
            target.readFile(input),
            FILE_READ_TIMEOUT_MS,
            "HOST_FILE_READ_TIMEOUT",
          );
          if (result.ok) return result;
          const fallback = await localInvoke(input).catch(() => null);
          return fallback?.ok ? fallback : result;
        } catch {
          return localInvoke(input);
        }
      }
      return localInvoke(input);
    },
    [localInvoke],
  );
}

// --- Cross-Host Bot RPC Helpers ---

async function requireBotBundle(
  serverId: string,
  timeoutMs = ACTION_REGISTRATION_WAIT_MS,
): Promise<HostRpcBundle> {
  const waited = await waitForHostRpcBundle(serverId, timeoutMs);
  if (!isCurrentTarget(serverId, waited)) {
    throw new Error("目标主机当前离线或不可达");
  }
  return waited.bundle;
}

export async function createBotOnHost(
  serverId: string,
  input: RpcInput<typeof botsCreateRpc>,
): Promise<RpcOutput<typeof botsCreateRpc>> {
  const bundle = await requireBotBundle(serverId);
  if (!bundle.createBot) throw new Error("目标主机插件版本暂不支持自研 Bot");
  return withBoundedTimeout(bundle.createBot(input), 10_000, "创建 Bot 超时");
}

export async function updateBotOnHost(
  serverId: string,
  input: RpcInput<typeof botsUpdateRpc>,
): Promise<RpcOutput<typeof botsUpdateRpc>> {
  const bundle = await requireBotBundle(serverId);
  if (!bundle.updateBot) throw new Error("目标主机插件版本暂不支持自研 Bot");
  return withBoundedTimeout(bundle.updateBot(input), 10_000, "更新 Bot 超时");
}

export async function archiveBotOnHost(
  serverId: string,
  botId: string,
): Promise<RpcOutput<typeof botsArchiveRpc>> {
  const bundle = await requireBotBundle(serverId);
  if (!bundle.archiveBot) throw new Error("目标主机插件版本暂不支持自研 Bot");
  return withBoundedTimeout(bundle.archiveBot({ botId }), 10_000, "归档 Bot 超时");
}

export async function restoreBotOnHost(
  serverId: string,
  botId: string,
): Promise<RpcOutput<typeof botsRestoreRpc>> {
  const bundle = await requireBotBundle(serverId);
  if (!bundle.restoreBot) throw new Error("目标主机插件版本暂不支持自研 Bot");
  return withBoundedTimeout(bundle.restoreBot({ botId }), 10_000, "恢复 Bot 超时");
}

export async function ensureBotMainOnHost(
  serverId: string,
  botId: string,
): Promise<RpcOutput<typeof botsEnsureMainRpc>> {
  const bundle = await requireBotBundle(serverId);
  if (!bundle.ensureBotMain) throw new Error("目标主机插件版本暂不支持自研 Bot");
  return withBoundedTimeout(bundle.ensureBotMain({ botId }), 20_000, "打开 Bot 主会话超时");
}

export async function rotateBotMainOnHost(
  serverId: string,
  botId: string,
): Promise<RpcOutput<typeof botsRotateMainRpc>> {
  const bundle = await requireBotBundle(serverId);
  if (!bundle.rotateBotMain) throw new Error("目标主机插件版本暂不支持自研 Bot");
  return withBoundedTimeout(bundle.rotateBotMain({ botId }), 25_000, "换新会话超时");
}

export async function createBotTopicOnHost(
  serverId: string,
  botId: string,
  title?: string,
): Promise<RpcOutput<typeof botsCreateTopicRpc>> {
  const bundle = await requireBotBundle(serverId);
  if (!bundle.createBotTopic) throw new Error("目标主机插件版本暂不支持自研 Bot");
  return withBoundedTimeout(
    bundle.createBotTopic({ botId, ...(title ? { title } : {}) }),
    20_000,
    "创建旁路话题超时",
  );
}

export async function archiveBotTopicOnHost(
  serverId: string,
  botId: string,
  agentId: string,
): Promise<RpcOutput<typeof botsArchiveTopicRpc>> {
  const bundle = await requireBotBundle(serverId);
  if (!bundle.archiveBotTopic) throw new Error("目标主机插件版本暂不支持自研 Bot");
  return withBoundedTimeout(bundle.archiveBotTopic({ botId, agentId }), 10_000, "归档旁路话题超时");
}

export async function markBotViewedOnHost(
  serverId: string,
  botId: string,
  agentId?: string,
): Promise<RpcOutput<typeof botsMarkViewedRpc>> {
  const bundle = getSharedState().hosts.get(serverId);
  if (!bundle?.markBotViewed || !canAddressHost(serverId)) return { ok: false };
  return withBoundedTimeout(
    bundle.markBotViewed({ botId, ...(agentId ? { agentId } : {}) }),
    5_000,
    "标记已读超时",
  ).catch(() => ({ ok: false }));
}

export async function readBotRuleFileOnHost(
  serverId: string,
  botId: string,
  path: string,
): Promise<RpcOutput<typeof botsReadRuleFileRpc>> {
  const bundle = await requireBotBundle(serverId);
  if (!bundle.readBotRuleFile) throw new Error("目标主机插件版本暂不支持规则预览");
  return withBoundedTimeout(bundle.readBotRuleFile({ botId, path }), FILE_READ_TIMEOUT_MS, "读取规则文件超时");
}

export async function detectLegacyBotsOnHost(
  serverId: string,
): Promise<RpcOutput<typeof botsDetectLegacyRpc>> {
  const bundle = await requireBotBundle(serverId);
  if (!bundle.detectLegacyBots) return { available: false, items: [] };
  return withBoundedTimeout(bundle.detectLegacyBots(), 8_000, "检测旧版 Bot 数据超时");
}

export async function importLegacyBotsOnHost(
  serverId: string,
): Promise<RpcOutput<typeof botsImportLegacyRpc>> {
  const bundle = await requireBotBundle(serverId);
  if (!bundle.importLegacyBots) throw new Error("目标主机插件版本暂不支持无损导入");
  return withBoundedTimeout(bundle.importLegacyBots(), 20_000, "导入旧版 Bot 超时");
}

export async function undoLegacyBotsImportOnHost(
  serverId: string,
): Promise<RpcOutput<typeof botsUndoImportRpc>> {
  const bundle = await requireBotBundle(serverId);
  if (!bundle.undoLegacyBotsImport) throw new Error("目标主机插件版本暂不支持撤销导入");
  return withBoundedTimeout(bundle.undoLegacyBotsImport(), 15_000, "撤销导入超时");
}
