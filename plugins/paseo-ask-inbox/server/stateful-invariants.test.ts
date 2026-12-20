import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import * as fc from "fast-check";
import { parseOverviewMarkdown } from "../shared/project-overview";
import { DEFAULT_ASK_INBOX_CONFIG, type AskInboxConfig } from "../shared/settings";
import {
  addQuickCapture,
  parseDailyJournalCaptures,
  undoQuickCapture,
} from "./capture-store";
import { DispatchLedger } from "./dispatch-ledger";
import { SerializedMarkdownWriter, sha256Text } from "./markdown-writer";
import { ProjectOverviewService } from "./project-overview-service";

const DAILY_HEADING = "## Quick Capture";
const RESERVED_TOKEN = "dispatch-marker:";
const SEED_NOTE = [
  "---",
  "title: Daily Note",
  "notes: |",
  "  ---",
  "---",
  "",
  "## Quick Capture",
  "- Manual bullet kept intact",
  "",
  "### Notes",
  "- Subsection bullet kept intact",
  "",
].join("\n");

interface CaptureModelEntry {
  readonly id: string;
  readonly reqId: string;
  readonly text: string;
  readonly dayKey: string;
  status: "pending" | "queued" | "triaged" | "tampered" | "undone";
}

interface CaptureModel {
  nowMs: number;
  dispatchMode: "scheduled" | "immediate";
  writeMode: "primary" | "replica";
  nextReqSeq: number;
  seededDays: Set<string>;
  entries: Map<string, CaptureModelEntry>;
  byReqId: Map<string, { readonly id: string; readonly text: string }>;
  botDeliveries: number;
}

interface CaptureReal {
  readonly dir: string;
  readonly template: string;
  readonly writer: SerializedMarkdownWriter;
  readonly ledger: DispatchLedger;
  config: AskInboxConfig;
  botDeliveries: number;
  dayPath(dayKey: string): string;
}

interface DailyCoverageCounters {
  sameDayDupHits: number;
  crossMidnightDupHits: number;
  conflictRejectHits: number;
  widenMidWriteHits: number;
  refusedTamperUndoHits: number;
  refusedQueuedOrTriagedUndoHits: number;
  succeededPendingUndoHits: number;
}

