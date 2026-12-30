import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import {
  applyAnnotationOpsToState,
  chatAnnotationEntrySchema,
  isSentAnnotation,
  stripClientDeliveryFields,
  type AnnotationApplyResult,
  type AnnotationOps,
  type AnnotationSessionEvent,
  type ChatAnnotationEntry,
} from "../shared/chat-annotation-record";

const SESSION_FILE_SUFFIX = ".json";
const MAX_CACHED_SESSIONS = 64;

const sessionFileSchema = z.object({
  version: z.literal(1),
  entries: z.array(chatAnnotationEntrySchema),
  deletedAt: z.record(z.string(), z.number()).default({}),
});

interface SessionRecord {
  readonly entries: Map<string, ChatAnnotationEntry>;
  readonly deletedAt: Map<string, number>;
}

type SessionListener = (event: AnnotationSessionEvent) => void;

export interface ServerAnnotationStoreOptions {
  readonly directory?: string;
  readonly now?: () => number;
  readonly getServerId?: () => string | undefined;
  readonly onPendingAgentsChanged?: () => void;
}

function defaultDirectory(): string {
  const home = process.env.PASEO_HOME?.trim() || join(homedir(), ".paseo");
  return join(home, "plugin-data", "paseo-ask-inbox", "annotations");
}

function isMissingFile(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === "ENOENT";
}

function sessionHasPendingNote(entries: Iterable<ChatAnnotationEntry>): boolean {
  for (const entry of entries) {
    if (!isSentAnnotation(entry) && entry.note.trim().length > 0) return true;
  }
  return false;
}

/**
 * Annotations live per session on the session's own host, one file per session. An `apply`
 * resolves only once the change is atomically on disk and returns authoritative post-apply state
 * for every touched id so clients reconcile rejected stale operations immediately.
 */
export class ServerAnnotationStore {
  private readonly directory: string;
  private readonly now: () => number;
  private readonly getServerId: () => string | undefined;
  private readonly onPendingAgentsChanged?: () => void;
  private readonly sessions = new Map<string, Promise<SessionRecord>>();
  private readonly writes = new Map<string, Promise<unknown>>();
  private readonly listeners = new Map<string, Set<SessionListener>>();
  private readonly pendingAgents = new Set<string>();
  private readonly applySeq = new Map<string, number>();
  private readonly unreadablePendingFiles = new Set<string>();
  private pendingScanPromise: Promise<void> | null = null;
  private pendingIndexLoaded = false;
  private disposed = false;
  private pendingIndexDirUnreadable = false;

  constructor(options: ServerAnnotationStoreOptions = {}) {
    this.directory = options.directory ?? defaultDirectory();
    this.now = options.now ?? Date.now;
    this.getServerId = options.getServerId ?? (() => undefined);
    this.onPendingAgentsChanged = options.onPendingAgentsChanged;
  }

  async listPendingAgentIds(): Promise<string[]> {
    await this.ensurePendingIndexLoaded();
    return [...this.pendingAgents].sort();
  }

  hasPendingIndexErrors(): boolean {
    return this.pendingIndexDirUnreadable || this.unreadablePendingFiles.size > 0;
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.listeners.clear();
    await Promise.allSettled([
      this.pendingScanPromise ?? Promise.resolve(),
      ...this.writes.values(),
      ...this.sessions.values(),
    ]);
  }

  async snapshot(agentId: string): Promise<AnnotationSessionEvent> {
    const session = await this.load(agentId);
    const serverId = this.getServerId();
    const entries = [...session.entries.values()].map((entry) =>
      serverId && entry.serverId !== serverId ? { ...entry, serverId } : entry,
    );
    this.evictIdleSessions();
    return { kind: "snapshot", entries };
  }

  subscribe(agentId: string, listener: SessionListener): () => void {
    const existing = this.listeners.get(agentId) ?? new Set<SessionListener>();
    existing.add(listener);
    this.listeners.set(agentId, existing);
    return () => {
      existing.delete(listener);
      if (existing.size === 0 && this.listeners.get(agentId) === existing) {
        this.listeners.delete(agentId);
        this.evictIdleSessions();
      }
    };
  }

  async apply(agentId: string, ops: AnnotationOps): Promise<AnnotationApplyResult> {
    if (this.disposed) throw new Error("Annotation store is closing. Retry on the replacement worker.");
    // Untrusted client writes can never forge or advance host-owned delivery fields.
    const sanitizedOps: AnnotationOps = {
      upserts: ops.upserts.map(stripClientDeliveryFields),
      deletes: ops.deletes,
    };
    const previous = this.writes.get(agentId) ?? Promise.resolve();
    const run = previous.catch(() => {}).then(() => this.applyNow(agentId, sanitizedOps));
    this.writes.set(agentId, run);
    try {
      return await run;
    } finally {
      if (this.writes.get(agentId) === run) this.writes.delete(agentId);
      this.evictIdleSessions();
    }
  }

