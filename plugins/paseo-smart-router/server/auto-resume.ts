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
  AUTO_RESUME_WAIT_THRESHOLD_MS,
  LEGACY_AUTO_RESUME_METADATA_KEY,
  ROUTE_FAILOVER_MESSAGE_PREFIX,
  buildAutoResumeMessageId,
  buildRouteFailoverPrompt,
  computeDueAtMs,
  detectRateLimitStop,
  evaluateUsageReadiness,
  formatAutoResumeCountdown,
  formatUsageSummaryLines,
  formatWallClock,
  readAgentAutoResumeState,
  shouldWaitForReset,
  type AutoResumeSnapshot,
  type AutoResumeState,
  type TrackedAutoResumeEntry,
} from "../shared/auto-resume";
import { findMatchingBotRule } from "../shared/agent-helpers";
import { isHiddenHelperAgent, residentBot } from "../shared/bot-identity";
import { isCompactionTurn } from "../shared/compaction";
import {
  detectUnsettledHighRiskTool,
  trailingAntigravityWarning,
  type TimelineToolRowLike,
} from "../shared/error-retry";
import {
  isOpenAiTarget,
  parseCyberPolicyFailoverRecord,
} from "../shared/cyber-policy-failover";
import {
  CODEX_CREDITS_TIER_PROVIDER_KEY,
  CYBER_POLICY_FAILOVER_METADATA_KEY,
  DISMISSED_STOP_METADATA_KEY,
  ERROR_ACK_AT_METADATA_KEY,
  LAST_ERROR_METADATA_KEY,
  LEGACY_DISMISSED_STOP_METADATA_KEY,
  SMART_ROUTER_DIRECT_REROUTE_METADATA_KEY,
  SMART_ROUTER_ROUTE_METADATA_KEY,
  parseLastErrorMetadata,
  parseRouteProvenance,
} from "../shared/route-metadata";
import { resolveProviderSwitchMode } from "../shared/mode-mapping";
import {
  isFamilyDisabled,
  resolveKnownFamilyOrFailClosed,
  resolveProviderBaseFamily,
  sanitizeCooldownReason,
} from "../shared/provider-family";
import { DEFAULT_SMART_ROUTER_CONFIG, type SmartRouterConfig } from "../shared/settings";
import { isAntigravityProvider, type NormalizedUsageReport } from "../shared/usage-types";
import { resolveHostRoute } from "./omp-auth";
import { deliverPromptToOwningBot, resolveReportToChatId } from "./bot-handoff";
import type { CooldownStore } from "./cooldown-store";
import type { DecisionLogStore } from "./decision-log";
import type { FailureReporter } from "./failure-reporter";
import { resolveLegacyAskInboxDataDir, resolvePluginDataDir } from "./paths";
import { switchAgentProviderInPlace, type ProviderSwitchParams } from "./provider-switch";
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
const FAILOVER_LOOP_WINDOW_MS = 30 * 60_000;
const MAX_FAILOVERS_PER_WINDOW = 2;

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
} {
  const errorMessages: string[] = [];
  let closingAssistantText = "";

  for (const raw of entries) {
    if (!raw || typeof raw !== "object") continue;
    const row = raw as { turnId?: string | null; item?: Record<string, unknown> };
    if (turnId && row.turnId && row.turnId !== turnId) continue;
    const item = row.item;
    if (!item || typeof item !== "object") continue;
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
    } else if (
      (item.type === "tool_call" || item.type === "user_message") &&
      closingAssistantText.includes("⚠")
    ) {
      closingAssistantText = "";
    }
  }

  return { errorMessages, closingAssistantText };
}

function formatBotHandoffPrompt(params: BotHandoffParams, handoffGuidance?: string): string {
  const hostLine = params.serverId ? `主机：\`${params.serverId}\`` : "主机：本机";
  const resetLine = params.resetAtIso
    ? `${params.resetAtIso}${params.resetCountdown ? `（${params.resetCountdown}）` : ""}`
    : "未知（超过 5 小时或未提供）";
  const lines = [
    "[限额切模交办] 以下会话触及模型配额限制且无可自动切换的同路由健康候选（或未绑定路由），请结合当前模型路由策略与实时余量自行判断是否需要原地切换模型并继续执行。",
    "",
    `- 会话标题：${params.title}`,
    `- agentId：\`${params.agentId}\``,
    `- ${hostLine}`,
    ...(params.workspaceId ? [`- workspaceId：\`${params.workspaceId}\``] : []),
    ...(params.cwd ? [`- cwd：\`${params.cwd}\``] : []),
    `- 当前配置：\`${params.provider}\` / \`${params.model ?? "default"}\`${params.currentModeId ? `（mode: \`${params.currentModeId}\`）` : ""}`,
    `- 耗尽窗口：${params.windowLabel ?? "未标注"}；预计重置：${resetLine}`,
    `- 限额原文：${params.reasonMessage}`,
  ];
  const guidance = handoffGuidance?.trim();
  if (guidance) lines.push("", `附加指引：${guidance}`);
  if (params.usageSummaryLines.length > 0) {
    lines.push("", "当前主机实时配额快照：", ...params.usageSummaryLines);
  }
  lines.push(
    "",
    `- expectedJobId：\`${params.jobId}\`（切换前核对本次等待是否仍然有效）`,
    "如需原地切换并续跑，请直接调用工具 `switch_agent_provider`（显式传入上述 `expectedJobId`、`agentId`、`provider`、`model`、`modeId`、`thinkingOptionId`、`prompt`，跨主机时传 `serverId`）；如决定等待或改派请直接处理，无需向用户转述此条内部通知。",
  );
  return lines.join("\n");
}

