import { createHash, randomBytes } from "node:crypto";
import { cp, lstat, mkdir, readdir, readFile, realpath, rename, rm, rmdir, utimes, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  CANVAS_FILE,
  COMMENTS_FILE,
  type CommentsFile,
  commentsFileSchema,
  EMPTY_COMMENTS,
  type Manifest,
  MANIFEST_FILE,
  manifestSchema,
  README_FILE,
  slugSchema,
  TRASH_DIR,
} from "../shared/design";
import { TWEAKS_FILE, tweaksFileSchema } from "../shared/tweaks";
import { keepFolder } from "./history";
import { inlineHtml } from "./inline";
import { noteOwnWrite } from "./own-writes";
import {
  ALLOWED_SHARED_TOP_DIRS,
  assertSafeDesignDir,
  DISALLOWED_SHARED_FILENAMES,
  inspectInsideWithoutSymlinks,
  resolveInsideExisting,
  resolveInsideForCreate,
} from "./paths";
import * as store from "./store";

export { ALLOWED_SHARED_TOP_DIRS, DISALLOWED_SHARED_FILENAMES };
export const MAX_BUNDLE_FILES = 2000;
export const MAX_BUNDLE_BYTES = 20 * 1024 * 1024;
export const SHARED_PREFIX = ".shared/";
const MAX_SNAPSHOT_ATTEMPTS = 3;

export class SnapshotUnstableError extends Error {}
export class BundleValidationError extends Error {
  override name = "BundleValidationError";
}

/** Single canonical hash shared by snapshot capture (PR publish) and remote PNG cover verification. */
export function computeArtboardSnapshotHash(
  width: number,
  height: number | null | undefined,
  inlinedHtml: string,
): string {
  return createHash("sha256")
    .update(`${width}x${height ?? "auto"}\0${inlinedHtml}`)
    .digest("hex");
}
export class TargetDirectoryCollisionError extends Error {}
export class SharedDependencyConflictError extends Error {
  readonly paths: string[];
  constructor(paths: string[]) {
    super(`Shared dependencies differ locally and require explicit resolution: ${paths.join(", ")}`);
    this.paths = paths;
  }
}

export interface SnapshotArtboard {
  id: string;
  title: string;
  file: string;
  width: number;
  height: number | null;
  inlinedHtml: string | null;
  contentHash: string | null;
  error: string | null;
}

export interface DesignSnapshot {
  slug: string;
  designId: string | null;
  manifest: Manifest;
  comments: CommentsFile;
  /** Portable files keyed by path relative to `designs/<slug>/` (including `.shared/<relPath>` for shared deps). */
  files: ReadonlyMap<string, Buffer>;
  /** Canonical SHA-256 digest over all portable files; excludes volatile timestamps and local-only runtime state. */
  contentDigest: string;
  /** Pre-inlined artboards rendered from the exact same verified snapshot bytes. */
  artboards: SnapshotArtboard[];
  capturedAt: number;
}

export interface ParsedRemoteBundle {
  slug: string;
  designId: string | null;
  manifest: Manifest;
  comments: CommentsFile;
  files: ReadonlyMap<string, Buffer>;
  contentDigest: string;
}

function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function formatZodError(error: { issues: ReadonlyArray<{ path: PropertyKey[]; message: string }> }): string {
  return error.issues
    .map((issue) => (issue.path.length ? `${issue.path.map(String).join(".")}: ${issue.message}` : issue.message))
    .join("; ");
}

/** Validates a relative file path inside a portable design bundle, blocking traversal and control characters. */
export function splitSafeBundlePath(relPath: string): string[] | null {
  if (
    !relPath ||
    relPath.includes("\\") ||
    relPath.startsWith("/") ||
    /^[a-z]:/i.test(relPath) ||
    /[\x00-\x1f\x7f]/.test(relPath)
  ) {
    return null;
  }
  const segments = relPath.split("/");
  if (segments.some((seg) => seg === "" || seg === "." || seg === "..")) return null;
  if (segments[0] === CANVAS_FILE || segments[0] === README_FILE || segments[0] === TRASH_DIR) return null;
  if (relPath.endsWith(".tmp") || segments.at(-1) === ".DS_Store") return null;
  return segments;
}

