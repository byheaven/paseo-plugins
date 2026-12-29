import assert from "node:assert/strict";
import test from "node:test";
import type { PluginHostSummary } from "@getpaseo/plugin/client";
import {
  INBOX_CACHE_TTL_MS,
  LIVE_SETTLEMENT_GRACE_MS,
  boundSnapshotForCache,
  pruneDeviceInboxCache,
} from "../shared/inbox-cache";
import type { HostInboxSnapshot } from "../shared/inbox-snapshot";
import type { ErrorInboxItem, ReportInboxItem, TextQuestionInboxItem } from "../shared/types";
import {
  HOST_SYNC_SOFT_TIMEOUT_MS,
  attachWebInboxCacheLifecycle,
  clearPendingReportRead,
  clearSettledInboxItems,
  deriveCrossHostInboxView,
  exportDeviceInboxCache,
  flushInboxSnapshotCache,
  getAllHostInboxSlots,
  getDismissedAgentsMap,
  getPendingReadOpsMap,
  getPendingReportReadOps,
  getSettledAtMap,
  hydrateDeviceInboxCache,
  markHostSubscriptionActive,
  markHostSyncFailed,
  markHostSyncing,
  markHostSyncTimeout,
  receiveHostSnapshot,
  recordDismissedAgentQuestions,
  recordPendingReportRead,
  recordSettledInboxItem,
  resetCrossHostStoreForTests,
  syncKnownHostSummaries,
  shouldHoldAbsentSelectedFingerprint,
  type HostInboxSlot,
  type WebInboxCacheStorageAdapter,
} from "./cross-host-store";

function makeErrorItem(
  serverId: string,
  hostLabel: string,
  id: string,
  askedAt: number,
): ErrorInboxItem {
  return {
    fingerprint: `err:${serverId}:${id}`,
    kind: "error",
    serverId,
    hostLabel,
    agentId: id,
    workspaceId: "wks-1",
    agentTitle: `Task ${id}`,
    workspaceTitle: "Workflow",
    provider: "better-paseo-antigravity",
    projectKey: "workflow",
    projectLabel: "Workspace",
    projectOrder: 40,
    isBot: false,
    scheduleId: null,
    askedAt,
    errorMessage: "Failed",
    occurredAtIso: new Date(askedAt).toISOString(),
    turnId: "turn-1",
  };
}

test("old host updates cannot restore resolved items across a daemon restart", () => {
  resetCrossHostStoreForTests();
  const hosts = [{ serverId: "local", label: "Office", status: "online" }] as const;
  const item = makeErrorItem("local", "Office", "build", 50);
  const visible = () => deriveCrossHostInboxView({ hosts, slots: getAllHostInboxSlots() }).items;
  const snapshot = (instanceId: string, revision: number, generatedAtMs: number, items: HostInboxSnapshot["items"]) =>
    ({ ...makeSnapshot("local", "Office", items, generatedAtMs), instanceId, revision });

  receiveHostSnapshot(snapshot("first", 8, 300, [item]), "subscription");
  receiveHostSnapshot(snapshot("first", 9, 300, []), "subscription");
  receiveHostSnapshot(snapshot("first", 8, 301, [item]), "subscription");
  assert.deepEqual(visible(), []);

  receiveHostSnapshot(snapshot("second", 1, 100, [item]), "subscription");
  assert.deepEqual(visible(), [item]);
  receiveHostSnapshot(snapshot("first", 10, 400, []), "subscription");
  assert.deepEqual(visible(), [item]);
  receiveHostSnapshot(snapshot("second", 2, 101, []), "subscription");
  assert.deepEqual(visible(), []);
});

function makeTextQuestionItem(
  serverId: string,
  hostLabel: string,
  agentId: string,
  askedAt: number,
): TextQuestionInboxItem {
  return {
    fingerprint: `text:${serverId}:${agentId}:${askedAt}:qhash`,
    kind: "text-question",
    replySource: "standalone",
    serverId,
    hostLabel,
    agentId,
    workspaceId: "wks-q",
    agentTitle: `Question ${agentId}`,
    workspaceTitle: "Alpha",
    provider: "claude",
    projectKey: "alpha",
    projectLabel: "Alpha",
    projectOrder: 10,
    isBot: false,
    scheduleId: null,
    askedAt,
    questions: [
      {
        id: "q-1",
        number: 1,
        title: "Proceed?",
        options: [{ letter: "A", label: "Yes", recommended: true }],
        multiSelect: false,
        allowCustom: true,
      },
    ],
    precedingContext: "",
    replyPromptSummary: "",
    replyText: "❓ 待你回复\nProceed?",
  };
}

function makeReportItem(
  serverId: string,
  hostLabel: string,
  agentId: string,
  askedAt: number,
  body = "Daily summary",
): ReportInboxItem {
  return {
    fingerprint: `report:${serverId}:${agentId}:${askedAt}:rhash`,
    kind: "report",
    serverId,
    hostLabel,
    agentId,
    workspaceId: "wks-r",
    agentTitle: `Report ${agentId}`,
    workspaceTitle: "Output",
    provider: "better-paseo-antigravity",
    projectKey: "output",
    projectLabel: "Reading",
    projectOrder: 30,
    isBot: false,
    scheduleId: "sched-1",
    askedAt,
    replyText: body,
    summary: body.slice(0, 80),
    blocks: [{ id: "b-1", kind: "paragraph", markdown: body, quoteText: body.slice(0, 80) }],
    lastReplyAtIso: new Date(askedAt).toISOString(),
  };
}

function makeSnapshot(
  serverId: string,
  hostLabel: string,
  items: HostInboxSnapshot["items"],
  generatedAtMs = 1_000,
  primaryReturnTarget: HostInboxSnapshot["primaryReturnTarget"] = null,
): HostInboxSnapshot {
  return {
    serverId,
    hostLabel,
    generatedAtMs,
    revision: Math.max(1, Math.floor(generatedAtMs)),
    items,
    primaryReturnTarget,
  };
}

