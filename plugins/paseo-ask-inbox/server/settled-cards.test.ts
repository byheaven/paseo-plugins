import assert from "node:assert/strict";
import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  askCardDataSchema,
  normalizeAskUserQuestions,
  parsePendingCardsMetadata,
  PENDING_CARD_METADATA_KEY,
  PENDING_CARDS_SYNC_METADATA_KEY,
  PENDING_CARDS_METADATA_KEY,
  UNPUBLISHED_CARDS_METADATA_KEY,
  type AskCardData,
} from "../shared/ask-card.ts";
import type { HistoryLedgerRecord } from "../shared/history.ts";
import { actOnAskCard, placeSettledCards, reconcileTurn, registerAskCard, restorePendingCards } from "./card-state.ts";
import { ServerSettledCardStore } from "./settled-card-store.ts";
import { readCardOrigin } from "./settled-cards.ts";

type Row = {
  seqStart: number;
  turnId: string | null;
  timestamp: string;
  item: Record<string, unknown> & { type: string };
};

/** A conversation read in pages the way the host serves it. Its first turn asked `cardIds` and then replied. */
function conversation(cardIds: string[] = ["card"], pageSize = 128) {
  const startedAt = Date.now() - 60_000;
  const card = (cardId: string, index: number): AskCardData => ({
    cardId,
    createdAt: new Date(startedAt + index).toISOString(),
    status: "pending",
    summary: `Summary ${cardId}`,
    context: "Only the inbox shows this",
    questions: [
      {
        id: "q-1", number: 1, title: "Which route?", multiSelect: false, allowCustom: true,
        options: [
          { letter: "A", label: "Keep", description: "No change", recommended: true },
          { letter: "B", label: "Change", recommended: false },
        ],
      },
      { id: "q-2", number: 2, title: "Anything else?", multiSelect: false, allowCustom: true, options: [] },
    ],
  });
  const agent = {
    id: `agent-${Math.random().toString(36).slice(2)}`,
    status: "idle",
    archivedAt: null as string | null,
    activeTurn: null as { turnId: string } | null,
    metadata: {} as Record<string, unknown>,
  };
  const rows: Row[] = [];
  const queued: { id: string; text: string }[] = [];
  const history: HistoryLedgerRecord[] = [];
  const directory = mkdtempSync(join(tmpdir(), "settled-cards-"));
  const openStore = () =>
    new ServerSettledCardStore({
      directory,
      readHistory: async (agentId) => history.filter((entry) => entry.agentId === agentId),
    });
  let store = openStore();
  const callbacks = {
    get settledCards() { return store; },
    onHistoryRecorded: (record: HistoryLedgerRecord) => { history.push(record); },
    onHistoryDismissedReopened: (_agentId: string, cardId?: string) => {
      const at = history.findIndex((entry) => entry.cardId === cardId && entry.action === "dismissed");
      if (at >= 0) history.splice(at, 1);
    },
  };
  const faults: {
    send?: () => Promise<never>;
    metadata?: (patch: Record<string, unknown>) => Promise<void>;
    metadataApplies?: boolean;
    readsLeft?: number;
  } = {};
  const writtenRows: unknown[] = [];
  const add = (item: Row["item"], turnId: string | null) => {
    const timestamp = new Date(startedAt + 100 + rows.length).toISOString();
    rows.push({ seqStart: rows.length + 1, turnId, timestamp, item });
  };
  const askRow = (cardId: string, turnId: string) =>
    add({
      type: "tool_call", callId: `call-${cardId}`, name: "mcp__paseo__ask_user_async", status: "completed",
      detail: { type: "unknown", input: {}, output: `Interactive question registered (cardId: ${cardId}). End the reply.` },
    }, turnId);
  const ask = (cardId: string, turnId: string, replyId: string | null) => {
    add({ type: "assistant_message", text: "Let me look first", messageId: `${turnId}-early` }, turnId);
    askRow(cardId, turnId);
    if (replyId) add({ type: "assistant_message", text: `Reply ${replyId}`, messageId: replyId }, turnId);
  };
  if (cardIds.length) {
    add({ type: "user_message", text: "Start" }, "t1");
    add({ type: "assistant_message", text: "Let me look first", messageId: "m0" }, "t1");
    agent.metadata[PENDING_CARDS_METADATA_KEY] = cardIds.map((cardId, index) => {
      const cursor = { epoch: "1", seq: rows.length };
      askRow(cardId, "t1");
      return { ...card(cardId, index), originTurnId: "t1", origin: { turnId: "t1", cursor } };
    });
    add({ type: "assistant_message", text: "Which route?", messageId: "m1" }, "t1");
  }
  const paseo = {
    agents: {
      list: async () => ({ entries: [{ agent }], pageInfo: { hasMore: false } }),
      ref: () => ({
        refresh: async () => ({ agent: { ...agent } }),
        id: agent.id,
        async setMetadata(patch: Record<string, unknown>) {
          if (faults.metadataApplies !== false) {
            // Like the host, replace the object: a snapshot taken earlier must stay as it was.
            const next = { ...agent.metadata, ...structuredClone(patch) };
            for (const [key, value] of Object.entries(patch)) if (value === null) delete next[key];
            agent.metadata = next;
          }
          await faults.metadata?.(patch);
        },
        async send(text: string, options: { messageId: string }) {
          await faults.send?.();
          if (agent.activeTurn) queued.push({ id: options.messageId, text });
          else add({ type: "user_message", text, clientMessageId: options.messageId }, "answer");
        },
        queue: { list: async () => ({ held: false, items: queued }) },
        timeline: {
          async append(row: unknown) { writtenRows.push(row); },
          async refetch(options: {
            direction: "tail" | "before" | "after"; limit: number; cursor?: { epoch: string; seq: number };
          }) {
            if (faults.readsLeft !== undefined && faults.readsLeft-- <= 0) throw new Error("timeline unavailable");
            const seq = options.cursor?.seq ?? 0;
            const size = Math.min(options.limit, pageSize);
            const entries = options.direction === "after"
              ? rows.filter((row) => row.seqStart > seq).slice(0, size)
              : rows.filter((row) => options.direction === "tail" || row.seqStart < seq).slice(-size);
            const first = entries[0]?.seqStart ?? 0;
            const last = entries.at(-1)?.seqStart ?? 0;
            return {
              error: null, epoch: "1", staleCursor: false, gap: false, agent, entries,
              hasOlder: first > 1, hasNewer: last > 0 && last < rows.length,
              startCursor: { epoch: "1", seq: first }, endCursor: { epoch: "1", seq: last },
              window: { maxSeq: rows.length },
            };
          },
        },
      }),
    },
  } as never;
  const turnEnds = (turnId: string) => {
    agent.status = "idle";
    agent.activeTurn = null;
    return reconcileTurn(paseo, agent as never, turnId, true, "completed", callbacks);
  };
  const turnStarts = (turnId: string) => {
    agent.status = "running";
    agent.activeTurn = { turnId };
  };
  const act = (action: "answer" | "dismiss" | "reopen", cardId = "card", openedAt?: string) =>
    actOnAskCard(
      action === "answer"
        ? {
            action, agentId: agent.id, cardId, openedAt, answerText: "1. B. Change\n2. 跳过",
            answers: {
              "q-1": { letters: ["B"], customText: "After the release" },
              "q-2": { letters: [], customText: "", skipped: true },
            },
          }
        : { action, agentId: agent.id, cardId, openedAt },
      paseo,
      callbacks,
    );
  const settled = async (count: number) => {
    // Answers settle after the call returns, and finding a place follows on its own.
    await placeSettledCards(paseo, agent.id, callbacks);
    const cards = [...await store.list(agent.id)].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    assert.equal(cards.length, count);
    return cards;
  };
  const anchorsOf = (cards: readonly AskCardData[]) =>
    cards.map(({ anchor }) =>
      anchor ? ("callId" in anchor ? anchor.callId : anchor.messageId) : anchor,
    );
  return {
    act, add, agent, anchorsOf, ask, askRow, callbacks, card, directory, faults, history, paseo, rows, settled, turnEnds, turnStarts, writtenRows,
    get store() { return store; },
    restart() { store = openStore(); },
  };
}

