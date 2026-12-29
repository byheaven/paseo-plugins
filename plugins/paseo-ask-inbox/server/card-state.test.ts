import assert from "node:assert/strict";
import test from "node:test";
import { DaemonRpcError } from "@getpaseo/client";
import { DaemonConnectionError } from "@getpaseo/client/internal/daemon-client-core";
import {
  DISMISSED_CARD_METADATA_KEY,
  DISMISSED_CARDS_METADATA_KEY,
  LAST_ERROR_METADATA_KEY,
  MAX_PENDING_CARDS,
  PENDING_CARD_METADATA_KEY,
  PENDING_CARDS_METADATA_KEY,
  QUESTION_DISMISSED_AT_METADATA_KEY,
  STRUCTURED_CARD_TURNS_METADATA_KEY,
  isReplyOwnedByStructuredCard,
} from "../shared/ask-card.ts";
import { unacknowledgedError } from "../shared/error-occurrence.ts";
import {
  HISTORY_METADATA_KEY,
  READ_AT_METADATA_KEY,
  SCHEDULE_ID_LABEL_KEY,
} from "../shared/types.ts";
import {
  actOnAskCard,
  clearPendingCardsForWorkspaceOnArchive,
  clearPendingCardsOnArchive,
  isSystemPermissionCancellation,
  reconcileTurn,
  recordResolvedPermissionHistory,
  registerAskCard,
  resolveLegacyCard,
  restorePendingCards,
  settleReportOnServer,
  shouldClearStoredErrorOnTurn,
} from "./card-state.ts";
import type { HistoryLedgerRecord } from "../shared/history.ts";
import type {
  ErrorInboxItem,
  NativeQuestionInboxItem,
  PermissionInboxItem,
  TextQuestionInboxItem,
} from "../shared/types.ts";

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
  workspaceId?: string | null;
  parentAgentId?: string | null;
  title?: string;
  cwd?: string;
  provider?: string;
  status: string;
  archivedAt: string | null;
  attentionReason?: string | null;
  attentionTimestamp?: string | null;
  activeTurn?: { turnId: string } | null;
  metadata: Record<string, unknown>;
  labels?: Record<string, string>;
  entries: StubTimelineRow[];
  queueItems?: Array<{ id: string; text: string; state: "queued" | "dispatching" }>;
}

function createHarness(records: StubAgent[]) {
  const agents = new Map(records.map((r) => [r.id, r]));
  const sentMessages: Array<{ agentId: string; text: string; messageId?: string }> = [];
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
          id,
          async refresh() {
            return { agent: record };
          },
          async send(text: string, options?: { messageId?: string }) {
            sentMessages.push({ agentId: id, text, messageId: options?.messageId });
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
          queue: {
            async list() {
              return { held: false, items: record.queueItems ?? [] };
            },
          },
          timeline: {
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
  return { agents, sentMessages, paseo };
}

function deliveryHarness(agentId: string) {
  const card = {
    cardId: "card", createdAt: new Date().toISOString(), status: "pending",
    questions: [{ id: "q", number: 1, title: "Continue?", multiSelect: false, allowCustom: true, options: [] }],
  };
  const agent: StubAgent = {
    id: agentId, status: "idle", archivedAt: null,
    metadata: { [PENDING_CARDS_METADATA_KEY]: [card] }, entries: [],
  };
  const harness = createHarness([agent]);
  const handle = harness.paseo.agents.ref(agent.id);
  harness.paseo.agents.ref = () => handle;
  const input = { action: "answer" as const, agentId, cardId: card.cardId, answerText: "Continue" };
  return { ...harness, input, handle, agent };
}

test("an ambiguous send survives restart, concurrent actions and unreadable receipts without replay", async () => {
  const h = deliveryHarness("lost-receipt");
  let deliveries = 0;
  h.handle.send = async () => {
    deliveries++;
    throw new Error("disconnected after dispatch");
  };
  const result = await Promise.allSettled([
    actOnAskCard(h.input, h.paseo as never),
    actOnAskCard(h.input, h.paseo as never),
  ]);
  assert.equal(deliveries, 1);
  for (const outcome of result) {
    assert.equal(outcome.status, "rejected");
    assert.match(outcome.reason.message, /ASK_INBOX_RECEIPT_UNKNOWN/);
  }
  const restored = deliveryHarness(h.agent.id);
  restored.agent.metadata = structuredClone(h.agent.metadata);
  const paseo = restored.paseo as never;
  const { list } = restored.handle.queue;
  restored.handle.queue.list = async () => { throw new Error("offline"); };
  await restorePendingCards(paseo);
  assert.equal(restored.sentMessages.length, 0);
  restored.handle.queue.list = list;
  await restorePendingCards(paseo);
  await assert.rejects(actOnAskCard(h.input, paseo), /ASK_INBOX_RECEIPT_UNKNOWN/);
  await assert.rejects(actOnAskCard({ ...h.input, action: "dismiss" }, paseo));
  assert.equal((await resolveLegacyCard({ ...h.input, status: "dismissed" }, paseo)).ok, false);
  assert.equal(restored.sentMessages.length, 0);
  const history: HistoryLedgerRecord[] = [];
  restored.agent.queueItems = [{ id: "ask-inbox:answer:card", text: "Continue", state: "queued" }];
  restored.handle.timeline.refetch = async () => { throw new Error("timeline unavailable"); };
  await restorePendingCards(paseo, { onHistoryRecorded: record => history.push(record) });
  assert.deepEqual(history.map(r => r.responseText), ["Continue"]);
  assert.equal(restored.agent.metadata[PENDING_CARDS_METADATA_KEY], undefined);
  assert.equal(restored.sentMessages.length, 0);
});

test("verified local refusals preserve the reason, clear only this submission and allow one explicit retry", async () => {
  for (const refusal of [
    new Error("ACP session does not expose model configuration"),
    new Error("antigravity session is closed"),
    new Error("ACP session failed to resume"),
    new Error("Codex client failed to initialize"),
    new Error("Plugin example agent.open.before failed: session unavailable"),
    new Error("A newly installed provider requires a workspace selection"),
    new Error("Network access is forbidden for this profile"),
    new Error("Plugin example agent.open.before failed: unsupported workspace"),
    new Error("Plugin example agent.turn.before failed: unsupported mode"),
    new Error("Agent native-refusal already has 100 queued messages"),
    new DaemonRpcError({
      requestId: "send-2", requestType: "send_agent_message_request", code: "handler_error",
      error: "Unrecognized session profile",
    }),
    new Error("Agent native-refusal references unavailable provider 'codex'"),
    new Error("Provider 'codex' is not available. Reason: timeout. Available providers: none. Use one of those providers, or install/configure 'codex'."),
    new Error("Agent message delivery is closed"),
    new Error("sendAgentMessage rejected"),
    new DaemonRpcError({
      requestId: "send-1", requestType: "send_agent_message_request", code: "access_denied",
      error: "Session is not authorized for send_agent_message_request",
    }),
  ]) {
    const h = deliveryHarness("native-refusal");
    h.agent.provider = "codex";
    const send = h.handle.send;
    h.agent.queueItems = [{ id: "unrelated", text: "Continue", state: "queued" }];
    const before = structuredClone(h.agent.metadata[PENDING_CARDS_METADATA_KEY] as object[]);
    h.handle.send = async () => { throw refusal; };
    await assert.rejects(actOnAskCard({
      ...h.input, answers: { q: { letters: [], customText: "Continue" } },
      questionFeedback: { q: "skip_next_time" }, feedbackOpId: "feedback",
    }, h.paseo as never), { message: `ASK_INBOX_SEND_REJECTED ${refusal.message}` });
    assert.deepEqual(h.agent.metadata[PENDING_CARDS_METADATA_KEY], before);
    assert.deepEqual(h.agent.metadata[PENDING_CARD_METADATA_KEY], before[0]);
    assert.equal(h.agent.metadata[HISTORY_METADATA_KEY], undefined);
    h.handle.send = send;
    await restorePendingCards(h.paseo as never);
    assert.equal(h.sentMessages.length, 0);
    assert.equal((await actOnAskCard(h.input, h.paseo as never)).status, "answered");
    assert.deepEqual(h.sentMessages.map(m => m.text), ["Continue"]);
  }
});

test("lost transport, unknown outcomes and uncorrelated failures stay locked even when both reads are empty", async () => {
  for (const error of [
    new DaemonConnectionError("No response", "DAEMON_REQUEST_TIMEOUT"),
    new DaemonConnectionError("Pipe ended", "DAEMON_CONNECTION_LOST", { outcome: "unknown" }),
    Object.assign(new Error("write failed"), { code: "ECONNRESET" }),
    new Error("socket closed"),
    new Error("RPC failed", { cause: new DaemonConnectionError("Lost") }),
    new Error("connection lost after dispatch"),
    new Error("Transport not connected"),
    new Error("Daemon client is closed"),
    new Error("Plugin daemon transport is closed"),
    new Error("Plugin session socket is closed"),
    new Error("Network connection was lost"),
    new Error("network error"),
    new Error("broken pipe"),
    new Error("send timed out"),
    new Error("agent_request_outcome_unknown"),
    new Error("agent_request_key_conflict"),
    new Error("Provider 'codex' is not available. Reason: timeout."),
    new Error("Agent other already has 100 queued messages"),
    new DaemonRpcError({
      requestId: "send-1", requestType: "send_agent_message_request",
      code: "handler_error", error: "Request failed: timeout",
    }),
    new DaemonRpcError({
      requestId: "other", requestType: "fetch_agents_request",
      code: "access_denied", error: "Session is not authorized for fetch_agents_request",
    }),
  ]) {
    const h = deliveryHarness("uncertain");
    h.agent.provider = "codex";
    const send = h.handle.send;
    h.handle.send = async () => { throw error; };
    await assert.rejects(actOnAskCard(h.input, h.paseo as never), /ASK_INBOX_RECEIPT_UNKNOWN/);
    h.handle.send = send;
    await restorePendingCards(h.paseo as never);
    await assert.rejects(actOnAskCard(h.input, h.paseo as never), /ASK_INBOX_RECEIPT_UNKNOWN/);
    assert.equal(h.sentMessages.length, 0);
  }
});

test("a stale origin requires a fresh timeline scan before a refusal can release the answer", async () => {
  for (const tail of ["clear", "delivered", "incomplete"]) {
    const h = deliveryHarness("rotated");
    const [card] = h.agent.metadata[PENDING_CARDS_METADATA_KEY] as Record<string, unknown>[];
    h.agent.metadata[PENDING_CARDS_METADATA_KEY] = [{
      ...card, origin: { turnId: "old", cursor: { epoch: "old", seq: 10 } },
    }];
    const { refetch } = h.handle.timeline;
    const { send } = h.handle;
    let refused = false;
    let checkedTail = false;
    h.handle.timeline.refetch = async (options?: { direction: string }) => {
      const page = await refetch();
      if (options?.direction === "after") return { ...page, staleCursor: true, entries: [] };
      if (refused && options?.direction === "tail") checkedTail = true;
      return { ...page, gap: refused && tail === "incomplete" };
    };
    h.handle.send = async (text, options) => {
      refused = true;
      if (tail === "delivered") await send(text, options);
      throw new Error("Unsupported profile");
    };
    const result = actOnAskCard(h.input, h.paseo as never);
    await assert.rejects(result, tail === "clear"
      ? /ASK_INBOX_SEND_REJECTED Unsupported profile/
      : /ASK_INBOX_RECEIPT_UNKNOWN/);
    assert.ok(checkedTail);
    h.handle.send = send;
    if (tail === "clear") {
      assert.equal((await actOnAskCard(h.input, h.paseo as never)).status, "answered");
    } else if (tail === "delivered") {
      assert.equal((await actOnAskCard(h.input, h.paseo as never)).status, "stale");
    } else {
      await assert.rejects(actOnAskCard(h.input, h.paseo as never), /ASK_INBOX_RECEIPT_UNKNOWN/);
    }
    assert.equal(h.sentMessages.length, tail === "incomplete" ? 0 : 1);
  }
});

test("a failed receipt read cannot turn a recorded queue entry into a second delivery", async () => {
  const h = deliveryHarness("queue-offline");
  const { list } = h.handle.queue;
  h.agent.queueItems = [{ id: "ask-inbox:answer:card", text: "Continue", state: "dispatching" }];
  h.handle.queue.list = async () => { throw new Error("offline"); };
  await assert.rejects(actOnAskCard(h.input, h.paseo as never));
  h.handle.queue.list = list;
  assert.equal((await actOnAskCard(h.input, h.paseo as never)).status, "stale");
  assert.equal(h.sentMessages.length, 0);
});

test("a handle resolving to a different agent cannot receive an answer", async () => {
  const h = deliveryHarness("requested");
  h.handle.refresh = async () => ({ agent: { ...h.agent, id: "other" } });
  await assert.rejects(actOnAskCard(h.input, h.paseo as never));
  assert.deepEqual(h.sentMessages, []);
});

test("a send error after admission stays uncertain until reconciliation, without replay", async () => {
  for (const destination of ["queued", "dispatching", "timeline"] as const) {
    const h = deliveryHarness(destination);
    const history: HistoryLedgerRecord[] = [];
    const callbacks = { onHistoryRecorded: (record: HistoryLedgerRecord) => history.push(record) };
    const send = h.handle.send;
    let attempts = 0;
    h.handle.send = async (text, options) => {
      attempts++;
      if (destination === "timeline") await send(text, options);
      else h.agent.queueItems = [{ id: options!.messageId!, text, state: destination }];
      throw new Error(destination === "dispatching" ? "lost reply" : "Plugin example agent.open.before failed: blocked");
    };
    const first = actOnAskCard(h.input, h.paseo as never, callbacks);
    const concurrent = actOnAskCard({ ...h.input, answerText: "Stop" }, h.paseo as never, callbacks);
    await assert.rejects(first, /ASK_INBOX_RECEIPT_UNKNOWN/);
    assert.equal((await concurrent).status, "stale");
    await restorePendingCards(h.paseo as never, callbacks);
    assert.equal(attempts, 1);
    assert.deepEqual(history.map(record => record.responseText), ["Continue"]);
  }
});

test("a refusal needs a readable queue and complete matching timeline before rollback", async () => {
  for (const fault of ["missing", "queue", "timeline", "gap", "stale", "wrong-agent", "truncated", "rollback"]) {
    const h = deliveryHarness(fault);
    const { queue, send, setMetadata } = h.handle;
    const { refetch } = h.handle.timeline;
    const paseo = h.paseo as never;
    h.handle.send = async () => {
      const unavailable = async () => { throw new Error("unavailable"); };
      if (fault === "missing") Reflect.deleteProperty(h.handle, "queue");
      if (fault === "queue") h.handle.queue = { list: unavailable };
      if (fault === "timeline") h.handle.timeline.refetch = unavailable;
      if (fault === "gap") h.handle.timeline.refetch = async () => ({ ...await refetch(), gap: true });
      if (fault === "stale") h.handle.timeline.refetch = async () => ({ ...await refetch(), staleCursor: true });
      if (fault === "wrong-agent") h.handle.timeline.refetch = async () => ({
        ...await refetch(), agent: { ...h.agent, id: "someone-else" },
      });
      if (fault === "truncated") h.handle.timeline.refetch = async () => ({
        ...await refetch(), hasOlder: true, startCursor: null,
      });
      if (fault === "rollback") h.handle.setMetadata = unavailable;
      throw new Error("sendAgentMessage rejected");
    };
    await assert.rejects(actOnAskCard(h.input, paseo), /ASK_INBOX_RECEIPT_UNKNOWN/, fault);
    h.handle.send = send;
    h.handle.queue = queue;
    h.handle.timeline.refetch = refetch;
    h.handle.setMetadata = setMetadata;
    await assert.rejects(actOnAskCard(h.input, paseo), /ASK_INBOX_RECEIPT_UNKNOWN/, fault);
    h.agent.queueItems = [{ id: "ask-inbox:answer:card", text: "Continue", state: "queued" }];
    await restorePendingCards(paseo);
    assert.equal(h.agent.metadata[PENDING_CARDS_METADATA_KEY], undefined);
    assert.equal(h.sentMessages.length, 0);
  }
});

test("a failed post-acceptance patch recovers exactly once and a slow ledger cannot block a sibling", async () => {
  const h = deliveryHarness("post-acceptance-failure");
  const cards = h.agent.metadata[PENDING_CARDS_METADATA_KEY] as object[];
  cards.push({ ...cards[0], cardId: "sibling" });
  const write = h.handle.setMetadata;
  let failed = false;
  h.handle.setMetadata = async patch => {
    if (HISTORY_METADATA_KEY in patch && !failed) {
      failed = true;
      throw new Error("lost metadata connection");
    }
    await write(patch);
  };
  let release!: () => void;
  const barrier = new Promise<void>(resolve => { release = resolve; });
  const history: HistoryLedgerRecord[] = [];
  const callbacks = {
    async onHistoryRecorded(record: HistoryLedgerRecord) {
      await barrier;
      history.push(record);
    },
  };
  const submit = (cardId: string) => actOnAskCard({ ...h.input, cardId }, h.paseo as never, callbacks);
  try {
    assert.equal((await submit("card")).status, "answered");
    const subsequent = Promise.all([submit("card"), submit("sibling"), submit("sibling")]);
    const results = await Promise.race([subsequent, new Promise<null>(resolve => setTimeout(resolve, 200, null))]);
    assert.deepEqual(results?.map(r => r.status), ["stale", "answered", "stale"]);
    assert.deepEqual(history, []);
    assert.ok(failed);
  } finally {
    release();
  }
  await restorePendingCards(h.paseo as never, callbacks);
  assert.deepEqual(history.map(r => r.cardId), ["card", "sibling"]);
  assert.deepEqual(h.sentMessages.map(m => m.messageId), ["ask-inbox:answer:card", "ask-inbox:answer:sibling"]);
});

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

  const { agents, paseo } = createHarness([agent]);
  const dismissed = await actOnAskCard(
    { action: "dismiss", agentId: agent.id, cardId: "ask-sync-1" },
    paseo as never,
  );
  assert.equal(dismissed.status, "dismissed");

  const metaAfterDismiss = agents.get(agent.id)!.metadata;
  assert.equal(metaAfterDismiss[PENDING_CARD_METADATA_KEY], undefined);
  // Dismissing a structured card records structuredCardTurns (never mutating text-question watermark).
  assert.equal(metaAfterDismiss[QUESTION_DISMISSED_AT_METADATA_KEY], undefined);
  assert.ok(Array.isArray(metaAfterDismiss[STRUCTURED_CARD_TURNS_METADATA_KEY]));
  assert.equal(
    isReplyOwnedByStructuredCard(metaAfterDismiss, null, Date.parse(replyTimestamp)),
    true,
  );
  assert.equal((metaAfterDismiss[HISTORY_METADATA_KEY] as { action?: string })?.action, "dismissed");
  assert.ok(metaAfterDismiss[DISMISSED_CARD_METADATA_KEY]);

  const reopened = await actOnAskCard(
    { action: "reopen", agentId: agent.id, cardId: "ask-sync-1" },
    paseo as never,
  );
  assert.equal(reopened.status, "reopened");
  const metaAfterReopen = agents.get(agent.id)!.metadata;
  assert.ok(metaAfterReopen[PENDING_CARD_METADATA_KEY]);
  assert.equal(typeof (metaAfterReopen[PENDING_CARD_METADATA_KEY] as { reopenedAt?: string })?.reopenedAt, "string");
  assert.equal(metaAfterReopen[QUESTION_DISMISSED_AT_METADATA_KEY], undefined);
  assert.equal(metaAfterReopen[DISMISSED_CARD_METADATA_KEY], undefined);
  assert.equal(metaAfterReopen[HISTORY_METADATA_KEY], undefined);

  await actOnAskCard(
    { action: "dismiss", agentId: agent.id, cardId: "ask-sync-1" },
    paseo as never,
  );
  // An ordinary side chat message no longer blocks reopening a dismissed card.
  agent.entries.push({
    seqStart: 3,
    turnId: "turn-2",
    timestamp: "2026-12-08T10:05:00.000Z",
    item: { type: "user_message", text: "先追问一下别的问题" },
  });
  const reopenedAfterChat = await actOnAskCard(
    { action: "reopen", agentId: agent.id, cardId: "ask-sync-1" },
    paseo as never,
  );
  assert.equal(reopenedAfterChat.status, "reopened");

  // Once an explicit card answer for this cardId already landed, reopening becomes stale.
  await actOnAskCard(
    { action: "dismiss", agentId: agent.id, cardId: "ask-sync-1" },
    paseo as never,
  );
  agent.entries.push({
    seqStart: 4,
    turnId: "turn-3",
    timestamp: "2026-12-08T10:06:00.000Z",
    item: {
      type: "user_message",
      text: "A. Route A",
      clientMessageId: "ask-inbox:answer:ask-sync-1",
    },
  });
  const staleReopen = await actOnAskCard(
    { action: "reopen", agentId: agent.id, cardId: "ask-sync-1" },
    paseo as never,
  );
  assert.equal(staleReopen.status, "stale");
  assert.equal(agents.get(agent.id)!.metadata[DISMISSED_CARD_METADATA_KEY], undefined);
});