function makeMemoryWebCacheAdapter(initialRaw: string | null = null): {
  adapter: WebInboxCacheStorageAdapter;
  getRaw: () => string | null;
  triggerStorageEvent: (raw: string | null) => void;
} {
  let raw = initialRaw;
  let onStorageChange: ((next: string | null) => void) | null = null;
  return {
    adapter: {
      isWeb: () => true,
      readRaw: () => raw,
      writeRaw: (next) => {
        raw = next;
      },
      registerLifecycle: (handlers) => {
        onStorageChange = handlers.onStorageChange;
        return () => {
          onStorageChange = null;
        };
      },
    },
    getRaw: () => raw,
    triggerStorageEvent: (next) => {
      raw = next;
      onStorageChange?.(next);
    },
  };
}

const THREE_HOSTS: PluginHostSummary[] = [
  { serverId: "srv_host_a", label: "Host A", status: "online" },
  { serverId: "srv_host_b", label: "Host B", status: "online" },
  { serverId: "srv_host_c", label: "Host C", status: "online" },
];

test("renders items from fast host immediately while slow host is syncing or timed out", () => {
  const slots = new Map<string, HostInboxSlot>([
    [
      "srv_host_b",
      {
        serverId: "srv_host_b",
        phase: "ready",
        source: "subscription",
        snapshot: makeSnapshot("srv_host_b", "Host B", [makeErrorItem("srv_host_b", "Host B", "a1", 500)]),
        startedAtMs: 100,
        updatedAtMs: 140,
      },
    ],
    [
      "srv_host_a",
      {
        serverId: "srv_host_a",
        phase: "syncing",
        source: "subscription",
        snapshot: null,
        startedAtMs: 100,
        updatedAtMs: 0,
      },
    ],
    [
      "srv_host_c",
      {
        serverId: "srv_host_c",
        phase: "timeout",
        source: "subscription",
        snapshot: null,
        startedAtMs: 100,
        updatedAtMs: 5100,
      },
    ],
  ]);

  const view = deriveCrossHostInboxView({ hosts: THREE_HOSTS, slots, nowMs: 5_200 });
  assert.equal(view.items.length, 1);
  assert.equal(view.items[0]?.agentId, "a1");
  assert.equal(view.isLoading, false);
  assert.equal(view.canRefreshOnlineHosts, true);
  assert.deepEqual(view.syncingHostLabels, ["Host A"]);
  assert.deepEqual(view.hostIssues, [{ serverId: "srv_host_c", label: "Host C", reason: "timeout" }]);
});

test("an inactive peer never holds an empty inbox or the primary return path", () => {
  const now = 10_000;
  resetCrossHostStoreForTests({ now: () => now });
  const target = { serverId: "srv_host_a", agentId: "nova-1", label: "Nova" };
  receiveHostSnapshot(makeSnapshot("srv_host_a", "Host A", [], now, target), "subscription");
  receiveHostSnapshot(makeSnapshot("srv_host_b", "Host B", [], now), "subscription");

  for (const status of ["connecting", "idle", "offline", "error"] as const) {
    const hosts = [...THREE_HOSTS.slice(0, 2), { ...THREE_HOSTS[2]!, status }];
    syncKnownHostSummaries(hosts);
    for (const nowMs of [now, now + HOST_SYNC_SOFT_TIMEOUT_MS * 3]) {
      const view = deriveCrossHostInboxView({ hosts, slots: getAllHostInboxSlots(), nowMs });
      assert.equal(view.items.length, 0);
      assert.equal(view.isLoading, false);
      assert.equal(view.isFetching, false);
      assert.equal(view.canRefreshOnlineHosts, true);
      assert.deepEqual(view.primaryReturnTarget, target);
      assert.deepEqual(view.syncingHosts, []);
      assert.deepEqual(view.hostIssues, []);
    }
  }
});

test("unchanged cached questions stay in place as online hosts arrive in either order", () => {
  const now = 100_000;
  const hosts = THREE_HOSTS.slice(0, 2);
  const snapshots = hosts.map(({ serverId, label }, i) =>
    makeSnapshot(serverId, label, [makeTextQuestionItem(serverId, label, "same", now - (1 - i) * 100)], now));
  const ids = hosts.map(h => h.serverId);
  for (const first of [0, 1]) {
    resetCrossHostStoreForTests({ now: () => now });
    hydrateDeviceInboxCache({
      hosts: Object.fromEntries(snapshots.map(snapshot => [snapshot.serverId, { savedAtMs: now, snapshot }])),
      settledAt: {}, dismissedAgents: {}, pendingReads: {},
    });
    const view = () => deriveCrossHostInboxView({ hosts, slots: getAllHostInboxSlots(), nowMs: now });
    const order = () => view().items.map(i => i.serverId);
    assert.deepEqual(order(), ids);
    for (const id of ids) markHostSyncing(id, "subscription");
    receiveHostSnapshot(snapshots[first]!, "subscription");
    assert.deepEqual(order(), ids);
    assert.equal(view().hostStates.get(ids[first]!)?.canMutate, true);
    assert.equal(view().hostStates.get(ids[1 - first]!)?.canMutate, false);
    if (first === 1) {
      markHostSyncTimeout(ids[0]!);
      assert.deepEqual(order(), [...ids].reverse());
    }
    receiveHostSnapshot(snapshots[1 - first]!, "subscription");
    assert.deepEqual(order(), ids);
  }
});

