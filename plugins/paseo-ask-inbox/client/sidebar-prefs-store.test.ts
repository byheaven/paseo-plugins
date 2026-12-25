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
        earlier: true,
      },
    });

    // Cross-tab storage sync updates live state cleanly (including legacy payloads with last_7_days).
    reloadedStorage.simulateExternalStorageChange(
      JSON.stringify({
        workspacesOpen: false,
        expandedBuckets: { running: false, done: true },
        collapsedDoneTimeGroups: {
          pinned: false,
          today: true,
          yesterday: false,
          last_7_days: true,
          earlier: true,
        },
      }),
    );
    expect(getSidebarWorkspacesPrefs().workspacesOpen).toBe(false);
    expect(getSidebarWorkspacesPrefs().expandedBuckets.running).toBe(false);
    expect(getSidebarWorkspacesPrefs().collapsedDoneTimeGroups.today).toBe(true);
    expect("last_7_days" in getSidebarWorkspacesPrefs().collapsedDoneTimeGroups).toBe(false);
    detach2();
  });

  test("hydrates legacy persisted prefs carrying collapsedDoneTimeGroups.last_7_days without crashing or leaking", () => {
    const legacyRaw = JSON.stringify({
      workspacesOpen: true,
      expandedBuckets: { running: true, done: true },
      collapsedDoneTimeGroups: {
        pinned: false,
        today: false,
        yesterday: true,
        last_7_days: true,
        earlier: false,
      },
    });
    const storage = createMemoryWebAdapter(legacyRaw);
    resetSidebarPrefsStoreForTests({ webAdapter: storage.adapter });
    const detach = attachWebSidebarPrefsLifecycle(storage.adapter);

    expect(getSidebarWorkspacesPrefs()).toEqual({
      workspacesOpen: true,
      expandedBuckets: { running: true, done: true },
      collapsedDoneTimeGroups: {
        pinned: false,
        today: false,
        yesterday: true,
        earlier: false,
      },
    });
    expect("last_7_days" in getSidebarWorkspacesPrefs().collapsedDoneTimeGroups).toBe(false);

    toggleDoneTimeGroup("earlier");
    const rewritten = JSON.parse(storage.readRaw() ?? "{}");
    expect("last_7_days" in (rewritten.collapsedDoneTimeGroups ?? {})).toBe(false);
    detach();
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
        last_7_days: true,
        earlier: false,
      },
    } as never);
    expect(getSidebarWorkspacesPrefs().workspacesOpen).toBe(false);
    expect(getSidebarWorkspacesPrefs().collapsedDoneTimeGroups.yesterday).toBe(true);
    expect("last_7_days" in getSidebarWorkspacesPrefs().collapsedDoneTimeGroups).toBe(false);

    toggleWorkspacesDrawer();
    hydrateDeviceSidebarWorkspacesPrefs({
      workspacesOpen: false,
      expandedBuckets: { running: true, done: false },
      collapsedDoneTimeGroups: {
        pinned: false,
        today: false,
        yesterday: false,
        earlier: false,
      },
    });
    // Manual in-session toggle wins over late hydration.
    expect(getSidebarWorkspacesPrefs().workspacesOpen).toBe(true);
  });
});