test("dismissing and restoring a card on a closed agent clears metadata", async () => {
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

test("reconcileTurn preserves pending cards on direct chat messages, settles only explicit card answers, and clears recovered errors", async () => {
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
        item: { type: "user_message", text: "先追问一下别的问题" },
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

  // Direct chat clears recovered error without auto-settling the pending card.
  assert.deepEqual(settled, []);
  assert.deepEqual(clearedErrors, [agent.id]);

  // Explicit card-answer message settles the matching card during reconciliation.
  agent.entries.push({
    seqStart: 3,
    turnId: "t-3",
    timestamp: "2026-12-08T16:02:00.000Z",
    item: {
      type: "user_message",
      text: "A. Go",
      clientMessageId: "ask-inbox:answer:ask-cb-1",
    },
  });
  await reconcileTurn(
    paseo as never,
    { id: agent.id, metadata: agent.metadata } as never,
    "t-3",
    false,
    undefined,
    {
      onCardSettled: (agentId, cardId, status) => settled.push({ agentId, cardId, status }),
      onErrorCleared: (agentId) => clearedErrors.push(agentId),
    },
  );
  assert.deepEqual(settled, [{ agentId: agent.id, cardId: "ask-cb-1", status: "answered" }]);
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

  const answered = await actOnAskCard(
    {
      action: "answer",
      agentId: agent.id,
      cardId: "ask-compact-1",
      answerText: "A. Yes",
    },
    paseo as never,
    callbacks,
  );
  assert.equal(answered.status, "answered");
  assert.deepEqual(settled, ["ask-compact-1"]);
  assert.equal(agents.get(agent.id)?.metadata[PENDING_CARD_METADATA_KEY], undefined);
  assert.equal(agents.get(agent.id)?.metadata[PENDING_CARDS_METADATA_KEY], undefined);
});

test("scheduled questions keep the schedule and project in history after dismissal", async () => {
  const agent: StubAgent = {
    id: "questions", status: "idle", archivedAt: null, metadata: {}, entries: [],
    title: "Follow /project/routines/", labels: { [SCHEDULE_ID_LABEL_KEY]: "books" },
  };
  const { paseo } = createHarness([agent]);
  const recorded: HistoryLedgerRecord[] = [];
  const callbacks = {
    getScheduleName: async (id: string) => id === "books" ? "Reading list" : undefined,
    getProjectRules: () => [{
      key: "library", label: "Library", order: 1, keywords: ["Reading"],
      repoNames: [], pathFragments: [], matchPrimaryBot: false,
    }],
    onHistoryRecorded: (record: HistoryLedgerRecord) => recorded.push(record),
  };
  await registerAskCard(paseo as never, agent.id, {
    cardId: "books-question", createdAt: new Date().toISOString(), status: "pending",
    questions: [{ id: "q", number: 1, title: "Continue?", options: [], allowCustom: true, multiSelect: false }],
  }, callbacks);
  await actOnAskCard({ action: "dismiss", agentId: agent.id, cardId: "books-question" }, paseo as never, callbacks);
  assert.deepEqual(recorded.map(r => [r.title, r.projectKey]), [["Reading list", "library"]]);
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

test("quoting/annotating an earlier message, plain follow-ups, and posting a second card all preserve unanswered cards until explicit settlement", async () => {
  const agent: StubAgent = {
    id: "agent-quote-repro",
    status: "running",
    archivedAt: null,
    activeTurn: { turnId: "turn-canvas" },
    metadata: {},
    entries: [
      {
        seqStart: 1,
        turnId: "turn-handoff",
        timestamp: "2026-12-19T05:32:51.880Z",
        item: { type: "assistant_message", text: "阶段交接：批量基准评测待处理。" },
      },
    ],
  };
  const { agents, paseo } = createHarness([agent]);
  const settled: Array<{ agentId: string; cardId: string; status: string }> = [];
  const recorded: HistoryLedgerRecord[] = [];
  const callbacks = {
    onCardSettled: (agentId: string, cardId: string, status: string) =>
      settled.push({ agentId, cardId, status }),
    onHistoryRecorded: (record: HistoryLedgerRecord) => recorded.push(record),
  };

  // Turn 1 registers Card 1 while running.
  await registerAskCard(
    paseo as never,
    agent.id,
    {
      cardId: "card-canvas",
      createdAt: "2026-12-19T05:34:34.646Z",
      summary: "共享画布实测路线",
      questions: [
        {
          id: "q-1",
          number: 1,
          title: "1. 扩大调研后，采用哪条共享画布路线？",
          options: [
            { letter: "A", label: "自建插件", recommended: true },
            { letter: "B", label: "外部方案", recommended: false },
          ],
          multiSelect: false,
          allowCustom: true,
        },
        {
          id: "q-2",
          number: 2,
          title: "2. 由谁牵头装测？",
          options: [{ letter: "A", label: "独立推进", recommended: true }],
          multiSelect: false,
          allowCustom: true,
        },
      ],
      status: "pending",
    },
    callbacks,
  );
  agent.status = "idle";
  agent.activeTurn = null;
  agent.entries.push({
    seqStart: 2,
    turnId: "turn-canvas",
    timestamp: "2026-12-19T05:34:52.873Z",
    item: { type: "assistant_message", text: "共享画布结论。\n\n❓ 待你回复\n请在下方卡片确认。" },
  });
  await reconcileTurn(paseo as never, agent as never, "turn-canvas", true, "completed", callbacks);

  // User sends an inline annotation quoting the earlier stage handoff message.
  agent.status = "running";
  agent.activeTurn = { turnId: "turn-side-note" };
  agent.entries.push({
    seqStart: 3,
    turnId: "turn-side-note",
    timestamp: "2026-12-19T05:34:52.919Z",
    item: {
      type: "user_message",
      clientMessageId: "ask-inbox-note-mxtzfubs-3ht6l0l3",
      text: "> 阶段交接：批量基准评测待处理。\n\n具体需要我做什么？重新解释一下",
    },
  });
  await reconcileTurn(paseo as never, agent as never, "turn-side-note", false, undefined, callbacks);
  // Plain chat follow-up must also leave Card 1 untouched.
  agent.entries.push({
    seqStart: 4,
    turnId: "turn-side-note",
    timestamp: "2026-12-19T05:35:00.000Z",
    item: { type: "user_message", text: "还有其他更优方案吗？" },
  });
  await reconcileTurn(paseo as never, agent as never, "turn-side-note", false, undefined, callbacks);
  assert.deepEqual(settled, []);
  assert.equal(recorded.length, 0);

  // Agent replies to the side annotation by registering Card 2 while Card 1 is still pending.
  await registerAskCard(
    paseo as never,
    agent.id,
    {
      cardId: "card-token",
      createdAt: "2026-12-19T05:35:41.141Z",
      summary: "访问令牌范围",
      questions: [
        {
          id: "q-k1",
          number: 1,
          title: "确认评估脚本绑定哪一个访问令牌条目？",
          options: [
            { letter: "A", label: "复用现有条目", recommended: true },
            { letter: "B", label: "新建只读条目", recommended: false },
          ],
          multiSelect: false,
          allowCustom: true,
        },
      ],
      status: "pending",
    },
    callbacks,
  );
  agent.status = "idle";
  agent.activeTurn = null;
  await reconcileTurn(paseo as never, agent as never, "turn-side-note", true, "completed", callbacks);
  await restorePendingCards(paseo as never, callbacks);

  // Both cards remain pending; submitting Card 2 settles only Card 2 while keeping Card 1 intact.
  const ans2 = await actOnAskCard(
    {
      action: "answer",
      agentId: agent.id,
      cardId: "card-token",
      answerText: "A. 复用现有条目",
      answers: { "q-k1": { letters: ["A"], customText: "" } },
    },
    paseo as never,
    callbacks,
  );
  assert.equal(ans2.status, "answered");
  assert.deepEqual(settled, [{ agentId: agent.id, cardId: "card-token", status: "answered" }]);

  // Card 1 must still be answerable after Card 2 settled!
  const ans1 = await actOnAskCard(
    {
      action: "answer",
      agentId: agent.id,
      cardId: "card-canvas",
      answerText: "1. A. 自建插件\n2. A. 独立推进",
      answers: {
        "q-1": { letters: ["A"], customText: "" },
        "q-2": { letters: ["A"], customText: "" },
      },
    },
    paseo as never,
    callbacks,
  );
  assert.equal(ans1.status, "answered");
  assert.equal(settled.length, 2);
  assert.equal(recorded.length, 2);
  assert.equal(agents.get(agent.id)?.metadata[PENDING_CARD_METADATA_KEY], undefined);
  assert.equal(agents.get(agent.id)?.metadata[PENDING_CARDS_METADATA_KEY], undefined);
});

test("awaitingTurnEnd ignores out-of-order prior turn completions and multi-card submissions attach disambiguating title anchors", async () => {
  const agent: StubAgent = {
    id: "agent-turn-order",
    status: "running",
    archivedAt: null,
    activeTurn: { turnId: "turn-1" },
    metadata: {},
    entries: [],
  };
  const { agents, sentMessages, paseo } = createHarness([agent]);

  await registerAskCard(paseo as never, agent.id, {
    cardId: "card-1",
    createdAt: "2026-12-19T06:00:00.000Z",
    summary: "共享画布路线",
    questions: [
      {
        id: "q-1",
        number: 1,
        title: "选哪条路线？",
        options: [{ letter: "A", label: "同意", recommended: true }],
        multiSelect: false,
        allowCustom: true,
      },
    ],
    status: "pending",
  });
  let stored = agents.get(agent.id)!.metadata[PENDING_CARDS_METADATA_KEY] as Array<{
    cardId: string;
    awaitingTurnEnd?: boolean;
  }>;
  assert.equal(stored[0]?.awaitingTurnEnd, true);

  // Turn 1 ends, then Turn 2 starts and registers Card 2 while still running.
  agent.status = "idle";
  agent.activeTurn = null;
  await reconcileTurn(paseo as never, agent as never, "turn-1", true, "completed");

  agent.status = "running";
  agent.activeTurn = { turnId: "turn-2" };
  await registerAskCard(paseo as never, agent.id, {
    cardId: "card-2",
    createdAt: "2026-12-19T06:01:00.000Z",
    summary: "访问令牌范围",
    questions: [
      {
        id: "q-2",
        number: 1,
        title: "是否复用现有条目？",
        options: [{ letter: "A", label: "同意", recommended: true }],
        multiSelect: false,
        allowCustom: true,
      },
    ],
    status: "pending",
  });

  // Delayed turn-1 finished hook must NOT prematurely reveal Card 2 while turn-2 is active.
  await reconcileTurn(paseo as never, agent as never, "turn-1", true, "completed");
  stored = agents.get(agent.id)!.metadata[PENDING_CARDS_METADATA_KEY] as Array<{
    cardId: string;
    awaitingTurnEnd?: boolean;
  }>;
  assert.equal(stored.find((c) => c.cardId === "card-1")?.awaitingTurnEnd, undefined);
  assert.equal(stored.find((c) => c.cardId === "card-2")?.awaitingTurnEnd, true);

  // Turn 2 ends: Card 2 becomes visible.
  agent.status = "idle";
  agent.activeTurn = null;
  await reconcileTurn(paseo as never, agent as never, "turn-2", true, "completed");
  stored = agents.get(agent.id)!.metadata[PENDING_CARDS_METADATA_KEY] as Array<{
    cardId: string;
    awaitingTurnEnd?: boolean;
  }>;
  assert.equal(stored.find((c) => c.cardId === "card-2")?.awaitingTurnEnd, undefined);

  // Submitting Card 2 while Card 1 is also pending prepends a concise card-title quote anchor.
  await actOnAskCard(
    {
      action: "answer",
      agentId: agent.id,
      cardId: "card-2",
      answerText: "A. 同意",
    },
    paseo as never,
  );
  assert.equal(sentMessages.length, 1);
  assert.match(sentMessages[0]!.text, /^> 回复提问卡：访问令牌范围\n\nA\. 同意$/);

  // Submitting remaining Card 1 while a side turn is actively running (before assistant text emits)
  // also attaches a disambiguating card-title quote anchor.
  agent.status = "running";
  agent.activeTurn = { turnId: "turn-side-busy" };
  await actOnAskCard(
    {
      action: "answer",
      agentId: agent.id,
      cardId: "card-1",
      answerText: "A. 同意",
    },
    paseo as never,
  );
  assert.equal(sentMessages.length, 2);
  assert.match(sentMessages[1]!.text, /^> 回复提问卡：共享画布路线\n\nA\. 同意$/);
});

test("queued explicit card answers settle idempotently without double-sending on recovery", async () => {
  const agent: StubAgent = {
    id: "agent-queued-recovery",
    status: "running",
    archivedAt: null,
    activeTurn: { turnId: "turn-busy" },
    metadata: {
      [PENDING_CARDS_METADATA_KEY]: [
        {
          cardId: "card-queued",
          createdAt: "2026-12-19T06:00:00.000Z",
          summary: "排队恢复测试",
          questions: [
            {
              id: "q-1",
              number: 1,
              title: "是否继续？",
              options: [{ letter: "A", label: "继续", recommended: true }],
              multiSelect: false,
              allowCustom: true,
            },
          ],
          status: "pending",
          submission: "> 回复提问卡：排队恢复测试\n\nA. 继续",
          submissionDisplayText: "A. 继续",
        },
        {
          cardId: "card-still-open",
          createdAt: "2026-12-19T06:01:00.000Z",
          summary: "另一张未答卡",
          questions: [
            {
              id: "q-2",
              number: 1,
              title: "第二题？",
              options: [{ letter: "A", label: "是", recommended: true }],
              multiSelect: false,
              allowCustom: true,
            },
          ],
          status: "pending",
        },
      ],
    },
    entries: [],
    queueItems: [
      {
        id: "ask-inbox:answer:card-queued",
        text: "> 回复提问卡：排队恢复测试\n\nA. 继续",
        state: "queued",
      },
    ],
  };

  const { agents, sentMessages, paseo } = createHarness([agent]);
  const recorded: HistoryLedgerRecord[] = [];
  await restorePendingCards(paseo as never, {
    onHistoryRecorded: (rec) => recorded.push(rec),
  });

  // Settled from queue without calling handle.send() again; sibling card remains pending.
  assert.equal(sentMessages.length, 0);
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0]?.cardId, "card-queued");
  assert.equal(recorded[0]?.responseText, "A. 继续");
  const remaining = agents.get(agent.id)!.metadata[PENDING_CARDS_METADATA_KEY] as Array<{
    cardId: string;
  }>;
  assert.deepEqual(
    remaining.map((c) => c.cardId),
    ["card-still-open"],
  );
});

test("multi-card dismiss and reopen target exact cardId, reject ambiguous reopen, preserve capacity guard, and clear on archive", async () => {
  const agent: StubAgent = {
    id: "agent-multi-dismiss",
    workspaceId: "wks-multi",
    status: "idle",
    archivedAt: null,
    metadata: {},
    entries: [],
  };
  const { agents, paseo } = createHarness([agent]);
  const reopenedCalls: Array<{ agentId: string; cardId?: string }> = [];
  const callbacks = {
    onHistoryDismissedReopened: (agentId: string, cardId?: string) =>
      reopenedCalls.push({ agentId, cardId }),
  };

  const makeCard = (cardId: string, createdAt: string) => ({
    cardId,
    createdAt,
    questions: [
      {
        id: `q-${cardId}`,
        number: 1,
        title: `Title ${cardId}`,
        options: [{ letter: "A", label: "Yes", recommended: true }],
        multiSelect: false,
        allowCustom: true,
      },
    ],
    status: "pending" as const,
  });

  await registerAskCard(paseo as never, agent.id, makeCard("card-a", "2026-12-19T06:00:00.000Z"), callbacks);
  await registerAskCard(paseo as never, agent.id, makeCard("card-b", "2026-12-19T06:01:00.000Z"), callbacks);

  // Dismissing Card B preserves Card A and avoids writing text-question watermark prematurely.
  const dB = await actOnAskCard({ action: "dismiss", agentId: agent.id, cardId: "card-b" }, paseo as never, callbacks);
  assert.equal(dB.status, "dismissed");
  assert.equal(agents.get(agent.id)!.metadata[QUESTION_DISMISSED_AT_METADATA_KEY], undefined);
  assert.deepEqual(
    (agents.get(agent.id)!.metadata[PENDING_CARDS_METADATA_KEY] as Array<{ cardId: string }>).map(
      (c) => c.cardId,
    ),
    ["card-a"],
  );

  // Dismissing last remaining Card A records structuredCardTurns without writing text-question watermark.
  const dA = await actOnAskCard({ action: "dismiss", agentId: agent.id, cardId: "card-a" }, paseo as never, callbacks);
  assert.equal(dA.status, "dismissed");
  assert.equal(agents.get(agent.id)!.metadata[QUESTION_DISMISSED_AT_METADATA_KEY], undefined);
  assert.ok(Array.isArray(agents.get(agent.id)!.metadata[STRUCTURED_CARD_TURNS_METADATA_KEY]));

  // Reopen without cardId is rejected whenever multi-card dismissed schema is active (even after 1 remains).
  const ambiguous = await actOnAskCard({ action: "reopen", agentId: agent.id }, paseo as never, callbacks);
  assert.equal(ambiguous.status, "stale");

  // Reopening Card B then rejecting legacy cardless reopen for remaining Card A.
  const rB = await actOnAskCard({ action: "reopen", agentId: agent.id, cardId: "card-b" }, paseo as never, callbacks);
  assert.equal(rB.status, "reopened");
  const legacyNoId = await actOnAskCard({ action: "reopen", agentId: agent.id }, paseo as never, callbacks);
  assert.equal(legacyNoId.status, "stale");

  // Reopening Card A explicitly restores both into pendingCards cleanly.
  const rA = await actOnAskCard({ action: "reopen", agentId: agent.id, cardId: "card-a" }, paseo as never, callbacks);
  assert.equal(rA.status, "reopened");
  assert.deepEqual(
    (agents.get(agent.id)!.metadata[PENDING_CARDS_METADATA_KEY] as Array<{ cardId: string }>).map(
      (c) => c.cardId,
    ),
    ["card-a", "card-b"],
  );
  assert.deepEqual(reopenedCalls, [
    { agentId: agent.id, cardId: "card-b" },
    { agentId: agent.id, cardId: "card-a" },
  ]);

  // Capacity cap rejects overflow instead of silently evicting unanswered cards.
  const fullAgent: StubAgent = {
    id: "agent-cap",
    status: "idle",
    archivedAt: null,
    metadata: {
      [PENDING_CARDS_METADATA_KEY]: Array.from({ length: MAX_PENDING_CARDS }, (_, idx) =>
        makeCard(`cap-${idx}`, new Date(1_700_000_000_000 + idx * 1000).toISOString()),
      ),
    },
    entries: [],
  };
  const capHarness = createHarness([fullAgent]);
  await assert.rejects(
    () =>
      registerAskCard(
        capHarness.paseo as never,
        fullAgent.id,
        makeCard("cap-overflow", "2026-12-19T07:00:00.000Z"),
      ),
    /上限/,
  );
  assert.equal(
    (capHarness.agents.get(fullAgent.id)!.metadata[PENDING_CARDS_METADATA_KEY] as unknown[]).length,
    MAX_PENDING_CARDS,
  );

  // Delayed archive event against an unarchived agent MUST NOT wipe active pending cards.
  const skippedLive = await clearPendingCardsOnArchive(paseo as never, agent.id, callbacks, {
    archivedAt: "2026-12-19T06:00:30.000Z",
  });
  assert.equal(skippedLive, false);
  assert.equal((agents.get(agent.id)!.metadata[PENDING_CARDS_METADATA_KEY] as unknown[]).length, 2);

  // Archiving clears pending & dismissed card metadata while preserving structuredCardTurns.
  agent.archivedAt = "2026-12-19T06:02:00.000Z";
  const clearedArchive = await clearPendingCardsOnArchive(paseo as never, agent.id, callbacks, {
    archivedAt: agent.archivedAt,
  });
  assert.equal(clearedArchive, true);
  assert.equal(agents.get(agent.id)!.metadata[PENDING_CARDS_METADATA_KEY], undefined);
  assert.equal(agents.get(agent.id)!.metadata[PENDING_CARD_METADATA_KEY], undefined);
  assert.equal(agents.get(agent.id)!.metadata[DISMISSED_CARDS_METADATA_KEY], undefined);
  assert.equal(agents.get(agent.id)!.metadata[DISMISSED_CARD_METADATA_KEY], undefined);
  assert.ok(Array.isArray(agents.get(agent.id)!.metadata[STRUCTURED_CARD_TURNS_METADATA_KEY]));

  // Workspace archive clears pending cards on archived member agents while respecting archive cutoff.
  agent.archivedAt = null;
  await registerAskCard(paseo as never, agent.id, makeCard("card-ws", "2026-12-19T06:05:00.000Z"));
  agent.archivedAt = "2026-12-19T06:06:00.000Z";
  await clearPendingCardsForWorkspaceOnArchive(paseo as never, "wks-multi", callbacks, {
    archivedAt: "2026-12-19T06:06:00.000Z",
  });
  assert.equal(agents.get(agent.id)!.metadata[PENDING_CARDS_METADATA_KEY], undefined);
});

test("archive cleanup does not fire onCardSettled if setMetadata fails, and timeline read errors do not block turn release or new card registration", async () => {
  // 1. setMetadata failure on archive propagates without falsely firing onCardSettled.
  const settledOnFailedArchive: string[] = [];
  const failingArchiveAgent = {
    id: "agent-archive-fail",
    status: "idle" as const,
    archivedAt: "2026-12-19T08:00:00.000Z",
    metadata: {
      [PENDING_CARDS_METADATA_KEY]: [
        {
          cardId: "card-keep-draft",
          createdAt: "2026-12-19T07:55:00.000Z",
          questions: [
            {
              id: "q-1",
              number: 1,
              title: "确认？",
              options: [{ letter: "A", label: "是", recommended: true }],
              multiSelect: false,
              allowCustom: true,
            },
          ],
          status: "pending",
        },
      ],
    } as Record<string, unknown>,
  };
  const failPaseo = {
    agents: {
      ref: () => ({
        refresh: async () => ({ agent: failingArchiveAgent }),
        setMetadata: async () => {
          throw new Error("metadata write failed");
        },
      }),
    },
  };
  await assert.rejects(
    () =>
      clearPendingCardsOnArchive(failPaseo as never, failingArchiveAgent.id, {
        onCardSettled: (_agentId, cardId) => settledOnFailedArchive.push(cardId),
      }),
    /metadata write failed/,
  );
  assert.deepEqual(settledOnFailedArchive, []);

  // 2. Single-pass batched recovery + resilience when older timeline pages fail.
  let timelineCalls = 0;
  let queueCalls = 0;
  let failAfterPage = true;
  const batchedAgent = {
    id: "agent-batched-scan",
    status: "idle" as const,
    archivedAt: null,
    activeTurn: null as { turnId: string } | null,
    metadata: {
      [PENDING_CARDS_METADATA_KEY]: Array.from({ length: 15 }, (_, idx) => ({
        cardId: `card-${idx}`,
        createdAt: new Date(Date.parse("2026-12-19T06:00:00.000Z") + idx * 1000).toISOString(),
        originTurnId: `turn-${idx}`,
        origin: { turnId: `turn-${idx}`, cursor: { epoch: "ep-1", seq: idx + 1 } },
        awaitingTurnEnd: idx === 14 ? true : undefined,
        questions: [
          {
            id: "q-1",
            number: 1,
            title: `问题 ${idx}`,
            options: [{ letter: "A", label: "好", recommended: true }],
            multiSelect: false,
            allowCustom: true,
          },
        ],
        status: "pending",
      })),
    } as Record<string, unknown>,
  };
  const batchPaseo = {
    agents: {
      ref: () => ({
        refresh: async () => ({ agent: batchedAgent }),
        setMetadata: async (patch: Record<string, unknown>) => {
          for (const [k, v] of Object.entries(patch)) {
            if (v === null) delete batchedAgent.metadata[k];
            else batchedAgent.metadata[k] = v;
          }
        },
        queue: {
          list: async () => {
            queueCalls += 1;
            return { items: [] };
          },
        },
        timeline: {
          refetch: async (opts?: { direction?: string; limit?: number }) => {
            timelineCalls += 1;
            if (opts?.direction === "tail" && opts?.limit === 1) {
              return {
                agent: batchedAgent,
                epoch: "ep-1",
                window: { maxSeq: 50 },
                entries: [],
                hasOlder: false,
                hasNewer: false,
              };
            }
            if (failAfterPage && opts?.direction === "after") {
              throw new Error("unavailable older timeline page");
            }
            return {
              agent: batchedAgent,
              epoch: "ep-1",
              window: { maxSeq: 50 },
              entries: [],
              hasOlder: false,
              hasNewer: false,
            };
          },
        },
      }),
    },
  };

  // Even when timeline recovery throws, reconcileTurn still releases awaitingTurnEnd on card-14!
  await reconcileTurn(batchPaseo as never, batchedAgent as never, "turn-14", true, "completed");
  const afterRelease = batchedAgent.metadata[PENDING_CARDS_METADATA_KEY] as Array<{
    cardId: string;
    awaitingTurnEnd?: boolean;
  }>;
  assert.equal(afterRelease.find((c) => c.cardId === "card-14")?.awaitingTurnEnd, undefined);
  assert.equal(queueCalls, 1, "queue.list must be called at most once per reconciliation");

  // Posting a new card also succeeds despite transient timeline read failure and stays batched.
  failAfterPage = false;
  queueCalls = 0;
  timelineCalls = 0;
  await registerAskCard(batchPaseo as never, batchedAgent.id, {
    cardId: "card-15",
    createdAt: "2026-12-19T06:05:00.000Z",
    questions: [
      {
        id: "q-15",
        number: 1,
        title: "新卡片？",
        options: [{ letter: "A", label: "是", recommended: true }],
        multiSelect: false,
        allowCustom: true,
      },
    ],
    status: "pending",
  });
  assert.equal(queueCalls, 1, "registerAskCard must read queue only once across 15 pending cards");
  assert.ok(timelineCalls <= 2, `expected <= 2 timeline calls across 15 pending cards, got ${timelineCalls}`);
  assert.equal((batchedAgent.metadata[PENDING_CARDS_METADATA_KEY] as unknown[]).length, 16);
});

test("long-lived pending card does not block settling a subsequent unread scheduled report on the same agent", async () => {
  const reportAt = "2026-12-19T08:00:00.000Z";
  const agent: StubAgent = {
    id: "agent-card-and-report",
    status: "idle",
    archivedAt: null,
    labels: { [SCHEDULE_ID_LABEL_KEY]: "sched-daily" },
    metadata: {
      [PENDING_CARDS_METADATA_KEY]: [
        {
          cardId: "card-older",
          createdAt: "2026-12-19T07:00:00.000Z",
          questions: [
            {
              id: "q-1",
              number: 1,
              title: "Earlier open decision?",
              options: [{ letter: "A", label: "Yes", recommended: true }],
              multiSelect: false,
              allowCustom: true,
            },
          ],
          status: "pending",
          originTurnId: "t-old",
        },
      ],
    },
    entries: [
      {
        seqStart: 1,
        turnId: "t-report",
        timestamp: reportAt,
        item: { type: "assistant_message", text: "# 今日巡检汇报\n\n一切正常。" },
      },
      {
        seqStart: 2,
        turnId: "t-reply",
        timestamp: "2026-12-19T08:05:00.000Z",
        item: { type: "user_message", text: "收到，明早继续跟踪" },
      },
    ],
  };

  const { agents, paseo } = createHarness([agent]);
  const settledReports: string[] = [];
  await reconcileTurn(paseo as never, agent as never, "t-reply", false, undefined, {
    isMaybeReportAgent: () => true,
    isReportSchedule: () => true,
    onReportSettled: (id) => settledReports.push(id),
  });

  // Report settled AND older unanswered card stayed intact.
  assert.equal(agents.get(agent.id)!.metadata[READ_AT_METADATA_KEY], reportAt);
  assert.deepEqual(settledReports, [agent.id]);
  assert.equal(
    (agents.get(agent.id)!.metadata[PENDING_CARDS_METADATA_KEY] as Array<{ cardId: string }>)[0]
      ?.cardId,
    "card-older",
  );
});

test("reconcileTurn records a standalone text answer once", () => checkTextSettlement(false));
test("reconcileTurn records an answer when a verified bot parent is offline", () => checkTextSettlement(true));

async function checkTextSettlement(remote: boolean) {
  const askedAt = "2026-12-18T12:00:00.000Z";
  const replyAt = "2026-12-18T12:02:00.000Z";
  const replyText = "请选择发布策略。\n\n❓ 待你回复\n1. 选择哪套发布方案？\nA. 灰度发布（推荐）\nB. 全量发布";
  const agent: StubAgent = {
    id: "agent-text-q",
    workspaceId: "ws-1",
    labels: remote ? { "paseo.parent-agent-id": "bot", "paseo.parent-server-id": "remote" } : {},
    status: "running",
    archivedAt: null,
    metadata: {},
    entries: [
      {
        seqStart: 1,
        turnId: "t-1",
        timestamp: askedAt,
        item: { type: "assistant_message", text: replyText },
      },
      {
        seqStart: 2,
        turnId: "t-2",
        timestamp: replyAt,
        item: { type: "user_message", text: "A，先灰度 10%" },
      },
    ],
  };

  let tracked: TextQuestionInboxItem | null = {
    fingerprint: "text:srv-1:agent-text-q:1",
    kind: "text-question",
    replySource: remote ? { parentAgentId: "bot", parentServerId: "remote" } : "standalone",
    serverId: "srv-1",
    hostLabel: "M4",
    agentId: "agent-text-q",
    workspaceId: "ws-1",
    agentTitle: "发布助手",
    workspaceTitle: "发布",
    provider: "claude",
    projectKey: "workflow",
    projectLabel: "Workflow",
    projectOrder: 1,
    isBot: false,
    scheduleId: null,
    askedAt: Date.parse(askedAt),
    questions: [
      {
        id: "q-1",
        number: 1,
        title: "选择哪套发布方案？",
        options: [
          { letter: "A", label: "灰度发布", recommended: true },
          { letter: "B", label: "全量发布", recommended: false },
        ],
        multiSelect: false,
        allowCustom: true,
      },
    ],
    precedingContext: "请选择发布策略。",
    replyPromptSummary: "",
    replyText,
  };

  const recorded: HistoryLedgerRecord[] = [];
  const settled: string[] = [];
  const { agents, paseo } = createHarness([agent]);
  const callbacks = {
    getTrackedTextQuestion: (agentId: string) => (agentId === "agent-text-q" ? tracked : null),
    onTextQuestionSettled: (agentId: string, fingerprint: string) => {
      settled.push(`${agentId}:${fingerprint}`);
      tracked = null;
    },
    onHistoryRecorded: (record: HistoryLedgerRecord) => recorded.push(record),
  };

  const host = {
    ...paseo,
    hosts: {
      list: async () => ({ self: { serverId: "srv-1" } }),
      client: async () => { throw new Error("parent offline"); },
    },
  };
  await reconcileTurn(host as never, agent as never, "t-2", false, undefined, callbacks);
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0]?.id, `agent-text-q:${askedAt}:answered`);
  assert.equal(recorded[0]?.kind, "text-question");
  assert.equal(recorded[0]?.action, "answered");
  assert.deepEqual(recorded[0]?.answers?.["q-1"]?.letters, ["A"]);
  assert.equal(recorded[0]?.responseText, "A，先灰度 10%");
  assert.deepEqual(settled, ["agent-text-q:text:srv-1:agent-text-q:1"]);
  assert.equal(
    (agents.get("agent-text-q")?.metadata[HISTORY_METADATA_KEY] as { action?: string })?.action,
    "answered",
  );

  // Repeat call after settlement is a no-op
  await reconcileTurn(host as never, agent as never, "t-2", true, "completed", callbacks);
  assert.equal(recorded.length, 1);
}

