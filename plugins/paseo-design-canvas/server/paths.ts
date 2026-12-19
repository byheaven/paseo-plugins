import { createHash } from "node:crypto";
import { lstat, mkdir, readdir, readFile, realpath, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  CANVAS_FILE,
  canvasFileSchema,
  DESIGN_DIR,
  EXTERNAL_DESIGN_DIR,
  slugSchema,
  storageKeySchema,
} from "../shared/design";
import { DEFAULT_DESIGN_CANVAS_CONFIG, type DesignCanvasConfig } from "../shared/settings";

export class PathError extends Error {}

export function resolvePaseoHome(): string {
  const fromEnv = process.env.PASEO_HOME?.trim();
  if (fromEnv) return path.resolve(fromEnv);
  return path.join(os.homedir(), ".paseo");
}

export function resolveExternalBase(config: DesignCanvasConfig = DEFAULT_DESIGN_CANVAS_CONFIG): string {
  const configured = config.externalRoot.trim();
  if (configured) {
    if (configured === "~") return os.homedir();
    if (configured.startsWith("~/")) return path.join(os.homedir(), configured.slice(2));
    return path.resolve(configured);
  }
  return path.join(resolvePaseoHome(), EXTERNAL_DESIGN_DIR);
}

export async function normalizeWorkspacePath(workspaceRoot: string): Promise<string> {
  try {
    return await realpath(workspaceRoot);
  } catch {
    return path.resolve(workspaceRoot);
  }
}

export function externalStorageKey(normalizedWorkspaceRoot: string): string {
  const base = path
    .basename(normalizedWorkspaceRoot)
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  const hash = createHash("sha1").update(normalizedWorkspaceRoot).digest("hex").slice(0, 10);
  return `${base || "workspace"}-${hash}`;
}

export function legacyDesignRoot(workspaceRoot: string): string {
  return path.join(workspaceRoot, DESIGN_DIR);
}

export interface ResolvedStorage {
  storageRoot: string;
  storageKey: string | null;
  mode: "external" | "workspace";
  readOnly: boolean;
  workspaceRoot: string | null;
  workspaceId: string | null;
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === "ENOENT";
}

