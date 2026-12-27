import { createHash } from "node:crypto";
import { isCompactionUserMessage } from "../shared/compaction";
import { watch, type FSWatcher } from "node:fs";
import { mkdir, readdir, readFile, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { JsonValue } from "@getpaseo/protocol/agent-types";
import { isHiddenHelperAgent, residentBot } from "../shared/bot-identity";
import { evaluateUsageReadiness, readAgentAutoResumeState } from "../shared/auto-resume";
import {
  buildErrorRetryMessageId,
  buildInterruptedTaskContinuationPrompt,
  ERROR_RETRY_LOW_DISK_BYTES,
  ERROR_RETRY_METADATA_KEY,
  hasPendingUserInput,
  LEGACY_ERROR_RETRY_METADATA_KEY,
  readAgentErrorRetryState,
  type ErrorRetrySummary,
} from "../shared/error-retry";
import { appliesToModel, matchesUsage } from "../shared/omp-quota";
import {
  AUTO_RESUME_MESSAGE_PREFIX,
  BOT_SWITCH_MESSAGE_PREFIX,
  ERROR_ACK_AT_METADATA_KEY,
  ERROR_RETRY_MESSAGE_PREFIX,
  hasNoCreditsBurnOptOut,
  INTERRUPTED_TASK_RECOVERY_METADATA_KEY,
  LAST_ERROR_METADATA_KEY,
  LEGACY_AUTO_RESUME_MESSAGE_PREFIX,
  LEGACY_BOT_SWITCH_MESSAGE_PREFIX,
  LEGACY_ERROR_RETRY_MESSAGE_PREFIX,
  LEGACY_PI_FALLBACK_MESSAGE_PREFIX,
  parseLastErrorMetadata,
  parseRouteProvenance,
  PI_FALLBACK_MESSAGE_PREFIX,
  readInterruptedTaskRecoveryChain,
  ROUTE_FAILOVER_MESSAGE_PREFIX,
  SMART_ROUTER_ROUTE_METADATA_KEY,
  type InterruptedTaskRecoveryChain,
} from "../shared/route-metadata";
import { isFamilyDisabled, resolveKnownFamilyOrFailClosed } from "../shared/provider-family";
import { isCreditsBurnReportFresh, isReportObservedAtStale } from "../shared/routing-engine";
import { canBurnCreditsForSession, type SmartRouterConfig } from "../shared/settings";
import {
  getCodexCreditsRemaining,
  hasConflictingUsageReports,
  hasPaidSubscriptionCredits,
  isProtectedPaidCreditsReport,
} from "../shared/usage-types";
import type { CooldownStore } from "./cooldown-store";
import { checkFreeDiskBytes } from "./error-retry";
import type { FailureReporter } from "./failure-reporter";
import { resolvePluginDataDir } from "./paths";
import { reportBlockedStop } from "./blocked-stop";
import { createAgentRecoveryLock, inspectStopTurnSafety, type AgentRecoveryLock, type StopTurnBlock } from "./recovery-switches";
import {
  agentModel,
  isEnded,
  isSameWorkspaceChild,
  refreshForRecovery,
  timeMs,
  type ResumeAgent,
} from "./resume-lifecycle";
import { summarizeShellCommand } from "../shared/shell-command.mjs";
import { verifyStrictSlotAdmission } from "./route-hook";
import type { SmartRouterUsageCache } from "./usage-cache";

type Paseo = PluginHandlerContext["paseo"];

const RECOVERY_MESSAGE_PREFIXES = [
  AUTO_RESUME_MESSAGE_PREFIX,
  LEGACY_AUTO_RESUME_MESSAGE_PREFIX,
  ROUTE_FAILOVER_MESSAGE_PREFIX,
  BOT_SWITCH_MESSAGE_PREFIX,
  LEGACY_BOT_SWITCH_MESSAGE_PREFIX,
  ERROR_RETRY_MESSAGE_PREFIX,
  LEGACY_ERROR_RETRY_MESSAGE_PREFIX,
  PI_FALLBACK_MESSAGE_PREFIX,
  LEGACY_PI_FALLBACK_MESSAGE_PREFIX,
] as const;

function isRecoverySyntheticMessageId(value: string | null | undefined): boolean {
  return typeof value === "string" && RECOVERY_MESSAGE_PREFIXES.some((prefix) => value.startsWith(prefix));
}

export const INTERRUPTED_TASKS_DIRNAME = "interrupted-tasks";
const DEFAULT_SETTLE_DELAY_MS = 2_000;
const DEFAULT_MAX_BREADCRUMB_AGE_MS = 24 * 60 * 60_000;
const STALE_PROCESSING_MS = 5 * 60_000;
const WATCH_DEBOUNCE_MS = 250;
const WATCHER_RECOVER_DELAY_MS = 5_000;
const RETAIN_BACKOFF_MS = [2_000, 10_000, 30_000] as const;
const MAX_AUTO_WAKE_PER_TURN = 1;
const MAX_HISTORY_ERROR_LEN = 240;

const interruptedCommandSchema = z.object({
  toolCallId: z.string().min(1).max(160),
  label: z.string().min(1).max(120),
  highRisk: z.boolean(),
  missingCommand: z.boolean().optional(),
  startedAt: z.number().optional(),
});

const interruptedBreadcrumbSchema = z.object({
  version: z.literal(1),
  eventId: z.string().min(1).max(96),
  agentId: z.string().min(1).max(128),
  sessionId: z.string().max(128).nullable().optional(),
  occurredAt: z.string().min(1).max(64),
  reason: z.enum(["session_close", "signal", "process_exit", "stdin_eof"]),
  signal: z.string().max(32).optional(),
  exitCode: z.number().int().optional(),
  anyHighRisk: z.boolean().optional(),
  anyMissingCommand: z.boolean().optional(),
  truncatedCount: z.number().int().min(0).optional(),
  commands: z.array(interruptedCommandSchema).min(1).max(16),
});

type InterruptedBreadcrumb = z.output<typeof interruptedBreadcrumbSchema>;

export interface InterruptedTasksCoordinatorDeps {
  readonly dir?: string;
  readonly settleDelayMs?: number;
  readonly maxAgeMs?: number;
  readonly nowMs?: () => number;
  readonly recoveryLock?: AgentRecoveryLock;
  readonly getConfig?: () => SmartRouterConfig;
  readonly checkAntigravityNoCredits?: (providerId: string) => Promise<boolean>;
  readonly isSettingsUsable?: () => boolean;
  readonly usageCache?: SmartRouterUsageCache;
  readonly cooldownStore?: CooldownStore;
  readonly diskFreeBytes?: (targetPath?: string | null) => Promise<number | null>;
}

interface TimelineEntryLike {
  readonly turnId?: string | null;
  readonly timestamp?: string | null;
  readonly item?: {
    readonly type?: string;
    readonly text?: string;
    readonly messageId?: string | null;
    readonly clientMessageId?: string | null;
    readonly callId?: string;
    readonly name?: string;
    readonly status?: string;
    readonly detail?: Record<string, unknown> | null;
    readonly metadata?: Record<string, unknown> | null;
  } | null;
}

function clampSingleLine(text: string, maxLen: number): string {
  const normalized = text.replace(/[\r\n\t]+/g, " ").replace(/\s{2,}/g, " ").trim();
  return (normalized || "执行异常中断").slice(0, maxLen);
}

function boundedId(id: string): string {
  return id.length <= 128 ? id : "sha256:" + createHash("sha256").update(id).digest("hex");
}

function interruptMessageId(eventId: string, attempt: number): string {
  const id = buildErrorRetryMessageId("interrupt-" + eventId, attempt);
  return id.length <= 128 ? id : buildErrorRetryMessageId("interrupt-" + boundedId(id), attempt);
}

// Pre-upgrade records may have valid reservations with unbounded wire IDs.
function recoveryChain(metadata: ResumeAgent["metadata"]) {
  const raw = metadata?.[INTERRUPTED_TASK_RECOVERY_METADATA_KEY];
  if (raw && typeof raw === "object" && "chainAnchor" in raw && typeof raw.chainAnchor === "string") {
    const record = { ...raw, chainAnchor: boundedId(raw.chainAnchor) };
    if ("messageId" in record && typeof record.messageId === "string" && record.messageId.length > 128) {
      record.messageId = boundedId(record.messageId);
    }
    return readInterruptedTaskRecoveryChain({ [INTERRUPTED_TASK_RECOVERY_METADATA_KEY]: record });
  }
  return null;
}

function inspectTimelineUserMessages(entries: readonly TimelineEntryLike[]): {
  readonly latestUserIsSynthetic: boolean;
  readonly latestUserMessageId: string | null;
  readonly latestUserAtMs: number;
  readonly latestRealUserAnchor: string | null;
  readonly latestRealUserAtMs: number;
} {
  let latestUserIsSynthetic = false;
  let latestUserMessageId: string | null = null;
  let latestUserAtMs = 0;
  let sawAnyUser = false;
  let latestRealUserAnchor: string | null = null;
  let latestRealUserAtMs = 0;

  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const row = entries[i];
    if (row?.item?.type !== "user_message") continue;
    const msgId = row.item.clientMessageId || row.item.messageId || null;
    const atMs = timeMs(row.timestamp);
    const synthetic = isRecoverySyntheticMessageId(msgId) || isCompactionUserMessage(row.item);
    if (!sawAnyUser) {
      sawAnyUser = true;
      latestUserIsSynthetic = synthetic;
      latestUserMessageId = msgId;
      latestUserAtMs = atMs;
    }
    if (!synthetic) {
      latestRealUserAnchor = boundedId(msgId || row.timestamp || row.turnId || `idx:${i}`);
      latestRealUserAtMs = atMs;
      break;
    }
  }

  return {
    latestUserIsSynthetic,
    latestUserMessageId,
    latestUserAtMs,
    latestRealUserAnchor,
    latestRealUserAtMs,
  };
}

