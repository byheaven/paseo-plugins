import { afterEach, beforeEach, expect, jest, mock, test } from "bun:test";
import { Window } from "happy-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, createElement as h } from "react";
import {
  PENDING_CARDS_METADATA_KEY,
  normalizeAskUserQuestions,
  type AskCardData,
  type AskCardOrigin,
} from "../shared/ask-card";
import { makeMessageContentHash } from "../shared/chat-annotations";
import type { SettledCardEvent } from "../shared/rpc";
import { resetDraftStoreForTests } from "./draft-store";

let win = new Window();
Object.assign(globalThis, { window: win, document: win.document });
const { createRoot } = await import("react-dom/client");

const theme = { colors: { accent: "#2875de", surface0: "#eee", surface1: "#fff" } };
const box = ({ children, testID, accessibilityState }) =>
  h("div", { "data-id": testID, "data-selected": accessibilityState?.selected }, children);
let answered: AskCardData | undefined;
let metadata: Record<string, unknown> = {};
let sent = 0;
let lastSubmittedFeedback: string | undefined;
let toggleCalls: Array<Record<string, unknown>> = [];
let delivery: Promise<void> | undefined;
let agentStatus = "idle";
let origins: Record<string, AskCardOrigin> = {};
let originReads: string[] = [];
const readOrigin = async ({ cardId }: { cardId: string }) => {
  originReads.push(cardId);
  if (!origins[cardId]) throw new Error("timeline unavailable");
  return origins[cardId];
};

mock.module("react-native", () => ({
  Platform: { OS: "web" },
  View: box, Text: box,
  Pressable: ({ children, disabled, onPress, accessibilityLabel, accessibilityState }) =>
    h("button", {
      disabled, onClick: onPress, "aria-label": accessibilityLabel, "aria-expanded": accessibilityState?.expanded,
      "aria-current": accessibilityState?.selected,
    }, children),
}));
const Modal = Object.assign(
  ({ title, children }) => h("section", { "data-id": "modal" }, h("h2", null, title), children),
  { Content: ({ children }) => children },
);
mock.module("@getpaseo/plugin/client/ui", () => ({
  Modal,
  Icon: () => null, Markdown: ({ children }) => h("p", null, children), useToast: () => ({ error() {}, show() {} }), TextInput: () => h("textarea"),
}));
mock.module("@getpaseo/plugin/client", () => ({
  useAgent: (_id, select) => select({ status: agentStatus, metadata }),
  useHosts: () => [], getPaseoClient: () => null, useRpc: () => readOrigin, useSettings: () => null,
  useComposers: () => [], usePaseo: () => null,
}));
const inboxData = { ...await import("./inbox-data") };
let lastSubmittedQuestionFeedback: Record<string, string> | undefined;
let questionToggleCalls: Array<Record<string, unknown>> = [];
let retrySpinOffCalls: Array<Record<string, unknown>> = [];
mock.module("./rpc-bridge", () => ({
  resolveUncertainOutboxOnHost: async () => ({ ok: true }),
  retryCardSpinOffOnHost: async (serverId: string, input: Record<string, unknown>) => {
    retrySpinOffCalls.push({ serverId, ...input });
    return { ok: true, status: "sent", botName: "Flow" };
  },
}));
mock.module("./inbox-data", () => ({
  ...inboxData,
  submitInlineAskCardAnswer: async (params: { questionFeedback?: Record<string, string> }) => {
    sent += 1;
    lastSubmittedQuestionFeedback = params?.questionFeedback;
    await delivery;
    if (answered) push({ kind: "change", upserts: [answered], removes: [] });
    return {
      status: "sent",
      answerText: "1A",
      ...(params?.questionFeedback && Object.keys(params.questionFeedback).length > 0
        ? { feedbackSaved: true }
        : {}),
    };
  },
  dismissInlineAskCard: async () => "dismissed",
  toggleDecisionFeedbackOnHost: async (params: Record<string, unknown>) => {
    toggleCalls.push(params);
    return {
      ok: true,
      feedback: (params.nextFeedback as "skip_next_time" | null) ?? null,
      version: Number(params.expectedVersion ?? 0) + 1,
    };
  },
  toggleQuestionDecisionFeedbackOnHost: async (params: Record<string, unknown>) => {
    questionToggleCalls.push(params);
    return {
      ok: true,
      feedback: (params.nextFeedback as "skip_next_time" | null) ?? null,
      version: Number(params.expectedVersion ?? 0) + 1,
    };
  },
}));

const { registerSettledCardTransport, resetSettledCardsForTests } = await import("./settled-card-store");
const {
  markHostDecisionFeedbackSupported,
  markHostPerQuestionFeedbackSupported,
  receiveDecisionFeedbackEvent,
  resetDecisionFeedbackStoreForTests,
} = await import("./decision-feedback-store");
const { buildQuestionDecisionFeedbackKey } = await import("../shared/decision-feedback");
const { AskCardAnswer, AskCardCall, ChatFooterAskCard, InlineAskCard, registerChatFooterAskCardActive } = await import("./inline-ask-card");
const { ChatMessageWithCards } = await import("./chat-message-with-cards");
const { registerCardAnchors, registerCardAnswers } = await import("./card-anchors");
const { registerAnnotationTransport, syncInlineChatAnnotationsEnabled } = await import("./chat-annotation-store");