/** Deterministic SHA-256 over canonical sorted portable file paths and contents. */
export function computeCanonicalDigest(files: ReadonlyMap<string, Buffer>): string {
  const keys = [...files.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const hash = createHash("sha256");
  for (const key of keys) {
    const fileHash = createHash("sha256").update(files.get(key)!).digest("hex");
    hash.update(key);
    hash.update("\0");
    hash.update(fileHash);
    hash.update("\n");
  }
  return hash.digest("hex");
}

interface CapturedFileRecord {
  absPath: string;
  bundlePath: string;
  size: number;
  mtimeMs: number;
  data: Buffer;
}

/** Replacing a design's folder keeps what only exists on this machine. */
async function carryLocalOnlyFiles(fromDir: string, toDir: string): Promise<void> {
  for (const entry of await readdir(fromDir, { withFileTypes: true })) {
    const [from, to] = [path.join(fromDir, entry.name), path.join(toDir, entry.name)];
    if (store.isLocalOnly(entry)) await cp(from, to, { recursive: true, force: false });
    else if (entry.isDirectory() && ((await lstat(to).catch(() => null))?.isDirectory() ?? true)) await carryLocalOnlyFiles(from, to);
  }
}

const digests = new Map<string, { version: string; digest: string }>();

/** The content digest of a design, computed again only when one of its files changed. */
export async function currentContentDigest(storageRoot: string, slug: string): Promise<string> {
  const key = path.join(storageRoot, slug);
  const version = await store.designVersion(storageRoot, slug, [...ALLOWED_SHARED_TOP_DIRS]);
  const known = digests.get(key);
  if (known?.version === version) return known.digest;
  const { contentDigest } = await captureDesignSnapshot(storageRoot, slug);
  digests.set(key, { version, digest: contentDigest });
  return contentDigest;
}

/** Every design file in a folder that was just moved aside, to compare with what was read before the move. */
export async function readMovedOutDesign(dir: string): Promise<Map<string, Buffer>> {
  const found: Array<{ absPath: string; bundlePath: string }> = [];
  await collectDesignFilesStrict(dir, dir, found);
  return new Map(await Promise.all(found.map(async (file) => [file.bundlePath, await readFile(file.absPath)] as const)));
}

/** Names a design file that differs between a snapshot and the folder moved aside, or null when nothing changed. */
export function firstChangedFile(snapshot: ReadonlyMap<string, Buffer>, moved: ReadonlyMap<string, Buffer>): string | null {
  const own = [...snapshot].filter(([file]) => !file.startsWith(".shared/"));
  for (const [file, bytes] of own) if (!moved.get(file)?.equals(bytes)) return file;
  for (const file of moved.keys()) if (!snapshot.has(file)) return file;
  return null;
}

async function collectDesignFilesStrict(
  designRoot: string,
  currentDir: string,
  out: Array<{ absPath: string; bundlePath: string }>,
): Promise<void> {
  const entries = await readdir(currentDir, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (store.isLocalOnly(entry)) continue;
    const full = path.join(currentDir, entry.name);
    const info = await lstat(full);
    if (info.isSymbolicLink()) {
      throw new BundleValidationError(`Refusing symlink inside design directory: ${path.relative(designRoot, full)}`);
    }
    if (info.isDirectory()) {
      await collectDesignFilesStrict(designRoot, full, out);
    } else if (info.isFile()) {
      if (out.length >= MAX_BUNDLE_FILES) {
        throw new BundleValidationError(`Design exceeds ${MAX_BUNDLE_FILES} file limit`);
      }
      const rel = path.relative(designRoot, full).split(path.sep).join("/");
      if (!splitSafeBundlePath(rel)) {
        throw new BundleValidationError(`Unsafe design file path: ${rel}`);
      }
      out.push({ absPath: full, bundlePath: rel });
    }
  }
}

async function readCheckedRecord(
  absPath: string,
  bundlePath: string,
  remainingBytes: number,
): Promise<CapturedFileRecord> {
  const info = await lstat(absPath);
  if (info.isSymbolicLink() || !info.isFile()) {
    throw new BundleValidationError(`Expected regular file for ${bundlePath}`);
  }
  if (info.size > remainingBytes) {
    throw new BundleValidationError(`Bundle exceeds ${MAX_BUNDLE_BYTES / 1024 / 1024} MB portable sync limit`);
  }
  const data = await readFile(absPath);
  if (data.length > remainingBytes) {
    throw new BundleValidationError(`Bundle exceeds ${MAX_BUNDLE_BYTES / 1024 / 1024} MB portable sync limit`);
  }
  return { absPath, bundlePath, size: info.size, mtimeMs: info.mtimeMs, data };
}

async function verifyUnchanged(records: readonly CapturedFileRecord[]): Promise<boolean> {
  for (const rec of records) {
    try {
      const info = await lstat(rec.absPath);
      if (info.isSymbolicLink() || !info.isFile()) return false;
      if (info.size !== rec.size || info.mtimeMs !== rec.mtimeMs) return false;
      const latest = await readFile(rec.absPath);
      if (!latest.equals(rec.data)) return false;
    } catch {
      return false;
    }
  }
  return true;
}

/**
 * Validates raw portable bundle files (read from a remote Git tree or candidate staging dir)
 * and computes their canonical digest. Refuses corrupt manifests/comments/tweaks, missing
 * declared artboard HTML files, and unsafe paths.
 */
export function parseRemoteDesignBundle(
  slug: string,
  rawFiles: ReadonlyMap<string, Buffer>,
  options?: { allowMissingArtboards?: boolean },
): ParsedRemoteBundle {
  const files = new Map<string, Buffer>();
  const seenSharedLower = new Set<string>();
  let totalBytes = 0;
  for (const [key, data] of rawFiles.entries()) {
    const segments = splitSafeBundlePath(key);
    if (!segments) throw new BundleValidationError(`Unsafe bundle path in ${slug}: ${key}`);
    if (segments[0] === ".shared") {
      if (segments.length < 3) {
        throw new BundleValidationError(`Invalid shared dependency path in ${slug}: ${key}`);
      }
      const inner = segments.slice(1);
      if (!ALLOWED_SHARED_TOP_DIRS.has(inner[0]!) || inner.some((seg) => seg.startsWith("."))) {
        throw new BundleValidationError(`Disallowed shared dependency path in ${slug}: ${key}`);
      }
      if (inner.some((seg) => DISALLOWED_SHARED_FILENAMES.has(seg.toLowerCase()))) {
        throw new BundleValidationError(
          `Disallowed shared dependency "${key}": shared assets may not create design manifests or control files.`,
        );
      }
      const lowerRel = inner.join("/").toLowerCase();
      if (seenSharedLower.has(lowerRel)) {
        throw new BundleValidationError(`Duplicate shared dependency path in ${slug}: ${key}`);
      }
      seenSharedLower.add(lowerRel);
    } else if (segments.some((seg) => seg.startsWith("."))) {
      throw new BundleValidationError(`Disallowed hidden path in ${slug}: ${key}`);
    }
    totalBytes += data.length;
    if (totalBytes > MAX_BUNDLE_BYTES) {
      throw new BundleValidationError(`Bundle ${slug} exceeds ${MAX_BUNDLE_BYTES / 1024 / 1024} MB limit`);
    }
    if (files.size >= MAX_BUNDLE_FILES) {
      throw new BundleValidationError(`Bundle ${slug} exceeds ${MAX_BUNDLE_FILES} file limit`);
    }
    files.set(key, data);
  }

  const manifestBytes = files.get(MANIFEST_FILE);
  if (!manifestBytes) {
    throw new BundleValidationError(`Bundle ${slug} is missing ${MANIFEST_FILE}`);
  }
  let manifestJson: unknown;
  try {
    manifestJson = JSON.parse(manifestBytes.toString("utf8"));
  } catch (error) {
    throw new BundleValidationError(`${slug}/${MANIFEST_FILE} contains invalid JSON: ${describe(error)}`);
  }
  const parsedManifest = manifestSchema.safeParse(manifestJson);
  if (!parsedManifest.success) {
    throw new BundleValidationError(`${slug}/${MANIFEST_FILE}: ${formatZodError(parsedManifest.error)}`);
  }

  if (!options?.allowMissingArtboards) {
    for (const board of parsedManifest.data.artboards) {
      if (!files.has(board.file)) {
        throw new BundleValidationError(`Bundle ${slug} is missing declared artboard file ${board.file}`);
      }
    }
  }

  let comments: CommentsFile = EMPTY_COMMENTS;
  const commentsBytes = files.get(COMMENTS_FILE);
  if (commentsBytes) {
    let commentsJson: unknown;
    try {
      commentsJson = JSON.parse(commentsBytes.toString("utf8"));
    } catch (error) {
      throw new BundleValidationError(`${slug}/${COMMENTS_FILE} contains invalid JSON: ${describe(error)}`);
    }
    const parsedComments = commentsFileSchema.safeParse(commentsJson);
    if (!parsedComments.success) {
      throw new BundleValidationError(`${slug}/${COMMENTS_FILE}: ${formatZodError(parsedComments.error)}`);
    }
    comments = parsedComments.data;
  }

  const tweaksBytes = files.get(TWEAKS_FILE);
  if (tweaksBytes) {
    let tweaksJson: unknown;
    try {
      tweaksJson = JSON.parse(tweaksBytes.toString("utf8"));
    } catch (error) {
      throw new BundleValidationError(`${slug}/${TWEAKS_FILE} contains invalid JSON: ${describe(error)}`);
    }
    const parsedTweaks = tweaksFileSchema.safeParse(tweaksJson);
    if (!parsedTweaks.success) {
      throw new BundleValidationError(`${slug}/${TWEAKS_FILE}: ${formatZodError(parsedTweaks.error)}`);
    }
  }

  return {
    slug,
    designId: parsedManifest.data.designId ?? null,
    manifest: parsedManifest.data,
    comments,
    files,
    contentDigest: computeCanonicalDigest(files),
  };
}

/**
 * Captures a verified, immutable in-memory snapshot of `<storageRoot>/<slug>` under the per-design
 * exclusive lock. Uses one shared read cache across both portable bundle files and `inlineHtml()`
 * so exported sources, rendered PNG inputs, and canonical digests are guaranteed identical.
 */
export async function captureDesignSnapshot(
  storageRoot: string,
  slug: string,
  options?: { maxAttempts?: number; now?: () => number },
): Promise<DesignSnapshot> {
  return store.withDesignLock(storageRoot, slug, async () => {
    const maxAttempts = options?.maxAttempts ?? MAX_SNAPSHOT_ATTEMPTS;
    const now = options?.now ?? Date.now;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      await store.waitForDesignIdle(storageRoot, slug);
      const realBase = await realpath(storageRoot);
      const dir = await assertSafeDesignDir(storageRoot, slug);

      const fileList: Array<{ absPath: string; bundlePath: string }> = [];
      await collectDesignFilesStrict(dir, dir, fileList);

      const records: CapturedFileRecord[] = [];
      const recordByRealAbs = new Map<string, CapturedFileRecord>();
      const seenBundlePaths = new Set<string>();
      let totalBytes = 0;

      for (const item of fileList) {
        const rec = await readCheckedRecord(item.absPath, item.bundlePath, MAX_BUNDLE_BYTES - totalBytes);
        totalBytes += rec.data.length;
        seenBundlePaths.add(rec.bundlePath);
        records.push(rec);
        recordByRealAbs.set(await realpath(item.absPath), rec);
      }

      const preliminaryMap = new Map<string, Buffer>(records.map((r) => [r.bundlePath, r.data]));
      const preliminary = parseRemoteDesignBundle(slug, preliminaryMap, { allowMissingArtboards: true });

      // Single-source reader shared with inlineHtml so inlined CSS/assets match uploaded snapshot bytes 1:1.
      const readLocalCached = async (absPath: string): Promise<Buffer> => {
        const info = await lstat(absPath);
        if (info.isSymbolicLink() || !info.isFile()) {
          throw new BundleValidationError(`Refusing non-regular or symlinked dependency: ${path.basename(absPath)}`);
        }
        const realAbs = await realpath(absPath);
        const existing = recordByRealAbs.get(realAbs);
        if (existing) return existing.data;

        const relFromBase = path.relative(realBase, realAbs);
        if (relFromBase.startsWith("..") || path.isAbsolute(relFromBase)) {
          throw new BundleValidationError(`Dependency escapes storage root: ${relFromBase}`);
        }
        const normalizedRel = relFromBase.split(path.sep).join("/");
        const relFromDesign = path.relative(dir, realAbs);
        const isOutsideDesign = relFromDesign.startsWith("..") || path.isAbsolute(relFromDesign);
        const bundlePath = isOutsideDesign ? `${SHARED_PREFIX}${normalizedRel}` : relFromDesign.split(path.sep).join("/");

        const rec = await readCheckedRecord(realAbs, bundlePath, MAX_BUNDLE_BYTES - totalBytes);
        totalBytes += rec.data.length;
        recordByRealAbs.set(realAbs, rec);
        if (!seenBundlePaths.has(bundlePath)) {
          if (records.length >= MAX_BUNDLE_FILES) {
            throw new BundleValidationError(`Design exceeds ${MAX_BUNDLE_FILES} file limit`);
          }
          seenBundlePaths.add(bundlePath);
          records.push(rec);
        }
        return rec.data;
      };

      const artboards: SnapshotArtboard[] = [];
      for (const board of preliminary.manifest.artboards) {
        const htmlBuf = preliminaryMap.get(board.file);
        if (!htmlBuf) {
          artboards.push({
            id: board.id,
            title: board.title,
            file: board.file,
            width: board.width,
            height: board.height ?? null,
            inlinedHtml: null,
            contentHash: null,
            error: `Missing ${board.file}`,
          });
          continue;
        }
        try {
          const htmlPath = await resolveInsideExisting(dir, dir, board.file);
          const inlined = await inlineHtml(htmlBuf.toString("utf8"), htmlPath, realBase, {
            readLocalFile: readLocalCached,
            rethrowError: (error) => error instanceof BundleValidationError,
          });
          artboards.push({
            id: board.id,
            title: board.title,
            file: board.file,
            width: board.width,
            height: board.height ?? null,
            inlinedHtml: inlined.html,
            contentHash: computeArtboardSnapshotHash(board.width, board.height, inlined.html),
            error: null,
          });
        } catch (error) {
          if (error instanceof BundleValidationError) throw error;
          artboards.push({
            id: board.id,
            title: board.title,
            file: board.file,
            width: board.width,
            height: board.height ?? null,
            inlinedHtml: null,
            contentHash: null,
            error: describe(error),
          });
        }
      }

      const postList: Array<{ absPath: string; bundlePath: string }> = [];
      await collectDesignFilesStrict(dir, dir, postList);
      const sameFileSet =
        postList.length === fileList.length &&
        postList.every((item, i) => item.bundlePath === fileList[i]!.bundlePath);

      if (sameFileSet && (await verifyUnchanged(records))) {
        const finalFiles = new Map<string, Buffer>(records.map((r) => [r.bundlePath, r.data]));
        const validated = parseRemoteDesignBundle(slug, finalFiles, { allowMissingArtboards: true });
        return {
          slug,
          designId: validated.designId,
          manifest: validated.manifest,
          comments: validated.comments,
          files: validated.files,
          contentDigest: validated.contentDigest,
          artboards,
          capturedAt: now(),
        };
      }

      if (attempt < maxAttempts) {
        await new Promise((resolve) => setTimeout(resolve, 40 * attempt));
      }
    }

    throw new SnapshotUnstableError(`Design "${slug}" changed continuously during snapshot capture; try again.`);
  });
}

