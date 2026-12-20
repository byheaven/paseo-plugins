import { randomBytes } from "node:crypto";
import { lstat, mkdir, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import {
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
import { withCrossProcessLock } from "./fs-lock";
import { PathError, resolvePaseoHome } from "./paths";
import { writeFileAtomic } from "./store";

const MAX_CATALOG_BYTES = 4 * 1024 * 1024;

export class CorruptHomeCatalogError extends Error {}
export class CatalogRepoIdentityMismatchError extends Error {}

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
    ...(pinned.value !== undefined && pinned.stamp ? { pinned: pinned.value, pinnedStamp: pinned.stamp } : {}),
    ...(archived.value !== undefined && archived.stamp ? { archived: archived.value, archivedStamp: archived.stamp } : {}),
    ...(category.value !== undefined && category.stamp ? { category: category.value, categoryStamp: category.stamp } : {}),
    ...(b.slug ?? a.slug ? { slug: b.slug ?? a.slug } : {}),
    ...(b.designId ?? a.designId ? { designId: b.designId ?? a.designId } : {}),
  };
}

function maxStampSeqInEntry(entry: HomeCatalogEntry | undefined): number {
  if (!entry) return 0;
  return Math.max(entry.pinnedStamp?.seq ?? 0, entry.archivedStamp?.seq ?? 0, entry.categoryStamp?.seq ?? 0);
}

function maxStampTsInEntry(entry: HomeCatalogEntry | undefined): number {
  if (!entry) return 0;
  return Math.max(entry.pinnedStamp?.ts ?? 0, entry.archivedStamp?.ts ?? 0, entry.categoryStamp?.ts ?? 0);
}

function maxStampSeqInScope(scope: RemoteCatalogFile): number {
  let maxSeq = 0;
  for (const entry of Object.values(scope.entries)) {
    const entryMax = maxStampSeqInEntry(entry);
    if (entryMax > maxSeq) maxSeq = entryMax;
  }
  return maxSeq;
}

/** Lists all `id:*` keys in `scope.entries` that claim `slug`. */
function idKeysClaimingSlug(scope: RemoteCatalogFile | undefined, slug: string): string[] {
  if (!scope) return [];
  const out: string[] = [];
  for (const [key, entry] of Object.entries(scope.entries)) {
    if (key.startsWith("id:") && entry.slug === slug) out.push(key);
  }
  return out;
}

/**
 * Unified identity resolver shared by reads AND writes (H6):
 * - Always prefers `id:<designId>` when a valid designId is known.
 * - Allows folding a legacy `slug:<slug>` entry into `id:<designId>` ONLY when no conflicting
 *   `id:*` entry or `migratedSlugs` mapping claims that slug (preventing Design B with the same
 *   slug from inheriting Design A's archived/pinned state!).
 * - Resolves legacy no-ID reads/writes to the unique migrated `id:*` key when unambiguous so
 *   normalized storage and return values always address the exact same canonical key.
 */
export function resolveCatalogIdentity(
  scope: RemoteCatalogFile | undefined,
  input: { designId?: string | null; slug: string },
): {
  targetKey: string;
  legacyKey: string;
  canAdoptLegacySlug: boolean;
} {
  const legacyKey = slugCatalogKey(input.slug);
  const validId = input.designId && designIdSchema.safeParse(input.designId).success ? input.designId : null;
  const claimers = idKeysClaimingSlug(scope, input.slug);
  const mapped = scope?.migratedSlugs?.[legacyKey];

  if (validId) {
    const idKey = `id:${validId}`;
    const mappedToOther = Boolean(mapped && mapped !== idKey);
    const otherClaimerExists = claimers.some((k) => k !== idKey);
    const canAdoptLegacySlug = !mappedToOther && !otherClaimerExists;
    return { targetKey: idKey, legacyKey, canAdoptLegacySlug };
  }

  // No designId supplied (legacy client or design without ID): follow migratedSlugs ONLY if unique & uncontested.
  if (mapped && mapped.startsWith("id:") && !claimers.some((k) => k !== mapped)) {
    return { targetKey: mapped, legacyKey, canAdoptLegacySlug: true };
  }
  return { targetKey: legacyKey, legacyKey, canAdoptLegacySlug: false };
}

/**
 * Field-level LWW merge of two portable `RemoteCatalogFile` scopes, honoring `migratedSlugs`
 * tombstones ONLY when slug-to-ID mapping is unambiguous so distinct-ID designs sharing a slug
 * NEVER contaminate each other (H6).
 */
