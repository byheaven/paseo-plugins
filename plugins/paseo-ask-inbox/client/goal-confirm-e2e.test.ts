import assert from "node:assert/strict";
import { beforeEach, mock, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  buildGoalConfirmDeliveryMessageId,
  computeGoalConfirmDecisionDigest,
  expectedGoalConfirmHash,
  goalConfirmCardSchema,
  type GoalConfirmCard,
  type GoalConfirmDecision,
} from "../shared/goal-confirm";
import { computeGoalContentHash } from "../shared/project-overview";
import { DEFAULT_ASK_INBOX_CONFIG, type AskInboxConfig } from "../shared/settings";
import { GoalConfirmService } from "../server/goal-confirm-service";
import { ProjectOverviewService } from "../server/project-overview-service";

const Container = ({ children }: { children?: ReactNode }) => children ?? null;
mock.module("react-native", () => ({
  Platform: { OS: "web" },
  View: Container,
  Text: Container,
  Pressable: Container,
}));
mock.module("@getpaseo/plugin/client/ui", () => ({
  Icon: () => null,
  TextInput: () => null,
  useToast: () => ({ show() {} }),
}));
mock.module("@getpaseo/plugin/client", () => ({
  useRpc: () => async () => null,
}));

const {
  cancelPendingGoalConfirmIntent,
  flushGoalConfirmCard,
  recheckGoalConfirmDeliveryStatus,
  resetGoalConfirmAutoFlushForTests,
  submitGoalConfirmCard,
} = await import("./goal-confirm-orchestrator");
const {
  clearHostGoalConfirmSnapshot,
  getAllPendingGoalConfirmCards,
  receiveHostGoalConfirmSnapshot,
  resetGoalConfirmStoreForTests,
} = await import("./goal-confirm-store");
const {
  computeCrossHostOverviewState,
  markHostOverviewOffline,
  markHostOverviewUnsettled,
  receiveHostOverviewSnapshot,
  resetOverviewStoreForTests,
} = await import("./overview-store");
const { connectInboxHostRpc, resetRpcBridgeForTests } = await import("./rpc-bridge");
const { GoalConfirmCardPanel } = await import("./goal-confirm-card");
const { resetCrossHostStoreForTests, syncKnownHostSummaries } = await import("./cross-host-store");

function makePrimaryConfig(overviewPath: string): AskInboxConfig {
  return {
    ...DEFAULT_ASK_INBOX_CONFIG,
    projectOverview: {
      ...DEFAULT_ASK_INBOX_CONFIG.projectOverview,
      enabled: true,
      writeMode: "primary",
      overviewPath,
      captureTimeZone: "Asia/Singapore",
      projects: [
        {
          key: "alpha",
          label: "Alpha",
          order: 1,
          teamRepo: false,
          botMatch: "AlphaBot",
          matchPrimaryBot: false,
          githubSources: [],
        },
        {
          key: "beta",
          label: "Beta",
          order: 2,
          teamRepo: false,
          botMatch: "BetaBot",
          matchPrimaryBot: false,
          githubSources: [],
        },
      ],
    },
  };
}

function makeDecision(partial: Omit<GoalConfirmDecision, "decisionDigest">): GoalConfirmDecision {
  return {
    ...partial,
    decisionDigest: computeGoalConfirmDecisionDigest({
      itemId: partial.itemId,
      projectKey: partial.projectKey,
      goalId: partial.goalId,
      action: partial.action,
      title: partial.title,
      note: partial.note,
      horizon: partial.horizon,
      period: partial.period,
    }),
  };
}

beforeEach(() => {
  resetOverviewStoreForTests();
  resetGoalConfirmStoreForTests();
  resetRpcBridgeForTests();
  resetCrossHostStoreForTests();
  resetGoalConfirmAutoFlushForTests();
});

const journeys = [
  "receipt after unrelated edits",
  "receipt rejected",
  "receipt board conflict",
  "receipt transport failure",
  "canceled before reconnect",
  "ledger fails across reconnects",
  "automatic receipt after reconnect",
  "receipt accepted into the queue before timeout",
  "receipt on an older timeline page",
  "disconnected before write",
  "disconnected after write",
  "reconnect during write",
  "empty watermark",
  "specific watermark",
  "legacy omitted watermark",
] as const;

