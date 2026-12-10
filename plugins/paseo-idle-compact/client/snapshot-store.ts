import type {
  PluginClientContext,
  PluginSubscribeOptions,
  PluginSubscriptionHandle,
} from "@getpaseo/plugin/client";
import {
  idleCompactEventsSub,
  idleCompactStatusRpc,
  type StatusSnapshot,
} from "../shared/config";

export interface SnapshotStore {
  getSnapshot(): StatusSnapshot | null;
  subscribe(listener: () => void): () => void;
  applySnapshot(snapshot: StatusSnapshot): void;
  requestSession(agentId: string): void;
}

export interface SnapshotStoreClient {
  subscribe(
    contract: typeof idleCompactEventsSub,
    input: Record<string, never>,
    onEvent: (snapshot: StatusSnapshot) => void,
    options?: PluginSubscribeOptions,
  ): Pick<PluginSubscriptionHandle, "ready" | "release">;
  rpc(
    contract: typeof idleCompactStatusRpc,
    input: { agentId?: string },
  ): Promise<StatusSnapshot>;
}

export interface SnapshotStoreOptions {
  readonly backoffMs?: readonly number[];
  readonly sessionFetchCooldownMs?: number;
  readonly now?: () => number;
}

const DEFAULT_BACKOFF_MS = [1_000, 2_000, 4_000, 8_000, 10_000] as const;
const DEFAULT_SESSION_FETCH_COOLDOWN_MS = 5_000;

export function createSnapshotStore(
  client: Pick<PluginClientContext, "subscribe" | "rpc"> | SnapshotStoreClient,
  options: SnapshotStoreOptions = {},
): {
  store: SnapshotStore;
  dispose: () => void;
} {
  const backoff = options.backoffMs ?? DEFAULT_BACKOFF_MS;
  const sessionFetchCooldownMs =
    options.sessionFetchCooldownMs ?? DEFAULT_SESSION_FETCH_COOLDOWN_MS;
  const now = options.now ?? Date.now;

  let latest: StatusSnapshot | null = null;
  const listeners = new Set<() => void>();
  const lastSessionRequestMs = new Map<string, number>();
  const inFlightSessionRequests = new Set<string>();

  let activeSub: Pick<PluginSubscriptionHandle, "ready" | "release"> | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let attempt = 0;
  let generation = 0;
  let disposed = false;

  const notify = () => {
    for (const listener of listeners) {
      listener();
    }
  };

  const applySnapshot = (snapshot: StatusSnapshot) => {
    if (disposed) return;
    if (latest && snapshot.nowMs < latest.nowMs) return;
    latest = snapshot;
    notify();
  };

  const clearRetryTimer = () => {
    if (retryTimer !== null) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
  };

  const scheduleReconnect = () => {
    if (disposed || retryTimer !== null) return;
    const delay = backoff[Math.min(attempt, backoff.length - 1)] ?? 10_000;
    attempt += 1;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      if (!disposed) {
        openSubscription();
      }
    }, delay);
  };

  const handleDrop = (gen: number) => {
    if (gen !== generation || disposed) return;
    if (activeSub) {
      const stale = activeSub;
      activeSub = null;
      void stale.release().catch(() => {});
    }
    scheduleReconnect();
  };

  const openSubscription = () => {
    if (disposed) return;
    clearRetryTimer();
    if (activeSub) {
      const prev = activeSub;
      activeSub = null;
      void prev.release().catch(() => {});
    }
    const gen = ++generation;
    const sub = client.subscribe(
      idleCompactEventsSub,
      {},
      (snapshot) => {
        if (gen !== generation || disposed) return;
        attempt = 0;
        applySnapshot(snapshot);
      },
      {
        onClosed: () => handleDrop(gen),
      },
    );
    activeSub = sub;
    void sub.ready.catch(() => handleDrop(gen));
  };

  const reconnectNow = () => {
    if (disposed || activeSub) return;
    attempt = 0;
    openSubscription();
  };

  const requestSession = (agentId: string) => {
    if (disposed || !agentId) return;
    if (!activeSub) {
      reconnectNow();
    }
    if (latest?.tracked.some((item) => item.agentId === agentId)) return;
    if (inFlightSessionRequests.has(agentId)) return;
    const nowMs = now();
    const lastMs = lastSessionRequestMs.get(agentId) ?? 0;
    if (lastMs > 0 && nowMs - lastMs < sessionFetchCooldownMs) return;

    lastSessionRequestMs.set(agentId, nowMs);
    inFlightSessionRequests.add(agentId);
    void client
      .rpc(idleCompactStatusRpc, { agentId })
      .then((snapshot) => {
        applySnapshot(snapshot);
      })
      .catch(() => undefined)
      .finally(() => {
        inFlightSessionRequests.delete(agentId);
      });
  };

  openSubscription();

  return {
    store: {
      getSnapshot: () => latest,
      subscribe: (listener) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
      applySnapshot,
      requestSession,
    },
    dispose: () => {
      disposed = true;
      generation += 1;
      clearRetryTimer();
      if (activeSub) {
        const stale = activeSub;
        activeSub = null;
        void stale.release().catch(() => {});
      }
      inFlightSessionRequests.clear();
      lastSessionRequestMs.clear();
      listeners.clear();
    },
  };
}
