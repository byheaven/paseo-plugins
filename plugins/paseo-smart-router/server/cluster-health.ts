import { isUltraReport } from "../shared/omp-quota";
import { statfs } from "node:fs/promises";
import { cpus, freemem, homedir, loadavg, platform, totalmem } from "node:os";
import { execCommand, type PluginHandlerContext } from "@getpaseo/plugin/server";
import {
  MAX_BUSY_PROCESS_PATTERNS,
  STRICT_CREDITS_GUARD_VERSION,
  compileSafeBusyProcessRegex,
  hostHealthSnapshotSchema,
  recommendClusterHost,
  type ClusterStatusOutput,
  type HostHealthSnapshot,
} from "../shared/cluster";
import {
  buildProviderMetaMap,
  isFamilyDisabled,
  resolveKnownFamilyOrFailClosed,
  resolveProviderBaseFamily,
  type ProviderBaseFamily,
} from "../shared/provider-family";
import { SMART_ROUTER_PROVIDER_ID, type SmartRouterConfig } from "../shared/settings";
import { isHiddenHelperAgent } from "../shared/bot-identity";
import { evaluateUsageReadiness } from "../shared/auto-resume";
import {
  hasConflictingUsageReports,
  hasPaidSubscriptionCredits,
  isProtectedPaidCreditsReport,
} from "../shared/usage-types";
import type { CooldownStore } from "./cooldown-store";
import { invokePluginRpc } from "./host-rpc";
import type { SmartRouterUsageCache } from "./usage-cache";

type Paseo = PluginHandlerContext["paseo"];

const LOCAL_HEALTH_TTL_MS = 15_000;
const CLUSTER_STATUS_TTL_MS = 18_000;
const REMOTE_HEALTH_TIMEOUT_MS = 4_500;
const CPU_SAMPLE_DELAY_MS = 120;
const PLUGIN_ID = "paseo-smart-router";
const GiB = 1024 ** 3;
const MAX_REASON_CHARS = 240;

function truncateReason(text: string, maxLen = MAX_REASON_CHARS): string {
  if (text.length <= maxLen) return text;
  return `${text.slice(0, maxLen - 1)}…`;
}

/**
 * Conservative macOS available-memory estimate from `vm_stat`: sums `free + inactive + speculative`
 * and deliberately excludes `purgeable` to avoid overlapping XNU page counts.
 */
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
  const totalPages = freePages + inactivePages + speculativePages;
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

function readCpuTotals(): { idle: number; total: number } {
  let idle = 0;
  let total = 0;
  for (const cpu of cpus()) {
    const t = cpu.times;
    idle += t.idle;
    total += t.user + t.nice + t.sys + t.idle + t.irq;
  }
  return { idle, total };
}

async function sampleCpuBusyPct(cpuCores: number, load1m: number): Promise<number> {
  try {
    const before = readCpuTotals();
    await new Promise((resolve) => setTimeout(resolve, CPU_SAMPLE_DELAY_MS));
    const after = readCpuTotals();
    const totalDelta = after.total - before.total;
    const idleDelta = after.idle - before.idle;
    if (totalDelta > 0) {
      const busy = ((totalDelta - idleDelta) / totalDelta) * 100;
      return Math.max(0, Math.min(100, Math.round(busy)));
    }
  } catch {
  }
  return Math.max(0, Math.min(100, Math.round((load1m / Math.max(1, cpuCores)) * 100)));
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

const MAX_BUSY_PROCESS_LINE_CHARS = 4096;

export function matchBusyProcessPatternsDetailed(
  processArgsLines: readonly string[],
  patterns: readonly string[],
): { matches: string[]; invalidPatterns: string[]; truncatedLines: number } {
  if (patterns.length === 0) return { matches: [], invalidPatterns: [], truncatedLines: 0 };
  const matches: string[] = [];
  const invalidPatterns: string[] = [];
  let truncatedLines = 0;
  const scannedLines = processArgsLines.map((line) => {
    if (line.length > MAX_BUSY_PROCESS_LINE_CHARS) {
      truncatedLines += 1;
      return line.slice(0, MAX_BUSY_PROCESS_LINE_CHARS);
    }
    return line;
  });

  let validCount = 0;
  for (const raw of patterns) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (validCount >= MAX_BUSY_PROCESS_PATTERNS) {
      invalidPatterns.push(trimmed);
      continue;
    }
    const re = compileSafeBusyProcessRegex(trimmed);
    if (!re) {
      invalidPatterns.push(trimmed);
      continue;
    }
    validCount += 1;
    if (scannedLines.some((line) => re.test(line))) {
      matches.push(trimmed);
    }
  }
  return { matches, invalidPatterns, truncatedLines };
}

