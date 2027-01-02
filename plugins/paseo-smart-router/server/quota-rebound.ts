import { recordStateHealth } from "./state-health";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import { antigravityPoolForModel, classifyAntigravityPool } from "../shared/antigravity-pool";
import { extractParentAgentLink, type ParentAgentLink } from "../shared/agent-helpers";
import { readAgentAutoResumeState } from "../shared/auto-resume";
import { readAgentErrorRetryState } from "../shared/error-retry";
import { labelToken } from "../shared/label-guards";
import { SMART_ROUTER_NO_CREDITS_BURN_LABEL_KEY } from "../shared/route-metadata";
import { evaluateEffectiveExpiringWindow } from "../shared/codex-fast";
import {
  botDisplayName,
  botGroupKey,
  identifyBot,
  isHiddenHelperAgent,
  isLiveBotChat,
  residentBot,
} from "../shared/bot-identity";
import {
  DEFERRED_SHORT_WINDOW_MAX_AGE_MS,
  MANAGER_SHORT_WINDOW_MAX_USED_PCT,
  MAX_FUTURE_SKEW_MS,
  SURPLUS_EXPIRING_STOP_PCT,
  SURPLUS_NORMAL_STOP_PCT,
  capabilityKey,
  computeWindowUrgency,
  evaluateExpiringPumpCandidates,
  evaluateStrictSubscriptionAdmission,
  extractUnactivatedCandidateKeys,
  isAgentBusyForIdlePump,
  isFreshCreditsObservationTime,
  isFreshObservationTime,
  isManagerTurnExecuting,
  isSameResetCycle,
  persistedExpiringPumpStateSchema,
  providerWindowCapabilitiesSchema,
  qualifiesForManagerUrgency,
  quotaReboundDeliveryRecordSchema,
  quotaReboundWindowRecordSchema,
  resetCycleBucket,
  stepExpiringPumpConfirmations,
  stepWindowReboundState,
  updateCapabilitiesFromSample,
  windowStateKey,
  type ConfirmedQuotaReboundEvent,
  type ExpiringPumpConfirmRecord,
  type ExpiringPumpTargetState,
  type PumpDelivery,
  type PumpPool,
  type ExpiringSurplusCandidate,
  type ProviderObservationEvidence,
  type ProviderWindowCapabilities,
  type QuotaReboundDeliveryRecord,
  type QuotaReboundWindowRecord,
  type WindowSampleEvidence,
} from "../shared/quota-rebound";
import { isOmpUltra, matchesUsage } from "../shared/omp-quota";
import { hasConflictingUsageReports } from "../shared/usage-types";
import {
  buildProviderMetaMap,
  isAntigravityFamily,
  resolveModelFamily,
  resolveProviderBaseFamily,
  type CooldownModelPool,
  type ProviderRuntimeMeta,
} from "../shared/provider-family";
import {
  DEFAULT_REBOUND_MIN_DROP_PP,
  DEFAULT_REBOUND_MIN_REMAINING_PCT,
  DEFAULT_SMART_ROUTER_CONFIG,
  SMART_ROUTER_PROVIDER_ID,
  isBlockedByNoCreditsBurn,
  parseStrictIsoTzMs,
  type QuotaReboundTargetConfig,
  type SmartRouterConfig,
} from "../shared/settings";
import { hasAntigravityNoCreditsLaunch } from "./account-identity";
import type { ClusterHealthCollector } from "./cluster-health";
import type { HostHealthSnapshot } from "../shared/cluster";
import type { CooldownStore, ThawedCooldownEvent } from "./cooldown-store";
import { expandHomePath, readRegularNonSymlinkFileDetailed } from "./isolated-home-guard";
import { resolvePaseoHome, resolvePluginDataDir } from "./paths";
import type { SmartRouterUsageCache } from "./usage-cache";

type Paseo = PluginHandlerContext["paseo"];
type ListedAgent = Awaited<ReturnType<Paseo["agents"]["list"]>>["entries"][number]["agent"];

const MAX_AGENT_LIST_PAGES = 20;
const DELIVERY_RETENTION_MS = 14 * 24 * 3_600_000;
const MAX_DELIVERY_RECORDS = 200;

const persistedReboundStateSchema = z.object({
  version: z.literal(1),
  windows: z.record(z.string(), quotaReboundWindowRecordSchema).default({}),
  capabilities: z.record(z.string(), providerWindowCapabilitiesSchema).default({}),
  deliveries: z.record(z.string(), quotaReboundDeliveryRecordSchema).default({}),
  lastManagerWakeByTarget: z.record(z.string(), z.number()).default({}),
  updatedAt: z.string().optional(),
});

const qualityBrakeFileSchema = z
  .object({
    consecutiveDiscards: z.number().int().min(0).optional(),
    paused: z.boolean().optional(),
    pausedUntilIso: z.string().nullable().optional(),
  })
  .strict()
  .refine(
    (d) =>
      d.paused !== undefined ||
      d.consecutiveDiscards !== undefined ||
      d.pausedUntilIso !== undefined,
    "Quality brake file must explicitly declare at least one recognized status field",
  );

const REBOUND_STATE_WRITE_CHAINS = new Map<string, Promise<void>>();
const REBOUND_STATE_LATEST_OWNER = new Map<string, symbol>();
const PUMP_STATE_WRITE_CHAINS = new Map<string, Promise<void>>();
const PUMP_STATE_LATEST_OWNER = new Map<string, symbol>();

const PEER_OUTCOME_TIMEOUT_MS = 3_500;
const PUMP_MESSAGE_ID_LABEL = "smart-router.pump-message-id";
const OUTCOME_MANAGER_EXTRA_GRACE_MS = 30 * 60_000;

