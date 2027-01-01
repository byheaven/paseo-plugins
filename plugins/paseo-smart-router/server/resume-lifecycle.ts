import { setTimeout as delay } from "node:timers/promises";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import {
  extractParentAgentLink,
  resolveSameWorkspaceChild,
  type SameWorkspaceChildCandidate,
} from "../shared/agent-helpers";
import {
  buildAutoResumeMessageId,
  checkAgentEligibility,
  evaluateUsageReadiness,
  readAgentAutoResumeState,
  type AutoResumeState,
} from "../shared/auto-resume";
import { isCompactionUserMessage } from "../shared/compaction";
import {
  CODEX_CREDITS_TIER_PROVIDER_KEY,
  CODEX_FAST_MANAGED_METADATA_KEY,
  CODEX_FAST_PINNED_METADATA_KEY,
  DISMISSED_STOP_METADATA_KEY,
  ERROR_ACK_AT_METADATA_KEY,
  LAST_ERROR_METADATA_KEY,
  LEGACY_AUTO_RESUME_MESSAGE_PREFIX,
  LEGACY_DISMISSED_STOP_METADATA_KEY,
  hasNoCreditsBurnOptOut,
  parseCodexFastManagedMetadata,
  parseLastErrorMetadata,
} from "../shared/route-metadata";

import {
  classifyCodexFastSessionKind,
  evaluateCodexFastDecision,
  resolveProviderBillingMode,
} from "../shared/routing-engine";
import { isCodexFamily } from "../shared/provider-family";
import {
  canBurnCreditsForSession,
  parseStrictIsoTzMs,
  type SmartRouterConfig,
} from "../shared/settings";
import {
  hasConflictingUsageReports,
  hasPaidSubscriptionCredits,
  isProtectedPaidCreditsReport,
  type NormalizedUsageReport,
} from "../shared/usage-types";
import type { SmartRouterUsageCache } from "./usage-cache";

type Paseo = PluginHandlerContext["paseo"];
export type AgentHandle = ReturnType<Paseo["agents"]["ref"]>;
export type ResumeAgent = NonNullable<Awaited<ReturnType<AgentHandle["refresh"]>>>["agent"];

