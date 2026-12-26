import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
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
  pruneDraftCollections,
  type HostDraftsSnapshot,
  type InboxDraftKind,
  type InboxDraftPayload,
  type InboxDraftRecord,
} from "../shared/drafts";

type ServerPaseo = PluginHandlerContext["paseo"];

const diskFileSchema = z.object({
  version: z.literal(1),
  drafts: z.record(z.string(), inboxDraftRecordSchema).default({}),
  deletedAt: z.record(z.string(), z.number().int().nonnegative()).default({}),
});

type DiskFile = z.output<typeof diskFileSchema>;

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
      try {
        const rawText = await readFile(this.filePath, "utf8");
        const parsedJson = JSON.parse(rawText) as unknown;
        const parsed = diskFileSchema.safeParse(parsedJson);
        if (parsed.success) {
          for (const [fp, ts] of Object.entries(parsed.data.deletedAt)) {
            this.deletedAt.set(fp, ts);
          }
          for (const [fp, rec] of Object.entries(parsed.data.drafts)) {
            if (!isEmptyDraftPayload(rec.payload) && isDraftPayloadWithinByteLimit(rec.payload)) {
              this.drafts.set(fp, rec);
            }
          }
          const pruned = this.pruneCollections();
          if (pruned) this.markDirty();
        }
      } catch {
      } finally {
        this.loaded = true;
        this.loadPromise = null;
      }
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

  private markDirty(): void {
    if (this.disposed) return;
    this.diskDirty = true;
    if (this.diskSaveTimer !== null) return;
    this.diskSaveTimer = setTimeout(() => {
      this.diskSaveTimer = null;
      void this.flush();
    }, this.diskSaveDebounceMs);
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
    const tmpPath = `${this.filePath}.tmp.${process.pid}.${this.now()}`;
    try {
      await mkdir(dirname(this.filePath), { recursive: true });
      await writeFile(tmpPath, JSON.stringify(payload), "utf8");
      await rename(tmpPath, this.filePath);
    } catch {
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

  async getSnapshot(paseo?: ServerPaseo): Promise<HostDraftsSnapshot> {
    await this.ensureLoaded();
    const serverId = await this.resolveServerId(paseo);
    if (this.pruneCollections()) {
      this.revision += 1;
      this.markDirty();
    }
    return this.buildSnapshot(serverId);
  }

  subscribe(listener: (snapshot: HostDraftsSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async upsert(
    input: {
      fingerprint: string;
      agentId: string;
      workspaceId?: string | null;
      payload: InboxDraftPayload;
      updatedAt: number;
    },
    paseo?: ServerPaseo,
  ): Promise<{ ok: boolean; updatedAt: number; ignored?: boolean }> {
    await this.ensureLoaded();
    const serverId = await this.resolveServerId(paseo);
    if (isEmptyDraftPayload(input.payload)) {
      const result = await this.delete(input.fingerprint, input.updatedAt, paseo);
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
    if (existing && existing.updatedAt > input.updatedAt) {
      return { ok: true, updatedAt: existing.updatedAt, ignored: true };
    }

    const record: InboxDraftRecord = {
      fingerprint: input.fingerprint,
      serverId,
      agentId: input.agentId,
      ...(input.workspaceId !== undefined ? { workspaceId: input.workspaceId } : {}),
      payload: input.payload,
      updatedAt: input.updatedAt,
    };

    this.drafts.set(input.fingerprint, record);
    this.absentSince.delete(input.fingerprint);
    this.pruneCollections();
    this.revision += 1;
    this.markDirty();
    this.broadcast(serverId);
    return { ok: true, updatedAt: record.updatedAt };
  }

  async delete(
    fingerprint: string,
    deletedAtMs?: number,
    paseo?: ServerPaseo,
    authoritative = false,
  ): Promise<{ ok: boolean; deletedAt: number }> {
    await this.ensureLoaded();
    const serverId = await this.resolveServerId(paseo);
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

  async deleteStructuredCard(agentId: string, cardId: string, paseo?: ServerPaseo): Promise<void> {
    const serverId = await this.resolveServerId(paseo);
    await this.delete(
      buildStructuredCardFingerprint(serverId, agentId, cardId),
      undefined,
      paseo,
      true,
    );
  }

  async deleteForPermission(agentId: string, requestId: string, paseo?: ServerPaseo): Promise<void> {
    await this.ensureLoaded();
    const serverId = await this.resolveServerId(paseo);
    const permFp = `perm:${serverId}:${agentId}:${requestId}`;
    const nativePrefix = `native:${serverId}:${agentId}:${requestId}:`;
    const targets: string[] = [permFp];
    for (const fp of this.drafts.keys()) {
      if (fp.startsWith(nativePrefix)) targets.push(fp);
    }
    await this.deleteBatchAuthoritative(targets, serverId);
  }

  async deleteForAgent(
    agentId: string,
    kinds?: readonly InboxDraftKind[],
    paseo?: ServerPaseo,
  ): Promise<void> {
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
  }

  async deleteForWorkspace(workspaceId: string, paseo?: ServerPaseo): Promise<void> {
    await this.ensureLoaded();
    const serverId = await this.resolveServerId(paseo);
    const targets: string[] = [];
    for (const [fp, rec] of this.drafts.entries()) {
      if (rec.workspaceId === workspaceId) targets.push(fp);
    }
    if (targets.length === 0) return;
    await this.deleteBatchAuthoritative(targets, serverId);
  }

  async reconcileWithActiveFingerprints(
    activeFingerprints: ReadonlySet<string>,
    serverId?: string,
  ): Promise<void> {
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
  }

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

  dispose(): Promise<void> {
    this.disposed = true;
    if (this.diskSaveTimer !== null) {
      clearTimeout(this.diskSaveTimer);
      this.diskSaveTimer = null;
    }
    this.listeners.clear();
    return this.diskDirty ? this.flush() : this.writing;
  }
}
