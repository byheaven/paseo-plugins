import assert from "node:assert/strict";
import test from "node:test";
import {
  botDisplayName,
  botGroupKey,
  identifyBot,
  isHiddenHelperAgent,
  isLiveBotChat,
  isWorktreeWorkspace,
  pickPrimary,
  reportTargetChatId,
  residentBot,
  type BotSession,
} from "./bot-identity";

const pa = (key: string, value: unknown = "primary") => ({ metadata: { [`personal-assistants.${key}`]: value } });
const custom = (fields: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(fields).map(([key, value]) => [`bot-identity.${key}`, value]));
const oliexe = (...keys: string[]) => ({
  labels: Object.fromEntries(keys.map((key) => [`paseo-bots.${key}`, `${key}-1`])),
});
const role = (session: BotSession) => identifyBot(session)?.role ?? null;

test("each source identifies its own resident chats", () => {
  assert.deepEqual(identifyBot(pa("bot-id", " primary ")), {
    source: "personal-assistants", role: "resident", botId: "primary", isPrimary: true,
  });
  assert.equal(residentBot(pa("bot-id", "project"))?.isPrimary, false);
  assert.deepEqual(identifyBot(oliexe("bot")), {
    source: "paseo-bots", role: "resident", botId: "bot-1", isPrimary: false,
  });
  for (const session of [
    { metadata: custom({ id: "acme:42", primary: true }) },
    { labels: custom({ id: "acme:42", role: "resident", primary: "true" }) },
  ]) {
    assert.deepEqual(identifyBot(session), {
      source: "custom", role: "resident", botId: "acme:42", isPrimary: true,
    });
  }
});

test("each source's helpers, routines and delegated work are not residents", () => {
  const cases: Array<[string, BotSession]> = [
    ["helper", pa("memory-extractor")],
    ["routine", pa("event-run", "run")],
    ["delegated", pa("delegated-bot-id")],
    ["delegated", pa("delegation-task-id", "task")],
    ["helper", oliexe("helper")],
    ["routine", oliexe("bot", "routine")],
    ["delegated", oliexe("bot", "asked-by", "asked-in")],
    ...["helper", "routine", "delegated"].map((name): [string, BotSession] =>
      [name, { metadata: custom({ id: "acme:42", role: name, primary: true }) }]),
  ];
  for (const [expected, session] of cases) {
    assert.equal(role(session), expected);
    assert.equal(residentBot(session), null);
    assert.equal(identifyBot(session)?.isPrimary, false);
  }
  assert.equal(identifyBot({
    metadata: { "personal-assistants.bot-id": "primary", "personal-assistants.unverified-hub-launch": true },
  }), null);
});

test("a task that shares a bot's folder, or is its child, is never the bot", () => {
  const cwd = "/plugin-data/personal-assistants/bots/primary/workspace";
  assert.equal(identifyBot({ cwd, metadata: {}, labels: {} } as BotSession), null);
  for (const bot of [pa("bot-id"), oliexe("bot"), { metadata: custom({ id: "acme:42" }) }] as BotSession[]) {
    assert.equal(residentBot({ ...bot, parentAgentId: "parent" }), null);
    assert.equal(residentBot({ ...bot, labels: { ...bot.labels, "paseo.parent-agent-id": "parent" } }), null);
    assert.equal(residentBot({ ...bot, labels: { ...bot.labels, '"paseo.parent-agent-id"': '"parent"' } }), null);
  }
  assert.equal(role({ labels: { "paseo-bots.bot": "bot-1", '"paseo-bots.routine"': '"daily"' } }), "routine");
  assert.equal(residentBot({ labels: { "paseo-bots.bot": "bot-1", '"paseo-bots.routine"': '"daily"' } }), null);
  assert.equal(role({ labels: { "paseo-bots.bot": "bot-1", '"paseo-bots.helper"': '"helper-1"' } }), "helper");
  assert.equal(role({ labels: { "paseo-bots.bot": "bot-1", '"paseo-bots.asked-by"': '"other"' } }), "delegated");
});

test("malformed markers grant nothing", () => {
  for (const value of [" ", "", 1, null, {}]) {
    assert.equal(identifyBot(pa("bot-id", value)), null);
    assert.equal(identifyBot({ metadata: custom({ id: value }) }), null);
    assert.equal(identifyBot({ labels: { "paseo-bots.bot": value } }), null);
  }
  assert.equal(identifyBot({ metadata: custom({ primary: true }) }), null);
  for (const unknown of ["owner", "", true, null, 1]) {
    assert.equal(identifyBot({ metadata: custom({ id: "acme:42", role: unknown }) }), null);
    assert.equal(identifyBot({ metadata: custom({ id: "acme:42", role: unknown, primary: true }) }), null);
  }
  assert.equal(identifyBot({ metadata: custom({ id: "acme:42", primary: "yes" }) })?.isPrimary, false);
});

