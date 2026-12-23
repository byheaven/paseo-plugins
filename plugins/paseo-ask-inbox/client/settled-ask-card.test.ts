import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { Window } from "happy-dom";
import { act, createElement as h } from "react";
import {
  PENDING_CARDS_METADATA_KEY,
  UNPUBLISHED_CARDS_METADATA_KEY,
  normalizeAskUserQuestions,
  type AskCardData,
} from "../shared/ask-card";
import { resetDraftStoreForTests } from "./draft-store";

let win = new Window();
Object.assign(globalThis, { window: win, document: win.document });
const { createRoot } = await import("react-dom/client");

const theme = { colors: { accent: "#2875de", surface0: "#eee", surface1: "#fff" } };
const box = ({ children, testID, accessibilityState }) =>
  h("div", { "data-id": testID, "data-selected": accessibilityState?.selected }, children);
let metadata: Record<string, unknown> = {};
let sent = 0;

mock.module("react-native", () => ({
  Platform: { OS: "web" },
  View: box, Text: box,
  Pressable: ({ children, disabled, onPress, accessibilityLabel, accessibilityState }) =>
    h("button", {
      disabled, onClick: onPress, "aria-label": accessibilityLabel, "aria-expanded": accessibilityState?.expanded,
    }, children),
}));
mock.module("@getpaseo/plugin/client/ui", () => ({
  Icon: () => null, useToast: () => ({ error() {}, show() {} }), TextInput: () => h("textarea"),
}));
mock.module("@getpaseo/plugin/client", () => ({
  useAgent: (_id, select) => select({ status: "idle", metadata }),
  useHosts: () => [], getPaseoClient: () => null, useRpc: () => null,
}));
const inboxData = { ...await import("./inbox-data") };
mock.module("./inbox-data", () => ({
  ...inboxData,
  submitInlineAskCardAnswer: async () => {
    sent += 1;
    return { status: "sent", answerText: "1A" };
  },
  dismissInlineAskCard: async () => "dismissed",
}));

const { ChatFooterAskCard, InlineAskCard, registerChatFooterAskCardActive } = await import("./inline-ask-card");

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
let stopFooter = () => {};
const context = { agentId: "agent", host: { id: "host" }, theme, layout: { compact: false } };
const row = (data: AskCardData) => h(InlineAskCard, { ...context, key: "row", item: { data } });
const footer = () => h(ChatFooterAskCard, { ...context, key: "footer" });
const show = (...nodes: ReturnType<typeof h>[]) => act(() => root.render(nodes));

beforeEach(() => {
  win = new Window();
  Object.assign(globalThis, {
    window: win, document: win.document, IS_REACT_ACT_ENVIRONMENT: true, matchMedia: () => ({ matches: true }),
  });
  root = createRoot(win.document.body);
  stopFooter = registerChatFooterAskCardActive();
  pending = { cardId: `card-${++cardNumber}`, status: "pending", questions, createdAt };
  metadata = {};
  sent = 0;
  resetDraftStoreForTests({ webAdapter: null });
});

afterEach(async () => {
  await act(() => root.unmount());
  stopFooter();
  resetDraftStoreForTests({ webAdapter: null });
  await win.happyDOM.close();
  for (const key of ["window", "document", "IS_REACT_ACT_ENVIRONMENT", "matchMedia"]) Reflect.deleteProperty(globalThis, key);
});

const page = () => win.document.body.textContent;
const all = (selector: string) => Array.from(win.document.querySelectorAll(selector));
const chosen = () => all('[data-selected="true"]').map((node) => node.getAttribute("data-id"));
const press = (node: Element, detail = 1) =>
  act(async () => { node.dispatchEvent(new win.MouseEvent("click", { bubbles: true, detail })); });
const button = (label: string) => all("button")
  .find((node) => (node.getAttribute("aria-label") ?? node.textContent).includes(label))!;
const answers = {
  "q-1": { letters: ["B"], customText: "after the release" },
  "q-2": { letters: [], customText: "", skipped: true },
};

test("an answered card stays open with every option, the choice, the note, and what was skipped", async () => {
  await show(row(settled({ answers })));
  for (const text of [
    "已回复", "Release window", "Tonight", "Lowest traffic", "推荐", "Tomorrow", "Support is online",
    "after the release", "Who announces it", "Marketing", "已跳过",
  ]) expect(page()).toContain(text);
  expect(chosen()).toEqual(["inbox-history-option-q-1-B"]);
});

test("pressing an answered card once or twice changes nothing", async () => {
  await show(row(settled({ answers })));
  const before = page();
  for (const option of all("[data-selected]")) {
    await press(option);
    await press(option, 2);
  }
  expect(sent).toBe(0);
  expect(page()).toBe(before);
  expect(all("button, textarea")).toEqual([]);
});

test("a card answered before choices were kept still shows what was chosen", async () => {
  await show(row(settled({ answeredText: "1B 2A" })));
  expect(chosen()).toEqual(["inbox-history-option-q-1-B", "inbox-history-option-q-2-A"]);
});

test("a question settled by an ordinary reply shows that reply", async () => {
  await show(row(settled({ status: "superseded", answeredText: "Let us wait a week" })));
  expect(page()).toContain("已通过对话回复");
  expect(page()).toContain("Let us wait a week");
  expect(chosen()).toEqual([]);
});

test("an ignored card is one line that opens and closes in place", async () => {
  await show(row(settled({ status: "dismissed", summary: "Release plan" })));
  expect(page()).toBe("已忽略 · Release plan");
  await press(button("已忽略"));
  expect(page()).toContain("Lowest traffic");
  expect(chosen()).toEqual([]);
  expect(all("button, textarea")).toHaveLength(1);
  await press(button("已忽略"));
  expect(page()).toBe("已忽略 · Release plan");
  expect(sent).toBe(0);
});

test("a row stays hidden while its card is still open, including after a reopen", async () => {
  metadata = { [PENDING_CARDS_METADATA_KEY]: [pending] };
  await show(row(settled({ status: "dismissed", summary: "Release plan" })));
  expect(page()).toBe("");
  metadata = {};
  await show(row(settled({ answers })));
  expect(page()).toContain("已回复");
});

test("a card answered again during a turn shows the new answer over its old row", async () => {
  metadata = { [UNPUBLISHED_CARDS_METADATA_KEY]: [settled({ answers })] };
  await show(row(settled({ status: "dismissed", summary: "Release plan" })));
  expect(page()).toContain("已回复");
  expect(page()).not.toContain("已忽略");
});

test("sending from the footer hands the card to the conversation without showing it twice", async () => {
  pending = { ...pending, questions: questions.slice(0, 1) };
  metadata = { [PENDING_CARDS_METADATA_KEY]: [pending] };
  const answered = settled({ answers: { "q-1": { letters: ["A"], customText: "" } } });
  await show(row(answered), footer());
  expect(all('[data-id="ask-card-answered"]')).toHaveLength(0);
  await press(button("Tonight"));
  await press(button("发送"));
  expect(sent).toBe(1);
  // The host has not reported the settlement yet.
  expect(all('[data-id="ask-card-answered"]')).toHaveLength(1);
  expect(all("button, textarea")).toEqual([]);
});
