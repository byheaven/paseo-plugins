import type { PluginClientContext } from "@getpaseo/plugin/client";
import { useSyncExternalStore } from "react";
import {
  idleCompactDashboardRpc,
  idleCompactSweepRpc,
  type DashboardRange,
  type HostDashboardSnapshot,
} from "../shared/config";

export interface RegisteredHostBridge {
  readonly hostId: string;
  readonly label: string;
  readonly fetchDashboard: (range: DashboardRange, allowPending?: boolean) => Promise<HostDashboardSnapshot | { pending: true }>;
  readonly runSweep: () => Promise<{ checked: number; triggered: number }>;
}

const BRIDGE_KEY = Symbol.for("paseo-idle-compact.rpc-bridge.v1");

interface SharedBridgeState {
  hosts: Map<string, RegisteredHostBridge>;
  listeners: Set<() => void>;
  cachedList: readonly RegisteredHostBridge[];
}

const sharedGlobal = globalThis as typeof globalThis & {
  [BRIDGE_KEY]?: SharedBridgeState;
};

const sharedState: SharedBridgeState =
  sharedGlobal[BRIDGE_KEY] ??
  (sharedGlobal[BRIDGE_KEY] = {
    hosts: new Map<string, RegisteredHostBridge>(),
    listeners: new Set<() => void>(),
    cachedList: [],
  });

function notifyBridgeChange(): void {
  sharedState.cachedList = [...sharedState.hosts.values()].sort((a, b) =>
    a.label.localeCompare(b.label),
  );
  for (const listener of sharedState.listeners) {
    listener();
  }
}

const HOST_REGISTER_BACKOFF_MS = [1_000, 2_000, 4_000, 8_000, 15_000] as const;

export function connectIdleCompactHostBridge(
  client: PluginClientContext,
  options: { backoffMs?: readonly number[] } = {},
): () => void {
  const backoff = options.backoffMs ?? HOST_REGISTER_BACKOFF_MS;
  let hostId: string | null = null;
  let registeredEntry: RegisteredHostBridge | null = null;
  let disposed = false;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let attempt = 0;

  const register = (id: string, label: string) => {
    if (disposed) return;
    hostId = id;
    const entry: RegisteredHostBridge = {
      hostId: id,
      label,
      fetchDashboard: (range, allowPending) => client.rpc(idleCompactDashboardRpc, { range, allowPending }),
      runSweep: () => client.rpc(idleCompactSweepRpc, {}),
    };
    registeredEntry = entry;
    sharedState.hosts.set(id, entry);
    notifyBridgeChange();
  };

  const scheduleRetry = () => {
    if (disposed || hostId !== null || retryTimer !== null) return;
    const delay = backoff[Math.min(attempt, backoff.length - 1)] ?? 15_000;
    attempt += 1;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      probeHost();
    }, delay);
  };

  const probeHost = () => {
    if (disposed || hostId !== null) return;
    void client.paseo.hosts
      .list()
      .then(({ self }) => {
        if (disposed) return;
        if (self?.serverId) {
          register(self.serverId, self.label || self.serverId);
          return;
        }
        scheduleRetry();
      })
      .catch(() => {
        scheduleRetry();
      });
  };

  probeHost();

  return () => {
    disposed = true;
    if (retryTimer !== null) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    if (hostId && registeredEntry && sharedState.hosts.get(hostId) === registeredEntry) {
      sharedState.hosts.delete(hostId);
      notifyBridgeChange();
    }
  };
}

function subscribeBridge(listener: () => void): () => void {
  sharedState.listeners.add(listener);
  return () => {
    sharedState.listeners.delete(listener);
  };
}

function getBridgeList(): readonly RegisteredHostBridge[] {
  return sharedState.cachedList;
}

export function useRegisteredHostBridges(): readonly RegisteredHostBridge[] {
  return useSyncExternalStore(subscribeBridge, getBridgeList, getBridgeList);
}
