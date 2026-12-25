import type { PluginHostSummary } from "@getpaseo/plugin/client";
import { compareLwwStamps, mergeCatalogEntries } from "../shared/catalog-lww";
import type { DesignCategory, HomeCatalogEntry } from "../shared/design";
import {
  type AggregatedCrossHostHome,
  type AggregatedHomeDesign,
  aggregateCrossHostHome,
  catalogOverrideKey,
  computeHomeSnapshotDigest,
  type DegradedHostNotice,
  type HostHomeInput,
} from "../shared/home-aggregate";
import type { HomeProject } from "../shared/rpc";
import {
  fetchHomeOnHost,
  getFailedUnidentifiedInstallationCount,
  getRegisteredDesignHostIds,
  getRegisteredDesignHostLabel,
  hasPendingDesignRegistrations,
  hasRegisteredDesignHost,
  refreshRemoteOnHost,
  retryUnidentifiedInstallations,
  updateHomeDesignStateOnHost,
  waitForPendingRegistrations,
} from "./host-bridge";
import { type HomeCacheStorageAdapter, type PersistedHomeCache, webHomeCacheAdapter } from "./web/home-cache";

const AUTO_REMOTE_REFRESH_COOLDOWN_MS = 60_000;
const FOREGROUND_REFRESH_COOLDOWN_MS = 15_000;
const SOFT_COLD_COMMIT_MS = 2_000;
const STARTUP_CACHE_GRACE_MS = 3_000;
const OVERRIDE_TTL_MS = 120_000;

interface HostHomeSlot {
  readonly serverId: string;
  readonly hostLabel: string;
  readonly projects: readonly HomeProject[];
  readonly hasSyncRepos: boolean;
  readonly fetchedAtMs: number;
  readonly source: "cache" | "live";
  readonly hadSuccessfulFetch: boolean;
  readonly error: string | null;
}

export interface CommittedHomeSnapshot {
  readonly aggregated: AggregatedCrossHostHome;
  readonly digest: string;
  readonly committedAtMs: number;
  readonly source: "cache" | "live";
}

export interface CrossHostHomeStoreView {
  readonly version: number;
  readonly committed: CommittedHomeSnapshot | null;
  readonly isInitialLoading: boolean;
  readonly isRefreshing: boolean;
  readonly error: string | null;
}

interface CatalogOverrideRecord {
  readonly entry: HomeCatalogEntry;
  readonly setAtMs: number;
}

interface CrossHostHomeStoreState {
  version: number;
  hostSlots: Map<string, HostHomeSlot>;
  hostRequestSeq: Map<string, number>;
  catalogOverrides: Map<string, CatalogOverrideRecord>;
  /** Latest LWW `(ts, seq)` lower bounds per `identityKey`, updated even when visual digest stays unchanged. */
  latestObservedStamps: Map<string, { ts: number; seq: number }>;
  latestHosts: readonly PluginHostSummary[];
  latestPreferredHostId: string | null;
  batchSeq: number;
  committed: CommittedHomeSnapshot | null;
  isInitialLoading: boolean;
  isRefreshing: boolean;
  lastError: string | null;
  lastAutoRemoteRefreshAt: number;
  lastForegroundRefreshAt: number;
  hydratedAtMs: number;
  dirtyHosts: Set<string>;
  dirtyAll: boolean;
  inFlightRefresh: Promise<void> | null;
  listeners: Set<() => void>;
  hydratedFromCache: boolean;
  cacheAdapter: HomeCacheStorageAdapter;
  cachedView: CrossHostHomeStoreView | null;
}

const STORE_KEY = Symbol.for("paseo-design-canvas.home-store.v1");

const sharedGlobal = globalThis as typeof globalThis & {
  [STORE_KEY]?: Partial<CrossHostHomeStoreState>;
};

