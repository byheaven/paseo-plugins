import { useCallback, useMemo, useSyncExternalStore } from "react";
import {
  buildDecisionFeedbackKey,
  buildLegacyCardFeedbackKey,
  buildQuestionDecisionFeedbackKey,
  type DecisionFeedbackRecord,
  type DecisionFeedbackValue,
  type QuestionFeedbackMap,
} from "../shared/decision-feedback";
import type { DecisionFeedbackEvent } from "../shared/rpc";

interface HostFeedbackBucket {
  supported: boolean;
  perQuestionSupported: boolean;
  epoch: number;
  records: Map<string, DecisionFeedbackRecord>;
}

interface DecisionFeedbackClientState {
  revision: number;
  readonly hosts: Map<string, HostFeedbackBucket>;
  readonly listeners: Set<() => void>;
}

const STORE_KEY = Symbol.for("paseo-ask-inbox.decision-feedback.v1");

function getState(): DecisionFeedbackClientState {
  const g = globalThis as typeof globalThis & { [STORE_KEY]?: DecisionFeedbackClientState };
  g[STORE_KEY] ??= { revision: 0, hosts: new Map(), listeners: new Set() };
  return g[STORE_KEY];
}

function getOrCreateBucket(serverId: string): HostFeedbackBucket {
  const { hosts } = getState();
  let bucket = hosts.get(serverId);
  if (!bucket) {
    bucket = { supported: false, perQuestionSupported: false, epoch: 0, records: new Map() };
    hosts.set(serverId, bucket);
  }
  return bucket;
}

