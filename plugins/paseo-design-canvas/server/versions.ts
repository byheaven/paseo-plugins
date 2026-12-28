import path from "node:path";
import { lstat, readFile } from "node:fs/promises";
import { COMMENTS_FILE, type CommentsFile, commentsVersion } from "../shared/design";
import type { DesignVersion } from "../shared/rpc";
import { type CommandRunner, defaultCommandRunner } from "./github-guard";
import { findDesignMirror, listPushedVersions, readRemoteDesignBundle } from "./github-sync";
import { readAuthors } from "./authors";
import { keptContent, listKeptVersions, readKeptVersion } from "./history";
import type { DesignLocation } from "./project-designs";
import * as store from "./store";
import { captureDesignSnapshot, type DesignSnapshot, installBundleAtomically, SHARED_PREFIX } from "./sync-bundle";
import { contentOf, parseComments, type VersionContent } from "./version-content";

const MAX_PUSHED = 12;

export interface VersionSources {
  location: DesignLocation;
  slug: string;
  /** Other folders of the project that have a design under this name, from before it had one place. */
  otherFolders: ReadonlyArray<{ storageKey: string; storageRoot: string }>;
  mirror: { repositoryId: string; repoNodeId: string | null } | null;
  /** A chat's title as it is now; the one from when it made a version is used when there is none. */
  titlesOf?: (agentIds: string[]) => Promise<Map<string, string | null>>;
  paseoHome?: string;
  runner?: CommandRunner;
}

async function findPushed(input: VersionSources) {
  if (!input.mirror) return null;
  return findDesignMirror(input.mirror.repositoryId, input.mirror.repoNodeId, input);
}

const shorten = (digest: string) => digest.slice(0, 16);

interface Folder {
  name: string;
  storageRoot: string;
  /** Null when an agent left the design unreadable, which is when its older versions are needed most. */
  snapshot: DesignSnapshot | null;
}

/** The folders that hold the design, the current one first under an empty name, and which design it is. */
async function foldersOf(input: VersionSources): Promise<{ folders: [Folder, ...Folder[]]; designId: string | null }> {
  const { slug, location } = input;
  const snapshot = await captureDesignSnapshot(location.storageRoot, slug).catch(() => null);
  const folders: [Folder, ...Folder[]] = [{ name: "", storageRoot: location.storageRoot, snapshot }];
  const designId = snapshot ? snapshot.designId : await lastKnownId(location.storageRoot, slug);
  for (const { storageKey, storageRoot } of input.otherFolders) {
    const other = await captureDesignSnapshot(storageRoot, slug).catch(() => null);
    if (other?.designId === designId) folders.push({ name: storageKey, storageRoot, snapshot: other });
  }
  return { folders, designId };
}

async function lastKnownId(storageRoot: string, slug: string): Promise<string | null> {
  for (const { id } of await listKeptVersions(storageRoot, slug)) {
    const content = await keptContent(storageRoot, slug, id);
    if (content) return content.designId;
  }
  return null;
}

function contentOrNull(slug: string, files: ReadonlyMap<string, Buffer> | undefined): VersionContent | null {
  try {
    return files ? contentOf(slug, files) : null;
  } catch {
    return null;
  }
}

/** This computer's own version of a design and the older ones that can be brought back, newest first, each once. */
export async function listDesignVersions(
  input: VersionSources,
): Promise<{ current: DesignVersion; versions: DesignVersion[] }> {
  const { slug } = input;
  const runner = input.runner ?? defaultCommandRunner;
  const { folders, designId } = await foldersOf(input);
  /** `digest` covers the whole version, comments included. */
  const older: Array<DesignVersion & VersionContent> = [];
  const add = (version: DesignVersion, content: VersionContent | null) => {
    if (content && content.designId === designId) older.push({ ...version, ...content });
  };
  for (const { name, storageRoot, snapshot } of folders) {
    if (name && snapshot) {
      const digest = shorten(snapshot.contentDigest);
      const editedAt = await store.designUpdatedAt(storageRoot, slug);
      add({ id: `folder:${name}:${digest}`, editedAt, digest, contentDigest: digest }, contentOrNull(slug, snapshot.files));
    }
    for (const { id, editedAt, digestPrefix } of await listKeptVersions(storageRoot, slug)) {
      add({ id: `kept:${name}:${id}`, editedAt, digest: digestPrefix, contentDigest: digestPrefix }, await keptContent(storageRoot, slug, id));
    }
  }

  const mirror = await findPushed(input);
  if (mirror) {
    const pushed = await listPushedVersions(mirror.bareDir, mirror.commit, slug, MAX_PUSHED, runner).catch(() => []);
    const bundles = await Promise.all(
      pushed.map(({ commit }) => readRemoteDesignBundle(mirror.bareDir, commit, slug, runner).catch(() => null)),
    );
    bundles.forEach((bundle, index) => {
      const { commit, editedAt } = pushed[index]!;
      if (!bundle) return;
      const shortDigest = shorten(bundle.contentDigest);
      add({ id: `pushed::${commit}`, editedAt, digest: shortDigest, contentDigest: shortDigest }, contentOrNull(slug, bundle.files));
    });
  }

  // Only versions that would bring something back are listed: another look, or a comment that is gone.
  const [{ storageRoot, snapshot }] = folders;
  const now = contentOrNull(slug, snapshot?.files);
  const listed = new Map(now ? [[now.look, new Set(now.commentIds)]] : []);
  const looks = new Set(older.map(({ look }) => look));
  if (now) looks.add(now.look);
  const madeBy = await madeByLook(input, folders, looks);
  const versions: DesignVersion[] = [];
  for (const { look, commentIds, id, editedAt, digest, contentDigest } of older.sort((a, b) => b.editedAt - a.editedAt)) {
    const known = listed.get(look);
    if (known && commentIds.every((comment) => known.has(comment))) continue;
    // The look alone tells whether another computer has the same version, unless the comments are the difference.
    versions.push({
      id,
      editedAt,
      digest: known ? digest : look,
      ...(contentDigest ? { contentDigest } : {}),
      ...madeBy(look),
    });
    listed.set(look, new Set([...(known ?? now?.commentIds ?? []), ...commentIds]));
  }
  const currentShortDigest = snapshot && now ? shorten(snapshot.contentDigest) : null;
  const current = {
    id: currentShortDigest ? `folder::${currentShortDigest}` : "folder::",
    editedAt: await store.designUpdatedAt(storageRoot, slug),
    digest: now?.look ?? (snapshot ? shorten(snapshot.contentDigest) : "unreadable"),
    ...(currentShortDigest ? { contentDigest: currentShortDigest } : {}),
    ...(now ? madeBy(now.look) : {}),
  };
  return { current, versions };
}

