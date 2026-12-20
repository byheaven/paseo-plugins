import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import { useRpc, type PluginClientContext } from "@getpaseo/plugin/client";
import { useCallback } from "react";
import type { AnnotationSessionEvent } from "../shared/chat-annotation-record";
import type { HistoryLedgerRecord, HostHistorySnapshot } from "../shared/history";
import type { HostInboxSnapshot } from "../shared/inbox-snapshot";
import type { HostProjectOverviewSnapshot } from "../shared/project-overview";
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
  restorePendingCardsRpc,
  settleReportRpc,
  upsertDraftRpc,
} from "../shared/rpc";
import { registerAnnotationTransport, type AnnotationTransport } from "./chat-annotation-store";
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

export interface ClientScheduleMeta {
  id: string;
  name: string;
  archiveOnFinish: boolean;
}

interface HostRpcBundle {
  registration: number;
  inboxEpoch: number;
  overviewEpoch: number;
  readFile: ReadFileInvoker;
  listSchedules: ListSchedulesInvoker;
  actOnCard: CardActionInvoker;
  handoffErroredAgent: HandoffErrorInvoker;
  settleReport: SettleReportInvoker;
  fetchInboxSnapshot: (refresh?: boolean) => Promise<HostInboxSnapshot>;
  fetchOverviewSnapshot: (refresh?: boolean, recover?: boolean) => Promise<HostProjectOverviewSnapshot>;
  mutateOverviewGoal: (input: OverviewGoalInput) => Promise<OverviewGoalOutput>;
  dispatchOverviewItem: (input: OverviewDispatchInput) => Promise<OverviewDispatchOutput>;
  settleOverviewItem: (input: OverviewSettleInput) => Promise<OverviewSettleOutput>;
  resetOverviewBrake: (projectKey: string) => Promise<OverviewResetBrakeOutput>;
  readOverviewVision: (projectKey: string) => Promise<OverviewVisionReadOutput>;
  saveOverviewVision: (input: OverviewVisionSaveInput) => Promise<OverviewVisionSaveOutput>;
  addOverviewCapture: (input: OverviewCaptureAddInput) => Promise<OverviewCaptureAddOutput>;
  undoOverviewCapture: (captureId: string) => Promise<OverviewCaptureUndoOutput>;
  fetchHistoryLedger: () => Promise<HostHistorySnapshot>;
  appendHistoryRecord: (record: HistoryLedgerRecord) => Promise<{ ok: boolean }>;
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
}

interface SharedRpcBridgeState {
  nextRegistration?: number;
  hosts: Map<string, HostRpcBundle>;
  connect: Set<() => Promise<void>>;
  scheduleCache: Map<string, { expiresAt: number; map: Map<string, ClientScheduleMeta> }>;
  hostWaiters?: Map<string, Set<(bundle: HostRpcBundle) => void>>;
}

const BRIDGE_KEY = Symbol.for("paseo-ask-inbox.rpc-bridge.v6");
const SCHEDULE_CACHE_TTL_MS = 30_000;
export const DEFAULT_HOST_CONNECT_TIMEOUT_MS = 4_000;
const SCHEDULE_CONNECT_WAIT_MS = 1_500;
const SCHEDULE_RPC_TIMEOUT_MS = 3_000;
const ACTION_CONNECT_WAIT_MS = 3_000;
const FOCUS_CONNECT_WAIT_MS = 1_500;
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

function isUnsupportedSubscriptionError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error ?? "");
  return /unknown|not found|not registered|unsupported|no handler/i.test(msg);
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

/**
 * Waits exclusively for `serverId`'s own RPC bundle up to `timeoutMs` without
 * letting any other host's stalled `connect()` block resolution.
 */
