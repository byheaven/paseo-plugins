import type { CanvasFile } from "../shared/design";
import type { DesignCanvasConfig } from "../shared/settings";
import {
  type ExternalStorageEntry,
  listExternalStorageEntries,
  listProjectStorages,
  projectRootOf,
  type ResolvedStorage,
} from "./paths";
import * as store from "./store";

/** When a workspace last used a design, or the canvas at all without a slug; 0 when it never did. */
export function useOf(canvas: CanvasFile | null, workspaceId: string, slug?: string): number {
  const use = canvas?.workspaces?.[workspaceId];
  return (slug ? use?.designs[slug]?.lastAt : use?.at) ?? 0;
}

export interface DesignLocation {
  storageRoot: string;
  storageKey: string | null;
  shared: boolean;
}

interface Found extends DesignLocation {
  designId: string | null;
  updatedAt: number;
}

async function findDesign(location: DesignLocation, slug: string): Promise<Found | null> {
  const { manifest } = await store.readManifest(location.storageRoot, slug).catch(() => ({ manifest: null }));
  if (!manifest) return null;
  return {
    storageRoot: location.storageRoot,
    storageKey: location.storageKey,
    shared: location.shared,
    designId: manifest.designId ?? null,
    updatedAt: await store.designUpdatedAt(location.storageRoot, slug),
  };
}

/** Every folder of a project that has a design under this name, the workspace's own first. */
export async function findProjectDesigns(
  own: DesignLocation,
  slug: string,
  workspace: { directory: string; projectRootPath?: string | null },
  config: DesignCanvasConfig,
  paseoHome?: string,
): Promise<Found[]> {
  const projectRoot = await projectRootOf(workspace.directory, workspace.projectRootPath);
  const others = (await listProjectStorages(projectRoot, config, paseoHome)).filter(
    (entry) => entry.storageRoot !== own.storageRoot,
  );
  const places: DesignLocation[] = [own, ...others.map(locationOf)];
  return (await Promise.all(places.map((place) => findDesign(place, slug)))).filter((found) => found !== null);
}

export function locationOf(entry: ExternalStorageEntry): DesignLocation {
  return { storageRoot: entry.storageRoot, storageKey: entry.key, shared: entry.shared };
}

/**
 * Points a workspace's storage at the folder that holds the current version of a design. A project can
 * still hold one design in several folders from before designs belonged to the project; the newest counts.
 */
export async function locateDesign(
  own: ResolvedStorage,
  slug: string,
  workspace: { directory: string; projectRootPath?: string | null },
  config: DesignCanvasConfig,
  paseoHome?: string,
): Promise<ResolvedStorage> {
  if (own.mode !== "external") return own;
  const found = await findProjectDesigns(own, slug, workspace, config, paseoHome);
  const first = found[0];
  if (!first) return own;
  const same = found.filter((item) => item.designId === first.designId);
  const current = same.reduce((newest, item) => (item.updatedAt > newest.updatedAt ? item : newest));
  return { ...own, storageRoot: current.storageRoot, storageKey: current.storageKey, shared: current.shared };
}

/** Whether agents of a workspace get the design tools and the canvas pill. */
export async function workspaceIsActive(
  own: ResolvedStorage,
  workspaceId: string | null,
  config: DesignCanvasConfig,
  entries?: readonly ExternalStorageEntry[],
): Promise<boolean> {
  if (store.workspaceUsesCanvas(await store.readCanvasFileStrict(own.storageRoot), workspaceId, own.shared)) return true;
  // The design it works on can live in a folder from before designs belonged to the project.
  return Boolean(workspaceId) && (entries ?? await listExternalStorageEntries(config)).some((entry) => entry.usedBy.includes(workspaceId!));
}

export interface ProjectDesign extends Found {
  slug: string;
  title: string;
}

/** The project's designs, each one once: its newest version, under the name the workspace's own folder gives it. */
export async function listProjectDesigns(
  own: ResolvedStorage,
  workspace: { directory: string; projectRootPath?: string | null },
  config: DesignCanvasConfig,
  paseoHome?: string,
): Promise<ProjectDesign[]> {
  const projectRoot = await projectRootOf(workspace.directory, workspace.projectRootPath);
  const entries = own.mode === "external" ? await listProjectStorages(projectRoot, config, paseoHome) : [];
  const places: DesignLocation[] = [
    own,
    ...entries.filter((entry) => entry.storageRoot !== own.storageRoot).map(locationOf),
  ];
  const byName = new Map<string, ProjectDesign>();
  const nameOfId = new Map<string, string>();
  for (const place of places) {
    for (const slug of await store.listSlugs(place.storageRoot)) {
      const { manifest } = await store.readManifest(place.storageRoot, slug);
      const designId = manifest?.designId ?? null;
      const updatedAt = await store.designUpdatedAt(place.storageRoot, slug);
      const name = (designId && nameOfId.get(designId)) || slug;
      const known = byName.get(name);
      if (known && (known.designId !== designId || known.updatedAt >= updatedAt)) continue;
      byName.set(name, {
        slug,
        title: manifest?.title ?? slug,
        storageRoot: place.storageRoot,
        storageKey: place.storageKey,
        shared: place.shared,
        designId,
        updatedAt,
      });
      if (designId) nameOfId.set(designId, name);
    }
  }
  return [...byName.values()].sort((a, b) => a.slug.localeCompare(b.slug));
}
