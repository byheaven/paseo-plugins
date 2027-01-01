import { isDeepStrictEqual } from "node:util";
import { randomBytes } from "node:crypto";
import type { PluginHandlerContext, PluginHookAgent, PluginTurnOutcome } from "@getpaseo/plugin/server";
import type { JsonValue } from "@getpaseo/protocol/agent-types";
import { hasGuardLabel, isEnabledFlag, labelToken } from "../shared/label-guards";
import { isReviewDispatch } from "./dispatch-guard";
import { extractParentAgentLink, shouldGuardDispatch } from "../shared/agent-helpers";
import { readAgentAutoResumeState } from "../shared/auto-resume";
import { residentBot } from "../shared/bot-identity";
import { isCompactionTurn, isCompactionUserMessage } from "../shared/compaction";
import {
  CYBER_POLICY_FAILOVER_COOLDOWN_MS,
  CYBER_POLICY_FAILOVER_MAX_SWITCHES,
  CYBER_POLICY_FAILOVER_METADATA_KEY,
  buildCyberPolicyFailoverPrompt,
  buildCyberPolicyTerminalMessage,
  collectCatalogNonOpenAiCandidates,
  collectConfiguredNonOpenAiCandidates,
  detectCyberPolicyStop,
  isAntigravityReportFresh,
  isCyberPolicyErrorText,
  isOpenAiSourceSession,
  isOpenAiTarget,
  minUntaggedRowIndex,
  parseCyberPolicyFailoverRecord,
  type CyberPolicyFailoverRecord,
} from "../shared/cyber-policy-failover";
import { isTurnSuppressedByStreamGuard } from "../shared/stream-guard";
import { isTurnSuppressedByLocalStreamGuardStore } from "./stream-guard-store";
import {
  ERROR_RETRY_MAX_ATTEMPTS,
  checkErrorRetryEligibility,
  readAgentErrorRetryState,
  type ErrorRetrySummary,
} from "../shared/error-retry";
import { resolveProviderSwitchMode } from "../shared/mode-mapping";
import {
  resolveModelFamily,
  resolveProviderBaseFamily,
  type ProviderCooldownEntry,
  type ProviderRuntimeMeta,
} from "../shared/provider-family";
import {
  AUTO_RESUME_METADATA_KEY,
  CODEX_CREDITS_TIER_PROVIDER_KEY,
  ERROR_ACK_AT_METADATA_KEY,
  ERROR_RETRY_METADATA_KEY,
  LAST_ERROR_METADATA_KEY,
  LEGACY_AUTO_RESUME_METADATA_KEY,
  LEGACY_ERROR_RETRY_METADATA_KEY,
  ROUTE_FAILOVER_MESSAGE_PREFIX,
  classifySessionOrigin,
  SMART_ROUTER_ROUTE_METADATA_KEY,
  parseLastErrorMetadata,
  hasNoCreditsBurnOptOut,
  parseRouteProvenance,
} from "../shared/route-metadata";
import type { HostProviderCatalogEntry } from "../shared/rpc";
import {
  DEFAULT_SMART_ROUTER_CONFIG,
  type RouteCandidate,
  type SmartRouteConfig,
  type SmartRouterConfig,
} from "../shared/settings";
import {
  lookupModelThinkingOptionIds,
  resolveEffectiveThinkingOption,
} from "../shared/thinking-mapping";
import type { NormalizedUsageReport } from "../shared/usage-types";
import type { ProviderServiceStatus, ProviderStatusFamily } from "../shared/provider-status";
import type { CooldownStore } from "./cooldown-store";
import type { DecisionLogStore } from "./decision-log";
import { reportBlockedStop } from "./blocked-stop";
import type { EscalatedAgentLike, FailureReporter } from "./failure-reporter";
import type { ProviderStatusCollector } from "./provider-status";
import { resolveHostRoute } from "./omp-auth";
import { verifyStrictSlotAdmission } from "./route-hook";
import { switchAgentProviderInPlace, type ProviderSwitchParams } from "./provider-switch";
import {
  commitRecoverySwitch,
  defaultAgentRecoveryLock,
  hasExceededRecoverySwitchBudget,
  inspectStopTurnSafety,
  stopTurnPosition,
  releaseRecoverySwitchIfUnchanged,
  reserveRecoverySwitch,
  type AgentRecoveryLock,
} from "./recovery-switches";
import {
  agentModel,
  isEnded,
  isSameWorkspaceChild,
  recoveryError,
  refreshForRecovery,
  timeMs,
  type ResumeAgent,
} from "./resume-lifecycle";
import { readLocalDisabledProviders, type SmartRouterUsageCache } from "./usage-cache";

type Paseo = PluginHandlerContext["paseo"];

const RECOVERY_SCAN_WINDOW_MS = 10 * 60_000;

function extractTurnErrorMessages(
  entries: readonly unknown[],
  turnId: string | null,
): string[] {
  const errorMessages: string[] = [];
  const minUntaggedIdx = minUntaggedRowIndex(entries, turnId);

  for (let i = 0; i < entries.length; i += 1) {
    const raw = entries[i];
    if (!raw || typeof raw !== "object") continue;
    const row = raw as { turnId?: string | null; item?: Record<string, unknown> };
    if (turnId && row.turnId && row.turnId !== turnId) continue;
    if (!row.turnId && i <= minUntaggedIdx) continue;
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
    } else if (
      item.type === "assistant_message" &&
      typeof item.text === "string" &&
      item.text.trimStart().startsWith("[System Error]")
    ) {
      errorMessages.push(item.text.trim());
    }
  }

  return errorMessages;
}

type StreamGuardSuppressionCheck = (
  agentId: string,
  turnId: string | null | undefined,
  metadata: Readonly<Record<string, unknown>> | null | undefined,
  referenceMs: number,
  lastUserMessageAt?: string | null,
) => boolean;