async function withBoundedTimeout<T>(work: Promise<T>, timeoutMs: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      work,
      new Promise<null>((resolveFn) => {
        timer = setTimeout(() => resolveFn(null), timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

interface WorkSlot {
  provider: string | null;
  model: string | null;
}

interface WorkerActivity extends WorkSlot {
  parent: ParentAgentLink | null;
  pumpMessageId?: string | null;
  id: string;
  createdAtMs: number;
  startedAtMs: number;
  hasTurnActivity: boolean;
}

interface HostActivity {
  managerKeys: Map<string, string>;
  managersById: Map<string, ListedAgent>;
  executingManagers: Set<string>;
  busyAgentIds: Set<string>;
  busy: WorkSlot[];
  pendingRecovery: WorkSlot[];
  nonBotAgents: WorkerActivity[];
}

function emptyHostActivity(): HostActivity {
  return {
    managerKeys: new Map(), managersById: new Map(), executingManagers: new Set(),
    busyAgentIds: new Set(), busy: [], pendingRecovery: [], nonBotAgents: [],
  };
}

type PoolIdentity = Pick<PumpPool, "provider" | "baseFamily" | "accountKey" | "modelPool">;

function poolKey(pool: PoolIdentity): string {
  return JSON.stringify([pool.baseFamily, pool.accountKey, pool.modelPool ?? null]);
}

function claimedPools(candidates: readonly ExpiringSurplusCandidate[], cooldownUntilMs: number): PumpPool[] {
  return candidates.map((c) => ({
    provider: c.provider,
    baseFamily: c.baseFamily,
    accountKey: c.accountKey,
    modelPool: "modelPool" in c ? c.modelPool : undefined,
    unactivated: c.kind === "rolling_timer_unactivated",
    cooldownUntilMs,
    productive: false,
  }));
}

function readAgentProviderAndModel(agent: ListedAgent): WorkSlot {
  return {
    provider: agent.provider?.trim() || null,
    model: agent.runtimeInfo?.model?.trim() || agent.model?.trim() || null,
  };
}

// Resident Managers hold control-plane subscriptions, heartbeats, and backgroundWork handles
// while idle between turns. Count only active turn execution, queued turns, and pending permissions.
function managerExecuting(agent: ListedAgent): boolean {
  return isManagerTurnExecuting(agent);
}

function managerTargetKey(agent: ListedAgent, bot = residentBot(agent)): string {
  if (!bot) return `agent:${agent.id}`;
  return bot.source === "personal-assistants" ? `pa:${agent.id}` : botGroupKey(bot);
}

// Correlate work only. Conflicting transport spellings must not fall back to a parent match.
function pumpMessageId(labels: ListedAgent["labels"]): string | null | undefined {
  let id: string | undefined;
  for (const [key, value] of Object.entries(labels ?? {})) {
    if (labelToken(key) !== PUMP_MESSAGE_ID_LABEL) continue;
    if (typeof value !== "string") return null;
    const token = labelToken(value);
    if (id !== undefined && id !== token) return null;
    id = token;
  }
  return id;
}

function recordActivity(snapshot: HostActivity, agent: ListedAgent): void {
  if (agent.archivedAt || agent.internal || identifyBot(agent)?.role === "helper") return;
  const slot = readAgentProviderAndModel(agent);
  const bot = residentBot(agent);
  if (bot) {
    const key = managerTargetKey(agent, bot);
    snapshot.managerKeys.set(agent.id, key);
    snapshot.managersById.set(agent.id, agent);
    if (managerExecuting(agent)) {
      snapshot.executingManagers.add(key);
      snapshot.busyAgentIds.add(agent.id);
      // Track actively executing Manager turns in `busy` strictly for rolling_timer_unactivated
      // 3p ignition protection (normal expiring pools never read `busy`).
      snapshot.busy.push(slot);
    }
    return;
  }
  const busy = isAgentBusyForIdlePump(agent);
  if (busy) {
    snapshot.busyAgentIds.add(agent.id);
    snapshot.busy.push(slot);
  }
  if (agent.status !== "closed") {
    const meta = agent.metadata as Record<string, unknown> | null | undefined;
    const autoResume = readAgentAutoResumeState(meta);
    if (
      autoResume &&
      (autoResume.mode === "wait" || autoResume.status === "resuming") &&
      autoResume.provider === agent.provider &&
      (!autoResume.model || (agent.model ?? null) === autoResume.model) &&
      (!autoResume.runtimeModel || !agent.runtimeInfo?.model || autoResume.runtimeModel === agent.runtimeInfo.model)
    ) {
      snapshot.pendingRecovery.push({
        provider: autoResume.provider,
        model: autoResume.runtimeModel || autoResume.model,
      });
    }
    const errorRetry = readAgentErrorRetryState(meta);
    if (
      errorRetry &&
      errorRetry.provider === agent.provider &&
      (!errorRetry.model || (agent.model ?? null) === errorRetry.model) &&
      (!errorRetry.runtimeModel || !agent.runtimeInfo?.model || errorRetry.runtimeModel === agent.runtimeInfo.model)
    ) {
      snapshot.pendingRecovery.push({
        provider: errorRetry.provider,
        model: errorRetry.runtimeModel || errorRetry.model,
      });
    }
  }
  const createdAtMs = Date.parse(agent.createdAt) || 0;
  snapshot.nonBotAgents.push({
    ...slot,
    id: agent.id,
    parent: extractParentAgentLink(agent),
    pumpMessageId: pumpMessageId(agent.labels),
    createdAtMs,
    startedAtMs: Date.parse(agent.activeTurn?.startedAt ?? "") || 0,
    hasTurnActivity: agent.status === "running" || Boolean(agent.activeTurn) ||
      Boolean(agent.lastUserMessageAt && Date.parse(agent.lastUserMessageAt) >= createdAtMs),
  });
}

function snapshotBaselineAgentKeys(
  workers: ReadonlyArray<{ key: string; worker: WorkerActivity }>,
): string[] {
  const ordered = [...workers].sort((a, b) => b.worker.createdAtMs - a.worker.createdAtMs);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of ordered) {
    if (seen.has(item.key)) continue;
    seen.add(item.key);
    out.push(item.key);
    if (out.length >= 600) break;
  }
  return out;
}

function hasObjectiveHardwareHeadroom(health: HostHealthSnapshot | null, config: SmartRouterConfig): boolean {
  if (!health?.online || health.state !== "ready") return false;
  if (
    !health.worktree ||
    health.worktree.status !== "ready" ||
    health.worktree.freeDiskGiB === null ||
    health.worktree.freeDiskGiB < config.cluster.minFreeDiskGiB
  ) {
    return false;
  }
  if (
    !health.headroom ||
    health.headroom.processCpuCores === null ||
    health.headroom.cpuCores <= 0 ||
    health.cpuCores === null ||
    health.cpuCores <= 0 ||
    health.headroom.processCpuCores >= (health.cpuCores * config.cluster.maxCpuBusyPct) / 100
  ) {
    return false;
  }
  return (
    health.cpuBusyPct !== null &&
    health.cpuBusyPct < config.cluster.maxCpuBusyPct &&
    health.availableMemoryGiB !== null &&
    health.availableMemoryGiB >= config.cluster.minAvailableMemoryGiB &&
    health.freeDiskGiB !== null &&
    health.freeDiskGiB >= config.cluster.minFreeDiskGiB
  );
}

function buildSupportedModelsByProvider(
  hostProviders: ReturnType<SmartRouterUsageCache["peekHostProviders"]>,
): Map<string, readonly string[]> | null {
  if (hostProviders.catalog.length === 0) return null;
  const map = new Map<string, readonly string[]>();
  for (const entry of hostProviders.catalog) {
    if (entry.models.length > 0 || hostProviders.catalogSource === "snapshot") {
      map.set(
        entry.id,
        entry.models.map((m) => m.id),
      );
    }
  }
  return map.size > 0 ? map : null;
}

export interface RefreshCycleNotice {
  source: "base" | "antigravity";
  refreshSeq: number;
  nowMs: number;
  failed: boolean;
  refreshedProviders: ReadonlySet<string> | null;
  samples: readonly ProviderObservationEvidence[];
}

export interface ReboundWakeRequest {
  provider: string;
  accountKey: string;
  modelPool?: CooldownModelPool;
  windowKind: "session" | "weekly" | "monthly";
  windowId?: string;
  source: "thaw" | "rebound" | "deferred_short_window";
  sample?: ProviderObservationEvidence;
  capabilities?: ProviderWindowCapabilities;
  sharedBudgetByProvider?: Map<string, number>;
  resumedAgentIdsOut?: Set<string>;
}

interface PendingDrainItem {
  wakeRequest: ReboundWakeRequest;
  reboundEvent?: ConfirmedQuotaReboundEvent;
  sample?: ProviderObservationEvidence;
}

export interface QuotaReboundCoordinatorDeps {
  paseo?: Paseo | null;
  statePath?: string;
  pumpStatePath?: string;
  paseoHome?: string;
  homeOverride?: string;
  now?: () => number;
  getConfig: () => SmartRouterConfig;
  isSettingsUsable?: () => boolean;
  isRecoveryReady?: () => boolean;
  hasPendingRecoveryWork?: (matches: (work: { provider: string; model: string | null; runtimeModel?: string | null }) => boolean) => boolean;
  cooldownStore: CooldownStore;
  usageCache: SmartRouterUsageCache;
  clusterHealth?: ClusterHealthCollector;
  triggerAutoResumeWake: (paseo: Paseo, req: ReboundWakeRequest) => Promise<number>;
  checkAntigravityNoCredits?: (providerId: string) => Promise<boolean>;
}

function representativeModelForEvent(
  provider: string,
  modelPool: CooldownModelPool | undefined,
  ompGoogleUltra?: boolean,
): string {
  if (provider === "omp" && ompGoogleUltra) return "google-ai-ultra/gemini-4-neon";
  if (modelPool === "3p") return "claude-opus";
  if (modelPool === "gemini") return "gemini-4-neon";
  return "";
}

function formatObjectiveHeadroomBrief(health: HostHealthSnapshot | null): string {
  if (!health) return "";
  const parts: string[] = [];
  if (typeof health.cpuBusyPct === "number") {
    const coresRoom = health.headroom ? `（余 ${health.headroom.cpuCores.toFixed(1)} 核）` : "";
    parts.push(`CPU ${health.cpuBusyPct}%${coresRoom}`);
  } else if (health.headroom) {
    parts.push(`CPU 余 ${health.headroom.cpuCores.toFixed(1)} 核`);
  }
  if (typeof health.availableMemoryGiB === "number") {
    const memRoom = health.headroom ? `（余 ${health.headroom.memoryGiB.toFixed(1)} GiB）` : "";
    parts.push(`可用内存 ${health.availableMemoryGiB.toFixed(1)} GiB${memRoom}`);
  }
  return parts.length > 0 ? `；客观硬件余量：${parts.join("、")}` : "";
}

function formatReboundWakePrompt(params: {
  event: ConfirmedQuotaReboundEvent;
  shortWindowUsedPct: number | null;
  p1ResumedCount: number;
  activeAgentsCount: number;
  localHealth: HostHealthSnapshot | null;
  expiringWindowHours: number;
}): string {
  const { event } = params;
  const resetLine = event.resetsAtMs
    ? `${new Date(event.resetsAtMs).toISOString()}（距重置约 ${event.hoursToReset?.toFixed(1) ?? "?"} 小时）`
    : "未知";
  const urgencyLine =
    event.urgencyAfter !== null
      ? `${event.urgencyAfter.toFixed(2)}%/h（原 ${event.urgencyBefore?.toFixed(2) ?? "0.00"}%/h）`
      : "未知";
  const shortLine =
    params.shortWindowUsedPct !== null ? `已用 ${Math.round(params.shortWindowUsedPct)}%` : "无独立短窗";
  const poolSuffix = event.modelPool ? ` (${event.modelPool})` : "";
  const isExpiring =
    event.hoursToReset !== null && event.hoursToReset <= params.expiringWindowHours;
  const stopRule = isExpiring ? "临期 98%（余量 > 2%）" : "常规 95%（保留 5% 紧急缓冲）";

  return [
    "[配额回血事件] 检测到订阅配额出现真实大幅回落（已通过双读数防抖确认），紧迫度升高且当前主机仍有客观硬件余量。",
    "",
    `- 订阅池：\`${event.provider}\`${poolSuffix} · 窗口 \`${event.windowId}\`（${event.reboundKind === "early_rebound" ? "提前重置/同重置日回血" : "周期重置"}）`,
    `- 用量变化：峰值 ${Math.round(event.fromHighWaterUsedPct)}% → 当前 ${Math.round(event.usedPct)}%（回落 ${Math.round(event.dropPp)}pp，剩余 ${Math.round(event.remainingPct)}%）`,
    `- 重置时间：${resetLine}`,
    `- 消耗紧迫度：${urgencyLine}；短窗状态：${shortLine}`,
    `- 第 1 优先级自动唤醒：本机已续跑 ${params.p1ResumedCount} 个暂停会话；当前活跃会话 ${params.activeAgentsCount}${formatObjectiveHeadroomBrief(params.localHealth)}`,
    "",
    "请按当前目标锚定待办评估是否需要补充可逆高价值工作：",
    "1. 使用纯订阅额度或显式授权的临期免费赠额（`creditsKind: \"expiring_free\"`），严禁触碰未授权或自费 credits（自动补槽派发须在 Paseo MCP `create_agent` 传 `labels: {\"smart-router.no-credits-burn\": \"true\"}`，并在支持 metadata 的入口同时传 `smart-router.noCreditsBurn: true`，由路由器在创建与打开阶段强制拦截）。",
    `2. 严格遵守刹停红线（${stopRule}）与既有连续 2 次丢弃刹车机制。`,
    "3. 若当前无合格的目标锚定待办、已有足够在途工作或触发质量刹车，直接保持空闲，无需向用户发送播报。",
  ].join("\n");
}

function formatExpiringPumpWakePrompt(params: {
  messageId: string;
  candidates: readonly ExpiringSurplusCandidate[];
  idleBackoffMinutes: number;
}): string {
  const hasUnactivated = params.candidates.some((c) => c.kind === "rolling_timer_unactivated");
  const hasNormal = params.candidates.some((c) => c.kind !== "rolling_timer_unactivated");
  const lines: string[] = [
    hasUnactivated && !hasNormal
      ? "[Antigravity 3p 滚动周计时待点火] 检测到 Antigravity Claude/GPT（3p）周池已重置至 100% 满血且 7 天滚动计时器尚未开启（已通过双周期确认，本机硬件余量与质量刹车均放行）。"
      : `[临期余量续泵] 以下临期额度池余量充足且客观背压放行（主机硬件余量、短窗与质量刹车均满足，已通过双周期确认，不要求该池无在途 worker）。`,
    "",
  ];
  // Detached tasks have no parent link. Echo the final delivery ID for outcome attribution only.
  const labels = JSON.stringify({
    [SMART_ROUTER_NO_CREDITS_BURN_LABEL_KEY]: "true",
    [PUMP_MESSAGE_ID_LABEL]: params.messageId,
  });
  for (const cand of params.candidates) {
    if (cand.kind === "rolling_timer_unactivated") {
      const shortText =
        cand.shortWindowUsedPct !== null
          ? `，5h 短窗已用 ${Math.round(cand.shortWindowUsedPct)}%`
          : "，5h 短窗待首个真实会话启动";
      lines.push(
        `- 待点火订阅池：\`${cand.provider}\` (3p · \`3p-weekly\`) · 剩余 ${Math.round(cand.remainingPct)}%（7 天滚动周计时器尚未开启${shortText}）`,
      );
    } else if (cand.kind === "subscription_expiring") {
      const poolSuffix = cand.modelPool ? ` (${cand.modelPool})` : "";
      const shortText =
        cand.shortWindowUsedPct !== null ? `，5h 短窗已用 ${Math.round(cand.shortWindowUsedPct)}%` : "";
      lines.push(
        `- 纯订阅临期池：\`${cand.provider}\`${poolSuffix} · 窗口 \`${cand.windowId}\` · 剩余 ${Math.round(cand.remainingPct)}%（距重置约 ${cand.hoursToReset.toFixed(1)} 小时，紧迫度 ${cand.burnUrgency.toFixed(2)}%/h${shortText}）`,
      );
    } else {
      const expText = `，到期 ${new Date(cand.creditsExpiresAtMs).toISOString()}（约 ${cand.hoursToExpiry.toFixed(1)} 小时后）`;
      const shortText =
        cand.shortWindowUsedPct !== null ? `，5h 短窗已用 ${Math.round(cand.shortWindowUsedPct)}%` : "";
      lines.push(
        `- 已授权临期免费赠额：\`${cand.provider}\` · 剩余约 ${Math.round(cand.creditsRemaining).toLocaleString("en-US")} credits（已显式标记 \`expiring_free\`${expText}${shortText}）`,
      );
    }
  }
  lines.push(
    "",
    hasUnactivated && !hasNormal
      ? "请按当前目标锚定待办评估是否派发高价值真实 Anthropic 任务（例如跨家族独立评审、编码前红队、离线对抗挖雷或设计任务），自然点火开启 7 天滚动计时："
      : "请按当前目标锚定待办或高价值离线实验池评估是否启动可逆工作，避免临期额度过期浪费：",
    "请仅在列出的临期额度池上启动工作，先复核该池短窗、文件/资源锁冲突和目标主机余量。Antigravity 必须使用 `useG1Credits:false`。",
    `1. 仅使用纯订阅额度或已显式授权的临期免费赠额，严禁触碰未授权或自费 credits。派发时在 Paseo MCP \`create_agent\` 原样携带 \`labels: ${labels}\`，以执行额度保护并归属本次唤醒的工作。支持 metadata 的入口同时传 \`smart-router.noCreditsBurn: true\`。`,
    ...(hasUnactivated
      ? [
          "2. 严禁发送空跑 ping / \"hello\" 假会话只为触发计时——必须仅由真实有价值的 Anthropic 任务自然点火开启周计时。",
          `3. 严格遵守常规 95%、临期 98% 刹停红线、客观物理与文件冲突背压及连续 2 次丢弃刹车机制；若当前无合格高价值待办或触发质量刹车，直接保持静默不派活且无需向用户播报（未产生有效 3p 任务或计时未开启时路由器将自动退避 ${Math.round(params.idleBackoffMinutes / 60)} 小时防止刷屏）。`,
        ]
      : [
          "2. 严格遵守常规 95%、临期 98%（余量 > 2%）刹停红线、客观物理与文件冲突背压及连续 2 次丢弃刹车机制。",
          `3. 若当前无合格的高价值待办、存在未明冲突或触发质量刹车，直接保持静默不派新活且无需向用户播报（未产生新任务时路由器将自动退避 ${Math.round(params.idleBackoffMinutes / 60)} 小时防止刷屏）。`,
        ]),
  );
  return lines.join("\n");
}

function summarizePumpCandidates(candidates: readonly ExpiringSurplusCandidate[]): string {
  // Place unactivated candidate keys first so v1 `lastCandidateSummary` always retains them
  // within its 400-char limit for rollback-safe cross-target deduplication and outcome settlement.
  const ordered = [
    ...candidates.filter((c) => c.kind === "rolling_timer_unactivated"),
    ...candidates.filter((c) => c.kind !== "rolling_timer_unactivated"),
  ];
  return ordered
    .map((c) =>
      c.kind === "rolling_timer_unactivated"
        ? c.candidateKey
        : c.kind === "subscription_expiring"
          ? `sub:${c.provider}:${c.windowId}:${Math.round(c.remainingPct)}%`
          : `credits:${c.provider}:${Math.round(c.creditsRemaining)}`,
    )
    .join(",")
    .slice(0, 400);
}

function pumpClaimIdentity(
  candidates: readonly ExpiringSurplusCandidate[],
  targetKey: string,
  claimedAtMs: number,
) {
  const unactivatedKeys = candidates
    .filter(c => c.kind === "rolling_timer_unactivated")
    .map(c => c.candidateKey);
  const summary = summarizePumpCandidates(candidates);
  const deliveryKey = [...unactivatedKeys, `pump:${targetKey}:${claimedAtMs}`].join("|");
  const digest = createHash("sha256")
    .update(JSON.stringify([deliveryKey, summary, candidates.map(poolKey)]))
    .digest("hex").slice(0, 16);
  return { summary, deliveryKey, unactivatedKeys, messageId: `smart-router:expiring-pump:${digest}` };
}

export class QuotaReboundCoordinator {
  private readonly statePath: string;
  private readonly resolvedStatePath: string;
  private readonly pumpStatePath: string;
  private readonly resolvedPumpStatePath: string;
  private readonly instanceOwner = Symbol("quota-rebound-owner");
  private loaded = false;
  private loadPromise: Promise<void> | null = null;
  private reboundStateCorrupted = false;
  private pumpStateCorrupted = false;
  private windows = new Map<string, QuotaReboundWindowRecord>();
  private capabilities = new Map<string, ProviderWindowCapabilities>();
  private deliveries = new Map<string, QuotaReboundDeliveryRecord>();
  private lastManagerWakeByTarget = new Map<string, number>();
  private pumpConfirmations = new Map<string, ExpiringPumpConfirmRecord>();
  private pumpDeliveries = new Map<string, PumpDelivery>();
  private pumpTargets = new Map<string, ExpiringPumpTargetState>();
  private inFlightManagerTargets = new Set<string>();
  private mutations: Promise<unknown> = Promise.resolve();
  private activeObservations = 0;
  private observationIdleResolvers: Array<() => void> = [];
  private pendingDrain = new Map<string, PendingDrainItem>();
  private pendingPumpCheck: {
    nowMs: number;
    refreshSeq: number | null;
    failedProviders: Set<string> | null;
    refreshedProviders: Set<string> | null;
  } | null = null;
  private drainScheduled = false;
  private draining = false;
  private drainIdleResolvers: Array<() => void> = [];
  private readonly persistentPaseo: Paseo | null;
  private lastPaseo: Paseo | null = null;
  private disposed = false;

  constructor(private readonly deps: QuotaReboundCoordinatorDeps) {
    this.persistentPaseo = deps.paseo ?? null;
    this.lastPaseo = this.persistentPaseo;
    this.statePath = deps.statePath ?? join(resolvePluginDataDir(), "quota-rebound-state.json");
    this.resolvedStatePath = resolve(this.statePath);
    this.pumpStatePath =
      deps.pumpStatePath ?? join(dirname(this.statePath), "expiring-pump-state.json");
    this.resolvedPumpStatePath = resolve(this.pumpStatePath);
    REBOUND_STATE_LATEST_OWNER.set(this.resolvedStatePath, this.instanceOwner);
    PUMP_STATE_LATEST_OWNER.set(this.resolvedPumpStatePath, this.instanceOwner);
  }

  private nowMs(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  private getConfig(): SmartRouterConfig {
    return this.deps.getConfig ? this.deps.getConfig() : DEFAULT_SMART_ROUTER_CONFIG;
  }

  private isUsable(): boolean {
    if (this.disposed) return false;
    if (this.deps.isSettingsUsable && !this.deps.isSettingsUsable()) return false;
    return true;
  }

  private runSerialized<T>(work: () => Promise<T>): Promise<T> {
    const next = this.mutations.then(work, work);
    this.mutations = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  dispose(): void {
    this.disposed = true;
    this.pendingDrain.clear();
    this.pendingPumpCheck = null;
    this.resolveDrainWaiters();
  }

  private resolveDrainWaiters(): void {
    if (
      !this.drainScheduled &&
      !this.draining &&
      this.pendingDrain.size === 0 &&
      this.pendingPumpCheck === null
    ) {
      for (const resolveFn of this.drainIdleResolvers.splice(0)) {
        resolveFn();
      }
    }
  }

  private waitForActiveObservations(): Promise<void> {
    if (this.activeObservations === 0) return Promise.resolve();
    return new Promise<void>((resolveFn) => {
      this.observationIdleResolvers.push(resolveFn);
    });
  }

  private collectReboundWindowSets(config: SmartRouterConfig): {
    pendingReboundWindowKeys: Set<string>;
    reboundedAfterDeclaredAtKeys: Set<string>;
  } {
    const pendingReboundWindowKeys = new Set<string>();
    const reboundedAfterDeclaredAtKeys = new Set<string>();
    const declaredAtMs = parseStrictIsoTzMs(config.policy.codexFast.earlyResetDeclaredAt);
    const hasDeclaredAt = declaredAtMs !== null && Number.isFinite(declaredAtMs);
    for (const [k, rec] of this.windows) {
      if (rec.pendingRebound) pendingReboundWindowKeys.add(k);
      if (hasDeclaredAt && typeof rec.lastReboundAtMs === "number" && rec.lastReboundAtMs > declaredAtMs) {
        reboundedAfterDeclaredAtKeys.add(k);
      }
    }
    return { pendingReboundWindowKeys, reboundedAfterDeclaredAtKeys };
  }

  /** Resolves once all currently queued observations and async wake drains have settled. */
  async flushForTest(): Promise<void> {
    await this.waitForActiveObservations();
    await this.mutations;
    if (
      !this.drainScheduled &&
      !this.draining &&
      this.pendingDrain.size === 0 &&
      this.pendingPumpCheck === null
    ) {
      return;
    }
    await new Promise<void>((resolveFn) => {
      this.drainIdleResolvers.push(resolveFn);
    });
    await this.waitForActiveObservations();
    await this.mutations;
  }

  async ensureLoaded(): Promise<void> {
    if (this.loaded) return;
    if (this.loadPromise) {
      await this.loadPromise;
      return;
    }
    const run = (async () => {
      try {
        const raw = await readFile(this.statePath, "utf8");
        const parsed = persistedReboundStateSchema.safeParse(JSON.parse(raw));
        if (parsed.success) {
          for (const [k, v] of Object.entries(parsed.data.windows)) {
            this.windows.set(k, v);
            if (
              v.windowKind !== "session" &&
              typeof v.lastReboundAtMs === "number" &&
              Number.isFinite(v.lastReboundAtMs)
            ) {
              this.deps.usageCache.recordConfirmedRebound(
                v.provider,
                v.accountKey,
                v.windowId,
                v.lastReboundAtMs,
              );
            }
          }
          for (const [k, v] of Object.entries(parsed.data.capabilities)) {
            this.capabilities.set(k, v);
          }
          for (const [k, v] of Object.entries(parsed.data.deliveries)) {
            this.deliveries.set(k, v);
          }
          for (const [k, v] of Object.entries(parsed.data.lastManagerWakeByTarget)) {
            if (Number.isFinite(v)) this.lastManagerWakeByTarget.set(k, v);
          }
        } else {
          throw parsed.error;
        }
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | null)?.code;
        if (code !== "ENOENT") {
          this.reboundStateCorrupted = true;
          await recordStateHealth(this.statePath, "load", err);
        }
      }

      try {
        const rawPump = await readFile(this.pumpStatePath, "utf8");
        const parsedPump = persistedExpiringPumpStateSchema.safeParse(JSON.parse(rawPump));
        if (parsedPump.success) {
          // Finding #10: Structural consistency check — every persisted delivery must have a
          // consistent target cooldown entry so partially corrupted/truncated files fail closed
          // rather than allowing duplicate wakes after restart.
          const deliveriesConsistent = Object.values(parsedPump.data.deliveries).every((rec) => {
            const target = parsedPump.data.targets[rec.targetKey];
            if (!target || target.lastWakeAtMs === null) return false;
            return (
              Number.isFinite(target.cooldownUntilMs) &&
              target.cooldownUntilMs >= rec.claimedAtMs
            );
          });
          if (!deliveriesConsistent) {
            throw new Error("Inconsistent pump delivery cooldown");
          } else {
            // Continuous idle time is process-local, including when reading older v1 files.
            for (const [k, v] of Object.entries(parsedPump.data.confirmations)) {
              // Older snapshots used process-local sequence numbers. Keep the pump's
              // restart checks on distinct probe IDs and increasing observation times.
              this.pumpConfirmations.set(k, {
                ...v,
                firstRefreshSeq: null,
                lastRefreshSeq: null,
              });
            }
            for (const [k, v] of Object.entries(parsedPump.data.deliveries)) {
              this.pumpDeliveries.set(k, v);
            }
            for (const [k, v] of Object.entries(parsedPump.data.targets)) {
              this.pumpTargets.set(k, v);
            }
          }
        } else {
          throw parsedPump.error;
        }
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | null)?.code;
        if (code !== "ENOENT") {
          this.pumpStateCorrupted = true;
          await recordStateHealth(this.pumpStatePath, "load", err);
        }
      } finally {
        this.loaded = true;
      }
    })();
    this.loadPromise = run;
    try {
      await run;
    } finally {
      if (this.loadPromise === run) this.loadPromise = null;
    }
  }

  private pruneDeliveries(nowMs: number): void {
    const pinned: Array<[string, QuotaReboundDeliveryRecord]> = [];
    const prunable: Array<[string, QuotaReboundDeliveryRecord]> = [];
    for (const entry of this.deliveries.entries()) {
      const [, rec] = entry;
      if (rec.status === "claimed" || rec.status === "uncertain") {
        pinned.push(entry);
      } else if (nowMs - rec.claimedAtMs <= DELIVERY_RETENTION_MS) {
        prunable.push(entry);
      }
    }
    prunable.sort((a, b) => b[1].claimedAtMs - a[1].claimedAtMs);
    const keepBudget = Math.max(0, MAX_DELIVERY_RECORDS - pinned.length);
    this.deliveries = new Map([...pinned, ...prunable.slice(0, keepBudget)]);
  }

  private prunePumpDeliveries(nowMs: number): void {
    const referencedKeys = new Set<string>();
    for (const target of this.pumpTargets.values()) {
      if (target.lastWakeDeliveryKey) referencedKeys.add(target.lastWakeDeliveryKey);
    }
    const pinned: Array<[string, PumpDelivery]> = [];
    const prunable: Array<[string, PumpDelivery]> = [];
    for (const entry of this.pumpDeliveries.entries()) {
      const [key, rec] = entry;
      if (rec.status === "claimed" || rec.status === "uncertain" || referencedKeys.has(key) ||
          rec.pools?.some((pool) => pool.cooldownUntilMs > nowMs)) {
        pinned.push(entry);
      } else if (nowMs - rec.claimedAtMs <= DELIVERY_RETENTION_MS) {
        prunable.push(entry);
      }
    }
    prunable.sort((a, b) => b[1].claimedAtMs - a[1].claimedAtMs);
    const keepBudget = Math.max(0, MAX_DELIVERY_RECORDS - pinned.length);
    this.pumpDeliveries = new Map([...pinned, ...prunable.slice(0, keepBudget)]);
  }

  private persistPumpState(strict = false, options?: { releaseUnsent?: boolean }): Promise<void> {
    // Disposal can interrupt a confirmed disk write just before dispatch. Only the
    // current owner may release that unsent claim, including during shutdown.
    const canWrite = () => (!this.disposed || options?.releaseUnsent === true) &&
      PUMP_STATE_LATEST_OWNER.get(this.resolvedPumpStatePath) === this.instanceOwner;
    if (this.pumpStateCorrupted) {
      return strict ? Promise.reject(new Error("corrupted_pump_state")) : Promise.resolve();
    }
    const key = this.resolvedPumpStatePath;
    if (!canWrite()) {
      return strict ? Promise.reject(new Error("superseded_instance")) : Promise.resolve();
    }

    const write = async () => {
      if (!canWrite()) {
        if (strict) throw new Error("superseded_instance");
        return;
      }
      const nowMs = this.nowMs();
      this.prunePumpDeliveries(nowMs);
      const payload = JSON.stringify(
        {
          version: 1 as const,
          idleSinceMs: null,
          consecutiveIdlePolls: 0,
          lastIdleCheckAtMs: null,
          lastIdleRefreshSeq: null,
          lastActiveAtMs: null,
          confirmations: Object.fromEntries(this.pumpConfirmations.entries()),
          deliveries: Object.fromEntries(this.pumpDeliveries.entries()),
          targets: Object.fromEntries(this.pumpTargets.entries()),
          updatedAt: new Date(nowMs).toISOString(),
        },
        null,
        2,
      );
      await mkdir(dirname(this.pumpStatePath), { recursive: true, mode: 0o700 });
      if (!canWrite()) {
        if (strict) throw new Error("superseded_instance");
        return;
      }
      const tmp = `${this.pumpStatePath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
      let handle: Awaited<ReturnType<typeof open>> | null = null;
      try {
        handle = await open(tmp, "wx", 0o600);
        await handle.writeFile(`${payload}\n`, "utf8");
        await handle.close();
        handle = null;
        if (!canWrite()) {
          await rm(tmp, { force: true }).catch(() => {});
          if (strict) throw new Error("superseded_instance");
          return;
        }
        await rename(tmp, this.pumpStatePath);
        await recordStateHealth(this.pumpStatePath, "saved");
      } catch (err) {
        if (handle) await handle.close().catch(() => {});
        await rm(tmp, { force: true }).catch(() => {});
        throw err;
      }
    };

    const prev = PUMP_STATE_WRITE_CHAINS.get(key) ?? Promise.resolve();
    const chained = prev.then(write, write).catch(async (error) => {
      if (error.message !== "superseded_instance" && error.message !== "disposed") {
        await recordStateHealth(this.pumpStatePath, "write", error);
      }
      throw error;
    });
    const tail = chained.then(
      () => {
        if (PUMP_STATE_WRITE_CHAINS.get(key) === tail) {
          PUMP_STATE_WRITE_CHAINS.delete(key);
        }
      },
      () => {
        if (PUMP_STATE_WRITE_CHAINS.get(key) === tail) {
          PUMP_STATE_WRITE_CHAINS.delete(key);
        }
      },
    );
    PUMP_STATE_WRITE_CHAINS.set(key, tail);
    return strict ? chained : chained.catch(() => {});
  }

  private persistState(strict = false): Promise<void> {
    if (this.disposed) {
      return strict ? Promise.reject(new Error("disposed")) : Promise.resolve();
    }
    if (this.reboundStateCorrupted) {
      return strict ? Promise.reject(new Error("corrupted_rebound_state")) : Promise.resolve();
    }
    const key = this.resolvedStatePath;
    if (REBOUND_STATE_LATEST_OWNER.get(key) !== this.instanceOwner) {
      return strict ? Promise.reject(new Error("superseded_instance")) : Promise.resolve();
    }

    const write = async () => {
      if (this.disposed || REBOUND_STATE_LATEST_OWNER.get(key) !== this.instanceOwner) {
        if (strict) throw new Error("superseded_instance");
        return;
      }
      const nowMs = this.nowMs();
      this.pruneDeliveries(nowMs);
      const payload = JSON.stringify(
        {
          version: 1 as const,
          windows: Object.fromEntries(this.windows.entries()),
          capabilities: Object.fromEntries(this.capabilities.entries()),
          deliveries: Object.fromEntries(this.deliveries.entries()),
          lastManagerWakeByTarget: Object.fromEntries(this.lastManagerWakeByTarget.entries()),
          updatedAt: new Date(nowMs).toISOString(),
        },
        null,
        2,
      );
      await mkdir(dirname(this.statePath), { recursive: true, mode: 0o700 });
      if (this.disposed || REBOUND_STATE_LATEST_OWNER.get(key) !== this.instanceOwner) {
        if (strict) throw new Error("superseded_instance");
        return;
      }
      const tmp = `${this.statePath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
      let handle: Awaited<ReturnType<typeof open>> | null = null;
      try {
        handle = await open(tmp, "wx", 0o600);
        await handle.writeFile(`${payload}\n`, "utf8");
        await handle.close();
        handle = null;
        if (this.disposed || REBOUND_STATE_LATEST_OWNER.get(key) !== this.instanceOwner) {
          await rm(tmp, { force: true }).catch(() => {});
          if (strict) throw new Error("superseded_instance");
          return;
        }
        await rename(tmp, this.statePath);
        await recordStateHealth(this.statePath, "saved");
      } catch (err) {
        if (handle) await handle.close().catch(() => {});
        await rm(tmp, { force: true }).catch(() => {});
        throw err;
      }
    };

    const prev = REBOUND_STATE_WRITE_CHAINS.get(key) ?? Promise.resolve();
    const chained = prev.then(write, write).catch(async (error) => {
      if (error.message !== "superseded_instance" && error.message !== "disposed") {
        await recordStateHealth(this.statePath, "write", error);
      }
      throw error;
    });
    const tail = chained.then(
      () => {
        if (REBOUND_STATE_WRITE_CHAINS.get(key) === tail) {
          REBOUND_STATE_WRITE_CHAINS.delete(key);
        }
      },
      () => {
        if (REBOUND_STATE_WRITE_CHAINS.get(key) === tail) {
          REBOUND_STATE_WRITE_CHAINS.delete(key);
        }
      },
    );
    REBOUND_STATE_WRITE_CHAINS.set(key, tail);
    return strict ? chained : chained.catch(() => {});
  }

  getCapabilities(provider: string, accountKey: string | null): ProviderWindowCapabilities | undefined {
    if (!accountKey) return undefined;
    return this.capabilities.get(capabilityKey(provider, accountKey));
  }

  async forgetProvider(providerId?: string): Promise<void> {
    await this.runSerialized(async () => {
      await this.ensureLoaded();
      let changed = false;
      let pumpChanged = false;
      for (const [k, rec] of this.windows) {
        if (!providerId || rec.provider === providerId) {
          this.windows.delete(k);
          changed = true;
        }
      }
      for (const k of Array.from(this.capabilities.keys())) {
        if (!providerId || k.startsWith(`${providerId}::`)) {
          this.capabilities.delete(k);
          changed = true;
        }
      }
      for (const k of Array.from(this.pumpConfirmations.keys())) {
        const parts = k.split(":");
        if (!providerId || parts[1] === providerId) {
          this.pumpConfirmations.delete(k);
          pumpChanged = true;
        }
      }
      if (changed) {
        await this.persistState(false);
      }
      if (pumpChanged) {
        await this.persistPumpState(false);
      }
    });
  }

  /**
   * Entry point wired to pre-merge usage commits (both `refreshBaseUsage` and `AntigravityUsage`).
   * Runs thaw + rebound state updates serialized, then schedules detached async dispatch AFTER all
   * internal locks release (H9).
   */
  async observeSamples(
    samples: readonly ProviderObservationEvidence[],
    paseo: Paseo | null,
    nowOverride?: number,
  ): Promise<{ thawed: ThawedCooldownEvent[]; rebounded: ConfirmedQuotaReboundEvent[] }> {
    const resolvedPaseo = this.persistentPaseo ?? paseo;
    if (resolvedPaseo && !this.persistentPaseo) this.lastPaseo = resolvedPaseo;
    if (this.disposed || samples.length === 0) {
      return { thawed: [], rebounded: [] };
    }

    this.activeObservations += 1;
    try {
      const nowMs = nowOverride ?? this.nowMs();
      const config = this.getConfig();
      const reboundPolicy = config.recovery.quotaRebound;

    // Step 1: Self-healing cooldown thaw (runs under CooldownStore's own lock, released on return).
    const providerMetaForObs = this.deps.usageCache.peekProviderMeta();
    const metaMapForObs = buildProviderMetaMap(providerMetaForObs);
    const thawed = await this.deps.cooldownStore
      .observeSamplesForThaw(samples, {
        nowMs,
        thawBelowPct: reboundPolicy.thawBelowPct,
        weeklyCutoffPct: config.policy.weeklyCutoffPct,
        sessionCutoffPct: config.policy.sessionCutoffPct,
        getCapabilities: (provider, acctKey) => this.getCapabilities(provider, acctKey),
        providerMeta: metaMapForObs,
      })
      .catch(() => [] as ThawedCooldownEvent[]);

    // Step 2: Update per-window capabilities, high-water marks, and rebound confirmation state.
    const confirmedEvents: Array<{
      event: ConfirmedQuotaReboundEvent;
      sample: ProviderObservationEvidence;
    }> = [];

    if (reboundPolicy.enabled) {
      await this.runSerialized(async () => {
        await this.ensureLoaded();
        let dirty = false;

        for (const sample of samples) {
          if (
            !sample.accountKey ||
            sample.isConflicting ||
            sample.isMetered ||
            sample.isFreeOrProtected ||
            sample.authStatus === "unauthenticated" ||
            !isFreshObservationTime(sample.observedAtMs, nowMs)
          ) {
            continue;
          }
          // Skip whole slot when opted into paid/unmarked/expired/mismatched credits burn so
          // rebound tracking never fires for self-paid or stale credits slots.
          if (
            isBlockedByNoCreditsBurn(config.providerControls[sample.provider], {
              nowMs,
              accountKey: this.deps.usageCache.getStableAccountKey(sample.provider),
              sampleAccountKey: sample.accountKey,
              providerId: sample.provider,
              revokedProviders: this.deps.usageCache.peekRevokedCreditsBurnProviders(),
              hasCreditsBalance: Boolean(
                sample.hasPaidCredits ||
                  sample.creditsState === "positive" ||
                  sample.creditsState === "unknown" ||
                  this.deps.usageCache.peekKnownCreditsProviders().has(sample.provider),
              ),
              creditsFresh: isFreshCreditsObservationTime(
                sample.creditsObservedAtMs ?? sample.observedAtMs,
                nowMs,
              ),
            })
          ) {
            continue;
          }
          if (config.providerControls[sample.provider]?.paused === true) {
            continue;
          }

          const capKey = capabilityKey(sample.provider, sample.accountKey);
          const prevCap = this.capabilities.get(capKey);
          let effectiveWindows: readonly WindowSampleEvidence[] = sample.windows;
          if (isAntigravityFamily(sample.provider, metaMapForObs)) {
            // Validate each Antigravity pool independently via the canonical classifier so a
            // disabled/unactivated `3p-5h` never discards `3p-weekly` or the sibling `gemini` pool,
            // while partially-consumed incomplete pools stay rejected (F9).
            const validAgyWindows: WindowSampleEvidence[] = [];
            for (const pool of ["gemini", "3p"] as const) {
              const poolWins = sample.windows.filter((w) => w.modelPool === pool);
              if (poolWins.length === 0) continue;
              const classified = classifyAntigravityPool({
                pool,
                windows: poolWins,
                nowMs,
                weeklyCutoffPct: config.policy.weeklyCutoffPct,
                sessionCutoffPct: config.policy.sessionCutoffPct,
              });
              if (classified.kind === "missing" || classified.kind === "incomplete") {
                continue;
              }
              validAgyWindows.push(...poolWins);
            }
            if (validAgyWindows.length === 0) continue;
            effectiveWindows = validAgyWindows;
          } else if (prevCap) {
            // F6: Reject partial samples missing historically observed windows BEFORE mutating high-water
            // or pending-rebound state so partial+0 glitches can never trigger a false rebound.
            const hasSession = sample.windows.some((w) => w.windowKind === "session");
            const hasWeekly = sample.windows.some((w) => w.windowKind === "weekly");
            const hasMonthly = sample.windows.some((w) => w.windowKind === "monthly");
            if (
              (prevCap.hasFiveHourWindow && !hasSession) ||
              (prevCap.hasWeeklyWindow && !hasWeekly) ||
              (prevCap.hasMonthlyWindow && !hasMonthly)
            ) {
              continue;
            }
          }

          const effectiveSample: ProviderObservationEvidence =
            effectiveWindows === sample.windows ? sample : { ...sample, windows: effectiveWindows };
          const nextCap = updateCapabilitiesFromSample(prevCap, effectiveSample, nowMs);
          if (
            !prevCap ||
            prevCap.hasFiveHourWindow !== nextCap.hasFiveHourWindow ||
            prevCap.hasWeeklyWindow !== nextCap.hasWeeklyWindow ||
            prevCap.hasMonthlyWindow !== nextCap.hasMonthlyWindow ||
            prevCap.hasGeminiPool !== nextCap.hasGeminiPool ||
            prevCap.hasPartnerPool !== nextCap.hasPartnerPool
          ) {
            this.capabilities.set(capKey, nextCap);
            dirty = true;
          }

          if (sample.refreshSeq === undefined) continue;
          for (const w of effectiveWindows) {
            const key = windowStateKey(sample.provider, sample.accountKey, w.windowId);
            const existing = this.windows.get(key);
            const cutoffPct =
              w.windowKind === "session"
                ? config.policy.sessionCutoffPct
                : config.policy.weeklyCutoffPct;
            const stepped = stepWindowReboundState({
              existing,
              provider: sample.provider,
              accountKey: sample.accountKey,
              window: w,
              observedAtMs: sample.observedAtMs,
              probeId: sample.probeId,
              refreshSeq: sample.refreshSeq,
              nowMs,
              reboundPolicy,
              cutoffPct,
            });
            if (stepped.changed) {
              this.windows.set(key, stepped.next);
              if (
                stepped.next.windowKind !== "session" &&
                typeof stepped.next.lastReboundAtMs === "number" &&
                Number.isFinite(stepped.next.lastReboundAtMs)
              ) {
                this.deps.usageCache.recordConfirmedRebound(
                  stepped.next.provider,
                  stepped.next.accountKey,
                  stepped.next.windowId,
                  stepped.next.lastReboundAtMs,
                );
              }
              dirty = true;
            }
            if (stepped.confirmed) {
              confirmedEvents.push({ event: stepped.confirmed, sample: effectiveSample });
            }
          }

          // Cross-window re-evaluation (H6): when a short 5h window recovers below the Manager
          // headroom threshold, re-check any long-horizon rebound on the same pool that was
          // previously deferred while 5h was exhausted.
          const sessionLimit = Math.min(
            MANAGER_SHORT_WINDOW_MAX_USED_PCT,
            config.policy.sessionCutoffPct,
          );
          for (const w of effectiveWindows) {
            if (w.windowKind !== "session" || w.usedPct >= sessionLimit) continue;
            for (const [recKey, rec] of this.windows) {
              if (
                rec.provider !== sample.provider ||
                rec.accountKey !== sample.accountKey ||
                rec.windowKind === "session" ||
                rec.modelPool !== w.modelPool ||
                !rec.deferredShortWindowWake
              ) {
                continue;
              }
              const deferred = rec.deferredShortWindowWake;
              if (nowMs - deferred.confirmedAtMs > DEFERRED_SHORT_WINDOW_MAX_AGE_MS) {
                this.windows.set(recKey, { ...rec, deferredShortWindowWake: null });
                dirty = true;
                continue;
              }
              const matchingLong = sample.windows.find((sw) => sw.windowId === rec.windowId);
              if (!matchingLong) continue;
              // F10: Re-verify current drop, remaining %, and long-window stop on deferred resumption!
              const currentDropPp = deferred.fromHighWaterUsedPct - matchingLong.usedPct;
              const minDropPp = reboundPolicy.minDropPp ?? DEFAULT_REBOUND_MIN_DROP_PP;
              const minRemainingPct =
                reboundPolicy.minRemainingPct ?? DEFAULT_REBOUND_MIN_REMAINING_PCT;
              const longDeclaredAtMs = parseStrictIsoTzMs(config.policy.codexFast.earlyResetDeclaredAt);
              const longReboundedAfterDeclared = Boolean(
                longDeclaredAtMs !== null &&
                  Number.isFinite(longDeclaredAtMs) &&
                  typeof rec.lastReboundAtMs === "number" &&
                  rec.lastReboundAtMs > longDeclaredAtMs,
              );
              const longIsExpiring = evaluateEffectiveExpiringWindow({
                baseFamily: resolveProviderBaseFamily(
                  rec.provider,
                  this.deps.usageCache.peekProviderMeta(),
                ),
                upstreamResetMs: matchingLong.resetsAtMs,
                durationSeconds: matchingLong.durationSeconds,
                remainingPct: matchingLong.remainingPct,
                observedAtMs: sample.observedAtMs,
                reboundedAfterDeclaredAt: longReboundedAfterDeclared,
                policy: config.policy,
                nowMs,
              }).isExpiring;
              const longStopLimit = longIsExpiring
                ? Math.min(SURPLUS_EXPIRING_STOP_PCT, config.policy.weeklyCutoffPct)
                : Math.min(SURPLUS_NORMAL_STOP_PCT, config.policy.weeklyCutoffPct);

              this.windows.set(recKey, { ...rec, deferredShortWindowWake: null });
              dirty = true;
              if (
                currentDropPp < minDropPp ||
                matchingLong.remainingPct < minRemainingPct ||
                matchingLong.usedPct >= longStopLimit
              ) {
                continue;
              }
              const beforeUrg = computeWindowUrgency({
                remainingPct: Math.max(0, 100 - deferred.fromHighWaterUsedPct),
                resetsAtMs: deferred.fromResetsAtMs,
                nowMs: deferred.confirmedAtMs,
                windowKind: rec.windowKind,
                durationSeconds: matchingLong.durationSeconds,
              });
              const afterUrg = computeWindowUrgency({
                remainingPct: matchingLong.remainingPct,
                resetsAtMs: matchingLong.resetsAtMs,
                nowMs,
                windowKind: rec.windowKind,
                durationSeconds: matchingLong.durationSeconds,
              });
              confirmedEvents.push({
                sample,
                event: {
                  provider: rec.provider,
                  accountKey: rec.accountKey,
                  windowId: rec.windowId,
                  windowKind: rec.windowKind,
                  ...(rec.modelPool ? { modelPool: rec.modelPool } : {}),
                  reboundKind: deferred.reboundKind,
                  fromHighWaterUsedPct: deferred.fromHighWaterUsedPct,
                  usedPct: matchingLong.usedPct,
                  remainingPct: matchingLong.remainingPct,
                  dropPp: currentDropPp,
                  resetsAtMs: matchingLong.resetsAtMs,
                  fromResetsAtMs: deferred.fromResetsAtMs,
                  durationSeconds: matchingLong.durationSeconds,
                  observedAtMs: sample.observedAtMs,
                  dropEpisode: deferred.dropEpisode,
                  urgencyBefore: beforeUrg.urgency,
                  urgencyAfter: afterUrg.urgency,
                  baselineUrgency: afterUrg.baseline,
                  hoursToReset: afterUrg.hoursToReset,
                  deferredResume: true,
                },
              });
            }
          }
        }

        if (dirty) {
          await this.persistState(false);
        }
      });
    }

    // Step 3: Enqueue coalesced wake events and dispatch asynchronously AFTER all locks release (H9).
    for (const t of thawed) {
      if (!t.accountKey) continue;
      const sample = samples.find(
        (s) =>
          s.provider === t.provider &&
          s.accountKey === t.accountKey &&
          (t.scope === "google-ai-ultra" ? s.ompGoogleUltra === true : true),
      );
      const drainKey = `thaw:${t.provider}:${t.accountKey}:${t.modelPool ?? "*"}:${t.windowKind}`;
      if (!this.pendingDrain.has(drainKey)) {
        this.pendingDrain.set(drainKey, {
          wakeRequest: {
            provider: t.provider,
            accountKey: t.accountKey,
            ...(t.modelPool ? { modelPool: t.modelPool } : {}),
            windowKind: t.windowKind,
            ...(t.windowId ? { windowId: t.windowId } : {}),
            source: "thaw",
            sample,
            capabilities: this.getCapabilities(t.provider, t.accountKey),
          },
          sample,
        });
      }
    }

    for (const { event, sample } of confirmedEvents) {
      const drainKey = `rebound:${event.provider}:${event.accountKey}:${event.windowId}:ep${event.dropEpisode}:${event.deferredResume ? "def" : "now"}`;
      this.pendingDrain.set(drainKey, {
        wakeRequest: {
          provider: event.provider,
          accountKey: event.accountKey,
          ...(event.modelPool ? { modelPool: event.modelPool } : {}),
          windowKind: event.windowKind,
          windowId: event.windowId,
          source: event.deferredResume ? "deferred_short_window" : "rebound",
          sample,
          capabilities: this.getCapabilities(event.provider, event.accountKey),
        },
        reboundEvent: event,
        sample,
      });
    }

    const activePaseo = this.persistentPaseo ?? paseo ?? this.lastPaseo;
    if (this.pendingDrain.size > 0 && activePaseo) {
      this.scheduleDrain(activePaseo);
    }

    return {
      thawed,
      rebounded: confirmedEvents.map((item) => item.event),
    };
    } finally {
      this.activeObservations -= 1;
      if (this.activeObservations === 0) {
        for (const resolveFn of this.observationIdleResolvers.splice(0)) {
          resolveFn();
        }
      }
    }
  }

  /**
   * Coalesced refresh-cycle hook wired to `usageCache.subscribeRefreshCycle` (H3).
   * Fires on every completed periodic refresh (including empty/failed refreshes) without adding any
   * new timer so steady expiring surplus and pending wake outcomes are always evaluated.
   */
  onRefreshCycle(cycle: RefreshCycleNotice, paseo: Paseo | null): void {
    const resolvedPaseo = this.persistentPaseo ?? paseo;
    if (resolvedPaseo && !this.persistentPaseo) this.lastPaseo = resolvedPaseo;
    if (this.disposed) return;
    const prev = this.pendingPumpCheck;
    let mergedProviders: Set<string> | null = null;
    if (prev?.refreshedProviders && cycle.refreshedProviders) {
      mergedProviders = new Set<string>([
        ...prev.refreshedProviders,
        ...cycle.refreshedProviders,
      ]);
    } else if (cycle.refreshedProviders) {
      mergedProviders = new Set<string>(cycle.refreshedProviders);
    } else if (prev?.refreshedProviders) {
      mergedProviders = new Set<string>(prev.refreshedProviders);
    }
    this.pendingPumpCheck = {
      nowMs: cycle.nowMs,
      refreshSeq: cycle.refreshSeq,
      failedProviders: prev?.failedProviders === null || (cycle.failed && !cycle.refreshedProviders?.size)
        ? null
        : new Set([...(prev?.failedProviders ?? []), ...(cycle.failed ? cycle.refreshedProviders ?? [] : [])]),
      refreshedProviders: mergedProviders,
    };
    const activePaseo = this.persistentPaseo ?? paseo ?? this.lastPaseo;
    if (activePaseo) {
      this.scheduleDrain(activePaseo);
    }
  }

  private scheduleDrain(paseo: Paseo): void {
    if (this.disposed || this.drainScheduled || this.draining) return;
    this.drainScheduled = true;
    queueMicrotask(() => {
      this.drainScheduled = false;
      if (this.disposed) {
        this.resolveDrainWaiters();
        return;
      }
      void this.drainPending(paseo);
    });
  }

  private async drainPending(paseo: Paseo): Promise<void> {
    if (this.draining || this.disposed) return;
    this.draining = true;
    try {
      while (!this.disposed && (this.pendingDrain.size > 0 || this.pendingPumpCheck !== null)) {
        // Ensure any concurrent observeSamples() from the same refresh cycle finishes thawing
        // cooldowns, updating pendingRebound, and enqueueing P1/P2 items before P3 pump runs.
        if (this.activeObservations > 0) {
          await this.waitForActiveObservations();
          if (this.disposed) break;
        }
        const batch = Array.from(this.pendingDrain.values());
        this.pendingDrain.clear();
        const pumpCheck = this.pendingPumpCheck;
        this.pendingPumpCheck = null;

        const sharedBudgetByProvider = new Map<string, number>();
        const p1ResumedAgentIds = new Set<string>();
        const resumedPools: ReboundWakeRequest[] = [];
        let p1ResumedTotal = 0;
        // Priority 1 runs FIRST for every thawed/rebounded item, sharing one per-provider budget (F8).
        for (const item of batch) {
          if (this.disposed || !this.isUsable()) break;
          const cfg = this.getConfig();
          if (!cfg.recovery.enabled || !cfg.recovery.quotaRebound.enabled) break;
          const resumed = await this.deps
            .triggerAutoResumeWake(paseo, {
              ...item.wakeRequest,
              sharedBudgetByProvider,
              resumedAgentIdsOut: p1ResumedAgentIds,
            })
            .catch(() => 0);
          if (resumed > 0) resumedPools.push(item.wakeRequest);
          p1ResumedTotal += resumed;
        }

        // Priority 2 runs ONLY for confirmed high-urgency long-horizon rebounds.
        for (const item of batch) {
          if (this.disposed || !this.isUsable()) break;
          if (!item.reboundEvent || !item.sample) continue;
          await this.maybeWakeManagers(
            paseo,
            item.reboundEvent,
            item.sample,
            p1ResumedTotal,
            p1ResumedAgentIds,
          ).catch((error) => {
            console.warn("[smart-router:quota-rebound] manager wake failed", error);
          });
        }

        // Priority 3: Expiring surplus pump + pending wake outcome settlement (H3–H7).
        if (pumpCheck && !this.disposed && this.isUsable()) {
          await this.runExpiringSurplusPumpCycle(
            paseo,
            pumpCheck,
            resumedPools,
          ).catch((error) => {
            console.warn("[smart-router:expiring-pump] pump cycle failed", error);
          });
        }
      }
    } finally {
      this.draining = false;
      const nextPaseo = this.persistentPaseo ?? this.lastPaseo;
      if (
        !this.disposed &&
        (this.pendingDrain.size > 0 || this.pendingPumpCheck !== null) &&
        nextPaseo
      ) {
        this.scheduleDrain(nextPaseo);
      } else {
        this.resolveDrainWaiters();
      }
    }
  }

  private async checkAntigravityNoCredits(providerId: string): Promise<boolean> {
    if (this.deps.checkAntigravityNoCredits) {
      return this.deps.checkAntigravityNoCredits(providerId);
    }
    return hasAntigravityNoCreditsLaunch(providerId, this.deps.paseoHome ?? resolvePaseoHome());
  }

  private async isQualityBrakeTripped(brakePath: string | undefined, nowMs: number): Promise<boolean> {
    if (!brakePath?.trim()) return false;
    // Fail closed whenever an external quality-brake file is configured but unreadable or tripped (C3).
    try {
      const resolved = expandHomePath(brakePath.trim(), this.deps.homeOverride);
      const read = await readRegularNonSymlinkFileDetailed(resolved);
      if (read.kind !== "ok") return true;
      const parsed = qualityBrakeFileSchema.safeParse(JSON.parse(read.content));
      if (!parsed.success) return true;
      if (parsed.data.paused === true) return true;
      if (typeof parsed.data.consecutiveDiscards === "number" && parsed.data.consecutiveDiscards >= 2) {
        return true;
      }
      if (parsed.data.pausedUntilIso) {
        const untilMs = Date.parse(parsed.data.pausedUntilIso);
        if (!Number.isFinite(untilMs) || untilMs > nowMs) return true;
      }
      return false;
    } catch {
      return true;
    }
  }

  private async inspectLocalHostActivity(paseo: Paseo): Promise<HostActivity | null> {
    let cursor: string | undefined;
    const activity = emptyHostActivity();
    let sawAll = false;
    for (let pageIdx = 0; pageIdx < MAX_AGENT_LIST_PAGES; pageIdx += 1) {
      const page = await paseo.agents
        .list({
          includeBackground: true,
          page: { limit: 200, ...(cursor ? { cursor } : {}) },
        })
        .catch(() => null);
      if (!page) return null;
      for (const { agent } of page.entries) recordActivity(activity, agent);
      if (!page.pageInfo?.hasMore) {
        sawAll = true;
        break;
      }
      if (!page.pageInfo.nextCursor) return null;
      cursor = page.pageInfo.nextCursor;
    }
    return sawAll ? activity : null;
  }

  private async collectActiveNonHelperAgentIds(paseo: Paseo): Promise<Set<string> | null> {
    const snap = await this.inspectLocalHostActivity(paseo);
    return snap ? snap.busyAgentIds : null;
  }

  private async inspectPeerHostsActivity(
    paseo: Paseo,
    peers: ReadonlyArray<{ serverId: string }>,
  ): Promise<Map<string, HostActivity>> {
    const byPeer = new Map<string, HostActivity>();
    if (peers.length === 0) return byPeer;
    // Bound every peer under one shared wall-clock budget in parallel so slow/offline peers
    // cannot sequentially exhaust the 60s credits freshness TTL.
    await Promise.all(
      peers.map(async (peer) => {
        let remote: Paseo | null = null;
        let timedOut = false;
        const deadlineMs = Date.now() + PEER_OUTCOME_TIMEOUT_MS;
        const remainingMs = () => Math.max(1, deadlineMs - Date.now());
        try {
          const clientPromise = paseo.hosts.client(peer.serverId).then((client) => {
            if (timedOut) {
              void client.dispose().catch(() => {});
              return null;
            }
            remote = client;
            return client;
          });
          const connected = await withBoundedTimeout(clientPromise, remainingMs());
          if (!connected) return;
          const activity = emptyHostActivity();
          let cursor: string | undefined;
          let sawAll = false;
          for (let pageIdx = 0; pageIdx < MAX_AGENT_LIST_PAGES; pageIdx += 1) {
            if (Date.now() >= deadlineMs) break;
            const page = await withBoundedTimeout(
              connected.agents
                .list({
                  includeBackground: true,
                  sort: [{ key: "created_at", direction: "desc" }],
                  page: { limit: 200, ...(cursor ? { cursor } : {}) },
                })
                .catch(() => null),
              remainingMs(),
            );
            if (!page) break;
            for (const { agent } of page.entries) recordActivity(activity, agent);
            if (!page.pageInfo?.hasMore) {
              sawAll = true;
              break;
            }
            if (!page.pageInfo.nextCursor) break;
            cursor = page.pageInfo.nextCursor;
          }
          if (sawAll) byPeer.set(peer.serverId, activity);
        } catch {
          // An absent entry blocks rolling_timer_unactivated ignition fail-closed only.
        } finally {
          timedOut = true;
          if (remote) {
            const toDispose: Paseo = remote;
            void toDispose.dispose().catch(() => {});
          }
        }
      }),
    );
    return byPeer;
  }

  private async resolveLocalManagerTarget(
    paseo: Paseo,
    target: QuotaReboundTargetConfig,
  ): Promise<ListedAgent | null> {
    if (target.agentId) {
      const refreshed = await paseo.agents.ref(target.agentId).refresh().catch(() => null);
      const agent = refreshed?.agent;
      if (!agent || !isLiveBotChat(agent) || isHiddenHelperAgent(agent) || !residentBot(agent)) {
        return null;
      }
      return agent as ListedAgent;
    }

    const needle = target.botMatch.trim().toLowerCase();
    if (!needle) return null;
    let cursor: string | undefined;
    let sawAll = false;
    const matches: Array<{ agent: ListedAgent; groupKey: string }> = [];

    for (let pageIdx = 0; pageIdx < MAX_AGENT_LIST_PAGES; pageIdx += 1) {
      const page = await paseo.agents
        .list({
          includeBackground: true,
          sort: [{ key: "created_at", direction: "desc" }],
          page: { limit: 200, ...(cursor ? { cursor } : {}) },
        })
        .catch(() => null);
      if (!page) return null;
      for (const entry of page.entries) {
        const agent = entry.agent;
        if (!isLiveBotChat(agent) || isHiddenHelperAgent(agent)) continue;
        const bot = residentBot(agent);
        if (!bot) continue;
        const displayName = botDisplayName(bot, {
          agentTitle: agent.title,
          workspaceTitle: entry.project?.workspaceName,
        });
        if (
          displayName.toLowerCase().includes(needle) ||
          (agent.title ?? "").toLowerCase().includes(needle)
        ) {
          matches.push({ agent, groupKey: managerTargetKey(agent, bot) });
        }
      }
      if (!page.pageInfo?.hasMore) {
        sawAll = true;
        break;
      }
      if (!page.pageInfo.nextCursor) return null;
      cursor = page.pageInfo.nextCursor;
    }
    if (!sawAll || matches.length === 0) return null;
    if (new Set(matches.map((m) => m.groupKey)).size !== 1) return null;
    return matches[0]!.agent;
  }

  private async verifyManagerExecutionSafety(params: {
    botAgent: ListedAgent;
    config: SmartRouterConfig;
    providerMeta: readonly ProviderRuntimeMeta[];
    knownProtectedProviders: ReadonlySet<string>;
    disabledProviders: ReadonlySet<string>;
    cooldowns: Awaited<ReturnType<CooldownStore["listActive"]>>;
    nowMs: number;
  }): Promise<boolean> {
    const { botAgent, config, providerMeta, knownProtectedProviders, disabledProviders, cooldowns, nowMs } =
      params;
    // C2: Refuse queueing onto a Manager mid-turn, while ignoring control-plane waitingOn/backgroundWork.
    if (managerExecuting(botAgent)) {
      return false;
    }
    const provider = botAgent.provider;
    if (!provider) return false;
    const metaMap = buildProviderMetaMap(providerMeta);
    const meta = metaMap.get(provider);
    const control = config.providerControls[provider];
    // C2: Manager's own execution provider must NEVER burn paid credits or metered APIs.
    if (control?.allowCreditsBurn === true || control?.paused === true) return false;
    if (disabledProviders.has(provider)) return false;
    if (knownProtectedProviders.has(provider)) return false;
    if (meta?.hasApiKeyEnv || meta?.billingMode === "metered" || control?.billingMode === "metered") {
      return false;
    }
    if (isAntigravityFamily(provider, metaMap)) {
      const noG1 = await this.checkAntigravityNoCredits(provider).catch(() => false);
      if (!noG1) return false;
    }

    const { model: botModel } = readAgentProviderAndModel(botAgent);
    // F2: Fail closed when Manager execution evidence is missing or conflicting with routing cache!
    const botReports = this.deps.usageCache
      .peekReports()
      .filter((r) => matchesUsage(r, provider, botModel));
    if (hasConflictingUsageReports(botReports)) return false;
    const botSample = this.deps.usageCache.peekLatestEvidence(provider, botModel);
    if (!botSample) return false;
    const admission = evaluateStrictSubscriptionAdmission({
      provider,
      model: botModel,
      sample: botSample,
      policy: config.policy,
      providerControls: config.providerControls,
      providerMeta: metaMap,
      disabledProviders,
      disabledFamilies: config.cluster.disabledFamilies,
      knownProtectedProviders,
      knownCreditsProviders: this.deps.usageCache.peekKnownCreditsProviders(),
      revokedCreditsProviders: this.deps.usageCache.peekRevokedCreditsBurnProviders(),
      getAccountKey: (prov) => this.deps.usageCache.getStableAccountKey(prov),
      cooldowns,
      capabilities: this.getCapabilities(provider, botSample.accountKey),
      reboundedAfterDeclaredAtKeys: this.deps.usageCache.peekReboundedWindowKeysAfter(
        parseStrictIsoTzMs(config.policy.codexFast.earlyResetDeclaredAt),
      ),
      nowMs,
      requireShortWindowHeadroomForManager: false,
    });
    return admission.admitted;
  }

  private targetStillAuthorized(params: {
    liveTargets: readonly QuotaReboundTargetConfig[];
    originalTarget: QuotaReboundTargetConfig;
    eventFamily: ReturnType<typeof resolveModelFamily>;
    selfServerId: string | null;
  }): boolean {
    const { liveTargets, originalTarget, eventFamily, selfServerId } = params;
    const origNeedle = originalTarget.botMatch.trim().toLowerCase();
    return liveTargets.some((candidate) => {
      const idMatch = originalTarget.agentId
        ? candidate.agentId === originalTarget.agentId
        : !candidate.agentId && candidate.botMatch.trim().toLowerCase() === origNeedle;
      if (!idMatch) return false;
      if (candidate.families && candidate.families.length > 0 && !candidate.families.includes(eventFamily)) {
        return false;
      }
      if (candidate.serverId && (!selfServerId || candidate.serverId !== selfServerId)) {
        return false;
      }
      return true;
    });
  }

  private async maybeWakeManagers(
    paseo: Paseo,
    event: ConfirmedQuotaReboundEvent,
    sample: ProviderObservationEvidence,
    p1ResumedCount: number,
    p1ResumedAgentIds: ReadonlySet<string>,
  ): Promise<void> {
    const config = this.getConfig();
    const reboundPolicy = config.recovery.quotaRebound;
    if (
      !config.recovery.enabled ||
      !reboundPolicy.enabled ||
      !reboundPolicy.managerWakeEnabled ||
      reboundPolicy.managerTargets.length === 0
    ) {
      return;
    }
    if (!qualifiesForManagerUrgency({ event, policy: config.policy, reboundPolicy })) {
      return;
    }

    const nowMs = this.nowMs();
    const pumpCreditsProviders = Object.entries(config.providerControls)
      .filter(([, ctrl]) => ctrl?.allowCreditsBurn === true || ctrl?.creditsKind === "expiring_free")
      .map(([id]) => id);
    await this.deps.usageCache
      .refreshDefaultHomeApiKeys({ creditsProviders: pumpCreditsProviders })
      .catch(() => {});
    const [hostProviders, providerMeta, knownProtected, knownCredits, revokedCredits, cooldowns] =
      await Promise.all([
        this.deps.usageCache.getHostProviders(paseo).catch(() => this.deps.usageCache.peekHostProviders()),
        this.deps.usageCache.getProviderMeta().catch(() => this.deps.usageCache.peekProviderMeta()),
        this.deps.usageCache.getKnownProtectedProviders().catch(() => this.deps.usageCache.peekKnownProtectedProviders()),
        this.deps.usageCache.getKnownCreditsProviders().catch(() => this.deps.usageCache.peekKnownCreditsProviders()),
        this.deps.usageCache
          .getRevokedCreditsBurnProviders()
          .catch(() => this.deps.usageCache.peekRevokedCreditsBurnProviders()),
        this.deps.cooldownStore.listActive(nowMs).catch(() => this.deps.cooldownStore.peekActive(nowMs)),
      ]);

    const repModel = representativeModelForEvent(
      event.provider,
      event.modelPool,
      sample.ompGoogleUltra,
    );
    const metaMap = buildProviderMetaMap(providerMeta);
    const eventReports = this.deps.usageCache
      .peekReports()
      .filter((r) => matchesUsage(r, event.provider, repModel));
    if (hasConflictingUsageReports(eventReports)) return;
    const liveEventSampleAtStart =
      this.deps.usageCache.peekLatestEvidence(event.provider, repModel) ?? sample;
    const admission = evaluateStrictSubscriptionAdmission({
      provider: event.provider,
      model: repModel,
      sample: liveEventSampleAtStart,
      policy: config.policy,
      providerControls: config.providerControls,
      providerMeta: metaMap,
      disabledProviders: hostProviders.disabledProviders,
      disabledFamilies: config.cluster.disabledFamilies,
      knownProtectedProviders: knownProtected,
      knownCreditsProviders: knownCredits,
      revokedCreditsProviders: revokedCredits,
      getAccountKey: (prov) => this.deps.usageCache.getStableAccountKey(prov),
      cooldowns,
      capabilities: this.getCapabilities(event.provider, event.accountKey),
      reboundedAfterDeclaredAtKeys: this.deps.usageCache.peekReboundedWindowKeysAfter(
        parseStrictIsoTzMs(config.policy.codexFast.earlyResetDeclaredAt),
      ),
      nowMs,
      requireShortWindowHeadroomForManager: true,
    });

    if (!admission.admitted) {
      // Cross-window deferral (H6, F10): when weekly rebounded while 5h is above stop OR under a
      // session-only cooldown, save deferred wake so the next fresh healthy 5h reading re-evaluates cleanly.
      if (
        (admission.reason === "session_window_above_stop" ||
          admission.reason === "in_cooldown_session") &&
        !event.deferredResume
      ) {
        await this.runSerialized(async () => {
          await this.ensureLoaded();
          const key = windowStateKey(event.provider, event.accountKey, event.windowId);
          const rec = this.windows.get(key);
          if (!rec) return;
          this.windows.set(key, {
            ...rec,
            deferredShortWindowWake: {
              reboundKind: event.reboundKind,
              dropEpisode: event.dropEpisode,
              fromHighWaterUsedPct: event.fromHighWaterUsedPct,
              reboundedUsedPct: event.usedPct,
              reboundedRemainingPct: event.remainingPct,
              resetsAtMs: event.resetsAtMs,
              fromResetsAtMs: event.fromResetsAtMs,
              confirmedAtMs: nowMs,
              ...(event.modelPool ? { modelPool: event.modelPool } : {}),
            },
          });
          await this.persistState(false);
        });
      }
      return;
    }

    // C2: Rebounding Antigravity source must explicitly enforce `useG1Credits: false`.
    if (isAntigravityFamily(event.provider, metaMap)) {
      const noG1 = await this.checkAntigravityNoCredits(event.provider).catch(() => false);
      if (!noG1) return;
    }

    // C3: External quality brake check (fail closed when configured).
    if (await this.isQualityBrakeTripped(reboundPolicy.qualityBrakePath, nowMs)) {
      return;
    }

    // M5: Objective hardware backpressure (CPU/RAM/disk/worktree/matched-process headroom) —
    // fail closed when local telemetry is unavailable, degraded, or under resource pressure.
    const collectLocalHealth = async (sampleNowMs: number): Promise<HostHealthSnapshot | null> => {
      if (!this.deps.clusterHealth) return null;
      return this.deps.clusterHealth
        .collectLocalHostHealth({
          paseo,
          config: this.getConfig(),
          usageCache: this.deps.usageCache,
          cooldownStore: this.deps.cooldownStore,
          refresh: false,
          nowMs: sampleNowMs,
        })
        .catch(() => null);
    };
    let latestHealth = await collectLocalHealth(nowMs);
    if (!hasObjectiveHardwareHeadroom(latestHealth, this.getConfig())) return;
    const activeAgentIds = await this.collectActiveNonHelperAgentIds(paseo);
    if (activeAgentIds === null) return;
    const observedActiveIds = new Set<string>(activeAgentIds);
    for (const resumedId of p1ResumedAgentIds) {
      observedActiveIds.add(resumedId);
    }

    const selfServerId =
      (await paseo.hosts
        ?.list?.()
        .then((res) => res.self?.serverId ?? null)
        .catch(() => null)) ?? null;
    const eventFamily = resolveModelFamily(event.provider, repModel, metaMap);

    for (const target of reboundPolicy.managerTargets) {
      if (this.disposed || !this.isUsable()) break;
      const iterCfg = this.getConfig();
      if (!hasObjectiveHardwareHeadroom(latestHealth, iterCfg)) break;
      if (target.families && target.families.length > 0 && !target.families.includes(eventFamily)) {
        continue;
      }
      // Single-dispatcher ownership across linked hosts (H10): only wake targets bound to this host.
      if (target.serverId && selfServerId && target.serverId !== selfServerId) {
        continue;
      }
      if (target.serverId && !selfServerId) {
        continue;
      }
      if (target.requireLocalHost === false && target.serverId && target.serverId !== selfServerId) {
        continue;
      }

      const botAgent = await this.resolveLocalManagerTarget(paseo, target);
      if (!botAgent) continue;

      const safeManager = await this.verifyManagerExecutionSafety({
        botAgent,
        config: iterCfg,
        providerMeta,
        knownProtectedProviders: knownProtected,
        disabledProviders: hostProviders.disabledProviders,
        cooldowns: this.deps.cooldownStore.peekActive(this.nowMs()),
        nowMs: this.nowMs(),
      });
      if (!safeManager) continue;

      // F9: Deduplicate strictly by canonical resolved Manager identity (independent of target config alias).
      const targetKey = managerTargetKey(botAgent);
      const cycle = resetCycleBucket(event.resetsAtMs);
      const deliveryKey = `${event.provider}:${event.accountKey}:${event.windowId}:${cycle}:ep${event.dropEpisode}:${targetKey}`;
      const messageId = `smart-router:quota-rebound:${createHash("sha256").update(deliveryKey).digest("hex").slice(0, 16)}`;

      // Crash-safe persist-before-send claim (H6, H7, H10): cross-check pump state in the same
      // serialized lock and abort before send if disk claim fails or state is corrupted.
      let prevLastWakeBeforeClaim: number | undefined;
      const claimed = await this.runSerialized(async () => {
        await this.ensureLoaded();
        if (this.reboundStateCorrupted || this.pumpStateCorrupted) return false;
        if (this.inFlightManagerTargets.has(targetKey)) return false;
        const checkNow = this.nowMs();
        if (this.deliveries.has(deliveryKey)) return false;
        const lastWakeMs = this.lastManagerWakeByTarget.get(targetKey) ?? 0;
        const latestReboundPolicy = this.getConfig().recovery.quotaRebound;
        if (checkNow - lastWakeMs < latestReboundPolicy.managerCooldownMinutes * 60_000) {
          return false;
        }
        const pumpState = this.pumpTargets.get(targetKey);
        const pumpSpacingMs = latestReboundPolicy.expiringPump.baseCooldownMinutes * 60_000;
        if (
          pumpState &&
          (pumpState.lastWakeStatus === "awaiting_outcome" ||
            checkNow < pumpState.cooldownUntilMs ||
            (pumpState.lastWakeAtMs !== null && checkNow - pumpState.lastWakeAtMs < pumpSpacingMs))
        ) {
          return false;
        }
        const prevDelivery = this.deliveries.get(deliveryKey);
        const prevLastWake = this.lastManagerWakeByTarget.get(targetKey);
        prevLastWakeBeforeClaim = prevLastWake;
        this.deliveries.set(deliveryKey, {
          status: "claimed",
          targetKey,
          messageId,
          claimedAtMs: checkNow,
          confirmedAtMs: null,
        });
        this.lastManagerWakeByTarget.set(targetKey, checkNow);
        try {
          await this.persistState(true);
          this.inFlightManagerTargets.add(targetKey);
          return true;
        } catch {
          if (prevDelivery) this.deliveries.set(deliveryKey, prevDelivery);
          else this.deliveries.delete(deliveryKey);
          if (prevLastWake !== undefined) this.lastManagerWakeByTarget.set(targetKey, prevLastWake);
          else this.lastManagerWakeByTarget.delete(targetKey);
          return false;
        }
      });

      if (!claimed) continue;

      try {
        // Sample objective host headroom BEFORE final bot refresh and quality-brake checks so
        // the async hardware probe never stales Manager busy status or quality brake state.
        const preSendHealth = await collectLocalHealth(this.nowMs());
        latestHealth = preSendHealth;

        // F3 & C2 & C4: Final pre-send re-verification AFTER async bot refresh!
        // Re-reads live config, target authorization, quality brake, capacity, source evidence,
        // and Manager execution safety right before `send`.
        const refreshedBot = await paseo.agents.ref(botAgent.id).refresh().catch(() => null);
        const liveBot = refreshedBot?.agent as ListedAgent | undefined;
        const liveCfg = this.getConfig();
        const preSendCreditsProviders = Object.entries(liveCfg.providerControls)
          .filter(([, ctrl]) => ctrl?.allowCreditsBurn === true || ctrl?.creditsKind === "expiring_free")
          .map(([id]) => id);
        await this.deps.usageCache
          .refreshDefaultHomeApiKeys({ creditsProviders: preSendCreditsProviders })
          .catch(() => {});
        const preSendNowMs = this.nowMs();
        const liveCooldowns = this.deps.cooldownStore.peekActive(preSendNowMs);
        const liveHostProviders = this.deps.usageCache.peekHostProviders();
        const effectiveDisabledProviders = liveHostProviders.snapshotLoaded
          ? liveHostProviders.disabledProviders
          : hostProviders.disabledProviders;
        const liveMeta = this.deps.usageCache.peekProviderMeta();
        const effectiveMeta = liveMeta.length > 0 ? liveMeta : providerMeta;
        const effectiveMetaMap = buildProviderMetaMap(effectiveMeta);
        const liveKnownProtected = this.deps.usageCache.peekKnownProtectedProviders();
        const effectiveKnownProtected =
          liveKnownProtected.size > 0 ? liveKnownProtected : knownProtected;
        const liveKnownCredits = this.deps.usageCache.peekKnownCreditsProviders();
        const effectiveKnownCredits =
          liveKnownCredits.size > 0 ? liveKnownCredits : knownCredits;
        const liveRevokedCredits = this.deps.usageCache.peekRevokedCreditsBurnProviders();

        const brakeTripped = await this.isQualityBrakeTripped(
          liveCfg.recovery.quotaRebound.qualityBrakePath,
          preSendNowMs,
        );
        const targetAuthorized = this.targetStillAuthorized({
          liveTargets: liveCfg.recovery.quotaRebound.managerTargets,
          originalTarget: target,
          eventFamily,
          selfServerId,
        });
        const liveEventSample = this.deps.usageCache.peekLatestEvidence(event.provider, repModel);
        const liveEventReports = this.deps.usageCache
          .peekReports()
          .filter((r) => matchesUsage(r, event.provider, repModel));
        const eventStillAdmitted =
          !hasConflictingUsageReports(liveEventReports) &&
          evaluateStrictSubscriptionAdmission({
            provider: event.provider,
            model: repModel,
            sample: liveEventSample,
            policy: liveCfg.policy,
            providerControls: liveCfg.providerControls,
            providerMeta: effectiveMetaMap,
            disabledProviders: effectiveDisabledProviders,
            disabledFamilies: liveCfg.cluster.disabledFamilies,
            knownProtectedProviders: effectiveKnownProtected,
            knownCreditsProviders: effectiveKnownCredits,
            revokedCreditsProviders: liveRevokedCredits,
            getAccountKey: (prov) => this.deps.usageCache.getStableAccountKey(prov),
            cooldowns: liveCooldowns,
            capabilities: this.getCapabilities(event.provider, event.accountKey),
            reboundedAfterDeclaredAtKeys: this.deps.usageCache.peekReboundedWindowKeysAfter(
              parseStrictIsoTzMs(liveCfg.policy.codexFast.earlyResetDeclaredAt),
            ),
            nowMs: preSendNowMs,
            requireShortWindowHeadroomForManager: true,
          }).admitted;

        const eventAgySafe = isAntigravityFamily(event.provider, effectiveMetaMap)
          ? await this.checkAntigravityNoCredits(event.provider).catch(() => false)
          : true;

        const hardwareHeadroomReady = hasObjectiveHardwareHeadroom(preSendHealth, liveCfg);

        const managerSafe =
          Boolean(liveBot) &&
          !this.disposed &&
          this.isUsable() &&
          liveCfg.recovery.enabled &&
          liveCfg.recovery.quotaRebound.enabled &&
          liveCfg.recovery.quotaRebound.managerWakeEnabled &&
          targetAuthorized &&
          !brakeTripped &&
          hardwareHeadroomReady &&
          eventStillAdmitted &&
          eventAgySafe &&
          (await this.verifyManagerExecutionSafety({
            botAgent: liveBot!,
            config: liveCfg,
            providerMeta: effectiveMeta,
            knownProtectedProviders: effectiveKnownProtected,
            disabledProviders: effectiveDisabledProviders,
            cooldowns: liveCooldowns,
            nowMs: preSendNowMs,
          }));

        // Synchronous pre-send re-check after the final await so expiry/revocation/account-switch
        // during async verification cancels delivery cleanly and releases the durable claim.
        let stillSafe = managerSafe;
        if (stillSafe && liveBot) {
          const sendNowMs = this.nowMs();
          const sendCfg = this.getConfig();
          const sendRevoked = this.deps.usageCache.peekRevokedCreditsBurnProviders();
          const sendMeta = this.deps.usageCache.peekProviderMeta();
          const sendMetaMap = buildProviderMetaMap(sendMeta.length > 0 ? sendMeta : effectiveMeta);
          const sendHostProviders = this.deps.usageCache.peekHostProviders();
          const sendDisabled = sendHostProviders.snapshotLoaded
            ? sendHostProviders.disabledProviders
            : effectiveDisabledProviders;
          const sendKnownProtected = this.deps.usageCache.peekKnownProtectedProviders();
          const sendKnownCredits = this.deps.usageCache.peekKnownCreditsProviders();
          const sendCooldowns = this.deps.cooldownStore.peekActive(sendNowMs);
          const sendEventSample = this.deps.usageCache.peekLatestEvidence(event.provider, repModel);
          const sendEventReports = this.deps.usageCache
            .peekReports()
            .filter((r) => matchesUsage(r, event.provider, repModel));
          const sendBotInfo = readAgentProviderAndModel(liveBot);
          const sendBotSample = this.deps.usageCache.peekLatestEvidence(
            liveBot.provider,
            sendBotInfo.model,
          );
          const sendBotReports = this.deps.usageCache
            .peekReports()
            .filter((r) => matchesUsage(r, liveBot.provider, sendBotInfo.model));
          const sendBotCtrl = sendCfg.providerControls[liveBot.provider];
          const sendTargetAuthorized = this.targetStillAuthorized({
            liveTargets: sendCfg.recovery.quotaRebound.managerTargets,
            originalTarget: target,
            eventFamily,
            selfServerId,
          });
          stillSafe =
            !this.disposed &&
            this.isUsable() &&
            sendCfg.recovery.enabled &&
            sendCfg.recovery.quotaRebound.enabled &&
            sendCfg.recovery.quotaRebound.managerWakeEnabled &&
            sendTargetAuthorized &&
            hasObjectiveHardwareHeadroom(preSendHealth, sendCfg) &&
            sendBotCtrl?.allowCreditsBurn !== true &&
            sendBotCtrl?.paused !== true &&
            !hasConflictingUsageReports(sendEventReports) &&
            !hasConflictingUsageReports(sendBotReports) &&
            evaluateStrictSubscriptionAdmission({
              provider: event.provider,
              model: repModel,
              sample: sendEventSample,
              policy: sendCfg.policy,
              providerControls: sendCfg.providerControls,
              providerMeta: sendMetaMap,
              disabledProviders: sendDisabled,
              disabledFamilies: sendCfg.cluster.disabledFamilies,
              knownProtectedProviders:
                sendKnownProtected.size > 0 ? sendKnownProtected : effectiveKnownProtected,
              knownCreditsProviders:
                sendKnownCredits.size > 0 ? sendKnownCredits : effectiveKnownCredits,
              revokedCreditsProviders: sendRevoked,
              getAccountKey: (prov) => this.deps.usageCache.getStableAccountKey(prov),
              cooldowns: sendCooldowns,
              capabilities: this.getCapabilities(event.provider, event.accountKey),
              reboundedAfterDeclaredAtKeys: this.deps.usageCache.peekReboundedWindowKeysAfter(
                parseStrictIsoTzMs(sendCfg.policy.codexFast.earlyResetDeclaredAt),
              ),
              nowMs: sendNowMs,
              requireShortWindowHeadroomForManager: true,
            }).admitted &&
            Boolean(sendBotSample) &&
            evaluateStrictSubscriptionAdmission({
              provider: liveBot.provider,
              model: sendBotInfo.model,
              sample: sendBotSample,
              policy: sendCfg.policy,
              providerControls: sendCfg.providerControls,
              providerMeta: sendMetaMap,
              disabledProviders: sendDisabled,
              disabledFamilies: sendCfg.cluster.disabledFamilies,
              knownProtectedProviders:
                sendKnownProtected.size > 0 ? sendKnownProtected : effectiveKnownProtected,
              knownCreditsProviders:
                sendKnownCredits.size > 0 ? sendKnownCredits : effectiveKnownCredits,
              revokedCreditsProviders: sendRevoked,
              getAccountKey: (prov) => this.deps.usageCache.getStableAccountKey(prov),
              cooldowns: sendCooldowns,
              capabilities: sendBotSample
                ? this.getCapabilities(liveBot.provider, sendBotSample.accountKey)
                : undefined,
              reboundedAfterDeclaredAtKeys: this.deps.usageCache.peekReboundedWindowKeysAfter(
                parseStrictIsoTzMs(sendCfg.policy.codexFast.earlyResetDeclaredAt),
              ),
              nowMs: sendNowMs,
              requireShortWindowHeadroomForManager: false,
            }).admitted;
        }

        if (!stillSafe) {
          // Pre-send abort: release claim and restore prior cooldown timestamp cleanly.
          await this.runSerialized(async () => {
            this.deliveries.delete(deliveryKey);
            if (prevLastWakeBeforeClaim !== undefined) {
              this.lastManagerWakeByTarget.set(targetKey, prevLastWakeBeforeClaim);
            } else {
              this.lastManagerWakeByTarget.delete(targetKey);
            }
            await this.persistState(false);
          });
          continue;
        }

        const prompt = formatReboundWakePrompt({
          event,
          shortWindowUsedPct: admission.shortWindowUsedPct,
          p1ResumedCount,
          activeAgentsCount: observedActiveIds.size,
          localHealth: preSendHealth,
          expiringWindowHours: liveCfg.policy.expiringWindowHours,
        });

        try {
          await paseo.agents.ref(botAgent.id).send(prompt, {
            activeTurnBehavior: "queue",
            messageId,
          });
          observedActiveIds.add(botAgent.id);
          await this.runSerialized(async () => {
            const rec = this.deliveries.get(deliveryKey);
            if (rec) {
              this.deliveries.set(deliveryKey, {
                ...rec,
                status: "confirmed",
                confirmedAtMs: this.nowMs(),
              });
              await this.persistState(false);
            }
          });
        } catch {
          // Transport/send error after dispatch attempt: mark `uncertain` and NEVER auto-resend (H10).
          await this.runSerialized(async () => {
            const rec = this.deliveries.get(deliveryKey);
            if (rec) {
              this.deliveries.set(deliveryKey, {
                ...rec,
                status: "uncertain",
              });
              await this.persistState(false);
            }
          });
        }
      } finally {
        await this.runSerialized(async () => {
          this.inFlightManagerTargets.delete(targetKey);
        });
      }
    }
  }

  private async inspectPumpActivity(paseo: Paseo, config: SmartRouterConfig, nowMs: number) {
    const hosts = await paseo.hosts.list().catch(() => null);
    if (!hosts) return null;
    const selfServerId = hosts.self?.serverId ?? null;
    const online = hosts.hosts.filter((h) =>
      h.serverId && h.serverId !== selfServerId && h.enabled !== false && h.status === "online",
    ).map((h) => ({ serverId: h.serverId! }));
    const input = {
      paseo, config, nowMs, refresh: true,
      usageCache: this.deps.usageCache, cooldownStore: this.deps.cooldownStore,
    };
    const collector = this.deps.clusterHealth;
    const [peers, cluster] = await Promise.all([
      this.inspectPeerHostsActivity(paseo, online),
      online.length && config.cluster.enabled ? collector?.collectClusterStatus(input).catch(() => null) : null,
    ]);
    // Sample local host activity after peer I/O so local executing Managers and newly created
    // workers reflect the freshest post-peer state.
    const local = await this.inspectLocalHostActivity(paseo);
    const health = cluster?.hosts.find((host) => host.isSelf) ??
      await collector?.collectLocalHostHealth(input).catch(() => null);
    if (!local) return null;
    const peerHealth = new Map(cluster?.hosts.filter((h) => h.online && !h.isSelf).map((h) => [h.serverId, h]));
    const meta = buildProviderMetaMap(this.deps.usageCache.peekProviderMeta());

    // Unknown identity can prevent a wake, but cannot prove a productive outcome.
    const matches = (pool: PoolIdentity, slot: WorkSlot, remote?: string): boolean | undefined => {
      const { provider, model } = slot;
      if (!provider || provider === SMART_ROUTER_PROVIDER_ID) return undefined;
      const snapshot = remote ? peerHealth.get(remote) : undefined;
      const reported = remote
        ? snapshot?.telemetrySource === "smart_router_rpc" ? snapshot.providerFamilies[provider] : undefined
        : meta.get(provider)?.baseFamily;
      const family = reported ?? resolveProviderBaseFamily(provider);
      if (family === "other" && provider !== pool.provider &&
          (!reported || (!remote && this.deps.usageCache.peekProviderMetaUnavailable()))) return undefined;
      if (family !== pool.baseFamily) return false;
      if (pool.modelPool) {
        if (!model) return undefined;
        if (antigravityPoolForModel(model) !== pool.modelPool) return false;
      }
      if (provider === "omp") {
        if (!model) return undefined;
        // Usage cache namespaces Ultra entries as omp: and regular accounts as acct:.
        if (isOmpUltra(provider, model) !== pool.accountKey.startsWith("omp:")) return false;
      }
      // A peer may expose a shared account under a different provider ID. Never
      // infer remote account isolation from this host's provider configuration.
      if (remote) return provider === pool.provider ? true : undefined;
      const account = this.deps.usageCache.getStableAccountKey(provider, model);
      if (account && account !== pool.accountKey) return provider === pool.provider ? undefined : false;
      if (account) return true;
      return provider === pool.provider ? true : undefined;
    };

    const canPump = (pool: ExpiringSurplusCandidate, cfg: SmartRouterConfig): boolean => {
      if (!hasObjectiveHardwareHeadroom(health ?? null, cfg) || this.deps.isRecoveryReady?.() === false) {
        return false;
      }
      // Expiring subscriptions and authorized expiring_free credits pump under objective backpressure
      // without requiring zero active workers; only rolling_timer_unactivated guards against double-igniting 3p.
      if (pool.kind !== "rolling_timer_unactivated") {
        return true;
      }
      if (local.busy.some((slot) => matches(pool, slot) !== false)) return false;
      if (local.pendingRecovery.some((slot) => matches(pool, slot) !== false)) return false;
      if (this.deps.hasPendingRecoveryWork?.((work) =>
        matches(pool, { provider: work.provider, model: work.runtimeModel || work.model }) !== false,
      )) {
        return false;
      }
      return online.every(({ serverId }) => {
        const peer = peers.get(serverId);
        return Boolean(
          peer &&
            !peer.busy.some((slot) => matches(pool, slot, serverId) !== false) &&
            !peer.pendingRecovery.some((slot) => matches(pool, slot, serverId) !== false),
        );
      });
    };

    const workers = [
      ...local.nonBotAgents.map((worker) => ({ worker, key: `${selfServerId ?? "local"}:${worker.id}`, remote: undefined })),
      ...Array.from(peers).flatMap(([remote, activity]) =>
        activity.nonBotAgents.map((worker) => ({ worker, key: `${remote}:${worker.id}`, remote })),
      ),
    ];
    return {
      selfServerId,
      canPump,
      matches,
      workers,
      managerKeys: local.managerKeys,
      managersById: local.managersById,
      executingManagers: local.executingManagers,
    };
  }

  private async settlePumpOutcomes(
    activity: NonNullable<Awaited<ReturnType<QuotaReboundCoordinator["inspectPumpActivity"]>>>,
    nowMs: number,
  ) {
    const config = this.getConfig();
    const policy = config.recovery.quotaRebound.expiringPump;
    const samples = this.deps.usageCache.peekAllLatestEvidence();
    const timerStarted = (pool: PoolIdentity, wake: number, deadline: number) =>
      samples.some((sample) => {
        if (sample.provider !== pool.provider || sample.accountKey !== pool.accountKey ||
            sample.isConflicting || sample.observedAtMs <= wake || sample.observedAtMs > deadline ||
            !isFreshObservationTime(sample.observedAtMs, nowMs)) return false;
        const classified = classifyAntigravityPool({
          pool: "3p", windows: sample.windows, nowMs,
          weeklyCutoffPct: config.policy.weeklyCutoffPct, sessionCutoffPct: config.policy.sessionCutoffPct,
        });
        if (!classified.weekly) return false;
        return classified.kind === "healthy" || classified.kind === "exhausted_weekly" ||
          (classified.kind === "exhausted_session" && classified.weekly.resetsAtMs !== null);
      });

    for (const [key, delivery] of this.pumpDeliveries) {
      const { targetKey, claimedAtMs: wake } = delivery;
      const target = this.pumpTargets.get(targetKey);
      if (!target) continue;
      const latest = target.lastWakeDeliveryKey === key;
      const deadline = delivery.pools ? delivery.observeDeadlineMs
        : latest && target.lastWakeStatus === "awaiting_outcome"
          ? target.observeDeadlineMs ?? wake + policy.activityObserveMinutes * 60_000
          : null;
      if (deadline == null) continue;

      // Remember a busy recipient across polls and restarts without moving the original deadline.
      const graceLimit = deadline + OUTCOME_MANAGER_EXTRA_GRACE_MS;
      const waitingForManager = nowMs >= deadline && nowMs < graceLimit && activity.executingManagers.has(targetKey);
      const observedUntil = Math.min(nowMs, delivery.managerGrace || waitingForManager ? graceLimit : deadline);
      // Prefer the delivery's own baseline snapshot so overlapping multi-pool wakes on the same target
      // remain isolated; missing baseline on legacy !latest records stays conservative (never empty).
      const rawBaseline = delivery.baselineAgentKeys ?? (latest ? target.baselineAgentKeys : null);
      const baseline = rawBaseline ? new Set(rawBaseline) : null;
      // Anchor work attribution to the actual send timestamp (never pre-send claim reservation time)
      // so workers born between baseline listing and send never shorten backoff.
      const attributionSince = delivery.sentAtMs ?? wake;
      const pools = delivery.pools?.map((pool) => {
        if (pool.productive || delivery.status !== "confirmed") return pool;
        const started = activity.workers.some(({ key: workerKey, worker, remote }) => {
          if (activity.matches(pool, worker, remote) !== true) return false;
          if (worker.pumpMessageId !== undefined && worker.pumpMessageId !== delivery.messageId) return false;
          const explicitTag = worker.pumpMessageId === delivery.messageId;
          // Require explicit attribution (matching pumpMessageId or exact recipient Manager chat)
          // so concurrent unrelated/human tasks or sibling chats of the same Bot never shorten backoff.
          if (worker.parent) {
            const { parentServerId, parentAgentId } = worker.parent;
            const parentHost = parentServerId ?? remote;
            const parentIsLocal = !parentHost || parentHost === activity.selfServerId;
            if (delivery.targetAgentId) {
              if (parentIsLocal && parentAgentId === delivery.targetAgentId) {
                // Exact recipient chat match.
              } else if (parentIsLocal && activity.managerKeys.has(parentAgentId)) {
                return false;
              } else if (!explicitTag) {
                return false;
              }
            } else {
              const parentTarget = parentIsLocal ? activity.managerKeys.get(parentAgentId) : undefined;
              if (parentTarget ? parentTarget !== targetKey : !explicitTag) return false;
            }
          } else if (!explicitTag) {
            return false;
          }
          if (baseline?.has(workerKey)) return false;
          if (!worker.hasTurnActivity) return false;
          if (explicitTag) {
            const withinSkewCreation =
              worker.createdAtMs >= attributionSince - MAX_FUTURE_SKEW_MS &&
              worker.createdAtMs <= observedUntil + MAX_FUTURE_SKEW_MS;
            const startedAfterSend = worker.startedAtMs > attributionSince && worker.startedAtMs <= observedUntil;
            return withinSkewCreation || startedAfterSend;
          }
          return baseline !== null && worker.createdAtMs >= attributionSince && worker.createdAtMs <= observedUntil;
        });
        if (!started && !(pool.unactivated && timerStarted(pool, attributionSince, observedUntil))) return pool;
        return { ...pool, productive: true, cooldownUntilMs: wake + policy.baseCooldownMinutes * 60_000 };
      });
      const productive = pools?.some((p) => p.productive) ?? false;
      const finished = pools?.every((p) => p.productive) || (nowMs >= deadline && (productive || !waitingForManager));
      const enteredGrace = pools && waitingForManager && !delivery.managerGrace;
      if (!finished && !enteredGrace && !pools?.some((p, i) => p !== delivery.pools?.[i])) continue;

      await this.runSerialized(async () => {
        if (this.pumpDeliveries.get(key) !== delivery) return;
        if (pools) {
          this.pumpDeliveries.set(key, {
            ...delivery, pools, observeDeadlineMs: finished ? null : deadline,
            managerGrace: !finished && waitingForManager ? true : undefined,
          });
        }
        // The v1 target is a conservative projection for rollback and quota_rebound.
        // An older delivery may settle after a different pool has already woken this target.
        const cur = this.pumpTargets.get(targetKey)!;
        let until = 0;
        for (const rec of this.pumpDeliveries.values()) {
          if (rec.targetKey !== targetKey) continue;
          for (const pool of rec.pools ?? []) until = Math.max(until, pool.cooldownUntilMs);
        }
        const settled = latest && finished;
        const settledUnactivatedPools = latest
          ? (pools ?? []).filter((p) => p.unactivated && p.productive).map((p) => poolKey(p))
          : [];
        const nextSettledPools =
          settledUnactivatedPools.length > 0
            ? Array.from(new Set([...(cur.settledPools ?? []), ...settledUnactivatedPools]))
            : cur.settledPools;
        this.pumpTargets.set(targetKey, {
          ...cur,
          cooldownUntilMs: until || cur.cooldownUntilMs,
          ...(settled ? {
            lastWakeStatus: productive ? "productive" : "no_new_work",
            observeDeadlineMs: null,
            consecutiveNoWorkWakes: productive ? 0 : cur.consecutiveNoWorkWakes + 1,
          } : {}),
          ...(nextSettledPools !== undefined ? { settledPools: nextSettledPools } : {}),
          ...(latest && !cur.lastCandidateSummary?.includes("3p-settled") &&
              settledUnactivatedPools.length > 0
            ? { lastCandidateSummary: `3p-settled,${cur.lastCandidateSummary ?? ""}`.slice(0, 400) }
            : {}),
        });
        await this.persistPumpState(false);
      });
    }
  }

  private poolGuarded(candidate: ExpiringSurplusCandidate, targetKey: string, nowMs: number): boolean {
    const id = poolKey(candidate);
    const ignition = candidate.kind === "rolling_timer_unactivated";
    for (const [key, record] of this.pumpDeliveries) {
      const sameTarget = record.targetKey === targetKey;
      if (!sameTarget && !ignition) continue;
      if (record.pools) {
        if (record.pools.some((pool) =>
          (sameTarget || pool.unactivated) && nowMs < pool.cooldownUntilMs && poolKey(pool) === id,
        )) return true;
      } else if (ignition && extractUnactivatedCandidateKeys(key).includes(candidate.candidateKey)) {
        const target = this.pumpTargets.get(record.targetKey);
        const settledByState = target?.settledPools !== undefined
          ? target.settledPools.includes(id)
          : Boolean(target?.lastCandidateSummary?.includes("3p-settled"));
        const settled = record.status === "confirmed" && target?.lastWakeDeliveryKey === key && settledByState;
        const policy = this.getConfig().recovery.quotaRebound.expiringPump;
        const minutes = settled ? policy.baseCooldownMinutes : policy.idleBackoffMinutes;
        if (nowMs < record.claimedAtMs + minutes * 60_000) return true;
      }
    }
    // A legacy v1 summary cannot separate pools within a target. Only ignition spans targets.
    for (const [key, target] of this.pumpTargets) {
      if (nowMs >= target.cooldownUntilMs || this.pumpDeliveries.get(target.lastWakeDeliveryKey ?? "")?.pools) continue;
      if (key === targetKey) return true;
      if (ignition) {
        if (target.unactivatedKeys !== undefined) {
          if (target.unactivatedKeys.includes(candidate.candidateKey)) return true;
        } else if (
          !target.lastCandidateSummary ||
          extractUnactivatedCandidateKeys(target.lastCandidateSummary).includes(candidate.candidateKey) ||
          extractUnactivatedCandidateKeys(target.lastWakeDeliveryKey).includes(candidate.candidateKey)
        ) {
          return true;
        }
      }
    }
    return false;
  }

  private async runExpiringSurplusPumpCycle(
    paseo: Paseo,
    cycle: NonNullable<QuotaReboundCoordinator["pendingPumpCheck"]>,
    resumedPools: ReboundWakeRequest[],
  ): Promise<void> {
    const config = this.getConfig();
    const reboundPolicy = config.recovery.quotaRebound;
    const pumpPolicy = reboundPolicy.expiringPump;
    if (
      !config.recovery.enabled ||
      !reboundPolicy.enabled ||
      !reboundPolicy.managerWakeEnabled ||
      !pumpPolicy.enabled ||
      reboundPolicy.managerTargets.length === 0
    ) {
      return;
    }

    await this.runSerialized(async () => {
      await this.ensureLoaded();
    });
    if (this.reboundStateCorrupted || this.pumpStateCorrupted) return;

    const nowMs = this.nowMs();
    const pumpCreditsProviders = Object.entries(config.providerControls)
      .filter(([, ctrl]) => ctrl?.allowCreditsBurn === true || ctrl?.creditsKind === "expiring_free")
      .map(([id]) => id);
    await this.deps.usageCache
      .refreshDefaultHomeApiKeys({ creditsProviders: pumpCreditsProviders })
      .catch(() => {});
    const [hostProviders, providerMeta, knownProtected, knownCredits, revokedCredits, cooldowns] =
      await Promise.all([
        this.deps.usageCache.getHostProviders(paseo).catch(() => this.deps.usageCache.peekHostProviders()),
        this.deps.usageCache.getProviderMeta().catch(() => this.deps.usageCache.peekProviderMeta()),
        this.deps.usageCache.getKnownProtectedProviders().catch(() => this.deps.usageCache.peekKnownProtectedProviders()),
        this.deps.usageCache.getKnownCreditsProviders().catch(() => this.deps.usageCache.peekKnownCreditsProviders()),
        this.deps.usageCache
          .getRevokedCreditsBurnProviders()
          .catch(() => this.deps.usageCache.peekRevokedCreditsBurnProviders()),
        this.deps.cooldownStore.listActive(nowMs).catch(() => this.deps.cooldownStore.peekActive(nowMs)),
      ]);

    const { pendingReboundWindowKeys: pendingReboundKeys, reboundedAfterDeclaredAtKeys } =
      this.collectReboundWindowSets(config);

    const supportedModelsByProvider = buildSupportedModelsByProvider(hostProviders);
    const initialSnap = this.deps.usageCache.peekUsageSnapshot();
    const rawCandidates = evaluateExpiringPumpCandidates({
      samples: this.deps.usageCache.peekAllLatestEvidence().filter(
        (sample) => cycle.failedProviders && !cycle.failedProviders.has(sample.provider),
      ),
      reports: this.deps.usageCache.peekReports(),
      policy: config.policy,
      pumpPolicy,
      providerControls: config.providerControls,
      providerMeta,
      supportedModelsByProvider,
      disabledProviders: hostProviders.disabledProviders,
      disabledFamilies: config.cluster.disabledFamilies,
      knownProtectedProviders: knownProtected,
      knownCreditsProviders: knownCredits,
      revokedCreditsProviders: revokedCredits,
      getAccountKey: (prov) => this.deps.usageCache.getStableAccountKey(prov),
      snapshotFetchedAtMs: initialSnap.fetchedAtMs > 0 ? initialSnap.fetchedAtMs : null,
      cooldowns,
      getCapabilities: (prov, acct) => this.getCapabilities(prov, acct),
      pendingReboundWindowKeys: pendingReboundKeys,
      reboundedAfterDeclaredAtKeys,
      nowMs,
    });

    const confirmedCandidates = await this.runSerialized(async () => {
      const stepped = stepExpiringPumpConfirmations({
        existing: this.pumpConfirmations,
        candidates: rawCandidates,
        refreshedProviders: cycle.refreshedProviders,
        nowMs,
      });
      if (stepped.changed) {
        this.pumpConfirmations = stepped.next;
        await this.persistPumpState(false);
      }
      return stepped.confirmed;
    });

    const hasPendingOutcomes =
      Array.from(this.pumpDeliveries.values()).some((d) => d.observeDeadlineMs != null) ||
      Array.from(this.pumpTargets.values()).some((t) => t.lastWakeStatus === "awaiting_outcome");
    if (!confirmedCandidates.length && !hasPendingOutcomes) {
      return;
    }
    const activity = await this.inspectPumpActivity(paseo, config, nowMs);
    if (!activity) {
      return;
    }
    const { selfServerId } = activity;
    await this.settlePumpOutcomes(activity, nowMs);

    const justResumed = (cand: ExpiringSurplusCandidate) =>
      resumedPools.some((request) =>
        request.accountKey === cand.accountKey &&
        resolveProviderBaseFamily(request.provider, providerMeta) === cand.baseFamily &&
        (!request.modelPool || ("modelPool" in cand && request.modelPool === cand.modelPool)));
    const eligibleCandidates: ExpiringSurplusCandidate[] = [];
    const metaMap = buildProviderMetaMap(providerMeta);
    for (const cand of confirmedCandidates) {
      if (justResumed(cand) || !activity.canPump(cand, config)) continue;
      if (isAntigravityFamily(cand.provider, metaMap) &&
          !(await this.checkAntigravityNoCredits(cand.provider).catch(() => false))) continue;
      if (!eligibleCandidates.some((other) => poolKey(other) === poolKey(cand))) eligibleCandidates.push(cand);
    }
    if (!eligibleCandidates.length || await this.isQualityBrakeTripped(reboundPolicy.qualityBrakePath, nowMs)) return;

    const baselineAgentKeys = snapshotBaselineAgentKeys(activity.workers);
    const prepareTarget = async (target: QuotaReboundTargetConfig) => {
      if (!this.isUsable()) return;
      if (target.serverId && (!selfServerId || target.serverId !== selfServerId)) {
        return;
      }
      const targetCandidates =
        target.families && target.families.length > 0
          ? eligibleCandidates.filter((c) => target.families!.includes(c.modelFamily))
          : eligibleCandidates;
      if (targetCandidates.length === 0) return;

      const botAgent = await this.resolveLocalManagerTarget(paseo, target);
      if (!botAgent) return;
      const targetKey = managerTargetKey(botAgent);
      if (targetCandidates.every(c => this.poolGuarded(c, targetKey, nowMs))) return;

      const iterCfg = this.getConfig();
      const safeManager = await this.verifyManagerExecutionSafety({
        botAgent,
        config: iterCfg,
        providerMeta,
        knownProtectedProviders: knownProtected,
        disabledProviders: hostProviders.disabledProviders,
        cooldowns: this.deps.cooldownStore.peekActive(this.nowMs()),
        nowMs: this.nowMs(),
      });
      if (safeManager) return { target, targetKey, targetCandidates, botAgent };
    };

    const reserveTarget = async (prepared: Awaited<ReturnType<typeof prepareTarget>>) => {
      if (!prepared) return;
      const { target, targetKey, targetCandidates, botAgent } = prepared;
      return this.runSerialized(async () => {
        await this.ensureLoaded();
        if (!this.isUsable() || this.reboundStateCorrupted || this.pumpStateCorrupted) return;
        if (this.inFlightManagerTargets.has(targetKey)) return;
        const checkNow = this.nowMs();
        const latestReboundPolicy = this.getConfig().recovery.quotaRebound;
        const latestPumpPolicy = latestReboundPolicy.expiringPump;
        const lastReboundWake = this.lastManagerWakeByTarget.get(targetKey) ?? 0;
        if (checkNow - lastReboundWake < latestPumpPolicy.baseCooldownMinutes * 60_000) {
          return;
        }
        const prevTarget = this.pumpTargets.get(targetKey);
        const filteredForClaim = targetCandidates.filter((cand) =>
          !this.poolGuarded(cand, targetKey, checkNow),
        );
        if (filteredForClaim.length === 0) return;

        const claim = pumpClaimIdentity(filteredForClaim, targetKey, checkNow);
        const { deliveryKey, messageId, summary } = claim;
        const cooldownUntilMs = checkNow + latestPumpPolicy.idleBackoffMinutes * 60_000;
        const observeDeadlineMs = checkNow + latestPumpPolicy.activityObserveMinutes * 60_000;
        this.pumpDeliveries.set(deliveryKey, {
          pools: claimedPools(filteredForClaim, cooldownUntilMs),
          targetAgentId: botAgent.id,
          sentAtMs: null,
          baselineAgentKeys,
          observeDeadlineMs,
          status: "claimed",
          targetKey,
          messageId,
          claimedAtMs: checkNow,
          confirmedAtMs: null,
        });
        // Persist conservative 6h backoff BEFORE sending; shortened to baseCooldownMinutes only
        // once productive new work (or ignited 3p timer) is confirmed (H7, F7).
        this.pumpTargets.set(targetKey, {
          lastWakeAtMs: checkNow,
          lastWakeMessageId: messageId,
          lastWakeDeliveryKey: deliveryKey,
          lastWakeStatus: "awaiting_outcome",
          observeDeadlineMs,
          cooldownUntilMs: Math.max(cooldownUntilMs, prevTarget?.cooldownUntilMs ?? 0),
          consecutiveNoWorkWakes: prevTarget?.consecutiveNoWorkWakes ?? 0,
          baselineAgentKeys,
          lastCandidateSummary: summary,
          settledPools: [],
          unactivatedKeys: claim.unactivatedKeys,
        });
        try {
          await this.persistPumpState(true);
          this.inFlightManagerTargets.add(targetKey);
          return {
            claim, claimedAtMs: checkNow, cooldownUntilMs, baselineAgentKeys, target, targetKey, botAgent,
            claimedCandidates: filteredForClaim, prevTargetStateBeforeClaim: prevTarget,
          };
        } catch {
          this.pumpDeliveries.delete(deliveryKey);
          if (prevTarget) this.pumpTargets.set(targetKey, prevTarget);
          else this.pumpTargets.delete(targetKey);
          return;
        }
      });
    };

    // Reserve ignition in configuration order, independent of Manager lookup latency.
    const prepared = await Promise.all(reboundPolicy.managerTargets.map(prepareTarget));
    const reservations = await Promise.allSettled(prepared.map(reserveTarget));
    const recipients = reservations.flatMap(r => r.status === "fulfilled" && r.value ? [r.value] : []);
    const refreshed = await Promise.all(recipients.map(async claimed => {
      const bot = await paseo.agents.ref(claimed.botAgent.id).refresh().catch(() => null);
      return { claimed, liveBot: bot?.agent };
    }));
    // Inspect the whole batch after every claim is durable and before the first send
    // can make a recipient appear as new activity on the offered pool.
    const preSend = refreshed.length
      ? await this.inspectPumpActivity(paseo, this.getConfig(), this.nowMs()).catch(() => null)
      : null;
    const preSendBaseline = preSend ? snapshotBaselineAgentKeys(preSend.workers) : null;
    const wakeTarget = async ({ claimed, liveBot: initialLiveBot }: typeof refreshed[number]) => {
      const { target, targetKey, botAgent, claimedCandidates, prevTargetStateBeforeClaim } = claimed;
      let { claim } = claimed;
      let dispatchAttempted = false;

      try {
        if (!preSend || preSend.selfServerId !== selfServerId) {
          return;
        }
        const liveCfg = this.getConfig();
        const preSendCreditsProviders = Object.entries(liveCfg.providerControls)
          .filter(([, ctrl]) => ctrl?.allowCreditsBurn === true || ctrl?.creditsKind === "expiring_free")
          .map(([id]) => id);
        await this.deps.usageCache
          .refreshDefaultHomeApiKeys({ creditsProviders: preSendCreditsProviders })
          .catch(() => {});
        const preSendNowMs = this.nowMs();
        const liveCooldowns = this.deps.cooldownStore.peekActive(preSendNowMs);
        const liveHostProviders = this.deps.usageCache.peekHostProviders();
        const effectiveHostProviders = liveHostProviders.snapshotLoaded
          ? liveHostProviders
          : hostProviders;
        const effectiveDisabledProviders = effectiveHostProviders.disabledProviders;
        const liveMeta = this.deps.usageCache.peekProviderMeta();
        const effectiveMeta = liveMeta.length > 0 ? liveMeta : providerMeta;
        const effectiveMetaMap = buildProviderMetaMap(effectiveMeta);
        const liveKnownProtected = this.deps.usageCache.peekKnownProtectedProviders();
        const effectiveKnownProtected =
          liveKnownProtected.size > 0 ? liveKnownProtected : knownProtected;
        const liveKnownCredits = this.deps.usageCache.peekKnownCreditsProviders();
        const effectiveKnownCredits =
          liveKnownCredits.size > 0 ? liveKnownCredits : knownCredits;
        const liveRevokedCredits = this.deps.usageCache.peekRevokedCreditsBurnProviders();

        const liveTarget = liveCfg.recovery.quotaRebound.managerTargets.find((cand) => {
          const idMatch = target.agentId
            ? cand.agentId === target.agentId
            : !cand.agentId &&
              cand.botMatch.trim().toLowerCase() === target.botMatch.trim().toLowerCase();
          if (!idMatch) return false;
          if (cand.serverId && (!selfServerId || cand.serverId !== selfServerId)) return false;
          return true;
        });
        const targetStillAuth = Boolean(liveTarget);

        const brakeTripped = await this.isQualityBrakeTripped(
          liveCfg.recovery.quotaRebound.qualityBrakePath,
          preSendNowMs,
        );
        const origByKey = new Map(claimedCandidates.map((c) => [c.candidateKey, c]));
        const preSendSnap = this.deps.usageCache.peekUsageSnapshot();
        const preSendReboundSets = this.collectReboundWindowSets(liveCfg);
        const rawPreSendCandidates = evaluateExpiringPumpCandidates({
          samples: this.deps.usageCache.peekAllLatestEvidence(),
          reports: this.deps.usageCache.peekReports(),
          policy: liveCfg.policy,
          pumpPolicy: liveCfg.recovery.quotaRebound.expiringPump,
          providerControls: liveCfg.providerControls,
          providerMeta: effectiveMeta,
          supportedModelsByProvider: buildSupportedModelsByProvider(effectiveHostProviders),
          disabledProviders: effectiveDisabledProviders,
          disabledFamilies: liveCfg.cluster.disabledFamilies,
          knownProtectedProviders: effectiveKnownProtected,
          knownCreditsProviders: effectiveKnownCredits,
          revokedCreditsProviders: liveRevokedCredits,
          getAccountKey: (prov) => this.deps.usageCache.getStableAccountKey(prov),
          snapshotFetchedAtMs: preSendSnap.fetchedAtMs > 0 ? preSendSnap.fetchedAtMs : null,
          cooldowns: liveCooldowns,
          getCapabilities: (prov, acct) => this.getCapabilities(prov, acct),
          pendingReboundWindowKeys: preSendReboundSets.pendingReboundWindowKeys,
          reboundedAfterDeclaredAtKeys: this.deps.usageCache.peekReboundedWindowKeysAfter(
            parseStrictIsoTzMs(liveCfg.policy.codexFast.earlyResetDeclaredAt),
          ),
          nowMs: preSendNowMs,
        }).filter((c) => {
          if (liveTarget?.families && liveTarget.families.length > 0) {
            if (!liveTarget.families.includes(c.modelFamily)) return false;
          }
          const orig = origByKey.get(c.candidateKey);
          if (!orig || orig.kind !== c.kind) return false;
          if (orig.kind === "rolling_timer_unactivated" && c.kind === "rolling_timer_unactivated") {
            return true;
          }
          if (orig.kind === "subscription_expiring" && c.kind === "subscription_expiring") {
            if (orig.resetsAtMs !== null && c.resetsAtMs !== null) {
              return isSameResetCycle(orig.resetsAtMs, c.resetsAtMs);
            }
            return (
              orig.resetsAtMs === null &&
              c.resetsAtMs === null &&
              orig.effectiveResetMs === c.effectiveResetMs
            );
          }
          if (orig.kind === "expiring_free_credits" && c.kind === "expiring_free_credits") {
            return orig.creditsExpiresAtMs === c.creditsExpiresAtMs;
          }
          return false;
        });

        // F1: Re-verify `hasAntigravityNoCreditsLaunch` for EVERY Antigravity candidate at pre-send.
        const agyVerifiedPreSend: ExpiringSurplusCandidate[] = [];
        for (const cand of rawPreSendCandidates) {
          if (isAntigravityFamily(cand.provider, effectiveMetaMap)) {
            const noG1 = await this.checkAntigravityNoCredits(cand.provider).catch(() => false);
            if (!noG1) continue;
          }
          agyVerifiedPreSend.push(cand);
        }

        const finalCandidates = agyVerifiedPreSend.filter((candidate) =>
          preSend.canPump(candidate, liveCfg),
        );

        // Combine refreshed bot snapshot with post-peer local activity snapshot so Manager turn
        // state, hardware headroom, quality brake, AGY zero-credits, and 3p checks share one
        // consistent pre-send barrier with no extra refresh gap afterward.
        const preSendBot = preSend.managersById.get(botAgent.id);
        const liveBot = preSendBot ?? initialLiveBot;
        const botMatchesTarget = (bot: ListedAgent | undefined) =>
          Boolean(bot && isLiveBotChat(bot) && residentBot(bot) && managerTargetKey(bot) === targetKey);
        const bothBotSnapshotsIdle =
          botMatchesTarget(initialLiveBot) &&
          (!preSendBot || (botMatchesTarget(preSendBot) && !managerExecuting(preSendBot))) &&
          !managerExecuting(initialLiveBot!);

        const stillSafe =
          liveBot &&
          bothBotSnapshotsIdle &&
          this.isUsable() &&
          liveCfg.recovery.enabled &&
          liveCfg.recovery.quotaRebound.enabled &&
          liveCfg.recovery.quotaRebound.managerWakeEnabled &&
          liveCfg.recovery.quotaRebound.expiringPump.enabled &&
          targetStillAuth &&
          !brakeTripped &&
          finalCandidates.length > 0 &&
          (await this.verifyManagerExecutionSafety({
            botAgent: liveBot,
            config: liveCfg,
            providerMeta: effectiveMeta,
            knownProtectedProviders: effectiveKnownProtected,
            disabledProviders: effectiveDisabledProviders,
            cooldowns: liveCooldowns,
            nowMs: this.nowMs(),
          }));

        if (!stillSafe || !this.isUsable()) return;
        const finalClaim = pumpClaimIdentity(finalCandidates, targetKey, claimed.claimedAtMs);
        const baselineChanged = Boolean(
          preSendBaseline &&
            (preSendBaseline.length !== claimed.baselineAgentKeys.length ||
              preSendBaseline.some((k, idx) => k !== claimed.baselineAgentKeys[idx])),
        );
        if (finalClaim.messageId !== claim.messageId || baselineChanged) {
          // Replace the durable reservation before sending a narrower prompt or updated baseline.
          const effectiveBaseline = preSendBaseline ?? claimed.baselineAgentKeys;
          const ready = await this.runSerialized(async () => {
            const target = this.pumpTargets.get(targetKey);
            const record = this.pumpDeliveries.get(claim.deliveryKey);
            if (!this.isUsable() || record?.status !== "claimed" || target?.lastWakeMessageId !== claim.messageId) {
              return false;
            }
            const previous = claim;
            claim = finalClaim;
            if (previous.deliveryKey !== claim.deliveryKey) {
              this.pumpDeliveries.delete(previous.deliveryKey);
            }
            this.pumpDeliveries.set(claim.deliveryKey, {
              ...record,
              messageId: claim.messageId,
              pools: claimedPools(finalCandidates, claimed.cooldownUntilMs),
              baselineAgentKeys: effectiveBaseline,
            });
            this.pumpTargets.set(targetKey, {
              ...target,
              lastWakeDeliveryKey: claim.deliveryKey,
              lastWakeMessageId: claim.messageId,
              baselineAgentKeys: effectiveBaseline,
              lastCandidateSummary: claim.summary,
              settledPools: [],
              unactivatedKeys: claim.unactivatedKeys,
            });
            return this.persistPumpState(true).then(() => true, () => false);
          });
          if (!ready || !this.isUsable()) return;
        }
        const { deliveryKey, messageId } = claim;
        // Final synchronous authorization & freshness barrier after the last await:
        // prevents sending a wake if expiry, account switch, revocation, pause, or staleness
        // landed between candidate evaluation and final disk persistence.
        const sendNowMs = this.nowMs();
        const sendCfg = this.getConfig();
        const sendReboundSets = this.collectReboundWindowSets(sendCfg);
        const sendSnap = this.deps.usageCache.peekUsageSnapshot();
        const sendLiveMeta = this.deps.usageCache.peekProviderMeta();
        const sendEffectiveMeta = sendLiveMeta.length > 0 ? sendLiveMeta : effectiveMeta;
        const sendLiveHostProviders = this.deps.usageCache.peekHostProviders();
        const sendEffectiveHostProviders = sendLiveHostProviders.snapshotLoaded
          ? sendLiveHostProviders
          : effectiveHostProviders;
        const sendLiveKnownProtected = this.deps.usageCache.peekKnownProtectedProviders();
        const sendEffectiveKnownProtected =
          sendLiveKnownProtected.size > 0 ? sendLiveKnownProtected : effectiveKnownProtected;
        const sendLiveKnownCredits = this.deps.usageCache.peekKnownCreditsProviders();
        const sendEffectiveKnownCredits =
          sendLiveKnownCredits.size > 0 ? sendLiveKnownCredits : effectiveKnownCredits;
        const sendRevoked = this.deps.usageCache.peekRevokedCreditsBurnProviders();
        const sendCooldowns = this.deps.cooldownStore.peekActive(sendNowMs);
        const sendLiveTarget = sendCfg.recovery.quotaRebound.managerTargets.find((cand) => {
          const idMatch = target.agentId
            ? cand.agentId === target.agentId
            : !cand.agentId &&
              cand.botMatch.trim().toLowerCase() === target.botMatch.trim().toLowerCase();
          if (!idMatch) return false;
          if (cand.serverId && (!selfServerId || cand.serverId !== selfServerId)) return false;
          return true;
        });
        const sendEffectiveMetaMap = buildProviderMetaMap(sendEffectiveMeta);
        const sendBotProvider = liveBot?.provider ?? "";
        const sendBotMeta = sendBotProvider ? sendEffectiveMetaMap.get(sendBotProvider) : undefined;
        const sendBotCtrl = sendBotProvider ? sendCfg.providerControls[sendBotProvider] : undefined;
        const sendBotModel = liveBot ? readAgentProviderAndModel(liveBot).model : null;
        const sendBotReports = sendBotProvider
          ? this.deps.usageCache
              .peekReports()
              .filter((r) => matchesUsage(r, sendBotProvider, sendBotModel))
          : [];
        const sendBotSample = sendBotProvider
          ? this.deps.usageCache.peekLatestEvidence(sendBotProvider, sendBotModel)
          : undefined;
        const sendBotSafe =
          Boolean(liveBot) &&
          Boolean(sendBotProvider) &&
          sendBotCtrl?.allowCreditsBurn !== true &&
          sendBotCtrl?.paused !== true &&
          !sendEffectiveHostProviders.disabledProviders.has(sendBotProvider) &&
          !sendEffectiveKnownProtected.has(sendBotProvider) &&
          !sendBotMeta?.hasApiKeyEnv &&
          sendBotMeta?.billingMode !== "metered" &&
          sendBotCtrl?.billingMode !== "metered" &&
          !hasConflictingUsageReports(sendBotReports) &&
          Boolean(sendBotSample) &&
          evaluateStrictSubscriptionAdmission({
            provider: sendBotProvider,
            model: sendBotModel,
            sample: sendBotSample,
            policy: sendCfg.policy,
            providerControls: sendCfg.providerControls,
            providerMeta: sendEffectiveMetaMap,
            disabledProviders: sendEffectiveHostProviders.disabledProviders,
            disabledFamilies: sendCfg.cluster.disabledFamilies,
            knownProtectedProviders: sendEffectiveKnownProtected,
            knownCreditsProviders: sendEffectiveKnownCredits,
            revokedCreditsProviders: sendRevoked,
            getAccountKey: (prov) => this.deps.usageCache.getStableAccountKey(prov),
            cooldowns: sendCooldowns,
            capabilities: sendBotSample
              ? this.getCapabilities(sendBotProvider, sendBotSample.accountKey)
              : undefined,
            reboundedAfterDeclaredAtKeys: this.deps.usageCache.peekReboundedWindowKeysAfter(
              parseStrictIsoTzMs(sendCfg.policy.codexFast.earlyResetDeclaredAt),
            ),
            nowMs: sendNowMs,
            requireShortWindowHeadroomForManager: false,
          }).admitted;
        const sendStillValid =
          !this.disposed &&
          this.isUsable() &&
          this.deps.isRecoveryReady?.() !== false &&
          Boolean(sendLiveTarget) &&
          sendBotSafe &&
          sendCfg.recovery.enabled &&
          sendCfg.recovery.quotaRebound.enabled &&
          sendCfg.recovery.quotaRebound.managerWakeEnabled &&
          sendCfg.recovery.quotaRebound.expiringPump.enabled
            ? evaluateExpiringPumpCandidates({
                samples: this.deps.usageCache.peekAllLatestEvidence(),
                reports: this.deps.usageCache.peekReports(),
                policy: sendCfg.policy,
                pumpPolicy: sendCfg.recovery.quotaRebound.expiringPump,
                providerControls: sendCfg.providerControls,
                providerMeta: sendEffectiveMeta,
                supportedModelsByProvider: buildSupportedModelsByProvider(sendEffectiveHostProviders),
                disabledProviders: sendEffectiveHostProviders.disabledProviders,
                disabledFamilies: sendCfg.cluster.disabledFamilies,
                knownProtectedProviders: sendEffectiveKnownProtected,
                knownCreditsProviders: sendEffectiveKnownCredits,
                revokedCreditsProviders: sendRevoked,
                getAccountKey: (prov) => this.deps.usageCache.getStableAccountKey(prov),
                snapshotFetchedAtMs: sendSnap.fetchedAtMs > 0 ? sendSnap.fetchedAtMs : null,
                cooldowns: sendCooldowns,
                getCapabilities: (prov, acct) => this.getCapabilities(prov, acct),
                pendingReboundWindowKeys: sendReboundSets.pendingReboundWindowKeys,
                reboundedAfterDeclaredAtKeys: this.deps.usageCache.peekReboundedWindowKeysAfter(
                  parseStrictIsoTzMs(sendCfg.policy.codexFast.earlyResetDeclaredAt),
                ),
                nowMs: sendNowMs,
              }).filter((c) => {
                if (sendLiveTarget?.families && sendLiveTarget.families.length > 0) {
                  return sendLiveTarget.families.includes(c.modelFamily);
                }
                return true;
              })
            : [];
        const sendValidByKey = new Map(sendStillValid.map((c) => [c.candidateKey, c]));
        const allFinalStillAuthorized =
          sendStillValid.length > 0 &&
          finalCandidates.every((orig) => {
            const live = sendValidByKey.get(orig.candidateKey);
            if (!live || live.kind !== orig.kind) return false;
            if (orig.kind === "expiring_free_credits" && live.kind === "expiring_free_credits") {
              return orig.creditsExpiresAtMs === live.creditsExpiresAtMs;
            }
            if (orig.kind === "subscription_expiring" && live.kind === "subscription_expiring") {
              if (orig.resetsAtMs !== null && live.resetsAtMs !== null) {
                return isSameResetCycle(orig.resetsAtMs, live.resetsAtMs);
              }
              return (
                orig.resetsAtMs === null &&
                live.resetsAtMs === null &&
                orig.effectiveResetMs === live.effectiveResetMs
              );
            }
            return true;
          });
        if (!allFinalStillAuthorized) return;

        const prompt = formatExpiringPumpWakePrompt({
          messageId,
          candidates: finalCandidates,
          idleBackoffMinutes: sendCfg.recovery.quotaRebound.expiringPump.idleBackoffMinutes,
        });

        const recipient = paseo.agents.ref(botAgent.id);
        const sentAtMs = this.nowMs();
        try {
          dispatchAttempted = true;
          await recipient.send(prompt, {
            activeTurnBehavior: "queue",
            messageId,
          });
          await this.runSerialized(async () => {
            const rec = this.pumpDeliveries.get(deliveryKey);
            if (rec) {
              this.pumpDeliveries.set(deliveryKey, {
                ...rec,
                sentAtMs,
                status: "confirmed",
                confirmedAtMs: this.nowMs(),
              });
              await this.persistPumpState(false);
            }
          });
        } catch {
          // Transport error after dispatch attempt: mark `uncertain`; conservative 6h backoff stays on disk (H7).
          await this.runSerialized(async () => {
            const rec = this.pumpDeliveries.get(deliveryKey);
            if (rec) {
              this.pumpDeliveries.set(deliveryKey, {
                ...rec,
                sentAtMs,
                status: "uncertain",
              });
              await this.persistPumpState(false);
            }
          });
        }
      } finally {
        await this.runSerialized(async () => {
          this.inFlightManagerTargets.delete(targetKey);
          // Only attempted sends can have an uncertain transport outcome. Restore
          // the previous target on every cancellation, even after the final write.
          if (!dispatchAttempted && this.pumpTargets.get(targetKey)?.lastWakeMessageId === claim.messageId &&
              this.pumpDeliveries.get(claim.deliveryKey)?.status === "claimed") {
            this.pumpDeliveries.delete(claim.deliveryKey);
            if (prevTargetStateBeforeClaim) this.pumpTargets.set(targetKey, prevTargetStateBeforeClaim);
            else this.pumpTargets.delete(targetKey);
            await this.persistPumpState(false, { releaseUnsent: true });
          }
        });
      }
    };
    const results = await Promise.allSettled(refreshed.map(wakeTarget));
    for (const result of [...reservations, ...results]) {
      if (result.status === "rejected") throw result.reason;
    }
  }
}
