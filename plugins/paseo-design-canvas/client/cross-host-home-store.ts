import type { PluginHostSummary } from "@getpaseo/plugin/client";
import { compareLwwStamps, mergeCatalogEntries } from "../shared/catalog-lww";
import type { DesignCategory, HomeCatalogEntry } from "../shared/design";
import {
  type AggregatedCrossHostHome,
  type AggregatedHomeDesign,
  aggregateCrossHostHome,
  catalogOverrideKey,
  computeHomeSnapshotDigest,
  type HostHomeInput,
  type HostUnavailableReason,
  type UnavailableHostNotice,
} from "../shared/home-aggregate";
import type { HomeProject } from "../shared/rpc";
import type { CachedHostHome, HomeCache } from "./home-cache";
import {
  fetchHomeOnHost,
  getFailedUnidentifiedInstallationCount,
  getRegisteredDesignHostIds,
  getRegisteredDesignHostLabel,
  refreshRemoteOnHost,
  retryUnidentifiedInstallations,
  updateHomeDesignStateOnHost,
  waitForPendingRegistrations,
} from "./host-bridge";

const FOREGROUND_REFRESH_COOLDOWN_MS = 15_000;
/** A slow computer does not hold back what the others already answered. */
const SLOW_HOST_MS = 1_500;
const SPINNER_DELAY_MS = 250;
/** Reconnecting is routine, for instance each time a phone wakes up, and says nothing about a computer yet. */
const RECONNECT_GRACE_MS = 5_000;
const OVERRIDE_TTL_MS = 120_000;

interface HostSlot extends CachedHostHome {
  /** The computer is connected but did not answer the last time it was asked. */
  failed: boolean;
}

export interface CrossHostHomeStoreView {
  readonly home: AggregatedCrossHostHome | null;
  readonly committedAtMs: number;
  readonly isLoading: boolean;
  readonly error: string | null;
}

interface CatalogOverrideRecord {
  readonly entry: HomeCatalogEntry;
  readonly setAtMs: number;
}

interface CrossHostHomeStoreState {
  view: CrossHostHomeStoreView;
  digest: string | null;
  hostSlots: Map<string, HostSlot>;
  hostRequestSeq: Map<string, number>;
  /** Computers that have never reported their designs here and failed to when asked. */
  silentHosts: Set<string>;
  /** Since when a computer whose cards are shown could not be asked. */
  unreachableSince: Map<string, number>;
  graceTimer: ReturnType<typeof setTimeout> | null;
  catalogOverrides: Map<string, CatalogOverrideRecord>;
  /** Latest LWW `(ts, seq)` lower bounds per `identityKey`, updated even when visual digest stays unchanged. */
  latestObservedStamps: Map<string, { ts: number; seq: number }>;
  latestHosts: readonly PluginHostSummary[];
  latestPreferredHostId: string | null;
  lastForegroundRefreshAt: number;
  dirty: boolean;
  listeners: Set<() => void>;
  cache: HomeCache | null;
}

const STORE_KEY = Symbol.for("paseo-design-canvas.home-store.v2");

const sharedGlobal = globalThis as typeof globalThis & {
  [STORE_KEY]?: CrossHostHomeStoreState;
};

function emptyStore(): CrossHostHomeStoreState {
  return {
    view: { home: null, committedAtMs: 0, isLoading: false, error: null },
    digest: null,
    hostSlots: new Map(),
    hostRequestSeq: new Map(),
    silentHosts: new Set(),
    unreachableSince: new Map(),
    graceTimer: null,
    catalogOverrides: new Map(),
    latestObservedStamps: new Map(),
    latestHosts: [],
    latestPreferredHostId: null,
    lastForegroundRefreshAt: 0,
    dirty: false,
    listeners: new Set(),
    cache: null,
  };
}

function getStore(): CrossHostHomeStoreState {
  sharedGlobal[STORE_KEY] ??= emptyStore();
  return sharedGlobal[STORE_KEY];
}

function setView(store: CrossHostHomeStoreState, patch: Partial<CrossHostHomeStoreView>): void {
  store.view = { ...store.view, ...patch };
  for (const listener of store.listeners) listener();
}

