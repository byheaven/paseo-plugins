import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, Loading, ScrollView, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  formatOverviewGoalItemCount,
  formatQuickCaptureReceipt,
  type OverviewExecutionItem,
  type OverviewGoal,
  type OverviewProject,
  type ProposalFeedback,
  type QuickCaptureItem,
} from "../shared/project-overview";
import { useCrossHostOverview } from "./overview-store";
import {
  addOverviewCaptureOnHost,
  dispatchOverviewItemOnHost,
  mutateOverviewGoalOnHost,
  recoverOverviewCapturesOnPrimary,
  refreshOverviewOnConnectedHosts,
  resetOverviewBrakeOnHost,
  settleOverviewItemOnHost,
  undoOverviewCaptureOnHost,
} from "./rpc-bridge";
import { accentTextColor, typeScale } from "./theme";
import { VisionEditorView } from "./vision-editor-view";

function statusTagLabel(item: OverviewExecutionItem): string {
  if (item.status === "in-progress") return "进行中";
  if (item.status === "done") return "已完成";
  if (item.proposalFeedback === "not_adopted") return "未采纳";
  if (item.proposalFeedback === "spark" || (item.track === "spark" && item.status === "open")) return "灵感";
  if (item.status === "dropped") return "已放弃";
  if (item.kind === "proposal") return "AI 提议";
  if (item.kind === "idea") return "闪念";
  if (item.kind === "decision") return "待拍板";
  return "待推进";
}

const FEEDBACK_TOAST: Record<Exclude<ProposalFeedback, "not_adopted">, string> = {
  spark: "已留作灵感",
  low_quality_noise: "已标为低质",
};

