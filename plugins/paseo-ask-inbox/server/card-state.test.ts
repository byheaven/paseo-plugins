import assert from "node:assert/strict";
import test from "node:test";
import {
  DISMISSED_CARD_METADATA_KEY,
  LAST_ERROR_METADATA_KEY,
  PENDING_CARD_METADATA_KEY,
  QUESTION_DISMISSED_AT_METADATA_KEY,
  isQuestionReplyDismissed,
} from "../shared/ask-card.ts";
import { unacknowledgedError } from "../shared/error-occurrence.ts";
import {
  HISTORY_METADATA_KEY,
  READ_AT_METADATA_KEY,
  SCHEDULE_ID_LABEL_KEY,
} from "../shared/types.ts";
import {
  actOnAskCard,
  reconcileTurn,
  registerAskCard,
  restorePendingCards,
  settleReportOnServer,
  shouldClearStoredErrorOnTurn,
} from "./card-state.ts";
import type { HistoryLedgerRecord } from "../shared/history.ts";

interface StubTimelineRow {
  seqStart: number;
  turnId: string | null;
  timestamp: string;
  item:
    | { type: "user_message"; text: string; messageId?: string; clientMessageId?: string }
    | { type: "assistant_message"; text: string };
}

interface StubAgent {
  id: string;
  status: string;
  archivedAt: string | null;
  attentionReason?: string | null;
  attentionTimestamp?: string | null;
  activeTurn?: { turnId: string } | null;
  metadata: Record<string, unknown>;
  labels?: Record<string, string>;
  entries: StubTimelineRow[];
}

function createHarness(records: StubAgent[]) {
  const agents = new Map(records.map((r) => [r.id, r]));
  const appendedCards: Array<{ agentId: string; id: string; status: string }> = [];
  const paseo = {
    agents: {
      async list() {
        return {
          entries: [...agents.values()].map((agent) => ({ agent })),
          pageInfo: { hasMore: false, nextCursor: null },
        };
      },
      ref(id: string) {
        const record = agents.get(id)!;
        return {
          async refresh() {
            return { agent: record };
          },
          async send(text: string, options?: { messageId?: string }) {
            record.entries.push({
              seqStart: record.entries.length + 1,
              turnId: `t-send-${record.entries.length + 1}`,
              timestamp: new Date().toISOString(),
              item: {
                type: "user_message",
                text,
                ...(options?.messageId ? { clientMessageId: options.messageId } : {}),
              },
            });
          },
          async setMetadata(patch: Record<string, unknown>) {
            for (const [key, value] of Object.entries(patch)) {
              if (value === null) delete record.metadata[key];
              else record.metadata[key] = value;
            }
          },
          timeline: {
            async append(item: { id: string; data?: { status?: string } }) {
              appendedCards.push({
                agentId: id,
                id: item.id,
                status: String(item.data?.status ?? ""),
              });
              return { seq: record.entries.length + appendedCards.length };
            },
            async refetch() {
              return {
                error: null,
                epoch: "1",
                staleCursor: false,
                gap: false,
                agent: record,
                window: { maxSeq: record.entries.length },
                entries: record.entries,
              };
            },
          },
        };
      },
    },
  };
  return { agents, appendedCards, paseo };
}

test("shouldClearStoredErrorOnTurn clears on new turn start and completed turn only", () => {
  assert.equal(
    shouldClearStoredErrorOnTurn({ storedTurnId: "t1", turnId: "t2", finished: false }),
    true,
  );
  assert.equal(
    shouldClearStoredErrorOnTurn({ storedTurnId: "t1", turnId: "t1", finished: false }),
    false,
  );
  assert.equal(
    shouldClearStoredErrorOnTurn({
      storedTurnId: "t1",
      turnId: "t2",
      finished: true,
      outcomeKind: "completed",
    }),
    true,
  );
  assert.equal(
    shouldClearStoredErrorOnTurn({
      storedTurnId: "t1",
      turnId: "t1",
      finished: true,
      outcomeKind: "failed",
    }),
    false,
  );
  assert.equal(
    shouldClearStoredErrorOnTurn({
      storedTurnId: "t1",
      turnId: "t2",
      finished: true,
      outcomeKind: "aborted",
    }),
    false,
  );
});

