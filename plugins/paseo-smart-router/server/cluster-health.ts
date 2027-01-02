import { isUltraReport } from "../shared/omp-quota";
import { assessHostCapacity, freeSpaceGiB, probeResourceLocks, probeWorktree } from "./host-capacity";
import { readFile } from "node:fs/promises";
import { cpus, freemem, homedir, loadavg, platform, totalmem } from "node:os";
import { isAbsolute, join } from "node:path";
import { execCommand, type PluginHandlerContext } from "@getpaseo/plugin/server";
import {
  MAX_BUSY_PROCESS_PATTERNS,
  STRICT_CREDITS_GUARD_VERSION,
  compileSafeBusyProcessRegex,
  hostHealthSnapshotSchema,
  hostProjectsSnapshotSchema,
  recommendClusterHost,
  type ClusterStatusOutput,
  type HostHealthSnapshot,
  type HostProjectsSnapshot,
  type ReadySubscriptionPool,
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
  hasCodexCreditsExposure,
  hasConflictingUsageReports,
  hasPaidSubscriptionCredits,
  isFiveHourSessionWindow,
  isFreePlanReport,
  isProtectedPaidCreditsReport,
  isSparkQuotaWindow,
  isWeeklySubscriptionWindow,
} from "../shared/usage-types";
import type { CooldownStore } from "./cooldown-store";
import { invokePluginRpc, withHostClient } from "./host-rpc";
import { writeFileAtomicExclusive } from "./isolated-home-guard";
import { resolvePaseoHome } from "./paths";
import type { SmartRouterUsageCache } from "./usage-cache";

type Paseo = PluginHandlerContext["paseo"];

const CLUSTER_STATUS_TTL_MS = 18_000;
const REMOTE_HEALTH_TIMEOUT_MS = 4_500;
const REMOTE_PROJECTS_TIMEOUT_MS = 3_000;
export const CLUSTER_PROJECTS_CACHE_FILENAME = "cluster-projects.json";
export const CLUSTER_PROJECTS_TTL_MS = 24 * 3_600_000;
const CLUSTER_PROJECTS_FUTURE_SKEW_MS = 60_000;
const CPU_SAMPLE_DELAY_MS = 120;
const PLUGIN_ID = "paseo-smart-router";
const GiB = 1024 ** 3;
const MAX_REASON_CHARS = 240;
const MAX_HOST_PROJECTS = 256;
const MAX_HOST_PROJECT_ID_LENGTH = 128;
const MAX_HOST_PROJECT_ROOT_PATH_LENGTH = 1024;

function sanitizeHostProjectEntries(
  entries: readonly unknown[],
  extract: (rec: Record<string, unknown>) => { projectId: string; rootPath: string } | null,
): Array<{ projectId: string; rootPath: string }> {
  const seen = new Set<string>();
  const projects: Array<{ projectId: string; rootPath: string }> = [];
  for (const item of entries) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const extracted = extract(item as Record<string, unknown>);
    if (!extracted) continue;
    const { projectId, rootPath } = extracted;
    if (
      !projectId ||
      projectId.length > MAX_HOST_PROJECT_ID_LENGTH ||
      !rootPath ||
      rootPath.length > MAX_HOST_PROJECT_ROOT_PATH_LENGTH ||
      !isAbsolute(rootPath) ||
      seen.has(projectId)
    ) {
      continue;
    }
    seen.add(projectId);
    projects.push({ projectId, rootPath });
    if (projects.length >= MAX_HOST_PROJECTS) break;
  }
  return projects;
}

