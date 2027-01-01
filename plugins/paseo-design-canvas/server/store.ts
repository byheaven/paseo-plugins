import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { Dirent } from "node:fs";
import { lstat, mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  type AgentRecord,
  type AgentRecordObject,
  type Anchor,
  type Artboard,
  CANVAS_FILE,
  type CanvasFile,
  canvasFileSchema,
  type Comment,
  COMMENTS_FILE,
  type CommentsFile,
  commentsFileSchema,
  commentsVersion,
  type CommentStatus,
  EMPTY_COMMENTS,
  hasLivingTracking,
  HISTORY_DIR,
  isOpen,
  type LivingAuthRecord,
  type LivingDesign,
  type LivingScopes,
  type Manifest,
  type RenderError,
  MANIFEST_FILE,
  manifestSchema,
  manifestVersion,
  type MoveStyle,
  normalizeAgentRecord,
  README_FILE,
  slugSchema,
  type TextTarget,
  TRASH_DIR,
  type WorkspaceUse,
} from "../shared/design";
import type { ArtboardView, DesignSummary, DesignView } from "../shared/rpc";
import {
  prune,
  renderTweaksCss,
  type Tweak,
  TWEAKS_CSS,
  TWEAKS_FILE,
  tweaksFileSchema,
  type TweakValues,
  usesVariable,
} from "../shared/tweaks";
import { clipTotals, hasVideo, isVideoDesign } from "../shared/video";
import { saveDesignAsset } from "./assets";
import { type CoverPage, coverPage, getCachedCover } from "./cover-cache";
import { DESIGN_GUIDE } from "./guide";
import {
  findByDcId,
  insertImageElement,
  removeImageElementByDcId,
  replaceText,
  setInlineStyle,
  setTagAttribute,
} from "./html-patch";
import { inlineHtml } from "./inline";
import { noteOwnWrite } from "./own-writes";
import {
  ALLOWED_SHARED_TOP_DIRS,
  assertSafeDesignDir,
  designDir,
  DISALLOWED_SHARED_FILENAMES,
  externalStorageKey,
  inspectInsideWithoutSymlinks,
  normalizeWorkspacePath,
  projectRootOf,
  resolveInsideExisting,
  resolveInsideForCreate,
} from "./paths";
import { renderArtboardToPng, renderDesignPngZip } from "./png-export";
import { clipPaths, COVER_POSTERS, videoCover } from "./video";
import { readZip, writeZip, type ZipEntry } from "./zip";

/** A design folder holds a few dozen files; this bounds a runaway one. */
const MAX_VERSIONED_FILES = 2000;

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

function formatZodError(error: { issues: ReadonlyArray<{ path: PropertyKey[]; message: string }> }): string {
  return error.issues
    .map((issue) => (issue.path.length ? `${issue.path.map(String).join(".")}: ${issue.message}` : issue.message))
    .join("; ");
}

/** Thrown when an orphaned external canvas is opened read-only and a write is attempted. */

/** Thrown when the page changed on disk since the canvas read it, e.g. because the agent edited it. */
export class ConflictError extends Error {}

/** Thrown when canvas.json is unreadable or corrupt, refusing silent overwrite. */
export class CorruptCanvasFileError extends Error {}

/** Writes through a temporary file, so a reader never sees half a file. */
export async function writeFileAtomic(file: string, text: string): Promise<void> {
  const temporary = `${file}.${process.pid}-${randomBytes(4).toString("hex")}.tmp`;
  await writeFile(temporary, text, "utf8");
  noteOwnWrite(file);
  await rename(temporary, file);
}

const membershipListeners = new Set<(workspaceId?: string) => void>();

export function onCanvasMembershipChange(listener: (workspaceId?: string) => void): () => void {
  membershipListeners.add(listener);
  return () => membershipListeners.delete(listener);
}

export function invalidateCanvasMembership(workspaceId?: string): void {
  for (const listener of membershipListeners) listener(workspaceId);
}

async function writeCanvasMarker(file: string, previous: CanvasFile | null, next: CanvasFile): Promise<void> {
  await writeFileAtomic(file, `${JSON.stringify(next, null, 2)}\n`);
  const oldIds = Object.keys(previous?.workspaces ?? {});
  if (!previous || previous.scope !== next.scope || previous.workspaceId !== next.workspaceId ||
      previous.workspaceRoot !== next.workspaceRoot || previous.projectRootPath !== next.projectRootPath ||
      oldIds.length !== Object.keys(next.workspaces ?? {}).length || oldIds.some((id) => !next.workspaces?.[id])) {
    invalidateCanvasMembership();
  }
}

const locks = new Map<string, Promise<unknown>>();
const heldDesignLocks = new AsyncLocalStorage<Set<string>>();

/** Generates a stable portable design ID stored in design.json. */
export function generateDesignId(): string {
  return `d-${randomBytes(6).toString("hex")}`;
}

/** Runs `task` after every earlier task on the same key. */
function serialize<T>(key: string, task: () => Promise<T>): Promise<T> {
  const previous = locks.get(key) ?? Promise.resolve();
  const next = previous.then(task, task);
  locks.set(key, next);
  const release = () => {
    if (locks.get(key) === next) locks.delete(key);
  };
  next.then(release, release);
  return next;
}

/**
 * Acquires a per-design exclusive lock (re-entrant within the same async call stack) shared by
 * comment edits, HTML/tweak saves, snapshots, atomic installs, and Living Design candidate swaps.
 */
export function withDesignLock<T>(storageRoot: string, slug: string, task: () => Promise<T>): Promise<T> {
  const key = path.resolve(designDir(storageRoot, slug));
  const currentHeld = heldDesignLocks.getStore();
  if (currentHeld?.has(key)) return task();
  return serialize(key, () => {
    const nextHeld = new Set(currentHeld ?? []);
    nextHeld.add(key);
    return heldDesignLocks.run(nextHeld, task);
  });
}

/**
 * Waits for any in-flight serialized write locks belonging to `<storageRoot>/<slug>` so snapshots
 * and atomic installers never observe a half-written manifest/tweaks/HTML mutation.
 */
export async function waitForDesignIdle(storageRoot: string, slug: string): Promise<void> {
  const dir = path.resolve(designDir(storageRoot, slug));
  const currentHeld = heldDesignLocks.getStore();
  const prefix = `${dir}${path.sep}`;
  for (let pass = 0; pass < 4; pass++) {
    const pending: Promise<unknown>[] = [];
    for (const [key, promise] of locks.entries()) {
      const resolvedKey = path.resolve(key);
      if (resolvedKey === dir && currentHeld?.has(dir)) continue;
      if (resolvedKey === dir || resolvedKey.startsWith(prefix)) {
        pending.push(promise);
      }
    }
    if (pending.length === 0) return;
    await Promise.allSettled(pending);
  }
}

/**
 * Atomically updates local-only metadata inside `<storageRoot>/canvas.json` (such as sync baselines,
 * PR decision card indices, or living refresh states). Preserves unknown fields and refuses to
 * overwrite a corrupt canvas.json.
 */
export async function updateCanvasMetadata(
  storageRoot: string,
  mutator: (current: CanvasFile) => CanvasFile | Promise<CanvasFile>,
  meta?: CanvasMetaUpdate,
): Promise<CanvasFile> {
  await initCanvas(storageRoot, meta);
  const marker = path.join(storageRoot, CANVAS_FILE);
  return serialize(marker, async () => {
    const existing = await readCanvasFileStrict(storageRoot);
    if (!existing) throw new Error(`Missing ${CANVAS_FILE} in ${storageRoot}`);
    const next = canvasFileSchema.parse(await mutator(existing));
    await writeCanvasMarker(marker, existing, next);
    return next;
  });
}

/**
 * Checks whether `storageRoot` has a `canvas.json` marker.
 * Only ENOENT/ENOTDIR returns false; permission or I/O errors propagate instead of being masked.
 */
export async function isInitialized(storageRoot: string): Promise<boolean> {
  try {
    return (await stat(path.join(storageRoot, CANVAS_FILE))).isFile();
  } catch (error) {
    if (isMissing(error)) return false;
    throw error;
  }
}

/**
 * Reads `canvas.json` strictly: returns null ONLY on ENOENT.
 * Corrupt JSON or schema mismatch throws CorruptCanvasFileError so callers never wipe history.
 */
export async function readCanvasFileStrict(storageRoot: string): Promise<CanvasFile | null> {
  const file = path.join(storageRoot, CANVAS_FILE);
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new CorruptCanvasFileError(`${file} contains invalid JSON: ${describe(error)}`);
  }
  const parsed = canvasFileSchema.safeParse(raw);
  if (!parsed.success) {
    throw new CorruptCanvasFileError(`${file} has an unsupported schema: ${formatZodError(parsed.error)}`);
  }
  return parsed.data;
}

