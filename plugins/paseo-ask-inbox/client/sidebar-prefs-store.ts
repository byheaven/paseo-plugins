import { useSyncExternalStore } from "react";
import {
  createInitialSidebarWorkspacesPrefs,
  sidebarWorkspacesPrefsSchema,
  type DoneWorkspaceTimeGroupKey,
  type SidebarWorkspacesPrefs,
  type WorkspaceStatusBucketKey,
} from "../shared/workspace-sidebar-groups";

export interface WebSidebarPrefsStorageAdapter {
  readonly isWeb: () => boolean;
  readonly readRaw: () => string | null;
  readonly writeRaw: (raw: string) => void;
  readonly registerLifecycle: (handlers: {
    onFlush: () => void;
    onStorageChange: (raw: string | null) => void;
  }) => () => void;
}

interface SidebarPrefsStoreState {
  version: number;
  dirtyVersion: number;
  prefs: SidebarWorkspacesPrefs;
  touchedInSession: boolean;
  listeners: Set<() => void>;
  webAdapter: WebSidebarPrefsStorageAdapter | null;
  webHydrated: boolean;
  webLifecycleRefs: number;
  webLifecycleCleanup: (() => void) | null;
}

const STORE_KEY = Symbol.for("paseo-ask-inbox.sidebar-prefs-store.v1");

const sharedGlobal = globalThis as typeof globalThis & {
  [STORE_KEY]?: SidebarPrefsStoreState;
};

function createInitialState(): SidebarPrefsStoreState {
  return {
    version: 0,
    dirtyVersion: 0,
    prefs: createInitialSidebarWorkspacesPrefs(),
    touchedInSession: false,
    listeners: new Set<() => void>(),
    webAdapter: null,
    webHydrated: false,
    webLifecycleRefs: 0,
    webLifecycleCleanup: null,
  };
}

function parseRawPrefs(raw: string | null): SidebarWorkspacesPrefs | null {
  if (!raw) return null;
  try {
    const parsedJson = JSON.parse(raw) as unknown;
    const checked = sidebarWorkspacesPrefsSchema.safeParse(parsedJson);
    return checked.success ? checked.data : null;
  } catch {
    return null;
  }
}

function prefsEqual(a: SidebarWorkspacesPrefs, b: SidebarWorkspacesPrefs): boolean {
  return (
    a.workspacesOpen === b.workspacesOpen &&
    a.expandedBuckets.running === b.expandedBuckets.running &&
    a.expandedBuckets.done === b.expandedBuckets.done &&
    a.collapsedDoneTimeGroups.pinned === b.collapsedDoneTimeGroups.pinned &&
    a.collapsedDoneTimeGroups.today === b.collapsedDoneTimeGroups.today &&
    a.collapsedDoneTimeGroups.yesterday === b.collapsedDoneTimeGroups.yesterday &&
    a.collapsedDoneTimeGroups.earlier === b.collapsedDoneTimeGroups.earlier
  );
}

function clonePrefs(prefs: SidebarWorkspacesPrefs): SidebarWorkspacesPrefs {
  return {
    workspacesOpen: prefs.workspacesOpen,
    expandedBuckets: {
      running: prefs.expandedBuckets.running,
      done: prefs.expandedBuckets.done,
    },
    collapsedDoneTimeGroups: {
      pinned: prefs.collapsedDoneTimeGroups.pinned,
      today: prefs.collapsedDoneTimeGroups.today,
      yesterday: prefs.collapsedDoneTimeGroups.yesterday,
      earlier: prefs.collapsedDoneTimeGroups.earlier,
    },
  };
}

function emit(store: SidebarPrefsStoreState, markDirty: boolean): void {
  store.version += 1;
  if (markDirty) {
    store.dirtyVersion += 1;
  }
  for (const listener of store.listeners) {
    listener();
  }
}

function flushWebStorage(store: SidebarPrefsStoreState): void {
  if (!store.webAdapter?.isWeb()) return;
  try {
    store.webAdapter.writeRaw(JSON.stringify(store.prefs));
  } catch {
  }
}

function applyExternalPrefs(
  store: SidebarPrefsStoreState,
  incoming: SidebarWorkspacesPrefs,
  allowOverwriteTouched = false,
): boolean {
  if (store.touchedInSession && !allowOverwriteTouched) return false;
  if (prefsEqual(store.prefs, incoming)) return false;
  store.prefs = clonePrefs(incoming);
  return true;
}

