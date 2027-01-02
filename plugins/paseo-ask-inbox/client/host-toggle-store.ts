import { useCallback, useSyncExternalStore } from "react";

export interface HostToggleStorageAdapter {
  readonly readRaw: () => string | null;
  readonly writeRaw: (serialized: string) => void;
}

interface HostToggleState {
  enabledByHost: Map<string, boolean>;
  userOverriddenHosts: Set<string>;
  listeners: Set<() => void>;
  storage: HostToggleStorageAdapter | null;
  hydratedFromStorage: boolean;
}

export interface HostToggleStore {
  attachStorage(adapter: HostToggleStorageAdapter): void;
  subscribe(listener: () => void): () => void;
  isEnabled(serverId: string): boolean;
  useEnabled(serverId: string): boolean;
  setByUser(serverId: string, enabled: boolean): void;
  syncFromHost(serverId: string, enabled: boolean): void;
  resetForTests(): void;
}

function createInitialState(): HostToggleState {
  return {
    enabledByHost: new Map(),
    userOverriddenHosts: new Set(),
    listeners: new Set(),
    storage: null,
    hydratedFromStorage: false,
  };
}

/**
 * A per-host display setting that is on until turned off. Every host's copy of this bundle shares
 * the state behind `globalKey`, so its shape is a contract between plugin versions.
 */
export function createHostToggleStore(globalKey: string): HostToggleStore {
  const key = Symbol.for(globalKey);
  const shared = globalThis as typeof globalThis & { [key: symbol]: HostToggleState | undefined };

  function getState(): HostToggleState {
    const state = (shared[key] ??= createInitialState());
    hydrateFromStorage(state);
    return state;
  }

  function hydrateFromStorage(state: HostToggleState): void {
    if (state.hydratedFromStorage || !state.storage) return;
    state.hydratedFromStorage = true;
    const raw = state.storage.readRaw();
    if (!raw) return;
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
      for (const [hostId, value] of Object.entries(parsed as Record<string, unknown>)) {
        if (hostId && typeof value === "boolean" && !state.enabledByHost.has(hostId)) {
          state.enabledByHost.set(hostId, value);
        }
      }
    } catch {
      // Ignore malformed local cache; authoritative host settings will overwrite it.
    }
  }

  function persistToStorage(state: HostToggleState): void {
    try {
      state.storage?.writeRaw(JSON.stringify(Object.fromEntries(state.enabledByHost)));
    } catch {
      // Ignore storage quota/privacy failures; host settings remain authoritative.
    }
  }

  function subscribe(listener: () => void): () => void {
    const { listeners } = getState();
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  function isEnabled(serverId: string): boolean {
    return !serverId || getState().enabledByHost.get(serverId) !== false;
  }

  function apply(serverId: string, enabled: boolean, source: "sync" | "user"): void {
    if (!serverId) return;
    const state = getState();
    if (source === "sync" && state.userOverriddenHosts.has(serverId)) return;
    if (source === "user") state.userOverriddenHosts.add(serverId);
    const changed = isEnabled(serverId) !== enabled;
    state.enabledByHost.set(serverId, enabled);
    persistToStorage(state);
    if (!changed) return;
    for (const listener of state.listeners) {
      try {
        listener();
      } catch {
        // Keep independent subscribers isolated.
      }
    }
  }

  return {
    attachStorage(adapter) {
      const state = getState();
      state.storage = adapter;
      state.hydratedFromStorage = false;
      hydrateFromStorage(state);
    },
    subscribe,
    isEnabled,
    useEnabled(serverId) {
      const read = useCallback(() => isEnabled(serverId), [serverId]);
      return useSyncExternalStore(subscribe, read, read);
    },
    setByUser: (serverId, enabled) => apply(serverId, enabled, "user"),
    syncFromHost: (serverId, enabled) => apply(serverId, enabled, "sync"),
    resetForTests() {
      shared[key] = createInitialState();
    },
  };
}