export interface CanvasMetaUpdate {
  workspaceId?: string | null;
  workspaceRoot?: string | null;
  projectId?: string | null;
  project?: string | null;
  projectRootPath?: string | null;
  repositoryId?: string | null;
  workspaceName?: string | null;
  /** Moves the folder to this workspace. Otherwise a late write from its previous one must not take it back. */
  rebind?: boolean;
}

const META_FIELDS = [
  "workspaceId",
  "workspaceRoot",
  "projectId",
  "project",
  "projectRootPath",
  "repositoryId",
  "workspaceName",
] as const;

/**
 * What a workspace may record about the folder it uses. A folder shared by a project describes the project,
 * never one of its workspaces, and a workspace's own folder is not taken over by another one's late write.
 */
async function metaForFolder(
  storageRoot: string,
  existing: CanvasFile | null,
  meta: CanvasMetaUpdate | undefined,
): Promise<Partial<CanvasFile>> {
  if (!meta) return {};
  const { workspaceId: _id, workspaceRoot: _root, workspaceName: _name, ...project } = meta;
  let update: CanvasMetaUpdate & { scope?: "project" } = meta;
  if (existing?.scope === "project") {
    update = project;
  } else if (existing) {
    const foreign = Boolean(meta.workspaceId && existing.workspaceId && existing.workspaceId !== meta.workspaceId);
    if (foreign && !meta.rebind) update = { repositoryId: meta.repositoryId };
    else if (existing.workspaceId && !meta.workspaceId) update = project;
  } else if (meta.workspaceRoot) {
    const root = await projectRootOf(meta.workspaceRoot, meta.projectRootPath);
    const sharedByProject = externalStorageKey(root) === path.basename(storageRoot);
    // Without a workspace it is the project's own upkeep, such as a sync, and no workspace uses the canvas yet.
    const isWorkspaceOwn = Boolean(meta.workspaceId) && root === (await normalizeWorkspacePath(meta.workspaceRoot));
    if (sharedByProject && !isWorkspaceOwn) {
      update = { ...project, scope: "project", workspaceRoot: root, projectRootPath: root };
    }
  }
  return {
    ...(update.scope ? { scope: update.scope } : {}),
    ...Object.fromEntries(META_FIELDS.flatMap((field) => (update[field] ? [[field, update[field]]] : []))),
  };
}

/**
 * Creates `<storageRoot>/canvas.json` and the agents' guide when missing, or updates non-destructive
 * workspace provenance metadata if missing/outdated. Preserves unknown fields and never overwrites a
 * corrupt `canvas.json`.
 */
export async function initCanvas(storageRoot: string, meta?: CanvasMetaUpdate): Promise<boolean> {
  try {
    const info = await lstat(storageRoot);
    if (info.isSymbolicLink()) {
      throw new Error(`Refusing to initialize symlinked storage root: ${storageRoot}`);
    }
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
  const marker = path.join(storageRoot, CANVAS_FILE);
  return serialize(marker, async () => {
    // Validate existing canvas.json strictly BEFORE refreshing README.md so corrupt markers cause zero writes.
    const existing = await readCanvasFileStrict(storageRoot);
    await mkdir(storageRoot, { recursive: true });
    await refreshGuide(storageRoot);
    const update = await metaForFolder(storageRoot, existing, meta);
    const base: CanvasFile = existing ?? { version: 1 };
    const next: CanvasFile = { ...base, canvasId: base.canvasId ?? `dc-${randomUUID()}`, ...update };
    const changed = (Object.keys(next) as Array<keyof CanvasFile>).some((key) => next[key] !== base[key]);
    if (!existing || changed) await writeCanvasMarker(marker, existing, next);
    return !existing;
  });
}

/** Whether a workspace has started using the canvas; being in a project that does is not enough. */
export function workspaceUsesCanvas(canvas: CanvasFile | null, workspaceId: string | null, shared: boolean): boolean {
  if (!canvas) return false;
  if (!shared) return true;
  if (canvas.scope !== "project" && (!canvas.workspaceId || !workspaceId)) return true;
  if (!workspaceId) return false;
  return canvas.workspaceId === workspaceId || Boolean(canvas.workspaces?.[workspaceId]);
}

/** Bounds the record of workspaces, which outlives every one of them. */
const MAX_WORKSPACE_USES = 200;

function withWorkspaceUse(
  canvas: CanvasFile,
  workspaceId: string,
  change: (current: WorkspaceUse) => WorkspaceUse,
): CanvasFile {
  const current = canvas.workspaces?.[workspaceId] ?? { at: 0, designs: {} };
  const all = Object.entries({ ...canvas.workspaces, [workspaceId]: change(current) });
  const kept = all.sort(([, a], [, b]) => b.at - a.at).slice(0, MAX_WORKSPACE_USES);
  return { ...canvas, workspaces: Object.fromEntries(kept) };
}

export interface DesignUse {
  workspaceId: string;
  at: number;
  agentId?: string;
  /** Set when an agent of the workspace changed the design, rather than somebody opening it. */
  changed?: boolean;
}

function withDesignUse(canvas: CanvasFile, slug: string, use: DesignUse): CanvasFile {
  return withWorkspaceUse(canvas, use.workspaceId, (current) => {
    const previous = current.designs[slug];
    const agentId = use.agentId ?? previous?.agentId;
    const changedAt = use.changed ? use.at : previous?.changedAt;
    return {
      at: use.at,
      designs: {
        ...current.designs,
        [slug]: {
          firstAt: previous?.firstAt ?? use.at,
          lastAt: use.at,
          ...(agentId ? { agentId } : {}),
          ...(changedAt ? { changedAt } : {}),
        },
      },
    };
  });
}

function withoutRemoval(canvas: CanvasFile, slug: string): CanvasFile {
  const { [slug]: _gone, ...removed } = canvas.removed ?? {};
  return { ...canvas, removed };
}

// A late callback cannot reclaim a trashed slug. A folder restored outside the plugin can.
async function canvasForDesign(storageRoot: string, canvas: CanvasFile, slug: string): Promise<CanvasFile | null> {
  if (!canvas.removed?.[slug]) return canvas;
  return (await readManifest(storageRoot, slug)).manifest ? withoutRemoval(canvas, slug) : null;
}

export async function updateDesignMetadata(
  storageRoot: string,
  slug: string,
  change: (canvas: CanvasFile) => CanvasFile,
  meta?: CanvasMetaUpdate,
): Promise<void> {
  await updateCanvasMetadata(storageRoot, async (canvas) => {
    const current = await canvasForDesign(storageRoot, canvas, slug);
    return current ? change(current) : canvas;
  }, meta);
}

/** Records that a workspace works on a design, which decides where that design opens. */
export async function recordDesignUse(storageRoot: string, slug: string, use: DesignUse): Promise<void> {
  await updateDesignMetadata(storageRoot, slug, (canvas) => withDesignUse(canvas, slug, use));
}

/** Returns true when the workspace had not used the canvas before. */
export async function activateWorkspace(
  storageRoot: string,
  workspaceId: string,
  shared: boolean,
  now: number,
): Promise<boolean> {
  let activated = false;
  await updateCanvasMetadata(storageRoot, (canvas) => {
    activated = !workspaceUsesCanvas(canvas, workspaceId, shared);
    return activated ? withWorkspaceUse(canvas, workspaceId, (current) => ({ ...current, at: now })) : canvas;
  });
  return activated;
}

/** How every version of the guide starts, so an older copy of it can be told from a file the user wrote. */
const GUIDE_START = "# Designs\n\nThis folder holds designs shown on the Design canvas in Paseo.";

/** Writes README.md when it is missing or an older version of the guide; a user's own README stays. */
export async function refreshGuide(storageRoot: string): Promise<void> {
  const readme = path.join(storageRoot, README_FILE);
  let current: string | null = null;
  try {
    current = await readFile(readme, "utf8");
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
  if (current === DESIGN_GUIDE || (current !== null && !current.startsWith(GUIDE_START))) return;
  await writeFileAtomic(readme, DESIGN_GUIDE);
}

export type ManifestRead = { manifest: Manifest; error: null } | { manifest: null; error: string };

export async function readManifest(storageRoot: string, slug: string): Promise<ManifestRead> {
  let dir: string;
  try {
    dir = await assertSafeDesignDir(storageRoot, slug);
  } catch (error) {
    return { manifest: null, error: describe(error) };
  }
  const file = path.join(dir, MANIFEST_FILE);
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    return { manifest: null, error: isMissing(error) ? `${slug}/${MANIFEST_FILE} is missing` : describe(error) };
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (error) {
    return { manifest: null, error: `${slug}/${MANIFEST_FILE} is not valid JSON: ${describe(error)}` };
  }
  const parsed = manifestSchema.safeParse(json);
  if (!parsed.success) return { manifest: null, error: `${slug}/${MANIFEST_FILE}: ${formatZodError(parsed.error)}` };
  return { manifest: parsed.data, error: null };
}

export async function writeManifest(storageRoot: string, slug: string, manifest: Manifest): Promise<void> {
  const dir = await assertSafeDesignDir(storageRoot, slug);
  const checked = manifestSchema.parse({ ...manifest, version: manifestVersion(manifest.artboards) });
  await writeFileAtomic(path.join(dir, MANIFEST_FILE), `${JSON.stringify(checked, null, 2)}\n`);
}

/** Thrown when a design's folder name is already taken. */
export class DesignExistsError extends Error {}

/** Creates a design's folder in one step, so two agents picking the same name never share one. */
export async function createDesign(
  storageRoot: string,
  slug: string,
  manifest: Manifest,
  files: ReadonlyMap<string, string | Buffer>,
  meta?: CanvasMetaUpdate,
): Promise<string> {
  const checked = manifestSchema.parse(manifest);
  await initCanvas(storageRoot, meta);
  return withDesignLock(storageRoot, slug, async () => {
    const dir = await assertSafeDesignDir(storageRoot, slug);
    if (await exists(dir)) throw new DesignExistsError(`${dir} already exists.`);
    const staging = path.join(path.dirname(dir), `.create-${randomBytes(4).toString("hex")}`);
    try {
      await mkdir(staging);
      for (const [name, text] of files) {
        const segments = name.split("/");
        const { filePath } = await resolveInsideForCreate(staging, segments.slice(0, -1), segments.at(-1)!);
        await writeFile(filePath, text, { flag: "wx" });
      }
      await writeFile(path.join(staging, MANIFEST_FILE), `${JSON.stringify(checked, null, 2)}\n`, { flag: "wx" });
      await rename(staging, dir);
    } catch (error) {
      await rm(staging, { recursive: true, force: true }).catch(() => {});
      throw error;
    }
    await forgetRemoval(storageRoot, slug);
    return dir;
  });
}

/** A design that is back under a deleted one's name syncs like any other. */
export async function forgetRemoval(storageRoot: string, slug: string): Promise<void> {
  if (!(await readCanvasFileStrict(storageRoot))?.removed?.[slug]) return;
  await updateCanvasMetadata(storageRoot, (canvas) => withoutRemoval(canvas, slug));
}

/** The design folders: every direct child of storageRoot that has a design.json. */
export async function listSlugs(storageRoot: string): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(storageRoot, { withFileTypes: true });
  } catch (error) {
    if (isMissing(error)) return [];
    throw error;
  }
  const slugs: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink() || !slugSchema.safeParse(entry.name).success) continue;
    try {
      await stat(path.join(storageRoot, entry.name, MANIFEST_FILE));
      slugs.push(entry.name);
    } catch {
      // A folder without design.json is not a design, e.g. systems/.
    }
  }
  return slugs.sort();
}

