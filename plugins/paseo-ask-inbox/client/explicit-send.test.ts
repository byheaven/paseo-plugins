import { afterEach, beforeEach, expect, jest, mock, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Window } from "happy-dom";
import { act, createElement as h } from "react";
import { normalizeAskUserQuestions } from "../shared/ask-card";
import { buildStructuredCardFingerprint } from "../shared/drafts";
import type { InboxAnswerDraft, StructuredQuestionInboxItem } from "../shared/types";
import { getDraftPayload, mergeDeviceCacheSnapshot, resetDraftStoreForTests } from "./draft-store";

// React decides how to handle text input when it loads, so it needs a DOM by then.
let win = new Window();
Object.assign(globalThis, { window: win, document: win.document });
const { createRoot } = await import("react-dom/client");

const theme = { colors: { accent: "#2875de", surface0: "#eee", surface1: "#fff" } };
const sent: Array<{ draft: InboxAnswerDraft; dispatchSpinOff?: boolean }> = [];
const errorToasts: string[] = [];
let refuseNext: string | null = null;
let dismissed = 0;
let spinOffUnsupportedHosts = new Set<string>();
const box = ({ children, testID }) => h("div", { "data-id": testID }, children);

mock.module("react-native", () => ({
  Platform: { OS: "web" },
  View: box, Text: box,
  Pressable: ({ children, disabled, onPress, accessibilityLabel, accessibilityState, testID }) =>
    h("button", {
      disabled, onClick: onPress, "data-id": testID,
      "aria-label": accessibilityLabel,
      "aria-pressed": accessibilityState?.selected,
      "aria-checked": accessibilityState?.checked,
      "aria-expanded": accessibilityState?.expanded,
    }, children),
}));
mock.module("@getpaseo/plugin/client/ui", () => ({
  Icon: () => null, ProviderIcon: () => null, Modal: () => null, Loading: () => null, SidebarRow: () => null, ScrollView: box, Markdown: box,
  useToast: () => ({ error(message: string) { errorToasts.push(message); }, show() {} }),
  TextInput: ({ onKeyPress, onChangeText, value, editable, placeholder }) => h("textarea", {
    onKeyDown: onKeyPress, onChange: (event) => onChangeText(event.target.value),
    value, placeholder, disabled: !editable,
  }),
}));
mock.module("@getpaseo/plugin/client", () => ({
  useAgent: () => null, useHosts: () => [], getPaseoClient: () => null,
  useRpc: () => null, useSettings: () => null, useComposers: () => [], usePaseo: () => null,
}));
const accept = async ({
  draft,
  dispatchSpinOff,
}: {
  draft: InboxAnswerDraft;
  dispatchSpinOff?: boolean;
}) => {
  if (refuseNext) {
    const message = refuseNext;
    refuseNext = null;
    throw new Error(message);
  }
  sent.push({ draft, dispatchSpinOff });
  return { status: "sent", answerText: "" };
};
const inboxData = { ...await import("./inbox-data") };
mock.module("./inbox-data", () => ({
  ...inboxData,
  submitInlineAskCardAnswer: accept,
  dismissInlineAskCard: async () => { dismissed += 1; return "dismissed"; },
  dismissStructuredQuestion: async () => { dismissed += 1; return "dismissed"; },
  sendInboxAnswer: (
    _item: unknown,
    draft: InboxAnswerDraft,
    _questionFeedback?: unknown,
    dispatchSpinOff?: boolean,
  ) => accept({ draft, dispatchSpinOff }),
}));
const rpcBridge = { ...await import("./rpc-bridge") };
mock.module("./rpc-bridge", () => ({
  ...rpcBridge,
  isHostSpinOffTopicExplicitlyUnsupported: (serverId: string) =>
    spinOffUnsupportedHosts.has(serverId),
}));
mock.module("./hover-preview", () => ({ HoverPreviewSurface: ({ children }) => children }));

const { InlineAskCard } = await import("./inline-ask-card");
const { QuestionCard } = await import("./question-card");
const { QuickInboxPopover } = await import("./quick-popover");