// Paseo persists live option patches. Revisit only tiers the router manages on this slot,
// never overwriting explicit caller pins or manual user tier edits except when credits burn mandates default.
export async function applyRecoveryFastTier(input: {
  handle: AgentHandle;
  agent: ResumeAgent;
  config: SmartRouterConfig;
  cache?: SmartRouterUsageCache;
  report: NormalizedUsageReport | undefined;
  usingCreditsBurn?: boolean;
  noCreditsBurn?: boolean;
  accountKey?: string | null;
  nowMs: number;
}): Promise<void> {
  const { handle, agent, config, cache, report, usingCreditsBurn } = input;
  const policy = config.policy.codexFast;
  const provider = agent.provider;
  const forced = agent.metadata?.[CODEX_CREDITS_TIER_PROVIDER_KEY] === provider;
  const pinned = agent.metadata?.[CODEX_FAST_PINNED_METADATA_KEY] === true;
  const managed = parseCodexFastManagedMetadata(agent.metadata?.[CODEX_FAST_MANAGED_METADATA_KEY]);
  const currentTier =
    typeof agent.options?.service_tier === "string" ? agent.options.service_tier : null;
  const thinkingOptionId =
    (agent as { thinkingOptionId?: string | null }).thinkingOptionId ?? null;
  const isPersistent = thinkingOptionId?.trim().toLowerCase() === "persistent";
  const routerStillOwnsTier =
    !pinned && managed?.provider === provider && currentTier === managed.serviceTier;
  const mandatoryPersistentDowngrade =
    isPersistent && !pinned && currentTier !== "default";
  if (!policy.enabled || (!usingCreditsBurn && !forced && !routerStillOwnsTier && !mandatoryPersistentDowngrade)) return;
  const accountKey =
    input.accountKey !== undefined
      ? input.accountKey
      : cache?.getStableAccountKey(provider, agentModel(agent));
  if (
    usingCreditsBurn &&
    !canBurnCreditsForSession(config.providerControls[provider], input.noCreditsBurn === true, {
      nowMs: input.nowMs,
      accountKey,
      providerId: provider,
      revokedProviders: cache?.peekRevokedCreditsBurnProviders(),
    })
  ) {
    throw new Error("已停用或无有效免费 credits 授权，取消本次续跑");
  }
  const sessionKind = classifyCodexFastSessionKind({
    parentAgentId: (agent as { parentAgentId?: string | null }).parentAgentId,
    internal: (agent as { internal?: boolean }).internal,
    background: (agent as { background?: boolean }).background,
    metadata: agent.metadata as Record<string, unknown> | null | undefined,
    labels: agent.labels,
  });
  const declaredAtMs = parseStrictIsoTzMs(policy.earlyResetDeclaredAt);
  const reboundedAfterDeclaredAt =
    cache?.hasConfirmedReboundAfter(provider, declaredAtMs, accountKey) === true;
  const decision = evaluateCodexFastDecision({
    policy,
    routingPolicy: config.policy,
    report,
    nowMs: input.nowMs,
    usingCreditsBurn,
    sessionKind,
    thinkingOptionId,
    reboundedAfterDeclaredAt,
    prevFastOn: cache?.peekCodexFastPrevStateByProvider()[provider] ??
      (provider === "codex" ? cache?.peekCodexFastPrevState() : undefined),
  });
  let updatedTier: string | null = null;
  const mandatoryStandard =
    Boolean(usingCreditsBurn) || decision.detail === "persistent_no_fast";
  if (mandatoryStandard) {
    if (currentTier !== decision.serviceTier) {
      // Mandatory credits-burn and persistent downgrades fail closed if setOptions fails (H5).
      await handle.setOptions({ service_tier: decision.serviceTier });
    }
    updatedTier = decision.serviceTier;
  } else if (
    (routerStillOwnsTier && currentTier !== decision.serviceTier) ||
    (!pinned && forced && currentTier === policy.normalValue && decision.fastOn)
  ) {
    // Adjusting Fast outside mandatory downgrades is best-effort. Models without a Fast tier still resume normally.
    try {
      await handle.setOptions({ service_tier: decision.serviceTier });
      updatedTier = decision.serviceTier;
    } catch {
      console.warn("[smart-router] Could not update Codex Fast, continuing at existing tier");
    }
  }
  const metaPatch: Record<string, unknown> = {};
  if (forced !== Boolean(usingCreditsBurn)) {
    metaPatch[CODEX_CREDITS_TIER_PROVIDER_KEY] = usingCreditsBurn ? provider : null;
  }
  if (updatedTier !== null && !pinned) {
    metaPatch[CODEX_FAST_MANAGED_METADATA_KEY] = {
      provider,
      serviceTier: updatedTier,
      sessionKind,
    };
  }
  if (Object.keys(metaPatch).length > 0) {
    await handle.setMetadata(metaPatch as never);
  }
}

/**
 * Reconciles router-managed Codex Fast tier once `agent.create.after` exposes full late labels
 * (e.g. `smart-router.no-credits-burn=true`, `paseo.schedule-id`, `autonomous_rsi`) that Paseo
 * omits from `agent.create.before`. Never touches caller-pinned or manually modified tiers.
 */