test("live questions precede cached ones across disconnect and reconnect until a new snapshot", () => {
  const nowMs = 100_000;
  resetCrossHostStoreForTests({ now: () => nowMs });
  const laptop = makeTextQuestionItem("srv_host_a", "Host A", "cached", nowMs);
  const online = makeTextQuestionItem("srv_host_b", "Host B", "active", nowMs - 100);
  const view = (status: PluginHostSummary["status"]) => {
    const hosts = [{ ...THREE_HOSTS[0]!, status }, THREE_HOSTS[1]!];
    syncKnownHostSummaries(hosts);
    return deriveCrossHostInboxView({ hosts, slots: getAllHostInboxSlots(), nowMs });
  };
  view("online");
  receiveHostSnapshot(makeSnapshot("srv_host_a", "Host A", [laptop], nowMs), "subscription");
  receiveHostSnapshot(makeSnapshot("srv_host_b", "Host B", [online], nowMs), "subscription");
  const before = view("online");
  assert.equal(before.hostStates.get(laptop.serverId)?.canMutate, true);
  for (const status of ["offline", "connecting", "online"] as const) {
    const during = view(status);
    assert.deepEqual(during.items.map((i) => i.agentId), ["active", "cached"]);
    assert.equal(during.hostStates.get(laptop.serverId)?.canMutate, false);
    assert.equal(during.hostStates.get(laptop.serverId)?.isCachedDisplay, true);
    assert.deepEqual(during.hostIssues, []);
  }
  receiveHostSnapshot(makeSnapshot("srv_host_a", "Host A", [laptop], nowMs + 1), "subscription");
  assert.equal(view("online").hostStates.get(laptop.serverId)?.canMutate, true);
});

test("card selection is never pinned by an unrelated syncing host", () => {
  const syncingHosts = [{ serverId: "srv_host_c", label: "Host C", kind: "syncing" as const }];

  // Selected card belonged to Host A (already synced & cleared) while Host C is syncing -> do not hold stale selection.
  assert.equal(
    shouldHoldAbsentSelectedFingerprint("card:srv_host_a:agent-1:c1", syncingHosts),
    false,
  );
  // Selected card belongs to Host C while Host C is still syncing -> hold only until Host C times out.
  assert.equal(
    shouldHoldAbsentSelectedFingerprint("card:srv_host_c:agent-9:c2", syncingHosts),
    true,
  );
  // Once Host C times out (removed from syncingHosts) -> release immediately.
  assert.equal(shouldHoldAbsentSelectedFingerprint("card:srv_host_c:agent-9:c2", []), false);
});

test("exits syncing state once slow host times out and merges late snapshot seamlessly when it arrives", () => {
  const hosts: PluginHostSummary[] = [
    { serverId: "srv_host_a", label: "Host A", status: "online" },
    { serverId: "srv_host_c", label: "Host C", status: "online" },
  ];
  const slots = new Map<string, HostInboxSlot>([
    [
      "srv_host_a",
      {
        serverId: "srv_host_a",
        phase: "ready",
        source: "subscription",
        snapshot: makeSnapshot("srv_host_a", "Host A", []),
        startedAtMs: 100,
        updatedAtMs: 150,
      },
    ],
    [
      "srv_host_c",
      {
        serverId: "srv_host_c",
        phase: "timeout",
        source: "subscription",
        snapshot: null,
        startedAtMs: 100,
        updatedAtMs: 5100,
      },
    ],
  ]);

  const timedOutView = deriveCrossHostInboxView({ hosts, slots, nowMs: 5_200 });
  assert.equal(timedOutView.isLoading, false);
  assert.equal(timedOutView.syncingHostLabels.length, 0);
  assert.deepEqual(timedOutView.hostIssues, [{ serverId: "srv_host_c", label: "Host C", reason: "timeout" }]);

  slots.set("srv_host_c", {
    serverId: "srv_host_c",
    phase: "ready",
    source: "subscription",
    snapshot: makeSnapshot("srv_host_c", "Host C", [makeErrorItem("srv_host_c", "Host C", "late-1", 900)]),
    startedAtMs: 100,
    updatedAtMs: 7000,
  });

  const recoveredView = deriveCrossHostInboxView({ hosts, slots, nowMs: 7_100 });
  assert.equal(recoveredView.isLoading, false);
  assert.equal(recoveredView.hostIssues.length, 0);
  assert.equal(recoveredView.items.length, 1);
  assert.equal(recoveredView.items[0]?.agentId, "late-1");
});

test("hydrates per-host local snapshot cache for instant launch, keeps cache read-only, and supersedes cache on authoritative live sync", () => {
  let now = 100_000;
  const webMem = makeMemoryWebCacheAdapter();
  resetCrossHostStoreForTests({ now: () => now, webAdapter: webMem.adapter });
  const release = attachWebInboxCacheLifecycle(webMem.adapter);

  const hostAItem = makeErrorItem("srv_host_a", "Host A", "host-a-1", now - 10_000);
  const hostCItem = makeTextQuestionItem("srv_host_c", "Host C", "host-c-1", now - 5_000);
  receiveHostSnapshot(makeSnapshot("srv_host_a", "Host A", [hostAItem], now), "subscription", now);
  receiveHostSnapshot(makeSnapshot("srv_host_c", "Host C", [hostCItem], now), "subscription", now);
  flushInboxSnapshotCache();
  release();

  const savedRaw = webMem.getRaw();
  assert.ok(savedRaw, "expected local snapshot cache to be persisted");

  // Simulate cold app relaunch 2 minutes later: Host A online+syncing, Host C stuck connecting.
  now += 120_000;
  const relaunchMem = makeMemoryWebCacheAdapter(savedRaw);
  resetCrossHostStoreForTests({ now: () => now, webAdapter: relaunchMem.adapter });
  const releaseRelaunch = attachWebInboxCacheLifecycle(relaunchMem.adapter);

  const hosts: PluginHostSummary[] = [
    { serverId: "srv_host_a", label: "Host A", status: "online" },
    { serverId: "srv_host_c", label: "Host C", status: "connecting" },
  ];
  markHostSyncing("srv_host_a", "subscription", now);

  // Frame 1: cached items from BOTH Host A and Host C render immediately with isLoading === false.
  const launchView = deriveCrossHostInboxView({
    hosts,
    slots: getAllHostInboxSlots(),
    settledAt: getSettledAtMap(),
    dismissedAgents: getDismissedAgentsMap(),
    nowMs: now,
  });
  assert.equal(launchView.isLoading, false);
  assert.equal(launchView.hasHydratedCache, true);
  assert.equal(launchView.items.length, 2);
  assert.equal(launchView.hostStates.get("srv_host_c")?.isCachedDisplay, true);
  assert.equal(launchView.hostStates.get("srv_host_c")?.canMutate, false);
  assert.equal(launchView.hostStates.get("srv_host_a")?.canMutate, false);

  // Authoritative empty live snapshot arrives for Host A -> replaces Host A's cached item completely (no resurrection).
  now += 200;
  receiveHostSnapshot(makeSnapshot("srv_host_a", "Host A", [], now), "subscription", now);

  const afterPrimarySync = deriveCrossHostInboxView({
    hosts,
    slots: getAllHostInboxSlots(),
    settledAt: getSettledAtMap(),
    dismissedAgents: getDismissedAgentsMap(),
    nowMs: now + HOST_SYNC_SOFT_TIMEOUT_MS,
  });
  assert.equal(afterPrimarySync.items.length, 1);
  assert.equal(afterPrimarySync.items[0]?.serverId, "srv_host_c");
  assert.deepEqual(afterPrimarySync.hostIssues, []);

  // Late mobile AsyncStorage hydration must NEVER overwrite Host A's authoritative live empty snapshot.
  const staleMobileCache = JSON.parse(savedRaw!);
  hydrateDeviceInboxCache(staleMobileCache);
  const afterLateHydrate = deriveCrossHostInboxView({
    hosts,
    slots: getAllHostInboxSlots(),
    settledAt: getSettledAtMap(),
    dismissedAgents: getDismissedAgentsMap(),
    nowMs: now + HOST_SYNC_SOFT_TIMEOUT_MS + 100,
  });
  assert.equal(
    afterLateHydrate.items.some((item) => item.serverId === "srv_host_a"),
    false,
    "late cache hydration must never overwrite authoritative live snapshot",
  );

  releaseRelaunch();
});

