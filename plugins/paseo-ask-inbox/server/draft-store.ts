import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { StoreMutations } from "./store-mutations";
import { z } from "zod";
import {
  DRAFT_ABSENT_GRACE_MS,
  DRAFT_MAX_ENTRIES,
  DRAFT_MAX_TOMBSTONES,
  DRAFT_TTL_MS,
  buildStructuredCardFingerprint,
  inboxDraftRecordSchema,
  isDraftPayloadWithinByteLimit,
  isEmptyDraftPayload,
  mergeInboxDraftRecords,
  pruneDraftCollections,
  type HostDraftsSnapshot,
  type InboxDraftKind,
  type InboxDraftPayload,
  type InboxDraftRecord,
} from "../shared/drafts";

type ServerPaseo = PluginHandlerContext["paseo"];

const rawDiskFileSchema = z.object({
  version: z.literal(1),
  drafts: z.record(z.string(), z.unknown()).default({}),
  deletedAt: z.record(z.string(), z.unknown()).default({}),
});

interface DiskFile {
  version: 1;
  drafts: Record<string, InboxDraftRecord>;
  deletedAt: Record<string, number>;
}

const RETRY_DISK_SAVE_MS = 2_000;

function isMissingFile(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "ENOENT";
}

export interface ServerDraftStoreOptions {
  readonly filePath?: string;
  readonly serverId?: string;
  readonly now?: () => number;
  readonly diskSaveDebounceMs?: number;
  readonly absentGraceMs?: number;
  readonly maxEntries?: number;
  readonly maxTombstones?: number;
  readonly ttlMs?: number;
}

const DEFAULT_DISK_SAVE_DEBOUNCE_MS = 250;

function resolvePaseoHome(): string {
  const fromEnv = process.env.PASEO_HOME?.trim();
  return fromEnv || join(homedir(), ".paseo");
}

function defaultDraftsPath(): string {
  return join(resolvePaseoHome(), "plugin-data", "paseo-ask-inbox", "drafts.json");
}

export class ServerDraftStore {
  private readonly filePath: string;
  private readonly now: () => number;
  private readonly diskSaveDebounceMs: number;
  private readonly absentGraceMs: number;
  private readonly maxEntries: number;
  private readonly maxTombstones: number;
  private readonly ttlMs: number;

  private readonly drafts = new Map<string, InboxDraftRecord>();
  private readonly deletedAt = new Map<string, number>();
  private readonly absentSince = new Map<string, number>();
  private readonly listeners = new Set<(snapshot: HostDraftsSnapshot) => void>();

  private serverId: string | null;
  private loaded = false;
  private loadPromise: Promise<void> | null = null;
  private diskDirty = false;
  private diskSaveTimer: ReturnType<typeof setTimeout> | null = null;
  private revision = 0;
  private readonly mutations = new StoreMutations();
  private disposed = false;
  private writing: Promise<void> = Promise.resolve();

  constructor(options: ServerDraftStoreOptions = {}) {
    this.filePath = options.filePath ?? defaultDraftsPath();
    this.serverId = options.serverId ?? null;
    this.now = options.now ?? Date.now;
    this.diskSaveDebounceMs = options.diskSaveDebounceMs ?? DEFAULT_DISK_SAVE_DEBOUNCE_MS;
    this.absentGraceMs = options.absentGraceMs ?? DRAFT_ABSENT_GRACE_MS;
    this.maxEntries = options.maxEntries ?? DRAFT_MAX_ENTRIES;
    this.maxTombstones = options.maxTombstones ?? DRAFT_MAX_TOMBSTONES;
    this.ttlMs = options.ttlMs ?? DRAFT_TTL_MS;
  }

  async resolveServerId(paseo?: ServerPaseo): Promise<string> {
    if (this.serverId) return this.serverId;
    if (paseo) {
      try {
        const listed = await paseo.hosts?.list?.();
        const id = listed?.self?.serverId?.trim();
        if (id) {
          this.serverId = id;
          return id;
        }
      } catch {
      }
    }
    try {
      const fromFile = (await readFile(join(resolvePaseoHome(), "server-id"), "utf8")).trim();
      if (fromFile) {
        this.serverId = fromFile;
        return fromFile;
      }
    } catch {
    }
    return "local";
  }

