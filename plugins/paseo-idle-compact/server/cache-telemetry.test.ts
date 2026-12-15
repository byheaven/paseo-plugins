import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  clearTelemetryCaches,
  getTelemetryCacheStats,
  MAX_SUMMARY_CACHE_FILES,
  scanLocalTranscriptTurns,
} from "./cache-telemetry.ts";
import { buildHostDashboard, rangeSinceMs } from "./dashboard.ts";
import type { IdleCompactConfig } from "../shared/config.ts";

const baseConfig: IdleCompactConfig = {
  dryRun: false,
  showPillBelowThreshold: true,
  tokenThreshold: 200_000,
  antigravityIdleMinutes: 30,
  claudeIdleMinutes: 50,
  codexIdleMinutes: 0,
  ompIdleMinutes: 0,
  piIdleMinutes: 30,
  antigravityInputUsdPerMillion: 2,
  claudeInputUsdPerMillion: 5,
  codexInputUsdPerMillion: 2.5,
  ompInputUsdPerMillion: 2,
  piInputUsdPerMillion: 2,
};

async function writeTranscript(filePath: string, content: string, mtimeMs?: number): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, content, "utf8");
  if (mtimeMs !== undefined) {
    const date = new Date(mtimeMs);
    await utimes(filePath, date, date);
  }
}

test("streams large >16MB transcripts, skips oversized garbage lines, and parses tail turns accurately", async () => {
  clearTelemetryCaches();
  const tmpHome = await mkdtemp(path.join(os.tmpdir(), "idle-compact-stream-"));
  try {
    const nowMs = Date.now();
    const claudePath = path.join(tmpHome, ".claude", "projects", "-tmp-large", "session-large.jsonl");

    // Prefix >16MB of noise so streaming starts mid-file and skips the leading partial line,
    // followed by a >2MB oversized tool_result line and two valid recent turns (including split UTF-8).
    const noiseLine = `${JSON.stringify({ type: "progress", payload: "x".repeat(4000) })}\n`;
    const prefixRepeats = Math.ceil((17 * 1024 * 1024) / noiseLine.length);
    const oversizedLine = `${JSON.stringify({
      type: "user",
      toolUseResult: { ok: true },
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "t1", content: "y".repeat(2_300_000) }],
      },
    })}\n`;
    const toolResultLine = `${JSON.stringify({
      type: "user",
      toolUseResult: { ok: true },
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "t2", content: "z".repeat(40_000) }],
      },
    })}\n`;
    const apiBlobLine = `${JSON.stringify({
      type: "api-request-blob",
      sessionId: "session-large",
      messages: [{ role: "user", content: "blob ".repeat(50_000) }],
      usage: { input_tokens: 999999 },
    })}\n`;

    const t1 = new Date(nowMs - 2 * 60_000).toISOString();
    const t2 = new Date(nowMs - 60_000).toISOString();
    const validTail = [
      JSON.stringify({
        type: "user",
        timestamp: t1,
        message: { role: "user", content: `请检查中文边界 ${"中".repeat(25_000)}` },
      }),
      JSON.stringify({
        type: "assistant",
        requestId: "req_a",
        timestamp: t1,
        message: {
          id: "msg_a",
          model: "claude-opus-5-5",
          usage: { input_tokens: 100, cache_creation_input_tokens: 900, cache_read_input_tokens: 9_000 },
        },
      }),
      toolResultLine.trim(),
      apiBlobLine.trim(),
      JSON.stringify({
        type: "user",
        timestamp: t1,
        message: { role: "user", content: [{ type: "text", text: "skill ".repeat(400) }] },
        isMeta: true,
      }),
      JSON.stringify({
        type: "assistant",
        requestId: "req_b",
        timestamp: t1,
        message: {
          id: "msg_b",
          model: "claude-opus-5-5",
          usage: { input_tokens: 50, cache_creation_input_tokens: 50, cache_read_input_tokens: 9_900 },
        },
      }),
      oversizedLine.trim(),
      JSON.stringify({
        type: "user",
        timestamp: t2,
        message: { role: "user", content: "second turn" },
      }),
      JSON.stringify({
        type: "assistant",
        requestId: "req_c",
        timestamp: t2,
        message: {
          id: "msg_c",
          model: "claude-opus-5-5",
          usage: { input_tokens: 5_000, cache_creation_input_tokens: 0, cache_read_input_tokens: 5_000 },
        },
      }),
    ].join("\n");

    const chunks: string[] = [];
    for (let i = 0; i < prefixRepeats; i += 1) {
      chunks.push(noiseLine);
    }
    chunks.push(validTail);
    await writeTranscript(claudePath, chunks.join(""), nowMs);

    const beforeRss = process.memoryUsage().rss;
    const turns = await scanLocalTranscriptTurns({ homeDir: tmpHome, sinceMs: nowMs - 86400_000 });
    const afterRss = process.memoryUsage().rss;

    assert.equal(turns.length, 2);
    assert.equal(turns[0]!.engine, "claude");
    assert.equal(turns[0]!.callCount, 2);
    assert.equal(turns[0]!.entryCachedTokens, 9_000);
    assert.equal(turns[0]!.entryTotalTokens, 10_000);
    assert.equal(turns[0]!.allCachedTokens, 18_900);
    assert.equal(turns[0]!.allTotalTokens, 20_000);
    assert.equal(turns[1]!.callCount, 1);
    assert.equal(turns[1]!.entryCachedTokens, 5_000);
    assert.equal(turns[1]!.entryTotalTokens, 10_000);

    // Streaming a 19MB+ file must not retain a multi-hundred-MB spike.
    assert.ok(afterRss - beforeRss < 120 * 1024 * 1024, `unexpected RSS delta: ${afterRss - beforeRss}`);
    const stats = getTelemetryCacheStats();
    assert.equal(stats.fileCount, 1);
    assert.equal(stats.bucketCount, 2);
  } finally {
    clearTelemetryCaches();
    await rm(tmpHome, { recursive: true, force: true });
  }
});