test("a completed hook cannot erase a router escalation for the same turn", async () => {
  const agent: StubAgent = {
    id: "agent",
    status: "idle",
    archivedAt: null,
    attentionReason: "finished",
    attentionTimestamp: "2026-12-08T09:00:00.000Z",
    metadata: {
      [LAST_ERROR_METADATA_KEY]: {
        turnId: "warning",
        message: "Permission denied",
        occurredAt: "2026-12-08T09:00:01.000Z",
        retrySummary: { disposition: "non_retryable", category: "non_retryable", attempts: 0, maxAttempts: 2 },
      },
    },
    entries: [],
  };
  const { paseo } = createHarness([agent]);
  await reconcileTurn(paseo as never, agent as never, "warning", true, "completed");
  assert.equal(unacknowledgedError(agent)?.retrySummary?.disposition, "non_retryable");
  await reconcileTurn(paseo as never, agent as never, null, true, "completed");
  assert.equal(unacknowledgedError(agent)?.retrySummary?.disposition, "non_retryable");
  await reconcileTurn(paseo as never, agent as never, "recovered", true, "completed");
  assert.equal(unacknowledgedError(agent), null);
});

test("reconcileTurn clears stored lastError when resumed by an agent-message turn", async () => {
  const errorAt = "2026-12-08T09:00:01.000Z";
  const agentResumed: StubAgent = {
    id: "agent-resumed",
    status: "running",
    archivedAt: null,
    metadata: {
      [LAST_ERROR_METADATA_KEY]: {
        turnId: "turn-failed",
        message: "Antigravity CLI exited (exit code 2)",
        occurredAt: errorAt,
      },
    },
    entries: [
      {
        seqStart: 1,
        turnId: "turn-resumed",
        timestamp: "2026-12-08T09:30:00.000Z",
        item: {
          type: "user_message",
          text: '请继续完成。\n\n<paseo-message kind="agent-message" from="helper"/>',
        },
      },
    ],
  };

  const agentFailed: StubAgent = {
    id: "agent-failed",
    status: "error",
    archivedAt: null,
    metadata: {
      [LAST_ERROR_METADATA_KEY]: {
        turnId: "turn-failed",
        message: "ENOSPC",
        occurredAt: errorAt,
      },
    },
    entries: [],
  };

  const { agents, paseo } = createHarness([agentResumed, agentFailed]);

  await reconcileTurn(paseo as never, agentResumed as never, "turn-resumed", false);
  assert.equal(agents.get("agent-resumed")?.metadata[LAST_ERROR_METADATA_KEY], undefined);

  await reconcileTurn(paseo as never, agentFailed as never, "turn-failed", true, "failed");
  assert.ok(agents.get("agent-failed")?.metadata[LAST_ERROR_METADATA_KEY]);

  await reconcileTurn(paseo as never, agentFailed as never, "turn-after-fix", true, "completed");
  assert.equal(agents.get("agent-failed")?.metadata[LAST_ERROR_METADATA_KEY], undefined);
});

test("restorePendingCards self-heals stale lastError after recovery while preserving unrecovered errors", async () => {
  const errorAt = "2026-12-08T09:00:01.000Z";
  const recoveredViewed: StubAgent = {
    id: "recovered-viewed",
    status: "idle",
    archivedAt: null,
    attentionReason: null,
    attentionTimestamp: null,
    metadata: {
      [LAST_ERROR_METADATA_KEY]: {
        turnId: "turn-failed",
        message: "Antigravity CLI exited (exit code 2)",
        occurredAt: errorAt,
      },
    },
    entries: [
      {
        seqStart: 2,
        turnId: "turn-recovered",
        timestamp: "2026-12-08T09:34:35.000Z",
        item: { type: "assistant_message", text: "已完成并重载验证。" },
      },
    ],
  };

  const stillUnrecovered: StubAgent = {
    id: "still-unrecovered",
    status: "idle",
    archivedAt: null,
    attentionReason: null,
    attentionTimestamp: null,
    metadata: {
      [LAST_ERROR_METADATA_KEY]: {
        turnId: "turn-quota",
        message: "Quota handoff timed out",
        occurredAt: errorAt,
      },
    },
    entries: [
      {
        seqStart: 1,
        turnId: "turn-quota",
        timestamp: "2026-12-08T08:59:59.000Z",
        item: { type: "assistant_message", text: "[System Error] Quota limit reached" },
      },
    ],
  };

  const { agents, paseo } = createHarness([recoveredViewed, stillUnrecovered]);
  const result = await restorePendingCards(paseo as never);
  assert.equal(result.failed, 0);
  assert.equal(agents.get("recovered-viewed")?.metadata[LAST_ERROR_METADATA_KEY], undefined);
  assert.ok(agents.get("still-unrecovered")?.metadata[LAST_ERROR_METADATA_KEY]);
});

