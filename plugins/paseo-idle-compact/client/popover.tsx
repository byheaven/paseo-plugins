import { useEffect, useMemo, useState, type ReactNode } from "react";
import {
  Pressable,
  StyleSheet,
  Text,
  View,
  type PressableProps,
  type StyleProp,
  type ViewStyle,
} from "react-native";
import { useMutation, useQuery } from "@tanstack/react-query";
import {
  useAgent,
  useRpc,
  type PluginComposerPillPopoverProps,
} from "@getpaseo/plugin/client";
import { Icon, ProviderIcon, ScrollView } from "@getpaseo/plugin/client/ui";
import {
  idleCompactCancelRpc,
  idleCompactNowRpc,
  idleCompactSetSessionAutoRpc,
  idleCompactStatusRpc,
  normalizeEngine,
  type IdleCompactConfig,
  type TrackedSession,
} from "../shared/config";
import {
  engineDisplayName,
  formatTokensShort,
  idleMinutesFor,
} from "./format";
import { popoverStatusQueryKey } from "./dashboard-query";
import type { SnapshotStore } from "./snapshot-store";
import { typeScale } from "./theme";

export interface PopoverNavCallbacks {
  openSettings(): void;
  store?: SnapshotStore;
}

type Theme = PluginComposerPillPopoverProps["theme"];
type ThemeColors = Theme["colors"];
type Styles = ReturnType<typeof makeStyles>;
type Tone = "good" | "warn" | "danger" | "muted" | "accent";
type Percent = `${number}%`;

const SESSION_KIND_LABEL: Record<TrackedSession["sessionKind"], string> = {
  bot: "Bot 对话",
  task: "任务",
  scheduled: "计划任务",
};

const GOOD_PERCENT = 80;
const FAIR_PERCENT = 50;
const TTL_WARN_MS = 10 * 60_000;
const CLOCK_TICK_MS = 5_000;

function pct(value: number): Percent {
  return `${Math.min(100, Math.max(0, value))}%`;
}

function toneColor(colors: ThemeColors, tone: Tone): string {
  switch (tone) {
    case "good":
      return colors.statusSuccess;
    case "warn":
      return colors.statusWarning;
    case "danger":
      return colors.statusDanger;
    case "accent":
      return colors.accent;
    case "muted":
      return colors.foregroundMuted;
  }
}

function hitTone(percent: number | null): Tone {
  if (percent === null) return "muted";
  if (percent >= GOOD_PERCENT) return "good";
  if (percent >= FAIR_PERCENT) return "warn";
  return "danger";
}

interface StatusView {
  label: string;
  tone: Tone;
  icon?: string;
}

interface ClockView {
  value: string;
  unit: string;
  caption: string;
  fraction: number | null;
  tone: Tone;
}

function splitDuration(ms: number): { value: string; unit: string } {
  const totalSec = Math.max(0, Math.round(ms / 1000));
  if (totalSec < 60) return { value: String(totalSec), unit: "秒" };
  const totalMin = Math.round(totalSec / 60);
  if (totalMin < 60) return { value: String(totalMin), unit: "分钟" };
  const hours = Math.floor(totalMin / 60);
  const mins = totalMin % 60;
  if (hours < 24) return { value: String(hours), unit: mins > 0 ? `小时 ${mins} 分` : "小时" };
  return { value: String(Math.floor(hours / 24)), unit: "天" };
}

