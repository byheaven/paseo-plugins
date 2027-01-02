import { afterEach, beforeEach, expect, jest, mock, test } from "bun:test";
import { Window } from "happy-dom";
import { act, createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { PluginHostSummary } from "@getpaseo/plugin/client";
import { normalizeAskUserQuestions, PENDING_CARD_METADATA_KEY, PENDING_CARDS_METADATA_KEY } from "../shared/ask-card";
import { parseChatBlocks, transformAssistantMessageForAnnotations } from "../shared/chat-annotations";
import {
  closeAnnotationEditor,
  openBlockAnnotationEditor,
  resetChatAnnotationStoreForTests,
  updateAnnotationNote,
} from "./chat-annotation-store";
import { buildStructuredCardFingerprint } from "../shared/drafts";
import { hostInboxSnapshotSchema } from "../shared/inbox-snapshot";
import { buildNativeQuestionItem } from "../shared/native-questions";
import {
  actOnAskCardRpc,
  inboxEventsSub,
  inboxSnapshotRpc,
  resolveUncertainOutboxRpc,
  restorePendingCardsRpc,
  settleReportRpc,
} from "../shared/rpc";
import {
  matchesLocalReplyIntent,
  resetLocalActionTrackerForTests,
} from "./local-action-tracker";
import type { InboxItem, StructuredQuestionInboxItem } from "../shared/types";
import {
  getHostInboxSlot,
  hydrateDeviceInboxCache,
  receiveHostSnapshot,
  resetCrossHostStoreForTests,
} from "./cross-host-store";
import {
  getDraftPayload,
  mergeRemoteDraftsSnapshot,
  resetDraftStoreForTests,
  setInboxViewState,
} from "./draft-store";

const live = { serverId: "live", status: "online", label: "Desk" } as const;
const cached = { serverId: "cached", status: "connecting", label: "Laptop" } as const;
const theme = { colors: { accent: "#2875de", surface0: "#eee", surface1: "#fff" } };
let hosts: PluginHostSummary[];
const metadata = new Map<string, unknown>();
const composerPrompts = new Map<string, string>();
const paseoSendLog: Array<{ serverId: string; agentId: string; text: string }> = [];
const reply = transformAssistantMessageForAnnotations({
  item: { type: "assistant_message", text: "Review this paragraph.", messageId: "reply" },
  phase: "complete",
})!.items[0]!;
const box = ({ children, testID, onPointerEnter, ref, style }) =>
  h("div", { "data-id": testID, onPointerEnter, ref, hidden: style?.display === "none" }, children);

mock.module("react-native", () => ({
  Platform: { OS: "web" },
  View: box, Text: box, TextInput: () => null,
  Pressable: ({ children, disabled, onPress, accessibilityLabel, accessibilityState }) =>
    h("button", {
      disabled, onClick: onPress,
      "aria-label": accessibilityLabel, "aria-pressed": accessibilityState?.selected,
    }, children),
}));
mock.module("@getpaseo/plugin/client/ui", () => ({
  Icon: () => null, ProviderIcon: () => null, Modal: () => null,
  ScrollView: box, Markdown: box, Loading: () => "Loading", SidebarRow: ({ label }) => label,
  useToast: () => ({ error() {}, show() {} }),
  TextInput: ({ onKeyPress, value, editable, accessibilityLabel }) => h("textarea", {
    onKeyDown: onKeyPress, value, readOnly: true, disabled: !editable, "aria-label": accessibilityLabel,
  }),
  AgentChat: ({ agentId, hostId }) => h("div", {},
    h(ChatAnnotatableMessage, {
      agentId, host: { id: hostId }, item: reply, timestamp: new Date(100),
      theme, layout: { compact: true, platform: "web" },
    }),
    h("textarea", { "data-composer": agentId }),
    h(ChatFooterAskCard, { agentId, host: { id: hostId }, theme, layout: { compact: true } }),
  ),
}));
let disconnectedHosts = new Set<string>();
mock.module("@getpaseo/plugin/client", () => ({
  useAgent: (id, read) => read({ status: "idle", metadata: metadata.get(id) }),
  useHosts: () => hosts,
  getPaseoClient: (serverId = live.serverId) => {
    if (disconnectedHosts.has(serverId)) {
      throw new Error(`Paseo host is disconnected: ${serverId}`);
    }
    return {
      agents: {
        ref: (id: string) => ({
          refresh: async () => ({ agent: { id, status: "idle", metadata: metadata.get(id) } }),
          send: async (text: string) => { paseoSendLog.push({ serverId, agentId: id, text }); },
        }),
      },
    };
  },
  useRpc: () => null, useSettings: () => null,
  useComposers: (selector?: { agentId?: string }) => {
    const id = selector?.agentId;
    if (!id || !composerPrompts.has(id)) return [];
    return [{
      prompt: composerPrompts.get(id) ?? "",
      setPrompt: (next: string) => composerPrompts.set(id, next),
      focus: async () => {},
    }];
  },
  usePaseo: () => ({ agents: { ref: (id: string) => ({
    refresh: async () => ({ agent: { id, status: "idle", metadata: metadata.get(id) } }),
    send: async (text: string) => { paseoSendLog.push({ serverId: live.serverId, agentId: id, text }); },
  }) } }),
}));

const { ChatFooterAskCard } = await import("./inline-ask-card");
const { ChatAnnotatableMessage } = await import("./chat-message-annotator");
const { AskInboxSidebarItem } = await import("./sidebar-item");
const { AskInboxScreen } = await import("./inbox-screen");
const { connectInboxHostRpc, resetRpcBridgeForTests } = await import("./rpc-bridge");

function card(host: PluginHostSummary, id: string, projectOrder: number): StructuredQuestionInboxItem {
  const questions = normalizeAskUserQuestions([{
    title: `Question ${id}`, options: [{ label: `Answer ${id}` }], allowCustom: true,
  }]);
  const createdAt = new Date().toISOString();
  const cardData = { cardId: id, status: "pending" as const, questions, createdAt };
  metadata.set(id, { [PENDING_CARD_METADATA_KEY]: cardData });
  return {
    kind: "structured-question", agentId: id, agentTitle: `Conversation ${id}`,
    serverId: host.serverId, hostLabel: host.label, workspaceId: null, workspaceTitle: null,
    projectKey: String(projectOrder), projectLabel: `Project ${projectOrder}`, projectOrder,
    isBot: false, scheduleId: null, provider: "codex", askedAt: Date.now(),
    fingerprint: buildStructuredCardFingerprint(host.serverId, id, id),
    cardId: id, cardData, questions, createdAtIso: createdAt, precedingContext: "", replyPromptSummary: "",
  };
}

function snapshot(host: PluginHostSummary, items: InboxItem[], revision = 1) {
  return hostInboxSnapshotSchema.parse({
    serverId: host.serverId, hostLabel: host.label, primaryReturnTarget: null,
    items, revision, generatedAtMs: Date.now(),
  });
}

let win: Window;
let root: ReturnType<typeof createRoot>;
let queries: QueryClient;
let release: (() => void) | undefined;

beforeEach(() => {
  disconnectedHosts.clear();
  win = new Window();
  Object.assign(globalThis, {
    window: win, document: win.document, IS_REACT_ACT_ENVIRONMENT: true,
    MutationObserver: win.MutationObserver, ResizeObserver: win.ResizeObserver,
  });
  root = createRoot(win.document.body);
  queries = new QueryClient();
  hosts = [live, cached];
  metadata.clear();
  composerPrompts.clear();
  paseoSendLog.length = 0;
  resetDraftStoreForTests();
  resetChatAnnotationStoreForTests();
  resetCrossHostStoreForTests();
  resetLocalActionTrackerForTests();
  resetRpcBridgeForTests();
});

afterEach(async () => {
  try {
    await act(() => root.unmount());
    release?.();
    release = undefined;
    queries.clear();
  } finally {
    jest.useRealTimers();
    await win.happyDOM.close();
    for (const key of ["window", "document", "IS_REACT_ACT_ENVIRONMENT", "matchMedia", "MutationObserver", "ResizeObserver"]) Reflect.deleteProperty(globalThis, key);
  }
});

const render = (
  compact: boolean,
  params = { view: "pending" },
  extra: {
    navigation?: { openAgent: (target: { agentId: string; serverId?: string }) => void };
    platform?: "web" | "ios";
  } = {},
) => act(() => {
  root.render(h(QueryClientProvider, { client: queries },
    h(AskInboxScreen, {
      host: { id: live.serverId },
      theme,
      layout: { compact, platform: extra.platform ?? "web" },
      params,
      ...(extra.navigation ? { navigation: extra.navigation } : {}),
    }),
  ));
});

function button(label: string) {
  const match = Array.from(win.document.querySelectorAll("button"))
    .find((node) => node.textContent.includes(label) || node.getAttribute("aria-label") === label);
  if (!match) throw new Error(`Expected a button for ${label} in ${win.document.body.textContent}`);
  return match;
}

async function answer(label: string) {
  await act(() => button(label).click());
  await act(() => button("发送").click());
}

function connectQueue(items: StructuredQuestionInboxItem[]) {
  const ack = Promise.withResolvers<unknown>();
  release = connectInboxHostRpc({
    subscribe(contract, _, push) {
      if (contract === inboxEventsSub) push(snapshot(live, items));
      return { ready: Promise.resolve(), release: async () => {} };
    },
    async rpc(contract) {
      if (contract === restorePendingCardsRpc) return restorePendingCardsRpc.output.parse({ failed: 0 });
      if (contract === actOnAskCardRpc) return ack.promise;
      if (contract === inboxSnapshotRpc) return snapshot(live, items);
      throw new Error(`Unexpected RPC: ${contract.name}`);
    },
  });
  return ack;
}

test("compact queue keeps a lone cached item selectable but never restores it automatically", async () => {
  const item = card(cached, "old", 0);
  hosts = [cached];
  receiveHostSnapshot(snapshot(cached, [item]), "subscription");
  setInboxViewState({ selectedFingerprint: item.fingerprint });
  await render(true);
  const page = win.document.body;
  expect(page.textContent).not.toContain("Answer old");
  expect(page.textContent).not.toContain("缓存");
  expect(page.textContent).not.toContain("Loading");
  await act(() => button("Conversation old").click());
  expect(page.textContent).toContain("草稿");
  await act(() => button("Answer old").click());
  expect(getDraftPayload(item.fingerprint, "question")?.answers["q-1"].letters).toEqual(["A"]);
  const input = page.querySelector("textarea")!;
  Object.assign(globalThis, { matchMedia: () => ({ matches: true }) });
  await act(() => { input.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
  expect(page.textContent).not.toMatch(/连接|发送中|发送失败/);
  hosts = [live, cached];
  await act(() => { connectQueue([card(live, "fresh", 1)]); });
  await render(true);
  expect(button("Answer old").getAttribute("aria-pressed")).toBe("true");
  expect(page.textContent).not.toContain("Answer fresh");
  await render(true, { view: "auto", focusAt: "fresh-entry" });
  expect(page.textContent).toContain("Answer fresh");
});

test("a visible live composer survives its host sleeping, but a new entry does not reopen the cache", async () => {
  const current = card(live, "working", 1);
  const peer = { ...cached, status: "online" } as const;
  const other = card(peer, "peer", 2);
  hosts = [live, peer];
  receiveHostSnapshot(snapshot(peer, [other]), "subscription");
  connectQueue([current]);
  await render(true);
  const page = win.document.body;
  const composer = page.querySelector('textarea[data-composer="working"]')!;
  composer.value = "unsent reply";
  hosts = [{ ...live, status: "connecting" }, peer];
  await render(true);
  expect(page.textContent).not.toContain("Answer peer");
  expect(composer.isConnected).toBe(true);
  expect(composer.closest("[hidden]")).not.toBeNull();
  expect(page.textContent).toContain("草稿");
  await act(() => button("Answer working").click());
  expect(getDraftPayload(current.fingerprint, "question")?.answers["q-1"].letters).toEqual(["A"]);
  expect(page.textContent).not.toContain("发送中");
  hosts = [live, peer];
  await render(true);
  await act(() => { receiveHostSnapshot(snapshot(live, [current], 2), "subscription"); });
  expect(composer.isConnected).toBe(true);
  expect(composer.closest("[hidden]")).toBeNull();
  expect(composer.value).toBe("unsent reply");
  hosts = [{ ...live, status: "connecting" }, peer];
  await render(true, { view: "auto", focusAt: "new-entry" });
  expect(page.textContent).toContain("Answer peer");
  expect(page.textContent).not.toContain("Answer working");
});

test("a restored live native question keeps the same form slot until leaving the inbox", async () => {
  const item = buildNativeQuestionItem({
    serverId: live.serverId, hostLabel: live.label, agentId: "native", workspaceId: null,
    agentTitle: "Conversation native", workspaceTitle: null, provider: "codex",
    project: { key: "project", label: "Project", order: 1 },
    isBot: false, scheduleId: null, askedAt: Date.now(),
    request: { id: "publish", kind: "question", name: "request_user_input_async", title: "Publish?" },
  })!;
  receiveHostSnapshot(snapshot(live, [item]), "subscription");
  setInboxViewState({ selectedFingerprint: item.fingerprint });
  await render(false);
  const form = win.document.querySelector('textarea[data-composer="native"]')!;
  form.value = "unsaved";
  hosts = [{ ...live, status: "connecting" }];
  await render(false);
  expect(form.isConnected).toBe(true);
  expect(form.closest("[hidden]")).not.toBeNull();
  expect(win.document.body.textContent).toContain("草稿");
  hosts = [live];
  await render(false);
  await act(() => { receiveHostSnapshot(snapshot(live, [item], 2), "subscription"); });
  expect(form.isConnected).toBe(true);
  expect(form.closest("[hidden]")).toBeNull();
  expect(form.value).toBe("unsaved");
  hosts = [{ ...live, status: "connecting" }];
  await render(false, { view: "pending", focusAt: "another-entry" });
  expect(form.isConnected).toBe(false);
  expect(win.document.body.textContent).not.toContain("草稿");
});

test("a queued successor that goes offline before the receipt never opens automatically", async () => {
  const current = card(live, "awaiting-receipt", 1);
  const peer = { ...cached, status: "online" } as const;
  hosts = [live, peer];
  receiveHostSnapshot(snapshot(peer, [card(peer, "peer", 2)]), "subscription");
  const ack = connectQueue([current]);
  await render(true);
  await answer("Answer awaiting-receipt");
  hosts = [live, cached];
  await render(true);
  await act(() => ack.resolve(actOnAskCardRpc.output.parse({ status: "answered" })));
  expect(win.document.body.textContent).toContain("Conversation peer");
  expect(win.document.body.textContent).not.toMatch(/Answer |Loading/);
});

test("grouping and skipping never interleave cache, including the last acknowledgement", async () => {
  const old = card(cached, "old", 1);
  const other = card(cached, "other", 0);
  receiveHostSnapshot(snapshot(cached, [old, other]), "subscription");
  const first = card(live, "first", 1);
  const second = card(live, "second", 2);
  const ack = connectQueue([first, second]);
  await render(false);
  const page = win.document.body;
  const order = () => Array.from(page.querySelectorAll("button"))
    .map(node => node.textContent.match(/Conversation (\w+)/)?.[1]).filter(Boolean);
  expect(order()).toEqual(["first", "second", "other", "old"]);
  expect(page.textContent).not.toMatch(/连接中|正在连接/);
  await act(() => button("跳过到下一条").click());
  expect(page.textContent).toContain("Answer second");
  await answer("Answer second");
  await act(() => ack.resolve(actOnAskCardRpc.output.parse({ status: "answered" })));
  expect(page.textContent).toContain("Answer first");
  await answer("Answer first");
  expect(order()).toEqual(["other", "old"]);
  expect(page.textContent).not.toMatch(/Answer |Loading/);
  await act(() => button("Conversation old").click());
  expect(page.textContent).toContain("Answer old");
});

test("a live inbox change keeps the empty annotation editor mounted until the user finishes", async () => {
  const current = card(live, "current", 1);
  const next = card(live, "next", 2);
  const queue = [current];
  connectQueue(queue);
  await render(true);
  const block = parseChatBlocks(reply.data.text)[0]!;
  await act(() => {
    openBlockAnnotationEditor({
      serverId: live.serverId, agentId: current.agentId, messageKey: "msg:reply", messageOrder: 100,
      blockId: block.id, blockIndex: block.index, blockKind: block.kind, fullBlockQuoteText: block.quoteText,
    });
  });
  const editor = win.document.querySelector('textarea[aria-label="段落批注内容"]')!;
  editor.focus();
  await act(() => {
    metadata.delete(current.agentId);
    queue.splice(0, 1, next);
    receiveHostSnapshot(snapshot(live, queue, 2), "subscription");
  });
  expect(editor.isConnected).toBe(true);
  expect(win.document.activeElement).toBe(editor);
  await act(() => closeAnnotationEditor(live.serverId, current.agentId));
  expect(win.document.body.textContent).toContain("Answer next");
});

test("a sent answer stays visible and locked until acknowledgement even if both streams advance first", async () => {
  const current = card(live, "now", 1);
  const next = card(live, "next", 2);
  const ack = connectQueue([current, next]);
  setInboxViewState({ selectedFingerprint: current.fingerprint });
  await render(true);
  await answer("Answer now");
  expect(button("Answer now").disabled).toBe(true);
  expect(win.document.body.textContent).toContain("发送中");
  await act(() => {
    metadata.delete(current.agentId);
    mergeRemoteDraftsSnapshot({
      serverId: live.serverId, deletedAt: { [current.fingerprint]: Date.now() }, drafts: {},
    });
    receiveHostSnapshot(snapshot(live, [next], 2), "subscription");
  });
  expect(win.document.body.textContent).toContain("发送中");
  expect(win.document.body.textContent).not.toContain("Answer next");
  await act(() => ack.resolve(actOnAskCardRpc.output.parse({ status: "answered" })));
  expect(win.document.body.textContent).toContain("Answer next");
  expect(getDraftPayload(current.fingerprint, "question")).toBeNull();
});

test("a rejected answer leaves the same selected draft on screen", async () => {
  const current = card(live, "retry", 1);
  const ack = connectQueue([current]);
  await render(true);
  await answer("Answer retry");
  await act(() => ack.reject(new Error("Delivery unavailable")));
  expect(button("Answer retry").getAttribute("aria-pressed")).toBe("true");
  expect(win.document.body.textContent).toContain("Delivery unavailable");
  expect(getDraftPayload(current.fingerprint, "question")?.answers["q-1"].letters).toEqual(["A"]);
});

test("notification focus waits for the exact target, then survives a missing item", async () => {
  const item = card(live, "notice", 1);
  const sibling = card(live, "sibling", 2);
  const params = {
    view: "pending", notice: "1", serverId: live.serverId,
    agentId: item.agentId, fingerprint: item.fingerprint,
  };
  hosts = [{ ...live, status: "connecting" }];
  receiveHostSnapshot(snapshot(live, [item]), "subscription");
  await render(true, params);
  const page = win.document.body;
  expect(page.textContent).not.toMatch(/Answer |Loading|连接中/);
  hosts = [live];
  await act(() => { connectQueue([sibling]); });
  await render(true, params);
  expect(page.textContent).not.toMatch(/Answer |Loading/);
  await act(() => button("返回收件箱").click());
  expect(page.textContent).toContain("Answer sibling");
});

test("sidebar hover skips cache-only rows and advances to a live peer once accepted", async () => {
  jest.useFakeTimers();
  win.HTMLElement.prototype.showPopover = () => {};
  win.HTMLElement.prototype.getBoundingClientRect = function () {
    const top = this.textContent.includes("Conversation beta") ? 80 : 20;
    return new win.DOMRect(10, top, 240, 40);
  };
  const old = card(cached, "desktop", 0);
  receiveHostSnapshot(snapshot(cached, [old]), "subscription");
  const beta = card(live, "beta", 2);
  const ack = connectQueue([card(live, "alpha", 1), beta]);
  await act(() => root.render(h(AskInboxSidebarItem, {
    theme, layout: { platform: "web", compact: false },
  })));
  const hover = (label: string) => act(async () => {
    const anchor = button(label).parentElement!;
    anchor.dispatchEvent(new win.PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" }));
    await jest.advanceTimersByTimeAsync(220);
  });
  await hover("Conversation desktop");
  expect(win.document.body.textContent).not.toContain("Answer desktop");
  await hover("Conversation alpha");
  await answer("Answer alpha");
  await act(() => { receiveHostSnapshot(snapshot(live, [beta], 2), "subscription"); });
  await act(() => { win.dispatchEvent(new win.Event("resize")); });
  expect(win.document.body.textContent).toContain("发送中");
  await act(() => ack.resolve(actOnAskCardRpc.output.parse({ status: "answered" })));
  expect(win.document.body.textContent).toContain("Answer beta");
  const panel = win.document.querySelector('[data-id="ask-inbox-hover-preview"]');
  expect(panel?.style.top).toBe("80px");
  expect(win.document.body.textContent).not.toContain("Answer desktop");
});

test("three cards in one chat never show the newest card in place of the selected card", async () => {
  const agentId = "same-chat";
  const [first, second, third] = ["one", "two", "three"].map((id, index) => ({
    ...card(live, id, 1),
    agentId, askedAt: Date.now() + index,
    fingerprint: buildStructuredCardFingerprint(live.serverId, agentId, id),
  }));
  const publish = (...items: StructuredQuestionInboxItem[]) =>
    metadata.set(agentId, { [PENDING_CARDS_METADATA_KEY]: items.map(item => item.cardData) });
  publish(first, second, third);
  const ack = connectQueue([first, second, third]);
  await render(true);
  const page = win.document.body;
  await answer("Answer one");
  publish(third);
  await render(true);
  expect(page.textContent).toContain("发送中");
  expect(page.textContent).not.toContain("Answer three");
  await act(() => ack.resolve(actOnAskCardRpc.output.parse({ status: "answered" })));
  expect(page.textContent).not.toContain("Answer three");
  expect(page.textContent).toContain("Answer two");
  publish(second, third);
  await render(true);
  expect(page.textContent).toContain("Answer two");
});

test("rate-limit errors never surface in Inbox screen, sidebar header badge, or hover popover while real faults stay visible", async () => {
  const nowIso = new Date().toISOString();
  const rateLimitErr: InboxItem = {
    fingerprint: `err:${live.serverId}:rl-agent:${nowIso}:rl`,
    kind: "error",
    serverId: live.serverId,
    hostLabel: live.label,
    agentId: "rl-agent",
    workspaceId: "wks-rl",
    agentTitle: "QuotaStoppedAgent",
    workspaceTitle: "QuotaWorkspace",
    provider: "codex",
    projectKey: "workflow",
    projectLabel: "Workflow",
    projectOrder: 1,
    isBot: false,
    scheduleId: null,
    askedAt: Date.now(),
    errorMessage: "You've hit your 5-hour usage limit",
    occurredAtIso: nowIso,
    turnId: "t-rl",
    failureKind: "rate_limit",
  };
  const realFaultErr: InboxItem = {
    fingerprint: `err:${live.serverId}:crash-agent:${nowIso}:crash`,
    kind: "error",
    serverId: live.serverId,
    hostLabel: live.label,
    agentId: "crash-agent",
    workspaceId: "wks-crash",
    agentTitle: "CrashedAgent",
    workspaceTitle: "CrashWorkspace",
    provider: "codex",
    projectKey: "workflow",
    projectLabel: "Workflow",
    projectOrder: 1,
    isBot: false,
    scheduleId: null,
    askedAt: Date.now(),
    errorMessage: "ENOSPC: no space left on device",
    occurredAtIso: nowIso,
    turnId: "t-crash",
    failureKind: "error",
  };

  hosts = [live];
  // Even if a pre-upgrade host sends a rate_limit error item, Inbox surfaces show 0 pending items.
  receiveHostSnapshot(snapshot(live, [rateLimitErr], 1), "subscription");
  await render(false, { view: "pending" });
  expect(win.document.body.textContent).not.toContain("QuotaStoppedAgent");
  expect(win.document.body.textContent).not.toContain("额度受限");

  await act(() => root.render(h(AskInboxSidebarItem, {
    theme,
    layout: { platform: "web", compact: false },
    currentScreen: null,
    openScreen: () => {},
    openPopover: () => {},
  })));
  expect(win.document.body.textContent).not.toContain("QuotaStoppedAgent");
  expect(win.document.body.textContent).not.toContain("1");

  // Once a real fault joins alongside the hidden rate_limit item, Inbox shows only the real fault (count 1).
  await act(() => {
    receiveHostSnapshot(snapshot(live, [rateLimitErr, realFaultErr], 2), "subscription");
  });
  expect(win.document.body.textContent).toContain("CrashedAgent");
  expect(win.document.body.textContent).toContain("出错");
  expect(win.document.body.textContent).not.toContain("QuotaStoppedAgent");
  expect(win.document.body.textContent).not.toContain("额度受限");
});

test("clearing the last mobile card waits for a connecting primary-Bot host and returns automatically once online", async () => {
  const botHost = { serverId: "bot-host", status: "connecting", label: "PrimaryHost" } as const;
  const botTarget = { serverId: botHost.serverId, agentId: "bot-main", label: "Assistant" };
  const current = card(live, "mobile-last", 1);
  const opened: Array<{ agentId: string; serverId?: string }> = [];
  hosts = [live, botHost];
  const ack = connectQueue([current]);
  await render(true, { view: "pending" }, {
    platform: "ios",
    navigation: { openAgent: (target) => opened.push(target) },
  });

  await answer("Answer mobile-last");
  await act(() => ack.resolve(actOnAskCardRpc.output.parse({ status: "answered" })));
  // Primary Bot host is still connecting: must not jump from cache yet, nor abandon auto-return.
  expect(opened).toEqual([]);

  hosts = [live, { ...botHost, status: "online" }];
  await render(true, { view: "pending" }, {
    platform: "ios",
    navigation: { openAgent: (target) => opened.push(target) },
  });
  await act(() => {
    receiveHostSnapshot(
      hostInboxSnapshotSchema.parse({
        serverId: botHost.serverId,
        hostLabel: botHost.label,
        primaryReturnTarget: botTarget,
        primaryReturnCandidates: [{ ...botTarget, source: "personal-assistants" }],
        items: [],
        revision: 1,
        generatedAtMs: Date.now(),
      }),
      "subscription",
    );
  });

  expect(opened).toEqual([{ agentId: botTarget.agentId, serverId: botTarget.serverId }]);
});

test("cross-host embedded composer submit on mobile records local reply intent even for report items without an ask card", async () => {
  const remote = { serverId: "remote-host", status: "online", label: "RemoteHost" } as const;
  const nowIso = new Date().toISOString();
  const reportItem: InboxItem = {
    fingerprint: `report:${remote.serverId}:daily-report:${nowIso}`,
    kind: "report",
    serverId: remote.serverId,
    hostLabel: remote.label,
    agentId: "daily-report",
    workspaceId: "ws-digest",
    agentTitle: "Daily Digest",
    workspaceTitle: "Daily Digest",
    provider: "antigravity",
    projectKey: "digest",
    projectLabel: "Digest",
    projectOrder: 2,
    isBot: false,
    scheduleId: "sched-1",
    askedAt: Date.now(),
    summary: "Daily summary",
    replyText: "Daily summary body.",
    blocks: [],
    lastReplyAtIso: nowIso,
  };
  hosts = [live, remote];
  receiveHostSnapshot(snapshot(remote, [reportItem], 1), "subscription");
  composerPrompts.set("daily-report", "Which secondary signals should we monitor next?");
  await render(true, { view: "pending" }, { platform: "ios" });

  // Simulate user hitting Send inside remote host's embedded AgentChat composer.
  composerPrompts.set("daily-report", "");
  await render(true, { view: "pending" }, { platform: "ios" });

  expect(
    matchesLocalReplyIntent(remote.serverId, "daily-report", {
      text: "Which secondary signals should we monitor next?",
    }),
  ).toBe(true);
});

test("cross-host UnsentNotesStrip enables send using the remote host composer and client while disabling archived remote sessions (E14)", async () => {
  jest.useFakeTimers();
  const remote = { serverId: "remote-host", status: "online", label: "RemoteHost" } as const;
  const nowIso = new Date().toISOString();
  const makeReport = (host: PluginHostSummary, agentId: string): InboxItem => ({
    fingerprint: `report:${host.serverId}:${agentId}:${nowIso}`,
    kind: "report",
    serverId: host.serverId,
    hostLabel: host.label,
    agentId,
    workspaceId: `ws-${agentId}`,
    agentTitle: `Digest ${agentId}`,
    workspaceTitle: `Digest ${agentId}`,
    provider: "antigravity",
    projectKey: "digest",
    projectLabel: "Digest",
    projectOrder: 2,
    isBot: false,
    scheduleId: "sched-1",
    askedAt: Date.now(),
    summary: "Daily summary",
    replyText: "Daily summary body.",
    blocks: [],
    lastReplyAtIso: nowIso,
  });

  const remoteLiveReport = makeReport(remote, "remote-report-live");
  const remoteArchivedReport = makeReport(remote, "remote-report-archived");
  const localReport = makeReport(live, "local-report-live");

  const remoteComposers = new Map<string, { prompt: string }>([
    [remoteLiveReport.agentId, { prompt: "" }],
  ]);
  const releaseRemote = connectInboxHostRpc({
    paseo: {
      hosts: { list: async () => ({ self: { serverId: remote.serverId, label: remote.label } }) },
      agents: {
        ref: (id: string) => ({
          send: async (text: string) => {
            paseoSendLog.push({ serverId: remote.serverId, agentId: id, text });
          },
        }),
      },
    },
    composers: (selector?: { agentId?: string }) => {
      const target = selector?.agentId ? remoteComposers.get(selector.agentId) : undefined;
      return target
        ? [{
            prompt: target.prompt,
            setPrompt: (next: string) => { target.prompt = next; },
            focus: async () => {},
          }]
        : [];
    },
    subscribe(contract, _, push) {
      if (contract === inboxEventsSub) {
        push(snapshot(remote, [remoteLiveReport, remoteArchivedReport], 1));
      }
      return { ready: Promise.resolve(), release: async () => {} };
    },
    async rpc(contract) {
      if (contract === restorePendingCardsRpc) return restorePendingCardsRpc.output.parse({ failed: 0 });
      if (contract === inboxSnapshotRpc) return snapshot(remote, [remoteLiveReport, remoteArchivedReport], 1);
      throw new Error(`Unexpected RPC: ${contract.name}`);
    },
  } as never);

  try {
    hosts = [live, remote];
    const addPendingNote = (hostId: string, agentId: string, text: string) => {
      const entry = openBlockAnnotationEditor({
        serverId: hostId,
        agentId,
        messageKey: "msg:reply",
        messageOrder: 100,
        blockId: "p-0",
        blockIndex: 0,
        blockKind: "paragraph",
        fullBlockQuoteText: "Daily summary body.",
      });
      updateAnnotationNote(hostId, agentId, entry.id, text);
      closeAnnotationEditor(hostId, agentId, entry.id);
    };
    addPendingNote(remote.serverId, remoteLiveReport.agentId, "Remote note to send");
    addPendingNote(remote.serverId, remoteArchivedReport.agentId, "Archived remote note");
    addPendingNote(live.serverId, localReport.agentId, "Local note to send");

    // 1. Cross-host live report: local useComposers returns [] (not in composerPrompts),
    //    yet UnsentNotesStrip MUST enable send via remote host's composer + client.
    setInboxViewState({ selectedFingerprint: remoteLiveReport.fingerprint });
    await render(false, { view: "pending" });
    jest.advanceTimersByTime(600);
    await act(() => button("已阅").click());
    const remoteSendBtn = button("发送批注");
    expect(remoteSendBtn.disabled).toBe(false);
    await act(async () => {
      remoteSendBtn.click();
      await Promise.resolve();
    });
    expect(paseoSendLog).toHaveLength(1);
    expect(paseoSendLog[0]!.serverId).toBe(remote.serverId);
    expect(paseoSendLog[0]!.agentId).toBe(remoteLiveReport.agentId);

    // 2. Archived remote report (no live composer on remote host): button stays disabled.
    //    Even if local host happens to have a composer with the same id, never leak across hosts.
    composerPrompts.set(remoteArchivedReport.agentId, "unrelated local prompt");
    await act(() => button(`Digest ${remoteArchivedReport.agentId}`).click());
    await render(false, { view: "pending" });
    jest.advanceTimersByTime(600);
    await act(() => button("已阅").click());
    expect(button("发送批注").disabled).toBe(true);

    // 2b. Disconnected remote host (getPaseoClient throws): renders strip without crashing,
    //     disables send, and keeps "不发，标为已阅" operational.
    disconnectedHosts.add(remote.serverId);
    hosts = [live, { ...remote, status: "offline" }];
    await render(false, { view: "pending" });
    expect(button("发送批注").disabled).toBe(true);
    expect(button("不发，标为已阅").disabled).toBe(false);
    disconnectedHosts.delete(remote.serverId);
    hosts = [live, remote];

    // 3. Same-host local report control: button enabled and sends via local host.
    paseoSendLog.length = 0;
    composerPrompts.set(localReport.agentId, "");
    await act(() => {
      receiveHostSnapshot(snapshot(live, [localReport], 1), "subscription");
    });
    await act(() => button(`Digest ${localReport.agentId}`).click());
    await render(false, { view: "pending" });
    jest.advanceTimersByTime(600);
    await act(() => button("已阅").click());
    const localSendBtn = button("发送批注");
    expect(localSendBtn.disabled).toBe(false);
    await act(async () => {
      localSendBtn.click();
      await Promise.resolve();
    });
    expect(paseoSendLog).toHaveLength(1);
    expect(paseoSendLog[0]!.serverId).toBe(live.serverId);
    expect(paseoSendLog[0]!.agentId).toBe(localReport.agentId);
  } finally {
    releaseRemote();
  }
});

test("uncertain text-question renders recovery actions in live chat and invokes resolveUncertainOutboxRpc (E05 UI)", async () => {
  const resolveCalls: Array<{ agentId: string; outboxId: string; action: string }> = [];
  const uncertainItem: InboxItem = {
    fingerprint: `text:${live.serverId}:agent-text-u:1000:abc`,
    kind: "text-question",
    replySource: "standalone",
    serverId: live.serverId,
    hostLabel: live.label,
    agentId: "agent-text-u",
    workspaceId: "ws-u",
    agentTitle: "Uncertain Text Agent",
    workspaceTitle: "Work",
    provider: "codex",
    projectKey: "workflow",
    projectLabel: "Workflow",
    projectOrder: 1,
    isBot: false,
    scheduleId: null,
    askedAt: Date.now(),
    questions: normalizeAskUserQuestions([{ title: "Proceed?", options: [{ label: "Yes" }], allowCustom: true }]),
    precedingContext: "",
    replyPromptSummary: "",
    replyText: "1. Proceed?\nA. Yes\n\n❓ 待你回复",
    deliveryStatus: "uncertain",
    deliveryError: "回执尚未确认，暂不自动重发",
    deliveryAttemptId: "outbox-text-u1",
    deliveryRevision: 5,
  };
  release = connectInboxHostRpc({
    subscribe(contract, _, push) {
      if (contract === inboxEventsSub) push(snapshot(live, [uncertainItem], 1));
      return { ready: Promise.resolve(), release: async () => {} };
    },
    async rpc(contract, input) {
      if (contract === restorePendingCardsRpc) return restorePendingCardsRpc.output.parse({ failed: 0 });
      if (contract === inboxSnapshotRpc) return snapshot(live, [uncertainItem], 1);
      if (contract === resolveUncertainOutboxRpc) {
        resolveCalls.push(input as { agentId: string; outboxId: string; action: string });
        return resolveUncertainOutboxRpc.output.parse({ ok: true, deliveryStatus: "queued" });
      }
      throw new Error(`Unexpected RPC: ${contract.name}`);
    },
  } as never);

  setInboxViewState({ selectedFingerprint: uncertainItem.fingerprint });
  await render(false, { view: "pending" });
  expect(win.document.body.textContent).toContain("回执尚未确认");
  expect(win.document.querySelector('[data-id="inbox-text-question-uncertain-strip"]')).not.toBeNull();
  // Header dismiss is hidden while uncertain so FIFO blockers cannot be silently dismissed.
  const dismissBtn = Array.from(win.document.querySelectorAll("button"))
    .find((node) => node.getAttribute("aria-label") === "忽略此题");
  expect(dismissBtn).toBeUndefined();

  // Offline/fallback QuestionCard surface must disable options/input and block shortcut submits while uncertain.
  hosts = [{ ...live, status: "offline" }];
  await render(false, { view: "pending" });
  expect(win.document.querySelector('[data-id="text-question-uncertain-banner"]')).not.toBeNull();
  const optionBtn = Array.from(win.document.querySelectorAll("button"))
    .find((node) => node.textContent?.includes("Yes"));
  expect(optionBtn?.disabled).toBe(true);
  const answerInput = win.document.querySelector("textarea") as HTMLTextAreaElement | null;
  expect(answerInput?.disabled).toBe(true);
  hosts = [live];
  await render(false, { view: "pending" });
  await act(() => {
    receiveHostSnapshot(snapshot(live, [uncertainItem], 2), "subscription");
  });
  await render(false, { view: "pending" });

  await act(async () => {
    button("确认重发").click();
    await Promise.resolve();
  });
  expect(resolveCalls).toEqual([
    { agentId: "agent-text-u", outboxId: "outbox-text-u1", action: "retry" },
  ]);
});

test("switching away from a report and back clears unsent-notes warning so header mark-read stays responsive (E15)", async () => {
  jest.useFakeTimers();
  const nowIso = new Date().toISOString();
  const makeReport = (agentId: string): InboxItem => ({
    fingerprint: `report:${live.serverId}:${agentId}:${nowIso}`,
    kind: "report",
    serverId: live.serverId,
    hostLabel: live.label,
    agentId,
    workspaceId: `ws-${agentId}`,
    agentTitle: `Digest ${agentId}`,
    workspaceTitle: `Digest ${agentId}`,
    provider: "antigravity",
    projectKey: "digest",
    projectLabel: "Digest",
    projectOrder: 2,
    isBot: false,
    scheduleId: "sched-1",
    askedAt: Date.now(),
    summary: `Summary ${agentId}`,
    replyText: `Body ${agentId}.`,
    blocks: [],
    lastReplyAtIso: nowIso,
  });

  const reportA = makeReport("e15-report-a");
  const reportB = makeReport("e15-report-b");
  const settledReportAgentIds: string[] = [];

  release = connectInboxHostRpc({
    subscribe(contract, _, push) {
      if (contract === inboxEventsSub) push(snapshot(live, [reportA, reportB], 1));
      return { ready: Promise.resolve(), release: async () => {} };
    },
    async rpc(contract, input) {
      if (contract === restorePendingCardsRpc) return restorePendingCardsRpc.output.parse({ failed: 0 });
      if (contract === inboxSnapshotRpc) return snapshot(live, [reportA, reportB], 1);
      if (contract === settleReportRpc) {
        settledReportAgentIds.push((input as { agentId: string }).agentId);
        return settleReportRpc.output.parse({ status: "read", readAtIso: nowIso });
      }
      throw new Error(`Unexpected RPC: ${contract.name}`);
    },
  } as never);

  const note = openBlockAnnotationEditor({
    serverId: live.serverId,
    agentId: reportA.agentId,
    messageKey: "msg:reply",
    messageOrder: 100,
    blockId: "p-0",
    blockIndex: 0,
    blockKind: "paragraph",
    fullBlockQuoteText: "Body e15-report-a.",
  });
  updateAnnotationNote(live.serverId, reportA.agentId, note.id, "Unsent draft note");
  closeAnnotationEditor(live.serverId, reportA.agentId, note.id);

  // 1. Trigger unsent-notes warning on reportA.
  setInboxViewState({ selectedFingerprint: reportA.fingerprint });
  await render(false, { view: "pending" });
  jest.advanceTimersByTime(600);
  await act(() => button("已阅").click());
  expect(win.document.querySelector('[data-id="inbox-unsent-notes-strip"]')).not.toBeNull();

  // 2. Switch to reportB and back to reportA -> warning strip MUST NOT remain stuck open.
  await act(() => button(`Digest ${reportB.agentId}`).click());
  await render(false, { view: "pending" });
  expect(win.document.querySelector('[data-id="inbox-unsent-notes-strip"]')).toBeNull();

  await act(() => button(`Digest ${reportA.agentId}`).click());
  await render(false, { view: "pending" });
  expect(win.document.querySelector('[data-id="inbox-unsent-notes-strip"]')).toBeNull();

  // 3. Header "已阅" MUST respond again to show the warning strip, and confirming mark-read settles reportA.
  jest.advanceTimersByTime(600);
  await act(() => button("已阅").click());
  expect(win.document.querySelector('[data-id="inbox-unsent-notes-strip"]')).not.toBeNull();
  await act(async () => {
    button("不发，标为已阅").click();
    await Promise.resolve();
  });
  expect(settledReportAgentIds).toEqual([reportA.agentId]);
});

test("multi-host staggered open preserves row order and transient RPC failure on outbox-capable host does not resurrect pending cards via fallback", async () => {
  const peer = { ...cached, status: "online" as const };
  const peerCard = card(peer, "peer-top", 1);
  const localSibling = card(live, "local-sibling", 2);
  const localUncertainPending = card(live, "local-uncertain", 2);
  const localSnap = { ...snapshot(live, [localSibling], 1), supportsAsyncOutbox: true };
  const peerSnap = { ...snapshot(peer, [peerCard], 1), supportsAsyncOutbox: true };

  hosts = [live, peer];
  metadata.set(localUncertainPending.agentId, {
    [PENDING_CARDS_METADATA_KEY]: [localUncertainPending.cardData, localSibling.cardData],
  });
  hydrateDeviceInboxCache({
    hosts: {
      [live.serverId]: { savedAtMs: Date.now(), snapshot: localSnap },
      [peer.serverId]: { savedAtMs: Date.now(), snapshot: peerSnap },
    },
    settledAt: {},
    dismissedAgents: {},
    pendingReads: {},
  });

  let failLocalSnapshotRpc = false;
  const attachHost = (snap: typeof localSnap) =>
    connectInboxHostRpc({
      subscribe(contract, _, push) {
        if (contract === inboxEventsSub) push(snap);
        return { ready: Promise.resolve(), release: async () => {} };
      },
      async rpc(contract) {
        if (contract === restorePendingCardsRpc) return restorePendingCardsRpc.output.parse({ failed: 0 });
        if (contract === inboxSnapshotRpc) {
          if (failLocalSnapshotRpc && snap === localSnap) throw new Error("temporary snapshot failure");
          return snap;
        }
        throw new Error(`Unexpected RPC: ${contract.name}`);
      },
    } as never);

  const rowOrder = () =>
    Array.from(win.document.querySelectorAll("button"))
      .map((btn) => btn.textContent?.match(/Conversation (?:peer-top|local-sibling|local-uncertain)/)?.[0])
      .filter(Boolean);

  const releases: Array<() => void> = [];
  try {
    await render(false);
    expect(rowOrder()).toEqual(["Conversation peer-top", "Conversation local-sibling"]);

    // Connect lower-ranked local host first, then higher-ranked peer host -> row order must never jump.
    await act(async () => {
      releases.push(attachHost(localSnap));
    });
    expect(rowOrder()).toEqual(["Conversation peer-top", "Conversation local-sibling"]);

    await act(async () => {
      releases.push(attachHost(peerSnap));
    });
    expect(rowOrder()).toEqual(["Conversation peer-top", "Conversation local-sibling"]);

    // Transient snapshot RPC error on outbox-capable host keeps last authoritative rows read-only (no fallback resurrection).
    failLocalSnapshotRpc = true;
    await act(async () => {
      button("刷新收件箱").click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(getHostInboxSlot(live.serverId)?.source).toBe("rpc");
    expect(getHostInboxSlot(live.serverId)?.phase).toBe("failed");
    expect(getHostInboxSlot(live.serverId)?.snapshot?.items.map((i) => i.cardId)).toEqual(["local-sibling"]);
    expect(rowOrder()).not.toContain("Conversation local-uncertain");

    // Subsequent healthy refresh recovers cleanly.
    failLocalSnapshotRpc = false;
    await act(async () => {
      button("刷新收件箱").click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(getHostInboxSlot(live.serverId)?.phase).toBe("ready");
    expect(rowOrder()).toEqual(["Conversation peer-top", "Conversation local-sibling"]);
  } finally {
    await act(async () => {
      for (const end of releases) end();
    });
  }
});
