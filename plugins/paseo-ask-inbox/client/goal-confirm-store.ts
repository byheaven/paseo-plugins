import { useMemo, useSyncExternalStore } from "react";
import {
  buildGoalConfirmFingerprint,
  type GoalConfirmCard,
  type HostGoalConfirmSnapshot,
} from "../shared/goal-confirm";
import type { GoalConfirmInboxItem } from "../shared/types";

interface HostGoalConfirmSlot {
  readonly epoch: number;
  readonly online: boolean;
  readonly snapshot: HostGoalConfirmSnapshot;
}

interface SharedGoalConfirmStoreState {
  version: number;
  slots: Map<string, HostGoalConfirmSlot>;
  hostEpochs: Map<string, number>;
  unsupportedHosts: Set<string>;
  chatFooterActiveCount: number;
  listeners: Set<() => void>;
}

const STORE_KEY = Symbol.for("paseo-ask-inbox.goal-confirm-store.v1");
const g = globalThis as typeof globalThis & { [STORE_KEY]?: SharedGoalConfirmStoreState };

function getStore(): SharedGoalConfirmStoreState {
  if (!g[STORE_KEY]) {
    g[STORE_KEY] = {
      version: 0,
      slots: new Map(),
      hostEpochs: new Map(),
      unsupportedHosts: new Set(),
      chatFooterActiveCount: 0,
      listeners: new Set(),
    };
  }
  return g[STORE_KEY]!;
}

function notify(): void {
  const s = getStore();
  s.version += 1;
  for (const listener of s.listeners) {
    try {
      listener();
    } catch {
      // Isolate subscriber errors.
    }
  }
}

export function registerChatFooterGoalConfirmCardActive(): () => void {
  const s = getStore();
  s.chatFooterActiveCount += 1;
  notify();
  return () => {
    s.chatFooterActiveCount = Math.max(0, s.chatFooterActiveCount - 1);
    notify();
  };
}

export function isChatFooterGoalConfirmCardActive(): boolean {
  return getStore().chatFooterActiveCount > 0;
}

export function receiveHostGoalConfirmSnapshot(
  snapshot: HostGoalConfirmSnapshot,
  epoch: number,
): boolean {
  const serverId = snapshot.serverId?.trim();
  if (!serverId || serverId === "local" || serverId === "unknown-host") return false;
  const s = getStore();
  const prevEpoch = s.hostEpochs.get(serverId) ?? 0;
  if (epoch < prevEpoch) return false;
  const prevSlot = s.slots.get(serverId);
  if (
    prevSlot &&
    prevSlot.epoch === epoch &&
    prevSlot.online &&
    snapshot.revision < prevSlot.snapshot.revision
  ) {
    return false;
  }
  s.hostEpochs.set(serverId, epoch);
  s.unsupportedHosts.delete(serverId);
  s.slots.set(serverId, { epoch, online: true, snapshot });
  notify();
  return true;
}

/**
 * Preserves the last authoritative snapshot during a transient disconnect instead of clearing
 * cards so open panes never falsely report closed while a host reconnects.
 */
export function markHostGoalConfirmOffline(serverId: string, epoch: number): void {
  const cleanId = serverId?.trim();
  if (!cleanId) return;
  const s = getStore();
  const prevEpoch = s.hostEpochs.get(cleanId) ?? 0;
  if (epoch < prevEpoch) return;
  s.hostEpochs.set(cleanId, epoch);
  const existing = s.slots.get(cleanId);
  if (existing && existing.online) {
    s.slots.set(cleanId, { ...existing, epoch, online: false });
    notify();
  }
}

export function clearHostGoalConfirmSnapshot(serverId: string, epoch: number): void {
  const cleanId = serverId?.trim();
  if (!cleanId) return;
  const s = getStore();
  const prevEpoch = s.hostEpochs.get(cleanId) ?? 0;
  if (epoch < prevEpoch) return;
  s.hostEpochs.set(cleanId, epoch);
  if (s.slots.delete(cleanId)) notify();
}

export function markHostGoalConfirmUnsupported(serverId: string): void {
  const cleanId = serverId?.trim();
  if (!cleanId) return;
  const s = getStore();
  s.unsupportedHosts.add(cleanId);
  if (s.slots.delete(cleanId)) notify();
}

export function isHostGoalConfirmUnsupported(serverId: string): boolean {
  return getStore().unsupportedHosts.has(serverId);
}

export function goalConfirmConnection(serverId: string): number | undefined {
  const slot = getStore().slots.get(serverId);
  return slot?.online ? slot.epoch : undefined;
}

