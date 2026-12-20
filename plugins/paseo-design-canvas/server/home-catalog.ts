import { randomBytes } from "node:crypto";
import { lstat, mkdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  canonicalCatalogKey,
  type DesignCategory,
  designIdSchema,
  EXTERNAL_DESIGN_DIR,
  HOME_CATALOG_FILE,
  type HomeCatalogEntry,
  type LocalHomeCatalogFile,
  localHomeCatalogFileSchema,
  type LwwStamp,
  type RemoteCatalogFile,
  remoteCatalogFileSchema,
  slugCatalogKey,
} from "../shared/design";
import { PathError, resolvePaseoHome } from "./paths";
import { writeFileAtomic } from "./store";

const STALE_LOCK_MS = 2 * 60_000;
const LOCK_RENEW_MS = 20_000;
const LOCK_WAIT_MS = 15_000;
const MAX_CATALOG_BYTES = 4 * 1024 * 1024;

export class CorruptHomeCatalogError extends Error {}

function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

function within(base: string, target: string): boolean {
  const rel = path.relative(base, target);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Resolves `<PASEO_HOME>/design-canvas/` with symlink-safe containment. */
export async function resolveCatalogRootDir(paseoHome = resolvePaseoHome()): Promise<string> {
  const resolvedHome = path.resolve(paseoHome);
  try {
    const info = await lstat(resolvedHome);
    if (info.isSymbolicLink()) throw new PathError(`Refusing symlinked Paseo home: ${resolvedHome}`);
  } catch (error) {
    if (!isMissing(error)) throw error;
    await mkdir(resolvedHome, { recursive: true });
  }
  const realHome = await realpath(resolvedHome);
  const rootDir = path.join(realHome, EXTERNAL_DESIGN_DIR);
  try {
    const info = await lstat(rootDir);
    if (info.isSymbolicLink()) throw new PathError(`Refusing symlinked design-canvas directory: ${rootDir}`);
    if (!info.isDirectory()) throw new PathError(`Expected directory at ${rootDir}`);
    const realRoot = await realpath(rootDir);
    if (!within(realHome, realRoot)) throw new PathError(`Catalog root escapes Paseo home: ${rootDir}`);
    return realRoot;
  } catch (error) {
    if (!isMissing(error)) throw error;
    await mkdir(rootDir).catch((mkdirErr) => {
      if ((mkdirErr as NodeJS.ErrnoException | null)?.code !== "EEXIST") throw mkdirErr;
    });
    const info = await lstat(rootDir);
    if (info.isSymbolicLink() || !info.isDirectory()) throw new PathError(`Invalid catalog directory: ${rootDir}`);
    const realRoot = await realpath(rootDir);
    if (!within(realHome, realRoot)) throw new PathError(`Catalog root escapes Paseo home: ${rootDir}`);
    return realRoot;
  }
}

export function catalogScopeKey(scopeType: "repo" | "local", scopeId: string): string {
  const normalized = scopeType === "repo" ? scopeId.trim().toLowerCase() : scopeId.trim();
  return `${scopeType}:${normalized}`;
}

export function emptyRemoteCatalog(): RemoteCatalogFile {
  return { version: 1, entries: {}, migratedSlugs: {} };
}

/**
 * Total order on `(ts, seq, deviceId)` LWW stamps so concurrent edits across machines with clock
 * skew or equal wall-clock timestamps always converge deterministically on every device.
 */
export function compareLwwStamps(a: LwwStamp | undefined, b: LwwStamp | undefined): number {
  if (!a && !b) return 0;
  if (!a) return -1;
  if (!b) return 1;
  if (a.ts !== b.ts) return a.ts > b.ts ? 1 : -1;
  if (a.seq !== b.seq) return a.seq > b.seq ? 1 : -1;
  if (a.deviceId !== b.deviceId) return a.deviceId > b.deviceId ? 1 : -1;
  return 0;
}

function mergeBoolField(
  aVal: boolean | undefined,
  aStamp: LwwStamp | undefined,
  bVal: boolean | undefined,
  bStamp: LwwStamp | undefined,
): { value?: boolean; stamp?: LwwStamp } {
  if (aVal === undefined && bVal === undefined) return {};
  if (aVal === undefined) return { value: bVal, stamp: bStamp };
  if (bVal === undefined) return { value: aVal, stamp: aStamp };
  const cmp = compareLwwStamps(aStamp, bStamp);
  if (cmp > 0) return { value: aVal, stamp: aStamp };
  if (cmp < 0) return { value: bVal, stamp: bStamp };
  return aVal || !bVal ? { value: aVal, stamp: aStamp ?? bStamp } : { value: bVal, stamp: bStamp ?? aStamp };
}

function categoryRank(value: DesignCategory | null): number {
  if (value === "live") return 2;
  if (value === "new") return 1;
  return 0;
}

function mergeCategoryField(
  aVal: DesignCategory | null | undefined,
  aStamp: LwwStamp | undefined,
  bVal: DesignCategory | null | undefined,
  bStamp: LwwStamp | undefined,
): { value?: DesignCategory | null; stamp?: LwwStamp } {
  if (aVal === undefined && bVal === undefined) return {};
  if (aVal === undefined) return { value: bVal, stamp: bStamp };
  if (bVal === undefined) return { value: aVal, stamp: aStamp };
  const cmp = compareLwwStamps(aStamp, bStamp);
  if (cmp > 0) return { value: aVal, stamp: aStamp };
  if (cmp < 0) return { value: bVal, stamp: bStamp };
  return categoryRank(aVal) >= categoryRank(bVal)
    ? { value: aVal, stamp: aStamp ?? bStamp }
    : { value: bVal, stamp: bStamp ?? aStamp };
}

export function mergeCatalogEntries(
  a: HomeCatalogEntry | undefined,
  b: HomeCatalogEntry | undefined,
): HomeCatalogEntry {
  if (!a) return b ? { ...b } : {};
  if (!b) return { ...a };
  const pinned = mergeBoolField(a.pinned, a.pinnedStamp, b.pinned, b.pinnedStamp);
  const archived = mergeBoolField(a.archived, a.archivedStamp, b.archived, b.archivedStamp);
  const category = mergeCategoryField(a.category, a.categoryStamp, b.category, b.categoryStamp);
  return {
    ...(pinned.value !== undefined ? { pinned: pinned.value } : {}),
    ...(pinned.stamp ? { pinnedStamp: pinned.stamp } : {}),
    ...(archived.value !== undefined ? { archived: archived.value } : {}),
    ...(archived.stamp ? { archivedStamp: archived.stamp } : {}),
    ...(category.value !== undefined ? { category: category.value } : {}),
    ...(category.stamp ? { categoryStamp: category.stamp } : {}),
    ...(b.slug ?? a.slug ? { slug: b.slug ?? a.slug } : {}),
    ...(b.designId ?? a.designId ? { designId: b.designId ?? a.designId } : {}),
  };
}

/**
 * Field-level LWW merge of two portable `RemoteCatalogFile` scopes, honoring `migratedSlugs`
 * tombstones so legacy `slug:<slug>` entries from older devices fold cleanly into `id:<designId>`
 * without resurrecting stale values.
 */
export function mergeRemoteCatalogFiles(local: RemoteCatalogFile, remote: RemoteCatalogFile): RemoteCatalogFile {
  const migratedSlugs: Record<string, string> = {
    ...(local.migratedSlugs ?? {}),
    ...(remote.migratedSlugs ?? {}),
  };

  // Discover implicit slug -> id migrations from entries that carry both designId and slug.
  for (const source of [local.entries, remote.entries]) {
    for (const [key, entry] of Object.entries(source)) {
      if (key.startsWith("id:") && entry.slug) {
        const legacyKey = slugCatalogKey(entry.slug);
        if (!migratedSlugs[legacyKey]) migratedSlugs[legacyKey] = key;
      }
    }
  }

  const resolveKey = (rawKey: string): string => {
    const mapped = migratedSlugs[rawKey];
    return mapped && mapped.startsWith("id:") ? mapped : rawKey;
  };

  const mergedEntries: Record<string, HomeCatalogEntry> = {};
  const ingest = (entries: Record<string, HomeCatalogEntry>) => {
    for (const [rawKey, entry] of Object.entries(entries)) {
      const targetKey = resolveKey(rawKey);
      const next = mergeCatalogEntries(mergedEntries[targetKey], entry);
      if (targetKey.startsWith("id:")) {
        const idPart = targetKey.slice(3);
        if (designIdSchema.safeParse(idPart).success) next.designId = idPart;
      }
      mergedEntries[targetKey] = next;
    }
  };
  ingest(local.entries);
  ingest(remote.entries);

  // Canonicalize key order so serialized JSON equality checks are deterministic.
  const sortedEntries: Record<string, HomeCatalogEntry> = {};
  for (const key of Object.keys(mergedEntries).sort()) {
    sortedEntries[key] = mergedEntries[key]!;
  }
  const sortedMigrations: Record<string, string> = {};
  for (const key of Object.keys(migratedSlugs).sort()) {
    sortedMigrations[key] = migratedSlugs[key]!;
  }
  return {
    version: 1,
    entries: sortedEntries,
    migratedSlugs: sortedMigrations,
  };
}

export function serializeRemoteCatalog(catalog: RemoteCatalogFile): string {
  const normalized = mergeRemoteCatalogFiles(emptyRemoteCatalog(), catalog);
  return `${JSON.stringify(normalized, null, 2)}\n`;
}

export function parseRemoteCatalogStrict(rawText: string, sourceLabel: string): RemoteCatalogFile {
  if (Buffer.byteLength(rawText, "utf8") > MAX_CATALOG_BYTES) {
    throw new CorruptHomeCatalogError(`${sourceLabel} exceeds ${MAX_CATALOG_BYTES} byte limit`);
  }
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawText);
  } catch (error) {
    throw new CorruptHomeCatalogError(`${sourceLabel} contains invalid JSON: ${describe(error)}`);
  }
  const checked = remoteCatalogFileSchema.safeParse(parsedJson);
  if (!checked.success) {
    throw new CorruptHomeCatalogError(
      `${sourceLabel} has an unsupported schema: ${checked.error.issues.map((i) => i.message).join("; ")}`,
    );
  }
  return checked.data;
}

