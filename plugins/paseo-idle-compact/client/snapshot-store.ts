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
  requestSession(agentId: string): () => void;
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
const FIRST_SNAPSHOT_WAIT_MS = 1_000;
// Tab handoff can briefly unmount every composer on the host.
const TAB_HANDOFF_MS = 80;

interface VisibleSession {
  readers: number;
  lookup?: { generation: number; startedAt: number; pending: boolean };
}

function includesSession(snapshot: StatusSnapshot | null, id: string) {
  return snapshot?.tracked.some((item) => item.agentId === id) ?? false;
}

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

  let releaseTimer: ReturnType<typeof setTimeout> | null = null;
  let latest: StatusSnapshot | null = null;
  const listeners = new Set<() => void>();
  const sessions = new Map<string, VisibleSession>();
  let activeSub: Pick<PluginSubscriptionHandle, "ready" | "release"> | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let firstSnapshotTimer: ReturnType<typeof setTimeout> | null = null;
  let attempt = 0;
  let generation = 0;
  let disposed = false;

  const applySnapshot = (snapshot: StatusSnapshot, firstPush = false) => {
    if (disposed || (!listeners.size && releaseTimer === null) || (latest && snapshot.nowMs < latest.nowMs)) return;
    const previous = latest;
    latest = snapshot;
    for (const [id, session] of sessions) {
      if (!includesSession(snapshot, id) && (firstPush || includesSession(previous, id))) {
        fetchSession(id, session);
      }
    }
    for (const listener of listeners) listener();
  };

  const fetchSession = (agentId: string, session: VisibleSession) => {
    if (!listeners.size) return;
    const startedAt = now();
    const last = session.lookup;
    if (
      last?.generation === generation &&
      (last.pending || startedAt - last.startedAt < sessionFetchCooldownMs)
    ) return;
    const lookup = { generation, startedAt, pending: true };
    session.lookup = lookup;
    const previous = latest;
    void client.rpc(idleCompactStatusRpc, { agentId })
      .then((snapshot) => {
        if (lookup.generation !== generation || sessions.get(agentId) !== session) return;
        // A push and an older response can share the same server millisecond.
        if (previous !== latest && latest?.nowMs === snapshot.nowMs) return;
        applySnapshot(snapshot);
      })
      .catch(() => {
        if (session.lookup === lookup) session.lookup = undefined;
      })
      .finally(() => {
        lookup.pending = false;
      });
  };

  const finishWaiting = () => {
    if (firstSnapshotTimer === null) return;
    clearTimeout(firstSnapshotTimer);
    firstSnapshotTimer = null;
  };

  const fallback = () => {
    finishWaiting();
    for (const [id, session] of sessions) fetchSession(id, session);
  };

  const releaseSubscription = () => {
    generation++;
    finishWaiting();
    if (retryTimer !== null) clearTimeout(retryTimer);
    retryTimer = null;
    const stale = activeSub;
    activeSub = null;
    void stale?.release().catch(() => {});
  };

  const handleDrop = (gen: number) => {
    if (gen !== generation || disposed) return;
    const missedFirstSnapshot = firstSnapshotTimer !== null;
    releaseSubscription();
    if (missedFirstSnapshot) fallback();
    const delay = backoff[Math.min(attempt, backoff.length - 1)] ?? 10_000;
    attempt++;
    retryTimer = setTimeout(openSubscription, delay);
  };

  function openSubscription() {
    retryTimer = null;
    if (disposed || !listeners.size) return;
    const gen = ++generation;
    let firstPush = true;
    firstSnapshotTimer = setTimeout(fallback, FIRST_SNAPSHOT_WAIT_MS);
    try {
      const sub = client.subscribe(
        idleCompactEventsSub,
        {},
        (snapshot) => {
          if (gen !== generation || disposed) return;
          attempt = 0;
          finishWaiting();
          applySnapshot(snapshot, firstPush);
          firstPush = false;
        },
        { onClosed: () => handleDrop(gen) },
      );
      if (gen === generation) activeSub = sub;
      else void sub.release().catch(() => {});
      void sub.ready.catch(() => handleDrop(gen));
    } catch {
      handleDrop(gen);
    }
  }

  const requestSession = (agentId: string) => {
    if (disposed || !agentId) return () => {};
    const session = sessions.get(agentId) ?? { readers: 0 };
    session.readers++;
    sessions.set(agentId, session);
    if (listeners.size && firstSnapshotTimer === null && !includesSession(latest, agentId)) {
      fetchSession(agentId, session);
    }
    return () => {
      if (--session.readers === 0 && sessions.get(agentId) === session) sessions.delete(agentId);
    };
  };

  const cancelRelease = () => {
    if (releaseTimer !== null) clearTimeout(releaseTimer);
    releaseTimer = null;
  };

  const reset = () => {
    cancelRelease();
    releaseSubscription();
    sessions.clear();
    latest = null;
    attempt = 0;
  };

  return {
    store: {
      getSnapshot: () => latest,
      subscribe: (listener) => {
        if (disposed) return () => {};
        const first = listeners.size === 0;
        listeners.add(listener);
        cancelRelease();
        if (first && !activeSub && retryTimer === null) openSubscription();
        return () => {
          if (listeners.delete(listener) && !listeners.size) {
            releaseTimer = setTimeout(reset, TAB_HANDOFF_MS);
          }
        };
      },
      applySnapshot,
      requestSession,
    },
    dispose: () => {
      disposed = true;
      listeners.clear();
      reset();
    },
  };
}