function describeStatus(
  entry: TrackedSession,
  isRunning: boolean,
  idleMinutes: number | null,
  nowMs: number,
): StatusView {
  if (entry.state === "failed") return { label: "压缩失败", tone: "danger" };
  if (isRunning) return { label: "运行中", tone: "muted", icon: "Activity" };
  if (entry.state === "scheduled" && entry.dueAtMs !== null) {
    return { label: "倒计时中", tone: "accent", icon: "Timer" };
  }
  if (entry.state === "compacted") return { label: "已压缩", tone: "good" };
  if (entry.state === "dry_run") return { label: "演练命中", tone: "warn" };

  const cache = entry.cacheStatus;
  if (cache?.kind === "ttl" && cache.expiresAtMs !== null) {
    const remaining = cache.expiresAtMs - nowMs;
    if (remaining <= 0) return { label: "缓存已过期", tone: "muted" };
    if (remaining <= TTL_WARN_MS) return { label: "缓存将过期", tone: "warn" };
    return { label: "缓存热", tone: "good" };
  }
  const hit = cache?.hitPercent ?? null;
  const lastCall = cache?.lastCallAtMs ?? null;
  if (hit === null && lastCall === null) {
    return entry.turnId === null && entry.usedTokens === 0
      ? { label: "待首轮", tone: "muted" }
      : { label: "监测中", tone: "muted" };
  }
  const windowMin = idleMinutes !== null && idleMinutes > 0 ? idleMinutes : 30;
  const idleMin = lastCall !== null ? (nowMs - lastCall) / 60_000 : 0;
  if (idleMin >= windowMin) return { label: "可能已冷", tone: "muted" };
  if (hit !== null && hit >= GOOD_PERCENT && idleMin < windowMin * 0.65) {
    return { label: "缓存热", tone: "good" };
  }
  return { label: "缓存温", tone: "warn" };
}

function describeClock(
  entry: TrackedSession,
  isRunning: boolean,
  idleMinutes: number | null,
  nowMs: number,
): ClockView | null {
  if (isRunning) {
    return { value: "暂停", unit: "", caption: "本轮结束后重新计时", fraction: null, tone: "muted" };
  }
  if (entry.state === "scheduled" && entry.dueAtMs !== null) {
    const span = entry.dueAtMs - entry.completedAtMs;
    const remaining = entry.dueAtMs - nowMs;
    return {
      ...splitDuration(remaining),
      caption: "后自动压缩",
      fraction: span > 0 ? (remaining / span) * 100 : 0,
      tone: "muted",
    };
  }
  const cache = entry.cacheStatus;
  if (cache?.kind === "ttl" && cache.expiresAtMs !== null && cache.ttlMinutes !== null) {
    const remaining = cache.expiresAtMs - nowMs;
    if (remaining > 0) {
      return {
        ...splitDuration(remaining),
        caption: `缓存剩余 · 共 ${cache.ttlMinutes} 分钟`,
        fraction: (remaining / (cache.ttlMinutes * 60_000)) * 100,
        tone: remaining <= TTL_WARN_MS ? "warn" : "muted",
      };
    }
  }
  const lastCall = cache?.lastCallAtMs ?? (entry.usedTokens > 0 ? entry.completedAtMs : null);
  if (lastCall === null) return null;
  return {
    ...splitDuration(nowMs - lastCall),
    caption: cache?.kind === "ttl" ? "已闲置 · 缓存已过期" : "已闲置",
    fraction: null,
    tone: "muted",
  };
}

function describeRule(
  entry: TrackedSession,
  config: IdleCompactConfig,
  idleMinutes: number | null,
): string {
  if (idleMinutes === null) return "当前引擎仅只读观测缓存，不触发压缩";
  if (idleMinutes <= 0) {
    return `${engineDisplayName(entry.provider)} 设为仅观测，不自动压缩`;
  }
  const threshold = formatTokensShort(config.tokenThreshold);
  if (entry.autoEnabled) {
    const dry = config.dryRun ? "（演练）" : "";
    if (entry.usedTokens < config.tokenThreshold) {
      return `上下文未到 ${threshold}，暂不压缩；超过后闲置 ${idleMinutes} 分钟自动压缩${dry}`;
    }
    return `已超过 ${threshold}，闲置 ${idleMinutes} 分钟后自动压缩${dry}`;
  }
  if (entry.autoOverride === "off") return "本会话已关闭，可随时手动压缩";
  return `只有 Bot 对话默认自动压缩；为这个${SESSION_KIND_LABEL[entry.sessionKind]}打开后，超过 ${threshold} 并闲置 ${idleMinutes} 分钟会自动压缩`;
}

