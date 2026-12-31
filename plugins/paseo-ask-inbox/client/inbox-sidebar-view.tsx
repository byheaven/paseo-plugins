import type { PluginAgentSnapshot, PluginTheme, PluginWorkspaceSnapshot } from "@getpaseo/plugin";
import {
  type AgentRef,
  type PluginClientContext,
  type PluginOpenScreenInput,
  type PluginSidebarViewProps,
  type WorkspaceRef,
  useAgents,
  useHosts,
  useWorkspace,
  useWorkspaces,
} from "@getpaseo/plugin/client";
import { Icon, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { memo, useCallback, useEffect, useMemo, useRef, useState, type ComponentType } from "react";
import { Pressable, Text, View } from "react-native";
import {
  ERROR_ACK_AT_METADATA_KEY,
  LAST_ERROR_METADATA_KEY,
  parseLastErrorMetadata,
  parseMetadataTimestampMs,
} from "../shared/ask-card";
import {
  hasHoverPreview,
  opensInInbox,
  resolveSidebarTargetView,
} from "../shared/inbox-navigation";
import type { ResolvedCrossHostBot } from "../shared/bot-ownership";
import { summarizeQuestionTitle } from "../shared/question-parser";
import { stripQuestionNumberPrefix } from "../shared/question-prefix";
import { resolveFailureKind } from "../shared/rate-limit";
import {
  hasActiveRecoveryClaim,
  hasActiveRecoveryMetadata,
  isRateLimitErrorItem,
  parseErrorRetrySummary,
} from "../shared/recovery-contract";
import { localCalendarDayKey } from "../shared/time-buckets";
import { summarizeGoalConfirmCard } from "../shared/goal-confirm";
import { summarizeSecretRequest } from "../shared/secret-request";
import { ASK_INBOX_SCREEN_ID, type InboxItem } from "../shared/types";
import {
  buildWorkspaceStatusSummary,
  compareSidebarWorkspaces,
  formatWorkspaceMetaLine,
  isVisibleSidebarWorkspace,
  resolveWorkspaceSidebarGroupKey,
  resolveWorkspaceWork,
  workspaceActivityTimestamp,
  type WorkspaceActivityByHost,
  type WorkspaceSortInput,
  type WorkspaceWork,
  type DoneWorkspaceTimeGroupKey,
  type WorkspaceStatusBucketKey,
} from "../shared/workspace-sidebar-groups";
import { useCrossHostBots } from "./bot-data";
import { agentRefFor, useBotOwnership, useBotShortcuts } from "./bot-hooks";
import { activateBot, type BotNavigationSurface } from "./bot-navigation";
import { BotPortrait } from "./bot-portrait";
import { BotPanelSurface, BotSidebarGrid, useBotPanel } from "./bot-sidebar-grid";
import {
  autoFollowBotKey,
  beginBotNavigation,
  getPendingBotNavigation,
  invalidateBotNavigation,
} from "./bot-store";
import { EngineIcon, LeadEngineIcon, useLeadAgentByWorkspace, visibleMember } from "./engine-icon";
import { useInboxPreview } from "./hover-preview";
import { useUnsentWork } from "./unsent-work";
import { useCrossHostInbox } from "./inbox-data";
import { NativeDeviceDraftBridge } from "./native-draft-bridge";
import { QuickInboxPopover } from "./quick-popover";
import { focusAgentOnHost } from "./rpc-bridge";
import {
  attachWebSidebarPrefsLifecycle,
  toggleDoneTimeGroup,
  toggleWorkspaceBucket,
  toggleWorkspacesDrawer,
  useSidebarWorkspacesPrefs,
} from "./sidebar-prefs-store";
import { useRegisterInboxSidebarView } from "./sidebar-view-state";
import { accentTextColor, typeScale, wcagContrastRatio } from "./theme";
import { webSidebarPrefsStorageAdapter } from "./web";

function inboxRowSubtitle(item: InboxItem): string {
  if (item.kind === "secret-request") {
    return summarizeSecretRequest(item.request);
  }
  if (item.kind === "goal-confirm") {
    return summarizeGoalConfirmCard(item.card);
  }
  if (item.kind === "report") {
    return item.summary || "定时汇报待阅";
  }
  if (item.kind === "permission") {
    return `待审批 · ${item.requestTitle}`;
  }
  if (item.kind === "error") {
    return `出错 · ${item.errorMessage}`;
  }
  const firstQuestion = item.questions[0];
  return summarizeQuestionTitle(
    firstQuestion
      ? stripQuestionNumberPrefix(firstQuestion.title, firstQuestion.number)
      : "待回复",
  );
}

function inboxDotColor(item: InboxItem, colors: PluginTheme["colors"]): string {
  if (item.kind === "secret-request") return colors.statusWarning;
  if (item.kind === "permission") return colors.statusWarning;
  if (item.kind === "error") {
    return colors.statusDanger;
  }
  if (item.kind === "report") return colors.foregroundMuted;
  return colors.accent;
}

function bucketDotColor(key: WorkspaceStatusBucketKey, colors: PluginTheme["colors"]): string {
  if (key === "running") return colors.statusSuccess;
  return colors.foregroundMuted;
}

function useMemberWorkByWorkspace() {
  // A plain collection of refs stays identical across status-only changes.
  const running = useAgents({
    where: agent => (agent.status === "running" || agent.status === "initializing") && visibleMember(agent),
    groupBy: agent => agent.workspace.key,
  });
  const waiting = useAgents({
    where: agent => agent.backgroundWork?.count > 0 && visibleMember(agent),
    groupBy: agent => agent.workspace.key,
  });
  return useMemo(() => {
    const work = new Map<string, WorkspaceWork>();
    for (const group of waiting) work.set(group.key, "waiting");
    for (const group of running) work.set(group.key, "running");
    return work;
  }, [running, waiting]);
}

type WorkspaceFailureState = "error" | "rate_limit" | "recovering" | "acknowledged";

const PRE_CLAIM_FAILURE_GRACE_MS = 3_000;
const TIMED_RECOVERY_RECHECK_MS = 1_500;

function agentMetadataRecord(
  agent: PluginAgentSnapshot,
): Readonly<Record<string, unknown>> | null {
  const raw = agent.metadata;
  return raw && typeof raw === "object" && !Array.isArray(raw)
    ? (raw as Readonly<Record<string, unknown>>)
    : null;
}

function isWithinPreClaimGrace(agent: PluginAgentSnapshot, nowMs: number): boolean {
  const rawTs = agent.updatedAt || agent.lastActivityAt;
  if (typeof rawTs !== "string" || !rawTs) return false;
  const ts = Date.parse(rawTs);
  return Number.isFinite(ts) && ts <= nowMs + 1_000 && nowMs - ts < PRE_CLAIM_FAILURE_GRACE_MS;
}

function classifyFailedMemberAgent(
  agent: PluginAgentSnapshot,
  realFaultAgentKeys: ReadonlySet<string>,
  liveRateLimitedAgentKeys: ReadonlySet<string>,
  nowMs: number,
): WorkspaceFailureState {
  const meta = agentMetadataRecord(agent);
  if (hasActiveRecoveryMetadata(meta) || hasActiveRecoveryClaim(meta, nowMs)) {
    return "recovering";
  }
  const agentKey = `${agent.hostId}:${agent.id}`;
  // Live server-verified real faults take precedence so stale rate-limit metadata cannot mask a newer crash.
  if (realFaultAgentKeys.has(agentKey)) {
    return "error";
  }
  if (liveRateLimitedAgentKeys.has(agentKey)) {
    return "rate_limit";
  }
  const stored = parseLastErrorMetadata(meta?.[LAST_ERROR_METADATA_KEY]);
  if (stored) {
    const storedMs = Date.parse(stored.occurredAt);
    const ackMs = parseMetadataTimestampMs(meta?.[ERROR_ACK_AT_METADATA_KEY]);
    if (ackMs > 0 && Number.isFinite(storedMs) && storedMs <= ackMs) {
      return isWithinPreClaimGrace(agent, nowMs) ? "recovering" : "acknowledged";
    }
    return resolveFailureKind({
      explicit: stored.failureKind,
      message: stored.message,
      retrySummary: parseErrorRetrySummary(stored.retrySummary),
    });
  }
  if (isWithinPreClaimGrace(agent, nowMs)) {
    return "recovering";
  }
  return "error";
}

function isTimedFailureSuppression(
  agent: PluginAgentSnapshot,
  realFaultAgentKeys: ReadonlySet<string>,
  liveRateLimitedAgentKeys: ReadonlySet<string>,
  nowMs: number,
): boolean {
  const meta = agentMetadataRecord(agent);
  if (hasActiveRecoveryMetadata(meta)) return false;
  if (hasActiveRecoveryClaim(meta, nowMs)) return true;
  const agentKey = `${agent.hostId}:${agent.id}`;
  if (realFaultAgentKeys.has(agentKey) || liveRateLimitedAgentKeys.has(agentKey)) return false;
  const stored = parseLastErrorMetadata(meta?.[LAST_ERROR_METADATA_KEY]);
  if (stored) {
    const storedMs = Date.parse(stored.occurredAt);
    const ackMs = parseMetadataTimestampMs(meta?.[ERROR_ACK_AT_METADATA_KEY]);
    if (!(ackMs > 0 && Number.isFinite(storedMs) && storedMs <= ackMs)) {
      return false;
    }
  }
  return isWithinPreClaimGrace(agent, nowMs);
}

function isFailedMember(agent: PluginAgentSnapshot): boolean {
  if (!visibleMember(agent)) return false;
  if (agent.status === "running" || agent.status === "initializing") return false;
  return agent.status === "error" || agent.attentionReason === "error";
}

function useWorkspaceFailureStateByWorkspace(
  inboxItems: readonly InboxItem[],
  liveRateLimitedAgentKeys: ReadonlySet<string>,
): ReadonlyMap<string, WorkspaceFailureState> {
  const [failureClockMs, setFailureClockMs] = useState(() => Date.now());
  const realFaultAgentKeys = useMemo(() => {
    const keys = new Set<string>();
    for (const item of inboxItems) {
      if (item.kind === "error" && !isRateLimitErrorItem(item)) {
        keys.add(`${item.serverId}:${item.agentId}`);
      }
    }
    return keys;
  }, [inboxItems]);

  const acknowledgedQuery = useMemo(
    () => ({
      where: (agent: PluginAgentSnapshot) =>
        isFailedMember(agent) &&
        classifyFailedMemberAgent(
          agent,
          realFaultAgentKeys,
          liveRateLimitedAgentKeys,
          failureClockMs,
        ) === "acknowledged",
      groupBy: (agent: PluginAgentSnapshot) => agent.workspace.key,
    }),
    [realFaultAgentKeys, liveRateLimitedAgentKeys, failureClockMs],
  );
  const recoveringQuery = useMemo(
    () => ({
      where: (agent: PluginAgentSnapshot) =>
        isFailedMember(agent) &&
        classifyFailedMemberAgent(
          agent,
          realFaultAgentKeys,
          liveRateLimitedAgentKeys,
          failureClockMs,
        ) === "recovering",
      groupBy: (agent: PluginAgentSnapshot) => agent.workspace.key,
    }),
    [realFaultAgentKeys, liveRateLimitedAgentKeys, failureClockMs],
  );
  const timedSuppressionQuery = useMemo(
    () => ({
      where: (agent: PluginAgentSnapshot) =>
        isFailedMember(agent) &&
        isTimedFailureSuppression(
          agent,
          realFaultAgentKeys,
          liveRateLimitedAgentKeys,
          failureClockMs,
        ),
      groupBy: (agent: PluginAgentSnapshot) => agent.workspace.key,
    }),
    [realFaultAgentKeys, liveRateLimitedAgentKeys, failureClockMs],
  );
  const rateLimitedQuery = useMemo(
    () => ({
      where: (agent: PluginAgentSnapshot) =>
        isFailedMember(agent) &&
        classifyFailedMemberAgent(
          agent,
          realFaultAgentKeys,
          liveRateLimitedAgentKeys,
          failureClockMs,
        ) === "rate_limit",
      groupBy: (agent: PluginAgentSnapshot) => agent.workspace.key,
    }),
    [realFaultAgentKeys, liveRateLimitedAgentKeys, failureClockMs],
  );
  const realFaultQuery = useMemo(
    () => ({
      where: (agent: PluginAgentSnapshot) =>
        isFailedMember(agent) &&
        classifyFailedMemberAgent(
          agent,
          realFaultAgentKeys,
          liveRateLimitedAgentKeys,
          failureClockMs,
        ) === "error",
      groupBy: (agent: PluginAgentSnapshot) => agent.workspace.key,
    }),
    [realFaultAgentKeys, liveRateLimitedAgentKeys, failureClockMs],
  );

  const acknowledged = useAgents(acknowledgedQuery);
  const recovering = useAgents(recoveringQuery);
  const timedSuppressions = useAgents(timedSuppressionQuery);
  const rateLimited = useAgents(rateLimitedQuery);
  const realFault = useAgents(realFaultQuery);

  useEffect(() => {
    if (timedSuppressions.length === 0) return;
    const timer = setTimeout(() => {
      setFailureClockMs(Date.now());
    }, TIMED_RECOVERY_RECHECK_MS);
    return () => clearTimeout(timer);
  }, [timedSuppressions.length, failureClockMs]);

  return useMemo(() => {
    const state = new Map<string, WorkspaceFailureState>();
    for (const group of acknowledged) state.set(group.key, "acknowledged");
    for (const group of recovering) state.set(group.key, "recovering");
    for (const group of rateLimited) state.set(group.key, "rate_limit");
    for (const group of realFault) state.set(group.key, "error");
    return state;
  }, [acknowledged, recovering, rateLimited, realFault]);
}

function workspaceStatusBadge(
  { indicator, status }: Pick<WorkspaceSortInput, "indicator" | "status">,
  work: WorkspaceWork | null,
  failureState: WorkspaceFailureState | undefined,
  theme: PluginTheme,
) {
  if (indicator === "failed" || status === "failed") {
    if (failureState === "rate_limit") {
      return { color: theme.colors.statusWarning, label: "额度受限" };
    }
    if (failureState !== "recovering" && failureState !== "acknowledged") {
      return { color: theme.colors.statusDanger, label: "出错" };
    }
  }
  if (indicator === "needs_input" || status === "needs_input") {
    return { color: theme.colors.statusWarning, label: "待回复" };
  }
  if (failureState === "rate_limit") {
    return { color: theme.colors.statusWarning, label: "额度受限" };
  }
  if (work === "waiting") {
    const accent = accentTextColor(theme);
    const selectedContrast = wcagContrastRatio(accent, theme.colors.surface2);
    const color = (selectedContrast ?? 0) >= 4.5 ? accent : theme.colors.foreground;
    return { color, label: "等待中" };
  }
  return null;
}

function formatInboxWaitAge(askedAt: number, nowMs: number): string {
  if (!Number.isFinite(askedAt) || askedAt <= 0) return "";
  const mins = Math.max(0, Math.floor((nowMs - askedAt) / 60_000));
  if (mins < 1) return "刚刚";
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

const FRESH_AGENT_SYNC_MS = 2_500;

/**
 * Opens agents by ref, which the host refuses until it has synced them. A session created a moment
 * ago is waited for briefly; any other missing one is left to the caller's fallback.
 */
function useSidebarBotSurface({
  agentRefByKey,
  navigation,
  openScreen,
  dismiss,
}: {
  readonly agentRefByKey: ReadonlyMap<string, AgentRef>;
  readonly navigation: PluginSidebarViewProps["navigation"];
  readonly openScreen: BotNavigationSurface["openScreen"];
  readonly dismiss: () => void;
}): BotNavigationSurface {
  const toast = useToast();
  const latest = useRef({ agentRefByKey, navigation, openScreen, dismiss, toast });
  latest.current = { agentRefByKey, navigation, openScreen, dismiss, toast };
  const waiters = useRef(new Set<() => void>());
  useEffect(() => {
    for (const check of waiters.current) check();
  }, [agentRefByKey]);

  return useMemo(() => {
    const listed = (serverId: string, agentId: string) =>
      latest.current.agentRefByKey.has(`${serverId}:${agentId}`);
    const synced = (serverId: string, agentId: string) =>
      new Promise<boolean>((resolve) => {
        const settle = (found: boolean) => {
          clearTimeout(timer);
          waiters.current.delete(check);
          resolve(found);
        };
        const check = () => {
          if (listed(serverId, agentId)) settle(true);
        };
        const timer = setTimeout(() => settle(false), FRESH_AGENT_SYNC_MS);
        waiters.current.add(check);
      });
    return {
      isAgentLive: listed,
      async openAgent(serverId, agentId, { fresh, isCurrent }) {
        if (!listed(serverId, agentId) && !(fresh && (await synced(serverId, agentId)))) return false;
        if (!isCurrent()) return false;
        latest.current.navigation.openAgent(agentRefFor(serverId, agentId));
        return true;
      },
      openScreen(input) {
        latest.current.openScreen(input);
        latest.current.dismiss();
      },
      notify: (message) => latest.current.toast.error(message),
    };
  }, []);
}

interface WorkspaceStatusRowProps {
  readonly workspaceActivityByHost: WorkspaceActivityByHost;
  readonly memberWork?: WorkspaceWork;
  readonly failureState?: WorkspaceFailureState;
  readonly lead?: AgentRef;
  readonly reference: WorkspaceRef;
  readonly activeKey: string | null;
  readonly compact: boolean;
  readonly showHost: boolean;
  readonly hostLabel: string | null;
  readonly nowMs: number;
  readonly nested?: boolean;
  readonly inPinnedGroup?: boolean;
  readonly theme: PluginTheme;
  readonly onOpen: (ref: WorkspaceRef) => void;
}

const WorkspaceStatusRow = memo(function WorkspaceStatusRow({
  workspaceActivityByHost,
  memberWork,
  failureState,
  lead,
  reference,
  activeKey,
  compact,
  showHost,
  hostLabel,
  nowMs,
  nested = false,
  inPinnedGroup = false,
  theme,
  onOpen,
}: WorkspaceStatusRowProps) {
  const workspace = useWorkspace(reference);
  const handlePress = useCallback(() => {
    onOpen(reference);
  }, [onOpen, reference]);

  if (!workspace) return null;

  const colors = theme.colors;
  const type = typeScale(theme, compact);
  const isActive = activeKey === reference.key;
  const title = (workspace.title ?? workspace.name).trim() || workspace.name;
  const row = { ...workspace, memberWork };
  const metaLine = formatWorkspaceMetaLine({
    projectDisplayName: workspace.projectDisplayName,
    hostLabel,
    showHost,
    activityMs: workspaceActivityTimestamp(row, workspaceActivityByHost),
    nowMs,
  });
  const statusBadge = workspaceStatusBadge(
    workspace,
    resolveWorkspaceWork(row, workspaceActivityByHost),
    failureState,
    theme,
  );
  const engineIconSize = compact ? 15 : 14;
  const showPinnedBadge = Boolean(workspace.pinnedAt) && !inPinnedGroup;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`打开工作区 ${title}${statusBadge ? `（${statusBadge.label}）` : ""}`}
      testID={`inbox-sidebar-workspace-${workspace.id}`}
      onPress={handlePress}
      style={({ pressed }) => ({
        minHeight: Math.max(compact ? 44 : 38, type.lineHeight(type.base, 1.35) + (metaLine ? type.lineHeight(type.caption, 1.3) + 10 : 12)),
        paddingLeft: nested ? 28 : 22,
        paddingRight: 8,
        paddingVertical: compact ? 7 : 6,
        borderRadius: 7,
        backgroundColor: isActive || pressed ? colors.surface2 : "transparent",
        justifyContent: "center",
        gap: 2,
      })}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
        {lead ? (
          <LeadEngineIcon agent={lead} size={engineIconSize} color={colors.foregroundMuted} />
        ) : (
          <EngineIcon provider={null} size={engineIconSize} color={colors.foregroundMuted} />
        )}
        <Text
          numberOfLines={1}
          style={{
            flex: 1,
            color: colors.foreground,
            fontSize: type.base,
            lineHeight: type.lineHeight(type.base, 1.35),
            fontWeight: isActive ? "600" : "500",
          }}
        >
          {title}
        </Text>
        {statusBadge ? (
          <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
            <View
              style={{
                width: 6,
                height: 6,
                borderRadius: 3,
                backgroundColor: statusBadge.color,
              }}
            />
            <Text
              style={{
                color: statusBadge.color,
                fontSize: type.badge,
                fontWeight: "600",
              }}
            >
              {statusBadge.label}
            </Text>
          </View>
        ) : null}
        {showPinnedBadge ? (
          <Text
            style={{
              color: colors.foregroundMuted,
              fontSize: type.badge,
              fontWeight: "600",
            }}
          >
            置顶
          </Text>
        ) : null}
      </View>

      {metaLine ? (
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <Text
            numberOfLines={1}
            style={{
              flexShrink: 1,
              color: colors.foregroundMuted,
              fontSize: type.caption,
              lineHeight: type.lineHeight(type.caption, 1.3),
              fontVariant: ["tabular-nums"],
            }}
          >
            {metaLine}
          </Text>
        </View>
      ) : null}
    </Pressable>
  );
});