const questions = normalizeAskUserQuestions([
  {
    title: "Release window", allowCustom: true,
    options: [
      { label: "Tonight", description: "Lowest traffic", recommended: true },
      { label: "Tomorrow", description: "Support is online" },
    ],
  },
  { title: "Who announces it", options: [{ label: "Support" }, { label: "Marketing" }] },
]);
const createdAt = "2026-12-20T08:00:00.000Z";
let cardNumber = 0;
let pending: AskCardData;
const settled = (extra: Partial<AskCardData>): AskCardData => ({
  ...pending, status: "answered", answeredAt: "2026-12-20T09:00:00.000Z", ...extra,
});

let root: ReturnType<typeof createRoot>;
let queries: QueryClient;
let stopFooter = () => {};
const context = { agentId: "agent", host: { id: "host" }, theme, layout: { compact: false } };
const row = (data: AskCardData) => h(InlineAskCard, { ...context, key: "row", item: { data } });
const footer = () => h(ChatFooterAskCard, { ...context, key: "footer" });
const message = (messageId: string, text = `Reply ${messageId}`) => h(ChatMessageWithCards, {
  ...context, layout: { compact: false, platform: "web" }, key: messageId, timestamp: new Date(createdAt),
  item: { data: { text, messageId, contentHash: makeMessageContentHash(text) } },
});
const under = (messageId: string, extra: Record<string, unknown> = {}) => ({
  messageId, contentHash: makeMessageContentHash(`Reply ${messageId}`), at: createdAt, ...extra,
});
let push: (event: SettledCardEvent) => void;
const receive = (event: SettledCardEvent) => act(() => push(event));
const snapshot = (...cards: AskCardData[]) => receive({ kind: "snapshot", first: true, done: true, cards });
const show = (...nodes: ReturnType<typeof h>[]) =>
  act(() => root.render(h(QueryClientProvider, { client: queries }, nodes)));

beforeEach(() => {
  jest.useFakeTimers();
  win = new Window();
  Object.assign(globalThis, {
    window: win, document: win.document, IS_REACT_ACT_ENVIRONMENT: true, matchMedia: () => ({ matches: true }),
  });
  root = createRoot(win.document.body);
  queries = new QueryClient({ defaultOptions: { queries: { retryDelay: 0 } } });
  agentStatus = "idle";
  originReads = [];
  stopFooter = registerChatFooterAskCardActive();
  pending = { cardId: `card-${++cardNumber}`, status: "pending", questions, createdAt };
  origins = { [pending.cardId]: { buried: false, original: { text: "Reply m1", at: createdAt } } };
  metadata = {};
  sent = 0;
  lastSubmittedFeedback = undefined;
  lastSubmittedQuestionFeedback = undefined;
  toggleCalls = [];
  questionToggleCalls = [];
  retrySpinOffCalls = [];
  delivery = undefined;
  answered = undefined;
  resetSettledCardsForTests();
  resetDecisionFeedbackStoreForTests();
  registerSettledCardTransport("host", { watch: (_agentId, onEvent) => { push = onEvent; return { release() {} }; } });
  resetDraftStoreForTests({ webAdapter: null });
});

afterEach(async () => {
  try {
    await act(() => root.unmount());
    queries.clear();
    stopFooter();
    resetDraftStoreForTests({ webAdapter: null });
  } finally {
    jest.useRealTimers();
    await win.happyDOM.close();
    for (const key of ["window", "document", "IS_REACT_ACT_ENVIRONMENT", "matchMedia"]) Reflect.deleteProperty(globalThis, key);
  }
});

const page = () => win.document.body.textContent;
const all = (selector: string) => Array.from(win.document.querySelectorAll(selector));
const chosen = () => all('[data-selected="true"]').map((node) => node.getAttribute("data-id"));
let clock = 0;
const press = (node: Element, detail = 1) => act(async () => {
  const event = new win.MouseEvent("click", { bubbles: true, detail });
  Object.defineProperty(event, "timeStamp", { value: (clock += detail > 1 ? 100 : 1_000) });
  node.dispatchEvent(event);
});
const button = (label: string) => all("button")
  .find((node) => (node.getAttribute("aria-label") ?? node.textContent).includes(label))!;
const answers = {
  "q-1": { letters: ["B"], customText: "after the release" },
  "q-2": { letters: [], customText: "", skipped: true },
};

const answeredCards = () => all('[data-id="ask-card-answered"]').length;
/** The chat, top to bottom, as one line per message and card. */
const order = () => all("p, [data-id='ask-card-answered'], [data-id='ask-card-dismissed']")
  .map((node) => node.getAttribute("data-id") ?? node.textContent);

