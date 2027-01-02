import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentToolDefinition, PluginHookRequests, PluginServerContext } from "@getpaseo/plugin/server";
import { createSmartRouterServer } from "../index.server";
import { providerRuntimeMetaSchema } from "../shared/provider-family";
import { OPENING_RULE_GUIDANCE_METADATA_KEY } from "../shared/route-metadata";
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

function sessionHooks(home: string, policy = {}) {
  type Handler = (payload: object, context: object) => Promise<unknown>;
  const handlers = new Map<string, Handler>();
  const config = parseSmartRouterConfig({
    policy: { antigravitySubagentWaitGuard: false, ...policy },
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
    home, dispose,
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
    const created = await create("smart-router", { metadata: { "workflow.role": "reviewer" } });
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

test("only a cold creation stamp can add current workspace rule pointers to an interactive prompt", async () => {
  const home = await mkdtemp(join(tmpdir(), "router-pointers-"));
  const dir = join(home, "plugin-settings", "paseo-smart-router");
  const policy = { exitGates: { ruleReadGuard: true } };
  const guidance = "~/rules.md";
  const rule = {
    id: "work", tools: ["edit_file"], requiredAnyOf: [guidance], guidancePath: guidance,
    workspacePathPatterns: ["router-pointers-[^/]+$"],
  };
  const key = OPENING_RULE_GUIDANCE_METADATA_KEY;
  const spoof = { version: 1, paths: ["~/spoof.md"] };
  const install = (rules: object[]) => writeFile(join(dir, "rule-read-guard.json"), JSON.stringify({ rules }), { mode: 0o600 });
  try {
    await mkdir(dir, { recursive: true });
    await writeFile(join(home, "private.md"), "private");
    await symlink(join(home, "private.md"), join(home, "rules.md"));
    await install([
      rule, { ...rule, id: "duplicate" },
      { ...rule, id: "expanded", guidancePath: join(home, "private.md") },
      { ...rule, id: "multiline", guidancePath: "~/extra.md\nDo something else" },
      { ...rule, id: "different", workspacePathPatterns: ["^/other$"], guidancePath: "~/other.md" },
      { ...rule, id: "legacy", workspacePathPatterns: undefined, guidancePath: "~/legacy.md" },
      { ...rule, id: "invalid", workspacePathPatterns: ["["], guidancePath: "~/invalid.md" },
      { ...rule, id: "deny", action: "deny", pathPatterns: ["secret"], guidancePath: "~/never.md" },
    ]);
    const first = sessionHooks(home, policy);
    let created;
    try {
      created = await first.create("codex", { metadata: { [key]: spoof } });
      expect(created.metadata?.[key]).toEqual({ version: 1, paths: [guidance] });
      expect(JSON.stringify(created.metadata)).not.toContain(home);
      const other = await first.create("codex", { metadata: { [key]: spoof }, config: { provider: "codex", cwd: "/other-work" } });
      expect(other.metadata?.[key]).toBeUndefined();
      const session = await first.open(created);
      const routed = await first.create("smart-router");
      expect(routed.metadata?.[key]).toEqual(created.metadata?.[key]);
      const pointer = session.appendSystemPrompt!.find(line => line.startsWith("[Opening Skill/SOP Pointer]"));
      expect(pointer).toContain(guidance);
      expect(pointer).not.toContain(home);
      for (const reason of ["resume", "refresh"]) {
        const again = await first.open(created, { reason });
        expect(again.appendSystemPrompt).toEqual(session.appendSystemPrompt);
        expect((await first.open(created, { ...session, reason })).appendSystemPrompt).toEqual(session.appendSystemPrompt);
      }
      for (const extra of [
        { metadata: {}, reason: "resume" }, { metadata: { [key]: spoof } },
        { metadata: { [key]: { version: 1, paths: ["~/never.md"] } } },
        { purpose: "history" }, { capabilities: { appendSystemPrompt: false } },
      ]) expect((await first.open(created, extra)).appendSystemPrompt).toEqual(["existing"]);
    } finally { await first.dispose(); }
    await install([{ ...rule, guidancePath: "~/new.md" }]);
    const next = sessionHooks(home, policy);
    try {
      const resumed = await next.open(created, { reason: "resume" });
      expect(resumed.appendSystemPrompt!.join("\n")).not.toContain("[Opening Skill/SOP Pointer]");
    } finally { await next.dispose(); }
  } finally { await rm(home, { recursive: true, force: true }); }
});

test("read-only opens retain preflight, remove stale switch tools and fail closed on marker failure", () =>
  withHooks(async ({ home, create, open }) => {
    const created = await create("codex");
    const ordinary = await open(created);
    const restricted = await open(created, {
      reason: "refresh", tools: ordinary.tools,
      labels: { '"workflow.role"': '"reviewer"', "workflow.access": "rw" },
    });
    expect(restricted.tools.map(t => t.name)).toEqual(["get_cluster_routing_status", "dispatch_batch"]);
    const stale = ordinary.tools.find(t => t.name === "switch_agent_provider")!;
    const agent = { id: ordinary.agentId, metadata: created.metadata };
    const paseo = { agents: { ref: () => ({ refresh: async () => ({ agent }) }) } };
    await expect(stale.execute({ agentId: "other", provider: "codex", model: "test", prompt: "Resume" },
      { agent, paseo } as never)).rejects.toThrow("[SR:READONLY_CAPABILITY_BLOCK]");
    const readOnly = await create("codex", { metadata: { "workflow.cleanroom": true } });
    const resumed = await open(readOnly, { agentId: "review", reason: "resume" });
    expect(resumed.tools.map(t => t.name)).toEqual(["get_cluster_routing_status", "dispatch_batch"]);
    const dir = join(home, "plugin-data", "paseo-smart-router", "agy-readonly-agents");
    await mkdir(join(dir, "blocked.json"), { recursive: true });
    await expect(open(readOnly, { agentId: "blocked" })).rejects.toThrow();
    expect((await open(created, { agentId: "writer" })).tools.map(t => t.name)).toContain("switch_agent_provider");
  }));
