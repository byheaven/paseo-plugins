import { createHash, randomBytes } from "node:crypto";
import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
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
  SURPLUS_EXPIRING_STOP_PCT,
  SURPLUS_NORMAL_STOP_PCT,
  capabilityKey,
  computeWindowUrgency,
  evaluateStrictSubscriptionAdmission,
  isFreshObservationTime,
  providerWindowCapabilitiesSchema,
  qualifiesForManagerUrgency,
  quotaReboundDeliveryRecordSchema,
  quotaReboundWindowRecordSchema,
  resetCycleBucket,
  stepWindowReboundState,
  updateCapabilitiesFromSample,
  windowStateKey,
  type ConfirmedQuotaReboundEvent,
  type ProviderObservationEvidence,
  type ProviderWindowCapabilities,
  type QuotaReboundDeliveryRecord,
  type QuotaReboundWindowRecord,
} from "../shared/quota-rebound";
import { matchesUsage } from "../shared/omp-quota";
import { hasConflictingUsageReports } from "../shared/usage-types";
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
  type QuotaReboundTargetConfig,
  type SmartRouterConfig,
} from "../shared/settings";
import { hasAntigravityNoCreditsLaunch } from "./account-identity";
import type { ClusterHealthCollector } from "./cluster-health";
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

const qualityBrakeFileSchema = z.object({
  consecutiveDiscards: z.number().int().min(0).optional(),
  paused: z.boolean().optional(),
  pausedUntilIso: z.string().nullable().optional(),
});

const REBOUND_STATE_WRITE_CHAINS = new Map<string, Promise<void>>();
const REBOUND_STATE_LATEST_OWNER = new Map<string, symbol>();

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
  paseoHome?: string;
  homeOverride?: string;
  now?: () => number;
  getConfig: () => SmartRouterConfig;
  isSettingsUsable?: () => boolean;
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
    "1. 仅使用纯订阅额度，严禁触碰付费 extra credits（任何自动补槽派发必须带 `smart-router.noCreditsBurn: true` / `smart-router.no-credits-burn=true`）。",
    `2. 严格遵守刹停红线（${stopRule}）与既有连续 2 次丢弃刹车机制。`,
    "3. 若当前无合格的目标锚定待办、已有足够在途工作或触发质量刹车，直接保持空闲，无需向用户发送播报。",
  ].join("\n");
}

export class QuotaReboundCoordinator {
  private readonly statePath: string;
  private readonly resolvedStatePath: string;
  private readonly instanceOwner = Symbol("quota-rebound-owner");
  private loaded = false;
  private loadPromise: Promise<void> | null = null;
  private windows = new Map<string, QuotaReboundWindowRecord>();
  private capabilities = new Map<string, ProviderWindowCapabilities>();
  private deliveries = new Map<string, QuotaReboundDeliveryRecord>();
  private lastManagerWakeByTarget = new Map<string, number>();
  private mutations: Promise<unknown> = Promise.resolve();
  private pendingDrain = new Map<string, PendingDrainItem>();
  private drainScheduled = false;
  private draining = false;
  private drainIdleResolvers: Array<() => void> = [];
  private lastPaseo: Paseo | null = null;
  private disposed = false;

  constructor(private readonly deps: QuotaReboundCoordinatorDeps) {
    this.statePath = deps.statePath ?? join(resolvePluginDataDir(), "quota-rebound-state.json");
    this.resolvedStatePath = resolve(this.statePath);
    REBOUND_STATE_LATEST_OWNER.set(this.resolvedStatePath, this.instanceOwner);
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
    this.resolveDrainWaiters();
  }

  private resolveDrainWaiters(): void {
    if (!this.drainScheduled && !this.draining && this.pendingDrain.size === 0) {
      for (const resolveFn of this.drainIdleResolvers.splice(0)) {
        resolveFn();
      }
    }
  }

