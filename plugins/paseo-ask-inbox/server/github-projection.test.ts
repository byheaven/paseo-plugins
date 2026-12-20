import assert from "node:assert/strict";
import test from "node:test";
import { GithubProjectionStore } from "./github-projection";

test("B6: GitHub projection enforces label AND, query union, excludeLabels, strictest autonomy, truncation flag, and clears cache on auth failure", async () => {
  const calls: Array<readonly string[]> = [];
  let shouldFailAuth = false;

  const store = new GithubProjectionStore({
    runGh: async (argv) => {
      calls.push(argv);
      if (shouldFailAuth) {
        throw new Error("HTTP 401: not logged into any GitHub hosts");
      }
      const hasIdea = argv.includes("idea");
      if (hasIdea) {
        return JSON.stringify([
          {
            number: 101,
            title: "Overlap issue",
            url: "https://github.com/org/app/issues/101",
            state: "OPEN",
            labels: [{ name: "idea" }, { name: "p1" }],
            updatedAt: "2026-12-20T09:00:00Z",
          },
          {
            number: 102,
            title: "Excluded issue",
            url: "https://github.com/org/app/issues/102",
            state: "OPEN",
            labels: [{ name: "idea" }, { name: "wontfix" }],
            updatedAt: "2026-12-20T08:00:00Z",
          },
        ]);
      }
      return JSON.stringify([
        {
          number: 101,
          title: "Overlap issue",
          url: "https://github.com/org/app/issues/101",
          state: "OPEN",
          labels: [{ name: "needs-decision" }],
          updatedAt: "2026-12-20T09:00:00Z",
        },
        {
          number: 999,
          title: "Wrong repo spoofed",
          url: "https://github.com/evil/other/issues/999",
          state: "OPEN",
          labels: [{ name: "needs-decision" }],
          updatedAt: "2026-12-20T09:00:00Z",
        },
      ]);
    },
  });

  const sources = [
    {
      id: "gh-1",
      repo: "org/app",
      pollIntervalMs: 300_000,
      queries: [
        {
          id: "ideas",
          state: "open" as const,
          labels: ["idea"],
          excludeLabels: ["wontfix"],
          itemKind: "idea" as const,
          autonomy: "auto" as const,
          limit: 2,
        },
        {
          id: "decisions",
          state: "open" as const,
          labels: ["needs-decision"],
          excludeLabels: [],
          itemKind: "decision" as const,
          autonomy: "blocked" as const,
          limit: 50,
        },
      ],
    },
  ];

  const r1 = await store.fetchProjectSources(sources, { nowMs: 1_000_000 });
  assert.equal(r1.truncated, true);
  assert.equal(r1.items.length, 1);
  assert.equal(r1.items[0]?.itemKey, "gh:org/app#101");
  // Strictest autonomy wins on overlap (blocked > auto)
  assert.equal(r1.items[0]?.autonomy, "blocked");
  assert.equal(calls.length, 2);
  assert.ok(calls[0]!.includes("--state"));
  assert.ok(!calls[0]!.includes("--search"));

  // Auth/visibility error (401/404/Resource not accessible) MUST invalidate cache immediately
  shouldFailAuth = true;
  const r2 = await store.fetchProjectSources(sources, { force: true, nowMs: 2_000_000 });
  assert.equal(r2.items.length, 0);
  assert.match(r2.error ?? "", /权限不足|未登录/);

  // H14: 404 Not Found / Could not resolve repository also clears cache
  let fail404 = false;
  const store404 = new GithubProjectionStore({
    runGh: async () => {
      if (fail404) {
        throw new Error("HTTP 404: Could not resolve to a Repository");
      }
      return JSON.stringify([
        {
          number: 7,
          title: "Seed",
          url: "https://github.com/org/app/issues/7",
          state: "OPEN",
          labels: [{ name: "idea" }],
        },
      ]);
    },
  });
  const ok404 = await store404.fetchProjectSources([sources[0]!], { nowMs: 1_000_000 });
  assert.equal(ok404.items.length, 1);
  fail404 = true;
  const cleared404 = await store404.fetchProjectSources([sources[0]!], { force: true, nowMs: 2_000_000 });
  assert.equal(cleared404.items.length, 0);
});