function within(base: string, target: string): boolean {
  const relative = path.relative(base, target);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

async function hasCanvasMarkerStrict(dir: string): Promise<boolean> {
  try {
    return (await stat(path.join(dir, CANVAS_FILE))).isFile();
  } catch (error) {
    if (isMissing(error)) return false;
    throw error;
  }
}

async function readCanvasMetaSafe(dir: string): Promise<ReturnType<typeof canvasFileSchema.safeParse> | null> {
  try {
    const raw = await readFile(path.join(dir, CANVAS_FILE), "utf8");
    return canvasFileSchema.safeParse(JSON.parse(raw));
  } catch (error) {
    if (isMissing(error)) return null;
    return null;
  }
}

/**
 * Resolves the storage root for a workspace or an orphaned external storageKey.
 *
 * External mode (default):
 * 1. Explicit storageKey -> <externalBase>/<storageKey> (readOnly unless bound to an active workspace).
 * 2. Existing external directory matched by workspaceId (survives workspace folder renames).
 * 3. Deterministic external directory for realpath(workspaceRoot) (when matching or new).
 * 4. Legacy <workspaceRoot>/design/ ONLY when <workspaceRoot>/design/canvas.json already exists
 *    (so unrelated repo `design/` folders such as `design/mockups/` are never touched).
 * 5. New external directory <externalBase>/<key>.
 */
export async function resolveStorageLocation(input: {
  workspaceRoot?: string | null;
  workspaceId?: string | null;
  storageKey?: string | null;
  config?: DesignCanvasConfig;
}): Promise<ResolvedStorage> {
  const config = input.config ?? DEFAULT_DESIGN_CANVAS_CONFIG;
  const externalBase = resolveExternalBase(config);

  if (input.storageKey) {
    if (!storageKeySchema.safeParse(input.storageKey).success) {
      throw new PathError(`Invalid storageKey: ${input.storageKey}`);
    }
    const candidate = path.join(externalBase, input.storageKey);
    if (!within(path.resolve(externalBase), path.resolve(candidate))) {
      throw new PathError(`storageKey escapes external storage root: ${input.storageKey}`);
    }
    const meta = await readCanvasMetaSafe(candidate);
    const knownRoot = meta?.success ? (meta.data.workspaceRoot ?? null) : null;
    const knownWorkspaceId = meta?.success ? (meta.data.workspaceId ?? null) : null;
    const bound = Boolean(input.workspaceRoot);
    return {
      storageRoot: candidate,
      storageKey: input.storageKey,
      mode: "external",
      readOnly: !bound,
      workspaceRoot: input.workspaceRoot ?? knownRoot,
      workspaceId: input.workspaceId ?? knownWorkspaceId,
    };
  }

  if (!input.workspaceRoot) {
    throw new PathError("Either workspaceRoot or storageKey is required");
  }

  const normalizedRoot = await normalizeWorkspacePath(input.workspaceRoot);

  if (config.storageMode === "workspace") {
    return {
      storageRoot: legacyDesignRoot(normalizedRoot),
      storageKey: null,
      mode: "workspace",
      readOnly: false,
      workspaceRoot: normalizedRoot,
      workspaceId: input.workspaceId ?? null,
    };
  }

  // 1. Check for existing external storage bound to this workspaceId (handles renames/moves).
  if (input.workspaceId) {
    const byId = await findExternalByWorkspaceId(externalBase, input.workspaceId);
    if (byId) {
      return {
        storageRoot: byId.dir,
        storageKey: byId.key,
        mode: "external",
        readOnly: false,
        workspaceRoot: normalizedRoot,
        workspaceId: input.workspaceId,
      };
    }
  }

  // 2. Deterministic external folder for this normalized workspace path.
  const key = externalStorageKey(normalizedRoot);
  const externalDir = path.join(externalBase, key);
  let pathKeyCollision = false;
  if (await hasCanvasMarkerStrict(externalDir)) {
    const meta = await readCanvasMetaSafe(externalDir);
    const recordedRoot = meta?.success ? meta.data.workspaceRoot : undefined;
    const recordedWsId = meta?.success ? meta.data.workspaceId : undefined;
    const sameRoot = !recordedRoot || (await normalizeWorkspacePath(recordedRoot)) === normalizedRoot;
    const conflictingWorkspace = Boolean(input.workspaceId && recordedWsId && recordedWsId !== input.workspaceId);
    if (sameRoot && !conflictingWorkspace) {
      return {
        storageRoot: externalDir,
        storageKey: key,
        mode: "external",
        readOnly: false,
        workspaceRoot: normalizedRoot,
        workspaceId: input.workspaceId ?? recordedWsId ?? null,
      };
    }
    pathKeyCollision = true;
  }

  // 3. Legacy workspace `design/` directory ONLY if it explicitly carries `canvas.json`.
  const legacyDir = legacyDesignRoot(normalizedRoot);
  if (await hasCanvasMarkerStrict(legacyDir)) {
    return {
      storageRoot: legacyDir,
      storageKey: null,
      mode: "workspace",
      readOnly: false,
      workspaceRoot: normalizedRoot,
      workspaceId: input.workspaceId ?? null,
    };
  }

  // 4. Default new external storage location (disambiguated if another workspace owns the path key).
  const finalKey =
    pathKeyCollision && input.workspaceId
      ? `${key}-${createHash("sha1").update(input.workspaceId).digest("hex").slice(0, 6)}`
      : key;
  return {
    storageRoot: path.join(externalBase, finalKey),
    storageKey: finalKey,
    mode: "external",
    readOnly: false,
    workspaceRoot: normalizedRoot,
    workspaceId: input.workspaceId ?? null,
  };
}

async function findExternalByWorkspaceId(
  externalBase: string,
  workspaceId: string,
): Promise<{ key: string; dir: string } | null> {
  let entries;
  try {
    entries = await readdir(externalBase, { withFileTypes: true });
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    if (!storageKeySchema.safeParse(entry.name).success) continue;
    const dir = path.join(externalBase, entry.name);
    const meta = await readCanvasMetaSafe(dir);
    if (meta?.success && meta.data.workspaceId === workspaceId) {
      return { key: entry.name, dir };
    }
  }
  return null;
}

export async function listExternalStorageEntries(
  config: DesignCanvasConfig = DEFAULT_DESIGN_CANVAS_CONFIG,
): Promise<Array<{ key: string; storageRoot: string; workspaceId: string | null; workspaceRoot: string | null; project: string | null; workspaceName: string | null }>> {
  const externalBase = resolveExternalBase(config);
  let entries;
  try {
    entries = await readdir(externalBase, { withFileTypes: true });
  } catch (error) {
    if (isMissing(error)) return [];
    throw error;
  }
  const out: Array<{
    key: string;
    storageRoot: string;
    workspaceId: string | null;
    workspaceRoot: string | null;
    project: string | null;
    workspaceName: string | null;
  }> = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    if (!storageKeySchema.safeParse(entry.name).success) continue;
    const dir = path.join(externalBase, entry.name);
    if (!(await hasCanvasMarkerStrict(dir))) continue;
    const meta = await readCanvasMetaSafe(dir);
    out.push({
      key: entry.name,
      storageRoot: dir,
      workspaceId: meta?.success ? (meta.data.workspaceId ?? null) : null,
      workspaceRoot: meta?.success ? (meta.data.workspaceRoot ?? null) : null,
      project: meta?.success ? (meta.data.project ?? null) : null,
      workspaceName: meta?.success ? (meta.data.workspaceName ?? null) : null,
    });
  }
  return out;
}

export function designDir(storageRoot: string, slug: string): string {
  if (!slugSchema.safeParse(slug).success) throw new PathError(`Invalid design slug: ${slug}`);
  return path.join(storageRoot, slug);
}

