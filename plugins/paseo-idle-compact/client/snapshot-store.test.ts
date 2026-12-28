import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import type { PluginSubscribeOptions } from "@getpaseo/plugin/client";
import { idleCompactSettings, type StatusSnapshot } from "../shared/config.ts";
import { createSnapshotStore, type SnapshotStoreClient } from "./snapshot-store.ts";
import { connectIdleCompactHostBridge } from "./rpc-bridge.ts";

function makeSnapshot(nowMs: number, agentIds: string[]): StatusSnapshot {
  const config = idleCompactSettings.schema.parse({});
  return {
    nowMs,
    config,
    tracked: agentIds.map((agentId) => ({
      agentId,
      workspaceId: "ws-1",
      title: agentId,
      provider: "better-paseo-antigravity",
      model: "gemini-4-neon",
      sessionKind: "bot",
      autoOverride: "default",
      autoEnabled: true,
      isRunning: false,
      turnId: "t1",
      usedTokens: 120_000,
      completedAtMs: nowMs - 60_000,
      dueAtMs: null,
      compactedAtMs: null,
      cacheStatus: {
        kind: "implicit",
        lastCallAtMs: nowMs - 60_000,
        hitPercent: 98,
        turnHitPercent: 98,
        turnCallCount: 1,
        ttlMinutes: null,
        expiresAtMs: null,
      },
      state: "monitoring",
    })),
    recentActions: [],
  };
}

test("only visible sessions consume a host stream, and an initial hit needs no status lookup", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let subscriptions = 0;
  let releases = 0;
  let lookups = 0;
  const streams: Array<(snapshot: StatusSnapshot) => void> = [];
  const client: SnapshotStoreClient = {
    subscribe(_contract, _input, onEvent) {
      subscriptions++;
      streams.push(onEvent);
      return { ready: Promise.resolve(), async release() { releases++; } };
    },
    async rpc() {
      lookups++;
      return makeSnapshot(10, ["shared", "fallback"]);
    },
  };
  const first = createSnapshotStore(client);
  const second = createSnapshotStore(client);
  try {
    assert.equal(subscriptions, 0);
    const leave = first.store.subscribe(() => {});
    const leaveOther = first.store.subscribe(() => {});
    first.store.requestSession("shared");
    const cancel = first.store.requestSession("switched-away");
    cancel();
    assert.equal(subscriptions, 1);
    assert.equal(lookups, 0);
    streams[0]!(makeSnapshot(1, ["shared", "first"]));
    const leaveSecond = second.store.subscribe(() => {});
    second.store.requestSession("shared");
    streams[1]!(makeSnapshot(2, ["shared", "second"]));
    t.mock.timers.tick(1_000);
    assert.equal(lookups, 0);
    assert.equal(first.store.getSnapshot()?.tracked[1]?.agentId, "first");
    assert.equal(second.store.getSnapshot()?.tracked[1]?.agentId, "second");
    leave();
    assert.equal(releases, 0);
    leaveOther();
    t.mock.timers.tick(20);
    streams[0]!(makeSnapshot(2, ["shared", "next"]));
    const finishSwitch = first.store.subscribe(() => {});
    assert.equal(subscriptions, 2);
    assert.equal(first.store.getSnapshot()?.tracked[1]?.agentId, "next");
    finishSwitch();
    t.mock.timers.tick(100);
    assert.equal(releases, 1);
    const leaveAgain = first.store.subscribe(() => {});
    first.store.requestSession("shared");
    streams[0]!(makeSnapshot(100, ["stale"]));
    assert.equal(first.store.getSnapshot(), null);
    streams[2]!(makeSnapshot(3, []));
    await setImmediate();
    assert.equal(lookups, 1);
    assert.equal(first.store.getSnapshot()?.tracked[1]?.agentId, "fallback");
    leaveAgain();
    leaveSecond();
    t.mock.timers.tick(100);
    assert.equal(releases, 3);
  } finally {
    first.dispose();
    second.dispose();
  }
});

test("silent stream falls back once, ignores a late status and cancels timers without readers", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let push!: (snap: StatusSnapshot) => void;
  let finish!: (snap: StatusSnapshot) => void;
  let reads = 0;
  const { store, dispose } = createSnapshotStore({
    subscribe(_contract, _input, onEvent) {
      push = onEvent;
      return { ready: Promise.resolve(), async release() {} };
    },
    async rpc() {
      reads++;
      return new Promise<StatusSnapshot>((resolve) => { finish = resolve; });
    },
  });
  try {
    const leave = store.subscribe(() => {});
    store.requestSession("a");
    store.requestSession("a");
    assert.equal(reads, 0);
    t.mock.timers.tick(1_000);
    assert.equal(reads, 1);
    push(makeSnapshot(5, ["a", "live"]));
    finish(makeSnapshot(5, ["a", "late"]));
    await setImmediate();
    assert.equal(store.getSnapshot()?.tracked[1]?.agentId, "live");
    leave();
    t.mock.timers.tick(100);
    const close = store.subscribe(() => {});
    store.requestSession("b");
    close();
    t.mock.timers.tick(10_000);
    assert.equal(reads, 1);
  } finally {
    dispose();
  }
});

