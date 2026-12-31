import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  computeGoalConfirmDecisionDigest,
  goalResultStillApplies,
  type GoalConfirmDecision,
} from "../shared/goal-confirm";
import {
  addGoalInOverviewMarkdown,
  computeGoalContentHash,
  formatHorizonBadge,
  formatHorizonRemaining,
  formatMetricDisplay,
  getCurrentPeriodForHorizon,
  isGoalPeriodExpired,
  parseOverviewMarkdown,
} from "../shared/project-overview";
import { DEFAULT_ASK_INBOX_CONFIG, type AskInboxConfig } from "../shared/settings";
import { GoalConfirmPrimaryLedger } from "./goal-confirm-ledger";
import { ProjectOverviewService } from "./project-overview-service";
import { SerializedMarkdownWriter, sha256Text } from "./markdown-writer";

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

function makeDecision(
  partial: Omit<GoalConfirmDecision, "decisionDigest">,
): GoalConfirmDecision {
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

test("Multi-horizon Markdown, v2 vs legacy metric parsing, expiry, lone CR, and unclosed fence guards", () => {
  const md = [
    "## Alpha <!-- project:alpha -->",
    "- **阶段北极星**：旧版北极星回退文案",
    "- **主指标**：外部可测 · 2/3 层 · 余层③ | 层①工程底线与层②四人设体验 QA 已清零，余层③真机终验 <!-- metric:primary v:2 updated:2026-12-29T10:00:00+08:00 -->",
    "- **制衡指标**：旧指标 | 96% | 近百次首过且无退化非常长的旧指标明细文本用于验证截断后保留全量详情 <!-- metric:counter updated:2026-12-10T10:00:00+08:00 -->",
    "- **自主状态**: active <!-- autonomy:status -->",
    "",
    "### [g-w] 上周目标",
    "- **周期**: 2026-W52 <!-- goal-horizon:week period:2026-W52 -->",
    "- **说明**: 准出标准",
    "- **状态**: on-track <!-- goal-status -->",
    "",
    "### [g-m] 一月目标",
    "- **周期**: 2027-01 <!-- goal-horizon:month period:2027-01 -->",
    "- **状态**: done <!-- goal-status -->",
  ].join("\n");

  const parsed = parseOverviewMarkdown(md);
  assert.equal(parsed.projects.length, 1);
  const p = parsed.projects[0]!;
  assert.equal(p.stageNorthStar, "旧版北极星回退文案");

  // v2 metric splits detail cleanly on |
  assert.equal(p.primaryMetric?.name, "外部可测");
  assert.equal(p.primaryMetric?.value, "2/3 层");
  assert.equal(p.primaryMetric?.delta, "余层③");
  assert.equal(p.primaryMetric?.detail, "层①工程底线与层②四人设体验 QA 已清零，余层③真机终验");

  // Legacy unversioned metric preserves original | split AND folds long text into hover detail + stale flag
  assert.equal(p.counterMetric?.name, "旧指标");
  assert.equal(p.counterMetric?.value, "96%");
  const now2027Jan05 = Date.parse("2027-01-05T10:00:00+08:00");
  const counterDisplay = formatMetricDisplay(p.counterMetric, now2027Jan05);
  assert(counterDisplay);
  assert.equal(counterDisplay.isStale, true);
  assert(counterDisplay.detail && counterDisplay.detail.includes("非常长的旧指标明细文本"));

  // Expiry: 2026-W52 is expired on 2027-01-05; done goal is NEVER expired
  const gWeek = p.goals.find((g) => g.id === "g-w")!;
  const gMonthDone = p.goals.find((g) => g.id === "g-m")!;
  assert.equal(
    isGoalPeriodExpired({ horizon: gWeek.horizon, period: gWeek.period, status: gWeek.status }, now2027Jan05, "Asia/Singapore"),
    true,
  );
  assert.equal(
    isGoalPeriodExpired({ horizon: gMonthDone.horizon, period: gMonthDone.period, status: gMonthDone.status }, now2027Jan05, "Asia/Singapore"),
    false,
  );
  assert.equal(getCurrentPeriodForHorizon("quarter", now2027Jan05, "Asia/Singapore"), "2027-Q1");
  // On 2027-01-05 (2027-W01), 2026-W53 is 1 ISO week prior ("上周"), while 2026-W52 is 2 weeks prior ("26W52")!
  assert.equal(formatHorizonBadge("week", "2026-W53", now2027Jan05, "Asia/Singapore", false), "上周 W53");
  assert.equal(formatHorizonBadge("week", "2026-W53", now2027Jan05, "Asia/Singapore", true), "上周");
  assert.equal(formatHorizonBadge("week", "2026-W52", now2027Jan05, "Asia/Singapore", false), "26W52");
  assert.match(formatHorizonRemaining("month", now2027Jan05, "Asia/Singapore"), /^1月 · 剩 \d+ 天$/);

  // Strict >7d stale threshold: exactly 7.0 days is NOT stale; 7d + 1s IS stale.
  const exact7dMs = Date.parse("2026-12-29T10:00:00+08:00") + 7 * 86_400_000;
  assert.equal(formatMetricDisplay(p.primaryMetric, exact7dMs)?.isStale, false);
  assert.equal(formatMetricDisplay(p.primaryMetric, exact7dMs + 1000)?.isStale, true);

  // Visible period edit without editing HTML comment shifts parsed period & contentHash so drift triggers!
  const editedVisiblePeriod = md.replace(
    "- **周期**: 2027-01 <!-- goal-horizon:month period:2027-01 -->",
    "- **周期**: 2027-02 <!-- goal-horizon:month period:2027-01 -->",
  );
  assert.equal(
    parseOverviewMarkdown(editedVisiblePeriod).projects[0]!.goals.find((g) => g.id === "g-m")?.period,
    "2027-02",
  );

  // Lone \r is stripped cleanly (never splits heading into a second line)
  const addedCr = addGoalInOverviewMarkdown(md, {
    projectKey: "alpha",
    projectLabel: "Alpha",
    goalId: "g-cr",
    title: "Line1\rLine2",
    horizon: "month",
    period: "2027-01",
  });
  assert.equal(addedCr.ok, true);
  if (addedCr.ok) {
    assert(!addedCr.content.includes("Line1\rLine2"));
    assert(parseOverviewMarkdown(addedCr.content).projects[0]!.goals.some((g) => g.id === "g-cr" && g.title === "Line1 Line2"));
  }

  // Unclosed code fence blocks goal append
  const unclosed = `${md}\n\`\`\`ts\nconst broken = 1;\n`;
  const blocked = addGoalInOverviewMarkdown(unclosed, {
    projectKey: "alpha",
    projectLabel: "Alpha",
    goalId: "g-blocked",
    title: "Should reject",
  });
  assert.equal(blocked.ok, false);
});

test("Primary confirmGoalsBatch: WAL crash recovery, partial-conflict isolation, restore verification, and lossless logical archive", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ask-inbox-gconf-primary-"));
  const paseoHome = join(dir, "paseo-home");
  const overviewPath = join(dir, "projects-overview.md");
  try {
    const g1Hash = computeGoalContentHash({
      title: "Goal One",
      note: "Exit 1",
      horizon: "month",
      period: "2027-01",
    });
    const g2Hash = computeGoalContentHash({
      title: "Goal Two",
      note: "Exit 2",
      horizon: "quarter",
      period: "2027-Q1",
    });
    const initialMd = [
      "## Alpha <!-- project:alpha -->",
      "- **自主状态**: active <!-- autonomy:status -->",
      "",
      "### [g-1] Goal One",
      "- **周期**: 2027-01 <!-- goal-horizon:month period:2027-01 -->",
      "- **说明**: Exit 1",
      "- **状态**: on-track <!-- goal-status -->",
      "- [hidden-1] [in-progress] Hidden execution item <!-- meta:{\"origin\":\"agent\",\"autonomy\":\"auto\",\"kind\":\"task\"} -->",
      "",
      "### [g-2] Goal Two",
      "- **周期**: 2027-Q1 <!-- goal-horizon:quarter period:2027-Q1 -->",
      "- **说明**: Exit 2",
      "- **状态**: on-track <!-- goal-status -->",
      "",
      "### [g-empty] Empty Goal",
      "- **周期**: 2027-W01 <!-- goal-horizon:week period:2027-W01 -->",
      "- **状态**: on-track <!-- goal-status -->",
      "",
    ].join("\n");
    await writeFile(overviewPath, initialMd, "utf8");

    const cfg = makePrimaryConfig(overviewPath);
    const service = new ProjectOverviewService({ getConfig: () => cfg, paseoHome });
    const fakePaseo = {
      hosts: { list: async () => ({ self: { serverId: "srv-primary", label: "Primary" }, hosts: [] }), client: async () => null },
      agents: { list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } }) },
    } as never;

    // 1. Partial conflict: g-1 matches, g-2 has stale expectedContentHash -> g-1 commits, g-2 returns conflict!
    const dec1 = makeDecision({
      itemId: "i-1",
      projectKey: "alpha",
      goalId: "g-1",
      action: "keep",
      title: "Goal One",
      note: "Exit 1",
      horizon: "month",
      period: "2027-01",
      expectedContentHash: g1Hash,
    });
    const dec2Stale = makeDecision({
      itemId: "i-2",
      projectKey: "alpha",
      goalId: "g-2",
      action: "keep",
      title: "Goal Two",
      note: "Exit 2",
      horizon: "quarter",
      period: "2027-Q1",
      expectedContentHash: "stalehash0000000",
    });

    const partial = await service.confirmGoalsBatch(
      { batchId: "batch-partial-1", reviewLabel: "2027-01 月末复盘", decisions: [dec1, dec2Stale] },
      fakePaseo,
    );
    assert.equal(partial.ok, true);
    assert.equal(partial.appliedCount, 1);
    assert.equal(partial.conflictCount, 1);
    assert.equal(partial.results.find((r) => r.itemId === "i-1")?.status, "applied");
    const cfl = partial.results.find((r) => r.itemId === "i-2");
    assert.equal(cfl?.status, "conflict");
    assert.equal(cfl?.liveGoal?.contentHash, g2Hash);

    // 2. Reject silently changing decisionDigest on already-applied item i-1 in same batchId!
    const dec1Tampered = makeDecision({
      itemId: "i-1",
      projectKey: "alpha",
      goalId: "g-1",
      action: "update",
      title: "Tampered One",
      note: "Exit 1",
      horizon: "month",
      period: "2027-01",
      expectedContentHash: g1Hash,
    });
    const rejectedTamper = await service.confirmGoalsBatch(
      { batchId: "batch-partial-1", reviewLabel: "2027-01 月末复盘", decisions: [dec1Tampered, dec2Stale] },
      fakePaseo,
    );
    assert.equal(rejectedTamper.ok, false);

    // 3. Retry same batchId with original dec1 (idempotent skip!) and updated dec2 -> succeeds cleanly!
    const dec2Fixed = makeDecision({
      itemId: "i-2",
      projectKey: "alpha",
      goalId: "g-2",
      action: "update",
      title: "Goal Two Revised",
      note: "Exit 2",
      horizon: "quarter",
      period: "2027-Q1",
      expectedContentHash: g2Hash,
    });
    const completed = await service.confirmGoalsBatch(
      { batchId: "batch-partial-1", reviewLabel: "2027-01 月末复盘", decisions: [dec1, dec2Fixed] },
      fakePaseo,
    );
    assert.equal(completed.ok, true);
    assert.equal(completed.appliedCount, 2);
    assert.equal(completed.conflictCount, 0);

    const settledBoard = await service.getSnapshot(fakePaseo, { force: true });
    assert(completed.results.every((r) => goalResultStillApplies(r, settledBoard.projects)));

    // 4. External edit to g-1 triggers drifted state WITH verified confirmedBaseline; restore brings it back!
    const afterCommit = await readFile(overviewPath, "utf8");
    await writeFile(overviewPath, afterCommit.replace("### [g-1] Goal One", "### [g-1] Externally Edited One"), "utf8");
    const snapDrifted = await service.getSnapshot(fakePaseo, { force: true });
    const g1Live = snapDrifted.projects[0]!.goals.find((g) => g.id === "g-1")!;
    assert.equal(g1Live.confirmationState, "drifted");
    assert.deepEqual(completed.results.map((r) => goalResultStillApplies(r, snapDrifted.projects)), [false, true]);
    assert.equal(g1Live.confirmedBaseline?.title, "Goal One");

    const restoreRes = await service.confirmGoalsBatch(
      {
        batchId: "batch-restore-1",
        reviewLabel: "看板确认",
        decisions: [
          makeDecision({
            itemId: "r-1",
            projectKey: "alpha",
            goalId: "g-1",
            action: "restore",
            title: "Externally Edited One",
            note: "Exit 1",
            horizon: "month",
            period: "2027-01",
            expectedContentHash: g1Live.contentHash,
          }),
        ],
      },
      fakePaseo,
    );
    assert.equal(restoreRes.ok, true);
    assert.equal(restoreRes.conflictCount, 0);
    const snapRestored = await service.getSnapshot(fakePaseo, { force: true });
    const g1Restored = snapRestored.projects[0]!.goals.find((g) => g.id === "g-1")!;
    assert.equal(g1Restored.title, "Goal One");
    assert.equal(g1Restored.confirmationState, "confirmed");

    // 5. Delete on g-1 (HAS hidden execution item) -> logical archive preserving hidden item; delete on g-empty -> physical remove!
    const emptyGoal = snapRestored.projects[0]!.goals.find((g) => g.id === "g-empty")!;
    const delBatch = await service.confirmGoalsBatch(
      {
        batchId: "batch-del-1",
        reviewLabel: "清理确认",
        decisions: [
          makeDecision({
            itemId: "d-1",
            projectKey: "alpha",
            goalId: "g-1",
            action: "delete",
            title: g1Restored.title,
            expectedContentHash: g1Restored.contentHash,
          }),
          makeDecision({
            itemId: "d-2",
            projectKey: "alpha",
            goalId: "g-empty",
            action: "delete",
            title: emptyGoal.title,
            expectedContentHash: emptyGoal.contentHash,
          }),
        ],
      },
      fakePaseo,
    );
    assert.equal(delBatch.ok, true);
    assert.equal(delBatch.results.find((r) => r.itemId === "d-1")?.archived, true);
    assert.equal(delBatch.results.find((r) => r.itemId === "d-2")?.archived, false);
    const afterDelete = await service.getSnapshot(fakePaseo, { force: true });
    assert(delBatch.results.every((r) => goalResultStillApplies(r, afterDelete.projects)));
    assert(delBatch.results.every((r) => !goalResultStillApplies(r, snapRestored.projects)));
    const diskAfterDel = await readFile(overviewPath, "utf8");
    assert(diskAfterDel.includes("[hidden-1] [in-progress] Hidden execution item"));
    assert(diskAfterDel.includes("<!-- goal-archived:"));
    assert(!diskAfterDel.includes("### [g-empty]"));

    // 6. WAL crash recovery across OTHER Markdown write paths (settleExecutionItem) + cancelConfirmBatch lock!
    const ledger = new GoalConfirmPrimaryLedger({ paseoHome });
    const liveDisk = await readFile(overviewPath, "utf8");
    const liveSha = sha256Text(liveDisk);
    const addDec = makeDecision({
      itemId: "add-crash-1",
      projectKey: "beta",
      action: "add",
      title: "Recovered Goal",
      horizon: "month",
      period: "2027-01",
    });
    await ledger.writePendingJournal({
      batchId: "batch-crashed-1",
      reviewLabel: "崩溃恢复复盘",
      preFileSha256: "old-pre-sha",
      postFileSha256: liveSha, // matches live file -> proves rename succeeded before crash!
      appliedItems: {
        "add-crash-1": {
          itemId: "add-crash-1",
          projectKey: "beta",
          goalId: "g-recovered",
          status: "applied",
          action: "add",
          decisionDigest: addDec.decisionDigest,
          appliedTitle: "Recovered Goal",
          appliedSummary: "已新增",
        },
      },
      updatedBaselines: {},
      removedBaselineKeys: [],
      createdAt: new Date().toISOString(),
    });
    // Even if another write path (settleExecutionItem) runs before batch retry, WAL recovers cleanly inside the lock!
    await service.settleExecutionItem(
      { projectKey: "alpha", goalId: "g-1", itemId: "hidden-1", status: "done", outcome: "adopted" },
      fakePaseo,
    );
    const replayAfterCrash = await service.confirmGoalsBatch(
      { batchId: "batch-crashed-1", reviewLabel: "崩溃恢复复盘", decisions: [addDec] },
      fakePaseo,
    );
    assert.equal(replayAfterCrash.ok, true);
    assert.equal(replayAfterCrash.appliedCount, 1);
    assert.equal(replayAfterCrash.results[0]?.goalId, "g-recovered");

    // 7. Primary cancelConfirmBatch rejects late arriving in-flight batch AND reports alreadyWritten for committed batch!
    const alreadyCancel = await service.cancelConfirmBatch("batch-crashed-1");
    assert.equal(alreadyCancel.ok, true);
    assert.equal(alreadyCancel.alreadyWritten, true);

    const freshCancel = await service.cancelConfirmBatch("batch-canceled-late-1");
    assert.equal(freshCancel.ok, true);
    assert.equal(freshCancel.alreadyWritten, false);
    const lateArriving = await service.confirmGoalsBatch(
      { batchId: "batch-canceled-late-1", reviewLabel: "迟到批次", decisions: [addDec] },
      fakePaseo,
    );
    assert.equal(lateArriving.ok, false);
    assert.equal(lateArriving.canceled, true);

    // 8. Deleted/archived goal can be explicitly resolved via `ack-gone` without conflict loop!
    const ackGone = await service.confirmGoalsBatch(
      {
        batchId: "batch-ack-gone-1",
        reviewLabel: "冲突解决",
        decisions: [
          makeDecision({
            itemId: "gone-1",
            projectKey: "alpha",
            goalId: "g-empty",
            action: "ack-gone",
            title: "Empty Goal",
          }),
        ],
      },
      fakePaseo,
    );
    assert.equal(ackGone.ok, true);
    assert.equal(ackGone.conflictCount, 0);
    assert.equal(ackGone.results[0]?.status, "applied");
    assert(goalResultStillApplies(ackGone.results[0]!, afterDelete.projects));
    assert(!goalResultStillApplies(ackGone.results[0]!, snapRestored.projects));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Relative periods preserve a matching span and invalidate an incompatible confirmation", () => {
  for (const [horizon, label] of [
    ["month", "本月"], ["week", "本周"], ["quarter", "本季"], ["year", "长期"],
  ] as const) {
    const hash = computeGoalContentHash({ title: "Goal", horizon });
    const written = addGoalInOverviewMarkdown("", {
      projectKey: "alpha", projectLabel: "Alpha", goalId: "g-1", title: "Goal", horizon,
      confirm: { hash, at: "2027-01-01T00:00:00Z", source: "Review" },
    });
    assert(written.ok);
    const parsed = parseOverviewMarkdown(written.content).projects[0]!.goals[0]!;
    assert.equal(parsed.horizon, horizon);
    assert.equal(parsed.period, undefined);
    assert.equal(computeGoalContentHash(parsed), parsed.confirm!.hash);
    assert(written.content.includes(label));
  }
  const monthly = addGoalInOverviewMarkdown("", {
    projectKey: "alpha", projectLabel: "Alpha", goalId: "g-1", title: "Goal", horizon: "month", period: "2027-01",
    confirm: {
      hash: computeGoalContentHash({ title: "Goal", horizon: "month", period: "2027-01" }),
      at: "2027-01-01T00:00:00Z", source: "Review",
    },
  });
  assert(monthly.ok);
  for (const [label, horizon] of [
    ["本周", "week"], ["本季", "quarter"], ["长期", "year"], ["今年", "year"], ["北极星", "year"],
    ["下周", "week"], ["下季", "quarter"], ["本月", "month"], ["下个月", "month"], ["待定", undefined],
  ] as const) {
    const text = monthly.content.replace("2027-01 <!--", label + " <!--");
    const edited = parseOverviewMarkdown(text).projects[0]!.goals[0]!;
    assert.equal(edited.horizon, horizon, label);
    assert.equal(edited.period, undefined, label);
    assert.notEqual(computeGoalContentHash(edited), edited.confirm!.hash, label);
  }
});

