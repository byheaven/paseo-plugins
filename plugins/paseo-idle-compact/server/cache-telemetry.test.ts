import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  clearTelemetryCaches,
  getTelemetryCacheStats,
  observeSessionCacheStatus,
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

test("keeps over 512 transcripts warm across engines and refreshes modified files", async () => {
  clearTelemetryCaches();
  const tmpHome = await mkdtemp(path.join(os.tmpdir(), "idle-compact-lru-"));
  try {
    const nowMs = Date.now();
    const perEngine = 224;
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
    assert.equal(stats.fileCount, 672);
    const warm = await scanLocalTranscriptTurns({ homeDir: tmpHome, sinceMs: nowMs - 86400_000 });
    assert.deepEqual(warm, scanned);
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

test("restarts reuse only verified summaries, recover from broken storage and preserve dashboard totals", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "idle-restart-"));
  try {
    const nowMs = Date.now();
    const dir = path.join(home, ".paseo", "plugin-data", "paseo-idle-compact");
    const index = path.join(dir, "summaries.json");
    const sessions = path.join(home, ".claude", "projects", "private-project");
    const active = path.join(sessions, "private-session.jsonl");
    const line = (input: number, days = 0) => JSON.stringify({
      type: "assistant",
      timestamp: new Date(nowMs - days * 86400_000).toISOString(),
      message: { id: "private-id", content: "never store this", usage: { input_tokens: input, cache_read_input_tokens: 900 } },
    });
    await writeTranscript(active, line(100));
    await writeTranscript(path.join(sessions, "old.jsonl"), line(300, 12), nowMs - 12 * 86400_000);
    await writeTranscript(path.join(sessions, "empty.jsonl"), '{"type":"progress"}');
    await mkdir(dir, { recursive: true });
    await chmod(dir, 0o755);

    const bundle = await Bun.build({
      entrypoints: [path.join(import.meta.dir, "cache-telemetry.ts")],
      target: "node",
      outdir: home,
      naming: "scan.mjs",
    });
    assert.equal(bundle.success, true);
    const scan = (days = 30) => JSON.parse(execFileSync("node", ["--input-type=module", "-e", `
      import fs from "node:fs/promises";
      import { syncBuiltinESMExports } from "node:module";
      let reads = 0;
      const open = fs.open;
      fs.open = (file, ...rest) => {
        if (String(file).endsWith(".jsonl")) reads++;
        return open(file, ...rest);
      };
      syncBuiltinESMExports();
      const { scanLocalTranscriptTurns } = await import("./scan.mjs");
      const turns = await scanLocalTranscriptTurns({ sinceMs: ${nowMs - days * 86400_000} });
      console.log(JSON.stringify({ reads, turns }));
    `], { cwd: home, env: { ...process.env, HOME: home, PASEO_HOME: path.join(home, ".paseo") }, encoding: "utf8", timeout: 5000 }));
    const cold = scan();
    assert.equal(cold.reads, 3);
    assert.equal(cold.turns.length, 2);
    const warm = scan();
    assert.equal(warm.reads, 0);
    const dashboard = (turns: typeof cold.turns) => buildHostDashboard({
      nowMs, range: "30d", config: baseConfig, ledger: { version: 1, startedAtMs: nowMs - 20 * 86400_000, records: [] }, turns,
    });
    assert.deepEqual(dashboard(warm.turns), dashboard(cold.turns));
    assert.equal(dashboard(warm.turns).cache.turnCount, 2);
    const raw = await readFile(index, "utf8");
    assert.doesNotMatch(raw, /private|never store this|jsonl/);
    assert.equal((await stat(dir)).mode & 0o777, 0o700);
    assert.equal((await stat(index)).mode & 0o777, 0o600);
    const firstWrite = (await stat(index)).mtimeMs;
    assert.equal(scan(7).reads, 0);
    assert.equal((await stat(index)).mtimeMs, firstWrite);
    await writeTranscript(active, line(900), nowMs + 2000);
    const changed = scan(7);
    assert.equal(changed.reads, 1);
    assert.equal(dashboard(changed.turns).cache.entryHitPercent, 50);
    const all = scan();
    assert.equal(all.reads, 0);
    assert.equal(all.turns.length, 2);
    const valid = await readFile(index, "utf8");
    for (const invalid of ["{", '{"version":0}', valid.replace("900", "901")]) {
      assert.notEqual(invalid, valid);
      await writeFile(index, invalid);
      const rebuilt = scan();
      assert.equal(rebuilt.reads, 3);
      assert.deepEqual(dashboard(rebuilt.turns), dashboard(all.turns));
    }
    assert.deepEqual(await readdir(dir), ["summaries.json"]);
    await rm(index);
    await mkdir(index);
    assert.deepEqual(dashboard(scan().turns), dashboard(all.turns));
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}, 15000);

test("IC-3: readCachedTailStatus expands beyond 64 KB when initial tail window has not reached turn boundary", async () => {
  clearTelemetryCaches();
  const tmpHome = await mkdtemp(path.join(os.tmpdir(), "idle-compact-ic3-"));
  try {
    const cwd = "/tmp/ic3-proj";
    const claudePath = path.join(tmpHome, ".claude", "projects", "-tmp-ic3-proj", "sess-ic3.jsonl");
    const t1 = "2026-12-25T10:00:00.000Z";
    const t2 = "2026-12-25T10:00:05.000Z";
    const lines = [
      JSON.stringify({ type: "user", timestamp: t1, message: { role: "user", content: "read big file" } }),
      JSON.stringify({
        type: "assistant",
        requestId: "req-cold",
        timestamp: t1,
        message: {
          id: "msg-cold",
          model: "claude-opus-5-6",
          usage: {
            input_tokens: 200_000,
            cache_creation_input_tokens: 200_000,
            cache_read_input_tokens: 0,
            cache_creation: { ephemeral_1h_input_tokens: 200_000 },
          },
        },
      }),
      JSON.stringify({
        type: "user",
        timestamp: t1,
        toolUseResult: { ok: true },
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "X".repeat(72 * 1024) }] },
      }),
      JSON.stringify({
        type: "assistant",
        requestId: "req-warm",
        timestamp: t2,
        message: {
          id: "msg-warm",
          model: "claude-opus-5-6",
          usage: {
            input_tokens: 2_000,
            cache_creation_input_tokens: 2_000,
            cache_read_input_tokens: 196_000,
            cache_creation: { ephemeral_1h_input_tokens: 2_000 },
          },
        },
      }),
    ];
    await writeTranscript(claudePath, lines.join("\n"));

    const observed = await observeSessionCacheStatus(
      { provider: "claude", cwd, persistence: { sessionId: "sess-ic3" } },
      { homeDir: tmpHome },
    );
    assert.equal(observed.cacheStatus.hitPercent, 0);
    assert.equal(observed.cacheStatus.turnCallCount, 2);

    // Also verify turns >512 KB (e.g. ~700 KB across 35 tool calls) expand cleanly to reach turn start.
    const bigPath = path.join(tmpHome, ".claude", "projects", "-tmp-ic3-proj", "sess-ic3-big.jsonl");
    const bigLines: string[] = [
      JSON.stringify({ type: "user", timestamp: t1, message: { role: "user", content: "long multi-tool turn" } }),
      JSON.stringify({
        type: "assistant",
        requestId: "req-big-0",
        timestamp: t1,
        message: {
          id: "msg-big-0",
          model: "claude-opus-5-6",
          usage: {
            input_tokens: 200_000,
            cache_creation_input_tokens: 200_000,
            cache_read_input_tokens: 0,
            cache_creation: { ephemeral_1h_input_tokens: 200_000 },
          },
        },
      }),
    ];
    for (let i = 1; i <= 35; i += 1) {
      bigLines.push(
        JSON.stringify({
          type: "user",
          timestamp: t1,
          toolUseResult: { ok: true },
          message: { role: "user", content: [{ type: "tool_result", tool_use_id: `tb-${i}`, content: "Y".repeat(20 * 1024) }] },
        }),
      );
      bigLines.push(
        JSON.stringify({
          type: "assistant",
          requestId: `req-big-${i}`,
          timestamp: t2,
          message: {
            id: `msg-big-${i}`,
            model: "claude-opus-5-6",
            usage: {
              input_tokens: 2_000,
              cache_creation_input_tokens: 2_000,
              cache_read_input_tokens: 196_000,
              cache_creation: { ephemeral_1h_input_tokens: 2_000 },
            },
          },
        }),
      );
    }
    await writeTranscript(bigPath, bigLines.join("\n"));
    const observedBig = await observeSessionCacheStatus(
      { provider: "claude", cwd, persistence: { sessionId: "sess-ic3-big" } },
      { homeDir: tmpHome },
    );
    assert.equal(observedBig.cacheStatus.hitPercent, 0);
    assert.equal(observedBig.cacheStatus.turnCallCount, 36);
  } finally {
    clearTelemetryCaches();
    await rm(tmpHome, { recursive: true, force: true });
  }
});