function formatUtcDay(nowMs: number): string {
  const d = new Date(nowMs);
  const y = String(d.getUTCFullYear()).padStart(4, "0");
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function makeDailyConfig(
  template: string,
  dispatchMode: "scheduled" | "immediate",
  writeMode: "primary" | "replica",
): AskInboxConfig {
  return {
    ...DEFAULT_ASK_INBOX_CONFIG,
    projectOverview: {
      ...DEFAULT_ASK_INBOX_CONFIG.projectOverview,
      enabled: true,
      writeMode,
      capturePath: "",
      captureDailyTemplate: template,
      captureTimeZone: "UTC",
      captureSectionHeading: DAILY_HEADING,
      captureDispatchMode: dispatchMode,
      captureReservedTokens: [RESERVED_TOKEN],
      projects: [],
    },
  };
}

function isInRecentWindow(dayKey: string, nowMs: number): boolean {
  return dayKey === formatUtcDay(nowMs) || dayKey === formatUtcDay(nowMs - 86_400_000);
}

/**
 * Bind initial dispatch mode as `scheduled` on entry reads (initialDispatchMode + guard + target),
 * then switch to `immediate` before guardBeforeCommit / isDispatchSuppressed after async disk I/O.
 */
function makeMidFlightWidenConfigGetter(
  r: CaptureReal,
  m: Readonly<CaptureModel>,
  shouldWiden: boolean,
): { getLatestConfig: () => AskInboxConfig; didFlip: () => boolean } {
  let reads = 0;
  let flipped = false;
  return {
    getLatestConfig: () => {
      reads += 1;
      if (shouldWiden && m.dispatchMode === "scheduled" && reads >= 4) {
        flipped = true;
        return makeDailyConfig(r.template, "immediate", m.writeMode);
      }
      return r.config;
    },
    didFlip: () => flipped,
  };
}

async function assertDailyNoteInvariants(m: CaptureModel, r: CaptureReal): Promise<void> {
  const days = new Set<string>([formatUtcDay(m.nowMs), ...m.seededDays]);
  for (const e of m.entries.values()) days.add(e.dayKey);

  assert.equal(
    r.botDeliveries,
    m.botDeliveries,
    "scheduled captures or rejected writes must never invoke bot dispatch",
  );

  for (const dayKey of days) {
    const filePath = r.dayPath(dayKey);
    const hasLiveEntries = Array.from(m.entries.values()).some(
      (entry) => entry.dayKey === dayKey && entry.status !== "undone",
    );
    const mustExist = m.seededDays.has(dayKey) || hasLiveEntries;
    let raw: string | null = null;
    if (mustExist) {
      raw = await readFile(filePath, "utf8");
    } else {
      try {
        raw = await readFile(filePath, "utf8");
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
          raw = null;
        } else {
          throw err;
        }
      }
    }
    if (raw === null) continue;

    assert.ok(
      !raw.includes(RESERVED_TOKEN),
      `raw reserved token "${RESERVED_TOKEN}" leaked unencoded to disk`,
    );
    const liveEntries = parseDailyJournalCaptures(raw, DAILY_HEADING);
    const seenIds = new Set<string>();
    for (const item of liveEntries) {
      assert.ok(!seenIds.has(item.id), `duplicate capture ID on disk: ${item.id}`);
      seenIds.add(item.id);
    }

    if (raw.includes("title: Daily Note")) {
      assert.ok(raw.includes("- Manual bullet kept intact"), "manual bullet must never be clobbered");
      assert.ok(raw.includes("### Notes\n- Subsection bullet kept intact"), "subsection must stay intact");
    }

    for (const entry of m.entries.values()) {
      if (entry.dayKey !== dayKey) continue;
      const found = liveEntries.find((item) => item.id === entry.id);
      if (entry.status === "undone") {
        assert.equal(found, undefined, `undone capture ${entry.id} must not remain on disk`);
      } else {
        assert.ok(found, `live capture ${entry.id} (${entry.status}) disappeared from disk`);
        if (entry.status !== "tampered") {
          assert.equal(found.text, entry.text, `capture ${entry.id} text drifted on round-trip`);
        }
      }
    }
  }
}

class SubmitNewCaptureCmd implements fc.AsyncCommand<CaptureModel, CaptureReal> {
  constructor(
    readonly text: string,
    readonly widenDuringAsyncWrite: boolean,
    readonly coverage: DailyCoverageCounters,
  ) {}

  check(_m: Readonly<CaptureModel>): boolean {
    return true;
  }

  async run(m: CaptureModel, r: CaptureReal): Promise<void> {
    const reqId = `req-${++m.nextReqSeq}`;
    const dayKey = formatUtcDay(m.nowMs);
    const startedScheduled = m.dispatchMode === "scheduled";
    const beforePath = r.dayPath(dayKey);
    const beforeBytes = m.seededDays.has(dayKey)
      ? await readFile(beforePath, "utf8")
      : await readFile(beforePath, "utf8").catch(() => null);
    const widen = makeMidFlightWidenConfigGetter(r, m, this.widenDuringAsyncWrite);

    const res = await addQuickCapture({
      config: r.config,
      getLatestConfig: widen.getLatestConfig,
      text: this.text,
      clientRequestId: reqId,
      nowMs: m.nowMs,
      paseo: {} as never,
      ledger: r.ledger,
      writer: r.writer,
      deliverToBot: async () => {
        r.botDeliveries += 1;
        return { botServerId: "srv-a", botAgentId: "bot-a", botName: "BotA" };
      },
    });

    if (m.writeMode !== "primary") {
      assert.equal(res.ok, false, "replica host must reject capture writes");
      const afterBytes = m.seededDays.has(dayKey)
        ? await readFile(beforePath, "utf8")
        : await readFile(beforePath, "utf8").catch(() => null);
      assert.equal(afterBytes, beforeBytes, "rejected replica write must leave disk byte-identical");
      await assertDailyNoteInvariants(m, r);
      return;
    }

    assert.equal(res.ok, true, `expected new capture submit to succeed, got: ${res.ok ? "" : res.error}`);
    if (!res.ok) return;
    assert.equal(res.deduplicated, false);
    m.seededDays.add(dayKey);

    if (startedScheduled) {
      if (this.widenDuringAsyncWrite) {
        assert.equal(
          widen.didFlip(),
          true,
          "mid-flight config hot-reload hook must actually trigger after initial dispatch mode binding",
        );
        this.coverage.widenMidWriteHits += 1;
      }
      assert.equal(
        r.botDeliveries,
        m.botDeliveries,
        "mid-flight hot-reload to immediate must never dispatch a capture started under scheduled",
      );
      const ledgerRecord = await r.ledger.latestForItem(`capture:${res.item.id}`);
      assert.equal(ledgerRecord, null, "scheduled capture must never record a bot dispatch in ledger");
    } else {
      m.botDeliveries += 1;
    }

    m.entries.set(res.item.id, {
      id: res.item.id,
      reqId,
      text: this.text,
      dayKey,
      status: startedScheduled ? "pending" : "queued",
    });
    m.byReqId.set(reqId, { id: res.item.id, text: this.text });
    await assertDailyNoteInvariants(m, r);
  }

