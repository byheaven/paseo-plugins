import type { PluginServerContext } from "@getpaseo/plugin/server";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import contribute from "../index.server.ts";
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
  retryFailedAnnotationsRpc,
  sendAnnotationsRpc,
  sendTextQuestionRpc,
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
  await waitFor(async () => {
    const { entries } = JSON.parse(await readFile(file, "utf8"));
    return entries.length === states.length &&
      states.every((state, index) => entries[index].deliveryState === state &&
        (state === "queued" || entries[index].projectionState === "done"));
  });
}

function createPluginHarness(options: {
  home: string;
  agents?: FakeAgent[];
  timelines?: Map<string, TimelineRow[]>;
  queues?: Map<string, Array<{ id: string; text: string; state: string }>>;
  queueFails?: Set<string>;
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
      const agent = agents.get(id);
      if (!agent) return null;
      return { agent, project: { workspaceName: "Work", projectName: "Proj" } };
    },
    async setMetadata(patch: Record<string, unknown>) {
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

  const callRpc = async <T = unknown>(name: string, input: unknown, customPaseo?: unknown): Promise<T> => {
    const handler = handlers.get(name);
    assert.ok(handler, `Missing RPC handler: ${name}`);
    return (await handler(input, { paseo: customPaseo ?? paseo })) as T;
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

test("cold-agent structured ask card answer acknowledges in <100ms, shows provisional state, then settles cleanly with feedback", async () => {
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

      const startedAt = performance.now();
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
      const elapsedMs = performance.now() - startedAt;

      assert.equal(res.status, "answered");
      assert.equal(res.deliveryStatus, "queued");
      assert.equal(res.feedbackStatus, "pending");
      assert.ok(res.attemptId);
      assert.ok((res.deliveryRevision ?? 0) >= 1);
      assert.ok(elapsedMs < 100, `Expected <100ms fast ACK, got ${elapsedMs.toFixed(1)}ms`);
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

test("rapid burst of Card 1 + Card 2 + Annotation on same cold agent all ACK <100ms and deliver in strict FIFO order", async () => {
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

      const t0 = performance.now();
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
      const burstMs = performance.now() - t0;

      assert.equal(r1.status, "answered");
      assert.equal(r2.status, "answered");
      assert.equal(r3.ok, true);
      assert.ok(burstMs < 150, `Expected 3-message burst ACK <150ms, got ${burstMs.toFixed(1)}ms`);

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
      const t0 = performance.now();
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
      assert.ok(performance.now() - t0 < 100);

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

      // Non-owner scoped caller passing a distinct scoped paseo handle must NOT escalate to servicePaseo.
      const scopedPaseo = {
        ...h.paseo,
        agents: {
          ...h.paseo.agents,
          ref: (id: string) => ({
            ...h.paseo.agents.ref(id),
            async send(text: string, opts?: { messageId?: string }) {
              scopedSends.push(opts?.messageId ?? text);
              timelines.get(id)!.push({
                seqStart: timelines.get(id)!.length + 1,
                turnId: "t-scoped",
                timestamp: new Date().toISOString(),
                item: { type: "user_message", text, clientMessageId: opts?.messageId },
              });
            },
          }),
        },
      };
      const scopedRes = await h.callRpc<{ status: string }>(
        actOnAskCardRpc.name,
        {
          action: "answer",
          agentId: agentScoped.id,
          cardId: cardScoped.cardId,
          answerText: "A. Yes",
          openedAt: cardScoped.createdAt,
          asyncDelivery: true,
        },
        scopedPaseo,
      );
      assert.equal(scopedRes.status, "answered");
      assert.deepEqual(scopedSends, [`ask-inbox:answer:${cardScoped.cardId}`]);
      assert.equal(ownerSends.length, 1);
    } finally {
      releaseFirst?.();
      await h.stop();
    }
  });
});
