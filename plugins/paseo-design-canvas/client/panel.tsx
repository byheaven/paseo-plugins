import {
  type PluginClientContext,
  type PluginWorkspacePanelProps,
  usePaseo,
  useRpc,
  useSettings,
  useTabState,
  useTranslation,
  useWorkspaceLayout,
} from "@getpaseo/plugin/client";
import { useQuery } from "@tanstack/react-query";
import {
  type ComponentType,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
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
  getLivingImpact,
  getSyncStatus,
  importDesign,
  initCanvas,
  type LaunchModelOption,
  type LaunchModelProviderGroup,
  listDesigns,
  listHome,
  listLaunchModels,
  listWorkspaceAgents,
  markCommentsSent,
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
  syncDesigns,
  syncLivingDesign,
  undoLivingRefresh,
  updateComment,
  uploadAsset,
  verifyWorkspaceAgent,
  type WorkspaceAgentSummary,
} from "../shared/rpc";
import { designCanvasSettings, type PanelPlacement } from "../shared/settings";
import { markHomeDirty } from "./cross-host-home-store";
import type { DesignActivity } from "./design-activity";
import { messages } from "./i18n";
import {
  designPanelIdentity,
  isTabShown,
  openAgentTabInLeftPane,
  openDesignInSiblingTab,
  registerMountedDesignTab,
  selectActiveMainAgentId,
  sendQueuedToAgent,
} from "./layout-helper";
import { MobileCanvas } from "./mobile-canvas";
import {
  type Handoff,
  listenHandoff,
  listenTabHandoff,
  openDesignFromHome,
  takeHandoff,
  takeTabHandoff,
} from "./open";
import { startDesign } from "./start";
import {
  type AgentStatus,
  type CanvasApi,
  type CanvasHandle,
  type CatalogDesignEntry,
  type CatalogProjectGroup,
  type CreateSessionOptions,
  type DesignCatalogSnapshot,
  type LaunchModelsSnapshot,
  mountCanvas,
  type PersistedCommentDraft,
  type Translate,
} from "./web/canvas";
import { pickImage, pickZip } from "./web/files";

export const designPanelParamsSchema = z.object({
  agentId: z.string().optional(),
  slug: z.string().optional(),
  storageKey: z.string().optional(),
  title: z.string().optional(),
});
export type DesignPanelParams = z.infer<typeof designPanelParamsSchema>;

const tabStateSchema = z.object({ slug: z.string().nullable() });

