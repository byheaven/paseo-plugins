import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import type { TrackedAutoResumeEntry } from "../shared/auto-resume";
import type { TrackedErrorRetryEntry } from "../shared/error-retry";
import {
  compareRecoveryUrgency,
  mergeRecoveryEntries,
  type TrackedRecoveryEntry,
} from "./recovery-model";

export interface RecoveryStore {
  subscribe(listener: () => void): () => void;
  getSnapshot(): readonly TrackedRecoveryEntry[];
  setQuotaEntries(entries: readonly TrackedAutoResumeEntry[]): void;
  setErrorRetryEntries(entries: readonly TrackedErrorRetryEntry[]): void;
  clear(): void;
}

/** One store per plugin instance, so several hosts never share recovery state. */
export function createRecoveryStore(): RecoveryStore {
  let quota: readonly TrackedAutoResumeEntry[] = [];
  let errorRetry: readonly TrackedErrorRetryEntry[] = [];
  let merged: readonly TrackedRecoveryEntry[] = [];
  const listeners = new Set<() => void>();

  const publish = () => {
    merged = mergeRecoveryEntries(quota, errorRetry);
    for (const listener of listeners) listener();
  };

  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: () => merged,
    setQuotaEntries(entries) {
      if (entries === quota) return;
      quota = entries;
      publish();
    },
    setErrorRetryEntries(entries) {
      if (entries === errorRetry) return;
      errorRetry = entries;
      publish();
    },
    clear() {
      quota = [];
      errorRetry = [];
      publish();
    },
  };
}

function useRecoverySnapshot(store: RecoveryStore): readonly TrackedRecoveryEntry[] {
  return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
}

export function useAgentRecovery(store: RecoveryStore, agentId: string): TrackedRecoveryEntry | null {
  const snapshot = useRecoverySnapshot(store);
  return useMemo(
    () => (agentId ? (snapshot.find((entry) => entry.agentId === agentId) ?? null) : null),
    [snapshot, agentId],
  );
}

export function useWorkspaceRecoveries(
  store: RecoveryStore,
  workspaceId: string,
): TrackedRecoveryEntry[] {
  const snapshot = useRecoverySnapshot(store);
  return useMemo(
    () =>
      snapshot.filter((entry) => entry.workspaceId === workspaceId).sort(compareRecoveryUrgency),
    [snapshot, workspaceId],
  );
}

/** Wall-clock milliseconds that refresh every `intervalMs`; static when the interval is 0. */
export function useNow(intervalMs: number): number {
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    if (!intervalMs) return;
    setNowMs(Date.now());
    const timer = setInterval(() => setNowMs(Date.now()), intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs]);
  return nowMs;
}