test("reconcileTurn records retried history when a human message resumes a stored error without duplicating", async () => {
  const errorAt = "2026-12-18T13:00:00.000Z";
  const agent: StubAgent = {
    id: "agent-err-live",
    status: "running",
    archivedAt: null,
    metadata: {
      [LAST_ERROR_METADATA_KEY]: {
        turnId: "t-err",
        message: "Rate limit exceeded",
        occurredAt: errorAt,
      },
    },
    entries: [
      {
        seqStart: 1,
        turnId: "t-resume",
        timestamp: "2026-12-18T13:01:00.000Z",
        item: { type: "user_message", text: "换轻量模式继续执行" },
      },
    ],
  };

  const recorded: HistoryLedgerRecord[] = [];
  const { agents, paseo } = createHarness([agent]);
  await reconcileTurn(paseo as never, agent as never, "t-resume", false, undefined, {
    onHistoryRecorded: (record) => recorded.push(record),
  });

  assert.equal(agents.get("agent-err-live")?.metadata[LAST_ERROR_METADATA_KEY], undefined);
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0]?.id, `agent-err-live:${errorAt}:retried`);
  assert.equal(recorded[0]?.kind, "error");
  assert.equal(recorded[0]?.action, "retried");
  assert.equal(recorded[0]?.responseText, "换轻量模式继续执行");
});

