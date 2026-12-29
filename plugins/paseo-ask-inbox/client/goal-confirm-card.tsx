import type { PluginTheme } from "@getpaseo/plugin";
import type { PluginChatFooterItemProps } from "@getpaseo/plugin/client";
import { Icon, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  computeGoalConfirmDecisionDigest,
  diffGoalText,
  expectedGoalConfirmHash,
  goalConfirmActionResultLabel,
  goalResultStillApplies,
  type GoalConfirmAction,
  type GoalConfirmCard,
  type GoalConfirmDecision,
  type GoalConfirmItem,
  type GoalConfirmPrimaryItemResult,
} from "../shared/goal-confirm";
import {
  findParentHorizonGoal,
  formatHorizonBadge,
  getCurrentPeriodForHorizon,
  GOAL_HORIZON_LABELS,
  isGoalPeriodExpired,
  type GoalHorizon,
  type OverviewGoal,
} from "../shared/project-overview";
import {
  cancelPendingGoalConfirmIntent,
  ensureGoalConfirmAutoFlushMonitor,
  flushGoalConfirmCard,
  recheckGoalConfirmDeliveryStatus,
  submitGoalConfirmCard,
} from "./goal-confirm-orchestrator";
import { useAgentGoalConfirmCards } from "./goal-confirm-store";
import { useCrossHostOverview } from "./overview-store";
import { dismissGoalConfirmOnHost, hostSupportsGoalConfirmBatch, saveGoalConfirmDraftOnHost } from "./rpc-bridge";
import { accentTextColor, isDarkTheme, typeScale } from "./theme";
import { doublePressStyle } from "./web";

const HORIZON_OPTIONS: readonly GoalHorizon[] = ["week", "month", "quarter", "year"];