/** Keeps a folder whose content was never recorded, as complete or incomplete as it was found. */
async function keepAsFound(storageRoot: string, slug: string, folder: string): Promise<void> {
  const files = await readMovedOutDesign(folder);
  const digest = createHash("sha256");
  for (const [name, data] of files) digest.update(`${name}\0${data.length}\0`).update(data);
  const times = await Promise.all([...files.keys()].map(async (name) => (await lstat(path.join(folder, name))).mtimeMs));
  await keepFolder(storageRoot, slug, folder, { editedAt: Math.max(0, ...times), digest: digest.digest("hex") });
}

const MOVED_ASIDE = /^\.sync-backup-(.+)-[a-f0-9]{8}$/;

/** Brings back designs that were moved aside when the plugin stopped in the middle of an install. */
export async function recoverInterruptedInstalls(storageRoot: string): Promise<void> {
  for (const name of await readdir(storageRoot).catch(() => [] as string[])) {
    const slug = MOVED_ASIDE.exec(name)?.[1];
    if (!slug || !slugSchema.safeParse(slug).success) continue;
    await store.withDesignLock(storageRoot, slug, async () => {
      const root = await realpath(storageRoot);
      const [aside, target] = [path.join(root, name), path.join(root, slug)];
      if (!(await lstat(aside).catch(() => null))?.isDirectory()) return;
      if (await lstat(target).catch(() => null)) {
        await keepAsFound(storageRoot, slug, aside);
        // Still there when the same content was already kept.
        await rm(aside, { recursive: true, force: true });
      } else {
        await rename(aside, target);
      }
    });
  }
}

