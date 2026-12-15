import { z } from "zod";
import { providerBaseFamilySchema } from "./provider-family";

export const clusterWorkloadSchema = z.enum(["heavy_non_claude", "lightweight", "claude_only"]);
export type ClusterWorkload = z.output<typeof clusterWorkloadSchema>;

export const hostHealthStateSchema = z.enum([
  "ready",
  "busy_process",
  "resource_pressure",
  "offline",
  "degraded",
]);
export type HostHealthState = z.output<typeof hostHealthStateSchema>;

export const hostHealthSnapshotSchema = z.object({
  serverId: z.string().min(1).max(128),
  label: z.string().min(1).max(128),
  isSelf: z.boolean().default(false),
  online: z.boolean(),
  sampledAt: z.string().min(1).max(64),
  state: hostHealthStateSchema,
  reason: z.string().max(240),
  hostRole: z.enum(["auto", "interactive", "compute"]).default("auto"),
  preferredForHeavy: z.boolean().default(false),
  hostNote: z.string().max(200).default(""),
  cpuCores: z.number().int().min(0).nullable().default(null),
  loadAvg1m: z.number().min(0).nullable().default(null),
  cpuBusyPct: z.number().min(0).max(100).nullable().default(null),
  totalMemoryGiB: z.number().min(0).nullable().default(null),
  availableMemoryGiB: z.number().min(0).nullable().default(null),
  freeDiskGiB: z.number().min(0).nullable().default(null),
  runningAgents: z.number().int().min(0).nullable().default(null),
  maxRunningAgents: z.number().int().min(1).default(2),
  busyProcessMatches: z.array(z.string().max(120)).default([]),
  availableProviders: z.array(z.string().max(96)).default([]),
  availableFamilies: z.array(providerBaseFamilySchema).default([]),
  eligibleForOffload: z.boolean().default(false),
  telemetrySource: z.enum(["smart_router_rpc", "basic_host_api", "offline"]).default("smart_router_rpc"),
});

export type HostHealthSnapshot = z.output<typeof hostHealthSnapshotSchema>;

export const clusterRecommendationSchema = z.object({
  workload: clusterWorkloadSchema,
  recommendedServerId: z.string().nullable(),
  recommendedLabel: z.string().nullable(),
  fallbackToSelf: z.boolean(),
  reason: z.string().max(280),
});

export type ClusterRecommendation = z.output<typeof clusterRecommendationSchema>;

export const clusterStatusOutputSchema = z.object({
  generatedAt: z.string().min(1).max(64),
  selfServerId: z.string().nullable(),
  hosts: z.array(hostHealthSnapshotSchema),
  recommendations: z.object({
    heavyNonClaude: clusterRecommendationSchema,
    lightweight: clusterRecommendationSchema,
    claudeOnly: clusterRecommendationSchema,
  }),
});

export type ClusterStatusOutput = z.output<typeof clusterStatusOutputSchema>;

/** Split regex patterns strictly by newline so quantifiers containing commas (e.g. `{1,3}`) stay intact. */
export function parseBusyProcessLines(raw: string): {
  patterns: string[];
  invalid: string[];
} {
  const patterns: string[] = [];
  const invalid: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      new RegExp(trimmed, "i");
      patterns.push(trimmed);
    } catch {
      invalid.push(trimmed);
    }
  }
  return { patterns: patterns.slice(0, 16), invalid };
}

function hostSupportsRequirement(
  host: HostHealthSnapshot,
  requiredBaseFamily?: z.output<typeof providerBaseFamilySchema> | null,
  requiredProvider?: string | null,
): boolean {
  if (requiredProvider) {
    if (!host.availableProviders.includes(requiredProvider)) {
      return false;
    }
  }
  if (requiredBaseFamily) {
    if (!host.availableFamilies.includes(requiredBaseFamily)) {
      return false;
    }
  }
  return true;
}

function scoreHostCapacity(host: HostHealthSnapshot): number {
  const mem = host.availableMemoryGiB ?? 4;
  const cores = host.cpuCores ?? 4;
  const loadPenalty = (host.cpuBusyPct ?? 30) * 0.25;
  const agentPenalty = (host.runningAgents ?? 0) * 12;
  const preferredBonus = host.preferredForHeavy ? 20 : 0;
  return mem * 1.5 + cores * 2 + preferredBonus - loadPenalty - agentPenalty;
}

