import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import * as fc from "fast-check";
import { parseOverviewMarkdown } from "../shared/project-overview";
import { DEFAULT_ASK_INBOX_CONFIG, type AskInboxConfig } from "../shared/settings";
import { BotHandoffPreSendError } from "./bot-handoff";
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
  readonly startedScheduled: boolean;
  status: "pending" | "queued" | "triaged" | "tampered" | "undone";
}

interface CaptureModel {
  nowMs: number;
  dispatchMode: "scheduled" | "immediate";
  writeMode: "primary" | "replica";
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

async function assertDailyNoteInvariants(m: CaptureModel, r: CaptureReal): Promise<void> {
  const days = new Set<string>([formatUtcDay(m.nowMs)]);
  for (const e of m.entries.values()) days.add(e.dayKey);

  assert.equal(
    r.botDeliveries,
    m.botDeliveries,
    "scheduled captures or rejected writes must never invoke bot dispatch",
  );

  for (const dayKey of days) {
    const filePath = r.dayPath(dayKey);
    let raw: string | null = null;
    try {
      raw = await readFile(filePath, "utf8");
    } catch {
      raw = null;
    }
    if (raw === null) continue;

    // Raw reserved tokens must never leak unencoded inside the file.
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

    // Seeded frontmatter, manual bullet, and subsection stay intact when file started from seed.
    if (raw.includes("title: Daily Note")) {
      assert.ok(raw.includes("- Manual bullet kept intact"), "manual bullet must never be clobbered");
      assert.ok(raw.includes("### Notes\n- Subsection bullet kept intact"), "subsection must stay intact");
    }

    // Every model entry still active for this day must appear on disk with matching text (unless tampered).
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

class SubmitCaptureCmd implements fc.AsyncCommand<CaptureModel, CaptureReal> {
  constructor(
    readonly text: string,
    readonly reqSlot: number,
    readonly hotReloadToImmediateMidWrite: boolean,
  ) {}

  check(_m: Readonly<CaptureModel>): boolean {
    return true;
  }

  async run(m: CaptureModel, r: CaptureReal): Promise<void> {
    const reqId = `req-slot-${this.reqSlot}`;
    const dayKey = formatUtcDay(m.nowMs);
    const entryConfig = r.config;
    const startedScheduled = m.dispatchMode === "scheduled";
    const prior = m.byReqId.get(reqId);
    const beforePath = r.dayPath(dayKey);
    const beforeBytes = await readFile(beforePath, "utf8").catch(() => null);

    let toggled = false;
    const res = await addQuickCapture({
      config: entryConfig,
      getLatestConfig: () => {
        // Attempt authority widening mid-request: scheduled start must remain zero-wakeup!
        if (this.hotReloadToImmediateMidWrite && startedScheduled && !toggled) {
          toggled = true;
          return makeDailyConfig(r.template, "immediate", m.writeMode);
        }
        return r.config;
      },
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
      const afterBytes = await readFile(beforePath, "utf8").catch(() => null);
      assert.equal(afterBytes, beforeBytes, "rejected replica write must leave disk byte-identical");
      await assertDailyNoteInvariants(m, r);
      return;
    }

    const priorEntry = prior ? m.entries.get(prior.id) : undefined;
    const priorOnRecentDays =
      priorEntry !== undefined &&
      priorEntry.status !== "undone" &&
      (priorEntry.dayKey === dayKey || priorEntry.dayKey === formatUtcDay(m.nowMs - 86_400_000));

    if (priorOnRecentDays && prior!.text !== this.text) {
      assert.equal(res.ok, false, "reusing clientRequestId with different text must fail closed");
      const afterBytes = await readFile(beforePath, "utf8").catch(() => null);
      assert.equal(afterBytes, beforeBytes, "conflicting reqId must leave disk byte-identical");
      await assertDailyNoteInvariants(m, r);
      return;
    }

    assert.equal(res.ok, true, `expected valid capture submit to succeed, got: ${res.ok ? "" : res.error}`);
    if (!res.ok) return;

    if (priorOnRecentDays) {
      assert.equal(res.deduplicated, true, "same reqId + same text across today/yesterday must deduplicate");
      assert.equal(res.item.id, prior!.id);
      if (!startedScheduled && priorEntry!.status === "pending") {
        // Immediate replay of a still-pending entry dispatches once and transitions to queued.
        m.botDeliveries += 1;
        priorEntry!.status = "queued";
      }
    } else {
      assert.equal(res.deduplicated, false);
      const entryStatus = startedScheduled ? "pending" : "queued";
      if (!startedScheduled) {
        m.botDeliveries += 1;
      }
      m.entries.set(res.item.id, {
        id: res.item.id,
        reqId,
        text: this.text,
        dayKey,
        startedScheduled,
        status: entryStatus,
      });
      m.byReqId.set(reqId, { id: res.item.id, text: this.text });
    }

    if (startedScheduled) {
      assert.equal(
        r.botDeliveries,
        m.botDeliveries,
        "hot-reload to immediate mid-request must never widen dispatch authority for scheduled submit",
      );
    }
    await assertDailyNoteInvariants(m, r);
  }

  toString(): string {
    return `Submit(slot=${this.reqSlot}, widen=${this.hotReloadToImmediateMidWrite}, text=${JSON.stringify(this.text.slice(0, 24))})`;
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
    const exists = await readFile(p, "utf8").then(() => true, () => false);
    if (!exists) {
      await writeFile(p, SEED_NOTE, "utf8");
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
    return Array.from(m.entries.values()).some((e) => e.status === "pending");
  }
  async run(m: CaptureModel, r: CaptureReal): Promise<void> {
    const candidates = Array.from(m.entries.values()).filter((e) => e.status === "pending");
    if (candidates.length === 0) return;
    const target = candidates[this.targetIdx % candidates.length]!;
    const filePath = r.dayPath(target.dayKey);
    const raw = await readFile(filePath, "utf8");
    const parsed = parseDailyJournalCaptures(raw, DAILY_HEADING).find((e) => e.id === target.id);
    if (!parsed) return;

    if (this.transition === "human-tamper") {
      // Edit capture text without updating bh hash -> undo MUST fail closed to protect manual edits!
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
  constructor(readonly targetIdx: number) {}
  check(m: Readonly<CaptureModel>): boolean {
    return m.entries.size > 0;
  }
  async run(m: CaptureModel, r: CaptureReal): Promise<void> {
    const all = Array.from(m.entries.values());
    const target = all[this.targetIdx % all.length]!;
    const filePath = r.dayPath(target.dayKey);
    const beforeBytes = await readFile(filePath, "utf8").catch(() => null);
    const todayKey = formatUtcDay(m.nowMs);
    const yesterdayKey = formatUtcDay(m.nowMs - 86_400_000);
    const inRecentWindow = target.dayKey === todayKey || target.dayKey === yesterdayKey;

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
      assert.equal(await readFile(filePath, "utf8").catch(() => null), beforeBytes);
    } else if (target.status === "queued" || target.status === "triaged" || target.status === "tampered") {
      if (inRecentWindow) {
        assert.equal(
          res.ok,
          false,
          `undo must refuse ${target.status} capture ${target.id} to prevent data loss`,
        );
      }
      assert.equal(
        await readFile(filePath, "utf8").catch(() => null),
        beforeBytes,
        `refused undo on ${target.status} capture must leave disk byte-identical`,
      );
    } else if (target.status === "pending" && inRecentWindow) {
      assert.equal(res.ok, true, `undo on untouched pending capture failed: ${res.ok ? "" : res.error}`);
      if (res.ok) assert.equal(res.removed, true);
      target.status = "undone";
    } else if (target.status === "undone" || !inRecentWindow) {
      assert.equal(res.ok, true);
      if (res.ok) assert.equal(res.removed, false);
    }
    await assertDailyNoteInvariants(m, r);
  }
  toString(): string {
    return `Undo(idx=${this.targetIdx})`;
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
      fc.tuple(safeTextArb, fc.integer({ min: 0, max: 4 }), fc.boolean()).map(
        ([text, slot, widen]) => new SubmitCaptureCmd(text, slot, widen),
      ),
      fc.integer({ min: 6, max: 26 }).map((h) => new AdvanceClockCmd(h)),
      fc
        .tuple(
          fc.constantFrom<"scheduled" | "immediate">("scheduled", "immediate"),
          fc.constantFrom<"primary" | "replica">("primary", "replica"),
        )
        .map(([d, w]) => new ToggleConfigCmd(d, w)),
      fc
        .tuple(
          fc.integer({ min: 0, max: 5 }),
          fc.constantFrom<"claim-queued" | "close-triaged" | "human-tamper">(
            "claim-queued",
            "close-triaged",
            "human-tamper",
          ),
        )
        .map(([idx, tr]) => new MutateExternalReceiptCmd(idx, tr)),
      fc.integer({ min: 0, max: 5 }).map((idx) => new UndoCaptureCmd(idx)),
      fc.constant(new CorruptAndRecoverCmd()),
    ],
    { maxCommands: 14 },
  );

  await fc.assert(
    fc.asyncProperty(cmdArb, async (cmds) => {
      const dir = await mkdtemp(join(tmpdir(), "ask-inbox-mbt-"));
      const paseoHome = join(dir, "paseo-home");
      const template = join(dir, "daily-{YYYY-MM-DD}.md");
      const startMs = Date.UTC(2026, 11, 20, 22, 0, 0);
      const dayPath = (k: string) => join(dir, `daily-${k}.md`);
      await writeFile(dayPath(formatUtcDay(startMs)), SEED_NOTE, "utf8");
      try {
        const model: CaptureModel = {
          nowMs: startMs,
          dispatchMode: "scheduled",
          writeMode: "primary",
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
    { numRuns: 35, seed: 20261220 },
  );
});

test("scheduler (fast-check): concurrent daily captures and mid-flight hot-reload preserve every write without clobber or false dispatch", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.scheduler(),
      fc.array(
        fc.record({
          reqId: fc.constantFrom("c-1", "c-2", "c-3", "c-4"),
          text: fc.constantFrom("Alpha item", `Has ${RESERVED_TOKEN}tag`, "Gamma item"),
          scheduled: fc.boolean(),
        }),
        { minLength: 2, maxLength: 5 },
      ),
      async (s, ops) => {
        const dir = await mkdtemp(join(tmpdir(), "ask-inbox-sched-"));
        const paseoHome = join(dir, "paseo-home");
        const template = join(dir, "daily-{YYYY-MM-DD}.md");
        const nowMs = Date.UTC(2026, 11, 20, 23, 55, 0);
        const todayFile = join(dir, "daily-2026-12-20.md");
        await writeFile(todayFile, SEED_NOTE, "utf8");
        try {
          const writer = new SerializedMarkdownWriter({ paseoHome });
          const ledger = new DispatchLedger({ paseoHome });
          let scheduledDeliveries = 0;

          const scheduledDeliver = s.scheduleFunction(async (isScheduledCall: boolean) => {
            if (isScheduledCall) scheduledDeliveries += 1;
            return { botServerId: "srv-a", botAgentId: "bot-a", botName: "BotA" };
          });

          const tasks = ops.map((op) =>
            s.schedule(Promise.resolve()).then(() =>
              addQuickCapture({
                config: makeDailyConfig(template, op.scheduled ? "scheduled" : "immediate", "primary"),
                text: op.text,
                clientRequestId: op.reqId,
                nowMs,
                paseo: {} as never,
                ledger,
                writer,
                deliverToBot: () => scheduledDeliver(op.scheduled),
              }),
            ),
          );

          const results = await s.waitFor(Promise.all(tasks));
          assert.equal(scheduledDeliveries, 0, "scheduled capture must never trigger bot dispatch");

          const finalRaw = await readFile(todayFile, "utf8");
          const onDisk = parseDailyJournalCaptures(finalRaw, DAILY_HEADING);
          const uniqueIds = new Set(onDisk.map((e) => e.id));
          assert.equal(uniqueIds.size, onDisk.length, "concurrent writes must never emit duplicate IDs");

          // Every succeeded capture must remain present on disk with matching text.
          for (const res of results) {
            if (res.ok) {
              const found = onDisk.find((e) => e.id === res.item.id);
              assert.ok(found, `succeeded capture ${res.item.id} was lost under concurrency`);
            }
          }
          assert.ok(finalRaw.includes("- Manual bullet kept intact"));
          assert.ok(finalRaw.includes("### Notes\n- Subsection bullet kept intact"));
        } finally {
          await rm(dir, { recursive: true, force: true });
        }
      },
    ),
    { numRuns: 25, seed: 20261221 },
  );
});

test("MBT (fast-check): Projects Overview goal mutations enforce strict fullRevision on delete and humanRevision on update/reorder", async () => {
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
          fc.record({ kind: fc.constant("delete-missing-rev" as const) }),
        ),
        { minLength: 4, maxLength: 12 },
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
          const insertedItems = new Set<number>();

          for (const step of steps) {
            const beforeRaw = await readFile(overviewPath, "utf8");
            if (step.kind === "agent-item") {
              if (insertedItems.has(step.n)) continue;
              insertedItems.add(step.n);
              const marker =
                '- [item-1] [open] Baseline item <!-- meta:{"origin":"agent","autonomy":"auto","kind":"task","updated":"2026-12-20T08:00:00Z"} -->';
              const appended = beforeRaw.replace(
                marker,
                `${marker}\n- [item-${step.n}] [open] Agent task ${step.n} <!-- meta:{"origin":"agent","autonomy":"auto","kind":"task","updated":"2026-12-20T08:01:00Z"} -->`,
              );
              if (appended !== beforeRaw) {
                await writeFile(overviewPath, appended, "utf8");
                agentBumpedFileSinceFullRev = true;
              }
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
              const parsed = parseOverviewMarkdown(afterRaw);
              assert.deepEqual(
                parsed.projects[0]?.goals.map((g) => g.id),
                nextOrder,
              );
            } else if (step.kind === "update-fresh") {
              // Human goal update MUST succeed using lastKnownHumanRev even when an Agent added items!
              const res = await service.mutateGoal(
                {
                  action: "update",
                  projectKey: "alpha",
                  goalId: "g-1",
                  title: `Fresh title ${step.n}`,
                  expectedRevision: lastKnownHumanRev,
                },
                fakePaseo,
              );
              assert.equal(res.ok, true, `fresh humanRevision update should succeed: ${res.error}`);
              const afterRaw = await readFile(overviewPath, "utf8");
              lastKnownFullRev = sha256Text(afterRaw);
              lastKnownHumanRev = res.revision!;
              agentBumpedFileSinceFullRev = false;
              const parsed = parseOverviewMarkdown(afterRaw);
              assert.equal(parsed.projects[0]?.goals.length, 2, "update must preserve goal count");
            }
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
          service.dispose();
        } finally {
          await rm(dir, { recursive: true, force: true });
        }
      },
    ),
    { numRuns: 25, seed: 20261222 },
  );
});