export async function readComments(storageRoot: string, slug: string): Promise<CommentsFile> {
  const dir = await assertSafeDesignDir(storageRoot, slug);
  const file = path.join(dir, COMMENTS_FILE);
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    if (isMissing(error)) return EMPTY_COMMENTS;
    throw error;
  }
  const parsed = commentsFileSchema.safeParse(JSON.parse(text));
  if (!parsed.success) throw new Error(`${slug}/${COMMENTS_FILE}: ${formatZodError(parsed.error)}`);
  return parsed.data;
}

/** Reads, changes and writes comments.json, one change at a time per design. */
export function updateComments<T>(
  storageRoot: string,
  slug: string,
  change: (file: CommentsFile) => { file: CommentsFile; result: T },
): Promise<T> {
  return withDesignLock(storageRoot, slug, async () => {
    const dir = await assertSafeDesignDir(storageRoot, slug);
    try {
      await stat(path.join(dir, MANIFEST_FILE));
    } catch (error) {
      throw isMissing(error) ? new Error(`No design ${slug}`) : error;
    }
    const { file, result } = change(await readComments(storageRoot, slug));
    const normalized: CommentsFile = { ...file, version: commentsVersion(file.comments) };
    await writeFileAtomic(path.join(dir, COMMENTS_FILE), `${JSON.stringify(commentsFileSchema.parse(normalized), null, 2)}\n`);
    return result;
  });
}

function newCommentId(): string {
  return `c-${randomBytes(6).toString("hex")}`;
}

export function addComment(storageRoot: string, slug: string, body: string, anchor: Anchor, now: number): Promise<Comment> {
  return updateComments(storageRoot, slug, (file) => {
    const comment: Comment = { id: newCommentId(), number: file.nextNumber, body, anchor, status: "pending", createdAt: now };
    return {
      file: { ...file, nextNumber: file.nextNumber + 1, comments: [...file.comments, comment] },
      result: comment,
    };
  });
}

function replaceComment(
  file: CommentsFile,
  id: string,
  change: (comment: Comment) => Comment,
): { file: CommentsFile; result: Comment } {
  const index = file.comments.findIndex((comment) => comment.id === id);
  const current = file.comments[index];
  if (!current) throw new Error(`No comment ${id}`);
  const updated = change(current);
  const comments = [...file.comments];
  comments[index] = updated;
  return { file: { ...file, comments }, result: updated };
}

export function editComment(
  storageRoot: string,
  slug: string,
  id: string,
  edit: { body?: string; status?: CommentStatus },
  now: number,
): Promise<Comment> {
  return updateComments(storageRoot, slug, (file) =>
    replaceComment(file, id, (comment) => {
      const next: Comment = { ...comment };
      const bodyChanged = edit.body !== undefined && edit.body !== comment.body;
      if (edit.body !== undefined) next.body = edit.body;
      const effectiveStatus: CommentStatus | undefined =
        edit.status !== undefined
          ? edit.status
          : bodyChanged && comment.status === "sent"
            ? "pending"
            : undefined;
      if (effectiveStatus !== undefined && effectiveStatus !== comment.status) {
        next.status = effectiveStatus;
        if (effectiveStatus === "resolved") next.resolvedAt = now;
        else {
          delete next.resolvedAt;
          delete next.resolution;
        }
        if (effectiveStatus === "pending") delete next.sentAt;
      }
      return next;
    }),
  );
}

export function deleteComment(storageRoot: string, slug: string, id: string): Promise<void> {
  return updateComments(storageRoot, slug, (file) => {
    if (!file.comments.some((comment) => comment.id === id)) throw new Error(`No comment ${id}`);
    return { file: { ...file, comments: file.comments.filter((comment) => comment.id !== id) }, result: undefined };
  });
}

export function markSent(
  storageRoot: string,
  slug: string,
  ids: readonly string[],
  now: number,
  expectedBodies?: Readonly<Record<string, string>>,
): Promise<{ markedIds: string[]; skippedIds: string[] }> {
  const wanted = new Set(ids);
  return updateComments(storageRoot, slug, (file) => {
    const markedIds: string[] = [];
    const skippedIds: string[] = [];
    const comments = file.comments.map((comment) => {
      if (!wanted.has(comment.id)) return comment;
      if (comment.status !== "pending") {
        skippedIds.push(comment.id);
        return comment;
      }
      if (expectedBodies && comment.id in expectedBodies && comment.body !== expectedBodies[comment.id]) {
        skippedIds.push(comment.id);
        return comment;
      }
      markedIds.push(comment.id);
      return { ...comment, status: "sent" as const, sentAt: now };
    });
    return {
      file: { ...file, comments },
      result: { markedIds, skippedIds },
    };
  });
}

export interface Resolution {
  resolved: number[];
  unknown: string[];
}

export interface ResolveRequest {
  /** The pin number (3, "#3") or the comment id. */
  comment: string | number;
  /** What changed for this comment; the canvas shows it on the comment. */
  note?: string;
}

/** Marks comments resolved, each with its own note. */
export function resolveComments(
  storageRoot: string,
  slug: string,
  requests: readonly ResolveRequest[],
  now: number,
): Promise<Resolution> {
  return updateComments(storageRoot, slug, (file) => {
    const resolved: number[] = [];
    const unknown: string[] = [];
    const comments = [...file.comments];
    for (const { comment: ref, note } of requests) {
      const index = comments.findIndex((comment) =>
        typeof ref === "number" ? comment.number === ref : comment.id === ref || `#${comment.number}` === ref,
      );
      const current = comments[index];
      if (!current) {
        unknown.push(String(ref));
        continue;
      }
      comments[index] = { ...current, status: "resolved", resolvedAt: now, ...(note ? { resolution: note } : {}) };
      resolved.push(current.number);
    }
    return { file: { ...file, comments }, result: { resolved, unknown } };
  });
}

