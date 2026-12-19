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