  /** Host-internal mutation path that preserves server-owned delivery status transitions. */
  async applyTrusted(agentId: string, ops: AnnotationOps): Promise<AnnotationApplyResult> {
    if (this.disposed) throw new Error("Annotation store is closing. Retry on the replacement worker.");
    const previous = this.writes.get(agentId) ?? Promise.resolve();
    const run = previous.catch(() => {}).then(() => this.applyNow(agentId, ops));
    this.writes.set(agentId, run);
    try {
      return await run;
    } finally {
      if (this.writes.get(agentId) === run) this.writes.delete(agentId);
      this.evictIdleSessions();
    }
  }

  /** Reads authoritative entries for one session, serialized behind any in-flight write. */
  async readEntries(agentId: string): Promise<Map<string, ChatAnnotationEntry>> {
    const previous = this.writes.get(agentId) ?? Promise.resolve();
    await previous.catch(() => {});
    const session = await this.load(agentId);
    return new Map(session.entries);
  }

  /** Exposed for bounded-cache verification in tests. */
  get cachedSessionCount(): number {
    return this.sessions.size;
  }

  private filePath(agentId: string): string {
    return join(this.directory, `${agentId}${SESSION_FILE_SUFFIX}`);
  }

  private evictIdleSessions(): void {
    if (this.sessions.size <= MAX_CACHED_SESSIONS) return;
    for (const agentId of this.sessions.keys()) {
      if (this.sessions.size <= MAX_CACHED_SESSIONS) break;
      if (this.listeners.has(agentId) || this.writes.has(agentId)) continue;
      this.sessions.delete(agentId);
    }
  }

  private touchCache(agentId: string, record: Promise<SessionRecord>): void {
    this.sessions.delete(agentId);
    this.sessions.set(agentId, record);
    this.evictIdleSessions();
  }

  private load(agentId: string): Promise<SessionRecord> {
    const cached = this.sessions.get(agentId);
    if (cached) {
      this.touchCache(agentId, cached);
      return cached;
    }
    if (this.disposed && !this.writes.has(agentId)) {
      throw new Error("Annotation store is closing. Retry on the replacement worker.");
    }
    const loading = this.readSession(agentId);
    this.touchCache(agentId, loading);
    loading.catch(() => {
      if (this.sessions.get(agentId) === loading) this.sessions.delete(agentId);
    });
    return loading;
  }

  private async readSession(agentId: string): Promise<SessionRecord> {
    const path = this.filePath(agentId);
    const seqBefore = this.applySeq.get(agentId) ?? 0;
    let raw: string;
    try {
      raw = await readFile(path, "utf8");
    } catch (error) {
      if (isMissingFile(error)) {
        this.unreadablePendingFiles.delete(agentId);
        if ((this.applySeq.get(agentId) ?? 0) === seqBefore && this.pendingAgents.delete(agentId)) {
          this.onPendingAgentsChanged?.();
        }
        return { entries: new Map(), deletedAt: new Map() };
      }
      throw error;
    }
    try {
      const parsed = sessionFileSchema.parse(JSON.parse(raw));
      const serverId = this.getServerId();
      const entries = new Map<string, ChatAnnotationEntry>();
      const deletedAt = new Map(Object.entries(parsed.deletedAt));
      for (const rawEntry of parsed.entries) {
        const tombstone = deletedAt.get(rawEntry.id) ?? Number.NEGATIVE_INFINITY;
        if (rawEntry.updatedAt <= tombstone) continue;
        const entry =
          serverId && rawEntry.serverId !== serverId ? { ...rawEntry, serverId } : rawEntry;
        entries.set(entry.id, entry);
      }
      this.unreadablePendingFiles.delete(agentId);
      if ((this.applySeq.get(agentId) ?? 0) === seqBefore) {
        const hasPending = sessionHasPendingNote(entries.values());
        const hadPending = this.pendingAgents.has(agentId);
        if (hasPending) this.pendingAgents.add(agentId);
        else this.pendingAgents.delete(agentId);
        if (hasPending !== hadPending) {
          this.onPendingAgentsChanged?.();
        }
      }
      return { entries, deletedAt };
    } catch (error) {
      // Keep the unreadable file for recovery instead of overwriting it with the next note.
      await rename(path, `${path}.unreadable-${this.now()}`);
      this.unreadablePendingFiles.delete(agentId);
      if ((this.applySeq.get(agentId) ?? 0) === seqBefore && this.pendingAgents.delete(agentId)) {
        this.onPendingAgentsChanged?.();
      }
      console.error("Ask Inbox set aside an unreadable annotation file", agentId, error);
      return { entries: new Map(), deletedAt: new Map() };
    }
  }

