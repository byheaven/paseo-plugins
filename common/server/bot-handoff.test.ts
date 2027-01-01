import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  BotHandoffPreSendError,
  deliverPromptToOwningBot,
  findBotOnApi,
  isBotHandoffPreSendError,
  readActivePaseoBotIds,
  resolveReportToChatId,
} from "./bot-handoff";

const cwd = "/plugin-data/personal-assistants/bots/primary/workspace";
const task = { id: "task", title: "Task", cwd, metadata: {}, labels: {} };
const child = { ...task, id: "child", labels: { "paseo.parent-agent-id": task.id } };
const delegated = { ...task, id: "delegated", metadata: { "personal-assistants.delegated-bot-id": "primary" } };
const primary = { ...task, id: "resident", title: "Assistant", metadata: { "personal-assistants.bot-id": "primary" } };
const secondary = { ...task, id: "other", title: "Project", metadata: { "personal-assistants.bot-id": "project" } };

function directory(...pages: Array<(typeof task & { archivedAt?: string })[] | null>) {
  const agents = {
    ref: (id: string) => ({
      refresh: async () => ({ agent: pages.flat().find((agent) => agent?.id === id) }),
    }),
    async list({ page }: { page: { cursor?: string } }) {
      const index = Number(page.cursor ?? 0);
      const rows = pages[index];
      if (!rows) throw new Error("Directory page unavailable");
      const hasMore = index + 1 < pages.length;
      return {
        entries: rows.map((agent) => ({ agent })),
        pageInfo: { hasMore, nextCursor: hasMore ? String(index + 1) : null },
      };
    },
  };
  return { agents } as Parameters<typeof findBotOnApi>[0];
}

test("handoff never targets a shared-directory task, including a preferred parent", async () => {
  for (const rows of [[child, primary, delegated, task], [task, delegated, primary, child]]) {
    for (const preferredAgentId of [null, task.id, child.id, delegated.id]) {
      const target = await findBotOnApi(directory(rows), { preferredAgentId });
      assert.deepEqual(target, { agentId: primary.id, botName: primary.title });
    }
  }
  const none = directory([child, task, delegated, { ...primary, archivedAt: "2026-01-01" }]);
  assert.equal(await findBotOnApi(none, { preferredAgentId: primary.id }), null);
});

test("handoff considers later pages before falling back and preserves real owner priority", async () => {
  const api = directory([secondary, child], [primary]);
  assert.equal((await findBotOnApi(api, { preferredAgentId: null }))?.agentId, primary.id);
  assert.equal((await findBotOnApi(api, { preferredAgentId: secondary.id }))?.agentId, secondary.id);
  const byProject = await findBotOnApi(directory([primary], [secondary]), {
    preferredAgentId: child.id, preferredBotMatch: "Project",
  });
  assert.equal(byProject?.agentId, secondary.id);
  const byRepo = await findBotOnApi(directory([primary, secondary]), {
    preferredAgentId: null, repoToken: "project",
  });
  assert.equal(byRepo?.agentId, secondary.id);
});

test("handoff retains a verified local bot when a later directory page fails", async () => {
  const options = { preferredAgentId: null, repoToken: "unmatched" };
  for (const bot of [primary, secondary]) {
    const target = await findBotOnApi(directory([child, bot], null), options);
    assert.equal(target?.agentId, bot.id);
  }
  assert.equal(await findBotOnApi(directory([task, delegated], null), options), null);
  assert.equal(await findBotOnApi(directory(null), options), null);
});

const labelled = (id: string, botId: string, title = id) =>
  ({ ...task, id, title, labels: { "paseo-bots.bot": botId } }) as unknown as typeof task;
const declared = (id: string, primary = false, title = id) =>
  ({ ...task, id, title, metadata: { "bot-identity.id": id, "bot-identity.primary": primary } }) as unknown as typeof task;

function named(rows: Array<[typeof task, string]>, hasMore = false) {
  const entries = rows.map(([agent, workspaceName]) => ({ agent, project: { workspaceName } }));
  return {
    agents: {
      ref: (id: string) => ({ refresh: async () => entries.find(({ agent }) => agent.id === id) ?? null }),
      list: async () => ({ entries, pageInfo: { hasMore, nextCursor: null } }),
    },
  } as unknown as Parameters<typeof findBotOnApi>[0];
}

test("a child of any resident bot goes back to that bot", async () => {
  const rows: Array<[typeof task, string]> = [[labelled("chat", "bot", "Fix login"), "Researcher"], [declared("acme"), "repo"], [primary, ""]];
  assert.deepEqual(await findBotOnApi(named(rows), { preferredAgentId: "chat" }), { agentId: "chat", botName: "Researcher" });
  assert.deepEqual(await findBotOnApi(named(rows), { preferredAgentId: "acme" }), { agentId: "acme", botName: "acme" });
});

test("a report target receives work only while it is an active paseo-bots resident bot", async () => {
  const chat = labelled("chat", "bot");
  const customChat = declared("chat", false, "Custom");
  const find = (agent: typeof task, active = new Set(["bot"])) => findBotOnApi(
    named([[agent, "Researcher"], [primary, ""]]),
    { preferredAgentId: null, reportToChatId: "chat", repoToken: "other", isActivePaseoBot: (id) => active.has(id) },
  );
  assert.equal((await find(chat))?.agentId, "chat");
  assert.equal((await find(chat, new Set()))?.agentId, primary.id);
  assert.equal((await find(customChat))?.agentId, primary.id);
  for (const invalid of [
    { ...chat, archivedAt: "2026-01-01" },
    { ...chat, status: "closed", persistence: null },
    { ...chat, labels: { ...chat.labels, "paseo-bots.asked-by": "other" } },
    { ...task, id: "chat" },
  ]) {
    assert.equal((await find(invalid as typeof task))?.agentId, primary.id);
  }
  const resumableClosed = { ...chat, status: "closed", persistence: { sessionId: "sess-1" } };
  assert.equal((await find(resumableClosed as typeof task))?.agentId, "chat");
});

