import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
import { cardOpenedAt, isProvisionalSettledCard, type AskCardAnchor, type AskCardData } from "../shared/ask-card";
import type { SettledCardEvent } from "../shared/rpc";

const UNWATCH_DELAY_MS = 30_000;
const MAX_IDLE_SESSIONS = 20;

export interface SettledCardTransport {
  readonly watch: (
    agentId: string,
    onEvent: (event: SettledCardEvent) => void,
    /** The host is unreachable, or runs a version without settled cards. */
    onUnavailable: () => void,
  ) => { release: () => void };
}

interface Session {
  cards: ReadonlyMap<string, AskCardData>;
  /** False until the host said which cards exist, or could not. */
  ready: boolean;
  /** The snapshot being received. The cards shown stay until it is complete. */
  snapshot: Map<string, AskCardData> | null;
  /** Cards that were settled and are open again, so an old row of theirs stays hidden. */
  readonly removed: Set<string>;
  refs: number;
  release: (() => void) | null;
  idleTimer: ReturnType<typeof setTimeout> | null;
}

interface SettledCardStoreState {
  readonly sessions: Map<string, Session>;
  readonly transports: Map<string, SettledCardTransport>;
  readonly listeners: Set<() => void>;
}

// Each connected host loads its own copy of this bundle, so the store lives on globalThis. The key
// changes with the shape: a host still running an older version keeps its own store.
const STORE_KEY = Symbol.for("paseo-ask-inbox.settled-cards.v1");
const NO_CARDS: ReadonlyMap<string, AskCardData> = new Map();
const NONE: readonly AskCardData[] = [];

function getStore(): SettledCardStoreState {
  const g = globalThis as typeof globalThis & { [STORE_KEY]?: SettledCardStoreState };
  g[STORE_KEY] ??= { sessions: new Map(), transports: new Map(), listeners: new Set() };
  return g[STORE_KEY];
}

function keyOf(serverId: string, agentId: string): string {
  return `${serverId}::${agentId}`;
}

function getSession(serverId: string, agentId: string): Session {
  const { sessions } = getStore();
  const key = keyOf(serverId, agentId);
  let session = sessions.get(key);
  if (!session) {
    session = {
      cards: NO_CARDS, ready: false, snapshot: null, removed: new Set(), refs: 0, release: null, idleTimer: null,
    };
    sessions.set(key, session);
  }
  return session;
}

function emit(): void {
  for (const listener of getStore().listeners) listener();
}

