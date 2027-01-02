import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentToolDefinition, PluginHookRequests, PluginServerContext } from "@getpaseo/plugin/server";
import { createSmartRouterServer } from "../index.server";
import { providerRuntimeMetaSchema } from "../shared/provider-family";
import { parseSmartRouterConfig } from "../shared/settings";

async function withHooks(run: (hooks: ReturnType<typeof sessionHooks>) => Promise<void>) {
  const home = await mkdtemp(join(tmpdir(), "router-session-"));
  const hooks = sessionHooks(home);
  try {
    await run(hooks);
  } finally {
    await hooks.dispose();
    await rm(home, { recursive: true, force: true });
  }
}

function sessionHooks(home: string) {
  type Handler = (payload: object, context: object) => Promise<unknown>;
  const handlers = new Map<string, Handler>();
  const config = parseSmartRouterConfig({
    policy: { antigravitySubagentWaitGuard: false },
    routes: [{ id: "build", name: "Build", candidates: [{ provider: "codex", model: "test-model" }] }],
  });
  const server = {
    registerSettings: () => ({
      read: async () => ({ status: "ready", values: config }),
      subscribe: () => () => {},
    }),
    registerProvider: () => () => {},
    registerUsageSource: () => () => {},
    handle: () => () => {},
    addHook(name: string, fn: Handler) {
      handlers.set(name, fn);
      return () => handlers.delete(name);
    },
    notifications: { send: async () => ({ status: "sent" }) },
  } as unknown as PluginServerContext;
  const dispose = createSmartRouterServer(server, {
    usageCacheDeps: {
      homeOverride: home,
      statePath: join(home, "state.json"),
      readProviderMeta: async () => [providerRuntimeMetaSchema.parse({
        id: "work", label: "Work", baseFamily: "codex", extendsProvider: "codex", isCustomProfile: true,
      })],
      probeUsage: async () => [{
        sourceId: "codex", status: "available", planLabel: "Pro", balances: [],
        windows: [{ id: "weekly", label: "Weekly", usedPct: 10, remainingPct: 90, resetsAt: null }],
      }],
    },
    agyScheduleHookDeps: { homeOverride: home, paseoHome: home, platform: "win32" },
  });
  const paseo = {
    agents: { list: async () => ({ entries: [] }), ref: () => ({ refresh: async () => null }) },
    providers: {
      refresh: async () => {},
      snapshot: async () => ({ providers: [{ provider: "codex", available: true }] }),
      list: async () => [],
    },
    usage: { list: async () => ({ reports: [] }) },
    workspaces: { ref: () => ({ refresh: async () => null }) },
  };
  return {
    dispose,
    async create(provider: string, extra = {}) {
      const request = {
        config: { provider, model: provider === "smart-router" ? "build" : "test-model", cwd: home },
        workspaceId: "work", metadata: { preserved: true }, ...extra,
      };
      return (await handlers.get("agent.create.before")!({ request }, { paseo }) ?? request) as PluginHookRequests["agent.create.before"];
    },
    async open(created: PluginHookRequests["agent.create.before"], extra = {}) {
      const request = {
        provider: created.config.provider, metadata: created.metadata, workspaceId: "work",
        cwd: home, agentId: "agent", background: false, purpose: "interactive", reason: "create",
        labels: {}, env: {}, tools: [], appendSystemPrompt: ["existing"],
        capabilities: { tools: true, disabledTools: [], appendSystemPrompt: true }, ...extra,
      };
      return (await handlers.get("agent.open.before")!({ request }, { paseo }) ?? request) as PluginHookRequests["agent.open.before"];
    },
  };
}

function hasBatch(session: { tools: AgentToolDefinition[] }) {
  return session.tools.some(tool => tool.name === "dispatch_batch");
}