for (const annotations of [true, false]) {
  test(`two answered cards and an ignored one stand under the reply that asked, annotations ${annotations ? "on" : "off"}`, async () => {
    await act(() => syncInlineChatAnnotationsEnabled("host", annotations));
    await show(message("m1"), message("m2"), footer());
    const cards = ["a", "b", "c"].map((id, index) => settled({
      cardId: id, answers, anchor: under("m1"), createdAt: `2026-12-20T08:00:0${index}.000Z`,
      ...(index === 2 ? { status: "dismissed" as const } : {}),
    }));
    // Another device gets the same snapshot after a refresh, in several parts.
    await receive({ kind: "snapshot", first: true, done: false, cards: cards.slice(2) });
    await receive({ kind: "snapshot", first: false, done: true, cards: cards.slice(0, 2) });
    const cardNodes = ["ask-card-answered", "ask-card-answered", "ask-card-dismissed"];
    const seen = all("[data-id]").map((node) => node.getAttribute("data-id")!).filter((id) => id.startsWith("ask-card-"));
    expect(seen).toEqual(cardNodes);
    expect(page().indexOf("Reply m1")).toBeLessThan(page().indexOf("已回复"));
    expect(page().indexOf("已忽略")).toBeLessThan(page().indexOf("Reply m2"));
    await act(() => syncInlineChatAnnotationsEnabled("host", true));
  });
}

test("a settled card with several questions shows one at a time, and browsing changes nothing", async () => {
  await show(row(settled({ answers })));
  await snapshot();
  expect(page()).toContain("已回复 · 2 题");
  for (const text of ["Release window", "Tonight", "Lowest traffic", "推荐", "Tomorrow", "after the release"]) {
    expect(page()).toContain(text);
  }
  expect(page()).not.toContain("Who announces it");
  expect(chosen()).toEqual(["inbox-history-option-q-1-B"]);
  expect(button("上一题").disabled).toBe(true);
  await press(button("下一题"));
  expect(page()).toContain("Who announces it");
  expect(page()).toContain("已跳过");
  expect(page()).not.toContain("Release window");
  expect(button("下一题").disabled).toBe(true);
  await press(button("第 1 题，已答"));
  expect(page()).toContain("Release window");
  await press(button("第 2 题，已跳过"));
  expect(page()).toContain("Marketing");
  for (const option of all("[data-id^=inbox-history-option]")) {
    await press(option);
    await press(option, 2);
  }
  expect(sent).toBe(0);
  expect(chosen()).toEqual([]);
  expect(all("textarea")).toEqual([]);
});

test("a settled card with one question has nothing to press", async () => {
  await show(row(settled({ questions: questions.slice(0, 1), answers })));
  await snapshot();
  expect(page()).toContain("after the release");
  expect(all("button, textarea")).toEqual([]);
});

test("a card answered before choices were kept still shows what was chosen", async () => {
  await show(row(settled({ answeredText: "1B 2A" })));
  await snapshot();
  expect(chosen()).toEqual(["inbox-history-option-q-1-B"]);
  await press(button("下一题"));
  expect(chosen()).toEqual(["inbox-history-option-q-2-A"]);
});

test("a question settled by an ordinary reply shows that reply", async () => {
  await show(row(settled({ status: "superseded", answeredText: "Let us wait a week" })));
  await snapshot();
  expect(page()).toContain("已通过对话回复");
  expect(page()).toContain("Let us wait a week");
  expect(chosen()).toEqual([]);
});

test("an ignored card is one line that opens in place and pages through its questions", async () => {
  await show(row(settled({ status: "dismissed", summary: "Release plan" })));
  await snapshot();
  expect(page()).toBe("已忽略 · Release plan");
  await press(button("已忽略"));
  expect(page()).toContain("Lowest traffic");
  expect(page()).not.toContain("Who announces it");
  await press(button("第 2 题"));
  expect(page()).toContain("Who announces it");
  expect(chosen()).toEqual([]);
  await press(button("已忽略"));
  expect(page()).toBe("已忽略 · Release plan");
  expect(sent).toBe(0);
});

test("a row from an earlier version shows only when the card has no place of its own", async () => {
  const old = settled({ answers });
  await show(message("m1"), message("m2"), row(old));
  // Not yet known to be missing from the store, so it must not flash.
  expect(answeredCards()).toBe(0);
  // Known, but its place is still being looked up: showing the row would put it at the end first.
  await snapshot({ ...old, anchor: undefined });
  expect(answeredCards()).toBe(0);
  await snapshot({ ...old, anchor: under("m1") });
  expect(order()).toEqual(["Reply m1", "ask-card-answered", "Reply m2"]);
  await snapshot({ ...old, anchor: null });
  expect(order()).toEqual(["Reply m1", "Reply m2", "ask-card-answered"]);
  await show(message("m1"), row({ ...old, reason: "relocated" }));
  expect(answeredCards()).toBe(0);
});

test("a row from an earlier version for a card the host never kept still shows, until it is reopened", async () => {
  const old = settled({ answers });
  await show(row(old));
  await snapshot();
  expect(answeredCards()).toBe(1);
  await snapshot({ ...old, anchor: null });
  // The card can leave the store a moment before it shows up as open again.
  await receive({ kind: "change", upserts: [], removes: [old.cardId] });
  expect(answeredCards()).toBe(0);
});