function getStore(): CrossHostHomeStoreState {
  if (!sharedGlobal[STORE_KEY]) {
    sharedGlobal[STORE_KEY] = {};
  }
  const raw = sharedGlobal[STORE_KEY]!;
  if (typeof raw.version !== "number") raw.version = 0;
  if (!raw.hostSlots) raw.hostSlots = new Map();
  if (!raw.hostRequestSeq) raw.hostRequestSeq = new Map();
  if (!raw.catalogOverrides) raw.catalogOverrides = new Map();
  if (!raw.latestObservedStamps) raw.latestObservedStamps = new Map();
  if (!raw.latestHosts) raw.latestHosts = [];
  if (raw.latestPreferredHostId === undefined) raw.latestPreferredHostId = null;
  if (typeof raw.batchSeq !== "number") raw.batchSeq = 0;
  if (raw.committed === undefined) raw.committed = null;
  if (typeof raw.isInitialLoading !== "boolean") raw.isInitialLoading = false;
  if (typeof raw.isRefreshing !== "boolean") raw.isRefreshing = false;
  if (raw.lastError === undefined) raw.lastError = null;
  if (typeof raw.lastAutoRemoteRefreshAt !== "number") raw.lastAutoRemoteRefreshAt = 0;
  if (typeof raw.lastForegroundRefreshAt !== "number") raw.lastForegroundRefreshAt = 0;
  if (typeof raw.hydratedAtMs !== "number") raw.hydratedAtMs = 0;
  if (!raw.dirtyHosts) raw.dirtyHosts = new Set();
  if (typeof raw.dirtyAll !== "boolean") raw.dirtyAll = false;
  if (raw.inFlightRefresh === undefined) raw.inFlightRefresh = null;
  if (!raw.listeners) raw.listeners = new Set();
  if (typeof raw.hydratedFromCache !== "boolean") raw.hydratedFromCache = false;
  if (!raw.cacheAdapter) raw.cacheAdapter = webHomeCacheAdapter;
  if (raw.cachedView === undefined) raw.cachedView = null;

  const store = raw as CrossHostHomeStoreState;
  if (!store.hydratedFromCache) {
    store.hydratedFromCache = true;
    hydrateFromCache(store);
  }
  return store;
}

function emit(store: CrossHostHomeStoreState): void {
  store.version += 1;
  store.cachedView = null;
  for (const listener of store.listeners) {
    try {
      listener();
    } catch {
      // Ignore individual subscriber errors.
    }
  }
}

function recordObservedStamps(store: CrossHostHomeStoreState, aggregated: AggregatedCrossHostHome): void {
  for (const proj of aggregated.projects) {
    for (const d of proj.designs) {
      const prev = store.latestObservedStamps.get(d.identityKey);
      const nextTs = Math.max(prev?.ts ?? 0, d.observedMaxStampTs);
      const nextSeq = Math.max(prev?.seq ?? 0, d.observedMaxStampSeq);
      if (nextTs > 0 || nextSeq > 0) {
        store.latestObservedStamps.set(d.identityKey, { ts: nextTs, seq: nextSeq });
      }
    }
  }
}

function hydrateFromCache(store: CrossHostHomeStoreState): void {
  if (!store.cacheAdapter.isAvailable()) return;
  const nowMs = Date.now();
  const cached = store.cacheAdapter.read(nowMs);
  const entries = Object.entries(cached);
  if (entries.length === 0) return;

  store.hydratedAtMs = nowMs;
  const hostInputs: HostHomeInput[] = [];
  for (const [serverId, entry] of entries) {
    store.hostSlots.set(serverId, {
      serverId,
      hostLabel: entry.hostLabel || serverId,
      projects: entry.projects,
      hasSyncRepos: entry.hasSyncRepos,
      fetchedAtMs: entry.savedAtMs,
      source: "cache",
      hadSuccessfulFetch: true,
      error: null,
    });
    hostInputs.push({
      serverId,
      hostLabel: entry.hostLabel || serverId,
      projects: entry.projects,
      hasSyncRepos: entry.hasSyncRepos,
    });
  }
  const aggregated = aggregateCrossHostHome(hostInputs);
  recordObservedStamps(store, aggregated);
  store.committed = {
    aggregated,
    digest: computeHomeSnapshotDigest(aggregated),
    committedAtMs: nowMs,
    source: "cache",
  };
}

