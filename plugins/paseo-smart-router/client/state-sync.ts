import { useSubscription, type PluginSubscriptionState } from "@getpaseo/plugin/client";
import { useQueryClient, type Query, type QueryClient } from "@tanstack/react-query";
import { createElement, useCallback, useEffect, useRef, useState } from "react";
import { accountStateEventsSub, type AccountStateEvent } from "../shared/rpc";

export const ROUTER_PREVIEW_QUERY_PREFIX = ["smart-router", "router-preview"] as const;
export const LIVE_PREVIEW_QUERY_KEY = ["smart-router", "live-preview"] as const;
export const CLUSTER_STATUS_QUERY_PREFIX = ["smart-router", "cluster-status"] as const;

export function routerPreviewHostPrefix(hostId: string) {
  return ["smart-router", "router-preview", hostId] as const;
}

export function routerPreviewQueryKey(hostId: string, configKey: string) {
  return ["smart-router", "router-preview", hostId, configKey] as const;
}

export function clusterStatusQueryKey(hostId: string) {
  return ["smart-router", "cluster-status", hostId] as const;
}

export interface StateEpochStamp {
  instanceId?: string;
  stateEpoch?: number;
  generatedAt?: string;
}

interface EpochTarget {
  instanceId: string;
  stateEpoch: number;
}

interface HostEpochTracker {
  latestTarget: EpochTarget | null;
  followedUpKeys: Set<string>;
}

const MAX_FOLLOWUP_KEYS = 32;
const RECONNECT_MAX_BACKOFF_MS = 10_000;
const EMPTY_SUB_INPUT = Object.freeze({});

const trackersByClient = new WeakMap<QueryClient, Map<string, HostEpochTracker>>();

function getHostTracker(queryClient: QueryClient, hostId: string): HostEpochTracker {
  let perHost = trackersByClient.get(queryClient);
  if (!perHost) {
    perHost = new Map();
    trackersByClient.set(queryClient, perHost);
  }
  let tracker = perHost.get(hostId);
  if (!tracker) {
    tracker = { latestTarget: null, followedUpKeys: new Set() };
    perHost.set(hostId, tracker);
  }
  return tracker;
}

function rememberFollowUp(tracker: HostEpochTracker, key: string): boolean {
  if (tracker.followedUpKeys.has(key)) return false;
  tracker.followedUpKeys.add(key);
  if (tracker.followedUpKeys.size > MAX_FOLLOWUP_KEYS) {
    const oldest = tracker.followedUpKeys.values().next().value;
    if (oldest !== undefined) tracker.followedUpKeys.delete(oldest);
  }
  return true;
}

export function isSnapshotStaleForTarget(
  cached: StateEpochStamp | null | undefined,
  target: EpochTarget,
): boolean {
  if (!cached) return false;
  if (!cached.instanceId || typeof cached.stateEpoch !== "number") return true;
  if (cached.instanceId !== target.instanceId) return true;
  return cached.stateEpoch < target.stateEpoch;
}

export function isSnapshotCurrentForTarget(
  cached: StateEpochStamp | null | undefined,
  target: EpochTarget,
): boolean {
  if (!cached || !cached.instanceId || typeof cached.stateEpoch !== "number") return false;
  return cached.instanceId === target.instanceId && cached.stateEpoch >= target.stateEpoch;
}

export function shouldAcceptFreshSnapshot<T extends StateEpochStamp>(
  prev: T | undefined,
  fresh: T,
): boolean {
  if (!prev) return true;
  if (prev.instanceId && fresh.instanceId) {
    if (prev.instanceId !== fresh.instanceId) return true;
    if (typeof prev.stateEpoch === "number" && typeof fresh.stateEpoch === "number") {
      return fresh.stateEpoch >= prev.stateEpoch;
    }
  }
  if (prev.generatedAt && fresh.generatedAt) {
    const prevMs = Date.parse(prev.generatedAt);
    const freshMs = Date.parse(fresh.generatedAt);
    if (Number.isFinite(prevMs) && Number.isFinite(freshMs)) {
      return freshMs >= prevMs;
    }
  }
  return true;
}

function advanceTrackerTarget(
  tracker: HostEpochTracker,
  next: EpochTarget,
): { advanced: boolean; instanceChanged: boolean } {
  const prev = tracker.latestTarget;
  if (prev && prev.instanceId === next.instanceId && next.stateEpoch <= prev.stateEpoch) {
    return { advanced: false, instanceChanged: false };
  }
  const instanceChanged = prev !== null && prev.instanceId !== next.instanceId;
  tracker.latestTarget = { instanceId: next.instanceId, stateEpoch: next.stateEpoch };
  return { advanced: true, instanceChanged };
}

function targetPrefixesForHost(hostId: string): readonly (readonly unknown[])[] {
  return [
    routerPreviewHostPrefix(hostId),
    LIVE_PREVIEW_QUERY_KEY,
    clusterStatusQueryKey(hostId),
  ];
}

function matchesHostSyncedQuery(query: Query, hostId: string): boolean {
  const key = query.queryKey;
  if (!Array.isArray(key) || key[0] !== "smart-router") return false;
  if (key[1] === "live-preview") return true;
  if (key[1] === "router-preview" && key[2] === hostId) return true;
  if (key[1] === "cluster-status" && key[2] === hostId) return true;
  return false;
}