test("dismissing a structured card records dismissed watermark, history, and supports safe reopen", async () => {
  const cardCreatedAt = "2026-12-08T10:00:00.000Z";
  const replyTimestamp = "2026-12-08T10:00:05.000Z";
  const agent: StubAgent = {
    id: "agent-dismiss-sync",
    status: "idle",
    archivedAt: null,
    metadata: {
      [PENDING_CARD_METADATA_KEY]: {
        cardId: "ask-sync-1",
        createdAt: cardCreatedAt,
        summary: "Choose route",
        questions: [
          {
            id: "q-1",
            number: 1,
            title: "Which route?",
            options: [
              { letter: "A", label: "Route A", recommended: true },
              { letter: "B", label: "Route B", recommended: false },
            ],
            multiSelect: false,
            allowCustom: true,
          },
        ],
        status: "pending",
        published: true,
        inlineId: "ask-sync-1",
        anchorSeq: 2,
      },
    },
    entries: [
      {
        seqStart: 1,
        turnId: "turn-1",
        timestamp: replyTimestamp,
        item: { type: "assistant_message", text: "方案如下。\n\n❓ 待你回复\n请选择路线。" },
      },
    ],
  };

  const { agents, appendedCards, paseo } = createHarness([agent]);
  const dismissed = await actOnAskCard(
    { action: "dismiss", agentId: agent.id, cardId: "ask-sync-1" },
    paseo as never,
  );
  assert.equal(dismissed.status, "dismissed");

  const metaAfterDismiss = agents.get(agent.id)!.metadata;
  assert.equal(metaAfterDismiss[PENDING_CARD_METADATA_KEY], undefined);
  const dismissedAt = metaAfterDismiss[QUESTION_DISMISSED_AT_METADATA_KEY];
  assert.equal(typeof dismissedAt, "string");
  assert.equal(isQuestionReplyDismissed(Date.parse(replyTimestamp), dismissedAt), true);
  assert.equal(isQuestionReplyDismissed(Date.parse(dismissedAt as string) + 2000, dismissedAt), false);
  assert.equal((metaAfterDismiss[HISTORY_METADATA_KEY] as { action?: string })?.action, "dismissed");
  assert.ok(metaAfterDismiss[DISMISSED_CARD_METADATA_KEY]);

  const reopened = await actOnAskCard(
    { action: "reopen", agentId: agent.id, cardId: "ask-sync-1" },
    paseo as never,
  );
  assert.equal(reopened.status, "reopened");
  const metaAfterReopen = agents.get(agent.id)!.metadata;
  assert.ok(metaAfterReopen[PENDING_CARD_METADATA_KEY]);
  assert.equal(metaAfterReopen[QUESTION_DISMISSED_AT_METADATA_KEY], undefined);
  assert.equal(metaAfterReopen[DISMISSED_CARD_METADATA_KEY], undefined);
  assert.equal(metaAfterReopen[HISTORY_METADATA_KEY], undefined);
  assert.equal(appendedCards.length, 0);

  await actOnAskCard(
    { action: "dismiss", agentId: agent.id, cardId: "ask-sync-1" },
    paseo as never,
  );
  agent.entries.push({
    seqStart: 3,
    turnId: "turn-2",
    timestamp: "2026-12-08T10:05:00.000Z",
    item: { type: "user_message", text: "暂时不做了" },
  });
  const staleReopen = await actOnAskCard(
    { action: "reopen", agentId: agent.id, cardId: "ask-sync-1" },
    paseo as never,
  );
  assert.equal(staleReopen.status, "stale");
  assert.equal(agents.get(agent.id)!.metadata[DISMISSED_CARD_METADATA_KEY], undefined);
});

