import assert from "node:assert/strict";
import test from "node:test";
import * as fc from "fast-check";
import type { PluginHostSummary } from "@getpaseo/plugin/client";
import type { HostInboxSnapshot } from "../shared/inbox-snapshot";
import type { HostProjectOverviewSnapshot } from "../shared/project-overview";
import {
  deriveCrossHostInboxView,
  exportDeviceInboxCache,
  getAllHostInboxSlots,
  markHostSubscriptionActive,
  noteHostConnecting,
  receiveHostSnapshot,
  resetCrossHostStoreForTests,
  syncKnownHostSummaries,
} from "./cross-host-store";
import {
  beginOverviewConnection,
  computeCrossHostOverviewState,
  endOverviewConnection,
  markHostOverviewOffline,
  receiveHostOverviewSnapshot,
  registerOverviewHost,
  resetOverviewStoreForTests,
} from "./overview-store";

const OVERVIEW_STORE_KEY = Symbol.for("paseo-ask-inbox.overview-store.v2");
const CROSS_HOST_STORE_KEY = Symbol.for("paseo-ask-inbox.cross-host-store.v1");

function makeOverviewSnapshot(
  serverId: string,
  writeMode: "primary" | "replica",
  fetchedAtMs: number,
  omitNewerFields: boolean,
): HostProjectOverviewSnapshot {
  const base: HostProjectOverviewSnapshot = {
    serverId,
    hostLabel: `Host ${serverId}`,
    enabled: true,
    writeMode,
    captureDispatchMode: "scheduled",
    revision: `rev-${fetchedAtMs}`,
    humanRevision: `human-${fetchedAtMs}`,
    fetchedAtMs,
    projects: [],
    recentCaptures: [],
    pendingCaptureCount: 0,
  };
  if (omitNewerFields) {
    // Simulate a legacy remote daemon emitting pre-PR#71 snapshots without captureDispatchMode/pendingCaptureCount.
    const legacy = { ...base } as Record<string, unknown>;
    delete legacy.captureDispatchMode;
    delete legacy.pendingCaptureCount;
    delete legacy.humanRevision;
    return legacy as unknown as HostProjectOverviewSnapshot;
  }
  return base;
}

test("mixed-version (fast-check): overview-store survives arbitrary legacy global shapes left by pre-upgrade desktop windows", () => {
  const g = globalThis as Record<symbol, unknown>;

  fc.assert(
    fc.property(
      fc.record({
        hasPendingConnections: fc.boolean(),
        hasCachedLegacyDisabled: fc.boolean(),
        hasPreExistingHostSlot: fc.boolean(),
        legacySlotNullSnapshot: fc.boolean(),
        omitNewerSnapshotFields: fc.boolean(),
      }),
      (shape) => {
        const legacySlots = new Map<string, unknown>();
        if (shape.hasPreExistingHostSlot) {
          legacySlots.set("srv-legacy", {
            serverId: "srv-legacy",
            snapshot: shape.legacySlotNullSnapshot ? null : { enabled: false, fetchedAtMs: 0 },
            receivedAtMs: 0,
            online: true,
            registration: 1,
          });
        }

        const legacyStore: Record<string, unknown> = {
          slots: legacySlots,
          listeners: new Set<() => void>(),
          cachedState: shape.hasCachedLegacyDisabled
            ? {
                enabled: false,
                isLoading: false,
                primaryHostId: null,
                activeHostId: null,
                activeHostLabel: null,
                writeMode: "readonly",
                canWrite: false,
                primaryOfflineReadOnly: false,
                multiPrimaryConflict: false,
                revision: "",
                humanRevision: "",
                projects: [],
                recentCaptures: [],
                fetchedAtMs: 0,
              }
            : null,
        };
        if (shape.hasPendingConnections) {
          legacyStore.pendingConnections = new Set<number>();
        }
        g[OVERVIEW_STORE_KEY] = legacyStore;

        try {
          // Live hot-upgrade sequence: register connection, read before first snapshot, then receive snapshot.
          beginOverviewConnection(2);
          registerOverviewHost("srv-primary", 2);
          const beforeFirst = computeCrossHostOverviewState();
          // Must never report false disabled before any real snapshot arrives!
          assert.equal(beforeFirst.isLoading, true);
          assert.equal(beforeFirst.enabled, false);
          assert.equal(beforeFirst.recoveryReady, false);

          const snap = makeOverviewSnapshot(
            "srv-primary",
            "primary",
            1_000,
            shape.omitNewerSnapshotFields,
          );
          assert.equal(receiveHostOverviewSnapshot(snap, 2), true);

          // While connection 2 is still unsettled, recoveryReady must stay false.
          const midConnect = computeCrossHostOverviewState();
          assert.equal(midConnect.enabled, true);
          assert.equal(midConnect.canWrite, true);
          assert.equal(midConnect.recoveryReady, false);

          endOverviewConnection(2);
          const ready = computeCrossHostOverviewState();
          assert.equal(ready.enabled, true);
          assert.equal(ready.primaryHostId, "srv-primary");
          assert.equal(ready.canWrite, true);
          assert.ok(typeof ready.pendingCaptureCount === "number");
          assert.ok(ready.humanRevision.length > 0);

          markHostOverviewOffline("srv-primary", 2);
          const offline = computeCrossHostOverviewState();
          assert.equal(offline.canWrite, false);
          assert.equal(offline.primaryOfflineReadOnly, true);
        } finally {
          delete g[OVERVIEW_STORE_KEY];
          resetOverviewStoreForTests();
        }
      },
    ),
    { numRuns: 32, seed: 20261223 },
  );
});