type TapProps = Omit<PressableProps, "style"> & {
  style?: StyleProp<ViewStyle>;
  activeStyle?: StyleProp<ViewStyle>;
};

function Tap({ style, activeStyle, onHoverIn, onHoverOut, children, ...rest }: TapProps) {
  const [hovered, setHovered] = useState(false);
  return (
    <Pressable
      {...rest}
      onHoverIn={(event) => {
        setHovered(true);
        onHoverIn?.(event);
      }}
      onHoverOut={(event) => {
        setHovered(false);
        onHoverOut?.(event);
      }}
      style={({ pressed }) => [style, (hovered || pressed) && !rest.disabled && activeStyle]}
    >
      {children}
    </Pressable>
  );
}

function ThemedSwitch({
  s,
  value,
  disabled,
  onValueChange,
  accessibilityLabel,
}: {
  s: Styles;
  value: boolean;
  disabled: boolean;
  onValueChange(next: boolean): void;
  accessibilityLabel: string;
}) {
  return (
    <Pressable
      accessibilityRole="switch"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ checked: value, disabled }}
      disabled={disabled}
      hitSlop={8}
      onPress={() => onValueChange(!value)}
      style={[s.switchTrack, value ? s.switchTrackOn : s.switchTrackOff, disabled && s.switchDisabled]}
    >
      <View style={[s.switchThumb, value ? s.switchThumbOn : s.switchThumbOff]} />
    </Pressable>
  );
}

function useNow(intervalMs: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs]);
  return now;
}

function Meter({
  s,
  fraction,
  color,
  markerPercent,
}: {
  s: Styles;
  fraction: number | null;
  color: string;
  markerPercent?: number;
}) {
  return (
    <View style={[s.meterTrack, fraction === null && markerPercent === undefined && s.meterHidden]}>
      {fraction !== null ? (
        <View style={[s.meterFill, { width: pct(fraction), backgroundColor: color }]} />
      ) : null}
      {markerPercent !== undefined ? (
        <View style={[s.meterMarker, { left: pct(markerPercent) }]} />
      ) : null}
    </View>
  );
}

function Stat({
  s,
  value,
  unit,
  caption,
  children,
}: {
  s: Styles;
  value: string;
  unit?: string;
  caption: string;
  children: ReactNode;
}) {
  return (
    <View style={s.stat}>
      <View style={s.statValueLine}>
        <Text numberOfLines={1} style={s.statValue}>
          {value}
        </Text>
        {unit ? <Text style={s.statUnit}>{unit}</Text> : null}
      </View>
      <Text numberOfLines={1} style={s.statCaption}>
        {caption}
      </Text>
      {children}
    </View>
  );
}

