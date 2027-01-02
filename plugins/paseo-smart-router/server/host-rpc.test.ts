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

test("switching sends native queued send_agent_message with providerSwitch on v0.23+ hosts and rejects failures or identity mismatch", async () => {
  const { switchAgentProviderInPlace } = await import("./provider-switch");
  const home = await mkdtemp(join(tmpdir(), "rpc-send-switch-"));
  const previous = process.env.PASEO_HOME;
  const socket = join(home, "s");
  const messages: Record<string, unknown>[] = [];
  let acceptSwitch = true;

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
          send("status", {
            status: "server_info",
            serverId: "owner",
            features: {
              imperativeProviderSwitch: true,
              nonAgentMessageQueue: true,
              providerSwitching: true,
              agentMessageQueue: true,
            },
          });
        } else if (frame.message?.type === "send_agent_message_request") {
          messages.push(frame.message);
          send("send_agent_message_response", { requestId: "unrelated", accepted: false });
          send("send_agent_message_response", {
            requestId: frame.message.requestId,
            accepted: acceptSwitch,
            ...(acceptSwitch ? { deliveryStatus: "queued", messageId: frame.message.messageId } : { error: "provider unavailable" }),
          });
        }
      },
    },
  });
  process.env.PASEO_HOME = home;
  try {
    const publish = (serverId: string) => writeFile(
      join(home, "paseo.pid"),
      JSON.stringify({ pid: process.pid, serverId, ownerEndpoint: socket }),
    );
    const request = {
      agentId: "agent",
      provider: "antigravity",
      model: "gemini-4-neon",
      modeId: "full-access",
      thinkingOptionId: "high",
      providerOptions: { serviceTier: "fast" },
      messageId: "continue-once",
      text: "continue",
    };
    await publish("owner");
    await switchAgentProviderInPlace(request);
    expect(messages[0].auth).toBeUndefined();
    expect(messages[1]).toMatchObject({
      type: "send_agent_message_request",
      agentId: "agent",
      text: "continue",
      messageId: "continue-once",
      activeTurnBehavior: "queue",
      providerSwitch: {
        provider: "antigravity",
        model: "gemini-4-neon",
        modeId: "full-access",
        thinkingOptionId: "high",
        providerOptions: { serviceTier: "fast" },
      },
    });

    acceptSwitch = false;
    await expect(switchAgentProviderInPlace(request)).rejects.toThrow("provider unavailable");
    acceptSwitch = true;

    await publish("different-owner");
    await expect(switchAgentProviderInPlace(request)).rejects.toThrow("identity mismatch");
    expect(messages.filter((m) => m.type === "send_agent_message_request")).toHaveLength(2);
  } finally {
    server.stop(true);
    if (previous === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previous;
    await rm(home, { recursive: true, force: true });
  }
});