test("a row from an earlier version stays hidden while its card is open again, and then shows the new answer", async () => {
  metadata = { [PENDING_CARDS_METADATA_KEY]: [{ ...pending, reopenedAt: "2026-12-20T10:00:00.000Z" }] };
  await show(row(settled({ status: "dismissed", summary: "Release plan" })));
  await snapshot();
  expect(page()).toBe("");
  metadata = {};
  await snapshot(settled({ answers, answeredAt: "2026-12-20T11:00:00.000Z", anchor: null }));
  await show(row(settled({ status: "dismissed", summary: "Release plan" })));
  expect(page()).toContain("已回复");
  expect(page()).not.toContain("已忽略");
});

test("a host without the card store still shows the rows it wrote", async () => {
  let lost = () => {};
  registerSettledCardTransport("host", {
    watch: (_agentId, _onEvent, onUnavailable) => { lost = onUnavailable; return { release() {} }; },
  });
  await show(row(settled({ answers })));
  expect(page()).toBe("");
  await act(() => lost());
  expect(page()).toContain("已回复");
});

test("sending hands the card to its reply at once, and it is never shown twice or not at all", async () => {
  pending = { ...pending, questions: questions.slice(0, 1) };
  metadata = { [PENDING_CARDS_METADATA_KEY]: [pending] };
  const screen = [message("m1"), footer()];
  await show(...screen);
  await snapshot();
  expect(page()).toContain("待你选择");
  const card = settled({ answers: { "q-1": { letters: ["B"], customText: "" } }, anchor: under("m1") });
  const shown = () => answeredCards() + (page().includes("发送中") || page().includes("待你选择") ? 1 : 0);
  answered = card;
  let finish = () => {};
  delivery = new Promise((resolve) => { finish = resolve; });
  await press(button("Tomorrow"));
  await press(button("发送"));
  expect(page()).toContain("发送中");
  expect(shown()).toBe(1);
  await act(async () => finish());
  expect(sent).toBe(1);
  expect(answeredCards()).toBe(1);
  expect(shown()).toBe(1);
  // The host drops the open card from the agent a moment later.
  metadata = {};
  await show(...screen);
  expect(shown()).toBe(1);
  await receive({ kind: "change", upserts: [card], removes: [] });
  expect(shown()).toBe(1);
});

test("the next open card takes over at once when the host reports the answer before replying to this device", async () => {
  const other: AskCardData = { ...pending, cardId: "other", summary: "Other card", createdAt: "2026-12-20T07:00:00.000Z" };
  pending = { ...pending, questions: questions.slice(0, 1) };
  metadata = { [PENDING_CARDS_METADATA_KEY]: [other, pending] };
  await show(message("m1"), footer());
  await snapshot();
  let finish = () => {};
  delivery = new Promise((resolve) => { finish = resolve; });
  await press(button("Tomorrow"));
  await press(button("发送"));
  await receive({ kind: "change", upserts: [settled({ answers, anchor: under("m1") })], removes: [] });
  expect(answeredCards()).toBe(1);
  expect(page()).toContain("待确认 · 0/2 题");
  await act(async () => finish());
  expect(answeredCards()).toBe(1);
  expect(page()).toContain("待确认 · 0/2 题");
});

test("an answer given on another device moves the card here without a gap", async () => {
  metadata = { [PENDING_CARDS_METADATA_KEY]: [pending] };
  await show(message("m1"), footer());
  await snapshot();
  await receive({ kind: "change", upserts: [settled({ answers, anchor: under("m1") })], removes: [] });
  expect(answeredCards()).toBe(1);
  expect(page()).not.toContain("待确认");
  // Reopened there: back in the footer, gone from the conversation, whichever event comes first.
  metadata = { [PENDING_CARDS_METADATA_KEY]: [{ ...pending, reopenedAt: "2026-12-20T10:00:00.000Z" }] };
  await show(message("m1"), footer());
  expect(answeredCards()).toBe(0);
  expect(page()).toContain("待确认");
  await receive({ kind: "change", upserts: [], removes: [pending.cardId] });
  expect(answeredCards()).toBe(0);
});

test("a reconnect halfway through a snapshot starts over, and drops cards the host no longer has", async () => {
  await show(message("m1"));
  const [kept, gone] = ["kept", "gone"].map((cardId) => settled({ cardId, answers, anchor: under("m1") }));
  await receive({ kind: "snapshot", first: true, done: false, cards: [kept!, gone!] });
  await snapshot(kept!);
  expect(answeredCards()).toBe(1);
  // What was shown stays while a new snapshot is on its way.
  await receive({ kind: "snapshot", first: true, done: false, cards: [] });
  expect(answeredCards()).toBe(1);
  await receive({ kind: "snapshot", first: false, done: true, cards: [] });
  expect(answeredCards()).toBe(0);
});

test("a card whose place is not known yet stays where it was answered", async () => {
  metadata = { [PENDING_CARDS_METADATA_KEY]: [pending] };
  const screen = [message("m1"), footer()];
  await show(...screen);
  // An older settled card without a place is not dragged to the end of the chat.
  await snapshot(settled({ cardId: "older", answers }));
  await receive({ kind: "change", upserts: [settled({ answers })], removes: [] });
  metadata = {};
  await show(...screen);
  expect(order()).toEqual(["Reply m1", "ask-card-answered"]);
  expect(all("textarea")).toEqual([]);
  await receive({ kind: "change", upserts: [settled({ answers, anchor: under("m1") })], removes: [] });
  expect(order()).toEqual(["Reply m1", "ask-card-answered"]);
});