for (const journey of journeys) {
  test(`Cross-host goal confirmation: ${journey}`, () => exerciseJourney(journey));
}

async function exerciseJourney(journey: typeof journeys[number]) {
  const dir = await mkdtemp(join(tmpdir(), "ask-inbox-gconf-xhost-"));
  const primaryHome = join(dir, "primary-home");
  const replicaHome = join(dir, "replica-home");
  const overviewPath = join(dir, "projects-overview.md");
  const releases: Array<() => void> = [];
  const resumeWrite = Promise.withResolvers<void>();
  try {
    const gHash = computeGoalContentHash({
      title: "Ship v1",
      note: "Zero P0",
      horizon: "month",
      period: "2027-01",
    });
    await writeFile(
      overviewPath,
      [
        "## Alpha <!-- project:alpha -->",
        "- **自主状态**: active <!-- autonomy:status -->",
        "",
        "### [g-1] Ship v1",
        "- **周期**: 2027-01 <!-- goal-horizon:month period:2027-01 -->",
        "- **说明**: Zero P0",
        "- **状态**: on-track <!-- goal-status -->",
        "",
      ].join("\n"),
      "utf8",
    );

    const primaryService = new ProjectOverviewService({
      getConfig: () => makePrimaryConfig(overviewPath),
      paseoHome: primaryHome,
    });
    releases.push(() => primaryService.dispose());
    const replicaConfirmService = new GoalConfirmService({ paseoHome: replicaHome });
    const primaryConfirmService = new GoalConfirmService({ paseoHome: primaryHome });

    const deliveredMessages: Array<{ messageId?: string; text: string }> = [];
    let failNextDelivery = journey.includes("receipt") && !journey.includes("rejected") && !journey.includes("transport");
    let queueReadable = true;
    let timelineGap = false;
    let queuedId: string | undefined;
    let olderId: string | undefined;
    let deliveryAttempts = 0;
    let reject = journey === "receipt rejected";
    let unavailable = journey === "receipt transport failure";

    const fakePrimaryPaseo = {
      hosts: { list: async () => ({ self: { serverId: "srv-primary", label: "Primary" }, hosts: [] }), client: async () => null },
      agents: { list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } }) },
      workspaces: { ref: () => ({ refresh: async () => ({ id: "wks-primary", title: "Primary WS" }) }) },
    } as never;

    const fakeReplicaPaseo = {
      hosts: { list: async () => ({ self: { serverId: "srv-replica", label: "Replica" }, hosts: [] }), client: async () => null },
      agents: {
        list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } }),
        ref: () => ({
          queue: { list: async () => {
            if (!queueReadable) throw new Error("queue offline");
            return { items: queuedId ? [{ id: queuedId }] : [] };
          } },
          timeline: {
            refetch: async ({ direction }: { direction: string }) => {
              if (olderId && direction === "tail") {
                return { entries: [{ item: {}, timestamp: new Date().toISOString() }], hasOlder: true, startCursor: { seq: 10 } };
              }
              return {
                entries: olderId ? [{ item: { clientMessageId: olderId } }] : deliveredMessages.map((m) => ({
                  item: { type: "user_message", messageId: m.messageId, text: m.text },
                })),
                error: null,
                gap: timelineGap,
                hasOlder: false,
              };
            },
          },
          send: async (text: string, opts?: { messageId?: string }) => {
            deliveryAttempts += 1;
            if (reject) throw new Error("agent archived");
            if (unavailable) throw new Error("temporary transport timeout");
            if (failNextDelivery) {
              failNextDelivery = false;
              throw new Error("temporary transport timeout");
            }
            deliveredMessages.push({ messageId: opts?.messageId, text });
          },
        }),
      },
      workspaces: { ref: () => ({ refresh: async () => ({ id: "wks-replica", title: "Replica Review" }) }) },
    } as never;

    const tool = replicaConfirmService.createTool();
    const watermark = journey === "empty watermark" ? "" : journey === "specific watermark" ? gHash : undefined;
    const posted = await tool.execute(
      tool.input.parse({
        reviewLabel: "2027 年 1 月月末复盘",
        items: [
          {
            id: "i-1",
            projectKey: "alpha",
            projectLabel: "Alpha",
            operation: "review",
            goalId: "g-1",
            horizon: "month",
            period: "2027-01",
            currentTitle: "Ship v1",
            currentNote: "Zero P0",
            expectedContentHash: gHash,
            expectedConfirmHash: watermark,
            proposedTitle: "Ship v1 to 10 external users",
          },
        ],
      }),
      {
        agent: { id: "agent-review-replica", workspaceId: "wks-replica", title: "个人复盘", provider: "antigravity" } as never,
        paseo: fakeReplicaPaseo,
      } as never,
    );
    const cardId = (posted.structuredContent as { cardId: string }).cardId;
    const replicaSnap1 = await replicaConfirmService.getSnapshot(fakeReplicaPaseo);
    const card = replicaSnap1.cards.find((c) => c.cardId === cardId)!;
    assert(card);
    const restored = goalConfirmCardSchema.parse(JSON.parse(JSON.stringify(card)));
    assert.equal(expectedGoalConfirmHash(restored.items[0]!), watermark);

    syncKnownHostSummaries([
      { serverId: "srv-replica", label: "Replica", status: "online" },
      { serverId: "srv-primary", label: "Primary", status: "offline" },
    ]);
    const replicaRegistered = Promise.withResolvers<string>();
    const receiptPersisted = Promise.withResolvers<void>();
    let onReplicaAttempt: (() => void) | undefined;
    releases.push(connectInboxHostRpc({
      paseo: fakeReplicaPaseo,
      rpc: async (def: { name: string }, input: never) => {
        if (def.name === "ask-inbox.goal-confirm.commit-intent") return replicaConfirmService.commitIntent(input);
        if (def.name === "ask-inbox.goal-confirm.claim-dispatch") {
          onReplicaAttempt?.();
          return replicaConfirmService.claimDispatch(input);
        }
        if (def.name === "ask-inbox.goal-confirm.cancel-intent") return replicaConfirmService.cancelIntent(input);
        if (def.name === "ask-inbox.goal-confirm.record-partial") return replicaConfirmService.recordPartial(input);
        if (def.name === "ask-inbox.goal-confirm.settle") {
          const result = await replicaConfirmService.settle(input, fakeReplicaPaseo);
          if (result.status === "delivered") receiptPersisted.resolve();
          return result;
        }
        if (def.name === "ask-inbox.goal-confirm.status") {
          onReplicaAttempt?.();
          return replicaConfirmService.getStatus(input, fakeReplicaPaseo);
        }
        return { failed: 0 };
      },
      subscribe: () => ({ ready: Promise.resolve(), release: async () => {} }),
      composers: () => [],
    } as never, { onRegistered: replicaRegistered.resolve }));
    await replicaRegistered.promise;
    assert(receiveHostGoalConfirmSnapshot(replicaSnap1, 1));
    receiveHostOverviewSnapshot(
      {
        serverId: "srv-replica",
        hostLabel: "Replica",
        fetchedAtMs: Date.now(),
        enabled: true,
        writeMode: "replica",
        revision: "replica-1",
        projects: [],
        recentCaptures: [],
      },
    );

    // Submit while primary offline -> CAS lock on replica, queued-offline, zero delivery to asking agent
    const dec = makeDecision({
      itemId: "i-1",
      projectKey: "alpha",
      projectLabel: "Alpha",
      goalId: "g-1",
      action: "update",
      title: "Ship v1 to 10 external users",
      note: "Zero P0",
      horizon: "month",
      period: "2027-01",
      expectedContentHash: gHash,
      expectedConfirmHash: expectedGoalConfirmHash(restored.items[0]!),
    });
    const offlineSubmit = await submitGoalConfirmCard(card, [dec]);
    assert.equal(offlineSubmit.outcome, "queued-offline");
    assert.equal(deliveredMessages.length, 0);

    // Second device with stale expectedIntentVersion=0 is rejected by CAS
    const staleCas = await replicaConfirmService.commitIntent({
      cardId: card.cardId,
      openedAt: card.openedAt,
      expectedIntentVersion: 0,
      decisions: [dec],
    });
    assert.equal(staleCas.ok, false);

    if (journey.endsWith("watermark")) {
      const confirmation = await primaryService.confirmGoalsBatch({
        batchId: "earlier", reviewLabel: "Earlier review",
        decisions: [makeDecision({ ...dec, title: "Ship v1", action: "keep", expectedConfirmHash: "" })],
      }, fakePrimaryPaseo);
      assert.equal(confirmation.appliedCount, 1);
      failNextDelivery = false;
    }

    // Primary comes online WITHOUT goalConfirmBatch capability -> blocked with upgrade-required
    const primarySnapRaw = await primaryService.getSnapshot(fakePrimaryPaseo);
    const oldPrimarySnap = { ...primarySnapRaw, overviewCapabilities: undefined };
    syncKnownHostSummaries([
      { serverId: "srv-replica", label: "Replica", status: "online" },
      { serverId: "srv-primary", label: "Primary", status: "online" },
    ]);
    receiveHostOverviewSnapshot(oldPrimarySnap, 1);
    const queuedCard = (await replicaConfirmService.getSnapshot(fakeReplicaPaseo)).cards[0]!;
    const upgradeGate = await flushGoalConfirmCard(queuedCard);
    assert.equal(upgradeGate.outcome, "upgrade-required");
    assert.equal(deliveredMessages.length, 0);

    let primaryBatchCalls = 0;
    let reconciliations = 0;
    let failQuery = false;
    let wrongBatch = false;
    const primaryRegistered = Promise.withResolvers<string>();
    const writeStarted = Promise.withResolvers<void>();
    releases.push(connectInboxHostRpc({
      paseo: fakePrimaryPaseo,
      rpc: async (def: { name: string }, input: never) => {
        if (def.name === "ask-inbox.overview.goals.confirm-batch") {
          primaryBatchCalls += 1;
          if (primaryBatchCalls === 1) {
            if (journey.startsWith("disconnected") || journey === "reconnect during write") {
              writeStarted.resolve();
              await resumeWrite.promise;
              if (journey !== "disconnected after write") throw new Error("disconnected");
            }
            if (journey === "disconnected after write") {
              await primaryService.confirmGoalsBatch(input, fakePrimaryPaseo);
              throw new Error("lost write response");
            }
          }
          return primaryService.confirmGoalsBatch(input, fakePrimaryPaseo);
        }
        if (def.name === "ask-inbox.overview.goals.confirm-batch-status") {
          reconciliations += 1;
          if (failQuery) throw new Error("ledger unavailable");
          const batch = await primaryService.getConfirmBatchStatus((input as { batchId: string }).batchId);
          return wrongBatch ? { ...batch, batchId: "another" } : batch;
        }
        if (def.name === "ask-inbox.overview.goals.cancel-batch") {
          return primaryService.cancelConfirmBatch((input as { batchId: string }).batchId);
        }
        if (def.name === "ask-inbox.overview.snapshot") {
          return primaryService.getSnapshot(fakePrimaryPaseo, { force: true });
        }
        return { failed: 0 };
      },
      subscribe: () => ({ ready: Promise.resolve(), release: async () => {} }),
      composers: () => [],
    } as never, { onRegistered: primaryRegistered.resolve }));
    await primaryRegistered.promise;
    assert(receiveHostOverviewSnapshot(primarySnapRaw));

    const refresh = async () => {
      const cards = await replicaConfirmService.getSnapshot(fakeReplicaPaseo);
      assert(receiveHostGoalConfirmSnapshot(cards, 1));
    };
    const reconnect = async () => {
      markHostOverviewUnsettled("srv-primary");
      assert(!computeCrossHostOverviewState().canWrite);
      const snapshot = await primaryService.getSnapshot(fakePrimaryPaseo, { force: true });
      assert(receiveHostOverviewSnapshot(snapshot));
      assert(computeCrossHostOverviewState().recoveryReady);
    };
    const refreshReplicaConnection = async () => {
      clearHostGoalConfirmSnapshot("srv-replica", 2);
      assert(receiveHostGoalConfirmSnapshot(await replicaConfirmService.getSnapshot(fakeReplicaPaseo), 3));
    };
    const observeAutomaticFlush = async (card: GoalConfirmCard, trigger: () => Promise<void>) => {
      let attempt: ReturnType<typeof flushGoalConfirmCard> | undefined;
      onReplicaAttempt = () => {
        onReplicaAttempt = undefined;
        // The transport has seen the automatic request, so the public action joins that in-flight attempt.
        attempt = flushGoalConfirmCard(card);
      };
      try {
        await trigger();
        // Let the connection notification reach the transport before looking for an attempt to join.
        await setImmediate();
        await attempt;
      } finally {
        onReplicaAttempt = undefined;
      }
    };

    if (journey.startsWith("disconnected") || journey === "reconnect during write") {
      await refresh();
      await writeStarted.promise;
      assert.equal(primaryBatchCalls, 1);
      if (journey !== "reconnect during write") {
        resumeWrite.resolve();
        assert.equal((await flushGoalConfirmCard(queuedCard)).outcome, "error");
        const checks = reconciliations;
        await refresh();
        await refresh();
        assert.equal(reconciliations, checks);
        failQuery = true;
        await reconnect();
        assert.equal((await flushGoalConfirmCard(queuedCard)).outcome, "error");
        assert.equal(primaryBatchCalls, 1);
        failQuery = false;
      }
      await reconnect();
      resumeWrite.resolve();
      await receiptPersisted.promise;
      assert.equal(deliveredMessages.length, 1);
      const current = (await replicaConfirmService.getStatus(card, fakeReplicaPaseo)).card!;
      assert.equal(current.status, "settled");
      assert.equal(current.settledBatchId, queuedCard.intent!.batchId);
      assert.equal(deliveredMessages[0]!.messageId, current.deliveryMessageId);
      assert.equal(primaryBatchCalls, journey === "disconnected after write" ? 1 : 2);
      assert.equal(deliveryAttempts, 1);
      assert((await readFile(overviewPath, "utf8")).includes("Ship v1 to 10 external users"));
      return;
    }

    if (journey === "canceled before reconnect" || journey === "ledger fails across reconnects") {
      failQuery = journey.startsWith("ledger");
      if (!failQuery) await primaryService.cancelConfirmBatch(queuedCard.intent!.batchId);
      await observeAutomaticFlush(queuedCard, refresh);
      assert.equal(reconciliations, 1);
      for (let n = 0; n < 6; n++) {
        await observeAutomaticFlush(queuedCard, reconnect);
      }
      await observeAutomaticFlush(queuedCard, refreshReplicaConnection);
      assert.equal(reconciliations, failQuery ? 3 : 1);
      assert.equal(primaryBatchCalls, 0);
      assert.equal(deliveryAttempts, 0);
      if (failQuery) {
        failQuery = false;
        assert.equal((await flushGoalConfirmCard(queuedCard)).outcome, "settled");
        assert.equal(deliveredMessages.length, 1);
      }
      return;
    }

    const beforeFlush = await readFile(overviewPath, "utf8");
    const firstFlush = await flushGoalConfirmCard(queuedCard);
    if (journey.endsWith("watermark")) {
      if (journey === "empty watermark") {
        assert.equal(firstFlush.outcome, "partial-conflict");
        assert.equal(await readFile(overviewPath, "utf8"), beforeFlush);
        assert.equal(deliveredMessages.length, 0);
        const current = (await replicaConfirmService.getSnapshot(fakeReplicaPaseo)).cards[0]!;
        const expected = expectedGoalConfirmHash(current.items[0]!, current.intent!.conflicts[0]);
        assert.equal(expected, gHash);
        const retry = await submitGoalConfirmCard(current, [{ ...dec, expectedConfirmHash: expected }]);
        assert.equal(retry.outcome, "settled");
      } else {
        assert.equal(firstFlush.outcome, "settled");
      }
      assert.equal(deliveredMessages.length, 1);
      assert((await readFile(overviewPath, "utf8")).includes("Ship v1 to 10 external users"));
      return;
    }
    assert.equal(firstFlush.outcome, reject ? "delivery-rejected" : "delivery-unknown");
    assert.equal(primaryBatchCalls, 1);

    const primaryDisk = await readFile(overviewPath, "utf8");
    assert(primaryDisk.includes("### [g-1] Ship v1 to 10 external users"));
    assert(primaryDisk.includes("<!-- goal-confirm:"));

    // Canceling now is blocked because Primary already wrote
    const cardPrimaryWritten = (await replicaConfirmService.getSnapshot(fakeReplicaPaseo)).cards[0]!;
    assert.equal(cardPrimaryWritten.intent?.state, "primary-written");
    const cancelRes = await cancelPendingGoalConfirmIntent(cardPrimaryWritten);
    assert.equal(cancelRes.ok, false);

    assert.equal(cardPrimaryWritten.intent?.primaryHostId, "srv-primary");
    const panel = (pending = cardPrimaryWritten) => renderToStaticMarkup(createElement(GoalConfirmCardPanel, {
      card: pending, compact: true, theme: { colors: { surface1: "#fff", accent: "#168" } } as never,
    }));
    const newer = primaryDisk + "\n## Beta <!-- project:beta -->\n### [g-1] Other\n";
    if (journey === "receipt accepted into the queue before timeout" || journey === "receipt on an older timeline page") {
      if (journey === "receipt on an older timeline page") olderId = cardPrimaryWritten.deliveryMessageId;
      else queuedId = cardPrimaryWritten.deliveryMessageId;
      assert.equal((await flushGoalConfirmCard(cardPrimaryWritten)).outcome, "settled");
      assert.equal(deliveryAttempts, 1);
      assert.equal(primaryBatchCalls, 1);
      return;
    }
    if (reject || unavailable || journey === "receipt board conflict") {
      const conflict = journey === "receipt board conflict";
      await refresh();
      if (conflict) await writeFile(overviewPath, newer.replace("Ship v1", "Edited"));
      const before = reconciliations;
      for (let n = 0; n < 6; n++) {
        await observeAutomaticFlush(cardPrimaryWritten, reconnect);
      }
      await observeAutomaticFlush(cardPrimaryWritten, refreshReplicaConnection);
      assert.equal(reconciliations - before, conflict ? 1 : reject ? 0 : 3);
      assert.equal(deliveryAttempts, unavailable ? 4 : 1);
      assert.equal(deliveredMessages.length, 0);
      assert.equal(primaryBatchCalls, 1);
      reject = unavailable = false;
      await writeFile(overviewPath, newer);
      assert.equal((await flushGoalConfirmCard(cardPrimaryWritten)).outcome, "settled");
      assert.equal(deliveredMessages.length, 1);
      return;
    }
    if (journey === "automatic receipt after reconnect") {
      await refresh();
      assert.equal(deliveryAttempts, 1);
      await writeFile(overviewPath, newer);
      await reconnect();
      await receiptPersisted.promise;
      assert.equal(deliveredMessages.length, 1);
      assert.equal((await replicaConfirmService.getStatus(card, fakeReplicaPaseo)).status, "delivered");
      assert.equal(primaryBatchCalls, 1);
      assert.equal(deliveredMessages[0]!.messageId, cardPrimaryWritten.deliveryMessageId);
      assert.equal(await readFile(overviewPath, "utf8"), newer);
      return;
    }

    await writeFile(overviewPath, newer);
    assert.equal((await recheckGoalConfirmDeliveryStatus(cardPrimaryWritten)).status, "pending-delivery");
    assert.equal(deliveryAttempts, 1);
    // A stale but exact cached revision cannot vouch for a changed goal.
    for (const edited of [
      newer.replace("Ship v1", "Edited"),
      newer.replace("on-track", "done"),
      newer.replace("goal-confirm:", "stale-confirm:"),
      newer.replace("### [g-1]", "### [g-other]"),
    ]) {
      await writeFile(overviewPath, edited);
      assert.equal((await flushGoalConfirmCard(cardPrimaryWritten)).outcome, "board-conflict");
      assert.equal((await recheckGoalConfirmDeliveryStatus(cardPrimaryWritten)).status, "unknown");
      assert.match(panel(), /alpha\/g-1.*暂停发送回执/);
      assert.equal(deliveryAttempts, 1);
      assert.equal(await readFile(overviewPath, "utf8"), edited);
    }
    await writeFile(overviewPath, newer);
    const wrongHost = { ...cardPrimaryWritten, intent: { ...cardPrimaryWritten.intent!, primaryHostId: "other" } };
    assert.equal((await flushGoalConfirmCard(wrongHost)).outcome, "error");
    assert.match(panel(wrongHost), /连回原主机/);
    wrongBatch = true;
    assert.equal((await flushGoalConfirmCard(cardPrimaryWritten)).outcome, "board-refresh-pending");
    wrongBatch = false;
    queueReadable = false;
    assert.equal((await flushGoalConfirmCard(cardPrimaryWritten)).outcome, "delivery-unknown");
    queueReadable = true;
    timelineGap = true;
    assert.equal((await flushGoalConfirmCard(cardPrimaryWritten)).outcome, "delivery-unknown");
    timelineGap = false;
    assert.equal(deliveryAttempts, 1);

    // Retry flush skips Primary write (primaryBatchCalls stays 1) and delivers exact messageId
    const retryFlush = await flushGoalConfirmCard(cardPrimaryWritten);
    assert.equal(retryFlush.outcome, "settled");
    assert.equal(primaryBatchCalls, 1);
    assert.equal(deliveredMessages.length, 1);
    assert.equal(
      deliveredMessages[0]!.messageId,
      buildGoalConfirmDeliveryMessageId(card.cardId, card.openedAt),
    );
    assert(deliveredMessages[0]!.text.includes("Ship v1 to 10 external users"));

    assert.equal(await readFile(overviewPath, "utf8"), newer);
    assert.equal((await flushGoalConfirmCard(cardPrimaryWritten)).outcome, "settled");
    assert.doesNotMatch(panel(), /暂停发送回执/);
    assert.equal(deliveryAttempts, 2);

    // Multi-host isolation & single-host offline degradation on goal-confirm-store
    const primaryTool = primaryConfirmService.createTool();
    await primaryTool.execute(
      {
        reviewLabel: "独立复盘",
        items: [{ projectKey: "beta", projectLabel: "Beta", operation: "add", currentTitle: "New Beta Goal", horizon: "week", period: "2027-W01" }],
      },
      { agent: { id: "agent-primary", workspaceId: "wks-primary", title: "ReviewBot", provider: "antigravity" } as never, paseo: fakePrimaryPaseo } as never,
    );
    const snapPrimaryCards = await primaryConfirmService.getSnapshot(fakePrimaryPaseo);
    const snapReplicaCards = await replicaConfirmService.getSnapshot(fakeReplicaPaseo);
    receiveHostGoalConfirmSnapshot(snapPrimaryCards, 1);
    receiveHostGoalConfirmSnapshot(snapReplicaCards, 1);
    assert.equal(getAllPendingGoalConfirmCards().length, 1);
    assert.equal(getAllPendingGoalConfirmCards()[0]!.serverId, "srv-primary");
    clearHostGoalConfirmSnapshot("srv-replica", 2);
    assert.equal(getAllPendingGoalConfirmCards().length, 1);
    markHostOverviewOffline("srv-primary", 2);

  } finally {
    for (const release of releases.reverse()) release();
    resumeWrite.resolve();
    await rm(dir, { recursive: true, force: true });
  }
}
