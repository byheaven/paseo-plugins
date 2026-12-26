import { useSubscription, type PluginSubscriptionState } from "@getpaseo/plugin/client";
import { useQueryClient, type Query, type QueryClient } from "@tanstack/react-query";
import { createElement, useCallback, useEffect, useRef, useState } from "react";
import { accountStateEventsSub, type AccountStateEvent } from "../shared/rpc";

export const ROUTER_PREVIEW_QUERY_PREFIX = ["smart-router", "router-preview"] as const;
export const CLUSTER_STATUS_QUERY_PREFIX = ["smart-router", "cluster-status"] as const;

export function routerPreviewHostPrefix(hostId: string) {
  return ["smart-router", "router-preview", hostId] as const;
}

export function routerPreviewQueryKey(hostId: string, configKey: string) {
  return ["smart-router", "router-preview", hostId, configKey] as const;
}

export function livePreviewQueryKey(hostId: string) {
  return ["smart-router", "live-preview", hostId] as const;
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
  targetSeq: number;
  retiredInstances: Set<string>;
  followedUpKeys: Set<string>;
}

const MAX_FOLLOWUP_KEYS = 32;
const MAX_RETIRED_INSTANCES = 16;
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
    tracker = {
      latestTarget: null,
      targetSeq: 0,
      retiredInstances: new Set(),
      followedUpKeys: new Set(),
    };
    perHost.set(hostId, tracker);
  }
  return tracker;
}

export function getHostEpochSeq(queryClient: QueryClient, hostId: string): number {
  return getHostTracker(queryClient, hostId).targetSeq;
}