export function createAgentCompactPopover(nav: PopoverNavCallbacks) {
  return function AgentCompactPopover(props: PluginComposerPillPopoverProps) {
    const { theme, close, agentId, openScreen, layout, host } = props;
    const colors = theme.colors;
    const [feedback, setFeedback] = useState<{ text: string; tone: Tone } | null>(null);
    const liveStatus = useAgent(agentId, (agent) => agent.status);
    const clientNow = useNow(CLOCK_TICK_MS);

    const fetchStatus = useRpc(idleCompactStatusRpc);
    const compactNow = useRpc(idleCompactNowRpc);
    const cancelCountdown = useRpc(idleCompactCancelRpc);
    const setSessionAuto = useRpc(idleCompactSetSessionAutoRpc);

    const statusQuery = useQuery({
      queryKey: popoverStatusQueryKey(host.id, agentId),
      queryFn: async () => {
        const snap = await fetchStatus({ agentId });
        nav.store?.applySnapshot(snap);
        return snap;
      },
      initialData: () => nav.store?.getSnapshot() ?? undefined,
      initialDataUpdatedAt: 0,
      refetchInterval: 15_000,
    });

    const onError = (error: unknown) =>
      setFeedback({
        text: error instanceof Error && error.message ? error.message : "操作失败，请重试",
        tone: "danger",
      });

    const compactMutation = useMutation({
      mutationFn: async () => compactNow({ agentId }),
      onSuccess: (res) => {
        setFeedback({ text: res.message, tone: res.ok ? "good" : "danger" });
        void statusQuery.refetch();
      },
      onError,
    });

    const cancelMutation = useMutation({
      mutationFn: async () => cancelCountdown({ agentId }),
      onSuccess: () => {
        setFeedback({ text: "已跳过这次自动压缩，下轮结束后重新计时", tone: "muted" });
        void statusQuery.refetch();
      },
      onError,
    });

    const toggleAutoMutation = useMutation({
      mutationFn: async (enabled: boolean) => setSessionAuto({ agentId, enabled }),
      onSuccess: (res) => {
        setFeedback({ text: res.message, tone: res.ok ? "muted" : "danger" });
        void statusQuery.refetch();
      },
      onError,
    });

    const s = useMemo(() => makeStyles(theme, layout.compact), [theme, layout.compact]);

    const data = statusQuery.data;
    const entry = data?.tracked.find((item) => item.agentId === agentId);
    const config = data?.config;
    const skew = data && statusQuery.dataUpdatedAt > 0 ? data.nowMs - statusQuery.dataUpdatedAt : 0;
    const nowMs = clientNow + skew;
    const isRunning = liveStatus !== null ? liveStatus === "running" : (entry?.isRunning ?? false);
    const idleMinutes = entry && config ? idleMinutesFor(entry.provider, config) : null;

    const status = entry ? describeStatus(entry, isRunning, idleMinutes, nowMs) : null;
    const clock = entry ? describeClock(entry, isRunning, idleMinutes, nowMs) : null;
    const hit = entry?.cacheStatus?.hitPercent ?? null;
    const threshold = config?.tokenThreshold ?? 0;
    const used = entry?.usedTokens ?? 0;
    const scaleMax = Math.max(threshold * 1.25, used, 1);
    const contextOver = threshold > 0 && used >= threshold;
    const isSupportedEngine = entry ? normalizeEngine(entry.provider) !== null : true;
    const switchDisabled =
      toggleAutoMutation.isPending || !entry || idleMinutes === null || idleMinutes <= 0;
    const canCancel = entry?.state === "scheduled" && !isRunning;
    const compactDisabled = compactMutation.isPending || !isSupportedEngine;
    const compactIsPrimary =
      isSupportedEngine && !isRunning && (contextOver || entry?.state === "scheduled");
    const hasProviderIcon = typeof ProviderIcon === "function" || typeof ProviderIcon === "object";

    return (
      <View style={s.shell}>
        <ScrollView style={s.scroll} contentContainerStyle={s.container}>
          {!entry || !config ? (
            <View style={s.emptyBlock}>
              <Icon name="Gauge" size={18} color={colors.foregroundMuted} />
              <Text style={s.emptyText}>
                {statusQuery.isLoading ? "读取中…" : "这个会话还没有缓存记录"}
              </Text>
              <Text style={s.emptyHint}>完成一轮对话后会显示缓存命中与闲置时长</Text>
            </View>
          ) : (
            <>
              <View style={s.head}>
                <View style={s.identity}>
                  {hasProviderIcon ? (
                    <ProviderIcon provider={entry.provider} size={15} color={colors.foreground} />
                  ) : null}
                  <Text numberOfLines={1} style={s.engine}>
                    {engineDisplayName(entry.provider)}
                  </Text>
                  {entry.model ? (
                    <Text numberOfLines={1} style={s.model}>
                      {entry.model}
                    </Text>
                  ) : null}
                </View>
                {status ? (
                  <View style={s.chip}>
                    {status.icon ? (
                      <Icon name={status.icon} size={12} color={toneColor(colors, status.tone)} />
                    ) : (
                      <View style={[s.chipDot, { backgroundColor: toneColor(colors, status.tone) }]} />
                    )}
                    <Text numberOfLines={1} style={s.chipText}>
                      {status.label}
                    </Text>
                  </View>
                ) : null}
              </View>

              <View style={s.stats}>
                <Stat
                  s={s}
                  value={hit !== null ? String(hit) : "—"}
                  unit={hit !== null ? "%" : undefined}
                  caption="上轮首次调用命中"
                >
                  <Meter
                    s={s}
                    fraction={hit}
                    color={toneColor(colors, hitTone(hit))}
                    markerPercent={GOOD_PERCENT}
                  />
                </Stat>
                <View style={s.statDivider} />
                <Stat
                  s={s}
                  value={clock?.value ?? "—"}
                  unit={clock?.unit || undefined}
                  caption={clock?.caption ?? "暂无闲置记录"}
                >
                  <Meter
                    s={s}
                    fraction={clock?.fraction ?? null}
                    color={toneColor(colors, clock?.tone ?? "muted")}
                  />
                </Stat>
              </View>

              <View style={s.contextBlock}>
                <View style={s.contextHead}>
                  <Text style={s.label}>上下文</Text>
                  <Text style={s.contextValue}>
                    <Text style={[s.contextStrong, contextOver && { color: colors.statusWarning }]}>
                      {formatTokensShort(used)}
                    </Text>
                    {"  /  "}
                    {formatTokensShort(threshold)} 阈值
                  </Text>
                </View>
                <Meter
                  s={s}
                  fraction={(used / scaleMax) * 100}
                  color={contextOver ? colors.statusWarning : colors.foregroundMuted}
                  markerPercent={threshold > 0 ? (threshold / scaleMax) * 100 : undefined}
                />
              </View>

              <View style={s.autoCard}>
                <View style={s.autoText}>
                  <Text style={s.autoTitle}>自动压缩</Text>
                  <Text style={s.autoRule}>{describeRule(entry, config, idleMinutes)}</Text>
                </View>
                <ThemedSwitch
                  s={s}
                  accessibilityLabel="自动压缩"
                  disabled={switchDisabled}
                  value={entry.autoEnabled && idleMinutes !== null && idleMinutes > 0}
                  onValueChange={(next) => toggleAutoMutation.mutate(next)}
                />
              </View>
            </>
          )}

          {feedback ? (
            <Text
              style={[
                s.feedback,
                feedback.tone === "danger" && { color: colors.statusDanger },
              ]}
            >
              {feedback.text}
            </Text>
          ) : null}
        </ScrollView>

        <View style={s.footer}>
          <View style={s.actionGroup}>
            <Tap
              accessibilityRole="button"
              disabled={compactDisabled}
              onPress={() => compactMutation.mutate()}
              style={[
                compactIsPrimary ? s.primaryButton : s.secondaryButton,
                s.compactButton,
                compactDisabled && s.buttonDisabled,
              ]}
              activeStyle={compactIsPrimary ? s.primaryButtonActive : s.secondaryButtonActive}
            >
              <Icon
                name="Minimize2"
                size={13}
                color={compactIsPrimary ? colors.accentForeground : colors.foreground}
              />
              <Text style={compactIsPrimary ? s.primaryButtonText : s.secondaryButtonText}>
                {compactMutation.isPending ? "排队中…" : "立即压缩"}
              </Text>
            </Tap>
            {canCancel ? (
              <Tap
                accessibilityRole="button"
                disabled={cancelMutation.isPending}
                onPress={() => cancelMutation.mutate()}
                style={s.secondaryButton}
                activeStyle={s.secondaryButtonActive}
              >
                <Text style={s.secondaryButtonText}>跳过这次</Text>
              </Tap>
            ) : null}
          </View>
          <View style={s.actionGroup}>
            <Tap
              accessibilityRole="button"
              accessibilityLabel="打开缓存与压缩看板"
              onPress={() => {
                close();
                openScreen({ screenId: "overview" });
              }}
              style={s.iconButton}
              activeStyle={s.iconButtonActive}
            >
              <Icon name="BarChart3" size={15} color={colors.foregroundMuted} />
            </Tap>
            <Tap
              accessibilityRole="button"
              accessibilityLabel="闲置压缩设置"
              onPress={() => {
                close();
                nav.openSettings();
              }}
              style={s.iconButton}
              activeStyle={s.iconButtonActive}
            >
              <Icon name="Settings" size={15} color={colors.foregroundMuted} />
            </Tap>
          </View>
        </View>
      </View>
    );
  };
}

