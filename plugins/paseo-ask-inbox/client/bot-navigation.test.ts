import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import type { ResolvedCrossHostBot } from "../shared/bot-ownership";
import { summarizeBotRecord, botRecordSchema } from "../shared/bots";
import {
  autoFollowBotKey,
  beginBotNavigation,
  getSelectedBotKey,
  receiveHostBotsSnapshot,
  recordLastActiveAgentForBot,
  registerBotHost,
  resetBotStoreForTests,
} from "./bot-store";

const ensureMain = mock(async (_serverId: string, _botId: string): Promise<unknown> => ({}));
const createTopic = mock(async (): Promise<unknown> => ({}));
const focusAgent = mock(async () => false);
const markViewed = mock(async (_serverId: string, _botId: string, _agentId?: string) => ({ ok: true }));
mock.module("react-native", () => ({ Platform: { OS: "web" } }));
mock.module("@getpaseo/plugin/client", () => ({
  getPaseoClient: () => null, useHosts: () => [], useRpc: () => null,
}));
const rpcBridge = { ...(await import("./rpc-bridge")) };
mock.module("./rpc-bridge", () => ({
  ...rpcBridge,
  ensureBotMainOnHost: ensureMain,
  createBotTopicOnHost: createTopic,
  focusAgentOnHost: focusAgent,
  markBotViewedOnHost: markViewed,
}));
const { activateBot, createAndOpenBotTopic, cycleNextBot, openBotAgent, selectBotSlot } =
  await import("./bot-navigation");

function bot(id: string, order: number, fields: Record<string, unknown> = {}) {
  const record = botRecordSchema.parse({
    id, name: id, order, primary: order === 0, mainAgentId: `${id}-main`,
    createdAtMs: 1, updatedAtMs: 1, ...fields,
  });
  return summarizeBotRecord(record, `/home/${id}`);
}

function entry(id: string, fields: Partial<ResolvedCrossHostBot> = {}): ResolvedCrossHostBot {
  return { key: `h:${id}`, serverId: "h", hostLabel: "Host", bot: bot(id, 0), online: true, canMutate: true, ...fields };
}

function surface(live: string[] = []) {
  const opened: string[] = [];
  const screens: unknown[] = [];
  const messages: string[] = [];
  return {
    opened, screens, messages,
    isAgentLive: (_serverId: string, agentId: string) => live.includes(agentId),
    openAgent: (_serverId: string, agentId: string) => { opened.push(agentId); return true; },
    openScreen: (input: unknown) => { screens.push(input); },
    notify: (message: string) => { messages.push(message); },
  };
}

// Module mocks outlive this file when every test shares one process.
afterAll(() => { mock.module("./rpc-bridge", () => rpcBridge); });

beforeEach(() => {
  resetBotStoreForTests();
  for (const fn of [ensureMain, createTopic, focusAgent, markViewed]) fn.mockClear();
  ensureMain.mockImplementation(async (_serverId, id) => ({ ok: true, agentId: `${id}-main`, created: false }));
  focusAgent.mockImplementation(async () => false);
});

test("a slow Bot switch cannot take the view back from a later one", async () => {
  let finishFirst = (_value: unknown) => {};
  ensureMain.mockImplementationOnce(() => new Promise((resolve) => { finishFirst = resolve; }));
  const ui = surface();
  const first = activateBot(entry("a"), ui);
  expect(getSelectedBotKey()).toBe("h:a");
  expect(await activateBot(entry("b"), ui)).toBe("opened");
  finishFirst({ ok: true, agentId: "a-main" });
  expect(await first).toBe("superseded");
  expect(ui.opened).toEqual(["b-main"]);
  expect(getSelectedBotKey()).toBe("h:b");
});

test("a Bot reopens the live topic last used with it, and never an archived one", async () => {
  const a = entry("a", { bot: bot("a", 0, { sideTopicAgentIds: ["a-topic"] }) });
  const live = surface(["a-main", "a-topic"]);
  recordLastActiveAgentForBot("h:a", "h:a-topic");
  await activateBot(a, live);
  expect(live.opened).toEqual(["a-topic"]);
  expect(ensureMain).not.toHaveBeenCalled();

  recordLastActiveAgentForBot("h:a", "h:a-topic");
  const archived = surface(["a-main"]);
  await activateBot(a, archived);
  expect(archived.opened).toEqual(["a-main"]);
});

