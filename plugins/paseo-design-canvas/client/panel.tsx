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
import { type ComponentType, useCallback, useEffect, useMemo, useRef, useState } from "react";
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
  refreshHomeRemote,
  rememberDesignAgentRpc,
  removeInsertedImage,
  renameDesign,
  resolveSyncConflict,
  restoreLivingBaselines,
  saveTweaks,
  startLivingRefresh,
  suggestLivingScopes,
  summarizeLivingImpact,
  syncDesigns,
  updateComment,
  updateLivingScopes,
  uploadAsset,
  verifyWorkspaceAgent,
  type WorkspaceAgentSummary,
} from "../shared/rpc";
import { designCanvasSettings, type PanelPlacement } from "../shared/settings";
import { messages } from "./i18n";
import {
  canonicalDesignKey,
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
import { PREVIEW_SCREEN_ID } from "./preview";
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
  sourceWorkspaceId: z.string().optional(),
  title: z.string().optional(),
});
export type DesignPanelParams = z.infer<typeof designPanelParamsSchema>;

const tabStateSchema = z.object({ slug: z.string().nullable() });

function makeOperationId(): string {
  return `dc-new-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

export function designPanel(client: PluginClientContext): ComponentType<PluginWorkspacePanelProps<DesignPanelParams>> {
  return function BoundDesignPanel(props) {
    return <DesignPanel {...props} client={client} />;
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
}: PluginWorkspacePanelProps<DesignPanelParams> & { client?: PluginClientContext }) {
  const paseo = usePaseo();
  const { t, locale } = useTranslation(messages);
  const settings = useSettings(designCanvasSettings);
  const defaultPlacement: PanelPlacement = settings.status === "ready" ? settings.values.defaultPlacement : "explorer";
  const [tabState, setTabState] = useTabState(tab, tabStateSchema, { slug: null });
  const workspaceLayout = useWorkspaceLayout(workspaceId);
  const useMobileStage = Platform.OS !== "web" || layout.compact;
  const { id: tabId, setTitle } = tab;

  // On mobile compact stage (no desktop sibling tabs), in-place switching within the same project
  // may temporarily rebind storage to a sibling worktree or orphaned storageKey.
  const [mobileBinding, setMobileBinding] = useState<{
    sourceWorkspaceId: string | null;
    storageKey: string | null;
    workspaceName: string | null;
    slug: string;
    title: string | null;
  } | null>(null);

  const effectiveSourceWorkspaceId = useMobileStage && mobileBinding
    ? mobileBinding.sourceWorkspaceId
    : (params.sourceWorkspaceId ?? null);
  const effectiveStorageKey = useMobileStage && mobileBinding
    ? mobileBinding.storageKey
    : (!effectiveSourceWorkspaceId ? (params.storageKey ?? null) : null);

  // Strictly mutually exclusive storage target for all design RPCs (never pass both workspaceId and storageKey!).
  const storageTarget = useMemo<{ workspaceId?: string; storageKey?: string }>(() => {
    if (effectiveSourceWorkspaceId) return { workspaceId: effectiveSourceWorkspaceId };
    if (effectiveStorageKey) return { storageKey: effectiveStorageKey };
    return { workspaceId };
  }, [effectiveSourceWorkspaceId, effectiveStorageKey, workspaceId]);

  const storageTargetKey = storageTarget.workspaceId
    ? `ws:${storageTarget.workspaceId}`
    : `sk:${storageTarget.storageKey ?? ""}`;
  const isSiblingWorktree = Boolean(effectiveSourceWorkspaceId && effectiveSourceWorkspaceId !== workspaceId);
  const isOrphanedExternal = Boolean(!effectiveSourceWorkspaceId && effectiveStorageKey);
  const boundWorkspaceId = effectiveSourceWorkspaceId ?? (isOrphanedExternal ? null : workspaceId);
  // Turning Living Design off removes its calls, so the canvas shows no status and offers no action for it.
  const livingEnabled = settings.status !== "ready" || settings.values.livingCatchupEnabled;
  const livingWorkspaceId = livingEnabled ? boundWorkspaceId : null;
  const isPinnedTab = !useMobileStage && Boolean(params.slug);

  const [siblingWorkspaceName, setSiblingWorkspaceName] = useState<string | null>(null);
  const [currentTitle, setCurrentTitle] = useState<string | null>(params.title ?? null);

  useEffect(() => {
    setTitle(currentTitle || params.title || null);
  }, [currentTitle, params.title, setTitle]);

  // Desktop tracks strictly the active left main pane conversation tab (zero fallback drift to old params.agentId, B6).
  // When viewing a sibling worktree's design in a tab inside `workspaceId`, NEVER auto-bind `workspaceId`'s left chat
  // so comments can never be sent to the wrong worktree's agent.
  const layoutLeftAgentId = useWorkspaceLayout(workspaceId, (state) =>
    isSiblingWorktree || isOrphanedExternal
      ? null
      : selectActiveMainAgentId(state, useMobileStage ? (params.agentId ?? null) : null, tabId),
  );

  // Optimistic newly-created agent state (pruned once observed in server poll or after grace window, H11).
  const [optimisticAgents, setOptimisticAgents] = useState<Array<{ agent: WorkspaceAgentSummary; createdAt: number }>>([]);
  const [pendingNewLeftAgentId, setPendingNewLeftAgentId] = useState<string | null>(null);
  const [mobileBoundAgentId, setMobileBoundAgentId] = useState<string | null>(null);
  const [siblingBoundAgentByWs, setSiblingBoundAgentByWs] = useState<Record<string, string>>({});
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
    : isSiblingWorktree
      ? (boundWorkspaceId ? (siblingBoundAgentByWs[boundWorkspaceId] ?? null) : null)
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
    refreshHomeRemote: useRpc(refreshHomeRemote),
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
    summarizeLivingImpact: useRpc(summarizeLivingImpact),
    startLivingRefresh: useRpc(startLivingRefresh),
    markLivingAligned: useRpc(markLivingAligned),
    restoreLivingBaselines: useRpc(restoreLivingBaselines),
    suggestLivingScopes: useRpc(suggestLivingScopes),
    updateLivingScopes: useRpc(updateLivingScopes),
  };

  const panelMetaRef = useRef<{
    projectId: string | null;
    repositoryId: string | null;
    storageKey: string | null;
  }>({ projectId: null, repositoryId: null, storageKey: null });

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
    storageTarget,
    boundWorkspaceId,
    isSiblingWorktree,
    isOrphanedExternal,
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
    storageTarget,
    boundWorkspaceId,
    isSiblingWorktree,
    isOrphanedExternal,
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
    const key = canonicalDesignKey({
      slug: selectedSlug,
      sourceWorkspaceId: effectiveSourceWorkspaceId,
      storageKey: effectiveStorageKey,
      panelWorkspaceId: effectiveSourceWorkspaceId || effectiveStorageKey ? null : workspaceId,
    });
    return registerMountedDesignTab(tabId, { workspaceId, canonicalKey: key, slug: selectedSlug });
  }, [tabId, workspaceId, selectedSlug, effectiveSourceWorkspaceId, effectiveStorageKey]);

  // Listen to targeted tab handoffs (never clobbering sibling design tabs), plus workspace `kind: "new"` for default tabs.
  useEffect(() => {
    const apply = (next: Handoff) => {
      if (next.kind === "design") {
        if (latest.current.isPinnedTab && params.slug && next.slug !== params.slug) return;
        setExpectNewKnown(null);
        setMobileBinding(null);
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
    setMobileBinding(null);
    selectedSlugRef.current = params.slug;
    setSelectedSlug(params.slug);
    handleRef.current?.select(params.slug);
  }, [params.slug, params.sourceWorkspaceId, params.storageKey, revision]);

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
        } else if (latest.current.isSiblingWorktree) {
          const targetWs = latest.current.boundWorkspaceId;
          if (targetWs) {
            setSiblingBoundAgentByWs((prev) => ({ ...prev, [targetWs]: created!.agentId }));
          }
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

  const listAllDesignsForCatalog = useCallback(
    async (opts?: {
      refreshRemote?: boolean;
      onRemoteRefreshed?(fresh: DesignCatalogSnapshot): void;
    }): Promise<DesignCatalogSnapshot> => {
      const buildSnapshot = (home: Awaited<ReturnType<typeof latest.current.calls.listHome>>): DesignCatalogSnapshot => {
        const curTarget = latest.current.storageTarget;
        const curMeta = panelMetaRef.current;

        // Resolve the canonical HomeProject that owns the panel's workspaceId.
        const matchedProject =
          home.projects.find((p) => p.activeWorkspaceId === workspaceId) ??
          home.projects.find((p) => p.designs.some((d) => d.workspaceId === workspaceId)) ??
          (curMeta.projectId ? home.projects.find((p) => p.projectId === curMeta.projectId) : undefined) ??
          (curMeta.repositoryId ? home.projects.find((p) => p.repositoryId === curMeta.repositoryId) : undefined) ??
          null;
        const currentProjectKey = matchedProject?.projectKey ?? null;

        // Update sibling workspace name if this tab points to a sibling worktree.
        if (latest.current.isSiblingWorktree && curTarget.workspaceId) {
          const hit = home.projects
            .flatMap((p) => p.designs)
            .find((d) => d.workspaceId === curTarget.workspaceId && d.workspaceName);
          if (hit?.workspaceName) setSiblingWorkspaceName(hit.workspaceName);
        }

        const groups: CatalogProjectGroup[] = [];
        for (const proj of home.projects) {
          const isCurrentProject = Boolean(currentProjectKey && proj.projectKey === currentProjectKey);
          const label = proj.unassigned || !proj.project.trim() ? t("homeUnassignedProject") : proj.project;
          const visibleDesigns = proj.designs.filter((d) => !d.archived);
          if (visibleDesigns.length === 0) continue;

          const entries: CatalogDesignEntry[] = visibleDesigns.map((d) => {
            const isCurrentStorage = Boolean(
              d.source === "local" &&
                ((curTarget.workspaceId && d.workspaceId === curTarget.workspaceId) ||
                  (curTarget.storageKey && d.storageKey === curTarget.storageKey) ||
                  (!curTarget.storageKey && curMeta.storageKey && d.storageKey === curMeta.storageKey && d.workspaceId === curTarget.workspaceId)),
            );
            return {
              cardId: d.cardId,
              slug: d.slug,
              designId: d.designId ?? null,
              title: d.title,
              source: d.source,
              projectKey: proj.projectKey,
              projectLabel: label,
              projectActiveWorkspaceId: proj.activeWorkspaceId,
              isCurrentProject,
              isCurrentStorage,
              workspaceId: d.workspaceId,
              storageKey: d.storageKey,
              directory: d.directory,
              workspaceName: d.workspaceName,
              repositoryId: d.repositoryId,
              remoteCommit: d.remoteCommit,
              remoteContentDigest: d.remoteContentDigest ?? null,
              pinned: d.pinned,
              archived: d.archived,
              artboards: d.artboards,
              openComments: d.openComments,
              ...(d.contentConflict ? { contentConflict: true } : {}),
              error: d.error,
            };
          });
          groups.push({ projectKey: proj.projectKey, label, isCurrentProject, designs: entries });
        }

        // Pin the current project group at the top.
        groups.sort((a, b) => {
          if (a.isCurrentProject !== b.isCurrentProject) return a.isCurrentProject ? -1 : 1;
          return 0;
        });
        return { currentProjectKey, groups };
      };

      const initialSnapshot = buildSnapshot(await latest.current.calls.listHome({}));
      if (opts?.refreshRemote) {
        void latest.current.calls
          .refreshHomeRemote({ force: false })
          .then(async (res) => {
            if (res.refreshedRepos.length > 0 || res.syncedCatalogs.length > 0) {
              const fresh = buildSnapshot(await latest.current.calls.listHome({}));
              opts.onRemoteRefreshed?.(fresh);
            }
          })
          .catch(() => null);
      }
      return initialSnapshot;
    },
    [t, workspaceId],
  );

  const openCatalogDesign = useCallback(
    async (entry: CatalogDesignEntry): Promise<void> => {
      // 1. Same project (1B + 2A): desktop opens a new sibling tab in the same pane; mobile switches in-place.
      if (entry.isCurrentProject) {
        let targetSlug = entry.slug;
        let targetWsId: string | null = entry.workspaceId;
        let targetStorageKey: string | null = entry.storageKey;

        if (entry.source === "remote") {
          if (!entry.repositoryId) throw new Error("Remote design is missing repository identity.");
          const pulled = await latest.current.calls.pullRemoteDesign({
            repositoryId: entry.repositoryId,
            slug: entry.slug,
            designId: entry.designId ?? null,
            expectedCommit: entry.remoteCommit ?? null,
            expectedContentDigest: entry.remoteContentDigest ?? null,
            workspaceId,
          });
          targetSlug = pulled.slug;
          targetWsId = pulled.workspaceId;
          targetStorageKey = pulled.storageKey;
        }

        if (latest.current.useMobileStage) {
          const nextSourceWs = targetWsId && targetWsId !== workspaceId ? targetWsId : null;
          const nextStorageKey = !targetWsId ? targetStorageKey : null;
          setMobileBinding({
            sourceWorkspaceId: nextSourceWs,
            storageKey: nextStorageKey,
            workspaceName: entry.workspaceName,
            slug: targetSlug,
            title: entry.title,
          });
          selectedSlugRef.current = targetSlug;
          setSelectedSlug(targetSlug);
          return;
        }

        openDesignInSiblingTab(latest.current.workspaceLayout, {
          currentTabId: latest.current.tabId,
          currentWorkspaceId: workspaceId,
          slug: targetSlug,
          sourceWorkspaceId: targetWsId && targetWsId !== workspaceId ? targetWsId : null,
          storageKey: !targetWsId ? targetStorageKey : null,
          title: entry.title,
        });
        return;
      }

      // 2. Different project (1B): jump directly to that project's own workspace/canvas.
      const boundClient = latest.current.client;
      if (!boundClient) {
        throw new Error("Cross-project navigation requires plugin client context.");
      }
      const result = await openDesignFromHome({
        client: boundClient,
        navigation: latest.current.navigation,
        source: entry.source,
        repositoryId: entry.repositoryId,
        designId: entry.designId,
        remoteCommit: entry.remoteCommit,
        remoteContentDigest: entry.remoteContentDigest,
        preferredWorkspaceId: entry.projectActiveWorkspaceId,
        workspaceId: entry.workspaceId,
        storageKey: entry.storageKey,
        directory: entry.directory,
        slug: entry.slug,
        placement: latest.current.defaultPlacement,
        compact: latest.current.compact,
      });
      if (result.kind === "archived" && result.info.storageKey) {
        latest.current.openScreen({
          screenId: PREVIEW_SCREEN_ID,
          params: { storageKey: result.info.storageKey, slug: result.info.slug },
        });
      } else if (result.kind === "orphaned") {
        latest.current.openScreen({
          screenId: PREVIEW_SCREEN_ID,
          params: { storageKey: result.storageKey, slug: result.slug },
        });
      }
    },
    [workspaceId],
  );

  const api = useMemo<CanvasApi>(
    () => ({
      listDesigns: async () => {
        const res = await latest.current.calls.listDesigns(storageTarget);
        if (!latest.current.isSiblingWorktree && !latest.current.isOrphanedExternal) {
          panelMetaRef.current = {
            projectId: res.projectId ?? null,
            repositoryId: res.repositoryId ?? null,
            storageKey: res.storageKey ?? null,
          };
        }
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
      },
      exportDesign: (slug) => latest.current.calls.exportDesign({ ...storageTarget, slug }),
      exportArtboardPng: (slug, artboardId, height) =>
        latest.current.calls.exportArtboardPng({ ...storageTarget, slug, artboardId, height }),
      exportAllPngs: (slug, heights) => latest.current.calls.exportAllPngs({ ...storageTarget, slug, heights }),
      uploadAsset: (slug, input) => latest.current.calls.uploadAsset({ ...storageTarget, slug, ...input }),
      removeInsertedImage: (slug, artboardId, dcId, expected) =>
        latest.current.calls.removeInsertedImage({ ...storageTarget, slug, artboardId, dcId, expected }),
      importDesign: (base64) => {
        const ws = latest.current.boundWorkspaceId;
        if (!ws) return Promise.reject(new Error("Cannot import into a read-only archive."));
        return latest.current.calls.importDesign({ workspaceId: ws, base64 });
      },
      pickZip,
      pickImage,
      deleteDesign: async (slug) => (await latest.current.calls.deleteDesign({ ...storageTarget, slug })).trashedTo,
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
          setSiblingBoundAgentByWs((prev) => {
            if (prev[targetWs] !== targetAgentId) return prev;
            const next = { ...prev };
            delete next[targetWs];
            return next;
          });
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
        ? (opts) => latest.current.calls.syncDesigns({ workspaceId: boundWorkspaceId, ...(opts ?? {}) })
        : undefined,
      resolveSyncConflict: boundWorkspaceId
        ? (slug, strategy, expected) =>
            latest.current.calls.resolveSyncConflict({
              workspaceId: boundWorkspaceId,
              slug,
              strategy,
              ...(expected ?? {}),
            })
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
            summarizeLivingImpact: (slug, opts) =>
              latest.current.calls.summarizeLivingImpact({ workspaceId: livingWorkspaceId, slug, ...(opts ?? {}) }),
            startLivingRefresh: (slug, artboardIds, opts) =>
              latest.current.calls.startLivingRefresh({ workspaceId: livingWorkspaceId, slug, artboardIds, ...(opts ?? {}) }),
            markLivingAligned: (slug, opts) =>
              latest.current.calls.markLivingAligned({ workspaceId: livingWorkspaceId, slug, ...(opts ?? {}) }),
            restoreLivingBaselines: (slug, snapshot) =>
              latest.current.calls.restoreLivingBaselines({ workspaceId: livingWorkspaceId, slug, snapshot }),
            suggestLivingScopes: (slug) =>
              latest.current.calls.suggestLivingScopes({ workspaceId: livingWorkspaceId, slug }),
            updateLivingScopes: (slug, scopes) =>
              latest.current.calls.updateLivingScopes({ workspaceId: livingWorkspaceId, slug, ...scopes }),
            applyLivingCandidate: (slug, action, expectedRunId) =>
              latest.current.calls.applyLivingCandidate({
                workspaceId: livingWorkspaceId,
                slug,
                action,
                ...(expectedRunId ? { expectedRunId } : {}),
              }),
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

  const siblingWorkspaceNotice = useMemo(() => {
    if (!isSiblingWorktree || !effectiveSourceWorkspaceId) return null;
    const wsName =
      (useMobileStage ? mobileBinding?.workspaceName : null) ??
      siblingWorkspaceName ??
      effectiveSourceWorkspaceId;
    return {
      workspaceName: wsName,
      onOpenWorkspace: () => {
        navigation?.openWorkspace({ workspaceId: effectiveSourceWorkspaceId });
      },
    };
  }, [isSiblingWorktree, effectiveSourceWorkspaceId, useMobileStage, mobileBinding?.workspaceName, siblingWorkspaceName, navigation]);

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
      siblingWorkspaceNotice,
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
    handleRef.current?.setSiblingWorkspaceNotice?.(siblingWorkspaceNotice);
  }, [siblingWorkspaceNotice]);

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
        siblingWorkspaceNotice={siblingWorkspaceNotice}
        onTitleChange={setCurrentTitle}
        onBackToChat={chatTargetId ? handleBackToChat : undefined}
        onOpenAgent={openAgentChat}
        onCreateSession={boundWorkspaceId ? createSessionInLeftPane : undefined}
      />
    );
  }

  return <View ref={hostRef} style={{ flex: 1, position: "relative", overflow: "hidden" }} />;
}