export function matchBusyProcessPatterns(
  processArgsLines: readonly string[],
  patterns: readonly string[],
): string[] {
  return matchBusyProcessPatternsDetailed(processArgsLines, patterns).matches;
}

async function sampleBusyProcesses(
  patterns: readonly string[],
): Promise<{ ok: boolean; matches: string[]; invalidPatterns: string[]; truncatedLines: number }> {
  if (patterns.length === 0) {
    return { ok: true, matches: [], invalidPatterns: [], truncatedLines: 0 };
  }
  try {
    const res = await execCommand("/bin/ps", ["-Aww", "-o", "args="], { timeout: 2_500 });
    const lines = res.stdout
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && !l.includes("/bin/ps -Aww"));
    const { matches, invalidPatterns, truncatedLines } = matchBusyProcessPatternsDetailed(
      lines,
      patterns,
    );
    return { ok: true, matches, invalidPatterns, truncatedLines };
  } catch {
    return { ok: false, matches: [], invalidPatterns: [], truncatedLines: 0 };
  }
}

export interface ClusterStateEpochSource {
  readonly instanceId: string;
  currentEpoch(): number;
}

export class ClusterHealthCollector {
  private readonly defaultStateEpoch?: ClusterStateEpochSource;
  private localCache: {
    snapshot: HostHealthSnapshot;
    fetchedAtMs: number;
    stateEpoch?: number;
  } | null = null;
  private clusterCache: { status: ClusterStatusOutput; fetchedAtMs: number } | null = null;
  private inFlightCluster: Promise<ClusterStatusOutput> | null = null;
  private inFlightClusterGen = -1;
  private inFlightClusterEpoch: number | undefined = undefined;
  private localGen = 0;
  private clusterGen = 0;

  constructor(options?: { stateEpoch?: ClusterStateEpochSource }) {
    this.defaultStateEpoch = options?.stateEpoch;
  }

  private resolveStateEpoch(
    override?: ClusterStateEpochSource,
  ): ClusterStateEpochSource | undefined {
    return override ?? this.defaultStateEpoch;
  }

  peekClusterStatus(): ClusterStatusOutput | null {
    if (!this.clusterCache) return null;
    const expectedEpoch = this.defaultStateEpoch?.currentEpoch();
    if (expectedEpoch !== undefined && this.clusterCache.status.stateEpoch !== expectedEpoch) {
      return null;
    }
    return this.clusterCache.status;
  }

  peekClusterAgeMs(nowMs = Date.now()): number | null {
    if (!this.peekClusterStatus() || !this.clusterCache) return null;
    return Math.max(0, nowMs - this.clusterCache.fetchedAtMs);
  }

  isClusterStale(nowMs = Date.now()): boolean {
    if (!this.peekClusterStatus() || !this.clusterCache) return true;
    return nowMs - this.clusterCache.fetchedAtMs > CLUSTER_STATUS_TTL_MS;
  }

  invalidate(): void {
    this.localGen += 1;
    this.clusterGen += 1;
    this.localCache = null;
    this.clusterCache = null;
    this.inFlightCluster = null;
    this.inFlightClusterGen = -1;
    this.inFlightClusterEpoch = undefined;
  }

