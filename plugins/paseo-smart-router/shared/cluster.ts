import { z } from "zod";
import {
  inferBaseFamilyFromId,
  providerBaseFamilySchema,
  type ProviderBaseFamily,
} from "./provider-family";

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

export const readySubscriptionPoolSchema = z.object({
  family: providerBaseFamilySchema,
  provider: z.string().min(1).max(96),
  weeklyRemainingPct: z.number().min(0).max(100).nullable().default(null),
  sessionRemainingPct: z.number().min(0).max(100).nullable().default(null),
});

export type ReadySubscriptionPool = z.output<typeof readySubscriptionPoolSchema>;

export const hostProjectEntrySchema = z.object({
  projectId: z.string().min(1).max(128),
  rootPath: z.string().min(1).max(1024),
});

export const hostProjectsSnapshotSchema = z.object({
  serverId: z.string().min(1).max(128),
  sampledAt: z.string().min(1).max(64),
  projects: z.array(hostProjectEntrySchema).max(256),
});

export type HostProjectsSnapshot = z.output<typeof hostProjectsSnapshotSchema>;

// v4 enforces the unified fail-closed expiring_free contract (mandatory valid expiry + account binding).
export const STRICT_CREDITS_GUARD_VERSION = 4;

export const MAX_RESOURCE_LOCKS = 16;
export const RESOURCE_LOCK_NAME_RE = /^[\p{L}\p{N}][\p{L}\p{N}._: -]*$/u;
const SENSITIVE_LOCK_NAME_RE =
  /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}|\S+@\S+\.\S+|[/\\~]/i;

export function sanitizeResourceLockName(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 64) return null;
  if (SENSITIVE_LOCK_NAME_RE.test(trimmed)) return null;
  if (!RESOURCE_LOCK_NAME_RE.test(trimmed)) return null;
  return trimmed;
}

export const resourceLockStateSchema = z.enum(["busy", "idle", "unreadable"]);
export type ResourceLockState = z.output<typeof resourceLockStateSchema>;

export const resourceLockStatusSchema = z.object({
  name: z.string().min(1).max(64),
  state: resourceLockStateSchema,
  ageSeconds: z.number().int().min(0).nullable().default(null),
});
export type ResourceLockStatus = z.output<typeof resourceLockStatusSchema>;

function sanitizeWireResourceLocks(raw: unknown): ResourceLockStatus[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: ResourceLockStatus[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const name = typeof rec.name === "string" ? sanitizeResourceLockName(rec.name) : null;
    const state =
      rec.state === "busy" || rec.state === "idle" || rec.state === "unreadable"
        ? rec.state
        : null;
    if (!name || !state || seen.has(name)) continue;
    seen.add(name);
    const rawAge = rec.ageSeconds;
    const ageSeconds =
      state === "busy" &&
      typeof rawAge === "number" &&
      Number.isInteger(rawAge) &&
      rawAge >= 0
        ? rawAge
        : null;
    out.push({ name, state, ageSeconds });
    if (out.length >= MAX_RESOURCE_LOCKS) break;
  }
  return out;
}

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
  /** Deprecated and ignored at runtime; retained optional for mixed-version RPC parsing. */
  maxRunningAgents: z.number().int().min(1).optional(),
  worktree: z.object({
    status: z.enum(["ready", "unmounted", "not_writable", "unavailable", "timeout"]),
    freeDiskGiB: z.number().nonnegative().nullable(),
  }).optional(),
  headroom: z.object({
    cpuCores: z.number().nonnegative(),
    memoryGiB: z.number().nonnegative(),
    processCpuCores: z.number().nonnegative().nullable(),
    processRssGiB: z.number().nonnegative().nullable(),
  }).optional(),
  busyProcessMatches: z.array(z.string().max(120)).default([]),
  resourceLocks: z
    .preprocess(sanitizeWireResourceLocks, z.array(resourceLockStatusSchema).max(MAX_RESOURCE_LOCKS))
    .default([]),
  availableProviders: z.array(z.string().max(96)).default([]),
  availableFamilies: z.array(providerBaseFamilySchema).default([]),
  readySubscriptionPools: z.array(readySubscriptionPoolSchema).default([]),
  nativeUnattendedModeGuard: z.boolean().optional(),
  strictCreditsGuardVersion: z.number().int().min(1).optional(),
  disabledFamilies: z.array(providerBaseFamilySchema).default([]),
  providerFamilies: z.record(z.string(), providerBaseFamilySchema).default({}),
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
  instanceId: z.string().min(1).max(64).optional(),
  stateEpoch: z.number().int().min(0).optional(),
  hosts: z.array(hostHealthSnapshotSchema),
  recommendations: z.object({
    heavyNonClaude: clusterRecommendationSchema,
    lightweight: clusterRecommendationSchema,
    claudeOnly: clusterRecommendationSchema,
  }),
});