export interface InstallBundleOptions {
  /** `"create-new"` refuses any pre-existing directory; `"replace-existing"` requires an existing design folder. */
  mode?: "create-new" | "replace-existing";
  /** When replacing an existing design, re-verifies its live digest inside the exclusive design lock before swap. */
  expectedExistingDigest?: string | null;
  /** Refuses content that belongs to another design. */
  expectedDesignId?: string | null;
  /** When true, overwrites differing shared dependencies instead of throwing SharedDependencyConflictError. */
  allowOverwriteShared?: boolean;
  /** Optional check invoked inside the exclusive design lock before writing any live shared dependencies. */
  beforeSharedWrites?: () => Promise<void>;
  /** Optional final precondition check invoked inside the exclusive design lock right before swapping live targetDir. */
  beforeSwap?: () => Promise<void>;
  /**
   * Optional compare-and-swap verifier run on the atomically moved-out `backupDir` AFTER swap
   * and BEFORE `afterSwap` / backup cleanup. Throwing rolls targetDir back to backupDir with zero loss.
   */
  verifyBackupBeforeCommit?: (backupDir: string) => Promise<void>;
  /** Keeps the replaced folder as an older version instead of deleting it. */
  keepReplaced?: { editedAt: number };
  /** When the installed content was last edited, so its files do not look newer than they are. */
  editedAt?: number;
  /** Optional post-swap commit step invoked before removing backupDir; throwing rolls targetDir back from backupDir. */
  afterSwap?: () => Promise<void>;
  meta?: store.CanvasMetaUpdate;
}