function makeStyles(theme: Theme, compact: boolean) {
  const colors = theme.colors;
  const type = typeScale(theme, compact);
  const tabular: ("tabular-nums")[] = ["tabular-nums"];
  return StyleSheet.create({
    shell: {
      flex: 1,
      minHeight: 0,
      width: compact ? "100%" : undefined,
      minWidth: compact ? undefined : 300,
      maxWidth: compact ? "100%" : 340,
      backgroundColor: colors.surface0,
    },
    scroll: {
      flex: 1,
      minHeight: 0,
    },
    container: {
      paddingHorizontal: 16,
      paddingTop: 14,
      paddingBottom: 6,
      gap: 14,
    },
    head: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "space-between",
      gap: 10,
    },
    identity: {
      flexDirection: "row",
      alignItems: "center",
      gap: 7,
      flexShrink: 1,
      minWidth: 0,
    },
    engine: {
      color: colors.foreground,
      fontSize: type.sm,
      fontWeight: "600",
    },
    model: {
      color: colors.foregroundMuted,
      fontSize: type.caption,
      flexShrink: 1,
    },
    chip: {
      flexDirection: "row",
      alignItems: "center",
      gap: 6,
      paddingHorizontal: 9,
      paddingVertical: 3,
      borderRadius: 999,
      backgroundColor: colors.surface1,
      borderWidth: 1,
      borderColor: colors.border,
      flexShrink: 0,
    },
    chipDot: {
      width: 7,
      height: 7,
      borderRadius: 4,
    },
    chipText: {
      color: colors.foreground,
      fontSize: type.badge,
      fontWeight: "600",
      fontVariant: tabular,
    },
    stats: {
      flexDirection: "row",
      alignItems: "stretch",
      backgroundColor: colors.surface1,
      borderRadius: 12,
      borderWidth: 1,
      borderColor: colors.border,
      paddingHorizontal: 14,
      paddingVertical: 12,
      gap: 14,
    },
    statDivider: {
      width: 1,
      backgroundColor: colors.border,
    },
    stat: {
      flex: 1,
      minWidth: 0,
      gap: 3,
    },
    statValueLine: {
      flexDirection: "row",
      alignItems: "flex-end",
      gap: 1,
    },
    statValue: {
      color: colors.foreground,
      fontSize: type.title3xl,
      lineHeight: type.lineHeight(type.title3xl, 1.15),
      fontWeight: "600",
      letterSpacing: -0.8,
      fontVariant: tabular,
    },
    statUnit: {
      color: colors.foregroundMuted,
      fontSize: type.base,
      lineHeight: type.lineHeight(type.base, 1.65),
      fontWeight: "500",
    },
    statCaption: {
      color: colors.foregroundMuted,
      fontSize: type.badge,
      marginBottom: 5,
    },
    meterTrack: {
      width: "100%",
      height: 6,
      borderRadius: 3,
      backgroundColor: colors.surface2,
    },
    meterHidden: {
      opacity: 0,
    },
    meterFill: {
      height: 6,
      borderRadius: 3,
    },
    meterMarker: {
      position: "absolute",
      top: -3,
      width: 2,
      height: 12,
      marginLeft: -1,
      borderRadius: 1,
      backgroundColor: colors.foreground,
      opacity: 0.55,
    },
    contextBlock: {
      gap: 7,
    },
    contextHead: {
      flexDirection: "row",
      alignItems: "baseline",
      justifyContent: "space-between",
      gap: 8,
    },
    label: {
      color: colors.foregroundMuted,
      fontSize: type.caption,
      fontWeight: "500",
    },
    contextValue: {
      color: colors.foregroundMuted,
      fontSize: type.caption,
      fontVariant: tabular,
    },
    contextStrong: {
      color: colors.foreground,
      fontWeight: "600",
    },
    autoCard: {
      flexDirection: "row",
      alignItems: "center",
      gap: 12,
      paddingTop: 12,
      borderTopWidth: 1,
      borderTopColor: colors.border,
    },
    autoText: {
      flex: 1,
      minWidth: 0,
      gap: 2,
    },
    autoTitle: {
      color: colors.foreground,
      fontSize: type.sm,
      fontWeight: "600",
    },
    autoRule: {
      color: colors.foregroundMuted,
      fontSize: type.caption,
      lineHeight: type.lineHeight(type.caption),
    },
    feedback: {
      color: colors.foregroundMuted,
      fontSize: type.caption,
      lineHeight: type.lineHeight(type.caption),
    },
    emptyBlock: {
      alignItems: "center",
      gap: 6,
      paddingVertical: 18,
    },
    emptyText: {
      color: colors.foreground,
      fontSize: type.sm,
      fontWeight: "600",
    },
    emptyHint: {
      color: colors.foregroundMuted,
      fontSize: type.caption,
      textAlign: "center",
    },
    footer: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "space-between",
      gap: 8,
      paddingHorizontal: 16,
      paddingTop: 10,
      paddingBottom: 14,
    },
    actionGroup: {
      flexDirection: "row",
      alignItems: "center",
      gap: 6,
    },
    primaryButton: {
      flexDirection: "row",
      alignItems: "center",
      gap: 6,
      height: 30,
      paddingHorizontal: 12,
      borderRadius: 8,
      backgroundColor: colors.accent,
      cursor: "pointer",
    },
    compactButton: {
      flexDirection: "row",
      alignItems: "center",
      gap: 6,
    },
    primaryButtonActive: {
      opacity: 0.88,
    },
    primaryButtonText: {
      color: colors.accentForeground,
      fontSize: type.caption,
      fontWeight: "600",
    },
    buttonDisabled: {
      opacity: 0.45,
    },
    secondaryButton: {
      height: 30,
      justifyContent: "center",
      paddingHorizontal: 11,
      borderRadius: 8,
      borderWidth: 1,
      borderColor: colors.border,
      backgroundColor: colors.surface1,
      cursor: "pointer",
    },
    secondaryButtonActive: {
      backgroundColor: colors.surface2,
    },
    secondaryButtonText: {
      color: colors.foreground,
      fontSize: type.caption,
      fontWeight: "500",
    },
    iconButton: {
      width: 30,
      height: 30,
      borderRadius: 8,
      alignItems: "center",
      justifyContent: "center",
      cursor: "pointer",
    },
    iconButtonActive: {
      backgroundColor: colors.surface2,
    },
    switchTrack: {
      width: 38,
      height: 22,
      borderRadius: 11,
      padding: 2,
      borderWidth: 1,
      justifyContent: "center",
      cursor: "pointer",
    },
    switchTrackOn: {
      backgroundColor: colors.accent,
      borderColor: colors.accent,
    },
    switchTrackOff: {
      backgroundColor: colors.surface2,
      borderColor: colors.border,
    },
    switchDisabled: {
      opacity: 0.45,
    },
    switchThumb: {
      width: 16,
      height: 16,
      borderRadius: 8,
      shadowColor: "#000",
      shadowOpacity: 0.25,
      shadowRadius: 2,
      shadowOffset: { width: 0, height: 1 },
    },
    switchThumbOn: {
      backgroundColor: colors.accentForeground,
      transform: [{ translateX: 16 }],
    },
    switchThumbOff: {
      backgroundColor: colors.foregroundMuted,
    },
  });
}
