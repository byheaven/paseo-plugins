import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  LAST_ERROR_METADATA_KEY,
  QUESTION_DISMISSED_AT_METADATA_KEY,
  formatPermissionDisplayTitle,
  formatPermissionInputPreview,
  isQuestionReplyDismissed,
  isReplyOwnedByStructuredCard,
  parseLastErrorMetadata,
  parsePendingCardsMetadata,
  type AskCardData,
  type PermissionMcpIdentity,
} from "../shared/ask-card";
import { isCompactionTurn } from "../shared/compaction";
import { isHiddenHelperAgent } from "../shared/bot-identity";
import {
  extractParentAgentLink,
  extractScheduleId,
  resolveSameWorkspaceChild,
  resolveScheduledDisplayTitle,
  type SameWorkspaceChildCandidate,
} from "../shared/project-classifier";
import {
  fingerprintString,
  parseReplyQuestions,
  summarizeQuestionTitle,
} from "../shared/question-parser";
import { stripQuestionNumberPrefix } from "../shared/question-prefix";
import {
  isNoReplyText,
  parseReportBlocks,
  summarizeReport,
} from "../shared/report-blocks";
import {
  formatDiskBytes,
  hasActiveRecoveryMetadata,
  type ErrorRetrySummary,
} from "../shared/recovery-contract";
import { ASK_INBOX_SCREEN_ID, type ProjectedTimelineRow } from "../shared/types";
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

const MAX_NOTIFIED_KEYS = 400;
// Match Paseo's permission notice grace period while another plugin may answer.
const PERMISSION_NOTICE_GRACE_MS = 20_000;

interface PermissionNotice {
  agentId: string;
  timer?: ReturnType<typeof setTimeout>;
}

