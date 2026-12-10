import type { RpcInput } from "@getpaseo/plugin";
import type { PluginHandlerContext, PluginHookAgent } from "@getpaseo/plugin/server";
import { z } from "zod";
import {
  DISMISSED_CARD_METADATA_KEY,
  LAST_ERROR_METADATA_KEY,
  PENDING_CARD_METADATA_KEY,
  QUESTION_DISMISSED_AT_METADATA_KEY,
  askCardDataSchema,
  parseLastErrorMetadata,
  type AskCardData,
} from "../shared/ask-card";
import { formatQuestionSnapshotMarkdown } from "../shared/history-resolver";
import {
  classifyBusinessProject,
  extractBotId,
  extractScheduleId,
  isHiddenHelperAgent,
} from "../shared/project-classifier";
import {
  collectCompactionTurnIds,
  isCompactionTurn,
  isCompactionTurnId,
  isCompactionUserMessage,
} from "../shared/compaction";
import { isAutoResumeMessageId } from "../shared/auto-resume";
import { isErrorRetryMessageId } from "../shared/error-retry";
import { summarizeQuestionTitle } from "../shared/question-parser";
import type { actOnAskCardRpc, resolveAskCardRpc } from "../shared/rpc";
import type { ProjectGroupRule } from "../shared/settings";
import { HISTORY_METADATA_KEY } from "../shared/types";

type Paseo = PluginHandlerContext["paseo"];
type AgentHandle = ReturnType<Paseo["agents"]["ref"]>;
type Agent = NonNullable<Awaited<ReturnType<AgentHandle["refresh"]>>>["agent"];
type TimelinePage = Awaited<ReturnType<AgentHandle["timeline"]["refetch"]>>;

const registrationSchema = askCardDataSchema.extend({
  origin: z
    .object({
      turnId: z.string().nullable(),
      cursor: z.object({ epoch: z.string(), seq: z.number().int().nonnegative() }),
    })
    .optional(),
  submission: z.string().optional(),
});
type PendingCard = z.infer<typeof registrationSchema>;
type SettledStatus = Exclude<AskCardData["status"], "pending">;

export interface CardStateCallbacks {
  readonly onCardSettled?: (agentId: string, cardId: string, status: SettledStatus) => void;
  readonly onErrorCleared?: (agentId: string) => void;
  readonly getProjectRules?: () => readonly ProjectGroupRule[];
  readonly getPromptTitlePathMarkers?: () => readonly string[];
}

const agentWrites = new Map<string, Promise<void>>();

function serialize<T>(agentId: string, work: () => Promise<T>): Promise<T> {
  const result = (agentWrites.get(agentId) ?? Promise.resolve()).then(work);
  const tail = result.then(
    () => {},
    () => {},
  );
  agentWrites.set(agentId, tail);
  void tail.then(() => {
    if (agentWrites.get(agentId) === tail) agentWrites.delete(agentId);
  });
  return result;
}

async function refreshAgent(handle: AgentHandle): Promise<Agent> {
  const snapshot = await handle.refresh();
  if (!snapshot) throw new Error("会话暂时不可用，请稍后重试");
  return snapshot.agent;
}

function storedCard(agent: Agent): PendingCard | null {
  const parsed = registrationSchema.safeParse(agent.metadata?.[PENDING_CARD_METADATA_KEY]);
  return parsed.success ? parsed.data : null;
}

function storedDismissedCard(agent: Agent): PendingCard | null {
  const parsed = registrationSchema.safeParse(agent.metadata?.[DISMISSED_CARD_METADATA_KEY]);
  return parsed.success ? parsed.data : null;
}

async function latestAssistantTimestampMs(handle: AgentHandle): Promise<number> {
  try {
    const page = await handle.timeline.refetch({
      direction: "tail",
      projection: "projected",
      limit: 20,
    });
    if (!page || page.error || !Array.isArray(page.entries)) return 0;
    let maxMs = 0;
    for (const row of page.entries) {
      if (row.item.type !== "assistant_message") continue;
      const ts = Date.parse(row.timestamp);
      if (Number.isFinite(ts) && ts > maxMs) maxMs = ts;
    }
    return maxMs;
  } catch {
    return 0;
  }
}

async function finishSettlement(handle: AgentHandle) {
  await handle.setMetadata({ [PENDING_CARD_METADATA_KEY]: null });
}

