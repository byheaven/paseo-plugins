import { useCallback, useSyncExternalStore } from "react";
import {
  buildDecisionFeedbackKey,
  buildLegacyCardFeedbackKey,
  type DecisionFeedbackRecord,
  type DecisionFeedbackValue,
} from "../shared/decision-feedback";
import type { DecisionFeedbackEvent } from "../shared/rpc";

interface HostFeedbackBucket {
  supported: boolean;
  epoch: number;
  records: Map<string, DecisionFeedbackRecord>;
}

interface DecisionFeedbackClientState {
  readonly hosts: Map<string, HostFeedbackBucket>;
  readonly listeners: Set<() => void>;
}

const STORE_KEY = Symbol.for("paseo-ask-inbox.decision-feedback.v1");

function getState(): DecisionFeedbackClientState {
  const g = globalThis as typeof globalThis & { [STORE_KEY]?: DecisionFeedbackClientState };
  g[STORE_KEY] ??= { hosts: new Map(), listeners: new Set() };
  return g[STORE_KEY];
}

function getOrCreateBucket(serverId: string): HostFeedbackBucket {
  const { hosts } = getState();
  let bucket = hosts.get(serverId);
  if (!bucket) {
    bucket = { supported: false, epoch: 0, records: new Map() };
    hosts.set(serverId, bucket);
  }
  return bucket;
}

function emit(): void {
  for (const listener of getState().listeners) {
    try {
      listener();
    } catch {
    }
  }
}

export function subscribeDecisionFeedback(listener: () => void): () => void {
  const { listeners } = getState();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function markHostDecisionFeedbackSupported(serverId: string, supported: boolean): void {
  if (!serverId) return;
  const bucket = getOrCreateBucket(serverId);
  if (bucket.supported === supported) return;
  bucket.supported = supported;
  emit();
}

export function isHostDecisionFeedbackSupported(serverId: string): boolean {
  if (!serverId) return false;
  return getState().hosts.get(serverId)?.supported === true;
}

export function receiveDecisionFeedbackEvent(
  serverId: string,
  event: DecisionFeedbackEvent,
  epoch?: number,
): void {
  if (!serverId) return;
  const bucket = getOrCreateBucket(serverId);
  if (epoch !== undefined) {
    if (epoch < bucket.epoch) return;
    bucket.epoch = epoch;
  }
  bucket.supported = true;
  if (event.kind === "snapshot") {
    const next = new Map<string, DecisionFeedbackRecord>();
    for (const rec of event.records) {
      const prev = bucket.records.get(rec.key);
      // Never let a slower/older snapshot overwrite a newer confirmed version on this device.
      next.set(rec.key, prev && prev.version > rec.version ? prev : rec);
    }
    bucket.records = next;
    emit();
    return;
  }
  let changed = false;
  const next = new Map(bucket.records);
  for (const rec of event.records) {
    const prev = next.get(rec.key);
    if (prev && prev.version > rec.version) continue;
    if (
      prev &&
      prev.version === rec.version &&
      prev.feedback === rec.feedback &&
      prev.updatedAtMs === rec.updatedAtMs
    ) {
      continue;
    }
    next.set(rec.key, rec);
    changed = true;
  }
  if (changed) {
    bucket.records = next;
    emit();
  }
}

export function applyLocalDecisionFeedbackRecord(
  serverId: string,
  record: DecisionFeedbackRecord,
): void {
  receiveDecisionFeedbackEvent(serverId, { kind: "change", records: [record] });
}

export function clearHostDecisionFeedback(serverId: string): void {
  if (!serverId) return;
  const { hosts } = getState();
  if (!hosts.has(serverId)) return;
  hosts.delete(serverId);
  emit();
}

export function lookupDecisionFeedback(
  serverId: string,
  params: {
    readonly agentId: string;
    readonly cardId?: string | null;
    readonly ledgerEntryId?: string | null;
    readonly openedAt?: string | null;
  },
): DecisionFeedbackRecord | undefined {
  if (!serverId) return undefined;
  const bucket = getState().hosts.get(serverId);
  if (!bucket) return undefined;
  const key = buildDecisionFeedbackKey(params);
  if (key) {
    const exact = bucket.records.get(key);
    if (exact) return exact;
  }
  if (params.cardId && (!params.openedAt || !params.openedAt.trim())) {
    const legacy = bucket.records.get(buildLegacyCardFeedbackKey(params.agentId, params.cardId));
    if (legacy) return legacy;
  }
  if (params.ledgerEntryId) {
    const byEntry = bucket.records.get(`entry:${params.agentId.trim()}:${params.ledgerEntryId.trim()}`);
    if (byEntry) return byEntry;
  }
  return undefined;
}

export function resolveEffectiveDecisionFeedback(params: {
  readonly serverId: string;
  readonly agentId: string;
  readonly cardId?: string | null;
  readonly ledgerEntryId?: string | null;
  readonly openedAt?: string | null;
  readonly fallbackFeedback?: DecisionFeedbackValue | null;
  readonly fallbackVersion?: number;
}): { readonly feedback: DecisionFeedbackValue | null; readonly version: number } {
  const live = lookupDecisionFeedback(params.serverId, params);
  const fallbackVer = params.fallbackVersion ?? -1;
  if (live && live.version >= fallbackVer) {
    return { feedback: live.feedback, version: live.version };
  }
  return {
    feedback: params.fallbackFeedback ?? null,
    version: Math.max(0, fallbackVer),
  };
}

export function useHostDecisionFeedbackSupported(serverId: string): boolean {
  const read = useCallback(() => isHostDecisionFeedbackSupported(serverId), [serverId]);
  return useSyncExternalStore(subscribeDecisionFeedback, read, read);
}

export function useDecisionFeedback(params: {
  readonly serverId: string;
  readonly agentId: string;
  readonly cardId?: string | null;
  readonly ledgerEntryId?: string | null;
  readonly openedAt?: string | null;
  readonly fallbackFeedback?: DecisionFeedbackValue | null;
  readonly fallbackVersion?: number;
}): { readonly feedback: DecisionFeedbackValue | null; readonly version: number } {
  const { serverId, agentId, cardId, ledgerEntryId, openedAt, fallbackFeedback, fallbackVersion } =
    params;
  const readRecord = useCallback(
    () => lookupDecisionFeedback(serverId, { agentId, cardId, ledgerEntryId, openedAt }),
    [agentId, cardId, ledgerEntryId, openedAt, serverId],
  );
  const live = useSyncExternalStore(subscribeDecisionFeedback, readRecord, readRecord);
  const fallbackVer = fallbackVersion ?? -1;
  if (live && live.version >= fallbackVer) {
    return { feedback: live.feedback, version: live.version };
  }
  return {
    feedback: fallbackFeedback ?? null,
    version: Math.max(0, fallbackVer),
  };
}

export function resetDecisionFeedbackStoreForTests(): void {
  const state = getState();
  state.hosts.clear();
  state.listeners.clear();
}
