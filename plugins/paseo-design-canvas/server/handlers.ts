import type { PluginServerContext } from "@getpaseo/plugin/server";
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
  getCover,
  getCoverImage,
  getDesign,
  getDesignVersion,
  getSyncStatus,
  importDesign,
  initCanvas,
  inspectDesignAgent as inspectDesignAgentRpc,
  listDesigns,
  listHome,
  listLaunchModels as listLaunchModelsRpc,
  listWorkspaceAgents as listWorkspaceAgentsRpc,
  markCommentsSent,
  moveArtboard,
  moveElement,
  publishPrDecisionCard as publishPrDecisionCardRpc,
  pullRemoteDesign as pullRemoteDesignRpc,
  refreshHomeRemote as refreshHomeRemoteRpc,
  rememberDesignAgentRpc,
  removeInsertedImage,
  renameDesign,
  resolveSyncConflict as resolveSyncConflictRpc,
  restoreDesignAgent as restoreDesignAgentRpc,
  saveTweaks,
  syncDesigns as syncDesignsRpc,
  updateComment,
  updateHomeDesignState as updateHomeDesignStateRpc,
  uploadAsset,
  usesCanvas,
  verifyWorkspaceAgent as verifyWorkspaceAgentRpc,
} from "../shared/rpc";
import { DEFAULT_DESIGN_CANVAS_CONFIG, type DesignCanvasConfig } from "../shared/settings";
import { checkRepoPublishPolicy, detectActivePullRequest, detectGitHubRepo, getBoundRepoNodeId } from "./github-guard";
import {
  deleteRemoteDesignBundle,
  hasUnresolvedConflict,
  resolveDesignConflict,
  scheduleAutoSync,
  scheduleCatalogSync,
  syncWorkspaceDesigns,
} from "./github-sync";
import { mutateLocalHomeCatalog } from "./home-catalog";
import {
  buildHomeIndex,
  buildProjectRegistry,
  getAuthorizedRemoteCover,
  pullAndPrepareRemoteDesign,
  refreshHomeRemoteRepos,
} from "./home-index";
import {
  APPLYABLE_CANDIDATE_STATUSES,
  checkLivingDesigns,
  discardLivingCandidate,
  evaluateAutoInstallSafety,
  installLivingCandidate,
  isLivingCandidateReady,
} from "./living";
import { type ResolvedStorage, resolvePaseoHome, resolveStorageLocation } from "./paths";
import { publishPrDecisionCard } from "./pr-card";
import * as store from "./store";
import {
  createDesignAgent,
  inspectDesignAgent,
  listLaunchModels,
  listWorkspaceAgents,
  resolveRpcStorage,
  restoreDesignAgent,
  verifyWorkspaceAgent,
  workspaceInfo,
} from "./workspace";

function assertWritable(storage: ResolvedStorage): void {
  if (storage.readOnly) {
    throw new store.ReadOnlyCanvasError(
      "This design belongs to an archived or removed workspace and is currently open read-only. Rebind or start a session to edit it.",
    );
  }
}

