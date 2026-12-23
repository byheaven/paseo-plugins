import assert from "node:assert/strict";
import test from "node:test";
import {
  ASK_CARD_TIMELINE_KIND,
  askCardDataSchema,
  parsePendingCardsMetadata,
  PENDING_CARDS_METADATA_KEY,
  type AskCardData,
} from "../shared/ask-card.ts";
import { actOnAskCard, reconcileTurn, restorePendingCards } from "./card-state.ts";
import { buildSettledCard } from "./settled-card-rows.ts";

type Row = {
  seqStart: number;
  turnId: string | null;
  timestamp: string;
  item: Record<string, unknown> & { type: string };
};

/** A conversation that keeps rows the way the host does: a plugin row with a known id is replaced in place. */
function conversation(cardIds: string[] = ["card"]) {
  const card = (cardId: string, index: number): AskCardData => ({
    cardId,
    createdAt: new Date(Date.now() - 60_000 + index).toISOString(),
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
    lastUserMessageAt: null as string | null,
    metadata: { [PENDING_CARDS_METADATA_KEY]: cardIds.map(card) } as Record<string, unknown>,
  };
  const rows: Row[] = [];
  const queued: { id: string; text: string }[] = [];
  const queue = { held: false };
  const faults: {
    append?: (data: AskCardData) => Promise<void>;
    send?: () => Promise<never>;
    metadata?: (patch: Record<string, unknown>) => Promise<void>;
  } = {};
  const add = (item: Row["item"], turnId: string | null) => {
    rows.push({ seqStart: rows.length + 1, turnId, timestamp: new Date().toISOString(), item });
  };
  add({ type: "assistant_message", text: "Which route?" }, "t1");
  const paseo = {
    agents: {
      list: async () => ({ entries: [{ agent }], pageInfo: { hasMore: false } }),
      ref: () => ({
        refresh: async () => ({ agent: { ...agent } }),
        async setMetadata(patch: Record<string, unknown>) {
          // Like the host, replace the object: a snapshot taken earlier must stay as it was.
          const next = { ...agent.metadata, ...structuredClone(patch) };
          for (const [key, value] of Object.entries(patch)) if (value === null) delete next[key];
          agent.metadata = next;
          await faults.metadata?.(patch);
        },
        async send(text: string, options: { messageId: string }) {
          await faults.send?.();
          if (agent.activeTurn) queued.push({ id: options.messageId, text });
          else add({ type: "user_message", text, clientMessageId: options.messageId }, "answer");
        },
        queue: { list: async () => ({ held: queue.held, items: queued }) },
        timeline: {
          async append(item: Row["item"] & { id: string; data: unknown }) {
            await faults.append?.(item.data as AskCardData);
            const known = rows.find((row) => row.item.type === "plugin" && row.item.id === item.id);
            const stored = structuredClone(item);
            if (known) known.item = stored;
            else add(stored, null);
            return { seq: rows.length };
          },
          refetch: async () => ({
            error: null, epoch: "1", staleCursor: false, gap: false, hasOlder: false, hasNewer: false,
            startCursor: null, endCursor: null, agent, window: { maxSeq: rows.length }, entries: rows,
          }),
        },
      }),
    },
  } as never;
  const turnEnds = (turnId: string) => {
    agent.status = "idle";
    agent.activeTurn = null;
    return reconcileTurn(paseo, agent as never, turnId, true, "completed");
  };
  const turnStarts = (turnId: string) => {
    agent.status = "running";
    agent.activeTurn = { turnId };
  };
  const act = (action: "answer" | "dismiss" | "reopen", cardId = "card") =>
    actOnAskCard(
      action === "answer"
        ? {
            action, agentId: agent.id, cardId, answerText: "1. B. Change\n2. 跳过",
            answers: {
              "q-1": { letters: ["B"], customText: "After the release" },
              "q-2": { letters: [], customText: "", skipped: true },
            },
          }
        : { action, agentId: agent.id, cardId },
      paseo,
    );
  /** Apps never draw a relocated row. */
  const shownCards = () =>
    rows.flatMap(({ item }) => {
      const data = item.data as AskCardData | undefined;
      return data && data.reason !== "relocated" ? [data] : [];
    });
  const settled = async (count: number) => {
    // Answers settle after the call returns. The next serialized call waits for them.
    await actOnAskCard({ action: "dismiss", agentId: agent.id, cardId: "none" }, paseo);
    const cards = shownCards();
    assert.equal(cards.length, count);
    return cards;
  };
  const order = () =>
    rows.flatMap(({ item }) => {
      if (item.type !== "plugin") return [item.type];
      const data = item.data as AskCardData;
      return data.reason === "relocated" ? [] : [`card:${data.cardId}`];
    });
  return { act, add, card, agent, faults, order, paseo, queue, queued, rows, settled, shownCards, turnEnds, turnStarts };
}

test("answering leaves one complete card directly above the answer", async () => {
  const chat = conversation();
  assert.equal((await chat.act("answer")).status, "answered");
  const [card] = await chat.settled(1);
  assert.deepEqual(chat.order(), ["assistant_message", "card:card", "user_message"]);
  assert.equal(chat.rows[1]!.item.kind, ASK_CARD_TIMELINE_KIND);
  const shown = askCardDataSchema.parse(card);
  assert.equal(shown.status, "answered");
  assert.equal(shown.questions.length, 2);
  assert.equal(shown.questions[0]!.options[0]!.description, "No change");
  assert.deepEqual(shown.answers, {
    "q-1": { letters: ["B"], customText: "After the release" },
    "q-2": { letters: [], customText: "", skipped: true },
  });
  assert.equal(shown.context, undefined);
  assert.deepEqual(parsePendingCardsMetadata(chat.agent.metadata), []);
});

test("a card settled while a turn runs waits for the conversation to rest, or it would fold into Steps", async () => {
  const chat = conversation(["one", "two"]);
  chat.turnStarts("t2");
  await chat.act("answer", "one");
  await chat.act("dismiss", "two");
  await chat.settled(0);
  // The queued answer starts its own turn as soon as this one ends.
  await chat.turnEnds("t2");
  await chat.settled(0);
  const answer = chat.queued.pop()!;
  chat.add({ type: "user_message", text: answer.text, clientMessageId: answer.id }, "t3");
  chat.add({ type: "assistant_message", text: "Done" }, "t3");
  await chat.turnEnds("t3");
  assert.deepEqual((await chat.settled(2)).map(({ cardId, status }) => [cardId, status]), [
    ["one", "answered"], ["two", "dismissed"],
  ]);
  await chat.turnEnds("t3");
  await chat.settled(2);
  assert.deepEqual(chat.order().slice(-3), ["assistant_message", "card:one", "card:two"]);
});

test("a reopened card reuses its row, and only one state is ever kept", async () => {
  const chat = conversation();
  await chat.act("dismiss");
  assert.equal((await chat.settled(1))[0]!.status, "dismissed");
  assert.equal((await chat.act("reopen")).status, "reopened");
  await chat.act("answer");
  const [card] = await chat.settled(1);
  assert.equal(card!.status, "answered");
  assert.deepEqual(parsePendingCardsMetadata(chat.agent.metadata), []);
});

test("reopening a card that still waits for its row never shows it as ignored", async () => {
  const chat = conversation();
  chat.turnStarts("t2");
  await chat.act("dismiss");
  await chat.act("reopen");
  await chat.turnEnds("t2");
  await chat.settled(0);
  assert.equal(parsePendingCardsMetadata(chat.agent.metadata).length, 1);
});

test("a card row that cannot be written never blocks the answer and is written after a restart", async () => {
  for (const append of [
    async () => { throw new Error("Unknown agent"); },
    () => new Promise<never>(() => {}),
  ]) {
    const chat = conversation();
    chat.faults.append = append;
    const startedAt = Date.now();
    assert.equal((await chat.act("answer")).status, "answered");
    assert.ok(Date.now() - startedAt < 4_000);
    await chat.settled(0);
    delete chat.faults.append;
    await restorePendingCards(chat.paseo);
    assert.equal((await chat.settled(1))[0]!.status, "answered");
    assert.equal(chat.rows.filter((row) => row.item.type === "user_message").length, 1);
  }
});

test("a refused answer leaves the card open and records nothing as answered", async () => {
  const chat = conversation();
  chat.faults.send = async () => { throw new Error("Agent message delivery is closed"); };
  await assert.rejects(chat.act("answer"));
  assert.equal(parsePendingCardsMetadata(chat.agent.metadata).length, 1);
  await chat.settled(0);
  delete chat.faults.send;
  await chat.act("answer");
  await chat.settled(1);
  assert.deepEqual(chat.order(), ["assistant_message", "card:card", "user_message"]);
});

test("nothing says the card was answered before the agent has the answer", async () => {
  const chat = conversation();
  let shownWhileSending = -1;
  chat.faults.send = async () => {
    shownWhileSending = chat.shownCards().length;
    throw new Error("socket closed");
  };
  await assert.rejects(chat.act("answer"));
  assert.equal(shownWhileSending, 0);
  await chat.settled(0);
});

test("an answer that could not be recorded is not sent and can be tried again", async () => {
  const chat = conversation();
  let failures = 1;
  chat.faults.metadata = async () => {
    // The host applied the write, and only its reply was lost.
    if (failures-- > 0) throw new Error("timed out");
  };
  await assert.rejects(chat.act("answer"));
  assert.equal(chat.rows.some((row) => row.item.type === "user_message"), false);
  assert.equal((await chat.act("answer")).status, "answered");
  await chat.settled(1);
});

test("a prompt that arrives while the row is written moves the card below that turn", async () => {
  const chat = conversation();
  chat.faults.append = async () => {
    delete chat.faults.append;
    chat.turnStarts("t2");
    chat.agent.lastUserMessageAt = new Date().toISOString();
  };
  await chat.act("dismiss");
  await chat.settled(0);
  chat.add({ type: "assistant_message", text: "Done" }, "t2");
  await chat.turnEnds("t2");
  await chat.settled(1);
  assert.deepEqual(chat.order(), ["assistant_message", "assistant_message", "card:card"]);
  // Reopening and answering must find that row again, not the abandoned one.
  await chat.act("reopen");
  await chat.act("answer");
  await chat.settled(1);
  assert.deepEqual(chat.order(), [
    "assistant_message", "assistant_message", "card:card", "user_message",
  ]);
});

test("a queue held after a stop does not keep the card away", async () => {
  const chat = conversation();
  chat.queue.held = true;
  chat.queued.push({ id: "later", text: "Later" });
  await chat.act("dismiss");
  await chat.settled(1);
});

test("one row the host refuses does not keep other cards out of the chat", async () => {
  const chat = conversation(["one", "two", "three"]);
  chat.turnStarts("t2");
  for (const id of ["one", "two", "three"]) await chat.act("dismiss", id);
  chat.faults.append = async (data) => {
    if (data.cardId === "one") throw new Error("refused");
  };
  await chat.turnEnds("t2");
  assert.deepEqual((await chat.settled(2)).map(({ cardId }) => cardId), ["two", "three"]);
  delete chat.faults.append;
  await chat.turnEnds("t2");
  await chat.settled(3);
});

test("a failed row is written again while the conversation stays idle", async () => {
  const chat = conversation();
  let failures = 1;
  chat.faults.append = async () => {
    if (failures-- > 0) throw new Error("refused");
  };
  await chat.act("dismiss");
  await chat.settled(0);
  await new Promise((resolve) => setTimeout(resolve, 2_300));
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

test("an ignored card that an older version reopened and answered comes back as answered", async () => {
  const chat = conversation();
  chat.turnStarts("t2");
  await chat.act("dismiss");
  chat.add({ type: "user_message", text: "1. B. Change", clientMessageId: "ask-inbox:answer:card" }, "t3");
  chat.agent.status = "idle";
  chat.agent.activeTurn = null;
  await restorePendingCards(chat.paseo);
  const [card] = await chat.settled(1);
  assert.equal(card!.status, "answered");
  assert.equal(card!.answeredText, "1. B. Change");
});

test("apps from before structured answers still get the answer as text", async () => {
  const chat = conversation();
  await chat.act("answer");
  assert.equal((await chat.settled(1))[0]!.answeredText, "1. B. Change\n2. 跳过");
});

test("a long note stays whole while the row has room", () => {
  const note = "n".repeat(8_000);
  const settled = buildSettledCard(conversation().card("card", 0), {
    status: "answered", settledAt: new Date().toISOString(), answer: "answer",
    answers: { "q-1": { letters: ["A"], customText: note } },
  });
  assert.equal(settled.answers!["q-1"]!.customText, note);
});

test("stored cards with a repeated question id keep one answer per question", () => {
  const chat = conversation();
  const stored = (chat.agent.metadata[PENDING_CARDS_METADATA_KEY] as AskCardData[])[0]!;
  stored.questions[1]!.id = "q-1";
  const [card] = parsePendingCardsMetadata(chat.agent.metadata);
  assert.equal(new Set(card!.questions.map(({ id }) => id)).size, 2);
  assert.equal(card!.questions[0]!.id, "q-1");
});

test("the largest card a tool can post stays inside the host's row limit and keeps the choice", () => {
  const wide = "选".repeat(200);
  const questions = Array.from({ length: 8 }, (_, index) => ({
    id: `q-${index + 1}`, number: index + 1, title: "题".repeat(480), multiSelect: false, allowCustom: true,
    options: ["A", "B", "C", "D", "E", "F", "G", "H"].map((letter) => ({
      letter, label: wide, description: "述".repeat(480), recommended: letter === "A",
    })),
  }));
  const answers = Object.fromEntries(
    questions.map(({ id }) => [id, { letters: ["B"], customText: "补".repeat(8_000) }]),
  );
  const settled = buildSettledCard(
    { cardId: "big", createdAt: new Date().toISOString(), status: "pending", questions },
    { status: "answered", settledAt: new Date().toISOString(), answer: "answer", answers },
  );
  assert.ok(Buffer.byteLength(JSON.stringify(settled)) <= 64 * 1024);
  const shown = askCardDataSchema.parse(settled);
  assert.equal(shown.questions.flatMap((question) => question.options).length, 64);
  assert.ok(shown.questions.every(({ id }) => shown.answers![id]!.letters[0] === "B"));
  assert.ok(shown.answers!["q-1"]!.customText.length > 0);
});
