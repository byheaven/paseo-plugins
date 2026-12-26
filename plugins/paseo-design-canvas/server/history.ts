import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { HISTORY_DIR, MANIFEST_FILE } from "../shared/design";
import { assertSafeDesignDir, designDir, PathError, resolveInsideForCreate } from "./paths";

/** Older versions kept per design; the ones that were pushed also stay in the GitHub history. */
const MAX_KEPT_VERSIONS = 10;
const ENTRY_NAME = /^(\d{13})-([a-f0-9]{16})$/;

export interface KeptVersion {
  id: string;
  editedAt: number;
  /** The first 16 characters of the version's content digest. */
  digestPrefix: string;
}

async function historyDir(storageRoot: string, slug: string): Promise<string> {
  const design = await assertSafeDesignDir(storageRoot, slug);
  return path.join(path.dirname(design), HISTORY_DIR, slug);
}

function entryName(editedAt: number, digest: string): string {
  return `${String(Math.max(0, Math.round(editedAt))).padStart(13, "0")}-${digest.slice(0, 16)}`;
}

export async function listKeptVersions(storageRoot: string, slug: string): Promise<KeptVersion[]> {
  const entries = await readdir(await historyDir(storageRoot, slug), { withFileTypes: true }).catch(() => []);
  return entries
    .flatMap((entry) => {
      const match = entry.isDirectory() ? ENTRY_NAME.exec(entry.name) : null;
      return match ? [{ id: entry.name, editedAt: Number(match[1]), digestPrefix: match[2]! }] : [];
    })
    .sort((a, b) => b.editedAt - a.editedAt);
}

async function keep(
  storageRoot: string,
  slug: string,
  version: { editedAt: number; digest: string },
  place: (target: string) => Promise<void>,
): Promise<void> {
  const dir = await historyDir(storageRoot, slug);
  await mkdir(dir, { recursive: true });
  const kept = await listKeptVersions(storageRoot, slug);
  const same = kept.find((entry) => entry.digestPrefix === version.digest.slice(0, 16));
  if (same) await rm(path.join(dir, same.id), { recursive: true, force: true });
  await place(path.join(dir, entryName(version.editedAt, version.digest)));
  for (const old of (await listKeptVersions(storageRoot, slug)).slice(MAX_KEPT_VERSIONS)) {
    await rm(path.join(dir, old.id), { recursive: true, force: true }).catch(() => {});
  }
}

/** Keeps a design folder that was just moved aside. The folder itself becomes the kept version. */
export function keepFolder(
  storageRoot: string,
  slug: string,
  folder: string,
  version: { editedAt: number; digest: string },
): Promise<void> {
  return keep(storageRoot, slug, version, (target) => rename(folder, target));
}

/** Keeps a version that is not on disk here, such as one another computer pushed. */
export function keepFiles(
  storageRoot: string,
  slug: string,
  files: ReadonlyMap<string, Buffer>,
  version: { editedAt: number; digest: string },
): Promise<void> {
  return keep(storageRoot, slug, version, async (target) => {
    const staging = `${target}.${randomBytes(4).toString("hex")}.tmp`;
    try {
      await mkdir(staging);
      for (const [name, data] of files) {
        const segments = name.split("/");
        const { filePath } = await resolveInsideForCreate(staging, segments.slice(0, -1), segments.at(-1)!);
        await writeFile(filePath, data, { flag: "wx" });
      }
      await rename(staging, target);
    } catch (error) {
      await rm(staging, { recursive: true, force: true }).catch(() => {});
      throw error;
    }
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