export interface AutoResumeCoordinatorDeps {
  indexPath?: string;
  legacyIndexPath?: string;
  now?: () => number;
  getConfig?: () => SmartRouterConfig;
  usageCache?: SmartRouterUsageCache;
  cooldownStore?: CooldownStore;
  decisionLog?: DecisionLogStore;
  probeUsage?: (paseo: Paseo, options?: { forceRefresh?: boolean; antigravityProviders?: readonly string[] }) => Promise<NormalizedUsageReport[]>;
  handoffToBot?: (
    paseo: Paseo,
    params: BotHandoffParams,
    canSend: () => Promise<boolean>,
  ) => Promise<BotHandoffResult>;
  switchProvider?: (params: ProviderSwitchParams) => Promise<void>;
}

export class AutoResumeCoordinator {
  private readonly tracked = new Map<string, TrackedAutoResumeEntry>();
  private readonly listeners = new Set<(snapshot: AutoResumeSnapshot) => void>();
  private readonly agentLocks = new Map<string, Promise<void>>();
  private readonly indexed = new Set<string>();
  private readonly canceling = new Set<string>();
  private readonly indexPath: string;
  private readonly legacyIndexPath: string;
  private paseo: Paseo | null = null;
  private tickTimer: ReturnType<typeof setInterval> | null = null;
  private ticking = false;
  private loading: Promise<void> | undefined;
  private recovering: Promise<void> | undefined;
  private indexDirty = false;
  private indexWrites: Promise<void> = Promise.resolve();
  private stopWatching: (() => void) | undefined;
  private disposed = false;

  constructor(
    private readonly reporter: FailureReporter,
    private readonly deps?: AutoResumeCoordinatorDeps,
  ) {
    this.indexPath = deps?.indexPath ?? resolveIndexPath();
    this.legacyIndexPath = deps?.legacyIndexPath ?? resolveLegacyIndexPath();
  }

  private getConfig(): SmartRouterConfig {
    return this.deps?.getConfig ? this.deps.getConfig() : DEFAULT_SMART_ROUTER_CONFIG;
  }