  toString(): string {
    return `SubmitNew(widen=${this.widenDuringAsyncWrite}, text=${JSON.stringify(this.text.slice(0, 24))})`;
  }
}

class ReplayExistingCaptureCmd implements fc.AsyncCommand<CaptureModel, CaptureReal> {
  constructor(
    readonly targetIdx: number,
    readonly conflictText: boolean,
    readonly widenDuringAsyncWrite: boolean,
    readonly coverage: DailyCoverageCounters,
  ) {}

  check(m: Readonly<CaptureModel>): boolean {
    return Array.from(m.entries.values()).some(
      (entry) => entry.status !== "undone" && isInRecentWindow(entry.dayKey, m.nowMs),
    );
  }

  async run(m: CaptureModel, r: CaptureReal): Promise<void> {
    const candidates = Array.from(m.entries.values()).filter(
      (entry) => entry.status !== "undone" && isInRecentWindow(entry.dayKey, m.nowMs),
    );
    if (candidates.length === 0) return;

    const todayKey = formatUtcDay(m.nowMs);
    const yesterdayCandidates = candidates.filter((entry) => entry.dayKey !== todayKey);
    const pool = yesterdayCandidates.length > 0 ? yesterdayCandidates : candidates;
    const target = pool[this.targetIdx % pool.length]!;
    const replayText = this.conflictText ? `${target.text} [conflicting]` : target.text;
    const startedScheduled = m.dispatchMode === "scheduled";
    const beforeTodayPath = r.dayPath(todayKey);
    const beforeTargetPath = r.dayPath(target.dayKey);
    const beforeTodayBytes = await readFile(beforeTodayPath, "utf8").catch(() => null);
    const beforeTargetBytes = await readFile(beforeTargetPath, "utf8");
    const widen = makeMidFlightWidenConfigGetter(r, m, this.widenDuringAsyncWrite);

    const res = await addQuickCapture({
      config: r.config,
      getLatestConfig: widen.getLatestConfig,
      text: replayText,
      clientRequestId: target.reqId,
      nowMs: m.nowMs,
      paseo: {} as never,
      ledger: r.ledger,
      writer: r.writer,
      deliverToBot: async () => {
        r.botDeliveries += 1;
        return { botServerId: "srv-a", botAgentId: "bot-a", botName: "BotA" };
      },
    });

    if (m.writeMode !== "primary") {
      assert.equal(res.ok, false, "replica host must reject replay writes");
      assert.equal(await readFile(beforeTargetPath, "utf8"), beforeTargetBytes);
      await assertDailyNoteInvariants(m, r);
      return;
    }

    if (this.conflictText) {
      assert.equal(res.ok, false, "reusing clientRequestId with different text must fail closed");
      assert.equal(await readFile(beforeTodayPath, "utf8").catch(() => null), beforeTodayBytes);
      assert.equal(await readFile(beforeTargetPath, "utf8"), beforeTargetBytes);
      this.coverage.conflictRejectHits += 1;
      await assertDailyNoteInvariants(m, r);
      return;
    }

    assert.equal(res.ok, true, `same-text idempotent replay failed: ${res.ok ? "" : res.error}`);
    if (!res.ok) return;
    assert.equal(res.deduplicated, true, "replaying existing reqId with identical text must deduplicate");
    assert.equal(res.item.id, target.id, "deduplicated replay must return original capture ID");
    assert.equal(await readFile(beforeTodayPath, "utf8").catch(() => null), beforeTodayBytes);

    if (target.dayKey === todayKey) {
      this.coverage.sameDayDupHits += 1;
    } else {
      this.coverage.crossMidnightDupHits += 1;
    }

    if (!startedScheduled && target.status === "pending") {
      // Immediate replay of a still-pending entry dispatches once and transitions to queued.
      m.botDeliveries += 1;
      target.status = "queued";
    }
    await assertDailyNoteInvariants(m, r);
  }