function isCyberStopSuppressedByStreamGuard(
  agent: ResumeAgent,
  turnId: string | null | undefined,
  occurredAt: number,
  check?: StreamGuardSuppressionCheck,
): boolean {
  const effectiveTurnId = turnId ?? agent.lastSettledTurnId ?? null;
  if (check?.(agent.id, effectiveTurnId, agent.metadata, occurredAt, agent.lastUserMessageAt)) {
    return true;
  }
  return (
    isTurnSuppressedByStreamGuard(
      agent.metadata,
      effectiveTurnId,
      occurredAt,
      agent.lastUserMessageAt,
    ) ||
    isTurnSuppressedByLocalStreamGuardStore(
      agent.id,
      effectiveTurnId,
      occurredAt,
      agent.lastUserMessageAt,
    )
  );
}

function recentCyberPolicyStop(
  agent: ResumeAgent,
  nowMs: number,
  source: "snapshot" | "listing",
  isStreamGuardSuppressed?: StreamGuardSuppressionCheck,
) {
  if (
    ((agent.background || agent.internal) && !extractParentAgentLink(agent) && !reviewLocked(agent, "")) ||
    agent.attentionReason === "finished" ||
    readAgentAutoResumeState(agent.metadata) ||
    readAgentErrorRetryState(agent.metadata)
  ) {
    return null;
  }
  const error = recoveryError(agent, source);
  if (!error || !isCyberPolicyErrorText(error.message)) return null;
  const nativeAt = agent.attentionReason === "error" ? timeMs(agent.attentionTimestamp) : 0;
  const occurredAt = nativeAt || error.occurredAt;
  const stored = parseLastErrorMetadata(agent.metadata?.[LAST_ERROR_METADATA_KEY]);
  const prior = parseCyberPolicyFailoverRecord(
    agent.metadata?.[CYBER_POLICY_FAILOVER_METADATA_KEY],
  );
  if (
    !occurredAt ||
    occurredAt > nowMs ||
    nowMs - occurredAt > RECOVERY_SCAN_WINDOW_MS ||
    occurredAt <= timeMs(agent.lastUserMessageAt) ||
    occurredAt <= timeMs(agent.metadata?.[ERROR_ACK_AT_METADATA_KEY]) ||
    (prior && timeMs(prior.at) >= occurredAt) ||
    (stored?.retrySummary && timeMs(stored.occurredAt) >= occurredAt) ||
    isCyberStopSuppressedByStreamGuard(agent, error.turnId, occurredAt, isStreamGuardSuppressed)
  ) {
    return null;
  }
  return {
    outcome: { kind: "failed" as const, error: { message: error.message } },
    turnId: error.turnId,
    recovery: { occurredAt, model: agentModel(agent) },
  };
}

function reviewLocked(agent: EscalatedAgentLike, text: string): boolean {
  const { labels, metadata } = agent;
  return isReviewDispatch(agent.title ?? null, text, labels) ||
    [agent.title, text].some((value) => /^\s*(?:(?:independent|cross[- ]family)\s+)?judge\b/i.test(value ?? "")) ||
    isReviewDispatch(null, "", metadata) ||
    [metadata?.[AUTO_RESUME_METADATA_KEY], metadata?.[LEGACY_AUTO_RESUME_METADATA_KEY]].some((state) =>
      (state as { delegationGuard?: { familyLocked?: unknown } } | undefined)?.delegationGuard?.familyLocked === true) ||
    [metadata, labels].some((fields) =>
      hasGuardLabel(fields, "familyLocked", isEnabledFlag) ||
      hasGuardLabel(fields, "workflow.familyLocked", isEnabledFlag) ||
      hasGuardLabel(fields, "workflow.family-locked", isEnabledFlag) ||
      (fields?.delegationGuard as { familyLocked?: unknown } | undefined)?.familyLocked === true);
}

interface ProducerIndependenceConstraint {
  readonly unavailable: boolean;
  readonly blockedFamilies: ReadonlySet<string>;
}

async function resolveProducerIndependenceConstraint(
  paseo: Paseo,
  sources: EscalatedAgentLike[],
  meta: readonly ProviderRuntimeMeta[],
): Promise<ProducerIndependenceConstraint> {
  const blockedFamilies = new Set<string>();
  const checked = new Set<string>();
  let selfServerId: string | null | undefined;
  for (const source of sources) {
    for (const fields of [source.metadata, source.labels]) {
      for (const [key, value] of Object.entries(fields ?? {})) {
        if (!/^(?:(?:workflow|paseo|smart-router)\.)?(?:parent|producer)[-_.]?(?:model[-_.]?family|family|provider|model)$/i.test(labelToken(key))) continue;
        if (typeof value !== "string") return { unavailable: true, blockedFamilies };
        const hint = labelToken(value).toLowerCase();
        const producer = resolveModelFamily(hint, hint, meta);
        if (producer === "other") return { unavailable: true, blockedFamilies };
        blockedFamilies.add(producer);
      }
    }
    const parent = extractParentAgentLink(source);
    if (!parent) {
      if (hasGuardLabel(source.labels, "paseo.parent-agent-id") || hasGuardLabel(source.labels, "paseo.parent-server-id")) {
        return { unavailable: true, blockedFamilies };
      }
      continue;
    }
    const cacheKey = `${parent.parentServerId ?? ""}:${parent.parentAgentId}`;
    if (checked.has(cacheKey)) continue;
    checked.add(cacheKey);

    if (selfServerId === undefined) {
      selfServerId = (await paseo.hosts.list().catch(() => null))?.self?.serverId ?? null;
    }
    const isRemote = Boolean(parent.parentServerId && parent.parentServerId !== selfServerId);
    let owner: ResumeAgent | null = null;
    if (isRemote) {
      const remote = await paseo.hosts?.client?.(parent.parentServerId!).catch(() => null);
      if (!remote) return { unavailable: true, blockedFamilies };
      try {
        owner = (await remote.agents.ref(parent.parentAgentId).refresh().catch(() => null))?.agent ?? null;
      } finally {
        await remote.dispose().catch(() => {});
      }
    } else {
      owner = (await paseo.agents.ref(parent.parentAgentId).refresh().catch(() => null))?.agent ?? null;
    }
    if (!owner || owner.id !== parent.parentAgentId || !owner.provider ||
        (!isRemote && source.workspaceId && owner.workspaceId === source.workspaceId)) {
      return { unavailable: true, blockedFamilies };
    }
    const producer = resolveModelFamily(owner.provider, agentModel(owner), meta);
    if (producer === "other") return { unavailable: true, blockedFamilies };
    blockedFamilies.add(producer);
  }
  return { unavailable: false, blockedFamilies };
}

