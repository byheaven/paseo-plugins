import assert from "node:assert/strict";
import test from "node:test";
import * as fc from "fast-check";
import type { PluginHostSummary } from "@getpaseo/plugin/client";
import { deviceInboxCacheSchema } from "../shared/inbox-cache";
import { hostInboxSnapshotSchema, type HostInboxSnapshot } from "../shared/inbox-snapshot";
import type { HostProjectOverviewSnapshot } from "../shared/project-overview";
import {
  clearHostSyncSlot,
  deriveCrossHostInboxView,
  exportDeviceInboxCache,
  getAllHostInboxSlots,
  hydrateDeviceInboxCache,
  markHostSubscriptionActive,
  receiveHostSnapshot,
  recordSettledInboxItem,
  resetCrossHostStoreForTests,
  syncKnownHostSummaries,
  type HostInboxSlot,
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
    const legacy = { ...base } as Record<string, unknown>;
    delete legacy.captureDispatchMode;
    delete legacy.pendingCaptureCount;
    delete legacy.humanRevision;
    return legacy as unknown as HostProjectOverviewSnapshot;
  }
  return base;
}

function makeValidatedLegacyInboxSnapshot(params: {
  serverId: string;
  hostLabel: string;
  revision: number;
  generatedAtMs: number;
  itemKind: "report" | "text-question";
  includeOptionalNewerFields: boolean;
}): HostInboxSnapshot {
  const baseItem = {
    fingerprint: `${params.serverId}:${params.itemKind}:agent-${params.serverId}:1`,
    serverId: params.serverId,
    hostLabel: params.hostLabel,
    agentId: `agent-${params.serverId}`,
    workspaceId: `wks-${params.serverId}`,
    agentTitle: `Agent ${params.serverId}`,
    workspaceTitle: `Workspace ${params.serverId}`,
    provider: "codex",
    projectKey: "workflow",
    projectLabel: "Workflow",
    projectOrder: 10,
    isBot: false,
    scheduleId: null,
    askedAt: params.generatedAtMs - 500,
  };

  const item =
    params.itemKind === "report"
      ? {
          ...baseItem,
          kind: "report" as const,
          replyText: `Summary from ${params.serverId}`,
          summary: `Summary from ${params.serverId}`,
          blocks: [
            {
              id: "b-1",
              kind: "paragraph" as const,
              markdown: `Summary from ${params.serverId}`,
              quoteText: `Summary from ${params.serverId}`,
            },
          ],
          lastReplyAtIso: new Date(params.generatedAtMs - 500).toISOString(),
        }
      : {
          ...baseItem,
          kind: "text-question" as const,
          replySource: "standalone" as const,
          questions: [
            {
              id: "q-1",
              number: 1,
              title: `Decision on ${params.serverId}`,
              options: [{ letter: "A", label: "Proceed", recommended: true }],
              multiSelect: false,
              allowCustom: true,
            },
          ],
          precedingContext: "Context",
          replyPromptSummary: `Decision on ${params.serverId}`,
          replyText: "1. Decision\nA. Proceed",
        };

  const raw: Record<string, unknown> = {
    serverId: params.serverId,
    hostLabel: params.hostLabel,
    generatedAtMs: params.generatedAtMs,
    revision: params.revision,
    items: [item],
    primaryReturnTarget: null,
  };
  if (params.includeOptionalNewerFields) {
    raw.instanceId = `inst-${params.serverId}`;
    raw.workspaceActivityAtMs = { [`wks-${params.serverId}`]: params.generatedAtMs };
    raw.awaitingWorkspaceIds = [`wks-${params.serverId}`];
    raw.pendingAnnotationAgentIds = [];
    raw.primaryReturnCandidates = [];
  }
  return hostInboxSnapshotSchema.parse(raw);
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
          beginOverviewConnection(2);
          registerOverviewHost("srv-primary", 2);
          const beforeFirst = computeCrossHostOverviewState();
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

test("mixed-version (fast-check): cross-host-store preserves pre-existing non-empty legacy hosts, enforces wire/cache schemas, and round-trips cache restore", () => {
  const g = globalThis as Record<symbol, unknown>;

  // Malformed wire payloads missing required `revision` must fail schema validation rather than silently entering cache.
  const malformedMissingRevision = hostInboxSnapshotSchema.safeParse({
    serverId: "srv-bad",
    hostLabel: "Host Bad",
    generatedAtMs: 5_000,
    items: [],
    primaryReturnTarget: null,
  });
  assert.equal(malformedMissingRevision.success, false, "snapshot missing required revision must fail wire schema");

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
      (keptKeys, includeOptionalNewerFields) => {
        const nowMs = Date.now();
        const legacySnap1 = makeValidatedLegacyInboxSnapshot({
          serverId: "srv-legacy-1",
          hostLabel: "Legacy Host 1",
          revision: 3,
          generatedAtMs: nowMs - 2_000,
          itemKind: "report",
          includeOptionalNewerFields: false,
        });
        const legacySnap2 = makeValidatedLegacyInboxSnapshot({
          serverId: "srv-legacy-2",
          hostLabel: "Legacy Host 2",
          revision: 5,
          generatedAtMs: nowMs - 1_500,
          itemKind: "text-question",
          includeOptionalNewerFields: false,
        });

        const preExistingSlots = new Map<string, HostInboxSlot>([
          [
            "srv-legacy-1",
            {
              serverId: "srv-legacy-1",
              phase: "ready",
              source: "subscription",
              snapshot: legacySnap1,
              snapshotFreshness: "live",
              startedAtMs: nowMs - 3_000,
              updatedAtMs: nowMs - 2_000,
            },
          ],
          [
            "srv-legacy-2",
            {
              serverId: "srv-legacy-2",
              phase: "ready",
              source: "rpc",
              snapshot: legacySnap2,
              snapshotFreshness: "live",
              startedAtMs: nowMs - 3_000,
              updatedAtMs: nowMs - 1_500,
            },
          ],
        ]);

        const kept = new Set<string>(keptKeys);
        const partial: Record<string, unknown> = {
          slots: preExistingSlots,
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
        if (kept.has("now")) partial.now = () => nowMs;

        g[CROSS_HOST_STORE_KEY] = partial;
        try {
          const hosts: PluginHostSummary[] = [
            { serverId: "srv-legacy-1", label: "Legacy Host 1", status: "online" },
            { serverId: "srv-legacy-2", label: "Legacy Host 2", status: "online" },
            { serverId: "srv-new", label: "New Host", status: "online" },
          ];
          syncKnownHostSummaries(hosts);
          markHostSubscriptionActive("srv-new", true);

          const newSnap = makeValidatedLegacyInboxSnapshot({
            serverId: "srv-new",
            hostLabel: "New Host",
            revision: 2,
            generatedAtMs: nowMs - 500,
            itemKind: "report",
            includeOptionalNewerFields,
          });
          receiveHostSnapshot(newSnap, "subscription");

          // All pre-existing legacy hosts AND the new host must remain intact.
          const slotsAfter = getAllHostInboxSlots();
          assert.ok(slotsAfter.get("srv-legacy-1")?.snapshot, "srv-legacy-1 slot was wiped during upgrade");
          assert.ok(slotsAfter.get("srv-legacy-2")?.snapshot, "srv-legacy-2 slot was wiped during upgrade");
          assert.ok(slotsAfter.get("srv-new")?.snapshot, "srv-new slot missing after receive");

          const view = deriveCrossHostInboxView({ hosts, slots: slotsAfter, nowMs });
          assert.equal(view.hasReadyOnlineHost, true);
          const itemServers = new Set(view.items.map((item) => item.serverId));
          assert.ok(itemServers.has("srv-legacy-1"), "srv-legacy-1 item lost from derived inbox view");
          assert.ok(itemServers.has("srv-legacy-2"), "srv-legacy-2 item lost from derived inbox view");
          assert.ok(itemServers.has("srv-new"), "srv-new item missing from derived inbox view");

          // Exported cache must pass production deviceInboxCacheSchema and survive clean hydrate round-trip.
          const exported = deviceInboxCacheSchema.parse(exportDeviceInboxCache());
          assert.ok(exported.hosts["srv-legacy-1"], "exported cache dropped srv-legacy-1");
          assert.ok(exported.hosts["srv-legacy-2"], "exported cache dropped srv-legacy-2");
          assert.ok(exported.hosts["srv-new"], "exported cache dropped srv-new");

          resetCrossHostStoreForTests({ now: () => nowMs });
          hydrateDeviceInboxCache(exported);
          const restoredSlots = getAllHostInboxSlots();
          assert.equal(restoredSlots.get("srv-legacy-1")?.snapshot?.items.length, 1);
          assert.equal(restoredSlots.get("srv-legacy-2")?.snapshot?.items.length, 1);
          assert.equal(restoredSlots.get("srv-new")?.snapshot?.items.length, 1);
        } finally {
          delete g[CROSS_HOST_STORE_KEY];
          resetCrossHostStoreForTests();
        }
      },
    ),
    { numRuns: 32, seed: 20261224 },
  );
});