function persistLiveSlots(store: CrossHostHomeStoreState): void {
  if (!store.cacheAdapter.isAvailable()) return;
  const out: PersistedHomeCache = {};
  for (const [serverId, slot] of store.hostSlots.entries()) {
    if (!slot.hadSuccessfulFetch) continue;
    if (slot.source !== "live" && slot.projects.length === 0) continue;
    out[serverId] = {
      hostLabel: slot.hostLabel,
      savedAtMs: slot.fetchedAtMs,
      hasSyncRepos: slot.hasSyncRepos,
      projects: slot.projects,
    };
  }
  store.cacheAdapter.write(out);
}

function activeCatalogOverridesMap(store: CrossHostHomeStoreState, nowMs: number): Map<string, HomeCatalogEntry> {
  const active = new Map<string, HomeCatalogEntry>();
  for (const [key, rec] of store.catalogOverrides.entries()) {
    if (nowMs - rec.setAtMs > OVERRIDE_TTL_MS) {
      store.catalogOverrides.delete(key);
      continue;
    }
    active.set(key, rec.entry);
  }
  return active;
}

function entryCoversOverride(actual: HomeCatalogEntry | null | undefined, override: HomeCatalogEntry): boolean {
  if (!actual) return false;
  if (override.pinnedStamp && compareLwwStamps(actual.pinnedStamp, override.pinnedStamp) < 0) return false;
  if (override.archivedStamp && compareLwwStamps(actual.archivedStamp, override.archivedStamp) < 0) return false;
  if (override.categoryStamp && compareLwwStamps(actual.categoryStamp, override.categoryStamp) < 0) return false;
  return true;
}

function pruneConvergedOverrides(store: CrossHostHomeStoreState, serverId: string, projects: readonly HomeProject[]): void {
  if (store.catalogOverrides.size === 0) return;
  for (const proj of projects) {
    for (const design of proj.designs) {
      const key = catalogOverrideKey({
        serverId,
        scopeType: design.catalogScopeType,
        scopeId: design.catalogScopeId,
        designId: design.designId,
        slug: design.slug,
      });
      const existing = store.catalogOverrides.get(key);
      if (existing && entryCoversOverride(design.catalogEntry, existing.entry)) {
        store.catalogOverrides.delete(key);
      }
    }
  }
}

function resolveHostLabel(
  serverId: string,
  hosts: readonly PluginHostSummary[],
  fallback?: string | null,
): string {
  const fromSummary = hosts.find((h) => h.serverId === serverId)?.label?.trim();
  if (fromSummary) return fromSummary;
  const fromBridge = getRegisteredDesignHostLabel(serverId);
  if (fromBridge) return fromBridge;
  return fallback?.trim() || serverId;
}

function resolveTargetServerIds(
  hosts: readonly PluginHostSummary[],
  preferredHostId: string | null,
): { targetIds: string[]; allConnecting: boolean } {
  const registered = new Set(getRegisteredDesignHostIds());
  if (hosts.length === 0) {
    const fallback = preferredHostId && registered.has(preferredHostId) ? [preferredHostId] : [...registered];
    return { targetIds: fallback.sort(), allConnecting: false };
  }

  const onlineKnown = hosts.filter((h) => h.status === "online");
  const allConnecting =
    onlineKnown.length === 0 && hosts.some((h) => h.status === "connecting" || h.status === "idle");

  const targets = new Set<string>();
  for (const host of onlineKnown) {
    if (registered.has(host.serverId)) targets.add(host.serverId);
  }
  if (preferredHostId && registered.has(preferredHostId)) {
    const preferredSummary = hosts.find((h) => h.serverId === preferredHostId);
    if (!preferredSummary || preferredSummary.status === "online") {
      targets.add(preferredHostId);
    }
  }
  return { targetIds: [...targets].sort(), allConnecting };
}

