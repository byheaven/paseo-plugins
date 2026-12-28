import { createHash } from "node:crypto";
import { lstat, mkdir, readdir, readFile, realpath, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  CANVAS_FILE,
  type CanvasFile,
  canvasFileSchema,
  COMMENTS_FILE,
  DESIGN_DIR,
  EXTERNAL_DESIGN_DIR,
  HOME_CATALOG_FILE,
  MANIFEST_FILE,
  REPO_AUTH_CACHE_FILE,
  slugSchema,
  storageKeySchema,
} from "../shared/design";
import { DEFAULT_DESIGN_CANVAS_CONFIG, type DesignCanvasConfig } from "../shared/settings";
import { TWEAKS_CSS, TWEAKS_FILE } from "../shared/tweaks";

/** Only explicit shared asset/design-system directories may be installed outside `<storageRoot>/<slug>/`. */
export const ALLOWED_SHARED_TOP_DIRS: ReadonlySet<string> = new Set([
  "systems",
  "shared",
  "assets",
  "tokens",
  "styles",
  "fonts",
  "images",
]);

/** Design manifests and control files that shared dependencies are strictly forbidden from creating or overwriting. */
export const DISALLOWED_SHARED_FILENAMES: ReadonlySet<string> = new Set([
  MANIFEST_FILE.toLowerCase(),
  COMMENTS_FILE.toLowerCase(),
  CANVAS_FILE.toLowerCase(),
  TWEAKS_FILE.toLowerCase(),
  TWEAKS_CSS.toLowerCase(),
  HOME_CATALOG_FILE.toLowerCase(),
  REPO_AUTH_CACHE_FILE.toLowerCase(),
  ".design-canvas-ready.json",
]);

export class PathError extends Error {}

export function resolvePaseoHome(): string {
  const fromEnv = process.env.PASEO_HOME?.trim();
  if (fromEnv) return path.resolve(fromEnv);
  return path.join(os.homedir(), ".paseo");
}

export function resolveExternalBase(
  config: DesignCanvasConfig = DEFAULT_DESIGN_CANVAS_CONFIG,
  paseoHome?: string,
): string {
  const configured = config.externalRoot.trim();
  if (configured) {
    if (configured === "~") return os.homedir();
    if (configured.startsWith("~/")) return path.join(os.homedir(), configured.slice(2));
    return path.resolve(configured);
  }
  return path.join(paseoHome ? path.resolve(paseoHome) : resolvePaseoHome(), EXTERNAL_DESIGN_DIR);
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
  /** The folder belongs to a project, so other workspaces may use it too. */
  shared: boolean;
}

function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