  toString(): string {
    return `ReplayExisting(idx=${this.targetIdx}, conflict=${this.conflictText}, widen=${this.widenDuringAsyncWrite})`;
  }
}

class AdvanceClockCmd implements fc.AsyncCommand<CaptureModel, CaptureReal> {
  constructor(readonly deltaHours: number) {}
  check(_m: Readonly<CaptureModel>): boolean {
    return true;
  }
  async run(m: CaptureModel, r: CaptureReal): Promise<void> {
    m.nowMs += this.deltaHours * 3_600_000;
    const dayKey = formatUtcDay(m.nowMs);
    const p = r.dayPath(dayKey);
    if (!m.seededDays.has(dayKey)) {
      await writeFile(p, SEED_NOTE, "utf8");
      m.seededDays.add(dayKey);
    }
    await assertDailyNoteInvariants(m, r);
  }
  toString(): string {
    return `AdvanceClock(+${this.deltaHours}h)`;
  }
}

class ToggleConfigCmd implements fc.AsyncCommand<CaptureModel, CaptureReal> {
  constructor(
    readonly dispatchMode: "scheduled" | "immediate",
    readonly writeMode: "primary" | "replica",
  ) {}
  check(_m: Readonly<CaptureModel>): boolean {
    return true;
  }
  async run(m: CaptureModel, r: CaptureReal): Promise<void> {
    m.dispatchMode = this.dispatchMode;
    m.writeMode = this.writeMode;
    r.config = makeDailyConfig(r.template, m.dispatchMode, m.writeMode);
    await assertDailyNoteInvariants(m, r);
  }
  toString(): string {
    return `Config(dispatch=${this.dispatchMode}, write=${this.writeMode})`;
  }
}

class MutateExternalReceiptCmd implements fc.AsyncCommand<CaptureModel, CaptureReal> {
  constructor(
    readonly targetIdx: number,
    readonly transition: "claim-queued" | "close-triaged" | "human-tamper",
  ) {}
  check(m: Readonly<CaptureModel>): boolean {
    return Array.from(m.entries.values()).some(
      (e) => e.status === "pending" && isInRecentWindow(e.dayKey, m.nowMs),
    );
  }
  async run(m: CaptureModel, r: CaptureReal): Promise<void> {
    const candidates = Array.from(m.entries.values()).filter(
      (e) => e.status === "pending" && isInRecentWindow(e.dayKey, m.nowMs),
    );
    if (candidates.length === 0) return;
    const target = candidates[this.targetIdx % candidates.length]!;
    const filePath = r.dayPath(target.dayKey);
    const raw = await readFile(filePath, "utf8");
    const parsed = parseDailyJournalCaptures(raw, DAILY_HEADING).find((e) => e.id === target.id);
    assert.ok(parsed, `expected pending capture ${target.id} on disk before external mutation`);

    if (this.transition === "human-tamper") {
      // Edit capture text without updating bh hash -> undo MUST fail closed to protect manual edits.
      const block = raw.slice(parsed.startOffset, parsed.endOffset);
      const mutated = block.replace(/^- /, "- [edited] ");
      await writeFile(
        filePath,
        `${raw.slice(0, parsed.startOffset)}${mutated}${raw.slice(parsed.endOffset)}`,
        "utf8",
      );
      target.status = "tampered";
    } else {
      const receiptLine =
        this.transition === "claim-queued"
          ? `  - → Claimed <!-- intake:queued:run-1 -->\n`
          : `  - → Filed <!-- intake:closed:run-1 -->\n`;
      const block = raw.slice(parsed.startOffset, parsed.endOffset);
      const sep = block.endsWith("\n") ? "" : "\n";
      await writeFile(
        filePath,
        `${raw.slice(0, parsed.startOffset)}${block}${sep}${receiptLine}${raw.slice(parsed.endOffset)}`,
        "utf8",
      );
      target.status = this.transition === "claim-queued" ? "queued" : "triaged";
    }
    await assertDailyNoteInvariants(m, r);
  }
  toString(): string {
    return `External(${this.transition}, idx=${this.targetIdx})`;
  }
}