  private async ensureLoaded(): Promise<void> {
    if (this.loaded) return;
    if (this.loadPromise) return this.loadPromise;
    this.loadPromise = (async () => {
      let rawText: string;
      try {
        rawText = await readFile(this.filePath, "utf8");
      } catch (error) {
        if (isMissingFile(error)) {
          this.loaded = true;
          this.loadPromise = null;
          return;
        }
        this.loadPromise = null;
        throw error;
      }
      try {
        const parsedJson = JSON.parse(rawText) as unknown;
        const container = rawDiskFileSchema.safeParse(parsedJson);
        if (!container.success) {
          throw new Error("Malformed drafts state file");
        }
        let droppedAny = false;
        for (const [fp, ts] of Object.entries(container.data.deletedAt)) {
          if (typeof ts === "number" && Number.isInteger(ts) && ts >= 0) {
            this.deletedAt.set(fp, ts);
          } else {
            droppedAny = true;
          }
        }
        for (const [fp, rawRec] of Object.entries(container.data.drafts)) {
          const parsedRec = inboxDraftRecordSchema.safeParse(rawRec);
          if (!parsedRec.success) {
            droppedAny = true;
            continue;
          }
          const rec = parsedRec.data;
          if (!isEmptyDraftPayload(rec.payload) && isDraftPayloadWithinByteLimit(rec.payload)) {
            this.drafts.set(fp, rec);
          } else {
            droppedAny = true;
          }
        }
        const pruned = this.pruneCollections();
        if (pruned || droppedAny) this.markDirty();
      } catch {
        await rename(this.filePath, `${this.filePath}.corrupt-${this.now()}`).catch(() => {});
      }
      this.loaded = true;
      this.loadPromise = null;
    })();
    return this.loadPromise;
  }

  private pruneCollections(): boolean {
    return pruneDraftCollections({
      drafts: this.drafts,
      deletedAt: this.deletedAt,
      nowMs: this.now(),
      maxEntries: this.maxEntries,
      maxTombstones: this.maxTombstones,
      ttlMs: this.ttlMs,
    });
  }

  private markDirty(delayMs = this.diskSaveDebounceMs): void {
    if (this.disposed) return;
    this.diskDirty = true;
    if (this.diskSaveTimer !== null) return;
    this.diskSaveTimer = setTimeout(() => {
      this.diskSaveTimer = null;
      void this.flush();
    }, delayMs);
  }

  flush(): Promise<void> {
    this.writing = this.writing.then(() => this.write());
    return this.writing;
  }

  private async write(): Promise<void> {
    if (!this.diskDirty) return;
    this.diskDirty = false;
    const payload: DiskFile = {
      version: 1,
      drafts: Object.fromEntries(this.drafts.entries()),
      deletedAt: Object.fromEntries(this.deletedAt.entries()),
    };
    const tmpPath = `${this.filePath}.tmp.${process.pid}.${this.now()}.${Math.random().toString(36).slice(2, 8)}`;
    try {
      await mkdir(dirname(this.filePath), { recursive: true });
      await writeFile(tmpPath, JSON.stringify(payload), { encoding: "utf8", mode: 0o600 });
      await rename(tmpPath, this.filePath);
    } catch {
      await rm(tmpPath, { force: true }).catch(() => {});
      this.diskDirty = true;
      if (!this.disposed) {
        this.markDirty(RETRY_DISK_SAVE_MS);
      }
    }
  }

  private buildSnapshot(serverId: string): HostDraftsSnapshot {
    return {
      serverId,
      revision: this.revision,
      generatedAtMs: this.now(),
      drafts: Object.fromEntries(this.drafts.entries()),
      deletedAt: Object.fromEntries(this.deletedAt.entries()),
    };
  }

  private broadcast(serverId: string): void {
    if (this.listeners.size === 0) return;
    const snapshot = this.buildSnapshot(serverId);
    for (const listener of this.listeners) {
      listener(snapshot);
    }
  }

  readonly getSnapshot = this.mutations.wrap(async (paseo?: ServerPaseo): Promise<HostDraftsSnapshot> => {
    await this.ensureLoaded();
    const serverId = await this.resolveServerId(paseo);
    if (this.pruneCollections()) {
      this.revision += 1;
      this.markDirty();
    }
    return this.buildSnapshot(serverId);
  });

