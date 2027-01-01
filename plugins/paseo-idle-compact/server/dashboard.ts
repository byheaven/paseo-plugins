import {
  ENGINE_KINDS,
  type DailyDashboardBucket,
  type DashboardCompactionEvent,
  type DashboardRange,
  type EngineDashboardStats,
  type EngineKind,
  type EntrySplit,
  type HostDashboardSnapshot,
  type IdleCompactConfig,
} from "../shared/config";
import type { ScannedTurnSample } from "./cache-telemetry";
import type { CompactionLedgerRecord, PersistedLedgerData } from "./ledger";

const ENGINES: readonly EngineKind[] = ENGINE_KINDS;
const CACHED_READ_RATE_MULTIPLIER = 0.1;
const DAY_MS = 24 * 60 * 60_000;
const MAX_RECENT_EVENTS = 50;

export function inputUsdPerMillionForEngine(
  engine: EngineKind,
  config: IdleCompactConfig,
): number {
  switch (engine) {
    case "antigravity":
      return config.antigravityInputUsdPerMillion;
    case "claude":
      return config.claudeInputUsdPerMillion;
    case "codex":
      return config.codexInputUsdPerMillion;
    case "omp":
      return config.ompInputUsdPerMillion;
    case "pi":
      return config.piInputUsdPerMillion;
  }
}

export function estimateCompactionSavingsUsd(
  record: Pick<
    CompactionLedgerRecord,
    "engine" | "savedContextTokens" | "postCompactWarmCalls" | "postCompactColdCalls"
  >,
  config: IdleCompactConfig,
): number {
  if (record.savedContextTokens === null || record.savedContextTokens <= 0) return 0;
  const totalCalls = record.postCompactWarmCalls + record.postCompactColdCalls;
  if (totalCalls <= 0) return 0;
  const inputRate = inputUsdPerMillionForEngine(record.engine, config);
  if (!(inputRate > 0)) return 0;
  const savedMillions = record.savedContextTokens / 1_000_000;
  const warmUsd = savedMillions * record.postCompactWarmCalls * inputRate * CACHED_READ_RATE_MULTIPLIER;
  const coldUsd = savedMillions * record.postCompactColdCalls * inputRate;
  return Math.round((warmUsd + coldUsd) * 10_000) / 10_000;
}

export function rangeSinceMs(range: DashboardRange, nowMs: number): number {
  if (range === "7d") return nowMs - 7 * DAY_MS;
  if (range === "30d") return nowMs - 30 * DAY_MS;
  return 0;
}

