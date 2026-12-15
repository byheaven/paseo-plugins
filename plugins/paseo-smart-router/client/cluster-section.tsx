import { useRpc } from "@getpaseo/plugin/client";
import {
  Icon,
  SettingsCard,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  parseBusyProcessLines,
  type ClusterStatusOutput,
  type HostHealthSnapshot,
} from "../shared/cluster";
import { clusterStatusRpc } from "../shared/rpc";
import type { ClusterHostRole, SmartRouterConfig } from "../shared/settings";
import { HOST_ROLE_LABEL, HOST_ROLE_OPTIONS, clusterHostBadge } from "./format";
import { Badge, Button, Field, Notice, TextField } from "./primitives";
import { typeScale, type Theme } from "./theme";

type Commit = (next: SmartRouterConfig, success?: string) => Promise<boolean>;

export function clusterStatusQueryKey(hostId: string) {
  return ["smart-router", "cluster-status", hostId] as const;
}

const CPU_OPTIONS = [60, 70, 75, 80, 85, 90].map((v) => ({ value: String(v), label: `${v}%` }));
const MEM_OPTIONS = [2, 3, 4, 6, 8].map((v) => ({ value: String(v), label: `${v} GiB` }));
const DISK_OPTIONS = [10, 15, 20, 30, 50].map((v) => ({ value: String(v), label: `${v} GiB` }));
const AGENT_OPTIONS = [1, 2, 3, 4, 6, 8].map((v) => ({ value: String(v), label: `${v} 个` }));

function HostRow({
  theme,
  compact,
  host,
  first,
}: {
  theme: Theme;
  compact: boolean;
  host: HostHealthSnapshot;
  first: boolean;
}) {
  const { colors } = theme;
  const type = typeScale(theme);
  const badge = clusterHostBadge(host.state);

  const metrics: string[] = [];
  if (typeof host.cpuBusyPct === "number") metrics.push(`CPU ${host.cpuBusyPct}%`);
  if (typeof host.availableMemoryGiB === "number") {
    const total =
      typeof host.totalMemoryGiB === "number" ? `/${Math.round(host.totalMemoryGiB)}` : "";
    metrics.push(`可用内存约 ${host.availableMemoryGiB.toFixed(1)}${total} GiB`);
  }
  if (typeof host.freeDiskGiB === "number") metrics.push(`空闲磁盘 ${Math.round(host.freeDiskGiB)} GiB`);
  if (typeof host.runningAgents === "number") {
    metrics.push(`运行 ${host.runningAgents}/${host.maxRunningAgents}`);
  }

  return (
    <View
      style={{
        paddingHorizontal: compact ? 14 : 16,
        paddingVertical: 11,
        gap: 5,
        borderTopWidth: first ? 0 : 1,
        borderTopColor: colors.border,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6 }}>
        <Icon
          name={host.preferredForHeavy ? "Server" : "Laptop"}
          size={14}
          color={colors.foreground}
        />
        <Text style={{ color: colors.foreground, fontSize: type.sm, fontWeight: "600" }}>
          {host.label}
        </Text>
        {host.isSelf ? <Badge theme={theme} label="本机" tone="accent" /> : null}
        <Badge theme={theme} label={badge.label} tone={badge.tone} />
        {host.hostRole !== "auto" ? (
          <Badge theme={theme} label={HOST_ROLE_LABEL[host.hostRole]} tone="muted" />
        ) : null}
      </View>

      {metrics.length > 0 ? (
        <Text
          style={{
            color: colors.foregroundMuted,
            fontSize: type.caption + 0.5,
            fontVariant: ["tabular-nums"],
          }}
        >
          {metrics.join(" · ")}
        </Text>
      ) : null}

      {host.state !== "ready" ? (
        <Text style={{ color: colors.statusWarning, fontSize: type.caption }}>
          {host.reason}
        </Text>
      ) : host.hostNote ? (
        <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: type.caption }}>
          {host.hostNote}
        </Text>
      ) : null}

      {host.availableProviders.length > 0 ? (
        <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: type.caption }}>
          {`可用引擎：${host.availableProviders.join(", ")}`}
        </Text>
      ) : null}
    </View>
  );
}