function candidateConflictsWithConstraint(
  constraint: ProducerIndependenceConstraint,
  candidate: { provider: string; model: string },
  meta: readonly ProviderRuntimeMeta[],
): boolean {
  if (constraint.unavailable) return true;
  if (constraint.blockedFamilies.size === 0) return false;
  const family = resolveModelFamily(candidate.provider, candidate.model, meta);
  return family === "other" || constraint.blockedFamilies.has(family);
}

async function isEligibleForCyberPolicyFailover(
  paseo: Paseo,
  agent: ResumeAgent,
): Promise<boolean> {
  if (isEnded(agent)) return false;
  const isBot = residentBot(agent) !== null;
  let workspaceBackground = false;
  if (!isBot && agent.workspaceId) {
    const workspace = await paseo.workspaces
      .ref(agent.workspaceId)
      .refresh()
      .catch(() => null);
    if (!workspace) return false;
    workspaceBackground = workspace.background === true;
  }
  const sameWorkspaceChild = await isSameWorkspaceChild(paseo, agent);
  return checkErrorRetryEligibility({
    agent: {
      ...agent,
      parentAgentId: sameWorkspaceChild ? (agent.labels?.["paseo.parent-agent-id"] ?? "child") : null,
    },
    workspaceBackground,
  }).eligible;
}

interface ResolvedCyberTarget {
  provider: string;
  model: string;
  modeId: string | null;
  thinkingOptionId: string | null;
  providerOptions: Record<string, unknown> | null;
  guardPatch: Record<string, JsonValue> | null;
  tier: RouteCandidate["tier"] | null;
  reasonSummary: string;
  quotaSummary: string | null;
  routeName: string | null;
}

async function selectTargetFromPool(params: {
  strictNoCreditsBurn: boolean;
  revokedCreditsProviders?: ReadonlySet<string>;
  admit: (target: { provider: string; model: string }) => Promise<boolean>;
  route: SmartRouteConfig;
  source: ResumeAgent;
  sourceMode: string | null;
  sourceHasModes: boolean;
  isConfiguredPool: boolean;
  config: SmartRouterConfig;
  reports: readonly NormalizedUsageReport[];
  catalog: readonly HostProviderCatalogEntry[];
  availableProviders: ReadonlySet<string>;
  disabledProviders: ReadonlySet<string>;
  providerMeta: readonly ProviderRuntimeMeta[];
  providerMetaUnavailable: boolean;
  knownProtectedProviders: ReadonlySet<string>;
  knownCreditsProviders: ReadonlySet<string>;
  cooldowns: readonly ProviderCooldownEntry[];
  providerStatuses?: Readonly<Partial<Record<ProviderStatusFamily, ProviderServiceStatus>>>;
  nowMs: number;
  baseExclude: ReadonlyArray<{ provider: string; model?: string | null }>;
}): Promise<ResolvedCyberTarget | null> {
  const {
    route,
    source,
    sourceMode,
    sourceHasModes,
    isConfiguredPool,
    config,
    reports,
    catalog,
    availableProviders,
    disabledProviders,
    providerMeta,
    providerMetaUnavailable,
    knownProtectedProviders,
    knownCreditsProviders,
    cooldowns,
    providerStatuses,
    nowMs,
  } = params;

  if (route.candidates.length === 0) return null;

  const excludeCandidates: Array<{ provider: string; model?: string | null }> = [
    ...params.baseExclude,
  ];
  for (const cand of route.candidates) {
    if (isOpenAiTarget(cand.provider, cand.model, providerMeta, providerMetaUnavailable)) {
      excludeCandidates.push({ provider: cand.provider, model: cand.model });
    }
  }

  const effectivePolicy = { ...config.policy, excludeFreePlans: true };
  const sourceThinking = (source as { thinkingOptionId?: string | null }).thinkingOptionId ?? null;
  const maxIterations = Math.max(1, route.candidates.length);

  for (let i = 0; i < maxIterations; i += 1) {
    const resolved = resolveHostRoute({
      route,
      policy: effectivePolicy,
      reports,
      availableProviders,
      disabledProviders,
      disabledFamilies: config.cluster.disabledFamilies,
      providerControls: config.providerControls,
      providerMeta,
      providerMetaUnavailable,
      knownProtectedProviders,
      knownCreditsProviders,
      strictNoCreditsBurn: params.strictNoCreditsBurn,
      revokedCreditsProviders: params.revokedCreditsProviders,
      cooldowns,
      providerStatuses,
      preferSameFamily: null,
      forbidMetered: true,
      nowMs,
      excludeCandidates,
      requireHealthy: true,
    });

    if (!resolved.ok) return null;
    const { winner } = resolved;
    const winnerEval = resolved.evaluations.find(
      (e) => e.candidate.provider === winner.provider && e.candidate.model === winner.model,
    );

    const rejectWinner = () => {
      excludeCandidates.push({ provider: winner.provider, model: winner.model });
    };

    if (
      winnerEval?.usingCreditsBurn === true ||
      winnerEval?.isMetered === true ||
      isOpenAiTarget(winner.provider, winner.model, providerMeta, providerMetaUnavailable) ||
      !isAntigravityReportFresh(winner.provider, reports, nowMs, providerMeta) ||
      !(await params.admit(winner))
    ) {
      rejectWinner();
      continue;
    }

    const targetCatalog = catalog.find((entry) => entry.id === winner.provider);
    if (
      !targetCatalog?.available ||
      targetCatalog.disabled ||
      !targetCatalog.models.some((m) => m.id === winner.model)
    ) {
      rejectWinner();
      continue;
    }

    const effectiveSourceMode = sourceMode || (sourceHasModes ? null : "default");
    let modeId: string | null = null;
    let extraProviderOptions: Record<string, unknown> | undefined;
    let guardPatch: Record<string, JsonValue> | null = null;

    if (targetCatalog.modes.length > 0 || effectiveSourceMode) {
      if (
        !effectiveSourceMode &&
        !(config.policy.nativeUnattendedModeGuard && shouldGuardDispatch(source))
      ) {
        rejectWinner();
        continue;
      }
      const safeMode = resolveProviderSwitchMode({
        source: effectiveSourceMode ? { ...source, currentModeId: effectiveSourceMode } : source,
        guardEnabled: config.policy.nativeUnattendedModeGuard,
        nowMs,
        targetProviderOptions: winner.providerOptions,
        targetProvider: winner.provider,
        targetCandidateModeId: winner.modeId,
        targetProviderModes: targetCatalog.modes,
        providerMeta,
      });
      if (!safeMode) {
        rejectWinner();
        continue;
      }
      if (
        targetCatalog.modes.length > 0 &&
        (!safeMode.modeId || !targetCatalog.modes.some((m) => m.id === safeMode.modeId))
      ) {
        rejectWinner();
        continue;
      }
      modeId = safeMode.modeId ?? null;
      extraProviderOptions = safeMode.extraProviderOptions;
      guardPatch = safeMode.guardPatch as Record<string, JsonValue> | null;
    }

    const supportedThinking = lookupModelThinkingOptionIds(catalog, winner.provider, winner.model);
    const thinking = resolveEffectiveThinkingOption({
      requestedThinkingOptionId: isConfiguredPool ? null : sourceThinking,
      winnerDefaultThinkingOptionId: isConfiguredPool
        ? (winner.thinkingOptionId ?? sourceThinking)
        : undefined,
      supportedThinkingOptionIds: supportedThinking,
    });

    const mergedOptions: Record<string, unknown> = {
      ...winner.providerOptions,
      ...(extraProviderOptions ?? {}),
    };

    return {
      provider: winner.provider,
      model: winner.model,
      modeId,
      thinkingOptionId: thinking.thinkingOptionId ?? null,
      providerOptions: Object.keys(mergedOptions).length > 0 ? mergedOptions : null,
      guardPatch,
      tier: isConfiguredPool ? winner.tier : null,
      reasonSummary: winner.reasonSummary,
      quotaSummary: winner.quotaSummary,
      routeName: isConfiguredPool && route.id !== "__configured_non_openai__" ? route.name : null,
    };
  }

  return null;
}

