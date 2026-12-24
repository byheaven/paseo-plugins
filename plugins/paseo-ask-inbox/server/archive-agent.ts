import { parsePendingCardsMetadata } from "../shared/ask-card";
import { unacknowledgedError } from "../shared/error-occurrence";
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
  readonly background?: boolean;
  readonly heartbeatCount?: number | null;
  readonly internal?: boolean;
  readonly activeTurn?: unknown;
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

export function isAgentIdle(
  agent: Pick<
    ArchiveAgent,
    "status" | "activeTurn" | "backgroundWork" | "waitingOn" | "localWaitingOn"
  >,
): boolean {
  if (agent.status !== "idle" && agent.status !== "closed") return false;
  if (agent.activeTurn) return false;
  if ((agent.backgroundWork?.count ?? 0) > 0) return false;
  if ((agent.waitingOn ?? 0) > 0 || (agent.localWaitingOn ?? 0) > 0) return false;
  return true;
}

export function hasBlockingAgentState(
  agent: ArchiveAgent,
  options?: { readonly allowPendingQuestions?: boolean },
): boolean {
  if (!isAgentIdle(agent)) return true;
  if ((agent.heartbeatCount ?? 0) > 0) return true;
  if (unacknowledgedError(agent)) return true;
  if (hasActiveRecoveryMetadata(agent.metadata) || hasActiveRecoveryClaim(agent.metadata)) return true;

  const permissions = agent.pendingPermissions ?? [];
  if (options?.allowPendingQuestions) {
    if (permissions.some((req) => req.kind !== "question")) return true;
    return false;
  }

  if (agent.attentionReason === "permission" || permissions.length > 0) return true;
  if (hasPersistedAsyncQuestions(agent.persistence)) return true;
  if (parsePendingCardsMetadata(agent.metadata).length > 0) return true;
  return false;
}