function item(count: number, multiSelect = false): StructuredQuestionInboxItem {
  const questions = normalizeAskUserQuestions(Array.from({ length: count }, (_, i) => ({
    title: `Topic ${i + 1}`, multiSelect, allowCustom: true,
    options: [{ label: `Keep ${i + 1}`, recommended: true }, { label: `Change ${i + 1}` }],
  })));
  const createdAt = new Date().toISOString();
  return {
    kind: "structured-question", agentId: "agent", agentTitle: "Conversation", serverId: "host",
    hostLabel: "Desk", workspaceId: null, workspaceTitle: null, projectKey: "p", projectLabel: "Project",
    projectOrder: 1, isBot: false, scheduleId: null, provider: "codex", askedAt: Date.now(),
    fingerprint: buildStructuredCardFingerprint("host", "agent", "card"), cardId: "card",
    cardData: { cardId: "card", status: "pending", questions, createdAt },
    questions, createdAtIso: createdAt, precedingContext: "", replyPromptSummary: "",
  };
}

const noop = () => {};
const queries = new QueryClient();
const surfaces = {
  "timeline card": (it) => h(QueryClientProvider, { client: queries }, h(InlineAskCard, {
    agentId: it.agentId, host: { id: it.serverId }, item: { data: it.cardData }, theme, layout: { compact: true },
  })),
  "inbox card": (it) => h(QuestionCard, {
    item: it, theme, compact: false, hasNext: false, onOpenAgent: noop, onOpenFile: noop,
    onAnsweredOrStale: noop, onBusyChange: noop, onSkip: noop,
  }),
  "quick popover": (it) => h(QuickInboxPopover, {
    theme, openScreen: noop,
    preview: {
      target: { fingerprint: it.fingerprint, anchor: null }, items: [it], panelProps: {},
      submitting: noop, finish: noop, close: noop, select: noop,
    },
  }),
};
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  jest.useFakeTimers();
  win = new Window();
  Object.assign(globalThis, {
    window: win, document: win.document, IS_REACT_ACT_ENVIRONMENT: true, matchMedia: () => ({ matches: true }),
  });
  root = createRoot(win.document.body);
  sent.length = 0;
  errorToasts.length = 0;
  refuseNext = null;
  dismissed = 0;
  spinOffUnsupportedHosts = new Set();
  resetDraftStoreForTests({ webAdapter: null });
});

afterEach(async () => {
  try {
    await act(() => root.unmount());
    resetDraftStoreForTests({ webAdapter: null });
  } finally {
    jest.useRealTimers();
    await win.happyDOM.close();
    for (const key of ["window", "document", "IS_REACT_ACT_ENVIRONMENT", "matchMedia"]) Reflect.deleteProperty(globalThis, key);
  }
});

