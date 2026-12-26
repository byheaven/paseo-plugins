import { useRpc } from "@getpaseo/plugin/client";
import {
  Icon,
  SettingsCard,
  SettingsSelect,
  SettingsSwitch,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  parseBusyProcessLines,
  type ClusterStatusOutput,
  type HostHealthSnapshot,
} from "../shared/cluster";
import type { ProviderBaseFamily } from "../shared/provider-family";
import { clusterStatusRpc } from "../shared/rpc";
import type { ClusterHostRole, SmartRouterConfig } from "../shared/settings";
import {
  HOST_ROLE_LABEL,
  HOST_ROLE_OPTIONS,
  clusterHostBadge,
  familyDisplayLabel,
} from "./format";
import { Badge, Button, Field, Notice, TextField } from "./primitives";
import {
  acceptHostSnapshot,
  clusterStatusQueryKey,
  fetchAcceptedHostSnapshot,
  getHostEpochSeq,
  invalidateSmartRouterCaches,
} from "./state-sync";
import { typeScale, type Theme } from "./theme";

export { clusterStatusQueryKey };

type Commit = (next: SmartRouterConfig, success?: string) => Promise<boolean>;

const CPU_OPTIONS = [60, 70, 75, 80, 85, 90].map((v) => ({ value: String(v), label: `${v}%` }));
const MEM_OPTIONS = [2, 3, 4, 6, 8].map((v) => ({ value: String(v), label: `${v} GiB` }));
const DISK_OPTIONS = [10, 15, 20, 30, 50].map((v) => ({ value: String(v), label: `${v} GiB` }));
const AGENT_OPTIONS = [1, 2, 3, 4, 6, 8].map((v) => ({ value: String(v), label: `${v} 个` }));

const HOST_POLICY_FAMILIES: readonly { family: ProviderBaseFamily; label: string }[] = [
  { family: "codex", label: "Codex" },
  { family: "claude", label: "Claude" },
  { family: "better-paseo-antigravity", label: "Antigravity" },
];

export function useClusterStatusController(hostId: string) {
  const toast = useToast();
  const fetchClusterStatus = useRpc(clusterStatusRpc);
  const queryClient = useQueryClient();
  const queryKey = useMemo(() => clusterStatusQueryKey(hostId), [hostId]);
  const [refreshingByHost, setRefreshingByHost] = useState<Record<string, number>>({});
  const refreshSeqRef = useRef(0);
  const hostIdRef = useRef(hostId);
  hostIdRef.current = hostId;
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    refreshSeqRef.current += 1;
  }, [hostId]);

  const query = useQuery({
    queryKey,
    queryFn: async () =>
      fetchAcceptedHostSnapshot({
        queryClient,
        hostId,
        queryKey,
        fetchSnapshot: () => fetchClusterStatus({ refresh: false }),
      }),
    staleTime: 20_000,
    refetchOnWindowFocus: false,
  });

  const refresh = useCallback(async () => {
    const targetHostId = hostIdRef.current;
    const targetKey = clusterStatusQueryKey(targetHostId);
    const invokeClusterStatus = fetchClusterStatus;
    const startSeq = getHostEpochSeq(queryClient, targetHostId);
    const seq = ++refreshSeqRef.current;
    setRefreshingByHost((prev) => ({
      ...prev,
      [targetHostId]: (prev[targetHostId] ?? 0) + 1,
    }));
    try {
      await queryClient.cancelQueries({ queryKey: targetKey });
      if (seq !== refreshSeqRef.current || hostIdRef.current !== targetHostId) return;
      const fresh = await invokeClusterStatus({ refresh: true });
      if (seq !== refreshSeqRef.current || hostIdRef.current !== targetHostId) return;
      queryClient.setQueryData<ClusterStatusOutput>(targetKey, (prev) =>
        acceptHostSnapshot(queryClient, targetHostId, prev, fresh, {
          activeRefresh: true,
          startedAtTargetSeq: startSeq,
        }),
      );
    } catch {
      if (mountedRef.current && seq === refreshSeqRef.current && hostIdRef.current === targetHostId) {
        toast.error("探测集群状态失败");
      }
    } finally {
      if (mountedRef.current) {
        setRefreshingByHost((prev) => {
          const count = prev[targetHostId] ?? 0;
          if (count <= 1) {
            if (!(targetHostId in prev)) return prev;
            const { [targetHostId]: _removed, ...rest } = prev;
            return rest;
          }
          return { ...prev, [targetHostId]: count - 1 };
        });
      }
    }
  }, [fetchClusterStatus, queryClient, toast]);

  const refreshing = (refreshingByHost[hostId] ?? 0) > 0;
  return { query, refreshing, refresh };
}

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
    metrics.push(`可用内存 ${host.availableMemoryGiB.toFixed(1)}${total} GiB`);
  }
  if (typeof host.freeDiskGiB === "number") metrics.push(`磁盘 ${Math.round(host.freeDiskGiB)} GiB`);
  if (typeof host.runningAgents === "number") {
    metrics.push(`并发 ${host.runningAgents}/${host.maxRunningAgents}`);
  }

  const disabledSet = new Set(host.disabledFamilies ?? []);
  const allowedFamilies = (host.availableFamilies ?? [])
    .filter((f) => !disabledSet.has(f))
    .map(familyDisplayLabel);
  const disabledFamilies = (host.disabledFamilies ?? []).map(familyDisplayLabel);

  const capabilityParts: string[] = [];
  if (allowedFamilies.length > 0) capabilityParts.push(`可用：${allowedFamilies.join("、")}`);
  if (disabledFamilies.length > 0) capabilityParts.push(`已禁用：${disabledFamilies.join("、")}`);

  return (
    <View
      style={{
        paddingHorizontal: compact ? 14 : 16,
        paddingVertical: 11,
        gap: 4,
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

      {capabilityParts.length > 0 ? (
        <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: type.caption }}>
          {capabilityParts.join(" · ")}
        </Text>
      ) : null}
    </View>
  );
}

