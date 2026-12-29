import { useSyncExternalStore } from "react";
import type {
  HostProjectOverviewSnapshot,
  OverviewProject,
  QuickCaptureItem,
} from "../shared/project-overview";

export interface CrossHostOverviewState {
  readonly enabled: boolean;
  readonly isLoading: boolean;
  readonly primaryHostId: string | null;
  readonly activeHostId: string | null;
  readonly activeHostLabel: string | null;
  readonly writeMode: "primary" | "replica" | "readonly";
  readonly captureDispatchMode: "immediate" | "scheduled";
  readonly timeZone?: string;
  readonly supportsGoalConfirmBatch?: boolean;
  readonly canWrite: boolean;
  readonly recoveryReady: boolean;
  readonly primaryOfflineReadOnly: boolean;
  readonly multiPrimaryConflict: boolean;
  readonly revision: string;
  readonly humanRevision: string;
  readonly projects: readonly OverviewProject[];
  readonly recentCaptures: readonly QuickCaptureItem[];
  readonly captureStatusUnavailable: boolean;
  readonly pendingCaptureCount: number;
  readonly nextPendingCaptureRetryAtMs?: number;
  readonly overviewError?: string;
  readonly fetchedAtMs: number;
}

// Mounted v2 readers dereference both fields before a new host's first snapshot.
const AWAITING_SNAPSHOT = { enabled: false, fetchedAtMs: 0 } as const;

interface HostOverviewSlot {
  readonly serverId: string;
  readonly snapshot: HostProjectOverviewSnapshot | typeof AWAITING_SNAPSHOT | null;
  readonly receivedAtMs: number;
  readonly online: boolean;
  readonly reported?: boolean;
  readonly unsupported?: boolean;
  readonly registration: number;
  readonly connection?: number;
}

type LegacyOverviewState = Omit<
  CrossHostOverviewState,
  "recoveryReady" | "pendingCaptureCount" | "captureStatusUnavailable"
>;

interface OverviewStoreInternals {
  readonly slots: Map<string, HostOverviewSlot>;
  readonly pendingConnections: Set<number>;
  readonly listeners: Set<() => void>;
  cachedState: CrossHostOverviewState | LegacyOverviewState | null;
}

type SharedOverviewStore = OverviewStoreInternals | Omit<OverviewStoreInternals, "pendingConnections">;
const STORE_KEY = Symbol.for("paseo-ask-inbox.overview-store.v2");
const g = globalThis as typeof globalThis & { [STORE_KEY]?: SharedOverviewStore };

function getInternals(): OverviewStoreInternals {
  const store = g[STORE_KEY];
  if (store && "pendingConnections" in store) return store;
  return (g[STORE_KEY] = Object.assign(
    store ?? { slots: new Map(), listeners: new Set<() => void>(), cachedState: null },
    { pendingConnections: new Set<number>() },
  ));
}

function notify(): void {
  const s = getInternals();
  s.cachedState = null;
  for (const listener of s.listeners) {
    try {
      listener();
    } catch {
      // Isolate listener errors.
    }
  }
}

export function beginOverviewConnection(registration: number): void {
  const s = getInternals();
  if (s.pendingConnections.has(registration)) return;
  s.pendingConnections.add(registration);
  notify();
}

export function endOverviewConnection(registration: number): void {
  const s = getInternals();
  if (!s.pendingConnections.delete(registration)) return;
  notify();
}

export function registerOverviewHost(serverId: string, registration = 0): void {
  const cleanId = serverId?.trim();
  if (!cleanId || cleanId === "local") return;
  const s = getInternals();
  const prev = s.slots.get(cleanId);
  if (prev && registration > 0 && prev.registration > registration) return;
  if (prev && prev.registration === registration) return;
  s.slots.set(cleanId, {
    serverId: cleanId,
    snapshot: prev?.snapshot ?? AWAITING_SNAPSHOT,
    connection: prev?.connection,
    receivedAtMs: prev?.receivedAtMs ?? 0,
    online: true,
    reported: false,
    unsupported: false,
    registration: Math.max(registration, prev?.registration ?? 0),
  });
  notify();
}

export function markHostOverviewUnsupported(serverId: string, registration = 0): void {
  const cleanId = serverId?.trim();
  if (!cleanId || cleanId === "local") return;
  const s = getInternals();
  const prev = s.slots.get(cleanId);
  if (prev && registration > 0 && prev.registration > registration) return;
  s.slots.set(cleanId, {
    serverId: cleanId,
    snapshot: prev?.snapshot ?? AWAITING_SNAPSHOT,
    connection: prev?.connection,
    receivedAtMs: prev?.receivedAtMs ?? 0,
    online: prev?.online ?? true,
    reported: prev?.reported ?? false,
    unsupported: true,
    registration: Math.max(registration, prev?.registration ?? 0),
  });
  notify();
}

