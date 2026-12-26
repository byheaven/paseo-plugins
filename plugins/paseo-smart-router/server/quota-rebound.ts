import { createHash, randomBytes } from "node:crypto";
import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import { classifyAntigravityPool } from "../shared/antigravity-pool";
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
  MAX_IDLE_POLL_GAP_MS,
  SURPLUS_EXPIRING_STOP_PCT,
  SURPLUS_NORMAL_STOP_PCT,
  capabilityKey,
  computeWindowUrgency,
  evaluateExpiringPumpCandidates,
  evaluateStrictSubscriptionAdmission,
  extractUnactivatedCandidateKeys,
  isAgentBusyForIdlePump,
  isFreshObservationTime,
  isSameResetCycle,
  parseUnactivatedCandidateKey,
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
  type ExpiringSurplusCandidate,
  type ProviderObservationEvidence,
  type ProviderWindowCapabilities,
  type QuotaReboundDeliveryRecord,
  type QuotaReboundWindowRecord,
  type WindowSampleEvidence,
} from "../shared/quota-rebound";
import { matchesUsage } from "../shared/omp-quota";
import { hasConflictingUsageReports, isPartnerModel } from "../shared/usage-types";
import {
  buildProviderMetaMap,
  isAntigravityFamily,
  resolveModelFamily,
  type CooldownModelPool,
  type ProviderRuntimeMeta,
} from "../shared/provider-family";
import {
  DEFAULT_REBOUND_MIN_DROP_PP,
  DEFAULT_REBOUND_MIN_REMAINING_PCT,
  DEFAULT_SMART_ROUTER_CONFIG,
  isBlockedByNoCreditsBurn,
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

interface LocalAgentSnapshot {
  id: string;
  provider: string | null;
  model: string | null;
  isPartnerAgy: boolean;
  createdAtMs: number;
  updatedAtMs: number;
  parentAgentId: string | null;
  isBusy: boolean;
  hasTurnActivity: boolean;
  isResidentBot: boolean;
}

interface LocalHostActivitySnapshot {
  busyAgentIds: Set<string>;
  hasActivePartnerAgyAgent: boolean;
  nonBotAgents: LocalAgentSnapshot[];
}

interface PeerAgentSnapshot {
  serverId: string;
  agentKey: string;
  provider: string | null;
  model: string | null;
  isPartnerAgy: boolean;
  createdAtMs: number;
  updatedAtMs: number;
  parentAgentId: string | null;
  isBusy: boolean;
  hasTurnActivity: boolean;
}

interface PeerHostActivitySnapshot {
  serverId: string;
  busyAgentIds: Set<string>;
  hasActivePartnerAgyAgent: boolean;
  nonBotAgents: PeerAgentSnapshot[];
}

function readAgentProviderAndModel(agent: unknown): { provider: string | null; model: string | null } {
  const rec = agent as {
    provider?: string | null;
    model?: string | null;
    runtimeInfo?: { model?: string | null } | null;
  };
  const provider = typeof rec.provider === "string" && rec.provider.trim() ? rec.provider.trim() : null;
  const model =
    (typeof rec.runtimeInfo?.model === "string" && rec.runtimeInfo.model.trim()
      ? rec.runtimeInfo.model.trim()
      : null) ??
    (typeof rec.model === "string" && rec.model.trim() ? rec.model.trim() : null);
  return { provider, model };
}

function isPartnerAntigravityAgent(
  provider: string | null,
  model: string | null,
  metaMap: ReadonlyMap<string, ProviderRuntimeMeta>,
): boolean {
  return Boolean(provider && isAntigravityFamily(provider, metaMap) && isPartnerModel(model));
}

function hasObjectiveHardwareHeadroom(
  health: HostHealthSnapshot | null,
  config: SmartRouterConfig,
  activeAgentCount: number,
): boolean {
  if (!health || health.state !== "ready") return false;
  if (
    health.cpuBusyPct === null ||
    health.availableMemoryGiB === null ||
    health.freeDiskGiB === null
  ) {
    return false;
  }
  if (health.cpuBusyPct >= config.cluster.maxCpuBusyPct) return false;
  if (health.availableMemoryGiB < config.cluster.minAvailableMemoryGiB) return false;
  if (health.freeDiskGiB < config.cluster.minFreeDiskGiB) return false;
  const effectiveActive = Math.max(activeAgentCount, health.runningAgents ?? 0);
  if (effectiveActive >= config.cluster.maxRunningAgents) return false;
  return true;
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

function hasRealAgentTurnActivity(agent: unknown, isBusy: boolean, createdAtMs: number, updatedAtMs: number): boolean {
  if (isBusy) return true;
  const rec = agent as {
    status?: string | null;
    turnCount?: number | null;
    turnsCount?: number | null;
    lastTurnAt?: string | null;
    lastActivityAt?: string | null;
    activeTurn?: unknown;
  };
  if (rec.activeTurn) return true;
  if (rec.status && rec.status !== "idle" && rec.status !== "draft") return true;
  if (typeof rec.turnCount === "number" && rec.turnCount > 0) return true;
  if (typeof rec.turnsCount === "number" && rec.turnsCount > 0) return true;
  if (typeof rec.lastTurnAt === "string" && Number.isFinite(Date.parse(rec.lastTurnAt))) return true;
  if (
    typeof rec.lastActivityAt === "string" &&
    Number.isFinite(Date.parse(rec.lastActivityAt)) &&
    Date.parse(rec.lastActivityAt) > createdAtMs + 1_000
  ) {
    return true;
  }
  if (updatedAtMs > createdAtMs + 1_000) return true;
  return false;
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
  statePath?: string;
  pumpStatePath?: string;
  paseoHome?: string;
  homeOverride?: string;
  now?: () => number;
  getConfig: () => SmartRouterConfig;
  isSettingsUsable?: () => boolean;
  isRecoveryReady?: () => boolean;
  hasPendingRecoveryWork?: () => boolean;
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

function formatReboundWakePrompt(params: {
  event: ConfirmedQuotaReboundEvent;
  shortWindowUsedPct: number | null;
  p1ResumedCount: number;
  activeAgentsCount: number;
  maxRunningAgents: number;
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
    "[配额回血事件] 检测到订阅配额出现真实大幅回落（已通过双读数防抖确认），紧迫度升高且当前主机仍有并发余量。",
    "",
    `- 订阅池：\`${event.provider}\`${poolSuffix} · 窗口 \`${event.windowId}\`（${event.reboundKind === "early_rebound" ? "提前重置/同重置日回血" : "周期重置"}）`,
    `- 用量变化：峰值 ${Math.round(event.fromHighWaterUsedPct)}% → 当前 ${Math.round(event.usedPct)}%（回落 ${Math.round(event.dropPp)}pp，剩余 ${Math.round(event.remainingPct)}%）`,
    `- 重置时间：${resetLine}`,
    `- 消耗紧迫度：${urgencyLine}；短窗状态：${shortLine}`,
    `- 第 1 优先级自动唤醒：本机已续跑 ${params.p1ResumedCount} 个暂停会话；当前活跃会话 ${params.activeAgentsCount}/${params.maxRunningAgents}`,
    "",
    "请按当前目标锚定待办评估是否需要补充可逆高价值工作：",
    "1. 使用纯订阅额度或显式授权的临期免费赠额（`creditsKind: \"expiring_free\"`），严禁触碰未授权或自费 credits（自动补槽派发须在 Paseo MCP `create_agent` 传 `labels: {\"smart-router.no-credits-burn\": \"true\"}`，并在支持 metadata 的入口同时传 `smart-router.noCreditsBurn: true`，由路由器在创建与打开阶段强制拦截）。",
    `2. 严格遵守刹停红线（${stopRule}）与既有连续 2 次丢弃刹车机制。`,
    "3. 若当前无合格的目标锚定待办、已有足够在途工作或触发质量刹车，直接保持空闲，无需向用户发送播报。",
  ].join("\n");
}

function formatExpiringPumpWakePrompt(params: {
  candidates: readonly ExpiringSurplusCandidate[];
  idleMinutes: number;
  idleBackoffMinutes: number;
}): string {
  const hasUnactivated = params.candidates.some((c) => c.kind === "rolling_timer_unactivated");
  const hasNormal = params.candidates.some((c) => c.kind !== "rolling_timer_unactivated");
  const lines: string[] = [
    hasUnactivated && !hasNormal
      ? "[Antigravity 3p 滚动周计时待点火] 检测到 Antigravity Claude/GPT（3p）周池已重置至 100% 满血且 7 天滚动计时器尚未开启（已通过双周期确认，本机硬件余量与质量刹车均放行）。"
      : `[临期余量续泵] 检测到临期高余量额度且本机已持续空闲约 ${Math.round(params.idleMinutes)} 分钟（硬件背压与质量刹车均放行，已通过双周期确认）。`,
    "",
  ];
  let hasFreeCredits = false;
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
      hasFreeCredits = true;
      const expText =
        cand.creditsExpiresAtMs !== null && cand.hoursToExpiry !== null
          ? `，到期 ${new Date(cand.creditsExpiresAtMs).toISOString()}（约 ${cand.hoursToExpiry.toFixed(1)} 小时后）`
          : "";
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
    hasFreeCredits
      ? "1. 严禁触碰未授权或自费 credits；自动扩活派发须在 Paseo MCP `create_agent` 携带 `labels: {\"smart-router.no-credits-burn\": \"true\"}`（支持 metadata 的入口同时传 `smart-router.noCreditsBurn: true`），路由器将在创建与打开阶段仅对纯订阅与新鲜有效的已授权 `expiring_free` 赠额放行。"
      : "1. 仅使用纯订阅额度或已显式授权的临期免费赠额，严禁触碰未授权或自费 credits（自动扩活派发须在 Paseo MCP `create_agent` 携带 `labels: {\"smart-router.no-credits-burn\": \"true\"}`，支持 metadata 的入口同时传 `smart-router.noCreditsBurn: true`）。",
    ...(hasUnactivated
      ? [
          "2. 严禁发送空跑 ping / \"hello\" 假会话只为触发计时——必须仅由真实有价值的 Anthropic 任务自然点火开启周计时。",
          `3. 严格遵守刹停红线、客观物理与文件冲突背压及连续 2 次丢弃刹车机制；若当前无合格高价值待办或触发质量刹车，直接保持静默不派活且无需向用户播报（未产生有效 3p 任务或计时未开启时路由器将自动退避 ${Math.round(params.idleBackoffMinutes / 60)} 小时防止刷屏）。`,
        ]
      : [
          "2. 严格遵守临期 98%（余量 > 2%）刹停红线、客观物理与文件冲突背压及连续 2 次丢弃刹车机制。",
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
  const digest = createHash("sha256").update(`${deliveryKey}:${summary}`).digest("hex").slice(0, 16);
  return { unactivatedKeys, summary, deliveryKey, messageId: `smart-router:expiring-pump:${digest}` };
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
  private pumpIdleSinceMs: number | null = null;
  private pumpConsecutiveIdlePolls = 0;
  private pumpLastIdleCheckAtMs: number | null = null;
  private pumpLastIdleRefreshSeq: number | null = null;
  private pumpLastActiveAtMs: number | null = null;
  private pumpConfirmations = new Map<string, ExpiringPumpConfirmRecord>();
  private pumpDeliveries = new Map<string, QuotaReboundDeliveryRecord>();
  private pumpTargets = new Map<string, ExpiringPumpTargetState>();
  private inFlightManagerTargets = new Set<string>();
  private inFlightUnactivatedKeys = new Set<string>();
  private mutations: Promise<unknown> = Promise.resolve();
  private pendingDrain = new Map<string, PendingDrainItem>();
  private pendingPumpCheck: {
    nowMs: number;
    refreshSeq: number | null;
    failed: boolean;
    refreshedProviders: Set<string> | null;
  } | null = null;
  private drainScheduled = false;
  private draining = false;
  private drainIdleResolvers: Array<() => void> = [];
  private lastPaseo: Paseo | null = null;
  private disposed = false;

  constructor(private readonly deps: QuotaReboundCoordinatorDeps) {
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

  /** Resolves once all currently queued observations and async wake drains have settled. */
  async flushForTest(): Promise<void> {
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
          this.reboundStateCorrupted = true;
        }
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | null)?.code;
        if (code !== "ENOENT") {
          this.reboundStateCorrupted = true;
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
            this.pumpStateCorrupted = true;
          } else {
            // Reset continuous idle proof across restarts while preserving persisted cooldowns and
            // unresolved wake outcome observations (H3, H7).
            this.pumpIdleSinceMs = null;
            this.pumpConsecutiveIdlePolls = 0;
            this.pumpLastIdleCheckAtMs = parsedPump.data.lastIdleCheckAtMs;
            this.pumpLastIdleRefreshSeq = null;
            this.pumpLastActiveAtMs = parsedPump.data.lastActiveAtMs;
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
          this.pumpStateCorrupted = true;
        }
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | null)?.code;
        if (code !== "ENOENT") {
          this.pumpStateCorrupted = true;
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
    const pinned: Array<[string, QuotaReboundDeliveryRecord]> = [];
    const prunable: Array<[string, QuotaReboundDeliveryRecord]> = [];
    for (const entry of this.pumpDeliveries.entries()) {
      const [key, rec] = entry;
      if (rec.status === "claimed" || rec.status === "uncertain" || referencedKeys.has(key)) {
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
          idleSinceMs: this.pumpIdleSinceMs,
          consecutiveIdlePolls: this.pumpConsecutiveIdlePolls,
          lastIdleCheckAtMs: this.pumpLastIdleCheckAtMs,
          lastIdleRefreshSeq: this.pumpLastIdleRefreshSeq,
          lastActiveAtMs: this.pumpLastActiveAtMs,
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
      } catch (err) {
        if (handle) await handle.close().catch(() => {});
        await rm(tmp, { force: true }).catch(() => {});
        throw err;
      }
    };

    const prev = PUMP_STATE_WRITE_CHAINS.get(key) ?? Promise.resolve();
    const chained = prev.then(write, write);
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
      } catch (err) {
        if (handle) await handle.close().catch(() => {});
        await rm(tmp, { force: true }).catch(() => {});
        throw err;
      }
    };

    const prev = REBOUND_STATE_WRITE_CHAINS.get(key) ?? Promise.resolve();
    const chained = prev.then(write, write);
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
    if (paseo) this.lastPaseo = paseo;
    if (this.disposed || samples.length === 0) {
      return { thawed: [], rebounded: [] };
    }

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
          // rebound tracking never fires for self-paid credits slots.
          if (
            isBlockedByNoCreditsBurn(config.providerControls[sample.provider], {
              nowMs,
              accountKey: sample.accountKey,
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
              const longHoursLeft =
                matchingLong.resetsAtMs !== null && matchingLong.resetsAtMs > nowMs
                  ? (matchingLong.resetsAtMs - nowMs) / 3_600_000
                  : null;
              const longIsExpiring =
                longHoursLeft !== null &&
                longHoursLeft <= config.policy.expiringWindowHours &&
                matchingLong.remainingPct > config.policy.expiringMinRemainingPct;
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

    const activePaseo = paseo ?? this.lastPaseo;
    if (this.pendingDrain.size > 0 && activePaseo) {
      this.scheduleDrain(activePaseo);
    }

    return {
      thawed,
      rebounded: confirmedEvents.map((item) => item.event),
    };
  }

  /**
   * Coalesced refresh-cycle hook wired to `usageCache.subscribeRefreshCycle` (H3).
   * Fires on every completed periodic refresh (including empty/failed refreshes) without adding any
   * new timer so steady expiring surplus and pending wake outcomes are always evaluated.
   */
  onRefreshCycle(cycle: RefreshCycleNotice, paseo: Paseo | null): void {
    if (paseo) this.lastPaseo = paseo;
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
      failed: Boolean(prev?.failed || cycle.failed),
      refreshedProviders: mergedProviders,
    };
    const activePaseo = paseo ?? this.lastPaseo;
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
        const batch = Array.from(this.pendingDrain.values());
        this.pendingDrain.clear();
        const pumpCheck = this.pendingPumpCheck;
        this.pendingPumpCheck = null;

        const sharedBudgetByProvider = new Map<string, number>();
        const p1ResumedAgentIds = new Set<string>();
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
            p1ResumedTotal,
          ).catch((error) => {
            console.warn("[smart-router:expiring-pump] pump cycle failed", error);
          });
        }
      }
    } finally {
      this.draining = false;
      if (
        !this.disposed &&
        (this.pendingDrain.size > 0 || this.pendingPumpCheck !== null) &&
        this.lastPaseo
      ) {
        this.scheduleDrain(this.lastPaseo);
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

  private async inspectLocalHostActivity(paseo: Paseo): Promise<LocalHostActivitySnapshot | null> {
    let cursor: string | undefined;
    const busyAgentIds = new Set<string>();
    let hasActivePartnerAgyAgent = false;
    const nonBotAgents: LocalAgentSnapshot[] = [];
    const metaMap = buildProviderMetaMap(this.deps.usageCache.peekProviderMeta());
    let sawAll = false;
    for (let pageIdx = 0; pageIdx < MAX_AGENT_LIST_PAGES; pageIdx += 1) {
      const page = await paseo.agents
        .list({
          includeBackground: true,
          page: { limit: 200, ...(cursor ? { cursor } : {}) },
        })
        .catch(() => null);
      if (!page) return null;
      for (const { agent } of page.entries) {
        if (agent.archivedAt) continue;
        // Exclude only internal / memory-extractor helpers; include background workers & waiting tasks (H4).
        if (agent.internal === true || identifyBot(agent)?.role === "helper") continue;
        const { provider, model } = readAgentProviderAndModel(agent);
        const isPartnerAgy = isPartnerAntigravityAgent(provider, model, metaMap);
        const isBusy = isAgentBusyForIdlePump(agent as never);
        if (isBusy) {
          busyAgentIds.add(agent.id);
          if (isPartnerAgy) hasActivePartnerAgyAgent = true;
        }
        const isResBot = residentBot(agent) !== null;
        if (!isResBot) {
          const createdRaw = (agent as { createdAt?: string | null }).createdAt;
          const createdAtMs = typeof createdRaw === "string" ? Date.parse(createdRaw) || 0 : 0;
          const updatedRaw = (agent as { updatedAt?: string | null }).updatedAt;
          const updatedAtMs =
            typeof updatedRaw === "string" ? Date.parse(updatedRaw) || createdAtMs : createdAtMs;
          const labels = (agent as { labels?: Record<string, string> | null }).labels ?? null;
          const parentAgentId =
            (agent as { parentAgentId?: string | null }).parentAgentId ??
            labels?.["paseo.parent-agent-id"] ??
            null;
          nonBotAgents.push({
            id: agent.id,
            provider,
            model,
            isPartnerAgy,
            createdAtMs,
            updatedAtMs,
            parentAgentId,
            isBusy,
            hasTurnActivity: hasRealAgentTurnActivity(agent, isBusy, createdAtMs, updatedAtMs),
            isResidentBot: false,
          });
        }
      }
      if (!page.pageInfo?.hasMore) {
        sawAll = true;
        break;
      }
      if (!page.pageInfo.nextCursor) return null;
      cursor = page.pageInfo.nextCursor;
    }
    return sawAll ? { busyAgentIds, hasActivePartnerAgyAgent, nonBotAgents } : null;
  }

  private async collectActiveNonHelperAgentIds(paseo: Paseo): Promise<Set<string> | null> {
    const snap = await this.inspectLocalHostActivity(paseo);
    return snap ? snap.busyAgentIds : null;
  }

  private async inspectPeerHostsActivity(
    paseo: Paseo,
    peers: ReadonlyArray<{ serverId: string }>,
  ): Promise<Map<string, PeerHostActivitySnapshot> | null> {
    const byPeer = new Map<string, PeerHostActivitySnapshot>();
    if (peers.length === 0) return byPeer;
    const metaMap = buildProviderMetaMap(this.deps.usageCache.peekProviderMeta());
    for (const peer of peers) {
      let remote: Paseo | null = null;
      let timedOut = false;
      try {
        const clientPromise = paseo.hosts.client(peer.serverId).then((client) => {
          if (timedOut) {
            void client.dispose().catch(() => {});
            return null;
          }
          remote = client;
          return client;
        });
        const connected = await withBoundedTimeout(clientPromise, PEER_OUTCOME_TIMEOUT_MS);
        if (!connected) {
          timedOut = true;
          return null;
        }
        const busyAgentIds = new Set<string>();
        let hasActivePartnerAgyAgent = false;
        const nonBotAgents: PeerAgentSnapshot[] = [];
        let cursor: string | undefined;
        let sawAll = false;
        for (let pageIdx = 0; pageIdx < MAX_AGENT_LIST_PAGES; pageIdx += 1) {
          const page = await withBoundedTimeout(
            connected.agents
              .list({
                includeBackground: true,
                sort: [{ key: "created_at", direction: "desc" }],
                page: { limit: 200, ...(cursor ? { cursor } : {}) },
              })
              .catch(() => null),
            PEER_OUTCOME_TIMEOUT_MS,
          );
          if (!page) return null;
          for (const { agent } of page.entries) {
            if (agent.archivedAt) continue;
            if (agent.internal === true || identifyBot(agent)?.role === "helper") continue;
            const { provider, model } = readAgentProviderAndModel(agent);
            const isPartnerAgy = isPartnerAntigravityAgent(provider, model, metaMap);
            const isBusy = isAgentBusyForIdlePump(agent as never);
            if (isBusy) {
              busyAgentIds.add(agent.id);
              if (isPartnerAgy) hasActivePartnerAgyAgent = true;
            }
            if (residentBot(agent) !== null) continue;
            const createdRaw = (agent as { createdAt?: string | null }).createdAt;
            const createdAtMs = typeof createdRaw === "string" ? Date.parse(createdRaw) || 0 : 0;
            const updatedRaw = (agent as { updatedAt?: string | null }).updatedAt;
            const updatedAtMs =
              typeof updatedRaw === "string" ? Date.parse(updatedRaw) || createdAtMs : createdAtMs;
            const labels = (agent as { labels?: Record<string, string> | null }).labels ?? null;
            const parentAgentId =
              (agent as { parentAgentId?: string | null }).parentAgentId ??
              labels?.["paseo.parent-agent-id"] ??
              null;
            nonBotAgents.push({
              serverId: peer.serverId,
              agentKey: `${peer.serverId}:${agent.id}`,
              provider,
              model,
              isPartnerAgy,
              createdAtMs,
              updatedAtMs,
              parentAgentId,
              isBusy,
              hasTurnActivity: hasRealAgentTurnActivity(agent, isBusy, createdAtMs, updatedAtMs),
            });
          }
          if (!page.pageInfo?.hasMore) {
            sawAll = true;
            break;
          }
          if (!page.pageInfo.nextCursor) return null;
          cursor = page.pageInfo.nextCursor;
        }
        if (!sawAll) return null;
        byPeer.set(peer.serverId, {
          serverId: peer.serverId,
          busyAgentIds,
          hasActivePartnerAgyAgent,
          nonBotAgents,
        });
      } catch {
        return null;
      } finally {
        timedOut = true;
        if (remote) {
          const toDispose: Paseo = remote;
          void toDispose.dispose().catch(() => {});
        }
      }
    }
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
          const groupKey =
            bot.source === "personal-assistants" ? `pa:${agent.id}` : botGroupKey(bot);
          matches.push({ agent, groupKey });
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
    // C2: Refuse queueing onto a busy Manager; only wake genuinely idle Managers.
    if (isAgentBusyForIdlePump(botAgent as never)) {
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

    const botModel =
      (botAgent as { model?: string | null; runtimeInfo?: { model?: string | null } | null })
        .runtimeInfo?.model ??
      (botAgent as { model?: string | null }).model ??
      null;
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
      cooldowns,
      capabilities: this.getCapabilities(provider, botSample.accountKey),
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
      cooldowns,
      capabilities: this.getCapabilities(event.provider, event.accountKey),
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

    // M5: Local host pressure + complete paginated active agent set.
    if (this.deps.clusterHealth) {
      const health = await this.deps.clusterHealth
        .collectLocalHostHealth({
          paseo,
          config: this.getConfig(),
          usageCache: this.deps.usageCache,
          cooldownStore: this.deps.cooldownStore,
          refresh: false,
          nowMs,
        })
        .catch(() => null);
      if (!health || health.state !== "ready") return;
    }
    const activeAgentIds = await this.collectActiveNonHelperAgentIds(paseo);
    if (activeAgentIds === null) return;
    // F9: Deduplicate P1-resumed agent IDs against already-running agents AND track per-send
    // capacity reservations across multiple Manager targets in this loop.
    const reservedActiveIds = new Set<string>(activeAgentIds);
    for (const resumedId of p1ResumedAgentIds) {
      reservedActiveIds.add(resumedId);
    }
    if (reservedActiveIds.size >= config.cluster.maxRunningAgents) return;

    const selfServerId =
      (await paseo.hosts
        ?.list?.()
        .then((res) => res.self?.serverId ?? null)
        .catch(() => null)) ?? null;
    const eventFamily = resolveModelFamily(event.provider, repModel, metaMap);

    for (const target of reboundPolicy.managerTargets) {
      if (this.disposed || !this.isUsable()) break;
      const iterCfg = this.getConfig();
      if (reservedActiveIds.size >= iterCfg.cluster.maxRunningAgents) break;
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
      const resolvedBotIdentity = residentBot(botAgent);
      const targetKey = resolvedBotIdentity
        ? resolvedBotIdentity.source === "personal-assistants"
          ? `pa:${botAgent.id}`
          : botGroupKey(resolvedBotIdentity)
        : `agent:${botAgent.id}`;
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
        // F3 & C2 & C4: Final pre-send re-verification AFTER async bot refresh!
        // Re-reads live config, target authorization, quality brake, capacity, source evidence,
        // and Manager execution safety right before `send`.
        const refreshedBot = await paseo.agents.ref(botAgent.id).refresh().catch(() => null);
        const liveBot = refreshedBot?.agent as ListedAgent | undefined;
        const liveCfg = this.getConfig();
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
            cooldowns: liveCooldowns,
            capabilities: this.getCapabilities(event.provider, event.accountKey),
            nowMs: preSendNowMs,
            requireShortWindowHeadroomForManager: true,
          }).admitted;

        const eventAgySafe = isAntigravityFamily(event.provider, effectiveMetaMap)
          ? await this.checkAntigravityNoCredits(event.provider).catch(() => false)
          : true;

        const stillSafe =
          Boolean(liveBot) &&
          !this.disposed &&
          this.isUsable() &&
          liveCfg.recovery.enabled &&
          liveCfg.recovery.quotaRebound.enabled &&
          liveCfg.recovery.quotaRebound.managerWakeEnabled &&
          targetAuthorized &&
          !brakeTripped &&
          reservedActiveIds.size < liveCfg.cluster.maxRunningAgents &&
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
          activeAgentsCount: reservedActiveIds.size,
          maxRunningAgents: liveCfg.cluster.maxRunningAgents,
          expiringWindowHours: liveCfg.policy.expiringWindowHours,
        });

        try {
          await paseo.agents.ref(botAgent.id).send(prompt, {
            activeTurnBehavior: "queue",
            messageId,
          });
          reservedActiveIds.add(botAgent.id);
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

  /**
   * Expiring Surplus Pump + pending wake outcome settlement (Option A; H1–H7, M1–M3).
   * Reuses periodic usage refreshes (zero new timers), settles any pending `awaiting_outcome`
   * wakes even when quota drops or host becomes busy, enforces sustained anti-false-idle checks,
   * requires 2-cycle candidate confirmation, and persists conservative 6h backoff BEFORE `send`
   * (shortening to `baseCooldownMinutes` only once real non-bot work is confirmed).
   */
  private async runExpiringSurplusPumpCycle(
    paseo: Paseo,
    cycle: {
      nowMs: number;
      refreshSeq: number | null;
      failed: boolean;
      refreshedProviders: ReadonlySet<string> | null;
    },
    p1ResumedTotal: number,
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
    const hostsRes = await paseo.hosts?.list?.().catch(() => null);
    if (!hostsRes) return;
    const selfServerId = hostsRes.self?.serverId ?? null;
    const onlinePeers = (hostsRes.hosts ?? [])
      .filter(
        (h) =>
          Boolean(h.serverId) &&
          h.serverId !== selfServerId &&
          h.enabled !== false &&
          h.status === "online",
      )
      .map((h) => ({ serverId: h.serverId! }));

    const localActivity = await this.inspectLocalHostActivity(paseo);

    // Step A: Unconditionally settle any pending `awaiting_outcome` pump wakeups (H5, H7, Finding #10),
    // even if quota later dropped below threshold or the host became busy.
    // Only count actual non-bot work produced inside `[wakeAtMs, observeDeadlineMs]` so late or
    // unrelated idle drafts after the observation window can never defeat the 6h no-work backoff.
    const awaitingTargets = await this.runSerialized(async () =>
      Array.from(this.pumpTargets.entries()).filter(
        ([, state]) => state.lastWakeStatus === "awaiting_outcome" && state.lastWakeAtMs !== null,
      ),
    );
    let peerActivityMap: Map<string, PeerHostActivitySnapshot> | null = null;
    let peerActivityAttempted = false;
    const getPeerActivity = async (): Promise<Map<string, PeerHostActivitySnapshot> | null> => {
      if (onlinePeers.length === 0) return new Map();
      if (!peerActivityAttempted) {
        peerActivityAttempted = true;
        peerActivityMap = await this.inspectPeerHostsActivity(paseo, onlinePeers);
      }
      return peerActivityMap;
    };

    if (awaitingTargets.length > 0 && localActivity !== null) {
      const peersMap = await getPeerActivity();
      const allPeerNonBotAgents: PeerAgentSnapshot[] | null =
        peersMap !== null
          ? Array.from(peersMap.values()).flatMap((p) => p.nonBotAgents)
          : null;
      const latestSamplesForOutcome = this.deps.usageCache.peekAllLatestEvidence();
      for (const [targetKey, state] of awaitingTargets) {
        const wakeAtMs = state.lastWakeAtMs!;
        const deadlineMs =
          state.observeDeadlineMs ?? wakeAtMs + pumpPolicy.activityObserveMinutes * 60_000;
        const baseline = new Set(state.baselineAgentKeys);
        const managerIdFromKey = targetKey.startsWith("pa:")
          ? targetKey.slice(3)
          : targetKey.startsWith("agent:")
            ? targetKey.slice(6)
            : null;
        const localServerTag = selfServerId ?? "local";
        const withinObserveWindow = nowMs <= deadlineMs;

        const wakeUnactivatedKeys = Array.from(
          new Set([
            ...extractUnactivatedCandidateKeys(state.lastWakeDeliveryKey),
            ...extractUnactivatedCandidateKeys(state.lastCandidateSummary),
          ]),
        );
        const isUnactivatedOnlyWake =
          wakeUnactivatedKeys.length > 0 &&
          !(state.lastCandidateSummary ?? "")
            .split(",")
            .some((part) => part.startsWith("sub:") || part.startsWith("credits:"));

        const isPartnerWorkAgent = (
          agentKey: string,
          createdAtMs: number,
          updatedAtMs: number,
          parentAgentId: string | null,
          isBusy: boolean,
          hasTurnActivity: boolean,
          isPartnerAgy: boolean,
        ): boolean => {
          if (!isPartnerAgy) return false;
          const inWindowCreation = createdAtMs >= wakeAtMs - 5_000 && createdAtMs <= deadlineMs;
          const isChild = Boolean(managerIdFromKey && parentAgentId === managerIdFromKey);
          if (!baseline.has(agentKey) && inWindowCreation && (isBusy || hasTurnActivity || isChild)) {
            return true;
          }
          if (withinObserveWindow && isBusy && updatedAtMs >= wakeAtMs - 5_000) {
            return true;
          }
          return false;
        };

        const isProductiveAgent = (
          agentKey: string,
          createdAtMs: number,
          updatedAtMs: number,
          parentAgentId: string | null,
          isBusy: boolean,
          hasTurnActivity: boolean,
          isPartnerAgy: boolean,
        ): boolean => {
          if (isUnactivatedOnlyWake) {
            return isPartnerWorkAgent(
              agentKey,
              createdAtMs,
              updatedAtMs,
              parentAgentId,
              isBusy,
              hasTurnActivity,
              isPartnerAgy,
            );
          }
          const inWindowCreation = createdAtMs >= wakeAtMs - 5_000 && createdAtMs <= deadlineMs;
          const isChild = Boolean(managerIdFromKey && parentAgentId === managerIdFromKey);
          if (!baseline.has(agentKey) && inWindowCreation && (isBusy || hasTurnActivity || isChild)) {
            return true;
          }
          // Ignore agents that were already busy in baseline before the wake (F7).
          if (withinObserveWindow && isBusy && (!baseline.has(agentKey) || updatedAtMs >= wakeAtMs - 5_000)) {
            return true;
          }
          return false;
        };

        const foundLocalWork = localActivity.nonBotAgents.some((a) =>
          isProductiveAgent(
            `${localServerTag}:${a.id}`,
            a.createdAtMs,
            a.updatedAtMs,
            a.parentAgentId,
            a.isBusy,
            a.hasTurnActivity,
            a.isPartnerAgy,
          ),
        );
        const foundPeerWork =
          allPeerNonBotAgents !== null &&
          allPeerNonBotAgents.some((a) =>
            isProductiveAgent(
              a.agentKey,
              a.createdAtMs,
              a.updatedAtMs,
              a.parentAgentId,
              a.isBusy,
              a.hasTurnActivity,
              a.isPartnerAgy,
            ),
          );
        const foundPartnerAgyWork =
          wakeUnactivatedKeys.length > 0 &&
          (localActivity.nonBotAgents.some((a) =>
            isPartnerWorkAgent(
              `${localServerTag}:${a.id}`,
              a.createdAtMs,
              a.updatedAtMs,
              a.parentAgentId,
              a.isBusy,
              a.hasTurnActivity,
              a.isPartnerAgy,
            ),
          ) ||
            (allPeerNonBotAgents !== null &&
              allPeerNonBotAgents.some((a) =>
                isPartnerWorkAgent(
                  a.agentKey,
                  a.createdAtMs,
                  a.updatedAtMs,
                  a.parentAgentId,
                  a.isBusy,
                  a.hasTurnActivity,
                  a.isPartnerAgy,
                ),
              )));
        const timerIgnitedByFreshEvidence =
          wakeUnactivatedKeys.length > 0 &&
          wakeUnactivatedKeys.some((uKey) => {
            const parsed = parseUnactivatedCandidateKey(uKey);
            if (!parsed) return false;
            return latestSamplesForOutcome.some((sample) => {
              if (
                sample.provider !== parsed.provider ||
                sample.accountKey !== parsed.accountKey ||
                sample.isConflicting ||
                sample.observedAtMs <= wakeAtMs ||
                !isFreshObservationTime(sample.observedAtMs, nowMs)
              ) {
                return false;
              }
              const classified = classifyAntigravityPool({
                pool: "3p",
                windows: sample.windows,
                nowMs,
                weeklyCutoffPct: config.policy.weeklyCutoffPct,
                sessionCutoffPct: config.policy.sessionCutoffPct,
              });
              return (
                classified.kind === "healthy" ||
                classified.kind === "exhausted_weekly" ||
                classified.kind === "exhausted_session"
              );
            });
          });
        const partnerAgySettled = foundPartnerAgyWork || timerIgnitedByFreshEvidence;

        if (foundLocalWork || foundPeerWork || (isUnactivatedOnlyWake && timerIgnitedByFreshEvidence)) {
          await this.runSerialized(async () => {
            const cur = this.pumpTargets.get(targetKey);
            if (!cur || cur.lastWakeStatus !== "awaiting_outcome" || cur.lastWakeAtMs !== wakeAtMs) {
              return;
            }
            const latestPumpCfg = this.getConfig().recovery.quotaRebound.expiringPump;
            const prevSummary = cur.lastCandidateSummary ?? "";
            const nextSummary =
              partnerAgySettled && !prevSummary.includes("3p-settled")
                ? `${prevSummary}${prevSummary ? "," : ""}3p-settled`.slice(0, 400)
                : cur.lastCandidateSummary;
            this.pumpTargets.set(targetKey, {
              ...cur,
              lastWakeStatus: "productive",
              observeDeadlineMs: null,
              consecutiveNoWorkWakes: 0,
              cooldownUntilMs: wakeAtMs + latestPumpCfg.baseCooldownMinutes * 60_000,
              lastCandidateSummary: nextSummary,
            });
            await this.persistPumpState(false);
          });
          continue;
        }

        if (nowMs >= deadlineMs) {
          // If peer listing failed while peers exist, stay conservative (keep 6h backoff once grace passes).
          let managerStillRunning = false;
          if (managerIdFromKey && nowMs < deadlineMs + OUTCOME_MANAGER_EXTRA_GRACE_MS) {
            const mgrSnap = await paseo.agents.ref(managerIdFromKey).refresh().catch(() => null);
            if (mgrSnap?.agent && isAgentBusyForIdlePump(mgrSnap.agent as never)) {
              managerStillRunning = true;
            }
          }
          if (!managerStillRunning) {
            await this.runSerialized(async () => {
              const cur = this.pumpTargets.get(targetKey);
              if (!cur || cur.lastWakeStatus !== "awaiting_outcome" || cur.lastWakeAtMs !== wakeAtMs) {
                return;
              }
              const latestPumpCfg = this.getConfig().recovery.quotaRebound.expiringPump;
              const backoffUntil = wakeAtMs + latestPumpCfg.idleBackoffMinutes * 60_000;
              this.pumpTargets.set(targetKey, {
                ...cur,
                lastWakeStatus: "no_new_work",
                observeDeadlineMs: null,
                consecutiveNoWorkWakes: cur.consecutiveNoWorkWakes + 1,
                cooldownUntilMs: Math.max(cur.cooldownUntilMs, backoffUntil),
              });
              await this.persistPumpState(false);
            });
          }
        }
      }
    }

    // Step B: Sustained local idle & objective hardware backpressure verification (H3, H4, F6).
    const recoveryReady = this.deps.isRecoveryReady ? this.deps.isRecoveryReady() : true;
    const pendingRecovery = this.deps.hasPendingRecoveryWork
      ? this.deps.hasPendingRecoveryWork()
      : false;
    const baseLocalReady =
      !cycle.failed &&
      p1ResumedTotal === 0 &&
      recoveryReady &&
      !pendingRecovery &&
      localActivity !== null;
    const localBusy = !baseLocalReady || localActivity!.busyAgentIds.size > 0;

    let localHealth: HostHealthSnapshot | null = null;
    const healthConfig = this.getConfig();
    if (baseLocalReady && this.deps.clusterHealth) {
      localHealth = await this.deps.clusterHealth
        .collectLocalHostHealth({
          paseo,
          config: healthConfig,
          usageCache: this.deps.usageCache,
          cooldownStore: this.deps.cooldownStore,
          refresh: true,
          nowMs,
        })
        .catch(() => null);
    }
    const hardwareReady = Boolean(
      !localBusy &&
        localHealth &&
        localHealth.state === "ready" &&
        localHealth.cpuBusyPct !== null &&
        localHealth.availableMemoryGiB !== null &&
        localHealth.freeDiskGiB !== null,
    );
    const unactivatedLocalHeadroomReady = Boolean(
      baseLocalReady &&
        !localActivity!.hasActivePartnerAgyAgent &&
        hasObjectiveHardwareHeadroom(localHealth, healthConfig, localActivity!.busyAgentIds.size),
    );

    const idleUpdate = await this.runSerialized(async () => {
      const clockRollback =
        this.pumpLastIdleCheckAtMs !== null && nowMs < this.pumpLastIdleCheckAtMs;
      const pollGapExceeded =
        this.pumpLastIdleCheckAtMs !== null &&
        nowMs - this.pumpLastIdleCheckAtMs > MAX_IDLE_POLL_GAP_MS;

      if (localBusy || cycle.failed || !hardwareReady || clockRollback || pollGapExceeded) {
        const hadIdle = this.pumpIdleSinceMs !== null || this.pumpConsecutiveIdlePolls > 0;
        this.pumpIdleSinceMs = null;
        this.pumpConsecutiveIdlePolls = 0;
        if (localBusy) this.pumpLastActiveAtMs = nowMs;
        // Start a fresh idle window on this tick if the only reason was a gap/rollback and host is actually idle now.
        if (!localBusy && !cycle.failed && hardwareReady) {
          this.pumpIdleSinceMs = nowMs;
          this.pumpConsecutiveIdlePolls = 1;
          this.pumpLastIdleRefreshSeq = cycle.refreshSeq;
        }
        this.pumpLastIdleCheckAtMs = nowMs;
        if (hadIdle || localBusy) {
          await this.persistPumpState(false);
        }
        return { sustained: false, idleMinutes: 0 };
      }

      if (this.pumpIdleSinceMs === null) {
        this.pumpIdleSinceMs = nowMs;
        this.pumpConsecutiveIdlePolls = 1;
      } else if (
        cycle.refreshSeq === null ||
        this.pumpLastIdleRefreshSeq === null ||
        cycle.refreshSeq > this.pumpLastIdleRefreshSeq
      ) {
        this.pumpConsecutiveIdlePolls += 1;
      }
      this.pumpLastIdleCheckAtMs = nowMs;
      this.pumpLastIdleRefreshSeq = cycle.refreshSeq;
      await this.persistPumpState(false);

      const elapsedMs = nowMs - this.pumpIdleSinceMs;
      const requiredPolls = pumpPolicy.minIdleMinutes === 0 ? 1 : 2;
      const sustained =
        elapsedMs >= pumpPolicy.minIdleMinutes * 60_000 &&
        this.pumpConsecutiveIdlePolls >= requiredPolls;
      return { sustained, idleMinutes: elapsedMs / 60_000 };
    });

    // Step C: Evaluate expiring candidates and advance 2-refresh-cycle confirmation (H1, H2).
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

    const pendingReboundKeys = new Set<string>();
    for (const [k, rec] of this.windows) {
      if (rec.pendingRebound) pendingReboundKeys.add(k);
    }

    const supportedModelsByProvider = buildSupportedModelsByProvider(hostProviders);
    const rawCandidates = evaluateExpiringPumpCandidates({
      samples: this.deps.usageCache.peekAllLatestEvidence(),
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
      cooldowns,
      getCapabilities: (prov, acct) => this.getCapabilities(prov, acct),
      pendingReboundWindowKeys: pendingReboundKeys,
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

    const confirmedNormal = idleUpdate.sustained
      ? confirmedCandidates.filter((c) => c.kind !== "rolling_timer_unactivated")
      : [];
    const confirmedUnactivated = unactivatedLocalHeadroomReady
      ? confirmedCandidates.filter((c) => c.kind === "rolling_timer_unactivated")
      : [];
    const gatedConfirmed = [...confirmedNormal, ...confirmedUnactivated];
    if (gatedConfirmed.length === 0) return;

    // Step D: Antigravity no-credits guard, quality brake, and per-kind peer checks (F1, F6, M3, H5).
    const metaMap = buildProviderMetaMap(providerMeta);
    const agySafeCandidates: ExpiringSurplusCandidate[] = [];
    for (const cand of gatedConfirmed) {
      if (isAntigravityFamily(cand.provider, metaMap)) {
        const noG1 = await this.checkAntigravityNoCredits(cand.provider).catch(() => false);
        if (!noG1) continue;
      }
      agySafeCandidates.push(cand);
    }
    if (agySafeCandidates.length === 0) return;

    if (await this.isQualityBrakeTripped(reboundPolicy.qualityBrakePath, nowMs)) {
      return;
    }

    const agySafeNormal = agySafeCandidates.filter((c) => c.kind !== "rolling_timer_unactivated");
    const agySafeUnactivated = agySafeCandidates.filter(
      (c) => c.kind === "rolling_timer_unactivated",
    );

    let peerSnapshotsForCheck: Array<{
      serverId: string;
      state: string;
      disabledFamilies: readonly string[];
      runningAgents: number | null;
      cpuBusyPct: number | null;
      availableMemoryGiB: number | null;
      freeDiskGiB: number | null;
    }> = [];
    const peerIdleFilter = (
      candidates: readonly ExpiringSurplusCandidate[],
      peerSnaps: typeof peerSnapshotsForCheck,
      peersActivity: Map<string, PeerHostActivitySnapshot> | null,
    ): ExpiringSurplusCandidate[] =>
      candidates.filter((cand) => {
        const supportingPeers = peerSnaps.filter(
          (p) => !p.disabledFamilies.includes(cand.baseFamily),
        );
        // Host-exclusive families (e.g. local-only Claude when peer disables Claude) ignore peer busyness (H5).
        if (supportingPeers.length === 0) return true;
        if (!peersActivity) return false;
        return supportingPeers.every((p) => {
          const act = peersActivity.get(p.serverId);
          return (
            p.state === "ready" &&
            p.cpuBusyPct !== null &&
            p.availableMemoryGiB !== null &&
            p.freeDiskGiB !== null &&
            p.runningAgents === 0 &&
            act !== undefined &&
            act.busyAgentIds.size === 0
          );
        });
      });

    let eligibleNormal: ExpiringSurplusCandidate[] = agySafeNormal;
    if (
      agySafeNormal.length > 0 &&
      pumpPolicy.respectPeerBusyForSharedFamilies &&
      config.cluster.enabled &&
      onlinePeers.length > 0 &&
      this.deps.clusterHealth
    ) {
      const [clusterStatus, peersActivity] = await Promise.all([
        this.deps.clusterHealth
          .collectClusterStatus({
            paseo,
            config: this.getConfig(),
            usageCache: this.deps.usageCache,
            cooldownStore: this.deps.cooldownStore,
            refresh: true,
            nowMs,
          })
          .catch(() => null),
        getPeerActivity(),
      ]);
      if (!clusterStatus) {
        eligibleNormal = [];
      } else {
        peerSnapshotsForCheck = clusterStatus.hosts.filter((h) => !h.isSelf && h.online);
        // Fail closed if any online peer is missing from clusterStatus snapshots.
        if (onlinePeers.some((op) => !peerSnapshotsForCheck.some((ps) => ps.serverId === op.serverId))) {
          eligibleNormal = [];
        } else {
          eligibleNormal = peerIdleFilter(agySafeNormal, peerSnapshotsForCheck, peersActivity);
        }
      }
    }

    // F6: For unactivated 3p ignition, ALWAYS inspect online peers regardless of `cluster.enabled`
    // or `respectPeerBusyForSharedFamilies`, failing closed on peer read errors and suppressing
    // only when a peer already runs an active 3p agent (never blocked by unrelated peer CI/tasks).
    let eligibleUnactivated = agySafeUnactivated;
    if (agySafeUnactivated.length > 0 && onlinePeers.length > 0) {
      const peersActivity = await getPeerActivity();
      if (
        peersActivity === null ||
        Array.from(peersActivity.values()).some((p) => p.hasActivePartnerAgyAgent)
      ) {
        eligibleUnactivated = [];
      }
    }

    const eligibleCandidates = [...eligibleNormal, ...eligibleUnactivated];
    if (eligibleCandidates.length === 0) return;

    // Step E: Consolidated per-target crash-safe wakeup with upfront 6h conservative backoff (H6, H7).
    const localServerTag = selfServerId ?? "local";
    for (const target of reboundPolicy.managerTargets) {
      if (this.disposed || !this.isUsable()) break;
      if (target.serverId && (!selfServerId || target.serverId !== selfServerId)) {
        continue;
      }
      const targetCandidates =
        target.families && target.families.length > 0
          ? eligibleCandidates.filter((c) => target.families!.includes(c.modelFamily))
          : eligibleCandidates;
      if (targetCandidates.length === 0) continue;

      const botAgent = await this.resolveLocalManagerTarget(paseo, target);
      if (!botAgent) continue;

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
      if (!safeManager) continue;

      const resolvedBotIdentity = residentBot(botAgent);
      const targetKey = resolvedBotIdentity
        ? resolvedBotIdentity.source === "personal-assistants"
          ? `pa:${botAgent.id}`
          : botGroupKey(resolvedBotIdentity)
        : `agent:${botAgent.id}`;

      const baselinePeerMap = await getPeerActivity();
      if (onlinePeers.length > 0 && baselinePeerMap === null) continue;
      const baselinePeerAgents = baselinePeerMap
        ? Array.from(baselinePeerMap.values()).flatMap((p) => p.nonBotAgents)
        : [];

      const baselineAgentKeys: string[] = [
        ...localActivity!.nonBotAgents.map((a) => `${localServerTag}:${a.id}`),
        ...baselinePeerAgents.map((a) => a.agentKey),
      ].slice(0, 600);

      let claimedCandidates: ExpiringSurplusCandidate[] = [];
      let prevTargetStateBeforeClaim: ExpiringPumpTargetState | undefined;
      const claimed = await this.runSerialized(async () => {
        await this.ensureLoaded();
        if (this.reboundStateCorrupted || this.pumpStateCorrupted) return false;
        if (this.inFlightManagerTargets.has(targetKey)) return false;
        const checkNow = this.nowMs();
        const latestReboundPolicy = this.getConfig().recovery.quotaRebound;
        const latestPumpPolicy = latestReboundPolicy.expiringPump;
        const lastReboundWake = this.lastManagerWakeByTarget.get(targetKey) ?? 0;
        if (checkNow - lastReboundWake < latestPumpPolicy.baseCooldownMinutes * 60_000) {
          return false;
        }
        const prevTarget = this.pumpTargets.get(targetKey);
        if (prevTarget) {
          if (prevTarget.lastWakeStatus === "awaiting_outcome") return false;
          if (checkNow < prevTarget.cooldownUntilMs) return false;
        }
        // Defense-in-depth against partial state: verify no recent delivery exists for this target.
        for (const rec of this.pumpDeliveries.values()) {
          if (rec.targetKey !== targetKey) continue;
          const guardMs =
            rec.status === "claimed" || rec.status === "uncertain"
              ? latestPumpPolicy.idleBackoffMinutes * 60_000
              : latestPumpPolicy.baseCooldownMinutes * 60_000;
          if (checkNow - rec.claimedAtMs < guardMs) {
            return false;
          }
        }

        // F8: Candidate-scoped cross-target deduplication for unactivated 3p ignition so multiple
        // Managers (e.g. Flow + AMIO) never duplicate wakes for the same unactivated pool across
        // cycles, restarts, or uncertain sends (using v1 delivery keys & summaries).
        const isUnactivatedKeyGuarded = (uKey: string): boolean => {
          if (this.inFlightUnactivatedKeys.has(uKey)) return true;
          for (const tState of this.pumpTargets.values()) {
            const tKeys = [
              ...extractUnactivatedCandidateKeys(tState.lastWakeDeliveryKey),
              ...extractUnactivatedCandidateKeys(tState.lastCandidateSummary),
            ];
            if (!tKeys.includes(uKey)) continue;
            if (tState.lastWakeStatus === "awaiting_outcome") return true;
            const settled3p =
              tState.lastWakeStatus === "productive" &&
              (tState.lastCandidateSummary ?? "").includes("3p-settled");
            const effectiveGuardUntil =
              !settled3p && tState.lastWakeAtMs !== null
                ? Math.max(
                    tState.cooldownUntilMs,
                    tState.lastWakeAtMs + latestPumpPolicy.idleBackoffMinutes * 60_000,
                  )
                : tState.cooldownUntilMs;
            if (checkNow < effectiveGuardUntil) {
              return true;
            }
          }
          for (const [dKey, rec] of this.pumpDeliveries.entries()) {
            if (!extractUnactivatedCandidateKeys(dKey).includes(uKey)) continue;
            const guardMs =
              rec.status === "claimed" || rec.status === "uncertain"
                ? latestPumpPolicy.idleBackoffMinutes * 60_000
                : latestPumpPolicy.baseCooldownMinutes * 60_000;
            if (checkNow - rec.claimedAtMs < guardMs) {
              return true;
            }
          }
          return false;
        };

        const filteredForClaim = targetCandidates.filter(
          (c) => c.kind !== "rolling_timer_unactivated" || !isUnactivatedKeyGuarded(c.candidateKey),
        );
        if (filteredForClaim.length === 0) return false;

        claimedCandidates = filteredForClaim;
        const claim = pumpClaimIdentity(filteredForClaim, targetKey, checkNow);
        const { deliveryKey, messageId, summary } = claim;
        prevTargetStateBeforeClaim = prevTarget;
        this.pumpDeliveries.set(deliveryKey, {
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
          observeDeadlineMs: checkNow + latestPumpPolicy.activityObserveMinutes * 60_000,
          cooldownUntilMs: checkNow + latestPumpPolicy.idleBackoffMinutes * 60_000,
          consecutiveNoWorkWakes: prevTarget?.consecutiveNoWorkWakes ?? 0,
          baselineAgentKeys,
          lastCandidateSummary: summary,
        });
        try {
          await this.persistPumpState(true);
          this.inFlightManagerTargets.add(targetKey);
          for (const uKey of claim.unactivatedKeys) {
            this.inFlightUnactivatedKeys.add(uKey);
          }
          return { claim, claimedAtMs: checkNow };
        } catch {
          this.pumpDeliveries.delete(deliveryKey);
          if (prevTarget) this.pumpTargets.set(targetKey, prevTarget);
          else this.pumpTargets.delete(targetKey);
          return false;
        }
      });

      if (!claimed) continue;
      let { claim } = claimed;
      let dispatchAttempted = false;

      try {
        // Final pre-send re-verification AFTER async claim & refresh (C4, F1, F5, F6, H1, H4):
        // re-checks live activity, peers, hardware, brake, live target families, Antigravity
        // zero-credits launch config on every candidate, reset cycles, and Manager safety.
        const hasClaimedUnactivated = claimedCandidates.some(
          (c) => c.kind === "rolling_timer_unactivated",
        );
        const hasClaimedNormal = claimedCandidates.some(
          (c) => c.kind !== "rolling_timer_unactivated",
        );
        const needPreSendPeers =
          onlinePeers.length > 0 &&
          (hasClaimedUnactivated ||
            (hasClaimedNormal &&
              this.getConfig().recovery.quotaRebound.expiringPump.respectPeerBusyForSharedFamilies &&
              this.getConfig().cluster.enabled));
        const [refreshedBot, preSendActivity, preSendHealth, preSendPeersActivity] = await Promise.all([
          paseo.agents.ref(botAgent.id).refresh().catch(() => null),
          this.inspectLocalHostActivity(paseo),
          this.deps.clusterHealth
            ? this.deps.clusterHealth
                .collectLocalHostHealth({
                  paseo,
                  config: this.getConfig(),
                  usageCache: this.deps.usageCache,
                  cooldownStore: this.deps.cooldownStore,
                  refresh: true,
                  nowMs: this.nowMs(),
                })
                .catch(() => null)
            : Promise.resolve(null),
          needPreSendPeers ? this.inspectPeerHostsActivity(paseo, onlinePeers) : Promise.resolve(new Map()),
        ]);
        const liveBot = refreshedBot?.agent as ListedAgent | undefined;
        const liveCfg = this.getConfig();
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
          cooldowns: liveCooldowns,
          getCapabilities: (prov, acct) => this.getCapabilities(prov, acct),
          pendingReboundWindowKeys: pendingReboundKeys,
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
            return isSameResetCycle(orig.resetsAtMs, c.resetsAtMs);
          }
          if (orig.kind === "expiring_free_credits" && c.kind === "expiring_free_credits") {
            if (orig.creditsExpiresAtMs === null && c.creditsExpiresAtMs === null) return true;
            if (orig.creditsExpiresAtMs === null || c.creditsExpiresAtMs === null) return false;
            return isSameResetCycle(orig.creditsExpiresAtMs, c.creditsExpiresAtMs);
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

        const preSendPendingRecovery = this.deps.hasPendingRecoveryWork?.() ?? false;
        const preSendHwReady = Boolean(
          preSendHealth &&
            preSendHealth.state === "ready" &&
            preSendHealth.cpuBusyPct !== null &&
            preSendHealth.availableMemoryGiB !== null &&
            preSendHealth.freeDiskGiB !== null,
        );
        const preSendIdle =
          preSendActivity !== null &&
          preSendActivity.busyAgentIds.size === 0 &&
          !preSendPendingRecovery;
        const preSendUnactivatedReady = Boolean(
          preSendActivity !== null &&
            !preSendPendingRecovery &&
            !preSendActivity.hasActivePartnerAgyAgent &&
            hasObjectiveHardwareHeadroom(preSendHealth, liveCfg, preSendActivity.busyAgentIds.size) &&
            (onlinePeers.length === 0 ||
              (preSendPeersActivity !== null &&
                !Array.from(preSendPeersActivity.values()).some(
                  (p) => p.hasActivePartnerAgyAgent,
                ))),
        );

        const preSendNormalCandidates =
          preSendHwReady && preSendIdle
            ? liveCfg.recovery.quotaRebound.expiringPump.respectPeerBusyForSharedFamilies &&
              liveCfg.cluster.enabled &&
              onlinePeers.length > 0
              ? peerIdleFilter(
                  agyVerifiedPreSend.filter((c) => c.kind !== "rolling_timer_unactivated"),
                  peerSnapshotsForCheck,
                  preSendPeersActivity,
                )
              : agyVerifiedPreSend.filter((c) => c.kind !== "rolling_timer_unactivated")
            : [];
        const preSendUnactivatedCandidates = preSendUnactivatedReady
          ? agyVerifiedPreSend.filter((c) => c.kind === "rolling_timer_unactivated")
          : [];
        const finalCandidates = [...preSendNormalCandidates, ...preSendUnactivatedCandidates];

        const stillSafe =
          Boolean(liveBot) &&
          !this.disposed &&
          this.isUsable() &&
          liveCfg.recovery.enabled &&
          liveCfg.recovery.quotaRebound.enabled &&
          liveCfg.recovery.quotaRebound.managerWakeEnabled &&
          liveCfg.recovery.quotaRebound.expiringPump.enabled &&
          targetStillAuth &&
          !brakeTripped &&
          finalCandidates.length > 0 &&
          (await this.verifyManagerExecutionSafety({
            botAgent: liveBot!,
            config: liveCfg,
            providerMeta: effectiveMeta,
            knownProtectedProviders: effectiveKnownProtected,
            disabledProviders: effectiveDisabledProviders,
            cooldowns: liveCooldowns,
            nowMs: preSendNowMs,
          }));

        if (!stillSafe || !this.isUsable()) continue;
        const finalClaim = pumpClaimIdentity(finalCandidates, targetKey, claimed.claimedAtMs);
        if (finalClaim.deliveryKey !== claim.deliveryKey || finalClaim.summary !== claim.summary) {
          // The delivery key also reserves each unactivated pool across targets. Replace
          // both indexes atomically before send so a restart settles only the actual prompt.
          const ready = await this.runSerialized(async () => {
            const target = this.pumpTargets.get(targetKey);
            const record = this.pumpDeliveries.get(claim.deliveryKey);
            if (!this.isUsable() || record?.status !== "claimed" || target?.lastWakeMessageId !== claim.messageId) {
              return false;
            }
            const previous = claim;
            claim = finalClaim;
            this.pumpDeliveries.delete(previous.deliveryKey);
            this.pumpDeliveries.set(claim.deliveryKey, { ...record, messageId: claim.messageId });
            this.pumpTargets.set(targetKey, {
              ...target,
              lastWakeDeliveryKey: claim.deliveryKey,
              lastWakeMessageId: claim.messageId,
              lastCandidateSummary: claim.summary,
            });
            for (const key of previous.unactivatedKeys) {
              if (!claim.unactivatedKeys.includes(key)) this.inFlightUnactivatedKeys.delete(key);
            }
            return this.persistPumpState(true).then(() => true, () => false);
          });
          if (!ready || !this.isUsable()) continue;
        }
        const { deliveryKey, messageId } = claim;
        const prompt = formatExpiringPumpWakePrompt({
          candidates: finalCandidates,
          idleMinutes: idleUpdate.idleMinutes,
          idleBackoffMinutes: liveCfg.recovery.quotaRebound.expiringPump.idleBackoffMinutes,
        });

        const recipient = paseo.agents.ref(botAgent.id);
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
                status: "uncertain",
              });
              await this.persistPumpState(false);
            }
          });
        }
      } finally {
        await this.runSerialized(async () => {
          this.inFlightManagerTargets.delete(targetKey);
          for (const uKey of claim.unactivatedKeys) {
            this.inFlightUnactivatedKeys.delete(uKey);
          }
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
    }
  }
}
