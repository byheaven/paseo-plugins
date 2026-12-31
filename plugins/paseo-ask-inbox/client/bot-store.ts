import type { PluginHostSummary } from "@getpaseo/plugin/client";
import {
  buildCrossHostBotList,
  pickPrimaryBotKey,
  type ResolvedCrossHostBot,
} from "../shared/bot-ownership";
import type { BotClientSummary, HostBotsSnapshot } from "../shared/bots";
import type { ProjectGroupRule } from "../shared/settings";

export interface HostBotSlot {
  readonly serverId: string;
  readonly hostLabel: string;
  readonly phase: "syncing" | "ready" | "offline" | "unsupported";
  readonly registration: number;
  readonly snapshot: HostBotsSnapshot | null;
  readonly updatedAtMs: number;
}

export interface PendingBotNavigation {
  readonly seq: number;
  readonly botKey: string;
  readonly expectedAgentKey: string | null;
  readonly startedAtMs: number;
}

interface BotStoreState {
  version: number;
  slots: Map<string, HostBotSlot>;
  selectedBotKey: string | null;
  navSeq: number;
  pendingNav: PendingBotNavigation | null;
  lastActiveAgentByBotKey: Map<string, string>;
  listeners: Set<() => void>;
  now: () => number;
}

const STORE_KEY = Symbol.for("paseo-ask-inbox.bot-store.v1");
const PENDING_NAV_SETTLE_MS = 2_500;

const sharedGlobal = globalThis as typeof globalThis & {
  [STORE_KEY]?: Partial<BotStoreState>;
};

function getStore(): BotStoreState {
  if (!sharedGlobal[STORE_KEY]) {
    sharedGlobal[STORE_KEY] = {
      version: 0,
      slots: new Map<string, HostBotSlot>(),
      selectedBotKey: null,
      navSeq: 0,
      pendingNav: null,
      lastActiveAgentByBotKey: new Map<string, string>(),
      listeners: new Set<() => void>(),
      now: Date.now,
    };
  }
  const raw = sharedGlobal[STORE_KEY]!;
  if (typeof raw.version !== "number") raw.version = 0;
  if (!raw.slots) raw.slots = new Map<string, HostBotSlot>();
  if (raw.selectedBotKey === undefined) raw.selectedBotKey = null;
  if (typeof raw.navSeq !== "number") raw.navSeq = 0;
  if (raw.pendingNav === undefined) raw.pendingNav = null;
  if (!raw.lastActiveAgentByBotKey) raw.lastActiveAgentByBotKey = new Map<string, string>();
  if (!raw.listeners) raw.listeners = new Set<() => void>();
  if (typeof raw.now !== "function") raw.now = Date.now;
  return raw as BotStoreState;
}

function emit(store: BotStoreState): void {
  store.version += 1;
  for (const listener of store.listeners) {
    try {
      listener();
    } catch {
      // Isolate listener errors.
    }
  }
}

export function subscribeBotStore(listener: () => void): () => void {
  const store = getStore();
  store.listeners.add(listener);
  return () => {
    store.listeners.delete(listener);
  };
}

export function getBotStoreVersion(): number {
  return getStore().version;
}

export function registerBotHost(serverId: string, registration: number, hostLabel?: string): void {
  const store = getStore();
  const prev = store.slots.get(serverId);
  if (prev && prev.registration > registration) return;
  store.slots.set(serverId, {
    serverId,
    hostLabel: hostLabel || prev?.hostLabel || serverId,
    phase: prev?.snapshot ? "ready" : "syncing",
    registration,
    snapshot: prev?.snapshot ?? null,
    updatedAtMs: store.now(),
  });
  emit(store);
}

export function receiveHostBotsSnapshot(snapshot: HostBotsSnapshot, registration: number): void {
  const store = getStore();
  const prev = store.slots.get(snapshot.serverId);
  if (prev && prev.registration > registration) return;
  if (
    prev?.snapshot &&
    prev.registration === registration &&
    prev.snapshot.instanceId &&
    snapshot.instanceId === prev.snapshot.instanceId &&
    snapshot.revision < prev.snapshot.revision
  ) {
    return;
  }
  store.slots.set(snapshot.serverId, {
    serverId: snapshot.serverId,
    hostLabel: snapshot.hostLabel || prev?.hostLabel || snapshot.serverId,
    phase: "ready",
    registration,
    snapshot,
    updatedAtMs: store.now(),
  });
  emit(store);
}