class UndoCaptureCmd implements fc.AsyncCommand<CaptureModel, CaptureReal> {
  constructor(
    readonly targetIdx: number,
    readonly preferProtected: boolean,
    readonly coverage: DailyCoverageCounters,
  ) {}
  check(m: Readonly<CaptureModel>): boolean {
    return m.entries.size > 0;
  }
  async run(m: CaptureModel, r: CaptureReal): Promise<void> {
    const all = Array.from(m.entries.values());
    const protectedRecent = all.filter(
      (e) =>
        (e.status === "queued" || e.status === "triaged" || e.status === "tampered") &&
        isInRecentWindow(e.dayKey, m.nowMs),
    );
    const pool = this.preferProtected && protectedRecent.length > 0 ? protectedRecent : all;
    const target = pool[this.targetIdx % pool.length]!;
    const filePath = r.dayPath(target.dayKey);
    const beforeBytes = await readFile(filePath, "utf8");
    const inRecentWindow = isInRecentWindow(target.dayKey, m.nowMs);

    const res = await undoQuickCapture({
      config: r.config,
      getLatestConfig: () => r.config,
      captureId: target.id,
      ledger: r.ledger,
      writer: r.writer,
      nowMs: m.nowMs,
    });

    if (m.writeMode !== "primary") {
      assert.equal(res.ok, false, "replica host must reject undo");
      assert.equal(await readFile(filePath, "utf8"), beforeBytes);
    } else if (target.status === "queued" || target.status === "triaged" || target.status === "tampered") {
      if (inRecentWindow) {
        assert.equal(
          res.ok,
          false,
          `undo must refuse ${target.status} capture ${target.id} to prevent data loss`,
        );
        if (target.status === "tampered") this.coverage.refusedTamperUndoHits += 1;
        else this.coverage.refusedQueuedOrTriagedUndoHits += 1;
      }
      assert.equal(
        await readFile(filePath, "utf8"),
        beforeBytes,
        `refused undo on ${target.status} capture must leave disk byte-identical`,
      );
    } else if (target.status === "pending" && inRecentWindow) {
      assert.equal(res.ok, true, `undo on untouched pending capture failed: ${res.ok ? "" : res.error}`);
      if (res.ok) assert.equal(res.removed, true);
      target.status = "undone";
      this.coverage.succeededPendingUndoHits += 1;
    } else if (target.status === "undone" || !inRecentWindow) {
      assert.equal(res.ok, true);
      if (res.ok) assert.equal(res.removed, false);
    }
    await assertDailyNoteInvariants(m, r);
  }
  toString(): string {
    return `Undo(idx=${this.targetIdx}, preferProtected=${this.preferProtected})`;
  }
}

class CorruptAndRecoverCmd implements fc.AsyncCommand<CaptureModel, CaptureReal> {
  check(m: Readonly<CaptureModel>): boolean {
    return m.writeMode === "primary";
  }
  async run(m: CaptureModel, r: CaptureReal): Promise<void> {
    const filePath = r.dayPath(formatUtcDay(m.nowMs));
    const clean = await readFile(filePath, "utf8");
    const corrupted = `${clean}\n\`\`\`ts\nunclosed code block\n`;
    await writeFile(filePath, corrupted, "utf8");
    try {
      const res = await addQuickCapture({
        config: r.config,
        text: "Should fail closed on unclosed fence",
        clientRequestId: `corrupt-${m.nowMs}`,
        nowMs: m.nowMs,
        paseo: {} as never,
        ledger: r.ledger,
        writer: r.writer,
      });
      assert.equal(res.ok, false, "unclosed fence must fail closed");
      assert.equal(await readFile(filePath, "utf8"), corrupted, "failed write must not modify corrupted note");
    } finally {
      await writeFile(filePath, clean, "utf8");
    }
    await assertDailyNoteInvariants(m, r);
  }
  toString(): string {
    return "CorruptUnclosedFenceFailClosed()";
  }
}

