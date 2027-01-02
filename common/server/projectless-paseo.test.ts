import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import {
  OWNER_DAEMON_PERMISSIONS,
  PROJECTLESS_CLIENT_CAPABILITIES,
  createProjectlessRemoteHosts,
  hasOwnerGradeAccount,
  isLivePluginWorkerRuntime,
  resolveLocalOwnerSocket,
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
  expect(
    hasOwnerGradeAccount({ ...OWNER_ACCOUNT, id: "svc:external", service: true }),
  ).toBe(false);
  expect(
    hasOwnerGradeAccount({ ...OWNER_ACCOUNT, id: "plugin:paseo-ask-inbox", service: true }),
  ).toBe(true);
  expect(hasOwnerGradeAccount(OWNER_ACCOUNT, { agentId: "ag-1" })).toBe(false);
  expect(hasOwnerGradeAccount(OWNER_ACCOUNT, { scheduleId: "sched-1" })).toBe(false);
  expect(
    hasOwnerGradeAccount({ ...OWNER_ACCOUNT, metadata: { scope: { projectIds: ["p1"] } } }),
  ).toBe(false);
  expect(
    hasOwnerGradeAccount(OWNER_ACCOUNT, { sessionMetadata: { restrictedScope: true } }),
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

    await write("paseo.pid", { pid: process.pid, serverId: "srv-1", ownerEndpoint: "127.0.0.1:6767" });
    await expect(resolveLocalOwnerSocket(home, parseSocketTarget)).rejects.toThrow("local IPC socket");

    await write("paseo.pid", { pid: process.pid, serverId: "srv-1", listen: "127.0.0.1:6767" });
    await expect(resolveLocalOwnerSocket(home, parseSocketTarget)).rejects.toThrow("socket unavailable");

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

test("wrapPaseo keeps all local domains native, passes same-host hosts.client through, and routes remote hosts only", async () => {
  let nativeClientCalls = 0;
  let resolveTargetCalls = 0;
  let remoteConnectCalls = 0;
  let remoteDisposed = 0;
  let localAgentsCalls = 0;

  const nativeRemote = {
    agents: { list: async () => ({ entries: [{ agent: { id: "same-host" }, project: null }] }) },
    dispose: async () => {},
  };
  const projectlessRemote = {
    agents: { list: async () => ({ entries: [{ agent: { id: "remote-projectless" }, project: null }] }) },
    dispose: async () => {
      remoteDisposed += 1;
    },
  };

  const nativePaseo = {
    agents: {
      list: async () => {
        localAgentsCalls += 1;
        return { entries: [{ agent: { id: "local-native" }, project: null }] };
      },
    },
    hosts: {
      list: async () => ({ self: { serverId: "srv-local" }, hosts: [] }),
      client: async () => {
        nativeClientCalls += 1;
        return nativeRemote;
      },
    },
  } as unknown as ServerPaseo;

  const helper = createProjectlessRemoteHosts({
    pluginId: "test-plugin",
    hostServerId: "srv-local",
    enabled: true,
    resolveTarget: async () => {
      resolveTargetCalls += 1;
      return { endpoint: "/tmp/owner.sock", serverId: "srv-local" };
    },
    connectRemote: async ({ remoteServerId, expectedLocalServerId }) => {
      expect(remoteServerId).toBe("srv-remote");
      expect(expectedLocalServerId).toBe("srv-local");
      remoteConnectCalls += 1;
      return projectlessRemote as never;
    },
  });

  const wrapped = helper.wrapPaseo(nativePaseo);

  // Local domain stays directly on native paseo with zero IPC bridge overhead.
  expect(wrapped.agents).toBe(nativePaseo.agents);
  await wrapped.agents.list({});
  expect(localAgentsCalls).toBe(1);
  expect(resolveTargetCalls).toBe(0);

  // Same-host hosts.client delegates directly to native paseo (already projectless in v0.23.3).
  const sameHost = await wrapped.hosts.client("srv-local");
  expect(sameHost).toBe(nativeRemote as never);
  expect(nativeClientCalls).toBe(1);
  expect(resolveTargetCalls).toBe(0);

  // Remote host routes via projectless remote helper and tracks disposal on helper.dispose().
  const remote = await wrapped.hosts.client("srv-remote");
  expect(remoteConnectCalls).toBe(1);
  expect(resolveTargetCalls).toBe(1);
  expect((await remote.agents.list({})).entries.map((e) => e.agent.id)).toEqual(["remote-projectless"]);

  await helper.dispose();
  expect(remoteDisposed).toBe(1);
  // Idempotent caller dispose after helper.dispose() does not double-close.
  await remote.dispose();
  expect(remoteDisposed).toBe(1);
  // Post-dispose remote opens fail closed.
  await expect(wrapped.hosts.client("srv-remote")).rejects.toThrow("disposed");
});

test("wrapCallerPaseo enforces owner-grade auth and preserves caller-scoped local paseo", async () => {
  let remoteConnectCalls = 0;
  let callerNativeRemoteCalls = 0;
  let callerLocalCalls = 0;

  const callerPaseo = {
    agents: {
      list: async () => {
        callerLocalCalls += 1;
        return { entries: [] };
      },
    },
    hosts: {
      client: async () => {
        callerNativeRemoteCalls += 1;
        return { agents: { list: async () => ({ entries: [] }) }, dispose: async () => {} };
      },
    },
  } as unknown as ServerPaseo;

  const helper = createProjectlessRemoteHosts({
    pluginId: "test-plugin",
    hostServerId: "srv-local",
    enabled: true,
    resolveTarget: async () => ({ endpoint: "/tmp/owner.sock", serverId: "srv-local" }),
    connectRemote: async () => {
      remoteConnectCalls += 1;
      return {
        agents: { list: async () => ({ entries: [{ agent: { id: "remote-1" }, project: null }] }) },
        dispose: async () => {},
      } as never;
    },
  });

  // Collaborator, missing account, agent origin, and scoped session stay on raw ctx.paseo.
  for (const ctx of [
    { paseo: callerPaseo, account: COLLABORATOR_ACCOUNT },
    { paseo: callerPaseo },
    { paseo: callerPaseo, account: OWNER_ACCOUNT, origin: { agentId: "ag-1" } },
    { paseo: callerPaseo, account: OWNER_ACCOUNT, origin: { sessionMetadata: { scope: { projectIds: ["p1"] } } } },
  ]) {
    const resolved = helper.wrapCallerPaseo(ctx);
    expect(resolved).toBe(callerPaseo);
    await resolved.hosts.client("srv-remote");
  }
  expect(callerNativeRemoteCalls).toBe(4);
  expect(remoteConnectCalls).toBe(0);

  // Verified owner keeps caller-scoped local agents AND gets projectless remote hosts.client().
  const ownerPaseo = helper.wrapCallerPaseo({ paseo: callerPaseo, account: OWNER_ACCOUNT });
  expect(ownerPaseo.agents).toBe(callerPaseo.agents);
  await ownerPaseo.agents.list({});
  expect(callerLocalCalls).toBe(1);

  const remote = await ownerPaseo.hosts.client("srv-remote");
  expect(remoteConnectCalls).toBe(1);
  await remote.dispose();
  await helper.dispose();
});

test("createProjectlessRemoteHosts fails closed on missing or mismatched server.host.id and passes through when disabled", async () => {
  const basePaseo = {
    hosts: {
      client: async () => ({ dispose: async () => {} }),
    },
  } as unknown as ServerPaseo;

  const disabled = createProjectlessRemoteHosts({
    pluginId: "test-plugin",
    hostServerId: "srv-local",
    enabled: false,
  });
  expect(disabled.isEnabled()).toBe(false);
  expect(disabled.wrapPaseo(basePaseo)).toBe(basePaseo);

  const noHostId = createProjectlessRemoteHosts({
    pluginId: "test-plugin",
    enabled: true,
    resolveTarget: async () => ({ endpoint: "/tmp/owner.sock", serverId: "srv-local" }),
  });
  await expect(noHostId.wrapPaseo(basePaseo).hosts.client("srv-remote")).rejects.toThrow("Missing server.host.id");

  const mismatched = createProjectlessRemoteHosts({
    pluginId: "test-plugin",
    hostServerId: "srv-expected",
    enabled: true,
    resolveTarget: async () => ({ endpoint: "/tmp/owner.sock", serverId: "srv-other" }),
  });
  await expect(mismatched.wrapPaseo(basePaseo).hosts.client("srv-remote")).rejects.toThrow("serverId mismatch");
});
