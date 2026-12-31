import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import * as fc from "fast-check";
import { parseOverviewMarkdown } from "../shared/project-overview";
import { DEFAULT_ASK_INBOX_CONFIG, type AskInboxConfig } from "../shared/settings";
import { sha256Text } from "./markdown-writer";
import { ProjectOverviewService } from "./project-overview-service";

test("MBT (fast-check): Projects Overview goal mutations persist exact edits and enforce strict fullRevision on delete vs humanRevision on update/reorder", { timeout: 10_000 }, async () => {
  const seedOverview = [
    "## Alpha <!-- project:alpha -->",
    "- **主指标**: Delivery · 95% · steady <!-- metric:primary updated:2026-12-20 -->",
    "- **制衡指标**: Rework · 2% · steady <!-- metric:counter updated:2026-12-20 -->",
    "- **自主状态**: idle <!-- autonomy:status -->",
    "",
    "### [g-1] Ship state-machine tests",
    "- **状态**: on-track <!-- goal-status -->",
    '- [item-1] [open] Baseline item <!-- meta:{"origin":"agent","autonomy":"auto","kind":"task","updated":"2026-12-20T08:00:00Z"} -->',
    "",
    "### [g-2] Keep hot upgrades safe",
    "- **状态**: on-track <!-- goal-status -->",
    "",
  ].join("\n");

  const coverage = {
    updateFreshHits: 0,
    updateAfterAgentItemHits: 0,
    reorderFreshHits: 0,
    deleteStaleFullRejects: 0,
    deleteWithHumanRevRejects: 0,
    deleteWithHumanRevAfterAgentRejects: 0,
    deleteMissingRevRejects: 0,
  };

  await fc.assert(
    fc.asyncProperty(
      fc.array(
        fc.oneof(
          fc.record({ kind: fc.constant("agent-item" as const), n: fc.integer({ min: 10, max: 99 }) }),
          fc.record({ kind: fc.constant("update-stale" as const), title: fc.constant("Stale update") }),
          fc.record({ kind: fc.constant("update-fresh" as const), n: fc.integer({ min: 1, max: 999 }) }),
          fc.record({ kind: fc.constant("update-missing-rev" as const), title: fc.constant("No rev") }),
          fc.record({ kind: fc.constant("reorder-stale" as const) }),
          fc.record({ kind: fc.constant("reorder-fresh" as const) }),
          fc.record({ kind: fc.constant("delete-stale-full" as const) }),
          fc.record({ kind: fc.constant("delete-with-human-rev" as const) }),
          fc.record({ kind: fc.constant("delete-missing-rev" as const) }),
        ),
        { minLength: 6, maxLength: 14 },
      ),
      async (steps) => {
        const dir = await mkdtemp(join(tmpdir(), "ask-inbox-ov-mbt-"));
        const paseoHome = join(dir, "paseo-home");
        const overviewPath = join(dir, "projects-overview.md");
        await writeFile(overviewPath, seedOverview, "utf8");
        try {
          const cfg: AskInboxConfig = {
            ...DEFAULT_ASK_INBOX_CONFIG,
            projectOverview: {
              ...DEFAULT_ASK_INBOX_CONFIG.projectOverview,
              enabled: true,
              writeMode: "primary",
              overviewPath,
              projects: [
                {
                  key: "alpha",
                  label: "Alpha",
                  order: 10,
                  teamRepo: false,
                  matchPrimaryBot: false,
                  githubSources: [],
                },
              ],
            },
          };
          const service = new ProjectOverviewService({
            getConfig: () => cfg,
            paseoHome,
          });
          const fakePaseo = {
            hosts: {
              list: async () => ({ self: { serverId: "srv-primary", label: "Primary" }, hosts: [] }),
              client: async () => null,
            },
            agents: {
              list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } }),
            },
          } as never;

          let lastKnownFullRev = sha256Text(seedOverview);
          let lastKnownHumanRev = (await service.getSnapshot(fakePaseo)).humanRevision;
          let agentBumpedFileSinceFullRev = false;
          let goalOrder: [string, string] = ["g-1", "g-2"];
          const goalTitles = new Map<string, string>([
            ["g-1", "Ship state-machine tests"],
            ["g-2", "Keep hot upgrades safe"],
          ]);
          const insertedItemIds = new Set<string>(["item-1"]);

          const assertDiskMatchesModel = async () => {
            const raw = await readFile(overviewPath, "utf8");
            const parsed = parseOverviewMarkdown(raw);
            const alpha = parsed.projects[0];
            assert.ok(alpha, "alpha project disappeared from overview");
            assert.deepEqual(
              alpha.goals.map((g) => g.id),
              goalOrder,
              "persisted goal order drifted from model",
            );
            for (const g of alpha.goals) {
              assert.equal(g.title, goalTitles.get(g.id), `persisted title drifted for ${g.id}`);
            }
            const g1 = alpha.goals.find((g) => g.id === "g-1");
            assert.ok(g1, "g-1 missing from overview");
            const diskItemIds = new Set(g1.items.map((item) => item.id));
            for (const itemId of insertedItemIds) {
              assert.ok(diskItemIds.has(itemId), `agent execution item ${itemId} was lost from disk`);
            }
          };

          for (const step of steps) {
            const beforeRaw = await readFile(overviewPath, "utf8");
            if (step.kind === "agent-item") {
              const itemId = `item-${step.n}`;
              if (insertedItemIds.has(itemId)) continue;
              const marker =
                '- [item-1] [open] Baseline item <!-- meta:{"origin":"agent","autonomy":"auto","kind":"task","updated":"2026-12-20T08:00:00Z"} -->';
              const appended = beforeRaw.replace(
                marker,
                `${marker}\n- [${itemId}] [open] Agent task ${step.n} <!-- meta:{"origin":"agent","autonomy":"auto","kind":"task","updated":"2026-12-20T08:01:00Z"} -->`,
              );
              assert.notEqual(appended, beforeRaw, "seed marker must match before inserting agent item");
              await writeFile(overviewPath, appended, "utf8");
              insertedItemIds.add(itemId);
              agentBumpedFileSinceFullRev = true;
            } else if (step.kind === "update-missing-rev") {
              const res = await service.mutateGoal(
                { action: "update", projectKey: "alpha", goalId: "g-1", title: step.title },
                fakePaseo,
              );
              assert.equal(res.ok, false, "update without expectedRevision must fail closed");
              assert.equal(await readFile(overviewPath, "utf8"), beforeRaw);
            } else if (step.kind === "delete-missing-rev") {
              const res = await service.mutateGoal(
                { action: "delete", projectKey: "alpha", goalId: "g-2" },
                fakePaseo,
              );
              assert.equal(res.ok, false, "delete without expectedRevision must fail closed");
              assert.equal(await readFile(overviewPath, "utf8"), beforeRaw);
              coverage.deleteMissingRevRejects += 1;
            } else if (step.kind === "delete-stale-full") {
              if (agentBumpedFileSinceFullRev) {
                const res = await service.mutateGoal(
                  {
                    action: "delete",
                    projectKey: "alpha",
                    goalId: "g-1",
                    expectedRevision: lastKnownFullRev,
                  },
                  fakePaseo,
                );
                assert.equal(
                  res.ok,
                  false,
                  "delete with stale fullRevision after agent item update must fail closed",
                );
                assert.equal(await readFile(overviewPath, "utf8"), beforeRaw);
                coverage.deleteStaleFullRejects += 1;
              }
            } else if (step.kind === "delete-with-human-rev") {
              // Even when lastKnownHumanRev is still valid for update/reorder, delete MUST reject humanRevision
              // so newly appended agent execution items cannot be silently deleted!
              const res = await service.mutateGoal(
                {
                  action: "delete",
                  projectKey: "alpha",
                  goalId: "g-1",
                  expectedRevision: lastKnownHumanRev,
                },
                fakePaseo,
              );
              assert.equal(
                res.ok,
                false,
                "delete with humanRevision must always fail closed (requires exact fullRevision)",
              );
              assert.equal(await readFile(overviewPath, "utf8"), beforeRaw);
              coverage.deleteWithHumanRevRejects += 1;
              if (agentBumpedFileSinceFullRev) {
                coverage.deleteWithHumanRevAfterAgentRejects += 1;
              }
            } else if (step.kind === "update-stale") {
              const res = await service.mutateGoal(
                {
                  action: "update",
                  projectKey: "alpha",
                  goalId: "g-1",
                  title: step.title,
                  expectedRevision: "human:stale-deadbeef",
                },
                fakePaseo,
              );
              assert.equal(res.ok, false, "update with stale humanRevision must fail closed");
              assert.equal(await readFile(overviewPath, "utf8"), beforeRaw);
            } else if (step.kind === "reorder-stale") {
              const res = await service.mutateGoal(
                {
                  action: "reorder",
                  projectKey: "alpha",
                  orderedGoalIds: [goalOrder[1], goalOrder[0]],
                  expectedRevision: "human:stale-deadbeef",
                },
                fakePaseo,
              );
              assert.equal(res.ok, false, "reorder with stale humanRevision must fail closed");
              assert.equal(await readFile(overviewPath, "utf8"), beforeRaw);
            } else if (step.kind === "reorder-fresh") {
              const nextOrder: [string, string] = [goalOrder[1], goalOrder[0]];
              const res = await service.mutateGoal(
                {
                  action: "reorder",
                  projectKey: "alpha",
                  orderedGoalIds: nextOrder,
                  expectedRevision: lastKnownHumanRev,
                },
                fakePaseo,
              );
              assert.equal(res.ok, true, `fresh humanRevision reorder should succeed: ${res.error}`);
              goalOrder = nextOrder;
              const afterRaw = await readFile(overviewPath, "utf8");
              lastKnownFullRev = sha256Text(afterRaw);
              lastKnownHumanRev = res.revision!;
              agentBumpedFileSinceFullRev = false;
              coverage.reorderFreshHits += 1;
            } else if (step.kind === "update-fresh") {
              const nextTitle = `Fresh title ${step.n}`;
              const res = await service.mutateGoal(
                {
                  action: "update",
                  projectKey: "alpha",
                  goalId: "g-1",
                  title: nextTitle,
                  expectedRevision: lastKnownHumanRev,
                },
                fakePaseo,
              );
              assert.equal(res.ok, true, `fresh humanRevision update should succeed: ${res.error}`);
              const hadAgentBump = agentBumpedFileSinceFullRev;
              goalTitles.set("g-1", nextTitle);
              const afterRaw = await readFile(overviewPath, "utf8");
              lastKnownFullRev = sha256Text(afterRaw);
              lastKnownHumanRev = res.revision!;
              agentBumpedFileSinceFullRev = false;
              coverage.updateFreshHits += 1;
              if (hadAgentBump) coverage.updateAfterAgentItemHits += 1;
            }
            await assertDiskMatchesModel();
          }

          // Paired positive liveness check: delete with exact current fullRevision succeeds cleanly.
          const finalFullRev = sha256Text(await readFile(overviewPath, "utf8"));
          const delOk = await service.mutateGoal(
            { action: "delete", projectKey: "alpha", goalId: "g-2", expectedRevision: finalFullRev },
            fakePaseo,
          );
          assert.equal(delOk.ok, true, `delete with fresh fullRevision should succeed: ${delOk.error}`);
          const afterDel = parseOverviewMarkdown(await readFile(overviewPath, "utf8"));
          assert.deepEqual(
            afterDel.projects[0]?.goals.map((g) => g.id),
            ["g-1"],
          );
          assert.equal(afterDel.projects[0]?.goals[0]?.title, goalTitles.get("g-1"));
          service.dispose();
        } finally {
          await rm(dir, { recursive: true, force: true });
        }
      },
    ),
    { numRuns: 30, seed: 20261222 },
  );

  assert.ok(coverage.updateFreshHits >= 1, "expected >=1 fresh title update");
  assert.ok(coverage.updateAfterAgentItemHits >= 1, "expected >=1 human update after agent item bump");
  assert.ok(coverage.reorderFreshHits >= 1, "expected >=1 fresh reorder");
  assert.ok(coverage.deleteStaleFullRejects >= 1, "expected >=1 stale fullRevision delete reject");
  assert.ok(coverage.deleteWithHumanRevRejects >= 1, "expected >=1 humanRevision delete reject");
  assert.ok(
    coverage.deleteWithHumanRevAfterAgentRejects >= 1,
    "expected >=1 humanRevision delete reject after agent item bump",
  );
  assert.ok(coverage.deleteMissingRevRejects >= 1, "expected >=1 missing revision delete reject");
});
