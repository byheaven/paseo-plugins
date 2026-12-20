import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DispatchLedger, isNewerDispatchRecord } from "./dispatch-ledger";

test("DispatchLedger fails closed on corrupt JSON instead of resetting to empty", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ask-inbox-ledger-corrupt-"));
  const paseoHome = join(dir, "paseo-home");
  const ledgerPath = join(paseoHome, "plugin-data", "paseo-ask-inbox", "overview-dispatches.json");
  try {
    await mkdir(join(paseoHome, "plugin-data", "paseo-ask-inbox"), { recursive: true });
    await writeFile(ledgerPath, '{"version": 1, "records": [{"dispatchId": "d-1"', "utf8");

    const ledger = new DispatchLedger({ paseoHome });
    await assert.rejects(ledger.list(), /损坏|corrupt|无法读取/i);
    await assert.rejects(
      ledger.beginDispatch({
        kind: "item",
        itemKey: "md:alpha:i-1",
        projectKey: "alpha",
        revision: "rev-1",
        intendedTarget: "AlphaBot",
      }),
      /损坏|corrupt|无法读取/i,
    );
    // Corrupt file on disk must remain untouched (not clobbered!)
    const raw = await readFile(ledgerPath, "utf8");
    assert.equal(raw, '{"version": 1, "records": [{"dispatchId": "d-1"');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("DispatchLedger pruning keeps active entries, never poisons cache on write failure, and compares strictly by generation", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ask-inbox-ledger-invariants-"));
  const paseoHome = join(dir, "paseo-home");
  try {
    const ledger = new DispatchLedger({ paseoHome });

    // 1. Active record survives >500 terminal records
    const active = await ledger.beginDispatch({
      kind: "item",
      itemKey: "md:alpha:active-1",
      projectKey: "alpha",
      revision: "r0",
      intendedTarget: "AlphaBot",
    });
    assert.equal(active.ok, true);
    if (!active.ok) return;
    await ledger.updateDispatch(active.record.dispatchId, { state: "queued-to-bot" });

    // Seed 505 terminal records directly on disk and force fresh ledger instance
    const ledgerPath = join(paseoHome, "plugin-data", "paseo-ask-inbox", "overview-dispatches.json");
    const seeded = JSON.parse(await readFile(ledgerPath, "utf8")) as {
      version: 1;
      records: Array<Record<string, unknown>>;
    };
    for (let i = 0; i < 505; i += 1) {
      seeded.records.push({
        dispatchId: `term-${i}`,
        generation: 1,
        kind: "item",
        itemKey: `md:alpha:term-${i}`,
        projectKey: "alpha",
        revision: "r",
        intendedTarget: "AlphaBot",
        state: "done",
        createdAt: "2026-12-20T00:00:00Z",
        updatedAt: "2026-12-20T00:00:00Z",
      });
    }
    await writeFile(ledgerPath, JSON.stringify(seeded, null, 2), "utf8");

    const fresh = new DispatchLedger({ paseoHome });
    const triggerTrim = await fresh.beginDispatch({
      kind: "item",
      itemKey: "md:alpha:new-1",
      projectKey: "alpha",
      revision: "r1",
      intendedTarget: "AlphaBot",
    });
    assert.equal(triggerTrim.ok, true);

    // Active entry must STILL block duplicate dispatch after trim
    const dupActive = await fresh.beginDispatch({
      kind: "item",
      itemKey: "md:alpha:active-1",
      projectKey: "alpha",
      revision: "r0",
      intendedTarget: "AlphaBot",
    });
    assert.equal(dupActive.ok, false);

    // 2. Generation takes strict precedence over updatedAt
    const gen1 = await fresh.beginDispatch({
      kind: "capture",
      itemKey: "capture:cap-gen",
      projectKey: "_capture",
      revision: "cap-gen",
      intendedTarget: "Assistant",
      messageId: "cap-dispatch:cap-gen",
      nowIso: "2026-12-20T10:00:00Z",
    });
    assert.equal(gen1.ok, true);
    if (!gen1.ok) return;
    await fresh.updateDispatch(gen1.record.dispatchId, { state: "failed" }, "2026-12-20T10:05:00Z");

    const gen2 = await fresh.beginDispatch({
      kind: "capture",
      itemKey: "capture:cap-gen",
      projectKey: "_capture",
      revision: "cap-gen",
      intendedTarget: "Assistant",
      messageId: "cap-dispatch:cap-gen",
      nowIso: "2026-12-20T10:01:00Z", // earlier clock timestamp than gen1's updatedAt!
    });
    assert.equal(gen2.ok, true);
    if (!gen2.ok) return;
    assert.notEqual(gen2.record.dispatchId, gen1.record.dispatchId);
    assert.equal(gen2.record.messageId, "cap-dispatch:cap-gen");
    assert.equal(gen2.record.generation, 2);

    const latest = await fresh.latestForItem("capture:cap-gen");
    assert.equal(latest?.generation, 2);
    assert.equal(latest?.dispatchId, gen2.record.dispatchId);
    assert.equal(isNewerDispatchRecord(gen2.record, { ...gen1.record, updatedAt: "2026-12-20T10:05:00Z" }), true);

    // 3. Disk write failure must NOT poison in-memory cache
    const failHome = join(dir, "fail-home");
    await mkdir(failHome, { recursive: true });
    const brokenLedger = new DispatchLedger({ paseoHome: failHome });
    // First load succeeds on ENOENT (empty cache)
    assert.equal((await brokenLedger.list()).length, 0);
    // Now block plugin-data directory creation with a regular file so saveUnlocked fails on write
    await writeFile(join(failHome, "plugin-data"), "file-blocking-mkdir", "utf8");
    await assert.rejects(
      brokenLedger.beginDispatch({
        kind: "item",
        itemKey: "md:alpha:x",
        projectKey: "alpha",
        revision: "rx",
        intendedTarget: "AlphaBot",
      }),
    );
    const listAfterFail = await brokenLedger.list();
    assert.equal(listAfterFail.length, 0);

    // 4. Corrupt enum state (valid JSON, typo state "delivery-unknow") must fail closed
    const badStateHome = join(dir, "bad-state-home");
    const badStateDir = join(badStateHome, "plugin-data", "paseo-ask-inbox");
    await mkdir(badStateDir, { recursive: true });
    await writeFile(
      join(badStateDir, "overview-dispatches.json"),
      JSON.stringify({
        version: 1,
        records: [
          {
            dispatchId: "d-typo",
            generation: 1,
            kind: "capture",
            itemKey: "capture:cap-1",
            projectKey: "_capture",
            revision: "cap-1",
            intendedTarget: "primary-bot",
            state: "delivery-unknow",
            createdAt: "2026-12-20T00:00:00Z",
            updatedAt: "2026-12-20T00:00:00Z",
          },
        ],
      }),
      "utf8",
    );
    const badStateLedger = new DispatchLedger({ paseoHome: badStateHome });
    await assert.rejects(badStateLedger.list(), /损坏|无法读取/i);

    // 4b. Invalid optional fields (botServerId number, prNumber string, unknown outcome) must fail closed
    for (const [label, patch] of [
      ["bad-botServerId", { botServerId: 12 }],
      ["bad-prNumber", { prNumber: "no" }],
      ["bad-outcome", { outcome: "no" }],
    ] as const) {
      const optHome = join(dir, label);
      const optDir = join(optHome, "plugin-data", "paseo-ask-inbox");
      await mkdir(optDir, { recursive: true });
      await writeFile(
        join(optDir, "overview-dispatches.json"),
        JSON.stringify({
          version: 1,
          records: [
            {
              dispatchId: `d-${label}`,
              generation: 1,
              kind: "item",
              itemKey: "md:alpha:i1",
              projectKey: "alpha",
              revision: "r1",
              intendedTarget: "AlphaBot",
              state: "done",
              createdAt: "2026-12-20T00:00:00Z",
              updatedAt: "2026-12-20T00:00:00Z",
              ...patch,
            },
          ],
        }),
        "utf8",
      );
      const optLedger = new DispatchLedger({ paseoHome: optHome });
      await assert.rejects(optLedger.list(), /损坏|无法读取/i);
    }

    // 5. Capacity pruning drops superseded older generations FIRST and never re-exposes gen 1 delivery-unknown after gen 2 done
    const pruneHome = join(dir, "prune-gen-home");
    const pruneDir = join(pruneHome, "plugin-data", "paseo-ask-inbox");
    await mkdir(pruneDir, { recursive: true });
    const pruneRecords: Array<Record<string, unknown>> = [
      {
        dispatchId: "d-x-1",
        generation: 1,
        kind: "item",
        itemKey: "md:alpha:x-target",
        projectKey: "alpha",
        revision: "r1",
        intendedTarget: "AlphaBot",
        state: "delivery-unknown",
        createdAt: "2026-12-20T00:00:00Z",
        updatedAt: "2026-12-20T00:00:00Z",
      },
      {
        dispatchId: "d-x-2",
        generation: 2,
        kind: "item",
        itemKey: "md:alpha:x-target",
        projectKey: "alpha",
        revision: "r1",
        intendedTarget: "AlphaBot",
        state: "done",
        createdAt: "2026-12-20T00:01:00Z",
        updatedAt: "2026-12-20T00:01:00Z",
      },
    ];
    for (let i = 0; i < 498; i += 1) {
      pruneRecords.push({
        dispatchId: `pad-${i}`,
        generation: 1,
        kind: "item",
        itemKey: `md:alpha:pad-${i}`,
        projectKey: "alpha",
        revision: "r",
        intendedTarget: "AlphaBot",
        state: "done",
        createdAt: "2026-12-20T00:02:00Z",
        updatedAt: "2026-12-20T00:02:00Z",
      });
    }
    await writeFile(
      join(pruneDir, "overview-dispatches.json"),
      JSON.stringify({ version: 1, records: pruneRecords }),
      "utf8",
    );
    const pruneLedger = new DispatchLedger({ paseoHome: pruneHome });
    await pruneLedger.beginDispatch({
      kind: "item",
      itemKey: "md:alpha:trigger-trim",
      projectKey: "alpha",
      revision: "r",
      intendedTarget: "AlphaBot",
    });
    const latestX = await pruneLedger.latestForItem("md:alpha:x-target");
    assert.equal(latestX?.generation, 2);
    assert.equal(latestX?.state, "done");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
