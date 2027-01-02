import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { Icon, Loading, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { pickPrimary } from "../shared/bot-identity";
import { countHistoryTypes } from "../shared/history";
import {
  findInboxItem,
  noticePresentation,
  resolveEntryParamViewMode,
  resolveInboxNotice,
  type InboxNotice,
} from "../shared/inbox-navigation";
import { summarizeQuestionTitle } from "../shared/question-parser";
import { stripQuestionNumberPrefix } from "../shared/question-prefix";
import { isRateLimitHistoryEntry } from "../shared/recovery-contract";
import { summarizeGoalConfirmCard } from "../shared/goal-confirm";
import { summarizeSecretRequest } from "../shared/secret-request";
import type {
  HistoryGroupMode,
  HistoryTypeFilter,
  InboxGroupMode,
  InboxHistoryEntry,
  InboxItem,
  InboxTypeFilter,
  InboxViewMode,
  LinkedFileRef,
  PrimaryReturnTarget,
} from "../shared/types";
import { useCrossHostBots } from "./bot-data";
import { useBotOwnership } from "./bot-hooks";
import {
  autoFollowBotKey,
  getPendingBotNavigation,
  invalidateBotNavigation,
} from "./bot-store";
import {
  HOST_SYNC_SOFT_TIMEOUT_MS,
  shouldHoldAbsentSelectedFingerprint,
} from "./cross-host-store";
import { getInboxViewState, setInboxViewState } from "./draft-store";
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
  type CrossHostInboxState,
} from "./inbox-data";
import { InboxItemPane } from "./inbox-item-pane";
import { isHostLiveForChat } from "./inbox-pane-header";
import { isAgentChatSupported } from "./live-chat-pane";
import { NativeDeviceDraftBridge } from "./native-draft-bridge";
import { NotificationStatus, useNotificationFocus } from "./notification-focus";
import { useCrossHostOverview } from "./overview-store";
import { ProjectsOverviewView } from "./projects-overview-view";
import { refreshOverviewOnConnectedHosts } from "./rpc-bridge";
import { buildStructuredCardFingerprint } from "../shared/drafts";
import { accentTextColor, formatShortWait, typeScale } from "./theme";
import { useUnsentWork } from "./unsent-work";

const RETURN_TRANSITION_MS = 600;
let lastConsumedEntryNavKey: string | null = null;

interface ItemSection {
  key: string;
  label: string;
  order: number;
  items: InboxItem[];
}

function previewRowSubtitle(item: InboxItem): string {
  if (item.kind === "secret-request") {
    return summarizeSecretRequest(item.request);
  }
  if (item.kind === "goal-confirm") {
    return summarizeGoalConfirmCard(item.card);
  }
  if (item.kind === "report") {
    return item.summary || "定时汇总待阅";
  }
  if (item.kind === "permission") {
    return item.description || item.inputPreview || item.requestTitle;
  }
  if (item.kind === "error") {
    return item.errorMessage;
  }
  const firstQuestion = item.questions[0];
  return summarizeQuestionTitle(
    firstQuestion
      ? stripQuestionNumberPrefix(firstQuestion.title, firstQuestion.number)
      : "待回复",
  );
}

function matchesTypeFilter(candidate: InboxItem, filter: InboxTypeFilter): boolean {
  if (filter === "all") return true;
  if (filter === "secrets") return candidate.kind === "secret-request";
  if (filter === "approvals") return candidate.kind === "permission";
  if (filter === "errors") return candidate.kind === "error";
  if (filter === "reports") return candidate.kind === "report";
  return (
    candidate.kind === "structured-question" ||
    candidate.kind === "text-question" ||
    candidate.kind === "native-question" ||
    candidate.kind === "goal-confirm"
  );
}