/** Shows what every computer reported last time until they answer again. */
export function loadHomeFromCache(cache: HomeCache): void {
  const store = getStore();
  if (store.cache) return;
  store.cache = cache;
  for (const [serverId, home] of cache.read()) {
    if (!store.hostSlots.has(serverId)) store.hostSlots.set(serverId, { ...home, failed: false });
  }
  if (store.hostSlots.size > 0) commit(store);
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

function hostLabelOf(serverId: string, hosts: readonly PluginHostSummary[], fallback?: string): string {
  const listed = hosts.find((host) => host.serverId === serverId)?.label?.trim();
  return listed || getRegisteredDesignHostLabel(serverId) || fallback || serverId;
}

function reachableServerIds(hosts: readonly PluginHostSummary[], preferredHostId: string | null): string[] {
  const registered = getRegisteredDesignHostIds();
  if (hosts.length > 0) {
    return registered.filter((id) => {
      const status = hosts.find((host) => host.serverId === id)?.status;
      return status === "online" || (status === undefined && id === preferredHostId);
    });
  }
  return preferredHostId && registered.includes(preferredHostId) ? [preferredHostId] : registered;
}

function unavailableReason(
  store: CrossHostHomeStoreState,
  serverId: string,
  slot: HostSlot,
  nowMs: number,
): HostUnavailableReason | "removed" | null {
  // Paseo lists its computers one by one while it starts, so a missing one is not gone right away.
  const isListed = store.latestHosts.length === 0 || store.latestHosts.some((host) => host.serverId === serverId);
  const status = store.latestHosts.find((host) => host.serverId === serverId)?.status;
  if (isListed && status === undefined) return null;
  if (status === "online" && getRegisteredDesignHostIds().includes(serverId)) {
    store.unreachableSince.delete(serverId);
    return slot.failed ? "failed" : null;
  }
  const since = store.unreachableSince.get(serverId) ?? nowMs;
  store.unreachableSince.set(serverId, since);
  const graceLeft = since + RECONNECT_GRACE_MS - nowMs;
  if (graceLeft <= 0) return !isListed ? "removed" : status === "online" ? "failed" : "offline";
  store.graceTimer ??= setTimeout(() => {
    store.graceTimer = null;
    commit(store);
  }, graceLeft);
  return null;
}

/** Rebuilds the list from what each computer reported, and redraws only when something visible changed. */
function commit(store: CrossHostHomeStoreState, error: string | null = null): void {
  const nowMs = Date.now();
  const inputs: HostHomeInput[] = [];
  const unavailableHosts: UnavailableHostNotice[] = [];
  for (const [serverId, slot] of store.hostSlots) {
    const hostLabel = hostLabelOf(serverId, store.latestHosts, slot.hostLabel);
    const unavailable = unavailableReason(store, serverId, slot, nowMs);
    // A computer the user removed from Paseo takes its cards along.
    if (unavailable === "removed") continue;
    if (unavailable) unavailableHosts.push({ serverId, hostLabel, reason: unavailable });
    inputs.push({ serverId, hostLabel, projects: slot.projects, hasSyncRepos: slot.hasSyncRepos, unavailable });
  }
  for (const serverId of store.silentHosts) {
    if (store.latestHosts.some((host) => host.serverId === serverId)) {
      unavailableHosts.push({ serverId, hostLabel: hostLabelOf(serverId, store.latestHosts), reason: "failed" });
    }
  }
  if (getFailedUnidentifiedInstallationCount() > 0) {
    unavailableHosts.push({ serverId: "", hostLabel: null, reason: "failed" });
  }

  const home = aggregateCrossHostHome(inputs, {
    preferredHostId: store.latestPreferredHostId,
    unavailableHosts,
    catalogOverrides: activeCatalogOverridesMap(store, nowMs),
  });
  recordObservedStamps(store, home);

  const digest = computeHomeSnapshotDigest(home);
  if (digest === store.digest && !store.view.isLoading && store.view.error === error) return;
  const changed = digest !== store.digest;
  store.digest = digest;
  setView(store, { ...(changed ? { home, committedAtMs: nowMs } : {}), isLoading: false, error });
}

export function subscribeCrossHostHomeStore(listener: () => void): () => void {
  const { listeners } = getStore();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getCrossHostHomeState(): CrossHostHomeStoreView {
  return getStore().view;
}

/** The card on Home for the design one computer keeps in this folder. */
export function homeDesignAt(serverId: string, storageKey: string, slug: string) {
  return (getStore().view.home?.projects ?? [])
    .flatMap(({ designs }) => designs)
    .find(({ versionSources }) =>
      versionSources.some((at) => at.serverId === serverId && at.design.storageKey === storageKey && at.design.slug === slug),
    );
}

export function markHomeDirty(): void {
  getStore().dirty = true;
}

export function canTriggerForegroundRefresh(nowMs = Date.now()): boolean {
  const store = getStore();
  return store.dirty || nowMs - store.lastForegroundRefreshAt >= FOREGROUND_REFRESH_COOLDOWN_MS;
}

export function noteForegroundRefresh(nowMs = Date.now()): void {
  getStore().lastForegroundRefreshAt = nowMs;
}

async function fetchHost(store: CrossHostHomeStoreState, serverId: string): Promise<string | null> {
  const seq = (store.hostRequestSeq.get(serverId) ?? 0) + 1;
  store.hostRequestSeq.set(serverId, seq);
  // A slower earlier answer never replaces a later one.
  const isLatest = () => store.hostRequestSeq.get(serverId) === seq;
  try {
    const data = await fetchHomeOnHost(serverId);
    if (!isLatest()) return null;
    const home: CachedHostHome = {
      hostLabel: hostLabelOf(serverId, store.latestHosts),
      savedAtMs: Date.now(),
      hasSyncRepos: Boolean(data.hasSyncRepos),
      projects: data.projects,
    };
    store.hostSlots.set(serverId, { ...home, failed: false });
    store.silentHosts.delete(serverId);
    store.cache?.save(serverId, home);
    pruneConvergedOverrides(store, serverId, data.projects);
    return null;
  } catch (failure) {
    const known = store.hostSlots.get(serverId);
    if (isLatest() && known) store.hostSlots.set(serverId, { ...known, failed: true });
    else if (isLatest()) store.silentHosts.add(serverId);
    return failure instanceof Error ? failure.message : String(failure);
  }
}

/**
 * Asks every connected computer for its designs. What is already on screen stays, including the cards of
 * computers that do not answer, and changes at most twice: once for the quick ones, once for the slow ones.
 */
export async function refreshAllOnlineHosts(options: {
  hosts: readonly PluginHostSummary[];
  preferredHostId: string | null;
  waitForPending?: boolean;
  onlyServerIds?: readonly string[];
  slowHostMs?: number;
}): Promise<void> {
  const store = getStore();
  store.latestHosts = options.hosts;
  store.latestPreferredHostId = options.preferredHostId;
  if (store.view.home) commit(store);

  let spinner: ReturnType<typeof setTimeout> | undefined;
  if (!store.view.home && !store.view.isLoading) {
    spinner = setTimeout(() => {
      if (!store.view.home && !store.view.isLoading) setView(store, { isLoading: true });
    }, SPINNER_DELAY_MS);
  }

  if (options.waitForPending) await waitForPendingRegistrations();
  const reachable = reachableServerIds(store.latestHosts, store.latestPreferredHostId);
  const targets = options.onlyServerIds ? reachable.filter((id) => options.onlyServerIds!.includes(id)) : reachable;
  if (targets.length === 0) {
    const connecting = store.latestHosts.some(({ status }) => status === "connecting" || status === "idle");
    // Nothing to ask is only an empty list once no computer can still show up.
    if (reachable.length === 0 && !connecting) {
      clearTimeout(spinner);
      commit(store);
    }
    return;
  }

  store.dirty = false;
  let answered = false;
  const requests = targets.map(async (serverId) => {
    const error = await fetchHost(store, serverId);
    answered ||= error === null;
    return error;
  });
  const slow = setTimeout(() => {
    if (answered) commit(store);
  }, options.slowHostMs ?? SLOW_HOST_MS);
  const errors = await Promise.all(requests);
  clearTimeout(slow);
  clearTimeout(spinner);
  const showsNothing = store.hostSlots.size === 0;
  commit(store, showsNothing ? (errors.find((error) => error !== null) ?? null) : null);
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
  const targetIds = reachableServerIds(options.hosts, options.preferredHostId);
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
        const label = hostLabelOf(serverId, options.hosts);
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

  commit(store);

  // Re-sync the owning host asynchronously so its cached slot converges with the persisted entry.
  void refreshAllOnlineHosts({
    hosts: options.hosts,
    preferredHostId: options.preferredHostId,
    onlyServerIds: [targetServerId],
  });

  return { synced: result.synced, policyReason: result.policyReason };
}

/** Covers are cached by content, so the same picture is not loaded again after a refresh. */
export function computeHomeCoverQueryKey(
  platform: "web" | "native",
  input: { identityKey: string; coverToken: string; staticOnly: boolean },
): readonly string[] {
  return ["design-canvas:cover", platform, input.identityKey, input.coverToken, input.staticOnly ? "static" : "interactive"];
}

export function clearCrossHostHomeStoreForTests(): void {
  clearTimeout(sharedGlobal[STORE_KEY]?.graceTimer ?? undefined);
  sharedGlobal[STORE_KEY] = emptyStore();
}
