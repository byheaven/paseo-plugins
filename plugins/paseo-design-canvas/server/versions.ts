import path from "node:path";
import { lstat } from "node:fs/promises";
import { COMMENTS_FILE, type CommentsFile, commentsFileSchema } from "../shared/design";
import type { DesignVersion } from "../shared/rpc";
import { type CommandRunner, defaultCommandRunner } from "./github-guard";
import { findDesignMirror, listPushedVersions, readRemoteDesignBundle } from "./github-sync";
import { listKeptVersions, readKeptVersion } from "./history";
import type { DesignLocation } from "./project-designs";
import * as store from "./store";
import { captureDesignSnapshot, computeCanonicalDigest, installBundleAtomically, SHARED_PREFIX } from "./sync-bundle";

const MAX_PUSHED = 12;

export interface VersionSources {
  location: DesignLocation;
  slug: string;
  /** Other folders of the project that have a design under this name, from before it had one place. */
  otherFolders: ReadonlyArray<{ storageKey: string; storageRoot: string }>;
  mirror: { repositoryId: string; repoNodeId: string | null } | null;
  paseoHome?: string;
  runner?: CommandRunner;
}

async function findPushed(input: VersionSources) {
  if (!input.mirror) return null;
  return findDesignMirror(input.mirror.repositoryId, input.mirror.repoNodeId, input);
}

const shorten = (digest: string) => digest.slice(0, 16);

/** The folders that hold the design, the current one first under an empty name. */
async function foldersOf(input: VersionSources) {
  const { slug, location } = input;
  const current = await captureDesignSnapshot(location.storageRoot, slug);
  const folders = [{ name: "", storageRoot: location.storageRoot, snapshot: current }];
  for (const { storageKey, storageRoot } of input.otherFolders) {
    const snapshot = await captureDesignSnapshot(storageRoot, slug).catch(() => null);
    if (snapshot?.designId === current.designId) folders.push({ name: storageKey, storageRoot, snapshot: snapshot! });
  }
  return folders;
}

interface Content {
  /** The digest of everything but the comments. */
  look: string;
  commentIds: readonly string[];
}

function contentOf(files: ReadonlyMap<string, Buffer>): Content {
  const pages = new Map(files);
  pages.delete(COMMENTS_FILE);
  return {
    look: shorten(computeCanonicalDigest(pages)),
    commentIds: (parseComments(files.get(COMMENTS_FILE))?.comments ?? []).map(({ id }) => id),
  };
}

/** A kept version never changes, so each one is read only once. */
const keptContents = new Map<string, Content>();

async function keptContent(storageRoot: string, slug: string, id: string): Promise<Content> {
  const key = [storageRoot, slug, id].join("\0");
  const known = keptContents.get(key) ?? contentOf(await readKeptVersion(storageRoot, slug, id));
  keptContents.set(key, known);
  return known;
}

/** This computer's own version of a design and the older ones that can be brought back, newest first, each once. */
export async function listDesignVersions(
  input: VersionSources,
): Promise<{ current: DesignVersion; versions: DesignVersion[] }> {
  const { slug } = input;
  const runner = input.runner ?? defaultCommandRunner;
  const folders = await foldersOf(input);
  const found: Array<DesignVersion & Content> = [];
  for (const { name, storageRoot, snapshot } of folders) {
    const content = contentOf(snapshot.files);
    const editedAt = await store.designUpdatedAt(storageRoot, slug);
    found.push({ id: `folder:${name}:${shorten(snapshot.contentDigest)}`, editedAt, digest: content.look, ...content });
    for (const { id, editedAt } of await listKeptVersions(storageRoot, slug)) {
      const kept = await keptContent(storageRoot, slug, id).catch(() => null);
      if (kept) found.push({ id: `kept:${name}:${id}`, editedAt, digest: kept.look, ...kept });
    }
  }
  const [current, ...older] = found as [DesignVersion & Content, ...Array<DesignVersion & Content>];

  const mirror = await findPushed(input);
  if (mirror) {
    const pushed = await listPushedVersions(mirror.bareDir, mirror.commit, slug, MAX_PUSHED, runner).catch(() => []);
    const bundles = await Promise.all(
      pushed.map(({ commit }) => readRemoteDesignBundle(mirror.bareDir, commit, slug, runner).catch(() => null)),
    );
    bundles.forEach((bundle, index) => {
      const { commit, editedAt } = pushed[index]!;
      if (!bundle || bundle.designId !== folders[0]!.snapshot.designId) return;
      const content = contentOf(bundle.files);
      older.push({ id: `pushed::${commit}`, editedAt, digest: content.look, ...content });
    });
  }

  // Only versions that would bring something back are listed: another look, or a comment that is gone.
  const looks = new Set([current.look]);
  const comments = new Set(current.commentIds);
  const versions: DesignVersion[] = [];
  for (const { look, commentIds, id, editedAt } of older.sort((a, b) => b.editedAt - a.editedAt)) {
    const missing = commentIds.filter((comment) => !comments.has(comment));
    if (looks.has(look) && missing.length === 0) continue;
    versions.push({ id, editedAt, digest: looks.has(look) ? shorten(`${missing[0]}${look}`) : look });
    looks.add(look);
    for (const comment of missing) comments.add(comment);
  }
  return { current: { id: current.id, editedAt: current.editedAt, digest: current.digest }, versions };
}