test("compacts high-turn transcripts without distorting 7d/30d/all dashboard totals or daily buckets", async () => {
  clearTelemetryCaches();
  const tmpHome = await mkdtemp(path.join(os.tmpdir(), "idle-compact-compact-"));
  try {
    const nowMs = Date.parse("2026-12-08T18:00:00Z");
    const dayMs = 24 * 60 * 60_000;
    const agyPath = path.join(
      tmpHome,
      ".gemini",
      "antigravity-cli",
      "brain",
      "high-turn-session",
      ".system_generated",
      "logs",
      "transcript.jsonl",
    );

    const lines: string[] = [];
    // 50 turns 10 days ago (inside 30d, outside 7d) + 50 turns 1 day ago (inside 7d & 30d).
    for (let i = 0; i < 50; i += 1) {
      const ts = new Date(nowMs - 10 * dayMs + i * 10_000).toISOString();
      lines.push(JSON.stringify({ type: "USER_INPUT", created_at: ts }));
      lines.push(
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          status: "DONE",
          created_at: ts,
          input_tokens: 200,
          cache_read_tokens: 800,
        }),
      );
    }
    for (let i = 0; i < 50; i += 1) {
      const ts = new Date(nowMs - 1 * dayMs + i * 10_000).toISOString();
      lines.push(JSON.stringify({ type: "USER_INPUT", created_at: ts }));
      lines.push(
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          status: "DONE",
          created_at: ts,
          input_tokens: 100,
          cache_read_tokens: 900,
        }),
      );
    }
    await writeTranscript(agyPath, lines.join("\n"), nowMs);

    const turns7d = await scanLocalTranscriptTurns({ homeDir: tmpHome, sinceMs: rangeSinceMs("7d", nowMs) });
    const turns30d = await scanLocalTranscriptTurns({ homeDir: tmpHome, sinceMs: rangeSinceMs("30d", nowMs) });
    const turnsAll = await scanLocalTranscriptTurns({ homeDir: tmpHome, sinceMs: 0 });

    // 100 raw turns within two short windows compact into far fewer cache buckets.
    const stats = getTelemetryCacheStats();
    assert.equal(stats.fileCount, 1);
    assert.ok(stats.bucketCount < 10, `expected compact bucketing, got ${stats.bucketCount}`);

    const emptyLedger = { version: 1 as const, startedAtMs: nowMs - 20 * dayMs, records: [] };
    const dash7d = buildHostDashboard({ nowMs, range: "7d", config: baseConfig, ledger: emptyLedger, turns: turns7d });
    const dash30d = buildHostDashboard({ nowMs, range: "30d", config: baseConfig, ledger: emptyLedger, turns: turns30d });
    const dashAll = buildHostDashboard({ nowMs, range: "all", config: baseConfig, ledger: emptyLedger, turns: turnsAll });

    assert.equal(dash7d.cache.turnCount, 50);
    assert.equal(dash7d.cache.callCount, 50);
    assert.equal(dash7d.cache.entryHitPercent, 90);
    assert.equal(dash30d.cache.turnCount, 100);
    assert.equal(dash30d.cache.callCount, 100);
    assert.equal(dash30d.cache.entryHitPercent, 85);
    assert.equal(dashAll.cache.turnCount, 100);
    assert.equal(dashAll.cache.entryHitPercent, 85);
  } finally {
    clearTelemetryCaches();
    await rm(tmpHome, { recursive: true, force: true });
  }
});