function revisions() {
  const chat = conversation([]);
  const deck = (id: string, revision: boolean): AskCardData => ({
    ...chat.card(id, revision ? 110 : 1),
    questions: normalizeAskUserQuestions([
      { id: "direction", title: revision ? "With this evidence, which route?" : "Which route?" },
      revision
        ? { id: "checks", title: "Which checks do we need?" }
        : { id: "review", title: "How much review?" },
      { id: "timing", title: "When should we roll out?", options: [{ label: "Next week" }] },
      { id: "scope", title: revision ? "Which regions?" : "Where should we start?" },
    ]),
  });
  const post = async (card: AskCardData, turn: string) => {
    chat.turnStarts(turn);
    await registerAskCard(chat.paseo, chat.agent.id, card, chat.callbacks);
    chat.askRow(card.cardId, turn);
  };
  const reply = async (turn: string) => {
    chat.add({ type: "assistant_message", text: `Decide ${turn}`, messageId: turn }, turn);
    await chat.turnEnds(turn);
  };
  const followUp = async () => {
    await post(deck("original", false), "first");
    await reply("first");
    await chat.settled(0);
    chat.add({ type: "user_message", text: "Can you check the assumptions first?" }, "second");
  };
  const pending = () => parsePendingCardsMetadata(chat.agent.metadata).map(card => card.cardId);
  return Object.assign(chat, { deck, post, reply, followUp, pending });
}

test("after a plain follow-up a revised deck retires the original in place without answering it", async () => {
  const chat = revisions();
  await chat.followUp();
  await chat.post(chat.deck("revision", true), "second");
  await chat.reply("second");
  assert.deepEqual(chat.pending(), ["revision"]);
  assert.equal((await chat.act("answer", "original")).status, "stale");
  const result = await actOnAskCard({
    action: "answer", agentId: chat.agent.id, cardId: "revision", answerText: "Next week",
    answers: { timing: { letters: ["A"], customText: "" } },
  }, chat.paseo, chat.callbacks);
  assert.equal(result.status, "answered");
  await chat.settled(2);
  chat.restart();
  await restorePendingCards(chat.paseo, chat.callbacks);
  const cards = await chat.settled(2);
  assert.deepEqual(chat.pending(), []);
  assert.deepEqual(chat.anchorsOf(cards), ["first", "second"]);
  assert.deepEqual(cards.map(card => [card.status, card.reason, card.answeredText]), [
    ["superseded", "replacement", undefined], ["answered", undefined, "Next week"],
  ]);
  assert.deepEqual(chat.history.map(entry => entry.cardId), ["revision"]);
  assert.equal(chat.rows.filter(row => row.item.clientMessageId).length, 1);
});