/** What made each version, by its look. */
async function madeByLook(
  { slug, titlesOf }: VersionSources,
  folders: readonly Folder[],
  looks: Set<string>,
): Promise<(look: string) => Pick<DesignVersion, "madeBy">> {
  const authors = new Map((await Promise.all(folders.map(({ storageRoot }) => readAuthors(storageRoot, slug)))).flatMap((known) => [...known]));
  const chats = new Set<string>();
  for (const look of looks) {
    const author = authors.get(look);
    if (author?.kind === "chat") chats.add(author.agentId);
  }
  const titles = await titlesOf?.([...chats]);
  return (look) => {
    const author = authors.get(look);
    if (author?.kind === "sync") return { madeBy: { kind: "sync" } };
    const title = author && (titles?.get(author.agentId) ?? author.title);
    return title ? { madeBy: { kind: "chat", title } } : {};
  };
}

async function readVersion(input: VersionSources, id: string): Promise<ReadonlyMap<string, Buffer>> {
  const [source, folderName, version] = id.split(":");
  const folder = (await foldersOf(input)).folders.find(({ name }) => name === folderName);
  if (source === "kept" && folder && version) return readKeptVersion(folder.storageRoot, input.slug, version);
  // The folder is still in use, so it may have moved on from the version that was listed.
  if (source === "folder" && folder?.snapshot && shorten(folder.snapshot.contentDigest) === version) return folder.snapshot.files;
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

/** The current comments, plus those only the older version has. */
function combineComments(currentData: Buffer | undefined, olderData: Buffer | undefined): Buffer | null {
  const older = parseComments(olderData);
  if (!older) return currentData ?? null;
  const current = parseComments(currentData) ?? { version: 1, nextNumber: 1, comments: [] };
  const known = new Set(current.comments.map(({ id }) => id));
  const missing = older.comments.filter(({ id }) => !known.has(id));
  if (missing.length === 0) return currentData ?? null;
  const comments = [
    ...current.comments,
    ...missing.map((comment, index) => ({ ...comment, number: current.nextNumber + index })),
  ];
  const file: CommentsFile = {
    version: commentsVersion(comments),
    nextNumber: current.nextNumber + missing.length,
    comments,
  };
  return Buffer.from(`${JSON.stringify(file, null, 2)}\n`);
}

/** Makes an older version current again. The version it replaces is kept, and no comment is lost. */
export async function restoreDesignVersion(input: VersionSources, id: string, now: number): Promise<void> {
  const { storageRoot } = input.location;
  const files = new Map(await readVersion(input, id));
  const current = await captureDesignSnapshot(storageRoot, input.slug).catch(() => null);
  const currentComments =
    current?.files.get(COMMENTS_FILE) ??
    (await readFile(path.join(storageRoot, input.slug, COMMENTS_FILE)).catch(() => undefined));
  const comments = combineComments(currentComments, files.get(COMMENTS_FILE));
  if (comments) files.set(COMMENTS_FILE, comments);
  else files.delete(COMMENTS_FILE);
  // Other designs use the shared files as they are now; only the ones that are gone come back.
  for (const name of [...files.keys()].filter((file) => file.startsWith(SHARED_PREFIX))) {
    if (await lstat(path.join(storageRoot, name.slice(SHARED_PREFIX.length))).catch(() => null)) files.delete(name);
  }
  await installBundleAtomically(storageRoot, input.slug, files, {
    mode: "replace-existing",
    ...(current ? { expectedExistingDigest: current.contentDigest, expectedDesignId: current.designId } : {}),
    editedAt: now,
    keepReplaced: { editedAt: await store.designUpdatedAt(storageRoot, input.slug) },
  });
}
