import { randomBytes } from "node:crypto";
import { lstat, mkdir, readdir, readFile, realpath, rename, rm } from "node:fs/promises";
import path from "node:path";
import {
  catalogScopeKeySchema,
  type DesignCategory,
  designIdSchema,
  EXTERNAL_DESIGN_DIR,
  formatCatalogScopeKey,
  HOME_CATALOG_FILE,
  type HomeCatalogEntry,
  type LocalHomeCatalogFile,
  localHomeCatalogFileSchema,
  type LwwStamp,
  MAX_CATALOG_SEQ,
  MAX_CATALOG_TS,
  type RemoteCatalogFile,
  remoteCatalogFileSchema,
  slugCatalogKey,
  slugSchema,
} from "../shared/design";
import { withCrossProcessLock } from "./fs-lock";
import { PathError, resolvePaseoHome } from "./paths";
import { writeFileAtomic } from "./store";

const MAX_CATALOG_BYTES = 4 * 1024 * 1024;
const MAX_QUARANTINED_CATALOG_FILES = 5;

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
  return formatCatalogScopeKey(scopeType, scopeId);
}

function assertValidCatalogScopeKey(scopeType: "repo" | "local", scopeId: string): string {
  const scopeKey = catalogScopeKey(scopeType, scopeId);
  const checked = catalogScopeKeySchema.safeParse(scopeKey);
  if (!checked.success) {
    throw new Error(
      `Invalid catalog scope key "${scopeKey}": ${checked.error.issues.map((i) => i.message).join("; ")}`,
    );
  }
  return checked.data;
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

interface SlugOwnershipAnalysis {
  /** All `id:*` keys in `entries` claiming `slug:<slug>`. */
  entryClaimers: Map<string, Set<string>>;
  /** All explicit `migratedSlugs["slug:<slug>"] -> id:*` targets. */
  explicitTargets: Map<string, Set<string>>;
}

function analyzeSlugOwnership(scopes: ReadonlyArray<RemoteCatalogFile | undefined>): SlugOwnershipAnalysis {
  const entryClaimers = new Map<string, Set<string>>();
  const explicitTargets = new Map<string, Set<string>>();

  for (const scope of scopes) {
    if (!scope) continue;
    for (const [key, entry] of Object.entries(scope.entries)) {
      if (key.startsWith("id:") && entry.slug) {
        const legacyKey = slugCatalogKey(entry.slug);
        const set = entryClaimers.get(legacyKey) ?? new Set<string>();
        set.add(key);
        entryClaimers.set(legacyKey, set);
      }
    }
    for (const [slugKey, targetIdKey] of Object.entries(scope.migratedSlugs ?? {})) {
      if (slugKey.startsWith("slug:") && targetIdKey.startsWith("id:")) {
        const set = explicitTargets.get(slugKey) ?? new Set<string>();
        set.add(targetIdKey);
        explicitTargets.set(slugKey, set);
      }
    }
  }
  return { entryClaimers, explicitTargets };
}

function allSlugClaimers(analysis: SlugOwnershipAnalysis, legacyKey: string): Set<string> {
  const combined = new Set<string>();
  for (const k of analysis.entryClaimers.get(legacyKey) ?? []) combined.add(k);
  for (const k of analysis.explicitTargets.get(legacyKey) ?? []) combined.add(k);
  return combined;
}

/**
 * Single strict legacy-slug resolver shared across reads, writes, and merges:
 * folds `slug:<slug>` into `id:<designId>` ONLY when an explicit migration mapping exists
 * and strictly one `id:*` key claims that slug across both `entries` and `migratedSlugs`.
 */
function resolveUnambiguousLegacyTarget(analysis: SlugOwnershipAnalysis, legacyKey: string): string | null {
  const explicit = analysis.explicitTargets.get(legacyKey);
  if (!explicit || explicit.size !== 1) return null;
  const all = allSlugClaimers(analysis, legacyKey);
  if (all.size !== 1) return null;
  return [...explicit][0]!;
}

/**
 * Unified identity resolver shared by reads, writes, AND merges:
 * - Always prefers `id:<designId>` when a valid designId is known.
 * - Allows adopting a legacy `slug:<slug>` entry into `id:<designId>` ONLY when no other `id:*`
 *   entry or explicit `migratedSlugs` target claims that slug.
 * - Resolves legacy no-ID reads/writes to an `id:*` key ONLY through `resolveUnambiguousLegacyTarget`.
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
  const analysis = analyzeSlugOwnership(scope ? [scope] : []);

  if (validId) {
    const idKey = `id:${validId}`;
    const claimers = allSlugClaimers(analysis, legacyKey);
    const otherClaimerExists = [...claimers].some((k) => k !== idKey);
    return { targetKey: idKey, legacyKey, canAdoptLegacySlug: !otherClaimerExists };
  }

  const mapped = resolveUnambiguousLegacyTarget(analysis, legacyKey);
  if (mapped) {
    return { targetKey: mapped, legacyKey, canAdoptLegacySlug: true };
  }
  return { targetKey: legacyKey, legacyKey, canAdoptLegacySlug: false };
}

/**
 * Field-level LWW merge of two portable `RemoteCatalogFile` scopes using the exact same strict
 * legacy-slug ownership resolver as reads/writes so distinct-ID designs sharing a slug NEVER
 * absorb legacy `slug:<slug>` entries even when a stale `migratedSlugs` entry exists.
 */
export function mergeRemoteCatalogFiles(local: RemoteCatalogFile, remote: RemoteCatalogFile): RemoteCatalogFile {
  const analysis = analyzeSlugOwnership([local, remote]);
  const migratedSlugs: Record<string, string> = {};

  const allSlugKeys = new Set<string>([
    ...analysis.entryClaimers.keys(),
    ...analysis.explicitTargets.keys(),
  ]);
  for (const legacyKey of allSlugKeys) {
    const unambiguous = resolveUnambiguousLegacyTarget(analysis, legacyKey);
    if (unambiguous) {
      migratedSlugs[legacyKey] = unambiguous;
      continue;
    }
    const eClaimers = analysis.entryClaimers.get(legacyKey);
    const xTargets = analysis.explicitTargets.get(legacyKey);
    // Drop stale migratedSlugs once >=2 `id:*` entries already witness ambiguity; if only 1 entry
    // claimer exists while an explicit mapping names a different ID, retain one deterministic
    // conflicting explicit target so ambiguity persists across reloads without folding.
    if (eClaimers && eClaimers.size === 1 && xTargets && xTargets.size > 0) {
      const conflicting = [...xTargets].filter((k) => !eClaimers.has(k)).sort();
      if (conflicting.length > 0) {
        migratedSlugs[legacyKey] = conflicting[0]!;
      }
    }
  }

  const resolveKey = (rawKey: string): string => {
    if (rawKey.startsWith("id:")) return rawKey;
    return resolveUnambiguousLegacyTarget(analysis, rawKey) ?? rawKey;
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
  const checked = remoteCatalogFileSchema.safeParse(normalized);
  if (!checked.success) {
    throw new CorruptHomeCatalogError(
      `Remote catalog violates schema: ${checked.error.issues.map((i) => i.message).join("; ")}`,
    );
  }
  const serialized = `${JSON.stringify(checked.data, null, 2)}\n`;
  if (Buffer.byteLength(serialized, "utf8") > MAX_CATALOG_BYTES) {
    throw new CorruptHomeCatalogError(`Serialized remote catalog exceeds ${MAX_CATALOG_BYTES} byte limit`);
  }
  return serialized;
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
  // Check pretty-printed byte length so a compact remote JSON cannot expand past MAX_CATALOG_BYTES on disk.
  const normalized = mergeRemoteCatalogFiles(emptyRemoteCatalog(), checked.data);
  const serialized = `${JSON.stringify(normalized, null, 2)}\n`;
  if (Buffer.byteLength(serialized, "utf8") > MAX_CATALOG_BYTES) {
    throw new CorruptHomeCatalogError(
      `${sourceLabel} exceeds ${MAX_CATALOG_BYTES} byte limit after serialization`,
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
    if (Buffer.byteLength(text, "utf8") > MAX_CATALOG_BYTES) {
      throw new CorruptHomeCatalogError(`${file} exceeds ${MAX_CATALOG_BYTES} byte limit`);
    }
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

function serializeLocalCatalogChecked(nextFile: LocalHomeCatalogFile, label: string): string {
  const checked = localHomeCatalogFileSchema.safeParse(nextFile);
  if (!checked.success) {
    throw new CorruptHomeCatalogError(
      `${label} violates schema before write: ${checked.error.issues.map((i) => i.message).join("; ")}`,
    );
  }
  const serialized = `${JSON.stringify(checked.data, null, 2)}\n`;
  if (Buffer.byteLength(serialized, "utf8") > MAX_CATALOG_BYTES) {
    throw new CorruptHomeCatalogError(`${label} exceeds ${MAX_CATALOG_BYTES} byte limit after serialization`);
  }
  return serialized;
}

async function pruneOldQuarantinedCatalogs(rootDir: string): Promise<void> {
  try {
    const entries = await readdir(rootDir);
    const backups = entries
      .filter((name) => name.startsWith("home-catalog.corrupt-") && name.endsWith(".json"))
      .sort();
    if (backups.length <= MAX_QUARANTINED_CATALOG_FILES) return;
    for (const stale of backups.slice(0, backups.length - MAX_QUARANTINED_CATALOG_FILES)) {
      await rm(path.join(rootDir, stale), { force: true }).catch(() => {});
    }
  } catch {
    // Best-effort retention cleanup only.
  }
}

async function readOrQuarantineLocalCatalogLocked(
  rootDir: string,
  assertHeld: () => Promise<void>,
  now: () => number,
): Promise<{ catalog: LocalHomeCatalogFile; quarantinedPath: string | null }> {
  try {
    const existing = await readLocalCatalogStrict(rootDir);
    return { catalog: existing ?? createInitialLocalCatalog(), quarantinedPath: null };
  } catch (error) {
    if (!(error instanceof CorruptHomeCatalogError)) throw error;
    const file = path.join(rootDir, HOME_CATALOG_FILE);
    await assertHeld();
    let info;
    try {
      info = await lstat(file);
    } catch (statErr) {
      if (isMissing(statErr)) {
        return { catalog: createInitialLocalCatalog(), quarantinedPath: null };
      }
      throw statErr;
    }
    if (info.isSymbolicLink() || !info.isFile()) {
      throw new PathError(`Refusing non-regular or symlinked ${HOME_CATALOG_FILE}`);
    }
    const stamp = new Date(now()).toISOString().replace(/\.\d+Z$/, "Z").replace(/[:]/g, "-");
    const backupName = `home-catalog.corrupt-${stamp}-${randomBytes(4).toString("hex")}.json`;
    const backupPath = path.join(rootDir, backupName);
    await rename(file, backupPath);
    await pruneOldQuarantinedCatalogs(rootDir);
    console.warn(`[design-canvas] Quarantined corrupt ${HOME_CATALOG_FILE} to ${backupName}: ${describe(error)}`);
    return { catalog: createInitialLocalCatalog(), quarantinedPath: backupPath };
  }
}

/** Reads the current local home catalog snapshot, quarantining and recovering if the file is corrupt. */
export async function readLocalHomeCatalog(
  paseoHome = resolvePaseoHome(),
  now: () => number = Date.now,
): Promise<LocalHomeCatalogFile> {
  const rootDir = await resolveCatalogRootDir(paseoHome);
  try {
    const existing = await readLocalCatalogStrict(rootDir);
    return existing ?? createInitialLocalCatalog();
  } catch (error) {
    if (!(error instanceof CorruptHomeCatalogError)) throw error;
    return withLocalCatalogLock(paseoHome, async (lockedRootDir, assertHeld) => {
      const { catalog } = await readOrQuarantineLocalCatalogLocked(lockedRootDir, assertHeld, now);
      return catalog;
    });
  }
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
 * issuing strictly monotonic `(ts, seq, deviceId)` Lamport LWW stamps, validating all schema and
 * byte-size invariants BEFORE atomic write, and quarantining corrupt local catalog files cleanly.
 */
export async function mutateLocalHomeCatalog(input: CatalogMutationInput): Promise<{
  scopeKey: string;
  entryKey: string;
  entry: HomeCatalogEntry;
  scope: RemoteCatalogFile;
}> {
  const paseoHome = input.paseoHome ?? resolvePaseoHome();
  const now = input.now ?? Date.now;
  const scopeKey = assertValidCatalogScopeKey(input.scopeType, input.scopeId);
  const slugCheck = slugSchema.safeParse(input.slug);
  if (!slugCheck.success) {
    throw new Error(`Invalid catalog slug "${input.slug}": ${slugCheck.error.issues.map((i) => i.message).join("; ")}`);
  }

  return withLocalCatalogLock(paseoHome, async (rootDir, assertHeld) => {
    const file = path.join(rootDir, HOME_CATALOG_FILE);
    const { catalog: current } = await readOrQuarantineLocalCatalogLocked(rootDir, assertHeld, now);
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

    // Strict Lamport monotonicity capped at MAX_CATALOG_SEQ: once seq reaches the safe ceiling,
    // advance ts by +1 instead of overflowing MAX_SAFE_INTEGER.
    const maxKnownTs = maxStampTsInEntry(existing);
    const maxKnownSeq = Math.max(current.seq, maxStampSeqInScope(scope), maxStampSeqInEntry(existing));
    let nextSeq: number;
    let nextTs: number;
    if (maxKnownSeq < MAX_CATALOG_SEQ) {
      nextSeq = maxKnownSeq + 1;
      nextTs = Math.max(now(), maxKnownTs);
    } else {
      nextSeq = MAX_CATALOG_SEQ;
      nextTs = Math.max(now(), maxKnownTs + 1);
    }
    if (!Number.isSafeInteger(nextTs) || nextTs > MAX_CATALOG_TS) {
      throw new CorruptHomeCatalogError("Catalog timestamp reached maximum safe integer ceiling.");
    }
    const stamp: LwwStamp = {
      ts: nextTs,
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
    const finalEntry = nextScope.entries[targetKey];
    if (!finalEntry) {
      throw new Error(`Catalog entry ${targetKey} missing after normalization; refusing to write.`);
    }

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
    const serialized = serializeLocalCatalogChecked(nextFile, HOME_CATALOG_FILE);
    await assertHeld();
    await writeFileAtomic(file, serialized);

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
 * cross-process lock, verifying schema, serialized byte limits, and immutable repository identity
 * BEFORE atomic write, and quarantining corrupt local catalog files cleanly.
 */
export async function mergeRemoteScopeIntoLocalCatalog(input: {
  repositoryId: string;
  repoNodeId?: string | null;
  remoteCatalog: RemoteCatalogFile | null;
  paseoHome?: string;
  now?: () => number;
}): Promise<{
  merged: RemoteCatalogFile;
  localChanged: boolean;
  remoteNeedsUpdate: boolean;
}> {
  const paseoHome = input.paseoHome ?? resolvePaseoHome();
  const now = input.now ?? Date.now;
  const scopeKey = assertValidCatalogScopeKey("repo", input.repositoryId);
  if (input.remoteCatalog !== null) {
    const checkedRemote = remoteCatalogFileSchema.safeParse(input.remoteCatalog);
    if (!checkedRemote.success) {
      throw new CorruptHomeCatalogError(
        `Remote catalog for ${input.repositoryId} violates schema: ${checkedRemote.error.issues.map((i) => i.message).join("; ")}`,
      );
    }
  }

  return withLocalCatalogLock(paseoHome, async (rootDir, assertHeld) => {
    const file = path.join(rootDir, HOME_CATALOG_FILE);
    const { catalog: current } = await readOrQuarantineLocalCatalogLocked(rootDir, assertHeld, now);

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
      const serialized = serializeLocalCatalogChecked(nextFile, HOME_CATALOG_FILE);
      await assertHeld();
      await writeFileAtomic(file, serialized);
    }

    return { merged, localChanged, remoteNeedsUpdate };
  });
}