test("settled and dismissed items never resurrect across reload or stale cache merge, while explicit History restore clears tombstones", () => {
  let now = 500_000;
  const webMem = makeMemoryWebCacheAdapter();
  resetCrossHostStoreForTests({ now: () => now, webAdapter: webMem.adapter });
  const release = attachWebInboxCacheLifecycle(webMem.adapter);

  const reportItem = makeReportItem("srv_host_a", "Host A", "rep-1", now - 5_000);
  const questionItem = makeTextQuestionItem("srv_host_a", "Host A", "q-agent", now - 4_000);
  const initialSnapshot = makeSnapshot("srv_host_a", "Host A", [reportItem, questionItem], now);
  receiveHostSnapshot(initialSnapshot, "subscription", now);
  flushInboxSnapshotCache();
  const preSettlementCache = exportDeviceInboxCache();

  // Settle report and dismiss question on this device.
  now += 500;
  recordSettledInboxItem("srv_host_a", reportItem.fingerprint, now);
  recordSettledInboxItem("srv_host_a", questionItem.fingerprint, now);
  recordDismissedAgentQuestions("srv_host_a", "q-agent", now, now);

  const hosts: PluginHostSummary[] = [{ serverId: "srv_host_a", label: "Host A", status: "online" }];
  const immediatelyAfter = deriveCrossHostInboxView({
    hosts,
    slots: getAllHostInboxSlots(),
    settledAt: getSettledAtMap(),
    dismissedAgents: getDismissedAgentsMap(),
    nowMs: now,
  });
  assert.equal(immediatelyAfter.items.length, 0);

  // Even an in-flight pre-settlement live push within grace window must not resurrect them.
  receiveHostSnapshot(initialSnapshot, "subscription", now + 100);
  const afterInFlightPush = deriveCrossHostInboxView({
    hosts,
    slots: getAllHostInboxSlots(),
    settledAt: getSettledAtMap(),
    dismissedAgents: getDismissedAgentsMap(),
    nowMs: now + 100,
  });
  assert.equal(afterInFlightPush.items.length, 0);

  // Persist post-settlement cache and simulate app restart + stale device cache hydration.
  const persistedAfterSettle = webMem.getRaw();
  release();

  now += 30_000;
  const restartMem = makeMemoryWebCacheAdapter(persistedAfterSettle);
  resetCrossHostStoreForTests({ now: () => now, webAdapter: restartMem.adapter });
  const releaseRestart = attachWebInboxCacheLifecycle(restartMem.adapter);
  hydrateDeviceInboxCache(preSettlementCache);

  const afterRestartView = deriveCrossHostInboxView({
    hosts,
    slots: getAllHostInboxSlots(),
    settledAt: getSettledAtMap(),
    dismissedAgents: getDismissedAgentsMap(),
    nowMs: now,
  });
  assert.equal(afterRestartView.items.length, 0, "settled/dismissed items must not resurrect after restart");

  // Explicitly restoring from History clears local tombstone so the next live snapshot shows the item again.
  clearSettledInboxItems({
    serverId: "srv_host_a",
    fingerprintPrefixes: ["report:srv_host_a:rep-1:"],
  });
  now += LIVE_SETTLEMENT_GRACE_MS + 1_000;
  receiveHostSnapshot(makeSnapshot("srv_host_a", "Host A", [reportItem], now), "subscription", now);
  const afterRestore = deriveCrossHostInboxView({
    hosts,
    slots: getAllHostInboxSlots(),
    settledAt: getSettledAtMap(),
    dismissedAgents: getDismissedAgentsMap(),
    nowMs: now,
  });
  assert.equal(afterRestore.items.length, 1);
  assert.equal(afterRestore.items[0]?.fingerprint, reportItem.fingerprint);

  releaseRestart();
});