export interface EffectiveCatalogState {
  pinned: boolean;
  pinnedAt: number | null;
  archived: boolean;
  archivedAt: number | null;
  categoryOverride: DesignCategory | null;
  category: DesignCategory;
}

/** Resolves effective Home presentation state for one design from a scope catalog. */
export function resolveEffectiveCatalogState(
  scope: RemoteCatalogFile | undefined,
  input: { designId?: string | null; slug: string; hasLiving: boolean },
): EffectiveCatalogState {
  const idKey = input.designId && designIdSchema.safeParse(input.designId).success ? `id:${input.designId}` : null;
  const legacyKey = slugCatalogKey(input.slug);
  const migratedKey = scope?.migratedSlugs?.[legacyKey];
  const primary =
    (idKey ? scope?.entries[idKey] : undefined) ??
    (migratedKey ? scope?.entries[migratedKey] : undefined);
  const legacy = scope?.entries[legacyKey];
  const merged = primary && legacy ? mergeCatalogEntries(legacy, primary) : (primary ?? legacy);

  const pinned = Boolean(merged?.pinned);
  const archived = Boolean(merged?.archived);
  const categoryOverride: DesignCategory | null =
    merged?.category === "live" || merged?.category === "new" ? merged.category : null;
  const category: DesignCategory = categoryOverride ?? (input.hasLiving ? "live" : "new");

  return {
    pinned,
    pinnedAt: pinned ? (merged?.pinnedStamp?.ts ?? null) : null,
    archived,
    archivedAt: archived ? (merged?.archivedStamp?.ts ?? null) : null,
    categoryOverride,
    category,
  };
}

