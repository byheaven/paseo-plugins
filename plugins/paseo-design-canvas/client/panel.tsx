import {
  type PluginWorkspacePanelProps,
  usePaseo,
  useRpc,
  useTabState,
  useTranslation,
  useWorkspaceLayout,
} from "@getpaseo/plugin/client";
import { useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Platform, View } from "react-native";
import { z } from "zod";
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
  getDesign,
  getDesignVersion,
  getSyncStatus,
  importDesign,
  initCanvas,
  listDesigns,
  listWorkspaceAgents,
  markCommentsSent,
  moveArtboard,
  moveElement,
  publishPrDecisionCard,
  rememberDesignAgentRpc,
  removeInsertedImage,
  renameDesign,
  resolveSyncConflict,
  saveTweaks,
  syncDesigns,
  updateComment,
  uploadAsset,
} from "../shared/rpc";
import { messages } from "./i18n";
import { selectActiveMainAgentId, sendQueuedToAgent } from "./layout-helper";
import { MobileCanvas } from "./mobile-canvas";
import { type Handoff, listenHandoff, takeHandoff } from "./open";
import { startDesign } from "./start";
import {
  type AgentStatus,
  type CanvasApi,
  type CanvasHandle,
  mountCanvas,
  type PersistedCommentDraft,
  type Translate,
} from "./web/canvas";
import { pickImage, pickZip } from "./web/files";

export const designPanelParamsSchema = z.object({
  agentId: z.string().optional(),
  slug: z.string().optional(),
});
export type DesignPanelParams = z.infer<typeof designPanelParamsSchema>;

const tabStateSchema = z.object({ slug: z.string().nullable() });