test("restore repairs a pending predecessor of an already answered revision and leaves the next decision alone", async () => {
  const chat = revisions();
  await chat.followUp();
  const revision = chat.deck("revision", true);
  chat.ask("revision", "second", "reply");
  await chat.store.record(chat.agent.id, [{
    ...revision, originTurnId: "second", status: "answered", answeredAt: new Date().toISOString(),
    answeredText: "Next week",
  }]).then(result => result.saved);
  chat.add({ type: "user_message", text: "Next week", clientMessageId: "ask-inbox:answer:revision" }, "third");
  const sibling = { ...chat.card("other", 130), originTurnId: "third" };
  chat.ask("other", "third", "later");
  chat.agent.metadata[PENDING_CARDS_METADATA_KEY] = [
    ...parsePendingCardsMetadata(chat.agent.metadata), sibling,
  ];
  chat.agent.metadata[PENDING_CARD_METADATA_KEY] = sibling;
  chat.agent.metadata[PENDING_CARDS_SYNC_METADATA_KEY] = { mirrorCardId: "other" };
  // A crash after publishing the old card can leave its metadata pending.
  const original = parsePendingCardsMetadata(chat.agent.metadata)[0]!;
  await chat.store.record(chat.agent.id, [{
    ...original, status: "superseded", reason: "replacement", answeredAt: revision.createdAt,
  }]).then(result => result.saved);
  chat.restart();
  await restorePendingCards(chat.paseo, chat.callbacks);
  assert.deepEqual(chat.pending(), ["other"]);
  await restorePendingCards(chat.paseo, chat.callbacks);
  assert.deepEqual(chat.pending(), ["other"]);
  assert.deepEqual((await chat.settled(2)).map(card => card.status), ["superseded", "answered"]);
  assert.equal(chat.history.length, 0);
});

test("two matching decks in one turn are independent even after an answer and restart", async () => {
  const chat = revisions();
  await chat.post(chat.deck("one", false), "first");
  await chat.post(chat.deck("two", true), "first");
  await chat.reply("first");
  await chat.act("answer", "two");
  await chat.settled(1);
  chat.restart();
  await restorePendingCards(chat.paseo, chat.callbacks);
  assert.deepEqual(chat.pending(), ["one"]);
});

test("a client answering before restore cannot leave an older version open or submit it again", async () => {
  const chat = revisions();
  await chat.followUp();
  await chat.post(chat.deck("revision", true), "second");
  chat.faults.readsLeft = 0;
  await chat.reply("second");
  assert.deepEqual(chat.pending(), ["original", "revision"]);
  delete chat.faults.readsLeft;
  assert.equal((await chat.act("answer", "revision")).status, "answered");
  await chat.settled(2);
  assert.deepEqual(chat.pending(), []);
  assert.equal((await chat.act("answer", "original")).status, "stale");
});

test("a targeted replacement works with rewritten questions and leaves unrelated cards pending", async () => {
  const chat = revisions();
  await chat.post(chat.card("a", 1), "first");
  await chat.post(chat.card("b", 2), "first");
  await chat.reply("first");
  await chat.post({ ...chat.deck("revision", true), replacesCardId: "a" }, "second");
  await chat.reply("second");
  assert.deepEqual(chat.pending(), ["b", "revision"]);
  assert.equal((await chat.settled(1))[0]!.cardId, "a");
});

test("a second turn with positional ids or only one shared question is independent", async () => {
  const chat = revisions();
  await chat.post(chat.card("first-defaults", 1), "first");
  await chat.followUp();
  await chat.post(chat.card("more-defaults", 115), "second");
  const review = chat.deck("adjacent", true);
  await chat.post({ ...review, questions: review.questions.slice(2, 3) }, "second");
  await chat.reply("second");
  assert.equal(chat.pending().length, 4);
  await chat.settled(0);
});

test("an uncertain submission is preserved and its late receipt takes priority over a revision", async () => {
  const chat = revisions();
  await chat.followUp();
  chat.faults.send = async () => { throw new Error("socket closed"); };
  await assert.rejects(chat.act("answer", "original"));
  await chat.post(chat.deck("revision", true), "second");
  await chat.reply("second");
  assert.deepEqual(chat.pending(), ["original", "revision"]);
  chat.add({ type: "user_message", text: "Keep", clientMessageId: "ask-inbox:answer:original" }, "third");
  await chat.turnEnds("third");
  assert.equal((await chat.settled(1))[0]!.status, "answered");
  assert.deepEqual(chat.pending(), ["revision"]);
});

test("a revision found only in history needs evidence of a later turn", async () => {
  const chat = revisions();
  await chat.followUp();
  const card = chat.deck("revision", true);
  chat.ask("revision", "second", "later");
  chat.history.push({
    id: `${chat.agent.id}:revision:answered`, agentId: chat.agent.id, kind: "structured-question",
    action: "answered", handledAtMs: Date.now(), replyAtIso: card.createdAt, cardId: card.cardId,
    summary: "Revision", questions: card.questions, responseText: "Next week",
  } as HistoryLedgerRecord);
  chat.restart();
  // A stale device can submit before the reconnecting client's first restore.
  assert.equal((await chat.act("answer", "original")).status, "stale");
  assert.equal(chat.rows.filter(row => row.item.clientMessageId).length, 0);
  await restorePendingCards(chat.paseo, chat.callbacks);
  assert.deepEqual(chat.pending(), []);
  assert.deepEqual(chat.anchorsOf(await chat.settled(2)), ["first", "later"]);
});

