import { lstat } from "node:fs/promises";
import type { DesignCanvasConfig } from "../shared/settings";
import { announceHomeChange } from "./events";
import { type CommandRunner, defaultCommandRunner } from "./github-guard";
import { type CachedRemoteRepoIndex, readCachedRemoteRepoIndex, syncWorkspaceDesigns } from "./github-sync";
import {
  authorizeRegisteredRepo,
  type AuthorizedProjectRepo,
  buildProjectRegistry,
  refreshHomeRemoteRepos,
} from "./home-index";
import { type ExternalStorageEntry, listProjectStorages, projectRootOf, resolvePaseoHome, resolveStorageLocation } from "./paths";
import * as store from "./store";
import { currentContentDigest } from "./sync-bundle";
import type { PaseoApi } from "./workspace";

interface SyncContext {
  config: DesignCanvasConfig;
  getConfig: () => DesignCanvasConfig;
  paseoHome: string;
  runner: CommandRunner;
  now: () => number;
}

async function isDirectory(directory: string | null): Promise<boolean> {
  const info = directory ? await lstat(directory).catch(() => null) : null;
  return Boolean(info?.isDirectory());
}

/** The folders of a project that may sync with its repository: none that another repository has a claim on. */
async function syncedFolders(projectRoot: string, repositoryId: string, ctx: SyncContext): Promise<ExternalStorageEntry[]> {
  return (await listProjectStorages(projectRoot, ctx.config, ctx.paseoHome)).filter((entry) =>
    [entry.repositoryId, ...entry.syncRepositoryIds].every((id) => id === null || id === repositoryId),
  );
}

interface FolderContent {
  storageRoot: string;
  digests: Map<string, string | null>;
  designIds: Map<string, string | null>;
}

async function readFolder(storageRoot: string): Promise<FolderContent> {
  const digests = new Map<string, string | null>();
  const designIds = new Map<string, string | null>();
  for (const slug of await store.listSlugs(storageRoot)) {
    digests.set(slug, await currentContentDigest(storageRoot, slug).catch(() => null));
    designIds.set(slug, (await store.readManifest(storageRoot, slug)).manifest?.designId ?? null);
  }
  return { storageRoot, digests, designIds };
}

/**
 * Brings a project's folders in line with its repository, so every computer has every design. Designs that are
 * new here go into the project's own folder. Returns whether anything changed on this computer.
 */
async function syncProject(
  { project, repo }: AuthorizedProjectRepo,
  index: CachedRemoteRepoIndex,
  ctx: SyncContext,
): Promise<boolean> {
  const root = project.rootPath;
  if (!root || !(await isDirectory(root))) return false;
  const shared = await resolveStorageLocation({
    workspaceRoot: root,
    projectRootPath: root,
    config: ctx.config,
    paseoHome: ctx.paseoHome,
  });
  // Designs kept inside the repository's own working tree only change when somebody asks for it.
  if (shared.mode !== "external") return false;

  const projectRoot = await projectRootOf(root, root);
  const entries = await syncedFolders(projectRoot, repo.repositoryId, ctx);
  const folders = await Promise.all(entries.map(async (entry) => ({ entry, ...(await readFolder(entry.storageRoot)) })));
  const others = folders.filter((folder) => folder.storageRoot !== shared.storageRoot);
  const isHeldElsewhere = (slug: string, designId: string | null) =>
    others.some(({ digests, designIds }) =>
      designId ? [...designIds.values()].includes(designId) : digests.has(slug) && !designIds.get(slug),
    );
  const remote = new Map(index.designs.map((design) => [design.slug, design]));

  let changed = false;
  const sync = async (storageRoot: string, entry: ExternalStorageEntry | null, allowPullNew: boolean) => {
    const own = entry && !entry.shared && (await isDirectory(entry.workspaceRoot)) ? entry : null;
    const { results } = await syncWorkspaceDesigns({
      storageRoot,
      workspaceRoot: own?.workspaceRoot ?? root,
      workspaceId: own?.workspaceId ?? null,
      config: ctx.config,
      getConfig: ctx.getConfig,
      allowPullNew,
      isHeldElsewhere,
      automatic: true,
      expectedRepositoryId: repo.repositoryId,
      paseoHome: ctx.paseoHome,
      runner: ctx.runner,
      now: ctx.now,
    });
    changed ||= results.some(({ action }) => action === "pulled" || action === "pushed");
  };

  for (const { entry, storageRoot, digests } of others) {
    const differs = [...digests].some(([slug, digest]) => digest !== (remote.get(slug)?.contentDigest ?? null));
    if (differs) await sync(storageRoot, entry, false);
  }

  const own = folders.find((folder) => folder.storageRoot === shared.storageRoot);
  if (!own && (await store.isInitialized(shared.storageRoot))) return changed;
  const canvas = own ? await store.readCanvasFileStrict(own.storageRoot) : null;
  const missing = [...remote.values()].some(
    ({ slug, designId, error }) =>
      !error &&
      !own?.digests.has(slug) &&
      !canvas?.removed?.[slug] &&
      !canvas?.syncState?.[slug] &&
      !isHeldElsewhere(slug, designId),
  );
  const differs = [...(own?.digests ?? [])].some(
    ([slug, digest]) => digest !== (remote.get(slug)?.contentDigest ?? null),
  );
  if (missing || differs) await sync(shared.storageRoot, own?.entry ?? null, true);
  return changed;
}