export async function readLocalHostProjectsSnapshot(
  serverId: string,
  nowMs = Date.now(),
  paseoHome = resolvePaseoHome(),
): Promise<HostProjectsSnapshot> {
  const sampledAt = new Date(nowMs).toISOString();
  const projectsPath = join(paseoHome, "projects", "projects.json");
  let raw: string;
  try {
    raw = await readFile(projectsPath, "utf8");
  } catch {
    return { serverId, sampledAt, projects: [] };
  }
  try {
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, "")) as unknown;
    const entries = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === "object" && Array.isArray((parsed as { projects?: unknown }).projects)
        ? (parsed as { projects: unknown[] }).projects
        : [];
    const projects = sanitizeHostProjectEntries(entries, (rec) => {
      if (rec.archivedAt) return null;
      const projectId =
        typeof rec.projectId === "string" && rec.projectId.trim()
          ? rec.projectId.trim()
          : typeof rec.id === "string" && rec.id.trim()
            ? rec.id.trim()
            : "";
      const rootPath = typeof rec.rootPath === "string" ? rec.rootPath.trim() : "";
      return { projectId, rootPath };
    });
    return { serverId, sampledAt, projects };
  } catch {
    return { serverId, sampledAt, projects: [] };
  }
}

interface PersistedClusterProjectsFile {
  readonly version: 1;
  readonly selfServerId: string;
  readonly updatedAt: string;
  readonly ttlMs: number;
  readonly hosts: Record<string, { readonly sampledAt: string; readonly projects: Record<string, string> }>;
}

const PROJECTS_CACHE_WRITE_CHAINS = new Map<string, Promise<void>>();
const SENSITIVE_WIRE_TOKEN_RE =
  /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}|\S+@\S+\.\S+|(?:~|\/(?:Users|home|Volumes|private|tmp|var|opt|etc|Applications))\/[^\s,;:)"'<>]+|[A-Za-z]:\\[^\s,;:)"'<>]+/gi;

function sanitizeWirePoolProvider(raw: string): string | null {
  const cleaned = raw.replace(SENSITIVE_WIRE_TOKEN_RE, "").trim();
  if (!cleaned || cleaned !== raw.trim()) return null;
  return cleaned.slice(0, 96);
}

function isFreshProjectsTimestamp(sampledAt: string, nowMs: number, maxTtlMs = CLUSTER_PROJECTS_TTL_MS): boolean {
  const ms = Date.parse(sampledAt);
  const ttl = Math.min(Math.max(1, maxTtlMs), CLUSTER_PROJECTS_TTL_MS);
  return (
    Number.isFinite(ms) &&
    ms <= nowMs + CLUSTER_PROJECTS_FUTURE_SKEW_MS &&
    nowMs - ms <= ttl
  );
}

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
        return Math.floor((bytes / GiB) * 10) / 10;
      }
    } catch {
    }
  }
  return Math.floor((freemem() / GiB) * 10) / 10;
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

async function sampleMemoryPressure(): Promise<boolean> {
  if (platform() !== "darwin") return false;
  try {
    const { stdout } = await execCommand("/usr/sbin/sysctl", ["-n", "kern.memorystatus_vm_pressure_level"], { timeout: 1500 });
    return Number(stdout) > 1;
  } catch {
    return false;
  }
}

const MAX_BUSY_PROCESS_LINE_CHARS = 4096;

export function matchBusyProcessPatternsDetailed(
  processArgsLines: readonly string[],
  patterns: readonly string[],
  matchedRows?: Set<number>,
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
    let matched = false;
    for (const [index, line] of scannedLines.entries()) {
      if (!re.test(line)) continue;
      matched = true;
      matchedRows?.add(index);
    }
    if (matched) matches.push(trimmed);
  }
  return { matches, invalidPatterns, truncatedLines };
}

export function matchBusyProcessPatterns(
  processArgsLines: readonly string[],
  patterns: readonly string[],
): string[] {
  return matchBusyProcessPatternsDetailed(processArgsLines, patterns).matches;
}