export async function reconcileCodexFastOnCreateAfter(input: {
  agent: {
    id: string;
    workspaceId?: string | null;
    provider: string;
    internal?: boolean;
    background?: boolean;
    parentAgentId?: string | null;
    thinkingOptionId?: string | null;
    labels?: Record<string, string> | null;
    metadata?: Record<string, unknown> | null;
    options?: Record<string, unknown> | null;
  };
  paseo: Paseo;
  config: SmartRouterConfig;
  usageCache: SmartRouterUsageCache;
  nowMs: number;
  onFastLeak?: (detail: string) => void;
}): Promise<boolean | null> {
  const { agent, paseo, config, usageCache, nowMs } = input;
  if (!config.policy.codexFast.enabled || agent.internal) return false;

  const providerMeta = usageCache.peekProviderMeta();
  if (!isCodexFamily(agent.provider, providerMeta)) return false;

  // Paseo 0.22 `agent.create.after` omits `labels`, `thinkingOptionId`, and `options` in its hook
  // projection (`describeHookAgent`), so always read the live session & workspace before deciding (H1).
  const handle = paseo.agents.ref(agent.id);
  let live;
  try {
    live = (await handle.refresh())?.agent;
  } catch (error) {
    console.warn("[smart-router] Cannot read live Codex tier. Check provider availability.", error);
    return null;
  }
  if (!live || live.provider !== agent.provider || (live as { internal?: boolean }).internal === true) {
    return false;
  }

  const liveMetadata = (live.metadata as Record<string, unknown> | null | undefined) ?? agent.metadata;
  if (liveMetadata?.[CODEX_FAST_PINNED_METADATA_KEY] === true) return false;
  const managed = parseCodexFastManagedMetadata(liveMetadata?.[CODEX_FAST_MANAGED_METADATA_KEY]);
  if (!managed || managed.provider !== live.provider) return false;

  // Never override a credits-burn standard tier forced at creation (H1).
  if (liveMetadata?.[CODEX_CREDITS_TIER_PROVIDER_KEY] === live.provider) return false;

  const liveTier = typeof live.options?.service_tier === "string" ? live.options.service_tier : null;
  if (liveTier !== null && liveTier !== managed.serviceTier) return false;

  const workspaceId =
    (live as { workspaceId?: string | null }).workspaceId ?? agent.workspaceId ?? null;
  let workspaceBackground = false;
  if (workspaceId && typeof paseo.workspaces?.ref === "function") {
    try {
      const ws = await paseo.workspaces.ref(workspaceId).refresh();
      workspaceBackground = Boolean((ws as { background?: boolean } | null)?.background === true);
    } catch {
      workspaceBackground = false;
    }
  }

  const liveLabels = live.labels ?? agent.labels ?? null;
  const liveParentAgentId =
    (live as { parentAgentId?: string | null }).parentAgentId ?? agent.parentAgentId ?? null;
  const liveBackground =
    (live as { background?: boolean }).background ?? agent.background ?? false;
  const liveThinking =
    (live as { thinkingOptionId?: string | null }).thinkingOptionId ??
    agent.thinkingOptionId ??
    null;

  const nextSessionKind = classifyCodexFastSessionKind({
    parentAgentId: liveParentAgentId,
    internal: (live as { internal?: boolean }).internal ?? agent.internal,
    background: liveBackground,
    workspaceBackground,
    metadata: liveMetadata,
    labels: liveLabels,
  });

  const control = config.providerControls[live.provider];
  if (control?.paused === true) return false;
  const targetMeta = providerMeta.find((m) => m.id === live.provider) ?? null;
  if (targetMeta?.enabled === false || targetMeta?.authStatus === "unauthenticated") return false;

  const snap = usageCache.peekUsageSnapshot();
  const matches = snap.reports.filter((r) => r.sourceId === live.provider);
  const knownProtected = usageCache.peekKnownProtectedProviders();
  const knownCredits = usageCache.peekKnownCreditsProviders();
  const billing = resolveProviderBillingMode({
    providerId: live.provider,
    controlBillingMode: control?.billingMode,
    meta: targetMeta,
    matchingReports: matches,
    knownProtectedProviders: knownProtected,
    knownCreditsProviders: knownCredits,
  });
  if (billing === "metered") return false;
  if (
    config.policy.excludeFreePlans &&
    (knownProtected.has(live.provider) || matches.some((r) => isProtectedPaidCreditsReport(r)))
  ) {
    return false;
  }

  const noCreditsBurn = hasNoCreditsBurnOptOut(liveMetadata, liveLabels);
  const acctKey = usageCache.getStableAccountKey(live.provider, agentModel(live));
  const revoked = usageCache.peekRevokedCreditsBurnProviders();
  const allowBurn = canBurnCreditsForSession(control, noCreditsBurn, {
    nowMs,
    accountKey: acctKey,
    providerId: live.provider,
    revokedProviders: revoked,
  });
  const hasCreditsRisk =
    control?.allowCreditsBurn === true ||
    revoked.has(live.provider) ||
    knownCredits.has(live.provider) ||
    matches.some((r) => hasPaidSubscriptionCredits(r));

  let usingCreditsBurn = false;
  if (hasCreditsRisk) {
    const readiness = evaluateUsageReadiness({
      provider: live.provider,
      model: agentModel(live),
      reports: snap.reports,
      nowMs,
      providerMeta,
      weeklyCutoffPct: config.policy.weeklyCutoffPct,
      sessionCutoffPct: config.policy.sessionCutoffPct,
      excludeFreePlans: config.policy.excludeFreePlans,
      enforceStrictRecoveryGuards: true,
      allowCreditsBurn: allowBurn,
      strictNoCreditsBurn: noCreditsBurn,
      revokedCreditsProviders: revoked,
      knownProtectedProviders: knownProtected,
      knownCreditsProviders: knownCredits,
      snapshotFetchedAtMs: snap.fetchedAtMs > 0 ? snap.fetchedAtMs : null,
      creditsBurnFreshTtlMs: 60_000,
    });
    if (readiness.status === "ready" && readiness.usingCreditsBurn) {
      usingCreditsBurn = true;
    } else if (readiness.status !== "ready") {
      // Fail closed on unverified/exhausted credits-bearing slots: never upgrade to priority (H1).
      if (managed.serviceTier === "default") return false;
      usingCreditsBurn = true;
    }
  }

  const declaredAtMs = parseStrictIsoTzMs(config.policy.codexFast.earlyResetDeclaredAt);
  const reboundedAfterDeclaredAt = usageCache.hasConfirmedReboundAfter(
    live.provider,
    declaredAtMs,
    acctKey,
  );
  const freshReport =
    !snap.isExpired && matches.length === 1 && !hasConflictingUsageReports(matches)
      ? matches[0]
      : undefined;

  const decision = evaluateCodexFastDecision({
    policy: config.policy.codexFast,
    routingPolicy: config.policy,
    report: freshReport,
    nowMs,
    usingCreditsBurn,
    sessionKind: nextSessionKind,
    thinkingOptionId: liveThinking,
    reboundedAfterDeclaredAt,
  });
  if (decision.serviceTier === managed.serviceTier && nextSessionKind === managed.sessionKind) {
    return false;
  }

  let operation = "setOptions";
  try {
    if (decision.serviceTier !== managed.serviceTier) {
      await handle.setOptions({ service_tier: decision.serviceTier });
    }
    operation = "setMetadata";
    await handle.setMetadata({
      [CODEX_FAST_MANAGED_METADATA_KEY]: {
        provider: live.provider,
        serviceTier: decision.serviceTier,
        sessionKind: nextSessionKind,
      },
      ...(decision.reason === "credits_burn_no_fast"
        ? { [CODEX_CREDITS_TIER_PROVIDER_KEY]: live.provider }
        : {}),
    });
    return decision.serviceTier !== managed.serviceTier;
  } catch (error) {
    console.warn("[smart-router] Codex tier reconciliation failed. Check session options and managed metadata.", { operation, error });
    if (
      operation === "setOptions" &&
      nextSessionKind !== "foreground" &&
      managed.serviceTier === config.policy.codexFast.fastValue &&
      decision.serviceTier === config.policy.codexFast.normalValue
    ) {
      input.onFastLeak?.("bg_downgrade_set_options_failed");
    }
    return null;
  }
}

