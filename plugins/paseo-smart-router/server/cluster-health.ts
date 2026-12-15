import { statfs } from "node:fs/promises";
import { cpus, freemem, homedir, loadavg, platform, totalmem } from "node:os";
import { execCommand, type PluginHandlerContext } from "@getpaseo/plugin/server";
import {
  hostHealthSnapshotSchema,
  recommendClusterHost,
  type ClusterStatusOutput,
  type HostHealthSnapshot,
} from "../shared/cluster";
import {
  buildProviderMetaMap,
  resolveProviderBaseFamily,
  type ProviderBaseFamily,
} from "../shared/provider-family";
import { SMART_ROUTER_PROVIDER_ID, type SmartRouterConfig } from "../shared/settings";
import { isHiddenHelperAgent } from "../shared/agent-helpers";
import { isProtectedPaidCreditsReport } from "../shared/usage-types";
import type { CooldownStore } from "./cooldown-store";
import { invokeRemotePluginRpc } from "./host-rpc";
import type { SmartRouterUsageCache } from "./usage-cache";

type Paseo = PluginHandlerContext["paseo"];

const LOCAL_HEALTH_TTL_MS = 15_000;
const CLUSTER_STATUS_TTL_MS = 18_000;
const REMOTE_HEALTH_TIMEOUT_MS = 4_500;
const PLUGIN_ID = "paseo-smart-router";
const GiB = 1024 ** 3;

export function parseMacVmStatAvailableBytes(stdout: string): number | null {
  const pageSizeMatch = stdout.match(/page size of (\d+) bytes/i);
  const pageSize = pageSizeMatch ? Number(pageSizeMatch[1]) : 16384;
  if (!Number.isFinite(pageSize) || pageSize <= 0) return null;

  const readPages = (label: string): number => {
    const re = new RegExp(`${label}:\\s*(\\d+)`, "i");
    const m = stdout.match(re);
    return m ? Number(m[1]) : 0;
  };

  const freePages = readPages("Pages free");
  const inactivePages = readPages("Pages inactive");
  const speculativePages = readPages("Pages speculative");
  const purgeablePages = readPages("Pages purgeable");
  const totalPages = freePages + inactivePages + speculativePages + purgeablePages;
  if (totalPages <= 0) return null;
  return totalPages * pageSize;
}

async function sampleAvailableMemoryGiB(): Promise<number> {
  if (platform() === "darwin") {
    try {
      const res = await execCommand("/usr/bin/vm_stat", [], { timeout: 2_500 });
      const bytes = parseMacVmStatAvailableBytes(res.stdout);
      if (bytes !== null && bytes > 0) {
        return Math.round((bytes / GiB) * 10) / 10;
      }
    } catch {
    }
  }
  return Math.round((freemem() / GiB) * 10) / 10;
}

async function sampleFreeDiskGiB(): Promise<number | null> {
  try {
    const st = await statfs(homedir());
    const bytes = Number(st.bavail) * Number(st.bsize);
    if (!Number.isFinite(bytes) || bytes < 0) return null;
    return Math.round((bytes / GiB) * 10) / 10;
  } catch {
    return null;
  }
}

export function matchBusyProcessPatterns(
  processArgsLines: readonly string[],
  patterns: readonly string[],
): string[] {
  if (patterns.length === 0 || processArgsLines.length === 0) return [];
  const matches: string[] = [];
  for (const raw of patterns) {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.length > 120) continue;
    let re: RegExp;
    try {
      re = new RegExp(trimmed, "i");
    } catch {
      continue;
    }
    if (processArgsLines.some((line) => re.test(line))) {
      matches.push(trimmed);
    }
  }
  return matches;
}

async function sampleBusyProcesses(patterns: readonly string[]): Promise<string[]> {
  if (patterns.length === 0) return [];
  try {
    const res = await execCommand("/bin/ps", ["-Aww", "-o", "args="], { timeout: 2_500 });
    const lines = res.stdout
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && !l.includes("/bin/ps -Aww"));
    return matchBusyProcessPatterns(lines, patterns);
  } catch {
    return [];
  }
}

export class ClusterHealthCollector {
  private localCache: { snapshot: HostHealthSnapshot; fetchedAtMs: number } | null = null;
  private clusterCache: { status: ClusterStatusOutput; fetchedAtMs: number } | null = null;
  private inFlightCluster: Promise<ClusterStatusOutput> | null = null;