export function overviewConnection(serverId: string): number | undefined {
  const slot = getInternals().slots.get(serverId);
  return slot?.online && slot.reported ? slot.connection ?? 0 : undefined;
}

export function receiveHostOverviewSnapshot(
  snapshot: HostProjectOverviewSnapshot,
  registration = 0,
): boolean {
  // H12: Never accept empty or placeholder serverIds.
  const serverId = snapshot.serverId?.trim();
  if (!serverId || serverId === "local") return false;

  const s = getInternals();
  const prev = s.slots.get(serverId);
  // H11: Reject snapshots from an older registration epoch or older timestamp on the same registration.
  if (prev) {
    if (registration > 0 && prev.registration > registration) return false;
    if (
      prev.snapshot &&
      registration > 0 &&
      prev.registration === registration &&
      !prev.online &&
      snapshot.fetchedAtMs <= prev.snapshot.fetchedAtMs
    ) {
      return false;
    }
    if (
      prev.snapshot &&
      prev.registration === registration &&
      snapshot.fetchedAtMs < prev.snapshot.fetchedAtMs
    ) {
      return false;
    }
  }

  s.slots.set(serverId, {
    serverId,
    snapshot,
    receivedAtMs: Date.now(),
    online: true,
    reported: true,
    unsupported: false,
    connection: (prev?.connection ?? 0) + Number(!prev?.online || !prev.reported || registration > prev.registration),
    registration: Math.max(registration, prev?.registration ?? 0),
  });
  notify();
  return true;
}

export function markHostOverviewUnsettled(serverId: string, registration = 0): void {
  const cleanId = serverId?.trim();
  if (!cleanId || cleanId === "local") return;
  const s = getInternals();
  const prev = s.slots.get(cleanId);
  if (!prev) return;
  if (registration > 0 && prev.registration > registration) return;
  if (prev.online && prev.reported === false && !prev.unsupported && prev.registration >= registration) return;
  s.slots.set(cleanId, {
    ...prev,
    online: true,
    reported: false,
    unsupported: false,
    registration: Math.max(prev.registration, registration),
  });
  notify();
}

export function markHostOverviewOffline(serverId: string, registration = 0): void {
  const s = getInternals();
  const prev = s.slots.get(serverId);
  if (!prev) return;
  if (registration > 0 && prev.registration > registration) return;
  if (!prev.online && prev.registration >= registration) return;
  s.slots.set(serverId, {
    ...prev,
    online: false,
    registration: Math.max(prev.registration, registration),
  });
  notify();
}

export function removeHostOverviewSlot(serverId: string): void {
  const s = getInternals();
  if (!s.slots.delete(serverId)) return;
  notify();
}

export function resetOverviewStoreForTests(): void {
  const s = getInternals();
  s.slots.clear();
  s.pendingConnections.clear();
  notify();
}

