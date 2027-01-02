import { useCallback, useSyncExternalStore } from "react";
import { createHostToggleStore } from "./host-toggle-store";

const REPLY_FOLD_STORE_KEY = Symbol.for("paseo-ask-inbox.reply-fold-store.v1");
const MAX_REPLIES = 300;
const MAX_STREAMING_REPLIES = 16;
/**
 * Coming back to a chat or to the app first delivers what was missed, sometimes as a burst of
 * streamed text. Only text that arrives after this long counts as streaming in front of the user.
 */
const MISSED_TEXT_WINDOW_MS = 2_000;

const setting = createHostToggleStore("paseo-ask-inbox.reply-fold-setting.v1");
export const attachReplyFoldStorage = setting.attachStorage;
export const subscribeReplyFoldEnabled = setting.subscribe;
export const isReplyFoldEnabled = setting.isEnabled;
export const useReplyFoldEnabled = setting.useEnabled;
export const setReplyFoldEnabled = setting.setByUser;
export const syncReplyFoldEnabled = setting.syncFromHost;

/** What was opened and closed in one reply. */
export interface ReplyFold {
  /** Applies to every section the user has not opened or closed alone. */
  readonly open: boolean;
  readonly sections: ReadonlyMap<number, boolean>;
}

interface StreamingReply {
  readonly messageId: string | undefined;
  readonly text: string;
  readonly lastTextAt: number;
}

interface ReplyFoldState {
  /** Kept outside the rows: the native list unmounts a row that scrolls away. */
  readonly folds: Map<string, ReplyFold>;
  readonly listeners: Set<() => void>;
  /** When each mounted copy of a chat last came on screen. Absent while it is hidden. */
  readonly onScreenSince: Map<object, { readonly chatKey: string; readonly at: number }>;
  streaming: readonly StreamingReply[];
}

const FOLDED: ReplyFold = { open: false, sections: new Map() };
const WATCHED: ReplyFold = { open: true, sections: new Map() };

const shared = globalThis as typeof globalThis & { [REPLY_FOLD_STORE_KEY]?: ReplyFoldState };

function createInitialState(): ReplyFoldState {
  return { folds: new Map(), listeners: new Set(), onScreenSince: new Map(), streaming: [] };
}

function getState(): ReplyFoldState {
  return (shared[REPLY_FOLD_STORE_KEY] ??= createInitialState());
}

function chatKeyOf(serverId: string, agentId: string): string {
  return JSON.stringify([serverId, agentId]);
}

/**
 * Names a reply by its text. A finished reply can be redrawn with another id or timestamp once the
 * host sends its stored copy, and it must not close then.
 */
export function replyFoldKey(serverId: string, agentId: string, contentHash: string): string {
  return `${chatKeyOf(serverId, agentId)}${contentHash}`;
}

function writeFold(state: ReplyFoldState, key: string, fold: ReplyFold): void {
  state.folds.delete(key);
  state.folds.set(key, fold);
  if (state.folds.size > MAX_REPLIES) state.folds.delete(state.folds.keys().next().value!);
}

function updateFold(key: string, fold: ReplyFold): void {
  const state = getState();
  writeFold(state, key, fold);
  for (const listener of state.listeners) listener();
}

export function readReplyFold(key: string): ReplyFold {
  return getState().folds.get(key) ?? FOLDED;
}

export function useReplyFold(key: string): ReplyFold {
  const subscribe = useCallback((listener: () => void) => {
    const { listeners } = getState();
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }, []);
  const read = useCallback(() => readReplyFold(key), [key]);
  return useSyncExternalStore(subscribe, read, read);
}

export function isSectionOpen(fold: ReplyFold, sectionId: number): boolean {
  return fold.sections.get(sectionId) ?? fold.open;
}

export function setSectionsOpen(
  key: string,
  sectionIds: readonly number[],
  open: boolean,
): void {
  const fold = readReplyFold(key);
  const sections = new Map(fold.sections);
  for (const id of sectionIds) sections.set(id, open);
  updateFold(key, { ...fold, sections });
}

/** Marks a mounted chat as being in front of the user until the returned function runs. */
export function markChatOnScreen(serverId: string, agentId: string): () => void {
  const { onScreenSince } = getState();
  const mark = {};
  onScreenSince.set(mark, { chatKey: chatKeyOf(serverId, agentId), at: Date.now() });
  return () => {
    onScreenSince.delete(mark);
  };
}

function isSameReply(
  reply: StreamingReply,
  messageId: string | undefined,
  laterText: string,
): boolean {
  if (reply.messageId && messageId && reply.messageId !== messageId) return false;
  return laterText.startsWith(reply.text);
}

export function noteReplyStreaming(item: { text: string; messageId?: string }): void {
  const text = item.text.trim();
  if (!text) return;
  const state = getState();
  state.streaming = [
    ...state.streaming.filter((reply) => !isSameReply(reply, item.messageId, text)),
    { messageId: item.messageId, text, lastTextAt: Date.now() },
  ].slice(-MAX_STREAMING_REPLIES);
}

/**
 * Starts a reply open if it finished while the user was watching its text arrive. The host holds
 * back the rows of a hidden chat and draws them when the chat is shown again, so a row appearing on
 * screen does not tell. This asks whether the chat was already on screen, and had been since before
 * the last text arrived.
 */
export function noteReplyFinished(
  item: { text: string; messageId?: string },
  contentHash: string,
): void {
  const state = getState();
  const text = item.text.trim();
  const streamed = state.streaming.find((reply) => isSameReply(reply, item.messageId, text));
  if (!streamed) return;
  for (const { chatKey, at } of state.onScreenSince.values()) {
    const key = `${chatKey}${contentHash}`;
    if (streamed.lastTextAt - at >= MISSED_TEXT_WINDOW_MS && !state.folds.has(key)) {
      // The host calls this while it renders. The reply has no row yet, so nobody is subscribed.
      writeFold(state, key, WATCHED);
    }
  }
}

export function resetReplyFoldStoreForTests(): void {
  setting.resetForTests();
  shared[REPLY_FOLD_STORE_KEY] = createInitialState();
}