test("dismissing and restoring a card on a closed agent clears metadata without failing when timeline.append throws Unknown agent", async () => {
  const closedAgent: StubAgent = {
    id: "agent-closed-f44",
    status: "closed",
    archivedAt: null,
    metadata: {
      [PENDING_CARD_METADATA_KEY]: {
        cardId: "ask-closed-1",
        createdAt: "2026-12-08T15:00:00.000Z",
        summary: "Closed card",
        questions: [
          {
            id: "q-1",
            number: 1,
            title: "Proceed?",
            options: [{ letter: "A", label: "Yes", recommended: true }],
            multiSelect: false,
            allowCustom: true,
          },
        ],
        status: "pending",
        published: true,
      },
    },
    entries: [
      {
        seqStart: 1,
        turnId: "turn-1",
        timestamp: "2026-12-08T15:00:02.000Z",
        item: { type: "assistant_message", text: "请确认。\n\n❓ 待你回复\n是否继续。" },
      },
    ],
  };

  const settledStuckAgent: StubAgent = {
    id: "agent-stuck-f44",
    status: "closed",
    archivedAt: null,
    metadata: {
      [PENDING_CARD_METADATA_KEY]: {
        cardId: "ask-stuck-1",
        createdAt: "2026-12-08T15:00:00.000Z",
        summary: "Already dismissed on closed agent",
        questions: [
          {
            id: "q-1",
            number: 1,
            title: "Proceed?",
            options: [{ letter: "A", label: "Yes", recommended: true }],
            multiSelect: false,
            allowCustom: true,
          },
        ],
        status: "dismissed",
        published: true,
      },
    },
    entries: [],
  };

  const { agents, paseo } = createHarness([closedAgent, settledStuckAgent]);
  const origRef = paseo.agents.ref.bind(paseo.agents);
  paseo.agents.ref = (id: string) => {
    const handle = origRef(id);
    return {
      ...handle,
      timeline: {
        ...handle.timeline,
        async append() {
          throw new Error(
            `Request failed: Unknown agent '${id}' requestType=agent.timeline.append.request code=handler_error`,
          );
        },
      },
    };
  };

  const dismissed = await actOnAskCard(
    { action: "dismiss", agentId: closedAgent.id, cardId: "ask-closed-1" },
    paseo as never,
  );
  assert.equal(dismissed.status, "dismissed");
  assert.equal(agents.get(closedAgent.id)?.metadata[PENDING_CARD_METADATA_KEY], undefined);

  const restored = await restorePendingCards(paseo as never);
  assert.equal(restored.failed, 0);
  assert.equal(agents.get(settledStuckAgent.id)?.metadata[PENDING_CARD_METADATA_KEY], undefined);
});

test("reconcileTurn notifies onCardSettled on direct chat reply and onErrorCleared when error recovers", async () => {
  const agent: StubAgent = {
    id: "agent-callback-test",
    status: "idle",
    archivedAt: null,
    metadata: {
      [PENDING_CARD_METADATA_KEY]: {
        cardId: "ask-cb-1",
        createdAt: "2026-12-08T16:00:00.000Z",
        summary: "Confirm plan",
        questions: [
          {
            id: "q-1",
            number: 1,
            title: "Route?",
            options: [{ letter: "A", label: "Go", recommended: true }],
            multiSelect: false,
            allowCustom: true,
          },
        ],
        status: "pending",
        published: true,
        origin: { turnId: "t-1", cursor: { epoch: "1", seq: 1 } },
      },
      [LAST_ERROR_METADATA_KEY]: {
        turnId: "t-err",
        message: "old error",
        occurredAt: "2026-12-08T15:50:00.000Z",
      },
    },
    entries: [
      {
        seqStart: 1,
        turnId: "t-1",
        timestamp: "2026-12-08T16:00:00.000Z",
        item: { type: "assistant_message", text: "请选择路线" },
      },
      {
        seqStart: 2,
        turnId: "t-2",
        timestamp: "2026-12-08T16:01:00.000Z",
        item: { type: "user_message", text: "直接用 A，不用等了" },
      },
    ],
  };

  const { paseo } = createHarness([agent]);
  const settled: Array<{ agentId: string; cardId: string; status: string }> = [];
  const clearedErrors: string[] = [];

  await reconcileTurn(
    paseo as never,
    { id: agent.id, metadata: agent.metadata } as never,
    "t-2",
    false,
    undefined,
    {
      onCardSettled: (agentId, cardId, status) => settled.push({ agentId, cardId, status }),
      onErrorCleared: (agentId) => clearedErrors.push(agentId),
    },
  );

  assert.deepEqual(settled, [{ agentId: agent.id, cardId: "ask-cb-1", status: "superseded" }]);
  assert.deepEqual(clearedErrors, [agent.id]);
});