export type ClusterStatusOutput = z.output<typeof clusterStatusOutputSchema>;

export const MAX_BUSY_PROCESS_PATTERNS = 16;
export const MAX_BUSY_PROCESS_PATTERN_LENGTH = 120;
const MAX_BUSY_PROCESS_QUANTIFIER_BOUND = 32;
const MAX_BUSY_PROCESS_UNBOUNDED_WILDCARDS = 3;

interface RegexQuantifierInfo {
  nextPos: number;
  unbounded: boolean;
  maxRepeat: number;
  tooLarge: boolean;
}

function readRegexQuantifier(pattern: string, pos: number): RegexQuantifierInfo | null {
  const ch = pattern[pos];
  if (ch === "+" || ch === "*") {
    let nextPos = pos + 1;
    if (pattern[nextPos] === "?") nextPos += 1;
    return { nextPos, unbounded: true, maxRepeat: Number.POSITIVE_INFINITY, tooLarge: false };
  }
  if (ch === "?") {
    let nextPos = pos + 1;
    if (pattern[nextPos] === "?") nextPos += 1;
    return { nextPos, unbounded: false, maxRepeat: 1, tooLarge: false };
  }
  if (ch === "{") {
    const match = /^\{(\d+)(?:,(\d*))?\}/.exec(pattern.slice(pos));
    if (!match) return null;
    const min = Number(match[1]);
    const hasComma = match[0].includes(",");
    const maxRaw = match[2];
    const unbounded = hasComma && (!maxRaw || maxRaw.length === 0);
    const max = unbounded ? Number.POSITIVE_INFINITY : hasComma ? Number(maxRaw) : min;
    let nextPos = pos + match[0].length;
    if (pattern[nextPos] === "?") nextPos += 1;
    const tooLarge =
      min > MAX_BUSY_PROCESS_QUANTIFIER_BOUND ||
      (!unbounded && max > MAX_BUSY_PROCESS_QUANTIFIER_BOUND);
    return { nextPos, unbounded, maxRepeat: max, tooLarge };
  }
  return null;
}

/**
 * Static safety screen blocking catastrophic-backtracking regex constructs (nested quantifiers,
 * quantified alternations, backreferences, excessive repetition bounds, and stacked unbounded
 * wildcards) while permitting practical process filters such as `Runner\\.Worker`,
 * `build[0-9]{1,3}`, and `(xcodebuild|swiftc).*release`.
 */
