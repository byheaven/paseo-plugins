import type { PluginComposer, PluginPaseoApi } from "@getpaseo/plugin/client";
import { useSyncExternalStore } from "react";
import { z } from "zod";
import {
  appendAnnotationsToPrompt,
  buildPartialAnnotationId,
  buildWholeBlockAnnotationId,
  formatChatAnnotationsReply,
  mergeAnnotationsWithComposerText,
  sanitizeSelectedQuote,
  sortChatAnnotations,
  type ChatAnnotationEntry,
  type ChatBlockKind,
} from "../shared/chat-annotations";

const CHAT_ANNOTATIONS_TTL_MS = 24 * 60 * 60 * 1000;
const CHAT_ANNOTATIONS_MAX_ENTRIES = 60;

const persistedEntrySchema = z.object({
  id: z.string().min(1).max(320),
  serverId: z.string().min(1).max(128),
  agentId: z.string().min(1).max(128),
  messageKey: z.string().min(1).max(200),
  messageOrder: z.number().finite(),
  blockId: z.string().min(1).max(160),
  blockIndex: z.number().int().nonnegative(),
  blockKind: z.enum(["heading", "paragraph", "list-item", "quote", "code", "table", "math", "hr"]),
  quoteText: z.string().max(1200),
  fullBlockQuoteText: z.string().max(1200),
  isPartialQuote: z.boolean(),
  note: z.string().max(8000),
  createdAt: z.number().finite(),
  updatedAt: z.number().finite(),
});

const persistedStoreSchema = z.object({
  entries: z.array(persistedEntrySchema).default([]),
});

export interface ChatAnnotationStorageAdapter {
  readonly readRaw: () => string | null;
  readonly writeRaw: (serialized: string | null) => void;
}

interface ChatAnnotationStoreState {
  version: number;
  entries: Map<string, ChatAnnotationEntry>;
  editingBySession: Map<string, string>;
  enabledByHost: Map<string, boolean>;
  userOverriddenHosts: Set<string>;
  hostControllers: Map<string, (enabled: boolean, source: "sync" | "user") => void>;
  listeners: Set<() => void>;
  hydrated: boolean;
  storage: ChatAnnotationStorageAdapter;
  now: () => number;
}

const STORE_KEY = Symbol.for("paseo-ask-inbox.chat-annotations.v1");

const noopStorageAdapter: ChatAnnotationStorageAdapter = {
  readRaw: () => null,
  writeRaw: () => {},
};

function createInitialState(): ChatAnnotationStoreState {
  return {
    version: 0,
    entries: new Map<string, ChatAnnotationEntry>(),
    editingBySession: new Map<string, string>(),
    enabledByHost: new Map<string, boolean>(),
    userOverriddenHosts: new Set<string>(),
    hostControllers: new Map<string, (enabled: boolean, source: "sync" | "user") => void>(),
    listeners: new Set<() => void>(),
    hydrated: false,
    storage: noopStorageAdapter,
    now: Date.now,
  };
}

function sessionKeyOf(serverId: string, agentId: string): string {
  return `${serverId}::${agentId}`;
}

function pruneEntries(store: ChatAnnotationStoreState): boolean {
  const cutoff = store.now() - CHAT_ANNOTATIONS_TTL_MS;
  let changed = false;

  for (const [key, entry] of Array.from(store.entries.entries())) {
    if (entry.updatedAt < cutoff) {
      store.entries.delete(key);
      changed = true;
    }
  }

  if (store.entries.size > CHAT_ANNOTATIONS_MAX_ENTRIES) {
    const ordered = Array.from(store.entries.entries()).sort(
      (a, b) => b[1].updatedAt - a[1].updatedAt,
    );
    const keep = new Set(ordered.slice(0, CHAT_ANNOTATIONS_MAX_ENTRIES).map(([k]) => k));
    for (const key of Array.from(store.entries.keys())) {
      if (!keep.has(key)) {
        store.entries.delete(key);
        changed = true;
      }
    }
  }

  return changed;
}