export function computeCrossHostOverviewState(): CrossHostOverviewState {
  const s = getInternals();
  const cached =
    s.cachedState &&
    "recoveryReady" in s.cachedState &&
    "captureStatusUnavailable" in s.cachedState
      ? s.cachedState
      : null;
  // Earlier v2 readers can cache a placeholder as disabled before any host reports.
  if (cached?.enabled || cached?.isLoading) return cached;

  const allSlots = Array.from(s.slots.values());
  const reportedSlots = allSlots.filter(
    (slot): slot is HostOverviewSlot & { readonly snapshot: HostProjectOverviewSnapshot } =>
      slot.snapshot !== null && "serverId" in slot.snapshot,
  );
  if (reportedSlots.length === 0) {
    const loading: CrossHostOverviewState = {
      enabled: false,
      isLoading: true,
      primaryHostId: null,
      activeHostId: null,
      activeHostLabel: null,
      writeMode: "readonly",
      captureDispatchMode: "immediate",
      canWrite: false,
      recoveryReady: false,
      primaryOfflineReadOnly: false,
      multiPrimaryConflict: false,
      revision: "",
      humanRevision: "",
      projects: [],
      recentCaptures: [],
      captureStatusUnavailable: false,
      pendingCaptureCount: 0,
      fetchedAtMs: 0,
    };
    s.cachedState = loading;
    return loading;
  }
  if (cached) return cached;

  const enabledSlots = reportedSlots.filter((slot) => slot.snapshot.enabled);
  if (enabledSlots.length === 0) {
    const disabled: CrossHostOverviewState = {
      enabled: false,
      isLoading: false,
      primaryHostId: null,
      activeHostId: null,
      activeHostLabel: null,
      writeMode: "readonly",
      captureDispatchMode: "immediate",
      canWrite: false,
      recoveryReady: false,
      primaryOfflineReadOnly: false,
      multiPrimaryConflict: false,
      revision: "",
      humanRevision: "",
      projects: [],
      recentCaptures: [],
      captureStatusUnavailable: false,
      pendingCaptureCount: 0,
      fetchedAtMs: Math.max(...reportedSlots.map((sl) => sl.snapshot.fetchedAtMs)),
    };
    s.cachedState = disabled;
    return disabled;
  }

  const hasUnsettledOnlineHost =
    s.pendingConnections.size > 0 ||
    allSlots.some((sl) => sl.online && sl.reported === false && !sl.unsupported);

  const onlinePrimaries = enabledSlots
    .filter((sl) => sl.online && sl.snapshot.writeMode === "primary")
    .sort((a, b) => b.snapshot.fetchedAtMs - a.snapshot.fetchedAtMs);

  // H11: Fail closed to read-only if multiple online hosts simultaneously declare writeMode="primary".
  const multiPrimaryConflict = onlinePrimaries.length > 1;
  const uniqueOnlinePrimary = onlinePrimaries.length === 1 ? onlinePrimaries[0]! : null;

  const anyOnlineEnabled = enabledSlots
    .filter((sl) => sl.online)
    .sort((a, b) => b.snapshot.fetchedAtMs - a.snapshot.fetchedAtMs)[0];

  const freshestAny = enabledSlots
    .slice()
    .sort((a, b) => b.snapshot.fetchedAtMs - a.snapshot.fetchedAtMs)[0];

  const chosen = uniqueOnlinePrimary ?? anyOnlineEnabled ?? freshestAny!;
  const chosenSettledPrimary = Boolean(uniqueOnlinePrimary) && uniqueOnlinePrimary!.reported !== false;
  const primaryHostId = chosenSettledPrimary ? uniqueOnlinePrimary!.serverId : null;
  const primaryOfflineReadOnly =
    !multiPrimaryConflict &&
    !chosenSettledPrimary &&
    (enabledSlots.some(
      (sl) => sl.snapshot.writeMode === "primary" && (!sl.online || sl.reported === false),
    ) ||
      chosen.snapshot.writeMode === "replica");

  const captureDispatchMode = chosen.snapshot.captureDispatchMode ?? "immediate";
  const pendingCaptureCount =
    captureDispatchMode === "scheduled"
      ? 0
      : (chosen.snapshot.pendingCaptureCount ??
          chosen.snapshot.recentCaptures.filter((c) => c.status === "pending").length);

  const next: CrossHostOverviewState = {
    enabled: true,
    isLoading: false,
    primaryHostId,
    activeHostId: chosen.serverId,
    activeHostLabel: chosen.snapshot.hostLabel,
    writeMode: chosenSettledPrimary ? "primary" : "readonly",
    captureDispatchMode,
    ...(chosen.snapshot.timeZone ? { timeZone: chosen.snapshot.timeZone } : {}),
    supportsGoalConfirmBatch: Boolean(
      uniqueOnlinePrimary?.snapshot.overviewCapabilities?.goalConfirmBatch,
    ),
    canWrite: chosenSettledPrimary && !multiPrimaryConflict,
    recoveryReady: chosenSettledPrimary && !multiPrimaryConflict && !hasUnsettledOnlineHost,
    primaryOfflineReadOnly,
    multiPrimaryConflict,
    revision: chosen.snapshot.revision,
    humanRevision: chosen.snapshot.humanRevision ?? chosen.snapshot.revision,
    projects: chosen.snapshot.projects,
    recentCaptures: chosen.snapshot.recentCaptures,
    captureStatusUnavailable:
      Boolean(chosen.snapshot.captureStatusUnavailable) ||
      !chosen.online ||
      chosen.reported === false,
    pendingCaptureCount,
    ...(chosen.snapshot.nextPendingCaptureRetryAtMs !== undefined
      ? { nextPendingCaptureRetryAtMs: chosen.snapshot.nextPendingCaptureRetryAtMs }
      : {}),
    ...(chosen.snapshot.overviewError ? { overviewError: chosen.snapshot.overviewError } : {}),
    fetchedAtMs: chosen.snapshot.fetchedAtMs,
  };
  s.cachedState = next;
  return next;
}

export function subscribeCrossHostOverview(listener: () => void): () => void {
  const s = getInternals();
  s.listeners.add(listener);
  return () => {
    s.listeners.delete(listener);
  };
}

export function useCrossHostOverview(): CrossHostOverviewState {
  return useSyncExternalStore(
    subscribeCrossHostOverview,
    computeCrossHostOverviewState,
    computeCrossHostOverviewState,
  );
}