export function summarizeProcesses(stdout: string, patterns: readonly string[]) {
  const rows = [];
  const children = new Map<number, number[]>();
  for (const line of stdout.split("\n")) {
    const fields = /^\s*(\d+)\s+(\d+)\s+([\d.]+)\s+(\d+)\s+(.+)$/.exec(line);
    if (!fields || fields[5].includes("/bin/ps -Aww")) continue;
    const [, pid, ppid, cpu, rss, args] = fields;
    if (!Number.isFinite(Number(cpu))) continue;
    const index = rows.push({ pid: Number(pid), cpu: Number(cpu), rss: Number(rss), args }) - 1;
    const siblings = children.get(Number(ppid)) ?? [];
    siblings.push(index);
    children.set(Number(ppid), siblings);
  }
  const matched = new Set<number>();
  const result = matchBusyProcessPatternsDetailed(rows.map((r) => r.args), patterns, matched);
  if (!rows.length || result.invalidPatterns.length) {
    return { matches: result.matches, cpuCores: null, rssGiB: null };
  }
  let cpu = 0;
  let rss = 0;
  // A worker often just waits for its compiler. Nested matches must count each PID once.
  for (const index of matched) {
    const row = rows[index];
    cpu += row.cpu;
    rss += row.rss;
    for (const child of children.get(row.pid) ?? []) matched.add(child);
  }
  return { matches: result.matches, cpuCores: cpu / 100, rssGiB: rss / 1024 ** 2 };
}

async function sampleBusyProcesses(patterns: readonly string[]) {
  if (!patterns.length) return { matches: [], cpuCores: 0, rssGiB: 0 };
  try {
    const { stdout } = await execCommand("/bin/ps", ["-Aww", "-o", "pid=,ppid=,%cpu=,rss=,args="], {
      timeout: 2500, maxBuffer: 8 * 1024 ** 2,
    });
    return summarizeProcesses(stdout, patterns);
  } catch {
    return { matches: [], cpuCores: null, rssGiB: null };
  }
}

export interface ClusterStateEpochSource {
  readonly instanceId: string;
  currentEpoch(): number;
}

interface ClusterSample {
  paseo: Paseo;
  config: SmartRouterConfig;
  usageCache: SmartRouterUsageCache;
  cooldownStore: CooldownStore;
  refresh?: boolean;
  nowMs?: number;
  stateEpoch?: ClusterStateEpochSource;
}

