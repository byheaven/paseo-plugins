import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  LAST_ERROR_METADATA_KEY,
  QUESTION_DISMISSED_AT_METADATA_KEY,
  isQuestionReplyDismissed,
  isReplyOwnedByStructuredCard,
  parseLastErrorMetadata,
  parsePendingCardsMetadata,
  type AskCardData,
  type PermissionMcpIdentity,
} from "../shared/ask-card";
import { isCompactionTurn } from "../shared/compaction";
import {
  isClaudeCompoundDangerousRemovalRequest,
  keepsManualMode,
} from "../shared/label-guards";
import { isHiddenHelperAgent } from "../shared/bot-identity";
import {
  extractParentAgentLink,
  extractScheduleId,
  resolveSameWorkspaceChild,
  type SameWorkspaceChildCandidate,
} from "../shared/project-classifier";
import {
  fingerprintString,
  parseReplyQuestions,
} from "../shared/question-parser";
import type { Notice } from "./notice-queue";
import { asyncQuestionTool } from "../shared/native-questions";
import { isNoReplyText, turnHasAsyncQuestion } from "../shared/report-blocks";
import { resolveFailureKind, type FailureKind } from "../shared/rate-limit";
import {
  hasActiveRecoveryClaim,
  hasActiveRecoveryMetadata,
  type ErrorRetrySummary,
} from "../shared/recovery-contract";
import type { ProjectedTimelineRow } from "../shared/types";
import { isUserFacingReply } from "../shared/reply-source";
import { getScheduleMetaById } from "./schedule-meta";

type TurnAfterHandler = Parameters<PluginServerContext["addHook"]>[1];
type HookContext = Parameters<Extract<TurnAfterHandler, (...args: never[]) => unknown>>[1];
type ServerPaseoApi = HookContext extends { paseo: infer P } ? P : never;

interface HookAgentLike {
  id: string;
  provider?: string | null;
  workspaceId?: string | null;
  parentAgentId?: string | null;
  title?: string | null;
  cwd?: string | null;
  currentModeId?: string | null;
  background?: boolean;
  archivedAt?: string | null;
  labels?: Readonly<Record<string, string>> | null;
  metadata?: Record<string, unknown> | null;
}

interface PermissionRequestLike {
  id: string;
  kind: string;
  name?: string;
  title?: string;
  description?: string;
  mcp?: PermissionMcpIdentity | null;
  input?: Record<string, unknown>;
}

// Match Paseo's permission notice grace period while another plugin may answer.
const PERMISSION_NOTICE_GRACE_MS = 20_000;
const AUTO_BYPASS_REMOVAL_GRACE_MS = 3_000;

interface PermissionNotice {
  agentId: string;
  asyncQuestion: boolean;
}

function mayAutoResolve(hook: HookAgentLike, live?: HookAgentLike): boolean {
  const sources = live ? [hook, live] : [hook];
  if (sources.some(keepsManualMode)) return false;
  return sources.some(agent =>
    extractParentAgentLink(agent) ||
    extractScheduleId(agent.labels) ||
    agent.labels?.["paseo.schedule-run"]?.trim() ||
    ["personal-assistants.delegated-bot-id", "personal-assistants.delegation-task-id"].some(key => {
      const value = agent.metadata?.[key];
      return typeof value === "string" && value.trim();
    }),
  );
}

function mayAutoResolveClaudeCompoundRemoval(
  hook: HookAgentLike,
  live: HookAgentLike | undefined,
  request: PermissionRequestLike,
): boolean {
  const sources = live ? [hook, live] : [hook];
  if (sources.some(keepsManualMode)) return false;
  if (!isClaudeCompoundDangerousRemovalRequest(request)) return false;
  const modeId = live?.currentModeId ?? hook.currentModeId;
  return modeId === "bypassPermissions";
}