test("a message cut in two, or repeated, shows the card once, under the part that asked", async () => {
  const at = (text: string, messageId: string | undefined, seconds: number) => {
    const node = message("m1", text);
    return h(ChatMessageWithCards, {
      ...node.props, key: `${text}${seconds}`, timestamp: new Date(Date.parse(createdAt) + seconds * 1_000),
      item: { data: { text, messageId, contentHash: makeMessageContentHash(text) } },
    });
  };
  const anchor = (text: string, extra: object = {}) => ({ contentHash: makeMessageContentHash(text), at: createdAt, ...extra });
  await show(at("First part", "m1", 0), at("Second part", "m1", 0));
  await snapshot(settled({ answers, anchor: anchor("Second part", { messageId: "m1" }) }));
  expect(order()).toEqual(["First part", "Second part", "ask-card-answered"]);
  await show(at("Ok", undefined, -4), at("Ok", undefined, 0));
  await snapshot(settled({ answers, anchor: anchor("Ok") }));
  expect(order()).toEqual(["Ok", "Ok", "ask-card-answered"]);
  await show(at("Ok", "m1", -4), at("Ok", "m1", 0));
  await snapshot(settled({ answers, anchor: anchor("Ok", { messageId: "m1", repeated: true }) }));
  expect(order()).toEqual(["Ok", "Ok", "ask-card-answered"]);
});

test("only the replies that carry cards are replaced while annotations are off", async () => {
  const transformers = new Map<string, any>();
  const anchors = registerCardAnchors({
    addTimelineTransformer: (item: any) => {
      expect(transformers.has(item.id)).toBe(false);
      transformers.set(item.id, item);
      return () => transformers.delete(item.id);
    },
  } as never);
  const transform = (item: Record<string, unknown>) => {
    for (const { query, transform } of transformers.values()) {
      const result = query.itemType === item.type && transform({ item, phase: "complete" });
      if (result) return result.items[0];
    }
  };
  const reply = (messageId: string) => ({ type: "assistant_message", text: `Reply ${messageId}`, messageId });
  const ask = { type: "tool_call", callId: "call-1", name: "ask_user_async", detail: { output: `(cardId: ${pending.cardId})` } };
  anchors.setHost("host");
  anchors.setAnnotationsEnabled(false);
  const call = (agentId: string, data: Record<string, unknown>) =>
    h(AskCardCall, { ...context, agentId, key: `${agentId} ${data.cardId}`, item: { data } });
  await show(footer());
  expect(transformers.size).toBe(0);
  const other = settled({ cardId: "other-card", answers, anchor: { callId: "call-1" } });
  await snapshot(
    settled({ cardId: "one", answers, anchor: under("m1") }), settled({ answers, anchor: { callId: "call-1" } }), other,
  );
  expect(transform(reply("m1"))?.data.messageId).toBe("m1");
  expect(transform(reply("m2"))).toBeUndefined();
  // A turn that ended on the question has no reply. The card takes the place of its tool call.
  const inPlace = transform(ask);
  expect(inPlace.data).toEqual({ callId: "call-1", cardId: pending.cardId });
  // Two questions can share a call id. Neither takes the other's place.
  expect(transform({ ...ask, detail: { output: "(cardId: other-card)" } }).data.cardId).toBe("other-card");
  expect(transform({ ...ask, callId: "call-2" })).toBeUndefined();
  await show(footer(), call("agent", inPlace.data));
  expect(answeredCards()).toBe(1);
  // A fork repeats the tool call. The card belongs to the first conversation only.
  await show(footer(), call("fork", inPlace.data));
  expect(answeredCards()).toBe(0);
  // Annotations replace every reply themselves. The tool call still needs its own rule.
  anchors.setAnnotationsEnabled(true);
  expect(transform(reply("m1"))).toBeUndefined();
  expect(transform(ask)).toBeDefined();
  anchors.dispose();
  expect(transformers.size).toBe(0);
});

/** What the chat shows for a user message, through the same two steps as the host. */
const userMessage = (item: Record<string, string>, agentId = "agent") => {
  let transformer: any;
  registerCardAnswers({ addTimelineTransformer: (next: any) => ((transformer = next), () => {}) } as never);
  const result = transformer.transform({ item: { type: "user_message", ...item }, phase: "complete" });
  // The host opens and folds a turn at this row, so it has to stay even where nothing is visible.
  if (result) expect(result.items).toHaveLength(1);
  return result && h(AskCardAnswer, { ...context, agentId, key: `user ${agentId}`, item: { data: result.items[0].data } });
};
const answerTexts = () => all('[data-id="ask-card-answer-text"]').map((node) => node.textContent);