async function statKey(file: string): Promise<string> {
  try {
    const info = await stat(file);
    // The change time tells apart a file that was replaced by one of the same size and date.
    return `${file}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`;
  } catch {
    return `${file}:missing`;
  }
}

function hash(parts: readonly string[]): string {
  return createHash("sha1").update(parts.join("\n")).digest("hex").slice(0, 16);
}

/** Hidden folders and temporary files are not part of a design, so they never travel with it. */
export function isLocalOnly(entry: Dirent): boolean {
  return entry.name === ".DS_Store" || entry.name.endsWith(".tmp") || (entry.isDirectory() && entry.name.startsWith("."));
}

async function walk(dir: string, out: string[]): Promise<void> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (out.length >= MAX_VERSIONED_FILES) return;
    if (entry.isSymbolicLink() || isLocalOnly(entry)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) await walk(full, out);
    else if (entry.isFile()) out.push(full);
  }
}

/** Changes when any file of the design, or of a design system it may use, changes. */
export async function designVersion(
  storageRoot: string,
  slug: string,
  sharedDirs: readonly string[] = ["systems"],
): Promise<string> {
  const files: string[] = [];
  await walk(designDir(storageRoot, slug), files);
  for (const dir of sharedDirs) await walk(path.join(storageRoot, dir), files);
  files.sort();
  return hash(await Promise.all(files.map(statKey)));
}

/** When a file of the design last changed, in ms since the epoch; 0 when none could be read. */
export async function designUpdatedAt(storageRoot: string, slug: string): Promise<number> {
  const files: string[] = [];
  await walk(designDir(storageRoot, slug), files);
  const times = await Promise.all(
    files.map((file) =>
      stat(file).then(
        (info) => info.mtimeMs,
        () => 0,
      ),
    ),
  );
  return Math.round(Math.max(0, ...times));
}

/** The agent record associated with each design, by slug (handles both legacy string and structured records). */
export async function readDesignAgents(storageRoot: string): Promise<Record<string, AgentRecordObject>> {
  const parsed = await readCanvasFileStrict(storageRoot);
  if (!parsed?.agents) return {};
  const out: Record<string, AgentRecordObject> = {};
  for (const [slug, value] of Object.entries(parsed.agents)) {
    const normalized = normalizeAgentRecord(value);
    if (normalized) out[slug] = normalized;
  }
  return out;
}

/**
 * Remembers which agent created or last worked on a design, in `<storageRoot>/canvas.json`.
 * Never wipes a corrupt `canvas.json`; preserves all unknown top-level keys and existing agents.
 */
export function rememberDesignAgent(
  storageRoot: string,
  slug: string,
  agent: string | AgentRecordObject,
  meta?: CanvasMetaUpdate,
): Promise<void> {
  const file = path.join(storageRoot, CANVAS_FILE);
  return serialize(file, async () => {
    await mkdir(storageRoot, { recursive: true });
    const existing = await readCanvasFileStrict(storageRoot);
    const base: CanvasFile | null = existing
      ? await canvasForDesign(storageRoot, existing, slug)
      : { version: 1, canvasId: `dc-${randomUUID()}` };
    if (!base) return;
    const record: AgentRecordObject =
      typeof agent === "string"
        ? { agentId: agent, updatedAt: Date.now() }
        : { ...agent, updatedAt: agent.updatedAt ?? Date.now() };
    const agents: Record<string, AgentRecord> = { ...(base.agents ?? {}), [slug]: record };
    const next: CanvasFile = { ...base, version: 1, ...(await metaForFolder(storageRoot, existing, meta)), agents };
    const { agentId, workspaceId, updatedAt } = record;
    const used = workspaceId ? withDesignUse(next, slug, { workspaceId, agentId, at: updatedAt ?? Date.now() }) : next;
    await writeCanvasMarker(file, existing, used);
  });
}

/** An export bigger than this is refused; it travels to the app in one message. */
export const MAX_EXPORT_BYTES = 20 * 1024 * 1024;

/**
 * The design as a zip laid out like the storage root: its own folder, plus files outside it that
 * its pages use (such as a design system under systems/).
 */
export async function exportDesign(storageRoot: string, slug: string): Promise<{ fileName: string; zip: Buffer }> {
  const read = await readManifest(storageRoot, slug);
  if (!read.manifest) throw new Error(read.error);
  const realBase = await realpath(storageRoot);
  const dir = await assertSafeDesignDir(storageRoot, slug);
  const files: string[] = [];
  await walk(dir, files);
  for (const artboard of read.manifest.artboards) {
    try {
      const file = await resolveInsideExisting(dir, dir, artboard.file);
      const { files: used } = await inlineHtml(await readFile(file, "utf8"), file, realBase);
      files.push(...used);
    } catch {
      // A missing or unreadable page exports as it is.
    }
  }
  const names = new Set<string>();
  const entries: ZipEntry[] = [];
  let total = 0;
  for (const file of files) {
    let realFile: string;
    try {
      realFile = await realpath(file);
    } catch {
      continue;
    }
    const relative = path.relative(realBase, realFile);
    if (relative.startsWith("..") || path.isAbsolute(relative) || relative.endsWith(".tmp")) continue;
    const name = relative.split(path.sep).join("/");
    if (names.has(name)) continue;
    const relSegments = name.split("/");
    if (relSegments[0] !== slug) {
      const topDirName = relSegments[0]!;
      const topDirHasManifest =
        relSegments.length >= 2 &&
        (await lstat(path.join(realBase, topDirName, MANIFEST_FILE)).catch(() => null)) !== null;
      if (
        relSegments.length < 2 ||
        !ALLOWED_SHARED_TOP_DIRS.has(topDirName) ||
        topDirHasManifest ||
        relSegments.some((seg) => seg.startsWith(".") || DISALLOWED_SHARED_FILENAMES.has(seg.toLowerCase()))
      ) {
        throw new Error(
          `Cannot export ${slug}: referenced shared file "${name}" is outside portable shared directories (${[...ALLOWED_SHARED_TOP_DIRS].join(", ")}).`,
        );
      }
    }
    let info;
    try {
      info = await stat(realFile);
    } catch {
      continue;
    }
    if (!info.isFile()) continue;
    names.add(name);
    total += info.size;
    if (total > MAX_EXPORT_BYTES) {
      throw new Error(`${slug} is over ${MAX_EXPORT_BYTES / 1024 / 1024} MB, too big to export here. Zip ${dir} instead.`);
    }
    entries.push({ name, data: await readFile(realFile), mtime: info.mtimeMs });
  }
  entries.sort((a, b) => (a.name === `${slug}/${MANIFEST_FILE}` ? -1 : b.name === `${slug}/${MANIFEST_FILE}` ? 1 : a.name.localeCompare(b.name)));
  return { fileName: `${slug}.zip`, zip: writeZip(entries) };
}

/** Renders a single artboard to a 1x or 2x Retina PNG with scripts disabled. */
export async function exportArtboardPng(
  storageRoot: string,
  slug: string,
  artboardId: string,
  options?: { height?: number; scale?: 1 | 2; chromeBinary?: string | null },
): Promise<{ fileName: string; png: Buffer; width: number; height: number; scale: 1 | 2; scaleClamped: boolean }> {
  const read = await readManifest(storageRoot, slug);
  if (!read.manifest) throw new Error(read.error);
  const artboard = read.manifest.artboards.find((candidate) => candidate.id === artboardId);
  if (!artboard) throw new Error(`No artboard ${artboardId}`);
  const view = await renderArtboard(storageRoot, slug, artboard);
  if (!view.html) throw new Error(view.error ?? `${artboard.file} could not be rendered`);
  const height = options?.height ?? artboard.height ?? 900;
  const rendered = await renderArtboardToPng({
    inlinedHtml: view.html,
    width: artboard.width,
    height,
    scale: options?.scale ?? 2,
    chromeBinary: options?.chromeBinary,
  });
  return {
    fileName: `${slug}-${artboard.id}.png`,
    png: rendered.png,
    width: rendered.width,
    height: rendered.height,
    scale: rendered.scale,
    scaleClamped: rendered.scaleClamped,
  };
}