// ---- Cross-process file lock for <PASEO_HOME>/design-canvas/home-catalog.json -------------

const inProcessCatalogLocks = new Map<string, Promise<unknown>>();

async function withLocalCatalogLock<T>(paseoHome: string, task: (rootDir: string) => Promise<T>): Promise<T> {
  const rootDir = await resolveCatalogRootDir(paseoHome);
  const key = rootDir;
  const prev = inProcessCatalogLocks.get(key) ?? Promise.resolve();
  const next = prev.then(
    () => runWithFsCatalogLock(rootDir, task),
    () => runWithFsCatalogLock(rootDir, task),
  );
  inProcessCatalogLocks.set(key, next);
  const cleanup = () => {
    if (inProcessCatalogLocks.get(key) === next) inProcessCatalogLocks.delete(key);
  };
  next.then(cleanup, cleanup);
  return next;
}

async function runWithFsCatalogLock<T>(rootDir: string, task: (rootDir: string) => Promise<T>): Promise<T> {
  const lockDir = path.join(rootDir, ".home-catalog.lock");
  const ownerFile = path.join(lockDir, "owner.json");
  const token = `${process.pid}-${randomBytes(8).toString("hex")}`;
  const deadline = Date.now() + LOCK_WAIT_MS;

  while (true) {
    try {
      await mkdir(lockDir);
      await writeFile(ownerFile, JSON.stringify({ token, pid: process.pid, updatedAt: Date.now() }), "utf8");
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException | null)?.code !== "EEXIST") throw error;
      let stale = false;
      try {
        const raw = await readFile(ownerFile, "utf8");
        const parsed = JSON.parse(raw) as { updatedAt?: number };
        if (typeof parsed.updatedAt === "number" && Date.now() - parsed.updatedAt > STALE_LOCK_MS) {
          stale = true;
        }
      } catch {
        const info = await stat(lockDir).catch(() => null);
        if (info && Date.now() - info.mtimeMs > STALE_LOCK_MS) stale = true;
      }
      if (stale) {
        await rm(lockDir, { recursive: true, force: true }).catch(() => {});
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for home-catalog lock in ${rootDir}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
  }

  const renewTimer = setInterval(() => {
    void writeFile(ownerFile, JSON.stringify({ token, pid: process.pid, updatedAt: Date.now() }), "utf8").catch(
      () => {},
    );
  }, LOCK_RENEW_MS);

  try {
    return await task(rootDir);
  } finally {
    clearInterval(renewTimer);
    try {
      const raw = await readFile(ownerFile, "utf8");
      const parsed = JSON.parse(raw) as { token?: string };
      if (parsed.token === token) {
        await rm(lockDir, { recursive: true, force: true }).catch(() => {});
      }
    } catch {
      // Already cleaned or reclaimed.
    }
  }
}