export function recommendClusterHost(input: {
  hosts: readonly HostHealthSnapshot[];
  selfServerId: string | null;
  workload: ClusterWorkload;
  requiredBaseFamily?: z.output<typeof providerBaseFamilySchema> | null;
  requiredProvider?: string | null;
}): ClusterRecommendation {
  const { hosts, selfServerId, workload, requiredBaseFamily, requiredProvider } = input;
  const selfHost = hosts.find((h) => h.isSelf || (selfServerId && h.serverId === selfServerId)) ?? hosts[0] ?? null;
  const onlineHosts = hosts.filter((h) => h.online);

  if (workload === "claude_only") {
    const claudeReady = onlineHosts.filter(
      (h) =>
        h.availableFamilies.includes("claude") &&
        hostSupportsRequirement(h, requiredBaseFamily ?? "claude", requiredProvider),
    );
    const chosen =
      claudeReady.find((h) => h.isSelf) ??
      claudeReady.find((h) => h.state === "ready") ??
      claudeReady[0] ??
      null;
    if (!chosen) {
      return {
        workload,
        recommendedServerId: null,
        recommendedLabel: null,
        fallbackToSelf: false,
        reason: "未检测到支持 Claude 的在线主机",
      };
    }
    return {
      workload,
      recommendedServerId: chosen.serverId,
      recommendedLabel: chosen.label,
      fallbackToSelf: chosen.isSelf,
      reason: `Claude 仅在 ${chosen.label} 可用，固定落在该主机`,
    };
  }

  const eligible = onlineHosts.filter((h) =>
    hostSupportsRequirement(h, requiredBaseFamily, requiredProvider),
  );

  if (workload === "lightweight") {
    const interactiveReady =
      eligible.find((h) => h.isSelf && h.state === "ready") ??
      eligible.find((h) => h.hostRole === "interactive" && h.state === "ready");
    if (interactiveReady) {
      return {
        workload,
        recommendedServerId: interactiveReady.serverId,
        recommendedLabel: interactiveReady.label,
        fallbackToSelf: interactiveReady.isSelf,
        reason: `轻量任务优先留在当前交互主机 ${interactiveReady.label}`,
      };
    }
    const readyPeer = eligible
      .filter((h) => h.state === "ready")
      .sort((a, b) => scoreHostCapacity(b) - scoreHostCapacity(a))[0];
    if (readyPeer) {
      return {
        workload,
        recommendedServerId: readyPeer.serverId,
        recommendedLabel: readyPeer.label,
        fallbackToSelf: readyPeer.isSelf,
        reason: `当前主机负载偏高，轻量任务可分流至空闲主机 ${readyPeer.label}`,
      };
    }
    const hasHardRequirement = Boolean(requiredBaseFamily || requiredProvider);
    if (hasHardRequirement) {
      return {
        workload,
        recommendedServerId: null,
        recommendedLabel: null,
        fallbackToSelf: false,
        reason: `当前无在线主机满足引擎要求（${requiredProvider ?? requiredBaseFamily}）`,
      };
    }
    return {
      workload,
      recommendedServerId: selfHost?.serverId ?? null,
      recommendedLabel: selfHost?.label ?? null,
      fallbackToSelf: true,
      reason: selfHost ? `无更空闲节点，留在 ${selfHost.label}` : "未发现可用主机",
    };
  }

  // heavy_non_claude: prefer a healthy preferredForHeavy compute peer,
  // automatically falling back to self when busy or under resource pressure.
  const readyCompute = eligible
    .filter((h) => h.state === "ready" && h.eligibleForOffload && (h.preferredForHeavy || h.hostRole === "compute"))
    .sort((a, b) => scoreHostCapacity(b) - scoreHostCapacity(a));

  if (readyCompute.length > 0) {
    const target = readyCompute[0]!;
    const memText =
      typeof target.availableMemoryGiB === "number"
        ? `可用内存约 ${target.availableMemoryGiB.toFixed(1)} GiB`
        : "状态空闲";
    const agentsText =
      typeof target.runningAgents === "number" ? `，运行中 ${target.runningAgents} 任务` : "";
    const telemetryNote =
      target.telemetrySource === "smart_router_rpc" ? "，无繁忙进程冲突" : "";
    return {
      workload,
      recommendedServerId: target.serverId,
      recommendedLabel: target.label,
      fallbackToSelf: target.isSelf,
      reason: `优先分流至算力节点 ${target.label}（${memText}${agentsText}${telemetryNote}）`,
    };
  }

  const busyCompute = hosts.filter(
    (h) => (h.preferredForHeavy || h.hostRole === "compute") && (!h.online || h.state !== "ready" || !h.eligibleForOffload),
  );
  const readyPeers = eligible
    .filter((h) => !h.isSelf && h.state === "ready" && h.eligibleForOffload)
    .sort((a, b) => scoreHostCapacity(b) - scoreHostCapacity(a));

  if (readyPeers.length > 0) {
    const target = readyPeers[0]!;
    return {
      workload,
      recommendedServerId: target.serverId,
      recommendedLabel: target.label,
      fallbackToSelf: false,
      reason: `其他算力节点 ${target.label} 空闲可用，推荐分流执行`,
    };
  }

  const busyNote =
    busyCompute.length > 0
      ? busyCompute.map((h) => `${h.label}（${h.online ? h.reason : "离线"}）`).join("、")
      : null;

  if (selfHost && hostSupportsRequirement(selfHost, requiredBaseFamily, requiredProvider)) {
    return {
      workload,
      recommendedServerId: selfHost.serverId,
      recommendedLabel: selfHost.label,
      fallbackToSelf: true,
      reason: busyNote
        ? `${busyNote}，自动回落至 ${selfHost.label}`
        : `当前仅 ${selfHost.label} 可用，留在本机执行`,
    };
  }

  if (requiredBaseFamily || requiredProvider) {
    const matchingOnline = eligible[0] ?? null;
    if (!matchingOnline) {
      return {
        workload,
        recommendedServerId: null,
        recommendedLabel: null,
        fallbackToSelf: false,
        reason: `当前无在线主机满足引擎要求（${requiredProvider ?? requiredBaseFamily}）`,
      };
    }
    return {
      workload,
      recommendedServerId: matchingOnline.serverId,
      recommendedLabel: matchingOnline.label,
      fallbackToSelf: matchingOnline.isSelf,
      reason: busyNote
        ? `${busyNote}，改由支持所需引擎的 ${matchingOnline.label} 执行`
        : `使用支持所需引擎的主机 ${matchingOnline.label}`,
    };
  }

  const anyOnline = eligible[0] ?? onlineHosts[0] ?? selfHost;
  return {
    workload,
    recommendedServerId: anyOnline?.serverId ?? null,
    recommendedLabel: anyOnline?.label ?? null,
    fallbackToSelf: Boolean(anyOnline?.isSelf),
    reason: busyNote
      ? `${busyNote}，回落至 ${anyOnline?.label ?? "当前主机"}`
      : `使用可用主机 ${anyOnline?.label ?? "当前主机"}`,
  };
}