function makeClientRequestId(): string {
  return `req-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

export function ProjectsOverviewView({
  theme,
  compact,
  onOpenAgent,
}: {
  readonly theme: PluginTheme;
  readonly compact: boolean;
  readonly onOpenAgent?: (serverId: string, agentId: string) => void;
}) {
  const overview = useCrossHostOverview();
  const colors = theme.colors;
  const accentText = accentTextColor(theme);
  const type = typeScale(theme, compact);
  const toast = useToast();

  const [visionProjectKey, setVisionProjectKey] = useState<string | null>(null);
  const [expandedGoalKey, setExpandedGoalKey] = useState<string | null>(null);
  // Feedback given while a goal stays open, so a declined proposal holds its place for a finer answer.
  const [recentFeedback, setRecentFeedback] = useState<Record<string, ProposalFeedback>>({});
  const [showAllGoalItems, setShowAllGoalItems] = useState<Record<string, boolean>>({});
  const [expandedGithubProject, setExpandedGithubProject] = useState<Record<string, boolean>>({});
  const [showAllGithubItems, setShowAllGithubItems] = useState<Record<string, boolean>>({});
  const [addingGoalProject, setAddingGoalProject] = useState<string | null>(null);
  const [newGoalTitle, setNewGoalTitle] = useState("");
  const [editingGoal, setEditingGoal] = useState<{
    readonly projectKey: string;
    readonly goalId: string;
    readonly title: string;
    readonly note: string;
    readonly expectedRevision: string;
    readonly expectedFullRevision: string;
  } | null>(null);
  const [captureText, setCaptureText] = useState("");
  const [captureSubmitting, setCaptureSubmitting] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [localReceipt, setLocalReceipt] = useState<{
    readonly item: QuickCaptureItem;
    readonly createdAtMs: number;
  } | null>(null);
  const [recoveryTick, setRecoveryTick] = useState(0);
  const pendingCaptureReqIdRef = useRef<string | null>(null);
  const lastRecoveredAttemptRef = useRef<{ key: string; atMs: number } | null>(null);

  const readHostId = overview.primaryHostId ?? overview.activeHostId;
  const writeHostId = overview.primaryHostId;
  const captureDispatchMode = overview.captureDispatchMode;

  // Trigger capture recovery only after all connected hosts report roles and a unique online primary is confirmed (never in scheduled mode).
  useEffect(() => {
    if (
      overview.captureDispatchMode === "scheduled" ||
      !overview.recoveryReady ||
      overview.multiPrimaryConflict ||
      !overview.primaryHostId ||
      overview.pendingCaptureCount <= 0
    ) {
      if (overview.pendingCaptureCount <= 0) {
        lastRecoveredAttemptRef.current = null;
      }
      return;
    }

    const hostId = overview.primaryHostId;
    const retryAtMs = overview.nextPendingCaptureRetryAtMs ?? 0;
    const nowMs = Date.now();
    const delayMs = retryAtMs > nowMs ? retryAtMs - nowMs : 0;
    const attemptKey = `${hostId}:${overview.pendingCaptureCount}:${retryAtMs}`;

    let cancelled = false;
    let fallbackTimer: ReturnType<typeof setTimeout> | null = null;
    const runRecovery = () => {
      if (cancelled) return;
      const prev = lastRecoveredAttemptRef.current;
      if (prev && prev.key === attemptKey) {
        const elapsed = Date.now() - prev.atMs;
        if (elapsed < 5_000) {
          fallbackTimer = setTimeout(() => {
            if (!cancelled) setRecoveryTick((t) => t + 1);
          }, 5_000 - elapsed + 50);
          return;
        }
      }
      lastRecoveredAttemptRef.current = { key: attemptKey, atMs: Date.now() };
      void recoverOverviewCapturesOnPrimary(hostId).then((ok) => {
        if (cancelled) return;
        if (!ok && lastRecoveredAttemptRef.current?.key === attemptKey) {
          lastRecoveredAttemptRef.current = null;
          fallbackTimer = setTimeout(() => {
            if (!cancelled) setRecoveryTick((t) => t + 1);
          }, 10_000);
        }
      });
    };

    if (delayMs === 0) {
      runRecovery();
      return () => {
        cancelled = true;
        if (fallbackTimer) clearTimeout(fallbackTimer);
      };
    }

    const timer = setTimeout(() => {
      if (!cancelled) {
        lastRecoveredAttemptRef.current = null;
        setRecoveryTick((t) => t + 1);
      }
    }, Math.min(delayMs, 300_000));
    return () => {
      cancelled = true;
      clearTimeout(timer);
      if (fallbackTimer) clearTimeout(fallbackTimer);
    };
  }, [
    overview.captureDispatchMode,
    overview.recoveryReady,
    overview.multiPrimaryConflict,
    overview.primaryHostId,
    overview.pendingCaptureCount,
    overview.nextPendingCaptureRetryAtMs,
    recoveryTick,
  ]);

  const exceptionCount = useMemo(() => {
    let count = 0;
    for (const proj of overview.projects) {
      if (proj.brakeTripped) count += 1;
      for (const goal of proj.goals) {
        if (goal.status === "behind") count += 1;
      }
    }
    return count;
  }, [overview.projects]);

  const latestCapture = useMemo(() => {
    if (overview.captureStatusUnavailable) return null;
    if (localReceipt) {
      const liveMatch = overview.recentCaptures.find((c) => c.id === localReceipt.item.id);
      if (liveMatch) return liveMatch;
      if (overview.fetchedAtMs <= localReceipt.createdAtMs) return localReceipt.item;
    }
    return overview.recentCaptures[0] ?? null;
  }, [localReceipt, overview.captureStatusUnavailable, overview.recentCaptures, overview.fetchedAtMs]);

  if (visionProjectKey && readHostId) {
    return (
      <VisionEditorView
        theme={theme}
        compact={compact}
        projects={overview.projects}
        initialProjectKey={visionProjectKey}
        readHostId={readHostId}
        writeHostId={writeHostId}
        onBack={() => setVisionProjectKey(null)}
        onSaved={() => void refreshOverviewOnConnectedHosts(false)}
      />
    );
  }

  const handleCaptureSubmit = async () => {
    const trimmed = captureText.trim();
    if (!trimmed || captureSubmitting) return;
    if (!writeHostId) {
      toast.show("主写入主机当前离线，暂无法记录新速记", { variant: "error" });
      return;
    }
    setCaptureSubmitting(true);
    const reqId = pendingCaptureReqIdRef.current ?? makeClientRequestId();
    pendingCaptureReqIdRef.current = reqId;
    try {
      const res = await addOverviewCaptureOnHost(writeHostId, {
        text: trimmed,
        clientRequestId: reqId,
      });
      if (!res.ok) {
        toast.show(res.error ?? "速记保存失败", { variant: "error" });
        return;
      }
      pendingCaptureReqIdRef.current = null;
      setCaptureText("");
      if (res.item) setLocalReceipt({ item: res.item, createdAtMs: Date.now() });
    } catch (err) {
      toast.show(err instanceof Error ? err.message : "速记保存失败", { variant: "error" });
    } finally {
      setCaptureSubmitting(false);
    }
  };

  const handleUndoCapture = async (captureId: string) => {
    if (!writeHostId) return;
    setBusyKey(`undo:${captureId}`);
    try {
      const res = await undoOverviewCaptureOnHost(writeHostId, captureId);
      if (res.ok && res.removed) {
        setLocalReceipt((prev) => (prev?.item.id === captureId ? null : prev));
        toast.show("已撤销该条速记", { variant: "success" });
      } else if (res.ok) {
        toast.show("未找到可撤销的速记记录", { variant: "error" });
      } else {
        toast.show(res.error ?? "无法撤销", { variant: "error" });
      }
    } catch (err) {
      toast.show(err instanceof Error ? err.message : "撤销速记失败", { variant: "error" });
    } finally {
      setBusyKey(null);
    }
  };

  const handleAddGoal = async (projectKey: string) => {
    const title = newGoalTitle.trim();
    if (!title || !writeHostId) return;
    setBusyKey(`add-goal:${projectKey}`);
    try {
      const res = await mutateOverviewGoalOnHost(writeHostId, {
        action: "add",
        projectKey,
        title,
        ...(overview.humanRevision ? { expectedRevision: overview.humanRevision } : {}),
      });
      if (!res.ok) {
        toast.show(res.error ?? "添加目标失败", { variant: "error" });
        return;
      }
      setNewGoalTitle("");
      setAddingGoalProject(null);
      toast.show("目标已保存并同步至 Obsidian", { variant: "success" });
    } catch (err) {
      toast.show(err instanceof Error ? err.message : "添加目标失败", { variant: "error" });
    } finally {
      setBusyKey(null);
    }
  };

  const handleSaveGoalEdit = async () => {
    if (!editingGoal || !writeHostId) return;
    const title = editingGoal.title.trim();
    if (!title) return;
    if (!editingGoal.expectedRevision) {
      toast.show("缺少目标版本号，请刷新后重试", { variant: "error" });
      return;
    }
    setBusyKey(`edit-goal:${editingGoal.goalId}`);
    try {
      const res = await mutateOverviewGoalOnHost(writeHostId, {
        action: "update",
        projectKey: editingGoal.projectKey,
        goalId: editingGoal.goalId,
        title,
        note: editingGoal.note.trim() || null,
        expectedRevision: editingGoal.expectedRevision,
      });
      if (!res.ok) {
        toast.show(res.error ?? "更新目标失败", { variant: "error" });
        return;
      }
      setEditingGoal(null);
      toast.show("目标已更新并同步至 Obsidian", { variant: "success" });
    } catch (err) {
      toast.show(err instanceof Error ? err.message : "更新目标失败", { variant: "error" });
    } finally {
      setBusyKey(null);
    }
  };

  const handleDeleteGoal = async (projectKey: string, goalId: string, frozenFullRevision?: string) => {
    if (!writeHostId) return;
    const expectedRevision = frozenFullRevision ?? overview.revision;
    if (!expectedRevision) {
      toast.show("缺少总览文件版本号，请刷新后重试", { variant: "error" });
      return;
    }
    setBusyKey(`del-goal:${goalId}`);
    try {
      const res = await mutateOverviewGoalOnHost(writeHostId, {
        action: "delete",
        projectKey,
        goalId,
        expectedRevision,
      });
      if (!res.ok) {
        toast.show(res.error ?? "删除目标失败", { variant: "error" });
        return;
      }
      setEditingGoal(null);
      setExpandedGoalKey(null);
      toast.show("目标已移除", { variant: "success" });
    } catch (err) {
      toast.show(err instanceof Error ? err.message : "删除目标失败", { variant: "error" });
    } finally {
      setBusyKey(null);
    }
  };

  const handleDispatchItem = async (
    projectKey: string,
    goalId: string | undefined,
    item: OverviewExecutionItem,
    force = false,
  ) => {
    if (!writeHostId) return;
    setBusyKey(`dispatch:${item.itemKey}`);
    try {
      const res = await dispatchOverviewItemOnHost(writeHostId, {
        projectKey,
        ...(goalId ? { goalId } : {}),
        itemKey: item.itemKey,
        title: item.title,
        ...(item.rationale ? { note: item.rationale } : {}),
        ...(item.url ? { url: item.url } : {}),
        ...(force ? { force: true } : {}),
      });
      if (res.ok) {
        toast.show(`已交给 ${res.botName ?? "归属 Manager"} 评估推进`, { variant: "success" });
      } else {
        toast.show(res.error ?? "交办失败", { variant: "error" });
      }
    } catch (err) {
      toast.show(err instanceof Error ? err.message : "交办失败", { variant: "error" });
    } finally {
      setBusyKey(null);
    }
  };

  const handleProposalFeedback = async (
    project: OverviewProject,
    goalId: string,
    item: OverviewExecutionItem,
    feedback: ProposalFeedback,
  ) => {
    if (!writeHostId) return;
    // A host that has not updated yet accepts only the original "dropped" answer.
    const acceptsFeedback = project.pausedProposalClasses !== undefined;
    setBusyKey(`feedback:${item.itemKey}`);
    try {
      const res = await settleOverviewItemOnHost(writeHostId, {
        projectKey: project.key,
        goalId,
        itemId: item.id,
        status: "dropped",
        outcome: acceptsFeedback ? feedback : "dropped",
      });
      if (!res.ok) {
        toast.show(res.error ?? "操作失败", { variant: "error" });
        return;
      }
      if (acceptsFeedback) setRecentFeedback((prev) => ({ ...prev, [item.itemKey]: feedback }));
      if (feedback !== "not_adopted") toast.show(FEEDBACK_TOAST[feedback], { variant: "success" });
    } catch (err) {
      toast.show(err instanceof Error ? err.message : "操作失败", { variant: "error" });
    } finally {
      setBusyKey(null);
    }
  };

  const handleResetBrake = async (projectKey: string, category?: string) => {
    if (!writeHostId) return;
    setBusyKey(`brake:${projectKey}`);
    try {
      const res = await resetOverviewBrakeOnHost(writeHostId, projectKey, category);
      if (res.ok) {
        toast.show(category ? `已恢复「${category}」提议` : "已恢复该项目自主推进", { variant: "success" });
      } else {
        toast.show(res.error ?? "恢复失败", { variant: "error" });
      }
    } catch (err) {
      toast.show(err instanceof Error ? err.message : "恢复失败", { variant: "error" });
    } finally {
      setBusyKey(null);
    }
  };

  if (overview.isLoading) {
    return (
      <View style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: 32 }}>
        <Loading />
      </View>
    );
  }

  if (!overview.enabled || overview.projects.length === 0) {
    return (
      <View
        testID="projects-overview-empty"
        style={{
          flex: 1,
          alignItems: "center",
          justifyContent: "center",
          padding: 32,
          backgroundColor: colors.surface0,
        }}
      >
        <View
          style={{
            maxWidth: 460,
            padding: 24,
            borderRadius: 14,
            borderWidth: 1,
            borderColor: colors.border,
            backgroundColor: colors.surface1,
            gap: 10,
          }}
        >
          <Text style={{ color: colors.foreground, fontSize: type.lg, fontWeight: "600" }}>
            项目总览尚未配置
          </Text>
          <Text
            style={{
              color: colors.foregroundMuted,
              fontSize: type.sm,
              lineHeight: type.lineHeight(type.sm, 1.55),
            }}
          >
            在收件箱插件设置中开启「项目总览」，绑定开放 Markdown 总览文件、各项目 Vision 路径与主写入主机后，这里会安静呈现各项目核心目标、成对指标与零选择速记。
          </Text>
          {overview.overviewError ? (
            <Text style={{ color: colors.statusWarning, fontSize: type.caption }}>
              {overview.overviewError}
            </Text>
          ) : null}
        </View>
      </View>
    );
  }

  const renderRowAction = (
    label: string,
    color: string,
    disabled: boolean,
    onPress: () => void,
    accessibilityLabel = label,
  ) => (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      disabled={disabled}
      onPress={onPress}
      hitSlop={{ top: 6, bottom: 6, left: 6, right: 6 }}
      style={({ pressed }) => ({ paddingVertical: compact ? 6 : 2, opacity: disabled ? 0.5 : pressed ? 0.7 : 1 })}
    >
      <Text style={{ color, fontSize: type.badge, fontWeight: color === accentText ? "600" : "400" }}>
        {label}
      </Text>
    </Pressable>
  );

  const renderExecutionRow = (
    project: OverviewProject,
    goalId: string | undefined,
    item: OverviewExecutionItem,
  ) => {
    const projectKey = project.key;
    const label = statusTagLabel(item);
    const isBusy = busyKey === `dispatch:${item.itemKey}` || busyKey === `feedback:${item.itemKey}`;
    const canRefine =
      overview.canWrite && Boolean(goalId) && recentFeedback[item.itemKey] === "not_adopted";
    return (
      <View
        key={item.itemKey}
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          paddingVertical: 3,
        }}
      >
        <View
          style={{
            minWidth: 52,
            alignItems: "center",
            paddingHorizontal: 6,
            paddingVertical: 1,
            borderRadius: 4,
            backgroundColor: colors.surface2,
          }}
        >
          <Text style={{ color: colors.foregroundMuted, fontSize: type.badge, fontWeight: "500" }}>
            {label}
          </Text>
        </View>
        <Text
          numberOfLines={2}
          style={{
            flex: 1,
            color: item.status === "done" || item.status === "dropped" ? colors.foregroundMuted : colors.foreground,
            fontSize: type.caption,
            lineHeight: type.lineHeight(type.caption, 1.45),
          }}
        >
          {item.issueNumber ? `#${item.issueNumber} ` : ""}
          {item.title}
        </Text>

        {/* "留作灵感" sits where "不要" was, so a double tap can never flag a proposal as noise. */}
        {canRefine ? (
          <View style={{ flexDirection: "row", alignItems: "center", gap: 14 }}>
            {renderRowAction(
              "低质",
              colors.foregroundMuted,
              isBusy,
              () => void handleProposalFeedback(project, goalId!, item, "low_quality_noise"),
              `标为低质，减少同类提议：${item.title}`,
            )}
            {renderRowAction(
              "留作灵感",
              accentText,
              isBusy,
              () => void handleProposalFeedback(project, goalId!, item, "spark"),
              `留作灵感：${item.title}`,
            )}
          </View>
        ) : item.liveSession && onOpenAgent ? (
          <Pressable
            accessibilityRole="button"
            onPress={() => onOpenAgent(item.liveSession!.serverId, item.liveSession!.agentId)}
            style={{ paddingHorizontal: 6, paddingVertical: 2 }}
          >
            <Text style={{ color: accentText, fontSize: type.badge, fontWeight: "600" }}>
              会话 ↗
            </Text>
          </Pressable>
        ) : item.dispatchState === "queued-to-bot" ? (
          <Text style={{ color: colors.foregroundMuted, fontSize: type.badge }}>
            已交 {item.dispatchBotName ?? "Manager"}
          </Text>
        ) : item.dispatchState === "delivery-unknown" && overview.canWrite ? (
          <Pressable
            accessibilityRole="button"
            disabled={isBusy}
            onPress={() => void handleDispatchItem(projectKey, goalId, item, true)}
          >
            <Text style={{ color: colors.statusWarning, fontSize: type.badge, fontWeight: "600" }}>
              待确认 · 重派
            </Text>
          </Pressable>
        ) : item.status === "open" && overview.canWrite ? (
          <View style={{ flexDirection: "row", alignItems: "center", gap: 14 }}>
            {item.autonomy !== "blocked" ? (
              renderRowAction("交办", accentText, isBusy, () =>
                void handleDispatchItem(projectKey, goalId, item, false),
              )
            ) : item.kind !== "decision" ? (
              <Text style={{ color: colors.foregroundMuted, fontSize: type.badge }}>待拍板</Text>
            ) : null}
            {item.origin === "agent" && item.kind === "proposal" && goalId
              ? renderRowAction("不要", colors.foregroundMuted, isBusy, () =>
                  void handleProposalFeedback(project, goalId, item, "not_adopted"),
                )
              : null}
          </View>
        ) : null}
      </View>
    );
  };

  const renderGoalRow = (project: OverviewProject, goal: OverviewGoal, index: number) => {
    const goalKey = `${project.key}:${goal.id}`;
    const isExpanded = expandedGoalKey === goalKey;
    const isEditing = editingGoal?.projectKey === project.key && editingGoal.goalId === goal.id;
    const idxLabel = String(index + 1).padStart(2, "0");
    const goalItems = goal.items.map((it): OverviewExecutionItem => {
      const proposalFeedback = recentFeedback[it.itemKey];
      return proposalFeedback ? { ...it, status: "dropped", proposalFeedback } : it;
    });
    // Answered proposals hold their place until the goal closes; afterwards only kept sparks stay, below live work.
    const holdsPlace = (it: OverviewExecutionItem) =>
      it.status !== "dropped" || ["not_adopted", "spark"].includes(recentFeedback[it.itemKey] ?? "");
    const activeGoalItems = [
      ...goalItems.filter(holdsPlace),
      ...goalItems.filter((it) => !holdsPlace(it) && it.proposalFeedback === "spark" && !recentFeedback[it.itemKey]),
    ];
    const itemCountLabel = formatOverviewGoalItemCount(goal.items);
    const expandedAll = showAllGoalItems[goalKey] === true;
    const visibleItems = expandedAll ? activeGoalItems : activeGoalItems.slice(0, 6);

    return (
      <View
        key={goal.id}
        style={{
          borderTopWidth: index === 0 ? 0 : 1,
          borderTopColor: colors.border,
          paddingVertical: 10,
          gap: 8,
        }}
      >
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded: isExpanded }}
          testID={`overview-goal-${project.key}-${goal.id}`}
          onPress={() => {
            setExpandedGoalKey((cur) => (cur === goalKey ? null : goalKey));
            setRecentFeedback({});
            if (isExpanded && isEditing) setEditingGoal(null);
          }}
          style={({ pressed }) => ({
            flexDirection: "row",
            alignItems: "center",
            gap: 10,
            opacity: pressed ? 0.78 : 1,
          })}
        >
          <Text
            style={{
              color: colors.foregroundMuted,
              fontSize: type.caption,
              fontVariant: ["tabular-nums"],
              width: 20,
            }}
          >
            {idxLabel}
          </Text>
          <Text
            style={{
              flex: 1,
              color: colors.foreground,
              fontSize: type.base,
              fontWeight: isExpanded ? "600" : "400",
              lineHeight: type.lineHeight(type.base, 1.4),
            }}
          >
            {goal.title}
          </Text>
          {goal.status === "behind" ? (
            <View
              style={{
                paddingHorizontal: 6,
                paddingVertical: 2,
                borderRadius: 5,
                borderWidth: 1,
                borderColor: colors.statusWarning,
              }}
            >
              <Text style={{ color: colors.statusWarning, fontSize: type.badge, fontWeight: "600" }}>
                落后
              </Text>
            </View>
          ) : null}
          {itemCountLabel ? (
            <Text
              testID={`overview-goal-count-${project.key}-${goal.id}`}
              numberOfLines={1}
              style={{
                color: colors.foregroundMuted,
                fontSize: type.badge,
                fontVariant: ["tabular-nums"],
                flexShrink: 0,
              }}
            >
              {itemCountLabel}
            </Text>
          ) : null}
          <Icon
            name={isExpanded ? "ChevronDown" : "ChevronRight"}
            size={14}
            color={colors.foregroundMuted}
          />
        </Pressable>

        {isExpanded ? (
          <View
            testID={`overview-goal-drawer-${project.key}-${goal.id}`}
            style={{
              marginLeft: compact ? 0 : 28,
              padding: 12,
              borderRadius: 9,
              borderWidth: 1,
              borderColor: colors.border,
              borderLeftWidth: 2,
              borderLeftColor: goal.status === "behind" ? colors.statusWarning : accentText,
              backgroundColor: colors.surface0,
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
              <Text
                style={{
                  color: goal.status === "behind" ? colors.statusWarning : accentText,
                  fontSize: type.caption,
                  fontWeight: "600",
                  flex: 1,
                }}
              >
                {goal.summary || "Agent 推进中 · 节奏正常，当前无需决策"}
              </Text>
            </View>

            {goal.note && !isEditing ? (
              <Text style={{ color: colors.foregroundMuted, fontSize: type.caption }}>
                说明：{goal.note}
              </Text>
            ) : null}

            {visibleItems.length > 0 ? (
              <View style={{ gap: 4 }}>
                {visibleItems.map((it) => renderExecutionRow(project, goal.id, it))}
                {activeGoalItems.length > 6 ? (
                  <Pressable
                    accessibilityRole="button"
                    onPress={() =>
                      setShowAllGoalItems((prev) => ({ ...prev, [goalKey]: !expandedAll }))
                    }
                    style={{ paddingTop: 2 }}
                  >
                    <Text style={{ color: colors.foregroundMuted, fontSize: type.badge }}>
                      {expandedAll ? "收起多余条目" : `查看全部 ${activeGoalItems.length} 条`}
                    </Text>
                  </Pressable>
                ) : null}
              </View>
            ) : (
              <Text style={{ color: colors.foregroundMuted, fontSize: type.caption }}>
                具体执行项与闪念归类由 Agent 自动维护。
              </Text>
            )}

            {isEditing ? (
              <View style={{ gap: 8, paddingTop: 6, borderTopWidth: 1, borderTopColor: colors.border }}>
                <TextInput
                  value={editingGoal.title}
                  onChangeText={(title) => setEditingGoal((prev) => (prev ? { ...prev, title } : prev))}
                  placeholder="目标名称"
                  placeholderTextColor={colors.foregroundMuted}
                  style={{
                    color: colors.foreground,
                    backgroundColor: colors.surface1,
                    borderWidth: 1,
                    borderColor: colors.border,
                    borderRadius: 7,
                    paddingHorizontal: 10,
                    paddingVertical: 6,
                    fontSize: type.sm,
                  }}
                />
                <TextInput
                  value={editingGoal.note}
                  onChangeText={(note) => setEditingGoal((prev) => (prev ? { ...prev, note } : prev))}
                  placeholder="可选说明"
                  placeholderTextColor={colors.foregroundMuted}
                  style={{
                    color: colors.foreground,
                    backgroundColor: colors.surface1,
                    borderWidth: 1,
                    borderColor: colors.border,
                    borderRadius: 7,
                    paddingHorizontal: 10,
                    paddingVertical: 6,
                    fontSize: type.caption,
                  }}
                />
                <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
                  <Pressable
                    accessibilityRole="button"
                    disabled={busyKey !== null}
                    onPress={() =>
                      void handleDeleteGoal(project.key, goal.id, editingGoal.expectedFullRevision)
                    }
                  >
                    <Text style={{ color: colors.statusDanger, fontSize: type.caption }}>删除目标</Text>
                  </Pressable>
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
                    <Pressable accessibilityRole="button" onPress={() => setEditingGoal(null)}>
                      <Text style={{ color: colors.foregroundMuted, fontSize: type.caption }}>取消</Text>
                    </Pressable>
                    <Pressable
                      accessibilityRole="button"
                      disabled={busyKey !== null}
                      onPress={() => void handleSaveGoalEdit()}
                      style={{
                        paddingHorizontal: 10,
                        paddingVertical: 4,
                        borderRadius: 6,
                        backgroundColor: colors.accent,
                      }}
                    >
                      <Text style={{ color: colors.accentForeground, fontSize: type.caption, fontWeight: "600" }}>
                        保存
                      </Text>
                    </Pressable>
                  </View>
                </View>
              </View>
            ) : (
              <View
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                  paddingTop: 6,
                  borderTopWidth: 1,
                  borderTopColor: colors.border,
                }}
              >
                {overview.canWrite ? (
                  <Pressable
                    accessibilityRole="button"
                    onPress={() =>
                      setEditingGoal({
                        projectKey: project.key,
                        goalId: goal.id,
                        title: goal.title,
                        note: goal.note ?? "",
                        expectedRevision: overview.humanRevision,
                        expectedFullRevision: overview.revision,
                      })
                    }
                  >
                    <Text style={{ color: colors.foregroundMuted, fontSize: type.badge }}>
                      编辑此目标 · 同步 Obsidian
                    </Text>
                  </Pressable>
                ) : (
                  <Text style={{ color: colors.foregroundMuted, fontSize: type.badge }}>
                    只读模式
                  </Text>
                )}
                <Pressable
                  accessibilityRole="button"
                  onPress={() => {
                    setExpandedGoalKey(null);
                    setRecentFeedback({});
                  }}
                >
                  <Text style={{ color: colors.foregroundMuted, fontSize: type.badge }}>收起</Text>
                </Pressable>
              </View>
            )}
          </View>
        ) : null}
      </View>
    );
  };

  const renderProjectCard = (project: OverviewProject) => {
    const isAddingGoal = addingGoalProject === project.key;
    const ghOpen = expandedGithubProject[project.key] === true;

    return (
      <View
        key={project.key}
        testID={`overview-project-card-${project.key}`}
        style={{
          borderRadius: 14,
          borderWidth: 1,
          borderColor: colors.border,
          backgroundColor: colors.surface1,
          padding: compact ? 16 : 20,
          gap: 14,
        }}
      >
        {/* Header */}
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 10,
          }}
        >
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flex: 1, flexWrap: "wrap" }}>
            <Text style={{ color: colors.foreground, fontSize: type.lg, fontWeight: "600" }}>
              {project.label}
            </Text>
            {project.teamRepo ? (
              <View
                style={{
                  paddingHorizontal: 6,
                  paddingVertical: 2,
                  borderRadius: 5,
                  borderWidth: 1,
                  borderColor: colors.border,
                  backgroundColor: colors.surface0,
                }}
              >
                <Text style={{ color: colors.foregroundMuted, fontSize: type.badge }}>团队仓</Text>
              </View>
            ) : null}
            {project.brakeTripped ? (
              <Pressable
                accessibilityRole="button"
                disabled={!overview.canWrite || busyKey === `brake:${project.key}`}
                onPress={() => void handleResetBrake(project.key)}
                style={{
                  paddingHorizontal: 7,
                  paddingVertical: 2,
                  borderRadius: 5,
                  borderWidth: 1,
                  borderColor: colors.statusWarning,
                }}
              >
                <Text style={{ color: colors.statusWarning, fontSize: type.badge, fontWeight: "600" }}>
                  自主已刹车{overview.canWrite ? " · 恢复" : ""}
                </Text>
              </Pressable>
            ) : null}
            {(project.pausedProposalClasses ?? []).map(({ category }) => (
              <Pressable
                key={category}
                accessibilityRole="button"
                accessibilityLabel={`「${category}」类提议已暂停${overview.canWrite ? "，点按恢复" : ""}`}
                testID={`overview-paused-class-${project.key}-${category}`}
                disabled={!overview.canWrite || busyKey === `brake:${project.key}`}
                onPress={() => void handleResetBrake(project.key, category)}
                hitSlop={8}
                style={{
                  maxWidth: "100%",
                  paddingHorizontal: 7,
                  paddingVertical: 2,
                  borderRadius: 5,
                  borderWidth: 1,
                  borderColor: colors.border,
                }}
              >
                <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: type.badge }}>
                  {category}提议已暂停
                  {overview.canWrite ? <Text style={{ color: accentText, fontWeight: "600" }}> · 恢复</Text> : null}
                </Text>
              </Pressable>
            ))}
          </View>

          {project.hasVision ? (
            <Pressable
              accessibilityRole="button"
              testID={`overview-vision-open-${project.key}`}
              onPress={() => setVisionProjectKey(project.key)}
              style={({ pressed }) => ({
                flexDirection: "row",
                alignItems: "center",
                gap: 5,
                paddingHorizontal: 8,
                paddingVertical: 4,
                borderRadius: 7,
                backgroundColor: pressed ? colors.surface2 : "transparent",
              })}
            >
              <Icon
                name="FileText"
                size={13}
                color={colors.foregroundMuted}
              />
              <Text
                style={{
                  color: colors.foregroundMuted,
                  fontSize: type.caption,
                  fontWeight: "500",
                }}
              >
                {compact ? "Vision" : "Vision 全文"}
              </Text>
            </Pressable>
          ) : null}
        </View>

        {/* Paired Core Metrics */}
        <View
          style={{
            borderRadius: 10,
            borderWidth: 1,
            borderColor: colors.border,
            backgroundColor: colors.surface0,
            flexDirection: "row",
            overflow: "hidden",
          }}
        >
          {project.primaryMetric || project.counterMetric ? (
            <>
              <View style={{ flex: 1, paddingHorizontal: 12, paddingVertical: 10, gap: 4 }}>
                <Text
                  numberOfLines={1}
                  style={{ color: colors.foregroundMuted, fontSize: type.badge }}
                >
                  主指标{project.primaryMetric?.name ? ` · ${project.primaryMetric.name}` : ""}
                </Text>
                <View style={{ flexDirection: "row", alignItems: "baseline", gap: 6, flexWrap: "wrap" }}>
                  <Text
                    style={{
                      color: colors.foreground,
                      fontSize: type.lg,
                      fontWeight: "700",
                      fontVariant: ["tabular-nums"],
                    }}
                  >
                    {project.primaryMetric?.value ?? "—"}
                  </Text>
                  {project.primaryMetric?.delta ? (
                    <Text
                      style={{
                        color: /^[+↑]/.test(project.primaryMetric.delta.trim())
                          ? accentText
                          : colors.foregroundMuted,
                        fontSize: type.caption,
                        fontWeight: "500",
                        fontVariant: ["tabular-nums"],
                      }}
                    >
                      {project.primaryMetric.delta}
                    </Text>
                  ) : null}
                </View>
              </View>
              <View style={{ width: 1, backgroundColor: colors.border }} />
              <View style={{ flex: 1, paddingHorizontal: 12, paddingVertical: 10, gap: 4 }}>
                <Text
                  numberOfLines={1}
                  style={{ color: colors.foregroundMuted, fontSize: type.badge }}
                >
                  制衡{project.counterMetric?.name ? ` · ${project.counterMetric.name}` : ""}
                </Text>
                <View style={{ flexDirection: "row", alignItems: "baseline", gap: 6, flexWrap: "wrap" }}>
                  <Text
                    style={{
                      color: colors.foreground,
                      fontSize: type.lg,
                      fontWeight: "700",
                      fontVariant: ["tabular-nums"],
                    }}
                  >
                    {project.counterMetric?.value ?? "—"}
                  </Text>
                  {project.counterMetric?.delta ? (
                    <Text
                      style={{
                        color: colors.foregroundMuted,
                        fontSize: type.caption,
                        fontVariant: ["tabular-nums"],
                      }}
                    >
                      {project.counterMetric.delta}
                    </Text>
                  ) : null}
                </View>
              </View>
            </>
          ) : (
            <View style={{ flex: 1, paddingHorizontal: 12, paddingVertical: 10 }}>
              <Text style={{ color: colors.foregroundMuted, fontSize: type.caption }}>
                核心成对指标由 Agent 定期自动刷新
              </Text>
            </View>
          )}
        </View>

        {/* Core Goals */}
        <View style={{ gap: 2 }}>
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              marginBottom: 4,
            }}
          >
            <Text style={{ color: colors.foregroundMuted, fontSize: type.badge, fontWeight: "500" }}>
              核心目标
            </Text>
            {overview.canWrite ? (
              <Pressable
                accessibilityRole="button"
                testID={`overview-add-goal-btn-${project.key}`}
                hitSlop={8}
                style={{ paddingHorizontal: 6, paddingVertical: 4 }}
                onPress={() => {
                  setAddingGoalProject((cur) => (cur === project.key ? null : project.key));
                  setNewGoalTitle("");
                }}
              >
                <Text style={{ color: colors.foregroundMuted, fontSize: type.badge }}>
                  + 添加目标
                </Text>
              </Pressable>
            ) : null}
          </View>

          {isAddingGoal ? (
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: 8,
                paddingVertical: 6,
              }}
            >
              <TextInput
                value={newGoalTitle}
                onChangeText={setNewGoalTitle}
                onSubmitEditing={() => void handleAddGoal(project.key)}
                placeholder="输入一条清晰的核心目标，回车保存"
                placeholderTextColor={colors.foregroundMuted}
                style={{
                  flex: 1,
                  color: colors.foreground,
                  backgroundColor: colors.surface0,
                  borderWidth: 1,
                  borderColor: colors.accent,
                  borderRadius: 8,
                  paddingHorizontal: 10,
                  paddingVertical: 6,
                  fontSize: type.sm,
                }}
              />
              <Pressable
                accessibilityRole="button"
                disabled={!newGoalTitle.trim() || busyKey !== null}
                onPress={() => void handleAddGoal(project.key)}
                style={{
                  paddingHorizontal: 10,
                  paddingVertical: 6,
                  borderRadius: 7,
                  backgroundColor: colors.accent,
                  opacity: newGoalTitle.trim() ? 1 : 0.5,
                }}
              >
                <Text style={{ color: colors.accentForeground, fontSize: type.caption, fontWeight: "600" }}>
                  保存
                </Text>
              </Pressable>
            </View>
          ) : null}

          {project.goals.length > 0 ? (
            project.goals.map((goal, idx) => renderGoalRow(project, goal, idx))
          ) : (
            <Text style={{ color: colors.foregroundMuted, fontSize: type.caption, paddingVertical: 6 }}>
              暂无目标，点击右上角「+ 添加目标」随时增补。
            </Text>
          )}
        </View>

        {/* Optional collapsed GitHub projection */}
        {project.githubItems.length > 0 || project.githubError ? (
          <View style={{ borderTopWidth: 1, borderTopColor: colors.border, paddingTop: 10, gap: 6 }}>
            <Pressable
              accessibilityRole="button"
              onPress={() =>
                setExpandedGithubProject((prev) => ({
                  ...prev,
                  [project.key]: !prev[project.key],
                }))
              }
              style={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
              }}
            >
              <Text style={{ color: colors.foregroundMuted, fontSize: type.badge }}>
                {project.githubItems.length > 0
                  ? `GitHub 投影（${project.githubItems.length} 条只读${project.githubTruncated ? "+" : ""}）`
                  : project.githubError}
              </Text>
              {project.githubItems.length > 0 ? (
                <Icon
                  name={ghOpen ? "ChevronDown" : "ChevronRight"}
                  size={13}
                  color={colors.foregroundMuted}
                />
              ) : null}
            </Pressable>
            {ghOpen ? (
              <View style={{ gap: 4 }}>
                {(showAllGithubItems[project.key]
                  ? project.githubItems
                  : project.githubItems.slice(0, 12)
                ).map((it) => renderExecutionRow(project, undefined, it))}
                {project.githubItems.length > 12 ? (
                  <Pressable
                    accessibilityRole="button"
                    onPress={() =>
                      setShowAllGithubItems((prev) => ({
                        ...prev,
                        [project.key]: !prev[project.key],
                      }))
                    }
                  >
                    <Text style={{ color: colors.foregroundMuted, fontSize: type.badge }}>
                      {showAllGithubItems[project.key]
                        ? "收起列表"
                        : `查看全部 ${project.githubItems.length} 条`}
                    </Text>
                  </Pressable>
                ) : null}
              </View>
            ) : null}
          </View>
        ) : null}
      </View>
    );
  };

  const renderDesktopCaptureBar = () => (
    <View style={{ gap: 8 }}>
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 10,
          paddingHorizontal: 14,
          paddingVertical: 8,
          borderRadius: 12,
          borderWidth: 1,
          borderColor: colors.border,
          backgroundColor: colors.surface1,
        }}
      >
        <Icon name="Sparkles" size={15} color={colors.foregroundMuted} />
        <TextInput
          testID="overview-quick-capture-input"
          value={captureText}
          onChangeText={(next) => {
            pendingCaptureReqIdRef.current = null;
            setCaptureText(next);
          }}
          onSubmitEditing={() => void handleCaptureSubmit()}
          editable={overview.canWrite && !captureSubmitting}
          placeholder={
            overview.multiPrimaryConflict
              ? "检测到多个主写入主机在线 · 已切为只读"
              : overview.canWrite
                ? captureDispatchMode === "scheduled"
                  ? "随手记一句闪念，写入今日日记，每日定时统一处理"
                  : "随手记一句闪念或速记，由 Agent 自动归入对应项目与目标"
                : "主写入主机离线 · 当前为只读总览"
          }
          placeholderTextColor={colors.foregroundMuted}
          style={{
            flex: 1,
            color: colors.foreground,
            fontSize: type.sm,
            paddingVertical: 4,
          }}
        />
        <Pressable
          accessibilityRole="button"
          testID="overview-quick-capture-submit"
          disabled={!overview.canWrite || !captureText.trim() || captureSubmitting}
          onPress={() => void handleCaptureSubmit()}
          style={{
            paddingHorizontal: 12,
            paddingVertical: 5,
            borderRadius: 7,
            backgroundColor: captureText.trim() && overview.canWrite ? colors.accent : colors.surface2,
            opacity: !overview.canWrite || !captureText.trim() || captureSubmitting ? 0.55 : 1,
          }}
        >
          <Text
            style={{
              color:
                captureText.trim() && overview.canWrite
                  ? colors.accentForeground
                  : colors.foregroundMuted,
              fontSize: type.caption,
              fontWeight: "600",
            }}
          >
            {captureSubmitting ? "记录中…" : "记录 ↵"}
          </Text>
        </Pressable>
      </View>

      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          paddingHorizontal: 4,
          gap: 12,
          flexWrap: "wrap",
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flex: 1, minWidth: 200 }}>
          {latestCapture ? (
            <>
              <Text
                testID="overview-quick-capture-receipt"
                numberOfLines={1}
                style={{
                  color: latestCapture.status === "failed" ? colors.statusWarning : colors.foregroundMuted,
                  fontSize: type.badge,
                  flexShrink: 1,
                }}
              >
                {latestCapture.status === "failed" ? "! " : "✓ "}
                {formatQuickCaptureReceipt(latestCapture, captureDispatchMode)}
              </Text>
              {(latestCapture.status === "pending" || latestCapture.status === "failed") && overview.canWrite ? (
                <Pressable
                  accessibilityRole="button"
                  testID="overview-quick-capture-undo"
                  disabled={busyKey === `undo:${latestCapture.id}`}
                  onPress={() => void handleUndoCapture(latestCapture.id)}
                >
                  <Text style={{ color: accentText, fontSize: type.badge, fontWeight: "600" }}>
                    撤销
                  </Text>
                </Pressable>
              ) : null}
            </>
          ) : overview.captureStatusUnavailable ? (
            <Text
              testID="overview-quick-capture-unavailable"
              numberOfLines={1}
              style={{ color: colors.foregroundMuted, fontSize: type.badge }}
            >
              {overview.primaryOfflineReadOnly
                ? "主写入主机离线 · 暂无法读取最新速记状态"
                : "速记状态暂不可用"}
            </Text>
          ) : exceptionCount > 0 ? (
            <Text style={{ color: colors.statusWarning, fontSize: type.badge, fontWeight: "500" }}>
              {overview.projects.length} 个项目 · {exceptionCount} 项需关注
            </Text>
          ) : (
            <Text style={{ color: colors.foregroundMuted, fontSize: type.badge }}>
              {overview.projects.length} 个项目均平稳推进
            </Text>
          )}
        </View>

        {overview.multiPrimaryConflict ? (
          <Text style={{ color: colors.statusWarning, fontSize: type.badge }}>
            检测到多个主写入主机在线，已切换只读以防同步冲突
          </Text>
        ) : overview.primaryOfflineReadOnly ? (
          <Text style={{ color: colors.statusWarning, fontSize: type.badge }}>
            主写入主机离线 · 当前只读预览
          </Text>
        ) : null}
      </View>
    </View>
  );

  const leftCol = overview.projects.filter((_, idx) => idx % 2 === 0);
  const rightCol = overview.projects.filter((_, idx) => idx % 2 === 1);

  return (
    <View
      testID="projects-overview-root"
      style={{ flex: 1, minHeight: 0, backgroundColor: colors.surface0 }}
    >
      <ScrollView
        style={{ flex: 1 }}
        contentContainerStyle={{
          alignItems: "center",
          paddingHorizontal: compact ? 14 : 28,
          paddingTop: compact ? 12 : 18,
          paddingBottom: compact ? 20 : 40,
        }}
      >
        <View style={{ width: "100%", maxWidth: 1120, gap: compact ? 12 : 18 }}>
          {!compact ? (
            renderDesktopCaptureBar()
          ) : (
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                paddingHorizontal: 2,
              }}
            >
              <Text style={{ color: colors.foregroundMuted, fontSize: type.badge }}>
                {overview.projects.length} 个项目 · 推进细节默认收起
              </Text>
              {exceptionCount > 0 ? (
                <Text style={{ color: colors.statusWarning, fontSize: type.badge, fontWeight: "600" }}>
                  {exceptionCount} 项需关注
                </Text>
              ) : null}
            </View>
          )}

          {compact || overview.projects.length === 1 ? (
            <View style={{ gap: 14 }}>{overview.projects.map(renderProjectCard)}</View>
          ) : (
            <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 18 }}>
              <View style={{ flex: 1, gap: 18 }}>{leftCol.map(renderProjectCard)}</View>
              <View style={{ flex: 1, gap: 18 }}>{rightCol.map(renderProjectCard)}</View>
            </View>
          )}
        </View>
      </ScrollView>

      {/* Mobile thumb-zone zero-decision capture dock */}
      {compact ? (
        <View
          style={{
            borderTopWidth: 1,
            borderTopColor: colors.border,
            backgroundColor: colors.surface1,
            paddingHorizontal: 14,
            paddingTop: 8,
            paddingBottom: 12,
            gap: 6,
          }}
        >
          {latestCapture ? (
            <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              <Text
                testID="overview-quick-capture-receipt-mobile"
                numberOfLines={1}
                style={{
                  color: latestCapture.status === "failed" ? colors.statusWarning : colors.foregroundMuted,
                  fontSize: type.badge,
                  flex: 1,
                }}
              >
                {latestCapture.status === "failed" ? "! " : "✓ "}
                {formatQuickCaptureReceipt(latestCapture, captureDispatchMode)}
              </Text>
              {(latestCapture.status === "pending" || latestCapture.status === "failed") && overview.canWrite ? (
                <Pressable
                  accessibilityRole="button"
                  testID="overview-quick-capture-undo-mobile"
                  onPress={() => void handleUndoCapture(latestCapture.id)}
                >
                  <Text style={{ color: accentText, fontSize: type.badge, fontWeight: "600" }}>
                    撤销
                  </Text>
                </Pressable>
              ) : null}
            </View>
          ) : overview.captureStatusUnavailable ? (
            <Text
              testID="overview-quick-capture-unavailable-mobile"
              numberOfLines={1}
              style={{ color: colors.foregroundMuted, fontSize: type.badge }}
            >
              {overview.primaryOfflineReadOnly
                ? "主写入主机离线 · 暂无法读取最新速记状态"
                : "速记状态暂不可用"}
            </Text>
          ) : null}
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 8,
              paddingLeft: 12,
              paddingRight: 6,
              paddingVertical: 6,
              borderRadius: 999,
              borderWidth: 1,
              borderColor: colors.border,
              backgroundColor: colors.surface0,
            }}
          >
            <Icon name="Sparkles" size={14} color={colors.foregroundMuted} />
            <TextInput
              testID="overview-quick-capture-input-mobile"
              value={captureText}
              onChangeText={(next) => {
                pendingCaptureReqIdRef.current = null;
                setCaptureText(next);
              }}
              onSubmitEditing={() => void handleCaptureSubmit()}
              editable={overview.canWrite && !captureSubmitting}
              placeholder={
                overview.multiPrimaryConflict
                  ? "多主冲突（只读）"
                  : overview.canWrite
                    ? captureDispatchMode === "scheduled"
                      ? "记一句闪念，写入今日日记定时处理"
                      : "记一句闪念，Agent 自动归类"
                    : "主写入主机离线（只读）"
              }
              placeholderTextColor={colors.foregroundMuted}
              style={{
                flex: 1,
                color: colors.foreground,
                fontSize: type.sm,
                paddingVertical: 4,
              }}
            />
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="记录闪念"
              testID="overview-quick-capture-submit-mobile"
              disabled={!overview.canWrite || !captureText.trim() || captureSubmitting}
              onPress={() => void handleCaptureSubmit()}
              style={{
                width: 32,
                height: 32,
                borderRadius: 16,
                backgroundColor:
                  captureText.trim() && overview.canWrite ? colors.accent : colors.surface2,
                alignItems: "center",
                justifyContent: "center",
                opacity: !overview.canWrite || !captureText.trim() || captureSubmitting ? 0.55 : 1,
              }}
            >
              <Icon
                name="ArrowUp"
                size={15}
                color={
                  captureText.trim() && overview.canWrite
                    ? colors.accentForeground
                    : colors.foregroundMuted
                }
              />
            </Pressable>
          </View>
        </View>
      ) : null}
    </View>
  );
}