  subscribe(listener: (snapshot: HostDraftsSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  readonly upsert = this.mutations.wrap(async (
    input: {
      fingerprint: string;
      agentId: string;
      workspaceId?: string | null;
      payload: InboxDraftPayload;
      updatedAt: number;
    },
    paseo?: ServerPaseo,
  ): Promise<{ ok: boolean; updatedAt: number; ignored?: boolean }> => {
    await this.ensureLoaded();
    const serverId = await this.resolveServerId(paseo);
    if (isEmptyDraftPayload(input.payload)) {
      const result = this.deleteLoaded(input.fingerprint, serverId, input.updatedAt);
      return { ok: result.ok, updatedAt: result.deletedAt };
    }
    if (!isDraftPayloadWithinByteLimit(input.payload)) {
      return { ok: false, updatedAt: this.now(), ignored: true };
    }

    const tombstone = this.deletedAt.get(input.fingerprint);
    if (tombstone !== undefined && tombstone >= input.updatedAt) {
      return { ok: true, updatedAt: tombstone, ignored: true };
    }

    const existing = this.drafts.get(input.fingerprint);
    const incoming: InboxDraftRecord = {
      fingerprint: input.fingerprint,
      serverId,
      agentId: input.agentId,
      ...(input.workspaceId !== undefined ? { workspaceId: input.workspaceId } : {}),
      payload: input.payload,
      updatedAt: input.updatedAt,
    };
    const record = existing ? mergeInboxDraftRecords(existing, incoming) : incoming;
    if (existing && existing.updatedAt > input.updatedAt && record === existing) {
      return { ok: true, updatedAt: existing.updatedAt, ignored: true };
    }
    if (!isDraftPayloadWithinByteLimit(record.payload)) {
      return { ok: false, updatedAt: this.now(), ignored: true };
    }

    this.drafts.set(input.fingerprint, record);
    this.absentSince.delete(input.fingerprint);
    this.pruneCollections();
    this.revision += 1;
    this.markDirty();
    this.broadcast(serverId);
    return { ok: true, updatedAt: record.updatedAt };
  });

  readonly delete = this.mutations.wrap(async (
    fingerprint: string,
    deletedAtMs?: number,
    paseo?: ServerPaseo,
    authoritative: boolean = false,
  ): Promise<{ ok: boolean; deletedAt: number }> => {
    await this.ensureLoaded();
    const serverId = await this.resolveServerId(paseo);
    return this.deleteLoaded(fingerprint, serverId, deletedAtMs, authoritative);
  });

  private deleteLoaded(fingerprint: string, serverId: string, deletedAtMs?: number, authoritative = false) {
    const existing = this.drafts.get(fingerprint);
    const prevTombstone = this.deletedAt.get(fingerprint) ?? 0;
    const nowMs = this.now();
    // Authoritative server settlements beat any client clock skew on the existing draft.
    const nextDeletedAt = authoritative
      ? Math.max(deletedAtMs ?? 0, nowMs, (existing?.updatedAt ?? 0) + 1, prevTombstone)
      : Math.max(deletedAtMs ?? nowMs, prevTombstone);

    if (!authoritative && existing && existing.updatedAt > nextDeletedAt) {
      return { ok: true, deletedAt: prevTombstone };
    }

    const existed = this.drafts.delete(fingerprint);
    this.absentSince.delete(fingerprint);
    const tombstoneChanged = nextDeletedAt > prevTombstone;
    if (existed || tombstoneChanged) {
      this.deletedAt.set(fingerprint, nextDeletedAt);
      this.pruneCollections();
      this.revision += 1;
      this.markDirty();
      this.broadcast(serverId);
    }
    return { ok: true, deletedAt: nextDeletedAt };
  }

  /**
   * Restores a submitted draft after a verified delivery failure using a fresh timestamp strictly
   * newer than any delete tombstone, while preserving any live draft already edited by the user.
   */
  readonly restoreAfterFailure = this.mutations.wrap(async (
    input: {
      fingerprint: string;
      agentId: string;
      workspaceId?: string | null;
      payload: InboxDraftPayload;
    },
    paseo?: ServerPaseo,
  ): Promise<{ ok: boolean; restored: boolean; updatedAt: number }> => {
    await this.ensureLoaded();
    const serverId = await this.resolveServerId(paseo);
    if (isEmptyDraftPayload(input.payload) || !isDraftPayloadWithinByteLimit(input.payload)) {
      return { ok: false, restored: false, updatedAt: this.now() };
    }
    const existing = this.drafts.get(input.fingerprint);
    if (existing && !isEmptyDraftPayload(existing.payload)) {
      return { ok: true, restored: false, updatedAt: existing.updatedAt };
    }
    const prevTombstone = this.deletedAt.get(input.fingerprint) ?? 0;
    const updatedAt = Math.max(this.now(), prevTombstone + 1);
    const record: InboxDraftRecord = {
      fingerprint: input.fingerprint,
      serverId,
      agentId: input.agentId,
      ...(input.workspaceId !== undefined ? { workspaceId: input.workspaceId } : {}),
      payload: input.payload,
      updatedAt,
    };
    this.drafts.set(input.fingerprint, record);
    this.absentSince.delete(input.fingerprint);
    this.pruneCollections();
    this.revision += 1;
    this.markDirty();
    this.broadcast(serverId);
    return { ok: true, restored: true, updatedAt };
  });

  readonly deleteStructuredCard = this.mutations.wrapCleanup(async (agentId: string, cardId: string, paseo?: ServerPaseo): Promise<void> => {
    await this.ensureLoaded();
    const serverId = await this.resolveServerId(paseo);
    this.deleteLoaded(buildStructuredCardFingerprint(serverId, agentId, cardId), serverId, undefined, true);
  });

  readonly deleteForPermission = this.mutations.wrapCleanup(async (agentId: string, requestId: string, paseo?: ServerPaseo): Promise<void> => {
    await this.ensureLoaded();
    const serverId = await this.resolveServerId(paseo);
    const permFp = `perm:${serverId}:${agentId}:${requestId}`;
    const nativePrefix = `native:${serverId}:${agentId}:${requestId}:`;
    const targets: string[] = [permFp];
    for (const fp of this.drafts.keys()) {
      if (fp.startsWith(nativePrefix)) targets.push(fp);
    }
    await this.deleteBatchAuthoritative(targets, serverId);
  });

  readonly deleteForAgent = this.mutations.wrapCleanup(async (
    agentId: string,
    kinds?: readonly InboxDraftKind[],
    paseo?: ServerPaseo,
  ): Promise<void> => {
    await this.ensureLoaded();
    const serverId = await this.resolveServerId(paseo);
    const allowed = kinds ? new Set<InboxDraftKind>(kinds) : null;
    const targets: string[] = [];
    for (const [fp, rec] of this.drafts.entries()) {
      if (rec.agentId !== agentId) continue;
      if (allowed && !allowed.has(rec.payload.kind)) continue;
      targets.push(fp);
    }
    if (targets.length === 0) return;
    await this.deleteBatchAuthoritative(targets, serverId);
  });

  readonly deleteForWorkspace = this.mutations.wrapCleanup(async (workspaceId: string, paseo?: ServerPaseo): Promise<void> => {
    await this.ensureLoaded();
    const serverId = await this.resolveServerId(paseo);
    const targets: string[] = [];
    for (const [fp, rec] of this.drafts.entries()) {
      if (rec.workspaceId === workspaceId) targets.push(fp);
    }
    if (targets.length === 0) return;
    await this.deleteBatchAuthoritative(targets, serverId);
  });

  readonly reconcileWithActiveFingerprints = this.mutations.wrapCleanup(async (
    activeFingerprints: ReadonlySet<string>,
    serverId?: string,
  ): Promise<void> => {
    await this.ensureLoaded();
    const resolvedServerId = serverId ?? (await this.resolveServerId());
    const nowMs = this.now();
    const expiredTargets: string[] = [];

    for (const fp of this.drafts.keys()) {
      if (activeFingerprints.has(fp)) {
        this.absentSince.delete(fp);
        continue;
      }
      const firstAbsent = this.absentSince.get(fp);
      if (firstAbsent === undefined) {
        this.absentSince.set(fp, nowMs);
      } else if (nowMs - firstAbsent >= this.absentGraceMs) {
        expiredTargets.push(fp);
      }
    }

    for (const fp of Array.from(this.absentSince.keys())) {
      if (!this.drafts.has(fp)) this.absentSince.delete(fp);
    }

    if (expiredTargets.length > 0) {
      await this.deleteBatchAuthoritative(expiredTargets, resolvedServerId);
    } else if (this.pruneCollections()) {
      this.revision += 1;
      this.markDirty();
      this.broadcast(resolvedServerId);
    }
  });

  private async deleteBatchAuthoritative(
    fingerprints: readonly string[],
    serverId: string,
  ): Promise<void> {
    const nowMs = this.now();
    let changed = false;
    for (const fp of fingerprints) {
      const existing = this.drafts.get(fp);
      const prevTombstone = this.deletedAt.get(fp) ?? 0;
      const nextDeletedAt = Math.max(nowMs, (existing?.updatedAt ?? 0) + 1, prevTombstone);
      const existed = this.drafts.delete(fp);
      this.absentSince.delete(fp);
      if (existed || nextDeletedAt > prevTombstone) {
        this.deletedAt.set(fp, nextDeletedAt);
        changed = true;
      }
    }
    if (!changed) return;
    this.pruneCollections();
    this.revision += 1;
    this.markDirty();
    this.broadcast(serverId);
  }

  async dispose(): Promise<void> {
    await this.mutations.close();
    this.disposed = true;
    if (this.diskSaveTimer !== null) {
      clearTimeout(this.diskSaveTimer);
      this.diskSaveTimer = null;
    }
    this.listeners.clear();
    await this.writing;
    if (this.diskDirty) await this.flush();
  }
}