export function isUnsafeBusyProcessRegex(pattern: string): boolean {
  if (!pattern || pattern.length > MAX_BUSY_PROCESS_PATTERN_LENGTH) return true;

  interface GroupFrame {
    hasInnerQuantifier: boolean;
    hasAlternation: boolean;
  }
  const stack: GroupFrame[] = [];
  let inCharClass = false;
  let unboundedWildcards = 0;
  let lastUnboundedToken: string | null = null;

  for (let i = 0; i < pattern.length; ) {
    const ch = pattern[i]!;
    if (inCharClass) {
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === "]") {
        inCharClass = false;
        const q = readRegexQuantifier(pattern, i + 1);
        if (q) {
          if (q.tooLarge) return true;
          if (q.unbounded || q.maxRepeat > 1) {
            for (const frame of stack) frame.hasInnerQuantifier = true;
          }
          lastUnboundedToken = q.unbounded ? "class" : null;
          i = q.nextPos;
          continue;
        }
        lastUnboundedToken = null;
      }
      i += 1;
      continue;
    }

    if (ch === "\\") {
      const next = pattern[i + 1];
      if (!next) return true;
      // Reject numbered and named backreferences (classic exponential backtracking vector).
      if (/[1-9]/.test(next) || next === "k") return true;
      const isWildcardEscape =
        next === "s" || next === "S" || next === "w" || next === "W" || next === "d" || next === "D";
      const q = readRegexQuantifier(pattern, i + 2);
      if (q) {
        if (q.tooLarge) return true;
        if (q.unbounded || q.maxRepeat > 1) {
          for (const frame of stack) frame.hasInnerQuantifier = true;
        }
        if (q.unbounded) {
          if (isWildcardEscape) unboundedWildcards += 1;
          if (unboundedWildcards > MAX_BUSY_PROCESS_UNBOUNDED_WILDCARDS) return true;
          const tok = `\\${next}`;
          if (isWildcardEscape && (lastUnboundedToken === "." || lastUnboundedToken === tok)) {
            return true;
          }
          lastUnboundedToken = tok;
        } else {
          lastUnboundedToken = null;
        }
        i = q.nextPos;
        continue;
      }
      lastUnboundedToken = null;
      i += 2;
      continue;
    }

    if (ch === "[") {
      inCharClass = true;
      i += 1;
      continue;
    }

    if (ch === "(") {
      stack.push({ hasInnerQuantifier: false, hasAlternation: false });
      lastUnboundedToken = null;
      if (pattern[i + 1] === "?") {
        const rest = pattern.slice(i + 2);
        if (rest.startsWith(":") || rest.startsWith("=") || rest.startsWith("!")) {
          i += 3;
          continue;
        }
        if (rest.startsWith("<=") || rest.startsWith("<!")) {
          i += 4;
          continue;
        }
      }
      i += 1;
      continue;
    }

    if (ch === ")") {
      const closed = stack.pop();
      if (!closed) return true;
      const q = readRegexQuantifier(pattern, i + 1);
      if (q) {
        if (q.tooLarge) return true;
        const repeatsGroup = q.unbounded || q.maxRepeat > 1;
        if (repeatsGroup) {
          if (closed.hasInnerQuantifier || closed.hasAlternation) return true;
          for (const frame of stack) frame.hasInnerQuantifier = true;
        }
        lastUnboundedToken = q.unbounded ? "group" : null;
        i = q.nextPos;
        continue;
      }
      if (closed.hasInnerQuantifier) {
        for (const frame of stack) frame.hasInnerQuantifier = true;
      }
      lastUnboundedToken = null;
      i += 1;
      continue;
    }

    if (ch === "|") {
      if (stack.length > 0) {
        stack[stack.length - 1]!.hasAlternation = true;
      }
      lastUnboundedToken = null;
      i += 1;
      continue;
    }

    const q = readRegexQuantifier(pattern, i + 1);
    if (q) {
      if (q.tooLarge) return true;
      if (q.unbounded || q.maxRepeat > 1) {
        for (const frame of stack) frame.hasInnerQuantifier = true;
      }
      if (q.unbounded) {
        if (ch === ".") {
          unboundedWildcards += 1;
          if (unboundedWildcards > MAX_BUSY_PROCESS_UNBOUNDED_WILDCARDS) return true;
          if (lastUnboundedToken === ".") return true;
        }
        lastUnboundedToken = ch;
      } else {
        lastUnboundedToken = null;
      }
      i = q.nextPos;
      continue;
    }

    lastUnboundedToken = null;
    i += 1;
  }

  return inCharClass || stack.length > 0;
}

export function compileSafeBusyProcessRegex(pattern: string): RegExp | null {
  const trimmed = pattern.trim();
  if (!trimmed || trimmed.length > MAX_BUSY_PROCESS_PATTERN_LENGTH) return null;
  if (isUnsafeBusyProcessRegex(trimmed)) return null;
  try {
    return new RegExp(trimmed, "i");
  } catch {
    return null;
  }
}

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
    if (patterns.length >= MAX_BUSY_PROCESS_PATTERNS || !compileSafeBusyProcessRegex(trimmed)) {
      invalid.push(trimmed);
      continue;
    }
    patterns.push(trimmed);
  }
  return { patterns, invalid };
}

const MAX_RECOMMENDATION_REASON_CHARS = 280;

function truncateRecommendationReason(text: string): string {
  if (text.length <= MAX_RECOMMENDATION_REASON_CHARS) return text;
  return `${text.slice(0, MAX_RECOMMENDATION_REASON_CHARS - 1)}…`;
}

function resolveHostProviderFamily(
  host: HostHealthSnapshot,
  providerId: string,
): ProviderBaseFamily {
  return host.providerFamilies?.[providerId] ?? inferBaseFamilyFromId(providerId);
}

function isHostFamilyDisabled(host: HostHealthSnapshot, family: ProviderBaseFamily): boolean {
  return Array.isArray(host.disabledFamilies) && host.disabledFamilies.includes(family);
}

function isHostReady(host: HostHealthSnapshot): boolean {
  return host.online && host.state === "ready" && (!host.worktree || host.worktree.status === "ready");
}