export function localDateKey(atMs: number): string {
  const date = new Date(atMs);
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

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

function addTurnSplit(target: MutableSplit, turn: ScannedTurnSample): void {
  target.warmCachedTokens += turn.warmEntryCachedTokens ?? 0;
  target.warmTotalTokens += turn.warmEntryTotalTokens ?? 0;
  target.warmTurnCount += turn.warmTurnCount ?? 0;
  target.coldCachedTokens += turn.coldStartCachedTokens ?? 0;
  target.coldTotalTokens += turn.coldStartTotalTokens ?? 0;
  target.coldTurnCount += turn.coldStartTurnCount ?? 0;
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

function toDashboardEvent(
  record: CompactionLedgerRecord,
  config: IdleCompactConfig,
): DashboardCompactionEvent {
  const postCompactCalls = record.postCompactWarmCalls + record.postCompactColdCalls;
  const postCompactSavedTokens =
    record.savedContextTokens !== null ? record.savedContextTokens * postCompactCalls : 0;
  return {
    id: record.id,
    atMs: record.atMs,
    agentId: record.agentId,
    title: record.title,
    engine: record.engine,
    provider: record.provider,
    model: record.model,
    trigger: record.trigger,
    outcome: record.outcome,
    attemptId: record.attemptId,
    verificationState: record.verificationState,
    reason: record.reason,
    preTokens: record.preTokens,
    postTokens: record.postTokens,
    savedContextTokens: record.savedContextTokens,
    postCompactCalls,
    postCompactWarmCalls: record.postCompactWarmCalls,
    postCompactColdCalls: record.postCompactColdCalls,
    postCompactSavedTokens,
    estimatedSavingsUsd: estimateCompactionSavingsUsd(record, config),
  };
}

export function buildHostDashboard(input: {
  nowMs: number;
  range: DashboardRange;
  config: IdleCompactConfig;
  ledger: PersistedLedgerData;
  turns: readonly ScannedTurnSample[];
}): HostDashboardSnapshot {
  const { nowMs, range, config, ledger, turns } = input;
  const sinceMs = rangeSinceMs(range, nowMs);

  const filteredRecords = ledger.records.filter((item) => item.atMs >= sinceMs);
  const filteredTurns = turns.filter((item) => item.atMs >= sinceMs);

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

  const daysToShow = range === "7d" ? 7 : 30;
  const baseDate = new Date(nowMs);
  const dailyMap = new Map<string, DailyDashboardBucket>();
  const dailySplitMap = new Map<string, MutableSplit>();
  for (let offset = daysToShow - 1; offset >= 0; offset -= 1) {
    const d = new Date(baseDate.getFullYear(), baseDate.getMonth(), baseDate.getDate() - offset);
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    dailySplitMap.set(key, emptyMutableSplit());
    dailyMap.set(key, {
      date: key,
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
    });
  }

  let autoCount = 0;
  let manualCount = 0;
  let skippedCount = 0;
  let failedCount = 0;
  let dryRunCount = 0;
  let measuredCount = 0;
  let shedContextTokens = 0;
  let postCompactCalls = 0;
  let postCompactSavedTokens = 0;
  let estimatedSavingsUsd = 0;

  const events: DashboardCompactionEvent[] = [];
  for (const record of filteredRecords) {
    const event = toDashboardEvent(record, config);
    events.push(event);
    const eng = engineMap.get(record.engine)!;
    const day = dailyMap.get(localDateKey(record.atMs));

    if (record.outcome === "compacted") {
      if (record.trigger === "auto") {
        autoCount += 1;
        eng.autoCount += 1;
        if (day) day.autoCount += 1;
      } else {
        manualCount += 1;
        eng.manualCount += 1;
        if (day) day.manualCount += 1;
      }
      if (record.savedContextTokens !== null) {
        measuredCount += 1;
        eng.measuredCompactionCount += 1;
        shedContextTokens += record.savedContextTokens;
        eng.shedContextTokens += record.savedContextTokens;
        if (day) day.shedContextTokens += record.savedContextTokens;
      }
      postCompactCalls += event.postCompactCalls;
      eng.postCompactCalls += event.postCompactCalls;
      postCompactSavedTokens += event.postCompactSavedTokens;
      eng.postCompactSavedTokens += event.postCompactSavedTokens;
      estimatedSavingsUsd += event.estimatedSavingsUsd;
      eng.estimatedSavingsUsd += event.estimatedSavingsUsd;
      if (day) {
        day.postCompactSavedTokens += event.postCompactSavedTokens;
        day.estimatedSavingsUsd += event.estimatedSavingsUsd;
      }
    } else if (record.outcome === "skipped") {
      skippedCount += 1;
      eng.skippedCount += 1;
    } else if (record.outcome === "failed") {
      failedCount += 1;
      eng.failedCount += 1;
    } else if (record.outcome === "dry_run") {
      dryRunCount += 1;
      eng.dryRunCount += 1;
    }
  }

  let entryCachedTokens = 0;
  let entryTotalTokens = 0;
  let allCachedTokens = 0;
  let allTotalTokens = 0;
  let turnCount = 0;
  let callCount = 0;
  const totalSplit = emptyMutableSplit();

  for (const turn of filteredTurns) {
    const count = turn.turnCount ?? 1;
    entryCachedTokens += turn.entryCachedTokens;
    entryTotalTokens += turn.entryTotalTokens;
    allCachedTokens += turn.allCachedTokens;
    allTotalTokens += turn.allTotalTokens;
    turnCount += count;
    callCount += turn.callCount;
    addTurnSplit(totalSplit, turn);

    const eng = engineMap.get(turn.engine)!;
    eng.entryCachedTokens += turn.entryCachedTokens;
    eng.entryTotalTokens += turn.entryTotalTokens;
    eng.allCachedTokens += turn.allCachedTokens;
    eng.allTotalTokens += turn.allTotalTokens;
    eng.turnCount += count;
    eng.callCount += turn.callCount;
    addTurnSplit(engineSplitMap.get(turn.engine)!, turn);

    const dayKey = localDateKey(turn.atMs);
    const day = dailyMap.get(dayKey);
    if (day) {
      day.entryCachedTokens += turn.entryCachedTokens;
      day.entryTotalTokens += turn.entryTotalTokens;
      day.allCachedTokens += turn.allCachedTokens;
      day.allTotalTokens += turn.allTotalTokens;
      day.turnCount += count;
      addTurnSplit(dailySplitMap.get(dayKey)!, turn);
    }
  }

  const byEngine = ENGINES.map((engine) => {
    const item = engineMap.get(engine)!;
    return {
      ...item,
      estimatedSavingsUsd: Math.round(item.estimatedSavingsUsd * 10_000) / 10_000,
      entryHitPercent: pct(item.entryCachedTokens, item.entryTotalTokens),
      turnHitPercent: pct(item.allCachedTokens, item.allTotalTokens),
      entrySplit: finalizeSplit(engineSplitMap.get(engine)!),
    };
  });

  const daily = [...dailyMap.values()].map((bucket) => ({
    ...bucket,
    estimatedSavingsUsd: Math.round(bucket.estimatedSavingsUsd * 10_000) / 10_000,
    entryHitPercent: pct(bucket.entryCachedTokens, bucket.entryTotalTokens),
    turnHitPercent: pct(bucket.allCachedTokens, bucket.allTotalTokens),
    entrySplit: finalizeSplit(dailySplitMap.get(bucket.date)!),
  }));

  return {
    generatedAtMs: nowMs,
    ledgerStartedAtMs: ledger.startedAtMs,
    range,
    config,
    compactions: {
      autoCount,
      manualCount,
      skippedCount,
      failedCount,
      dryRunCount,
      measuredCount,
      shedContextTokens,
      postCompactCalls,
      postCompactSavedTokens,
      estimatedSavingsUsd: Math.round(estimatedSavingsUsd * 10_000) / 10_000,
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
      entrySplit: finalizeSplit(totalSplit),
    },
    byEngine,
    daily,
    recentEvents: events.slice(0, MAX_RECENT_EVENTS),
  };
}
