import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import type { getPaseoClient, PluginComposer, PluginPaseoApi } from "@getpaseo/plugin/client";
import { useCallback, useEffect, useSyncExternalStore } from "react";
import { z } from "zod";
import type {
  resolveUncertainOutboxRpc,
  restoreFailedAnnotationsRpc,
  retryFailedAnnotationsRpc,
  sendAnnotationsRpc,
} from "../shared/rpc";
import {
  ANNOTATION_NOTE_MAX_LENGTH,
  ANNOTATION_OPS_MAX_PER_CALL,
  annotationDeleteSchema,
  applyAnnotationOpsToState,
  chatAnnotationEntrySchema,
  isSentAnnotation,
  type AnnotationApplyResult,
  type AnnotationDelete,
  type AnnotationOps,
  type AnnotationSessionEvent,
  type ChatAnnotationEntry,
} from "../shared/chat-annotation-record";
import {
  appendAnnotationsToPrompt,
  mergeAnnotationsWithComposerText,
  normalizeLegacyMessageKey,
  sanitizeSelectedQuote,
  sortChatAnnotations,
  type ChatBlockKind,
} from "../shared/chat-annotations";
import { recordLocalReplyIntent } from "./local-action-tracker";

const TYPING_FLUSH_DELAY_MS = 400;
const RETRY_DELAYS_MS = [1_000, 3_000, 10_000];
const UNWATCH_DELAY_MS = 30_000;

const unsyncedOpSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("upsert"), entry: chatAnnotationEntrySchema }),
  z.object({
    kind: z.literal("delete"),
    serverId: z.string().min(1),
    agentId: z.string().min(1),
    del: annotationDeleteSchema,
  }),
]);

type UnsyncedOp = Readonly<z.output<typeof unsyncedOpSchema>>;

const rawListSchema = z.object({ entries: z.array(z.unknown()).catch([]) });

/** Device storage for changes the owning host has not confirmed yet. */
export interface ChatAnnotationStorageAdapter {
  readonly readUnsynced: () => string | null;
  /** Returns true only when the serialized queue was durably written. */
  readonly writeUnsynced: (serialized: string | null) => boolean;
  /** Drafts written by versions that kept annotations only on the device. */
  readonly readLegacyDrafts: () => string | null;
  readonly writeLegacyDrafts: (serialized: string | null) => boolean;
  /** Optional cross-tab change subscription on web. */
  readonly subscribeUnsynced?: (onChange: () => void) => () => void;
}

export interface AnnotationTransport {
  readonly watch: (
    agentId: string,
    onEvent: (event: AnnotationSessionEvent) => void,
  ) => { release: () => void };
  readonly apply: (agentId: string, ops: AnnotationOps) => Promise<AnnotationApplyResult | void>;
  /** Optional host-outbox methods for rolling-upgrade compatibility with older host bundles. */
  readonly supportsAsyncSend?: () => boolean;
  readonly send?: (
    input: RpcInput<typeof sendAnnotationsRpc>,
  ) => Promise<RpcOutput<typeof sendAnnotationsRpc>>;
  readonly retryFailed?: (
    agentId: string,
    outboxId: string,
  ) => Promise<RpcOutput<typeof retryFailedAnnotationsRpc>>;
  readonly restoreFailed?: (
    agentId: string,
    outboxId: string,
  ) => Promise<RpcOutput<typeof restoreFailedAnnotationsRpc>>;
  readonly resolveUncertain?: (
    agentId: string,
    outboxId: string,
    action: "recheck" | "retry" | "abandon",
  ) => Promise<RpcOutput<typeof resolveUncertainOutboxRpc>>;
}

export interface AnnotationSession {
  /** Unsent notes with text, in conversation order. */
  readonly pending: readonly ChatAnnotationEntry[];
  /** Sent notes (including delivering/failed/uncertain), in conversation order. */
  readonly sent: readonly ChatAnnotationEntry[];
  /** Sent notes whose host background delivery was definitely rejected. */
  readonly failed: readonly ChatAnnotationEntry[];
  /** Sent notes whose delivery receipt is unverified. */
  readonly uncertain: readonly ChatAnnotationEntry[];
  /** Count of sent notes currently delivering in the host outbox. */
  readonly deliveringCount: number;
  /** The note open in the inline editor, which may still be empty. */
  readonly editing: ChatAnnotationEntry | null;
  readonly sending: boolean;
}

/**
 * The bar appears whenever there is any non-empty draft to send (including the first one while
 * its inline editor is open) or any sent annotation to review in this session.
 */
export function shouldShowAnnotationBar(session: AnnotationSession): boolean {
  return session.pending.length > 0 || session.sent.length > 0;
}

interface EditingBaseline {
  readonly id: string;
  readonly isNew: boolean;
  readonly note: string;
  readonly quoteText: string;
  readonly isPartialQuote: boolean;
}

interface SessionRecord {
  readonly serverId: string;
  readonly agentId: string;
  readonly entries: ReadonlyMap<string, ChatAnnotationEntry>;
  readonly deletedAt: ReadonlyMap<string, number>;
  readonly editingId: string | null;
  readonly editingBaseline: EditingBaseline | null;
  readonly sending: boolean;
  readonly hydratedFromHost: boolean;
  readonly view: AnnotationSession;
}

interface SessionWatch {
  refs: number;
  release: (() => void) | null;
  unwatchTimer: ReturnType<typeof setTimeout> | null;
}

interface SessionSync {
  timer: ReturnType<typeof setTimeout> | null;
  inFlight: boolean;
  failures: number;
}

interface PendingSendIntent {
  readonly intentKey: string;
  readonly messageId: string;
}

interface ChatAnnotationStoreState {
  sessions: Map<string, SessionRecord>;
  unsynced: Map<string, UnsyncedOp>;
  ackedOps: Map<string, number>;
  pendingSendIntents: Map<string, PendingSendIntent>;
  syncs: Map<string, SessionSync>;
  watches: Map<string, SessionWatch>;
  transports: Map<string, AnnotationTransport>;
  enabledByHost: Map<string, boolean>;
  userOverriddenHosts: Set<string>;
  hostControllers: Map<string, (enabled: boolean, source: "sync" | "user") => void>;
  listeners: Set<() => void>;
  storage: ChatAnnotationStorageAdapter;
  releaseStorageSub: (() => void) | null;
  now: () => number;
}