test("only the opened session is marked as read", async () => {
  await openBotAgent(entry("a"), "a-topic", surface());
  expect(markViewed.mock.calls).toEqual([["h", "a", "a-topic"]]);
});

test("without tab navigation it focuses an open composer, then falls back to the inbox jump", async () => {
  const screens: unknown[] = [];
  const shortcut = { openScreen: (input: unknown) => { screens.push(input); } };
  focusAgent.mockImplementationOnce(async () => true);
  await activateBot(entry("a"), shortcut);
  expect(screens).toEqual([]);
  await activateBot(entry("a"), shortcut);
  expect(screens).toMatchObject([
    { screenId: "ask-inbox", params: { jumpAgentId: "a-main", jumpServerId: "h" } },
  ]);
});

test("a refused or offline request selects the Bot, opens nothing and says why", async () => {
  createTopic.mockImplementationOnce(async () => ({ ok: false, error: "额度不足" }));
  const ui = surface();
  expect(await createAndOpenBotTopic(entry("a"), ui)).toBe("failed");
  expect(ui.messages).toEqual(["额度不足"]);
  expect(await activateBot(entry("b", { online: false, canMutate: false }), ui)).toBe("selected");
  expect(ui.messages[1]).toContain("Host 未连接");
  expect(getSelectedBotKey()).toBe("h:b");
  expect(ui.opened).toEqual([]);
  expect(ensureMain).not.toHaveBeenCalled();
});

test("a new topic opens a blank draft, and asks the host only when the app cannot open one", async () => {
  const drafts: string[] = [];
  const withDraft = (opens: boolean) => ({
    ...surface(),
    openDraft: async (serverId: string, workspaceId: string) => {
      drafts.push(`${serverId}:${workspaceId}`);
      return opens;
    },
  });
  const ready = entry("a", { bot: bot("a", 0, { workspaceId: "wks" }) });

  const instant = withDraft(true);
  expect(await createAndOpenBotTopic(ready, instant)).toBe("opened");
  expect(drafts).toEqual(["h:wks"]);
  expect(getSelectedBotKey()).toBe("h:a");
  expect(createTopic).not.toHaveBeenCalled();
  expect(instant.opened).toEqual([]);

  createTopic.mockImplementation(async () => ({ ok: true, agentId: "topic", created: true }));
  for (const [target, ui] of [
    [ready, withDraft(false)],
    [entry("a"), withDraft(true)],
    [ready, surface()],
  ] as const) {
    expect(await createAndOpenBotTopic(target, ui)).toBe("opened");
    expect(ui.opened).toEqual(["topic"]);
  }
  expect(createTopic).toHaveBeenCalledTimes(3);

  const offline = withDraft(true);
  expect(await createAndOpenBotTopic({ ...ready, canMutate: false }, offline)).toBe("selected");
  expect(drafts).toHaveLength(2);
});

test("shortcuts follow tile order and wrap around", async () => {
  registerBotHost("h", 1);
  receiveHostBotsSnapshot({
    serverId: "h", hostLabel: "Host", revision: 1, generatedAtMs: 1,
    bots: [bot("b", 1), bot("a", 0)], archivedBots: [], projectRules: [],
    legacyImport: { available: false, totalCount: 0, pendingCount: 0, importedCount: 0 },
  }, 1);
  const ui = surface();
  await cycleNextBot(ui);
  await cycleNextBot(ui);
  await selectBotSlot(2, ui);
  expect(ui.opened).toEqual(["b-main", "a-main", "b-main"]);
  expect(await selectBotSlot(5, ui)).toBeNull();
});

test("a tab that lands late does not undo a manual switch", () => {
  beginBotNavigation("h:b", "h:b-main");
  expect(autoFollowBotKey("h:a", "h:a-main")).toBe(false);
  expect(getSelectedBotKey()).toBe("h:b");
});