  start(): void {
    if (this.tickTimer || this.disposed) return;
    this.tickTimer = setInterval(() => {
      if (!this.paseo || this.disposed) return;
      void this.tick(this.paseo).catch((error) => {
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

  snapshot(): AutoResumeSnapshot {
    return { entries: Array.from(this.tracked.values()) };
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
    const result = (this.agentLocks.get(agentId) ?? Promise.resolve()).then(work);
    const tail = result.then(
      () => {},
      () => {},
    );
    this.agentLocks.set(agentId, tail);
    void tail.then(() => {
      if (this.agentLocks.get(agentId) === tail) this.agentLocks.delete(agentId);
    });
    return result;
  }

  private async ensureAttached(paseo: Paseo): Promise<void> {
    this.paseo = paseo;
    this.start();
    this.loading ??= this.loadIndex(paseo).catch((error) => {
      this.loading = undefined;
      throw error;
    });
    await this.loading;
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

  private async loadIndex(paseo: Paseo): Promise<void> {
    this.watchAgents(paseo);
    let ids = await this.readAgentIdsFromFile(this.indexPath);
    if (ids.length === 0) {
      const legacyIds = await this.readAgentIdsFromFile(this.legacyIndexPath);
      if (legacyIds.length > 0) {
        ids = legacyIds;
      }
    }
    if (ids.length === 0) {
      await this.scanActiveAgents(paseo);
      return;
    }
    for (const id of ids) this.indexed.add(id);
    for (const id of ids) {
      await this.reconcile(id, paseo).catch(() => {});
    }
    if (this.indexed.size > 0) {
      await this.saveIndex().catch(() => {});
    }
  }

  private async scanActiveAgents(paseo: Paseo): Promise<void> {
    let cursor: string | undefined;
    for (let pageCount = 0; pageCount < 20; pageCount += 1) {
      const page = await paseo.agents
        .list({
          includeBackground: false,
          page: { limit: 100, ...(cursor ? { cursor } : {}) },
        })
        .catch(() => null);
      if (!page) break;
      for (const { agent } of page.entries) {
        if (readAgentAutoResumeState((agent.metadata as Record<string, unknown> | null) ?? null)) {
          this.indexed.add(agent.id);
          await this.reconcile(agent.id, paseo).catch(() => {});
        }
      }
      if (!page.pageInfo?.hasMore || !page.pageInfo.nextCursor) break;
      cursor = page.pageInfo.nextCursor;
    }
    if (this.indexed.size > 0) {
      await this.saveIndex().catch(() => {});
    }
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

  private async retire(handle: AgentHandle, agent: ResumeAgent, _job: AutoResumeState): Promise<void> {
    await handle
      .setMetadata({
        [AUTO_RESUME_METADATA_KEY]: null,
        [LEGACY_AUTO_RESUME_METADATA_KEY]: null,
      })
      .catch(() => {});
    await this.untrackAgent(agent.id);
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
      const reports = this.deps?.usageCache?.peekReports() ?? [];
      if (monthly || ultraMonthlyWindow(reports, now)?.exhausted ||
          (await store?.listActive(now))?.some(c => c.provider === "omp" && c.scope)) {
        await store?.observeOmpQuota(reports, now, monthly);
        await this.retire(handle, agent, job);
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
      await this.ensureAttached(paseo);
      await this.scanActiveAgents(paseo);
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
    await this.ensureAttached(paseo);
    const key = `${input.agentId}/${input.jobId}`;
    this.canceling.add(key);
    try {
      return await this.serialize(input.agentId, async () => {
        const handle = paseo.agents.ref(input.agentId);
        const snapshot = (await handle.refresh().catch(() => null))?.agent;
        if (!snapshot) {
          await this.untrackAgent(input.agentId);
          return { canceled: false };
        }
        const job = readAgentAutoResumeState(
          (snapshot.metadata as Record<string, unknown> | null | undefined) ?? null,
        );
        if (!job || job.jobId !== input.jobId) {
          await this.untrackAgent(input.agentId);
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

  private async runProbe(paseo: Paseo, snapshot: ResumeAgent): Promise<NormalizedUsageReport[]> {
    const config = this.getConfig();
    const origin = parseRouteProvenance(snapshot.metadata?.[SMART_ROUTER_ROUTE_METADATA_KEY]);
    const route = origin && config.recovery.routeFailoverEnabled &&
      !snapshot.metadata?.[SMART_ROUTER_DIRECT_REROUTE_METADATA_KEY]
      ? config.routes.find(r => r.id === origin.routeId)
      : null;
    const candidates = route?.candidates
      .filter(c => c.enabled && !config.providerControls[c.provider]?.paused)
      .map(c => c.provider) ?? [];
    const options = {
      forceRefresh: true,
      antigravityProviders: [...new Set([snapshot.provider, ...candidates])],
    };
    if (this.deps?.probeUsage) return this.deps.probeUsage(paseo, options).catch(() => []);
    return this.deps?.usageCache?.refreshUsage(paseo, options).catch(() => []) ?? [];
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
    if (this.disposed || this.canceling.has(`${agentId}/${jobId}`)) return false;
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
    entries: readonly unknown[];
    turnId: string | null;
    reports: readonly NormalizedUsageReport[];
    waitMs: number;
    reasonText: string;
    nowMs: number;
  }): Promise<{ switched: boolean; blockedBySideEffect?: boolean }> {
    const config = this.getConfig();
    if (!config.recovery.routeFailoverEnabled) return { switched: false };

    const minWaitMs = config.recovery.routeFailoverMinWaitMinutes * 60_000;
    if (params.waitMs < minWaitMs) return { switched: false };

    // Enforce mutual exclusion: direct same-family rerouted sessions must NEVER enter
    // cross-family in-route failover even if stale `smart-router.route` metadata exists (P1 #12).
    if (params.snapshot.metadata?.[SMART_ROUTER_DIRECT_REROUTE_METADATA_KEY]) {
      return { switched: false };
    }

    const routeMeta = parseRouteProvenance(
      params.snapshot.metadata?.[SMART_ROUTER_ROUTE_METADATA_KEY],
    );
    if (!routeMeta) return { switched: false };

    const route = config.routes.find((r) => r.id === routeMeta.routeId);
    if (!route) return { switched: false };

    const recentFailovers = routeMeta.switches.filter(
      (sw) =>
        (sw.trigger === "quota_failover" || sw.trigger === "cyber_policy_failover") &&
        params.nowMs - timeMs(sw.at) < FAILOVER_LOOP_WINDOW_MS,
    );
    if (recentFailovers.length >= MAX_FAILOVERS_PER_WINDOW) {
      return { switched: false };
    }

    const sideEffect = detectUnsettledHighRiskTool(
      params.entries as unknown as readonly TimelineToolRowLike[],
      params.turnId,
    );
    if (sideEffect.blocked) {
      return { switched: false, blockedBySideEffect: true };
    }

    const excludeCandidates: Array<{ provider: string; model?: string | null }> = [
      { provider: params.snapshot.provider, model: params.model },
      ...recentFailovers.map((sw) => ({ provider: sw.fromProvider, model: sw.fromModel })),
    ];

    const hostProviders = this.deps?.usageCache
      ? await this.deps.usageCache.getHostProviders(params.paseo)
      : {
          availableProviders: new Set<string>(),
          disabledProviders: new Set<string>(),
          catalog: [],
          snapshotLoaded: false,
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
        : Promise.resolve({}),
      this.deps?.usageCache
        ? this.deps.usageCache.getKnownProtectedProviders()
        : Promise.resolve(new Set<string>()),
      this.deps?.usageCache
        ? this.deps.usageCache.getKnownCreditsProviders()
        : Promise.resolve(new Set<string>()),
      this.deps?.cooldownStore
        ? this.deps.cooldownStore.listActive(params.nowMs)
        : Promise.resolve([]),
    ]);

    const sourceFamily = resolveProviderBaseFamily(params.snapshot.provider, providerMeta);
    const providerMetaUnavailable = this.deps?.usageCache?.peekProviderMetaUnavailable() ?? false;
    const hadCyberPolicyFailover =
      Boolean(
        parseCyberPolicyFailoverRecord(
          params.snapshot.metadata?.[CYBER_POLICY_FAILOVER_METADATA_KEY],
        ),
      ) || routeMeta.switches.some((sw) => sw.trigger === "cyber_policy_failover");
    if (hadCyberPolicyFailover) {
      for (const cand of route.candidates) {
        if (isOpenAiTarget(cand.provider, cand.model, providerMeta, providerMetaUnavailable)) {
          excludeCandidates.push({ provider: cand.provider, model: cand.model });
        }
      }
    }
    // Exclude sibling slots sharing the exact same underlying account identity so mid-session
    // failover never switches from one exhausted slot into another slot backed by the same quota pool (M12).
    const sourceMeta = providerMeta.find((m) => m.id === params.snapshot.provider);
    const sourceReport = params.reports.find(r => matchesUsage(r, params.snapshot.provider, agentModel(params.snapshot)));
    const sourceAcctId = this.deps?.usageCache?.getSlotResolvedAccountId(params.snapshot.provider) ?? null;
    const sourceAcctLabel = (sourceReport?.accountLabel ?? sourceMeta?.accountLabel ?? "")
      .trim()
      .toLowerCase();
    if (sourceFamily !== "other" && (sourceAcctId || sourceAcctLabel)) {
      for (const m of providerMeta) {
        if (m.id === params.snapshot.provider || m.baseFamily !== sourceFamily) continue;
        const siblingAcctId = this.deps?.usageCache?.getSlotResolvedAccountId(m.id) ?? null;
        const siblingReport = params.reports.find((r) => r.sourceId === m.id);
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

    const failoverSnap =
      !this.deps?.probeUsage && this.deps?.usageCache
        ? this.deps.usageCache.peekUsageSnapshot()
        : null;
    const failoverCreditsBurnStale =
      failoverSnap !== null && failoverSnap.fetchedAtMs > 0
        ? params.nowMs - failoverSnap.fetchedAtMs > 60_000
        : undefined;

    const resolved = resolveHostRoute({
      route,
      policy: config.policy,
      reports: params.reports,
      availableProviders: hostProviders.snapshotLoaded ? hostProviders.availableProviders : null,
      disabledProviders: hostProviders.disabledProviders,
      disabledFamilies: config.cluster.disabledFamilies,
      providerControls: config.providerControls,
      providerMeta,
      providerMetaUnavailable: this.deps?.usageCache?.peekProviderMetaUnavailable() ?? false,
      knownProtectedProviders,
      knownCreditsProviders,
      cooldowns,
      preferSameFamily: sourceFamily !== "other" ? sourceFamily : null,
      forbidMetered: true,
      nowMs: params.nowMs,
      codexFastPrevState: prevFastOn,
      codexFastPrevStateByProvider: prevFastOnByProvider,
      excludeCandidates,
      requireHealthy: true,
      creditsBurnStale: failoverCreditsBurnStale,
      creditsBurnFreshTtlMs: 60_000,
    });

    if (!resolved.ok) return { switched: false };

    const { winner } = resolved;

    const targetCatalog = hostProviders.catalog.find((c) => c.id === winner.provider);
    const safeMode = resolveProviderSwitchMode({
      source: { ...params.snapshot, currentModeId: params.snapshot.currentModeId ?? routeMeta.modeId },
      guardEnabled: this.getConfig().policy.nativeUnattendedModeGuard,
      nowMs: params.nowMs,
      targetProviderOptions: winner.providerOptions,
      targetProvider: winner.provider,
      targetCandidateModeId: winner.modeId,
      targetProviderModes: targetCatalog?.modes,
      providerMeta,
    });
    if (!safeMode) {
      return { switched: false };
    }
    const mergedOptions: Record<string, unknown> = {
      ...winner.providerOptions,
      ...(safeMode.extraProviderOptions ?? {}),
    };

    const nowIso = new Date(params.nowMs).toISOString();
    const messageId = `${ROUTE_FAILOVER_MESSAGE_PREFIX}${params.nowMs.toString(36)}-${randomBytes(3).toString("hex")}`;
    const safeReason = sanitizeCooldownReason(params.reasonText);
    const prompt = buildRouteFailoverPrompt({
      routeName: route.name,
      fromProvider: params.snapshot.provider,
      fromModel: params.model,
      toProvider: winner.provider,
      toModel: winner.model,
      reason: safeReason,
    });

    try {
      await (this.deps?.switchProvider ?? switchAgentProviderInPlace)({
        agentId: params.snapshot.id,
        provider: winner.provider,
        model: winner.model,
        modeId: safeMode.modeId ?? null,
        thinkingOptionId: winner.thinkingOptionId,
        providerOptions: Object.keys(mergedOptions).length > 0 ? mergedOptions : null,
        text: prompt,
        messageId,
      });
    } catch (error) {
      console.warn("[smart-router:auto-resume] in-route failover failed", params.snapshot.id, error);
      return { switched: false };
    }

    if (winner.codexFast) {
      void this.deps?.usageCache?.rememberCodexFastPace(winner.codexFast, winner.provider);
    }

    // Preserve creation-time provenance fields immutably; append failover event to switches.
    const updatedProvenance = {
      ...routeMeta,
      switches: [
        ...routeMeta.switches,
        {
          at: nowIso,
          fromProvider: params.snapshot.provider,
          fromModel: params.model,
          toProvider: winner.provider,
          toModel: winner.model,
          reason: `配额等待 ${Math.round(params.waitMs / 60_000)} 分钟，已自动切换至同路由健康候选（${winner.reasonSummary}）`.slice(
            0,
            200,
          ),
          trigger: "quota_failover" as const,
        },
      ].slice(-10),
    };

    await params.handle
      .setMetadata({
        ...safeMode.guardPatch,
        [SMART_ROUTER_ROUTE_METADATA_KEY]: updatedProvenance as unknown as JsonValue,
        [CODEX_CREDITS_TIER_PROVIDER_KEY]:
          winner.codexFast?.reason === "credits_burn_no_fast" ? winner.provider : null,
        [AUTO_RESUME_METADATA_KEY]: null,
        [LEGACY_AUTO_RESUME_METADATA_KEY]: null,
        [LAST_ERROR_METADATA_KEY]: null,
        [ERROR_ACK_AT_METADATA_KEY]: nowIso,
      })
      .catch((error) => {
        console.warn("[smart-router:auto-resume] failed to persist failover provenance", params.snapshot.id, error);
      });
    await this.untrackAgent(params.snapshot.id);

    void this.deps?.decisionLog?.append({
      at: nowIso,
      kind: "failover",
      routeId: route.id,
      routeName: route.name,
      agentId: params.snapshot.id,
      agentTitle: params.snapshot.title ?? null,
      provider: winner.provider,
      model: winner.model,
      thinkingOptionId: winner.thinkingOptionId,
      serviceTier: typeof mergedOptions.service_tier === "string" ? mergedOptions.service_tier : null,
      codexFastReason: winner.codexFast?.reason,
      tier: winner.tier,
      reason: "mid_session_failover",
      reasonSummary: `同路由限额自动切模（${winner.reasonSummary}）`,
      quotaSummary: winner.quotaSummary,
      fromProvider: params.snapshot.provider,
      fromModel: params.model,
    });

    return { switched: true };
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
    if (!this.getConfig().recovery.enabled) return { handled: false };

    return this.serialize(event.agent.id, async () => {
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
      const lastUserIndex = entries.findLastIndex((row) => row.item.type === "user_message");
      const lastUser = entries[lastUserIndex];
      let effectiveTurnId = event.turnId ?? lastUser?.turnId ?? null;

      if (isCompactionTurn(entries, effectiveTurnId)) {
        return { handled: Boolean(priorJob) };
      }

      const { errorMessages, closingAssistantText } = extractTurnTexts(entries, effectiveTurnId);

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
      const hasWarningMarker =
        event.outcome.kind === "completed" &&
        isAntigravityProvider(snapshot.provider) &&
        closingAssistantText.includes("⚠");
      const detected = detectRateLimitStop({
        outcome: event.outcome,
        errorMessages,
        closingAssistantText: hasWarningMarker
          ? trailingAntigravityWarning(closingAssistantText) ?? ""
          : closingAssistantText,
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

      const lastTurnIndex = effectiveTurnId
        ? entries.findLastIndex((row) => row.turnId === effectiveTurnId)
        : -1;
      const lastUserTurn = entries[lastUserIndex]?.turnId;
      if (
        detected &&
        effectiveTurnId &&
        lastUserIndex > lastTurnIndex &&
        (lastTurnIndex >= 0 || (lastUserTurn && lastUserTurn !== effectiveTurnId))
      ) {
        return { handled: true };
      }

      if (!detected || event.outcome.kind === "canceled") {
        if (priorJob && (event.outcome.kind !== "failed" || priorJob.status === "resuming")) {
          await this.retire(handle, snapshot, priorJob);
        }
        return { handled: false };
      }

      const model = agentModel(snapshot);
      const ultra = isOmpUltra(snapshot.provider, model);
      const stopMonthly = async () => {
        if (priorJob) await this.retire(handle, snapshot, priorJob);
        await this.reporter.reportFailure(event.agent, effectiveTurnId, detected.message, paseo, {
          notifyDirectly: event.outcome.kind !== "failed",
        });
        return { handled: true };
      };
      // Fallback may be disabled, unsafe or rejected. Never requeue this stop as a short retry.
      if (ultra && [detected.message, ...errorMessages].some(isMonthlyAllowanceError)) {
        await this.deps?.cooldownStore?.observeOmpQuota(this.deps.usageCache?.peekReports() ?? [], nowMs, true);
        return stopMonthly();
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

      // Eligibility gates automatic actions, not observation of an account-wide limit.
      const ultraReports = ultra ? await this.runProbe(paseo, snapshot) : null;
      if (ultraReports && (ultraMonthlyWindow(ultraReports, nowMs)?.exhausted ||
          this.deps?.cooldownStore?.peekActive(nowMs).some(c => c.provider === "omp" && c.scope))) {
        await this.deps?.cooldownStore?.observeOmpQuota(ultraReports, nowMs);
        return stopMonthly();
      }

      if (!(await isEligible(paseo, snapshot))) {
        if (priorJob) await this.retire(handle, snapshot, priorJob);
        return { handled: false };
      }

      const sameStop =
        priorJob !== null &&
        priorJob.lastSentAt !== null &&
        nowMs - timeMs(priorJob.lastSentAt) < AUTO_RESUME_SAME_STOP_MS;
      const attempts = sameStop ? priorJob.attempts : 0;

      if (hasWarningMarker && !detected.structured) {
        const reported = parseLastErrorMetadata(snapshot.metadata?.[LAST_ERROR_METADATA_KEY]);
        if (effectiveTurnId && reported?.turnId === effectiveTurnId && reported.retrySummary) {
          return { handled: true };
        }
        const risk = page?.error || page?.gap || page?.staleCursor
          ? { blocked: true as const, toolLabel: "无法核实中断回合的工具状态" }
          : detectUnsettledHighRiskTool(entries, effectiveTurnId, closingAssistantText);
        if (risk.blocked) {
          if (priorJob) await this.retire(handle, snapshot, priorJob);
          await this.reporter.reportFailure(event.agent, effectiveTurnId, detected.message, paseo, {
            notifyDirectly: true,
            retrySummary: {
              disposition: "side_effect_blocked",
              category: "side_effect_blocked",
              attempts,
              maxAttempts: AUTO_RESUME_MAX_ATTEMPTS,
              blockedTool: risk.toolLabel,
              history: [],
            },
          });
          return { handled: true };
        }
      }

      if (attempts >= AUTO_RESUME_MAX_ATTEMPTS) {
        if (priorJob) await this.retire(handle, snapshot, priorJob);
        const exhaustedMsg = `自动续跑已达 ${AUTO_RESUME_MAX_ATTEMPTS} 次上限，仍触发配额限制：${detected.message}`;
        await this.reporter.reportFailure(event.agent, effectiveTurnId, exhaustedMsg, paseo, {
          notifyDirectly: event.outcome.kind !== "failed",
        });
        return { handled: true };
      }

      const reports = ultraReports ?? await this.runProbe(paseo, snapshot);
      const stillStopped = async () => {
        const fresh = await refreshForRecovery(handle);
        const liveJob = readAgentAutoResumeState(
          (fresh?.metadata as Record<string, unknown> | null | undefined) ?? null,
        );
        return Boolean(
          fresh &&
            !this.disposed &&
            !isEnded(fresh) &&
            fresh.provider === snapshot.provider &&
            agentModel(fresh) === model &&
            fresh.lastUserMessageAt === snapshot.lastUserMessageAt &&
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
      const readiness = evaluateUsageReadiness({
        provider: snapshot.provider,
        model,
        reports,
        nowMs,
        providerMeta,
        weeklyCutoffPct: policyCfg.policy.weeklyCutoffPct,
        sessionCutoffPct: policyCfg.policy.sessionCutoffPct,
        excludeFreePlans: policyCfg.policy.excludeFreePlans,
        allowCreditsBurn: policyCfg.providerControls[snapshot.provider]?.allowCreditsBurn === true,
        knownProtectedProviders,
        knownCreditsProviders,
      });

      if (readiness.status === "blocked") {
        if (priorJob) await this.retire(handle, snapshot, priorJob);
        return { handled: false };
      }

      const resetAtMs =
        readiness.status === "exhausted"
          ? (readiness.resetsAtMs ?? detected.resetAtMs)
          : detected.resetAtMs;

      const waitMs =
        resetAtMs !== null
          ? Math.max(0, resetAtMs - nowMs)
          : readiness.status === "exhausted"
            ? Number.POSITIVE_INFINITY
            : 0;

      // Record runtime auto-cooldown on the exhausted slot so new sessions & sibling failovers
      // immediately bypass this account until reset (capped at 6h; live quota handles weekly cutoffs).
      if (
        this.deps?.cooldownStore &&
        (readiness.status === "exhausted" || (resetAtMs !== null && !detected.transient))
      ) {
        const maxAutoCooldownMs = 6 * 3_600_000;
        const untilMs =
          resetAtMs !== null && resetAtMs > nowMs
            ? Math.min(resetAtMs, nowMs + maxAutoCooldownMs)
            : nowMs + 30 * 60_000;
        await this.deps.cooldownStore
          .setCooldown({
            provider: snapshot.provider,
            untilMs,
            reason: sanitizeCooldownReason(
              readiness.status === "exhausted"
                ? `${readiness.windowLabel} 已用满`
                : detected.message,
            ),
            nowMs,
          })
          .catch(() => {});
      }

      // Routed session mid-session automatic failover when wait >= threshold (default 30m)
      // and another healthy subscription candidate exists in the same route.
      if (readiness.status === "exhausted" || (resetAtMs !== null && !detected.transient)) {
        const failover = await this.tryInRouteAutoFailover({
          paseo,
          handle,
          snapshot,
          model,
          entries,
          turnId: effectiveTurnId,
          reports,
          waitMs,
          reasonText:
            readiness.status === "exhausted"
              ? `${readiness.windowLabel} 已用满`
              : detected.message,
          nowMs,
        });
        if (failover.switched) return { handled: true };
        if (failover.blockedBySideEffect) {
          if (priorJob) await this.retire(handle, snapshot, priorJob);
          await this.reporter.reportFailure(
            event.agent,
            effectiveTurnId,
            `限额中断且含未落盘高风险操作，已暂停自动切模：${detected.message}`,
            paseo,
          );
          return { handled: true };
        }
      }

      const botHandoffThresholdMs =
        this.getConfig().recovery.botHandoffThresholdMinutes * 60_000 ||
        AUTO_RESUME_WAIT_THRESHOLD_MS;
      const needsBotHandoff =
        readiness.status === "exhausted" &&
        !shouldWaitForReset(resetAtMs, nowMs, botHandoffThresholdMs);

      if (needsBotHandoff) {
        if (
          priorJob?.mode === "delegated" &&
          nowMs - timeMs(priorJob.stoppedAt) < AUTO_RESUME_SAME_STOP_MS
        ) {
          return { handled: true };
        }

        const jobId = randomUUID().slice(0, 12);
        const nowIso = new Date(nowMs).toISOString();
        const selfServerId = await paseo.hosts
          .list()
          .then((res) => res.self?.serverId ?? null)
          .catch(() => null);
        const labels = (snapshot.labels as Record<string, string> | null | undefined) ?? {};
        const title = (snapshot.title?.trim() || snapshot.id.slice(0, 8)).slice(0, 160);

        if (!(await stillStopped())) return { handled: true };
        const delegatedState: AutoResumeState = {
          ...(effectiveTurnId ? { stopTurnId: effectiveTurnId } : {}),
          runtimeModel: snapshot.runtimeInfo?.model ?? null,
          jobId,
          mode: "delegated",
          provider: snapshot.provider,
          model,
          windowId: readiness.windowId,
          windowLabel: readiness.windowLabel,
          reasonMessage: detected.message,
          stoppedAt: nowIso,
          dueAt: new Date(nowMs + AUTO_RESUME_DELEGATE_TIMEOUT_MS).toISOString(),
          resetAt: resetAtMs !== null ? new Date(resetAtMs).toISOString() : null,
          baseline: snapshot.lastUserMessageAt ?? nowIso,
          attempts: 0,
          maxAttempts: AUTO_RESUME_MAX_ATTEMPTS,
          verifyChecks: 0,
          lastSentAt: nowIso,
          status: "waiting",
          statusNote: "正在通知归属 Bot 处理本次限额",
          delegatedBot: null,
        };
        await handle.setMetadata({
          [AUTO_RESUME_METADATA_KEY]: delegatedState as unknown as JsonValue,
          [LEGACY_AUTO_RESUME_METADATA_KEY]: null,
          [LAST_ERROR_METADATA_KEY]: null,
          [ERROR_ACK_AT_METADATA_KEY]: nowIso,
        });
        await this.track(snapshot, delegatedState);

        let handoff: BotHandoffResult;
        try {
          if (!(await this.canDelegate(paseo, snapshot.id, jobId))) return { handled: true };
          const reportToChatId = await resolveReportToChatId(paseo, snapshot);
          handoff = await this.runHandoff(
            paseo,
            {
              agentId: snapshot.id,
              serverId: selfServerId,
              workspaceId: snapshot.workspaceId ?? null,
              title,
              cwd: snapshot.cwd ?? null,
              provider: snapshot.provider,
              model,
              currentModeId: (snapshot as { currentModeId?: string | null }).currentModeId ?? null,
              parentAgentId: labels["paseo.parent-agent-id"] ?? null,
              parentServerId: labels["paseo.parent-server-id"] ?? null,
              reportToChatId,
              windowLabel: readiness.windowLabel,
              resetAtIso: resetAtMs !== null ? new Date(resetAtMs).toISOString() : null,
              resetCountdown:
                resetAtMs !== null ? formatAutoResumeCountdown(resetAtMs, nowMs) : null,
              reasonMessage: detected.message,
              usageSummaryLines: formatUsageSummaryLines(reports),
              jobId,
            },
            () => this.canDelegate(paseo, snapshot.id, jobId),
          );
        } catch (error) {
          if (!(await this.canDelegate(paseo, snapshot.id, jobId))) return { handled: true };
          await this.retire(handle, snapshot, delegatedState);
          const reason = error instanceof Error ? error.message : "通知归属 Bot 失败";
          await this.reporter.reportFailure(
            event.agent,
            effectiveTurnId,
            `配额重置超过 5 小时，交回 Bot 处理失败（${reason}）：${detected.message}`,
            paseo,
          );
          return { handled: true };
        }
        if (await this.canDelegate(paseo, snapshot.id, jobId)) {
          const delivered: AutoResumeState = {
            ...delegatedState,
            delegatedBot: handoff.botName,
            statusNote: `重置超过 5 小时且无自动候选，已交由 ${handoff.botName} 判断并切换模型`,
          };
          await handle.setMetadata({
            [AUTO_RESUME_METADATA_KEY]: delivered as unknown as JsonValue,
          });
          await this.track(snapshot, delivered);
        }
        return { handled: true };
      }

      const verifying = readiness.status === "unverifiable";
      const dueAtMs = computeDueAtMs({
        resetAtMs,
        transient: detected.transient && readiness.status === "ready",
        attempts,
        verifyChecks: 0,
        verifying,
        agentId: snapshot.id,
        nowMs,
      });

      const nextState: AutoResumeState = {
        ...(effectiveTurnId ? { stopTurnId: effectiveTurnId } : {}),
        runtimeModel: snapshot.runtimeInfo?.model ?? null,
        jobId: sameStop && priorJob ? priorJob.jobId : randomUUID().slice(0, 12),
        mode: "wait",
        provider: snapshot.provider,
        model,
        windowId: readiness.status === "exhausted" ? readiness.windowId : null,
        windowLabel:
          readiness.status === "exhausted" || readiness.status === "ready"
            ? readiness.windowLabel
            : null,
        reasonMessage: detected.message,
        stoppedAt: sameStop && priorJob ? priorJob.stoppedAt : new Date(nowMs).toISOString(),
        dueAt: new Date(dueAtMs).toISOString(),
        resetAt: resetAtMs !== null ? new Date(resetAtMs).toISOString() : null,
        baseline: snapshot.lastUserMessageAt ?? new Date(nowMs).toISOString(),
        attempts,
        maxAttempts: AUTO_RESUME_MAX_ATTEMPTS,
        verifyChecks: 0,
        lastSentAt: sameStop && priorJob ? priorJob.lastSentAt : null,
        status: verifying ? "verifying" : "waiting",
        statusNote:
          readiness.status === "unverifiable"
            ? "配额暂不可读，将在核验余量后自动续跑"
            : readiness.status === "exhausted"
              ? `${readiness.windowLabel} 已用满，等待重置后自动续跑`
              : "瞬时限流，冷却后核验余量续跑",
        delegatedBot: null,
      };

      await handle.setMetadata({
        [AUTO_RESUME_METADATA_KEY]: nextState as unknown as JsonValue,
        [LEGACY_AUTO_RESUME_METADATA_KEY]: null,
        [LAST_ERROR_METADATA_KEY]: null,
      });
      await this.track(snapshot, nextState);
      return { handled: true };
    });
  }

  async tick(paseo: Paseo): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      await this.ensureAttached(paseo);
      if (this.indexDirty) await this.saveIndex().catch(() => {});
      if (!this.indexed.size) return;

      const sentPerProvider = new Map<string, number>();
      let cachedReports: NormalizedUsageReport[] | null = null;
      const probed = new Set<string>();
      const agentIds = Array.from(this.indexed);

      for (const agentId of agentIds) {
        await this.serialize(agentId, async () => {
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
          if (timeMs(job.dueAt) > nowMs) return;
          if (job.mode === "delegated") {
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
              { notifyDirectly: true },
            );
            return;
          }

          if ((sentPerProvider.get(snapshot.provider) ?? 0) >= MAX_RESUMES_PER_PROVIDER_PER_TICK) {
            return;
          }

          const isProviderBlockedByPolicy = async (providerId: string): Promise<boolean> => {
            const cfg = this.getConfig();
            if (cfg.providerControls[providerId]?.paused) return true;
            const disabledFamilies = cfg.cluster.disabledFamilies;
            if (disabledFamilies.length === 0) return false;
            const meta = this.deps?.usageCache
              ? await this.deps.usageCache.getProviderMeta().catch(() => [])
              : [];
            const metaUnavailable = this.deps?.usageCache?.peekProviderMetaUnavailable() ?? false;
            const family = resolveKnownFamilyOrFailClosed(providerId, meta, metaUnavailable);
            return family === null || isFamilyDisabled(family, disabledFamilies);
          };

          if (await isProviderBlockedByPolicy(snapshot.provider)) {
            await this.retire(handle, snapshot, job);
            return;
          }
          const activeCooldowns = this.deps?.cooldownStore
            ? await this.deps.cooldownStore.listActive(nowMs).catch(() => [])
            : [];
          const activeCooldown = activeCooldowns.find((c) => appliesToModel(c, snapshot.provider, agentModel(snapshot)));
          if (activeCooldown) {
            const untilMs = Date.parse(activeCooldown.untilIso);
            if (Number.isFinite(untilMs) && untilMs > nowMs) {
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

          if (cachedReports === null || (isAntigravityProvider(snapshot.provider) && !probed.has(snapshot.provider))) {
            cachedReports = await this.runProbe(paseo, snapshot);
            probed.add(snapshot.provider);
          }

          const dispatchable = async () => {
            const fresh = await refreshForRecovery(handle);
            if (!fresh || this.disposed || this.canceling.has(`${agentId}/${job.jobId}`)) {
              return false;
            }
            const liveJob = await this.currentJob(paseo, handle, fresh);
            return (
              liveJob?.jobId === job.jobId &&
              !fresh.activeTurn &&
              fresh.status !== "running" &&
              fresh.status !== "initializing"
            );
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
          const policyCfg = this.getConfig();
          const resumeSnap =
            !this.deps?.probeUsage && this.deps?.usageCache
              ? this.deps.usageCache.peekUsageSnapshot()
              : null;
          const readiness = evaluateUsageReadiness({
            provider: snapshot.provider,
            model,
            reports: cachedReports,
            nowMs,
            providerMeta,
            weeklyCutoffPct: policyCfg.policy.weeklyCutoffPct,
            sessionCutoffPct: policyCfg.policy.sessionCutoffPct,
            excludeFreePlans: policyCfg.policy.excludeFreePlans,
            allowCreditsBurn: policyCfg.providerControls[snapshot.provider]?.allowCreditsBurn === true,
            knownProtectedProviders,
            knownCreditsProviders,
            snapshotFetchedAtMs:
              resumeSnap !== null && resumeSnap.fetchedAtMs > 0 ? resumeSnap.fetchedAtMs : null,
            creditsBurnFreshTtlMs: 60_000,
          });

          if (readiness.status === "blocked") {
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
              readiness.detail,
              paseo,
              { notifyDirectly: true },
            );
            return;
          }

          if (readiness.status === "exhausted") {
            const nextDueMs = computeDueAtMs({
              resetAtMs: readiness.resetsAtMs,
              transient: false,
              attempts: job.attempts,
              verifyChecks: job.verifyChecks,
              verifying: readiness.resetsAtMs === null,
              agentId: snapshot.id,
              nowMs,
            });
            const updated: AutoResumeState = {
              ...job,
              windowId: readiness.windowId,
              windowLabel: readiness.windowLabel,
              resetAt:
                readiness.resetsAtMs !== null
                  ? new Date(readiness.resetsAtMs).toISOString()
                  : job.resetAt,
              dueAt: new Date(nextDueMs).toISOString(),
              status: "waiting",
              statusNote:
                readiness.resetsAtMs !== null
                  ? `${readiness.windowLabel} 仍已用满，顺延至 ${formatWallClock(nextDueMs)} 复查`
                  : `${readiness.windowLabel} 仍已用满，稍后复查`,
            };
            await handle.setMetadata({
              [AUTO_RESUME_METADATA_KEY]: updated as unknown as JsonValue,
            });
            await this.track(snapshot, updated);
            return;
          }

          if (readiness.status === "unverifiable") {
            const nextChecks = job.verifyChecks + 1;
            if (nextChecks >= AUTO_RESUME_MAX_VERIFY_CHECKS) {
              await this.retire(handle, snapshot, job);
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
                { notifyDirectly: true },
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
              nowMs,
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

          const nextAttempts = job.attempts + 1;
          const nowIso = new Date(nowMs).toISOString();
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
          await this.track(snapshot, resumingState);

          if (!(await dispatchable())) return;
          if (await isProviderBlockedByPolicy(snapshot.provider)) {
            await this.retire(handle, snapshot, job);
            return;
          }
          try {
            await applyRecoveryFastTier({
              handle,
              agent: snapshot,
              config: this.getConfig(),
              cache: this.deps?.usageCache,
              report: cachedReports.find(r => matchesUsage(r, snapshot.provider, agentModel(snapshot))),
              usingCreditsBurn: readiness.usingCreditsBurn,
              nowMs,
            });
            await handle.send(AUTO_RESUME_DEFAULT_PROMPT, {
              messageId: buildAutoResumeMessageId(job.jobId, nextAttempts),
              activeTurnBehavior: "queue",
            });
            sentPerProvider.set(
              snapshot.provider,
              (sentPerProvider.get(snapshot.provider) ?? 0) + 1,
            );
          } catch (error) {
            const errMsg = error instanceof Error ? error.message : "续跑发送失败";
            if (nextAttempts >= job.maxAttempts) {
              await this.retire(handle, snapshot, job);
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
                nowMs,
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
