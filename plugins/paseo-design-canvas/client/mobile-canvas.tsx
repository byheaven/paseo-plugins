import type { PluginHostProps } from "@getpaseo/plugin/client";
import {
  HtmlFrame,
  type HtmlFrameErrorEvent,
  type HtmlFrameHandle,
  Icon,
  Modal,
  ScrollView,
  TextInput,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { ActivityIndicator, AppState, Pressable, Text, View } from "react-native";
import { type Comment, type CommentStatus, isOpen, type Rect } from "../shared/design";
import { applyTweaksPrompt, buildStableMessageId, commentsPrompt } from "../shared/prompts";
import type { ArtboardView, DesignSummary, DesignSyncItem, DesignView, RepoPolicyStatus, WorkspaceAgentSummary } from "../shared/rpc";
import {
  fromRuntimeSchema,
  type Picked,
  type Pin,
  PROTOCOL_MARK,
  type RuntimeCommand,
} from "../shared/runtime-protocol";
import {
  checkValue,
  effectiveValue,
  formatValue,
  overrides,
  prune,
  type Tweak,
  type TweakValue,
  type TweakValues,
} from "../shared/tweaks";
import { PLUGIN_ICON_SVG } from "./icons";
import { isRenderableComponent, resolveEffectiveTargetAgent } from "./layout-helper";
import {
  hasLivingTracking,
  livingBar,
  LivingImpactController,
  type LivingImpactHost,
  type LivingNotice,
  livingNoticeText,
  staleArtboardIds,
} from "./living-impact";
import { LivingBarView, LivingImpactSheet, LivingImpactSheetFooter, type LivingUndo } from "./mobile-living";
import {
  type AgentStatus,
  type CanvasApi,
  type CatalogDesignEntry,
  type CreateSessionOptions,
  type DesignCatalogSnapshot,
  type DesignList,
  formatRegionBadge,
  type LaunchModelsSnapshot,
  type PersistedCommentDraft,
  type Translate,
} from "./web/canvas";
import { canPickFiles, fileToBase64 } from "./web/files";
import { buildMobileArtboardHtml } from "./web/mobile-runtime";

type Colors = PluginHostProps["theme"]["colors"];
type MobileMode = "preview" | "comment";

const LIVING_FOCUS_RECHECK_MS = 5_000;
const LIVING_UNDO_MS = 8_000;

const COLOR_PRESETS = ["#d97757", "#3b82f6", "#16a34a", "#f59e0b", "#ec4899", "#8b5cf6", "#111827", "#ffffff"];

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function makeInstanceId(): string {
  return `mc-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function humanAnchorTarget(anchor: { text?: string; dcId?: string; tag: string }): string {
  const snippet = (anchor.text ?? "").replace(/\s+/g, " ").trim();
  if (snippet) {
    const clipped = snippet.length > 34 ? `${snippet.slice(0, 34)}…` : snippet;
    return `“${clipped}”`;
  }
  if (anchor.dcId) return `#${anchor.dcId}`;
  return `<${anchor.tag}>`;
}

export interface MobileCanvasProps {
  api: CanvasApi;
  t: Translate;
  theme: Colors;
  fontSize?: PluginHostProps["theme"]["fontSize"];
  selectedSlug: string | null;
  onSlugChange: (slug: string | null) => void;
  expectNewKnown?: readonly string[] | null;
  onExpectNewMatched?: () => void;
  liveAgents: readonly WorkspaceAgentSummary[];
  activeLeftAgentId: string | null;
  launchModels?: LaunchModelsSnapshot;
  commentDraftBySlug?: Readonly<Record<string, PersistedCommentDraft | null>>;
  onCommentDraftChange?: (slug: string, draft: PersistedCommentDraft | null) => void;
  agentStatus: AgentStatus;
  readOnly?: boolean;
  siblingWorkspaceNotice?: { workspaceName: string; onOpenWorkspace(): void } | null;
  onTitleChange?: (title: string | null) => void;
  onBackToChat?: () => void;
  onOpenAgent?: (agentId: string) => void;
  onCreateSession?: (
    slug: string,
    options?: CreateSessionOptions,
  ) => Promise<{ agentId: string; title?: string; openedInLeftPane?: boolean }>;
  pollMs?: number;
}

type PendingCommentDraft = {
  slug: string;
  epoch: number;
  artboardId: string;
  artboardTitle: string;
  picked: Picked;
};

type SelectedCommentModal = {
  slug: string;
  epoch: number;
  commentId: string;
  editing: boolean;
  draftBody: string;
};

export function MobileCanvas({
  api,
  t,
  theme,
  fontSize,
  selectedSlug,
  onSlugChange,
  expectNewKnown = null,
  onExpectNewMatched,
  liveAgents,
  activeLeftAgentId,
  launchModels,
  commentDraftBySlug,
  onCommentDraftChange,
  agentStatus,
  readOnly: forcedReadOnly = false,
  siblingWorkspaceNotice = null,
  onTitleChange,
  onBackToChat,
  onOpenAgent,
  onCreateSession,
  pollMs = 2500,
}: MobileCanvasProps) {
  const toast = useToast();
  const hasHtmlFrame = isRenderableComponent(HtmlFrame);

  // Core loaded state
  const [list, setList] = useState<DesignList | null>(null);
  const [design, setDesign] = useState<DesignView | null>(null);
  const [activeBoardId, setActiveBoardId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  // Interactive UI state (defaults to interactive Browse/Preview mode)
  const [mode, setMode] = useState<MobileMode>("preview");
  const modeRef = useRef<MobileMode>("preview");
  modeRef.current = mode;
  const [commentTool, setCommentTool] = useState<"tap" | "box">("tap");
  const [commentTipDismissed, setCommentTipDismissed] = useState(false);
  const [zoomTipDismissed, setZoomTipDismissed] = useState(false);
  const [zoomState, setZoomState] = useState<{ zoom: number; fitZoom: number; isFit: boolean }>({
    zoom: 1,
    fitZoom: 1,
    isFit: true,
  });
  const [creatingSession, setCreatingSession] = useState(false);
  const [modelPickerOpen, setModelPickerOpen] = useState(false);
  const [recentChatBanner, setRecentChatBanner] = useState<{ agentId: string; text: string } | null>(null);
  const [tweakValues, setTweakValues] = useState<TweakValues>({});
  const [showResolved, setShowResolved] = useState(false);

  // Modal sheets
  const [designsSheetOpen, setDesignsSheetOpen] = useState(false);
  const [catalogSnapshot, setCatalogSnapshot] = useState<DesignCatalogSnapshot | null>(null);
  const [openingCatalogCardId, setOpeningCatalogCardId] = useState<string | null>(null);
  const lastCatalogRemoteRefreshRef = useRef(0);
  const [commentsSheetOpen, setCommentsSheetOpen] = useState(false);
  const [tweaksSheetOpen, setTweaksSheetOpen] = useState(false);
  const [newCommentDraft, setNewCommentDraft] = useState<PendingCommentDraft | null>(null);
  const [newCommentText, setNewCommentText] = useState("");
  const [submittingComment, setSubmittingComment] = useState(false);
  const [commentModal, setCommentModal] = useState<SelectedCommentModal | null>(null);
  const [mutatingComment, setMutatingComment] = useState(false);
  const [sending, setSending] = useState(false);
  const [applyingTweaks, setApplyingTweaks] = useState(false);
  const [renamingSlug, setRenamingSlug] = useState<string | null>(null);
  const [renameText, setRenameText] = useState("");
  const [confirmDeleteSlug, setConfirmDeleteSlug] = useState<string | null>(null);
  const [colorDrafts, setColorDrafts] = useState<Record<string, string>>({});
  const [syncBusy, setSyncBusy] = useState(false);
  const [syncOverview, setSyncOverview] = useState<{
    repositoryId: string | null;
    policy: RepoPolicyStatus;
    policyReason: string | null;
    bySlug: Record<string, DesignSyncItem>;
  } | null>(null);

  // Identity, async isolation & HtmlFrame bridge refs
  const frameRef = useRef<HtmlFrameHandle>(null);
  const instanceIdRef = useRef<string>(makeInstanceId());
  const frameReadyRef = useRef(false);
  const pendingFocusRectRef = useRef<{ boardId: string; rect: Rect; pinId?: string } | null>(null);
  const mountedRef = useRef(true);
  const selectionEpochRef = useRef(0);
  const loadEpochRef = useRef(0);
  const currentSlugRef = useRef<string | null>(selectedSlug);
  const designRef = useRef<DesignView | null>(null);
  const listRef = useRef<DesignList | null>(null);
  const sendInFlightRef = useRef(false);
  const writeGenBySlugRef = useRef<Map<string, number>>(new Map());
  const deletingSlugsRef = useRef<Set<string>>(new Set());
  const slugGenerationRef = useRef<Map<string, number>>(new Map());
  const pendingTweakTimerRef = useRef<{ slug: string; values: TweakValues; timer: ReturnType<typeof setTimeout> } | null>(
    null,
  );
  const tweakSavingBySlugRef = useRef<Map<string, Promise<void>>>(new Map());
  const tweaksInFlightBySlugRef = useRef<Map<string, number>>(new Map());
  const apiRef = useRef(api);
  apiRef.current = api;
  const onSlugChangeRef = useRef(onSlugChange);
  onSlugChangeRef.current = onSlugChange;
  const expectNewKnownRef = useRef(expectNewKnown);
  expectNewKnownRef.current = expectNewKnown;
  const onExpectNewMatchedRef = useRef(onExpectNewMatched);
  onExpectNewMatchedRef.current = onExpectNewMatched;
  const commentDraftBySlugRef = useRef(commentDraftBySlug);
  commentDraftBySlugRef.current = commentDraftBySlug;
  const onCommentDraftChangeRef = useRef(onCommentDraftChange);
  onCommentDraftChangeRef.current = onCommentDraftChange;

  const activeSlugForPin = design?.slug ?? selectedSlug ?? currentSlugRef.current;
  const activeSyncItem = activeSlugForPin && syncOverview ? (syncOverview.bySlug[activeSlugForPin] ?? null) : null;
  const syncStatusSeqRef = useRef(0);
  const refreshSyncStatus = useCallback(async (refreshVisibility = false) => {
    if (!apiRef.current.getSyncStatus || effectiveReadOnlyRef.current) return;
    const seq = ++syncStatusSeqRef.current;
    try {
      const res = await apiRef.current.getSyncStatus({ refreshVisibility });
      if (!mountedRef.current || seq !== syncStatusSeqRef.current) return;
      const bySlug: Record<string, DesignSyncItem> = {};
      for (const item of res.designs) bySlug[item.slug] = item;
      setSyncOverview({
        repositoryId: res.repositoryId,
        policy: res.policy,
        policyReason: res.policyReason,
        bySlug,
      });
    } catch {
      // Non-blocking status lookup.
    }
  }, []);

  useEffect(() => {
    void refreshSyncStatus(false);
    if (apiRef.current.checkLivingDesigns && !effectiveReadOnlyRef.current) {
      void apiRef.current
        .checkLivingDesigns({ fetchOrigin: false })
        .then(() => refreshSyncStatus(false))
        .catch(() => {});
    }
  }, [refreshSyncStatus]);

  const flushMobileWrites = useCallback(async (targetSlug?: string) => {
    await flushPendingTweakSave(targetSlug);
    if (targetSlug) {
      const inFlight = tweakSavingBySlugRef.current.get(targetSlug);
      if (inFlight) await inFlight.catch(() => {});
    } else if (tweakSavingBySlugRef.current.size > 0) {
      await Promise.allSettled([...tweakSavingBySlugRef.current.values()]);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleMobileSync = useCallback(
    async (targetSlug?: string) => {
      if (!apiRef.current.syncDesigns || syncBusy || effectiveReadOnlyRef.current) return;
      setSyncBusy(true);
      try {
        await flushMobileWrites(targetSlug);
        const res = await apiRef.current.syncDesigns({ slug: targetSlug, allowPullNew: !targetSlug });
        if (!mountedRef.current) return;
        if (res.policy !== "allowed_private" && res.policy !== "allowed_public") {
          toast.show(t("syncResultBlocked", { reason: res.policyReason ?? res.policy }));
        } else {
          const errors = res.results.filter((r) => r.action === "error");
          const conflicts = res.results.filter((r) => r.action === "conflict");
          const localMissing = res.results.filter((r) => r.action === "local_missing_remote_exists");
          const pushed = res.results.filter((r) => r.action === "pushed");
          const pulled = res.results.filter((r) => r.action === "pulled");

          if (pulled.length > 0) {
            await loadList();
            if (currentSlugRef.current) await loadDesign(currentSlugRef.current);
          }

          if (errors.length > 0) {
            toast.error(t("syncResultError", { error: errors[0]!.error ?? "unknown error" }));
          } else if (conflicts.length > 0) {
            toast.error(t("syncResultConflict"));
          } else if (localMissing.length > 0 && pushed.length === 0 && pulled.length === 0) {
            toast.show(t("syncResultLocalMissing"));
          } else if (pushed.length + pulled.length > 1) {
            toast.show(t("syncResultBatch", { pushed: String(pushed.length), pulled: String(pulled.length) }), {
              variant: "success",
            });
          } else if (pushed.length === 1 && pushed[0]!.commit) {
            const s = pushed[0]!.slug;
            const title = s === currentSlugRef.current ? (designRef.current?.manifest?.title ?? s) : s;
            toast.show(t("syncResultPushed", { title, commit: pushed[0]!.commit.slice(0, 7) }), { variant: "success" });
          } else if (pulled.length === 1 && pulled[0]!.commit) {
            const s = pulled[0]!.slug;
            const title = s === currentSlugRef.current ? (designRef.current?.manifest?.title ?? s) : s;
            toast.show(t("syncResultPulled", { title, commit: pulled[0]!.commit.slice(0, 7) }), { variant: "success" });
          } else {
            toast.show(t("syncResultUpToDate"));
          }
        }
        await refreshSyncStatus(false);
      } catch (error) {
        toast.error(describe(error));
      } finally {
        if (mountedRef.current) setSyncBusy(false);
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [flushMobileWrites, refreshSyncStatus, syncBusy, t, toast],
  );

  const handleMobileResolveConflict = useCallback(
    async (
      targetSlug: string,
      strategy: "keep-local" | "accept-remote",
      expected?: {
        expectedRemoteCommit?: string | null;
        expectedRemoteDigest?: string | null;
        expectedLocalDigest?: string | null;
      },
    ) => {
      if (!apiRef.current.resolveSyncConflict || syncBusy) return;
      setSyncBusy(true);
      try {
        await flushMobileWrites(targetSlug);
        const res = await apiRef.current.resolveSyncConflict(targetSlug, strategy, expected);
        toast.show(t("syncConflictResolved", { action: res.action }), { variant: "success" });
        if (strategy === "accept-remote") {
          await loadList();
          if (currentSlugRef.current === targetSlug) await loadDesign(targetSlug);
        }
        await refreshSyncStatus(false);
      } catch (error) {
        toast.error(describe(error));
        await refreshSyncStatus(false);
      } finally {
        if (mountedRef.current) setSyncBusy(false);
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [flushMobileWrites, refreshSyncStatus, syncBusy, t, toast],
  );

  const handleMobilePublishPr = useCallback(
    async (targetSlug: string) => {
      if (!apiRef.current.publishPrDecisionCard || syncBusy || effectiveReadOnlyRef.current) return;
      setSyncBusy(true);
      toast.show(t("publishingPr"));
      try {
        await flushMobileWrites(targetSlug);
        const res = await apiRef.current.publishPrDecisionCard(targetSlug);
        toast.show(
          t("prPublished", {
            pr: String(res.prNumber),
            count: String(res.renderedArtboards + res.reusedArtboards),
          }),
          { variant: "success" },
        );
        await refreshSyncStatus(false);
      } catch (error) {
        toast.error(describe(error));
        await refreshSyncStatus(false);
      } finally {
        if (mountedRef.current) setSyncBusy(false);
      }
    },
    [flushMobileWrites, refreshSyncStatus, syncBusy, t, toast],
  );

  const effectiveCreateSession = onCreateSession ?? api.createSession;
  const hasModelChoices = Boolean(
    launchModels &&
      (launchModels.routes.length > 0 || launchModels.providers.some((group) => group.models.length > 0)),
  );

  // Forced readOnly always wins regardless of storage metadata.
  const effectiveReadOnly = Boolean(forcedReadOnly || list?.readOnly || design?.readOnly);
  const effectiveReadOnlyRef = useRef(effectiveReadOnly);
  effectiveReadOnlyRef.current = effectiveReadOnly;

  const comments = design?.comments ?? [];
  const artboards = design?.artboards ?? [];
  const tweaks = design?.manifest?.tweaks ?? [];
  const tweaksVisible = tweaksSheetOpen && tweaks.length > 0;

  useEffect(() => {
    if (tweaks.length === 0 && tweaksSheetOpen) {
      setTweaksSheetOpen(false);
    }
  }, [tweaks.length, tweaksSheetOpen]);

  const activeArtboard: ArtboardView | null = useMemo(() => {
    if (artboards.length === 0) return null;
    return artboards.find((b) => b.id === activeBoardId) ?? artboards[0] ?? null;
  }, [artboards, activeBoardId]);

  const activeArtboardId = activeArtboard?.id ?? null;

  const pendingComments = useMemo(() => comments.filter((c) => c.status === "pending"), [comments]);
  const openCommentsCount = useMemo(() => comments.filter(isOpen).length, [comments]);
  const openCountByBoard = useMemo(() => {
    const map = new Map<string, number>();
    for (const c of comments) {
      if (!isOpen(c)) continue;
      map.set(c.anchor.artboardId, (map.get(c.anchor.artboardId) ?? 0) + 1);
    }
    return map;
  }, [comments]);

  const targetResolution = useMemo(
    () =>
      resolveEffectiveTargetAgent({
        pinnedAgentId: null,
        activeLeftAgentId,
        fallbackAgentId: null,
        liveAgents,
        strictLeftOnly: false,
      }),
    [activeLeftAgentId, liveAgents],
  );

  const targetBusy =
    targetResolution.agent?.status === "running" ||
    targetResolution.agent?.status === "initializing" ||
    (!targetResolution.agent && (agentStatus === "running" || agentStatus === "initializing"));

  const postToFrame = useCallback((cmd: RuntimeCommand) => {
    if (!frameReadyRef.current) return;
    frameRef.current?.postMessage({ mark: PROTOCOL_MARK, instanceId: instanceIdRef.current, ...cmd });
  }, []);

  const buildPinsForBoard = useCallback(
    (boardId: string | null): Pin[] => {
      if (!boardId) return [];
      return comments
        .filter((c) => (showResolved || isOpen(c)) && c.anchor.artboardId === boardId)
        .map((c) => ({
          id: c.id,
          number: c.number,
          status: c.status,
          ...(c.anchor.dcId ? { dcId: c.anchor.dcId } : {}),
          path: c.anchor.path,
          rect: c.anchor.rect,
          ...(c.anchor.region ? { region: c.anchor.region } : {}),
        }));
    },
    [comments, showResolved],
  );

  const selectedPinId = commentModal?.commentId ?? null;

  const syncFrameSnapshot = useCallback(() => {
    if (!frameReadyRef.current) return;
    postToFrame({ type: "stage-theme", background: theme.surface0 });
    postToFrame({ type: "mode", mode: effectiveReadOnly ? "preview" : mode });
    postToFrame({ type: "comment-tool", tool: effectiveReadOnly || mode !== "comment" ? "tap" : commentTool });
    postToFrame({ type: "tweaks", vars: overrides(tweaks, tweakValues) });
    postToFrame({ type: "pins", pins: buildPinsForBoard(activeArtboardId), selectedId: selectedPinId });
  }, [postToFrame, theme.surface0, effectiveReadOnly, mode, commentTool, tweaks, tweakValues, buildPinsForBoard, activeArtboardId, selectedPinId]);

  useEffect(() => {
    syncFrameSnapshot();
  }, [syncFrameSnapshot]);

  // ---- Slug-isolated tweak persistence ----

  const bumpWriteGen = useCallback((targetSlug: string) => {
    writeGenBySlugRef.current.set(targetSlug, (writeGenBySlugRef.current.get(targetSlug) ?? 0) + 1);
  }, []);

  const cancelPendingTweakSave = useCallback((targetSlug?: string): { slug: string; values: TweakValues } | null => {
    const pending = pendingTweakTimerRef.current;
    if (!pending) return null;
    if (targetSlug !== undefined && pending.slug !== targetSlug) return null;
    clearTimeout(pending.timer);
    pendingTweakTimerRef.current = null;
    return { slug: pending.slug, values: pending.values };
  }, []);

  const persistTweaks = useCallback((targetSlug: string, values: TweakValues): Promise<boolean> => {
    if (!targetSlug || deletingSlugsRef.current.has(targetSlug) || effectiveReadOnlyRef.current) {
      return Promise.resolve(false);
    }
    const writeGen = slugGenerationRef.current.get(targetSlug) ?? 0;
    bumpWriteGen(targetSlug);
    tweaksInFlightBySlugRef.current.set(targetSlug, (tweaksInFlightBySlugRef.current.get(targetSlug) ?? 0) + 1);
    const run = async (): Promise<boolean> => {
      try {
        if (deletingSlugsRef.current.has(targetSlug) || (slugGenerationRef.current.get(targetSlug) ?? 0) !== writeGen) {
          return false;
        }
        await apiRef.current.saveTweaks(targetSlug, values);
        bumpWriteGen(targetSlug);
        return true;
      } catch (error) {
        if (mountedRef.current) toast.error(t("tweaksSaveFailed", { error: describe(error) }));
        return false;
      } finally {
        const left = (tweaksInFlightBySlugRef.current.get(targetSlug) ?? 1) - 1;
        if (left <= 0) tweaksInFlightBySlugRef.current.delete(targetSlug);
        else tweaksInFlightBySlugRef.current.set(targetSlug, left);
      }
    };
    const prev = tweakSavingBySlugRef.current.get(targetSlug) ?? Promise.resolve();
    const next = prev.then(run, run);
    const tail = next.then(() => undefined);
    tweakSavingBySlugRef.current.set(targetSlug, tail);
    void tail.finally(() => {
      if (tweakSavingBySlugRef.current.get(targetSlug) === tail) tweakSavingBySlugRef.current.delete(targetSlug);
    });
    return next;
  }, [bumpWriteGen, t, toast]);

  const flushPendingTweakSave = useCallback(
    (targetSlug?: string): Promise<boolean> => {
      const pending = cancelPendingTweakSave(targetSlug);
      if (!pending) return Promise.resolve(false);
      return persistTweaks(pending.slug, pending.values);
    },
    [cancelPendingTweakSave, persistTweaks],
  );

  // ---- Design loading & polling ----

  const loadDesign = useCallback(async (wantedSlug: string) => {
    const mySelectEpoch = selectionEpochRef.current;
    const myLoadEpoch = ++loadEpochRef.current;
    while (true) {
      const inFlight = tweakSavingBySlugRef.current.get(wantedSlug);
      if (!inFlight) break;
      await inFlight;
      if (!mountedRef.current || currentSlugRef.current !== wantedSlug || selectionEpochRef.current !== mySelectEpoch || loadEpochRef.current !== myLoadEpoch) {
        return;
      }
    }
    const writeGenBeforeGet = writeGenBySlugRef.current.get(wantedSlug) ?? 0;
    try {
      const next = await apiRef.current.getDesign(wantedSlug);
      if (!mountedRef.current || currentSlugRef.current !== wantedSlug || selectionEpochRef.current !== mySelectEpoch || loadEpochRef.current !== myLoadEpoch) {
        return;
      }
      if ((writeGenBySlugRef.current.get(wantedSlug) ?? 0) !== writeGenBeforeGet) {
        void loadDesign(wantedSlug);
        return;
      }
      designRef.current = next;
      setDesign(next);
      setLoadError(next.error);
      setLoading(false);
      if (pendingTweakTimerRef.current?.slug !== wantedSlug && !tweaksInFlightBySlugRef.current.has(wantedSlug)) {
        setTweakValues(next.tweakValues);
      }
      const restoredDraft = commentDraftBySlugRef.current?.[wantedSlug] ?? null;
      if (restoredDraft && !effectiveReadOnlyRef.current && next.artboards.some((b) => b.id === restoredDraft.boardId)) {
        setActiveBoardId(restoredDraft.boardId);
        setNewCommentDraft((prev) =>
          prev && prev.slug === wantedSlug
            ? prev
            : {
                slug: wantedSlug,
                epoch: mySelectEpoch,
                artboardId: restoredDraft.boardId,
                artboardTitle: restoredDraft.artboardTitle,
                picked: restoredDraft.picked,
              },
        );
        setNewCommentText((prev) => (prev ? prev : restoredDraft.text));
      } else {
        setActiveBoardId((prev) => {
          if (prev && next.artboards.some((b) => b.id === prev)) return prev;
          return next.artboards[0]?.id ?? null;
        });
      }
    } catch (error) {
      if (!mountedRef.current || currentSlugRef.current !== wantedSlug || selectionEpochRef.current !== mySelectEpoch || loadEpochRef.current !== myLoadEpoch) {
        return;
      }
      setLoadError(describe(error));
      setLoading(false);
    }
  }, []);

  const selectSlugInternal = useCallback(
    (nextSlug: string | null, opts?: { flush?: boolean; notifyParent?: boolean }) => {
      const prevSlug = currentSlugRef.current;
      if (nextSlug === prevSlug && designRef.current) return;
      if (prevSlug && opts?.flush !== false) {
        void flushPendingTweakSave(prevSlug);
      }
      selectionEpochRef.current += 1;
      loadEpochRef.current += 1;
      currentSlugRef.current = nextSlug;
      designRef.current = null;
      frameReadyRef.current = false;
      pendingFocusRectRef.current = null;
      setDesign(null);
      setActiveBoardId(null);
      setTweakValues({});
      setColorDrafts({});
      setLoadError(null);
      setNewCommentDraft(null);
      setCommentModal(null);
      setTweaksSheetOpen(false);
      setModelPickerOpen(false);
      setRecentChatBanner(null);
      setMode("preview");
      setCommentTool("tap");
      setZoomState({ zoom: 1, fitZoom: 1, isFit: true });
      if (opts?.notifyParent !== false) onSlugChangeRef.current(nextSlug);
      if (!nextSlug) {
        setLoading(false);
        return;
      }
      setLoading(true);
      void loadDesign(nextSlug);
    },
    [flushPendingTweakSave, loadDesign],
  );

  // React to externally driven selectedSlug changes (from Design Home handoff / retargeted params)
  useEffect(() => {
    if (selectedSlug && selectedSlug !== currentSlugRef.current) {
      selectSlugInternal(selectedSlug, { notifyParent: false });
    }
  }, [selectedSlug, selectSlugInternal]);

  const loadList = useCallback(async () => {
    const next = await apiRef.current.listDesigns();
    if (!mountedRef.current) return;
    const prevVersion = listRef.current?.version;
    listRef.current = next;
    setList(next);
    const slugs = next.designs.map((d) => d.slug);
    if (slugs.length === 0) {
      setLoading(false);
      if (currentSlugRef.current) {
        const vanished = currentSlugRef.current;
        slugGenerationRef.current.set(vanished, (slugGenerationRef.current.get(vanished) ?? 0) + 1);
        cancelPendingTweakSave(vanished);
        selectSlugInternal(null, { flush: false });
      }
      return;
    }
    const cur = currentSlugRef.current;
    const knownList = expectNewKnownRef.current;
    const added = knownList ? slugs.find((candidate) => !knownList.includes(candidate)) : undefined;
    if (added) {
      onExpectNewMatchedRef.current?.();
      selectSlugInternal(added);
    } else if (!cur || !slugs.includes(cur)) {
      const vanished = Boolean(cur && !slugs.includes(cur));
      if (vanished && cur) {
        slugGenerationRef.current.set(cur, (slugGenerationRef.current.get(cur) ?? 0) + 1);
        cancelPendingTweakSave(cur);
      }
      selectSlugInternal(slugs[0] ?? null, { flush: !vanished });
    } else if (prevVersion !== next.version && !designRef.current) {
      await loadDesign(cur);
    }
    if (prevVersion !== next.version) {
      void refreshSyncStatus(false);
    }
  }, [cancelPendingTweakSave, loadDesign, refreshSyncStatus, selectSlugInternal]);

  useEffect(() => {
    mountedRef.current = true;
    let ticking = false;
    let tickCount = 0;

    const tick = async () => {
      if (ticking || !mountedRef.current) return;
      ticking = true;
      try {
        if (tickCount++ % 3 === 0 || !listRef.current) {
          await loadList();
        }
        const curSlug = currentSlugRef.current;
        const curDesign = designRef.current;
        if (curSlug && !curDesign) {
          await loadDesign(curSlug);
        } else if (curSlug && curDesign) {
          const myEpoch = selectionEpochRef.current;
          const version = await apiRef.current.getDesignVersion(curSlug);
          if (mountedRef.current && currentSlugRef.current === curSlug && selectionEpochRef.current === myEpoch && designRef.current && version !== designRef.current.version) {
            await loadDesign(curSlug);
          }
        }
      } catch {
        // Retry silently on next poll tick.
      } finally {
        ticking = false;
      }
    };

    void tick();
    const timer = setInterval(() => void tick(), pollMs);
    return () => {
      mountedRef.current = false;
      clearInterval(timer);
      void flushPendingTweakSave();
    };
  }, [flushPendingTweakSave, loadDesign, loadList, pollMs]);

  // ---- Build stable HtmlFrame document (uses contentVersion so tweaks.css-only writes never reload) ----

  const activeBoardKey = design && activeArtboard ? `${design.slug}/${activeArtboard.id}` : null;
  const effectiveRenderVersion = activeArtboard ? (activeArtboard.contentVersion ?? activeArtboard.version) : null;

  const stageDoc = useMemo(() => {
    if (!activeArtboard?.html || !activeBoardKey || !effectiveRenderVersion) return null;
    const nextInstance = makeInstanceId();
    return {
      instanceId: nextInstance,
      html: buildMobileArtboardHtml(activeArtboard.html, {
        instanceId: nextInstance,
        width: activeArtboard.width,
        height: activeArtboard.height ?? null,
        stageBackground: theme.surface0,
      }),
    };
    // Intentionally exclude theme.surface0 from deps so theme switches push via postMessage without reloading HtmlFrame.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeBoardKey, effectiveRenderVersion, activeArtboard?.width, activeArtboard?.height]);

  const stageHtml = stageDoc?.html ?? null;
  if (stageDoc && instanceIdRef.current !== stageDoc.instanceId) {
    instanceIdRef.current = stageDoc.instanceId;
    frameReadyRef.current = false;
  }

  // ---- Handle inbound messages from HtmlFrame ----

  const handleFrameMessage = useCallback(
    (raw: unknown) => {
      const parsed = fromRuntimeSchema.safeParse(raw);
      if (!parsed.success) return;
      const msg = parsed.data;
      if (msg.instanceId !== instanceIdRef.current) return;
      if (msg.type !== "ready" && !frameReadyRef.current) return;

      switch (msg.type) {
        case "ready": {
          frameReadyRef.current = true;
          syncFrameSnapshot();
          const pendingFocus = pendingFocusRectRef.current;
          if (pendingFocus && pendingFocus.boardId === activeArtboardId) {
            pendingFocusRectRef.current = null;
            if (pendingFocus.pinId) postToFrame({ type: "focus-pin", id: pendingFocus.pinId });
            else postToFrame({ type: "focus-rect", rect: pendingFocus.rect });
          }
          break;
        }
        case "zoom-state":
          setZoomState({ zoom: msg.zoom, fitZoom: msg.fitZoom, isFit: msg.isFit });
          if (!msg.isFit) setZoomTipDismissed(true);
          break;
        case "pick": {
          if (modeRef.current !== "comment" || effectiveReadOnlyRef.current || !currentSlugRef.current || !activeArtboard) return;
          setCommentTipDismissed(true);
          setNewCommentText("");
          setNewCommentDraft({
            slug: currentSlugRef.current,
            epoch: selectionEpochRef.current,
            artboardId: activeArtboard.id,
            artboardTitle: activeArtboard.title,
            picked: msg.picked,
          });
          onCommentDraftChangeRef.current?.(currentSlugRef.current, {
            boardId: activeArtboard.id,
            artboardTitle: activeArtboard.title,
            picked: msg.picked,
            text: "",
          });
          break;
        }
        case "pin": {
          const curSlug = currentSlugRef.current;
          const match = designRef.current?.comments.find((c) => c.id === msg.id);
          if (!curSlug || !match) return;
          setCommentModal({
            slug: curSlug,
            epoch: selectionEpochRef.current,
            commentId: match.id,
            editing: false,
            draftBody: match.body,
          });
          break;
        }
        case "navigate": {
          const target = designRef.current?.artboards.find((a) => a.file === msg.file);
          if (target) {
            setActiveBoardId(target.id);
            setZoomState({ zoom: 1, fitZoom: 1, isFit: true });
          } else {
            toast.show(t("noSuchPage", { file: msg.file }));
          }
          break;
        }
      }
    },
    [activeArtboard, activeArtboardId, postToFrame, syncFrameSnapshot, t, toast],
  );

  const handleFrameError = useCallback((event: HtmlFrameErrorEvent) => {
    if (event.type === "load") {
      toast.error(event.message);
    }
  }, [toast]);

  // ---- Comment mutations ----

  const closeNewCommentSheet = useCallback(() => {
    const slugToClear = newCommentDraft?.slug ?? currentSlugRef.current;
    if (slugToClear) onCommentDraftChangeRef.current?.(slugToClear, null);
    setNewCommentDraft(null);
    setNewCommentText("");
    postToFrame({ type: "clear-selection" });
  }, [newCommentDraft?.slug, postToFrame]);

  const submitNewComment = useCallback(async () => {
    const draft = newCommentDraft;
    const text = newCommentText.trim();
    if (!draft || !text || submittingComment || effectiveReadOnlyRef.current) return;
    if (currentSlugRef.current !== draft.slug || selectionEpochRef.current !== draft.epoch) {
      closeNewCommentSheet();
      return;
    }
    setSubmittingComment(true);
    try {
      const created = await apiRef.current.addComment(draft.slug, text, {
        artboardId: draft.artboardId,
        ...draft.picked,
      });
      if (mountedRef.current && currentSlugRef.current === draft.slug && selectionEpochRef.current === draft.epoch) {
        setDesign((prev) => {
          if (!prev || prev.slug !== draft.slug) return prev;
          const next = { ...prev, comments: [...prev.comments, created] };
          designRef.current = next;
          return next;
        });
      }
      closeNewCommentSheet();
      toast.show(t("commentAdded"), { variant: "success" });
    } catch (error) {
      toast.error(t("error", { error: describe(error) }));
    } finally {
      if (mountedRef.current) setSubmittingComment(false);
    }
  }, [closeNewCommentSheet, newCommentDraft, newCommentText, submittingComment, t, toast]);

  const activeModalComment: Comment | null = useMemo(() => {
    if (!commentModal || !design || design.slug !== commentModal.slug) return null;
    return design.comments.find((c) => c.id === commentModal.commentId) ?? null;
  }, [commentModal, design]);

  const updateModalComment = useCallback(
    async (patch: { body?: string; status?: CommentStatus }) => {
      if (!commentModal || mutatingComment || effectiveReadOnlyRef.current) return;
      if (currentSlugRef.current !== commentModal.slug || selectionEpochRef.current !== commentModal.epoch) {
        setCommentModal(null);
        return;
      }
      setMutatingComment(true);
      try {
        const updated = await apiRef.current.updateComment(commentModal.slug, commentModal.commentId, patch);
        if (mountedRef.current && currentSlugRef.current === commentModal.slug && selectionEpochRef.current === commentModal.epoch) {
          setDesign((prev) => {
            if (!prev || prev.slug !== commentModal.slug) return prev;
            const next = { ...prev, comments: prev.comments.map((c) => (c.id === updated.id ? updated : c)) };
            designRef.current = next;
            return next;
          });
          setCommentModal((prev) => (prev ? { ...prev, editing: false, draftBody: updated.body } : null));
        }
      } catch (error) {
        toast.error(t("error", { error: describe(error) }));
      } finally {
        if (mountedRef.current) setMutatingComment(false);
      }
    },
    [commentModal, mutatingComment, t, toast],
  );

  const deleteModalComment = useCallback(async () => {
    if (!commentModal || mutatingComment || effectiveReadOnlyRef.current) return;
    if (currentSlugRef.current !== commentModal.slug || selectionEpochRef.current !== commentModal.epoch) {
      setCommentModal(null);
      return;
    }
    setMutatingComment(true);
    try {
      await apiRef.current.deleteComment(commentModal.slug, commentModal.commentId);
      if (mountedRef.current && currentSlugRef.current === commentModal.slug && selectionEpochRef.current === commentModal.epoch) {
        setDesign((prev) => {
          if (!prev || prev.slug !== commentModal.slug) return prev;
          const next = { ...prev, comments: prev.comments.filter((c) => c.id !== commentModal.commentId) };
          designRef.current = next;
          return next;
        });
        setCommentModal(null);
      }
    } catch (error) {
      toast.error(t("error", { error: describe(error) }));
    } finally {
      if (mountedRef.current) setMutatingComment(false);
    }
  }, [commentModal, mutatingComment, t, toast]);

  const jumpToComment = useCallback(
    (comment: Comment) => {
      setCommentsSheetOpen(false);
      if (comment.anchor.artboardId === activeArtboardId && frameReadyRef.current) {
        postToFrame({ type: "focus-pin", id: comment.id });
      } else {
        pendingFocusRectRef.current = { boardId: comment.anchor.artboardId, rect: comment.anchor.rect, pinId: comment.id };
        setActiveBoardId(comment.anchor.artboardId);
      }
      if (currentSlugRef.current) {
        setCommentModal({
          slug: currentSlugRef.current,
          epoch: selectionEpochRef.current,
          commentId: comment.id,
          editing: false,
          draftBody: comment.body,
        });
      }
    },
    [activeArtboardId, postToFrame],
  );

  // ---- Send pending comments (frozen batch + selectionEpoch + unified send mutex) ----

  const dispatchFrozenCommentsBatch = useCallback(
    async (input: {
      frozenSlug: string;
      frozenEpoch: number;
      frozenManifest: DesignView["manifest"];
      frozenStoragePath?: string;
      frozenBatch: readonly Comment[];
      frozenTarget: { id: string; title: string };
    }) => {
      const { frozenSlug, frozenEpoch, frozenManifest, frozenStoragePath, frozenBatch, frozenTarget } = input;
      const prompt = commentsPrompt(frozenSlug, frozenManifest, frozenBatch, frozenStoragePath);
      const messageId = buildStableMessageId("comments", frozenSlug, [
        frozenTarget.id,
        ...frozenBatch.map((c) => `${c.id}:${c.body}`),
      ]);
      const expectedBodies = Object.fromEntries(frozenBatch.map((c) => [c.id, c.body]));
      await apiRef.current.sendToAgent(frozenTarget.id, prompt, messageId, frozenSlug);
      let markedIds = new Set(frozenBatch.map((c) => c.id));
      try {
        const res = await apiRef.current.markSent(
          frozenSlug,
          frozenBatch.map((c) => c.id),
          expectedBodies,
        );
        if (res && Array.isArray(res.markedIds)) {
          markedIds = new Set(res.markedIds);
        }
      } catch (markErr) {
        if (mountedRef.current) toast.error(t("sentMarkFailed", { agent: frozenTarget.title, error: describe(markErr) }));
        return;
      }
      if (mountedRef.current && currentSlugRef.current === frozenSlug && selectionEpochRef.current === frozenEpoch) {
        const now = Date.now();
        setDesign((prev) => {
          if (!prev || prev.slug !== frozenSlug) return prev;
          const next = {
            ...prev,
            comments: prev.comments.map((c) => (markedIds.has(c.id) ? { ...c, status: "sent" as const, sentAt: now } : c)),
          };
          designRef.current = next;
          return next;
        });
        setCommentsSheetOpen(false);
        setRecentChatBanner({
          agentId: frozenTarget.id,
          text: t("mobileSentJumpHint", { agent: frozenTarget.title }),
        });
        toast.show(t("sentTo", { count: String(frozenBatch.length), agent: frozenTarget.title }), { variant: "success" });
      }
    },
    [t, toast],
  );

  const sendPendingComments = useCallback(async () => {
    const frozenSlug = currentSlugRef.current;
    const frozenEpoch = selectionEpochRef.current;
    const frozenDesign = designRef.current;
    const frozenBatch = (frozenDesign?.comments ?? []).filter((c) => c.status === "pending");
    const frozenTarget = targetResolution.agent;
    if (effectiveReadOnlyRef.current || !frozenSlug || frozenBatch.length === 0 || sendInFlightRef.current || !frozenTarget) return;
    sendInFlightRef.current = true;
    setSending(true);
    try {
      await dispatchFrozenCommentsBatch({
        frozenSlug,
        frozenEpoch,
        frozenManifest: frozenDesign?.manifest ?? null,
        frozenStoragePath: frozenDesign?.storagePath ?? listRef.current?.storagePath,
        frozenBatch,
        frozenTarget,
      });
    } catch (error) {
      if (mountedRef.current) toast.error(t("error", { error: describe(error) }));
    } finally {
      sendInFlightRef.current = false;
      if (mountedRef.current) setSending(false);
    }
  }, [dispatchFrozenCommentsBatch, t, targetResolution, toast]);

  // ---- Living Design ----

  const [livingExpanded, setLivingExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const [livingUndo, setLivingUndo] = useState<LivingUndo | null>(null);

  useEffect(() => {
    if (!livingUndo) return;
    const timer = setTimeout(() => setLivingUndo(null), LIVING_UNDO_MS);
    return () => clearTimeout(timer);
  }, [livingUndo]);

  const livingHostRef = useRef<LivingImpactHost | null>(null);
  livingHostRef.current = {
    api: () => (effectiveReadOnlyRef.current ? {} : apiRef.current),
    flushEdits: flushMobileWrites,
    designContext: (targetSlug) => ({
      manifest: designRef.current?.slug === targetSlug ? designRef.current.manifest : null,
      storagePath: designRef.current?.storagePath ?? listRef.current?.storagePath ?? null,
    }),
    sendToChat: async (targetSlug, build) => {
      let target: { id: string; title: string } | null = targetResolution.agent;
      if (!target) {
        if (!effectiveCreateSession) throw new Error(t("mobileSendOptionAutoNone"));
        const created = await effectiveCreateSession(targetSlug);
        target = { id: created.agentId, title: created.title ?? designRef.current?.manifest?.title ?? targetSlug };
      }
      const message = build(target.id);
      await apiRef.current.sendToAgent(target.id, message.text, message.messageId, targetSlug);
      return { agentId: target.id, title: target.title };
    },
    onDesignChanged: async (targetSlug) => {
      await loadList();
      if (currentSlugRef.current === targetSlug) await loadDesign(targetSlug);
    },
    onLivingChanged: () => void refreshSyncStatus(false),
    notify: (notice: LivingNotice) => {
      if (!mountedRef.current) return;
      const text = livingNoticeText(notice, t);
      setLivingUndo(null);
      if (notice.kind === "aligned" && notice.undo) {
        const undo = notice.undo;
        setLivingUndo({
          text,
          run: () => {
            setLivingUndo(null);
            undo();
          },
        });
        return;
      }
      if (notice.kind === "handed_off") setRecentChatBanner({ agentId: notice.agentId, text });
      if (notice.kind === "error") toast.error(text);
      else toast.show(text, notice.kind === "blocked" ? undefined : { variant: "success" });
    },
  };

  const livingRef = useRef<LivingImpactController | null>(null);
  livingRef.current ??= new LivingImpactController({
    api: () => livingHostRef.current!.api(),
    flushEdits: (targetSlug) => livingHostRef.current!.flushEdits(targetSlug),
    designContext: (targetSlug) => livingHostRef.current!.designContext(targetSlug),
    sendToChat: (targetSlug, build) => livingHostRef.current!.sendToChat(targetSlug, build),
    onDesignChanged: (targetSlug) => livingHostRef.current!.onDesignChanged(targetSlug),
    onLivingChanged: (targetSlug) => livingHostRef.current!.onLivingChanged(targetSlug),
    notify: (notice) => livingHostRef.current!.notify(notice),
    isVisible: () => AppState.currentState !== "background",
  });
  const living = livingRef.current;
  const livingState = useSyncExternalStore(living.subscribe, living.getState, living.getState);
  const staleBoards = useMemo(
    () => (api.getLivingImpact && !effectiveReadOnly ? staleArtboardIds(livingState) : new Set<string>()),
    [api.getLivingImpact, effectiveReadOnly, livingState],
  );

  useEffect(() => () => living.setSlug(null), [living]);

  useEffect(() => {
    living.setSlug(activeSlugForPin);
    setLivingUndo(null);
    setLivingExpanded(new Set());
  }, [living, activeSlugForPin]);

  useEffect(() => {
    living.setSyncItem(activeSyncItem);
  }, [living, activeSyncItem, activeSlugForPin]);

  // A new version of the same design may carry a new baseline, for example after a chat recaptured a screenshot.
  const livingVersionRef = useRef<{ slug: string; version: string } | null>(null);
  useEffect(() => {
    if (!design) return;
    const seen = livingVersionRef.current;
    livingVersionRef.current = { slug: design.slug, version: design.version };
    if (seen?.slug === design.slug && seen.version !== design.version) living.recheck();
  }, [living, design]);

  useEffect(() => {
    const subscription = AppState.addEventListener("change", (next) => {
      if (next === "active") living.recheck(LIVING_FOCUS_RECHECK_MS);
    });
    return () => subscription.remove();
  }, [living]);

  // Immediately creates a blank conversation without auto-sending (2B + 4A: stay on canvas + one-tap jump).
  const createBlankSession = useCallback(
    async (options?: CreateSessionOptions) => {
      const frozenSlug = currentSlugRef.current;
      const frozenDesign = designRef.current;
      if (!frozenSlug || !effectiveCreateSession || creatingSession || effectiveReadOnlyRef.current) return;
      setModelPickerOpen(false);
      setCreatingSession(true);
      try {
        const created = await effectiveCreateSession(frozenSlug, options);
        if (!mountedRef.current) return;
        const createdTitle = created.title ?? frozenDesign?.manifest?.title ?? frozenSlug;
        setRecentChatBanner({
          agentId: created.agentId,
          text: t("sendNewCreatedToast", { agent: createdTitle }),
        });
        toast.show(t("sendNewCreatedToast", { agent: createdTitle }), { variant: "success" });
      } catch (error) {
        if (mountedRef.current) toast.error(t("error", { error: describe(error) }));
      } finally {
        if (mountedRef.current) setCreatingSession(false);
      }
    },
    [creatingSession, effectiveCreateSession, t, toast],
  );

  // ---- Tweaks mutations ----

  const changeTweak = useCallback(
    (tweak: Tweak, nextRaw: TweakValue) => {
      const targetSlug = currentSlugRef.current;
      const curDesign = designRef.current;
      if (effectiveReadOnlyRef.current || !targetSlug || !curDesign || curDesign.slug !== targetSlug || deletingSlugsRef.current.has(targetSlug)) {
        return;
      }
      const checked = checkValue(tweak, nextRaw);
      if (checked === null) return;
      bumpWriteGen(targetSlug);
      const nextValues: TweakValues = { ...tweakValues, [tweak.id]: checked };
      setTweakValues(nextValues);
      postToFrame({ type: "tweaks", vars: overrides(tweaks, nextValues) });
      const snapshot = prune(tweaks, nextValues);
      if (pendingTweakTimerRef.current && pendingTweakTimerRef.current.slug !== targetSlug) {
        void flushPendingTweakSave(pendingTweakTimerRef.current.slug);
      } else {
        cancelPendingTweakSave(targetSlug);
      }
      pendingTweakTimerRef.current = {
        slug: targetSlug,
        values: snapshot,
        timer: setTimeout(() => {
          void flushPendingTweakSave(targetSlug);
        }, 400),
      };
    },
    [bumpWriteGen, cancelPendingTweakSave, flushPendingTweakSave, postToFrame, tweakValues, tweaks],
  );

  const resetAllTweaks = useCallback(async () => {
    const targetSlug = currentSlugRef.current;
    if (effectiveReadOnlyRef.current || !targetSlug || deletingSlugsRef.current.has(targetSlug)) return;
    cancelPendingTweakSave(targetSlug);
    bumpWriteGen(targetSlug);
    setTweakValues({});
    setColorDrafts({});
    postToFrame({ type: "tweaks", vars: {} });
    await persistTweaks(targetSlug, {});
  }, [bumpWriteGen, cancelPendingTweakSave, persistTweaks, postToFrame]);

  const dispatchFrozenTweaksApply = useCallback(
    async (input: {
      frozenSlug: string;
      frozenEpoch: number;
      frozenManifest: NonNullable<DesignView["manifest"]>;
      frozenValues: TweakValues;
      frozenStoragePath?: string;
      frozenTarget: { id: string; title: string };
    }) => {
      const { frozenSlug, frozenEpoch, frozenManifest, frozenValues, frozenStoragePath, frozenTarget } = input;
      cancelPendingTweakSave(frozenSlug);
      const saved = await persistTweaks(frozenSlug, prune(frozenManifest.tweaks ?? [], frozenValues));
      if (!saved) return;
      if (!mountedRef.current || currentSlugRef.current !== frozenSlug || selectionEpochRef.current !== frozenEpoch) return;
      const prompt = applyTweaksPrompt(frozenSlug, frozenManifest, frozenValues, frozenStoragePath);
      const messageId = buildStableMessageId("tweaks-apply", frozenSlug, [frozenTarget.id, JSON.stringify(frozenValues)]);
      await apiRef.current.sendToAgent(frozenTarget.id, prompt, messageId, frozenSlug);
      if (mountedRef.current && currentSlugRef.current === frozenSlug && selectionEpochRef.current === frozenEpoch) {
        setTweaksSheetOpen(false);
        setRecentChatBanner({
          agentId: frozenTarget.id,
          text: t("mobileSentJumpHint", { agent: frozenTarget.title }),
        });
        toast.show(t("tweaksApplying"), { variant: "success" });
      }
    },
    [cancelPendingTweakSave, persistTweaks, t, toast],
  );

  const applyTweaksToAgent = useCallback(async () => {
    const frozenSlug = currentSlugRef.current;
    const frozenEpoch = selectionEpochRef.current;
    const frozenManifest = designRef.current?.manifest ?? null;
    const frozenValues = { ...tweakValues };
    const frozenStoragePath = designRef.current?.storagePath ?? listRef.current?.storagePath;
    const frozenTarget = targetResolution.agent;
    if (effectiveReadOnlyRef.current || !frozenSlug || !frozenManifest || !frozenTarget || sendInFlightRef.current) return;
    sendInFlightRef.current = true;
    setApplyingTweaks(true);
    try {
      await dispatchFrozenTweaksApply({
        frozenSlug,
        frozenEpoch,
        frozenManifest,
        frozenValues,
        frozenStoragePath,
        frozenTarget,
      });
    } catch (error) {
      if (mountedRef.current) toast.error(t("error", { error: describe(error) }));
    } finally {
      sendInFlightRef.current = false;
      if (mountedRef.current) setApplyingTweaks(false);
    }
  }, [dispatchFrozenTweaksApply, t, targetResolution, toast, tweakValues]);

  // ---- Design switcher mutations (rename, delete, optional web .zip import; zero New Design!) ----

  const submitRename = useCallback(
    async (summary: DesignSummary) => {
      const trimmed = renameText.trim();
      setRenamingSlug(null);
      if (!trimmed || trimmed === summary.title || effectiveReadOnlyRef.current) return;
      try {
        await apiRef.current.renameDesign(summary.slug, trimmed);
        await loadList();
        if (currentSlugRef.current === summary.slug) await loadDesign(summary.slug);
      } catch (error) {
        toast.error(t("error", { error: describe(error) }));
      }
    },
    [loadDesign, loadList, renameText, t, toast],
  );

  const confirmDelete = useCallback(
    async (summary: DesignSummary) => {
      if (effectiveReadOnlyRef.current) return;
      deletingSlugsRef.current.add(summary.slug);
      cancelPendingTweakSave(summary.slug);
      try {
        const inFlight = tweakSavingBySlugRef.current.get(summary.slug);
        if (inFlight) await inFlight;
        const where = await apiRef.current.deleteDesign(summary.slug);
        slugGenerationRef.current.set(summary.slug, (slugGenerationRef.current.get(summary.slug) ?? 0) + 1);
        deletingSlugsRef.current.delete(summary.slug);
        setConfirmDeleteSlug(null);
        toast.show(t("designDeleted", { title: summary.title, path: where }));
        if (currentSlugRef.current === summary.slug) selectSlugInternal(null, { flush: false });
        await loadList();
      } catch (error) {
        deletingSlugsRef.current.delete(summary.slug);
        toast.error(t("error", { error: describe(error) }));
      }
    },
    [cancelPendingTweakSave, loadList, selectSlugInternal, t, toast],
  );

  const importZipFromSheet = useCallback(async () => {
    if (!canPickFiles || effectiveReadOnlyRef.current) return;
    const file = await apiRef.current.pickZip();
    if (!file) return;
    try {
      const { slug: imported, title, kept } = await apiRef.current.importDesign(await fileToBase64(file));
      toast.show(
        kept.length ? t("designImportedKept", { title, files: kept.join(", ") }) : t("designImported", { title }),
        { variant: "success" },
      );
      setDesignsSheetOpen(false);
      await loadList();
      selectSlugInternal(imported);
    } catch (error) {
      toast.error(t("error", { error: describe(error) }));
    }
  }, [loadList, selectSlugInternal, t, toast]);

  // ---- Render guards ----

  const designs = list?.designs ?? [];
  const currentSummary = designs.find((d) => d.slug === design?.slug) ?? designs.find((d) => d.slug === currentSlugRef.current) ?? null;
  const tweaksChanged = Object.keys(prune(tweaks, tweakValues)).length > 0;
  const hasCatalog = Boolean(api.listAllDesigns);

  useEffect(() => {
    const title = currentSummary?.title ?? design?.manifest?.title ?? null;
    onTitleChange?.(title);
  }, [currentSummary?.title, design?.manifest?.title, onTitleChange]);

  const refreshMobileCatalog = useCallback(async () => {
    if (!apiRef.current.listAllDesigns) return;
    const now = Date.now();
    const refreshRemote = now - lastCatalogRemoteRefreshRef.current > 45_000;
    if (refreshRemote) lastCatalogRemoteRefreshRef.current = now;
    try {
      const next = await apiRef.current.listAllDesigns({
        refreshRemote,
        onRemoteRefreshed: (fresh) => {
          if (mountedRef.current) setCatalogSnapshot(fresh);
        },
      });
      if (mountedRef.current) setCatalogSnapshot(next);
    } catch {
      // Non-blocking catalog refresh.
    }
  }, []);

  const handleOpenMobileCatalogEntry = useCallback(
    async (entry: CatalogDesignEntry) => {
      if (openingCatalogCardId) return;
      if (entry.isCurrentStorage && entry.slug === (designRef.current?.slug ?? currentSlugRef.current)) {
        setDesignsSheetOpen(false);
        return;
      }
      setDesignsSheetOpen(false);
      if (apiRef.current.openCatalogDesign) {
        setOpeningCatalogCardId(entry.cardId);
        if (entry.source === "remote") toast.show(t("homePullingDesign"));
        try {
          await apiRef.current.openCatalogDesign(entry);
        } catch (error) {
          toast.error(t("error", { error: describe(error) }));
        } finally {
          if (mountedRef.current) setOpeningCatalogCardId(null);
        }
        return;
      }
      selectSlugInternal(entry.slug);
    },
    [openingCatalogCardId, selectSlugInternal, t, toast],
  );

  if (!hasHtmlFrame) {
    return (
      <View
        style={{
          flex: 1,
          backgroundColor: theme.surface0,
          alignItems: "center",
          justifyContent: "center",
          padding: 28,
          gap: 12,
        }}
      >
        <Icon icon={{ svg: PLUGIN_ICON_SVG }} size={34} color={theme.accent} />
        <Text style={{ color: theme.foreground, fontSize: 16, fontWeight: "600", textAlign: "center" }}>
          {t("mobileUpgradeTitle")}
        </Text>
        <Text style={{ color: theme.foregroundMuted, fontSize: 13, lineHeight: 20, textAlign: "center", maxWidth: 320 }}>
          {t("mobileUpgradeBody")}
        </Text>
      </View>
    );
  }

  return (
    <View style={{ flex: 1, backgroundColor: theme.surface0 }}>
      {/* Slim Top Header */}
      <View
        style={{
          height: 48,
          paddingHorizontal: 10,
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          backgroundColor: theme.surface1,
          borderBottomWidth: 1,
          borderColor: theme.border,
        }}
      >
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("designPicker")}
          disabled={designs.length === 0 && !hasCatalog}
          onPress={() => {
            setRenamingSlug(null);
            setConfirmDeleteSlug(null);
            setDesignsSheetOpen(true);
            void refreshMobileCatalog();
          }}
          style={({ pressed }) => ({
            flexShrink: 1,
            minHeight: 36,
            paddingHorizontal: 10,
            borderRadius: 9,
            backgroundColor: pressed ? theme.surface2 : theme.surface0,
            borderWidth: 1,
            borderColor: theme.border,
            flexDirection: "row",
            alignItems: "center",
            gap: 6,
            opacity: designs.length === 0 && !hasCatalog ? 0.5 : 1,
          })}
        >
          <Icon icon={{ svg: PLUGIN_ICON_SVG }} size={15} color={theme.accent} />
          <Text numberOfLines={1} style={{ color: theme.foreground, fontSize: 14, fontWeight: "600", flexShrink: 1 }}>
            {currentSummary ? (currentSummary.error ? `${currentSummary.slug} ⚠` : currentSummary.title) : design?.manifest?.title ?? t("panelTitle")}
          </Text>
          {designs.length > 0 || hasCatalog ? <Icon name="ChevronDown" size={14} color={theme.foregroundMuted} /> : null}
        </Pressable>

        <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 0 }}>
          {!effectiveReadOnly && api.getLivingImpact && hasLivingTracking(livingState) && !livingBar(livingState) ? (
            <Pressable
              testID="living-header-pill"
              accessibilityRole="button"
              accessibilityLabel={t("livingFreshPillHint")}
              onPress={() => living.open()}
              style={({ pressed }) => ({
                minHeight: 34,
                paddingHorizontal: 9,
                borderRadius: 8,
                backgroundColor: pressed ? theme.surface2 : theme.surface0,
                borderWidth: 1,
                borderColor: theme.border,
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "center",
                gap: 5,
              })}
            >
              <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: theme.statusSuccess }} />
              <Text style={{ color: theme.foregroundMuted, fontSize: 12, fontWeight: "500" }}>
                {t("livingFreshPillShort")}
              </Text>
            </Pressable>
          ) : null}

          {activeArtboard && !zoomState.isFit ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("mobileFitView")}
              onPress={() => postToFrame({ type: "fit" })}
              style={({ pressed }) => ({
                minHeight: 34,
                paddingHorizontal: 9,
                borderRadius: 8,
                backgroundColor: pressed ? theme.surface2 : theme.surface0,
                borderWidth: 1,
                borderColor: theme.border,
                flexDirection: "row",
                alignItems: "center",
                gap: 4,
              })}
            >
              <Icon name="Maximize2" size={13} color={theme.foregroundMuted} />
              <Text style={{ color: theme.foreground, fontSize: 12, fontWeight: "500" }}>
                {Math.round(zoomState.zoom * 100)}%
              </Text>
            </Pressable>
          ) : activeArtboard && zoomState.fitZoom < 0.65 ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("mobileZoomIn")}
              onPress={() => {
                setZoomTipDismissed(true);
                postToFrame({ type: "zoom-readable" });
              }}
              style={({ pressed }) => ({
                minHeight: 34,
                paddingHorizontal: 10,
                borderRadius: 8,
                backgroundColor: pressed ? theme.surface2 : theme.surface0,
                borderWidth: 1,
                borderColor: theme.accent,
                flexDirection: "row",
                alignItems: "center",
                gap: 5,
              })}
            >
              <Icon name="ZoomIn" size={13} color={theme.accent} />
              <Text style={{ color: theme.foreground, fontSize: 12, fontWeight: "600" }}>
                {Math.round(zoomState.zoom * 100)}% · {t("mobileZoomIn")}
              </Text>
            </Pressable>
          ) : null}

          {onBackToChat ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("mobileBackToChat")}
              onPress={onBackToChat}
              style={({ pressed }) => ({
                minHeight: 34,
                paddingHorizontal: 10,
                borderRadius: 8,
                backgroundColor: pressed ? theme.surface2 : theme.surface0,
                borderWidth: 1,
                borderColor: theme.border,
                flexDirection: "row",
                alignItems: "center",
                gap: 5,
              })}
            >
              <Icon name="MessageSquare" size={14} color={theme.foreground} />
              <Text style={{ color: theme.foreground, fontSize: 12, fontWeight: "500" }}>{t("mobileChat")}</Text>
            </Pressable>
          ) : null}
        </View>
      </View>

      {/* Artboard Switcher Strip (only when design has >1 artboard; uses Paseo ScrollView for gesture safety) */}
      {artboards.length > 1 ? (
        <View style={{ borderBottomWidth: 1, borderColor: theme.border, backgroundColor: theme.surface0 }}>
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={{ paddingHorizontal: 10, paddingVertical: 6, gap: 6, alignItems: "center" }}
          >
            {artboards.map((board) => {
              const active = board.id === activeArtboardId;
              const boardOpenCount = openCountByBoard.get(board.id) ?? 0;
              const stale = staleBoards.has(board.id);
              return (
                <Pressable
                  key={board.id}
                  accessibilityRole="tab"
                  accessibilityState={{ selected: active }}
                  accessibilityLabel={stale ? `${board.title}, ${t("livingBadge")}` : board.title}
                  onPress={() => {
                    if (board.id === activeArtboardId) {
                      postToFrame({ type: "fit" });
                      return;
                    }
                    setActiveBoardId(board.id);
                    setZoomState({ zoom: 1, fitZoom: 1, isFit: true });
                  }}
                  style={{
                    minHeight: 30,
                    paddingHorizontal: 11,
                    borderRadius: 15,
                    backgroundColor: active ? theme.foreground : theme.surface1,
                    borderWidth: 1,
                    borderColor: active ? theme.foreground : theme.border,
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 6,
                  }}
                >
                  <Text
                    numberOfLines={1}
                    style={{
                      color: active ? theme.surface0 : theme.foreground,
                      fontSize: 12,
                      fontWeight: active ? "600" : "500",
                      maxWidth: 190,
                    }}
                  >
                    {board.title}
                  </Text>
                  {stale ? (
                    <View
                      testID={`living-dot-${board.id}`}
                      style={{
                        width: 7,
                        height: 7,
                        borderRadius: 3.5,
                        backgroundColor: active ? "#fbbf24" : theme.statusWarning,
                      }}
                    />
                  ) : null}
                  {boardOpenCount > 0 ? (
                    <View
                      style={{
                        minWidth: 16,
                        height: 16,
                        paddingHorizontal: 4,
                        borderRadius: 8,
                        backgroundColor: theme.accent,
                        alignItems: "center",
                        justifyContent: "center",
                      }}
                    >
                      <Text style={{ color: theme.accentForeground, fontSize: 10, fontWeight: "700" }}>
                        {boardOpenCount}
                      </Text>
                    </View>
                  ) : null}
                </Pressable>
              );
            })}
          </ScrollView>
        </View>
      ) : null}

      {/* Read-only Archive Banner */}
      {effectiveReadOnly ? (
        <View
          style={{
            paddingHorizontal: 12,
            paddingVertical: 7,
            backgroundColor: theme.surface1,
            borderBottomWidth: 1,
            borderColor: theme.statusWarning,
            flexDirection: "row",
            alignItems: "center",
            gap: 8,
          }}
        >
          <Icon name="AlertCircle" size={14} color={theme.statusWarning} />
          <Text style={{ color: theme.foreground, fontSize: 12, flex: 1, lineHeight: 17 }}>{t("readOnlyBanner")}</Text>
        </View>
      ) : null}

      {/* Sibling Worktree Notice */}
      {!effectiveReadOnly && siblingWorkspaceNotice ? (
        <View
          style={{
            paddingHorizontal: 12,
            paddingVertical: 7,
            backgroundColor: theme.surface1,
            borderBottomWidth: 1,
            borderColor: theme.accent,
            flexDirection: "row",
            alignItems: "center",
            gap: 8,
          }}
        >
          <Text numberOfLines={2} style={{ color: theme.foreground, fontSize: 12, flex: 1, lineHeight: 17 }}>
            {t("siblingWorkspaceBanner", { workspace: siblingWorkspaceNotice.workspaceName })}
          </Text>
          <Pressable
            accessibilityRole="button"
            onPress={siblingWorkspaceNotice.onOpenWorkspace}
            style={{
              minHeight: 30,
              paddingHorizontal: 10,
              borderRadius: 8,
              backgroundColor: theme.accent,
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <Text style={{ color: theme.accentForeground, fontSize: 12, fontWeight: "600" }}>
              {t("switchToOwnerWorkspace")}
            </Text>
          </Pressable>
        </View>
      ) : null}

      {/* Contextual GitHub sync conflict or Living Design row (zero chrome when healthy) */}
      {!effectiveReadOnly &&
      activeSlugForPin &&
      (activeSyncItem?.unresolvedConflict || activeSyncItem?.status === "conflict") &&
      api.resolveSyncConflict ? (
        <View
          style={{
            paddingHorizontal: 12,
            paddingVertical: 8,
            backgroundColor: theme.surface1,
            borderBottomWidth: 1,
            borderColor: theme.statusDanger,
            gap: 8,
          }}
        >
          <Text style={{ color: theme.foreground, fontSize: 12, lineHeight: 17 }}>
            {activeSyncItem.conflictReason || t("syncConflictBanner")}
          </Text>
          <View style={{ flexDirection: "row", gap: 8 }}>
            <Pressable
              accessibilityRole="button"
              disabled={syncBusy}
              onPress={() =>
                void handleMobileResolveConflict(activeSlugForPin, "keep-local", {
                  expectedRemoteCommit: activeSyncItem.conflictRemoteCommit ?? null,
                  expectedRemoteDigest: activeSyncItem.conflictRemoteDigest ?? null,
                  expectedLocalDigest: activeSyncItem.conflictLocalDigest ?? null,
                })
              }
              style={{
                flex: 1,
                minHeight: 34,
                borderRadius: 8,
                backgroundColor: theme.accent,
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <Text style={{ color: theme.accentForeground, fontSize: 12, fontWeight: "600" }}>
                {t("syncKeepLocal")}
              </Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              disabled={syncBusy}
              onPress={() =>
                void handleMobileResolveConflict(activeSlugForPin, "accept-remote", {
                  expectedRemoteCommit: activeSyncItem.conflictRemoteCommit ?? null,
                  expectedRemoteDigest: activeSyncItem.conflictRemoteDigest ?? null,
                  expectedLocalDigest: activeSyncItem.conflictLocalDigest ?? null,
                })
              }
              style={{
                flex: 1,
                minHeight: 34,
                borderRadius: 8,
                borderWidth: 1,
                borderColor: theme.border,
                backgroundColor: theme.surface0,
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <Text style={{ color: theme.foreground, fontSize: 12, fontWeight: "500" }}>{t("syncAcceptRemote")}</Text>
            </Pressable>
          </View>
        </View>
      ) : !effectiveReadOnly && api.getLivingImpact ? (
        <LivingBarView
          state={livingState}
          controller={living}
          t={t}
          colors={theme}
          fontSize={fontSize}
          syncBusy={syncBusy}
          undo={livingState.open ? null : livingUndo}
        />
      ) : null}

      {/* Full-bleed Stage */}
      <View style={{ flex: 1, position: "relative", backgroundColor: theme.surface0 }}>
        {loading && !design ? (
          <View style={{ flex: 1, alignItems: "center", justifyContent: "center", gap: 10 }}>
            <ActivityIndicator color={theme.accent} />
            <Text style={{ color: theme.foregroundMuted, fontSize: 13 }}>{t("mobileLoading")}</Text>
          </View>
        ) : designs.length === 0 ? (
          <View style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: 28, gap: 12 }}>
            <View
              style={{
                width: 52,
                height: 52,
                borderRadius: 16,
                backgroundColor: theme.surface1,
                borderWidth: 1,
                borderColor: theme.border,
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <Icon icon={{ svg: PLUGIN_ICON_SVG }} size={24} color={theme.accent} />
            </View>
            <Text style={{ color: theme.foreground, fontSize: 16, fontWeight: "600", textAlign: "center" }}>
              {t("emptyTitle")}
            </Text>
            <Text style={{ color: theme.foregroundMuted, fontSize: 13, lineHeight: 20, textAlign: "center", maxWidth: 300 }}>
              {t("emptyGuide")}
            </Text>
            {!effectiveReadOnly &&
            api.syncDesigns &&
            syncOverview?.repositoryId &&
            syncOverview.policy !== "non_github" &&
            syncOverview.policy !== "sync_off" ? (
              <Pressable
                accessibilityRole="button"
                disabled={syncBusy}
                onPress={() => void handleMobileSync()}
                style={({ pressed }) => ({
                  marginTop: 4,
                  minHeight: 38,
                  paddingHorizontal: 14,
                  borderRadius: 9,
                  backgroundColor: pressed ? theme.surface2 : theme.surface1,
                  borderWidth: 1,
                  borderColor: theme.border,
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 6,
                  opacity: syncBusy ? 0.5 : 1,
                })}
              >
                <Icon name="RefreshCw" size={14} color={theme.foreground} />
                <Text style={{ color: theme.foreground, fontSize: 13, fontWeight: "500" }}>
                  {syncBusy ? t("syncingGithub") : t("syncWithGithub")}
                </Text>
              </Pressable>
            ) : null}

            {canPickFiles && !effectiveReadOnly ? (
              <Pressable
                accessibilityRole="button"
                onPress={() => void importZipFromSheet()}
                style={({ pressed }) => ({
                  marginTop: 4,
                  minHeight: 38,
                  paddingHorizontal: 14,
                  borderRadius: 9,
                  backgroundColor: pressed ? theme.surface2 : theme.surface1,
                  borderWidth: 1,
                  borderColor: theme.border,
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 6,
                })}
              >
                <Icon name="Upload" size={14} color={theme.foreground} />
                <Text style={{ color: theme.foreground, fontSize: 13, fontWeight: "500" }}>{t("importDesign")}</Text>
              </Pressable>
            ) : null}
          </View>
        ) : loadError && !activeArtboard ? (
          <View style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: 24, gap: 8 }}>
            <Icon name="AlertTriangle" size={24} color={theme.statusDanger} />
            <Text style={{ color: theme.statusDanger, fontSize: 13, textAlign: "center" }}>{loadError}</Text>
          </View>
        ) : stageHtml ? (
          <HtmlFrame
            ref={frameRef}
            html={stageHtml}
            fill
            scrollEnabled={false}
            onMessage={handleFrameMessage}
            onError={handleFrameError}
            testID="design-canvas-mobile-frame"
          />
        ) : (
          <View style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: 24 }}>
            <Text style={{ color: theme.statusDanger, fontSize: 13 }}>
              {activeArtboard?.error ?? t("pageMissing")}
            </Text>
          </View>
        )}

        {/* Subtle Working Indicator */}
        {targetBusy && design ? (
          <View
            pointerEvents="none"
            style={{
              position: "absolute",
              top: 10,
              right: 10,
              paddingHorizontal: 10,
              paddingVertical: 5,
              borderRadius: 14,
              backgroundColor: theme.surface1,
              borderWidth: 1,
              borderColor: theme.border,
              flexDirection: "row",
              alignItems: "center",
              gap: 6,
            }}
          >
            <View style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: theme.accent }} />
            <Text style={{ color: theme.foregroundMuted, fontSize: 11, fontWeight: "500" }}>{t("agentWorking")}</Text>
          </View>
        ) : null}

        {/* One-tap jump pill after creating a blank conversation or sending comments/tweaks (4A: stays on canvas) */}
        {recentChatBanner && design ? (
          <View
            style={{
              position: "absolute",
              top: 10,
              left: 12,
              right: 12,
              paddingVertical: 8,
              paddingHorizontal: 12,
              borderRadius: 14,
              backgroundColor: theme.surface1,
              borderWidth: 1,
              borderColor: theme.accent,
              flexDirection: "row",
              alignItems: "center",
              gap: 8,
              shadowColor: "#000",
              shadowOpacity: 0.16,
              shadowRadius: 10,
              shadowOffset: { width: 0, height: 4 },
            }}
          >
            <Icon name="MessageSquare" size={14} color={theme.accent} />
            <Text numberOfLines={1} style={{ color: theme.foreground, fontSize: 12, fontWeight: "500", flex: 1 }}>
              {recentChatBanner.text}
            </Text>
            <Pressable
              accessibilityRole="button"
              onPress={() => {
                const targetId = recentChatBanner.agentId;
                setRecentChatBanner(null);
                if (onOpenAgent) onOpenAgent(targetId);
                else onBackToChat?.();
              }}
              style={({ pressed }) => ({
                minHeight: 30,
                paddingHorizontal: 10,
                borderRadius: 8,
                backgroundColor: theme.accent,
                opacity: pressed ? 0.85 : 1,
                alignItems: "center",
                justifyContent: "center",
              })}
            >
              <Text style={{ color: theme.accentForeground, fontSize: 12, fontWeight: "600" }}>
                {t("mobileOpenNewChat")}
              </Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("close")}
              hitSlop={6}
              onPress={() => setRecentChatBanner(null)}
              style={{ width: 26, height: 26, alignItems: "center", justifyContent: "center" }}
            >
              <Icon name="X" size={14} color={theme.foregroundMuted} />
            </Pressable>
          </View>
        ) : null}

        {/* One-time subtle wide-board zoom affordance pill */}
        {mode === "preview" && zoomState.isFit && zoomState.fitZoom < 0.65 && !zoomTipDismissed && !tweaksVisible && stageHtml ? (
          <Pressable
            accessibilityRole="button"
            onPress={() => {
              setZoomTipDismissed(true);
              postToFrame({ type: "zoom-readable" });
            }}
            style={{
              position: "absolute",
              bottom: 84,
              alignSelf: "center",
              paddingHorizontal: 13,
              paddingVertical: 7,
              borderRadius: 18,
              backgroundColor: theme.surface1,
              borderWidth: 1,
              borderColor: theme.border,
              flexDirection: "row",
              alignItems: "center",
              gap: 6,
              shadowColor: "#000",
              shadowOpacity: 0.14,
              shadowRadius: 8,
              shadowOffset: { width: 0, height: 3 },
            }}
          >
            <Icon name="ZoomIn" size={13} color={theme.accent} />
            <Text style={{ color: theme.foreground, fontSize: 12, fontWeight: "500" }}>{t("mobileZoomHint")}</Text>
          </Pressable>
        ) : null}

        {/* Comment-mode sub-tool switcher (Tap vs Box marquee) + one-time guidance pill */}
        {mode === "comment" && !effectiveReadOnly && !tweaksVisible && stageHtml ? (
          <View
            pointerEvents="box-none"
            style={{
              position: "absolute",
              top: 10,
              left: 12,
              right: 12,
              alignItems: "center",
              gap: 6,
            }}
          >
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                padding: 3,
                borderRadius: 18,
                backgroundColor: theme.surface1,
                borderWidth: 1,
                borderColor: theme.border,
                gap: 2,
                shadowColor: "#000",
                shadowOpacity: 0.14,
                shadowRadius: 8,
                shadowOffset: { width: 0, height: 3 },
              }}
            >
              {(["tap", "box"] as const).map((toolOption) => {
                const on = commentTool === toolOption;
                return (
                  <Pressable
                    key={toolOption}
                    accessibilityRole="button"
                    accessibilityState={{ selected: on }}
                    onPress={() => setCommentTool(toolOption)}
                    style={{
                      minHeight: 28,
                      paddingHorizontal: 11,
                      borderRadius: 14,
                      backgroundColor: on ? theme.accent : "transparent",
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 5,
                    }}
                  >
                    <Icon
                      name={toolOption === "tap" ? "MousePointerClick" : "SquareDashed"}
                      size={13}
                      color={on ? theme.accentForeground : theme.foregroundMuted}
                    />
                    <Text
                      style={{
                        color: on ? theme.accentForeground : theme.foreground,
                        fontSize: 12,
                        fontWeight: on ? "600" : "500",
                      }}
                    >
                      {t(toolOption === "tap" ? "commentToolTap" : "commentToolBox")}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
            {!commentTipDismissed && pendingComments.length === 0 ? (
              <Pressable
                onPress={() => setCommentTipDismissed(true)}
                style={{
                  paddingHorizontal: 12,
                  paddingVertical: 5,
                  borderRadius: 14,
                  backgroundColor: theme.foreground,
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 6,
                }}
              >
                <Text style={{ color: theme.surface0, fontSize: 11, fontWeight: "500" }}>
                  {t(commentTool === "box" ? "mobileCommentBoxHint" : "mobileCommentHint")}
                </Text>
              </Pressable>
            ) : null}
          </View>
        ) : null}

        {/* Thumb-Reachable Floating Bottom Capsule (hidden while Live Tweaks Dock is visible) */}
        {design && activeArtboard && !tweaksVisible ? (
          <View
            pointerEvents="box-none"
            style={{
              position: "absolute",
              left: 12,
              right: 12,
              bottom: 14,
              alignItems: "center",
            }}
          >
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: 4,
                padding: 4,
                borderRadius: 26,
                backgroundColor: theme.surface1,
                borderWidth: 1,
                borderColor: theme.border,
                shadowColor: "#000",
                shadowOpacity: 0.2,
                shadowRadius: 14,
                shadowOffset: { width: 0, height: 6 },
                elevation: 8,
              }}
            >
              {!effectiveReadOnly ? (
                <View
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    backgroundColor: theme.surface0,
                    borderRadius: 20,
                    padding: 2,
                    gap: 2,
                  }}
                >
                  <Pressable
                    accessibilityRole="button"
                    accessibilityState={{ selected: mode === "preview" }}
                    onPress={() => setMode("preview")}
                    style={{
                      minHeight: 36,
                      paddingHorizontal: 12,
                      borderRadius: 18,
                      backgroundColor: mode === "preview" ? theme.foreground : "transparent",
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 5,
                    }}
                  >
                    <Icon name="Eye" size={14} color={mode === "preview" ? theme.surface0 : theme.foregroundMuted} />
                    <Text
                      style={{
                        color: mode === "preview" ? theme.surface0 : theme.foregroundMuted,
                        fontSize: 13,
                        fontWeight: "600",
                      }}
                    >
                      {t("mobileBrowse")}
                    </Text>
                  </Pressable>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityState={{ selected: mode === "comment" }}
                    onPress={() => setMode("comment")}
                    style={{
                      minHeight: 36,
                      paddingHorizontal: 12,
                      borderRadius: 18,
                      backgroundColor: mode === "comment" ? theme.accent : "transparent",
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 5,
                    }}
                  >
                    <Icon
                      name="MessageSquarePlus"
                      size={14}
                      color={mode === "comment" ? theme.accentForeground : theme.foregroundMuted}
                    />
                    <Text
                      style={{
                        color: mode === "comment" ? theme.accentForeground : theme.foregroundMuted,
                        fontSize: 13,
                        fontWeight: "600",
                      }}
                    >
                      {t("commentMode")}
                    </Text>
                  </Pressable>
                </View>
              ) : null}

              {/* Comments list trigger */}
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t("comments")}
                onPress={() => setCommentsSheetOpen(true)}
                style={({ pressed }) => ({
                  minWidth: 40,
                  minHeight: 40,
                  paddingHorizontal: 10,
                  borderRadius: 20,
                  backgroundColor: pressed ? theme.surface2 : "transparent",
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "center",
                  gap: 4,
                })}
              >
                <Icon name="MessageCircle" size={17} color={theme.foreground} />
                {openCommentsCount > 0 ? (
                  <View
                    style={{
                      minWidth: 18,
                      height: 18,
                      paddingHorizontal: 5,
                      borderRadius: 9,
                      backgroundColor: pendingComments.length > 0 ? theme.accent : theme.surface2,
                      alignItems: "center",
                      justifyContent: "center",
                    }}
                  >
                    <Text
                      style={{
                        color: pendingComments.length > 0 ? theme.accentForeground : theme.foreground,
                        fontSize: 11,
                        fontWeight: "700",
                      }}
                    >
                      {openCommentsCount}
                    </Text>
                  </View>
                ) : null}
              </Pressable>

              {/* Tweaks trigger (only shown when the design actually declares tweaks) */}
              {tweaks.length > 0 ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={t("tweaks")}
                  onPress={() => setTweaksSheetOpen(true)}
                  style={({ pressed }) => ({
                    minWidth: 40,
                    minHeight: 40,
                    paddingHorizontal: 10,
                    borderRadius: 20,
                    backgroundColor: pressed ? theme.surface2 : "transparent",
                    flexDirection: "row",
                    alignItems: "center",
                    justifyContent: "center",
                    position: "relative",
                  })}
                >
                  <Icon name="SlidersHorizontal" size={17} color={theme.foreground} />
                  {tweaksChanged ? (
                    <View
                      style={{
                        position: "absolute",
                        top: 8,
                        right: 8,
                        width: 7,
                        height: 7,
                        borderRadius: 4,
                        backgroundColor: theme.accent,
                      }}
                    />
                  ) : null}
                </Pressable>
              ) : null}

              {/* Prominent Quick Send entry when pending comments exist (honest about session readiness) */}
              {!effectiveReadOnly && pendingComments.length > 0 ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={t("sendComments", { count: String(pendingComments.length) })}
                  onPress={() => setCommentsSheetOpen(true)}
                  style={({ pressed }) => ({
                    minHeight: 38,
                    paddingHorizontal: 13,
                    borderRadius: 19,
                    backgroundColor: targetResolution.agent ? theme.accent : theme.surface0,
                    borderWidth: targetResolution.agent ? 0 : 1,
                    borderColor: theme.border,
                    opacity: pressed ? 0.85 : 1,
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 5,
                  })}
                >
                  <Icon
                    name={targetResolution.agent ? "Send" : "Clock"}
                    size={14}
                    color={targetResolution.agent ? theme.accentForeground : theme.foreground}
                  />
                  <Text
                    style={{
                      color: targetResolution.agent ? theme.accentForeground : theme.foreground,
                      fontSize: 13,
                      fontWeight: "600",
                    }}
                  >
                    {targetResolution.agent
                      ? t("mobileQuickSend", { count: String(pendingComments.length) })
                      : t("mobilePendingBadge", { count: String(pendingComments.length) })}
                  </Text>
                </Pressable>
              ) : null}
            </View>
          </View>
        ) : null}
      </View>

      {/* Flex-Split Live Tweaks Dock (sibling below HtmlFrame: stage resizes cleanly above with ZERO occlusion or dimming!) */}
      {tweaksVisible ? (
        <View
          style={{
            maxHeight: "38%",
            backgroundColor: theme.surface0,
            borderTopWidth: 1,
            borderColor: theme.border,
          }}
        >
          <View
            style={{
              height: 38,
              paddingHorizontal: 14,
              borderBottomWidth: 1,
              borderColor: theme.border,
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              backgroundColor: theme.surface1,
            }}
          >
            <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              <Icon name="SlidersHorizontal" size={14} color={theme.accent} />
              <Text style={{ color: theme.foreground, fontSize: 13, fontWeight: "600" }}>{t("tweaks")}</Text>
              {tweaksChanged ? (
                <View
                  style={{
                    paddingHorizontal: 7,
                    paddingVertical: 2,
                    borderRadius: 999,
                    backgroundColor: theme.surface2,
                  }}
                >
                  <Text style={{ color: theme.accent, fontSize: 11, fontWeight: "600" }}>
                    {t("mobileTweaksLive")}
                  </Text>
                </View>
              ) : null}
            </View>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("close")}
              hitSlop={8}
              onPress={() => setTweaksSheetOpen(false)}
              style={{
                width: 30,
                height: 30,
                borderRadius: 15,
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <Icon name="X" size={16} color={theme.foregroundMuted} />
            </Pressable>
          </View>

          <ScrollView
            style={{ flexGrow: 0 }}
            contentContainerStyle={{ padding: 12, gap: 9 }}
            showsVerticalScrollIndicator={false}
          >
            {tweaks.map((tweak) => {
              const current = effectiveValue(tweak, tweakValues);
              const changed = current !== tweak.default;
              return (
                <View
                  key={tweak.id}
                  style={{
                    padding: 10,
                    borderRadius: 10,
                    backgroundColor: theme.surface1,
                    borderWidth: 1,
                    borderColor: changed ? theme.accent : theme.border,
                    gap: 9,
                  }}
                >
                  <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                    <Text style={{ color: theme.foreground, fontSize: 13, fontWeight: "600", flex: 1 }}>
                      {tweak.label}
                    </Text>
                    {tweak.type === "toggle" ? (
                      <Pressable
                        accessibilityRole="switch"
                        accessibilityState={{ checked: current === true }}
                        hitSlop={6}
                        disabled={effectiveReadOnly}
                        onPress={() => changeTweak(tweak, !(current === true))}
                        style={{
                          width: 46,
                          height: 26,
                          borderRadius: 13,
                          padding: 3,
                          backgroundColor: current === true ? theme.accent : theme.border,
                          justifyContent: "center",
                          alignItems: current === true ? "flex-end" : "flex-start",
                        }}
                      >
                        <View style={{ width: 20, height: 20, borderRadius: 10, backgroundColor: "#fff" }} />
                      </Pressable>
                    ) : tweak.type === "color" ? (
                      <TextInput
                        value={colorDrafts[tweak.id] ?? String(current)}
                        editable={!effectiveReadOnly}
                        onChangeText={(text) => {
                          setColorDrafts((prev) => ({ ...prev, [tweak.id]: text }));
                          const checked = checkValue(tweak, text.trim());
                          if (checked !== null) changeTweak(tweak, checked);
                        }}
                        onBlur={() => {
                          setColorDrafts((prev) => {
                            if (!(tweak.id in prev)) return prev;
                            const next = { ...prev };
                            delete next[tweak.id];
                            return next;
                          });
                        }}
                        placeholder="#d97757"
                        placeholderTextColor={theme.foregroundMuted}
                        style={{
                          width: 88,
                          height: 28,
                          paddingHorizontal: 8,
                          borderRadius: 7,
                          borderWidth: 1,
                          borderColor: theme.border,
                          backgroundColor: theme.surface0,
                          color: theme.foreground,
                          fontSize: 12,
                          textAlign: "center",
                        }}
                      />
                    ) : tweak.type === "range" ? (
                      <Text style={{ color: theme.foreground, fontSize: 12, fontWeight: "600" }}>
                        {formatValue(tweak, current)}
                      </Text>
                    ) : null}
                  </View>

                  {tweak.type === "select" ? (
                    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                      {tweak.options.map((opt) => {
                        const on = opt.value === current;
                        return (
                          <Pressable
                            key={opt.value}
                            accessibilityRole="button"
                            accessibilityState={{ selected: on }}
                            disabled={effectiveReadOnly}
                            onPress={() => changeTweak(tweak, opt.value)}
                            style={{
                              minHeight: 34,
                              paddingHorizontal: 12,
                              borderRadius: 8,
                              backgroundColor: on ? theme.foreground : theme.surface0,
                              borderWidth: 1,
                              borderColor: on ? theme.foreground : theme.border,
                              alignItems: "center",
                              justifyContent: "center",
                            }}
                          >
                            <Text
                              style={{
                                color: on ? theme.surface0 : theme.foreground,
                                fontSize: 12,
                                fontWeight: on ? "600" : "500",
                              }}
                            >
                              {opt.label}
                            </Text>
                          </Pressable>
                        );
                      })}
                    </View>
                  ) : null}

                  {tweak.type === "range" ? (() => {
                    const num = Number(current);
                    const span = Math.max(0.0001, tweak.max - tweak.min);
                    const pct = Math.max(0, Math.min(100, ((num - tweak.min) / span) * 100));
                    const step = tweak.step ?? Math.max(1, (tweak.max - tweak.min) / 10);
                    return (
                      <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel="-"
                          hitSlop={4}
                          disabled={effectiveReadOnly || num <= tweak.min}
                          onPress={() => changeTweak(tweak, num - step)}
                          style={{
                            width: 38,
                            height: 36,
                            borderRadius: 9,
                            borderWidth: 1,
                            borderColor: theme.border,
                            backgroundColor: theme.surface0,
                            opacity: num <= tweak.min ? 0.4 : 1,
                            alignItems: "center",
                            justifyContent: "center",
                          }}
                        >
                          <Icon name="Minus" size={15} color={theme.foreground} />
                        </Pressable>
                        <View style={{ flex: 1, gap: 4 }}>
                          <View
                            style={{
                              height: 6,
                              borderRadius: 3,
                              backgroundColor: theme.surface2,
                              overflow: "hidden",
                            }}
                          >
                            <View
                              style={{
                                width: `${pct}%`,
                                height: 6,
                                borderRadius: 3,
                                backgroundColor: theme.accent,
                              }}
                            />
                          </View>
                          <View style={{ flexDirection: "row", justifyContent: "space-between" }}>
                            <Text style={{ color: theme.foregroundMuted, fontSize: 10 }}>
                              {tweak.min}
                              {tweak.unit ?? ""}
                            </Text>
                            <Text style={{ color: theme.foregroundMuted, fontSize: 10 }}>
                              {tweak.max}
                              {tweak.unit ?? ""}
                            </Text>
                          </View>
                        </View>
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel="+"
                          hitSlop={4}
                          disabled={effectiveReadOnly || num >= tweak.max}
                          onPress={() => changeTweak(tweak, num + step)}
                          style={{
                            width: 38,
                            height: 36,
                            borderRadius: 9,
                            borderWidth: 1,
                            borderColor: theme.border,
                            backgroundColor: theme.surface0,
                            opacity: num >= tweak.max ? 0.4 : 1,
                            alignItems: "center",
                            justifyContent: "center",
                          }}
                        >
                          <Icon name="Plus" size={15} color={theme.foreground} />
                        </Pressable>
                      </View>
                    );
                  })() : null}

                  {tweak.type === "color" ? (
                    <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}>
                      {COLOR_PRESETS.map((hex) => {
                        const on = String(current).toLowerCase() === hex;
                        const lightSwatch = hex === "#ffffff" || hex === "#eab308";
                        return (
                          <Pressable
                            key={hex}
                            accessibilityRole="button"
                            accessibilityLabel={hex}
                            accessibilityState={{ selected: on }}
                            hitSlop={5}
                            disabled={effectiveReadOnly}
                            onPress={() => changeTweak(tweak, hex)}
                            style={{
                              width: 32,
                              height: 32,
                              borderRadius: 16,
                              backgroundColor: hex,
                              borderWidth: on ? 2.5 : 1.5,
                              borderColor: on
                                ? theme.foreground
                                : lightSwatch
                                  ? theme.foregroundMuted
                                  : theme.border,
                              alignItems: "center",
                              justifyContent: "center",
                            }}
                          >
                            {on ? (
                              <Icon name="Check" size={14} color={lightSwatch ? "#111111" : "#ffffff"} />
                            ) : null}
                          </Pressable>
                        );
                      })}
                    </View>
                  ) : null}
                </View>
              );
            })}
          </ScrollView>

          {!effectiveReadOnly ? (
            <View
              style={{
                paddingHorizontal: 12,
                paddingVertical: 9,
                borderTopWidth: 1,
                borderColor: theme.border,
                backgroundColor: theme.surface1,
                gap: 8,
              }}
            >
              {/* Strictly two send options in Tweaks dock */}
              <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                <View
                  style={{
                    flex: 1,
                    minHeight: 34,
                    paddingHorizontal: 10,
                    borderRadius: 8,
                    borderWidth: 1,
                    borderColor: targetResolution.agent ? theme.accent : theme.border,
                    backgroundColor: theme.surface0,
                    flexDirection: "row",
                    alignItems: "center",
                  }}
                >
                  <Text
                    numberOfLines={1}
                    style={{
                      color: targetResolution.agent ? theme.foreground : theme.foregroundMuted,
                      fontSize: 12,
                      fontWeight: targetResolution.agent ? "600" : "400",
                    }}
                  >
                    {targetResolution.agent
                      ? t("mobileSendOptionAuto")
                      : t("mobileSendOptionAutoNone")}
                  </Text>
                </View>
                {effectiveCreateSession ? (
                  <View style={{ flexDirection: "row", alignItems: "center" }}>
                    <Pressable
                      accessibilityRole="button"
                      disabled={creatingSession}
                      onPress={() => void createBlankSession()}
                      style={({ pressed }) => ({
                        minHeight: 34,
                        paddingHorizontal: 10,
                        borderTopLeftRadius: 8,
                        borderBottomLeftRadius: 8,
                        borderTopRightRadius: hasModelChoices ? 0 : 8,
                        borderBottomRightRadius: hasModelChoices ? 0 : 8,
                        borderWidth: 1,
                        borderColor: theme.border,
                        backgroundColor: pressed ? theme.surface2 : theme.surface0,
                        flexDirection: "row",
                        alignItems: "center",
                        gap: 4,
                        opacity: creatingSession ? 0.55 : 1,
                      })}
                    >
                      <Icon name="Plus" size={13} color={theme.foreground} />
                      <Text style={{ color: theme.foreground, fontSize: 12, fontWeight: "500" }}>
                        {creatingSession ? t("sendOptionNewCreating") : t("sendOptionNew")}
                      </Text>
                    </Pressable>
                    {hasModelChoices ? (
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={t("sendNewModelMenuTitle")}
                        disabled={creatingSession}
                        onPress={() => setModelPickerOpen(true)}
                        style={({ pressed }) => ({
                          minWidth: 32,
                          minHeight: 34,
                          borderTopRightRadius: 8,
                          borderBottomRightRadius: 8,
                          borderWidth: 1,
                          borderLeftWidth: 0,
                          borderColor: theme.border,
                          backgroundColor: pressed ? theme.surface2 : theme.surface0,
                          alignItems: "center",
                          justifyContent: "center",
                          opacity: creatingSession ? 0.55 : 1,
                        })}
                      >
                        <Icon name="ChevronDown" size={13} color={theme.foregroundMuted} />
                      </Pressable>
                    ) : null}
                  </View>
                ) : null}
              </View>

              <View style={{ flexDirection: "row", gap: 8 }}>
                <Pressable
                  accessibilityRole="button"
                  disabled={!tweaksChanged}
                  onPress={() => void resetAllTweaks()}
                  style={{
                    flex: 1,
                    minHeight: 38,
                    borderRadius: 9,
                    borderWidth: 1,
                    borderColor: theme.border,
                    backgroundColor: theme.surface0,
                    opacity: tweaksChanged ? 1 : 0.45,
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                >
                  <Text style={{ color: theme.foreground, fontSize: 13, fontWeight: "500" }}>{t("resetTweaks")}</Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  disabled={!tweaksChanged || !targetResolution.agent || applyingTweaks || creatingSession}
                  onPress={() => void applyTweaksToAgent()}
                  style={{
                    flex: 1.5,
                    minHeight: 38,
                    paddingHorizontal: 10,
                    borderRadius: 9,
                    backgroundColor: theme.accent,
                    opacity: !tweaksChanged || !targetResolution.agent || applyingTweaks || creatingSession ? 0.45 : 1,
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                >
                  <Text numberOfLines={1} style={{ color: theme.accentForeground, fontSize: 13, fontWeight: "600" }}>
                    {targetResolution.agent ? `${t("applyTweaks")} · ${targetResolution.agent.title}` : t("applyTweaks")}
                  </Text>
                </Pressable>
              </View>
            </View>
          ) : null}
        </View>
      ) : null}

      {/* ---- Sheet 1: New Comment Composer ---- */}
      <Modal
        open={newCommentDraft !== null}
        onOpenChange={(openNow) => {
          if (!openNow && !submittingComment) closeNewCommentSheet();
        }}
        title={t("newComment")}
      >
        <Modal.Content>
          {newCommentDraft ? (
            <View style={{ gap: 12 }}>
              <View
                style={{
                  padding: 10,
                  borderRadius: 9,
                  backgroundColor: theme.surface1,
                  borderWidth: 1,
                  borderColor: theme.border,
                  gap: 3,
                }}
              >
                <Text numberOfLines={1} style={{ color: theme.foreground, fontSize: 13, fontWeight: "600" }}>
                  {newCommentDraft.artboardTitle} · {humanAnchorTarget(newCommentDraft.picked)}
                </Text>
                {formatRegionBadge(newCommentDraft.picked.region, t) ? (
                  <Text numberOfLines={1} style={{ color: theme.accent, fontSize: 11, fontWeight: "600" }}>
                    {formatRegionBadge(newCommentDraft.picked.region, t)}
                  </Text>
                ) : null}
                {newCommentDraft.picked.dcId && newCommentDraft.picked.text ? (
                  <Text numberOfLines={1} style={{ color: theme.foregroundMuted, fontSize: 11 }}>
                    #{newCommentDraft.picked.dcId}
                  </Text>
                ) : null}
              </View>

              <TextInput
                value={newCommentText}
                onChangeText={(text) => {
                  setNewCommentText(text);
                  if (newCommentDraft) {
                    onCommentDraftChangeRef.current?.(newCommentDraft.slug, {
                      boardId: newCommentDraft.artboardId,
                      artboardTitle: newCommentDraft.artboardTitle,
                      picked: newCommentDraft.picked,
                      text,
                    });
                  }
                }}
                multiline
                autoFocus
                placeholder={t("commentPlaceholder")}
                placeholderTextColor={theme.foregroundMuted}
                style={{
                  minHeight: 96,
                  padding: 12,
                  borderRadius: 10,
                  borderWidth: 1,
                  borderColor: theme.border,
                  backgroundColor: theme.surface0,
                  color: theme.foreground,
                  fontSize: 15,
                  lineHeight: 22,
                  textAlignVertical: "top",
                }}
              />

              <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 8 }}>
                <Pressable
                  accessibilityRole="button"
                  disabled={submittingComment}
                  onPress={closeNewCommentSheet}
                  style={{
                    minHeight: 40,
                    paddingHorizontal: 14,
                    borderRadius: 9,
                    borderWidth: 1,
                    borderColor: theme.border,
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                >
                  <Text style={{ color: theme.foregroundMuted, fontSize: 14 }}>{t("cancel")}</Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  disabled={submittingComment || !newCommentText.trim()}
                  onPress={() => void submitNewComment()}
                  style={{
                    minHeight: 40,
                    paddingHorizontal: 16,
                    borderRadius: 9,
                    backgroundColor: theme.accent,
                    opacity: submittingComment || !newCommentText.trim() ? 0.45 : 1,
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                >
                  <Text style={{ color: theme.accentForeground, fontSize: 14, fontWeight: "600" }}>
                    {t("addComment")}
                  </Text>
                </Pressable>
              </View>
            </View>
          ) : null}
        </Modal.Content>
      </Modal>

      {/* ---- Sheet 2: Comment Detail / Edit ---- */}
      <Modal
        open={activeModalComment !== null}
        onOpenChange={(openNow) => {
          if (!openNow && !mutatingComment) setCommentModal(null);
        }}
        title={activeModalComment ? `#${activeModalComment.number} · ${t(`status_${activeModalComment.status}`)}` : t("comments")}
      >
        <Modal.Content>
          {activeModalComment && commentModal ? (
            <View style={{ gap: 12 }}>
              <Text style={{ color: theme.foregroundMuted, fontSize: 12 }}>
                {(artboards.find((a) => a.id === activeModalComment.anchor.artboardId)?.title ??
                  activeModalComment.anchor.artboardId) +
                  " · " +
                  humanAnchorTarget(activeModalComment.anchor) +
                  (formatRegionBadge(activeModalComment.anchor.region, t)
                    ? ` · ${formatRegionBadge(activeModalComment.anchor.region, t)}`
                    : "")}
              </Text>

              {commentModal.editing && !effectiveReadOnly ? (
                <>
                  <TextInput
                    value={commentModal.draftBody}
                    onChangeText={(text) => setCommentModal((prev) => (prev ? { ...prev, draftBody: text } : null))}
                    multiline
                    autoFocus
                    style={{
                      minHeight: 90,
                      padding: 12,
                      borderRadius: 10,
                      borderWidth: 1,
                      borderColor: theme.border,
                      backgroundColor: theme.surface0,
                      color: theme.foreground,
                      fontSize: 15,
                      lineHeight: 22,
                      textAlignVertical: "top",
                    }}
                  />
                  <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 8 }}>
                    <Pressable
                      accessibilityRole="button"
                      disabled={mutatingComment}
                      onPress={() =>
                        setCommentModal((prev) =>
                          prev ? { ...prev, editing: false, draftBody: activeModalComment.body } : null,
                        )
                      }
                      style={{
                        minHeight: 38,
                        paddingHorizontal: 14,
                        borderRadius: 9,
                        borderWidth: 1,
                        borderColor: theme.border,
                        alignItems: "center",
                        justifyContent: "center",
                      }}
                    >
                      <Text style={{ color: theme.foregroundMuted, fontSize: 14 }}>{t("cancel")}</Text>
                    </Pressable>
                    <Pressable
                      accessibilityRole="button"
                      disabled={mutatingComment || !commentModal.draftBody.trim()}
                      onPress={() => {
                        const text = commentModal.draftBody.trim();
                        const patch =
                          activeModalComment.status === "sent"
                            ? { body: text, status: "pending" as const }
                            : { body: text };
                        void updateModalComment(patch);
                      }}
                      style={{
                        minHeight: 38,
                        paddingHorizontal: 16,
                        borderRadius: 9,
                        backgroundColor: theme.accent,
                        opacity: mutatingComment || !commentModal.draftBody.trim() ? 0.45 : 1,
                        alignItems: "center",
                        justifyContent: "center",
                      }}
                    >
                      <Text style={{ color: theme.accentForeground, fontSize: 14, fontWeight: "600" }}>{t("save")}</Text>
                    </Pressable>
                  </View>
                </>
              ) : (
                <>
                  <Text selectable style={{ color: theme.foreground, fontSize: 15, lineHeight: 22 }}>
                    {activeModalComment.body}
                  </Text>
                  {activeModalComment.resolution ? (
                    <View
                      style={{
                        padding: 10,
                        borderRadius: 9,
                        backgroundColor: theme.surface1,
                        borderWidth: 1,
                        borderColor: theme.statusSuccess,
                      }}
                    >
                      <Text style={{ color: theme.foreground, fontSize: 13, lineHeight: 19 }}>
                        ✓ {activeModalComment.resolution}
                      </Text>
                    </View>
                  ) : null}
                  {!effectiveReadOnly ? (
                    <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8, marginTop: 4 }}>
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={t("delete")}
                        disabled={mutatingComment}
                        onPress={() => void deleteModalComment()}
                        style={{
                          minWidth: 40,
                          minHeight: 40,
                          borderRadius: 9,
                          borderWidth: 1,
                          borderColor: theme.border,
                          alignItems: "center",
                          justifyContent: "center",
                        }}
                      >
                        <Icon name="Trash2" size={16} color={theme.statusDanger} />
                      </Pressable>

                      <View style={{ flexDirection: "row", gap: 8 }}>
                        {activeModalComment.status !== "resolved" ? (
                          <>
                            <Pressable
                              accessibilityRole="button"
                              disabled={mutatingComment}
                              onPress={() => setCommentModal((prev) => (prev ? { ...prev, editing: true } : null))}
                              style={{
                                minHeight: 40,
                                paddingHorizontal: 14,
                                borderRadius: 9,
                                borderWidth: 1,
                                borderColor: theme.border,
                                alignItems: "center",
                                justifyContent: "center",
                              }}
                            >
                              <Text style={{ color: theme.foreground, fontSize: 14 }}>{t("edit")}</Text>
                            </Pressable>
                            <Pressable
                              accessibilityRole="button"
                              disabled={mutatingComment}
                              onPress={() => void updateModalComment({ status: "resolved" })}
                              style={{
                                minHeight: 40,
                                paddingHorizontal: 14,
                                borderRadius: 9,
                                backgroundColor: theme.accent,
                                alignItems: "center",
                                justifyContent: "center",
                              }}
                            >
                              <Text style={{ color: theme.accentForeground, fontSize: 14, fontWeight: "600" }}>
                                {t("resolve")}
                              </Text>
                            </Pressable>
                          </>
                        ) : (
                          <Pressable
                            accessibilityRole="button"
                            disabled={mutatingComment}
                            onPress={() => void updateModalComment({ status: "pending" })}
                            style={{
                              minHeight: 40,
                              paddingHorizontal: 14,
                              borderRadius: 9,
                              borderWidth: 1,
                              borderColor: theme.border,
                              alignItems: "center",
                              justifyContent: "center",
                            }}
                          >
                            <Text style={{ color: theme.foreground, fontSize: 14 }}>{t("reopen")}</Text>
                          </Pressable>
                        )}
                      </View>
                    </View>
                  ) : null}
                </>
              )}
            </View>
          ) : null}
        </Modal.Content>
      </Modal>

      {/* ---- Sheet 3: Comments List & Cross-Model Queued Send (Comments first, recovery CTA when no active session) ---- */}
      <Modal open={commentsSheetOpen} onOpenChange={setCommentsSheetOpen} title={t("comments")}>
        <Modal.Content>
          <View style={{ gap: 14 }}>
            {/* Surface the one-tap jump bar right inside the Comments sheet too so creating/sending from inside the sheet shows it immediately (M3) */}
            {recentChatBanner ? (
              <View
                style={{
                  paddingVertical: 8,
                  paddingHorizontal: 10,
                  borderRadius: 10,
                  backgroundColor: theme.surface1,
                  borderWidth: 1,
                  borderColor: theme.accent,
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 8,
                }}
              >
                <Icon name="MessageSquare" size={14} color={theme.accent} />
                <Text numberOfLines={1} style={{ color: theme.foreground, fontSize: 12, fontWeight: "500", flex: 1 }}>
                  {recentChatBanner.text}
                </Text>
                <Pressable
                  accessibilityRole="button"
                  onPress={() => {
                    const targetId = recentChatBanner.agentId;
                    setRecentChatBanner(null);
                    setCommentsSheetOpen(false);
                    if (onOpenAgent) onOpenAgent(targetId);
                    else onBackToChat?.();
                  }}
                  style={({ pressed }) => ({
                    minHeight: 30,
                    paddingHorizontal: 10,
                    borderRadius: 8,
                    backgroundColor: theme.accent,
                    opacity: pressed ? 0.85 : 1,
                    alignItems: "center",
                    justifyContent: "center",
                  })}
                >
                  <Text style={{ color: theme.accentForeground, fontSize: 12, fontWeight: "600" }}>
                    {t("viewConversation")}
                  </Text>
                </Pressable>
              </View>
            ) : null}

            {/* Comment Sections FIRST so human feedback is the hero */}
            {(["pending", "sent", "resolved"] as const).map((statusKey) => {
              if (statusKey === "resolved" && !showResolved) return null;
              const group = comments.filter((c) => c.status === statusKey);
              if (group.length === 0) return null;
              const labelKey =
                statusKey === "pending"
                  ? "sectionPending"
                  : statusKey === "sent"
                    ? "sectionSent"
                    : "sectionResolved";
              const dotColor =
                statusKey === "pending" ? "#d97757" : statusKey === "sent" ? "#3b82f6" : "#16a34a";
              return (
                <View key={statusKey} style={{ gap: 6 }}>
                  <Text style={{ color: theme.foregroundMuted, fontSize: 11, fontWeight: "600", letterSpacing: 0.4 }}>
                    {t(labelKey)} · {group.length}
                  </Text>
                  {group.map((comment) => {
                    const boardTitle =
                      artboards.find((b) => b.id === comment.anchor.artboardId)?.title ?? comment.anchor.artboardId;
                    return (
                      <Pressable
                        key={comment.id}
                        accessibilityRole="button"
                        onPress={() => jumpToComment(comment)}
                        style={({ pressed }) => ({
                          padding: 11,
                          borderRadius: 10,
                          backgroundColor: pressed ? theme.surface2 : theme.surface1,
                          borderWidth: 1,
                          borderColor: theme.border,
                          gap: 5,
                        })}
                      >
                        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                          <View
                            style={{
                              minWidth: 20,
                              height: 20,
                              paddingHorizontal: 5,
                              borderRadius: 10,
                              backgroundColor: dotColor,
                              alignItems: "center",
                              justifyContent: "center",
                            }}
                          >
                            <Text style={{ color: "#fff", fontSize: 11, fontWeight: "700" }}>{comment.number}</Text>
                          </View>
                          <Text numberOfLines={1} style={{ color: theme.foregroundMuted, fontSize: 12, flex: 1 }}>
                            {boardTitle} · {humanAnchorTarget(comment.anchor)}
                          </Text>
                        </View>
                        <Text style={{ color: theme.foreground, fontSize: 14, lineHeight: 20 }}>{comment.body}</Text>
                        {comment.resolution ? (
                          <Text style={{ color: theme.statusSuccess, fontSize: 12 }}>✓ {comment.resolution}</Text>
                        ) : null}
                      </Pressable>
                    );
                  })}
                </View>
              );
            })}

            {comments.filter((c) => showResolved || isOpen(c)).length === 0 ? (
              <Text style={{ color: theme.foregroundMuted, fontSize: 13, lineHeight: 20, paddingVertical: 6 }}>
                {t("mobileNoComments")}
              </Text>
            ) : null}

            {/* Show Resolved Toggle */}
            <Pressable
              accessibilityRole="checkbox"
              accessibilityState={{ checked: showResolved }}
              onPress={() => setShowResolved((v) => !v)}
              style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingVertical: 2 }}
            >
              <View
                style={{
                  width: 18,
                  height: 18,
                  borderRadius: 5,
                  borderWidth: 1.5,
                  borderColor: showResolved ? theme.accent : theme.foregroundMuted,
                  backgroundColor: showResolved ? theme.accent : "transparent",
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                {showResolved ? <Icon name="Check" size={12} color={theme.accentForeground} /> : null}
              </View>
              <Text style={{ color: theme.foregroundMuted, fontSize: 13 }}>{t("showResolved")}</Text>
            </Pressable>

            {/* Strictly Two Send Options: 1) Auto left chat  2) New chat (+ optional model picker) */}
            {!effectiveReadOnly ? (
              <View
                style={{
                  padding: 12,
                  borderRadius: 12,
                  backgroundColor: theme.surface1,
                  borderWidth: 1,
                  borderColor: theme.border,
                  gap: 10,
                }}
              >
                <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                  {/* Option 1: Auto · Left chat */}
                  <View
                    style={{
                      flex: 1,
                      minHeight: 40,
                      paddingHorizontal: 11,
                      borderRadius: 9,
                      backgroundColor: theme.surface0,
                      borderWidth: 1,
                      borderColor: targetResolution.agent ? theme.accent : theme.border,
                      justifyContent: "center",
                    }}
                  >
                    <Text
                      numberOfLines={1}
                      style={{
                        color: targetResolution.agent ? theme.foreground : theme.foregroundMuted,
                        fontSize: 12,
                        fontWeight: targetResolution.agent ? "600" : "500",
                      }}
                    >
                      {targetResolution.agent
                        ? t("mobileSendOptionAuto")
                        : t("mobileSendOptionAutoNone")}
                    </Text>
                  </View>

                  {/* Option 2: New chat (immediately creates blank session) + model picker chevron */}
                  {effectiveCreateSession ? (
                    <View style={{ flexDirection: "row", alignItems: "center" }}>
                      <Pressable
                        accessibilityRole="button"
                        disabled={creatingSession}
                        onPress={() => void createBlankSession()}
                        style={({ pressed }) => ({
                          minHeight: 40,
                          paddingHorizontal: 12,
                          borderTopLeftRadius: 9,
                          borderBottomLeftRadius: 9,
                          borderTopRightRadius: hasModelChoices ? 0 : 9,
                          borderBottomRightRadius: hasModelChoices ? 0 : 9,
                          borderWidth: 1,
                          borderColor: theme.border,
                          backgroundColor: pressed ? theme.surface2 : theme.surface0,
                          flexDirection: "row",
                          alignItems: "center",
                          gap: 5,
                          opacity: creatingSession ? 0.55 : 1,
                        })}
                      >
                        <Icon name="Plus" size={14} color={theme.foreground} />
                        <Text style={{ color: theme.foreground, fontSize: 12, fontWeight: "600" }}>
                          {creatingSession ? t("sendOptionNewCreating") : t("sendOptionNew")}
                        </Text>
                      </Pressable>
                      {hasModelChoices ? (
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={t("sendNewModelMenuTitle")}
                          disabled={creatingSession}
                          onPress={() => setModelPickerOpen(true)}
                          style={({ pressed }) => ({
                            minWidth: 36,
                            minHeight: 40,
                            borderTopRightRadius: 9,
                            borderBottomRightRadius: 9,
                            borderWidth: 1,
                            borderLeftWidth: 0,
                            borderColor: theme.border,
                            backgroundColor: pressed ? theme.surface2 : theme.surface0,
                            alignItems: "center",
                            justifyContent: "center",
                            opacity: creatingSession ? 0.55 : 1,
                          })}
                        >
                          <Icon name="ChevronDown" size={14} color={theme.foregroundMuted} />
                        </Pressable>
                      ) : null}
                    </View>
                  ) : null}
                </View>

                {targetResolution.staleLeft ? (
                  <Text style={{ color: theme.statusDanger, fontSize: 12 }}>{t("sendTargetStale")}</Text>
                ) : !targetResolution.agent ? (
                  <Text style={{ color: theme.foregroundMuted, fontSize: 12 }}>{t("sendNeedLeftChat")}</Text>
                ) : targetBusy && pendingComments.length > 0 ? (
                  <Text style={{ color: theme.foregroundMuted, fontSize: 12 }}>{t("queuedHint")}</Text>
                ) : null}

                <Pressable
                  accessibilityRole="button"
                  disabled={sending || creatingSession || pendingComments.length === 0 || !targetResolution.agent}
                  onPress={() => void sendPendingComments()}
                  style={{
                    minHeight: 42,
                    borderRadius: 10,
                    backgroundColor: theme.accent,
                    opacity: sending || creatingSession || pendingComments.length === 0 || !targetResolution.agent ? 0.45 : 1,
                    flexDirection: "row",
                    alignItems: "center",
                    justifyContent: "center",
                    gap: 6,
                    paddingHorizontal: 14,
                  }}
                >
                  <Icon name="Send" size={15} color={theme.accentForeground} />
                  <Text style={{ color: theme.accentForeground, fontSize: 14, fontWeight: "600" }}>
                    {pendingComments.length > 0 && targetResolution.agent
                      ? t("mobileSendToTarget", {
                          count: String(pendingComments.length),
                          agent: targetResolution.agent.title,
                        })
                      : pendingComments.length > 0
                        ? t("sendComments", { count: String(pendingComments.length) })
                        : t("sendNone")}
                  </Text>
                </Pressable>
              </View>
            ) : null}
          </View>
        </Modal.Content>
      </Modal>

      {/* ---- Sheet 4: Design Switcher (All Projects Grouped; Zero "New design" entry!) ---- */}
      <Modal open={designsSheetOpen} onOpenChange={setDesignsSheetOpen} title={t("designPicker")}>
        <Modal.Content>
          <View style={{ gap: 8 }}>
            {catalogSnapshot && catalogSnapshot.groups.length > 0
              ? catalogSnapshot.groups.map((group) => (
                  <View key={group.projectKey} style={{ gap: 6, marginTop: group.isCurrentProject ? 0 : 6 }}>
                    <Text
                      style={{
                        color: theme.foregroundMuted,
                        fontSize: 11,
                        fontWeight: "600",
                        paddingHorizontal: 2,
                      }}
                    >
                      {group.label}
                    </Text>
                    {group.designs.map((entry) => {
                      const localSummary = entry.isCurrentStorage
                        ? designs.find((d) => d.slug === entry.slug)
                        : undefined;
                      const active = entry.isCurrentStorage && entry.slug === (design?.slug ?? currentSlugRef.current);
                      const isRenaming = Boolean(localSummary && renamingSlug === entry.slug);
                      const isDeleting = Boolean(localSummary && confirmDeleteSlug === entry.slug);

                      if (localSummary && isDeleting) {
                        return (
                          <View
                            key={entry.cardId}
                            style={{
                              padding: 12,
                              borderRadius: 10,
                              borderWidth: 1,
                              borderColor: theme.statusDanger,
                              backgroundColor: theme.surface1,
                              gap: 10,
                            }}
                          >
                            <Text style={{ color: theme.statusDanger, fontSize: 14, fontWeight: "600" }}>
                              {t("deleteDesignTitle", { title: localSummary.title })}
                            </Text>
                            <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 8 }}>
                              <Pressable
                                accessibilityRole="button"
                                onPress={() => setConfirmDeleteSlug(null)}
                                style={{
                                  minHeight: 36,
                                  paddingHorizontal: 12,
                                  borderRadius: 8,
                                  borderWidth: 1,
                                  borderColor: theme.border,
                                  alignItems: "center",
                                  justifyContent: "center",
                                }}
                              >
                                <Text style={{ color: theme.foregroundMuted, fontSize: 13 }}>{t("cancel")}</Text>
                              </Pressable>
                              <Pressable
                                accessibilityRole="button"
                                onPress={() => void confirmDelete(localSummary)}
                                style={{
                                  minHeight: 36,
                                  paddingHorizontal: 14,
                                  borderRadius: 8,
                                  backgroundColor: theme.statusDanger,
                                  alignItems: "center",
                                  justifyContent: "center",
                                }}
                              >
                                <Text style={{ color: "#fff", fontSize: 13, fontWeight: "600" }}>{t("deleteConfirm")}</Text>
                              </Pressable>
                            </View>
                          </View>
                        );
                      }

                      if (localSummary && isRenaming) {
                        return (
                          <View
                            key={entry.cardId}
                            style={{
                              padding: 10,
                              borderRadius: 10,
                              borderWidth: 1,
                              borderColor: theme.accent,
                              backgroundColor: theme.surface1,
                              flexDirection: "row",
                              alignItems: "center",
                              gap: 8,
                            }}
                          >
                            <TextInput
                              value={renameText}
                              onChangeText={setRenameText}
                              autoFocus
                              style={{
                                flex: 1,
                                height: 36,
                                paddingHorizontal: 10,
                                borderRadius: 8,
                                borderWidth: 1,
                                borderColor: theme.border,
                                backgroundColor: theme.surface0,
                                color: theme.foreground,
                                fontSize: 14,
                              }}
                            />
                            <Pressable
                              accessibilityRole="button"
                              onPress={() => void submitRename(localSummary)}
                              style={{
                                minHeight: 36,
                                paddingHorizontal: 12,
                                borderRadius: 8,
                                backgroundColor: theme.accent,
                                alignItems: "center",
                                justifyContent: "center",
                              }}
                            >
                              <Text style={{ color: theme.accentForeground, fontSize: 13, fontWeight: "600" }}>{t("save")}</Text>
                            </Pressable>
                          </View>
                        );
                      }

                      return (
                        <View
                          key={entry.cardId}
                          style={{
                            flexDirection: "row",
                            alignItems: "center",
                            borderRadius: 10,
                            borderWidth: 1,
                            borderColor: active ? theme.accent : theme.border,
                            backgroundColor: active ? theme.surface2 : theme.surface1,
                            overflow: "hidden",
                          }}
                        >
                          <Pressable
                            accessibilityRole="button"
                            onPress={() => void handleOpenMobileCatalogEntry(entry)}
                            style={{ flex: 1, padding: 12, gap: 3 }}
                          >
                            <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                              {active ? <Icon name="Check" size={14} color={theme.accent} /> : null}
                              <Text numberOfLines={1} style={{ color: theme.foreground, fontSize: 14, fontWeight: active ? "600" : "500", flex: 1 }}>
                                {entry.error ? `${entry.slug} ⚠` : entry.title}
                              </Text>
                              {entry.source === "remote" ? (
                                <Text style={{ color: theme.accent, fontSize: 11, fontWeight: "600" }}>{t("homeRemoteBadge")}</Text>
                              ) : !entry.isCurrentProject ? (
                                <Icon name="ChevronRight" size={14} color={theme.foregroundMuted} />
                              ) : !entry.isCurrentStorage && entry.workspaceName ? (
                                <Text numberOfLines={1} style={{ color: theme.foregroundMuted, fontSize: 11, maxWidth: 100 }}>
                                  {entry.workspaceName}
                                </Text>
                              ) : null}
                            </View>
                            <Text style={{ color: theme.foregroundMuted, fontSize: 12 }}>
                              {t(entry.artboards === 1 ? "artboards_one" : "artboards_other", { count: String(entry.artboards) })}
                              {entry.openComments > 0
                                ? ` · ${t(entry.openComments === 1 ? "openComments_one" : "openComments_other", { count: String(entry.openComments) })}`
                                : ""}
                            </Text>
                          </Pressable>
                          {!effectiveReadOnly && localSummary ? (
                            <View style={{ flexDirection: "row", paddingRight: 6, gap: 2 }}>
                              <Pressable
                                accessibilityRole="button"
                                accessibilityLabel={t("renameDesign")}
                                onPress={() => {
                                  setRenameText(localSummary.title);
                                  setRenamingSlug(localSummary.slug);
                                }}
                                style={{ width: 36, height: 36, alignItems: "center", justifyContent: "center", borderRadius: 8 }}
                              >
                                <Icon name="Pencil" size={15} color={theme.foregroundMuted} />
                              </Pressable>
                              <Pressable
                                accessibilityRole="button"
                                accessibilityLabel={t("deleteConfirm")}
                                onPress={() => setConfirmDeleteSlug(localSummary.slug)}
                                style={{ width: 36, height: 36, alignItems: "center", justifyContent: "center", borderRadius: 8 }}
                              >
                                <Icon name="Trash2" size={15} color={theme.statusDanger} />
                              </Pressable>
                            </View>
                          ) : null}
                        </View>
                      );
                    })}
                  </View>
                ))
              : designs.map((summary) => {
              const active = summary.slug === (design?.slug ?? currentSlugRef.current);
              const isRenaming = renamingSlug === summary.slug;
              const isDeleting = confirmDeleteSlug === summary.slug;

              if (isDeleting) {
                return (
                  <View
                    key={summary.slug}
                    style={{
                      padding: 12,
                      borderRadius: 10,
                      borderWidth: 1,
                      borderColor: theme.statusDanger,
                      backgroundColor: theme.surface1,
                      gap: 10,
                    }}
                  >
                    <Text style={{ color: theme.statusDanger, fontSize: 14, fontWeight: "600" }}>
                      {t("deleteDesignTitle", { title: summary.title })}
                    </Text>
                    <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 8 }}>
                      <Pressable
                        accessibilityRole="button"
                        onPress={() => setConfirmDeleteSlug(null)}
                        style={{
                          minHeight: 36,
                          paddingHorizontal: 12,
                          borderRadius: 8,
                          borderWidth: 1,
                          borderColor: theme.border,
                          alignItems: "center",
                          justifyContent: "center",
                        }}
                      >
                        <Text style={{ color: theme.foregroundMuted, fontSize: 13 }}>{t("cancel")}</Text>
                      </Pressable>
                      <Pressable
                        accessibilityRole="button"
                        onPress={() => void confirmDelete(summary)}
                        style={{
                          minHeight: 36,
                          paddingHorizontal: 14,
                          borderRadius: 8,
                          backgroundColor: theme.statusDanger,
                          alignItems: "center",
                          justifyContent: "center",
                        }}
                      >
                        <Text style={{ color: "#fff", fontSize: 13, fontWeight: "600" }}>{t("deleteConfirm")}</Text>
                      </Pressable>
                    </View>
                  </View>
                );
              }

              if (isRenaming) {
                return (
                  <View
                    key={summary.slug}
                    style={{
                      padding: 10,
                      borderRadius: 10,
                      borderWidth: 1,
                      borderColor: theme.accent,
                      backgroundColor: theme.surface1,
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 8,
                    }}
                  >
                    <TextInput
                      value={renameText}
                      onChangeText={setRenameText}
                      autoFocus
                      style={{
                        flex: 1,
                        height: 36,
                        paddingHorizontal: 10,
                        borderRadius: 8,
                        borderWidth: 1,
                        borderColor: theme.border,
                        backgroundColor: theme.surface0,
                        color: theme.foreground,
                        fontSize: 14,
                      }}
                    />
                    <Pressable
                      accessibilityRole="button"
                      onPress={() => void submitRename(summary)}
                      style={{
                        minHeight: 36,
                        paddingHorizontal: 12,
                        borderRadius: 8,
                        backgroundColor: theme.accent,
                        alignItems: "center",
                        justifyContent: "center",
                      }}
                    >
                      <Text style={{ color: theme.accentForeground, fontSize: 13, fontWeight: "600" }}>{t("save")}</Text>
                    </Pressable>
                  </View>
                );
              }

              return (
                <View
                  key={summary.slug}
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    borderRadius: 10,
                    borderWidth: 1,
                    borderColor: active ? theme.accent : theme.border,
                    backgroundColor: active ? theme.surface2 : theme.surface1,
                    overflow: "hidden",
                  }}
                >
                  <Pressable
                    accessibilityRole="button"
                    onPress={() => {
                      setDesignsSheetOpen(false);
                      selectSlugInternal(summary.slug);
                    }}
                    style={{ flex: 1, padding: 12, gap: 3 }}
                  >
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                      {active ? <Icon name="Check" size={14} color={theme.accent} /> : null}
                      <Text numberOfLines={1} style={{ color: theme.foreground, fontSize: 14, fontWeight: active ? "600" : "500", flex: 1 }}>
                        {summary.error ? `${summary.slug} ⚠` : summary.title}
                      </Text>
                    </View>
                    <Text style={{ color: theme.foregroundMuted, fontSize: 12 }}>
                      {t(summary.artboards === 1 ? "artboards_one" : "artboards_other", { count: String(summary.artboards) })}
                      {summary.openComments > 0
                        ? ` · ${t(summary.openComments === 1 ? "openComments_one" : "openComments_other", { count: String(summary.openComments) })}`
                        : ""}
                    </Text>
                  </Pressable>
                  {!effectiveReadOnly ? (
                    <View style={{ flexDirection: "row", paddingRight: 6, gap: 2 }}>
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={t("renameDesign")}
                        onPress={() => {
                          setRenameText(summary.title);
                          setRenamingSlug(summary.slug);
                        }}
                        style={{ width: 36, height: 36, alignItems: "center", justifyContent: "center", borderRadius: 8 }}
                      >
                        <Icon name="Pencil" size={15} color={theme.foregroundMuted} />
                      </Pressable>
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={t("deleteConfirm")}
                        onPress={() => setConfirmDeleteSlug(summary.slug)}
                        style={{ width: 36, height: 36, alignItems: "center", justifyContent: "center", borderRadius: 8 }}
                      >
                        <Icon name="Trash2" size={15} color={theme.statusDanger} />
                      </Pressable>
                    </View>
                  ) : null}
                </View>
              );
            })}

            {!effectiveReadOnly &&
            syncOverview?.repositoryId &&
            syncOverview.policy !== "non_github" &&
            syncOverview.policy !== "sync_off" ? (
              <View
                style={{
                  marginTop: 6,
                  padding: 10,
                  borderRadius: 10,
                  borderWidth: 1,
                  borderColor: theme.border,
                  backgroundColor: theme.surface1,
                  gap: 8,
                }}
              >
                <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                  <Text numberOfLines={1} style={{ color: theme.foregroundMuted, fontSize: 12, flex: 1 }}>
                    {syncOverview.repositoryId}
                  </Text>
                  <Text
                    style={{
                      color:
                        activeSyncItem?.unresolvedConflict || activeSyncItem?.status === "conflict" || activeSyncItem?.status === "error"
                          ? theme.statusDanger
                          : activeSyncItem?.status === "synced"
                            ? theme.accent
                            : theme.foregroundMuted,
                      fontSize: 11,
                      fontWeight: "600",
                    }}
                  >
                    {activeSyncItem?.unresolvedConflict || activeSyncItem?.status === "conflict"
                      ? t("syncStatusConflict")
                      : syncOverview.policy === "blocked_public"
                        ? t("syncStatusPublicBlocked")
                        : activeSyncItem?.status === "error"
                          ? t("syncStatusError")
                          : activeSyncItem?.status === "offline"
                            ? t("syncStatusOffline")
                            : activeSyncItem?.status === "synced"
                              ? t("syncStatusSynced")
                              : t("syncStatusLocal")}
                  </Text>
                </View>
                <View style={{ flexDirection: "row", gap: 8 }}>
                  {api.syncDesigns ? (
                    <Pressable
                      accessibilityRole="button"
                      disabled={syncBusy}
                      onPress={() => {
                        setDesignsSheetOpen(false);
                        void handleMobileSync(activeSlugForPin ?? undefined);
                      }}
                      style={{
                        flex: 1,
                        minHeight: 38,
                        borderRadius: 9,
                        borderWidth: 1,
                        borderColor: theme.border,
                        backgroundColor: theme.surface0,
                        flexDirection: "row",
                        alignItems: "center",
                        justifyContent: "center",
                        gap: 6,
                        opacity: syncBusy ? 0.5 : 1,
                      }}
                    >
                      <Icon name="RefreshCw" size={14} color={theme.foreground} />
                      <Text style={{ color: theme.foreground, fontSize: 13, fontWeight: "500" }}>
                        {t("syncWithGithub")}
                      </Text>
                    </Pressable>
                  ) : null}
                  {api.publishPrDecisionCard && activeSlugForPin ? (
                    <Pressable
                      accessibilityRole="button"
                      disabled={syncBusy}
                      onPress={() => {
                        setDesignsSheetOpen(false);
                        void handleMobilePublishPr(activeSlugForPin);
                      }}
                      style={{
                        flex: 1,
                        minHeight: 38,
                        borderRadius: 9,
                        backgroundColor: theme.accent,
                        flexDirection: "row",
                        alignItems: "center",
                        justifyContent: "center",
                        gap: 6,
                        opacity: syncBusy ? 0.5 : 1,
                      }}
                    >
                      <Icon name="GitPullRequest" size={14} color={theme.accentForeground} />
                      <Text style={{ color: theme.accentForeground, fontSize: 13, fontWeight: "600" }}>
                        {t("publishToPr")}
                      </Text>
                    </Pressable>
                  ) : null}
                </View>
              </View>
            ) : null}

            {canPickFiles && !effectiveReadOnly ? (
              <Pressable
                accessibilityRole="button"
                onPress={() => void importZipFromSheet()}
                style={{
                  minHeight: 42,
                  borderRadius: 10,
                  borderWidth: 1,
                  borderColor: theme.border,
                  backgroundColor: theme.surface0,
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "center",
                  gap: 6,
                  marginTop: 4,
                }}
              >
                <Icon name="Upload" size={15} color={theme.foreground} />
                <Text style={{ color: theme.foreground, fontSize: 14, fontWeight: "500" }}>{t("importDesign")}</Text>
              </Pressable>
            ) : null}
          </View>
        </Modal.Content>
      </Modal>

      {/* ---- Sheet 5: Model / Smart Router Picker for "New chat" (1C) ---- */}
      <Modal open={modelPickerOpen} onOpenChange={setModelPickerOpen} title={t("sendNewModelMenuTitle")}>
        <Modal.Content>
          <ScrollView style={{ maxHeight: 420 }} contentContainerStyle={{ gap: 8 }}>
            <Pressable
              accessibilityRole="button"
              disabled={creatingSession}
              onPress={() => void createBlankSession()}
              style={({ pressed }) => ({
                minHeight: 44,
                paddingHorizontal: 12,
                paddingVertical: 10,
                borderRadius: 10,
                borderWidth: 1,
                borderColor: theme.accent,
                backgroundColor: pressed ? theme.surface2 : theme.surface1,
                gap: 2,
              })}
            >
              <Text style={{ color: theme.foreground, fontSize: 14, fontWeight: "600" }}>
                {t("sendModelInherit")}
              </Text>
              {launchModels?.inherited ? (
                <Text numberOfLines={1} style={{ color: theme.foregroundMuted, fontSize: 12 }}>
                  {launchModels.inherited.label}
                </Text>
              ) : null}
            </Pressable>

            {launchModels && launchModels.routes.length > 0 ? (
              <View style={{ gap: 6, marginTop: 4 }}>
                <Text style={{ color: theme.foregroundMuted, fontSize: 11, fontWeight: "600", letterSpacing: 0.4 }}>
                  {t("sendModelRoutesGroup")}
                </Text>
                {launchModels.routes.map((route) => (
                  <Pressable
                    key={route.value}
                    accessibilityRole="button"
                    disabled={creatingSession}
                    onPress={() => void createBlankSession({ provider: route.value })}
                    style={({ pressed }) => ({
                      minHeight: 44,
                      paddingHorizontal: 12,
                      paddingVertical: 9,
                      borderRadius: 10,
                      borderWidth: 1,
                      borderColor: theme.border,
                      backgroundColor: pressed ? theme.surface2 : theme.surface1,
                      flexDirection: "row",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 8,
                    })}
                  >
                    <Text numberOfLines={1} style={{ color: theme.foreground, fontSize: 14, fontWeight: "500", flex: 1 }}>
                      {route.label}
                    </Text>
                    {route.description ? (
                      <Text numberOfLines={1} style={{ color: theme.foregroundMuted, fontSize: 11 }}>
                        {route.description}
                      </Text>
                    ) : null}
                  </Pressable>
                ))}
              </View>
            ) : null}

            {launchModels && launchModels.providers.length > 0 ? (
              <View style={{ gap: 6, marginTop: 4 }}>
                <Text style={{ color: theme.foregroundMuted, fontSize: 11, fontWeight: "600", letterSpacing: 0.4 }}>
                  {t("sendModelProvidersGroup")}
                </Text>
                {launchModels.providers.map((group) =>
                  group.models.map((opt) => (
                    <Pressable
                      key={opt.value}
                      accessibilityRole="button"
                      disabled={creatingSession}
                      onPress={() => void createBlankSession({ provider: opt.value })}
                      style={({ pressed }) => ({
                        minHeight: 44,
                        paddingHorizontal: 12,
                        paddingVertical: 9,
                        borderRadius: 10,
                        borderWidth: 1,
                        borderColor: theme.border,
                        backgroundColor: pressed ? theme.surface2 : theme.surface1,
                        flexDirection: "row",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: 8,
                      })}
                    >
                      <Text numberOfLines={1} style={{ color: theme.foreground, fontSize: 14, fontWeight: "500", flex: 1 }}>
                        {opt.label}
                      </Text>
                      <Text numberOfLines={1} style={{ color: theme.foregroundMuted, fontSize: 11 }}>
                        {group.label}
                      </Text>
                    </Pressable>
                  )),
                )}
              </View>
            ) : null}
          </ScrollView>
        </Modal.Content>
      </Modal>

      {/* ---- Sheet 6: What product code changes mean for this design ---- */}
      <Modal
        open={livingState.open}
        onOpenChange={(open) => {
          if (!open) living.close();
        }}
        title={t("livingPanelTitle")}
      >
        <Modal.Content scrollable={false} style={{ flex: 1, minHeight: 0 }}>
          <ScrollView
            style={{ flex: 1, minHeight: 0 }}
            contentContainerStyle={{ paddingHorizontal: 18, paddingTop: 10, paddingBottom: 12 }}
          >
            <LivingImpactSheet
              state={livingState}
              controller={living}
              t={t}
              colors={theme}
              fontSize={fontSize}
              syncBusy={syncBusy}
              undo={livingUndo}
              expanded={livingExpanded}
              hideFooter
              onToggle={(key) =>
                setLivingExpanded((prev) => {
                  const next = new Set(prev);
                  if (!next.delete(key)) next.add(key);
                  return next;
                })
              }
              onShowArtboard={(boardId) => {
                living.close();
                setActiveBoardId(boardId);
                setZoomState({ zoom: 1, fitZoom: 1, isFit: true });
              }}
              chatTarget={targetResolution.agent}
            />
          </ScrollView>
          <LivingImpactSheetFooter
            state={livingState}
            controller={living}
            t={t}
            colors={theme}
            fontSize={fontSize}
            syncBusy={syncBusy}
            undo={livingUndo}
            chatTarget={targetResolution.agent}
          />
        </Modal.Content>
      </Modal>
    </View>
  );
}
