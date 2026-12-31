import { test } from "bun:test";
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";

const directory = process.env.TEST_PLUGIN_DIR;
assert(directory, "Run node scripts/check-creation-queue.mjs to isolate each plugin's home");
const plugin = basename(directory);
const hooks = new Map();
const noop = () => {};
const scheduleStore = new Map();
let activeLaunchPaseo = null;
const persistentPaseo = {
  hosts: { list: async () => ({ self: { serverId: "test-host", label: "Test Host" }, hosts: [] }) },
  updateAgent: (...args) => activeLaunchPaseo?.updateAgent?.(...args) ?? Promise.resolve(),
  agents: {
    list: async (...args) => activeLaunchPaseo?.agents?.list?.(...args) ?? { entries: [], pageInfo: { hasMore: false, nextCursor: null } },
    update: (...args) => activeLaunchPaseo?.agents?.update?.(...args) ?? Promise.resolve(),
    updateAgent: (...args) => activeLaunchPaseo?.agents?.updateAgent?.(...args) ?? Promise.resolve(),
    subscribe: () => noop,
    subscribeAttention: () => ({ ready: Promise.resolve(), release: async () => {}, subscribe: () => noop }),
    ref: id => activeLaunchPaseo?.agents?.ref?.(id) ?? {
      id,
      refresh: async () => null,
      timeline: { refetch: async () => ({ entries: [], error: null, gap: false, staleCursor: false, epoch: "e1", hasOlder: false, hasNewer: false, startCursor: null, endCursor: null }) },
    },
  },
  workspaces: {
    list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } }),
    subscribe: () => noop,
    ref: id => activeLaunchPaseo?.workspaces?.ref?.(id) ?? { id, refresh: async () => null },
  },
  providers: {
    refresh: async () => {},
    list: async () => [],
    snapshot: async () => ({ providers: [] }),
    subscribe: () => noop,
  },
  projects: { list: async () => ({ projects: [] }), subscribe: () => noop },
  terminals: { list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } }) },
  usage: { list: async () => ({ reports: [] }) },
  schedules: {
    list: async () => Array.from(scheduleStore.values()).map(({ runs: _runs, ...summary }) => summary),
    inspect: async id => scheduleStore.get(id) ?? null,
    logs: async id => scheduleStore.get(id)?.runs ?? [],
  },
  observeEvents: () => ({
    ready: Promise.resolve(),
    release: async () => {},
    subscribe: () => noop,
  }),
};
const server = {
  host: { id: "test-host", label: "Test Host" },
  dataDir: join(process.env.PASEO_HOME, "plugin-data", plugin),
  paseo: persistentPaseo,
  addHook(name, handler) {
    if (!hooks.has(name)) hooks.set(name, []);
    hooks.get(name).push(handler);
    return noop;
  },
  registerSettings({ id, schema }) {
    const values = schema.parse(id === "smart-router"
      ? { policy: { topLevelRolePrompt: { enabled: true, promptFilePath: "~/role.md" } } }
      : {});
    return { read: async () => ({ status: "ready", revision: "rev-1", values }), subscribe: () => noop };
  },
  registerProvider: () => noop,
  registerUsageSource: () => noop,
  handle: noop,
  notifications: { send: async () => ({ status: "sent" }) },
};