test("abnormal personal-assistants working markers still exclude resident identity", () => {
  for (const value of [1, {}, "   ", true]) {
    const extractor = { metadata: { "personal-assistants.memory-extractor": value, "personal-assistants.bot-id": "primary" } };
    assert.equal(identifyBot(extractor)?.role, "helper");
    assert.equal(residentBot(extractor), null);
    assert.equal(isHiddenHelperAgent(extractor), true);

    const eventRun = { metadata: { "personal-assistants.event-run": value, "personal-assistants.bot-id": "primary" } };
    assert.equal(identifyBot(eventRun)?.role, "routine");
    assert.equal(residentBot(eventRun), null);

    const delegated = { metadata: { "personal-assistants.delegation-task-id": value, "personal-assistants.bot-id": "primary" } };
    assert.equal(identifyBot(delegated)?.role, "delegated");
    assert.equal(residentBot(delegated), null);
  }
});

test("custom metadata replaces custom labels as a whole", () => {
  const labels = custom({ id: "acme:old", primary: "true" });
  assert.deepEqual(identifyBot({ metadata: custom({ id: "acme:new" }), labels }), {
    source: "custom", role: "resident", botId: "acme:new", isPrimary: false,
  });
  assert.equal(identifyBot({ metadata: custom({ role: "helper" }), labels }), null);
  assert.equal(identifyBot({ metadata: { unrelated: true }, labels })?.botId, "acme:old");
});

test("sources coexist: working roles win, native sources keep their display and grouping when nominated primary", () => {
  const all = { ...pa("bot-id"), labels: { ...oliexe("bot").labels, ...custom({ id: "acme:42" }) } };
  assert.equal(identifyBot(all)?.source, "personal-assistants");
  assert.equal(identifyBot({ ...all, metadata: {} })?.source, "paseo-bots");
  assert.equal(role({ ...pa("bot-id"), ...oliexe("helper") }), "helper");
  assert.equal(role({ ...pa("memory-extractor"), labels: custom({ id: "acme:42" }) }), "helper");

  const titles = { agentTitle: "Topic", workspaceTitle: "Researcher" };
  const baseBot = residentBot(oliexe("bot"))!;
  for (const nomination of [
    custom({ id: "acme:42", primary: true }),
    custom({ primary: true }),
    custom({ id: "acme:42", role: "resident", primary: "true" }),
  ]) {
    const nominated = residentBot({ ...oliexe("bot"), metadata: nomination })!;
    assert.equal(nominated.source, "paseo-bots");
    assert.equal(nominated.botId, baseBot.botId);
    assert.equal(nominated.isPrimary, true);
    assert.equal(botDisplayName(nominated, titles), "Researcher");
    assert.equal(botGroupKey(nominated), botGroupKey(baseBot));
  }
  assert.equal(
    residentBot({ ...oliexe("bot"), metadata: custom({ id: "acme:42", role: null, primary: true }) })?.isPrimary,
    false,
  );
  assert.equal(
    residentBot({ ...oliexe("bot"), metadata: custom({ id: " ", primary: true }) })?.isPrimary,
    false,
  );
});

test("background work is hidden unless it is a resident bot", () => {
  assert.equal(isHiddenHelperAgent({}), false);
  assert.equal(isHiddenHelperAgent({ background: true }), true);
  for (const bot of [pa("bot-id"), oliexe("bot"), { metadata: custom({ id: "acme:42" }) }] as BotSession[]) {
    assert.equal(isHiddenHelperAgent({ ...bot, background: true }), false);
    assert.equal(isHiddenHelperAgent({ ...bot, background: true, internal: true }), true);
  }
  for (const helper of [pa("memory-extractor"), oliexe("helper"), { metadata: custom({ id: "acme:42", role: "helper" }) }]) {
    assert.equal(isHiddenHelperAgent(helper), true);
  }
  for (const routine of [pa("event-run", "run"), oliexe("bot", "routine")]) {
    assert.equal(isHiddenHelperAgent(routine), false);
    assert.equal(isHiddenHelperAgent({ ...routine, background: true }), true);
  }
});

test("group keys keep existing history, never collide across sources, and stay under 64 chars", () => {
  const keys = [pa("bot-id", "x"), { labels: { "paseo-bots.bot": "x" } }, { metadata: custom({ id: "x" }) }]
    .map((session) => botGroupKey(residentBot(session)!));
  assert.deepEqual(keys, ["bot:x", "bot/paseo-bots:x", "bot/custom:x"]);

  const paCustomLike = botGroupKey(residentBot(pa("bot-id", "custom:lead"))!);
  const customLead = botGroupKey(residentBot({ metadata: custom({ id: "lead" }) })!);
  assert.notEqual(paCustomLike, customLead);

  const prefix = "a".repeat(70);
  const longA = botGroupKey(residentBot({ metadata: custom({ id: `${prefix}-1` }) })!);
  const longB = botGroupKey(residentBot({ metadata: custom({ id: `${prefix}-2` }) })!);
  assert.ok(longA.length <= 64 && longB.length <= 64);
  assert.notEqual(longA, longB);
});