function resolveChainState(
  priorChain: InterruptedTaskRecoveryChain | null,
  timelineUsers: ReturnType<typeof inspectTimelineUserMessages>,
  fallbackLastUserAt: string | null | undefined,
): { readonly chainAnchor: string; readonly sameChain: boolean; readonly priorAttempts: number } {
  if (!priorChain) {
    return {
      chainAnchor: timelineUsers.latestRealUserAnchor ?? boundedId(fallbackLastUserAt || "session-start"),
      sameChain: false,
      priorAttempts: 0,
    };
  }

  // Only reset the recovery chain when a genuinely NEW real (non-synthetic) user turn is observed (H1).
  if (timelineUsers.latestRealUserAnchor) {
    const priorTriggeredMs = timeMs(priorChain.lastTriggeredAt);
    const newerRealTurn =
      timelineUsers.latestRealUserAnchor !== priorChain.chainAnchor &&
      (timelineUsers.latestRealUserAtMs === 0 || timelineUsers.latestRealUserAtMs > priorTriggeredMs);
    if (newerRealTurn) {
      return {
        chainAnchor: timelineUsers.latestRealUserAnchor,
        sameChain: false,
        priorAttempts: 0,
      };
    }
    return {
      chainAnchor: priorChain.chainAnchor,
      sameChain: true,
      priorAttempts: priorChain.attempts,
    };
  }

  // Tail page contained only synthetic recovery turns: preserve the existing chain
  // so Paseo updating `lastUserMessageAt` on synthetic prompts can never reset the attempt budget (H1).
  return {
    chainAnchor: priorChain.chainAnchor,
    sameChain: true,
    priorAttempts: priorChain.attempts,
  };
}

