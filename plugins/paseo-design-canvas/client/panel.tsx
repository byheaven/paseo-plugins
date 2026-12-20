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
  type LaunchModelOption,
  type LaunchModelProviderGroup,
  listDesigns,
  listLaunchModels,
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
  type WorkspaceAgentSummary,
} from "../shared/rpc";
import { messages } from "./i18n";
import { openAgentTabInLeftPane, selectActiveMainAgentId, sendQueuedToAgent } from "./layout-helper";
import { MobileCanvas } from "./mobile-canvas";
import { type Handoff, listenHandoff, takeHandoff } from "./open";
import { startDesign } from "./start";
import {
  type AgentStatus,
  type CanvasApi,
  type CanvasHandle,
  type CreateSessionOptions,
  type LaunchModelsSnapshot,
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

function makeOperationId(): string {
  return `dc-new-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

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

  // Desktop tracks strictly the active left main pane conversation tab (zero fallback drift to old params.agentId, B6).
  // Mobile (no left split pane) falls back to explicit params.agentId when layout has no focused agent tab.
  const layoutLeftAgentId = useWorkspaceLayout(workspaceId, (state) =>
    selectActiveMainAgentId(state, useMobileStage ? (params.agentId ?? null) : null, tab.id),
  );

  // Optimistic newly-created agent state so UI reflects the new left tab immediately before the next 4s poll.
  const [optimisticAgents, setOptimisticAgents] = useState<WorkspaceAgentSummary[]>([]);
  const [pendingNewLeftAgentId, setPendingNewLeftAgentId] = useState<string | null>(null);
  const [mobileBoundAgentId, setMobileBoundAgentId] = useState<string | null>(null);
  const [lastCreatedAgent, setLastCreatedAgent] = useState<{ id: string; title: string } | null>(null);

  const callListWorkspaceAgents = useRpc(listWorkspaceAgents);
  const callListLaunchModels = useRpc(listLaunchModels);

  const agentsQuery = useQuery({
    queryKey: ["workspace-agents", workspaceId],
    queryFn: () => callListWorkspaceAgents({ workspaceId }),
    refetchInterval: 4000,
  });

  const liveAgents = useMemo<WorkspaceAgentSummary[]>(() => {
    const serverAgents = agentsQuery.data?.agents ?? [];
    if (optimisticAgents.length === 0) return serverAgents;
    const seen = new Set(serverAgents.map((a) => a.id));
    const extras = optimisticAgents.filter((a) => !seen.has(a.id));
    return extras.length > 0 ? [...extras, ...serverAgents] : serverAgents;
  }, [agentsQuery.data?.agents, optimisticAgents]);

  // Clear pending desktop override once workspaceLayout reflects the new tab OR user switched left tabs.
  const prevLayoutLeftRef = useRef<string | null>(layoutLeftAgentId);
  useEffect(() => {
    if (pendingNewLeftAgentId && layoutLeftAgentId === pendingNewLeftAgentId) {
      setPendingNewLeftAgentId(null);
    } else if (
      pendingNewLeftAgentId &&
      layoutLeftAgentId &&
      layoutLeftAgentId !== prevLayoutLeftRef.current &&
      layoutLeftAgentId !== pendingNewLeftAgentId
    ) {
      setPendingNewLeftAgentId(null);
    }
    prevLayoutLeftRef.current = layoutLeftAgentId;
  }, [layoutLeftAgentId, pendingNewLeftAgentId]);

  const effectiveLeftAgentId = useMobileStage
    ? (mobileBoundAgentId ?? layoutLeftAgentId)
    : (pendingNewLeftAgentId ?? layoutLeftAgentId);

  const launchModelsQuery = useQuery({
    queryKey: ["launch-models", workspaceId, effectiveLeftAgentId ?? "none"],
    queryFn: () =>
      callListLaunchModels({
        workspaceId,
        activeLeftAgentId: effectiveLeftAgentId ?? null,
      }),
    staleTime: 30_000,
  });

  const launchModels = useMemo<LaunchModelsSnapshot>(
    () => ({
      inherited: (launchModelsQuery.data?.inherited ?? null) as LaunchModelOption | null,
      routes: (launchModelsQuery.data?.routes ?? []) as LaunchModelOption[],
      providers: (launchModelsQuery.data?.providers ?? []) as LaunchModelProviderGroup[],
    }),
    [launchModelsQuery.data],
  );

  const activeStatus: AgentStatus = useMemo(() => {
    const match = effectiveLeftAgentId ? liveAgents.find((a) => a.id === effectiveLeftAgentId) : undefined;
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
  }, [liveAgents, effectiveLeftAgentId]);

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
    listWorkspaceAgents: callListWorkspaceAgents,
    getSyncStatus: useRpc(getSyncStatus),
    syncDesigns: useRpc(syncDesigns),
    resolveSyncConflict: useRpc(resolveSyncConflict),
    publishPrDecisionCard: useRpc(publishPrDecisionCard),
    checkLivingDesigns: useRpc(checkLivingDesigns),
    applyLivingCandidate: useRpc(applyLivingCandidate),
  };

  const latest = useRef({
    calls,
    paseo,
    setTabState,
    liveAgents,
    effectiveLeftAgentId,
    workspaceLayout,
    tabId: tab.id,
    useMobileStage,
    launchModels,
    refetchAgents: agentsQuery.refetch,
    refetchLaunchModels: launchModelsQuery.refetch,
  });
  latest.current = {
    calls,
    paseo,
    setTabState,
    liveAgents,
    effectiveLeftAgentId,
    workspaceLayout,
    tabId: tab.id,
    useMobileStage,
    launchModels,
    refetchAgents: agentsQuery.refetch,
    refetchLaunchModels: launchModelsQuery.refetch,
  };

  const [selectedSlug, setSelectedSlug] = useState<string | null>(() => {
    const handoff = takeHandoff(workspaceId);
    if (handoff?.kind === "design") return handoff.slug;
    return params.slug ?? tabState.slug;
  });
  const [commentDraftBySlug, setCommentDraftBySlug] = useState<Record<string, PersistedCommentDraft | null>>({});
  const [expectNewKnown, setExpectNewKnown] = useState<readonly string[] | null>(null);
  const selectedSlugRef = useRef<string | null>(selectedSlug);
  selectedSlugRef.current = selectedSlug;
  const commentDraftBySlugRef = useRef(commentDraftBySlug);
  commentDraftBySlugRef.current = commentDraftBySlug;
  const createInFlightRef = useRef(false);
  const layoutWatchCleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    return () => {
      layoutWatchCleanupRef.current?.();
      layoutWatchCleanupRef.current = null;
    };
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

  // Unified create-and-open-left-tab controller shared by Desktop & Mobile (2B + 1C + B6 + H4/H5).
  const createSessionInLeftPane = useCallback(
    async (slug: string, options?: CreateSessionOptions): Promise<{ agentId: string; title: string }> => {
      if (createInFlightRef.current) {
        throw new Error("A new conversation is already being created.");
      }
      createInFlightRef.current = true;
      try {
        const operationId = options?.operationId ?? makeOperationId();
        const created = await latest.current.calls.createDesignAgent({
          workspaceId,
          slug,
          operationId,
          ...(options?.provider ? { provider: options.provider } : {}),
          ...(options?.modeId ? { modeId: options.modeId } : {}),
          ...(options?.thinkingOptionId ? { thinkingOptionId: options.thinkingOptionId } : {}),
          inheritFromAgentId: latest.current.effectiveLeftAgentId ?? null,
        });

        const title = created.title ?? `Design: ${slug}`;
        const summary: WorkspaceAgentSummary = {
          id: created.agentId,
          title,
          provider: created.provider ?? "agent",
          model: created.model ?? null,
          status: "idle",
          updatedAt: new Date().toISOString(),
        };

        setOptimisticAgents((prev) => [summary, ...prev.filter((a) => a.id !== created.agentId)]);
        setLastCreatedAgent({ id: created.agentId, title });

        if (latest.current.useMobileStage) {
          setMobileBoundAgentId(created.agentId);
        } else {
          setPendingNewLeftAgentId(created.agentId);
          layoutWatchCleanupRef.current?.();
          const placed = openAgentTabInLeftPane(latest.current.workspaceLayout, {
            agentId: created.agentId,
            canvasTabId: latest.current.tabId,
            compact: false,
          });
          layoutWatchCleanupRef.current = placed.cleanup;
        }

        void latest.current.refetchAgents();
        void latest.current.refetchLaunchModels();
        return { agentId: created.agentId, title };
      } finally {
        createInFlightRef.current = false;
      }
    },
    [workspaceId],
  );

  const openAgentChat = useCallback(
    (agentId: string) => {
      try {
        workspaceLayout.explorer.hide();
      } catch {
        // Ignore if Explorer overlay is not active.
      }
      if (navigation?.openAgent) {
        navigation.openAgent({ agentId });
        return;
      }
      try {
        workspaceLayout.open({ panelId: "paseo/agent", params: { agentId } }, { intent: "reveal" });
      } catch {
        // Ignore fallback failure if workspace layout is unavailable.
      }
    },
    [navigation, workspaceLayout],
  );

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
        // Verify target agent is live & interactive in this workspace before sending (B6: never silently swap).
        const known = latest.current.liveAgents.some((a) => a.id === targetAgentId);
        if (!known) {
          const refreshed = await latest.current.calls.listWorkspaceAgents({ workspaceId }).catch(() => ({ agents: [] }));
          if (!refreshed.agents.some((a) => a.id === targetAgentId)) {
            throw new Error("Target conversation is no longer active in this workspace. Focus an active left chat or click New chat.");
          }
        }
        await sendQueuedToAgent(latest.current.paseo, targetAgentId, text, messageId);
        if (targetSlug) {
          void latest.current.calls.rememberDesignAgent({ workspaceId, slug: targetSlug, agentId: targetAgentId }).catch(() => {});
        }
      },
      createSession: (slug, options) => createSessionInLeftPane(slug, options),
      listLaunchModels: async () => {
        const res = await callListLaunchModels({
          workspaceId,
          activeLeftAgentId: latest.current.effectiveLeftAgentId ?? null,
        });
        return {
          inherited: res.inherited,
          routes: res.routes,
          providers: res.providers,
        };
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
    [workspaceId, createSessionInLeftPane],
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
      initialActiveLeftAgentId: latest.current.effectiveLeftAgentId,
      initialLaunchModels: latest.current.launchModels,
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
    handleRef.current?.setAgents(liveAgents, effectiveLeftAgentId);
  }, [liveAgents, effectiveLeftAgentId, api, locale, useMobileStage]);

  useEffect(() => {
    handleRef.current?.setLaunchModels?.(launchModels);
  }, [launchModels, api, locale, useMobileStage]);

  useEffect(() => {
    handleRef.current?.setAgentStatus(activeStatus);
  }, [activeStatus, api, locale, useMobileStage]);

  const chatTargetId =
    (effectiveLeftAgentId && liveAgents.some((a) => a.id === effectiveLeftAgentId) ? effectiveLeftAgentId : null) ??
    lastCreatedAgent?.id ??
    liveAgents[0]?.id ??
    null;

  const handleBackToChat = useCallback(() => {
    if (chatTargetId) openAgentChat(chatTargetId);
  }, [chatTargetId, openAgentChat]);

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
        activeLeftAgentId={effectiveLeftAgentId}
        launchModels={launchModels}
        commentDraftBySlug={commentDraftBySlug}
        onCommentDraftChange={handleCommentDraftChange}
        agentStatus={activeStatus}
        onBackToChat={chatTargetId ? handleBackToChat : undefined}
        onOpenAgent={openAgentChat}
        onCreateSession={createSessionInLeftPane}
      />
    );
  }

  return <View ref={hostRef} style={{ flex: 1, position: "relative", overflow: "hidden" }} />;
}
