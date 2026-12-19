import { useSettings } from "@getpaseo/plugin/client";
import { useEffect, useRef, useState } from "react";
import { Platform } from "react-native";
import { draftsDeviceSettings } from "../shared/drafts";
import { inboxSnapshotDeviceSettings } from "../shared/inbox-cache";
import { sidebarPrefsDeviceSettings } from "../shared/workspace-sidebar-groups";
import {
  exportDeviceInboxCache,
  getSnapshotCacheDirtyVersion,
  hydrateDeviceInboxCache,
  subscribeCrossHostStore,
} from "./cross-host-store";
import {
  exportDeviceDraftsCache,
  getDraftLocalDirtyVersion,
  mergeDeviceCacheSnapshot,
  subscribeDraftStore,
} from "./draft-store";
import {
  exportSidebarWorkspacesPrefs,
  getSidebarPrefsDirtyVersion,
  hydrateDeviceSidebarWorkspacesPrefs,
  subscribeSidebarPrefs,
} from "./sidebar-prefs-store";

const LEADER_KEY = Symbol.for("paseo-ask-inbox.native-draft-leader.v1");
const NATIVE_SAVE_DEBOUNCE_MS = 250;
const NATIVE_SNAPSHOT_SAVE_DEBOUNCE_MS = 400;

interface LeaderState {
  activeToken: symbol | null;
  waiters: Set<() => void>;
}

const sharedGlobal = globalThis as typeof globalThis & {
  [LEADER_KEY]?: LeaderState;
};

function getLeaderState(): LeaderState {
  if (!sharedGlobal[LEADER_KEY]) {
    sharedGlobal[LEADER_KEY] = { activeToken: null, waiters: new Set() };
  }
  return sharedGlobal[LEADER_KEY];
}

function useNativeDraftLeader(): boolean {
  const tokenRef = useRef<symbol | null>(null);
  if (tokenRef.current === null) {
    tokenRef.current = Symbol("native-draft-bridge");
  }
  const token = tokenRef.current;

  const [isLeader, setIsLeader] = useState(() => {
    const state = getLeaderState();
    if (state.activeToken === null) {
      state.activeToken = token;
      return true;
    }
    return state.activeToken === token;
  });

  useEffect(() => {
    const state = getLeaderState();
    const tryClaim = () => {
      if (state.activeToken === null) {
        state.activeToken = token;
        setIsLeader(true);
      } else {
        setIsLeader(state.activeToken === token);
      }
    };
    tryClaim();
    state.waiters.add(tryClaim);
    return () => {
      state.waiters.delete(tryClaim);
      if (state.activeToken === token) {
        state.activeToken = null;
        for (const notify of state.waiters) notify();
      }
    };
  }, [token]);

  return isLeader;
}

function NativeDeviceDraftBridgeLeader() {
  const settings = useSettings(draftsDeviceSettings);
  const hydratedRef = useRef(false);
  const inFlightRef = useRef(false);
  const queuedRef = useRef(false);
  const lastSavedVersionRef = useRef(0);
  const latestSettingsRef = useRef(settings);
  latestSettingsRef.current = settings;

  useEffect(() => {
    if (settings.status === "ready" && !hydratedRef.current) {
      hydratedRef.current = true;
      mergeDeviceCacheSnapshot(settings.values);
    }
  }, [settings]);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    let disposed = false;

    const runSave = async (allowAfterDispose = false) => {
      if (disposed && !allowAfterDispose) return;
      const current = latestSettingsRef.current;
      if (current.status !== "ready") return;
      const targetVersion = getDraftLocalDirtyVersion();
      if (targetVersion === lastSavedVersionRef.current) return;

      if (inFlightRef.current) {
        queuedRef.current = true;
        return;
      }

      inFlightRef.current = true;
      try {
        const snapshot = exportDeviceDraftsCache();
        const saved = await current.save(snapshot, current.revision);
        if (saved) {
          lastSavedVersionRef.current = targetVersion;
        } else {
          await current.reload();
          const refreshed = latestSettingsRef.current;
          if ((!disposed || allowAfterDispose) && refreshed.status === "ready") {
            mergeDeviceCacheSnapshot(refreshed.values);
            const retried = await refreshed.save(exportDeviceDraftsCache(), refreshed.revision);
            if (retried) {
              lastSavedVersionRef.current = getDraftLocalDirtyVersion();
            }
          }
        }
      } catch {
      } finally {
        inFlightRef.current = false;
        if (!disposed && queuedRef.current) {
          queuedRef.current = false;
          void runSave();
        }
      }
    };

    const scheduleSave = () => {
      if (disposed) return;
      if (getDraftLocalDirtyVersion() === lastSavedVersionRef.current) return;
      if (timer !== null) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        void runSave();
      }, NATIVE_SAVE_DEBOUNCE_MS);
    };

    const unsubscribe = subscribeDraftStore(scheduleSave);
    if (settings.status === "ready") {
      scheduleSave();
    }

    return () => {
      disposed = true;
      unsubscribe();
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
        void runSave(true);
      }
    };
  }, [settings.status]);

  return null;
}