function reasonDescription(reason: InterruptedBreadcrumb["reason"]): string {
  switch (reason) {
    case "session_close":
      return "运行态闲置回收或关闭";
    case "signal":
      return "进程收到终止信号";
    case "stdin_eof":
      return "宿主连接断开";
    default:
      return "后台进程异常退出";
  }
}

export class InterruptedTasksCoordinator {
  private readonly dir: string;
  private readonly settleDelayMs: number;
  private readonly maxAgeMs: number;
  private readonly nowMs: () => number;
  private readonly lock: AgentRecoveryLock;
  private readonly diskFreeBytes: (targetPath?: string | null) => Promise<number | null>;
  private watcher: FSWatcher | null = null;
  private watcherRecoverTimer: ReturnType<typeof setTimeout> | null = null;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private retainTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly retainBackoff = new Map<string, { attempts: number; dueMs: number }>();
  private scanning: Promise<void> | null = null;
  private rescanRequested = false;
  private disposed = false;

  constructor(
    private readonly reporter: FailureReporter,
    private readonly deps: InterruptedTasksCoordinatorDeps = {},
  ) {
    this.dir = deps.dir ?? join(resolvePluginDataDir(), INTERRUPTED_TASKS_DIRNAME);
    this.settleDelayMs = deps.settleDelayMs ?? DEFAULT_SETTLE_DELAY_MS;
    this.maxAgeMs = deps.maxAgeMs ?? DEFAULT_MAX_BREADCRUMB_AGE_MS;
    this.nowMs = deps.nowMs ?? (() => Date.now());
    this.lock = deps.recoveryLock ?? createAgentRecoveryLock();
    this.diskFreeBytes = deps.diskFreeBytes ?? checkFreeDiskBytes;
  }

  async start(paseo: Paseo): Promise<void> {
    if (this.disposed) return;
    await mkdir(this.dir, { recursive: true, mode: 0o700 }).catch(() => {});
    this.attachWatcher(paseo);
    await this.scan(paseo);
  }

  private attachWatcher(paseo: Paseo): void {
    if (this.watcher || this.disposed) return;
    try {
      this.watcher = watch(this.dir, () => {
        this.scheduleScan(paseo);
      });
      this.watcher.on("error", () => {
        this.stopWatcher();
        if (!this.disposed && !this.watcherRecoverTimer) {
          this.watcherRecoverTimer = setTimeout(() => {
            this.watcherRecoverTimer = null;
            if (this.disposed) return;
            void mkdir(this.dir, { recursive: true, mode: 0o700 })
              .catch(() => {})
              .then(() => {
                this.attachWatcher(paseo);
                this.scheduleScan(paseo);
              });
          }, WATCHER_RECOVER_DELAY_MS);
          (this.watcherRecoverTimer as { unref?: () => void }).unref?.();
        }
      });
    } catch {
      this.watcher = null;
    }
  }

