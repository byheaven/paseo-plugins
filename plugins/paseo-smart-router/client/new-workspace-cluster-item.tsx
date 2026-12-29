import {
  useNewWorkspace,
  useRpc,
  type PluginNewWorkspaceItemProps,
} from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { ClusterStatusOutput, HostHealthSnapshot } from "../shared/cluster";
import { clusterStatusRpc } from "../shared/rpc";
import { clusterStatusQueryKey } from "./cluster-section";
import { clusterHostBadge } from "./format";
import {
  AccountStateSyncBridge,
  acceptHostSnapshot,
  fetchAcceptedHostSnapshot,
  getHostEpochSeq,
} from "./state-sync";
import { tint, toneColor, typeScale } from "./theme";

function formatCompactHostStatus(host: HostHealthSnapshot): string {
  if (host.state === "offline") return "离线";
  if (host.state === "busy_process") return "繁忙中";
  if (host.worktree && host.worktree.status !== "ready") return "工作树不可用";
  if (host.state === "degraded") return "读数降级";
  if (host.state === "resource_pressure") {
    return typeof host.cpuBusyPct === "number" ? `负载 ${host.cpuBusyPct}%` : "负载偏高";
  }
  const parts: string[] = [];
  if (typeof host.cpuBusyPct === "number") parts.push(`${host.cpuBusyPct}%`);
  if (typeof host.availableMemoryGiB === "number") parts.push(`~${Math.round(host.availableMemoryGiB)}G`);
  if (typeof host.runningAgents === "number") {
    parts.push(`${host.runningAgents} 项`);
  }
  return parts.length > 0 ? parts.join(" · ") : "已连通";
}