export function subscribeSettledCards(listener: () => void): () => void {
  const { listeners } = getStore();
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function receive(session: Session, event: SettledCardEvent): void {
  if (event.kind === "snapshot") {
    if (event.first) session.snapshot = new Map();
    // The rest of a snapshot whose start was lost says nothing about which cards are gone.
    if (!session.snapshot) return;
    for (const card of event.cards) session.snapshot.set(card.cardId, card);
    if (!event.done) return;
    for (const cardId of session.cards.keys()) session.removed.add(cardId);
    session.cards = session.snapshot;
    session.snapshot = null;
    session.ready = true;
  } else {
    const cards = new Map(session.cards);
    for (const card of event.upserts) cards.set(card.cardId, card);
    for (const cardId of event.removes) {
      cards.delete(cardId);
      session.removed.add(cardId);
    }
    session.cards = cards;
  }
  for (const cardId of session.cards.keys()) session.removed.delete(cardId);
  emit();
}

function open(serverId: string, agentId: string, session: Session): void {
  const transport = getStore().transports.get(serverId);
  if (!transport || session.release || !session.refs) return;
  session.release = transport.watch(
    agentId,
    (event) => receive(session, event),
    () => {
      session.snapshot = null;
      if (session.ready) return;
      session.ready = true;
      emit();
    },
  ).release;
}

function close(session: Session): void {
  session.release?.();
  session.release = null;
  session.snapshot = null;
}

function dropIdleSessions(): void {
  const { sessions } = getStore();
  for (const [key, session] of sessions) {
    if (sessions.size <= MAX_IDLE_SESSIONS) return;
    if (!session.refs && !session.idleTimer) sessions.delete(key);
  }
}

export function retainSettledCards(serverId: string, agentId: string): () => void {
  const { sessions } = getStore();
  const key = keyOf(serverId, agentId);
  const session = getSession(serverId, agentId);
  // Most recently used last, so the idle limit drops the oldest chat.
  sessions.delete(key);
  sessions.set(key, session);
  session.refs += 1;
  if (session.idleTimer) clearTimeout(session.idleTimer);
  session.idleTimer = null;
  open(serverId, agentId, session);
  return () => {
    session.refs -= 1;
    if (session.refs) return;
    session.idleTimer = setTimeout(() => {
      session.idleTimer = null;
      close(session);
      dropIdleSessions();
    }, UNWATCH_DELAY_MS);
  };
}

export function registerSettledCardTransport(
  serverId: string,
  transport: SettledCardTransport,
): () => void {
  const { sessions, transports } = getStore();
  const ofHost = () => [...sessions].filter(([key]) => key.startsWith(`${serverId}::`));
  for (const [, session] of ofHost()) close(session);
  transports.set(serverId, transport);
  for (const [key, session] of ofHost()) open(serverId, key.slice(serverId.length + 2), session);
  return () => {
    if (transports.get(serverId) !== transport) return;
    for (const [, session] of ofHost()) close(session);
    transports.delete(serverId);
  };
}

export function listAnchors(serverId: string): { card: AskCardData; anchor: AskCardAnchor }[] {
  return [...getStore().sessions]
    .filter(([key]) => key.startsWith(`${serverId}::`))
    .flatMap(([, { cards }]) => [...cards.values()])
    .flatMap((card) => (card.anchor ? [{ card, anchor: card.anchor }] : []));
}

/** The conversation's settled cards, kept in step with its host while a component uses them. */
export function useSettledCards(serverId: string, agentId: string) {
  useEffect(() => retainSettledCards(serverId, agentId), [serverId, agentId]);
  const readCards = useCallback(
    () => getStore().sessions.get(keyOf(serverId, agentId))?.cards ?? NO_CARDS,
    [agentId, serverId],
  );
  const readReady = useCallback(
    () => getStore().sessions.get(keyOf(serverId, agentId))?.ready ?? false,
    [agentId, serverId],
  );
  const cards = useSyncExternalStore(subscribeSettledCards, readCards, readCards);
  const ready = useSyncExternalStore(subscribeSettledCards, readReady, readReady);
  const isRemoved = useCallback(
    (cardId: string) =>
      getStore().sessions.get(keyOf(serverId, agentId))?.removed.has(cardId) ?? false,
    [agentId, serverId],
  );
  return { cards, ready, isRemoved };
}

export interface ShownMessage {
  readonly messageId?: string;
  readonly contentHash: string;
  readonly timestampMs: number;
}

function isUnder(anchor: AskCardAnchor | null | undefined, message: ShownMessage): boolean {
  if (!anchor || "callId" in anchor) return false;
  // One provider message can be cut in two by a tool call, and both parts keep its id.
  if (anchor.contentHash !== message.contentHash) return false;
  if (anchor.messageId && message.messageId && anchor.messageId !== message.messageId) return false;
  if (anchor.messageId && message.messageId && !anchor.repeated) return true;
  // Equal replies such as "Done." are told apart by when they were written.
  return Math.abs(Date.parse(anchor.at) - message.timestampMs) <= 1_000;
}

export function useCardsUnderMessage(
  serverId: string,
  agentId: string,
  { messageId, contentHash, timestampMs }: ShownMessage,
): readonly AskCardData[] {
  const { cards } = useSettledCards(serverId, agentId);
  return useMemo(() => {
    const own = [...cards.values()].filter((card) =>
      isUnder(card.anchor, { messageId, contentHash, timestampMs }),
    );
    return own.length ? own.sort((a, b) => a.createdAt.localeCompare(b.createdAt)) : NONE;
  }, [cards, contentHash, messageId, timestampMs]);
}

export function hasAnchoredCardForHash(serverId: string | null, contentHash: string): boolean {
  if (!serverId) return false;
  const prefix = `${serverId}::`;
  for (const [key, session] of getStore().sessions) {
    if (!key.startsWith(prefix)) continue;
    for (const card of session.cards.values()) {
      if (card.anchor && !("callId" in card.anchor) && card.anchor.contentHash === contentHash) {
        return true;
      }
    }
  }
  return false;
}

export function hasProvisionalSettledCard(
  serverId: string,
  agentId: string,
  cardId: string,
  openedAt: string,
): boolean {
  const card = getStore().sessions.get(keyOf(serverId, agentId))?.cards.get(cardId);
  return Boolean(card && isProvisionalSettledCard(card) && cardOpenedAt(card) === openedAt);
}

export function resetSettledCardsForTests(): void {
  const store = getStore();
  for (const session of store.sessions.values()) if (session.idleTimer) clearTimeout(session.idleTimer);
  store.sessions.clear();
  store.transports.clear();
}
