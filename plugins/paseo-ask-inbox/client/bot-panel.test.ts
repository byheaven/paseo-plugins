import { expect, mock, test } from "bun:test";
import { DEFAULT_BOT_COLOR, DEFAULT_BOT_PORTRAIT } from "../shared/bots";

mock.module("react-native", () => ({ Platform: { OS: "web" }, View: "div", Text: "span", Pressable: "button" }));
mock.module("@getpaseo/plugin/client/ui", () => ({ useToast: () => null }));
mock.module("@getpaseo/plugin/client", () => ({ getPaseoClient: () => null, useHosts: () => [] }));

const { botRulePaths, topicTitle } = await import("./bot-control-popover");
const { draftErrors, findUnpersistedUpgradeFields, newBotDraft, pendingPatch } = await import("./bot-draft");
const { resolveBotStatus } = await import("./bot-portrait");
const { nextAgentConfig } = await import("./bot-settings-form");
const { balancedRows } = await import("./bot-sidebar-grid");

test("tiles fill rows of three without leaving one stretched alone", () => {
  const shape = (count: number) => balancedRows(Array.from({ length: count }, (_, i) => i)).map((row) => row.length);
  expect([0, 1, 2, 3, 4, 5, 7].map(shape)).toEqual([[], [1], [2], [3], [2, 2], [3, 2], [3, 2, 2]]);
  expect(balancedRows([1, 2, 3, 4, 5]).flat()).toEqual([1, 2, 3, 4, 5]);
});

test("portrait status highlights failures and unread replies without lighting up or masking during normal runs", () => {
  const failed = { agentId: "topic", failed: true, updatedAtMs: 1 };
  const unread = { agentId: "topic", failed: false, updatedAtMs: 1 };
  const bot = { mainAgentId: "main", sideTopicAgentIds: ["topic"], unreadByAgent: { topic: failed } };
  expect(resolveBotStatus("h", bot, new Set(["h:main"]))).toBe("error");
  // Retrying the failed session clears its error without lighting a false running/unread dot.
  expect(resolveBotStatus("h", bot, new Set(["h:topic"]))).toBe("idle");
  // A normal running turn on main or topic must never mask a genuine unread reply.
  expect(resolveBotStatus("h", { ...bot, unreadByAgent: { topic: unread } }, new Set(["h:main"]))).toBe("unread");
  expect(resolveBotStatus("h", { ...bot, unreadByAgent: { topic: unread } }, new Set(["h:topic"]))).toBe("unread");
  expect(resolveBotStatus("h", { ...bot, unreadByAgent: {} }, new Set(["h:main"]))).toBe("idle");
  expect(resolveBotStatus("h", { ...bot, unreadByAgent: {} }, new Set(["other:main"]))).toBe("idle");
});

test("AGENTS.md of the Bot's directory is offered once", () => {
  expect(botRulePaths(["~/x/RULES.md"], "/home/a/")).toEqual(["~/x/RULES.md", "/home/a/AGENTS.md"]);
  expect(botRulePaths(["/home/a/AGENTS.md"], "/home/a")).toEqual(["/home/a/AGENTS.md"]);
  expect(botRulePaths([], "")).toEqual([]);
});

test("a topic title does not repeat the Bot's name", () => {
  expect(topicTitle("MainBot · 旁路话题", "MainBot")).toBe("旁路话题");
  expect(topicTitle("周报", "MainBot")).toBe("周报");
  expect(topicTitle(null, "MainBot")).toBe("旁路话题");
});

test("changing the engine or model drops the choices that depended on it", () => {
  const config = { provider: "claude", model: "a", thinkingOptionId: "high", modeId: "plan" };
  expect(nextAgentConfig(config, "provider", "codex")).toEqual({ provider: "codex" });
  expect(nextAgentConfig(config, "model", "b")).toEqual({ provider: "claude", model: "b", modeId: "plan" });
  expect(nextAgentConfig(config, "model", "a")).toEqual(config);
  expect(nextAgentConfig(config, "provider", "")).toBeNull();
});

test("only valid changes that are not already being saved are sent", () => {
  const bot = { ...newBotDraft([]), name: "MainBot", workspaceDir: "~/mainbot" };
  expect(pendingPatch(bot, { name: " MainBot ", color: "#EC9BAD" }, {})).toEqual({});
  expect(pendingPatch(bot, { name: "  ", workspaceDir: "mainbot", instructions: "x " }, {})).toEqual({ instructions: "x" });
  expect(pendingPatch(bot, { injectRuleFiles: true, claudeAgent: " manager " }, {})).toEqual({
    injectRuleFiles: true,
    claudeAgent: "manager",
  });
  expect(draftErrors({ claudeAgent: "bad agent!" }).claudeAgent).toBeTruthy();
  expect(pendingPatch(bot, { name: "Neo" }, { name: "Neo" })).toEqual({});
  // Going back to the saved value must still undo an update that is on its way.
  expect(pendingPatch(bot, { name: "MainBot" }, { name: "Neo" })).toEqual({ name: "MainBot" });
});

test("a new Bot starts with a look no other Bot has", () => {
  const next = newBotDraft([{ portrait: DEFAULT_BOT_PORTRAIT, color: DEFAULT_BOT_COLOR }]);
  expect(next.portrait).not.toBe(DEFAULT_BOT_PORTRAIT);
  expect(next.color).not.toBe(DEFAULT_BOT_COLOR);
});

test("detects rolling-upgrade hosts that silently strip dynamic rule fields", () => {
  const baseBot = {
    id: "bot-1",
    ...newBotDraft([]),
    name: "MainBot",
    effectiveWorkspaceDir: "/tmp/bot",
    workspaceId: null,
    mainAgentId: null,
    sideTopicAgentIds: [],
    historyAgentIds: [],
    unreadByAgent: {},
    unreadCount: 0,
    archivedAtMs: null,
    createdAtMs: 1,
    updatedAtMs: 1,
  };
  // Older host strips injectRuleFiles / claudeAgent while still returning ok: true (fields omitted / default).
  expect(
    findUnpersistedUpgradeFields(
      { injectRuleFiles: true, claudeAgent: "manager" },
      { ...baseBot, injectRuleFiles: false, claudeAgent: null },
    ),
  ).toEqual(["injectRuleFiles", "claudeAgent"]);
  expect(
    findUnpersistedUpgradeFields({ injectRuleFiles: true, claudeAgent: "manager" }, {}),
  ).toEqual(["injectRuleFiles", "claudeAgent"]);
  // Default values (false / null) on an older host that omits the fields do not trigger false warnings.
  expect(
    findUnpersistedUpgradeFields({ injectRuleFiles: false, claudeAgent: null }, {}),
  ).toEqual([]);
  // Current host persists both cleanly.
  expect(
    findUnpersistedUpgradeFields(
      { injectRuleFiles: true, claudeAgent: "manager" },
      { ...baseBot, injectRuleFiles: true, claudeAgent: "manager" },
    ),
  ).toEqual([]);
  // Unchanged fields are ignored.
  expect(findUnpersistedUpgradeFields({ name: "Renamed" }, baseBot)).toEqual([]);
});