function waitForHostRpcBundle(
  serverId: string,
  timeoutMs: number,
): Promise<BundleWaitResult> {
  const state = getSharedState();
  const immediate = state.hosts.get(serverId);
  if (immediate) {
    return Promise.resolve({ status: "ready", bundle: immediate });
  }
  if (timeoutMs <= 0) {
    return Promise.resolve({ status: "timeout" });
  }

  const connects = Array.from(state.connect);
  if (connects.length === 0) {
    return Promise.resolve({ status: "missing" });
  }

  return new Promise<BundleWaitResult>((resolve) => {
    let settled = false;
    let remaining = connects.length;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const waitersMap = state.hostWaiters!;
    const onRegistered = (bundle: HostRpcBundle) => {
      finish({ status: "ready", bundle });
    };

    const finish = (result: BundleWaitResult) => {
      if (settled) return;
      settled = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      const set = waitersMap.get(serverId);
      if (set) {
        set.delete(onRegistered);
        if (set.size === 0) waitersMap.delete(serverId);
      }
      resolve(result);
    };

    let set = waitersMap.get(serverId);
    if (!set) {
      set = new Set<(bundle: HostRpcBundle) => void>();
      waitersMap.set(serverId, set);
    }
    set.add(onRegistered);

    timer = setTimeout(() => {
      const lateFound = state.hosts.get(serverId);
      if (lateFound) {
        finish({ status: "ready", bundle: lateFound });
      } else {
        finish({ status: "timeout" });
      }
    }, timeoutMs);

    const onOneConnectSettled = () => {
      if (settled) return;
      const found = state.hosts.get(serverId);
      if (found) {
        finish({ status: "ready", bundle: found });
        return;
      }
      remaining -= 1;
      if (remaining <= 0) {
        finish({ status: "missing" });
      }
    };

    for (const connectFn of connects) {
      Promise.resolve()
        .then(() => connectFn())
        .then(onOneConnectSettled, onOneConnectSettled);
    }
  });
}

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
    if (params.isDisposed() || unsupported || retryTimer !== null) return;
    const delay =
      RESUBSCRIBE_BACKOFF_MS[Math.min(attempt, RESUBSCRIBE_BACKOFF_MS.length - 1)] ?? 10_000;
    attempt += 1;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      if (!params.isDisposed() && !unsupported) {
        open();
      }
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
    const sub = params.start(
      (event) => {
        if (gen !== generation || params.isDisposed()) return;
        attempt = 0;
        params.onEvent(event);
      },
      ({ error }) => {
        handleFailure(gen, error);
      },
    );
    if (gen === generation) activeSub = sub;
    else void sub.release().catch(() => {});
    void sub.ready.catch((error) => {
      handleFailure(gen, error);
    });
  };

  open();

  return {
    reconnectNow: () => {
      if (params.isDisposed() || unsupported || activeSub) return;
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
    connectTimeoutMs?: number;
  } = {},
): () => void {
  const state = getSharedState();
  const connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_HOST_CONNECT_TIMEOUT_MS;
  let hostId: string | null = null;
  let disposed = false;
  let receivedInitialPush = false;
  let inboxStreamUnsupported = false;
  let overviewStreamState: "idle" | "live" | "disconnected" | "unsupported" = "idle";
  let lastUnregisteredOverviewServerId: string | null = null;
  let restoredOnce = false;
  let releaseDraftTransport: (() => void) | null = null;
  let releaseAnnotationTransport: (() => void) | null = null;
  const annotationWatches = new Set<{ reconnectNow: () => void }>();
  const releaseWebDraftLifecycle = attachWebDraftLifecycle(webDraftStorageAdapter);
  const releaseWebInboxCacheLifecycle = attachWebInboxCacheLifecycle(webInboxCacheStorageAdapter);

  let inboxResilient: ReturnType<typeof openResilientSubscription<HostInboxSnapshot>> | null = null;
  let draftsResilient: ReturnType<typeof openResilientSubscription<unknown>> | null = null;
  let overviewResilient: ReturnType<
    typeof openResilientSubscription<HostProjectOverviewSnapshot>
  > | null = null;

  state.nextRegistration = (state.nextRegistration ?? 0) + 1;
  const bundle: HostRpcBundle = {
    registration: state.nextRegistration,
    inboxEpoch: 0,
    overviewEpoch: 0,
    readFile: (input) => client.rpc(readLinkedFileRpc, input),
    listSchedules: () => client.rpc(listSchedulesMetaRpc, {}),
    actOnCard: (input) => client.rpc(actOnAskCardRpc, input),
    handoffErroredAgent: (input) => client.rpc(handoffErroredAgentRpc, input),
    settleReport: (input) => client.rpc(settleReportRpc, input),
    fetchInboxSnapshot: (refresh = false) => client.rpc(inboxSnapshotRpc, { refresh }),
    fetchOverviewSnapshot: (refresh = false, recover = false) =>
      client.rpc(overviewSnapshotRpc, { refresh, ...(recover ? { recover: true } : {}) }),
    mutateOverviewGoal: (input) => client.rpc(overviewMutateGoalRpc, input),
    dispatchOverviewItem: (input) => client.rpc(overviewDispatchItemRpc, input),
    settleOverviewItem: (input) => client.rpc(overviewSettleItemRpc, input),
    resetOverviewBrake: (projectKey) => client.rpc(overviewResetBrakeRpc, { projectKey }),
    readOverviewVision: (projectKey) => client.rpc(overviewVisionReadRpc, { projectKey }),
    saveOverviewVision: (input) => client.rpc(overviewVisionSaveRpc, input),
    addOverviewCapture: (input) => client.rpc(overviewCaptureAddRpc, input),
    undoOverviewCapture: (captureId) => client.rpc(overviewCaptureUndoRpc, { captureId }),
    fetchHistoryLedger: () => client.rpc(historyListRpc, {}),
    appendHistoryRecord: (record) => client.rpc(historyAppendRpc, { record }),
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
      for (const watch of annotationWatches) watch.reconnectNow();
    },
  };

  const annotationTransport: AnnotationTransport = {
    watch: (agentId, onEvent) => {
      const watch = openResilientSubscription<AnnotationSessionEvent>({
        start: (push, onClosed) =>
          client.subscribe(annotationSessionEventsSub, { agentId }, push, { onClosed }),
        onEvent,
        onDisconnected: () => {},
        onUnsupported: () => {},
        isDisposed: () => disposed,
      });
      annotationWatches.add(watch);
      return {
        release: () => {
          annotationWatches.delete(watch);
          watch.release();
        },
      };
    },
    apply: (agentId, ops) => client.rpc(applyAnnotationOpsRpc, { agentId, ...ops }),
  };

  beginOverviewConnection(bundle.registration);

  const registerHost = (resolvedId: string): boolean => {
    if (disposed || !resolvedId) return false;
    const current = state.hosts.get(resolvedId);
    if (hostId) return hostId === resolvedId && current === bundle;
    if (current && current.registration > bundle.registration) return false;
    hostId = resolvedId;
    state.hosts.set(resolvedId, bundle);
    state.scheduleCache.delete(resolvedId);
    releaseDraftTransport = registerHostDraftTransport(resolvedId, {
      upsertDraft: (input) => client.rpc(upsertDraftRpc, input),
      deleteDraft: (input) => client.rpc(deleteDraftRpc, input),
    });
    releaseAnnotationTransport = registerAnnotationTransport(resolvedId, annotationTransport);
    if (inboxStreamUnsupported) markHostSubscriptionUnsupported(resolvedId);
    else markHostSubscriptionActive(resolvedId, false);
    registerOverviewHost(resolvedId, bundle.registration);
    if (overviewStreamState === "unsupported") {
      markHostOverviewUnsupported(resolvedId, bundle.registration);
    } else if (overviewStreamState === "disconnected") {
      markHostOverviewUnsettled(resolvedId, bundle.registration);
    }
    endOverviewConnection(bundle.registration);
    notifyHostWaiters(resolvedId, bundle);
    return true;
  };

  inboxResilient = openResilientSubscription<HostInboxSnapshot>({
    start: (onEvent, onClosed) => client.subscribe(inboxEventsSub, {}, onEvent, { onClosed }),
    onEvent: (snapshot) => {
      if (!registerHost(snapshot.serverId)) return;
      if (!receiveHostSnapshot(snapshot, "subscription")) return;
      receivedInitialPush = true;
      reconcileLocalDraftsWithActiveItems(
        snapshot.serverId,
        new Set(snapshot.items.map((item) => item.fingerprint)),
      );
    },
    onDisconnected: () => {
      bundle.inboxEpoch += 1;
      if (hostId && state.hosts.get(hostId) === bundle) {
        markHostSubscriptionActive(hostId, false);
      }
    },
    onUnsupported: () => {
      inboxStreamUnsupported = true;
      if (hostId && state.hosts.get(hostId) === bundle) {
        markHostSubscriptionUnsupported(hostId);
      }
    },
    isDisposed: () => disposed,
  });

  draftsResilient = openResilientSubscription({
    start: (onEvent, onClosed) => client.subscribe(draftEventsSub, {}, onEvent, { onClosed }),
    onEvent: (snapshot) => {
      const typed = snapshot as Parameters<typeof mergeRemoteDraftsSnapshot>[0];
      if (!registerHost(typed.serverId)) return;
      mergeRemoteDraftsSnapshot(typed);
    },
    onDisconnected: () => {},
    onUnsupported: () => {
      if (hostId) {
        markHostDraftSyncUnsupported(hostId);
      }
    },
    isDisposed: () => disposed,
  });

  overviewResilient = openResilientSubscription<HostProjectOverviewSnapshot>({
    start: (onEvent, onClosed) => client.subscribe(overviewEventsSub, {}, onEvent, { onClosed }),
    onEvent: (snapshot) => {
      // H12: Never let overview snapshots bind hostId or accept placeholder "local" IDs.
      const resolvedId = snapshot.serverId?.trim();
      if (!resolvedId || resolvedId === "local") return;
      if (hostId && hostId !== resolvedId) return;
      if (!hostId) lastUnregisteredOverviewServerId = resolvedId;
      overviewStreamState = "live";
      receiveHostOverviewSnapshot(snapshot, bundle.registration);
    },
    onDisconnected: () => {
      bundle.overviewEpoch += 1;
      overviewStreamState = "disconnected";
      const targetId =
        hostId && state.hosts.get(hostId) === bundle
          ? hostId
          : !hostId
            ? lastUnregisteredOverviewServerId
            : null;
      if (targetId) {
        // Overview stream drop while host stays connected pauses recovery until role is re-confirmed.
        markHostOverviewUnsettled(targetId, bundle.registration);
      }
    },
    onUnsupported: () => {
      overviewStreamState = "unsupported";
      if (hostId && state.hosts.get(hostId) === bundle) {
        markHostOverviewUnsupported(hostId, bundle.registration);
      }
    },
    isDisposed: () => disposed,
  });

  let connecting: Promise<void> | undefined;
  function connect(): Promise<void> {
    if (disposed || hostId || !client.paseo) return Promise.resolve();
    if (!connecting) {
      const attempt = client.paseo.hosts
        .list()
        .then(({ self }) => {
          if (!self?.serverId || !registerHost(self.serverId)) return;
          if (!receivedInitialPush && !inboxStreamUnsupported && !getHostInboxSlot(self.serverId)) {
            markHostSyncing(self.serverId, "subscription");
          }
          if (!restoredOnce) {
            restoredOnce = true;
            void client
              .rpc(restorePendingCardsRpc, {})
              .then(({ failed }) => {
                if (failed) console.warn("Ask Inbox recovery incomplete", self.serverId, failed);
              })
              .catch((error) => console.warn("Ask Inbox recovery unavailable", self.serverId, error));
          }
        })
        .catch((error) => {
          console.warn("Ask Inbox host connection unavailable", error);
        });

      let timer: ReturnType<typeof setTimeout> | null = null;
      const bounded = Promise.race([
        attempt,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, connectTimeoutMs);
        }),
      ]).finally(() => {
        if (timer !== null) clearTimeout(timer);
        if (connecting === bounded) connecting = undefined;
      });
      connecting = bounded;
    }
    return connecting;
  }

  state.connect.add(connect);
  void connect();

  return () => {
    releaseAnnotationTransport?.();
    releaseAnnotationTransport = null;
    disposed = true;
    inboxResilient?.release();
    draftsResilient?.release();
    overviewResilient?.release();
    releaseDraftTransport?.();
    releaseDraftTransport = null;
    releaseWebDraftLifecycle();
    releaseWebInboxCacheLifecycle();
    endOverviewConnection(bundle.registration);
    state.connect.delete(connect);
    if (hostId && state.hosts.get(hostId) === bundle) {
      state.hosts.delete(hostId);
      markHostSubscriptionActive(hostId, false);
      markHostOverviewOffline(hostId, bundle.registration);
    } else if (!hostId && lastUnregisteredOverviewServerId && !state.hosts.has(lastUnregisteredOverviewServerId)) {
      markHostOverviewOffline(lastUnregisteredOverviewServerId, bundle.registration);
    }
  };
}