/**
 * Computes the complete active display host set from CURRENT live state (never from a stale batch's
 * captured host list): includes every registered online host PLUS any cached host whose peer status
 * is still online/connecting inside the startup grace window so warm loads never flicker `A+B -> A -> A+B`.
 */
function resolveDisplayServerIds(store: CrossHostHomeStoreState, nowMs: number): string[] {
  const { targetIds } = resolveTargetServerIds(store.latestHosts, store.latestPreferredHostId);
  const included = new Set<string>(targetIds);

  const withinStartupGrace =
    hasPendingDesignRegistrations() ||
    (store.hydratedAtMs > 0 && nowMs - store.hydratedAtMs < STARTUP_CACHE_GRACE_MS);

  if (withinStartupGrace) {
    for (const [serverId, slot] of store.hostSlots.entries()) {
      if (included.has(serverId) || slot.source !== "cache") continue;
      const summary = store.latestHosts.find((h) => h.serverId === serverId);
      // Keep cached host steady while it is online/connecting (or host list hasn't loaded yet),
      // dropping immediately only if explicitly offline/error.
      if (!summary || summary.status === "online" || summary.status === "connecting" || summary.status === "idle") {
        included.add(serverId);
      }
    }
  }

  return [...included].sort();
}

function recomputeAndCommit(
  store: CrossHostHomeStoreState,
  input: {
    source: "cache" | "live";
    error: string | null;
    clearLoading: boolean;
  },
): boolean {
  const nowMs = Date.now();
  const displayIds = resolveDisplayServerIds(store, nowMs);
  const hostInputs: HostHomeInput[] = [];
  const degradedHosts: DegradedHostNotice[] = [];

  for (const serverId of displayIds) {
    const slot = store.hostSlots.get(serverId);
    if (!slot) continue;
    const label = resolveHostLabel(serverId, store.latestHosts, slot.hostLabel);
    const isDegraded = Boolean(slot.error);
    if (slot.error) {
      degradedHosts.push({ serverId, hostLabel: label, error: slot.error });
    }
    if (slot.projects.length > 0 || slot.hasSyncRepos || !slot.error) {
      hostInputs.push({
        serverId,
        hostLabel: label,
        projects: slot.projects,
        hasSyncRepos: slot.hasSyncRepos,
        degraded: isDegraded,
      });
    }
  }

  const unidentifiedFailed = getFailedUnidentifiedInstallationCount();
  if (unidentifiedFailed > 0) {
    degradedHosts.push({
      serverId: "_unidentified",
      hostLabel: unidentifiedFailed === 1 ? "Peer host" : `${unidentifiedFailed} peer hosts`,
      error: "Host identification failed; click Retry to reconnect.",
    });
  }

  const aggregated = aggregateCrossHostHome(hostInputs, {
    preferredHostId: store.latestPreferredHostId,
    degradedHosts,
    catalogOverrides: activeCatalogOverridesMap(store, nowMs),
  });
  // Always capture latest LWW stamp lower bounds even when the visual digest is unchanged.
  recordObservedStamps(store, aggregated);

  const nextDigest = computeHomeSnapshotDigest(aggregated);
  const prev = store.committed;
  const visualChanged = !prev || prev.digest !== nextDigest;
  const loadingChanged = input.clearLoading && store.isInitialLoading;
  const errorChanged = store.lastError !== input.error;

  if (!visualChanged && !loadingChanged && !errorChanged) {
    // Live fetch confirmed the warm cached snapshot verbatim: mark live silently with zero redraw.
    if (prev && prev.source !== input.source) {
      store.committed = { ...prev, source: input.source };
    }
    return false;
  }

  if (visualChanged) {
    store.committed = {
      aggregated,
      digest: nextDigest,
      committedAtMs: nowMs,
      source: input.source,
    };
  } else if (prev && prev.source !== input.source) {
    store.committed = { ...prev, source: input.source };
  }
  if (input.clearLoading) store.isInitialLoading = false;
  store.lastError = input.error;
  emit(store);
  return visualChanged;
}