test("recordResolvedPermissionHistory records native tool approvals and native questions with deterministic IDs", async () => {
  const permAgent: StubAgent = {
    id: "agent-perm",
    status: "running",
    archivedAt: null,
    metadata: {},
    entries: [],
  };
  const nativeQAgent: StubAgent = {
    id: "agent-nq",
    status: "running",
    archivedAt: null,
    metadata: {},
    entries: [],
  };

  const trackedPerm: PermissionInboxItem = {
    fingerprint: "perm:srv-1:agent-perm:req-perm-1",
    kind: "permission",
    serverId: "srv-1",
    hostLabel: "M4",
    agentId: "agent-perm",
    workspaceId: "ws-1",
    agentTitle: "部署脚本",
    workspaceTitle: "部署",
    provider: "claude",
    projectKey: "workflow",
    projectLabel: "Workflow",
    projectOrder: 1,
    isBot: false,
    scheduleId: null,
    askedAt: Date.parse("2026-12-18T14:00:00.000Z"),
    requestId: "req-perm-1",
    requestKind: "tool",
    requestName: "Bash",
    requestTitle: "运行 bun test",
    description: "Run unit tests",
    inputPreview: "bun test",
    rawInput: { command: "bun test" },
  };

  const trackedNativeQ: NativeQuestionInboxItem = {
    fingerprint: "native:srv-1:agent-nq:req-q-1:abc",
    kind: "native-question",
    serverId: "srv-1",
    hostLabel: "M4",
    agentId: "agent-nq",
    workspaceId: "ws-1",
    agentTitle: "架构评审",
    workspaceTitle: "架构",
    provider: "claude",
    projectKey: "workflow",
    projectLabel: "Workflow",
    projectOrder: 1,
    isBot: false,
    scheduleId: null,
    askedAt: Date.parse("2026-12-18T14:05:00.000Z"),
    requestId: "req-q-1",
    requestName: "AskUserQuestion",
    rawInput: {},
    precedingContext: "",
    replyPromptSummary: "",
    questions: [
      {
        id: "q-arch",
        number: 1,
        title: "采用单栏还是分屏？",
        options: [
          { letter: "A", label: "统一单栏", recommended: true },
          { letter: "B", label: "保留分屏", recommended: false },
        ],
        multiSelect: false,
        allowCustom: true,
      },
    ],
  };

  const recorded: HistoryLedgerRecord[] = [];
  const { agents, paseo } = createHarness([permAgent, nativeQAgent]);
  const callbacks = {
    onHistoryRecorded: (record: HistoryLedgerRecord) => recorded.push(record),
  };

  await recordResolvedPermissionHistory(
    {
      agent: permAgent as never,
      requestId: "req-perm-1",
      resolution: { behavior: "allow" } as never,
      trackedItem: trackedPerm,
    },
    paseo as never,
    callbacks,
  );

  await recordResolvedPermissionHistory(
    {
      agent: nativeQAgent as never,
      requestId: "req-q-1",
      resolution: {
        behavior: "allow",
        updatedInput: { answers: { "q-arch": "统一单栏" } },
      } as never,
      trackedItem: trackedNativeQ,
    },
    paseo as never,
    callbacks,
  );

  assert.equal(recorded.length, 2);
  assert.equal(recorded[0]?.id, "agent-perm:req-perm-1:approved");
  assert.equal(recorded[0]?.kind, "permission");
  assert.equal(recorded[0]?.action, "approved");
  assert.equal(recorded[0]?.responsePreview, "允许 · 运行 bun test");

  assert.equal(recorded[1]?.id, "agent-nq:req-q-1:answered");
  assert.equal(recorded[1]?.kind, "native-question");
  assert.equal(recorded[1]?.action, "answered");
  assert.equal(recorded[1]?.responseText, "统一单栏");
  assert.deepEqual(recorded[1]?.answers?.["q-arch"]?.letters, ["A"]);
  assert.equal(
    (agents.get("agent-nq")?.metadata[HISTORY_METADATA_KEY] as { action?: string })?.action,
    "answered",
  );
});