  /** Resolves once all currently queued observations and async wake drains have settled. */
  async flushForTest(): Promise<void> {
    await this.mutations;
    if (!this.drainScheduled && !this.draining && this.pendingDrain.size === 0) return;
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
        }
      } catch {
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
    const entries = Array.from(this.deliveries.entries()).filter(
      ([, rec]) => nowMs - rec.claimedAtMs <= DELIVERY_RETENTION_MS,
    );
    entries.sort((a, b) => b[1].claimedAtMs - a[1].claimedAtMs);
    this.deliveries = new Map(entries.slice(0, MAX_DELIVERY_RECORDS));
  }

  private persistState(strict = false): Promise<void> {
    if (this.disposed) {
      return strict ? Promise.reject(new Error("disposed")) : Promise.resolve();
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
      if (changed) {
        await this.persistState(false);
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
    const thawed = await this.deps.cooldownStore
      .observeSamplesForThaw(samples, {
        nowMs,
        thawBelowPct: reboundPolicy.thawBelowPct,
        weeklyCutoffPct: config.policy.weeklyCutoffPct,
        sessionCutoffPct: config.policy.sessionCutoffPct,
        getCapabilities: (provider, acctKey) => this.getCapabilities(provider, acctKey),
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
          // Skip whole slot when opted into credits burn so rebound tracking stays purely subscription-only.
          if (config.providerControls[sample.provider]?.allowCreditsBurn === true) {
            continue;
          }
          if (config.providerControls[sample.provider]?.paused === true) {
            continue;
          }

          const capKey = capabilityKey(sample.provider, sample.accountKey);
          const prevCap = this.capabilities.get(capKey);
          // F6: Reject partial samples missing historically observed windows BEFORE mutating high-water
          // or pending-rebound state so partial+0 glitches can never trigger a false rebound.
          if (prevCap) {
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
          // For Antigravity pools, require both weekly and 5h siblings for any pool present in the sample.
          const hasIncompleteAgyPool = (["gemini", "3p"] as const).some((pool) => {
            const poolWins = sample.windows.filter((w) => w.modelPool === pool);
            if (poolWins.length === 0) return false;
            const hasW = poolWins.some((w) => w.windowKind === "weekly");
            const hasS = poolWins.some((w) => w.windowKind === "session");
            return !hasW || !hasS;
          });
          if (hasIncompleteAgyPool) {
            continue;
          }

          const nextCap = updateCapabilitiesFromSample(prevCap, sample, nowMs);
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

          for (const w of sample.windows) {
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
              nowMs,
              reboundPolicy,
              cutoffPct,
            });
            if (stepped.changed) {
              this.windows.set(key, stepped.next);
              dirty = true;
            }
            if (stepped.confirmed) {
              confirmedEvents.push({ event: stepped.confirmed, sample });
            }
          }

          // Cross-window re-evaluation (H6): when a short 5h window recovers below the Manager
          // headroom threshold, re-check any long-horizon rebound on the same pool that was
          // previously deferred while 5h was exhausted.
          const sessionLimit = Math.min(
            MANAGER_SHORT_WINDOW_MAX_USED_PCT,
            config.policy.sessionCutoffPct,
          );
          for (const w of sample.windows) {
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
      while (!this.disposed && this.pendingDrain.size > 0) {
        const batch = Array.from(this.pendingDrain.values());
        this.pendingDrain.clear();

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
      }
    } finally {
      this.draining = false;
      if (!this.disposed && this.pendingDrain.size > 0 && this.lastPaseo) {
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

  private async collectActiveNonHelperAgentIds(paseo: Paseo): Promise<Set<string> | null> {
    let cursor: string | undefined;
    const activeIds = new Set<string>();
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
        // Exclude only internal / memory-extractor helpers; count active background work agents too (M5).
        if (agent.internal === true || identifyBot(agent)?.role === "helper") continue;
        if (
          agent.status === "running" ||
          agent.status === "initializing" ||
          Boolean(agent.activeTurn)
        ) {
          activeIds.add(agent.id);
        }
      }
      if (!page.pageInfo?.hasMore) {
        sawAll = true;
        break;
      }
      if (!page.pageInfo.nextCursor) return null;
      cursor = page.pageInfo.nextCursor;
    }
    return sawAll ? activeIds : null;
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
    if (
      botAgent.activeTurn ||
      botAgent.status === "running" ||
      botAgent.status === "initializing"
    ) {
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
    const [hostProviders, providerMeta, knownProtected, cooldowns] = await Promise.all([
      this.deps.usageCache.getHostProviders(paseo).catch(() => this.deps.usageCache.peekHostProviders()),
      this.deps.usageCache.getProviderMeta().catch(() => this.deps.usageCache.peekProviderMeta()),
      this.deps.usageCache.getKnownProtectedProviders().catch(() => this.deps.usageCache.peekKnownProtectedProviders()),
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
          config,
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

      // Crash-safe persist-before-send claim (H10): abort before send if disk claim fails!
      let prevLastWakeBeforeClaim: number | undefined;
      const claimed = await this.runSerialized(async () => {
        await this.ensureLoaded();
        const checkNow = this.nowMs();
        if (this.deliveries.has(deliveryKey)) return false;
        const lastWakeMs = this.lastManagerWakeByTarget.get(targetKey) ?? 0;
        const latestReboundPolicy = this.getConfig().recovery.quotaRebound;
        if (checkNow - lastWakeMs < latestReboundPolicy.managerCooldownMinutes * 60_000) {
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
          cooldowns: liveCooldowns,
          capabilities: this.getCapabilities(event.provider, event.accountKey),
          nowMs: preSendNowMs,
          requireShortWindowHeadroomForManager: true,
        }).admitted;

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
    }
  }
}