export function isHostGoalConfirmOnline(serverId: string): boolean {
  return getStore().slots.get(serverId)?.online === true;
}

export function resetGoalConfirmStoreForTests(): void {
  const s = getStore();
  s.slots.clear();
  s.hostEpochs.clear();
  s.unsupportedHosts.clear();
  s.chatFooterActiveCount = 0;
  notify();
}

export function subscribeGoalConfirmStore(listener: () => void): () => void {
  const s = getStore();
  s.listeners.add(listener);
  return () => {
    s.listeners.delete(listener);
  };
}

function getVersion(): number {
  return getStore().version;
}

export function hasPendingGoalConfirmCard(serverId: string, cardId: string): boolean {
  const slot = getStore().slots.get(serverId);
  if (!slot) return false;
  return slot.snapshot.cards.some((c) => c.cardId === cardId && c.status === "pending");
}

/**
 * Returns true ONLY when the host is live/online and its authoritative snapshot confirms
 * the card is no longer pending (never closes a pane merely because a host disconnected).
 */
export function isGoalConfirmCardDefinitivelyClosed(serverId: string, cardId: string): boolean {
  const slot = getStore().slots.get(serverId);
  if (!slot || !slot.online) return false;
  return !slot.snapshot.cards.some((c) => c.cardId === cardId && c.status === "pending");
}

export function getAllPendingGoalConfirmCards(): GoalConfirmCard[] {
  const out: GoalConfirmCard[] = [];
  for (const slot of getStore().slots.values()) {
    for (const card of slot.snapshot.cards) {
      if (card.status === "pending") out.push(card);
    }
  }
  out.sort((a, b) => b.openedAt - a.openedAt);
  return out;
}

export function useAgentGoalConfirmCards(serverId: string | undefined, agentId: string): {
  readonly pending: GoalConfirmCard[];
  readonly recentSettled: GoalConfirmCard[];
} {
  const version = useSyncExternalStore(subscribeGoalConfirmStore, getVersion, getVersion);
  return useMemo(() => {
    void version;
    if (!serverId) return { pending: [], recentSettled: [] };
    const slot = getStore().slots.get(serverId);
    if (!slot) return { pending: [], recentSettled: [] };
    const mine = slot.snapshot.cards.filter((c) => c.agentId === agentId);
    const pending = mine.filter((c) => c.status === "pending");
    const recentSettled = mine
      .filter((c) => c.status === "settled")
      .sort((a, b) => (b.settledAt ?? b.createdAt).localeCompare(a.settledAt ?? a.createdAt))
      .slice(0, 3);
    return { pending, recentSettled };
  }, [version, serverId, agentId]);
}

export function useCrossHostGoalConfirmInboxItems(): GoalConfirmInboxItem[] {
  const version = useSyncExternalStore(subscribeGoalConfirmStore, getVersion, getVersion);
  return useMemo(() => {
    void version;
    const out: GoalConfirmInboxItem[] = [];
    for (const slot of getStore().slots.values()) {
      const hostLabel = slot.snapshot.hostLabel || slot.snapshot.serverId;
      for (const card of slot.snapshot.cards) {
        if (card.status !== "pending") continue;
        const firstProj = card.items[0];
        out.push({
          fingerprint: buildGoalConfirmFingerprint(card.serverId, card.agentId, card.cardId),
          kind: "goal-confirm",
          serverId: card.serverId,
          hostLabel,
          agentId: card.agentId,
          workspaceId: card.workspaceId,
          agentTitle: card.agentTitle,
          workspaceTitle: card.workspaceTitle,
          provider: card.provider,
          projectKey: firstProj?.projectKey ?? "workflow",
          projectLabel:
            card.items.length > 1 && new Set(card.items.map((i) => i.projectKey)).size > 1
              ? "项目目标确认"
              : (firstProj?.projectLabel ?? "项目目标确认"),
          projectOrder: 0,
          isBot: false,
          scheduleId: null,
          askedAt: card.openedAt,
          cardId: card.cardId,
          card,
        });
      }
    }
    return out;
  }, [version]);
}

export function useAllPendingGoalConfirmIntents(): GoalConfirmCard[] {
  const version = useSyncExternalStore(subscribeGoalConfirmStore, getVersion, getVersion);
  return useMemo(() => {
    void version;
    return getAllPendingGoalConfirmCards().filter(
      (c) =>
        c.intent?.state === "pending-primary" || c.intent?.state === "primary-written",
    );
  }, [version]);
}