export function ClusterSection({
  theme,
  compact,
  hostId,
  values,
  saving,
  commit,
}: {
  theme: Theme;
  compact: boolean;
  hostId: string;
  values: SmartRouterConfig;
  saving: boolean;
  commit: Commit;
}) {
  const { colors } = theme;
  const type = typeScale(theme);
  const toast = useToast();
  const fetchClusterStatus = useRpc(clusterStatusRpc);
  const queryClient = useQueryClient();
  const queryKey = clusterStatusQueryKey(hostId);

  const query = useQuery({
    queryKey,
    queryFn: () => fetchClusterStatus({ refresh: false }),
    staleTime: 20_000,
    refetchOnWindowFocus: false,
  });

  const [refreshing, setRefreshing] = useState(false);
  const [rulesOpen, setRulesOpen] = useState(false);
  const [patternsText, setPatternsText] = useState(values.cluster.busyProcessPatterns.join("\n"));
  const [noteText, setNoteText] = useState(values.cluster.hostNote);
  const [draftDirty, setDraftDirty] = useState(false);
  const [patternError, setPatternError] = useState<string | null>(null);

  const toggleRulesOpen = () => {
    setRulesOpen((wasOpen) => {
      if (!wasOpen && !draftDirty) {
        setPatternsText(values.cluster.busyProcessPatterns.join("\n"));
        setNoteText(values.cluster.hostNote);
        setPatternError(null);
      }
      return !wasOpen;
    });
  };

  const handleRefresh = async () => {
    setRefreshing(true);
    try {
      await queryClient.cancelQueries({ queryKey });
      const fresh = await fetchClusterStatus({ refresh: true });
      queryClient.setQueryData<ClusterStatusOutput>(queryKey, (prev) => {
        if (prev && Date.parse(prev.generatedAt) > Date.parse(fresh.generatedAt)) {
          return prev;
        }
        return fresh;
      });
    } catch {
      toast.error("探测集群状态失败");
    } finally {
      setRefreshing(false);
    }
  };

  const updateCluster = async (
    patch: Partial<SmartRouterConfig["cluster"]>,
    success?: string,
  ): Promise<boolean> => {
    const ok = await commit({ ...values, cluster: { ...values.cluster, ...patch } }, success);
    if (ok) {
      void queryClient.invalidateQueries({ queryKey });
    }
    return ok;
  };

  const clusterData = query.data;
  const heavyRec = clusterData?.recommendations.heavyNonClaude ?? null;

  return (
    <SettingsSection
      title="多机集群与分流"
      trailing={
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="刷新集群负载"
          accessibilityState={{ busy: refreshing, disabled: refreshing }}
          disabled={refreshing}
          hitSlop={8}
          onPress={() => void handleRefresh()}
          style={({ pressed }) => ({
            flexDirection: "row",
            alignItems: "center",
            gap: 5,
            opacity: pressed ? 0.6 : 1,
          })}
        >
          <Icon
            name="RotateCw"
            size={13}
            color={refreshing ? colors.foregroundMuted : colors.accent}
          />
          <Text
            style={{
              color: refreshing ? colors.foregroundMuted : colors.accent,
              fontSize: type.caption + 0.5,
              fontWeight: "600",
            }}
          >
            {refreshing ? "正在探测…" : "探测"}
          </Text>
        </Pressable>
      }
    >
      <View style={{ gap: 10 }}>
        {heavyRec && heavyRec.recommendedLabel ? (
          <Notice
            theme={theme}
            tone={heavyRec.fallbackToSelf ? "warning" : "accent"}
            icon={heavyRec.fallbackToSelf ? "TriangleAlert" : "Server"}
          >
            {`非 Claude 重型任务推荐：${heavyRec.recommendedLabel} · ${heavyRec.reason}`}
          </Notice>
        ) : null}

        <SettingsCard>
          {query.isPending && !clusterData ? (
            <View style={{ paddingHorizontal: 16, paddingVertical: 14 }}>
              <Text style={{ color: colors.foregroundMuted, fontSize: type.sm }}>
                正在按需探测已连接主机…
              </Text>
            </View>
          ) : query.isError && !clusterData ? (
            <View style={{ paddingHorizontal: 16, paddingVertical: 14 }}>
              <Notice
                theme={theme}
                tone="warning"
                icon="TriangleAlert"
                action={
                  <View style={{ flexDirection: "row" }}>
                    <Button
                      theme={theme}
                      compact={compact}
                      label="重新探测"
                      onPress={() => void handleRefresh()}
                    />
                  </View>
                }
              >
                暂时无法获取集群负载，请重试探测。
              </Notice>
            </View>
          ) : (clusterData?.hosts ?? []).length === 0 ? (
            <View style={{ paddingHorizontal: 16, paddingVertical: 14 }}>
              <Text style={{ color: colors.foregroundMuted, fontSize: type.sm }}>
                当前未发现可用主机快照。
              </Text>
            </View>
          ) : (
            (clusterData?.hosts ?? []).map((host, idx) => (
              <HostRow
                key={host.serverId}
                theme={theme}
                compact={compact}
                host={host}
                first={idx === 0}
              />
            ))
          )}
        </SettingsCard>

        <SettingsCard>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="展开或收起本机分流规则与繁忙进程守护"
            accessibilityState={{ expanded: rulesOpen }}
            onPress={toggleRulesOpen}
            style={({ pressed }) => ({
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              paddingHorizontal: compact ? 14 : 16,
              minHeight: compact ? 46 : 40,
              opacity: pressed ? 0.7 : 1,
            })}
          >
            <View style={{ flex: 1, minWidth: 0 }}>
              <Text style={{ color: colors.foreground, fontSize: type.sm, fontWeight: "600" }}>
                本机分流规则与繁忙进程守护
              </Text>
              <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: type.caption }}>
                {`${HOST_ROLE_LABEL[values.cluster.hostRole]} · 上限 CPU ${values.cluster.maxCpuBusyPct}% / ${values.cluster.maxRunningAgents} 并发${values.cluster.busyProcessPatterns.length > 0 ? ` · ${values.cluster.busyProcessPatterns.length} 条繁忙规则` : ""}`}
              </Text>
            </View>
            <Icon
              name={rulesOpen ? "ChevronUp" : "ChevronDown"}
              size={15}
              color={colors.foregroundMuted}
            />
          </Pressable>

          {rulesOpen ? (
            <View style={{ borderTopWidth: 1, borderTopColor: colors.border }}>
              <SettingsSwitch
                label="参与多机集群分流"
                hint="关闭后本机不对外作为重型任务的自动卸载目标"
                value={values.cluster.enabled}
                disabled={saving}
                onValueChange={(enabled) => void updateCluster({ enabled })}
              />
              <SettingsSelect<ClusterHostRole>
                label="本机角色"
                hint="交互主机承载常驻对话与低延迟工具；算力节点优先承接构建、模拟器与并行任务"
                value={values.cluster.hostRole}
                options={HOST_ROLE_OPTIONS}
                disabled={saving}
                onValueChange={(hostRole) => void updateCluster({ hostRole })}
              />
              <SettingsSwitch
                label="重型非 Claude 任务优先分流到本机"
                hint="当本机空闲且无繁忙进程占用时，优先推荐给 Bot 和新建窗口"
                value={values.cluster.preferredForHeavy}
                disabled={saving}
                onValueChange={(preferredForHeavy) => void updateCluster({ preferredForHeavy })}
              />
              <SettingsSelect
                label="CPU 繁忙阈值"
                value={String(values.cluster.maxCpuBusyPct)}
                options={CPU_OPTIONS}
                disabled={saving}
                onValueChange={(v) => void updateCluster({ maxCpuBusyPct: Number(v) })}
              />
              <SettingsSelect
                label="最低可用内存"
                value={String(values.cluster.minAvailableMemoryGiB)}
                options={MEM_OPTIONS}
                disabled={saving}
                onValueChange={(v) => void updateCluster({ minAvailableMemoryGiB: Number(v) })}
              />
              <SettingsSelect
                label="最低空闲磁盘"
                value={String(values.cluster.minFreeDiskGiB)}
                options={DISK_OPTIONS}
                disabled={saving}
                onValueChange={(v) => void updateCluster({ minFreeDiskGiB: Number(v) })}
              />
              <SettingsSelect
                label="本机最大并发任务数"
                value={String(values.cluster.maxRunningAgents)}
                options={AGENT_OPTIONS}
                disabled={saving}
                onValueChange={(v) => void updateCluster({ maxRunningAgents: Number(v) })}
              />

              <View
                style={{
                  paddingHorizontal: compact ? 14 : 16,
                  paddingVertical: 12,
                  gap: 12,
                  borderTopWidth: 1,
                  borderTopColor: colors.border,
                }}
              >
                <Field
                  theme={theme}
                  label="繁忙进程匹配正则（每行一条）"
                  hint="按行分隔以保留正则量词（如 {1,3}）；命中任一进程命令行时标记本机繁忙并自动回落"
                  error={patternError}
                >
                  <TextField
                    theme={theme}
                    compact={compact}
                    multiline
                    minHeight={72}
                    monospace
                    accessibilityLabel="繁忙进程匹配正则"
                    value={patternsText}
                    onChangeText={(next) => {
                      setPatternsText(next);
                      setDraftDirty(true);
                      setPatternError(null);
                    }}
                    placeholder={"Runner\\.Worker\nxcodebuild.*archive"}
                  />
                </Field>
                <Field theme={theme} label="本机说明（可选）">
                  <TextField
                    theme={theme}
                    compact={compact}
                    accessibilityLabel="本机说明"
                    value={noteText}
                    onChangeText={(next) => {
                      setNoteText(next);
                      setDraftDirty(true);
                    }}
                    placeholder="例如：重型构建与模拟器节点"
                  />
                </Field>
                <View style={{ flexDirection: "row", justifyContent: "flex-end" }}>
                  <Button
                    theme={theme}
                    compact={compact}
                    variant="primary"
                    label="保存规则"
                    busy={saving}
                    onPress={() => {
                      const { patterns, invalid } = parseBusyProcessLines(patternsText);
                      if (invalid.length > 0) {
                        setPatternError(`以下正则语法无效：${invalid.join(" / ")}`);
                        return;
                      }
                      void updateCluster(
                        { busyProcessPatterns: patterns, hostNote: noteText.trim() },
                        "已保存本机分流规则",
                      ).then((ok) => {
                        if (ok) {
                          setPatternsText(patterns.join("\n"));
                          setNoteText(noteText.trim());
                          setDraftDirty(false);
                          setPatternError(null);
                        }
                      });
                    }}
                  />
                </View>
              </View>
            </View>
          ) : null}
        </SettingsCard>
      </View>
    </SettingsSection>
  );
}