test("the message that carried an answer is left out from sending on, and other messages are untouched", async () => {
  expect(userMessage({ text: "Hello", clientMessageId: "msg-1" })).toBeUndefined();
  expect(userMessage({ text: "> 回复提问卡：Release window" })).toBeUndefined();
  const sentText = { text: "The answer", clientMessageId: `ask-inbox:answer:${pending.cardId}` };
  metadata = { [PENDING_CARDS_METADATA_KEY]: [pending] };
  const screen = () => [message("m1"), userMessage(sentText), message("m2"), footer()];
  await show(...screen());
  expect(answerTexts()).toEqual([]);
  await snapshot();
  // The message can reach this device before the card counts as settled.
  expect(answerTexts()).toEqual([]);
  await receive({ kind: "change", upserts: [settled({ answers, anchor: under("m1") })], removes: [] });
  metadata = {};
  await show(...screen());
  expect(order()).toEqual(["Reply m1", "ask-card-answered", "Reply m2"]);
  expect(answerTexts()).toEqual([]);
});

test("an answer whose card is not in this conversation keeps its text", async () => {
  const carried = { text: "The answer", messageId: `ask-inbox:answer:${pending.cardId}` };
  await show(message("m1"), userMessage(carried));
  expect(answerTexts()).toEqual([]);
  await snapshot();
  expect(answerTexts()).toEqual(["The answer"]);
  await snapshot(settled({ answers, anchor: under("m1") }));
  expect(answerTexts()).toEqual([]);
  // The host looked for the card's place and found none.
  await snapshot(settled({ answers, anchor: null }));
  expect(answerTexts()).toEqual(["The answer"]);
  await snapshot(settled({ status: "dismissed", anchor: under("m1") }));
  expect(answerTexts()).toEqual(["The answer"]);
});

test("an answered card says when it was sent, in words that stay true the next day", async () => {
  const sentAt = new Date();
  sentAt.setHours(9, 5, 0, 0);
  await show(message("m1"));
  await snapshot(settled({ answers, answeredAt: sentAt.toISOString(), anchor: under("m1") }));
  const two = (value: number) => String(value).padStart(2, "0");
  expect(page()).toContain(`${two(sentAt.getMonth() + 1)}-${two(sentAt.getDate())} 09:05 提交`);
  await snapshot(settled({ answers, answeredAt: new Date(2020, 0, 2, 9, 5).toISOString(), anchor: under("m1") }));
  expect(page()).toContain("2020-01-02 09:05 提交");
});

test("with annotations off, a reply with a card does not load the conversation's annotations", async () => {
  let watched = 0;
  const release = registerAnnotationTransport("host", {
    watch: (agentId: string) => { if (agentId === "plain") watched += 1; return { release() {} }; },
  } as never);
  await act(() => syncInlineChatAnnotationsEnabled("host", false));
  await show(h(ChatMessageWithCards, { ...message("m1").props, key: "plain", agentId: "plain" }));
  await snapshot(settled({ answers, anchor: under("m1") }));
  expect(order()).toEqual(["Reply m1", "ask-card-answered"]);
  expect(watched).toBe(0);
  await act(() => syncInlineChatAnnotationsEnabled("host", true));
  expect(watched).toBe(1);
  release();
});

test("a text answer that cannot be read back exactly is also shown as written", async () => {
  await show(row(settled({ answeredText: "1. B. Tomorrow\n2. A. Support（补充：x）\n2. unrelated line" })));
  await snapshot();
  expect(chosen()).toEqual(["inbox-history-option-q-1-B"]);
  expect(page()).toContain("unrelated line");
  await show(row(settled({ answeredText: "1. B. Tomorrow\n2：跳过" })));
  expect(page()).not.toContain("1. B.");
  await press(button("第 2 题，已跳过"));
  expect(page()).toContain("已跳过");
});

const background = "Traffic is **lowest** tonight, but support is only online tomorrow morning.";
const original = { text: "Reply m1", at: createdAt };
const settle = () => act(async () => { await jest.advanceTimersByTimeAsync(20); });
const recalled = () => ({
  context: all('[data-id="ask-card-context"]')[0]?.textContent ?? null,
  original: !!button("查看原消息"),
});
const open = async (...cards: AskCardData[]) => {
  metadata = { [PENDING_CARDS_METADATA_KEY]: cards };
  await show(footer());
  await snapshot();
  await settle();
};

test("a card right under its reply adds nothing, and brings the reply back once later messages push it away", async () => {
  pending = { ...pending, context: background };
  await open(pending);
  expect(originReads).toEqual([pending.cardId]);
  expect(recalled()).toEqual({ context: null, original: false });

  origins[pending.cardId] = { buried: true, original };
  agentStatus = "running";
  await show(footer());
  await settle();
  expect(recalled()).toEqual({
    context: expect.stringMatching(/\d · Traffic is lowest tonight, but support is only online tomorrow morning\.$/), original: true,
  });
  expect(page()).not.toContain("**lowest**");
  await press(button("展开背景"));
  expect(page()).toContain("**lowest**");
  await press(button("查看原消息"));
  expect(all('[data-id="modal"]').map((node) => node.textContent)).toEqual([expect.stringMatching(/^原消息 · .*Reply m1$/)]);

  // It stays pushed away, so later turns do not read the conversation again.
  const reads = originReads.length;
  agentStatus = "idle";
  await show(footer());
  await settle();
  expect(originReads.length).toBe(reads);
});

