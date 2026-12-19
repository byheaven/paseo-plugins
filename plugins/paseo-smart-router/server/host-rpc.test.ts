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