test("a reply is found across pages", async () => {
  const chat = conversation(["one", "two"], 2);
  for (let turn = 2; turn < 6; turn += 1) {
    chat.add({ type: "user_message", text: "More" }, `t${turn}`);
    chat.add({ type: "assistant_message", text: "More", messageId: `m${turn}` }, `t${turn}`);
  }
  await chat.act("answer", "one");
  await chat.act("dismiss", "two");
  assert.deepEqual(chat.anchorsOf(await chat.settled(2)), ["m1", "m1"]);
});

test("two answers given back to back during a running turn stand under the reply that asked, before the answer returns", async () => {
  const chat = conversation(["one", "two"]);
  await chat.turnEnds("t1");
  await chat.settled(0);
  chat.turnStarts("t2");
  chat.add({ type: "assistant_message", text: "Working on something else", messageId: "m2" }, "t2");
  // Looking up what the history needs takes time, and the card must not wait for it.
  Object.assign(chat.agent, { labels: { "paseo.schedule-id": "nightly" } });
  Object.assign(chat.callbacks, {
    getScheduleName: () => new Promise((resolve) => { setTimeout(() => resolve("Nightly"), 10); }),
  });
  const shown: AskCardData[] = [];
  chat.store.subscribe(chat.agent.id, ({ upserts }) => { shown.push(...upserts); });
  // Its place is known since the asking turn ended, so an unreadable timeline cannot delay it.
  for (const id of ["one", "two"]) {
    const result = await chat.act("answer", id);
    assert.equal(result.status, "answered");
    assert.deepEqual([shown.at(-1)!.cardId, ...chat.anchorsOf(shown.slice(-1))], [id, "m1"]);
  }
  await chat.settled(2);
  assert.equal(shown.length, 2);
  await chat.turnEnds("t2");
  assert.deepEqual(chat.anchorsOf(await chat.settled(2)), ["m1", "m1"]);
  // Nothing is added to the conversation, so nothing can end up at its end.
  assert.deepEqual(chat.writtenRows, []);
});

test("an answered card keeps its options, choices and note, without the inbox context", async () => {
  const chat = conversation();
  await chat.act("answer");
  const [card] = await chat.settled(1);
  const shown = askCardDataSchema.parse(card);
  assert.equal(shown.questions[0]!.options[0]!.description, "No change");
  assert.deepEqual(shown.answers, {
    "q-1": { letters: ["B"], customText: "After the release" },
    "q-2": { letters: [], customText: "", skipped: true },
  });
  assert.equal(shown.context, undefined);
  assert.deepEqual(parsePendingCardsMetadata(chat.agent.metadata), []);
});

test("settled cards never add to the agent's metadata", async () => {
  const chat = conversation(["one", "two"]);
  await chat.act("answer", "one");
  await chat.act("answer", "two");
  await chat.settled(2);
  assert.equal(chat.agent.metadata[UNPUBLISHED_CARDS_METADATA_KEY], undefined);
});

test("the host pushes a settled card before the open card goes away", async () => {
  const chat = conversation();
  const seen: string[] = [];
  chat.store.subscribe(chat.agent.id, (change) => {
    seen.push(...change.upserts.map(({ status }) => status));
    seen.push(`open:${parsePendingCardsMetadata(chat.agent.metadata).length}`);
  });
  await chat.act("answer");
  await chat.settled(1);
  assert.deepEqual(seen.slice(0, 2), ["answered", "open:1"]);
});

test("a card survives a restart, and an ignored one can be reopened and answered again", async () => {
  const chat = conversation();
  await chat.act("dismiss");
  assert.equal((await chat.settled(1))[0]!.status, "dismissed");
  chat.restart();
  assert.equal((await chat.settled(1))[0]!.status, "dismissed");
  assert.equal((await chat.act("reopen")).status, "reopened");
  await chat.settled(0);
  await chat.act("answer");
  chat.restart();
  const [card] = await chat.settled(1);
  assert.equal(card!.status, "answered");
  assert.deepEqual(chat.anchorsOf([card!]), ["m1"]);
});

test("a dismissal the host refused, or that a crash cut short, leaves the card open", async () => {
  const chat = conversation();
  chat.faults.metadata = async () => { throw new Error("refused"); };
  chat.faults.metadataApplies = false;
  await assert.rejects(chat.act("dismiss"));
  delete chat.faults.metadata;
  await chat.settled(0);
  assert.equal(parsePendingCardsMetadata(chat.agent.metadata).length, 1);

  const open = parsePendingCardsMetadata(chat.agent.metadata)[0]!;
  await chat.store.record(chat.agent.id, [
    { ...open, status: "dismissed", answeredAt: new Date().toISOString() },
  ]);
  await placeSettledCards(chat.paseo, chat.agent.id, chat.callbacks);
  await chat.settled(0);
});