export function timeMs(value: unknown): number {
  return typeof value === "string" ? Date.parse(value) || 0 : 0;
}

export function agentModel(agent: ResumeAgent): string | null {
  return agent.model ?? agent.runtimeInfo?.model ?? null;
}

export function isResumableClosedSession(agent: ResumeAgent): boolean {
  if (agent.status !== "closed" || Boolean(agent.archivedAt)) return false;
  const sessionId = agent.persistence?.sessionId;
  return typeof sessionId === "string" && sessionId.trim().length > 0;
}

export function isEnded(agent: ResumeAgent): boolean {
  if (Boolean(agent.archivedAt)) return true;
  return agent.status === "closed" && !isResumableClosedSession(agent);
}

// Paseo hides the persistence handle while a provider is absent from its catalog.
// Only a settled snapshot can distinguish that projection from a permanent close.
export async function refreshForRecovery(
  handle: AgentHandle,
): Promise<ResumeAgent | null | undefined> {
  const deadline = Date.now() + 6_000;
  let agent: ResumeAgent | undefined;
  for (const wait of [0, 100, 250, 500, 1_000, 1_500, 2_000]) {
    if (Date.now() + wait >= deadline) break;
    if (wait) await delay(wait);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        handle.refresh(),
        new Promise<undefined>((resolve) => {
          timer = setTimeout(() => resolve(undefined), deadline - Date.now());
        }),
      ]);
      if (result === undefined) return undefined;
      if (!result) return null;
      agent = result.agent;
      if (agent.archivedAt || (!agent.providerUnavailable && !isEnded(agent))) return agent;
    } catch {
      agent = undefined;
    } finally {
      clearTimeout(timer);
    }
  }
  // A failed read or a still-missing provider is not evidence of deletion.
  return agent?.providerUnavailable ? undefined : agent;
}

