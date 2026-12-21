import assert from "node:assert/strict";
import test from "node:test";
import type { HostProjectOverviewSnapshot } from "../shared/project-overview";
import {
  beginOverviewConnection,
  computeCrossHostOverviewState,
  endOverviewConnection,
  markHostOverviewOffline,
  markHostOverviewUnsettled,
  receiveHostOverviewSnapshot,
  registerOverviewHost,
  resetOverviewStoreForTests,
} from "./overview-store";

function makeSnap(
  serverId: string,
  writeMode: "primary" | "replica" | "readonly",
  fetchedAtMs: number,
  projectLabel: string,
): HostProjectOverviewSnapshot {
  return {
    serverId,
    hostLabel: serverId,
    enabled: true,
    writeMode,
    captureDispatchMode: "immediate",
    revision: `rev-${fetchedAtMs}`,
    fetchedAtMs,
    projects: [
      {
        key: "p1",
        label: projectLabel,
        order: 1,
        teamRepo: false,
        hasVision: true,
        visionEditMode: "direct",
        autonomyState: "active",
        brakeTripped: false,
        brakeConsecutiveNegative: 0,
        openAgentProposals: 0,
        maxAgentProposals: 5,
        goals: [],
        githubItems: [],
      },
    ],
    recentCaptures: [],
  };
}

test("B2: overview store prefers online primary and degrades replica strictly to read-only when primary goes offline", () => {
  resetOverviewStoreForTests();

  receiveHostOverviewSnapshot(makeSnap("srv-replica", "replica", 2000, "Replica Copy"));
  receiveHostOverviewSnapshot(makeSnap("srv-primary", "primary", 1000, "Primary Copy"));

  const s1 = computeCrossHostOverviewState();
  assert.equal(s1.enabled, true);
  assert.equal(s1.primaryHostId, "srv-primary");
  assert.equal(s1.canWrite, true);
  assert.equal(s1.primaryOfflineReadOnly, false);
  assert.equal(s1.projects[0]?.label, "Primary Copy");

  // Primary goes offline -> replica provides read-only preview, NEVER promoted to writable!
  markHostOverviewOffline("srv-primary", 1);
  const s2 = computeCrossHostOverviewState();
  assert.equal(s2.enabled, true);
  assert.equal(s2.primaryHostId, null);
  assert.equal(s2.canWrite, false);
  assert.equal(s2.primaryOfflineReadOnly, true);
  assert.equal(s2.projects[0]?.label, "Replica Copy");

  // H11: Stale snapshot from same registration epoch cannot resurrect offline host
  const ignored = receiveHostOverviewSnapshot(makeSnap("srv-primary", "primary", 1000, "Stale Primary"), 1);
  assert.equal(ignored, false);
  assert.equal(computeCrossHostOverviewState().canWrite, false);

  // H12: Placeholder "local" serverId is rejected
  assert.equal(receiveHostOverviewSnapshot(makeSnap("local", "primary", 5000, "Bad Local"), 1), false);

  // H11: Two online primaries trigger multiPrimaryConflict and degrade strictly to read-only!
  receiveHostOverviewSnapshot(makeSnap("srv-primary-a", "primary", 3000, "Primary A"), 2);
  receiveHostOverviewSnapshot(makeSnap("srv-primary-b", "primary", 4000, "Primary B"), 3);
  const sConflict = computeCrossHostOverviewState();
  assert.equal(sConflict.multiPrimaryConflict, true);
  assert.equal(sConflict.canWrite, false);
  assert.equal(sConflict.primaryHostId, null);

  // Propagates captureDispatchMode and captureStatusUnavailable from active snapshot
  resetOverviewStoreForTests();
  receiveHostOverviewSnapshot(
    {
      ...makeSnap("srv-rep", "replica", 5000, "Replica Copy"),
      captureDispatchMode: "scheduled",
      captureStatusUnavailable: true,
    },
    4,
  );
  assert.equal(computeCrossHostOverviewState().captureStatusUnavailable, true);
  receiveHostOverviewSnapshot(
    { ...makeSnap("srv-sched", "primary", 6000, "Scheduled Copy"), captureDispatchMode: "scheduled" },
    5,
  );
  assert.equal(computeCrossHostOverviewState().captureDispatchMode, "scheduled");
  assert.equal(computeCrossHostOverviewState().captureStatusUnavailable, false);

  // F14: primary subscription drop (unsettled) or all-offline cached snapshot MUST disable writes and flag captureStatusUnavailable!
  markHostOverviewUnsettled("srv-sched", 5);
  const unsettled = computeCrossHostOverviewState();
  assert.equal(unsettled.canWrite, false);
  assert.equal(unsettled.captureStatusUnavailable, true);

  markHostOverviewOffline("srv-sched", 5);
  const allOffline = computeCrossHostOverviewState();
  assert.equal(allOffline.canWrite, false);
  assert.equal(allOffline.primaryOfflineReadOnly, true);
  assert.equal(allOffline.captureStatusUnavailable, true);
});