test("MBT (fast-check): daily-note capture state machine preserves zero-wakeup, undo integrity, cross-midnight idempotency, and reserved-token round-trip", async () => {
  const coverage: DailyCoverageCounters = {
    sameDayDupHits: 0,
    crossMidnightDupHits: 0,
    conflictRejectHits: 0,
    widenMidWriteHits: 0,
    refusedTamperUndoHits: 0,
    refusedQueuedOrTriagedUndoHits: 0,
    succeededPendingUndoHits: 0,
  };

  const safeTextArb = fc
    .tuple(
      fc.constantFrom(
        "Fix async race",
        `Review ${RESERVED_TOKEN}note-1`,
        "Line one\n## Fake Heading\n- bullet",
        "Handle YAML --- inside text",
      ),
      fc.integer({ min: 1, max: 99 }),
    )
    .map(([base, n]) => `${base} #${n}`);

  const cmdArb = fc.commands(
    [
      fc.tuple(safeTextArb, fc.boolean()).map(
        ([text, widen]) => new SubmitNewCaptureCmd(text, widen, coverage),
      ),
      fc.tuple(safeTextArb, fc.boolean()).map(
        ([text, widen]) => new SubmitNewCaptureCmd(text, widen, coverage),
      ),
      fc.tuple(fc.integer({ min: 0, max: 5 }), fc.boolean(), fc.boolean()).map(
        ([idx, conflict, widen]) => new ReplayExistingCaptureCmd(idx, conflict, widen, coverage),
      ),
      fc.integer({ min: 10, max: 22 }).map((h) => new AdvanceClockCmd(h)),
      fc
        .tuple(
          fc.constantFrom<"scheduled" | "immediate">("scheduled", "scheduled", "immediate"),
          fc.constantFrom<"primary" | "replica">("primary", "primary", "primary", "replica"),
        )
        .map(([d, w]) => new ToggleConfigCmd(d, w)),
      fc
        .tuple(
          fc.integer({ min: 0, max: 5 }),
          fc.constantFrom<"claim-queued" | "close-triaged">("claim-queued", "close-triaged"),
        )
        .map(([idx, tr]) => new MutateExternalReceiptCmd(idx, tr)),
      fc.integer({ min: 0, max: 5 }).map((idx) => new MutateExternalReceiptCmd(idx, "human-tamper")),
      fc.integer({ min: 0, max: 5 }).map((idx) => new UndoCaptureCmd(idx, true, coverage)),
      fc.integer({ min: 0, max: 5 }).map((idx) => new UndoCaptureCmd(idx, false, coverage)),
      fc.constant(new CorruptAndRecoverCmd()),
    ],
    { maxCommands: 18 },
  );

  await fc.assert(
    fc.asyncProperty(cmdArb, async (cmds) => {
      const dir = await mkdtemp(join(tmpdir(), "ask-inbox-mbt-"));
      const paseoHome = join(dir, "paseo-home");
      const template = join(dir, "daily-{YYYY-MM-DD}.md");
      const startMs = Date.UTC(2026, 11, 20, 22, 0, 0);
      const startDay = formatUtcDay(startMs);
      const dayPath = (k: string) => join(dir, `daily-${k}.md`);
      await writeFile(dayPath(startDay), SEED_NOTE, "utf8");
      try {
        const model: CaptureModel = {
          nowMs: startMs,
          dispatchMode: "scheduled",
          writeMode: "primary",
          nextReqSeq: 0,
          seededDays: new Set([startDay]),
          entries: new Map(),
          byReqId: new Map(),
          botDeliveries: 0,
        };
        const real: CaptureReal = {
          dir,
          template,
          writer: new SerializedMarkdownWriter({ paseoHome }),
          ledger: new DispatchLedger({ paseoHome }),
          config: makeDailyConfig(template, "scheduled", "primary"),
          botDeliveries: 0,
          dayPath,
        };
        await fc.asyncModelRun(() => ({ model, real }), cmds);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }),
    { numRuns: 70, seed: 20261220 },
  );

  assert.ok(coverage.sameDayDupHits >= 1, `expected >=1 same-day idempotent replay, got ${coverage.sameDayDupHits}`);
  assert.ok(
    coverage.crossMidnightDupHits >= 1,
    `expected >=1 cross-midnight idempotent replay, got ${coverage.crossMidnightDupHits}`,
  );
  assert.ok(coverage.conflictRejectHits >= 1, `expected >=1 conflicting reqId reject, got ${coverage.conflictRejectHits}`);
  assert.ok(coverage.widenMidWriteHits >= 1, `expected >=1 mid-flight widen probe, got ${coverage.widenMidWriteHits}`);
  assert.ok(
    coverage.refusedTamperUndoHits >= 1,
    `expected >=1 refused tampered-entry undo, got ${coverage.refusedTamperUndoHits}`,
  );
  assert.ok(
    coverage.refusedQueuedOrTriagedUndoHits >= 1,
    `expected >=1 refused queued/triaged undo, got ${coverage.refusedQueuedOrTriagedUndoHits}`,
  );
  assert.ok(
    coverage.succeededPendingUndoHits >= 1,
    `expected >=1 succeeded pending undo, got ${coverage.succeededPendingUndoHits}`,
  );
});

test("scheduler (fast-check): concurrent daily captures and mid-flight hot-reload succeed for every valid request without clobber, lost writes, or widened dispatch", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.scheduler(),
      fc.array(
        fc.record({
          text: fc.constantFrom("Alpha item", `Has ${RESERVED_TOKEN}tag`, "Gamma item", "Delta item"),
          initialMode: fc.constantFrom<"scheduled" | "immediate">("scheduled", "immediate"),
          flipMidFlight: fc.boolean(),
        }),
        { minLength: 2, maxLength: 4 },
      ),
      fc.constantFrom<"none" | "same-text-dup" | "conflict-text">("none", "same-text-dup", "conflict-text"),
      async (s, uniqueOps, extraPairKind) => {
        const dir = await mkdtemp(join(tmpdir(), "ask-inbox-sched-"));
        const paseoHome = join(dir, "paseo-home");
        const template = join(dir, "daily-{YYYY-MM-DD}.md");
        const nowMs = Date.UTC(2026, 11, 20, 23, 55, 0);
        const todayFile = join(dir, "daily-2026-12-20.md");
        await writeFile(todayFile, SEED_NOTE, "utf8");
        try {
          const writer = new SerializedMarkdownWriter({ paseoHome });
          const ledger = new DispatchLedger({ paseoHome });
          const deliveryByReq = new Map<string, number>();

          const scheduledDeliver = s.scheduleFunction(async (reqId: string) => {
            deliveryByReq.set(reqId, (deliveryByReq.get(reqId) ?? 0) + 1);
            return { botServerId: "srv-a", botAgentId: "bot-a", botName: "BotA" };
          });

          interface ScheduledOp {
            readonly reqId: string;
            readonly text: string;
            readonly initialMode: "scheduled" | "immediate";
            readonly flipMidFlight: boolean;
            readonly isConflictPair?: boolean;
          }

          const ops: ScheduledOp[] = uniqueOps.map((op, idx) => ({
            reqId: `uniq-${idx}`,
            text: `${op.text} #${idx}`,
            initialMode: op.initialMode,
            flipMidFlight: op.flipMidFlight,
          }));

          if (extraPairKind === "same-text-dup") {
            ops.push({
              reqId: "dup-pair",
              text: "Shared idempotent capture",
              initialMode: "immediate",
              flipMidFlight: false,
            });
            ops.push({
              reqId: "dup-pair",
              text: "Shared idempotent capture",
              initialMode: "immediate",
              flipMidFlight: false,
            });
          } else if (extraPairKind === "conflict-text") {
            ops.push({
              reqId: "conflict-pair",
              text: "First conflicting capture",
              initialMode: "scheduled",
              flipMidFlight: false,
              isConflictPair: true,
            });
            ops.push({
              reqId: "conflict-pair",
              text: "Second conflicting capture",
              initialMode: "scheduled",
              flipMidFlight: false,
              isConflictPair: true,
            });
          }

          const tasks = ops.map((op) =>
            s.schedule(Promise.resolve()).then(() => {
              let reads = 0;
              const entryCfg = makeDailyConfig(template, op.initialMode, "primary");
              const flippedCfg = makeDailyConfig(
                template,
                op.initialMode === "scheduled" ? "immediate" : "scheduled",
                "primary",
              );
              return addQuickCapture({
                config: entryCfg,
                getLatestConfig: () => {
                  reads += 1;
                  if (op.flipMidFlight && reads >= 4) return flippedCfg;
                  return entryCfg;
                },
                text: op.text,
                clientRequestId: op.reqId,
                nowMs,
                paseo: {} as never,
                ledger,
                writer,
                deliverToBot: () => scheduledDeliver(op.reqId),
              });
            }),
          );

          const results = await s.waitFor(Promise.all(tasks));
          const finalRaw = await readFile(todayFile, "utf8");
          assert.ok(!finalRaw.includes(RESERVED_TOKEN), "reserved token must never leak unencoded under concurrency");
          const onDisk = parseDailyJournalCaptures(finalRaw, DAILY_HEADING);
          const uniqueIds = new Set(onDisk.map((e) => e.id));
          assert.equal(uniqueIds.size, onDisk.length, "concurrent writes must never emit duplicate IDs");

          // Every valid unique request MUST succeed (no silent drop or spurious busy rejection) and persist exact text.
          for (let i = 0; i < uniqueOps.length; i += 1) {
            const op = ops[i]!;
            const res = results[i]!;
            assert.equal(
              res.ok,
              true,
              `valid independent concurrent capture ${op.reqId} failed: ${res.ok ? "" : res.error}`,
            );
            if (!res.ok) continue;
            const found = onDisk.find((e) => e.id === res.item.id);
            assert.ok(found, `succeeded capture ${res.item.id} disappeared from disk`);
            assert.equal(found.text, op.text, `persisted text mismatch for ${op.reqId}`);

            const deliveries = deliveryByReq.get(op.reqId) ?? 0;
            if (op.initialMode === "scheduled" || op.flipMidFlight) {
              assert.equal(
                deliveries,
                0,
                `request ${op.reqId} (initial=${op.initialMode}, flip=${op.flipMidFlight}) must never deliver`,
              );
            } else {
              assert.equal(deliveries, 1, `immediate request ${op.reqId} must deliver exactly once`);
            }
          }

          let expectedDiskCount = uniqueOps.length;
          if (extraPairKind === "same-text-dup") {
            expectedDiskCount += 1;
            const r1 = results[uniqueOps.length]!;
            const r2 = results[uniqueOps.length + 1]!;
            assert.equal(r1.ok, true, "same-text duplicate #1 must succeed");
            assert.equal(r2.ok, true, "same-text duplicate #2 must succeed");
            if (r1.ok && r2.ok) {
              assert.equal(r1.item.id, r2.item.id, "same-text concurrent duplicates must share one capture ID");
              const found = onDisk.find((e) => e.id === r1.item.id);
              assert.ok(found && found.text === "Shared idempotent capture");
            }
          } else if (extraPairKind === "conflict-text") {
            expectedDiskCount += 1;
            const c1 = results[uniqueOps.length]!;
            const c2 = results[uniqueOps.length + 1]!;
            const winners = [c1, c2].filter((r) => r.ok);
            const losers = [c1, c2].filter((r) => !r.ok);
            assert.equal(winners.length, 1, "conflicting reqId pair must have exactly one winner");
            assert.equal(losers.length, 1, "conflicting reqId pair must fail closed for the loser");
            const winnerIdx = c1.ok ? uniqueOps.length : uniqueOps.length + 1;
            const winnerRes = results[winnerIdx]!;
            if (winnerRes.ok) {
              const found = onDisk.find((e) => e.id === winnerRes.item.id);
              assert.ok(found && found.text === ops[winnerIdx]!.text);
            }
          }

          assert.equal(
            onDisk.length,
            expectedDiskCount,
            `expected exactly ${expectedDiskCount} persisted entries, got ${onDisk.length}`,
          );
          assert.ok(finalRaw.includes("- Manual bullet kept intact"));
          assert.ok(finalRaw.includes("### Notes\n- Subsection bullet kept intact"));
        } finally {
          await rm(dir, { recursive: true, force: true });
        }
      },
    ),
    { numRuns: 30, seed: 20261221 },
  );
});

test("MBT (fast-check): Projects Overview goal mutations persist exact edits and enforce strict fullRevision on delete vs humanRevision on update/reorder", async () => {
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