  peekClusterStatus(): ClusterStatusOutput | null {
    return this.clusterCache?.status ?? null;
  }

  isClusterStale(nowMs = Date.now()): boolean {
    return !this.clusterCache || nowMs - this.clusterCache.fetchedAtMs > CLUSTER_STATUS_TTL_MS;
  }

  async collectLocalHostHealth(params: {
    paseo: Paseo | null;
    config: SmartRouterConfig;
    usageCache: SmartRouterUsageCache;
    cooldownStore: CooldownStore;
    refresh?: boolean;
    nowMs?: number;
  }): Promise<HostHealthSnapshot> {
    const nowMs = params.nowMs ?? Date.now();
    if (
      !params.refresh &&
      this.localCache &&
      nowMs - this.localCache.fetchedAtMs < LOCAL_HEALTH_TTL_MS
    ) {
      return this.localCache.snapshot;
    }

    const { paseo, config, usageCache, cooldownStore } = params;
    const clusterCfg = config.cluster;

    const [directory, availableMemoryGiB, freeDiskGiB, busyMatches, runningAgents, hostProviders, cooldowns] =
      await Promise.all([
        paseo?.hosts.list().catch(() => null) ?? Promise.resolve(null),
        sampleAvailableMemoryGiB(),
        sampleFreeDiskGiB(),
        sampleBusyProcesses(clusterCfg.busyProcessPatterns),
        paseo
          ? paseo.agents
              .list({
                includeBackground: false,
                page: { limit: 100 },
              })
              .then((res) =>
                (res.entries ?? []).filter(
                  (entry) =>
                    !isHiddenHelperAgent(entry.agent) &&
                    (entry.agent.status === "running" ||
                      entry.agent.status === "initializing" ||
                      Boolean(entry.agent.activeTurn)),
                ).length,
              )
              .catch(() => null)
          : Promise.resolve(null),
        usageCache.getHostProviders(paseo),
        cooldownStore.listActive(nowMs),
      ]);

    const cpuCores = Math.max(1, cpus().length);
    const load1m = Math.round((loadavg()[0] ?? 0) * 100) / 100;
    const cpuBusyPct = Math.min(100, Math.round((load1m / cpuCores) * 100));
    const totalMemoryGiB = Math.round((totalmem() / GiB) * 10) / 10;

    const metaList = await usageCache.getProviderMeta();
    const metaMap = buildProviderMetaMap(metaList);
    const reports = usageCache.peekReports();
    const activeCooldownSet = new Set(cooldowns.map((c) => c.provider));

    const availableProviders: string[] = [];
    const families = new Set<ProviderBaseFamily>();
    for (const providerId of hostProviders.availableProviders) {
      if (providerId === SMART_ROUTER_PROVIDER_ID) continue;
      if (hostProviders.disabledProviders.has(providerId)) continue;
      if (config.providerControls[providerId]?.paused) continue;
      if (activeCooldownSet.has(providerId)) continue;
      const meta = metaMap.get(providerId);
      const report = reports.find((r) => r.sourceId === providerId);
      const authStatus = report?.authStatus ?? meta?.authStatus ?? "unknown";
      if (authStatus === "unauthenticated") continue;
      const family = resolveProviderBaseFamily(providerId, metaMap);
      if (
        config.policy.excludeFreePlans &&
        family === "codex" &&
        meta?.billingMode !== "metered" &&
        report &&
        isProtectedPaidCreditsReport(report)
      ) {
        continue;
      }
      availableProviders.push(providerId);
      families.add(family);
    }

    let state: HostHealthSnapshot["state"] = "ready";
    const reasons: string[] = [];
    if (busyMatches.length > 0) {
      state = "busy_process";
      reasons.push(`繁忙进程占用（${busyMatches.join(", ")}）`);
    } else {
      if (cpuBusyPct >= clusterCfg.maxCpuBusyPct) {
        state = "resource_pressure";
        reasons.push(`CPU 负载 ${cpuBusyPct}% ≥ ${clusterCfg.maxCpuBusyPct}%`);
      }
      if (availableMemoryGiB < clusterCfg.minAvailableMemoryGiB) {
        state = "resource_pressure";
        reasons.push(`可用内存 ${availableMemoryGiB} GiB < ${clusterCfg.minAvailableMemoryGiB} GiB`);
      }
      if (freeDiskGiB !== null && freeDiskGiB < clusterCfg.minFreeDiskGiB) {
        state = "resource_pressure";
        reasons.push(`空闲磁盘 ${freeDiskGiB} GiB < ${clusterCfg.minFreeDiskGiB} GiB`);
      }
      if (runningAgents !== null && runningAgents >= clusterCfg.maxRunningAgents) {
        state = "resource_pressure";
        reasons.push(`运行中任务 ${runningAgents}/${clusterCfg.maxRunningAgents}`);
      }
    }

    const snapshot: HostHealthSnapshot = {
      serverId: directory?.self?.serverId ?? "local",
      label: directory?.self?.label ?? "Local Host",
      isSelf: true,
      online: true,
      sampledAt: new Date(nowMs).toISOString(),
      state,
      reason: reasons.length > 0 ? reasons.join(" · ") : "空闲可用",
      hostRole: clusterCfg.hostRole,
      preferredForHeavy: clusterCfg.preferredForHeavy,
      hostNote: clusterCfg.hostNote,
      cpuCores,
      loadAvg1m: load1m,
      cpuBusyPct,
      totalMemoryGiB,
      availableMemoryGiB,
      freeDiskGiB,
      runningAgents,
      maxRunningAgents: clusterCfg.maxRunningAgents,
      busyProcessMatches: busyMatches,
      availableProviders,
      availableFamilies: Array.from(families),
      eligibleForOffload: clusterCfg.enabled && state === "ready" && availableProviders.length > 0,
      telemetrySource: "smart_router_rpc",
    };

    this.localCache = { snapshot, fetchedAtMs: nowMs };
    return snapshot;
  }

