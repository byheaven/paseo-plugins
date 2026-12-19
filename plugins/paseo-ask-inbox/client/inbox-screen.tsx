import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { Icon, Loading, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { countHistoryTypes } from "../shared/history";
import { resolveEntryParamViewMode } from "../shared/inbox-navigation";
import { summarizeQuestionTitle } from "../shared/question-parser";
import type {
  HistoryGroupMode,
  HistoryTypeFilter,
  InboxGroupMode,
  InboxHistoryEntry,
  InboxItem,
  InboxTypeFilter,
  InboxViewMode,
  LinkedFileRef,
  ReportInboxItem,
} from "../shared/types";
import {
  HOST_SYNC_SOFT_TIMEOUT_MS,
  formatHostIssueLabel,
  formatSyncingHostNotice,
  shouldHoldAbsentSelectedFingerprint,
  type DerivedHostState,
} from "./cross-host-store";
import {
  getInboxViewState,
  setInboxViewState,
} from "./draft-store";
import { ErrorCard } from "./error-card";
import { FilePreviewModal, type FilePreviewTarget } from "./file-modal";
import { HistoryView } from "./history-view";
import {
  ASK_INBOX_ACTIONS,
  useOptionalActionHandler,
  useOptionalActionScope,
} from "./inbox-actions";
import {
  clearDismissedItems,
  getDismissedCount,
  markInboxItemAnswered,
  useCrossHostInbox,
  useInboxHistory,
} from "./inbox-data";
import { isAgentChatSupported, LiveChatPane } from "./live-chat-pane";
import { NativeDeviceDraftBridge } from "./native-draft-bridge";
import { PermissionCard } from "./permission-card";
import { QuestionCard } from "./question-card";
import { ReportPane } from "./report-pane";
import { buildStructuredCardFingerprint, type InboxPaneMode } from "../shared/drafts";
import { formatShortWait, typeScale } from "./theme";
import { useUnsentWork } from "./unsent-work";

const SPLIT_MIN_WIDTH = 980;
const RETURN_TRANSITION_MS = 600;

interface ItemSection {
  key: string;
  label: string;
  order: number;
  items: InboxItem[];
}

function previewRowSubtitle(item: InboxItem): string {
  if (item.kind === "report") {
    return item.summary || "定时汇总待阅";
  }
  if (item.kind === "permission") {
    return item.description || item.inputPreview || item.requestTitle;
  }
  if (item.kind === "error") {
    return item.errorMessage;
  }
  return summarizeQuestionTitle(item.questions[0]?.title ?? "待回复");
}

function buildGroupedSections(items: readonly InboxItem[], mode: InboxGroupMode): ItemSection[] {
  if (mode === "time") {
    return items.length > 0 ? [{ key: "all", label: "", order: 0, items: items.slice() }] : [];
  }

  const map = new Map<string, ItemSection>();
  for (const item of items) {
    const key = mode === "project" ? item.projectKey : item.serverId;
    const label = mode === "project" ? item.projectLabel : item.hostLabel;
    const order = mode === "project" ? item.projectOrder : 0;
    const existing = map.get(key);
    if (existing) {
      existing.items.push(item);
    } else {
      map.set(key, { key, label, order, items: [item] });
    }
  }

  return Array.from(map.values()).sort((a, b) => {
    if (a.order !== b.order) return a.order - b.order;
    return a.label.localeCompare(b.label, "zh-CN");
  });
}

export function AskInboxScreen({ theme, layout, navigation, params }: PluginScreenProps) {
  const colors = theme.colors;
  const type = typeScale(theme, layout.compact);
  const toast = useToast();
  const inbox = useCrossHostInbox();
  const initialView = useMemo(() => getInboxViewState(), []);
  const [viewMode, setViewModeState] = useState<InboxViewMode>(() => {
    const resolved = resolveEntryParamViewMode({
      viewParam: params.view,
      hasAgentTarget: Boolean(params.agentId || params.jumpAgentId),
      isLoading: inbox.isLoading,
      pendingCount: inbox.items.length,
    });
    return resolved.viewMode ?? initialView.viewMode;
  });
  const history = useInboxHistory(viewMode === "history");
  const [groupMode, setGroupModeState] = useState<InboxGroupMode>(() => initialView.groupMode);
  const [typeFilter, setTypeFilterState] = useState<InboxTypeFilter>(() => initialView.typeFilter);
  const [historyGroupMode, setHistoryGroupModeState] = useState<HistoryGroupMode>(
    () => initialView.historyGroupMode,
  );
  const [historyTypeFilter, setHistoryTypeFilterState] = useState<HistoryTypeFilter>(
    () => initialView.historyTypeFilter,
  );
  const [selectedFingerprint, setSelectedFingerprintState] = useState<string | null>(
    () => initialView.selectedFingerprint ?? inbox.items[0]?.fingerprint ?? null,
  );
  const [pendingFocusTarget, setPendingFocusTarget] = useState<{
    readonly serverId?: string;
    readonly agentId: string;
    readonly cardId?: string;
  } | null>(null);
  const [processingItem, setProcessingItem] = useState<InboxItem | null>(null);
  const [heldReport, setHeldReport] = useState<ReportInboxItem | null>(null);
  const [returnState, setReturnState] = useState<"idle" | "pending" | "opening">("idle");
  const [skippedOrder, setSkippedOrder] = useState<string[]>([]);
  const [mobileListOpen, setMobileListOpen] = useState(false);
  const [fileTarget, setFileTarget] = useState<FilePreviewTarget | null>(null);
  const supportsAgentChat = isAgentChatSupported();
  const [paneMode, setPaneModeState] = useState<InboxPaneMode>(() => {
    if (supportsAgentChat && initialView.paneMode) {
      return layout.compact && initialView.paneMode === "split" ? "card" : initialView.paneMode;
    }
    return supportsAgentChat && !layout.compact ? "split" : "card";
  });
  const [containerWidth, setContainerWidth] = useState(0);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const consumedParamAgentRef = useRef<string | null>(null);
  const consumedJumpRef = useRef<string | null>(null);
  const consumedViewNavRef = useRef<string | null>(null);
  const selectedFingerprintRef = useRef<string | null>(selectedFingerprint);
  selectedFingerprintRef.current = selectedFingerprint;

  const setViewMode = (next: InboxViewMode) => {
    if (next !== "pending") setHeldReport(null);
    setViewModeState(next);
    setInboxViewState({ viewMode: next });
  };
  const setGroupMode = (next: InboxGroupMode) => {
    setGroupModeState(next);
    setInboxViewState({ groupMode: next });
  };
  const setTypeFilter = (next: InboxTypeFilter) => {
    if (next !== "all" && next !== "reports") setHeldReport(null);
    setTypeFilterState(next);
    setInboxViewState({ typeFilter: next });
  };
  const setHistoryGroupMode = (next: HistoryGroupMode) => {
    setHistoryGroupModeState(next);
    setInboxViewState({ historyGroupMode: next });
  };
  const setHistoryTypeFilter = (next: HistoryTypeFilter) => {
    setHistoryTypeFilterState(next);
    setInboxViewState({ historyTypeFilter: next });
  };
  const setSelectedFingerprint = (next: string | null) => {
    setHeldReport((current) => (current && current.fingerprint === next ? current : null));
    setSelectedFingerprintState(next);
    setInboxViewState({ selectedFingerprint: next });
  };
  const setPaneMode = (next: InboxPaneMode | ((prev: InboxPaneMode) => InboxPaneMode)) => {
    setPaneModeState((prev) => {
      const resolved = typeof next === "function" ? next(prev) : next;
      setInboxViewState({ paneMode: resolved });
      return resolved;
    });
  };

  useEffect(() => {
    const viewParam = typeof params.view === "string" ? params.view : null;
    if (!viewParam) {
      consumedViewNavRef.current = null;
      return;
    }
    const focusAt = typeof params.focusAt === "string" ? params.focusAt : "";
    const navKey = `${viewParam}:${focusAt}`;
    if (consumedViewNavRef.current === navKey) return;
    const resolved = resolveEntryParamViewMode({
      viewParam,
      hasAgentTarget: Boolean(params.agentId || params.jumpAgentId),
      isLoading: inbox.isLoading,
      pendingCount: inbox.items.length,
    });
    if (!resolved.settled) return;
    consumedViewNavRef.current = navKey;
    if (resolved.viewMode) {
      setViewMode(resolved.viewMode);
    }
  }, [
    params.view,
    params.focusAt,
    params.agentId,
    params.jumpAgentId,
    inbox.isLoading,
    inbox.items.length,
  ]);

  useEffect(() => {
    const jumpAgentId = typeof params.jumpAgentId === "string" ? params.jumpAgentId : null;
    if (!jumpAgentId) {
      consumedJumpRef.current = null;
      return;
    }
    const jumpServerId = typeof params.jumpServerId === "string" ? params.jumpServerId : undefined;
    const focusAt = typeof params.focusAt === "string" ? params.focusAt : "";
    const jumpKey = `${jumpAgentId}:${jumpServerId ?? ""}:${focusAt}`;
    if (consumedJumpRef.current === jumpKey) return;
    consumedJumpRef.current = jumpKey;
    if (navigation?.openAgent) {
      navigation.openAgent({
        agentId: jumpAgentId,
        ...(jumpServerId ? { serverId: jumpServerId } : {}),
      });
      return;
    }
    const match = inbox.items.find((item) => item.agentId === jumpAgentId);
    if (match) {
      setViewMode("pending");
      setTypeFilter("all");
      setSelectedFingerprint(match.fingerprint);
    }
  }, [params.jumpAgentId, params.jumpServerId, params.focusAt, navigation, inbox.items]);

  useEffect(() => {
    const timer = setInterval(() => setNowMs(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);

  const approvalCount = useMemo(
    () => inbox.items.filter((item) => item.kind === "permission").length,
    [inbox.items],
  );
  const errorCount = useMemo(
    () => inbox.items.filter((item) => item.kind === "error").length,
    [inbox.items],
  );
  const questionCount = useMemo(
    () =>
      inbox.items.filter(
        (item) =>
          item.kind === "structured-question" ||
          item.kind === "text-question" ||
          item.kind === "native-question",
      ).length,
    [inbox.items],
  );
  const reportCount = useMemo(
    () => inbox.items.filter((item) => item.kind === "report").length,
    [inbox.items],
  );

  const holdingDepartedReport = Boolean(
    heldReport &&
      viewMode === "pending" &&
      (typeFilter === "all" || typeFilter === "reports") &&
      selectedFingerprint === heldReport.fingerprint &&
      !inbox.items.some((item) => item.fingerprint === heldReport.fingerprint),
  );

  const reportSuccessor = useMemo<InboxItem | null>(() => {
    if (!holdingDepartedReport || !heldReport) return null;
    return (
      inbox.items.find(
        (candidate) =>
          candidate.serverId === heldReport.serverId &&
          candidate.agentId === heldReport.agentId &&
          candidate.fingerprint !== heldReport.fingerprint,
      ) ?? null
    );
  }, [holdingDepartedReport, heldReport, inbox.items]);

  const filteredItems = useMemo(() => {
    // Settlement can remove the last card before the action RPC finishes.
    if (processingItem && !inbox.items.length) return [processingItem];
    const byTypeBase =
      typeFilter === "all"
        ? inbox.items
        : typeFilter === "approvals"
          ? inbox.items.filter((item) => item.kind === "permission")
          : typeFilter === "errors"
            ? inbox.items.filter((item) => item.kind === "error")
            : typeFilter === "questions"
              ? inbox.items.filter(
                  (item) =>
                    item.kind === "structured-question" ||
                    item.kind === "text-question" ||
                    item.kind === "native-question",
                )
              : inbox.items.filter((item) => item.kind === "report");

    // Hold a departed report on screen until its conversation confirms reply vs machine turn.
    const byType =
      holdingDepartedReport &&
      heldReport &&
      !byTypeBase.some((item) => item.fingerprint === heldReport.fingerprint)
        ? [heldReport, ...byTypeBase]
        : byTypeBase;

    if (skippedOrder.length === 0) return byType;
    const skipRank = new Map<string, number>();
    skippedOrder.forEach((fp, idx) => skipRank.set(fp, idx));
    return byType.slice().sort((a, b) => {
      const ra = skipRank.get(a.fingerprint);
      const rb = skipRank.get(b.fingerprint);
      if (ra === undefined && rb === undefined) return 0;
      if (ra === undefined) return -1;
      if (rb === undefined) return 1;
      return ra - rb;
    });
  }, [inbox.items, typeFilter, skippedOrder, processingItem, holdingDepartedReport, heldReport]);

  const sections = useMemo(
    () => buildGroupedSections(filteredItems, groupMode),
    [filteredItems, groupMode],
  );

  const orderedItems = useMemo(
    () => sections.flatMap((section) => section.items),
    [sections],
  );
  const unsentWork = useUnsentWork(orderedItems, inbox.pendingAnnotationAgentKeys);

  useEffect(() => {
    if (viewMode === "pending" && typeFilter !== "all" && filteredItems.length === 0 && inbox.items.length > 0) {
      setTypeFilter("all");
    }
  }, [viewMode, typeFilter, filteredItems.length, inbox.items.length]);

  useEffect(() => {
    const targetFingerprint = typeof params.fingerprint === "string" ? params.fingerprint : null;
    const targetServerId = typeof params.serverId === "string" ? params.serverId : null;
    const targetAgentId = typeof params.agentId === "string" ? params.agentId : null;
    const targetCardId = typeof params.cardId === "string" ? params.cardId : null;
    const focusAt = typeof params.focusAt === "string" ? params.focusAt : "";

    if (!targetFingerprint && !targetAgentId && !targetCardId) {
      consumedParamAgentRef.current = null;
    } else {
      const paramKey = `${targetFingerprint ?? ""}:${targetServerId ?? ""}:${targetAgentId ?? ""}:${targetCardId ?? ""}:${focusAt}`;
      if (consumedParamAgentRef.current !== paramKey) {
        const match =
          (targetFingerprint
            ? inbox.items.find((item) => item.fingerprint === targetFingerprint)
            : undefined) ??
          (targetCardId
            ? inbox.items.find(
                (item) =>
                  item.kind === "structured-question" &&
                  item.cardId === targetCardId &&
                  (!targetAgentId || item.agentId === targetAgentId) &&
                  (!targetServerId || item.serverId === targetServerId),
              )
            : undefined) ??
          (targetAgentId && targetServerId
            ? inbox.items.find(
                (item) => item.agentId === targetAgentId && item.serverId === targetServerId,
              )
            : undefined) ??
          (targetAgentId ? inbox.items.find((item) => item.agentId === targetAgentId) : undefined);
        if (match) {
          consumedParamAgentRef.current = paramKey;
          setViewMode("pending");
          setTypeFilter("all");
          setSelectedFingerprint(match.fingerprint);
          return;
        }
        const targetHostSyncing = Boolean(
          targetServerId && inbox.syncingHosts.some((host) => host.serverId === targetServerId),
        );
        if (targetHostSyncing || inbox.isLoading) {
          return;
        }
      }
    }

    if (pendingFocusTarget) {
      const pendingMatch = pendingFocusTarget.cardId
        ? inbox.items.find(
            (item) =>
              item.kind === "structured-question" &&
              item.cardId === pendingFocusTarget.cardId &&
              item.agentId === pendingFocusTarget.agentId &&
              (!pendingFocusTarget.serverId || item.serverId === pendingFocusTarget.serverId),
          )
        : inbox.items.find(
            (item) =>
              item.agentId === pendingFocusTarget.agentId &&
              (!pendingFocusTarget.serverId || item.serverId === pendingFocusTarget.serverId),
          );
      if (pendingMatch) {
        setSelectedFingerprint(pendingMatch.fingerprint);
        setPendingFocusTarget(null);
        return;
      }
    }

    if (orderedItems.length === 0) return;
    if (
      selectedFingerprint &&
      orderedItems.some((item) => item.fingerprint === selectedFingerprint)
    ) {
      return;
    }
    if (shouldHoldAbsentSelectedFingerprint(selectedFingerprint, inbox.syncingHosts)) {
      return;
    }
    setSelectedFingerprint(orderedItems[0]!.fingerprint);
  }, [
    params.fingerprint,
    params.serverId,
    params.agentId,
    params.cardId,
    params.focusAt,
    pendingFocusTarget,
    inbox.items,
    inbox.isLoading,
    inbox.syncingHosts,
    orderedItems,
    selectedFingerprint,
  ]);

  const activeItem = useMemo<InboxItem | null>(() => {
    if (orderedItems.length === 0) return null;
    if (selectedFingerprint) {
      const found = orderedItems.find((item) => item.fingerprint === selectedFingerprint);
      if (found) return found;
    }
    return orderedItems[0] ?? null;
  }, [orderedItems, selectedFingerprint]);

  useEffect(() => {
    if (!activeItem) return;
    if (activeItem.kind === "report") {
      if (
        inbox.items.some((item) => item.fingerprint === activeItem.fingerprint) &&
        heldReport?.fingerprint !== activeItem.fingerprint
      ) {
        setHeldReport(activeItem);
      }
    } else if (heldReport) {
      setHeldReport(null);
    }
  }, [activeItem, heldReport, inbox.items]);

  const activeIndex = activeItem
    ? orderedItems.findIndex((item) => item.fingerprint === activeItem.fingerprint)
    : -1;
  const isReportActive = activeItem?.kind === "report";

  const canSplit =
    supportsAgentChat &&
    !layout.compact &&
    (containerWidth === 0 || containerWidth >= SPLIT_MIN_WIDTH);

  const effectivePaneMode: InboxPaneMode = !supportsAgentChat
    ? "card"
    : layout.compact
      ? paneMode === "chat"
        ? "chat"
        : "card"
      : !canSplit && paneMode === "split"
        ? "card"
        : paneMode;

  const inboxScope = useOptionalActionScope("inbox", {
    active: viewMode === "pending" && !fileTarget,
  });

  useOptionalActionHandler(
    ASK_INBOX_ACTIONS.next,
    () => {
      if (orderedItems.length <= 1) return;
      const nextIndex = activeIndex >= 0 ? (activeIndex + 1) % orderedItems.length : 0;
      const nextItem = orderedItems[nextIndex];
      if (nextItem) setSelectedFingerprint(nextItem.fingerprint);
    },
    { scope: inboxScope, enabled: orderedItems.length > 1 },
  );

  useOptionalActionHandler(
    ASK_INBOX_ACTIONS.prev,
    () => {
      if (orderedItems.length <= 1) return;
      const prevIndex =
        activeIndex >= 0
          ? (activeIndex - 1 + orderedItems.length) % orderedItems.length
          : orderedItems.length - 1;
      const prevItem = orderedItems[prevIndex];
      if (prevItem) setSelectedFingerprint(prevItem.fingerprint);
    },
    { scope: inboxScope, enabled: orderedItems.length > 1 },
  );

  useOptionalActionHandler(
    ASK_INBOX_ACTIONS.toggleChat,
    () => {
      if (!supportsAgentChat || isReportActive) return;
      if (canSplit) {
        setPaneMode((prev) => (prev === "split" ? "chat" : prev === "chat" ? "card" : "split"));
      } else {
        setPaneMode((prev) => (prev === "chat" ? "card" : "chat"));
      }
    },
    {
      scope: inboxScope,
      enabled: supportsAgentChat && orderedItems.length > 0 && !isReportActive,
    },
  );

  useOptionalActionHandler(
    ASK_INBOX_ACTIONS.openAgent,
    () => {
      if (activeItem) openAgentById(activeItem.serverId, activeItem.agentId);
    },
    { scope: inboxScope, enabled: Boolean(activeItem) },
  );

  const openAgentById = (serverId: string, agentId: string) => {
    navigation?.openAgent({ agentId, serverId });
  };

  const handleOpenAgent = (item: InboxItem) => {
    openAgentById(item.serverId, item.agentId);
  };

  const handleOpenItemFile = (item: InboxItem, ref: LinkedFileRef) => {
    setFileTarget({
      ref,
      serverId: item.serverId,
      agentId: item.agentId,
      agentTitle: item.agentTitle,
    });
  };

  const handleOpenHistoryFile = (entry: InboxHistoryEntry, ref: LinkedFileRef) => {
    setFileTarget({
      ref,
      serverId: entry.serverId,
      agentId: entry.agentId,
      agentTitle: entry.title,
    });
  };

  const target = inbox.primaryReturnTarget;
  const navigateHome = useCallback(() => {
    if (target && navigation?.openAgent) {
      navigation.openAgent({ agentId: target.agentId, serverId: target.serverId });
    }
  }, [target, navigation]);

  useLayoutEffect(() => {
    if (returnState !== "pending") return;
    if (viewMode === "pending" && !inbox.items.length && navigation?.openAgent) {
      if (inbox.isFetching) return;
      if (target) {
        setReturnState("opening");
        toast.show(`收件箱已清空，返回 ${target.label}`, { variant: "success" });
        navigateHome();
        return;
      }
    }
    setReturnState("idle");
  }, [returnState, viewMode, inbox.items.length, inbox.isFetching, target, navigation, toast, navigateHome]);

  useEffect(() => {
    if (returnState === "idle") return;
    // Navigation can leave this screen mounted during a transition or on the back stack.
    const delay =
      returnState === "opening" ? RETURN_TRANSITION_MS : HOST_SYNC_SOFT_TIMEOUT_MS + 500;
    const timeout = setTimeout(() => setReturnState("idle"), delay);
    return () => clearTimeout(timeout);
  }, [returnState]);

  const matchesTypeFilter = (candidate: InboxItem, filter: InboxTypeFilter): boolean => {
    if (filter === "all") return true;
    if (filter === "approvals") return candidate.kind === "permission";
    if (filter === "errors") return candidate.kind === "error";
    if (filter === "reports") return candidate.kind === "report";
    return (
      candidate.kind === "structured-question" ||
      candidate.kind === "text-question" ||
      candidate.kind === "native-question"
    );
  };

  const advanceAfterRemoval = (
    item: InboxItem,
    options: { refetchInbox: boolean; allowAutoReturn: boolean },
  ) => {
    const isStillSelected = selectedFingerprintRef.current === item.fingerprint;
    setHeldReport((current) => (current?.fingerprint === item.fingerprint ? null : current));
    setSkippedOrder((prev) => prev.filter((fp) => fp !== item.fingerprint));
    const remainingAll = inbox.items.filter(
      (candidate) => candidate.fingerprint !== item.fingerprint,
    );
    const remainingVisible = orderedItems.filter(
      (candidate) => candidate.fingerprint !== item.fingerprint,
    );
    if (options.refetchInbox) inbox.refetch();
    history.refetch();

    if (!isStillSelected && remainingAll.length > 0) {
      return;
    }

    setMobileListOpen(false);
    if (options.allowAutoReturn) {
      // Recheck the latest unfiltered inbox and live target after the async action.
      setReturnState("pending");
    }
    if (remainingAll.length === 0) {
      setSelectedFingerprint(null);
      return;
    }

    if (remainingVisible.length === 0 && typeFilter !== "all") {
      setTypeFilter("all");
      setSelectedFingerprint(remainingAll[0]?.fingerprint ?? null);
      return;
    }

    const nextItem =
      (item.kind === "report"
        ? remainingVisible.find(
            (candidate) =>
              !(candidate.serverId === item.serverId && candidate.agentId === item.agentId),
          )
        : undefined) ??
      remainingVisible[0] ??
      remainingAll[0] ??
      null;
    if (nextItem && typeFilter !== "all" && !matchesTypeFilter(nextItem, typeFilter)) {
      setTypeFilter("all");
    }
    setSelectedFingerprint(nextItem?.fingerprint ?? null);
  };

  const handleItemCleared = (item: InboxItem) => {
    advanceAfterRemoval(item, { refetchInbox: true, allowAutoReturn: true });
  };

  const handleReportReplied = (item: ReportInboxItem) => {
    markInboxItemAnswered(item.fingerprint);
    const remainingAll = inbox.items.filter(
      (candidate) => candidate.fingerprint !== item.fingerprint,
    );
    if (remainingAll.length > 0 || !target || !navigation?.openAgent) {
      toast.show(`已回复并结清：${item.agentTitle}`, { variant: "success" });
    }
    advanceAfterRemoval(item, { refetchInbox: true, allowAutoReturn: true });
  };

  const handleReportClosed = (item: ReportInboxItem) => {
    advanceAfterRemoval(item, { refetchInbox: false, allowAutoReturn: false });
  };

  const handleReportSuperseded = (successor: InboxItem) => {
    if (typeFilter !== "all" && !matchesTypeFilter(successor, typeFilter)) {
      setTypeFilter("all");
    }
    setHeldReport(successor.kind === "report" ? successor : null);
    setSelectedFingerprint(successor.fingerprint);
  };

  const handleSkip = (item: InboxItem) => {
    setHeldReport((current) => (current?.fingerprint === item.fingerprint ? null : current));
    setSkippedOrder((prev) => [...prev.filter((fp) => fp !== item.fingerprint), item.fingerprint]);
    const nextItem = orderedItems.find((candidate) => candidate.fingerprint !== item.fingerprint);
    if (nextItem) {
      setSelectedFingerprint(nextItem.fingerprint);
    }
  };

  const handleHistoryMarkedUnread = (entry: InboxHistoryEntry) => {
    inbox.refetch();
    history.refetch();
    setViewMode("pending");
    setTypeFilter("all");
    const match = entry.cardId
      ? inbox.items.find(
          (item) =>
            item.kind === "structured-question" &&
            item.cardId === entry.cardId &&
            item.agentId === entry.agentId &&
            item.serverId === entry.serverId,
        )
      : inbox.items.find(
          (item) => item.agentId === entry.agentId && item.serverId === entry.serverId,
        );
    if (match) {
      setSelectedFingerprint(match.fingerprint);
      setPendingFocusTarget(null);
    } else {
      setPendingFocusTarget({
        serverId: entry.serverId,
        agentId: entry.agentId,
        ...(entry.cardId ? { cardId: entry.cardId } : {}),
      });
    }
  };

  const dismissedCount = getDismissedCount();

  const renderQueueRow = (item: InboxItem) => {
    const selected = activeItem?.fingerprint === item.fingerprint;
    const isReport = item.kind === "report";
    const itemHasDraft = unsentWork.has(item.fingerprint);
    const itemIsCached = inbox.hostStates.get(item.serverId)?.isCachedDisplay === true;
    return (
      <Pressable
        key={item.fingerprint}
        accessibilityRole="button"
        accessibilityState={{ selected }}
        onPress={() => {
          setSelectedFingerprint(item.fingerprint);
          setMobileListOpen(false);
        }}
        style={({ pressed }) => ({
          paddingHorizontal: 11,
          paddingVertical: 9,
          borderRadius: 10,
          borderWidth: 1,
          borderColor: selected ? colors.accent : "transparent",
          backgroundColor: selected
            ? colors.surface2
            : pressed
              ? colors.surface2
              : "transparent",
          gap: 3,
        })}
      >
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 6,
          }}
        >
          <Text
            numberOfLines={1}
            style={{
              flex: 1,
              color: colors.foreground,
              fontSize: type.sm,
              fontWeight: selected ? "600" : "500",
            }}
          >
            {item.agentTitle}
          </Text>
          {item.askedAt > 0 ? (
            <Text style={{ color: colors.foregroundMuted, fontSize: type.badge}}>
              {formatShortWait(item.askedAt, nowMs)}
            </Text>
          ) : null}
        </View>
        <Text
          numberOfLines={1}
          style={{ color: colors.foregroundMuted, fontSize: type.caption, lineHeight: type.lineHeight(type.caption, 1.45)}}
        >
          {previewRowSubtitle(item)}
        </Text>
        <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 5, marginTop: 2 }}>
          {groupMode !== "project" ? (
            <View
              style={{
                paddingHorizontal: 5,
                paddingVertical: 1,
                borderRadius: 4,
                backgroundColor: colors.surface0,
              }}
            >
              <Text style={{ color: colors.foreground, fontSize: type.badge, fontWeight: "600" }}>
                {item.projectLabel}
              </Text>
            </View>
          ) : null}
          {groupMode !== "host" ? (
            <View
              style={{
                paddingHorizontal: 5,
                paddingVertical: 1,
                borderRadius: 4,
                backgroundColor: colors.surface0,
              }}
            >
              <Text style={{ color: colors.foregroundMuted, fontSize: type.badge, fontWeight: "600" }}>
                {item.hostLabel}
              </Text>
            </View>
          ) : null}
          {item.isBot ? (
            <Text style={{ color: colors.accent, fontSize: type.badge, fontWeight: "600" }}>Bot</Text>
          ) : null}
          {itemIsCached ? (
            <View
              testID={`inbox-queue-cache-badge-${item.agentId}`}
              style={{
                paddingHorizontal: 5,
                paddingVertical: 1,
                borderRadius: 4,
                borderWidth: 1,
                borderColor: colors.border,
                backgroundColor: colors.surface0,
              }}
            >
              <Text style={{ color: colors.foregroundMuted, fontSize: type.badge, fontWeight: "600" }}>
                缓存
              </Text>
            </View>
          ) : null}
          {itemHasDraft ? (
            <View
              testID={`inbox-queue-draft-badge-${item.agentId}`}
              style={{
                paddingHorizontal: 5,
                paddingVertical: 1,
                borderRadius: 4,
                borderWidth: 1,
                borderColor: colors.accent,
                backgroundColor: colors.surface0,
              }}
            >
              <Text style={{ color: colors.accent, fontSize: type.badge, fontWeight: "700" }}>草稿</Text>
            </View>
          ) : null}
          {item.kind === "permission" ? (
            <Text style={{ color: colors.statusWarning, fontSize: type.badge, fontWeight: "700" }}>审批</Text>
          ) : item.kind === "error" ? (
            <Text style={{ color: colors.statusDanger, fontSize: type.badge, fontWeight: "700" }}>出错</Text>
          ) : isReport ? (
            <Text style={{ color: colors.accent, fontSize: type.badge, fontWeight: "600" }}>汇报</Text>
          ) : item.kind === "structured-question" ? (
            <Text style={{ color: colors.accent, fontSize: type.badge, fontWeight: "600" }}>
              {item.questions.length > 1 ? `卡片 ${item.questions.length} 题` : "卡片"}
            </Text>
          ) : item.kind === "native-question" ? (
            <Text style={{ color: colors.accent, fontSize: type.badge, fontWeight: "600" }}>原生</Text>
          ) : item.questions.length > 1 ? (
            <Text style={{ color: colors.foregroundMuted, fontSize: type.badge}}>
              {item.questions.length} 题
            </Text>
          ) : null}
        </View>
      </Pressable>
    );
  };

  const renderSectionList = () => (
    <>
      {sections.map((section) => (
        <View key={section.key} style={{ gap: 4, marginBottom: section.label ? 8 : 0 }}>
          {section.label ? (
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                paddingHorizontal: 8,
                paddingTop: 4,
                paddingBottom: 2,
              }}
            >
              <Text
                numberOfLines={1}
                style={{
                  color: colors.foregroundMuted,
                  fontSize: type.badge,
                  fontWeight: "700",
                }}
              >
                {section.label}
              </Text>
              <Text style={{ color: colors.foregroundMuted, fontSize: type.badge}}>
                {section.items.length}
              </Text>
            </View>
          ) : null}
          {section.items.map(renderQueueRow)}
        </View>
      ))}
    </>
  );

  const groupOptions: Array<{ id: InboxGroupMode; label: string }> = [
    { id: "project", label: "按项目" },
    { id: "host", label: "按主机" },
    { id: "time", label: "按时间" },
  ];

  const historyGroupOptions: Array<{ id: HistoryGroupMode; label: string }> = [
    { id: "time", label: "按时间" },
    { id: "project", label: "按项目" },
    { id: "host", label: "按主机" },
  ];

  const historyCounts = useMemo(
    () => countHistoryTypes(history.entries),
    [history.entries],
  );

  const historyFilterOptions: Array<{ id: HistoryTypeFilter; label: string; count: number }> = [
    { id: "all", label: "全部", count: historyCounts.all },
    ...(historyCounts.questions > 0 || historyTypeFilter === "questions"
      ? [{ id: "questions" as const, label: "问答", count: historyCounts.questions }]
      : []),
    ...(historyCounts.approvals > 0 || historyTypeFilter === "approvals"
      ? [{ id: "approvals" as const, label: "审批", count: historyCounts.approvals }]
      : []),
    ...(historyCounts.reports > 0 || historyTypeFilter === "reports"
      ? [{ id: "reports" as const, label: "汇报", count: historyCounts.reports }]
      : []),
    ...(historyCounts.errors > 0 || historyTypeFilter === "errors"
      ? [{ id: "errors" as const, label: "出错", count: historyCounts.errors }]
      : []),
    ...(historyCounts.dismissed > 0 || historyTypeFilter === "dismissed"
      ? [{ id: "dismissed" as const, label: "已忽略", count: historyCounts.dismissed }]
      : []),
  ];

  const activeCategories = [
    approvalCount,
    errorCount,
    questionCount,
    reportCount,
  ].filter((c) => c > 0).length;

  const filterOptions: Array<{ id: InboxTypeFilter; label: string; count: number }> = [
    { id: "all", label: "全部", count: inbox.items.length },
    ...(approvalCount > 0 ? [{ id: "approvals" as const, label: "审批", count: approvalCount }] : []),
    ...(errorCount > 0 ? [{ id: "errors" as const, label: "出错", count: errorCount }] : []),
    ...(questionCount > 0 ? [{ id: "questions" as const, label: "待答", count: questionCount }] : []),
    ...(reportCount > 0 ? [{ id: "reports" as const, label: "汇报", count: reportCount }] : []),
  ];

  const activeHostState: DerivedHostState | undefined = activeItem
    ? inbox.hostStates.get(activeItem.serverId)
    : undefined;
  const activeItemOfflineNotice =
    activeItem && activeHostState?.isCachedDisplay && !activeHostState.canMutate
      ? `${activeHostState.label} 当前${
          activeHostState.status === "connecting" || activeHostState.status === "idle"
            ? "正在连接"
            : "离线"
        }，以下为本地缓存；草稿会自动保留，待主机上线后再提交。`
      : null;

  const renderReportPane = (item: ReportInboxItem, isCompactPane: boolean) => (
    <ReportPane
      item={item}
      departed={holdingDepartedReport && heldReport?.fingerprint === item.fingerprint}
      successor={holdingDepartedReport && heldReport?.fingerprint === item.fingerprint ? reportSuccessor : null}
      hostState={inbox.hostStates.get(item.serverId)}
      theme={theme}
      compact={isCompactPane}
      hasNext={orderedItems.length > 1}
      nowMs={nowMs}
      onOpenAgent={() => handleOpenAgent(item)}
      onHandled={handleItemCleared}
      onReplied={handleReportReplied}
      onClosed={handleReportClosed}
      onSuperseded={handleReportSuperseded}
      onSkip={handleSkip}
    />
  );

  const renderActionCard = (
    item: Exclude<InboxItem, ReportInboxItem>,
    isCompactCard: boolean,
  ) => {
    const onBusyChange = (busy: boolean) => {
      setProcessingItem((current) => busy ? item : current?.fingerprint === item.fingerprint ? null : current);
    };
    const cardBody =
      item.kind === "permission" ? (
        <PermissionCard
          item={item}
          theme={theme}
          compact={isCompactCard}
          hasNext={orderedItems.length > 1}
          onOpenAgent={handleOpenAgent}
          onHandled={handleItemCleared}
          onBusyChange={onBusyChange}
          onSkip={handleSkip}
        />
      ) : item.kind === "error" ? (
        <ErrorCard
          item={item}
          theme={theme}
          compact={isCompactCard}
          hasNext={orderedItems.length > 1}
          onOpenAgent={handleOpenAgent}
          onHandled={handleItemCleared}
          onBusyChange={onBusyChange}
          onSkip={handleSkip}
        />
      ) : (
        <QuestionCard
          item={item}
          theme={theme}
          compact={isCompactCard}
          hasNext={orderedItems.length > 1}
          onOpenAgent={handleOpenAgent}
          onOpenFile={(ref) => handleOpenItemFile(item, ref)}
          onAnsweredOrStale={handleItemCleared}
          onBusyChange={onBusyChange}
          onSkip={handleSkip}
        />
      );

    if (!activeItemOfflineNotice) return cardBody;
    return (
      <View style={{ flex: 1, minHeight: 0 }}>
        <View
          testID="inbox-cached-host-notice"
          style={{
            paddingHorizontal: isCompactCard ? 14 : 20,
            paddingVertical: 7,
            borderBottomWidth: 1,
            borderBottomColor: colors.border,
            backgroundColor: colors.surface1,
            flexDirection: "row",
            alignItems: "center",
            gap: 6,
          }}
        >
          <Icon name="Clock" size={13} color={colors.foregroundMuted} />
          <Text style={{ color: colors.foregroundMuted, fontSize: type.caption, flex: 1, lineHeight: type.lineHeight(type.caption, 1.45)}}>
            {activeItemOfflineNotice}
          </Text>
        </View>
        <View style={{ flex: 1, minHeight: 0 }}>{cardBody}</View>
      </View>
    );
  };

  const paneModeOptions: Array<{ id: InboxPaneMode; label: string; icon: "Columns2" | "LayoutList" | "MessageSquare" }> =
    canSplit
      ? [
          { id: "split", label: "分屏", icon: "Columns2" },
          { id: "card", label: "卡片", icon: "LayoutList" },
          { id: "chat", label: "对话", icon: "MessageSquare" },
        ]
      : [
          { id: "card", label: "卡片", icon: "LayoutList" },
          { id: "chat", label: "对话", icon: "MessageSquare" },
        ];

  const isRefreshing =
    viewMode === "history" ? history.isFetching : !inbox.canRefreshOnlineHosts && inbox.isFetching;
  const statusBannerParts = [
    ...inbox.hostIssues.map(formatHostIssueLabel),
    ...(!inbox.isLoading ? inbox.syncingHosts.map(formatSyncingHostNotice) : []),
  ];
  const hasHostIssues = inbox.hostIssues.length > 0;
  const isJumpingToAgent = Boolean(
    typeof params.jumpAgentId === "string" && params.jumpAgentId && navigation?.openAgent,
  );

  if (isJumpingToAgent) {
    return <View style={{ flex: 1, backgroundColor: colors.surface0 }} />;
  }

  return (
    <View
      onLayout={(event) => {
        const nextWidth = Math.round(event.nativeEvent.layout.width);
        if (nextWidth > 0 && nextWidth !== containerWidth) {
          setContainerWidth(nextWidth);
        }
      }}
      style={{ flex: 1, minHeight: 0, backgroundColor: colors.surface0 }}
    >
      <NativeDeviceDraftBridge />
      {(() => {
        const showPendingFilters =
          viewMode === "pending" && inbox.items.length > 0 && activeCategories > 1;
        const showPaneModeSwitch =
          viewMode === "pending" && orderedItems.length > 0 && supportsAgentChat && !isReportActive;
        const showPendingGroupSwitch =
          viewMode === "pending" &&
          inbox.items.length > 0 &&
          !(layout.compact && (effectivePaneMode === "chat" || isReportActive));

        const viewModeToggle = (
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              borderRadius: 8,
              borderWidth: 1,
              borderColor: colors.border,
              backgroundColor: colors.surface0,
              padding: 2,
              gap: 2,
            }}
          >
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ selected: viewMode === "pending" }}
              onPress={() => setViewMode("pending")}
              style={{
                paddingHorizontal: 10,
                paddingVertical: 4,
                borderRadius: 6,
                backgroundColor: viewMode === "pending" ? colors.accent : "transparent",
                flexDirection: "row",
                alignItems: "center",
                gap: 5,
              }}
            >
              <Text
                style={{
                  color: viewMode === "pending" ? colors.accentForeground : colors.foregroundMuted,
                  fontSize: type.sm,
                  fontWeight: "600",
                }}
              >
                待处理{inbox.items.length > 0 ? ` ${inbox.items.length}` : ""}
              </Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ selected: viewMode === "history" }}
              onPress={() => setViewMode("history")}
              style={{
                paddingHorizontal: 10,
                paddingVertical: 4,
                borderRadius: 6,
                backgroundColor: viewMode === "history" ? colors.accent : "transparent",
                flexDirection: "row",
                alignItems: "center",
                gap: 5,
              }}
            >
              <Icon
                name="History"
                size={13}
                color={viewMode === "history" ? colors.accentForeground : colors.foregroundMuted}
              />
              <Text
                style={{
                  color: viewMode === "history" ? colors.accentForeground : colors.foregroundMuted,
                  fontSize: type.sm,
                  fontWeight: "600",
                }}
              >
                历史{history.entries.length > 0 ? ` ${history.entries.length}` : ""}
              </Text>
            </Pressable>
          </View>
        );

        const pendingFilterPills = showPendingFilters ? (
          <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
            {filterOptions.map((tab) => {
              const active = typeFilter === tab.id;
              return (
                <Pressable
                  key={tab.id}
                  accessibilityRole="button"
                  accessibilityState={{ selected: active }}
                  onPress={() => setTypeFilter(tab.id)}
                  style={{
                    paddingHorizontal: 8,
                    paddingVertical: 3,
                    borderRadius: 6,
                    backgroundColor: active ? colors.surface2 : "transparent",
                    borderWidth: 1,
                    borderColor: active ? colors.accent : colors.border,
                  }}
                >
                  <Text
                    style={{
                      color: active ? colors.foreground : colors.foregroundMuted,
                      fontSize: type.caption,
                      fontWeight: "600",
                    }}
                  >
                    {tab.label} {tab.count}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        ) : null;

        const paneModeSwitch = showPaneModeSwitch ? (
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              borderRadius: 7,
              borderWidth: 1,
              borderColor: colors.border,
              backgroundColor: colors.surface0,
              padding: 2,
              gap: 2,
            }}
          >
            {paneModeOptions.map((opt) => {
              const active = effectivePaneMode === opt.id;
              return (
                <Pressable
                  key={opt.id}
                  accessibilityRole="button"
                  accessibilityState={{ selected: active }}
                  onPress={() => setPaneMode(opt.id)}
                  style={{
                    paddingHorizontal: 8,
                    paddingVertical: 3,
                    borderRadius: 5,
                    backgroundColor: active ? colors.surface2 : "transparent",
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 4,
                  }}
                >
                  <Icon
                    name={opt.icon}
                    size={12}
                    color={active ? colors.accent : colors.foregroundMuted}
                  />
                  <Text
                    style={{
                      color: active ? colors.foreground : colors.foregroundMuted,
                      fontSize: type.badge,
                      fontWeight: active ? "600" : "500",
                    }}
                  >
                    {opt.label}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        ) : null;

        const pendingGroupSwitch = showPendingGroupSwitch ? (
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              borderRadius: 7,
              borderWidth: 1,
              borderColor: colors.border,
              backgroundColor: colors.surface0,
              padding: 2,
              gap: 2,
            }}
          >
            {groupOptions.map((opt) => {
              const active = groupMode === opt.id;
              return (
                <Pressable
                  key={opt.id}
                  accessibilityRole="button"
                  accessibilityState={{ selected: active }}
                  onPress={() => setGroupMode(opt.id)}
                  style={{
                    paddingHorizontal: 8,
                    paddingVertical: 3,
                    borderRadius: 5,
                    backgroundColor: active ? colors.surface2 : "transparent",
                  }}
                >
                  <Text
                    style={{
                      color: active ? colors.foreground : colors.foregroundMuted,
                      fontSize: type.badge,
                      fontWeight: active ? "600" : "500",
                    }}
                  >
                    {opt.label}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        ) : null;

        const utilityActions = (
          <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
            {viewMode === "pending" && dismissedCount > 0 ? (
              <Pressable
                accessibilityRole="button"
                onPress={() => clearDismissedItems()}
                style={{
                  minHeight: 32,
                  paddingHorizontal: 8,
                  justifyContent: "center",
                }}
              >
                <Text style={{ color: colors.foregroundMuted, fontSize: type.caption }}>
                  恢复已忽略 ({dismissedCount})
                </Text>
              </Pressable>
            ) : null}

            <Pressable
              accessibilityRole="button"
              accessibilityLabel={viewMode === "history" ? "刷新历史" : "刷新收件箱"}
              disabled={isRefreshing}
              onPress={() => {
                if (viewMode === "history") {
                  history.refetch();
                } else {
                  inbox.refetch();
                }
              }}
              style={({ pressed }) => ({
                minHeight: 32,
                minWidth: 32,
                paddingHorizontal: 8,
                borderRadius: 8,
                backgroundColor: pressed ? colors.surface2 : "transparent",
                alignItems: "center",
                justifyContent: "center",
                opacity: isRefreshing ? 0.5 : 1,
              })}
            >
              <Icon name="RefreshCw" size={15} color={colors.foregroundMuted} />
            </Pressable>
          </View>
        );

        if (layout.compact) {
          const hasSecondaryStrip =
            showPendingFilters || showPaneModeSwitch || showPendingGroupSwitch;
          return (
            <View
              style={{
                paddingHorizontal: 14,
                paddingVertical: 8,
                borderBottomWidth: 1,
                borderBottomColor: colors.border,
                backgroundColor: colors.surface1,
                gap: 8,
              }}
            >
              <View
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 8,
                }}
              >
                {viewModeToggle}
                {utilityActions}
              </View>
              {hasSecondaryStrip ? (
                <ScrollView
                  horizontal
                  showsHorizontalScrollIndicator={false}
                  contentContainerStyle={{ flexDirection: "row", alignItems: "center", gap: 8 }}
                >
                  {pendingFilterPills}
                  {paneModeSwitch}
                  {pendingGroupSwitch}
                </ScrollView>
              ) : null}
            </View>
          );
        }

        return (
          <View
            style={{
              paddingHorizontal: 20,
              paddingVertical: 10,
              borderBottomWidth: 1,
              borderBottomColor: colors.border,
              backgroundColor: colors.surface1,
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              flexWrap: "wrap",
              gap: 10,
            }}
          >
            <View style={{ flexDirection: "row", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
              {viewModeToggle}
              {pendingFilterPills}
              {viewMode === "history" &&
              history.entries.length > 0 &&
              historyFilterOptions.length > 1 ? (
                <View style={{ flexDirection: "row", alignItems: "center", gap: 4, flexWrap: "wrap" }}>
                  {historyFilterOptions.map((tab) => {
                    const active = historyTypeFilter === tab.id;
                    return (
                      <View
                        key={tab.id}
                        style={{ flexDirection: "row", alignItems: "center", gap: 4 }}
                      >
                        {tab.id === "dismissed" ? (
                          <View
                            style={{
                              width: 1,
                              height: 14,
                              backgroundColor: colors.border,
                              marginHorizontal: 3,
                            }}
                          />
                        ) : null}
                        <Pressable
                          accessibilityRole="button"
                          accessibilityState={{ selected: active }}
                          testID={`inbox-history-filter-${tab.id}`}
                          onPress={() => setHistoryTypeFilter(tab.id)}
                          style={{
                            paddingHorizontal: 8,
                            paddingVertical: 3,
                            borderRadius: 6,
                            backgroundColor: active ? colors.surface2 : "transparent",
                            borderWidth: 1,
                            borderColor: active ? colors.accent : colors.border,
                          }}
                        >
                          <Text
                            style={{
                              color: active ? colors.foreground : colors.foregroundMuted,
                              fontSize: type.caption,
                              fontWeight: "600",
                              fontVariant: ["tabular-nums"],
                            }}
                          >
                            {tab.label} {tab.count}
                          </Text>
                        </Pressable>
                      </View>
                    );
                  })}
                </View>
              ) : null}
            </View>

            <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              {paneModeSwitch}
              {pendingGroupSwitch}
              {viewMode === "history" && history.entries.length > 0 ? (
                <View
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    borderRadius: 7,
                    borderWidth: 1,
                    borderColor: colors.border,
                    backgroundColor: colors.surface0,
                    padding: 2,
                    gap: 2,
                  }}
                >
                  {historyGroupOptions.map((opt) => {
                    const active = historyGroupMode === opt.id;
                    return (
                      <Pressable
                        key={opt.id}
                        accessibilityRole="button"
                        accessibilityState={{ selected: active }}
                        testID={`inbox-history-group-${opt.id}`}
                        onPress={() => setHistoryGroupMode(opt.id)}
                        style={{
                          paddingHorizontal: 8,
                          paddingVertical: 3,
                          borderRadius: 5,
                          backgroundColor: active ? colors.surface2 : "transparent",
                        }}
                      >
                        <Text
                          style={{
                            color: active ? colors.foreground : colors.foregroundMuted,
                            fontSize: type.badge,
                            fontWeight: active ? "600" : "500",
                          }}
                        >
                          {opt.label}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              ) : null}
              {utilityActions}
            </View>
          </View>
        );
      })()}

      {statusBannerParts.length > 0 ? (
        <View
          testID="inbox-host-status-banner"
          style={{
            paddingHorizontal: layout.compact ? 14 : 20,
            paddingVertical: 8,
            borderBottomWidth: 1,
            borderBottomColor: colors.border,
            backgroundColor: colors.surface1,
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
          }}
        >
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flex: 1 }}>
            <Icon
              name={hasHostIssues ? "AlertTriangle" : "Clock"}
              size={13}
              color={hasHostIssues ? colors.statusWarning : colors.foregroundMuted}
            />
            <Text
              style={{
                color: hasHostIssues ? colors.statusWarning : colors.foregroundMuted,
                fontSize: type.caption,
                flex: 1,
              }}
            >
              {statusBannerParts.join(" · ")}
            </Text>
          </View>
          {hasHostIssues ? (
            <Pressable accessibilityRole="button" onPress={() => inbox.refetch()}>
              <Text style={{ color: colors.accent, fontSize: type.caption, fontWeight: "600" }}>重试</Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}

      {viewMode === "history" ? (
        <HistoryView
          entries={history.entries}
          isLoading={history.isLoading}
          groupMode={historyGroupMode}
          typeFilter={historyTypeFilter}
          filterOptions={historyFilterOptions}
          groupOptions={historyGroupOptions}
          onChangeGroupMode={setHistoryGroupMode}
          onChangeTypeFilter={setHistoryTypeFilter}
          theme={theme}
          compact={layout.compact}
          onResetFilters={() => setHistoryTypeFilter("all")}
          onOpenAgent={openAgentById}
          onOpenFile={handleOpenHistoryFile}
          onMarkedUnread={handleHistoryMarkedUnread}
        />
      ) : (inbox.isLoading || returnState !== "idle" || inbox.items.length > 0) && orderedItems.length === 0 ? (
        <View style={{ flex: 1, alignItems: "center", justifyContent: "center" }}>
          <Loading />
        </View>
      ) : orderedItems.length === 0 ? (
        <View
          style={{
            flex: 1,
            alignItems: "center",
            justifyContent: "center",
            padding: 32,
            gap: 12,
          }}
        >
          <Icon name="CheckCircle2" size={32} color={colors.statusSuccess} />
          <Text style={{ color: colors.foreground, fontSize: type.lg, fontWeight: "600" }}>
            全部已处理
          </Text>
          <Text style={{ color: colors.foregroundMuted, fontSize: type.base}}>
            没有等待回复的提问或未读定时汇报
          </Text>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 10, marginTop: 4 }}>
            <Pressable
              accessibilityRole="button"
              onPress={() => setViewMode("history")}
              style={({ pressed }) => ({
                minHeight: 38,
                paddingHorizontal: 14,
                borderRadius: 8,
                borderWidth: 1,
                borderColor: colors.border,
                backgroundColor: pressed ? colors.surface2 : colors.surface1,
                flexDirection: "row",
                alignItems: "center",
                gap: 6,
              })}
            >
              <Icon name="History" size={14} color={colors.foreground} />
              <Text style={{ color: colors.foreground, fontSize: type.sm, fontWeight: "500" }}>
                查看历史记录
              </Text>
            </Pressable>
            {target && navigation?.openAgent ? (
              <Pressable
                accessibilityRole="button"
                onPress={navigateHome}
                style={({ pressed }) => ({
                  minHeight: 38,
                  paddingHorizontal: 14,
                  borderRadius: 8,
                  borderWidth: 1,
                  borderColor: colors.border,
                  backgroundColor: pressed ? colors.surface2 : colors.surface1,
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 6,
                })}
              >
                <Icon name="Home" size={14} color={colors.foreground} />
                <Text style={{ color: colors.foreground, fontSize: type.sm, fontWeight: "500" }}>
                  返回 {target.label}
                </Text>
              </Pressable>
            ) : null}
          </View>
        </View>
      ) : layout.compact ? (
        <View style={{ flex: 1, minHeight: 0 }}>
          {orderedItems.length > 1 ? (
            <View
              style={{
                borderBottomWidth: 1,
                borderBottomColor: colors.border,
                backgroundColor: colors.surface1,
              }}
            >
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ expanded: mobileListOpen }}
                onPress={() => setMobileListOpen((prev) => !prev)}
                style={{
                  minHeight: 42,
                  paddingHorizontal: 14,
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                }}
              >
                <Text style={{ color: colors.foregroundMuted, fontSize: type.sm, fontWeight: "500" }}>
                  第 {activeIndex + 1} / {orderedItems.length} 条
                  {activeItem ? ` · ${activeItem.projectLabel}` : ""}
                </Text>
                <Icon
                  name={mobileListOpen ? "ChevronUp" : "ChevronDown"}
                  size={15}
                  color={colors.foregroundMuted}
                />
              </Pressable>
              {mobileListOpen ? (
                <ScrollView
                  style={{ maxHeight: 240 }}
                  contentContainerStyle={{ padding: 8, gap: 4 }}
                >
                  {renderSectionList()}
                </ScrollView>
              ) : null}
            </View>
          ) : null}

          {activeItem ? (
            activeItem.kind === "report" ? (
              renderReportPane(activeItem, true)
            ) : effectivePaneMode === "chat" ? (
              <LiveChatPane
                agentId={activeItem.agentId}
                serverId={activeItem.serverId}
                hostLabel={activeItem.hostLabel}
                title={activeItem.agentTitle}
                provider={activeItem.provider}
                preferredCardId={activeItem.kind === "structured-question" ? activeItem.cardId : null}
                onSelectCard={(cardId) =>
                  setSelectedFingerprint(
                    buildStructuredCardFingerprint(activeItem.serverId, activeItem.agentId, cardId),
                  )
                }
                theme={theme}
                compact
                composerMode="none"
                headerActions={
                  <Pressable
                    accessibilityRole="button"
                    onPress={() => setPaneMode("card")}
                    style={({ pressed }) => ({
                      minHeight: 30,
                      paddingHorizontal: 9,
                      borderRadius: 7,
                      borderWidth: 1,
                      borderColor: colors.border,
                      backgroundColor: pressed ? colors.surface2 : colors.surface0,
                      alignItems: "center",
                      justifyContent: "center",
                    })}
                  >
                    <Text style={{ color: colors.foreground, fontSize: type.caption, fontWeight: "500" }}>
                      切回卡片
                    </Text>
                  </Pressable>
                }
                onOpenAgent={() => handleOpenAgent(activeItem)}
              />
            ) : (
              renderActionCard(activeItem, true)
            )
          ) : null}
        </View>
      ) : (
        <View style={{ flex: 1, minHeight: 0, flexDirection: "row" }}>
          <View
            style={{
              width: !isReportActive && effectivePaneMode === "split" ? 248 : 276,
              borderRightWidth: 1,
              borderRightColor: colors.border,
              backgroundColor: colors.surface1,
            }}
          >
            <ScrollView contentContainerStyle={{ padding: 10, gap: 4 }}>
              {renderSectionList()}
            </ScrollView>
          </View>

          {activeItem ? (
            activeItem.kind === "report" ? (
              <View style={{ flex: 1, minHeight: 0 }}>
                {renderReportPane(activeItem, false)}
              </View>
            ) : effectivePaneMode === "split" ? (
              <View style={{ flex: 1, minHeight: 0, flexDirection: "row" }}>
                <View style={{ flex: 1, minWidth: 340, minHeight: 0 }}>
                  {renderActionCard(activeItem, true)}
                </View>
                <View
                  style={{
                    flex: 1.12,
                    minWidth: 360,
                    minHeight: 0,
                    borderLeftWidth: 1,
                    borderLeftColor: colors.border,
                  }}
                >
                  <LiveChatPane
                    agentId={activeItem.agentId}
                    serverId={activeItem.serverId}
                    hostLabel={activeItem.hostLabel}
                    preferredCardId={activeItem.kind === "structured-question" ? activeItem.cardId : null}
                    onSelectCard={(cardId) =>
                      setSelectedFingerprint(
                        buildStructuredCardFingerprint(
                          activeItem.serverId,
                          activeItem.agentId,
                          cardId,
                        ),
                      )
                    }
                    theme={theme}
                    compact={false}
                    composerMode="none"
                    headerActions={
                      <>
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel="放大实时对话"
                          onPress={() => setPaneMode("chat")}
                          style={({ pressed }) => ({
                            width: 30,
                            height: 30,
                            borderRadius: 7,
                            borderWidth: 1,
                            borderColor: colors.border,
                            backgroundColor: pressed ? colors.surface2 : colors.surface0,
                            alignItems: "center",
                            justifyContent: "center",
                          })}
                        >
                          <Icon name="Maximize2" size={12} color={colors.foregroundMuted} />
                        </Pressable>
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel="收起实时对话"
                          onPress={() => setPaneMode("card")}
                          style={({ pressed }) => ({
                            width: 30,
                            height: 30,
                            borderRadius: 7,
                            borderWidth: 1,
                            borderColor: colors.border,
                            backgroundColor: pressed ? colors.surface2 : colors.surface0,
                            alignItems: "center",
                            justifyContent: "center",
                          })}
                        >
                          <Icon name="PanelRightClose" size={13} color={colors.foregroundMuted} />
                        </Pressable>
                      </>
                    }
                    onOpenAgent={() => handleOpenAgent(activeItem)}
                  />
                </View>
              </View>
            ) : effectivePaneMode === "chat" ? (
              <View style={{ flex: 1, minHeight: 0 }}>
                <LiveChatPane
                  agentId={activeItem.agentId}
                  serverId={activeItem.serverId}
                  hostLabel={activeItem.hostLabel}
                  title={activeItem.agentTitle}
                  provider={activeItem.provider}
                  preferredCardId={activeItem.kind === "structured-question" ? activeItem.cardId : null}
                  onSelectCard={(cardId) =>
                    setSelectedFingerprint(
                      buildStructuredCardFingerprint(
                        activeItem.serverId,
                        activeItem.agentId,
                        cardId,
                      ),
                    )
                  }
                  theme={theme}
                  compact={false}
                  composerMode="all"
                  headerActions={
                    <>
                      {orderedItems.length > 1 ? (
                        <Pressable
                          accessibilityRole="button"
                          onPress={() => handleSkip(activeItem)}
                          style={({ pressed }) => ({
                            minHeight: 30,
                            paddingHorizontal: 9,
                            borderRadius: 7,
                            borderWidth: 1,
                            borderColor: colors.border,
                            backgroundColor: pressed ? colors.surface2 : colors.surface0,
                            alignItems: "center",
                            justifyContent: "center",
                          })}
                        >
                          <Text style={{ color: colors.foregroundMuted, fontSize: type.caption, fontWeight: "500" }}>
                            跳过
                          </Text>
                        </Pressable>
                      ) : null}
                      <Pressable
                        accessibilityRole="button"
                        onPress={() => setPaneMode(canSplit ? "split" : "card")}
                        style={({ pressed }) => ({
                          minHeight: 30,
                          paddingHorizontal: 9,
                          borderRadius: 7,
                          borderWidth: 1,
                          borderColor: colors.border,
                          backgroundColor: pressed ? colors.surface2 : colors.surface0,
                          alignItems: "center",
                          justifyContent: "center",
                        })}
                      >
                        <Text style={{ color: colors.foreground, fontSize: type.caption, fontWeight: "500" }}>
                          {canSplit ? "切回分屏" : "切回卡片"}
                        </Text>
                      </Pressable>
                    </>
                  }
                  onOpenAgent={() => handleOpenAgent(activeItem)}
                />
              </View>
            ) : (
              <View style={{ flex: 1, minHeight: 0 }}>
                {renderActionCard(activeItem, false)}
              </View>
            )
          ) : (
            <View style={{ flex: 1, minHeight: 0 }} />
          )}
        </View>
      )}

      <FilePreviewModal
        target={fileTarget}
        theme={theme}
        onClose={() => setFileTarget(null)}
        onOpenFile={(ref) => {
          if (!fileTarget) return;
          setFileTarget({ ...fileTarget, ref });
        }}
        onOpenAgent={openAgentById}
      />
    </View>
  );
}