test("host sleep, reconnect, late updates and cache restores never promote an unconfirmed peer above live work", () => {
  fc.assert(fc.property(
    fc.array(fc.constantFrom("sleep", "idle", "connecting", "online", "snapshot", "hydrate"), {
      minLength: 3, maxLength: 30,
    }),
    (events) => {
      let now = 1_000_000;
      resetCrossHostStoreForTests({ now: () => now });
      const primary = { serverId: "desk", label: "Desk", status: "online" } as const;
      const peer: PluginHostSummary = { serverId: "peer", label: "Laptop", status: "online" };
      let status: PluginHostSummary["status"] = "online";
      let fresh = true;
      const publish = (serverId: string, itemKind: "text-question" | "report") =>
        receiveHostSnapshot(makeValidatedLegacyInboxSnapshot({
          serverId, hostLabel: serverId, generatedAtMs: now, revision: now,
          itemKind, includeOptionalNewerFields: false,
        }), "subscription");
      syncKnownHostSummaries([primary, peer]);
      publish("desk", "report");
      publish("peer", "text-question");
      const cache = exportDeviceInboxCache();
      for (const event of events) {
        now += 100;
        if (event === "snapshot") {
          publish("peer", "text-question");
          fresh = status === "online";
        } else if (event === "hydrate") {
          hydrateDeviceInboxCache(cache);
        } else {
          status = event === "sleep" ? "offline" : event;
          if (status !== "online") fresh = false;
          syncKnownHostSummaries([primary, { ...peer, status }]);
        }
        const view = deriveCrossHostInboxView({
          hosts: [primary, { ...peer, status }], slots: getAllHostInboxSlots(), nowMs: now,
        });
        assert.equal(view.isLoading, false);
        assert.deepEqual(view.hostIssues, []);
        assert.equal(view.hostStates.get("peer")?.canMutate, fresh);
        assert.equal(view.items.length, 2);
        if (!fresh) assert.equal(view.items[0]?.serverId, "desk");
        if (status !== "online") assert.equal(view.isFetching, false);
      }
    },
  ), { numRuns: 90, seed: 20261220 });
});

