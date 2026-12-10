import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { isCompactionUserMessage } from "../shared/compaction";
import { unacknowledgedError } from "../shared/error-occurrence";
import { AUTO_RESUME_METADATA_KEY, buildAutoResumeMessageId, checkAgentEligibility, parseAutoResumeState, type AutoResumeState } from "../shared/auto-resume";
import {
  resolveSameWorkspaceChild,
  type SameWorkspaceChildCandidate,
} from "../shared/project-classifier";

type Paseo = PluginHandlerContext["paseo"];
export type AgentHandle = ReturnType<Paseo["agents"]["ref"]>;
export type ResumeAgent = NonNullable<Awaited<ReturnType<AgentHandle["refresh"]>>>["agent"];

export const DISMISSED_STOP_KEY = "ask-inbox.dismissedQuotaStop";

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

export function dismissedStop(agent: ResumeAgent) {
  const value = agent.metadata?.[DISMISSED_STOP_KEY];
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return { turnId: value.turnId, at: timeMs(value.at), stoppedAt: timeMs(value.stoppedAt), message: value.message, provider: value.provider, model: value.model };
}

export function recoveryError(agent: ResumeAgent) {
  if (isEnded(agent) || agent.activeTurn || agent.status === "running" || agent.status === "initializing") return null;
  const error = unacknowledgedError(agent);
  if (!error || !agent.lastError?.trim() || error.message !== agent.lastError.trim()) return null;
  if (!error.occurredAt && agent.lastUserMessageAt) return null;
  const dismissed = dismissedStop(agent);
  if (dismissed && (!dismissed.provider || dismissed.provider === agent.provider) &&
      (dismissed.model === undefined || dismissed.model === agentModel(agent)) &&
      error.occurredAt <= dismissed.at && (error.turnId && dismissed.turnId
        ? error.turnId === dismissed.turnId : error.message.slice(0, 600) === dismissed.message)) return null;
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
  const workspace = agent.workspaceId ? await paseo.workspaces.ref(agent.workspaceId).refresh() : null;
  if (agent.workspaceId && !workspace) return false;
  return checkAgentEligibility({
    agent: { ...agent, parentAgentId: await isSameWorkspaceChild(paseo, agent) ? agent.labels["paseo.parent-agent-id"] : null },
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
  buildExpectedId: (attempt: number) => string,
): Promise<boolean> {
  const baselineMs = timeMs(job.baseline);
  const stoppedAtMs = timeMs(job.stoppedAt);
  const lastUserAtMs = timeMs(agent.lastUserMessageAt);
  if (lastUserAtMs <= baselineMs) return false;

  const expectedIds = new Set<string>();
  if (job.lastSentAt && job.attempts > 0) {
    for (let attempt = 1; attempt <= job.attempts; attempt += 1) {
      expectedIds.add(buildExpectedId(attempt));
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
  if (latestCheckedMs > 0 && lastUserAtMs > latestCheckedMs + 5_000) {
    return true;
  }

  return rowsToCheck.some((row) => !isAllowedUserItem(row.item));
}

export async function obsoleteJob(handle: AgentHandle, agent: ResumeAgent, job: AutoResumeState): Promise<boolean> {
  if (isEnded(agent) || agent.provider !== job.provider || agentModel(agent) !== job.model) return true;
  if (job.runtimeModel && agent.runtimeInfo?.model && job.runtimeModel !== agent.runtimeInfo.model) return true;
  return hasManualUserTakeover(handle, agent, job, (attempt) => buildAutoResumeMessageId(job.jobId, attempt));
}

export async function liveDelegation(paseo: Paseo, agentId: string, jobId: string, now: number): Promise<boolean> {
  const handle = paseo.agents.ref(agentId);
  const agent = (await handle.refresh())?.agent;
  const job = parseAutoResumeState(agent?.metadata?.[AUTO_RESUME_METADATA_KEY]);
  if (!agent || !job || job.jobId !== jobId || job.mode !== "delegated" || now >= timeMs(job.dueAt)) return false;
  if (agent.activeTurn || agent.status === "running" || agent.status === "initializing") return false;
  return !(await obsoleteJob(handle, agent, job)) && await isEligible(paseo, agent);
}