async function currentPending(handle: AgentHandle, agent: Agent) {
  const card = storedCard(agent);
  if (!card || card.status === "pending") return card;
  await finishSettlement(handle);
  return null;
}

function idle(agent: Agent): boolean {
  return !agent.activeTurn && agent.status !== "running" && agent.status !== "initializing";
}

function sendId(card: PendingCard): string {
  return "ask-inbox:answer:" + card.cardId;
}

function isMachinePrompt(text: string): boolean {
  const value = text.trim();
  if (/^<(?:system-reminder|chat-history-summary|paseo-system)\b/.test(value)) return true;
  return /(?:^|\n\n)<paseo-message\s+[^>]*\bkind="(?:agent-message|agent-notification|change-request-update|schedule)"[^>]*(?:\/>|>[\s\S]*<\/paseo-message>)$/.test(
    value,
  );
}

async function firstUserReply(
  handle: AgentHandle,
  card: Pick<PendingCard, "origin" | "createdAt"> & { cardId?: string },
) {
  const cursor = card.origin?.cursor;
  let page = await handle.timeline.refetch(
    cursor
      ? { direction: "after", projection: "projected", cursor, limit: 128 }
      : { direction: "tail", projection: "projected", limit: 128 },
  );
  const forward = Boolean(cursor && !page.staleCursor && !page.gap && page.epoch === cursor.epoch);
  if (cursor && !forward) {
    page = await handle.timeline.refetch({
      direction: "tail",
      projection: "projected",
      limit: 128,
    });
  }
  let first: Extract<TimelinePage["entries"][number]["item"], { type: "user_message" }> | undefined;
  const created = Date.parse(card.createdAt);
  for (;;) {
    if (page.error) throw new Error(page.error);
    for (const row of page.entries) {
      const item = row.item;
      if (
        item.type !== "user_message" ||
        isAutoResumeMessageId(item.clientMessageId) ||
        isAutoResumeMessageId(item.messageId) ||
        isErrorRetryMessageId(item.clientMessageId) ||
        isErrorRetryMessageId(item.messageId) ||
        isCompactionUserMessage(item) ||
        (!item.clientMessageId && isMachinePrompt(item.text))
      )
        continue;
      if (forward ? row.seqStart <= cursor!.seq : Date.parse(row.timestamp) <= created) continue;
      const replyId = item.clientMessageId ?? item.messageId;
      if (
        card.cardId &&
        replyId?.startsWith("ask-inbox:answer:") &&
        replyId !== "ask-inbox:answer:" + card.cardId
      )
        continue;
      first = item;
      break;
    }
    if (forward) {
      if (first || !page.hasNewer || !page.endCursor) return first;
      page = await handle.timeline.refetch({
        direction: "after",
        projection: "projected",
        cursor: page.endCursor,
        limit: 128,
      });
    } else {
      if (
        !page.hasOlder ||
        !page.startCursor ||
        Date.parse(page.entries[0]?.timestamp ?? "") <= created
      )
        return first;
      page = await handle.timeline.refetch({
        direction: "before",
        projection: "projected",
        cursor: page.startCursor,
        limit: 128,
      });
    }
  }
}

function buildCardHistoryRecord(
  agent: Agent,
  card: PendingCard,
  action: "answered" | "dismissed",
  handledAt: string,
  answer?: string,
  callbacks?: CardStateCallbacks,
) {
  const botId = extractBotId(agent);
  const project = classifyBusinessProject({
    cwd: agent.cwd,
    agentTitle: agent.title,
    botId,
    rules: callbacks?.getProjectRules?.(),
    promptTitlePathMarkers: callbacks?.getPromptTitlePathMarkers?.(),
  });
  return {
    kind: "structured-question",
    action,
    handledAt,
    replyAtIso: card.createdAt,
    title: (agent.title?.trim() || agent.id.slice(0, 8)).slice(0, 120),
    projectKey: project.key,
    projectLabel: project.label,
    isBot: Boolean(botId),
    scheduleId: extractScheduleId(agent.labels),
    summary: summarizeQuestionTitle(card.questions[0]!.title),
    ...(answer ? { responsePreview: answer.slice(0, 320) } : {}),
    askedPromptText: formatQuestionSnapshotMarkdown({
      questions: card.questions,
      precedingContext: card.context ?? "",
    }),
  };
}