test("plugin and manual /compact turns do not settle pending ask cards, block reopen, or clear stored lastError", async () => {
  const agent: StubAgent = {
    id: "agent-compact-card",
    status: "idle",
    archivedAt: null,
    metadata: {
      [PENDING_CARD_METADATA_KEY]: {
        cardId: "ask-compact-1",
        createdAt: "2026-12-08T16:00:00.000Z",
        summary: "Keep pending across /compact",
        questions: [
          {
            id: "q-1",
            number: 1,
            title: "Ship option A?",
            options: [
              { letter: "A", label: "Yes", recommended: true },
              { letter: "B", label: "No", recommended: false },
            ],
            multiSelect: false,
            allowCustom: true,
          },
        ],
        status: "pending",
        published: true,
        inlineId: "ask-compact-1",
        anchorSeq: 1,
        origin: { turnId: "t-1", cursor: { epoch: "1", seq: 1 } },
      },
      [LAST_ERROR_METADATA_KEY]: {
        turnId: "t-old-err",
        message: "prior error",
        occurredAt: "2026-12-08T16:05:00.000Z",
      },
    },
    entries: [
      {
        seqStart: 1,
        turnId: "t-1",
        timestamp: "2026-12-08T16:00:00.000Z",
        item: { type: "assistant_message", text: "请选择方案。\n\n❓ 待你回复\n选 A 还是 B。" },
      },
      {
        seqStart: 2,
        turnId: "acp:paseo-idle-compact:t-1",
        timestamp: "2026-12-08T16:30:00.000Z",
        item: {
          type: "user_message",
          text: "/compact",
          clientMessageId: "paseo-idle-compact:t-1",
        },
      },
      {
        seqStart: 3,
        turnId: "t-manual-compact",
        timestamp: "2026-12-08T16:35:00.000Z",
        item: { type: "user_message", text: "/compact focus on decisions" },
      },
      {
        seqStart: 4,
        turnId: "t-manual-compact",
        timestamp: "2026-12-08T16:35:02.000Z",
        item: { type: "assistant_message", text: "Compacted conversation." },
      },
    ],
  };

  const { agents, paseo } = createHarness([agent]);
  const settled: string[] = [];
  const clearedErrors: string[] = [];
  const callbacks = {
    onCardSettled: (_agentId: string, cardId: string) => settled.push(cardId),
    onErrorCleared: (agentId: string) => clearedErrors.push(agentId),
  };

  await reconcileTurn(
    paseo as never,
    { id: agent.id, metadata: agent.metadata } as never,
    "acp:paseo-idle-compact:t-1",
    true,
    "completed",
    callbacks,
  );
  await reconcileTurn(
    paseo as never,
    { id: agent.id, metadata: agent.metadata } as never,
    "t-manual-compact",
    true,
    "completed",
    callbacks,
  );
  await restorePendingCards(paseo as never, callbacks);

  assert.deepEqual(settled, []);
  assert.deepEqual(clearedErrors, []);
  assert.ok(agents.get(agent.id)?.metadata[PENDING_CARD_METADATA_KEY]);
  assert.ok(agents.get(agent.id)?.metadata[LAST_ERROR_METADATA_KEY]);

  const dismissed = await actOnAskCard(
    { action: "dismiss", agentId: agent.id, cardId: "ask-compact-1" },
    paseo as never,
  );
  assert.equal(dismissed.status, "dismissed");
  agent.entries.push({
    seqStart: 5,
    turnId: "t-manual-compact-2",
    timestamp: "2026-12-08T16:40:00.000Z",
    item: { type: "user_message", text: "  /COMPACT" },
  });
  const reopened = await actOnAskCard(
    { action: "reopen", agentId: agent.id, cardId: "ask-compact-1" },
    paseo as never,
  );
  assert.equal(reopened.status, "reopened");

  agent.entries.push({
    seqStart: 6,
    turnId: "t-real-reply",
    timestamp: "2026-12-08T16:45:00.000Z",
    item: { type: "user_message", text: "选 A" },
  });
  await reconcileTurn(
    paseo as never,
    { id: agent.id, metadata: agent.metadata } as never,
    "t-real-reply",
    false,
    undefined,
    callbacks,
  );
  assert.deepEqual(settled, ["ask-compact-1"]);
  assert.equal(agents.get(agent.id)?.metadata[PENDING_CARD_METADATA_KEY], undefined);
});