export function DesignPanel({
  theme,
  layout,
  navigation,
  workspaceId,
  params,
  revision,
  tab,
}: PluginWorkspacePanelProps<DesignPanelParams>) {
  const paseo = usePaseo();
  const { t, locale } = useTranslation(messages);
  const [tabState, setTabState] = useTabState(tab, tabStateSchema, { slug: null });
  const workspaceLayout = useWorkspaceLayout(workspaceId);
  const useMobileStage = Platform.OS !== "web" || layout.compact;

  const activeLeftAgentId = useWorkspaceLayout(workspaceId, (state) =>
    selectActiveMainAgentId(state, params.agentId ?? null),
  );

  const callListWorkspaceAgents = useRpc(listWorkspaceAgents);
  const agentsQuery = useQuery({
    queryKey: ["workspace-agents", workspaceId],
    queryFn: () => callListWorkspaceAgents({ workspaceId }),
    refetchInterval: 4000,
  });
  const liveAgents = agentsQuery.data?.agents ?? [];

  const activeStatus: AgentStatus = useMemo(() => {
    const match =
      (activeLeftAgentId ? liveAgents.find((a) => a.id === activeLeftAgentId) : undefined) ?? liveAgents[0];
    if (!match) return null;
    if (
      match.status === "initializing" ||
      match.status === "idle" ||
      match.status === "running" ||
      match.status === "error" ||
      match.status === "closed"
    ) {
      return match.status;
    }
    return null;
  }, [liveAgents, activeLeftAgentId]);

  const calls = {
    listDesigns: useRpc(listDesigns),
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
    getSyncStatus: useRpc(getSyncStatus),
    syncDesigns: useRpc(syncDesigns),
    resolveSyncConflict: useRpc(resolveSyncConflict),
    publishPrDecisionCard: useRpc(publishPrDecisionCard),
    checkLivingDesigns: useRpc(checkLivingDesigns),
    applyLivingCandidate: useRpc(applyLivingCandidate),
  };

  const latest = useRef({ calls, paseo, setTabState, liveAgents, activeLeftAgentId });
  latest.current = { calls, paseo, setTabState, liveAgents, activeLeftAgentId };

  // Shared slug, per-design target agent, unsaved comment draft, and handoff state across
  // desktop <-> mobile responsive switches.
  const [selectedSlug, setSelectedSlug] = useState<string | null>(() => {
    const handoff = takeHandoff(workspaceId);
    if (handoff?.kind === "design") return handoff.slug;
    return params.slug ?? tabState.slug;
  });
  const [pinnedBySlug, setPinnedBySlug] = useState<Record<string, string | null>>({});
  const [commentDraftBySlug, setCommentDraftBySlug] = useState<Record<string, PersistedCommentDraft | null>>({});
  const [expectNewKnown, setExpectNewKnown] = useState<readonly string[] | null>(null);
  const selectedSlugRef = useRef<string | null>(selectedSlug);
  selectedSlugRef.current = selectedSlug;
  const pinnedBySlugRef = useRef(pinnedBySlug);
  pinnedBySlugRef.current = pinnedBySlug;
  const commentDraftBySlugRef = useRef(commentDraftBySlug);
  commentDraftBySlugRef.current = commentDraftBySlug;

  const handlePinnedAgentChange = useCallback((slug: string, agentId: string | null) => {
    setPinnedBySlug((prev) => (prev[slug] === agentId ? prev : { ...prev, [slug]: agentId }));
  }, []);

  const handleCommentDraftChange = useCallback((slug: string, draft: PersistedCommentDraft | null) => {
    setCommentDraftBySlug((prev) => ({ ...prev, [slug]: draft }));
  }, []);

  const hostRef = useRef<View>(null);
  const handleRef = useRef<CanvasHandle | null>(null);

  const handleSlugChange = useCallback((nextSlug: string | null) => {
    selectedSlugRef.current = nextSlug;
    setSelectedSlug(nextSlug);
    latest.current.setTabState({ slug: nextSlug });
  }, []);

  useEffect(() => {
    const handoff = takeHandoff(workspaceId);
    const apply = (next: Handoff) => {
      if (next.kind === "design") {
        setExpectNewKnown(null);
        selectedSlugRef.current = next.slug;
        setSelectedSlug(next.slug);
        handleRef.current?.select(next.slug);
      } else {
        setExpectNewKnown(next.known);
        handleRef.current?.expectNew(next.known);
      }
    };
    if (handoff) apply(handoff);
    return listenHandoff(workspaceId, apply);
  }, [workspaceId]);

  useEffect(() => {
    if (!params.slug) return;
    setExpectNewKnown(null);
    selectedSlugRef.current = params.slug;
    setSelectedSlug(params.slug);
    handleRef.current?.select(params.slug);
  }, [params.slug, revision]);

  const api = useMemo<CanvasApi>(
    () => ({
      listDesigns: () => latest.current.calls.listDesigns({ workspaceId }),
      getDesign: (slug) => latest.current.calls.getDesign({ workspaceId, slug }),
      getDesignVersion: async (slug) => (await latest.current.calls.getDesignVersion({ workspaceId, slug })).version,
      addComment: async (slug, body, anchor) =>
        (await latest.current.calls.addComment({ workspaceId, slug, body, anchor })).comment,
      updateComment: async (slug, id, patch) =>
        (await latest.current.calls.updateComment({ workspaceId, slug, id, ...patch })).comment,
      deleteComment: async (slug, id) => {
        await latest.current.calls.deleteComment({ workspaceId, slug, id });
      },
      markSent: async (slug, ids, expectedBodies) =>
        latest.current.calls.markCommentsSent({ workspaceId, slug, ids, ...(expectedBodies ? { expectedBodies } : {}) }),
      moveElement: (slug, artboardId, dcId, style, expected) =>
        latest.current.calls.moveElement({ workspaceId, slug, artboardId, dcId, style, expected }),
      editText: (slug, artboardId, target, before, after, expected) =>
        latest.current.calls.editText({ workspaceId, slug, artboardId, target, before, after, expected }),
      renameDesign: async (slug, title) => {
        await latest.current.calls.renameDesign({ workspaceId, slug, title });
      },
      exportDesign: (slug) => latest.current.calls.exportDesign({ workspaceId, slug }),
      exportArtboardPng: (slug, artboardId, height) =>
        latest.current.calls.exportArtboardPng({ workspaceId, slug, artboardId, height }),
      exportAllPngs: (slug, heights) => latest.current.calls.exportAllPngs({ workspaceId, slug, heights }),
      uploadAsset: (slug, input) => latest.current.calls.uploadAsset({ workspaceId, slug, ...input }),
      removeInsertedImage: (slug, artboardId, dcId, expected) =>
        latest.current.calls.removeInsertedImage({ workspaceId, slug, artboardId, dcId, expected }),
      importDesign: (base64) => latest.current.calls.importDesign({ workspaceId, base64 }),
      pickZip,
      pickImage,
      deleteDesign: async (slug) => (await latest.current.calls.deleteDesign({ workspaceId, slug })).trashedTo,
      saveTweaks: (slug, values) => latest.current.calls.saveTweaks({ workspaceId, slug, values }),
      moveArtboard: async (slug, artboardId, position) => {
        await latest.current.calls.moveArtboard({ workspaceId, slug, artboardId, position });
      },
      sendToAgent: async (targetAgentId, text, messageId, targetSlug) => {
        await sendQueuedToAgent(latest.current.paseo, targetAgentId, text, messageId);
        if (targetSlug) {
          void latest.current.calls.rememberDesignAgent({ workspaceId, slug: targetSlug, agentId: targetAgentId }).catch(() => {});
        }
      },
      createSession: async (slug) => {
        const created = await latest.current.calls.createDesignAgent({ workspaceId, slug });
        await agentsQuery.refetch();
        return { agentId: created.agentId };
      },
      getSyncStatus: (opts) => latest.current.calls.getSyncStatus({ workspaceId, ...(opts ?? {}) }),
      syncDesigns: (opts) => latest.current.calls.syncDesigns({ workspaceId, ...(opts ?? {}) }),
      resolveSyncConflict: (slug, strategy, expected) =>
        latest.current.calls.resolveSyncConflict({
          workspaceId,
          slug,
          strategy,
          ...(expected ?? {}),
        }),
      publishPrDecisionCard: (slug, prNumber) =>
        latest.current.calls.publishPrDecisionCard({ workspaceId, slug, ...(prNumber ? { prNumber } : {}) }),
      checkLivingDesigns: (opts) => latest.current.calls.checkLivingDesigns({ workspaceId, ...(opts ?? {}) }),
      applyLivingCandidate: (slug, action, force) =>
        latest.current.calls.applyLivingCandidate({ workspaceId, slug, action, ...(force ? { force } : {}) }),
      startDesign: (targetAgentId, brief) =>
        startDesign({
          paseo: latest.current.paseo,
          initCanvas: () => latest.current.calls.initCanvas({ workspaceId }),
          agentId: targetAgentId,
          brief,
        }),
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [workspaceId],
  );

  // Desktop wide web mounts the full infinite multi-artboard DOM canvas.
  useEffect(() => {
    if (useMobileStage || Platform.OS !== "web") return;
    const host = hostRef.current as unknown as HTMLElement | null;
    if (!host) return;

    const handle = mountCanvas({
      host,
      t: t as unknown as Translate,
      api,
      theme: theme.colors,
      initialSlug: selectedSlugRef.current,
      initialAgents: latest.current.liveAgents,
      initialActiveLeftAgentId: latest.current.activeLeftAgentId,
      initialPinnedBySlug: pinnedBySlugRef.current,
      onPinnedAgentChange: handlePinnedAgentChange,
      initialCommentDraftBySlug: commentDraftBySlugRef.current,
      onCommentDraftChange: handleCommentDraftChange,
      onSlugChange: handleSlugChange,
    });
    handleRef.current = handle;
    if (expectNewKnown) handle.expectNew(expectNewKnown);

    return () => {
      handle.destroy();
      handleRef.current = null;
    };
    // Remount when switching between mobile/desktop modes, workspace, or locale.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, locale, workspaceId, useMobileStage]);

  useEffect(() => {
    handleRef.current?.setTheme(theme.colors);
  }, [theme]);

  useEffect(() => {
    handleRef.current?.setAgents(liveAgents, activeLeftAgentId);
  }, [liveAgents, activeLeftAgentId, api, locale, useMobileStage]);

  useEffect(() => {
    handleRef.current?.setAgentStatus(activeStatus);
  }, [activeStatus, api, locale, useMobileStage]);

  const activePinnedAgentId = selectedSlug ? (pinnedBySlug[selectedSlug] ?? null) : null;
  const chatTargetId =
    (activePinnedAgentId && liveAgents.some((a) => a.id === activePinnedAgentId) ? activePinnedAgentId : null) ??
    activeLeftAgentId ??
    params.agentId ??
    liveAgents[0]?.id ??
    null;
  const handleBackToChat = useCallback(() => {
    try {
      workspaceLayout.explorer.hide();
    } catch {
      // Ignore if Explorer overlay is not active.
    }
    if (chatTargetId && navigation?.openAgent) {
      navigation.openAgent({ agentId: chatTargetId });
      return;
    }
    if (chatTargetId) {
      try {
        workspaceLayout.open({ panelId: "paseo/agent", params: { agentId: chatTargetId } }, { intent: "reveal" });
      } catch {
        // Ignore fallback failure if workspace layout is unavailable.
      }
    }
  }, [chatTargetId, navigation, workspaceLayout]);

  const handleCreateSession = useCallback(
    async (slug: string) => {
      const created = await latest.current.calls.createDesignAgent({ workspaceId, slug });
      await agentsQuery.refetch();
      return { agentId: created.agentId };
    },
    [agentsQuery, workspaceId],
  );

  if (useMobileStage) {
    return (
      <MobileCanvas
        api={api}
        t={t as unknown as Translate}
        theme={theme.colors}
        selectedSlug={selectedSlug}
        onSlugChange={handleSlugChange}
        expectNewKnown={expectNewKnown}
        onExpectNewMatched={() => setExpectNewKnown(null)}
        liveAgents={liveAgents}
        activeLeftAgentId={activeLeftAgentId}
        pinnedBySlug={pinnedBySlug}
        onPinnedAgentChange={handlePinnedAgentChange}
        commentDraftBySlug={commentDraftBySlug}
        onCommentDraftChange={handleCommentDraftChange}
        agentStatus={activeStatus}
        onBackToChat={chatTargetId ? handleBackToChat : undefined}
        onCreateSession={handleCreateSession}
      />
    );
  }

  return <View ref={hostRef} style={{ flex: 1, position: "relative", overflow: "hidden" }} />;
}