/** Renders all renderable artboards of a design into a single ZIP of PNGs. */
export async function exportAllPngs(
  storageRoot: string,
  slug: string,
  options?: { heights?: Record<string, number>; scale?: 1 | 2; chromeBinary?: string | null },
): Promise<{ fileName: string; zip: Buffer; count: number; scaleClamped: boolean }> {
  const read = await readManifest(storageRoot, slug);
  if (!read.manifest) throw new Error(read.error);
  const views = await Promise.all(read.manifest.artboards.map((artboard) => renderArtboard(storageRoot, slug, artboard)));
  const boards = views
    .filter((view): view is ArtboardView & { html: string } => typeof view.html === "string")
    .map((view) => ({
      id: view.id,
      inlinedHtml: view.html,
      width: view.width,
      height: options?.heights?.[view.id] ?? view.height ?? 900,
    }));
  if (boards.length === 0) throw new Error(`No renderable artboards in ${slug}`);
  return renderDesignPngZip({
    slug,
    artboards: boards,
    scale: options?.scale ?? 2,
    chromeBinary: options?.chromeBinary,
  });
}

/** An import that unpacks to more than this is refused. */
export const MAX_IMPORT_BYTES = 50 * 1024 * 1024;

export interface ImportResult {
  slug: string;
  title: string;
  /** Shared files (outside the design's folder) the storage root already had with other contents, left as they were. */
  kept: string[];
}

function safeSegments(name: string): string[] | null {
  if (name.includes("\\") || name.startsWith("/") || /^[a-z]:/i.test(name)) return null;
  const segments = name.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === ".." || segment.includes("\0"))) return null;
  return segments;
}

const RESERVED = new Set([TRASH_DIR, CANVAS_FILE, README_FILE]);

const ZERO_LIVING_HASH = "0".repeat(64);

/** Adds the design in a zip. One the project already has comes in as a design of its own, never over the other. */
export async function importDesign(
  storageRoot: string,
  zip: Buffer,
  meta?: CanvasMetaUpdate,
  existingIds: ReadonlySet<string> = new Set(),
): Promise<ImportResult> {
  const entries = readZip(zip, { maxEntries: MAX_VERSIONED_FILES, maxBytes: MAX_IMPORT_BYTES })
    .filter((entry) => !entry.name.startsWith("__MACOSX/") && !entry.name.endsWith("/.DS_Store") && entry.name !== ".DS_Store");
  const parsed = entries.map((entry) => ({ entry, segments: safeSegments(entry.name) }));
  const unsafe = parsed.find((item) => item.segments === null);
  if (unsafe) throw new Error(`The zip has a file outside its own folder: ${unsafe.entry.name}`);
  const manifests = parsed.filter((item) => item.segments!.at(-1) === MANIFEST_FILE && item.segments!.length >= 2);
  if (manifests.length === 0) throw new Error("The zip has no design: no folder with a design.json");
  const depth = Math.min(...manifests.map((item) => item.segments!.length));
  const top = manifests.filter((item) => item.segments!.length === depth);
  if (top.length > 1) throw new Error("The zip has more than one design; import them one at a time");
  const prefix = top[0]!.segments!.slice(0, -2);
  const from = top[0]!.segments!.at(-2)!;
  const externalManifest = manifests.find((item) => {
    const segs = item.segments!;
    return segs.length <= prefix.length || prefix.some((segment, i) => segs[i] !== segment) || segs[prefix.length] !== from;
  });
  if (externalManifest) {
    throw new Error("The zip has more than one design; import them one at a time");
  }
  const manifest = manifestSchema.safeParse(JSON.parse(top[0]!.entry.data.toString("utf8")));
  if (!manifest.success) throw new Error(`${from}/${MANIFEST_FILE}: ${formatZodError(manifest.error)}`);

  const manifestEntry = top[0]!.entry;
  if (manifest.data.designId && existingIds.has(manifest.data.designId)) {
    manifest.data.designId = generateDesignId();
    const text = { ...JSON.parse(manifestEntry.data.toString("utf8")), designId: manifest.data.designId };
    manifestEntry.data = Buffer.from(`${JSON.stringify(text, null, 2)}\n`);
  }

  const own: { rel: string[]; data: Buffer }[] = [];
  const shared: { rel: string[]; data: Buffer }[] = [];
  const seenSharedLower = new Set<string>();
  for (const { entry, segments } of parsed) {
    const rel = segments!;
    if (rel.length <= prefix.length || prefix.some((segment, i) => rel[i] !== segment)) continue;
    const inner = rel.slice(prefix.length);
    if (inner[0] === from) {
      own.push({ rel: inner.slice(1), data: entry.data });
    } else if (inner.length >= 2 && !RESERVED.has(inner[0]!) && !inner[0]!.startsWith(".")) {
      const topDirName = inner[0]!;
      const relName = inner.join("/");
      if (
        !ALLOWED_SHARED_TOP_DIRS.has(topDirName) ||
        inner.some((seg) => seg.startsWith(".") || DISALLOWED_SHARED_FILENAMES.has(seg.toLowerCase()))
      ) {
        throw new Error(`Disallowed shared path in zip: ${relName}`);
      }
      const lowerRel = relName.toLowerCase();
      if (seenSharedLower.has(lowerRel)) {
        throw new Error(`Duplicate shared path in zip: ${relName}`);
      }
      seenSharedLower.add(lowerRel);
      shared.push({ rel: inner, data: entry.data });
    }
  }

  // Validate imported comments.json upfront so legacy v1 files carrying region anchors or malformed payloads never land on disk.
  const importedComments = own.find((file) => file.rel.length === 1 && file.rel[0] === COMMENTS_FILE);
  if (importedComments) {
    let rawComments: unknown;
    try {
      rawComments = JSON.parse(importedComments.data.toString("utf8"));
    } catch (error) {
      throw new Error(`${from}/${COMMENTS_FILE}: invalid JSON (${error instanceof Error ? error.message : String(error)})`);
    }
    const checked = commentsFileSchema.safeParse(rawComments);
    if (!checked.success) {
      throw new Error(`${from}/${COMMENTS_FILE}: ${formatZodError(checked.error)}`);
    }
  }

  await initCanvas(storageRoot, meta);
  const realBase = await realpath(storageRoot);
  return serialize(path.join(storageRoot, "#import"), async () => {
    const stem = (slugSchema.safeParse(from).success ? from : slugify(manifest.data.title)).slice(0, 56);
    for (let n = 1; ; n++) {
      const slug = n === 1 ? stem : `${stem}-${n}`;
      if (await exists(designDir(storageRoot, slug))) continue;

      const imported = await withDesignLock(storageRoot, slug, async (): Promise<ImportResult | null> => {
        if (await exists(designDir(storageRoot, slug))) return null;

        const staging = path.join(realBase, `.import-${randomBytes(4).toString("hex")}`);
        const createdShared: string[] = [];
        try {
          await mkdir(staging, { recursive: true });
          for (const file of own) {
            const { filePath } = await resolveInsideForCreate(staging, file.rel.slice(0, -1), file.rel.at(-1)!);
            await writeFile(filePath, file.data, { flag: "wx" });
          }

          // Explicitly record imported designs as unauthorized for Living auto-execution BEFORE installing files
          // so reusing a previously authorized or trashed slug/designId can never inherit old Living auth.
          await recordLivingAuth(
            storageRoot,
            slug,
            {
              authorized: false,
              repositoryId: meta?.repositoryId ?? null,
              repoNodeId: null,
              designId: manifest.data.designId ?? null,
              livingConfigHash: manifest.data.living
                ? computeLivingConfigHash(manifest.data.living, manifest.data.livingScopes)
                : ZERO_LIVING_HASH,
              authorizedAt: Date.now(),
              source: "local_import",
            },
            meta,
          );

          const kept: string[] = [];
          for (const file of shared) {
            const name = file.rel.join("/");
            const inspected = await inspectInsideWithoutSymlinks(realBase, file.rel);
            const topDir = path.resolve(realBase, file.rel[0]!);
            const siblingManifest = await lstat(path.join(topDir, MANIFEST_FILE)).catch(() => null);
            if (siblingManifest) {
              throw new Error(`Disallowed shared path "${name}": directory "${file.rel[0]}" contains ${MANIFEST_FILE}.`);
            }
            if (inspected.exists) {
              if (inspected.isSymbolicLink || !inspected.isFile || !(await readFile(inspected.filePath)).equals(file.data)) {
                kept.push(name);
              }
              continue;
            }
            const { filePath } = await resolveInsideForCreate(realBase, file.rel.slice(0, -1), file.rel.at(-1)!);
            await writeFile(filePath, file.data, { flag: "wx" });
            createdShared.push(filePath);
          }

          noteOwnWrite(path.join(realBase, slug));
          await rename(staging, path.join(realBase, slug));
          await forgetRemoval(storageRoot, slug);
          return { slug, title: manifest.data.title, kept };
        } catch (error) {
          await rm(staging, { recursive: true, force: true }).catch(() => {});
          for (const filePath of createdShared) {
            await rm(filePath, { force: true }).catch(() => {});
          }
          throw error;
        }
      });

      if (imported) return imported;
    }
  });
}

