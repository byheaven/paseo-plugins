import { useSyncExternalStore } from "react";
import {
  formatBadgeLabel,
  type AutoResumeState,
  type TrackedAutoResumeEntry,
} from "../shared/auto-resume";
import {
  formatErrorRetryBadgeLabel,
  type ErrorRetryState,
  type TrackedErrorRetryEntry,
} from "../shared/error-retry";

export type TrackedRecoveryEntry =
  | {
      kind: "quota";
      agentId: string;
      workspaceId: string | null;
      title: string;
      state: AutoResumeState;
    }
  | {
      kind: "error-retry";
      agentId: string;
      workspaceId: string | null;
      title: string;
      state: ErrorRetryState;
    };

let quotaEntries: readonly TrackedAutoResumeEntry[] = [];
let errorRetryEntries: readonly TrackedErrorRetryEntry[] = [];
let mergedEntries: readonly TrackedRecoveryEntry[] = [];
const listeners = new Set<() => void>();

function rebuildMerged(): void {
  const byAgent = new Map<string, TrackedRecoveryEntry>();
  for (const entry of errorRetryEntries) {
    byAgent.set(entry.agentId, {
      kind: "error-retry",
      agentId: entry.agentId,
      workspaceId: entry.workspaceId,
      title: entry.title,
      state: entry.state,
    });
  }
  for (const entry of quotaEntries) {
    byAgent.set(entry.agentId, {
      kind: "quota",
      agentId: entry.agentId,
      workspaceId: entry.workspaceId,
      title: entry.title,
      state: entry.state,
    });
  }
  mergedEntries = Array.from(byAgent.values());
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getRecoveryEntries(): readonly TrackedRecoveryEntry[] {
  return mergedEntries;
}

export function setAutoResumeEntries(next: readonly TrackedAutoResumeEntry[]): void {
  if (next === quotaEntries) return;
  quotaEntries = next;
  rebuildMerged();
}

export function setErrorRetryEntries(next: readonly TrackedErrorRetryEntry[]): void {
  if (next === errorRetryEntries) return;
  errorRetryEntries = next;
  rebuildMerged();
}

export function formatRecoveryBadgeLabel(entry: TrackedRecoveryEntry, nowMs: number): string {
  return entry.kind === "quota"
    ? formatBadgeLabel(entry.state, nowMs)
    : formatErrorRetryBadgeLabel(entry.state, nowMs);
}

export function recoveryVisualMeta(entry: TrackedRecoveryEntry): {
  icon: "Clock" | "Shuffle" | "RotateCw";
  tone: "info" | "warning";
  title: string;
} {
  if (entry.kind === "error-retry") {
    return {
      icon: "RotateCw",
      tone: entry.state.attempts >= 1 ? "warning" : "info",
      title: "自动重试",
    };
  }
  const isDelegated = entry.state.mode === "delegated";
  return {
    icon: isDelegated ? "Shuffle" : "Clock",
    tone: isDelegated ? "info" : "warning",
    title: "自动续跑",
  };
}

function entrySortRank(entry: TrackedRecoveryEntry): number {
  if (entry.kind === "error-retry") return 0;
  return entry.state.mode === "wait" ? 1 : 2;
}

function compareWorkspaceEntries(a: TrackedRecoveryEntry, b: TrackedRecoveryEntry): number {
  const rankDiff = entrySortRank(a) - entrySortRank(b);
  if (rankDiff !== 0) return rankDiff;
  const dueA = Date.parse(a.state.dueAt) || Number.MAX_SAFE_INTEGER;
  const dueB = Date.parse(b.state.dueAt) || Number.MAX_SAFE_INTEGER;
  return dueA - dueB;
}

export function useWorkspaceRecoveries(workspaceId: string): TrackedRecoveryEntry[] {
  const snapshot = useSyncExternalStore(subscribe, getRecoveryEntries, getRecoveryEntries);
  return snapshot
    .filter((entry) => entry.workspaceId === workspaceId)
    .sort(compareWorkspaceEntries);
}

export function useAgentRecovery(agentId: string): TrackedRecoveryEntry | null {
  const snapshot = useSyncExternalStore(subscribe, getRecoveryEntries, getRecoveryEntries);
  return snapshot.find((entry) => entry.agentId === agentId) ?? null;
}
