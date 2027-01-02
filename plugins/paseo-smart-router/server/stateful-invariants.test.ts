import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import * as fc from "fast-check";
import {
  verifyAsyncInterleaving,
  verifyColdStartLoadRace,
  verifyCrossHostBounds,
  verifyDisposeDurability,
  verifyMultiTickRefresh,
} from "../../../common/testing/stateful-harness";
import { ClusterHealthCollector, readLocalHostProjectsSnapshot } from "./cluster-health";
import { CooldownStore } from "./cooldown-store";
import {
  opaqueProviderSlotKey,
  ProviderAuthHealthTracker,
  type ProviderAuthObservation,
} from "./provider-auth-health";

const nowMs = Date.parse("2026-01-01T00:00:00Z");

async function withDirectory(run: (dir: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "router-state-"));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function set(store: CooldownStore, provider: string) {
  const entry = await store.setCooldown({ provider, untilMs: nowMs + 600_000, reason: "busy", nowMs });
  assert.ok(entry);
  assert.equal(entry.provider, provider);
  return entry.provider;
}

async function active(store: CooldownStore) {
  return (await store.listActive(nowMs)).map(entry => entry.provider).sort();
}

async function reload(file: string) {
  const reader = new CooldownStore(file);
  try {
    return await active(reader);
  } finally {
    reader.dispose();
  }
}

test("a write during cold startup preserves earlier cooldowns through restart", () =>
  withDirectory(async dir => {
    const file = join(dir, "cooldowns.json");
    // Older snapshots have neither a trigger nor a pending thaw map.
    await writeFile(file, JSON.stringify({
      version: 1,
      entries: [{
        provider: "older", untilIso: "2026-01-01T01:00:00Z", setAt: "2025-12-31T23:00:00Z", reason: "busy",
      }],
    }));
    const store = new CooldownStore(file);
    try {
      await verifyColdStartLoadRace({
        startLoad: () => store.ensureLoaded(nowMs),
        runWhileLoading: () => set(store, "newer"),
        readAfterLoad: () => active(store),
        readAfterRestart: () => {
          store.dispose();
          return reload(file);
        },
        expected: ["newer", "older"],
      });
    } finally {
      store.dispose();
    }
  }));

function observation(slotKey: string, failed: boolean, at: number): ProviderAuthObservation {
  return {
    slotKey, family: "openai", status: failed ? "auth_failed" : "ok",
    problemKind: failed ? "rejected" : null, lowBalance: false, fresh: true, observedAtIso: new Date(at).toISOString(),
  };
}

function healthTracker(dir: string, attempts: Set<string>) {
  return new ProviderAuthHealthTracker({
    dataDir: dir,
    now: () => nowMs,
    rsiAlerts: {
      async recordControlPlaneFailure({ attemptId }) {
        attempts.add(attemptId);
        return { dispatched: false, reason: "recorded" };
      },
      async recordControlPlaneSuccess() {},
    },
  });
}

test("fresh failures keep reporting until recovery without suppressing the healthy slot", () =>
  withDirectory(async dir => {
    const attempts = new Set<string>();
    const tracker = healthTracker(dir, attempts);
    try {
      await verifyMultiTickRefresh([
        [true, ["auth_failed", "ok", 1]],
        [true, ["auth_failed", "ok", 2]],
        [false, ["ok", "ok", 2]],
      ], async (failed, index) => {
        const at = nowMs + index * 60_000;
        await tracker.observe([observation("a", failed, at), observation("b", false, at)], `refresh-${index}`);
        const { providers } = tracker.peekSnapshot();
        return [providers[opaqueProviderSlotKey("a")].status, providers[opaqueProviderSlotKey("b")].status, attempts.size];
      });
    } finally {
      await tracker.dispose();
    }
  }));

test("a disposed cooldown store still persists both acknowledged mutations", () =>
  withDirectory(async dir => {
    const file = join(dir, "cooldowns.json");
    const store = new CooldownStore(file);
    await verifyDisposeDurability({
      mode: "durable-flush",
      startWrites: () => [set(store, "one"), set(store, "two")],
      triggerDispose: () => store.dispose(),
      readFreshFromDisk: () => reload(file),
    });
  }));

