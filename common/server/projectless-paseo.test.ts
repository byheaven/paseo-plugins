import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentToolDefinition, PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import {
  PROJECTLESS_CLIENT_CAPABILITIES,
  ProjectlessPaseoBridge,
  isLivePluginWorkerRuntime,
  resolveLocalOwnerSocket,
  wrapPluginServerForProjectless,
  type ProjectlessApiConnection,
} from "./projectless-paseo";

type ServerPaseo = PluginHandlerContext["paseo"];

function parseSocketTarget(endpoint: string) {
  if (endpoint.startsWith("/") || endpoint.startsWith("unix://")) {
    return { kind: "socket", socketPath: endpoint.replace(/^unix:\/\//, "") };
  }
  return { kind: "tcp" };
}

test("isLivePluginWorkerRuntime stays disabled under bun test", () => {
  expect(isLivePluginWorkerRuntime()).toBe(false);
  expect(PROJECTLESS_CLIENT_CAPABILITIES).toEqual({
    projectless_workspaces: true,
    workspace_archive_warnings: true,
  });
});

test("resolveLocalOwnerSocket accepts only live local IPC sockets and rejects loopback or stale workers", async () => {
  const home = await mkdtemp(join(tmpdir(), "projectless-socket-"));
  try {
    const sock = join(home, "owner.sock");
    const write = (name: string, val: unknown) => writeFile(join(home, name), JSON.stringify(val));

    await write("paseo.pid", { pid: process.pid, serverId: "srv-1", ownerEndpoint: sock });
    expect(await resolveLocalOwnerSocket(home, parseSocketTarget)).toEqual({
      kind: "socket",
      endpoint: sock,
      serverId: "srv-1",
    });

    // Reject TCP/loopback and SSH endpoints.
    await write("paseo.pid", { pid: process.pid, serverId: "srv-1", ownerEndpoint: "127.0.0.1:6767" });
    await expect(resolveLocalOwnerSocket(home, parseSocketTarget)).rejects.toThrow("local IPC socket");

    // Pre-v0.21.4 listen-only lock with no worker sidecar classifies as legacy_no_ipc.
    await write("paseo.pid", { pid: process.pid, serverId: "srv-1", listen: "127.0.0.1:6767" });
    expect(await resolveLocalOwnerSocket(home, parseSocketTarget)).toEqual({
      kind: "legacy_no_ipc",
      serverId: "srv-1",
    });

    // Accept verified worker sidecar socket when supervisorPid and serverId match; reject mismatched sidecar.
    await write("worker-owner-endpoint.json", {
      pid: process.pid,
      supervisorPid: process.pid + 999,
      serverId: "srv-1",
      ownerEndpoint: sock,
    });
    await expect(resolveLocalOwnerSocket(home, parseSocketTarget)).rejects.toThrow("socket unavailable");

    await write("worker-owner-endpoint.json", {
      pid: process.pid,
      supervisorPid: process.pid,
      serverId: "srv-1",
      ownerEndpoint: sock,
    });
    expect(await resolveLocalOwnerSocket(home, parseSocketTarget)).toEqual({
      kind: "socket",
      endpoint: sock,
      serverId: "srv-1",
    });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("bridge routes reads, handles, subscriptions, and agent tools through projectless API without silent legacy fallback", async () => {
  const agentEvents: unknown[] = [];
  const emitted: Array<(e: unknown) => void> = [];
  let closedCount = 0;
  let hostListCalled = 0;
  let bridgedListCalled = 0;

  const projectlessAgent = { id: "a-null", workspaceId: "wks-null", provider: "claude", status: "running" };
  let storedCurrent: typeof projectlessAgent | null = null;

  const bridgedApi = {
    agents: {
      list: async () => {
        bridgedListCalled += 1;
        return { entries: [{ agent: projectlessAgent, project: null }], pageInfo: { hasMore: false } };
      },
      ref: (id: string) => ({
        id,
        current: () => storedCurrent,
        refresh: async () => {
          storedCurrent = projectlessAgent;
          return { agent: projectlessAgent, project: null };
        },
        setMetadata: async () => {},
      }),
      subscribe: (handler: (e: unknown) => void) => {
        emitted.push(handler);
        return () => {};
      },
    },
    workspaces: {
      list: async () => ({ entries: [{ id: "wks-null", projectId: null }], pageInfo: { hasMore: false } }),
      ref: (id: string) => ({ id, refresh: async () => ({ id, projectId: null }) }),
      subscribe: () => () => {},
    },
    hosts: {
      list: async () => ({ self: { serverId: "srv-1", label: "M4" }, hosts: [] }),
    },
    terminals: {
      list: async () => ({ entries: [] }),
      ref: (id: string) => ({ id, write: async () => {} }),
    },
  } as unknown as ServerPaseo;

  const hostPaseo = {
    agents: {
      list: async () => {
        hostListCalled += 1;
        return { entries: [], pageInfo: { hasMore: false } };
      },
      ref: (id: string) => ({ id, refresh: async () => null }),
    },
    hosts: {
      list: async () => ({ self: { serverId: "srv-1", label: "M4" }, hosts: [] }),
    },
  } as unknown as ServerPaseo;

  let resolveConnect!: (conn: ProjectlessApiConnection) => void;
  const connectDeferred = new Promise<ProjectlessApiConnection>((r) => {
    resolveConnect = r;
  });

  const hooks = new Map<string, (...args: unknown[]) => unknown>();
  const rpcs = new Map<string, (...args: unknown[]) => unknown>();
  const rawServer = {
    addHook(name: string, fn: (...args: unknown[]) => unknown) {
      hooks.set(name, fn);
      return () => {};
    },
    handle(contract: { name: string }, fn: (...args: unknown[]) => unknown) {
      rpcs.set(contract.name, fn);
    },
  } as unknown as PluginServerContext;

  const { server, dispose } = wrapPluginServerForProjectless(rawServer, {
    pluginId: "test-plugin",
    enabled: true,
    resolveTarget: async () => ({ endpoint: "/tmp/test.sock", serverId: "srv-1" }),
    connectApi: async () => connectDeferred,
  });

  const toolCalls: Array<unknown> = [];
  const sharedTool: AgentToolDefinition = {
    name: "ask_user_async",
    title: "Ask",
    description: "Ask",
    input: {} as AgentToolDefinition["input"],
    async execute(_input, ctx) {
      const snap = await ctx.paseo.agents.ref("a-null").refresh();
      toolCalls.push(snap);
      return { text: "ok" };
    },
  };

  server.addHook("agent.open.before", async ({ request }) => ({
    ...request,
    tools: [...request.tools, sharedTool],
  }));

  let sawListCount = 0;
  let sawCurrentAfterRefresh: unknown = null;
  let unsubAgentEvents: (() => void) | null = null;
  server.handle({ name: "probe" } as never, async (_input, { paseo }) => {
    unsubAgentEvents = paseo.agents.subscribe((ev) => agentEvents.push(ev));
    const list = await paseo.agents.list({});
    sawListCount = list.entries.length;
    const handle = paseo.agents.ref("a-null");
    await handle.refresh();
    sawCurrentAfterRefresh = handle.current();
    return { ok: true };
  });

  // Trigger RPC before connect finishes to verify deferred proxy + subscription handoff.
  const rpcPromise = rpcs.get("probe")!({}, { paseo: hostPaseo });
  resolveConnect({
    api: bridgedApi,
    serverId: "srv-1",
    supportsProjectless: true,
    close: async () => {
      closedCount += 1;
    },
  });
  await rpcPromise;

  expect(sawListCount).toBe(1);
  expect(sawCurrentAfterRefresh).toEqual(projectlessAgent);
  expect(bridgedListCalled).toBe(1);
  expect(hostListCalled).toBe(0);

  // Verify subscription listener received events from the unified bridged API and stops on unsub.
  for (const fn of emitted) fn({ kind: "upsert", agent: projectlessAgent });
  expect(agentEvents).toHaveLength(1);
  unsubAgentEvents?.();
  for (const fn of emitted) fn({ kind: "upsert", agent: projectlessAgent });
  expect(agentEvents).toHaveLength(1);

  // Verify agent.open.before wraps tool.execute with bridged paseo and caches per tool instance.
  const openRes1 = (await hooks.get("agent.open.before")!({ request: { tools: [] } }, { paseo: hostPaseo })) as {
    tools: AgentToolDefinition[];
  };
  const openRes2 = (await hooks.get("agent.open.before")!({ request: { tools: [] } }, { paseo: hostPaseo })) as {
    tools: AgentToolDefinition[];
  };
  expect(openRes1.tools[0]).toBe(openRes2.tools[0]);
  await openRes1.tools[0]!.execute({}, { agent: { id: "a-null" }, paseo: hostPaseo } as never);
  expect(toolCalls).toEqual([{ agent: projectlessAgent, project: null }]);

  await dispose();
  expect(closedCount).toBe(1);
});

test("bridge propagates connection errors instead of silently returning filtered legacy host data", async () => {
  let hostListCalls = 0;
  const hostPaseo = {
    agents: {
      list: async () => {
        hostListCalls += 1;
        return { entries: [], pageInfo: { hasMore: false } };
      },
    },
    hosts: { list: async () => ({ self: { serverId: "srv-1", label: "M4" }, hosts: [] }) },
  } as unknown as ServerPaseo;

  const bridge = new ProjectlessPaseoBridge({
    pluginId: "test-plugin",
    enabled: true,
    resolveTarget: async () => ({ endpoint: "/tmp/missing.sock", serverId: "srv-1" }),
    connectApi: async () => {
      throw new Error("ECONNREFUSED");
    },
  });

  const wrapped = bridge.getPaseo(hostPaseo);
  await expect(wrapped.agents.list({})).rejects.toThrow("ECONNREFUSED");
  expect(hostListCalls).toBe(0);
  await bridge.dispose();
});

test("bridge cleanly disables itself on pre-v0.22 daemons lacking projectlessWorkspaces feature", async () => {
  let hostListCalls = 0;
  const hostPaseo = {
    agents: {
      list: async () => {
        hostListCalls += 1;
        return { entries: [], pageInfo: { hasMore: false } };
      },
    },
    hosts: { list: async () => ({ self: { serverId: "srv-old", label: "Old" }, hosts: [] }) },
  } as unknown as ServerPaseo;

  let closed = 0;
  const bridge = new ProjectlessPaseoBridge({
    pluginId: "test-plugin",
    enabled: true,
    resolveTarget: async () => ({ endpoint: "/tmp/old.sock", serverId: "srv-old" }),
    connectApi: async () => ({
      api: null as unknown as ServerPaseo,
      serverId: "srv-old",
      supportsProjectless: false,
      close: async () => {
        closed += 1;
      },
    }),
  });

  const wrapped = bridge.getPaseo(hostPaseo);
  await wrapped.agents.list({});
  expect(hostListCalls).toBe(1);
  expect(bridge.isEnabled()).toBe(false);
  expect(bridge.getPaseo(hostPaseo)).toBe(hostPaseo);
  expect(closed).toBe(1);
});

test("bridge enforces host serverId even after warmup, degrades legacy_no_ipc cleanly, and keeps concurrent handle & sub-subscribe coherent", async () => {
  // 1. Warmup before hook still rejects mismatched host serverId.
  let closed = 0;
  const mismatchBridge = new ProjectlessPaseoBridge({
    pluginId: "test-plugin",
    enabled: true,
    resolveTarget: async () => ({ kind: "socket", endpoint: "/tmp/b.sock", serverId: "owner-B" }),
    connectApi: async () => ({
      api: { agents: { list: async () => ({ entries: [] }) } } as unknown as ServerPaseo,
      serverId: "owner-B",
      supportsProjectless: true,
      close: async () => {
        closed += 1;
      },
    }),
  });
  mismatchBridge.warmup();
  await new Promise((r) => setTimeout(r, 10));
  const pluginAPaseo = {
    hosts: { list: async () => ({ self: { serverId: "plugin-A" }, hosts: [] }) },
  } as unknown as ServerPaseo;
  await expect(mismatchBridge.getPaseo(pluginAPaseo).agents.list({})).rejects.toThrow("serverId mismatch");
  expect(closed).toBe(1);

  // 2. Pre-v0.21.4 legacy_no_ipc degrades cleanly to hostPaseo.
  let legacyCalls = 0;
  const legacyHost = {
    hosts: { list: async () => ({ self: { serverId: "srv-legacy" }, hosts: [] }) },
    agents: {
      list: async () => {
        legacyCalls += 1;
        return { entries: [] };
      },
    },
  } as unknown as ServerPaseo;
  const legacyBridge = new ProjectlessPaseoBridge({
    pluginId: "test-plugin",
    enabled: true,
    resolveTarget: async () => ({ kind: "legacy_no_ipc", serverId: "srv-legacy" }),
  });
  await legacyBridge.getPaseo(legacyHost).agents.list({});
  expect(legacyCalls).toBe(1);
  expect(legacyBridge.isEnabled()).toBe(false);

  // 3. Concurrent refresh + queue.list share one handle and timeline.subscribe returns sync unsub + ready.
  let refCreates = 0;
  let timelineUnsubbed = false;
  const concurrentBridge = new ProjectlessPaseoBridge({
    pluginId: "test-plugin",
    enabled: true,
    resolveTarget: async () => ({ kind: "socket", endpoint: "/tmp/c.sock", serverId: "srv-c" }),
    connectApi: async () => ({
      api: {
        agents: {
          ref: (id: string) => {
            refCreates += 1;
            let state: { id: string; status: string } | null = null;
            return {
              id,
              current: () => state,
              refresh: async () => {
                state = { id, status: "running" };
                return { agent: state, project: null };
              },
              queue: { list: async () => ({ items: [] }) },
              timeline: {
                subscribe: () => {
                  const stop = (() => {
                    timelineUnsubbed = true;
                  }) as (() => void) & { ready: Promise<void>; subscriptionId: string | null };
                  stop.ready = Promise.resolve();
                  stop.subscriptionId = "sub-1";
                  return stop;
                },
              },
            };
          },
        },
      } as unknown as ServerPaseo,
      serverId: "srv-c",
      supportsProjectless: true,
      close: async () => {},
    }),
  });
  const hostC = {
    hosts: { list: async () => ({ self: { serverId: "srv-c" }, hosts: [] }) },
  } as unknown as ServerPaseo;
  const handle = concurrentBridge.getPaseo(hostC).agents.ref("a-1");
  await Promise.all([handle.refresh(), handle.queue.list()]);
  expect(refCreates).toBe(1);
  expect(handle.current()).toEqual({ id: "a-1", status: "running" });
  const sub = handle.timeline.subscribe(() => {});
  expect(typeof sub).toBe("function");
  await sub.ready;
  expect(sub.subscriptionId).toBe("sub-1");
  sub();
  expect(timelineUnsubbed).toBe(true);
  await concurrentBridge.dispose();
});

test("bridge survives Paseo >=0.22.5 caller-scoped context.paseo disposal via persistent server.paseo", async () => {
  const projectlessAgent = { id: "a-0225", workspaceId: "wks-null", provider: "claude", status: "running" };
  let persistentListCalls = 0;
  const persistentServerPaseo = {
    hosts: {
      list: async () => {
        persistentListCalls += 1;
        return { self: { serverId: "srv-0225", label: "M4" }, hosts: [] };
      },
    },
  } as unknown as ServerPaseo;

  const rpcs = new Map<string, (...args: unknown[]) => unknown>();
  const rawServer = {
    paseo: persistentServerPaseo,
    handle(contract: { name: string }, fn: (...args: unknown[]) => unknown) {
      rpcs.set(contract.name, fn);
    },
    addHook() {
      return () => {};
    },
  } as unknown as PluginServerContext;

  let resolveConnect!: (conn: ProjectlessApiConnection) => void;
  const connectDeferred = new Promise<ProjectlessApiConnection>((r) => {
    resolveConnect = r;
  });

  const { server, dispose } = wrapPluginServerForProjectless(rawServer, {
    pluginId: "test-0225",
    enabled: true,
    resolveTarget: async () => ({ kind: "socket", endpoint: "/tmp/0225.sock", serverId: "srv-0225" }),
    connectApi: async () => connectDeferred,
  });

  let backgroundWork!: Promise<unknown>;
  server.handle({ name: "start-recovery" } as never, async (_input, { paseo }) => {
    // Launch background work that runs AFTER this handler returns and caller-scoped ctx.paseo closes.
    backgroundWork = (async () => {
      await new Promise((r) => setTimeout(r, 15));
      return paseo.agents.list({});
    })();
    return {};
  });

  // Caller-scoped ctx.paseo immediately becomes closed once the handler returns.
  let scopeClosed = false;
  const callerScopedPaseo = {
    hosts: {
      list: async () => {
        if (scopeClosed) {
          throw new Error("Caller-scoped context.paseo cannot be used after its handler returned");
        }
        return { self: { serverId: "srv-0225", label: "M4" }, hosts: [] };
      },
    },
  } as unknown as ServerPaseo;

  await rpcs.get("start-recovery")!({}, { paseo: callerScopedPaseo });
  scopeClosed = true;

  resolveConnect({
    api: {
      agents: {
        list: async () => ({ entries: [{ agent: projectlessAgent, project: null }], pageInfo: { hasMore: false } }),
      },
    } as unknown as ServerPaseo,
    serverId: "srv-0225",
    supportsProjectless: true,
    close: async () => {},
  });

  const listResult = (await backgroundWork) as { entries: Array<{ agent: { id: string } }> };
  expect(listResult.entries.map((e) => e.agent.id)).toEqual(["a-0225"]);
  expect(persistentListCalls).toBeGreaterThanOrEqual(1);
  await dispose();
});
