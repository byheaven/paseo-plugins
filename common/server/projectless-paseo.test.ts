import { expect, jest, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentToolDefinition, PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import {
  OWNER_DAEMON_PERMISSIONS,
  PROJECTLESS_CLIENT_CAPABILITIES,
  ProjectlessPaseoBridge,
  hasOwnerGradeAccount,
  isLivePluginWorkerRuntime,
  resolveLocalOwnerSocket,
  wrapPluginServerForProjectless,
  type ProjectlessApiConnection,
} from "./projectless-paseo";

type ServerPaseo = PluginHandlerContext["paseo"];

const OWNER_ACCOUNT = {
  id: "owner",
  service: false,
  label: "Owner",
  permissions: [...OWNER_DAEMON_PERMISSIONS],
  metadata: {},
} as const;

const COLLABORATOR_ACCOUNT = {
  id: "acct_collab",
  service: false,
  label: "Collaborator",
  permissions: ["daemon.read", "workspace.read", "workspace.write"] as const,
  metadata: {},
} as const;

function parseSocketTarget(endpoint: string) {
  if (endpoint.startsWith("/") || endpoint.startsWith("unix://")) {
    return { kind: "socket", socketPath: endpoint.replace(/^unix:\/\//, "") };
  }
  return { kind: "tcp" };
}

test("isLivePluginWorkerRuntime stays disabled under bun test and owner permission check is strict", () => {
  expect(isLivePluginWorkerRuntime()).toBe(false);
  expect(PROJECTLESS_CLIENT_CAPABILITIES).toEqual({
    projectless_workspaces: true,
    workspace_archive_warnings: true,
  });
  expect(hasOwnerGradeAccount(OWNER_ACCOUNT)).toBe(true);
  expect(hasOwnerGradeAccount(COLLABORATOR_ACCOUNT)).toBe(false);
  expect(hasOwnerGradeAccount(undefined)).toBe(false);
  expect(
    hasOwnerGradeAccount({
      ...OWNER_ACCOUNT,
      permissions: OWNER_DAEMON_PERMISSIONS.filter((p) => p !== "access.manage"),
    }),
  ).toBe(false);
});

test("resolveLocalOwnerSocket accepts only live local IPC sockets and rejects loopback or stale workers", async () => {
  const home = await mkdtemp(join(tmpdir(), "projectless-socket-"));
  try {
    const sock = join(home, "owner.sock");
    const write = (name: string, val: unknown) => writeFile(join(home, name), JSON.stringify(val));

    await write("paseo.pid", { pid: process.pid, serverId: "srv-1", ownerEndpoint: sock });
    expect(await resolveLocalOwnerSocket(home, parseSocketTarget)).toEqual({
      endpoint: sock,
      serverId: "srv-1",
    });

    // Reject TCP/loopback and SSH endpoints.
    await write("paseo.pid", { pid: process.pid, serverId: "srv-1", ownerEndpoint: "127.0.0.1:6767" });
    await expect(resolveLocalOwnerSocket(home, parseSocketTarget)).rejects.toThrow("local IPC socket");

    // Paseo >=0.22.5 requires a local IPC socket; listen-only locks are rejected (no legacy fallback).
    await write("paseo.pid", { pid: process.pid, serverId: "srv-1", listen: "127.0.0.1:6767" });
    await expect(resolveLocalOwnerSocket(home, parseSocketTarget)).rejects.toThrow("socket unavailable");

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
      endpoint: sock,
      serverId: "srv-1",
    });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("server.handle preserves caller-scoped ctx.paseo by default and resolveOwnerPaseo never escalates non-owners", async () => {
  const projectlessAgent = { id: "a-null", workspaceId: "wks-null", provider: "claude", status: "running" };
  let ownerBridgeCalls = 0;
  let callerScopedCalls = 0;
  let rawHostsListCalls = 0;
  let rawUsageCalls = 0;
  let rawAccessCalls = 0;

  const bridgedApi = {
    agents: {
      list: async () => {
        ownerBridgeCalls += 1;
        return { entries: [{ agent: projectlessAgent, project: null }], pageInfo: { hasMore: false } };
      },
      ref: (id: string) => ({
        id,
        refresh: async () => {
          ownerBridgeCalls += 1;
          return { agent: projectlessAgent, project: null };
        },
      }),
      subscribe: () => () => {},
    },
    workspaces: {
      list: async () => ({ entries: [{ id: "wks-null", projectId: null }], pageInfo: { hasMore: false } }),
      ref: (id: string) => ({ id, refresh: async () => ({ id, projectId: null }) }),
      subscribe: () => () => {},
    },
    hosts: { list: async () => ({ self: { serverId: "srv-1", label: "M4" }, hosts: [] }) },
    usage: { list: async () => { throw new Error("usage must not route via IPC bridge"); } },
    access: { status: async () => { throw new Error("access must not route via IPC bridge"); } },
    authentication: { list: async () => { throw new Error("authentication must not route via IPC bridge"); } },
  } as unknown as ServerPaseo;

  const rawPersistentPaseo = {
    hosts: {
      list: async () => {
        rawHostsListCalls += 1;
        return { self: { serverId: "srv-1", label: "M4" }, hosts: [] };
      },
    },
    usage: {
      list: async () => {
        rawUsageCalls += 1;
        return { reports: [] };
      },
    },
    access: {
      status: async () => {
        rawAccessCalls += 1;
        return { policy: { mode: "open" } };
      },
    },
  } as unknown as ServerPaseo;

  const callerScopedPaseo = {
    agents: {
      list: async () => {
        callerScopedCalls += 1;
        return { entries: [], pageInfo: { hasMore: false } };
      },
      ref: (id: string) => ({
        id,
        refresh: async () => {
          callerScopedCalls += 1;
          return null;
        },
      }),
    },
  } as unknown as ServerPaseo;

  const rpcs = new Map<string, (...args: unknown[]) => unknown>();
  const rawServer = {
    host: { id: "srv-1", label: "M4" },
    dataDir: "/tmp/plugin-data",
    paseo: rawPersistentPaseo,
    handle(contract: { name: string }, fn: (...args: unknown[]) => unknown) {
      rpcs.set(contract.name, fn);
    },
    addHook() {
      return () => {};
    },
  } as unknown as PluginServerContext;

  const { server, resolveOwnerPaseo, dispose } = wrapPluginServerForProjectless(rawServer, {
    pluginId: "test-plugin",
    enabled: true,
    resolveTarget: async () => ({ endpoint: "/tmp/test.sock", serverId: "srv-1" }),
    connectApi: async () => ({
      api: bridgedApi,
      serverId: "srv-1",
      close: async () => {},
    }),
  });

  // 1. Default server.handle passes caller-scoped ctx.paseo untouched (e.g. readLinkedFileRpc).
  server.handle({ name: "default-rpc" } as never, async (_input, ctx) => {
    const res = await ctx.paseo.agents.list({});
    return { count: res.entries.length };
  });

  // 2. Explicit owner-projectless RPC uses resolveOwnerPaseo(ctx): owner gets bridge, collaborator stays caller-scoped.
  server.handle({ name: "owner-opt-in" } as never, async (_input, ctx) => {
    const api = resolveOwnerPaseo(ctx);
    const res = await api.agents.ref("a-null").refresh();
    return { found: res !== null };
  });

  // Default RPC never touches owner bridge even for owner account.
  expect(await rpcs.get("default-rpc")!({}, { paseo: callerScopedPaseo, account: OWNER_ACCOUNT })).toEqual({
    count: 0,
  });
  expect(callerScopedCalls).toBe(1);
  expect(ownerBridgeCalls).toBe(0);

  // Collaborator on opt-in RPC MUST stay on caller-scoped paseo (zero escalation even when null).
  expect(await rpcs.get("owner-opt-in")!({}, { paseo: callerScopedPaseo, account: COLLABORATOR_ACCOUNT })).toEqual({
    found: false,
  });
  expect(callerScopedCalls).toBe(2);
  expect(ownerBridgeCalls).toBe(0);

  // Missing account fails closed to caller-scoped paseo.
  expect(await rpcs.get("owner-opt-in")!({}, { paseo: callerScopedPaseo })).toEqual({
    found: false,
  });
  expect(callerScopedCalls).toBe(3);
  expect(ownerBridgeCalls).toBe(0);

  // Agent/schedule origins and scoped sessionMetadata never escalate even with full permissions.
  expect(
    await rpcs.get("owner-opt-in")!(
      {},
      { paseo: callerScopedPaseo, account: OWNER_ACCOUNT, origin: { agentId: "ag-1" } },
    ),
  ).toEqual({ found: false });
  expect(
    await rpcs.get("owner-opt-in")!(
      {},
      { paseo: callerScopedPaseo, account: OWNER_ACCOUNT, origin: { sessionMetadata: { scope: { projectIds: ["p1"] } } } },
    ),
  ).toEqual({ found: false });
  expect(callerScopedCalls).toBe(5);
  expect(ownerBridgeCalls).toBe(0);

  // Owner-grade account on opt-in RPC receives bridged projectless agent.
  expect(await rpcs.get("owner-opt-in")!({}, { paseo: callerScopedPaseo, account: OWNER_ACCOUNT })).toEqual({
    found: true,
  });
  expect(ownerBridgeCalls).toBe(1);

  // Identity came synchronously from rawServer.host.id — zero async hosts.list() probe!
  expect(rawHostsListCalls).toBe(0);

  // Non-projectless domains (usage, access) stay on rawServer.paseo and never route over IPC owner bridge.
  await server.paseo.usage.list({});
  await server.paseo.access.status();
  expect(rawUsageCalls).toBe(1);
  expect(rawAccessCalls).toBe(1);

  await dispose();
});

test("deferred proxy supports timeline.pages() as AsyncIterable, observeEvents(), subscriptions, and agent.open.before tools", async () => {
  const agentEvents: unknown[] = [];
  const observedEvents: unknown[] = [];
  const firstEvent = Promise.withResolvers<void>();
  const emitted: Array<(e: unknown) => void> = [];
  let observeReleased = false;
  let closedCount = 0;

  const projectlessAgent = { id: "a-null", workspaceId: "wks-null", provider: "claude", status: "running" };
  let storedCurrent: typeof projectlessAgent | null = null;
  let refCreates = 0;

  const bridgedApi = {
    agents: {
      list: async () => ({ entries: [{ agent: projectlessAgent, project: null }], pageInfo: { hasMore: false } }),
      ref: (id: string) => {
        refCreates += 1;
        return {
          id,
          current: () => storedCurrent,
          refresh: async () => {
            storedCurrent = projectlessAgent;
            return { agent: projectlessAgent, project: null };
          },
          queue: { list: async () => ({ items: [] }) },
          timeline: {
            async *pages() {
              yield { entries: [{ seqStart: 1 }], epoch: "e1", hasOlder: true };
              yield { entries: [{ seqStart: 0 }], epoch: "e1", hasOlder: false };
            },
            subscribe: () => {
              const stop = (() => {}) as (() => void) & { ready: Promise<void>; subscriptionId: string | null };
              stop.ready = Promise.resolve();
              stop.subscriptionId = "sub-1";
              return stop;
            },
          },
        };
      },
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
    observeEvents: (_events: string[]) => {
      const listeners = new Set<(msg: unknown) => void>();
      queueMicrotask(() => {
        for (const l of listeners) {
          l({ type: "agent_permission_request", payload: { agentId: "a-null", request: { id: "req-1" } } });
        }
      });
      return {
        ready: Promise.resolve({}),
        subscribe: (obs: { update?: (msg: unknown) => void }) => {
          if (obs.update) listeners.add(obs.update);
          return () => {
            if (obs.update) listeners.delete(obs.update);
          };
        },
        release: async () => {
          observeReleased = true;
          listeners.clear();
        },
      };
    },
  } as unknown as ServerPaseo;

  let resolveConnect!: (conn: ProjectlessApiConnection) => void;
  const connectDeferred = new Promise<ProjectlessApiConnection>((r) => {
    resolveConnect = r;
  });

  const hooks = new Map<string, (...args: unknown[]) => unknown>();
  const rawPersistentPaseo = {
    hosts: { list: async () => ({ self: { serverId: "srv-1", label: "M4" }, hosts: [] }) },
  } as unknown as ServerPaseo;
  const rawServer = {
    host: { id: "srv-1", label: "M4" },
    dataDir: "/tmp/plugin-data",
    paseo: rawPersistentPaseo,
    addHook(name: string, fn: (...args: unknown[]) => unknown) {
      hooks.set(name, fn);
      return () => {};
    },
    handle() {},
  } as unknown as PluginServerContext;

  const { server, dispose } = wrapPluginServerForProjectless(rawServer, {
    pluginId: "test-plugin",
    enabled: true,
    resolveTarget: async () => ({ endpoint: "/tmp/test.sock", serverId: "srv-1" }),
    connectApi: async () => connectDeferred,
  });

  // Start deferred calls BEFORE IPC connect resolves.
  const unsubAgentEvents = server.paseo.agents.subscribe((ev) => agentEvents.push(ev));
  const obs = server.paseo.observeEvents(["agent_permission_request", "agent_permission_resolved"]);
  obs.subscribe({
    snapshot: () => {},
    update: (msg) => {
      observedEvents.push(msg);
      firstEvent.resolve();
    },
  });
  const handle = server.paseo.agents.ref("a-null");
  const pagesIter = handle.timeline.pages({ direction: "tail" });
  expect(typeof pagesIter[Symbol.asyncIterator]).toBe("function");

  const readPages = (async () => {
    const seqs: number[] = [];
    for await (const page of pagesIter) {
      for (const e of page.entries as Array<{ seqStart: number }>) seqs.push(e.seqStart);
    }
    return seqs;
  })();

  const concurrentRefresh = Promise.all([handle.refresh(), handle.queue.list()]);

  // Now resolve IPC connect.
  resolveConnect({
    api: bridgedApi,
    serverId: "srv-1",
    close: async () => {
      closedCount += 1;
    },
  });

  expect(await readPages).toEqual([1, 0]);
  await concurrentRefresh;
  expect(refCreates).toBe(1);
  expect(handle.current()).toEqual(projectlessAgent);

  await obs.ready;
  await firstEvent.promise;
  expect(observedEvents).toHaveLength(1);
  await obs.release();
  expect(observeReleased).toBe(true);

  for (const fn of emitted) fn({ kind: "upsert", agent: projectlessAgent });
  expect(agentEvents).toHaveLength(1);
  unsubAgentEvents();
  for (const fn of emitted) fn({ kind: "upsert", agent: projectlessAgent });
  expect(agentEvents).toHaveLength(1);

  // Verify agent.open.before wraps tool.execute with bridged paseo and caches per tool instance.
  const toolCalls: unknown[] = [];
  const sharedTool: AgentToolDefinition = {
    name: "ask_user_async",
    title: "Ask",
    description: "Ask",
    input: {} as AgentToolDefinition["input"],
    async execute(_input, ctx) {
      toolCalls.push(await ctx.paseo.agents.ref("a-null").refresh());
      return { text: "ok" };
    },
  };
  server.addHook("agent.open.before", async ({ request }) => ({
    ...request,
    tools: [...request.tools, sharedTool],
  }));
  const openRes1 = (await hooks.get("agent.open.before")!(
    { request: { tools: [] } },
    { paseo: rawPersistentPaseo },
  )) as { tools: AgentToolDefinition[] };
  const openRes2 = (await hooks.get("agent.open.before")!(
    { request: { tools: [] } },
    { paseo: rawPersistentPaseo },
  )) as { tools: AgentToolDefinition[] };
  expect(openRes1.tools[0]).toBe(openRes2.tools[0]);
  await openRes1.tools[0]!.execute({}, { agent: { id: "a-null" }, paseo: rawPersistentPaseo } as never);
  expect(toolCalls).toEqual([{ agent: projectlessAgent, project: null }]);

  await dispose();
  expect(closedCount).toBe(1);
});

test("bridge rejects mismatched host serverId, propagates connect errors, and fails closed without hostServerId", async () => {
  const hostPaseo = {
    agents: { list: async () => ({ entries: [], pageInfo: { hasMore: false } }) },
  } as unknown as ServerPaseo;

  // Missing hostServerId fails closed.
  const noIdBridge = new ProjectlessPaseoBridge({
    pluginId: "test-plugin",
    enabled: true,
    hostPaseo,
    resolveTarget: async () => ({ endpoint: "/tmp/a.sock", serverId: "srv-1" }),
  });
  await expect(noIdBridge.ensureApi()).rejects.toThrow("host.id");
  await noIdBridge.dispose();

  // Mismatched serverId between rawServer.host.id and local IPC socket rejects and closes connection.
  let closed = 0;
  const mismatchBridge = new ProjectlessPaseoBridge({
    pluginId: "test-plugin",
    enabled: true,
    hostPaseo,
    hostServerId: "srv-A",
    resolveTarget: async () => ({ endpoint: "/tmp/b.sock", serverId: "srv-B" }),
    connectApi: async () => ({
      api: { agents: { list: async () => ({ entries: [] }) } } as unknown as ServerPaseo,
      serverId: "srv-B",
      close: async () => {
        closed += 1;
      },
    }),
  });
  await expect(mismatchBridge.getPaseo().agents.list({})).rejects.toThrow("serverId mismatch");
  expect(closed).toBe(0);
  await mismatchBridge.dispose();

  // Connect error propagates rather than silently falling back to filtered host API.
  const errBridge = new ProjectlessPaseoBridge({
    pluginId: "test-plugin",
    enabled: true,
    hostPaseo,
    hostServerId: "srv-1",
    resolveTarget: async () => ({ endpoint: "/tmp/missing.sock", serverId: "srv-1" }),
    connectApi: async () => {
      throw new Error("ECONNREFUSED");
    },
  });
  await expect(errBridge.getPaseo().agents.list({})).rejects.toThrow("ECONNREFUSED");
  await errBridge.dispose();

  // Deferred observeEvents recovers cleanly after an initial bridge connect failure.
  let attempts = 0;
  const recoveredEvents: unknown[] = [];
  let releaseCalled = false;
  const flakyBridge = new ProjectlessPaseoBridge({
    pluginId: "test-plugin",
    enabled: true,
    hostPaseo,
    hostServerId: "srv-1",
    resolveTarget: async () => ({ endpoint: "/tmp/flaky.sock", serverId: "srv-1" }),
    connectApi: async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("transient startup refusal");
      return {
        api: {
          observeEvents: () => ({
            ready: Promise.resolve({}),
            subscribe: (obs: { update?: (m: unknown) => void }) => {
              queueMicrotask(() => obs.update?.({ type: "agent_permission_request", payload: { agentId: "a1" } }));
              return () => {};
            },
            release: async () => {
              releaseCalled = true;
            },
          }),
        } as unknown as ServerPaseo,
        serverId: "srv-1",
        close: async () => {},
      };
    },
  });
  jest.useFakeTimers();
  try {
    const obs = flakyBridge.getPaseo().observeEvents(["agent_permission_request"] as never);
    const unsub = obs.subscribe({ update: (m: unknown) => recoveredEvents.push(m) });
    await expect(obs.ready).rejects.toThrow("transient startup refusal");
    await jest.advanceTimersByTimeAsync(999);
    expect(attempts).toBe(1);
    expect(recoveredEvents).toHaveLength(0);
    await jest.advanceTimersByTimeAsync(1);
    expect(attempts).toBe(2);
    expect(recoveredEvents).toHaveLength(1);
    unsub();
    await obs.release();
    expect(releaseCalled).toBe(true);
  } finally {
    jest.useRealTimers();
    await flakyBridge.dispose();
  }
});

test("warmup() attaches startup listeners on ready and preserves ready-state listeners across onInvalidated() reconnects", async () => {
  type DomainSub = {
    subscribeCalls: number;
    unsubscribeCalls: number;
    handlers: Set<(event: unknown) => void>;
    emit: (event: unknown) => void;
    subscribe: (handler: (event: unknown) => void) => () => void;
  };
  const makeDomainSub = (): DomainSub => {
    const handlers = new Set<(event: unknown) => void>();
    const domain: DomainSub = {
      subscribeCalls: 0,
      unsubscribeCalls: 0,
      handlers,
      emit(event) {
        for (const fn of Array.from(handlers)) fn(event);
      },
      subscribe(handler) {
        domain.subscribeCalls += 1;
        handlers.add(handler);
        let active = true;
        return () => {
          if (!active) return;
          active = false;
          domain.unsubscribeCalls += 1;
          handlers.delete(handler);
        };
      },
    };
    return domain;
  };

  type ConnFixture = {
    agents: DomainSub;
    providers: DomainSub;
    workspaces: DomainSub;
    agentDirSubs: Array<{ options: Record<string, unknown>; released: boolean; id: string }>;
    workspaceDirSubs: Array<{ options: Record<string, unknown>; released: boolean; id: string }>;
    closeCalls: number;
    invalidate: () => void;
    conn: ProjectlessApiConnection;
  };
  const makeConn = (tag: string, invalidate: () => void): ConnFixture => {
    const agents = makeDomainSub();
    const providers = makeDomainSub();
    const workspaces = makeDomainSub();
    const agentDirSubs: Array<{ options: Record<string, unknown>; released: boolean; id: string }> = [];
    const workspaceDirSubs: Array<{ options: Record<string, unknown>; released: boolean; id: string }> = [];
    const makeDirList = (
      records: Array<{ options: Record<string, unknown>; released: boolean; id: string }>,
      prefix: string,
    ) => async (opts?: Record<string, unknown>) => {
      const base = { entries: [{ agent: { id: `agent-${tag}` }, project: null }], pageInfo: { hasMore: false } };
      if (!opts?.subscribe) return base;
      const id = `${prefix}-${tag}-${records.length + 1}`;
      const rec = { options: { ...opts }, released: false, id };
      records.push(rec);
      const snapshot = { ...base, subscriptionId: id };
      return {
        ...snapshot,
        subscription: {
          subscriptionId: id,
          ready: Promise.resolve(snapshot),
          closed: Promise.resolve(),
          subscribe: () => () => {},
          release: async () => {
            rec.released = true;
          },
        },
      };
    };
    const fixture: ConnFixture = {
      agents,
      providers,
      workspaces,
      agentDirSubs,
      workspaceDirSubs,
      closeCalls: 0,
      invalidate,
      conn: {
        api: {
          agents: {
            list: makeDirList(agentDirSubs, "asub"),
            subscribe: agents.subscribe,
          },
          providers: {
            subscribe: providers.subscribe,
          },
          workspaces: {
            list: makeDirList(workspaceDirSubs, "wsub"),
            subscribe: workspaces.subscribe,
          },
        } as unknown as ServerPaseo,
        serverId: "srv-1",
        close: async () => {
          fixture.closeCalls += 1;
        },
      },
    };
    return fixture;
  };

  const firstConnect = Promise.withResolvers<ProjectlessApiConnection>();
  let connectAttempts = 0;
  let conn1!: ConnFixture;
  let conn2!: ConnFixture;

  const rawServer = {
    host: { id: "srv-1", label: "M4" },
    dataDir: "/tmp/plugin-data",
    paseo: {} as ServerPaseo,
    addHook() { return () => {}; },
    handle() {},
  } as unknown as PluginServerContext;

  const { server, dispose } = wrapPluginServerForProjectless(rawServer, {
    pluginId: "test-plugin",
    enabled: true,
    resolveTarget: async () => ({ endpoint: "/tmp/test.sock", serverId: "srv-1" }),
    connectApi: async ({ onInvalidated }) => {
      connectAttempts += 1;
      if (connectAttempts === 1) {
        const res = await firstConnect.promise;
        conn1.invalidate = () => onInvalidated?.();
        return res;
      }
      conn2 = makeConn("c2", () => onInvalidated?.());
      return conn2.conn;
    },
  });

  // Register startup listeners while warmup() is still in state === "connecting" (no ensureApi() call).
  const startupAgentEvents: unknown[] = [];
  const startupProviderEvents: unknown[] = [];
  const unsubStartupAgent = server.paseo.agents.subscribe((ev) => startupAgentEvents.push(ev));
  const unsubStartupProvider = server.paseo.providers.subscribe((ev) => startupProviderEvents.push(ev));

  // Complete warmup without any subsequent ensureApi() or RPC call.
  conn1 = makeConn("c1", () => {});
  firstConnect.resolve(conn1.conn);
  // Flush microtask turns of the resolved warmup establishConnection() chain.
  for (let i = 0; i < 6; i += 1) await Promise.resolve();

  conn1.agents.emit({ kind: "upsert", agent: { id: "a1" } });
  conn1.providers.emit({ cwd: "/repo", entries: [{ provider: "claude" }] });
  expect(startupAgentEvents).toHaveLength(1);
  expect(startupProviderEvents).toHaveLength(1);
  expect(conn1.agents.subscribeCalls).toBe(1);
  expect(conn1.providers.subscribeCalls).toBe(1);

  // Register additional listeners AFTER bridge is already "ready": existing domain + brand-new domain + duplicate callback ref.
  const readyAgentEvents: unknown[] = [];
  const readyWorkspaceEvents: unknown[] = [];
  const readyAgentHandler = (ev: unknown) => { readyAgentEvents.push(ev); };
  const unsubReadyAgent1 = server.paseo.agents.subscribe(readyAgentHandler);
  const unsubReadyAgent2 = server.paseo.agents.subscribe(readyAgentHandler);
  const unsubReadyWorkspace = server.paseo.workspaces.subscribe((ev) => readyWorkspaceEvents.push(ev));
  expect(conn1.agents.subscribeCalls).toBe(1);
  expect(conn1.workspaces.subscribeCalls).toBe(1);

  // Removing one duplicate registration must keep the sibling registration intact.
  unsubReadyAgent2();
  conn1.agents.emit({ kind: "upsert", agent: { id: "a2" } });
  conn1.workspaces.emit({ kind: "upsert", workspace: { id: "w1" } });
  expect(startupAgentEvents).toHaveLength(2);
  expect(readyAgentEvents).toHaveLength(1);
  expect(readyWorkspaceEvents).toHaveLength(1);

  // Track active directory subscriptions (plus one released before reconnect & one aborted via AbortSignal).
  const activeAgentList = await server.paseo.agents.list({
    scope: "active",
    includeBackground: true,
    page: { limit: 1 },
    requestId: "req-initial-1",
    subscribe: {},
  });
  const releasedAgentList = await server.paseo.agents.list({ scope: "active", subscribe: {} });
  const abortController = new AbortController();
  const abortedWorkspaceList = await server.paseo.workspaces.list({
    includeBackground: true,
    signal: abortController.signal,
    subscribe: {},
  } as never);
  expect(conn1.agentDirSubs).toHaveLength(2);
  expect(conn1.workspaceDirSubs).toHaveLength(1);

  // Invalidate conn1: underlying listeners and directory subscriptions detach, conn1 closes, and stale conn1 events stop flowing.
  conn1.invalidate();
  expect(conn1.agents.unsubscribeCalls).toBe(1);
  expect(conn1.providers.unsubscribeCalls).toBe(1);
  expect(conn1.workspaces.unsubscribeCalls).toBe(1);
  expect(conn1.agentDirSubs.every((s) => s.released)).toBe(true);
  expect(conn1.workspaceDirSubs.every((s) => s.released)).toBe(true);
  expect(conn1.closeCalls).toBe(1);

  // Cancel one subscription via release() and one via AbortSignal while idle: neither may restore on conn2.
  await releasedAgentList.subscription!.release();
  abortController.abort();
  await abortedWorkspaceList.subscription!.closed;

  conn1.agents.emit({ kind: "upsert", agent: { id: "stale" } });
  conn1.workspaces.emit({ kind: "upsert", workspace: { id: "stale" } });
  expect(startupAgentEvents).toHaveLength(2);
  expect(readyAgentEvents).toHaveLength(1);
  expect(readyWorkspaceEvents).toHaveLength(1);

  // Reconnect via an ordinary API call; BOTH startup and ready-registered listeners AND active directory subscriptions restore once.
  const listed = await server.paseo.agents.list({});
  expect(connectAttempts).toBe(2);
  expect(listed.entries).toHaveLength(1);
  expect(conn2.agentDirSubs).toHaveLength(1);
  expect(conn2.agentDirSubs[0]!.options).toMatchObject({
    scope: "active",
    includeBackground: true,
    page: { limit: 1 },
    subscribe: {},
  });
  expect(conn2.agentDirSubs[0]!.options.requestId).toBeUndefined();
  expect(conn2.workspaceDirSubs).toHaveLength(0);
  expect(activeAgentList.subscription!.subscriptionId).toBe("asub-c2-1");

  // Releasing the remaining active directory subscription tears down conn2's restored subscription.
  await activeAgentList.subscription!.release();
  expect(conn2.agentDirSubs[0]!.released).toBe(true);

  conn2.agents.emit({ kind: "upsert", agent: { id: "a3" } });
  conn2.providers.emit({ cwd: "/repo", entries: [{ provider: "codex" }] });
  conn2.workspaces.emit({ kind: "upsert", workspace: { id: "w2" } });
  expect(startupAgentEvents).toHaveLength(3);
  expect(readyAgentEvents).toHaveLength(2);
  expect(startupProviderEvents).toHaveLength(2);
  expect(readyWorkspaceEvents).toHaveLength(2);

  // Unsubscribing individual listeners preserves siblings; removing the last tears down the domain sub.
  unsubReadyAgent1();
  expect(conn2.agents.unsubscribeCalls).toBe(0);
  conn2.agents.emit({ kind: "upsert", agent: { id: "a4" } });
  expect(startupAgentEvents).toHaveLength(4);
  expect(readyAgentEvents).toHaveLength(2);

  unsubStartupAgent();
  expect(conn2.agents.unsubscribeCalls).toBe(1);
  expect(conn2.providers.unsubscribeCalls).toBe(0);
  expect(conn2.workspaces.unsubscribeCalls).toBe(0);

  unsubStartupProvider();
  unsubReadyWorkspace();
  expect(conn2.providers.unsubscribeCalls).toBe(1);
  expect(conn2.workspaces.unsubscribeCalls).toBe(1);

  await dispose();
});

test("bridge rejects and reconnects cleanly when connectApi invalidates before resolving", async () => {
  let connectAttempts = 0;
  let closedConn1 = 0;
  let closedConn2 = 0;
  const conn2AgentHandlers = new Set<(ev: unknown) => void>();

  const bridge = new ProjectlessPaseoBridge({
    pluginId: "test-plugin",
    enabled: true,
    hostPaseo: {} as ServerPaseo,
    hostServerId: "srv-1",
    resolveTarget: async () => ({ endpoint: "/tmp/test.sock", serverId: "srv-1" }),
    connectApi: async ({ onInvalidated }) => {
      connectAttempts += 1;
      if (connectAttempts === 1) {
        // Simulate DaemonClientCore.subscribeConnectionStatus firing synchronously before connectApi returns.
        onInvalidated?.();
        return {
          api: {
            agents: {
              list: async () => { throw new Error("closed socket"); },
              subscribe: () => () => {},
            },
          } as unknown as ServerPaseo,
          serverId: "srv-1",
          close: async () => {
            closedConn1 += 1;
          },
        };
      }
      return {
        api: {
          agents: {
            list: async () => ({ entries: [{ agent: { id: "recovered" }, project: null }], pageInfo: { hasMore: false } }),
            subscribe: (handler: (ev: unknown) => void) => {
              conn2AgentHandlers.add(handler);
              return () => { conn2AgentHandlers.delete(handler); };
            },
          },
        } as unknown as ServerPaseo,
        serverId: "srv-1",
        close: async () => {
          closedConn2 += 1;
        },
      };
    },
  });

  const events: unknown[] = [];
  const api = bridge.getPaseo();
  const unsub = api.agents.subscribe((ev) => events.push(ev));

  // First connect invalidates during setup: must reject, close conn1, and not wedge in "ready".
  await expect(api.agents.list({})).rejects.toThrow("invalidated");
  expect(connectAttempts).toBe(1);
  expect(closedConn1).toBe(1);

  // Subsequent attempt reconnects cleanly and attaches queued listeners.
  const listed = await api.agents.list({});
  expect(connectAttempts).toBe(2);
  expect(listed.entries.map((entry) => entry.agent.id)).toEqual(["recovered"]);

  for (const fn of conn2AgentHandlers) fn({ kind: "upsert", agent: { id: "recovered" } });
  expect(events).toHaveLength(1);

  unsub();
  await bridge.dispose();
  expect(closedConn2).toBe(1);
});
