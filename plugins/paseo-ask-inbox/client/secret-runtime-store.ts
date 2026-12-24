import { useMemo, useSyncExternalStore } from "react";
import {
  buildSecretRequestFingerprint,
  type ActiveSudoLeaseSummary,
  type HostSecretRuntimeSnapshot,
  type PendingSecretRequest,
  type SettledSecretReceipt,
} from "../shared/secret-request";
import type { SecretRequestInboxItem } from "../shared/types";

export interface ProactiveSecretComposerState {
  readonly serverId: string;
  readonly agentId: string;
  readonly label: string;
  readonly openedAtMs: number;
}

export interface AgentSecretViewState {
  readonly requests: PendingSecretRequest[];
  readonly activeLease: ActiveSudoLeaseSummary | null;
  readonly recentReceipts: SettledSecretReceipt[];
  readonly keychainSupported: boolean;
  readonly keychainAvailable: boolean;
  readonly bwsAvailable: boolean;
  readonly hostLabel: string;
  readonly proactive: ProactiveSecretComposerState | null;
}

export interface HostSecretCapabilitySummary {
  readonly serverId: string;
  readonly hostLabel: string;
  readonly supported: boolean;
  readonly keychainSupported: boolean;
  readonly keychainAvailable: boolean;
  readonly bwsAvailable: boolean;
  readonly bwsItemCount: number | null;
}

interface HostSecretSlot {
  readonly epoch: number;
  readonly snapshot: HostSecretRuntimeSnapshot;
}

interface SharedSecretRuntimeStoreState {
  version: number;
  slots: Map<string, HostSecretSlot>;
  hostEpochs: Map<string, number>;
  unsupportedHosts: Set<string>;
  proactive: Map<string, ProactiveSecretComposerState>;
  chatFooterActiveCount: number;
  listeners: Set<() => void>;
}

const STORE_KEY = Symbol.for("paseo-ask-inbox.secret-runtime-store.v1");

const sharedGlobal = globalThis as typeof globalThis & {
  [STORE_KEY]?: SharedSecretRuntimeStoreState;
};

function getStore(): SharedSecretRuntimeStoreState {
  if (!sharedGlobal[STORE_KEY]) {
    sharedGlobal[STORE_KEY] = {
      version: 0,
      slots: new Map(),
      hostEpochs: new Map(),
      unsupportedHosts: new Set(),
      proactive: new Map(),
      chatFooterActiveCount: 0,
      listeners: new Set(),
    };
  }
  const store = sharedGlobal[STORE_KEY]!;
  if (!store.slots) store.slots = new Map();
  if (!store.hostEpochs) store.hostEpochs = new Map();
  if (typeof store.chatFooterActiveCount !== "number") store.chatFooterActiveCount = 0;
  return store;
}

export function registerChatFooterSecretCardActive(): () => void {
  const store = getStore();
  store.chatFooterActiveCount += 1;
  notify();
  return () => {
    store.chatFooterActiveCount = Math.max(0, store.chatFooterActiveCount - 1);
    notify();
  };
}

export function isChatFooterSecretCardActive(): boolean {
  return getStore().chatFooterActiveCount > 0;
}

function notify(): void {
  const store = getStore();
  store.version += 1;
  for (const listener of store.listeners) {
    try {
      listener();
    } catch {}
  }
}

function proactiveKey(serverId: string, agentId: string): string {
  return `${serverId}:${agentId}`;
}

export function subscribeSecretRuntimeStore(listener: () => void): () => void {
  const store = getStore();
  store.listeners.add(listener);
  return () => {
    store.listeners.delete(listener);
  };
}

export function getSecretRuntimeStoreVersion(): number {
  return getStore().version;
}

export function receiveHostSecretSnapshot(
  snapshot: HostSecretRuntimeSnapshot,
  epoch = 0,
): boolean {
  const store = getStore();
  const minEpoch = store.hostEpochs.get(snapshot.serverId) ?? 0;
  if (epoch < minEpoch) return false;
  const existing = store.slots.get(snapshot.serverId);
  if (existing && existing.epoch === epoch && snapshot.revision < existing.snapshot.revision) {
    return false;
  }
  store.hostEpochs.set(snapshot.serverId, epoch);
  store.unsupportedHosts.delete(snapshot.serverId);
  store.slots.set(snapshot.serverId, { epoch, snapshot });
  notify();
  return true;
}

export function clearHostSecretSnapshot(serverId: string, nextEpoch?: number): void {
  const store = getStore();
  if (nextEpoch !== undefined) {
    const prev = store.hostEpochs.get(serverId) ?? 0;
    if (nextEpoch > prev) store.hostEpochs.set(serverId, nextEpoch);
  } else {
    store.hostEpochs.set(serverId, (store.hostEpochs.get(serverId) ?? 0) + 1);
  }
  let changed = false;
  if (store.slots.delete(serverId)) changed = true;
  for (const [key, item] of store.proactive.entries()) {
    if (item.serverId === serverId) {
      store.proactive.delete(key);
      changed = true;
    }
  }
  if (changed) notify();
}