export function slugify(title: string, fallback = "design"): string {
  const slug = title.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return slug || fallback;
}

export async function coverView(storageRoot: string, slug: string): Promise<ArtboardView | null> {
  const read = await readManifest(storageRoot, slug);
  const first = read.manifest?.artboards[0];
  if (!first) return null;
  if (!isVideoDesign(read.manifest)) return renderArtboard(storageRoot, slug, first);
  const shown = read.manifest!.artboards.slice(0, COVER_POSTERS);
  const views = await Promise.all(shown.map((artboard) => renderArtboard(storageRoot, slug, artboard)));
  return { ...first, ...videoCover(views), error: null, version: hash(views.map(({ version }) => version)), source: "cover" };
}

export async function coverImage(
  storageRoot: string,
  slug: string,
  options?: { paseoHome?: string; chromeBinary?: string | null; small?: boolean },
): Promise<{
  dataUrl: string | null;
  version: string | null;
  page: CoverPage | null;
  pageWidth?: number;
  renderDegraded?: boolean;
  renderError?: RenderError;
}> {
  const [cover, canvas] = await Promise.all([
    coverView(storageRoot, slug),
    readCanvasFileStrict(storageRoot).catch(() => null),
  ]);
  if (!cover || !cover.html) return { dataUrl: null, version: cover?.version ?? null, page: null };
  const { dataUrl, renderError } = await getCachedCover({
    runScripts: Boolean(canvas) && !isUnopened(canvas, slug),
    small: options?.small,
    storageRoot,
    slug,
    artboardId: cover.id,
    version: cover.version,
    inlinedHtml: cover.html,
    width: cover.width,
    height: cover.height ?? null,
    paseoHome: options?.paseoHome,
    chromeBinary: options?.chromeBinary,
  });
  return {
    dataUrl, renderError, renderDegraded: !dataUrl, version: cover.version,
    page: dataUrl || options?.small ? null : coverPage(cover), pageWidth: cover.width,
  };
}

/** True for a design that arrived from GitHub and that nobody here has opened, so none of its scripts run yet. */
export function isUnopened(canvas: CanvasFile | null, slug: string): boolean {
  return (
    canvas?.scope === "project" &&
    !canvas.agents?.[slug] &&
    !Object.values(canvas.workspaces ?? {}).some(({ designs }) => designs[slug])
  );
}

export async function listVersion(storageRoot: string): Promise<string> {
  const slugs = await listSlugs(storageRoot);
  const keys = await Promise.all(slugs.map((slug) => statKey(path.join(designDir(storageRoot, slug), MANIFEST_FILE))));
  keys.push(await statKey(path.join(storageRoot, CANVAS_FILE)));
  return hash(keys);
}

export async function summarize(storageRoot: string, slug: string): Promise<DesignSummary> {
  const [read, comments] = await Promise.all([
    readManifest(storageRoot, slug),
    readComments(storageRoot, slug).catch(() => EMPTY_COMMENTS),
  ]);
  const openComments = comments.comments.filter(isOpen).length;
  if (!read.manifest) {
    return {
      slug,
      designId: null,
      title: slug,
      kind: null,
      artboards: 0,
      openComments,
      hasLiving: false,
      error: read.error,
    };
  }
  return {
    slug,
    designId: read.manifest.designId ?? null,
    title: read.manifest.title,
    kind: read.manifest.kind,
    artboards: read.manifest.artboards.length,
    openComments,
    hasLiving: hasLivingTracking(read.manifest),
    ...clipTotals(read.manifest),
    ...(read.manifest.madeWith ? { madeWith: read.manifest.madeWith } : {}),
    error: null,
  };
}

export async function viewDesign(
  storageRoot: string,
  slug: string,
  options?: { readOnly?: boolean },
): Promise<DesignView> {
  const [read, version] = await Promise.all([readManifest(storageRoot, slug), designVersion(storageRoot, slug)]);
  let comments: Comment[] = [];
  let commentsError: string | null = null;
  try {
    comments = (await readComments(storageRoot, slug)).comments;
  } catch (error) {
    commentsError = describe(error);
  }
  const readOnly = Boolean(options?.readOnly);
  if (!read.manifest) {
    return {
      slug,
      storagePath: storageRoot,
      readOnly,
      manifest: null,
      error: read.error,
      artboards: [],
      comments,
      tweakValues: {},
      version,
    };
  }
  const sourceIds = [...read.manifest.artboards.map(({ video }) => video), ...comments.map(({ anchor }) => anchor.clip)];
  const [artboards, paths] = await Promise.all([
    Promise.all(read.manifest.artboards.map((artboard) => renderArtboard(storageRoot, slug, artboard))),
    clipPaths(sourceIds.flatMap((source) => source?.sourceId ?? [])),
  ]);
  const tweakValues = prune(read.manifest.tweaks ?? [], await readTweakValues(storageRoot, slug).catch(() => ({})));
  return {
    slug,
    storagePath: storageRoot,
    readOnly,
    manifest: read.manifest,
    error: commentsError,
    artboards,
    comments,
    tweakValues,
    ...(hasVideo(read.manifest) ? { clipPaths: paths } : {}),
    version,
  };
}

function contentHash(text: string): string {
  return createHash("sha1").update(text).digest("hex").slice(0, 16);
}

async function renderArtboard(storageRoot: string, slug: string, artboard: Artboard): Promise<ArtboardView> {
  try {
    const dir = await assertSafeDesignDir(storageRoot, slug);
    const file = await resolveInsideExisting(dir, dir, artboard.file);
    const source = await readFile(file, "utf8");
    const { html, files } = await inlineHtml(source, file, storageRoot);
    const tweaksPath = path.resolve(dir, TWEAKS_CSS);
    const keys = await Promise.all([file, ...files].map(statKey));
    const nonTweakFiles = [file, ...files.filter((candidate) => path.resolve(candidate) !== tweaksPath)];
    const contentKeys = await Promise.all(nonTweakFiles.map(statKey));
    return {
      ...artboard,
      html,
      error: null,
      version: hash(keys),
      contentVersion: hash(contentKeys),
      source: contentHash(source),
    };
  } catch (error) {
    const message = isMissing(error) ? `${artboard.file} is missing` : describe(error);
    return { ...artboard, html: null, error: message, version: "missing", contentVersion: "missing", source: "missing" };
  }
}

/**
 * Rewrites one artboard's page, after earlier writes to it. The write is refused when the page no
 * longer matches what the canvas showed (`expected` is its `source` hash).
 */
function patchPage(
  storageRoot: string,
  slug: string,
  artboardId: string,
  expected: string,
  patch: (text: string, artboard: Artboard) => string,
): Promise<{ source: string; version: string }> {
  return withDesignLock(storageRoot, slug, async () => {
    const read = await readManifest(storageRoot, slug);
    if (!read.manifest) throw new Error(read.error);
    const artboard = read.manifest.artboards.find((candidate) => candidate.id === artboardId);
    if (!artboard) throw new Error(`No artboard ${artboardId}`);
    const dir = await assertSafeDesignDir(storageRoot, slug);
    const file = await resolveInsideExisting(dir, dir, artboard.file);
    const text = await readFile(file, "utf8");
    if (contentHash(text) !== expected) throw new ConflictError(`${artboard.file} changed on disk`);
    await writeFileAtomic(file, patch(text, artboard));
    const view = await renderArtboard(storageRoot, slug, artboard);
    return { source: view.source, version: view.version };
  });
}

export function moveElement(
  storageRoot: string,
  slug: string,
  artboardId: string,
  dcId: string,
  style: MoveStyle,
  expected: string,
): Promise<{ source: string; version: string }> {
  return patchPage(storageRoot, slug, artboardId, expected, (text, artboard) => {
    const tags = findByDcId(text, dcId);
    if (tags.length === 0) throw new Error(`No element with data-dc-id="${dcId}" in ${artboard.file}`);
    if (tags.length > 1) throw new Error(`${tags.length} elements share data-dc-id="${dcId}" in ${artboard.file}`);
    const properties = Object.fromEntries(Object.entries(style).filter((entry): entry is [string, string] => entry[1] !== undefined));
    return setInlineStyle(text, tags[0]!, properties);
  });
}

export function editText(
  storageRoot: string,
  slug: string,
  artboardId: string,
  target: TextTarget,
  before: string,
  after: string,
  expected: string,
): Promise<{ source: string; version: string }> {
  return patchPage(storageRoot, slug, artboardId, expected, (text) => replaceText(text, target, before, after));
}