function hostHasAnyAllowedProvider(host: HostHealthSnapshot): boolean {
  if (host.availableProviders.length > 0) {
    return host.availableProviders.some(
      (providerId) => !isHostFamilyDisabled(host, resolveHostProviderFamily(host, providerId)),
    );
  }
  return host.availableFamilies.some((family) => !isHostFamilyDisabled(host, family));
}

function hostHasNonClaudeCapability(host: HostHealthSnapshot): boolean {
  if (host.availableProviders.length > 0) {
    return host.availableProviders.some((providerId) => {
      const family = resolveHostProviderFamily(host, providerId);
      return family !== "claude" && !isHostFamilyDisabled(host, family);
    });
  }
  return host.availableFamilies.some(
    (family) => family !== "claude" && !isHostFamilyDisabled(host, family),
  );
}

function hostSupportsRequirement(
  host: HostHealthSnapshot,
  requiredBaseFamily?: ProviderBaseFamily | null,
  requiredProvider?: string | null,
): boolean {
  if (requiredProvider) {
    if (!host.availableProviders.includes(requiredProvider)) {
      return false;
    }
    const providerFamily = resolveHostProviderFamily(host, requiredProvider);
    if (isHostFamilyDisabled(host, providerFamily)) {
      return false;
    }
    if (requiredBaseFamily && providerFamily !== requiredBaseFamily) {
      return false;
    }
  }
  if (requiredBaseFamily) {
    if (isHostFamilyDisabled(host, requiredBaseFamily)) {
      return false;
    }
    if (!host.availableFamilies.includes(requiredBaseFamily)) {
      return false;
    }
  }
  return true;
}

function formatCompactHostIssue(host: HostHealthSnapshot): string {
  const shortLabel = host.label.length > 36 ? `${host.label.slice(0, 35)}…` : host.label;
  const rawReason = host.online ? host.reason || host.state : "离线";
  const shortReason = rawReason.length > 72 ? `${rawReason.slice(0, 71)}…` : rawReason;
  return `${shortLabel}（${shortReason}）`;
}

function unavailableRecommendation(
  workload: ClusterWorkload,
  reason: string,
): ClusterRecommendation {
  return {
    workload,
    recommendedServerId: null,
    recommendedLabel: null,
    fallbackToSelf: false,
    reason: truncateRecommendationReason(reason),
  };
}

function summarizeNonReadyReason(params: {
  nonReadyMatching: readonly HostHealthSnapshot[];
  disabledByPolicy: readonly HostHealthSnapshot[];
  requirementLabel?: string | null;
  emptyFallback: string;
}): string {
  const { nonReadyMatching, disabledByPolicy, requirementLabel, emptyFallback } = params;
  if (nonReadyMatching.length > 0) {
    const details = nonReadyMatching.slice(0, 3).map(formatCompactHostIssue).join("、");
    const suffix = nonReadyMatching.length > 3 ? `等 ${nonReadyMatching.length} 台主机` : "";
    const reqNote = requirementLabel ? `支持 ${requirementLabel} 的` : "";
    return `${reqNote}在线主机当前均非空闲可用：${details}${suffix}`;
  }
  if (disabledByPolicy.length > 0 && requirementLabel) {
    const labels = disabledByPolicy
      .slice(0, 3)
      .map((h) => (h.label.length > 36 ? `${h.label.slice(0, 35)}…` : h.label))
      .join("、");
    return `${labels} 已按主机策略禁用 ${requirementLabel}，当前无可用主机`;
  }
  return emptyFallback;
}

function compareCapacity(a: HostHealthSnapshot, b: HostHealthSnapshot): number {
  const capacity = (host: HostHealthSnapshot) => host.headroom
    ? host.headroom.cpuCores * host.headroom.memoryGiB
    : (host.cpuCores ?? 0) * (1 - (host.cpuBusyPct ?? 100) / 100) * (host.availableMemoryGiB ?? 0);
  return capacity(b) - capacity(a) || (a.runningAgents ?? 0) - (b.runningAgents ?? 0);
}