test("readActivePaseoBotIds excludes archived, deleted, and missing settings bots", async () => {
  const home = await mkdtemp(join(tmpdir(), "ubi-bots-settings-"));
  try {
    assert.deepEqual([...(await readActivePaseoBotIds(home))], []);
    const dir = join(home, "plugin-settings", "paseo-bots");
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, "bots.json"),
      JSON.stringify({
        version: 3,
        values: {
          bots: [
            { id: "active-bot", archived: false },
            { id: "implicit-active" },
            { id: "archived-bot", archived: true },
          ],
        },
      }),
    );
    const active = await readActivePaseoBotIds(home);
    assert.equal(active.has("active-bot"), true);
    assert.equal(active.has("implicit-active"), true);
    assert.equal(active.has("archived-bot"), false);
    assert.equal(active.has("deleted-bot"), false);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("resolveReportToChatId reads worktree workspace markers only for later sessions in real worktrees", async () => {
  const markedAt = "2026-12-14T11:00:00.000Z";
  const workspaces: Record<string, Record<string, unknown>> = {
    wt: {
      id: "wt",
      projectRootPath: "/repo",
      workspaceDirectory: "/repo-wt",
      metadata: { "paseo-bots.report-to": { chatId: "bot-chat", markedAt } },
    },
    main: {
      id: "main",
      projectRootPath: "/repo",
      workspaceDirectory: "/repo",
      metadata: { "paseo-bots.report-to": { chatId: "bot-chat", markedAt } },
    },
  };
  const paseo = {
    workspaces: { ref: (id: string) => ({ refresh: async () => workspaces[id] ?? null }) },
  } as unknown as Parameters<typeof resolveReportToChatId>[0];

  assert.equal(
    await resolveReportToChatId(paseo, { id: "a1", workspaceId: "wt", createdAt: "2026-12-14T11:05:00.000Z", metadata: {}, labels: {} }),
    "bot-chat",
  );
  assert.equal(
    await resolveReportToChatId(paseo, { id: "a2", workspaceId: "wt", createdAt: "2026-12-14T10:55:00.000Z", metadata: {}, labels: {} }),
    null,
  );
  assert.equal(
    await resolveReportToChatId(paseo, { id: "a3", workspaceId: "main", createdAt: "2026-12-14T11:05:00.000Z", metadata: {}, labels: {} }),
    null,
  );
});

test("other bots receive work by configured name only when one bot matches", async () => {
  const researcher: [typeof task, string] = [labelled("new", "r"), "Researcher"];
  const older: [typeof task, string] = [labelled("old", "r"), "Researcher"];
  const impostor: [typeof task, string] = [labelled("twin", "x"), "Researcher 2"];
  const options = {
    preferredAgentId: null,
    preferredBotMatch: "researcher",
    isActivePaseoBot: (id: string) => id === "r" || id === "x",
  };
  assert.equal((await findBotOnApi(named([researcher, older, [primary, ""]]), options))?.agentId, "new");
  assert.equal((await findBotOnApi(named([researcher, impostor, [primary, ""]]), options))?.agentId, primary.id);
  assert.equal(await findBotOnApi(named([researcher, impostor]), options), null);
  assert.equal(await findBotOnApi(named([researcher], true), options), null);
  const owned = { ...secondary, title: "Researcher" };
  assert.equal((await findBotOnApi(named([researcher, [owned, ""]]), options))?.agentId, owned.id);
});

test("other bots are never guessed from a repository name or recency", async () => {
  const options = { preferredAgentId: null, repoToken: "project" };
  assert.equal(await findBotOnApi(named([[labelled("project", "b"), "project"], [declared("acme", false, "project"), ""]]), options), null);
});

test("a declared primary is the default only when it is unambiguous", async () => {
  const options = { preferredAgentId: null, repoToken: "other" };
  const one: [typeof task, string] = [declared("one", true), ""];
  const two: [typeof task, string] = [declared("two", true), ""];
  assert.equal((await findBotOnApi(named([one, [secondary, ""]]), options))?.agentId, "one");
  assert.equal((await findBotOnApi(named([one, [primary, ""]]), options))?.agentId, primary.id);
  assert.equal((await findBotOnApi(named([one, two, [secondary, ""]]), options))?.agentId, secondary.id);
  assert.equal(await findBotOnApi(named([one], true), options), null);
});

test("nominating a paseo-bots chat as primary keeps its workspace name routing", async () => {
  const nominated = {
    ...labelled("chat", "r", "Topic"),
    metadata: { "bot-identity.id": "r", "bot-identity.primary": true },
  } as unknown as typeof task;
  const target = await findBotOnApi(named([[nominated, "Researcher"], [primary, ""]]), {
    preferredAgentId: null,
    preferredBotMatch: "Researcher",
    isActivePaseoBot: (id) => id === "r",
  });
  assert.deepEqual(target, { agentId: "chat", botName: "Researcher" });
});

test("cross-host handoff scopes parent by (serverId, agentId), excludes self, and enforces cross-host primary rules", async () => {
  function hostApi(rows: Array<[Record<string, unknown>, string]>, sent: Array<{ host: string; agentId: string }>, hostId: string) {
    const entries = rows.map(([agent, workspaceName]) => ({ agent, project: { workspaceName } }));
    return {
      agents: {
        ref: (id: string) => ({
          refresh: async () => entries.find(({ agent }) => agent.id === id) ?? null,
          send: async () => { sent.push({ host: hostId, agentId: id }); },
        }),
        list: async () => ({ entries, pageInfo: { hasMore: false, nextCursor: null } }),
      },
      dispose: async () => {},
    };
  }

  // Case 1: parent on B is archived; B has custom primary; C has unrelated custom bot with same ID + PA primary -> must route to C's PA primary.
  const sent1: Array<{ host: string; agentId: string }> = [];
  const remoteB = hostApi(
    [
      [{ ...primary, id: "parent-id", archivedAt: "2026-01-01" }, ""],
      [declared("custom-b", true, "Custom B"), ""],
    ],
    sent1,
    "host-b",
  );
  const remoteC = hostApi(
    [
      [declared("parent-id", false, "Unrelated C"), ""],
      [primary, ""],
    ],
    sent1,
    "host-c",
  );
  const local1 = {
    ...hostApi([], sent1, "host-a"),
    hosts: {
      list: async () => ({
        self: { serverId: "host-a" },
        hosts: [
          { serverId: "host-b", enabled: true, status: "online" },
          { serverId: "host-c", enabled: true, status: "online" },
        ],
      }),
      client: async (serverId: string) => (serverId === "host-b" ? remoteB : remoteC),
    },
  };
  const res1 = await deliverPromptToOwningBot({
    paseo: local1 as never,
    sourceAgentId: "task-1",
    cwd: "/repo/app",
    parentAgentId: "parent-id",
    parentServerId: "host-b",
    reportToChatId: null,
    preferredBotMatch: null,
    prompt: "handoff",
    messageId: "m1",
  });
  assert.equal(res1.botAgentId, primary.id);
  assert.deepEqual(sent1, [{ host: "host-c", agentId: primary.id }]);

  // Case 2: parent on B is archived; B has custom primary; local has valid report-to -> must pick local report-to over B's custom primary.
  const sent2: Array<{ host: string; agentId: string }> = [];
  const local2 = {
    ...hostApi([[labelled("local-pb", "r", "Topic"), "Researcher"]], sent2, "host-a"),
    hosts: {
      list: async () => ({
        self: { serverId: "host-a" },
        hosts: [{ serverId: "host-b", enabled: true, status: "online" }],
      }),
      client: async () => hostApi(
        [
          [{ ...primary, id: "parent-id", archivedAt: "2026-01-01" }, ""],
          [declared("custom-b", true, "Custom B"), ""],
        ],
        sent2,
        "host-b",
      ),
    },
  };
  const res2 = await deliverPromptToOwningBot({
    paseo: local2 as never,
    sourceAgentId: "task-2",
    cwd: "/repo/app",
    parentAgentId: "parent-id",
    parentServerId: "host-b",
    reportToChatId: "local-pb",
    preferredBotMatch: null,
    prompt: "handoff",
    messageId: "m2",
    isActivePaseoBot: (id) => id === "r",
  });
  assert.equal(res2.botAgentId, "local-pb");
  assert.deepEqual(sent2, [{ host: "host-a", agentId: "local-pb" }]);

  // Case 3: two remote hosts each have a custom primary -> ambiguous, must fail instead of picking first host.
  const sent3: Array<{ host: string; agentId: string }> = [];
  const local3 = {
    ...hostApi([], sent3, "host-a"),
    hosts: {
      list: async () => ({
        self: { serverId: "host-a" },
        hosts: [
          { serverId: "host-b", enabled: true, status: "online" },
          { serverId: "host-c", enabled: true, status: "online" },
        ],
      }),
      client: async (serverId: string) =>
        hostApi([[declared(`custom-${serverId}`, true, `Custom ${serverId}`), ""]], sent3, serverId),
    },
  };
  await assert.rejects(
    deliverPromptToOwningBot({
      paseo: local3 as never,
      sourceAgentId: "task-3",
      cwd: "/repo/app",
      parentAgentId: null,
      parentServerId: null,
      reportToChatId: null,
      preferredBotMatch: null,
      prompt: "handoff",
      messageId: "m3",
    }),
    /未找到归属 Bot/,
  );
  assert.deepEqual(sent3, []);

  // Case 4: source task acquired custom primary markers mid-flight -> must never send to itself.
  const sent4: Array<{ host: string; agentId: string }> = [];
  const selfMutated = declared("task-4", true, "Mutated Task");
  const local4 = {
    ...hostApi([[selfMutated, ""]], sent4, "host-a"),
    hosts: { list: async () => ({ self: { serverId: "host-a" }, hosts: [] }), client: async () => null },
  };
  await assert.rejects(
    deliverPromptToOwningBot({
      paseo: local4 as never,
      sourceAgentId: "task-4",
      cwd: "/repo/app",
      parentAgentId: null,
      parentServerId: null,
      reportToChatId: null,
      preferredBotMatch: null,
      prompt: "handoff",
      messageId: "m4",
    }),
    /未找到归属 Bot/,
  );
  assert.deepEqual(sent4, []);
});

test("strictOwner mode returns botServerId and fails closed on miss, ambiguity, offline host, or incomplete scan", async () => {
  function hostApi(
    rows: Array<[Record<string, unknown>, string]>,
    sent: Array<{ host: string; agentId: string; messageId?: string }>,
    hostId: string,
    hasMore = false,
  ) {
    const entries = rows.map(([agent, workspaceName]) => ({ agent, project: { workspaceName } }));
    return {
      agents: {
        ref: (id: string) => ({
          refresh: async () => entries.find(({ agent }) => agent.id === id) ?? null,
          send: async (_prompt: string, opts?: { messageId?: string }) => {
            sent.push({ host: hostId, agentId: id, messageId: opts?.messageId });
          },
        }),
        list: async () => ({ entries, pageInfo: { hasMore, nextCursor: null } }),
      },
      dispose: async () => {},
    };
  }

  const alphaBot = { ...secondary, id: "bot-alpha", title: "Alpha" };
  const alphaClone = { ...secondary, id: "bot-alpha-2", title: "Alpha Team" };
  const betaBot = { ...secondary, id: "bot-beta", title: "Beta" };

  // 1. Returns resolved remote botServerId on strict exact match
  const sentOk: Array<{ host: string; agentId: string; messageId?: string }> = [];
  const remotePrimary = hostApi([[primary, ""], [alphaBot, ""]], sentOk, "srv-primary");
  const localOk = {
    ...hostApi([], sentOk, "srv-local"),
    hosts: {
      list: async () => ({
        self: { serverId: "srv-local" },
        hosts: [{ serverId: "srv-primary", enabled: true, status: "online" }],
      }),
      client: async (serverId: string) => (serverId === "srv-primary" ? remotePrimary : null),
    },
  };
  const okRes = await deliverPromptToOwningBot({
    paseo: localOk as never,
    cwd: null,
    parentAgentId: null,
    parentServerId: null,
    reportToChatId: null,
    preferredBotMatch: "Alpha",
    preferredServerId: "srv-primary",
    strictOwner: true,
    prompt: "strict dispatch",
    messageId: "disp-1",
  });
  assert.deepEqual(okRes, {
    botServerId: "srv-primary",
    botAgentId: "bot-alpha",
    botName: "Alpha",
  });
  assert.deepEqual(sentOk, [{ host: "srv-primary", agentId: "bot-alpha", messageId: "disp-1" }]);

  // 2. Miss on preferredBotMatch NEVER falls back to primary or secondary
  const sentMiss: Array<{ host: string; agentId: string; messageId?: string }> = [];
  const localMiss = {
    ...hostApi([[primary, ""], [betaBot, ""]], sentMiss, "srv-local"),
    hosts: {
      list: async () => ({ self: { serverId: "srv-local" }, hosts: [] }),
      client: async () => null,
    },
  };
  await assert.rejects(
    deliverPromptToOwningBot({
      paseo: localMiss as never,
      cwd: null,
      parentAgentId: null,
      parentServerId: null,
      reportToChatId: null,
      preferredBotMatch: "Alpha",
      strictOwner: true,
      prompt: "strict miss",
      messageId: "disp-2",
    }),
    /未找到归属 Bot/,
  );
  assert.deepEqual(sentMiss, []);

  // 3. Ambiguous preferredBotMatch (>1 distinct matching PA bots) fails closed
  const sentAmb: Array<{ host: string; agentId: string; messageId?: string }> = [];
  const localAmb = {
    ...hostApi([[alphaBot, ""], [alphaClone, ""]], sentAmb, "srv-local"),
    hosts: {
      list: async () => ({ self: { serverId: "srv-local" }, hosts: [] }),
      client: async () => null,
    },
  };
  await assert.rejects(
    deliverPromptToOwningBot({
      paseo: localAmb as never,
      cwd: null,
      parentAgentId: null,
      parentServerId: null,
      reportToChatId: null,
      preferredBotMatch: "Alpha",
      strictOwner: true,
      prompt: "strict ambiguous",
      messageId: "disp-3",
    }),
    /存在多个匹配|不唯一/,
  );
  assert.deepEqual(sentAmb, []);

  // 4. Offline preferredServerId fails closed even if another host has a matching bot
  const sentOffline: Array<{ host: string; agentId: string; messageId?: string }> = [];
  const localOffline = {
    ...hostApi([[alphaBot, ""]], sentOffline, "srv-local"),
    hosts: {
      list: async () => ({
        self: { serverId: "srv-local" },
        hosts: [{ serverId: "srv-primary", enabled: true, status: "offline" }],
      }),
      client: async () => null,
    },
  };
  await assert.rejects(
    deliverPromptToOwningBot({
      paseo: localOffline as never,
      cwd: null,
      parentAgentId: null,
      parentServerId: null,
      reportToChatId: null,
      preferredBotMatch: "Alpha",
      preferredServerId: "srv-primary",
      strictOwner: true,
      prompt: "strict offline",
      messageId: "disp-4",
    }),
    /离线|不可达/,
  );
  assert.deepEqual(sentOffline, []);

  // 5. Incomplete directory scan fails closed in strict mode
  const sentInc: Array<{ host: string; agentId: string; messageId?: string }> = [];
  const localInc = {
    ...hostApi([[alphaBot, ""]], sentInc, "srv-local", true),
    hosts: {
      list: async () => ({ self: { serverId: "srv-local" }, hosts: [] }),
      client: async () => null,
    },
  };
  await assert.rejects(
    deliverPromptToOwningBot({
      paseo: localInc as never,
      cwd: null,
      parentAgentId: null,
      parentServerId: null,
      reportToChatId: null,
      preferredBotMatch: "Alpha",
      strictOwner: true,
      prompt: "strict incomplete",
      messageId: "disp-5",
    }),
    /未完整扫描|未找到归属 Bot/,
  );
  assert.deepEqual(sentInc, []);

  // 6. requirePrimaryBot routes to unique primary and never falls back to secondary
  const sentPrimary: Array<{ host: string; agentId: string; messageId?: string }> = [];
  const localPrimary = {
    ...hostApi([[primary, ""], [betaBot, ""]], sentPrimary, "srv-local"),
    hosts: {
      list: async () => ({ self: { serverId: "srv-local" }, hosts: [] }),
      client: async () => null,
    },
  };
  const primRes = await deliverPromptToOwningBot({
    paseo: localPrimary as never,
    cwd: null,
    parentAgentId: null,
    parentServerId: null,
    reportToChatId: null,
    preferredBotMatch: null,
    requirePrimaryBot: true,
    strictOwner: true,
    prompt: "strict primary",
    messageId: "disp-6",
  });
  assert.deepEqual(primRes, {
    botServerId: "srv-local",
    botAgentId: primary.id,
    botName: primary.title,
  });

  const sentNoPrimary: Array<{ host: string; agentId: string; messageId?: string }> = [];
  const localOnlySec = {
    ...hostApi([[betaBot, ""]], sentNoPrimary, "srv-local"),
    hosts: {
      list: async () => ({ self: { serverId: "srv-local" }, hosts: [] }),
      client: async () => null,
    },
  };
  await assert.rejects(
    deliverPromptToOwningBot({
      paseo: localOnlySec as never,
      cwd: null,
      parentAgentId: null,
      parentServerId: null,
      reportToChatId: null,
      preferredBotMatch: null,
      requirePrimaryBot: true,
      strictOwner: true,
      prompt: "strict no primary",
      messageId: "disp-7",
    }),
    /未找到主 Bot|未找到归属 Bot/,
  );
  assert.deepEqual(sentNoPrimary, []);

  // 7. Cross-source collision (PA + active paseo-bots with same name) fails closed; archived paseo-bots is ignored; enabled host with missing serverId fails closed; untitled PA placeholder "Bot" never steals match
  const activeOtherAlpha = labelled("other-alpha", "alpha-bot-id", "Alpha");
  const sentCollision: Array<{ host: string; agentId: string; messageId?: string }> = [];
  const localCollision = {
    ...hostApi([[alphaBot, ""], [activeOtherAlpha, "Alpha"]], sentCollision, "srv-local"),
    hosts: { list: async () => ({ self: { serverId: "srv-local" }, hosts: [] }), client: async () => null },
  };
  await assert.rejects(
    deliverPromptToOwningBot({
      paseo: localCollision as never,
      cwd: null,
      parentAgentId: null,
      parentServerId: null,
      reportToChatId: null,
      preferredBotMatch: "Alpha",
      strictOwner: true,
      prompt: "collision",
      messageId: "disp-8",
      isActivePaseoBot: (id) => id === "alpha-bot-id",
    }),
    /不唯一/,
  );
  assert.deepEqual(sentCollision, []);

  // Enabled host without serverId must block strict global scan
  const sentUnknownHost: Array<{ host: string; agentId: string; messageId?: string }> = [];
  const localUnknownHost = {
    ...hostApi([[alphaBot, ""]], sentUnknownHost, "srv-local"),
    hosts: {
      list: async () => ({
        self: { serverId: "srv-local" },
        hosts: [{ serverId: null, enabled: true, status: "connecting" }],
      }),
      client: async () => null,
    },
  };
  await assert.rejects(
    deliverPromptToOwningBot({
      paseo: localUnknownHost as never,
      cwd: null,
      parentAgentId: null,
      parentServerId: null,
      reportToChatId: null,
      preferredBotMatch: "Alpha",
      strictOwner: true,
      prompt: "unscanned host",
      messageId: "disp-9",
    }),
    /未完整扫描/,
  );
  assert.deepEqual(sentUnknownHost, []);

  // Untitled PA secondary bot displaying placeholder "Bot" must NOT match preferredBotMatch: "Bot"
  const untitledSecondary = { ...secondary, id: "untitled-sec", title: "", cwd: "/tmp/other" };
  const sentPlaceholder: Array<{ host: string; agentId: string; messageId?: string }> = [];
  const localPlaceholder = {
    ...hostApi([[primary, ""], [untitledSecondary, ""]], sentPlaceholder, "srv-local"),
    hosts: { list: async () => ({ self: { serverId: "srv-local" }, hosts: [] }), client: async () => null },
  };
  const legacyRes = await deliverPromptToOwningBot({
    paseo: localPlaceholder as never,
    cwd: null,
    parentAgentId: null,
    parentServerId: null,
    reportToChatId: null,
    preferredBotMatch: "Bot",
    prompt: "legacy",
    messageId: "disp-10",
  });
  assert.equal(legacyRes.botAgentId, primary.id);
});

test("typed BotHandoffPreSendError distinguishes pre-send routing errors from post-lookup transport errors", async () => {
  const primaryTwo = {
    ...primary,
    id: "resident-2",
    title: "Assistant 2",
    metadata: { "personal-assistants.bot-id": "primary-2", "personal-assistants.primary": true },
  };
  const customPrimary = declared("custom-primary", true, "CustomPrimary");
  const makeHost = (agentsList: Array<typeof task>, sendErr?: Error) => ({
    hosts: { list: async () => ({ self: { serverId: "srv-1" }, hosts: [] }), client: async () => null },
    agents: {
      ref: () => ({
        refresh: async () => ({ agent: null }),
        send: async () => {
          if (sendErr) throw sendErr;
        },
      }),
      list: async () => ({
        entries: agentsList.map((agent) => ({ agent })),
        pageInfo: { hasMore: false, nextCursor: null },
      }),
    },
    workspaces: { ref: () => ({ refresh: async () => ({ name: "" }) }) },
  });

  // 1. Ambiguous primary bots throws BotHandoffPreSendError(ambiguous_target)
  await assert.rejects(
    deliverPromptToOwningBot({
      paseo: makeHost([primary, customPrimary]) as never,
      cwd: null,
      parentAgentId: null,
      parentServerId: null,
      reportToChatId: null,
      preferredBotMatch: null,
      requirePrimaryBot: true,
      strictOwner: true,
      prompt: "test",
      messageId: "m-ambig-primary",
    }),
    (err: unknown) =>
      isBotHandoffPreSendError(err) &&
      err instanceof BotHandoffPreSendError &&
      err.code === "ambiguous_target",
  );

  // 2. Missing target spec in strictOwner throws BotHandoffPreSendError(missing_target_spec)
  await assert.rejects(
    deliverPromptToOwningBot({
      paseo: makeHost([primary]) as never,
      cwd: null,
      parentAgentId: null,
      parentServerId: null,
      reportToChatId: null,
      preferredBotMatch: null,
      requirePrimaryBot: false,
      strictOwner: true,
      prompt: "test",
      messageId: "m-missing-spec",
    }),
    (err: unknown) => isBotHandoffPreSendError(err) && err.code === "missing_target_spec",
  );

  // 3. canSend abort throws BotHandoffPreSendError(aborted)
  await assert.rejects(
    deliverPromptToOwningBot({
      paseo: makeHost([primary]) as never,
      cwd: null,
      parentAgentId: null,
      parentServerId: null,
      reportToChatId: null,
      preferredBotMatch: null,
      requirePrimaryBot: true,
      strictOwner: true,
      prompt: "test",
      messageId: "m-abort",
      canSend: async () => false,
    }),
    (err: unknown) => isBotHandoffPreSendError(err) && err.code === "aborted",
  );

  // 4. Transport failure inside send() is NOT a BotHandoffPreSendError (so callers mark delivery-unknown)
  await assert.rejects(
    deliverPromptToOwningBot({
      paseo: makeHost([primaryTwo, primary].slice(1), new Error("socket reset by peer")) as never,
      cwd: null,
      parentAgentId: null,
      parentServerId: null,
      reportToChatId: null,
      preferredBotMatch: null,
      requirePrimaryBot: true,
      strictOwner: true,
      prompt: "test",
      messageId: "m-transport",
    }),
    (err: unknown) => err instanceof Error && !isBotHandoffPreSendError(err),
  );
});

test("preferredBotMatch matching a PA primary bot wins over substring-matching non-PA bots (CM-1)", async () => {
  const paFlow = {
    ...primary,
    id: "pa-flow",
    title: "Flow",
    metadata: { "personal-assistants.bot-id": "primary" },
  };
  const customWorkflow = declared("other-wf", false, "Workflow");

  const api = named([
    [paFlow, ""],
    [customWorkflow, ""],
  ]);
  const found = await findBotOnApi(api, {
    preferredAgentId: null,
    preferredBotMatch: "Flow",
  });
  assert.deepEqual(found, { agentId: "pa-flow", botName: "Flow" });

  const sent: string[] = [];
  const paseo = {
    hosts: { list: async () => ({ self: { serverId: "srv-1" }, hosts: [] }), client: async () => null },
    agents: {
      ref: (id: string) => ({
        refresh: async () => null,
        send: async () => { sent.push(id); },
      }),
      list: async () => ({
        entries: [
          { agent: paFlow, project: { workspaceName: "" } },
          { agent: customWorkflow, project: { workspaceName: "" } },
        ],
        pageInfo: { hasMore: false, nextCursor: null },
      }),
    },
  };
  const delivered = await deliverPromptToOwningBot({
    paseo: paseo as never,
    cwd: null,
    parentAgentId: null,
    parentServerId: null,
    reportToChatId: null,
    preferredBotMatch: "Flow",
    prompt: "handoff",
    messageId: "cm1-1",
  });
  assert.equal(delivered.botAgentId, "pa-flow");
  assert.deepEqual(sent, ["pa-flow"]);
  assert.ok(!delivered.routingDegraded);
  const fallback = await deliverPromptToOwningBot({
    paseo: paseo as never, cwd: null, parentAgentId: null, parentServerId: null,
    reportToChatId: null, preferredBotMatch: "Unavailable", prompt: "handoff", messageId: "fallback",
  });
  assert.equal(fallback.botAgentId, "pa-flow");
  assert.equal(fallback.routingDegraded, true);
  assert.ok(fallback.routingDegradedReason);
});

test("non-strict handoff filters archived paseo-bots entries via isActivePaseoBot (CM-2)", async () => {
  const archivedPrimary = {
    ...labelled("pb-prim-old", "old-bot", "Old Primary"),
    metadata: { "bot-identity.id": "old-bot", "bot-identity.primary": true },
  } as unknown as typeof task;
  const activePrimary = {
    ...labelled("pb-prim-new", "new-bot", "New Primary"),
    metadata: { "bot-identity.id": "new-bot", "bot-identity.primary": true },
  } as unknown as typeof task;

  const target = await findBotOnApi(
    named([
      [archivedPrimary, "Old Primary"],
      [activePrimary, "New Primary"],
    ]),
    {
      preferredAgentId: null,
      isActivePaseoBot: (id) => id === "new-bot",
    },
  );
  assert.equal(target?.agentId, "pb-prim-new");

  // Archived paseo-bots bot matching preferredBotMatch must neither steal handoff nor trigger false ambiguity.
  const archivedNamed = labelled("pb-old-r", "old-r", "Topic");
  const activeNamed = labelled("pb-new-r", "new-r", "Topic");
  const matched = await findBotOnApi(
    named([
      [archivedNamed, "Researcher"],
      [activeNamed, "Researcher"],
    ]),
    {
      preferredAgentId: null,
      preferredBotMatch: "Researcher",
      isActivePaseoBot: (id) => id === "new-r",
    },
  );
  assert.equal(matched?.agentId, "pb-new-r");

  // Non-strict deliverPromptToOwningBot must also filter archived paseo-bots entries.
  const sent: string[] = [];
  const paseo = {
    hosts: { list: async () => ({ self: { serverId: "srv-1" }, hosts: [] }), client: async () => null },
    agents: {
      ref: (id: string) => ({
        refresh: async () => null,
        send: async () => { sent.push(id); },
      }),
      list: async () => ({
        entries: [
          { agent: archivedPrimary, project: { workspaceName: "Old Primary" } },
          { agent: activePrimary, project: { workspaceName: "New Primary" } },
        ],
        pageInfo: { hasMore: false, nextCursor: null },
      }),
    },
  };
  const res = await deliverPromptToOwningBot({
    paseo: paseo as never,
    cwd: null,
    parentAgentId: null,
    parentServerId: null,
    reportToChatId: null,
    preferredBotMatch: null,
    prompt: "handoff",
    messageId: "cm2-1",
    isActivePaseoBot: (id) => id === "new-bot",
  });
  assert.equal(res.botAgentId, "pb-prim-new");
  assert.deepEqual(sent, ["pb-prim-new"]);

  // Multi-host: local bots.json must NOT drop live paseo-bots on a remote host (named match & remote primary).
  const remoteResBot = {
    ...labelled("remote-res", "remote-r", "Topic"),
    metadata: { "bot-identity.id": "remote-r", "bot-identity.primary": true },
  } as unknown as typeof task;
  const remoteSent: Array<{ host: string; agentId: string }> = [];
  const remoteHostApi = {
    agents: {
      ref: (id: string) => ({
        refresh: async () => null,
        send: async () => { remoteSent.push({ host: "host-b", agentId: id }); },
      }),
      list: async () => ({
        entries: [{ agent: remoteResBot, project: { workspaceName: "Researcher" } }],
        pageInfo: { hasMore: false, nextCursor: null },
      }),
    },
    dispose: async () => {},
  };
  const makeMultiHostPaseo = (localEntries: Array<{ agent: typeof task; project: { workspaceName: string } }>) => ({
    hosts: {
      list: async () => ({
        self: { serverId: "host-a" },
        hosts: [{ serverId: "host-b", enabled: true, status: "online" }],
      }),
      client: async (id: string) => (id === "host-b" ? remoteHostApi : null),
    },
    agents: {
      ref: (id: string) => ({
        refresh: async () => null,
        send: async () => { remoteSent.push({ host: "host-a", agentId: id }); },
      }),
      list: async () => ({ entries: localEntries, pageInfo: { hasMore: false, nextCursor: null } }),
    },
  });
  const namedRemote = await deliverPromptToOwningBot({
    paseo: makeMultiHostPaseo([{ agent: primary, project: { workspaceName: "" } }]) as never,
    cwd: null,
    parentAgentId: null,
    parentServerId: null,
    reportToChatId: null,
    preferredBotMatch: "Researcher",
    prompt: "handoff",
    messageId: "cm2-remote-named",
    isActivePaseoBot: () => false,
  });
  assert.equal(namedRemote.botServerId, "host-b");
  assert.equal(namedRemote.botAgentId, "remote-res");

  const primaryRemote = await deliverPromptToOwningBot({
    paseo: makeMultiHostPaseo([]) as never,
    cwd: null,
    parentAgentId: null,
    parentServerId: null,
    reportToChatId: null,
    preferredBotMatch: null,
    prompt: "handoff",
    messageId: "cm2-remote-primary",
    isActivePaseoBot: () => false,
  });
  assert.equal(primaryRemote.botServerId, "host-b");
  assert.equal(primaryRemote.botAgentId, "remote-res");
});

test("non-strict handoff refuses custom-primary fallback when an enabled remote host is offline (CL-10)", async () => {
  const customLocal = declared("custom-a", true, "Custom A");
  const sent: Array<{ host: string; agentId: string }> = [];
  const makeLocal = (hosts: Array<{ serverId: string | null; enabled: boolean; status: string }>) => ({
    hosts: {
      list: async () => ({ self: { serverId: "host-a" }, hosts }),
      client: async () => null,
    },
    agents: {
      ref: (id: string) => ({
        refresh: async () => null,
        send: async () => { sent.push({ host: "host-a", agentId: id }); },
      }),
      list: async () => ({
        entries: [{ agent: customLocal, project: { workspaceName: "" } }],
        pageInfo: { hasMore: false, nextCursor: null },
      }),
    },
  });

  // Enabled offline peer makes cluster scan incomplete -> must refuse custom primary fallback with incomplete_scan.
  await assert.rejects(
    deliverPromptToOwningBot({
      paseo: makeLocal([{ serverId: "host-b", enabled: true, status: "offline" }]) as never,
      cwd: null,
      parentAgentId: null,
      parentServerId: null,
      reportToChatId: null,
      preferredBotMatch: null,
      prompt: "handoff",
      messageId: "cl10-offline",
    }),
    (err: unknown) =>
      isBotHandoffPreSendError(err) &&
      err instanceof BotHandoffPreSendError &&
      err.code === "incomplete_scan",
  );
  assert.deepEqual(sent, []);

  // Positive control: disabled offline peer does not block local unique custom primary.
  const ok = await deliverPromptToOwningBot({
    paseo: makeLocal([{ serverId: "host-b", enabled: false, status: "offline" }]) as never,
    cwd: null,
    parentAgentId: null,
    parentServerId: null,
    reportToChatId: null,
    preferredBotMatch: null,
    prompt: "handoff",
    messageId: "cl10-disabled-peer",
  });
  assert.equal(ok.botAgentId, "custom-a");
  assert.deepEqual(sent, [{ host: "host-a", agentId: "custom-a" }]);
});

test("name-based handoff prefers a bot's main thread over a newer side topic, unifies imported PA main with side topics under strictOwnership, and routes direct topic children back", async () => {
  const main = {
    id: "bot-main",
    title: "Alpha",
    status: "idle",
    archivedAt: null,
    metadata: {
      "personal-assistants.bot-id": "alpha-legacy",
      "bot-identity.id": "ask-inbox:alpha",
      "bot-identity.role": "resident",
      "ask-inbox.bot-id": "alpha",
      "ask-inbox.bot-thread": "main",
    },
  };
  const newerTopic = {
    id: "bot-topic-new",
    title: "Alpha · 旁路话题",
    status: "idle",
    archivedAt: null,
    metadata: {
      "bot-identity.id": "ask-inbox:alpha",
      "bot-identity.role": "resident",
      "ask-inbox.bot-id": "alpha",
      "ask-inbox.bot-thread": "topic",
    },
  };
  // Newer topic listed first (desc created_at order).
  const api = named([[newerTopic, ""], [main, ""]]);
  const byName = await findBotOnApi(api, {
    preferredAgentId: null,
    preferredBotMatch: "Alpha",
    strictOwnership: true,
  });
  assert.equal(byName?.agentId, "bot-main");

  const byParentTopic = await findBotOnApi(api, { preferredAgentId: "bot-topic-new" });
  assert.equal(byParentTopic?.agentId, "bot-topic-new");
});

test("preferredBotId matches exact structured bot identity ahead of substring botMatch", async () => {
  const renamedBot = {
    ...task,
    id: "bot-renamed",
    title: "Totally Different Title",
    metadata: {
      "bot-identity.id": "ask-inbox:ops",
      "bot-identity.role": "resident",
      "ask-inbox.bot-id": "ops",
      "ask-inbox.bot-thread": "main",
    },
  };
  const decoy = {
    ...task,
    id: "bot-decoy",
    title: "Ops Helper",
    metadata: {
      "personal-assistants.bot-id": "decoy",
    },
  };
  const api = named([[decoy, ""], [renamedBot, ""]]);
  const hit = await findBotOnApi(api, {
    preferredAgentId: null,
    preferredBotId: "ops",
    preferredBotMatch: "Ops",
  });
  assert.equal(hit?.agentId, "bot-renamed");

  // Two-host non-strict handoff: exact preferredBotId on remote host must NOT be preempted by a
  // local fuzzy name/repo match, and an incomplete scan must throw incomplete_scan instead of falling back.
  const sent: Array<{ host: string; agentId: string }> = [];
  const localDecoy = {
    id: "local-decoy",
    title: "Ops Helper",
    cwd: "/repos/ops",
    metadata: { "personal-assistants.bot-id": "decoy" },
    labels: {},
  };
  const remoteExact = {
    id: "remote-ops",
    title: "Production Bot",
    cwd: "/repos/other",
    metadata: {
      "bot-identity.id": "ask-inbox:ops",
      "bot-identity.role": "resident",
      "ask-inbox.bot-id": "ops",
      "ask-inbox.bot-thread": "main",
    },
    labels: {},
  };
  const makeTwoHostApi = (remoteOnline: boolean) => ({
    hosts: {
      list: async () => ({
        self: { serverId: "host-a" },
        hosts: [{ serverId: "host-b", enabled: true, status: remoteOnline ? "online" : "offline" }],
      }),
      client: async (serverId: string) => {
        if (serverId !== "host-b" || !remoteOnline) return null;
        return {
          agents: {
            list: async () => ({
              entries: [{ agent: remoteExact, project: { workspaceName: "" } }],
              pageInfo: { hasMore: false, nextCursor: null },
            }),
            ref: (id: string) => ({
              send: async () => {
                sent.push({ host: "host-b", agentId: id });
              },
            }),
          },
          dispose: async () => {},
        };
      },
    },
    agents: {
      list: async () => ({
        entries: [{ agent: localDecoy, project: { workspaceName: "" } }],
        pageInfo: { hasMore: false, nextCursor: null },
      }),
      ref: (id: string) => ({
        send: async () => {
          sent.push({ host: "host-a", agentId: id });
        },
      }),
    },
  });

  const delivered = await deliverPromptToOwningBot({
    paseo: makeTwoHostApi(true) as never,
    cwd: "/repos/ops",
    parentAgentId: null,
    parentServerId: null,
    reportToChatId: null,
    preferredBotId: "ops",
    preferredBotMatch: "Ops",
    prompt: "handoff",
    messageId: "exact-botid-two-host",
  });
  assert.equal(delivered.botAgentId, "remote-ops");
  assert.deepEqual(sent, [{ host: "host-b", agentId: "remote-ops" }]);

  await assert.rejects(
    deliverPromptToOwningBot({
      paseo: makeTwoHostApi(false) as never,
      cwd: "/repos/ops",
      parentAgentId: null,
      parentServerId: null,
      reportToChatId: null,
      preferredBotId: "ops",
      preferredBotMatch: "Ops",
      prompt: "handoff",
      messageId: "exact-botid-incomplete",
    }),
    (err: unknown) =>
      isBotHandoffPreSendError(err) &&
      err instanceof BotHandoffPreSendError &&
      err.code === "incomplete_scan",
  );
  assert.deepEqual(sent, [{ host: "host-b", agentId: "remote-ops" }]);
});
