import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveLocalDaemonTarget } from "./host-rpc";

test("prefers the home owner's socket and rejects stale workers and network substitutions", async () => {
  const home = await mkdtemp(join(tmpdir(), "owner-endpoint-"));
  const previous = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  try {
    const lock = { pid: process.pid, serverId: "srv-local", listen: "127.0.0.1:7788" };
    const ownerEndpoint = join(home, "owner.sock");
    const publish = (value: object) => writeFile(join(home, "paseo.pid"), JSON.stringify(value));
    await publish({ ...lock, ownerEndpoint });
    expect(await resolveLocalDaemonTarget()).toEqual({ endpoint: ownerEndpoint, serverId: lock.serverId });
    await publish({ ...lock, ownerEndpoint: "ssh://invalid" });
    await expect(resolveLocalDaemonTarget()).rejects.toThrow();
    await publish(lock);
    const worker = { pid: process.pid, supervisorPid: lock.pid, serverId: lock.serverId, ownerEndpoint };
    const sidecar = (value: object) => writeFile(join(home, "worker-owner-endpoint.json"), JSON.stringify(value));
    await sidecar({ ...worker, supervisorPid: lock.pid + 1 });
    await expect(resolveLocalDaemonTarget()).rejects.toThrow();
    await sidecar({ ...worker, serverId: "another" });
    await expect(resolveLocalDaemonTarget()).rejects.toThrow();
    await sidecar(worker);
    expect(await resolveLocalDaemonTarget()).toEqual({ endpoint: ownerEndpoint, serverId: lock.serverId });
  } finally {
    if (previous === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previous;
    await rm(home, { recursive: true, force: true });
  }
});

test("switching uses the owner's IPC channel with a queued, correlated continuation", async () => {
  const { switchAgentProviderInPlace } = await import("./provider-switch");
  const home = await mkdtemp(join(tmpdir(), "rpc-"));
  const previous = process.env.PASEO_HOME;
  const socket = join(home, "s");
  const messages: Record<string, unknown>[] = [];
  const server = Bun.serve({
    unix: socket,
    fetch(req, srv) {
      if (!srv.upgrade(req)) return new Response(null, { status: 426 });
    },
    websocket: {
      message(ws, raw) {
        const frame = JSON.parse(String(raw));
        const send = (type: string, payload: object) =>
          ws.send(JSON.stringify({ type: "session", message: { type, payload } }));
        if (frame.type === "hello") {
          messages.push(frame);
          send("status", { status: "server_info", serverId: "owner",
            features: { providerSwitching: true, agentMessageQueue: true } });
        } else if (frame.message?.type === "agent.provider.switch.request") {
          messages.push(frame.message);
          send("agent.provider.switch.response", { requestId: "unrelated", accepted: false });
          send("agent.provider.switch.response", { requestId: frame.message.requestId, accepted: true });
        }
      },
    },
  });
  process.env.PASEO_HOME = home;
  try {
    const publish = (serverId: string) => writeFile(join(home, "paseo.pid"),
      JSON.stringify({ pid: process.pid, serverId, ownerEndpoint: socket }));
    const request = {
      agentId: "agent", provider: "better-paseo-antigravity", model: "gemini-4-neon",
      modeId: "full-access", thinkingOptionId: "high", messageId: "continue-once", text: "continue",
    };
    await publish("owner");
    await switchAgentProviderInPlace(request);
    expect(messages[0].auth).toBeUndefined();
    expect(messages[1]).toMatchObject({ ...request, activeTurnBehavior: "queue" });
    await publish("different-owner");
    await expect(switchAgentProviderInPlace(request)).rejects.toThrow("identity mismatch");
    expect(messages.filter(m => m.type === "agent.provider.switch.request")).toHaveLength(1);
  } finally {
    server.stop(true);
    if (previous === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previous;
    await rm(home, { recursive: true, force: true });
  }
});

test("legacy listeners resolve to loopback only, including wildcard and multi-listener locks", async () => {
  const { legacyLoopback } = await import("./host-rpc");
  expect(legacyLoopback("unix:///tmp/router.sock, 127.0.0.1:7777")).toBe("127.0.0.1:7777");
  expect(legacyLoopback("192.0.2.10:6767, localhost:6868")).toBe("127.0.0.1:6868");
  expect(legacyLoopback("0.0.0.0:6767")).toBe("127.0.0.1:6767");
  expect(legacyLoopback("[::]:7890")).toBe("[::1]:7890");
  expect(legacyLoopback("192.0.2.10:6767")).toBeNull();
  expect(legacyLoopback("localhost:99999")).toBeNull();
});

test("ProjectlessPaseoBridge declares projectless_workspaces on local IPC and routed remote host clients", async () => {
  const { ProjectlessPaseoBridge } = await import("./projectless-paseo");
  const home = await mkdtemp(join(tmpdir(), "projectless-ipc-"));
  const socket = join(home, "owner.sock");
  const hellos: Array<{ channel: "local" | "remote"; frame: Record<string, unknown> }> = [];

  const projectlessAgent = {
    id: "agent-projectless",
    workspaceId: "wks-projectless",
    provider: "claude",
    model: "claude-opus",
    status: "running",
    cwd: "/tmp/demo",
    title: "Projectless Task",
    currentModeId: "bypassPermissions",
    persistence: null,
    createdAt: "2026-12-27T00:00:00.000Z",
    updatedAt: "2026-12-27T00:00:00.000Z",
    lastActivityAt: "2026-12-27T00:00:00.000Z",
    lastUserMessageAt: null,
    capabilities: {
      supportsStreaming: true,
      supportsSessionPersistence: true,
      supportsDynamicModes: true,
      supportsMcpServers: true,
      supportsReasoningStream: true,
      supportsToolInvocations: true,
    },
    availableModes: [],
    pendingPermissions: [],
  };

  let localHasProjectless = false;
  let remoteHasProjectless = false;

  const server = Bun.serve({
    unix: socket,
    fetch(req, srv) {
      if (!srv.upgrade(req)) return new Response(null, { status: 426 });
    },
    websocket: {
      message(ws, raw) {
        const frame = JSON.parse(String(raw));
        const send = (type: string, payload: object) =>
          ws.send(JSON.stringify({ type: "session", message: { type, payload } }));
        if (frame.type === "hello") {
          hellos.push({ channel: "local", frame });
          localHasProjectless = frame.capabilities?.projectless_workspaces === true;
          send("status", {
            status: "server_info",
            serverId: "srv-local",
            features: { projectlessWorkspaces: true, connectedHosts: true },
          });
          return;
        }
        const msg = frame.message;
        if (!msg) return;
        if (msg.type === "fetch_agents_request") {
          send("fetch_agents_response", {
            requestId: msg.requestId,
            entries: localHasProjectless ? [{ agent: projectlessAgent, project: null }] : [],
            pageInfo: {
              hasMore: false,
              nextCursor: null,
              prevCursor: null,
              totalCount: localHasProjectless ? 1 : 0,
            },
          });
          return;
        }
        if (msg.type === "hosts.route.open.request") {
          send("hosts.route.open.response", {
            requestId: msg.requestId,
            routeId: "route-remote-1",
          });
          return;
        }
        if (msg.type === "hosts.route.frame.request" && typeof msg.data === "string") {
          const inner = JSON.parse(msg.data);
          const sendRemote = (type: string, payload: object) =>
            send("hosts.route.frame", {
              subscriptionId: msg.routeId,
              data: JSON.stringify({ type: "session", message: { type, payload } }),
              binary: false,
            });
          if (inner.type === "hello") {
            hellos.push({ channel: "remote", frame: inner });
            remoteHasProjectless = inner.capabilities?.projectless_workspaces === true;
            sendRemote("status", {
              status: "server_info",
              serverId: "srv-remote",
              features: { projectlessWorkspaces: true },
            });
          } else if (inner.message?.type === "fetch_agents_request") {
            sendRemote("fetch_agents_response", {
              requestId: inner.message.requestId,
              entries: remoteHasProjectless ? [{ agent: projectlessAgent, project: null }] : [],
              pageInfo: {
                hasMore: false,
                nextCursor: null,
                prevCursor: null,
                totalCount: remoteHasProjectless ? 1 : 0,
              },
            });
          }
        }
      },
    },
  });

  try {
    await writeFile(
      join(home, "paseo.pid"),
      JSON.stringify({ pid: process.pid, serverId: "srv-local", ownerEndpoint: socket }),
    );
    const bridge = new ProjectlessPaseoBridge({
      pluginId: "paseo-smart-router",
      enabled: true,
      paseoHome: home,
      hostServerId: "srv-local",
    });
    const hostPaseo = {
      hosts: { list: async () => ({ self: { serverId: "srv-local" }, hosts: [] }) },
    } as never;
    const api = bridge.getPaseo(hostPaseo);

    const localList = await api.agents.list({});
    expect(localList.entries.map((e) => e.agent.id)).toEqual(["agent-projectless"]);

    const remoteApi = await api.hosts.client("srv-remote");
    const remoteList = await remoteApi.agents.list({});
    expect(remoteList.entries.map((e) => e.agent.id)).toEqual(["agent-projectless"]);
    await remoteApi.dispose();
    await bridge.dispose();

    const localHello = hellos.find((h) => h.channel === "local")?.frame;
    const remoteHello = hellos.find((h) => h.channel === "remote")?.frame;
    expect(String(localHello?.clientId ?? "")).toStartWith("paseo-bridge:paseo-smart-router:");
    expect(localHello?.capabilities).toMatchObject({
      projectless_workspaces: true,
      workspace_archive_warnings: true,
    });
    expect(remoteHello?.capabilities).toMatchObject({
      projectless_workspaces: true,
      workspace_archive_warnings: true,
    });
  } finally {
    server.stop(true);
    await rm(home, { recursive: true, force: true });
  }
});

test("ProjectlessPaseoBridge rejects daemons lacking projectlessWorkspaces and reconnects after upgrade", async () => {
  const { ProjectlessPaseoBridge } = await import("./projectless-paseo");
  const home = await mkdtemp(join(tmpdir(), "projectless-a03-"));
  const socket = join(home, "owner.sock");
  let supportsProjectless = false;
  let helloCount = 0;

  const projectlessAgent = {
    id: "agent-after-upgrade",
    workspaceId: "wks-projectless",
    provider: "claude",
    model: "claude-opus",
    status: "running",
    cwd: "/tmp/demo",
    title: "Upgraded Task",
    currentModeId: "bypassPermissions",
    persistence: null,
    createdAt: "2026-12-27T00:00:00.000Z",
    updatedAt: "2026-12-27T00:00:00.000Z",
    lastActivityAt: "2026-12-27T00:00:00.000Z",
    lastUserMessageAt: null,
    capabilities: {
      supportsStreaming: true,
      supportsSessionPersistence: true,
      supportsDynamicModes: true,
      supportsMcpServers: true,
      supportsReasoningStream: true,
      supportsToolInvocations: true,
    },
    availableModes: [],
    pendingPermissions: [],
  };

  const server = Bun.serve({
    unix: socket,
    fetch(req, srv) {
      if (!srv.upgrade(req)) return new Response(null, { status: 426 });
    },
    websocket: {
      message(ws, raw) {
        const frame = JSON.parse(String(raw));
        const send = (type: string, payload: object) =>
          ws.send(JSON.stringify({ type: "session", message: { type, payload } }));
        if (frame.type === "hello") {
          helloCount += 1;
          send("status", {
            status: "server_info",
            serverId: "srv-local",
            features: supportsProjectless ? { projectlessWorkspaces: true, connectedHosts: true } : {},
          });
          return;
        }
        const msg = frame.message;
        if (msg?.type === "fetch_agents_request") {
          send("fetch_agents_response", {
            requestId: msg.requestId,
            entries: [{ agent: projectlessAgent, project: null }],
            pageInfo: { hasMore: false, nextCursor: null, prevCursor: null, totalCount: 1 },
          });
        }
      },
    },
  });

  try {
    await writeFile(
      join(home, "paseo.pid"),
      JSON.stringify({ pid: process.pid, serverId: "srv-local", ownerEndpoint: socket }),
    );
    const bridge = new ProjectlessPaseoBridge({
      pluginId: "paseo-smart-router",
      enabled: true,
      paseoHome: home,
      hostServerId: "srv-local",
    });
    const api = bridge.getPaseo({} as never);

    // Older daemon without projectlessWorkspaces: connect must fail cleanly rather than wedging in "ready".
    await expect(api.agents.list({})).rejects.toThrow("projectlessWorkspaces");
    expect(helloCount).toBe(1);

    // After daemon upgrades to advertise projectlessWorkspaces, the next call reconnects cleanly.
    supportsProjectless = true;
    const upgraded = await api.agents.list({});
    expect(helloCount).toBe(2);
    expect(upgraded.entries.map((entry) => entry.agent.id)).toEqual(["agent-after-upgrade"]);

    // Subsequent call reuses the healthy connection without re-handshaking.
    const reused = await api.agents.list({});
    expect(helloCount).toBe(2);
    expect(reused.entries.map((entry) => entry.agent.id)).toEqual(["agent-after-upgrade"]);

    await bridge.dispose();
  } finally {
    server.stop(true);
    await rm(home, { recursive: true, force: true });
  }
});

test("ProjectlessPaseoBridge restores agents and workspaces directory streams after capability invalidation and honors release", async () => {
  const { ProjectlessPaseoBridge } = await import("./projectless-paseo");
  const home = await mkdtemp(join(tmpdir(), "projectless-dir-sub-"));
  const socket = join(home, "owner.sock");

  type ActiveSocket = { send(data: string): void; close(): void };
  let supportsProjectless = true;
  let helloCount = 0;
  let nextSubSeq = 0;
  let activeWs: ActiveSocket | null = null;
  const activeAgentSubs = new Set<string>();
  const activeWorkspaceSubs = new Set<string>();
  const agentSubQueries: Array<Record<string, unknown>> = [];
  const workspaceSubQueries: Array<Record<string, unknown>> = [];
  const invalidatedSocketClosed = Promise.withResolvers<void>();
  let invalidatedSocket: ActiveSocket | null = null;

  const server = Bun.serve({
    unix: socket,
    fetch(req, srv) {
      if (!srv.upgrade(req)) return new Response(null, { status: 426 });
    },
    websocket: {
      open(ws) {
        activeWs = ws;
      },
      close(ws) {
        if (activeWs === ws) {
          activeWs = null;
          activeAgentSubs.clear();
          activeWorkspaceSubs.clear();
        }
        if (invalidatedSocket === ws) {
          invalidatedSocketClosed.resolve();
        }
      },
      message(ws, raw) {
        const frame = JSON.parse(String(raw));
        const send = (type: string, payload: object) =>
          ws.send(JSON.stringify({ type: "session", message: { type, payload } }));
        if (frame.type === "hello") {
          helloCount += 1;
          if (!supportsProjectless) invalidatedSocket = ws;
          send("status", {
            status: "server_info",
            serverId: "srv-local",
            features: supportsProjectless
              ? { projectlessWorkspaces: true, ownedSubscriptions: true, backgroundWorkspaces: true }
              : { ownedSubscriptions: true, backgroundWorkspaces: true },
          });
          return;
        }
        const msg = frame.message;
        if (!msg) return;
        if (msg.type === "fetch_agents_request") {
          const subscriptionId = msg.subscribe ? `sub-agent-${++nextSubSeq}` : undefined;
          if (subscriptionId) {
            activeAgentSubs.add(subscriptionId);
            agentSubQueries.push({
              scope: msg.scope,
              includeBackground: msg.includeBackground,
              page: msg.page,
            });
          }
          send("fetch_agents_response", {
            requestId: msg.requestId,
            ...(subscriptionId ? { subscriptionId } : {}),
            entries: [],
            pageInfo: { hasMore: false, nextCursor: null, prevCursor: null, totalCount: 0 },
          });
          return;
        }
        if (msg.type === "fetch_workspaces_request") {
          const subscriptionId = msg.subscribe ? `sub-ws-${++nextSubSeq}` : undefined;
          if (subscriptionId) {
            activeWorkspaceSubs.add(subscriptionId);
            workspaceSubQueries.push({ includeBackground: msg.includeBackground });
          }
          send("fetch_workspaces_response", {
            requestId: msg.requestId,
            ...(subscriptionId ? { subscriptionId } : {}),
            entries: [],
            pageInfo: { hasMore: false, nextCursor: null, prevCursor: null, totalCount: 0 },
          });
          return;
        }
        if (msg.type === "subscription.release.request") {
          activeAgentSubs.delete(msg.subscriptionId);
          activeWorkspaceSubs.delete(msg.subscriptionId);
          send("subscription.release.response", {
            requestId: msg.requestId,
            subscriptionId: msg.subscriptionId,
          });
        }
      },
    },
  });

  const emitAgentRemove = (agentId: string) => {
    for (const subscriptionId of activeAgentSubs) {
      activeWs?.send(
        JSON.stringify({
          type: "session",
          message: { type: "agent_update", payload: { subscriptionId, kind: "remove", agentId } },
        }),
      );
    }
  };
  const emitWorkspaceRemove = (id: string) => {
    for (const subscriptionId of activeWorkspaceSubs) {
      activeWs?.send(
        JSON.stringify({
          type: "session",
          message: { type: "workspace_update", payload: { subscriptionId, kind: "remove", id } },
        }),
      );
    }
  };

  try {
    await writeFile(
      join(home, "paseo.pid"),
      JSON.stringify({ pid: process.pid, serverId: "srv-local", ownerEndpoint: socket }),
    );
    const bridge = new ProjectlessPaseoBridge({
      pluginId: "paseo-smart-router",
      enabled: true,
      paseoHome: home,
      hostServerId: "srv-local",
    });
    const api = bridge.getPaseo({} as never);

    const agentEvents: string[] = [];
    const workspaceEvents: string[] = [];
    let waitAgent = Promise.withResolvers<void>();
    let waitWorkspace = Promise.withResolvers<void>();

    const stopAgents = api.agents.subscribe((ev) => {
      if (ev.kind === "remove") {
        agentEvents.push(ev.agentId);
        waitAgent.resolve();
      }
    });
    const stopWorkspaces = api.workspaces.subscribe((ev) => {
      if (ev.kind === "remove") {
        workspaceEvents.push(ev.id);
        waitWorkspace.resolve();
      }
    });

    const agentList = await api.agents.list({
      scope: "active",
      includeBackground: true,
      page: { limit: 1 },
      subscribe: {},
    });
    const wsList = await api.workspaces.list({ includeBackground: true, subscribe: {} });
    expect(activeAgentSubs.size).toBe(1);
    expect(activeWorkspaceSubs.size).toBe(1);

    emitAgentRemove("a-before");
    emitWorkspaceRemove("w-before");
    await Promise.all([waitAgent.promise, waitWorkspace.promise]);
    expect(agentEvents).toEqual(["a-before"]);
    expect(workspaceEvents).toEqual(["w-before"]);

    // Drop the socket while daemon lacks projectlessWorkspaces so real DaemonClientCore reconnect invalidates the bridge.
    supportsProjectless = false;
    activeWs?.close();
    await invalidatedSocketClosed.promise;

    // Restore daemon capability and reconnect via an ordinary non-subscribing RPC (callers do not re-call list({subscribe})).
    supportsProjectless = true;
    await api.agents.list({});
    expect(helloCount).toBe(3);
    expect(activeAgentSubs.size).toBe(1);
    expect(activeWorkspaceSubs.size).toBe(1);
    expect(agentSubQueries.at(-1)).toEqual({
      scope: "active",
      includeBackground: true,
      page: { limit: 1 },
    });
    expect(workspaceSubQueries.at(-1)).toEqual({ includeBackground: true });

    waitAgent = Promise.withResolvers<void>();
    waitWorkspace = Promise.withResolvers<void>();
    emitAgentRemove("a-after");
    emitWorkspaceRemove("w-after");
    await Promise.all([waitAgent.promise, waitWorkspace.promise]);
    expect(agentEvents).toEqual(["a-before", "a-after"]);
    expect(workspaceEvents).toEqual(["w-before", "w-after"]);

    // Releasing the wrapped subscriptions tears them down on the live daemon and stops future restoration.
    await agentList.subscription.release();
    await wsList.subscription.release();
    expect(activeAgentSubs.size).toBe(0);
    expect(activeWorkspaceSubs.size).toBe(0);

    stopAgents();
    stopWorkspaces();
    await bridge.dispose();
  } finally {
    server.stop(true);
    await rm(home, { recursive: true, force: true });
  }
});
