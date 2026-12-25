import {
  ENGINE_KINDS,
  type DailyDashboardBucket,
  type DashboardCompactionEvent,
  type DashboardRange,
  type EngineDashboardStats,
  type EngineKind,
  type EntrySplit,
  type HostDashboardSnapshot,
} from "../shared/config";

export interface TaggedCompactionEvent extends DashboardCompactionEvent {
  readonly hostId: string;
  readonly hostLabel: string;
}

export interface AggregatedDashboard {
  readonly generatedAtMs: number;
  readonly ledgerStartedAtMs: number;
  readonly range: DashboardRange;
  readonly hostCount: number;
  readonly compactions: HostDashboardSnapshot["compactions"];
  readonly cache: HostDashboardSnapshot["cache"];
  readonly byEngine: readonly EngineDashboardStats[];
  readonly daily: readonly DailyDashboardBucket[];
  readonly recentEvents: readonly TaggedCompactionEvent[];
}

const ENGINES: readonly EngineKind[] = ENGINE_KINDS;
const MAX_MERGED_EVENTS = 60;

function pct(cached: number, total: number): number | null {
  if (!(total > 0)) return null;
  return Math.min(100, Math.max(0, Math.round((cached / total) * 100)));
}

interface MutableSplit {
  warmCachedTokens: number;
  warmTotalTokens: number;
  warmTurnCount: number;
  coldCachedTokens: number;
  coldTotalTokens: number;
  coldTurnCount: number;
}

function emptyMutableSplit(): MutableSplit {
  return {
    warmCachedTokens: 0,
    warmTotalTokens: 0,
    warmTurnCount: 0,
    coldCachedTokens: 0,
    coldTotalTokens: 0,
    coldTurnCount: 0,
  };
}

function addEntrySplit(target: MutableSplit, source: EntrySplit): void {
  target.warmCachedTokens += source.warmCachedTokens;
  target.warmTotalTokens += source.warmTotalTokens;
  target.warmTurnCount += source.warmTurnCount;
  target.coldCachedTokens += source.coldCachedTokens;
  target.coldTotalTokens += source.coldTotalTokens;
  target.coldTurnCount += source.coldTurnCount;
}

function finalizeSplit(split: MutableSplit): EntrySplit {
  return {
    warmHitPercent: pct(split.warmCachedTokens, split.warmTotalTokens),
    warmCachedTokens: split.warmCachedTokens,
    warmTotalTokens: split.warmTotalTokens,
    warmTurnCount: split.warmTurnCount,
    coldHitPercent: pct(split.coldCachedTokens, split.coldTotalTokens),
    coldCachedTokens: split.coldCachedTokens,
    coldTotalTokens: split.coldTotalTokens,
    coldTurnCount: split.coldTurnCount,
  };
}

