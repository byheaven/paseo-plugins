import { useRpc } from "@getpaseo/plugin/client";
import {
  addComment,
  applyLivingCandidate,
  checkLivingDesigns,
  createDesignAgent,
  deleteComment,
  deleteDesign,
  editText,
  exportAllPngs,
  exportArtboardPng,
  exportDesign,
  findDesignPlace,
  getDesign,
  getDesignVersion,
  getLivingImpact,
  getSyncStatus,
  importDesign,
  initCanvas,
  listDesigns,
  listHome,
  listLaunchModels,
  listWorkspaceAgents,
  markCommentsSent,
  markDesignSeen,
  markLivingAligned,
  moveArtboard,
  moveElement,
  publishPrDecisionCard,
  pullRemoteDesign,
  rememberDesignAgentRpc,
  removeInsertedImage,
  renameDesign,
  resolveSyncConflict,
  restoreLivingBaselines,
  saveTweaks,
  startDesignChat,
  syncDesigns,
  syncLivingDesign,
  undoLivingRefresh,
  updateComment,
  uploadAsset,
  verifyWorkspaceAgent,
} from "../shared/rpc";
import { openVideo, readVideo } from "../shared/video";
import { markHomeDirty } from "./cross-host-home-store";
import type {
  CanvasApi,
  CatalogDesignEntry,
  CatalogProjectGroup,
  DesignCatalogSnapshot,
  DesignList,
} from "./web/canvas";

/** Where a design is: beside the chat of a workspace, or just in its project's folder. */
export type DesignTarget = { workspaceId: string; storageKey?: undefined } | { storageKey: string; workspaceId?: undefined };

export function useCanvasCalls() {
  return {
    listDesigns: useRpc(listDesigns),
    listHome: useRpc(listHome),
    pullRemoteDesign: useRpc(pullRemoteDesign),
    getDesign: useRpc(getDesign),
    getDesignVersion: useRpc(getDesignVersion),
    addComment: useRpc(addComment),
    updateComment: useRpc(updateComment),
    deleteComment: useRpc(deleteComment),
    markCommentsSent: useRpc(markCommentsSent),
    initCanvas: useRpc(initCanvas),
    moveElement: useRpc(moveElement),
    moveArtboard: useRpc(moveArtboard),
    editText: useRpc(editText),
    saveTweaks: useRpc(saveTweaks),
    deleteDesign: useRpc(deleteDesign),
    renameDesign: useRpc(renameDesign),
    exportDesign: useRpc(exportDesign),
    exportArtboardPng: useRpc(exportArtboardPng),
    exportAllPngs: useRpc(exportAllPngs),
    uploadAsset: useRpc(uploadAsset),
    removeInsertedImage: useRpc(removeInsertedImage),
    importDesign: useRpc(importDesign),
    rememberDesignAgent: useRpc(rememberDesignAgentRpc),
    createDesignAgent: useRpc(createDesignAgent),
    listWorkspaceAgents: useRpc(listWorkspaceAgents),
    verifyWorkspaceAgent: useRpc(verifyWorkspaceAgent),
    getSyncStatus: useRpc(getSyncStatus),
    syncDesigns: useRpc(syncDesigns),
    resolveSyncConflict: useRpc(resolveSyncConflict),
    publishPrDecisionCard: useRpc(publishPrDecisionCard),
    checkLivingDesigns: useRpc(checkLivingDesigns),
    applyLivingCandidate: useRpc(applyLivingCandidate),
    getLivingImpact: useRpc(getLivingImpact),
    syncLivingDesign: useRpc(syncLivingDesign),
    undoLivingRefresh: useRpc(undoLivingRefresh),
    markLivingAligned: useRpc(markLivingAligned),
    restoreLivingBaselines: useRpc(restoreLivingBaselines),
    findDesignPlace: useRpc(findDesignPlace),
    startDesignChat: useRpc(startDesignChat),
    listLaunchModels: useRpc(listLaunchModels),
    markDesignSeen: useRpc(markDesignSeen),
    openVideo: useRpc(openVideo),
    readVideo: useRpc(readVideo),
  };
}

export type CanvasCalls = ReturnType<typeof useCanvasCalls>;