export function dismissedStop(agent: ResumeAgent) {
  const value =
    agent.metadata?.[DISMISSED_STOP_METADATA_KEY] ??
    agent.metadata?.[LEGACY_DISMISSED_STOP_METADATA_KEY];
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const obj = value as Record<string, unknown>;
  return {
    turnId: typeof obj.turnId === "string" ? obj.turnId : null,
    at: timeMs(obj.at),
    stoppedAt: timeMs(obj.stoppedAt),
    message: typeof obj.message === "string" ? obj.message : "",
    provider: typeof obj.provider === "string" ? obj.provider : "",
    model: obj.model === null || typeof obj.model === "string" ? obj.model : undefined,
  };
}

function unacknowledgedError(agent: ResumeAgent) {
  if (agent.status === "running" || agent.status === "initializing") return null;
  const stored = parseLastErrorMetadata(agent.metadata?.[LAST_ERROR_METADATA_KEY]);
  const storedAt = timeMs(stored?.occurredAt);
  const nativeAt = agent.attentionReason === "error" ? timeMs(agent.attentionTimestamp) : 0;
  const occurredAt = Math.max(storedAt, nativeAt);
  const acknowledgedAt = timeMs(agent.metadata?.[ERROR_ACK_AT_METADATA_KEY]);
  const finishedAt = agent.attentionReason === "finished" ? timeMs(agent.attentionTimestamp) : 0;

  if (occurredAt > 0) {
    if (
      occurredAt <= acknowledgedAt ||
      occurredAt < timeMs(agent.lastUserMessageAt) ||
      finishedAt > occurredAt
    ) {
      return null;
    }
    if (stored && storedAt >= nativeAt) {
      return { message: stored.message, turnId: stored.turnId, occurredAt };
    }
  } else if (acknowledgedAt || (agent.status !== "error" && agent.attentionReason !== "error")) {
    return null;
  }
  const fallback = typeof agent.lastError === "string" ? agent.lastError.trim() : "";
  if (!fallback) return null;
  return {
    message: fallback,
    turnId: null,
    occurredAt,
  };
}

