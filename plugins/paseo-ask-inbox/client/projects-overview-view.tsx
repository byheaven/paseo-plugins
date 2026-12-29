import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, Loading, ScrollView, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useRef, useState } from "react";
import { Platform, Pressable, Text, View, type PointerEvent } from "react-native";
import {
  computeGoalConfirmDecisionDigest,
  diffGoalText,
} from "../shared/goal-confirm";
import {
  compareGoalsByHorizon,
  findParentHorizonGoal,
  formatHorizonBadge,
  formatHorizonRemaining,
  formatMetricDisplay,
  formatQuickCaptureReceipt,
  getCurrentPeriodForHorizon,
  GOAL_HORIZON_LABELS,
  isGoalPeriodExpired,
  type GoalHorizon,
  type OverviewExecutionItem,
  type OverviewGoal,
  type OverviewProject,
  type ProposalFeedback,
  type QuickCaptureItem,
} from "../shared/project-overview";
import { useGoalConfirmAutoFlush } from "./goal-confirm-card";
import {
  BoardHoverCardSurface,
  buildMetricHoverPayload,
  InlineInfoPopover,
  useBoardHoverCard,
  type HoverInfoPayload,
} from "./metric-hover-card";
import { useCrossHostOverview } from "./overview-store";
import {
  addOverviewCaptureOnHost,
  confirmOverviewGoalsBatchOnHost,
  hostSupportsGoalConfirmBatch,
  mutateOverviewGoalOnHost,
  recoverOverviewCapturesOnPrimary,
  refreshOverviewOnConnectedHosts,
  resetOverviewBrakeOnHost,
  settleOverviewItemOnHost,
  undoOverviewCaptureOnHost,
} from "./rpc-bridge";
import { accentTextColor, isDarkTheme, typeScale } from "./theme";
import { VisionEditorView } from "./vision-editor-view";

type HorizonFilter = "all" | GoalHorizon;

const HORIZON_FILTERS: readonly HorizonFilter[] = ["all", "week", "month", "quarter", "year"];
const HORIZON_LIST: readonly GoalHorizon[] = ["week", "month", "quarter", "year"];

const FEEDBACK_TOAST: Record<Exclude<ProposalFeedback, "not_adopted">, string> = {
  spark: "已留作灵感",
  low_quality_noise: "已标为低质",
};

const PROJECT_DOT_PALETTE = ["#5fd38d", "#8ab4e8", "#d4a44a", "#c4a8e8", "#6ec2cc", "#e08e79"];

function projectDotColor(projectKey: string, order: number): string {
  const known: Record<string, string> = {
    amio: "#5fd38d",
    workflow: "#8ab4e8",
    investment: "#d4a44a",
    output: "#c4a8e8",
  };
  return known[projectKey.toLowerCase()] ?? PROJECT_DOT_PALETTE[Math.abs(order) % PROJECT_DOT_PALETTE.length]!;
}

function horizonTone(horizon: GoalHorizon | undefined, theme: PluginTheme): { fg: string; bg: string; bd: string } {
  const dark = isDarkTheme(theme);
  if (horizon === "week") {
    return dark
      ? { fg: "#6ee09c", bg: "rgba(95,211,141,0.13)", bd: "rgba(95,211,141,0.35)" }
      : { fg: "#18633d", bg: "rgba(32,116,74,0.10)", bd: "rgba(32,116,74,0.32)" };
  }
  if (horizon === "month") {
    return dark
      ? { fg: "#8ab4e8", bg: "rgba(138,180,232,0.12)", bd: "rgba(138,180,232,0.32)" }
      : { fg: "#1f569b", bg: "rgba(31,86,155,0.09)", bd: "rgba(31,86,155,0.28)" };
  }
  if (horizon === "quarter") {
    return dark
      ? { fg: "#c4a8e8", bg: "rgba(196,168,232,0.11)", bd: "rgba(196,168,232,0.28)" }
      : { fg: "#633e99", bg: "rgba(99,62,153,0.09)", bd: "rgba(99,62,153,0.28)" };
  }
  return dark
    ? { fg: "#c5c9c8", bg: "rgba(255,255,255,0.05)", bd: "#3a3e3d" }
    : { fg: "#3f4442", bg: "rgba(0,0,0,0.04)", bd: "#d0d4d2" };
}

