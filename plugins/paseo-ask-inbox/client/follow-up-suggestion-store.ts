import { useCallback, useEffect, useSyncExternalStore } from "react";
import type {
  FollowUpSuggestion,
  FollowUpSuggestionEvent,
} from "../shared/follow-up-suggestion";
import { isUnsupportedRpcError } from "./rpc-error";

const UNWATCH_DELAY_MS = 30_000;
const MAX_IDLE_SESSIONS = 20;
const MAX_LOCAL_DISMISSED_IDS = 12;

export interface SpawnFollowUpTopicOutput {
  readonly ok: boolean;
  readonly agentId?: string;
  readonly workspaceId?: string | null;
  readonly botId?: string | null;
  readonly deduplicated?: boolean;
  readonly stale?: boolean;
  readonly error?: string;
}

export interface FollowUpSuggestionTransport {
  readonly watch: (
    agentId: string,
    onEvent: (event: FollowUpSuggestionEvent) => void,
    /** The host is unreachable, or runs an older plugin version without follow-up suggestions. */
    onUnavailable: () => void,
  ) => { release: () => void };
  readonly dismiss: (agentId: string, suggestionId: string) => Promise<{ ok: boolean } | void>;
  readonly spawnTopic?: (agentId: string, suggestionId: string) => Promise<SpawnFollowUpTopicOutput>;
}

interface Session {
  suggestion: FollowUpSuggestion | null;
  retainedDuringActiveTurn: boolean;
  version: number;
  ready: boolean;
  unsupported: boolean;
  snapshot: FollowUpSuggestionState;
  readonly localDismissedIds: Set<string>;
  refs: number;
  release: (() => void) | null;
  idleTimer: ReturnType<typeof setTimeout> | null;
}

interface FollowUpSuggestionStoreState {
  readonly sessions: Map<string, Session>;
  readonly transports: Map<string, FollowUpSuggestionTransport>;
  readonly unsupportedHosts: Set<string>;
  readonly listeners: Set<() => void>;
}

const STORE_KEY = Symbol.for("paseo-ask-inbox.follow-up-suggestions.v1");

export interface FollowUpSuggestionState {
  readonly suggestion: FollowUpSuggestion | null;
  readonly retainedDuringActiveTurn: boolean;
  readonly ready: boolean;
}

const EMPTY_STATE: FollowUpSuggestionState = Object.freeze({
  suggestion: null,
  retainedDuringActiveTurn: false,
  ready: false,
});

function getStore(): FollowUpSuggestionStoreState {
  const g = globalThis as typeof globalThis & { [STORE_KEY]?: FollowUpSuggestionStoreState };
  if (!g[STORE_KEY]) {
    g[STORE_KEY] = {
      sessions: new Map(),
      transports: new Map(),
      unsupportedHosts: new Set(),
      listeners: new Set(),
    };
  }
  return g[STORE_KEY];
}

function keyOf(serverId: string, agentId: string): string {
  return `${serverId}::${agentId}`;
}

function emit(): void {
  for (const listener of getStore().listeners) listener();
}