async function isSameWorkspaceChild(
  paseo: ServerPaseoApi,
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

export class AskNotifier {
  private readonly permissionNotices = new Map<string, PermissionNotice>();

  constructor(private readonly enqueue: (notice: Notice, paseo: ServerPaseoApi) => Promise<void>) {}

  private shouldSkipAgent(agent: HookAgentLike): boolean {
    return Boolean(agent.archivedAt) || isHiddenHelperAgent(agent);
  }

  async onStructuredCardPosted(
    agent: HookAgentLike,
    card: AskCardData & { origin?: { cursor: { epoch: string; seq: number } } },
    paseo: ServerPaseoApi,
  ): Promise<void> {
    if (this.shouldSkipAgent(agent)) return;
    await this.enqueue({
      kind: "structured-question", agentId: agent.id, cardId: card.cardId,
      ...(card.awaitingTurnEnd ? { originTurnId: card.originTurnId ?? null, cursor: card.origin?.cursor } : {}),
    }, paseo);
  }

  async onTurnCompleted(
    agent: HookAgentLike,
    turnId: string | null,
    paseo: ServerPaseoApi,
    deferWarning?: (check: () => Promise<void>) => void,
  ): Promise<"awaiting-reply" | void> {
    if (!turnId || this.shouldSkipAgent(agent)) return;

    const page = await paseo.agents
      .ref(agent.id)
      .timeline.refetch({ direction: "tail", limit: 1, wholeTurns: true });
    if (!page || page.error || page.gap || page.staleCursor || !Array.isArray(page.entries)) {
      throw new Error("Final reply timeline unavailable");
    }
    if (page.agent && this.shouldSkipAgent(page.agent)) return;

    const source = {
      id: agent.id,
      parentAgentId: agent.parentAgentId,
      workspaceId: page.agent?.workspaceId ?? agent.workspaceId,
      labels: page.agent?.labels ?? agent.labels,
    };
    if (!(await isUserFacingReply(paseo, source))) return;

    const agentMeta =
      page.agent?.metadata &&
      typeof page.agent.metadata === "object" &&
      !Array.isArray(page.agent.metadata)
        ? (page.agent.metadata as Record<string, unknown>)
        : agent.metadata ?? null;

    const pendingCards = parsePendingCardsMetadata(agentMeta);
    if (pendingCards.some((card) => card.originTurnId === turnId)) {
      return;
    }

    const rows = page.entries as unknown as ProjectedTimelineRow[];
    if (isCompactionTurn(rows, turnId) || turnHasAsyncQuestion(rows, turnId)) return;
    let replyText = "";
    let replyAtMs = 0;
    for (let i = rows.length - 1; i >= 0; i--) {
      const row = rows[i]!;
      if (row.turnId && row.turnId !== turnId) continue;
      if (row.item.type === "assistant_message" && typeof row.item.text === "string") {
        replyText = row.item.text;
        const parsedMs = Date.parse(row.timestamp);
        replyAtMs = Number.isFinite(parsedMs) ? parsedMs : 0;
        break;
      }
    }
    // The completed event can beat the projected timeline.
    if (!replyText.trim()) return "awaiting-reply";
    if (isReplyOwnedByStructuredCard(agentMeta, turnId, replyAtMs)) {
      return;
    }

    const scheduleId = extractScheduleId(page.agent?.labels);
    const parsed = parseReplyQuestions(replyText);
    if (
      (scheduleId || parsed) &&
      /^(?:better-paseo-)?antigravity(?:-|$)/i.test(page.agent?.provider ?? agent.provider ?? "") &&
      /(?:^|\n)⚠\ufe0f?[ \t]+[^\r\n]+$/.test(replyText.trimEnd())
    ) {
      const stored = parseLastErrorMetadata(agentMeta?.[LAST_ERROR_METADATA_KEY]);
      if (
        stored?.turnId === turnId ||
        hasActiveRecoveryMetadata(agentMeta) ||
        hasActiveRecoveryClaim(agentMeta)
      ) {
        return;
      }
      // Let the router finish its hook before treating the warning as a report.
      if (deferWarning) return deferWarning(async () => { await this.onTurnCompleted(agent, turnId, paseo); });
    }
    if (parsed) {
      if (isQuestionReplyDismissed(replyAtMs, agentMeta?.[QUESTION_DISMISSED_AT_METADATA_KEY])) return;
    } else {
      if (!scheduleId || isNoReplyText(replyText)) return;
      if ((await getScheduleMetaById(scheduleId))?.archiveOnFinish) return;
    }
    await this.enqueue({
      kind: parsed ? "text-question" : "report",
      agentId: agent.id,
      replyAtMs,
      digest: fingerprintString(replyText),
    }, paseo);
  }

  async onTurnFailed(
    agent: HookAgentLike,
    turnId: string | null,
    errorMessage: string,
    paseo: ServerPaseoApi,
    options?: { retrySummary?: ErrorRetrySummary; failureKind?: FailureKind },
  ): Promise<void> {
    if (this.shouldSkipAgent(agent)) return;
    const fullAgent = agent.labels
      ? agent
      : ((await paseo.agents.ref(agent.id).refresh().catch(() => null))?.agent ?? agent);
    if (this.shouldSkipAgent(fullAgent)) return;
    if (await isSameWorkspaceChild(paseo, fullAgent)) return;
    const cleaned = errorMessage.trim() || "执行异常中断";
    const occurredAt = new Date().toISOString();
    const retrySummary = options?.retrySummary;
    const failureKind = resolveFailureKind({
      explicit: options?.failureKind,
      message: cleaned,
      retrySummary,
    });
    const persistFailureKind =
      failureKind === "rate_limit" || options?.failureKind === "error"
        ? failureKind
        : undefined;

    await paseo.agents
      .ref(agent.id)
      .setMetadata({
        [LAST_ERROR_METADATA_KEY]: {
          turnId,
          message: cleaned.slice(0, 600),
          occurredAt,
          ...(retrySummary ? { retrySummary } : {}),
          ...(persistFailureKind ? { failureKind: persistFailureKind } : {}),
        },
      });

    await this.enqueue({ kind: "error", agentId: agent.id, turnId, occurredAt }, paseo);
  }

  readingAsyncQuestion(agentId: string, requestId: string): boolean {
    return this.permissionNotices.get(`${agentId}:${requestId}`)?.asyncQuestion === true;
  }

  cancelPermissionNotices(agentId?: string, requestId?: string): void {
    const keys = requestId === undefined ? this.permissionNotices.keys() : [`${agentId}:${requestId}`];
    for (const key of keys) {
      const notice = this.permissionNotices.get(key);
      if (agentId !== undefined && notice?.agentId !== agentId) continue;
      this.permissionNotices.delete(key);
    }
  }

  async onPermissionRequested(
    agent: HookAgentLike,
    request: PermissionRequestLike,
    paseo: ServerPaseoApi,
  ): Promise<void> {
    if (this.shouldSkipAgent(agent)) return;
    const key = `${agent.id}:${request.id}`;
    if (this.permissionNotices.has(key)) return;
    const nowMs = Date.now();
    const question = request.kind === "question";
    const asyncQuestion = question && asyncQuestionTool(request) === "request_user_input_async";
    const notice: PermissionNotice = { agentId: agent.id, asyncQuestion };
    this.permissionNotices.set(key, notice);

    try {
      const live = (await paseo.agents.ref(agent.id).refresh().catch(() => null))?.agent;
      if (this.permissionNotices.get(key) !== notice || (live && this.shouldSkipAgent(live))) return;
      const pending = live?.pendingPermissions;
      const graceMs = question
        ? 0
        : mayAutoResolveClaudeCompoundRemoval(agent, live, request)
          ? AUTO_BYPASS_REMOVAL_GRACE_MS
          : mayAutoResolve(agent, live)
            ? PERMISSION_NOTICE_GRACE_MS
            : 0;
      if (graceMs === 0 && Array.isArray(pending) && !pending.some(p => p.id === request.id)) return;
      await this.enqueue({
        kind: question ? "native-question" : "permission",
        agentId: agent.id,
        requestId: request.id,
        ...(graceMs > 0 ? { notBefore: nowMs + graceMs } : {}),
        ...(asyncQuestion ? { originTurnId: live?.activeTurn?.turnId ?? null } : {}),
      }, paseo);
    } finally {
      if (this.permissionNotices.get(key) === notice) this.permissionNotices.delete(key);
    }
  }
}