async function settle(
  handle: AgentHandle,
  agent: Agent,
  card: PendingCard,
  status: SettledStatus,
  answer?: string,
  reason?: "replacement",
  callbacks?: CardStateCallbacks,
) {
  const answeredAt = new Date().toISOString();
  const settled = {
    ...card,
    status,
    answeredAt,
    ...(answer ? { answeredText: answer.slice(0, 2000) } : {}),
    ...(reason ? { reason } : {}),
  };
  if (answer && (status === "answered" || status === "superseded")) {
    await handle.setMetadata({
      [PENDING_CARD_METADATA_KEY]: settled,
      [DISMISSED_CARD_METADATA_KEY]: null,
      [HISTORY_METADATA_KEY]: buildCardHistoryRecord(agent, card, "answered", answeredAt, answer, callbacks),
    });
  } else if (status === "dismissed") {
    const latestReplyMs = await latestAssistantTimestampMs(handle);
    const createdMs = Date.parse(card.createdAt);
    const dismissedAtMs = Math.max(
      Date.now(),
      Number.isFinite(createdMs) ? createdMs : 0,
      latestReplyMs,
    );
    const { submission: _ignoredSubmission, ...reopenable } = card;
    await handle.setMetadata({
      [PENDING_CARD_METADATA_KEY]: settled,
      [QUESTION_DISMISSED_AT_METADATA_KEY]: new Date(dismissedAtMs).toISOString(),
      [DISMISSED_CARD_METADATA_KEY]: { ...reopenable, status: "pending" },
      [HISTORY_METADATA_KEY]: buildCardHistoryRecord(agent, card, "dismissed", answeredAt, undefined, callbacks),
    });
  } else {
    await handle.setMetadata({
      [PENDING_CARD_METADATA_KEY]: settled,
      [DISMISSED_CARD_METADATA_KEY]: null,
    });
  }
  await finishSettlement(handle);
  callbacks?.onCardSettled?.(agent.id, card.cardId, status);
}

async function sendRecordedAnswer(
  handle: AgentHandle,
  agent: Agent,
  card: PendingCard,
  answer: string,
  callbacks?: CardStateCallbacks,
) {
  await handle.send(answer, { messageId: sendId(card), activeTurnBehavior: "queue" });
  await settle(handle, agent, card, "answered", answer, undefined, callbacks);
}

async function settleIfReplied(
  handle: AgentHandle,
  agent: Agent,
  card: PendingCard,
  callbacks?: CardStateCallbacks,
): Promise<boolean> {
  const reply = await firstUserReply(handle, card);
  if (!reply) return false;
  const submitted = reply.clientMessageId === sendId(card) || reply.messageId === sendId(card);
  await settle(handle, agent, card, submitted ? "answered" : "superseded", reply.text, undefined, callbacks);
  return true;
}

export function registerAskCard(
  paseo: Paseo,
  agentId: string,
  card: AskCardData,
  callbacks?: CardStateCallbacks,
) {
  return serialize(agentId, async () => {
    const handle = paseo.agents.ref(agentId);
    let page = await handle.timeline.refetch({
      direction: "tail",
      projection: "projected",
      limit: 1,
    });
    if (page.error || !page.agent) throw new Error(page.error || "会话暂时不可用");
    if (page.agent.archivedAt || isHiddenHelperAgent(page.agent))
      throw new Error("此会话不接收待答卡");
    const prior = await currentPending(handle, page.agent);
    if (prior && !(await settleIfReplied(handle, page.agent, prior, callbacks))) {
      if (prior.submission) await sendRecordedAnswer(handle, page.agent, prior, prior.submission, callbacks);
      else await settle(handle, page.agent, prior, "superseded", undefined, "replacement", callbacks);
    }
    if (prior) {
      page = await handle.timeline.refetch({
        direction: "tail",
        projection: "projected",
        limit: 1,
      });
      if (page.error || !page.agent) throw new Error(page.error || "会话暂时不可用");
    }
    const origin = {
      turnId: page.agent.activeTurn?.turnId ?? null,
      cursor: { epoch: page.epoch, seq: page.window.maxSeq },
    };
    await handle.setMetadata({
      [PENDING_CARD_METADATA_KEY]: { ...card, origin },
      [DISMISSED_CARD_METADATA_KEY]: null,
    });
  });
}