function hydrateOnce(store: ChatAnnotationStoreState): void {
  if (store.hydrated) return;
  store.hydrated = true;
  const raw = store.storage.readRaw();
  if (!raw) return;
  try {
    const parsed = persistedStoreSchema.safeParse(JSON.parse(raw));
    if (!parsed.success) return;
    for (const entry of parsed.data.entries) {
      if (entry.note.trim().length === 0) continue;
      if (store.enabledByHost.get(entry.serverId) === false) continue;
      store.entries.set(entryStorageKey(entry.serverId, entry.agentId, entry.id), entry);
    }
    pruneEntries(store);
  } catch {
  }
}

function getStore(): ChatAnnotationStoreState {
  const g = globalThis as typeof globalThis & { [STORE_KEY]?: ChatAnnotationStoreState };
  if (!g[STORE_KEY]) {
    g[STORE_KEY] = createInitialState();
  }
  const store = g[STORE_KEY]!;
  hydrateOnce(store);
  return store;
}

function entryStorageKey(serverId: string, agentId: string, id: string): string {
  return `${serverId}::${agentId}::${id}`;
}

function persistEntries(store: ChatAnnotationStoreState): void {
  const nonEmpty: ChatAnnotationEntry[] = [];
  for (const entry of store.entries.values()) {
    if (entry.note.trim().length > 0 && store.enabledByHost.get(entry.serverId) !== false) {
      nonEmpty.push(entry);
    }
  }
  if (nonEmpty.length === 0) {
    store.storage.writeRaw(null);
    return;
  }
  try {
    store.storage.writeRaw(JSON.stringify({ entries: nonEmpty }));
  } catch {
  }
}

function emit(store: ChatAnnotationStoreState): void {
  store.version += 1;
  for (const listener of store.listeners) {
    listener();
  }
}

export function attachChatAnnotationStorage(adapter: ChatAnnotationStorageAdapter): void {
  const store = getStore();
  store.storage = adapter;
  store.hydrated = false;
  hydrateOnce(store);
  emit(store);
}

export function subscribeChatAnnotationStore(listener: () => void): () => void {
  const store = getStore();
  store.listeners.add(listener);
  return () => {
    store.listeners.delete(listener);
  };
}

export function getChatAnnotationStoreVersion(): number {
  return getStore().version;
}

export function useChatAnnotationStoreVersion(): number {
  return useSyncExternalStore(
    subscribeChatAnnotationStore,
    getChatAnnotationStoreVersion,
    getChatAnnotationStoreVersion,
  );
}

export function isInlineChatAnnotationsEnabled(serverId: string): boolean {
  return getStore().enabledByHost.get(serverId) !== false;
}

export function useInlineChatAnnotationsEnabled(serverId: string): boolean {
  useChatAnnotationStoreVersion();
  return isInlineChatAnnotationsEnabled(serverId);
}