export function markHostBotsOffline(serverId: string, registration: number): void {
  const store = getStore();
  const prev = store.slots.get(serverId);
  if (!prev || prev.registration > registration) return;
  if (prev.phase === "offline") return;
  // Preserve last known snapshot so tiles dim cleanly instead of vanishing on brief disconnects.
  store.slots.set(serverId, {
    ...prev,
    phase: "offline",
    updatedAtMs: store.now(),
  });
  emit(store);
}

export function markHostBotsUnsupported(serverId: string, registration: number): void {
  const store = getStore();
  const prev = store.slots.get(serverId);
  if (prev && prev.registration > registration) return;
  store.slots.set(serverId, {
    serverId,
    hostLabel: prev?.hostLabel || serverId,
    phase: "unsupported",
    registration,
    snapshot: null,
    updatedAtMs: store.now(),
  });
  emit(store);
}

export function getHostBotSlot(serverId: string): HostBotSlot | undefined {
  return getStore().slots.get(serverId);
}

export function getSelectedBotKey(): string | null {
  return getStore().selectedBotKey;
}

export function setSelectedBotKey(botKey: string | null): void {
  const store = getStore();
  if (store.selectedBotKey === botKey) return;
  store.selectedBotKey = botKey;
  emit(store);
}

export function beginBotNavigation(botKey: string, expectedAgentKey: string | null = null): number {
  const store = getStore();
  store.navSeq += 1;
  const seq = store.navSeq;
  store.selectedBotKey = botKey;
  store.pendingNav = {
    seq,
    botKey,
    expectedAgentKey,
    startedAtMs: store.now(),
  };
  emit(store);
  return seq;
}

export function commitBotNavigationTarget(seq: number, expectedAgentKey: string): boolean {
  const store = getStore();
  if (!store.pendingNav || store.pendingNav.seq !== seq) return false;
  store.pendingNav = {
    ...store.pendingNav,
    expectedAgentKey,
  };
  store.lastActiveAgentByBotKey.set(store.pendingNav.botKey, expectedAgentKey);
  return true;
}

export function isCurrentBotNavigation(seq: number): boolean {
  return getStore().navSeq === seq;
}

export function getPendingBotNavigation(): PendingBotNavigation | null {
  return getStore().pendingNav;
}

/**
 * Cancels any in-flight manual Bot navigation when the user switches to an unrelated native tab
 * directly, preventing stale RPC completions from hijacking focus.
 */
export function invalidateBotNavigation(
  nextBotKey?: string | null,
  observedAgentKey?: string | null,
): void {
  const store = getStore();
  store.navSeq += 1;
  store.pendingNav = null;
  let changed = false;
  if (nextBotKey && observedAgentKey) {
    store.lastActiveAgentByBotKey.set(nextBotKey, observedAgentKey);
  }
  if (nextBotKey !== undefined && store.selectedBotKey !== nextBotKey) {
    store.selectedBotKey = nextBotKey;
    changed = true;
  }
  if (changed) emit(store);
}

export function recordLastActiveAgentForBot(botKey: string, agentKey: string): void {
  getStore().lastActiveAgentByBotKey.set(botKey, agentKey);
}

export function getLastActiveAgentForBot(botKey: string): string | null {
  return getStore().lastActiveAgentByBotKey.get(botKey) ?? null;
}

/**
 * Applies auto-follow from an observed active tab/workspace transition without snapping back
 * while a user-initiated manual Bot switch is still settling.
 */
export function autoFollowBotKey(botKey: string, observedAgentKey: string | null): boolean {
  const store = getStore();
  const pending = store.pendingNav;
  if (pending) {
    const elapsed = store.now() - pending.startedAtMs;
    if (elapsed < PENDING_NAV_SETTLE_MS) {
      if (botKey === pending.botKey || (observedAgentKey && observedAgentKey === pending.expectedAgentKey)) {
        store.pendingNav = null;
      } else {
        return false;
      }
    } else {
      store.pendingNav = null;
    }
  }
  if (observedAgentKey) {
    store.lastActiveAgentByBotKey.set(botKey, observedAgentKey);
  }
  if (store.selectedBotKey === botKey) return false;
  store.selectedBotKey = botKey;
  emit(store);
  return true;
}

