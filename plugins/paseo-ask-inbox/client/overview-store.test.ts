import assert from "node:assert/strict";
import test from "node:test";
import type { HostProjectOverviewSnapshot } from "../shared/project-overview";
import {
  computeCrossHostOverviewState,
  markHostOverviewOffline,
  receiveHostOverviewSnapshot,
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
});
