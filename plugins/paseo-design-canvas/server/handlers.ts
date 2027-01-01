import type { PluginAccount, PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import {
  addComment,
  applyLivingCandidate,
  checkLivingDesigns as checkLivingDesignsRpc,
  createDesignAgent as createDesignAgentRpc,
  deleteComment,
  deleteDesign,
  deleteRemoteDesign as deleteRemoteDesignRpc,
  type DesignSyncItem,
  editText,
  exportAllPngs,
  exportArtboardPng,
  exportDesign,
  findDesignPlace as findDesignPlaceRpc,
  getCover,
  getCoverImage,
  getDesign,
  getDesignVersion,
  getLivingImpact as getLivingImpactRpc,
  getSyncStatus,
  importDesign,
  initCanvas,
  listDesigns,
  listDesignVersions as listDesignVersionsRpc,
  listHome,
  listLaunchModels as listLaunchModelsRpc,
  listLivingModels as listLivingModelsRpc,
  listWorkspaceAgents as listWorkspaceAgentsRpc,
  markCommentsSent,
  markDesignSeen,
  markLivingAligned as markLivingAlignedRpc,
  moveArtboard,
  moveElement,
  publishPrDecisionCard as publishPrDecisionCardRpc,
  pullRemoteDesign as pullRemoteDesignRpc,
  refreshHomeRemote as refreshHomeRemoteRpc,
  rememberDesignAgentRpc,
  removeInsertedImage,
  renameDesign,
  resolveSyncConflict as resolveSyncConflictRpc,
  restoreDesignVersion as restoreDesignVersionRpc,
  restoreLivingBaselines as restoreLivingBaselinesRpc,
  saveTweaks,
  recordLivingRecapture as recordLivingRecaptureRpc,
  syncLivingDesign as syncLivingDesignRpc,
  undoLivingRefresh as undoLivingRefreshRpc,
  startDesignChat as startDesignChatRpc,
  syncDesigns as syncDesignsRpc,
  updateComment,
  updateHomeDesignState as updateHomeDesignStateRpc,
  uploadAsset,
  usesCanvas,
  verifyWorkspaceAgent as verifyWorkspaceAgentRpc,
} from "../shared/rpc";
import { canvasEvents, canvasPresence } from "../shared/events";
import { DEFAULT_DESIGN_CANVAS_CONFIG, type DesignCanvasConfig } from "../shared/settings";
import { hasVideo, openVideo, readVideo } from "../shared/video";
import { authorTitles } from "./authors";
import { coverPage } from "./cover-cache";
import { announceHomeChange, announceRecentChanges, onCanvasEvent, recentChanges } from "./events";
import {
  checkCachedRepoReadAuth,
  checkRepoPublishPolicy,
  defaultCommandRunner,
  detectActivePullRequest,
  detectGitHubRepo,
  getBoundRepoNodeId,
} from "./github-guard";
import {
  deleteRemoteDesignBundle,
  hasUnresolvedConflict,
  resolveDesignConflict,
  scheduleAutoSync,
  recordSyncHealth,
  scheduleCatalogSync,
  syncWorkspaceDesigns,
} from "./github-sync";
import { mutateLocalHomeCatalog } from "./home-catalog";
import { syncHome, syncHomeInBackground } from "./home-sync";
import {
  buildHomeIndex,
  buildProjectRegistry,
  getAuthorizedRemoteCover,
  pullAndPrepareRemoteDesign,
} from "./home-index";
import {
  APPLYABLE_CANDIDATE_STATUSES,
  checkLivingDesigns,
  discardLivingCandidate,
  evaluateAutoInstallSafety,
  installLivingCandidate,
  isLivingCandidateReady,
  leadsToTarget,
  markLivingAligned,
  restoreLivingBaselines,
  safeRemoveCandidateDir,
  undoLivingRefresh,
} from "./living";
import { syncLivingDesign } from "./living-sync";
import { analyzeLivingImpact, listAllowedLivingModels, resolveLivingTarget } from "./living-impact";
import { findDesignPlace, startDesignChat, withProjectDirectory, withSyncWorkspace } from "./open-workspace";
import { type ResolvedStorage, resolvePaseoHome } from "./paths";
import { watchCanvasPresence } from "./presence";
import { publishPrDecisionCard } from "./pr-card";
import { findProjectDesigns, listProjectDesigns, useOf, workspaceIsActive } from "./project-designs";
import { markSeen } from "./seen";
import * as store from "./store";
import { listDesignVersions, restoreDesignVersion, type VersionSources } from "./versions";
import { locateClip, openClip, readClip } from "./video";
import {
  createDesignAgent,
  listLaunchModels,
  listWorkspaceAgents,
  type PaseoApi,
  resolveRpcStorage,
  verifyWorkspaceAgent,
  type WorkspaceEntry,
  workspaceInfo,
} from "./workspace";

/** A workspace sees its whole project's designs, with the ones it works on first. */
async function listForWorkspace(storage: ResolvedStorage, workspace: WorkspaceEntry, config: DesignCanvasConfig) {
  const found = await listProjectDesigns(storage, workspace, config);
  const canvases = new Map(
    await Promise.all(
      [...new Set(found.map((design) => design.storageRoot))].map(
        async (root) => [root, await store.readCanvasFileStrict(root).catch(() => null)] as const,
      ),
    ),
  );
  const lastUsed = (design: (typeof found)[number]) =>
    useOf(canvases.get(design.storageRoot) ?? null, workspace.id, design.slug) ||
    (design.storageRoot === storage.storageRoot && !storage.shared ? 1 : 0);
  const ordered = [...found].sort((a, b) => lastUsed(b) - lastUsed(a));
  const roots = [...new Set([storage.storageRoot, ...canvases.keys()])].sort();
  const versions = await Promise.all(roots.map((root) => store.listVersion(root)));
  return {
    designs: await Promise.all(ordered.map((design) => store.summarize(design.storageRoot, design.slug))),
    version: versions.join("-"),
  };
}

export function registerHandlers(
  rawServer: PluginServerContext,
  options?: {
    now?: () => number;
    getConfig?: () => DesignCanvasConfig;
    getReadyConfig?: () => Promise<DesignCanvasConfig>;
    resolveOwnerPaseo?: (
      ctx: Pick<PluginHandlerContext, "paseo"> & { readonly account?: PluginAccount },
    ) => PaseoApi;
  },
): void {
  const now = options?.now ?? Date.now;
  const getConfig = options?.getConfig ?? (() => DEFAULT_DESIGN_CANVAS_CONFIG);
  const getReadyConfig = options?.getReadyConfig ?? (async () => getConfig());
  const servicePaseo: PaseoApi | null = rawServer.paseo ?? null;
  const resolveOwnerPaseo =
    options?.resolveOwnerPaseo ?? ((ctx: Pick<PluginHandlerContext, "paseo">) => ctx.paseo);
  const server: PluginServerContext = new Proxy(rawServer, {
    get(target, prop, receiver) {
      if (prop === "handle") {
        return (contract: unknown, handler: (input: unknown, ctx: PluginHandlerContext) => unknown) =>
          (target.handle as (c: unknown, h: unknown) => unknown)(
            contract,
            (input: unknown, ctx: PluginHandlerContext) =>
              handler(input, { ...ctx, paseo: resolveOwnerPaseo(ctx) }),
          );
      }
      const val = Reflect.get(target, prop, receiver);
      return typeof val === "function" ? val.bind(target) : val;
    },
  });

  /** The design as every action on it sees it, with its project's directory when no workspace has it open. */
  async function resolveDesign(
    paseo: PaseoApi,
    input: { workspaceId?: string; storageKey?: string; slug?: string },
    config: DesignCanvasConfig,
  ) {
    return withProjectDirectory(paseo, await resolveRpcStorage(paseo, input, config), config);
  }

  /** The same for work that needs the project's code. */
  async function resolveDesignWithCode(
    paseo: PaseoApi,
    input: { workspaceId?: string; storageKey?: string; slug?: string },
    config: DesignCanvasConfig,
  ) {
    const storage = await resolveDesign(paseo, input, config);
    if (!storage.workspaceRoot) throw new Error("The project of this design is not available on this computer.");
    return { ...storage, workspaceRoot: storage.workspaceRoot };
  }

  function queueMutationSync(storage: ResolvedStorage, slug?: string): void {
    if (storage.readOnly || !storage.workspaceRoot) return;
    scheduleAutoSync({
      storageRoot: storage.storageRoot,
      workspaceRoot: storage.workspaceRoot,
      workspaceId: storage.workspaceId,
      slug,
      getConfig,
      getReadyConfig,
      reason: "mutation",
    });
  }

  server.handle(listDesigns, async (input, { paseo }) => {
    const storage = await resolveRpcStorage(paseo, input, getConfig());
    const listed = storage.meta && !input.storageKey ? await listForWorkspace(storage, storage.meta, getConfig()) : null;
    const [canvas, version, detectedRepo] = await Promise.all([
      store.readCanvasFileStrict(storage.storageRoot),
      listed?.version ?? store.listVersion(storage.storageRoot),
      storage.workspaceRoot ? detectGitHubRepo(storage.workspaceRoot).catch(() => null) : Promise.resolve(null),
    ]);
    const designs =
      listed?.designs ??
      (await Promise.all(
        (await store.listSlugs(storage.storageRoot)).map((slug) => store.summarize(storage.storageRoot, slug)),
      ));
    const initialized = Boolean(canvas);
    if (initialized && !storage.readOnly && !input.storageKey) {
      await store.refreshGuide(storage.storageRoot).catch(() => {});
    }
    return {
      initialized,
      storagePath: storage.storageRoot,
      storageKey: storage.storageKey,
      projectId: storage.meta?.projectId ?? canvas?.projectId ?? null,
      project: storage.meta?.project ?? canvas?.project ?? null,
      repositoryId: detectedRepo?.repositoryId ?? canvas?.repositoryId ?? null,
      readOnly: storage.readOnly,
      designs,
      version,
    };
  });

  server.handle(getDesign, async (input, { paseo }) => {
    const storage = await resolveRpcStorage(paseo, input, getConfig());
    return store.viewDesign(storage.storageRoot, input.slug, { readOnly: storage.readOnly });
  });

  server.handle(getDesignVersion, async (input, { paseo }) => {
    const storage = await resolveRpcStorage(paseo, input, getConfig());
    return { version: await store.designVersion(storage.storageRoot, input.slug) };
  });

  server.handle(addComment, async (input, { paseo }) => {
    const storage = await resolveDesign(paseo, input, getConfig());
    const comment = await store.addComment(storage.storageRoot, input.slug, input.body, input.anchor, now());
    queueMutationSync(storage, input.slug);
    return { comment };
  });

  server.handle(updateComment, async (input, { paseo }) => {
    const storage = await resolveDesign(paseo, input, getConfig());
    const comment = await store.editComment(
      storage.storageRoot,
      input.slug,
      input.id,
      { body: input.body, status: input.status },
      now(),
    );
    queueMutationSync(storage, input.slug);
    return { comment };
  });

  server.handle(deleteComment, async (input, { paseo }) => {
    const storage = await resolveDesign(paseo, input, getConfig());
    await store.deleteComment(storage.storageRoot, input.slug, input.id);
    queueMutationSync(storage, input.slug);
    return {};
  });

  server.handle(markCommentsSent, async (input, { paseo }) => {
    const storage = await resolveDesign(paseo, input, getConfig());
    const result = await store.markSent(storage.storageRoot, input.slug, input.ids, now(), input.expectedBodies);
    if ((result.markedIds?.length ?? 0) > 0) queueMutationSync(storage, input.slug);
    return result;
  });

  server.handle(moveElement, async (input, { paseo }) => {
    const storage = await resolveDesign(paseo, input, getConfig());
    const res = await store.moveElement(storage.storageRoot, input.slug, input.artboardId, input.dcId, input.style, input.expected);
    queueMutationSync(storage, input.slug);
    return res;
  });

  server.handle(moveArtboard, async (input, { paseo }) => {
    const storage = await resolveDesign(paseo, input, getConfig());
    await store.moveArtboard(storage.storageRoot, input.slug, input.artboardId, input.position);
    queueMutationSync(storage, input.slug);
    return {};
  });

  server.handle(renameDesign, async (input, { paseo }) => {
    const storage = await resolveDesign(paseo, input, getConfig());
    const res = await store.renameDesign(storage.storageRoot, input.slug, input.title);
    queueMutationSync(storage, input.slug);
    return res;
  });

  server.handle(deleteDesign, async (input, { paseo }) => {
    const storage = await resolveDesign(paseo, input, getConfig());
    const { manifest } = await store.readManifest(storage.storageRoot, input.slug);
    const designId = manifest?.designId ?? null;
    // Every folder the one card stood for; a copy left behind would bring the design back.
    const copies = await copiesOf(storage, input.slug, getConfig());
    const trashed = await store.trashDesign(storage.storageRoot, input.slug, now());
    const orphanDirs = new Set<string>(trashed.orphanedLivingDirs ?? []);
    for (const copy of copies) {
      if (copy.designId === designId) {
        const copyTrashed = await store.trashDesign(copy.storageRoot, input.slug, now());
        for (const dir of copyTrashed.orphanedLivingDirs ?? []) orphanDirs.add(dir);
      }
    }
    for (const dir of orphanDirs) {
      await safeRemoveCandidateDir(dir).catch(() => {});
    }
    // GitHub and other computers still have it, and would bring the card back; there it moves to the archive.
    const repo = storage.workspaceRoot ? await detectGitHubRepo(storage.workspaceRoot).catch(() => null) : null;
    if (repo && !hasVideo(manifest)) {
      const archived = await setDesignState(paseo, {
        scopeType: "repo",
        scopeId: repo.repositoryId,
        designId,
        slug: input.slug,
        patch: { archived: true },
      }).catch(() => null);
      await recordSyncHealth(repo.repositoryId, { archiveSyncLastError: archived ? null : "archive_sync_failed" });
      if (!archived) console.warn("[design-canvas] Local trash succeeded but catalog archive failed. Check catalog access.");
    }
    announceHomeChange();
    void announceRecentChanges(getConfig()).catch(() => {});
    return { trashedTo: trashed.trashedTo };
  });

  /** The same project's other folders that have a design under this name. */
  async function copiesOf(storage: Awaited<ReturnType<typeof resolveRpcStorage>>, slug: string, config: DesignCanvasConfig) {
    const directory = storage.workspaceRoot;
    if (!directory) return [];
    const workspace = { directory, projectRootPath: storage.meta?.projectRootPath };
    const found = await findProjectDesigns(storage, slug, workspace, config);
    return found.filter(({ storageRoot }) => storageRoot !== storage.storageRoot);
  }

  /** Everything an older version of a design can come from, for the design as a workspace or folder sees it. */
  async function versionSources(
    paseo: PaseoApi,
    input: { workspaceId?: string; storageKey?: string; slug: string },
  ): Promise<{ storage: Awaited<ReturnType<typeof resolveRpcStorage>>; sources: VersionSources }> {
    const config = await getReadyConfig();
    const storage = await resolveDesign(paseo, input, config);
    const directory = storage.workspaceRoot;
    const otherFolders = (await copiesOf(storage, input.slug, config)).flatMap(({ storageRoot, storageKey }) =>
      storageKey ? [{ storageRoot, storageKey }] : [],
    );
    const repo = directory ? await detectGitHubRepo(directory).catch(() => null) : null;
    const policy = repo ? await checkCachedRepoReadAuth(repo.repositoryId, config, { now }) : null;
    const mirror =
      repo && policy?.allowed ? { repositoryId: repo.repositoryId, repoNodeId: policy.repoNodeId ?? null } : null;
    const titlesOf = (ids: string[]) => authorTitles(paseo, ids);
    return { storage, sources: { location: storage, slug: input.slug, otherFolders, mirror, titlesOf } };
  }

  server.handle(listDesignVersionsRpc, async (input, { paseo }) => {
    const { sources } = await versionSources(paseo, input);
    return listDesignVersions(sources);
  });

  server.handle(restoreDesignVersionRpc, async (input, { paseo }) => {
    const { storage, sources } = await versionSources(paseo, input);
    await restoreDesignVersion(sources, input.versionId, now());
    announceHomeChange();
    queueMutationSync(storage, input.slug);
    return {};
  });

  server.handle(canvasEvents, (_input, { push, signal }) => {
    const stop = onCanvasEvent((event) => void push(event));
    void getReadyConfig()
      .then(recentChanges)
      .then((changes) => (signal.aborted ? undefined : push({ type: "recent", changes })))
      .catch((error: unknown) => console.warn("[design-canvas] Cannot read recent changes:", error));
    return stop;
  });

  server.handle(exportDesign, async (input, { paseo }) => {
    const storage = await resolveRpcStorage(paseo, input, getConfig());
    const { fileName, zip } = await store.exportDesign(storage.storageRoot, input.slug);
    return { fileName, base64: zip.toString("base64") };
  });

  server.handle(exportArtboardPng, async (input, { paseo }) => {
    const config = getConfig();
    const storage = await resolveRpcStorage(paseo, input, config);
    const result = await store.exportArtboardPng(storage.storageRoot, input.slug, input.artboardId, {
      height: input.height,
      scale: input.scale ?? config.pngScale,
    });
    return {
      fileName: result.fileName,
      base64: result.png.toString("base64"),
      width: result.width,
      height: result.height,
      scale: result.scale,
      scaleClamped: result.scaleClamped,
    };
  });

  server.handle(exportAllPngs, async (input, { paseo }) => {
    const config = getConfig();
    const storage = await resolveRpcStorage(paseo, input, config);
    const result = await store.exportAllPngs(storage.storageRoot, input.slug, {
      heights: input.heights,
      scale: input.scale ?? config.pngScale,
    });
    return {
      fileName: result.fileName,
      base64: result.zip.toString("base64"),
      scaleClamped: result.scaleClamped,
      count: result.count,
    };
  });

  server.handle(uploadAsset, async (input, { paseo }) => {
    const storage = await resolveDesign(paseo, input, getConfig());
    const res = await store.uploadAsset(storage.storageRoot, input.slug, {
      fileName: input.fileName,
      mimeType: input.mimeType,
      data: Buffer.from(input.base64, "base64"),
      artboardId: input.artboardId,
      mode: input.mode,
      targetDcId: input.targetDcId,
      position: input.position,
      expected: input.expected,
    });
    queueMutationSync(storage, input.slug);
    return res;
  });

  server.handle(removeInsertedImage, async (input, { paseo }) => {
    const storage = await resolveDesign(paseo, input, getConfig());
    const res = await store.removeInsertedImage(storage.storageRoot, input.slug, input.artboardId, input.dcId, input.expected);
    queueMutationSync(storage, input.slug);
    return res;
  });

  server.handle(importDesign, async ({ base64, ...input }, { paseo }) => {
    const config = getConfig();
    const storage = await resolveDesign(paseo, input, config);
    const { meta, workspaceRoot } = storage;
    const place = meta ?? (workspaceRoot ? { directory: workspaceRoot } : null);
    const existing = place ? await listProjectDesigns(storage, place, config) : [];
    const res = await store.importDesign(
      storage.storageRoot,
      Buffer.from(base64, "base64"),
      meta && {
        workspaceId: meta.id,
        workspaceRoot: meta.directory,
        projectId: meta.projectId,
        project: meta.project,
        projectRootPath: meta.projectRootPath,
        workspaceName: meta.name,
      },
      new Set(existing.flatMap(({ designId }) => designId ?? [])),
    );
    if (meta) await store.recordDesignUse(storage.storageRoot, res.slug, { workspaceId: meta.id, at: now() });
    queueMutationSync(storage, res.slug);
    return res;
  });

  server.handle(editText, async (input, { paseo }) => {
    const storage = await resolveDesign(paseo, input, getConfig());
    const res = await store.editText(
      storage.storageRoot,
      input.slug,
      input.artboardId,
      input.target,
      input.before,
      input.after,
      input.expected,
    );
    queueMutationSync(storage, input.slug);
    return res;
  });

  server.handle(saveTweaks, async (input, { paseo }) => {
    const storage = await resolveDesign(paseo, input, getConfig());
    const res = await store.saveTweaks(storage.storageRoot, input.slug, input.values);
    queueMutationSync(storage, input.slug);
    return res;
  });

  server.handle(listHome, async (_input, { paseo }) => {
    const config = await getReadyConfig();
    // Detached background sync MUST use persistent server.paseo, never caller-scoped ctx.paseo.
    syncHomeInBackground(servicePaseo ?? paseo, { getConfig, getReadyConfig, now });
    return buildHomeIndex(paseo, config, { now });
  });

  server.handle(updateHomeDesignStateRpc, async (input, { paseo }) => {
    const state = await setDesignState(paseo, input);
    announceHomeChange();
    return state;
  });

  async function setDesignState(
    paseo: PaseoApi,
    input: RpcInput<typeof updateHomeDesignStateRpc>,
  ): Promise<RpcOutput<typeof updateHomeDesignStateRpc>> {
    const config = await getReadyConfig();
    const repoNodeId =
      input.scopeType === "repo" ? await getBoundRepoNodeId(input.scopeId.trim().toLowerCase()) : null;
    const mutated = await mutateLocalHomeCatalog({
      scopeType: input.scopeType,
      scopeId: input.scopeId,
      repoNodeId,
      designId: input.designId,
      slug: input.slug,
      minStampTs: input.minStampTs,
      minStampSeq: input.minStampSeq,
      patch: input.patch,
      now,
    });

    if (input.scopeType !== "repo" || config.githubSyncMode === "off") {
      return {
        entry: mutated.entry,
        synced: "local_only" as const,
        policyReason:
          input.scopeType !== "repo"
            ? "Saved locally (project has no GitHub sync repository)."
            : "Saved locally (GitHub sync is turned off in settings).",
      };
    }

    // Manual sync mode keeps catalog edits strictly local until the user explicitly syncs (H4).
    if (config.githubSyncMode === "manual") {
      return {
        entry: mutated.entry,
        synced: "local_only" as const,
        policyReason: "Saved locally (manual sync mode — click Sync cloud to publish).",
      };
    }

    const registry = await buildProjectRegistry(paseo);
    const matched = registry.reposById.get(input.scopeId.trim().toLowerCase());
    if (!matched) {
      return {
        entry: mutated.entry,
        synced: "local_only" as const,
        policyReason: "Saved locally (repository is not registered on this host).",
      };
    }

    scheduleCatalogSync({
      repo: matched.repo,
      getConfig,
      getReadyConfig,
    });

    return {
      entry: mutated.entry,
      synced: "queued" as const,
      policyReason: null,
    };
  }

  server.handle(markDesignSeen, async (input, { paseo }) => {
    const { storageRoot } = await resolveRpcStorage(paseo, input, getConfig());
    const [{ manifest }, updatedAt] = await Promise.all([
      store.readManifest(storageRoot, input.slug),
      store.designUpdatedAt(storageRoot, input.slug),
    ]);
    const at = Math.max(now(), updatedAt);
    await markSeen({ designId: manifest?.designId ?? null, storageRoot, slug: input.slug }, at);
    announceHomeChange();
    return { seenAt: at };
  });

  server.handle(openVideo, async ({ wholeFile, artboardId, ...input }, { paseo }) => {
    const storage = await resolveRpcStorage(paseo, input, getConfig());
    const read = await store.readManifest(storage.storageRoot, input.slug);
    if (!read.manifest) throw new Error(read.error);
    const video = read.manifest.artboards.find(({ id }) => id === artboardId)?.video;
    if (!video) throw new Error(`Artboard ${artboardId} has no video`);
    const clip = await locateClip(video);
    if (typeof clip === "string") return { status: clip, fileName: video.fileName };
    return { status: "ready" as const, video, source: await openClip(clip, video.duration, Boolean(wholeFile)) };
  });

  server.handle(readVideo, ({ key, offset, length }) => readClip(key, offset, length));

  server.handle(refreshHomeRemoteRpc, ({ repositoryId, force }, { paseo }) =>
    syncHome(paseo, { getConfig, getReadyConfig, now, repositoryId, force }),
  );

  server.handle(pullRemoteDesignRpc, async (input, { paseo }) => {
    const config = await getReadyConfig();
    const { storage, slug, alreadyLocal } = await pullAndPrepareRemoteDesign(paseo, config, input, { getConfig, now });
    const placed = { storageKey: storage.storageKey, slug, alreadyLocal };
    if (input.workspaceId) return { ...placed, workspaceId: input.workspaceId };
    return { ...placed, ...(await findDesignPlace(paseo, storage, slug)) };
  });

  server.handle(getCover, async (input, { paseo }) => {
    if (input.repositoryId && !input.workspaceId && !input.storageKey) {
      const config = await getReadyConfig();
      const remote = await getAuthorizedRemoteCover(paseo, config, {
        repositoryId: input.repositoryId,
        slug: input.slug,
        asImage: false,
      });
      return { cover: remote.cover };
    }
    const storage = await resolveRpcStorage(paseo, input, getConfig());
    return { cover: await store.coverView(storage.storageRoot, input.slug) };
  });

  server.handle(getCoverImage, async (input, { paseo }) => {
    if (input.repositoryId && !input.workspaceId && !input.storageKey) {
      const config = await getReadyConfig();
      const remote = await getAuthorizedRemoteCover(paseo, config, {
        repositoryId: input.repositoryId,
        slug: input.slug,
        asImage: true,
      });
      if (remote.dataUrl) return { dataUrl: remote.dataUrl, version: remote.version };
      const { cover } = await getAuthorizedRemoteCover(paseo, config, {
        repositoryId: input.repositoryId,
        slug: input.slug,
        asImage: false,
      });
      return { dataUrl: null, renderDegraded: Boolean(cover), version: remote.version, page: cover ? coverPage(cover) : null };
    }
    const storage = await resolveRpcStorage(paseo, input, getConfig());
    return store.coverImage(storage.storageRoot, input.slug, { small: input.small });
  });

  server.handle(canvasPresence, ({ workspaceIds }, ctx) => watchCanvasPresence(workspaceIds, ctx, getReadyConfig));

  server.handle(usesCanvas, async ({ workspaceId }, { paseo }) => {
    const config = getConfig();
    const meta = await workspaceInfo(paseo, workspaceId);
    const storage = await resolveRpcStorage(paseo, { workspaceId: meta.id }, config);
    return {
      initialized: await workspaceIsActive(storage, meta.id, config),
      storagePath: storage.storageRoot,
    };
  });

  server.handle(initCanvas, async ({ workspaceId }, { paseo }) => {
    const config = getConfig();
    const meta = await workspaceInfo(paseo, workspaceId);
    const storage = await resolveRpcStorage(paseo, { workspaceId: meta.id }, config);
    const detected = await detectGitHubRepo(meta.directory).catch(() => null);
    const created = await store.initCanvas(storage.storageRoot, {
      workspaceId: meta.id,
      workspaceRoot: meta.directory,
      projectId: meta.projectId,
      project: meta.project,
      projectRootPath: meta.projectRootPath,
      repositoryId: detected?.repositoryId ?? null,
      workspaceName: meta.name,
    });
    const activated = await store.activateWorkspace(storage.storageRoot, meta.id, storage.shared, now());
    return { created: created || activated, storagePath: storage.storageRoot };
  });

  server.handle(listWorkspaceAgentsRpc, async ({ workspaceId }, { paseo }) => ({
    agents: await listWorkspaceAgents(paseo, workspaceId),
  }));

  server.handle(verifyWorkspaceAgentRpc, async ({ workspaceId, agentId }, { paseo }) =>
    verifyWorkspaceAgent(paseo, workspaceId, agentId),
  );

  server.handle(listLaunchModelsRpc, async ({ workspaceId, activeLeftAgentId }, { paseo }) =>
    listLaunchModels(paseo, workspaceId, activeLeftAgentId),
  );

  server.handle(findDesignPlaceRpc, async (input, { paseo }) =>
    findDesignPlace(paseo, await resolveRpcStorage(paseo, input, getConfig()), input.slug),
  );

  server.handle(startDesignChatRpc, async (input, { paseo }) => {
    const config = getConfig();
    return startDesignChat(paseo, await resolveRpcStorage(paseo, input, config), config, input);
  });

  server.handle(createDesignAgentRpc, async (input, { paseo }) => {
    const storage = await resolveRpcStorage(paseo, input, getConfig());
    return createDesignAgent(paseo, storage, input.slug, {
      operationId: input.operationId,
      provider: input.provider,
      modeId: input.modeId,
      thinkingOptionId: input.thinkingOptionId,
      inheritFromAgentId: input.inheritFromAgentId,
    });
  });

  server.handle(rememberDesignAgentRpc, async (input, { paseo }) => {
    const storage = await resolveRpcStorage(paseo, input, getConfig());
    const refreshed = await paseo.agents.ref(input.agentId).refresh().catch(() => null);
    const agent = refreshed?.agent;
    await store.rememberDesignAgent(
      storage.storageRoot,
      input.slug,
      {
        agentId: input.agentId,
        workspaceId: agent?.workspaceId ?? storage.workspaceId ?? undefined,
        title: agent?.title ?? undefined,
        provider: agent?.provider ?? undefined,
        model: agent?.model ?? undefined,
        updatedAt: now(),
      },
      storage.meta
        ? {
            workspaceId: storage.meta.id,
            workspaceRoot: storage.meta.directory,
            projectId: storage.meta.projectId,
            project: storage.meta.project,
            projectRootPath: storage.meta.projectRootPath,
            workspaceName: storage.meta.name,
          }
        : undefined,
    );
    return {};
  });

  // ---- GitHub Sync, PR Decision Card, and Living Design RPCs ------------------------------

  server.handle(getSyncStatus, async (input, { paseo }) => {
    const config = await getReadyConfig();
    const storage = await resolveDesign(paseo, input, config);
    const workspaceDir = storage.workspaceRoot;
    const repo = workspaceDir ? await detectGitHubRepo(workspaceDir).catch(() => null) : null;
    const policy = await checkRepoPublishPolicy(repo, config, {
      now,
      refreshVisibility: Boolean(input.refreshVisibility),
      localOnly: !input.refreshVisibility,
      paseoHome: resolvePaseoHome(),
    });
    const activePr =
      workspaceDir && repo && input.refreshVisibility
        ? await detectActivePullRequest(workspaceDir, repo).catch(() => null)
        : null;

    // Pure status read (C1): never trigger background workspace-wide pushes from getSyncStatus!
    const canvas = await store.readCanvasFileStrict(storage.storageRoot).catch(() => null);
    const slugs = input.slug ? [input.slug] : await store.listSlugs(storage.storageRoot).catch(() => []);
    const designs: DesignSyncItem[] = await Promise.all(
      slugs.map(async (slug) => {
        const sync = canvas?.syncState?.[slug];
        const living = canvas?.livingState?.[slug];
        const manifestRead = await store.readManifest(storage.storageRoot, slug).catch(() => ({ manifest: null, error: "" }));
        const manifest = manifestRead.manifest;
        const conflicted = hasUnresolvedConflict(sync);
        const defaultStatus = conflicted
          ? "conflict"
          : policy.policy === "blocked_public"
            ? "public_blocked"
            : (sync?.lastStatus ?? "local_only");
        const ready = await isLivingCandidateReady(living, slug, storage.storageRoot);
        let livingStatus = living?.status ?? null;
        if (ready && livingStatus && APPLYABLE_CANDIDATE_STATUSES.has(livingStatus)) {
          const liveSafety = await evaluateAutoInstallSafety(
            storage.storageRoot,
            slug,
            living?.startDigest ?? null,
            { requireStartDigest: true, run: living },
          ).catch(() => null);
          if (liveSafety) {
            livingStatus = liveSafety.safe ? "candidate_ready" : liveSafety.status;
          }
        }
        const staleIds = living?.staleArtboardIds ?? [];
        return {
          slug,
          status: defaultStatus,
          baseCommit: sync?.baseCommit ?? null,
          lastSuccessfulSyncAt: sync?.lastSuccessfulSyncAt ?? null,
          lastError: sync?.lastError ?? null,
          unresolvedConflict: conflicted,
          conflictReason: sync?.conflictReason ?? null,
          conflictLocalDigest: sync?.conflictLocalDigest ?? null,
          conflictRemoteCommit: sync?.conflictRemoteCommit ?? null,
          conflictRemoteDigest: sync?.conflictRemoteDigest ?? null,
          livingStatus,
          livingHasTracking: Boolean(manifest?.living),
          livingCandidateReady: ready,
          livingStaleArtboardIds: staleIds,
          livingStaleCount: staleIds.length,
          livingTotalArtboards: manifest?.artboards.length ?? 0,
          livingRunId: living?.runId ?? null,
          livingSelectedArtboards: living?.selectedArtboardIds ?? [],
        };
      }),
    );

    return {
      repositoryId: repo?.nameWithOwner ?? null,
      defaultBranch: policy.defaultBranch ?? repo?.defaultBranch ?? null,
      policy: policy.policy,
      policyReason: policy.reason,
      activePrNumber: activePr?.number ?? null,
      activePrUrl: activePr?.url ?? null,
      designs,
    };
  });

  server.handle(syncDesignsRpc, async (input, { paseo }) => {
    const config = await getReadyConfig();
    const storage = await resolveDesignWithCode(paseo, input, config);
    return syncWorkspaceDesigns({
      storageRoot: storage.storageRoot,
      workspaceRoot: storage.workspaceRoot,
      workspaceId: storage.workspaceId,
      config,
      getConfig,
      slug: input.slug,
      allowPullNew: input.allowPullNew,
      now,
    });
  });

  server.handle(resolveSyncConflictRpc, async (input, { paseo }) => {
    const config = await getReadyConfig();
    const storage = await resolveDesignWithCode(paseo, input, config);
    return resolveDesignConflict({
      storageRoot: storage.storageRoot,
      workspaceRoot: storage.workspaceRoot,
      workspaceId: storage.workspaceId,
      config,
      getConfig,
      slug: input.slug,
      strategy: input.strategy,
      expectedRemoteCommit: input.expectedRemoteCommit,
      expectedRemoteDigest: input.expectedRemoteDigest,
      expectedLocalDigest: input.expectedLocalDigest,
      now,
    });
  });

  server.handle(deleteRemoteDesignRpc, async (input, { paseo }) => {
    const config = await getReadyConfig();
    const storage = await resolveDesignWithCode(paseo, input, config);
    return deleteRemoteDesignBundle({
      storageRoot: storage.storageRoot,
      workspaceRoot: storage.workspaceRoot,
      workspaceId: storage.workspaceId,
      config,
      getConfig,
      slug: input.slug,
      expectedRemoteCommit: input.expectedRemoteCommit,
      now,
    });
  });

  server.handle(publishPrDecisionCardRpc, async (input, { paseo }) => {
    const config = await getReadyConfig();
    const storage = await resolveDesignWithCode(paseo, input, config);
    return publishPrDecisionCard({
      storageRoot: storage.storageRoot,
      workspaceRoot: storage.workspaceRoot,
      workspaceId: storage.workspaceId,
      config,
      getConfig,
      slug: input.slug,
      prNumber: input.prNumber,
      now,
    });
  });

  server.handle(checkLivingDesignsRpc, async (input, { paseo }) => {
    const config = await getReadyConfig();
    const storage = await resolveDesignWithCode(paseo, input, config);
    const res = await checkLivingDesigns({
      storageRoot: storage.storageRoot,
      workspaceRoot: storage.workspaceRoot,
      workspaceId: storage.workspaceId,
      config,
      slug: input.slug,
      fetchOrigin: input.fetchOrigin,
      paseo,
      now,
    });
    return { defaultBranch: res.defaultBranch, items: res.items };
  });

  server.handle(getLivingImpactRpc, async (input, { paseo }) => {
    const config = await getReadyConfig();
    const storage = await resolveDesignWithCode(paseo, input, config);
    // Settle any completed running refresh candidate before returning live impact state.
    const checked = await checkLivingDesigns({
      storageRoot: storage.storageRoot,
      workspaceRoot: storage.workspaceRoot,
      workspaceId: storage.workspaceId,
      config,
      slug: input.slug,
      fetchOrigin: input.fetchOrigin,
      paseo,
      now,
    }).catch(() => null);
    const report = await analyzeLivingImpact({
      storageRoot: storage.storageRoot,
      workspaceRoot: storage.workspaceRoot,
      workspaceId: storage.workspaceId,
      slug: input.slug,
      config,
      fetchOrigin: false,
      paseo,
      now,
    });
    return { ...report, originFetched: report.originFetched || Boolean(checked?.originFetched) };
  });

  server.handle(syncLivingDesignRpc, async (input, { paseo }) => {
    const config = await getReadyConfig();
    const storage = await resolveDesignWithCode(paseo, input, config);
    const { storageRoot, workspaceRoot } = storage;
    const sync = (workspaceId: string) =>
      syncLivingDesign({ storageRoot, workspaceRoot, workspaceId, slug: input.slug, config, getConfig, paseo, now });
    return storage.workspaceId ? sync(storage.workspaceId) : withSyncWorkspace(paseo, workspaceRoot, sync);
  });

  server.handle(recordLivingRecaptureRpc, async () => {
    // Legacy client-handoff RPC kept as a compatibility no-op: host-side syncLivingDesign owns livingState.recapture.
    return {};
  });

  server.handle(undoLivingRefreshRpc, async (input, { paseo }) => {
    const config = await getReadyConfig();
    const storage = await resolveDesign(paseo, input, config);
    await undoLivingRefresh({
      storageRoot: storage.storageRoot,
      workspaceRoot: storage.workspaceRoot,
      workspaceId: storage.workspaceId,
      slug: input.slug,
      runId: input.runId,
      now,
    });
    queueMutationSync(storage, input.slug);
    return { slug: input.slug };
  });

  server.handle(markLivingAlignedRpc, async (input, { paseo }) => {
    const config = await getReadyConfig();
    const storage = await resolveDesignWithCode(paseo, input, config);
    const res = await markLivingAligned({
      storageRoot: storage.storageRoot,
      workspaceRoot: storage.workspaceRoot,
      workspaceId: storage.workspaceId,
      slug: input.slug,
      artboardIds: input.artboardIds,
      targetCommit: input.targetCommit,
      now,
    });
    queueMutationSync(storage, input.slug);
    return res;
  });

  server.handle(restoreLivingBaselinesRpc, async (input, { paseo }) => {
    const config = await getReadyConfig();
    const storage = await resolveDesignWithCode(paseo, input, config);
    const res = await restoreLivingBaselines({
      storageRoot: storage.storageRoot,
      workspaceRoot: storage.workspaceRoot,
      workspaceId: storage.workspaceId,
      slug: input.slug,
      snapshot: input.snapshot,
      now,
    });
    if (res.restored) queueMutationSync(storage, input.slug);
    return res;
  });

  server.handle(listLivingModelsRpc, async (_input, { paseo }) => listAllowedLivingModels(paseo));

  server.handle(applyLivingCandidate, async (input, { paseo }) => {
    const config = await getReadyConfig();
    const storage = await resolveDesign(paseo, input, config);
    // Install only while upstream still contains the commit the update was made against.
    const liveCanvas = await store.readCanvasFileStrict(storage.storageRoot).catch(() => null);
    const liveManifest = (await store.readManifest(storage.storageRoot, input.slug).catch(() => ({ manifest: null }))).manifest;
    const staged = liveCanvas?.livingState?.[input.slug];
    const verifyCurrentOriginSha =
      storage.workspaceRoot && liveManifest?.living
        ? async () => {
            const repo = await detectGitHubRepo(storage.workspaceRoot!).catch(() => null);
            const branch = staged?.targetBranch ?? liveManifest.living?.sourceRef?.trim() ?? repo?.defaultBranch ?? null;
            const preferredSource = staged?.targetSource ?? (branch ? "origin" : null);
            const target = await resolveLivingTarget({
              workspaceRoot: storage.workspaceRoot!,
              sourceBranch: branch,
              preferredSource,
              fetchOrigin: false,
            });
            const stagedCommit = staged?.targetCommit;
            return stagedCommit &&
              (await leadsToTarget(defaultCommandRunner, storage.workspaceRoot!, stagedCommit, target.targetCommit))
              ? stagedCommit
              : target.targetCommit;
          }
        : undefined;

    const res = await installLivingCandidate({
      storageRoot: storage.storageRoot,
      workspaceRoot: storage.workspaceRoot,
      workspaceId: storage.workspaceId,
      slug: input.slug,
      expectedRunId: input.expectedRunId,
      verifyCurrentOriginSha,
      paseo,
      now,
    });
    if (res.status === "applied") {
      queueMutationSync(storage, input.slug);
    } else if (
      res.status === "candidate_ready" ||
      (res.status === "failed" && res.reason && /policy violation|workspace is archived/i.test(res.reason))
    ) {
      // Nothing stands in its way, yet the result itself was refused (or violated policy); discard so it cannot remain parked.
      await discardLivingCandidate({
        storageRoot: storage.storageRoot,
        workspaceRoot: storage.workspaceRoot,
        workspaceId: storage.workspaceId,
        slug: input.slug,
        expectedRunId: input.expectedRunId,
        failure: res.reason ?? "The refreshed artboards could not be installed.",
        now,
      });
      return { slug: input.slug, status: "failed" as const, appliedCommit: null, undoRunId: null, error: res.reason };
    }
    return { slug: input.slug, status: res.status, appliedCommit: res.appliedCommit, undoRunId: res.undoRunId ?? null, error: res.reason };
  });
}