/**
 * Invalidate routerPreview + live-preview + clusterStatus immediately after a direct client
 * mutation (account create/edit/toggle/delete, login completion, or cooldown clear).
 */
export function invalidateSmartRouterCaches(
  queryClient: QueryClient,
  hostId: string,
  stamp?: StateEpochStamp | null,
): void {
  const tracker = getHostTracker(queryClient, hostId);
  const target =
    stamp?.instanceId && typeof stamp.stateEpoch === "number"
      ? { instanceId: stamp.instanceId, stateEpoch: stamp.stateEpoch }
      : null;

  if (target) {
    advanceTrackerTarget(tracker, target);
  }

  for (const prefix of targetPrefixesForHost(hostId)) {
    const queries = queryClient.getQueryCache().findAll({ queryKey: prefix });
    for (const q of queries) {
      const cached = q.state.data as StateEpochStamp | undefined;
      if (target && isSnapshotCurrentForTarget(cached, target)) continue;
      void queryClient.invalidateQueries({ queryKey: q.queryKey, exact: true });
    }
  }
}

export function applyAccountStateEvent(
  queryClient: QueryClient,
  hostId: string,
  event: AccountStateEvent,
): void {
  const tracker = getHostTracker(queryClient, hostId);
  const target: EpochTarget = { instanceId: event.instanceId, stateEpoch: event.stateEpoch };
  const { advanced, instanceChanged } = advanceTrackerTarget(tracker, target);
  if (!advanced) return;

  const isSnapshot = event.reason === "snapshot";

  for (const prefix of targetPrefixesForHost(hostId)) {
    const queries = queryClient.getQueryCache().findAll({ queryKey: prefix });
    for (const q of queries) {
      const cached = q.state.data as StateEpochStamp | undefined;
      if (isSnapshotCurrentForTarget(cached, target)) continue;
      if (isSnapshot && !instanceChanged && !isSnapshotStaleForTarget(cached, target)) {
        continue;
      }
      void queryClient.invalidateQueries({ queryKey: q.queryKey, exact: true });
    }
  }
}

/**
 * Subscribes to `smart-router.state.events` and converges both `routerPreview` and `clusterStatus`
 * React Query caches atomically whenever `instanceId` changes or `stateEpoch` advances, with
 * single-shot post-settle catchup for in-flight races and zero steady-state refetch loops.
 */
export function useAccountStateSync(hostId: string): PluginSubscriptionState {
  const queryClient = useQueryClient();

  const onEvent = useCallback(
    (event: AccountStateEvent) => {
      applyAccountStateEvent(queryClient, hostId, event);
    },
    [queryClient, hostId],
  );

  const subState = useSubscription(accountStateEventsSub, EMPTY_SUB_INPUT, onEvent);

  // If a slow fetch started before `stateEpoch` advanced and settled with an older epoch, fire at
  // most one bounded follow-up invalidation for that `(queryHash, instanceId, stateEpoch)`.
  useEffect(() => {
    const tracker = getHostTracker(queryClient, hostId);
    const unsubscribe = queryClient.getQueryCache().subscribe((cacheEvent) => {
      if (cacheEvent.type !== "updated" || cacheEvent.action.type !== "success") return;
      if (!matchesHostSyncedQuery(cacheEvent.query, hostId)) return;
      const target = tracker.latestTarget;
      if (!target) return;
      const data = cacheEvent.query.state.data as StateEpochStamp | undefined;
      if (!isSnapshotStaleForTarget(data, target)) return;
      const dedupeKey = `${cacheEvent.query.queryHash}:${target.instanceId}:${target.stateEpoch}`;
      if (!rememberFollowUp(tracker, dedupeKey)) return;
      void queryClient.invalidateQueries({ queryKey: cacheEvent.query.queryKey, exact: true });
    });
    return unsubscribe;
  }, [queryClient, hostId]);

  return subState;
}

function AccountStateSubscriber({
  hostId,
  onStatus,
}: {
  hostId: string;
  onStatus(state: PluginSubscriptionState): void;
}) {
  const state = useAccountStateSync(hostId);
  const onStatusRef = useRef(onStatus);
  onStatusRef.current = onStatus;

  useEffect(() => {
    onStatusRef.current(state);
  }, [state]);

  return null;
}

/**
 * Keeps `smart-router.state.events` alive across daemon reloads by remounting the subscription
 * child with capped exponential backoff whenever the stream closes or errors.
 */
export function AccountStateSyncBridge({ hostId }: { hostId: string }) {
  const [generation, setGeneration] = useState(0);
  const attemptRef = useRef(0);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, []);

  const handleStatus = useCallback((state: PluginSubscriptionState) => {
    if (state.status === "live") {
      attemptRef.current = 0;
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      return;
    }
    if (state.status === "closed" || state.status === "error") {
      if (timerRef.current !== null) return;
      const delay = Math.min(RECONNECT_MAX_BACKOFF_MS, 1_000 * 2 ** Math.min(attemptRef.current, 4));
      attemptRef.current += 1;
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        setGeneration((n) => n + 1);
      }, delay);
    }
  }, []);

  return createElement(AccountStateSubscriber, {
    key: `${hostId}:${generation}`,
    hostId,
    onStatus: handleStatus,
  });
}
