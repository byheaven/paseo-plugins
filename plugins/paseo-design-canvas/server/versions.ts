import { COMMENTS_FILE } from "../shared/design";
import type { DesignVersion } from "../shared/rpc";
import { type CommandRunner, defaultCommandRunner } from "./github-guard";
import { findDesignMirror, listPushedVersions, readRemoteDesignBundle } from "./github-sync";
import { listKeptVersions, readKeptVersion } from "./history";
import type { DesignLocation } from "./project-designs";
import * as store from "./store";
import { captureDesignSnapshot, installBundleAtomically } from "./sync-bundle";

const MAX_LISTED = 20;
const MAX_PUSHED = 12;

export interface VersionSources {
  location: DesignLocation;
  slug: string;
  /** Other folders of the project that hold the same design from before it had one place. */
  otherFolders: ReadonlyArray<{ storageKey: string; storageRoot: string }>;
  mirror: { repositoryId: string; repoNodeId: string | null } | null;
  paseoHome?: string;
  runner?: CommandRunner;
}

async function findPushed(input: VersionSources) {
  if (!input.mirror) return null;
  return findDesignMirror(input.mirror.repositoryId, input.mirror.repoNodeId, input);
}

/** Older versions of a design that can be brought back, newest first, each content once. */
export async function listDesignVersions(input: VersionSources): Promise<DesignVersion[]> {
  const { slug, location } = input;
  const runner = input.runner ?? defaultCommandRunner;
  const current = await captureDesignSnapshot(location.storageRoot, slug);
  const found: Array<DesignVersion & { digestPrefix: string }> = (
    await listKeptVersions(location.storageRoot, slug)
  ).map(({ id, editedAt, digestPrefix }) => ({ id: `kept:${id}`, editedAt, digestPrefix }));

  for (const folder of input.otherFolders) {
    const other = await captureDesignSnapshot(folder.storageRoot, slug).catch(() => null);
    if (!other || other.designId !== current.designId) continue;
    found.push({
      id: `folder:${folder.storageKey}`,
      editedAt: await store.designUpdatedAt(folder.storageRoot, slug),
      digestPrefix: other.contentDigest.slice(0, 16),
    });
  }

  const mirror = await findPushed(input);
  if (mirror) {
    const pushed = await listPushedVersions(mirror.bareDir, mirror.commit, slug, MAX_PUSHED, runner).catch(() => []);
    const bundles = await Promise.all(
      pushed.map(({ commit }) => readRemoteDesignBundle(mirror.bareDir, commit, slug, runner).catch(() => null)),
    );
    bundles.forEach((bundle, index) => {
      const { commit, editedAt } = pushed[index]!;
      if (!bundle || bundle.designId !== current.designId) return;
      found.push({ id: `pushed:${commit}`, editedAt, digestPrefix: bundle.contentDigest.slice(0, 16) });
    });
  }

  const seen = new Set([current.contentDigest.slice(0, 16)]);
  return found
    .sort((a, b) => b.editedAt - a.editedAt)
    .filter(({ digestPrefix }) => !seen.has(digestPrefix) && seen.add(digestPrefix))
    .slice(0, MAX_LISTED)
    .map(({ id, editedAt }) => ({ id, editedAt }));
}

async function readVersion(input: VersionSources, id: string): Promise<ReadonlyMap<string, Buffer>> {
  const separator = id.indexOf(":");
  const [source, name] = [id.slice(0, separator), id.slice(separator + 1)];
  if (source === "kept") return readKeptVersion(input.location.storageRoot, input.slug, name);
  if (source === "folder") {
    const folder = input.otherFolders.find((item) => item.storageKey === name);
    if (folder) return (await captureDesignSnapshot(folder.storageRoot, input.slug)).files;
  }
  if (source === "pushed") {
    const mirror = await findPushed(input);
    const listed = mirror
      ? await listPushedVersions(mirror.bareDir, mirror.commit, input.slug, MAX_PUSHED, input.runner)
      : [];
    if (mirror && listed.some(({ commit }) => commit === name)) {
      const bundle = await readRemoteDesignBundle(mirror.bareDir, name, input.slug, input.runner);
      if (bundle) return bundle.files;
    }
  }
  throw new Error("This version is no longer available.");
}

/** Makes an older version current again. The version it replaces is kept, and comments stay as they are. */
export async function restoreDesignVersion(input: VersionSources, id: string, now: number): Promise<void> {
  const { storageRoot } = input.location;
  const files = new Map(await readVersion(input, id));
  const current = await captureDesignSnapshot(storageRoot, input.slug);
  const comments = current.files.get(COMMENTS_FILE);
  if (comments) files.set(COMMENTS_FILE, comments);
  else files.delete(COMMENTS_FILE);
  await installBundleAtomically(storageRoot, input.slug, files, {
    mode: "replace-existing",
    expectedExistingDigest: current.contentDigest,
    expectedDesignId: current.designId,
    editedAt: now,
    keepReplaced: { editedAt: await store.designUpdatedAt(storageRoot, input.slug) },
  });
}