export function shouldClearStoredErrorOnTurn(params: {
  readonly storedTurnId: string | null;
  readonly turnId: string | null;
  readonly finished: boolean;
  readonly outcomeKind?: string;
}): boolean {
  if (!params.finished) {
    return !(params.storedTurnId && params.turnId === params.storedTurnId);
  }
  return params.outcomeKind === "completed";
}

async function isCurrentCompactionTurn(
  handle: AgentHandle,
  turnId: string | null,
): Promise<boolean> {
  if (isCompactionTurnId(turnId)) return true;
  const page = await handle.timeline
    .refetch({ direction: "tail", limit: 1, wholeTurns: true })
    .catch(() => null);
  if (!page || page.error || !Array.isArray(page.entries)) return false;
  return isCompactionTurn(page.entries, turnId);
}

export function reconcileTurn(
  paseo: Paseo,
  eventAgent: PluginHookAgent,
  turnId: string | null,
  finished: boolean,
  outcomeKind?: string,
  callbacks?: CardStateCallbacks,
) {
  if (isHiddenHelperAgent(eventAgent)) return;
  if (
    !finished &&
    !eventAgent.metadata?.[PENDING_CARD_METADATA_KEY] &&
    !eventAgent.metadata?.[LAST_ERROR_METADATA_KEY]
  )
    return;
  return serialize(eventAgent.id, async () => {
    const handle = paseo.agents.ref(eventAgent.id);
    const agent = await refreshAgent(handle);
    const card = await currentPending(handle, agent);
    const lastError = parseLastErrorMetadata(agent.metadata?.[LAST_ERROR_METADATA_KEY]);
    const compactionTurn = lastError ? await isCurrentCompactionTurn(handle, turnId) : false;
    if (
      lastError &&
      !compactionTurn &&
      (shouldClearStoredErrorOnTurn({
        storedTurnId: lastError.turnId,
        turnId,
        finished,
        outcomeKind,
      }) ||
        (await firstUserReply(handle, { createdAt: lastError.occurredAt })))
    ) {
      await handle.setMetadata({ [LAST_ERROR_METADATA_KEY]: null });
      callbacks?.onErrorCleared?.(agent.id);
    }
    if (!card) return;
    await settleIfReplied(handle, agent, card, callbacks);
  });
}

async function hasLaterRecoveredReply(
  handle: AgentHandle,
  lastError: { readonly turnId: string | null; readonly occurredAt: string },
): Promise<boolean> {
  const occurredMs = Date.parse(lastError.occurredAt);
  if (!Number.isFinite(occurredMs) || occurredMs <= 0) return false;
  const page = await handle.timeline.refetch({
    direction: "tail",
    projection: "projected",
    limit: 20,
  });
  if (page.error) return false;
  const compactionTurns = collectCompactionTurnIds(page.entries);
  return page.entries.some((row) => {
    if (row.turnId && compactionTurns.has(row.turnId)) return false;
    if (row.item.type !== "assistant_message") return false;
    if (row.item.text.trim().startsWith("[System Error]")) return false;
    if (lastError.turnId && row.turnId === lastError.turnId) return false;
    const rowMs = Date.parse(row.timestamp);
    return Number.isFinite(rowMs) && rowMs > occurredMs;
  });
}

export async function restorePendingCards(paseo: Paseo, callbacks?: CardStateCallbacks) {
  let cursor: string | undefined;
  let failed = 0;
  do {
    const result = await paseo.agents.list({
      includeBackground: true,
      page: { limit: 200, cursor },
    });
    for (const { agent: snapshot } of result.entries) {
      const hasStoredCard = Boolean(storedCard(snapshot));
      const hasStoredError = Boolean(
        parseLastErrorMetadata(snapshot.metadata?.[LAST_ERROR_METADATA_KEY]),
      );
      if ((!hasStoredCard && !hasStoredError) || snapshot.archivedAt || isHiddenHelperAgent(snapshot))
        continue;
      try {
        await serialize(snapshot.id, async () => {
          const handle = paseo.agents.ref(snapshot.id);
          const agent = await refreshAgent(handle);
          if (agent.archivedAt || isHiddenHelperAgent(agent)) return;
          const lastError = parseLastErrorMetadata(agent.metadata?.[LAST_ERROR_METADATA_KEY]);
          if (
            lastError &&
            agent.status !== "error" &&
            agent.attentionReason !== "error" &&
            (agent.status === "running" ||
              agent.status === "initializing" ||
              (agent.attentionReason === "finished" &&
                Date.parse(agent.attentionTimestamp ?? "") > Date.parse(lastError.occurredAt)) ||
              (await hasLaterRecoveredReply(handle, lastError)) ||
              (await firstUserReply(handle, { createdAt: lastError.occurredAt })))
          ) {
            await handle.setMetadata({ [LAST_ERROR_METADATA_KEY]: null });
            callbacks?.onErrorCleared?.(agent.id);
          }
          const card = await currentPending(handle, agent);
          if (!card || !idle(agent) || (await settleIfReplied(handle, agent, card, callbacks))) return;
          if (card.submission) await sendRecordedAnswer(handle, agent, card, card.submission, callbacks);
        });
      } catch (error) {
        failed++;
        console.warn(
          "Ask Inbox could not restore agent",
          snapshot.id,
          error instanceof Error ? error.message : "restore failed",
        );
      }
    }
    cursor = result.pageInfo.hasMore ? (result.pageInfo.nextCursor ?? undefined) : undefined;
  } while (cursor);
  return { failed };
}