export function subscribeFollowUpSuggestions(listener: () => void): () => void {
  const { listeners } = getStore();
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function refreshSnapshot(session: Session): void {
  session.snapshot = Object.freeze({
    suggestion: session.suggestion,
    retainedDuringActiveTurn: session.retainedDuringActiveTurn,
    ready: session.ready,
  });
}

function getSession(serverId: string, agentId: string): Session {
  const store = getStore();
  const key = keyOf(serverId, agentId);
  let session = store.sessions.get(key);
  if (!session) {
    const unsupported = store.unsupportedHosts.has(serverId);
    session = {
      suggestion: null,
      retainedDuringActiveTurn: false,
      version: -1,
      ready: unsupported,
      unsupported,
      snapshot: Object.freeze({
        suggestion: null,
        retainedDuringActiveTurn: false,
        ready: unsupported,
      }),
      localDismissedIds: new Set(),
      refs: 0,
      release: null,
      idleTimer: null,
    };
    store.sessions.set(key, session);
  }
  return session;
}

function markLocalDismissed(session: Session, suggestionId: string): void {
  session.localDismissedIds.add(suggestionId);
  while (session.localDismissedIds.size > MAX_LOCAL_DISMISSED_IDS) {
    const oldest = session.localDismissedIds.values().next().value;
    if (!oldest) break;
    session.localDismissedIds.delete(oldest);
  }
  if (session.suggestion?.id === suggestionId) {
    session.suggestion = null;
    session.retainedDuringActiveTurn = false;
    refreshSnapshot(session);
    emit();
  }
}

function receive(session: Session, event: FollowUpSuggestionEvent): void {
  if (event.version < session.version) return;
  session.version = event.version;
  session.ready = true;
  const next =
    event.suggestion && !session.localDismissedIds.has(event.suggestion.id)
      ? event.suggestion
      : null;
  const nextRetained = next !== null && event.retainedDuringActiveTurn === true;
  if (
    session.suggestion?.id === next?.id &&
    session.suggestion?.question === next?.question &&
    session.retainedDuringActiveTurn === nextRetained
  ) {
    refreshSnapshot(session);
    emit();
    return;
  }
  session.suggestion = next;
  session.retainedDuringActiveTurn = nextRetained;
  refreshSnapshot(session);
  emit();
}

function open(serverId: string, agentId: string, session: Session): void {
  const store = getStore();
  if (store.unsupportedHosts.has(serverId) || session.unsupported) {
    if (!session.ready) {
      session.ready = true;
      refreshSnapshot(session);
      emit();
    }
    return;
  }
  const transport = store.transports.get(serverId);
  if (!transport || session.release || !session.refs) return;
  session.release = transport.watch(
    agentId,
    (event) => receive(session, event),
    () => {
      session.suggestion = null;
      session.retainedDuringActiveTurn = false;
      session.ready = true;
      refreshSnapshot(session);
      emit();
    },
  ).release;
}

function close(session: Session): void {
  session.release?.();
  session.release = null;
}

function dropIdleSessions(): void {
  const { sessions } = getStore();
  for (const [key, session] of sessions) {
    if (sessions.size <= MAX_IDLE_SESSIONS) return;
    if (!session.refs && !session.idleTimer) sessions.delete(key);
  }
}

export function retainFollowUpSuggestion(serverId: string, agentId: string): () => void {
  const { sessions } = getStore();
  const key = keyOf(serverId, agentId);
  const session = getSession(serverId, agentId);
  sessions.delete(key);
  sessions.set(key, session);
  session.refs += 1;
  if (session.idleTimer) clearTimeout(session.idleTimer);
  session.idleTimer = null;
  open(serverId, agentId, session);
  return () => {
    session.refs = Math.max(0, session.refs - 1);
    if (session.refs > 0) return;
    session.idleTimer = setTimeout(() => {
      session.idleTimer = null;
      close(session);
      dropIdleSessions();
    }, UNWATCH_DELAY_MS);
  };
}

export function markHostFollowUpSuggestionUnsupported(serverId: string): void {
  const store = getStore();
  store.unsupportedHosts.add(serverId);
  for (const [key, session] of store.sessions) {
    if (!key.startsWith(`${serverId}::`)) continue;
    session.unsupported = true;
    session.suggestion = null;
    session.retainedDuringActiveTurn = false;
    session.ready = true;
    refreshSnapshot(session);
    close(session);
  }
  emit();
}

export function registerFollowUpSuggestionTransport(
  serverId: string,
  transport: FollowUpSuggestionTransport,
): () => void {
  const store = getStore();
  const ofHost = () => [...store.sessions].filter(([key]) => key.startsWith(`${serverId}::`));
  for (const [, session] of ofHost()) close(session);
  store.unsupportedHosts.delete(serverId);
  store.transports.set(serverId, transport);
  for (const [key, session] of ofHost()) {
    session.unsupported = false;
    session.version = -1;
    open(serverId, key.slice(serverId.length + 2), session);
  }
  return () => {
    if (store.transports.get(serverId) !== transport) return;
    for (const [, session] of ofHost()) {
      close(session);
      session.version = -1;
    }
    store.transports.delete(serverId);
  };
}

export function getFollowUpSuggestionState(
  serverId: string,
  agentId: string,
): FollowUpSuggestionState {
  const session = getStore().sessions.get(keyOf(serverId, agentId));
  if (!session) return EMPTY_STATE;
  return session.snapshot;
}

export function shouldShowFollowUpSuggestion(params: {
  readonly suggestion: FollowUpSuggestion | null;
  readonly canSend: boolean;
  readonly isBusy: boolean;
  readonly retainedDuringActiveTurn: boolean;
  readonly hasRawComposerText: boolean;
  readonly hasPendingPermissions: boolean;
}): boolean {
  return Boolean(
    params.suggestion &&
      params.canSend &&
      (!params.isBusy || params.retainedDuringActiveTurn) &&
      !params.hasRawComposerText &&
      !params.hasPendingPermissions,
  );
}

export function dismissFollowUpSuggestion(
  serverId: string,
  agentId: string,
  suggestionId: string,
): void {
  if (!serverId || !agentId || !suggestionId) return;
  const store = getStore();
  const session = getSession(serverId, agentId);
  markLocalDismissed(session, suggestionId);
  const transport = store.transports.get(serverId);
  if (transport && !store.unsupportedHosts.has(serverId)) {
    void transport.dismiss(agentId, suggestionId).catch(() => {});
  }
}

export async function spawnFollowUpTopic(
  serverId: string,
  agentId: string,
  suggestionId: string,
): Promise<SpawnFollowUpTopicOutput> {
  if (!serverId || !agentId || !suggestionId) {
    return { ok: false, error: "参数无效" };
  }
  const store = getStore();
  const transport = store.transports.get(serverId);
  if (!transport || store.unsupportedHosts.has(serverId) || typeof transport.spawnTopic !== "function") {
    return { ok: false, error: "当前主机暂不支持一键另开话题，请先升级主机插件" };
  }
  try {
    const result = await transport.spawnTopic(agentId, suggestionId);
    if (result.ok && result.agentId) {
      markLocalDismissed(getSession(serverId, agentId), suggestionId);
    }
    return result;
  } catch (error) {
    if (isUnsupportedRpcError(error)) {
      return { ok: false, error: "当前主机插件版本较旧，暂不支持一键另开话题" };
    }
    return {
      ok: false,
      error: error instanceof Error && error.message ? error.message : "开启新话题失败",
    };
  }
}

export function useFollowUpSuggestionState(
  serverId: string,
  agentId: string,
): FollowUpSuggestionState {
  useEffect(() => retainFollowUpSuggestion(serverId, agentId), [serverId, agentId]);
  const read = useCallback(
    () => getStore().sessions.get(keyOf(serverId, agentId))?.snapshot ?? EMPTY_STATE,
    [agentId, serverId],
  );
  return useSyncExternalStore(subscribeFollowUpSuggestions, read, read);
}

export function useFollowUpSuggestion(serverId: string, agentId: string): FollowUpSuggestion | null {
  return useFollowUpSuggestionState(serverId, agentId).suggestion;
}

export interface AcceptComposerTarget {
  readonly prompt: string;
  setPrompt(text: string): void;
  focus(options?: { selection?: { start: number; end: number } }): Promise<void>;
}

export type AcceptFollowUpResult = "accepted" | "no-composer" | "non-empty" | "composing";

/**
 * Synchronous shared accept entry for both pill click/tap and Tab shortcut.
 * Checks raw (untrimmed) SDK prompt, live DOM text (guarding against debounced draft staging),
 * and IME composition before writing and focusing synchronously inside the user gesture.
 */
export function acceptFollowUpIntoComposer(params: {
  readonly composer: AcceptComposerTarget | undefined;
  readonly question: string;
  readonly domText: string | null;
  readonly isComposing: boolean;
  readonly onDismiss: () => void;
}): AcceptFollowUpResult {
  const { composer, question, domText, isComposing, onDismiss } = params;
  if (!composer) return "no-composer";
  if (isComposing) return "composing";
  if (composer.prompt.length > 0) return "non-empty";
  if (domText !== null && domText.length > 0) return "non-empty";

  composer.setPrompt(question);
  void composer
    .focus({ selection: { start: question.length, end: question.length } })
    .catch(() => {});
  onDismiss();
  return "accepted";
}

export function resetFollowUpSuggestionStoreForTests(): void {
  const store = getStore();
  for (const session of store.sessions.values()) {
    if (session.idleTimer) clearTimeout(session.idleTimer);
    close(session);
  }
  store.sessions.clear();
  store.transports.clear();
  store.unsupportedHosts.clear();
}