export function mergeRemoteCatalogFiles(local: RemoteCatalogFile, remote: RemoteCatalogFile): RemoteCatalogFile {
  const migratedSlugs: Record<string, string> = {};
  const ambiguousSlugs = new Set<string>();

  // Combine explicit migration mappings; detect if local & remote disagree on which ID owns a slug.
  const allExplicitKeys = new Set([
    ...Object.keys(local.migratedSlugs ?? {}),
    ...Object.keys(remote.migratedSlugs ?? {}),
  ]);
  for (const slugKey of allExplicitKeys) {
    const localTarget = local.migratedSlugs?.[slugKey];
    const remoteTarget = remote.migratedSlugs?.[slugKey];
    if (localTarget && remoteTarget && localTarget !== remoteTarget) {
      ambiguousSlugs.add(slugKey);
      // Deterministically keep the lexicographically smaller target in migratedSlugs without auto-folding legacy slug entries.
      migratedSlugs[slugKey] = localTarget < remoteTarget ? localTarget : remoteTarget;
    } else if (localTarget ?? remoteTarget) {
      migratedSlugs[slugKey] = (localTarget ?? remoteTarget)!;
    }
  }

  // Count distinct `id:*` entries claiming each slug across both sides so implicit migration ONLY
  // happens when a single unambiguous ID owns that slug.
  const claimersBySlugKey = new Map<string, Set<string>>();
  for (const source of [local.entries, remote.entries]) {
    for (const [key, entry] of Object.entries(source)) {
      if (key.startsWith("id:") && entry.slug) {
        const legacyKey = slugCatalogKey(entry.slug);
        const set = claimersBySlugKey.get(legacyKey) ?? new Set<string>();
        set.add(key);
        claimersBySlugKey.set(legacyKey, set);
      }
    }
  }

  for (const [legacyKey, claimers] of claimersBySlugKey.entries()) {
    if (claimers.size > 1) {
      // Multiple distinct IDs share this slug -> never implicitly fold legacy slug entries into a different ID.
      if (!migratedSlugs[legacyKey]) ambiguousSlugs.add(legacyKey);
      continue;
    }
    const soleIdKey = [...claimers][0]!;
    if (!migratedSlugs[legacyKey] && !ambiguousSlugs.has(legacyKey)) {
      migratedSlugs[legacyKey] = soleIdKey;
    }
  }

  const resolveKey = (rawKey: string): string => {
    if (rawKey.startsWith("id:")) return rawKey;
    if (ambiguousSlugs.has(rawKey)) return rawKey;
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

/** Resolves effective Home presentation state for one design from a scope catalog (H6). */
export function resolveEffectiveCatalogState(
  scope: RemoteCatalogFile | undefined,
  input: { designId?: string | null; slug: string; hasLiving: boolean },
): EffectiveCatalogState {
  const { targetKey, legacyKey, canAdoptLegacySlug } = resolveCatalogIdentity(scope, input);
  const primary = scope?.entries[targetKey];
  const legacy = canAdoptLegacySlug && targetKey !== legacyKey ? scope?.entries[legacyKey] : undefined;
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

// ---- Cross-process locked local catalog I/O (H10) ----------------------------------------

async function withLocalCatalogLock<T>(
  paseoHome: string,
  task: (rootDir: string, assertHeld: () => Promise<void>) => Promise<T>,
): Promise<T> {
  const rootDir = await resolveCatalogRootDir(paseoHome);
  return withCrossProcessLock(path.join(rootDir, ".home-catalog.lock"), (assertHeld) => task(rootDir, assertHeld));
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
  repoNodeId?: string | null;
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
 * issuing strictly monotonic `(ts, seq, deviceId)` Lamport LWW stamps (H5) and unifying read/write
 * identity resolution (H6).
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

  return withLocalCatalogLock(paseoHome, async (rootDir, assertHeld) => {
    const file = path.join(rootDir, HOME_CATALOG_FILE);
    const current = (await readLocalCatalogStrict(rootDir)) ?? createInitialLocalCatalog();
    const existingNodeId = current.scopeRepoNodeIds?.[scopeKey];
    if (input.scopeType === "repo" && input.repoNodeId && existingNodeId && existingNodeId !== input.repoNodeId) {
      throw new CatalogRepoIdentityMismatchError(
        `Local catalog scope ${scopeKey} is bound to repo ID ${existingNodeId}, not ${input.repoNodeId}.`,
      );
    }

    const scope = current.scopes[scopeKey]
      ? mergeRemoteCatalogFiles(emptyRemoteCatalog(), current.scopes[scopeKey]!)
      : emptyRemoteCatalog();

    const { targetKey, legacyKey, canAdoptLegacySlug } = resolveCatalogIdentity(scope, {
      designId: input.designId,
      slug: input.slug,
    });

    let existing = scope.entries[targetKey];
    if (targetKey.startsWith("id:") && canAdoptLegacySlug && scope.entries[legacyKey]) {
      existing = mergeCatalogEntries(scope.entries[legacyKey], existing);
      delete scope.entries[legacyKey];
      scope.migratedSlugs[legacyKey] = targetKey;
    }

    // Strict Lamport monotonicity (H5): nextSeq exceeds every observed seq in catalog/entry AND
    // nextTs >= every observed ts in entry, guaranteeing the new stamp strictly beats every known stamp.
    const maxKnownTs = maxStampTsInEntry(existing);
    const maxKnownSeq = Math.max(current.seq, maxStampSeqInScope(scope), maxStampSeqInEntry(existing));
    const nextSeq = maxKnownSeq + 1;
    const stamp: LwwStamp = {
      ts: Math.max(now(), maxKnownTs),
      seq: nextSeq,
      deviceId: current.deviceId,
    };

    const resolvedDesignId = targetKey.startsWith("id:")
      ? targetKey.slice(3)
      : input.designId && designIdSchema.safeParse(input.designId).success
        ? input.designId
        : undefined;

    const updated: HomeCatalogEntry = {
      ...(existing ?? {}),
      slug: input.slug,
      ...(resolvedDesignId ? { designId: resolvedDesignId } : {}),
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

    scope.entries[targetKey] = updated;
    if (targetKey.startsWith("id:") && canAdoptLegacySlug) {
      scope.migratedSlugs[legacyKey] = targetKey;
    }

    const nextScope = mergeRemoteCatalogFiles(emptyRemoteCatalog(), scope);
    const nextScopeNodeIds =
      input.scopeType === "repo" && input.repoNodeId
        ? { ...(current.scopeRepoNodeIds ?? {}), [scopeKey]: input.repoNodeId }
        : current.scopeRepoNodeIds;

    const nextFile: LocalHomeCatalogFile = {
      version: 1,
      deviceId: current.deviceId,
      seq: nextSeq,
      scopes: {
        ...current.scopes,
        [scopeKey]: nextScope,
      },
      ...(nextScopeNodeIds ? { scopeRepoNodeIds: nextScopeNodeIds } : {}),
    };
    await assertHeld();
    await writeFileAtomic(file, `${JSON.stringify(nextFile, null, 2)}\n`);

    const finalEntry = nextScope.entries[targetKey];
    if (!finalEntry) {
      throw new Error(`Catalog entry ${targetKey} missing after normalized write.`);
    }
    return {
      scopeKey,
      entryKey: targetKey,
      entry: finalEntry,
      scope: nextScope,
    };
  });
}

/**
 * Atomically merges a remote repository's `catalog/home.json` into the local mirror under the
 * cross-process lock, absorbing observed logical sequence numbers (H5) and verifying immutable
 * repository identity parity (H1).
 */
export async function mergeRemoteScopeIntoLocalCatalog(input: {
  repositoryId: string;
  repoNodeId?: string | null;
  remoteCatalog: RemoteCatalogFile | null;
  paseoHome?: string;
}): Promise<{
  merged: RemoteCatalogFile;
  localChanged: boolean;
  remoteNeedsUpdate: boolean;
}> {
  const paseoHome = input.paseoHome ?? resolvePaseoHome();
  const scopeKey = catalogScopeKey("repo", input.repositoryId);

  return withLocalCatalogLock(paseoHome, async (rootDir, assertHeld) => {
    const file = path.join(rootDir, HOME_CATALOG_FILE);
    const existingFile = await readLocalCatalogStrict(rootDir);
    const current = existingFile ?? createInitialLocalCatalog();

    const boundNodeId = current.scopeRepoNodeIds?.[scopeKey];
    if (input.repoNodeId && boundNodeId && boundNodeId !== input.repoNodeId) {
      throw new CatalogRepoIdentityMismatchError(
        `Refusing to merge remote catalog for ${input.repositoryId}: bound repo ID ${boundNodeId} does not match ${input.repoNodeId}.`,
      );
    }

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

    const observedMaxSeq = maxStampSeqInScope(merged);
    const nextSeq = Math.max(current.seq, observedMaxSeq);
    const nodeBindingChanged = Boolean(input.repoNodeId && boundNodeId !== input.repoNodeId);
    const localChanged = mergedSerialized !== localSerialized;
    const shouldWriteLocal = localChanged || nextSeq > current.seq || nodeBindingChanged;
    const remoteNeedsUpdate =
      Object.keys(merged.entries).length > 0 &&
      (input.remoteCatalog === null || mergedSerialized !== remoteSerialized);

    if (shouldWriteLocal) {
      const nextScopeNodeIds = input.repoNodeId
        ? { ...(current.scopeRepoNodeIds ?? {}), [scopeKey]: input.repoNodeId }
        : current.scopeRepoNodeIds;
      const nextFile: LocalHomeCatalogFile = {
        version: 1,
        deviceId: current.deviceId,
        seq: nextSeq,
        scopes: {
          ...current.scopes,
          [scopeKey]: merged,
        },
        ...(nextScopeNodeIds ? { scopeRepoNodeIds: nextScopeNodeIds } : {}),
      };
      await assertHeld();
      await writeFileAtomic(file, `${JSON.stringify(nextFile, null, 2)}\n`);
    }

    return { merged, localChanged, remoteNeedsUpdate };
  });
}