// Each connected host loads its own copy of this bundle, so the store lives on globalThis. The key
// changes with the shape: a host still running an older version keeps its own store.
const STORE_KEY = Symbol.for("paseo-ask-inbox.chat-annotations.v3");

const EMPTY_SESSION: AnnotationSession = {
  pending: [],
  sent: [],
  failed: [],
  uncertain: [],
  deliveringCount: 0,
  editing: null,
  sending: false,
};

const noopStorageAdapter: ChatAnnotationStorageAdapter = {
  readUnsynced: () => null,
  writeUnsynced: () => false,
  readLegacyDrafts: () => null,
  writeLegacyDrafts: () => false,
};

function createInitialState(): ChatAnnotationStoreState {
  return {
    sessions: new Map(),
    unsynced: new Map(),
    ackedOps: new Map(),
    pendingSendIntents: new Map(),
    syncs: new Map(),
    watches: new Map(),
    transports: new Map(),
    enabledByHost: new Map(),
    userOverriddenHosts: new Set(),
    hostControllers: new Map(),
    listeners: new Set(),
    storage: noopStorageAdapter,
    releaseStorageSub: null,
    now: Date.now,
  };
}

function getStore(): ChatAnnotationStoreState {
  const g = globalThis as typeof globalThis & { [STORE_KEY]?: ChatAnnotationStoreState };
  g[STORE_KEY] ??= createInitialState();
  return g[STORE_KEY];
}

function sessionKeyOf(serverId: string, agentId: string): string {
  return `${serverId}::${agentId}`;
}

function opKeyOf(serverId: string, agentId: string, id: string): string {
  return `${serverId}::${agentId}::${id}`;
}

function opTimestampOf(op: UnsyncedOp): number {
  return op.kind === "upsert" ? op.entry.updatedAt : op.del.deletedAt;
}

function opTargetOf(op: UnsyncedOp): { serverId: string; agentId: string; id: string } {
  return op.kind === "upsert"
    ? { serverId: op.entry.serverId, agentId: op.entry.agentId, id: op.entry.id }
    : { serverId: op.serverId, agentId: op.agentId, id: op.del.id };
}

function emit(store: ChatAnnotationStoreState): void {
  for (const listener of store.listeners) listener();
}

function hasText(entry: ChatAnnotationEntry): boolean {
  return entry.note.trim().length > 0;
}

function getSession(
  store: ChatAnnotationStoreState,
  serverId: string,
  agentId: string,
): SessionRecord {
  return (
    store.sessions.get(sessionKeyOf(serverId, agentId)) ?? {
      serverId,
      agentId,
      entries: new Map(),
      deletedAt: new Map(),
      editingId: null,
      editingBaseline: null,
      sending: false,
      hydratedFromHost: false,
      view: EMPTY_SESSION,
    }
  );
}

function updateSession(
  store: ChatAnnotationStoreState,
  session: SessionRecord,
  changes: Partial<
    Pick<
      SessionRecord,
      "entries" | "deletedAt" | "editingId" | "editingBaseline" | "sending" | "hydratedFromHost"
    >
  >,
): void {
  const next = { ...session, ...changes };
  const all = sortChatAnnotations([...next.entries.values()]);
  const sent = all.filter(isSentAnnotation);
  store.sessions.set(sessionKeyOf(session.serverId, session.agentId), {
    ...next,
    view: {
      pending: all.filter((entry) => !isSentAnnotation(entry) && hasText(entry)),
      sent,
      failed: sent.filter((entry) => entry.deliveryStatus === "failed"),
      uncertain: sent.filter((entry) => entry.deliveryStatus === "uncertain"),
      deliveringCount: sent.filter((entry) => entry.deliveryStatus === "delivering").length,
      editing: (next.editingId && next.entries.get(next.editingId)) || null,
      sending: next.sending,
    },
  });
  emit(store);
}

