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
  verifyWorkspaceAgent,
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

  // Optimistic newly-created agent state (pruned once observed in server poll or after grace window, H11).
  const [optimisticAgents, setOptimisticAgents] = useState<Array<{ agent: WorkspaceAgentSummary; createdAt: number }>>([]);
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

  // Prune optimistic entries once the server poll returns them or after the short post-create grace period (H11).
  useEffect(() => {
    if (!agentsQuery.dataUpdatedAt) return;
    const serverIds = new Set((agentsQuery.data?.agents ?? []).map((a) => a.id));
    setOptimisticAgents((prev) => {
      if (prev.length === 0) return prev;
      const next = prev.filter(
        (entry) => !serverIds.has(entry.agent.id) && agentsQuery.dataUpdatedAt - entry.createdAt < 12_000,
      );
      return next.length === prev.length ? prev : next;
    });
  }, [agentsQuery.data?.agents, agentsQuery.dataUpdatedAt]);

  const liveAgents = useMemo<WorkspaceAgentSummary[]>(() => {
    const serverAgents = agentsQuery.data?.agents ?? [];
    if (optimisticAgents.length === 0) return serverAgents;
    const seen = new Set(serverAgents.map((a) => a.id));
    const extras = optimisticAgents.filter((entry) => !seen.has(entry.agent.id)).map((entry) => entry.agent);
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
    verifyWorkspaceAgent: useRpc(verifyWorkspaceAgent),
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

  const initialHandoffRef = useRef<Handoff | undefined>(undefined);
  if (initialHandoffRef.current === undefined) {
    initialHandoffRef.current = takeHandoff(workspaceId);
  }
  const [selectedSlug, setSelectedSlug] = useState<string | null>(() => {
    const handoff = initialHandoffRef.current;
    if (handoff?.kind === "design") return handoff.slug;
    return params.slug ?? tabState.slug;
  });
  const [remoteOpened, setRemoteOpened] = useState<boolean>(() => {
    const handoff = initialHandoffRef.current;
    return Boolean(handoff?.kind === "design" && handoff.remoteOpened);
  });
  const [commentDraftBySlug, setCommentDraftBySlug] = useState<Record<string, PersistedCommentDraft | null>>({});
  const [expectNewKnown, setExpectNewKnown] = useState<readonly string[] | null>(null);
  const selectedSlugRef = useRef<string | null>(selectedSlug);
  selectedSlugRef.current = selectedSlug;
  const remoteOpenedRef = useRef<boolean>(remoteOpened);
  remoteOpenedRef.current = remoteOpened;
  const commentDraftBySlugRef = useRef(commentDraftBySlug);
  commentDraftBySlugRef.current = commentDraftBySlug;
  const createInFlightRef = useRef(false);
  const pendingCreateOpRef = useRef<{
    signature: string;
    operationId: string;
    created?: { agentId: string; title: string; provider: string; model: string | null };
  } | null>(null);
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
        setRemoteOpened(Boolean(next.remoteOpened));
        selectedSlugRef.current = next.slug;
        setSelectedSlug(next.slug);
        handleRef.current?.select(next.slug);
      } else {
        setRemoteOpened(false);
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

  // Unified create-and-open-left-tab controller shared by Desktop & Mobile (2B + 1C + H12 + M2).
  const createSessionInLeftPane = useCallback(
    async (
      slug: string,
      options?: CreateSessionOptions,
    ): Promise<{ agentId: string; title: string; openedInLeftPane: boolean }> => {
      if (createInFlightRef.current) {
        throw new Error("A new conversation is already being created.");
      }
      createInFlightRef.current = true;
      try {
        const signature = JSON.stringify({
          slug,
          provider: options?.provider ?? null,
          modeId: options?.modeId ?? null,
          thinkingOptionId: options?.thinkingOptionId ?? null,
        });
        let pending = pendingCreateOpRef.current;
        if (!pending || pending.signature !== signature) {
          pending = {
            signature,
            operationId: options?.operationId ?? makeOperationId(),
          };
          pendingCreateOpRef.current = pending;
        }

        let created = pending.created;
        if (!created) {
          const res = await latest.current.calls.createDesignAgent({
            workspaceId,
            slug,
            operationId: pending.operationId,
            ...(options?.provider ? { provider: options.provider } : {}),
            ...(options?.modeId ? { modeId: options.modeId } : {}),
            ...(options?.thinkingOptionId ? { thinkingOptionId: options.thinkingOptionId } : {}),
            inheritFromAgentId: latest.current.effectiveLeftAgentId ?? null,
          });
          created = {
            agentId: res.agentId,
            title: res.title ?? `Design: ${slug}`,
            provider: res.provider ?? "agent",
            model: res.model ?? null,
          };
          pending.created = created;
        }

        const title = created.title;
        const summary: WorkspaceAgentSummary = {
          id: created.agentId,
          title,
          provider: created.provider,
          model: created.model,
          status: "idle",
          updatedAt: new Date().toISOString(),
        };

        const nowMs = Date.now();
        setOptimisticAgents((prev) => [
          { agent: summary, createdAt: nowMs },
          ...prev.filter((entry) => entry.agent.id !== created!.agentId),
        ]);
        setLastCreatedAgent({ id: created.agentId, title });

        let openedInLeftPane = false;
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
          openedInLeftPane = placed.openedInLeftPane;
          layoutWatchCleanupRef.current = placed.cleanup;
        }

        // Clear pending logical op only after creation + placement completed cleanly.
        pendingCreateOpRef.current = null;

        void latest.current.refetchAgents();
        void latest.current.refetchLaunchModels();
        return { agentId: created.agentId, title, openedInLeftPane };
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
        // Always perform live exact-ID verification before sending so archived/moved/closed sessions
        // are NEVER resurrected or silently swapped (H11).
        const check = await latest.current.calls.verifyWorkspaceAgent({ workspaceId, agentId: targetAgentId });
        if (!check.valid) {
          setOptimisticAgents((prev) => prev.filter((entry) => entry.agent.id !== targetAgentId));
          setPendingNewLeftAgentId((prev) => (prev === targetAgentId ? null : prev));
          setMobileBoundAgentId((prev) => (prev === targetAgentId ? null : prev));
          void latest.current.refetchAgents();
          throw new Error(
            check.reason ??
              "Target conversation is no longer active in this workspace. Focus an active left chat or click New chat.",
          );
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
      remoteOpened: remoteOpenedRef.current,
      onOpenAgent: openAgentChat,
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
    (lastCreatedAgent && liveAgents.some((a) => a.id === lastCreatedAgent.id) ? lastCreatedAgent.id : null);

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
        remoteOpened={remoteOpened}
        onBackToChat={chatTargetId ? handleBackToChat : undefined}
        onOpenAgent={openAgentChat}
        onCreateSession={createSessionInLeftPane}
      />
    );
  }

  return <View ref={hostRef} style={{ flex: 1, position: "relative", overflow: "hidden" }} />;
}
