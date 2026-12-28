import { useSyncExternalStore } from "react";
import {
  DEFAULT_INBOX_VIEW_STATE,
  DRAFT_ABSENT_GRACE_MS,
  deviceDraftsCacheSchema,
  hasVisibleDraftContent,
  isDraftPayloadWithinByteLimit,
  isEmptyDraftPayload,
  mergeInboxDraftRecords,
  pruneDraftCollections,
  type DeviceDraftsCache,
  type HostDraftsSnapshot,
  type InboxDraftPayload,
  type InboxDraftRecord,
  type InboxViewState,
} from "../shared/drafts";
import { SECRET_REQUEST_FINGERPRINT_PREFIX } from "../shared/secret-request";
import { isUnsupportedRpcError } from "./rpc-error";

function sanitizePersistedSelectedFingerprint(fp: string | null): string | null {
  if (!fp || fp.startsWith(SECRET_REQUEST_FINGERPRINT_PREFIX)) return null;
  return fp;
}

export interface WebDraftStorageAdapter {
  readonly isWeb: () => boolean;
  readonly readRaw: () => string | null;
  readonly writeRaw: (raw: string) => void;
  readonly registerLifecycle: (handlers: {
    onFlush: () => void;
    onStorageChange: (raw: string | null) => void;
  }) => () => void;
}

export interface HostDraftTransport {
  upsertDraft: (input: {
    fingerprint: string;
    agentId: string;
    workspaceId?: string | null;
    payload: InboxDraftPayload;
    updatedAt: number;
  }) => Promise<{ ok: boolean; updatedAt: number; ignored?: boolean }>;
  deleteDraft: (input: {
    fingerprint: string;
    deletedAt?: number;
  }) => Promise<{ ok: boolean; deletedAt: number }>;
}

interface PendingRemoteUpsert {
  timer: ReturnType<typeof setTimeout> | null;
  record: InboxDraftRecord;
}

interface DraftStoreState {
  version: number;
  localDirtyVersion: number;
  drafts: Map<string, InboxDraftRecord>;
  deletedAt: Map<string, number>;
  absentSince: Map<string, number>;
  viewState: InboxViewState;
  viewStateTouchedInSession: boolean;
  listeners: Set<() => void>;
  transports: Map<string, HostDraftTransport>;
  unsupportedHosts: Set<string>;
  pendingRemoteUpserts: Map<string, PendingRemoteUpsert>;
  inFlight?: Map<string, {
    transport: HostDraftTransport;
    version: InboxDraftRecord | number;
    replay: boolean;
  }>;
  webHydrated: boolean;
  webWriteTimer: ReturnType<typeof setTimeout> | null;
  webLifecycleRefs: number;
  webLifecycleCleanup: (() => void) | null;
  now: () => number;
  webAdapter: WebDraftStorageAdapter | null;
}

const DRAFT_STORE_KEY = Symbol.for("paseo-ask-inbox.draft-store.v1");
const WEB_WRITE_DEBOUNCE_MS = 120;
const REMOTE_TYPING_DEBOUNCE_MS = 350;
const REMOTE_DISCRETE_DEBOUNCE_MS = 60;

const sharedGlobal = globalThis as typeof globalThis & {
  [DRAFT_STORE_KEY]?: DraftStoreState;
};

function createInitialState(): DraftStoreState {
  return {
    version: 0,
    localDirtyVersion: 0,
    drafts: new Map<string, InboxDraftRecord>(),
    deletedAt: new Map<string, number>(),
    absentSince: new Map<string, number>(),
    viewState: { ...DEFAULT_INBOX_VIEW_STATE },
    viewStateTouchedInSession: false,
    listeners: new Set<() => void>(),
    transports: new Map<string, HostDraftTransport>(),
    unsupportedHosts: new Set<string>(),
    pendingRemoteUpserts: new Map<string, PendingRemoteUpsert>(),
    webHydrated: false,
    webWriteTimer: null,
    webLifecycleRefs: 0,
    webLifecycleCleanup: null,
    now: Date.now,
    webAdapter: null,
  };
}