test("direct, profile and routed Codex wait for settlement without changing legacy launches", () =>
  withHooks(async ({ create, open }) => {
    for (const provider of ["codex", "codex-alt", "work", "smart-router"]) {
      const created = await create(provider);
      expect(created.metadata).toMatchObject({ preserved: true, "smart-router.codexSubagentWaitGuard": { version: 1 } });
      const session = await open(created);
      expect(session.appendSystemPrompt).toHaveLength(3);
      expect(session.appendSystemPrompt![2]).toContain("dispatch_batch");
      expect(session.appendSystemPrompt![0]).toBe("existing");
      const guidance = session.appendSystemPrompt![1];
      expect(guidance).toContain("create_agent");
      expect(guidance).toContain("detached: false");
      expect(guidance).toContain("get_agent_activity");
      expect(guidance).not.toContain("schedule");
      const replay = await open(created, { ...session, reason: "refresh" });
      expect(replay.appendSystemPrompt).toEqual(session.appendSystemPrompt);
      expect(replay.tools.map(t => t.name)).toEqual(session.tools.map(t => t.name));
      if (provider === "work") {
        await withHooks(async cold => {
          const refreshed = await cold.open(created, { reason: "refresh" });
          expect(refreshed.appendSystemPrompt).toEqual(session.appendSystemPrompt);
        });
      }
      for (const capabilities of [{ appendSystemPrompt: false }, undefined]) {
        expect((await open(created, { capabilities })).appendSystemPrompt).toEqual(["existing"]);
      }
      const promptOnly = await open(created, { capabilities: { tools: false, appendSystemPrompt: true } });
      expect(promptOnly.appendSystemPrompt).toEqual(["existing", guidance]);
      expect(hasBatch(promptOnly)).toBe(false);
      expect((await open(created, { provider: "claude" })).appendSystemPrompt).toEqual(["existing", session.appendSystemPrompt![2]]);
      for (const reason of ["create", "refresh", "resume", "import"]) {
        const old = await open(created, { reason, metadata: {} });
        expect(old.appendSystemPrompt).toEqual(["existing"]);
        expect(old.tools.map(t => t.name)).toEqual(["switch_agent_provider", "get_cluster_routing_status"]);
      }
    }
  }));

test("batch exposure uses creation provenance and the definitive open-time identity", () =>
  withHooks(async ({ create, open }) => {
    const created = await create("codex");
    const top = await open(created);
    expect(hasBatch(top)).toBe(true);
    const resident = await create("codex", { metadata: { "personal-assistants.bot-id": "resident" } });
    expect(hasBatch(await open(resident))).toBe(true);
    const child = await open(created, { labels: { "paseo.parent-agent-id": "parent" } });
    expect(hasBatch(child)).toBe(false);
    expect(child.appendSystemPrompt).toHaveLength(2);
    for (const identity of [
      { background: true }, { internal: true }, { purpose: "history" },
      { labels: { "paseo-bots.helper": "true" } },
    ]) {
      const excluded = await open(created, identity);
      expect(hasBatch(excluded)).toBe(false);
      expect(excluded.appendSystemPrompt).toEqual(["existing"]);
    }
    for (const capabilities of [
      { tools: false }, { tools: true, disabledTools: ["dispatch_batch"] },
      { tools: true, disabledTools: ["list_agents"] },
    ]) {
      expect(hasBatch(await open(created, { capabilities }))).toBe(false);
    }
    for (const stamp of [true, { version: 2 }, { version: "1" }]) {
      const metadata = { "smart-router.dispatchBatch": stamp, "smart-router.codexSubagentWaitGuard": stamp };
      const unknown = await open(created, { metadata });
      expect(hasBatch(unknown)).toBe(false);
      expect(unknown.appendSystemPrompt).toEqual(["existing"]);
    }
    const helper = await create("codex", { metadata: { "personal-assistants.memory-extractor": true } });
    expect(helper.metadata).not.toHaveProperty("smart-router.dispatchBatch");
    expect(helper.metadata).not.toHaveProperty("smart-router.codexSubagentWaitGuard");
  }));