test("disposal cancels queued health cache writes without replacing the last good snapshot", () =>
  withDirectory(async dir => {
    const tracker = healthTracker(dir, new Set());
    await tracker.observe([observation("saved", false, nowMs)], "initial");
    await verifyDisposeDurability({
      mode: "cancellable-cache",
      startWrites: () => ["one", "two"].map(slot => tracker.observe([observation(slot, true, nowMs)], slot)),
      triggerDispose: () => {
        assert.equal(Object.keys(tracker.peekSnapshot().providers).length, 3);
        return tracker.dispose();
      },
      readFreshFromDisk: () => readFile(tracker.snapshotPath, "utf8"),
    });
  }));

test("overlapping set and clear follow invocation order in memory and on disk", () =>
  withDirectory(async dir => {
    await verifyAsyncInterleaving({
      schedulers: [fc.schedulerFor([1, 2]), fc.schedulerFor([2, 1])],
      runScenario: async run => {
        const file = join(await mkdtemp(join(dir, "order-")), "cooldowns.json");
        const store = new CooldownStore(file);
        try {
          await set(store, "other");
          // A missing slot would make clear-first a synchronous no-op instead of a competing write.
          await store.setCooldown({ provider: "slot", nowMs, untilMs: nowMs + 60_000, reason: "initial" });
          const [, cleared] = await Promise.all([
            run("set", () => set(store, "slot")),
            run("clear", () => store.clearCooldown("slot", nowMs)),
          ]);
          return { cleared, memory: await active(store), disk: await reload(file) };
        } finally {
          store.dispose();
        }
      },
      assertInvariant: ({ cleared, memory, disk }, order) => {
        const setFirst = order[0] === "set";
        assert.equal(cleared, true);
        assert.deepEqual(memory, setFirst ? ["other"] : ["other", "slot"]);
        assert.deepEqual(disk, memory);
      },
    });
  }));

test("cluster updates bound each host, retain rejected snapshots and accept an empty peer", () =>
  withDirectory(async dir => {
    const collector = new ClusterHealthCollector();
    const peer = join(dir, "peer");
    await mkdir(join(peer, "projects"), { recursive: true });
    await mkdir(join(dir, "projects"));
    await writeFile(join(dir, "projects/projects.json"), JSON.stringify([{ projectId: "shared", rootPath: "/local" }]));
    const cache = join(dir, "plugin-data/paseo-smart-router/cluster-projects.json");
    const snapshot = (projects: { projectId: string; rootPath: string }[]) => async (at: number) => {
      await writeFile(join(peer, "projects/projects.json"), JSON.stringify(projects));
      return readLocalHostProjectsSnapshot("peer", at, peer);
    };
    const full = Array.from({ length: 256 }, (_, i) => ({ projectId: `p${i}`, rootPath: `/p${i}` }));
    const retained = { shared: "/first", valid: "/valid" };
    let clock = nowMs;
    await verifyCrossHostBounds<(at: number) => Promise<unknown>, Record<string, string>>({
      otherHost: { shared: "/local" },
      steps: [
        {
          name: "overflow",
          update: snapshot([...full, { projectId: "overflow", rootPath: "/overflow" }]),
          expected: Object.fromEntries(full.map(({ projectId, rootPath }) => [projectId, rootPath])),
        },
        {
          name: "duplicates and oversized entries",
          update: snapshot([
            { projectId: "shared", rootPath: "/first" },
            { projectId: "shared", rootPath: "/second" },
            { projectId: "oversize", rootPath: "/" + "a".repeat(1024) },
            { projectId: "valid", rootPath: "/valid" },
          ]),
          expected: retained,
        },
        {
          name: "malformed",
          update: async at => ({ serverId: "peer", sampledAt: new Date(at).toISOString(), projects: "invalid" }),
          expected: retained,
        },
        { name: "offline", update: async () => { throw new Error("disconnected"); }, expected: retained },
        { name: "empty", update: snapshot([]), expected: {} },
      ],
      applyUpdate: async update => {
        clock += 1_000;
        await collector.syncClusterProjectsCache({
          selfServerId: "self", peers: [{ serverId: "peer" }], nowMs: clock,
          paseoHome: dir, fetchPeerProjects: () => update(clock),
        });
        const { hosts } = JSON.parse(await readFile(cache, "utf8"));
        return { peer: hosts.peer.projects, other: hosts.self.projects };
      },
    });
  }));