const page = () => win.document.body.textContent;
function button(label: string) {
  const match = Array.from(win.document.querySelectorAll("button"))
    .find((node) => node.getAttribute("aria-label") === label || (!node.getAttribute("aria-label") && node.textContent.includes(label)));
  if (!match) throw new Error(`Expected a button for ${label} in ${page()}`);
  return match;
}
// Browser events carry their own clock, so a test sets when each press happened, not when it was handled.
let clock = 0;
const pressAt = (label: string, at: number, detail = 1, target = button(label)) => act(async () => {
  clock = at;
  const event = new win.MouseEvent("click", { bubbles: true, detail });
  Object.defineProperty(event, "timeStamp", { value: at });
  target.dispatchEvent(event);
});
const click = (label: string, detail = 1) => pressAt(label, clock + 1_000, detail);
const doublePress = async (label: string, gap = 150, detail = 2) => {
  await click(label);
  await pressAt(label, clock + gap, detail);
};
const advanceTime = (ms: number) => act(async () => { await jest.advanceTimersByTimeAsync(ms); });
const type = (text: string) => act(() => {
  const input = win.document.querySelector("textarea")!;
  Object.getOwnPropertyDescriptor(win.HTMLTextAreaElement.prototype, "value")!.set!.call(input, text);
  input.dispatchEvent(new win.Event("input", { bubbles: true }));
});
const enter = () => act(async () => {
  win.document.querySelector("textarea")!
    .dispatchEvent(new win.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
});
const optionIn = (index: number, label: string) =>
  Array.from(Array.from(win.document.querySelectorAll("section"))[index]!.querySelectorAll("button"))
    .find((node) => node.textContent.includes(label))!;
const pressed = (label: string) => button(label).getAttribute("aria-pressed");

for (const [name, surface] of Object.entries(surfaces)) {
  const show = (it: StructuredQuestionInboxItem) => act(() => root.render(surface(it)));

  test(`${name}: choosing an answer waits for a note and an explicit send`, async () => {
    await show(item(1));
    expect(button("发送").disabled).toBe(true);
    await click("Keep 1");
    expect(sent).toEqual([]);
    expect(pressed("Keep 1")).toBe("true");
    expect(button("发送").disabled).toBe(false);
    await click("Change 1");
    expect([pressed("Keep 1"), pressed("Change 1")]).toEqual(["false", "true"]);
    await type("after the release");
    expect(sent).toEqual([]);
    await click("发送");
    expect(sent).toHaveLength(1);
    expect(sent[0]!.draft["q-1"]).toMatchObject({ letters: ["B"], customText: "after the release" });
  });

  test(`${name}: a refusal has one visible reason and keeps the selection ready for retry`, async () => {
    const reason = "ACP session does not expose model configuration";
    refuseNext = reason;
    await show(item(1));
    await click("Keep 1");
    await click("发送");
    expect(sent).toHaveLength(0);
    expect(pressed("Keep 1")).toBe("true");
    expect(button("发送").disabled).toBe(false);
    expect(errorToasts).toEqual(name === "quick popover" ? [reason] : []);
    if (name !== "quick popover") expect(page()).toContain(reason);
    await click("发送");
    expect(sent).toHaveLength(1);
    expect(page()).not.toContain(reason);
  });

  test(`${name}: a slow second press clears the choice without sending`, async () => {
    await show(item(1));
    await click("Keep 1");
    await click("Keep 1");
    await advanceTime(400);
    expect(pressed("Keep 1")).toBe("false");
    expect(button("发送").disabled).toBe(true);
    expect(sent).toEqual([]);
  });

  // Phones report no click count, so the same gesture must work without one.
  for (const detail of [2, 1]) {
    test(`${name}: a double press sends a new choice with its note (click count ${detail})`, async () => {
      await show(item(1));
      await type("after the release");
      await doublePress("Change 1", 150, detail);
      expect(sent).toHaveLength(1);
      expect(sent[0]!.draft["q-1"]).toMatchObject({ letters: ["B"], customText: "after the release" });
    });
  }

  test(`${name}: a double press on the current choice keeps it and sends once`, async () => {
    await show(item(1));
    await click("Keep 1");
    await click("Keep 1");
    expect(pressed("Keep 1")).toBe("true");
    await pressAt("Keep 1", clock + 200, 2);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.draft["q-1"]).toMatchObject({ letters: ["A"] });
    await advanceTime(400);
    expect(sent).toHaveLength(1);
  });

  test(`${name}: a double press moves through a deck, returns to a gap, then sends`, async () => {
    await show(item(3));
    await doublePress("Keep 1");
    expect(page()).toContain("Topic 2");
    await click("第 3 题，待答");
    await doublePress("Change 3");
    expect(sent).toEqual([]);
    expect(page()).toContain("Topic 2");
    await doublePress("Keep 2");
    expect(page()).toContain("Topic 3");
    await doublePress("Change 3");
    expect(sent).toHaveLength(1);
    expect(sent[0]!.draft).toMatchObject({
      "q-1": { letters: ["A"] }, "q-2": { letters: ["A"] }, "q-3": { letters: ["B"] },
    });
  });

  test(`${name}: extra presses in one burst never touch the next question`, async () => {
    await show(item(2));
    await doublePress("Keep 1", 100, 1);
    await pressAt("Keep 2", clock + 100);
    await pressAt("Keep 2", clock + 100);
    expect(sent).toEqual([]);
    expect(pressed("Keep 2")).toBe("false");
  });

  test(`${name}: a burst on a button never reaches the button that takes its place`, async () => {
    await show(item(3));
    await click("Keep 1");
    await click("下一题");
    await pressAt("跳过此题", clock + 100);
    const ignore = Array.from(win.document.querySelectorAll("button"))
      .find((node) => node.textContent.includes("忽略"))!;
    await pressAt("", clock + 100, 1, ignore);
    expect(page()).toContain("Topic 2");
    expect(page()).not.toContain("已跳过");
    expect(dismissed).toBe(0);
    await doublePress("跳过此题", 100, 1);
    expect(page()).toContain("Topic 3");
  });

  test(`${name}: fast presses that are not one confirmed choice never send`, async () => {
    await show(item(1));
    await click("Keep 1");
    await pressAt("Change 1", clock + 100, 2);
    expect([pressed("Keep 1"), pressed("Change 1")]).toEqual(["false", "true"]);
    await type("typed between the two presses");
    await pressAt("Change 1", clock + 100, 1);
    expect(sent).toEqual([]);
    await act(() => root.render(null));
    resetDraftStoreForTests({ webAdapter: null });
    await show(item(1, true));
    await click("Change 1");
    await doublePress("Keep 1");
    await doublePress("Keep 1", 150, 1);
    expect(sent).toEqual([]);
    expect([pressed("Keep 1"), pressed("Change 1")]).toEqual(["false", "true"]);
  });

  test(`${name}: acting right after clearing a choice uses the cleared state`, async () => {
    await show(item(1));
    await click("Keep 1");
    await click("Keep 1");
    await click("发送");
    expect(sent).toEqual([]);
    expect(pressed("Keep 1")).toBe("false");
  });

  test(`${name}: a deck moves only from its button, and Enter still sends the last answer`, async () => {
    await show(item(2));
    await click("Keep 1");
    expect(page()).toContain("Topic 1");
    expect(page()).not.toContain("Topic 2");
    await type("only for the pilot");
    await click("下一题");
    expect(page()).toContain("Topic 2");
    await click("Change 2");
    expect(sent).toEqual([]);
    await enter();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.draft).toMatchObject({
      "q-1": { letters: ["A"], customText: "only for the pilot" }, "q-2": { letters: ["B"] },
    });
  });

  test(`${name}: no send-mode switch or tap-to-send hint remains`, async () => {
    for (const it of [item(1), item(2), item(1, true)]) {
      await show(it);
      for (const choose of [false, true]) {
        if (choose) await click("Keep 1");
        const labels = Array.from(win.document.querySelectorAll("[aria-label],[placeholder]"))
          .map((node) => `${node.getAttribute("aria-label")} ${node.getAttribute("placeholder")}`).join(" ")
          .replaceAll("仅填入预览，不自动发送", "");
        expect(`${page()} ${labels}`).not.toMatch(/即发|选后|已附补充|自动发送|再点选/);
      }
      await act(() => root.render(null));
      resetDraftStoreForTests({ webAdapter: null });
    }
  });

  test(`${name}: spinOffTopic renders unchecked by default, preserves double-tap, survives deck navigation, and hides on unsupported hosts`, async () => {
    const spinOffTopic = {
      title: "统一重试契约",
      question: "是否跨插件统一重试退避策略？",
      context: "当前两个插件各自硬编码了退避间隔，存在不一致。",
    };
    const makeSpinOffItem = (count: number, reopenedAt?: string): StructuredQuestionInboxItem => {
      const base = item(count);
      return {
        ...base,
        cardData: {
          ...base.cardData,
          ...(reopenedAt ? { reopenedAt } : {}),
          spinOffTopic,
        },
      };
    };

    // Unchecked default: double-tap sends immediately with dispatchSpinOff falsy; full question is visible immediately while chevron expands context without checking.
    await show(makeSpinOffItem(1));
    const toggle = () => win.document.querySelector('[data-id="ask-card-spin-off-toggle"]') as HTMLButtonElement;
    const expand = () => win.document.querySelector('[data-id="ask-card-spin-off-expand"]') as HTMLButtonElement;
    expect(toggle().getAttribute("aria-checked")).toBe("false");
    expect(page()).toContain(spinOffTopic.question);
    expect(page()).not.toContain(spinOffTopic.context);
    await pressAt("", clock + 1_000, 1, expand());
    expect(page()).toContain(spinOffTopic.context);
    expect(toggle().getAttribute("aria-checked")).toBe("false");
    await doublePress("Keep 1");
    expect(sent).toHaveLength(1);
    expect(Boolean(sent[0]!.dispatchSpinOff)).toBe(false);

    // Checked before double-tap or across multi-question deck navigation sends dispatchSpinOff: true.
    sent.length = 0;
    await act(() => root.render(null));
    resetDraftStoreForTests({ webAdapter: null });
    const deckItem = makeSpinOffItem(2);
    await show(deckItem);
    await pressAt("", clock + 1_000, 1, toggle());
    expect(toggle().getAttribute("aria-checked")).toBe("true");
    expect(getDraftPayload(deckItem.fingerprint, "question")?.spinOffSelected).toBe(true);
    await click("Keep 1");
    await click("下一题");
    expect(toggle().getAttribute("aria-checked")).toBe("true");
    await doublePress("Change 2");
    expect(sent).toHaveLength(1);
    expect(sent[0]!.dispatchSpinOff).toBe(true);

    // Reopening the same card with a new reopenedAt resets spinOffSelected back to unchecked.
    await show(makeSpinOffItem(2, "2027-01-02T00:00:00.000Z"));
    expect(toggle().getAttribute("aria-checked")).toBe("false");

    // Host explicitly reporting supportsSpinOffTopic: false hides the toggle.
    spinOffUnsupportedHosts.add("host");
    await show(makeSpinOffItem(1));
    expect(win.document.querySelector('[data-id="ask-card-spin-off-toggle"]')).toBeNull();
  });
}