test("a stalled lookup cannot block the next connection or overwrite its status", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let close!: () => void;
  let push!: (snap: StatusSnapshot) => void;
  let finish!: (snap: StatusSnapshot) => void;
  let reads = 0;
  const { store, dispose } = createSnapshotStore({
    subscribe(_contract, _input, onEvent, options) {
      push = onEvent;
      close = () => options?.onClosed?.({});
      return { ready: Promise.resolve(), async release() {} };
    },
    async rpc() {
      if (++reads === 1) return new Promise<StatusSnapshot>((resolve) => { finish = resolve; });
      return makeSnapshot(3, ["a"]);
    },
  }, { backoffMs: [10] });
  try {
    store.subscribe(() => {});
    store.requestSession("a");
    push(makeSnapshot(1, []));
    close();
    t.mock.timers.tick(10);
    push(makeSnapshot(2, []));
    await setImmediate();
    assert.equal(store.getSnapshot()?.tracked[0]?.agentId, "a");
    finish(makeSnapshot(4, ["old"]));
    await setImmediate();
    assert.equal(store.getSnapshot()?.tracked[0]?.agentId, "a");
  } finally {
    dispose();
  }
});

test("automatically resubscribes after plugin.rpc.closed and ready rejection while preserving last snapshot", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let subscribeCalls = 0;
  let lastOnEvent: ((snap: StatusSnapshot) => void) | null = null;
  let lastOnClosed: PluginSubscribeOptions["onClosed"] | undefined;
  const rpcCalls: Array<{ agentId?: string }> = [];

  const client: SnapshotStoreClient = {
    subscribe(_contract, _input, onEvent, options) {
      subscribeCalls += 1;
      lastOnEvent = onEvent;
      lastOnClosed = options?.onClosed;
      if (subscribeCalls === 2) {
        return {
          ready: Promise.reject(new Error("Plugin is not available: paseo-idle-compact")),
          async release() {},
        };
      }
      return {
        ready: Promise.resolve(),
        async release() {},
      };
    },
    async rpc(_contract, input) {
      rpcCalls.push(input);
      return makeSnapshot(1_000 + rpcCalls.length * 2_000, ["bot-1", input.agentId ?? "extra"]);
    },
  };

  const { store, dispose } = createSnapshotStore(client, {
    backoffMs: [10, 15, 20],
    sessionFetchCooldownMs: 50,
  });

  try {
    store.subscribe(() => {});
    assert.equal(subscribeCalls, 1);
    const snap1 = makeSnapshot(1_000, ["bot-1"]);
    lastOnEvent?.(snap1);
    assert.equal(store.getSnapshot()?.tracked.length, 1);

    // Simulate plugin reload closing the stream: last snapshot stays intact and reconnect starts.
    lastOnClosed?.({ error: new Error("Plugin stopped") });
    lastOnEvent?.(makeSnapshot(10_000, ["stale"]));
    assert.equal(store.getSnapshot()?.tracked[0]?.agentId, "bot-1");

    // Attempt 2 rejects ready (simulating reload race), attempt 3 succeeds.
    t.mock.timers.tick(10);
    assert.equal(subscribeCalls, 2);
    const leaveBot = store.requestSession("bot-2");
    await setImmediate();
    assert.equal(store.getSnapshot()?.tracked[1]?.agentId, "bot-2");
    t.mock.timers.tick(15);
    assert.equal(subscribeCalls, 3);

    const snap2 = makeSnapshot(4_000, ["bot-1", "bot-2"]);
    lastOnEvent?.(snap2);
    assert.deepEqual(
      store.getSnapshot()?.tracked.map((t) => t.agentId),
      ["bot-1", "bot-2"],
    );

    // Targeted session lookup fetches a newly opened agent once within cooldown.
    leaveBot();
    const applied = new Promise<void>((resolve) => store.subscribe(resolve));
    store.requestSession("new-agent");
    store.requestSession("new-agent");
    await applied;
    assert.equal(rpcCalls.length, 2);
    assert.equal(rpcCalls[1]?.agentId, "new-agent");
    assert.ok(store.getSnapshot()?.tracked.some((t) => t.agentId === "new-agent"));
  } finally {
    dispose();
  }
});

test("connectIdleCompactHostBridge retries host registration after initial startup failure", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let attempts = 0;
  const fakeClient = {
    paseo: {
      hosts: {
        async list() {
          attempts += 1;
          if (attempts === 1) {
            throw new Error("host not ready");
          }
          return { self: { serverId: "srv_retry_test", label: "Test Host" }, hosts: [] };
        },
      },
    },
    async rpc() {
      throw new Error("unused");
    },
  };

  const disconnect = connectIdleCompactHostBridge(fakeClient as never, { backoffMs: [10, 20] });
  try {
    await setImmediate();
    assert.equal(attempts, 1);
    t.mock.timers.tick(10);
    await setImmediate();
    assert.equal(attempts, 2);
    assert.equal(shared.hosts.get("srv_retry_test")?.label, "Test Host");
  } finally {
    disconnect();
  }
});

const shared = (globalThis as Record<symbol, { hosts: Map<string, { label: string }> }>)[
  Symbol.for("paseo-idle-compact.rpc-bridge.v1")
]!;

test("IC-8: disposing an older host bridge instance never removes a newer active registration for the same hostId", async () => {
  const makeClient = (label: string) => ({
    paseo: {
      hosts: {
        async list() {
          return { self: { serverId: "host-x", label }, hosts: [] };
        },
      },
    },
    async rpc() {
      return { checked: 0, triggered: 0 };
    },
  });

  const d1 = connectIdleCompactHostBridge(makeClient("First") as never);
  await setImmediate();
  assert.equal(shared.hosts.get("host-x")?.label, "First");

  const d2 = connectIdleCompactHostBridge(makeClient("Second") as never);
  await setImmediate();
  assert.equal(shared.hosts.get("host-x")?.label, "Second");

  // Disposing stale d1 MUST NOT delete live d2!
  d1();
  assert.equal(shared.hosts.has("host-x"), true);
  assert.equal(shared.hosts.get("host-x")?.label, "Second");

  d2();
  assert.equal(shared.hosts.has("host-x"), false);
});