export function subscribeCrossHostHomeStore(listener: () => void): () => void {
  const store = getStore();
  store.listeners.add(listener);
  return () => {
    store.listeners.delete(listener);
  };
}

export function getCrossHostHomeState(): CrossHostHomeStoreView {
  const store = getStore();
  if (!store.cachedView) {
    store.cachedView = {
      version: store.version,
      committed: store.committed,
      isInitialLoading: store.isInitialLoading,
      isRefreshing: store.isRefreshing,
      error: store.lastError,
    };
  }
  return store.cachedView;
}

export function markHomeDirty(serverId?: string | null): void {
  const store = getStore();
  if (serverId) store.dirtyHosts.add(serverId);
  else store.dirtyAll = true;
}

export function consumeHomeDirty(): boolean {
  const store = getStore();
  const dirty = store.dirtyAll || store.dirtyHosts.size > 0;
  store.dirtyAll = false;
  store.dirtyHosts.clear();
  return dirty;
}

export function canTriggerForegroundRefresh(nowMs = Date.now()): boolean {
  const store = getStore();
  return store.dirtyAll || store.dirtyHosts.size > 0 || nowMs - store.lastForegroundRefreshAt >= FOREGROUND_REFRESH_COOLDOWN_MS;
}

export function noteForegroundRefresh(nowMs = Date.now()): void {
  getStore().lastForegroundRefreshAt = nowMs;
}

/**
 * Fetches `listHome` concurrently across all registered online hosts and commits ONCE only if
 * the canonical structural digest actually changed (zero flicker on unchanged refreshes).
 * Every commit recomputes against live host state & batch generation so slow earlier batches
 * can never overwrite a completed multi-host aggregation.
 */