test("cards an earlier version left waiting in metadata move to their reply, once", async () => {
  const chat = conversation([]);
  const waiting = (cardId: string, index: number, status: "answered" | "dismissed") => ({
    ...chat.card(cardId, index), context: undefined, status, answeredAt: new Date().toISOString(),
    rowId: `${cardId}:later`, rowPlaced: true,
  });
  chat.ask("one", "t2", "m-one");
  chat.ask("two", "t3", "m-two");
  chat.agent.metadata[UNPUBLISHED_CARDS_METADATA_KEY] = [
    waiting("one", 0, "answered"), waiting("two", 1, "dismissed"),
  ];
  chat.turnStarts("t4");
  await restorePendingCards(chat.paseo, chat.callbacks);
  assert.deepEqual(chat.anchorsOf(await chat.settled(2)), ["m-one", "m-two"]);
  assert.equal(chat.agent.metadata[UNPUBLISHED_CARDS_METADATA_KEY], undefined);
  await restorePendingCards(chat.paseo, chat.callbacks);
  await chat.settled(2);
});

test("a waiting ignored card that an older version reopened and answered comes back as answered", async () => {
  const chat = conversation([]);
  chat.ask("card", "t2", "m-card");
  chat.agent.metadata[UNPUBLISHED_CARDS_METADATA_KEY] = [
    { ...chat.card("card", 0), status: "dismissed", answeredAt: new Date().toISOString() },
  ];
  chat.add({ type: "user_message", text: "1. B. Change", clientMessageId: "ask-inbox:answer:card" }, "t3");
  await restorePendingCards(chat.paseo, chat.callbacks);
  const [card] = await chat.settled(1);
  assert.equal(card!.status, "answered");
  assert.equal(card!.answeredText, "1. B. Change");
});

test("cards decided before this version come from the decision history and are placed on first use", async () => {
  const chat = conversation([]);
  chat.ask("old", "t2", "m-old");
  chat.history.push({
    id: `${chat.agent.id}:old:answered`, agentId: chat.agent.id, kind: "structured-question", action: "answered",
    handledAtMs: Date.now(), replyAtIso: chat.card("old", 0).createdAt, cardId: "old", summary: "Old",
    questions: chat.card("old", 0).questions, responseText: "1. A. Keep",
    answers: { "q-1": { letters: ["A"], customText: "" } },
  } as never);
  await placeSettledCards(chat.paseo, chat.agent.id, chat.callbacks);
  const [card] = await chat.settled(1);
  assert.equal(card!.answers!["q-1"]!.letters[0], "A");
  assert.deepEqual(chat.anchorsOf([card!]), ["m-old"]);
});

test("a card is placed inside its own part of the conversation", async () => {
  const chat = conversation([]);
  // A message sent into the running turn starts a new part on screen, so a later reply is not the asking one.
  chat.ask("steered", "t2", "m-asked");
  chat.add({ type: "user_message", text: "Also check this" }, "t2");
  chat.add({ type: "assistant_message", text: "Checked", messageId: "m-steered" }, "t2");
  // A turn can also end on the question itself, without a reply.
  chat.ask("silent", "t3", null);
  chat.add({ type: "user_message", text: "Next" }, "t4");
  chat.add({ type: "assistant_message", text: "Sure", messageId: "m4" }, "t4");
  // Rewinding removes the question from the conversation, and its card with it.
  const cards = ["steered", "silent", "rewound"].map((id, index) => ({
    ...chat.card(id, index), originTurnId: id === "rewound" ? "gone" : null,
    status: "answered" as const, answeredAt: new Date().toISOString(),
  }));
  await chat.store.record(chat.agent.id, cards);
  await placeSettledCards(chat.paseo, chat.agent.id, chat.callbacks);
  assert.deepEqual(chat.anchorsOf(await chat.settled(3)), ["m-asked", "call-silent", null]);
});

test("a card settled before its own turn ends waits for the reply that ends it", async () => {
  const chat = conversation();
  const reply = chat.rows.pop()!;
  chat.turnStarts("t1");
  await chat.act("dismiss");
  assert.deepEqual(chat.anchorsOf(await chat.settled(1)), [undefined]);
  chat.rows.push(reply);
  // The host still names the turn as active while it reports the end.
  await reconcileTurn(chat.paseo, chat.agent as never, "t1", true, "completed", chat.callbacks);
  assert.deepEqual(chat.anchorsOf(await chat.settled(1)), ["m1"]);
});

test("a timeline that cannot be read never blocks the answer, and the card is placed later", async () => {
  const chat = conversation();
  await chat.act("dismiss");
  await chat.act("reopen");
  chat.faults.readsLeft = 1;
  assert.equal((await chat.act("answer")).status, "answered");
  await new Promise((resolve) => setTimeout(resolve, 20));
  delete chat.faults.readsLeft;
  await placeSettledCards(chat.paseo, chat.agent.id, chat.callbacks);
  assert.deepEqual(chat.anchorsOf(await chat.settled(1)), ["m1"]);
});

test("a refused answer leaves the card open and records nothing as answered", async () => {
  const chat = conversation();
  let shownWhileSending = -1;
  for (const message of ["Agent message delivery is closed", "socket closed"]) {
    chat.faults.send = async () => {
      shownWhileSending = (await chat.store.list(chat.agent.id)).length;
      throw new Error(message);
    };
    await assert.rejects(chat.act("answer"));
    assert.equal(shownWhileSending, 0);
    await chat.settled(0);
    assert.equal(parsePendingCardsMetadata(chat.agent.metadata).length, 1);
  }
});