export function ClusterPanel({
  theme,
  compact,
  hostId,
  values,
  saving,
  commit,
  clusterData,
  isPending,
  isError,
  onRefresh,
}: {
  theme: Theme;
  compact: boolean;
  hostId: string;
  values: SmartRouterConfig;
  saving: boolean;
  commit: Commit;
  clusterData: ClusterStatusOutput | undefined;
  isPending: boolean;
  isError: boolean;
  onRefresh(): void;
}) {
  const { colors } = theme;
  const type = typeScale(theme);
  const queryClient = useQueryClient();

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

  const updateCluster = async (
    patch: Partial<SmartRouterConfig["cluster"]>,
    success?: string,
  ): Promise<boolean> => {
    const ok = await commit({ ...values, cluster: { ...values.cluster, ...patch } }, success);
    if (ok) {
      invalidateSmartRouterCaches(queryClient, hostId);
    }
    return ok;
  };

  const toggleFamilyAllowed = async (family: ProviderBaseFamily, allowed: boolean) => {
    const nextSet = new Set<ProviderBaseFamily>(values.cluster.disabledFamilies);
    if (allowed) nextSet.delete(family);
    else nextSet.add(family);
    const label = familyDisplayLabel(family);
    await updateCluster(
      { disabledFamilies: Array.from(nextSet) },
      allowed ? `已在本机开放 ${label}` : `已在本机禁用 ${label}`,
    );
  };

  const hosts = clusterData?.hosts ?? [];
  const heavyRec = hosts.length > 1 ? (clusterData?.recommendations.heavyNonClaude ?? null) : null;
  const disabledSet = new Set(values.cluster.disabledFamilies);
  const disabledText =
    values.cluster.disabledFamilies.length > 0
      ? `已禁用 ${values.cluster.disabledFamilies.map(familyDisplayLabel).join("、")}`
      : "全部引擎开放";

  return (
    <View style={{ gap: 10 }}>
      {heavyRec ? (
        <Notice
          theme={theme}
          tone={heavyRec.recommendedLabel ? (heavyRec.fallbackToSelf ? "warning" : "accent") : "warning"}
          icon={heavyRec.recommendedLabel && !heavyRec.fallbackToSelf ? "Server" : "TriangleAlert"}
        >
          {heavyRec.recommendedLabel
            ? heavyRec.fallbackToSelf
              ? `重型非 Claude 已回落本机：${heavyRec.reason}`
              : `重型非 Claude 默认优先分流至 ${heavyRec.recommendedLabel}`
            : `重型非 Claude 暂不可卸载：${heavyRec.reason}`}
        </Notice>
      ) : null}

      <SettingsCard>
        {isPending && !clusterData ? (
          <View style={{ paddingHorizontal: 16, paddingVertical: 13 }}>
            <Text style={{ color: colors.foregroundMuted, fontSize: type.sm }}>
              正在按需探测已连接主机…
            </Text>
          </View>
        ) : isError && !clusterData ? (
          <View style={{ paddingHorizontal: 16, paddingVertical: 13 }}>
            <Notice
              theme={theme}
              tone="warning"
              icon="TriangleAlert"
              action={
                <View style={{ flexDirection: "row" }}>
                  <Button theme={theme} compact={compact} label="重新探测" onPress={onRefresh} />
                </View>
              }
            >
              暂时无法获取集群负载，请重试探测。
            </Notice>
          </View>
        ) : hosts.length === 0 ? (
          <View style={{ paddingHorizontal: 16, paddingVertical: 13 }}>
            <Text style={{ color: colors.foregroundMuted, fontSize: type.sm }}>
              当前未发现可用主机快照。
            </Text>
          </View>
        ) : (
          hosts.map((host, idx) => (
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
          accessibilityLabel="展开或收起本机引擎策略与分流规则"
          accessibilityState={{ expanded: rulesOpen }}
          onPress={toggleRulesOpen}
          style={({ pressed }) => ({
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            paddingHorizontal: compact ? 14 : 16,
            paddingVertical: 10,
            minHeight: compact ? 48 : 42,
            gap: 10,
            opacity: pressed ? 0.7 : 1,
          })}
        >
          <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
            <Text style={{ color: colors.foreground, fontSize: type.sm, fontWeight: "600" }}>
              本机引擎策略与分流规则
            </Text>
            <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: type.caption }}>
              {`${HOST_ROLE_LABEL[values.cluster.hostRole]} · ${disabledText} · 上限 CPU ${values.cluster.maxCpuBusyPct}% / ${values.cluster.maxRunningAgents} 并发`}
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
            <View
              style={{
                paddingHorizontal: compact ? 14 : 16,
                paddingTop: 10,
                paddingBottom: 4,
              }}
            >
              <Text style={{ color: colors.foregroundMuted, fontSize: type.caption, fontWeight: "600" }}>
                本机引擎能力策略（独立于集群开关生效）
              </Text>
            </View>
            {HOST_POLICY_FAMILIES.map(({ family, label }) => {
              const allowed = !disabledSet.has(family);
              return (
                <SettingsSwitch
                  key={family}
                  label={`允许本机使用 ${label}`}
                  hint={
                    allowed
                      ? `开启后本机允许调度、探测与登录 ${label}`
                      : `已禁用：本机禁止调度、探测、新增或登录 ${label}`
                  }
                  value={allowed}
                  disabled={saving}
                  onValueChange={(next) => void toggleFamilyAllowed(family, next)}
                />
              );
            })}

            <View
              style={{
                paddingHorizontal: compact ? 14 : 16,
                paddingTop: 10,
                paddingBottom: 4,
                borderTopWidth: 1,
                borderTopColor: colors.border,
              }}
            >
              <Text style={{ color: colors.foregroundMuted, fontSize: type.caption, fontWeight: "600" }}>
                多机集群分流与负载阈值
              </Text>
            </View>
            <SettingsSwitch
              label="参与多机集群分流"
              hint="关闭后本机不对外作为重型任务的自动卸载目标"
              value={values.cluster.enabled}
              disabled={saving}
              onValueChange={(enabled) => void updateCluster({ enabled })}
            />
            <SettingsSelect<ClusterHostRole>
              label="本机角色"
              hint="交互主机承载常驻对话与低延迟工具；算力节点优先承接构建与并行任务"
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
                hint="命中任一进程命令行时标记本机繁忙并自动回落"
                error={patternError}
              >
                <TextField
                  theme={theme}
                  compact={compact}
                  multiline
                  minHeight={68}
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
                      setPatternError(
                        `以下规则无效（语法错误、超 120 字符、超 16 条或存在高回溯风险）：${invalid.join(" / ")}`,
                      );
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
  );
}