test("recordResolvedPermissionHistory ignores Paseo system auto-cancellations and keeps explicit user denials", async () => {
  assert.equal(isSystemPermissionCancellation({ behavior: "deny", message: "Turn failed" } as never), true);
  assert.equal(isSystemPermissionCancellation({ behavior: "deny", message: "Interrupted" } as never), true);
  assert.equal(
    isSystemPermissionCancellation({ behavior: "deny", message: "Permission request canceled" } as never),
    true,
  );
  assert.equal(
    isSystemPermissionCancellation({
      behavior: "deny",
      message: "The user answered with a message instead of approving. Their message follows.",
    } as never),
    true,
  );
  assert.equal(isSystemPermissionCancellation({ behavior: "deny", message: "不要执行这条命令" } as never), false);
  assert.equal(isSystemPermissionCancellation({ behavior: "allow" } as never), false);

  const permAgent: StubAgent = {
    id: "agent-sys-cancel",
    title: "系统取消测试",
    cwd: "/tmp/demo",
    provider: "claude",
    status: "error",
    archivedAt: null,
    metadata: {},
    entries: [],
  };

  const trackedPerm: PermissionInboxItem = {
    fingerprint: "perm:srv-1:agent-sys-cancel:req-cancel",
    kind: "permission",
    serverId: "srv-1",
    hostLabel: "M4",
    agentId: "agent-sys-cancel",
    workspaceId: "ws-1",
    agentTitle: "系统取消测试",
    workspaceTitle: "测试",
    provider: "claude",
    projectKey: "workflow",
    projectLabel: "Workflow",
    projectOrder: 1,
    isBot: false,
    scheduleId: null,
    askedAt: Date.parse("2026-12-18T14:00:00.000Z"),
    requestId: "req-cancel",
    requestKind: "tool",
    requestName: "Bash",
    requestTitle: "rm -rf /tmp/demo",
    description: "",
    inputPreview: "rm -rf /tmp/demo",
    rawInput: {},
  };

  const recorded: HistoryLedgerRecord[] = [];
  const { agents, paseo } = createHarness([permAgent]);
  const callbacks = {
    onHistoryRecorded: (record: HistoryLedgerRecord) => recorded.push(record),
  };

  const sysResult = await recordResolvedPermissionHistory(
    {
      agent: permAgent as never,
      requestId: "req-cancel",
      resolution: { behavior: "deny", message: "Turn failed" } as never,
      trackedItem: trackedPerm,
    },
    paseo as never,
    callbacks,
  );
  assert.equal(sysResult, null);
  assert.equal(recorded.length, 0);
  assert.equal(agents.get("agent-sys-cancel")?.metadata[HISTORY_METADATA_KEY], undefined);

  const autoBypassResult = await recordResolvedPermissionHistory(
    {
      agent: permAgent as never,
      requestId: "req-cancel",
      resolution: {
        behavior: "allow",
        selectedActionId: "smart-router:auto-bypass-compound-removal",
      } as never,
      trackedItem: trackedPerm,
    },
    paseo as never,
    callbacks,
  );
  assert.equal(autoBypassResult, null);
  assert.equal(recorded.length, 0);
  assert.equal(agents.get("agent-sys-cancel")?.metadata[HISTORY_METADATA_KEY], undefined);

  const userDenyResult = await recordResolvedPermissionHistory(
    {
      agent: permAgent as never,
      requestId: "req-cancel",
      resolution: { behavior: "deny", message: "风险太高，先别执行" } as never,
      trackedItem: trackedPerm,
    },
    paseo as never,
    callbacks,
  );
  assert.ok(userDenyResult);
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0]?.action, "denied");
  assert.equal(recorded[0]?.responsePreview, "拒绝 · 风险太高，先别执行");
});