test("multi-round structured cards on the same agent emit distinct history ledger records with full questions and structured answers", async () => {
  const agent: StubAgent = {
    id: "agent-multi-round",
    status: "idle",
    archivedAt: null,
    metadata: {},
    entries: [
      {
        seqStart: 1,
        turnId: "t-1",
        timestamp: "2026-12-14T10:00:00.000Z",
        item: { type: "assistant_message", text: "第一轮分析" },
      },
    ],
  };

  const { paseo } = createHarness([agent]);
  const recorded: HistoryLedgerRecord[] = [];
  const reopenedCalls: Array<{ agentId: string; cardId?: string }> = [];
  const callbacks = {
    onHistoryRecorded: (rec: HistoryLedgerRecord) => recorded.push(rec),
    onHistoryDismissedReopened: (agentId: string, cardId?: string) =>
      reopenedCalls.push({ agentId, cardId }),
  };

  await registerAskCard(
    paseo as never,
    agent.id,
    {
      cardId: "card-round-1",
      createdAt: "2026-12-14T10:00:01.000Z",
      context: "第一轮背景",
      questions: [
        {
          id: "q-1",
          number: 1,
          title: "第一轮路线？",
          multiSelect: false,
          allowCustom: true,
          options: [
            { letter: "A", label: "彻底升级", description: "包含历史账本", recommended: true },
            { letter: "B", label: "局部补丁", description: "仅改样式", recommended: false },
          ],
        },
      ],
      status: "pending",
    },
    callbacks,
  );

  const ans1 = await actOnAskCard(
    {
      action: "answer",
      agentId: agent.id,
      cardId: "card-round-1",
      answerText: "A. 彻底升级",
      answers: { "q-1": { letters: ["A"], customText: "" } },
    },
    paseo as never,
    callbacks,
  );
  assert.equal(ans1.status, "answered");

  await registerAskCard(
    paseo as never,
    agent.id,
    {
      cardId: "card-round-2",
      createdAt: "2026-12-14T10:05:00.000Z",
      context: "第二轮背景",
      questions: [
        {
          id: "q-2",
          number: 1,
          title: "第二轮分组方式？",
          multiSelect: false,
          allowCustom: true,
          options: [
            { letter: "A", label: "按时间", recommended: true },
            { letter: "B", label: "按项目", recommended: false },
          ],
        },
      ],
      status: "pending",
    },
    callbacks,
  );

  const ans2 = await actOnAskCard(
    {
      action: "answer",
      agentId: agent.id,
      cardId: "card-round-2",
      answerText: "B. 按项目",
    },
    paseo as never,
    callbacks,
  );
  assert.equal(ans2.status, "answered");

  assert.equal(recorded.length, 2);
  assert.equal(recorded[0]!.id, "agent-multi-round:card-round-1:answered");
  assert.equal(recorded[0]!.questions?.[0]!.options.length, 2);
  assert.deepEqual(recorded[0]!.answers?.["q-1"], { letters: ["A"], customText: "" });
  assert.equal(recorded[1]!.id, "agent-multi-round:card-round-2:answered");
  assert.equal(recorded[1]!.questions?.[0]!.options.length, 2);
  assert.deepEqual(recorded[1]!.answers?.["q-2"], { letters: ["B"], customText: "" });

  await registerAskCard(
    paseo as never,
    agent.id,
    {
      cardId: "card-round-3",
      createdAt: "2026-12-14T10:10:00.000Z",
      questions: [
        {
          id: "q-3",
          number: 1,
          title: "第三轮忽略再恢复？",
          multiSelect: false,
          allowCustom: true,
          options: [{ letter: "A", label: "是", recommended: true }],
        },
      ],
      status: "pending",
    },
    callbacks,
  );

  await actOnAskCard(
    { action: "dismiss", agentId: agent.id, cardId: "card-round-3" },
    paseo as never,
    callbacks,
  );
  await actOnAskCard(
    { action: "reopen", agentId: agent.id, cardId: "card-round-3" },
    paseo as never,
    callbacks,
  );
  assert.deepEqual(reopenedCalls, [{ agentId: agent.id, cardId: "card-round-3" }]);
});