export async function refreshAllOnlineHosts(options: {
  hosts: readonly PluginHostSummary[];
  preferredHostId: string | null;
  waitForPending?: boolean;
  onlyServerIds?: readonly string[];
  softColdCommitMs?: number;
  retryUnidentified?: boolean;
}): Promise<void> {
  const store = getStore();
  store.latestHosts = options.hosts;
  store.latestPreferredHostId = options.preferredHostId;
  store.batchSeq += 1;
  const myBatchSeq = store.batchSeq;

  if (options.retryUnidentified) {
    retryUnidentifiedInstallations();
  }
  if (options.waitForPending) {
    await waitForPendingRegistrations();
  }

  const { targetIds: allOnlineTargets, allConnecting } = resolveTargetServerIds(
    store.latestHosts,
    store.latestPreferredHostId,
  );

  // During cold startup while all hosts are still connecting, hold the persisted snapshot steady.
  if (allConnecting && store.committed) {
    return;
  }

  // Prune slots and invalidate in-flight requests for hosts explicitly offline or removed from the host directory.
  if (store.latestHosts.length > 0) {
    const knownOnlineOrConnecting = new Set(
      store.latestHosts
        .filter((h) => h.status === "online" || h.status === "connecting" || h.status === "idle")
        .map((h) => h.serverId),
    );
    let pruned = false;
    const candidateIds = new Set([...store.hostSlots.keys(), ...store.hostRequestSeq.keys()]);
    for (const serverId of candidateIds) {
      const summary = store.latestHosts.find((h) => h.serverId === serverId);
      const isOfflineOrRemoved =
        (summary !== undefined && (summary.status === "offline" || summary.status === "error")) ||
        (!knownOnlineOrConnecting.has(serverId) && !hasRegisteredDesignHost(serverId));
      if (isOfflineOrRemoved) {
        if (store.hostSlots.delete(serverId)) pruned = true;
        store.hostRequestSeq.set(serverId, (store.hostRequestSeq.get(serverId) ?? 0) + 1);
      }
    }
    if (pruned) persistLiveSlots(store);
  }

  const fetchIds = options.onlyServerIds
    ? options.onlyServerIds.filter((id) => allOnlineTargets.includes(id))
    : allOnlineTargets;

  if (fetchIds.length === 0) {
    if (allOnlineTargets.length === 0 && !allConnecting) {
      recomputeAndCommit(store, {
        source: "live",
        error: null,
        clearLoading: true,
      });
    }
    return;
  }

  const isColdStart = store.committed === null;

  const batchRun = async () => {
    let succeededCount = 0;
    let softTimer: ReturnType<typeof setTimeout> | null = null;
    let loadingTimer: ReturnType<typeof setTimeout> | null = null;

    const clearTimers = () => {
      if (softTimer !== null) {
        clearTimeout(softTimer);
        softTimer = null;
      }
      if (loadingTimer !== null) {
        clearTimeout(loadingTimer);
        loadingTimer = null;
      }
    };

    // Delay flipping `isInitialLoading` briefly so fast cold loads emit strictly ONE commit (0 spinner flash).
    if (isColdStart && !store.isInitialLoading) {
      loadingTimer = setTimeout(() => {
        loadingTimer = null;
        if (store.committed === null && !store.isInitialLoading && store.batchSeq === myBatchSeq) {
          store.isInitialLoading = true;
          emit(store);
        }
      }, 250);
    }

    // Soft cold-start commit fires ONLY when at least one host SUCCEEDED (never committing an empty failed list).
    if (isColdStart && fetchIds.length > 1) {
      softTimer = setTimeout(() => {
        softTimer = null;
        if (succeededCount > 0 && store.committed === null && store.batchSeq === myBatchSeq) {
          recomputeAndCommit(store, {
            source: "live",
            error: null,
            clearLoading: true,
          });
        }
      }, options.softColdCommitMs ?? SOFT_COLD_COMMIT_MS);
    }

    let firstError: string | null = null;
    let anySlotUpdated = false;

    await Promise.allSettled(
      fetchIds.map(async (serverId) => {
        const seq = (store.hostRequestSeq.get(serverId) ?? 0) + 1;
        store.hostRequestSeq.set(serverId, seq);
        const label = resolveHostLabel(serverId, store.latestHosts);
        try {
          const data = await fetchHomeOnHost(serverId);
          // Reject stale out-of-order responses from slower earlier requests.
          if ((store.hostRequestSeq.get(serverId) ?? 0) !== seq) return;
          store.hostSlots.set(serverId, {
            serverId,
            hostLabel: label,
            projects: data.projects,
            hasSyncRepos: Boolean(data.hasSyncRepos),
            fetchedAtMs: Date.now(),
            source: "live",
            hadSuccessfulFetch: true,
            error: null,
          });
          pruneConvergedOverrides(store, serverId, data.projects);
          store.dirtyHosts.delete(serverId);
          succeededCount += 1;
          anySlotUpdated = true;
        } catch (err) {
          if ((store.hostRequestSeq.get(serverId) ?? 0) !== seq) return;
          const msg = err instanceof Error ? err.message : String(err);
          if (!firstError) firstError = msg;
          const prev = store.hostSlots.get(serverId);
          store.hostSlots.set(serverId, {
            serverId,
            hostLabel: label,
            projects: prev?.projects ?? [],
            hasSyncRepos: prev?.hasSyncRepos ?? false,
            fetchedAtMs: prev?.fetchedAtMs ?? Date.now(),
            source: prev?.source ?? "live",
            hadSuccessfulFetch: prev?.hadSuccessfulFetch ?? false,
            error: msg,
          });
          anySlotUpdated = true;
        }
      }),
    );

    clearTimers();

    // If a newer batch superseded us and none of our host slots were the latest accepted results,
    // skip committing so an old batch can never overwrite a completed multi-host aggregation.
    if (store.batchSeq !== myBatchSeq && !anySlotUpdated) {
      return;
    }

    if (store.batchSeq === myBatchSeq) {
      store.dirtyAll = false;
    }
    persistLiveSlots(store);

    const fatalError = succeededCount === 0 && !store.committed && store.batchSeq === myBatchSeq ? firstError : null;
    recomputeAndCommit(store, {
      source: "live",
      error: fatalError,
      clearLoading: true,
    });
  };

  const pending = batchRun();
  store.inFlightRefresh = pending;
  try {
    await pending;
  } finally {
    if (store.inFlightRefresh === pending) store.inFlightRefresh = null;
  }
}