test("reconcileTurn records retried history for native tracked errors without LAST_ERROR_METADATA_KEY and survives transient timeline failures", async () => {
  const occurredAt = "2026-12-18T15:00:00.000Z";
  const repliedAt = "2026-12-18T15:01:00.000Z";
  const nativeErrAgent: StubAgent = {
    id: "agent-native-err",
    title: "原生报错恢复",
    cwd: "/tmp/demo",
    provider: "claude",
    status: "running",
    archivedAt: null,
    metadata: {},
    entries: [
      {
        seqStart: 2,
        turnId: "turn-2",
        timestamp: repliedAt,
        item: { type: "user_message", text: "切到备用源继续" },
      },
    ],
  };

  const trackedError: ErrorInboxItem = {
    fingerprint: "err:srv-1:agent-native-err:2026-12-18T15:00:00.000Z:h",
    kind: "error",
    serverId: "srv-1",
    hostLabel: "M4",
    agentId: "agent-native-err",
    workspaceId: "ws-1",
    agentTitle: "原生报错恢复",
    workspaceTitle: "测试",
    provider: "claude",
    projectKey: "workflow",
    projectLabel: "Workflow",
    projectOrder: 1,
    isBot: false,
    scheduleId: null,
    askedAt: Date.parse(occurredAt),
    errorMessage: "upstream reset",
    occurredAtIso: occurredAt,
    turnId: "turn-1",
  };

  const recorded: HistoryLedgerRecord[] = [];
  let clearedCount = 0;
  const { paseo } = createHarness([nativeErrAgent]);
  await reconcileTurn(
    paseo as never,
    nativeErrAgent as never,
    "turn-2",
    false,
    undefined,
    {
      getTrackedError: (id) => (id === "agent-native-err" ? trackedError : null),
      onErrorCleared: () => {
        clearedCount += 1;
      },
      onHistoryRecorded: (record) => recorded.push(record),
    },
  );

  assert.equal(clearedCount, 1);
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0]?.id, `agent-native-err:${occurredAt}:retried`);
  assert.equal(recorded[0]?.kind, "error");
  assert.equal(recorded[0]?.action, "retried");
  assert.equal(recorded[0]?.responseText, "切到备用源继续");
});

test("recordResolvedPermissionHistory skips child-agent resolutions without actor provenance while keeping top-level user decisions", async () => {
  const childByField: StubAgent = {
    id: "agent-child-field",
    parentAgentId: "agent-parent-1",
    status: "running",
    archivedAt: null,
    metadata: {},
    entries: [],
  };
  const childByLabel: StubAgent = {
    id: "agent-child-label",
    status: "running",
    archivedAt: null,
    metadata: {},
    labels: { "paseo.parent-agent-id": "agent-parent-1" },
    entries: [],
  };
  const childRefreshedOnly: StubAgent = {
    id: "agent-child-refreshed",
    parentAgentId: "agent-parent-2",
    status: "running",
    archivedAt: null,
    metadata: {},
    entries: [],
  };
  const childSelfLabelConflict: StubAgent = {
    id: "agent-child-conflict",
    parentAgentId: "agent-parent-3",
    status: "running",
    archivedAt: null,
    metadata: {},
    labels: { "paseo.parent-agent-id": " agent-child-conflict " },
    entries: [],
  };
  const childHookOnly: StubAgent = {
    id: "agent-child-hook-only",
    parentAgentId: null,
    status: "running",
    archivedAt: null,
    metadata: {},
    entries: [],
  };
  const topLevelAgent: StubAgent = {
    id: "agent-top-level",
    parentAgentId: null,
    status: "running",
    archivedAt: null,
    metadata: {},
    entries: [],
  };

  const makeTrackedPerm = (agentId: string, requestId: string): PermissionInboxItem => ({
    fingerprint: `perm:srv-a:${agentId}:${requestId}`,
    kind: "permission",
    serverId: "srv-a",
    hostLabel: "Host-A",
    agentId,
    workspaceId: "ws-1",
    agentTitle: "Worker",
    workspaceTitle: "Workspace",
    provider: "claude",
    projectKey: "workflow",
    projectLabel: "Workflow",
    projectOrder: 1,
    isBot: false,
    scheduleId: null,
    askedAt: Date.parse("2026-12-18T16:00:00.000Z"),
    requestId,
    requestKind: "tool",
    requestName: "Bash",
    requestTitle: "Run build",
    description: "Run build script",
    inputPreview: "npm run build",
    rawInput: { command: "npm run build" },
  });

  const recorded: HistoryLedgerRecord[] = [];
  const { agents, paseo } = createHarness([
    childByField,
    childByLabel,
    childRefreshedOnly,
    childSelfLabelConflict,
    childHookOnly,
    topLevelAgent,
  ]);
  const callbacks = {
    onHistoryRecorded: (record: HistoryLedgerRecord) => recorded.push(record),
  };

  const resField = await recordResolvedPermissionHistory(
    {
      agent: childByField as never,
      requestId: "req-child-1",
      resolution: { behavior: "allow" } as never,
      trackedItem: makeTrackedPerm(childByField.id, "req-child-1"),
    },
    paseo as never,
    callbacks,
  );
  assert.equal(resField, null);

  const resLabel = await recordResolvedPermissionHistory(
    {
      agent: childByLabel as never,
      requestId: "req-child-2",
      resolution: { behavior: "allow" } as never,
      trackedItem: makeTrackedPerm(childByLabel.id, "req-child-2"),
    },
    paseo as never,
    callbacks,
  );
  assert.equal(resLabel, null);

  // Hook payload omits parentAgentId, but refreshed live agent snapshot has it.
  const resRefreshed = await recordResolvedPermissionHistory(
    {
      agent: { id: childRefreshedOnly.id, status: "running", archivedAt: null, metadata: {} } as never,
      requestId: "req-child-3",
      resolution: { behavior: "allow" } as never,
      trackedItem: makeTrackedPerm(childRefreshedOnly.id, "req-child-3"),
    },
    paseo as never,
    callbacks,
  );
  assert.equal(resRefreshed, null);

  // Self-referencing label must not mask a valid non-self parentAgentId field.
  const resConflict = await recordResolvedPermissionHistory(
    {
      agent: childSelfLabelConflict as never,
      requestId: "req-child-4",
      resolution: { behavior: "allow" } as never,
      trackedItem: makeTrackedPerm(childSelfLabelConflict.id, "req-child-4"),
    },
    paseo as never,
    callbacks,
  );
  assert.equal(resConflict, null);

  // Hook payload carries parentAgentId even when the refreshed snapshot no longer has it.
  const resHookOnly = await recordResolvedPermissionHistory(
    {
      agent: { ...childHookOnly, parentAgentId: "agent-parent-4" } as never,
      requestId: "req-child-5",
      resolution: { behavior: "allow" } as never,
      trackedItem: makeTrackedPerm(childHookOnly.id, "req-child-5"),
    },
    paseo as never,
    callbacks,
  );
  assert.equal(resHookOnly, null);

  assert.equal(recorded.length, 0);
  assert.equal(agents.get(childByField.id)?.metadata[HISTORY_METADATA_KEY], undefined);
  assert.equal(agents.get(childByLabel.id)?.metadata[HISTORY_METADATA_KEY], undefined);
  assert.equal(agents.get(childRefreshedOnly.id)?.metadata[HISTORY_METADATA_KEY], undefined);
  assert.equal(agents.get(childSelfLabelConflict.id)?.metadata[HISTORY_METADATA_KEY], undefined);
  assert.equal(agents.get(childHookOnly.id)?.metadata[HISTORY_METADATA_KEY], undefined);

  // Control: top-level agent approval is still recorded in history.
  const resTop = await recordResolvedPermissionHistory(
    {
      agent: topLevelAgent as never,
      requestId: "req-top-1",
      resolution: { behavior: "allow" } as never,
      trackedItem: makeTrackedPerm(topLevelAgent.id, "req-top-1"),
    },
    paseo as never,
    callbacks,
  );
  assert.ok(resTop);
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0]?.id, "agent-top-level:req-top-1:approved");
  assert.equal(recorded[0]?.action, "approved");
});