function retireInstance(tracker: HostEpochTracker, oldInstanceId: string): void {
  if (!oldInstanceId) return;
  tracker.retiredInstances.add(oldInstanceId);
  if (tracker.retiredInstances.size > MAX_RETIRED_INSTANCES) {
    const oldest = tracker.retiredInstances.values().next().value;
    if (oldest !== undefined) tracker.retiredInstances.delete(oldest);
  }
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

function isGeneratedAtOlder(prev: StateEpochStamp, fresh: StateEpochStamp): boolean {
  if (!prev.generatedAt || !fresh.generatedAt) return false;
  const prevMs = Date.parse(prev.generatedAt);
  const freshMs = Date.parse(fresh.generatedAt);
  if (!Number.isFinite(prevMs) || !Number.isFinite(freshMs)) return false;
  return freshMs < prevMs;
}

/**
 * Pure monotonic comparison between two snapshots on the same host (without instance retirement
 * memory). Prefer `acceptHostSnapshot` when a `QueryClient` is available so retired daemon
 * instances from before a restart are permanently rejected (H6).
 */
export function shouldAcceptFreshSnapshot<T extends StateEpochStamp>(
  prev: T | undefined,
  fresh: T,
  retiredInstances?: ReadonlySet<string>,
  authoritativeInstanceId?: string | null,
  options?: { allowUnretiredInstanceAdvance?: boolean },
): boolean {
  if (fresh.instanceId && retiredInstances?.has(fresh.instanceId)) {
    return false;
  }
  if (
    authoritativeInstanceId &&
    fresh.instanceId &&
    fresh.instanceId !== authoritativeInstanceId
  ) {
    if (!options?.allowUnretiredInstanceAdvance) {
      return false;
    }
    return !prev || !isGeneratedAtOlder(prev, fresh);
  }
  if (!prev) return true;
  if (prev.instanceId && fresh.instanceId) {
    if (prev.instanceId !== fresh.instanceId) return true;
    if (typeof prev.stateEpoch === "number" && typeof fresh.stateEpoch === "number") {
      if (fresh.stateEpoch < prev.stateEpoch) return false;
      if (fresh.stateEpoch > prev.stateEpoch) return true;
      return !isGeneratedAtOlder(prev, fresh);
    }
  }
  return !isGeneratedAtOlder(prev, fresh);
}

export interface AcceptHostSnapshotOptions {
  /** True for user-triggered active refreshes that may advance onto a newly restarted daemon instance during SSE backoff. */
  activeRefresh?: boolean;
  /** `getHostEpochSeq(queryClient, hostId)` captured before launching the RPC, preventing pre-restart slow fetches from advancing over a newer SSE target. */
  startedAtTargetSeq?: number;
}

/**
 * Authoritative host-scoped snapshot gate for both React Query `queryFn` and manual refreshes.
 * Rejects late responses from retired daemon instances (even when `prev === undefined`), older
 * epochs, or older same-epoch readings so out-of-order RPCs can never regress cache state (H6).
 */
export function acceptHostSnapshot<T extends StateEpochStamp>(
  queryClient: QueryClient,
  hostId: string,
  prev: T,
  fresh: T,
  options?: AcceptHostSnapshotOptions,
): T;
export function acceptHostSnapshot<T extends StateEpochStamp>(
  queryClient: QueryClient,
  hostId: string,
  prev: T | undefined,
  fresh: T,
  options?: AcceptHostSnapshotOptions,
): T | undefined;
export function acceptHostSnapshot<T extends StateEpochStamp>(
  queryClient: QueryClient,
  hostId: string,
  prev: T | undefined,
  fresh: T,
  options?: AcceptHostSnapshotOptions,
): T | undefined {
  const tracker = getHostTracker(queryClient, hostId);
  const targetSeqUnchanged =
    options?.startedAtTargetSeq === undefined || options.startedAtTargetSeq === tracker.targetSeq;
  const allowUnretiredInstanceAdvance = options?.activeRefresh === true && targetSeqUnchanged;
  const ok = shouldAcceptFreshSnapshot(
    prev,
    fresh,
    tracker.retiredInstances,
    tracker.latestTarget?.instanceId ?? null,
    { allowUnretiredInstanceAdvance },
  );
  if (!ok) {
    return prev;
  }
  if (prev?.instanceId && fresh.instanceId && prev.instanceId !== fresh.instanceId) {
    retireInstance(tracker, prev.instanceId);
  }
  if (
    fresh.instanceId &&
    tracker.latestTarget &&
    tracker.latestTarget.instanceId !== fresh.instanceId &&
    targetSeqUnchanged
  ) {
    advanceTrackerTarget(tracker, {
      instanceId: fresh.instanceId,
      stateEpoch: typeof fresh.stateEpoch === "number" ? fresh.stateEpoch : 0,
    });
  }
  return fresh;
}

/**
 * Bounded queryFn wrapper that enforces `acceptHostSnapshot` while never returning `undefined`
 * to TanStack Query v5: if a cold cache receives a snapshot from an already-retired daemon
 * instance, it retries once before failing cleanly.
 */
export async function fetchAcceptedHostSnapshot<T extends StateEpochStamp>(params: {
  queryClient: QueryClient;
  hostId: string;
  queryKey: readonly unknown[];
  fetchSnapshot: () => Promise<T>;
  activeRefresh?: boolean;
}): Promise<T> {
  const { queryClient, hostId, queryKey, fetchSnapshot, activeRefresh } = params;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const startedAtTargetSeq = getHostEpochSeq(queryClient, hostId);
    const fresh = await fetchSnapshot();
    const prev = queryClient.getQueryData<T>(queryKey);
    const accepted = acceptHostSnapshot(queryClient, hostId, prev, fresh, {
      activeRefresh,
      startedAtTargetSeq,
    });
    if (accepted !== undefined) {
      return accepted;
    }
  }
  throw new Error("Rejected stale snapshot from retired daemon instance");
}

function advanceTrackerTarget(
  tracker: HostEpochTracker,
  next: EpochTarget,
): { advanced: boolean; instanceChanged: boolean } {
  // Daemon instanceIds are single-use per process lifetime; never resurrect a retired instance.
  if (tracker.retiredInstances.has(next.instanceId)) {
    return { advanced: false, instanceChanged: false };
  }
  const prev = tracker.latestTarget;
  if (prev && prev.instanceId === next.instanceId && next.stateEpoch <= prev.stateEpoch) {
    return { advanced: false, instanceChanged: false };
  }
  const instanceChanged = prev !== null && prev.instanceId !== next.instanceId;
  if (instanceChanged && prev) {
    retireInstance(tracker, prev.instanceId);
  }
  tracker.latestTarget = { instanceId: next.instanceId, stateEpoch: next.stateEpoch };
  tracker.targetSeq += 1;
  return { advanced: true, instanceChanged };
}

function targetPrefixesForHost(hostId: string): readonly (readonly unknown[])[] {
  return [
    routerPreviewHostPrefix(hostId),
    livePreviewQueryKey(hostId),
    clusterStatusQueryKey(hostId),
  ];
}

function matchesHostSyncedQuery(query: Query, hostId: string): boolean {
  const key = query.queryKey;
  if (!Array.isArray(key) || key[0] !== "smart-router") return false;
  if (key[2] !== hostId) return false;
  return key[1] === "router-preview" || key[1] === "live-preview" || key[1] === "cluster-status";
}