function parseJson(raw: string | null): unknown {
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function readStoredOps(adapter: ChatAnnotationStorageAdapter): Map<string, UnsyncedOp> {
  const result = new Map<string, UnsyncedOp>();
  const raw = rawListSchema.safeParse(parseJson(adapter.readUnsynced()));
  if (!raw.success) return result;
  for (const item of raw.data.entries) {
    const parsed = unsyncedOpSchema.safeParse(item);
    if (!parsed.success) continue;
    const op = parsed.data;
    const { serverId, agentId, id } = opTargetOf(op);
    const key = opKeyOf(serverId, agentId, id);
    const existing = result.get(key);
    if (!existing || opTimestampOf(op) > opTimestampOf(existing)) {
      result.set(key, op);
    }
  }
  return result;
}

function opWinsOver(incoming: UnsyncedOp, existing: UnsyncedOp): boolean {
  const inTs = opTimestampOf(incoming);
  const exTs = opTimestampOf(existing);
  if (inTs !== exTs) return inTs > exTs;
  return incoming.kind === "delete" && existing.kind === "upsert";
}

/**
 * Merges with any concurrent tab's stored queue before writing so two offline windows on the same
 * origin do not overwrite each other's queued operations.
 */
function persistUnsynced(store: ChatAnnotationStoreState): boolean {
  const merged = new Map<string, UnsyncedOp>(store.unsynced);
  for (const [key, external] of readStoredOps(store.storage)) {
    const ackedAt = store.ackedOps.get(key) ?? Number.NEGATIVE_INFINITY;
    if (opTimestampOf(external) <= ackedAt) continue;
    const mine = merged.get(key);
    if (!mine || opWinsOver(external, mine)) {
      merged.set(key, external);
    }
  }
  return store.storage.writeUnsynced(
    merged.size === 0 ? null : JSON.stringify({ entries: [...merged.values()] }),
  );
}

function getSync(store: ChatAnnotationStoreState, sessionKey: string): SessionSync {
  let sync = store.syncs.get(sessionKey);
  if (!sync) {
    sync = { timer: null, inFlight: false, failures: 0 };
    store.syncs.set(sessionKey, sync);
  }
  return sync;
}

function sessionHasUnsynced(
  store: ChatAnnotationStoreState,
  serverId: string,
  agentId: string,
): boolean {
  const prefix = opKeyOf(serverId, agentId, "");
  for (const key of store.unsynced.keys()) {
    if (key.startsWith(prefix)) return true;
  }
  return false;
}

function maybeEvictIdleSession(
  store: ChatAnnotationStoreState,
  serverId: string,
  agentId: string,
): void {
  const key = sessionKeyOf(serverId, agentId);
  const watch = store.watches.get(key);
  if (watch && watch.refs > 0) return;
  const session = store.sessions.get(key);
  if (!session || session.sending || session.editingId !== null) return;
  const sync = store.syncs.get(key);
  if (sync && (sync.inFlight || sync.timer !== null)) return;
  if (sessionHasUnsynced(store, serverId, agentId)) return;
  store.sessions.delete(key);
  store.syncs.delete(key);
  store.pendingSendIntents.delete(key);
}

function scheduleFlush(
  store: ChatAnnotationStoreState,
  serverId: string,
  agentId: string,
  delayMs: number,
): void {
  const sync = getSync(store, sessionKeyOf(serverId, agentId));
  if (sync.timer !== null) clearTimeout(sync.timer);
  sync.timer = setTimeout(() => {
    sync.timer = null;
    void flushSession(store, serverId, agentId);
  }, delayMs);
}

async function flushSession(
  store: ChatAnnotationStoreState,
  serverId: string,
  agentId: string,
): Promise<void> {
  const sync = getSync(store, sessionKeyOf(serverId, agentId));
  const transport = store.transports.get(serverId);
  if (!transport || sync.inFlight) return;
  const prefix = opKeyOf(serverId, agentId, "");
  const batch = [...store.unsynced]
    .filter(([key]) => key.startsWith(prefix))
    .slice(0, ANNOTATION_OPS_MAX_PER_CALL);
  if (batch.length === 0) return;

  const ops: AnnotationOps = { upserts: [], deletes: [] };
  for (const [, op] of batch) {
    if (op.kind === "upsert") ops.upserts.push(op.entry);
    else ops.deletes.push(op.del);
  }
  sync.inFlight = true;
  let delayMs = 0;
  let result: AnnotationApplyResult | void;
  try {
    result = await transport.apply(agentId, ops);
    sync.failures = 0;
    for (const [key, op] of batch) {
      if (store.unsynced.get(key) === op) {
        store.unsynced.delete(key);
        const prevAck = store.ackedOps.get(key) ?? Number.NEGATIVE_INFINITY;
        store.ackedOps.set(key, Math.max(prevAck, opTimestampOf(op)));
      }
    }
    persistUnsynced(store);
    if (result && (result.upserts.length > 0 || result.deletes.length > 0)) {
      receiveSessionEvent(store, serverId, agentId, {
        kind: "change",
        upserts: result.upserts,
        deletes: result.deletes,
      });
    }
  } catch {
    delayMs = RETRY_DELAYS_MS[Math.min(sync.failures, RETRY_DELAYS_MS.length - 1)]!;
    sync.failures += 1;
  } finally {
    sync.inFlight = false;
  }
  const hasMore = sessionHasUnsynced(store, serverId, agentId);
  if (hasMore && sync.timer === null) {
    scheduleFlush(store, serverId, agentId, delayMs);
  } else if (!hasMore) {
    maybeEvictIdleSession(store, serverId, agentId);
  }
}

function queueOps(
  store: ChatAnnotationStoreState,
  serverId: string,
  agentId: string,
  ops: { upserts?: readonly ChatAnnotationEntry[]; deletes?: readonly AnnotationDelete[] },
  delayMs = 0,
): boolean {
  for (const entry of ops.upserts ?? []) {
    const key = opKeyOf(serverId, agentId, entry.id);
    store.unsynced.set(key, { kind: "upsert", entry });
  }
  for (const del of ops.deletes ?? []) {
    const key = opKeyOf(serverId, agentId, del.id);
    store.unsynced.set(key, {
      kind: "delete",
      serverId,
      agentId,
      del,
    });
  }
  const persisted = persistUnsynced(store);
  scheduleFlush(store, serverId, agentId, delayMs);
  return persisted;
}

function overlayUnsynced(
  store: ChatAnnotationStoreState,
  serverId: string,
  agentId: string,
  entries: Map<string, ChatAnnotationEntry>,
  deletedAt: Map<string, number>,
): void {
  const prefix = opKeyOf(serverId, agentId, "");
  const upserts: ChatAnnotationEntry[] = [];
  const deletes: AnnotationDelete[] = [];
  for (const [key, op] of store.unsynced) {
    if (!key.startsWith(prefix)) continue;
    if (op.kind === "delete") deletes.push(op.del);
    else upserts.push(op.entry);
  }
  if (upserts.length === 0 && deletes.length === 0) return;
  applyAnnotationOpsToState({ entries, deletedAt }, { upserts, deletes }, { agentId, serverId });
}

function receiveSessionEvent(
  store: ChatAnnotationStoreState,
  serverId: string,
  agentId: string,
  event: AnnotationSessionEvent,
): void {
  const session = getSession(store, serverId, agentId);
  const editing = session.editingId ? session.entries.get(session.editingId) : undefined;
  let entries: Map<string, ChatAnnotationEntry>;
  let deletedAt: Map<string, number>;

  if (event.kind === "snapshot") {
    entries = new Map(
      event.entries.map((raw) => {
        const normalized = raw.serverId === serverId ? raw : { ...raw, serverId };
        return [normalized.id, normalized] as const;
      }),
    );
    deletedAt = new Map(session.deletedAt);
  } else {
    entries = new Map(session.entries);
    deletedAt = new Map(session.deletedAt);
    applyAnnotationOpsToState(
      { entries, deletedAt },
      { upserts: event.upserts, deletes: event.deletes },
      { agentId, serverId },
    );
  }
  overlayUnsynced(store, serverId, agentId, entries, deletedAt);

  // An empty note exists only in the editor on this device; the host never knows about it.
  if (editing && !hasText(editing) && !entries.has(editing.id)) {
    const tombstone = deletedAt.get(editing.id) ?? Number.NEGATIVE_INFINITY;
    if (editing.updatedAt > tombstone) {
      entries.set(editing.id, editing);
    }
  }

  const stillEditing = editing ? entries.get(editing.id) : undefined;
  const keepEditing = Boolean(stillEditing && !isSentAnnotation(stillEditing));
  updateSession(store, session, {
    entries,
    deletedAt,
    editingId: keepEditing ? stillEditing!.id : null,
    editingBaseline: keepEditing ? session.editingBaseline : null,
    ...(event.kind === "snapshot" ? { hydratedFromHost: true } : {}),
  });
}

function openWatch(store: ChatAnnotationStoreState, serverId: string, agentId: string): void {
  const watch = store.watches.get(sessionKeyOf(serverId, agentId));
  const transport = store.transports.get(serverId);
  if (!watch || watch.release || !transport) return;
  watch.release = transport.watch(agentId, (event) => {
    receiveSessionEvent(store, serverId, agentId, event);
  }).release;
}

export function retainAnnotationSession(serverId: string, agentId: string): () => void {
  const store = getStore();
  const key = sessionKeyOf(serverId, agentId);
  let watch = store.watches.get(key);
  if (!watch) {
    watch = { refs: 0, release: null, unwatchTimer: null };
    store.watches.set(key, watch);
  }
  watch.refs += 1;
  if (watch.unwatchTimer !== null) {
    clearTimeout(watch.unwatchTimer);
    watch.unwatchTimer = null;
  }
  openWatch(store, serverId, agentId);
  const retained = watch;
  return () => {
    retained.refs -= 1;
    if (retained.refs > 0) return;
    retained.unwatchTimer = setTimeout(() => {
      retained.release?.();
      if (store.watches.get(key) === retained) store.watches.delete(key);
      maybeEvictIdleSession(store, serverId, agentId);
    }, UNWATCH_DELAY_MS);
  };
}

export function registerAnnotationTransport(
  serverId: string,
  transport: AnnotationTransport,
): () => void {
  const store = getStore();
  const releaseWatches = () => {
    for (const [key, watch] of store.watches) {
      if (!key.startsWith(`${serverId}::`)) continue;
      watch.release?.();
      watch.release = null;
    }
  };
  releaseWatches();
  store.transports.set(serverId, transport);
  importLegacyDrafts(store, serverId);

  const agentIds = new Set<string>();
  for (const key of [...store.watches.keys(), ...store.unsynced.keys()]) {
    const [host, agentId] = key.split("::");
    if (host === serverId && agentId) agentIds.add(agentId);
  }
  for (const agentId of agentIds) {
    openWatch(store, serverId, agentId);
    scheduleFlush(store, serverId, agentId, 0);
  }
  return () => {
    if (store.transports.get(serverId) !== transport) return;
    releaseWatches();
    store.transports.delete(serverId);
  };
}

function importLegacyDrafts(store: ChatAnnotationStoreState, serverId: string): void {
  const legacy = rawListSchema.safeParse(parseJson(store.storage.readLegacyDrafts()));
  if (!legacy.success) return;
  const kept: unknown[] = [];
  const importedAgents = new Set<string>();
  const importedEntries: ChatAnnotationEntry[] = [];

  for (const raw of legacy.data.entries) {
    const parsed = chatAnnotationEntrySchema.safeParse(raw);
    if (!parsed.success) continue;
    if (parsed.data.serverId !== serverId) {
      kept.push(raw);
      continue;
    }
    if (!hasText(parsed.data)) continue;
    const entry: ChatAnnotationEntry = {
      ...parsed.data,
      messageKey: normalizeLegacyMessageKey(parsed.data.messageKey),
    };
    importedEntries.push(entry);
    importedAgents.add(entry.agentId);
    store.unsynced.set(opKeyOf(serverId, entry.agentId, entry.id), { kind: "upsert", entry });
    const session = getSession(store, serverId, entry.agentId);
    const entries = new Map(session.entries);
    const deletedAt = new Map(session.deletedAt);
    applyAnnotationOpsToState(
      { entries, deletedAt },
      { upserts: [entry], deletes: [] },
      { agentId: entry.agentId, serverId },
    );
    updateSession(store, session, { entries, deletedAt });
  }

  if (importedEntries.length === 0) return;

  // Never drop the legacy copy unless the staged queue write was durably confirmed.
  const persisted = persistUnsynced(store);
  if (persisted) {
    store.storage.writeLegacyDrafts(kept.length > 0 ? JSON.stringify({ entries: kept }) : null);
  }
  for (const agentId of importedAgents) {
    scheduleFlush(store, serverId, agentId, 0);
  }
}

function ingestStoredUnsynced(store: ChatAnnotationStoreState): void {
  const affectedSessions = new Set<string>();
  for (const [key, op] of readStoredOps(store.storage)) {
    const ackedAt = store.ackedOps.get(key) ?? Number.NEGATIVE_INFINITY;
    if (opTimestampOf(op) <= ackedAt) continue;
    const current = store.unsynced.get(key);
    if (current && !opWinsOver(op, current)) continue;
    store.unsynced.set(key, op);
    const { serverId, agentId } = opTargetOf(op);
    affectedSessions.add(sessionKeyOf(serverId, agentId));
  }
  for (const sessionKey of affectedSessions) {
    const [serverId, agentId] = sessionKey.split("::");
    if (!serverId || !agentId) continue;
    const session = getSession(store, serverId, agentId);
    const entries = new Map(session.entries);
    const deletedAt = new Map(session.deletedAt);
    overlayUnsynced(store, serverId, agentId, entries, deletedAt);
    updateSession(store, session, { entries, deletedAt });
    if (store.transports.has(serverId)) {
      scheduleFlush(store, serverId, agentId, 0);
    }
  }
}

export function attachChatAnnotationStorage(adapter: ChatAnnotationStorageAdapter): void {
  const store = getStore();
  store.releaseStorageSub?.();
  store.storage = adapter;
  ingestStoredUnsynced(store);
  store.releaseStorageSub =
    adapter.subscribeUnsynced?.(() => {
      ingestStoredUnsynced(store);
    }) ?? null;
}

export function subscribeChatAnnotations(listener: () => void): () => void {
  const store = getStore();
  store.listeners.add(listener);
  return () => {
    store.listeners.delete(listener);
  };
}

export function readAnnotationSession(serverId: string, agentId: string): AnnotationSession {
  if (!isInlineChatAnnotationsEnabled(serverId)) return EMPTY_SESSION;
  return getSession(getStore(), serverId, agentId).view;
}

export function hasHydratedAnnotationSession(serverId: string, agentId: string): boolean {
  return getStore().sessions.get(sessionKeyOf(serverId, agentId))?.hydratedFromHost === true;
}

export function hasUnsyncedPendingAnnotations(serverId: string, agentId: string): boolean {
  const store = getStore();
  const prefix = opKeyOf(serverId, agentId, "");
  for (const [key, op] of store.unsynced.entries()) {
    if (!key.startsWith(prefix)) continue;
    if (op.kind === "upsert" && !isSentAnnotation(op.entry) && hasText(op.entry)) return true;
  }
  return false;
}

/**
 * Stages migrated legacy report annotations into the chat-annotation session and its unsynced
 * queue, persisting before confirming so the caller can safely drop the legacy draft copy.
 */
export function importMigratedReportAnnotations(
  serverId: string,
  agentId: string,
  incoming: readonly ChatAnnotationEntry[],
): boolean {
  const nonEmpty = incoming.filter((entry) => !isSentAnnotation(entry) && hasText(entry));
  if (nonEmpty.length === 0) return false;
  const store = getStore();
  const session = getSession(store, serverId, agentId);
  const entries = new Map(session.entries);
  const deletedAt = new Map(session.deletedAt);
  const previousUnsynced = new Map(store.unsynced);
  const applied = applyAnnotationOpsToState(
    { entries, deletedAt },
    { upserts: [...nonEmpty], deletes: [] },
    { agentId, serverId },
  );
  for (const entry of nonEmpty) {
    const resolved = entries.get(entry.id) ?? entry;
    store.unsynced.set(opKeyOf(serverId, agentId, resolved.id), {
      kind: "upsert",
      entry: resolved,
    });
  }
  const hasDurableStorage = store.storage !== noopStorageAdapter;
  const persisted = persistUnsynced(store);
  if (hasDurableStorage && !persisted && !store.transports.has(serverId)) {
    store.unsynced = previousUnsynced;
    return false;
  }
  if (applied.changed || !store.sessions.has(sessionKeyOf(serverId, agentId))) {
    updateSession(store, session, { entries, deletedAt });
  }
  scheduleFlush(store, serverId, agentId, 0);
  return true;
}

/** The session's annotations, kept in step with its host for as long as a component uses them. */
export function useAnnotationSession(serverId: string, agentId: string): AnnotationSession {
  useEffect(() => retainAnnotationSession(serverId, agentId), [serverId, agentId]);
  const read = useCallback(() => readAnnotationSession(serverId, agentId), [serverId, agentId]);
  return useSyncExternalStore(subscribeChatAnnotations, read, read);
}

export function isInlineChatAnnotationsEnabled(serverId: string): boolean {
  return getStore().enabledByHost.get(serverId) !== false;
}

export function useInlineChatAnnotationsEnabled(serverId: string): boolean {
  const read = useCallback(() => isInlineChatAnnotationsEnabled(serverId), [serverId]);
  return useSyncExternalStore(subscribeChatAnnotations, read, read);
}

export function registerInlineChatAnnotationsController(
  serverId: string,
  applyEnabled: (enabled: boolean, source: "sync" | "user") => void,
): () => void {
  const store = getStore();
  store.hostControllers.set(serverId, applyEnabled);
  if (store.userOverriddenHosts.has(serverId)) {
    applyEnabled(isInlineChatAnnotationsEnabled(serverId), "user");
  }
  return () => {
    if (store.hostControllers.get(serverId) === applyEnabled) {
      store.hostControllers.delete(serverId);
    }
  };
}

function applyHostEnabledState(
  serverId: string,
  enabled: boolean,
  source: "sync" | "user",
): void {
  const store = getStore();
  if (source === "sync" && store.userOverriddenHosts.has(serverId)) return;
  if (source === "user") store.userOverriddenHosts.add(serverId);
  const changed = isInlineChatAnnotationsEnabled(serverId) !== enabled;
  store.enabledByHost.set(serverId, enabled);
  store.hostControllers.get(serverId)?.(enabled, source);
  if (changed) emit(store);
}

export function setInlineChatAnnotationsEnabled(serverId: string, enabled: boolean): void {
  applyHostEnabledState(serverId, enabled, "user");
}

export function syncInlineChatAnnotationsEnabled(serverId: string, enabled: boolean): void {
  applyHostEnabledState(serverId, enabled, "sync");
}

function withoutEmptyNotes(
  session: SessionRecord,
  exceptId: string | null,
): Map<string, ChatAnnotationEntry> {
  const entries = new Map(session.entries);
  for (const entry of session.entries.values()) {
    if (entry.id !== exceptId && !isSentAnnotation(entry) && !hasText(entry)) {
      entries.delete(entry.id);
    }
  }
  return entries;
}

function createAnnotationId(nowMs: number): string {
  return `note-${nowMs.toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function createSendMessageId(nowMs: number): string {
  return `ask-inbox-note-${nowMs.toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function createSentAnnotationId(sendMessageId: string, index: number): string {
  return `sent-${sendMessageId}-${index}`;
}

export function openBlockAnnotationEditor(params: {
  serverId: string;
  agentId: string;
  messageKey: string;
  messageOrder: number;
  blockId: string;
  blockIndex: number;
  blockKind: ChatBlockKind;
  fullBlockQuoteText: string;
  selectedQuote?: string | null;
  selectedQuoteStart?: number;
}): ChatAnnotationEntry {
  const store = getStore();
  const session = getSession(store, params.serverId, params.agentId);
  const selection = params.selectedQuote ? sanitizeSelectedQuote(params.selectedQuote) : "";
  const isPartial = selection.length > 0 && selection !== params.fullBlockQuoteText.trim();
  const quoteText = isPartial ? selection : params.fullBlockQuoteText;
  const quoteStart = isPartial ? params.selectedQuoteStart : undefined;

  const drafts = [...session.entries.values()].filter(
    (entry) =>
      !isSentAnnotation(entry) &&
      entry.messageKey === params.messageKey &&
      entry.blockId === params.blockId,
  );
  // Opening a paragraph without a new selection continues its only draft, even a partial one,
  // instead of starting a surprise second note.
  const existing =
    drafts.find(
      (entry) =>
        entry.isPartialQuote === isPartial &&
        entry.quoteText === quoteText &&
        (entry.quoteStart === undefined ||
          quoteStart === undefined ||
          entry.quoteStart === quoteStart),
    ) ??
    (!isPartial && drafts.length === 1 ? drafts[0] : undefined);

  const nowMs = store.now();
  const isNew = !existing;
  const entry: ChatAnnotationEntry = existing ?? {
    id: createAnnotationId(nowMs),
    serverId: params.serverId,
    agentId: params.agentId,
    messageKey: params.messageKey,
    messageOrder: params.messageOrder,
    blockId: params.blockId,
    blockIndex: params.blockIndex,
    blockKind: params.blockKind,
    quoteText,
    fullBlockQuoteText: params.fullBlockQuoteText,
    isPartialQuote: isPartial,
    ...(quoteStart !== undefined ? { quoteStart } : {}),
    note: "",
    createdAt: nowMs,
    updatedAt: nowMs,
  };
  updateSession(store, session, {
    entries: withoutEmptyNotes(session, entry.id).set(entry.id, entry),
    editingId: entry.id,
    editingBaseline: {
      id: entry.id,
      isNew,
      note: entry.note,
      quoteText: entry.quoteText,
      isPartialQuote: entry.isPartialQuote,
    },
  });
  return entry;
}

export function editExistingAnnotation(serverId: string, agentId: string, id: string): void {
  const store = getStore();
  const session = getSession(store, serverId, agentId);
  const entry = session.entries.get(id);
  if (!entry || isSentAnnotation(entry)) return;
  updateSession(store, session, {
    entries: withoutEmptyNotes(session, id),
    editingId: id,
    editingBaseline: {
      id,
      isNew: false,
      note: entry.note,
      quoteText: entry.quoteText,
      isPartialQuote: entry.isPartialQuote,
    },
  });
}

export function updateAnnotationNote(
  serverId: string,
  agentId: string,
  id: string,
  note: string,
): void {
  const store = getStore();
  const session = getSession(store, serverId, agentId);
  const existing = session.entries.get(id);
  if (!existing || isSentAnnotation(existing)) return;
  const minUpdatedAt = Math.max(
    existing.updatedAt + 1,
    (session.deletedAt.get(id) ?? Number.NEGATIVE_INFINITY) + 1,
  );
  const entry: ChatAnnotationEntry = {
    ...existing,
    note: note.slice(0, ANNOTATION_NOTE_MAX_LENGTH),
    updatedAt: Math.max(store.now(), minUpdatedAt),
  };
  // Clearing deletes the shared draft, then leaves a newer, device-only editor. A delete
  // wins timestamp ties, including when our own queued delete overlays a fresh snapshot.
  const cleared = !hasText(entry) && hasText(existing);
  const local = cleared ? { ...entry, updatedAt: entry.updatedAt + 1 } : entry;
  updateSession(store, session, { entries: new Map(session.entries).set(id, local) });
  if (hasText(entry)) {
    queueOps(store, serverId, agentId, { upserts: [entry] }, TYPING_FLUSH_DELAY_MS);
  } else if (cleared) {
    const deletes = [{ id, deletedAt: entry.updatedAt }];
    queueOps(store, serverId, agentId, { deletes }, TYPING_FLUSH_DELAY_MS);
  }
}

export function switchAnnotationToFullBlock(serverId: string, agentId: string, id: string): void {
  const store = getStore();
  const session = getSession(store, serverId, agentId);
  const existing = session.entries.get(id);
  if (!existing || isSentAnnotation(existing) || !existing.isPartialQuote) return;
  const minUpdatedAt = Math.max(
    existing.updatedAt + 1,
    (session.deletedAt.get(id) ?? Number.NEGATIVE_INFINITY) + 1,
  );
  const { quoteStart: _lineStart, ...wholeBlock } = existing;
  const entry: ChatAnnotationEntry = {
    ...wholeBlock,
    quoteText: existing.fullBlockQuoteText,
    isPartialQuote: false,
    updatedAt: Math.max(store.now(), minUpdatedAt),
  };
  updateSession(store, session, { entries: new Map(session.entries).set(id, entry) });
  if (hasText(entry)) queueOps(store, serverId, agentId, { upserts: [entry] });
}

export function closeAnnotationEditor(serverId: string, agentId: string, id?: string): void {
  const store = getStore();
  const session = getSession(store, serverId, agentId);
  if (id && session.editingId !== id) return;
  updateSession(store, session, {
    entries: withoutEmptyNotes(session, null),
    editingId: null,
    editingBaseline: null,
  });
}

/**
 * Cancels the active inline edit (e.g. on Escape): discards a brand-new draft instead of silently
 * keeping unfinished text in the send queue, or restores an existing draft to its pre-edit content.
 */
export function cancelAnnotationEditor(serverId: string, agentId: string, id: string): void {
  const store = getStore();
  const session = getSession(store, serverId, agentId);
  if (session.editingId !== id) return;
  const baseline = session.editingBaseline;
  const existing = session.entries.get(id);
  if (!baseline || baseline.id !== id || !existing || isSentAnnotation(existing)) {
    closeAnnotationEditor(serverId, agentId, id);
    return;
  }

  if (baseline.isNew) {
    const entries = withoutEmptyNotes(session, null);
    entries.delete(id);
    const deletedAt = new Map(session.deletedAt);
    const tombstoneAt = Math.max(store.now(), existing.updatedAt + 1);
    const hadRemoteCandidate =
      hasText(existing) ||
      store.unsynced.has(opKeyOf(serverId, agentId, id)) ||
      store.ackedOps.has(opKeyOf(serverId, agentId, id));
    if (hadRemoteCandidate) {
      deletedAt.set(id, tombstoneAt);
    }
    updateSession(store, session, {
      entries,
      deletedAt,
      editingId: null,
      editingBaseline: null,
    });
    if (hadRemoteCandidate) {
      queueOps(store, serverId, agentId, { deletes: [{ id, deletedAt: tombstoneAt }] });
    }
    return;
  }

  const unchanged =
    existing.note === baseline.note &&
    existing.quoteText === baseline.quoteText &&
    existing.isPartialQuote === baseline.isPartialQuote;
  if (unchanged) {
    closeAnnotationEditor(serverId, agentId, id);
    return;
  }

  const restored: ChatAnnotationEntry = {
    ...existing,
    note: baseline.note,
    quoteText: baseline.quoteText,
    isPartialQuote: baseline.isPartialQuote,
    updatedAt: Math.max(
      store.now(),
      existing.updatedAt + 1,
      (session.deletedAt.get(id) ?? Number.NEGATIVE_INFINITY) + 1,
    ),
  };
  const entries = withoutEmptyNotes(session, id).set(id, restored);
  updateSession(store, session, {
    entries,
    editingId: null,
    editingBaseline: null,
  });
  if (hasText(restored)) {
    queueOps(store, serverId, agentId, { upserts: [restored] });
  }
}

export function removeAnnotations(
  serverId: string,
  agentId: string,
  ids: readonly string[],
): void {
  const store = getStore();
  const session = getSession(store, serverId, agentId);
  const entries = new Map(session.entries);
  const deletedAt = new Map(session.deletedAt);
  const deletes: AnnotationDelete[] = [];
  for (const id of ids) {
    const existing = entries.get(id);
    if (!existing) continue;
    entries.delete(id);
    const delAt = Math.max(store.now(), existing.updatedAt, (deletedAt.get(id) ?? 0) + 1);
    if (hasText(existing) || store.unsynced.has(opKeyOf(serverId, agentId, id))) {
      deletedAt.set(id, delAt);
      deletes.push({ id, deletedAt: delAt });
    }
  }
  const keepEditing = Boolean(session.editingId && entries.has(session.editingId));
  updateSession(store, session, {
    entries,
    deletedAt,
    editingId: keepEditing ? session.editingId : null,
    editingBaseline: keepEditing ? session.editingBaseline : null,
  });
  if (deletes.length > 0) queueOps(store, serverId, agentId, { deletes });
}

/**
 * Freezes the exact versions that went out as new immutable sent records and deletes the consumed
 * draft ids at their sent `updatedAt`. Any newer edit on this or another device (`updatedAt >
 * sentDraft.updatedAt`) automatically survives as an active draft beside the sent record.
 */
function markAnnotationsSent(
  serverId: string,
  agentId: string,
  sentEntries: readonly ChatAnnotationEntry[],
  sendMessageId: string,
): void {
  const store = getStore();
  const session = getSession(store, serverId, agentId);
  const sentAt = store.now();
  const upserts: ChatAnnotationEntry[] = [];
  const deletes: AnnotationDelete[] = [];

  for (let idx = 0; idx < sentEntries.length; idx += 1) {
    const entry = sentEntries[idx]!;
    upserts.push({
      ...entry,
      serverId,
      agentId,
      id: createSentAnnotationId(sendMessageId, idx),
      sentAt,
      updatedAt: Math.max(sentAt, entry.updatedAt + 1),
    });
    deletes.push({
      id: entry.id,
      deletedAt: entry.updatedAt,
    });
  }

  const entries = new Map(session.entries);
  const deletedAt = new Map(session.deletedAt);
  applyAnnotationOpsToState({ entries, deletedAt }, { upserts, deletes }, { agentId, serverId });
  const editing = session.editingId ? entries.get(session.editingId) : undefined;
  const keepEditing = Boolean(editing && !isSentAnnotation(editing));
  updateSession(store, session, {
    entries,
    deletedAt,
    editingId: keepEditing ? editing!.id : null,
    editingBaseline: keepEditing ? session.editingBaseline : null,
  });
  queueOps(store, serverId, agentId, { upserts, deletes });
}

export async function insertFormattedTextIntoComposer(
  composer: PluginComposer,
  formatted: string,
  options: { trailingBlankLine?: boolean; focus?: boolean } = {},
): Promise<void> {
  const nextPrompt = appendAnnotationsToPrompt(composer.prompt, formatted, options);
  composer.setPrompt(nextPrompt);
  if (options.focus === false) return;
  try {
    await composer.focus({
      selection: { start: nextPrompt.length, end: nextPrompt.length },
    });
  } catch {
    // Prompt text is already populated; focusing is best-effort.
  }
}

export interface AnnotationReportTarget {
  readonly replyAtIso: string;
  readonly cursor?: { readonly epoch: string; readonly seq: number };
  readonly reportTitle?: string;
  readonly reportSummary?: string;
  readonly reportText?: string;
}

/**
 * Sends notes together with whatever the session's composer holds, then keeps them as immutable
 * sent records. On hosts advertising `supportsAsyncOutbox`, submits through the host durable
 * outbox RPC (`< 100 ms` ACK) without falling back to legacy direct `send` on errors.
 */
type AnnotationPaseoApi = PluginPaseoApi | NonNullable<ReturnType<typeof getPaseoClient>>;

export async function sendAnnotations(params: {
  paseo: AnnotationPaseoApi | null;
  serverId: string;
  agentId: string;
  entries: readonly ChatAnnotationEntry[];
  getComposer: () => PluginComposer | undefined;
  requireComposer?: boolean;
  reportTarget?: AnnotationReportTarget;
}): Promise<{
  readonly mergedComposer: boolean;
  readonly deliveryStatus?: "queued" | "delivering" | "delivered";
  readonly outboxId?: string;
} | null> {
  const { serverId, agentId, entries } = params;
  const store = getStore();
  const sessionKey = sessionKeyOf(serverId, agentId);
  if (entries.length === 0 || getSession(store, serverId, agentId).sending) return null;

  const initialComposer = params.getComposer();
  if (params.requireComposer && !initialComposer) {
    throw new Error("当前会话已归档或暂不可发送");
  }

  const composerText = initialComposer?.prompt ?? "";
  const { text, mergedComposer } = mergeAnnotationsWithComposerText(entries, composerText);
  const intentKey = JSON.stringify({
    entries: entries.map((entry) => [entry.id, entry.updatedAt]),
    text,
  });
  const existingIntent = store.pendingSendIntents.get(sessionKey);
  const messageId =
    existingIntent && existingIntent.intentKey === intentKey
      ? existingIntent.messageId
      : createSendMessageId(store.now());
  store.pendingSendIntents.set(sessionKey, { intentKey, messageId });

  const transport = store.transports.get(serverId);
  const useAsyncOutbox = Boolean(
    transport?.supportsAsyncSend?.() && typeof transport.send === "function",
  );

  let effectiveMergedComposer = mergedComposer;
  let deliveryStatus: "queued" | "delivering" | "delivered" | undefined;
  let outboxId: string | undefined;

  updateSession(store, getSession(store, serverId, agentId), { sending: true });
  try {
    recordLocalReplyIntent(serverId, agentId, {
      text,
      clientMessageId: messageId,
      nowMs: store.now(),
    });
    if (useAsyncOutbox && transport?.send) {
      const ack = await transport.send({
        agentId,
        messageId,
        entries: [...entries],
        ...(composerText ? { composerText } : {}),
        ...(params.reportTarget ? { reportTarget: params.reportTarget } : {}),
      });
      store.pendingSendIntents.delete(sessionKey);
      effectiveMergedComposer = ack.mergedComposer;
      deliveryStatus = ack.deliveryStatus;
      outboxId = ack.outboxId;
      // Drop any pending local unsynced ops for drafts consumed by the host outbox.
      for (const del of ack.deletes) {
        const key = opKeyOf(serverId, agentId, del.id);
        const queued = store.unsynced.get(key);
        if (queued && opTimestampOf(queued) <= del.deletedAt) {
          store.unsynced.delete(key);
          const prevAck = store.ackedOps.get(key) ?? Number.NEGATIVE_INFINITY;
          store.ackedOps.set(key, Math.max(prevAck, del.deletedAt));
        }
      }
      persistUnsynced(store);
      receiveSessionEvent(store, serverId, agentId, {
        kind: "change",
        upserts: ack.upserts,
        deletes: ack.deletes,
      });
    } else {
      if (!params.paseo) {
        throw new Error("目标主机当前不可达，暂无法发送批注");
      }
      await params.paseo.agents.ref(agentId).send(text, {
        activeTurnBehavior: "queue",
        messageId,
      });
      store.pendingSendIntents.delete(sessionKey);
      markAnnotationsSent(serverId, agentId, entries, messageId);
      deliveryStatus = "delivered";
    }
  } finally {
    updateSession(store, getSession(store, serverId, agentId), { sending: false });
  }

  // Re-read the live composer; if the view unmounted or the prompt diverged, keep the user's draft.
  const liveComposer = params.getComposer();
  if (effectiveMergedComposer && liveComposer && liveComposer.prompt.startsWith(composerText)) {
    try {
      liveComposer.setPrompt(liveComposer.prompt.slice(composerText.length).trimStart());
    } catch {
      // The message is out; leftover composer text must not read as a failed send.
    }
  }
  return {
    mergedComposer: effectiveMergedComposer,
    ...(useAsyncOutbox && deliveryStatus ? { deliveryStatus } : {}),
    ...(outboxId ? { outboxId } : {}),
  };
}

export async function retryFailedAnnotationBatch(
  serverId: string,
  agentId: string,
  outboxId: string,
): Promise<{
  readonly ok: boolean;
  readonly deliveryStatus?: "queued" | "delivering" | "delivered" | "failed" | "uncertain";
  readonly error?: string;
}> {
  const store = getStore();
  const transport = store.transports.get(serverId);
  if (!transport?.retryFailed) {
    return { ok: false, error: "当前主机版本暂不支持自动重试，请手动重新发送" };
  }
  const res = await transport.retryFailed(agentId, outboxId);
  if (res.upserts?.length || res.deletes?.length) {
    receiveSessionEvent(store, serverId, agentId, {
      kind: "change",
      upserts: res.upserts ?? [],
      deletes: res.deletes ?? [],
    });
  }
  return {
    ok: res.ok,
    ...(res.deliveryStatus ? { deliveryStatus: res.deliveryStatus } : {}),
    ...(res.error ? { error: res.error } : {}),
  };
}

export async function restoreFailedAnnotationBatch(params: {
  serverId: string;
  agentId: string;
  outboxId: string;
  getComposer?: () => PluginComposer | undefined;
}): Promise<{
  readonly ok: boolean;
  readonly restoredComposerText?: string;
  readonly insertedIntoComposer?: boolean;
  readonly error?: string;
}> {
  const store = getStore();
  const transport = store.transports.get(params.serverId);
  if (!transport?.restoreFailed) {
    return { ok: false, error: "当前主机版本暂不支持一键还原草稿" };
  }
  const res = await transport.restoreFailed(params.agentId, params.outboxId);
  if (res.upserts?.length || res.deletes?.length) {
    receiveSessionEvent(store, params.serverId, params.agentId, {
      kind: "change",
      upserts: res.upserts ?? [],
      deletes: res.deletes ?? [],
    });
  }
  if (!res.ok) {
    return { ok: false, ...(res.error ? { error: res.error } : {}) };
  }
  const composerText = res.composerText?.trim() ?? "";
  if (!composerText) return { ok: true };

  const liveComposer = params.getComposer?.();
  if (!liveComposer) {
    return { ok: true, restoredComposerText: composerText, insertedIntoComposer: false };
  }
  // Never overwrite newly typed text or duplicate an already-restored snippet.
  if (liveComposer.prompt.includes(composerText)) {
    return { ok: true, restoredComposerText: composerText, insertedIntoComposer: true };
  }
  try {
    const nextPrompt = appendAnnotationsToPrompt(liveComposer.prompt, composerText);
    liveComposer.setPrompt(nextPrompt);
    return { ok: true, restoredComposerText: composerText, insertedIntoComposer: true };
  } catch {
    return { ok: true, restoredComposerText: composerText, insertedIntoComposer: false };
  }
}

export async function resolveUncertainAnnotationBatch(
  serverId: string,
  agentId: string,
  outboxId: string,
  action: "recheck" | "retry" | "abandon",
): Promise<{ readonly ok: boolean; readonly deliveryStatus?: string; readonly error?: string }> {
  const store = getStore();
  const transport = store.transports.get(serverId);
  if (!transport?.resolveUncertain) {
    return { ok: false, error: "当前主机暂不支持核对投递状态" };
  }
  return transport.resolveUncertain(agentId, outboxId, action);
}

export function getCachedAnnotationSessionCountForTests(): number {
  return getStore().sessions.size;
}

export function resetChatAnnotationStoreForTests(overrides: { now?: () => number } = {}): void {
  const g = globalThis as typeof globalThis & { [STORE_KEY]?: ChatAnnotationStoreState };
  g[STORE_KEY]?.releaseStorageSub?.();
  g[STORE_KEY] = { ...createInitialState(), ...overrides };
}