test("IC-4: Claude fast path ignores subagent progress lines and reads cache_read_input_tokens after iterations", async () => {
  clearTelemetryCaches();
  const tmpHome = await mkdtemp(path.join(os.tmpdir(), "idle-compact-ic4-"));
  try {
    const nowMs = Date.now();
    const t1 = new Date(nowMs - 60_000).toISOString();
    const t2 = new Date(nowMs - 30_000).toISOString();
    const claudeDir = path.join(tmpHome, ".claude", "projects", "-tmp-ic4");

    // 1. Subagent progress lines containing nested user/assistant/usage must NOT create phantom turns or calls.
    const progressPath = path.join(claudeDir, "progress-subagent.jsonl");
    const progressLines = [
      JSON.stringify({ type: "user", timestamp: t1, message: { role: "user", content: "run parent task" } }),
      JSON.stringify({
        type: "assistant",
        requestId: "req-p1",
        timestamp: t1,
        message: { id: "m-p1", model: "claude-opus-5-6", usage: { input_tokens: 1000, cache_read_input_tokens: 9000 } },
      }),
      JSON.stringify({
        type: "progress",
        timestamp: t1,
        data: {
          type: "agent_progress",
          message: { type: "user", message: { role: "user", content: "subagent prompt" } },
        },
      }),
      JSON.stringify({
        type: "progress",
        timestamp: t1,
        data: {
          type: "agent_progress",
          message: {
            type: "assistant",
            requestId: "req-sub",
            message: { id: "m-sub", model: "claude-opus-5-6", usage: { input_tokens: 100, cache_read_input_tokens: 99_900 } },
          },
        },
      }),
      JSON.stringify({
        type: "assistant",
        requestId: "req-p2",
        timestamp: t2,
        message: { id: "m-p2", model: "claude-opus-5-6", usage: { input_tokens: 500, cache_read_input_tokens: 9500 } },
      }),
    ];
    await writeTranscript(progressPath, progressLines.join("\n"), nowMs);

    // 2. usage with "iterations" before "cache_read_input_tokens" must preserve cache_read_input_tokens.
    const iterPath = path.join(claudeDir, "iterations-order.jsonl");
    const iterLines = [
      JSON.stringify({ type: "user", timestamp: t2, message: { role: "user", content: "check iterations" } }),
      `{"type":"assistant","requestId":"req-it","timestamp":"${t2}","message":{"id":"m-it","model":"claude-opus-5-6","usage":{"input_tokens":100,"iterations":[{"type":"message","input_tokens":50}],"cache_read_input_tokens":99900}}}`,
    ];
    await writeTranscript(iterPath, iterLines.join("\n"), nowMs);

    const turns = await scanLocalTranscriptTurns({ homeDir: tmpHome, sinceMs: nowMs - 86400_000 });
    assert.equal(turns.length, 2);
    const parentTurn = turns.find((t) => t.callCount === 2);
    assert.ok(parentTurn, "expected exactly 1 parent turn with 2 calls (progress lines ignored)");
    assert.equal(parentTurn.entryCachedTokens, 9000);
    assert.equal(parentTurn.entryTotalTokens, 10_000);

    const iterTurn = turns.find((t) => t.callCount === 1);
    assert.ok(iterTurn, "expected iterations-order turn");
    assert.equal(iterTurn.entryCachedTokens, 99_900);
    assert.equal(iterTurn.entryTotalTokens, 100_000);
  } finally {
    clearTelemetryCaches();
    await rm(tmpHome, { recursive: true, force: true });
  }
});

