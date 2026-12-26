import { COMMENTS_FILE, type CommentsFile, commentsFileSchema, MANIFEST_FILE } from "../shared/design";
import { computeCanonicalDigest, parseRemoteDesignBundle, SHARED_PREFIX } from "./sync-bundle";

/** What going back to a version would bring back. */
export interface VersionContent {
  designId: string | null;
  /** The digest of what the pages show: no comments, and no record of which code they were last compared with. */
  look: string;
  /** The digest of the files it shares with other designs. */
  shared: string;
  commentIds: readonly string[];
}

export function parseComments(data: Buffer | undefined): CommentsFile | null {
  try {
    return data ? commentsFileSchema.parse(JSON.parse(data.toString("utf8"))) : null;
  } catch {
    return null;
  }
}

/** Throws when the files are not a whole design. */
export function contentOf(slug: string, files: ReadonlyMap<string, Buffer>): VersionContent {
  const { designId, manifest } = parseRemoteDesignBundle(slug, files);
  const { living: _living, livingScopes: _scopes, ...shown } = manifest;
  // Going back leaves the files shared with other designs as they are now, so they are not part of the look.
  const isShared = ([name]: [string, Buffer]) => name.startsWith(SHARED_PREFIX);
  const pages = new Map([...files].filter((file) => !isShared(file)));
  pages.delete(COMMENTS_FILE);
  pages.set(MANIFEST_FILE, Buffer.from(JSON.stringify(shown)));
  return {
    designId,
    look: computeCanonicalDigest(pages).slice(0, 16),
    shared: computeCanonicalDigest(new Map([...files].filter(isShared))),
    commentIds: (parseComments(files.get(COMMENTS_FILE))?.comments ?? []).map(({ id }) => id),
  };
}
