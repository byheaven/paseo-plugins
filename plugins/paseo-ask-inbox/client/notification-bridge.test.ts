import assert from "node:assert/strict";
import { mock, test } from "bun:test";
import type { HostInboxSnapshot } from "../shared/inbox-snapshot";
import { inboxEventsSub, inboxSnapshotRpc } from "../shared/rpc";

mock.module("react-native", () => ({ Platform: { OS: "web" } }));
mock.module("@getpaseo/plugin/client", () => ({
  getPaseoClient: () => { throw new Error("Host offline"); },
  useHosts: () => [],
  useRpc: () => async () => { throw new Error("No local RPC"); },
}));

const {
  deriveCrossHostInboxView, getAllHostInboxSlots, getHostSnapshotPosition, isHostSubscriptionActive, resetCrossHostStoreForTests,
} = await import("./cross-host-store");
const { connectInboxHostRpc, refreshHostInboxOnServer, resetRpcBridgeForTests } = await import("./rpc-bridge");
const { refreshNoticeHost, noticeSnapshotUpdate } = await import("./inbox-data");

function delayedInboxHost() {
  const serverId = "office";
  const snapshot = (revision: number, agentId: string, instanceId = "daemon") => ({
    serverId, hostLabel: "Office", revision, generatedAtMs: 500 + revision, instanceId,
    items: [], primaryReturnTarget: { agentId, serverId, label: agentId },
  });
  const response = Promise.withResolvers<HostInboxSnapshot>();
  const pending = Promise.withResolvers<void>();
  let push!: (event: HostInboxSnapshot) => void;
  let close!: (reason: { error?: unknown }) => void;
  const disconnect = connectInboxHostRpc({
    paseo: { hosts: { list: async () => ({ self: { serverId } }) } },
    subscribe(contract, _input, send, options) {
      if (contract === inboxEventsSub) {
        push = send;
        close = options.onClosed;
      }
      return { ready: Promise.resolve(), release: async () => {} };
    },
    async rpc(contract, input) {
      if (contract === inboxSnapshotRpc) {
        assert.equal(input.refresh, true);
        pending.resolve();
        return response.promise;
      }
      return { failed: 0 };
    },
  } as never);
  const destination = () => deriveCrossHostInboxView({
    hosts: [{ serverId, label: "Office", status: "online" }],
    slots: getAllHostInboxSlots(),
  }).primaryReturnTarget?.agentId;
  return { serverId, snapshot, disconnect, push, close, destination, pending, response };
}

test("a tap reads an already subscribed host and ignores responses from a closed connection", async () => {
  resetCrossHostStoreForTests();
  resetRpcBridgeForTests();
  const host = delayedInboxHost();
  const source = { serverId: host.serverId, label: "Office", status: "online" } as const;
  try {
    host.push(host.snapshot(1, "old"));
    const read = refreshNoticeHost(source);
    await host.pending.promise;
    host.close({ error: new Error("socket closed") });
    host.response.resolve(host.snapshot(2, "disconnected"));
    assert.equal(await read, false);
    assert.equal(host.destination(), "old");
    assert.equal(isHostSubscriptionActive(host.serverId), false);
  } finally {
    host.disconnect();
  }
});

test("a delayed read cannot redirect the inbox after a newer live update or a restart", async () => {
  for (const restart of [false, true]) {
    resetCrossHostStoreForTests();
    resetRpcBridgeForTests();
    const host = delayedInboxHost();
    try {
      const read = refreshHostInboxOnServer(host.serverId, true);
      await host.pending.promise;
      host.push(host.snapshot(restart ? 1 : 3, "current", restart ? "new" : "daemon"));
      assert.equal(host.destination(), "current");
      host.response.resolve(host.snapshot(2, "old"));
      await read;
      assert.equal(host.destination(), "current");
    } finally {
      host.disconnect();
    }
  }
});

test("one successful read is no subscription and a closed stream cannot revive itself", async () => {
  resetCrossHostStoreForTests();
  resetRpcBridgeForTests();
  const host = delayedInboxHost();
  try {
    const read = refreshHostInboxOnServer(host.serverId, true);
    await host.pending.promise;
    assert.equal(isHostSubscriptionActive(host.serverId), false);
    host.response.resolve(host.snapshot(1, "read"));
    await read;
    assert.equal(host.destination(), "read");
    assert.equal(isHostSubscriptionActive(host.serverId), false);
    host.push(host.snapshot(2, "live"));
    assert.equal(isHostSubscriptionActive(host.serverId), true);
    host.close({ error: new Error("disconnected") });
    host.push(host.snapshot(3, "orphan"));
    assert.equal(isHostSubscriptionActive(host.serverId), false);
    assert.equal(host.destination(), "live");
  } finally {
    host.disconnect();
  }
});

test("a replaced client cannot overwrite or disconnect its successor", async () => {
  resetCrossHostStoreForTests();
  resetRpcBridgeForTests();
  const old = delayedInboxHost();
  const read = refreshHostInboxOnServer(old.serverId, true);
  await old.pending.promise;
  const next = delayedInboxHost();
  try {
    next.push(next.snapshot(1, "new", "second"));
    old.push(old.snapshot(8, "obsolete"));
    old.disconnect();
    old.response.resolve(old.snapshot(9, "obsolete"));
    await read;
    assert.equal(next.destination(), "new");
    assert.equal(isHostSubscriptionActive(next.serverId), true);
  } finally {
    next.disconnect();
  }
});

test("an unchanged replay after a lost tap response prompts a new read without validating cached items", async () => {
  resetCrossHostStoreForTests();
  resetRpcBridgeForTests();
  const first = delayedInboxHost();
  const source = { serverId: first.serverId, label: "Office", status: "online" } as const;
  const same = first.snapshot(1, "target");
  first.push(same);
  const start = getHostSnapshotPosition(source.serverId);
  const read = refreshNoticeHost(source);
  await first.pending.promise;
  first.close({ error: new Error("lost connection") });
  first.response.resolve(same);
  assert.equal(await read, false);
  first.disconnect();
  const next = delayedInboxHost();
  try {
    next.push(same);
    assert.equal(noticeSnapshotUpdate(source.serverId, start), "replay");
    const retry = getHostSnapshotPosition(source.serverId);
    assert.equal(noticeSnapshotUpdate(source.serverId, retry), "none");
    const reread = refreshNoticeHost(source);
    await next.pending.promise;
    next.response.resolve(same);
    assert.equal(await reread, true);
    assert.equal(next.destination(), "target");
    assert.equal(noticeSnapshotUpdate(source.serverId, retry), "none");
    next.push(next.snapshot(2, "updated"));
    assert.equal(noticeSnapshotUpdate(source.serverId, retry), "subscription");
  } finally {
    next.disconnect();
  }
});