test("IC-6 & IC-7: buildHostDashboard emits full 30d daily buckets and handles DST spring-forward/fall-back without dropping days", () => {
  const nowMs = Date.parse("2026-12-25T12:00:00Z");
  const twentyDaysAgo = nowMs - 20 * 24 * 60 * 60_000;
  const dash30 = buildHostDashboard({
    nowMs,
    range: "30d",
    config: baseConfig,
    ledger: { version: 1, startedAtMs: nowMs - 25 * 24 * 60 * 60_000, records: [] },
    turns: [
      {
        engine: "claude",
        atMs: twentyDaysAgo,
        entryCachedTokens: 900,
        entryTotalTokens: 1000,
        allCachedTokens: 900,
        allTotalTokens: 1000,
        callCount: 1,
      },
    ],
  });
  assert.equal(dash30.daily.length, 30);
  const dailyTurnsSum = dash30.daily.reduce((sum, d) => sum + d.turnCount, 0);
  assert.equal(dailyTurnsSum, 1);

  // Verify DST spring-forward (2026-03-08) and fall-back (2026-11-01) under TZ=America/Los_Angeles.
  const dstOut = JSON.parse(
    execFileSync(
      "bun",
      [
        "-e",
        `
        import { buildHostDashboard } from ${JSON.stringify(path.join(import.meta.dir, "dashboard.ts"))};
        const cfg = ${JSON.stringify(baseConfig)};
        const emptyLedger = { version: 1, startedAtMs: 0, records: [] };
        const springNow = Date.parse("2026-03-09T07:30:00Z"); // 2026-03-09 00:30 PDT
        const springDash = buildHostDashboard({
          nowMs: springNow,
          range: "7d",
          config: cfg,
          ledger: emptyLedger,
          turns: [{ engine: "claude", atMs: Date.parse("2026-03-08T18:00:00Z"), entryCachedTokens: 800, entryTotalTokens: 1000, allCachedTokens: 800, allTotalTokens: 1000, callCount: 1 }],
        });
        const fallNow = Date.parse("2026-11-02T07:30:00Z"); // 2026-11-01 23:30 PST
        const fallDash = buildHostDashboard({
          nowMs: fallNow,
          range: "7d",
          config: cfg,
          ledger: emptyLedger,
          turns: [],
        });
        console.log(JSON.stringify({
          springHasMar08: springDash.daily.some((d) => d.date === "2026-03-08"),
          springDailyLen: springDash.daily.length,
          springDailyTurnsSum: springDash.daily.reduce((s, d) => s + d.turnCount, 0),
          fallDailyLen: fallDash.daily.length,
        }));
      `,
      ],
      { env: { ...process.env, TZ: "America/Los_Angeles" }, encoding: "utf8" },
    ),
  );
  assert.equal(dstOut.springHasMar08, true);
  assert.equal(dstOut.springDailyLen, 7);
  assert.equal(dstOut.springDailyTurnsSum, 1);
  assert.equal(dstOut.fallDailyLen, 7);
});
