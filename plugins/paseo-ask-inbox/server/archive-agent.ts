import { parsePendingCardsMetadata } from "../shared/ask-card";
import { labelToken } from "../shared/label-guards";
import { unacknowledgedError } from "../shared/error-occurrence";
import { extractParentAgentLink, isSameWorkspaceParentMatch } from "../shared/project-classifier";
import {
  hasActiveRecoveryClaim,
  hasActiveRecoveryMetadata,
} from "../shared/recovery-contract";

export interface ArchiveAgent {
  readonly id: string;
  readonly workspaceId?: string | null;
  readonly parentAgentId?: string | null;
  readonly cwd?: string | null;
  readonly status: string;
  readonly createdAt?: string | null;
  readonly updatedAt?: string | null;
  readonly lastUserMessageAt?: string | null;
  readonly archivedAt?: string | null;
  readonly pinnedAt?: string | null;
  readonly background?: boolean;
  readonly heartbeatCount?: number | null;
  readonly internal?: boolean;
  readonly activeTurn?: unknown;
  readonly nextTurnPending?: boolean;
  readonly backgroundWork?: { readonly count: number } | null;
  readonly waitingOn?: number;
  readonly localWaitingOn?: number;
  readonly pendingPermissions?: ReadonlyArray<{ readonly kind?: string | null }> | null;
  readonly persistence?: unknown;
  readonly lastError?: unknown;
  readonly attentionReason?: string | null;
  readonly attentionTimestamp?: string | null;
  readonly labels?: Readonly<Record<string, string>> | null;
  readonly metadata?: Readonly<Record<string, unknown>> | null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function hasPersistedAsyncQuestions(persistence: unknown): boolean {
  const persistenceObj = asRecord(persistence);
  const metadataObj = asRecord(persistenceObj?.metadata);
  const rawRecords = Array.isArray(metadataObj?.asyncQuestions) ? metadataObj.asyncQuestions : [];
  for (const rawRecord of rawRecords) {
    const record = asRecord(rawRecord);
    if (!record || record.resolution !== undefined) continue;
    const itemObj = asRecord(record.item);
    const itemId = typeof itemObj?.id === "string" ? itemObj.id.trim() : "";
    const rawQuestions = Array.isArray(itemObj?.questions) ? itemObj.questions : [];
    if (itemId && rawQuestions.length > 0) return true;
  }
  return false;
}

export function hasRetentionLabel(labels: readonly string[], optOut: string): boolean {
  return labels.some(raw => {
    const label = labelToken(raw);
    return label === "keep" || label === "pin" || label === "pinned" || (!!optOut && label === optOut);
  });
}

export function isAgentIdle(
  agent: Pick<
    ArchiveAgent,
    "status" | "activeTurn" | "nextTurnPending" | "backgroundWork" | "waitingOn" | "localWaitingOn"
  >,
): boolean {
  if (agent.status !== "idle" && agent.status !== "closed") return false;
  if (agent.activeTurn || agent.nextTurnPending) return false;
  if ((agent.backgroundWork?.count ?? 0) > 0) return false;
  if ((agent.waitingOn ?? 0) > 0 || (agent.localWaitingOn ?? 0) > 0) return false;
  return true;
}

export interface IdleWorkspaceAgents {
  readonly workspaceId: string;
  readonly serverId: string;
  readonly members: readonly ArchiveAgent[];
}

// A workspace root can itself have a dispatcher in another workspace. Its own
// error still blocks. Every local ancestor is checked separately in the sweep.
function isSettledChild(agent: ArchiveAgent, workspace: IdleWorkspaceAgents): boolean {
  if (agent.status !== "closed" || agent.workspaceId !== workspace.workspaceId) return false;
  const seen = new Set<string>();
  let current = agent;
  while (!seen.has(current.id)) {
    seen.add(current.id);
    const link = extractParentAgentLink(current);
    if (!link) return current !== agent;
    if (current.parentAgentId?.trim() && current.parentAgentId.trim() !== link.parentAgentId) return false;
    const parent = workspace.members.find(candidate => candidate.id === link.parentAgentId);
    if (!parent) return current !== agent;
    if (parent.archivedAt || !isAgentIdle(parent) || !isSameWorkspaceParentMatch({
      agentId: current.id, workspaceId: current.workspaceId, hostServerId: workspace.serverId,
      parentLink: link, parentWorkspaceId: parent.workspaceId,
    })) return false;
    current = parent;
  }
  return false;
}

interface AgentCheckOptions {
  readonly allowPendingQuestions?: boolean;
  readonly idleWorkspace?: IdleWorkspaceAgents;
}

// An ambiguous owner cannot authorize archiving a session or its workspace.
const ownershipLabels = new Set([
  "paseo.parent-agent-id", "paseo.parent-server-id", "paseo-bots.bot", "bot-identity.id", "bot-identity.role",
  "paseo.schedule-id", "paseo.schedule-run",
]);

export function blockingAgentReason(agent: ArchiveAgent, options?: AgentCheckOptions): string | null {
  if (!isAgentIdle(agent)) {
    if ((agent.waitingOn ?? 0) > 0 || (agent.localWaitingOn ?? 0) > 0) return "waiting_agent";
    if ((agent.backgroundWork?.count ?? 0) > 0) return "background_work";
    return agent.activeTurn || agent.status === "running" ? "running_agent" : "unsettled_agent";
  }
  if (Object.entries(agent.labels ?? {}).some(([key, value]) => {
    const name = labelToken(key);
    return ownershipLabels.has(name) && (key !== name || typeof value !== "string" || value !== labelToken(value));
  })) return "ambiguous_ownership";
  if ((agent.heartbeatCount ?? 0) > 0) return "heartbeat";
  if (unacknowledgedError(agent) && !(options?.idleWorkspace && isSettledChild(agent, options.idleWorkspace))) {
    return extractParentAgentLink(agent) ? "linked_unacked_error" : "top_level_unacked_error";
  }
  if (hasActiveRecoveryMetadata(agent.metadata) || hasActiveRecoveryClaim(agent.metadata)) return "active_recovery";

  const permissions = agent.pendingPermissions ?? [];
  if (options?.allowPendingQuestions) {
    return permissions.some((req) => req.kind !== "question") ? "pending_permission" : null;
  }

  if (agent.attentionReason === "permission" || permissions.length > 0) return "pending_permission";
  if (hasPersistedAsyncQuestions(agent.persistence)) return "pending_question";
  if (parsePendingCardsMetadata(agent.metadata).length > 0) return "pending_card";
  return null;
}

export function hasBlockingAgentState(agent: ArchiveAgent, options?: AgentCheckOptions): boolean {
  return blockingAgentReason(agent, options) !== null;
}