export function hasHostRpcBundle(serverId: string): boolean {
  return getSharedState().hosts.has(serverId);
}

/** Reads the host's live composer snapshot without relying on a possibly unmounted component ref. */
export function resolveLiveComposerOnHost(
  serverId: string,
  agentId: string,
): ReturnType<PluginClientContext["composers"]>[number] | undefined {
  return getSharedState().hosts.get(serverId)?.getComposer(agentId);
}

export function ensureHostSubscription(serverId: string): void {
  const bundle = getSharedState().hosts.get(serverId);
  if (bundle) {
    bundle.reconnectSubscriptions();
    return;
  }
  triggerUnconnectedHostConnects();
}

export function triggerUnconnectedHostConnects(): void {
  const state = getSharedState();
  for (const connectFn of Array.from(state.connect)) {
    void Promise.resolve()
      .then(() => connectFn())
      .catch(() => {});
  }
}

export async function refreshHostInboxOnServer(
  serverId: string,
  force = true,
  timeoutMs = 5_000,
): Promise<HostInboxSnapshot | null> {
  const deadline = Date.now() + timeoutMs;
  const waited = await waitForHostRpcBundle(serverId, Math.max(0, deadline - Date.now()));
  if (waited.status === "timeout") {
    throw new Error("HOST_SNAPSHOT_TIMEOUT");
  }
  if (waited.status === "missing") {
    return null;
  }

  const remainingMs = deadline - Date.now();
  if (remainingMs <= 0) {
    throw new Error("HOST_SNAPSHOT_TIMEOUT");
  }

  const { bundle } = waited;
  const { inboxEpoch } = bundle;
  const start = getHostSnapshotPosition(serverId);
  const replaced = () =>
    getSharedState().hosts.get(serverId) !== bundle || bundle.inboxEpoch !== inboxEpoch;
  if (replaced()) return null;
  try {
    const snapshot: HostInboxSnapshot = await withBoundedTimeout(
      waited.bundle.fetchInboxSnapshot(force),
      remainingMs,
      "HOST_SNAPSHOT_TIMEOUT",
    );
    if (replaced() || snapshot.serverId !== serverId) return null;
    const latest = getHostSnapshotPosition(serverId);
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
    options.connectWaitMs ?? SCHEDULE_CONNECT_WAIT_MS,
  );
  if (waited.status !== "ready") {
    return cached?.map ?? new Map<string, ClientScheduleMeta>();
  }

  try {
    const result = await withBoundedTimeout(
      waited.bundle.listSchedules(),
      options.rpcTimeoutMs ?? SCHEDULE_RPC_TIMEOUT_MS,
      "HOST_SCHEDULES_TIMEOUT",
    );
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
  connectWaitMs = ACTION_CONNECT_WAIT_MS,
): Promise<CardActionOutput> {
  const waited = await waitForHostRpcBundle(serverId, connectWaitMs);
  if (waited.status !== "ready") {
    throw new Error("此主机的收件箱连接尚未就绪，请稍后重试");
  }
  return waited.bundle.actOnCard(input);
}

export async function handoffErroredAgentOnHost(
  serverId: string,
  input: HandoffErrorInput,
  connectWaitMs = ACTION_CONNECT_WAIT_MS,
): Promise<HandoffErrorOutput> {
  const waited = await waitForHostRpcBundle(serverId, connectWaitMs);
  if (waited.status !== "ready") {
    throw new Error("此主机的收件箱连接尚未就绪，请稍后重试");
  }
  return waited.bundle.handoffErroredAgent(input);
}

export async function focusAgentOnHost(
  serverId: string,
  agentId: string,
  connectWaitMs = FOCUS_CONNECT_WAIT_MS,
): Promise<boolean> {
  const knownHost = getKnownHostSummary(serverId);
  if (knownHost && knownHost.status !== "online") {
    return false;
  }
  const waited = await waitForHostRpcBundle(serverId, connectWaitMs);
  if (waited.status !== "ready") return false;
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
    options.connectWaitMs ?? SCHEDULE_CONNECT_WAIT_MS,
  );
  if (waited.status !== "ready") return null;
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
  connectWaitMs = ACTION_CONNECT_WAIT_MS,
): Promise<{ supported: true; result: SettleReportOutput } | { supported: false }> {
  const waited = await waitForHostRpcBundle(serverId, connectWaitMs);
  if (waited.status !== "ready") {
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

export async function appendHistoryOnHostStrict(
  serverId: string,
  record: HistoryLedgerRecord,
  connectWaitMs = SCHEDULE_CONNECT_WAIT_MS,
): Promise<{ supported: boolean; ok: boolean }> {
  const waited = await waitForHostRpcBundle(serverId, connectWaitMs);
  if (waited.status !== "ready") {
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
  connectWaitMs = SCHEDULE_CONNECT_WAIT_MS,
): Promise<boolean> {
  const waited = await waitForHostRpcBundle(serverId, connectWaitMs);
  if (waited.status !== "ready") return false;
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
  connectWaitMs = SCHEDULE_CONNECT_WAIT_MS,
): Promise<boolean> {
  const waited = await waitForHostRpcBundle(serverId, connectWaitMs);
  if (waited.status !== "ready") return false;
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
}

export async function refreshOverviewOnConnectedHosts(force = true): Promise<void> {
  const entries = Array.from(getSharedState().hosts.entries());
  await Promise.all(
    entries.map(async ([serverId, bundle]) => {
      const reg = bundle.registration;
      const epoch = bundle.overviewEpoch;
      try {
        const snap = await withBoundedTimeout(
          bundle.fetchOverviewSnapshot(force, false),
          8_000,
          "HOST_OVERVIEW_TIMEOUT",
        );
        // Drop stale refresh responses if host disconnected, re-registered, or overview stream dropped while in flight.
        if (getSharedState().hosts.get(serverId) !== bundle || bundle.overviewEpoch !== epoch) {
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
  if (!bundle) return false;
  const reg = bundle.registration;
  const epoch = bundle.overviewEpoch;
  try {
    const snap = await withBoundedTimeout(
      bundle.fetchOverviewSnapshot(false, true),
      8_000,
      "HOST_OVERVIEW_TIMEOUT",
    );
    if (getSharedState().hosts.get(serverId) !== bundle || bundle.overviewEpoch !== epoch) {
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
  const waited = await waitForHostRpcBundle(serverId, ACTION_CONNECT_WAIT_MS);
  if (waited.status !== "ready") {
    return { ok: false, error: "主写入主机当前不可达，请稍后重试" };
  }
  return withBoundedTimeout(waited.bundle.mutateOverviewGoal(input), 10_000, "保存目标超时");
}

export async function dispatchOverviewItemOnHost(
  serverId: string,
  input: OverviewDispatchInput,
): Promise<OverviewDispatchOutput> {
  const waited = await waitForHostRpcBundle(serverId, ACTION_CONNECT_WAIT_MS);
  if (waited.status !== "ready") {
    return { ok: false, error: "主写入主机当前不可达，请稍后重试" };
  }
  return withBoundedTimeout(waited.bundle.dispatchOverviewItem(input), 15_000, "交办超时");
}

export async function settleOverviewItemOnHost(
  serverId: string,
  input: OverviewSettleInput,
): Promise<OverviewSettleOutput> {
  const waited = await waitForHostRpcBundle(serverId, ACTION_CONNECT_WAIT_MS);
  if (waited.status !== "ready") {
    return { ok: false, error: "主写入主机当前不可达，请稍后重试" };
  }
  return withBoundedTimeout(waited.bundle.settleOverviewItem(input), 10_000, "结案操作超时");
}

export async function resetOverviewBrakeOnHost(
  serverId: string,
  projectKey: string,
): Promise<OverviewResetBrakeOutput> {
  const waited = await waitForHostRpcBundle(serverId, ACTION_CONNECT_WAIT_MS);
  if (waited.status !== "ready") {
    return { ok: false, error: "主写入主机当前不可达，请稍后重试" };
  }
  return withBoundedTimeout(waited.bundle.resetOverviewBrake(projectKey), 10_000, "恢复自主超时");
}

export async function readOverviewVisionOnHost(
  serverId: string,
  projectKey: string,
): Promise<OverviewVisionReadOutput> {
  const waited = await waitForHostRpcBundle(serverId, ACTION_CONNECT_WAIT_MS);
  if (waited.status !== "ready") {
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
  const waited = await waitForHostRpcBundle(serverId, ACTION_CONNECT_WAIT_MS);
  if (waited.status !== "ready") {
    return { status: "error", error: "主写入主机当前离线，请稍后重试" };
  }
  return withBoundedTimeout(waited.bundle.saveOverviewVision(input), 15_000, "保存 Vision 超时");
}

export async function addOverviewCaptureOnHost(
  serverId: string,
  input: OverviewCaptureAddInput,
): Promise<OverviewCaptureAddOutput> {
  const waited = await waitForHostRpcBundle(serverId, ACTION_CONNECT_WAIT_MS);
  if (waited.status !== "ready") {
    return { ok: false, error: "主写入主机当前离线，请稍后重试" };
  }
  return withBoundedTimeout(waited.bundle.addOverviewCapture(input), 15_000, "记录速记超时");
}

export async function undoOverviewCaptureOnHost(
  serverId: string,
  captureId: string,
): Promise<OverviewCaptureUndoOutput> {
  const waited = await waitForHostRpcBundle(serverId, ACTION_CONNECT_WAIT_MS);
  if (waited.status !== "ready") {
    return { ok: false, error: "主写入主机当前离线，请稍后重试" };
  }
  return withBoundedTimeout(waited.bundle.undoOverviewCapture(captureId), 10_000, "撤销速记超时");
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