export function markHostSecretRuntimeUnsupported(serverId: string): void {
  const store = getStore();
  const hadSnapshot = store.slots.delete(serverId);
  const alreadyMarked = store.unsupportedHosts.has(serverId);
  store.unsupportedHosts.add(serverId);
  if (hadSnapshot || !alreadyMarked) notify();
}

export function openProactiveSecretComposer(
  serverId: string,
  agentId: string,
  label = "",
): void {
  const store = getStore();
  store.proactive.set(proactiveKey(serverId, agentId), {
    serverId,
    agentId,
    label: label.trim(),
    openedAtMs: Date.now(),
  });
  notify();
}

export function closeProactiveSecretComposer(serverId: string, agentId: string): void {
  const store = getStore();
  if (store.proactive.delete(proactiveKey(serverId, agentId))) {
    notify();
  }
}

export function toSecretInboxItem(request: PendingSecretRequest): SecretRequestInboxItem {
  return {
    fingerprint: buildSecretRequestFingerprint(request.serverId, request.agentId, request.requestId),
    kind: "secret-request",
    serverId: request.serverId,
    hostLabel: request.hostLabel,
    agentId: request.agentId,
    workspaceId: request.workspaceId,
    agentTitle: request.agentTitle,
    workspaceTitle: request.workspaceTitle,
    provider: request.provider,
    projectKey: request.projectKey,
    projectLabel: request.projectLabel,
    projectOrder: request.projectOrder,
    isBot: request.isBot,
    scheduleId: null,
    askedAt: request.createdAtMs,
    request,
  };
}

export function getAllCrossHostSecretInboxItems(): SecretRequestInboxItem[] {
  const store = getStore();
  const nowMs = Date.now();
  const out: SecretRequestInboxItem[] = [];
  for (const { snapshot } of store.slots.values()) {
    for (const req of snapshot.requests) {
      if (req.expiresAtMs <= nowMs) continue;
      out.push(toSecretInboxItem(req));
    }
  }
  out.sort((a, b) => {
    if (a.askedAt !== b.askedAt) return a.askedAt - b.askedAt;
    return a.fingerprint.localeCompare(b.fingerprint);
  });
  return out;
}

export function hasPendingSecretRequest(serverId: string, requestId: string): boolean {
  const snap = getStore().slots.get(serverId)?.snapshot;
  if (!snap) return false;
  return snap.requests.some((req) => req.requestId === requestId);
}

export function useSecretRuntimeVersion(): number {
  return useSyncExternalStore(
    subscribeSecretRuntimeStore,
    getSecretRuntimeStoreVersion,
    getSecretRuntimeStoreVersion,
  );
}

export function useCrossHostSecretInboxItems(): SecretRequestInboxItem[] {
  const version = useSecretRuntimeVersion();
  return useMemo(() => {
    void version;
    return getAllCrossHostSecretInboxItems();
  }, [version]);
}

export function useAgentSecretState(serverId: string, agentId: string): AgentSecretViewState {
  const version = useSecretRuntimeVersion();
  return useMemo(() => {
    void version;
    const store = getStore();
    const snap = store.slots.get(serverId)?.snapshot;
    const nowMs = Date.now();
    const requests = snap
      ? snap.requests.filter((req) => req.agentId === agentId && req.expiresAtMs > nowMs)
      : [];
    const activeLease =
      snap?.activeLeases.find((lease) => lease.agentId === agentId && lease.expiresAtMs > nowMs) ??
      null;
    const recentReceipts = snap
      ? snap.recentReceipts.filter((receipt) => receipt.agentId === agentId)
      : [];
    const proactive = store.proactive.get(proactiveKey(serverId, agentId)) ?? null;
    return {
      requests,
      activeLease,
      recentReceipts,
      keychainSupported: snap?.keychainSupported ?? false,
      keychainAvailable: snap?.keychainAvailable ?? false,
      bwsAvailable: snap?.bwsAvailable ?? false,
      hostLabel: snap?.hostLabel ?? "",
      proactive,
    };
  }, [version, serverId, agentId]);
}

export function useHostSecretCapabilities(serverId: string): HostSecretCapabilitySummary | null {
  const version = useSecretRuntimeVersion();
  return useMemo(() => {
    void version;
    const store = getStore();
    if (store.unsupportedHosts.has(serverId)) {
      return {
        serverId,
        hostLabel: "",
        supported: false,
        keychainSupported: false,
        keychainAvailable: false,
        bwsAvailable: false,
        bwsItemCount: null,
      };
    }
    const snap = store.slots.get(serverId)?.snapshot;
    if (!snap) return null;
    return {
      serverId: snap.serverId,
      hostLabel: snap.hostLabel,
      supported: true,
      keychainSupported: snap.keychainSupported,
      keychainAvailable: snap.keychainAvailable,
      bwsAvailable: snap.bwsAvailable,
      bwsItemCount: snap.bwsItemCount ?? null,
    };
  }, [version, serverId]);
}

export function resetSecretRuntimeStoreForTests(): void {
  const store = getStore();
  store.slots.clear();
  store.hostEpochs.clear();
  store.unsupportedHosts.clear();
  store.proactive.clear();
  store.chatFooterActiveCount = 0;
  notify();
}
