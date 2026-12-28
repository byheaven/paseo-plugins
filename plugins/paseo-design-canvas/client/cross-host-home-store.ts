import type { PluginHostSummary } from "@getpaseo/plugin/client";
import { compareLwwStamps, mergeCatalogEntries } from "../shared/catalog-lww";
import type { DesignCategory, HomeCatalogEntry, LwwStamp } from "../shared/design";
import {
  type AggregatedCrossHostHome,
  type AggregatedHomeDesign,
  aggregateCrossHostHome,
  catalogOverrideKey,
  computeHomeSnapshotDigest,
  type HostHomeInput,
  type HostUnavailableReason,
  type PendingCardState,
  type UnavailableHostNotice,
  titleInProject,
} from "../shared/home-aggregate";
import type { HomeProject } from "../shared/rpc";
import type { CachedHostHome, HomeCache } from "./home-cache";
import {
  fetchHomeOnHost,
  getFailedUnidentifiedInstallationCount,
  getRegisteredDesignHostIds,
  getRegisteredDesignHostLabel,
  markSeenOnHost,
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
/** How long an archived design can be brought back from the message about it. */
const UNDO_MS = 7_000;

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

interface StateChange {
  patch: PendingCardState;
}

/** What the message at the bottom of the page says about the latest archived or restored design. */
export interface ArchiveNotice {
  readonly title: string;
  readonly archived: boolean;
  /** Set when it did not work, and why. */
  readonly failure: string | null;
  /** Takes it back, or tries again after a failure. */
  readonly act: () => void;
}

interface CrossHostHomeStoreState {
  view: CrossHostHomeStoreView;
  /** The list as last built, also when nothing visible changed. */
  latest: AggregatedCrossHostHome | null;
  /** Per card, in the order they were asked for. They live here so that leaving the page does not stop them. */
  stateChanges: Map<string, StateChange[]>;
  stateWrites: Map<string, Promise<unknown>>;
  seenHere: Map<string, number>;
  notices: ArchiveNotice[];
  noticeTimer: ReturnType<typeof setTimeout> | null;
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

const STORE_KEY = Symbol.for("paseo-design-canvas.home-store.v3");

const sharedGlobal = globalThis as typeof globalThis & {
  [STORE_KEY]?: CrossHostHomeStoreState;
};

function emptyStore(): CrossHostHomeStoreState {
  return {
    view: { home: null, committedAtMs: 0, isLoading: false, error: null },
    latest: null,
    stateChanges: new Map(),
    stateWrites: new Map(),
    seenHere: new Map(),
    notices: [],
    noticeTimer: null,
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

function notify(store: CrossHostHomeStoreState): void {
  for (const listener of store.listeners) listener();
}

function setView(store: CrossHostHomeStoreState, patch: Partial<CrossHostHomeStoreView>): void {
  store.view = { ...store.view, ...patch };
  notify(store);
}

function pendingStates(store: CrossHostHomeStoreState): Map<string, PendingCardState> {
  return new Map([...store.stateChanges].map(([key, changes]) => [key, Object.assign({}, ...changes.map(({ patch }) => patch))]));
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
    pendingStates: pendingStates(store),
    seenHere: store.seenHere,
  });
  store.latest = home;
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

/** The card on Home for a design as one computer keeps it. */
export function homeDesignAt(
  serverId: string,
  { storageKey, workspaceId }: { storageKey?: string; workspaceId?: string },
  slug: string,
): AggregatedHomeDesign | undefined {
  return (getStore().view.home?.projects ?? [])
    .flatMap(({ designs }) => designs)
    .find(({ versionSources }) =>
      versionSources.some(
        ({ serverId: at, design }) =>
          at === serverId &&
          design.slug === slug &&
          (storageKey ? design.storageKey === storageKey : workspaceId !== undefined && design.workspaceId === workspaceId),
      ),
    );
}

/** Takes the dot off at once, and tells every computer that has the design. */
export function markHomeDesignSeen(card: AggregatedHomeDesign): void {
  const store = getStore();
  store.seenHere.set(card.identityKey, Math.max(Date.now(), card.updatedAt));
  commit(store);
  for (const { serverId, design } of card.versionSources) void markSeenOnHost(serverId, design);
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

type StatePatch = PendingCardState & { category?: DesignCategory | null };

/** The entry a computer has for a card once it has the wanted state, asked for again rather than remembered. */
async function savedEntry(
  store: CrossHostHomeStoreState,
  card: AggregatedHomeDesign,
  serverId: string,
  patch: StatePatch,
): Promise<HomeCatalogEntry | null> {
  if ((await fetchHost(store, serverId)) !== null) return null;
  const design = store.hostSlots
    .get(serverId)
    ?.projects.flatMap(({ designs }) => designs)
    .find(
      (copy) =>
        copy.catalogScopeType === card.catalogScopeType &&
        copy.catalogScopeId === card.catalogScopeId &&
        copy.slug === card.slug &&
        (!card.designId || copy.designId === card.designId),
    );
  const isSaved =
    design &&
    (patch.pinned === undefined || design.pinned === patch.pinned) &&
    (patch.archived === undefined || design.archived === patch.archived) &&
    (patch.category === undefined || design.categoryOverride === patch.category);
  return isSaved ? (design.catalogEntry ?? null) : null;
}

/**
 * Saves a card's state on the computer that keeps it. The stamps other computers reported are passed along, so that
 * a slow clock cannot make the change lose against an older one.
 */
async function writeState(
  store: CrossHostHomeStoreState,
  card: AggregatedHomeDesign,
  patch: StatePatch,
): Promise<{ entry: HomeCatalogEntry; synced: "queued" | "local_only"; policyReason: string | null }> {
  const observed = store.latestObservedStamps.get(card.identityKey);
  const minTs = Math.max(card.observedMaxStampTs, observed?.ts ?? 0);
  const minSeq = Math.max(card.observedMaxStampSeq, observed?.seq ?? 0);
  const targetServerId = card.catalogTargetServerId || card.ownerServerId;

  const result = await updateHomeDesignStateOnHost(targetServerId, {
    scopeType: card.catalogScopeType,
    scopeId: card.catalogScopeId,
    designId: card.designId,
    slug: card.slug,
    ...(minTs > 0 ? { minStampTs: minTs } : {}),
    ...(minSeq > 0 ? { minStampSeq: minSeq } : {}),
    patch,
  }).catch(async (error: unknown) => {
    // No answer does not mean that it was not saved.
    const entry = await savedEntry(store, card, targetServerId, patch);
    if (!entry) throw error;
    return { entry, synced: "local_only" as const, policyReason: null };
  });

  const overrideKey = catalogOverrideKey({
    serverId: targetServerId,
    scopeType: card.catalogScopeType,
    scopeId: card.catalogScopeId,
    designId: card.designId,
    slug: card.slug,
  });
  store.catalogOverrides.set(overrideKey, {
    entry: mergeCatalogEntries(store.catalogOverrides.get(overrideKey)?.entry, result.entry),
    setAtMs: Date.now(),
  });
  return result;
}

/**
 * Pins or archives a card. It shows at once, changes of one card are saved in the order they were made, and one that
 * could not be saved is taken back.
 */
export function mutateHomeDesignStateCrossHost(options: {
  card: AggregatedHomeDesign;
  patch: StatePatch;
  hosts?: readonly PluginHostSummary[];
  preferredHostId?: string | null;
  /** Leaves the card alone when it changed again after this one, for instance on another device. */
  onlyAfter?: Promise<LwwStamp | undefined>;
}): Promise<{ entry: HomeCatalogEntry | null; synced: "queued" | "local_only"; policyReason: string | null }> {
  const store = getStore();
  if (options.hosts) store.latestHosts = options.hosts;
  if (options.preferredHostId !== undefined) store.latestPreferredHostId = options.preferredHostId;
  const { card, patch, onlyAfter } = options;
  const { identityKey } = card;

  const change: StateChange = { patch: { pinned: patch.pinned, archived: patch.archived } };
  for (const key of ["pinned", "archived"] as const) if (change.patch[key] === undefined) delete change.patch[key];
  store.stateChanges.set(identityKey, [...(store.stateChanges.get(identityKey) ?? []), change]);
  commit(store);

  const before = store.stateWrites.get(identityKey) ?? Promise.resolve();
  const write = before.then(async () => {
    try {
      const wanted = await onlyAfter;
      const now = store.latest?.projects.flatMap(({ designs }) => designs).find((other) => other.identityKey === identityKey);
      if (wanted && compareLwwStamps(now?.catalogEntry?.archivedStamp, wanted) > 0) {
        return { entry: null, synced: "local_only" as const, policyReason: null };
      }
      return await writeState(store, card, patch);
    } finally {
      const left = (store.stateChanges.get(identityKey) ?? []).filter((other) => other !== change);
      if (left.length > 0) store.stateChanges.set(identityKey, left);
      else store.stateChanges.delete(identityKey);
      commit(store);
    }
  });
  const settled = write.then(
    () => {
      // Brings what is shown in line with what that computer now has.
      void refreshAllOnlineHosts({
        hosts: store.latestHosts,
        preferredHostId: store.latestPreferredHostId,
        onlyServerIds: [card.catalogTargetServerId || card.ownerServerId],
      });
    },
    () => {},
  );
  store.stateWrites.set(identityKey, settled);
  void settled.then(() => {
    if (store.stateWrites.get(identityKey) === settled) store.stateWrites.delete(identityKey);
  });
  return write;
}

function setNotices(store: CrossHostHomeStoreState, notices: ArchiveNotice[]): void {
  if (store.noticeTimer) clearTimeout(store.noticeTimer);
  store.noticeTimer = null;
  store.notices = notices;
  if (notices.length > 0) {
    store.noticeTimer = setTimeout(() => setNotices(store, []), UNDO_MS);
  }
  notify(store);
}

/** The latest archived design, which can still be brought back; the ones before it follow once it was. */
export function getArchiveNotice(): ArchiveNotice | null {
  return getStore().notices.at(-1) ?? null;
}

/** Archives a design, or puts it back, from its card or from its canvas. */
export function archiveHomeDesign(card: AggregatedHomeDesign, archived: boolean): void {
  const store = getStore();
  const title = titleInProject(card.title, card.projectLabel);
  const write = mutateHomeDesignStateCrossHost({ card, patch: { archived } });
  const saved = write.then(
    ({ entry }) => entry?.archivedStamp,
    () => undefined,
  );
  const notice: ArchiveNotice = {
    title,
    archived,
    failure: null,
    act() {
      setNotices(store, store.notices.filter((other) => other !== notice));
      mutateHomeDesignStateCrossHost({ card, patch: { archived: !archived }, onlyAfter: saved }).catch(
        (error: unknown) => failed(!archived, error),
      );
    },
  };
  const failed = (wanted: boolean, error: unknown) => {
    const failure: ArchiveNotice = {
      title,
      archived: wanted,
      failure: error instanceof Error ? error.message : String(error),
      act() {
        setNotices(store, store.notices.filter((other) => other !== failure));
        archiveHomeDesign(card, wanted);
      },
    };
    setNotices(store, [...store.notices.filter((other) => other !== notice), failure]);
  };
  setNotices(store, [...store.notices.filter(({ failure }) => failure === null), notice]);
  write.catch((error: unknown) => failed(archived, error));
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
  clearTimeout(sharedGlobal[STORE_KEY]?.noticeTimer ?? undefined);
  sharedGlobal[STORE_KEY] = emptyStore();
}
