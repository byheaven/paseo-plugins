import { reportBlockedStop } from "./blocked-stop";
import { appliesToModel, isMonthlyAllowanceError, isOmpUltra, matchesUsage, ultraMonthlyWindow } from "../shared/omp-quota";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { PluginHandlerContext, PluginHookAgent, PluginTurnOutcome } from "@getpaseo/plugin/server";
import type { JsonValue } from "@getpaseo/protocol/agent-types";
import {
  AUTO_RESUME_DEFAULT_PROMPT,
  AUTO_RESUME_DELEGATE_TIMEOUT_MS,
  AUTO_RESUME_GRACE_MS,
  AUTO_RESUME_MAX_ATTEMPTS,
  AUTO_RESUME_MAX_VERIFY_CHECKS,
  AUTO_RESUME_METADATA_KEY,
  AUTO_RESUME_SAME_STOP_MS,
  LEGACY_AUTO_RESUME_METADATA_KEY,
  ROUTE_FAILOVER_MESSAGE_PREFIX,
  buildAutoResumeMessageId,
  buildDirectSameFamilyFailoverPrompt,
  buildRouteFailoverPrompt,
  computeDueAtMs,
  confirmAntigravityExhaustion,
  decideRateLimitRecovery,
  detectRateLimitStop,
  evaluateUsageReadiness,
  formatAutoResumeCountdown,
  formatUsageSummaryLines,
  formatWaitThresholdMinutes,
  formatWallClock,
  readAgentAutoResumeState,
  type AutoResumeSnapshot,
  type AutoResumeState,
  type DelegationGuard,
  type DelegationHandoffReason,
  type ExhaustedWindowKind,
  type TrackedAutoResumeEntry,
  type UsageReadiness,
} from "../shared/auto-resume";
import { findMatchingBotRule, shouldGuardDispatch } from "../shared/agent-helpers";
import { isHiddenHelperAgent, residentBot } from "../shared/bot-identity";
import { isCompactionTurn, isCompactionUserMessage } from "../shared/compaction";
import { trailingAntigravityWarning } from "../shared/error-retry";
import { isAntigravityNoticeForModel, isAntigravityProbeWarning } from "../shared/antigravity-limit";
import type { AntigravityDemand } from "./antigravity-usage";
import {
  isOpenAiTarget,
} from "../shared/cyber-policy-failover";
import {
  CODEX_CREDITS_TIER_PROVIDER_KEY,
  CODEX_FAST_MANAGED_METADATA_KEY,
  CODEX_FAST_PINNED_METADATA_KEY,
  DELEGATED_STOP_HISTORY_METADATA_KEY,
  DISMISSED_STOP_METADATA_KEY,
  ERROR_ACK_AT_METADATA_KEY,
  LAST_ERROR_METADATA_KEY,
  LEGACY_DISMISSED_STOP_METADATA_KEY,
  RECOVERY_SWITCHES_METADATA_KEY,
  SMART_ROUTER_DIRECT_REROUTE_METADATA_KEY,
  SMART_ROUTER_ROUTE_METADATA_KEY,
  classifySessionOrigin,
  hasNoCreditsBurnOptOut,
  parseCodexFastManagedMetadata,
  parseDelegatedStopHistory,
  parseLastErrorMetadata,
  stripCreditsBurnFromControls,
  type SessionOrigin,
} from "../shared/route-metadata";
import { resolveProviderSwitchMode } from "../shared/mode-mapping";
import {
  buildProviderMetaMap,
  isAntigravityFamily,
  isCodexFamily,
  isFamilyDisabled,
  resolveKnownFamilyOrFailClosed,
  resolveModelFamily,
  resolveProviderBaseFamily,
  sanitizeCooldownReason,
  type ProviderBaseFamily,
  type ProviderRuntimeMeta,
} from "../shared/provider-family";
import {
  classifyCodexFastSessionKind,
  evaluateCodexFastDecision,
  evaluateSameFamilySlots,
  filterEligibleSameFamilyTargets,
  isCreditsBurnReportFresh,
  resolveProviderBillingMode,
  resolveVerifiedSameFamily,
  type SlotAccountIdentity,
} from "../shared/routing-engine";
import {
  DEFAULT_SMART_ROUTER_CONFIG,
  canBurnCreditsForSession,
  isBlockedByNoCreditsBurn,
  parseStrictIsoTzMs,
  resolveEffectiveRouteWaitPolicy,
  resolveUnifiedWaitMinutes,
  type SmartRouterConfig,
} from "../shared/settings";
import {
  lookupModelThinkingOptionIds,
  resolveEffectiveThinkingOption,
} from "../shared/thinking-mapping";
import {
  getCodexCreditsRemaining,
  hasPaidSubscriptionCredits,
  isAntigravityProvider,
  isPartnerModel,
  type NormalizedUsageReport,
} from "../shared/usage-types";
import {
  canonicalizeWindowId,
  evaluateStrictSubscriptionAdmission,
} from "../shared/quota-rebound";
import { hasAntigravityNoCreditsLaunch } from "./account-identity";
import type { ReboundWakeRequest } from "./quota-rebound";
import { verifyStrictSlotAdmission } from "./route-hook";
import { resolveHostRoute } from "./omp-auth";
import { deliverPromptToOwningBot, resolveReportToChatId } from "./bot-handoff";
import type { CooldownStore } from "./cooldown-store";
import type { DecisionLogStore } from "./decision-log";
import { reportRecoveryRejection, type FailureReporter } from "./failure-reporter";
import type { ProviderStatusCollector } from "./provider-status";
import { resolveLegacyAskInboxDataDir, resolvePluginDataDir } from "./paths";
import { recoveryPages } from "./recovery-feed";
import { switchAgentProviderInPlace, type ProviderSwitchParams } from "./provider-switch";
import {
  commitRecoverySwitch,
  defaultAgentRecoveryLock,
  hasExceededRecoverySwitchBudget,
  inspectStopTurnSafety,
  stopTurnPosition,
  listRecentRecoverySwitches,
  hasPolicyFailoverHistory,
  releaseRecoverySwitchIfUnchanged,
  reserveRecoverySwitch,
  type AgentRecoveryLock,
  type TimelinePageLike,
} from "./recovery-switches";
import {
  agentModel,
  applyRecoveryFastTier,
  dismissedStop,
  isEligible,
  isEnded,
  obsoleteJob,
  recoveryError,
  refreshForRecovery,
  timeMs,
  type AgentHandle,
  type ResumeAgent,
} from "./resume-lifecycle";
import type { SmartRouterUsageCache } from "./usage-cache";

type Paseo = PluginHandlerContext["paseo"];

const TICK_INTERVAL_MS = 30_000;
const MAX_RESUMES_PER_PROVIDER_PER_TICK = 2;
const CREDITS_BURN_FRESH_TTL_MS = 60_000;
const SAME_FAMILY_DIRECT_FAMILIES = new Set<ProviderBaseFamily>([
  "codex",
  "claude",
  "better-paseo-antigravity",
]);

interface ProbedUsageSnapshot {
  reports: NormalizedUsageReport[];
  fetchedAtMs: number | null;
  revision?: number;
  slotAccountIds: ReadonlyMap<string, string>;
}

export interface BotHandoffParams {
  agentId: string;
  serverId: string | null;
  workspaceId: string | null;
  title: string;
  cwd: string | null;
  provider: string;
  model: string | null;
  currentModeId: string | null;
  parentAgentId: string | null;
  parentServerId: string | null;
  reportToChatId: string | null;
  windowLabel: string | null;
  resetAtIso: string | null;
  resetCountdown: string | null;
  reasonMessage: string;
  usageSummaryLines: string[];
  jobId: string;
  familyLocked?: boolean;
  noAutoDowngrade?: boolean;
  loopGuardBlocked?: boolean;
  policyRestricted?: boolean;
  handoffReason?: DelegationHandoffReason;
  thresholdMinutes?: number | null;
}

export interface BotHandoffResult {
  botName: string;
  botAgentId: string;
}

function resolveIndexPath(): string {
  return join(resolvePluginDataDir(), "auto-resume-index.json");
}

function resolveLegacyIndexPath(): string {
  return join(resolveLegacyAskInboxDataDir(), "auto-resume-index.json");
}

function extractTurnTexts(entries: readonly unknown[], turnId: string | null): {
  errorMessages: string[];
  closingAssistantText: string;
  standalone: boolean;
} {
  const errorMessages: string[] = [];
  let closingAssistantText = "";
  let hasTools = false;
  let assistantMessages = 0;

  for (const raw of entries) {
    if (!raw || typeof raw !== "object") continue;
    const row = raw as { turnId?: string | null; item?: Record<string, unknown> };
    if (turnId && row.turnId && row.turnId !== turnId) continue;
    const item = row.item;
    if (!item || typeof item !== "object") continue;
    if (item.type === "tool_call" || item.type === "tool_result") hasTools = true;
    if (item.type === "error" && typeof item.message === "string" && item.message.trim()) {
      errorMessages.push(item.message.trim());
    } else if (
      item.type === "notification" &&
      item.level !== "info" &&
      typeof item.message === "string" &&
      item.message.trim()
    ) {
      errorMessages.push(item.message.trim());
    } else if (item.type === "assistant_message" && typeof item.text === "string" && item.text.trim()) {
      closingAssistantText = item.text;
      assistantMessages++;
    } else if (item.type === "tool_call" || item.type === "tool_result" || item.type === "user_message") {
      closingAssistantText = "";
    }
  }

  return { errorMessages, closingAssistantText, standalone: !hasTools && assistantMessages === 1 };
}

function formatBotHandoffPrompt(params: BotHandoffParams, handoffGuidance?: string): string {
  const hostLine = params.serverId ? `主机：\`${params.serverId}\`` : "主机：本机";
  const thresholdLabel =
    typeof params.thresholdMinutes === "number" && params.thresholdMinutes > 0
      ? formatWaitThresholdMinutes(params.thresholdMinutes)
      : "当前等待阈值";
  const resetLine = params.resetAtIso
    ? `${params.resetAtIso}${params.resetCountdown ? `（${params.resetCountdown}）` : ""}`
    : `未知（超出 ${thresholdLabel} 或未提供）`;
  const safeReason = sanitizeCooldownReason(params.reasonMessage);
  const openingLine =
    params.handoffReason === "failover_disabled"
      ? "[限额切模交办] 当前主机已关闭自动切模，以下会话触及模型配额限制且预计等待超出阈值，请结合当前模型路由策略与实时余量判断是否需要原地切换模型并继续执行。"
      : params.handoffReason === "wait_only_long_horizon" || params.noAutoDowngrade
        ? "[限额切模交办] 以下会话所属路由设为仅等重置，但本次触及周/月限额或未知长时限额，请结合当前模型路由策略与实时余量评估处理。"
        : params.handoffReason === "loop_guard" || params.loopGuardBlocked
          ? "[限额切模交办] 以下会话触及模型配额限制且已达 30 分钟切模上限，请核查根因并决定继续等待或人工介入。"
          : params.handoffReason === "direct_opted_out"
            ? "[限额切模交办] 以下直连原生会话已显式禁用自动同家族切模并触及配额限制，请结合实时余量与隔离要求决定处理方式。"
            : params.handoffReason === "routed_missing"
              ? "[限额切模交办] 以下会话原所属路由已不存在且触及配额限制，请核实后决定处理方式。"
              : "[限额切模交办] 以下会话触及模型配额限制且无可自动切换的合规健康候选，请结合当前模型路由策略与实时余量判断是否需要原地切换模型并继续执行。";
  const lines = [
    openingLine,
    "",
    `- 会话标题：${params.title}`,
    `- agentId：\`${params.agentId}\``,
    `- ${hostLine}`,
    ...(params.workspaceId ? [`- workspaceId：\`${params.workspaceId}\``] : []),
    ...(params.cwd ? [`- cwd：\`${params.cwd}\``] : []),
    `- 当前配置：\`${params.provider}\` / \`${params.model ?? "default"}\`${params.currentModeId ? `（mode: \`${params.currentModeId}\`）` : ""}`,
    `- 耗尽窗口：${params.windowLabel ?? "未标注"}；预计重置：${resetLine}`,
    `- 限额摘要：${safeReason}`,
  ];
  if (params.policyRestricted) {
    lines.push("- 此会话已有策略切换记录，交办不得切回 OpenAI。");
  }
  if (params.familyLocked) {
    const familyReason =
      params.handoffReason === "failover_disabled"
        ? "该会话为未绑定 Smart Router 路由的直连原生会话（当前主机已关闭自动切模）。"
        : params.handoffReason === "direct_opted_out"
          ? "该会话为未绑定 Smart Router 路由的直连原生会话（已禁用自动同家族切模）。"
          : params.handoffReason === "loop_guard"
            ? "该会话为未绑定 Smart Router 路由的直连原生会话（已达 30 分钟切模上限）。"
            : "该会话为未绑定 Smart Router 路由的直连原生会话，且同家族暂无健康兄弟槽位。";
    lines.push(
      "",
      `【家族锁定警告】${familyReason}切模前必须先核实它是否属于跨家族独立审查（Independent judge）、Design Stage 1 三家族并行席位或用户显式指定的模型/家族：若跨家族会破坏独立性或用户指定，请保留等待或提醒用户，切勿擅自跨家族切换；仅在确认安全时，方可调用 \`switch_agent_provider\` 并显式传入 \`crossFamilyReason\` 说明核实依据。`,
    );
  }
  if (params.noAutoDowngrade) {
    lines.push(
      "",
      "【仅等重置路由】该会话所属路由对 5 小时限额设为「仅等重置（不自动降级）」，本次交办仅因遇到周限额或未知重置时间。请优先评估是否等待或按路由策略审慎处理。",
    );
  }
  if (params.loopGuardBlocked) {
    lines.push(
      "",
      "【防循环上限提醒】该会话 30 分钟内已达自动切模上限，禁止继续自动切模，请检查根因或等待重置。",
    );
  }
  const guidance = handoffGuidance?.trim();
  if (guidance) lines.push("", `附加指引：${guidance}`);
  if (params.usageSummaryLines.length > 0) {
    lines.push("", "当前主机实时配额快照：", ...params.usageSummaryLines);
  }
  lines.push(
    "",
    `- expectedJobId：\`${params.jobId}\`（切换前必须传入以核对本次交办有效性与授权边界）`,
    "如需原地切换并续跑，请直接调用工具 `switch_agent_provider`（必须传入上述 `expectedJobId`，以及 `agentId`、`provider`、`model`、`modeId`、`thinkingOptionId`、`prompt`，跨主机时传 `serverId`，直连跨家族时传 `crossFamilyReason`）；如决定等待或改派请直接处理，无需向用户转述此条内部通知。",
  );
  return lines.join("\n");
}

export interface AutoResumeCoordinatorDeps {
  indexPath?: string;
  legacyIndexPath?: string;
  now?: () => number;
  getConfig?: () => SmartRouterConfig;
  isSettingsUsable?: () => boolean;
  recoveryLock?: AgentRecoveryLock;
  usageCache?: SmartRouterUsageCache;
  cooldownStore?: CooldownStore;
  decisionLog?: DecisionLogStore;
  providerStatus?: ProviderStatusCollector;
  probeUsage?: (
    paseo: Paseo,
    options?: AntigravityDemand & { forceRefresh?: boolean },
  ) => Promise<NormalizedUsageReport[]>;
  handoffToBot?: (
    paseo: Paseo,
    params: BotHandoffParams,
    canSend: () => Promise<boolean>,
  ) => Promise<BotHandoffResult>;
  switchProvider?: (params: ProviderSwitchParams) => Promise<void>;
  checkAntigravityNoCredits?: (providerId: string) => Promise<boolean>;
  paseoHome?: string;
  persistentPaseo?: Paseo | null;
}

export class AutoResumeCoordinator {
  private readonly tracked = new Map<string, TrackedAutoResumeEntry>();
  private readonly listeners = new Set<(snapshot: AutoResumeSnapshot) => void>();
  private readonly recoveryLock: AgentRecoveryLock;
  private readonly indexed = new Set<string>();
  private readonly canceling = new Set<string>();
  private readonly indexPath: string;
  private readonly legacyIndexPath: string;
  private persistentPaseo: Paseo | null = null;
  private paseo: Paseo | null = null;
  private tickTimer: ReturnType<typeof setInterval> | null = null;
  private ticking = false;
  private loading: Promise<boolean> | undefined;
  private recovering: Promise<void> | undefined;
  private indexDirty = false;
  private indexWrites: Promise<void> = Promise.resolve();
  private stopWatching: (() => void) | undefined;
  private disposed = false;
  private configVersion = 0;

  constructor(
    private readonly reporter: FailureReporter,
    private readonly deps?: AutoResumeCoordinatorDeps,
  ) {
    this.recoveryLock = deps?.recoveryLock ?? defaultAgentRecoveryLock;
    this.indexPath = deps?.indexPath ?? resolveIndexPath();
    this.legacyIndexPath = deps?.legacyIndexPath ?? resolveLegacyIndexPath();
    this.persistentPaseo = deps?.persistentPaseo ?? null;
    this.paseo = this.persistentPaseo;
  }

  adoptPaseo(paseo: Paseo): void {
    if (this.disposed) return;
    this.persistentPaseo = paseo;
    this.paseo = paseo;
  }

  private resolveBackgroundPaseo(fallback?: Paseo | null): Paseo | null {
    return this.persistentPaseo ?? this.paseo ?? fallback ?? null;
  }

  private getConfig(): SmartRouterConfig {
    return this.deps?.getConfig ? this.deps.getConfig() : DEFAULT_SMART_ROUTER_CONFIG;
  }

  private isRecoveryActive(): boolean {
    if (this.disposed) return false;
    if (this.deps?.isSettingsUsable && !this.deps.isSettingsUsable()) return false;
    return this.getConfig().recovery.enabled;
  }

  start(): void {
    if (this.tickTimer || this.disposed) return;
    this.tickTimer = setInterval(() => {
      const api = this.resolveBackgroundPaseo();
      if (!api || !this.isRecoveryActive()) return;
      void this.tick(api).catch((error) => {
        console.warn("[smart-router:auto-resume] tick failed", error);
      });
    }, TICK_INTERVAL_MS);
    this.tickTimer.unref?.();
  }

  dispose(): void {
    this.disposed = true;
    if (this.tickTimer) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
    this.stopWatching?.();
    this.listeners.clear();
  }

  onConfigChanged(paseo: Paseo): void {
    this.configVersion += 1;
    if (!this.isRecoveryActive() || this.indexed.size === 0) return;
    const api = this.resolveBackgroundPaseo(paseo);
    if (!api) return;
    void this.tick(api).catch((error) => {
      console.warn("[smart-router:auto-resume] config-change re-evaluation failed", error);
    });
  }

  snapshot(): AutoResumeSnapshot {
    return { entries: Array.from(this.tracked.values()) };
  }

  hasActiveWork(matches: (state: AutoResumeState) => boolean): boolean {
    for (const { state } of this.tracked.values()) {
      if ((state.mode === "wait" || state.status === "resuming") && matches(state)) {
        return true;
      }
    }
    return false;
  }

  /** Returns distinct providers with active local `wait` jobs so existing timers cover native waits (H8). */
  getWaitingProviders(): string[] {
    const out = new Set<string>();
    for (const entry of this.tracked.values()) {
      if (entry.state.mode === "wait" && entry.state.status !== "resuming") {
        out.add(entry.state.provider);
      }
    }
    return Array.from(out);
  }

