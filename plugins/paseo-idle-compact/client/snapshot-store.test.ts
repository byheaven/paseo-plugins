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
      return makeSnapshot(3_000, ["bot-1", input.agentId ?? "extra"]);
    },
  };

  const { store, dispose } = createSnapshotStore(client, {
    backoffMs: [10, 15, 20],
    sessionFetchCooldownMs: 50,
  });

  try {
    assert.equal(subscribeCalls, 1);
    const snap1 = makeSnapshot(1_000, ["bot-1"]);
    lastOnEvent?.(snap1);
    assert.equal(store.getSnapshot()?.tracked.length, 1);

    // Simulate plugin reload closing the stream: last snapshot stays intact and reconnect starts.
    lastOnClosed?.({ error: new Error("Plugin stopped") });
    assert.equal(store.getSnapshot()?.tracked[0]?.agentId, "bot-1");

    // Attempt 2 rejects ready (simulating reload race), attempt 3 succeeds.
    t.mock.timers.tick(10);
    assert.equal(subscribeCalls, 2);
    await setImmediate();
    t.mock.timers.tick(15);
    assert.equal(subscribeCalls, 3);

    const snap2 = makeSnapshot(2_000, ["bot-1", "bot-2"]);
    lastOnEvent?.(snap2);
    assert.deepEqual(
      store.getSnapshot()?.tracked.map((t) => t.agentId),
      ["bot-1", "bot-2"],
    );

    // Targeted session lookup fetches a newly opened agent once within cooldown.
    const applied = new Promise<void>((resolve) => store.subscribe(resolve));
    store.requestSession("new-agent");
    store.requestSession("new-agent");
    await applied;
    assert.equal(rpcCalls.length, 1);
    assert.equal(rpcCalls[0]?.agentId, "new-agent");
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