export interface CyberPolicyFailoverCoordinatorDeps {
  now?: () => number;
  isEnabled?: () => boolean;
  handlingFailure?: (agentId: string) => boolean;
  isStreamGuardSuppressed?: StreamGuardSuppressionCheck;
  getConfig?: () => SmartRouterConfig;
  recoveryLock?: AgentRecoveryLock;
  usageCache?: SmartRouterUsageCache;
  cooldownStore?: CooldownStore;
  decisionLog?: DecisionLogStore;
  providerStatus?: ProviderStatusCollector;
  probeUsage?: (
    paseo: Paseo,
    options?: { forceRefresh?: boolean; requireFresh?: boolean; antigravityProviders?: "all" | readonly string[] },
  ) => Promise<NormalizedUsageReport[]>;
  readDisabledProviders?: () => Promise<ReadonlySet<string>>;
  checkAntigravityNoCredits?: (providerId: string) => Promise<boolean>;
  switchProvider?: (params: ProviderSwitchParams) => Promise<void>;
  onFailoverApplied?: (agentId: string, record: CyberPolicyFailoverRecord, paseo: Paseo) => void;
}

export class CyberPolicyFailoverCoordinator {
  private readonly recoveryLock: AgentRecoveryLock;
  private recovering: Promise<void> | undefined;
  private disposed = false;

  constructor(
    private readonly reporter: FailureReporter,
    private readonly deps?: CyberPolicyFailoverCoordinatorDeps,
  ) {
    this.recoveryLock = deps?.recoveryLock ?? defaultAgentRecoveryLock;
  }

  dispose(): void {
    this.disposed = true;
  }

  private nowMs(): number {
    return this.deps?.now ? this.deps.now() : Date.now();
  }

  private getConfig(): SmartRouterConfig {
    return this.deps?.getConfig ? this.deps.getConfig() : DEFAULT_SMART_ROUTER_CONFIG;
  }

  private async isOpenAiSource(provider: string, model: string | null): Promise<boolean> {
    if (isOpenAiSourceSession(provider, model)) return true;
    if (resolveProviderBaseFamily(provider) !== "other") return false;
    const meta = this.deps?.usageCache
      ? await this.deps.usageCache.getProviderMeta().catch(() => [])
      : [];
    return isOpenAiSourceSession(provider, model, meta);
  }

  async recover(paseo: Paseo): Promise<void> {
    if (this.disposed || this.deps?.isEnabled?.() === false) return;
    if (this.recovering) return this.recovering;
    const run = (async () => {
      let cursor: string | undefined;
      for (let pageCount = 0; pageCount < 20; pageCount += 1) {
        if (this.disposed || this.deps?.isEnabled?.() === false) return;
        const page = await paseo.agents
          .list({
            includeBackground: true,
            page: { limit: 100, ...(cursor ? { cursor } : {}) },
          })
          .catch(() => null);
        if (!page) break;
        for (const { agent } of page.entries) {
          if (this.disposed || this.deps?.isEnabled?.() === false) return;
          if (this.deps?.handlingFailure?.(agent.id)) continue;
          const missed = recentCyberPolicyStop(
            agent,
            this.nowMs(),
            "listing",
            this.deps?.isStreamGuardSuppressed,
          );
          if (!missed) continue;
          if (!(await this.isOpenAiSource(agent.provider, missed.recovery.model))) continue;
          await this.onTurnAfter(
            {
              agent: {
                ...agent,
                workspaceId: agent.workspaceId ?? null,
                parentAgentId: extractParentAgentLink(agent)?.parentAgentId ?? null,
                background: agent.background ?? false,
                metadata: agent.metadata ?? {},
              },
              ...missed,
            },
            paseo,
          ).catch((error) => {
            console.warn("[smart-router:cyber-policy-failover] reload recovery failed", agent.id, error);
          });
        }
        if (!page.pageInfo?.hasMore || !page.pageInfo.nextCursor) break;
        cursor = page.pageInfo.nextCursor;
      }
    })().finally(() => {
      if (this.recovering === run) this.recovering = undefined;
    });
    this.recovering = run;
    return run;
  }