async function launch(agentId, { labels = {}, reason = "create", purpose = "interactive", background = false, saved }) {
  // Paseo holds the agent's lifecycle queue across both hooks. A detached write may
  // start during open, but the hook must finish before that write can take effect.
  const released = Promise.withResolvers();
  const stalled = Promise.withResolvers();
  const metadata = { ...saved };
  const workspace = { id: "workspace", title: null, metadata: {} };
  let tail = released.promise;
  let timer;
  let hook;
  function mutate(id, method, apply = noop) {
    if (id !== agentId) return Promise.resolve();
    timer ??= setTimeout(() => stalled.reject(new Error(
      `${plugin} ${hook} has not returned with ${method} queued behind ${agentId}. Defer same-agent writes.`,
    )), 500);
    tail = tail.then(apply);
    return tail;
  }
  const updateAgent = target => mutate(typeof target === "string" ? target : target.agentId, "updateAgent");
  const paseo = {
    updateAgent,
    agents: {
      list: async () => ({ entries: [] }),
      update: updateAgent,
      updateAgent,
      ref: id => ({
        id,
        refresh: async () => null,
        timeline: { append: () => mutate(id, "timeline.append") },
        setMetadata: patch => mutate(id, "setMetadata", () => { Object.assign(metadata, patch); }),
        ...Object.fromEntries([
          "setLabels", "setOptions", "setModel", "setThinking", "setMode", "update", "updateAgent",
          "reload", "archive", "detach", "send", "run",
        ].map(method => [method, () => mutate(id, method)])),
      }),
    },
    workspaces: {
      ref: () => ({
        refresh: async () => ({ ...workspace }),
        setTitle: async title => { workspace.title = title; },
        setMetadata: async patch => { Object.assign(workspace.metadata, patch); },
      }),
    },
    providers: { refresh: async () => {}, list: async () => [], snapshot: async () => ({ providers: [] }) },
    usage: { list: async () => ({ reports: [] }) },
    schedules: persistentPaseo.schedules,
    hosts: persistentPaseo.hosts,
    observeEvents: persistentPaseo.observeEvents,
  };
  async function run(name, request) {
    hook = name;
    for (const handler of hooks.get(name) ?? []) {
      const result = await Promise.race([
        handler({ request }, { paseo, signal: new AbortController().signal }),
        stalled.promise,
      ]);
      request = result ?? request;
    }
    return request;
  }

  try {
    activeLaunchPaseo = paseo;
    // Only open receives the assigned id and parent labels.
    const request = {
      config: { provider: "codex", cwd: process.cwd() }, metadata: { ...metadata }, workspaceId: workspace.id,
    };
    const created = reason === "create" ? await run("agent.create.before", request) : request;
    Object.assign(metadata, created.metadata);
    const opened = await run("agent.open.before", {
      agentId, labels, metadata: { ...metadata }, workspaceId: created.workspaceId,
      provider: created.config.provider, cwd: created.config.cwd, reason, purpose,
      title: null, env: created.env ?? {}, mcpServers: {}, background, tools: [], appendSystemPrompt: [],
      capabilities: { tools: true, appendSystemPrompt: true, disabledTools: [], mcpServers: true },
    });
    assert.deepEqual(metadata, created.metadata, "Same-agent writes must wait for open to finish");
    released.resolve();
    await tail;
    return { created, opened, metadata, workspace };
  } finally {
    if (activeLaunchPaseo === paseo) activeLaunchPaseo = null;
    clearTimeout(timer);
  }
}