/** Verifies `storageRoot/<slug>` does not escape `storageRoot` via symlinks when it exists. */
export async function assertSafeDesignDir(storageRoot: string, slug: string): Promise<string> {
  const dir = designDir(storageRoot, slug);
  const realRoot = await realpath(storageRoot);
  try {
    const info = await lstat(dir);
    if (info.isSymbolicLink()) {
      const realDir = await realpath(dir);
      if (!within(realRoot, realDir)) {
        throw new PathError(`Design folder ${slug} links outside ${storageRoot}`);
      }
      return realDir;
    }
    const realDir = await realpath(dir);
    if (!within(realRoot, realDir)) {
      throw new PathError(`Design folder ${slug} resolves outside ${storageRoot}`);
    }
    return realDir;
  } catch (error) {
    if (isMissing(error)) return path.join(realRoot, slug);
    throw error;
  }
}

/**
 * Resolves an existing file reference against `fromDir` inside `allowedRoot`.
 * Resolves `realpath(allowedRoot)` and `realpath(fromDir)` first so symlinked workspace roots
 * (such as macOS `/var/folders` -> `/private/var/folders` or symlinked worktree roots) work
 * cleanly while still rejecting any escape or outbound symlink.
 */
export async function resolveInsideExisting(
  allowedRoot: string,
  fromDir: string,
  reference: string,
): Promise<string> {
  if (reference.includes("\0")) throw new PathError("Null byte in path reference");
  if (path.isAbsolute(reference)) throw new PathError(`Absolute paths are not allowed: ${reference}`);
  const [realRoot, realFrom] = await Promise.all([realpath(allowedRoot), realpath(fromDir)]);
  if (!within(realRoot, realFrom)) throw new PathError(`${fromDir} is outside ${allowedRoot}`);
  const target = path.resolve(realFrom, reference);
  if (!within(realRoot, target)) throw new PathError(`${reference} is outside ${allowedRoot}`);
  const realTarget = await realpath(target);
  if (!within(realRoot, realTarget)) throw new PathError(`${reference} links outside ${allowedRoot}`);
  return realTarget;
}

/**
 * Resolves a lexical target inside `allowedRoot` when the file may not exist yet (for tracking
 * missing local stylesheets such as `tweaks.css` without throwing false positives on symlinks).
 */
export async function resolveLexicalInside(
  allowedRoot: string,
  fromDir: string,
  reference: string,
): Promise<string> {
  if (reference.includes("\0")) throw new PathError("Null byte in path reference");
  if (path.isAbsolute(reference)) throw new PathError(`Absolute paths are not allowed: ${reference}`);
  const [realRoot, realFrom] = await Promise.all([realpath(allowedRoot), realpath(fromDir)]);
  if (!within(realRoot, realFrom)) throw new PathError(`${fromDir} is outside ${allowedRoot}`);
  const target = path.resolve(realFrom, reference);
  if (!within(realRoot, target)) throw new PathError(`${reference} is outside ${allowedRoot}`);
  return target;
}

/**
 * Prepares and validates a destination path for creating a NEW file exclusively inside `allowedRoot`.
 * Rejects any existing symlink parent segment that leaves `allowedRoot` and rejects unsafe basenames.
 */
export async function resolveInsideForCreate(
  allowedRoot: string,
  subDirs: readonly string[],
  fileName: string,
): Promise<{ dir: string; filePath: string }> {
  if (!fileName || fileName === "." || fileName === ".." || /[\\/\0]/.test(fileName)) {
    throw new PathError(`Invalid file name: ${fileName}`);
  }
  const realRoot = await realpath(allowedRoot);
  let current = realRoot;
  for (const segment of subDirs) {
    if (!segment || segment === "." || segment === ".." || /[\\/\0]/.test(segment)) {
      throw new PathError(`Invalid directory segment: ${segment}`);
    }
    const next = path.join(current, segment);
    if (!within(realRoot, next)) throw new PathError(`${segment} escapes ${allowedRoot}`);
    try {
      const info = await lstat(next);
      if (info.isSymbolicLink()) {
        throw new PathError(`Refusing to create file through symlink directory: ${segment}`);
      }
      if (!info.isDirectory()) {
        throw new PathError(`Expected directory at ${segment}`);
      }
      const realNext = await realpath(next);
      if (!within(realRoot, realNext)) {
        throw new PathError(`${segment} resolves outside ${allowedRoot}`);
      }
      current = realNext;
    } catch (error) {
      if (!isMissing(error)) throw error;
      await mkdir(next);
      const realNext = await realpath(next);
      if (!within(realRoot, realNext)) {
        throw new PathError(`${segment} resolves outside ${allowedRoot}`);
      }
      current = realNext;
    }
  }
  const filePath = path.join(current, fileName);
  if (!within(realRoot, filePath)) throw new PathError(`${fileName} escapes ${allowedRoot}`);
  return { dir: current, filePath };
}

/** Backwards-compatible alias for existing callers/tests. */
export const resolveInside = resolveInsideExisting;