test("without a background, or without a reply, a card far down brings back what there is", async () => {
  origins[pending.cardId] = { buried: true, original };
  await open(pending);
  expect(recalled()).toEqual({ context: null, original: true });

  const noReply = { ...pending, cardId: "no-reply", context: background };
  origins["no-reply"] = { buried: true, original: null };
  await open(noReply);
  expect(recalled()).toEqual({ context: expect.stringContaining("Traffic"), original: false });
});

test("a conversation that cannot be read still leaves the background and the answer within reach", async () => {
  origins = {};
  await open({ ...pending, context: background });
  expect(recalled()).toEqual({ context: expect.stringContaining("Traffic"), original: false });
  expect(button("Tomorrow")).toBeTruthy();
});

test("switching between open cards switches the background and the reply with them", async () => {
  const older = { ...pending, cardId: "older", summary: "Older card", context: `${background} Older.`, createdAt: "2026-12-20T07:00:00.000Z" };
  origins.older = { buried: true, original: { ...original, text: "Older reply" } };
  await open(older, { ...pending, context: background });
  expect(recalled()).toEqual({ context: null, original: false });
  await press(button("Older card"));
  await settle();
  expect(recalled()).toEqual({ context: expect.stringContaining("Older."), original: true });
  await press(button("查看原消息"));
  expect(page()).toContain("Older reply");
  await press(button("切换到第 2 张"));
  await settle();
  expect(recalled()).toEqual({ context: null, original: false });
  expect(all('[data-id="modal"]')).toHaveLength(0);
});

test("per-question feedback toggle gates on host capability, isolates questions in multi-question cards, handles legacy revocation, and hides on dismissed cards", async () => {
  // Unsupported host & legacy card-level-only host: per-question toggle stays hidden (C1)
  await open(pending);
  expect(button("下次不再问")).toBeUndefined();
  act(() => markHostDecisionFeedbackSupported("host", true));
  await open(pending);
  expect(button("下次不再问")).toBeUndefined();
  await show(message("m1"));
  snapshot(settled({ anchor: under("m1"), answers: { [questions[0]!.id]: { letters: ["A"], customText: "" } } }));
  expect(button("下次不再问")).toBeUndefined();

  // Per-question supported host: mark ONLY Q2 on a 2-question card, keep Q1 unmarked
  act(() => markHostPerQuestionFeedbackSupported("host", true));
  const multiPending: AskCardData = { ...pending, cardId: "card-fb-multi", questions };
  await open(multiPending);
  expect(button("下次不再问")).toBeTruthy();
  // Select Q1 option without marking Q1, then move to Q2 and mark Q2 ON -> OFF -> ON
  await press(button("Tonight"));
  await press(button("下一题"));
  await press(button("下次不再问"));
  expect(button("已标：下次不再问（点击取消）")).toBeTruthy();
  expect(button("已标不再问")).toBeTruthy();
  // Second press clears Q2 back to OFF before submit
  await press(button("已标：下次不再问（点击取消）"));
  expect(button("下次不再问")).toBeTruthy();
  // Third press turns Q2 ON again, switch back to Q1 and confirm Q1 is NOT marked
  await press(button("下次不再问"));
  await press(button("第 1 题"));
  expect(button("下次不再问")).toBeTruthy();
  expect(button("已标：下次不再问（点击取消）")).toBeUndefined();
  await press(button("第 2 题，待答，已标不再问"));
  expect(button("已标：下次不再问（点击取消）")).toBeTruthy();
  await press(button("Support"));
  await press(button("发送"));
  expect(sent).toBe(1);
  expect(lastSubmittedQuestionFeedback).toEqual({ [questions[1]!.id]: "skip_next_time" });

  // Reopened card with a new reopenedAt MUST NOT inherit previous opening's per-question draft
  const reopenedPending: AskCardData = {
    ...multiPending,
    reopenedAt: "2026-12-20T09:30:00.000Z",
  };
  await open(reopenedPending);
  expect(button("下次不再问")).toBeTruthy();
  expect(button("已标：下次不再问（点击取消）")).toBeUndefined();
  metadata = {};

  // Settled multi-question card: live cross-device update for Q2 lights ONLY Q2 and toggles Q2 independently
  const answeredMulti: AskCardData = {
    ...multiPending,
    status: "answered",
    answeredAt: "2026-12-20T09:00:00.000Z",
    answers: {
      [questions[0]!.id]: { letters: ["A"], customText: "" },
      [questions[1]!.id]: { letters: ["A"], customText: "" },
    },
    anchor: under("m1"),
  };
  await show(message("m1"));
  snapshot(answeredMulti);
  const q2Key = buildQuestionDecisionFeedbackKey({
    agentId: "agent",
    cardId: multiPending.cardId,
    openedAt: createdAt,
    questionId: questions[1]!.id,
  })!;
  act(() =>
    receiveDecisionFeedbackEvent("host", {
      kind: "change",
      records: [
        {
          key: q2Key,
          parentKey: `card:agent:${multiPending.cardId}:${createdAt}`,
          agentId: "agent",
          cardId: multiPending.cardId,
          openedAt: createdAt,
          questionId: questions[1]!.id,
          questionIndex: 1,
          questionTitle: questions[1]!.title,
          feedback: "skip_next_time",
          version: 1,
          updatedAtMs: 1_700_000_000_000,
        },
      ],
    }),
  );
  // Q1 is still unmarked while step pill 2 indicates marked
  expect(button("下次不再问")).toBeTruthy();
  expect(button("第 2 题，已答，已标不再问")).toBeTruthy();
  await press(button("第 2 题，已答，已标不再问"));
  const activeQ2Btn = button("已标：下次不再问（点击取消）");
  expect(activeQ2Btn).toBeTruthy();
  await press(activeQ2Btn);
  expect(questionToggleCalls).toHaveLength(1);
  expect(questionToggleCalls[0]).toMatchObject({
    serverId: "host",
    agentId: "agent",
    cardId: multiPending.cardId,
    questionId: questions[1]!.id,
    nextFeedback: null,
    expectedVersion: 1,
  });

  // Legacy card-level mark on a multi-question card shows a dedicated revoke button only while active (H2)
  snapshot({
    ...answeredMulti,
    cardId: "card-legacy-multi",
    decisionFeedback: "skip_next_time",
    decisionFeedbackVersion: 2,
  });
  await show(message("m1"));
  const legacyMultiRevokeBtn = button("已标整卡（旧版）：点击取消");
  expect(legacyMultiRevokeBtn).toBeTruthy();
  await press(legacyMultiRevokeBtn);
  expect(toggleCalls).toHaveLength(1);
  expect(toggleCalls[0]).toMatchObject({
    serverId: "host",
    agentId: "agent",
    cardId: "card-legacy-multi",
    nextFeedback: null,
    expectedVersion: 2,
  });

  // Single-question settled card with legacy card-level mark shows active on Q1 and passes legacy revoke info (H2)
  const singleQ = normalizeAskUserQuestions([
    { title: "Run check", options: [{ label: "Yes", recommended: true }, { label: "No" }] },
  ]);
  snapshot({
    ...answeredMulti,
    cardId: "card-legacy-single",
    questions: singleQ,
    answers: { [singleQ[0]!.id]: { letters: ["A"], customText: "" } },
    decisionFeedback: "skip_next_time",
    decisionFeedbackVersion: 1,
  });
  await show(message("m1"));
  const activeSingleBtn = button("已标：下次不再问（点击取消）");
  expect(activeSingleBtn).toBeTruthy();
  await press(activeSingleBtn);
  expect(questionToggleCalls).toHaveLength(2);
  expect(questionToggleCalls[1]).toMatchObject({
    cardId: "card-legacy-single",
    questionId: singleQ[0]!.id,
    nextFeedback: null,
    questionRecordActive: false,
    alsoRevokeLegacyCard: { expectedVersion: 1 },
  });

  // Dismissed card: toggle is hidden
  snapshot({ ...answeredMulti, cardId: "card-dismissed", status: "dismissed" });
  await show(message("m1"));
  expect(button("下次不再问")).toBeUndefined();
});