interface HomeSyncOptions {
  getConfig: () => DesignCanvasConfig;
  getReadyConfig: () => Promise<DesignCanvasConfig>;
  paseoHome?: string;
  runner?: CommandRunner;
  now?: () => number;
}

let running: Promise<unknown> = Promise.resolve();
let queued = false;

/** Checks GitHub in the background and tells clients when their list is out of date. Never blocks a listing. */
export function syncHomeInBackground(paseo: PaseoApi, options: HomeSyncOptions): void {
  if (queued) return;
  queued = true;
  void syncHome(paseo, options).catch((error: unknown) => console.warn("[design-canvas] Background sync failed:", error));
}

/** Checks GitHub, brings this computer's designs in line with it, and says what it found. */
export function syncHome(
  paseo: PaseoApi,
  options: HomeSyncOptions & { repositoryId?: string; force?: boolean },
): Promise<Awaited<ReturnType<typeof refreshHomeRemoteRepos>>> {
  const next = running.then(async () => {
    queued = false;
    const config = await options.getReadyConfig();
    const ctx: SyncContext = {
      config,
      getConfig: options.getConfig,
      paseoHome: options.paseoHome ?? resolvePaseoHome(),
      runner: options.runner ?? defaultCommandRunner,
      now: options.now ?? Date.now,
    };
    const report = await refreshHomeRemoteRepos(paseo, config, {
      ...ctx,
      repositoryId: options.repositoryId,
      force: options.force,
    });
    let changed = report.syncedCatalogs.length > 0;
    if (config.githubSyncMode === "auto-private") {
      const registry = await buildProjectRegistry(paseo, { runner: ctx.runner });
      for (const repositoryId of report.refreshedRepos) {
        changed = (await syncRepository(registry, repositoryId, ctx)) || changed;
      }
    }
    if (changed) announceHomeChange();
    return report;
  });
  running = next.catch(() => {});
  return next;
}

async function syncRepository(
  registry: Awaited<ReturnType<typeof buildProjectRegistry>>,
  repositoryId: string,
  ctx: SyncContext,
): Promise<boolean> {
  const authorized = await authorizeRegisteredRepo(registry, repositoryId, ctx.config, { mode: "cached", ...ctx });
  if (!authorized?.policy.allowed || !authorized.policy.autoAllowed) return false;
  const index = await readCachedRemoteRepoIndex(repositoryId, { ...ctx, repoNodeId: authorized.policy.repoNodeId });
  if (!index) return false;
  return syncProject(authorized, index, ctx).catch((error: unknown) => {
    console.warn(`[design-canvas] Background sync of ${repositoryId} failed:`, error);
    return false;
  });
}
