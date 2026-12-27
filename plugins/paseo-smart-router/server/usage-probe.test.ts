import { expect, test } from "bun:test";
import { probeLiveUsageDirect } from "./usage-cache";

test("probeLiveUsageDirect uses native paseo.usage.list(), excludes manual/Antigravity/self on forceRefresh, and never resurrects refreshDeferred quota", async () => {
  const calls: Array<{ forceRefresh?: boolean; reportIds?: string[] }> = [];
  const staleTime = "2026-12-27T01:00:00.000Z";
  const deferredFetchTime = "2026-12-27T03:00:00.000Z";
  const freshTime = "2026-12-27T03:00:05.000Z";

  const paseo = {
    usage: {
      list: async (opts?: { forceRefresh?: boolean; reportIds?: string[] }) => {
        calls.push({ forceRefresh: opts?.forceRefresh, reportIds: opts?.reportIds });
        if (!opts?.forceRefresh) {
          return {
            reports: [
              {
                id: "codex:acct-1",
                sourceId: "codex",
                refresh: "automatic",
                successfulAt: staleTime,
                fetchedAt: staleTime,
                report: { status: "available", windows: [{ id: "five_hour", remainingPct: 40 }] },
              },
              {
                id: "claude:acct-2",
                sourceId: "claude",
                refresh: "automatic",
                successfulAt: staleTime,
                fetchedAt: staleTime,
                report: { status: "available", windows: [{ id: "seven_day", remainingPct: 50 }] },
              },
              {
                id: "antigravity:default",
                sourceId: "antigravity",
                refresh: "manual",
                successfulAt: staleTime,
                fetchedAt: staleTime,
                report: { status: "available", windows: [{ id: "gemini", remainingPct: 80 }] },
              },
              {
                id: "smart-router:host",
                sourceId: "smart-router",
                refresh: "automatic",
                successfulAt: staleTime,
                fetchedAt: staleTime,
                report: { status: "available", windows: [] },
              },
            ],
          };
        }
        return {
          reports: [
            // Codex refreshed cleanly -> adopts freshTime + 90%.
            {
              id: "codex:acct-1",
              sourceId: "codex",
              refresh: "automatic",
              successfulAt: freshTime,
              fetchedAt: freshTime,
              report: { status: "available", windows: [{ id: "five_hour", remainingPct: 90 }] },
            },
            // Claude refreshDeferred with bumped fetchedAt -> must NOT resurrect as fresh!
            {
              id: "claude:acct-2",
              sourceId: "claude",
              refresh: "automatic",
              refreshDeferred: true,
              successfulAt: staleTime,
              fetchedAt: deferredFetchTime,
              report: { status: "available", windows: [{ id: "seven_day", remainingPct: 50 }] },
            },
          ],
        };
      },
    },
  };

  const reports = await probeLiveUsageDirect(paseo, { forceRefresh: true });
  expect(calls).toEqual([
    { forceRefresh: undefined, reportIds: undefined },
    { forceRefresh: true, reportIds: ["codex:acct-1", "claude:acct-2"] },
  ]);

  const codex = reports.find((r) => r.sourceId === "codex");
  const claude = reports.find((r) => r.sourceId === "claude");
  expect(reports.some((r) => r.sourceId === "smart-router")).toBe(false);
  expect(codex?.observedAt).toBe(freshTime);
  expect(codex?.windows[0]?.remainingPct).toBe(90);
  expect(claude?.observedAt).toBe(staleTime);
});
