import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parseAskInboxConfig } from "../shared/settings";
import { handoffErroredAgentToBot } from "./error-handoff";

type Row = {
  id: string;
  title: string;
  workspaceId?: string | null;
  createdAt?: string;
  labels?: Record<string, string>;
  metadata?: Record<string, unknown>;
};

const researcher: Row = { id: "researcher", title: "Fix login", labels: { "paseo-bots.bot": "r" } };
const assistant: Row = { id: "assistant", title: "Assistant", metadata: { "personal-assistants.bot-id": "primary" } };
const reportTo = { "paseo-bots.report-to": { chatId: "researcher", markedAt: "2026-12-14T11:00:00.000Z" } };

async function withPaseoBotsSettings<T>(
  bots: Array<{ id: string; archived?: boolean }> | null,
  run: () => Promise<T>,
): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "inbox-error-handoff-"));
  const prevHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = dir;
  try {
    if (bots !== null) {
      await mkdir(join(dir, "plugin-settings", "paseo-bots"), { recursive: true });
      await writeFile(
        join(dir, "plugin-settings", "paseo-bots", "bots.json"),
        JSON.stringify({ version: 3, values: { bots } }),
      );
    }
    return await run();
  } finally {
    if (prevHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = prevHome;
    await rm(dir, { recursive: true, force: true });
  }
}