  private async collectRemoteHostHealth(params: {
    paseo: Paseo;
    host: { serverId: string; label: string; enabled: boolean; status: string };
    refresh?: boolean;
    nowMs: number;
  }): Promise<HostHealthSnapshot> {
    const { paseo, host, refresh, nowMs } = params;
    if (!host.enabled || host.status !== "online") {
      return {
        serverId: host.serverId,
        label: host.label,
        isSelf: false,
        online: false,
        sampledAt: new Date(nowMs).toISOString(),
        state: "offline",
        reason: host.enabled ? `离线（${host.status}）` : "主机已禁用",
        hostRole: "auto",
        preferredForHeavy: false,
        hostNote: "",
        cpuCores: null,
        loadAvg1m: null,
        cpuBusyPct: null,
        totalMemoryGiB: null,
        availableMemoryGiB: null,
        freeDiskGiB: null,
        runningAgents: null,
        maxRunningAgents: 2,
        busyProcessMatches: [],
        availableProviders: [],
        availableFamilies: [],
        eligibleForOffload: false,
        telemetrySource: "offline",
      };
    }

    // Primary: call peer daemon's smart-router.host-health RPC over Paseo hosts.route
    try {
      const raw = await invokeRemotePluginRpc<unknown>({
        serverId: host.serverId,
        pluginId: PLUGIN_ID,
        method: "smart-router.host-health",
        input: { refresh: Boolean(refresh) },
        timeoutMs: REMOTE_HEALTH_TIMEOUT_MS,
      });
      const parsed = hostHealthSnapshotSchema.safeParse(raw);
      if (parsed.success) {
        return {
          ...parsed.data,
          serverId: host.serverId,
          label: host.label || parsed.data.label,
          isSelf: false,
          online: true,
          telemetrySource: "smart_router_rpc",
        };
      }
    } catch {
    }

    // Fallback: basic host API when peer has not upgraded smart-router yet
    let remote: Paseo | null = null;
    try {
      remote = await Promise.race([
        paseo.hosts.client(host.serverId),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), REMOTE_HEALTH_TIMEOUT_MS)),
      ]);
      if (!remote) {
        throw new Error("remote client timeout");
      }
      const [agentsRes, snapRes] = await Promise.all([
        remote.agents
          .list({ includeBackground: false, page: { limit: 100 } })
          .catch(() => null),
        remote.providers.snapshot().catch(() => null),
      ]);
      const runningAgents = agentsRes
        ? (agentsRes.entries ?? []).filter(
            (e) =>
              !isHiddenHelperAgent(e.agent) &&
              (e.agent.status === "running" ||
                e.agent.status === "initializing" ||
                Boolean(e.agent.activeTurn)),
          ).length
        : null;
      const availableProviders: string[] = [];
      const families = new Set<ProviderBaseFamily>();
      for (const p of snapRes?.entries ?? []) {
        const isReady = p.enabled !== false && p.status === "ready";
        if (isReady && p.provider !== SMART_ROUTER_PROVIDER_ID) {
          availableProviders.push(p.provider);
          families.add(resolveProviderBaseFamily(p.provider));
        }
      }
      return {
        serverId: host.serverId,
        label: host.label,
        isSelf: false,
        online: true,
        sampledAt: new Date(nowMs).toISOString(),
        state: "degraded",
        reason: "远程主机在线（未升级智能路由遥测，缺 CPU/CI 读数）",
        hostRole: "auto",
        preferredForHeavy: false,
        hostNote: "",
        cpuCores: null,
        loadAvg1m: null,
        cpuBusyPct: null,
        totalMemoryGiB: null,
        availableMemoryGiB: null,
        freeDiskGiB: null,
        runningAgents,
        maxRunningAgents: 2,
        busyProcessMatches: [],
        availableProviders,
        availableFamilies: Array.from(families),
        eligibleForOffload: false,
        telemetrySource: "basic_host_api",
      };
    } catch {
      return {
        serverId: host.serverId,
        label: host.label,
        isSelf: false,
        online: false,
        sampledAt: new Date(nowMs).toISOString(),
        state: "offline",
        reason: "远程健康探针超时或不可达",
        hostRole: "auto",
        preferredForHeavy: false,
        hostNote: "",
        cpuCores: null,
        loadAvg1m: null,
        cpuBusyPct: null,
        totalMemoryGiB: null,
        availableMemoryGiB: null,
        freeDiskGiB: null,
        runningAgents: null,
        maxRunningAgents: 2,
        busyProcessMatches: [],
        availableProviders: [],
        availableFamilies: [],
        eligibleForOffload: false,
        telemetrySource: "offline",
      };
    } finally {
      if (remote) {
        void remote.dispose().catch(() => {});
      }
    }
  }

  async collectClusterStatus(params: {
    paseo: Paseo;
    config: SmartRouterConfig;
    usageCache: SmartRouterUsageCache;
    cooldownStore: CooldownStore;
    refresh?: boolean;
    nowMs?: number;
  }): Promise<ClusterStatusOutput> {
    const nowMs = params.nowMs ?? Date.now();
    if (
      !params.refresh &&
      this.clusterCache &&
      nowMs - this.clusterCache.fetchedAtMs < CLUSTER_STATUS_TTL_MS
    ) {
      return this.clusterCache.status;
    }
    if (!params.refresh && this.inFlightCluster) {
      return this.inFlightCluster;
    }

    const work = (async (): Promise<ClusterStatusOutput> => {
      const [localHealth, directory] = await Promise.all([
        this.collectLocalHostHealth(params),
        params.paseo.hosts.list().catch(() => null),
      ]);

      const selfServerId = directory?.self?.serverId ?? localHealth.serverId;
      const peers = (directory?.hosts ?? []).filter(
        (h) => h.serverId && h.serverId !== selfServerId,
      );

      const peerSnapshots = await Promise.all(
        peers.map((peer) =>
          this.collectRemoteHostHealth({
            paseo: params.paseo,
            host: {
              serverId: peer.serverId!,
              label: peer.label || peer.serverId!,
              enabled: peer.enabled !== false,
              status: peer.status || "unknown",
            },
            refresh: params.refresh,
            nowMs,
          }),
        ),
      );

      const hosts: HostHealthSnapshot[] = [localHealth, ...peerSnapshots];
      const status: ClusterStatusOutput = {
        generatedAt: new Date(nowMs).toISOString(),
        selfServerId,
        hosts,
        recommendations: {
          heavyNonClaude: recommendClusterHost({
            hosts,
            selfServerId,
            workload: "heavy_non_claude",
          }),
          lightweight: recommendClusterHost({
            hosts,
            selfServerId,
            workload: "lightweight",
          }),
          claudeOnly: recommendClusterHost({
            hosts,
            selfServerId,
            workload: "claude_only",
          }),
        },
      };

      this.clusterCache = { status, fetchedAtMs: nowMs };
      return status;
    })();

    this.inFlightCluster = work;
    try {
      return await work;
    } finally {
      if (this.inFlightCluster === work) {
        this.inFlightCluster = null;
      }
    }
  }
}