test("mixed-version fast-failure vs late-ACK race: newer failure revision beats stale ACK and coexists with legacy host snapshots", () => {
  const now = 2_000_000;
  resetCrossHostStoreForTests({ now: () => now });
  const hosts: PluginHostSummary[] = [
    { serverId: "srv-new", label: "New Host", status: "online" },
    { serverId: "srv-old", label: "Legacy Host", status: "online" },
  ];
  syncKnownHostSummaries(hosts);

  const failedTextFp = "text:srv-new:agent-1:1999500:q";
  const newHostFailureSnap = hostInboxSnapshotSchema.parse({
    serverId: "srv-new",
    hostLabel: "New Host",
    generatedAtMs: now,
    instanceId: "inst-new",
    revision: 2,
    supportsAsyncOutbox: true,
    items: [
      {
        fingerprint: failedTextFp,
        kind: "text-question",
        replySource: "standalone",
        serverId: "srv-new",
        hostLabel: "New Host",
        agentId: "agent-1",
        workspaceId: "wks-1",
        agentTitle: "Agent 1",
        workspaceTitle: "WS 1",
        provider: "antigravity",
        projectKey: "workflow",
        projectLabel: "Workflow",
        projectOrder: 10,
        isBot: false,
        scheduleId: null,
        askedAt: now - 500,
        questions: [
          {
            id: "q-1",
            number: 1,
            title: "Ship?",
            options: [{ letter: "A", label: "Yes", recommended: true }],
            multiSelect: false,
            allowCustom: true,
          },
        ],
        precedingContext: "",
        replyPromptSummary: "Ship?",
        replyText: "1. Ship?\nA. Yes\n\n❓ 待你回复",
        deliveryError: "Quota rejected",
        deliveryFailedAt: new Date(now).toISOString(),
        deliveryAttemptId: "outbox-text-1",
        deliveryRevision: 2,
      },
    ],
    primaryReturnTarget: null,
  });

  // Failure snapshot arrives BEFORE the earlier ACK (deliveryRevision 1) settles on the client.
  receiveHostSnapshot(newHostFailureSnap, "subscription", now);
  receiveHostSnapshot(
    makeValidatedLegacyInboxSnapshot({
      serverId: "srv-old",
      hostLabel: "Legacy Host",
      revision: 1,
      generatedAtMs: now,
      itemKind: "report",
      includeOptionalNewerFields: false,
    }),
    "subscription",
    now,
  );
  recordSettledInboxItem("srv-new", failedTextFp, now + 10, 1);

  const view = deriveCrossHostInboxView({
    hosts,
    slots: getAllHostInboxSlots(),
    nowMs: now + 20,
  });
  assert.equal(view.items.length, 2);
  const surfaced = view.items.find((i) => i.fingerprint === failedTextFp);
  assert.ok(surfaced, "Late ACK with older revision must never re-suppress a failed item");
  assert.equal(surfaced.kind === "text-question" ? surfaced.deliveryError : undefined, "Quota rejected");

  clearHostSyncSlot("srv-new");
  clearHostSyncSlot("srv-old");
  resetCrossHostStoreForTests();
});