test("workspace activity survives a cold start and follows each host independently", () => {
  const now = 10_000;
  const hosts: PluginHostSummary[] = [
    { serverId: "a", label: "A", status: "online" },
    { serverId: "b", label: "B", status: "online" },
  ];
  const snapshot = (host: string, time: number) => ({
    ...makeSnapshot(host, host, [], now),
    workspaceActivityAtMs: { common: time },
  });
  const read = () => deriveCrossHostInboxView({
    hosts, slots: getAllHostInboxSlots(), nowMs: now,
  }).workspaceActivityByHost;
  resetCrossHostStoreForTests({ now: () => now });
  receiveHostSnapshot(snapshot("a", 600), "subscription");
  receiveHostSnapshot(snapshot("b", 900), "subscription");
  const cache = exportDeviceInboxCache();
  resetCrossHostStoreForTests({ now: () => now });
  hydrateDeviceInboxCache(cache);
  markHostSyncing("a", "subscription");
  assert.equal(read().get("a")?.byWorkspace.common, 600);
  assert.equal(read().get("b")?.byWorkspace.common, 900);
  receiveHostSnapshot(snapshot("a", 950), "subscription");
  assert.equal(read().get("a")?.byWorkspace.common, 950);
  receiveHostSnapshot(makeSnapshot("a", "A", [], now), "fallback");
  assert.equal(read().get("a")?.byWorkspace.common, 950);
  receiveHostSnapshot(makeSnapshot("b", "B", [], now), "subscription");
  assert.equal(read().has("b"), false);
  assert.equal(read().get("a")?.byWorkspace.common, 950);
  resetCrossHostStoreForTests();
});

test("an awaited agent counts only on its live host, never from a cache or stale revision", () => {
  const now = 10_000;
  const snapshot = {
    ...makeSnapshot("a", "A", [], now), workspaceActivityAtMs: {}, awaitingWorkspaceIds: ["common"],
  };
  const read = (status = "online") => deriveCrossHostInboxView({
    hosts: [{ serverId: "a", label: "A", status }], slots: getAllHostInboxSlots(), nowMs: now,
  }).workspaceActivityByHost.get("a")?.awaiting?.has("common") ?? false;
  resetCrossHostStoreForTests({ now: () => now });
  receiveHostSnapshot(snapshot, "subscription");
  assert.equal(read(), true);
  assert.equal(read("offline"), false);
  assert.equal(boundSnapshotForCache(snapshot).awaitingWorkspaceIds, undefined);
  markHostSubscriptionActive("a", false);
  assert.equal(read(), false);
  receiveHostSnapshot(snapshot, "subscription");
  assert.equal(read(), true);
  markHostSyncing("a", "subscription");
  assert.equal(read(), false);
  receiveHostSnapshot({ ...snapshot, revision: snapshot.revision + 1, awaitingWorkspaceIds: [] }, "subscription");
  receiveHostSnapshot(snapshot, "subscription");
  assert.equal(read(), false);
  resetCrossHostStoreForTests();
});

test("the device cache keeps cards ahead of optional workspace activity", () => {
  const snapshot = makeSnapshot("a", "A", [makeErrorItem("a", "A", "one", 500)]);
  const bounded = boundSnapshotForCache({
    ...snapshot,
    workspaceActivityAtMs: { ["w".repeat(2048)]: 400 },
  }, { maxBytes: 1024 });
  assert.deepEqual(bounded, snapshot);
});

test("enforces cache staleness TTL and storage byte/item bounds", () => {
  const now = 10_000_000;
  const staleHostSnapshot = makeSnapshot(
    "srv_old",
    "Old",
    [makeErrorItem("srv_old", "Old", "stale-1", now - INBOX_CACHE_TTL_MS - 10_000)],
    now - INBOX_CACHE_TTL_MS - 10_000,
  );
  const hugeBody = "x".repeat(40_000);
  const freshHostSnapshot = makeSnapshot(
    "srv_host_a",
    "Host A",
    [
      makeErrorItem("srv_host_a", "Host A", "err-hi", now - 1_000),
      makeReportItem("srv_host_a", "Host A", "rep-big-1", now - 2_000, hugeBody),
      makeReportItem("srv_host_a", "Host A", "rep-big-2", now - 3_000, hugeBody),
    ],
    now - 1_000,
  );

  const pruned = pruneDeviceInboxCache(
    {
      hosts: {
        srv_old: { snapshot: staleHostSnapshot, savedAtMs: now - INBOX_CACHE_TTL_MS - 1 },
        srv_host_a: { snapshot: freshHostSnapshot, savedAtMs: now - 1_000 },
      },
      settledAt: {},
      dismissedAgents: {},
      pendingReads: {},
    },
    now,
    { maxBytesPerHost: 50_000 },
  );

  assert.equal(pruned.hosts.srv_old, undefined, "expired host snapshot must be dropped");
  assert.ok(pruned.hosts.srv_host_a, "fresh host snapshot must be retained");
  assert.equal(pruned.hosts.srv_host_a.snapshot.items[0]?.agentId, "err-hi");
  assert.ok(
    pruned.hosts.srv_host_a.snapshot.items.length < 3,
    "oversized host snapshot must trim lower-priority items to stay within byte bound",
  );
});

test("cached cards survive startup but never supply a navigation destination", () => {
  const now = 100_000;
  const host = THREE_HOSTS[0]!;
  const { serverId, label } = host;
  const child = { serverId, agentId: "child", label: "Task" };
  const stale = makeSnapshot(serverId, label, [makeErrorItem(serverId, label, "task", now)], now, child);
  const oldCache = {
    hosts: { [serverId]: { savedAtMs: now, snapshot: stale } }, settledAt: {}, dismissedAgents: {}, pendingReads: {},
  };
  resetCrossHostStoreForTests({ now: () => now });
  hydrateDeviceInboxCache(oldCache);
  const view = (status: PluginHostSummary["status"]) => deriveCrossHostInboxView({
    hosts: [{ ...host, status }], slots: getAllHostInboxSlots(), nowMs: now,
  });
  for (const status of ["online", "connecting", "offline"] as const) {
    assert.equal(view(status).items.length, 1);
    assert.equal(view(status).primaryReturnTarget, null);
  }
  const bot = { serverId, agentId: "resident", label: "Assistant" };
  receiveHostSnapshot(makeSnapshot(serverId, label, [], now + 1, bot), "subscription");
  hydrateDeviceInboxCache(oldCache);
  assert.deepEqual(view("online").primaryReturnTarget, bot);
  assert.equal(view("offline").primaryReturnTarget, null);
  assert.deepEqual(exportDeviceInboxCache().hosts[serverId]?.snapshot.primaryReturnTarget, bot);
  receiveHostSnapshot(makeSnapshot(serverId, label, [], now + 2), "subscription");
  hydrateDeviceInboxCache(oldCache);
  assert.equal(view("online").primaryReturnTarget, null);
});