function NativeDeviceSnapshotBridgeLeader() {
  const settings = useSettings(inboxSnapshotDeviceSettings);
  const hydratedRef = useRef(false);
  const resetAttemptedRef = useRef(false);
  const inFlightRef = useRef(false);
  const queuedRef = useRef(false);
  const lastSavedVersionRef = useRef(0);
  const latestSettingsRef = useRef(settings);
  latestSettingsRef.current = settings;

  useEffect(() => {
    if (settings.status === "ready" && !hydratedRef.current) {
      hydratedRef.current = true;
      hydrateDeviceInboxCache(settings.values);
    } else if (settings.status === "invalid" && !resetAttemptedRef.current) {
      resetAttemptedRef.current = true;
      void settings.reset().catch(() => {});
    }
  }, [settings]);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    let disposed = false;

    const runSave = async (allowAfterDispose = false) => {
      if (disposed && !allowAfterDispose) return;
      const current = latestSettingsRef.current;
      if (current.status !== "ready") return;
      const targetVersion = getSnapshotCacheDirtyVersion();
      if (targetVersion === lastSavedVersionRef.current) return;

      if (inFlightRef.current) {
        queuedRef.current = true;
        return;
      }

      inFlightRef.current = true;
      try {
        const cache = exportDeviceInboxCache();
        const saved = await current.save(cache, current.revision);
        if (saved) {
          lastSavedVersionRef.current = targetVersion;
        } else {
          await current.reload();
          const refreshed = latestSettingsRef.current;
          if ((!disposed || allowAfterDispose) && refreshed.status === "ready") {
            hydrateDeviceInboxCache(refreshed.values);
            const retryVersion = getSnapshotCacheDirtyVersion();
            const retried = await refreshed.save(exportDeviceInboxCache(), refreshed.revision);
            if (retried) {
              lastSavedVersionRef.current = retryVersion;
            }
          }
        }
      } catch {
      } finally {
        inFlightRef.current = false;
        if (!disposed && queuedRef.current) {
          queuedRef.current = false;
          void runSave();
        }
      }
    };

    const scheduleSave = (flushNow = false) => {
      if (disposed) return;
      if (getSnapshotCacheDirtyVersion() === lastSavedVersionRef.current) return;
      if (timer !== null) clearTimeout(timer);
      if (flushNow) {
        timer = null;
        void runSave();
        return;
      }
      timer = setTimeout(() => {
        timer = null;
        void runSave();
      }, NATIVE_SNAPSHOT_SAVE_DEBOUNCE_MS);
    };

    const unsubscribe = subscribeCrossHostStore(scheduleSave);
    if (settings.status === "ready") {
      scheduleSave(true);
    }

    return () => {
      disposed = true;
      unsubscribe();
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
        void runSave(true);
      }
    };
  }, [settings.status]);

  return null;
}

function NativeDeviceSidebarPrefsBridgeLeader() {
  const settings = useSettings(sidebarPrefsDeviceSettings);
  const hydratedRef = useRef(false);
  const resetAttemptedRef = useRef(false);
  const inFlightRef = useRef(false);
  const queuedRef = useRef(false);
  const lastSavedVersionRef = useRef(0);
  const latestSettingsRef = useRef(settings);
  latestSettingsRef.current = settings;

  useEffect(() => {
    if (settings.status === "ready" && !hydratedRef.current) {
      hydratedRef.current = true;
      hydrateDeviceSidebarWorkspacesPrefs(settings.values);
    } else if (settings.status === "invalid" && !resetAttemptedRef.current) {
      resetAttemptedRef.current = true;
      void settings.reset().catch(() => {});
    }
  }, [settings]);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    let disposed = false;

    const runSave = async (allowAfterDispose = false) => {
      if (disposed && !allowAfterDispose) return;
      const current = latestSettingsRef.current;
      if (current.status !== "ready") return;
      const targetVersion = getSidebarPrefsDirtyVersion();
      if (targetVersion === lastSavedVersionRef.current) return;

      if (inFlightRef.current) {
        queuedRef.current = true;
        return;
      }

      inFlightRef.current = true;
      try {
        const snapshot = exportSidebarWorkspacesPrefs();
        const saved = await current.save(snapshot, current.revision);
        if (saved) {
          lastSavedVersionRef.current = targetVersion;
        } else {
          await current.reload();
          const refreshed = latestSettingsRef.current;
          if ((!disposed || allowAfterDispose) && refreshed.status === "ready") {
            const retried = await refreshed.save(
              exportSidebarWorkspacesPrefs(),
              refreshed.revision,
            );
            if (retried) {
              lastSavedVersionRef.current = getSidebarPrefsDirtyVersion();
            }
          }
        }
      } catch {
      } finally {
        inFlightRef.current = false;
        if (!disposed && queuedRef.current) {
          queuedRef.current = false;
          void runSave();
        }
      }
    };

    const scheduleSave = () => {
      if (disposed) return;
      if (getSidebarPrefsDirtyVersion() === lastSavedVersionRef.current) return;
      if (timer !== null) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        void runSave();
      }, NATIVE_SAVE_DEBOUNCE_MS);
    };

    const unsubscribe = subscribeSidebarPrefs(scheduleSave);
    if (settings.status === "ready") {
      scheduleSave();
    }

    return () => {
      disposed = true;
      unsubscribe();
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
        void runSave(true);
      }
    };
  }, [settings.status]);

  return null;
}

function NativeDeviceDraftBridgeGate() {
  const isLeader = useNativeDraftLeader();
  if (!isLeader) return null;
  return (
    <>
      <NativeDeviceDraftBridgeLeader />
      <NativeDeviceSnapshotBridgeLeader />
      <NativeDeviceSidebarPrefsBridgeLeader />
    </>
  );
}

export function NativeDeviceDraftBridge() {
  if (Platform.OS === "web") return null;
  return <NativeDeviceDraftBridgeGate />;
}