  subscribe(listener: (snapshot: AutoResumeSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(): void {
    const snap = this.snapshot();
    for (const listener of this.listeners) {
      try {
        listener(snap);
      } catch {
      }
    }
  }

  private nowMs(): number {
    return this.deps?.now ? this.deps.now() : Date.now();
  }

  private serialize<T>(agentId: string, work: () => Promise<T>): Promise<T> {
    return this.recoveryLock.run(agentId, work);
  }

  private async ensureAttached(
    paseo: Paseo,
    options?: { readonly persistent?: boolean },
  ): Promise<boolean> {
    // Foreground RPCs (e.g. `cancel`) pass short-lived `ctx.paseo` that closes on RPC return;
    // never overwrite the coordinator's persistent background client or bind watchers to it.
    const bgPaseo =
      this.persistentPaseo ??
      (options?.persistent === false ? (this.paseo ?? paseo) : paseo);
    if (options?.persistent !== false || !this.paseo) {
      this.paseo = bgPaseo;
    }
    this.start();
    const firstAttach = !this.loading;
    this.loading ??= this.loadIndex(bgPaseo).catch((error) => {
      this.loading = undefined;
      throw error;
    });
    const scanned = await this.loading;
    return firstAttach && scanned;
  }

  private watchAgents(paseo: Paseo): void {
    if (this.stopWatching || this.disposed || typeof paseo.agents.subscribe !== "function") return;
    this.stopWatching = paseo.agents.subscribe((event) => {
      if (this.disposed) return;
      if (event.kind === "remove") {
        if (this.indexed.has(event.agentId)) {
          void this.untrackAgent(event.agentId);
        }
        return;
      }
      if (event.kind !== "upsert") return;
      const { agent } = event;
      if (
        !this.indexed.has(agent.id) &&
        !readAgentAutoResumeState((agent.metadata as Record<string, unknown> | null) ?? null)
      ) {
        return;
      }
      void this.reconcile(agent.id, paseo).catch((error) => {
        console.warn("[smart-router:auto-resume] agent update failed", agent.id, error);
      });
    });
  }

  private async saveIndex(): Promise<void> {
    const ids = Array.from(this.indexed).sort();
    const run = this.indexWrites.then(async () => {
      if (ids.length === 0) {
        await rm(this.indexPath, { force: true });
      } else {
        await mkdir(dirname(this.indexPath), { recursive: true });
        const tmp = `${this.indexPath}.${process.pid}.${Date.now()}.tmp`;
        await writeFile(tmp, `${JSON.stringify({ version: 1, agentIds: ids }, null, 2)}\n`, "utf8");
        await rename(tmp, this.indexPath);
      }
      this.indexDirty = false;
    });
    this.indexWrites = run.catch(() => {
      this.indexDirty = true;
    });
    await run;
  }

  private async readAgentIdsFromFile(path: string): Promise<string[]> {
    try {
      const raw = await readFile(path, "utf8");
      const parsed = JSON.parse(raw) as { agentIds?: unknown };
      if (!Array.isArray(parsed.agentIds)) return [];
      return parsed.agentIds.filter((id): id is string => typeof id === "string" && id.trim().length > 0);
    } catch {
      return [];
    }
  }

  private async loadIndex(paseo: Paseo): Promise<boolean> {
    this.watchAgents(paseo);
    let ids = await this.readAgentIdsFromFile(this.indexPath);
    if (ids.length === 0) {
      const legacyIds = await this.readAgentIdsFromFile(this.legacyIndexPath);
      if (legacyIds.length > 0) {
        ids = legacyIds;
      }
    }
    if (ids.length === 0) {
      const complete = await this.scanActiveAgents(paseo);
      // A pending job may have had a transiently unreadable session during discovery.
      return complete && this.indexed.size === 0;
    }
    for (const id of ids) this.indexed.add(id);
    for (const id of ids) {
      await this.reconcile(id, paseo).catch(() => {});
    }
    if (this.indexed.size > 0) {
      await this.saveIndex().catch(() => {});
    }
    return false;
  }

  private async scanActiveAgents(paseo: Paseo): Promise<boolean> {
    let complete = false;
    try {
      for await (const page of recoveryPages(paseo, { includeBackground: false })) {
        for (const { agent } of page.entries) {
          if (readAgentAutoResumeState(agent.metadata)) {
            this.indexed.add(agent.id);
            await this.reconcile(agent.id, paseo).catch(() => {});
          }
        }
        complete = page.pageInfo?.hasMore === false;
      }
    } catch {
      // Keep partial progress and retry discovery on an incomplete cold scan.
      complete = false;
    }
    if (this.indexed.size > 0) {
      await this.saveIndex().catch(() => {});
    }
    return complete;
  }

  private async track(agent: ResumeAgent, state: AutoResumeState): Promise<void> {
    const title = (agent.title?.trim() || agent.id.slice(0, 8)).slice(0, 160);
    this.tracked.set(agent.id, {
      agentId: agent.id,
      workspaceId: agent.workspaceId ?? null,
      title,
      state,
    });
    const added = !this.indexed.has(agent.id);
    this.indexed.add(agent.id);
    this.emit();
    if (added) await this.saveIndex().catch(() => {});
  }

  private async untrackAgent(agentId: string): Promise<void> {
    const hadTracked = this.tracked.delete(agentId);
    const hadIndexed = this.indexed.delete(agentId);
    if (hadTracked) this.emit();
    if (hadIndexed) await this.saveIndex().catch(() => {});
  }

  private async retire(handle: AgentHandle, agent: ResumeAgent, expectedJob: AutoResumeState): Promise<boolean> {
    const live = await refreshForRecovery(handle);
    if (this.disposed || this.canceling.has(`${agent.id}/${expectedJob.jobId}`)) return false;
    // Transient refresh failure: never clear metadata or untrack a potentially replaced live job (F15).
    if (live === undefined) return false;
    if (live === null) {
      await this.untrackAgent(agent.id);
      return false;
    }
    const liveJob = readAgentAutoResumeState((live.metadata as Record<string, unknown> | null) ?? null);
    if (!liveJob) {
      await this.untrackAgent(agent.id);
      return false;
    }
    if (liveJob.jobId !== expectedJob.jobId || liveJob.status !== expectedJob.status ||
        liveJob.attempts !== expectedJob.attempts) {
      await this.track(live, liveJob);
      return false;
    }
    try {
      await handle.setMetadata({
        [AUTO_RESUME_METADATA_KEY]: null,
        [LEGACY_AUTO_RESUME_METADATA_KEY]: null,
      });
    } catch {
      return false;
    }
    await this.untrackAgent(agent.id);
    return true;
  }

  private async currentJob(
    paseo: Paseo,
    handle: AgentHandle,
    agent: ResumeAgent,
  ): Promise<AutoResumeState | null> {
    const rawMeta = (agent.metadata as Record<string, unknown> | null | undefined) ?? null;
    const job = readAgentAutoResumeState(rawMeta);
    if (!job) {
      if (this.tracked.has(agent.id) || this.indexed.has(agent.id)) {
        await this.untrackAgent(agent.id);
      }
      return null;
    }
    if ((await obsoleteJob(handle, agent, job)) || !(await isEligible(paseo, agent))) {
      await this.retire(handle, agent, job);
      return null;
    }
    if (job.mode === "wait" && isOmpUltra(job.provider, job.model)) {
      const store = this.deps?.cooldownStore;
      const monthly = isMonthlyAllowanceError(job.reasonMessage);
      const now = this.nowMs();
      const cutoffPct = this.getConfig().policy.weeklyCutoffPct;
      const reports = this.deps?.usageCache?.peekReports() ?? [];
      if (
        monthly ||
        ultraMonthlyWindow(reports, now, cutoffPct)?.exhausted ||
        (await store?.listActive(now))?.some((c) => c.provider === "omp" && c.scope)
      ) {
        await store?.observeOmpQuota(reports, now, monthly, cutoffPct);
        if (await this.retire(handle, agent, job)) {
          await reportRecoveryRejection(this.reporter, paseo, agent, job, "OMP Ultra monthly quota or cooldown blocks auto-resume.");
        }
        return null;
      }
    }
    if (!rawMeta?.[AUTO_RESUME_METADATA_KEY] && rawMeta?.[LEGACY_AUTO_RESUME_METADATA_KEY]) {
      await handle
        .setMetadata({
          [AUTO_RESUME_METADATA_KEY]: job as unknown as JsonValue,
          [LEGACY_AUTO_RESUME_METADATA_KEY]: null,
        })
        .catch(() => {});
    }
    await this.track(agent, job);
    return job;
  }

  private async reconcile(agentId: string, paseo: Paseo): Promise<void> {
    await this.serialize(agentId, async () => {
      const handle = paseo.agents.ref(agentId);
      const snapshot = await refreshForRecovery(handle);
      if (snapshot === undefined) return;
      if (!snapshot) return this.untrackAgent(agentId);
      await this.currentJob(paseo, handle, snapshot);
    });
  }

  async recover(paseo: Paseo): Promise<void> {
    if (this.recovering) return this.recovering;
    const run = (async () => {
      // A missing index already triggers discovery. A reconnect must still read
      // fresh metadata, even when the previous recovery found no pending jobs.
      const scannedOnAttach = await this.ensureAttached(paseo);
      if (!scannedOnAttach) await this.scanActiveAgents(paseo);
      await this.tick(paseo);
    })().finally(() => {
      if (this.recovering === run) this.recovering = undefined;
    });
    this.recovering = run;
    return run;
  }

  async onTurnBefore(agent: PluginHookAgent, paseo: Paseo): Promise<void> {
    await this.ensureAttached(paseo);
    if (
      this.indexed.has(agent.id) ||
      readAgentAutoResumeState((agent.metadata as Record<string, unknown> | null) ?? null)
    ) {
      await this.reconcile(agent.id, paseo);
    }
  }

  async onAgentEnded(agent: PluginHookAgent, paseo: Paseo): Promise<void> {
    await this.ensureAttached(paseo);
    if (
      this.indexed.has(agent.id) ||
      readAgentAutoResumeState((agent.metadata as Record<string, unknown> | null) ?? null)
    ) {
      await this.reconcile(agent.id, paseo);
    }
  }

  async onWorkspaceArchived(workspaceId: string, paseo: Paseo): Promise<void> {
    await this.ensureAttached(paseo);
    for (const entry of [...this.tracked.values()]) {
      if (entry.workspaceId === workspaceId) {
        await this.reconcile(entry.agentId, paseo);
      }
    }
  }

  async cancel(
    input: { agentId: string; jobId: string; replacementAgentId?: string },
    paseo: Paseo,
  ): Promise<{ canceled: boolean }> {
    const key = `${input.agentId}/${input.jobId}`;
    this.canceling.add(key);
    try {
      await this.ensureAttached(paseo, { persistent: false });
      return await this.serialize(input.agentId, async () => {
        const handle = paseo.agents.ref(input.agentId);
        const snapshot = await refreshForRecovery(handle);
        // Transient refresh failure: preserve tracking so a replaced live job is never orphaned (F15).
        if (snapshot === undefined) {
          return { canceled: false };
        }
        if (snapshot === null) {
          await this.untrackAgent(input.agentId);
          return { canceled: false };
        }
        const job = readAgentAutoResumeState(
          (snapshot.metadata as Record<string, unknown> | null | undefined) ?? null,
        );
        if (!job) {
          await this.untrackAgent(input.agentId);
          return { canceled: false };
        }
        // Stale cancel for a replaced job must preserve tracking of the newer live job.
        if (job.jobId !== input.jobId) {
          await this.track(snapshot, job);
          return { canceled: false };
        }
        const nowIso = new Date(this.nowMs()).toISOString();
        await handle.setMetadata({
          [AUTO_RESUME_METADATA_KEY]: null,
          [LEGACY_AUTO_RESUME_METADATA_KEY]: null,
          [DISMISSED_STOP_METADATA_KEY]: {
            at: nowIso,
            stoppedAt: job.stoppedAt,
            turnId: job.stopTurnId ?? null,
            message: job.reasonMessage.slice(0, 600),
            provider: job.provider,
            model: job.model,
            ...(input.replacementAgentId ? { replacementAgentId: input.replacementAgentId } : {}),
          },
          [LEGACY_DISMISSED_STOP_METADATA_KEY]: null,
        });
        await this.untrackAgent(input.agentId);
        return { canceled: true };
      });
    } finally {
      this.canceling.delete(key);
    }
  }

  private resolveProbeProviders(
    snapshot: ResumeAgent,
    config: SmartRouterConfig,
    origin: SessionOrigin,
  ): "all" | string[] {
    if (origin.kind === "routed_active" && config.recovery.routeFailoverEnabled) {
      const candidates = origin.route.candidates
        .filter((c) => c.enabled && !config.providerControls[c.provider]?.paused)
        .map((c) => c.provider);
      return [...new Set([snapshot.provider, ...candidates])];
    }
    if (
      (origin.kind === "direct_native" || origin.kind === "direct_rerouted") &&
      config.recovery.routeFailoverEnabled &&
      (isAntigravityProvider(snapshot.provider) ||
        isAntigravityFamily(snapshot.provider, this.deps?.usageCache?.peekProviderMeta()))
    ) {
      return "all";
    }
    return [snapshot.provider];
  }

  private async runProbeSnapshot(
    paseo: Paseo,
    snapshot: ResumeAgent,
    origin: SessionOrigin,
    forceAntigravity = false,
  ): Promise<ProbedUsageSnapshot> {
    const antigravityProviders = forceAntigravity
      ? [snapshot.provider]
      : this.resolveProbeProviders(snapshot, this.getConfig(), origin);
    const options = {
      forceRefresh: true,
      forceAntigravity,
      antigravityProviders,
    };
    if (this.deps?.probeUsage) {
      const reports = await this.deps.probeUsage(paseo, options).catch(() => []);
      return {
        reports,
        fetchedAtMs: null,
        slotAccountIds: this.deps?.usageCache?.peekUsageSnapshot().slotAccountIds ?? new Map(),
      };
    }
    if (this.deps?.usageCache) {
      const reports = await this.deps.usageCache.refreshUsage(paseo, options).catch(() => []);
      const snap = this.deps.usageCache.peekUsageSnapshot();
      return {
        reports,
        fetchedAtMs: snap.fetchedAtMs > 0 ? snap.fetchedAtMs : null,
        revision: snap.revision,
        slotAccountIds: snap.slotAccountIds,
      };
    }
    return { reports: [], fetchedAtMs: null, slotAccountIds: new Map() };
  }

  private async runHandoff(
    paseo: Paseo,
    params: BotHandoffParams,
    canSend: () => Promise<boolean>,
  ): Promise<BotHandoffResult> {
    if (this.deps?.handoffToBot) {
      return this.deps.handoffToBot(paseo, params, canSend);
    }
    const config = this.getConfig();
    const ownerRule = findMatchingBotRule({
      cwd: params.cwd,
      agentTitle: params.title,
      rules: config.botHandoff.botRules,
    });
    return deliverPromptToOwningBot({
      paseo,
      sourceAgentId: params.agentId,
      cwd: params.cwd,
      parentAgentId: params.parentAgentId,
      parentServerId: params.parentServerId,
      reportToChatId: params.reportToChatId,
      preferredBotMatch: ownerRule?.botMatch ?? null,
      prompt: formatBotHandoffPrompt(params, config.botHandoff.handoffGuidance),
      messageId: `smart-router:bot-handoff:${params.jobId}`,
      canSend,
      abortedMessage: "这次限额等待已结束",
    });
  }

  private async canDelegate(paseo: Paseo, agentId: string, jobId: string): Promise<boolean> {
    if (!this.isRecoveryActive() || this.canceling.has(`${agentId}/${jobId}`)) return false;
    const handle = paseo.agents.ref(agentId);
    const snapshot = await refreshForRecovery(handle);
    if (!snapshot || isEnded(snapshot)) return false;
    if (isHiddenHelperAgent(snapshot) || residentBot(snapshot)) return false;
    const job = readAgentAutoResumeState(
      (snapshot.metadata as Record<string, unknown> | null | undefined) ?? null,
    );
    return (
      job?.jobId === jobId &&
      job.mode === "delegated" &&
      !snapshot.activeTurn &&
      snapshot.status !== "running" &&
      snapshot.status !== "initializing"
    );
  }

  private async tryInRouteAutoFailover(params: {
    paseo: Paseo;
    handle: AgentHandle;
    snapshot: ResumeAgent;
    model: string | null;
    origin?: Extract<SessionOrigin, { kind: "routed_active" }>;
    usageSnap?: ProbedUsageSnapshot;
    waitMs: number;
    reasonText: string;
    stillStopped?: () => Promise<boolean>;
  }): Promise<{ switched: boolean; staleDecision?: boolean }> {
    const startConfigVersion = this.configVersion;
    const initialConfig = this.getConfig();
    if (!initialConfig.recovery.routeFailoverEnabled) return { switched: false };

    const resolvedOrigin =
      params.origin ??
      classifySessionOrigin(
        (params.snapshot.metadata as Record<string, unknown> | null) ?? null,
        initialConfig.routes,
      );
    if (resolvedOrigin.kind !== "routed_active") return { switched: false };
    // Mutual exclusion: direct same-family rerouted sessions never enter cross-family route failover.
    if (
      classifySessionOrigin(
        (params.snapshot.metadata as Record<string, unknown> | null) ?? null,
        initialConfig.routes,
      ).kind !== "routed_active"
    ) {
      return { switched: false };
    }
    const usageSnap: ProbedUsageSnapshot = params.usageSnap ?? {
      reports: [],
      fetchedAtMs: null,
      slotAccountIds: new Map(),
    };
    const stillStopped = params.stillStopped ?? (async () => true);

    const { route: initialRoute, routeMeta } = resolvedOrigin;
    const evalNowMs = this.nowMs();
    if (hasExceededRecoverySwitchBudget(params.snapshot.metadata, evalNowMs)) {
      return { switched: false };
    }

    if (this.deps?.usageCache) {
      const creditsProviders = Object.entries(initialConfig.providerControls)
        .filter(([, ctrl]) => ctrl?.allowCreditsBurn === true || ctrl?.creditsKind === "expiring_free")
        .map(([id]) => id);
      await this.deps.usageCache
        .refreshDefaultHomeApiKeys({ creditsProviders })
        .catch(() => {});
    }

    const hostProviders = this.deps?.usageCache
      ? await this.deps.usageCache.getHostProviders(params.paseo)
      : {
          availableProviders: new Set<string>(),
          disabledProviders: new Set<string>(),
          catalog: [],
          snapshotLoaded: false,
          catalogSource: "empty" as const,
        };
    const [
      providerMeta,
      prevFastOn,
      prevFastOnByProvider,
      knownProtectedProviders,
      knownCreditsProviders,
      cooldowns,
    ] = await Promise.all([
      this.deps?.usageCache ? this.deps.usageCache.getProviderMeta() : Promise.resolve([]),
      this.deps?.usageCache
        ? this.deps.usageCache.getCodexFastPrevState()
        : Promise.resolve(undefined),
      this.deps?.usageCache
        ? this.deps.usageCache.getCodexFastPrevStateByProvider()
        : Promise.resolve({} as Record<string, boolean>),
      this.deps?.usageCache
        ? this.deps.usageCache.getKnownProtectedProviders()
        : Promise.resolve(new Set<string>()),
      this.deps?.usageCache
        ? this.deps.usageCache.getKnownCreditsProviders()
        : Promise.resolve(new Set<string>()),
      this.deps?.cooldownStore
        ? this.deps.cooldownStore.listActive(this.nowMs())
        : Promise.resolve([]),
    ]);

    // Re-check live config & live session after async probes so mid-probe policy edits (such as
    // switching a route to `wait_only`, removing a candidate, or disabling a family) or manual
    // permission downgrades cannot be bypassed by stale snapshots (F9).
    if (!this.isRecoveryActive()) return { switched: false };
    const config = this.getConfig();
    if (!config.recovery.routeFailoverEnabled) {
      return { switched: false, staleDecision: true };
    }
    const freshSnapshot =
      typeof params.handle.refresh === "function"
        ? await refreshForRecovery(params.handle)
        : params.snapshot;
    if (!freshSnapshot) return { switched: false };
    if (
      freshSnapshot.provider !== params.snapshot.provider ||
      agentModel(freshSnapshot) !== params.model
    ) {
      return { switched: false };
    }
    const liveOrigin = classifySessionOrigin(
      (freshSnapshot.metadata as Record<string, unknown> | null) ?? null,
      config.routes,
    );
    if (liveOrigin.kind !== "routed_active" || liveOrigin.route.id !== initialRoute.id) {
      return { switched: false, staleDecision: true };
    }
    const route = liveOrigin.route;
    if (resolveEffectiveRouteWaitPolicy(route, config.recovery).kind === "wait_only") {
      return { switched: false, staleDecision: true };
    }

    const recentSwitches = listRecentRecoverySwitches(freshSnapshot.metadata, this.nowMs());
    const excludeCandidates: Array<{ provider: string; model?: string | null }> = [
      { provider: freshSnapshot.provider, model: params.model },
      ...recentSwitches.map((sw) => ({ provider: sw.fromProvider, model: sw.fromModel })),
    ];

    const sourceFamily = resolveProviderBaseFamily(freshSnapshot.provider, providerMeta);
    const providerMetaUnavailable = this.deps?.usageCache?.peekProviderMetaUnavailable() ?? false;
    const hadCyberPolicyFailover = hasPolicyFailoverHistory(freshSnapshot.metadata);
    if (hadCyberPolicyFailover) {
      for (const cand of route.candidates) {
        if (isOpenAiTarget(cand.provider, cand.model, providerMeta, providerMetaUnavailable)) {
          excludeCandidates.push({ provider: cand.provider, model: cand.model });
        }
      }
    }

    // Exclude sibling slots sharing the exact same underlying account identity.
    const sourceMeta = providerMeta.find((m) => m.id === freshSnapshot.provider);
    const sourceReport = usageSnap.reports.find((r) =>
      matchesUsage(r, freshSnapshot.provider, agentModel(freshSnapshot)),
    );
    const sourceAcctId =
      usageSnap.slotAccountIds.get(freshSnapshot.provider) ??
      this.deps?.usageCache?.getSlotResolvedAccountId(freshSnapshot.provider) ??
      null;
    const sourceAcctLabel = (sourceReport?.accountLabel ?? sourceMeta?.accountLabel ?? "")
      .trim()
      .toLowerCase();
    if (sourceFamily !== "other" && (sourceAcctId || sourceAcctLabel)) {
      for (const m of providerMeta) {
        if (m.id === freshSnapshot.provider || m.baseFamily !== sourceFamily) continue;
        const siblingAcctId =
          usageSnap.slotAccountIds.get(m.id) ??
          this.deps?.usageCache?.getSlotResolvedAccountId(m.id) ??
          null;
        const siblingReport = usageSnap.reports.find((r) => r.sourceId === m.id);
        const siblingAcctLabel = (siblingReport?.accountLabel ?? m.accountLabel ?? "")
          .trim()
          .toLowerCase();
        const sameId =
          Boolean(sourceAcctId && siblingAcctId) &&
          sourceAcctId!.toLowerCase() === siblingAcctId!.toLowerCase();
        const sameEmail =
          (!sourceAcctId || !siblingAcctId) &&
          Boolean(sourceAcctLabel && siblingAcctLabel) &&
          sourceAcctLabel === siblingAcctLabel;
        if (sameId || sameEmail) {
          excludeCandidates.push({ provider: m.id });
        }
      }
    }

    const strictPolicy = { ...config.policy, excludeFreePlans: true };
    const maxAttempts = Math.max(1, route.candidates.length);
    const anyCatalogListsModels = hostProviders.catalog.some((c) => c.models.length > 0);

    for (let i = 0; i < maxAttempts; i += 1) {
      const iterNowMs = this.nowMs();
      const failoverCreditsBurnStale =
        usageSnap.fetchedAtMs !== null
          ? iterNowMs - usageSnap.fetchedAtMs > CREDITS_BURN_FRESH_TTL_MS
          : undefined;

      const inRouteNoCreditsBurn = hasNoCreditsBurnOptOut(params.snapshot.metadata, params.snapshot.labels) ||
        hasNoCreditsBurnOptOut(freshSnapshot.metadata, freshSnapshot.labels);
      const inRouteRevoked = this.deps?.usageCache?.peekRevokedCreditsBurnProviders();
      const inRouteSessionKind = classifyCodexFastSessionKind({
        parentAgentId: (freshSnapshot as { parentAgentId?: string | null }).parentAgentId,
        internal: (freshSnapshot as { internal?: boolean }).internal,
        background: (freshSnapshot as { background?: boolean }).background,
        metadata: freshSnapshot.metadata as Record<string, unknown> | null | undefined,
        labels: freshSnapshot.labels,
      });
      const inRouteLiveTier =
        typeof freshSnapshot.options?.service_tier === "string" &&
        freshSnapshot.options.service_tier.trim().length > 0
          ? freshSnapshot.options.service_tier.trim()
          : null;
      const inRouteManaged = parseCodexFastManagedMetadata(
        freshSnapshot.metadata?.[CODEX_FAST_MANAGED_METADATA_KEY],
      );
      const inRoutePinnedTier =
        inRouteLiveTier !== null &&
        (freshSnapshot.metadata?.[CODEX_FAST_PINNED_METADATA_KEY] === true ||
          !inRouteManaged ||
          inRouteManaged.provider !== freshSnapshot.provider ||
          inRouteManaged.serviceTier !== inRouteLiveTier)
          ? inRouteLiveTier
          : null;
      const inRouteDeclaredAtMs = parseStrictIsoTzMs(strictPolicy.codexFast.earlyResetDeclaredAt);
      const inRouteReboundedByProvider =
        this.deps?.usageCache?.peekReboundedProvidersAfter(inRouteDeclaredAtMs);
      const resolved = resolveHostRoute({
        catalog: hostProviders.catalog,
        route,
        policy: strictPolicy,
        reports: usageSnap.reports,
        availableProviders: hostProviders.snapshotLoaded ? hostProviders.availableProviders : null,
        disabledProviders: hostProviders.disabledProviders,
        disabledFamilies: config.cluster.disabledFamilies,
        providerControls: inRouteNoCreditsBurn
          ? stripCreditsBurnFromControls(config.providerControls, {
              nowMs: iterNowMs,
              getAccountKey: (id) => this.deps?.usageCache?.getStableAccountKey(id) ?? null,
              revokedProviders: inRouteRevoked,
            })
          : config.providerControls,
        providerMeta,
        providerMetaUnavailable,
        knownProtectedProviders,
        knownCreditsProviders,
        cooldowns,
        providerStatuses: this.deps?.providerStatus?.peekFreshStatuses(iterNowMs),
        preferSameFamily: resolveModelFamily(freshSnapshot.provider, params.model, providerMeta),
        forbidMetered: true,
        nowMs: iterNowMs,
        codexFastPrevState: prevFastOn,
        codexFastPrevStateByProvider: prevFastOnByProvider,
        excludeCandidates,
        requireHealthy: true,
        creditsBurnStale: failoverCreditsBurnStale,
        creditsBurnFreshTtlMs: CREDITS_BURN_FRESH_TTL_MS,
        strictNoCreditsBurn: inRouteNoCreditsBurn,
        getAccountKey: (id) => this.deps?.usageCache?.getStableAccountKey(id) ?? null,
        revokedCreditsProviders: inRouteRevoked,
        sessionKind: inRouteSessionKind,
        callerPinnedServiceTier: inRoutePinnedTier,
        reboundedAfterDeclaredAtByProvider: inRouteReboundedByProvider,
      });

      if (!resolved.ok) return { switched: false };
      const { winner } = resolved;
      const winnerEval = resolved.evaluations.find(
        (e) => e.candidate.provider === winner.provider && e.candidate.model === winner.model,
      );
      const rejectAndContinue = () => {
        excludeCandidates.push({ provider: winner.provider, model: winner.model });
      };

      const selected = await verifyStrictSlotAdmission(
        freshSnapshot, winner, this.deps, { required: inRouteNoCreditsBurn },
      );
      if (!selected.admitted) {
        rejectAndContinue();
        continue;
      }
      const targetCatalog = hostProviders.catalog.find((c) => c.id === winner.provider);
      // Verify model catalog support whenever snapshot catalogs are available; never submit an
      // unverified empty-catalog target ahead of a verified healthy candidate (F16).
      if (hostProviders.catalogSource === "snapshot") {
        if (!targetCatalog || !targetCatalog.available || targetCatalog.disabled) {
          rejectAndContinue();
          continue;
        }
        if (targetCatalog.models.length === 0) {
          if (anyCatalogListsModels) {
            rejectAndContinue();
            continue;
          }
        } else if (!targetCatalog.models.some((m) => m.id === winner.model)) {
          rejectAndContinue();
          continue;
        }
      }

      const safeMode = resolveProviderSwitchMode({
        source: {
          ...freshSnapshot,
          currentModeId: freshSnapshot.currentModeId ?? routeMeta.modeId,
        },
        guardEnabled: config.policy.nativeUnattendedModeGuard,
        nowMs: iterNowMs,
        targetProviderOptions: winner.providerOptions,
        targetProvider: winner.provider,
        targetCandidateModeId: winner.modeId,
        targetProviderModes: targetCatalog?.modes,
        providerMeta,
      });
      if (!safeMode) {
        rejectAndContinue();
        continue;
      }
      if (
        targetCatalog &&
        targetCatalog.modes.length > 0 &&
        (!safeMode.modeId || !targetCatalog.modes.some((m) => m.id === safeMode.modeId))
      ) {
        rejectAndContinue();
        continue;
      }

      const supportedThinking = lookupModelThinkingOptionIds(
        hostProviders.catalog,
        winner.provider,
        winner.model,
      );
      const resolvedThinking = resolveEffectiveThinkingOption({
        requestedThinkingOptionId: null,
        winnerDefaultThinkingOptionId: winner.thinkingOptionId,
        supportedThinkingOptionIds: supportedThinking,
      });

      const mergedOptions: Record<string, unknown> = {
        ...winner.providerOptions,
        ...(safeMode.extraProviderOptions ?? {}),
      };
      let inRouteCodexFast = winner.codexFast;
      if (
        !inRoutePinnedTier &&
        strictPolicy.codexFast.enabled &&
        isCodexFamily(winner.provider, providerMeta) &&
        inRouteCodexFast !== null &&
        (resolvedThinking.thinkingOptionId ?? null) !== (winner.thinkingOptionId ?? null)
      ) {
        const winnerReports = usageSnap.reports.filter((r) => r.sourceId === winner.provider);
        inRouteCodexFast = evaluateCodexFastDecision({
          policy: strictPolicy.codexFast,
          routingPolicy: strictPolicy,
          report: winnerReports.length === 1 ? winnerReports[0] : undefined,
          nowMs: iterNowMs,
          usingCreditsBurn: winnerEval?.usingCreditsBurn === true,
          sessionKind: inRouteSessionKind,
          thinkingOptionId: resolvedThinking.thinkingOptionId ?? null,
          reboundedAfterDeclaredAt: inRouteReboundedByProvider?.get(winner.provider) === true,
        });
        mergedOptions.service_tier = inRouteCodexFast.serviceTier;
      }

      // Pre-commit re-verification AFTER `stillStopped()` so config edits, permission mode
      // downgrades, and credits TTL expiration cannot slip past (F6, F9).
      if (!this.isRecoveryActive() || !(await stillStopped())) {
        return { switched: false };
      }
      const latestCfg = this.getConfig();
      const latestRoute = latestCfg.routes.find((r) => r.id === route.id);
      const latestWinnerFamily = resolveKnownFamilyOrFailClosed(
        winner.provider,
        providerMeta,
        providerMetaUnavailable,
      );
      const candidateStillAllowed = Boolean(
        this.configVersion === startConfigVersion &&
          latestCfg.recovery.routeFailoverEnabled &&
          latestRoute &&
          resolveEffectiveRouteWaitPolicy(latestRoute, latestCfg.recovery).kind !== "wait_only" &&
          latestRoute.candidates.some(
            (c) =>
              c.enabled !== false && c.provider === winner.provider && c.model === winner.model,
          ) &&
          !latestCfg.providerControls[winner.provider]?.paused &&
          (latestCfg.cluster.disabledFamilies.length === 0 ||
            (latestWinnerFamily !== null &&
              !isFamilyDisabled(latestWinnerFamily, latestCfg.cluster.disabledFamilies))),
      );
      if (!candidateStillAllowed) {
        return { switched: false, staleDecision: true };
      }
      let preCommitSnapForInRoute: ResumeAgent = freshSnapshot;
      if (typeof params.handle.refresh === "function") {
        const preCommitSnap = await refreshForRecovery(params.handle);
        if (
          !preCommitSnap ||
          preCommitSnap.provider !== freshSnapshot.provider ||
          agentModel(preCommitSnap) !== params.model ||
          preCommitSnap.currentModeId !== freshSnapshot.currentModeId
        ) {
          return { switched: false, staleDecision: true };
        }
        preCommitSnapForInRoute = preCommitSnap;
      }

      const reserveNowMs = this.nowMs();
      let reservation: { id: string; records: ReturnType<typeof listRecentRecoverySwitches> };
      try {
        reservation = await reserveRecoverySwitch({
          handle: params.handle,
          metadata: freshSnapshot.metadata,
          trigger: "quota_failover",
          fromProvider: freshSnapshot.provider,
          fromModel: params.model,
          toProvider: winner.provider,
          toModel: winner.model,
          nowMs: reserveNowMs,
        });
      } catch {
        return { switched: false };
      }

      // Final pre-commit re-verification AFTER reservation using latest cache revision,
      // cooldowns, and current wall clock so cache invalidation, credits depletion, or cutoff
      // crossings during async reservation cannot slip past (F2, F6).
      const admission = await verifyStrictSlotAdmission(
        freshSnapshot, winner, this.deps, { handle: params.handle, required: inRouteNoCreditsBurn },
      );
      const commitNowMs = this.nowMs();
      const postReserveCfg = this.getConfig();
      const noCreditsBurnInRoute = admission.strict;
      const latestSnap = this.deps?.usageCache?.peekUsageSnapshot();
      const cacheChanged = Boolean(
        latestSnap &&
          usageSnap.revision !== undefined &&
          (latestSnap.revision !== usageSnap.revision ||
            (latestSnap.fetchedAtMs > 0 ? latestSnap.fetchedAtMs : null) !== usageSnap.fetchedAtMs ||
            latestSnap.isExpired),
      );
      const commitReports = cacheChanged && latestSnap ? latestSnap.reports : usageSnap.reports;
      const commitFetchedAtMs = cacheChanged && latestSnap
        ? (latestSnap.fetchedAtMs > 0 ? latestSnap.fetchedAtMs : null)
        : usageSnap.fetchedAtMs;
      const commitMatching = commitReports.filter((r) => matchesUsage(r, winner.provider, winner.model));
      const commitAcctKey =
        this.deps?.usageCache?.getStableAccountKey(winner.provider, winner.model) ?? null;
      const commitAllowBurn = canBurnCreditsForSession(
        postReserveCfg.providerControls[winner.provider],
        noCreditsBurnInRoute,
        {
          nowMs: commitNowMs,
          accountKey: commitAcctKey,
          providerId: winner.provider,
          revokedProviders: this.deps?.usageCache?.peekRevokedCreditsBurnProviders(),
        },
      );
      const commitNeedsGuard =
        Boolean(winnerEval?.usingCreditsBurn) ||
        commitAllowBurn ||
        knownCreditsProviders.has(winner.provider) ||
        commitMatching.some((r) => hasPaidSubscriptionCredits(r));
      let preCommitBlocked =
        !this.isRecoveryActive() ||
        !admission.admitted ||
        this.configVersion !== startConfigVersion ||
        Boolean(
          this.deps?.cooldownStore
            ?.peekActive(commitNowMs)
            .some((c) => appliesToModel(c, winner.provider, winner.model)),
        );
      let inRouteCommitUsingCreditsBurn = Boolean(winnerEval?.usingCreditsBurn);
      if (!preCommitBlocked && commitNeedsGuard) {
        const finalReadiness = evaluateUsageReadiness({
          provider: winner.provider,
          model: winner.model,
          reports: commitReports,
          nowMs: commitNowMs,
          providerMeta,
          weeklyCutoffPct: postReserveCfg.policy.weeklyCutoffPct,
          sessionCutoffPct: postReserveCfg.policy.sessionCutoffPct,
          excludeFreePlans: true,
          enforceStrictRecoveryGuards: true,
          allowCreditsBurn: commitAllowBurn,
          strictNoCreditsBurn: noCreditsBurnInRoute,
          revokedCreditsProviders: this.deps?.usageCache?.peekRevokedCreditsBurnProviders(),
          knownProtectedProviders,
          knownCreditsProviders,
          snapshotFetchedAtMs: commitFetchedAtMs,
          creditsBurnFreshTtlMs: CREDITS_BURN_FRESH_TTL_MS,
        });
        if (finalReadiness.status !== "ready") {
          preCommitBlocked = true;
        } else {
          inRouteCommitUsingCreditsBurn = finalReadiness.usingCreditsBurn === true;
          if (inRouteCommitUsingCreditsBurn) {
            const winnerReport = commitMatching.length === 1 ? commitMatching[0] : undefined;
            const effectiveCredits = winnerReport ? getCodexCreditsRemaining(winnerReport) : null;
            if (
              !commitAllowBurn ||
              effectiveCredits === null ||
              effectiveCredits <= 0 ||
              !isCreditsBurnReportFresh({
                report: winnerReport,
                nowMs: commitNowMs,
                snapshotFetchedAtMs: commitFetchedAtMs,
                freshTtlMs: CREDITS_BURN_FRESH_TTL_MS,
              })
            ) {
              preCommitBlocked = true;
            }
          }
        }
      }
      if (preCommitBlocked) {
        await releaseRecoverySwitchIfUnchanged({
          handle: params.handle,
          switchId: reservation.id,
          expectedFromProvider: freshSnapshot.provider,
        });
        rejectAndContinue();
        continue;
      }

      // Re-verify live user tier ownership and final credits-burn state right before committing (H5).
      const preCommitLiveTierInRoute =
        typeof preCommitSnapForInRoute.options?.service_tier === "string" &&
        preCommitSnapForInRoute.options.service_tier.trim().length > 0
          ? preCommitSnapForInRoute.options.service_tier.trim()
          : null;
      const preCommitManagedInRoute = parseCodexFastManagedMetadata(
        preCommitSnapForInRoute.metadata?.[CODEX_FAST_MANAGED_METADATA_KEY],
      );
      const effectiveInRoutePinnedTier =
        !inRouteCommitUsingCreditsBurn &&
        preCommitLiveTierInRoute !== null &&
        (preCommitSnapForInRoute.metadata?.[CODEX_FAST_PINNED_METADATA_KEY] === true ||
          !preCommitManagedInRoute ||
          preCommitManagedInRoute.provider !== preCommitSnapForInRoute.provider ||
          preCommitManagedInRoute.serviceTier !== preCommitLiveTierInRoute)
          ? preCommitLiveTierInRoute
          : null;
      if (isCodexFamily(winner.provider, providerMeta)) {
        if (effectiveInRoutePinnedTier) {
          mergedOptions.service_tier = effectiveInRoutePinnedTier;
          inRouteCodexFast = null;
        } else if (postReserveCfg.policy.codexFast.enabled) {
          const commitDeclaredAtMs = parseStrictIsoTzMs(
            postReserveCfg.policy.codexFast.earlyResetDeclaredAt,
          );
          inRouteCodexFast = evaluateCodexFastDecision({
            policy: postReserveCfg.policy.codexFast,
            routingPolicy: postReserveCfg.policy,
            report: commitMatching.length === 1 ? commitMatching[0] : undefined,
            nowMs: commitNowMs,
            usingCreditsBurn: inRouteCommitUsingCreditsBurn,
            sessionKind: inRouteSessionKind,
            thinkingOptionId: resolvedThinking.thinkingOptionId ?? null,
            reboundedAfterDeclaredAt:
              this.deps?.usageCache?.hasConfirmedReboundAfter(
                winner.provider,
                commitDeclaredAtMs,
                commitAcctKey,
              ) === true,
          });
          mergedOptions.service_tier = inRouteCodexFast.serviceTier;
        }
      }

      const nowIso = new Date(commitNowMs).toISOString();
      const messageId = `${ROUTE_FAILOVER_MESSAGE_PREFIX}${commitNowMs.toString(36)}-${randomBytes(3).toString("hex")}`;
      const safeReason = sanitizeCooldownReason(params.reasonText);
      const prompt = buildRouteFailoverPrompt({
        routeName: route.name,
        fromProvider: freshSnapshot.provider,
        fromModel: params.model,
        toProvider: winner.provider,
        toModel: winner.model,
        reason: safeReason,
      });

      try {
        await (this.deps?.switchProvider ?? switchAgentProviderInPlace)({
          agentId: freshSnapshot.id,
          provider: winner.provider,
          model: winner.model,
          modeId: safeMode.modeId ?? null,
          thinkingOptionId: resolvedThinking.thinkingOptionId ?? null,
          providerOptions: Object.keys(mergedOptions).length > 0 ? mergedOptions : null,
          text: prompt,
          messageId,
        });
      } catch (error) {
        await releaseRecoverySwitchIfUnchanged({
          handle: params.handle,
          switchId: reservation.id,
          expectedFromProvider: freshSnapshot.provider,
        });
        console.warn("[smart-router:auto-resume] in-route failover failed", freshSnapshot.id, error);
        return { switched: false };
      }

      if (inRouteCodexFast) {
        void this.deps?.usageCache?.rememberCodexFastPace(inRouteCodexFast, winner.provider);
      }

      const waitSummary = Number.isFinite(params.waitMs)
        ? `配额等待 ${Math.round(params.waitMs / 60_000)} 分钟`
        : "配额已耗尽";
      const updatedProvenance = {
        ...routeMeta,
        switches: [
          ...routeMeta.switches,
          {
            at: new Date(reserveNowMs).toISOString(),
            fromProvider: freshSnapshot.provider,
            fromModel: params.model,
            toProvider: winner.provider,
            toModel: winner.model,
            reason: `${waitSummary}，已自动切换至同路由健康候选（${winner.reasonSummary}）`.slice(
              0,
              200,
            ),
            trigger: "quota_failover" as const,
          },
        ].slice(-10),
      };

      await commitRecoverySwitch({
        handle: params.handle,
        switchId: reservation.id,
        fallbackRecords: reservation.records,
        extraPatch: {
          ...safeMode.guardPatch,
          [SMART_ROUTER_ROUTE_METADATA_KEY]: updatedProvenance as unknown as JsonValue,
          [CODEX_CREDITS_TIER_PROVIDER_KEY]:
            inRouteCodexFast?.reason === "credits_burn_no_fast" ? winner.provider : null,
          [CODEX_FAST_MANAGED_METADATA_KEY]:
            inRouteCodexFast && !effectiveInRoutePinnedTier
              ? ({
                  provider: winner.provider,
                  serviceTier: inRouteCodexFast.serviceTier,
                  sessionKind: inRouteSessionKind,
                } as unknown as JsonValue)
              : null,
          [AUTO_RESUME_METADATA_KEY]: null,
          [LEGACY_AUTO_RESUME_METADATA_KEY]: null,
          [LAST_ERROR_METADATA_KEY]: null,
          [ERROR_ACK_AT_METADATA_KEY]: nowIso,
        },
      }).catch((error) => {
        console.warn(
          "[smart-router:auto-resume] failed to persist failover provenance",
          freshSnapshot.id,
          error,
        );
      });
      await this.untrackAgent(freshSnapshot.id);

      void this.deps?.decisionLog?.append({
        at: nowIso,
        kind: "failover",
        routeId: route.id,
        routeName: route.name,
        agentId: freshSnapshot.id,
        agentTitle: freshSnapshot.title ?? null,
        provider: winner.provider,
        model: winner.model,
        thinkingOptionId: resolvedThinking.thinkingOptionId ?? null,
        serviceTier: typeof mergedOptions.service_tier === "string" ? mergedOptions.service_tier : null,
        codexFastReason: inRouteCodexFast?.reason,
        tier: winner.tier,
        reason: "mid_session_failover",
        reasonSummary: `同路由限额自动切模（${winner.reasonSummary}）`,
        quotaSummary: winner.quotaSummary,
        fromProvider: freshSnapshot.provider,
        fromModel: params.model,
      });

      return { switched: true };
    }

    return { switched: false };
  }

  private async tryDirectSameFamilyAutoFailover(params: {
    paseo: Paseo;
    handle: AgentHandle;
    snapshot: ResumeAgent;
    model: string | null;
    usageSnap: ProbedUsageSnapshot;
    reasonText: string;
    stillStopped: () => Promise<boolean>;
  }): Promise<{ switched: boolean; staleDecision?: boolean }> {
    const startConfigVersion = this.configVersion;
    const initialConfig = this.getConfig();
    if (!initialConfig.recovery.routeFailoverEnabled) return { switched: false };

    const currentModel = params.model?.trim() || "";
    if (!currentModel) return { switched: false };

    const evalNowMs = this.nowMs();
    if (hasExceededRecoverySwitchBudget(params.snapshot.metadata, evalNowMs)) {
      return { switched: false };
    }

    if (this.deps?.usageCache) {
      const creditsProviders = Object.entries(initialConfig.providerControls)
        .filter(([, ctrl]) => ctrl?.allowCreditsBurn === true || ctrl?.creditsKind === "expiring_free")
        .map(([id]) => id);
      await this.deps.usageCache
        .refreshDefaultHomeApiKeys({ creditsProviders })
        .catch(() => {});
    }

    const [
      hostProviders,
      providerMeta,
      prevFastOn,
      prevFastOnByProvider,
      knownProtectedProviders,
      knownCreditsProviders,
      cooldowns,
    ] = await Promise.all([
      this.deps?.usageCache
        ? this.deps.usageCache.getHostProviders(params.paseo, { forceRefresh: true })
        : Promise.resolve({
            availableProviders: new Set<string>(),
            disabledProviders: new Set<string>(),
            catalog: [],
            snapshotLoaded: false,
            catalogSource: "empty" as const,
          }),
      this.deps?.usageCache ? this.deps.usageCache.getProviderMeta() : Promise.resolve([]),
      this.deps?.usageCache
        ? this.deps.usageCache.getCodexFastPrevState()
        : Promise.resolve(undefined),
      this.deps?.usageCache
        ? this.deps.usageCache.getCodexFastPrevStateByProvider()
        : Promise.resolve({} as Record<string, boolean>),
      this.deps?.usageCache
        ? this.deps.usageCache.getKnownProtectedProviders()
        : Promise.resolve(new Set<string>()),
      this.deps?.usageCache
        ? this.deps.usageCache.getKnownCreditsProviders()
        : Promise.resolve(new Set<string>()),
      this.deps?.cooldownStore
        ? this.deps.cooldownStore.listActive(this.nowMs())
        : Promise.resolve([]),
    ]);

    if (!this.isRecoveryActive()) return { switched: false };
    const config = this.getConfig();
    if (!config.recovery.routeFailoverEnabled) {
      return { switched: false, staleDecision: true };
    }
    const freshSnapshot =
      typeof params.handle.refresh === "function"
        ? await refreshForRecovery(params.handle)
        : params.snapshot;
    if (!freshSnapshot) return { switched: false };
    if (
      freshSnapshot.provider !== params.snapshot.provider ||
      agentModel(freshSnapshot) !== currentModel
    ) {
      return { switched: false };
    }

    if (!hostProviders.snapshotLoaded || hostProviders.catalogSource !== "snapshot") {
      return { switched: false };
    }

    const providerMetaUnavailable = this.deps?.usageCache?.peekProviderMetaUnavailable() ?? false;
    const metaMap = buildProviderMetaMap(providerMeta);
    const verifiedFamily = resolveVerifiedSameFamily({
      providerId: freshSnapshot.provider,
      metaMap,
      providerMetaUnavailable,
    });
    if (!verifiedFamily || !SAME_FAMILY_DIRECT_FAMILIES.has(verifiedFamily)) {
      return { switched: false };
    }
    if (isFamilyDisabled(verifiedFamily, config.cluster.disabledFamilies)) {
      return { switched: false };
    }

    const sourceMeta = metaMap.get(freshSnapshot.provider) ?? null;
    const sourceReports = params.usageSnap.reports.filter((r) => r.sourceId === freshSnapshot.provider);
    const sourceBilling = resolveProviderBillingMode({
      providerId: freshSnapshot.provider,
      controlBillingMode: config.providerControls[freshSnapshot.provider]?.billingMode,
      meta: sourceMeta,
      matchingReports: sourceReports,
      knownProtectedProviders,
      knownCreditsProviders,
    });
    if (sourceBilling === "metered" || sourceMeta?.hasApiKeyEnv) {
      return { switched: false };
    }

    const recentSwitches = listRecentRecoverySwitches(freshSnapshot.metadata, this.nowMs());
    const hadCyberPolicyFailover = hasPolicyFailoverHistory(freshSnapshot.metadata);
    if (hadCyberPolicyFailover && verifiedFamily === "codex") {
      return { switched: false };
    }

    const recentSourceProviders = new Set<string>(recentSwitches.map((sw) => sw.fromProvider));
    const sameFamilySlotIds = new Set<string>([freshSnapshot.provider]);
    for (const m of providerMeta) {
      const fam = resolveVerifiedSameFamily({
        providerId: m.id,
        metaMap,
        providerMetaUnavailable,
      });
      if (fam === verifiedFamily && m.enabled && !m.hasApiKeyEnv && m.billingMode !== "metered") {
        sameFamilySlotIds.add(m.id);
      }
    }
    for (const availId of hostProviders.availableProviders) {
      const fam = resolveVerifiedSameFamily({
        providerId: availId,
        metaMap,
        providerMetaUnavailable,
      });
      if (fam === verifiedFamily) {
        const m = metaMap.get(availId);
        if (!m || (m.enabled && !m.hasApiKeyEnv && m.billingMode !== "metered")) {
          sameFamilySlotIds.add(availId);
        }
      }
    }

    const supportedModelsByProvider = new Map<string, ReadonlySet<string>>();
    for (const entry of hostProviders.catalog) {
      if (entry.models.length > 0) {
        supportedModelsByProvider.set(entry.id, new Set(entry.models.map((m) => m.id)));
      }
    }

    const reportBySource = new Map<string, NormalizedUsageReport>();
    for (const r of params.usageSnap.reports) {
      if (!reportBySource.has(r.sourceId)) reportBySource.set(r.sourceId, r);
    }
    const getSlotAccountIdentity = (providerId: string): SlotAccountIdentity | null => {
      const accountId =
        params.usageSnap.slotAccountIds.get(providerId) ??
        this.deps?.usageCache?.getSlotResolvedAccountId(providerId) ??
        null;
      const accountLabel =
        reportBySource.get(providerId)?.accountLabel ?? metaMap.get(providerId)?.accountLabel ?? null;
      return accountId || accountLabel ? { accountId, accountLabel } : null;
    };

    const postProbeNowMs = this.nowMs();
    const creditsBurnStale =
      params.usageSnap.fetchedAtMs !== null
        ? postProbeNowMs - params.usageSnap.fetchedAtMs > CREDITS_BURN_FRESH_TTL_MS
        : undefined;

    const directFailoverNoCreditsBurn = hasNoCreditsBurnOptOut(params.snapshot.metadata, params.snapshot.labels) ||
      hasNoCreditsBurnOptOut(freshSnapshot.metadata, freshSnapshot.labels);
    const directFailoverAccountKey = (id: string): string | null =>
      this.deps?.usageCache?.getStableAccountKey(id, currentModel) ?? null;
    const directFailoverRevoked = this.deps?.usageCache?.peekRevokedCreditsBurnProviders();
    const directFailoverDeclaredAtMs = parseStrictIsoTzMs(
      config.policy.codexFast.earlyResetDeclaredAt,
    );
    const directFailoverReboundedByProvider =
      this.deps?.usageCache?.peekReboundedProvidersAfter(directFailoverDeclaredAtMs);
    const evaluated = evaluateSameFamilySlots({
      baseFamily: verifiedFamily,
      slotIds: Array.from(sameFamilySlotIds),
      model: currentModel,
      routes: config.routes,
      policy: { ...config.policy, excludeFreePlans: true },
      reports: params.usageSnap.reports,
      availableProviders: hostProviders.availableProviders,
      disabledProviders: hostProviders.disabledProviders,
      disabledFamilies: config.cluster.disabledFamilies,
      providerControls: directFailoverNoCreditsBurn
        ? stripCreditsBurnFromControls(config.providerControls, {
            nowMs: postProbeNowMs,
            getAccountKey: directFailoverAccountKey,
            revokedProviders: directFailoverRevoked,
          })
        : config.providerControls,
      providerMeta: metaMap,
      providerMetaUnavailable,
      knownProtectedProviders,
      knownCreditsProviders,
      cooldowns,
      nowMs: postProbeNowMs,
      enforceFreeBan: true,
      creditsBurnStale,
      creditsBurnFreshTtlMs: CREDITS_BURN_FRESH_TTL_MS,
      strictNoCreditsBurn: directFailoverNoCreditsBurn,
      getAccountKey: directFailoverAccountKey,
      revokedCreditsProviders: directFailoverRevoked,
      reboundedAfterDeclaredAtByProvider: directFailoverReboundedByProvider,
    });

    const eligible = filterEligibleSameFamilyTargets({
      evaluated,
      baseFamily: verifiedFamily,
      reports: params.usageSnap.reports,
      metaMap,
      providerMetaUnavailable,
      cooldowns,
      nowMs: postProbeNowMs,
      requestedProvider: freshSnapshot.provider,
      requestedModel: currentModel,
      supportedModelsByProvider,
      requireModelCompatibility: true,
      getSlotAccountIdentity,
      creditsBurnStale,
      creditsBurnFreshTtlMs: CREDITS_BURN_FRESH_TTL_MS,
    }).filter((slot) => !recentSourceProviders.has(slot.provider));

    const sourceThinking = (freshSnapshot as { thinkingOptionId?: string | null }).thinkingOptionId ?? null;
    const sourceCatalog = hostProviders.catalog.find((c) => c.id === freshSnapshot.provider);
    const sourceHasModes = sourceCatalog ? sourceCatalog.modes.length > 0 : true;
    const sourceMode = freshSnapshot.currentModeId?.trim() || (sourceHasModes ? null : "default");

    for (const candidate of eligible) {
      const selected = await verifyStrictSlotAdmission(
        freshSnapshot, { provider: candidate.provider, model: currentModel }, this.deps,
        { required: directFailoverNoCreditsBurn },
      );
      if (!selected.admitted) continue;
      const targetCatalog = hostProviders.catalog.find((c) => c.id === candidate.provider);
      if (!targetCatalog?.available || targetCatalog.disabled) continue;
      if (!targetCatalog.models.some((m) => m.id === currentModel)) continue;

      if (
        targetCatalog.modes.length > 0 &&
        !sourceMode &&
        !(config.policy.nativeUnattendedModeGuard && shouldGuardDispatch(freshSnapshot))
      ) {
        continue;
      }

      const iterNowMs = this.nowMs();
      const safeMode = resolveProviderSwitchMode({
        source: sourceMode ? { ...freshSnapshot, currentModeId: sourceMode } : freshSnapshot,
        guardEnabled: config.policy.nativeUnattendedModeGuard,
        nowMs: iterNowMs,
        targetProvider: candidate.provider,
        targetProviderModes: targetCatalog.modes,
        providerMeta,
      });
      if (!safeMode) continue;
      if (
        targetCatalog.modes.length > 0 &&
        (!safeMode.modeId || !targetCatalog.modes.some((m) => m.id === safeMode.modeId))
      ) {
        continue;
      }

      const supportedThinking = lookupModelThinkingOptionIds(
        hostProviders.catalog,
        candidate.provider,
        currentModel,
      );
      const resolvedThinking = resolveEffectiveThinkingOption({
        requestedThinkingOptionId: sourceThinking,
        winnerDefaultThinkingOptionId: null,
        supportedThinkingOptionIds: supportedThinking,
      });

      const mergedOptions: Record<string, unknown> = { ...(safeMode.extraProviderOptions ?? {}) };
      const resolveDirectUserOwnedTier = (
        snap: ResumeAgent,
        isBurning: boolean,
      ): string | null => {
        if (isBurning) return null;
        const liveTier =
          typeof snap.options?.service_tier === "string" && snap.options.service_tier.trim().length > 0
            ? snap.options.service_tier.trim()
            : null;
        if (liveTier === null) return null;
        if (snap.metadata?.[CODEX_FAST_PINNED_METADATA_KEY] === true) return liveTier;
        const managed = parseCodexFastManagedMetadata(
          snap.metadata?.[CODEX_FAST_MANAGED_METADATA_KEY],
        );
        // Unmanaged direct launches with a service_tier (caller pins) or sessions whose live tier
        // differs from what Smart Router last set (manual edits) stay user-owned (H5).
        if (!managed || managed.provider !== snap.provider || managed.serviceTier !== liveTier) {
          return liveTier;
        }
        return null;
      };
      let directPinnedTier = resolveDirectUserOwnedTier(
        freshSnapshot,
        candidate.evaluation.usingCreditsBurn === true,
      );
      const directSessionKind = classifyCodexFastSessionKind({
        parentAgentId: (freshSnapshot as { parentAgentId?: string | null }).parentAgentId,
        internal: (freshSnapshot as { internal?: boolean }).internal,
        background: (freshSnapshot as { background?: boolean }).background,
        metadata: freshSnapshot.metadata as Record<string, unknown> | null | undefined,
        labels: freshSnapshot.labels,
      });
      const directDeclaredAtMs = parseStrictIsoTzMs(config.policy.codexFast.earlyResetDeclaredAt);
      let codexFast = null;
      if (verifiedFamily === "codex" && directPinnedTier) {
        mergedOptions.service_tier = directPinnedTier;
      } else if (verifiedFamily === "codex" && config.policy.codexFast.enabled) {
        const targetReports = params.usageSnap.reports.filter((r) => r.sourceId === candidate.provider);
        codexFast = evaluateCodexFastDecision({
          policy: config.policy.codexFast,
          routingPolicy: config.policy,
          report: targetReports.length === 1 ? targetReports[0] : undefined,
          nowMs: iterNowMs,
          usingCreditsBurn: candidate.evaluation.usingCreditsBurn,
          sessionKind: directSessionKind,
          thinkingOptionId: resolvedThinking.thinkingOptionId ?? null,
          reboundedAfterDeclaredAt:
            this.deps?.usageCache?.hasConfirmedReboundAfter(
              candidate.provider,
              directDeclaredAtMs,
              directFailoverAccountKey(candidate.provider),
            ) === true,
          prevFastOn:
            prevFastOnByProvider[candidate.provider] ??
            (candidate.provider === "codex" ? prevFastOn : undefined),
        });
        mergedOptions.service_tier = codexFast.serviceTier;
      }

      if (!this.isRecoveryActive() || !(await params.stillStopped())) {
        return { switched: false };
      }
      const latestCfg = this.getConfig();
      if (
        this.configVersion !== startConfigVersion ||
        !latestCfg.recovery.routeFailoverEnabled ||
        latestCfg.providerControls[candidate.provider]?.paused ||
        isFamilyDisabled(verifiedFamily, latestCfg.cluster.disabledFamilies)
      ) {
        return { switched: false, staleDecision: true };
      }
      let preCommitDirectSnap: ResumeAgent = freshSnapshot;
      if (typeof params.handle.refresh === "function") {
        const preCommitSnap = await refreshForRecovery(params.handle);
        if (
          !preCommitSnap ||
          preCommitSnap.provider !== freshSnapshot.provider ||
          agentModel(preCommitSnap) !== currentModel ||
          preCommitSnap.currentModeId !== freshSnapshot.currentModeId
        ) {
          return { switched: false, staleDecision: true };
        }
        preCommitDirectSnap = preCommitSnap;
      }

      const reserveNowMs = this.nowMs();
      let reservation: { id: string; records: ReturnType<typeof listRecentRecoverySwitches> };
      try {
        reservation = await reserveRecoverySwitch({
          handle: params.handle,
          metadata: freshSnapshot.metadata,
          trigger: "direct_same_family_failover",
          fromProvider: freshSnapshot.provider,
          fromModel: currentModel,
          toProvider: candidate.provider,
          toModel: currentModel,
          nowMs: reserveNowMs,
        });
      } catch {
        return { switched: false };
      }

      const admission = await verifyStrictSlotAdmission(
        freshSnapshot, { provider: candidate.provider, model: currentModel }, this.deps,
        { handle: params.handle, required: directFailoverNoCreditsBurn },
      );
      const commitNowMs = this.nowMs();
      const postReserveCfg = this.getConfig();
      const noCreditsBurnDirect = admission.strict;
      const latestSnap = this.deps?.usageCache?.peekUsageSnapshot();
      const cacheChanged = Boolean(
        latestSnap &&
          params.usageSnap.revision !== undefined &&
          (latestSnap.revision !== params.usageSnap.revision ||
            (latestSnap.fetchedAtMs > 0 ? latestSnap.fetchedAtMs : null) !==
              params.usageSnap.fetchedAtMs ||
            latestSnap.isExpired),
      );
      const commitReports = cacheChanged && latestSnap ? latestSnap.reports : params.usageSnap.reports;
      const commitFetchedAtMs = cacheChanged && latestSnap
        ? (latestSnap.fetchedAtMs > 0 ? latestSnap.fetchedAtMs : null)
        : params.usageSnap.fetchedAtMs;
      const commitMatching = commitReports.filter((r) => matchesUsage(r, candidate.provider, currentModel));
      const commitDirectAcctKey =
        this.deps?.usageCache?.getStableAccountKey(candidate.provider, currentModel) ?? null;
      const commitAllowBurn = canBurnCreditsForSession(
        postReserveCfg.providerControls[candidate.provider],
        noCreditsBurnDirect,
        {
          nowMs: commitNowMs,
          accountKey: commitDirectAcctKey,
          providerId: candidate.provider,
          revokedProviders: this.deps?.usageCache?.peekRevokedCreditsBurnProviders(),
        },
      );
      const commitNeedsGuard =
        Boolean(candidate.evaluation.usingCreditsBurn) ||
        commitAllowBurn ||
        knownCreditsProviders.has(candidate.provider) ||
        commitMatching.some((r) => hasPaidSubscriptionCredits(r));
      let preCommitBlocked =
        !this.isRecoveryActive() ||
        !admission.admitted ||
        this.configVersion !== startConfigVersion ||
        Boolean(
          this.deps?.cooldownStore
            ?.peekActive(commitNowMs)
            .some((c) => appliesToModel(c, candidate.provider, currentModel)),
        );
      let directCommitUsingCreditsBurn = Boolean(candidate.evaluation.usingCreditsBurn);
      if (!preCommitBlocked && commitNeedsGuard) {
        const finalReadiness = evaluateUsageReadiness({
          provider: candidate.provider,
          model: currentModel,
          reports: commitReports,
          nowMs: commitNowMs,
          providerMeta,
          weeklyCutoffPct: postReserveCfg.policy.weeklyCutoffPct,
          sessionCutoffPct: postReserveCfg.policy.sessionCutoffPct,
          excludeFreePlans: true,
          enforceStrictRecoveryGuards: true,
          allowCreditsBurn: commitAllowBurn,
          strictNoCreditsBurn: noCreditsBurnDirect,
          revokedCreditsProviders: this.deps?.usageCache?.peekRevokedCreditsBurnProviders(),
          knownProtectedProviders,
          knownCreditsProviders,
          snapshotFetchedAtMs: commitFetchedAtMs,
          creditsBurnFreshTtlMs: CREDITS_BURN_FRESH_TTL_MS,
        });
        if (finalReadiness.status !== "ready") {
          preCommitBlocked = true;
        } else {
          directCommitUsingCreditsBurn = finalReadiness.usingCreditsBurn === true;
          if (directCommitUsingCreditsBurn) {
            const targetReport = commitMatching.length === 1 ? commitMatching[0] : undefined;
            const effectiveCredits = targetReport ? getCodexCreditsRemaining(targetReport) : null;
            if (
              !commitAllowBurn ||
              effectiveCredits === null ||
              effectiveCredits <= 0 ||
              !isCreditsBurnReportFresh({
                report: targetReport,
                nowMs: commitNowMs,
                snapshotFetchedAtMs: commitFetchedAtMs,
                freshTtlMs: CREDITS_BURN_FRESH_TTL_MS,
              })
            ) {
              preCommitBlocked = true;
            }
          }
        }
      }
      if (preCommitBlocked) {
        await releaseRecoverySwitchIfUnchanged({
          handle: params.handle,
          switchId: reservation.id,
          expectedFromProvider: freshSnapshot.provider,
        });
        continue;
      }

      // Re-evaluate tier ownership and credits-burn state right before committing switch (H5).
      directPinnedTier = resolveDirectUserOwnedTier(
        preCommitDirectSnap,
        directCommitUsingCreditsBurn,
      );
      if (verifiedFamily === "codex") {
        if (directPinnedTier) {
          mergedOptions.service_tier = directPinnedTier;
          codexFast = null;
        } else if (postReserveCfg.policy.codexFast.enabled) {
          const commitDeclaredAtMs = parseStrictIsoTzMs(
            postReserveCfg.policy.codexFast.earlyResetDeclaredAt,
          );
          codexFast = evaluateCodexFastDecision({
            policy: postReserveCfg.policy.codexFast,
            routingPolicy: postReserveCfg.policy,
            report: commitMatching.length === 1 ? commitMatching[0] : undefined,
            nowMs: commitNowMs,
            usingCreditsBurn: directCommitUsingCreditsBurn,
            sessionKind: directSessionKind,
            thinkingOptionId: resolvedThinking.thinkingOptionId ?? null,
            reboundedAfterDeclaredAt:
              this.deps?.usageCache?.hasConfirmedReboundAfter(
                candidate.provider,
                commitDeclaredAtMs,
                commitDirectAcctKey,
              ) === true,
            prevFastOn:
              prevFastOnByProvider[candidate.provider] ??
              (candidate.provider === "codex" ? prevFastOn : undefined),
          });
          mergedOptions.service_tier = codexFast.serviceTier;
        }
      }

      const nowIso = new Date(commitNowMs).toISOString();
      const messageId = `${ROUTE_FAILOVER_MESSAGE_PREFIX}${commitNowMs.toString(36)}-${randomBytes(3).toString("hex")}`;
      const safeReason = sanitizeCooldownReason(params.reasonText);
      const prompt = buildDirectSameFamilyFailoverPrompt({
        fromProvider: freshSnapshot.provider,
        fromModel: currentModel,
        toProvider: candidate.provider,
        toModel: currentModel,
        reason: safeReason,
      });

      try {
        await (this.deps?.switchProvider ?? switchAgentProviderInPlace)({
          agentId: freshSnapshot.id,
          provider: candidate.provider,
          model: currentModel,
          modeId: safeMode.modeId ?? null,
          thinkingOptionId: resolvedThinking.thinkingOptionId ?? null,
          providerOptions: Object.keys(mergedOptions).length > 0 ? mergedOptions : null,
          text: prompt,
          messageId,
        });
      } catch (error) {
        await releaseRecoverySwitchIfUnchanged({
          handle: params.handle,
          switchId: reservation.id,
          expectedFromProvider: freshSnapshot.provider,
        });
        console.warn(
          "[smart-router:auto-resume] direct same-family failover failed",
          freshSnapshot.id,
          error,
        );
        return { switched: false };
      }

      if (codexFast) {
        void this.deps?.usageCache?.rememberCodexFastPace(codexFast, candidate.provider);
      }

      await commitRecoverySwitch({
        handle: params.handle,
        switchId: reservation.id,
        fallbackRecords: reservation.records,
        extraPatch: {
          ...safeMode.guardPatch,
          [SMART_ROUTER_DIRECT_REROUTE_METADATA_KEY]: {
            fromProvider: freshSnapshot.provider,
            toProvider: candidate.provider,
            reason: safeReason,
            at: nowIso,
          } as unknown as JsonValue,
          [CODEX_CREDITS_TIER_PROVIDER_KEY]:
            codexFast?.reason === "credits_burn_no_fast" ? candidate.provider : null,
          ...(codexFast && !directPinnedTier
            ? {
                [CODEX_FAST_MANAGED_METADATA_KEY]: {
                  provider: candidate.provider,
                  serviceTier: codexFast.serviceTier,
                  sessionKind: directSessionKind,
                } as unknown as JsonValue,
              }
            : {}),
          [AUTO_RESUME_METADATA_KEY]: null,
          [LEGACY_AUTO_RESUME_METADATA_KEY]: null,
          [LAST_ERROR_METADATA_KEY]: null,
          [ERROR_ACK_AT_METADATA_KEY]: nowIso,
        },
      }).catch(() => {});
      await this.untrackAgent(freshSnapshot.id);

      void this.deps?.decisionLog?.append({
        at: nowIso,
        kind: "failover",
        routeId: `direct:${verifiedFamily}`,
        routeName: "直连同家族续跑",
        agentId: freshSnapshot.id,
        agentTitle: freshSnapshot.title ?? null,
        provider: candidate.provider,
        model: currentModel,
        thinkingOptionId: resolvedThinking.thinkingOptionId ?? null,
        serviceTier: typeof mergedOptions.service_tier === "string" ? mergedOptions.service_tier : null,
        codexFastReason: codexFast?.reason,
        tier: null,
        reason: "direct_same_family_reroute",
        reasonSummary: `直连限额自动同家族续跑至 ${candidate.provider}（保持同型号）`,
        quotaSummary: candidate.evaluation.quotaSummary,
        fromProvider: freshSnapshot.provider,
        fromModel: currentModel,
      });

      return { switched: true };
    }

    return { switched: false };
  }

  private async applyRecoveryDecisionUnlocked(params: {
    paseo: Paseo;
    handle: AgentHandle;
    snapshot: ResumeAgent;
    model: string | null;
    priorJob: AutoResumeState | null;
    effectiveTurnId: string | null;
    reasonMessage: string;
    detected: { transient: boolean; resetAtMs: number | null; windowKind?: ExhaustedWindowKind };
    readiness: UsageReadiness;
    usageSnap: ProbedUsageSnapshot;
    providerMeta: readonly ProviderRuntimeMeta[];
    origin: SessionOrigin;
    attempts: number;
    verifyChecks: number;
    sameStop: boolean;
    notifyDirectly: boolean;
    timelinePage?: TimelinePageLike | null;
    closingWarning?: string;
    skipAutoFailover?: boolean;
    stillStopped: () => Promise<boolean>;
    reEvalDepth?: number;
  }): Promise<{ handled: boolean }> {
    const config = this.getConfig();
    const nowMs = this.nowMs();
    const liveOrigin = classifySessionOrigin(
      (params.snapshot.metadata as Record<string, unknown> | null) ?? null,
      config.routes,
    );
    const globalThresholdMinutes = resolveUnifiedWaitMinutes(config.recovery);
    const routeWaitPolicy =
      liveOrigin.kind === "routed_active"
        ? resolveEffectiveRouteWaitPolicy(liveOrigin.route, config.recovery)
        : { kind: "threshold" as const, minutes: globalThresholdMinutes };

    const safety = await inspectStopTurnSafety({
      handle: params.handle,
      stopTurnId: params.effectiveTurnId,
      stoppedAt: params.priorJob?.stoppedAt ?? new Date(nowMs).toISOString(),
      initialPage: params.timelinePage,
      closingWarning: params.closingWarning,
    });
    const loopBudgetExhausted = hasExceededRecoverySwitchBudget(params.snapshot.metadata, nowMs);

    const decision = decideRateLimitRecovery({
      originKind: liveOrigin.kind,
      routeWaitPolicy,
      globalThresholdMinutes,
      routeFailoverEnabled: params.skipAutoFailover ? false : config.recovery.routeFailoverEnabled,
      readiness: params.readiness,
      detected: params.detected,
      sideEffectBlocked: safety.blocked,
      loopBudgetExhausted,
      nowMs,
    });

    if (decision.kind === "blocked_protected_credits") {
      if (params.priorJob && await this.retire(params.handle, params.snapshot, params.priorJob)) {
        await reportRecoveryRejection(this.reporter, params.paseo, params.snapshot, params.priorJob,
          "Auto-resume blocked by protected credits policy.");
        return { handled: true };
      }
      return { handled: false };
    }

    if (decision.kind === "side_effect_blocked") {
      if (params.priorJob) await this.retire(params.handle, params.snapshot, params.priorJob);
      if (safety.blocked) {
        await reportBlockedStop({
          reporter: this.reporter, paseo: params.paseo, snapshot: params.snapshot, block: safety,
          turnId: params.effectiveTurnId, stoppedAt: params.sameStop ? params.priorJob?.stoppedAt : undefined,
          error: params.reasonMessage, attempts: params.attempts, maxAttempts: AUTO_RESUME_MAX_ATTEMPTS,
          nowMs: () => this.nowMs(), notifyDirectly: params.notifyDirectly, rules: config.botHandoff.botRules,
          enabled: () => this.isRecoveryActive(),
        });
      }
      return { handled: true };
    }

    // Record runtime auto-cooldown on the exhausted slot before switching or handing off.
    const isHardExhaustion =
      params.readiness.status === "exhausted" ||
      (params.detected.resetAtMs !== null && !params.detected.transient) ||
      !params.detected.transient;
    const effectiveResetAtMs =
      params.readiness.status === "exhausted"
        ? (params.readiness.resetsAtMs ?? params.detected.resetAtMs)
        : params.detected.resetAtMs;

    const isOmpUltraMonthlyExhaustion =
      isOmpUltra(params.snapshot.provider, params.model) &&
      ((params.readiness.status === "exhausted" && params.readiness.windowKind === "monthly") ||
        params.detected.windowKind === "monthly");

    // Monthly Google AI Ultra exhaustion is scoped strictly to `omp/google-ai-ultra` so unrelated
    // OMP models (e.g. metered fallbacks) are never locked out by an unscoped provider cooldown.
    if (this.deps?.cooldownStore && isHardExhaustion && !isOmpUltraMonthlyExhaustion) {
      const maxAutoCooldownMs = 6 * 3_600_000;
      const isAgy = isAntigravityFamily(params.snapshot.provider, params.providerMeta);
      const modelPool =
        isAgy && params.model?.trim()
          ? isPartnerModel(params.model)
            ? ("3p" as const)
            : ("gemini" as const)
          : undefined;
      if (
        params.readiness.status === "exhausted" &&
        params.readiness.blockingWindows.length > 0
      ) {
        for (const bw of params.readiness.blockingWindows) {
          const untilMs =
            bw.resetsAtMs !== null && bw.resetsAtMs > nowMs
              ? Math.min(bw.resetsAtMs, nowMs + maxAutoCooldownMs)
              : nowMs + 30 * 60_000;
          const canonicalId =
            canonicalizeWindowId({
              provider: params.snapshot.provider,
              rawId: bw.id,
              windowKind: bw.kind,
              providerMeta: params.providerMeta,
            }) ?? bw.id;
          await this.deps.cooldownStore
            .setCooldown({
              provider: params.snapshot.provider,
              untilMs,
              reason: sanitizeCooldownReason(`${bw.label} 已用满`),
              nowMs,
              trigger: "threshold",
              windowKind: bw.kind,
              windowId: canonicalId,
              ...(modelPool ? { modelPool } : {}),
              ...(bw.resetsAtMs !== null ? { resetsAt: new Date(bw.resetsAtMs).toISOString() } : {}),
            })
            .catch(() => {});
        }
      } else {
        const untilMs =
          effectiveResetAtMs !== null && effectiveResetAtMs > nowMs
            ? Math.min(effectiveResetAtMs, nowMs + maxAutoCooldownMs)
            : nowMs + 30 * 60_000;
        await this.deps.cooldownStore
          .setCooldown({
            provider: params.snapshot.provider,
            untilMs,
            reason: sanitizeCooldownReason(params.reasonMessage),
            nowMs,
            trigger: "explicit_error",
            windowKind: params.detected.windowKind ?? "unknown",
            ...(modelPool ? { modelPool } : {}),
            ...(effectiveResetAtMs !== null
              ? { resetsAt: new Date(effectiveResetAtMs).toISOString() }
              : {}),
          })
          .catch(() => {});
      }
    }

    let handoffDecision: Extract<typeof decision, { kind: "bot_handoff" }> | null = null;

    if (decision.kind === "try_failover") {
      const reasonText =
        params.readiness.status === "exhausted"
          ? `${params.readiness.windowLabel} 已用满`
          : params.reasonMessage;
      const failoverResult =
        decision.scope === "in_route" && liveOrigin.kind === "routed_active"
          ? await this.tryInRouteAutoFailover({
              paseo: params.paseo,
              handle: params.handle,
              snapshot: params.snapshot,
              model: params.model,
              origin: liveOrigin,
              usageSnap: params.usageSnap,
              waitMs: decision.effectiveWaitMs,
              reasonText,
              stillStopped: params.stillStopped,
            })
          : await this.tryDirectSameFamilyAutoFailover({
              paseo: params.paseo,
              handle: params.handle,
              snapshot: params.snapshot,
              model: params.model,
              usageSnap: params.usageSnap,
              reasonText,
              stillStopped: params.stillStopped,
            });
      if (failoverResult.switched) return { handled: true };
      if (failoverResult.staleDecision && (params.reEvalDepth ?? 0) < 1) {
        const latestSnapshot =
          typeof params.handle.refresh === "function"
            ? (await refreshForRecovery(params.handle)) ?? params.snapshot
            : params.snapshot;
        return this.applyRecoveryDecisionUnlocked({
          ...params,
          snapshot: latestSnapshot,
          origin: classifySessionOrigin(
            (latestSnapshot.metadata as Record<string, unknown> | null) ?? null,
            this.getConfig().routes,
          ),
          reEvalDepth: (params.reEvalDepth ?? 0) + 1,
        });
      }

      handoffDecision = {
        kind: "bot_handoff",
        scope: decision.fallbackHandoffScope,
        handoffReason: "no_candidate",
        familyLocked: decision.familyLocked,
        noAutoDowngrade: false,
        loopGuardBlocked: false,
        effectiveThresholdMinutes: decision.effectiveThresholdMinutes,
        effectiveWaitMs: decision.effectiveWaitMs,
        resetAtMs: decision.resetAtMs,
      };
    } else if (decision.kind === "bot_handoff") {
      handoffDecision =
        params.skipAutoFailover &&
        config.recovery.routeFailoverEnabled &&
        decision.handoffReason === "failover_disabled"
          ? { ...decision, handoffReason: "no_candidate" }
          : decision;
    }

    if (handoffDecision) {
      const delegatedHistory = parseDelegatedStopHistory(
        params.snapshot.metadata?.[DELEGATED_STOP_HISTORY_METADATA_KEY],
      );
      if (
        (params.priorJob?.mode === "delegated" &&
          nowMs - timeMs(params.priorJob.stoppedAt) < AUTO_RESUME_SAME_STOP_MS) ||
        (delegatedHistory &&
          delegatedHistory.provider === params.snapshot.provider &&
          delegatedHistory.model === params.model &&
          nowMs - timeMs(delegatedHistory.at) < AUTO_RESUME_SAME_STOP_MS &&
          ((params.effectiveTurnId && delegatedHistory.stopTurnId === params.effectiveTurnId) ||
            (params.priorJob && delegatedHistory.stoppedAt === params.priorJob.stoppedAt)))
      ) {
        return { handled: true };
      }

      const jobId = randomUUID().slice(0, 12);
      const nowIso = new Date(nowMs).toISOString();
      const selfServerId =
        (await params.paseo.hosts
          ?.list?.()
          .then((res) => res.self?.serverId ?? null)
          .catch(() => null)) ?? null;
      const labels = (params.snapshot.labels as Record<string, string> | null | undefined) ?? {};
      const title = (params.snapshot.title?.trim() || params.snapshot.id.slice(0, 8)).slice(0, 160);
      const sourceModelFamily = resolveModelFamily(
        params.snapshot.provider,
        params.model,
        params.providerMeta,
      );
      const delegationGuard: DelegationGuard = {
        scope: handoffDecision.scope,
        routeId:
          liveOrigin.kind === "routed_active"
            ? liveOrigin.route.id
            : liveOrigin.kind === "routed_missing"
              ? liveOrigin.routeMeta.routeId
              : null,
        familyLocked: handoffDecision.familyLocked,
        sourceModelFamily,
        noAutoDowngrade: handoffDecision.noAutoDowngrade,
        handoffReason: handoffDecision.handoffReason,
      };

      if (!(await params.stillStopped()) || !this.isRecoveryActive()) return { handled: true };

      // Only record a real exhausted window as `windowLabel`; never surface a healthy probe window
      // under "用尽窗口" (F18).
      const windowId = params.readiness.status === "exhausted" ? params.readiness.windowId : null;
      const windowLabel =
        params.readiness.status === "exhausted" ? params.readiness.windowLabel : null;
      const windowKind =
        params.readiness.status === "exhausted"
          ? params.readiness.windowKind
          : params.detected.windowKind && params.detected.windowKind !== "unknown"
            ? params.detected.windowKind
            : undefined;

      const delegatedState: AutoResumeState = {
        ...(params.effectiveTurnId ? { stopTurnId: params.effectiveTurnId } : {}),
        runtimeModel: params.snapshot.runtimeInfo?.model ?? null,
        jobId,
        mode: "delegated",
        provider: params.snapshot.provider,
        model: params.model,
        windowId,
        windowLabel,
        ...(windowKind ? { windowKind } : {}),
        reasonMessage: params.reasonMessage,
        stoppedAt: params.priorJob?.stoppedAt ?? nowIso,
        dueAt: new Date(nowMs + AUTO_RESUME_DELEGATE_TIMEOUT_MS).toISOString(),
        resetAt:
          handoffDecision.resetAtMs !== null
            ? new Date(handoffDecision.resetAtMs).toISOString()
            : null,
        baseline: params.snapshot.lastUserMessageAt ?? nowIso,
        attempts: params.attempts,
        maxAttempts: AUTO_RESUME_MAX_ATTEMPTS,
        verifyChecks: params.verifyChecks,
        lastSentAt: nowIso,
        status: "waiting",
        statusNote: "正在通知归属 Bot 处理本次限额",
        delegatedBot: null,
        deliveryStatus: "sending",
        thresholdMinutes: handoffDecision.effectiveThresholdMinutes,
        waitPolicyKind: routeWaitPolicy.kind,
        delegationGuard,
      };

      // Defer ERROR_ACK_AT_METADATA_KEY until handoff delivery succeeds so a failed handoff
      // never suppresses its own escalation; active delegatedState already keeps Ask Inbox silent.
      await params.handle.setMetadata({
        [AUTO_RESUME_METADATA_KEY]: delegatedState as unknown as JsonValue,
        [LEGACY_AUTO_RESUME_METADATA_KEY]: null,
        [LAST_ERROR_METADATA_KEY]: null,
      });
      await this.track(params.snapshot, delegatedState);

      const thresholdText = formatWaitThresholdMinutes(handoffDecision.effectiveThresholdMinutes);
      let handoff: BotHandoffResult;
      try {
        if (!(await this.canDelegate(params.paseo, params.snapshot.id, jobId))) {
          return { handled: true };
        }
        const reportToChatId = await resolveReportToChatId(params.paseo, params.snapshot);
        handoff = await this.runHandoff(
          params.paseo,
          {
            agentId: params.snapshot.id,
            serverId: selfServerId,
            workspaceId: params.snapshot.workspaceId ?? null,
            title,
            cwd: params.snapshot.cwd ?? null,
            provider: params.snapshot.provider,
            model: params.model,
            currentModeId: (params.snapshot as { currentModeId?: string | null }).currentModeId ?? null,
            parentAgentId: labels["paseo.parent-agent-id"] ?? null,
            parentServerId: labels["paseo.parent-server-id"] ?? null,
            reportToChatId,
            windowLabel,
            resetAtIso:
              handoffDecision.resetAtMs !== null
                ? new Date(handoffDecision.resetAtMs).toISOString()
                : null,
            resetCountdown:
              handoffDecision.resetAtMs !== null
                ? formatAutoResumeCountdown(handoffDecision.resetAtMs, nowMs)
                : null,
            reasonMessage: params.reasonMessage,
            usageSummaryLines: formatUsageSummaryLines(params.usageSnap.reports),
            jobId,
            familyLocked: handoffDecision.familyLocked,
            noAutoDowngrade: handoffDecision.noAutoDowngrade,
            loopGuardBlocked: handoffDecision.loopGuardBlocked,
            policyRestricted: hasPolicyFailoverHistory(params.snapshot.metadata),
            handoffReason: handoffDecision.handoffReason,
            thresholdMinutes: handoffDecision.effectiveThresholdMinutes,
          },
          () => this.canDelegate(params.paseo, params.snapshot.id, jobId),
        );
      } catch (error) {
        if (!(await this.canDelegate(params.paseo, params.snapshot.id, jobId))) {
          return { handled: true };
        }
        await this.retire(params.handle, params.snapshot, delegatedState);
        const reason = error instanceof Error ? error.message : "通知归属 Bot 失败";
        const prefix = handoffDecision.noAutoDowngrade
          ? "路由设为仅等重置，但本次重置超出 5 小时窗口，交回 Bot 处理失败"
          : handoffDecision.handoffReason === "failover_disabled"
            ? `自动切模已关闭且配额等待超过 ${thresholdText}，交回 Bot 处理失败`
            : `配额等待超过 ${thresholdText} 且无自动候选，交回 Bot 处理失败`;
        await this.reporter.reportFailure(
          {
            id: params.snapshot.id,
            workspaceId: params.snapshot.workspaceId,
            title: params.snapshot.title,
            cwd: params.snapshot.cwd,
            archivedAt: params.snapshot.archivedAt,
            labels: params.snapshot.labels,
            metadata: (params.snapshot.metadata as Record<string, unknown> | null | undefined) ?? null,
          },
          params.effectiveTurnId,
          `${prefix}（${reason}）：${params.reasonMessage}`,
          params.paseo,
          { notifyDirectly: true, failureKind: "rate_limit" },
        );
        return { handled: true };
      }

      if (await this.canDelegate(params.paseo, params.snapshot.id, jobId)) {
        const note = handoffDecision.noAutoDowngrade
          ? `仅等重置路由遇到长时/周限额，已交由 ${handoff.botName} 评估处理`
          : handoffDecision.handoffReason === "failover_disabled"
            ? `自动切模已关闭且等待超过 ${thresholdText}，已交由 ${handoff.botName} 决策`
            : handoffDecision.handoffReason === "loop_guard"
              ? `已达 30 分钟切模上限，已交由 ${handoff.botName} 评估处理`
              : handoffDecision.familyLocked
                ? `直连会话等待超过 ${thresholdText} 且无同家族兄弟槽位，已交由 ${handoff.botName} 核实并决策`
                : `等待超过 ${thresholdText} 且无自动候选，已交由 ${handoff.botName} 判断并切换模型`;
        const delivered: AutoResumeState = {
          ...delegatedState,
          delegatedBot: handoff.botName,
          deliveryStatus: "delivered",
          statusNote: note,
        };
        await params.handle.setMetadata({
          [AUTO_RESUME_METADATA_KEY]: delivered as unknown as JsonValue,
          [ERROR_ACK_AT_METADATA_KEY]: nowIso,
          [DELEGATED_STOP_HISTORY_METADATA_KEY]: {
            at: nowIso,
            stoppedAt: delivered.stoppedAt,
            stopTurnId: params.effectiveTurnId ?? null,
            provider: params.snapshot.provider,
            model: params.model,
          } as unknown as JsonValue,
        });
        await this.track(params.snapshot, delivered);
      }
      return { handled: true };
    }

    // decision.kind === "wait"
    const waitDecision = decision as Extract<typeof decision, { kind: "wait" }>;
    const dueAtMs = computeDueAtMs({
      resetAtMs: waitDecision.resetAtMs,
      transient: waitDecision.transient,
      attempts: params.attempts,
      verifyChecks: params.verifyChecks,
      verifying: waitDecision.verifying,
      agentId: params.snapshot.id,
      nowMs,
    });

    const canonicalBlockingWindowIds =
      params.readiness.status === "exhausted"
        ? Array.from(
            new Set(
              params.readiness.blockingWindows
                .map(
                  (bw) =>
                    canonicalizeWindowId({
                      provider: params.snapshot.provider,
                      rawId: bw.id,
                      windowKind: bw.kind,
                      providerMeta: params.providerMeta,
                    }) ?? bw.id,
                )
                .filter((id) => id.length > 0),
            ),
          )
        : undefined;
    const canonicalWaitWindowId =
      params.readiness.status === "exhausted"
        ? (canonicalizeWindowId({
            provider: params.snapshot.provider,
            rawId: params.readiness.windowId,
            windowKind: params.readiness.windowKind,
            providerMeta: params.providerMeta,
          }) ?? params.readiness.windowId)
        : null;

    const nextState: AutoResumeState = {
      ...(params.effectiveTurnId ? { stopTurnId: params.effectiveTurnId } : {}),
      runtimeModel: params.snapshot.runtimeInfo?.model ?? null,
      jobId: params.sameStop && params.priorJob ? params.priorJob.jobId : randomUUID().slice(0, 12),
      mode: "wait",
      provider: params.snapshot.provider,
      model: params.model,
      windowId: canonicalWaitWindowId,
      ...(canonicalBlockingWindowIds && canonicalBlockingWindowIds.length > 0
        ? { blockingWindowIds: canonicalBlockingWindowIds }
        : {}),
      windowLabel:
        params.readiness.status === "exhausted" ? params.readiness.windowLabel : null,
      ...(params.readiness.status === "exhausted"
        ? { windowKind: params.readiness.windowKind }
        : params.detected.windowKind && params.detected.windowKind !== "unknown"
          ? { windowKind: params.detected.windowKind }
          : {}),
      reasonMessage: params.reasonMessage,
      stoppedAt:
        params.sameStop && params.priorJob ? params.priorJob.stoppedAt : new Date(nowMs).toISOString(),
      dueAt: new Date(dueAtMs).toISOString(),
      resetAt:
        waitDecision.resetAtMs !== null ? new Date(waitDecision.resetAtMs).toISOString() : null,
      baseline: params.snapshot.lastUserMessageAt ?? new Date(nowMs).toISOString(),
      attempts: params.attempts,
      maxAttempts: AUTO_RESUME_MAX_ATTEMPTS,
      verifyChecks: params.verifyChecks,
      lastSentAt: params.sameStop && params.priorJob ? params.priorJob.lastSentAt : null,
      status: waitDecision.verifying ? "verifying" : "waiting",
      statusNote:
        params.readiness.status === "unverifiable"
          ? "配额暂不可读，将在核验余量后自动续跑"
          : waitDecision.waitPolicyKind === "wait_only"
            ? "本路由设为仅等重置，等待原模型额度重置后自动续跑"
            : params.readiness.status === "exhausted"
              ? `${params.readiness.windowLabel} 已用满，短等保缓存并在重置后自动续跑`
              : "瞬时限流，冷却后核验余量续跑",
      delegatedBot: null,
      thresholdMinutes: waitDecision.effectiveThresholdMinutes,
      waitPolicyKind: waitDecision.waitPolicyKind,
      delegationGuard: null,
      accountKey:
        this.deps?.usageCache?.getStableAccountKey(params.snapshot.provider, params.model) ?? null,
    };

    await params.handle.setMetadata({
      [AUTO_RESUME_METADATA_KEY]: nextState as unknown as JsonValue,
      [LEGACY_AUTO_RESUME_METADATA_KEY]: null,
      [LAST_ERROR_METADATA_KEY]: null,
    });
    await this.track(params.snapshot, nextState);
    return { handled: true };
  }

  async onTurnAfter(
    event: {
      agent: PluginHookAgent;
      outcome: PluginTurnOutcome;
      turnId: string | null;
      recovering?: boolean;
    },
    paseo: Paseo,
  ): Promise<{ handled: boolean }> {
    await this.ensureAttached(paseo);
    if (!this.isRecoveryActive()) return { handled: false };

    return this.serialize(event.agent.id, async () => {
      if (!this.isRecoveryActive()) return { handled: false };
      const handle = paseo.agents.ref(event.agent.id);
      const snapshot = await refreshForRecovery(handle);
      if (!snapshot || this.disposed) return { handled: false };

      const recordedJob = readAgentAutoResumeState(
        (snapshot.metadata as Record<string, unknown> | null | undefined) ?? null,
      );
      const priorJob = await this.currentJob(paseo, handle, snapshot);

      const page = await handle.timeline
        .refetch({ direction: "tail", limit: 1, wholeTurns: true })
        .catch(() => null);
      const entries = Array.isArray(page?.entries) ? page.entries : [];
      const lastUserIndex = entries.findLastIndex(
        (row) => row.item.type === "user_message" && !isCompactionUserMessage(row.item),
      );
      const lastUser = entries[lastUserIndex];
      let effectiveTurnId = event.turnId ?? lastUser?.turnId ?? null;

      if (isCompactionTurn(entries, effectiveTurnId)) {
        return { handled: Boolean(priorJob) };
      }

      const { errorMessages, closingAssistantText, standalone } = extractTurnTexts(entries, effectiveTurnId);

      if (event.recovering && snapshot.lastError?.trim()) {
        const acknowledgedAt = timeMs(snapshot.metadata?.[ERROR_ACK_AT_METADATA_KEY]);
        if (acknowledgedAt) {
          const persisted = parseLastErrorMetadata(snapshot.metadata?.[LAST_ERROR_METADATA_KEY]);
          const storedNewStop =
            persisted &&
            persisted.message === snapshot.lastError &&
            timeMs(persisted.occurredAt) > acknowledgedAt;
          const failedRow = entries.findLast((row) => {
            if (row.provider !== snapshot.provider || timeMs(row.timestamp) <= acknowledgedAt) {
              return false;
            }
            const item = row.item;
            if (item.type === "error" || (item.type === "notification" && item.level !== "info")) {
              return item.message.trim() === snapshot.lastError?.trim();
            }
            return (
              item.type === "assistant_message" &&
              item.text.trim().startsWith("[System Error]") &&
              Boolean(snapshot.lastError && item.text.includes(snapshot.lastError.trim()))
            );
          });
          if (!storedNewStop && !failedRow) return { handled: true };
          if (failedRow && !effectiveTurnId) {
            const user = entries.findLast(
              (row) => row.item.type === "user_message" && row.seqEnd <= failedRow.seqEnd,
            );
            effectiveTurnId = failedRow.turnId ?? user?.turnId ?? null;
          }
        }
      }

      const nowMs = this.nowMs();
      const model = agentModel(snapshot);
      const agyCompleted = event.outcome.kind === "completed" && isAntigravityProvider(snapshot.provider);
      const diagnostic = agyCompleted && closingAssistantText.includes("⚠")
        ? trailingAntigravityWarning(closingAssistantText) ?? ""
        : closingAssistantText;
      let detected = detectRateLimitStop({
        provider: snapshot.provider,
        outcome: event.outcome,
        errorMessages,
        closingAssistantText: agyCompleted && !isAntigravityNoticeForModel(diagnostic, model, errorMessages)
          ? "" : diagnostic,
        nowMs,
      });

      const dismissal = dismissedStop(snapshot);
      const rowTime = effectiveTurnId
        ? entries.reduce(
            (last, row) =>
              row.turnId === effectiveTurnId ? Math.max(last, timeMs(row.timestamp)) : last,
            0,
          )
        : 0;
      const fromDismissedConfig =
        dismissal &&
        (!dismissal.provider || dismissal.provider === snapshot.provider) &&
        (dismissal.model === undefined || dismissal.model === agentModel(snapshot));
      const knownTurn = Boolean(dismissal?.turnId && effectiveTurnId);
      const dismissedTurn =
        Boolean(fromDismissedConfig) &&
        (knownTurn
          ? effectiveTurnId === dismissal!.turnId &&
            (!rowTime || rowTime <= dismissal!.at) &&
            !(
              dismissal!.stoppedAt &&
              lastUser?.turnId === effectiveTurnId &&
              timeMs(lastUser.timestamp) > dismissal!.stoppedAt
            )
          : Boolean(rowTime && rowTime <= dismissal!.stoppedAt));

      if (
        isEnded(snapshot) ||
        snapshot.provider !== event.agent.provider ||
        (snapshot.activeTurn && snapshot.activeTurn.turnId !== effectiveTurnId) ||
        dismissedTurn ||
        (priorJob &&
          effectiveTurnId !== priorJob.stopTurnId &&
          rowTime &&
          rowTime < timeMs(priorJob.stoppedAt))
      ) {
        return { handled: Boolean(detected) };
      }

      const position = stopTurnPosition(entries, effectiveTurnId, snapshot);
      if (detected && position === "superseded") return { handled: true };
      const otherTurn = position === "unlocated";

      const needsProbe = !detected && agyCompleted && standalone && position === "current" &&
        snapshot.status === "idle" && !snapshot.activeTurn && effectiveTurnId &&
        (!snapshot.lastSettledTurnId || snapshot.lastSettledTurnId === effectiveTurnId) &&
        !page?.gap && !page?.staleCursor && !page?.error &&
        isAntigravityProbeWarning(closingAssistantText) &&
        isAntigravityNoticeForModel(closingAssistantText, model, errorMessages, true);
      let warningSnap: ProbedUsageSnapshot | undefined;
      let confirmed: Extract<UsageReadiness, { status: "exhausted" }> | null = null;
      if (needsProbe && priorJob?.stopTurnId === effectiveTurnId) return { handled: true };
      if (needsProbe && await isEligible(paseo, snapshot).catch(() => false)) {
        const origin = classifySessionOrigin(snapshot.metadata, this.getConfig().routes);
        const requestedAtMs = this.nowMs();
        warningSnap = await this.runProbeSnapshot(paseo, snapshot, origin, true);
        confirmed = confirmAntigravityExhaustion({
          provider: snapshot.provider, model, reports: warningSnap.reports, requestedAtMs, nowMs: this.nowMs(),
        });
        if (confirmed) {
          detected = {
            message: closingAssistantText.trim(), resetAtMs: confirmed.resetsAtMs,
            transient: false, structured: false, windowKind: confirmed.windowKind,
          };
        }
      }

      if (!detected || event.outcome.kind === "canceled") {
        if (priorJob && (event.outcome.kind !== "failed" || priorJob.status === "resuming")) {
          await this.retire(handle, snapshot, priorJob);
        }
        return { handled: false };
      }

      const ultra = isOmpUltra(snapshot.provider, model);
      const initialCutoffPct = this.getConfig().policy.weeklyCutoffPct;
      const explicitMonthlyUltra =
        ultra && [detected.message, ...errorMessages].some(isMonthlyAllowanceError);
      if (explicitMonthlyUltra) {
        await this.deps?.cooldownStore?.observeOmpQuota(
          this.deps.usageCache?.peekReports() ?? [],
          nowMs,
          true,
          initialCutoffPct,
        );
      }

      if (
        (recordedJob &&
          !priorJob &&
          effectiveTurnId === recordedJob.stopTurnId &&
          snapshot.provider === recordedJob.provider &&
          agentModel(snapshot) === recordedJob.model &&
          (!rowTime || rowTime <= timeMs(recordedJob.stoppedAt))) ||
        (priorJob && effectiveTurnId && effectiveTurnId === priorJob.stopTurnId)
      ) {
        return { handled: true };
      }

      const config = this.getConfig();
      const origin = classifySessionOrigin(
        (snapshot.metadata as Record<string, unknown> | null) ?? null,
        config.routes,
      );

      const ultraSnap = ultra ? await this.runProbeSnapshot(paseo, snapshot, origin) : null;
      const monthlyCutoffPct = this.getConfig().policy.weeklyCutoffPct;
      const ultraMonthlyWin = ultraSnap
        ? ultraMonthlyWindow(ultraSnap.reports, nowMs, monthlyCutoffPct)
        : null;
      const isMonthlyUltraExhausted =
        explicitMonthlyUltra ||
        Boolean(
          ultraSnap &&
            (ultraMonthlyWin?.exhausted ||
              this.deps?.cooldownStore
                ?.peekActive(nowMs)
                .some((c) => c.provider === "omp" && c.scope)),
        );
      if (isMonthlyUltraExhausted && ultraSnap) {
        await this.deps?.cooldownStore?.observeOmpQuota(
          ultraSnap.reports,
          nowMs,
          explicitMonthlyUltra,
          monthlyCutoffPct,
        );
      }

      const eligible = await isEligible(paseo, snapshot).catch(() => false);
      const sameStop =
        priorJob !== null &&
        priorJob.lastSentAt !== null &&
        nowMs - timeMs(priorJob.lastSentAt) < AUTO_RESUME_SAME_STOP_MS;
      const attempts = sameStop ? priorJob.attempts : 0;

      if (agyCompleted && !detected.structured) {
        const reported = parseLastErrorMetadata(snapshot.metadata?.[LAST_ERROR_METADATA_KEY]);
        if (
          effectiveTurnId &&
          reported?.turnId === effectiveTurnId &&
          (reported.retrySummary || reported.failureKind === "rate_limit")
        ) {
          return { handled: true };
        }
      }

      if (otherTurn || !eligible || attempts >= AUTO_RESUME_MAX_ATTEMPTS) {
        const safety = await inspectStopTurnSafety({
          handle,
          stopTurnId: effectiveTurnId,
          stoppedAt: priorJob?.stoppedAt ?? new Date(nowMs).toISOString(),
          initialPage: page,
          closingWarning:
            agyCompleted && !detected.structured ? closingAssistantText : undefined,
        });
        // A different tail can predate a missing stop. If paging found the stop behind a newer
        // user turn, preserve that takeover. Otherwise only a verification request is safe.
        if (otherTurn && (!safety.blocked || safety.cause === "tool")) return { handled: true };
        if (priorJob) await this.retire(handle, snapshot, priorJob);
        if (safety.blocked) {
          await reportBlockedStop({
            reporter: this.reporter, paseo, snapshot, block: safety, turnId: effectiveTurnId,
            error: detected.message, attempts, maxAttempts: AUTO_RESUME_MAX_ATTEMPTS, nowMs: () => this.nowMs(),
            notifyDirectly: event.outcome.kind !== "failed", rules: config.botHandoff.botRules,
            enabled: () => eligible && this.isRecoveryActive(),
          });
          return { handled: true };
        }
        if (!eligible) return { handled: false };
        const exhaustedMsg = `自动续跑已达 ${AUTO_RESUME_MAX_ATTEMPTS} 次上限，仍触发配额限制：${detected.message}`;
        await this.reporter.reportFailure(event.agent, effectiveTurnId, exhaustedMsg, paseo, {
          notifyDirectly: event.outcome.kind !== "failed",
          failureKind: "rate_limit",
        });
        return { handled: true };
      }

      const usageSnap = warningSnap ?? ultraSnap ?? (await this.runProbeSnapshot(paseo, snapshot, origin, agyCompleted));
      const stillStopped = async () => {
        const fresh = await refreshForRecovery(handle);
        const liveJob = readAgentAutoResumeState(
          (fresh?.metadata as Record<string, unknown> | null | undefined) ?? null,
        );
        return Boolean(
          fresh &&
            this.isRecoveryActive() &&
            !isEnded(fresh) &&
            fresh.provider === snapshot.provider &&
            agentModel(fresh) === model &&
            fresh.lastUserMessageAt === snapshot.lastUserMessageAt &&
            (!confirmed || (fresh.status === "idle" && fresh.lastSettledTurnId === snapshot.lastSettledTurnId)) &&
            (!fresh.activeTurn || fresh.activeTurn.turnId === effectiveTurnId) &&
            liveJob?.jobId === priorJob?.jobId &&
            !(liveJob && this.canceling.has(`${fresh.id}/${liveJob.jobId}`)) &&
            (!event.recovering || Boolean(recoveryError(fresh))) &&
            (await isEligible(paseo, fresh)),
        );
      };
      if (!(await stillStopped())) return { handled: true };

      const [providerMeta, knownProtectedProviders, knownCreditsProviders] = await Promise.all([
        this.deps?.usageCache
          ? this.deps.usageCache.getProviderMeta().catch(() => [])
          : Promise.resolve([]),
        this.deps?.usageCache
          ? this.deps.usageCache.getKnownProtectedProviders().catch(() => new Set<string>())
          : Promise.resolve(new Set<string>()),
        this.deps?.usageCache
          ? this.deps.usageCache.getKnownCreditsProviders().catch(() => new Set<string>())
          : Promise.resolve(new Set<string>()),
      ]);
      const policyCfg = this.getConfig();
      const monthlyResetMs =
        typeof ultraMonthlyWin?.reset === "number" && Number.isFinite(ultraMonthlyWin.reset)
          ? ultraMonthlyWin.reset
          : detected.resetAtMs;
      let readiness: UsageReadiness = isMonthlyUltraExhausted
        ? {
            status: "exhausted",
            windowId: "monthly",
            windowLabel: "Monthly",
            windowKind: "monthly",
            resetsAtMs: monthlyResetMs && monthlyResetMs > this.nowMs() ? monthlyResetMs : null,
            blockingWindows: [
              {
                id: "monthly",
                label: "Monthly",
                kind: "monthly",
                resetsAtMs: monthlyResetMs && monthlyResetMs > this.nowMs() ? monthlyResetMs : null,
              },
            ],
          }
        : confirmed ?? evaluateUsageReadiness({
            provider: snapshot.provider,
            model,
            reports: usageSnap.reports,
            nowMs: this.nowMs(),
            providerMeta,
            weeklyCutoffPct: policyCfg.policy.weeklyCutoffPct,
            sessionCutoffPct: policyCfg.policy.sessionCutoffPct,
            excludeFreePlans: true,
            enforceStrictRecoveryGuards: true,
            allowCreditsBurn: canBurnCreditsForSession(
              policyCfg.providerControls[snapshot.provider],
              hasNoCreditsBurnOptOut(
                (snapshot.metadata as Record<string, unknown> | null | undefined) ?? null,
                snapshot.labels ?? null,
              ),
              {
                nowMs: this.nowMs(),
                accountKey: this.deps?.usageCache?.getStableAccountKey(snapshot.provider, model) ?? null,
                providerId: snapshot.provider,
                revokedProviders: this.deps?.usageCache?.peekRevokedCreditsBurnProviders(),
              },
            ),
            knownProtectedProviders,
            knownCreditsProviders,
            snapshotFetchedAtMs: usageSnap.fetchedAtMs,
            creditsBurnFreshTtlMs: CREDITS_BURN_FRESH_TTL_MS,
          });

      // Antigravity can omit reset_time for a spent five-hour bucket. A matching explicit
      // notice can fill that gap, never a different or additional blocking window.
      if (agyCompleted && readiness.status === "exhausted" && readiness.resetsAtMs === null &&
          readiness.blockingWindows.length === 1 && readiness.windowKind === detected.windowKind &&
          detected.resetAtMs !== null && detected.resetAtMs > this.nowMs()) {
        const resetsAtMs = detected.resetAtMs;
        readiness = { ...readiness, resetsAtMs, blockingWindows: [{ ...readiness.blockingWindows[0]!, resetsAtMs }] };
      }

      return this.applyRecoveryDecisionUnlocked({
        paseo,
        handle,
        snapshot,
        model,
        priorJob,
        effectiveTurnId,
        reasonMessage: detected.message,
        detected: {
          transient: isMonthlyUltraExhausted ? false : detected.transient,
          resetAtMs: isMonthlyUltraExhausted
            ? monthlyResetMs && monthlyResetMs > this.nowMs()
              ? monthlyResetMs
              : null
            : detected.resetAtMs,
          windowKind: isMonthlyUltraExhausted ? "monthly" : detected.windowKind,
        },
        readiness,
        usageSnap,
        providerMeta,
        origin,
        attempts,
        verifyChecks: 0,
        sameStop,
        notifyDirectly: event.outcome.kind !== "failed",
        timelinePage: page,
        closingWarning: agyCompleted && !detected.structured ? closingAssistantText : undefined,
        skipAutoFailover: isMonthlyUltraExhausted,
        stillStopped,
      });
    });
  }

  /**
   * Priority 1 early wake on confirmed cooldown thaw or quota rebound (C1, C3, C4, H6, H7, H9, F1, F8).
   * Strictly subscription-only (excludes whole `allowCreditsBurn: true` slots), enforces 95%/98%
   * stop lines, matches bound `accountKey`, Antigravity `modelPool`, and exact blocking windows,
   * shares a per-provider batch budget, re-verifies live state AFTER metadata persistence right
   * before `send`, and leaves ineligible jobs untouched on their original wait schedule.
   */
  async triggerReboundWake(paseo: Paseo, req: ReboundWakeRequest): Promise<number> {
    if (!this.isRecoveryActive()) return 0;
    const cfgAtStart = this.getConfig();
    if (!cfgAtStart.recovery.quotaRebound.enabled) return 0;
    if (!req.accountKey) return 0;
    const cache = this.deps?.usageCache;
    const knownCredits = await cache?.getKnownCreditsProviders();
    // C1: Whole-slot exclusion for paid/unmarked/expired/mismatched credits-burning slots.
    if (
      isBlockedByNoCreditsBurn(cfgAtStart.providerControls[req.provider], {
        nowMs: this.nowMs(),
        accountKey: req.accountKey,
        providerId: req.provider,
        revokedProviders: cache?.peekRevokedCreditsBurnProviders(),
        hasCreditsBalance: knownCredits?.has(req.provider) || req.sample?.hasPaidCredits ||
          req.sample?.creditsState === "positive" || req.sample?.creditsState === "unknown",
      })
    ) {
      return 0;
    }

    await this.ensureAttached(paseo);
    if (!this.isRecoveryActive()) return 0;

    const batchBudget = req.sharedBudgetByProvider ?? new Map<string, number>();
    let resumedCount = 0;

    const reqCanonicalWindowId = req.windowId
      ? (canonicalizeWindowId({
          provider: req.provider,
          rawId: req.windowId,
          windowKind: req.windowKind,
          ompGoogleUltra: req.sample?.ompGoogleUltra === true,
        }) ?? req.windowId)
      : null;

    const jobMatchesWakeEvent = (
      job: AutoResumeState,
      providerMeta?: readonly ProviderRuntimeMeta[],
    ): { matches: boolean; requiredBlockingWindowIds: string[] } => {
      const rawBlockingIds =
        job.blockingWindowIds && job.blockingWindowIds.length > 0
          ? job.blockingWindowIds
          : job.windowId
            ? [job.windowId]
            : [];
      const canonicalBlockingIds = Array.from(
        new Set(
          rawBlockingIds
            .map(
              (id) =>
                canonicalizeWindowId({
                  provider: job.provider,
                  rawId: id,
                  windowKind: job.windowKind,
                  ompGoogleUltra: req.sample?.ompGoogleUltra === true,
                  providerMeta,
                }) ?? id,
            )
            .filter((id) => id.length > 0),
        ),
      );
      if (canonicalBlockingIds.length > 0) {
        if (reqCanonicalWindowId) {
          if (!canonicalBlockingIds.includes(reqCanonicalWindowId)) {
            return { matches: false, requiredBlockingWindowIds: canonicalBlockingIds };
          }
          return { matches: true, requiredBlockingWindowIds: canonicalBlockingIds };
        }
        // Event carried only windowKind (e.g. legacy cooldown thaw): match only if kind matches
        // and job isn't pinned exclusively to an unrelated model-specific window.
        if (job.windowKind && job.windowKind !== "unknown" && job.windowKind !== req.windowKind) {
          return { matches: false, requiredBlockingWindowIds: canonicalBlockingIds };
        }
        return { matches: true, requiredBlockingWindowIds: canonicalBlockingIds };
      }
      if (job.windowKind && job.windowKind !== "unknown" && job.windowKind !== req.windowKind) {
        return { matches: false, requiredBlockingWindowIds: [] };
      }
      return { matches: true, requiredBlockingWindowIds: [] };
    };

    const candidateIds = Array.from(this.tracked.values())
      .filter((entry) => {
        if (entry.state.mode !== "wait" || entry.state.status === "resuming") return false;
        if (entry.state.provider !== req.provider) return false;
        if (!entry.state.accountKey || entry.state.accountKey !== req.accountKey) return false;
        if (req.modelPool) {
          const m = entry.state.model?.trim() || "";
          if (!m) return false;
          const jobPool = isPartnerModel(m) ? "3p" : "gemini";
          if (jobPool !== req.modelPool) return false;
        }
        return jobMatchesWakeEvent(entry.state).matches;
      })
      .map((entry) => entry.agentId);

    for (const agentId of candidateIds) {
      if ((batchBudget.get(req.provider) ?? 0) >= MAX_RESUMES_PER_PROVIDER_PER_TICK) break;
      if (!this.isRecoveryActive()) break;

      const didResume = await this.serialize(agentId, async (): Promise<boolean> => {
        if (!this.isRecoveryActive()) return false;
        if ((batchBudget.get(req.provider) ?? 0) >= MAX_RESUMES_PER_PROVIDER_PER_TICK) return false;

        const handle = paseo.agents.ref(agentId);
        const snapshot = await refreshForRecovery(handle);
        if (!snapshot || this.disposed) return false;
        if (
          snapshot.activeTurn ||
          snapshot.status === "running" ||
          snapshot.status === "initializing"
        ) {
          return false;
        }
        const job = await this.currentJob(paseo, handle, snapshot);
        if (!job || job.mode !== "wait" || job.status === "resuming") return false;
        if (this.canceling.has(`${agentId}/${job.jobId}`)) return false;
        if (job.provider !== req.provider) return false;
        // H7: Require proven matching account identity; never cross-account wake.
        if (!job.accountKey || job.accountKey !== req.accountKey) return false;

        const model = agentModel(snapshot);
        if (req.modelPool) {
          if (!model?.trim()) return false;
          const livePool = isPartnerModel(model) ? "3p" : "gemini";
          if (livePool !== req.modelPool) return false;
        }

        // F1: When usageCache is attached, NEVER fall back to stale event accountKey/sample!
        const liveAcctKey = this.deps?.usageCache
          ? this.deps.usageCache.getStableAccountKey(snapshot.provider, model)
          : req.accountKey;
        if (!liveAcctKey || liveAcctKey !== job.accountKey) return false;

        const [hostProviders, providerMeta, knownProtected, cooldowns] = await Promise.all([
          this.deps?.usageCache
            ? this.deps.usageCache.getHostProviders(paseo).catch(() => this.deps!.usageCache!.peekHostProviders())
            : Promise.resolve({
                availableProviders: new Set<string>(),
                disabledProviders: new Set<string>(),
                catalog: [],
                snapshotLoaded: false,
              }),
          this.deps?.usageCache
            ? this.deps.usageCache.getProviderMeta().catch(() => [])
            : Promise.resolve([]),
          this.deps?.usageCache
            ? this.deps.usageCache.getKnownProtectedProviders().catch(() => new Set<string>())
            : Promise.resolve(new Set<string>()),
          this.deps?.cooldownStore
            ? this.deps.cooldownStore.listActive(this.nowMs()).catch(() => [])
            : Promise.resolve([]),
        ]);

        const windowCheck = jobMatchesWakeEvent(job, providerMeta);
        if (!windowCheck.matches) return false;

        const metaMap = buildProviderMetaMap(providerMeta);
        if (isAntigravityFamily(snapshot.provider, metaMap)) {
          const checkNoG1 =
            this.deps?.checkAntigravityNoCredits ??
            ((id: string) => hasAntigravityNoCreditsLaunch(id, this.deps?.paseoHome));
          const noG1 = await checkNoG1(snapshot.provider).catch(() => false);
          if (!noG1) return false;
        }

        const initialCfg = this.getConfig();
        const initialSample = this.deps?.usageCache
          ? this.deps.usageCache.peekLatestEvidence(snapshot.provider, model)
          : req.sample;
        const initialAdmission = evaluateStrictSubscriptionAdmission({
          provider: snapshot.provider,
          model,
          sample: initialSample,
          policy: initialCfg.policy,
          providerControls: initialCfg.providerControls,
          providerMeta: metaMap,
          disabledProviders: hostProviders.disabledProviders,
          disabledFamilies: initialCfg.cluster.disabledFamilies,
          knownProtectedProviders: knownProtected,
          knownCreditsProviders: cache?.peekKnownCreditsProviders(),
          revokedCreditsProviders: cache?.peekRevokedCreditsBurnProviders(),
          getAccountKey: cache ? (prov) => cache.getStableAccountKey(prov) : undefined,
          cooldowns,
          capabilities: req.capabilities,
          reboundedAfterDeclaredAtKeys: cache?.peekReboundedWindowKeysAfter(
            parseStrictIsoTzMs(initialCfg.policy.codexFast.earlyResetDeclaredAt),
          ),
          requiredBlockingWindowIds: windowCheck.requiredBlockingWindowIds,
          nowMs: this.nowMs(),
          requireShortWindowHeadroomForManager: false,
        });
        if (!initialAdmission.admitted) return false;

        const safety = await inspectStopTurnSafety({
          handle,
          stopTurnId: job.stopTurnId ?? null,
          stoppedAt: job.stoppedAt,
        });
        if (safety.blocked) {
          await this.retire(handle, snapshot, job);
          await reportBlockedStop({
            reporter: this.reporter, paseo, snapshot, block: safety,
            turnId: job.stopTurnId ?? null, stoppedAt: job.stoppedAt, error: job.reasonMessage,
            attempts: job.attempts, maxAttempts: job.maxAttempts, nowMs: () => this.nowMs(),
            notifyDirectly: true, rules: this.getConfig().botHandoff.botRules,
            enabled: () => this.isRecoveryActive(),
          });
          return false;
        }

        const fastReport = this.deps?.usageCache
          ?.peekReports()
          .find((r) => matchesUsage(r, snapshot.provider, model));
        try {
          await applyRecoveryFastTier({
            handle,
            agent: snapshot,
            config: this.getConfig(),
            cache: this.deps?.usageCache,
            report: fastReport,
            usingCreditsBurn: false,
            nowMs: this.nowMs(),
          });
        } catch {
          // Leave wait job intact on transient tier-apply failure (H9).
          return false;
        }

        // Pre-persist verification before writing `resuming` metadata.
        const postAsyncSnap = await refreshForRecovery(handle);
        if (!postAsyncSnap || this.disposed || !this.isRecoveryActive()) return false;
        if (
          postAsyncSnap.activeTurn ||
          postAsyncSnap.status === "running" ||
          postAsyncSnap.status === "initializing" ||
          postAsyncSnap.provider !== snapshot.provider ||
          agentModel(postAsyncSnap) !== model ||
          postAsyncSnap.lastUserMessageAt !== snapshot.lastUserMessageAt ||
          !(await isEligible(paseo, postAsyncSnap))
        ) {
          return false;
        }
        const liveJob = readAgentAutoResumeState(
          (postAsyncSnap.metadata as Record<string, unknown> | null | undefined) ?? null,
        );
        if (
          !liveJob ||
          liveJob.jobId !== job.jobId ||
          liveJob.mode !== "wait" ||
          liveJob.status === "resuming" ||
          this.canceling.has(`${agentId}/${liveJob.jobId}`)
        ) {
          return false;
        }

        const prePersistNowMs = this.nowMs();
        const nextAttempts = liveJob.attempts + 1;
        const nowIso = new Date(prePersistNowMs).toISOString();
        const resumingState: AutoResumeState = {
          ...liveJob,
          attempts: nextAttempts,
          lastSentAt: nowIso,
          status: "resuming",
          statusNote: `检测到额度回血并解冻，发起第 ${nextAttempts}/${liveJob.maxAttempts} 次续跑`,
        };

        const restoreWaitJob = async (snapForRestore: typeof postAsyncSnap): Promise<void> => {
          await handle
            .setMetadata({ [AUTO_RESUME_METADATA_KEY]: liveJob as unknown as JsonValue })
            .catch(() => {});
          await this.track(snapForRestore, liveJob).catch(() => {});
        };

        try {
          await handle.setMetadata({
            [AUTO_RESUME_METADATA_KEY]: resumingState as unknown as JsonValue,
          });
          await this.track(postAsyncSnap, resumingState);
        } catch {
          await restoreWaitJob(postAsyncSnap);
          return false;
        }

        // F1 & C4: Unconditional final re-verification AFTER `setMetadata` and `track`, right before `send`.
        // Re-checks agent takeover/cancel/new user turn, live config (`allowCreditsBurn`), live non-fallback
        // accountKey & usage evidence, host provider state, cooldowns, and strict subscription admission.
        const postPersistSnap = await refreshForRecovery(handle);
        const postPersistJob = postPersistSnap
          ? readAgentAutoResumeState(
              (postPersistSnap.metadata as Record<string, unknown> | null | undefined) ?? null,
            )
          : null;
        const userOrExternalTakeover =
          !postPersistSnap ||
          postPersistSnap.activeTurn ||
          postPersistSnap.status === "running" ||
          postPersistSnap.status === "initializing" ||
          postPersistSnap.provider !== snapshot.provider ||
          agentModel(postPersistSnap) !== model ||
          postPersistSnap.lastUserMessageAt !== snapshot.lastUserMessageAt ||
          !postPersistJob ||
          postPersistJob.jobId !== liveJob.jobId ||
          postPersistJob.mode !== "wait" ||
          postPersistJob.status !== "resuming" ||
          postPersistJob.attempts !== nextAttempts ||
          this.canceling.has(`${agentId}/${liveJob.jobId}`);

        if (userOrExternalTakeover) {
          // Only restore if the job is still ours (not taken over by a new user turn or retired).
          const stillUnclaimedByUser =
            Boolean(postPersistSnap) &&
            !postPersistSnap!.activeTurn &&
            postPersistSnap!.status !== "running" &&
            postPersistSnap!.status !== "initializing" &&
            postPersistSnap!.lastUserMessageAt === snapshot.lastUserMessageAt &&
            Boolean(postPersistJob) &&
            postPersistJob!.jobId === liveJob.jobId &&
            !this.canceling.has(`${agentId}/${liveJob.jobId}`);
          if (stillUnclaimedByUser) {
            await restoreWaitJob(postPersistSnap!);
          }
          return false;
        }

        const stillEligible = await isEligible(paseo, postPersistSnap);
        const finalCfg = this.getConfig();
        const finalNowMs = this.nowMs();
        const finalAcctKey = this.deps?.usageCache
          ? this.deps.usageCache.getStableAccountKey(postPersistSnap.provider, model)
          : req.accountKey;
        const finalSample = this.deps?.usageCache
          ? this.deps.usageCache.peekLatestEvidence(postPersistSnap.provider, model)
          : req.sample;
        const finalHostProviders = this.deps?.usageCache?.peekHostProviders() ?? hostProviders;
        const finalMeta = this.deps?.usageCache?.peekProviderMeta() ?? providerMeta;
        const finalMetaMap = buildProviderMetaMap(finalMeta.length > 0 ? finalMeta : providerMeta);
        const finalKnownProtected =
          this.deps?.usageCache?.peekKnownProtectedProviders() ?? knownProtected;
        const finalCooldowns = this.deps?.cooldownStore?.peekActive(finalNowMs) ?? [];

        let agyStillSafe = true;
        if (isAntigravityFamily(postPersistSnap.provider, finalMetaMap)) {
          const checkNoG1 =
            this.deps?.checkAntigravityNoCredits ??
            ((id: string) => hasAntigravityNoCreditsLaunch(id, this.deps?.paseoHome));
          agyStillSafe = await checkNoG1(postPersistSnap.provider).catch(() => false);
        }

        const finalAdmission = evaluateStrictSubscriptionAdmission({
          provider: postPersistSnap.provider,
          model,
          sample: finalSample,
          policy: finalCfg.policy,
          providerControls: finalCfg.providerControls,
          providerMeta: finalMetaMap,
          disabledProviders: finalHostProviders.disabledProviders,
          disabledFamilies: finalCfg.cluster.disabledFamilies,
          knownProtectedProviders: finalKnownProtected,
          knownCreditsProviders: cache?.peekKnownCreditsProviders(),
          revokedCreditsProviders: cache?.peekRevokedCreditsBurnProviders(),
          getAccountKey: cache ? (prov) => cache.getStableAccountKey(prov) : undefined,
          cooldowns: finalCooldowns,
          capabilities: req.capabilities,
          reboundedAfterDeclaredAtKeys: cache?.peekReboundedWindowKeysAfter(
            parseStrictIsoTzMs(finalCfg.policy.codexFast.earlyResetDeclaredAt),
          ),
          requiredBlockingWindowIds: windowCheck.requiredBlockingWindowIds,
          nowMs: finalNowMs,
          requireShortWindowHeadroomForManager: false,
        });

        if (
          this.disposed ||
          !this.isRecoveryActive() ||
          !stillEligible ||
          !agyStillSafe ||
          !finalCfg.recovery.enabled ||
          !finalCfg.recovery.quotaRebound.enabled ||
          !finalAcctKey ||
          finalAcctKey !== liveJob.accountKey ||
          !finalAdmission.admitted
        ) {
          await restoreWaitJob(postPersistSnap);
          return false;
        }

        try {
          await handle.send(AUTO_RESUME_DEFAULT_PROMPT, {
            messageId: buildAutoResumeMessageId(liveJob.jobId, nextAttempts),
            activeTurnBehavior: "queue",
          });
          return true;
        } catch {
          // Restore original wait job cleanly if send fails (H9).
          await restoreWaitJob(postPersistSnap);
          return false;
        }
      }).catch(() => false);

      if (didResume) {
        resumedCount += 1;
        batchBudget.set(req.provider, (batchBudget.get(req.provider) ?? 0) + 1);
        req.resumedAgentIdsOut?.add(agentId);
      }
    }

    return resumedCount;
  }

  async tick(paseo: Paseo): Promise<void> {
    if (this.ticking || !this.isRecoveryActive()) return;
    this.ticking = true;
    try {
      await this.ensureAttached(paseo);
      if (!this.isRecoveryActive()) return;
      if (this.indexDirty) await this.saveIndex().catch(() => {});
      if (!this.indexed.size) return;

      const sentPerProvider = new Map<string, number>();
      const agentIds = Array.from(this.indexed);

      for (const agentId of agentIds) {
        if (!this.isRecoveryActive()) break;
        await this.serialize(agentId, async () => {
          if (!this.isRecoveryActive()) return;
          const handle = paseo.agents.ref(agentId);
          const snapshot = await refreshForRecovery(handle);
          if (snapshot === undefined || this.disposed) return;
          if (!snapshot) return this.untrackAgent(agentId);
          const job = await this.currentJob(paseo, handle, snapshot);
          if (!job || this.canceling.has(`${agentId}/${job.jobId}`)) return;
          if (
            snapshot.activeTurn ||
            snapshot.status === "running" ||
            snapshot.status === "initializing"
          ) {
            return;
          }
          const nowMs = this.nowMs();
          if (job.status === "resuming") {
            if (nowMs - timeMs(job.lastSentAt) >= AUTO_RESUME_GRACE_MS) {
              await this.retire(handle, snapshot, job);
            }
            return;
          }
          if (job.mode === "delegated") {
            if (timeMs(job.dueAt) > nowMs) return;
            await this.retire(handle, snapshot, job);
            await this.reporter.reportFailure(
              {
                id: snapshot.id,
                title: snapshot.title,
                cwd: snapshot.cwd,
                archivedAt: snapshot.archivedAt,
                metadata: (snapshot.metadata as Record<string, unknown> | null | undefined) ?? null,
              },
              null,
              `已通知 ${job.delegatedBot ?? "归属 Bot"} 处理限额切换，但超时未恢复，请手动查看：${job.reasonMessage}`,
              paseo,
              { notifyDirectly: true, failureKind: "rate_limit" },
            );
            return;
          }

          const cfg = this.getConfig();
          const origin = classifySessionOrigin(
            (snapshot.metadata as Record<string, unknown> | null) ?? null,
            cfg.routes,
          );
          const routeWaitPolicy =
            origin.kind === "routed_active"
              ? resolveEffectiveRouteWaitPolicy(origin.route, cfg.recovery)
              : { kind: "threshold" as const, minutes: resolveUnifiedWaitMinutes(cfg.recovery) };

          const jobResetMs = job.resetAt ? timeMs(job.resetAt) : 0;
          const remainingWaitMs =
            jobResetMs > nowMs
              ? jobResetMs - nowMs
              : timeMs(job.dueAt) > nowMs
                ? timeMs(job.dueAt) - nowMs
                : 0;
          const isQuotaWait = Boolean(job.windowId || job.resetAt);
          // Only trigger early threshold re-evaluation when a future wait still remains; an
          // already-due job (`remainingWaitMs === 0`) with threshold 0 must check readiness and
          // resume in-place when quota has recovered (F14).
          const exceedsThresholdNow =
            routeWaitPolicy.kind === "threshold" &&
            isQuotaWait &&
            remainingWaitMs > 0 &&
            remainingWaitMs >= routeWaitPolicy.minutes * 60_000;

          if (!exceedsThresholdNow && timeMs(job.dueAt) > nowMs) return;

          const isProviderBlockedByPolicy = async (providerId: string): Promise<boolean> => {
            const latestCfg = this.getConfig();
            if (latestCfg.providerControls[providerId]?.paused) return true;
            const disabledFamilies = latestCfg.cluster.disabledFamilies;
            if (disabledFamilies.length === 0) return false;
            const meta = this.deps?.usageCache
              ? await this.deps.usageCache.getProviderMeta().catch(() => [])
              : [];
            const metaUnavailable = this.deps?.usageCache?.peekProviderMetaUnavailable() ?? false;
            const family = resolveKnownFamilyOrFailClosed(providerId, meta, metaUnavailable);
            return family === null || isFamilyDisabled(family, disabledFamilies);
          };

          const usageSnap = await this.runProbeSnapshot(paseo, snapshot, origin);
          const stopped = () => !this.isRecoveryActive() || this.canceling.has(`${agentId}/${job.jobId}`);
          const dispatchable = async (expected = job, strict = true) => {
            const fresh = await refreshForRecovery(handle);
            if (!fresh || stopped()) return false;
            const stored = readAgentAutoResumeState(fresh.metadata);
            if (!stored || stored.jobId !== expected.jobId || stored.attempts !== expected.attempts ||
                stored.status !== expected.status) return false;
            const liveJob = await this.currentJob(paseo, handle, fresh);
            if (stopped() || liveJob?.jobId !== job.jobId || fresh.activeTurn ||
                fresh.status === "running" || fresh.status === "initializing") return false;
            if (!strict && hasNoCreditsBurnOptOut(fresh.metadata, fresh.labels)) {
              if (await this.retire(handle, fresh, expected) && !stopped()) {
                await reportRecoveryRejection(this.reporter, paseo, fresh, job, "Credits authorization changed before auto-resume.");
              }
              return false;
            }
            return true;
          };
          const rejectPolicy = async (expected: AutoResumeState, reason: string) => {
            if (!(await dispatchable(expected))) return;
            if (await this.retire(handle, snapshot, expected) && !stopped()) {
              await reportRecoveryRejection(this.reporter, paseo, snapshot, job, reason);
            }
          };
          if (!(await dispatchable())) return;

          const model = agentModel(snapshot);
          const [providerMeta, knownProtectedProviders, knownCreditsProviders] = await Promise.all([
            this.deps?.usageCache
              ? this.deps.usageCache.getProviderMeta().catch(() => [])
              : Promise.resolve([]),
            this.deps?.usageCache
              ? this.deps.usageCache.getKnownProtectedProviders().catch(() => new Set<string>())
              : Promise.resolve(new Set<string>()),
            this.deps?.usageCache
              ? this.deps.usageCache.getKnownCreditsProviders().catch(() => new Set<string>())
              : Promise.resolve(new Set<string>()),
          ]);
          if (stopped()) return;
          const policyCfg = this.getConfig();
          const readiness = evaluateUsageReadiness({
            provider: snapshot.provider,
            model,
            reports: usageSnap.reports,
            nowMs: this.nowMs(),
            providerMeta,
            weeklyCutoffPct: policyCfg.policy.weeklyCutoffPct,
            sessionCutoffPct: policyCfg.policy.sessionCutoffPct,
            excludeFreePlans: true,
            enforceStrictRecoveryGuards: true,
            allowCreditsBurn: canBurnCreditsForSession(
              policyCfg.providerControls[snapshot.provider],
              hasNoCreditsBurnOptOut(
                (snapshot.metadata as Record<string, unknown> | null | undefined) ?? null,
                snapshot.labels ?? null,
              ),
              {
                nowMs: this.nowMs(),
                accountKey: this.deps?.usageCache?.getStableAccountKey(snapshot.provider, model) ?? null,
                providerId: snapshot.provider,
                revokedProviders: this.deps?.usageCache?.peekRevokedCreditsBurnProviders(),
              },
            ),
            knownProtectedProviders,
            knownCreditsProviders,
            snapshotFetchedAtMs: usageSnap.fetchedAtMs,
            creditsBurnFreshTtlMs: CREDITS_BURN_FRESH_TTL_MS,
          });

          if (readiness.status === "blocked") {
            await rejectPolicy(job, readiness.detail);
            return;
          }

          // Re-evaluate failover / Bot handoff whenever the source slot is still exhausted OR a
          // policy change made a still-future wait exceed the current threshold — never when live
          // quota already recovered (`readiness.status === "ready"`, F14).
          if (readiness.status === "exhausted" || (exceedsThresholdNow && readiness.status !== "ready")) {
            await this.applyRecoveryDecisionUnlocked({
              paseo,
              handle,
              snapshot,
              model,
              priorJob: job,
              effectiveTurnId: job.stopTurnId ?? null,
              reasonMessage: job.reasonMessage,
              detected: {
                transient: false,
                resetAtMs: jobResetMs > this.nowMs() ? jobResetMs : null,
                windowKind: job.windowKind,
              },
              readiness,
              usageSnap,
              providerMeta,
              origin,
              attempts: job.attempts,
              verifyChecks: job.verifyChecks,
              sameStop: true,
              notifyDirectly: true,
              stillStopped: dispatchable,
            });
            return;
          }

          if (readiness.status === "unverifiable") {
            const nextChecks = job.verifyChecks + 1;
            if (nextChecks >= AUTO_RESUME_MAX_VERIFY_CHECKS) {
              await this.retire(handle, snapshot, job);
              if (stopped()) return;
              await this.reporter.reportFailure(
                {
                  id: snapshot.id,
                  title: snapshot.title,
                  cwd: snapshot.cwd,
                  archivedAt: snapshot.archivedAt,
                  metadata:
                    (snapshot.metadata as Record<string, unknown> | null | undefined) ?? null,
                },
                null,
                `连续 ${AUTO_RESUME_MAX_VERIFY_CHECKS} 次无法核验 ${snapshot.provider} 实时配额余量，已停止自动续跑：${job.reasonMessage}`,
                paseo,
                { notifyDirectly: true, failureKind: "rate_limit" },
              );
              return;
            }
            const nextDueMs = computeDueAtMs({
              resetAtMs: null,
              transient: false,
              attempts: job.attempts,
              verifyChecks: nextChecks,
              verifying: true,
              agentId: snapshot.id,
              nowMs: this.nowMs(),
            });
            const updated: AutoResumeState = {
              ...job,
              verifyChecks: nextChecks,
              dueAt: new Date(nextDueMs).toISOString(),
              status: "verifying",
              statusNote: `配额核验暂不可用（${nextChecks}/${AUTO_RESUME_MAX_VERIFY_CHECKS}），稍后复查`,
            };
            await handle.setMetadata({
              [AUTO_RESUME_METADATA_KEY]: updated as unknown as JsonValue,
            });
            await this.track(snapshot, updated);
            return;
          }

          // Source quota recovered: verify source slot policy, cooldown, concurrency cap, and
          // unsettled high-risk tool safety before resuming in-place.
          if ((sentPerProvider.get(snapshot.provider) ?? 0) >= MAX_RESUMES_PER_PROVIDER_PER_TICK) {
            return;
          }
          const sourceBlocked = await isProviderBlockedByPolicy(snapshot.provider);
          if (stopped()) return;
          if (sourceBlocked) {
            await rejectPolicy(job, "Auto-resume blocked by provider policy.");
            return;
          }
          const activeCooldowns = this.deps?.cooldownStore
            ? await this.deps.cooldownStore.listActive(this.nowMs()).catch(() => [])
            : [];
          if (stopped()) return;
          const activeCooldown = activeCooldowns.find((c) =>
            appliesToModel(c, snapshot.provider, agentModel(snapshot)),
          );
          if (activeCooldown) {
            const untilMs = Date.parse(activeCooldown.untilIso);
            if (Number.isFinite(untilMs) && untilMs > this.nowMs()) {
              const deferred: AutoResumeState = {
                ...job,
                dueAt: new Date(untilMs).toISOString(),
                status: "waiting",
                statusNote: `账号 ${snapshot.provider} 仍在冷却中，顺延至冷却结束后复查`,
              };
              await handle.setMetadata({
                [AUTO_RESUME_METADATA_KEY]: deferred as unknown as JsonValue,
              });
              await this.track(snapshot, deferred);
              return;
            }
          }

          const safety = await inspectStopTurnSafety({
            handle,
            stopTurnId: job.stopTurnId ?? null,
            stoppedAt: job.stoppedAt,
          });
          if (stopped() || !(await dispatchable())) return;
          if (safety.blocked) {
            await this.retire(handle, snapshot, job);
            if (stopped()) return;
            await reportBlockedStop({
              reporter: this.reporter, paseo, snapshot, block: safety,
              turnId: job.stopTurnId ?? null, stoppedAt: job.stoppedAt, error: job.reasonMessage,
              attempts: job.attempts, maxAttempts: job.maxAttempts, nowMs: () => this.nowMs(),
              notifyDirectly: true, rules: this.getConfig().botHandoff.botRules,
              enabled: () => this.isRecoveryActive(),
            });
            return;
          }

          const nextAttempts = job.attempts + 1;
          const sendNowMs = this.nowMs();
          const nowIso = new Date(sendNowMs).toISOString();
          const resumingState: AutoResumeState = {
            ...job,
            attempts: nextAttempts,
            lastSentAt: nowIso,
            status: "resuming",
            statusNote: `实测余量已恢复，正在发起第 ${nextAttempts}/${job.maxAttempts} 次续跑`,
          };
          await handle.setMetadata({
            [AUTO_RESUME_METADATA_KEY]: resumingState as unknown as JsonValue,
          });
          if (stopped()) return;
          await this.track(snapshot, resumingState);

          if (!(await dispatchable(resumingState))) return;
          const blockedBeforeSend = await isProviderBlockedByPolicy(snapshot.provider);
          if (stopped()) return;
          if (blockedBeforeSend) {
            await rejectPolicy(resumingState, "Provider policy changed before auto-resume.");
            return;
          }
          // Re-verify live cache revision, cutoff/credits authorization, and cooldowns AFTER async
          // safety/dispatch checks so invalidated caches, zero credits, or cutoff crossings never send (F2, F6).
          const preSendCfg = this.getConfig();
          const preSendNowMs = this.nowMs();
          const preSendNoCreditsBurn = hasNoCreditsBurnOptOut(
            (snapshot.metadata as Record<string, unknown> | null | undefined) ?? null,
            snapshot.labels ?? null,
          );
          const preSendAcctKey =
            this.deps?.usageCache?.getStableAccountKey(snapshot.provider, agentModel(snapshot)) ??
            null;
          const preSendRevoked = this.deps?.usageCache?.peekRevokedCreditsBurnProviders();
          if (
            preSendNoCreditsBurn &&
            isBlockedByNoCreditsBurn(preSendCfg.providerControls[snapshot.provider], {
              nowMs: preSendNowMs,
              accountKey: preSendAcctKey,
              providerId: snapshot.provider,
              revokedProviders: preSendRevoked,
            })
          ) {
            await rejectPolicy(resumingState, "Credits use is disabled for this session.");
            return;
          }
          if (
            this.deps?.cooldownStore
              ?.peekActive(preSendNowMs)
              .some((c) => appliesToModel(c, snapshot.provider, agentModel(snapshot)))
          ) {
            await rejectPolicy(resumingState, "Provider cooldown started before auto-resume.");
            return;
          }
          const latestSnap = this.deps?.usageCache?.peekUsageSnapshot();
          const cacheChanged = Boolean(
            latestSnap &&
              usageSnap.revision !== undefined &&
              (latestSnap.revision !== usageSnap.revision ||
                (latestSnap.fetchedAtMs > 0 ? latestSnap.fetchedAtMs : null) !==
                  usageSnap.fetchedAtMs ||
                latestSnap.isExpired),
          );
          const preSendReports = cacheChanged && latestSnap ? latestSnap.reports : usageSnap.reports;
          const preSendFetchedAtMs = cacheChanged && latestSnap
            ? (latestSnap.fetchedAtMs > 0 ? latestSnap.fetchedAtMs : null)
            : usageSnap.fetchedAtMs;
          const preSendMatching = preSendReports.filter((r) =>
            matchesUsage(r, snapshot.provider, agentModel(snapshot)),
          );
          const preSendReport = preSendMatching.length === 1 ? preSendMatching[0] : undefined;
          const allowStillOn = canBurnCreditsForSession(
            preSendCfg.providerControls[snapshot.provider],
            preSendNoCreditsBurn,
            {
              nowMs: preSendNowMs,
              accountKey: preSendAcctKey,
              providerId: snapshot.provider,
              revokedProviders: preSendRevoked,
            },
          );
          const needsPreSendCreditsCheck =
            Boolean(readiness.usingCreditsBurn) ||
            allowStillOn ||
            knownCreditsProviders.has(snapshot.provider) ||
            preSendMatching.some((r) => hasPaidSubscriptionCredits(r));

          if (needsPreSendCreditsCheck) {
            const finalReadiness = evaluateUsageReadiness({
              provider: snapshot.provider,
              model: agentModel(snapshot),
              reports: preSendReports,
              nowMs: preSendNowMs,
              providerMeta,
              weeklyCutoffPct: preSendCfg.policy.weeklyCutoffPct,
              sessionCutoffPct: preSendCfg.policy.sessionCutoffPct,
              excludeFreePlans: true,
              enforceStrictRecoveryGuards: true,
              allowCreditsBurn: allowStillOn,
              strictNoCreditsBurn: preSendNoCreditsBurn,
              revokedCreditsProviders: this.deps?.usageCache?.peekRevokedCreditsBurnProviders(),
              knownProtectedProviders,
              knownCreditsProviders,
              snapshotFetchedAtMs: preSendFetchedAtMs,
              creditsBurnFreshTtlMs: CREDITS_BURN_FRESH_TTL_MS,
            });
            const effectiveCredits = preSendReport ? getCodexCreditsRemaining(preSendReport) : null;
            const burnStillValid =
              !readiness.usingCreditsBurn ||
              (allowStillOn &&
                effectiveCredits !== null &&
                effectiveCredits > 0 &&
                isCreditsBurnReportFresh({
                  report: preSendReport,
                  nowMs: preSendNowMs,
                  snapshotFetchedAtMs: preSendFetchedAtMs,
                  freshTtlMs: CREDITS_BURN_FRESH_TTL_MS,
                }));
            if (finalReadiness.status !== "ready" || !burnStillValid) {
              if (readiness.usingCreditsBurn && !allowStillOn) {
                await rejectPolicy(resumingState, "Credits authorization was revoked before auto-resume.");
              } else {
                const nextDueMs = computeDueAtMs({
                  resetAtMs:
                    finalReadiness.status === "exhausted" ? finalReadiness.resetsAtMs : null,
                  transient: false,
                  attempts: job.attempts,
                  verifyChecks: job.verifyChecks + 1,
                  verifying: true,
                  agentId: snapshot.id,
                  nowMs: preSendNowMs,
                });
                const deferred: AutoResumeState = {
                  ...job,
                  verifyChecks: job.verifyChecks + 1,
                  dueAt: new Date(nextDueMs).toISOString(),
                  status: "verifying",
                  statusNote:
                    finalReadiness.status === "exhausted"
                      ? "提交前复核命中额度熔断线，稍后重新核验"
                      : "credits 余额读数已失效或过期，稍后重新核验",
                };
                await handle.setMetadata({
                  [AUTO_RESUME_METADATA_KEY]: deferred as unknown as JsonValue,
                });
                await this.track(snapshot, deferred);
              }
              return;
            }
          }
          if (stopped()) return;
          try {
            await applyRecoveryFastTier({
              handle,
              agent: snapshot,
              config: preSendCfg,
              cache: this.deps?.usageCache,
              report: preSendReport,
              usingCreditsBurn: readiness.usingCreditsBurn,
              noCreditsBurn: preSendNoCreditsBurn,
              accountKey: preSendAcctKey,
              nowMs: preSendNowMs,
            });
            if (stopped()) return;
            const finalStrict = await verifyStrictSlotAdmission(
              snapshot, { provider: snapshot.provider, model: agentModel(snapshot) }, this.deps,
              { handle, required: preSendNoCreditsBurn },
            );
            if (stopped() || !(await dispatchable(resumingState, finalStrict.strict)) || stopped()) return;
            if (!finalStrict.admitted || finalStrict.stillAdmitted?.() === false) {
              await rejectPolicy(resumingState, "Auto-resume no longer meets subscription admission requirements.");
              return;
            }
            const afterFastNowMs = this.nowMs();
            const afterFastCfg = this.getConfig();
            if (afterFastCfg.providerControls[snapshot.provider]?.paused ||
                this.deps?.cooldownStore?.peekActive(afterFastNowMs).some((c) =>
                  appliesToModel(c, snapshot.provider, agentModel(snapshot)))) {
              await rejectPolicy(resumingState, "Provider paused or entered cooldown before auto-resume.");
              return;
            }
            const afterFastAcctKey =
              this.deps?.usageCache?.getStableAccountKey(snapshot.provider, agentModel(snapshot)) ??
              null;
            if (!finalStrict.strict && readiness.usingCreditsBurn) {
              const afterFastSnap = this.deps?.usageCache?.peekUsageSnapshot();
              const afterFastMatching =
                afterFastSnap?.reports.filter((r) =>
                  matchesUsage(r, snapshot.provider, agentModel(snapshot)),
                ) ?? [];
              const afterFastReport =
                afterFastMatching.length === 1 ? afterFastMatching[0] : undefined;
              const afterFastCredits = afterFastReport
                ? getCodexCreditsRemaining(afterFastReport)
                : null;
              const afterFastAllowed = canBurnCreditsForSession(
                afterFastCfg.providerControls[snapshot.provider],
                false,
                {
                  nowMs: afterFastNowMs,
                  accountKey: afterFastAcctKey,
                  providerId: snapshot.provider,
                  revokedProviders: this.deps?.usageCache?.peekRevokedCreditsBurnProviders(),
                },
              );
              const afterFastFresh =
                afterFastReport !== undefined &&
                isCreditsBurnReportFresh({
                  report: afterFastReport,
                  nowMs: afterFastNowMs,
                  snapshotFetchedAtMs:
                    afterFastSnap && afterFastSnap.fetchedAtMs > 0
                      ? afterFastSnap.fetchedAtMs
                      : null,
                  freshTtlMs: CREDITS_BURN_FRESH_TTL_MS,
                });
              if (
                !afterFastAllowed ||
                !afterFastFresh ||
                afterFastCredits === null ||
                afterFastCredits <= 0
              ) {
                await rejectPolicy(resumingState, "Credits authorization or balance expired before auto-resume.");
                return;
              }
            }
            if (stopped()) return;
            await handle.send(AUTO_RESUME_DEFAULT_PROMPT, {
              messageId: buildAutoResumeMessageId(job.jobId, nextAttempts),
              activeTurnBehavior: "queue",
            });
            sentPerProvider.set(
              snapshot.provider,
              (sentPerProvider.get(snapshot.provider) ?? 0) + 1,
            );
          } catch (error) {
            if (stopped()) return;
            const errMsg = error instanceof Error ? error.message : "续跑发送失败";
            if (nextAttempts >= job.maxAttempts) {
              await this.retire(handle, snapshot, resumingState);
              if (stopped()) return;
              await this.reporter.reportFailure(
                {
                  id: snapshot.id,
                  title: snapshot.title,
                  cwd: snapshot.cwd,
                  archivedAt: snapshot.archivedAt,
                  metadata:
                    (snapshot.metadata as Record<string, unknown> | null | undefined) ?? null,
                },
                null,
                `自动续跑发送失败（已达 ${job.maxAttempts} 次上限）：${errMsg}`,
                paseo,
                { notifyDirectly: true },
              );
            } else {
              const retryMs = computeDueAtMs({
                resetAtMs: null,
                transient: true,
                attempts: nextAttempts,
                verifyChecks: job.verifyChecks,
                verifying: false,
                agentId: snapshot.id,
                nowMs: this.nowMs(),
              });
              const retryState: AutoResumeState = {
                ...resumingState,
                status: "waiting",
                dueAt: new Date(retryMs).toISOString(),
                statusNote: "上次续跑发送失败，已安排退避重试",
              };
              await handle.setMetadata({
                [AUTO_RESUME_METADATA_KEY]: retryState as unknown as JsonValue,
              });
              await this.track(snapshot, retryState);
            }
          }
        }).catch((error) => {
          console.warn("[smart-router:auto-resume] could not reconcile", agentId, error);
        });
      }
    } finally {
      this.ticking = false;
    }
  }
}