function getStore(): SidebarPrefsStoreState {
  if (!sharedGlobal[STORE_KEY]) {
    sharedGlobal[STORE_KEY] = createInitialState();
  }
  const store = sharedGlobal[STORE_KEY];
  if (!store.webHydrated && store.webAdapter?.isWeb()) {
    store.webHydrated = true;
    const parsed = parseRawPrefs(store.webAdapter.readRaw());
    if (parsed) {
      applyExternalPrefs(store, parsed);
    }
  }
  return store;
}

export function subscribeSidebarPrefs(listener: () => void): () => void {
  const store = getStore();
  store.listeners.add(listener);
  return () => {
    store.listeners.delete(listener);
  };
}

export function getSidebarWorkspacesPrefs(): SidebarWorkspacesPrefs {
  return getStore().prefs;
}

export function getSidebarPrefsDirtyVersion(): number {
  return getStore().dirtyVersion;
}

export function exportSidebarWorkspacesPrefs(): SidebarWorkspacesPrefs {
  return clonePrefs(getStore().prefs);
}

export function hydrateDeviceSidebarWorkspacesPrefs(incoming: SidebarWorkspacesPrefs): void {
  const checked = sidebarWorkspacesPrefsSchema.safeParse(incoming);
  if (!checked.success) return;
  const store = getStore();
  if (applyExternalPrefs(store, checked.data, false)) {
    emit(store, false);
  }
}

function commitPrefsUpdate(next: SidebarWorkspacesPrefs): void {
  const store = getStore();
  store.touchedInSession = true;
  if (prefsEqual(store.prefs, next)) return;
  store.prefs = clonePrefs(next);
  emit(store, true);
  flushWebStorage(store);
}

export function setWorkspacesDrawerOpen(open: boolean): void {
  const current = getStore().prefs;
  commitPrefsUpdate({
    ...current,
    workspacesOpen: open,
  });
}

export function toggleWorkspacesDrawer(): void {
  const current = getStore().prefs;
  commitPrefsUpdate({
    ...current,
    workspacesOpen: !current.workspacesOpen,
  });
}

export function toggleWorkspaceBucket(key: WorkspaceStatusBucketKey): void {
  const current = getStore().prefs;
  commitPrefsUpdate({
    ...current,
    expandedBuckets: {
      ...current.expandedBuckets,
      [key]: !current.expandedBuckets[key],
    },
  });
}

export function toggleDoneTimeGroup(key: DoneWorkspaceTimeGroupKey): void {
  const current = getStore().prefs;
  commitPrefsUpdate({
    ...current,
    collapsedDoneTimeGroups: {
      ...current.collapsedDoneTimeGroups,
      [key]: !current.collapsedDoneTimeGroups[key],
    },
  });
}

export function useSidebarWorkspacesPrefs(): SidebarWorkspacesPrefs {
  return useSyncExternalStore(
    subscribeSidebarPrefs,
    getSidebarWorkspacesPrefs,
    getSidebarWorkspacesPrefs,
  );
}

export function attachWebSidebarPrefsLifecycle(
  adapter: WebSidebarPrefsStorageAdapter,
): () => void {
  const store = getStore();
  store.webAdapter = adapter;
  if (!store.webHydrated && adapter.isWeb()) {
    store.webHydrated = true;
    const parsed = parseRawPrefs(adapter.readRaw());
    if (parsed && applyExternalPrefs(store, parsed, false)) {
      emit(store, false);
    }
  }
  store.webLifecycleRefs += 1;
  if (store.webLifecycleRefs === 1 && adapter.isWeb()) {
    store.webLifecycleCleanup = adapter.registerLifecycle({
      onFlush: () => flushWebStorage(store),
      onStorageChange: (raw) => {
        const parsed = parseRawPrefs(raw);
        if (parsed && applyExternalPrefs(store, parsed, true)) {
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
      flushWebStorage(store);
      store.webLifecycleCleanup?.();
      store.webLifecycleCleanup = null;
    }
  };
}

export function resetSidebarPrefsStoreForTests(
  overrides: { webAdapter?: WebSidebarPrefsStorageAdapter | null } = {},
): void {
  const prev = sharedGlobal[STORE_KEY];
  prev?.webLifecycleCleanup?.();
  const next = createInitialState();
  if (overrides.webAdapter !== undefined) {
    next.webAdapter = overrides.webAdapter;
  }
  sharedGlobal[STORE_KEY] = next;
}
