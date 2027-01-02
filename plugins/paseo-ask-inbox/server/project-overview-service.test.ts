import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { OVERVIEW_BACKLOG_LABEL_KEY } from "../shared/project-overview";
import { DEFAULT_ASK_INBOX_CONFIG, projectOverviewConfigSchema, type AskInboxConfig } from "../shared/settings";
import { BotHandoffPreSendError } from "./bot-handoff";
import { ProjectOverviewService } from "./project-overview-service";

function gate() {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => { open = resolve; });
  return { open, promise };
}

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
      '- [i-1] [in-progress] Experiment A <!-- meta:{"origin":"agent","autonomy":"auto","kind":"task","updated":"2026-12-20T08:00:00Z"} -->',
      '- [i-2] [open] Experiment B <!-- meta:{"origin":"agent","autonomy":"auto","kind":"task","updated":"2026-12-20T08:10:00Z"} -->',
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

    let stateDuringSend: string | undefined;
    const service = new ProjectOverviewService({
      getConfig: () => cfg,
      paseoHome,
      deliverToBot: async ({ paseo }) => {
        // Read after reservation and before acknowledgement, while the ledger is pending-send.
        const snapshot = await service.getSnapshot(paseo);
        stateDuringSend = snapshot.projects[0]!.goals[0]!.items.find((it) => it.id === "i-2")?.dispatchState;
        return { botServerId: "srv-primary", botAgentId: "bot-prod", botName: "ProdBot" };
      },
    });

    // B4: Even though bound session is archived + closed, business status remains in-progress (never auto-done!)
    const paseo = makeMockPaseo([
      {
        id: "agent-archived-1",
        title: "Experiment A Runner",
        status: "closed",
        archivedAt: "2026-12-20T09:00:00Z",
        labels: { [JSON.stringify(OVERVIEW_BACKLOG_LABEL_KEY)]: ' "md:prod:i-1" ' },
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
    assert.equal(stateDuringSend, "queued-to-bot");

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

test("Preconditions: mandatory expectedRevision, goal-scoped item dispatch & duplicate-ID rejection, typed pre-send errors, and explicit-only capture recovery", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ask-inbox-overview-precond-"));
  const paseoHome = join(dir, "paseo-home");
  const overviewPath = join(dir, "projects-overview.md");
  const capturePath = join(dir, "quick-captures.md");
  try {
    const seed = [
      "## Alpha <!-- project:alpha -->",
      "- **自主状态**: active <!-- autonomy:status -->",
      "",
      "### [g-1] Goal One",
      "- **状态**: on-track <!-- goal-status -->",
      '- [dup-1] [open] First goal task <!-- meta:{"origin":"human","autonomy":"manual","kind":"task"} -->',
      '- [u-1] [open] Unique goal one task <!-- meta:{"origin":"human","autonomy":"manual","kind":"task"} -->',
      "",
      "### [g-2] Goal Two",
      "- **状态**: on-track <!-- goal-status -->",
      '- [dup-1] [open] Second goal task <!-- meta:{"origin":"human","autonomy":"manual","kind":"task"} -->',
      '- [u-2] [open] Unique goal two task <!-- meta:{"origin":"human","autonomy":"manual","kind":"task"} -->',
      "",
    ].join("\n");
    await writeFile(overviewPath, seed, "utf8");
    await writeFile(
      capturePath,
      '# Quick Captures\n\n- [cap-pend-1] [pending] 2026-12-20T00:00:00Z <!-- capture:{"req":"r1"} -->\n  > Pending capture waiting for confirmed primary\n',
      "utf8",
    );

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
            key: "alpha",
            label: "Alpha",
            order: 1,
            teamRepo: false,
            botMatch: "AlphaBot",
            matchPrimaryBot: false,
            githubSources: [],
          },
        ],
      },
    };

    const deliveries: Array<{ prompt: string; paseo: unknown }> = [];
    let nextError: Error | null = null;
    const persistentPaseo = makeMockPaseo([]);
    const service = new ProjectOverviewService({
      getConfig: () => cfg,
      paseoHome,
      persistentPaseo,
      deliverToBot: async (p) => {
        if (nextError) {
          const e = nextError;
          nextError = null;
          throw e;
        }
        deliveries.push(p);
        return { botServerId: "srv-primary", botAgentId: "bot-alpha", botName: "AlphaBot" };
      },
    });
    const paseo = makeMockPaseo([]);

    // 1. Passive getSnapshot() MUST NOT auto-dispatch pending captures
    const passiveSnap = await service.getSnapshot(paseo);
    assert.equal(passiveSnap.pendingCaptureCount, 1);
    assert.equal(deliveries.length, 0);

    // 1b. Non-owner recover:true (allowBackgroundService: false) MUST NOT escalate to persistentPaseo
    await service.getSnapshot(paseo, { recover: true, allowBackgroundService: false });
    await Promise.resolve();
    assert.equal(deliveries.length, 0);

    // A late dispatch from the passive read must not count as explicit recovery.
    const recoveryPaseo = makeMockPaseo([]);
    const queued = gate();
    const unsubscribe = service.subscribe((snapshot) => {
      if (snapshot.recentCaptures.some((c) => c.id === "cap-pend-1" && c.status === "queued")) {
        queued.open();
      }
    });
    try {
      await service.getSnapshot(recoveryPaseo, { recover: true });
      await queued.promise;
    } finally {
      unsubscribe();
    }
    assert.equal(deliveries.length, 1);
    assert.equal(deliveries[0]?.paseo, persistentPaseo);
    assert.ok(deliveries[0]?.prompt.includes("cap-pend-1"));

    // 2. Mandatory expectedRevision on update, delete, reorder
    const noRevUpdate = await service.mutateGoal(
      { action: "update", projectKey: "alpha", goalId: "g-1", title: "Unchecked" },
      paseo,
    );
    assert.equal(noRevUpdate.ok, false);

    const noRevDelete = await service.mutateGoal(
      { action: "delete", projectKey: "alpha", goalId: "g-1" },
      paseo,
    );
    assert.equal(noRevDelete.ok, false);

    const noRevReorder = await service.mutateGoal(
      { action: "reorder", projectKey: "alpha", orderedGoalIds: ["g-2", "g-1"] },
      paseo,
    );
    assert.equal(noRevReorder.ok, false);

    // With valid humanRevision, update succeeds
    const okUpdate = await service.mutateGoal(
      {
        action: "update",
        projectKey: "alpha",
        goalId: "g-1",
        title: "Goal One Checked",
        expectedRevision: passiveSnap.humanRevision,
      },
      paseo,
    );
    assert.equal(okUpdate.ok, true);

    // 3. Duplicate item ID across goals is rejected (fail-closed)
    const dupDispatch = await service.dispatchExecutionItem(
      { projectKey: "alpha", goalId: "g-2", itemKey: "md:alpha:dup-1", title: "Second goal task" },
      paseo,
    );
    assert.equal(dupDispatch.ok, false);

    // Mismatched goalId for a unique item is also rejected
    const wrongGoalDispatch = await service.dispatchExecutionItem(
      { projectKey: "alpha", goalId: "g-1", itemKey: "md:alpha:u-2", title: "Unique goal two task" },
      paseo,
    );
    assert.equal(wrongGoalDispatch.ok, false);

    // 4. Typed BotHandoffPreSendError classifies as failed (deliveryUnknown: false), while generic Error -> deliveryUnknown: true
    nextError = new BotHandoffPreSendError("ambiguous_target", "主 Bot 存在多个匹配项，已停止投递");
    const preSendFail = await service.dispatchExecutionItem(
      { projectKey: "alpha", goalId: "g-1", itemKey: "md:alpha:u-1", title: "Unique goal one task" },
      paseo,
    );
    assert.equal(preSendFail.ok, false);
    assert.equal(preSendFail.deliveryUnknown, false);

    nextError = new Error("transport timeout");
    const unknownFail = await service.dispatchExecutionItem(
      { projectKey: "alpha", goalId: "g-2", itemKey: "md:alpha:u-2", title: "Unique goal two task" },
      paseo,
    );
    assert.equal(unknownFail.ok, false);
    assert.equal(unknownFail.deliveryUnknown, true);

    // 5. Goal delete MUST bind strictly to full file revision (rejecting humanRevision when an execution item was added concurrently)
    const snapBeforeItem = await service.getSnapshot(paseo);
    const curRaw = await (await import("node:fs/promises")).readFile(overviewPath, "utf8");
    await writeFile(
      overviewPath,
      curRaw.replace(
        "### [g-1] Goal One Checked\n",
        '### [g-1] Goal One Checked\n- [u-new] [open] Newly added concurrent task <!-- meta:{"origin":"agent","autonomy":"manual","kind":"task"} -->\n',
      ),
      "utf8",
    );
    const delWithHumanRev = await service.mutateGoal(
      {
        action: "delete",
        projectKey: "alpha",
        goalId: "g-1",
        expectedRevision: snapBeforeItem.humanRevision,
      },
      paseo,
    );
    assert.equal(delWithHumanRev.ok, false);

    // 6. Markdown dispatch with missing/empty goalId MUST fail closed
    const missingGoalDispatch = await service.dispatchExecutionItem(
      { projectKey: "alpha", itemKey: "md:alpha:u-1", title: "Unique goal one task" },
      paseo,
    );
    assert.equal(missingGoalDispatch.ok, false);

    // 7. Duplicate project sections reject dispatch AND surface overviewError
    const dupProjRaw = [
      "## Alpha First <!-- project:alpha -->",
      "### [g-1] Goal One",
      '- [u-1] [open] First project task <!-- meta:{"origin":"human","autonomy":"manual","kind":"task"} -->',
      "",
      "## Alpha Second <!-- project:alpha -->",
      "### [g-1] Goal One",
      '- [u-1] [open] Second project task <!-- meta:{"origin":"human","autonomy":"manual","kind":"task"} -->',
      "",
    ].join("\n");
    await writeFile(overviewPath, dupProjRaw, "utf8");
    const dupProjSnap = await service.getSnapshot(paseo);
    assert.ok(dupProjSnap.overviewError?.includes("重复的项目区块"));
    const dupProjDispatch = await service.dispatchExecutionItem(
      { projectKey: "alpha", goalId: "g-1", itemKey: "md:alpha:u-1", title: "Second project task" },
      paseo,
    );
    assert.equal(dupProjDispatch.ok, false);

    // 7b. BOM-prefixed duplicate project also fails closed in both snapshot and dispatch
    await writeFile(overviewPath, `\uFEFF${dupProjRaw}`, "utf8");
    const bomDupSnap = await service.getSnapshot(paseo);
    assert.ok(bomDupSnap.overviewError?.includes("重复的项目区块"));
    const bomDupDispatch = await service.dispatchExecutionItem(
      { projectKey: "alpha", goalId: "g-1", itemKey: "md:alpha:u-1", title: "Second project task" },
      paseo,
    );
    assert.equal(bomDupDispatch.ok, false);

    service.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("an older overview read cannot overwrite the cooldown published after capture recovery", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ask-inbox-overview-recovery-"));
  const capturePath = join(dir, "quick-captures.md");
  const config = {
    ...DEFAULT_ASK_INBOX_CONFIG,
    projectOverview: projectOverviewConfigSchema.parse({
      enabled: true,
      writeMode: "primary",
      capturePath,
      projects: [{
        key: "alpha", label: "Alpha",
        githubSources: [{ id: "issues", repo: "org/app", queries: [{ id: "open" }] }],
      }],
    }),
  };
  const paseo = makeMockPaseo([]);
  const summaryRead = gate();
  const cooldownPublished = gate();
  let holdNextQuery = false;
  const service = new ProjectOverviewService({
    getConfig: () => config,
    paseoHome: join(dir, "paseo-home"),
    runGh: async () => {
      // GitHub runs after the capture summary is read. Agent listing runs in parallel with it.
      if (holdNextQuery) {
        holdNextQuery = false;
        summaryRead.open();
        await cooldownPublished.promise;
      }
      return "[]";
    },
    deliverToBot: async () => {
      await summaryRead.promise;
      throw new BotHandoffPreSendError("host_unreachable", "offline during recovery");
    },
  });
  try {
    const manyCaptures = [
      "# Quick Captures",
      "",
      '- [cap-old-pend] [pending] 2026-12-20T00:00:00Z <!-- capture:{"req":"old-p"} -->',
      "  > Older pending capture",
      ...Array.from({ length: 16 }, (_, idx) => [
        `- [cap-tri-${idx}] [triaged] 2026-12-20T01:${String(idx).padStart(2, "0")}:00Z <!-- capture:{"req":"t-${idx}"} -->`,
        `  > Triaged ${idx}`,
      ]).flat(),
      "",
    ].join("\n");
    await writeFile(capturePath, manyCaptures, "utf8");
    const snapMany = await service.getSnapshot(paseo);
    assert.equal(snapMany.recentCaptures.some((c) => c.status === "pending"), false);
    assert.equal(snapMany.pendingCaptureCount, 1);
    assert.equal(snapMany.nextPendingCaptureRetryAtMs, 0);

    holdNextQuery = true;
    const retries: Array<number | undefined> = [];
    service.subscribe((snapshot) => {
      retries.push(snapshot.nextPendingCaptureRetryAtMs);
      cooldownPublished.open();
    });
    const returned = await service.getSnapshot(paseo, { force: true, recover: true });
    assert.equal(retries.length, 1);
    assert.ok((retries[0] ?? 0) > 0);
    assert.equal(returned.nextPendingCaptureRetryAtMs, retries[0]);
    assert.equal((await service.ensureSnapshot(paseo)).nextPendingCaptureRetryAtMs, retries[0]);
  } finally {
    cooldownPublished.open();
    service.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("ProjectOverviewService in scheduled daily-note mode exposes captureDispatchMode, reports pendingCaptureCount=0, and guarantees zero Bot wakeups even with recover:true", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ask-inbox-overview-scheduled-"));
  const paseoHome = join(dir, "paseo-home");
  const overviewPath = join(dir, "projects-overview.md");
  const dailyDir = join(dir, "daily");
  await mkdir(dailyDir, { recursive: true });
  try {
    await writeFile(
      overviewPath,
      [
        "## Product <!-- project:prod -->",
        "### [g-1] Core Goal",
        "- **状态**: on-track <!-- goal-status -->",
        '- [i-1] [in-progress] Active item <!-- meta:{"origin":"human","autonomy":"manual","kind":"task"} -->',
        "",
      ].join("\n"),
      "utf8",
    );

    const cfg: AskInboxConfig = {
      ...DEFAULT_ASK_INBOX_CONFIG,
      projectOverview: {
        ...DEFAULT_ASK_INBOX_CONFIG.projectOverview,
        enabled: true,
        writeMode: "primary",
        overviewPath,
        captureDailyTemplate: join(dailyDir, "{YYYY-MM-DD}.md"),
        captureTimeZone: "Asia/Shanghai",
        captureSectionHeading: "## [[quick capture]]",
        captureDispatchMode: "scheduled",
        captureMatchPrimaryBot: true,
        projects: [
          {
            key: "prod",
            label: "Product",
            order: 1,
            teamRepo: false,
            matchPrimaryBot: true,
            githubSources: [],
          },
        ],
      },
    };

    let botCalls = 0;
    const service = new ProjectOverviewService({
      getConfig: () => cfg,
      paseoHome,
      deliverToBot: async () => {
        botCalls += 1;
        return { botServerId: "srv-primary", botAgentId: "bot-main", botName: "MainBot" };
      },
    });
    const paseo = makeMockPaseo([]);

    const added = await service.addCapture(
      { text: "Zero-wakeup daily capture", clientRequestId: "req-sched-1" },
      paseo,
    );
    assert.equal(added.ok, true);
    if (!added.ok) return;
    assert.equal(added.item.status, "pending");

    const snap = await service.getSnapshot(paseo, { recover: true });
    assert.equal(snap.captureDispatchMode, "scheduled");
    assert.equal(snap.pendingCaptureCount, 0);
    assert.equal(snap.recentCaptures.length, 1);
    assert.equal(snap.recentCaptures[0]?.id, added.item.id);
    assert.equal(botCalls, 0);

    // Undo works while unprocessed
    const undone = await service.undoCapture(added.item.id, paseo);
    assert.equal(undone.ok, true);
    if (undone.ok) assert.equal(undone.removed, true);
    assert.equal(botCalls, 0);

    service.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("proposal feedback: declines never pause, noise pauses one class, and older clients and ledgers stay readable", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ask-inbox-overview-feedback-"));
  const paseoHome = join(dir, "paseo-home");
  const overviewPath = join(dir, "projects-overview.md");
  try {
    const proposal = (id: string, category: string) =>
      `- [${id}] [open] Proposal ${id} <!-- meta:{"origin":"agent","autonomy":"manual","kind":"proposal","category":"${category}","track":"spark"} -->`;
    await writeFile(
      overviewPath,
      [
        "## Product <!-- project:prod -->",
        "- **自主状态**: active <!-- autonomy:status -->",
        "",
        "### [g-1] Goal One",
        "- **状态**: on-track <!-- goal-status -->",
        ...["a", "b", "c", "d"].map((id) => proposal(id, "视觉")),
        proposal("e", "性能"),
        "",
      ].join("\n"),
      "utf8",
    );
    const cfg: AskInboxConfig = {
      ...DEFAULT_ASK_INBOX_CONFIG,
      projectOverview: {
        ...DEFAULT_ASK_INBOX_CONFIG.projectOverview,
        enabled: true,
        writeMode: "primary",
        overviewPath,
        projects: [
          { key: "prod", label: "Product", order: 1, teamRepo: false, botMatch: "ProdBot", matchPrimaryBot: false, githubSources: [] },
        ],
      },
    };
    const service = new ProjectOverviewService({
      getConfig: () => cfg,
      paseoHome,
      deliverToBot: async () => ({ botServerId: "srv-primary", botAgentId: "bot-prod", botName: "ProdBot" }),
    });
    const paseo = makeMockPaseo([]);
    const settle = async (itemId: string, outcome: "not_adopted" | "spark" | "low_quality_noise") => {
      const res = await service.settleExecutionItem(
        { projectKey: "prod", goalId: "g-1", itemId, status: "dropped", outcome },
        paseo,
      );
      assert.deepEqual(res, { ok: true });
      return (await service.getSnapshot(paseo)).projects[0]!;
    };

    assert.equal(
      (await service.dispatchExecutionItem({ projectKey: "prod", goalId: "g-1", itemKey: "md:prod:a", title: "a" }, paseo)).ok,
      true,
    );
    await settle("a", "not_adopted");
    let project = await settle("b", "not_adopted");
    assert.equal(project.autonomyState, "active");
    assert.deepEqual(project.pausedProposalClasses, []);

    // Refining an already declined proposal keeps its class and track.
    project = await settle("a", "spark");
    const kept = project.goals[0]!.items.find((it) => it.id === "a")!;
    assert.deepEqual([kept.proposalFeedback, kept.category, kept.track], ["spark", "视觉", "spark"]);

    await settle("c", "low_quality_noise");
    project = await settle("d", "low_quality_noise");
    assert.equal(project.autonomyState, "active");
    assert.equal(project.brakeTripped, false);
    assert.deepEqual(project.pausedProposalClasses, [{ category: "视觉", consecutiveNoise: 2 }]);

    // Windows still running the previous client close the overview stream on an unknown `outcome`,
    // and the previous server refuses a ledger holding one.
    const legacy = new Set([undefined, "adopted", "adjusted", "dropped", "reverted"]);
    for (const it of project.goals[0]!.items) assert.ok(legacy.has(it.outcome), `${it.id}: ${it.outcome}`);
    const ledger = JSON.parse(
      await readFile(join(paseoHome, "plugin-data", "paseo-ask-inbox", "overview-dispatches.json"), "utf8"),
    ) as { records: Array<{ state: string; outcome?: string }> };
    assert.equal(ledger.records[0]?.state, "dropped");
    for (const rec of ledger.records) assert.ok(legacy.has(rec.outcome), String(rec.outcome));

    assert.deepEqual(await service.resetProjectBrake("prod", paseo, "视觉"), { ok: true });
    project = (await service.getSnapshot(paseo)).projects[0]!;
    assert.deepEqual(project.pausedProposalClasses, []);
    assert.equal(project.brakeResetAt, undefined);
    service.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
