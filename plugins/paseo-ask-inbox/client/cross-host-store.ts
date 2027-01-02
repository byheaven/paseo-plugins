import type { PluginHostSummary } from "@getpaseo/plugin/client";
import {
  INBOX_CACHE_TTL_MS,
  LIVE_SETTLEMENT_GRACE_MS,
  agentDismissalKey,
  deviceInboxCacheSchema,
  extractFingerprintServerId,
  filterSnapshotItemsForLocalState,
  isCachedHostRecordFresh,
  isQuestionInboxItemKind,
  pruneDeviceInboxCache,
  type CachedHostInboxRecord,
  type DeviceInboxCache,
  type PendingReportReadOp,
} from "../shared/inbox-cache";
import { pickPrimary, type BotSource } from "../shared/bot-identity";
import {
  shortHostLabel,
  sortInboxItems,
  type HostInboxSnapshot,
} from "../shared/inbox-snapshot";
import { isRateLimitErrorItem } from "../shared/recovery-contract";
import type {
  HostIssue,
  InboxItem,
  PrimaryReturnTarget,
  ReportInboxItem,
  SyncingHostNotice,
} from "../shared/types";
import type { HostWorkspaceActivity, WorkspaceActivityByHost } from "../shared/workspace-sidebar-groups";

export const HOST_SYNC_SOFT_TIMEOUT_MS = 5_000;

export type HostSyncSource = "subscription" | "rpc" | "fallback" | "cache";
export type HostSnapshotFreshness = "none" | "cached" | "live";

interface SnapshotPosition {
  readonly source: "subscription" | "rpc";
  readonly instanceId?: string;
  readonly revision: number;
  readonly generatedAtMs: number;
  readonly retired: Set<string>;
}

export interface HostInboxSlot {
  readonly serverId: string;
  readonly phase: "cached" | "syncing" | "ready" | "timeout" | "failed";
  readonly source: HostSyncSource;
  readonly snapshot: HostInboxSnapshot | null;
  readonly snapshotFreshness?: HostSnapshotFreshness;
  readonly initialCache?: boolean;
  readonly cachedAtMs?: number;
  readonly startedAtMs: number;
  readonly updatedAtMs: number;
  readonly error?: string;
}

export interface DerivedHostState {
  readonly serverId: string;
  readonly label: string;
  readonly status: PluginHostSummary["status"];
  readonly phase: HostInboxSlot["phase"] | "idle";
  readonly snapshotFreshness: HostSnapshotFreshness;
  readonly cachedAtMs: number;
  readonly isCachedDisplay: boolean;
  readonly canMutate: boolean;
  readonly displayPriority: boolean;
}

export interface DerivedCrossHostInbox {
  readonly workspaceActivityByHost: WorkspaceActivityByHost;
  readonly rateLimitedAgentKeys: ReadonlySet<string>;
  readonly pendingAnnotationAgentKeys: ReadonlySet<string>;
  readonly items: InboxItem[];
  readonly primaryReturnTarget: PrimaryReturnTarget | null;
  readonly onlineHostLabels: Array<{ serverId: string; label: string }>;
  readonly syncingHostLabels: string[];
  readonly syncingHosts: SyncingHostNotice[];
  readonly hostIssues: HostIssue[];
  readonly hostStates: ReadonlyMap<string, DerivedHostState>;
  readonly hasReadyOnlineHost: boolean;
  readonly hasHydratedCache: boolean;
  readonly hasConnectingHosts: boolean;
  readonly isLoading: boolean;
  readonly isFetching: boolean;
  readonly canRefreshOnlineHosts: boolean;
}

export interface WebInboxCacheStorageAdapter {
  readonly isWeb: () => boolean;
  readonly readRaw: () => string | null;
  readonly writeRaw: (raw: string) => void;
  readonly registerLifecycle: (handlers: {
    onFlush: () => void;
    onStorageChange: (raw: string | null) => void;
  }) => () => void;
}

interface CrossHostStoreState {
  version: number;
  cacheDirtyVersion: number;
  slots: Map<string, HostInboxSlot>;
  remotePositions: Map<string, SnapshotPosition>;
  authoritativeLiveFingerprints: Map<string, Set<string>>;
  hostSummaries: Map<string, PluginHostSummary>;
  // Older bundles can still be mounted against this shared store during a host update.
  connectingSinceMs: Map<string, number>;
  connectingTimedOut: Set<string>;
  settledAt: Map<string, number>;
  settledRevisions: Map<string, number>;
  failedDeliveryRevisions: Map<string, number>;
  dismissedAgents: Map<string, number>;
  pendingReadOps: Map<string, PendingReportReadOp>;
  pendingReadTombstones: Map<string, number>;
  subscriptionUnsupported: Set<string>;
  subscriptionActive: Set<string>;
  listeners: Set<(flushNow: boolean) => void>;
  webHydrated: boolean;
  webWriteTimer: ReturnType<typeof setTimeout> | null;
  graceExpiryTimer: ReturnType<typeof setTimeout> | null;
  webLifecycleRefs: number;
  webLifecycleCleanup: (() => void) | null;
  now: () => number;
  webAdapter: WebInboxCacheStorageAdapter | null;
}

const STORE_KEY = Symbol.for("paseo-ask-inbox.cross-host-store.v1");
const WEB_CACHE_WRITE_DEBOUNCE_MS = 180;

const sharedGlobal = globalThis as typeof globalThis & {
  [STORE_KEY]?: Partial<CrossHostStoreState>;
};

function createInitialState(): CrossHostStoreState {
  return {
    version: 0,
    cacheDirtyVersion: 0,
    slots: new Map<string, HostInboxSlot>(),
    remotePositions: new Map(),
    authoritativeLiveFingerprints: new Map<string, Set<string>>(),
    hostSummaries: new Map<string, PluginHostSummary>(),
    connectingSinceMs: new Map<string, number>(),
    connectingTimedOut: new Set<string>(),
    settledAt: new Map<string, number>(),
    settledRevisions: new Map<string, number>(),
    failedDeliveryRevisions: new Map<string, number>(),
    dismissedAgents: new Map<string, number>(),
    pendingReadOps: new Map<string, PendingReportReadOp>(),
    pendingReadTombstones: new Map<string, number>(),
    subscriptionUnsupported: new Set<string>(),
    subscriptionActive: new Set<string>(),
    listeners: new Set<() => void>(),
    webHydrated: false,
    webWriteTimer: null,
    graceExpiryTimer: null,
    webLifecycleRefs: 0,
    webLifecycleCleanup: null,
    now: Date.now,
    webAdapter: null,
  };
}