export function registerInlineChatAnnotationsController(
  serverId: string,
  applyEnabled: (enabled: boolean, source: "sync" | "user") => void,
): () => void {
  const store = getStore();
  store.hostControllers.set(serverId, applyEnabled);
  if (store.userOverriddenHosts.has(serverId)) {
    const existing = store.enabledByHost.get(serverId) !== false;
    applyEnabled(existing, "user");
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
  if (source === "sync" && store.userOverriddenHosts.has(serverId)) {
    return;
  }
  if (source === "user") {
    store.userOverriddenHosts.add(serverId);
  }
  const prev = store.enabledByHost.get(serverId);
  store.enabledByHost.set(serverId, enabled);

  let cleared = false;
  if (!enabled) {
    for (const [key, entry] of Array.from(store.entries.entries())) {
      if (entry.serverId === serverId) {
        store.entries.delete(key);
        cleared = true;
      }
    }
    for (const sessionKey of Array.from(store.editingBySession.keys())) {
      if (sessionKey.startsWith(`${serverId}::`)) {
        store.editingBySession.delete(sessionKey);
        cleared = true;
      }
    }
  }

  const controller = store.hostControllers.get(serverId);
  if (controller) {
    controller(enabled, source);
  }

  if (prev !== enabled || cleared) {
    persistEntries(store);
    emit(store);
  }
}

export function setInlineChatAnnotationsEnabled(serverId: string, enabled: boolean): void {
  applyHostEnabledState(serverId, enabled, "user");
}

export function syncInlineChatAnnotationsEnabled(serverId: string, enabled: boolean): void {
  applyHostEnabledState(serverId, enabled, "sync");
}

export function getEditingAnnotationId(serverId: string, agentId: string): string | null {
  return getStore().editingBySession.get(sessionKeyOf(serverId, agentId)) ?? null;
}

export function listSessionAnnotations(
  serverId: string,
  agentId: string,
  options: { includeEmpty?: boolean } = {},
): ChatAnnotationEntry[] {
  const store = getStore();
  if (store.enabledByHost.get(serverId) === false) return [];
  const results: ChatAnnotationEntry[] = [];
  for (const entry of store.entries.values()) {
    if (entry.serverId !== serverId || entry.agentId !== agentId) continue;
    if (!options.includeEmpty && entry.note.trim().length === 0) continue;
    results.push(entry);
  }
  return sortChatAnnotations(results);
}

export function listBlockAnnotations(
  serverId: string,
  agentId: string,
  messageKey: string,
  blockId: string,
): ChatAnnotationEntry[] {
  const store = getStore();
  if (store.enabledByHost.get(serverId) === false) return [];
  const editingId = store.editingBySession.get(sessionKeyOf(serverId, agentId)) ?? null;
  const results: ChatAnnotationEntry[] = [];
  for (const entry of store.entries.values()) {
    if (
      entry.serverId !== serverId ||
      entry.agentId !== agentId ||
      entry.messageKey !== messageKey ||
      entry.blockId !== blockId
    ) {
      continue;
    }
    if (entry.note.trim().length === 0 && entry.id !== editingId) continue;
    results.push(entry);
  }
  return sortChatAnnotations(results);
}

function cleanupEmptyNonEditingEntries(store: ChatAnnotationStoreState, serverId: string, agentId: string): void {
  const editingId = store.editingBySession.get(sessionKeyOf(serverId, agentId)) ?? null;
  for (const [key, entry] of Array.from(store.entries.entries())) {
    if (entry.serverId !== serverId || entry.agentId !== agentId) continue;
    if (entry.note.trim().length === 0 && entry.id !== editingId) {
      store.entries.delete(key);
    }
  }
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
}): ChatAnnotationEntry {
  const store = getStore();
  const sKey = sessionKeyOf(params.serverId, params.agentId);
  const cleanedSelection = params.selectedQuote ? sanitizeSelectedQuote(params.selectedQuote) : "";
  const isPartial =
    cleanedSelection.length > 0 && cleanedSelection !== params.fullBlockQuoteText.trim();

  let targetId: string;
  if (isPartial) {
    targetId = buildPartialAnnotationId(params.messageKey, params.blockId, cleanedSelection);
  } else {
    const wholeId = buildWholeBlockAnnotationId(params.messageKey, params.blockId);
    const existingForBlock = listBlockAnnotations(
      params.serverId,
      params.agentId,
      params.messageKey,
      params.blockId,
    );
    // If this block already has a single saved annotation (even partial) and user clicked without a
    // new selection, reopen it instead of spawning a surprise duplicate.
    if (
      !store.entries.has(entryStorageKey(params.serverId, params.agentId, wholeId)) &&
      existingForBlock.length === 1
    ) {
      targetId = existingForBlock[0]!.id;
    } else {
      targetId = wholeId;
    }
  }

  const key = entryStorageKey(params.serverId, params.agentId, targetId);
  const existing = store.entries.get(key);
  const nowMs = store.now();
  const entry: ChatAnnotationEntry = existing
    ? {
        ...existing,
        messageOrder: params.messageOrder,
        blockIndex: params.blockIndex,
        updatedAt: nowMs,
      }
    : {
        id: targetId,
        serverId: params.serverId,
        agentId: params.agentId,
        messageKey: params.messageKey,
        messageOrder: params.messageOrder,
        blockId: params.blockId,
        blockIndex: params.blockIndex,
        blockKind: params.blockKind,
        quoteText: isPartial ? cleanedSelection : params.fullBlockQuoteText,
        fullBlockQuoteText: params.fullBlockQuoteText,
        isPartialQuote: isPartial,
        note: "",
        createdAt: nowMs,
        updatedAt: nowMs,
      };

  store.entries.set(key, entry);
  store.editingBySession.set(sKey, targetId);
  cleanupEmptyNonEditingEntries(store, params.serverId, params.agentId);
  pruneEntries(store);
  persistEntries(store);
  emit(store);
  return entry;
}