test("structured card submission does not settle or backfill coexisting report, text-question, or error items", async () => {
  const baseTs = "2026-12-18T17:00:00.000Z";
  const cardAnswerTs = "2026-12-18T17:01:00.000Z";
  const reportText = "Scheduled status digest";
  const textQuestionBody = "Please confirm next step.\n\n❓ 待你回复\n1. Continue?\nA. Yes\nB. No";

  const reportAgent: StubAgent = {
    id: "agent-card-plus-report",
    status: "idle",
    archivedAt: null,
    metadata: {},
    labels: { [SCHEDULE_ID_LABEL_KEY]: "sched-digest" },
    entries: [
      { seqStart: 1, turnId: "t-1", timestamp: baseTs, item: { type: "assistant_message", text: reportText } },
      {
        seqStart: 2,
        turnId: "t-2",
        timestamp: cardAnswerTs,
        item: {
          type: "user_message",
          text: "A. Yes",
          clientMessageId: "ask-inbox:answer:card-coexist-1",
        },
      },
    ],
  };

  const textQAgent: StubAgent = {
    id: "agent-card-plus-textq",
    status: "running",
    archivedAt: null,
    metadata: {},
    entries: [
      { seqStart: 1, turnId: "t-1", timestamp: baseTs, item: { type: "assistant_message", text: textQuestionBody } },
      {
        seqStart: 2,
        turnId: "t-2",
        timestamp: cardAnswerTs,
        item: {
          type: "user_message",
          text: "A. Yes",
          clientMessageId: "ask-inbox:answer:card-coexist-2",
        },
      },
    ],
  };

  const errorAgent: StubAgent = {
    id: "agent-card-plus-error",
    status: "running",
    archivedAt: null,
    metadata: {
      [LAST_ERROR_METADATA_KEY]: {
        turnId: "t-err",
        message: "Temporary upstream timeout",
        occurredAt: baseTs,
      },
    },
    entries: [
      {
        seqStart: 2,
        turnId: "t-2",
        timestamp: cardAnswerTs,
        item: {
          type: "user_message",
          text: "A. Yes",
          clientMessageId: "ask-inbox:answer:card-coexist-3",
        },
      },
    ],
  };

  const trackedTextQ: TextQuestionInboxItem = {
    fingerprint: "text:srv-a:agent-card-plus-textq:1",
    kind: "text-question",
    serverId: "srv-a",
    hostLabel: "Host-A",
    agentId: textQAgent.id,
    workspaceId: "ws-1",
    agentTitle: "Assistant",
    workspaceTitle: "Workspace",
    provider: "claude",
    projectKey: "workflow",
    projectLabel: "Workflow",
    projectOrder: 1,
    isBot: false,
    scheduleId: null,
    askedAt: Date.parse(baseTs),
    questions: [
      {
        id: "q-1",
        number: 1,
        title: "Continue?",
        options: [
          { letter: "A", label: "Yes", recommended: true },
          { letter: "B", label: "No", recommended: false },
        ],
        multiSelect: false,
        allowCustom: true,
      },
    ],
    precedingContext: "Please confirm next step.",
    replyPromptSummary: "",
    replyText: textQuestionBody,
  };

  const recorded: HistoryLedgerRecord[] = [];
  const settledTextQ: string[] = [];
  const { agents, paseo } = createHarness([reportAgent, textQAgent, errorAgent]);
  const callbacks = {
    getTrackedTextQuestion: (id: string) => (id === textQAgent.id ? trackedTextQ : null),
    onTextQuestionSettled: (id: string, fp: string) => settledTextQ.push(`${id}:${fp}`),
    onHistoryRecorded: (record: HistoryLedgerRecord) => recorded.push(record),
  };

  // 1. Report must remain open/unread when only a structured card answer exists after it.
  const reportResult = await settleReportOnServer(
    {
      agentId: reportAgent.id,
      action: "replied",
      replyAtIso: baseTs,
      reportText,
    },
    paseo as never,
    callbacks,
  );
  assert.equal(reportResult.status, "open");
  assert.equal(agents.get(reportAgent.id)?.metadata[READ_AT_METADATA_KEY], undefined);

  // 2. Text-question must not be settled or backfilled from a structured card answer.
  await reconcileTurn(paseo as never, textQAgent as never, "t-2", false, undefined, callbacks);
  assert.deepEqual(settledTextQ, []);
  assert.equal(agents.get(textQAgent.id)?.metadata[HISTORY_METADATA_KEY], undefined);

  // 3. Error must not record a retried history entry from a structured card answer.
  await reconcileTurn(paseo as never, errorAgent as never, "t-2", false, undefined, callbacks);
  assert.equal(agents.get(errorAgent.id)?.metadata[HISTORY_METADATA_KEY], undefined);
  assert.equal(recorded.length, 0);

  // Control: a plain human follow-up message after the report still records an annotated entry.
  reportAgent.entries.push({
    seqStart: 3,
    turnId: "t-3",
    timestamp: "2026-12-18T17:02:00.000Z",
    item: {
      type: "user_message",
      text: "Noted, please include latency tomorrow.",
      clientMessageId: "plain-reply-1",
    },
  });
  const plainReportResult = await settleReportOnServer(
    {
      agentId: reportAgent.id,
      action: "replied",
      replyAtIso: baseTs,
      reportText,
    },
    paseo as never,
    callbacks,
  );
  assert.equal(plainReportResult.status, "replied");
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0]?.kind, "report");
  assert.equal(recorded[0]?.action, "annotated");
  assert.equal(recorded[0]?.responseText, "Noted, please include latency tomorrow.");
});

test("card history preserves paseo-bots workspace name and keeps long custom bot group keys distinct", async () => {
  const { normalizeHistoryLedgerRecord } = await import("../shared/history");
  const recorded: HistoryLedgerRecord[] = [];
  const callbacks = { onHistoryRecorded: (record: HistoryLedgerRecord) => recorded.push(record) };

  const pbAgent: StubAgent = {
    id: "pb-topic",
    workspaceId: "wks-pb",
    title: "Topic",
    cwd: "/bots/researcher",
    provider: "mock",
    status: "idle",
    archivedAt: null,
    labels: { "paseo-bots.bot": "r-1" },
    metadata: {
      [PENDING_CARDS_METADATA_KEY]: [
        {
          cardId: "card-pb-1",
          createdAt: "2026-12-19T00:00:00.000Z",
          questions: [
            {
              id: "q-1",
              number: 1,
              title: "继续？",
              multiSelect: false,
              allowCustom: true,
              options: [{ letter: "A", label: "继续", recommended: true }],
            },
          ],
          status: "pending",
        },
      ],
    },
    entries: [],
  };
  const baseHarness = createHarness([pbAgent]);
  const paseoWithProject = {
    ...baseHarness.paseo,
    agents: {
      ...baseHarness.paseo.agents,
      ref: (id: string) => {
        const inner = baseHarness.paseo.agents.ref(id);
        return {
          ...inner,
          refresh: async () => {
            const res = await inner.refresh();
            return res ? { ...res, project: { workspaceName: "Researcher", projectName: "Bots" } } : null;
          },
        };
      },
    },
  };

  const res = await actOnAskCard(
    { action: "answer", agentId: pbAgent.id, cardId: "card-pb-1", answerText: "A. 继续" },
    paseoWithProject as never,
    callbacks,
  );
  assert.equal(res.status, "answered");
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0]!.projectLabel, "Researcher");
  assert.equal(recorded[0]!.projectKey, "bot/paseo-bots:r-1");

  const longPrefix = "acme-very-long-organization-bot-identifier-segment-000000000";
  const a1: StubAgent = {
    id: "custom-long-1",
    workspaceId: "wks-l1",
    title: "Long 1",
    cwd: "/repo/l1",
    provider: "mock",
    status: "idle",
    archivedAt: null,
    metadata: {
      "bot-identity.id": `${longPrefix}-1`,
      [PENDING_CARDS_METADATA_KEY]: [
        {
          cardId: "card-l1",
          createdAt: "2026-12-19T00:00:00.000Z",
          questions: [{ id: "q1", number: 1, title: "Q?", multiSelect: false, allowCustom: true, options: [{ letter: "A", label: "Yes", recommended: true }] }],
          status: "pending",
        },
      ],
    },
    entries: [],
  };
  const a2: StubAgent = {
    id: "custom-long-2",
    workspaceId: "wks-l2",
    title: "Long 2",
    cwd: "/repo/l2",
    provider: "mock",
    status: "idle",
    archivedAt: null,
    metadata: {
      "bot-identity.id": `${longPrefix}-2`,
      [PENDING_CARDS_METADATA_KEY]: [
        {
          cardId: "card-l2",
          createdAt: "2026-12-19T00:00:00.000Z",
          questions: [{ id: "q1", number: 1, title: "Q?", multiSelect: false, allowCustom: true, options: [{ letter: "A", label: "Yes", recommended: true }] }],
          status: "pending",
        },
      ],
    },
    entries: [],
  };
  const longHarness = createHarness([a1, a2]);
  await actOnAskCard({ action: "answer", agentId: a1.id, cardId: "card-l1", answerText: "A. Yes" }, longHarness.paseo as never, callbacks);
  await actOnAskCard({ action: "answer", agentId: a2.id, cardId: "card-l2", answerText: "A. Yes" }, longHarness.paseo as never, callbacks);
  const norm1 = normalizeHistoryLedgerRecord(recorded[1]!);
  const norm2 = normalizeHistoryLedgerRecord(recorded[2]!);
  assert.notEqual(norm1.projectKey, norm2.projectKey);
});

test("recordResolvedPermissionHistory matches raw-title-keyed native answers even after question prefix normalization", async () => {
  const agent: StubAgent = {
    id: "agent-native-prefix",
    workspaceId: "ws-1",
    title: "Native prefix test",
    cwd: "/repo/test",
    provider: "claude",
    status: "idle",
    archivedAt: null,
    metadata: {},
    entries: [],
  };
  const recorded: HistoryLedgerRecord[] = [];
  const { paseo } = createHarness([agent]);
  const rawInput = {
    questions: [
      {
        question: "1. 选择部署方式？",
        options: [
          { label: "A. 灰度发布" },
          { label: "B. 直接全量" },
        ],
      },
    ],
  };

  const record = await recordResolvedPermissionHistory(
    {
      agent: agent as never,
      requestId: "perm-prefix-1",
      resolution: {
        behavior: "allow",
        updatedInput: {
          ...rawInput,
          answers: {
            "1. 选择部署方式？": "B. 直接全量",
          },
        },
      } as never,
      rawRequest: {
        id: "perm-prefix-1",
        kind: "question",
        name: "AskUserQuestion",
        title: "Question",
        input: rawInput,
      } as never,
    },
    paseo as never,
    { onHistoryRecorded: (r) => recorded.push(r) },
  );

  assert.ok(record);
  assert.equal(record.questions?.[0]?.title, "选择部署方式？");
  assert.equal(record.questions?.[0]?.options[1]?.label, "直接全量");
  assert.deepEqual(record.answers?.["0"], { letters: ["B"], customText: "" });
  assert.equal(record.responseText, "B. 直接全量");
});

test("recordResolvedPermissionHistory distinguishes colliding native option labels and colliding normalized question titles", async () => {
  const agent: StubAgent = {
    id: "agent-native-collide",
    workspaceId: "ws-1",
    title: "Native collision test",
    cwd: "/repo/test",
    provider: "claude",
    status: "idle",
    archivedAt: null,
    metadata: {},
    entries: [],
  };
  const { paseo } = createHarness([agent]);

  // Case 1: two options normalize to the same label ("允许"), user picks B ("B. 允许").
  const dupOptionInput = {
    questions: [
      {
        question: "1. 是否允许？",
        options: [
          { label: "A. 允许", description: "仅此一次" },
          { label: "B. 允许", description: "以后全部" },
        ],
      },
    ],
  };
  const dupOptRecord = await recordResolvedPermissionHistory(
    {
      agent: agent as never,
      requestId: "perm-dup-opt",
      resolution: {
        behavior: "allow",
        updatedInput: {
          ...dupOptionInput,
          answers: { "1. 是否允许？": "B. 允许" },
        },
      } as never,
      rawRequest: {
        id: "perm-dup-opt",
        kind: "question",
        name: "AskUserQuestion",
        title: "Question",
        input: dupOptionInput,
      } as never,
    },
    paseo as never,
  );
  assert.deepEqual(dupOptRecord?.answers?.["0"], { letters: ["B"], customText: "" });

  // Case 1b: multi-select colliding native options ("A. 允许, B. 允许") records both letters.
  const multiDupInput = {
    questions: [
      {
        question: "1. 可多选允许范围？",
        multiSelect: true,
        options: [
          { label: "A. 允许", description: "仅此一次" },
          { label: "B. 允许", description: "以后全部" },
        ],
      },
    ],
  };
  const multiDupRecord = await recordResolvedPermissionHistory(
    {
      agent: agent as never,
      requestId: "perm-dup-opt-multi",
      resolution: {
        behavior: "allow",
        updatedInput: {
          ...multiDupInput,
          answers: { "1. 可多选允许范围？": "A. 允许, B. 允许" },
        },
      } as never,
      rawRequest: {
        id: "perm-dup-opt-multi",
        kind: "question",
        name: "AskUserQuestion",
        title: "Question",
        input: multiDupInput,
      } as never,
    },
    paseo as never,
  );
  assert.deepEqual(multiDupRecord?.answers?.["0"], { letters: ["A", "B"], customText: "" });

  // Case 2: two questions normalize to the same title ("1. 要部署吗？" vs "要部署吗？").
  const dupTitleInput = {
    questions: [
      {
        question: "1. 要部署吗？",
        options: [{ label: "A" }, { label: "B" }],
      },
      {
        question: "要部署吗？",
        options: [{ label: "A" }, { label: "B" }],
      },
    ],
  };
  const dupTitleRecord = await recordResolvedPermissionHistory(
    {
      agent: agent as never,
      requestId: "perm-dup-title",
      resolution: {
        behavior: "allow",
        updatedInput: {
          ...dupTitleInput,
          answers: {
            "1. 要部署吗？": "B",
            "要部署吗？": "A",
          },
        },
      } as never,
      rawRequest: {
        id: "perm-dup-title",
        kind: "question",
        name: "AskUserQuestion",
        title: "Question",
        input: dupTitleInput,
      } as never,
    },
    paseo as never,
  );
  assert.deepEqual(dupTitleRecord?.answers?.["0"], { letters: ["B"], customText: "" });
  assert.deepEqual(dupTitleRecord?.answers?.["1"], { letters: ["A"], customText: "" });
});