function getStore(): DraftStoreState {
  if (!sharedGlobal[DRAFT_STORE_KEY]) {
    sharedGlobal[DRAFT_STORE_KEY] = createInitialState();
  }
  const store = sharedGlobal[DRAFT_STORE_KEY];
  if (!store.webHydrated && store.webAdapter?.isWeb()) {
    store.webHydrated = true;
    hydrateFromWebRaw(store, store.webAdapter.readRaw());
  }
  return store;
}

function emit(store: DraftStoreState, markLocalDirty = false): void {
  store.version += 1;
  if (markLocalDirty) {
    store.localDirtyVersion += 1;
  }
  for (const listener of store.listeners) {
    listener();
  }
}

function buildDeviceCache(store: DraftStoreState): DeviceDraftsCache {
  const persistedDrafts: Record<string, InboxDraftRecord> = {};
  for (const [fp, rec] of store.drafts.entries()) {
    if (!isEmptyDraftPayload(rec.payload) && isDraftPayloadWithinByteLimit(rec.payload)) {
      persistedDrafts[fp] = rec;
    }
  }
  return {
    drafts: persistedDrafts,
    deletedAt: Object.fromEntries(store.deletedAt.entries()),
    viewState: {
      ...store.viewState,
      selectedFingerprint: sanitizePersistedSelectedFingerprint(
        store.viewState.selectedFingerprint,
      ),
    },
  };
}

function flushWebStorageNow(store: DraftStoreState): void {
  if (store.webWriteTimer !== null) {
    clearTimeout(store.webWriteTimer);
    store.webWriteTimer = null;
  }
  if (!store.webAdapter?.isWeb()) return;
  try {
    store.webAdapter.writeRaw(JSON.stringify(buildDeviceCache(store)));
  } catch {
  }
}

function scheduleLocalPersistence(store: DraftStoreState, immediate: boolean): void {
  if (!store.webAdapter?.isWeb()) return;
  if (immediate) {
    flushWebStorageNow(store);
    return;
  }
  if (store.webWriteTimer !== null) {
    clearTimeout(store.webWriteTimer);
  }
  store.webWriteTimer = setTimeout(() => {
    store.webWriteTimer = null;
    flushWebStorageNow(store);
  }, WEB_WRITE_DEBOUNCE_MS);
}

async function sendRemoteDraftNow(
  store: DraftStoreState,
  change: InboxDraftRecord | { serverId?: string; fingerprint: string; deletedAt: number },
): Promise<void> {
  const { serverId, fingerprint } = change;
  if (!serverId || store.unsupportedHosts.has(serverId)) return;
  const transport = store.transports.get(serverId);
  if (!transport) return;

  // Partial snapshots echo other offline edits before their own receipts arrive.
  store.inFlight ??= new Map();
  const { inFlight } = store;
  const version = "deletedAt" in change ? change.deletedAt : change;
  const pending = inFlight.get(fingerprint);
  if (pending?.transport === transport && pending.version === version) {
    pending.replay = true;
    return;
  }
  const write = { transport, version, replay: false };
  inFlight.set(fingerprint, write);
  try {
    if ("deletedAt" in change) {
      await transport.deleteDraft({ fingerprint, deletedAt: change.deletedAt });
    } else if (isDraftPayloadWithinByteLimit(change.payload)) {
      await transport.upsertDraft({
        fingerprint,
        agentId: change.agentId,
        ...(change.workspaceId !== undefined ? { workspaceId: change.workspaceId } : {}),
        payload: change.payload,
        updatedAt: change.updatedAt,
      });
    }
  } catch (error) {
    if (store.transports.get(serverId) !== transport || inFlight.get(fingerprint) !== write) return;
    if (isUnsupportedRpcError(error)) {
      store.unsupportedHosts.add(serverId);
    } else if (write.replay && (store.drafts.get(fingerprint) ?? store.deletedAt.get(fingerprint)) === version) {
      // A reconnect can request a replay before the previous connection reports failure.
      inFlight.delete(fingerprint);
      void sendRemoteDraftNow(store, change);
    }
  } finally {
    if (inFlight.get(fingerprint) === write) inFlight.delete(fingerprint);
  }
}