function makeOperationId(): string {
  return `dc-new-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

export function designPanel(
  client: PluginClientContext,
  activity: DesignActivity,
): ComponentType<PluginWorkspacePanelProps<DesignPanelParams>> {
  return function BoundDesignPanel(props) {
    return <DesignPanel {...props} client={client} activity={activity} />;
  };
}

export function DesignPanel({
  theme,
  layout,
  navigation,
  openScreen,
  workspaceId,
  params,
  revision,
  tab,
  client,
  activity,
}: PluginWorkspacePanelProps<DesignPanelParams> & { client: PluginClientContext; activity: DesignActivity }) {
  const paseo = usePaseo();
  const { t, locale } = useTranslation(messages);
  const settings = useSettings(designCanvasSettings);
  const defaultPlacement: PanelPlacement = settings.status === "ready" ? settings.values.defaultPlacement : "explorer";
  const [tabState, setTabState] = useTabState(tab, tabStateSchema, { slug: null });
  const workspaceLayout = useWorkspaceLayout(workspaceId);
  const useMobileStage = Platform.OS !== "web" || layout.compact;
  const { id: tabId, setTitle } = tab;

  // Tabs saved before archived designs opened in a fresh workspace can still point at a bare storage folder.
  const archivedStorageKey = params.storageKey ?? null;
  const storageTarget = useMemo<{ workspaceId?: string; storageKey?: string }>(
    () => (archivedStorageKey ? { storageKey: archivedStorageKey } : { workspaceId }),
    [archivedStorageKey, workspaceId],
  );
  const storageTargetKey = archivedStorageKey ? `sk:${archivedStorageKey}` : `ws:${workspaceId}`;
  const boundWorkspaceId = archivedStorageKey ? null : workspaceId;
  // Turning Living Design off removes its calls, so the canvas shows no status and offers no action for it.
  const livingEnabled = settings.status !== "ready" || settings.values.livingCatchupEnabled;
  const livingWorkspaceId = livingEnabled ? boundWorkspaceId : null;
  const isPinnedTab = !useMobileStage && Boolean(params.slug);

  const [currentTitle, setCurrentTitle] = useState<string | null>(params.title ?? null);

  useEffect(() => {
    setTitle(currentTitle || params.title || null);
  }, [currentTitle, params.title, setTitle]);

  // Desktop tracks strictly the active left main pane conversation tab (zero fallback drift to old params.agentId, B6).
  const layoutLeftAgentId = useWorkspaceLayout(workspaceId, (state) =>
    archivedStorageKey
      ? null
      : selectActiveMainAgentId(state, useMobileStage ? (params.agentId ?? null) : null, tabId),
  );

  // Optimistic newly-created agent state (pruned once observed in server poll or after grace window, H11).
  const [optimisticAgents, setOptimisticAgents] = useState<Array<{ agent: WorkspaceAgentSummary; createdAt: number }>>([]);
  const [pendingNewLeftAgentId, setPendingNewLeftAgentId] = useState<string | null>(null);
  const [mobileBoundAgentId, setMobileBoundAgentId] = useState<string | null>(null);
  const [lastCreatedAgent, setLastCreatedAgent] = useState<{ id: string; title: string } | null>(null);

  const callListWorkspaceAgents = useRpc(listWorkspaceAgents);
  const callListLaunchModels = useRpc(listLaunchModels);

  const agentsQuery = useQuery({
    queryKey: ["workspace-agents", boundWorkspaceId ?? "none"],
    queryFn: () => (boundWorkspaceId ? callListWorkspaceAgents({ workspaceId: boundWorkspaceId }) : Promise.resolve({ agents: [] })),
    enabled: Boolean(boundWorkspaceId),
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
    queryKey: ["launch-models", boundWorkspaceId ?? "none", effectiveLeftAgentId ?? "none"],
    queryFn: () =>
      boundWorkspaceId
        ? callListLaunchModels({
            workspaceId: boundWorkspaceId,
            activeLeftAgentId: effectiveLeftAgentId ?? null,
          })
        : Promise.resolve({ inherited: null, routes: [], providers: [] }),
    enabled: Boolean(boundWorkspaceId),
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
    listWorkspaceAgents: callListWorkspaceAgents,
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
  };

  /** The designs this tab can open by name, as last listed. */
  const listedRef = useRef<Awaited<ReturnType<typeof calls.listDesigns>> | null>(null);

  const latest = useRef({
    calls,
    paseo,
    client,
    navigation,
    openScreen,
    defaultPlacement,
    compact: layout.compact,
    setTabState,
    liveAgents,
    effectiveLeftAgentId,
    workspaceLayout,
    tabId,
    useMobileStage,
    boundWorkspaceId,
    isPinnedTab,
    launchModels,
    refetchAgents: agentsQuery.refetch,
    refetchLaunchModels: launchModelsQuery.refetch,
  });
  latest.current = {
    calls,
    paseo,
    client,
    navigation,
    openScreen,
    defaultPlacement,
    compact: layout.compact,
    setTabState,
    liveAgents,
    effectiveLeftAgentId,
    workspaceLayout,
    tabId,
    useMobileStage,
    boundWorkspaceId,
    isPinnedTab,
    launchModels,
    refetchAgents: agentsQuery.refetch,
    refetchLaunchModels: launchModelsQuery.refetch,
  };

  const initialHandoffRef = useRef<Handoff | undefined>(undefined);
  if (initialHandoffRef.current === undefined) {
    initialHandoffRef.current = takeTabHandoff(tabId) ?? (!isPinnedTab ? takeHandoff(workspaceId) : undefined);
  }
  const [selectedSlug, setSelectedSlug] = useState<string | null>(() => {
    if (params.slug) return params.slug;
    const handoff = initialHandoffRef.current;
    if (handoff?.kind === "design") return handoff.slug;
    return tabState.slug;
  });
  const [commentDraftBySlug, setCommentDraftBySlug] = useState<Record<string, PersistedCommentDraft | null>>({});
  const [expectNewKnown, setExpectNewKnown] = useState<readonly string[] | null>(null);
  const selectedSlugRef = useRef<string | null>(selectedSlug);
  selectedSlugRef.current = selectedSlug;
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
    if (!latest.current.isPinnedTab) {
      latest.current.setTabState({ slug: nextSlug });
    }
  }, []);

  // Register this tab's live design identity so sibling opens coalesce cleanly even with `"default"` tabs.
  useEffect(() => {
    if (!selectedSlug) return;
    return registerMountedDesignTab(
      tabId,
      designPanelIdentity({ slug: selectedSlug, storageKey: archivedStorageKey ?? undefined }),
    );
  }, [tabId, selectedSlug, archivedStorageKey]);

  const changes = useSyncExternalStore(activity.subscribe, () => activity.changesIn(workspaceId));
  const isShown = useWorkspaceLayout(workspaceId, (state) => isTabShown(state, tabId));
  useEffect(() => {
    const change = archivedStorageKey ? undefined : changes.find(({ slug }) => slug === selectedSlug);
    if (isShown && change) activity.markShown(change, change.changedAt);
  }, [activity, changes, isShown, selectedSlug, archivedStorageKey]);

  // Listen to targeted tab handoffs (never clobbering sibling design tabs), plus workspace `kind: "new"` for default tabs.
  useEffect(() => {
    const apply = (next: Handoff) => {
      if (next.kind === "design") {
        if (latest.current.isPinnedTab && params.slug && next.slug !== params.slug) return;
        setExpectNewKnown(null);
        selectedSlugRef.current = next.slug;
        setSelectedSlug(next.slug);
        handleRef.current?.select(next.slug);
      } else if (!latest.current.isPinnedTab) {
        setExpectNewKnown(next.known);
        handleRef.current?.expectNew(next.known);
      }
    };
    const tabPending = takeTabHandoff(tabId);
    if (tabPending) apply(tabPending);
    const stopTab = listenTabHandoff(tabId, apply);
    const stopWs = isPinnedTab
      ? () => {}
      : listenHandoff(workspaceId, (next) => {
          if (next.kind === "new") apply(next);
        });
    return () => {
      stopTab();
      stopWs();
    };
  }, [tabId, workspaceId, isPinnedTab, params.slug]);

  useEffect(() => {
    if (!params.slug) return;
    setExpectNewKnown(null);
    selectedSlugRef.current = params.slug;
    setSelectedSlug(params.slug);
    handleRef.current?.select(params.slug);
  }, [params.slug, params.storageKey, revision]);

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
          const targetWs = latest.current.boundWorkspaceId;
          if (!targetWs) {
            throw new Error("Cannot create a conversation for a read-only archived design.");
          }
          const res = await latest.current.calls.createDesignAgent({
            workspaceId: targetWs,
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

  const listAllDesignsForCatalog = useCallback(async (): Promise<DesignCatalogSnapshot> => {
    const home = await latest.current.calls.listHome({});
    const listed = listedRef.current;
    const current =
      home.projects.find((p) => p.activeWorkspaceId === workspaceId) ??
      home.projects.find((p) => p.designs.some((d) => d.workspaceId === workspaceId)) ??
      (listed?.projectId ? home.projects.find((p) => p.projectId === listed.projectId) : undefined) ??
      (listed?.repositoryId ? home.projects.find((p) => p.repositoryId === listed.repositoryId) : undefined) ??
      null;

    const groups: CatalogProjectGroup[] = [];
    for (const project of home.projects) {
      const isCurrentProject = project === current;
      const label = project.unassigned || !project.project.trim() ? t("homeUnassignedProject") : project.project;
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
  }, [t, workspaceId]);

  const openCatalogDesign = useCallback(
    async (entry: CatalogDesignEntry): Promise<void> => {
      let slug = entry.slug;
      if (entry.isCurrentProject && entry.source === "remote" && boundWorkspaceId) {
        if (!entry.repositoryId) throw new Error("This design has no repository to download it from.");
        const pulled = await latest.current.calls.pullRemoteDesign({
          repositoryId: entry.repositoryId,
          slug,
          designId: entry.designId,
          expectedCommit: entry.remoteCommit,
          expectedContentDigest: entry.remoteContentDigest,
          workspaceId: boundWorkspaceId,
        });
        slug = pulled.slug;
      } else if (!entry.isHere) {
        const { agentError } = await openDesignFromHome({
          client,
          navigation: latest.current.navigation,
          source: entry.source,
          repositoryId: entry.repositoryId,
          designId: entry.designId,
          remoteCommit: entry.remoteCommit,
          remoteContentDigest: entry.remoteContentDigest,
          workspaceId: entry.workspaceId,
          storageKey: entry.storageKey,
          slug,
          placement: latest.current.defaultPlacement,
          compact: latest.current.compact,
        });
        if (agentError) throw new Error(agentError);
        return;
      }

      if (latest.current.useMobileStage) {
        handleSlugChange(slug);
        return;
      }
      openDesignInSiblingTab(latest.current.workspaceLayout, {
        currentTabId: latest.current.tabId,
        slug,
        title: entry.title,
      });
    },
    [boundWorkspaceId, client, handleSlugChange],
  );

  const api = useMemo<CanvasApi>(
    () => ({
      listDesigns: async () => {
        const res = await latest.current.calls.listDesigns(storageTarget);
        listedRef.current = res;
        return {
          ...res,
          workspaceId: storageTarget.workspaceId ?? null,
          storageKey: storageTarget.workspaceId ? null : (res.storageKey ?? storageTarget.storageKey ?? null),
        };
      },
      listAllDesigns: listAllDesignsForCatalog,
      openCatalogDesign,
      getDesign: (slug) => latest.current.calls.getDesign({ ...storageTarget, slug }),
      getDesignVersion: async (slug) => (await latest.current.calls.getDesignVersion({ ...storageTarget, slug })).version,
      addComment: async (slug, body, anchor) =>
        (await latest.current.calls.addComment({ ...storageTarget, slug, body, anchor })).comment,
      updateComment: async (slug, id, patch) =>
        (await latest.current.calls.updateComment({ ...storageTarget, slug, id, ...patch })).comment,
      deleteComment: async (slug, id) => {
        await latest.current.calls.deleteComment({ ...storageTarget, slug, id });
      },
      markSent: async (slug, ids, expectedBodies) =>
        latest.current.calls.markCommentsSent({ ...storageTarget, slug, ids, ...(expectedBodies ? { expectedBodies } : {}) }),
      moveElement: (slug, artboardId, dcId, style, expected) =>
        latest.current.calls.moveElement({ ...storageTarget, slug, artboardId, dcId, style, expected }),
      editText: (slug, artboardId, target, before, after, expected) =>
        latest.current.calls.editText({ ...storageTarget, slug, artboardId, target, before, after, expected }),
      renameDesign: async (slug, title) => {
        await latest.current.calls.renameDesign({ ...storageTarget, slug, title });
        markHomeDirty();
      },
      exportDesign: (slug) => latest.current.calls.exportDesign({ ...storageTarget, slug }),
      exportArtboardPng: (slug, artboardId, height) =>
        latest.current.calls.exportArtboardPng({ ...storageTarget, slug, artboardId, height }),
      exportAllPngs: (slug, heights) => latest.current.calls.exportAllPngs({ ...storageTarget, slug, heights }),
      uploadAsset: (slug, input) => latest.current.calls.uploadAsset({ ...storageTarget, slug, ...input }),
      removeInsertedImage: (slug, artboardId, dcId, expected) =>
        latest.current.calls.removeInsertedImage({ ...storageTarget, slug, artboardId, dcId, expected }),
      importDesign: async (base64) => {
        const ws = latest.current.boundWorkspaceId;
        if (!ws) throw new Error("Cannot import into a read-only archive.");
        const res = await latest.current.calls.importDesign({ workspaceId: ws, base64 });
        markHomeDirty();
        return res;
      },
      pickZip,
      pickImage,
      deleteDesign: async (slug) => {
        const res = await latest.current.calls.deleteDesign({ ...storageTarget, slug });
        markHomeDirty();
        return res.trashedTo;
      },
      saveTweaks: (slug, values) => latest.current.calls.saveTweaks({ ...storageTarget, slug, values }),
      moveArtboard: async (slug, artboardId, position) => {
        await latest.current.calls.moveArtboard({ ...storageTarget, slug, artboardId, position });
      },
      sendToAgent: async (targetAgentId, text, messageId, targetSlug) => {
        const targetWs = latest.current.boundWorkspaceId;
        if (!targetWs) {
          throw new Error("This design has no active owning workspace to receive messages.");
        }
        // Always perform live exact-ID verification against the design's owning workspace (H11).
        const check = await latest.current.calls.verifyWorkspaceAgent({ workspaceId: targetWs, agentId: targetAgentId });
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
          void latest.current.calls.rememberDesignAgent({ ...storageTarget, slug: targetSlug, agentId: targetAgentId }).catch(() => {});
        }
      },
      createSession: boundWorkspaceId ? (slug, options) => createSessionInLeftPane(slug, options) : undefined,
      listLaunchModels: boundWorkspaceId
        ? async () => {
            const res = await callListLaunchModels({
              workspaceId: boundWorkspaceId,
              activeLeftAgentId: latest.current.effectiveLeftAgentId ?? null,
            });
            return {
              inherited: res.inherited,
              routes: res.routes,
              providers: res.providers,
            };
          }
        : undefined,
      getSyncStatus: (opts) => latest.current.calls.getSyncStatus({ ...storageTarget, ...(opts ?? {}) }),
      syncDesigns: boundWorkspaceId
        ? async (opts) => {
            const res = await latest.current.calls.syncDesigns({ workspaceId: boundWorkspaceId, ...(opts ?? {}) });
            markHomeDirty();
            return res;
          }
        : undefined,
      resolveSyncConflict: boundWorkspaceId
        ? async (slug, strategy, expected) => {
            const res = await latest.current.calls.resolveSyncConflict({
              workspaceId: boundWorkspaceId,
              slug,
              strategy,
              ...(expected ?? {}),
            });
            markHomeDirty();
            return res;
          }
        : undefined,
      publishPrDecisionCard: boundWorkspaceId
        ? (slug, prNumber) =>
            latest.current.calls.publishPrDecisionCard({
              workspaceId: boundWorkspaceId,
              slug,
              ...(prNumber ? { prNumber } : {}),
            })
        : undefined,
      ...(livingWorkspaceId
        ? {
            checkLivingDesigns: (opts) =>
              latest.current.calls.checkLivingDesigns({ workspaceId: livingWorkspaceId, ...(opts ?? {}) }),
            getLivingImpact: (slug, opts) =>
              latest.current.calls.getLivingImpact({ workspaceId: livingWorkspaceId, slug, ...(opts ?? {}) }),
            syncLivingDesign: (slug) =>
              latest.current.calls.syncLivingDesign({ workspaceId: livingWorkspaceId, slug }),
            undoLivingRefresh: (slug, runId) =>
              latest.current.calls.undoLivingRefresh({ workspaceId: livingWorkspaceId, slug, runId }),
            markLivingAligned: (slug, opts) =>
              latest.current.calls.markLivingAligned({ workspaceId: livingWorkspaceId, slug, ...(opts ?? {}) }),
            restoreLivingBaselines: (slug, snapshot) =>
              latest.current.calls.restoreLivingBaselines({ workspaceId: livingWorkspaceId, slug, snapshot }),
            applyLivingCandidate: (slug, expectedRunId) =>
              latest.current.calls.applyLivingCandidate({ workspaceId: livingWorkspaceId, slug, expectedRunId }),
          } satisfies Partial<CanvasApi>
        : {}),
      startDesign: boundWorkspaceId
        ? (targetAgentId, brief) =>
            startDesign({
              paseo: latest.current.paseo,
              initCanvas: () => latest.current.calls.initCanvas({ workspaceId: boundWorkspaceId }),
              agentId: targetAgentId,
              brief,
            })
        : undefined,
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [storageTargetKey, boundWorkspaceId, livingWorkspaceId, createSessionInLeftPane, listAllDesignsForCatalog, openCatalogDesign],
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
      pinnedSlug: isPinnedTab ? (params.slug ?? null) : null,
      onTitleChange: setCurrentTitle,
      initialAgents: latest.current.liveAgents,
      initialActiveLeftAgentId: latest.current.effectiveLeftAgentId,
      initialLaunchModels: latest.current.launchModels,
      initialCommentDraftBySlug: commentDraftBySlugRef.current,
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
    // Remount when switching between mobile/desktop modes, workspace, storage binding, or locale.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, locale, workspaceId, storageTargetKey, useMobileStage, isPinnedTab, params.slug]);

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
        key={storageTargetKey}
        api={api}
        t={t as unknown as Translate}
        theme={theme.colors}
        fontSize={theme.fontSize}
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
        onTitleChange={setCurrentTitle}
        onBackToChat={chatTargetId ? handleBackToChat : undefined}
        onOpenAgent={openAgentChat}
        onCreateSession={boundWorkspaceId ? createSessionInLeftPane : undefined}
      />
    );
  }

  return <View ref={hostRef} style={{ flex: 1, position: "relative", overflow: "hidden" }} />;
}