const twoPlaces = (it: StructuredQuestionInboxItem) => act(() => root.render([
  h("section", { key: "chat" }, surfaces["timeline card"](it)),
  h("section", { key: "inbox" }, surfaces["inbox card"](it)),
]));

test("a press in another place that shows the same question ends a double press", async () => {
  await twoPlaces(item(1));
  await pressAt("", clock + 1_000, 1, optionIn(0, "Keep 1"));
  await pressAt("", clock + 100, 1, optionIn(1, "Change 1"));
  await pressAt("", clock + 100, 1, optionIn(1, "Keep 1"));
  await pressAt("", clock + 100, 1, optionIn(0, "Keep 1"));
  expect(sent).toEqual([]);
});

test("a waiting clear gives way to a newer edit made in another place", async () => {
  await twoPlaces(item(1));
  await pressAt("", clock + 1_000, 1, optionIn(0, "Keep 1"));
  await pressAt("", clock + 1_000, 1, optionIn(0, "Keep 1"));
  await pressAt("", clock + 100, 1, optionIn(1, "Change 1"));
  await pressAt("", clock + 100, 1, optionIn(1, "Keep 1"));
  await advanceTime(400);
  expect(optionIn(0, "Keep 1").getAttribute("aria-pressed")).toBe("true");
});