export class ClusterHealthCollector {
  private readonly defaultStateEpoch?: ClusterStateEpochSource;
  private clusterCache: { status: ClusterStatusOutput; fetchedAtMs: number } | null = null;
  private inFlightCluster: Promise<ClusterStatusOutput> | null = null;
  private inFlightClusterGen = -1;
  private inFlightClusterEpoch: number | undefined = undefined;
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
    this.clusterGen += 1;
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
    homeOverride?: string;
    isPidAlive?: (pid: number) => boolean;
  }): Promise<HostHealthSnapshot> {
    const nowMs = params.nowMs ?? Date.now();
    const { paseo, config, usageCache, cooldownStore } = params;
    const clusterCfg = config.cluster;
    const cpuCores = Math.max(1, cpus().length);
    const load1m = Math.round((loadavg()[0] ?? 0) * 100) / 100;

    const [
      directory,
      cpuBusyPct,
      availableMemoryGiB,
      freeDiskGiB,
      worktree,
      memoryPressure,
      busyProbe,
      resourceLocks,
      runningAgents,
      hostProviders,
      knownProtected,
      cooldowns,
    ] = await Promise.all([
      paseo?.hosts.list().catch(() => null) ?? Promise.resolve(null),
      sampleCpuBusyPct(cpuCores, load1m),
      sampleAvailableMemoryGiB(),
      freeSpaceGiB(homedir()),
      probeWorktree(),
      sampleMemoryPressure(),
      sampleBusyProcesses(clusterCfg.busyProcessPatterns),
      probeResourceLocks(clusterCfg.resourceLocks, {
        nowMs,
        homeOverride: params.homeOverride,
        isPidAlive: params.isPidAlive,
      }),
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
    const readySubscriptionPools: ReadySubscriptionPool[] = [];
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

      // Publish path-free, email-free pure-subscription headroom so peer hosts see cross-host
      // free pools without leaking filesystem paths, emails, or paid/credits slots.
      if (
        (effectiveFamily === "claude" ||
          effectiveFamily === "codex" ||
          effectiveFamily === "better-paseo-antigravity") &&
        !meta?.hasApiKeyEnv &&
        meta?.billingMode !== "metered" &&
        !knownProtected.has(providerId) &&
        !knownCredits.has(providerId) &&
        !revokedCreditsProviders.has(providerId) &&
        report?.status === "available" &&
        !isFreePlanReport(report) &&
        !isProtectedPaidCreditsReport(report) &&
        !hasCodexCreditsExposure(report)
      ) {
        const safeProvider = sanitizeWirePoolProvider(providerId);
        const nonSpark = report.windows.filter((w) => !isSparkQuotaWindow(w));
        const readRem = (w: (typeof nonSpark)[number] | undefined): number | null => {
          if (!w) return null;
          if (typeof w.remainingPct === "number" && Number.isFinite(w.remainingPct)) {
            return Math.max(0, Math.min(100, Math.round(w.remainingPct * 10) / 10));
          }
          if (typeof w.usedPct === "number" && Number.isFinite(w.usedPct)) {
            return Math.max(0, Math.min(100, Math.round((100 - w.usedPct) * 10) / 10));
          }
          return null;
        };
        const weeklyWin = nonSpark.find((w) => isWeeklySubscriptionWindow(w));
        const sessionWin = nonSpark.find((w) => isFiveHourSessionWindow(w));
        const weeklyRem = readRem(weeklyWin);
        const sessionRem = readRem(sessionWin);
        const weeklyOk =
          weeklyRem === null || 100 - weeklyRem < Math.min(config.policy.weeklyCutoffPct, 95);
        const sessionOk =
          sessionRem === null || 100 - sessionRem < Math.min(config.policy.sessionCutoffPct, 95);
        if (safeProvider && (weeklyRem !== null || sessionRem !== null) && weeklyOk && sessionOk) {
          readySubscriptionPools.push({
            family: effectiveFamily,
            provider: safeProvider,
            weeklyRemainingPct: weeklyRem,
            sessionRemainingPct: sessionRem,
          });
        }
      }
    }

    const { state, reason, headroom } = assessHostCapacity(clusterCfg, {
      cpuCores, cpuBusyPct, availableMemoryGiB, freeDiskGiB, worktree, memoryPressure, runningAgents,
    }, busyProbe);

    return {
      serverId: directory?.self?.serverId ?? "local",
      label: directory?.self?.label ?? "Local Host",
      isSelf: true,
      online: true,
      sampledAt: new Date(nowMs).toISOString(),
      state,
      reason: truncateReason(reason),
      headroom,
      worktree,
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
      busyProcessMatches: busyProbe.matches,
      resourceLocks,
      availableProviders,
      availableFamilies: Array.from(families),
      readySubscriptionPools,
      nativeUnattendedModeGuard: config.policy.nativeUnattendedModeGuard === true,
      strictCreditsGuardVersion: STRICT_CREDITS_GUARD_VERSION,
      disabledFamilies,
      providerFamilies,
      eligibleForOffload: clusterCfg.enabled && state === "ready" && availableProviders.length > 0,
      telemetrySource: "smart_router_rpc",
    };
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
        busyProcessMatches: [],
        resourceLocks: [],
        availableProviders: [],
        availableFamilies: [],
        readySubscriptionPools: [],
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
          ...(!parsed.data.worktree && parsed.data.state === "ready" ? {
            state: "degraded" as const,
            eligibleForOffload: false,
            reason: "远程主机未报告工作树状态，请更新智能路由",
          } : {}),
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
        busyProcessMatches: [],
        resourceLocks: [],
        availableProviders,
        availableFamilies: Array.from(families),
        readySubscriptionPools: [],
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
        busyProcessMatches: [],
        resourceLocks: [],
        availableProviders: [],
        availableFamilies: [],
        readySubscriptionPools: [],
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

  // A tool snapshot must not publish to the shared cache or synchronize project directories.
  async sampleHosts(params: ClusterSample & { nowMs: number }) {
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
          nowMs: params.nowMs,
        }),
      ),
    );

    const hosts: HostHealthSnapshot[] = [localHealth, ...peerSnapshots];
    return { selfServerId, peers, hosts };
  }

  async collectClusterStatus(params: ClusterSample): Promise<ClusterStatusOutput> {
    const nowMs = params.nowMs ?? Date.now();
    const epochSource = this.resolveStateEpoch(params.stateEpoch);
    const expectedEpoch = epochSource?.currentEpoch();
    // Only the passive summary can reuse a completed snapshot. A disk may detach between calls.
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
      const { selfServerId, peers, hosts } = await this.sampleHosts({ ...params, nowMs, stateEpoch: epochSource });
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
        if (selfServerId && selfServerId !== "local") {
          void this.syncClusterProjectsCache({
            selfServerId,
            peers: peers
              .filter((p) => p.enabled !== false && p.status === "online" && Boolean(p.serverId))
              .map((p) => ({ serverId: p.serverId! })),
            nowMs,
            expectedEpoch: startEpoch,
            epochSource,
          }).catch(() => {});
        }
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

  /**
   * Synchronizes per-host `(projectId -> rootPath)` maps via Paseo's native host-scoped
   * `listProjects()` channel into a `0600` local plugin-data cache, keeping filesystem
   * paths strictly out of `HostHealthSnapshot` and public agent summaries.
   */
  async syncClusterProjectsCache(params: {
    selfServerId: string;
    peers: readonly { serverId: string }[];
    nowMs?: number;
    paseoHome?: string;
    expectedEpoch?: number;
    epochSource?: ClusterStateEpochSource;
    fetchPeerProjects?: (serverId: string) => Promise<unknown>;
  }): Promise<void> {
    const nowMs = params.nowMs ?? Date.now();
    const paseoHome = params.paseoHome ?? resolvePaseoHome();
    const cachePath = join(paseoHome, "plugin-data", PLUGIN_ID, CLUSTER_PROJECTS_CACHE_FILENAME);
    const localSnap = await readLocalHostProjectsSnapshot(params.selfServerId, nowMs, paseoHome);
    const fetchPeer =
      params.fetchPeerProjects ??
      (async (serverId: string): Promise<HostProjectsSnapshot> => {
        const res = await withHostClient(serverId, REMOTE_PROJECTS_TIMEOUT_MS, (client) =>
          client.listProjects(),
        );
        if (!res || !Array.isArray(res.projects)) {
          throw new Error("Invalid remote listProjects response");
        }
        const projects = sanitizeHostProjectEntries(res.projects, (rec) => {
          if (rec.archivedAt) return null;
          const projectId = typeof rec.projectId === "string" ? rec.projectId.trim() : "";
          const rootPath = typeof rec.projectRootPath === "string" ? rec.projectRootPath.trim() : "";
          return { projectId, rootPath };
        });
        return {
          serverId,
          sampledAt: new Date(nowMs).toISOString(),
          projects,
        };
      });

    const fetchedPeers = new Map<string, HostProjectsSnapshot>();
    await Promise.all(
      params.peers.map(async (peer) => {
        try {
          const raw = await fetchPeer(peer.serverId);
          const parsed = hostProjectsSnapshotSchema.safeParse(raw);
          if (
            !parsed.success ||
            parsed.data.serverId !== peer.serverId ||
            !isFreshProjectsTimestamp(parsed.data.sampledAt, nowMs)
          ) {
            return;
          }
          fetchedPeers.set(peer.serverId, parsed.data);
        } catch {
          // Peer offline or running older smart-router without host-projects RPC.
        }
      }),
    );

    const toRecord = (snap: HostProjectsSnapshot): Record<string, string> => {
      const out: Record<string, string> = {};
      for (const entry of snap.projects) {
        if (entry.projectId && isAbsolute(entry.rootPath)) {
          out[entry.projectId] = entry.rootPath;
        }
      }
      return out;
    };

    // Serialize commits per cache path and reject older samples so concurrent syncs never roll back paths.
    const commit = async () => {
      if (
        params.expectedEpoch !== undefined &&
        params.epochSource &&
        params.epochSource.currentEpoch() !== params.expectedEpoch
      ) {
        return;
      }
      const existingHosts: Record<
        string,
        { readonly sampledAt: string; readonly projects: Record<string, string> }
      > = {};
      const allowedHostIds = new Set<string>([
        params.selfServerId,
        ...params.peers.map((p) => p.serverId),
      ]);
      try {
        const raw = await readFile(cachePath, "utf8");
        const parsed = JSON.parse(raw) as Partial<PersistedClusterProjectsFile>;
        if (
          parsed?.version === 1 &&
          parsed.selfServerId === params.selfServerId &&
          parsed.hosts &&
          typeof parsed.hosts === "object" &&
          !Array.isArray(parsed.hosts)
        ) {
          const existingTtl =
            typeof parsed.ttlMs === "number" && Number.isFinite(parsed.ttlMs) && parsed.ttlMs > 0
              ? Math.min(parsed.ttlMs, CLUSTER_PROJECTS_TTL_MS)
              : CLUSTER_PROJECTS_TTL_MS;
          for (const [hostId, entry] of Object.entries(parsed.hosts)) {
            if (!allowedHostIds.has(hostId)) continue;
            if (
              !entry ||
              typeof entry !== "object" ||
              typeof entry.sampledAt !== "string" ||
              !isFreshProjectsTimestamp(entry.sampledAt, nowMs, existingTtl) ||
              !entry.projects ||
              typeof entry.projects !== "object" ||
              Array.isArray(entry.projects)
            ) {
              continue;
            }
            const cleanProjects: Record<string, string> = {};
            for (const [pid, rpath] of Object.entries(entry.projects)) {
              const cleanPath = typeof rpath === "string" ? rpath.trim() : "";
              if (
                pid.length > 0 &&
                pid.length <= MAX_HOST_PROJECT_ID_LENGTH &&
                cleanPath.length > 0 &&
                cleanPath.length <= MAX_HOST_PROJECT_ROOT_PATH_LENGTH &&
                isAbsolute(cleanPath)
              ) {
                cleanProjects[pid] = cleanPath;
              }
            }
            existingHosts[hostId] = { sampledAt: entry.sampledAt, projects: cleanProjects };
          }
        }
      } catch {
        // Missing or corrupt cache starts fresh.
      }

      const mergeIfNewer = (hostId: string, snap: HostProjectsSnapshot) => {
        const prevMs = existingHosts[hostId] ? Date.parse(existingHosts[hostId]!.sampledAt) : Number.NEGATIVE_INFINITY;
        const nextMs = Date.parse(snap.sampledAt);
        if (Number.isFinite(prevMs) && Number.isFinite(nextMs) && nextMs < prevMs) return;
        existingHosts[hostId] = {
          sampledAt: snap.sampledAt,
          projects: toRecord(snap),
        };
      };

      mergeIfNewer(params.selfServerId, localSnap);
      for (const [peerId, snap] of fetchedPeers.entries()) {
        mergeIfNewer(peerId, snap);
      }

      const payload: PersistedClusterProjectsFile = {
        version: 1,
        selfServerId: params.selfServerId,
        updatedAt: new Date(nowMs).toISOString(),
        ttlMs: CLUSTER_PROJECTS_TTL_MS,
        hosts: existingHosts,
      };
      await writeFileAtomicExclusive(cachePath, `${JSON.stringify(payload, null, 2)}\n`, 0o600);
    };

    const prev = PROJECTS_CACHE_WRITE_CHAINS.get(cachePath) ?? Promise.resolve();
    const next = prev.then(commit, commit);
    const tail = next.then(
      () => {
        if (PROJECTS_CACHE_WRITE_CHAINS.get(cachePath) === tail) {
          PROJECTS_CACHE_WRITE_CHAINS.delete(cachePath);
        }
      },
      () => {
        if (PROJECTS_CACHE_WRITE_CHAINS.get(cachePath) === tail) {
          PROJECTS_CACHE_WRITE_CHAINS.delete(cachePath);
        }
      },
    );
    PROJECTS_CACHE_WRITE_CHAINS.set(cachePath, tail);
    await next;
  }
}