test("reconcileTurn settles unread scheduled reports on human reply without UI mounted, and preserves monotonic readAt", async () => {
  const reportAt = "2026-12-18T09:00:00.000Z";
  const replyAt = "2026-12-18T09:05:00.000Z";
  const recorded: HistoryLedgerRecord[] = [];
  const settledAgents: string[] = [];

  const reportAgent: StubAgent = {
    id: "agent-sched-report",
    status: "idle",
    archivedAt: null,
    metadata: {},
    labels: { [SCHEDULE_ID_LABEL_KEY]: "sched-daily" },
    entries: [
      {
        seqStart: 1,
        turnId: "t-1",
        timestamp: reportAt,
        item: { type: "assistant_message", text: "# 今日汇报\n\n一切正常。" },
      },
      {
        seqStart: 2,
        turnId: "t-2",
        timestamp: replyAt,
        item: { type: "user_message", text: "补充一个指标", clientMessageId: "human-1" },
      },
    ],
  };

  const questionAgent: StubAgent = {
    id: "agent-sched-question",
    status: "idle",
    archivedAt: null,
    metadata: {},
    labels: { [SCHEDULE_ID_LABEL_KEY]: "sched-daily" },
    entries: [
      {
        seqStart: 1,
        turnId: "t-1",
        timestamp: reportAt,
        item: {
          type: "assistant_message",
          text: "请确认选项：\n\n❓ 待你回复\n1. 选择哪套方案？\nA. 方案一（推荐）\nB. 方案二",
        },
      },
      {
        seqStart: 2,
        turnId: "t-2",
        timestamp: replyAt,
        item: { type: "user_message", text: "A" },
      },
    ],
  };

  const { agents, paseo } = createHarness([reportAgent, questionAgent]);
  const callbacks = {
    onHistoryRecorded: (record: HistoryLedgerRecord) => recorded.push(record),
    onReportSettled: (agentId: string) => settledAgents.push(agentId),
    isMaybeReportAgent: () => true,
    isReportSchedule: () => true,
  };

  await reconcileTurn(paseo as never, reportAgent as never, "t-2", false, undefined, callbacks);
  assert.equal(agents.get("agent-sched-report")?.metadata[READ_AT_METADATA_KEY], reportAt);
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0]?.kind, "report");
  assert.equal(recorded[0]?.action, "annotated");
  assert.equal(recorded[0]?.responseText, "补充一个指标");
  assert.deepEqual(settledAgents, ["agent-sched-report"]);

  // A subsequent settleReportOnServer call for the same report recognizes it was replied and never duplicates history.
  const second = await settleReportOnServer(
    { agentId: "agent-sched-report", action: "replied", replyAtIso: reportAt },
    paseo as never,
    callbacks,
  );
  assert.equal(second.status, "replied");
  assert.equal(recorded.length, 1);

  // Older report read never overwrites a newer readAt.
  const newerRead = "2026-12-18T11:00:00.000Z";
  reportAgent.metadata[READ_AT_METADATA_KEY] = newerRead;
  const staleRead = await settleReportOnServer(
    { agentId: "agent-sched-report", action: "read", replyAtIso: reportAt },
    paseo as never,
    callbacks,
  );
  assert.equal(staleRead.status, "already-settled");
  assert.equal(agents.get("agent-sched-report")?.metadata[READ_AT_METADATA_KEY], newerRead);

  // Scheduled text-question must not be mis-settled as a report by the fallback scanner.
  await reconcileTurn(paseo as never, questionAgent as never, "t-2", true, "completed", callbacks);
  assert.equal(agents.get("agent-sched-question")?.metadata[READ_AT_METADATA_KEY], undefined);
});