test("an answer that could not be recorded is not sent and can be tried again", async () => {
  const chat = conversation();
  let failures = 1;
  chat.faults.metadata = async () => {
    // The host applied the write, and only its reply was lost.
    if (failures-- > 0) throw new Error("timed out");
  };
  await assert.rejects(chat.act("answer"));
  assert.equal(chat.rows.some((row) => row.item.clientMessageId), false);
  assert.equal((await chat.act("answer")).status, "answered");
  await chat.settled(1);
});

test("two answers recovered in one pass both keep their card", async () => {
  const chat = conversation(["one", "two"]);
  for (const id of ["one", "two"]) {
    chat.faults.send = async () => { throw new Error("socket closed"); };
    await assert.rejects(chat.act("answer", id));
    chat.add({ type: "user_message", text: "1. B. Change", clientMessageId: `ask-inbox:answer:${id}` }, "t2");
  }
  await chat.turnEnds("t2");
  assert.deepEqual((await chat.settled(2)).map(({ status }) => status), ["answered", "answered"]);
});

test("stored cards with a repeated question id keep one answer per question", () => {
  const chat = conversation();
  const stored = (chat.agent.metadata[PENDING_CARDS_METADATA_KEY] as AskCardData[])[0]!;
  stored.questions[1]!.id = "q-1";
  const [card] = parsePendingCardsMetadata(chat.agent.metadata);
  assert.equal(new Set(card!.questions.map(({ id }) => id)).size, 2);
  assert.equal(card!.questions[0]!.id, "q-1");
});

const settledAs = (card: AskCardData, status: "answered" | "dismissed", extra: object = {}) => ({
  ...card, context: undefined, status, answeredAt: new Date().toISOString(), ...extra,
});

test("a question that a wrapper tool asked is found, and output that only quotes a card is not", async () => {
  const chat = conversation([]);
  const said = (cardId: string) => `ask_user_async: Interactive question registered (cardId: ${cardId}).`;
  // Direct ask_user_async calls resolve via structuredContent.cardId even when text omits `(cardId: ...)`.
  chat.add({
    type: "tool_call", callId: "call-structured", name: "mcp__paseo__ask_user_async", status: "completed",
    detail: {
      type: "unknown",
      input: {},
      output: { text: "Registered.", structuredContent: { cardId: "structured-card", status: "pending" } },
    },
  }, "t1");
  chat.add({ type: "assistant_message", text: "Structured reply", messageId: "m-structured" }, "t1");
  const wrapped = (callId: string, cardId: string, turnId: string) => chat.add({
    type: "tool_call", callId, name: "call_mcp_tool", status: "completed",
    detail: { type: "shell", command: "MCP Tool ask_user_async", output: said(cardId) },
  }, turnId);
  wrapped("call-1", "asked", "t2");
  chat.add({ type: "assistant_message", text: "Which one?", messageId: "m-asked" }, "t2");
  chat.add({ type: "user_message", text: "Show me the log" }, "t3");
  wrapped("call-2", "rewound", "t3");
  wrapped("call-3", "long-ago", "t3");
  chat.add({ type: "assistant_message", text: "Here is the log", messageId: "m-log" }, "t3");
  await chat.store.record(chat.agent.id, [
    settledAs(chat.card("structured-card", 0), "answered", { originTurnId: "t1" }),
    settledAs(chat.card("asked", 1), "answered", { originTurnId: "t2" }),
    settledAs(chat.card("rewound", 2), "answered", { originTurnId: "gone" }),
    settledAs(chat.card("long-ago", 3), "answered", { createdAt: new Date(Date.now() - 3_600_000).toISOString() }),
  ]);
  const cards = await chat.settled(4);
  assert.deepEqual(
    Object.fromEntries(cards.map((card) => [card.cardId, chat.anchorsOf([card])[0]])),
    { "structured-card": "m-structured", asked: "m-asked", rewound: null, "long-ago": null },
  );
});

test("a message from another agent starts a new part, like a person's", async () => {
  const chat = conversation();
  chat.add({
    type: "tool_call", callId: "in", name: "agent_message", status: "completed", detail: { type: "unknown" },
    agentMessage: { event: "message", text: "Done with my part" },
  }, "t1");
  chat.add({ type: "assistant_message", text: "Thanks", messageId: "m-thanks" }, "t1");
  await chat.act("dismiss");
  assert.deepEqual(chat.anchorsOf(await chat.settled(1)), ["m1"]);
});

test("a reply that reaches the timeline after the turn ended still gets the card", async () => {
  const chat = conversation();
  const [, , question, reply] = chat.rows.splice(0);
  await chat.act("dismiss");
  assert.deepEqual(chat.anchorsOf(await chat.settled(1)), [null]);
  chat.rows.push(question!);
  assert.deepEqual(chat.anchorsOf(await chat.settled(1)), ["call-card"]);
  chat.rows.push(reply!);
  assert.deepEqual(chat.anchorsOf(await chat.settled(1)), ["m1"]);
  // A rewind afterwards does not move it again.
  chat.rows.splice(0);
  assert.deepEqual(chat.anchorsOf(await chat.settled(1)), ["m1"]);
});

