import type { PluginServerContext } from "@getpaseo/plugin/server";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import contribute from "../index.server.ts";
import { ServerMessageOutbox } from "./message-outbox.ts";
import { OWNER_DAEMON_PERMISSIONS } from "./projectless-paseo.ts";
import {
  PENDING_CARDS_METADATA_KEY,
  type AskCardData,
} from "../shared/ask-card.ts";
import type { ChatAnnotationEntry } from "../shared/chat-annotation-record.ts";
import { buildStructuredCardFingerprint } from "../shared/drafts.ts";
import {
  actOnAskCardRpc,
  annotationSessionEventsSub,
  applyAnnotationOpsRpc,
  draftEventsSub,
  historyListRpc,
  inboxSnapshotRpc,
  resolveUncertainOutboxRpc,
  restoreFailedAnnotationsRpc,
  restorePendingCardsRpc,
  retryCardSpinOffRpc,
  retryFailedAnnotationsRpc,
  sendAnnotationsRpc,
  sendTextQuestionRpc,
  setDecisionFeedbackRpc,
  setQuestionFeedbackRpc,
  settledCardEventsSub,
} from "../shared/rpc.ts";
import { HISTORY_METADATA_KEY, READ_AT_METADATA_KEY } from "../shared/types.ts";

interface TimelineRow {
  seqStart: number;
  turnId: string | null;
  timestamp: string;
  item: {
    type: string;
    text: string;
    clientMessageId?: string;
    messageId?: string;
  };
}

interface FakeAgent {
  id: string;
  workspaceId: string | null;
  parentAgentId: string | null;
  provider: string;
  cwd: string;
  title: string;
  background: boolean;
  status: string;
  archivedAt: string | null;
  createdAt: string;
  updatedAt: string;
  lastUserMessageAt: string;
  labels: Record<string, string>;
  pendingPermissions: unknown[];
  metadata: Record<string, unknown>;
}

function makeCard(cardId = "card-cold-1", createdAt = "2026-12-30T08:00:00.000Z"): AskCardData {
  return {
    cardId,
    createdAt,
    summary: `Decision ${cardId}`,
    questions: [
      {
        id: "q-1",
        number: 1,
        title: "Proceed?",
        options: [
          { letter: "A", label: "Yes", recommended: true },
          { letter: "B", label: "No", recommended: false },
        ],
        multiSelect: false,
        allowCustom: true,
      },
    ],
    status: "pending",
  };
}

function makeDraftAnnotation(overrides: Partial<ChatAnnotationEntry> = {}): ChatAnnotationEntry {
  return {
    id: overrides.id ?? "note-1",
    serverId: overrides.serverId ?? "srv_test",
    agentId: overrides.agentId ?? "agent-cold-1",
    messageKey: overrides.messageKey ?? "msg-1",
    messageOrder: overrides.messageOrder ?? 1,
    blockId: overrides.blockId ?? "p-0-abc",
    blockIndex: overrides.blockIndex ?? 0,
    blockKind: overrides.blockKind ?? "paragraph",
    quoteText: overrides.quoteText ?? "Target paragraph",
    fullBlockQuoteText: overrides.fullBlockQuoteText ?? "Target paragraph",
    isPartialQuote: overrides.isPartialQuote ?? false,
    note: overrides.note ?? "Please clarify this.",
    createdAt: overrides.createdAt ?? 1000,
    updatedAt: overrides.updatedAt ?? 1000,
  };
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 2_000): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (await predicate()) return;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  assert.fail("Timed out waiting for asynchronous outbox condition");
}