/**
 * Validates and writes a local image into `<storageRoot>/<slug>/assets/`, optionally replacing an
 * existing `<img>` `src` or inserting a positioned `<img data-dc-id="...">` with version checking.
 */
export function uploadAsset(
  storageRoot: string,
  slug: string,
  input: {
    fileName: string;
    mimeType: string;
    data: Buffer;
    artboardId?: string;
    mode?: "upload-only" | "replace" | "insert";
    targetDcId?: string;
    position?: { x: number; y: number };
    expected?: string;
  },
): Promise<{ assetPath: string; dcId: string | null; source: string | null; version: string | null }> {
  return withDesignLock(storageRoot, slug, async () => {
    const mode = input.mode ?? "upload-only";
    // Validate all patch preconditions BEFORE writing the asset file so invalid calls leave zero orphan files.
    if (mode !== "upload-only" && input.artboardId) {
      if (!input.expected) {
        throw new Error("Expected artboard source hash is required when patching HTML with an uploaded image");
      }
      if (mode === "replace" && !input.targetDcId) {
        throw new Error("targetDcId is required to replace an image");
      }
    }
    const read = await readManifest(storageRoot, slug);
    if (!read.manifest) throw new Error(read.error);
    if (mode !== "upload-only" && input.artboardId) {
      const artboard = read.manifest.artboards.find((candidate) => candidate.id === input.artboardId);
      if (!artboard) throw new Error(`No artboard ${input.artboardId}`);
    }
    const dir = await assertSafeDesignDir(storageRoot, slug);
    const saved = await saveDesignAsset(dir, input.fileName, input.mimeType, input.data);
    if (mode === "upload-only" || !input.artboardId) {
      return { assetPath: saved.assetPath, dcId: null, source: null, version: null };
    }
    const alt = path.basename(input.fileName, path.extname(input.fileName)) || "Uploaded image";
    try {
      if (mode === "replace") {
        const patched = await patchPage(storageRoot, slug, input.artboardId, input.expected!, (text, artboard) => {
          const tags = findByDcId(text, input.targetDcId!);
          if (tags.length === 0) throw new Error(`No element with data-dc-id="${input.targetDcId}" in ${artboard.file}`);
          if (tags.length > 1) throw new Error(`${tags.length} elements share data-dc-id="${input.targetDcId}" in ${artboard.file}`);
          if (tags[0]!.name !== "img") throw new Error(`Element "${input.targetDcId}" is <${tags[0]!.name}>, not <img>`);
          return setTagAttribute(text, tags[0]!, "src", saved.assetPath);
        });
        return { assetPath: saved.assetPath, dcId: input.targetDcId!, source: patched.source, version: patched.version };
      }

      const dcId = `img-${randomBytes(4).toString("hex")}`;
      const patched = await patchPage(storageRoot, slug, input.artboardId, input.expected!, (text) =>
        insertImageElement(text, {
          dcId,
          src: saved.assetPath,
          alt,
          x: input.position?.x,
          y: input.position?.y,
        }),
      );
      return { assetPath: saved.assetPath, dcId, source: patched.source, version: patched.version };
    } catch (error) {
      await rm(path.join(dir, saved.assetPath), { force: true }).catch(() => {});
      throw error;
    }
  });
}

/** Removes a previously inserted `<img data-dc-id="...">` from an artboard (for Cmd+Z undo). */
export function removeInsertedImage(
  storageRoot: string,
  slug: string,
  artboardId: string,
  dcId: string,
  expected: string,
): Promise<{ source: string; version: string }> {
  return patchPage(storageRoot, slug, artboardId, expected, (text) => removeImageElementByDcId(text, dcId));
}

export function moveArtboard(
  storageRoot: string,
  slug: string,
  artboardId: string,
  position: { x: number; y: number } | null,
): Promise<void> {
  return withDesignLock(storageRoot, slug, async () => {
    const read = await readManifest(storageRoot, slug);
    if (!read.manifest) throw new Error(read.error);
    if (!read.manifest.artboards.some((artboard) => artboard.id === artboardId)) throw new Error(`No artboard ${artboardId}`);
    const artboards = read.manifest.artboards.map((artboard) => {
      if (artboard.id !== artboardId) return artboard;
      const { x: _x, y: _y, ...rest } = artboard;
      return position ? { ...rest, x: Math.round(position.x), y: Math.round(position.y) } : rest;
    });
    await writeManifest(storageRoot, slug, { ...read.manifest, artboards });
  });
}

// ---- Tweaks ------------------------------------------------------------------------------

export async function readTweakValues(storageRoot: string, slug: string): Promise<TweakValues> {
  const dir = await assertSafeDesignDir(storageRoot, slug);
  let text: string;
  try {
    text = await readFile(path.join(dir, TWEAKS_FILE), "utf8");
  } catch (error) {
    if (isMissing(error)) return {};
    throw error;
  }
  const parsed = tweaksFileSchema.safeParse(JSON.parse(text));
  if (!parsed.success) throw new Error(`${slug}/${TWEAKS_FILE}: ${formatZodError(parsed.error)}`);
  return parsed.data.values;
}

async function writeTweakFiles(storageRoot: string, slug: string, tweaks: readonly Tweak[], values: TweakValues): Promise<void> {
  const dir = await assertSafeDesignDir(storageRoot, slug);
  const pruned = prune(tweaks, values);
  await writeFileAtomic(path.join(dir, TWEAKS_FILE), `${JSON.stringify(tweaksFileSchema.parse({ version: 1, values: pruned }), null, 2)}\n`);
  await writeFileAtomic(path.join(dir, TWEAKS_CSS), renderTweaksCss(tweaks, pruned));
}

export function saveTweaks(
  storageRoot: string,
  slug: string,
  values: TweakValues,
): Promise<{ values: TweakValues; versions: Record<string, string> }> {
  return withDesignLock(storageRoot, slug, async () => {
    const read = await readManifest(storageRoot, slug);
    if (!read.manifest) throw new Error(read.error);
    const manifest = read.manifest;
    const saved = prune(manifest.tweaks ?? [], values);
    await writeTweakFiles(storageRoot, slug, manifest.tweaks ?? [], saved);
    const views = await Promise.all(manifest.artboards.map((artboard) => renderArtboard(storageRoot, slug, artboard)));
    return { values: saved, versions: Object.fromEntries(views.map((view) => [view.id, view.version])) };
  });
}

export function setTweaks(storageRoot: string, slug: string, tweaks: Tweak[]): Promise<{ unused: string[] }> {
  return withDesignLock(storageRoot, slug, async () => {
    const read = await readManifest(storageRoot, slug);
    if (!read.manifest) throw new Error(read.error);
    const { tweaks: _old, ...rest } = read.manifest;
    const manifest: Manifest = tweaks.length ? { ...rest, tweaks } : rest;
    await writeManifest(storageRoot, slug, manifest);
    await writeTweakFiles(storageRoot, slug, tweaks, await readTweakValues(storageRoot, slug).catch(() => ({})));
    return { unused: await unusedVariables(storageRoot, slug, manifest) };
  });
}

export async function unusedVariables(storageRoot: string, slug: string, manifest: Manifest): Promise<string[]> {
  if (!manifest.tweaks?.length) return [];
  const views = await Promise.all(manifest.artboards.map((artboard) => renderArtboard(storageRoot, slug, artboard)));
  return manifest.tweaks.map((tweak) => tweak.var).filter((name) => !views.some((view) => usesVariable(view.html ?? "", name)));
}

// ---- Deleting & renaming -----------------------------------------------------------------

