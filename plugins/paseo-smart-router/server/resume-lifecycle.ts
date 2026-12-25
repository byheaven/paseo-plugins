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
  readAgentAutoResumeState,
  type AutoResumeState,
} from "../shared/auto-resume";
import { isCompactionUserMessage } from "../shared/compaction";
import {
  CODEX_CREDITS_TIER_PROVIDER_KEY,
  DISMISSED_STOP_METADATA_KEY,
  ERROR_ACK_AT_METADATA_KEY,
  LAST_ERROR_METADATA_KEY,
  LEGACY_AUTO_RESUME_MESSAGE_PREFIX,
  LEGACY_DISMISSED_STOP_METADATA_KEY,
  parseLastErrorMetadata,
} from "../shared/route-metadata";

import { evaluateCodexFastDecision } from "../shared/routing-engine";
import { canBurnCreditsForSession, type SmartRouterConfig } from "../shared/settings";
import type { NormalizedUsageReport } from "../shared/usage-types";
import type { SmartRouterUsageCache } from "./usage-cache";

type Paseo = PluginHandlerContext["paseo"];
export type AgentHandle = ReturnType<Paseo["agents"]["ref"]>;
export type ResumeAgent = NonNullable<Awaited<ReturnType<AgentHandle["refresh"]>>>["agent"];

// Paseo persists live option patches. Revisit only tiers the router forced on this slot.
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
  if (!policy.enabled || (!usingCreditsBurn && !forced)) return;
  const accountKey =
    input.accountKey !== undefined
      ? input.accountKey
      : cache?.getStableAccountKey(provider, agentModel(agent));
  if (
    usingCreditsBurn &&
    !canBurnCreditsForSession(config.providerControls[provider], input.noCreditsBurn === true, {
      nowMs: input.nowMs,
      accountKey,
    })
  ) {
    throw new Error("已停用或无有效免费 credits 授权，取消本次续跑");
  }
  const decision = evaluateCodexFastDecision({
    policy,
    report,
    nowMs: input.nowMs,
    usingCreditsBurn,
    prevFastOn: cache?.peekCodexFastPrevStateByProvider()[provider] ??
      (provider === "codex" ? cache?.peekCodexFastPrevState() : undefined),
  });
  if (usingCreditsBurn) {
    await handle.setOptions({ service_tier: decision.serviceTier });
  } else if (agent.options?.service_tier === policy.normalValue && decision.fastOn) {
    // Restoring Fast is optional. Models without a Fast tier can still resume normally.
    try {
      await handle.setOptions({ service_tier: decision.serviceTier });
    } catch {
      console.warn("[smart-router] Could not restore Codex Fast, continuing at the standard tier");
    }
  }
  if (forced !== Boolean(usingCreditsBurn)) {
    await handle.setMetadata({ [CODEX_CREDITS_TIER_PROVIDER_KEY]: usingCreditsBurn ? provider : null });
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
