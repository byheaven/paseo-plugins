import type { PluginClientContext } from "@getpaseo/plugin/client";
import {
  idleCompactEventsSub,
  type StatusSnapshot,
} from "./shared/config";
import { createDashboardScreen } from "./client/dashboard-screen";
import { createCacheStatusPill, type SnapshotStore } from "./client/pill";
import { createAgentCompactPopover } from "./client/popover";
import { connectIdleCompactHostBridge } from "./client/rpc-bridge";
import { createIdleCompactSettings } from "./client/settings-screen";

function createSnapshotStore(client: PluginClientContext): {
  store: SnapshotStore;
  dispose: () => void;
} {
  let latest: StatusSnapshot | null = null;
  const listeners = new Set<() => void>();

  const sub = client.subscribe(idleCompactEventsSub, {}, (snapshot) => {
    latest = snapshot;
    for (const listener of listeners) {
      listener();
    }
  });

  return {
    store: {
      getSnapshot: () => latest,
      subscribe: (listener) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    },
    dispose: () => {
      sub.release();
      listeners.clear();
    },
  };
}

export default function contribute(client: PluginClientContext) {
  const disconnectBridge = connectIdleCompactHostBridge(client);
  const { store, dispose: disposeStore } = createSnapshotStore(client);

  const openDashboard = () => client.openScreen({ screenId: "overview" });
  const openSettings = () => client.openSettings("idle-compact");

  const PopoverContent = createAgentCompactPopover({
    openSettings,
  });

  const CacheStatusPill = createCacheStatusPill(store, PopoverContent);
  const DashboardScreen = createDashboardScreen(openSettings);
  const SettingsScreen = createIdleCompactSettings(openDashboard);

  const removePill = client.addComposerPillItem({
    id: "idle-compact-cache",
    title: "闲置压缩",
    Component: CacheStatusPill,
  });

  const removeScreen = client.addScreen({
    id: "overview",
    title: "Idle Compact",
    Component: DashboardScreen,
  });

  const removeSettings = client.addSettingsScreen({
    id: "idle-compact",
    title: "Idle Compact",
    icon: "Minimize2",
    Component: SettingsScreen,
  });

  const removeCommandOverview = client.addCommandCenterItem({
    id: "open-idle-compact-overview",
    title: "Idle Compact dashboard",
    icon: "BarChart3",
    context: "global",
    onSelect({ openScreen }) {
      openScreen({ screenId: "overview" });
    },
  });

  const removeCommandSettings = client.addCommandCenterItem({
    id: "open-idle-compact-settings",
    title: "Idle Compact settings",
    icon: "Settings",
    context: "global",
    onSelect({ openSettings: open }) {
      open("idle-compact");
    },
  });

  return () => {
    removeCommandSettings();
    removeCommandOverview();
    removeSettings();
    removeScreen();
    removePill();
    disposeStore();
    disconnectBridge();
  };
}