test("actOnAskCard allows retrying a failed legacy B. B. submission with the deduplicated B. answer while rejecting different choices", async () => {
  const legacyCard = {
    cardId: "card-legacy-retry",
    createdAt: "2026-12-19T00:00:00.000Z",
    questions: [
      {
        id: "q-1",
        number: 1,
        title: "1. 选择发布方式",
        multiSelect: false,
        allowCustom: true,
        options: [
          { letter: "A", label: "A. 灰度发布", recommended: false },
          { letter: "B", label: "B. 直接全量", recommended: true },
        ],
      },
    ],
    status: "pending",
    submission: "B. B. 直接全量",
    submissionDisplayText: "B. B. 直接全量",
    submissionAnswers: { "q-1": { letters: ["B"], customText: "" } },
  };
  const agent: StubAgent = {
    id: "agent-legacy-retry",
    workspaceId: "ws-1",
    title: "Legacy retry",
    cwd: "/repo/test",
    provider: "claude",
    status: "idle",
    archivedAt: null,
    metadata: {
      [PENDING_CARDS_METADATA_KEY]: [legacyCard],
    },
    entries: [],
  };
  const { paseo, sentMessages } = createHarness([agent]);

  // A genuinely different answer must still be rejected.
  await assert.rejects(
    () =>
      actOnAskCard(
        {
          action: "answer",
          agentId: agent.id,
          cardId: "card-legacy-retry",
          answerText: "A. 灰度发布",
          answers: { "q-1": { letters: ["A"], customText: "" } },
        },
        paseo as never,
      ),
    /已有另一份回复等待确认/,
  );
  assert.equal(sentMessages.length, 0);

  const handle = paseo.agents.ref(agent.id);
  const read = handle.timeline.refetch;
  paseo.agents.ref = () => handle;
  handle.timeline.refetch = async () => { throw new Error("unavailable"); };
  await restorePendingCards(paseo as never);
  await assert.rejects(actOnAskCard({
    action: "answer", agentId: agent.id, cardId: legacyCard.cardId, answerText: "B. 直接全量",
  }, paseo as never), /ASK_INBOX_RECEIPT_UNKNOWN/);
  assert.equal(sentMessages.length, 0);
  handle.timeline.refetch = read;

  // Retrying the same choice with the deduplicated label succeeds and sends the clean text.
  const res = await actOnAskCard(
    {
      action: "answer",
      agentId: agent.id,
      cardId: "card-legacy-retry",
      answerText: "B. 直接全量",
      answers: { "q-1": { letters: ["B"], customText: "" } },
    },
    paseo as never,
  );
  assert.equal(res.status, "answered");
  assert.equal(sentMessages.length, 1);
  assert.equal(sentMessages[0]?.text, "B. 直接全量");
});

test("a lost pre-send metadata acknowledgement and failed rollback cannot permit retry", async () => {
  const ackLost = deliveryHarness("pre-send-rollback-failed");
  const realWrite = ackLost.handle.setMetadata;
  let writeCalls = 0;
  ackLost.handle.setMetadata = async (patch) => {
    writeCalls += 1;
    if (writeCalls === 1) await realWrite(patch);
    throw new Error("metadata connection dropped");
  };
  await assert.rejects(actOnAskCard(ackLost.input, ackLost.paseo as never), /ASK_INBOX_RECEIPT_UNKNOWN/);
  assert.equal(writeCalls, 2);
  assert.equal(ackLost.sentMessages.length, 0);
});

test("uncertain-receipt card blocks replay and unverified dismiss, yet allows verified dismiss and clean reopen", async () => {
  const h = deliveryHarness("dismiss-uncertain");
  const openedAt = (h.agent.metadata[PENDING_CARDS_METADATA_KEY] as Array<{ createdAt: string }>)[0]!.createdAt;
  const realSend = h.handle.send;
  h.handle.send = async () => {
    throw new Error("socket disconnected");
  };
  await assert.rejects(
    actOnAskCard(
      {
        ...h.input,
        openedAt,
        questionFeedback: { q: "skip_next_time" },
        feedbackOpId: "op-uncertain",
      },
      h.paseo as never,
    ),
    /ASK_INBOX_RECEIPT_UNKNOWN/,
  );

  // Direct answer still fails closed (zero silent replay).
  h.handle.send = realSend;
  await assert.rejects(actOnAskCard({ ...h.input, openedAt }, h.paseo as never), /ASK_INBOX_RECEIPT_UNKNOWN/);

  // Dismiss without matching openedAt or via legacy RPC still fails closed.
  await assert.rejects(actOnAskCard({ action: "dismiss", agentId: h.agent.id, cardId: "card" }, h.paseo as never));
  assert.equal((await resolveLegacyCard({ ...h.input, status: "dismissed" }, h.paseo as never)).ok, false);

  // Missing queue API or unreadable queue/timeline still blocks dismiss when timeline has no explicit match.
  const originalQueue = h.handle.queue;
  (h.handle as { queue?: unknown }).queue = undefined;
  await assert.rejects(
    actOnAskCard({ action: "dismiss", agentId: h.agent.id, cardId: "card", openedAt }, h.paseo as never),
    /ASK_INBOX_RECEIPT_UNKNOWN/,
  );
  h.handle.queue = {
    async list() {
      throw new Error("queue offline");
    },
  };
  await assert.rejects(
    actOnAskCard({ action: "dismiss", agentId: h.agent.id, cardId: "card", openedAt }, h.paseo as never),
    /ASK_INBOX_RECEIPT_UNKNOWN/,
  );
  h.handle.queue = originalQueue;

  // Already-settled answered record in settledCards for the same opening must win over dismiss.
  const alreadyAnswered = deliveryHarness("dismiss-already-answered");
  const answeredOpenedAt = (alreadyAnswered.agent.metadata[PENDING_CARDS_METADATA_KEY] as Array<{ createdAt: string }>)[0]!.createdAt;
  (alreadyAnswered.agent.metadata[PENDING_CARDS_METADATA_KEY] as Array<Record<string, unknown>>)[0]!.submissionDisplayText =
    "Continue";
  const settledAnsweredStore = {
    async list() {
      return [
        {
          cardId: "card",
          createdAt: answeredOpenedAt,
          questions: [
            { id: "q", number: 1, title: "Continue?", multiSelect: false, allowCustom: true, options: [] },
          ],
          status: "answered" as const,
          answeredAt: new Date().toISOString(),
          answeredText: "Continue",
        },
      ];
    },
    async openPlaces() {
      return new Map();
    },
    async place() {},
    async record() {
      return { saved: Promise.resolve(true) };
    },
    async remove() {},
  };
  const staleRes = await actOnAskCard(
    { action: "dismiss", agentId: alreadyAnswered.agent.id, cardId: "card", openedAt: answeredOpenedAt },
    alreadyAnswered.paseo as never,
    { settledCards: settledAnsweredStore as never },
  );
  assert.equal(staleRes.status, "stale");
  assert.equal(alreadyAnswered.agent.metadata[DISMISSED_CARDS_METADATA_KEY], undefined);
  assert.equal((alreadyAnswered.agent.metadata[HISTORY_METADATA_KEY] as { action?: string })?.action, "answered");

  // Verified absence across queue & timeline allows clean dismiss and strips stale submission/feedback fields.
  const dismissedRes = await actOnAskCard(
    { action: "dismiss", agentId: h.agent.id, cardId: "card", openedAt },
    h.paseo as never,
  );
  assert.equal(dismissedRes.status, "dismissed");
  assert.equal(h.agent.metadata[PENDING_CARDS_METADATA_KEY], undefined);
  const dismissedRecord = (h.agent.metadata[DISMISSED_CARDS_METADATA_KEY] as Array<Record<string, unknown>>)[0]!;
  assert.equal(dismissedRecord.submissionDisplayText, undefined);
  assert.equal(dismissedRecord.submissionAnswers, undefined);
  assert.equal(dismissedRecord.submissionQuestionFeedback, undefined);
  assert.equal(dismissedRecord.submissionFeedbackOpId, undefined);

  // Explicit reopen succeeds with a fresh opening and allows a single clean answer.
  assert.equal(
    (await actOnAskCard({ action: "reopen", agentId: h.agent.id, cardId: "card" }, h.paseo as never)).status,
    "reopened",
  );
  const reopenedCard = (h.agent.metadata[PENDING_CARDS_METADATA_KEY] as Array<{ reopenedAt?: string }>)[0]!;
  assert.ok(reopenedCard.reopenedAt);
  assert.equal(
    (await actOnAskCard({ ...h.input, openedAt: reopenedCard.reopenedAt }, h.paseo as never)).status,
    "answered",
  );
  assert.equal(h.sentMessages.length, 1);
});

test("reopen upgrades a dismissed card to answered when a late explicit delivery appears, and recovery preserves per-question feedback", async () => {
  const h = deliveryHarness("late-delivery-after-dismiss");
  const openedAt = (h.agent.metadata[PENDING_CARDS_METADATA_KEY] as Array<{ createdAt: string }>)[0]!.createdAt;
  const recordedSettled: Array<{ cardId: string; status: string; answeredText?: string }> = [];
  const removedDismissedHistory: string[] = [];
  const ledgerHistory: HistoryLedgerRecord[] = [];
  const settledStore = {
    async list() {
      return [];
    },
    async openPlaces() {
      return new Map();
    },
    async place() {},
    async record(_agentId: string, cards: ReadonlyArray<{ cardId: string; status: string; answeredText?: string }>) {
      recordedSettled.push(...cards);
      return { saved: Promise.resolve(true) };
    },
    async remove() {},
  };
  const callbacks = {
    settledCards: settledStore as never,
    onHistoryDismissedReopened: (_agentId: string, cardId?: string) => {
      if (cardId) removedDismissedHistory.push(cardId);
    },
    onHistoryRecorded: (record: HistoryLedgerRecord) => {
      ledgerHistory.push(record);
    },
  };

  assert.equal(
    (await actOnAskCard({ action: "dismiss", agentId: h.agent.id, cardId: "card", openedAt }, h.paseo as never, callbacks)).status,
    "dismissed",
  );
  // Late in-flight answer lands in timeline after dismiss.
  h.agent.entries.push({
    seqStart: 1,
    turnId: "t-late",
    timestamp: new Date().toISOString(),
    item: { type: "user_message", text: "Continue", clientMessageId: "ask-inbox:answer:card" },
  });
  const reopenRes = await actOnAskCard(
    { action: "reopen", agentId: h.agent.id, cardId: "card" },
    h.paseo as never,
    callbacks,
  );
  assert.equal(reopenRes.status, "stale");
  assert.equal(h.agent.metadata[DISMISSED_CARDS_METADATA_KEY], undefined);
  assert.equal((h.agent.metadata[HISTORY_METADATA_KEY] as { action?: string })?.action, "answered");
  assert.ok(removedDismissedHistory.includes("card"));
  assert.equal(recordedSettled.at(-1)?.status, "answered");
  assert.equal(recordedSettled.at(-1)?.answeredText, "Continue");
  assert.equal(ledgerHistory.at(-1)?.action, "answered");

  // Automatic restore and legacy resolution both commit saved submissionQuestionFeedback idempotently.
  const fbCalls: string[] = [];
  const fbCallbacks = {
    async setQuestionFeedbackBatch(input: { items: ReadonlyArray<{ questionId: string; opId: string }> }) {
      for (const item of input.items) fbCalls.push(item.opId);
      return {
        ok: true,
        results: input.items.map((item) => ({
          ok: true,
          key: `k:${item.questionId}`,
          questionId: item.questionId,
          feedback: "skip_next_time" as const,
          version: 1,
          updatedAtMs: 1,
        })),
      };
    },
  };
  const restoreH = deliveryHarness("restore-preserves-qfb");
  Object.assign(
    (restoreH.agent.metadata[PENDING_CARDS_METADATA_KEY] as Array<Record<string, unknown>>)[0]!,
    {
      submissionDisplayText: "Continue",
      submissionQuestionFeedback: { q: "skip_next_time" },
      submissionFeedbackOpId: "op-restore-1",
    },
  );
  restoreH.agent.queueItems = [{ id: "ask-inbox:answer:card", text: "Continue", state: "queued" }];
  await restorePendingCards(restoreH.paseo as never, fbCallbacks);
  assert.deepEqual(fbCalls, ["op-restore-1:q"]);
});