test("enforces bounded LRU summary cache capacity across many transcripts and refreshes modified files", async () => {
  clearTelemetryCaches();
  const tmpHome = await mkdtemp(path.join(os.tmpdir(), "idle-compact-lru-"));
  try {
    const nowMs = Date.now();
    const totalFiles = MAX_SUMMARY_CACHE_FILES + 40;
    const perEngine = Math.ceil(totalFiles / 3);
    const ts = new Date(nowMs - 60_000).toISOString();

    const claudeDir = path.join(tmpHome, ".claude", "projects", "-tmp-lru");
    const codexDir = path.join(tmpHome, ".codex", "sessions", "2026", "12", "08");
    await mkdir(claudeDir, { recursive: true });
    await mkdir(codexDir, { recursive: true });

    const indices = Array.from({ length: perEngine }, (_, i) => i);
    for (let start = 0; start < indices.length; start += 32) {
      const batch = indices.slice(start, start + 32);
      await Promise.all(
        batch.map(async (i) => {
          const mtime = nowMs - i * 1000;
          const agyPath = path.join(
            tmpHome,
            ".gemini",
            "antigravity-cli",
            "brain",
            `agy-${i}`,
            ".system_generated",
            "logs",
            "transcript.jsonl",
          );
          const claudePath = path.join(claudeDir, `claude-${i}.jsonl`);
          const codexPath = path.join(codexDir, `rollout-${i}.jsonl`);
          const date = new Date(mtime);
          await mkdir(path.dirname(agyPath), { recursive: true });
          await Promise.all([
            writeFile(
              agyPath,
              JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", created_at: ts, input_tokens: 100, cache_read_tokens: 900 }),
              "utf8",
            ).then(() => utimes(agyPath, date, date)),
            writeFile(
              claudePath,
              JSON.stringify({
                type: "assistant",
                requestId: `r-${i}`,
                timestamp: ts,
                message: { id: `m-${i}`, model: "claude-opus-5-5", usage: { input_tokens: 100, cache_read_input_tokens: 900 } },
              }),
              "utf8",
            ).then(() => utimes(claudePath, date, date)),
            writeFile(
              codexPath,
              JSON.stringify({
                timestamp: ts,
                type: "event_msg",
                payload: { type: "token_count", info: { last_token_usage: { input_tokens: 1000, cached_input_tokens: 900 }, total_token_usage: { input_tokens: 1000 } } },
              }),
              "utf8",
            ).then(() => utimes(codexPath, date, date)),
          ]);
        }),
      );
    }

    const scanned = await scanLocalTranscriptTurns({ homeDir: tmpHome, sinceMs: nowMs - 86400_000 });
    assert.equal(scanned.length, perEngine * 3);

    const stats = getTelemetryCacheStats();
    assert.ok(
      stats.fileCount <= MAX_SUMMARY_CACHE_FILES,
      `cache exceeded file cap: ${stats.fileCount} > ${MAX_SUMMARY_CACHE_FILES}`,
    );

    // Modifying a file updates its stamp and reflects the new turn on rescan.
    const modifiedPath = path.join(tmpHome, ".gemini", "antigravity-cli", "brain", "agy-0", ".system_generated", "logs", "transcript.jsonl");
    const ts2 = new Date(nowMs - 10_000).toISOString();
    await writeTranscript(
      modifiedPath,
      [
        JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", created_at: ts, input_tokens: 100, cache_read_tokens: 900 }),
        JSON.stringify({ type: "USER_INPUT", created_at: ts2 }),
        JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", created_at: ts2, input_tokens: 500, cache_read_tokens: 500 }),
      ].join("\n"),
      nowMs + 5_000,
    );
    const rescanned = await scanLocalTranscriptTurns({ homeDir: tmpHome, sinceMs: nowMs - 86400_000 });
    assert.equal(rescanned.length, perEngine * 3 + 1);

    clearTelemetryCaches();
    assert.deepEqual(getTelemetryCacheStats(), {
      fileCount: 0,
      bucketCount: 0,
      totalBytes: 0,
      codexPathCount: 0,
    });
  } finally {
    clearTelemetryCaches();
    await rm(tmpHome, { recursive: true, force: true });
  }
});