export function actOnAskCard(
  input: RpcInput<typeof actOnAskCardRpc>,
  paseo: Paseo,
  callbacks?: CardStateCallbacks,
) {
  return serialize(input.agentId, async () => {
    const handle = paseo.agents.ref(input.agentId);
    const agent = await refreshAgent(handle);
    if (agent.archivedAt || isHiddenHelperAgent(agent)) throw new Error("此会话当前无法处理回复");
    const card = await currentPending(handle, agent);
    if (input.action === "reopen") {
      if (card) return { status: "stale" as const };
      const dismissed = storedDismissedCard(agent);
      if (!dismissed || (input.cardId && dismissed.cardId !== input.cardId)) {
        return { status: "stale" as const };
      }
      if (await firstUserReply(handle, dismissed)) {
        await handle.setMetadata({ [DISMISSED_CARD_METADATA_KEY]: null });
        return { status: "stale" as const };
      }
      const restored: PendingCard = { ...dismissed, status: "pending" };
      await handle.setMetadata({
        [PENDING_CARD_METADATA_KEY]: restored,
        [QUESTION_DISMISSED_AT_METADATA_KEY]: null,
        [DISMISSED_CARD_METADATA_KEY]: null,
        [HISTORY_METADATA_KEY]: null,
      });
      return { status: "reopened" as const };
    }
    if (!card || card.cardId !== input.cardId || (await settleIfReplied(handle, agent, card, callbacks))) {
      return { status: "stale" as const };
    }
    if (input.action === "dismiss") {
      if (card.submission) throw new Error("回复正在确认，请稍后刷新");
      await settle(handle, agent, card, "dismissed", undefined, undefined, callbacks);
      return { status: "dismissed" as const };
    }
    const answer = input.answerText.trim();
    if (!answer) throw new Error("请先选择选项或输入回复内容");
    if (card.submission && card.submission !== answer)
      throw new Error("已有另一份回复等待确认，请刷新");
    if (!card.submission)
      await handle.setMetadata({ [PENDING_CARD_METADATA_KEY]: { ...card, submission: answer } });
    await sendRecordedAnswer(handle, agent, card, answer, callbacks);
    return { status: "answered" as const };
  });
}

export function resolveLegacyCard(
  input: RpcInput<typeof resolveAskCardRpc>,
  paseo: Paseo,
  callbacks?: CardStateCallbacks,
) {
  return serialize(input.agentId, async () => {
    const handle = paseo.agents.ref(input.agentId);
    const agent = await refreshAgent(handle);
    if (agent.archivedAt || isHiddenHelperAgent(agent)) return { ok: false };
    const card = await currentPending(handle, agent);
    if (!card || card.cardId !== input.cardId) return { ok: false };
    if (input.status === "dismissed" && !card.submission) {
      if (await settleIfReplied(handle, agent, card, callbacks)) return { ok: false };
      await settle(handle, agent, card, "dismissed", undefined, undefined, callbacks);
      return { ok: true };
    }
    const reply = await firstUserReply(handle, card);
    if (!reply) return { ok: false };
    await settle(
      handle,
      agent,
      card,
      input.status === "answered" && input.answeredText === reply.text ? "answered" : "superseded",
      reply.text,
      undefined,
      callbacks,
    );
    return { ok: true };
  });
}
