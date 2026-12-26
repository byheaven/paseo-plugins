import { randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import path from "node:path";
import { HISTORY_DIR, MANIFEST_FILE } from "../shared/design";
import { assertSafeDesignDir, designDir, inspectInsideWithoutSymlinks, PathError, resolveInsideForCreate } from "./paths";
import * as store from "./store";
import { contentOf, type VersionContent } from "./version-content";

/** Older versions kept of each design; the ones kept longest ago make room for new ones. */
export const MAX_KEPT_VERSIONS = 30;
const ENTRY_NAME = /^(\d{13})-([a-f0-9]{16})$/;
const DISCARDED = /^\.discarded-[a-f0-9]{8}$/;

export interface KeptVersion {
  id: string;
  editedAt: number;
  /** When this content was last kept, which can be long after it was edited. */
  keptAt: number;
  /** The first 16 characters of the version's content digest. */
  digestPrefix: string;
}

export async function historyDir(storageRoot: string, slug: string, options?: { create: boolean }): Promise<string> {
  const root = path.dirname(await assertSafeDesignDir(storageRoot, slug));
  const dir = path.join(root, HISTORY_DIR, slug);
  if (options?.create) {
    const inspected = await inspectInsideWithoutSymlinks(root, [HISTORY_DIR, slug]);
    if (inspected.exists && !inspected.isDirectory) throw new PathError(`Refusing to keep versions in ${dir}: not a folder.`);
    await mkdir(dir, { recursive: true });
    // Designs can live inside a repository, where these copies must not show up as changes.
    await writeFile(path.join(root, HISTORY_DIR, ".gitignore"), "*\n", { flag: "wx" }).catch(() => {});
  }
  return dir;
}

function entryName(editedAt: number, digest: string): string {
  return `${String(Math.max(0, Math.round(editedAt))).padStart(13, "0")}-${digest.slice(0, 16)}`;
}

export async function listKeptVersions(storageRoot: string, slug: string): Promise<KeptVersion[]> {
  const dir = await historyDir(storageRoot, slug);
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  const versions = await Promise.all(
    entries.map(async (entry): Promise<KeptVersion | null> => {
      const match = entry.isDirectory() ? ENTRY_NAME.exec(entry.name) : null;
      const info = match && (await stat(path.join(dir, entry.name)).catch(() => null));
      if (!match || !info) return null;
      return { id: entry.name, editedAt: Number(match[1]), keptAt: info.mtimeMs, digestPrefix: match[2]! };
    }),
  );
  return versions.filter((version) => version !== null).sort((a, b) => b.editedAt - a.editedAt);
}

/** Renamed first, so a version is never found half deleted. */
async function discard(dir: string, ids: readonly string[]): Promise<void> {
  try {
    for (const id of ids) await rename(path.join(dir, id), path.join(dir, `.discarded-${randomBytes(4).toString("hex")}`));
    for (const name of await readdir(dir)) {
      if (DISCARDED.test(name)) await rm(path.join(dir, name), { recursive: true, force: true });
    }
  } catch (error) {
    // Tried again with the next version; it must not undo what the caller just did.
    console.warn("[design-canvas] Could not remove old versions:", error);
  }
}

function keep(
  storageRoot: string,
  slug: string,
  version: { editedAt: number; digest: string },
  place: (target: string) => Promise<void>,
  replaces: (newest: KeptVersion) => Promise<boolean> = async () => false,
): Promise<void> {
  return store.withDesignLock(storageRoot, slug, async () => {
    const dir = await historyDir(storageRoot, slug, { create: true });
    const kept = (await listKeptVersions(storageRoot, slug)).sort((a, b) => b.keptAt - a.keptAt);
    const target = path.join(dir, entryName(version.editedAt, version.digest));
    const same = kept.find(({ digestPrefix }) => version.digest.startsWith(digestPrefix));
    const outdated: string[] = [];
    let entry = target;
    if (!same) {
      if (kept[0] && (await replaces(kept[0]))) outdated.push(kept[0].id);
      await place(target);
    } else if (version.editedAt > same.editedAt) {
      await rename(path.join(dir, same.id), target);
    } else {
      entry = path.join(dir, same.id);
    }
    const now = new Date();
    await utimes(entry, now, now).catch(() => {});
    const others = kept.filter((other) => other !== same && !outdated.includes(other.id));
    await discard(dir, [...outdated, ...others.slice(MAX_KEPT_VERSIONS - 1).map(({ id }) => id)]);
  });
}

async function writeFiles(folder: string, files: Iterable<readonly [string, Buffer]>): Promise<void> {
  for (const [name, data] of files) {
    const segments = name.split("/");
    const { filePath } = await resolveInsideForCreate(folder, segments.slice(0, -1), segments.at(-1)!);
    await writeFile(filePath, data, { flag: "wx" });
  }
}

/** Keeps a design folder that was just moved aside, with the shared files it used at the time. */
export function keepFolder(
  storageRoot: string,
  slug: string,
  folder: string,
  version: { editedAt: number; digest: string; files?: ReadonlyMap<string, Buffer> },
): Promise<void> {
  return keep(storageRoot, slug, version, async (target) => {
    await rm(path.join(folder, ".shared"), { recursive: true, force: true });
    await writeFiles(folder, [...(version.files ?? [])].filter(([name]) => name.startsWith(".shared/")));
    await rename(folder, target);
  });
}

/** Keeps a version that is not on disk here, such as one another computer pushed. */
export function keepFiles(
  storageRoot: string,
  slug: string,
  files: ReadonlyMap<string, Buffer>,
  version: { editedAt: number; digest: string },
  replaces?: (newest: KeptVersion) => Promise<boolean>,
): Promise<void> {
  const place = async (target: string) => {
    const staging = `${target}.${randomBytes(4).toString("hex")}.tmp`;
    try {
      await mkdir(staging);
      await writeFiles(staging, files);
      await rename(staging, target);
    } catch (error) {
      await rm(staging, { recursive: true, force: true }).catch(() => {});
      throw error;
    }
  };
  return keep(storageRoot, slug, version, place, replaces);
}

/** Keeps a design as it is now, before something changes it. Takes the place of a version it only adds comments to. */
export async function keepSnapshot(
  storageRoot: string,
  slug: string,
  snapshot: { files: ReadonlyMap<string, Buffer>; contentDigest: string },
): Promise<void> {
  const now = contentOf(slug, snapshot.files);
  const version = { editedAt: await store.designUpdatedAt(storageRoot, slug), digest: snapshot.contentDigest };
  await keepFiles(storageRoot, slug, snapshot.files, version, async ({ id }) => {
    const before = await keptContent(storageRoot, slug, id);
    if (before?.look !== now.look || before.shared !== now.shared) return false;
    return before.commentIds.every((comment) => now.commentIds.includes(comment));
  });
}

/** Reads a kept version back as the portable files a design is installed from. */
export async function readKeptVersion(storageRoot: string, slug: string, id: string): Promise<Map<string, Buffer>> {
  if (!ENTRY_NAME.test(id)) throw new PathError(`Invalid version: ${id}`);
  designDir(storageRoot, slug);
  const root = path.join(await historyDir(storageRoot, slug), id);
  const files = new Map<string, Buffer>();
  const collect = async (dir: string, prefix: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const name = `${prefix}${entry.name}`;
      if (entry.isDirectory() && (!entry.name.startsWith(".") || name === ".shared")) {
        await collect(path.join(dir, entry.name), `${name}/`);
      } else if (entry.isFile() && entry.name !== ".DS_Store" && !entry.name.endsWith(".tmp")) {
        files.set(name, await readFile(path.join(dir, entry.name)));
      }
    }
  };
  await collect(root, "");
  if (!files.has(MANIFEST_FILE)) throw new Error("This version is no longer kept.");
  return files;
}

/** A kept version never changes, so each one is read only once. */
const contents = new Map<string, VersionContent>();

/** What a kept version holds, or null when it is not a whole design. */
export async function keptContent(storageRoot: string, slug: string, id: string): Promise<VersionContent | null> {
  const key = [storageRoot, slug, id].join("\0");
  const known = contents.get(key);
  if (known) return known;
  try {
    const content = contentOf(slug, await readKeptVersion(storageRoot, slug, id));
    contents.set(key, content);
    return content;
  } catch {
    return null;
  }
}