/**
 * Invalidate routerPreview + live-preview + clusterStatus for one host immediately after a direct
 * client mutation (account create/edit/toggle/delete, login completion, or cooldown clear).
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
      if (target && q.state.status === "success" && isSnapshotCurrentForTarget(cached, target)) {
        continue;
      }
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
  const isSnapshot = event.reason === "snapshot";

  // Ignore duplicate or older incremental events; ALWAYS reconcile on connect/reconnect snapshots
  // so queries that failed an earlier refetch still recover when the stream reconnects (H7).
  if (!advanced && !isSnapshot) return;

  const activeTarget = tracker.latestTarget ?? target;

  for (const prefix of targetPrefixesForHost(hostId)) {
    const queries = queryClient.getQueryCache().findAll({ queryKey: prefix });
    for (const q of queries) {
      const cached = q.state.data as StateEpochStamp | undefined;
      const inError = q.state.status === "error";

      if (!inError && isSnapshotCurrentForTarget(cached, activeTarget)) {
        continue;
      }

      if (isSnapshot && !instanceChanged && !inError) {
        // On initial cold mount while the first fetch is already in-flight with no cached data,
        // avoid triggering a duplicate request; if stale cached data or idle empty state exists,
        // invalidate to converge.
        const coldInitialFetch = cached === undefined && q.state.fetchStatus === "fetching";
        if (coldInitialFetch) continue;
        if (cached !== undefined && !isSnapshotStaleForTarget(cached, activeTarget)) continue;
      }

      void queryClient.invalidateQueries({ queryKey: q.queryKey, exact: true });
    }
  }
}

/**
 * Subscribes to `smart-router.state.events` and converges `routerPreview`, `livePreview`, and
 * `clusterStatus` React Query caches atomically whenever `instanceId` changes, `stateEpoch`
 * advances, or a reconnect snapshot finds stale/errored cache state.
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

  // If an in-flight fetch started before `stateEpoch` advanced (or before a daemon restart) and
  // settled with an older snapshot, fire one bounded follow-up invalidation for that target.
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

interface BridgeCoordinator {
  leaderId: number | null;
  members: Set<number>;
  listeners: Set<() => void>;
}

let nextBridgeMemberId = 1;
const bridgeCoordinators = new WeakMap<QueryClient, Map<string, BridgeCoordinator>>();

function getBridgeCoordinator(queryClient: QueryClient, hostId: string): BridgeCoordinator {
  let perHost = bridgeCoordinators.get(queryClient);
  if (!perHost) {
    perHost = new Map();
    bridgeCoordinators.set(queryClient, perHost);
  }
  let coord = perHost.get(hostId);
  if (!coord) {
    coord = { leaderId: null, members: new Set(), listeners: new Set() };
    perHost.set(hostId, coord);
  }
  return coord;
}

/**
 * Shared leader-elected subscription bridge per `(QueryClient, hostId)`. Can be safely mounted in
 * Settings, Draft Composer, and New Workspace surfaces simultaneously: only one live
 * `smart-router.state.events` subscription runs per host, transferring leadership automatically
 * when a surface unmounts and reconnecting with capped exponential backoff across daemon reloads.
 */
export function AccountStateSyncBridge({ hostId }: { hostId: string }) {
  const queryClient = useQueryClient();
  const memberIdRef = useRef<number | null>(null);
  if (memberIdRef.current === null) memberIdRef.current = nextBridgeMemberId++;
  const memberId = memberIdRef.current;

  const [isLeader, setIsLeader] = useState(false);
  const [generation, setGeneration] = useState(0);
  const attemptRef = useRef(0);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    const coord = getBridgeCoordinator(queryClient, hostId);
    const syncLeadership = () => {
      if (coord.leaderId === null || !coord.members.has(coord.leaderId)) {
        const nextLeader = coord.members.values().next().value ?? null;
        coord.leaderId = nextLeader;
      }
      setIsLeader(coord.leaderId === memberId);
    };

    coord.members.add(memberId);
    coord.listeners.add(syncLeadership);
    for (const listener of coord.listeners) listener();

    return () => {
      coord.members.delete(memberId);
      coord.listeners.delete(syncLeadership);
      if (coord.leaderId === memberId) {
        coord.leaderId = coord.members.values().next().value ?? null;
        for (const listener of coord.listeners) listener();
      }
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, [queryClient, hostId, memberId]);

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

  if (!isLeader) return null;

  return createElement(AccountStateSubscriber, {
    key: `${hostId}:${generation}`,
    hostId,
    onStatus: handleStatus,
  });
}