test("closed sessions stay live only when they carry a resumable persistence handle", () => {
  assert.equal(isLiveBotChat({ status: "idle" }), true);
  assert.equal(isLiveBotChat({ status: "closed", persistence: { sessionId: "sess-1" } }), true);
  assert.equal(isLiveBotChat({ status: "closed", persistence: null }), false);
  assert.equal(isLiveBotChat({ status: "closed", persistence: {} }), false);
  assert.equal(isLiveBotChat({ status: "closed" }), false);
  assert.equal(isLiveBotChat({ status: "idle", archivedAt: "2026-01-01T00:00:00.000Z" }), false);
});

test("display names use the workspace only where it carries the bot's name", () => {
  const titles = { agentTitle: "Fix login", workspaceTitle: "Researcher" };
  assert.equal(botDisplayName(residentBot(oliexe("bot"))!, titles), "Researcher");
  assert.equal(botDisplayName(residentBot(pa("bot-id"))!, titles), "Fix login");
  assert.equal(botDisplayName(residentBot(pa("bot-id"))!, {}), "Primary Bot");
  assert.equal(botDisplayName(residentBot(oliexe("bot"))!, {}), "Bot");
});

test("the primary is the existing one, else a single unambiguous declaration", () => {
  const entry = (id: string, session: BotSession) => ({ id, bot: residentBot(session)! });
  const a = entry("a", { metadata: custom({ id: "acme:1", primary: true }) });
  const b = entry("b", { metadata: custom({ id: "acme:2", primary: true }) });
  const plain = entry("plain", oliexe("bot"));
  const existing = entry("pa", pa("bot-id"));
  assert.equal(pickPrimary([plain, a, existing, b])?.id, "pa");
  assert.equal(pickPrimary([plain, a])?.id, "a");
  assert.equal(pickPrimary([a, b]), null);
  assert.equal(pickPrimary([plain]), null);
});

test("a report target requires strict ISO datetime, honours worktree fallback, and respects opt-out", () => {
  const markedAt = "2026-01-01T00:00:00.000Z";
  const session = (value: unknown, labels = {}) => ({ id: "task", metadata: { "paseo-bots.report-to": value }, labels });
  assert.equal(reportTargetChatId(session({ chatId: "chat", markedAt })), "chat");
  for (const value of [
    "chat", null, {}, { chatId: "chat" }, { chatId: " ", markedAt },
    { chatId: "chat", markedAt: "soon" },
    { chatId: "chat", markedAt: "2026-12-14" },
    { chatId: "chat", markedAt: "2026-02-30T00:00:00.000Z" },
    { chatId: "task", markedAt },
  ]) {
    assert.equal(reportTargetChatId(session(value)), null);
  }
  assert.equal(reportTargetChatId(session({ chatId: "chat", markedAt }, { "paseo-bots.report-on-finish": "false" })), null);

  assert.equal(reportTargetChatId(session({ chatId: "chat", markedAt }, {
    "paseo-bots.report-on-finish": "true", '"paseo-bots.report-on-finish"': '"false"',
  })), null);

  const worktree = {
    projectRootPath: "/repo",
    workspaceDirectory: "/repo-wt-1",
    metadata: { "paseo-bots.report-to": { chatId: "chat", markedAt } },
  };
  const mainCheckout = { ...worktree, workspaceDirectory: "/repo" };
  assert.equal(isWorktreeWorkspace(worktree), true);
  assert.equal(isWorktreeWorkspace(mainCheckout), false);
  assert.equal(
    reportTargetChatId({ id: "follow", createdAt: "2026-01-01T00:00:01.000Z", metadata: {}, labels: {} }, worktree),
    "chat",
  );
  assert.equal(
    reportTargetChatId({ id: "earlier", createdAt: "2025-12-31T23:59:59.000Z", metadata: {}, labels: {} }, worktree),
    null,
  );
  assert.equal(
    reportTargetChatId({ id: "main-agent", createdAt: "2026-01-01T00:00:01.000Z", metadata: {}, labels: {} }, mainCheckout),
    null,
  );
  assert.equal(
    reportTargetChatId(
      { id: "opt-out", createdAt: "2026-01-01T00:00:01.000Z", metadata: {}, labels: { "paseo-bots.report-on-finish": "false" } },
      worktree,
    ),
    null,
  );
});