test("a changed live return target replaces persisted data immediately, including removal", () => {
  const { serverId, label } = THREE_HOSTS[0]!;
  const now = 100_000;
  const web = makeMemoryWebCacheAdapter();
  resetCrossHostStoreForTests({ now: () => now, webAdapter: web.adapter });
  const release = attachWebInboxCacheLifecycle(web.adapter);
  try {
    const old = { serverId, agentId: "old", label: "Task" };
    const bot = { serverId, agentId: "resident", label: "Assistant" };
    const readTarget = () => JSON.parse(web.getRaw()!).hosts[serverId].snapshot.primaryReturnTarget;
    receiveHostSnapshot(makeSnapshot(serverId, label, [], now, old), "subscription");
    flushInboxSnapshotCache();
    receiveHostSnapshot(makeSnapshot(serverId, label, [], now + 1, bot), "subscription");
    assert.deepEqual(readTarget(), bot);
    receiveHostSnapshot(makeSnapshot(serverId, label, [], now + 2), "subscription");
    assert.equal(readTarget(), null);
  } finally {
    release();
  }
});

test("pending offline report reads survive transient reconnect snapshot omissions and resist stale-tab resurrection", () => {
  let now = 50_000;
  resetCrossHostStoreForTests({ now: () => now });
  const hosts: PluginHostSummary[] = [{ serverId: "srv_host_a", label: "Host A", status: "offline" }];
  syncKnownHostSummaries(hosts);

  const report = makeReportItem("srv_host_a", "Host A", "rep-dur", now - 10_000);
  receiveHostSnapshot(makeSnapshot("srv_host_a", "Host A", [report], now - 5_000), "subscription", now - 5_000);

  // User marks read while offline -> persisted as self-contained pending op.
  recordPendingReportRead(report);
  const staleTabCache = exportDeviceInboxCache();
  assert.equal(getPendingReadOpsMap().size, 1);

  // Host reconnects, first scan fails to include the report -> pending op MUST NOT be dropped!
  hosts[0] = { serverId: "srv_host_a", label: "Host A", status: "online" };
  syncKnownHostSummaries(hosts);
  now += 2_000;
  receiveHostSnapshot(makeSnapshot("srv_host_a", "Host A", [], now), "subscription", now);
  assert.equal(getPendingReportReadOps().length, 1);

  // Second scan recovers and still lists the report -> still suppressed until host explicitly confirms!
  now += LIVE_SETTLEMENT_GRACE_MS + 5_000;
  receiveHostSnapshot(makeSnapshot("srv_host_a", "Host A", [report], now), "subscription", now);
  const viewWhilePending = deriveCrossHostInboxView({
    hosts,
    slots: getAllHostInboxSlots(),
    settledAt: getSettledAtMap(),
    dismissedAgents: getDismissedAgentsMap(),
    pendingReadOps: getPendingReadOpsMap(),
    nowMs: now,
  });
  assert.equal(viewWhilePending.items.length, 0);

  // Explicit host confirmation or mark-unread clears op with tombstone; stale tab cache cannot resurrect it.
  clearPendingReportRead(report.fingerprint, now + 10);
  assert.equal(getPendingReportReadOps().length, 0);
  hydrateDeviceInboxCache(staleTabCache);
  assert.equal(getPendingReportReadOps().length, 0);
});

test("online host whose sync failed or timed out degrades canMutate to false and marks cached display", () => {
  const now = 80_000;
  resetCrossHostStoreForTests({ now: () => now });
  const hosts: PluginHostSummary[] = [{ serverId: "srv_host_a", label: "Host A", status: "online" }];
  receiveHostSnapshot(
    makeSnapshot("srv_host_a", "Host A", [makeReportItem("srv_host_a", "Host A", "rep-1", now - 1_000)], now),
    "subscription",
    now,
  );
  markHostSyncFailed("srv_host_a", "socket closed", "subscription", now + 100);
  const view = deriveCrossHostInboxView({
    hosts,
    slots: getAllHostInboxSlots(),
    nowMs: now + 200,
  });
  assert.equal(view.hostStates.get("srv_host_a")?.canMutate, false);
  assert.equal(view.hostStates.get("srv_host_a")?.isCachedDisplay, true);
});