async function handOff(
  task: Partial<Row>,
  projectRules: unknown[] = [],
  options: {
    workspaces?: Record<string, Record<string, unknown>>;
    extraRows?: Row[];
    mutateOnList?: (taskRow: Row) => void;
  } = {},
) {
  const sent: string[] = [];
  const taskRow: Row & Record<string, unknown> = {
    id: "task",
    title: "Task",
    cwd: "/repo/alpha",
    status: "error",
    labels: {},
    metadata: {},
    ...task,
  };
  const rows = [taskRow, ...(options.extraRows ?? [researcher, assistant])];
  const entries = rows.map((agent) => ({
    agent: agent === taskRow ? taskRow : { labels: {}, metadata: {}, ...agent },
    project: { workspaceName: "Researcher" },
  }));
  const paseo = {
    hosts: { list: async () => ({ self: { serverId: "host" }, hosts: [] }) },
    workspaces: {
      ref: (id: string) => ({ refresh: async () => options.workspaces?.[id] ?? null }),
    },
    agents: {
      list: async () => {
        options.mutateOnList?.(taskRow);
        return { entries, pageInfo: { hasMore: false } };
      },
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
  await withPaseoBotsSettings([{ id: "r", archived: false }], async () => {
    const toResearcher = { sent: ["researcher"], botName: "Researcher" };
    const rule = { key: "alpha", label: "Alpha", order: 1, pathFragments: ["/alpha"], botMatch: "Researcher" };
    assert.deepEqual(await handOff({ labels: { "paseo.parent-agent-id": "researcher" } }), toResearcher);
    assert.deepEqual(await handOff({ metadata: reportTo }), toResearcher);
    assert.deepEqual(await handOff({}, [rule]), toResearcher);
    assert.deepEqual(await handOff({}), { sent: ["assistant"], botName: "Assistant" });
  });
});

test("report-to falls back to PA primary when the target paseo-bots bot is archived or deleted", async () => {
  await withPaseoBotsSettings([{ id: "r", archived: true }], async () => {
    assert.deepEqual(await handOff({ metadata: reportTo }), { sent: ["assistant"], botName: "Assistant" });
  });
  await withPaseoBotsSettings([], async () => {
    assert.deepEqual(await handOff({ metadata: reportTo }), { sent: ["assistant"], botName: "Assistant" });
  });
});

test("follow-up sessions in a paseo-bots worktree hand off to the workspace report-to bot", async () => {
  await withPaseoBotsSettings([{ id: "r", archived: false }], async () => {
    const workspaces = {
      "wks-wt": {
        id: "wks-wt",
        projectRootPath: "/repo",
        workspaceDirectory: "/repo-wt-1",
        metadata: reportTo,
      },
      "wks-main": {
        id: "wks-main",
        projectRootPath: "/repo",
        workspaceDirectory: "/repo",
        metadata: reportTo,
      },
    };
    assert.deepEqual(
      await handOff(
        { workspaceId: "wks-wt", createdAt: "2026-12-14T11:10:00.000Z" },
        [],
        { workspaces },
      ),
      { sent: ["researcher"], botName: "Researcher" },
    );
    assert.deepEqual(
      await handOff(
        { workspaceId: "wks-main", createdAt: "2026-12-14T11:10:00.000Z" },
        [],
        { workspaces },
      ),
      { sent: ["assistant"], botName: "Assistant" },
    );
  });
});

test("a task that becomes a custom primary mid-flight never receives its own error handoff", async () => {
  await assert.rejects(
    handOff({}, [], {
      extraRows: [],
      mutateOnList: (taskRow) => {
        taskRow.metadata = { "bot-identity.id": "acme:self", "bot-identity.primary": true };
      },
    }),
    /未找到归属 Bot/,
  );
  await assert.rejects(
    handOff({}, [], {
      extraRows: [assistant],
      mutateOnList: (taskRow) => {
        taskRow.metadata = { "bot-identity.id": "acme:self", "bot-identity.primary": true };
      },
    }),
    /该会话状态已变化/,
  );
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

test("rate-limit handoff writes quota-limit wording and failureKind into bot prompt and history without error phrasing", async () => {
  const prompts: string[] = [];
  const metaPatches: Record<string, unknown>[] = [];
  const ledger: Record<string, unknown>[] = [];
  const taskRow = {
    id: "task-quota",
    title: "Quota Task",
    cwd: "/repo/alpha",
    provider: "claude",
    status: "error",
    labels: {},
    metadata: {
      "ask-inbox.lastError": {
        turnId: "turn-q",
        message: "You've hit your 5-hour usage limit",
        occurredAt: "2026-12-24T12:00:00.000Z",
        failureKind: "rate_limit",
      },
    },
  };
  const entries = [
    { agent: taskRow, project: { workspaceName: "Alpha" } },
    { agent: { labels: {}, metadata: {}, ...assistant }, project: { workspaceName: "Bot" } },
  ];
  const paseo = {
    hosts: { list: async () => ({ self: { serverId: "host" }, hosts: [] }) },
    workspaces: { ref: () => ({ refresh: async () => null }) },
    agents: {
      list: async () => ({ entries, pageInfo: { hasMore: false } }),
      ref: (id: string) => ({
        refresh: async () => entries.find(({ agent }) => agent.id === id) ?? null,
        send: async (text: string) => { prompts.push(text); },
        setMetadata: async (patch: Record<string, unknown>) => { metaPatches.push(patch); },
      }),
    },
  };
  await handoffErroredAgentToBot(
    {
      agentId: "task-quota",
      errorMessage: "You've hit your 5-hour usage limit",
      occurredAtIso: "2026-12-24T12:00:00.000Z",
    },
    paseo as never,
    {
      usageLines: async () => [],
      checkDiskFreeBytes: async () => null,
      onHistoryRecorded: (record) => { ledger.push(record as unknown as Record<string, unknown>); },
    },
  );
  assert.ok(prompts[0]?.includes("[额度受限切模交办]"));
  assert.ok(!prompts[0]?.includes("[执行出错切模交办]"));
  const histMeta = metaPatches[0]?.["ask-inbox.history"] as Record<string, unknown> | undefined;
  assert.equal(histMeta?.failureKind, "rate_limit");
  assert.ok(String(histMeta?.askedPromptText ?? "").startsWith("**额度受限**"));
  assert.equal(ledger[0]?.failureKind, "rate_limit");
  assert.ok(String(ledger[0]?.askedPromptText ?? "").startsWith("**额度受限**"));
});

test("error handoff reads native paseo.usage.list({ reports }) summary and excludes smart-router aggregate", async () => {
  const prompts: string[] = [];
  const taskRow = {
    id: "task-usage",
    title: "Usage Task",
    cwd: "/repo/alpha",
    provider: "claude",
    status: "error",
    labels: {},
    metadata: {},
  };
  const entries = [
    { agent: taskRow, project: { workspaceName: "Alpha" } },
    { agent: { labels: {}, metadata: {}, ...assistant }, project: { workspaceName: "Bot" } },
  ];
  const paseo = {
    hosts: { list: async () => ({ self: { serverId: "host" }, hosts: [] }) },
    workspaces: { ref: () => ({ refresh: async () => null }) },
    usage: {
      list: async () => ({
        reports: [
          {
            sourceId: "smart-router",
            report: { status: "available", windows: [{ id: "w", label: "Aggregate", remainingPct: 99 }] },
          },
          {
            sourceId: "codex",
            report: { status: "available", windows: [{ id: "5h", label: "5h", remainingPct: 68 }] },
          },
          {
            sourceId: "claude",
            report: { status: "unavailable", windows: [{ id: "5h", label: "5h", remainingPct: 50 }] },
          },
        ],
      }),
    },
    agents: {
      list: async () => ({ entries, pageInfo: { hasMore: false } }),
      ref: (id: string) => ({
        refresh: async () => entries.find(({ agent }) => agent.id === id) ?? null,
        send: async (text: string) => { prompts.push(text); },
        setMetadata: async () => {},
      }),
    },
  };
  await handoffErroredAgentToBot(
    { agentId: "task-usage", errorMessage: "upstream failure" },
    paseo as never,
    { checkDiskFreeBytes: async () => null },
  );
  assert.ok(prompts[0]?.includes("- codex：5h 余 68%"));
  assert.ok(!prompts[0]?.includes("smart-router"));
  assert.ok(!prompts[0]?.includes("- claude："));
});