test("mixed-version (fast-check): cross-host-store backfills any subset of missing legacy global fields without throwing or losing live slots", () => {
  const g = globalThis as Record<symbol, unknown>;
  const optionalKeys = [
    "version",
    "cacheDirtyVersion",
    "remotePositions",
    "authoritativeLiveFingerprints",
    "hostSummaries",
    "connectingSinceMs",
    "connectingTimedOut",
    "settledAt",
    "dismissedAgents",
    "pendingReadOps",
    "pendingReadTombstones",
    "subscriptionUnsupported",
    "subscriptionActive",
    "listeners",
    "webHydrated",
    "now",
  ] as const;

  fc.assert(
    fc.property(
      fc.subarray([...optionalKeys]),
      fc.boolean(),
      (keptKeys, omitRevision) => {
        const kept = new Set<string>(keptKeys);
        const partial: Record<string, unknown> = {
          slots: new Map(),
        };
        if (kept.has("version")) partial.version = 3;
        if (kept.has("cacheDirtyVersion")) partial.cacheDirtyVersion = 1;
        if (kept.has("remotePositions")) partial.remotePositions = new Map();
        if (kept.has("authoritativeLiveFingerprints")) partial.authoritativeLiveFingerprints = new Map();
        if (kept.has("hostSummaries")) partial.hostSummaries = new Map();
        if (kept.has("connectingSinceMs")) partial.connectingSinceMs = new Map();
        if (kept.has("connectingTimedOut")) partial.connectingTimedOut = new Set();
        if (kept.has("settledAt")) partial.settledAt = new Map();
        if (kept.has("dismissedAgents")) partial.dismissedAgents = new Map();
        if (kept.has("pendingReadOps")) partial.pendingReadOps = new Map();
        if (kept.has("pendingReadTombstones")) partial.pendingReadTombstones = new Map();
        if (kept.has("subscriptionUnsupported")) partial.subscriptionUnsupported = new Set();
        if (kept.has("subscriptionActive")) partial.subscriptionActive = new Set();
        if (kept.has("listeners")) partial.listeners = new Set();
        if (kept.has("webHydrated")) partial.webHydrated = false;
        if (kept.has("now")) partial.now = () => 10_000;

        g[CROSS_HOST_STORE_KEY] = partial;
        try {
          const hosts: PluginHostSummary[] = [
            { serverId: "srv-a", label: "Host A", status: "online" },
          ];
          syncKnownHostSummaries(hosts);
          noteHostConnecting("srv-a", 1_000);
          markHostSubscriptionActive("srv-a", true);

          const snap: HostInboxSnapshot = {
            serverId: "srv-a",
            hostLabel: "Host A",
            generatedAtMs: 5_000,
            ...(omitRevision ? {} : { revision: 2 }),
            items: [],
            primaryReturnTarget: null,
          };
          receiveHostSnapshot(snap, "subscription");

          const view = deriveCrossHostInboxView({ hosts, slots: getAllHostInboxSlots() });
          assert.equal(view.hasReadyOnlineHost, true);
          assert.equal(view.items.length, 0);
          const exported = exportDeviceInboxCache();
          assert.ok(exported.hosts["srv-a"], "upgraded store must retain received host slot in cache export");
        } finally {
          delete g[CROSS_HOST_STORE_KEY];
          resetCrossHostStoreForTests();
        }
      },
    ),
    { numRuns: 32, seed: 20261224 },
  );
});