test(`${plugin} completes creation before same-agent writes`, async () => {
  const entry = await import(join(directory, "index.server.ts"));
  const stop = plugin === "paseo-smart-router"
    ? entry.createSmartRouterServer(server, {
        usageCacheDeps: { readProviderMeta: async () => [], probeUsage: async () => [] },
      })
    : entry.default(server);

  try {
    assert(hooks.size > 0, `${plugin} registered no hooks`);
    await writeFile(join(process.env.HOME, "role.md"), "Synthetic role", { flag: "wx" });
    const top = await launch("top", { labels: { "design-canvas/enabled": "true" } });
    const child = await launch("child", { labels: { "paseo.parent-agent-id": "top" } });
    await launch("top", { reason: "refresh", saved: top.metadata });
    await launch("child", { reason: "resume", purpose: "history", saved: child.metadata });
    if (plugin === "paseo-smart-router") {
      const key = "smart-router.topLevelRolePrompt";
      for (const session of [top, child]) {
        assert.equal(session.created.metadata[key].eligibility, "pending");
      }
      assert.equal(top.metadata[key].eligibility, "eligible");
      assert.equal(child.metadata[key].eligibility, "excluded");
    } else if (plugin === "paseo-ask-inbox") {
      assert.equal(top.created.metadata["ask-inbox.cardGuidance"], 1);
      assert(top.opened.tools.some(tool => tool.name === "ask_user_async"));
      assert(top.opened.tools.some(tool => tool.name === "confirm_project_goals"));
      assert(!top.opened.tools.some(tool => tool.name === "set_schedule_outcome"));
      assert(!child.opened.tools.some(tool => tool.name === "set_schedule_outcome"));
      const refreshed = await launch("top", { reason: "refresh", saved: top.metadata });
      assert(refreshed.opened.tools.some(tool => tool.name === "confirm_project_goals"));
      const bg = await launch("bg-agent", { background: true });
      assert(!bg.opened.tools.some(tool => tool.name === "confirm_project_goals"));

      // Bot create, resume, and history open paths must never block on same-agent writes or storage queues.
      const botMeta = {
        "bot-identity.id": "ask-inbox:demo-bot",
        "bot-identity.role": "resident",
        "bot-identity.primary": true,
        "ask-inbox.bot-id": "demo-bot",
        "ask-inbox.bot-thread": "main",
      };
      const botCreated = await launch("bot-main", { saved: botMeta });
      assert(botCreated.opened.tools.some(tool => tool.name === "ask_user_async"));
      await launch("bot-main", { reason: "resume", saved: botCreated.metadata });
      await launch("bot-main", { reason: "resume", purpose: "history", saved: botCreated.metadata });

      // A scheduled open can await writes to its workspace, which has a separate queue.
      const dailySchedule = {
        id: "daily",
        name: "Digest",
        status: "active",
        prompt: "Digest prompt",
        cadence: { type: "cron", expression: "0 9 * * *", timezone: "UTC" },
        target: { type: "new-agent", config: { cwd: process.cwd(), isolation: "local", archiveOnFinish: false } },
        runs: [{ id: "run", workspaceId: "workspace", agentId: null, status: "running", startedAt: "2025-01-01T00:00:00Z" }],
      };
      scheduleStore.set("daily", dailySchedule);
      const schedules = join(process.env.PASEO_HOME, "schedules");
      await mkdir(schedules, { recursive: true });
      await writeFile(join(schedules, "daily.json"), JSON.stringify(dailySchedule));
      const { workspace, opened: scheduledOpened } = await launch("scheduled", {
        labels: { "paseo.schedule-id": "daily", "paseo.schedule-run": "run" },
      });
      assert.match(workspace.title, /^Digest/);
      assert.equal(workspace.metadata["ask-inbox.scheduleTitle"], workspace.title);
      assert(scheduledOpened.tools.some(tool => tool.name === "set_schedule_outcome"));
      const scheduledChild = await launch("scheduled-child", {
        labels: { "paseo.schedule-id": "daily", "paseo.schedule-run": "run", "paseo.parent-agent-id": "scheduled" },
      });
      assert(!scheduledChild.opened.tools.some(tool => tool.name === "set_schedule_outcome"));
    } else if (plugin === "paseo-design-canvas") {
      assert(top.opened.tools.some(tool => tool.name === "design_read"));
      const recapture = await launch("recapture", {
        background: true, labels: { "design-canvas/living-recapture": "true" },
      });
      assert(recapture.opened.tools.some(tool => tool.name === "design_commit_recapture"));
      const refresh = await launch("refresh", {
        background: true, labels: { "design-canvas/living-refresh": "true" },
      });
      assert(refresh.opened.tools.some(tool => tool.name === "design_commit_refresh"));
      assert(!refresh.opened.tools.some(tool => tool.name === "design_create" || tool.name === "design_set_living"));
    }
  } finally {
    await stop();
  }
});