  async collectLocalHostHealth(params: {
    paseo: Paseo | null;
    config: SmartRouterConfig;
    usageCache: SmartRouterUsageCache;
    cooldownStore: CooldownStore;
    refresh?: boolean;
    nowMs?: number;
    stateEpoch?: ClusterStateEpochSource;
  }): Promise<HostHealthSnapshot> {
    const nowMs = params.nowMs ?? Date.now();
    const epochSource = this.resolveStateEpoch(params.stateEpoch);
    const expectedEpoch = epochSource?.currentEpoch();
    if (
      !params.refresh &&
      this.localCache &&
      nowMs - this.localCache.fetchedAtMs < LOCAL_HEALTH_TTL_MS &&
      (expectedEpoch === undefined || this.localCache.stateEpoch === expectedEpoch)
    ) {
      return this.localCache.snapshot;
    }

    const gen = ++this.localGen;
    const startEpoch = epochSource?.currentEpoch();
    const { paseo, config, usageCache, cooldownStore } = params;
    const clusterCfg = config.cluster;
    const cpuCores = Math.max(1, cpus().length);
    const load1m = Math.round((loadavg()[0] ?? 0) * 100) / 100;

    const [
      directory,
      cpuBusyPct,
      availableMemoryGiB,
      freeDiskGiB,
      busyProbe,
      runningAgents,
      hostProviders,
      knownProtected,
      cooldowns,
    ] = await Promise.all([
      paseo?.hosts.list().catch(() => null) ?? Promise.resolve(null),
      sampleCpuBusyPct(cpuCores, load1m),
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
      usageCache.getKnownProtectedProviders(),
      cooldownStore.listActive(nowMs),
    ]);
    const [knownCredits, metaList] = await Promise.all([
      usageCache.getKnownCreditsProviders(),
      usageCache.getProviderMeta(params.refresh === true),
    ]);

    const totalMemoryGiB = Math.round((totalmem() / GiB) * 10) / 10;
    const metaMap = buildProviderMetaMap(metaList);
    const usageSnapshot = usageCache.peekUsageSnapshot();
    const reports = usageSnapshot.reports;
    const snapshotFetchedAtMs = usageSnapshot.fetchedAtMs > 0 ? usageSnapshot.fetchedAtMs : null;
    const revokedCreditsProviders = usageCache.peekRevokedCreditsBurnProviders();
    const activeCooldownSet = new Set<string>();
    const cooledPoolsByProvider = new Map<string, Set<string>>();
    for (const c of cooldowns) {
      if (c.scope) continue;
      if (!c.modelPool) {
        activeCooldownSet.add(c.provider);
        continue;
      }
      let pools = cooledPoolsByProvider.get(c.provider);
      if (!pools) {
        pools = new Set<string>();
        cooledPoolsByProvider.set(c.provider, pools);
      }
      pools.add(c.modelPool);
    }
    for (const [providerId, pools] of cooledPoolsByProvider) {
      if (pools.has("gemini") && pools.has("3p")) {
        activeCooldownSet.add(providerId);
      }
    }

    const availableProviders: string[] = [];
    const families = new Set<ProviderBaseFamily>();
    const providerFamilies: Record<string, ProviderBaseFamily> = {};
    const disabledFamilies = [...clusterCfg.disabledFamilies];
    const metaUnavailable = usageCache.peekProviderMetaUnavailable();
    for (const providerId of hostProviders.availableProviders) {
      if (providerId === SMART_ROUTER_PROVIDER_ID) continue;
      if (hostProviders.disabledProviders.has(providerId)) continue;
      if (config.providerControls[providerId]?.paused) continue;
      if (activeCooldownSet.has(providerId)) continue;
      const meta = metaMap.get(providerId);
      // One model pool cannot establish the availability of the entire OMP launch.
      const matchingReports = reports.filter(r => r.sourceId === providerId && !isUltraReport(r));
      if (hasConflictingUsageReports(matchingReports)) continue;
      const report = matchingReports[0];
      const family = resolveKnownFamilyOrFailClosed(providerId, metaMap, metaUnavailable);
      if (family === null && disabledFamilies.length > 0) {
        continue;
      }
      const effectiveFamily = family ?? "other";
      if (isFamilyDisabled(effectiveFamily, disabledFamilies)) {
        continue;
      }
      if (
        meta?.authStatus === "unauthenticated" ||
        report?.authStatus === "unauthenticated" ||
        (meta?.isCustomProfile &&
          !meta.hasApiKeyEnv &&
          meta.authStatus !== "authenticated" &&
          report?.authStatus !== "authenticated" &&
          report?.status !== "available")
      ) {
        continue;
      }
      if (
        config.policy.excludeFreePlans &&
        effectiveFamily === "codex" &&
        !meta?.hasApiKeyEnv &&
        (knownProtected.has(providerId) ||
          matchingReports.some((r) => isProtectedPaidCreditsReport(r)))
      ) {
        continue;
      }
      // Exclude exhausted credits-protected Codex accounts from offload capacity unless
      // `allowCreditsBurn` is explicitly enabled AND verified positive credits remain (#1, #4, M13).
      const allowBurn = config.providerControls[providerId]?.allowCreditsBurn === true;
      if (
        effectiveFamily === "codex" &&
        !meta?.hasApiKeyEnv &&
        meta?.billingMode !== "metered" &&
        (allowBurn ||
          knownCredits.has(providerId) ||
          matchingReports.some((r) => hasPaidSubscriptionCredits(r)))
      ) {
        const readiness = evaluateUsageReadiness({
          provider: providerId,
          model: null,
          reports,
          nowMs,
          providerMeta: metaMap,
          weeklyCutoffPct: config.policy.weeklyCutoffPct,
          sessionCutoffPct: config.policy.sessionCutoffPct,
          excludeFreePlans: config.policy.excludeFreePlans,
          allowCreditsBurn: allowBurn,
          knownProtectedProviders: knownProtected,
          knownCreditsProviders: knownCredits,
          revokedCreditsProviders,
          snapshotFetchedAtMs,
        });
        if (readiness.status !== "ready") continue;
      }
      availableProviders.push(providerId);
      families.add(effectiveFamily);
      providerFamilies[providerId] = effectiveFamily;
    }

    let state: HostHealthSnapshot["state"] = "ready";
    const reasons: string[] = [];
    if (busyProbe.matches.length > 0) {
      state = "busy_process";
      const displayMatches = busyProbe.matches.map((m) => (m.length > 40 ? `${m.slice(0, 39)}…` : m));
      reasons.push(`繁忙进程占用（${displayMatches.join(", ")}）`);
    } else if (
      (clusterCfg.busyProcessPatterns.length > 0 &&
        (!busyProbe.ok || busyProbe.invalidPatterns.length > 0 || busyProbe.truncatedLines > 0)) ||
      (paseo !== null && runningAgents === null)
    ) {
      state = "degraded";
      if (!busyProbe.ok) reasons.push("进程巡检失败，暂不确认空闲");
      if (busyProbe.invalidPatterns.length > 0) {
        reasons.push(`含无效繁忙规则正则（${busyProbe.invalidPatterns.length} 条）`);
      }
      if (busyProbe.truncatedLines > 0) {
        reasons.push("部分进程命令行过长未能完整巡检");
      }
      if (paseo !== null && runningAgents === null) {
        reasons.push("运行中任务计数不可读");
      }
    } else {
      if (cpuBusyPct >= clusterCfg.maxCpuBusyPct) {
        state = "resource_pressure";
        reasons.push(`CPU 负载 ${cpuBusyPct}% ≥ ${clusterCfg.maxCpuBusyPct}%`);
      }
      if (availableMemoryGiB < clusterCfg.minAvailableMemoryGiB) {
        state = "resource_pressure";
        reasons.push(`可用内存约 ${availableMemoryGiB} GiB < ${clusterCfg.minAvailableMemoryGiB} GiB`);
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
      reason: truncateReason(reasons.length > 0 ? reasons.join(" · ") : "空闲可用"),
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
      busyProcessMatches: busyProbe.matches,
      availableProviders,
      availableFamilies: Array.from(families),
      nativeUnattendedModeGuard: config.policy.nativeUnattendedModeGuard === true,
      strictCreditsGuardVersion: STRICT_CREDITS_GUARD_VERSION,
      disabledFamilies,
      providerFamilies,
      eligibleForOffload: clusterCfg.enabled && state === "ready" && availableProviders.length > 0,
      telemetrySource: "smart_router_rpc",
    };

    const endEpoch = epochSource?.currentEpoch();
    if (gen === this.localGen && (startEpoch === undefined || endEpoch === startEpoch)) {
      this.localCache = { snapshot, fetchedAtMs: nowMs, stateEpoch: startEpoch };
    }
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
        disabledFamilies: [],
        providerFamilies: {},
        eligibleForOffload: false,
        telemetrySource: "offline",
      };
    }

