import assert from "node:assert/strict";
import test from "node:test";
import {
  ENGINE_KINDS,
  idleCompactSettings,
  type EntrySplit,
  type HostDashboardSnapshot,
} from "../shared/config.ts";
import { aggregateHostDashboards } from "./aggregate.ts";

const config = idleCompactSettings.schema.parse({});

function makeHostSnapshot(opts: {
  day: string;
  entryCached: number;
  entryTotal: number;
  turnCount: number;
  entrySplit?: EntrySplit;
}): HostDashboardSnapshot {
  const byEngine = ENGINE_KINDS.map((engine) =>
    engine === "codex"
      ? {
          engine,
          autoCount: 0,
          manualCount: 0,
          skippedCount: 0,
          failedCount: 0,
          dryRunCount: 0,
          measuredCompactionCount: 0,
          shedContextTokens: 0,
          postCompactCalls: 0,
          postCompactSavedTokens: 0,
          estimatedSavingsUsd: 0,
          entryHitPercent: Math.round((opts.entryCached / opts.entryTotal) * 100),
          turnHitPercent: 95,
          entryCachedTokens: opts.entryCached,
          entryTotalTokens: opts.entryTotal,
          allCachedTokens: 9500,
          allTotalTokens: 10000,
          turnCount: opts.turnCount,
          callCount: opts.turnCount * 2,
          ...(opts.entrySplit ? { entrySplit: opts.entrySplit } : {}),
        }
      : {
          engine,
          autoCount: 0,
          manualCount: 0,
          skippedCount: 0,
          failedCount: 0,
          dryRunCount: 0,
          measuredCompactionCount: 0,
          shedContextTokens: 0,
          postCompactCalls: 0,
          postCompactSavedTokens: 0,
          estimatedSavingsUsd: 0,
          entryHitPercent: null,
          turnHitPercent: null,
          entryCachedTokens: 0,
          entryTotalTokens: 0,
          allCachedTokens: 0,
          allTotalTokens: 0,
          turnCount: 0,
          callCount: 0,
          ...(opts.entrySplit
            ? {
                entrySplit: {
                  warmHitPercent: null,
                  warmCachedTokens: 0,
                  warmTotalTokens: 0,
                  warmTurnCount: 0,
                  coldHitPercent: null,
                  coldCachedTokens: 0,
                  coldTotalTokens: 0,
                  coldTurnCount: 0,
                },
              }
            : {}),
        },
  );
  return {
    generatedAtMs: 1_700_000_000_000,
    ledgerStartedAtMs: 1_699_000_000_000,
    range: "7d",
    config,
    compactions: {
      autoCount: 0,
      manualCount: 0,
      skippedCount: 0,
      failedCount: 0,
      dryRunCount: 0,
      measuredCount: 0,
      shedContextTokens: 0,
      postCompactCalls: 0,
      postCompactSavedTokens: 0,
      estimatedSavingsUsd: 0,
    },
    cache: {
      entryHitPercent: Math.round((opts.entryCached / opts.entryTotal) * 100),
      turnHitPercent: 95,
      entryCachedTokens: opts.entryCached,
      entryTotalTokens: opts.entryTotal,
      allCachedTokens: 9500,
      allTotalTokens: 10000,
      turnCount: opts.turnCount,
      callCount: opts.turnCount * 2,
      ...(opts.entrySplit ? { entrySplit: opts.entrySplit } : {}),
    },
    byEngine,
    daily: [
      {
        date: opts.day,
        autoCount: 0,
        manualCount: 0,
        entryHitPercent: Math.round((opts.entryCached / opts.entryTotal) * 100),
        turnHitPercent: 95,
        entryCachedTokens: opts.entryCached,
        entryTotalTokens: opts.entryTotal,
        allCachedTokens: 9500,
        allTotalTokens: 10000,
        turnCount: opts.turnCount,
        shedContextTokens: 0,
        postCompactSavedTokens: 0,
        estimatedSavingsUsd: 0,
        ...(opts.entrySplit ? { entrySplit: opts.entrySplit } : {}),
      },
    ],
    recentEvents: [],
  };
}

test("aggregates token-weighted entrySplit across v2 hosts and omits partial split during mixed-version rolling updates", () => {
  const hostA = makeHostSnapshot({
    day: "2026-12-25",
    entryCached: 900,
    entryTotal: 2000,
    turnCount: 2,
    entrySplit: {
      warmHitPercent: 90,
      warmCachedTokens: 900,
      warmTotalTokens: 1000,
      warmTurnCount: 1,
      coldHitPercent: 0,
      coldCachedTokens: 0,
      coldTotalTokens: 1000,
      coldTurnCount: 1,
    },
  });
  const hostB = makeHostSnapshot({
    day: "2026-12-25",
    entryCached: 3100,
    entryTotal: 4000,
    turnCount: 3,
    entrySplit: {
      warmHitPercent: 100,
      warmCachedTokens: 3000,
      warmTotalTokens: 3000,
      warmTurnCount: 2,
      coldHitPercent: 10,
      coldCachedTokens: 100,
      coldTotalTokens: 1000,
      coldTurnCount: 1,
    },
  });
  const legacyHostC = makeHostSnapshot({
    day: "2026-12-25",
    entryCached: 1000,
    entryTotal: 2000,
    turnCount: 2,
  });

  // Both v2 hosts -> exact token-weighted split across cache, byEngine, and daily.
  const combined = aggregateHostDashboards(
    [
      { hostId: "m4", hostLabel: "M4", snapshot: hostA },
      { hostId: "m6", hostLabel: "M6", snapshot: hostB },
    ],
    "7d",
  )!;
  assert.equal(combined.cache.entryHitPercent, 67);
  assert.equal(combined.cache.entrySplit?.warmHitPercent, 98); // (900 + 3000) / (1000 + 3000) = 97.5 -> 98
  assert.equal(combined.cache.entrySplit?.warmTurnCount, 3);
  assert.equal(combined.cache.entrySplit?.coldHitPercent, 5); // (0 + 100) / (1000 + 1000) = 5
  assert.equal(combined.cache.entrySplit?.coldTurnCount, 2);
  const codex = combined.byEngine.find((e) => e.engine === "codex")!;
  assert.equal(codex.entrySplit?.warmHitPercent, 98);
  assert.equal(codex.entrySplit?.coldHitPercent, 5);
  const emptyEngine = combined.byEngine.find((e) => e.engine === "omp")!;
  assert.equal(emptyEngine.entrySplit?.warmHitPercent, null);
  assert.equal(emptyEngine.entrySplit?.coldHitPercent, null);
  assert.equal(combined.daily[0]!.entrySplit?.warmHitPercent, 98);

  // Mixed-version (v2 + legacy v1) -> omit entrySplit everywhere so single-host split is never shown as dual-host total.
  const mixed = aggregateHostDashboards(
    [
      { hostId: "m4", hostLabel: "M4", snapshot: hostA },
      { hostId: "m6", hostLabel: "M6", snapshot: legacyHostC },
    ],
    "7d",
  )!;
  assert.equal(mixed.cache.entryHitPercent, 48); // (900 + 1000) / 4000 = 47.5 -> 48
  assert.equal(mixed.cache.entrySplit, undefined);
  assert.equal(mixed.byEngine.find((e) => e.engine === "codex")!.entrySplit, undefined);
  assert.equal(mixed.daily[0]!.entrySplit, undefined);
});
