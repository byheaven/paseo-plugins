import assert from "node:assert/strict";
import test from "node:test";
import { findBotOnApi } from "./bot-handoff";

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

test("a report target receives work only while it is a live resident bot", async () => {
  const chat = labelled("chat", "bot");
  const find = (agent: typeof task) => findBotOnApi(
    named([[agent, "Researcher"], [primary, ""]]), { preferredAgentId: null, reportToChatId: "chat", repoToken: "other" });
  assert.equal((await find(chat))?.agentId, "chat");
  for (const invalid of [
    { ...chat, archivedAt: "2026-01-01" },
    { ...chat, labels: { ...chat.labels, "paseo-bots.asked-by": "other" } },
    { ...task, id: "chat" },
  ]) {
    assert.equal((await find(invalid as typeof task))?.agentId, primary.id);
  }
});

test("other bots receive work by configured name only when one bot matches", async () => {
  const researcher: [typeof task, string] = [labelled("new", "r"), "Researcher"];
  const older: [typeof task, string] = [labelled("old", "r"), "Researcher"];
  const impostor: [typeof task, string] = [labelled("twin", "x"), "Researcher 2"];
  const options = { preferredAgentId: null, preferredBotMatch: "researcher" };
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