export function aggregateHostDashboards(
  entries: readonly {
    hostId: string;
    hostLabel: string;
    snapshot: HostDashboardSnapshot;
  }[],
  range: DashboardRange,
): AggregatedDashboard | null {
  if (entries.length === 0) return null;

  let generatedAtMs = 0;
  let ledgerStartedAtMs = Number.POSITIVE_INFINITY;

  const compactions = {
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
  };

  let entryCachedTokens = 0;
  let entryTotalTokens = 0;
  let allCachedTokens = 0;
  let allTotalTokens = 0;
  let turnCount = 0;
  let callCount = 0;

  // Emit entrySplit only when every aggregated host reports complete v2 split data,
  // preventing mixed-version rolling updates from displaying single-host splits as multi-host totals.
  const allHostsHaveSplit = entries.every(
    ({ snapshot }) =>
      snapshot.cache.entrySplit !== undefined &&
      snapshot.byEngine.every((item) => item.entrySplit !== undefined) &&
      snapshot.daily.every((bucket) => bucket.entrySplit !== undefined),
  );
  const totalSplit = emptyMutableSplit();

  const engineMap = new Map<EngineKind, EngineDashboardStats>();
  const engineSplitMap = new Map<EngineKind, MutableSplit>();
  for (const engine of ENGINES) {
    engineSplitMap.set(engine, emptyMutableSplit());
    engineMap.set(engine, {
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
    });
  }

  const dailyMap = new Map<string, DailyDashboardBucket>();
  const dailySplitMap = new Map<string, MutableSplit>();
  const recentEvents: TaggedCompactionEvent[] = [];

  for (const { hostId, hostLabel, snapshot } of entries) {
    generatedAtMs = Math.max(generatedAtMs, snapshot.generatedAtMs);
    ledgerStartedAtMs = Math.min(ledgerStartedAtMs, snapshot.ledgerStartedAtMs);

    compactions.autoCount += snapshot.compactions.autoCount;
    compactions.manualCount += snapshot.compactions.manualCount;
    compactions.skippedCount += snapshot.compactions.skippedCount;
    compactions.failedCount += snapshot.compactions.failedCount;
    compactions.dryRunCount += snapshot.compactions.dryRunCount;
    compactions.measuredCount += snapshot.compactions.measuredCount;
    compactions.shedContextTokens += snapshot.compactions.shedContextTokens;
    compactions.postCompactCalls += snapshot.compactions.postCompactCalls;
    compactions.postCompactSavedTokens += snapshot.compactions.postCompactSavedTokens;
    compactions.estimatedSavingsUsd += snapshot.compactions.estimatedSavingsUsd;

    entryCachedTokens += snapshot.cache.entryCachedTokens;
    entryTotalTokens += snapshot.cache.entryTotalTokens;
    allCachedTokens += snapshot.cache.allCachedTokens;
    allTotalTokens += snapshot.cache.allTotalTokens;
    turnCount += snapshot.cache.turnCount;
    callCount += snapshot.cache.callCount;
    if (allHostsHaveSplit && snapshot.cache.entrySplit) {
      addEntrySplit(totalSplit, snapshot.cache.entrySplit);
    }

    for (const item of snapshot.byEngine) {
      const target = engineMap.get(item.engine)!;
      target.autoCount += item.autoCount;
      target.manualCount += item.manualCount;
      target.skippedCount += item.skippedCount;
      target.failedCount += item.failedCount;
      target.dryRunCount += item.dryRunCount;
      target.measuredCompactionCount += item.measuredCompactionCount;
      target.shedContextTokens += item.shedContextTokens;
      target.postCompactCalls += item.postCompactCalls;
      target.postCompactSavedTokens += item.postCompactSavedTokens;
      target.estimatedSavingsUsd += item.estimatedSavingsUsd;
      target.entryCachedTokens += item.entryCachedTokens;
      target.entryTotalTokens += item.entryTotalTokens;
      target.allCachedTokens += item.allCachedTokens;
      target.allTotalTokens += item.allTotalTokens;
      target.turnCount += item.turnCount;
      target.callCount += item.callCount;
      if (allHostsHaveSplit && item.entrySplit) {
        addEntrySplit(engineSplitMap.get(item.engine)!, item.entrySplit);
      }
    }

    for (const bucket of snapshot.daily) {
      const target = dailyMap.get(bucket.date) ?? {
        date: bucket.date,
        autoCount: 0,
        manualCount: 0,
        entryHitPercent: null,
        turnHitPercent: null,
        entryCachedTokens: 0,
        entryTotalTokens: 0,
        allCachedTokens: 0,
        allTotalTokens: 0,
        turnCount: 0,
        shedContextTokens: 0,
        postCompactSavedTokens: 0,
        estimatedSavingsUsd: 0,
      };
      target.autoCount += bucket.autoCount;
      target.manualCount += bucket.manualCount;
      target.entryCachedTokens += bucket.entryCachedTokens;
      target.entryTotalTokens += bucket.entryTotalTokens;
      target.allCachedTokens += bucket.allCachedTokens;
      target.allTotalTokens += bucket.allTotalTokens;
      target.turnCount += bucket.turnCount;
      target.shedContextTokens += bucket.shedContextTokens;
      target.postCompactSavedTokens += bucket.postCompactSavedTokens;
      target.estimatedSavingsUsd += bucket.estimatedSavingsUsd;
      dailyMap.set(bucket.date, target);
      if (allHostsHaveSplit && bucket.entrySplit) {
        let splitTarget = dailySplitMap.get(bucket.date);
        if (!splitTarget) {
          splitTarget = emptyMutableSplit();
          dailySplitMap.set(bucket.date, splitTarget);
        }
        addEntrySplit(splitTarget, bucket.entrySplit);
      }
    }

    for (const event of snapshot.recentEvents) {
      recentEvents.push({
        ...event,
        hostId,
        hostLabel,
      });
    }
  }

  const byEngine = ENGINES.map((engine) => {
    const item = engineMap.get(engine)!;
    return {
      ...item,
      estimatedSavingsUsd: Math.round(item.estimatedSavingsUsd * 10_000) / 10_000,
      entryHitPercent: pct(item.entryCachedTokens, item.entryTotalTokens),
      turnHitPercent: pct(item.allCachedTokens, item.allTotalTokens),
      ...(allHostsHaveSplit ? { entrySplit: finalizeSplit(engineSplitMap.get(engine)!) } : {}),
    };
  });

  const daily = [...dailyMap.values()]
    .sort((a, b) => a.date.localeCompare(b.date))
    .map((bucket) => ({
      ...bucket,
      estimatedSavingsUsd: Math.round(bucket.estimatedSavingsUsd * 10_000) / 10_000,
      entryHitPercent: pct(bucket.entryCachedTokens, bucket.entryTotalTokens),
      turnHitPercent: pct(bucket.allCachedTokens, bucket.allTotalTokens),
      ...(allHostsHaveSplit
        ? { entrySplit: finalizeSplit(dailySplitMap.get(bucket.date) ?? emptyMutableSplit()) }
        : {}),
    }));

  recentEvents.sort((a, b) => b.atMs - a.atMs);

  return {
    generatedAtMs,
    ledgerStartedAtMs: Number.isFinite(ledgerStartedAtMs) ? ledgerStartedAtMs : Date.now(),
    range,
    hostCount: entries.length,
    compactions: {
      ...compactions,
      estimatedSavingsUsd: Math.round(compactions.estimatedSavingsUsd * 10_000) / 10_000,
    },
    cache: {
      entryHitPercent: pct(entryCachedTokens, entryTotalTokens),
      turnHitPercent: pct(allCachedTokens, allTotalTokens),
      entryCachedTokens,
      entryTotalTokens,
      allCachedTokens,
      allTotalTokens,
      turnCount,
      callCount,
      ...(allHostsHaveSplit ? { entrySplit: finalizeSplit(totalSplit) } : {}),
    },
    byEngine,
    daily,
    recentEvents: recentEvents.slice(0, MAX_MERGED_EVENTS),
  };
}