test("a mounted v2 host stays readable and participates in primary selection during a rolling upgrade", () => {
  const key = Symbol.for("paseo-ask-inbox.overview-store.v2");
  const previous = Reflect.get(globalThis, key);
  const snapshot = makeSnap("srv-a", "primary", 1000, "Original");
  const slot = { serverId: "srv-a", snapshot, receivedAtMs: 1000, online: true, registration: 1 };
  const slots = new Map([["srv-a", slot]]);
  const visible: string[][] = [];
  // Mounted v2 listeners read snapshot.enabled directly, even during registration.
  const listeners = new Set([() => {
    visible.push(Array.from(slots.values()).filter((s) => s.snapshot.enabled).map((s) => s.serverId));
  }]);
  Reflect.set(globalThis, key, { slots, listeners, cachedState: null });
  try {
    beginOverviewConnection(2);
    assert.equal(computeCrossHostOverviewState().projects[0]?.label, "Original");
    visible.length = 0;
    registerOverviewHost("srv-b", 2);
    endOverviewConnection(2);
    assert.deepEqual(visible.at(-1), ["srv-a"]);
    assert.equal(computeCrossHostOverviewState().recoveryReady, false);

    receiveHostOverviewSnapshot(makeSnap("srv-b", "primary", 2000, "New"), 2);
    assert.deepEqual(visible.at(-1), ["srv-a", "srv-b"]);
    assert.equal(computeCrossHostOverviewState().multiPrimaryConflict, true);
    assert.equal(computeCrossHostOverviewState().canWrite, false);

    markHostOverviewOffline("srv-b", 2);
    assert.equal(computeCrossHostOverviewState().recoveryReady, true);
    beginOverviewConnection(3);
    registerOverviewHost("srv-a", 3);
    endOverviewConnection(3);
    markHostOverviewOffline("srv-a", 1);
    assert.equal(receiveHostOverviewSnapshot(snapshot, 1), false);
    assert.equal(computeCrossHostOverviewState().recoveryReady, false);
    receiveHostOverviewSnapshot(makeSnap("srv-a", "primary", 3000, "Upgraded"), 3);
    assert.equal(computeCrossHostOverviewState().recoveryReady, true);
    assert.equal(computeCrossHostOverviewState().projects[0]?.label, "Upgraded");
  } finally {
    Reflect.set(globalThis, key, previous);
  }
});

test("an older bundle can publish a snapshot and refill the v2 cache after the first upgrade", () => {
  resetOverviewStoreForTests();
  const snapshot = makeSnap("srv-a", "primary", 1000, "Original");
  receiveHostOverviewSnapshot(snapshot, 1);
  const { recoveryReady, pendingCaptureCount, ...legacyCache } = computeCrossHostOverviewState();
  beginOverviewConnection(2);
  const key = Symbol.for("paseo-ask-inbox.overview-store.v2");
  const shared = Reflect.get(globalThis, key);
  shared.slots.set("srv-a", { serverId: "srv-a", snapshot, receivedAtMs: 1000, online: true, registration: 1 });
  shared.cachedState = legacyCache;
  const pending = computeCrossHostOverviewState();
  assert.equal(pending.recoveryReady, false);
  assert.equal(pending.pendingCaptureCount, 0);
  assert.equal(computeCrossHostOverviewState(), pending);
  endOverviewConnection(2);
  assert.equal(computeCrossHostOverviewState().recoveryReady, true);
});

test("a first registration stays loading even when another v2 reader caches the placeholder as disabled", () => {
  resetOverviewStoreForTests();
  beginOverviewConnection(1);
  registerOverviewHost("srv-a", 1);
  endOverviewConnection(1);
  const shared = Reflect.get(globalThis, Symbol.for("paseo-ask-inbox.overview-store.v2"));
  shared.cachedState = { ...computeCrossHostOverviewState(), isLoading: false };
  const loading = computeCrossHostOverviewState();
  assert.equal(loading.isLoading, true);
  assert.equal(computeCrossHostOverviewState(), loading);
  receiveHostOverviewSnapshot({ ...makeSnap("srv-a", "readonly", 0, "Disabled"), enabled: false }, 1);
  const disabled = computeCrossHostOverviewState();
  assert.equal(disabled.isLoading, false);
  assert.equal(disabled.canWrite, false);
  assert.equal(computeCrossHostOverviewState(), disabled);
});