/**
 * Runs one throttled background `refreshHomeRemote({ force: false })` across online hosts.
 * Re-aggregates silently and produces ZERO store emissions if nothing visible changed.
 */
export async function runSilentBackgroundRemoteRefresh(options: {
  hosts: readonly PluginHostSummary[];
  preferredHostId: string | null;
  forceBypassCooldown?: boolean;
}): Promise<void> {
  const store = getStore();
  const nowMs = Date.now();
  if (!options.forceBypassCooldown && nowMs - store.lastAutoRemoteRefreshAt < AUTO_REMOTE_REFRESH_COOLDOWN_MS) {
    return;
  }
  const { targetIds } = resolveTargetServerIds(options.hosts, options.preferredHostId);
  if (targetIds.length === 0) return;

  store.lastAutoRemoteRefreshAt = nowMs;
  const changedHosts: string[] = [];
  await Promise.allSettled(
    targetIds.map(async (serverId) => {
      try {
        const res = await refreshRemoteOnHost(serverId, { force: false });
        if (res.refreshedRepos.length > 0 || res.syncedCatalogs.length > 0) {
          changedHosts.push(serverId);
        }
      } catch {
        // Silent background refresh never disrupts the UI.
      }
    }),
  );

  if (changedHosts.length > 0) {
    await refreshAllOnlineHosts({
      hosts: options.hosts,
      preferredHostId: options.preferredHostId,
      onlyServerIds: changedHosts,
    });
  }
}

export async function runManualRemoteRefresh(options: {
  hosts: readonly PluginHostSummary[];
  preferredHostId: string | null;
}): Promise<{
  refreshedRepos: string[];
  syncedCatalogs: string[];
  errors: Array<{ repositoryId: string; error: string }>;
}> {
  retryUnidentifiedInstallations();
  const { targetIds } = resolveTargetServerIds(options.hosts, options.preferredHostId);
  const refreshedSet = new Set<string>();
  const syncedSet = new Set<string>();
  const errorMap = new Map<string, string>();

  await Promise.allSettled(
    targetIds.map(async (serverId) => {
      try {
        const res = await refreshRemoteOnHost(serverId, { force: true });
        for (const r of res.refreshedRepos) refreshedSet.add(r);
        for (const c of res.syncedCatalogs) syncedSet.add(c);
        for (const err of res.errors) {
          if (!errorMap.has(err.repositoryId)) errorMap.set(err.repositoryId, err.error);
        }
      } catch (err) {
        const label = resolveHostLabel(serverId, options.hosts);
        errorMap.set(label, err instanceof Error ? err.message : String(err));
      }
    }),
  );

  await refreshAllOnlineHosts({
    hosts: options.hosts,
    preferredHostId: options.preferredHostId,
    waitForPending: false,
  });

  return {
    refreshedRepos: [...refreshedSet].sort(),
    syncedCatalogs: [...syncedSet].sort(),
    errors: [...errorMap.entries()].map(([repositoryId, error]) => ({ repositoryId, error })),
  };
}

/**
 * Routes Pin / Archive / Category mutation strictly to the card's canonical catalog host with live
 * peer-observed LWW lower bounds (read fresh from `latestObservedStamps` so silent peer tombstones
 * can never cause a slow-clock mutation to bounce), immediately folds the authoritative entry, and
 * refreshes the target host cleanly.
 */