test("dismissing agent text-question watermark never suppresses sibling structured-question cards", () => {
  resetCrossHostStoreForTests({ now: () => 50_000 });
  const structuredCardA = {
    fingerprint: "card:host-a:agent-multi:card-a",
    kind: "structured-question" as const,
    serverId: "host-a",
    hostLabel: "Host A",
    agentId: "agent-multi",
    workspaceId: "wks-1",
    agentTitle: "Worker Bot",
    workspaceTitle: "Worker Bot",
    provider: "better-paseo-antigravity",
    projectKey: "worker-bot",
    projectLabel: "Worker Bot",
    projectOrder: 10,
    isBot: true,
    scheduleId: null,
    askedAt: 10_000,
    questions: [
      {
        id: "q-1",
        number: 1,
        title: "Card A?",
        options: [{ letter: "A", label: "Yes", recommended: true }],
        multiSelect: false,
        allowCustom: true,
      },
    ],
    precedingContext: "",
    replyPromptSummary: "",
    cardId: "card-a",
    createdAtIso: new Date(10_000).toISOString(),
    cardData: {
      cardId: "card-a",
      createdAt: new Date(10_000).toISOString(),
      questions: [
        {
          id: "q-1",
          number: 1,
          title: "Card A?",
          options: [{ letter: "A", label: "Yes", recommended: true }],
          multiSelect: false,
          allowCustom: true,
        },
      ],
      status: "pending" as const,
    },
  };
  const structuredCardB = {
    ...structuredCardA,
    fingerprint: "card:host-a:agent-multi:card-b",
    askedAt: 20_000,
    cardId: "card-b",
    createdAtIso: new Date(20_000).toISOString(),
    cardData: {
      ...structuredCardA.cardData,
      cardId: "card-b",
      createdAt: new Date(20_000).toISOString(),
    },
  };
  const textQ = makeTextQuestionItem("host-a", "Host A", "agent-multi", 20_000);

  receiveHostSnapshot(
    makeSnapshot("host-a", "Host A", [structuredCardA, structuredCardB, textQ], 49_000),
    "subscription",
    49_000,
  );

  // Dismiss only Card B by fingerprint and advance text-question dismissal watermark.
  recordSettledInboxItem("host-a", structuredCardB.fingerprint, 50_000);
  recordDismissedAgentQuestions("host-a", "agent-multi", 50_000, 50_000);

  const hosts: PluginHostSummary[] = [{ serverId: "host-a", label: "Host A", status: "online" }];
  const view = deriveCrossHostInboxView({
    hosts,
    slots: getAllHostInboxSlots(),
    settledAt: getSettledAtMap(),
    dismissedAgents: getDismissedAgentsMap(),
    pendingReadOps: getPendingReadOpsMap(),
    nowMs: 50_000,
  });

  // Card B and fallback text-question are suppressed, while sibling Card A stays visible.
  assert.deepEqual(
    view.items.map((item) => item.fingerprint),
    [structuredCardA.fingerprint],
  );

  // Cross-device reopen within 12s grace window immediately lifts suppression via reopenedAt
  // AND via reappearance after an authoritative removal snapshot.
  receiveHostSnapshot(
    makeSnapshot("host-a", "Host A", [structuredCardA], 50_500),
    "subscription",
    50_500,
  );
  const reopenedCardB = {
    ...structuredCardB,
    cardData: {
      ...structuredCardB.cardData,
      reopenedAt: new Date(51_000).toISOString(),
    },
  };
  receiveHostSnapshot(
    makeSnapshot("host-a", "Host A", [structuredCardA, reopenedCardB], 51_100),
    "subscription",
    51_100,
  );
  const afterFastReopen = deriveCrossHostInboxView({
    hosts,
    slots: getAllHostInboxSlots(),
    settledAt: getSettledAtMap(),
    dismissedAgents: getDismissedAgentsMap(),
    pendingReadOps: getPendingReadOpsMap(),
    nowMs: 51_100,
  });
  assert.deepEqual(
    afterFastReopen.items.map((item) => item.fingerprint),
    [structuredCardA.fingerprint, structuredCardB.fingerprint],
  );
});

test("an offline launch cannot resurrect text from an unverified legacy scan", () => {
  const now = 100_000;
  resetCrossHostStoreForTests({ now: () => now });
  const legacy = makeTextQuestionItem("s", "Host", "old-review", now);
  delete legacy.replySource;
  legacy.replyText = "❓ 待你回复\nReview this.";
  const error = makeErrorItem("s", "Host", "error", now);
  hydrateDeviceInboxCache({
    hosts: { s: { savedAtMs: now, snapshot: makeSnapshot("s", "Host", [legacy, error], now) } },
    settledAt: {}, dismissedAgents: {}, pendingReads: {}, pendingReadOps: {}, pendingReadTombstones: {},
  });
  assert.deepEqual(getAllHostInboxSlots().get("s")?.snapshot?.items.map(i => i.agentId), ["error"]);
});

test("cross-host primary return target preserves PA precedence and custom uniqueness across hosts", () => {
  const now = 100_000;
  resetCrossHostStoreForTests({ now: () => now });
  const hosts: PluginHostSummary[] = [
    { serverId: "host-a", label: "Host A", status: "online" },
    { serverId: "host-b", label: "Host B", status: "online" },
  ];
  const snap = (
    serverId: string,
    target: { serverId: string; agentId: string; label: string } | null,
    candidates: Array<{ serverId: string; agentId: string; label: string; source: "personal-assistants" | "custom" | "paseo-bots" }>,
  ) => ({
    ...makeSnapshot(serverId, serverId, [], now, target),
    primaryReturnCandidates: candidates,
  });

  // Case 1: Host A has custom primary, Host B has PA primary -> PA primary on B wins despite A sorting first.
  const customA = { serverId: "host-a", agentId: "custom-a", label: "Custom A" };
  const paB = { serverId: "host-b", agentId: "pa-b", label: "PA B" };
  receiveHostSnapshot(snap("host-a", customA, [{ ...customA, source: "custom" }]), "subscription", now);
  receiveHostSnapshot(snap("host-b", paB, [{ ...paB, source: "personal-assistants" }]), "subscription", now);
  assert.deepEqual(
    deriveCrossHostInboxView({ hosts, slots: getAllHostInboxSlots(), nowMs: now }).primaryReturnTarget,
    paB,
  );

  // Case 2: Host A has custom primary, Host B has custom primary -> ambiguous across hosts, returns null.
  const customB = { serverId: "host-b", agentId: "custom-b", label: "Custom B" };
  receiveHostSnapshot(snap("host-b", customB, [{ ...customB, source: "custom" }]), "subscription", now + 1);
  assert.equal(
    deriveCrossHostInboxView({ hosts, slots: getAllHostInboxSlots(), nowMs: now + 1 }).primaryReturnTarget,
    null,
  );

  // Case 3: Host A has 1 custom primary, Host B has 2 custom primaries (B.primaryReturnTarget is null) -> still null.
  const customB2 = { serverId: "host-b", agentId: "custom-b2", label: "Custom B2" };
  receiveHostSnapshot(
    snap("host-b", null, [{ ...customB, source: "custom" }, { ...customB2, source: "custom" }]),
    "subscription",
    now + 2,
  );
  assert.equal(
    deriveCrossHostInboxView({ hosts, slots: getAllHostInboxSlots(), nowMs: now + 2 }).primaryReturnTarget,
    null,
  );

  // Case 4: Host B drops its custom primaries -> Host A's single unambiguous custom primary wins.
  receiveHostSnapshot(snap("host-b", null, []), "subscription", now + 3);
  assert.deepEqual(
    deriveCrossHostInboxView({ hosts, slots: getAllHostInboxSlots(), nowMs: now + 3 }).primaryReturnTarget,
    customA,
  );
});