export function editExistingAnnotation(serverId: string, agentId: string, id: string): void {
  const store = getStore();
  const key = entryStorageKey(serverId, agentId, id);
  if (!store.entries.has(key)) return;
  store.editingBySession.set(sessionKeyOf(serverId, agentId), id);
  cleanupEmptyNonEditingEntries(store, serverId, agentId);
  emit(store);
}

export function updateAnnotationNote(
  serverId: string,
  agentId: string,
  id: string,
  note: string,
): void {
  const store = getStore();
  const key = entryStorageKey(serverId, agentId, id);
  const existing = store.entries.get(key);
  if (!existing) return;
  store.entries.set(key, {
    ...existing,
    note,
    updatedAt: store.now(),
  });
  persistEntries(store);
  emit(store);
}

export function switchAnnotationToFullBlock(
  serverId: string,
  agentId: string,
  id: string,
): string | null {
  const store = getStore();
  const key = entryStorageKey(serverId, agentId, id);
  const existing = store.entries.get(key);
  if (!existing || !existing.isPartialQuote) return id;

  const wholeId = buildWholeBlockAnnotationId(existing.messageKey, existing.blockId);
  const wholeKey = entryStorageKey(serverId, agentId, wholeId);
  const nowMs = store.now();
  const existingWhole = store.entries.get(wholeKey);

  store.entries.delete(key);
  const mergedNote =
    existingWhole && existingWhole.note.trim() && existing.note.trim()
      ? `${existingWhole.note.trim()}\n${existing.note.trim()}`
      : existing.note || existingWhole?.note || "";

  store.entries.set(wholeKey, {
    ...existing,
    id: wholeId,
    quoteText: existing.fullBlockQuoteText,
    isPartialQuote: false,
    note: mergedNote,
    updatedAt: nowMs,
  });

  const sKey = sessionKeyOf(serverId, agentId);
  if (store.editingBySession.get(sKey) === id) {
    store.editingBySession.set(sKey, wholeId);
  }
  persistEntries(store);
  emit(store);
  return wholeId;
}

export function closeAnnotationEditor(serverId: string, agentId: string, id?: string): void {
  const store = getStore();
  const sKey = sessionKeyOf(serverId, agentId);
  const currentEditing = store.editingBySession.get(sKey);
  if (id && currentEditing !== id) return;
  store.editingBySession.delete(sKey);
  cleanupEmptyNonEditingEntries(store, serverId, agentId);
  persistEntries(store);
  emit(store);
}

export function removeAnnotation(serverId: string, agentId: string, id: string): void {
  const store = getStore();
  const key = entryStorageKey(serverId, agentId, id);
  const existed = store.entries.delete(key);
  const sKey = sessionKeyOf(serverId, agentId);
  const clearedEdit = store.editingBySession.get(sKey) === id;
  if (clearedEdit) {
    store.editingBySession.delete(sKey);
  }
  if (existed || clearedEdit) {
    persistEntries(store);
    emit(store);
  }
}