export async function mutateHomeDesignStateCrossHost(options: {
  card: AggregatedHomeDesign;
  patch: { pinned?: boolean; archived?: boolean; category?: DesignCategory | null };
  hosts: readonly PluginHostSummary[];
  preferredHostId: string | null;
}): Promise<{ synced: "queued" | "local_only"; policyReason: string | null }> {
  const store = getStore();
  store.latestHosts = options.hosts;
  store.latestPreferredHostId = options.preferredHostId;
  const { card, patch } = options;

  const liveObserved = store.latestObservedStamps.get(card.identityKey);
  const minTs = Math.max(card.observedMaxStampTs, liveObserved?.ts ?? 0);
  const minSeq = Math.max(card.observedMaxStampSeq, liveObserved?.seq ?? 0);
  const targetServerId = card.catalogTargetServerId || card.ownerServerId;

  const result = await updateHomeDesignStateOnHost(targetServerId, {
    scopeType: card.catalogScopeType,
    scopeId: card.catalogScopeId,
    designId: card.designId,
    slug: card.slug,
    ...(minTs > 0 ? { minStampTs: minTs } : {}),
    ...(minSeq > 0 ? { minStampSeq: minSeq } : {}),
    patch,
  });

  const overrideKey = catalogOverrideKey({
    serverId: targetServerId,
    scopeType: card.catalogScopeType,
    scopeId: card.catalogScopeId,
    designId: card.designId,
    slug: card.slug,
  });
  const prevOverride = store.catalogOverrides.get(overrideKey)?.entry;
  store.catalogOverrides.set(overrideKey, {
    entry: mergeCatalogEntries(prevOverride, result.entry),
    setAtMs: Date.now(),
  });

  recomputeAndCommit(store, {
    source: "live",
    error: null,
    clearLoading: true,
  });

  // Re-sync the owning host asynchronously so its cached slot converges with the persisted entry.
  void refreshAllOnlineHosts({
    hosts: options.hosts,
    preferredHostId: options.preferredHostId,
    onlyServerIds: [targetServerId],
  });

  return { synced: result.synced, policyReason: result.policyReason };
}

/**
 * Builds a source-, host-, copy-, and sandbox-aware React Query key for Home covers:
 * - Stable across unchanged refreshes (zero flash);
 * - Strictly separates web vs native, local vs remote, and distinct copies so local scripts or
 *   stale covers never leak across source boundaries.
 */
export function computeHomeCoverQueryKey(
  platform: "web" | "native",
  input: {
    identityKey: string;
    ownerServerId: string;
    source: "local" | "remote";
    copyScope: string;
    coverToken: string;
    staticOnly: boolean;
  },
): readonly [string, string, string, string, string, string, string] {
  return [
    platform === "web" ? "design-canvas:cover" : "design-canvas:cover-image",
    input.identityKey,
    input.ownerServerId,
    input.source,
    input.copyScope,
    input.coverToken,
    input.staticOnly ? "static" : "interactive",
  ] as const;
}

export function clearCrossHostHomeStoreForTests(cacheAdapter?: HomeCacheStorageAdapter): void {
  const store = getStore();
  store.version = 0;
  store.hostSlots.clear();
  store.hostRequestSeq.clear();
  store.catalogOverrides.clear();
  store.latestObservedStamps.clear();
  store.latestHosts = [];
  store.latestPreferredHostId = null;
  store.batchSeq = 0;
  store.committed = null;
  store.isInitialLoading = false;
  store.isRefreshing = false;
  store.lastError = null;
  store.lastAutoRemoteRefreshAt = 0;
  store.lastForegroundRefreshAt = 0;
  store.hydratedAtMs = 0;
  store.dirtyHosts.clear();
  store.dirtyAll = false;
  store.inFlightRefresh = null;
  store.listeners.clear();
  store.hydratedFromCache = true;
  store.cachedView = null;
  if (cacheAdapter) store.cacheAdapter = cacheAdapter;
}