interface LocalChoice {
  readonly action: GoalConfirmAction;
  readonly title: string;
  readonly note: string;
  readonly horizon: GoalHorizon | null;
  readonly period: string;
  readonly userNote: string;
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

function NoteDiffBlock({
  before,
  after,
  theme,
  fontSize,
  lineHeight,
}: {
  readonly before: string;
  readonly after: string;
  readonly theme: PluginTheme;
  readonly fontSize: number;
  readonly lineHeight: number;
}) {
  const colors = theme.colors;
  // Short edits use inline char diff; long note rewrites render clean before->after blocks to avoid shredded confetti.
  if (before.length + after.length <= 160) {
    return (
      <InlineDiffText
        before={before}
        after={after}
        theme={theme}
        fontSize={fontSize}
        lineHeight={lineHeight}
      />
    );
  }
  return (
    <View style={{ gap: 4 }}>
      <Text style={{ color: colors.foregroundMuted, fontSize, lineHeight }}>
        新说明：{after}
      </Text>
    </View>
  );
}

function InlineDiffText({
  before,
  after,
  theme,
  fontSize,
  lineHeight,
}: {
  readonly before: string;
  readonly after: string;
  readonly theme: PluginTheme;
  readonly fontSize: number;
  readonly lineHeight: number;
}) {
  const segs = useMemo(() => diffGoalText(before, after), [before, after]);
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

interface OptionDescriptor {
  readonly letter: string;
  readonly key: string;
  readonly label: string;
  readonly action: GoalConfirmAction;
  readonly recommended?: boolean;
  readonly opensEditor?: boolean;
  readonly applyFromProposal?: boolean;
  readonly applyFromLive?: boolean;
}

function buildOptionsForItem(params: {
  readonly item: GoalConfirmItem;
  readonly liveGoal: OverviewGoal | undefined;
  readonly conflict: GoalConfirmPrimaryItemResult | undefined;
  readonly isExpired: boolean;
  readonly rolloverPeriod: string;
}): OptionDescriptor[] {
  const { item, liveGoal, conflict, isExpired, rolloverPeriod } = params;

  if (conflict) {
    if (!conflict.liveGoal || conflict.liveGoal.archivedAt) {
      return [
        {
          letter: "A",
          key: "ack-gone",
          label: conflict.liveGoal?.archivedAt ? "确认已归档移出" : "确认该目标已移除",
          action: "ack-gone",
          recommended: true,
        },
      ];
    }
    const opts: OptionDescriptor[] = [
      { letter: "A", key: "accept-live", label: "接受最新版本", action: "keep", applyFromLive: true },
    ];
    if (conflict.confirmedBaseline) {
      opts.push({ letter: "B", key: "restore", label: "恢复成我确认的版本", action: "restore" });
    }
    opts.push({
      letter: String.fromCharCode(65 + opts.length),
      key: "edit",
      label: "我来改",
      action: "update",
      opensEditor: true,
    });
    return opts;
  }

  if (item.operation === "add") {
    return [
      { letter: "A", key: "add", label: "确认新增到看板", action: "add", recommended: true },
      { letter: "B", key: "edit-add", label: "修改后新增", action: "add", opensEditor: true },
      { letter: "C", key: "skip", label: "暂不新增", action: "skip" },
    ];
  }

  const isDrifted = liveGoal?.confirmationState === "drifted";
  if (isDrifted) {
    const opts: OptionDescriptor[] = [
      { letter: "A", key: "accept-drift", label: "接受这次改动", action: "keep" },
    ];
    if (liveGoal?.confirmedBaseline) {
      opts.push({ letter: "B", key: "restore", label: "恢复成我确认的版本", action: "restore" });
    }
    opts.push({
      letter: String.fromCharCode(65 + opts.length),
      key: "edit",
      label: "我来改",
      action: "update",
      opensEditor: true,
    });
    return opts;
  }

  if (isExpired) {
    return [
      {
        letter: "A",
        key: "rollover",
        label: `顺延到本期（${rolloverPeriod}）`,
        action: "rollover",
        recommended: true,
      },
      { letter: "B", key: "done", label: "已达成", action: "done" },
      { letter: "C", key: "edit", label: "我来改", action: "update", opensEditor: true },
      { letter: "D", key: "delete", label: "放弃移出", action: "delete" },
    ];
  }

  const hasProposal =
    (item.proposedTitle && item.proposedTitle !== item.currentTitle) ||
    (item.proposedNote !== undefined && item.proposedNote !== item.currentNote) ||
    (item.proposedHorizon && item.proposedHorizon !== item.horizon) ||
    (item.proposedPeriod && item.proposedPeriod !== item.period);

  if (hasProposal) {
    return [
      {
        letter: "A",
        key: "adopt-proposal",
        label: "采用建议改写",
        action: "update",
        recommended: true,
        applyFromProposal: true,
      },
      { letter: "B", key: "keep", label: "保持原样", action: "keep" },
      { letter: "C", key: "edit", label: "我来改（可调整周期与文案）", action: "update", opensEditor: true },
      { letter: "D", key: "done", label: "标为已达成", action: "done" },
      { letter: "E", key: "delete", label: "移除这个目标", action: "delete" },
    ];
  }

  return [
    { letter: "A", key: "keep", label: "保持", action: "keep", recommended: true },
    { letter: "B", key: "edit", label: "我来改", action: "update", opensEditor: true },
    { letter: "C", key: "done", label: "标为已达成", action: "done" },
    { letter: "D", key: "delete", label: "移除这个目标", action: "delete" },
  ];
}

function extractCardInitialChoices(card: GoalConfirmCard): Record<string, LocalChoice> {
  const validById = new Map(card.items.map((it) => [it.itemId, it]));
  const init: Record<string, LocalChoice> = {};
  for (const [id, d] of Object.entries(card.draftDecisions ?? {})) {
    const item = validById.get(id);
    if (!item) continue;
    if (d.projectKey !== item.projectKey) continue;
    if (item.operation === "review" && d.goalId !== item.goalId) continue;
    init[id] = {
      action: d.action,
      title: d.title ?? "",
      note: d.note ?? "",
      horizon: d.horizon ?? null,
      period: d.period ?? "",
      userNote: d.userNote ?? "",
    };
  }
  return init;
}

export function GoalConfirmCardPanel({
  card,
  theme,
  compact,
  onSettled,
}: {
  readonly card: GoalConfirmCard;
  readonly theme: PluginTheme;
  readonly compact: boolean;
  readonly onSettled?: () => void;
}) {
  const overview = useCrossHostOverview();
  const colors = theme.colors;
  const accentText = accentTextColor(theme);
  const type = typeScale(theme, compact);
  const toast = useToast();

  const cardIdentity = `${card.serverId}:${card.cardId}:${card.openedAt}`;
  const isConflictMode = card.intent?.state === "partial-conflict";
  const conflictMap = useMemo(() => {
    const map = new Map<string, GoalConfirmPrimaryItemResult>();
    for (const c of card.intent?.conflicts ?? []) map.set(c.itemId, c);
    return map;
  }, [card.intent?.conflicts]);

  const activeItems = useMemo(() => {
    if (isConflictMode && conflictMap.size > 0) {
      return card.items.filter((it) => conflictMap.has(it.itemId));
    }
    return card.items;
  }, [card.items, isConflictMode, conflictMap]);

  const [stepIndex, setStepIndex] = useState(0);
  const [selectedOptionKeys, setSelectedOptionKeys] = useState<Record<string, string>>({});
  const [choices, setChoices] = useState<Record<string, LocalChoice>>(() =>
    extractCardInitialChoices(card),
  );
  const [busy, setBusy] = useState(false);
  const [statusNote, setStatusNote] = useState<string | null>(null);
  const lastTapRef = useRef<{ key: string; at: number } | null>(null);
  const prevCardIdentityRef = useRef(cardIdentity);

  // Strict per-card state isolation: switching to a different card in a reused host slot resets
  // all local selections so an earlier card's choices can never bleed into a newer card.
  useEffect(() => {
    if (prevCardIdentityRef.current === cardIdentity) return;
    prevCardIdentityRef.current = cardIdentity;
    setStepIndex(0);
    setSelectedOptionKeys({});
    setChoices(extractCardInitialChoices(card));
    setBusy(false);
    setStatusNote(null);
    lastTapRef.current = null;
  }, [cardIdentity, card]);

  useEffect(() => {
    setStepIndex((idx) => Math.min(idx, Math.max(0, activeItems.length - 1)));
  }, [activeItems.length]);

  // Clear local choices ONLY when conflict item set or live conflict hash actually changes
  // (never on draft-save snapshot re-emissions whose deserialized array ref changed).
  const conflictSignature = useMemo(
    () =>
      (card.intent?.conflicts ?? [])
        .map((c) => `${c.itemId}:${c.liveGoal?.contentHash ?? (c.liveGoal?.archivedAt ? "archived" : "gone")}`)
        .join("|"),
    [card.intent?.conflicts],
  );
  useEffect(() => {
    if (!conflictSignature) return;
    const conflictIds = conflictSignature.split("|").map((part) => part.split(":")[0]!);
    setSelectedOptionKeys((prev) => {
      const next = { ...prev };
      for (const id of conflictIds) delete next[id];
      return next;
    });
    setChoices((prev) => {
      const next = { ...prev };
      for (const id of conflictIds) delete next[id];
      return next;
    });
    setStepIndex(0);
  }, [conflictSignature]);

  const currentItemForMemo = activeItems[stepIndex];
  const liveProjectForMemo = currentItemForMemo
    ? overview.projects.find((p) => p.key === currentItemForMemo.projectKey)
    : undefined;
  const liveGoalForMemo =
    currentItemForMemo?.goalId && liveProjectForMemo
      ? liveProjectForMemo.goals.find((g) => g.id === currentItemForMemo.goalId)
      : undefined;
  const nowMs = Date.now();

  // Keep ALL hooks above conditional returns so switching pending -> pending-primary -> settled
  // never violates React's Rules of Hooks.
  const parentAnchorText = useMemo(() => {
    if (!currentItemForMemo) return null;
    if (currentItemForMemo.parentContext?.trim()) return currentItemForMemo.parentContext.trim();
    const h = currentItemForMemo.horizon ?? liveGoalForMemo?.horizon;
    if (!h || !liveProjectForMemo) return null;
    const parent = findParentHorizonGoal(liveProjectForMemo.goals, h);
    if (parent) {
      const badge = formatHorizonBadge(parent.horizon, parent.period, nowMs, overview.timeZone, true);
      return `${badge}目标：${parent.title}`;
    }
    if (h !== "year" && liveProjectForMemo.stageNorthStar?.trim()) {
      return `长期目标：${liveProjectForMemo.stageNorthStar.trim()}`;
    }
    return null;
  }, [
    currentItemForMemo,
    liveGoalForMemo?.horizon,
    liveProjectForMemo,
    nowMs,
    overview.timeZone,
  ]);

  // Settled read-only summary view
  if (card.status === "settled") {
    const results = card.settledResults ?? Object.values(card.intent?.appliedResults ?? {});
    const byId = new Map(results.map((r) => [r.itemId, r]));
    const timeLabel = card.settledAt ? card.settledAt.slice(5, 16).replace("T", " ") : "";
    return (
      <View
        testID={`goal-confirm-settled-${card.cardId}`}
        style={{
          borderRadius: 13,
          borderWidth: 1,
          borderColor: colors.border,
          backgroundColor: colors.surface1,
          overflow: "hidden",
        }}
      >
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            paddingHorizontal: 14,
            paddingVertical: 10,
            borderBottomWidth: 1,
            borderColor: colors.border,
          }}
        >
          <Text style={{ color: colors.foreground, fontSize: type.sm, fontWeight: "600", flex: 1 }}>
            {card.reviewLabel} · 目标确认
          </Text>
          <Text style={{ color: colors.foregroundMuted, fontSize: type.badge }}>
            {card.items.length} / {card.items.length}
          </Text>
        </View>
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 6,
            paddingHorizontal: 14,
            paddingVertical: 8,
            backgroundColor: "rgba(95,211,141,0.08)",
          }}
        >
          <Icon name="Check" size={13} color={accentText} />
          <Text style={{ color: accentText, fontSize: type.caption, fontWeight: "500" }}>
            已直接写回看板{timeLabel ? ` · ${timeLabel}` : ""}
          </Text>
        </View>
        {card.items.map((item, idx) => {
          const res = byId.get(item.itemId);
          const actionText = res ? goalConfirmActionResultLabel(res.action, res.archived) : "已处理";
          const tone = horizonTone(item.horizon, theme);
          return (
            <View
              key={item.itemId}
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: 8,
                paddingHorizontal: 14,
                paddingVertical: 7,
                borderTopWidth: idx === 0 ? 0 : 1,
                borderColor: colors.border,
              }}
            >
              <Text style={{ color: colors.foregroundMuted, fontSize: type.badge, width: 64 }} numberOfLines={1}>
                {item.projectLabel}
              </Text>
              {item.horizon ? (
                <View
                  style={{
                    paddingHorizontal: 6,
                    paddingVertical: 1,
                    borderRadius: 4,
                    borderWidth: 1,
                    borderColor: tone.bd,
                    backgroundColor: tone.bg,
                  }}
                >
                  <Text style={{ color: tone.fg, fontSize: type.badge, fontWeight: "600" }}>
                    {formatHorizonBadge(item.horizon, item.period, Date.now(), overview.timeZone, true)}
                  </Text>
                </View>
              ) : null}
              <Text style={{ color: colors.foreground, fontSize: type.caption, flex: 1 }} numberOfLines={1}>
                {item.currentTitle}
              </Text>
              <Text
                style={{
                  color:
                    res?.action === "delete"
                      ? colors.statusDanger
                      : res?.action === "keep"
                        ? colors.foregroundMuted
                        : accentText,
                  fontSize: type.badge,
                  fontWeight: "500",
                }}
              >
                {actionText}
              </Text>
            </View>
          );
        })}
      </View>
    );
  }

  // Pending Primary (primary host offline / waiting auto-flush) or Primary-written (delivery retry)
  if (card.intent?.state === "pending-primary" || card.intent?.state === "primary-written") {
    const primaryDone = card.intent.state === "primary-written";
    const wrongPrimary = card.intent.primaryHostId && overview.primaryHostId &&
      card.intent.primaryHostId !== overview.primaryHostId;
    const changed = primaryDone && !wrongPrimary && overview.recoveryReady && !overview.overviewError
      ? Object.values(card.intent.appliedResults).find((r) => !goalResultStillApplies(r, overview.projects))
      : undefined;
    const needsUpgrade =
      !primaryDone &&
      overview.canWrite &&
      Boolean(overview.primaryHostId) &&
      (!overview.supportsGoalConfirmBatch || !hostSupportsGoalConfirmBatch(overview.primaryHostId));

    function pendingNotice() {
      if (overview.multiPrimaryConflict) return "检测到多个主写入主机同时在线，已暂停写回和发送回执。";
      if (wrongPrimary) return "主写入机已变更，请连回原主机核对批次。";
      if (changed) return `当前看板中的目标（${changed.projectKey}/${changed.goalId}）与写回结果不符，已暂停发送回执。`;
      if (primaryDone) return "目标已写回主写入机看板，等待将回执送达原会话。";
      if (needsUpgrade) return "主写入主机尚未升级，暂无法写回目标确认，请先更新主写入主机。";
      if (overview.canWrite) return "选择已保存，等待主写入机核对写回结果。";
      return "主写入主机暂时离线 · 你的选择已保存，连上后自动写回并发送。";
    }

    const handleRetryNow = async () => {
      setBusy(true);
      try {
        const res = await flushGoalConfirmCard(card);
        if (res.outcome === "settled") {
          toast.show("已写回看板并同步会话", { variant: "success" });
          onSettled?.();
        } else if (res.outcome === "queued-offline") {
          toast.show("主写入主机仍离线，连上后会自动写回", { variant: "info" });
        } else if (res.outcome === "partial-conflict") {
          toast.show(`其余 ${res.appliedCount} 项已写回，${res.conflictCount} 项有并发改动需重新确认`, {
            variant: "info",
          });
        } else if ("error" in res && res.error) {
          setStatusNote(res.error);
        }
      } finally {
        setBusy(false);
      }
    };

    const handleCancelEdit = async () => {
      setBusy(true);
      try {
        const res = await cancelPendingGoalConfirmIntent(card);
        if (!res.ok && res.error) toast.show(res.error, { variant: "info" });
      } finally {
        setBusy(false);
      }
    };

    const handleRecheck = async () => {
      setBusy(true);
      try {
        const st = await recheckGoalConfirmDeliveryStatus(card);
        if (st.status === "delivered") {
          toast.show("已确认送达会话", { variant: "success" });
          onSettled?.();
        } else {
          setStatusNote(
            st.status === "pending-delivery"
              ? "确认未送达，可安全重发回执"
              : "当前仍无法确认送达状态，请稍后核对",
          );
        }
      } finally {
        setBusy(false);
      }
    };

    return (
      <View
        testID={`goal-confirm-queued-${card.cardId}`}
        style={{
          borderRadius: 13,
          borderWidth: 1,
          borderColor: colors.statusWarning,
          backgroundColor: colors.surface1,
          overflow: "hidden",
        }}
      >
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            paddingHorizontal: 14,
            paddingVertical: 10,
            borderBottomWidth: 1,
            borderColor: colors.border,
          }}
        >
          <Text style={{ color: colors.foreground, fontSize: type.sm, fontWeight: "600" }}>
            {card.reviewLabel} · 目标确认
          </Text>
          <Text style={{ color: colors.foregroundMuted, fontSize: type.badge }}>
            {card.items.length} / {card.items.length}
          </Text>
        </View>
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 8,
            paddingHorizontal: 14,
            paddingVertical: 11,
            backgroundColor: "rgba(212,164,74,0.10)",
          }}
        >
          <Icon name={primaryDone && !changed && !wrongPrimary && !overview.multiPrimaryConflict ? "Check" : "AlertCircle"} size={14} color={colors.statusWarning} />
          <Text style={{ color: colors.statusWarning, fontSize: type.caption, flex: 1, lineHeight: type.lineHeight(type.caption, 1.45) }}>
            {pendingNotice()}
          </Text>
        </View>
        {statusNote ? (
          <Text style={{ color: colors.foregroundMuted, fontSize: type.badge, paddingHorizontal: 14, paddingTop: 8 }}>
            {statusNote}
          </Text>
        ) : null}
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "flex-end",
            gap: 10,
            paddingHorizontal: 14,
            paddingVertical: 10,
            borderTopWidth: 1,
            borderColor: colors.border,
          }}
        >
          {!primaryDone ? (
            <Pressable accessibilityRole="button" disabled={busy} onPress={() => void handleCancelEdit()}>
              <Text style={{ color: colors.foregroundMuted, fontSize: type.caption }}>修改选择</Text>
            </Pressable>
          ) : (
            <Pressable accessibilityRole="button" disabled={busy} onPress={() => void handleRecheck()}>
              <Text style={{ color: colors.foregroundMuted, fontSize: type.caption }}>核对送达</Text>
            </Pressable>
          )}
          <Pressable
            accessibilityRole="button"
            disabled={busy || needsUpgrade}
            onPress={() => void handleRetryNow()}
            style={{
              paddingHorizontal: 12,
              paddingVertical: 6,
              borderRadius: 7,
              backgroundColor: colors.accent,
              opacity: busy || needsUpgrade ? 0.5 : 1,
            }}
          >
            <Text style={{ color: colors.accentForeground, fontSize: type.caption, fontWeight: "600" }}>
              {busy ? "处理中…" : primaryDone ? "重发回执" : "立即重试写回"}
            </Text>
          </Pressable>
        </View>
      </View>
    );
  }

  const currentItem = currentItemForMemo;
  if (!currentItem) return null;

  const liveProject = liveProjectForMemo;
  const liveGoal = liveGoalForMemo;
  const conflict = conflictMap.get(currentItem.itemId);
  const isExpired =
    !conflict &&
    currentItem.operation === "review" &&
    isGoalPeriodExpired(
      {
        horizon: liveGoal?.horizon ?? currentItem.horizon,
        period: liveGoal?.period ?? currentItem.period,
        status: liveGoal?.status ?? "on-track",
        archivedAt: liveGoal?.archivedAt,
      },
      nowMs,
      overview.timeZone,
    );
  const rolloverPeriod =
    currentItem.rolloverPeriod ||
    ((liveGoal?.horizon ?? currentItem.horizon)
      ? getCurrentPeriodForHorizon((liveGoal?.horizon ?? currentItem.horizon)!, nowMs, overview.timeZone)
      : "");

  const options = buildOptionsForItem({
    item: currentItem,
    liveGoal,
    conflict,
    isExpired,
    rolloverPeriod,
  });

  const currentChoice = choices[currentItem.itemId];
  const currentSelectedKey = selectedOptionKeys[currentItem.itemId];
  const activeOption = options.find((o) => o.key === currentSelectedKey);

  const answeredCount = activeItems.filter((it) => Boolean(choices[it.itemId])).length;
  const allAnswered = answeredCount === activeItems.length;

  const buildDecisionsPayload = (
    overrideMap?: Record<string, LocalChoice>,
  ): GoalConfirmDecision[] => {
    const src = overrideMap ?? choices;
    const out: GoalConfirmDecision[] = [];
    for (const item of card.items) {
      // Preserve already-applied decisions verbatim during partial-conflict retries!
      const alreadyApplied = card.intent?.appliedResults[item.itemId];
      if (alreadyApplied && !conflictMap.has(item.itemId)) {
        const prevDec = card.intent?.decisions.find((d) => d.itemId === item.itemId);
        if (prevDec) {
          out.push(prevDec);
          continue;
        }
      }
      const ch = src[item.itemId];
      if (!ch) continue;
      const cfl = conflictMap.get(item.itemId);
      const expectedContentHash = cfl?.liveGoal?.contentHash ?? item.expectedContentHash;
      const expectedStatus = cfl?.liveGoal?.status ?? item.expectedStatus;
      const expectedConfirmHash = expectedGoalConfirmHash(item, cfl);
      const title = ch.title.trim() || cfl?.liveGoal?.title || item.currentTitle;
      const note = ch.note.trim() ? ch.note.trim() : null;
      const horizon = ch.horizon ?? null;
      const period = ch.period.trim() ? ch.period.trim() : null;
      const decisionDigest = computeGoalConfirmDecisionDigest({
        itemId: item.itemId,
        projectKey: item.projectKey,
        goalId: item.goalId,
        action: ch.action,
        title,
        note,
        horizon,
        period,
      });
      out.push({
        itemId: item.itemId,
        projectKey: item.projectKey,
        projectLabel: item.projectLabel,
        ...(item.goalId ? { goalId: item.goalId } : {}),
        action: ch.action,
        title,
        note,
        horizon,
        period,
        expectedContentHash,
        ...(expectedStatus ? { expectedStatus } : {}),
        ...(expectedConfirmHash !== undefined ? { expectedConfirmHash } : {}),
        ...(ch.userNote.trim() ? { userNote: ch.userNote.trim() } : {}),
        decisionDigest,
      });
    }
    return out;
  };

  const persistDraftAsync = (nextChoices: Record<string, LocalChoice>) => {
    const decisionList = buildDecisionsPayload(nextChoices);
    const map: Record<string, GoalConfirmDecision> = {};
    for (const d of decisionList) map[d.itemId] = d;
    void saveGoalConfirmDraftOnHost(card.serverId, {
      cardId: card.cardId,
      openedAt: card.openedAt,
      expectedIntentVersion: card.intentVersion,
      decisions: map,
    }).catch(() => {});
  };

  const selectOption = (opt: OptionDescriptor) => {
    const prevChoice = choices[currentItem.itemId];
    const sourceTitle = conflict?.liveGoal?.title ?? liveGoal?.title ?? currentItem.currentTitle;
    const sourceNote = conflict?.liveGoal?.note ?? liveGoal?.note ?? currentItem.currentNote ?? "";
    const sourceHorizon = conflict?.liveGoal?.horizon ?? liveGoal?.horizon ?? currentItem.horizon ?? null;
    const sourcePeriod = conflict?.liveGoal?.period ?? liveGoal?.period ?? currentItem.period ?? "";
    const baseline = conflict?.confirmedBaseline ?? liveGoal?.confirmedBaseline;

    let baseTitle = sourceTitle;
    let baseNote = sourceNote;
    let baseHorizon: GoalHorizon | null = sourceHorizon;
    let basePeriod = sourcePeriod;

    if (opt.applyFromProposal) {
      baseTitle = currentItem.proposedTitle ?? currentItem.currentTitle;
      baseNote = currentItem.proposedNote ?? currentItem.currentNote ?? "";
      baseHorizon = currentItem.proposedHorizon ?? currentItem.horizon ?? null;
      basePeriod = currentItem.proposedPeriod ?? currentItem.period ?? "";
    } else if (opt.action === "restore" && baseline) {
      baseTitle = baseline.title;
      baseNote = baseline.note ?? "";
      baseHorizon = baseline.horizon ?? null;
      basePeriod = baseline.period ?? "";
    } else if (opt.action === "rollover") {
      basePeriod = rolloverPeriod;
    } else if (opt.opensEditor && prevChoice && prevChoice.action === opt.action) {
      baseTitle = prevChoice.title || sourceTitle;
      baseNote = prevChoice.note;
      baseHorizon = prevChoice.horizon;
      basePeriod = prevChoice.period;
    }

    const nextChoice: LocalChoice = {
      action: opt.action,
      title: baseTitle,
      note: baseNote,
      horizon: baseHorizon,
      period: basePeriod,
      userNote: prevChoice?.userNote ?? "",
    };
    const nextChoices = { ...choices, [currentItem.itemId]: nextChoice };
    setSelectedOptionKeys((prev) => ({ ...prev, [currentItem.itemId]: opt.key }));
    setChoices(nextChoices);
    setStatusNote(null);
    persistDraftAsync(nextChoices);

    // Quick double-tap on non-editor option advances to the next unanswered step (never submits prematurely).
    const tapKey = `${currentItem.itemId}:${opt.key}`;
    const now = Date.now();
    const isDoubleTap =
      !opt.opensEditor &&
      lastTapRef.current?.key === tapKey &&
      now - lastTapRef.current.at < 420;
    lastTapRef.current = { key: tapKey, at: now };
    if (isDoubleTap && stepIndex < activeItems.length - 1) {
      setStepIndex(stepIndex + 1);
    }
  };

  const updateCurrentField = (patch: Partial<LocalChoice>) => {
    const existing = choices[currentItem.itemId];
    if (!existing) return;
    const nextChoices = { ...choices, [currentItem.itemId]: { ...existing, ...patch } };
    setChoices(nextChoices);
    persistDraftAsync(nextChoices);
  };

  const handleSubmit = async () => {
    if (!allAnswered || busy) return;
    const decisions = buildDecisionsPayload();
    if (decisions.length !== card.items.length) {
      setStatusNote("请完成所有条目的逐条点选");
      return;
    }
    setBusy(true);
    setStatusNote(null);
    try {
      const res = await submitGoalConfirmCard(card, decisions);
      if (res.outcome === "settled") {
        toast.show("已直接写回看板并同步会话", { variant: "success" });
        onSettled?.();
      } else if (res.outcome === "queued-offline") {
        toast.show("主写入主机暂时离线，选择已保存，连上后自动写回", { variant: "info" });
      } else if (res.outcome === "partial-conflict") {
        toast.show(`其余 ${res.appliedCount} 项已写回，${res.conflictCount} 项有并发改动请重新确认`, {
          variant: "info",
        });
      } else if ("error" in res && res.error) {
        setStatusNote(res.error);
      }
    } finally {
      setBusy(false);
    }
  };

  const handleDismiss = async () => {
    setBusy(true);
    try {
      const res = await dismissGoalConfirmOnHost(card.serverId, {
        cardId: card.cardId,
        openedAt: card.openedAt,
        expectedIntentVersion: card.intentVersion,
      });
      if (!res.ok && res.error) setStatusNote(res.error);
    } finally {
      setBusy(false);
    }
  };

  const tone = horizonTone(currentItem.horizon ?? liveGoal?.horizon, theme);
  const badgeText = formatHorizonBadge(
    currentItem.horizon ?? liveGoal?.horizon,
    currentItem.period ?? liveGoal?.period,
    nowMs,
    overview.timeZone,
    compact,
  );
  const showUnchangedPill =
    !conflict &&
    !isExpired &&
    currentItem.operation === "review" &&
    liveGoal?.confirmationState === "confirmed" &&
    !currentItem.proposedTitle &&
    !currentItem.proposedNote;
  const appliedBeforeCount = Object.keys(card.intent?.appliedResults ?? {}).length;

  return (
    <View
      testID={`goal-confirm-card-${card.cardId}`}
      style={{
        borderRadius: 13,
        borderWidth: 1,
        borderColor: colors.border,
        backgroundColor: colors.surface1,
        overflow: "hidden",
      }}
    >
      {/* Card Header */}
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          paddingHorizontal: 14,
          paddingVertical: 10,
          borderBottomWidth: 1,
          borderColor: colors.border,
          gap: 8,
        }}
      >
        <Text style={{ color: colors.foreground, fontSize: type.sm, fontWeight: "600", flex: 1 }}>
          {card.reviewLabel} · 分周期目标确认
        </Text>
        <Text style={{ color: colors.foregroundMuted, fontSize: type.badge, fontVariant: ["tabular-nums"] }}>
          {isConflictMode
            ? `${appliedBeforeCount} / ${card.items.length} 已写回`
            : `${stepIndex + 1} / ${activeItems.length}`}
        </Text>
      </View>

      {/* Step Pills grouped by Project x Horizon */}
      <View
        style={{
          flexDirection: "row",
          flexWrap: "wrap",
          alignItems: "center",
          gap: 6,
          paddingHorizontal: 14,
          paddingTop: 10,
        }}
      >
        {activeItems.map((it, idx) => {
          const isCur = idx === stepIndex;
          const isDone = Boolean(choices[it.itemId]);
          const isWarn =
            conflictMap.has(it.itemId) ||
            overview.projects.find((p) => p.key === it.projectKey)?.goals.find((g) => g.id === it.goalId)
              ?.confirmationState === "drifted";
          const shortTag = formatHorizonBadge(
            it.horizon ?? it.proposedHorizon,
            it.period ?? it.proposedPeriod,
            nowMs,
            overview.timeZone,
            true,
          );
          return (
            <Pressable
              key={it.itemId}
              accessibilityRole="button"
              onPress={() => setStepIndex(idx)}
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: 4,
                paddingHorizontal: 8,
                paddingVertical: 3,
                borderRadius: 999,
                borderWidth: 1,
                borderColor: isCur
                  ? colors.foreground
                  : isDone
                    ? accentText
                    : isWarn
                      ? colors.statusWarning
                      : colors.border,
                backgroundColor: isDone
                  ? "rgba(95,211,141,0.10)"
                  : isWarn
                    ? "rgba(212,164,74,0.10)"
                    : colors.surface0,
              }}
            >
              <Text style={{ color: colors.foregroundMuted, fontSize: type.badge }}>
                {it.projectLabel}
              </Text>
              <Text
                style={{
                  color: isCur
                    ? colors.foreground
                    : isDone
                      ? accentText
                      : isWarn
                        ? colors.statusWarning
                        : colors.foregroundMuted,
                  fontSize: type.badge,
                  fontWeight: isCur || isDone ? "600" : "400",
                }}
              >
                {shortTag}
              </Text>
            </Pressable>
          );
        })}
      </View>

      {/* Current Item Body */}
      <View style={{ padding: 14, gap: 10 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <Text style={{ color: colors.foreground, fontSize: type.caption, fontWeight: "600" }}>
            {currentItem.projectLabel}
          </Text>
          <View
            style={{
              paddingHorizontal: 7,
              paddingVertical: 2,
              borderRadius: 5,
              borderWidth: 1,
              borderColor: tone.bd,
              backgroundColor: tone.bg,
            }}
          >
            <Text style={{ color: tone.fg, fontSize: type.badge, fontWeight: "600" }}>
              {badgeText}
            </Text>
          </View>
          {currentItem.operation === "add" ? (
            <Text style={{ color: accentText, fontSize: type.badge, fontWeight: "600" }}>新增目标</Text>
          ) : null}
          <View style={{ flex: 1 }} />
          {showUnchangedPill ? (
            <Text style={{ color: colors.foregroundMuted, fontSize: type.badge }}>
              ✓ 自 {liveGoal?.confirmedAt?.slice(5, 10) ?? "上次"} 确认后无改动
            </Text>
          ) : null}
        </View>

        {parentAnchorText ? (
          <View
            style={{
              paddingHorizontal: 10,
              paddingVertical: 6,
              borderRadius: 7,
              borderWidth: 1,
              borderColor: colors.border,
              backgroundColor: colors.surface0,
            }}
          >
            <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: type.badge }}>
              ↑ {parentAnchorText}
            </Text>
          </View>
        ) : null}

        {/* Conflict / Drift / Expiry Banners */}
        {conflict ? (
          <View
            style={{
              padding: 10,
              borderRadius: 9,
              borderWidth: 1,
              borderColor: colors.statusWarning,
              backgroundColor: "rgba(212,164,74,0.10)",
              gap: 6,
            }}
          >
            <Text style={{ color: colors.statusWarning, fontSize: type.caption, fontWeight: "500" }}>
              你确认的同时，这条刚被改过。核对最新版本后再定：
            </Text>
            {conflict.liveGoal ? (
              <View style={{ gap: 4 }}>
                <InlineDiffText
                  before={currentItem.currentTitle}
                  after={conflict.liveGoal.title}
                  theme={theme}
                  fontSize={type.sm}
                  lineHeight={type.lineHeight(type.sm, 1.55)}
                />
                {(conflict.liveGoal.horizon !== currentItem.horizon ||
                  conflict.liveGoal.period !== currentItem.period) ? (
                  <Text style={{ color: colors.foregroundMuted, fontSize: type.badge }}>
                    周期：{currentItem.period ?? "无"} → {conflict.liveGoal.period ?? "无"}
                  </Text>
                ) : null}
                {(conflict.liveGoal.note ?? "") !== (currentItem.currentNote ?? "") ? (
                  <NoteDiffBlock
                    before={currentItem.currentNote ?? "（无说明）"}
                    after={conflict.liveGoal.note ?? "（无说明）"}
                    theme={theme}
                    fontSize={type.caption}
                    lineHeight={type.lineHeight(type.caption, 1.5)}
                  />
                ) : null}
              </View>
            ) : (
              <Text style={{ color: colors.statusDanger, fontSize: type.caption }}>
                {conflict.error ?? "该目标已被移出总览"}
              </Text>
            )}
          </View>
        ) : liveGoal?.confirmationState === "drifted" ? (
          <View
            style={{
              padding: 10,
              borderRadius: 9,
              borderWidth: 1,
              borderColor: colors.statusWarning,
              backgroundColor: "rgba(212,164,74,0.10)",
              gap: 6,
            }}
          >
            <Text style={{ color: colors.statusWarning, fontSize: type.caption, fontWeight: "500" }}>
              这条目标被改过，还没经你确认
              {liveGoal.confirmedSource ? `（相对「${liveGoal.confirmedSource}」版本）` : ""}：
            </Text>
            {liveGoal.confirmedBaseline ? (
              <View style={{ gap: 4 }}>
                <InlineDiffText
                  before={liveGoal.confirmedBaseline.title}
                  after={liveGoal.title}
                  theme={theme}
                  fontSize={type.sm}
                  lineHeight={type.lineHeight(type.sm, 1.55)}
                />
                {(liveGoal.confirmedBaseline.horizon !== liveGoal.horizon ||
                  liveGoal.confirmedBaseline.period !== liveGoal.period) ? (
                  <Text style={{ color: colors.foregroundMuted, fontSize: type.badge }}>
                    周期：{liveGoal.confirmedBaseline.period ?? "无"} → {liveGoal.period ?? "无"}
                  </Text>
                ) : null}
                {(liveGoal.confirmedBaseline.note ?? "") !== (liveGoal.note ?? "") ? (
                  <NoteDiffBlock
                    before={liveGoal.confirmedBaseline.note ?? "（无说明）"}
                    after={liveGoal.note ?? "（无说明）"}
                    theme={theme}
                    fontSize={type.caption}
                    lineHeight={type.lineHeight(type.caption, 1.5)}
                  />
                ) : null}
              </View>
            ) : (
              <Text style={{ color: colors.foreground, fontSize: type.sm }}>{liveGoal.title}</Text>
            )}
          </View>
        ) : isExpired ? (
          <View
            style={{
              padding: 9,
              borderRadius: 9,
              borderWidth: 1,
              borderColor: colors.statusWarning,
              backgroundColor: "rgba(212,164,74,0.10)",
            }}
          >
            <Text style={{ color: colors.statusWarning, fontSize: type.caption }}>
              这条目标已跨过 {currentItem.period ?? "原周期"} 到期，请决定顺延、达成或移出。
            </Text>
          </View>
        ) : null}

        {/* Title & Current Note */}
        <View style={{ gap: 4 }}>
          <Text
            style={{
              color: colors.foreground,
              fontSize: type.content,
              fontWeight: "600",
              lineHeight: type.lineHeight(type.content, 1.48),
            }}
          >
            {conflict?.liveGoal?.title ?? liveGoal?.title ?? currentItem.currentTitle}
          </Text>
          {(conflict?.liveGoal?.note ?? liveGoal?.note ?? currentItem.currentNote) ? (
            <Text
              style={{
                color: colors.foregroundMuted,
                fontSize: type.caption,
                lineHeight: type.lineHeight(type.caption, 1.5),
              }}
            >
              {conflict?.liveGoal?.note ?? liveGoal?.note ?? currentItem.currentNote}
            </Text>
          ) : null}
        </View>

        {/* Proposed Rewrite Diff (displays ALL changed fields: title, period/horizon, and note!) */}
        {!conflict &&
        ((currentItem.proposedTitle && currentItem.proposedTitle !== currentItem.currentTitle) ||
          (currentItem.proposedNote !== undefined &&
            currentItem.proposedNote !== (currentItem.currentNote ?? "")) ||
          (currentItem.proposedHorizon && currentItem.proposedHorizon !== currentItem.horizon) ||
          (currentItem.proposedPeriod && currentItem.proposedPeriod !== currentItem.period)) ? (
          <View
            style={{
              padding: 11,
              borderRadius: 9,
              borderWidth: 1,
              borderColor: colors.border,
              backgroundColor: colors.surface0,
              gap: 5,
            }}
          >
            <Text style={{ color: colors.foregroundMuted, fontSize: type.badge }}>建议改写</Text>
            {currentItem.proposedTitle && currentItem.proposedTitle !== currentItem.currentTitle ? (
              <InlineDiffText
                before={currentItem.currentTitle}
                after={currentItem.proposedTitle}
                theme={theme}
                fontSize={type.sm}
                lineHeight={type.lineHeight(type.sm, 1.6)}
              />
            ) : null}
            {(currentItem.proposedHorizon && currentItem.proposedHorizon !== currentItem.horizon) ||
            (currentItem.proposedPeriod && currentItem.proposedPeriod !== currentItem.period) ? (
              <Text style={{ color: colors.foregroundMuted, fontSize: type.badge }}>
                周期：{currentItem.period ?? (currentItem.horizon ? GOAL_HORIZON_LABELS[currentItem.horizon] : "无")}
                {" → "}
                {currentItem.proposedPeriod ??
                  (currentItem.proposedHorizon
                    ? GOAL_HORIZON_LABELS[currentItem.proposedHorizon]
                    : currentItem.period ?? "无")}
              </Text>
            ) : null}
            {currentItem.proposedNote !== undefined &&
            currentItem.proposedNote !== (currentItem.currentNote ?? "") ? (
              <NoteDiffBlock
                before={currentItem.currentNote ?? "（无说明）"}
                after={currentItem.proposedNote || "（清除说明）"}
                theme={theme}
                fontSize={type.caption}
                lineHeight={type.lineHeight(type.caption, 1.5)}
              />
            ) : null}
          </View>
        ) : null}

        {currentItem.rationale ? (
          <Text style={{ color: colors.foregroundMuted, fontSize: type.caption, lineHeight: type.lineHeight(type.caption, 1.5) }}>
            为什么：{currentItem.rationale}
          </Text>
        ) : null}

        {/* Options (NO preselection, NO keep-all!) */}
        <View style={{ gap: 6 }}>
          {options.map((opt) => {
            const isSel = currentSelectedKey === opt.key;
            return (
              <Pressable
                key={opt.key}
                accessibilityRole="button"
                accessibilityState={{ selected: isSel }}
                testID={`goal-confirm-opt-${currentItem.itemId}-${opt.key}`}
                onPress={() => selectOption(opt)}
                style={[
                  doublePressStyle,
                  {
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 10,
                    paddingHorizontal: 11,
                    paddingVertical: 9,
                    borderRadius: 9,
                    borderWidth: 1,
                    borderColor: isSel ? accentText : colors.border,
                    backgroundColor: isSel ? "rgba(95,211,141,0.08)" : colors.surface0,
                  },
                ]}
              >
                <View
                  style={{
                    width: 20,
                    height: 20,
                    borderRadius: 6,
                    backgroundColor: isSel ? colors.accent : colors.surface2,
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                >
                  <Text
                    style={{
                      color: isSel ? colors.accentForeground : colors.foregroundMuted,
                      fontSize: type.badge,
                      fontWeight: "600",
                    }}
                  >
                    {opt.letter}
                  </Text>
                </View>
                <Text style={{ color: colors.foreground, fontSize: type.sm, flex: 1 }}>{opt.label}</Text>
                {opt.recommended ? (
                  <Text style={{ color: accentText, fontSize: type.badge, fontWeight: "500" }}>推荐</Text>
                ) : null}
              </Pressable>
            );
          })}
        </View>

        {/* Inline Editor when user picks "我来改" / "修改后新增" */}
        {activeOption?.opensEditor && currentChoice ? (
          <View
            style={{
              padding: 10,
              borderRadius: 9,
              borderWidth: 1,
              borderColor: accentText,
              backgroundColor: colors.surface0,
              gap: 8,
            }}
          >
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
              <Text style={{ color: colors.foregroundMuted, fontSize: type.badge }}>周期：</Text>
              {HORIZON_OPTIONS.map((h) => {
                const picked = currentChoice.horizon === h;
                return (
                  <Pressable
                    key={h}
                    accessibilityRole="button"
                    onPress={() =>
                      updateCurrentField({
                        horizon: h,
                        period: getCurrentPeriodForHorizon(h, nowMs, overview.timeZone),
                      })
                    }
                    style={{
                      paddingHorizontal: 8,
                      paddingVertical: 3,
                      borderRadius: 6,
                      borderWidth: 1,
                      borderColor: picked ? accentText : colors.border,
                      backgroundColor: picked ? "rgba(95,211,141,0.12)" : colors.surface1,
                    }}
                  >
                    <Text
                      style={{
                        color: picked ? accentText : colors.foregroundMuted,
                        fontSize: type.badge,
                        fontWeight: picked ? "600" : "400",
                      }}
                    >
                      {GOAL_HORIZON_LABELS[h]}
                    </Text>
                  </Pressable>
                );
              })}
              <TextInput
                value={currentChoice.period}
                onChangeText={(period) => updateCurrentField({ period })}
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
              value={currentChoice.title}
              onChangeText={(title) => updateCurrentField({ title })}
              placeholder="目标标题"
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
              value={currentChoice.note}
              onChangeText={(note) => updateCurrentField({ note })}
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
          </View>
        ) : null}

        {currentChoice ? (
          <TextInput
            value={currentChoice.userNote}
            onChangeText={(userNote) => updateCurrentField({ userNote })}
            placeholder="补充备注（可选，会随回执发给会话）"
            placeholderTextColor={colors.foregroundMuted}
            style={{
              color: colors.foreground,
              backgroundColor: colors.surface0,
              borderWidth: 1,
              borderColor: colors.border,
              borderRadius: 8,
              paddingHorizontal: 10,
              paddingVertical: 6,
              fontSize: type.caption,
            }}
          />
        ) : null}

        {statusNote ? (
          <Text style={{ color: colors.statusWarning, fontSize: type.caption }}>{statusNote}</Text>
        ) : null}
      </View>

      {/* Footer Navigation & Submit */}
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          paddingHorizontal: 14,
          paddingVertical: 10,
          borderTopWidth: 1,
          borderColor: colors.border,
          gap: 10,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
          {stepIndex > 0 ? (
            <Pressable accessibilityRole="button" onPress={() => setStepIndex(stepIndex - 1)}>
              <Text style={{ color: colors.foregroundMuted, fontSize: type.sm }}>上一题</Text>
            </Pressable>
          ) : !isConflictMode ? (
            <Pressable accessibilityRole="button" disabled={busy} onPress={() => void handleDismiss()}>
              <Text style={{ color: colors.foregroundMuted, fontSize: type.caption }}>忽略</Text>
            </Pressable>
          ) : null}
        </View>

        {stepIndex < activeItems.length - 1 ? (
          <Pressable
            accessibilityRole="button"
            disabled={!currentChoice}
            onPress={() => setStepIndex(stepIndex + 1)}
            style={{
              paddingHorizontal: 14,
              paddingVertical: 6,
              borderRadius: 8,
              backgroundColor: colors.accent,
              opacity: currentChoice ? 1 : 0.45,
            }}
          >
            <Text style={{ color: colors.accentForeground, fontSize: type.sm, fontWeight: "600" }}>
              下一题
            </Text>
          </Pressable>
        ) : (
          <Pressable
            accessibilityRole="button"
            testID={`goal-confirm-submit-${card.cardId}`}
            disabled={!allAnswered || busy}
            onPress={() => void handleSubmit()}
            style={{
              paddingHorizontal: 14,
              paddingVertical: 6,
              borderRadius: 8,
              backgroundColor: colors.accent,
              opacity: allAnswered && !busy ? 1 : 0.45,
            }}
          >
            <Text style={{ color: colors.accentForeground, fontSize: type.sm, fontWeight: "600" }}>
              {busy
                ? "写回中…"
                : isConflictMode
                  ? "写回冲突项"
                  : allAnswered
                    ? "写回看板并发送"
                    : `已选 ${answeredCount}/${activeItems.length}`}
            </Text>
          </Pressable>
        )}
      </View>
    </View>
  );
}

/** Ensures the persistent connection-layer auto-flush monitor is active. */
export function useGoalConfirmAutoFlush() {
  useEffect(() => {
    ensureGoalConfirmAutoFlushMonitor();
  }, []);
}

export function ChatFooterGoalConfirmCard({
  agentId,
  theme,
  host,
  layout,
}: PluginChatFooterItemProps) {
  useGoalConfirmAutoFlush();
  const { pending, recentSettled } = useAgentGoalConfirmCards(host.id, agentId);
  const active = pending[0] ?? recentSettled[0] ?? null;
  if (!active) return null;
  return (
    <View style={{ paddingHorizontal: layout.compact ? 10 : 16, paddingBottom: 8 }}>
      <GoalConfirmCardPanel
        key={`${active.serverId}:${active.cardId}:${active.openedAt}`}
        card={active}
        theme={theme}
        compact={layout.compact}
      />
    </View>
  );
}
