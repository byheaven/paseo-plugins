import assert from "node:assert/strict";
import { beforeEach, mock, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildGoalConfirmDeliveryMessageId,
  computeGoalConfirmDecisionDigest,
  type GoalConfirmDecision,
} from "../shared/goal-confirm";
import { computeGoalContentHash } from "../shared/project-overview";
import { DEFAULT_ASK_INBOX_CONFIG, type AskInboxConfig } from "../shared/settings";
import { GoalConfirmService } from "../server/goal-confirm-service";
import { ProjectOverviewService } from "../server/project-overview-service";

mock.module("react-native", () => ({
  Platform: { OS: "web" },
}));
mock.module("@getpaseo/plugin/client", () => ({
  useRpc: () => async () => null,
}));

const {
  cancelPendingGoalConfirmIntent,
  flushGoalConfirmCard,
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
  markHostOverviewOffline,
  receiveHostOverviewSnapshot,
  resetOverviewStoreForTests,
} = await import("./overview-store");
const { connectInboxHostRpc, resetRpcBridgeForTests } = await import("./rpc-bridge");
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

test("Cross-host orchestrator: replica card -> CAS lock -> primary offline queue -> upgrade gate -> primary flush -> agent delivery + multi-host isolation", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ask-inbox-gconf-xhost-"));
  const primaryHome = join(dir, "primary-home");
  const replicaHome = join(dir, "replica-home");
  const overviewPath = join(dir, "projects-overview.md");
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
    const replicaConfirmService = new GoalConfirmService({ paseoHome: replicaHome });
    const primaryConfirmService = new GoalConfirmService({ paseoHome: primaryHome });

    const deliveredMessages: Array<{ messageId?: string; text: string }> = [];
    let failNextDelivery = true;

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
          queue: { list: async () => ({ items: [] }) },
          timeline: {
            refetch: async () => ({
              entries: deliveredMessages.map((m) => ({
                item: { type: "user_message", messageId: m.messageId, text: m.text },
              })),
              error: null,
            }),
          },
          send: async (text: string, opts?: { messageId?: string }) => {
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
    const posted = await tool.execute(
      {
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
            proposedTitle: "Ship v1 to 10 external users",
          },
        ],
      },
      {
        agent: { id: "agent-review-replica", workspaceId: "wks-replica", title: "个人复盘", provider: "antigravity" } as never,
        paseo: fakeReplicaPaseo,
      } as never,
    );
    const cardId = (posted.structuredContent as { cardId: string }).cardId;
    const replicaSnap1 = await replicaConfirmService.getSnapshot(fakeReplicaPaseo);
    const card = replicaSnap1.cards.find((c) => c.cardId === cardId)!;
    assert(card);

    syncKnownHostSummaries([
      { serverId: "srv-replica", label: "Replica", status: "online" },
      { serverId: "srv-primary", label: "Primary", status: "offline" },
    ]);
    const releaseReplica = connectInboxHostRpc({
      paseo: fakeReplicaPaseo,
      rpc: async (def: { name: string }, input: never) => {
        if (def.name === "ask-inbox.goal-confirm.commit-intent") return replicaConfirmService.commitIntent(input);
        if (def.name === "ask-inbox.goal-confirm.claim-dispatch") return replicaConfirmService.claimDispatch(input);
        if (def.name === "ask-inbox.goal-confirm.cancel-intent") return replicaConfirmService.cancelIntent(input);
        if (def.name === "ask-inbox.goal-confirm.record-partial") return replicaConfirmService.recordPartial(input);
        if (def.name === "ask-inbox.goal-confirm.settle") return replicaConfirmService.settle(input, fakeReplicaPaseo);
        if (def.name === "ask-inbox.goal-confirm.status") return replicaConfirmService.getStatus(input, fakeReplicaPaseo);
        return { failed: 0 };
      },
      subscribe: () => ({ ready: Promise.resolve(), release: async () => {} }),
      composers: () => [],
    } as never);
    await new Promise((r) => setTimeout(r, 20));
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
      1,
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

    // Primary upgrades -> flush writes Primary; first agent delivery fails -> primary-written persists!
    let primaryBatchCalls = 0;
    const releasePrimary = connectInboxHostRpc({
      paseo: fakePrimaryPaseo,
      rpc: async (def: { name: string }, input: never) => {
        if (def.name === "ask-inbox.overview.goals.confirm-batch") {
          primaryBatchCalls += 1;
          return primaryService.confirmGoalsBatch(input, fakePrimaryPaseo);
        }
        if (def.name === "ask-inbox.overview.goals.confirm-batch-status") {
          return primaryService.getConfirmBatchStatus((input as { batchId: string }).batchId);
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
    } as never);
    await new Promise((r) => setTimeout(r, 20));
    receiveHostOverviewSnapshot({ ...primarySnapRaw, fetchedAtMs: primarySnapRaw.fetchedAtMs + 10 }, 2);

    const firstFlush = await flushGoalConfirmCard(queuedCard);
    assert.equal(firstFlush.outcome, "delivery-unknown");
    assert.equal(primaryBatchCalls, 1);

    const primaryDisk = await readFile(overviewPath, "utf8");
    assert(primaryDisk.includes("### [g-1] Ship v1 to 10 external users"));
    assert(primaryDisk.includes("<!-- goal-confirm:"));

    // Canceling now is blocked because Primary already wrote
    const cardPrimaryWritten = (await replicaConfirmService.getSnapshot(fakeReplicaPaseo)).cards[0]!;
    assert.equal(cardPrimaryWritten.intent?.state, "primary-written");
    const cancelRes = await cancelPendingGoalConfirmIntent(cardPrimaryWritten);
    assert.equal(cancelRes.ok, false);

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

    releaseReplica();
    releasePrimary();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