async function readLocalCatalogStrict(rootDir: string): Promise<LocalHomeCatalogFile | null> {
  const file = path.join(rootDir, HOME_CATALOG_FILE);
  let text: string;
  try {
    const info = await lstat(file);
    if (info.isSymbolicLink() || !info.isFile()) {
      throw new PathError(`Refusing non-regular or symlinked ${HOME_CATALOG_FILE}`);
    }
    if (info.size > MAX_CATALOG_BYTES) {
      throw new CorruptHomeCatalogError(`${file} exceeds ${MAX_CATALOG_BYTES} byte limit`);
    }
    text = await readFile(file, "utf8");
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(text);
  } catch (error) {
    throw new CorruptHomeCatalogError(`${file} contains invalid JSON: ${describe(error)}`);
  }
  const checked = localHomeCatalogFileSchema.safeParse(parsedJson);
  if (!checked.success) {
    throw new CorruptHomeCatalogError(
      `${file} has an unsupported schema: ${checked.error.issues.map((i) => i.message).join("; ")}`,
    );
  }
  return checked.data;
}

function createInitialLocalCatalog(): LocalHomeCatalogFile {
  return {
    version: 1,
    deviceId: `dev-${randomBytes(8).toString("hex")}`,
    seq: 0,
    scopes: {},
  };
}

/** Reads the current local home catalog snapshot without mutating disk (throws on corruption). */
export async function readLocalHomeCatalog(paseoHome = resolvePaseoHome()): Promise<LocalHomeCatalogFile> {
  const rootDir = await resolveCatalogRootDir(paseoHome);
  const existing = await readLocalCatalogStrict(rootDir);
  return existing ?? createInitialLocalCatalog();
}

export interface CatalogMutationInput {
  scopeType: "repo" | "local";
  scopeId: string;
  designId?: string | null;
  slug: string;
  patch: {
    pinned?: boolean;
    archived?: boolean;
    category?: DesignCategory | null;
  };
  paseoHome?: string;
  now?: () => number;
}

/**
 * Atomically mutates one design's Pin / Archive / Category state under the cross-process lock,
 * issuing monotonic `(ts, seq, deviceId)` LWW stamps and migrating legacy `slug:` entries into
 * `id:<designId>` when `designId` is known.
 */