export function recoveryError(agent: ResumeAgent, source: "snapshot" | "listing" = "snapshot") {
  if (
    agent.archivedAt ||
    (source === "snapshot" && isEnded(agent)) ||
    agent.activeTurn ||
    agent.status === "running" ||
    agent.status === "initializing"
  ) {
    return null;
  }
  const error = unacknowledgedError(agent);
  if (!error || !agent.lastError?.trim() || error.message !== agent.lastError.trim()) return null;
  if (!error.occurredAt && agent.lastUserMessageAt) return null;
  const dismissed = dismissedStop(agent);
  if (
    dismissed &&
    (!dismissed.provider || dismissed.provider === agent.provider) &&
    (dismissed.model === undefined || dismissed.model === agentModel(agent)) &&
    error.occurredAt <= dismissed.at &&
    (error.turnId && dismissed.turnId
      ? error.turnId === dismissed.turnId
      : error.message.slice(0, 600) === dismissed.message)
  ) {
    return null;
  }
  return error;
}

export async function isSameWorkspaceChild(
  paseo: Paseo,
  agent: SameWorkspaceChildCandidate,
): Promise<boolean> {
  const source = agent.labels
    ? agent
    : ((await paseo.agents.ref(agent.id).refresh().catch(() => null))?.agent ?? agent);
  const effectiveAgent: SameWorkspaceChildCandidate = {
    id: source.id,
    workspaceId: source.workspaceId ?? agent.workspaceId ?? null,
    parentAgentId:
      ("parentAgentId" in source ? source.parentAgentId : undefined) ?? agent.parentAgentId ?? null,
    labels: "labels" in source ? source.labels : agent.labels,
  };
  return resolveSameWorkspaceChild({
    agent: effectiveAgent,
    hostServerId: async () => (await paseo.hosts.list()).self?.serverId ?? null,
    lookupParentWorkspaceId: async (parentId) =>
      (await paseo.agents.ref(parentId).refresh())?.agent.workspaceId ?? null,
  });
}

export async function isEligible(paseo: Paseo, agent: ResumeAgent): Promise<boolean> {
  if (isEnded(agent)) return false;
  const workspace = agent.workspaceId
    ? await paseo.workspaces.ref(agent.workspaceId).refresh()
    : null;
  if (agent.workspaceId && !workspace) return false;
  const sameWorkspaceChild = await isSameWorkspaceChild(paseo, agent);
  return checkAgentEligibility({
    agent: {
      ...agent,
      parentAgentId: sameWorkspaceChild
        ? (extractParentAgentLink(agent)?.parentAgentId ?? "child")
        : null,
    },
    workspaceBackground: workspace?.background ?? false,
  }).eligible;
}