  private serialize<T>(agentId: string, work: () => Promise<T>): Promise<T> {
    return this.recoveryLock.run(agentId, work);
  }

  private async reportTerminal(params: {
    agent: EscalatedAgentLike;
    policyReason?: string;
    turnId: string | null;
    rawError: string;
    message: string;
    nowIso: string;
    paseo: Paseo;
    notifyDirectly: boolean;
  }): Promise<void> {
    const summary: ErrorRetrySummary = {
      disposition: "non_retryable",
      ...(params.policyReason ? { policyReason: params.policyReason } : {}),
      category: "non_retryable",
      attempts: 0,
      maxAttempts: ERROR_RETRY_MAX_ATTEMPTS,
      history: [
        {
          attempt: 0,
          at: params.nowIso,
          error: params.rawError.trim().slice(0, 400) || "OpenAI cyberPolicy blocked request",
        },
      ],
    };
    await this.reporter.reportFailure(params.agent, params.turnId, params.message, params.paseo, {
      failureKind: "error",
      retrySummary: summary,
      notifyDirectly: params.notifyDirectly,
    });
  }

  async onTurnAfter(
    event: {
      agent: PluginHookAgent;
      outcome: PluginTurnOutcome;
      turnId: string | null;
      recovery?: { occurredAt: number; model: string | null };
    },
    paseo: Paseo,
  ): Promise<{ handled: boolean }> {
    if (event.outcome.kind !== "failed" || this.disposed) return { handled: false };
    if (this.deps?.isEnabled && !this.deps.isEnabled()) return { handled: false };

    return this.serialize(event.agent.id, async () => {
      const handle = paseo.agents.ref(event.agent.id);
      const snapshot = await refreshForRecovery(handle);
      if (!snapshot || this.disposed) return { handled: false };

      const sweeping = Boolean(event.recovery);
      const stillCurrent = (agent: ResumeAgent) => {
        if (this.disposed || this.deps?.isEnabled?.() === false) return false;
        if (!event.recovery) return true;
        const current = recentCyberPolicyStop(
          agent,
          this.nowMs(),
          "snapshot",
          this.deps?.isStreamGuardSuppressed,
        );
        return (
          !this.deps?.handlingFailure?.(agent.id) &&
          agent.provider === event.agent.provider &&
          current?.recovery.occurredAt === event.recovery.occurredAt &&
          current.recovery.model === event.recovery.model &&
          event.outcome.kind === "failed" &&
          current.outcome.error.message === event.outcome.error.message &&
          current.turnId === event.turnId
        );
      };
      if (!stillCurrent(snapshot)) return { handled: false };

      const currentModel = agentModel(snapshot);
      const sourceIsOpenAi = await this.isOpenAiSource(snapshot.provider, currentModel);

      const page = await handle.timeline
        .refetch({ direction: "tail", limit: 1, wholeTurns: true })
        .catch(() => null);
      const entries = Array.isArray(page?.entries) ? page.entries : [];
      const latestTurn = entries.findLast((row) => row.turnId)?.turnId;
      const effectiveTurnId = event.turnId ?? latestTurn ?? snapshot.lastSettledTurnId ?? null;
      if (
        isCyberStopSuppressedByStreamGuard(
          snapshot,
          effectiveTurnId,
          event.recovery?.occurredAt ?? this.nowMs(),
          this.deps?.isStreamGuardSuppressed,
        )
      ) {
        return { handled: false };
      }

      const compactionTurn = isCompactionTurn(entries, effectiveTurnId);
      const errorMessages = extractTurnErrorMessages(entries, effectiveTurnId);
      const detected = detectCyberPolicyStop({
        outcome: event.outcome,
        errorMessages,
        isCompactionTurn: compactionTurn,
      });
      if (!detected) return { handled: false };

      const prior = parseCyberPolicyFailoverRecord(
        snapshot.metadata?.[CYBER_POLICY_FAILOVER_METADATA_KEY],
      );
      if (prior && effectiveTurnId && prior.turnId === effectiveTurnId) {
        return { handled: true };
      }

      if (!sourceIsOpenAi) {
        return { handled: false };
      }

      const reported = parseLastErrorMetadata(snapshot.metadata?.[LAST_ERROR_METADATA_KEY]);
      if (effectiveTurnId && reported?.turnId === effectiveTurnId && reported.retrySummary) {
        return { handled: true };
      }

      if (
        isEnded(snapshot) ||
        snapshot.provider !== event.agent.provider ||
        (snapshot.activeTurn && snapshot.activeTurn.turnId !== effectiveTurnId)
      ) {
        return { handled: false };
      }

      if (
        sweeping &&
        event.recovery &&
        entries.some(
          (row) =>
            (row.provider && row.provider !== snapshot.provider) ||
            (row.item.type === "user_message" && !isCompactionUserMessage(row.item) && timeMs(row.timestamp) >= event.recovery!.occurredAt),
        )
      ) {
        return { handled: true };
      }

      const position = stopTurnPosition(entries, effectiveTurnId, snapshot);
      if (position === "superseded") return { handled: true };
      const otherTurn = position === "unlocated";

      const notifyDirectly = sweeping;
      const nowMs = this.nowMs();
      const nowIso = new Date(nowMs).toISOString();
      const sideEffect = await inspectStopTurnSafety({ handle, stopTurnId: effectiveTurnId, initialPage: page });
      if (otherTurn && (!sideEffect.blocked || sideEffect.cause === "tool")) return { handled: true };
      if (sideEffect.blocked) {
        if (sweeping) {
          const live = await refreshForRecovery(handle);
          if (!live || !stillCurrent(live)) return { handled: false };
        }
        await reportBlockedStop({
          reporter: this.reporter, paseo, snapshot, block: sideEffect, turnId: effectiveTurnId,
          error: detected.message, attempts: 0, maxAttempts: ERROR_RETRY_MAX_ATTEMPTS,
          nowMs: () => this.nowMs(), notifyDirectly, rules: this.getConfig().botHandoff.botRules,
          enabled: () => !this.disposed && this.deps?.isEnabled?.() !== false,
        });
        return { handled: true };
      }
      const request = entries.find((row) => row.item.type === "user_message")?.item;
      let text = request?.type === "user_message" ? request.text : "";
      if (page?.hasOlder && ![event.agent, snapshot].some((agent) => reviewLocked(agent, text))) {
        let curPage = page;
        for (let step = 0; step < 8 && curPage?.hasOlder && curPage.startCursor; step += 1) {
          const older = await handle.timeline
            .refetch({
              direction: "before",
              cursor: curPage.startCursor as never,
              limit: 25,
              wholeTurns: true,
            })
            .catch(() => null);
          if (!older || !Array.isArray(older.entries) || older.entries.length === 0) break;
          for (const row of older.entries) {
            if (row.item.type === "user_message" && row.item.text) {
              text = text ? `${row.item.text}\n${text}` : row.item.text;
            }
          }
          if ([event.agent, snapshot].some((agent) => reviewLocked(agent, text))) break;
          curPage = older;
        }
      }
      const reportIndependenceBlock = async (live: ResumeAgent) => {
        const reason = "Review independence cannot be guaranteed. Choose an independent model family manually.";
        const parent = [live, snapshot, event.agent].map(extractParentAgentLink).find(Boolean);
        await this.reportTerminal({
          agent: {
            ...live, parentAgentId: parent?.parentAgentId,
            labels: { ...(event.agent as EscalatedAgentLike).labels, ...snapshot.labels, ...live.labels },
          },
          policyReason: reason, message: reason, rawError: detected.message,
          turnId: effectiveTurnId, nowIso, paseo, notifyDirectly,
        });
      };
      const eligible = await isEligibleForCyberPolicyFailover(paseo, snapshot);
      if ([event.agent, snapshot].some((agent) => reviewLocked(agent, text)) ||
          (!eligible && (extractParentAgentLink(snapshot) || extractParentAgentLink(event.agent)))) {
        await reportIndependenceBlock(snapshot);
        return { handled: eligible };
      }
      if (!eligible) return { handled: false };

      if (prior) {
        const withinCooldown = nowMs - timeMs(prior.at) < CYBER_POLICY_FAILOVER_COOLDOWN_MS;
        const reachedCap = prior.count >= CYBER_POLICY_FAILOVER_MAX_SWITCHES;
        if (withinCooldown || reachedCap) {
          await this.reportTerminal({
            agent: event.agent,
            turnId: effectiveTurnId,
            rawError: detected.message,
            message: buildCyberPolicyTerminalMessage({
              reason: "loop_guard",
              detail: reachedCap
                ? `已达单会话 ${CYBER_POLICY_FAILOVER_MAX_SWITCHES} 次切换上限`
                : `上次已切至 ${prior.toProvider}/${prior.toModel}`,
              rawError: detected.message,
            }),
            nowIso,
            paseo,
            notifyDirectly,
          });
          return { handled: true };
        }
      }

      if (hasExceededRecoverySwitchBudget(snapshot.metadata, nowMs)) {
        await this.reportTerminal({
          agent: event.agent,
          turnId: effectiveTurnId,
          rawError: detected.message,
          message: buildCyberPolicyTerminalMessage({
            reason: "loop_guard",
            detail: "30 分钟内已达自动切模次数上限",
            rawError: detected.message,
          }),
          nowIso,
          paseo,
          notifyDirectly,
        });
        return { handled: true };
      }

      if (!this.getConfig().recovery.routeFailoverEnabled) {
        await this.reportTerminal({
          agent: event.agent,
          turnId: effectiveTurnId,
          rawError: detected.message,
          message: buildCyberPolicyTerminalMessage({
            reason: "failover_disabled",
            rawError: detected.message,
          }),
          nowIso,
          paseo,
          notifyDirectly,
        });
        return { handled: true };
      }

      const cache = this.deps?.usageCache;
      const usageQuery = {
        forceRefresh: false,
        requireFresh: true,
        waitBudgetMs: 7_500,
        antigravityProviders: "all" as const,
      };
      const probeReports = this.deps?.probeUsage
        ? this.deps.probeUsage(paseo, usageQuery)
        : cache
          ? cache.getUsageSnapshotForCreateHook(paseo, usageQuery).then((snap) => snap.reports)
          : Promise.resolve([]);

      const [
        reports,
        hostDisabled,
        cooldowns,
        hostProviders,
        providerMeta,
        knownProtectedProviders,
        knownCreditsProviders,
      ] = await Promise.all([
        probeReports.catch(() => []),
        (this.deps?.readDisabledProviders ?? readLocalDisabledProviders)().catch(() => null),
        this.deps?.cooldownStore
          ? this.deps.cooldownStore.listActive(nowMs).catch(() => null)
          : Promise.resolve([]),
        cache?.getHostProviders(paseo, { forceRefresh: true }).catch(() => null),
        cache?.getProviderMeta(true).catch(() => null),
        cache ? cache.getKnownProtectedProviders().catch(() => new Set<string>()) : Promise.resolve(new Set<string>()),
        cache ? cache.getKnownCreditsProviders().catch(() => new Set<string>()) : Promise.resolve(new Set<string>()),
      ]);

      // Re-verify live agent state after async probes so manual user takeover or concurrent switches win.
      const fresh = await refreshForRecovery(handle);
      if (
        !fresh ||
        !stillCurrent(fresh) ||
        fresh.provider !== snapshot.provider ||
        agentModel(fresh) !== currentModel ||
        fresh.lastUserMessageAt !== snapshot.lastUserMessageAt ||
        (fresh.activeTurn && fresh.activeTurn.turnId !== effectiveTurnId)
      ) {
        return { handled: true };
      }
      if (!(await isEligibleForCyberPolicyFailover(paseo, fresh))) {
        if (extractParentAgentLink(fresh) || reviewLocked(fresh, text)) await reportIndependenceBlock(fresh);
        return { handled: false };
      }

      const freshPrior = parseCyberPolicyFailoverRecord(
        fresh.metadata?.[CYBER_POLICY_FAILOVER_METADATA_KEY],
      );
      if (freshPrior && effectiveTurnId && freshPrior.turnId === effectiveTurnId) {
        return { handled: true };
      }

      if (!hostDisabled || !cooldowns || hostProviders?.catalogSource !== "snapshot" || !providerMeta) {
        await this.reportTerminal({
          agent: event.agent,
          turnId: effectiveTurnId,
          rawError: detected.message,
          message: buildCyberPolicyTerminalMessage({
            reason: "no_healthy_target",
            detail: "主机提供方或配额元数据暂不可用",
            rawError: detected.message,
          }),
          nowIso: new Date(this.nowMs()).toISOString(),
          paseo,
          notifyDirectly,
        });
        return { handled: true };
      }

      const selectNowMs = this.nowMs();
      const providerMetaUnavailable = cache?.peekProviderMetaUnavailable() ?? false;
      const disabledProviders = new Set<string>([
        ...hostDisabled,
        ...hostProviders.disabledProviders,
      ]);
      const excludeProviders = new Set<string>([fresh.provider]);
      const baseExclude: Array<{ provider: string; model?: string | null }> = [
        { provider: fresh.provider },
      ];
      if (freshPrior) {
        excludeProviders.add(freshPrior.fromProvider);
        baseExclude.push({ provider: freshPrior.fromProvider });
      }

      const routeMeta = parseRouteProvenance(fresh.metadata?.[SMART_ROUTER_ROUTE_METADATA_KEY]);
      const config = this.getConfig();
      if (!config.recovery.routeFailoverEnabled || !stillCurrent(fresh)) return { handled: false };
      const origin = classifySessionOrigin(fresh.metadata, config.routes);
      const isRouteBound = origin.kind === "routed_active" || origin.kind === "routed_missing";
      const ownRoute = origin.kind === "routed_active" ? origin.route : null;
      const sourceCatalog = hostProviders.catalog.find((c) => c.id === fresh.provider);
      const sourceHasModes = sourceCatalog ? sourceCatalog.modes.length > 0 : true;
      const sourceMode = fresh.currentModeId?.trim() || routeMeta?.modeId?.trim() || null;

      if (reviewLocked(fresh, text)) {
        await reportIndependenceBlock(fresh);
        return { handled: true };
      }
      const producerConstraint = await resolveProducerIndependenceConstraint(
        paseo,
        [event.agent, snapshot, fresh],
        providerMeta,
      );
      if (producerConstraint.unavailable) {
        await reportIndependenceBlock(fresh);
        return { handled: true };
      }
      let rejectedByIndependence = false;

      const admission = {
        ...this.deps, getConfig: () => this.getConfig(), isSettingsUsable: this.deps?.isEnabled,
      };
      const strictNoCreditsBurn = hasNoCreditsBurnOptOut(snapshot.metadata, snapshot.labels) ||
        hasNoCreditsBurnOptOut(fresh.metadata, fresh.labels);
      const commonArgs = {
        strictNoCreditsBurn,
        revokedCreditsProviders: cache?.peekRevokedCreditsBurnProviders(),
        admit: async (candidate: { provider: string; model: string }) => {
          if (candidateConflictsWithConstraint(producerConstraint, candidate, providerMeta)) {
            rejectedByIndependence = true;
            return false;
          }
          return (await verifyStrictSlotAdmission(fresh, candidate, admission, { required: strictNoCreditsBurn })).admitted;
        },
        source: fresh,
        sourceMode,
        sourceHasModes,
        config,
        reports,
        catalog: hostProviders.catalog,
        availableProviders: hostProviders.availableProviders,
        disabledProviders,
        providerMeta,
        providerMetaUnavailable,
        knownProtectedProviders,
        knownCreditsProviders,
        cooldowns,
        providerStatuses: this.deps?.providerStatus?.peekFreshStatuses(selectNowMs),
        nowMs: selectNowMs,
        baseExclude,
      };

      let target: ResolvedCyberTarget | null = null;

      // Pool 1: Route-bound sessions stay strictly inside their own route's enabled non-OpenAI
      // candidates (and fail closed if that route was deleted or has no healthy non-OpenAI
      // candidate — never escaping into other routes or pulling Claude from the host catalog, F8).
      if (isRouteBound) {
        if (ownRoute) {
          target = await selectTargetFromPool({
            ...commonArgs,
            route: ownRoute,
            isConfiguredPool: true,
          });
        }
      } else {
        // Pool 2: Unrouted sessions search non-OpenAI candidates from configured routes on this host.
        if (config.routes.length > 0) {
          const configuredCandidates = collectConfiguredNonOpenAiCandidates({
            routes: config.routes,
            policy: config.policy,
            providerMeta,
            providerMetaUnavailable,
            excludeProviders,
            skipRouteId: null,
          });
          if (configuredCandidates.length > 0) {
            target = await selectTargetFromPool({
              ...commonArgs,
              route: {
                id: "__configured_non_openai__",
                name: "configured",
                description: "",
                strategy: "priority",
                candidates: configuredCandidates,
              },
              isConfiguredPool: true,
            });
          }
        }

        // Pool 3: Live host catalog non-OpenAI subscription providers for unrouted sessions.
        if (!target) {
          const catalogCandidates = collectCatalogNonOpenAiCandidates({
            catalog: hostProviders.catalog,
            providerMeta,
            providerMetaUnavailable,
            excludeProviders,
          });
          if (catalogCandidates.length > 0) {
            target = await selectTargetFromPool({
              ...commonArgs,
              route: {
                id: "__catalog_non_openai__",
                name: "catalog",
                description: "",
                strategy: "priority",
                candidates: catalogCandidates,
              },
              isConfiguredPool: false,
            });
          }
        }
      }

      const actionNowMs = this.nowMs();
      const actionNowIso = new Date(actionNowMs).toISOString();

      if (!target) {
        if (rejectedByIndependence) {
          await reportIndependenceBlock(fresh);
          return { handled: true };
        }
        await this.reportTerminal({
          agent: event.agent,
          turnId: effectiveTurnId,
          rawError: detected.message,
          message: buildCyberPolicyTerminalMessage({
            reason: "no_healthy_target",
            detail: "非 OpenAI 订阅槽位均已达熔断、未就绪、已停用或模式不兼容",
            rawError: detected.message,
          }),
          nowIso: actionNowIso,
          paseo,
          notifyDirectly,
        });
        return { handled: true };
      }

      if (reviewLocked(fresh, text) || candidateConflictsWithConstraint(producerConstraint, target, providerMeta)) {
        await reportIndependenceBlock(fresh);
        return { handled: true };
      }

      const messageId = `${ROUTE_FAILOVER_MESSAGE_PREFIX}cyber-${actionNowMs.toString(36)}-${randomBytes(3).toString("hex")}`;
      const prompt = buildCyberPolicyFailoverPrompt({
        fromProvider: fresh.provider,
        fromModel: currentModel,
        toProvider: target.provider,
        toModel: target.model,
        routeName: target.routeName ?? routeMeta?.routeName ?? null,
      });

      const record: CyberPolicyFailoverRecord = {
        at: actionNowIso,
        turnId: effectiveTurnId,
        fromProvider: fresh.provider,
        fromModel: currentModel,
        toProvider: target.provider,
        toModel: target.model,
        count: (freshPrior?.count ?? 0) + 1,
      };

      const reservation = await reserveRecoverySwitch({
        handle,
        metadata: fresh.metadata,
        trigger: "cyber_policy_failover",
        fromProvider: fresh.provider,
        fromModel: currentModel,
        toProvider: target.provider,
        toModel: target.model,
        nowMs: actionNowMs,
      });

      const check = await verifyStrictSlotAdmission(
        fresh, target, admission, { handle, required: strictNoCreditsBurn },
      );
      const latest = await refreshForRecovery(handle);
      const superseded = !latest || !stillCurrent(latest) || latest.provider !== fresh.provider ||
        latest.lastUserMessageAt !== fresh.lastUserMessageAt || agentModel(latest) !== currentModel ||
        (latest.activeTurn && latest.activeTurn.turnId !== effectiveTurnId);
      if (
        superseded ||
        reviewLocked(latest, text) ||
        candidateConflictsWithConstraint(
          await resolveProducerIndependenceConstraint(paseo, [latest], providerMeta),
          target,
          providerMeta,
        )
      ) {
        await releaseRecoverySwitchIfUnchanged({ handle, switchId: reservation.id, expectedFromProvider: fresh.provider });
        if (!superseded) await reportIndependenceBlock(latest);
        return { handled: true };
      }
      try {
        if (!check.admitted || check.stillAdmitted?.() === false) throw new Error(check.reason);
        if (!check.strict && hasNoCreditsBurnOptOut(latest.metadata, latest.labels)) {
          throw new Error("Billing restrictions changed before switching provider.");
        }
        if (!stillCurrent(fresh) || !isDeepStrictEqual(config, this.getConfig())) {
          throw new Error("切换前路由设置已变更，已停止本次自动切换。");
        }
        await (this.deps?.switchProvider ?? switchAgentProviderInPlace)({
          agentId: fresh.id,
          provider: target.provider,
          model: target.model,
          modeId: target.modeId,
          thinkingOptionId: target.thinkingOptionId,
          providerOptions: target.providerOptions,
          text: prompt,
          messageId,
        });
      } catch (error) {
        await releaseRecoverySwitchIfUnchanged({
          handle,
          switchId: reservation.id,
          expectedFromProvider: fresh.provider,
        });
        if (check.admitted) {
          console.warn("[smart-router:cyber-policy-failover] provider switch failed", fresh.id, error);
        }
        const switchErr = error instanceof Error ? error.message : "切换请求被拒绝";
        await this.reportTerminal({
          agent: event.agent,
          turnId: effectiveTurnId,
          rawError: detected.message,
          message: buildCyberPolicyTerminalMessage({
            reason: check.admitted ? "switch_failed" : "no_healthy_target",
            detail: `${target.provider}/${target.model}: ${switchErr.slice(0, 100)}`,
            rawError: detected.message,
          }),
          nowIso: actionNowIso,
          paseo,
          notifyDirectly,
        });
        return { handled: true };
      }

      const metaPatch: Record<string, JsonValue> = {
        ...(target.guardPatch ?? {}),
        [CYBER_POLICY_FAILOVER_METADATA_KEY]: record as unknown as JsonValue,
        [AUTO_RESUME_METADATA_KEY]: null,
        [LEGACY_AUTO_RESUME_METADATA_KEY]: null,
        [ERROR_RETRY_METADATA_KEY]: null,
        [LEGACY_ERROR_RETRY_METADATA_KEY]: null,
        [CODEX_CREDITS_TIER_PROVIDER_KEY]: null,
        [LAST_ERROR_METADATA_KEY]: null,
        [ERROR_ACK_AT_METADATA_KEY]: actionNowIso,
      };

      if (routeMeta) {
        const updatedRoute = {
          ...routeMeta,
          switches: [
            ...routeMeta.switches,
            {
              at: actionNowIso,
              fromProvider: fresh.provider,
              fromModel: currentModel,
              toProvider: target.provider,
              toModel: target.model,
              reason: `OpenAI cyberPolicy 拦截，已自动跨家族切换（${target.reasonSummary}）`.slice(
                0,
                200,
              ),
              trigger: "cyber_policy_failover" as const,
            },
          ].slice(-10),
        };
        metaPatch[SMART_ROUTER_ROUTE_METADATA_KEY] = updatedRoute as unknown as JsonValue;
      }

      await commitRecoverySwitch({
        handle,
        switchId: reservation.id,
        fallbackRecords: reservation.records,
        extraPatch: metaPatch,
      }).catch((error) => {
        console.warn(
          "[smart-router:cyber-policy-failover] failed to persist failover metadata",
          fresh.id,
          error,
        );
      });

      void this.deps?.decisionLog?.append({
        at: actionNowIso,
        kind: "failover",
        routeId: routeMeta?.routeId ?? null,
        routeName: routeMeta?.routeName ?? null,
        agentId: fresh.id,
        agentTitle: fresh.title ?? null,
        provider: target.provider,
        model: target.model,
        thinkingOptionId: target.thinkingOptionId,
        serviceTier: null,
        tier: target.tier,
        reason: "mid_session_failover",
        reasonSummary: `OpenAI cyberPolicy 拦截，自动跨家族切模（${target.reasonSummary}）`.slice(
          0,
          240,
        ),
        quotaSummary: target.quotaSummary,
        fromProvider: fresh.provider,
        fromModel: currentModel,
      });

      this.deps?.onFailoverApplied?.(fresh.id, record, paseo);
      return { handled: true };
    });
  }
}