test("rate-limit errors are stripped from Inbox items across live/cached/legacy hosts while live-ready hosts expose rateLimitedAgentKeys", () => {
  const now = 200_000;
  resetCrossHostStoreForTests({ now: () => now });
  const hosts: PluginHostSummary[] = [
    { serverId: "host-new", label: "New Host", status: "online" },
    { serverId: "host-legacy", label: "Legacy Host", status: "online" },
    { serverId: "host-offline", label: "Offline Host", status: "offline" },
  ];
  syncKnownHostSummaries(hosts);

  const realFault = {
    ...makeErrorItem("host-new", "New Host", "agent-crash", now),
    errorMessage: "ENOSPC: no space left on device",
    failureKind: "error" as const,
  };
  const legacyRateLimit = {
    ...makeErrorItem("host-legacy", "Legacy Host", "agent-legacy-quota", now),
    errorMessage: "You've hit your 5-hour usage limit",
    failureKind: "rate_limit" as const,
  };
  const cachedRateLimit = {
    ...makeErrorItem("host-offline", "Offline Host", "agent-cached-quota", now),
    errorMessage: "You've hit your weekly usage limit",
    failureKind: "rate_limit" as const,
  };

  hydrateDeviceInboxCache({
    hosts: {
      "host-offline": {
        savedAtMs: now - 5_000,
        snapshot: {
          ...makeSnapshot("host-offline", "Offline Host", [cachedRateLimit], now - 5_000),
          rateLimitedAgentIds: ["agent-cached-quota"],
        },
      },
    },
    settledAt: {},
    dismissedAgents: {},
    pendingReads: {},
    pendingReadOps: {},
    pendingReadTombstones: {},
  });

  receiveHostSnapshot(
    {
      ...makeSnapshot("host-new", "New Host", [realFault], now),
      rateLimitedAgentIds: ["agent-new-quota"],
    },
    "subscription",
    now,
  );
  // Pre-upgrade legacy host still sends a rate_limit item in snapshot.items.
  receiveHostSnapshot(
    makeSnapshot("host-legacy", "Legacy Host", [legacyRateLimit], now),
    "subscription",
    now,
  );

  const view = deriveCrossHostInboxView({
    hosts,
    slots: getAllHostInboxSlots(),
    nowMs: now,
  });

  // Inbox visible items must contain ONLY the real fault (0 rate-limit items across all hosts).
  assert.deepEqual(
    view.items.map((item) => item.agentId),
    ["agent-crash"],
  );
  // Live-ready hosts expose rateLimitedAgentKeys (both native field and legacy-host fallback); offline host does not.
  assert.deepEqual(
    [...view.rateLimitedAgentKeys].sort(),
    ["host-legacy:agent-legacy-quota", "host-new:agent-new-quota"],
  );

  // Syncing/failed/timed-out host must not leak stale rateLimitedAgentKeys.
  markHostSyncFailed("host-new", "timeout", "rpc", now + 100);
  const degraded = deriveCrossHostInboxView({
    hosts,
    slots: getAllHostInboxSlots(),
    nowMs: now + 100,
  });
  assert.deepEqual([...degraded.rateLimitedAgentKeys], ["host-legacy:agent-legacy-quota"]);

  // Exported device cache strips rateLimitedAgentIds and cached rate_limit items.
  const exported = exportDeviceInboxCache();
  assert.equal(exported.hosts["host-new"]?.snapshot.rateLimitedAgentIds, undefined);
  assert.deepEqual(exported.hosts["host-legacy"]?.snapshot.items, []);
  assert.deepEqual(exported.hosts["host-offline"]?.snapshot.items, []);
});

test("AI-3: live host grace expiry timer never wipes offline/cached peer tombstones or resurrects peer settled items", async () => {
  let clock = 100_000;
  resetCrossHostStoreForTests({ now: () => clock });
  const hostsOnline: PluginHostSummary[] = [
    { serverId: "host-a", label: "Host A", status: "online" },
    { serverId: "host-b", label: "Host B", status: "online" },
  ];
  syncKnownHostSummaries(hostsOnline);

  const itemA = makeTextQuestionItem("host-a", "Host A", "agent-a", clock - 200);
  const itemB = makeTextQuestionItem("host-b", "Host B", "agent-b", clock - 200);

  // Settle B while online, receive pre-settlement snapshot for B, then B goes offline (cached).
  recordSettledInboxItem("host-b", itemB.fingerprint, clock);
  receiveHostSnapshot(makeSnapshot("host-b", "Host B", [itemB], clock + 10), "subscription", clock + 10);
  const hostsWithOfflineB: PluginHostSummary[] = [
    { serverId: "host-a", label: "Host A", status: "online" },
    { serverId: "host-b", label: "Host B", status: "offline" },
  ];
  syncKnownHostSummaries(hostsWithOfflineB);

  // Settle A and trigger a short grace expiry wakeup on live Host A.
  clock += 11_950;
  recordSettledInboxItem("host-a", itemA.fingerprint, clock - 11_950);
  receiveHostSnapshot(makeSnapshot("host-a", "Host A", [itemA], clock), "subscription", clock);

  // Advance clock past LIVE_SETTLEMENT_GRACE_MS and let the wakeup timer run.
  clock += 200;
  await new Promise((r) => setTimeout(r, 120));

  // Host A's live tombstone expired, but offline Host B's tombstone MUST remain intact.
  assert.equal(getSettledAtMap().has(itemA.fingerprint), false);
  assert.equal(getSettledAtMap().has(itemB.fingerprint), true);

  const view = deriveCrossHostInboxView({
    hosts: hostsWithOfflineB,
    slots: getAllHostInboxSlots(),
    settledAt: getSettledAtMap(),
    nowMs: clock,
  });
  assert.deepEqual(
    view.items.map((item) => item.fingerprint),
    [itemA.fingerprint],
  );
});