function getStore(): CrossHostStoreState {
  if (!sharedGlobal[STORE_KEY]) {
    sharedGlobal[STORE_KEY] = createInitialState();
  }
  const raw = sharedGlobal[STORE_KEY]!;
  // Backfill newer fields seamlessly if an older host bundle initialized STORE_KEY first.
  if (typeof raw.version !== "number") raw.version = 0;
  if (typeof raw.cacheDirtyVersion !== "number") raw.cacheDirtyVersion = 0;
  if (!raw.slots) raw.slots = new Map<string, HostInboxSlot>();
  if (!raw.remotePositions) raw.remotePositions = new Map();
  if (!raw.authoritativeLiveFingerprints) {
    raw.authoritativeLiveFingerprints = new Map<string, Set<string>>();
  }
  if (!raw.hostSummaries) raw.hostSummaries = new Map<string, PluginHostSummary>();
  if (!raw.connectingSinceMs) raw.connectingSinceMs = new Map<string, number>();
  if (!raw.connectingTimedOut) raw.connectingTimedOut = new Set<string>();
  if (!raw.settledAt) raw.settledAt = new Map<string, number>();
  if (!raw.settledRevisions) raw.settledRevisions = new Map<string, number>();
  if (!raw.failedDeliveryRevisions) raw.failedDeliveryRevisions = new Map<string, number>();
  if (!raw.dismissedAgents) raw.dismissedAgents = new Map<string, number>();
  if (!raw.pendingReadOps) raw.pendingReadOps = new Map<string, PendingReportReadOp>();
  if (!raw.pendingReadTombstones) raw.pendingReadTombstones = new Map<string, number>();
  if (!raw.subscriptionUnsupported) raw.subscriptionUnsupported = new Set<string>();
  if (!raw.subscriptionActive) raw.subscriptionActive = new Set<string>();
  if (!raw.listeners) raw.listeners = new Set<() => void>();
  if (typeof raw.webHydrated !== "boolean") raw.webHydrated = false;
  if (raw.webWriteTimer === undefined) raw.webWriteTimer = null;
  if (raw.graceExpiryTimer === undefined) raw.graceExpiryTimer = null;
  if (typeof raw.webLifecycleRefs !== "number") raw.webLifecycleRefs = 0;
  if (raw.webLifecycleCleanup === undefined) raw.webLifecycleCleanup = null;
  if (typeof raw.now !== "function") raw.now = Date.now;
  if (raw.webAdapter === undefined) raw.webAdapter = null;

  const store = raw as CrossHostStoreState;
  if (!store.webHydrated && store.webAdapter?.isWeb()) {
    store.webHydrated = true;
    hydrateFromWebRaw(store, store.webAdapter.readRaw());
  }
  return store;
}

function emit(store: CrossHostStoreState, markCacheDirty = false, flushNow = false): void {
  store.version += 1;
  if (markCacheDirty) {
    store.cacheDirtyVersion += 1;
  }
  for (const listener of store.listeners) {
    listener(flushNow);
  }
}

function slotFreshness(slot: HostInboxSlot | undefined): HostSnapshotFreshness {
  if (!slot || !slot.snapshot) return "none";
  if (slot.snapshotFreshness) return slot.snapshotFreshness;
  return slot.phase === "ready" ? "live" : "cached";
}

function buildDeviceInboxCache(store: CrossHostStoreState): DeviceInboxCache {
  const nowMs = store.now();
  const hosts: Record<string, CachedHostInboxRecord> = {};
  for (const [serverId, slot] of store.slots.entries()) {
    if (!slot.snapshot) continue;
    const freshness = slotFreshness(slot);
    const savedAtMs =
      freshness === "live"
        ? Math.max(slot.updatedAtMs, slot.cachedAtMs ?? 0, slot.snapshot.generatedAtMs)
        : (slot.cachedAtMs ?? slot.updatedAtMs);
    if (!Number.isFinite(savedAtMs) || savedAtMs <= 0) continue;
    hosts[serverId] = {
      snapshot: slot.snapshot,
      savedAtMs,
    };
  }
  return pruneDeviceInboxCache(
    {
      hosts,
      settledAt: Object.fromEntries(store.settledAt.entries()),
      dismissedAgents: Object.fromEntries(store.dismissedAgents.entries()),
      pendingReads: {},
      pendingReadOps: Object.fromEntries(store.pendingReadOps.entries()),
      pendingReadTombstones: Object.fromEntries(store.pendingReadTombstones.entries()),
    },
    nowMs,
  );
}

function flushWebCacheNow(store: CrossHostStoreState): void {
  if (store.webWriteTimer !== null) {
    clearTimeout(store.webWriteTimer);
    store.webWriteTimer = null;
  }
  if (!store.webAdapter?.isWeb()) return;
  try {
    store.webAdapter.writeRaw(JSON.stringify(buildDeviceInboxCache(store)));
  } catch {
  }
}

function scheduleLocalCachePersistence(store: CrossHostStoreState, immediate: boolean): void {
  if (!store.webAdapter?.isWeb()) return;
  if (immediate) {
    flushWebCacheNow(store);
    return;
  }
  if (store.webWriteTimer !== null) {
    clearTimeout(store.webWriteTimer);
  }
  store.webWriteTimer = setTimeout(() => {
    store.webWriteTimer = null;
    flushWebCacheNow(store);
  }, WEB_CACHE_WRITE_DEBOUNCE_MS);
}