export interface DerivedCrossHostBots {
  readonly bots: readonly ResolvedCrossHostBot[];
  readonly archivedByHost: ReadonlyMap<string, readonly BotClientSummary[]>;
  readonly rulesByHost: ReadonlyMap<string, readonly ProjectGroupRule[]>;
  readonly slots: ReadonlyMap<string, HostBotSlot>;
  readonly selectedBotKey: string | null;
  readonly selectedBot: ResolvedCrossHostBot | null;
  readonly primaryBotKey: string | null;
  readonly hasAnyBot: boolean;
  readonly isLoading: boolean;
}

export function computeCrossHostBotsState(
  hosts: readonly PluginHostSummary[],
): DerivedCrossHostBots {
  const store = getStore();
  const hostInput: Array<{
    serverId: string;
    hostLabel: string;
    online: boolean;
    canMutate: boolean;
    snapshot: HostBotsSnapshot | null;
  }> = [];
  const archivedByHost = new Map<string, readonly BotClientSummary[]>();
  const rulesByHost = new Map<string, readonly ProjectGroupRule[]>();
  const seenServerIds = new Set<string>();
  let anyOnlineSyncing = false;

  for (const host of hosts) {
    seenServerIds.add(host.serverId);
    const slot = store.slots.get(host.serverId);
    const online = host.status === "online" && slot?.phase !== "offline";
    if (host.status === "online" && (!slot || slot.phase === "syncing")) {
      anyOnlineSyncing = true;
    }
    const snapshot = slot?.snapshot ?? null;
    if (snapshot) {
      if (snapshot.archivedBots.length > 0) {
        archivedByHost.set(host.serverId, snapshot.archivedBots);
      }
      if (snapshot.projectRules.length > 0) {
        rulesByHost.set(host.serverId, snapshot.projectRules);
      }
    }
    hostInput.push({
      serverId: host.serverId,
      hostLabel: host.label || slot?.hostLabel || host.serverId,
      online,
      canMutate: online && slot?.phase === "ready",
      snapshot,
    });
  }

  // Include slots already populated before `useHosts` resolves (or in single-host tests).
  for (const [serverId, slot] of store.slots.entries()) {
    if (seenServerIds.has(serverId)) continue;
    const online = slot.phase === "ready";
    if (slot.snapshot) {
      if (slot.snapshot.archivedBots.length > 0) {
        archivedByHost.set(serverId, slot.snapshot.archivedBots);
      }
      if (slot.snapshot.projectRules.length > 0) {
        rulesByHost.set(serverId, slot.snapshot.projectRules);
      }
    }
    hostInput.push({
      serverId,
      hostLabel: slot.hostLabel || serverId,
      online,
      canMutate: online,
      snapshot: slot.snapshot,
    });
  }

  const bots = buildCrossHostBotList(hostInput);
  const primaryBotKey = pickPrimaryBotKey(bots);
  const selectedCandidate =
    store.selectedBotKey && bots.some((entry) => entry.key === store.selectedBotKey)
      ? store.selectedBotKey
      : primaryBotKey;
  const selectedBot =
    selectedCandidate ? (bots.find((entry) => entry.key === selectedCandidate) ?? null) : null;

  return {
    bots,
    archivedByHost,
    rulesByHost,
    slots: store.slots,
    selectedBotKey: selectedBot?.key ?? null,
    selectedBot,
    primaryBotKey,
    hasAnyBot: bots.length > 0,
    isLoading: bots.length === 0 && anyOnlineSyncing,
  };
}

export function getCrossHostBotsSnapshotNow(
  hosts: readonly PluginHostSummary[] = [],
): DerivedCrossHostBots {
  return computeCrossHostBotsState(hosts);
}

export function resetBotStoreForTests(now?: () => number): void {
  const store = getStore();
  store.version = 0;
  store.slots.clear();
  store.selectedBotKey = null;
  store.navSeq = 0;
  store.pendingNav = null;
  store.lastActiveAgentByBotKey.clear();
  store.listeners.clear();
  store.now = now ?? Date.now;
}