test("a reply with the same id and text as another one is told apart by its time", async () => {
  const chat = conversation([]);
  chat.add({ type: "assistant_message", text: "Ok", messageId: "same" }, "t2");
  chat.askRow("card", "t2");
  chat.add({ type: "assistant_message", text: "Ok", messageId: "same" }, "t2");
  await chat.store.record(chat.agent.id, [settledAs(chat.card("card", 0), "answered")]);
  const [card] = await chat.settled(1);
  assert.deepEqual({ repeated: true, at: chat.rows.at(-1)!.timestamp }, {
    repeated: (card!.anchor as { repeated?: boolean }).repeated, at: (card!.anchor as { at: string }).at,
  });
});

test("a message id longer than the contract allows never breaks the card", async () => {
  const chat = conversation([]);
  chat.ask("card", "t2", "x".repeat(300));
  await chat.store.record(chat.agent.id, [settledAs(chat.card("card", 0), "answered")]);
  const [card] = await chat.settled(1);
  assert.ok(card!.anchor && "contentHash" in card!.anchor);
  askCardDataSchema.parse(card);
});

test("an open card knows the reply it stood under, and when later messages pushed that reply away", async () => {
  const chat = conversation(["one", "two"], 2);
  const { timeline } = (chat.paseo as { agents: { ref(): { timeline: Parameters<typeof readCardOrigin>[0] } } }).agents.ref();
  const origin = (cardId: string) => readCardOrigin(timeline, { ...chat.card(cardId, 0), originTurnId: "t1" });
  const original = { text: "Which route?", at: chat.rows.at(-1)!.timestamp };
  assert.deepEqual(await origin("one"), { buried: false, original });
  chat.add({ type: "tool_call", callId: "late", name: "shell", status: "completed", detail: { type: "unknown" } }, "t1");
  assert.deepEqual(await origin("two"), { buried: false, original });
  for (let turn = 2; turn < 6; turn += 1) {
    chat.add({
      type: "tool_call", callId: `in-${turn}`, name: "agent_message", status: "completed", detail: { type: "unknown" },
      agentMessage: { event: "message", text: "Task finished" },
    }, `t${turn}`);
    assert.deepEqual(await origin("one"), { buried: true, original });
    chat.add({ type: "assistant_message", text: `Report ${turn}`, messageId: `m${turn}` }, `t${turn}`);
  }
  assert.deepEqual(await origin("two"), { buried: true, original });
});

test("an open card without a reply of its own never claims a later one", async () => {
  const chat = conversation([]);
  const { timeline } = (chat.paseo as { agents: { ref(): { timeline: Parameters<typeof readCardOrigin>[0] } } }).agents.ref();
  const origin = () => readCardOrigin(timeline, { ...chat.card("card", 0), originTurnId: "t2" });
  chat.askRow("card", "t2");
  assert.deepEqual(await origin(), { buried: false, original: null });
  chat.add({ type: "user_message", text: "Something else" }, "t3");
  chat.add({ type: "assistant_message", text: "Sure", messageId: "m3" }, "t3");
  assert.deepEqual(await origin(), { buried: true, original: null });
  chat.rows.splice(0, 1);
  assert.deepEqual(await origin(), { buried: true, original: null });
});

test("a very long conversation is read only so far", async () => {
  const chat = conversation([], 2);
  for (let index = 0; index < 150; index += 1) chat.add({ type: "assistant_message", text: "More", messageId: `m${index}` }, "t2");
  chat.rows.forEach((row) => { row.timestamp = new Date().toISOString(); });
  await chat.store.record(chat.agent.id, [settledAs(chat.card("card", 0), "answered", { originTurnId: "t0" })]);
  chat.faults.readsLeft = 50;
  assert.deepEqual(chat.anchorsOf(await chat.settled(1)), [null]);
});

test("a request for an earlier opening of a card never settles the one that was opened since", async () => {
  const chat = conversation();
  const opened = parsePendingCardsMetadata(chat.agent.metadata)[0]!;
  await chat.act("dismiss", "card", opened.createdAt);
  await chat.act("reopen");
  await assert.rejects(chat.act("answer", "card", opened.createdAt));
  await assert.rejects(chat.act("dismiss", "card", opened.createdAt));
  assert.equal(chat.rows.some((row) => row.item.clientMessageId), false);
  const [reopened] = parsePendingCardsMetadata(chat.agent.metadata);
  assert.equal((await chat.act("answer", "card", reopened!.reopenedAt)).status, "answered");
  await chat.settled(1);
});

test("a dismissal the host applied without confirming it still counts", async () => {
  const chat = conversation();
  let failures = 1;
  chat.faults.metadata = async () => { if (failures-- > 0) throw new Error("timed out"); };
  assert.equal((await chat.act("dismiss")).status, "dismissed");
  assert.equal((await chat.settled(1))[0]!.status, "dismissed");
  assert.equal(chat.history.length, 1);
});

test("reopening that a crash cut short leaves no ignored copy behind", async () => {
  const chat = conversation();
  await chat.act("dismiss");
  const [ignored] = await chat.settled(1);
  const [record] = chat.history;
  await chat.act("reopen");
  chat.history.push(record!);
  await chat.store.record(chat.agent.id, [ignored!]);
  chat.restart();
  await chat.settled(0);
  assert.equal(chat.history.length, 0);
});

