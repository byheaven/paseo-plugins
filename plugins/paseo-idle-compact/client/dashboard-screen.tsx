import { useMemo, useState, type ReactNode } from "react";
import {
  Pressable,
  StyleSheet,
  Text,
  View,
  type LayoutChangeEvent,
  type PressableProps,
  type StyleProp,
  type ViewStyle,
} from "react-native";
import { keepPreviousData, useQueries } from "@tanstack/react-query";
import { useRpc, type PluginScreenProps } from "@getpaseo/plugin/client";
import { Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import {
  idleCompactDashboardRpc,
  idleCompactSweepRpc,
  type DailyDashboardBucket,
  type DashboardRange,
  type EngineDashboardStats,
  type HostDashboardSnapshot,
  type IdleCompactConfig,
} from "../shared/config";
import { engineDisplayName, formatTokensShort, idleMinutesFor } from "./format";
import {
  aggregateHostDashboards,
  type AggregatedDashboard,
  type TaggedCompactionEvent,
} from "./aggregate";
import { useRegisteredHostBridges, type RegisteredHostBridge } from "./rpc-bridge";
import { typeScale } from "./theme";

const RANGE_OPTIONS: readonly { value: DashboardRange; label: string }[] = [
  { value: "7d", label: "7 天" },
  { value: "30d", label: "30 天" },
];
const DASHBOARD_HOST_TIMEOUT_MS = 8_000;
const GOOD_PERCENT = 80;
const FAIR_PERCENT = 50;
const PLOT_HEIGHT = 132;
const MARKER_LANE_HEIGHT = 16;
const VOLUME_HEIGHT = 30;
const MAX_EVENTS = 3;
const WEEKDAYS = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"] as const;
const ENGINE_SHADES = [0.78, 0.56, 0.4, 0.26, 0.16] as const;

type Theme = PluginScreenProps["theme"];
type ThemeColors = Theme["colors"];
type Styles = ReturnType<typeof makeStyles>;
type HitBand = "good" | "fair" | "poor" | "none";
type Percent = `${number}%`;

class HostDashboardTimeoutError extends Error {
  constructor() {
    super("timeout");
  }
}

function fetchDashboardWithTimeout(
  bridge: RegisteredHostBridge,
  range: DashboardRange,
): Promise<HostDashboardSnapshot> {
  return new Promise<HostDashboardSnapshot>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new HostDashboardTimeoutError());
    }, DASHBOARD_HOST_TIMEOUT_MS);
    bridge.fetchDashboard(range).then(
      (snapshot) => {
        clearTimeout(timer);
        resolve(snapshot);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function hitBand(percent: number | null): HitBand {
  if (percent === null) return "none";
  if (percent >= GOOD_PERCENT) return "good";
  if (percent >= FAIR_PERCENT) return "fair";
  return "poor";
}

const BAND_LABEL: Record<HitBand, string> = {
  good: "良好",
  fair: "一般",
  poor: "偏低",
  none: "无记录",
};

function bandColor(colors: ThemeColors, band: HitBand): string {
  switch (band) {
    case "good":
      return colors.statusSuccess;
    case "fair":
      return colors.statusWarning;
    case "poor":
      return colors.statusDanger;
    case "none":
      return colors.foregroundMuted;
  }
}

function pct(value: number): Percent {
  return `${Math.min(100, Math.max(0, value))}%`;
}

function parseRgb(color: string): [number, number, number] | null {
  const hex = color.trim().match(/^#([0-9a-f]{3}|[0-9a-f]{6})(?:[0-9a-f]{2})?$/i);
  if (hex) {
    let digits = hex[1]!;
    if (digits.length === 3) {
      digits = digits
        .split("")
        .map((ch) => ch + ch)
        .join("");
    }
    return [
      Number.parseInt(digits.slice(0, 2), 16),
      Number.parseInt(digits.slice(2, 4), 16),
      Number.parseInt(digits.slice(4, 6), 16),
    ];
  }
  const rgb = color.match(/^rgba?\(\s*(\d+)[\s,]+(\d+)[\s,]+(\d+)/i);
  return rgb ? [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])] : null;
}

function isDarkSurface(color: string): boolean {
  const rgb = parseRgb(color);
  if (!rgb) return false;
  return 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2] < 128;
}

function groupDigits(value: number): string {
  return String(Math.round(value)).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

function percentText(value: number | null): string {
  return value === null ? "—" : `${value}%`;
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

function dateKeyOf(atMs: number): string {
  const date = new Date(atMs);
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

function splitDateKey(key: string): { year: number; month: number; day: number } | null {
  const parts = key.split("-").map((part) => Number.parseInt(part, 10));
  if (parts.length !== 3 || parts.some((part) => !Number.isFinite(part))) return null;
  return { year: parts[0]!, month: parts[1]!, day: parts[2]! };
}

function shortDay(key: string, todayKey: string): string {
  if (key === todayKey) return "今天";
  const parts = splitDateKey(key);
  return parts ? `${parts.month}/${parts.day}` : key;
}

function longDay(key: string, todayKey: string): string {
  const parts = splitDateKey(key);
  if (!parts) return key;
  const weekday = WEEKDAYS[new Date(parts.year, parts.month - 1, parts.day).getDay()];
  const base = `${parts.month}月${parts.day}日 ${weekday}`;
  return key === todayKey ? `今天 · ${base}` : base;
}

function formatClock(atMs: number): string {
  const date = new Date(atMs);
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

function formatEventTime(atMs: number, todayKey: string): string {
  const key = dateKeyOf(atMs);
  if (key === todayKey) return `今天 ${formatClock(atMs)}`;
  const parts = splitDateKey(key);
  return parts ? `${parts.month}/${parts.day} ${formatClock(atMs)}` : formatClock(atMs);
}

function idleRuleText(engine: EngineDashboardStats["engine"], config: IdleCompactConfig | null): string {
  if (!config) return "—";
  const minutes = idleMinutesFor(engine, config);
  if (minutes === null) return "不支持";
  if (minutes <= 0) return "仅观测";
  return `闲置 ${minutes} 分钟`;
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
      style={({ pressed }) => [style, (hovered || pressed) && activeStyle]}
    >
      {children}
    </Pressable>
  );
}

export function createDashboardScreen(openSettings: () => void) {
  return function IdleCompactDashboard({ theme, layout, host }: PluginScreenProps) {
    const [range, setRange] = useState<DashboardRange>("30d");
    const [hostFilter, setHostFilter] = useState<string>("all");

    const fetchLocalDashboard = useRpc(idleCompactDashboardRpc);
    const runLocalSweep = useRpc(idleCompactSweepRpc);
    const registeredBridges = useRegisteredHostBridges();

    const effectiveBridges = useMemo<readonly RegisteredHostBridge[]>(() => {
      const byId = new Map<string, RegisteredHostBridge>();
      for (const bridge of registeredBridges) {
        byId.set(bridge.hostId, bridge);
      }
      if (!byId.has(host.id)) {
        byId.set(host.id, {
          hostId: host.id,
          label: host.label,
          fetchDashboard: (selectedRange) => fetchLocalDashboard({ range: selectedRange }),
          runSweep: () => runLocalSweep({}),
        });
      }
      return [...byId.values()].sort((a, b) => a.label.localeCompare(b.label));
    }, [registeredBridges, host.id, host.label, fetchLocalDashboard, runLocalSweep]);

    const selectedBridges = useMemo(() => {
      if (hostFilter === "all") return effectiveBridges;
      const matched = effectiveBridges.filter((item) => item.hostId === hostFilter);
      return matched.length > 0 ? matched : effectiveBridges;
    }, [effectiveBridges, hostFilter]);

    const hostQueries = useQueries({
      queries: selectedBridges.map((bridge) => ({
        queryKey: ["paseo-idle-compact", "dashboard", range, bridge.hostId] as const,
        queryFn: () => fetchDashboardWithTimeout(bridge, range),
        refetchInterval: 60_000,
        retry: false,
        placeholderData: keepPreviousData,
      })),
    });
    const isSwitching = hostQueries.some((query) => query.isPlaceholderData);

    const { dashboard, config, isAnyLoading, syncNote } = useMemo(() => {
      const fulfilled: Array<{
        hostId: string;
        hostLabel: string;
        snapshot: HostDashboardSnapshot;
      }> = [];
      const syncingLabels: string[] = [];
      const timedOutLabels: string[] = [];
      const failedLabels: string[] = [];

      for (let i = 0; i < selectedBridges.length; i += 1) {
        const bridge = selectedBridges[i]!;
        const query = hostQueries[i];
        if (!query) continue;
        if (query.data) {
          fulfilled.push({ hostId: bridge.hostId, hostLabel: bridge.label, snapshot: query.data });
        } else if (query.isPending) {
          syncingLabels.push(bridge.label);
        } else if (query.error instanceof HostDashboardTimeoutError) {
          timedOutLabels.push(bridge.label);
        } else if (query.isError) {
          failedLabels.push(bridge.label);
        }
      }

      const aggregated = aggregateHostDashboards(fulfilled, range);
      const primary = fulfilled.find((item) => item.hostId === host.id) ?? fulfilled[0];
      let note: { text: string; tone: "muted" | "warn" } | null = null;
      if (timedOutLabels.length > 0 || failedLabels.length > 0) {
        const parts: string[] = [];
        if (timedOutLabels.length > 0) parts.push(`${timedOutLabels.join("、")} 同步超时`);
        if (failedLabels.length > 0) parts.push(`${failedLabels.join("、")} 读取失败`);
        note = { text: parts.join(" · "), tone: "warn" };
      } else if (syncingLabels.length > 0 && aggregated) {
        note = { text: `正在同步 ${syncingLabels.join("、")}…`, tone: "muted" };
      }
      return {
        dashboard: aggregated,
        config: primary?.snapshot.config ?? null,
        isAnyLoading: syncingLabels.length > 0,
        syncNote: note,
      };
    }, [selectedBridges, hostQueries, range, host.id]);

    const dark = isDarkSurface(theme.colors.surface0);
    const compact = layout.compact;
    const s = useMemo(() => makeStyles(theme, compact, dark), [theme, compact, dark]);
    const colors = theme.colors;

    const days = useMemo<readonly DailyDashboardBucket[]>(() => {
      if (!dashboard) return [];
      return dashboard.daily.slice(range === "7d" ? -7 : -30);
    }, [dashboard, range]);

    const retry = () => {
      for (const query of hostQueries) void query.refetch();
    };

    const rangeLabel = range === "7d" ? "近 7 天" : "近 30 天";
    const hostSuffix = dashboard && dashboard.hostCount > 1 ? ` · ${dashboard.hostCount} 台主机` : "";
    const todayKey = dashboard ? dateKeyOf(dashboard.generatedAtMs) : "";
    const coverage =
      days.length > 0 && days.length < (range === "7d" ? 7 : 30)
        ? ` · 记录自 ${shortDay(days[0]!.date, todayKey)} 起`
        : "";
    const subtitle = dashboard
      ? compact
        ? `${rangeLabel}${coverage}${hostSuffix}`
        : `${rangeLabel}${coverage}${hostSuffix} · ${formatClock(dashboard.generatedAtMs)} 更新`
      : rangeLabel;

    return (
      <ScrollView style={s.screen} contentContainerStyle={s.content}>
        <View style={s.header}>
          <View style={s.headerText}>
            <Text numberOfLines={1} style={s.title}>
              缓存与压缩
            </Text>
            <Text numberOfLines={1} style={s.subtitle}>
              {subtitle}
            </Text>
          </View>
          <View style={s.headerControls}>
            <Segmented
              s={s}
              options={RANGE_OPTIONS}
              value={range}
              onChange={(next) => setRange(next)}
            />
            <Tap
              accessibilityRole="button"
              accessibilityLabel="设置"
              onPress={openSettings}
              style={s.iconButton}
              activeStyle={s.iconButtonActive}
            >
              <Icon name="Settings" size={15} color={colors.foregroundMuted} />
              {compact ? null : <Text style={s.iconButtonText}>设置</Text>}
            </Tap>
          </View>
        </View>

        {effectiveBridges.length > 1 ? (
          <Segmented
            s={s}
            options={[
              { value: "all", label: "全部主机" },
              ...effectiveBridges.map((bridge) => ({ value: bridge.hostId, label: bridge.label })),
            ]}
            value={hostFilter}
            onChange={setHostFilter}
            alignStart
          />
        ) : null}

        {syncNote && dashboard ? (
          <View style={s.syncNote}>
            <View
              style={[
                s.syncDot,
                {
                  backgroundColor:
                    syncNote.tone === "warn" ? colors.statusWarning : colors.foregroundMuted,
                },
              ]}
            />
            <Text numberOfLines={1} style={s.syncText}>
              {syncNote.text}
            </Text>
          </View>
        ) : null}

        {!dashboard ? (
          isAnyLoading ? (
            <Skeleton s={s} />
          ) : (
            <View style={[s.card, s.emptyCard]}>
              <Icon name="BarChart3" size={22} color={colors.foregroundMuted} />
              <Text style={s.emptyTitle}>暂时没有数据</Text>
              <Text style={s.emptyBody}>
                {syncNote?.text ?? "完成几轮对话后，这里会显示缓存命中与压缩效果。"}
              </Text>
              <Tap
                accessibilityRole="button"
                onPress={retry}
                style={s.ghostButton}
                activeStyle={s.iconButtonActive}
              >
                <Text style={s.ghostButtonText}>重试</Text>
              </Tap>
            </View>
          )
        ) : (
          <View style={[s.body, isSwitching && s.bodySwitching]}>
            <View style={s.heroRow}>
              <CacheCard s={s} colors={colors} dashboard={dashboard} />
              <CompactionCard
                s={s}
                colors={colors}
                dashboard={dashboard}
                config={config}
                openSettings={openSettings}
              />
            </View>
            {days.length > 0 ? (
              <DailyCard
                key={`${range}:${hostFilter}`}
                s={s}
                colors={colors}
                days={days}
                todayKey={todayKey}
                compact={compact}
                dark={dark}
              />
            ) : null}
            <EnginesCard
              s={s}
              colors={colors}
              dashboard={dashboard}
              config={config}
              compact={compact}
              openSettings={openSettings}
            />
          </View>
        )}
      </ScrollView>
    );
  };
}

function Segmented<Value extends string>({
  s,
  options,
  value,
  onChange,
  alignStart,
}: {
  s: Styles;
  options: readonly { value: Value; label: string }[];
  value: Value;
  onChange(next: Value): void;
  alignStart?: boolean;
}) {
  return (
    <View style={[s.segment, alignStart && s.segmentStart]} accessibilityRole="tablist">
      {options.map((option) => {
        const active = option.value === value;
        return (
          <Tap
            key={option.value}
            accessibilityRole="tab"
            accessibilityState={{ selected: active }}
            onPress={() => onChange(option.value)}
            style={[s.segmentItem, active && s.segmentItemActive]}
            activeStyle={active ? null : s.segmentItemHover}
          >
            <Text style={[s.segmentText, active && s.segmentTextActive]}>{option.label}</Text>
          </Tap>
        );
      })}
    </View>
  );
}

function Card({
  s,
  title,
  meta,
  style,
  children,
}: {
  s: Styles;
  title: string;
  meta?: ReactNode;
  style?: StyleProp<ViewStyle>;
  children: ReactNode;
}) {
  return (
    <View style={[s.card, style]}>
      <View style={s.cardHead}>
        <Text style={s.cardTitle}>{title}</Text>
        {meta}
      </View>
      {children}
    </View>
  );
}

function StatusChip({ s, color, label }: { s: Styles; color: string; label: string }) {
  return (
    <View style={s.chip}>
      <View style={[s.chipDot, { backgroundColor: color }]} />
      <Text style={s.chipText}>{label}</Text>
    </View>
  );
}

function Meter({
  s,
  percent,
  color,
  height,
  markerPercent,
}: {
  s: Styles;
  percent: number | null;
  color: string;
  height: number;
  markerPercent?: number;
}) {
  return (
    <View style={[s.meterTrack, { height, borderRadius: height / 2 }]}>
      {percent !== null ? (
        <View
          style={{
            width: pct(percent),
            height,
            borderRadius: height / 2,
            backgroundColor: color,
          }}
        />
      ) : null}
      {markerPercent !== undefined ? (
        <View
          style={[s.meterMarker, { left: pct(markerPercent), top: -3, height: height + 6 }]}
        />
      ) : null}
    </View>
  );
}

function CacheCard({
  s,
  colors,
  dashboard,
}: {
  s: Styles;
  colors: ThemeColors;
  dashboard: AggregatedDashboard;
}) {
  const entry = dashboard.cache.entryHitPercent;
  const turn = dashboard.cache.turnHitPercent;
  const band = hitBand(entry);
  const rows: { label: string; value: number | null; height: number }[] = [
    { label: "首次调用", value: entry, height: 10 },
    { label: "全部调用", value: turn, height: 6 },
  ];

  return (
    <Card
      s={s}
      title="缓存命中"
      meta={<StatusChip s={s} color={bandColor(colors, band)} label={BAND_LABEL[band]} />}
      style={s.heroCacheCard}
    >
      <View style={s.heroValueBlock}>
        <View style={s.heroValueLine}>
          <Text style={s.heroValue}>{entry ?? "—"}</Text>
          {entry !== null ? <Text style={s.heroUnit}>%</Text> : null}
        </View>
        <Text style={s.heroCaption}>每轮首次调用的缓存命中率 · 闲置过久会冷启动、拉低这项</Text>
      </View>

      <View style={s.pairBars}>
        {rows.map((row) => (
          <View key={row.label} style={s.pairRow}>
            <Text style={s.pairLabel}>{row.label}</Text>
            <View style={s.pairMeter}>
              <Meter
                s={s}
                percent={row.value}
                color={bandColor(colors, hitBand(row.value))}
                height={row.height}
                markerPercent={GOOD_PERCENT}
              />
            </View>
            <Text style={s.pairValue}>{percentText(row.value)}</Text>
          </View>
        ))}
        <View style={s.pairLegendRow}>
          <View style={s.pairLabelSpacer} />
          <View style={s.pairLegendTrack}>
            <View style={[s.pairLegend, { left: pct(GOOD_PERCENT) }]}>
              <Text numberOfLines={1} style={s.pairLegendText}>
                良好线 {GOOD_PERCENT}%
              </Text>
            </View>
          </View>
          <View style={s.pairValueSpacer} />
        </View>
      </View>

      <View style={s.cardFoot}>
        <Text numberOfLines={1} style={s.footText}>
          <Text style={s.footStrong}>{groupDigits(dashboard.cache.turnCount)}</Text> 轮 ·{" "}
          <Text style={s.footStrong}>{groupDigits(dashboard.cache.callCount)}</Text> 次调用
        </Text>
        <Text numberOfLines={1} style={s.footText}>
          命中 <Text style={s.footStrong}>{formatTokensShort(dashboard.cache.allCachedTokens)}</Text>{" "}
          / {formatTokensShort(dashboard.cache.allTotalTokens)}
        </Text>
      </View>
    </Card>
  );
}

function CompactionCard({
  s,
  colors,
  dashboard,
  config,
  openSettings,
}: {
  s: Styles;
  colors: ThemeColors;
  dashboard: AggregatedDashboard;
  config: IdleCompactConfig | null;
  openSettings: () => void;
}) {
  const { compactions } = dashboard;
  const total = compactions.autoCount + compactions.manualCount;
  const saved =
    compactions.postCompactSavedTokens > 0
      ? compactions.postCompactSavedTokens
      : compactions.shedContextTokens;
  const events = dashboard.recentEvents.slice(0, MAX_EVENTS);
  const remaining = Math.max(0, dashboard.recentEvents.length - events.length);
  const todayKey = dateKeyOf(dashboard.generatedAtMs);
  const threshold = config ? formatTokensShort(config.tokenThreshold) : null;
  const countParts = [
    compactions.autoCount > 0 ? `自动 ${compactions.autoCount} 次` : null,
    compactions.manualCount > 0 ? `手动 ${compactions.manualCount} 次` : null,
  ].filter((part): part is string => part !== null);

  return (
    <Card
      s={s}
      title="闲置压缩"
      meta={
        compactions.failedCount > 0 ? (
          <StatusChip s={s} color={colors.statusDanger} label={`失败 ${compactions.failedCount}`} />
        ) : config?.dryRun ? (
          <StatusChip s={s} color={colors.statusWarning} label="演练模式" />
        ) : null
      }
      style={s.heroCompactCard}
    >
      {total === 0 ? (
        <View style={s.compactEmpty}>
          <View style={s.compactEmptyIcon}>
            <Icon name="Minimize2" size={16} color={colors.foregroundMuted} />
          </View>
          <Text style={s.compactEmptyTitle}>这段时间还没有压缩</Text>
          <Text style={s.compactEmptyBody}>
            {threshold
              ? `会话上下文超过 ${threshold} 并闲置到时后，会自动压缩。`
              : "会话上下文超过阈值并闲置到时后，会自动压缩。"}
          </Text>
        </View>
      ) : (
        <>
          <View style={s.heroValueBlock}>
            <View style={s.heroValueLine}>
              <Text style={s.heroValue}>{formatTokensShort(saved)}</Text>
              <Text style={s.heroUnit}> token</Text>
            </View>
            <Text style={s.heroCaption}>
              压缩后省下的读取（估算）{countParts.length > 0 ? ` · ${countParts.join(" · ")}` : ""}
            </Text>
          </View>
          <View style={s.eventList}>
            {events.map((event) => (
              <CompactionEventRow
                key={event.id}
                s={s}
                colors={colors}
                event={event}
                todayKey={todayKey}
                showHost={dashboard.hostCount > 1}
              />
            ))}
            {remaining > 0 ? <Text style={s.eventMore}>另有 {remaining} 次压缩</Text> : null}
          </View>
        </>
      )}
      <View style={s.cardFoot}>
        <Text numberOfLines={1} style={s.footText}>
          {threshold ? (
            <>
              超过 <Text style={s.footStrong}>{threshold}</Text> 且闲置后压缩
            </>
          ) : (
            "超过阈值且闲置后压缩"
          )}
        </Text>
        <Tap
          accessibilityRole="button"
          accessibilityLabel="调整压缩规则"
          onPress={openSettings}
          hitSlop={6}
          style={s.linkButton}
          activeStyle={s.linkButtonActive}
        >
          <Text style={s.linkText}>调整</Text>
          <Icon name="ChevronRight" size={13} color={colors.foregroundMuted} />
        </Tap>
      </View>
    </Card>
  );
}

function CompactionEventRow({
  s,
  colors,
  event,
  todayKey,
  showHost,
}: {
  s: Styles;
  colors: ThemeColors;
  event: TaggedCompactionEvent;
  todayKey: string;
  showHost: boolean;
}) {
  const post = event.postTokens;
  const reduction =
    post !== null && event.preTokens > 0 ? Math.round((1 - post / event.preTokens) * 100) : null;
  const postFraction = post !== null && event.preTokens > 0 ? (post / event.preTokens) * 100 : 0;
  const meta = [
    engineDisplayName(event.engine),
    showHost ? event.hostLabel : null,
    event.trigger === "manual" ? "手动" : null,
  ]
    .filter(Boolean)
    .join(" · ");

  let outcome: { text: string; color: string };
  if (event.outcome === "failed") {
    outcome = { text: `失败：${event.reason ?? "未知原因"}`, color: colors.statusDanger };
  } else if (event.outcome === "skipped") {
    outcome = { text: `已跳过：${event.reason ?? "条件变化"}`, color: colors.foregroundMuted };
  } else if (event.outcome === "dry_run") {
    outcome = { text: "演练命中，未发送 /compact", color: colors.statusWarning };
  } else if (event.postCompactCalls > 0) {
    outcome = {
      text: `之后 ${event.postCompactCalls} 次调用，${event.postCompactWarmCalls} 次命中缓存`,
      color: colors.foregroundMuted,
    };
  } else {
    outcome = { text: "等待后续调用", color: colors.foregroundMuted };
  }

  return (
    <View style={s.eventRow}>
      <View style={s.eventHead}>
        <Text numberOfLines={1} style={s.eventTitle}>
          <Text style={s.eventTitleMuted}>会话</Text>「{event.title ?? "未命名"}」
        </Text>
        <Text numberOfLines={1} style={s.eventTime}>
          {formatEventTime(event.atMs, todayKey)}
        </Text>
      </View>
      {event.outcome === "compacted" && post !== null ? (
        <View style={s.shrinkBlock}>
          <View style={s.shrinkRow}>
            <Text style={s.shrinkLabel}>压缩前</Text>
            <View style={s.shrinkTrack}>
              <View style={[s.shrinkBefore, { width: "100%" }]} />
            </View>
            <Text numberOfLines={1} style={s.shrinkValue}>
              {formatTokensShort(event.preTokens)}
            </Text>
          </View>
          <View style={s.shrinkRow}>
            <Text style={s.shrinkLabel}>压缩后</Text>
            <View style={s.shrinkTrack}>
              <View style={[s.shrinkAfter, { width: pct(Math.max(1.5, postFraction)) }]} />
            </View>
            <Text numberOfLines={1} style={s.shrinkValue}>
              {formatTokensShort(post)}
              {reduction !== null ? (
                <Text style={{ color: colors.statusSuccess }}>  −{reduction}%</Text>
              ) : null}
            </Text>
          </View>
        </View>
      ) : null}
      <Text numberOfLines={1} style={s.eventMeta}>
        {meta}
        <Text style={{ color: outcome.color }}> · {outcome.text}</Text>
      </Text>
    </View>
  );
}

function DashedLine({ color, opacity }: { color: string; opacity: number }) {
  const [width, setWidth] = useState(0);
  const count = Math.max(0, Math.floor(width / 7));
  return (
    <View
      pointerEvents="none"
      onLayout={(event: LayoutChangeEvent) => setWidth(event.nativeEvent.layout.width)}
      style={{ flexDirection: "row", justifyContent: "space-between", height: 1, opacity }}
    >
      {Array.from({ length: count }, (_, index) => (
        <View key={index} style={{ width: 4, height: 1, backgroundColor: color }} />
      ))}
    </View>
  );
}

function DailyCard({
  s,
  colors,
  days,
  todayKey,
  compact,
  dark,
}: {
  s: Styles;
  colors: ThemeColors;
  days: readonly DailyDashboardBucket[];
  todayKey: string;
  compact: boolean;
  dark: boolean;
}) {
  const [hovered, setHovered] = useState<number | null>(null);
  const [pinned, setPinned] = useState<number | null>(null);
  const focus = hovered ?? pinned;

  const stats = useMemo(() => {
    let low: number | null = null;
    let high: number | null = null;
    let lowValue = Number.POSITIVE_INFINITY;
    let highValue = Number.NEGATIVE_INFINITY;
    let measured = 0;
    let good = 0;
    let maxTurns = 0;
    for (let index = 0; index < days.length; index += 1) {
      const day = days[index]!;
      maxTurns = Math.max(maxTurns, day.turnCount);
      const value = day.entryHitPercent;
      if (value === null) continue;
      measured += 1;
      if (value >= GOOD_PERCENT) good += 1;
      if (value < lowValue) {
        lowValue = value;
        low = index;
      }
      if (value > highValue) {
        highValue = value;
        high = index;
      }
    }
    return { low, high, measured, good, maxTurns };
  }, [days]);

  const hasCompactions = days.some((day) => day.autoCount + day.manualCount > 0);
  const baseLabels = useMemo(() => {
    const n = days.length;
    if (n <= 8) return days.map((_, index) => index);
    return [...new Set([0, Math.round((n - 1) / 3), Math.round((2 * (n - 1)) / 3), n - 1])];
  }, [days]);

  const focusDay = focus !== null ? days[focus] : undefined;
  let latest: number | null = null;
  for (let index = days.length - 1; index >= 0; index -= 1) {
    if (days[index]!.entryHitPercent !== null) {
      latest = index;
      break;
    }
  }
  let previous: number | null = null;
  for (let index = (latest ?? 0) - 1; index >= 0; index -= 1) {
    if (days[index]!.entryHitPercent !== null) {
      previous = index;
      break;
    }
  }
  const latestDelta =
    latest !== null && previous !== null
      ? (() => {
          const delta = days[latest]!.entryHitPercent! - days[previous]!.entryHitPercent!;
          const sign = delta > 0 ? "+" : delta < 0 ? "−" : "±";
          return `${compact ? "较前日" : "较前一天"} ${sign}${Math.abs(delta)} 点`;
        })()
      : " ";
  const labelIndexes =
    focus === null || baseLabels.includes(focus)
      ? baseLabels
      : [
          ...baseLabels.filter(
            (index) => Math.abs(index - focus) > Math.ceil(days.length / 8),
          ),
          focus,
        ];
  const firstKey = days[0]!.date;
  const lastKey = days[days.length - 1]!.date;

  const togglePin = (index: number) => setPinned((current) => (current === index ? null : index));

  return (
    <Card
      s={s}
      title="每日首次调用命中"
      meta={
        <View style={s.legend}>
          <LegendSwatch s={s} color={colors.statusSuccess} label="良好" />
          <LegendSwatch s={s} color={colors.statusWarning} label="一般" />
          <LegendSwatch s={s} color={colors.statusDanger} label="偏低" />
          {hasCompactions ? (
            <View style={s.legendItem}>
              <View style={[s.diamond, { backgroundColor: colors.foreground }]} />
              <Text style={s.legendText}>压缩</Text>
            </View>
          ) : null}
        </View>
      }
    >
      <View style={s.inspector}>
        <View style={s.inspectorHead}>
          <Text numberOfLines={1} style={s.inspectorTitle}>
            {focusDay
              ? longDay(focusDay.date, todayKey)
              : `${shortDay(firstKey, todayKey)} – ${shortDay(lastKey, todayKey)} · 共 ${days.length} 天${
                  !compact && days.length - stats.measured > 0
                    ? `，${days.length - stats.measured} 天无对话`
                    : ""
                }`}
          </Text>
          {pinned !== null ? (
            <Tap
              accessibilityRole="button"
              accessibilityLabel="取消选中"
              onPress={() => {
                setPinned(null);
                setHovered(null);
              }}
              hitSlop={8}
              style={s.clearPin}
              activeStyle={s.iconButtonActive}
            >
              <Icon name="X" size={12} color={colors.foregroundMuted} />
            </Tap>
          ) : (
            <Text numberOfLines={1} style={s.inspectorHint}>
              {compact ? "点按柱子看当天" : "悬停或点按查看当天"}
            </Text>
          )}
        </View>
        <View style={s.inspectorCells}>
          {focusDay ? (
            focusDay.entryHitPercent === null ? (
              <Text style={s.inspectorEmpty}>这一天没有对话，所以没有命中数据</Text>
            ) : (
              <>
                <InspectorCell
                  s={s}
                  label="首次调用"
                  value={percentText(focusDay.entryHitPercent)}
                  color={bandColor(colors, hitBand(focusDay.entryHitPercent))}
                  sub={BAND_LABEL[hitBand(focusDay.entryHitPercent)]}
                />
                <InspectorCell
                  s={s}
                  label="全部调用"
                  value={percentText(focusDay.turnHitPercent)}
                  sub="命中率"
                />
                <InspectorCell
                  s={s}
                  label="对话"
                  value={`${groupDigits(focusDay.turnCount)} 轮`}
                  sub={`命中 ${formatTokensShort(focusDay.allCachedTokens)}`}
                />
                <InspectorCell
                  s={s}
                  label="压缩"
                  value={
                    focusDay.autoCount + focusDay.manualCount > 0
                      ? `${focusDay.autoCount + focusDay.manualCount} 次`
                      : "—"
                  }
                  sub={
                    focusDay.postCompactSavedTokens > 0
                      ? `省 ${formatTokensShort(focusDay.postCompactSavedTokens)}`
                      : " "
                  }
                />
              </>
            )
          ) : (
            <>
              <InspectorCell
                s={s}
                label={latest !== null && days[latest]!.date === todayKey ? "今天" : "最近一天"}
                value={latest !== null ? percentText(days[latest]!.entryHitPercent) : "—"}
                color={
                  latest !== null
                    ? bandColor(colors, hitBand(days[latest]!.entryHitPercent))
                    : undefined
                }
                sub={latestDelta}
              />
              <InspectorCell
                s={s}
                label="最低"
                value={stats.low !== null ? percentText(days[stats.low]!.entryHitPercent) : "—"}
                sub={stats.low !== null ? shortDay(days[stats.low]!.date, todayKey) : " "}
                onPress={stats.low !== null ? () => togglePin(stats.low!) : undefined}
              />
              <InspectorCell
                s={s}
                label="最高"
                value={stats.high !== null ? percentText(days[stats.high]!.entryHitPercent) : "—"}
                sub={stats.high !== null ? shortDay(days[stats.high]!.date, todayKey) : " "}
                onPress={stats.high !== null ? () => togglePin(stats.high!) : undefined}
              />
              <InspectorCell
                s={s}
                label={`≥ ${GOOD_PERCENT}% 的天数`}
                value={`${stats.good} / ${stats.measured}`}
                sub={`${stats.measured} 天有对话`}
              />
            </>
          )}
        </View>
      </View>

      <View style={s.chartRow}>
        <View style={s.gutter} pointerEvents="none">
          {[100, GOOD_PERCENT, FAIR_PERCENT].map((tick) => (
            <Text
              key={tick}
              style={[
                s.gutterLabel,
                { top: PLOT_HEIGHT * (1 - tick / 100) - 7 },
                tick === GOOD_PERCENT && s.gutterLabelStrong,
              ]}
            >
              {`${tick}%`}
            </Text>
          ))}
          <Text
            style={[
              s.gutterLabel,
              { top: PLOT_HEIGHT + MARKER_LANE_HEIGHT + VOLUME_HEIGHT - 14 },
            ]}
          >
            轮
          </Text>
        </View>

        <View style={s.plot}>
          <View style={[s.gridLayer, { height: PLOT_HEIGHT }]} pointerEvents="none">
            {[100, FAIR_PERCENT].map((tick) => (
              <View key={tick} style={[s.gridLine, { top: PLOT_HEIGHT * (1 - tick / 100) }]} />
            ))}
            <View style={[s.gridBase, { top: PLOT_HEIGHT - 1 }]} />
          </View>

          <View style={s.columns}>
            {days.map((day, index) => {
              const value = day.entryHitPercent;
              const band = hitBand(value);
              const isFocus = focus === index;
              const dimmed = focus !== null && !isFocus;
              const compactions = day.autoCount + day.manualCount;
              const volume =
                stats.maxTurns > 0 && day.turnCount > 0
                  ? Math.max(2, (day.turnCount / stats.maxTurns) * (VOLUME_HEIGHT - 4))
                  : 0;
              return (
                <Pressable
                  key={day.date}
                  accessibilityRole="button"
                  accessibilityState={{ selected: pinned === index }}
                  accessibilityLabel={
                    value === null
                      ? `${longDay(day.date, todayKey)}，无对话`
                      : `${longDay(day.date, todayKey)}，首次调用命中 ${value}%，${day.turnCount} 轮`
                  }
                  onHoverIn={() => setHovered(index)}
                  onHoverOut={() => setHovered((current) => (current === index ? null : current))}
                  onPress={() => togglePin(index)}
                  style={s.column}
                >
                  {isFocus ? <View style={s.columnFocus} pointerEvents="none" /> : null}
                  <View style={s.columnPlot}>
                    {value !== null ? (
                      <View
                        style={[
                          s.bar,
                          {
                            height: Math.max(4, (PLOT_HEIGHT - 2) * (value / 100)),
                            opacity: dimmed ? 0.5 : 1,
                          },
                        ]}
                      >
                        <View
                          style={[
                            StyleSheet.absoluteFill,
                            {
                              backgroundColor: bandColor(colors, band),
                              opacity: isFocus ? 0.9 : dark ? 0.34 : 0.26,
                            },
                          ]}
                        />
                        <View style={[s.barCap, { backgroundColor: bandColor(colors, band) }]} />
                      </View>
                    ) : (
                      <Text style={s.barEmptyText}>无</Text>
                    )}
                  </View>
                  <View style={s.markerLane}>
                    {compactions > 0 ? (
                      <View
                        style={[
                          s.diamond,
                          { backgroundColor: colors.foreground, opacity: dimmed ? 0.35 : 1 },
                        ]}
                      />
                    ) : null}
                  </View>
                  <View style={s.volumeLane}>
                    {volume > 0 ? (
                      <View
                        style={[
                          s.volumeBar,
                          { height: volume, opacity: isFocus ? 0.75 : dimmed ? 0.16 : 0.32 },
                        ]}
                      />
                    ) : null}
                  </View>
                </Pressable>
              );
            })}
          </View>

          <View style={[s.targetLayer, { top: PLOT_HEIGHT * (1 - GOOD_PERCENT / 100) }]} pointerEvents="none">
            <DashedLine color={colors.foreground} opacity={0.45} />
          </View>
        </View>
      </View>

      <View style={s.axisRow}>
        <View style={s.axisSpacer} />
        <View style={s.axis}>
          {labelIndexes.map((index) => {
            const n = days.length;
            const edge = n > 8 ? (index === 0 ? "start" : index === n - 1 ? "end" : null) : null;
            return (
              <Text
                key={index}
                numberOfLines={1}
                style={[
                  s.axisLabel,
                  focus === index && s.axisLabelFocus,
                  edge === "start"
                    ? { left: 0, textAlign: "left" }
                    : edge === "end"
                      ? { right: 0, textAlign: "right" }
                      : { left: pct(((index + 0.5) / n) * 100), marginLeft: -24, textAlign: "center" },
                ]}
              >
                {shortDay(days[index]!.date, todayKey)}
              </Text>
            );
          })}
        </View>
      </View>
    </Card>
  );
}

function LegendSwatch({ s, color, label }: { s: Styles; color: string; label: string }) {
  return (
    <View style={s.legendItem}>
      <View style={[s.legendSwatch, { backgroundColor: color }]} />
      <Text style={s.legendText}>{label}</Text>
    </View>
  );
}

function InspectorCell({
  s,
  label,
  value,
  sub,
  color,
  onPress,
}: {
  s: Styles;
  label: string;
  value: string;
  sub: string;
  color?: string;
  onPress?: () => void;
}) {
  const body = (
    <>
      <Text numberOfLines={1} style={s.cellLabel}>
        {label}
      </Text>
      <Text numberOfLines={1} style={[s.cellValue, color ? { color } : null]}>
        {value}
      </Text>
      <Text numberOfLines={1} style={[s.cellSub, onPress && s.cellSubLink]}>
        {sub}
      </Text>
    </>
  );
  if (!onPress) return <View style={s.cell}>{body}</View>;
  return (
    <Tap
      accessibilityRole="button"
      onPress={onPress}
      style={[s.cell, s.cellPressable]}
      activeStyle={s.cellActive}
    >
      {body}
    </Tap>
  );
}

function EnginesCard({
  s,
  colors,
  dashboard,
  config,
  compact,
  openSettings,
}: {
  s: Styles;
  colors: ThemeColors;
  dashboard: AggregatedDashboard;
  config: IdleCompactConfig | null;
  compact: boolean;
  openSettings: () => void;
}) {
  const [hovered, setHovered] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);

  const engines = useMemo(
    () =>
      dashboard.byEngine
        .filter((item) => item.turnCount > 0 || item.autoCount + item.manualCount > 0)
        .slice()
        .sort((a, b) => b.turnCount - a.turnCount),
    [dashboard.byEngine],
  );
  const totalTurns = engines.reduce((sum, item) => sum + item.turnCount, 0);
  if (engines.length === 0) return null;

  return (
    <Card
      s={s}
      title="引擎"
      meta={<Text style={s.cardMeta}>轮次占比 · 首次调用命中</Text>}
    >
      <View style={s.shareBar}>
        {engines.map((item, index) => {
          const share = totalTurns > 0 ? item.turnCount / totalTurns : 0;
          if (share <= 0) return null;
          const lit = hovered === null || hovered === item.engine;
          return (
            <View
              key={item.engine}
              style={[
                s.shareSegment,
                {
                  flex: Math.max(share, 0.025),
                  backgroundColor: colors.foreground,
                  opacity: (ENGINE_SHADES[index] ?? 0.2) * (lit ? 1 : 0.4),
                },
              ]}
            />
          );
        })}
      </View>

      <View style={s.engineList}>
        {engines.map((item, index) => {
          const share = totalTurns > 0 ? Math.round((item.turnCount / totalTurns) * 100) : 0;
          const band = hitBand(item.entryHitPercent);
          const isOpen = expanded === item.engine;
          const compactCount = item.autoCount + item.manualCount;
          return (
            <View key={item.engine} style={[s.engineItem, isOpen && s.engineItemOpen]}>
              <Tap
                accessibilityRole="button"
                accessibilityState={{ expanded: isOpen }}
                accessibilityLabel={`${engineDisplayName(item.engine)}，${item.turnCount} 轮，首次调用命中 ${percentText(item.entryHitPercent)}`}
                onHoverIn={() => setHovered(item.engine)}
                onHoverOut={() => setHovered((current) => (current === item.engine ? null : current))}
                onPress={() => setExpanded((current) => (current === item.engine ? null : item.engine))}
                style={s.engineRow}
                activeStyle={isOpen ? null : s.engineRowHover}
              >
                <View style={s.engineIdentity}>
                  <View
                    style={[
                      s.engineSwatch,
                      { backgroundColor: colors.foreground, opacity: ENGINE_SHADES[index] ?? 0.2 },
                    ]}
                  />
                  <View style={s.engineNames}>
                    <Text numberOfLines={1} style={s.engineName}>
                      {engineDisplayName(item.engine)}
                    </Text>
                    <Text numberOfLines={1} style={s.engineVolume}>
                      {groupDigits(item.turnCount)} 轮 · 占 {share}%
                    </Text>
                  </View>
                </View>
                <View style={s.engineMeter}>
                  <Meter
                    s={s}
                    percent={item.entryHitPercent}
                    color={bandColor(colors, band)}
                    height={8}
                    markerPercent={GOOD_PERCENT}
                  />
                </View>
                <Text style={[s.enginePercent, { color: bandColor(colors, band) }]}>
                  {percentText(item.entryHitPercent)}
                </Text>
                <View style={[s.chevron, isOpen && s.chevronOpen]}>
                  <Icon name="ChevronDown" size={14} color={colors.foregroundMuted} />
                </View>
              </Tap>
              {isOpen ? (
                <View style={s.engineDetail}>
                  <DetailCell s={s} label="全部调用命中" value={percentText(item.turnHitPercent)} />
                  <DetailCell s={s} label="调用" value={`${groupDigits(item.callCount)} 次`} />
                  <DetailCell
                    s={s}
                    label="命中 token"
                    value={`${formatTokensShort(item.allCachedTokens)} / ${formatTokensShort(item.allTotalTokens)}`}
                  />
                  <DetailCell
                    s={s}
                    label="自动压缩"
                    value={
                      compactCount > 0
                        ? item.postCompactSavedTokens > 0
                          ? `${compactCount} 次 · 省 ${formatTokensShort(item.postCompactSavedTokens)}`
                          : item.shedContextTokens > 0
                            ? `${compactCount} 次 · 释放 ${formatTokensShort(item.shedContextTokens)}`
                            : `${compactCount} 次`
                        : idleRuleText(item.engine, config)
                    }
                    action={compact ? undefined : { label: "调整", onPress: openSettings }}
                    colors={colors}
                  />
                </View>
              ) : null}
            </View>
          );
        })}
      </View>
    </Card>
  );
}

function DetailCell({
  s,
  label,
  value,
  action,
  colors,
}: {
  s: Styles;
  label: string;
  value: string;
  action?: { label: string; onPress: () => void };
  colors?: ThemeColors;
}) {
  return (
    <View style={s.detailCell}>
      <Text numberOfLines={1} style={s.cellLabel}>
        {label}
      </Text>
      <View style={s.detailValueRow}>
        <Text numberOfLines={1} style={s.detailValue}>
          {value}
        </Text>
        {action && colors ? (
          <Tap
            accessibilityRole="button"
            onPress={action.onPress}
            hitSlop={6}
            style={s.linkButton}
            activeStyle={s.linkButtonActive}
          >
            <Text style={s.linkText}>{action.label}</Text>
            <Icon name="ChevronRight" size={12} color={colors.foregroundMuted} />
          </Tap>
        ) : null}
      </View>
    </View>
  );
}

function Skeleton({ s }: { s: Styles }) {
  return (
    <View style={s.skeletonWrap} accessibilityLabel="读取中">
      <View style={s.heroRow}>
        <View style={[s.card, s.heroCacheCard, s.skeletonCard]}>
          <View style={[s.skeletonBlock, { width: 72, height: 12 }]} />
          <View style={[s.skeletonBlock, { width: 120, height: 40 }]} />
          <View style={[s.skeletonBlock, { width: "100%", height: 10 }]} />
          <View style={[s.skeletonBlock, { width: "100%", height: 6 }]} />
        </View>
        <View style={[s.card, s.heroCompactCard, s.skeletonCard]}>
          <View style={[s.skeletonBlock, { width: 72, height: 12 }]} />
          <View style={[s.skeletonBlock, { width: 96, height: 40 }]} />
          <View style={[s.skeletonBlock, { width: "80%", height: 8 }]} />
        </View>
      </View>
      <View style={[s.card, s.skeletonCard, { height: 260 }]}>
        <View style={[s.skeletonBlock, { width: 96, height: 12 }]} />
        <View style={[s.skeletonBlock, { flex: 1, width: "100%" }]} />
      </View>
    </View>
  );
}

function makeStyles(theme: Theme, compact: boolean, dark: boolean) {
  const colors = theme.colors;
  const type = typeScale(theme, compact);
  const tabular: ("tabular-nums")[] = ["tabular-nums"];
  const gutterWidth = compact ? 28 : 32;
  return StyleSheet.create({
    screen: {
      flex: 1,
      width: "100%",
      backgroundColor: colors.surface0,
    },
    content: {
      width: "100%",
      maxWidth: 940,
      alignSelf: "center",
      paddingHorizontal: compact ? 14 : 32,
      paddingTop: compact ? 16 : 28,
      paddingBottom: compact ? 28 : 48,
      gap: compact ? 12 : 16,
    },
    header: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "space-between",
      gap: 12,
      marginBottom: compact ? 2 : 6,
    },
    headerText: {
      flexShrink: 1,
      minWidth: 0,
      gap: 2,
    },
    title: {
      color: colors.foreground,
      fontSize: type.title2xl,
      fontWeight: "600",
      letterSpacing: -0.3,
    },
    subtitle: {
      color: colors.foregroundMuted,
      fontSize: type.caption,
      fontVariant: tabular,
    },
    headerControls: {
      flexDirection: "row",
      alignItems: "center",
      gap: 8,
      flexShrink: 0,
    },
    segment: {
      flexDirection: "row",
      alignItems: "center",
      backgroundColor: dark ? colors.surface0 : colors.surface2,
      borderRadius: 9,
      borderWidth: 1,
      borderColor: colors.border,
      padding: 2,
      gap: 2,
    },
    segmentStart: {
      alignSelf: "flex-start",
      flexWrap: "wrap",
    },
    segmentItem: {
      paddingHorizontal: compact ? 10 : 12,
      paddingVertical: 5,
      borderRadius: 7,
      cursor: "pointer",
    },
    segmentItemHover: {
      backgroundColor: dark ? colors.surface1 : colors.surface1,
    },
    segmentItemActive: {
      backgroundColor: dark ? colors.surface2 : colors.surface0,
      shadowColor: "#000",
      shadowOpacity: dark ? 0.3 : 0.08,
      shadowRadius: 3,
      shadowOffset: { width: 0, height: 1 },
    },
    segmentText: {
      color: colors.foregroundMuted,
      fontSize: type.caption,
      fontWeight: "500",
    },
    segmentTextActive: {
      color: colors.foreground,
      fontWeight: "600",
    },
    iconButton: {
      flexDirection: "row",
      alignItems: "center",
      gap: 6,
      height: 31,
      minWidth: 31,
      justifyContent: "center",
      paddingHorizontal: compact ? 0 : 11,
      borderRadius: 9,
      borderWidth: 1,
      borderColor: colors.border,
      backgroundColor: colors.surface1,
      cursor: "pointer",
    },
    iconButtonActive: {
      backgroundColor: colors.surface2,
    },
    iconButtonText: {
      color: colors.foreground,
      fontSize: type.caption,
      fontWeight: "500",
    },
    syncNote: {
      flexDirection: "row",
      alignItems: "center",
      alignSelf: "flex-start",
      gap: 7,
      paddingHorizontal: 10,
      paddingVertical: 5,
      borderRadius: 999,
      backgroundColor: colors.surface1,
      borderWidth: 1,
      borderColor: colors.border,
      marginTop: -4,
      maxWidth: "100%",
    },
    syncDot: {
      width: 6,
      height: 6,
      borderRadius: 3,
    },
    syncText: {
      color: colors.foregroundMuted,
      fontSize: type.caption,
      flexShrink: 1,
    },
    body: {
      gap: compact ? 12 : 16,
    },
    bodySwitching: {
      opacity: 0.55,
    },
    heroRow: {
      flexDirection: compact ? "column" : "row",
      alignItems: "stretch",
      gap: compact ? 12 : 16,
    },
    card: {
      backgroundColor: colors.surface1,
      borderRadius: 14,
      borderWidth: 1,
      borderColor: colors.border,
      padding: compact ? 16 : 20,
      gap: compact ? 14 : 16,
      shadowColor: "#000",
      shadowOpacity: dark ? 0 : 0.035,
      shadowRadius: 10,
      shadowOffset: { width: 0, height: 2 },
    },
    heroCacheCard: {
      flex: compact ? undefined : 1.35,
      minWidth: 0,
    },
    heroCompactCard: {
      flex: compact ? undefined : 1,
      minWidth: 0,
    },
    cardHead: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "space-between",
      gap: 10,
      minHeight: 22,
    },
    cardTitle: {
      color: colors.foregroundMuted,
      fontSize: type.sm,
      fontWeight: "600",
    },
    cardMeta: {
      color: colors.foregroundMuted,
      fontSize: type.badge,
      flexShrink: 1,
      textAlign: "right",
    },
    chip: {
      flexDirection: "row",
      alignItems: "center",
      gap: 6,
      paddingHorizontal: 9,
      paddingVertical: 3,
      borderRadius: 999,
      backgroundColor: colors.surface2,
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
    },
    heroValueBlock: {
      gap: 4,
    },
    heroValueLine: {
      flexDirection: "row",
      alignItems: "flex-end",
      gap: 2,
    },
    heroValue: {
      color: colors.foreground,
      fontSize: type.hero,
      lineHeight: type.lineHeight(type.hero, 1.1),
      fontWeight: "600",
      letterSpacing: -1.4,
      fontVariant: tabular,
    },
    heroUnit: {
      color: colors.foregroundMuted,
      fontSize: type.title2xl,
      lineHeight: type.lineHeight(type.title2xl, 1.55),
      fontWeight: "500",
    },
    heroCaption: {
      color: colors.foregroundMuted,
      fontSize: type.caption,
    },
    pairBars: {
      gap: 10,
    },
    pairRow: {
      flexDirection: "row",
      alignItems: "center",
      gap: 10,
    },
    pairLabel: {
      minWidth: 54,
      color: colors.foregroundMuted,
      fontSize: type.caption,
      fontWeight: "500",
    },
    pairLabelSpacer: {
      minWidth: 54,
    },
    pairMeter: {
      flex: 1,
      minWidth: 0,
    },
    pairValue: {
      minWidth: 44,
      textAlign: "right",
      color: colors.foreground,
      fontSize: type.sm,
      fontWeight: "600",
      fontVariant: tabular,
    },
    pairValueSpacer: {
      minWidth: 44,
    },
    pairLegendRow: {
      flexDirection: "row",
      gap: 10,
      height: 14,
      marginTop: -4,
    },
    pairLegendTrack: {
      flex: 1,
      minWidth: 0,
    },
    pairLegend: {
      position: "absolute",
      top: 0,
      width: 90,
      marginLeft: -45,
      alignItems: "center",
    },
    pairLegendText: {
      color: colors.foregroundMuted,
      fontSize: type.badge,
      fontVariant: tabular,
    },
    meterTrack: {
      width: "100%",
      backgroundColor: colors.surface2,
    },
    meterMarker: {
      position: "absolute",
      width: 2,
      marginLeft: -1,
      borderRadius: 1,
      backgroundColor: colors.foreground,
      opacity: 0.55,
    },
    cardFoot: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "space-between",
      gap: 12,
      paddingTop: 12,
      borderTopWidth: 1,
      borderTopColor: colors.border,
      marginTop: "auto",
    },
    footText: {
      color: colors.foregroundMuted,
      fontSize: type.caption,
      fontVariant: tabular,
      flexShrink: 1,
    },
    footStrong: {
      color: colors.foreground,
      fontWeight: "600",
    },
    linkButton: {
      flexDirection: "row",
      alignItems: "center",
      gap: 2,
      paddingLeft: 8,
      paddingRight: 4,
      paddingVertical: 3,
      marginVertical: -3,
      marginRight: -4,
      borderRadius: 6,
      cursor: "pointer",
    },
    linkButtonActive: {
      backgroundColor: colors.surface2,
    },
    linkText: {
      color: colors.foregroundMuted,
      fontSize: type.caption,
      fontWeight: "500",
    },
    compactEmpty: {
      gap: 6,
      paddingVertical: 4,
    },
    compactEmptyIcon: {
      width: 30,
      height: 30,
      borderRadius: 8,
      alignItems: "center",
      justifyContent: "center",
      backgroundColor: colors.surface2,
      marginBottom: 4,
    },
    compactEmptyTitle: {
      color: colors.foreground,
      fontSize: type.base,
      fontWeight: "600",
    },
    compactEmptyBody: {
      color: colors.foregroundMuted,
      fontSize: type.caption,
      lineHeight: type.lineHeight(type.caption, 1.5),
    },
    eventList: {
      gap: 12,
    },
    eventRow: {
      gap: 6,
    },
    eventHead: {
      flexDirection: "row",
      alignItems: "baseline",
      justifyContent: "space-between",
      gap: 8,
    },
    eventTitle: {
      color: colors.foreground,
      fontSize: type.sm,
      fontWeight: "600",
      flexShrink: 1,
    },
    eventTitleMuted: {
      color: colors.foregroundMuted,
      fontWeight: "500",
    },
    eventTime: {
      color: colors.foregroundMuted,
      fontSize: type.badge,
      fontVariant: tabular,
    },
    shrinkBlock: {
      gap: 5,
    },
    shrinkRow: {
      flexDirection: "row",
      alignItems: "center",
      gap: 8,
    },
    shrinkLabel: {
      minWidth: 40,
      color: colors.foregroundMuted,
      fontSize: type.badge,
    },
    shrinkTrack: {
      flex: 1,
      minWidth: 0,
      height: 6,
    },
    shrinkBefore: {
      height: 6,
      borderRadius: 3,
      backgroundColor: colors.foregroundMuted,
      opacity: dark ? 0.5 : 0.35,
    },
    shrinkAfter: {
      height: 6,
      minWidth: 6,
      borderRadius: 3,
      backgroundColor: colors.foregroundMuted,
    },
    shrinkValue: {
      minWidth: 88,
      color: colors.foreground,
      fontSize: type.caption,
      fontWeight: "600",
      fontVariant: tabular,
    },
    eventMeta: {
      color: colors.foregroundMuted,
      fontSize: type.badge,
    },
    eventMore: {
      color: colors.foregroundMuted,
      fontSize: type.badge,
    },
    legend: {
      flexDirection: "row",
      alignItems: "center",
      gap: compact ? 8 : 12,
      flexShrink: 1,
    },
    legendItem: {
      flexDirection: "row",
      alignItems: "center",
      gap: 5,
    },
    legendSwatch: {
      width: 8,
      height: 8,
      borderRadius: 2,
    },
    legendText: {
      color: colors.foregroundMuted,
      fontSize: type.badge,
    },
    diamond: {
      width: 7,
      height: 7,
      borderRadius: 1,
      transform: [{ rotate: "45deg" }],
    },
    inspector: {
      backgroundColor: colors.surface0,
      borderRadius: 10,
      borderWidth: 1,
      borderColor: colors.border,
      paddingHorizontal: compact ? 12 : 14,
      paddingTop: 10,
      paddingBottom: 10,
      gap: 8,
    },
    inspectorHead: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "space-between",
      gap: 8,
      minHeight: 20,
    },
    inspectorTitle: {
      color: colors.foreground,
      fontSize: type.sm,
      fontWeight: "600",
      fontVariant: tabular,
      flexShrink: 1,
    },
    inspectorHint: {
      color: colors.foregroundMuted,
      fontSize: type.badge,
    },
    clearPin: {
      width: 22,
      height: 22,
      borderRadius: 6,
      alignItems: "center",
      justifyContent: "center",
      cursor: "pointer",
    },
    inspectorCells: {
      flexDirection: "row",
      gap: compact ? 4 : 8,
      minHeight: 52,
      alignItems: "stretch",
    },
    inspectorEmpty: {
      color: colors.foregroundMuted,
      fontSize: type.sm,
      alignSelf: "center",
    },
    cell: {
      flex: 1,
      minWidth: 0,
      gap: 1,
      paddingVertical: 2,
    },
    cellPressable: {
      marginHorizontal: -6,
      paddingHorizontal: 6,
      borderRadius: 6,
      cursor: "pointer",
    },
    cellActive: {
      backgroundColor: colors.surface2,
    },
    cellLabel: {
      color: colors.foregroundMuted,
      fontSize: type.badge,
    },
    cellValue: {
      color: colors.foreground,
      fontSize: compact ? type.lg : type.xl,
      fontWeight: "600",
      letterSpacing: -0.3,
      fontVariant: tabular,
    },
    cellSub: {
      color: colors.foregroundMuted,
      fontSize: type.badge,
      fontVariant: tabular,
    },
    cellSubLink: {
      textDecorationLine: "underline",
      textDecorationStyle: "dotted",
    },
    chartRow: {
      flexDirection: "row",
      gap: 6,
      marginTop: 2,
    },
    gutter: {
      width: gutterWidth,
      height: PLOT_HEIGHT + MARKER_LANE_HEIGHT + VOLUME_HEIGHT,
    },
    gutterLabel: {
      position: "absolute",
      right: 0,
      color: colors.foregroundMuted,
      fontSize: type.badge,
      lineHeight: type.lineHeight(type.badge, 1.3),
      fontVariant: tabular,
      opacity: 0.8,
    },
    gutterLabelStrong: {
      color: colors.foreground,
      fontWeight: "600",
      opacity: 0.75,
    },
    plot: {
      flex: 1,
      minWidth: 0,
    },
    gridLayer: {
      position: "absolute",
      left: 0,
      right: 0,
      top: 0,
    },
    gridLine: {
      position: "absolute",
      left: 0,
      right: 0,
      height: 1,
      backgroundColor: colors.border,
    },
    gridBase: {
      position: "absolute",
      left: 0,
      right: 0,
      height: 1,
      backgroundColor: colors.foregroundMuted,
      opacity: 0.35,
    },
    targetLayer: {
      position: "absolute",
      left: 0,
      right: 0,
    },
    columns: {
      flexDirection: "row",
      alignItems: "stretch",
    },
    column: {
      flex: 1,
      minWidth: 0,
      alignItems: "center",
      cursor: "pointer",
    },
    columnFocus: {
      position: "absolute",
      top: -6,
      bottom: -2,
      left: compact ? 0 : 2,
      right: compact ? 0 : 2,
      borderRadius: 6,
      backgroundColor: colors.foreground,
      opacity: dark ? 0.08 : 0.05,
    },
    columnPlot: {
      height: PLOT_HEIGHT,
      width: "100%",
      alignItems: "center",
      justifyContent: "flex-end",
      paddingBottom: 1,
    },
    bar: {
      width: "62%",
      maxWidth: 26,
      minWidth: 3,
      borderTopLeftRadius: 4,
      borderTopRightRadius: 4,
      overflow: "hidden",
    },
    barCap: {
      height: 3,
      width: "100%",
    },
    barEmptyText: {
      color: colors.foregroundMuted,
      fontSize: type.badge,
      lineHeight: type.lineHeight(type.badge, 1.3),
      marginBottom: 2,
      opacity: 0.8,
    },
    markerLane: {
      height: MARKER_LANE_HEIGHT,
      alignItems: "center",
      justifyContent: "center",
    },
    volumeLane: {
      height: VOLUME_HEIGHT,
      width: "100%",
      alignItems: "center",
      justifyContent: "flex-end",
    },
    volumeBar: {
      width: "62%",
      maxWidth: 26,
      minWidth: 3,
      borderRadius: 2,
      backgroundColor: colors.foreground,
    },
    axisRow: {
      flexDirection: "row",
      gap: 6,
      marginTop: -6,
    },
    axisSpacer: {
      width: gutterWidth,
    },
    axis: {
      flex: 1,
      minWidth: 0,
      height: 16,
    },
    axisLabel: {
      position: "absolute",
      top: 0,
      width: 48,
      color: colors.foregroundMuted,
      fontSize: type.badge,
      fontVariant: tabular,
    },
    axisLabelFocus: {
      color: colors.foreground,
      fontWeight: "600",
    },
    shareBar: {
      flexDirection: "row",
      height: 10,
      gap: 2,
      borderRadius: 5,
      overflow: "hidden",
    },
    shareSegment: {
      height: "100%",
    },
    engineList: {
      gap: 2,
      marginHorizontal: compact ? -8 : -10,
    },
    engineItem: {
      borderRadius: 10,
      borderWidth: 1,
      borderColor: "transparent",
    },
    engineItemOpen: {
      backgroundColor: colors.surface0,
      borderColor: colors.border,
    },
    engineRow: {
      flexDirection: "row",
      alignItems: "center",
      gap: compact ? 10 : 14,
      paddingHorizontal: compact ? 8 : 10,
      paddingVertical: 10,
      borderRadius: 10,
      cursor: "pointer",
    },
    engineRowHover: {
      backgroundColor: colors.surface2,
    },
    engineIdentity: {
      flexDirection: "row",
      alignItems: "center",
      gap: 10,
      width: compact ? 112 : 168,
    },
    engineSwatch: {
      width: 10,
      height: 10,
      borderRadius: 3,
    },
    engineNames: {
      flexShrink: 1,
      minWidth: 0,
      gap: 1,
    },
    engineName: {
      color: colors.foreground,
      fontSize: type.sm,
      fontWeight: "600",
    },
    engineVolume: {
      color: colors.foregroundMuted,
      fontSize: type.badge,
      fontVariant: tabular,
    },
    engineMeter: {
      flex: 1,
      minWidth: 0,
    },
    enginePercent: {
      minWidth: 46,
      textAlign: "right",
      fontSize: type.base,
      fontWeight: "600",
      fontVariant: tabular,
    },
    chevron: {
      width: 16,
      alignItems: "center",
    },
    chevronOpen: {
      transform: [{ rotate: "180deg" }],
    },
    engineDetail: {
      flexDirection: "row",
      flexWrap: "wrap",
      rowGap: 10,
      paddingHorizontal: compact ? 8 : 10,
      paddingTop: 2,
      paddingBottom: 12,
      paddingLeft: compact ? 28 : 30,
    },
    detailCell: {
      width: compact ? "50%" : "25%",
      gap: 2,
      paddingRight: 8,
    },
    detailValueRow: {
      flexDirection: "row",
      alignItems: "center",
      gap: 8,
    },
    detailValue: {
      color: colors.foreground,
      fontSize: type.sm,
      fontWeight: "600",
      fontVariant: tabular,
      flexShrink: 1,
    },
    emptyCard: {
      alignItems: "center",
      paddingVertical: 36,
      gap: 8,
    },
    emptyTitle: {
      color: colors.foreground,
      fontSize: type.content,
      fontWeight: "600",
    },
    emptyBody: {
      color: colors.foregroundMuted,
      fontSize: type.sm,
      textAlign: "center",
      maxWidth: 320,
      lineHeight: type.lineHeight(type.sm, 1.46),
    },
    ghostButton: {
      marginTop: 6,
      paddingHorizontal: 14,
      paddingVertical: 7,
      borderRadius: 8,
      borderWidth: 1,
      borderColor: colors.border,
      backgroundColor: colors.surface0,
      cursor: "pointer",
    },
    ghostButtonText: {
      color: colors.foreground,
      fontSize: type.sm,
      fontWeight: "500",
    },
    skeletonWrap: {
      gap: compact ? 12 : 16,
    },
    skeletonCard: {
      gap: 14,
    },
    skeletonBlock: {
      borderRadius: 6,
      backgroundColor: colors.surface2,
    },
  });
}