function within(base: string, target: string): boolean {
  const relative = path.relative(base, target);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

/**
 * The checkout `directory` is in and the main checkout of its Git repository, read from disk without running
 * Git. Null outside a repository, in a bare one, and when the home directory itself is the repository.
 */
async function gitCheckout(directory: string): Promise<{ top: string; main: string } | null> {
  const home = await normalizeWorkspacePath(os.homedir());
  for (let current = await normalizeWorkspacePath(directory); ; current = path.dirname(current)) {
    if (current === home) return null;
    const marker = path.join(current, ".git");
    const info = await lstat(marker).catch(() => null);
    if (info?.isDirectory()) return { top: current, main: current };
    if (info?.isFile()) {
      const gitDir = /^gitdir:\s*(.+?)\s*$/m.exec(await readFile(marker, "utf8").catch(() => ""))?.[1];
      if (!gitDir) return null;
      const absolute = path.resolve(current, gitDir);
      const common = (await readFile(path.join(absolute, "commondir"), "utf8").catch(() => "")).trim();
      // A submodule has no commondir and is a project of its own.
      if (!common) return { top: current, main: current };
      const commonDir = await normalizeWorkspacePath(path.resolve(absolute, common));
      if (path.basename(commonDir) !== ".git") return null;
      const root = path.dirname(commonDir);
      return root === home ? null : { top: current, main: root };
    }
    if (path.dirname(current) === current) return null;
  }
}

/**
 * The directory that stands for a workspace's project. `daemonRoot` is what Paseo records, which can be a
 * subdirectory of a repository, or a worktree when it was added outside Paseo. It is ignored when it points into
 * a different repository than the workspace.
 */
export async function projectRootOf(directory: string, daemonRoot?: string | null): Promise<string> {
  const own = await normalizeWorkspacePath(directory);
  const ownRepo = (await gitCheckout(own))?.main ?? null;
  if (!daemonRoot) return ownRepo ?? own;
  const recorded = await normalizeWorkspacePath(daemonRoot);
  if (ownRepo) {
    const checkout = await gitCheckout(recorded);
    return checkout?.main === ownRepo ? path.join(ownRepo, path.relative(checkout.top, recorded)) : ownRepo;
  }
  return within(recorded, own) ? recorded : own;
}

/** Whether a storage folder's own records place it in the project at `projectRoot`. */
async function recordedInProject(
  entry: { workspaceRoot?: string | null; projectRootPath?: string | null },
  projectRoot: string,
): Promise<boolean> {
  const { workspaceRoot, projectRootPath } = entry;
  if (workspaceRoot && (await lstat(workspaceRoot).catch(() => null))) {
    return (await projectRootOf(workspaceRoot, projectRootPath)) === projectRoot;
  }
  return Boolean(projectRootPath) && (await normalizeWorkspacePath(projectRootPath!)) === projectRoot;
}

/**
 * Ensures `storageRoot` itself is not a symlink and resolves strictly inside `trustedParent`
 * (preventing a symlinked `design/` or `<externalBase>/<key>` from hijacking the trust boundary).
 */
export async function assertSafeStorageRoot(storageRoot: string, trustedParent: string): Promise<void> {
  let parentBase: string;
  try {
    parentBase = await realpath(trustedParent);
  } catch (error) {
    if (isMissing(error)) {
      parentBase = path.resolve(trustedParent);
    } else {
      throw error;
    }
  }
  const resolvedCandidate = path.resolve(storageRoot);
  if (!within(parentBase, resolvedCandidate) && !within(path.resolve(trustedParent), resolvedCandidate)) {
    throw new PathError(`Storage root ${storageRoot} escapes trusted root ${trustedParent}`);
  }
  try {
    const info = await lstat(storageRoot);
    if (info.isSymbolicLink()) {
      throw new PathError(`Refusing to use symlinked storage root: ${storageRoot}`);
    }
    if (!info.isDirectory()) {
      throw new PathError(`Storage root is not a directory: ${storageRoot}`);
    }
    const realCandidate = await realpath(storageRoot);
    if (!within(parentBase, realCandidate)) {
      throw new PathError(`Storage root ${storageRoot} resolves outside ${trustedParent}`);
    }
  } catch (error) {
    if (isMissing(error)) return;
    throw error;
  }
}

type CanvasMetaStatus =
  | { status: "missing" }
  | { status: "ok"; data: CanvasFile }
  | { status: "corrupt"; error: string }
  | { status: "unreadable"; error: string };

async function readCanvasMetaStatus(dir: string): Promise<CanvasMetaStatus> {
  const marker = path.join(dir, CANVAS_FILE);
  let text: string;
  try {
    const info = await lstat(marker);
    if (info.isSymbolicLink()) {
      return { status: "unreadable", error: `${marker} is a symbolic link` };
    }
    if (!info.isFile()) {
      return { status: "unreadable", error: `${marker} is not a regular file` };
    }
    text = await readFile(marker, "utf8");
  } catch (error) {
    if (isMissing(error)) return { status: "missing" };
    return { status: "unreadable", error: error instanceof Error ? error.message : String(error) };
  }
  try {
    const parsed = canvasFileSchema.safeParse(JSON.parse(text));
    if (!parsed.success) {
      return { status: "corrupt", error: `${marker} has an invalid schema` };
    }
    return { status: "ok", data: parsed.data };
  } catch (error) {
    return { status: "corrupt", error: `${marker} contains invalid JSON: ${error instanceof Error ? error.message : String(error)}` };
  }
}

function assertMarkerHealthy(status: CanvasMetaStatus): CanvasFile | null {
  if (status.status === "missing") return null;
  if (status.status === "ok") return status.data;
  throw new PathError(status.error);
}

/**
 * Resolves the storage root for a workspace or an orphaned external storageKey.
 *
 * External mode (default):
 * 1. Explicit storageKey -> <externalBase>/<storageKey> (verified non-symlink, readOnly unless bound).
 * 2. Existing external directory matched by workspaceId (survives workspace folder renames).
 * 3. Deterministic external directory for realpath(workspaceRoot) (when matching or new).
 * 4. Legacy <workspaceRoot>/design/ ONLY when <workspaceRoot>/design/canvas.json already exists
 *    (so unrelated repo `design/` folders such as `design/mockups/` are never touched).
 * 5. The project's folder <externalBase>/<key of the project root>, shared by all of its workspaces.
 * With `storageMode: "workspace"`, only <workspaceRoot>/design/ and then 2 apply.
 */
export async function resolveStorageLocation(input: {
  workspaceRoot?: string | null;
  workspaceId?: string | null;
  storageKey?: string | null;
  externalEntries?: readonly ExternalStorageEntry[];
  /** The project directory Paseo records for this workspace, when known. */
  projectRootPath?: string | null;
  config?: DesignCanvasConfig;
  paseoHome?: string;
}): Promise<ResolvedStorage> {
  const config = input.config ?? DEFAULT_DESIGN_CANVAS_CONFIG;
  const externalBase = resolveExternalBase(config, input.paseoHome);

  if (input.storageKey) {
    if (!storageKeySchema.safeParse(input.storageKey).success) {
      throw new PathError(`Invalid storageKey: ${input.storageKey}`);
    }
    const candidate = path.join(externalBase, input.storageKey);
    await assertSafeStorageRoot(candidate, externalBase);
    const meta = assertMarkerHealthy(await readCanvasMetaStatus(candidate));
    const knownRoot = meta?.workspaceRoot ?? null;
    const knownWorkspaceId = meta?.workspaceId ?? null;
    const bound = Boolean(input.workspaceRoot);
    return {
      storageRoot: candidate,
      storageKey: input.storageKey,
      mode: "external",
      readOnly: !bound,
      workspaceRoot: input.workspaceRoot ?? knownRoot,
      workspaceId: input.workspaceId ?? knownWorkspaceId,
      shared: await isProjectFolder(input.storageKey, meta),
    };
  }

  if (!input.workspaceRoot) {
    throw new PathError("Either workspaceRoot or storageKey is required");
  }

  const normalizedRoot = await normalizeWorkspacePath(input.workspaceRoot);
  const projectRoot = await projectRootOf(normalizedRoot, input.projectRootPath);
  const projectKey = externalStorageKey(projectRoot);

  const boundExternal = async (): Promise<ResolvedStorage | null> => {
    if (!input.workspaceId) return null;
    const cached = input.externalEntries?.find((entry) => entry.workspaceId === input.workspaceId);
    const byId = input.externalEntries
      ? cached && { key: cached.key, dir: cached.storageRoot }
      : await findExternalByWorkspaceId(externalBase, input.workspaceId);
    if (!byId) return null;
    await assertSafeStorageRoot(byId.dir, externalBase);
    return {
      storageRoot: byId.dir,
      storageKey: byId.key,
      mode: "external",
      readOnly: false,
      workspaceRoot: normalizedRoot,
      workspaceId: input.workspaceId!,
      shared: byId.key === projectKey,
    };
  };

  if (config.storageMode === "workspace") {
    const legacy = legacyDesignRoot(normalizedRoot);
    await assertSafeStorageRoot(legacy, normalizedRoot);
    // A design from an external folder may have been opened in this workspace, which holds none of its own.
    const bound = (await readCanvasMetaStatus(legacy)).status === "missing" ? await boundExternal() : null;
    if (bound) return bound;
    return {
      storageRoot: legacy,
      storageKey: null,
      mode: "workspace",
      readOnly: false,
      workspaceRoot: normalizedRoot,
      workspaceId: input.workspaceId ?? null,
      shared: false,
    };
  }

  // 1. Check for existing external storage bound to this workspaceId (handles renames/moves).
  const bound = await boundExternal();
  if (bound) return bound;

  // 2. Deterministic external folder for this normalized workspace path.
  const key = externalStorageKey(normalizedRoot);
  const externalDir = path.join(externalBase, key);
  await assertSafeStorageRoot(externalDir, externalBase);
  const extMeta = assertMarkerHealthy(await readCanvasMetaStatus(externalDir));
  let pathKeyCollision = false;
  // Another workspace may have started the project's folder while this one keeps its designs in the repository.
  const legacyFirst = extMeta?.scope === "project" && (await readCanvasMetaStatus(legacyDesignRoot(normalizedRoot))).status !== "missing";
  if (extMeta && !legacyFirst) {
    const recordedRoot = extMeta.workspaceRoot;
    const recordedWsId = extMeta.workspaceId;
    const sameRoot = !recordedRoot || (await normalizeWorkspacePath(recordedRoot)) === normalizedRoot;
    const conflictingWorkspace =
      key !== projectKey && Boolean(input.workspaceId && recordedWsId && recordedWsId !== input.workspaceId);
    if ((sameRoot || (key === projectKey && (await recordedInProject(extMeta, projectRoot)))) && !conflictingWorkspace) {
      return {
        storageRoot: externalDir,
        storageKey: key,
        mode: "external",
        readOnly: false,
        workspaceRoot: normalizedRoot,
        workspaceId: input.workspaceId ?? recordedWsId ?? null,
        shared: key === projectKey,
      };
    }
    pathKeyCollision = true;
  }

  // 3. Legacy workspace `design/` directory ONLY if it explicitly carries `canvas.json`.
  const legacyDir = legacyDesignRoot(normalizedRoot);
  let legacyStatus: CanvasMetaStatus = { status: "missing" };
  try {
    const legacyInfo = await lstat(legacyDir);
    if (!legacyInfo.isSymbolicLink() && legacyInfo.isDirectory()) {
      legacyStatus = await readCanvasMetaStatus(legacyDir);
    }
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
  const legacyMeta = assertMarkerHealthy(legacyStatus);
  if (legacyMeta) {
    await assertSafeStorageRoot(legacyDir, normalizedRoot);
    return {
      storageRoot: legacyDir,
      storageKey: null,
      mode: "workspace",
      readOnly: false,
      workspaceRoot: normalizedRoot,
      workspaceId: input.workspaceId ?? null,
      shared: false,
    };
  }

  // 4. The project's folder, created on first use.
  if (key !== projectKey) {
    const projectDir = path.join(externalBase, projectKey);
    await assertSafeStorageRoot(projectDir, externalBase);
    const projectMeta = assertMarkerHealthy(await readCanvasMetaStatus(projectDir));
    if (!projectMeta || !projectMeta.workspaceRoot || (await recordedInProject(projectMeta, projectRoot))) {
      return {
        storageRoot: projectDir,
        storageKey: projectKey,
        mode: "external",
        readOnly: false,
        workspaceRoot: normalizedRoot,
        workspaceId: input.workspaceId ?? null,
        shared: true,
      };
    }
  }

  // 5. A folder of its own (disambiguated if another workspace owns the path key).
  let finalKey = key;
  if (pathKeyCollision) {
    const disambiguator = input.workspaceId
      ? createHash("sha1").update(input.workspaceId).digest("hex").slice(0, 6)
      : createHash("sha256").update(normalizedRoot).digest("hex").slice(0, 8);
    const baseCandidate = `${key}-${disambiguator}`;
    let candidateKey = baseCandidate;
    for (let suffix = 1; suffix <= 16; suffix++) {
      candidateKey = suffix === 1 ? baseCandidate : `${baseCandidate}-${suffix}`;
      const candidateDir = path.join(externalBase, candidateKey);
      await assertSafeStorageRoot(candidateDir, externalBase);
      const candidateMeta = assertMarkerHealthy(await readCanvasMetaStatus(candidateDir));
      if (!candidateMeta) break;
      const recordedRoot = candidateMeta.workspaceRoot;
      const recordedWsId = candidateMeta.workspaceId;
      const sameRoot = !recordedRoot || (await normalizeWorkspacePath(recordedRoot)) === normalizedRoot;
      const conflictingWorkspace = Boolean(input.workspaceId && recordedWsId && recordedWsId !== input.workspaceId);
      if (sameRoot && !conflictingWorkspace) break;
      if (suffix === 16) {
        throw new PathError(`Unable to allocate non-colliding external storage key for ${normalizedRoot}`);
      }
    }
    finalKey = candidateKey;
  }
  const finalDir = path.join(externalBase, finalKey);
  await assertSafeStorageRoot(finalDir, externalBase);
  return {
    storageRoot: finalDir,
    storageKey: finalKey,
    mode: "external",
    readOnly: false,
    workspaceRoot: normalizedRoot,
    workspaceId: input.workspaceId ?? null,
    shared: finalKey === projectKey,
  };
}

/** A project's folder is the one named after the project's own directory. */
export async function isProjectFolder(
  key: string,
  meta: { scope?: string; workspaceRoot?: string | null; projectRootPath?: string | null } | null,
): Promise<boolean> {
  if (!meta) return false;
  if (meta.scope === "project") return true;
  const root = meta.projectRootPath
    ? await normalizeWorkspacePath(meta.projectRootPath)
    : // A directory that is gone cannot say whether it was a project or one worktree of it.
      meta.workspaceRoot && (await lstat(meta.workspaceRoot).catch(() => null))
      ? await projectRootOf(meta.workspaceRoot)
      : null;
  return root !== null && externalStorageKey(root) === key;
}

export interface ExternalStorageEntry {
  key: string;
  storageRoot: string;
  workspaceId: string | null;
  workspaceRoot: string | null;
  projectId: string | null;
  project: string | null;
  projectRootPath: string | null;
  repositoryId: string | null;
  workspaceName: string | null;
  syncRepositoryIds: string[];
  shared: boolean;
  /** Workspaces recorded as working on a design in this folder. */
  usedBy: string[];
  /** Why `canvas.json` cannot be used; the folder's designs are still listed, with this as their error. */
  markerError: string | null;
}

/** Every storage folder that holds designs of the project at `projectRoot`, its shared folder first. */
export async function listProjectStorages(
  projectRoot: string,
  config: DesignCanvasConfig = DEFAULT_DESIGN_CANVAS_CONFIG,
  paseoHome?: string,
): Promise<ExternalStorageEntry[]> {
  const projectKey = externalStorageKey(projectRoot);
  const usable = (await listExternalStorageEntries(config, paseoHome)).filter((entry) => !entry.markerError);
  const shared = usable.find((entry) => entry.key === projectKey) ?? null;
  const out: ExternalStorageEntry[] = [];
  for (const entry of usable) {
    if (!(await recordedInProject(entry, projectRoot))) continue;
    // Two folders that name different repositories cannot be one project, whatever else they claim.
    if (shared?.repositoryId && entry.repositoryId && entry.repositoryId !== shared.repositoryId) continue;
    out.push(entry);
  }
  return out.sort((a, b) => Number(b.key === projectKey) - Number(a.key === projectKey));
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
    const status = await readCanvasMetaStatus(dir);
    if (status.status === "ok" && status.data.workspaceId === workspaceId) {
      return { key: entry.name, dir };
    }
  }
  return null;
}

export async function listExternalStorageEntries(
  config: DesignCanvasConfig = DEFAULT_DESIGN_CANVAS_CONFIG,
  paseoHome?: string,
): Promise<ExternalStorageEntry[]> {
  const externalBase = resolveExternalBase(config, paseoHome);
  let entries;
  try {
    entries = await readdir(externalBase, { withFileTypes: true });
  } catch (error) {
    if (isMissing(error)) return [];
    throw error;
  }
  const out: ExternalStorageEntry[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    if (!storageKeySchema.safeParse(entry.name).success) continue;
    const dir = path.join(externalBase, entry.name);
    const status = await readCanvasMetaStatus(dir);
    if (status.status === "missing") continue;
    const meta = status.status === "ok" ? status.data : null;
    const syncRepos = new Set<string>();
    for (const s of Object.values(meta?.syncState ?? {})) {
      if (s.repositoryId) syncRepos.add(s.repositoryId.trim().toLowerCase());
    }
    out.push({
      key: entry.name,
      storageRoot: dir,
      workspaceId: meta?.workspaceId ?? null,
      workspaceRoot: meta?.workspaceRoot ?? null,
      projectId: meta?.projectId ?? null,
      project: meta?.project ?? null,
      projectRootPath: meta?.projectRootPath ?? null,
      repositoryId: meta?.repositoryId?.trim().toLowerCase() ?? null,
      workspaceName: meta?.workspaceName ?? null,
      syncRepositoryIds: [...syncRepos],
      shared: await isProjectFolder(entry.name, meta),
      usedBy: Object.keys(meta?.workspaces ?? {}),
      markerError: status.status === "ok" ? null : status.error,
    });
  }
  return out;
}

export function designDir(storageRoot: string, slug: string): string {
  if (!slugSchema.safeParse(slug).success) throw new PathError(`Invalid design slug: ${slug}`);
  return path.join(storageRoot, slug);
}

/** Verifies `storageRoot` itself and `storageRoot/<slug>` are not symlinks escaping bounds. */
export async function assertSafeDesignDir(storageRoot: string, slug: string): Promise<string> {
  const dir = designDir(storageRoot, slug);
  const rootInfo = await lstat(storageRoot);
  if (rootInfo.isSymbolicLink()) {
    throw new PathError(`Refusing to access symlinked storage root: ${storageRoot}`);
  }
  const realRoot = await realpath(storageRoot);
  try {
    const info = await lstat(dir);
    if (info.isSymbolicLink()) {
      throw new PathError(`Refusing to access symlinked design folder: ${slug}`);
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

export async function resolveInsideForCreate(
  allowedRoot: string,
  subDirs: readonly string[],
  fileName: string,
): Promise<{ dir: string; filePath: string; createdDirs: string[] }> {
  if (!fileName || fileName === "." || fileName === ".." || /[\\/\0]/.test(fileName)) {
    throw new PathError(`Invalid file name: ${fileName}`);
  }
  const rootInfo = await lstat(allowedRoot);
  if (rootInfo.isSymbolicLink()) {
    throw new PathError(`Refusing to create file inside symlinked root: ${allowedRoot}`);
  }
  const realRoot = await realpath(allowedRoot);
  let current = realRoot;
  const createdDirs: string[] = [];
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
      let createdByUs = false;
      try {
        await mkdir(next);
        createdByUs = true;
      } catch (mkdirErr) {
        if ((mkdirErr as NodeJS.ErrnoException | null)?.code !== "EEXIST") throw mkdirErr;
        const racedInfo = await lstat(next);
        if (racedInfo.isSymbolicLink() || !racedInfo.isDirectory()) {
          throw new PathError(`Unsafe concurrent path at ${segment}`);
        }
      }
      const realNext = await realpath(next);
      if (!within(realRoot, realNext)) {
        throw new PathError(`${segment} resolves outside ${allowedRoot}`);
      }
      if (createdByUs) createdDirs.push(realNext);
      current = realNext;
    }
  }
  const filePath = path.join(current, fileName);
  if (!within(realRoot, filePath)) throw new PathError(`${fileName} escapes ${allowedRoot}`);
  return { dir: current, filePath, createdDirs };
}

export type InspectedInsidePath =
  | { exists: false; filePath: string }
  | { exists: true; isSymbolicLink: boolean; isFile: boolean; isDirectory: boolean; filePath: string };

/**
 * Walks every path segment under `allowedRoot` with `lstat` + `realpath` containment checks,
 * refusing any symlinked root, intermediate symlink directory, or escape outside `allowedRoot`.
 */
export async function inspectInsideWithoutSymlinks(
  allowedRoot: string,
  segments: readonly string[],
): Promise<InspectedInsidePath> {
  if (segments.length === 0) {
    throw new PathError("Path segments must not be empty");
  }
  for (const segment of segments) {
    if (!segment || segment === "." || segment === ".." || /[\\/\0]/.test(segment)) {
      throw new PathError(`Invalid path segment: ${segment}`);
    }
  }
  const rootInfo = await lstat(allowedRoot);
  if (rootInfo.isSymbolicLink()) {
    throw new PathError(`Refusing to access symlinked root: ${allowedRoot}`);
  }
  const realRoot = await realpath(allowedRoot);
  let current = realRoot;

  for (let i = 0; i < segments.length - 1; i++) {
    const segment = segments[i]!;
    const next = path.join(current, segment);
    if (!within(realRoot, next)) {
      throw new PathError(`${segment} escapes ${allowedRoot}`);
    }
    let info;
    try {
      info = await lstat(next);
    } catch (error) {
      if (isMissing(error)) {
        return { exists: false, filePath: path.join(current, ...segments.slice(i)) };
      }
      throw error;
    }
    if (info.isSymbolicLink()) {
      throw new PathError(`Refusing to traverse symlink directory: ${segment}`);
    }
    if (!info.isDirectory()) {
      throw new PathError(`Expected directory at ${segment}`);
    }
    const realNext = await realpath(next);
    if (!within(realRoot, realNext)) {
      throw new PathError(`${segment} resolves outside ${allowedRoot}`);
    }
    current = realNext;
  }

  const leaf = segments.at(-1)!;
  const target = path.join(current, leaf);
  if (!within(realRoot, target)) {
    throw new PathError(`${leaf} escapes ${allowedRoot}`);
  }
  let leafInfo;
  try {
    leafInfo = await lstat(target);
  } catch (error) {
    if (isMissing(error)) {
      return { exists: false, filePath: target };
    }
    throw error;
  }
  if (leafInfo.isSymbolicLink()) {
    return { exists: true, isSymbolicLink: true, isFile: false, isDirectory: false, filePath: target };
  }
  const realTarget = await realpath(target);
  if (!within(realRoot, realTarget)) {
    throw new PathError(`${leaf} resolves outside ${allowedRoot}`);
  }
  return {
    exists: true,
    isSymbolicLink: false,
    isFile: leafInfo.isFile(),
    isDirectory: leafInfo.isDirectory(),
    filePath: realTarget,
  };
}

export const resolveInside = resolveInsideExisting;