  scheduleScan(paseo: Paseo): void {
    if (this.disposed) return;
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      void this.scan(paseo).catch(() => {});
    }, WATCH_DEBOUNCE_MS);
    (this.debounceTimer as { unref?: () => void }).unref?.();
  }

  private scheduleRetainedRetry(paseo: Paseo, delayMs: number): void {
    if (this.disposed) return;
    if (this.retainTimer) return;
    this.retainTimer = setTimeout(() => {
      this.retainTimer = null;
      void this.scan(paseo).catch(() => {});
    }, Math.max(50, delayMs));
    (this.retainTimer as { unref?: () => void }).unref?.();
  }

  async scan(paseo: Paseo): Promise<void> {
    if (this.disposed) return;
    if (this.scanning) {
      this.rescanRequested = true;
      return this.scanning;
    }
    const run = (async () => {
      do {
        this.rescanRequested = false;
        await this.scanOnce(paseo);
      } while (this.rescanRequested && !this.disposed);
    })().finally(() => {
      if (this.scanning === run) this.scanning = null;
    });
    this.scanning = run;
    return run;
  }

  dispose(): void {
    this.disposed = true;
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    if (this.retainTimer) {
      clearTimeout(this.retainTimer);
      this.retainTimer = null;
    }
    if (this.watcherRecoverTimer) {
      clearTimeout(this.watcherRecoverTimer);
      this.watcherRecoverTimer = null;
    }
    this.retainBackoff.clear();
    this.stopWatcher();
  }

  private stopWatcher(): void {
    if (!this.watcher) return;
    try {
      this.watcher.close();
    } catch {
      // ignore close errors
    }
    this.watcher = null;
  }

  private async scanOnce(paseo: Paseo): Promise<void> {
    let entries: string[];
    try {
      entries = await readdir(this.dir);
    } catch {
      return;
    }

    const now = this.nowMs();
    for (const name of entries) {
      if (!name.endsWith(".processing")) continue;
      const procPath = join(this.dir, name);
      const st = await stat(procPath).catch(() => null);
      if (!st) continue;
      if (now - st.mtimeMs >= STALE_PROCESSING_MS) {
        const restored = procPath.slice(0, -".processing".length);
        await rename(procPath, restored).catch(() => {});
      }
    }

    try {
      entries = (await readdir(this.dir)).filter((name) => name.endsWith(".json")).sort();
    } catch {
      return;
    }

    const present = new Set(entries);
    for (const key of this.retainBackoff.keys()) {
      if (!present.has(key)) this.retainBackoff.delete(key);
    }

    let earliestDueMs = Number.POSITIVE_INFINITY;
    for (const name of entries) {
      if (this.disposed) break;
      const pending = this.retainBackoff.get(name);
      if (pending && pending.dueMs > this.nowMs()) {
        earliestDueMs = Math.min(earliestDueMs, pending.dueMs);
        continue;
      }
      await this.processFile(name, paseo);
      const updated = this.retainBackoff.get(name);
      if (updated && updated.dueMs > this.nowMs()) {
        earliestDueMs = Math.min(earliestDueMs, updated.dueMs);
      }
    }

    if (Number.isFinite(earliestDueMs) && !this.disposed) {
      this.scheduleRetainedRetry(paseo, Math.max(50, earliestDueMs - this.nowMs()));
    }
  }

  private async processFile(filename: string, paseo: Paseo): Promise<void> {
    const srcPath = join(this.dir, filename);
    const claimedPath = `${srcPath}.processing`;
    try {
      await rename(srcPath, claimedPath);
    } catch {
      return;
    }

    let parsed: InterruptedBreadcrumb;
    try {
      const raw = JSON.parse(await readFile(claimedPath, "utf8"));
      const checked = interruptedBreadcrumbSchema.safeParse(raw);
      if (!checked.success) {
        this.retainBackoff.delete(filename);
        await rm(claimedPath, { force: true }).catch(() => {});
        return;
      }
      parsed = checked.data;
    } catch {
      this.retainBackoff.delete(filename);
      await rm(claimedPath, { force: true }).catch(() => {});
      return;
    }

    const occurredAtMs = Date.parse(parsed.occurredAt) || 0;
    const ageMs = occurredAtMs > 0 ? this.nowMs() - occurredAtMs : 0;
    if (!occurredAtMs || ageMs > this.maxAgeMs) {
      this.retainBackoff.delete(filename);
      await rm(claimedPath, { force: true }).catch(() => {});
      return;
    }

    const remainingSettle = this.settleDelayMs - Math.max(0, ageMs);
    if (remainingSettle > 0 && !this.disposed) {
      await delay(remainingSettle);
    }
    if (this.disposed) {
      await rename(claimedPath, srcPath).catch(() => {});
      return;
    }

    const outcome = await this.lock.run(parsed.agentId, () =>
      this.handleClaimedEvent(parsed, occurredAtMs, paseo),
    );

    if (outcome === "retain") {
      const prev = this.retainBackoff.get(filename);
      const attempts = (prev?.attempts ?? 0) + 1;
      const delayMs = RETAIN_BACKOFF_MS[Math.min(attempts - 1, RETAIN_BACKOFF_MS.length - 1)]!;
      this.retainBackoff.set(filename, { attempts, dueMs: this.nowMs() + delayMs });
      await rename(claimedPath, srcPath).catch(() => {});
    } else {
      this.retainBackoff.delete(filename);
      await rm(claimedPath, { force: true }).catch(() => {});
    }
  }

  private async canAutoWakeByPolicy(
    paseo: Paseo,
    snapshot: ResumeAgent,
    nowMs: number,
  ): Promise<{ allowed: true; usingCreditsBurn?: boolean } | { allowed: false; reason: string }> {
    const config = this.deps.getConfig?.();
    const usable = this.deps.isSettingsUsable ? this.deps.isSettingsUsable() : Boolean(config);
    if (!usable || !config || !config.recovery.enabled || !config.recovery.errorRetryEnabled) {
      return { allowed: false, reason: "自动重试未启用" };
    }
    if (config.providerControls[snapshot.provider]?.paused) {
      return { allowed: false, reason: "当前引擎已暂停" };
    }
    if (this.deps.cooldownStore) {
      const activeCooldowns = await this.deps.cooldownStore.listActive(nowMs).catch(() => []);
      if (activeCooldowns.some((c) => appliesToModel(c, snapshot.provider, agentModel(snapshot)))) {
        return { allowed: false, reason: "当前引擎处于冷却期" };
      }
    }

    const providerId = snapshot.provider;
    const noCreditsBurn = hasNoCreditsBurnOptOut(snapshot.metadata, snapshot.labels);
    if (noCreditsBurn && !this.deps.usageCache) {
      return { allowed: false, reason: "缺少实时额度核验，受限于禁止消耗额外额度策略" };
    }
    if (this.deps.usageCache) {
      const cache = this.deps.usageCache;
      const interruptedCreditsProviders = Object.entries(config.providerControls)
        .filter(([, ctrl]) => ctrl?.allowCreditsBurn === true || ctrl?.creditsKind === "expiring_free")
        .map(([id]) => id);
      const providerMeta = await cache
        .refreshDefaultHomeApiKeys({ creditsProviders: interruptedCreditsProviders })
        .then(() => cache.getProviderMeta())
        .catch(() => null);
      const metaUnavailable = cache.peekProviderMetaUnavailable();
      if (!providerMeta || metaUnavailable) {
        return { allowed: false, reason: "无法核实引擎的计费与登录状态" };
      }
      const disabledFamilies = config.cluster.disabledFamilies;
      const family = resolveKnownFamilyOrFailClosed(providerId, providerMeta, metaUnavailable);
      if (disabledFamilies.length > 0 && (family === null || isFamilyDisabled(family, disabledFamilies))) {
        return { allowed: false, reason: "当前主机已禁用该模型家族" };
      }
      const targetMeta = providerMeta.find((m) => m.id === providerId);
      if (targetMeta?.enabled === false || targetMeta?.authStatus === "unauthenticated") {
        return { allowed: false, reason: "当前引擎未登录" };
      }
      const isRealMetered =
        targetMeta?.hasApiKeyEnv === true || targetMeta?.billingMode === "metered";
      if (isRealMetered) {
        if (noCreditsBurn || config.policy.exhaustionBehavior !== "allow_fallback_tier") {
          return { allowed: false, reason: "受限于按量付费策略" };
        }
        const provenance = parseRouteProvenance(snapshot.metadata?.[SMART_ROUTER_ROUTE_METADATA_KEY]);
        if (provenance && provenance.tier !== "fallback") {
          return { allowed: false, reason: "受限于订阅优先策略" };
        }
      }
      if (noCreditsBurn) {
        const strict = await verifyStrictSlotAdmission(
          snapshot, { provider: providerId, model: agentModel(snapshot) },
          { ...this.deps, now: this.deps.nowMs }, { refresh: paseo },
        );
        if (!strict.admitted) return { allowed: false, reason: "受限于禁止消耗额外额度策略" };
      } else if (family === "codex" && !isRealMetered) {
        const snap = this.deps.usageCache.peekUsageSnapshot();
        const matching = snap.reports.filter((r) => matchesUsage(r, providerId, agentModel(snapshot)));
        if (hasConflictingUsageReports(matching)) {
          return { allowed: false, reason: "额度读数冲突" };
        }
        const [knownProtected, knownCredits] = await Promise.all([
          this.deps.usageCache.getKnownProtectedProviders().catch(() => new Set<string>()),
          this.deps.usageCache.getKnownCreditsProviders().catch(() => new Set<string>()),
        ]);
        if (
          config.policy.excludeFreePlans !== false &&
          (knownProtected.has(providerId) || matching.some((r) => isProtectedPaidCreditsReport(r)))
        ) {
          return { allowed: false, reason: "受限于受保护付费额度策略" };
        }
        const acctKey = this.deps.usageCache.getStableAccountKey(providerId, agentModel(snapshot));
        const allowBurn = canBurnCreditsForSession(config.providerControls[providerId], false, {
          nowMs,
          accountKey: acctKey,
          providerId,
          revokedProviders: this.deps.usageCache.peekRevokedCreditsBurnProviders(),
        });
        if (
          knownCredits.has(providerId) ||
          matching.some(
            (r) =>
              hasPaidSubscriptionCredits(r) ||
              r.balances.some((b) => b.id.toLowerCase().includes("credit")),
          ) ||
          allowBurn ||
          config.providerControls[providerId]?.allowCreditsBurn === true
        ) {
          const observedStale =
            allowBurn && matching.some((r) => isReportObservedAtStale(r, nowMs, 60_000));
          const readiness = evaluateUsageReadiness({
            provider: providerId,
            model: agentModel(snapshot),
            reports: snap.reports,
            nowMs,
            providerMeta,
            weeklyCutoffPct: config.policy.weeklyCutoffPct,
            sessionCutoffPct: config.policy.sessionCutoffPct,
            excludeFreePlans: config.policy.excludeFreePlans,
            allowCreditsBurn: allowBurn && !observedStale,
            revokedCreditsProviders: this.deps.usageCache.peekRevokedCreditsBurnProviders(),
            knownProtectedProviders: knownProtected,
            knownCreditsProviders: knownCredits,
            snapshotFetchedAtMs: snap.fetchedAtMs > 0 ? snap.fetchedAtMs : null,
            creditsBurnFreshTtlMs: 60_000,
          });
          if (readiness.status !== "ready" || !matching[0]) {
            return { allowed: false, reason: "当前订阅额度不可用" };
          }
          if (readiness.usingCreditsBurn) {
            const credits = getCodexCreditsRemaining(matching[0]);
            const fresh = isCreditsBurnReportFresh({
              report: matching[0],
              nowMs,
              snapshotFetchedAtMs: snap.fetchedAtMs > 0 ? snap.fetchedAtMs : null,
              freshTtlMs: 60_000,
            });
            if (!fresh || credits === null || credits <= 0) {
              return { allowed: false, reason: "免费赠送额度状态未就绪" };
            }
            return { allowed: true, usingCreditsBurn: true };
          }
        }
      }
    }

    return { allowed: true };
  }

  private hasActiveCompetingRecovery(snapshot: ResumeAgent): boolean {
    const config = this.deps.getConfig?.();
    const usable = this.deps.isSettingsUsable ? this.deps.isSettingsUsable() : Boolean(config);
    if (!usable || !config?.recovery.enabled) return false;
    const autoResumeJob = readAgentAutoResumeState(snapshot.metadata);
    if (autoResumeJob) return true;
    const errorRetryJob = readAgentErrorRetryState(snapshot.metadata);
    if (errorRetryJob && config.recovery.errorRetryEnabled) return true;
    return false;
  }

  private async handleClaimedEvent(
    event: InterruptedBreadcrumb,
    occurredAtMs: number,
    paseo: Paseo,
  ): Promise<"done" | "retain"> {
    const handle = paseo.agents.ref(event.agentId);
    const snapshot = await refreshForRecovery(handle);
    if (snapshot === undefined) return "retain";
    if (!snapshot || Boolean(snapshot.archivedAt) || isEnded(snapshot)) return "done";
    const helper = isHiddenHelperAgent(snapshot) || await isSameWorkspaceChild(paseo, snapshot);
    const isBot = residentBot(snapshot) !== null;
    const background = snapshot.background === true || (!isBot && snapshot.workspaceId &&
      (await paseo.workspaces.ref(snapshot.workspaceId).refresh().catch(() => null))?.background === true);

    if (snapshot.status === "running" || snapshot.status === "initializing" || snapshot.activeTurn) {
      return "done";
    }
    if (timeMs(snapshot.metadata?.[ERROR_ACK_AT_METADATA_KEY]) >= occurredAtMs) return "done";
    const storedLastError = parseLastErrorMetadata(snapshot.metadata?.[LAST_ERROR_METADATA_KEY]);
    if (storedLastError && timeMs(storedLastError.occurredAt) >= occurredAtMs) return "done";

    const readTail = () => handle.timeline
      .refetch({ direction: "tail", limit: 2, wholeTurns: true })
      .catch(() => null);
    const page = await readTail();
    const entries = (Array.isArray(page?.entries) ? page.entries : []) as TimelineEntryLike[];
    const timelineUsers = inspectTimelineUserMessages(entries);
    const latestTurnId = entries.findLast((row) => row.turnId)?.turnId ?? null;

    const takenOver = (agent: ResumeAgent, users: ReturnType<typeof inspectTimelineUserMessages>) => {
      const lastUserMs = timeMs(agent.lastUserMessageAt);
      return users.latestRealUserAtMs > occurredAtMs ||
        (lastUserMs > occurredAtMs && !users.latestUserIsSynthetic);
    };
    if (page && takenOver(snapshot, timelineUsers)) return "done";

    const priorChain = recoveryChain(snapshot.metadata);
    const { chainAnchor, sameChain, priorAttempts } = resolveChainState(
      priorChain,
      timelineUsers,
      snapshot.lastUserMessageAt,
    );

    // Older wrappers may have stored labels outside the current vocabulary.
    const commands = event.commands.map(command => {
      const summary = summarizeShellCommand(command.label);
      return { ...command, label: summary.label, highRisk: command.highRisk || summary.highRisk };
    });
    const labels = commands.map(command => command.label);
    const commandSummary = labels.slice(0, 3).join("、") || "后台命令";
    const reasonText = reasonDescription(event.reason);
    const baseMessage = clampSingleLine(`后台命令（${commandSummary}）因${reasonText}被中止`, 300);
    const nowMs = this.nowMs();
    const nowIso = new Date(nowMs).toISOString();

    const clearRetry = async () => {
      if (snapshot.metadata?.[ERROR_RETRY_METADATA_KEY] || snapshot.metadata?.[LEGACY_ERROR_RETRY_METADATA_KEY]) {
        await handle
          .setMetadata({
            [ERROR_RETRY_METADATA_KEY]: null,
            [LEGACY_ERROR_RETRY_METADATA_KEY]: null,
          })
          .catch(() => {});
      }
    };
    const blocked = async (block: StopTurnBlock): Promise<"done" | "retain"> => {
      await clearRetry();
      const persisted = await reportBlockedStop({
        reporter: this.reporter, paseo, snapshot, block, turnId: latestTurnId,
        stoppedAt: event.occurredAt, eventId: event.eventId, error: baseMessage,
        attempts: priorAttempts, maxAttempts: MAX_AUTO_WAKE_PER_TURN, nowMs: () => this.nowMs(),
        notifyDirectly: true, rules: this.deps.getConfig?.().botHandoff.botRules,
        enabled: () => !helper && !background && !this.disposed && this.deps.isSettingsUsable?.() !== false,
      });
      return persisted === false ? "retain" : "done";
    };

    const escalate = async (
      message: string,
      summary: ErrorRetrySummary,
      markChain?: InterruptedTaskRecoveryChain,
    ): Promise<"done" | "retain"> => {
      await clearRetry();
      const clampedSummary: ErrorRetrySummary = {
        ...summary,
        ...(summary.blockedTool ? { blockedTool: clampSingleLine(summary.blockedTool, 120) } : {}),
        history: summary.history.map((h) => ({
          ...h,
          error: clampSingleLine(h.error, MAX_HISTORY_ERROR_LEN),
        })),
      };
      const persisted = await this.reporter.reportFailure(
        {
          id: snapshot.id,
          workspaceId: snapshot.workspaceId,
          title: snapshot.title,
          cwd: snapshot.cwd,
          archivedAt: snapshot.archivedAt,
          labels: snapshot.labels,
          metadata: (snapshot.metadata as Record<string, unknown> | null | undefined) ?? null,
        },
        latestTurnId,
        clampSingleLine(message, 400),
        paseo,
        {
          failureKind: "error",
          retrySummary: clampedSummary,
          eventId: event.eventId,
          notifyDirectly: true,
        },
      );
      if (persisted === false) {
        if (markChain) {
          await handle
            .setMetadata({
              [INTERRUPTED_TASK_RECOVERY_METADATA_KEY]: {
                ...markChain,
                status: "escalate_pending",
                pendingErrorMessage: clampSingleLine(message, 360),
              } as unknown as JsonValue,
            })
            .catch(() => {});
        }
        return "retain";
      }
      if (markChain) {
        await handle
          .setMetadata({
            [INTERRUPTED_TASK_RECOVERY_METADATA_KEY]: {
              ...markChain,
              status: "escalated",
            } as unknown as JsonValue,
          })
          .catch(() => {});
      }
      return "done";
    };

    // H6: Handle idempotent replay of the exact same breadcrumb event across crashes/metadata errors.
    if (priorChain && priorChain.lastEventId === event.eventId) {
      if (priorChain.status === "sent" || priorChain.status === "escalated") {
        return "done";
      }
      if (priorChain.status === "reserved" && priorChain.messageId) {
        const alreadySentInTimeline = entries.some(
          (row) =>
            row.item?.type === "user_message" &&
            [row.item.clientMessageId, row.item.messageId].some(id => id && boundedId(id) === priorChain.messageId),
        );
        if (alreadySentInTimeline) {
          await handle
            .setMetadata({
              [INTERRUPTED_TASK_RECOVERY_METADATA_KEY]: {
                ...priorChain,
                status: "sent",
              } as unknown as JsonValue,
            })
            .catch(() => {});
          return "done";
        }
      }
      // `escalate_pending` or ambiguous `reserved` (never double-send): finish inbox escalation cleanly.
      const pendingMsg = priorChain.pendingErrorMessage || `${baseMessage}（自动恢复状态未确认，请手动检查）`;
      return escalate(
        pendingMsg,
        {
          disposition: "exhausted",
          category: "process_exit",
          attempts: priorChain.attempts,
          maxAttempts: MAX_AUTO_WAKE_PER_TURN,
          history: [{ attempt: priorChain.attempts, at: nowIso, error: pendingMsg }],
        },
        priorChain,
      );
    }

    const inspect = (initialPage: typeof page) => inspectStopTurnSafety({
      handle, initialPage, stopTurnId: null,
    });
    const risky = commands.find(c => c.highRisk && !c.missingCommand);
    if (risky) return blocked({ blocked: true, cause: "tool", toolLabel: risky.label });
    const timelineRisk = await inspect(page);
    if (timelineRisk.blocked && timelineRisk.cause === "tool") return blocked(timelineRisk);
    if (event.anyMissingCommand || commands.some(c => c.missingCommand)) {
      return blocked({ blocked: true, cause: "unverifiable", reason: "后台命令内容未记录" });
    }
    if (event.anyHighRisk) {
      return blocked({ blocked: true, cause: "tool", toolLabel: "shell" });
    }
    if (timelineRisk.blocked) return blocked(timelineRisk);
    if (helper || background) return "done";

    // H5: Only yield to an actually active, enabled recovery coordinator; never drop high-risk or disabled stale state.
    if (this.hasActiveCompetingRecovery(snapshot)) {
      return "done";
    }

    if (hasPendingUserInput(snapshot)) {
      return escalate(`${baseMessage}（当前有待用户处理项，未自动唤醒）`, {
        disposition: "non_retryable",
        category: "process_exit",
        attempts: priorAttempts,
        maxAttempts: MAX_AUTO_WAKE_PER_TURN,
        history: [{ attempt: priorAttempts, at: nowIso, error: baseMessage }],
      });
    }

    if (sameChain && priorAttempts >= MAX_AUTO_WAKE_PER_TURN) {
      return escalate(`${baseMessage}（已自动恢复 ${priorAttempts} 次后再次中断，请检查死锁或超时）`, {
        disposition: "exhausted",
        category: "process_exit",
        attempts: priorAttempts,
        maxAttempts: MAX_AUTO_WAKE_PER_TURN,
        history: [{ attempt: priorAttempts, at: nowIso, error: baseMessage }],
      });
    }

    const policy = await this.canAutoWakeByPolicy(paseo, snapshot, nowMs);
    if (!policy.allowed) {
      return escalate(`${baseMessage}（${policy.reason}，未自动恢复）`, {
        disposition: "non_retryable",
        category: "process_exit",
        attempts: priorAttempts,
        maxAttempts: MAX_AUTO_WAKE_PER_TURN,
        history: [{ attempt: priorAttempts, at: nowIso, error: `${baseMessage}：${policy.reason}` }],
      });
    }

    const freeBytes = await this.diskFreeBytes(snapshot.cwd);
    if (freeBytes !== null && freeBytes < ERROR_RETRY_LOW_DISK_BYTES) {
      return escalate(`${baseMessage}（宿主机磁盘空间不足，已暂停自动恢复）`, {
        disposition: "low_disk",
        category: "low_disk",
        attempts: priorAttempts,
        maxAttempts: MAX_AUTO_WAKE_PER_TURN,
        diskFreeBytes: freeBytes,
        history: [{ attempt: priorAttempts, at: nowIso, error: baseMessage }],
      });
    }

    // H5: Distinguish transient pre-send refresh outage (retain) from settled deletion (done).
    const fresh = await refreshForRecovery(handle);
    if (fresh === undefined) return "retain";
    if (
      !fresh ||
      Boolean(fresh.archivedAt) ||
      isEnded(fresh) ||
      fresh.status === "running" ||
      fresh.status === "initializing" ||
      fresh.activeTurn
    ) {
      return "done";
    }
    if (hasPendingUserInput(fresh)) {
      return escalate(`${baseMessage}（发送前检测到待用户处理项，未自动唤醒）`, {
        disposition: "non_retryable",
        category: "process_exit",
        attempts: priorAttempts,
        maxAttempts: MAX_AUTO_WAKE_PER_TURN,
        history: [{ attempt: priorAttempts, at: nowIso, error: baseMessage }],
      });
    }

    // H4: Re-verify live policy immediately before reserving and sending.
    const freshPolicy = await this.canAutoWakeByPolicy(paseo, fresh, this.nowMs());
    if (!freshPolicy.allowed) {
      return escalate(`${baseMessage}（${freshPolicy.reason}，未自动恢复）`, {
        disposition: "non_retryable",
        category: "process_exit",
        attempts: priorAttempts,
        maxAttempts: MAX_AUTO_WAKE_PER_TURN,
        history: [{ attempt: priorAttempts, at: nowIso, error: `${baseMessage}：${freshPolicy.reason}` }],
      });
    }

    const checkTail = async (): Promise<"safe" | "takeover" | StopTurnBlock> => {
      const tail = await readTail();
      const users = inspectTimelineUserMessages(Array.isArray(tail?.entries) ? tail.entries : []);
      if (takenOver(fresh, users) || (users.latestRealUserAnchor &&
          users.latestRealUserAnchor !== timelineUsers.latestRealUserAnchor)) return "takeover";
      const result = await inspect(tail);
      return result.blocked ? result : "safe";
    };
    if (this.disposed) return "retain";
    if (fresh.lastUserMessageAt !== snapshot.lastUserMessageAt || this.hasActiveCompetingRecovery(fresh)) return "done";
    const beforeReserve = await checkTail();
    if (beforeReserve === "takeover") return "done";
    if (beforeReserve !== "safe") return blocked(beforeReserve);
    const nextAttempts = priorAttempts + 1;
    const messageId = interruptMessageId(event.eventId, nextAttempts);
    const reservedChain: InterruptedTaskRecoveryChain = {
      chainAnchor,
      lastEventId: event.eventId,
      attempts: nextAttempts,
      maxAttempts: MAX_AUTO_WAKE_PER_TURN,
      lastTriggeredAt: nowIso,
      status: "reserved",
      messageId,
    };

    try {
      await handle.setMetadata({
        [INTERRUPTED_TASK_RECOVERY_METADATA_KEY]: reservedChain as unknown as JsonValue,
      });
    } catch {
      return "retain";
    }

    const finalAdmission = await verifyStrictSlotAdmission(
      fresh, { provider: fresh.provider, model: agentModel(fresh) },
      { ...this.deps, now: this.deps.nowMs },
      { handle, required: hasNoCreditsBurnOptOut(snapshot.metadata, snapshot.labels) },
    );
    if (!finalAdmission.admitted) {
      return escalate(baseMessage + "（计费核验未通过，未自动恢复）", {
        disposition: "non_retryable", category: "process_exit",
        attempts: priorAttempts, maxAttempts: MAX_AUTO_WAKE_PER_TURN, history: [],
      }, reservedChain);
    }

    const tail = await checkTail();
    const live = await refreshForRecovery(handle);
    if (this.disposed || live === undefined) return "retain";
    if (!live || live.archivedAt || isEnded(live) || live.activeTurn ||
        live.status === "running" || live.status === "initializing" || tail === "takeover" ||
        live.lastUserMessageAt !== fresh.lastUserMessageAt || this.hasActiveCompetingRecovery(live) ||
        recoveryChain(live.metadata)?.messageId !== messageId) return "done";
    if (tail !== "safe") {
      // No wake was sent. A reserved event would be treated as an ambiguous send on rescan.
      await handle.setMetadata({
        [INTERRUPTED_TASK_RECOVERY_METADATA_KEY]: priorChain as unknown as JsonValue,
      }).catch(() => {});
      return blocked(tail);
    }
    if (finalAdmission.stillAdmitted?.() === false || hasPendingUserInput(live) || live.provider !== fresh.provider ||
        agentModel(live) !== agentModel(fresh) || (!finalAdmission.strict && hasNoCreditsBurnOptOut(live.metadata, live.labels))) {
      return escalate(baseMessage + "（无法核实发送前的会话状态，未自动恢复）", {
        disposition: "non_retryable", category: "process_exit",
        attempts: priorAttempts, maxAttempts: MAX_AUTO_WAKE_PER_TURN, history: [],
      }, reservedChain);
    }

    // Final synchronous policy/credits check after all awaits, immediately before send().
    const sendNowMs = this.nowMs();
    const sendConfig = this.deps.getConfig?.();
    if (sendConfig) {
      if (
        (this.deps.isSettingsUsable && !this.deps.isSettingsUsable()) ||
        sendConfig.providerControls[live.provider]?.paused === true
      ) {
        return escalate(baseMessage + "（发送前提供商已暂停或配置不可用，未自动恢复）", {
          disposition: "non_retryable", category: "process_exit",
          attempts: priorAttempts, maxAttempts: MAX_AUTO_WAKE_PER_TURN, history: [],
        }, reservedChain);
      }
      if (!finalAdmission.strict && freshPolicy.usingCreditsBurn && this.deps.usageCache) {
        const sendSnap = this.deps.usageCache.peekUsageSnapshot();
        const sendMatching = sendSnap.reports.filter((r) =>
          matchesUsage(r, live.provider, agentModel(live)),
        );
        const sendReport = sendMatching.length === 1 ? sendMatching[0] : undefined;
        const sendCredits = sendReport ? getCodexCreditsRemaining(sendReport) : null;
        const stillAllowedBurn = canBurnCreditsForSession(
          sendConfig.providerControls[live.provider],
          false,
          {
            nowMs: sendNowMs,
            accountKey: this.deps.usageCache.getStableAccountKey(live.provider, agentModel(live)),
            providerId: live.provider,
            revokedProviders: this.deps.usageCache.peekRevokedCreditsBurnProviders(),
          },
        );
        const stillFresh =
          sendReport !== undefined &&
          isCreditsBurnReportFresh({
            report: sendReport,
            nowMs: sendNowMs,
            snapshotFetchedAtMs: sendSnap.fetchedAtMs > 0 ? sendSnap.fetchedAtMs : null,
            freshTtlMs: 60_000,
          });
        if (!stillAllowedBurn || !stillFresh || sendCredits === null || sendCredits <= 0) {
          return escalate(baseMessage + "（发送前额度授权或时效已变化，未自动恢复）", {
            disposition: "non_retryable", category: "process_exit",
            attempts: priorAttempts, maxAttempts: MAX_AUTO_WAKE_PER_TURN, history: [],
          }, reservedChain);
        }
      }
    }

    try {
      await handle.send(buildInterruptedTaskContinuationPrompt(labels), {
        messageId,
        activeTurnBehavior: "queue",
      });
      await handle
        .setMetadata({
          [INTERRUPTED_TASK_RECOVERY_METADATA_KEY]: {
            ...reservedChain,
            status: "sent",
          } as unknown as JsonValue,
        })
        .catch(() => {});
      return "done";
    } catch (error) {
      const sendErr = clampSingleLine(error instanceof Error ? error.message : "自动恢复发送失败", 160);
      return escalate(
        `${baseMessage}（自动恢复失败：${sendErr}）`,
        {
          disposition: "exhausted",
          category: "process_exit",
          attempts: nextAttempts,
          maxAttempts: MAX_AUTO_WAKE_PER_TURN,
          history: [{ attempt: nextAttempts, at: nowIso, error: sendErr }],
        },
        reservedChain,
      );
    }
  }
}
