import assert from "node:assert/strict";
import { access, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BUCKET_STRIDE, MAX_SUMMARY_CACHE_BYTES, SummaryIndex, summaryKey, type TranscriptFile } from "./summary-index";

test("a full five-engine window survives byte pressure, inactive entries age out and one huge log cannot evict hits", () => {
  const now = Date.now();
  const index = new SummaryIndex("unused");
  const files: TranscriptFile[] = Array.from({ length: 1250 }, (_, i) => ({
    filePath: String(i), engine: "pi", size: 100_000, mtimeMs: now,
  }));
  const active = new Set(files.map(summaryKey));
  for (const file of files) index.put(summaryKey(file), file, new Float64Array(64 * BUCKET_STRIDE), active);
  assert.equal(index.stats().fileCount, files.length);
  for (let i = 0; i < 10; i++) {
    const extra = { ...files[0]!, filePath: "extra-" + i };
    const key = summaryKey(extra);
    active.add(key);
    index.put(key, extra, new Float64Array(16_000 * BUCKET_STRIDE), active);
  }
  assert.ok(index.stats().totalBytes <= MAX_SUMMARY_CACHE_BYTES);
  for (const file of files) assert.equal(index.get(summaryKey(file), file, now)?.length, 64 * BUCKET_STRIDE);
  const day = 86_400_000;
  const retained = files[0]!;
  index.get(summaryKey(retained), retained, now + 30 * day);
  index.prune(now + 46 * day);
  assert.equal(index.stats().fileCount, 1);
  assert.ok(index.get(summaryKey(retained), retained, now + 46 * day));
  index.dispose();
});

test("overlapping scans coalesce writes and a replaced tracker cannot overwrite the next index", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "idle-writes-"));
  const file = path.join(home, "index.json");
  const source: TranscriptFile = { filePath: "session", engine: "pi", size: 43, mtimeMs: 7 };
  const key = summaryKey(source);
  function save(index: SummaryIndex, n: number) {
    index.put(key, source, new Float64Array([1, n, 10, n, 10, 1, 1, 0, 0, 0, n, 10, 1]), new Set([key]));
    index.scheduleWrite();
  }
  try {
    const old = new SummaryIndex(file);
    const current = new SummaryIndex(file);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    save(old, 1);
    save(current, 2);
    save(current, 3);
    old.dispose();
    save(old, 4);
    // Even if the new writer wins the rename race, the retired tracker must reject late data.
    assert.notEqual(old.get(key, source, Date.now())?.[1], 4);
    t.mock.timers.runAll();
    await t.waitFor(() => access(file));
    const restored = new SummaryIndex(file);
    await restored.load();
    assert.equal(restored.get(key, source, Date.now())?.[1], 3);
    current.dispose();
    restored.dispose();
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