test("revoking a write after the transform still preserves the original note", async () => {
  const dir = await mkdtemp(join(tmpdir(), "goal-revoke-"));
  try {
    const path = join(dir, "board.md");
    const writer = new SerializedMarkdownWriter({ paseoHome: dir });
    await writeFile(path, "Before", "utf8");
    let allowed = true;
    const result = await writer.updateWithTransform({
      rawPath: path,
      guardBeforeCommit: () => allowed ? null : "ownership changed",
      transform() {
        allowed = false;
        return { ok: true, nextContent: "After" };
      },
    });
    assert.deepEqual(result, { status: "error", error: "ownership changed" });
    assert.equal(await readFile(path, "utf8"), "Before");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("A last-moment in-place save or editor rename remains recoverable and cannot finalize a batch", async () => {
  for (const mode of ["clean", "in-place", "rename"] as const) {
    const dir = await mkdtemp(join(tmpdir(), "goal-exchange-"));
    try {
      const path = join(dir, "board.md");
      const writer = new SerializedMarkdownWriter({ paseoHome: dir });
      const original = "## Alpha <!-- project:alpha -->\n### [g-1] Goal\n";
      const candidate = original.replace("Goal", "Reviewed");
      const external = original + "- [new-1] [in-progress] Late\n";
      await writeFile(path, original);
      let staged = false;
      const result = await writer.runLockedTransaction({
        rawPath: path,
        allowCreate: false,
        guardBeforeCommit() {
          if (staged && mode !== "clean") {
            execFileSync("node", ["-e", `
              const fs = require("node:fs");
              const [path, text, mode] = process.argv.slice(1);
              const file = mode === "rename" ? path + ".editor" : path;
              fs.writeFileSync(file, text);
              if (file !== path) fs.renameSync(file, path);
              if (fs.readFileSync(path, "utf8") !== text) process.exit(1);
            `, path, external, mode]);
          }
          return null;
        },
        run: async ({ readCurrent, writeChecked }) => {
          const current = await readCurrent();
          assert(current.ok);
          staged = true;
          return writeChecked({ current, nextContent: candidate });
        },
      });
      assert(result.ok);
      const retained = (await readdir(dir)).filter((name) => name.endsWith(".paseo-swap"));
      if (mode === "clean") {
        assert.equal(result.value.status, "saved");
        assert.equal(await readFile(path, "utf8"), candidate);
        assert.deepEqual(retained, []);
        continue;
      }
      assert.notEqual(result.value.status, "saved");
      assert.equal(retained.length, 1);
      assert.equal(await readFile(join(dir, retained[0]!), "utf8"), external);
      const ledger = new GoalConfirmPrimaryLedger({ paseoHome: dir });
      await ledger.writePendingJournal({
        batchId: "interrupted", reviewLabel: "Review", preFileSha256: sha256Text(original),
        postFileSha256: sha256Text(candidate), appliedItems: {}, updatedBaselines: {},
        removedBaselineKeys: [], createdAt: new Date().toISOString(),
      });
      const service = new ProjectOverviewService({ paseoHome: dir, getConfig: () => makePrimaryConfig(path) });
      const paseo = {
        hosts: { list: async () => ({ self: { serverId: "srv-primary", label: "Primary" }, hosts: [] }) },
        agents: { list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } }) },
      } as never;
      const blocked = await service.getSnapshot(paseo, { force: true });
      assert.match(blocked.overviewError!, /paseo-swap/);
      assert(!blocked.projects.some((p) => p.goals.some((g) => g.id === "g-1")));
      await assert.rejects(service.getConfirmBatchStatus("interrupted"), /paseo-swap/);
      assert(await ledger.readPendingJournal());
      assert.equal(await readFile(join(dir, retained[0]!), "utf8"), external);

      // An interrupted exchange is recovered against the exact pre-image before merging.
      const backups = join(dir, "plugin-data", "paseo-ask-inbox", "backups");
      const folder = join(backups, (await readdir(backups))[0]!);
      const before = await readFile(join(folder, (await readdir(folder))[0]!), "utf8");
      assert.equal(sha256Text(before), (await ledger.readPendingJournal())!.preFileSha256);
      await rename(path, path + ".candidate");
      await writeFile(path, before);
      await rename(join(dir, retained[0]!), path + ".external");
      assert.equal((await service.getConfirmBatchStatus("interrupted")).found, false);
      assert.equal(await ledger.readPendingJournal(), null);
      await writeFile(path, await readFile(path + ".external", "utf8"));
      const restored = await service.getSnapshot(paseo, { force: true });
      assert.equal(restored.overviewError, undefined);
      assert.equal(restored.revision, sha256Text(external));
      service.dispose();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
});
