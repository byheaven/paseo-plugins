import { afterEach, describe, expect, test } from "bun:test";
import {
  attachWebSidebarPrefsLifecycle,
  getSidebarWorkspacesPrefs,
  hydrateDeviceSidebarWorkspacesPrefs,
  resetSidebarPrefsStoreForTests,
  toggleDoneTimeGroup,
  toggleWorkspaceBucket,
  toggleWorkspacesDrawer,
  type WebSidebarPrefsStorageAdapter,
} from "./sidebar-prefs-store";

function createMemoryWebAdapter(initialRaw: string | null = null) {
  let raw = initialRaw;
  let onStorageChange: ((next: string | null) => void) | null = null;
  const adapter: WebSidebarPrefsStorageAdapter = {
    isWeb: () => true,
    readRaw: () => raw,
    writeRaw: (next) => {
      raw = next;
    },
    registerLifecycle: (handlers) => {
      onStorageChange = handlers.onStorageChange;
      return () => {
        onStorageChange = null;
      };
    },
  };
  return {
    adapter,
    readRaw: () => raw,
    simulateExternalStorageChange: (next: string | null) => {
      raw = next;
      onStorageChange?.(next);
    },
  };
}

afterEach(() => {
  resetSidebarPrefsStoreForTests();
});

describe("sidebar-prefs-store", () => {
  test("defaults outer Workspaces open with only running expanded, preserves manual fold states across drawer toggle and reload", () => {
    const storage = createMemoryWebAdapter();
    resetSidebarPrefsStoreForTests({ webAdapter: storage.adapter });
    const detach1 = attachWebSidebarPrefsLifecycle(storage.adapter);

    expect(getSidebarWorkspacesPrefs()).toEqual({
      workspacesOpen: true,
      expandedBuckets: { running: true, done: false },
      collapsedDoneTimeGroups: {
        pinned: false,
        today: false,
        yesterday: false,
        last_7_days: false,
        earlier: false,
      },
    });

    toggleWorkspaceBucket("done");
    toggleDoneTimeGroup("earlier");
    toggleWorkspacesDrawer();
    // Closing the outer drawer must never wipe inner bucket or time-group states.
    expect(getSidebarWorkspacesPrefs()).toEqual({
      workspacesOpen: false,
      expandedBuckets: { running: true, done: true },
      collapsedDoneTimeGroups: {
        pinned: false,
        today: false,
        yesterday: false,
        last_7_days: false,
        earlier: true,
      },
    });

    toggleWorkspacesDrawer();
    expect(getSidebarWorkspacesPrefs().workspacesOpen).toBe(true);
    expect(getSidebarWorkspacesPrefs().expandedBuckets.done).toBe(true);
    expect(getSidebarWorkspacesPrefs().collapsedDoneTimeGroups.earlier).toBe(true);

    const persistedRaw = storage.readRaw();
    expect(persistedRaw).not.toBeNull();
    detach1();

    // Simulate full app reload from persisted storage.
    const reloadedStorage = createMemoryWebAdapter(persistedRaw);
    resetSidebarPrefsStoreForTests({ webAdapter: reloadedStorage.adapter });
    const detach2 = attachWebSidebarPrefsLifecycle(reloadedStorage.adapter);

    expect(getSidebarWorkspacesPrefs()).toEqual({
      workspacesOpen: true,
      expandedBuckets: { running: true, done: true },
      collapsedDoneTimeGroups: {
        pinned: false,
        today: false,
        yesterday: false,
        last_7_days: false,
        earlier: true,
      },
    });

    // Cross-tab storage sync updates live state cleanly.
    reloadedStorage.simulateExternalStorageChange(
      JSON.stringify({
        workspacesOpen: false,
        expandedBuckets: { running: false, done: true },
        collapsedDoneTimeGroups: {
          pinned: false,
          today: true,
          yesterday: false,
          last_7_days: false,
          earlier: true,
        },
      }),
    );
    expect(getSidebarWorkspacesPrefs().workspacesOpen).toBe(false);
    expect(getSidebarWorkspacesPrefs().expandedBuckets.running).toBe(false);
    expect(getSidebarWorkspacesPrefs().collapsedDoneTimeGroups.today).toBe(true);
    detach2();
  });

  test("hydrates native device settings without clobbering manual in-session toggles", () => {
    resetSidebarPrefsStoreForTests({ webAdapter: null });
    hydrateDeviceSidebarWorkspacesPrefs({
      workspacesOpen: false,
      expandedBuckets: { running: true, done: true },
      collapsedDoneTimeGroups: {
        pinned: false,
        today: false,
        yesterday: true,
        last_7_days: false,
        earlier: false,
      },
    });
    expect(getSidebarWorkspacesPrefs().workspacesOpen).toBe(false);
    expect(getSidebarWorkspacesPrefs().collapsedDoneTimeGroups.yesterday).toBe(true);

    toggleWorkspacesDrawer();
    hydrateDeviceSidebarWorkspacesPrefs({
      workspacesOpen: false,
      expandedBuckets: { running: true, done: false },
      collapsedDoneTimeGroups: {
        pinned: false,
        today: false,
        yesterday: false,
        last_7_days: false,
        earlier: false,
      },
    });
    // Manual in-session toggle wins over late hydration.
    expect(getSidebarWorkspacesPrefs().workspacesOpen).toBe(true);
  });
});