export function clearSessionAnnotations(serverId: string, agentId: string): void {
  const store = getStore();
  let changed = false;
  for (const [key, entry] of Array.from(store.entries.entries())) {
    if (entry.serverId === serverId && entry.agentId === agentId) {
      store.entries.delete(key);
      changed = true;
    }
  }
  const sKey = sessionKeyOf(serverId, agentId);
  if (store.editingBySession.delete(sKey)) {
    changed = true;
  }
  if (changed) {
    persistEntries(store);
    emit(store);
  }
}

export async function insertFormattedTextIntoComposer(
  composer: PluginComposer,
  formatted: string,
  options: { trailingBlankLine?: boolean } = {},
): Promise<void> {
  const nextPrompt = appendAnnotationsToPrompt(composer.prompt, formatted, options);
  composer.setPrompt(nextPrompt);
  try {
    await composer.focus({
      selection: { start: nextPrompt.length, end: nextPrompt.length },
    });
  } catch {
    // Prompt text is already populated; focusing is best-effort.
  }
}

function isUnsupportedQueueOptionError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error ?? "");
  return /activeTurnBehavior|unknown.*option|unrecognized|invalid.*option/i.test(msg);
}

export async function sendFormattedTextToAgent(
  paseo: PluginPaseoApi,
  agentId: string,
  formatted: string,
): Promise<void> {
  const handle = paseo.agents.ref(agentId) as {
    send: (
      input: string,
      options?: { activeTurnBehavior?: "queue" | "interrupt" },
    ) => Promise<unknown>;
  };
  try {
    await handle.send(formatted, { activeTurnBehavior: "queue" });
  } catch (error) {
    if (!isUnsupportedQueueOptionError(error)) {
      throw error;
    }
    await handle.send(formatted);
  }
}

export interface SendAnnotationsWithComposerResult {
  readonly mergedComposer: boolean;
  readonly sentText: string;
}

export async function sendAnnotationsWithComposerMerge(params: {
  paseo: PluginPaseoApi;
  agentId: string;
  formattedAnnotations: string;
  composer?: PluginComposer;
  getLatestComposer?: () => PluginComposer | undefined;
  onSent?: () => void;
}): Promise<SendAnnotationsWithComposerResult> {
  const capturedPrompt = params.composer?.prompt ?? "";
  const { text, mergedComposer } = mergeAnnotationsWithComposerText(
    params.formattedAnnotations,
    capturedPrompt,
  );
  if (!text) {
    return { mergedComposer: false, sentText: "" };
  }

  await sendFormattedTextToAgent(params.paseo, params.agentId, text);

  params.onSent?.();

  if (mergedComposer && params.composer) {
    try {
      const latest = params.getLatestComposer?.() ?? params.composer;
      const currentPrompt = latest.prompt;
      if (currentPrompt === capturedPrompt) {
        latest.setPrompt("");
      } else if (currentPrompt.startsWith(capturedPrompt)) {
        latest.setPrompt(currentPrompt.slice(capturedPrompt.length).trimStart());
      }
    } catch {
      // Message is already sent; composer cleanup is best-effort.
    }
  }

  return { mergedComposer, sentText: text };
}

export function formatPendingSessionAnnotations(serverId: string, agentId: string): {
  entries: ChatAnnotationEntry[];
  formatted: string;
} {
  const entries = listSessionAnnotations(serverId, agentId);
  return {
    entries,
    formatted: formatChatAnnotationsReply(entries),
  };
}

export function resetChatAnnotationStoreForTests(
  overrides: {
    now?: () => number;
    storage?: ChatAnnotationStorageAdapter;
  } = {},
): void {
  const g = globalThis as typeof globalThis & { [STORE_KEY]?: ChatAnnotationStoreState };
  const next = createInitialState();
  if (overrides.now) next.now = overrides.now;
  if (overrides.storage) next.storage = overrides.storage;
  g[STORE_KEY] = next;
}