export function trashDesign(
  storageRoot: string,
  slug: string,
  now: number,
): Promise<{ trashedTo: string; orphanedLivingDirs?: string[] }> {
  designDir(storageRoot, slug);
  return withDesignLock(storageRoot, slug, async () => {
    const dir = await assertSafeDesignDir(storageRoot, slug);
    let info;
    try {
      info = await lstat(dir);
    } catch (error) {
      throw isMissing(error) ? new Error(`No design ${slug}`) : error;
    }
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error(`No design ${slug}`);
    const manifestInfo = await lstat(path.join(dir, MANIFEST_FILE)).catch(() => null);
    if (!manifestInfo || manifestInfo.isSymbolicLink() || !manifestInfo.isFile()) {
      throw new Error(`Refusing to trash "${slug}": directory is not a Design Canvas folder (missing ${MANIFEST_FILE}).`);
    }
    const realRoot = await realpath(storageRoot);
    const trash = path.join(realRoot, TRASH_DIR);
    const existingTrash = await lstat(trash).catch((error) => {
      if (isMissing(error)) return null;
      throw error;
    });
    if (existingTrash) {
      if (existingTrash.isSymbolicLink() || !existingTrash.isDirectory()) {
        throw new Error(`Refusing to use unsafe ${TRASH_DIR} directory.`);
      }
      const realTrash = await realpath(trash);
      const relTrash = path.relative(realRoot, realTrash);
      if (relTrash.startsWith("..") || path.isAbsolute(relTrash)) {
        throw new Error(`Refusing to use ${TRASH_DIR} outside storage root.`);
      }
    } else {
      await mkdir(trash, { recursive: true });
    }
    const designId = (await readManifest(storageRoot, slug)).manifest?.designId ?? null;
    const stamp = new Date(now).toISOString().replace(/\.\d+Z$/, "Z").replace(/[:]/g, "-");
    let target = path.join(trash, `${slug}-${stamp}`);
    for (let n = 2; await exists(target); n++) target = path.join(trash, `${slug}-${stamp}-${n}`);
    noteOwnWrite(dir);
    await rename(dir, target);
    // Clear host-local Living execution auth under the same design lock before freeing the slug.
    // A corrupt canvas.json already fails closed on Living authorization and must not block deleting a design.
    const orphanedLivingDirs: string[] = [];
    if (await isInitialized(storageRoot)) {
      try {
        await recordLivingAuth(storageRoot, slug, null);
        await updateCanvasMetadata(storageRoot, (canvas) => {
          const prevLiving = canvas.livingState?.[slug];
          if (prevLiving) {
            if (prevLiving.candidateDir) orphanedLivingDirs.push(prevLiving.candidateDir);
            if (prevLiving.undo?.dir) orphanedLivingDirs.push(prevLiving.undo.dir);
            if (prevLiving.recapture?.stagingDir) orphanedLivingDirs.push(prevLiving.recapture.stagingDir);
            if (prevLiving.recaptureReservation?.stagingDir) {
              orphanedLivingDirs.push(prevLiving.recaptureReservation.stagingDir);
            }
          }
          const nextAgents = canvas.agents ? { ...canvas.agents } : undefined;
          if (nextAgents) delete nextAgents[slug];
          const nextLivingState = canvas.livingState ? { ...canvas.livingState } : undefined;
          if (nextLivingState) delete nextLivingState[slug];
          return {
            ...canvas,
            ...(nextAgents ? { agents: nextAgents } : {}),
            ...(nextLivingState ? { livingState: nextLivingState } : {}),
            removed: { ...canvas.removed, [slug]: { designId, at: now } },
            // A new design under this name is not the one these workspaces worked on.
            ...(canvas.workspaces
              ? {
                  workspaces: Object.fromEntries(
                    Object.entries(canvas.workspaces).map(([id, { designs: { [slug]: _gone, ...designs }, ...use }]) => [
                      id,
                      { ...use, designs },
                    ]),
                  ),
                }
              : {}),
          };
        });
      } catch (error) {
        if (!(error instanceof CorruptCanvasFileError)) {
          await rename(target, dir).catch(() => {});
          throw error;
        }
      }
    }
    // A new design under this name must not offer versions of this one.
    await rename(path.join(realRoot, HISTORY_DIR, slug), `${target}.history`).catch((error: unknown) => {
      if (!isMissing(error)) throw error;
    });
    return {
      trashedTo: path.relative(realRoot, target),
      ...(orphanedLivingDirs.length > 0 ? { orphanedLivingDirs: [...new Set(orphanedLivingDirs)] } : {}),
    };
  });
}

async function exists(file: string): Promise<boolean> {
  try {
    await lstat(file);
    return true;
  } catch {
    return false;
  }
}

export function renameDesign(storageRoot: string, slug: string, title: string): Promise<{ title: string }> {
  return withDesignLock(storageRoot, slug, async () => {
    const read = await readManifest(storageRoot, slug);
    if (!read.manifest) throw new Error(read.error);
    await writeManifest(storageRoot, slug, { ...read.manifest, title });
    return { title };
  });
}

function normalizeWatchPathList(paths: readonly string[] | undefined): string[] {
  if (!paths || paths.length === 0) return [];
  const norm = paths.map((p) => {
    const trimmed = p.trim().replace(/^\.\//, "");
    return trimmed.length > 1 ? trimmed.replace(/\/+$/, "") : trimmed;
  });
  return [...new Set(norm)].sort();
}

/**
 * Deterministic hash of Living Design execution scope (`watchPaths`, `sourceRef`, `ignorePaths`,
 * and per-artboard `watchPaths` / non-auto `kind`). Excludes all `reflectedCommit` baselines so
 * marking artboards aligned or refreshing them never invalidates host-local `livingAuth`, and
 * preserves the legacy SHA-256 hash when `livingScopes` has no non-default scope config.
 */
export function computeLivingConfigHash(
  living: LivingDesign,
  livingScopes?: LivingScopes | null,
): string {
  const baseNormalized = {
    watchPaths: normalizeWatchPathList(living.watchPaths),
    sourceRef: living.sourceRef?.trim() || null,
  };
  const sharedWatchPaths = normalizeWatchPathList(livingScopes?.sharedWatchPaths);
  const ignorePaths = normalizeWatchPathList(livingScopes?.ignorePaths);
  const artboardEntries: Array<[string, { watchPaths?: string[]; kind?: "html" | "screenshot" }]> = [];
  for (const [id, cfg] of Object.entries(livingScopes?.artboards ?? {})) {
    const wp = normalizeWatchPathList(cfg.watchPaths);
    const explicitKind = cfg.kind === "html" || cfg.kind === "screenshot" ? cfg.kind : undefined;
    if (wp.length === 0 && !explicitKind) continue;
    artboardEntries.push([
      id,
      {
        ...(wp.length > 0 ? { watchPaths: wp } : {}),
        ...(explicitKind ? { kind: explicitKind } : {}),
      },
    ]);
  }
  artboardEntries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));

  if (sharedWatchPaths.length === 0 && ignorePaths.length === 0 && artboardEntries.length === 0) {
    return createHash("sha256").update(JSON.stringify(baseNormalized)).digest("hex");
  }
  return createHash("sha256")
    .update(
      JSON.stringify({
        ...baseNormalized,
        ...(sharedWatchPaths.length > 0 ? { sharedWatchPaths } : {}),
        ...(ignorePaths.length > 0 ? { ignorePaths } : {}),
        ...(artboardEntries.length > 0 ? { artboards: Object.fromEntries(artboardEntries) } : {}),
      }),
    )
    .digest("hex");
}

export async function recordLivingAuth(
  storageRoot: string,
  slug: string,
  record: LivingAuthRecord | null,
  meta?: CanvasMetaUpdate,
): Promise<void> {
  await updateCanvasMetadata(
    storageRoot,
    (current) => {
      const nextAuth = { ...(current.livingAuth ?? {}) };
      if (record) nextAuth[slug] = record;
      else delete nextAuth[slug];
      return { ...current, livingAuth: nextAuth };
    },
    meta,
  );
}

export function setLivingDesign(
  storageRoot: string,
  slug: string,
  living: LivingDesign | null,
  auth?: {
    repositoryId?: string | null;
    repoNodeId?: string | null;
    source?: "local_tool" | "local_install" | "local_confirm";
    meta?: CanvasMetaUpdate;
    now?: number;
    livingScopes?: LivingScopes | null;
    preserveAuthState?: boolean;
  },
): Promise<Manifest> {
  return withDesignLock(storageRoot, slug, async () => {
    const read = await readManifest(storageRoot, slug);
    if (!read.manifest) throw new Error(read.error);
    const { living: _old, livingScopes: _oldScopes, ...rest } = read.manifest;
    const nextScopes = auth?.livingScopes !== undefined ? auth.livingScopes : read.manifest.livingScopes;
    const next: Manifest = living
      ? {
          ...rest,
          living,
          ...(nextScopes ? { livingScopes: nextScopes } : {}),
        }
      : rest;
    await writeManifest(storageRoot, slug, next);
    if (living) {
      if (!auth?.preserveAuthState) {
        await recordLivingAuth(
          storageRoot,
          slug,
          {
            authorized: true,
            repositoryId: auth?.repositoryId ?? null,
            repoNodeId: auth?.repoNodeId ?? null,
            designId: next.designId ?? null,
            livingConfigHash: computeLivingConfigHash(living, next.livingScopes),
            authorizedAt: auth?.now ?? Date.now(),
            source: auth?.source ?? "local_tool",
          },
          auth?.meta,
        );
      }
    } else {
      await recordLivingAuth(storageRoot, slug, null, auth?.meta).catch(() => {});
    }
    return next;
  });
}