function buildGroupedSections(items: readonly InboxItem[], mode: InboxGroupMode): ItemSection[] {
  if (mode === "time") {
    return items.length > 0 ? [{ key: "all", label: "", order: 0, items: items.slice() }] : [];
  }

  // Keep active secret requests strictly pinned above project/host sections (Finding #11).
  const secretItems: InboxItem[] = [];
  const map = new Map<string, ItemSection>();
  for (const item of items) {
    if (item.kind === "secret-request") {
      secretItems.push(item);
      continue;
    }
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

  const grouped = Array.from(map.values()).sort((a, b) => {
    if (a.order !== b.order) return a.order - b.order;
    return a.label.localeCompare(b.label, "zh-CN");
  });

  if (secretItems.length > 0) {
    return [
      { key: "__pinned_secrets__", label: "需立即处理 · 凭据授权", order: -1, items: secretItems },
      ...grouped,
    ];
  }
  return grouped;
}

export function AskInboxScreen(props: PluginScreenProps) {
  const inbox = useCrossHostInbox();
  const notice = resolveInboxNotice(props.params, props.host.id);
  // A tap replaces any pending selection and previous action callbacks before the first paint.
  const key = notice ? JSON.stringify([notice, props.params.focusAt]) : "inbox";
  return <InboxScreen key={key} {...props} inbox={inbox} initialNotice={notice} />;
}

function InboxScreen({
  host, theme, layout, navigation, params: route, inbox, initialNotice,
}: PluginScreenProps & { inbox: CrossHostInboxState; initialNotice: InboxNotice | null }) {
  const params: PluginScreenProps["params"] = initialNotice ? {} : route;
  const [notice, setNotice] = useState(initialNotice);
  const focus = useNotificationFocus(notice, inbox);
  const colors = theme.colors;
  const accentText = accentTextColor(theme);
  const removedFingerprintsRef = useRef<Set<string>>(new Set());
  const type = typeScale(theme, layout.compact);
  const toast = useToast();
  const initialView = useMemo(() => getInboxViewState(), []);
  const overview = useCrossHostOverview();
  const bots = useCrossHostBots();
  const botOwnership = useBotOwnership(bots);
  const prevInboxItemKeyRef = useRef<string | null>(null);
  const followedInboxRef = useRef<{ itemKey: string; isFallback: boolean } | null>(null);
  const entryViewParam = typeof params.view === "string" ? params.view : null;
  const entryFocusAt = typeof params.focusAt === "string" ? params.focusAt : "";
  const entryNavKey = entryViewParam ? `${entryViewParam}:${entryFocusAt}` : null;
  const [viewMode, setViewModeState] = useState<InboxViewMode>(() => {
    if (notice) return "pending";
    if (entryNavKey && entryNavKey === lastConsumedEntryNavKey) {
      return initialView.viewMode;
    }
    // M4: Never mutate lastConsumedEntryNavKey inside render/useState; let useEffect consume and persist viewMode cleanly.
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
  const [typeFilter, setTypeFilterState] = useState<InboxTypeFilter>(() => notice ? "all" : initialView.typeFilter);
  const [historyGroupMode, setHistoryGroupModeState] = useState<HistoryGroupMode>(
    () => initialView.historyGroupMode,
  );
  const [historyTypeFilter, setHistoryTypeFilterState] = useState<HistoryTypeFilter>(
    () => initialView.historyTypeFilter,
  );
  const [selection, setSelection] = useState<{
    fingerprint: string | null;
    openedAt?: string;
  }>({ fingerprint: initialView.selectedFingerprint });
  const [pendingFocusTarget, setPendingFocusTarget] = useState<{
    readonly serverId?: string;
    readonly agentId: string;
    readonly cardId?: string;
  } | null>(null);
  const [processingItem, setProcessingItem] = useState<InboxItem | null>(null);
  const [heldItem, setHeldItem] = useState<InboxItem | null>(null);
  const departedNotice = focus?.state === "missing" ? heldItem : null;
  const selectedFingerprint = notice
    ? focus?.item?.fingerprint ?? processingItem?.fingerprint ?? departedNotice?.fingerprint ?? null
    : selection.fingerprint;
  const [returnState, setReturnState] = useState<"idle" | "pending" | "opening">("idle");
  const pendingClearedFpRef = useRef<string | null>(null);
  const [skippedOrder, setSkippedOrder] = useState<string[]>([]);
  const [mobileListOpen, setMobileListOpen] = useState(false);
  const [fileTarget, setFileTarget] = useState<FilePreviewTarget | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const consumedParamAgentRef = useRef<string | null>(null);
  const consumedJumpRef = useRef<string | null>(null);
  const consumedViewNavRef = useRef<string | null>(null);
  const selectedFingerprintRef = useRef<string | null>(selectedFingerprint);
  selectedFingerprintRef.current = selectedFingerprint;

  const setViewMode = (next: InboxViewMode) => {
    if (next !== viewMode) setNotice(null);
    if (next !== "pending") setHeldItem(null);
    setViewModeState(next);
    setInboxViewState({ viewMode: next });
  };
  const setGroupMode = (next: InboxGroupMode) => {
    setGroupModeState(next);
    setInboxViewState({ groupMode: next });
  };
  const setTypeFilter = (next: InboxTypeFilter) => {
    if (next !== typeFilter) setNotice(null);
    setHeldItem((current) => (current && matchesTypeFilter(current, next) ? current : null));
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
  const setSelectedFingerprint = (next: string | null, explicit = false) => {
    setNotice(null);
    setHeldItem((current) => (current && current.fingerprint === next ? current : null));
    setSelection({ fingerprint: next, openedAt: explicit ? entryFocusAt : undefined });
    setInboxViewState({ selectedFingerprint: next });
  };

  useEffect(() => {
    if (!entryViewParam || !entryNavKey) {
      consumedViewNavRef.current = null;
      return;
    }
    if (consumedViewNavRef.current === entryNavKey || lastConsumedEntryNavKey === entryNavKey) {
      consumedViewNavRef.current = entryNavKey;
      return;
    }
    const resolved = resolveEntryParamViewMode({
      viewParam: entryViewParam,
      hasAgentTarget: Boolean(params.agentId || params.jumpAgentId),
      isLoading: inbox.isLoading,
      pendingCount: inbox.items.length,
    });
    if (!resolved.settled) return;
    consumedViewNavRef.current = entryNavKey;
    lastConsumedEntryNavKey = entryNavKey;
    if (resolved.viewMode) {
      setViewMode(resolved.viewMode);
    }
  }, [
    entryViewParam,
    entryNavKey,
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
    const match = findInboxItem(inbox.items, { serverId: jumpServerId, agentId: jumpAgentId });
    if (match) {
      setViewMode("pending");
      setTypeFilter("all");
      setSelectedFingerprint(match.fingerprint, true);
    }
  }, [params.jumpAgentId, params.jumpServerId, params.focusAt, navigation, inbox.items]);

  useEffect(() => {
    const timer = setInterval(() => setNowMs(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);

  const isLive = useCallback(
    (item: InboxItem) => inbox.hostStates.get(item.serverId)?.canMutate === true,
    [inbox.hostStates],
  );
  const isDisplayPriority = useCallback(
    (item: InboxItem) => {
      const state = inbox.hostStates.get(item.serverId);
      return state ? state.displayPriority : false;
    },
    [inbox.hostStates],
  );

  const secretCount = useMemo(
    () => inbox.items.filter((item) => item.kind === "secret-request").length,
    [inbox.items],
  );
  const approvalCount = useMemo(
    () => inbox.items.filter((item) => item.kind === "permission").length,
    [inbox.items],
  );
  const errorCount = useMemo(
    () => inbox.items.filter((item) => item.kind === "error").length,
    [inbox.items],
  );
  const errorFilterLabel = "出错";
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

  const holdingDepartedItem = Boolean(
    heldItem &&
      viewMode === "pending" &&
      matchesTypeFilter(heldItem, typeFilter) &&
      selectedFingerprint === heldItem.fingerprint &&
      !inbox.items.some((item) => item.fingerprint === heldItem.fingerprint),
  );

  const heldSuccessor = useMemo<InboxItem | null>(() => {
    if (!holdingDepartedItem || !heldItem) return null;
    return (
      inbox.items.find(
        (candidate) =>
          isLive(candidate) &&
          candidate.serverId === heldItem.serverId &&
          candidate.agentId === heldItem.agentId &&
          candidate.fingerprint !== heldItem.fingerprint,
      ) ?? null
    );
  }, [holdingDepartedItem, heldItem, inbox.items, isLive]);

  const filteredItems = useMemo(() => {
    const byTypeBase =
      typeFilter === "all"
        ? inbox.items
        : inbox.items.filter((item) => matchesTypeFilter(item, typeFilter));

    // A stream can remove the current card before the submission returns.
    const inProgress = processingItem && processingItem.fingerprint === selectedFingerprint &&
      matchesTypeFilter(processingItem, typeFilter);
    const retain = inProgress ? processingItem : holdingDepartedItem ? heldItem : null;
    const byType = retain && !byTypeBase.some((item) => item.fingerprint === retain.fingerprint)
      ? [retain, ...byTypeBase]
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
  }, [inbox.items, typeFilter, skippedOrder, processingItem, selectedFingerprint, holdingDepartedItem, heldItem]);

  const { sections, liveItems, orderedItems } = useMemo(() => {
    // Carry initial online display priority through grouping so staggered host connections do not
    // reshuffle unchanged rows, while keeping live actions and auto-selection gated on `isLive`.
    const primary = buildGroupedSections(filteredItems.filter(isDisplayPriority), groupMode);
    const demoted = buildGroupedSections(
      filteredItems.filter((item) => !isDisplayPriority(item)),
      groupMode,
    );
    const sections = [...primary, ...demoted];
    const orderedItems = sections.flatMap((section) => section.items);
    const liveItems = orderedItems.filter(isLive);
    return { sections, liveItems, orderedItems };
  }, [filteredItems, groupMode, isDisplayPriority, isLive]);

  const selectedItem = selectedFingerprint
    ? orderedItems.find((item) =>
        item.fingerprint === selectedFingerprint &&
        (selection.openedAt === entryFocusAt || isLive(item) || processingItem?.fingerprint === selectedFingerprint),
      )
    : undefined;
  const activeItem = focus
    ? focus.item ?? processingItem ?? departedNotice
    : selectedItem ?? liveItems[0] ?? null;
  const unsentWork = useUnsentWork(orderedItems, inbox.pendingAnnotationAgentKeys);

  // Keep the mounted form through a disconnect, but never carry that permission into a new entry.
  const openedAt = !notice && viewMode === "pending" && selectedItem ? entryFocusAt : undefined;
  useLayoutEffect(() => {
    if (selection.openedAt === openedAt) return;
    setSelection((current) => current === selection ? { ...current, openedAt } : current);
  }, [selection, openedAt]);

  useEffect(() => {
    if (
      viewMode === "pending" &&
      typeFilter !== "all" &&
      filteredItems.length === 0 &&
      inbox.items.length > 0
    ) {
      setTypeFilter("all");
    }
  }, [viewMode, typeFilter, filteredItems.length, inbox.items.length]);

  useEffect(() => {
    if (notice) return;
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
        const match = findInboxItem(inbox.items, params);
        if (match) {
          consumedParamAgentRef.current = paramKey;
          setViewMode("pending");
          setTypeFilter("all");
          setSelectedFingerprint(match.fingerprint, true);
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
      const pendingMatch = findInboxItem(liveItems, pendingFocusTarget);
      if (pendingMatch) {
        setSelectedFingerprint(pendingMatch.fingerprint);
        setPendingFocusTarget(null);
        return;
      }
    }

    if (selectedItem || !liveItems.length) return;
    if (shouldHoldAbsentSelectedFingerprint(selectedFingerprint, inbox.syncingHosts)) {
      return;
    }
    setSelectedFingerprint(liveItems[0]!.fingerprint);
  }, [
    notice,
    params.fingerprint,
    params.serverId,
    params.agentId,
    params.cardId,
    params.focusAt,
    pendingFocusTarget,
    inbox.items,
    inbox.isLoading,
    inbox.syncingHosts,
    liveItems,
    selectedItem,
    selectedFingerprint,
  ]);

  useEffect(() => {
    const itemKey =
      viewMode === "pending" && activeItem
        ? `${activeItem.serverId}:${activeItem.agentId}`
        : null;
    const prevItemKey = prevInboxItemKeyRef.current;
    const itemChanged = prevItemKey !== null && itemKey !== prevItemKey;
    prevInboxItemKeyRef.current = itemKey;

    if (!bots.hasAnyBot || !activeItem || !itemKey) return;
    const detail = botOwnership.activeOwnerDetail({
      hostId: activeItem.serverId,
      agentId: activeItem.agentId,
      workspaceId: activeItem.workspaceId,
    });
    if (!detail.botKey) return;

    const pending = getPendingBotNavigation();
    if (itemChanged && pending && detail.botKey !== pending.botKey) {
      invalidateBotNavigation(detail.botKey, itemKey);
      followedInboxRef.current = { itemKey, isFallback: detail.isFallback };
      return;
    }

    const prevFollow = followedInboxRef.current;
    if (prevFollow && prevFollow.itemKey === itemKey) {
      if (!(prevFollow.isFallback && !detail.isFallback)) return;
    }

    const applied = autoFollowBotKey(detail.botKey, itemKey);
    if (applied || !pending || detail.botKey === pending.botKey) {
      followedInboxRef.current = { itemKey, isFallback: detail.isFallback };
    }
  }, [viewMode, activeItem, bots.hasAnyBot, botOwnership]);

  useEffect(() => {
    if (!activeItem) return;
    const hostState = inbox.hostStates.get(activeItem.serverId);
    const liveChatEligible =
      isAgentChatSupported() && isHostLiveForChat(activeItem.serverId, hostState);
    if (liveChatEligible && inbox.items.some((item) => item.fingerprint === activeItem.fingerprint)) {
      if (heldItem?.fingerprint !== activeItem.fingerprint) {
        setHeldItem(activeItem);
      }
    } else if (!liveChatEligible && heldItem?.fingerprint === activeItem.fingerprint) {
      setHeldItem(null);
    }
  }, [activeItem, heldItem, inbox.items, inbox.hostStates]);

  const activeIndex = activeItem
    ? orderedItems.findIndex((item) => item.fingerprint === activeItem.fingerprint)
    : -1;

  const inboxScope = useOptionalActionScope("inbox", {
    active: viewMode === "pending" && !fileTarget && !focus?.state,
  });

  const hasNext = liveItems.some((item) => item.fingerprint !== activeItem?.fingerprint);
  const move = (direction: 1 | -1) => {
    if (!hasNext) return;
    const current = activeItem && isLive(activeItem) ? activeIndex : -1;
    const start = current >= 0 ? current : direction > 0 ? -1 : 0;
    const index = (start + direction + liveItems.length) % liveItems.length;
    setSelectedFingerprint(liveItems[index]!.fingerprint);
  };
  useOptionalActionHandler(ASK_INBOX_ACTIONS.next, () => move(1), {
    scope: inboxScope, enabled: hasNext,
  });
  useOptionalActionHandler(ASK_INBOX_ACTIONS.prev, () => move(-1), {
    scope: inboxScope, enabled: hasNext,
  });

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

  const liveBotPrimaryTarget = useMemo<PrimaryReturnTarget | null>(() => {
    const candidates = bots.bots
      .filter((entry) => entry.online && entry.canMutate && entry.bot.primary && entry.bot.mainAgentId)
      .map((entry) => ({
        bot: {
          source:
            entry.bot.importedFromSource === "personal-assistants"
              ? ("personal-assistants" as const)
              : ("custom" as const),
          isPrimary: true as const,
        },
        target: {
          serverId: entry.serverId,
          agentId: entry.bot.mainAgentId!,
          label: entry.bot.name,
        },
      }));
    return pickPrimary(candidates)?.target ?? null;
  }, [bots.bots]);
  const target = inbox.primaryReturnTarget ?? liveBotPrimaryTarget;
  const navigateHome = useCallback(() => {
    if (target && navigation?.openAgent) {
      navigation.openAgent({ agentId: target.agentId, serverId: target.serverId });
    }
  }, [target, navigation]);

  useLayoutEffect(() => {
    if (returnState !== "pending") return;
    const hasRemainingItems = inbox.items.some(
      (candidate) => candidate.fingerprint !== pendingClearedFpRef.current,
    );
    if (viewMode === "pending" && !hasRemainingItems && navigation?.openAgent) {
      if (inbox.isFetching || (!target && inbox.hasConnectingHosts)) return;
      if (target) {
        pendingClearedFpRef.current = null;
        setReturnState("opening");
        toast.show(`收件箱已清空，返回 ${target.label}`, { variant: "success" });
        navigateHome();
        return;
      }
    }
    pendingClearedFpRef.current = null;
    setReturnState("idle");
  }, [
    returnState,
    viewMode,
    inbox.items,
    inbox.isFetching,
    inbox.hasConnectingHosts,
    target,
    navigation,
    toast,
    navigateHome,
  ]);

  useEffect(() => {
    if (returnState === "idle") return;
    // Navigation can leave this screen mounted during a transition or on the back stack.
    const delay =
      returnState === "opening" ? RETURN_TRANSITION_MS : HOST_SYNC_SOFT_TIMEOUT_MS + 500;
    const timeout = setTimeout(() => {
      pendingClearedFpRef.current = null;
      setReturnState("idle");
    }, delay);
    return () => clearTimeout(timeout);
  }, [returnState]);

  const advanceAfterRemoval = (
    item: InboxItem,
    options: { allowAutoReturn: boolean },
  ) => {
    if (notice && !options.allowAutoReturn) {
      setHeldItem(null);
      return;
    }
    if (removedFingerprintsRef.current.has(item.fingerprint)) {
      return;
    }
    removedFingerprintsRef.current.add(item.fingerprint);
    if (removedFingerprintsRef.current.size > 128) {
      const oldest = removedFingerprintsRef.current.values().next().value;
      if (oldest) removedFingerprintsRef.current.delete(oldest);
    }
    const isStillSelected = selectedFingerprintRef.current === item.fingerprint;
    setHeldItem((current) => (current?.fingerprint === item.fingerprint ? null : current));
    setSkippedOrder((prev) => prev.filter((fp) => fp !== item.fingerprint));
    const remainingAll = inbox.items.filter(
      (candidate) => candidate.fingerprint !== item.fingerprint,
    );
    const remainingVisible = liveItems.filter(
      (candidate) => candidate.fingerprint !== item.fingerprint,
    );

    if (!isStillSelected && remainingAll.length > 0) {
      return;
    }

    setMobileListOpen(false);
    if (options.allowAutoReturn) {
      // Recheck the latest unfiltered inbox and live target after the async action.
      pendingClearedFpRef.current = item.fingerprint;
      setReturnState("pending");
    }
    if (remainingAll.length === 0) {
      setSelectedFingerprint(null);
      return;
    }

    if (remainingVisible.length === 0 && typeFilter !== "all") {
      setTypeFilter("all");
      setSelectedFingerprint(remainingAll.find(isLive)?.fingerprint ?? null);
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
      remainingAll.find(isLive) ??
      null;
    if (nextItem && typeFilter !== "all" && !matchesTypeFilter(nextItem, typeFilter)) {
      setTypeFilter("all");
    }
    setSelectedFingerprint(nextItem?.fingerprint ?? null);
  };

  const handleItemCleared = (item: InboxItem) => {
    advanceAfterRemoval(item, { allowAutoReturn: true });
  };

  const handleLiveReplied = (item: InboxItem, localAction: boolean) => {
    if (!localAction) {
      advanceAfterRemoval(item, { allowAutoReturn: false });
      return;
    }
    markInboxItemAnswered(item.fingerprint);
    const remainingAll = inbox.items.filter(
      (candidate) => candidate.fingerprint !== item.fingerprint,
    );
    if (remainingAll.length > 0 || !target || !navigation?.openAgent) {
      toast.show(
        item.kind === "error"
          ? `已继续执行：${item.agentTitle}`
          : `已回复并结清：${item.agentTitle}`,
        { variant: "success" },
      );
    }
    advanceAfterRemoval(item, { allowAutoReturn: true });
  };

  const handleLiveResolved = (item: InboxItem, localAction: boolean) => {
    if (localAction) {
      markInboxItemAnswered(item.fingerprint);
      const remainingAll = inbox.items.filter(
        (candidate) => candidate.fingerprint !== item.fingerprint,
      );
      if (remainingAll.length > 0 || !target || !navigation?.openAgent) {
        toast.show(
          item.kind === "permission"
            ? `已处理审批：${item.agentTitle}`
            : `已发送给 ${item.agentTitle}`,
          { variant: "success" },
        );
      }
      advanceAfterRemoval(item, { allowAutoReturn: true });
      return;
    }
    advanceAfterRemoval(item, { allowAutoReturn: false });
  };

  const handleItemClosed = (item: InboxItem) => {
    advanceAfterRemoval(item, { allowAutoReturn: false });
  };

  const handleItemSuperseded = (successor: InboxItem) => {
    if (notice) return;
    if (typeFilter !== "all" && !matchesTypeFilter(successor, typeFilter)) {
      setTypeFilter("all");
    }
    setHeldItem(successor);
    setSelectedFingerprint(successor.fingerprint);
  };

  const handleSkip = (item: InboxItem) => {
    setHeldItem((current) => (current?.fingerprint === item.fingerprint ? null : current));
    setSkippedOrder((prev) => [...prev.filter((fp) => fp !== item.fingerprint), item.fingerprint]);
    const nextItem = liveItems.find((candidate) => candidate.fingerprint !== item.fingerprint);
    if (nextItem) {
      setSelectedFingerprint(nextItem.fingerprint);
    }
  };

  const handleHistoryMarkedUnread = (entry: InboxHistoryEntry) => {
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
    const itemHasDraft = unsentWork.has(item.fingerprint);
    return (
      <Pressable
        key={item.fingerprint}
        accessibilityRole="button"
        accessibilityState={{ selected }}
        onPress={() => {
          setSelectedFingerprint(item.fingerprint, true);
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
            <Text style={{ color: colors.foregroundMuted, fontSize: type.badge }}>
              {formatShortWait(item.askedAt, nowMs)}
            </Text>
          ) : null}
        </View>
        <Text
          numberOfLines={1}
          style={{
            color: colors.foregroundMuted,
            fontSize: type.caption,
            lineHeight: type.lineHeight(type.caption, 1.45),
          }}
        >
          {previewRowSubtitle(item)}
        </Text>
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            flexWrap: "wrap",
            gap: 5,
            marginTop: 2,
          }}
        >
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
              <Text
                style={{
                  color: colors.foregroundMuted,
                  fontSize: type.badge,
                  fontWeight: "600",
                }}
              >
                {item.hostLabel}
              </Text>
            </View>
          ) : null}
          {item.isBot ? (
            <Text style={{ color: accentText, fontSize: type.badge, fontWeight: "600" }}>
              Bot
            </Text>
          ) : null}
          {itemHasDraft ? (
            <View
              testID={`inbox-queue-draft-badge-${item.agentId}`}
              style={{
                paddingHorizontal: 5,
                paddingVertical: 1,
                borderRadius: 4,
                borderWidth: 1,
                borderColor: colors.border,
                backgroundColor: colors.surface0,
              }}
            >
              <Text style={{ color: colors.foregroundMuted, fontSize: type.badge, fontWeight: "500" }}>
                草稿
              </Text>
            </View>
          ) : null}
          {item.kind === "secret-request" ? (
            <Text
              style={{ color: colors.statusWarning, fontSize: type.badge, fontWeight: "700" }}
            >
              {item.request.kind === "sudo"
                ? "sudo"
                : item.request.kind === "terminal-input"
                  ? "终端口令"
                  : "凭据"}
            </Text>
          ) : item.kind === "permission" ? (
            <Text
              style={{ color: colors.statusWarning, fontSize: type.badge, fontWeight: "700" }}
            >
              审批
            </Text>
          ) : item.kind === "error" ? (
            <Text style={{ color: colors.statusDanger, fontSize: type.badge, fontWeight: "700" }}>
              出错
            </Text>
          ) : item.kind === "goal-confirm" ? (
            <Text style={{ color: accentText, fontSize: type.badge, fontWeight: "600" }}>
              目标 · {item.card.items.length} 项
            </Text>
          ) : item.kind === "report" ? (
            <Text style={{ color: colors.foregroundMuted, fontSize: type.badge, fontWeight: "500" }}>
              汇报
            </Text>
          ) : (
            <Text style={{ color: accentText, fontSize: type.badge, fontWeight: "600" }}>
              {item.questions.length > 1 ? `待答 · ${item.questions.length} 题` : "待答"}
            </Text>
          )}
        </View>
      </Pressable>
    );
  };

  const renderSectionList = () => (
    <>
      {sections.map((section) => (
        <View key={`${isLive(section.items[0]!)}:${section.key}`} style={{ gap: 4, marginBottom: section.label ? 8 : 0 }}>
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
              <Text style={{ color: colors.foregroundMuted, fontSize: type.badge }}>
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

  const historyErrorFilterLabel = useMemo(() => {
    let rateLimited = 0;
    let realFault = 0;
    for (const entry of history.entries) {
      if (entry.kind !== "error") continue;
      if (isRateLimitHistoryEntry(entry)) rateLimited += 1;
      else realFault += 1;
    }
    if (rateLimited > 0 && realFault === 0) return "额度受限";
    if (rateLimited > 0 && realFault > 0) return "异常";
    return "出错";
  }, [history.entries]);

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
      ? [{ id: "errors" as const, label: historyErrorFilterLabel, count: historyCounts.errors }]
      : []),
    ...(historyCounts.dismissed > 0 || historyTypeFilter === "dismissed"
      ? [{ id: "dismissed" as const, label: "已忽略", count: historyCounts.dismissed }]
      : []),
  ];

  const activeCategories = [secretCount, approvalCount, errorCount, questionCount, reportCount].filter(
    (c) => c > 0,
  ).length;

  const filterOptions: Array<{ id: InboxTypeFilter; label: string; count: number }> = [
    { id: "all", label: "全部", count: inbox.items.length },
    ...(secretCount > 0 ? [{ id: "secrets" as const, label: "凭据", count: secretCount }] : []),
    ...(approvalCount > 0 ? [{ id: "approvals" as const, label: "审批", count: approvalCount }] : []),
    ...(errorCount > 0 ? [{ id: "errors" as const, label: errorFilterLabel, count: errorCount }] : []),
    ...(questionCount > 0 ? [{ id: "questions" as const, label: "待答", count: questionCount }] : []),
    ...(reportCount > 0 ? [{ id: "reports" as const, label: "汇报", count: reportCount }] : []),
  ];

  const noticeStatus = notice && focus?.state && !processingItem ? (
    <NotificationStatus
      theme={theme}
      layout={layout}
      state={focus.state}
      onRetry={focus.retry}
      onExit={() => {
        setSelectedFingerprint(null);
        setViewMode("pending");
      }}
      onOpen={navigation?.openAgent && notice.serverId && notice.agentId
        ? () => openAgentById(notice.serverId, notice.agentId)
        : undefined}
    />
  ) : null;

  const renderItemPane = (item: InboxItem, isCompactPane: boolean) => (
    <InboxItemPane
      item={item}
      screenHostId={host.id}
      notification={notice ? noticePresentation(item, inbox.items) : undefined}
      noticeStatus={noticeStatus}
      departed={holdingDepartedItem && heldItem?.fingerprint === item.fingerprint}
      successor={!notice && holdingDepartedItem && heldItem?.fingerprint === item.fingerprint ? heldSuccessor : null}
      hostState={inbox.hostStates.get(item.serverId)}
      theme={theme}
      compact={isCompactPane}
      hasNext={hasNext}
      nowMs={nowMs}
      onOpenAgent={handleOpenAgent}
      onOpenFile={handleOpenItemFile}
      onHandled={handleItemCleared}
      onLiveReplied={handleLiveReplied}
      onLiveResolved={handleLiveResolved}
      onClosed={handleItemClosed}
      onSuperseded={handleItemSuperseded}
      onBusyChange={(busy, fingerprint = item.fingerprint) => {
        setProcessingItem((current) =>
          busy ? item : current?.fingerprint === fingerprint ? null : current,
        );
      }}
      onSkip={handleSkip}
      onSelectCard={(cardId) =>
        setSelectedFingerprint(
          buildStructuredCardFingerprint(item.serverId, item.agentId, cardId),
          true,
        )
      }
    />
  );

  const isRefreshing =
    viewMode === "history" ? history.isFetching : !inbox.canRefreshOnlineHosts && inbox.isFetching;
  const readFailed = inbox.hostIssues.length > 0;
  const isJumpingToAgent = Boolean(
    typeof params.jumpAgentId === "string" && params.jumpAgentId && navigation?.openAgent,
  );

  if (noticeStatus && !departedNotice) {
    return (
      <>
        <NativeDeviceDraftBridge />
        {noticeStatus}
      </>
    );
  }

  if (isJumpingToAgent) {
    return <View style={{ flex: 1, backgroundColor: colors.surface0 }} />;
  }

  const pendingGroupSwitch =
    viewMode === "pending" && inbox.items.length > 0 ? (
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

  return (
    <View style={{ flex: 1, minHeight: 0, backgroundColor: colors.surface0 }}>
      <NativeDeviceDraftBridge />
      {(() => {
        const showPendingFilters =
          viewMode === "pending" && inbox.items.length > 0 && activeCategories > 1;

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
                {(() => {
                  const blockingCount = inbox.items.length - reportCount;
                  if (blockingCount > 0) return `待处理 ${blockingCount}`;
                  if (reportCount > 0) return `待处理 · ${reportCount} 汇报`;
                  return "待处理";
                })()}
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
            {overview.enabled || viewMode === "projects" ? (
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ selected: viewMode === "projects" }}
                testID="inbox-tab-projects"
                onPress={() => setViewMode("projects")}
                style={{
                  paddingHorizontal: 10,
                  paddingVertical: 4,
                  borderRadius: 6,
                  backgroundColor: viewMode === "projects" ? colors.accent : "transparent",
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 5,
                }}
              >
                <Icon
                  name="Compass"
                  size={13}
                  color={viewMode === "projects" ? colors.accentForeground : colors.foregroundMuted}
                />
                <Text
                  style={{
                    color: viewMode === "projects" ? colors.accentForeground : colors.foregroundMuted,
                    fontSize: type.sm,
                    fontWeight: "600",
                  }}
                >
                  项目
                </Text>
              </Pressable>
            ) : null}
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
              accessibilityLabel={
                viewMode === "history"
                  ? "刷新历史"
                  : viewMode === "projects"
                    ? "刷新项目总览"
                    : "刷新收件箱"
              }
              disabled={isRefreshing}
              onPress={() => {
                if (viewMode === "history") {
                  history.refetch();
                } else if (viewMode === "projects") {
                  void refreshOverviewOnConnectedHosts(true);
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
              {showPendingFilters ? (
                <ScrollView
                  horizontal
                  showsHorizontalScrollIndicator={false}
                  contentContainerStyle={{ flexDirection: "row", alignItems: "center", gap: 8 }}
                >
                  {pendingFilterPills}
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

      {viewMode === "projects" ? (
        <ProjectsOverviewView
          theme={theme}
          compact={layout.compact}
          onOpenAgent={openAgentById}
        />
      ) : viewMode === "history" ? (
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
      ) : (inbox.isLoading || returnState !== "idle" || inbox.items.length > 0) &&
        orderedItems.length === 0 ? (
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
          <Icon name="Inbox" size={32} color={colors.foregroundMuted} />
          <Text style={{ color: colors.foreground, fontSize: type.lg, fontWeight: "600" }}>
            {readFailed ? "未能读取全部待办" : "暂无待处理事项"}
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
      ) : layout.compact && !activeItem ? (
        <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 10, gap: 4 }}>
          {renderSectionList()}
        </ScrollView>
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
                testID="inbox-mobile-queue-toggle"
                accessibilityRole="button"
                accessibilityState={{ expanded: mobileListOpen }}
                onPress={() => setMobileListOpen((prev) => !prev)}
                style={{
                  minHeight: 40,
                  paddingHorizontal: 14,
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                }}
              >
                <Text
                  numberOfLines={1}
                  style={{ color: colors.foregroundMuted, fontSize: type.sm, fontWeight: "500", flex: 1 }}
                >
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
                <View style={{ borderTopWidth: 1, borderTopColor: colors.border }}>
                  {pendingGroupSwitch ? (
                    <View
                      style={{
                        paddingHorizontal: 12,
                        paddingTop: 8,
                        paddingBottom: 2,
                        flexDirection: "row",
                        alignItems: "center",
                        justifyContent: "flex-end",
                      }}
                    >
                      {pendingGroupSwitch}
                    </View>
                  ) : null}
                  <ScrollView
                    style={{ maxHeight: 240 }}
                    contentContainerStyle={{ padding: 8, gap: 4 }}
                  >
                    {renderSectionList()}
                  </ScrollView>
                </View>
              ) : null}
            </View>
          ) : null}

          {activeItem ? renderItemPane(activeItem, true) : null}
        </View>
      ) : (
        <View style={{ flex: 1, minHeight: 0, flexDirection: "row" }}>
          <View
            style={{
              width: 276,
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
            <View style={{ flex: 1, minHeight: 0 }}>{renderItemPane(activeItem, false)}</View>
          ) : (
            <View style={{ flex: 1, alignItems: "center", justifyContent: "center" }}>
              <Text style={{ color: colors.foregroundMuted, fontSize: type.base }}>
                选择左侧事项查看
              </Text>
            </View>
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