test("a pair of presses that began offline does not send once the host is back", async () => {
  const it = item(1);
  const showCard = (offline: boolean) => act(() => root.render(h(QuestionCard, {
    item: it, theme, compact: false, offline, hasNext: false, onOpenAgent: noop, onOpenFile: noop,
    onAnsweredOrStale: noop, onBusyChange: noop, onSkip: noop,
  })));
  await showCard(true);
  await click("Keep 1");
  await showCard(false);
  await pressAt("Keep 1", clock + 200, 2);
  expect(sent).toEqual([]);
  expect(pressed("Keep 1")).toBe("true");
});

test("an offline host keeps a double-pressed choice as a draft", async () => {
  const it = item(2);
  await act(() => root.render(h(QuestionCard, {
    item: it, theme, compact: false, offline: true, hasNext: false, onOpenAgent: noop, onOpenFile: noop,
    onAnsweredOrStale: noop, onBusyChange: noop, onSkip: noop,
  })));
  await doublePress("Keep 1");
  expect(page()).toContain("Topic 1");
  expect(pressed("Keep 1")).toBe("true");
  expect(sent).toEqual([]);
});

test("a stored draft from the tap-to-send version is restored and waits for Send", async () => {
  const it = item(1);
  mergeDeviceCacheSnapshot({
    deletedAt: {}, viewState: {} as never,
    drafts: { [it.fingerprint]: {
      fingerprint: it.fingerprint, serverId: it.serverId, agentId: it.agentId, updatedAt: Date.now(),
      payload: {
        kind: "question", activeIndex: 0, holdBeforeSend: false,
        answers: { "q-1": { letters: ["A"], customText: "", useCustom: false } },
      },
    } },
  });
  await act(() => root.render(surfaces["inbox card"](it)));
  expect(pressed("Keep 1")).toBe("true");
  await click("Change 1");
  expect(sent).toEqual([]);
  // Peers still running that version read this field; true stops them sending on tap.
  expect(getDraftPayload(it.fingerprint, "question")?.holdBeforeSend).toBe(true);
});
