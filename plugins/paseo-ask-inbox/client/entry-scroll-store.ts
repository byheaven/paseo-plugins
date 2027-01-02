import { useCallback, useSyncExternalStore } from "react";

const ENTRY_SCROLL_STORE_KEY = Symbol.for("paseo-ask-inbox.entry-scroll-store.v1");

export interface EntryScrollStorageAdapter {
  readonly readRaw: () => string | null;
  readonly writeRaw: (serialized: string) => void;
}

interface EntryScrollStoreState {
  readonly enabledByHost: Map<string, boolean>;
  readonly userOverriddenHosts: Set<string>;
  readonly listeners: Set<() => void>;
  storage: EntryScrollStorageAdapter | null;
  hydratedFromStorage: boolean;
}

function createInitialState(): EntryScrollStoreState {
  return {
    enabledByHost: new Map(),
    userOverriddenHosts: new Set(),
    listeners: new Set(),
    storage: null,
    hydratedFromStorage: false,
  };
}

function hydrateFromStorage(store: EntryScrollStoreState): void {
  if (store.hydratedFromStorage || !store.storage) return;
  store.hydratedFromStorage = true;
  const raw = store.storage.readRaw();
  if (!raw) return;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
    for (const [hostId, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (hostId && typeof value === "boolean" && !store.enabledByHost.has(hostId)) {
        store.enabledByHost.set(hostId, value);
      }
    }
  } catch {
    // Ignore malformed local cache; authoritative host settings will overwrite it.
  }
}

function persistToStorage(store: EntryScrollStoreState): void {
  if (!store.storage) return;
  const snapshot: Record<string, boolean> = {};
  for (const [hostId, enabled] of store.enabledByHost) {
    snapshot[hostId] = enabled;
  }
  try {
    store.storage.writeRaw(JSON.stringify(snapshot));
  } catch {
    // Ignore storage quota/privacy failures; host settings remain authoritative.
  }
}

export function attachEntryScrollStorage(adapter: EntryScrollStorageAdapter): void {
  const store = getStore();
  store.storage = adapter;
  store.hydratedFromStorage = false;
  hydrateFromStorage(store);
}

function getStore(): EntryScrollStoreState {
  const g = globalThis as typeof globalThis & {
    [ENTRY_SCROLL_STORE_KEY]?: EntryScrollStoreState;
  };
  g[ENTRY_SCROLL_STORE_KEY] ??= createInitialState();
  return g[ENTRY_SCROLL_STORE_KEY];
}

function emit(store: EntryScrollStoreState): void {
  for (const listener of store.listeners) {
    try {
      listener();
    } catch {
      // Keep independent subscribers isolated.
    }
  }
}

export function subscribeEntryScrollStore(listener: () => void): () => void {
  const store = getStore();
  store.listeners.add(listener);
  return () => {
    store.listeners.delete(listener);
  };
}

export function isScrollToLatestReplyTopEnabled(serverId: string): boolean {
  if (!serverId) return true;
  const store = getStore();
  hydrateFromStorage(store);
  return store.enabledByHost.get(serverId) !== false;
}

export function useScrollToLatestReplyTopEnabled(serverId: string): boolean {
  const read = useCallback(() => isScrollToLatestReplyTopEnabled(serverId), [serverId]);
  return useSyncExternalStore(subscribeEntryScrollStore, read, read);
}

function applyHostEnabledState(
  serverId: string,
  enabled: boolean,
  source: "sync" | "user",
): void {
  if (!serverId) return;
  const store = getStore();
  hydrateFromStorage(store);
  if (source === "sync" && store.userOverriddenHosts.has(serverId)) return;
  if (source === "user") store.userOverriddenHosts.add(serverId);
  const changed = isScrollToLatestReplyTopEnabled(serverId) !== enabled;
  store.enabledByHost.set(serverId, enabled);
  persistToStorage(store);
  if (changed) emit(store);
}

export function setScrollToLatestReplyTopEnabled(serverId: string, enabled: boolean): void {
  applyHostEnabledState(serverId, enabled, "user");
}

export function syncScrollToLatestReplyTopEnabled(serverId: string, enabled: boolean): void {
  applyHostEnabledState(serverId, enabled, "sync");
}

export function resetEntryScrollStoreForTests(): void {
  const g = globalThis as typeof globalThis & {
    [ENTRY_SCROLL_STORE_KEY]?: EntryScrollStoreState;
  };
  g[ENTRY_SCROLL_STORE_KEY] = createInitialState();
}