function keepsManualMode({ labels, metadata }: HookAgentLike): boolean {
  return ["smart-router.keep-mode", "smart-router.keepMode"].some(key =>
    [labels?.[key], metadata?.[key]].some(value =>
      value === true || value === 1 ||
      (typeof value === "string" && /^(true|1|yes|on)$/i.test(value.trim())),
    ),
  );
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
  private readonly notified = new Set<string>();
  private readonly permissionNotices = new Map<string, PermissionNotice>();

  constructor(private readonly server: PluginServerContext) {}

  private rememberKey(key: string): boolean {
    if (this.notified.has(key)) return false;
    if (this.notified.size >= MAX_NOTIFIED_KEYS) {
      const oldest = this.notified.values().next().value;
      if (oldest !== undefined) this.notified.delete(oldest);
    }
    this.notified.add(key);
    return true;
  }

  private shouldSkipAgent(agent: HookAgentLike): boolean {
    return Boolean(agent.archivedAt) || isHiddenHelperAgent(agent);
  }

  async onStructuredCardPosted(
    agent: HookAgentLike,
    card: AskCardData,
  ): Promise<void> {
    if (this.shouldSkipAgent(agent)) return;
    const dedupeKey = `ask-card:${agent.id}:${card.cardId}`;
    if (!this.rememberKey(dedupeKey)) return;

    const firstQuestion = card.questions[0];
    const firstTitle = summarizeQuestionTitle(
      firstQuestion
        ? stripQuestionNumberPrefix(firstQuestion.title, firstQuestion.number)
        : card.summary ?? "有新问题等你确认",
    );
    const title = agent.title?.trim() || "收件箱 · 待答";
    const body =
      card.questions.length > 1
        ? `${card.questions.length} 题 · ${firstTitle}`
        : firstTitle;

    await this.server.notifications.send({
      title,
      body,
      key: dedupeKey.slice(0, 128),
      open: {
        type: "screen",
        screenId: ASK_INBOX_SCREEN_ID,
        params: { agentId: agent.id, cardId: card.cardId },
      },
      data: { agentId: agent.id, cardId: card.cardId },
    });
  }

  async onTurnCompleted(
    agent: HookAgentLike,
    turnId: string | null,
    paseo: ServerPaseoApi,
    deferWarning?: (check: () => Promise<void>) => void,
  ): Promise<void> {
    if (!turnId || this.shouldSkipAgent(agent)) return;

    const page = await paseo.agents
      .ref(agent.id)
      .timeline.refetch({ direction: "tail", limit: 1, wholeTurns: true });
    if (!page || page.error || !Array.isArray(page.entries)) return;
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
    if (isCompactionTurn(rows, turnId)) return;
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
    if (!replyText.trim()) return;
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
      if (stored?.turnId === turnId || hasActiveRecoveryMetadata(agentMeta)) return;
      // Let the router finish its hook before treating the warning as a report.
      if (deferWarning) return deferWarning(() => this.onTurnCompleted(agent, turnId, paseo));
    }
    const scheduleMeta = scheduleId ? await getScheduleMetaById(scheduleId) : null;

    if (parsed) {
      if (isQuestionReplyDismissed(replyAtMs, agentMeta?.[QUESTION_DISMISSED_AT_METADATA_KEY])) {
        return;
      }
      const digest = fingerprintString(replyText);
      const dedupeKey = `ask-text:${agent.id}:${digest}`;
      if (!this.rememberKey(dedupeKey)) return;

      const firstParsed = parsed.questions[0];
      const firstTitle = summarizeQuestionTitle(
        firstParsed
          ? stripQuestionNumberPrefix(firstParsed.title, firstParsed.number)
          : parsed.replyPromptSummary ?? "有新问题等你确认",
      );
      const rawTitle = agent.title?.trim() || "收件箱 · 待答";
      const title = scheduleId
        ? resolveScheduledDisplayTitle({
            rawTitle,
            scheduleName: scheduleMeta?.name,
          })
        : rawTitle;
      const body =
        parsed.questions.length > 1
          ? `${parsed.questions.length} 题 · ${firstTitle}`
          : firstTitle;

      await this.server.notifications.send({
        title,
        body,
        key: dedupeKey.slice(0, 128),
        open: {
          type: "screen",
          screenId: ASK_INBOX_SCREEN_ID,
          params: { agentId: agent.id },
        },
        data: { agentId: agent.id },
      });
      return;
    }

    if (!scheduleId || isNoReplyText(replyText)) return;
    if (scheduleMeta?.archiveOnFinish) return;

    const digest = fingerprintString(replyText);
    const dedupeKey = `inbox-report:${agent.id}:${digest}`;
    if (!this.rememberKey(dedupeKey)) return;

    const blocks = parseReportBlocks(replyText);
    const rawTitle = agent.title?.trim() || page.agent?.title?.trim() || "收件箱 · 新汇报";
    const title = resolveScheduledDisplayTitle({
      rawTitle,
      scheduleName: scheduleMeta?.name,
      blocks,
    });
    const body = summarizeReport(blocks, replyText) || "有新的定时汇报待查阅";

    await this.server.notifications.send({
      title,
      body,
      key: dedupeKey.slice(0, 128),
      open: {
        type: "screen",
        screenId: ASK_INBOX_SCREEN_ID,
        params: { agentId: agent.id },
      },
      data: { agentId: agent.id },
    });
  }

  async onTurnFailed(
    agent: HookAgentLike,
    turnId: string | null,
    errorMessage: string,
    paseo: ServerPaseoApi,
    options?: { retrySummary?: ErrorRetrySummary },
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

    await paseo.agents
      .ref(agent.id)
      .setMetadata({
        [LAST_ERROR_METADATA_KEY]: {
          turnId,
          message: cleaned.slice(0, 600),
          occurredAt,
          ...(retrySummary ? { retrySummary } : {}),
        },
      })
      .catch(() => {});

    const dedupeKey = `ask-error:${agent.id}:${turnId ?? fingerprintString(cleaned)}`;
    if (!this.rememberKey(dedupeKey)) return;

    const title = agent.title?.trim() || "收件箱 · 执行出错";
    let prefix = "执行出错";
    if (retrySummary?.disposition === "exhausted") {
      prefix = `自动重试 ${retrySummary.attempts}/${retrySummary.maxAttempts} 次仍失败`;
    } else if (retrySummary?.disposition === "low_disk") {
      const freeText =
        typeof retrySummary.diskFreeBytes === "number"
          ? `（仅剩 ${formatDiskBytes(retrySummary.diskFreeBytes)}）`
          : "";
      prefix = `磁盘空间不足${freeText}`;
    } else if (retrySummary?.disposition === "side_effect_blocked") {
      prefix = "含未落盘高风险操作，已暂停自动重试";
    }
    const body = `${prefix} · ${summarizeQuestionTitle(cleaned)}`;

    await this.server.notifications.send({
      title,
      body,
      key: dedupeKey.slice(0, 128),
      open: {
        type: "screen",
        screenId: ASK_INBOX_SCREEN_ID,
        params: { agentId: agent.id },
      },
      data: { agentId: agent.id },
    });
  }

  cancelPermissionNotices(agentId?: string, requestId?: string): void {
    const keys = requestId === undefined ? this.permissionNotices.keys() : [`${agentId}:${requestId}`];
    for (const key of keys) {
      const notice = this.permissionNotices.get(key);
      if (agentId !== undefined && notice?.agentId !== agentId) continue;
      clearTimeout(notice?.timer);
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
    const due = Date.now() + PERMISSION_NOTICE_GRACE_MS;
    const notice: PermissionNotice = { agentId: agent.id };
    this.permissionNotices.set(key, notice);

    const check = async (afterGrace: boolean): Promise<void> => {
      const live = (await paseo.agents.ref(agent.id).refresh().catch(() => null))?.agent;
      // Resolution or shutdown can race either read, even if the snapshot still lists the request.
      if (this.permissionNotices.get(key) !== notice) return;
      if (live && this.shouldSkipAgent(live)) {
        this.permissionNotices.delete(key);
        return;
      }
      if (!afterGrace && request.kind !== "question" && mayAutoResolve(agent, live)) {
        notice.timer = setTimeout(() => {
          void check(true).catch(error => {
            console.warn("Ask Inbox could not send approval notification", agent.id, request.id, error);
          });
        }, Math.max(0, due - Date.now()));
        return;
      }

      this.permissionNotices.delete(key);
      const pending = live?.pendingPermissions;
      if (afterGrace && Array.isArray(pending) && !pending.some(p => p.id === request.id)) return;
      await this.sendPermissionNotice(agent, request);
    };
    await check(false);
  }

  private async sendPermissionNotice(
    agent: HookAgentLike,
    request: PermissionRequestLike,
  ): Promise<void> {
    if (request.kind === "question") {
      const dedupeKey = `ask-native:${agent.id}:${request.id}`;
      if (!this.rememberKey(dedupeKey)) return;

      const input =
        request.input && typeof request.input === "object" && !Array.isArray(request.input)
          ? (request.input as Record<string, unknown>)
          : null;
      const rawQuestions = input && Array.isArray(input.questions) ? input.questions : [];
      const first = rawQuestions[0] as { question?: unknown; title?: unknown } | undefined;
      const firstRaw =
        (typeof first?.question === "string" && first.question.trim()) ||
        (typeof first?.title === "string" && first.title.trim()) ||
        request.description?.trim() ||
        "有新的原生提问等你回复";
      const firstText = stripQuestionNumberPrefix(firstRaw, 1);

      const title = agent.title?.trim() || "收件箱 · 待答";
      const body =
        rawQuestions.length > 1
          ? `${rawQuestions.length} 题 · ${summarizeQuestionTitle(firstText)}`
          : summarizeQuestionTitle(firstText);

      await this.server.notifications.send({
        title,
        body,
        key: dedupeKey.slice(0, 128),
        open: {
          type: "screen",
          screenId: ASK_INBOX_SCREEN_ID,
          params: { agentId: agent.id },
        },
        data: { agentId: agent.id },
      });
      return;
    }

    const dedupeKey = `ask-perm:${agent.id}:${request.id}`;
    if (!this.rememberKey(dedupeKey)) return;

    const actionName = formatPermissionDisplayTitle(request);
    const preview = formatPermissionInputPreview(actionName, request.input);
    const detail = request.description?.trim() || preview || actionName;
    const title = agent.title?.trim() || "收件箱 · 待审批";
    const body = `待审批 · ${summarizeQuestionTitle(detail)}`;

    await this.server.notifications.send({
      title,
      body,
      key: dedupeKey.slice(0, 128),
      open: {
        type: "screen",
        screenId: ASK_INBOX_SCREEN_ID,
        params: { agentId: agent.id },
      },
      data: { agentId: agent.id },
    });
  }
}