export function registerHandlers(
  server: PluginServerContext,
  options?: {
    now?: () => number;
    getConfig?: () => DesignCanvasConfig;
    getReadyConfig?: () => Promise<DesignCanvasConfig>;
  },
): void {
  const now = options?.now ?? Date.now;
  const getConfig = options?.getConfig ?? (() => DEFAULT_DESIGN_CANVAS_CONFIG);
  const getReadyConfig = options?.getReadyConfig ?? (async () => getConfig());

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
    const [initialized, slugs, version, detectedRepo] = await Promise.all([
      store.isInitialized(storage.storageRoot),
      store.listSlugs(storage.storageRoot),
      store.listVersion(storage.storageRoot),
      storage.workspaceRoot ? detectGitHubRepo(storage.workspaceRoot).catch(() => null) : Promise.resolve(null),
    ]);
    const designs = await Promise.all(slugs.map((slug) => store.summarize(storage.storageRoot, slug)));
    if (initialized && !storage.readOnly && !input.storageKey) {
      await store.refreshGuide(storage.storageRoot).catch(() => {});
    }
    return {
      initialized,
      storagePath: storage.storageRoot,
      storageKey: storage.storageKey,
      projectId: storage.meta?.projectId ?? null,
      project: storage.meta?.project ?? null,
      repositoryId: detectedRepo?.repositoryId ?? null,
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
    const storage = await resolveRpcStorage(paseo, input, getConfig());
    assertWritable(storage);
    const comment = await store.addComment(storage.storageRoot, input.slug, input.body, input.anchor, now());
    queueMutationSync(storage, input.slug);
    return { comment };
  });

  server.handle(updateComment, async (input, { paseo }) => {
    const storage = await resolveRpcStorage(paseo, input, getConfig());
    assertWritable(storage);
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
    const storage = await resolveRpcStorage(paseo, input, getConfig());
    assertWritable(storage);
    await store.deleteComment(storage.storageRoot, input.slug, input.id);
    queueMutationSync(storage, input.slug);
    return {};
  });

  server.handle(markCommentsSent, async (input, { paseo }) => {
    const storage = await resolveRpcStorage(paseo, input, getConfig());
    assertWritable(storage);
    const result = await store.markSent(storage.storageRoot, input.slug, input.ids, now(), input.expectedBodies);
    if ((result.markedIds?.length ?? 0) > 0) queueMutationSync(storage, input.slug);
    return result;
  });

  server.handle(moveElement, async (input, { paseo }) => {
    const storage = await resolveRpcStorage(paseo, input, getConfig());
    assertWritable(storage);
    const res = await store.moveElement(storage.storageRoot, input.slug, input.artboardId, input.dcId, input.style, input.expected);
    queueMutationSync(storage, input.slug);
    return res;
  });

  server.handle(moveArtboard, async (input, { paseo }) => {
    const storage = await resolveRpcStorage(paseo, input, getConfig());
    assertWritable(storage);
    await store.moveArtboard(storage.storageRoot, input.slug, input.artboardId, input.position);
    queueMutationSync(storage, input.slug);
    return {};
  });

  server.handle(renameDesign, async (input, { paseo }) => {
    const storage = await resolveRpcStorage(paseo, input, getConfig());
    assertWritable(storage);
    const res = await store.renameDesign(storage.storageRoot, input.slug, input.title);
    queueMutationSync(storage, input.slug);
    return res;
  });

  server.handle(deleteDesign, async (input, { paseo }) => {
    const storage = await resolveRpcStorage(paseo, input, getConfig());
    assertWritable(storage);
    return store.trashDesign(storage.storageRoot, input.slug, now());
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
      count: result.count,
    };
  });

  server.handle(uploadAsset, async (input, { paseo }) => {
    const storage = await resolveRpcStorage(paseo, input, getConfig());
    assertWritable(storage);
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
    const storage = await resolveRpcStorage(paseo, input, getConfig());
    assertWritable(storage);
    const res = await store.removeInsertedImage(storage.storageRoot, input.slug, input.artboardId, input.dcId, input.expected);
    queueMutationSync(storage, input.slug);
    return res;
  });

  server.handle(importDesign, async ({ workspaceId, base64 }, { paseo }) => {
    const config = getConfig();
    const meta = await workspaceInfo(paseo, workspaceId);
    const storage = await resolveStorageLocation({ workspaceRoot: meta.directory, workspaceId: meta.id, config });
    const res = await store.importDesign(storage.storageRoot, Buffer.from(base64, "base64"), {
      workspaceId: meta.id,
      workspaceRoot: meta.directory,
      projectId: meta.projectId,
      project: meta.project,
      projectRootPath: meta.projectRootPath,
      workspaceName: meta.name,
    });
    queueMutationSync(storage, res.slug);
    return res;
  });

  server.handle(editText, async (input, { paseo }) => {
    const storage = await resolveRpcStorage(paseo, input, getConfig());
    assertWritable(storage);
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
    const storage = await resolveRpcStorage(paseo, input, getConfig());
    assertWritable(storage);
    const res = await store.saveTweaks(storage.storageRoot, input.slug, input.values);
    queueMutationSync(storage, input.slug);
    return res;
  });

  server.handle(listHome, async (_input, { paseo }) => {
    const config = await getReadyConfig();
    return buildHomeIndex(paseo, config, { now });
  });

  server.handle(updateHomeDesignStateRpc, async (input, { paseo }) => {
    const config = await getReadyConfig();
    const repoNodeId =
      input.scopeType === "repo" ? await getBoundRepoNodeId(input.scopeId.trim().toLowerCase()) : null;
    const mutated = await mutateLocalHomeCatalog({
      scopeType: input.scopeType,
      scopeId: input.scopeId,
      repoNodeId,
      designId: input.designId,
      slug: input.slug,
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
  });

  server.handle(refreshHomeRemoteRpc, async (input, { paseo }) => {
    const config = await getReadyConfig();
    return refreshHomeRemoteRepos(paseo, config, {
      repositoryId: input.repositoryId,
      force: Boolean(input.force),
      getConfig,
      now,
    });
  });

  server.handle(pullRemoteDesignRpc, async (input, { paseo }) => {
    const config = await getReadyConfig();
    return pullAndPrepareRemoteDesign(paseo, config, input, { getConfig, now });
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
      return { dataUrl: remote.dataUrl, version: remote.version };
    }
    const storage = await resolveRpcStorage(paseo, input, getConfig());
    return store.coverImage(storage.storageRoot, input.slug);
  });

  server.handle(usesCanvas, async ({ workspaceId }, { paseo }) => {
    const config = getConfig();
    const meta = await workspaceInfo(paseo, workspaceId);
    const storage = await resolveStorageLocation({ workspaceRoot: meta.directory, workspaceId: meta.id, config });
    return {
      initialized: await store.isInitialized(storage.storageRoot),
      storagePath: storage.storageRoot,
    };
  });

  server.handle(initCanvas, async ({ workspaceId }, { paseo }) => {
    const config = getConfig();
    const meta = await workspaceInfo(paseo, workspaceId);
    const storage = await resolveStorageLocation({ workspaceRoot: meta.directory, workspaceId: meta.id, config });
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
    return { created, storagePath: storage.storageRoot };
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

  server.handle(inspectDesignAgentRpc, async (input, { paseo }) => {
    const storage = await resolveRpcStorage(paseo, input, getConfig());
    return inspectDesignAgent(paseo, storage, input.slug);
  });

  server.handle(restoreDesignAgentRpc, async (input, { paseo }) => {
    const storage = await resolveRpcStorage(paseo, input, getConfig());
    return restoreDesignAgent(paseo, storage, input.slug, input.agentId);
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
    assertWritable(storage);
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
    const storage = await resolveRpcStorage(paseo, input, config);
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
        const conflicted = hasUnresolvedConflict(sync);
        const defaultStatus = conflicted
          ? "conflict"
          : policy.policy === "blocked_public"
            ? "public_blocked"
            : (sync?.lastStatus ?? "local_only");
        const ready = await isLivingCandidateReady(living, slug, storage.storageRoot);
        let livingStatus = living?.status ?? null;
        let livingLastError = living?.lastError ?? null;
        if (ready && livingStatus && APPLYABLE_CANDIDATE_STATUSES.has(livingStatus)) {
          const liveSafety = await evaluateAutoInstallSafety(
            storage.storageRoot,
            slug,
            living?.startDigest ?? null,
            { requireStartDigest: true },
          ).catch(() => null);
          if (liveSafety) {
            if (liveSafety.safe) {
              livingStatus = "candidate_ready";
              livingLastError = null;
            } else {
              livingStatus = liveSafety.status;
              livingLastError = liveSafety.reason;
            }
          }
        }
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
          livingChangedPaths: living?.changedPaths ?? [],
          livingCandidateReady: ready,
          livingLastError,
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
    const storage = await resolveRpcStorage(paseo, { workspaceId: input.workspaceId }, config);
    assertWritable(storage);
    if (!storage.workspaceRoot) throw new Error("Workspace directory is unavailable on this host.");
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
    const storage = await resolveRpcStorage(paseo, { workspaceId: input.workspaceId }, config);
    assertWritable(storage);
    if (!storage.workspaceRoot) throw new Error("Workspace directory is unavailable on this host.");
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
    const storage = await resolveRpcStorage(paseo, { workspaceId: input.workspaceId }, config);
    assertWritable(storage);
    if (!storage.workspaceRoot) throw new Error("Workspace directory is unavailable on this host.");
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
    const storage = await resolveRpcStorage(paseo, { workspaceId: input.workspaceId }, config);
    assertWritable(storage);
    if (!storage.workspaceRoot) throw new Error("Workspace directory is unavailable on this host.");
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
    const storage = await resolveRpcStorage(paseo, { workspaceId: input.workspaceId }, config);
    assertWritable(storage);
    if (!storage.workspaceRoot) throw new Error("Workspace directory is unavailable on this host.");
    return checkLivingDesigns({
      storageRoot: storage.storageRoot,
      workspaceRoot: storage.workspaceRoot,
      workspaceId: storage.workspaceId,
      config,
      slug: input.slug,
      fetchOrigin: input.fetchOrigin,
      triggerCatchup: input.triggerCatchup,
      paseo,
      now,
    });
  });

  server.handle(applyLivingCandidate, async (input, { paseo }) => {
    const config = await getReadyConfig();
    const storage = await resolveRpcStorage(paseo, { workspaceId: input.workspaceId }, config);
    assertWritable(storage);
    if (input.action === "discard") {
      const res = await discardLivingCandidate({
        storageRoot: storage.storageRoot,
        workspaceRoot: storage.workspaceRoot,
        workspaceId: storage.workspaceId,
        slug: input.slug,
        now,
      });
      return { slug: input.slug, status: res.status, appliedCommit: null };
    }
    const res = await installLivingCandidate({
      storageRoot: storage.storageRoot,
      workspaceRoot: storage.workspaceRoot,
      workspaceId: storage.workspaceId,
      slug: input.slug,
      force: Boolean(input.force),
      now,
    });
    return { slug: input.slug, status: res.status, appliedCommit: res.appliedCommit };
  });
}