test("preflight stays local to the caller workspace and dispatch cannot borrow plugin authority", () =>
  withHooks(async ({ create, open }) => {
    const created = await create("smart-router");
    const session = await open(created);
    const tool = session.tools.find(t => t.name === "dispatch_batch")!;
    expect(tool).toBeDefined();
    const caller = {
      id: "agent", provider: "codex", workspaceId: "work", parentAgentId: null, background: false,
      metadata: created.metadata, labels: {}, status: "running",
    };
    let live = caller;
    let listError = false;
    let callerTimeout = false;
    let writes = 0;
    const recordWrite = () => { writes++; throw new Error("Unexpected write"); };
    const sibling = { ...caller, id: "sibling", metadata: { private: "secret".repeat(1_000) } };
    const paseo = {
      agents: {
        create: recordWrite,
        ref: () => ({
          refresh: async () => {
            if (callerTimeout) throw new Error("timeout");
            return { agent: live, project: null };
          },
        }),
        list: async () => {
          if (listError) throw new Error("timeout");
          const sample = [
            caller, sibling,
            { ...sibling, id: "old", archivedAt: new Date().toISOString() },
            { ...sibling, id: "foreign", workspaceId: "elsewhere" },
            { ...sibling, id: "hidden", background: true },
            { ...sibling, id: "helper", labels: { "paseo-bots.helper": "true" } },
            { ...sibling, id: "other", provider: "another" },
            { ...sibling, id: "inactive", status: "idle" },
            ...Array.from({ length: 80 }, (_, i) => ({ ...sibling, id: "測試".repeat(8) + i })),
          ];
          return { entries: sample.map(agent => ({ agent })) };
        },
      },
      workspaces: { create: recordWrite },
      hosts: {
        list: async () => ({
          self: { serverId: "self" },
          hosts: [{ serverId: "peer", enabled: true, status: "offline" }],
        }),
        client: recordWrite,
      },
      providers: { snapshot: async () => ({ providers: [{ provider: "codex", available: true }] }) },
    };
    const call = async (input: object) => tool.execute(tool.input.parse(input), {
      agent: caller, paseo, signal: new AbortController().signal,
    } as never);
    const preflight = () => call({ mode: "preflight", agentProvider: "codex" });
    const result = await preflight();
    expect(result.isError).not.toBe(true);
    expect(Buffer.byteLength(result.text!)).toBeLessThan(2_000);
    const snapshot = JSON.parse(result.text!);
    expect(snapshot.hosts[0]).toMatchObject({ serverId: "self", cpuCores: expect.any(Number) });
    expect(snapshot.hosts[1]).toMatchObject({ serverId: "peer", state: "offline" });
    expect(snapshot.routes).toContainEqual({ id: "build", provider: "codex", model: "test-model" });
    expect(snapshot.agents).toContainEqual({ id: "sibling", provider: "codex", status: "running" });
    expect(snapshot.truncated).toBe(true);
    expect(result.text).not.toMatch(/secret|foreign|hidden|helper|another|inactive|"old"/);

    const items = [
      { provider: "codex/model" },
      { provider: "claude/model", detached: true, serverId: "peer" },
      { provider: "codex/model", foreground: true },
      { provider: "codex/model", detached: false, unattended: false, serverId: "untrusted" },
    ];
    const dispatch = () => call({ mode: "dispatch", items });
    for (const invalid of [[], [...items, ...items, items[0]]]) {
      expect(tool.input.safeParse({ mode: "dispatch", items: invalid }).success).toBe(false);
    }
    const batches = await Promise.all([dispatch(), dispatch()]);
    for (const batch of batches) {
      expect(batch.isError).toBe(true);
      const outcomes = batch.structuredContent as { items: { error: string }[] };
      expect(outcomes.items).toHaveLength(items.length);
      expect(outcomes.items.map(item => item.error.includes("unattended"))).toEqual([true, true, false, true]);
      for (const item of outcomes.items) {
        expect(item).toMatchObject({ status: "rejected", error: expect.stringContaining("workspace.manage") });
        expect(item).not.toHaveProperty("agentId");
      }
    }
    expect(writes).toBe(0);
    live = { ...caller, workspaceId: "elsewhere" };
    expect((await preflight()).isError).toBe(true);
    live = { ...caller, labels: { "paseo.parent-agent-id": "new-parent" } };
    expect((await preflight()).isError).toBe(true);
    live = caller;
    callerTimeout = true;
    expect((await preflight()).isError).toBe(true);
    callerTimeout = false;
    const basic = JSON.parse((await call({ mode: "preflight" })).text!);
    expect(basic).not.toHaveProperty("agents");
    expect(basic.hosts).toHaveLength(2);
    listError = true;
    expect(JSON.parse((await preflight()).text!).agents).toBeNull();
    listError = false;
    expect(JSON.parse((await preflight()).text!).agents.length).toBeGreaterThan(0);
    expect(writes).toBe(0);
  }));