export function createInboxSidebarView(
  openScreen: PluginClientContext["openScreen"],
): ComponentType<PluginSidebarViewProps> {
  return function InboxSidebarView({
    theme,
    layout,
    active,
    navigation,
    dismiss,
  }: PluginSidebarViewProps) {
    useRegisterInboxSidebarView();
    const colors = theme.colors;
    const compact = layout.compact;
    const type = typeScale(theme, compact);
    const inbox = useCrossHostInbox();
    const sidebarPrefs = useSidebarWorkspacesPrefs();
    const { workspacesOpen, expandedBuckets, collapsedDoneTimeGroups } = sidebarPrefs;
    const { items, workspaceActivityByHost } = inbox;
    const unsentWork = useUnsentWork(items, inbox.pendingAnnotationAgentKeys);
    const preview = useInboxPreview(hasHoverPreview(layout), inbox);
    const { close: closePreview } = preview;
    const [nowMs, setNowMs] = useState(() => Date.now());
    const dayKey = localCalendarDayKey(nowMs);

    useEffect(() => attachWebSidebarPrefsLifecycle(webSidebarPrefsStorageAdapter), []);

    useEffect(() => {
      const timer = setInterval(() => {
        setNowMs(Date.now());
      }, 60_000);
      return () => clearInterval(timer);
    }, []);

    const memberWork = useMemberWorkByWorkspace();
    const leadAgents = useLeadAgentByWorkspace();
    const workspaceFailureState = useWorkspaceFailureStateByWorkspace(
      items,
      inbox.rateLimitedAgentKeys,
    );
    const bots = useCrossHostBots();
    const { hasAnyBot, selectedBot, selectedBotKey } = bots;
    const ownership = useBotOwnership(bots);
    const workspacesQuery = useMemo(() => {
      const anchorNowMs = Date.now();
      const row = (workspace: PluginWorkspaceSnapshot) => {
        const work = memberWork.get(workspace.ref.key);
        return work ? { ...workspace, memberWork: work } : workspace;
      };
      return {
        where: (workspace: PluginWorkspaceSnapshot) =>
          isVisibleSidebarWorkspace(workspace) &&
          (!hasAnyBot ||
            ownership.taskWorkspaceOwner(workspace.hostId, workspace.id) === selectedBotKey),
        orderBy: (a: PluginWorkspaceSnapshot, b: PluginWorkspaceSnapshot) =>
          compareSidebarWorkspaces(row(a), row(b), workspaceActivityByHost),
        groupBy: (workspace: PluginWorkspaceSnapshot) =>
          resolveWorkspaceSidebarGroupKey(row(workspace), anchorNowMs, workspaceActivityByHost),
      };
    }, [dayKey, workspaceActivityByHost, memberWork, hasAnyBot, ownership, selectedBotKey]);

    const workspaceGroups = useWorkspaces(workspacesQuery);
    const agentRefs = useAgents();
    const hosts = useHosts();

    const summary = useMemo(
      () => buildWorkspaceStatusSummary(workspaceGroups),
      [workspaceGroups],
    );

    const agentRefByKey = useMemo(() => {
      const map = new Map<string, AgentRef>();
      for (const ref of agentRefs) {
        map.set(`${ref.hostId}:${ref.id}`, ref);
      }
      return map;
    }, [agentRefs]);

    const hostLabelById = useMemo(() => {
      const map = new Map<string, string>();
      for (const host of hosts) {
        map.set(host.serverId, host.label);
      }
      return map;
    }, [hosts]);

    const isMultiHost = hosts.length > 1;

    const botSurface = useSidebarBotSurface({ agentRefByKey, navigation, openScreen, dismiss });
    const botPanel = useBotPanel();
    const { open: openBotPanel } = botPanel;
    useBotShortcuts(botSurface, hasAnyBot);

    const activeAgent = active.agent ?? null;
    const activeWorkspace = active.workspace ?? null;
    const prevObservedTabKey = useRef<string | null>(null);
    const followedState = useRef<{ tabKey: string; isFallback: boolean } | null>(null);
    useEffect(() => {
      const shown = activeAgent ?? activeWorkspace;
      const tabKey = shown ? `${activeWorkspace?.key ?? ""}|${activeAgent?.key ?? ""}` : null;
      const prevTabKey = prevObservedTabKey.current;
      const tabTransitioned = prevTabKey !== null && tabKey !== prevTabKey;
      prevObservedTabKey.current = tabKey;

      if (!hasAnyBot || !shown || !tabKey) return;
      const detail = ownership.activeOwnerDetail({
        hostId: shown.hostId,
        agentId: activeAgent?.id,
        workspaceId: activeWorkspace?.id,
      });
      // Until the shown tab has synced its owner is a guess. The next update tries again.
      if (!detail.botKey) return;

      const observedAgentKey = activeAgent ? `${activeAgent.hostId}:${activeAgent.id}` : null;
      const pending = getPendingBotNavigation();

      // Switching directly to an unrelated native tab cancels any still-pending Bot request.
      if (
        tabTransitioned &&
        pending &&
        detail.botKey !== pending.botKey &&
        (!observedAgentKey || observedAgentKey !== pending.expectedAgentKey)
      ) {
        invalidateBotNavigation(detail.botKey, observedAgentKey);
        followedState.current = { tabKey, isFallback: detail.isFallback };
        return;
      }

      // Re-evaluate the same tab only when a provisional primary fallback upgrades to a concrete owner.
      const prevFollow = followedState.current;
      if (prevFollow && prevFollow.tabKey === tabKey) {
        if (!(prevFollow.isFallback && !detail.isFallback)) return;
      }

      const applied = autoFollowBotKey(detail.botKey, observedAgentKey);
      if (applied || !pending || detail.botKey === pending.botKey) {
        followedState.current = { tabKey, isFallback: detail.isFallback };
      }
    }, [activeAgent, activeWorkspace, hasAnyBot, ownership]);

    const openInboxScreen = useCallback(
      (input: PluginOpenScreenInput) => {
        closePreview();
        openScreen(input);
        dismiss();
      },
      [closePreview, dismiss],
    );

    const handleOpenFullInbox = useCallback(() => {
      const targetView = resolveSidebarTargetView({
        isLoading: inbox.isLoading,
        pendingCount: items.length,
      });
      openInboxScreen({
        screenId: ASK_INBOX_SCREEN_ID,
        params: { view: targetView, focusAt: String(Date.now()) },
      });
    }, [inbox.isLoading, items.length, openInboxScreen]);

    const handleOpenInboxItem = useCallback(
      (item: InboxItem) => {
        closePreview();
        const owner = ownership.activeOwner({
          hostId: item.serverId,
          agentId: item.agentId,
          workspaceId: item.workspaceId,
        });
        if (owner) beginBotNavigation(owner, `${item.serverId}:${item.agentId}`);
        const hostState = inbox.hostStates.get(item.serverId);
        if (opensInInbox(item, layout, hostState?.canMutate === true)) {
          openInboxScreen({
            screenId: ASK_INBOX_SCREEN_ID,
            params: {
              agentId: item.agentId,
              serverId: item.serverId,
              fingerprint: item.fingerprint,
              focusAt: String(Date.now()),
            },
          });
          return;
        }
        const matchedRef = agentRefByKey.get(`${item.serverId}:${item.agentId}`);
        if (matchedRef) {
          navigation.openAgent(matchedRef);
          return;
        }
        void focusAgentOnHost(item.serverId, item.agentId).then((focused) => {
          if (focused) {
            dismiss();
            return;
          }
          openInboxScreen({
            screenId: ASK_INBOX_SCREEN_ID,
            params: {
              jumpAgentId: item.agentId,
              jumpServerId: item.serverId,
              focusAt: String(Date.now()),
            },
          });
        });
      },
      [agentRefByKey, closePreview, dismiss, inbox.hostStates, layout, navigation, openInboxScreen, ownership],
    );

    const handleSelectBot = useCallback(
      (entry: ResolvedCrossHostBot) => {
        closePreview();
        void activateBot(entry, botSurface);
      },
      [botSurface, closePreview],
    );

    const handleOpenBotPanel = useCallback(
      (entry: ResolvedCrossHostBot, anchor: unknown) => {
        closePreview();
        openBotPanel(entry.key, anchor);
      },
      [closePreview, openBotPanel],
    );

    const handleToggleWorkspaces = useCallback(() => {
      closePreview();
      toggleWorkspacesDrawer();
    }, [closePreview]);

    const handleToggleBucket = useCallback((key: WorkspaceStatusBucketKey) => {
      toggleWorkspaceBucket(key);
    }, []);

    const handleToggleDoneTimeGroup = useCallback((key: DoneWorkspaceTimeGroupKey) => {
      toggleDoneTimeGroup(key);
    }, []);

    const handleOpenWorkspace = useCallback(
      (ref: WorkspaceRef) => {
        closePreview();
        // A Bot session still being opened must not take the view back.
        if (selectedBotKey) beginBotNavigation(selectedBotKey);
        navigation.openWorkspace(ref);
      },
      [closePreview, navigation, selectedBotKey],
    );

    const activeWorkspaceKey = active.workspace?.key ?? null;
    const count = items.length;
    const emptyOrLoadingState = inbox.isLoading ? (
      <View style={{ paddingHorizontal: 10, paddingVertical: 14 }}>
        <Text style={{ color: colors.foregroundMuted, fontSize: type.sm }}>正在加载待办…</Text>
      </View>
    ) : (
      <View
        testID="inbox-sidebar-empty-state"
        style={{
          paddingHorizontal: 10,
          paddingVertical: 14,
          gap: 8,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <Icon name="Inbox" size={15} color={colors.foregroundMuted} />
          <Text
            style={{
              color: colors.foreground,
              fontSize: type.base,
              fontWeight: "600",
            }}
          >
            {inbox.hostIssues.length > 0 ? "未能读取全部待办" : "暂无待处理事项"}
          </Text>
        </View>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="打开收件箱和历史记录"
          testID="inbox-sidebar-empty-open-button"
          onPress={handleOpenFullInbox}
          style={({ pressed }) => ({
            alignSelf: "flex-start",
            flexDirection: "row",
            alignItems: "center",
            gap: 5,
            paddingHorizontal: 10,
            paddingVertical: compact ? 7 : 6,
            borderRadius: 7,
            borderWidth: 1,
            borderColor: colors.border,
            backgroundColor: pressed ? colors.surface2 : "transparent",
          })}
        >
          <Icon name="History" size={13} color={colors.foregroundMuted} />
          <Text
            style={{
              color: colors.foreground,
              fontSize: type.sm,
              fontWeight: "500",
            }}
          >
            查看历史记录
          </Text>
        </Pressable>
      </View>
    );

    return (
      <View
        testID="inbox-first-sidebar-view"
        style={{
          flex: 1,
          minHeight: 0,
          justifyContent: "space-between",
        }}
      >
        <NativeDeviceDraftBridge />
        <View style={{ flex: 1, minHeight: 0 }}>
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              paddingHorizontal: 10,
              paddingTop: 8,
              paddingBottom: 6,
              gap: 6,
            }}
          >
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="打开完整收件箱"
              testID="inbox-sidebar-header-open"
              onPress={handleOpenFullInbox}
              style={({ pressed }) => ({
                flex: 1,
                flexDirection: "row",
                alignItems: "center",
                gap: 6,
                paddingHorizontal: 4,
                paddingVertical: 4,
                borderRadius: 6,
                backgroundColor: pressed ? colors.surface2 : "transparent",
              })}
            >
              <Icon name="Inbox" size={15} color={colors.foregroundMuted} />
              <Text
                style={{
                  color: colors.foreground,
                  fontSize: type.base,
                  fontWeight: "600",
                }}
              >
                收件箱
              </Text>
              {count > 0 ? (
                <View
                  testID="inbox-sidebar-count-badge"
                  style={{
                    minWidth: 20,
                    minHeight: Math.max(20, type.lineHeight(type.badge, 1.35)),
                    paddingHorizontal: 6,
                    paddingVertical: 1,
                    borderRadius: 999,
                    backgroundColor: colors.accent,
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                >
                  <Text
                    style={{
                      color: colors.accentForeground,
                      fontSize: type.badge,
                      fontWeight: "700",
                      fontVariant: ["tabular-nums"],
                    }}
                  >
                    {count > 99 ? "99+" : String(count)}
                  </Text>
                </View>
              ) : null}
            </Pressable>

            <Pressable
              accessibilityRole="button"
              accessibilityLabel="在主面板打开收件箱"
              testID="inbox-sidebar-open-full-button"
              onPress={handleOpenFullInbox}
              style={({ pressed }) => ({
                width: compact ? 32 : 24,
                height: compact ? 32 : 24,
                borderRadius: 6,
                alignItems: "center",
                justifyContent: "center",
                backgroundColor: pressed ? colors.surface2 : "transparent",
              })}
            >
              <Icon name="ExternalLink" size={13} color={colors.foregroundMuted} />
            </Pressable>
          </View>

          <ScrollView
            testID="inbox-sidebar-items-scroll"
            style={{ flex: 1, minHeight: 0 }}
            contentContainerStyle={{
              paddingHorizontal: 6,
              paddingBottom: 8,
              gap: 2,
            }}
          >
            {count > 0 ? (
              items.map((item) => {
                const isPreviewed = preview.target?.fingerprint === item.fingerprint;
                const isActiveAgent =
                  active.agent?.hostId === item.serverId && active.agent?.id === item.agentId;
                const waitAge = formatInboxWaitAge(item.askedAt, nowMs);
                const itemHasDraft = unsentWork.has(item.fingerprint);

                return (
                  <View
                    key={item.fingerprint}
                    ref={preview.rowRef(item.fingerprint)}
                    onPointerEnter={(event) => preview.enterRow(event, item.fingerprint)}
                    onPointerLeave={preview.leave}
                  >
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={`查看 ${item.agentTitle}`}
                      testID={`inbox-sidebar-item-${item.agentId}`}
                      onPress={() => handleOpenInboxItem(item)}
                      style={({ pressed }) => ({
                        minHeight: Math.max(compact ? 48 : 42, type.lineHeight(type.base, 1.35) + type.lineHeight(type.caption, 1.35) + 12),
                        paddingHorizontal: 8,
                        paddingVertical: compact ? 8 : 6,
                        borderRadius: 8,
                        backgroundColor:
                          pressed || isPreviewed || isActiveAgent ? colors.surface2 : "transparent",
                        justifyContent: "center",
                        gap: 2,
                      })}
                    >
                      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                        <View
                          style={{
                            width: 7,
                            height: 7,
                            borderRadius: 3.5,
                            backgroundColor: inboxDotColor(item, colors),
                          }}
                        />
                        <EngineIcon
                          provider={item.provider}
                          hostId={item.serverId}
                          size={compact ? 15 : 14}
                          color={colors.foregroundMuted}
                        />
                        <Text
                          numberOfLines={1}
                          style={{
                            flex: 1,
                            color: colors.foreground,
                            fontSize: type.base,
                            lineHeight: type.lineHeight(type.base, 1.35),
                            fontWeight: isPreviewed || isActiveAgent ? "600" : "500",
                          }}
                        >
                          {item.agentTitle}
                        </Text>
                        {itemHasDraft ? (
                          <View
                            testID={`inbox-view-draft-badge-${item.agentId}`}
                            style={{
                              paddingHorizontal: 5,
                              paddingVertical: 1,
                              borderRadius: 4,
                              borderWidth: 1,
                              borderColor: colors.accent,
                              backgroundColor: colors.surface0,
                            }}
                          >
                            <Text
                              style={{ color: colors.accent, fontSize: type.badge, fontWeight: "700" }}
                            >
                              草稿
                            </Text>
                          </View>
                        ) : null}
                        <Text
                          numberOfLines={1}
                          style={{
                            color: colors.foregroundMuted,
                            fontSize: type.badge,
                            fontVariant: ["tabular-nums"],
                          }}
                        >
                          {waitAge ? `${item.projectLabel} · ${waitAge}` : item.projectLabel}
                        </Text>
                      </View>
                      <Text
                        numberOfLines={1}
                        style={{
                          color: colors.foregroundMuted,
                          fontSize: type.caption,
                          lineHeight: type.lineHeight(type.caption, 1.35),
                          paddingLeft: 13,
                        }}
                      >
                        {inboxRowSubtitle(item)}
                      </Text>
                    </Pressable>
                  </View>
                );
              })
            ) : (
              emptyOrLoadingState
            )}
          </ScrollView>
        </View>

        <View
          testID="inbox-sidebar-workspaces-drawer"
          style={{
            borderTopWidth: 1,
            borderTopColor: colors.border,
            flexShrink: workspacesOpen ? 1 : 0,
            // With Bots the height is fixed, or the tiles would move as each Bot's list differs.
            [hasAnyBot ? "height" : "maxHeight"]: workspacesOpen
              ? count === 0
                ? "80%"
                : "56%"
              : undefined,
          }}
        >
          <BotSidebarGrid
            bots={bots.bots}
            selectedBotKey={selectedBotKey}
            panelBotKey={botPanel.target?.botKey}
            onSelect={handleSelectBot}
            onOpenPanel={handleOpenBotPanel}
            theme={theme}
            compact={compact}
          />
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`${workspacesOpen ? "折叠" : "展开"} ${selectedBot ? `${selectedBot.bot.name} 的 ` : ""}Workspaces`}
            accessibilityState={{ expanded: workspacesOpen }}
            testID="inbox-sidebar-workspaces-toggle"
            onPress={handleToggleWorkspaces}
            style={({ pressed }) => ({
              minHeight: compact ? 44 : 36,
              paddingHorizontal: 10,
              paddingVertical: 8,
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
              backgroundColor: pressed ? colors.surface2 : "transparent",
            })}
          >
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
              <Icon
                name={workspacesOpen ? "ChevronDown" : "ChevronRight"}
                size={15}
                color={colors.foregroundMuted}
              />
              <Text
                style={{
                  color: workspacesOpen ? colors.foreground : colors.foregroundMuted,
                  fontSize: type.base,
                  fontWeight: "600",
                }}
              >
                Workspaces
              </Text>
              {selectedBot ? (
                <BotPortrait
                  portrait={selectedBot.bot.portrait}
                  color={selectedBot.bot.color}
                  size={16}
                  theme={theme}
                />
              ) : null}
            </View>

            <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
              {summary.runningCount > 0 ? (
                <View
                  testID="inbox-sidebar-running-pill"
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 4,
                    paddingHorizontal: 7,
                    paddingVertical: 2,
                    borderRadius: 999,
                    backgroundColor: colors.surface2,
                  }}
                >
                  <View
                    style={{
                      width: 6,
                      height: 6,
                      borderRadius: 3,
                      backgroundColor: colors.statusSuccess,
                    }}
                  />
                  <Text
                    style={{
                      color: colors.foreground,
                      fontSize: type.badge,
                      fontWeight: "600",
                      fontVariant: ["tabular-nums"],
                    }}
                  >
                    {summary.runningCount} 运行中
                  </Text>
                </View>
              ) : null}
              <Text
                testID="inbox-sidebar-workspaces-total"
                style={{
                  color: colors.foregroundMuted,
                  fontSize: type.caption,
                  fontVariant: ["tabular-nums"],
                }}
              >
                {summary.totalCount}
              </Text>
            </View>
          </Pressable>

          {workspacesOpen && hasAnyBot && summary.totalCount === 0 ? (
            <Text
              testID="inbox-sidebar-bot-workspaces-empty"
              style={{
                paddingLeft: 31,
                paddingRight: 12,
                paddingTop: 2,
                paddingBottom: 16,
                color: colors.foregroundMuted,
                fontSize: type.caption,
              }}
            >
              还没有工作区
            </Text>
          ) : workspacesOpen ? (
            <ScrollView
              testID="inbox-sidebar-workspaces-body"
              style={{ flexShrink: 1, minHeight: 0 }}
              contentContainerStyle={{
                paddingHorizontal: 6,
                paddingBottom: 8,
                gap: 2,
              }}
            >
              {summary.sections.map((section) => {
                const isExpanded = expandedBuckets[section.key];
                const isRunning = section.key === "running";

                return (
                  <View key={section.key}>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={`${isExpanded ? "折叠" : "展开"}${section.label}分类`}
                      accessibilityState={{ expanded: isExpanded }}
                      testID={`inbox-sidebar-bucket-${section.key}`}
                      onPress={() => handleToggleBucket(section.key)}
                      style={({ pressed }) => ({
                        minHeight: Math.max(compact ? 36 : 30, type.lineHeight(type.sm, 1.35) + 10),
                        paddingHorizontal: 8,
                        paddingVertical: 4,
                        borderRadius: 6,
                        flexDirection: "row",
                        alignItems: "center",
                        gap: 6,
                        backgroundColor: pressed ? colors.surface2 : "transparent",
                      })}
                    >
                      <Icon
                        name={isExpanded ? "ChevronDown" : "ChevronRight"}
                        size={13}
                        color={colors.foregroundMuted}
                      />
                      <View
                        style={{
                          width: 6,
                          height: 6,
                          borderRadius: 3,
                          backgroundColor: bucketDotColor(section.key, colors),
                        }}
                      />
                      <Text
                        style={{
                          flex: 1,
                          color: isRunning ? colors.foreground : colors.foregroundMuted,
                          fontSize: type.sm,
                          fontWeight: "600",
                        }}
                      >
                        {section.label}
                      </Text>
                      <Text
                        testID={`inbox-sidebar-bucket-count-${section.key}`}
                        style={{
                          color: colors.foregroundMuted,
                          fontSize: type.caption,
                          fontVariant: ["tabular-nums"],
                        }}
                      >
                        {section.items.length}
                      </Text>
                    </Pressable>

                    {isExpanded ? (
                      section.key === "done" && section.timeGroups && section.timeGroups.length > 0 ? (
                        <View style={{ gap: 4, paddingTop: 2 }}>
                          {section.timeGroups.map((timeGroup) => {
                            const timeExpanded = !collapsedDoneTimeGroups[timeGroup.key];
                            return (
                              <View key={timeGroup.key} style={{ gap: 1 }}>
                                <Pressable
                                  accessibilityRole="button"
                                  accessibilityLabel={`${timeExpanded ? "折叠" : "展开"}已完成中的${timeGroup.label}分组`}
                                  accessibilityState={{ expanded: timeExpanded }}
                                  testID={`inbox-sidebar-done-time-${timeGroup.key}`}
                                  onPress={() => handleToggleDoneTimeGroup(timeGroup.key)}
                                  style={({ pressed }) => ({
                                    minHeight: Math.max(compact ? 30 : 26, type.lineHeight(type.caption, 1.35) + 8),
                                    paddingLeft: 18,
                                    paddingRight: 8,
                                    paddingVertical: 3,
                                    borderRadius: 5,
                                    flexDirection: "row",
                                    alignItems: "center",
                                    gap: 5,
                                    backgroundColor: pressed ? colors.surface2 : "transparent",
                                  })}
                                >
                                  <Icon
                                    name={timeExpanded ? "ChevronDown" : "ChevronRight"}
                                    size={12}
                                    color={colors.foregroundMuted}
                                  />
                                  <Text
                                    style={{
                                      flex: 1,
                                      color: colors.foregroundMuted,
                                      fontSize: type.caption,
                                      fontWeight: "600",
                                    }}
                                  >
                                    {timeGroup.label}
                                  </Text>
                                  <Text
                                    testID={`inbox-sidebar-done-time-count-${timeGroup.key}`}
                                    style={{
                                      color: colors.foregroundMuted,
                                      fontSize: type.badge,
                                      fontVariant: ["tabular-nums"],
                                    }}
                                  >
                                    {timeGroup.items.length}
                                  </Text>
                                </Pressable>

                                {timeExpanded ? (
                                  <View style={{ gap: 1 }}>
                                    {timeGroup.items.map((ref) => (
                                      <WorkspaceStatusRow
                                        workspaceActivityByHost={workspaceActivityByHost}
                                        memberWork={memberWork.get(ref.key)}
                                        failureState={workspaceFailureState.get(ref.key)}
                                        lead={leadAgents.get(ref.key)}
                                        key={ref.key}
                                        reference={ref}
                                        activeKey={activeWorkspaceKey}
                                        compact={compact}
                                        showHost={isMultiHost}
                                        hostLabel={hostLabelById.get(ref.hostId) ?? null}
                                        nowMs={nowMs}
                                        nested
                                        inPinnedGroup={timeGroup.key === "pinned"}
                                        theme={theme}
                                        onOpen={handleOpenWorkspace}
                                      />
                                    ))}
                                  </View>
                                ) : null}
                              </View>
                            );
                          })}
                        </View>
                      ) : section.items.length > 0 ? (
                        <View style={{ gap: 1 }}>
                          {section.items.map((ref) => (
                            <WorkspaceStatusRow
                              workspaceActivityByHost={workspaceActivityByHost}
                              memberWork={memberWork.get(ref.key)}
                              failureState={workspaceFailureState.get(ref.key)}
                              lead={leadAgents.get(ref.key)}
                              key={ref.key}
                              reference={ref}
                              activeKey={activeWorkspaceKey}
                              compact={compact}
                              showHost={isMultiHost}
                              hostLabel={hostLabelById.get(ref.hostId) ?? null}
                              nowMs={nowMs}
                              theme={theme}
                              onOpen={handleOpenWorkspace}
                            />
                          ))}
                        </View>
                      ) : (
                        <Text
                          testID="inbox-sidebar-running-empty"
                          style={{
                            paddingLeft: 26,
                            paddingVertical: 4,
                            color: colors.foregroundMuted,
                            fontSize: type.caption,
                          }}
                        >
                          当前无运行中工作区
                        </Text>
                      )
                    ) : null}
                  </View>
                );
              })}
            </ScrollView>
          ) : null}
        </View>

        <QuickInboxPopover
          preview={preview}
          theme={theme}
          openScreen={openInboxScreen}
        />
        <BotPanelSurface
          target={botPanel.target}
          surface={botSurface}
          activeAgent={activeAgent}
          onClose={botPanel.close}
          theme={theme}
          compact={compact}
        />
      </View>
    );
  };
}