export function NewWorkspaceClusterItem({ theme }: PluginNewWorkspaceItemProps) {
  const { colors } = theme;
  const type = typeScale(theme);
  const newWorkspace = useNewWorkspace();
  const fetchClusterStatus = useRpc(clusterStatusRpc);
  const queryClient = useQueryClient();
  const hostId = newWorkspace.host.id;
  const queryKey = clusterStatusQueryKey(hostId);
  const [refreshingByHost, setRefreshingByHost] = useState<Record<string, number>>({});
  const [refreshErrorByHost, setRefreshErrorByHost] = useState<Record<string, string>>({});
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

  useEffect(() => {
    setRefreshErrorByHost((prev) => {
      if (!(hostId in prev)) return prev;
      const { [hostId]: _removed, ...rest } = prev;
      return rest;
    });
  }, [hostId, query.dataUpdatedAt]);

  const refreshing = (refreshingByHost[hostId] ?? 0) > 0;
  const refreshError = refreshErrorByHost[hostId] ?? null;

  const data = query.data;
  if (!data || data.hosts.length === 0) {
    return <AccountStateSyncBridge hostId={hostId} />;
  }

  // Stay completely silent for single-host users when the local host is ready.
  if (data.hosts.length === 1 && data.hosts[0]?.state === "ready") {
    return <AccountStateSyncBridge hostId={hostId} />;
  }

  const selectedHost = data.hosts.find((h) => h.serverId === newWorkspace.host.id) ?? null;
  const heavyRec = data.recommendations.heavyNonClaude;
  const recommendedHost = heavyRec.recommendedServerId
    ? data.hosts.find((h) => h.serverId === heavyRec.recommendedServerId) ?? null
    : null;

  let hintText: string | null = null;
  let hintTone: "muted" | "warning" | "success" = "muted";

  if (refreshError) {
    hintText = refreshError;
    hintTone = "warning";
  } else if (
    selectedHost &&
    (selectedHost.state === "busy_process" ||
      selectedHost.state === "resource_pressure" ||
      selectedHost.state === "degraded")
  ) {
    const alternative =
      recommendedHost && recommendedHost.serverId !== selectedHost.serverId
        ? `，建议改选 ${recommendedHost.label}`
        : "";
    hintText = `当前所选 ${selectedHost.label} ${selectedHost.reason}${alternative}`;
    hintTone = "warning";
  } else if (
    recommendedHost &&
    recommendedHost.serverId !== newWorkspace.host.id &&
    recommendedHost.preferredForHeavy &&
    recommendedHost.state === "ready"
  ) {
    const mem =
      typeof recommendedHost.availableMemoryGiB === "number"
        ? `（可用内存约 ${Math.round(recommendedHost.availableMemoryGiB)} GiB）`
        : "";
    hintText = `非 Claude 重型构建或模拟器任务可在上方切换至 ${recommendedHost.label}${mem}`;
    hintTone = "muted";
  } else if (selectedHost?.preferredForHeavy && selectedHost.state === "ready") {
    hintText = `${selectedHost.label} 当前余量充足（Claude Code 任务请切回主交互机）`;
    hintTone = "success";
  }

  const handleRefresh = async () => {
    const targetHostId = hostIdRef.current;
    const targetKey = clusterStatusQueryKey(targetHostId);
    const invokeClusterStatus = fetchClusterStatus;
    const startSeq = getHostEpochSeq(queryClient, targetHostId);
    const seq = ++refreshSeqRef.current;
    setRefreshingByHost((prev) => ({
      ...prev,
      [targetHostId]: (prev[targetHostId] ?? 0) + 1,
    }));
    setRefreshErrorByHost((prev) => {
      if (!(targetHostId in prev)) return prev;
      const { [targetHostId]: _removed, ...rest } = prev;
      return rest;
    });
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
        setRefreshErrorByHost((prev) => ({
          ...prev,
          [targetHostId]: "刷新集群负载失败，当前显示上次快照",
        }));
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
  };

  return (
    <>
      <AccountStateSyncBridge hostId={hostId} />
      <View
      style={{
        paddingHorizontal: 12,
        paddingVertical: 10,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: colors.border,
        backgroundColor: colors.surface1,
        gap: 7,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
        <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6, flex: 1 }}>
          <Icon name="Server" size={13} color={colors.foregroundMuted} />
          {data.hosts.map((host) => {
            const isSelected = host.serverId === newWorkspace.host.id;
            const badge = clusterHostBadge(host.state);
            const dotColor = toneColor(colors, badge.tone);
            const compactStatus = formatCompactHostStatus(host);
            const spokenStatus = badge.label === compactStatus ? compactStatus : `${badge.label}，${compactStatus}`;
            return (
              <View
                key={host.serverId}
                accessible
                accessibilityLabel={`${host.label}${isSelected ? "（当前已选）" : ""}：${spokenStatus}`}
                accessibilityState={{ selected: isSelected }}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 5,
                  paddingHorizontal: 7,
                  paddingVertical: 3,
                  borderRadius: 999,
                  borderWidth: 1,
                  borderColor: isSelected ? colors.accent : colors.border,
                  backgroundColor: isSelected
                    ? tint(colors.accent, 0.1, colors.surface0)
                    : colors.surface0,
                }}
              >
                <View
                  style={{
                    width: 6,
                    height: 6,
                    borderRadius: 3,
                    backgroundColor: dotColor,
                  }}
                />
                <Text
                  numberOfLines={1}
                  style={{
                    color: colors.foreground,
                    fontSize: type.caption,
                    fontWeight: isSelected ? "600" : "500",
                    fontVariant: ["tabular-nums"],
                  }}
                >
                  {`${isSelected ? "当前 · " : ""}${host.label} · ${compactStatus}`}
                </Text>
              </View>
            );
          })}
        </View>

        <Pressable
          accessibilityRole="button"
          accessibilityLabel="刷新集群负载"
          accessibilityState={{ busy: refreshing, disabled: refreshing }}
          disabled={refreshing}
          hitSlop={6}
          onPress={() => void handleRefresh()}
          style={({ pressed }) => ({ opacity: pressed || refreshing ? 0.5 : 0.85, padding: 2 })}
        >
          <Icon name="RotateCw" size={13} color={colors.foregroundMuted} />
        </Pressable>
      </View>

      {hintText ? (
        <Text
          style={{
            color:
              hintTone === "warning"
                ? colors.statusWarning
                : hintTone === "success"
                  ? colors.statusSuccess
                  : colors.foregroundMuted,
            fontSize: type.caption,
            lineHeight: 16,
          }}
        >
          {hintText}
        </Text>
      ) : null}
    </View>
    </>
  );
}