export function recommendClusterHost(input: {
  hosts: readonly HostHealthSnapshot[];
  selfServerId: string | null;
  workload: ClusterWorkload;
  requiredBaseFamily?: ProviderBaseFamily | null;
  requiredProvider?: string | null;
}): ClusterRecommendation {
  const { hosts, selfServerId, workload, requiredBaseFamily, requiredProvider } = input;
  const selfHost =
    hosts.find((h) => h.isSelf || (selfServerId && h.serverId === selfServerId)) ??
    hosts[0] ??
    null;
  const onlineHosts = hosts.filter((h) => h.online);
  const requirementLabel = requiredProvider ?? requiredBaseFamily ?? null;

  if (workload === "claude_only") {
    if (requiredBaseFamily && requiredBaseFamily !== "claude") {
      return unavailableRecommendation(
        workload,
        `要求冲突：claude_only 任务不能指定非 Claude 引擎族（${requiredBaseFamily}）`,
      );
    }
    if (requiredProvider) {
      const anyMatchesClaude = onlineHosts.some(
        (h) =>
          h.availableProviders.includes(requiredProvider) &&
          resolveHostProviderFamily(h, requiredProvider) === "claude",
      );
      if (!anyMatchesClaude && inferBaseFamilyFromId(requiredProvider) !== "claude") {
        return unavailableRecommendation(
          workload,
          `要求冲突：claude_only 任务不能指定非 Claude 引擎（${requiredProvider}）`,
        );
      }
    }

    const claudeMatching = onlineHosts.filter((h) =>
      hostSupportsRequirement(h, "claude", requiredProvider),
    );
    const claudeReady = claudeMatching
      .filter(isHostReady)
      .sort(compareCapacity);
    const chosen = claudeReady.find((h) => h.isSelf) ?? claudeReady[0] ?? null;

    if (!chosen) {
      const disabledByPolicy = onlineHosts.filter((h) => isHostFamilyDisabled(h, "claude"));
      return unavailableRecommendation(
        workload,
        summarizeNonReadyReason({
          nonReadyMatching: claudeMatching.filter((h) => !isHostReady(h)),
          disabledByPolicy,
          requirementLabel: requiredProvider ?? "claude",
          emptyFallback: "未检测到支持 Claude 的空闲在线主机",
        }),
      );
    }
    return {
      workload,
      recommendedServerId: chosen.serverId,
      recommendedLabel: chosen.label,
      fallbackToSelf: chosen.isSelf,
      reason: truncateRecommendationReason(
        claudeReady.length > 1
          ? `优先选用空闲 Claude 主机 ${chosen.label}`
          : `Claude 仅在 ${chosen.label} 空闲可用，固定落在该主机`,
      ),
    };
  }

  if (workload === "heavy_non_claude") {
    if (requiredBaseFamily === "claude") {
      return unavailableRecommendation(
        workload,
        "要求冲突：heavy_non_claude 任务不能指定 Claude 引擎族，请改用 claude_only",
      );
    }
    if (requiredProvider) {
      const resolvesOnlyClaude =
        onlineHosts.some(
          (h) =>
            h.availableProviders.includes(requiredProvider) &&
            resolveHostProviderFamily(h, requiredProvider) === "claude",
        ) || inferBaseFamilyFromId(requiredProvider) === "claude";
      if (resolvesOnlyClaude) {
        return unavailableRecommendation(
          workload,
          `要求冲突：heavy_non_claude 任务不能指定 Claude 引擎（${requiredProvider}），请改用 claude_only`,
        );
      }
    }
  }

  const hasExplicitRequirement = Boolean(requiredBaseFamily || requiredProvider);
  const matchingOnline = onlineHosts.filter((h) => {
    if (!hostSupportsRequirement(h, requiredBaseFamily, requiredProvider)) {
      return false;
    }
    if (!hasExplicitRequirement) {
      return workload === "heavy_non_claude"
        ? hostHasNonClaudeCapability(h)
        : hostHasAnyAllowedProvider(h);
    }
    return true;
  });
  const matchingReady = matchingOnline.filter(isHostReady);
  const matchingNonReady = matchingOnline.filter((h) => !isHostReady(h));
  const disabledByPolicy =
    requiredBaseFamily || requiredProvider
      ? onlineHosts.filter((h) => {
          const family =
            requiredBaseFamily ??
            (requiredProvider ? resolveHostProviderFamily(h, requiredProvider) : null);
          return family ? isHostFamilyDisabled(h, family) : false;
        })
      : [];

  if (workload === "lightweight") {
    const interactiveReady =
      matchingReady.find((h) => h.isSelf) ??
      matchingReady.find((h) => h.hostRole === "interactive");
    if (interactiveReady) {
      return {
        workload,
        recommendedServerId: interactiveReady.serverId,
        recommendedLabel: interactiveReady.label,
        fallbackToSelf: interactiveReady.isSelf,
        reason: truncateRecommendationReason(
          `轻量任务优先留在空闲交互主机 ${interactiveReady.label}`,
        ),
      };
    }
    const readyPeer = matchingReady.slice().sort(compareCapacity)[0];
    if (readyPeer) {
      return {
        workload,
        recommendedServerId: readyPeer.serverId,
        recommendedLabel: readyPeer.label,
        fallbackToSelf: readyPeer.isSelf,
        reason: truncateRecommendationReason(
          `当前主机非空闲，轻量任务可分流至空闲主机 ${readyPeer.label}`,
        ),
      };
    }
    return unavailableRecommendation(
      workload,
      summarizeNonReadyReason({
        nonReadyMatching: matchingNonReady,
        disabledByPolicy,
        requirementLabel,
        emptyFallback: hasExplicitRequirement
          ? `当前无空闲在线主机满足引擎要求（${requirementLabel}）`
          : "当前无空闲可用主机",
      }),
    );
  }

  // heavy_non_claude: prefer a ready offload-eligible compute peer, then any ready offload peer,
  // then a ready selfHost; never fall back to a busy/pressured/degraded/offline host.
  const readyCompute = matchingReady
    .filter((h) => h.eligibleForOffload && (h.preferredForHeavy || h.hostRole === "compute"))
    .sort(compareCapacity);

  if (readyCompute.length > 0) {
    const target = readyCompute[0]!;
    const memText =
      typeof target.availableMemoryGiB === "number"
        ? `可用内存约 ${target.availableMemoryGiB.toFixed(1)} GiB`
        : "状态空闲";
    const agentsText =
      typeof target.runningAgents === "number" ? `，运行中 ${target.runningAgents} 任务` : "";
    const telemetryNote =
      target.headroom ? `，CPU 余量 ${target.headroom.cpuCores.toFixed(1)} 核` : "";
    return {
      workload,
      recommendedServerId: target.serverId,
      recommendedLabel: target.label,
      fallbackToSelf: false,
      reason: truncateRecommendationReason(
        `优先分流至算力节点 ${target.label}（${memText}${agentsText}${telemetryNote}）`,
      ),
    };
  }

  const busyCompute = hosts.filter(
    (h) =>
      (h.preferredForHeavy || h.hostRole === "compute") &&
      (!isHostReady(h) || !h.eligibleForOffload),
  );
  const readyPeers = matchingReady
    .filter((h) => !h.isSelf && h.eligibleForOffload)
    .sort(compareCapacity);

  if (readyPeers.length > 0) {
    const target = readyPeers[0]!;
    return {
      workload,
      recommendedServerId: target.serverId,
      recommendedLabel: target.label,
      fallbackToSelf: false,
      reason: truncateRecommendationReason(`其他算力节点 ${target.label} 空闲可用，推荐分流执行`),
    };
  }

  const busyNote =
    busyCompute.length > 0
      ? busyCompute.slice(0, 3).map(formatCompactHostIssue).join("、")
      : null;

  if (
    selfHost &&
    isHostReady(selfHost) &&
    hostSupportsRequirement(selfHost, requiredBaseFamily, requiredProvider) &&
    (hasExplicitRequirement || hostHasNonClaudeCapability(selfHost))
  ) {
    return {
      workload,
      recommendedServerId: selfHost.serverId,
      recommendedLabel: selfHost.label,
      fallbackToSelf: true,
      reason: truncateRecommendationReason(
        busyNote
          ? `${busyNote}，自动回落至 ${selfHost.label}`
          : `当前仅 ${selfHost.label} 空闲可用，留在本机执行`,
      ),
    };
  }

  // Remaining ready peer that isn't marked eligibleForOffload cannot take heavy offload; report honestly.
  const nonReadyForReport =
    matchingNonReady.length > 0
      ? matchingNonReady
      : onlineHosts.filter((h) => !isHostReady(h));

  return unavailableRecommendation(
    workload,
    summarizeNonReadyReason({
      nonReadyMatching:
        matchingNonReady.length > 0
          ? matchingNonReady
          : hasExplicitRequirement
            ? []
            : nonReadyForReport,
      disabledByPolicy,
      requirementLabel,
      emptyFallback: hasExplicitRequirement
        ? `当前无空闲在线主机满足引擎要求（${requirementLabel}）`
        : busyNote
          ? `${busyNote}，且当前无空闲可用替代主机`
          : "当前无空闲可用主机",
    }),
  );
}