export async function mutateLocalHomeCatalog(input: CatalogMutationInput): Promise<{
  scopeKey: string;
  entryKey: string;
  entry: HomeCatalogEntry;
  scope: RemoteCatalogFile;
}> {
  const paseoHome = input.paseoHome ?? resolvePaseoHome();
  const now = input.now ?? Date.now;
  const scopeKey = catalogScopeKey(input.scopeType, input.scopeId);

  return withLocalCatalogLock(paseoHome, async (rootDir) => {
    const file = path.join(rootDir, HOME_CATALOG_FILE);
    const current = (await readLocalCatalogStrict(rootDir)) ?? createInitialLocalCatalog();
    const scope = current.scopes[scopeKey]
      ? mergeRemoteCatalogFiles(emptyRemoteCatalog(), current.scopes[scopeKey]!)
      : emptyRemoteCatalog();

    const canonicalKey = canonicalCatalogKey({ designId: input.designId, slug: input.slug });
    const legacyKey = slugCatalogKey(input.slug);

    // Fold any legacy slug entry into the canonical id entry and record a migration tombstone.
    let existing = scope.entries[canonicalKey];
    if (canonicalKey.startsWith("id:") && scope.entries[legacyKey]) {
      existing = mergeCatalogEntries(scope.entries[legacyKey], existing);
      delete scope.entries[legacyKey];
      scope.migratedSlugs[legacyKey] = canonicalKey;
    }

    const nextSeq = current.seq + 1;
    const baseTs = now();
    const maxExistingTs = Math.max(
      existing?.pinnedStamp?.ts ?? 0,
      existing?.archivedStamp?.ts ?? 0,
      existing?.categoryStamp?.ts ?? 0,
    );
    const stamp: LwwStamp = {
      ts: Math.max(baseTs, maxExistingTs),
      seq: nextSeq,
      deviceId: current.deviceId,
    };

    const updated: HomeCatalogEntry = {
      ...(existing ?? {}),
      slug: input.slug,
      ...(input.designId && designIdSchema.safeParse(input.designId).success ? { designId: input.designId } : {}),
    };
    if (input.patch.pinned !== undefined) {
      updated.pinned = input.patch.pinned;
      updated.pinnedStamp = stamp;
    }
    if (input.patch.archived !== undefined) {
      updated.archived = input.patch.archived;
      updated.archivedStamp = stamp;
    }
    if (input.patch.category !== undefined) {
      updated.category = input.patch.category;
      updated.categoryStamp = stamp;
    }

    scope.entries[canonicalKey] = updated;
    if (canonicalKey.startsWith("id:")) {
      scope.migratedSlugs[legacyKey] = canonicalKey;
    }

    const nextFile: LocalHomeCatalogFile = {
      version: 1,
      deviceId: current.deviceId,
      seq: nextSeq,
      scopes: {
        ...current.scopes,
        [scopeKey]: mergeRemoteCatalogFiles(emptyRemoteCatalog(), scope),
      },
    };
    await writeFileAtomic(file, `${JSON.stringify(nextFile, null, 2)}\n`);

    const finalScope = nextFile.scopes[scopeKey]!;
    return {
      scopeKey,
      entryKey: canonicalKey,
      entry: finalScope.entries[canonicalKey]!,
      scope: finalScope,
    };
  });
}

/**
 * Atomically merges a remote repository's `catalog/home.json` into the local mirror under the
 * cross-process lock, returning the merged portable catalog and whether the local or remote copy
 * changed.
 */
export async function mergeRemoteScopeIntoLocalCatalog(input: {
  repositoryId: string;
  remoteCatalog: RemoteCatalogFile | null;
  paseoHome?: string;
}): Promise<{
  merged: RemoteCatalogFile;
  localChanged: boolean;
  remoteNeedsUpdate: boolean;
}> {
  const paseoHome = input.paseoHome ?? resolvePaseoHome();
  const scopeKey = catalogScopeKey("repo", input.repositoryId);

  return withLocalCatalogLock(paseoHome, async (rootDir) => {
    const file = path.join(rootDir, HOME_CATALOG_FILE);
    const existingFile = await readLocalCatalogStrict(rootDir);
    const current = existingFile ?? createInitialLocalCatalog();
    const localScope = current.scopes[scopeKey]
      ? mergeRemoteCatalogFiles(emptyRemoteCatalog(), current.scopes[scopeKey]!)
      : emptyRemoteCatalog();
    const remoteScope = input.remoteCatalog
      ? mergeRemoteCatalogFiles(emptyRemoteCatalog(), input.remoteCatalog)
      : emptyRemoteCatalog();

    const merged = mergeRemoteCatalogFiles(localScope, remoteScope);
    const localSerialized = serializeRemoteCatalog(localScope);
    const remoteSerialized = serializeRemoteCatalog(remoteScope);
    const mergedSerialized = serializeRemoteCatalog(merged);

    const localChanged = mergedSerialized !== localSerialized;
    const remoteNeedsUpdate =
      Object.keys(merged.entries).length > 0 &&
      (input.remoteCatalog === null || mergedSerialized !== remoteSerialized);

    if (localChanged) {
      const nextFile: LocalHomeCatalogFile = {
        ...current,
        scopes: {
          ...current.scopes,
          [scopeKey]: merged,
        },
      };
      await writeFileAtomic(file, `${JSON.stringify(nextFile, null, 2)}\n`);
    }

    return { merged, localChanged, remoteNeedsUpdate };
  });
}