function makeClientRequestId(): string {
  return `req-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function formatShortDate(iso: string | undefined): string {
  if (!iso) return "";
  return iso.slice(5, 10);
}

function renderInlineDiff(
  before: string,
  after: string,
  theme: PluginTheme,
  fontSize: number,
  lineHeight: number,
) {
  const segs = diffGoalText(before, after);
  const dark = isDarkTheme(theme);
  return (
    <Text style={{ color: theme.colors.foreground, fontSize, lineHeight }}>
      {segs.map((seg, idx) => {
        if (seg.kind === "del") {
          return (
            <Text
              key={idx}
              style={{
                backgroundColor: dark ? "rgba(209,96,84,0.24)" : "rgba(209,96,84,0.16)",
                color: dark ? "#f3b5ae" : "#9c2d23",
                textDecorationLine: "line-through",
              }}
            >
              {seg.text}
            </Text>
          );
        }
        if (seg.kind === "ins") {
          return (
            <Text
              key={idx}
              style={{
                backgroundColor: dark ? "rgba(95,211,141,0.20)" : "rgba(32,116,74,0.14)",
                color: dark ? "#b2ecc7" : "#145935",
              }}
            >
              {seg.text}
            </Text>
          );
        }
        return <Text key={idx}>{seg.text}</Text>;
      })}
    </Text>
  );
}

function openProposalsForProject(
  project: OverviewProject,
  recentFeedback: Readonly<Record<string, ProposalFeedback>>,
): Array<{ readonly goalId: string; readonly item: OverviewExecutionItem }> {
  const out: Array<{ readonly goalId: string; readonly item: OverviewExecutionItem }> = [];
  for (const goal of project.goals) {
    if (goal.archivedAt) continue;
    for (const raw of goal.items) {
      if (raw.origin !== "agent" || raw.kind !== "proposal") continue;
      const localFb = recentFeedback[raw.itemKey];
      const item = localFb ? { ...raw, status: "dropped" as const, proposalFeedback: localFb } : raw;
      const keepVisible =
        item.status === "open" ||
        item.status === "in-progress" ||
        localFb === "not_adopted" ||
        localFb === "spark";
      if (keepVisible) out.push({ goalId: goal.id, item });
    }
  }
  return out;
}

export function ProjectsOverviewView({
  theme,
  compact,
}: {
  readonly theme: PluginTheme;
  readonly compact: boolean;
  readonly onOpenAgent?: (serverId: string, agentId: string) => void;
}) {
  useGoalConfirmAutoFlush();
  const overview = useCrossHostOverview();
  const colors = theme.colors;
  const accentText = accentTextColor(theme);
  const type = typeScale(theme, compact);
  const toast = useToast();
  const hoverCard = useBoardHoverCard(!compact && Platform.OS === "web");

  const [horizonFilter, setHorizonFilter] = useState<HorizonFilter>("all");
  const [visionProjectKey, setVisionProjectKey] = useState<string | null>(null);
  const [expandedGoalKey, setExpandedGoalKey] = useState<string | null>(null);
  const [confirmingGoalKey, setConfirmingGoalKey] = useState<string | null>(null);
  const [expandedDoneProjects, setExpandedDoneProjects] = useState<Record<string, boolean>>({});
  const [openProposalsProject, setOpenProposalsProject] = useState<Record<string, boolean>>({});
  const [recentFeedback, setRecentFeedback] = useState<Record<string, ProposalFeedback>>({});
  const [inlineInfo, setInlineInfo] = useState<{
    readonly projectKey: string;
    readonly key: string;
    readonly payload: HoverInfoPayload;
  } | null>(null);

  const [addingGoal, setAddingGoal] = useState<{
    readonly projectKey: string;
    readonly title: string;
    readonly note: string;
    readonly horizon: GoalHorizon;
    readonly period: string;
  } | null>(null);

  const [editingGoal, setEditingGoal] = useState<{
    readonly projectKey: string;
    readonly goalId: string;
    readonly title: string;
    readonly note: string;
    readonly horizon: GoalHorizon | null;
    readonly period: string;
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
  // New-semantic board goal writes (horizon/period, done status, lossless logical archive on delete,
  // confirmation watermarks) require an upgraded Primary with goalConfirmBatch capability.
  const canWriteModernGoals = Boolean(
    writeHostId &&
      overview.canWrite &&
      overview.recoveryReady &&
      !overview.multiPrimaryConflict &&
      overview.supportsGoalConfirmBatch &&
      hostSupportsGoalConfirmBatch(writeHostId),
  );
  const primaryNeedsGoalUpgrade = Boolean(
    writeHostId && overview.canWrite && !canWriteModernGoals,
  );
  const captureDispatchMode = overview.captureDispatchMode;
  const timeZone = overview.timeZone;
  const nowMs = Date.now();

  // Desktop keyboard shortcuts 1–5 switch horizon lenses cleanly (never while typing in an input).
  useEffect(() => {
    if (compact || Platform.OS !== "web" || visionProjectKey) return;
    interface KeyEventLike {
      readonly key?: string;
      readonly metaKey?: boolean;
      readonly ctrlKey?: boolean;
      readonly altKey?: boolean;
      readonly target?: { readonly tagName?: string; readonly isContentEditable?: boolean } | null;
    }
    const win = (
      globalThis as {
        window?: {
          addEventListener?: (type: string, fn: (ev: KeyEventLike) => void) => void;
          removeEventListener?: (type: string, fn: (ev: KeyEventLike) => void) => void;
        };
      }
    ).window;
    if (!win?.addEventListener || !win.removeEventListener) return;
    const onKeyDown = (ev: KeyEventLike) => {
      if (ev.metaKey || ev.ctrlKey || ev.altKey) return;
      const tag = ev.target?.tagName?.toUpperCase();
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || ev.target?.isContentEditable) {
        return;
      }
      const key = ev.key ?? "";
      const idx = ["1", "2", "3", "4", "5"].indexOf(key);
      if (idx >= 0) {
        setHorizonFilter(HORIZON_FILTERS[idx]!);
        hoverCard.close();
      } else if (key === "Escape") {
        hoverCard.close();
      }
    };
    win.addEventListener("keydown", onKeyDown);
    return () => win.removeEventListener?.("keydown", onKeyDown);
  }, [compact, visionProjectKey, hoverCard]);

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
    const delayMs = retryAtMs > Date.now() ? retryAtMs - Date.now() : 0;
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

  // Compute attention items (drifted, expired, behind, braked) + per-horizon warning indicators.
  const { attentionItems, horizonWarnSet } = useMemo(() => {
    const items: Array<{
      readonly key: string;
      readonly projectKey: string;
      readonly projectLabel: string;
      readonly goalId?: string;
      readonly horizon?: GoalHorizon;
      readonly kind: "drifted" | "expired" | "behind" | "brake";
      readonly chipLabel: string;
      readonly ctaLabel: string;
    }> = [];
    const warnHorizons = new Set<GoalHorizon>();

    for (const proj of overview.projects) {
      if (proj.brakeTripped) {
        items.push({
          key: `brake:${proj.key}`,
          projectKey: proj.key,
          projectLabel: proj.label,
          kind: "brake",
          chipLabel: `${proj.label} · 自主已刹车`,
          ctaLabel: "查看",
        });
      }
      for (const goal of proj.goals) {
        if (goal.archivedAt || goal.status === "done") continue;
        const badge = formatHorizonBadge(goal.horizon, goal.period, nowMs, timeZone, true);
        if (goal.confirmationState === "drifted") {
          if (goal.horizon) warnHorizons.add(goal.horizon);
          items.push({
            key: `drifted:${proj.key}:${goal.id}`,
            projectKey: proj.key,
            projectLabel: proj.label,
            goalId: goal.id,
            horizon: goal.horizon,
            kind: "drifted",
            chipLabel: `${proj.label} · ${badge} 改动未确认`,
            ctaLabel: "确认",
          });
        } else if (isGoalPeriodExpired(goal, nowMs, timeZone)) {
          if (goal.horizon) warnHorizons.add(goal.horizon);
          items.push({
            key: `expired:${proj.key}:${goal.id}`,
            projectKey: proj.key,
            projectLabel: proj.label,
            goalId: goal.id,
            horizon: goal.horizon,
            kind: "expired",
            chipLabel: `${proj.label} · ${badge} 已到期`,
            ctaLabel: "处理",
          });
        } else if (goal.status === "behind") {
          if (goal.horizon) warnHorizons.add(goal.horizon);
          items.push({
            key: `behind:${proj.key}:${goal.id}`,
            projectKey: proj.key,
            projectLabel: proj.label,
            goalId: goal.id,
            horizon: goal.horizon,
            kind: "behind",
            chipLabel: `${proj.label} · ${badge} 落后`,
            ctaLabel: "查看",
          });
        }
      }
    }
    return { attentionItems: items, horizonWarnSet: warnHorizons };
  }, [overview.projects, nowMs, timeZone]);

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
      } else {
        toast.show(res.error ?? "无法撤销", { variant: "error" });
      }
    } catch (err) {
      toast.show(err instanceof Error ? err.message : "撤销速记失败", { variant: "error" });
    } finally {
      setBusyKey(null);
    }
  };

  const openAddGoalForm = (projectKey: string, defaultHorizon?: GoalHorizon) => {
    const h = defaultHorizon ?? (horizonFilter === "all" ? "month" : horizonFilter);
    setAddingGoal((cur) =>
      cur?.projectKey === projectKey
        ? null
        : {
            projectKey,
            title: "",
            note: "",
            horizon: h,
            period: getCurrentPeriodForHorizon(h, nowMs, timeZone),
          },
    );
  };

  const handleAddGoal = async () => {
    if (!addingGoal || !writeHostId) return;
    if (!canWriteModernGoals) {
      toast.show("主写入主机尚未升级，请先升级主写入主机后再添加多周期目标", { variant: "error" });
      return;
    }
    const title = addingGoal.title.trim();
    if (!title) return;
    setBusyKey(`add-goal:${addingGoal.projectKey}`);
    try {
      const res = await mutateOverviewGoalOnHost(writeHostId, {
        action: "add",
        projectKey: addingGoal.projectKey,
        title,
        ...(addingGoal.note.trim() ? { note: addingGoal.note.trim() } : {}),
        horizon: addingGoal.horizon,
        ...(addingGoal.period.trim() ? { period: addingGoal.period.trim() } : {}),
        confirmSource: "看板新增",
        ...(overview.humanRevision ? { expectedRevision: overview.humanRevision } : {}),
      });
      if (!res.ok) {
        toast.show(res.error ?? "添加目标失败", { variant: "error" });
        return;
      }
      setAddingGoal(null);
      toast.show("目标已保存并标为已确认", { variant: "success" });
    } catch (err) {
      toast.show(err instanceof Error ? err.message : "添加目标失败", { variant: "error" });
    } finally {
      setBusyKey(null);
    }
  };

  const handleSaveGoalEdit = async () => {
    if (!editingGoal || !writeHostId) return;
    if (!canWriteModernGoals) {
      toast.show("主写入主机尚未升级，请先升级主写入主机后再修改目标", { variant: "error" });
      return;
    }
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
        horizon: editingGoal.horizon,
        period: editingGoal.horizon ? editingGoal.period.trim() || null : null,
        confirmSource: "看板编辑",
        expectedRevision: editingGoal.expectedRevision,
      });
      if (!res.ok) {
        toast.show(res.error ?? "更新目标失败", { variant: "error" });
        return;
      }
      setEditingGoal(null);
      setConfirmingGoalKey(null);
      toast.show("目标已更新并标为已确认", { variant: "success" });
    } catch (err) {
      toast.show(err instanceof Error ? err.message : "更新目标失败", { variant: "error" });
    } finally {
      setBusyKey(null);
    }
  };

  const handleQuickGoalMutation = async (
    project: OverviewProject,
    goal: OverviewGoal,
    action: "done" | "reopen" | "rollover",
  ) => {
    if (!writeHostId) return;
    if (!canWriteModernGoals) {
      toast.show("主写入主机尚未升级，请先升级主写入主机后再更新目标状态", { variant: "error" });
      return;
    }
    setBusyKey(`quick:${goal.id}`);
    try {
      const nextPeriod =
        action === "rollover" && goal.horizon
          ? getCurrentPeriodForHorizon(goal.horizon, nowMs, timeZone)
          : goal.period;
      const res = await mutateOverviewGoalOnHost(writeHostId, {
        action: "update",
        projectKey: project.key,
        goalId: goal.id,
        title: goal.title,
        ...(action === "rollover" ? { horizon: goal.horizon ?? null, period: nextPeriod ?? null } : {}),
        status: action === "done" ? "done" : "on-track",
        confirmSource: action === "rollover" ? "看板顺延" : action === "done" ? "看板达成" : "看板重启",
        expectedRevision: overview.humanRevision || overview.revision,
      });
      if (!res.ok) {
        toast.show(res.error ?? "操作失败", { variant: "error" });
        return;
      }
      setExpandedGoalKey(null);
      toast.show(
        action === "rollover"
          ? `已顺延至 ${nextPeriod ?? "本期"}`
          : action === "done"
            ? "已标为达成"
            : "已重新激活目标",
        { variant: "success" },
      );
    } catch (err) {
      toast.show(err instanceof Error ? err.message : "操作失败", { variant: "error" });
    } finally {
      setBusyKey(null);
    }
  };

  const handleInlineDriftConfirm = async (
    project: OverviewProject,
    goal: OverviewGoal,
    action: "keep" | "restore",
  ) => {
    if (!writeHostId) return;
    if (!overview.supportsGoalConfirmBatch || !hostSupportsGoalConfirmBatch(writeHostId)) {
      toast.show("主写入主机尚未升级，请先更新主写入主机", { variant: "error" });
      return;
    }
    setBusyKey(`confirm:${goal.id}`);
    try {
      const batchId = `board-${project.key}-${goal.id}-${Date.now().toString(36)}`;
      const itemId = `${project.key}:${goal.id}`;
      const decisionDigest = computeGoalConfirmDecisionDigest({
        itemId,
        projectKey: project.key,
        goalId: goal.id,
        action,
        title: goal.title,
        note: goal.note ?? null,
        horizon: goal.horizon ?? null,
        period: goal.period ?? null,
      });
      const res = await confirmOverviewGoalsBatchOnHost(writeHostId, {
        batchId,
        reviewLabel: "看板确认",
        decisions: [
          {
            itemId,
            projectKey: project.key,
            projectLabel: project.label,
            goalId: goal.id,
            action,
            title: goal.title,
            note: goal.note ?? null,
            horizon: goal.horizon ?? null,
            period: goal.period ?? null,
            expectedContentHash: goal.contentHash,
            expectedStatus: goal.status,
            expectedConfirmHash: goal.confirmedHash ?? "",
            decisionDigest,
          },
        ],
      });
      if (!res.ok || res.conflictCount > 0) {
        const msg = res.results[0]?.error ?? res.error ?? "目标刚刚被修改，请刷新核对后再确认";
        toast.show(msg, { variant: "error" });
        void refreshOverviewOnConnectedHosts(false);
        return;
      }
      setConfirmingGoalKey(null);
      void refreshOverviewOnConnectedHosts(false);
      toast.show(action === "restore" ? "已恢复为你确认的版本" : "已确认改动并同步看板", {
        variant: "success",
      });
    } catch (err) {
      toast.show(err instanceof Error ? err.message : "确认失败", { variant: "error" });
    } finally {
      setBusyKey(null);
    }
  };

  const handleDeleteGoal = async (projectKey: string, goalId: string, frozenFullRevision?: string) => {
    if (!writeHostId) return;
    if (!canWriteModernGoals) {
      toast.show("主写入主机尚未升级，为保护底层执行记录已暂停看板移除，请先升级主写入主机", {
        variant: "error",
      });
      return;
    }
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
        toast.show(res.error ?? "移除目标失败", { variant: "error" });
        return;
      }
      setEditingGoal(null);
      setExpandedGoalKey(null);
      setConfirmingGoalKey(null);
      toast.show(res.archived ? "已移出看板（原有附属记录已保留在文档中）" : "目标已移除", {
        variant: "success",
      });
    } catch (err) {
      toast.show(err instanceof Error ? err.message : "移除目标失败", { variant: "error" });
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
            在收件箱插件设置中开启「项目总览」，绑定开放 Markdown 总览文件、各项目 Vision 路径与主写入主机后，这里会安静呈现各项目的分周期目标、成对指标与速记入口。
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

  const toggleInlineInfo = (projectKey: string, key: string, payload: HoverInfoPayload) => {
    setInlineInfo((cur) => (cur?.key === key ? null : { projectKey, key, payload }));
  };

  const renderMetricCell = (
    projectKey: string,
    roleLabel: string,
    metric: ReturnType<typeof formatMetricDisplay>,
    cellKey: string,
  ) => {
    if (!metric) return null;
    const payload = buildMetricHoverPayload(roleLabel, metric);
    const handleEnter = (ev: PointerEvent) => {
      if (metric.hasPopoverDetail) hoverCard.enterTrigger(ev, cellKey, payload);
    };
    const handlePress = () => {
      if (metric.hasPopoverDetail) toggleInlineInfo(projectKey, cellKey, payload);
    };
    return (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${payload.title}：${metric.value}`}
        testID={`overview-metric-${cellKey}`}
        onPointerEnter={handleEnter}
        onPointerLeave={hoverCard.leaveTrigger}
        onPress={handlePress}
        style={{
          flex: 1,
          minWidth: 0,
          gap: compact ? 2 : 0,
          flexDirection: compact ? "column" : "row",
          alignItems: compact ? "flex-start" : "baseline",
        }}
      >
        <Text
          numberOfLines={1}
          style={{
            color: colors.foregroundMuted,
            fontSize: type.badge,
            marginRight: compact ? 0 : 7,
            flexShrink: 0,
          }}
        >
          {metric.name || roleLabel}
        </Text>
        <Text
          numberOfLines={1}
          style={{
            color: colors.foreground,
            fontSize: type.base,
            fontWeight: "700",
            fontVariant: ["tabular-nums"],
            marginRight: compact ? 0 : 6,
            flexShrink: 0,
          }}
        >
          {metric.value}
        </Text>
        {!compact && metric.delta ? (
          <Text
            numberOfLines={1}
            style={{
              color: colors.foregroundMuted,
              fontSize: type.badge,
              flex: 1,
              minWidth: 0,
            }}
          >
            {metric.delta}
          </Text>
        ) : null}
        {metric.isStale && metric.staleDays !== null ? (
          <Text
            style={{
              color: colors.statusWarning,
              fontSize: type.badge,
              marginLeft: compact ? 0 : 6,
              flexShrink: 0,
            }}
          >
            {metric.staleDays}天前
          </Text>
        ) : null}
      </Pressable>
    );
  };

  const renderGoalRow = (project: OverviewProject, goal: OverviewGoal, index: number) => {
    const goalKey = `${project.key}:${goal.id}`;
    const isExpanded = expandedGoalKey === goalKey;
    const isConfirming = confirmingGoalKey === goalKey;
    const isEditing = editingGoal?.projectKey === project.key && editingGoal.goalId === goal.id;
    const isDrifted = goal.confirmationState === "drifted" && goal.status !== "done";
    const isExpired = isGoalPeriodExpired(goal, nowMs, timeZone);
    const tone = horizonTone(goal.horizon, theme);
    const badgeLabel = formatHorizonBadge(goal.horizon, goal.period, nowMs, timeZone, compact);
    const summaryPayload: HoverInfoPayload | null = goal.summary
      ? {
          title: `${project.label} · ${badgeLabel} 简报`,
          detail: goal.summary,
          updatedAt: goal.summaryUpdatedAt,
        }
      : null;

    return (
      <View
        key={goal.id}
        style={{
          borderTopWidth: index === 0 ? 0 : 1,
          borderTopColor: colors.border,
          paddingVertical: 9,
          gap: 8,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "flex-start", gap: compact ? 8 : 10 }}>
          {/* Main clickable row (never nest buttons inside this Pressable!) */}
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded: isExpanded }}
            testID={`overview-goal-${project.key}-${goal.id}`}
            onPress={() => {
              setExpandedGoalKey((cur) => (cur === goalKey ? null : goalKey));
              if (isConfirming) setConfirmingGoalKey(null);
              if (isExpanded && isEditing) setEditingGoal(null);
            }}
            style={({ pressed }) => ({
              flex: 1,
              minWidth: 0,
              flexDirection: "row",
              alignItems: "flex-start",
              gap: compact ? 8 : 10,
              opacity: pressed ? 0.8 : 1,
            })}
          >
            <View style={{ width: compact ? 52 : 74, paddingTop: 1, flexShrink: 0 }}>
              <View
                style={{
                  alignSelf: "flex-start",
                  paddingHorizontal: 7,
                  paddingVertical: 2,
                  borderRadius: 5,
                  borderWidth: 1,
                  borderColor: tone.bd,
                  backgroundColor: tone.bg,
                }}
              >
                <Text
                  numberOfLines={1}
                  style={{
                    color: tone.fg,
                    fontSize: type.badge,
                    fontWeight: "600",
                    fontVariant: ["tabular-nums"],
                  }}
                >
                  {badgeLabel}
                </Text>
              </View>
            </View>

            <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
              <Text
                style={{
                  color: goal.status === "done" ? colors.foregroundMuted : colors.foreground,
                  fontSize: type.base,
                  fontWeight: isExpanded ? "600" : "400",
                  lineHeight: type.lineHeight(type.base, 1.45),
                }}
              >
                {goal.title}
              </Text>
              {!isExpanded && goal.summary ? (
                <View
                  onPointerEnter={
                    summaryPayload && !compact
                      ? (ev) => hoverCard.enterTrigger(ev, `sum:${goalKey}`, summaryPayload)
                      : undefined
                  }
                  onPointerLeave={!compact ? hoverCard.leaveTrigger : undefined}
                >
                  <Text
                    numberOfLines={1}
                    style={{
                      color: colors.foregroundMuted,
                      fontSize: type.caption,
                      lineHeight: type.lineHeight(type.caption, 1.45),
                    }}
                  >
                    {goal.summary.replace(/`([^`]+)`/g, "$1").replace(/\*\*([^*]+)\*\*/g, "$1")}
                  </Text>
                </View>
              ) : null}
            </View>
          </Pressable>

          {/* Right status & explicit action triggers (outside main row Pressable) */}
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6, paddingTop: 2, flexShrink: 0 }}>
            {isDrifted ? (
              <>
                {!compact ? (
                  <View
                    style={{
                      paddingHorizontal: 6,
                      paddingVertical: 2,
                      borderRadius: 5,
                      borderWidth: 1,
                      borderColor: colors.statusWarning,
                      backgroundColor: "rgba(212,164,74,0.10)",
                    }}
                  >
                    <Text style={{ color: colors.statusWarning, fontSize: type.badge, fontWeight: "600" }}>
                      未确认
                    </Text>
                  </View>
                ) : null}
                {canWriteModernGoals ? (
                  <Pressable
                    accessibilityRole="button"
                    testID={`overview-goal-confirm-btn-${project.key}-${goal.id}`}
                    onPress={() => {
                      setConfirmingGoalKey((cur) => (cur === goalKey ? null : goalKey));
                      setExpandedGoalKey(null);
                    }}
                    style={{
                      paddingHorizontal: 9,
                      paddingVertical: 3,
                      borderRadius: 6,
                      backgroundColor: colors.statusWarning,
                    }}
                  >
                    <Text style={{ color: "#141716", fontSize: type.badge, fontWeight: "700" }}>
                      确认
                    </Text>
                  </Pressable>
                ) : null}
              </>
            ) : isExpired ? (
              <View
                style={{
                  paddingHorizontal: 6,
                  paddingVertical: 2,
                  borderRadius: 5,
                  borderWidth: 1,
                  borderColor: colors.statusWarning,
                  backgroundColor: "rgba(212,164,74,0.10)",
                }}
              >
                <Text style={{ color: colors.statusWarning, fontSize: type.badge, fontWeight: "600" }}>
                  已到期
                </Text>
              </View>
            ) : goal.status === "behind" ? (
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

            <Pressable
              accessibilityRole="button"
              onPress={() => {
                setExpandedGoalKey((cur) => (cur === goalKey ? null : goalKey));
                if (isConfirming) setConfirmingGoalKey(null);
              }}
              hitSlop={6}
            >
              <Icon
                name={isExpanded ? "ChevronDown" : "ChevronRight"}
                size={14}
                color={colors.foregroundMuted}
              />
            </Pressable>
          </View>
        </View>

        {/* Inline Drift Diff Confirm Panel */}
        {isConfirming && isDrifted ? (
          <View
            testID={`overview-goal-diff-${project.key}-${goal.id}`}
            style={{
              marginLeft: compact ? 0 : 84,
              padding: 12,
              borderRadius: 9,
              borderWidth: 1,
              borderColor: colors.statusWarning,
              backgroundColor: "rgba(212,164,74,0.06)",
              gap: 9,
            }}
          >
            <Text style={{ color: colors.statusWarning, fontSize: type.badge, fontWeight: "600" }}>
              改动未确认
              {goal.confirmedSource
                ? ` · 相对「${goal.confirmedSource}」（${formatShortDate(goal.confirmedAt)}）`
                : ""}
            </Text>
            {goal.confirmedBaseline ? (
              <View style={{ gap: 5 }}>
                {renderInlineDiff(
                  goal.confirmedBaseline.title,
                  goal.title,
                  theme,
                  type.sm,
                  type.lineHeight(type.sm, 1.6),
                )}
                {(goal.confirmedBaseline.horizon !== goal.horizon ||
                  goal.confirmedBaseline.period !== goal.period) ? (
                  <Text style={{ color: colors.foregroundMuted, fontSize: type.badge }}>
                    周期：{goal.confirmedBaseline.period ?? "无"} → {goal.period ?? "无"}
                  </Text>
                ) : null}
                {(goal.confirmedBaseline.note ?? "") !== (goal.note ?? "") ? (
                  renderInlineDiff(
                    goal.confirmedBaseline.note ?? "（无说明）",
                    goal.note ?? "（无说明）",
                    theme,
                    type.caption,
                    type.lineHeight(type.caption, 1.5),
                  )
                ) : null}
              </View>
            ) : (
              <Text style={{ color: colors.foregroundMuted, fontSize: type.caption }}>
                未找到上次确认原文快照，请直接核对当前目标内容。
              </Text>
            )}
            <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              <Pressable
                accessibilityRole="button"
                disabled={busyKey !== null}
                onPress={() => void handleInlineDriftConfirm(project, goal, "keep")}
                style={{
                  paddingHorizontal: 11,
                  paddingVertical: 5,
                  borderRadius: 7,
                  backgroundColor: colors.accent,
                  opacity: busyKey !== null ? 0.5 : 1,
                }}
              >
                <Text style={{ color: colors.accentForeground, fontSize: type.caption, fontWeight: "600" }}>
                  接受改动
                </Text>
              </Pressable>
              {goal.confirmedBaseline ? (
                <Pressable
                  accessibilityRole="button"
                  disabled={busyKey !== null}
                  onPress={() => void handleInlineDriftConfirm(project, goal, "restore")}
                  style={{
                    paddingHorizontal: 11,
                    paddingVertical: 5,
                    borderRadius: 7,
                    borderWidth: 1,
                    borderColor: colors.border,
                    backgroundColor: colors.surface2,
                    opacity: busyKey !== null ? 0.5 : 1,
                  }}
                >
                  <Text style={{ color: colors.foreground, fontSize: type.caption }}>恢复确认版</Text>
                </Pressable>
              ) : null}
              <Pressable
                accessibilityRole="button"
                onPress={() => {
                  setConfirmingGoalKey(null);
                  setExpandedGoalKey(goalKey);
                  setEditingGoal({
                    projectKey: project.key,
                    goalId: goal.id,
                    title: goal.title,
                    note: goal.note ?? "",
                    horizon: goal.horizon ?? null,
                    period: goal.period ?? "",
                    expectedRevision: overview.humanRevision,
                    expectedFullRevision: overview.revision,
                  });
                }}
              >
                <Text style={{ color: colors.foregroundMuted, fontSize: type.caption }}>我来改</Text>
              </Pressable>
            </View>
          </View>
        ) : null}

        {/* Expanded Pure Goal Drawer (ZERO task rows!) */}
        {isExpanded ? (
          <View
            testID={`overview-goal-drawer-${project.key}-${goal.id}`}
            style={{
              marginLeft: compact ? 0 : 84,
              padding: 12,
              borderRadius: 9,
              borderWidth: 1,
              borderColor: colors.border,
              borderLeftWidth: 2,
              borderLeftColor: isExpired || isDrifted || goal.status === "behind" ? colors.statusWarning : accentText,
              backgroundColor: colors.surface0,
              gap: 9,
            }}
          >
            {goal.note && !isEditing ? (
              <View style={{ gap: 3 }}>
                <Text style={{ color: colors.foregroundMuted, fontSize: type.badge, fontWeight: "500" }}>
                  准出标准
                </Text>
                <Text
                  selectable
                  style={{
                    color: colors.foreground,
                    opacity: 0.92,
                    fontSize: type.caption,
                    lineHeight: type.lineHeight(type.caption, 1.55),
                  }}
                >
                  {goal.note}
                </Text>
              </View>
            ) : null}

            {goal.summary && !isEditing ? (
              <View style={{ gap: 3 }}>
                <Text style={{ color: colors.foregroundMuted, fontSize: type.badge, fontWeight: "500" }}>
                  最新简报
                </Text>
                <Text
                  selectable
                  style={{
                    color: colors.foreground,
                    opacity: 0.88,
                    fontSize: type.caption,
                    lineHeight: type.lineHeight(type.caption, 1.55),
                  }}
                >
                  {goal.summary}
                </Text>
              </View>
            ) : null}

            {isEditing ? (
              <View style={{ gap: 8 }}>
                <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                  <Text style={{ color: colors.foregroundMuted, fontSize: type.badge }}>周期：</Text>
                  {HORIZON_LIST.map((h) => {
                    const sel = editingGoal.horizon === h;
                    return (
                      <Pressable
                        key={h}
                        accessibilityRole="button"
                        onPress={() =>
                          setEditingGoal((prev) =>
                            prev
                              ? {
                                  ...prev,
                                  horizon: h,
                                  period: getCurrentPeriodForHorizon(h, nowMs, timeZone),
                                }
                              : prev,
                          )
                        }
                        style={{
                          paddingHorizontal: 8,
                          paddingVertical: 3,
                          borderRadius: 6,
                          borderWidth: 1,
                          borderColor: sel ? accentText : colors.border,
                          backgroundColor: sel ? "rgba(95,211,141,0.12)" : colors.surface1,
                        }}
                      >
                        <Text
                          style={{
                            color: sel ? accentText : colors.foregroundMuted,
                            fontSize: type.badge,
                            fontWeight: sel ? "600" : "400",
                          }}
                        >
                          {GOAL_HORIZON_LABELS[h]}
                        </Text>
                      </Pressable>
                    );
                  })}
                  <TextInput
                    value={editingGoal.period}
                    onChangeText={(period) =>
                      setEditingGoal((prev) => (prev ? { ...prev, period } : prev))
                    }
                    placeholder="如 2027-01"
                    placeholderTextColor={colors.foregroundMuted}
                    style={{
                      minWidth: 88,
                      color: colors.foreground,
                      backgroundColor: colors.surface1,
                      borderWidth: 1,
                      borderColor: colors.border,
                      borderRadius: 6,
                      paddingHorizontal: 8,
                      paddingVertical: 3,
                      fontSize: type.badge,
                    }}
                  />
                </View>
                <TextInput
                  value={editingGoal.title}
                  onChangeText={(title) =>
                    setEditingGoal((prev) => (prev ? { ...prev, title } : prev))
                  }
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
                  onChangeText={(note) =>
                    setEditingGoal((prev) => (prev ? { ...prev, note } : prev))
                  }
                  placeholder="准出标准 / 说明（可选）"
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
                    <Text style={{ color: colors.statusDanger, fontSize: type.caption }}>移除目标</Text>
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
                        保存并确认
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
                  paddingTop: 7,
                  borderTopWidth: 1,
                  borderTopColor: colors.border,
                  gap: 8,
                  flexWrap: "wrap",
                }}
              >
                <Text
                  style={{
                    color:
                      goal.confirmationState === "drifted"
                        ? colors.statusWarning
                        : colors.foregroundMuted,
                    fontSize: type.badge,
                  }}
                >
                  {goal.confirmationState === "confirmed" && goal.confirmedSource
                    ? `✓ 已确认 · ${goal.confirmedSource}${goal.confirmedAt ? ` · ${formatShortDate(goal.confirmedAt)}` : ""}`
                    : goal.confirmationState === "drifted"
                      ? "改动未确认"
                      : "尚未经确认卡确认"}
                </Text>
                <View style={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
                  {canWriteModernGoals ? (
                    <>
                      {isExpired ? (
                        <Pressable
                          accessibilityRole="button"
                          disabled={busyKey !== null}
                          onPress={() => void handleQuickGoalMutation(project, goal, "rollover")}
                        >
                          <Text style={{ color: accentText, fontSize: type.badge, fontWeight: "600" }}>
                            顺延到本期
                          </Text>
                        </Pressable>
                      ) : null}
                      <Pressable
                        accessibilityRole="button"
                        onPress={() =>
                          setEditingGoal({
                            projectKey: project.key,
                            goalId: goal.id,
                            title: goal.title,
                            note: goal.note ?? "",
                            horizon: goal.horizon ?? null,
                            period: goal.period ?? "",
                            expectedRevision: overview.humanRevision,
                            expectedFullRevision: overview.revision,
                          })
                        }
                      >
                        <Text style={{ color: colors.foregroundMuted, fontSize: type.badge }}>编辑</Text>
                      </Pressable>
                      <Pressable
                        accessibilityRole="button"
                        disabled={busyKey !== null}
                        onPress={() =>
                          void handleQuickGoalMutation(
                            project,
                            goal,
                            goal.status === "done" ? "reopen" : "done",
                          )
                        }
                      >
                        <Text style={{ color: colors.foregroundMuted, fontSize: type.badge }}>
                          {goal.status === "done" ? "重新激活" : "标为达成"}
                        </Text>
                      </Pressable>
                    </>
                  ) : (
                    <Text style={{ color: colors.foregroundMuted, fontSize: type.badge }}>只读</Text>
                  )}
                </View>
              </View>
            )}
          </View>
        ) : null}
      </View>
    );
  };

  const renderProjectCard = (project: OverviewProject) => {
    const visibleGoals = project.goals.filter((g) => !g.archivedAt);
    const activeGoalsAll = visibleGoals
      .filter((g) => g.status !== "done")
      .slice()
      .sort(compareGoalsByHorizon);

    // Filter by horizon FIRST, then partition active vs done so done footers always match the active lens.
    const goalsInHorizon =
      horizonFilter === "all"
        ? visibleGoals
        : visibleGoals.filter((g) => g.horizon === horizonFilter);
    const filteredActiveGoals = goalsInHorizon
      .filter((g) => g.status !== "done")
      .slice()
      .sort(compareGoalsByHorizon);
    const filteredDoneGoals = goalsInHorizon.filter((g) => g.status === "done");

    const hasExplicitYearGoal = activeGoalsAll.some((g) => g.horizon === "year");
    const showLegacyNorthStar =
      Boolean(project.stageNorthStar) &&
      !hasExplicitYearGoal &&
      (horizonFilter === "all" || horizonFilter === "year");

    const parentAnchorGoal =
      horizonFilter !== "all" ? findParentHorizonGoal(activeGoalsAll, horizonFilter) : null;
    const parentAnchorText =
      parentAnchorGoal
        ? `${formatHorizonBadge(parentAnchorGoal.horizon, parentAnchorGoal.period, nowMs, timeZone, true)}：${parentAnchorGoal.title}`
        : horizonFilter !== "all" && horizonFilter !== "year" && project.stageNorthStar?.trim()
          ? `长期：${project.stageNorthStar.trim()}`
          : null;

    // Quiet single-row collapse ONLY when BOTH active AND done goals are empty in this horizon.
    if (
      horizonFilter !== "all" &&
      filteredActiveGoals.length === 0 &&
      filteredDoneGoals.length === 0 &&
      !showLegacyNorthStar
    ) {
      const fallbackGoal = activeGoalsAll[0];
      const fallbackBadge = fallbackGoal
        ? formatHorizonBadge(fallbackGoal.horizon, fallbackGoal.period, nowMs, timeZone, true)
        : project.stageNorthStar?.trim()
          ? "长期"
          : null;
      return (
        <View
          key={project.key}
          testID={`overview-project-quiet-${project.key}`}
          style={{
            borderRadius: 13,
            borderWidth: 1,
            borderStyle: "dashed",
            borderColor: colors.border,
            backgroundColor: colors.surface1,
            opacity: 0.85,
            paddingHorizontal: 16,
            paddingVertical: 12,
            flexDirection: "row",
            alignItems: "center",
            gap: 10,
          }}
        >
          <View
            style={{
              width: 7,
              height: 7,
              borderRadius: 4,
              backgroundColor: projectDotColor(project.key, project.order),
            }}
          />
          <Text style={{ color: colors.foregroundMuted, fontSize: type.base, fontWeight: "600" }}>
            {project.label}
          </Text>
          <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: type.caption, flex: 1 }}>
            此周期无单独目标{fallbackBadge ? ` · 沿用 ${fallbackBadge}` : ""}
          </Text>
          {canWriteModernGoals ? (
            <Pressable
              accessibilityRole="button"
              onPress={() => {
                setHorizonFilter("all");
                openAddGoalForm(project.key, horizonFilter);
              }}
            >
              <Text style={{ color: accentText, fontSize: type.badge, fontWeight: "600" }}>
                + 添加
              </Text>
            </Pressable>
          ) : null}
        </View>
      );
    }

    const primaryMetric = formatMetricDisplay(project.primaryMetric, nowMs);
    const counterMetric = formatMetricDisplay(project.counterMetric, nowMs);
    const proposals = openProposalsForProject(project, recentFeedback);
    const pausedClasses = project.pausedProposalClasses ?? [];
    const showProposalsDrawer = openProposalsProject[project.key] === true;
    const isAddingHere = addingGoal?.projectKey === project.key;
    const showDoneHere = expandedDoneProjects[project.key] === true;

    const driftedCount = activeGoalsAll.filter((g) => g.confirmationState === "drifted").length;
    const expiredCount = activeGoalsAll.filter((g) => isGoalPeriodExpired(g, nowMs, timeZone)).length;
    const latestConfirmedGoal = activeGoalsAll
      .filter((g) => g.confirmationState === "confirmed" && g.confirmedAt)
      .sort((a, b) => (b.confirmedAt ?? "").localeCompare(a.confirmedAt ?? ""))[0];
    const allConfirmed =
      activeGoalsAll.length > 0 &&
      activeGoalsAll.every((g) => g.confirmationState === "confirmed") &&
      expiredCount === 0;

    return (
      <View
        key={project.key}
        testID={`overview-project-card-${project.key}`}
        style={{
          borderRadius: 14,
          borderWidth: 1,
          borderColor: colors.border,
          backgroundColor: colors.surface1,
          padding: compact ? 15 : 19,
          gap: 12,
        }}
      >
        {/* Header */}
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <View
            style={{
              width: 7,
              height: 7,
              borderRadius: 4,
              backgroundColor: projectDotColor(project.key, project.order),
            }}
          />
          <Text style={{ color: colors.foreground, fontSize: type.lg, fontWeight: "600" }}>
            {project.label}
          </Text>
          {project.teamRepo ? (
            <View
              style={{
                paddingHorizontal: 6,
                paddingVertical: 1.5,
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

          <View style={{ flex: 1 }} />

          {/* Corner AI proposals badge — strictly hidden (0px) when zero pending proposals! */}
          {proposals.length > 0 ? (
            <Pressable
              accessibilityRole="button"
              testID={`overview-proposals-badge-${project.key}`}
              onPress={() =>
                setOpenProposalsProject((prev) => ({
                  ...prev,
                  [project.key]: !prev[project.key],
                }))
              }
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: 4,
                paddingHorizontal: 8,
                paddingVertical: 3,
                borderRadius: 7,
                borderWidth: 1,
                borderColor: accentText,
                backgroundColor: "rgba(95,211,141,0.09)",
              }}
            >
              <Icon name="Sparkles" size={12} color={accentText} />
              <Text style={{ color: accentText, fontSize: type.badge, fontWeight: "600" }}>
                {proposals.length > 0 ? `${proposals.length} 条灵感` : "提议已暂停"}
              </Text>
            </Pressable>
          ) : null}

          {project.hasVision ? (
            <Pressable
              accessibilityRole="button"
              testID={`overview-vision-open-${project.key}`}
              onPress={() => setVisionProjectKey(project.key)}
              style={({ pressed }) => ({
                flexDirection: "row",
                alignItems: "center",
                gap: 5,
                paddingHorizontal: 7,
                paddingVertical: 4,
                borderRadius: 7,
                backgroundColor: pressed ? colors.surface2 : "transparent",
              })}
            >
              <Icon name="FileText" size={13} color={colors.foregroundMuted} />
              <Text style={{ color: colors.foregroundMuted, fontSize: type.caption, fontWeight: "500" }}>
                Vision
              </Text>
            </Pressable>
          ) : null}
        </View>

        {/* On-demand AI Proposals Drawer (independent of goals) */}
        {showProposalsDrawer && (proposals.length > 0 || pausedClasses.length > 0) ? (
          <View
            testID={`overview-proposals-drawer-${project.key}`}
            style={{
              padding: 11,
              borderRadius: 9,
              borderWidth: 1,
              borderColor: colors.border,
              backgroundColor: colors.surface0,
              gap: 8,
            }}
          >
            <Text style={{ color: colors.foregroundMuted, fontSize: type.badge, fontWeight: "600" }}>
              AI 提议与灵感
            </Text>
            {pausedClasses.map(({ category }) => (
              <Pressable
                key={category}
                accessibilityRole="button"
                testID={`overview-paused-class-${project.key}-${category}`}
                disabled={!overview.canWrite || busyKey === `brake:${project.key}`}
                onPress={() => void handleResetBrake(project.key, category)}
              >
                <Text style={{ color: colors.foregroundMuted, fontSize: type.badge }}>
                  「{category}」提议已暂停
                  {overview.canWrite ? <Text style={{ color: accentText, fontWeight: "600" }}> · 恢复</Text> : null}
                </Text>
              </Pressable>
            ))}
            {proposals.map(({ goalId, item }) => {
              const canRefine = overview.canWrite && recentFeedback[item.itemKey] === "not_adopted";
              const isBusy = busyKey === `feedback:${item.itemKey}`;
              return (
                <View key={item.itemKey} style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                  <Text numberOfLines={2} style={{ color: colors.foreground, fontSize: type.caption, flex: 1 }}>
                    {item.title}
                  </Text>
                  {canRefine ? (
                    <View style={{ flexDirection: "row", gap: 10 }}>
                      <Pressable
                        accessibilityRole="button"
                        disabled={isBusy}
                        onPress={() =>
                          void handleProposalFeedback(project, goalId, item, "low_quality_noise")
                        }
                      >
                        <Text style={{ color: colors.foregroundMuted, fontSize: type.badge }}>低质</Text>
                      </Pressable>
                      <Pressable
                        accessibilityRole="button"
                        disabled={isBusy}
                        onPress={() => void handleProposalFeedback(project, goalId, item, "spark")}
                      >
                        <Text style={{ color: accentText, fontSize: type.badge, fontWeight: "600" }}>
                          留作灵感
                        </Text>
                      </Pressable>
                    </View>
                  ) : overview.canWrite ? (
                    <Pressable
                      accessibilityRole="button"
                      disabled={isBusy}
                      onPress={() =>
                        void handleProposalFeedback(project, goalId, item, "not_adopted")
                      }
                    >
                      <Text style={{ color: colors.foregroundMuted, fontSize: type.badge }}>不要</Text>
                    </Pressable>
                  ) : null}
                </View>
              );
            })}
          </View>
        ) : null}

        {/* Whisper-quiet Paired Metric Strip (hover on desktop, tap on mobile for full explanation) */}
        {primaryMetric || counterMetric ? (
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              paddingHorizontal: 12,
              paddingVertical: 8,
              borderRadius: 9,
              borderWidth: 1,
              borderColor: colors.border,
              backgroundColor: colors.surface0,
              gap: 10,
            }}
          >
            {renderMetricCell(project.key, "主指标", primaryMetric, `${project.key}:primary`)}
            {primaryMetric && counterMetric ? (
              <View style={{ width: 1, alignSelf: "stretch", backgroundColor: colors.border }} />
            ) : null}
            {renderMetricCell(project.key, "制衡", counterMetric, `${project.key}:counter`)}
          </View>
        ) : null}

        {/* Inline Tap Popover for mobile/touch or clicked desktop metric */}
        {inlineInfo?.projectKey === project.key ? (
          <InlineInfoPopover
            payload={inlineInfo.payload}
            theme={theme}
            compact={compact}
            onClose={() => setInlineInfo(null)}
          />
        ) : null}

        {/* Single-Horizon Filter Parent Anchor (keeps North Star visible when zoomed into week/month!) */}
        {parentAnchorText ? (
          <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: type.badge }}>
            ↑ {parentAnchorText}
          </Text>
        ) : null}

        {/* Pure Multi-Horizon Goal Stack (ZERO execution tasks!) */}
        <View>
          {filteredActiveGoals.map((goal, idx) => renderGoalRow(project, goal, idx))}

          {/* Backward-compatible fallback for legacy stageNorthStar before migration into a year goal */}
          {showLegacyNorthStar && project.stageNorthStar ? (
            <View
              style={{
                borderTopWidth: filteredActiveGoals.length === 0 ? 0 : 1,
                borderTopColor: colors.border,
                paddingVertical: 9,
                flexDirection: "row",
                alignItems: "flex-start",
                gap: compact ? 8 : 10,
              }}
            >
              <View style={{ width: compact ? 52 : 74, paddingTop: 1 }}>
                <View
                  style={{
                    alignSelf: "flex-start",
                    paddingHorizontal: 7,
                    paddingVertical: 2,
                    borderRadius: 5,
                    borderWidth: 1,
                    borderColor: horizonTone("year", theme).bd,
                    backgroundColor: horizonTone("year", theme).bg,
                  }}
                >
                  <Text style={{ color: horizonTone("year", theme).fg, fontSize: type.badge, fontWeight: "600" }}>
                    北极星
                  </Text>
                </View>
              </View>
              <Text
                numberOfLines={3}
                style={{
                  flex: 1,
                  color: colors.foreground,
                  fontSize: type.base,
                  lineHeight: type.lineHeight(type.base, 1.48),
                }}
              >
                {project.stageNorthStar}
              </Text>
            </View>
          ) : null}

          {filteredActiveGoals.length === 0 && !showLegacyNorthStar && filteredDoneGoals.length === 0 ? (
            <Text style={{ color: colors.foregroundMuted, fontSize: type.caption, paddingVertical: 6 }}>
              暂无活跃目标，点右下角「+ 目标」添加。
            </Text>
          ) : null}
        </View>

        {/* Collapsed Done Goals Footer Toggle */}
        {filteredDoneGoals.length > 0 ? (
          <View style={{ borderTopWidth: 1, borderTopColor: colors.border, paddingTop: 8, gap: 4 }}>
            <Pressable
              accessibilityRole="button"
              onPress={() =>
                setExpandedDoneProjects((prev) => ({
                  ...prev,
                  [project.key]: !prev[project.key],
                }))
              }
              style={{ flexDirection: "row", alignItems: "center", gap: 5 }}
            >
              <Text style={{ color: colors.foregroundMuted, fontSize: type.badge }}>
                已达成 {filteredDoneGoals.length} 项
              </Text>
              <Icon
                name={showDoneHere ? "ChevronDown" : "ChevronRight"}
                size={12}
                color={colors.foregroundMuted}
              />
            </Pressable>
            {showDoneHere ? filteredDoneGoals.map((g, i) => renderGoalRow(project, g, i)) : null}
          </View>
        ) : null}

        {/* Inline Add Goal Form */}
        {isAddingHere && addingGoal ? (
          <View
            style={{
              padding: 11,
              borderRadius: 9,
              borderWidth: 1,
              borderColor: accentText,
              backgroundColor: colors.surface0,
              gap: 8,
            }}
          >
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
              {HORIZON_LIST.map((h) => {
                const sel = addingGoal.horizon === h;
                return (
                  <Pressable
                    key={h}
                    accessibilityRole="button"
                    onPress={() =>
                      setAddingGoal((prev) =>
                        prev
                          ? {
                              ...prev,
                              horizon: h,
                              period: getCurrentPeriodForHorizon(h, nowMs, timeZone),
                            }
                          : prev,
                      )
                    }
                    style={{
                      paddingHorizontal: 8,
                      paddingVertical: 3,
                      borderRadius: 6,
                      borderWidth: 1,
                      borderColor: sel ? accentText : colors.border,
                      backgroundColor: sel ? "rgba(95,211,141,0.12)" : colors.surface1,
                    }}
                  >
                    <Text
                      style={{
                        color: sel ? accentText : colors.foregroundMuted,
                        fontSize: type.badge,
                        fontWeight: sel ? "600" : "400",
                      }}
                    >
                      {GOAL_HORIZON_LABELS[h]}
                    </Text>
                  </Pressable>
                );
              })}
              <TextInput
                value={addingGoal.period}
                onChangeText={(period) =>
                  setAddingGoal((prev) => (prev ? { ...prev, period } : prev))
                }
                placeholder="如 2027-01"
                placeholderTextColor={colors.foregroundMuted}
                style={{
                  minWidth: 86,
                  color: colors.foreground,
                  backgroundColor: colors.surface1,
                  borderWidth: 1,
                  borderColor: colors.border,
                  borderRadius: 6,
                  paddingHorizontal: 7,
                  paddingVertical: 3,
                  fontSize: type.badge,
                }}
              />
            </View>
            <TextInput
              value={addingGoal.title}
              onChangeText={(title) => setAddingGoal((prev) => (prev ? { ...prev, title } : prev))}
              onSubmitEditing={() => void handleAddGoal()}
              placeholder="输入清晰的目标，回车保存"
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
              value={addingGoal.note}
              onChangeText={(note) => setAddingGoal((prev) => (prev ? { ...prev, note } : prev))}
              placeholder="准出标准 / 说明（可选）"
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
            <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 10 }}>
              <Pressable accessibilityRole="button" onPress={() => setAddingGoal(null)}>
                <Text style={{ color: colors.foregroundMuted, fontSize: type.caption }}>取消</Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                disabled={!addingGoal.title.trim() || busyKey !== null}
                onPress={() => void handleAddGoal()}
                style={{
                  paddingHorizontal: 11,
                  paddingVertical: 4,
                  borderRadius: 6,
                  backgroundColor: colors.accent,
                  opacity: addingGoal.title.trim() ? 1 : 0.5,
                }}
              >
                <Text style={{ color: colors.accentForeground, fontSize: type.caption, fontWeight: "600" }}>
                  保存
                </Text>
              </Pressable>
            </View>
          </View>
        ) : null}

        {/* Card Footer: Confirmation Stamp + Add Goal Trigger */}
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            paddingTop: 8,
            borderTopWidth: 1,
            borderTopColor: colors.border,
            gap: 8,
          }}
        >
          <Text
            numberOfLines={1}
            style={{
              color:
                driftedCount > 0 || expiredCount > 0
                  ? colors.statusWarning
                  : colors.foregroundMuted,
              fontSize: type.badge,
              flex: 1,
            }}
          >
            {driftedCount > 0
              ? `! ${driftedCount} 项改动待确认`
              : expiredCount > 0
                ? `! ${expiredCount} 项已到期`
                : allConfirmed && latestConfirmedGoal?.confirmedSource
                  ? `✓ 全部已确认 · ${latestConfirmedGoal.confirmedSource}${latestConfirmedGoal.confirmedAt ? ` · ${formatShortDate(latestConfirmedGoal.confirmedAt)}` : ""}`
                  : "待复盘确认"}
          </Text>
          {canWriteModernGoals ? (
            <Pressable
              accessibilityRole="button"
              testID={`overview-add-goal-btn-${project.key}`}
              hitSlop={8}
              onPress={() => openAddGoalForm(project.key)}
            >
              <Text style={{ color: colors.foregroundMuted, fontSize: type.badge }}>+ 目标</Text>
            </Pressable>
          ) : null}
        </View>
      </View>
    );
  };

  const renderHorizonLens = () => {
    const lensLabel = (h: HorizonFilter): { main: string; sub?: string } => {
      if (h === "all") return { main: "全部周期" };
      const cur = getCurrentPeriodForHorizon(h, nowMs, timeZone);
      if (h === "week") return { main: "本周", sub: cur.slice(5) };
      if (h === "month") return { main: "本月", sub: `${Number(cur.slice(5, 7))}月` };
      if (h === "quarter") return { main: "本季", sub: cur.slice(5) };
      return { main: "今年", sub: cur };
    };

    return (
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 12,
          flexWrap: "wrap",
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <View
            testID="overview-horizon-lens"
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 2,
              padding: 3,
              borderRadius: 10,
              borderWidth: 1,
              borderColor: colors.border,
              backgroundColor: colors.surface1,
            }}
          >
            {HORIZON_FILTERS.map((h) => {
              const on = horizonFilter === h;
              const lbl = lensLabel(h);
              const hasWarn = h !== "all" && horizonWarnSet.has(h);
              return (
                <Pressable
                  key={h}
                  accessibilityRole="button"
                  accessibilityState={{ selected: on }}
                  testID={`overview-lens-${h}`}
                  onPress={() => setHorizonFilter(h)}
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 5,
                    paddingHorizontal: compact ? 9 : 11,
                    paddingVertical: 5,
                    borderRadius: 7,
                    backgroundColor: on ? colors.surface2 : "transparent",
                  }}
                >
                  <Text
                    style={{
                      color: on ? colors.foreground : colors.foregroundMuted,
                      fontSize: type.caption,
                      fontWeight: on ? "600" : "400",
                    }}
                  >
                    {lbl.main}
                  </Text>
                  {!compact && lbl.sub ? (
                    <Text
                      style={{
                        color: colors.foregroundMuted,
                        fontSize: type.badge,
                        fontVariant: ["tabular-nums"],
                      }}
                    >
                      {lbl.sub}
                    </Text>
                  ) : null}
                  {hasWarn ? (
                    <View
                      style={{
                        width: 6,
                        height: 6,
                        borderRadius: 3,
                        backgroundColor: colors.statusWarning,
                      }}
                    />
                  ) : null}
                </Pressable>
              );
            })}
          </View>

          {horizonFilter !== "all" ? (
            <Text style={{ color: colors.foregroundMuted, fontSize: type.badge, fontVariant: ["tabular-nums"] }}>
              {formatHorizonRemaining(horizonFilter, nowMs, timeZone)}
            </Text>
          ) : null}
        </View>

        {/* Compact Desktop Quick Capture */}
        {!compact ? (
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8, minWidth: 260, maxWidth: 380, flex: 1 }}>
            <View
              style={{
                flex: 1,
                flexDirection: "row",
                alignItems: "center",
                gap: 8,
                paddingHorizontal: 11,
                paddingVertical: 5,
                borderRadius: 9,
                borderWidth: 1,
                borderColor: colors.border,
                backgroundColor: colors.surface1,
              }}
            >
              <Icon name="Sparkles" size={14} color={colors.foregroundMuted} />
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
                    ? "多主冲突 · 只读"
                    : overview.canWrite
                      ? "记一句闪念，写入今日日记"
                      : "主写入主机离线 · 只读"
                }
                placeholderTextColor={colors.foregroundMuted}
                style={{ flex: 1, color: colors.foreground, fontSize: type.caption, paddingVertical: 2 }}
              />
              <Pressable
                accessibilityRole="button"
                testID="overview-quick-capture-submit"
                disabled={!overview.canWrite || !captureText.trim() || captureSubmitting}
                onPress={() => void handleCaptureSubmit()}
                style={{
                  paddingHorizontal: 8,
                  paddingVertical: 3,
                  borderRadius: 5,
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
                    fontSize: type.badge,
                    fontWeight: "600",
                  }}
                >
                  {captureSubmitting ? "…" : "记录"}
                </Text>
              </Pressable>
            </View>
          </View>
        ) : null}
      </View>
    );
  };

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
          paddingTop: compact ? 12 : 16,
          paddingBottom: compact ? 20 : 40,
        }}
      >
        <View style={{ width: "100%", maxWidth: 1140, gap: compact ? 12 : 16 }}>
          {renderHorizonLens()}

          {/* Quick-capture receipt or read-only / upgrade warning line */}
          {!compact &&
          (latestCapture ||
            overview.multiPrimaryConflict ||
            overview.primaryOfflineReadOnly ||
            primaryNeedsGoalUpgrade) ? (
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingHorizontal: 4, gap: 10 }}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flex: 1 }}>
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
                ) : null}
              </View>
              {overview.multiPrimaryConflict ? (
                <Text style={{ color: colors.statusWarning, fontSize: type.badge }}>
                  检测到多个主写入主机在线，已切为只读
                </Text>
              ) : overview.primaryOfflineReadOnly ? (
                <Text style={{ color: colors.statusWarning, fontSize: type.badge }}>
                  主写入主机离线 · 当前只读
                </Text>
              ) : primaryNeedsGoalUpgrade ? (
                <Text style={{ color: colors.statusWarning, fontSize: type.badge }}>
                  主写入主机插件版本较旧 · 目标编辑已锁定只读，请先升级主写入主机
                </Text>
              ) : null}
            </View>
          ) : null}

          {/* Warm Attention Bar (only when exceptions exist) */}
          {attentionItems.length > 0 ? (
            <View
              testID="overview-attention-bar"
              style={{
                flexDirection: "row",
                alignItems: "center",
                flexWrap: "wrap",
                gap: 8,
                paddingHorizontal: 13,
                paddingVertical: 9,
                borderRadius: 11,
                borderWidth: 1,
                borderColor: colors.statusWarning,
                backgroundColor: "rgba(212,164,74,0.10)",
              }}
            >
              <Text style={{ color: colors.statusWarning, fontSize: type.caption, fontWeight: "600" }}>
                ! {attentionItems.length} 项需关注
              </Text>
              {attentionItems.slice(0, 4).map((it) => (
                <Pressable
                  key={it.key}
                  accessibilityRole="button"
                  onPress={() => {
                    setHorizonFilter("all");
                    if (it.goalId) {
                      const gk = `${it.projectKey}:${it.goalId}`;
                      if (it.kind === "drifted") {
                        setConfirmingGoalKey(gk);
                        setExpandedGoalKey(null);
                      } else {
                        setExpandedGoalKey(gk);
                        setConfirmingGoalKey(null);
                      }
                    }
                  }}
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 6,
                    paddingHorizontal: 10,
                    paddingVertical: 3,
                    borderRadius: 999,
                    borderWidth: 1,
                    borderColor: colors.border,
                    backgroundColor: colors.surface1,
                  }}
                >
                  <Text style={{ color: colors.foreground, fontSize: type.badge }}>{it.chipLabel}</Text>
                  <Text style={{ color: colors.statusWarning, fontSize: type.badge, fontWeight: "600" }}>
                    {it.ctaLabel}
                  </Text>
                </Pressable>
              ))}
            </View>
          ) : null}

          {/* Project Cards */}
          {compact || overview.projects.length === 1 ? (
            <View style={{ gap: 12 }}>{overview.projects.map(renderProjectCard)}</View>
          ) : (
            <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 18 }}>
              <View style={{ flex: 1, minWidth: 0, gap: 18 }}>{leftCol.map(renderProjectCard)}</View>
              <View style={{ flex: 1, minWidth: 0, gap: 18 }}>{rightCol.map(renderProjectCard)}</View>
            </View>
          )}
        </View>
      </ScrollView>

      {/* Desktop Floating HoverCard Surface */}
      {!compact && Platform.OS === "web" ? (
        <BoardHoverCardSurface controller={hoverCard} theme={theme} />
      ) : null}

      {/* Mobile thumb-zone quick-capture dock */}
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
                    ? "记一句闪念，写入今日日记"
                    : "主写入主机离线（只读）"
              }
              placeholderTextColor={colors.foregroundMuted}
              style={{ flex: 1, color: colors.foreground, fontSize: type.sm, paddingVertical: 4 }}
            />
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="记录闪念"
              testID="overview-quick-capture-submit-mobile"
              disabled={!overview.canWrite || !captureText.trim() || captureSubmitting}
              onPress={() => void handleCaptureSubmit()}
              style={{
                width: 30,
                height: 30,
                borderRadius: 15,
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
