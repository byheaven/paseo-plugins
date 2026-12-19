import assert from "node:assert/strict";
import test from "node:test";
import { parseAskInboxConfig } from "../shared/settings";
import { handoffErroredAgentToBot } from "./error-handoff";

type Row = { id: string; title: string; labels?: Record<string, string>; metadata?: Record<string, unknown> };

const researcher: Row = { id: "researcher", title: "Fix login", labels: { "paseo-bots.bot": "r" } };
const assistant: Row = { id: "assistant", title: "Assistant", metadata: { "personal-assistants.bot-id": "primary" } };
const reportTo = { "paseo-bots.report-to": { chatId: "researcher", markedAt: "2026-12-14T11:00:00.000Z" } };

async function handOff(task: Partial<Row>, projectRules: unknown[] = []) {
  const sent: string[] = [];
  const rows = [{ id: "task", title: "Task", cwd: "/repo/alpha", status: "error", ...task }, researcher, assistant];
  const entries = rows.map((agent) => ({ agent: { labels: {}, metadata: {}, ...agent }, project: { workspaceName: "Researcher" } }));
  const paseo = {
    hosts: { list: async () => ({ self: { serverId: "host" }, hosts: [] }) },
    agents: {
      list: async () => ({ entries, pageInfo: { hasMore: false } }),
      ref: (id: string) => ({
        refresh: async () => entries.find(({ agent }) => agent.id === id) ?? null,
        send: async () => { sent.push(id); },
        setMetadata: async () => {},
      }),
    },
  };
  const result = await handoffErroredAgentToBot({ agentId: "task", errorMessage: "boom" }, paseo as never, {
    usageLines: async () => [],
    checkDiskFreeBytes: async () => null,
    getConfig: () => parseAskInboxConfig({ projectRules }),
  });
  return { sent, botName: result.botName };
}

test("an errored task goes to the bot that owns it, whichever plugin runs the bot", async () => {
  const toResearcher = { sent: ["researcher"], botName: "Researcher" };
  const rule = { key: "alpha", label: "Alpha", order: 1, pathFragments: ["/alpha"], botMatch: "Researcher" };
  assert.deepEqual(await handOff({ labels: { "paseo.parent-agent-id": "researcher" } }), toResearcher);
  assert.deepEqual(await handOff({ metadata: reportTo }), toResearcher);
  assert.deepEqual(await handOff({}, [rule]), toResearcher);
  assert.deepEqual(await handOff({}), { sent: ["assistant"], botName: "Assistant" });
});

test("a bot's own chat is never handed to a bot", async () => {
  for (const markers of [
    { metadata: { "personal-assistants.bot-id": "project" } },
    { labels: { "paseo-bots.bot": "r" } },
    { metadata: { "bot-identity.id": "acme:42" } },
  ]) {
    await assert.rejects(handOff(markers), /Bot 会话本身不支持/);
  }
});