test("settled card displays spinOffDispatch status cleanly, hides when unchecked, and wires retry on failure", async () => {
  const spinOffTopic = {
    title: "重构队列策略",
    question: "是否抽离公共重试队列？",
    context: "多处重复实现导致回退不一致。",
  };

  // Unchecked card with spinOffTopic shows zero spin-off banner.
  await show(
    row(
      settled({
        cardId: "card-spinoff-unchecked",
        questions: questions.slice(0, 1),
        answers: { "q-1": { letters: ["A"], customText: "" } },
        spinOffTopic,
      }),
    ),
  );
  await snapshot();
  expect(all('[data-id^="settled-card-spin-off-"]')).toEqual([]);

  // Sent spin-off shows quiet handed-off banner and expands context on tap.
  await show(
    row(
      settled({
        cardId: "card-spinoff-sent",
        questions: questions.slice(0, 1),
        answers: { "q-1": { letters: ["A"], customText: "" } },
        spinOffTopic,
        spinOffDispatch: {
          status: "sent",
          botName: "Flow",
          botServerId: "srv-m4",
          botAgentId: "flow-main",
          sentAt: "2026-12-20T09:00:05.000Z",
        },
      }),
    ),
  );
  await snapshot();
  expect(page()).toContain("已交办 Flow · 重构队列策略");
  expect(page()).not.toContain(spinOffTopic.context);
  await press(button("查看背景说明"));
  expect(page()).toContain(spinOffTopic.context);

  // Failed spin-off shows persistent error and one-tap retry button calling retryCardSpinOffOnHost.
  await show(
    row(
      settled({
        cardId: "card-spinoff-failed",
        questions: questions.slice(0, 1),
        answers: { "q-1": { letters: ["A"], customText: "" } },
        spinOffTopic,
        spinOffDispatch: {
          status: "failed",
          error: "项目协调者所在主机离线",
        },
      }),
    ),
  );
  await snapshot();
  expect(page()).toContain("延伸议题交办失败 · 重构队列策略");
  expect(page()).toContain("项目协调者所在主机离线");
  await press(button("重试交办延伸议题"));
  expect(retrySpinOffCalls).toHaveLength(1);
  expect(retrySpinOffCalls[0]).toMatchObject({
    serverId: "host",
    agentId: "agent",
    cardId: "card-spinoff-failed",
    openedAt: createdAt,
  });
});