  private async applyNow(agentId: string, ops: AnnotationOps): Promise<AnnotationApplyResult> {
    const current = await this.load(agentId);
    const entries = new Map(current.entries);
    const deletedAt = new Map(current.deletedAt);
    const merged = applyAnnotationOpsToState(
      { entries, deletedAt },
      ops,
      { agentId, serverId: this.getServerId() },
    );

    if (merged.changed) {
      await this.writeSession(agentId, { entries, deletedAt });
      this.touchCache(agentId, Promise.resolve({ entries, deletedAt }));
      this.applySeq.set(agentId, (this.applySeq.get(agentId) ?? 0) + 1);
      this.unreadablePendingFiles.delete(agentId);
      const hasPending = sessionHasPendingNote(entries.values());
      const hadPending = this.pendingAgents.has(agentId);
      if (hasPending) this.pendingAgents.add(agentId);
      else this.pendingAgents.delete(agentId);
      if (merged.appliedUpserts.length > 0 || merged.appliedDeletes.length > 0) {
        for (const listener of this.listeners.get(agentId) ?? []) {
          listener({
            kind: "change",
            upserts: merged.appliedUpserts,
            deletes: merged.appliedDeletes,
          });
        }
      }
      if (hasPending !== hadPending) {
        this.onPendingAgentsChanged?.();
      }
    }

    return {
      ok: true,
      upserts: merged.resolvedUpserts,
      deletes: merged.resolvedDeletes,
    };
  }

  private async ensurePendingIndexLoaded(): Promise<void> {
    if (this.pendingIndexLoaded) return;
    if (!this.pendingScanPromise) {
      this.pendingScanPromise = (async () => {
        let names: string[];
        try {
          names = await readdir(this.directory);
          this.pendingIndexDirUnreadable = false;
        } catch (error) {
          if (isMissingFile(error)) {
            this.pendingIndexDirUnreadable = false;
            this.pendingIndexLoaded = true;
            return;
          }
          this.pendingIndexDirUnreadable = true;
          throw error;
        }
        await Promise.all(
          names
            .filter((name) => name.endsWith(SESSION_FILE_SUFFIX))
            .map(async (name) => {
              const agentId = name.slice(0, -SESSION_FILE_SUFFIX.length);
              if (!agentId) return;
              const seqBefore = this.applySeq.get(agentId) ?? 0;
              try {
                const raw = await readFile(this.filePath(agentId), "utf8");
                if ((this.applySeq.get(agentId) ?? 0) !== seqBefore) return;
                const parsed = sessionFileSchema.safeParse(JSON.parse(raw));
                if (!parsed.success) {
                  this.unreadablePendingFiles.add(agentId);
                  return;
                }
                const deleted = parsed.data.deletedAt;
                const liveEntries = parsed.data.entries.filter((entry) => {
                  const tombstone = deleted[entry.id] ?? Number.NEGATIVE_INFINITY;
                  return entry.updatedAt > tombstone;
                });
                if (sessionHasPendingNote(liveEntries)) {
                  this.pendingAgents.add(agentId);
                }
              } catch (error) {
                if ((this.applySeq.get(agentId) ?? 0) !== seqBefore || isMissingFile(error)) return;
                this.unreadablePendingFiles.add(agentId);
              }
            }),
        );
        this.pendingIndexLoaded = true;
      })().finally(() => {
        this.pendingScanPromise = null;
      });
    }
    await this.pendingScanPromise;
  }

  private async writeSession(agentId: string, session: SessionRecord): Promise<void> {
    const path = this.filePath(agentId);
    const temporary = `${path}.tmp.${process.pid}.${this.now()}.${Math.random().toString(36).slice(2, 8)}`;
    await mkdir(this.directory, { recursive: true });
    try {
      await writeFile(
        temporary,
        JSON.stringify({
          version: 1,
          entries: [...session.entries.values()],
          deletedAt: Object.fromEntries(session.deletedAt),
        } satisfies z.input<typeof sessionFileSchema>),
        { encoding: "utf8", mode: 0o600 },
      );
      await rename(temporary, path);
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => {});
      throw error;
    }
  }
}