function parseDeviceInboxCacheRaw(raw: string | null): DeviceInboxCache | null {
  if (!raw) return null;
  try {
    const parsedJson = JSON.parse(raw) as unknown;
    const parsed = deviceInboxCacheSchema.safeParse(parsedJson);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function applyDeviceCacheMerge(store: CrossHostStoreState, cache: DeviceInboxCache): boolean {
  const nowMs = store.now();
  const pruned = pruneDeviceInboxCache(cache, nowMs);
  let changed = false;

  for (const [fp, ts] of Object.entries(pruned.settledAt)) {
    const prev = store.settledAt.get(fp) ?? 0;
    if (ts > prev) {
      store.settledAt.set(fp, ts);
      changed = true;
    }
  }

  for (const [agentKey, ts] of Object.entries(pruned.dismissedAgents)) {
    const prev = store.dismissedAgents.get(agentKey) ?? 0;
    if (ts > prev) {
      store.dismissedAgents.set(agentKey, ts);
      changed = true;
    }
  }

  for (const [fp, ts] of Object.entries(pruned.pendingReadTombstones)) {
    const prev = store.pendingReadTombstones.get(fp) ?? 0;
    if (ts > prev) {
      store.pendingReadTombstones.set(fp, ts);
      changed = true;
    }
  }

  for (const [fp, op] of Array.from(store.pendingReadOps.entries())) {
    const tombstone = store.pendingReadTombstones.get(fp) ?? 0;
    if (op.updatedAt <= tombstone) {
      store.pendingReadOps.delete(fp);
      changed = true;
    }
  }

  for (const [fp, op] of Object.entries(pruned.pendingReadOps)) {
    const tombstone = store.pendingReadTombstones.get(fp) ?? 0;
    if (op.updatedAt <= tombstone) continue;
    const existing = store.pendingReadOps.get(fp);
    if (!existing || op.updatedAt > existing.updatedAt) {
      store.pendingReadOps.set(fp, op);
      changed = true;
    }
  }

  // Strip newly merged tombstones from any existing cached slots.
  for (const [serverId, slot] of store.slots.entries()) {
    if (!slot.snapshot || slotFreshness(slot) === "live") continue;
    const filtered = filterSnapshotItemsForLocalState({
      snapshot: slot.snapshot,
      isLiveSnapshot: false,
      settledAt: store.settledAt,
      dismissedAgents: store.dismissedAgents,
      pendingReadOps: store.pendingReadOps,
      nowMs,
    });
    if (filtered !== slot.snapshot) {
      store.slots.set(serverId, { ...slot, snapshot: filtered });
      changed = true;
    }
  }

  for (const [serverId, record] of Object.entries(pruned.hosts)) {
    if (!isCachedHostRecordFresh(record, nowMs)) continue;
    const existing = store.slots.get(serverId);
    // Authoritative live data for this host always wins over local cache hydration.
    if (existing && slotFreshness(existing) === "live") continue;
    const existingCachedAt = existing?.cachedAtMs ?? 0;
    if (
      existing?.snapshot &&
      existingCachedAt >= record.savedAtMs &&
      existing.snapshot.generatedAtMs >= record.snapshot.generatedAtMs
    ) {
      continue;
    }

    const filteredSnapshot = filterSnapshotItemsForLocalState({
      snapshot: record.snapshot,
      isLiveSnapshot: false,
      settledAt: store.settledAt,
      dismissedAgents: store.dismissedAgents,
      pendingReadOps: store.pendingReadOps,
      nowMs,
    });

    store.slots.set(serverId, {
      serverId,
      phase:
        existing &&
        (existing.phase === "syncing" ||
          existing.phase === "timeout" ||
          existing.phase === "failed")
          ? existing.phase
          : "cached",
      source: existing?.source ?? "cache",
      snapshot: filteredSnapshot,
      snapshotFreshness: "cached",
      initialCache: existing?.initialCache ?? !existing?.snapshot,
      cachedAtMs: record.savedAtMs,
      startedAtMs: existing?.startedAtMs ?? record.savedAtMs,
      updatedAtMs: existing?.updatedAtMs ?? record.savedAtMs,
      ...(existing?.error ? { error: existing.error } : {}),
    });
    changed = true;
  }

  return changed;
}

function hydrateFromWebRaw(store: CrossHostStoreState, raw: string | null): boolean {
  const cache = parseDeviceInboxCacheRaw(raw);
  if (!cache) return false;
  return applyDeviceCacheMerge(store, cache);
}

export function subscribeCrossHostStore(listener: (flushNow: boolean) => void): () => void {
  const store = getStore();
  store.listeners.add(listener);
  return () => {
    store.listeners.delete(listener);
  };
}

export function getCrossHostStoreVersion(): number {
  return getStore().version;
}

export function getSnapshotCacheDirtyVersion(): number {
  return getStore().cacheDirtyVersion;
}

export function exportDeviceInboxCache(): DeviceInboxCache {
  return buildDeviceInboxCache(getStore());
}

export function hydrateDeviceInboxCache(cache: DeviceInboxCache): void {
  const store = getStore();
  if (applyDeviceCacheMerge(store, cache)) {
    emit(store, false);
  }
}

export function flushInboxSnapshotCache(): void {
  flushWebCacheNow(getStore());
}

export function attachWebInboxCacheLifecycle(adapter: WebInboxCacheStorageAdapter): () => void {
  const store = getStore();
  store.webAdapter = adapter;
  if (!store.webHydrated && adapter.isWeb()) {
    store.webHydrated = true;
    if (hydrateFromWebRaw(store, adapter.readRaw())) {
      emit(store, false);
    }
  }
  store.webLifecycleRefs += 1;
  if (store.webLifecycleRefs === 1 && adapter.isWeb()) {
    store.webLifecycleCleanup = adapter.registerLifecycle({
      onFlush: () => flushInboxSnapshotCache(),
      onStorageChange: (raw) => {
        if (hydrateFromWebRaw(store, raw)) {
          emit(store, false);
        }
      },
    });
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    store.webLifecycleRefs = Math.max(0, store.webLifecycleRefs - 1);
    if (store.webLifecycleRefs === 0) {
      flushInboxSnapshotCache();
      store.webLifecycleCleanup?.();
      store.webLifecycleCleanup = null;
    }
  };
}

export function getHostInboxSlot(serverId: string): HostInboxSlot | undefined {
  return getStore().slots.get(serverId);
}

export function getAllHostInboxSlots(): ReadonlyMap<string, HostInboxSlot> {
  return getStore().slots;
}

export function syncKnownHostSummaries(hosts: readonly PluginHostSummary[]): void {
  const store = getStore();
  store.hostSummaries.clear();
  let changed = false;
  for (const host of hosts) {
    store.hostSummaries.set(host.serverId, host);
    if (host.status === "online") continue;
    const slot = store.slots.get(host.serverId);
    if (!slot || slot.phase === "cached") continue;
    // Transport recovery alone cannot certify the pre-disconnect inbox.
    if (slot.snapshot) {
      store.slots.set(host.serverId, { ...slot, phase: "cached", snapshotFreshness: "cached", initialCache: false });
    } else {
      store.slots.delete(host.serverId);
    }
    changed = true;
  }
  if (changed) {
    scheduleGraceExpiryWakeup(store, store.now());
    emit(store);
  }
}

export function getKnownHostSummary(serverId: string): PluginHostSummary | undefined {
  return getStore().hostSummaries.get(serverId);
}

export function getKnownHostDisplayLabel(serverId: string, fallbackLabel: string): string {
  const slot = getStore().slots.get(serverId);
  const fromSnapshot = slot?.snapshot?.hostLabel?.trim();
  if (fromSnapshot) return fromSnapshot;
  const host = getStore().hostSummaries.get(serverId);
  return shortHostLabel(host?.label || fallbackLabel || serverId);
}

export function getSettledAtMap(): ReadonlyMap<string, number> {
  return getStore().settledAt;
}

export function getDismissedAgentsMap(): ReadonlyMap<string, number> {
  return getStore().dismissedAgents;
}

export function getPendingReadOpsMap(): ReadonlyMap<string, PendingReportReadOp> {
  return getStore().pendingReadOps;
}

export function getLatestFailedDeliveryRevision(fingerprint: string): number {
  return getStore().failedDeliveryRevisions.get(fingerprint) ?? 0;
}

export function recordSettledInboxItem(
  serverId: string,
  fingerprint: string,
  nowMs?: number,
  deliveryRevision?: number,
): void {
  const store = getStore();
  // Never let a late ACK re-suppress an item whose newer failure snapshot already arrived.
  if (
    deliveryRevision !== undefined &&
    deliveryRevision > 0 &&
    (store.failedDeliveryRevisions.get(fingerprint) ?? 0) > deliveryRevision
  ) {
    return;
  }
  const ts = nowMs ?? store.now();
  const prev = store.settledAt.get(fingerprint) ?? 0;
  let changed = false;
  if (ts > prev) {
    store.settledAt.set(fingerprint, ts);
    changed = true;
  }
  if (deliveryRevision !== undefined && deliveryRevision > (store.settledRevisions.get(fingerprint) ?? 0)) {
    store.settledRevisions.set(fingerprint, deliveryRevision);
  }

  const slot = store.slots.get(serverId);
  if (slot?.snapshot) {
    const nextItems = slot.snapshot.items.filter((item) => item.fingerprint !== fingerprint);
    if (nextItems.length !== slot.snapshot.items.length) {
      store.slots.set(serverId, {
        ...slot,
        snapshot: {
          ...slot.snapshot,
          items: nextItems,
        },
      });
      changed = true;
    }
  }

  if (changed) {
    emit(store, true);
    scheduleLocalCachePersistence(store, true);
  }
}

/**
 * Persists a self-contained offline report read operation until the owning host explicitly
 * confirms it (or the user cancels it by marking unread). Never tied to cached snapshots.
 */
export function recordPendingReportRead(item: ReportInboxItem, readAtMs?: number): void {
  const store = getStore();
  const nowMs = store.now();
  const prevOp = store.pendingReadOps.get(item.fingerprint);
  const prevTombstone = store.pendingReadTombstones.get(item.fingerprint) ?? 0;
  const updatedAt = Math.max(nowMs, prevTombstone + 1, (prevOp?.updatedAt ?? 0) + 1);
  const op: PendingReportReadOp = {
    fingerprint: item.fingerprint,
    serverId: item.serverId,
    hostLabel: item.hostLabel,
    agentId: item.agentId,
    workspaceId: item.workspaceId,
    provider: item.provider,
    agentTitle: item.agentTitle,
    projectKey: item.projectKey,
    projectLabel: item.projectLabel,
    scheduleId: item.scheduleId,
    isBot: item.isBot,
    askedAt: item.askedAt,
    lastReplyAtIso: item.lastReplyAtIso,
    summary: item.summary.slice(0, 400),
    replyText: item.replyText.slice(0, 16_000),
    ...(item.cursor ? { cursor: item.cursor } : {}),
    readAtMs: readAtMs ?? prevOp?.readAtMs ?? nowMs,
    updatedAt,
  };
  store.pendingReadOps.set(item.fingerprint, op);
  recordSettledInboxItem(item.serverId, item.fingerprint, nowMs);
}

/** Consumes a pending report read after explicit host confirmation or explicit unread cancellation. */
export function clearPendingReportRead(fingerprint: string, resolvedAtMs?: number): void {
  const store = getStore();
  const existing = store.pendingReadOps.get(fingerprint);
  const nowMs = resolvedAtMs ?? store.now();
  const prevTombstone = store.pendingReadTombstones.get(fingerprint) ?? 0;
  const nextTombstone = Math.max(nowMs, prevTombstone, existing ? existing.updatedAt + 1 : 0);
  const deleted = store.pendingReadOps.delete(fingerprint);
  const tombstoneAdvanced = nextTombstone > prevTombstone;
  if (tombstoneAdvanced) {
    store.pendingReadTombstones.set(fingerprint, nextTombstone);
  }
  if (!deleted && !tombstoneAdvanced) return;
  emit(store, true);
  scheduleLocalCachePersistence(store, true);
}

/** Self-contained pending report reads whose owning host is currently online. */
export function getPendingReportReadOps(): PendingReportReadOp[] {
  const store = getStore();
  if (store.pendingReadOps.size === 0) return [];
  const pending: PendingReportReadOp[] = [];
  for (const op of store.pendingReadOps.values()) {
    const summary = store.hostSummaries.get(op.serverId);
    if (summary && summary.status !== "online") continue;
    pending.push(op);
  }
  return pending;
}

export function recordDismissedAgentQuestions(
  serverId: string,
  agentId: string,
  untilMs: number,
  nowMs?: number,
): void {
  const store = getStore();
  const ts = Math.max(untilMs, nowMs ?? store.now());
  const key = agentDismissalKey(serverId, agentId);
  const prev = store.dismissedAgents.get(key) ?? 0;
  let changed = false;
  if (ts > prev) {
    store.dismissedAgents.set(key, ts);
    changed = true;
  }

  const slot = store.slots.get(serverId);
  if (slot?.snapshot) {
    const nextItems = slot.snapshot.items.filter(
      (item) =>
        !(
          item.agentId === agentId &&
          item.kind === "text-question" &&
          item.deliveryStatus !== "uncertain" &&
          item.askedAt <= ts
        ),
    );
    if (nextItems.length !== slot.snapshot.items.length) {
      store.slots.set(serverId, {
        ...slot,
        snapshot: {
          ...slot.snapshot,
          items: nextItems,
        },
      });
      changed = true;
    }
  }

  if (changed) {
    emit(store, true);
    scheduleLocalCachePersistence(store, true);
  }
}

export function clearSettledInboxItems(params: {
  readonly serverId: string;
  readonly fingerprintPrefixes: readonly string[];
  readonly clearAgentDismissalForAgentId?: string;
}): void {
  const store = getStore();
  let changed = false;
  for (const fp of Array.from(store.settledAt.keys())) {
    if (params.fingerprintPrefixes.some((prefix) => fp.startsWith(prefix))) {
      store.settledAt.delete(fp);
      changed = true;
    }
  }
  const nowMs = store.now();
  for (const [fp, op] of Array.from(store.pendingReadOps.entries())) {
    if (params.fingerprintPrefixes.some((prefix) => fp.startsWith(prefix))) {
      store.pendingReadOps.delete(fp);
      const prevTombstone = store.pendingReadTombstones.get(fp) ?? 0;
      store.pendingReadTombstones.set(fp, Math.max(nowMs, op.updatedAt + 1, prevTombstone));
      changed = true;
    }
  }
  if (params.clearAgentDismissalForAgentId) {
    if (
      store.dismissedAgents.delete(
        agentDismissalKey(params.serverId, params.clearAgentDismissalForAgentId),
      )
    ) {
      changed = true;
    }
  }
  if (changed) {
    emit(store, true);
    scheduleLocalCachePersistence(store, true);
  }
}

export function isHostSubscriptionUnsupported(serverId: string): boolean {
  return getStore().subscriptionUnsupported.has(serverId);
}

export function isHostSubscriptionActive(serverId: string): boolean {
  return getStore().subscriptionActive.has(serverId);
}

export function markHostSubscriptionActive(serverId: string, active: boolean): void {
  const store = getStore();
  const changed = active
    ? !store.subscriptionActive.has(serverId)
    : store.subscriptionActive.has(serverId);
  if (active) {
    store.subscriptionActive.add(serverId);
    store.subscriptionUnsupported.delete(serverId);
  } else {
    store.subscriptionActive.delete(serverId);
  }
  if (changed) {
    scheduleGraceExpiryWakeup(store, store.now());
    emit(store);
  }
}

export function markHostSubscriptionUnsupported(serverId: string): void {
  const store = getStore();
  store.subscriptionActive.delete(serverId);
  if (!store.subscriptionUnsupported.has(serverId)) {
    store.subscriptionUnsupported.add(serverId);
    emit(store);
  }
}

export function markHostSyncing(
  serverId: string,
  source: Exclude<HostSyncSource, "cache">,
  nowMs?: number,
): void {
  const store = getStore();
  const ts = nowMs ?? store.now();
  const existing = store.slots.get(serverId);
  if (existing && existing.phase === "syncing" && existing.source === source) return;
  store.slots.set(serverId, {
    serverId,
    phase: "syncing",
    source,
    snapshot: existing?.snapshot ?? null,
    snapshotFreshness: slotFreshness(existing),
    initialCache: existing?.initialCache,
    cachedAtMs: existing?.cachedAtMs ?? 0,
    startedAtMs: existing?.phase === "syncing" ? existing.startedAtMs : ts,
    updatedAtMs: existing?.updatedAtMs ?? 0,
  });
  emit(store);
}

export function getHostSnapshotPosition(serverId: string): SnapshotPosition | undefined {
  return getStore().remotePositions.get(serverId);
}

// Daemon revisions restart at zero. Local fallback scans and disk caches use unrelated clocks.
function advancePosition(
  store: CrossHostStoreState,
  { serverId, instanceId, revision, generatedAtMs }: HostInboxSnapshot,
  source: SnapshotPosition["source"],
): boolean {
  const prev = store.remotePositions.get(serverId);
  const retired = prev?.retired ?? new Set<string>();
  if (instanceId && retired.has(instanceId)) return false;
  if (prev) {
    if (instanceId && instanceId === prev.instanceId) {
      if (revision < prev.revision) return false;
    } else if (!instanceId || !prev.instanceId) {
      if (generatedAtMs < prev.generatedAtMs) return false;
      if (generatedAtMs === prev.generatedAtMs && revision < prev.revision) return false;
    }
    if (prev.instanceId && instanceId && prev.instanceId !== instanceId) retired.add(prev.instanceId);
  }
  store.remotePositions.set(serverId, { source, instanceId, revision, generatedAtMs, retired });
  return true;
}

export function receiveHostSnapshot(
  snapshot: HostInboxSnapshot,
  source: Exclude<HostSyncSource, "cache">,
  nowMs?: number,
): boolean {
  const store = getStore();
  if (source !== "fallback" && !advancePosition(store, snapshot, source)) return false;
  const ts = nowMs ?? store.now();
  if (source === "subscription") {
    store.subscriptionUnsupported.delete(snapshot.serverId);
    store.subscriptionActive.add(snapshot.serverId);
  }

  // Check online status before mutating tombstones so a late in-transit event from an offline
  // host cannot clear settled/dismissed markers or overwrite authoritative live fingerprints.
  const host = store.hostSummaries.get(snapshot.serverId);
  const offline = Boolean(host && host.status !== "online");

  if (!offline) {
    // If a previously settled item reappears in a live snapshot (reopened on any device,
    // reappeared after an authoritative removal snapshot, or after grace expiry), lift the tombstone.
    const prevAuthoritativeFingerprints =
      store.authoritativeLiveFingerprints.get(snapshot.serverId) ?? null;
    const activeFingerprints = new Set<string>();
    for (const item of snapshot.items) {
      activeFingerprints.add(item.fingerprint);
      const deliveryFailedIso =
        item.kind === "structured-question"
          ? item.cardData.deliveryFailedAt
          : item.kind === "text-question"
            ? item.deliveryFailedAt
            : undefined;
      const deliveryRevision =
        item.kind === "structured-question"
          ? item.cardData.deliveryRevision
          : item.kind === "text-question"
            ? item.deliveryRevision
            : undefined;
      const isUncertainTextQuestion =
        item.kind === "text-question" && item.deliveryStatus === "uncertain";
      const deliveryFailedMs =
        typeof deliveryFailedIso === "string" ? Date.parse(deliveryFailedIso) : 0;
      if (
        deliveryRevision !== undefined &&
        deliveryRevision > 0 &&
        ((Number.isFinite(deliveryFailedMs) && deliveryFailedMs > 0) || isUncertainTextQuestion)
      ) {
        const prevFailed = store.failedDeliveryRevisions.get(item.fingerprint) ?? 0;
        if (deliveryRevision > prevFailed) {
          store.failedDeliveryRevisions.set(item.fingerprint, deliveryRevision);
        }
      }

      const settledTs = store.settledAt.get(item.fingerprint);
      if (store.pendingReadOps.has(item.fingerprint)) {
        store.settledAt.set(item.fingerprint, ts);
      } else if (settledTs !== undefined) {
        const reopenedMs =
          item.kind === "structured-question" && typeof item.cardData.reopenedAt === "string"
            ? Date.parse(item.cardData.reopenedAt)
            : 0;
        const reopenedAfterSettle =
          Number.isFinite(reopenedMs) && reopenedMs > 0 && reopenedMs >= settledTs;
        const failedAfterSettle =
          (Number.isFinite(deliveryFailedMs) && deliveryFailedMs > 0 && deliveryFailedMs >= settledTs) ||
          (deliveryRevision !== undefined &&
            deliveryRevision > 0 &&
            deliveryRevision > (store.settledRevisions.get(item.fingerprint) ?? 0));
        const reappearedAfterLiveRemoval =
          prevAuthoritativeFingerprints !== null &&
          !prevAuthoritativeFingerprints.has(item.fingerprint);
        if (
          reopenedAfterSettle ||
          failedAfterSettle ||
          reappearedAfterLiveRemoval ||
          ts - settledTs > LIVE_SETTLEMENT_GRACE_MS
        ) {
          store.settledAt.delete(item.fingerprint);
        }
      }
      if (item.kind === "text-question") {
        const key = agentDismissalKey(item.serverId, item.agentId);
        const dismissedUntil = store.dismissedAgents.get(key);
        if (
          dismissedUntil !== undefined &&
          (isUncertainTextQuestion ||
            (item.askedAt <= dismissedUntil && ts - dismissedUntil > LIVE_SETTLEMENT_GRACE_MS))
        ) {
          store.dismissedAgents.delete(key);
        }
      }
    }
    store.authoritativeLiveFingerprints.set(snapshot.serverId, activeFingerprints);

    // Drop expired tombstones for this host once the authoritative snapshot omits them.
    const hostPrefixMarker = `:${snapshot.serverId}:`;
    for (const [fp, settledTs] of Array.from(store.settledAt.entries())) {
      if (
        fp.includes(hostPrefixMarker) &&
        !activeFingerprints.has(fp) &&
        ts - settledTs > LIVE_SETTLEMENT_GRACE_MS
      ) {
        store.settledAt.delete(fp);
      }
    }
  }

  // A local fallback scans inbox cards only. Retain the last host-provided activity.
  if (source === "fallback" && !snapshot.workspaceActivityAtMs) {
    const previous = store.slots.get(snapshot.serverId)?.snapshot?.workspaceActivityAtMs;
    if (previous) snapshot = { ...snapshot, workspaceActivityAtMs: previous };
  }
  const previousSlotSnapshot = store.slots.get(snapshot.serverId)?.snapshot;
  const previousTarget = previousSlotSnapshot?.primaryReturnTarget;
  const target = snapshot.primaryReturnTarget;
  const targetChanged =
    previousTarget?.agentId !== target?.agentId ||
    previousTarget?.serverId !== target?.serverId ||
    previousTarget?.label !== target?.label ||
    JSON.stringify(previousSlotSnapshot?.primaryReturnCandidates ?? []) !==
      JSON.stringify(snapshot.primaryReturnCandidates ?? []);
  store.slots.set(snapshot.serverId, {
    serverId: snapshot.serverId,
    phase: offline ? "cached" : "ready",
    source,
    snapshot,
    snapshotFreshness: offline ? "cached" : "live",
    cachedAtMs: ts,
    startedAtMs: ts,
    updatedAtMs: ts,
  });
  emit(store, true, targetChanged);
  scheduleLocalCachePersistence(store, targetChanged);
  scheduleGraceExpiryWakeup(store, ts);
  return true;
}

function scheduleGraceExpiryWakeup(store: CrossHostStoreState, nowMs: number): void {
  if (store.graceExpiryTimer !== null) {
    clearTimeout(store.graceExpiryTimer);
    store.graceExpiryTimer = null;
  }
  let earliestRemainingMs = Number.POSITIVE_INFINITY;
  for (const slot of store.slots.values()) {
    if (!slot.snapshot || slotFreshness(slot) !== "live") continue;
    for (const item of slot.snapshot.items) {
      const settledTs = store.settledAt.get(item.fingerprint);
      if (settledTs !== undefined && !store.pendingReadOps.has(item.fingerprint)) {
        const remaining = settledTs + LIVE_SETTLEMENT_GRACE_MS - nowMs;
        if (remaining > 0 && remaining < earliestRemainingMs) {
          earliestRemainingMs = remaining;
        }
      }
      if (item.kind === "text-question") {
        const dismissedUntil = store.dismissedAgents.get(
          agentDismissalKey(item.serverId, item.agentId),
        );
        if (dismissedUntil !== undefined && item.askedAt <= dismissedUntil) {
          const remaining = dismissedUntil + LIVE_SETTLEMENT_GRACE_MS - nowMs;
          if (remaining > 0 && remaining < earliestRemainingMs) {
            earliestRemainingMs = remaining;
          }
        }
      }
    }
  }
  if (!Number.isFinite(earliestRemainingMs)) return;
  const delayMs = Math.max(20, Math.ceil(earliestRemainingMs) + 25);
  const timer = setTimeout(() => {
    store.graceExpiryTimer = null;
    const currentNow = store.now();
    const liveHosts = new Set<string>();
    for (const slot of store.slots.values()) {
      if (slot.snapshot && slotFreshness(slot) === "live") {
        liveHosts.add(slot.serverId);
      }
    }
    let lifted = false;
    for (const [fp, settledTs] of Array.from(store.settledAt.entries())) {
      const ownerServerId = extractFingerprintServerId(fp);
      if (
        ownerServerId &&
        liveHosts.has(ownerServerId) &&
        !store.pendingReadOps.has(fp) &&
        currentNow - settledTs > LIVE_SETTLEMENT_GRACE_MS
      ) {
        store.settledAt.delete(fp);
        lifted = true;
      }
    }
    for (const [key, dismissedTs] of Array.from(store.dismissedAgents.entries())) {
      const slash = key.indexOf("/");
      const ownerServerId = slash > 0 ? key.slice(0, slash) : null;
      if (
        ownerServerId &&
        liveHosts.has(ownerServerId) &&
        currentNow - dismissedTs > LIVE_SETTLEMENT_GRACE_MS
      ) {
        store.dismissedAgents.delete(key);
        lifted = true;
      }
    }
    scheduleGraceExpiryWakeup(store, currentNow);
    if (lifted) {
      emit(store);
    }
  }, delayMs);
  (timer as { unref?: () => void }).unref?.();
  store.graceExpiryTimer = timer;
}

export function markHostSyncTimeout(serverId: string, nowMs?: number): void {
  const store = getStore();
  const ts = nowMs ?? store.now();
  const existing = store.slots.get(serverId);
  if (existing?.phase === "ready") return;
  if (existing?.phase === "timeout") return;
  store.slots.set(serverId, {
    serverId,
    phase: "timeout",
    source: existing?.source ?? "subscription",
    snapshot: existing?.snapshot ?? null,
    snapshotFreshness: slotFreshness(existing),
    cachedAtMs: existing?.cachedAtMs ?? 0,
    startedAtMs: existing?.startedAtMs ?? ts,
    updatedAtMs: ts,
  });
  emit(store);
}

export function markHostSyncFailed(
  serverId: string,
  error: string,
  source: Exclude<HostSyncSource, "cache">,
  nowMs?: number,
): void {
  const store = getStore();
  const ts = nowMs ?? store.now();
  const existing = store.slots.get(serverId);
  store.slots.set(serverId, {
    serverId,
    phase: "failed",
    source,
    snapshot: existing?.snapshot ?? null,
    snapshotFreshness: slotFreshness(existing),
    cachedAtMs: existing?.cachedAtMs ?? 0,
    startedAtMs: existing?.startedAtMs ?? ts,
    updatedAtMs: ts,
    error,
  });
  emit(store);
}

export function clearHostSyncSlot(serverId: string): void {
  const store = getStore();
  const deleted = store.slots.delete(serverId);
  store.remotePositions.delete(serverId);
  store.subscriptionActive.delete(serverId);
  if (deleted) emit(store);
}

export function resetCrossHostStoreForTests(
  overrides: {
    now?: () => number;
    webAdapter?: WebInboxCacheStorageAdapter | null;
  } = {},
): void {
  const prev = sharedGlobal[STORE_KEY];
  if (prev) {
    if (prev.webWriteTimer !== null && prev.webWriteTimer !== undefined) {
      clearTimeout(prev.webWriteTimer);
    }
    if (prev.graceExpiryTimer !== null && prev.graceExpiryTimer !== undefined) {
      clearTimeout(prev.graceExpiryTimer);
    }
    prev.webLifecycleCleanup?.();
  }
  const next = createInitialState();
  if (overrides.now) next.now = overrides.now;
  if (overrides.webAdapter !== undefined) next.webAdapter = overrides.webAdapter;
  sharedGlobal[STORE_KEY] = next;
}

export function deriveCrossHostInboxView(params: {
  readonly hosts: readonly PluginHostSummary[];
  readonly slots: ReadonlyMap<string, HostInboxSlot>;
  readonly settledAt?: ReadonlyMap<string, number>;
  readonly dismissedAgents?: ReadonlyMap<string, number>;
  readonly pendingReadOps?: ReadonlyMap<string, PendingReportReadOp>;
  readonly nowMs?: number;
  readonly cacheTtlMs?: number;
}): DerivedCrossHostInbox {
  const nowMs = params.nowMs ?? Date.now();
  const cacheTtlMs = params.cacheTtlMs ?? INBOX_CACHE_TTL_MS;
  const emptyNumberMap = new Map<string, number>();
  const settledAt = params.settledAt ?? emptyNumberMap;
  const dismissedAgents = params.dismissedAgents ?? emptyNumberMap;
  const pendingReadOps = params.pendingReadOps;

  const sortedHosts = params.hosts
    .slice()
    .sort((a, b) => a.serverId.localeCompare(b.serverId));

  const items: InboxItem[] = [];
  const onlineHostLabels: Array<{ serverId: string; label: string }> = [];
  const syncingHostLabels: string[] = [];
  const syncingHosts: SyncingHostNotice[] = [];
  const hostIssues: HostIssue[] = [];
  const hostStates = new Map<string, DerivedHostState>();
  const priorityHosts = new Set<string>();
  const workspaceActivityByHost = new Map<string, HostWorkspaceActivity>();
  const rateLimitedAgentKeys = new Set<string>();
  const pendingAnnotationAgentKeys = new Set<string>();
  const livePrimaryCandidates: Array<{
    readonly bot: { readonly source: BotSource; readonly isPrimary: true };
    readonly target: PrimaryReturnTarget;
  }> = [];
  let hasReadyOnlineHost = false;
  let hasHydratedCache = false;
  let hasConnectingHosts = false;
  let isFetching = false;
  let onlineSyncingCount = 0;

  const extractUsableSnapshot = (
    slot: HostInboxSlot | undefined,
  ): {
    snapshot: HostInboxSnapshot | null;
    freshness: HostSnapshotFreshness;
    cachedAtMs: number;
  } => {
    if (!slot?.snapshot) {
      return { snapshot: null, freshness: "none", cachedAtMs: 0 };
    }
    const freshness = slotFreshness(slot);
    const cachedAtMs = slot.cachedAtMs ?? slot.updatedAtMs ?? slot.snapshot.generatedAtMs;
    if (
      freshness === "cached" &&
      cachedAtMs > 0 &&
      nowMs - cachedAtMs > cacheTtlMs
    ) {
      return { snapshot: null, freshness: "none", cachedAtMs: 0 };
    }
    const filtered = filterSnapshotItemsForLocalState({
      snapshot: slot.snapshot,
      isLiveSnapshot: freshness === "live",
      settledAt,
      dismissedAgents,
      pendingReadOps,
      nowMs,
    });
    return { snapshot: filtered, freshness, cachedAtMs };
  };

  for (const host of sortedHosts) {
    const slot = params.slots.get(host.serverId);
    const usable = extractUsableSnapshot(slot);
    if (usable.snapshot?.workspaceActivityAtMs) {
      const live = host.status === "online" && slot?.phase === "ready" &&
        slot.source !== "fallback" && isHostSubscriptionActive(host.serverId);
      workspaceActivityByHost.set(host.serverId, {
        generatedAtMs: slot?.source === "fallback" ? 0 : usable.snapshot.generatedAtMs,
        byWorkspace: usable.snapshot.workspaceActivityAtMs,
        awaiting: live && usable.snapshot.awaitingWorkspaceIds
          ? new Set(usable.snapshot.awaitingWorkspaceIds) : undefined,
      });
    }
    for (const agentId of usable.snapshot?.pendingAnnotationAgentIds ?? []) {
      pendingAnnotationAgentKeys.add(`${host.serverId}/${agentId}`);
    }
    const label = usable.snapshot?.hostLabel?.trim() || shortHostLabel(host.label);
    if (usable.snapshot && usable.freshness === "cached") {
      hasHydratedCache = true;
    }

    if (host.status !== "online") {
      if (host.status === "connecting") {
        hasConnectingHosts = true;
      }
      for (const item of usable.snapshot?.items ?? []) {
        items.push({ ...item, hostLabel: label });
      }
      hostStates.set(host.serverId, {
        serverId: host.serverId,
        label,
        status: host.status,
        phase: slot?.phase ?? "idle",
        snapshotFreshness: usable.snapshot ? "cached" : "none",
        cachedAtMs: usable.cachedAtMs,
        isCachedDisplay: usable.snapshot !== null,
        canMutate: false,
        displayPriority: false,
      });
      continue;
    }

    onlineHostLabels.push({ serverId: host.serverId, label });

    if (usable.snapshot) {
      for (const item of usable.snapshot.items) {
        items.push({ ...item, hostLabel: label });
      }
      // Older device caches can name a child as the primary bot. Only route on live data.
      if (usable.freshness === "live") {
        if (slot?.phase === "ready") {
          for (const agentId of usable.snapshot.rateLimitedAgentIds ?? []) {
            rateLimitedAgentKeys.add(`${host.serverId}:${agentId}`);
          }
          // Mixed-version compatibility: older hosts still place rate_limit stops inside raw items.
          for (const rawItem of slot.snapshot?.items ?? []) {
            if (rawItem.kind === "error" && isRateLimitErrorItem(rawItem)) {
              rateLimitedAgentKeys.add(`${host.serverId}:${rawItem.agentId}`);
            }
          }
        }
        if (usable.snapshot.primaryReturnCandidates !== undefined) {
          for (const candidate of usable.snapshot.primaryReturnCandidates) {
            if (candidate.serverId !== host.serverId) continue;
            livePrimaryCandidates.push({
              bot: { source: candidate.source, isPrimary: true },
              target: {
                serverId: candidate.serverId,
                agentId: candidate.agentId,
                label: candidate.label,
              },
            });
          }
        } else {
          // Legacy daemons without primaryReturnCandidates only recognised Personal Assistants primaries.
          const target = usable.snapshot.primaryReturnTarget;
          if (target?.serverId === host.serverId) {
            livePrimaryCandidates.push({
              bot: { source: "personal-assistants", isPrimary: true },
              target,
            });
          }
        }
      }
    }

    if (slot?.phase === "ready" && usable.freshness === "live") {
      hasReadyOnlineHost = true;
    }

    const showingCache =
      usable.freshness === "cached" && Boolean(usable.snapshot && usable.snapshot.items.length > 0);

    if (!slot || slot.phase === "cached" || slot.phase === "syncing") {
      isFetching = true;
      onlineSyncingCount += 1;
      if (usable.freshness !== "live") {
        syncingHostLabels.push(label);
        syncingHosts.push({
          serverId: host.serverId,
          label,
          kind: "syncing",
          ...(showingCache ? { showingCache: true } : {}),
        });
      }
    } else if (slot.phase === "timeout") {
      hostIssues.push({
        serverId: host.serverId,
        label,
        reason: "timeout",
        ...(showingCache ? { showingCache: true } : {}),
      });
    } else if (slot.phase === "failed") {
      hostIssues.push({
        serverId: host.serverId,
        label,
        reason: "failed",
        ...(showingCache ? { showingCache: true } : {}),
      });
    }

    const syncUnreachable = slot?.phase === "timeout" || slot?.phase === "failed";
    const canMutate = usable.freshness === "live" && !syncUnreachable;
    // Snapshot arrival order must not reshuffle online cards or enable a cached answer.
    const displayPriority = canMutate || Boolean(slot?.initialCache && !syncUnreachable);
    if (displayPriority) priorityHosts.add(host.serverId);

    hostStates.set(host.serverId, {
      serverId: host.serverId,
      label,
      status: host.status,
      phase: slot?.phase ?? "idle",
      snapshotFreshness: usable.freshness,
      cachedAtMs: usable.cachedAtMs,
      isCachedDisplay: usable.snapshot !== null && !canMutate,
      canMutate,
      displayPriority,
    });
  }

  sortInboxItems(items);
  items.sort((a, b) =>
    Number(priorityHosts.has(b.serverId)) - Number(priorityHosts.has(a.serverId)),
  );

  const isLoading = !hasReadyOnlineHost && !hasHydratedCache && syncingHostLabels.length > 0;
  const canRefreshOnlineHosts =
    hostIssues.length > 0 ||
    (onlineHostLabels.length > 0 && onlineSyncingCount < onlineHostLabels.length);

  const livePrimaryReturnTarget = pickPrimary(livePrimaryCandidates)?.target ?? null;

  return {
    items,
    primaryReturnTarget: livePrimaryReturnTarget,
    onlineHostLabels,
    syncingHostLabels,
    syncingHosts,
    hostIssues,
    hostStates,
    workspaceActivityByHost,
    rateLimitedAgentKeys,
    pendingAnnotationAgentKeys,
    hasReadyOnlineHost,
    hasHydratedCache,
    hasConnectingHosts,
    isLoading,
    isFetching,
    canRefreshOnlineHosts,
  };
}

export function shouldHoldAbsentSelectedFingerprint(
  selectedFingerprint: string | null,
  syncingHosts: readonly SyncingHostNotice[],
): boolean {
  if (!selectedFingerprint || syncingHosts.length === 0) return false;
  const ownerServerId = extractFingerprintServerId(selectedFingerprint);
  if (!ownerServerId) return false;
  return syncingHosts.some((host) => host.serverId === ownerServerId);
}