test("switching falls back cleanly to legacy agent.provider.switch.request on pre-0.23 hosts and routes cross-host switches", async () => {
  const { switchAgentProviderInPlace } = await import("./provider-switch");
  const home = await mkdtemp(join(tmpdir(), "rpc-legacy-remote-"));
  const previous = process.env.PASEO_HOME;
  const socket = join(home, "s");
  const localRequests: Record<string, unknown>[] = [];
  const remoteRequests: Record<string, unknown>[] = [];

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
          send("status", {
            status: "server_info",
            serverId: "srv-local",
            features: {
              connectedHosts: true,
              providerSwitching: true,
              agentMessageQueue: true,
            },
          });
          return;
        }
        const msg = frame.message;
        if (!msg) return;
        if (msg.type === "agent.provider.switch.request") {
          localRequests.push(msg);
          send("agent.provider.switch.response", {
            requestId: msg.requestId,
            accepted: true,
            deliveryStatus: "queued",
          });
          return;
        }
        if (msg.type === "hosts.route.open.request") {
          send("hosts.route.open.response", { requestId: msg.requestId, routeId: "route-switch-1" });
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
            sendRemote("status", {
              status: "server_info",
              serverId: "srv-remote",
              features: {
                imperativeProviderSwitch: true,
                nonAgentMessageQueue: true,
                providerSwitching: true,
                agentMessageQueue: true,
              },
            });
          } else if (inner.message?.type === "send_agent_message_request") {
            remoteRequests.push(inner.message);
            sendRemote("send_agent_message_response", {
              requestId: inner.message.requestId,
              accepted: true,
              deliveryStatus: "queued",
              messageId: inner.message.messageId,
            });
          }
        }
      },
    },
  });
  process.env.PASEO_HOME = home;
  try {
    await writeFile(
      join(home, "paseo.pid"),
      JSON.stringify({ pid: process.pid, serverId: "srv-local", ownerEndpoint: socket }),
    );
    await switchAgentProviderInPlace({
      agentId: "legacy-agent",
      provider: "codex",
      model: "gpt-6.3-astra",
      modeId: "full-access",
      thinkingOptionId: "max",
      messageId: "legacy-msg",
      text: "continue legacy",
    });
    expect(localRequests).toHaveLength(1);
    expect(localRequests[0]).toMatchObject({
      type: "agent.provider.switch.request",
      agentId: "legacy-agent",
      provider: "codex",
      model: "gpt-6.3-astra",
      text: "continue legacy",
      messageId: "legacy-msg",
      activeTurnBehavior: "queue",
    });

    await switchAgentProviderInPlace({
      agentId: "remote-agent",
      serverId: "srv-remote",
      provider: "antigravity",
      model: "gemini-4-neon",
      modeId: "full-access",
      thinkingOptionId: "xhigh",
      messageId: "remote-msg",
      text: "continue remote",
    });
    expect(remoteRequests).toHaveLength(1);
    expect(remoteRequests[0]).toMatchObject({
      type: "send_agent_message_request",
      agentId: "remote-agent",
      text: "continue remote",
      messageId: "remote-msg",
      activeTurnBehavior: "queue",
      providerSwitch: {
        provider: "antigravity",
        model: "gemini-4-neon",
        modeId: "full-access",
        thinkingOptionId: "xhigh",
      },
    });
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

test("createProjectlessRemoteHosts opens routed remote channels with projectless_workspaces and validates remote identity & capability", async () => {
  const { createProjectlessRemoteHosts } = await import("./projectless-paseo");
  const home = await mkdtemp(join(tmpdir(), "projectless-remote-ipc-"));
  const socket = join(home, "owner.sock");
  const hellos: Array<{ channel: "local" | "remote"; frame: Record<string, unknown> }> = [];
  let remoteServerIdToAdvertise = "srv-remote";
  let remoteSupportsProjectless = true;
  let remoteHasProjectless = false;
  let openLocalSockets = 0;
  let notifyAllClosed: (() => void) | null = null;
  const waitForSocketsClosed = () =>
    openLocalSockets === 0
      ? Promise.resolve()
      : new Promise<void>((resolve) => {
          notifyAllClosed = resolve;
        });

  const projectlessAgent = {
    id: "agent-remote-projectless",
    workspaceId: "wks-projectless",
    provider: "claude",
    model: "claude-opus",
    status: "running",
    cwd: "/tmp/demo",
    title: "Remote Projectless Task",
    currentModeId: "bypassPermissions",
    persistence: null,
    createdAt: "2027-01-01T00:00:00.000Z",
    updatedAt: "2027-01-01T00:00:00.000Z",
    lastActivityAt: "2027-01-01T00:00:00.000Z",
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
      open() {
        openLocalSockets += 1;
      },
      close() {
        openLocalSockets -= 1;
        if (openLocalSockets === 0) {
          notifyAllClosed?.();
          notifyAllClosed = null;
        }
      },
      message(ws, raw) {
        const frame = JSON.parse(String(raw));
        const send = (type: string, payload: object) =>
          ws.send(JSON.stringify({ type: "session", message: { type, payload } }));
        if (frame.type === "hello") {
          hellos.push({ channel: "local", frame });
          send("status", {
            status: "server_info",
            serverId: "srv-local",
            features: { projectlessWorkspaces: true, connectedHosts: true },
          });
          return;
        }
        const msg = frame.message;
        if (!msg) return;
        if (msg.type === "hosts.route.open.request") {
          send("hosts.route.open.response", { requestId: msg.requestId, routeId: "route-remote-1" });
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
              serverId: remoteServerIdToAdvertise,
              features: remoteSupportsProjectless ? { projectlessWorkspaces: true } : {},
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
    let nativeSameHostCalls = 0;
    const hostPaseo = {
      agents: {
        list: async () => ({ entries: [{ agent: { id: "local-native" }, project: null }], pageInfo: { hasMore: false } }),
      },
      hosts: {
        list: async () => ({ self: { serverId: "srv-local" }, hosts: [] }),
        client: async (serverId: string) => {
          nativeSameHostCalls += 1;
          return {
            agents: { list: async () => ({ entries: [{ agent: { id: `native-${serverId}` }, project: null }] }) },
            dispose: async () => {},
          };
        },
      },
    } as never;

    const helper = createProjectlessRemoteHosts({
      pluginId: "paseo-smart-router",
      enabled: true,
      paseoHome: home,
      hostServerId: "srv-local",
    });
    const api = helper.wrapPaseo(hostPaseo);

    // Same-host call stays on native hosts.client without touching IPC.
    const sameHost = await api.hosts.client("srv-local");
    expect(nativeSameHostCalls).toBe(1);
    expect(hellos).toHaveLength(0);
    await sameHost.dispose();

    // Remote host opens routed channel with projectless_workspaces and lists projectId:null agent.
    const remoteApi = await api.hosts.client("srv-remote");
    const remoteList = await remoteApi.agents.list({});
    expect(remoteList.entries.map((e) => e.agent.id)).toEqual(["agent-remote-projectless"]);
    const remoteHello = hellos.find((h) => h.channel === "remote")?.frame;
    expect(remoteHello?.capabilities).toMatchObject({
      projectless_workspaces: true,
      workspace_archive_warnings: true,
    });
    await remoteApi.dispose();

    // Rejects remote daemon advertising wrong serverId.
    remoteServerIdToAdvertise = "srv-impostor";
    await expect(api.hosts.client("srv-remote")).rejects.toThrow("Remote host serverId mismatch");
    remoteServerIdToAdvertise = "srv-remote";

    // Rejects remote daemon lacking projectlessWorkspaces capability.
    remoteSupportsProjectless = false;
    await expect(api.hosts.client("srv-remote")).rejects.toThrow("projectlessWorkspaces");

    await helper.dispose();
    await waitForSocketsClosed();
    expect(openLocalSockets).toBe(0);
  } finally {
    server.stop(true);
    await rm(home, { recursive: true, force: true });
  }
});
