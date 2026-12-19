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
import {
  inferHistoryAnswersFromResponseText,
  trimHistoryPreview,
  type HistoryLedgerRecord,
} from "../shared/history";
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
} from "../shared/compaction";
import { firstHumanReply } from "../shared/human-reply";
import { parseReplyQuestions, summarizeQuestionTitle } from "../shared/question-parser";
import { extractPriorUnreadReport, parseReportBlocks, summarizeReport } from "../shared/report-blocks";
import type { actOnAskCardRpc, resolveAskCardRpc, settleReportRpc } from "../shared/rpc";
import type { ProjectGroupRule } from "../shared/settings";
import {
  HISTORY_METADATA_KEY,
  READ_AT_METADATA_KEY,
  type HistoryQuestionAnswer,
  type MetadataJsonValue,
  type ReportInboxItem,
  type ReportTimelineCursor,
} from "../shared/types";

type Paseo = PluginHandlerContext["paseo"];
type AgentHandle = ReturnType<Paseo["agents"]["ref"]>;
type Agent = NonNullable<Awaited<ReturnType<AgentHandle["refresh"]>>>["agent"];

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
  readonly onReportSettled?: (agentId: string) => void;
  readonly getTrackedReport?: (agentId: string) => ReportInboxItem | null;
  readonly isMaybeReportAgent?: (agentId: string) => boolean;
  readonly isReportSchedule?: (scheduleId: string) => Promise<boolean> | boolean;
  readonly onHistoryRecorded?: (record: HistoryLedgerRecord) => unknown;
  readonly onHistoryDismissedReopened?: (agentId: string, cardId?: string) => unknown;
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

function firstUserReply(
  handle: AgentHandle,
  card: Pick<PendingCard, "origin" | "createdAt"> & { cardId?: string },
) {
  return firstHumanReply(handle.timeline, {
    createdAt: card.createdAt,
    cursor: card.origin?.cursor,
    cardId: card.cardId,
  });
}

function buildCardHistoryRecords(
  agent: Agent,
  card: PendingCard,
  action: "answered" | "dismissed",
  handledAt: string,
  answer?: string,
  explicitAnswers?: Record<string, HistoryQuestionAnswer>,
  callbacks?: CardStateCallbacks,
): {
  metadataRecord: Record<string, MetadataJsonValue>;
  ledgerRecord: HistoryLedgerRecord;
} {
  const botId = extractBotId(agent);
  const project = classifyBusinessProject({
    cwd: agent.cwd,
    agentTitle: agent.title,
    botId,
    rules: callbacks?.getProjectRules?.(),
    promptTitlePathMarkers: callbacks?.getPromptTitlePathMarkers?.(),
  });
  const title = (agent.title?.trim() || agent.id.slice(0, 8)).slice(0, 120);
  const summary = summarizeQuestionTitle(card.questions[0]!.title);
  const scheduleId = extractScheduleId(agent.labels);
  const handledAtMs = Date.parse(handledAt) || Date.now();
  const contextText = (card.context ?? "").trim();
  const askedPromptText = formatQuestionSnapshotMarkdown({
    questions: card.questions,
    precedingContext: contextText,
  });
  const responseText = answer?.trim() ?? "";
  const responsePreview = responseText ? trimHistoryPreview(responseText) : "";
  const resolvedAnswers =
    explicitAnswers && Object.keys(explicitAnswers).length > 0
      ? explicitAnswers
      : responseText
        ? inferHistoryAnswersFromResponseText(card.questions, responseText)
        : undefined;
  const hasAnswers = Boolean(resolvedAnswers && Object.keys(resolvedAnswers).length > 0);

  const metadataRecord: Record<string, MetadataJsonValue> = {
    kind: "structured-question",
    action,
    handledAt,
    replyAtIso: card.createdAt,
    title,
    projectKey: project.key,
    projectLabel: project.label,
    isBot: Boolean(botId),
    scheduleId,
    summary,
    cardId: card.cardId,
    questions: card.questions as unknown as MetadataJsonValue,
    ...(hasAnswers ? { answers: resolvedAnswers as unknown as MetadataJsonValue } : {}),
    ...(contextText ? { contextText: contextText.slice(0, 2400) } : {}),
    ...(responsePreview ? { responsePreview } : {}),
    ...(responseText ? { responseText: responseText.slice(0, 4000) } : {}),
    askedPromptText,
  };

  const ledgerRecord: HistoryLedgerRecord = {
    id: `${agent.id}:${card.cardId}:${action}`,
    agentId: agent.id,
    workspaceId: agent.workspaceId ?? null,
    provider: agent.provider,
    kind: "structured-question",
    action,
    handledAtMs,
    replyAtIso: card.createdAt,
    title,
    projectKey: project.key,
    projectLabel: project.label,
    summary,
    responsePreview,
    responseText: responseText.slice(0, 16_000),
    contextText: contextText.slice(0, 8_000),
    askedPromptText,
    questions: card.questions,
    ...(hasAnswers ? { answers: resolvedAnswers } : {}),
    cardId: card.cardId,
    isBot: Boolean(botId),
    scheduleId,
  };

  return { metadataRecord, ledgerRecord };
}

