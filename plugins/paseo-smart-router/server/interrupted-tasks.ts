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
  detectUnsettledHighRiskTool,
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
import { createAgentRecoveryLock, type AgentRecoveryLock } from "./recovery-switches";
import {
  agentModel,
  isEnded,
  isSameWorkspaceChild,
  refreshForRecovery,
  timeMs,
  type ResumeAgent,
} from "./resume-lifecycle";
import { verifyStrictSlotAdmissionSync } from "./route-hook";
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
const MAX_AUTO_WAKE_PER_TURN = 1;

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

function resolveRealUserAnchor(
  entries: readonly TimelineEntryLike[],
  fallbackLastUserAt: string | null | undefined,
): string {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const row = entries[i];
    if (row?.item?.type !== "user_message") continue;
    const msgId = row.item.clientMessageId || row.item.messageId;
    if (isRecoverySyntheticMessageId(msgId)) continue;
    return msgId || row.timestamp || row.turnId || `idx:${i}`;
  }
  return fallbackLastUserAt ?? "session-start";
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
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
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
    // Attach directory watch BEFORE scanning so macOS FSEvents cannot drop events arriving during startup scan (M5).
    if (!this.watcher && !this.disposed) {
      try {
        this.watcher = watch(this.dir, () => {
          this.scheduleScan(paseo);
        });
        this.watcher.on("error", () => {
          this.stopWatcher();
        });
      } catch {
        this.watcher = null;
      }
    }
    await this.scan(paseo);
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

    // Reclaim stale .processing files left behind by an earlier plugin crash.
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

    for (const name of entries) {
      if (this.disposed) break;
      await this.processFile(name, paseo);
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
        await rm(claimedPath, { force: true }).catch(() => {});
        return;
      }
      parsed = checked.data;
    } catch {
      await rm(claimedPath, { force: true }).catch(() => {});
      return;
    }

    const occurredAtMs = Date.parse(parsed.occurredAt) || 0;
    const ageMs = occurredAtMs > 0 ? this.nowMs() - occurredAtMs : 0;
    if (!occurredAtMs || ageMs > this.maxAgeMs) {
      await rm(claimedPath, { force: true }).catch(() => {});
      return;
    }

    // Allow intentional close/archive/turn hooks to settle before inspecting live agent state.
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
      await rename(claimedPath, srcPath).catch(() => {});
    } else {
      await rm(claimedPath, { force: true }).catch(() => {});
    }
  }

  private async canAutoWakeByPolicy(
    snapshot: ResumeAgent,
    paseo: Paseo,
    nowMs: number,
  ): Promise<{ allowed: true } | { allowed: false; reason: string }> {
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
    const noCreditsBurn = hasNoCreditsBurnOptOut(snapshot);
    if (this.deps.usageCache) {
      const providerMeta = this.deps.usageCache.peekProviderMeta();
      const metaUnavailable = this.deps.usageCache.peekProviderMetaUnavailable();
      const disabledFamilies = config.cluster.disabledFamilies;
      const family = resolveKnownFamilyOrFailClosed(providerId, providerMeta, metaUnavailable);
      if (disabledFamilies.length > 0 && (family === null || isFamilyDisabled(family, disabledFamilies))) {
        return { allowed: false, reason: "当前主机已禁用该模型家族" };
      }
      const targetMeta = providerMeta.find((m) => m.id === providerId);
      if (targetMeta?.authStatus === "unauthenticated") {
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
        const [knownProtected, knownCredits] = await Promise.all([
          this.deps.usageCache.getKnownProtectedProviders().catch(() => new Set<string>()),
          this.deps.usageCache.getKnownCreditsProviders().catch(() => new Set<string>()),
        ]);
        const strict = verifyStrictSlotAdmissionSync({
          provider: providerId,
          model: agentModel(snapshot),
          config,
          settingsUsable: usable,
          usageCache: this.deps.usageCache,
          cooldownStore: this.deps.cooldownStore,
          nowMs,
          knownProtectedFallback: knownProtected,
          knownCreditsFallback: knownCredits,
        });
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
        if (knownCredits.has(providerId) || matching.some((r) => hasPaidSubscriptionCredits(r)) || allowBurn) {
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
          }
        }
      }
    }

    return { allowed: true };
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
    if (isHiddenHelperAgent(snapshot)) return "done";
    if (await isSameWorkspaceChild(paseo, snapshot)) return "done";

    const isBot = residentBot(snapshot) !== null;
    if (snapshot.background === true) return "done";
    if (!isBot && snapshot.workspaceId) {
      const ws = await paseo.workspaces
        .ref(snapshot.workspaceId)
        .refresh()
        .catch(() => null);
      if (ws?.background === true) return "done";
    }

    if (snapshot.status === "running" || snapshot.status === "initializing" || snapshot.activeTurn) {
      return "done";
    }
    if (timeMs(snapshot.lastUserMessageAt) > occurredAtMs) return "done";
    if (timeMs(snapshot.metadata?.[ERROR_ACK_AT_METADATA_KEY]) >= occurredAtMs) return "done";
    const storedLastError = parseLastErrorMetadata(snapshot.metadata?.[LAST_ERROR_METADATA_KEY]);
    if (storedLastError && timeMs(storedLastError.occurredAt) >= occurredAtMs) return "done";
    if (readAgentAutoResumeState(snapshot.metadata) || readAgentErrorRetryState(snapshot.metadata)) {
      return "done";
    }

    const page = await handle.timeline
      .refetch({ direction: "tail", limit: 1, wholeTurns: true })
      .catch(() => null);
    const entries = (Array.isArray(page?.entries) ? page.entries : []) as TimelineEntryLike[];
    const latestTurnId = entries.findLast((row) => row.turnId)?.turnId ?? null;
    const chainAnchor = resolveRealUserAnchor(entries, snapshot.lastUserMessageAt);
    const priorChain = readInterruptedTaskRecoveryChain(snapshot.metadata);
    const sameChain = Boolean(priorChain && priorChain.chainAnchor === chainAnchor);
    if (sameChain && priorChain!.lastEventId === event.eventId) return "done";
    const priorAttempts = sameChain ? priorChain!.attempts : 0;

    const labels = event.commands.map((c) => c.label);
    const commandSummary = labels.slice(0, 3).join("、") || "后台命令";
    const reasonText = reasonDescription(event.reason);
    const baseMessage = `后台命令（${commandSummary}）因${reasonText}被中止`;
    const nowMs = this.nowMs();
    const nowIso = new Date(nowMs).toISOString();

    const escalate = async (
      message: string,
      summary: ErrorRetrySummary,
    ): Promise<"done" | "retain"> => {
      // Clear any stale active recovery metadata so Ask Inbox does not suppress the error card.
      if (snapshot.metadata?.[ERROR_RETRY_METADATA_KEY] || snapshot.metadata?.[LEGACY_ERROR_RETRY_METADATA_KEY]) {
        await handle
          .setMetadata({
            [ERROR_RETRY_METADATA_KEY]: null,
            [LEGACY_ERROR_RETRY_METADATA_KEY]: null,
          })
          .catch(() => {});
      }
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
        message,
        paseo,
        {
          failureKind: "error",
          retrySummary: summary,
          notifyDirectly: true,
        },
      );
      return persisted === false ? "retain" : "done";
    };

    const riskyCmd = event.commands.find((c) => c.highRisk || c.missingCommand);
    const timelineRisk = detectUnsettledHighRiskTool(entries, latestTurnId);
    if (riskyCmd || timelineRisk.blocked) {
      const blockedTool = riskyCmd
        ? (riskyCmd.missingCommand ? "未记录命令内容（保守拦截）" : riskyCmd.label)
        : (timelineRisk.blocked ? timelineRisk.toolLabel : commandSummary);
      return escalate(`${baseMessage}，含高风险或不可确认操作，已暂停自动恢复`, {
        disposition: "side_effect_blocked",
        category: "side_effect_blocked",
        attempts: priorAttempts,
        maxAttempts: MAX_AUTO_WAKE_PER_TURN,
        blockedTool,
        history: [{ attempt: priorAttempts, at: nowIso, error: baseMessage }],
      });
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

    if (priorAttempts >= MAX_AUTO_WAKE_PER_TURN) {
      return escalate(`${baseMessage}（已自动恢复 ${priorAttempts} 次后再次中断，请检查死锁或超时）`, {
        disposition: "exhausted",
        category: "process_exit",
        attempts: priorAttempts,
        maxAttempts: MAX_AUTO_WAKE_PER_TURN,
        history: [{ attempt: priorAttempts, at: nowIso, error: baseMessage }],
      });
    }

    const policy = await this.canAutoWakeByPolicy(snapshot, paseo, nowMs);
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

    // Re-check pending user cards & live state immediately before sending (H5).
    const fresh = (await handle.refresh().catch(() => null))?.agent;
    if (
      !fresh ||
      Boolean(fresh.archivedAt) ||
      isEnded(fresh) ||
      fresh.status === "running" ||
      fresh.activeTurn ||
      timeMs(fresh.lastUserMessageAt) > occurredAtMs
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

    const nextAttempts = priorAttempts + 1;
    const messageId = buildErrorRetryMessageId(`interrupt-${event.eventId}`, nextAttempts);
    const nextChain: InterruptedTaskRecoveryChain = {
      chainAnchor,
      lastEventId: event.eventId,
      attempts: nextAttempts,
      maxAttempts: MAX_AUTO_WAKE_PER_TURN,
      lastTriggeredAt: nowIso,
      messageId,
    };

    try {
      await handle.setMetadata({
        [INTERRUPTED_TASK_RECOVERY_METADATA_KEY]: nextChain as unknown as JsonValue,
      });
    } catch {
      return "retain";
    }

    try {
      await handle.send(buildInterruptedTaskContinuationPrompt(labels), {
        messageId,
        activeTurnBehavior: "queue",
      });
      return "done";
    } catch (error) {
      const sendErr = error instanceof Error ? error.message : "自动恢复发送失败";
      return escalate(`${baseMessage}（自动恢复失败：${sendErr}）`, {
        disposition: "exhausted",
        category: "process_exit",
        attempts: nextAttempts,
        maxAttempts: MAX_AUTO_WAKE_PER_TURN,
        history: [{ attempt: nextAttempts, at: nowIso, error: sendErr }],
      });
    }
  }
}