async function waitForOutbox(home: string, ...states: string[]): Promise<void> {
  const file = join(home, "plugin-data", "paseo-ask-inbox", "message-outbox.json");
  let lastObserved = "<unreadable>";
  const deadline = performance.now() + 2_000;
  while (performance.now() < deadline) {
    try {
      const { entries } = JSON.parse(await readFile(file, "utf8")) as {
        entries: Array<{ id: string; deliveryState: string; projectionState: string; deliveryError?: string }>;
      };
      lastObserved = JSON.stringify(
        entries.map((e) => [e.id, e.deliveryState, e.projectionState, e.deliveryError ?? null]),
      );
      if (
        entries.length === states.length &&
        states.every(
          (state, index) =>
            entries[index]!.deliveryState === state &&
            (state === "queued" || entries[index]!.projectionState === "done"),
        )
      ) {
        return;
      }
    } catch (error) {
      lastObserved = String(error);
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  assert.fail(`Timed out waiting for outbox ${JSON.stringify(states)}; last observed: ${lastObserved}`);
}

function createPluginHarness(options: {
  home: string;
  agents?: FakeAgent[];
  timelines?: Map<string, TimelineRow[]>;
  queues?: Map<string, Array<{ id: string; text: string; state: string }>>;
  queueFails?: Set<string>;
  onRefresh?: (agentId: string) => Promise<void> | void;
  onSetMetadata?: (agentId: string, patch: Record<string, unknown>) => Promise<void> | void;
  onSend?: (
    agentId: string,
    text: string,
    opts?: { messageId?: string; activeTurnBehavior?: string },
  ) => Promise<void>;
}) {
  const agents = new Map<string, FakeAgent>(
    (options.agents ?? []).map((agent) => [agent.id, agent]),
  );
  const timelines = options.timelines ?? new Map<string, TimelineRow[]>();
  const queues = options.queues ?? new Map<string, Array<{ id: string; text: string; state: string }>>();
  const queueFails = options.queueFails ?? new Set<string>();
  const sentMessages: Array<{ agentId: string; text: string; messageId?: string }> = [];
  const notifications: Array<{ key?: string; title?: string; body?: string }> = [];
  const handlers = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown>>();
  const hooks = new Map<string, (payload: unknown, ctx: unknown) => Promise<unknown>>();

  const makeHandle = (id: string) => ({
    id,
    async refresh() {
      if (options.onRefresh) {
        await options.onRefresh(id);
      }
      const agent = agents.get(id);
      if (!agent) return null;
      return { agent, project: { workspaceName: "Work", projectName: "Proj" } };
    },
    async setMetadata(patch: Record<string, unknown>) {
      if (options.onSetMetadata) {
        await options.onSetMetadata(id, patch);
      }
      const agent = agents.get(id);
      if (!agent) throw new Error("Agent not found");
      for (const [k, v] of Object.entries(patch)) {
        if (v === null) delete agent.metadata[k];
        else agent.metadata[k] = v;
      }
    },
    queue: {
      async list() {
        if (queueFails.has(id)) throw new Error("queue unavailable");
        return { held: false, items: queues.get(id) ?? [] };
      },
    },
    timeline: {
      async refetch() {
        const agent = agents.get(id);
        const entries = timelines.get(id) ?? [];
        return {
          error: null,
          epoch: "e1",
          staleCursor: false,
          gap: false,
          agent,
          window: { maxSeq: entries.length },
          startCursor: entries.length > 0 ? { epoch: "e1", seq: 1 } : null,
          endCursor: entries.length > 0 ? { epoch: "e1", seq: entries.length } : null,
          hasOlder: false,
          hasNewer: false,
          entries,
        };
      },
    },
    async send(text: string, sendOpts?: { messageId?: string; activeTurnBehavior?: string }) {
      if (options.onSend) {
        await options.onSend(id, text, sendOpts);
      } else {
        sentMessages.push({ agentId: id, text, messageId: sendOpts?.messageId });
        const rows = timelines.get(id) ?? [];
        rows.push({
          seqStart: rows.length + 1,
          turnId: `t-send-${rows.length + 1}`,
          timestamp: new Date().toISOString(),
          item: {
            type: "user_message",
            text,
            ...(sendOpts?.messageId ? { clientMessageId: sendOpts.messageId } : {}),
          },
        });
        timelines.set(id, rows);
      }
    },
  });

  const paseo = {
    hosts: { list: async () => ({ self: { serverId: "srv_test", label: "Test" } }) },
    workspaces: {
      list: async () => ({
        entries: [{ id: "wks_1", title: "Work" }],
        pageInfo: { hasMore: false },
      }),
      ref: (wsId: string) => ({
        async refresh() {
          return { id: wsId, title: "Work" };
        },
        async setMetadata() {},
      }),
    },
    agents: {
      ref: (id: string) => makeHandle(id),
      list: async () => ({
        entries: [...agents.values()].map((agent) => ({ agent })),
        pageInfo: { hasMore: false },
      }),
    },
  };

  const server: Partial<PluginServerContext> = {
    host: { id: "srv_test", label: "Test" },
    paseo: paseo as never,
    handle(contract, handler) {
      handlers.set(contract.name, handler as (input: unknown, ctx: unknown) => Promise<unknown>);
    },
    addHook(name, handler) {
      hooks.set(name, handler as (payload: unknown, ctx: unknown) => Promise<unknown>);
      return () => hooks.delete(name);
    },
    notifications: {
      async send(payload) {
        notifications.push(payload);
        return { status: "sent", notificationId: payload.key ?? "n1" };
      },
    },
  };

  const stop = contribute(server as PluginServerContext);

  const callRpc = async <T = unknown>(
    name: string,
    input: unknown,
    customPaseo?: unknown,
    extraCtx?: Record<string, unknown>,
  ): Promise<T> => {
    const handler = handlers.get(name);
    assert.ok(handler, `Missing RPC handler: ${name}`);
    return (await handler(input, { paseo: customPaseo ?? paseo, ...extraCtx })) as T;
  };

  const readSettledCards = async (agentId: string): Promise<AskCardData[]> => {
    const cards: AskCardData[] = [];
    const controller = new AbortController();
    const handler = handlers.get(settledCardEventsSub.name)!;
    await handler(
      { agentId },
      {
        paseo,
        signal: controller.signal,
        push: async (event: { kind: string; cards?: AskCardData[]; done?: boolean }) => {
          if (event.kind === "snapshot" && event.cards) {
            cards.push(...event.cards);
            if (event.done) controller.abort();
          }
        },
      },
    );
    return cards;
  };

  const readAnnotations = async (agentId: string): Promise<ChatAnnotationEntry[]> => {
    const entries: ChatAnnotationEntry[] = [];
    const controller = new AbortController();
    const handler = handlers.get(annotationSessionEventsSub.name)!;
    await handler(
      { agentId },
      {
        paseo,
        signal: controller.signal,
        push: async (event: { kind: string; entries?: ChatAnnotationEntry[] }) => {
          if (event.kind === "snapshot" && event.entries) {
            entries.push(...event.entries);
            controller.abort();
          }
        },
      },
    );
    return entries;
  };

  const readDrafts = async (): Promise<Record<string, unknown>> => {
    let drafts: Record<string, unknown> = {};
    const controller = new AbortController();
    const handler = handlers.get(draftEventsSub.name)!;
    await handler(
      {},
      {
        paseo,
        signal: controller.signal,
        push: async (snap: { drafts: Record<string, unknown> }) => {
          drafts = snap.drafts;
          controller.abort();
        },
      },
    );
    return drafts;
  };

  return {
    agents,
    timelines,
    queues,
    sentMessages,
    notifications,
    paseo,
    hooks,
    stop,
    callRpc,
    readSettledCards,
    readAnnotations,
    readDrafts,
  };
}

async function withTempHome<T>(fn: (home: string) => Promise<T>): Promise<T> {
  const previousHome = process.env.PASEO_HOME;
  const home = await mkdtemp(join(tmpdir(), "ask-inbox-outbox-"));
  process.env.PASEO_HOME = home;
  try {
    return await fn(home);
  } finally {
    if (previousHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previousHome;
    await rm(home, { recursive: true, force: true, maxRetries: 3 });
  }
}

function makeFakeAgent(id: string, overrides: Partial<FakeAgent> = {}): FakeAgent {
  return {
    id,
    workspaceId: "wks_1",
    parentAgentId: null,
    provider: "antigravity",
    cwd: "/work",
    title: "Cold Agent",
    background: false,
    status: "closed",
    archivedAt: null,
    createdAt: "2026-12-30T07:00:00.000Z",
    updatedAt: "2026-12-30T08:00:00.000Z",
    lastUserMessageAt: "2026-12-30T07:59:00.000Z",
    labels: {},
    pendingPermissions: [],
    metadata: {},
    ...overrides,
  };
}

test("cold-agent structured ask card answer acknowledges before delivery, shows provisional state, then settles cleanly with feedback", async () => {
  await withTempHome(async (home) => {
    const coldSend = Promise.withResolvers<void>();
    let sendFinished = false;
    const delivered: Array<{ text: string; messageId?: string }> = [];
    const card = makeCard("card-cold-1");
    const agent = makeFakeAgent("agent-cold-1", {
      metadata: { [PENDING_CARDS_METADATA_KEY]: [card] },
    });
    const timelines = new Map<string, TimelineRow[]>([
      [
        agent.id,
        [
          {
            seqStart: 1,
            turnId: "t-ask",
            timestamp: "2026-12-30T08:00:00.000Z",
            item: { type: "assistant_message", text: "Please choose A or B." },
          },
        ],
      ],
    ]);

    const h = createPluginHarness({
      home,
      agents: [agent],
      timelines,
      onSend: async (agentId, text, opts) => {
        await coldSend.promise;
        delivered.push({ text, messageId: opts?.messageId });
        timelines.get(agentId)!.push({
          seqStart: 2,
          turnId: "t-answer",
          timestamp: new Date().toISOString(),
          item: { type: "user_message", text, clientMessageId: opts?.messageId },
        });
        sendFinished = true;
      },
    });

    try {
      const initialSnap = await h.callRpc<{ supportsAsyncOutbox?: boolean }>(inboxSnapshotRpc.name, {
        refresh: true,
      });
      assert.equal(initialSnap.supportsAsyncOutbox, true);

      const res = await h.callRpc<{
        status: string;
        deliveryStatus?: string;
        feedbackStatus?: string;
        attemptId?: string;
        deliveryRevision?: number;
      }>(actOnAskCardRpc.name, {
        action: "answer",
        agentId: agent.id,
        cardId: card.cardId,
        answerText: "A. Yes",
        openedAt: card.createdAt,
        questionFeedback: { "q-1": "skip_next_time" },
        feedbackOpId: "fb-op-1",
        asyncDelivery: true,
      });

      assert.equal(res.status, "answered");
      assert.equal(res.deliveryStatus, "queued");
      assert.equal(res.feedbackStatus, "pending");
      assert.ok(res.attemptId);
      assert.ok((res.deliveryRevision ?? 0) >= 1);
      assert.equal(sendFinished, false);

      // While delivering: provisional settled card shows delivering, concurrent dismiss & feedback toggle are blocked (H1).
      const provisional = await h.readSettledCards(agent.id);
      assert.equal(provisional.length, 1);
      assert.equal(provisional[0]!.deliveryStatus, "delivering");

      await assert.rejects(
        h.callRpc(actOnAskCardRpc.name, {
          action: "dismiss",
          agentId: agent.id,
          cardId: card.cardId,
          openedAt: card.createdAt,
        }),
        /投递中/,
      );

      const fbBlocked = await h.callRpc<{ ok: boolean; error?: string }>(setQuestionFeedbackRpc.name, {
        agentId: agent.id,
        cardId: card.cardId,
        openedAt: card.createdAt,
        items: [{ questionId: "q-1", feedback: "skip_next_time", opId: "op-block" }],
      });
      assert.equal(fbBlocked.ok, false);

      // Idempotent duplicate click returns the same attempt without queuing a second delivery.
      const dup = await h.callRpc<{ status: string; attemptId?: string }>(actOnAskCardRpc.name, {
        action: "answer",
        agentId: agent.id,
        cardId: card.cardId,
        answerText: "A. Yes",
        openedAt: card.createdAt,
        asyncDelivery: true,
      });
      assert.equal(dup.attemptId, res.attemptId);

      // Release cold wake and verify full final settlement.
      coldSend.resolve();
      await waitFor(async () => {
        const cards = await h.readSettledCards(agent.id);
        return (
          cards.length === 1 &&
          cards[0]!.deliveryStatus === undefined &&
          agent.metadata[PENDING_CARDS_METADATA_KEY] === undefined
        );
      });

      await waitForOutbox(home, "delivered");
      assert.equal(delivered.length, 1);
      assert.equal(delivered[0]!.messageId, `ask-inbox:answer:${card.cardId}`);
      assert.equal(agent.metadata[PENDING_CARDS_METADATA_KEY], undefined);
      const history = await h.callRpc<{ entries: Array<{ cardId?: string; questionFeedback?: Record<string, unknown> }> }>(
        historyListRpc.name,
        {},
      );
      assert.equal(history.entries.length, 1);
      assert.equal(history.entries[0]!.cardId, card.cardId);
      assert.ok(history.entries[0]!.questionFeedback?.["q-1"]);
    } finally {
      coldSend.resolve();
      await h.stop();
    }
  });
});

test("rapid burst of Card 1 + Card 2 + Annotation on same cold agent all ACK before delivery and deliver in strict FIFO order", async () => {
  await withTempHome(async (home) => {
    const order: string[] = [];
    const coldStart = Promise.withResolvers<void>();
    const card1 = makeCard("card-fifo-1", "2026-12-30T08:00:00.000Z");
    const card2 = makeCard("card-fifo-2", "2026-12-30T08:00:05.000Z");
    const agent = makeFakeAgent("agent-fifo", {
      metadata: { [PENDING_CARDS_METADATA_KEY]: [card1, card2] },
    });
    const timelines = new Map<string, TimelineRow[]>([
      [
        agent.id,
        [
          {
            seqStart: 1,
            turnId: "t-ask",
            timestamp: "2026-12-30T08:00:00.000Z",
            item: { type: "assistant_message", text: "Two questions." },
          },
        ],
      ],
    ]);

    const h = createPluginHarness({
      home,
      agents: [agent],
      timelines,
      onSend: async (agentId, text, opts) => {
        if (opts?.messageId === "ask-inbox:answer:card-fifo-1") await coldStart.promise;
        order.push(opts?.messageId ?? text);
        timelines.get(agentId)!.push({
          seqStart: timelines.get(agentId)!.length + 1,
          turnId: `t-${order.length}`,
          timestamp: new Date().toISOString(),
          item: { type: "user_message", text, clientMessageId: opts?.messageId },
        });
      },
    });

    try {
      const draftNote = makeDraftAnnotation({ id: "note-fifo", agentId: agent.id });
      await h.callRpc(applyAnnotationOpsRpc.name, {
        agentId: agent.id,
        upserts: [draftNote],
        deletes: [],
      });

      const r1 = await h.callRpc<{ status: string }>(actOnAskCardRpc.name, {
        action: "answer",
        agentId: agent.id,
        cardId: card1.cardId,
        answerText: "A. Yes",
        openedAt: card1.createdAt,
        asyncDelivery: true,
      });
      const r2 = await h.callRpc<{ status: string }>(actOnAskCardRpc.name, {
        action: "answer",
        agentId: agent.id,
        cardId: card2.cardId,
        answerText: "B. No",
        openedAt: card2.createdAt,
        asyncDelivery: true,
      });
      const r3 = await h.callRpc<{ ok: boolean; deliveryStatus: string }>(sendAnnotationsRpc.name, {
        agentId: agent.id,
        messageId: "ask-inbox-note-fifo",
        entries: [draftNote],
        composerText: "Extra composer note",
      });

      assert.equal(r1.status, "answered");
      assert.equal(r2.status, "answered");
      assert.equal(r3.ok, true);

      assert.deepEqual(order, []);
      coldStart.resolve();
      await waitFor(() => order.length === 3);
      assert.deepEqual(order, [
        "ask-inbox:answer:card-fifo-1",
        "ask-inbox:answer:card-fifo-2",
        "ask-inbox-note-fifo",
      ]);

      await waitForOutbox(home, "delivered", "delivered", "delivered");
      // Annotations should clear deliveryStatus once delivered.
      await waitFor(async () => {
        const entries = await h.readAnnotations(agent.id);
        return entries.length === 1 && entries[0]!.deliveryStatus === undefined;
      });
    } finally {
      coldStart.resolve();
      await h.stop();
    }
  });
});

test("inline annotation send deduplicates cross-device claims, settles scheduled reports only on delivery, and supports retry/restore on rejection", async () => {
  await withTempHome(async (home) => {
    let shouldFail = true;
    const firstDelivery = Promise.withResolvers<void>();
    const sentIds: string[] = [];
    const agent = makeFakeAgent("agent-ann-1", {
      labels: { "paseo.schedule-id": "sched-1" },
    });
    const reportReplyIso = "2026-12-30T08:00:00.000Z";
    const timelines = new Map<string, TimelineRow[]>([
      [
        agent.id,
        [
          {
            seqStart: 1,
            turnId: "t-rep",
            timestamp: reportReplyIso,
            item: { type: "assistant_message", text: "Daily digest report" },
          },
        ],
      ],
    ]);

    const h = createPluginHarness({
      home,
      agents: [agent],
      timelines,
      onSend: async (agentId, text, opts) => {
        await firstDelivery.promise;
        if (shouldFail) {
          throw new Error("provider rejected message");
        }
        sentIds.push(opts?.messageId ?? "");
        timelines.get(agentId)!.push({
          seqStart: timelines.get(agentId)!.length + 1,
          turnId: "t-user-ann",
          timestamp: new Date().toISOString(),
          item: { type: "user_message", text, clientMessageId: opts?.messageId },
        });
      },
    });

    try {
      const note = makeDraftAnnotation({ id: "note-a", agentId: agent.id, updatedAt: 5_000 });
      await h.callRpc(applyAnnotationOpsRpc.name, {
        agentId: agent.id,
        upserts: [note],
        deletes: [],
      });

      // Two devices sending identical draft versions simultaneously deduplicate to one outbox entry.
      const [ack1, ack2] = await Promise.all([
        h.callRpc<{ ok: boolean; outboxId: string; deduplicated?: boolean }>(sendAnnotationsRpc.name, {
          agentId: agent.id,
          messageId: "ask-inbox-note-dev1",
          entries: [note],
          composerText: "Follow up on item 1",
          reportTarget: {
            replyAtIso: reportReplyIso,
            reportTitle: "Daily Digest",
            reportText: "Daily digest report",
          },
        }),
        h.callRpc<{ ok: boolean; outboxId: string; deduplicated?: boolean }>(sendAnnotationsRpc.name, {
          agentId: agent.id,
          messageId: "ask-inbox-note-dev2",
          entries: [note],
          composerText: "Follow up on item 1",
          reportTarget: {
            replyAtIso: reportReplyIso,
            reportTitle: "Daily Digest",
            reportText: "Daily digest report",
          },
        }),
      ]);
      assert.equal(ack1.outboxId, ack2.outboxId);
      assert.equal(Boolean(ack1.deduplicated || ack2.deduplicated), true);
      // Report must NOT be marked read before delivery actually lands.
      assert.equal(agent.metadata[READ_AT_METADATA_KEY], undefined);

      firstDelivery.resolve();
      await waitFor(async () => {
        const entries = await h.readAnnotations(agent.id);
        return entries.some((e) => e.deliveryStatus === "failed") && h.notifications.some((n) => n.title?.includes("未送达"));
      });
      const failedEntries = await h.readAnnotations(agent.id);
      assert.equal(failedEntries[0]!.deliveryStatus, "failed");
      assert.match(failedEntries[0]!.deliveryError ?? "", /provider rejected/);
      assert.equal(agent.metadata[READ_AT_METADATA_KEY], undefined);
      assert.ok(h.notifications.some((n) => n.title?.includes("未送达")));

      // Retry after fixing failure -> fresh wire messageId delivers and settles report automatically.
      shouldFail = false;
      const retried = await h.callRpc<{ ok: boolean }>(retryFailedAnnotationsRpc.name, {
        agentId: agent.id,
        outboxId: ack1.outboxId,
      });
      assert.equal(retried.ok, true);

      await waitFor(async () => {
        const entries = await h.readAnnotations(agent.id);
        return entries.length === 1 && entries[0]!.deliveryStatus === undefined && agent.metadata[READ_AT_METADATA_KEY] === reportReplyIso;
      });
      assert.equal(sentIds.length, 1);
      assert.notEqual(sentIds[0], "ask-inbox-note-dev1");
      assert.equal(agent.metadata[READ_AT_METADATA_KEY], reportReplyIso);

      // Second failed batch: test restore-failed mints brand-new draft IDs past tombstones and returns composerText.
      shouldFail = true;
      const note2 = makeDraftAnnotation({ id: "note-b", agentId: agent.id, updatedAt: 9_000, note: "Restore me" });
      await h.callRpc(applyAnnotationOpsRpc.name, {
        agentId: agent.id,
        upserts: [note2],
        deletes: [],
      });
      const ackFail2 = await h.callRpc<{ outboxId: string }>(sendAnnotationsRpc.name, {
        agentId: agent.id,
        messageId: "ask-inbox-note-fail-2",
        entries: [note2],
        composerText: "Keep this composer draft",
      });
      await waitFor(async () => {
        const entries = await h.readAnnotations(agent.id);
        return entries.some((e) => e.outboxId === ackFail2.outboxId && e.deliveryStatus === "failed");
      });

      const restored = await h.callRpc<{
        ok: boolean;
        composerText?: string;
        upserts?: ChatAnnotationEntry[];
      }>(restoreFailedAnnotationsRpc.name, {
        agentId: agent.id,
        outboxId: ackFail2.outboxId,
      });
      assert.equal(restored.ok, true);
      assert.equal(restored.composerText, "Keep this composer draft");
      const afterRestore = await h.readAnnotations(agent.id);
      const restoredDraft = afterRestore.find((e) => e.sentAt === undefined && e.note === "Restore me");
      assert.ok(restoredDraft, "Restored draft must survive tombstones via fresh draft ID");
      assert.notEqual(restoredDraft.id, note2.id);

      // Retrying an already-restored batch is rejected (mutex invariant H4).
      const retryAfterRestore = await h.callRpc<{ ok: boolean }>(retryFailedAnnotationsRpc.name, {
        agentId: agent.id,
        outboxId: ackFail2.outboxId,
      });
      assert.equal(retryAfterRestore.ok, false);
    } finally {
      firstDelivery.resolve();
      await h.stop();
    }
  });
});

test("retrying a rejected annotation rejoins behind an uncertain delivery through reload", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-30T08:01:00Z") });
  await withTempHome(async (home) => {
    const agent = makeFakeAgent("agent-retry");
    const agentId = agent.id;
    const attempts: string[] = [];
    const start = () => createPluginHarness({
      home,
      agents: [agent],
      onSend: async (_, text, options) => {
        attempts.push(text.includes("First batch") ? "first" : "second");
        if (options?.messageId === "ask-inbox-note-first") throw new Error("provider rejected message");
        if (options?.messageId === "ask-inbox-note-second") throw new Error("request timed out");
      },
    });
    let h = start();
    try {
      for (const [id, note] of [["first", "First batch"], ["second", "Second batch"]] as const) {
        const entries = [makeDraftAnnotation({ agentId, id, note })];
        await h.callRpc(applyAnnotationOpsRpc.name, { agentId, upserts: entries, deletes: [] });
        await h.callRpc(sendAnnotationsRpc.name, { agentId, messageId: `ask-inbox-note-${id}`, entries });
        if (id === "first") await waitForOutbox(home, "failed");
      }
      await waitForOutbox(home, "failed", "uncertain");
      const file = join(home, "plugin-data", "paseo-ask-inbox", "message-outbox.json");
      const retry = () => h.callRpc<{ ok: boolean }>(retryFailedAnnotationsRpc.name, {
        agentId, outboxId: "ask-inbox-note-first",
      });
      // A failed durable write must leave the retry available, with no extra send.
      await rename(file, file + ".saved");
      await mkdir(file);
      await assert.rejects(retry(), { code: "EISDIR" });
      await rm(file, { recursive: true });
      await rename(file + ".saved", file);
      const retried = await retry();
      assert.equal(retried.ok, true);
      await waitForOutbox(home, "uncertain", "queued");
      await h.stop();

      // Older workers kept the failed annotation in its original slot on retry.
      const legacy = JSON.parse(await readFile(file, "utf8"));
      legacy.entries.reverse();
      await writeFile(file, JSON.stringify(legacy));
      h = start();
      const recheck = { agentId, outboxId: "ask-inbox-note-second" };
      const unresolved = await h.callRpc<{ deliveryStatus: string }>(resolveUncertainOutboxRpc.name, {
        ...recheck, action: "recheck",
      });
      assert.equal(unresolved.deliveryStatus, "uncertain");
      assert.deepEqual(attempts, ["first", "second"]);
      const result = await h.callRpc<{ ok: boolean }>(resolveUncertainOutboxRpc.name, {
        ...recheck, action: "retry",
      });
      assert.equal(result.ok, true);
      await waitForOutbox(home, "delivered", "delivered");
      assert.deepEqual(attempts, ["first", "second", "second", "first"]);
    } finally {
      await h.stop();
    }
  });
});

test("definite rejection on structured card & text-question rolls back cleanly, restores draft past tombstone, and surfaces failure in snapshot", async () => {
  await withTempHome(async (home) => {
    const card = makeCard("card-fail-1");
    const agentCard = makeFakeAgent("agent-card-fail", {
      metadata: { [PENDING_CARDS_METADATA_KEY]: [card] },
    });
    const textReply = "1. Which option?\nA. First\nB. Second\n\n❓ 待你回复";
    const textAskedIso = "2026-12-30T08:01:00.000Z";
    const agentText = makeFakeAgent("agent-text-fail", {
      updatedAt: textAskedIso,
      lastUserMessageAt: "2026-12-30T07:55:00.000Z",
    });

    const timelines = new Map<string, TimelineRow[]>([
      [
        agentCard.id,
        [
          {
            seqStart: 1,
            turnId: "t-c",
            timestamp: "2026-12-30T08:00:00.000Z",
            item: { type: "assistant_message", text: "Choose one" },
          },
        ],
      ],
      [
        agentText.id,
        [
          {
            seqStart: 1,
            turnId: "t-q",
            timestamp: textAskedIso,
            item: { type: "assistant_message", text: textReply },
          },
        ],
      ],
    ]);

    const h = createPluginHarness({
      home,
      agents: [agentCard, agentText],
      timelines,
      onSend: async () => {
        throw new Error("Quota rejected by provider");
      },
    });

    try {
      const snap0 = await h.callRpc<{ items: Array<{ kind: string; fingerprint: string; askedAt: number }> }>(
        inboxSnapshotRpc.name,
        { refresh: true },
      );
      const textItem = snap0.items.find((i) => i.kind === "text-question")!;
      assert.ok(textItem, "Expected text-question in initial snapshot");

      // Submit structured card with draftPayload -> fast ACK, then verified failure rollback.
      const cardAck = await h.callRpc<{ status: string; deliveryRevision?: number }>(actOnAskCardRpc.name, {
        action: "answer",
        agentId: agentCard.id,
        cardId: card.cardId,
        answerText: "A. Yes",
        openedAt: card.createdAt,
        asyncDelivery: true,
        draftPayload: {
          kind: "question",
          answers: { "q-1": { letters: ["A"], customText: "Keep note", useCustom: false } },
          activeIndex: 0,
          holdBeforeSend: true,
          openedAt: card.createdAt,
        },
      });
      assert.equal(cardAck.status, "answered");

      // Submit text-question with draftPayload -> fast ACK, then verified failure rollback.
      const textAck = await h.callRpc<{ status: string; deliveryStatus?: string; deliveryRevision?: number }>(
        sendTextQuestionRpc.name,
        {
          agentId: agentText.id,
          fingerprint: textItem.fingerprint,
          askedAt: textItem.askedAt,
          replyText: textReply,
          answerText: "A. First",
          draftPayload: {
            kind: "question",
            answers: { "q-1": { letters: ["A"], customText: "Text note", useCustom: false } },
            activeIndex: 0,
            holdBeforeSend: true,
          },
        },
      );
      assert.equal(textAck.status, "sent");
      assert.equal(textAck.deliveryStatus, "queued");

      // Wait for both rollbacks to settle.
      await waitFor(async () => {
        const snap = await h.callRpc<{
          items: Array<{
            kind: string;
            cardData?: AskCardData;
            deliveryError?: string;
            deliveryRevision?: number;
          }>;
        }>(inboxSnapshotRpc.name, { refresh: true });
        const cItem = snap.items.find((i) => i.kind === "structured-question");
        const tItem = snap.items.find((i) => i.kind === "text-question");
        return Boolean(cItem?.cardData?.deliveryError && tItem?.deliveryError);
      });

      const snapAfter = await h.callRpc<{
        items: Array<{
          kind: string;
          cardData?: AskCardData;
          deliveryError?: string;
          deliveryRevision?: number;
        }>;
      }>(inboxSnapshotRpc.name, { refresh: true });
      const rolledCard = snapAfter.items.find((i) => i.kind === "structured-question")!;
      const rolledText = snapAfter.items.find((i) => i.kind === "text-question")!;
      assert.match(rolledCard.cardData?.deliveryError ?? "", /Quota rejected/);
      assert.ok((rolledCard.cardData?.deliveryRevision ?? 0) > (cardAck.deliveryRevision ?? 0));
      assert.match(rolledText.deliveryError ?? "", /Quota rejected/);
      assert.ok((rolledText.deliveryRevision ?? 0) > (textAck.deliveryRevision ?? 0));

      await waitForOutbox(home, "failed", "failed");
      // Provisional settled card was removed, and both drafts were restored!
      assert.equal((await h.readSettledCards(agentCard.id)).length, 0);
      const drafts = await h.readDrafts();
      assert.ok(drafts[buildStructuredCardFingerprint("srv_test", agentCard.id, card.cardId)]);
      assert.ok(drafts[textItem.fingerprint]);
    } finally {
      await h.stop();
    }
  });
});

for (const reload of [false, true]) {
  test(`uncertain timeout blocks the FIFO until retry with equal timestamps${reload ? " across reload" : ""}`, async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-30T08:01:00Z") });
    await withTempHome(async (home) => {
      const sent: string[] = [];
      let failMode: "timeout" | "ok" = "timeout";
      const attempts: string[] = [];
      const card1 = makeCard("card-unc-1", "2026-12-30T08:00:00.000Z");
      const card2 = makeCard("card-unc-2", "2026-12-30T08:00:05.000Z");
      const agent = makeFakeAgent("agent-unc", {
        metadata: { [PENDING_CARDS_METADATA_KEY]: [card1, card2] },
      });
      const timelines = new Map<string, TimelineRow[]>([
        [
          agent.id,
          [
            {
              seqStart: 1,
              turnId: "t-u",
              timestamp: "2026-12-30T08:00:00.000Z",
              item: { type: "assistant_message", text: "Two questions" },
            },
          ],
        ],
      ]);

      const start = () => createPluginHarness({
        home,
        agents: [agent],
        timelines,
        onSend: async (agentId, text, opts) => {
          attempts.push(opts?.messageId ?? "");
          if (failMode === "timeout") {
            throw new Error("request timed out");
          }
          sent.push(opts?.messageId ?? "");
          timelines.get(agentId)!.push({
            seqStart: timelines.get(agentId)!.length + 1,
            turnId: `t-${sent.length}`,
            timestamp: new Date().toISOString(),
            item: { type: "user_message", text, clientMessageId: opts?.messageId },
          });
        },
      });

      let h = start();
      try {
        const ack1 = await h.callRpc<{ attemptId: string }>(actOnAskCardRpc.name, {
          action: "answer",
          agentId: agent.id,
          cardId: card1.cardId,
          answerText: "A. Yes",
          openedAt: card1.createdAt,
          asyncDelivery: true,
        });
        await h.callRpc(actOnAskCardRpc.name, {
          action: "answer",
          agentId: agent.id,
          cardId: card2.cardId,
          answerText: "B. No",
          openedAt: card2.createdAt,
          asyncDelivery: true,
        });

        await waitFor(async () => {
          const settled = await h.readSettledCards(agent.id);
          return settled.some((c) => c.cardId === card1.cardId && c.deliveryStatus === "uncertain");
        });

        await waitForOutbox(home, "uncertain", "queued");
        if (reload) {
          await h.stop();
          h = start();
          const check = await h.callRpc<{ deliveryStatus: string }>(resolveUncertainOutboxRpc.name, {
            agentId: agent.id,
            outboxId: ack1.attemptId,
            action: "recheck",
          });
          assert.equal(check.deliveryStatus, "uncertain");
        }

        // Strict FIFO: card2 MUST NOT have been dispatched while card1 is uncertain.
        assert.deepEqual(attempts, ["ask-inbox:answer:card-unc-1"]);
        assert.deepEqual(sent, []);

        // Explicit user retry after verified absence dispatches card1 then card2 in order!
        failMode = "ok";
        const res = await h.callRpc<{ ok: boolean; deliveryStatus?: string }>(
          resolveUncertainOutboxRpc.name,
          {
            agentId: agent.id,
            outboxId: ack1.attemptId,
            action: "retry",
          },
        );
        assert.equal(res.ok, true);
        assert.equal(res.deliveryStatus, "queued");

        await waitForOutbox(home, "delivered", "delivered");
        assert.equal(attempts.length, 3);
        assert.deepEqual(sent, ["ask-inbox:answer:card-unc-1", "ask-inbox:answer:card-unc-2"]);
      } finally {
        await h.stop();
      }
    });
  });
}

test("crash/reload recovery: resumes queued, never auto-replays delivering when absent (C1), and finishes pending projections (C2)", async () => {
  await withTempHome(async (home) => {
    const outboxPath = join(home, "plugin-data", "paseo-ask-inbox", "message-outbox.json");
    await mkdir(join(home, "plugin-data", "paseo-ask-inbox"), { recursive: true });

    const cardQueued = makeCard("card-rec-queued");
    const cardDeliveringAbsent = makeCard("card-rec-deliv-absent");
    const cardDeliveredPendingProj = makeCard("card-rec-proj");

    const agent1 = makeFakeAgent("agent-rec-1", {
      metadata: { [PENDING_CARDS_METADATA_KEY]: [cardQueued] },
    });
    const agent2 = makeFakeAgent("agent-rec-2", {
      metadata: { [PENDING_CARDS_METADATA_KEY]: [cardDeliveringAbsent] },
    });
    const agent3 = makeFakeAgent("agent-rec-3", {
      metadata: { [PENDING_CARDS_METADATA_KEY]: [cardDeliveredPendingProj] },
    });

    const timelines = new Map<string, TimelineRow[]>([
      [agent1.id, [{ seqStart: 1, turnId: "t1", timestamp: cardQueued.createdAt, item: { type: "assistant_message", text: "Q1" } }]],
      [agent2.id, [{ seqStart: 1, turnId: "t2", timestamp: cardDeliveringAbsent.createdAt, item: { type: "assistant_message", text: "Q2" } }]],
      [
        agent3.id,
        [
          { seqStart: 1, turnId: "t3", timestamp: cardDeliveredPendingProj.createdAt, item: { type: "assistant_message", text: "Q3" } },
          {
            seqStart: 2,
            turnId: "t3-a",
            timestamp: "2026-12-30T08:00:05.000Z",
            item: { type: "user_message", text: "A. Yes", clientMessageId: `ask-inbox:answer:${cardDeliveredPendingProj.cardId}` },
          },
        ],
      ],
    ]);

    await writeFile(
      outboxPath,
      JSON.stringify({
        version: 1,
        nextRevision: 10,
        entries: [
          {
            kind: "structured-card",
            id: "outbox-queued",
            revision: 1,
            agentId: agent1.id,
            workspaceId: "wks_1",
            messageId: `ask-inbox:answer:${cardQueued.cardId}`,
            outgoingText: "A. Yes",
            deliveryState: "queued",
            projectionState: "pending",
            createdAtMs: 1_000,
            updatedAtMs: 1_000,
            cardId: cardQueued.cardId,
            openedAt: cardQueued.createdAt,
            answerText: "A. Yes",
            settledAt: "2026-12-30T08:00:02.000Z",
          },
          {
            kind: "structured-card",
            id: "outbox-deliv-absent",
            revision: 2,
            agentId: agent2.id,
            workspaceId: "wks_1",
            messageId: `ask-inbox:answer:${cardDeliveringAbsent.cardId}`,
            outgoingText: "A. Yes",
            deliveryState: "delivering",
            projectionState: "pending",
            createdAtMs: 1_000,
            updatedAtMs: 1_000,
            sentAtMs: 1_000,
            cardId: cardDeliveringAbsent.cardId,
            openedAt: cardDeliveringAbsent.createdAt,
            answerText: "A. Yes",
            settledAt: "2026-12-30T08:00:02.000Z",
          },
          {
            kind: "structured-card",
            id: "outbox-delivered-proj",
            revision: 3,
            agentId: agent3.id,
            workspaceId: "wks_1",
            messageId: `ask-inbox:answer:${cardDeliveredPendingProj.cardId}`,
            outgoingText: "A. Yes",
            deliveryState: "delivered",
            projectionState: "pending",
            createdAtMs: 1_000,
            updatedAtMs: 1_000,
            deliveredAtMs: 2_000,
            cardId: cardDeliveredPendingProj.cardId,
            openedAt: cardDeliveredPendingProj.createdAt,
            answerText: "A. Yes",
            settledAt: "2026-12-30T08:00:02.000Z",
          },
        ],
      }),
      "utf8",
    );

    const sent: string[] = [];
    const h = createPluginHarness({
      home,
      agents: [agent1, agent2, agent3],
      timelines,
      onSend: async (agentId, text, opts) => {
        sent.push(opts?.messageId ?? "");
        timelines.get(agentId)!.push({
          seqStart: timelines.get(agentId)!.length + 1,
          turnId: "t-resumed",
          timestamp: new Date().toISOString(),
          item: { type: "user_message", text, clientMessageId: opts?.messageId },
        });
      },
    });

    try {
      await waitFor(async () => {
        const raw = JSON.parse(await readFile(outboxPath, "utf8")) as {
          entries: Array<{ id: string; deliveryState: string; projectionState: string }>;
        };
        const q = raw.entries.find((e) => e.id === "outbox-queued");
        const d = raw.entries.find((e) => e.id === "outbox-deliv-absent");
        const p = raw.entries.find((e) => e.id === "outbox-delivered-proj");
        return (
          q?.deliveryState === "delivered" &&
          q.projectionState === "done" &&
          d?.deliveryState === "uncertain" &&
          p?.deliveryState === "delivered" &&
          p.projectionState === "done"
        );
      });

      // ONLY the `queued` entry was dispatched; `delivering` (absent) was NEVER blindly replayed!
      assert.deepEqual(sent, [`ask-inbox:answer:${cardQueued.cardId}`]);
      // Unfinished `delivered` projection completed idempotently!
      assert.equal(agent3.metadata[PENDING_CARDS_METADATA_KEY], undefined);
      assert.ok(agent3.metadata[HISTORY_METADATA_KEY]);
    } finally {
      await h.stop();
    }
  });
});

test("manual archive cancels queued entries without unarchiving, and non-owner scoped caller stays on scoped handle", async () => {
  await withTempHome(async (home) => {
    let releaseFirst!: () => void;
    const ownerSends: string[] = [];
    const scopedSends: string[] = [];

    const card1 = makeCard("card-arch-1", "2026-12-30T08:00:00.000Z");
    const card2 = makeCard("card-arch-2", "2026-12-30T08:00:05.000Z");
    const cardScoped = makeCard("card-scoped-1", "2026-12-30T08:00:10.000Z");
    const agentArch = makeFakeAgent("agent-arch", {
      metadata: { [PENDING_CARDS_METADATA_KEY]: [card1, card2] },
    });
    const agentScoped = makeFakeAgent("agent-scoped", {
      metadata: { [PENDING_CARDS_METADATA_KEY]: [cardScoped] },
    });
    const timelines = new Map<string, TimelineRow[]>([
      [agentArch.id, [{ seqStart: 1, turnId: "t1", timestamp: card1.createdAt, item: { type: "assistant_message", text: "Q" } }]],
      [agentScoped.id, [{ seqStart: 1, turnId: "t2", timestamp: cardScoped.createdAt, item: { type: "assistant_message", text: "Q" } }]],
    ]);

    const h = createPluginHarness({
      home,
      agents: [agentArch, agentScoped],
      timelines,
      onSend: async (_agentId, _text, opts) => {
        ownerSends.push(opts?.messageId ?? "");
        await new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
      },
    });

    try {
      await h.callRpc(actOnAskCardRpc.name, {
        action: "answer",
        agentId: agentArch.id,
        cardId: card1.cardId,
        answerText: "A. Yes",
        openedAt: card1.createdAt,
        asyncDelivery: true,
      });
      await h.callRpc(actOnAskCardRpc.name, {
        action: "answer",
        agentId: agentArch.id,
        cardId: card2.cardId,
        answerText: "B. No",
        openedAt: card2.createdAt,
        asyncDelivery: true,
      });
      // Wait for card1 to begin delivering while card2 remains queued behind it.
      await waitFor(() => ownerSends.length === 1);

      agentArch.archivedAt = new Date().toISOString();
      await h.hooks.get("agent.archive.after")?.({ agent: agentArch }, { paseo: h.paseo });
      releaseFirst?.();
      await waitForOutbox(home, "delivered", "failed");

      // Card 2 must NOT have been sent after manual archive, and agent stays archived.
      assert.deepEqual(ownerSends, [`ask-inbox:answer:${card1.cardId}`]);
      assert.ok(agentArch.archivedAt);

      // Non-owner scoped caller passing a distinct per-call closing ctx.paseo must NOT escalate to servicePaseo
      // (neither for primary outbox nor for spin-off enqueue/kick/restart replay) and must settle synchronously before return.
      const cardWithSpinOff: AskCardData = {
        ...cardScoped,
        spinOffTopic: {
          title: "Restricted followup",
          question: "Investigate recipient bot",
          context: "scoped context",
        },
      };
      agentScoped.metadata[PENDING_CARDS_METADATA_KEY] = [cardWithSpinOff];
      const recipientBot = makeFakeAgent("bot-recipient-only-owner", {
        title: "PrimaryBot",
        metadata: { "personal-assistants.bot-id": "primary" },
      });
      h.agents.set(recipientBot.id, recipientBot);

      const makeClosingScopedPaseo = (allowedIds: ReadonlySet<string>) => {
        let closed = false;
        const guard = () => {
          if (closed) throw new Error("scoped ctx.paseo closed after RPC return");
        };
        const paseo = {
          hosts: {
            list: async () => {
              guard();
              return h.paseo.hosts.list();
            },
            client: async (serverId: string) => {
              guard();
              return h.paseo.hosts.client(serverId);
            },
          },
          agents: {
            list: async (opts?: unknown) => {
              guard();
              const listed = await h.paseo.agents.list(opts as never);
              return {
                ...listed,
                entries: listed.entries.filter((e: { agent: { id: string } }) => allowedIds.has(e.agent.id)),
              };
            },
            ref: (id: string) => {
              const inner = h.paseo.agents.ref(id);
              return {
                id,
                refresh: async () => {
                  guard();
                  if (!allowedIds.has(id)) throw new Error(`forbidden agent ${id}`);
                  return inner.refresh();
                },
                setMetadata: async (patch: Record<string, unknown>) => {
                  guard();
                  if (!allowedIds.has(id)) throw new Error(`forbidden agent ${id}`);
                  return inner.setMetadata(patch);
                },
                send: async (text: string, opts?: { messageId?: string }) => {
                  guard();
                  if (!allowedIds.has(id)) throw new Error(`forbidden agent ${id}`);
                  scopedSends.push(opts?.messageId ?? text);
                  timelines.get(id)!.push({
                    seqStart: timelines.get(id)!.length + 1,
                    turnId: "t-scoped",
                    timestamp: new Date().toISOString(),
                    item: { type: "user_message", text, clientMessageId: opts?.messageId },
                  });
                },
                queue: {
                  list: async () => {
                    guard();
                    return inner.queue.list();
                  },
                },
                timeline: {
                  refetch: async (opts: unknown) => {
                    guard();
                    return inner.timeline.refetch(opts as never);
                  },
                },
              };
            },
          },
        };
        return { paseo, close: () => { closed = true; } };
      };

      const restrictedHandle = makeClosingScopedPaseo(new Set([agentScoped.id]));
      const scopedRes = await h.callRpc<{ status: string; spinOffStatus?: string }>(
        actOnAskCardRpc.name,
        {
          action: "answer",
          agentId: agentScoped.id,
          cardId: cardScoped.cardId,
          answerText: "A. Yes",
          openedAt: cardScoped.createdAt,
          asyncDelivery: true,
          dispatchSpinOff: true,
        },
        restrictedHandle.paseo,
        { account: { id: "guest", service: false, label: "Guest", permissions: ["agents.read", "agents.write"], metadata: {} } },
      );
      restrictedHandle.close();
      assert.equal(scopedRes.status, "answered");
      assert.equal(scopedRes.spinOffStatus, "failed");
      assert.deepEqual(scopedSends, [`ask-inbox:answer:${cardScoped.cardId}`]);
      assert.equal(ownerSends.length, 1);
      // Restricted caller settled synchronously BEFORE RPC return & handle close.
      assert.equal(agentScoped.metadata[PENDING_CARDS_METADATA_KEY] ?? null, null);
      assert.equal(
        (agentScoped.metadata[HISTORY_METADATA_KEY] as { cardId?: string } | undefined)?.cardId,
        cardScoped.cardId,
      );
      const retryDenied = await h.callRpc<{ ok: boolean; status?: string }>(
        retryCardSpinOffRpc.name,
        { agentId: agentScoped.id, cardId: cardScoped.cardId, openedAt: cardScoped.createdAt },
        makeClosingScopedPaseo(new Set([agentScoped.id])).paseo,
        { account: { id: "guest", service: false, label: "Guest", permissions: ["agents.read", "agents.write"], metadata: {} } },
      );
      assert.equal(retryDenied.ok, false);
      // Owner recovery / restart replay MUST NOT dispatch any rejected non-owner spin-off to recipientBot.
      await h.callRpc(restorePendingCardsRpc.name, {}, h.paseo);
      assert.equal(ownerSends.length, 1);

      // Verified owner with a distinct per-call ctx.paseo (Paseo v0.23.3 openScopedPaseo) MUST still use async outbox.
      const cardOwnerScoped = makeCard("card-owner-scoped-1", "2026-12-30T08:00:20.000Z");
      const agentOwnerScoped = makeFakeAgent("agent-owner-scoped", {
        metadata: { [PENDING_CARDS_METADATA_KEY]: [cardOwnerScoped] },
      });
      h.agents.set(agentOwnerScoped.id, agentOwnerScoped);
      timelines.set(agentOwnerScoped.id, [
        { seqStart: 1, turnId: "t3", timestamp: cardOwnerScoped.createdAt, item: { type: "assistant_message", text: "Q" } },
      ]);
      const ownerAccount = {
        id: "owner",
        service: false,
        label: "Owner",
        permissions: [...OWNER_DAEMON_PERMISSIONS],
        metadata: {},
      };
      const ownerAsyncHandle = makeClosingScopedPaseo(new Set([agentOwnerScoped.id]));
      const ownerScopedRes = await h.callRpc<{ status: string; deliveryStatus?: string }>(
        actOnAskCardRpc.name,
        {
          action: "answer",
          agentId: agentOwnerScoped.id,
          cardId: cardOwnerScoped.cardId,
          answerText: "A. Yes",
          openedAt: cardOwnerScoped.createdAt,
          asyncDelivery: true,
        },
        ownerAsyncHandle.paseo,
        { account: ownerAccount },
      );
      ownerAsyncHandle.close();
      assert.equal(ownerScopedRes.status, "answered");
      assert.equal(ownerScopedRes.deliveryStatus, "queued");
      await waitFor(() => ownerSends.includes(`ask-inbox:answer:${cardOwnerScoped.cardId}`));
      releaseFirst?.();
      assert.deepEqual(scopedSends, [`ask-inbox:answer:${cardScoped.cardId}`]);

      // Owner synchronous answer (no asyncDelivery) MUST settle post-return via persistent server.paseo
      // even after Paseo v0.23.3 closes the per-call ctx.paseo immediately upon RPC return.
      const cardOwnerSync = makeCard("card-owner-sync-1", "2026-12-30T08:00:30.000Z");
      const agentOwnerSync = makeFakeAgent("agent-owner-sync", {
        status: "running",
        metadata: { [PENDING_CARDS_METADATA_KEY]: [cardOwnerSync] },
      });
      h.agents.set(agentOwnerSync.id, agentOwnerSync);
      timelines.set(agentOwnerSync.id, [
        { seqStart: 1, turnId: "t4", timestamp: cardOwnerSync.createdAt, item: { type: "assistant_message", text: "Q" } },
      ]);
      const ownerSyncHandle = makeClosingScopedPaseo(new Set([agentOwnerSync.id]));
      const ownerSyncRes = await h.callRpc<{ status: string }>(
        actOnAskCardRpc.name,
        {
          action: "answer",
          agentId: agentOwnerSync.id,
          cardId: cardOwnerSync.cardId,
          answerText: "B. No",
          openedAt: cardOwnerSync.createdAt,
        },
        ownerSyncHandle.paseo,
        { account: ownerAccount },
      );
      ownerSyncHandle.close();
      assert.equal(ownerSyncRes.status, "answered");
      await waitFor(
        () =>
          agentOwnerSync.metadata[PENDING_CARDS_METADATA_KEY] == null &&
          (agentOwnerSync.metadata[HISTORY_METADATA_KEY] as { cardId?: string } | undefined)?.cardId ===
            cardOwnerSync.cardId,
      );
    } finally {
      releaseFirst?.();
      await h.stop();
    }
  });
});

test("E01: dispose() flushes all previously accepted persist() writes before resolving while rejecting post-dispose enqueues", async () => {
  await withTempHome(async (home) => {
    const filePath = join(home, "plugin-data", "paseo-ask-inbox", "message-outbox.json");

    // Failure-path repro: outbox is loaded; enqueue card-A and card-B concurrently and call dispose()
    // while card-A's writeAtomicDurable is in flight and card-B's persist() is queued behind it.
    // Every resolved ACK MUST land durably on disk before dispose() resolves.
    let enteredPersistCount = 0;
    const bothQueuedPersist = Promise.withResolvers<void>();
    const outbox = new ServerMessageOutbox({
      filePath,
      handlers: {
        isWorkspaceArchiving: () => {
          enteredPersistCount += 1;
          if (enteredPersistCount === 2) {
            queueMicrotask(() => bothQueuedPersist.resolve());
          }
          return false;
        },
        onDelivered: async () => {},
        onFailed: async () => {},
        onUncertain: async () => {},
      },
    });
    await outbox.ensureLoaded();
    const pA = outbox.enqueueStructuredCard({
      agentId: "agent-dispose-a",
      workspaceId: "wks_1",
      cardId: "card-A",
      openedAt: "2026-12-30T08:00:00.000Z",
      messageId: "ask-inbox:answer:card-A",
      outgoingText: "A. Yes",
      answerText: "A. Yes",
      settledAt: "2026-12-30T08:00:01.000Z",
    });
    const pB = outbox.enqueueStructuredCard({
      agentId: "agent-dispose-b",
      workspaceId: "wks_1",
      cardId: "card-B",
      openedAt: "2026-12-30T08:00:00.000Z",
      messageId: "ask-inbox:answer:card-B",
      outgoingText: "B. No",
      answerText: "B. No",
      settledAt: "2026-12-30T08:00:02.000Z",
    });
    await bothQueuedPersist.promise;
    const disposePromise = outbox.dispose();

    const [resA, resB] = await Promise.allSettled([pA, pB]);
    await disposePromise;

    assert.equal(resA.status, "fulfilled", "card-A accepted before dispose must resolve");
    assert.equal(resB.status, "fulfilled", "card-B accepted before dispose must resolve");
    const raw = JSON.parse(await readFile(filePath, "utf8")) as {
      entries: Array<{ cardId?: string }>;
    };
    assert.deepEqual(
      raw.entries.map((e) => e.cardId).sort(),
      ["card-A", "card-B"],
      "Every ACKed entry queued before dispose() must be durably persisted on disk",
    );

    // Post-dispose enqueue control: MUST reject and not write.
    await assert.rejects(
      outbox.enqueueStructuredCard({
        agentId: "agent-dispose-c",
        workspaceId: "wks_1",
        cardId: "card-C",
        openedAt: "2026-12-30T08:00:00.000Z",
        messageId: "ask-inbox:answer:card-C",
        outgoingText: "C. Later",
        answerText: "C. Later",
        settledAt: "2026-12-30T08:00:03.000Z",
      }),
    );

    // Normal non-dispose control: parallel enqueues persist cleanly.
    const ctrlPath = join(home, "plugin-data", "paseo-ask-inbox", "message-outbox-ctrl.json");
    const ctrl = new ServerMessageOutbox({
      filePath: ctrlPath,
      handlers: {
        onDelivered: async () => {},
        onFailed: async () => {},
        onUncertain: async () => {},
      },
    });
    await Promise.all([
      ctrl.enqueueStructuredCard({
        agentId: "agent-ctrl-a",
        workspaceId: "wks_1",
        cardId: "card-A",
        openedAt: "2026-12-30T08:00:00.000Z",
        messageId: "ask-inbox:answer:card-A",
        outgoingText: "A. Yes",
        answerText: "A. Yes",
        settledAt: "2026-12-30T08:00:01.000Z",
      }),
      ctrl.enqueueStructuredCard({
        agentId: "agent-ctrl-b",
        workspaceId: "wks_1",
        cardId: "card-B",
        openedAt: "2026-12-30T08:00:00.000Z",
        messageId: "ask-inbox:answer:card-B",
        outgoingText: "B. No",
        answerText: "B. No",
        settledAt: "2026-12-30T08:00:02.000Z",
      }),
    ]);
    await ctrl.dispose();
    const ctrlRaw = JSON.parse(await readFile(ctrlPath, "utf8")) as {
      entries: Array<{ cardId?: string }>;
    };
    assert.deepEqual(
      ctrlRaw.entries.map((e) => e.cardId).sort(),
      ["card-A", "card-B"],
    );

    // Large legal 16×8k annotation batch exceeds the old 128k cap yet persists & reloads intact;
    // a single corrupt entry on disk must never discard its healthy sibling on reload.
    const largePath = join(home, "plugin-data", "paseo-ask-inbox", "message-outbox-large.json");
    const largeOutbox = new ServerMessageOutbox({
      filePath: largePath,
      handlers: { onDelivered: async () => {}, onFailed: async () => {}, onUncertain: async () => {} },
    });
    const bigDrafts = Array.from({ length: 16 }, (_, idx) =>
      makeDraftAnnotation({
        id: `big-${idx}`,
        agentId: "agent-large",
        note: "x".repeat(8_000),
      }),
    );
    await largeOutbox.enqueueAnnotation({
      agentId: "agent-large",
      workspaceId: "wks_1",
      messageId: "msg-large-16",
      outgoingText: bigDrafts.map((d) => d.note).join("\n"),
      sourceDrafts: bigDrafts,
      sentIds: bigDrafts.map((_, idx) => `sent-msg-large-16-${idx}`),
      sentAt: 1000,
      mergedComposerText: "",
    });
    await largeOutbox.dispose();

    const parsedLarge = JSON.parse(await readFile(largePath, "utf8")) as {
      version: 1;
      nextRevision: number;
      entries: unknown[];
    };
    const reloadedClean = new ServerMessageOutbox({
      filePath: largePath,
      handlers: { onDelivered: async () => {}, onFailed: async () => {}, onUncertain: async () => {} },
    });
    await reloadedClean.ensureLoaded();
    assert.equal(reloadedClean.getEntryForTests("msg-large-16")?.deliveryState, "queued");
    assert.equal((await reloadedClean.getActiveBlockerState()).readable, true);
    await reloadedClean.dispose();

    // Inject one corrupt sibling and verify the healthy 16×8k entry still loads while readable fails closed.
    parsedLarge.entries.push({ kind: "annotation", id: "broken-entry" });
    await writeFile(largePath, JSON.stringify(parsedLarge), "utf8");
    const reloadedPartial = new ServerMessageOutbox({
      filePath: largePath,
      handlers: { onDelivered: async () => {}, onFailed: async () => {}, onUncertain: async () => {} },
    });
    await reloadedPartial.ensureLoaded();
    assert.equal(reloadedPartial.getEntryForTests("msg-large-16")?.deliveryState, "queued");
    assert.equal((await reloadedPartial.getActiveBlockerState()).readable, false);
    await reloadedPartial.dispose();
  });
});

test("E02: abandoning an uncertain annotation still allows both retryFailedAnnotationsRpc and restoreFailedAnnotationsRpc", async () => {
  await withTempHome(async (home) => {
    let mode: "timeout" | "ok" = "timeout";
    const sentIds: string[] = [];
    const agent = makeFakeAgent("agent-e02");
    const timelines = new Map<string, TimelineRow[]>([[agent.id, []]]);
    const queues = new Map<string, Array<{ id: string; text: string; state: string }>>();
    const queueFails = new Set<string>();
    const h = createPluginHarness({
      home,
      agents: [agent],
      timelines,
      queues,
      queueFails,
      onSend: async (agentId, text, opts) => {
        if (mode === "timeout") throw new Error("request timed out");
        sentIds.push(opts?.messageId ?? "");
        timelines.get(agentId)!.push({
          seqStart: timelines.get(agentId)!.length + 1,
          turnId: `t-${sentIds.length}`,
          timestamp: new Date().toISOString(),
          item: { type: "user_message", text, clientMessageId: opts?.messageId },
        });
      },
    });

    try {
      // Batch 1: uncertain -> abandon -> retry verifies receipt absent then delivers with fresh messageId.
      const note1 = makeDraftAnnotation({ id: "note-e02-1", agentId: agent.id, note: "Retry abandoned" });
      await h.callRpc(applyAnnotationOpsRpc.name, { agentId: agent.id, upserts: [note1], deletes: [] });
      const ack1 = await h.callRpc<{ outboxId: string }>(sendAnnotationsRpc.name, {
        agentId: agent.id,
        messageId: "ask-inbox-note-e02-1",
        entries: [note1],
      });
      await waitForOutbox(home, "uncertain");

      const abandoned1 = await h.callRpc<{ ok: boolean; deliveryStatus?: string }>(
        resolveUncertainOutboxRpc.name,
        { agentId: agent.id, outboxId: ack1.outboxId, action: "abandon" },
      );
      assert.equal(abandoned1.ok, true);
      assert.equal(abandoned1.deliveryStatus, "abandoned");

      // Unreadable queue MUST block resend of an abandoned batch so we never duplicate an unverified send.
      queueFails.add(agent.id);
      const blockedUnknown = await h.callRpc<{ ok: boolean; error?: string }>(
        retryFailedAnnotationsRpc.name,
        { agentId: agent.id, outboxId: ack1.outboxId },
      );
      assert.equal(blockedUnknown.ok, false);
      assert.equal(sentIds.length, 0);
      queueFails.delete(agent.id);

      mode = "ok";
      const retried = await h.callRpc<{ ok: boolean; error?: string }>(
        retryFailedAnnotationsRpc.name,
        { agentId: agent.id, outboxId: ack1.outboxId },
      );
      assert.equal(retried.ok, true, retried.error);
      await waitForOutbox(home, "delivered");
      assert.equal(sentIds.length, 1);
      assert.notEqual(sentIds[0], "ask-inbox-note-e02-1");

      // Batch 1b: if the original abandoned message later surfaces in host queue, retry settles as delivered with zero resend.
      mode = "timeout";
      const note1b = makeDraftAnnotation({ id: "note-e02-1b", agentId: agent.id, note: "Queued later" });
      await h.callRpc(applyAnnotationOpsRpc.name, { agentId: agent.id, upserts: [note1b], deletes: [] });
      const ack1b = await h.callRpc<{ outboxId: string }>(sendAnnotationsRpc.name, {
        agentId: agent.id,
        messageId: "ask-inbox-note-e02-1b",
        entries: [note1b],
      });
      await waitForOutbox(home, "delivered", "uncertain");
      await h.callRpc(resolveUncertainOutboxRpc.name, {
        agentId: agent.id,
        outboxId: ack1b.outboxId,
        action: "abandon",
      });
      queues.set(agent.id, [{ id: "ask-inbox-note-e02-1b", text: "Queued later", state: "queued" }]);
      mode = "ok";
      const settledPresent = await h.callRpc<{ ok: boolean; deliveryStatus?: string }>(
        retryFailedAnnotationsRpc.name,
        { agentId: agent.id, outboxId: ack1b.outboxId },
      );
      assert.equal(settledPresent.ok, true);
      assert.equal(settledPresent.deliveryStatus, "delivered");
      assert.equal(sentIds.length, 1, "Must settle to delivered without sending a duplicate message");
      queues.delete(agent.id);

      // Batch 2: uncertain -> abandon -> restore mints fresh draft and preserves composerText.
      mode = "timeout";
      const note2 = makeDraftAnnotation({ id: "note-e02-2", agentId: agent.id, note: "Restore abandoned" });
      await h.callRpc(applyAnnotationOpsRpc.name, { agentId: agent.id, upserts: [note2], deletes: [] });
      const ack2 = await h.callRpc<{ outboxId: string }>(sendAnnotationsRpc.name, {
        agentId: agent.id,
        messageId: "ask-inbox-note-e02-2",
        entries: [note2],
        composerText: "Saved composer context",
      });
      await waitForOutbox(home, "delivered", "delivered", "uncertain");

      await h.callRpc(resolveUncertainOutboxRpc.name, {
        agentId: agent.id,
        outboxId: ack2.outboxId,
        action: "abandon",
      });

      const restored = await h.callRpc<{
        ok: boolean;
        upserts?: ChatAnnotationEntry[];
        composerText?: string;
        error?: string;
      }>(restoreFailedAnnotationsRpc.name, {
        agentId: agent.id,
        outboxId: ack2.outboxId,
      });
      assert.equal(restored.ok, true, restored.error);
      assert.equal(restored.upserts?.length, 1);
      assert.equal(restored.composerText, "Saved composer context");

      // Control: restoring an already-restored batch is rejected.
      const secondRestore = await h.callRpc<{ ok: boolean }>(restoreFailedAnnotationsRpc.name, {
        agentId: agent.id,
        outboxId: ack2.outboxId,
      });
      assert.equal(secondRestore.ok, false);
    } finally {
      await h.stop();
    }

    // Abandoned annotations stay recoverable past the 7-day terminal pruning window until handled.
    let nowMs = 10_000;
    const retainPath = join(home, "plugin-data", "paseo-ask-inbox", "message-outbox-retain.json");
    await writeFile(
      retainPath,
      JSON.stringify({
        version: 1,
        nextRevision: 3,
        entries: [
          {
            kind: "annotation",
            id: "msg-old-abandoned",
            revision: 1,
            agentId: "agent-retain",
            workspaceId: "wks_1",
            messageId: "msg-old-abandoned",
            outgoingText: "Old note",
            deliveryState: "abandoned",
            projectionState: "done",
            deliveryError: "abandoned",
            deliveryFailedAt: "2026-12-20T00:00:00.000Z",
            createdAtMs: 1_000,
            updatedAtMs: 1_000,
            sourceDrafts: [makeDraftAnnotation({ id: "old-n1", agentId: "agent-retain" })],
            sentIds: ["sent-msg-old-abandoned-0"],
            sentAt: 1_000,
            mergedComposerText: "",
          },
        ],
      }),
      "utf8",
    );
    const retainOutbox = new ServerMessageOutbox({
      filePath: retainPath,
      now: () => nowMs,
      handlers: { onDelivered: async () => {}, onFailed: async () => {}, onUncertain: async () => {} },
    });
    nowMs += 8 * 24 * 60 * 60 * 1000;
    await retainOutbox.enqueueStructuredCard({
      agentId: "agent-unrelated",
      workspaceId: "wks_1",
      cardId: "card-trigger-prune",
      openedAt: "2026-12-30T08:00:00.000Z",
      messageId: "ask-inbox:answer:card-trigger-prune",
      outgoingText: "A. Yes",
      answerText: "A. Yes",
      settledAt: "2026-12-30T08:00:01.000Z",
    });
    assert.equal(retainOutbox.getEntryForTests("msg-old-abandoned")?.deliveryState, "abandoned");
    await retainOutbox.dispose();
  });
});

test("E03: reconcileAgent serializes with restoreFailedAnnotation (no duplicate drafts) and re-checks revision before overwriting abandoned entries", async () => {
  await withTempHome(async (home) => {
    const filePath = join(home, "plugin-data", "paseo-ask-inbox", "message-outbox.json");
    await mkdir(join(home, "plugin-data", "paseo-ask-inbox"), { recursive: true });

    // Part A: concurrent reconcileAgent during in-flight onAnnotationRestored must invoke restore ONCE.
    const restoreStarted = Promise.withResolvers<void>();
    const releaseRestore = Promise.withResolvers<void>();
    let restoreCalls = 0;
    const outboxA = new ServerMessageOutbox({
      filePath,
      handlers: {
        onDelivered: async () => {},
        onFailed: async () => {},
        onUncertain: async () => {},
        onAnnotationRestored: async () => {
          restoreCalls += 1;
          restoreStarted.resolve();
          await releaseRestore.promise;
          return { upserts: [], deletes: [] };
        },
      },
    });
    const fakePaseo = {
      agents: {
        ref: (id: string) => ({
          id,
          queue: { list: async () => ({ held: false, items: [] }) },
          timeline: {
            refetch: async () => ({
              error: null,
              epoch: "e1",
              staleCursor: false,
              gap: false,
              agent: { id },
              entries: [],
              hasOlder: false,
              startCursor: null,
            }),
          },
        }),
      },
    } as never;

    await writeFile(
      filePath,
      JSON.stringify({
        version: 1,
        nextRevision: 5,
        entries: [
          {
            kind: "annotation",
            id: "msg-e03-restore",
            revision: 2,
            agentId: "agent-e03-a",
            workspaceId: "wks_1",
            messageId: "msg-e03-restore",
            outgoingText: "Note text",
            deliveryState: "failed",
            projectionState: "done",
            deliveryError: "rejected",
            deliveryFailedAt: "2026-12-30T08:00:00.000Z",
            createdAtMs: 1000,
            updatedAtMs: 1000,
            sourceDrafts: [makeDraftAnnotation({ id: "n1", agentId: "agent-e03-a" })],
            sentIds: ["sent-msg-e03-restore-0"],
            sentAt: 1000,
            mergedComposerText: "",
          },
        ],
      }),
      "utf8",
    );

    const restorePromise = outboxA.restoreFailedAnnotation("agent-e03-a", "msg-e03-restore", fakePaseo);
    await restoreStarted.promise;
    const reconcileDuringRestore = outboxA.reconcileAgent("agent-e03-a", fakePaseo);
    await new Promise<void>((resolve) => setImmediate(resolve));
    releaseRestore.resolve();
    const [restoredRes] = await Promise.all([restorePromise, reconcileDuringRestore]);
    assert.equal(restoredRes.ok, true);
    assert.equal(restoreCalls, 1, "Concurrent reconcileAgent must never duplicate onAnnotationRestored");
    await outboxA.dispose();

    // Part B: concurrent resolveUncertain("abandon") while reconcileAgent awaits verifyMessageReceipt
    // must NOT be overwritten back to "uncertain".
    const filePathB = join(home, "plugin-data", "paseo-ask-inbox", "message-outbox-b.json");
    const firstReceiptStarted = Promise.withResolvers<void>();
    const releaseFirstReceipt = Promise.withResolvers<void>();
    let receiptCalls = 0;
    await writeFile(
      filePathB,
      JSON.stringify({
        version: 1,
        nextRevision: 5,
        entries: [
          {
            kind: "annotation",
            id: "msg-e03-abandon",
            revision: 3,
            agentId: "agent-e03-b",
            workspaceId: "wks_1",
            messageId: "msg-e03-abandon",
            outgoingText: "Note text",
            deliveryState: "delivering",
            projectionState: "pending",
            createdAtMs: 1000,
            updatedAtMs: 1000,
            sentAtMs: 1000,
            sourceDrafts: [makeDraftAnnotation({ id: "n2", agentId: "agent-e03-b" })],
            sentIds: ["sent-msg-e03-abandon-0"],
            sentAt: 1000,
            mergedComposerText: "",
          },
          {
            kind: "annotation",
            id: "msg-e03-ctrl",
            revision: 4,
            agentId: "agent-e03-ctrl",
            workspaceId: "wks_1",
            messageId: "msg-e03-ctrl",
            outgoingText: "Control note",
            deliveryState: "delivering",
            projectionState: "pending",
            createdAtMs: 1000,
            updatedAtMs: 1000,
            sentAtMs: 1000,
            sourceDrafts: [makeDraftAnnotation({ id: "n3", agentId: "agent-e03-ctrl" })],
            sentIds: ["sent-msg-e03-ctrl-0"],
            sentAt: 1000,
            mergedComposerText: "",
          },
        ],
      }),
      "utf8",
    );

    const outboxB = new ServerMessageOutbox({
      filePath: filePathB,
      handlers: {
        onDelivered: async () => {},
        onFailed: async () => {},
        onUncertain: async () => {},
        onAbandoned: async () => {},
      },
    });
    const slowReceiptPaseo = {
      agents: {
        ref: (id: string) => ({
          id,
          queue: {
            list: async () => {
              if (id === "agent-e03-b" && receiptCalls === 0) {
                receiptCalls += 1;
                firstReceiptStarted.resolve();
                await releaseFirstReceipt.promise;
              }
              return { held: false, items: [] };
            },
          },
          timeline: {
            refetch: async () => ({
              error: null,
              epoch: "e1",
              staleCursor: false,
              gap: false,
              agent: { id },
              entries: [],
              hasOlder: false,
              startCursor: null,
            }),
          },
        }),
      },
    } as never;

    // Start reconcileAgent on delivering entry -> pauses inside verifyMessageReceipt.
    const recB = outboxB.reconcileAgent("agent-e03-b", slowReceiptPaseo);
    await firstReceiptStarted.promise;
    // Simulate another transition (e.g. recover/uncertain -> user abandon) advancing the entry before reconcile returns.
    const entryBefore = outboxB.getEntryForTests("msg-e03-abandon")!;
    assert.equal(entryBefore.deliveryState, "delivering");
    // Transition to uncertain via a second direct check or set state, then abandon:
    const recRace = outboxB.reconcileAgent("agent-e03-b", {
      agents: {
        ref: (id: string) => ({
          id,
          queue: { list: async () => ({ held: false, items: [] }) },
          timeline: {
            refetch: async () => ({
              error: null,
              epoch: "e1",
              staleCursor: false,
              gap: false,
              agent: { id },
              entries: [],
              hasOlder: false,
              startCursor: null,
            }),
          },
        }),
      },
    } as never);
    await recRace;
    const abandonRes = await outboxB.resolveUncertain("agent-e03-b", "msg-e03-abandon", "abandon", fakePaseo);
    assert.equal(abandonRes.ok, true);
    assert.equal(abandonRes.deliveryStatus, "abandoned");

    // Now let the first slow verifyMessageReceipt finish -> MUST NOT roll "abandoned" back to "uncertain".
    releaseFirstReceipt.resolve();
    await recB;
    assert.equal(outboxB.getEntryForTests("msg-e03-abandon")?.deliveryState, "abandoned");

    // Normal control: unaffected orphaned delivering entry transitions cleanly to uncertain.
    await outboxB.reconcileAgent("agent-e03-ctrl", fakePaseo);
    assert.equal(outboxB.getEntryForTests("msg-e03-ctrl")?.deliveryState, "uncertain");
    await outboxB.dispose();

    // Part C: crash/reload with restored/pending replays deterministically (single draft, respects user edits).
    await withTempHome(async (replayHome) => {
      const replayAgent = makeFakeAgent("agent-e03-replay");
      const replayTimelines = new Map<string, TimelineRow[]>([[replayAgent.id, []]]);
      const hReplay1 = createPluginHarness({
        home: replayHome,
        agents: [replayAgent],
        timelines: replayTimelines,
        onSend: async () => {
          throw new Error("provider rejected");
        },
      });
      let restoredDraft!: ChatAnnotationEntry;
      try {
        const noteReplay = makeDraftAnnotation({ id: "note-replay", agentId: replayAgent.id, note: "Original note" });
        await hReplay1.callRpc(applyAnnotationOpsRpc.name, {
          agentId: replayAgent.id,
          upserts: [noteReplay],
          deletes: [],
        });
        await hReplay1.callRpc(sendAnnotationsRpc.name, {
          agentId: replayAgent.id,
          messageId: "msg-e03-replay",
          entries: [noteReplay],
        });
        await waitForOutbox(replayHome, "failed");
        const r1 = await hReplay1.callRpc<{ ok: boolean; upserts?: ChatAnnotationEntry[] }>(
          restoreFailedAnnotationsRpc.name,
          { agentId: replayAgent.id, outboxId: "msg-e03-replay" },
        );
        assert.equal(r1.ok, true);
        restoredDraft = r1.upserts![0]!;
        // User edits the restored draft before simulated crash left projectionState: "pending".
        await hReplay1.callRpc(applyAnnotationOpsRpc.name, {
          agentId: replayAgent.id,
          upserts: [{ ...restoredDraft, note: "User edited", updatedAt: restoredDraft.updatedAt + 10 }],
          deletes: [],
        });
      } finally {
        await hReplay1.stop();
      }

      const replayOutboxPath = join(replayHome, "plugin-data", "paseo-ask-inbox", "message-outbox.json");
      const replayDisk = JSON.parse(await readFile(replayOutboxPath, "utf8")) as {
        entries: Array<{ id: string; projectionState: string; updatedAtMs: number }>;
      };
      // Match the true pre-crash outbox record: completing `r1` advanced `updatedAtMs` when setting
      // `projectionState: "done"`, whereas a crash mid-projection preserves the restore transition timestamp.
      replayDisk.entries[0]!.projectionState = "pending";
      replayDisk.entries[0]!.updatedAtMs = restoredDraft.updatedAt;
      await writeFile(replayOutboxPath, JSON.stringify(replayDisk), "utf8");

      const hReplay2 = createPluginHarness({
        home: replayHome,
        agents: [replayAgent],
        timelines: replayTimelines,
      });
      try {
        await waitForOutbox(replayHome, "restored");
        const draftsAfterReload = (await hReplay2.readAnnotations(replayAgent.id)).filter(
          (e) => e.sentAt === undefined,
        );
        assert.equal(draftsAfterReload.length, 1, "Crash replay must never duplicate restored drafts");
        assert.equal(draftsAfterReload[0]!.note, "User edited", "Replay must preserve user edits");
      } finally {
        await hReplay2.stop();
      }
    });

    // Part D: concurrent resolveUncertain("abandon") + sendTextQuestionRpc on the same agent must not ABBA deadlock.
    await withTempHome(async (lockHome) => {
      const lockReply = "1. Lock test?\nA. Yes\n\n❓ 待你回复";
      const lockAskedIso = "2026-12-30T08:05:00.000Z";
      const lockAgent = makeFakeAgent("agent-e03-lock", {
        updatedAt: lockAskedIso,
        lastUserMessageAt: "2026-12-30T08:00:00.000Z",
      });
      const lockTimelines = new Map<string, TimelineRow[]>([
        [lockAgent.id, [{ seqStart: 1, turnId: "t-l1", timestamp: lockAskedIso, item: { type: "assistant_message", text: lockReply } }]],
      ]);
      let holdLockRefresh = false;
      const refreshEntered = Promise.withResolvers<void>();
      const releaseRefresh = Promise.withResolvers<void>();
      let lockSendFail = true;
      const hLock = createPluginHarness({
        home: lockHome,
        agents: [lockAgent],
        timelines: lockTimelines,
        onRefresh: async () => {
          if (holdLockRefresh) {
            holdLockRefresh = false;
            refreshEntered.resolve();
            await releaseRefresh.promise;
          }
        },
        onSend: async () => {
          if (lockSendFail) throw new Error("request timed out");
        },
      });
      try {
        const snap = await hLock.callRpc<{
          items: Array<{ kind: string; agentId: string; fingerprint: string; askedAt: number }>;
        }>(inboxSnapshotRpc.name, { refresh: true });
        const q = snap.items.find((i) => i.kind === "text-question" && i.agentId === lockAgent.id)!;
        const firstAck = await hLock.callRpc<{ attemptId?: string }>(sendTextQuestionRpc.name, {
          agentId: lockAgent.id,
          fingerprint: q.fingerprint,
          askedAt: q.askedAt,
          replyText: lockReply,
          answerText: "A. Yes",
        });
        await waitForOutbox(lockHome, "uncertain");

        holdLockRefresh = true;
        lockSendFail = false;
        const submitPromise = hLock.callRpc(sendTextQuestionRpc.name, {
          agentId: lockAgent.id,
          fingerprint: q.fingerprint,
          askedAt: q.askedAt,
          replyText: lockReply,
          answerText: "A. Yes",
        });
        await refreshEntered.promise;
        const abandonPromise = hLock.callRpc<{ ok: boolean; deliveryStatus?: string }>(
          resolveUncertainOutboxRpc.name,
          { agentId: lockAgent.id, outboxId: firstAck.attemptId!, action: "abandon" },
        );
        releaseRefresh.resolve();
        const [abandonRes] = await Promise.all([abandonPromise, submitPromise.catch(() => null)]);
        assert.equal(abandonRes.ok, true);
        assert.equal(abandonRes.deliveryStatus, "abandoned");
      } finally {
        await hLock.stop();
      }
    });
  });
});

test("E04: startup placeSettledCards before outbox load preserves provisional settled card, reconstructs missing uncertain cards, and blocks queued re-submit", async () => {
  await withTempHome(async (home) => {
    const dataDir = join(home, "plugin-data", "paseo-ask-inbox");
    await mkdir(join(dataDir, "settled-cards"), { recursive: true });

    const cardRace = makeCard("card-e04-race", "2026-12-30T08:00:00.000Z");
    const cardMissing = makeCard("card-e04-missing", "2026-12-30T08:01:00.000Z");
    const cardLegacyDone = makeCard("card-e04-legacy", "2026-12-30T08:02:00.000Z");
    const agentRace = makeFakeAgent("agent-e04-race", {
      metadata: { [PENDING_CARDS_METADATA_KEY]: [cardRace] },
    });
    const agentMissing = makeFakeAgent("agent-e04-missing", {
      metadata: { [PENDING_CARDS_METADATA_KEY]: [cardMissing] },
    });
    const agentLegacy = makeFakeAgent("agent-e04-legacy", {
      metadata: { [PENDING_CARDS_METADATA_KEY]: [cardLegacyDone] },
    });

    // Persist provisional settled card ONLY for agentRace (agentMissing simulates crash before settled-card write).
    await writeFile(
      join(dataDir, "settled-cards", `${agentRace.id}.json`),
      JSON.stringify({
        version: 1,
        cards: [
          {
            ...cardRace,
            status: "answered",
            answeredAt: "2026-12-30T08:00:05.000Z",
            answeredText: "A. Yes",
            deliveryStatus: "delivering",
            deliveryAttemptId: "outbox-e04-race",
            deliveryRevision: 1,
          },
        ],
        openPlaces: {},
      }),
      "utf8",
    );

    await writeFile(
      join(dataDir, "message-outbox.json"),
      JSON.stringify({
        version: 1,
        nextRevision: 5,
        entries: [
          {
            kind: "structured-card",
            id: "outbox-e04-race",
            revision: 1,
            agentId: agentRace.id,
            workspaceId: "wks_1",
            messageId: `ask-inbox:answer:${cardRace.cardId}`,
            outgoingText: "A. Yes",
            deliveryState: "delivering",
            projectionState: "pending",
            createdAtMs: 1_000,
            updatedAtMs: 1_000,
            sentAtMs: 1_000,
            cardId: cardRace.cardId,
            openedAt: cardRace.createdAt,
            answerText: "A. Yes",
            settledAt: "2026-12-30T08:00:05.000Z",
          },
          {
            kind: "structured-card",
            id: "outbox-e04-missing",
            revision: 2,
            agentId: agentMissing.id,
            workspaceId: "wks_1",
            messageId: `ask-inbox:answer:${cardMissing.cardId}`,
            outgoingText: "B. No",
            deliveryState: "delivering",
            projectionState: "pending",
            createdAtMs: 1_000,
            updatedAtMs: 1_000,
            sentAtMs: 1_000,
            cardId: cardMissing.cardId,
            openedAt: cardMissing.createdAt,
            answerText: "B. No",
            settledAt: "2026-12-30T08:01:05.000Z",
          },
          {
            kind: "structured-card",
            id: "outbox-e04-legacy",
            revision: 3,
            agentId: agentLegacy.id,
            workspaceId: "wks_1",
            messageId: `ask-inbox:answer:${cardLegacyDone.cardId}`,
            outgoingText: "C. Legacy",
            deliveryState: "uncertain",
            projectionState: "done",
            deliveryError: "legacy missing card",
            createdAtMs: 1_000,
            updatedAtMs: 1_000,
            sentAtMs: 1_000,
            cardId: cardLegacyDone.cardId,
            openedAt: cardLegacyDone.createdAt,
            answerText: "C. Legacy",
            settledAt: "2026-12-30T08:02:05.000Z",
          },
        ],
      }),
      "utf8",
    );

    const timelines = new Map<string, TimelineRow[]>([
      [agentRace.id, [{ seqStart: 1, turnId: "t1", timestamp: cardRace.createdAt, item: { type: "assistant_message", text: "Q1" } }]],
      [agentMissing.id, [{ seqStart: 1, turnId: "t2", timestamp: cardMissing.createdAt, item: { type: "assistant_message", text: "Q2" } }]],
      [agentLegacy.id, [{ seqStart: 1, turnId: "t3", timestamp: cardLegacyDone.createdAt, item: { type: "assistant_message", text: "Q3" } }]],
    ]);

    // Fail the very first refresh() for agentMissing to verify transient recovery failure stays retryable.
    let missingRefreshFailures = 0;
    const h = createPluginHarness({
      home,
      agents: [agentRace, agentMissing, agentLegacy],
      timelines,
      onRefresh: (agentId) => {
        if (agentId === agentMissing.id && missingRefreshFailures === 0) {
          missingRefreshFailures += 1;
          throw new Error("transient refresh error on first boot");
        }
      },
    });

    try {
      // Immediately subscribe to settled cards on boot (triggers placeSettledCards concurrently with recover()).
      await h.readSettledCards(agentRace.id);

      // Wait for boot recovery to hit the transient refresh error on agentMissing (leaving it
      // uncertain/pending) and to repair agentLegacy (upgraded pre-fix uncertain/done record).
      await waitFor(async () => {
        const legacyCards = await h.readSettledCards(agentLegacy.id);
        const raw = JSON.parse(
          await readFile(join(home, "plugin-data", "paseo-ask-inbox", "message-outbox.json"), "utf8"),
        ) as { entries: Array<{ id: string; deliveryState: string; projectionState: string }> };
        const missing = raw.entries.find((e) => e.id === "outbox-e04-missing");
        return (
          missingRefreshFailures === 1 &&
          missing?.deliveryState === "uncertain" &&
          missing?.projectionState === "pending" &&
          legacyCards.some(
            (c) => c.cardId === cardLegacyDone.cardId && c.deliveryStatus === "uncertain",
          )
        );
      });
      // Once host recovers, restorePendingCardsRpc must heal the deferred pending uncertain projection.
      await h.callRpc(restorePendingCardsRpc.name, {});
      await waitForOutbox(home, "uncertain", "uncertain", "uncertain");

      // All three agents MUST show provisional uncertain settled cards (neither dropped nor silently skipped).
      await waitFor(async () => {
        const raceCards = await h.readSettledCards(agentRace.id);
        const missingCards = await h.readSettledCards(agentMissing.id);
        const legacyCards = await h.readSettledCards(agentLegacy.id);
        return (
          raceCards.some((c) => c.cardId === cardRace.cardId && c.deliveryStatus === "uncertain") &&
          missingCards.some((c) => c.cardId === cardMissing.cardId && c.deliveryStatus === "uncertain") &&
          legacyCards.some((c) => c.cardId === cardLegacyDone.cardId && c.deliveryStatus === "uncertain")
        );
      });

      const raceCards = await h.readSettledCards(agentRace.id);
      const missingCards = await h.readSettledCards(agentMissing.id);
      const legacyCards = await h.readSettledCards(agentLegacy.id);
      assert.equal(raceCards[0]!.deliveryAttemptId, "outbox-e04-race");
      assert.equal(missingCards[0]!.deliveryAttemptId, "outbox-e04-missing");
      assert.equal(legacyCards[0]!.deliveryAttemptId, "outbox-e04-legacy");

      // Re-submitting the same answer while uncertain MUST reject (never return false deliveryStatus: "queued").
      await assert.rejects(
        h.callRpc(actOnAskCardRpc.name, {
          action: "answer",
          agentId: agentRace.id,
          cardId: cardRace.cardId,
          answerText: "A. Yes",
          openedAt: cardRace.createdAt,
          asyncDelivery: true,
        }),
        /ASK_INBOX_RECEIPT_UNKNOWN|回执/,
      );

      // Dismiss while uncertain also stays blocked until resolved.
      await assert.rejects(
        h.callRpc(actOnAskCardRpc.name, {
          action: "dismiss",
          agentId: agentRace.id,
          cardId: cardRace.cardId,
          openedAt: cardRace.createdAt,
        }),
        /投递中|回执待确认/,
      );

      // Control: user resolves uncertain via retry -> delivers and settles cleanly.
      const resolved = await h.callRpc<{ ok: boolean; deliveryStatus?: string }>(
        resolveUncertainOutboxRpc.name,
        { agentId: agentRace.id, outboxId: "outbox-e04-race", action: "retry" },
      );
      assert.equal(resolved.ok, true);
      await waitFor(async () => {
        const cards = await h.readSettledCards(agentRace.id);
        return cards.length === 1 && cards[0]!.deliveryStatus === undefined;
      });
    } finally {
      await h.stop();
    }
  });
});

test("E05: transient pre-send refresh error fails cleanly without false uncertain, and true uncertain text-question surfaces in snapshot with full recovery unblocking FIFO", async () => {
  await withTempHome(async (home) => {
    const textReply = "1. Which option?\nA. First\nB. Second\n\n❓ 待你回复";
    const askedIso = "2026-12-30T08:01:00.000Z";
    const agentRefreshFail = makeFakeAgent("agent-e05-refresh", {
      updatedAt: askedIso,
      lastUserMessageAt: "2026-12-30T07:55:00.000Z",
    });
    const agentUncertain = makeFakeAgent("agent-e05-uncertain", {
      updatedAt: askedIso,
      lastUserMessageAt: "2026-12-30T07:55:00.000Z",
    });

    const timelines = new Map<string, TimelineRow[]>([
      [
        agentRefreshFail.id,
        [{ seqStart: 1, turnId: "t-q1", timestamp: askedIso, item: { type: "assistant_message", text: textReply } }],
      ],
      [
        agentUncertain.id,
        [{ seqStart: 1, turnId: "t-q2", timestamp: askedIso, item: { type: "assistant_message", text: textReply } }],
      ],
    ]);

    let failRefreshNext = false;
    let uncertainSendMode: "timeout" | "ok" = "timeout";
    const sentMessages: Array<{ agentId: string; messageId?: string }> = [];

    const h = createPluginHarness({
      home,
      agents: [agentRefreshFail, agentUncertain],
      timelines,
      onRefresh: (agentId) => {
        if (agentId === agentRefreshFail.id && failRefreshNext) {
          failRefreshNext = false;
          throw new Error("transient socket reset");
        }
      },
      onSend: async (agentId, text, opts) => {
        if (agentId === agentUncertain.id && uncertainSendMode === "timeout") {
          throw new Error("request timed out");
        }
        sentMessages.push({ agentId, messageId: opts?.messageId });
        timelines.get(agentId)!.push({
          seqStart: timelines.get(agentId)!.length + 1,
          turnId: `t-send-${sentMessages.length}`,
          timestamp: new Date().toISOString(),
          item: { type: "user_message", text, clientMessageId: opts?.messageId },
        });
      },
    });

    try {
      const snap0 = await h.callRpc<{
        items: Array<{ kind: string; agentId: string; fingerprint: string; askedAt: number }>;
      }>(inboxSnapshotRpc.name, { refresh: true });
      const qRefresh = snap0.items.find((i) => i.kind === "text-question" && i.agentId === agentRefreshFail.id)!;
      const qUncertain = snap0.items.find((i) => i.kind === "text-question" && i.agentId === agentUncertain.id)!;
      assert.ok(qRefresh && qUncertain);

      // Part A: transient refresh() failure before handle.send() MUST mark "failed" (never false "uncertain"),
      // and MUST NOT wedge a subsequent annotation on the same agent.
      const noteRefresh = makeDraftAnnotation({ id: "note-e05-r", agentId: agentRefreshFail.id });
      await h.callRpc(applyAnnotationOpsRpc.name, {
        agentId: agentRefreshFail.id,
        upserts: [noteRefresh],
        deletes: [],
      });
      // Allow sendTextQuestionViaOutbox's own pre-check refresh to succeed, then fail the outbox worker's refresh().
      let refreshCount = 0;
      const origRefresh = h.paseo.agents.ref;
      h.paseo.agents.ref = (id: string) => {
        const handle = origRefresh(id);
        if (id !== agentRefreshFail.id) return handle;
        return {
          ...handle,
          async refresh() {
            refreshCount += 1;
            if (refreshCount === 2) throw new Error("transient socket reset");
            return handle.refresh();
          },
        };
      };

      await h.callRpc(sendTextQuestionRpc.name, {
        agentId: agentRefreshFail.id,
        fingerprint: qRefresh.fingerprint,
        askedAt: qRefresh.askedAt,
        replyText: textReply,
        answerText: "A. First",
      });
      await waitForOutbox(home, "failed");

      // Subsequent annotation on the same agent must drain cleanly (FIFO not wedged by false uncertain).
      await h.callRpc(sendAnnotationsRpc.name, {
        agentId: agentRefreshFail.id,
        messageId: "ask-inbox-note-e05-r",
        entries: [noteRefresh],
      });

      await waitForOutbox(home, "failed", "delivered");
      assert.ok(
        sentMessages.some((m) => m.agentId === agentRefreshFail.id && m.messageId === "ask-inbox-note-e05-r"),
        "Subsequent annotation must drain once pre-send refresh failure marks text-question failed",
      );

      // Part B: true uncertain text-question (timeout during handle.send) MUST reappear in inboxSnapshotRpc
      // with deliveryStatus: "uncertain" and deliveryAttemptId, block FIFO until resolved, and unblock on retry.
      const noteBlocked = makeDraftAnnotation({ id: "note-e05-u", agentId: agentUncertain.id });
      await h.callRpc(applyAnnotationOpsRpc.name, {
        agentId: agentUncertain.id,
        upserts: [noteBlocked],
        deletes: [],
      });
      const textAck = await h.callRpc<{ attemptId?: string }>(sendTextQuestionRpc.name, {
        agentId: agentUncertain.id,
        fingerprint: qUncertain.fingerprint,
        askedAt: qUncertain.askedAt,
        replyText: textReply,
        answerText: "B. Second",
      });
      await h.callRpc(sendAnnotationsRpc.name, {
        agentId: agentUncertain.id,
        messageId: "ask-inbox-note-e05-u",
        entries: [noteBlocked],
      });

      await waitForOutbox(home, "failed", "delivered", "uncertain", "queued");

      // FIFO head is blocked while uncertain: noteBlocked has NOT been sent yet.
      assert.equal(sentMessages.some((m) => m.agentId === agentUncertain.id), false);

      // Snapshot MUST surface the uncertain text-question even after unrelated new chat or legacy dismiss.
      agentUncertain.metadata["ask-inbox.questionDismissedAt"] = new Date().toISOString();
      timelines.get(agentUncertain.id)!.push({
        seqStart: 2,
        turnId: "t-later-chat",
        timestamp: "2026-12-30T08:05:00.000Z",
        item: { type: "assistant_message", text: "Unrelated status update without a question." },
      });
      agentUncertain.updatedAt = "2026-12-30T08:05:00.000Z";
      await waitFor(async () => {
        const snap = await h.callRpc<{
          items: Array<{
            kind: string;
            agentId: string;
            deliveryStatus?: string;
            deliveryAttemptId?: string;
          }>;
        }>(inboxSnapshotRpc.name, { refresh: true });
        const item = snap.items.find((i) => i.kind === "text-question" && i.agentId === agentUncertain.id);
        return item?.deliveryStatus === "uncertain" && item.deliveryAttemptId === textAck.attemptId;
      });
      // Restore tail for the subsequent retry control so verifyTextQuestionBeforeDispatch passes.
      timelines.get(agentUncertain.id)!.pop();
      delete agentUncertain.metadata["ask-inbox.questionDismissedAt"];
      agentUncertain.updatedAt = askedIso;

      // Duplicate sendTextQuestionRpc while uncertain MUST reject rather than returning false "queued".
      await assert.rejects(
        h.callRpc(sendTextQuestionRpc.name, {
          agentId: agentUncertain.id,
          fingerprint: qUncertain.fingerprint,
          askedAt: qUncertain.askedAt,
          replyText: textReply,
          answerText: "B. Second",
        }),
        /ASK_INBOX_RECEIPT_UNKNOWN|回执/,
      );

      // User clicks retry via resolveUncertainOutboxRpc -> delivers text-question AND drains blocked annotation!
      uncertainSendMode = "ok";
      const retried = await h.callRpc<{ ok: boolean; deliveryStatus?: string }>(
        resolveUncertainOutboxRpc.name,
        {
          agentId: agentUncertain.id,
          outboxId: textAck.attemptId!,
          action: "retry",
        },
      );
      assert.equal(retried.ok, true);
      assert.equal(retried.deliveryStatus, "queued");

      await waitForOutbox(home, "failed", "delivered", "delivered", "delivered");
      assert.deepEqual(
        sentMessages.filter((m) => m.agentId === agentUncertain.id).map((m) => m.messageId),
        [`ask-inbox:text-answer:${qUncertain.fingerprint}`, "ask-inbox-note-e05-u"],
      );

      // Failed-then-delivered text-question must prune superseded failure and never leave an archive blocker.
      // Clear the synthetic noteRefresh user_message row so qRefresh is open again for normal resubmission.
      timelines.get(agentRefreshFail.id)!.splice(1);
      const resubmit = await h.callRpc<{ status: string }>(sendTextQuestionRpc.name, {
        agentId: agentRefreshFail.id,
        fingerprint: qRefresh.fingerprint,
        askedAt: qRefresh.askedAt,
        replyText: textReply,
        answerText: "A. First",
      });
      assert.equal(resubmit.status, "sent");
      await waitForOutbox(home, "delivered", "delivered", "delivered", "delivered");
      const verifyUnblocked = new ServerMessageOutbox({
        filePath: join(home, "plugin-data", "paseo-ask-inbox", "message-outbox.json"),
        handlers: { onDelivered: async () => {}, onFailed: async () => {}, onUncertain: async () => {} },
      });
      const blockers = await verifyUnblocked.getActiveBlockerState();
      assert.equal(blockers.readable, true);
      assert.deepEqual(blockers.agentIds, []);
      await verifyUnblocked.dispose();
    } finally {
      await h.stop();
    }
  });
});

test("E06: replaying sendAnnotationsRpc for restored or abandoned messageId rejects without resurrecting a delivering zombie (delivered replay control stays clean)", async () => {
  await withTempHome(async (home) => {
    let sendBehavior: "reject" | "timeout" | "ok" = "reject";
    const agent = makeFakeAgent("agent-e06");
    const timelines = new Map<string, TimelineRow[]>([[agent.id, []]]);
    const h = createPluginHarness({
      home,
      agents: [agent],
      timelines,
      onSend: async (agentId, text, opts) => {
        if (sendBehavior === "reject") throw new Error("provider rejected message");
        if (sendBehavior === "timeout") throw new Error("request timed out");
        timelines.get(agentId)!.push({
          seqStart: timelines.get(agentId)!.length + 1,
          turnId: `t-${timelines.get(agentId)!.length + 1}`,
          timestamp: new Date().toISOString(),
          item: { type: "user_message", text, clientMessageId: opts?.messageId },
        });
      },
    });

    try {
      // 1. Restored batch replay must NOT resurrect sent-msg-zombie-1-0 as "delivering".
      const note1 = makeDraftAnnotation({ id: "note-zombie-1", agentId: agent.id });
      await h.callRpc(applyAnnotationOpsRpc.name, { agentId: agent.id, upserts: [note1], deletes: [] });
      await h.callRpc(sendAnnotationsRpc.name, {
        agentId: agent.id,
        messageId: "msg-zombie-1",
        entries: [note1],
      });
      await waitForOutbox(home, "failed");
      const restoreRes = await h.callRpc<{ ok: boolean }>(restoreFailedAnnotationsRpc.name, {
        agentId: agent.id,
        outboxId: "msg-zombie-1",
      });
      assert.equal(restoreRes.ok, true);

      await assert.rejects(
        h.callRpc(sendAnnotationsRpc.name, {
          agentId: agent.id,
          messageId: "msg-zombie-1",
          entries: [note1],
        }),
        /已还原/,
      );
      const afterRestoredReplay = await h.readAnnotations(agent.id);
      assert.equal(
        afterRestoredReplay.some((e) => e.id === "sent-msg-zombie-1-0" || e.deliveryStatus === "delivering"),
        false,
        "Replaying restored messageId must never resurrect a delivering zombie",
      );

      // 2. Abandoned batch replay must NOT overwrite failed status with a delivering zombie.
      sendBehavior = "timeout";
      const note2 = makeDraftAnnotation({ id: "note-zombie-2", agentId: agent.id, updatedAt: 2000 });
      await h.callRpc(applyAnnotationOpsRpc.name, { agentId: agent.id, upserts: [note2], deletes: [] });
      await h.callRpc(sendAnnotationsRpc.name, {
        agentId: agent.id,
        messageId: "msg-zombie-2",
        entries: [note2],
      });
      await waitForOutbox(home, "restored", "uncertain");
      await h.callRpc(resolveUncertainOutboxRpc.name, {
        agentId: agent.id,
        outboxId: "msg-zombie-2",
        action: "abandon",
      });

      await assert.rejects(
        h.callRpc(sendAnnotationsRpc.name, {
          agentId: agent.id,
          messageId: "msg-zombie-2",
          entries: [note2],
        }),
        /已放弃/,
      );
      const afterAbandonedReplay = await h.readAnnotations(agent.id);
      const abandonedEntry = afterAbandonedReplay.find((e) => e.id === "sent-msg-zombie-2-0");
      assert.equal(abandonedEntry?.deliveryStatus, "failed");

      // 3. Delivered batch replay control: returns deduplicated delivered with zero delivering zombies.
      sendBehavior = "ok";
      const note3 = makeDraftAnnotation({ id: "note-ctrl-3", agentId: agent.id, updatedAt: 3000 });
      await h.callRpc(applyAnnotationOpsRpc.name, { agentId: agent.id, upserts: [note3], deletes: [] });
      await h.callRpc(sendAnnotationsRpc.name, {
        agentId: agent.id,
        messageId: "msg-ctrl-3",
        entries: [note3],
      });
      await waitForOutbox(home, "restored", "abandoned", "delivered");

      const replayDelivered = await h.callRpc<{ ok: boolean; deduplicated?: boolean; deliveryStatus: string }>(
        sendAnnotationsRpc.name,
        {
          agentId: agent.id,
          messageId: "msg-ctrl-3",
          entries: [note3],
        },
      );
      assert.equal(replayDelivered.ok, true);
      assert.equal(replayDelivered.deduplicated, true);
      assert.equal(replayDelivered.deliveryStatus, "delivered");
      const afterDeliveredReplay = await h.readAnnotations(agent.id);
      assert.equal(
        afterDeliveredReplay.some((e) => e.deliveryStatus === "delivering"),
        false,
      );

      // 4. Cross-agent identical messageId must never overwrite another agent's confirmed outbox entry.
      const peerPath = join(home, "plugin-data", "paseo-ask-inbox", "message-outbox-cross-agent.json");
      const peerOutbox = new ServerMessageOutbox({
        filePath: peerPath,
        handlers: { onDelivered: async () => {}, onFailed: async () => {}, onUncertain: async () => {} },
      });
      const { entry: entryA } = await peerOutbox.enqueueAnnotation({
        agentId: "agent-collision-A",
        workspaceId: "wks_1",
        messageId: "shared-client-msg-id",
        outgoingText: "Note for A",
        sourceDrafts: [makeDraftAnnotation({ id: "na", agentId: "agent-collision-A" })],
        sentIds: ["sent-shared-0"],
        sentAt: 1000,
        mergedComposerText: "",
      });
      const { entry: entryB } = await peerOutbox.enqueueAnnotation({
        agentId: "agent-collision-B",
        workspaceId: "wks_1",
        messageId: "shared-client-msg-id",
        outgoingText: "Note for B",
        sourceDrafts: [makeDraftAnnotation({ id: "nb", agentId: "agent-collision-B" })],
        sentIds: ["sent-shared-0"],
        sentAt: 1000,
        mergedComposerText: "",
      });
      assert.notEqual(entryA.id, entryB.id);
      assert.equal(peerOutbox.getEntryForTests(entryA.id)?.agentId, "agent-collision-A");
      assert.equal(peerOutbox.getEntryForTests(entryB.id)?.agentId, "agent-collision-B");
      await peerOutbox.dispose();
    } finally {
      await h.stop();
    }
  });
});

test("E08: overlapping turn reconciliation before outbox onDelivered preserves both scalar decisionFeedback and per-question questionFeedback without clobbering newer edits", async () => {
  await withTempHome(async (home) => {
    const cardScalar = makeCard("card-e08-scalar", "2026-12-30T08:00:00.000Z");
    const cardQfb = makeCard("card-e08-qfb", "2026-12-30T08:01:00.000Z");
    const cardConflict = makeCard("card-e08-conflict", "2026-12-30T08:02:00.000Z");
    const agentScalar = makeFakeAgent("agent-e08-scalar", {
      metadata: { [PENDING_CARDS_METADATA_KEY]: [cardScalar] },
    });
    const agentQfb = makeFakeAgent("agent-e08-qfb", {
      metadata: { [PENDING_CARDS_METADATA_KEY]: [cardQfb] },
    });
    const agentConflict = makeFakeAgent("agent-e08-conflict", {
      metadata: { [PENDING_CARDS_METADATA_KEY]: [cardConflict] },
    });
    const timelines = new Map<string, TimelineRow[]>([
      [agentScalar.id, [{ seqStart: 1, turnId: "t-ask-1", timestamp: "2026-12-30T08:00:00.000Z", item: { type: "assistant_message", text: "Ask 1" } }]],
      [agentQfb.id, [{ seqStart: 1, turnId: "t-ask-2", timestamp: "2026-12-30T08:01:00.000Z", item: { type: "assistant_message", text: "Ask 2" } }]],
      [agentConflict.id, [{ seqStart: 1, turnId: "t-ask-3", timestamp: "2026-12-30T08:02:00.000Z", item: { type: "assistant_message", text: "Ask 3" } }]],
    ]);

    let dropNextProvisionalWrite = false;
    let hRef!: ReturnType<typeof createPluginHarness>;
    const releaseConflictSend = Promise.withResolvers<void>();
    const conflictSettledEarly = Promise.withResolvers<void>();

    hRef = createPluginHarness({
      home,
      agents: [agentScalar, agentQfb, agentConflict],
      timelines,
      onSetMetadata: async (agentId, patch) => {
        if (
          dropNextProvisionalWrite &&
          (agentId === agentQfb.id || agentId === agentConflict.id) &&
          PENDING_CARDS_METADATA_KEY in patch
        ) {
          dropNextProvisionalWrite = false;
          throw new Error("transient metadata failure");
        }
      },
      onSend: async (agentId, text, opts) => {
        const rows = timelines.get(agentId)!;
        rows.push({
          seqStart: rows.length + 1,
          turnId: `t-ans-${rows.length + 1}`,
          timestamp: new Date().toISOString(),
          item: { type: "user_message", text, clientMessageId: opts?.messageId },
        });
        const liveAgent = hRef.agents.get(agentId)!;
        const turnBefore = hRef.hooks.get("agent.turn.before")!;
        // Overlapping turn hook runs and settles the pending card BEFORE handle.send() resolves to the outbox.
        await turnBefore({ agent: liveAgent, turnId: `t-hook-${rows.length}` }, { paseo: hRef.paseo });
        if (agentId === agentConflict.id) {
          conflictSettledEarly.resolve();
          await releaseConflictSend.promise;
        }
      },
    });

    try {
      // 1. Scalar decisionFeedback must survive when reconcileTurn settles the card before onDelivered.
      await hRef.callRpc(actOnAskCardRpc.name, {
        action: "answer",
        agentId: agentScalar.id,
        cardId: cardScalar.cardId,
        answerText: "A. Yes",
        openedAt: cardScalar.createdAt,
        decisionFeedback: "skip_next_time",
        feedbackOpId: "fb-e08-scalar",
        asyncDelivery: true,
      });
      await waitForOutbox(home, "delivered");

      const settledScalar = await hRef.readSettledCards(agentScalar.id);
      assert.equal(settledScalar.length, 1);
      assert.equal(settledScalar[0]!.decisionFeedback, "skip_next_time");
      assert.equal(settledScalar[0]!.decisionFeedbackVersion, 1);

      const historyScalar = await hRef.callRpc<{
        entries: Array<{ cardId?: string; decisionFeedback?: string | null; decisionFeedbackVersion?: number }>;
      }>(historyListRpc.name, {});
      const scalarHist = historyScalar.entries.find((e) => e.cardId === cardScalar.cardId);
      assert.equal(scalarHist?.decisionFeedback, "skip_next_time");
      assert.equal(scalarHist?.decisionFeedbackVersion, 1);

      // 2. Per-question questionFeedback (with max-length 128-char feedbackOpId + mixed scalar) must
      //    survive even if provisional setMetadata failed before reconcileTurn, and partial conflict
      //    on q-1 must still commit untouched q-2.
      cardQfb.questions.push({ ...cardQfb.questions[0]!, id: "q-2", number: 2, title: "Proceed again?" });
      dropNextProvisionalWrite = true;
      await hRef.callRpc(actOnAskCardRpc.name, {
        action: "answer",
        agentId: agentQfb.id,
        cardId: cardQfb.cardId,
        answerText: "A. Yes",
        openedAt: cardQfb.createdAt,
        decisionFeedback: "skip_next_time",
        questionFeedback: { "q-1": "skip_next_time", "q-2": "skip_next_time" },
        feedbackOpId: "x".repeat(128),
        asyncDelivery: true,
      });
      await waitForOutbox(home, "delivered", "delivered");

      const settledQfb = await hRef.readSettledCards(agentQfb.id);
      assert.equal(settledQfb.length, 1);
      assert.equal(settledQfb[0]!.decisionFeedback, "skip_next_time");
      assert.equal(settledQfb[0]!.questionFeedback?.["q-1"]?.feedback, "skip_next_time");
      assert.equal(settledQfb[0]!.questionFeedback?.["q-2"]?.feedback, "skip_next_time");

      const historyQfb = await hRef.callRpc<{
        entries: Array<{
          cardId?: string;
          decisionFeedback?: string | null;
          questionFeedback?: Record<string, { feedback?: string | null }>;
        }>;
      }>(historyListRpc.name, {});
      const qfbHist = historyQfb.entries.find((e) => e.cardId === cardQfb.cardId);
      assert.equal(qfbHist?.decisionFeedback, "skip_next_time");
      assert.equal(qfbHist?.questionFeedback?.["q-1"]?.feedback, "skip_next_time");
      assert.equal(qfbHist?.questionFeedback?.["q-2"]?.feedback, "skip_next_time");

      // 3. Conflict guard: manual edit on q-1 preserves newer edit on q-1 while untouched q-2 still commits.
      cardConflict.questions.push({ ...cardConflict.questions[0]!, id: "q-2", number: 2, title: "Proceed again?" });
      dropNextProvisionalWrite = true;
      await hRef.callRpc(actOnAskCardRpc.name, {
        action: "answer",
        agentId: agentConflict.id,
        cardId: cardConflict.cardId,
        answerText: "A. Yes",
        openedAt: cardConflict.createdAt,
        decisionFeedback: "skip_next_time",
        questionFeedback: { "q-1": "skip_next_time", "q-2": "skip_next_time" },
        feedbackOpId: "fb-e08-conflict-initial",
        asyncDelivery: true,
      });
      await conflictSettledEarly.promise;
      // Manually record version 1 -> 2 (cleared) on scalar and q-1 before onDelivered runs.
      const manual1 = await hRef.callRpc<{ ok: boolean; version: number }>(setDecisionFeedbackRpc.name, {
        agentId: agentConflict.id,
        cardId: cardConflict.cardId,
        openedAt: cardConflict.createdAt,
        feedback: "skip_next_time",
        expectedVersion: 0,
        opId: "manual-op-1",
      });
      assert.equal(manual1.ok, true);
      const manual2 = await hRef.callRpc<{ ok: boolean; version: number }>(setDecisionFeedbackRpc.name, {
        agentId: agentConflict.id,
        cardId: cardConflict.cardId,
        openedAt: cardConflict.createdAt,
        feedback: null,
        expectedVersion: manual1.version,
        opId: "manual-op-2",
      });
      assert.equal(manual2.ok, true);
      const qManual1 = await hRef.callRpc<{ ok: boolean }>(setQuestionFeedbackRpc.name, {
        agentId: agentConflict.id,
        cardId: cardConflict.cardId,
        openedAt: cardConflict.createdAt,
        items: [{ questionId: "q-1", feedback: "skip_next_time", expectedVersion: 0, opId: "q-edit-1" }],
      });
      assert.equal(qManual1.ok, true);
      const qManual2 = await hRef.callRpc<{ ok: boolean }>(setQuestionFeedbackRpc.name, {
        agentId: agentConflict.id,
        cardId: cardConflict.cardId,
        openedAt: cardConflict.createdAt,
        items: [{ questionId: "q-1", feedback: null, expectedVersion: 1, opId: "q-edit-2" }],
      });
      assert.equal(qManual2.ok, true);
      releaseConflictSend.resolve();
      await waitForOutbox(home, "delivered", "delivered", "delivered");

      const settledConflict = await hRef.readSettledCards(agentConflict.id);
      assert.equal(settledConflict[0]!.decisionFeedback, null);
      assert.equal(settledConflict[0]!.decisionFeedbackVersion, 2);
      assert.equal(settledConflict[0]!.questionFeedback?.["q-1"]?.feedback, null);
      assert.equal(settledConflict[0]!.questionFeedback?.["q-1"]?.version, 2);
      assert.equal(settledConflict[0]!.questionFeedback?.["q-2"]?.feedback, "skip_next_time");
      assert.equal(settledConflict[0]!.questionFeedback?.["q-2"]?.version, 1);
    } finally {
      releaseConflictSend.resolve();
      await hRef.stop();
    }

    // 4. Transient refresh failure during onDelivered keeps projectionState "pending" so recovery persists feedback after restart.
    await withTempHome(async (retryHome) => {
      const retryCard = makeCard("card-e08-retry", "2026-12-30T08:05:00.000Z");
      const retryAgent = makeFakeAgent("agent-e08-retry", {
        metadata: { [PENDING_CARDS_METADATA_KEY]: [retryCard] },
      });
      const retryTimelines = new Map<string, TimelineRow[]>([
        [retryAgent.id, [{ seqStart: 1, turnId: "t-ask-r", timestamp: retryCard.createdAt, item: { type: "assistant_message", text: "Ask" } }]],
      ]);
      let failNextRefresh = false;
      let h1Ref!: ReturnType<typeof createPluginHarness>;
      h1Ref = createPluginHarness({
        home: retryHome,
        agents: [retryAgent],
        timelines: retryTimelines,
        onRefresh: () => {
          if (failNextRefresh) {
            failNextRefresh = false;
            throw new Error("temporary refresh failure");
          }
        },
        onSend: async (agentId, text, opts) => {
          retryTimelines.get(agentId)!.push({
            seqStart: 2,
            turnId: "t-ans-r",
            timestamp: new Date().toISOString(),
            item: { type: "user_message", text, clientMessageId: opts?.messageId },
          });
          await h1Ref.hooks.get("agent.turn.before")!(
            { agent: retryAgent, turnId: "t-ans-r" },
            { paseo: h1Ref.paseo },
          );
          failNextRefresh = true;
        },
      });
      try {
        await h1Ref.callRpc(actOnAskCardRpc.name, {
          action: "answer",
          agentId: retryAgent.id,
          cardId: retryCard.cardId,
          answerText: "A. Yes",
          openedAt: retryCard.createdAt,
          decisionFeedback: "skip_next_time",
          feedbackOpId: "fb-e08-retry",
          asyncDelivery: true,
        });
        await waitFor(async () => {
          const raw = JSON.parse(
            await readFile(join(retryHome, "plugin-data", "paseo-ask-inbox", "message-outbox.json"), "utf8"),
          ) as { entries: Array<{ deliveryState: string; projectionState: string }> };
          return raw.entries[0]?.deliveryState === "delivered" && raw.entries[0]?.projectionState === "pending";
        });
      } finally {
        await h1Ref.stop();
      }
      const h2 = createPluginHarness({ home: retryHome, agents: [retryAgent], timelines: retryTimelines });
      try {
        await h2.callRpc(restorePendingCardsRpc.name, {});
        await waitForOutbox(retryHome, "delivered");
        const settledAfter = await h2.readSettledCards(retryAgent.id);
        assert.equal(settledAfter[0]!.decisionFeedback, "skip_next_time");
        assert.equal(settledAfter[0]!.decisionFeedbackVersion, 1);
      } finally {
        await h2.stop();
      }
    });
  });
});

test("E07: after plugin restart an uncertain structured card stays hidden from inboxSnapshotRpc until abandoned/failed, without hiding unrelated pending cards", async () => {
  await withTempHome(async (home) => {
    const uncertainCard = makeCard("card-e07-uncertain", "2026-12-30T08:00:00.000Z");
    const siblingCard = makeCard("card-e07-sibling", "2026-12-30T08:01:00.000Z");
    const agent = makeFakeAgent("agent-e07", {
      metadata: { [PENDING_CARDS_METADATA_KEY]: [uncertainCard, siblingCard] },
    });
    const timelines = new Map<string, TimelineRow[]>([
      [
        agent.id,
        [
          {
            seqStart: 1,
            turnId: "t-ask",
            timestamp: "2026-12-30T08:00:00.000Z",
            item: { type: "assistant_message", text: "Two questions." },
          },
        ],
      ],
    ]);

    const h1 = createPluginHarness({
      home,
      agents: [agent],
      timelines,
      onSend: async () => {
        throw new Error("request timed out");
      },
    });
    let attemptId = "";
    try {
      const ack = await h1.callRpc<{ attemptId?: string }>(actOnAskCardRpc.name, {
        action: "answer",
        agentId: agent.id,
        cardId: uncertainCard.cardId,
        answerText: "A. Yes",
        openedAt: uncertainCard.createdAt,
        asyncDelivery: true,
      });
      attemptId = ack.attemptId!;
      await waitForOutbox(home, "uncertain");
    } finally {
      await h1.stop();
    }

    // Fresh plugin instance simulates daemon/plugin restart with empty in-memory acceptedCards.
    const h2 = createPluginHarness({
      home,
      agents: [agent],
      timelines,
    });
    try {
      const snapAfterRestart = await h2.callRpc<{
        items: Array<{ kind: string; agentId: string; cardId?: string }>;
      }>(inboxSnapshotRpc.name, { refresh: true });
      assert.equal(
        snapAfterRestart.items.some(
          (i) => i.kind === "structured-question" && i.cardId === uncertainCard.cardId,
        ),
        false,
        "Restart must not resurface an uncertain structured card as a duplicate pending Inbox item",
      );
      assert.equal(
        snapAfterRestart.items.some(
          (i) => i.kind === "structured-question" && i.cardId === siblingCard.cardId,
        ),
        true,
        "Unrelated pending structured card on the same agent must stay visible in Inbox",
      );

      const settledAfterRestart = await h2.readSettledCards(agent.id);
      assert.equal(settledAfterRestart.length, 1);
      assert.equal(settledAfterRestart[0]!.cardId, uncertainCard.cardId);
      assert.equal(settledAfterRestart[0]!.deliveryStatus, "uncertain");

      // Once abandoned, the card MUST reappear in Inbox so the user can answer it again.
      const abandonRes = await h2.callRpc<{ ok: boolean; deliveryStatus?: string }>(
        resolveUncertainOutboxRpc.name,
        { agentId: agent.id, outboxId: attemptId, action: "abandon" },
      );
      assert.equal(abandonRes.ok, true);
      assert.equal(abandonRes.deliveryStatus, "abandoned");

      const snapAfterAbandon = await h2.callRpc<{
        items: Array<{ kind: string; agentId: string; cardId?: string }>;
      }>(inboxSnapshotRpc.name, { refresh: true });
      assert.equal(
        snapAfterAbandon.items.some(
          (i) => i.kind === "structured-question" && i.cardId === uncertainCard.cardId,
        ),
        true,
        "Abandoning an uncertain structured card must restore it to Inbox",
      );
    } finally {
      await h2.stop();
    }
  });
});