async function readVersion(input: VersionSources, id: string): Promise<ReadonlyMap<string, Buffer>> {
  const [source, folderName, version] = id.split(":");
  const folder = (await foldersOf(input)).find(({ name }) => name === folderName);
  if (source === "kept" && folder && version) return readKeptVersion(folder.storageRoot, input.slug, version);
  // The folder is still in use, so it may have moved on from the version that was listed.
  if (source === "folder" && folder && shorten(folder.snapshot.contentDigest) === version) return folder.snapshot.files;
  if (source === "pushed" && version) {
    const mirror = await findPushed(input);
    const listed = mirror
      ? await listPushedVersions(mirror.bareDir, mirror.commit, input.slug, MAX_PUSHED, input.runner)
      : [];
    if (mirror && listed.some(({ commit }) => commit === version)) {
      const bundle = await readRemoteDesignBundle(mirror.bareDir, version, input.slug, input.runner);
      if (bundle) return bundle.files;
    }
  }
  throw new Error("This version is no longer available.");
}

function parseComments(data: Buffer | undefined): CommentsFile | null {
  try {
    return data ? commentsFileSchema.parse(JSON.parse(data.toString("utf8"))) : null;
  } catch {
    return null;
  }
}

/** The current comments, plus those only the older version has. */
function combineComments(currentData: Buffer | undefined, olderData: Buffer | undefined): Buffer | null {
  const older = parseComments(olderData);
  if (!older) return currentData ?? null;
  const current = parseComments(currentData) ?? { version: 1, nextNumber: 1, comments: [] };
  const known = new Set(current.comments.map(({ id }) => id));
  const missing = older.comments.filter(({ id }) => !known.has(id));
  if (missing.length === 0) return currentData ?? null;
  const file: CommentsFile = {
    version: older.version === 2 ? 2 : current.version,
    nextNumber: current.nextNumber + missing.length,
    comments: [
      ...current.comments,
      ...missing.map((comment, index) => ({ ...comment, number: current.nextNumber + index })),
    ],
  };
  return Buffer.from(`${JSON.stringify(file, null, 2)}\n`);
}

/** Makes an older version current again. The version it replaces is kept, and no comment is lost. */
export async function restoreDesignVersion(input: VersionSources, id: string, now: number): Promise<void> {
  const { storageRoot } = input.location;
  const files = new Map(await readVersion(input, id));
  const current = await captureDesignSnapshot(storageRoot, input.slug);
  const comments = combineComments(current.files.get(COMMENTS_FILE), files.get(COMMENTS_FILE));
  if (comments) files.set(COMMENTS_FILE, comments);
  else files.delete(COMMENTS_FILE);
  // Other designs use the shared files as they are now; only the ones that are gone come back.
  for (const name of [...files.keys()].filter((file) => file.startsWith(SHARED_PREFIX))) {
    if (await lstat(path.join(storageRoot, name.slice(SHARED_PREFIX.length))).catch(() => null)) files.delete(name);
  }
  await installBundleAtomically(storageRoot, input.slug, files, {
    mode: "replace-existing",
    expectedExistingDigest: current.contentDigest,
    expectedDesignId: current.designId,
    editedAt: now,
    keepReplaced: { editedAt: await store.designUpdatedAt(storageRoot, input.slug) },
  });
}