export interface InstallBundleResult {
  slug: string;
  manifest: Manifest;
  contentDigest: string;
  keptShared: string[];
}

/**
 * Atomically installs a validated portable bundle into `<storageRoot>/<slug>` under the per-design
 * exclusive lock. Verifies target identity/preconditions and shared dependency conflicts BEFORE
 * mutating disk, and rolls back both the design directory and any newly written shared files on error.
 */
export async function installBundleAtomically(
  storageRoot: string,
  slug: string,
  rawFiles: ReadonlyMap<string, Buffer>,
  options?: InstallBundleOptions | store.CanvasMetaUpdate,
): Promise<InstallBundleResult> {
  const opts: InstallBundleOptions =
    options &&
    ("mode" in options ||
      "expectedExistingDigest" in options ||
      "allowOverwriteShared" in options ||
      "beforeSharedWrites" in options ||
      "beforeSwap" in options ||
      "verifyBackupBeforeCommit" in options ||
      "afterSwap" in options ||
      "keepReplaced" in options ||
      "editedAt" in options ||
      "meta" in options)
      ? (options as InstallBundleOptions)
      : { meta: options as store.CanvasMetaUpdate | undefined };

  const validated = parseRemoteDesignBundle(slug, rawFiles);
  if (opts.expectedDesignId !== undefined && validated.designId !== opts.expectedDesignId) {
    throw new BundleValidationError(`This version belongs to a different design than "${slug}".`);
  }
  if (opts.mode !== "replace-existing") {
    await store.initCanvas(storageRoot, opts.meta);
  }

  return store.withDesignLock(storageRoot, slug, async () => {
    const realBase = await realpath(storageRoot);
    const targetDir = path.join(realBase, slug);
    const stagingDir = path.join(realBase, `.sync-stage-${slug}-${randomBytes(4).toString("hex")}`);
    const backupDir = path.join(realBase, `.sync-backup-${slug}-${randomBytes(4).toString("hex")}`);

    const wasLiveDir = path.join(realBase, `.sync-backup-${slug}-${randomBytes(4).toString("hex")}`);

    let hadExisting = false;
    let expected: DesignSnapshot | null = null;
    try {
      const existingInfo = await lstat(targetDir);
      if (existingInfo.isSymbolicLink()) {
        throw new BundleValidationError(`Refusing to overwrite symlinked design directory: ${targetDir}`);
      }
      hadExisting = true;
    } catch (error) {
      if (!isMissing(error)) throw error;
    }

    if (opts.mode === "replace-existing" && !hadExisting) {
      throw new SnapshotUnstableError(`Design "${slug}" was removed before the new version could replace it.`);
    }
    if (opts.mode === "create-new" && hadExisting) {
      throw new TargetDirectoryCollisionError(
        `Cannot install new design "${slug}": a local directory "${slug}/" already exists.`,
      );
    }

    if (hadExisting) {
      // Never blindly overwrite a non-design directory (e.g. a local `systems/` folder without design.json).
      const existingManifest = await lstat(path.join(targetDir, MANIFEST_FILE)).catch(() => null);
      if (!existingManifest || !existingManifest.isFile()) {
        throw new TargetDirectoryCollisionError(
          `Refusing to overwrite local directory "${slug}/" because it is not a Design Canvas folder.`,
        );
      }
      if (opts.expectedExistingDigest) {
        const liveSnap = await captureDesignSnapshot(storageRoot, slug);
        if (liveSnap.contentDigest !== opts.expectedExistingDigest) {
          throw new SnapshotUnstableError(
            `Design "${slug}" changed locally before installation completed; preserving local copy.`,
          );
        }
        expected = liveSnap;
      }
    }

    const sharedEntries: Array<{ segments: string[]; relName: string; data: Buffer }> = [];
    const ownEntries: Array<{ segments: string[]; data: Buffer }> = [];
    for (const [bundlePath, data] of validated.files.entries()) {
      const segments = splitSafeBundlePath(bundlePath)!;
      if (segments[0] === ".shared") {
        const inner = segments.slice(1);
        sharedEntries.push({ segments: inner, relName: inner.join("/"), data });
      } else {
        ownEntries.push({ segments, data });
      }
    }

    // Check ALL shared dependencies BEFORE mutating any file on disk (H8).
    const conflictingShared: string[] = [];
    const sharedToCreate: Array<{ segments: string[]; relName: string; data: Buffer }> = [];
    const sharedToOverwrite: Array<{ segments: string[]; dest: string; backupPath: string; data: Buffer }> = [];
    const seenNormalizedSharedDest = new Set<string>();

    for (const shared of sharedEntries) {
      if (
        shared.segments.length < 2 ||
        !ALLOWED_SHARED_TOP_DIRS.has(shared.segments[0]!) ||
        shared.segments.some((seg) => seg.startsWith(".") || DISALLOWED_SHARED_FILENAMES.has(seg.toLowerCase()))
      ) {
        throw new BundleValidationError(`Refusing disallowed shared dependency "${shared.relName}".`);
      }
      // Verify every path segment strictly inside storageRoot with zero intermediate symlink traversal.
      const inspected = await inspectInsideWithoutSymlinks(realBase, shared.segments);
      // Never write into a sibling folder that is itself a design folder.
      const topDir = path.resolve(realBase, shared.segments[0]!);
      const siblingManifest = await lstat(path.join(topDir, MANIFEST_FILE)).catch(() => null);
      if (siblingManifest) {
        throw new BundleValidationError(
          `Refusing shared dependency "${shared.relName}": top directory "${shared.segments[0]}" contains ${MANIFEST_FILE}.`,
        );
      }
      const dest = inspected.filePath;
      const relFromTop = path.relative(topDir, dest);
      if (!relFromTop || relFromTop.startsWith("..") || path.isAbsolute(relFromTop)) {
        throw new BundleValidationError(`Shared dependency escapes allowed top directory: "${shared.relName}".`);
      }
      const lowerDest = dest.toLowerCase();
      if (seenNormalizedSharedDest.has(lowerDest)) {
        throw new BundleValidationError(`Duplicate normalized shared dependency path: "${shared.relName}".`);
      }
      seenNormalizedSharedDest.add(lowerDest);
      if (!inspected.exists) {
        sharedToCreate.push(shared);
      } else if (inspected.isSymbolicLink || !inspected.isFile) {
        conflictingShared.push(shared.relName);
      } else {
        const existingBytes = await readFile(dest);
        if (!existingBytes.equals(shared.data)) {
          if (opts.allowOverwriteShared) {
            sharedToOverwrite.push({
              segments: shared.segments,
              dest,
              backupPath: `${dest}.sync-bak-${randomBytes(4).toString("hex")}`,
              data: shared.data,
            });
          } else {
            conflictingShared.push(shared.relName);
          }
        }
      }
    }

    if (conflictingShared.length > 0) {
      throw new SharedDependencyConflictError(conflictingShared);
    }

    const createdSharedFiles: string[] = [];
    const createdSharedDirs: string[] = [];
    const backedUpShared: Array<{ dest: string; backupPath: string }> = [];

    try {
      await mkdir(stagingDir, { recursive: true });
      for (const file of ownEntries) {
        const { filePath } = await resolveInsideForCreate(stagingDir, file.segments.slice(0, -1), file.segments.at(-1)!);
        await writeFile(filePath, file.data, { flag: "wx" });
        if (opts.editedAt) await utimes(filePath, opts.editedAt / 1000, opts.editedAt / 1000);
      }

      // Run beforeSharedWrites BEFORE writing any live shared files or mutating canvas.json so snapshot checks never see our own shared writes.
      if (opts.beforeSharedWrites) {
        await opts.beforeSharedWrites();
      }

      for (const shared of sharedToCreate) {
        const { filePath, createdDirs } = await resolveInsideForCreate(
          realBase,
          shared.segments.slice(0, -1),
          shared.segments.at(-1)!,
        );
        for (const createdDir of createdDirs) {
          if (!createdSharedDirs.includes(createdDir)) createdSharedDirs.push(createdDir);
        }
        await writeFile(filePath, shared.data, { flag: "wx" });
        createdSharedFiles.push(filePath);
      }

      for (const item of sharedToOverwrite) {
        const rechecked = await inspectInsideWithoutSymlinks(realBase, item.segments);
        if (!rechecked.exists || rechecked.isSymbolicLink || !rechecked.isFile || rechecked.filePath !== item.dest) {
          throw new BundleValidationError(`Refusing unsafe concurrent shared overwrite at "${item.segments.join("/")}".`);
        }
        await rename(item.dest, item.backupPath);
        backedUpShared.push({ dest: item.dest, backupPath: item.backupPath });
        await writeFile(item.dest, item.data, { flag: "wx" });
      }

      // Final identity check right before canvas metadata init & live directory swap (if rejected, outer catch rolls back any shared writes cleanly).
      if (opts.beforeSwap) {
        await opts.beforeSwap();
      }
      if (opts.mode === "replace-existing") {
        await store.initCanvas(storageRoot, opts.meta);
      }

      noteOwnWrite(targetDir);
      if (hadExisting) {
        await rename(targetDir, backupDir);
      }
      let swapped = false;
      try {
        await rename(stagingDir, targetDir);
        swapped = true;
        if (hadExisting) {
          await opts.verifyBackupBeforeCommit?.(backupDir);
          // An agent writes files directly, so the folder that was moved aside may be newer than the one checked above.
          if (expected && firstChangedFile(expected.files, await readMovedOutDesign(backupDir))) {
            throw new SnapshotUnstableError(`Design "${slug}" changed while a newer version was being installed.`);
          }
          await carryLocalOnlyFiles(backupDir, targetDir);
        }
        if (opts.afterSwap) {
          await opts.afterSwap();
        }
        if (hadExisting && opts.keepReplaced && !expected) {
          await keepAsFound(storageRoot, slug, backupDir);
        } else if (hadExisting && opts.keepReplaced && expected) {
          await keepFolder(storageRoot, slug, backupDir, {
            editedAt: opts.keepReplaced.editedAt,
            digest: expected.contentDigest,
            files: expected.files,
          });
        }
      } catch (swapError) {
        if (swapped) {
          await rename(targetDir, wasLiveDir).catch(() => {});
        }
        if (hadExisting) {
          await rename(backupDir, targetDir).catch(() => {});
        }
        // The new folder was live for a moment, so an agent may have saved into it.
        const live = await readMovedOutDesign(wasLiveDir).catch(() => null);
        if (live && !firstChangedFile(validated.files, live)) await rm(wasLiveDir, { recursive: true, force: true });
        else if (live) await keepAsFound(storageRoot, slug, wasLiveDir).catch(() => {});
        throw swapError;
      }

      // Clean up backups only after the swap succeeded cleanly.
      if (hadExisting) {
        await rm(backupDir, { recursive: true, force: true }).catch(() => {});
      }
      for (const bak of backedUpShared) {
        await rm(bak.backupPath, { force: true }).catch(() => {});
      }

      return {
        slug,
        manifest: validated.manifest,
        contentDigest: validated.contentDigest,
        keptShared: [],
      };
    } catch (error) {
      await rm(stagingDir, { recursive: true, force: true }).catch(() => {});
      for (const created of createdSharedFiles) {
        await rm(created, { force: true }).catch(() => {});
      }
      for (const createdDir of [...createdSharedDirs].reverse()) {
        await rmdir(createdDir).catch(() => {});
      }
      for (const bak of backedUpShared) {
        await rm(bak.dest, { force: true }).catch(() => {});
        await rename(bak.backupPath, bak.dest).catch(() => {});
      }
      throw error;
    }
  });
}
