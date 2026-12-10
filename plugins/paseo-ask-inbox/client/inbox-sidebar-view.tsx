import type { PluginTheme, PluginWorkspaceSnapshot } from "@getpaseo/plugin";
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
import { Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import { memo, useCallback, useEffect, useMemo, useState, type ComponentType } from "react";
import { Pressable, Text, View } from "react-native";
import { summarizeQuestionTitle } from "../shared/question-parser";
import { ASK_INBOX_SCREEN_ID, type InboxItem } from "../shared/types";
import {
  buildWorkspaceStatusSummary,
  compareSidebarWorkspaces,
  createInitialExpandedBuckets,
  formatWorkspaceMetaLine,
  isVisibleSidebarWorkspace,
  resolveWorkspaceStatusBucket,
  type ExpandedWorkspaceBuckets,
  type WorkspaceStatusBucketKey,
} from "../shared/workspace-sidebar-groups";
import { formatHostIssueLabel, formatSyncingHostNotice } from "./cross-host-store";
import { hasVisibleDraft, useDraftStoreVersion } from "./draft-store";
import { useInboxPreview } from "./hover-preview";
import { useCrossHostInbox } from "./inbox-data";
import { NativeDeviceDraftBridge } from "./native-draft-bridge";
import { QuickInboxPopover } from "./quick-popover";
import {
  formatRecoveryBadgeLabel,
  useWorkspaceRecoveries,
} from "./resume-store";
import { focusAgentOnHost } from "./rpc-bridge";
import { useRegisterInboxSidebarView } from "./sidebar-view-state";

function groupWorkspaceByStatus(workspace: PluginWorkspaceSnapshot): WorkspaceStatusBucketKey {
  return resolveWorkspaceStatusBucket(workspace.indicator, workspace.status);
}

const VISIBLE_WORKSPACES_QUERY = {
  where: isVisibleSidebarWorkspace,
  orderBy: compareSidebarWorkspaces,
  groupBy: groupWorkspaceByStatus,
} as const;

function inboxRowSubtitle(item: InboxItem): string {
  if (item.kind === "report") {
    return item.summary || "定时汇报待阅";
  }
  if (item.kind === "permission") {
    return `待审批 · ${item.requestTitle}`;
  }
  if (item.kind === "error") {
    return `出错 · ${item.errorMessage}`;
  }
  return summarizeQuestionTitle(item.questions[0]?.title ?? "待回复");
}

function inboxDotColor(kind: InboxItem["kind"], colors: PluginTheme["colors"]): string {
  if (kind === "permission") return colors.statusWarning;
  if (kind === "error") return colors.statusDanger;
  if (kind === "report") return colors.foregroundMuted;
  return colors.accent;
}

function bucketDotColor(key: WorkspaceStatusBucketKey, colors: PluginTheme["colors"]): string {
  if (key === "running") return colors.statusSuccess;
  if (key === "needs_input") return colors.statusWarning;
  if (key === "failed") return colors.statusDanger;
  if (key === "attention") return colors.accent;
  return colors.foregroundMuted;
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

interface WorkspaceStatusRowProps {
  readonly reference: WorkspaceRef;
  readonly activeKey: string | null;
  readonly compact: boolean;
  readonly showHost: boolean;
  readonly hostLabel: string | null;
  readonly nowMs: number;
  readonly theme: PluginTheme;
  readonly onOpen: (ref: WorkspaceRef) => void;
}

const WorkspaceStatusRow = memo(function WorkspaceStatusRow({
  reference,
  activeKey,
  compact,
  showHost,
  hostLabel,
  nowMs,
  theme,
  onOpen,
}: WorkspaceStatusRowProps) {
  const workspace = useWorkspace(reference);
  const recoveries = useWorkspaceRecoveries(reference.id);
  const handlePress = useCallback(() => {
    onOpen(reference);
  }, [onOpen, reference]);

  if (!workspace) return null;

  const colors = theme.colors;
  const isActive = activeKey === reference.key;
  const title = (workspace.title ?? workspace.name).trim() || workspace.name;
  const activityIso = workspace.statusEnteredAt ?? workspace.lastPromptAt ?? workspace.createdAt;
  const metaLine = formatWorkspaceMetaLine({
    projectDisplayName: workspace.projectDisplayName,
    hostLabel,
    showHost,
    activityIso,
    nowMs,
  });
  const activeResume = recoveries[0] ?? null;
  const resumeLabel = activeResume ? formatRecoveryBadgeLabel(activeResume, nowMs) : "";

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`打开工作区 ${title}`}
      testID={`inbox-sidebar-workspace-${workspace.id}`}
      onPress={handlePress}
      style={({ pressed }) => ({
        minHeight: compact ? 42 : 34,
        paddingLeft: 22,
        paddingRight: 8,
        paddingVertical: compact ? 7 : 5,
        borderRadius: 7,
        backgroundColor: isActive || pressed ? colors.surface2 : "transparent",
        justifyContent: "center",
        gap: 2,
      })}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
        <Text
          numberOfLines={1}
          style={{
            flex: 1,
            color: colors.foreground,
            fontSize: compact ? 12.5 : 12,
            lineHeight: compact ? 17 : 16,
            fontWeight: isActive ? "600" : "500",
          }}
        >
          {title}
        </Text>
        {workspace.pinnedAt ? (
          <Text
            style={{
              color: colors.foregroundMuted,
              fontSize: 10,
              fontWeight: "600",
            }}
          >
            置顶
          </Text>
        ) : null}
      </View>

      {metaLine || resumeLabel ? (
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          {metaLine ? (
            <Text
              numberOfLines={1}
              style={{
                flexShrink: 1,
                color: colors.foregroundMuted,
                fontSize: 10.5,
                lineHeight: 14,
                fontVariant: ["tabular-nums"],
              }}
            >
              {metaLine}
            </Text>
          ) : null}
          {resumeLabel ? (
            <Text
              numberOfLines={1}
              style={{
                color: colors.accent,
                fontSize: 10.5,
                lineHeight: 14,
                fontWeight: "600",
                fontVariant: ["tabular-nums"],
              }}
            >
              {resumeLabel}
            </Text>
          ) : null}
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
    const inbox = useCrossHostInbox();
    useDraftStoreVersion();
    const { items } = inbox;
    const preview = useInboxPreview(!compact && layout.platform === "web", items);
    const { close: closePreview } = preview;
    const workspaceGroups = useWorkspaces(VISIBLE_WORKSPACES_QUERY);
    const agentRefs = useAgents();
    const hosts = useHosts();

    const [workspacesOpen, setWorkspacesOpen] = useState(false);
    const [expandedBuckets, setExpandedBuckets] = useState<ExpandedWorkspaceBuckets>(
      createInitialExpandedBuckets,
    );
    const [nowMs, setNowMs] = useState(() => Date.now());

    useEffect(() => {
      const timer = setInterval(() => {
        setNowMs(Date.now());
      }, 60_000);
      return () => clearInterval(timer);
    }, []);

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

    const openInboxScreen = useCallback(
      (input: PluginOpenScreenInput) => {
        closePreview();
        openScreen(input);
        dismiss();
      },
      [closePreview, dismiss],
    );

    const handleOpenFullInbox = useCallback(() => {
      openInboxScreen({ screenId: ASK_INBOX_SCREEN_ID });
    }, [openInboxScreen]);

    const handleOpenInboxItem = useCallback(
      (item: InboxItem) => {
        closePreview();
        const hostState = inbox.hostStates.get(item.serverId);
        if (item.kind === "report" || (hostState && hostState.status !== "online")) {
          openInboxScreen({
            screenId: ASK_INBOX_SCREEN_ID,
            params: {
              agentId: item.agentId,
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
      [agentRefByKey, closePreview, dismiss, inbox.hostStates, navigation, openInboxScreen],
    );

    const handleToggleWorkspaces = useCallback(() => {
      closePreview();
      if (workspacesOpen) {
        setWorkspacesOpen(false);
        setExpandedBuckets(createInitialExpandedBuckets());
      } else {
        setWorkspacesOpen(true);
      }
    }, [closePreview, workspacesOpen]);

    const handleToggleBucket = useCallback((key: WorkspaceStatusBucketKey) => {
      setExpandedBuckets((prev) => ({
        ...prev,
        [key]: !prev[key],
      }));
    }, []);

    const handleOpenWorkspace = useCallback(
      (ref: WorkspaceRef) => {
        closePreview();
        navigation.openWorkspace(ref);
      },
      [closePreview, navigation],
    );

    const activeWorkspaceKey = active.workspace?.key ?? null;
    const count = items.length;
    const hasHostIssues = inbox.hostIssues.length > 0;
    const statusNoticeLabel = [
      ...inbox.hostIssues.map(formatHostIssueLabel),
      ...(!inbox.isLoading ? inbox.syncingHosts.map(formatSyncingHostNotice) : []),
    ].join(" · ");
    const syncingLabel =
      inbox.syncingHostLabels.length > 0
        ? `正在同步 ${inbox.syncingHostLabels.join("、")}…`
        : "正在同步收件箱…";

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
              <Icon name="Inbox" size={14} color={colors.foregroundMuted} />
              <Text
                style={{
                  color: colors.foreground,
                  fontSize: 12,
                  fontWeight: "600",
                }}
              >
                收件箱
              </Text>
              {count > 0 ? (
                <View
                  testID="inbox-sidebar-count-badge"
                  style={{
                    minWidth: 18,
                    height: 18,
                    paddingHorizontal: 5,
                    borderRadius: 9,
                    backgroundColor: colors.accent,
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                >
                  <Text
                    style={{
                      color: colors.accentForeground,
                      fontSize: 10.5,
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

          {statusNoticeLabel ? (
            hasHostIssues ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="重试异常主机同步"
                testID="inbox-sidebar-host-issue"
                onPress={() => inbox.refetch()}
                style={({ pressed }) => ({
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 6,
                  marginHorizontal: 8,
                  marginBottom: 4,
                  paddingHorizontal: 8,
                  paddingVertical: 5,
                  borderRadius: 7,
                  backgroundColor: pressed ? colors.surface2 : colors.surface1,
                })}
              >
                <Icon name="AlertTriangle" size={12} color={colors.statusWarning} />
                <Text
                  numberOfLines={1}
                  style={{
                    flex: 1,
                    color: colors.foregroundMuted,
                    fontSize: 11,
                  }}
                >
                  {statusNoticeLabel}
                </Text>
                <Icon name="RefreshCw" size={11} color={colors.foregroundMuted} />
              </Pressable>
            ) : (
              <View
                testID="inbox-sidebar-host-syncing"
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 6,
                  marginHorizontal: 8,
                  marginBottom: 4,
                  paddingHorizontal: 8,
                  paddingVertical: 4,
                  borderRadius: 7,
                  backgroundColor: colors.surface1,
                }}
              >
                <Icon name="Clock" size={11} color={colors.foregroundMuted} />
                <Text
                  numberOfLines={1}
                  style={{
                    flex: 1,
                    color: colors.foregroundMuted,
                    fontSize: 11,
                  }}
                >
                  {statusNoticeLabel}
                </Text>
              </View>
            )
          ) : null}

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
                const itemHasDraft = hasVisibleDraft(item.fingerprint);
                const itemIsCached = inbox.hostStates.get(item.serverId)?.isCachedDisplay === true;

                return (
                  <View
                    key={item.fingerprint}
                    onPointerEnter={(event) => preview.enterRow(event, item.fingerprint)}
                    onPointerLeave={preview.leave}
                  >
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={`处理 ${item.agentTitle}`}
                      testID={`inbox-sidebar-item-${item.agentId}`}
                      onPress={() => handleOpenInboxItem(item)}
                      style={({ pressed }) => ({
                        minHeight: compact ? 46 : 38,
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
                            backgroundColor: inboxDotColor(item.kind, colors),
                          }}
                        />
                        <Text
                          numberOfLines={1}
                          style={{
                            flex: 1,
                            color: colors.foreground,
                            fontSize: compact ? 13 : 12.5,
                            lineHeight: compact ? 18 : 17,
                            fontWeight: isPreviewed || isActiveAgent ? "600" : "500",
                          }}
                        >
                          {item.agentTitle}
                        </Text>
                        {itemIsCached ? (
                          <View
                            testID={`inbox-view-cache-badge-${item.agentId}`}
                            style={{
                              paddingHorizontal: 4,
                              paddingVertical: 1,
                              borderRadius: 4,
                              borderWidth: 1,
                              borderColor: colors.border,
                              backgroundColor: colors.surface0,
                            }}
                          >
                            <Text
                              style={{
                                color: colors.foregroundMuted,
                                fontSize: 9.5,
                                fontWeight: "600",
                              }}
                            >
                              缓存
                            </Text>
                          </View>
                        ) : null}
                        {itemHasDraft ? (
                          <View
                            testID={`inbox-view-draft-badge-${item.agentId}`}
                            style={{
                              paddingHorizontal: 4,
                              paddingVertical: 1,
                              borderRadius: 4,
                              borderWidth: 1,
                              borderColor: colors.accent,
                              backgroundColor: colors.surface0,
                            }}
                          >
                            <Text
                              style={{ color: colors.accent, fontSize: 9.5, fontWeight: "700" }}
                            >
                              草稿
                            </Text>
                          </View>
                        ) : null}
                        <Text
                          numberOfLines={1}
                          style={{
                            color: colors.foregroundMuted,
                            fontSize: 10,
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
                          fontSize: compact ? 12 : 11,
                          lineHeight: compact ? 16 : 15,
                          paddingLeft: 13,
                        }}
                      >
                        {inboxRowSubtitle(item)}
                      </Text>
                    </Pressable>
                  </View>
                );
              })
            ) : inbox.isLoading ? (
              <View style={{ paddingHorizontal: 10, paddingVertical: 14 }}>
                <Text style={{ color: colors.foregroundMuted, fontSize: 11.5 }}>
                  {syncingLabel}
                </Text>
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
                  <Icon name="CheckCircle2" size={14} color={colors.statusSuccess} />
                  <Text
                    style={{
                      color: colors.foreground,
                      fontSize: 12.5,
                      fontWeight: "600",
                    }}
                  >
                    已全部清空
                  </Text>
                </View>
                <Text
                  style={{
                    color: colors.foregroundMuted,
                    fontSize: 11,
                    lineHeight: 16,
                  }}
                >
                  暂无待回复、审批或未读汇报
                </Text>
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
                    paddingHorizontal: 9,
                    paddingVertical: compact ? 7 : 5,
                    borderRadius: 7,
                    borderWidth: 1,
                    borderColor: colors.border,
                    backgroundColor: pressed ? colors.surface2 : "transparent",
                  })}
                >
                  <Icon name="History" size={12} color={colors.foregroundMuted} />
                  <Text
                    style={{
                      color: colors.foreground,
                      fontSize: 11.5,
                      fontWeight: "500",
                    }}
                  >
                    打开收件箱 / 历史
                  </Text>
                </Pressable>
              </View>
            )}
          </ScrollView>
        </View>

        <View
          testID="inbox-sidebar-workspaces-drawer"
          style={{
            borderTopWidth: 1,
            borderTopColor: colors.border,
            flexShrink: workspacesOpen ? 1 : 0,
            maxHeight: workspacesOpen ? (count === 0 ? "70%" : "56%") : undefined,
          }}
        >
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={workspacesOpen ? "折叠 Workspaces" : "展开 Workspaces"}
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
                size={14}
                color={colors.foregroundMuted}
              />
              <Text
                style={{
                  color: workspacesOpen ? colors.foreground : colors.foregroundMuted,
                  fontSize: 12,
                  fontWeight: "600",
                }}
              >
                Workspaces
              </Text>
            </View>

            <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
              {summary.runningCount > 0 ? (
                <View
                  testID="inbox-sidebar-running-pill"
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 4,
                    paddingHorizontal: 6,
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
                      fontSize: 10.5,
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
                  fontSize: 11,
                  fontVariant: ["tabular-nums"],
                }}
              >
                {summary.totalCount}
              </Text>
            </View>
          </Pressable>

          {workspacesOpen ? (
            <ScrollView
              testID="inbox-sidebar-workspaces-body"
              style={{ flexShrink: 1 }}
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
                        minHeight: compact ? 34 : 28,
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
                        size={12}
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
                          fontSize: 11.5,
                          fontWeight: "600",
                        }}
                      >
                        {section.label}
                      </Text>
                      <Text
                        testID={`inbox-sidebar-bucket-count-${section.key}`}
                        style={{
                          color: colors.foregroundMuted,
                          fontSize: 11,
                          fontVariant: ["tabular-nums"],
                        }}
                      >
                        {section.items.length}
                      </Text>
                    </Pressable>

                    {isExpanded ? (
                      section.items.length > 0 ? (
                        <View style={{ gap: 1 }}>
                          {section.items.map((ref) => (
                            <WorkspaceStatusRow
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
                            fontSize: 11,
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
          inbox={inbox}
          preview={preview}
          theme={theme}
          openScreen={openInboxScreen}
        />
      </View>
    );
  };
}