function scheduleRemoteUpsert(
  store: DraftStoreState,
  record: InboxDraftRecord,
  immediate: boolean,
): void {
  const existing = store.pendingRemoteUpserts.get(record.fingerprint);
  if (existing?.timer !== null && existing?.timer !== undefined) {
    clearTimeout(existing.timer);
  }
  const delay = immediate ? REMOTE_DISCRETE_DEBOUNCE_MS : REMOTE_TYPING_DEBOUNCE_MS;
  const entry: PendingRemoteUpsert = {
    record,
    timer: setTimeout(() => {
      const latest = store.pendingRemoteUpserts.get(record.fingerprint);
      if (latest !== entry) return;
      store.pendingRemoteUpserts.delete(record.fingerprint);
      void sendRemoteDraftNow(store, entry.record);
    }, delay),
  };
  store.pendingRemoteUpserts.set(record.fingerprint, entry);
}

function parseDeviceCacheRaw(raw: string | null): DeviceDraftsCache | null {
  if (!raw) return null;
  try {
    const parsedJson = JSON.parse(raw) as unknown;
    const parsed = deviceDraftsCacheSchema.safeParse(parsedJson);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function applyCacheMerge(store: DraftStoreState, cache: DeviceDraftsCache): boolean {
  let changed = false;

  for (const [fp, ts] of Object.entries(cache.deletedAt)) {
    const pending = store.pendingRemoteUpserts.get(fp);
    if (pending && pending.record.updatedAt > ts) continue;
    const prevTs = store.deletedAt.get(fp) ?? 0;
    if (ts > prevTs) {
      store.deletedAt.set(fp, ts);
      changed = true;
    }
    const existing = store.drafts.get(fp);
    if (existing && existing.updatedAt <= ts) {
      store.drafts.delete(fp);
      store.absentSince.delete(fp);
      changed = true;
    }
  }

  for (const [fp, rec] of Object.entries(cache.drafts)) {
    if (isEmptyDraftPayload(rec.payload)) continue;
    const tombstone = store.deletedAt.get(fp) ?? 0;
    if (tombstone >= rec.updatedAt) continue;
    const pending = store.pendingRemoteUpserts.get(fp);
    if (pending && pending.record.updatedAt >= rec.updatedAt) continue;
    const existing = store.drafts.get(fp);
    if (!existing || rec.updatedAt > existing.updatedAt) {
      store.drafts.set(fp, rec);
      store.absentSince.delete(fp);
      changed = true;
    }
  }

  if (!store.viewStateTouchedInSession) {
    const nextView: InboxViewState = {
      ...cache.viewState,
      selectedFingerprint: sanitizePersistedSelectedFingerprint(
        cache.viewState.selectedFingerprint,
      ),
    };
    if (
      nextView.selectedFingerprint !== store.viewState.selectedFingerprint ||
      nextView.viewMode !== store.viewState.viewMode ||
      nextView.groupMode !== store.viewState.groupMode ||
      nextView.typeFilter !== store.viewState.typeFilter ||
      nextView.historyGroupMode !== store.viewState.historyGroupMode ||
      nextView.historyTypeFilter !== store.viewState.historyTypeFilter
    ) {
      store.viewState = nextView;
      changed = true;
    }
  }

  if (
    pruneDraftCollections({
      drafts: store.drafts,
      deletedAt: store.deletedAt,
      nowMs: store.now(),
    })
  ) {
    changed = true;
  }

  return changed;
}

function hydrateFromWebRaw(store: DraftStoreState, raw: string | null): boolean {
  const cache = parseDeviceCacheRaw(raw);
  if (!cache) return false;
  return applyCacheMerge(store, cache);
}

export function subscribeDraftStore(listener: () => void): () => void {
  const store = getStore();
  store.listeners.add(listener);
  return () => {
    store.listeners.delete(listener);
  };
}

export function getDraftStoreVersion(): number {
  return getStore().version;
}

export function getDraftLocalDirtyVersion(): number {
  return getStore().localDirtyVersion;
}

export function exportDeviceDraftsCache(): DeviceDraftsCache {
  return buildDeviceCache(getStore());
}

export function getDraftRecord(fingerprint: string): InboxDraftRecord | null {
  return getStore().drafts.get(fingerprint) ?? null;
}

export function getDraftPayload<K extends InboxDraftPayload["kind"]>(
  fingerprint: string,
  kind: K,
): Extract<InboxDraftPayload, { kind: K }> | null {
  const rec = getStore().drafts.get(fingerprint);
  if (!rec || rec.payload.kind !== kind) return null;
  return rec.payload as Extract<InboxDraftPayload, { kind: K }>;
}

export function hasVisibleDraft(fingerprint: string): boolean {
  const rec = getStore().drafts.get(fingerprint);
  return hasVisibleDraftContent(rec?.payload);
}

export function getInboxViewState(): InboxViewState {
  return getStore().viewState;
}

export function useDraftStoreVersion(): number {
  return useSyncExternalStore(subscribeDraftStore, getDraftStoreVersion, getDraftStoreVersion);
}

export function useItemDraft<K extends InboxDraftPayload["kind"]>(
  fingerprint: string,
  kind: K,
): Extract<InboxDraftPayload, { kind: K }> | null {
  useDraftStoreVersion();
  return getDraftPayload(fingerprint, kind);
}

export function useHasVisibleDraft(fingerprint: string): boolean {
  useDraftStoreVersion();
  return hasVisibleDraft(fingerprint);
}

export function useInboxViewState(): InboxViewState {
  useDraftStoreVersion();
  return getInboxViewState();
}

export function setInboxViewState(patch: Partial<InboxViewState>): void {
  const store = getStore();
  const next: InboxViewState = {
    selectedFingerprint:
      patch.selectedFingerprint !== undefined
        ? sanitizePersistedSelectedFingerprint(patch.selectedFingerprint)
        : sanitizePersistedSelectedFingerprint(store.viewState.selectedFingerprint),
    viewMode: patch.viewMode !== undefined ? patch.viewMode : store.viewState.viewMode,
    groupMode: patch.groupMode !== undefined ? patch.groupMode : store.viewState.groupMode,
    typeFilter: patch.typeFilter !== undefined ? patch.typeFilter : store.viewState.typeFilter,
    historyGroupMode:
      patch.historyGroupMode !== undefined
        ? patch.historyGroupMode
        : store.viewState.historyGroupMode,
    historyTypeFilter:
      patch.historyTypeFilter !== undefined
        ? patch.historyTypeFilter
        : store.viewState.historyTypeFilter,
  };
  store.viewStateTouchedInSession = true;
  if (
    next.selectedFingerprint === store.viewState.selectedFingerprint &&
    next.viewMode === store.viewState.viewMode &&
    next.groupMode === store.viewState.groupMode &&
    next.typeFilter === store.viewState.typeFilter &&
    next.historyGroupMode === store.viewState.historyGroupMode &&
    next.historyTypeFilter === store.viewState.historyTypeFilter
  ) {
    return;
  }
  store.viewState = next;
  emit(store, true);
  scheduleLocalPersistence(store, true);
}

export function upsertLocalDraft(params: {
  fingerprint: string;
  serverId: string;
  agentId: string;
  workspaceId?: string | null;
  payload: InboxDraftPayload;
  immediate?: boolean;
  skipRemoteSync?: boolean;
}): void {
  const store = getStore();
  if (isEmptyDraftPayload(params.payload)) {
    deleteLocalDraft(params.fingerprint, {
      serverId: params.serverId,
      skipRemoteSync: params.skipRemoteSync,
    });
    return;
  }

  const prev = store.drafts.get(params.fingerprint);
  const prevTombstone = store.deletedAt.get(params.fingerprint) ?? 0;
  const updatedAt = Math.max(store.now(), (prev?.updatedAt ?? 0) + 1, prevTombstone + 1);

  const record: InboxDraftRecord = {
    fingerprint: params.fingerprint,
    serverId: params.serverId,
    agentId: params.agentId,
    ...(params.workspaceId !== undefined ? { workspaceId: params.workspaceId } : {}),
    payload: params.payload,
    updatedAt,
  };

  store.drafts.set(params.fingerprint, record);
  store.absentSince.delete(params.fingerprint);
  pruneDraftCollections({
    drafts: store.drafts,
    deletedAt: store.deletedAt,
    nowMs: store.now(),
  });
  emit(store, true);
  scheduleLocalPersistence(store, params.immediate === true);

  if (!params.skipRemoteSync) {
    scheduleRemoteUpsert(store, record, params.immediate === true);
  }
}

export function deleteLocalDraft(
  fingerprint: string,
  options: { serverId?: string; skipRemoteSync?: boolean } = {},
): void {
  const store = getStore();
  const pending = store.pendingRemoteUpserts.get(fingerprint);
  if (pending) {
    if (pending.timer !== null) clearTimeout(pending.timer);
    store.pendingRemoteUpserts.delete(fingerprint);
  }

  const existing = store.drafts.get(fingerprint);
  const resolvedServerId = options.serverId ?? existing?.serverId ?? pending?.record.serverId;
  const prevTombstone = store.deletedAt.get(fingerprint) ?? 0;
  const deletedAt = Math.max(store.now(), (existing?.updatedAt ?? 0) + 1, prevTombstone + 1);

  const existed = store.drafts.delete(fingerprint);
  store.absentSince.delete(fingerprint);
  store.deletedAt.set(fingerprint, deletedAt);

  pruneDraftCollections({
    drafts: store.drafts,
    deletedAt: store.deletedAt,
    nowMs: store.now(),
  });

  if (existed || deletedAt > prevTombstone) {
    emit(store, true);
    scheduleLocalPersistence(store, true);
  }

  if (!options.skipRemoteSync) {
    void sendRemoteDraftNow(store, { serverId: resolvedServerId, fingerprint, deletedAt });
  }
}

export function flushDraft(fingerprint?: string): void {
  const store = getStore();
  flushWebStorageNow(store);
  if (fingerprint) {
    const pending = store.pendingRemoteUpserts.get(fingerprint);
    if (!pending) return;
    if (pending.timer !== null) clearTimeout(pending.timer);
    store.pendingRemoteUpserts.delete(fingerprint);
    void sendRemoteDraftNow(store, pending.record);
    return;
  }
  for (const [fp, pending] of Array.from(store.pendingRemoteUpserts.entries())) {
    if (pending.timer !== null) clearTimeout(pending.timer);
    store.pendingRemoteUpserts.delete(fp);
    void sendRemoteDraftNow(store, pending.record);
  }
}

export function mergeDeviceCacheSnapshot(cache: DeviceDraftsCache): void {
  const store = getStore();
  const changed = applyCacheMerge(store, cache);
  if (changed) {
    emit(store, false);
  }
}

export function mergeRemoteDraftsSnapshot(snapshot: HostDraftsSnapshot): void {
  const store = getStore();
  let changed = false;
  const serverId = snapshot.serverId;

  for (const [fp, remoteDeletedTs] of Object.entries(snapshot.deletedAt)) {
    const pending = store.pendingRemoteUpserts.get(fp);
    if (pending && pending.record.updatedAt > remoteDeletedTs) continue;
    const prevTombstone = store.deletedAt.get(fp) ?? 0;
    if (remoteDeletedTs > prevTombstone) {
      store.deletedAt.set(fp, remoteDeletedTs);
      changed = true;
    }
    const local = store.drafts.get(fp);
    if (local && local.updatedAt <= remoteDeletedTs) {
      store.drafts.delete(fp);
      store.absentSince.delete(fp);
      if (pending && pending.record.updatedAt <= remoteDeletedTs) {
        if (pending.timer !== null) clearTimeout(pending.timer);
        store.pendingRemoteUpserts.delete(fp);
      }
      changed = true;
    }
  }

  for (const [fp, remoteRec] of Object.entries(snapshot.drafts)) {
    if (isEmptyDraftPayload(remoteRec.payload)) continue;
    const localTombstone = store.deletedAt.get(fp) ?? 0;
    if (localTombstone >= remoteRec.updatedAt) {
      void sendRemoteDraftNow(store, { serverId, fingerprint: fp, deletedAt: localTombstone });
      continue;
    }
    const pending = store.pendingRemoteUpserts.get(fp);
    if (pending && pending.record.updatedAt >= remoteRec.updatedAt) continue;
    const local = store.drafts.get(fp);
    if (!local) {
      store.drafts.set(fp, remoteRec);
      store.absentSince.delete(fp);
      changed = true;
    } else {
      const merged = mergeInboxDraftRecords(local, remoteRec);
      if (JSON.stringify(merged) !== JSON.stringify(local)) {
        store.drafts.set(fp, merged);
        store.absentSince.delete(fp);
        changed = true;
      }
    }
  }

  // Push newer offline local drafts up to the reconnected owning host.
  for (const [fp, local] of store.drafts.entries()) {
    if (local.serverId !== serverId) continue;
    const remoteDeletedTs = snapshot.deletedAt[fp] ?? 0;
    if (remoteDeletedTs >= local.updatedAt) continue;
    const remoteRec = snapshot.drafts[fp];
    if (!remoteRec || local.updatedAt > remoteRec.updatedAt) {
      if (!store.pendingRemoteUpserts.has(fp)) {
        void sendRemoteDraftNow(store, local);
      }
    }
  }

  if (
    pruneDraftCollections({
      drafts: store.drafts,
      deletedAt: store.deletedAt,
      nowMs: store.now(),
    })
  ) {
    changed = true;
  }

  if (changed) {
    emit(store, true);
    scheduleLocalPersistence(store, true);
  }
}

export function reconcileLocalDraftsWithActiveItems(
  serverId: string,
  activeFingerprints: ReadonlySet<string>,
): void {
  const store = getStore();
  const nowMs = store.now();
  let changed = false;

  for (const [fp, rec] of Array.from(store.drafts.entries())) {
    if (rec.serverId !== serverId) continue;
    if (activeFingerprints.has(fp)) {
      store.absentSince.delete(fp);
      continue;
    }
    const firstAbsent = store.absentSince.get(fp);
    if (firstAbsent === undefined) {
      store.absentSince.set(fp, nowMs);
    } else if (nowMs - firstAbsent >= DRAFT_ABSENT_GRACE_MS) {
      store.drafts.delete(fp);
      store.absentSince.delete(fp);
      const prevTs = store.deletedAt.get(fp) ?? 0;
      store.deletedAt.set(fp, Math.max(nowMs, rec.updatedAt + 1, prevTs));
      changed = true;
    }
  }

  if (changed) {
    pruneDraftCollections({
      drafts: store.drafts,
      deletedAt: store.deletedAt,
      nowMs,
    });
    emit(store, true);
    scheduleLocalPersistence(store, true);
  }
}

export function markHostDraftSyncUnsupported(serverId: string): void {
  getStore().unsupportedHosts.add(serverId);
}

export function registerHostDraftTransport(
  serverId: string,
  transport: HostDraftTransport,
): () => void {
  const store = getStore();
  store.transports.set(serverId, transport);
  store.unsupportedHosts.delete(serverId);
  return () => {
    if (store.transports.get(serverId) === transport) {
      store.transports.delete(serverId);
    }
  };
}

export function attachWebDraftLifecycle(adapter: WebDraftStorageAdapter): () => void {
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
      onFlush: () => flushDraft(),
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
      flushDraft();
      store.webLifecycleCleanup?.();
      store.webLifecycleCleanup = null;
    }
  };
}

export function resetDraftStoreForTests(
  overrides: {
    now?: () => number;
    webAdapter?: WebDraftStorageAdapter | null;
  } = {},
): void {
  const prev = sharedGlobal[DRAFT_STORE_KEY];
  if (prev) {
    if (prev.webWriteTimer !== null) clearTimeout(prev.webWriteTimer);
    for (const pending of prev.pendingRemoteUpserts.values()) {
      if (pending.timer !== null) clearTimeout(pending.timer);
    }
    prev.webLifecycleCleanup?.();
  }
  const next = createInitialState();
  if (overrides.now) next.now = overrides.now;
  if (overrides.webAdapter !== undefined) next.webAdapter = overrides.webAdapter;
  sharedGlobal[DRAFT_STORE_KEY] = next;
}