export async function hasManualUserTakeover(
  handle: AgentHandle,
  agent: ResumeAgent,
  job: {
    readonly baseline: string | null;
    readonly stoppedAt: string;
    readonly stopTurnId?: string;
    readonly lastSentAt: string | null;
    readonly attempts: number;
  },
  buildExpectedIds: (attempt: number) => string[],
): Promise<boolean> {
  const baselineMs = timeMs(job.baseline);
  const stoppedAtMs = timeMs(job.stoppedAt);
  const lastUserAtMs = timeMs(agent.lastUserMessageAt);
  if (lastUserAtMs <= baselineMs) return false;

  const expectedIds = new Set<string>();
  if (job.lastSentAt && job.attempts > 0) {
    for (let attempt = 1; attempt <= job.attempts; attempt += 1) {
      for (const id of buildExpectedIds(attempt)) expectedIds.add(id);
    }
  }

  const isAllowedUserItem = (item: {
    type?: string;
    text?: unknown;
    messageId?: string | null;
    clientMessageId?: string | null;
  }): boolean => {
    if (isCompactionUserMessage(item)) return true;
    return Boolean(
      (item.messageId && expectedIds.has(item.messageId)) ||
        (item.clientMessageId && expectedIds.has(item.clientMessageId)),
    );
  };

  const firstPage = await handle.timeline
    .refetch({ direction: "tail", limit: 8, wholeTurns: true })
    .catch(() => null);
  if (!firstPage || firstPage.error || !Array.isArray(firstPage.entries)) return true;

  let entries = firstPage.entries;
  let page = firstPage;
  const pageStopMs = Math.max(baselineMs, stoppedAtMs);
  for (let extra = 0; extra < 3 && pageStopMs > 0 && page.hasOlder && page.startCursor; extra += 1) {
    const earliestMs = timeMs(entries[0]?.timestamp);
    if (earliestMs > 0 && earliestMs <= pageStopMs) break;
    const older = await handle.timeline
      .refetch({
        direction: "before",
        cursor: page.startCursor,
        limit: 8,
        wholeTurns: true,
      })
      .catch(() => null);
    if (!older || older.error || !Array.isArray(older.entries) || older.entries.length === 0) {
      return true;
    }
    entries = [...older.entries, ...entries];
    page = older;
  }

  const userRows = entries.filter((row) => row.item.type === "user_message");
  if (userRows.length === 0) return true;

  const afterStop = userRows.filter((row) => {
    if (job.stopTurnId && row.turnId === job.stopTurnId) return false;
    const rowMs = timeMs(row.timestamp);
    if (rowMs === 0) return false;
    if (stoppedAtMs > 0 && rowMs < stoppedAtMs) return false;
    return rowMs > baselineMs;
  });
  const lastUserRow = userRows[userRows.length - 1];
  const rowsToCheck =
    afterStop.length > 0
      ? afterStop
      : lastUserRow &&
          !(job.stopTurnId && lastUserRow.turnId === job.stopTurnId) &&
          timeMs(lastUserRow.timestamp) === 0
        ? [lastUserRow]
        : [];
  if (rowsToCheck.length === 0) return true;

  if (
    pageStopMs > 0 &&
    page.hasOlder &&
    entries.length > 0 &&
    timeMs(entries[0]?.timestamp) > pageStopMs
  ) {
    return true;
  }

  const latestCheckedMs = timeMs(rowsToCheck[rowsToCheck.length - 1]?.timestamp);
  if (latestCheckedMs > 0 && lastUserAtMs > latestCheckedMs + 5_000) return true;

  return rowsToCheck.some((row) => !isAllowedUserItem(row.item));
}

export async function obsoleteJob(
  handle: AgentHandle,
  agent: ResumeAgent,
  job: AutoResumeState,
): Promise<boolean> {
  if (isEnded(agent) || agent.provider !== job.provider || agentModel(agent) !== job.model) {
    return true;
  }
  if (job.runtimeModel && agent.runtimeInfo?.model && job.runtimeModel !== agent.runtimeInfo.model) {
    return true;
  }
  return hasManualUserTakeover(handle, agent, job, (attempt) => [
    buildAutoResumeMessageId(job.jobId, attempt),
    `${LEGACY_AUTO_RESUME_MESSAGE_PREFIX}${job.jobId}:${attempt}`,
  ]);
}

export async function liveDelegation(
  paseo: Paseo,
  agentId: string,
  jobId: string,
  now: number,
): Promise<boolean> {
  const handle = paseo.agents.ref(agentId);
  const agent = await refreshForRecovery(handle);
  const job = readAgentAutoResumeState(
    (agent?.metadata as Record<string, unknown> | null | undefined) ?? null,
  );
  if (!agent || !job || job.jobId !== jobId || job.mode !== "delegated" || now >= timeMs(job.dueAt)) {
    return false;
  }
  if (agent.activeTurn || agent.status === "running" || agent.status === "initializing") {
    return false;
  }
  return !(await obsoleteJob(handle, agent, job)) && (await isEligible(paseo, agent));
}