async function settle(
  handle: AgentHandle,
  agent: Agent,
  card: PendingCard,
  status: SettledStatus,
  answer?: string,
  reason?: "replacement",
  callbacks?: CardStateCallbacks,
  explicitAnswers?: Record<string, HistoryQuestionAnswer>,
) {
  const answeredAt = new Date().toISOString();
  const settled = {
    ...card,
    status,
    answeredAt,
    ...(answer ? { answeredText: answer.slice(0, 2000) } : {}),
    ...(reason ? { reason } : {}),
  };
  let recordedLedger: HistoryLedgerRecord | null = null;
  if (answer && (status === "answered" || status === "superseded")) {
    const built = buildCardHistoryRecords(
      agent,
      card,
      "answered",
      answeredAt,
      answer,
      explicitAnswers,
      callbacks,
    );
    recordedLedger = built.ledgerRecord;
    await handle.setMetadata({
      [PENDING_CARD_METADATA_KEY]: settled,
      [DISMISSED_CARD_METADATA_KEY]: null,
      [HISTORY_METADATA_KEY]: built.metadataRecord,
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
    const built = buildCardHistoryRecords(
      agent,
      card,
      "dismissed",
      answeredAt,
      undefined,
      undefined,
      callbacks,
    );
    recordedLedger = built.ledgerRecord;
    await handle.setMetadata({
      [PENDING_CARD_METADATA_KEY]: settled,
      [QUESTION_DISMISSED_AT_METADATA_KEY]: new Date(dismissedAtMs).toISOString(),
      [DISMISSED_CARD_METADATA_KEY]: { ...reopenable, status: "pending" },
      [HISTORY_METADATA_KEY]: built.metadataRecord,
    });
  } else {
    await handle.setMetadata({
      [PENDING_CARD_METADATA_KEY]: settled,
      [DISMISSED_CARD_METADATA_KEY]: null,
    });
  }
  await finishSettlement(handle);
  if (recordedLedger) {
    await Promise.resolve(callbacks?.onHistoryRecorded?.(recordedLedger)).catch(() => {});
  }
  callbacks?.onCardSettled?.(agent.id, card.cardId, status);
}

async function sendRecordedAnswer(
  handle: AgentHandle,
  agent: Agent,
  card: PendingCard,
  answer: string,
  callbacks?: CardStateCallbacks,
  explicitAnswers?: Record<string, HistoryQuestionAnswer>,
) {
  await handle.send(answer, { messageId: sendId(card), activeTurnBehavior: "queue" });
  await settle(handle, agent, card, "answered", answer, undefined, callbacks, explicitAnswers);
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
  // A recovery plugin can report a CLI failure before this same turn's completed hook.
  if (params.storedTurnId && params.turnId === params.storedTurnId) return false;
  return !params.finished || (params.outcomeKind === "completed" && Boolean(params.turnId && params.storedTurnId));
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

function parseMetadataIsoMs(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value !== "string" || !value.trim()) return 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function readAgentReadAt(agent: Agent): { ms: number; iso: string } {
  const raw = agent.metadata?.[READ_AT_METADATA_KEY];
  const ms = parseMetadataIsoMs(raw);
  if (ms <= 0) return { ms: 0, iso: "" };
  return {
    ms,
    iso: typeof raw === "string" && raw.trim() ? raw : new Date(ms).toISOString(),
  };
}

function buildReportHistoryRecords(params: {
  agent: Agent;
  action: "read" | "annotated";
  replyAtIso: string;
  reportTitle?: string;
  reportSummary?: string;
  reportText?: string;
  responseText?: string;
  handledAtMs: number;
  callbacks?: CardStateCallbacks;
}): {
  metadataRecord: Record<string, MetadataJsonValue>;
  ledgerRecord: HistoryLedgerRecord;
} {
  const { agent, action, replyAtIso, handledAtMs, callbacks } = params;
  const handledAt = new Date(handledAtMs).toISOString();
  const botId = extractBotId(agent);
  const scheduleId = extractScheduleId(agent.labels);
  const project = classifyBusinessProject({
    cwd: agent.cwd,
    agentTitle: params.reportTitle ?? agent.title,
    botId,
    contentPreview: params.reportText,
    rules: callbacks?.getProjectRules?.(),
    promptTitlePathMarkers: callbacks?.getPromptTitlePathMarkers?.(),
  });
  const title = (params.reportTitle?.trim() || agent.title?.trim() || agent.id.slice(0, 8)).slice(
    0,
    120,
  );
  const rawReportText = (params.reportText ?? "").trim();
  const summary = (
    params.reportSummary?.trim() ||
    (rawReportText ? summarizeReport(parseReportBlocks(rawReportText), rawReportText) : "") ||
    "定时汇报"
  ).slice(0, 180);
  const responseText = (params.responseText ?? "").trim();
  const responsePreview = responseText ? trimHistoryPreview(responseText) : "";

  const metadataRecord: Record<string, MetadataJsonValue> = {
    kind: "report",
    action,
    handledAt,
    replyAtIso,
    title,
    projectKey: project.key,
    projectLabel: project.label,
    isBot: Boolean(botId),
    scheduleId,
    summary,
    ...(responsePreview ? { responsePreview } : {}),
    ...(responseText ? { responseText: responseText.slice(0, 4000) } : {}),
    ...(rawReportText ? { askedPromptText: rawReportText.slice(0, 8_000) } : {}),
  };

  const ledgerRecord: HistoryLedgerRecord = {
    id: `${agent.id}:${replyAtIso || String(handledAtMs)}:${action}`,
    agentId: agent.id,
    workspaceId: agent.workspaceId ?? null,
    provider: agent.provider,
    kind: "report",
    action,
    handledAtMs,
    replyAtIso,
    title,
    projectKey: project.key,
    projectLabel: project.label,
    summary,
    responsePreview,
    responseText: responseText.slice(0, 16_000),
    contextText: "",
    askedPromptText: rawReportText.slice(0, 24_000),
    isBot: Boolean(botId),
    scheduleId,
  };

  return { metadataRecord, ledgerRecord };
}

function historyRecordsReportReply(agent: Agent, replyAtIso: string): boolean {
  const raw = agent.metadata?.[HISTORY_METADATA_KEY];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const record = raw as Record<string, unknown>;
  if (record.kind !== "report" || record.action !== "annotated") return false;
  if (!replyAtIso) return true;
  if (typeof record.replyAtIso !== "string") return false;
  if (record.replyAtIso === replyAtIso) return true;
  const recordedMs = parseMetadataIsoMs(record.replyAtIso);
  const targetMs = parseMetadataIsoMs(replyAtIso);
  return recordedMs > 0 && targetMs > 0 && Math.abs(recordedMs - targetMs) <= 1000;
}

async function settleReportSerialized(
  handle: AgentHandle,
  agent: Agent,
  input: {
    readonly action: "read" | "replied";
    readonly replyAtIso: string;
    readonly cursor?: ReportTimelineCursor;
    readonly reportTitle?: string;
    readonly reportSummary?: string;
    readonly reportText?: string;
    readonly handledAtMs?: number;
  },
  callbacks?: CardStateCallbacks,
): Promise<{ status: "replied" | "read" | "already-settled" | "open"; readAtIso?: string }> {
  const existingRead = readAgentReadAt(agent);
  const targetReplyMs = parseMetadataIsoMs(input.replyAtIso);
  const alreadyRead =
    existingRead.ms > 0 && targetReplyMs > 0 && targetReplyMs <= existingRead.ms + 1000;

  if (input.action === "read") {
    if (agent.archivedAt || alreadyRead) {
      callbacks?.onReportSettled?.(agent.id);
      return {
        status: "already-settled",
        ...(existingRead.iso ? { readAtIso: existingRead.iso } : {}),
      };
    }
    const nextReadAtIso =
      targetReplyMs > existingRead.ms
        ? input.replyAtIso
        : existingRead.iso || input.replyAtIso;
    const { metadataRecord, ledgerRecord } = buildReportHistoryRecords({
      agent,
      action: "read",
      replyAtIso: input.replyAtIso,
      reportTitle: input.reportTitle,
      reportSummary: input.reportSummary,
      reportText: input.reportText,
      handledAtMs: input.handledAtMs || Date.now(),
      callbacks,
    });
    await handle.setMetadata({
      [READ_AT_METADATA_KEY]: nextReadAtIso,
      [HISTORY_METADATA_KEY]: metadataRecord,
    });
    await callbacks?.onHistoryRecorded?.(ledgerRecord);
    callbacks?.onReportSettled?.(agent.id);
    return { status: "read", readAtIso: nextReadAtIso };
  }

  // action === "replied"
  if (alreadyRead) {
    callbacks?.onReportSettled?.(agent.id);
    if (historyRecordsReportReply(agent, input.replyAtIso)) {
      return {
        status: "replied",
        ...(existingRead.iso ? { readAtIso: existingRead.iso } : {}),
      };
    }
    const reply = await firstHumanReply(handle.timeline, {
      createdAt: input.replyAtIso,
      cursor: input.cursor,
      anchorText: input.reportText,
    }).catch(() => undefined);
    return {
      status: reply ? "replied" : "already-settled",
      ...(existingRead.iso ? { readAtIso: existingRead.iso } : {}),
    };
  }

  const reply = await firstHumanReply(handle.timeline, {
    createdAt: input.replyAtIso,
    cursor: input.cursor,
    anchorText: input.reportText,
  });
  if (!reply) {
    if (agent.archivedAt) {
      callbacks?.onReportSettled?.(agent.id);
      return { status: "already-settled" };
    }
    return { status: "open" };
  }

  const nextReadAtIso =
    targetReplyMs > existingRead.ms
      ? input.replyAtIso
      : existingRead.iso || input.replyAtIso;
  const handledAtMs = parseMetadataIsoMs(reply.repliedAt) || Date.now();
  const { metadataRecord, ledgerRecord } = buildReportHistoryRecords({
    agent,
    action: "annotated",
    replyAtIso: input.replyAtIso,
    reportTitle: input.reportTitle,
    reportSummary: input.reportSummary,
    reportText: input.reportText,
    responseText: reply.text,
    handledAtMs,
    callbacks,
  });
  await handle.setMetadata({
    [READ_AT_METADATA_KEY]: nextReadAtIso,
    [HISTORY_METADATA_KEY]: metadataRecord,
  });
  await callbacks?.onHistoryRecorded?.(ledgerRecord);
  callbacks?.onReportSettled?.(agent.id);
  return { status: "replied", readAtIso: nextReadAtIso };
}

export function settleReportOnServer(
  input: RpcInput<typeof settleReportRpc>,
  paseo: Paseo,
  callbacks?: CardStateCallbacks,
): Promise<{ status: "replied" | "read" | "already-settled" | "open" | "not-found"; readAtIso?: string }> {
  return serialize(input.agentId, async () => {
    const handle = paseo.agents.ref(input.agentId);
    let snapshot: Awaited<ReturnType<AgentHandle["refresh"]>> | null;
    try {
      snapshot = await handle.refresh();
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error ?? "");
      if (/not found|unknown agent|no such agent|404/i.test(msg)) {
        return { status: "not-found" as const };
      }
      throw error;
    }
    if (!snapshot) return { status: "not-found" as const };
    return settleReportSerialized(handle, snapshot.agent, input, callbacks);
  });
}

async function reconcileReportOnTurn(
  handle: AgentHandle,
  agent: Agent,
  callbacks?: CardStateCallbacks,
): Promise<void> {
  if (agent.archivedAt || isHiddenHelperAgent(agent)) return;
  const tracked = callbacks?.getTrackedReport?.(agent.id) ?? null;
  if (tracked) {
    await settleReportSerialized(
      handle,
      agent,
      {
        action: "replied",
        replyAtIso: tracked.lastReplyAtIso,
        cursor: tracked.cursor,
        reportTitle: tracked.agentTitle,
        reportSummary: tracked.summary,
        reportText: tracked.replyText,
      },
      callbacks,
    );
    return;
  }

  const scheduleId = extractScheduleId(agent.labels);
  if (!scheduleId) return;
  if (callbacks?.isReportSchedule) {
    const eligible = await callbacks.isReportSchedule(scheduleId);
    if (!eligible) return;
  }
  const page = await handle.timeline
    .refetch({ direction: "tail", projection: "projected", limit: 30 })
    .catch(() => null);
  if (!page || page.error || page.gap || page.staleCursor || !Array.isArray(page.entries)) {
    return;
  }
  const existingRead = readAgentReadAt(agent);
  const prior = extractPriorUnreadReport(
    page.entries as unknown as Parameters<typeof extractPriorUnreadReport>[0],
    existingRead.ms,
  );
  if (!prior) return;
  if (parseReplyQuestions(prior.replyText) || parseReportBlocks(prior.replyText).length === 0) {
    return;
  }
  await settleReportSerialized(
    handle,
    agent,
    {
      action: "replied",
      replyAtIso: prior.repliedAtIso,
      ...(page.epoch && prior.seqStart !== undefined
        ? { cursor: { epoch: page.epoch, seq: prior.seqStart } }
        : {}),
      reportText: prior.replyText,
    },
    callbacks,
  );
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
  const maybeReport = Boolean(
    callbacks?.getTrackedReport?.(eventAgent.id) || callbacks?.isMaybeReportAgent?.(eventAgent.id),
  );
  if (
    !finished &&
    !eventAgent.metadata?.[PENDING_CARD_METADATA_KEY] &&
    !eventAgent.metadata?.[LAST_ERROR_METADATA_KEY] &&
    !maybeReport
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
        (finished && outcomeKind === "completed" && (!turnId || !lastError.turnId) &&
          (await hasLaterRecoveredReply(handle, lastError))) ||
        (await firstUserReply(handle, { createdAt: lastError.occurredAt })))
    ) {
      await handle.setMetadata({ [LAST_ERROR_METADATA_KEY]: null });
      callbacks?.onErrorCleared?.(agent.id);
    }
    if (card) {
      await settleIfReplied(handle, agent, card, callbacks);
      return;
    }
    await reconcileReportOnTurn(handle, agent, callbacks);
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
      await Promise.resolve(
        callbacks?.onHistoryDismissedReopened?.(agent.id, dismissed.cardId),
      ).catch(() => {});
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
    await sendRecordedAnswer(handle, agent, card, answer, callbacks, input.answers);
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