test("mixed-version wire & device cache round-trip coexists across hosts with and without supportsSpinOffTopic / spinOffTopic", () => {
  const now = 3_000_000;
  resetCrossHostStoreForTests({ now: () => now });
  const hosts: PluginHostSummary[] = [
    { serverId: "srv-new", label: "New Host", status: "online" },
    { serverId: "srv-old", label: "Legacy Host", status: "online" },
  ];
  syncKnownHostSummaries(hosts);

  const upgradedSnap = hostInboxSnapshotSchema.parse({
    serverId: "srv-new",
    hostLabel: "New Host",
    generatedAtMs: now,
    revision: 1,
    supportsAsyncOutbox: true,
    supportsSpinOffTopic: true,
    items: [
      {
        fingerprint: "card:srv-new:agent-1:card-1",
        kind: "structured-question",
        serverId: "srv-new",
        hostLabel: "New Host",
        agentId: "agent-1",
        workspaceId: "wks-1",
        agentTitle: "Agent 1",
        workspaceTitle: "WS 1",
        provider: "antigravity",
        projectKey: "workflow",
        projectLabel: "Workflow",
        projectOrder: 10,
        isBot: false,
        scheduleId: null,
        askedAt: now - 500,
        questions: [
          {
            id: "q-1",
            number: 1,
            title: "Choose?",
            options: [{ letter: "A", label: "Option A", recommended: true }],
            multiSelect: false,
            allowCustom: true,
          },
        ],
        precedingContext: "",
        replyPromptSummary: "Choose?",
        cardId: "card-1",
        createdAtIso: new Date(now - 500).toISOString(),
        cardData: {
          cardId: "card-1",
          createdAt: new Date(now - 500).toISOString(),
          status: "pending",
          questions: [
            {
              id: "q-1",
              number: 1,
              title: "Choose?",
              options: [{ letter: "A", label: "Option A", recommended: true }],
              multiSelect: false,
              allowCustom: true,
            },
          ],
          spinOffTopic: {
            title: "跨插件统一契约",
            question: "是否抽离共享模块？",
            context: "两处实现存在漂移。",
          },
        },
      },
    ],
    primaryReturnTarget: null,
  });
  const legacySnap = makeValidatedLegacyInboxSnapshot({
    serverId: "srv-old",
    hostLabel: "Legacy Host",
    revision: 1,
    generatedAtMs: now - 100,
    itemKind: "report",
    includeOptionalNewerFields: false,
  });

  receiveHostSnapshot(upgradedSnap, "subscription", now);
  receiveHostSnapshot(legacySnap, "subscription", now);

  const exported = deviceInboxCacheSchema.parse(exportDeviceInboxCache());
  resetCrossHostStoreForTests({ now: () => now });
  hydrateDeviceInboxCache(exported);
  const restored = getAllHostInboxSlots().get("srv-new")?.snapshot?.items[0];
  assert.equal(restored?.kind, "structured-question");
  assert.equal(
    restored?.kind === "structured-question" ? restored.cardData.spinOffTopic?.title : undefined,
    "跨插件统一契约",
  );
  assert.equal(getAllHostInboxSlots().get("srv-old")?.snapshot?.supportsSpinOffTopic, undefined);

  clearHostSyncSlot("srv-new");
  clearHostSyncSlot("srv-old");
  resetCrossHostStoreForTests();
});