    // Primary: call peer daemon's smart-router.host-health RPC over Paseo hosts.route
    try {
      const raw = await invokePluginRpc<unknown>({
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

    // Fallback: basic host API bounded by a single shared deadline with late-client disposal.
    const deadlineAt = Date.now() + REMOTE_HEALTH_TIMEOUT_MS;
    let timedOut = false;
    let remote: Paseo | null = null;
    try {
      const clientPromise = paseo.hosts.client(host.serverId).then((client) => {
        if (timedOut) {
          void client.dispose().catch(() => {});
          return null;
        }
        remote = client;
        return client;
      });
      const remainingConnect = Math.max(100, deadlineAt - Date.now());
      const connected = await Promise.race([
        clientPromise,
        new Promise<null>((resolve) =>
          setTimeout(() => {
            timedOut = true;
            resolve(null);
          }, remainingConnect),
        ),
      ]);
      if (!connected) {
        throw new Error("remote client timeout");
      }

      const remainingOps = Math.max(100, deadlineAt - Date.now());
      const opsResult = await Promise.race([
        Promise.all([
          connected.agents
            .list({ includeBackground: false, page: { limit: 100 } })
            .catch(() => null),
          connected.providers.snapshot().catch(() => null),
        ]),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), remainingOps)),
      ]);
      if (!opsResult) {
        throw new Error("remote fallback query timeout");
      }

      const [agentsRes, snapRes] = opsResult;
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
      const providerFamilies: Record<string, ProviderBaseFamily> = {};
      for (const p of snapRes?.entries ?? []) {
        const isReady = p.enabled !== false && p.status === "ready";
        if (isReady && p.provider !== SMART_ROUTER_PROVIDER_ID) {
          const family = resolveProviderBaseFamily(p.provider);
          availableProviders.push(p.provider);
          families.add(family);
          providerFamilies[p.provider] = family;
        }
      }
      return {
        serverId: host.serverId,
        label: host.label,
        isSelf: false,
        online: true,
        sampledAt: new Date(nowMs).toISOString(),
        state: "degraded",
        reason: "远程主机在线（未升级智能路由遥测，缺 CPU/繁忙进程读数）",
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
        disabledFamilies: [],
        providerFamilies,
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
        disabledFamilies: [],
        providerFamilies: {},
        eligibleForOffload: false,
        telemetrySource: "offline",
      };
    } finally {
      timedOut = true;
      if (remote) {
        const toDispose: Paseo = remote;
        void toDispose.dispose().catch(() => {});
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
    stateEpoch?: ClusterStateEpochSource;
  }): Promise<ClusterStatusOutput> {
    const nowMs = params.nowMs ?? Date.now();
    const epochSource = this.resolveStateEpoch(params.stateEpoch);
    const expectedEpoch = epochSource?.currentEpoch();
    if (
      !params.refresh &&
      this.clusterCache &&
      nowMs - this.clusterCache.fetchedAtMs < CLUSTER_STATUS_TTL_MS &&
      (expectedEpoch === undefined || this.clusterCache.status.stateEpoch === expectedEpoch)
    ) {
      return this.clusterCache.status;
    }
    if (
      !params.refresh &&
      this.inFlightCluster &&
      this.inFlightClusterGen === this.clusterGen &&
      (expectedEpoch === undefined || this.inFlightClusterEpoch === expectedEpoch)
    ) {
      return this.inFlightCluster;
    }

    const gen = ++this.clusterGen;
    const startEpoch = epochSource?.currentEpoch();
    let work: Promise<ClusterStatusOutput> | null = null;
    work = (async (): Promise<ClusterStatusOutput> => {
      const [localHealth, directory] = await Promise.all([
        this.collectLocalHostHealth({ ...params, stateEpoch: epochSource }),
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
      const endEpoch = epochSource?.currentEpoch();
      const epochStable = startEpoch === undefined || endEpoch === startEpoch;
      const status: ClusterStatusOutput = {
        generatedAt: new Date(nowMs).toISOString(),
        selfServerId,
        ...(epochSource
          ? {
              instanceId: epochSource.instanceId,
              stateEpoch: startEpoch ?? endEpoch,
            }
          : {}),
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

      // Reject stale out-of-order writes when a newer refresh or invalidation occurred in flight,
      // and never stamp a newer epoch onto a snapshot gathered across a mutation boundary.
      if (gen === this.clusterGen && epochStable) {
        this.clusterCache = { status, fetchedAtMs: nowMs };
      } else if (
        this.inFlightCluster &&
        this.inFlightCluster !== work &&
        (endEpoch === undefined || this.inFlightClusterEpoch === endEpoch)
      ) {
        return this.inFlightCluster;
      }
      return status;
    })();

    this.inFlightCluster = work;
    this.inFlightClusterGen = gen;
    this.inFlightClusterEpoch = startEpoch;
    try {
      return await work;
    } finally {
      if (this.inFlightCluster === work) {
        this.inFlightCluster = null;
        this.inFlightClusterGen = -1;
        this.inFlightClusterEpoch = undefined;
      }
    }
  }
}
