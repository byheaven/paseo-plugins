import {
  ERROR_ACK_AT_METADATA_KEY,
  LAST_ERROR_METADATA_KEY,
  parseLastErrorMetadata,
} from "./ask-card";
import { resolveFailureKind, type FailureKind } from "./rate-limit";
import { parseErrorRetrySummary, type ErrorRetrySummary } from "./recovery-contract";
import {
  resolveSameWorkspaceChild,
  type SameWorkspaceChildCandidate,
} from "./project-classifier";

interface AgentErrorSource {
  status: string;
  lastError?: unknown;
  attentionReason?: string | null;
  attentionTimestamp?: string | null;
  lastUserMessageAt?: string | null;
  metadata?: Readonly<Record<string, unknown>> | null;
}

export interface ErrorOccurrence {
  message: string;
  turnId: string | null;
  occurredAt: number;
  failureKind: FailureKind;
  retrySummary?: ErrorRetrySummary;
}

function timestamp(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value !== "string") return 0;
  return Date.parse(value) || 0;
}

function readMessage(raw: unknown): string {
  if (typeof raw === "string") return raw.trim();
  if (raw && typeof raw === "object" && "message" in raw && typeof raw.message === "string") {
    return raw.message.trim();
  }
  return "";
}

export function unacknowledgedError(agent: AgentErrorSource): ErrorOccurrence | null {
  if (agent.status === "running" || agent.status === "initializing") return null;
  const stored = parseLastErrorMetadata(agent.metadata?.[LAST_ERROR_METADATA_KEY]);
  const storedAt = timestamp(stored?.occurredAt);
  const nativeAt = agent.attentionReason === "error" ? timestamp(agent.attentionTimestamp) : 0;
  const occurredAt = Math.max(storedAt, nativeAt);
  const acknowledgedAt = timestamp(agent.metadata?.[ERROR_ACK_AT_METADATA_KEY]);
  const finishedAt = agent.attentionReason === "finished" ? timestamp(agent.attentionTimestamp) : 0;

  if (occurredAt > 0) {
    if (
      occurredAt <= acknowledgedAt ||
      occurredAt < timestamp(agent.lastUserMessageAt) ||
      finishedAt > occurredAt
    ) {
      return null;
    }
    if (stored && storedAt >= nativeAt) {
      const retrySummary = parseErrorRetrySummary(stored.retrySummary);
      const failureKind = resolveFailureKind({
        explicit: stored.failureKind,
        message: stored.message,
        retrySummary,
      });
      return {
        message: stored.message,
        turnId: stored.turnId,
        occurredAt,
        failureKind,
        ...(retrySummary ? { retrySummary } : {}),
      };
    }
  } else if (acknowledgedAt || (agent.status !== "error" && agent.attentionReason !== "error")) {
    return null;
  }
  const fallbackMessage = readMessage(agent.lastError) || "任务执行异常中断";
  const matchedStored = Boolean(
    stored &&
      stored.message === fallbackMessage &&
      (!nativeAt || !storedAt || Math.abs(storedAt - nativeAt) <= 30_000),
  );
  const matchedSummary = matchedStored ? parseErrorRetrySummary(stored?.retrySummary) : null;
  const failureKind = resolveFailureKind({
    explicit: matchedStored ? stored?.failureKind : undefined,
    message: fallbackMessage,
    retrySummary: matchedSummary,
  });
  return {
    message: fallbackMessage,
    turnId: matchedStored ? stored!.turnId : null,
    occurredAt,
    failureKind,
    ...(matchedSummary ? { retrySummary: matchedSummary } : {}),
  };
}

export function acknowledgmentForShownError(
  agent: AgentErrorSource,
  shown: Pick<ErrorOccurrence, "occurredAt" | "message" | "turnId">,
  reviewedAt: number,
): string | null {
  const current = unacknowledgedError(agent);
  if (
    !current ||
    current.occurredAt !== shown.occurredAt ||
    current.message !== shown.message ||
    current.turnId !== shown.turnId
  ) return null;
  return new Date(current.occurredAt || reviewedAt).toISOString();
}

export type InboxErrorDisposition =
  | { readonly kind: "none" }
  | { readonly kind: "suppressed_same_workspace_child"; readonly error: ErrorOccurrence }
  | { readonly kind: "surface"; readonly error: ErrorOccurrence };

export async function classifyInboxError(params: {
  readonly agent: AgentErrorSource & SameWorkspaceChildCandidate;
  readonly hostServerId: string | null;
  readonly nowMs: number;
  readonly activeWindowMs: number;
  readonly knownWorkspaceByAgentId?: Map<string, string | null>;
  readonly lookupParentWorkspaceId: (parentAgentId: string) => Promise<string | null>;
}): Promise<InboxErrorDisposition> {
  const error = unacknowledgedError(params.agent);
  if (!error || (error.occurredAt && params.nowMs - error.occurredAt > params.activeWindowMs)) {
    return { kind: "none" };
  }
  const sameWorkspaceChild = await resolveSameWorkspaceChild({
    agent: params.agent,
    hostServerId: params.hostServerId,
    knownWorkspaceByAgentId: params.knownWorkspaceByAgentId,
    lookupParentWorkspaceId: params.lookupParentWorkspaceId,
  });
  return sameWorkspaceChild
    ? { kind: "suppressed_same_workspace_child", error }
    : { kind: "surface", error };
}