test("an answer the disk refused survives a restart, and is not sent again", async () => {
  const chat = conversation();
  await chat.settled(0);
  rmSync(chat.directory, { recursive: true });
  writeFileSync(chat.directory, "not a directory");
  await chat.act("answer");
  await chat.settled(1);
  rmSync(chat.directory);
  chat.history.splice(0);
  chat.restart();
  const [card] = await chat.settled(1);
  assert.equal(card!.status, "answered");
  assert.equal(chat.agent.metadata[UNPUBLISHED_CARDS_METADATA_KEY], undefined);
  assert.equal(chat.rows.filter((row) => row.item.clientMessageId).length, 1);
});

test("waiting cards that cannot be checked or read stay in metadata for the next time", async () => {
  const chat = conversation([]);
  chat.ask("ignored", "t2", "m-ignored");
  chat.ask("answered", "t3", "m-answered");
  chat.add({ type: "user_message", text: "1. B. Change", clientMessageId: "ask-inbox:answer:ignored" }, "t4");
  const damaged = { cardId: "damaged" };
  chat.agent.metadata[UNPUBLISHED_CARDS_METADATA_KEY] = [
    settledAs(chat.card("ignored", 0), "dismissed"), damaged,
    settledAs(chat.card("answered", 1), "superseded" as never, { reason: "replacement" }),
  ];
  chat.faults.readsLeft = 0;
  await placeSettledCards(chat.paseo, chat.agent.id, chat.callbacks);
  assert.deepEqual((await chat.store.list(chat.agent.id)).map(({ cardId, reason }) => [cardId, reason]), [["answered", "replacement"]]);
  delete chat.faults.readsLeft;
  assert.deepEqual((await chat.settled(2)).map(({ status }) => status), ["answered", "superseded"]);
  assert.deepEqual(chat.agent.metadata[UNPUBLISHED_CARDS_METADATA_KEY], [damaged]);
});

test("cards of two conversations moved at the same time are both on disk when the cache is full", async () => {
  const directory = mkdtempSync(join(tmpdir(), "settled-cards-"));
  const store = new ServerSettledCardStore({ directory, readHistory: async () => [] });
  for (let index = 0; index < 64; index += 1) {
    store.subscribe(`watched-${index}`, () => {});
    await store.list(`watched-${index}`);
  }
  const card = settledAs(conversation().card("card", 0), "answered") as AskCardData;
  const saved = await Promise.all(["a", "b"].map(async (id) => (await store.record(id, [card])).saved));
  assert.deepEqual(saved, [true, true]);
  const reopened = new ServerSettledCardStore({ directory, readHistory: async () => [] });
  assert.deepEqual([(await reopened.list("a")).length, (await reopened.list("b")).length], [1, 1]);
  // The next card must not start from a file that the previous one has not reached yet.
  const next = { ...card, cardId: "next" };
  await store.record("c", [card]);
  await (await store.record("c", [next])).saved;
  assert.equal((await reopened.list("c")).length, 2);
});

test("a full disk keeps the cards in memory and writes them once there is room", async (t) => {
  const directory = join(mkdtempSync(join(tmpdir(), "settled-cards-")), "cards");
  writeFileSync(directory, "not a directory");
  const store = new ServerSettledCardStore({ directory, readHistory: async () => [], retryDelayMs: 20 });
  const card = { ...conversation().card("card", 0), status: "answered" as const, answeredAt: new Date().toISOString() };
  await assert.rejects(store.list("agent"), { code: "ENOTDIR" });
  rmSync(directory);
  await store.list("agent");
  writeFileSync(directory, "not a directory");
  assert.equal(await (await store.record("agent", [card])).saved, false);
  assert.equal((await store.list("agent")).length, 1);
  rmSync(directory);
  try {
    await t.waitFor(async () => {
      const reopened = new ServerSettledCardStore({ directory, readHistory: async () => [] });
      assert.equal((await reopened.list("agent")).length, 1);
    });
  } finally {
    await store.dispose();
  }
});

test("shutdown drains both cold and already queued settlements before a replacement opens", async () => {
  const directory = mkdtempSync(join(tmpdir(), "settled-cards-dispose-"));
  const open = () => new ServerSettledCardStore({
    directory,
    readHistory: async () => [],
    overlayFeedback: async (_, card) => card,
  });
  try {
    const store = open();
    const card = settledAs(conversation().card("card", 0), "answered") as AskCardData;
    const queued = await store.record("warm", [card]);
    const loading = store.record("cold", [card]);
    await store.dispose();
    const reopened = open();
    for (const id of ["warm", "cold"]) {
      assert.deepEqual((await reopened.list(id)).map((c) => c.cardId), ["card"]);
    }
    assert.equal(await queued.saved, true);
    assert.equal(await (await loading).saved, true);
    assert.equal(await (await store.record("late", [card])).saved, false);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("shutdown retries a reopened card when storage returns before the retry timer", async () => {
  const root = mkdtempSync(join(tmpdir(), "settled-retry-"));
  const directory = join(root, "cards");
  const open = () => new ServerSettledCardStore({ directory, readHistory: async () => [], retryDelayMs: 60_000 });
  const store = open();
  try {
    const card = settledAs(conversation().card("card", 0), "dismissed") as AskCardData;
    assert.equal(await (await store.record("agent", [card])).saved, true);
    const backup = join(root, "backup");
    renameSync(directory, backup);
    writeFileSync(directory, "temporarily unavailable");
    await store.remove("agent", [card.cardId]);
    rmSync(directory);
    renameSync(backup, directory);
    await store.dispose();
    assert.equal(await open().getCard("agent", card.cardId), null);
  } finally {
    await store.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});
