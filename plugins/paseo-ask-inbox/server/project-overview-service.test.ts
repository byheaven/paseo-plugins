import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { OVERVIEW_BACKLOG_LABEL_KEY } from "../shared/project-overview";
import { DEFAULT_ASK_INBOX_CONFIG, type AskInboxConfig } from "../shared/settings";
import { ProjectOverviewService } from "./project-overview-service";

function makeMockPaseo(agents: Array<Record<string, unknown>>) {
  return {
    hosts: {
      list: async () => ({
        self: { serverId: "srv-primary", label: "Primary" },
        hosts: [],
      }),
      client: async () => null,
    },
    agents: {
      list: async () => ({
        entries: agents.map((agent) => ({ agent })),
        pageInfo: { hasMore: false, nextCursor: null },
      }),
    },
  } as never;
}

test("B3, B4 & B8: archived live session never marks item done; explicit settlement trips autonomous brake and reset clears it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ask-inbox-overview-svc-"));
  const paseoHome = join(dir, "paseo-home");
  const overviewPath = join(dir, "projects-overview.md");
  const capturePath = join(dir, "quick-captures.md");
  try {
    const seed = [
      "## Product <!-- project:prod -->",
      "- **主指标**: 7d Retention · 41.2% · +2.4% <!-- metric:primary updated:2026-12-20 -->",
      "- **制衡指标**: Noise · 0.6% · steady <!-- metric:counter updated:2026-12-20 -->",
      "- **自主状态**: active <!-- autonomy:status -->",
      "",
      "### [g-1] First Screen Activation",
      "- **状态**: on-track <!-- goal-status -->",
      '- [i-1] [in-progress] Experiment A <!-- meta:{"origin":"agent","autonomy":"auto","kind":"proposal","updated":"2026-12-20T08:00:00Z"} -->',
      '- [i-2] [open] Experiment B <!-- meta:{"origin":"agent","autonomy":"auto","kind":"proposal","updated":"2026-12-20T08:10:00Z"} -->',
      "",
    ].join("\n");
    await writeFile(overviewPath, seed, "utf8");

    const cfg: AskInboxConfig = {
      ...DEFAULT_ASK_INBOX_CONFIG,
      projectOverview: {
        ...DEFAULT_ASK_INBOX_CONFIG.projectOverview,
        enabled: true,
        writeMode: "primary",
        overviewPath,
        capturePath,
        captureMatchPrimaryBot: true,
        projects: [
          {
            key: "prod",
            label: "Product",
            order: 1,
            teamRepo: false,
            botMatch: "ProdBot",
            matchPrimaryBot: false,
            githubSources: [],
          },
        ],
      },
    };

    const service = new ProjectOverviewService({
      getConfig: () => cfg,
      paseoHome,
      deliverToBot: async () => ({
        botServerId: "srv-primary",
        botAgentId: "bot-prod",
        botName: "ProdBot",
      }),
    });

    // B4: Even though bound session is archived + closed, business status remains in-progress (never auto-done!)
    const paseo = makeMockPaseo([
      {
        id: "agent-archived-1",
        title: "Experiment A Runner",
        status: "closed",
        archivedAt: "2026-12-20T09:00:00Z",
        labels: { [OVERVIEW_BACKLOG_LABEL_KEY]: "md:prod:i-1" },
      },
    ]);

    const snap1 = await service.getSnapshot(paseo);
    const prod1 = snap1.projects[0]!;
    const item1 = prod1.goals[0]!.items.find((it) => it.id === "i-1")!;
    assert.equal(item1.status, "in-progress");
    assert.equal(item1.liveSession?.archived, true);
    assert.equal(prod1.brakeTripped, false);

    // B3: Dispatch i-2 -> queued; duplicate dispatch blocked without force
    const d1 = await service.dispatchExecutionItem(
      { projectKey: "prod", goalId: "g-1", itemKey: "md:prod:i-2", title: "Experiment B" },
      paseo,
    );
    assert.equal(d1.ok, true);
    assert.equal(d1.botServerId, "srv-primary");

    const dDup = await service.dispatchExecutionItem(
      { projectKey: "prod", goalId: "g-1", itemKey: "md:prod:i-2", title: "Experiment B" },
      paseo,
    );
    assert.equal(dDup.ok, false);

    // B8: Explicitly dropping both autonomous items trips the project brake
    await service.settleExecutionItem(
      { projectKey: "prod", goalId: "g-1", itemId: "i-1", status: "dropped", outcome: "dropped" },
      paseo,
    );
    await service.settleExecutionItem(
      { projectKey: "prod", goalId: "g-1", itemId: "i-2", status: "dropped", outcome: "reverted" },
      paseo,
    );

    const snap2 = await service.getSnapshot(paseo);
    assert.equal(snap2.projects[0]!.brakeTripped, true);
    assert.equal(snap2.projects[0]!.autonomyState, "paused");

    // Resetting brake restores active state
    const reset = await service.resetProjectBrake("prod", paseo);
    assert.equal(reset.ok, true);
    const snap3 = await service.getSnapshot(paseo);
    assert.equal(snap3.projects[0]!.brakeTripped, false);
    assert.equal(snap3.projects[0]!.autonomyState, "active");

    // H4: Nonexistent or already-settled items cannot be dispatched via RPC
    const badMissing = await service.dispatchExecutionItem(
      { projectKey: "prod", goalId: "g-1", itemKey: "md:prod:does-not-exist", title: "Forged" },
      paseo,
    );
    assert.equal(badMissing.ok, false);
    const badDone = await service.dispatchExecutionItem(
      { projectKey: "prod", goalId: "g-1", itemKey: "md:prod:i-1", title: "Already dropped" },
      paseo,
    );
    assert.equal(badDone.ok, false);

    // M2: Stale humanRevision rejects concurrent conflicting human goal edit
    const staleGoalEdit = await service.mutateGoal(
      {
        action: "update",
        projectKey: "prod",
        goalId: "g-1",
        title: "Stale rename",
        expectedRevision: "human:0000000000000000",
      },
      paseo,
    );
    assert.equal(staleGoalEdit.ok, false);

    // H12: Failing hosts.list() never emits placeholder "local" serverId
    let emitted = 0;
    service.subscribe(() => {
      emitted += 1;
    });
    const brokenPaseo = {
      hosts: { list: async () => { throw new Error("offline"); }, client: async () => null },
      agents: { list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } }) },
    } as never;
    const snapBroken = await service.getSnapshot(brokenPaseo);
    assert.equal(snapBroken.serverId, "");
    assert.equal(emitted, 0);

    service.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