function emit(): void {
  const state = getState();
  state.revision += 1;
  for (const listener of state.listeners) {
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

function useFeedbackStoreRevision(): number {
  const read = useCallback(() => getState().revision, []);
  return useSyncExternalStore(subscribeDecisionFeedback, read, read);
}

export function markHostDecisionFeedbackSupported(serverId: string, supported: boolean): void {
  if (!serverId) return;
  const bucket = getOrCreateBucket(serverId);
  const nextPerQuestion = supported ? bucket.perQuestionSupported : false;
  if (bucket.supported === supported && bucket.perQuestionSupported === nextPerQuestion) return;
  bucket.supported = supported;
  bucket.perQuestionSupported = nextPerQuestion;
  emit();
}

export function markHostPerQuestionFeedbackSupported(serverId: string, supported: boolean): void {
  if (!serverId) return;
  const bucket = getOrCreateBucket(serverId);
  const nextBase = supported ? true : bucket.supported;
  if (bucket.supported === nextBase && bucket.perQuestionSupported === supported) return;
  bucket.supported = nextBase;
  bucket.perQuestionSupported = supported;
  emit();
}

export function isHostDecisionFeedbackSupported(serverId: string): boolean {
  if (!serverId) return false;
  return getState().hosts.get(serverId)?.supported === true;
}

export function isHostPerQuestionFeedbackSupported(serverId: string): boolean {
  if (!serverId) return false;
  return getState().hosts.get(serverId)?.perQuestionSupported === true;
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
    if (event.supportsPerQuestionFeedback === true) {
      bucket.perQuestionSupported = true;
    } else if (event.supportsPerQuestionFeedback === false) {
      bucket.perQuestionSupported = false;
    }
    const next = new Map<string, DecisionFeedbackRecord>();
    const snapshotWatermark = event.generatedAtMs;
    for (const rec of event.records) {
      const prev = bucket.records.get(rec.key);
      // Never let a slower/older snapshot overwrite a newer confirmed version on this device.
      next.set(rec.key, prev && prev.version > rec.version ? prev : rec);
    }
    if (snapshotWatermark !== undefined) {
      for (const [key, prev] of bucket.records.entries()) {
        if (!next.has(key) && prev.updatedAtMs > snapshotWatermark) {
          next.set(key, prev);
        }
      }
    }
    bucket.records = next;
    emit();
    return;
  }
  let changed = false;
  const next = new Map(bucket.records);
  for (const rec of event.records) {
    if (rec.questionId) {
      bucket.perQuestionSupported = true;
    }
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
    if (exact && !exact.questionId) return exact;
  }
  if (params.cardId && (!params.openedAt || !params.openedAt.trim())) {
    const legacy = bucket.records.get(buildLegacyCardFeedbackKey(params.agentId, params.cardId));
    if (legacy && !legacy.questionId) return legacy;
  }
  if (params.ledgerEntryId) {
    const byEntry = bucket.records.get(`entry:${params.agentId.trim()}:${params.ledgerEntryId.trim()}`);
    if (byEntry && !byEntry.questionId) {
      if (!params.openedAt || !byEntry.openedAt || byEntry.openedAt === params.openedAt) {
        return byEntry;
      }
    }
  }
  return undefined;
}

export function lookupQuestionDecisionFeedback(
  serverId: string,
  params: {
    readonly agentId: string;
    readonly cardId?: string | null;
    readonly ledgerEntryId?: string | null;
    readonly openedAt?: string | null;
    readonly questionId: string;
  },
): DecisionFeedbackRecord | undefined {
  if (!serverId) return undefined;
  const bucket = getState().hosts.get(serverId);
  if (!bucket) return undefined;
  const key = buildQuestionDecisionFeedbackKey(params);
  if (key) {
    const exact = bucket.records.get(key);
    if (exact) return exact;
  }
  if (params.ledgerEntryId) {
    const entryKey = buildQuestionDecisionFeedbackKey({
      agentId: params.agentId,
      ledgerEntryId: params.ledgerEntryId,
      questionId: params.questionId,
    });
    if (entryKey) {
      const byEntry = bucket.records.get(entryKey);
      if (byEntry && (!params.openedAt || !byEntry.openedAt || byEntry.openedAt === params.openedAt)) {
        return byEntry;
      }
    }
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

export function resolveEffectiveQuestionDecisionFeedback(params: {
  readonly serverId: string;
  readonly agentId: string;
  readonly cardId?: string | null;
  readonly ledgerEntryId?: string | null;
  readonly openedAt?: string | null;
  readonly questionId: string;
  readonly fallbackQuestionFeedback?: QuestionFeedbackMap;
}): { readonly feedback: DecisionFeedbackValue | null; readonly version: number } {
  const live = lookupQuestionDecisionFeedback(params.serverId, params);
  const fallback = params.fallbackQuestionFeedback?.[params.questionId];
  const fallbackVer = fallback?.version ?? -1;
  if (live && live.version >= fallbackVer) {
    return { feedback: live.feedback, version: live.version };
  }
  return {
    feedback: fallback?.feedback ?? null,
    version: Math.max(0, fallbackVer),
  };
}

export function useHostDecisionFeedbackSupported(serverId: string): boolean {
  const read = useCallback(() => isHostDecisionFeedbackSupported(serverId), [serverId]);
  return useSyncExternalStore(subscribeDecisionFeedback, read, read);
}

export function useHostPerQuestionFeedbackSupported(serverId: string): boolean {
  const read = useCallback(() => isHostPerQuestionFeedbackSupported(serverId), [serverId]);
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
  const revision = useFeedbackStoreRevision();
  return useMemo(
    () =>
      resolveEffectiveDecisionFeedback({
        serverId,
        agentId,
        cardId,
        ledgerEntryId,
        openedAt,
        fallbackFeedback,
        fallbackVersion,
      }),
    [agentId, cardId, fallbackFeedback, fallbackVersion, ledgerEntryId, openedAt, revision, serverId],
  );
}

export function useQuestionDecisionFeedback(params: {
  readonly serverId: string;
  readonly agentId: string;
  readonly cardId?: string | null;
  readonly ledgerEntryId?: string | null;
  readonly openedAt?: string | null;
  readonly questionId: string;
  readonly isSingleQuestion?: boolean;
  readonly fallbackQuestionFeedback?: QuestionFeedbackMap;
  readonly fallbackCardFeedback?: DecisionFeedbackValue | null;
  readonly fallbackCardVersion?: number;
}): {
  readonly active: boolean;
  readonly questionFeedback: DecisionFeedbackValue | null;
  readonly questionVersion: number;
  readonly legacyCardActive: boolean;
  readonly legacyCardVersion: number;
} {
  const {
    serverId,
    agentId,
    cardId,
    ledgerEntryId,
    openedAt,
    questionId,
    isSingleQuestion = false,
    fallbackQuestionFeedback,
    fallbackCardFeedback,
    fallbackCardVersion,
  } = params;
  const revision = useFeedbackStoreRevision();
  return useMemo(() => {
    const qState = resolveEffectiveQuestionDecisionFeedback({
      serverId,
      agentId,
      cardId,
      ledgerEntryId,
      openedAt,
      questionId,
      fallbackQuestionFeedback,
    });
    const cardState = isSingleQuestion
      ? resolveEffectiveDecisionFeedback({
          serverId,
          agentId,
          cardId,
          ledgerEntryId,
          openedAt,
          fallbackFeedback: fallbackCardFeedback,
          fallbackVersion: fallbackCardVersion,
        })
      : { feedback: null, version: 0 };
    const legacyCardActive = isSingleQuestion && cardState.feedback === "skip_next_time";
    return {
      active: qState.feedback === "skip_next_time" || legacyCardActive,
      questionFeedback: qState.feedback,
      questionVersion: qState.version,
      legacyCardActive,
      legacyCardVersion: cardState.version,
    };
  }, [
    agentId,
    cardId,
    fallbackCardFeedback,
    fallbackCardVersion,
    fallbackQuestionFeedback,
    isSingleQuestion,
    ledgerEntryId,
    openedAt,
    questionId,
    revision,
    serverId,
  ]);
}

export function useCardMarkedQuestionsSummary(params: {
  readonly serverId: string;
  readonly agentId: string;
  readonly cardId?: string | null;
  readonly ledgerEntryId?: string | null;
  readonly openedAt?: string | null;
  readonly questionIds: readonly string[];
  readonly fallbackQuestionFeedback?: QuestionFeedbackMap;
  readonly fallbackCardFeedback?: DecisionFeedbackValue | null;
  readonly fallbackCardVersion?: number;
}): {
  readonly markedQuestionIds: ReadonlySet<string>;
  readonly markedCount: number;
  readonly legacyCardActive: boolean;
  readonly legacyCardVersion: number;
} {
  const {
    serverId,
    agentId,
    cardId,
    ledgerEntryId,
    openedAt,
    questionIds,
    fallbackQuestionFeedback,
    fallbackCardFeedback,
    fallbackCardVersion,
  } = params;
  const revision = useFeedbackStoreRevision();
  const idsKey = questionIds.join("\u0000");
  return useMemo(() => {
    const marked = new Set<string>();
    for (const qId of questionIds) {
      const state = resolveEffectiveQuestionDecisionFeedback({
        serverId,
        agentId,
        cardId,
        ledgerEntryId,
        openedAt,
        questionId: qId,
        fallbackQuestionFeedback,
      });
      if (state.feedback === "skip_next_time") {
        marked.add(qId);
      }
    }
    const cardState = resolveEffectiveDecisionFeedback({
      serverId,
      agentId,
      cardId,
      ledgerEntryId,
      openedAt,
      fallbackFeedback: fallbackCardFeedback,
      fallbackVersion: fallbackCardVersion,
    });
    const legacyCardActive = cardState.feedback === "skip_next_time";
    if (legacyCardActive && questionIds.length === 1 && questionIds[0]) {
      marked.add(questionIds[0]);
    }
    return {
      markedQuestionIds: marked,
      markedCount: marked.size,
      legacyCardActive,
      legacyCardVersion: cardState.version,
    };
  }, [
    agentId,
    cardId,
    fallbackCardFeedback,
    fallbackCardVersion,
    fallbackQuestionFeedback,
    idsKey,
    ledgerEntryId,
    openedAt,
    revision,
    serverId,
  ]);
}

export function resetDecisionFeedbackStoreForTests(): void {
  const state = getState();
  state.revision = 0;
  state.hosts.clear();
  state.listeners.clear();
}