/** Everything a canvas does to the design itself, which needs no workspace and no chat. */
export function storageCanvasApi(
  calls: () => CanvasCalls,
  target: DesignTarget,
  // Turning Living Design off removes its calls, so the canvas shows no status and offers no action for it.
  options: { livingEnabled: boolean },
) {
  return {
    getDesign: (slug) => calls().getDesign({ ...target, slug }),
    getDesignVersion: async (slug) => (await calls().getDesignVersion({ ...target, slug })).version,
    addComment: async (slug, body, anchor) =>
      (await calls().addComment({ ...target, slug, body, anchor })).comment,
    updateComment: async (slug, id, patch) =>
      (await calls().updateComment({ ...target, slug, id, ...patch })).comment,
    deleteComment: async (slug, id) => {
      await calls().deleteComment({ ...target, slug, id });
    },
    markSent: async (slug, ids, expectedBodies) =>
      calls().markCommentsSent({ ...target, slug, ids, ...(expectedBodies ? { expectedBodies } : {}) }),
    openVideo: (slug, artboardId, wholeFile) =>
      calls().openVideo({ ...target, slug, artboardId, ...(wholeFile ? { wholeFile } : {}) }),
    readVideo: (key, offset, length) => calls().readVideo({ key, offset, length }),
    moveElement: (slug, artboardId, dcId, style, expected) =>
      calls().moveElement({ ...target, slug, artboardId, dcId, style, expected }),
    editText: (slug, artboardId, text, before, after, expected) =>
      calls().editText({ ...target, slug, artboardId, target: text, before, after, expected }),
    renameDesign: async (slug, title) => {
      await calls().renameDesign({ ...target, slug, title });
      markHomeDirty();
    },
    exportDesign: (slug) => calls().exportDesign({ ...target, slug }),
    exportArtboardPng: (slug, artboardId, height) =>
      calls().exportArtboardPng({ ...target, slug, artboardId, height }),
    exportAllPngs: (slug, heights) => calls().exportAllPngs({ ...target, slug, heights }),
    uploadAsset: (slug, input) => calls().uploadAsset({ ...target, slug, ...input }),
    removeInsertedImage: (slug, artboardId, dcId, expected) =>
      calls().removeInsertedImage({ ...target, slug, artboardId, dcId, expected }),
    importDesign: async (base64) => {
      const res = await calls().importDesign({ ...target, base64 });
      markHomeDirty();
      return res;
    },
    deleteDesign: async (slug) => {
      const res = await calls().deleteDesign({ ...target, slug });
      markHomeDirty();
      return res.trashedTo;
    },
    saveTweaks: (slug, values) => calls().saveTweaks({ ...target, slug, values }),
    moveArtboard: async (slug, artboardId, position) => {
      await calls().moveArtboard({ ...target, slug, artboardId, position });
    },
    getSyncStatus: (opts) => calls().getSyncStatus({ ...target, ...(opts ?? {}) }),
    syncDesigns: async (opts) => {
      const res = await calls().syncDesigns({ ...target, ...(opts ?? {}) });
      markHomeDirty();
      return res;
    },
    resolveSyncConflict: async (slug, strategy, expected) => {
      const res = await calls().resolveSyncConflict({ ...target, slug, strategy, ...(expected ?? {}) });
      markHomeDirty();
      return res;
    },
    publishPrDecisionCard: (slug, prNumber) =>
      calls().publishPrDecisionCard({ ...target, slug, ...(prNumber ? { prNumber } : {}) }),
    ...(options.livingEnabled
      ? {
          checkLivingDesigns: (opts) => calls().checkLivingDesigns({ ...target, ...(opts ?? {}) }),
          getLivingImpact: (slug, opts) => calls().getLivingImpact({ ...target, slug, ...(opts ?? {}) }),
          syncLivingDesign: (slug) => calls().syncLivingDesign({ ...target, slug }),
          undoLivingRefresh: (slug, runId) => calls().undoLivingRefresh({ ...target, slug, runId }),
          markLivingAligned: (slug, opts) => calls().markLivingAligned({ ...target, slug, ...(opts ?? {}) }),
          restoreLivingBaselines: (slug, snapshot) => calls().restoreLivingBaselines({ ...target, slug, snapshot }),
          applyLivingCandidate: (slug, expectedRunId) => calls().applyLivingCandidate({ ...target, slug, expectedRunId }),
        } satisfies Partial<CanvasApi>
      : {}),
  } satisfies Partial<CanvasApi>;
}

export async function listCatalog(
  calls: CanvasCalls,
  listed: DesignList | null,
  unassignedLabel: string,
  workspaceId: string | null,
): Promise<DesignCatalogSnapshot> {
  const home = await calls.listHome({});
  const current =
    (workspaceId
      ? (home.projects.find((p) => p.activeWorkspaceId === workspaceId) ??
        home.projects.find((p) => p.designs.some((d) => d.workspaceId === workspaceId)))
      : undefined) ??
    (listed?.projectId ? home.projects.find((p) => p.projectId === listed.projectId) : undefined) ??
    (listed?.repositoryId ? home.projects.find((p) => p.repositoryId === listed.repositoryId) : undefined) ??
    null;

  const groups: CatalogProjectGroup[] = [];
  for (const project of home.projects) {
    const isCurrentProject = project === current;
    const label = project.unassigned || !project.project.trim() ? unassignedLabel : project.project;
    const designs: CatalogDesignEntry[] = project.designs
      .filter((d) => !d.archived)
      .map((d) => ({
        cardId: d.cardId,
        slug: d.slug,
        designId: d.designId ?? null,
        title: d.title,
        source: d.source,
        projectKey: project.projectKey,
        projectLabel: label,
        isCurrentProject,
        isHere:
          isCurrentProject &&
          d.source === "local" &&
          Boolean(listed?.designs.some((own) => own.slug === d.slug && (own.designId ?? null) === (d.designId ?? null))),
        workspaceId: d.workspaceId,
        storageKey: d.storageKey,
        directory: d.directory,
        repositoryId: d.repositoryId,
        remoteCommit: d.remoteCommit,
        remoteContentDigest: d.remoteContentDigest ?? null,
        pinned: d.pinned,
        archived: d.archived,
        artboards: d.artboards,
        openComments: d.openComments,
        error: d.error,
      }));
    if (designs.length > 0) groups.push({ projectKey: project.projectKey, label, isCurrentProject, designs });
  }
  groups.sort((a, b) => Number(b.isCurrentProject) - Number(a.isCurrentProject));
  return { currentProjectKey: current?.projectKey ?? null, groups };
}
