import { describe, expect, test } from "bun:test";
import { chmod, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AskCardData } from "../shared/ask-card";
import {
  buildDecisionFeedbackKey,
  buildQuestionDecisionFeedbackKey,
  computeDecisionOutcomeStats,
  decisionEventSchema,
} from "../shared/decision-feedback";
import type { HistoryLedgerRecord } from "../shared/history";
import { ServerDecisionFeedbackStore } from "./decision-feedback-store";
import { ServerHistoryStore } from "./history-store";
import { ServerSettledCardStore } from "./settled-card-store";

function makeStore(dir: string, now: () => number) {
  return new ServerDecisionFeedbackStore({
    feedbackPath: join(dir, "decision-feedback.json"),
    eventLogPath: join(dir, "decision-events.jsonl"),
    now,
  });
}

function makeHistoryRecord(overrides: Partial<HistoryLedgerRecord> = {}): HistoryLedgerRecord {
  return {
    id: "agent-1:card-1:answered",
    agentId: "agent-1",
    workspaceId: "ws-1",
    provider: "claude",
    kind: "structured-question",
    action: "answered",
    handledAtMs: 1_700_000_100_000,
    replyAtIso: "2026-12-20T10:00:00.000Z",
    openedAt: "2026-12-20T09:59:00.000Z",
    title: "Routine check",
    projectKey: "alpha",
    projectLabel: "Alpha",
    summary: "Pick rollout mode",
    responsePreview: "A. Standard",
    responseText: "A. Standard",
    contextText: "Context",
    askedPromptText: "",
    questions: [
      {
        id: "q-1",
        number: 1,
        title: "Choose rollout mode",
        multiSelect: false,
        allowCustom: true,
        options: [
          { letter: "A", label: "Standard", description: "Default", recommended: true },
          { letter: "B", label: "Manual", description: "Custom", recommended: false },
        ],
      },
    ],
    answers: {
      "q-1": { letters: ["A"], customText: "" },
    },
    cardId: "card-1",
    isBot: false,
    scheduleId: null,
    ...overrides,
  };
}

function makeSettledCard(overrides: Partial<AskCardData> = {}): AskCardData {
  return {
    cardId: "card-1",
    createdAt: "2026-12-20T09:59:00.000Z",
    status: "answered",
    answeredAt: "2026-12-20T10:00:00.000Z",
    answeredText: "A. Standard",
    questions: [
      {
        id: "q-1",
        number: 1,
        title: "Choose rollout mode",
        multiSelect: false,
        allowCustom: true,
        options: [
          { letter: "A", label: "Standard", description: "Default", recommended: true },
          { letter: "B", label: "Manual", description: "Custom", recommended: false },
        ],
      },
    ],
    answers: {
      "q-1": { letters: ["A"], customText: "" },
    },
    ...overrides,
  };
}

describe("ServerDecisionFeedbackStore", () => {
  test("persists 0600 files, enforces opId idempotency, expectedVersion conflicts, and null tombstones across reload", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ask-inbox-feedback-test-"));
    const nowRef = { value: 1_700_000_200_000 };
    try {
      const store1 = makeStore(dir, () => nowRef.value);
      const observed: Array<{ key: string; version: number; feedback: string | null }> = [];
      const unsub = store1.subscribe((record) => {
        observed.push({
          key: record.key,
          version: record.version,
          feedback: record.feedback,
        });
      });

      // Turn ON with op-1
      const first = await store1.setFeedback({
        agentId: "agent-1",
        cardId: "card-1",
        ledgerEntryId: "agent-1:card-1:answered",
        openedAt: "2026-12-20T09:59:00.000Z",
        settledAt: "2026-12-20T10:00:00.000Z",
        feedback: "skip_next_time",
        expectedVersion: 0,
        opId: "op-1",
      });
      expect(first.ok).toBe(true);
      expect(first.version).toBe(1);
      expect(first.feedback).toBe("skip_next_time");

      // Idempotent retry of op-1 does not bump version or emit duplicate notification
      const retry = await store1.setFeedback({
        agentId: "agent-1",
        cardId: "card-1",
        ledgerEntryId: "agent-1:card-1:answered",
        openedAt: "2026-12-20T09:59:00.000Z",
        feedback: "skip_next_time",
        expectedVersion: 0,
        opId: "op-1",
      });
      expect(retry.ok).toBe(true);
      expect(retry.version).toBe(1);
      expect(observed.length).toBe(1);

      // Turn OFF -> version 2 tombstone
      nowRef.value += 5_000;
      const off = await store1.setFeedback({
        agentId: "agent-1",
        cardId: "card-1",
        ledgerEntryId: "agent-1:card-1:answered",
        openedAt: "2026-12-20T09:59:00.000Z",
        feedback: null,
        expectedVersion: 1,
        opId: "op-2",
      });
      expect(off.ok).toBe(true);
      expect(off.version).toBe(2);
      expect(off.feedback).toBeNull();

      // Stale ON retry from another client carrying expectedVersion=0 MUST be rejected as conflict
      nowRef.value += 1_000;
      const stale = await store1.setFeedback({
        agentId: "agent-1",
        cardId: "card-1",
        openedAt: "2026-12-20T09:59:00.000Z",
        feedback: "skip_next_time",
        expectedVersion: 0,
        opId: "op-stale",
      });
      expect(stale.ok).toBe(false);
      expect(stale.conflict).toBe(true);
      expect(stale.version).toBe(2);
      expect(stale.feedback).toBeNull();

      // Turning ON again after OFF with current version 2 succeeds (version 3)
      nowRef.value += 1_000;
      const reOn = await store1.setFeedback({
        agentId: "agent-1",
        cardId: "card-1",
        openedAt: "2026-12-20T09:59:00.000Z",
        feedback: "skip_next_time",
        expectedVersion: 2,
        opId: "op-3",
      });
      expect(reOn.ok).toBe(true);
      expect(reOn.version).toBe(3);
      expect(reOn.feedback).toBe("skip_next_time");

      // Check 0600 permissions on both persisted files
      const stateStat = await stat(join(dir, "decision-feedback.json"));
      const logStat = await stat(join(dir, "decision-events.jsonl"));
      expect(stateStat.mode & 0o777).toBe(0o600);
      expect(logStat.mode & 0o777).toBe(0o600);

      // Verify monotonic seq in decision-events.jsonl
      const lines = (await readFile(join(dir, "decision-events.jsonl"), "utf8"))
        .trim()
        .split("\n")
        .map((line) => decisionEventSchema.parse(JSON.parse(line)));
      expect(lines.map((l) => l.seq)).toEqual([1, 2, 3]);
      expect(lines.map((l) => l.decisionFeedback)).toEqual(["skip_next_time", null, "skip_next_time"]);

      unsub();

      // Reload from disk in fresh store instance: state & nextSeq survive intact
      const store2 = makeStore(dir, () => nowRef.value + 10_000);
      const records = await store2.listAll();
      expect(records.length).toBe(1);
      expect(records[0]!.version).toBe(3);
      expect(records[0]!.feedback).toBe("skip_next_time");

      const nextOff = await store2.setFeedback({
        agentId: "agent-1",
        cardId: "card-1",
        openedAt: "2026-12-20T09:59:00.000Z",
        feedback: null,
        expectedVersion: 3,
        opId: "op-4",
      });
      expect(nextOff.ok).toBe(true);
      expect(nextOff.version).toBe(4);
      const linesAfter = (await readFile(join(dir, "decision-events.jsonl"), "utf8"))
        .trim()
        .split("\n")
        .map((line) => decisionEventSchema.parse(JSON.parse(line)));
      expect(linesAfter.map((l) => l.seq)).toEqual([1, 2, 3, 4]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("isolates reopened cards by openedAt and records all 4 decision kinds while skipping non-decisions", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ask-inbox-feedback-reopen-"));
    try {
      const store = makeStore(dir, () => 1_700_000_500_000);
      const firstOpen = "2026-12-20T09:00:00.000Z";
      const secondOpen = "2026-12-20T09:30:00.000Z";

      await store.setFeedback({
        agentId: "agent-1",
        cardId: "card-1",
        openedAt: firstOpen,
        feedback: "skip_next_time",
        opId: "op-first",
      });

      const reopenedCard = makeSettledCard({
        cardId: "card-1",
        createdAt: firstOpen,
        reopenedAt: secondOpen,
      });
      const overlaidReopened = await store.overlayCard("agent-1", reopenedCard);
      expect(overlaidReopened.decisionFeedback).toBeUndefined();
      expect(overlaidReopened.decisionFeedbackVersion).toBeUndefined();

      const firstKey = buildDecisionFeedbackKey({
        agentId: "agent-1",
        cardId: "card-1",
        openedAt: firstOpen,
      });
      const secondKey = buildDecisionFeedbackKey({
        agentId: "agent-1",
        cardId: "card-1",
        openedAt: secondOpen,
      });
      expect(firstKey).not.toBe(secondKey);

      // Record settled events across all 4 decision kinds + 2 non-decision kinds
      await store.recordDecisionSettled(makeHistoryRecord({ id: "a:1", kind: "structured-question" }));
      await store.recordDecisionSettled(
        makeHistoryRecord({
          id: "a:2",
          cardId: undefined,
          kind: "native-question",
          openedAt: "2026-12-20T10:01:00.000Z",
        }),
      );
      await store.recordDecisionSettled(
        makeHistoryRecord({
          id: "a:3",
          cardId: undefined,
          kind: "text-question",
          openedAt: "2026-12-20T10:02:00.000Z",
        }),
      );
      await store.recordDecisionSettled(
        makeHistoryRecord({
          id: "a:4",
          cardId: undefined,
          kind: "permission",
          action: "approved",
          questions: undefined,
          answers: undefined,
          openedAt: "2026-12-20T10:03:00.000Z",
        }),
      );
      await store.recordDecisionSettled(
        makeHistoryRecord({
          id: "a:5",
          cardId: undefined,
          kind: "report",
          action: "read",
        }),
      );
      await store.recordDecisionSettled(
        makeHistoryRecord({
          id: "a:6",
          cardId: undefined,
          kind: "error",
          action: "retried",
        }),
      );

      const events = (await readFile(join(dir, "decision-events.jsonl"), "utf8"))
        .trim()
        .split("\n")
        .map((line) => decisionEventSchema.parse(JSON.parse(line)))
        .filter((e) => e.eventType === "decision_settled");

      expect(events.map((e) => e.kind)).toEqual([
        "structured-question",
        "native-question",
        "text-question",
        "permission",
      ]);
      expect(events[0]!.allRecommended).toBe(true);
      expect(events[3]!.allRecommended).toBeNull();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("overlays authoritative feedback onto history & settled cards and preserves tombstones against stale replays", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ask-inbox-feedback-overlay-"));
    try {
      const fbStore = makeStore(dir, () => 1_700_000_600_000);
      const historyStore = new ServerHistoryStore({
        filePath: join(dir, "history.json"),
        serverId: "srv-1",
        hostLabel: "HostA",
        now: () => 1_700_000_600_000,
        diskSaveDebounceMs: 5,
        overlayFeedback: (rec) => fbStore.overlayHistory(rec),
        onDecisionSettled: (rec) => fbStore.recordDecisionSettled(rec),
      });
      const settledStore = new ServerSettledCardStore({
        directory: join(dir, "settled-cards"),
        readHistory: async () => [],
        overlayFeedback: (agentId, card) => fbStore.overlayCard(agentId, card),
      });

      const rec = makeHistoryRecord();
      await historyStore.append(rec);
      await settledStore.record("agent-1", [makeSettledCard()]);

      // Toggle ON then OFF -> version 2 tombstone
      await fbStore.setFeedback({
        agentId: "agent-1",
        cardId: "card-1",
        ledgerEntryId: rec.id,
        openedAt: rec.openedAt,
        feedback: "skip_next_time",
        opId: "op-on",
      });
      const offRes = await fbStore.setFeedback({
        agentId: "agent-1",
        cardId: "card-1",
        ledgerEntryId: rec.id,
        openedAt: rec.openedAt,
        feedback: null,
        expectedVersion: 1,
        opId: "op-off",
      });
      expect(offRes.ok).toBe(true);

      await historyStore.applyDecisionFeedback({
        agentId: "agent-1",
        cardId: "card-1",
        ledgerEntryId: rec.id,
        openedAt: rec.openedAt,
        feedback: offRes.feedback,
        version: offRes.version,
      });
      await settledStore.applyDecisionFeedback(
        "agent-1",
        "card-1",
        rec.openedAt,
        offRes.feedback,
        offRes.version,
      );

      // Stale history and settled-card replays carrying older version 1 ON MUST NOT resurrect ON
      await historyStore.append({
        ...rec,
        decisionFeedback: "skip_next_time",
        decisionFeedbackVersion: 1,
      });
      await settledStore.record("agent-1", [
        makeSettledCard({
          decisionFeedback: "skip_next_time",
          decisionFeedbackVersion: 1,
        }),
      ]);

      const entry = await historyStore.findById(rec.id);
      expect(entry?.decisionFeedback).toBeNull();
      expect(entry?.decisionFeedbackVersion).toBe(2);

      const card = await settledStore.getCard("agent-1", "card-1");
      expect(card?.decisionFeedback).toBeNull();
      expect(card?.decisionFeedbackVersion).toBe(2);

      const apply = (version: number) =>
        settledStore.applyDecisionFeedback("agent-1", "card-1", rec.openedAt, "skip_next_time", version, "q-1");
      expect(await apply(3)).toBe(true);
      expect(await apply(2)).toBe(false);
      expect(await apply(3)).toBe(false);
      expect((await settledStore.getCard("agent-1", "card-1"))?.questionFeedback?.["q-1"])
        .toEqual({ feedback: "skip_next_time", version: 3 });
      await Promise.all([settledStore.dispose(), historyStore.dispose()]);
      await fbStore.dispose();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("rolls back memory and suppresses subscriber broadcast when disk write fails", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ask-inbox-feedback-ro-"));
    try {
      const store = makeStore(dir, () => 1_700_000_700_000);
      await store.listAll();
      await chmod(dir, 0o500);
      let broadcasts = 0;
      const unsub = store.subscribe(() => {
        broadcasts += 1;
      });
      const res = await store.setFeedback({
        agentId: "agent-1",
        cardId: "card-1",
        openedAt: "2026-12-20T09:59:00.000Z",
        feedback: "skip_next_time",
        opId: "op-fail",
      });
      unsub();
      expect(res.ok).toBe(false);
      expect(broadcasts).toBe(0);
      const records = await store.listAll();
      expect(records.length).toBe(0);
    } finally {
      await chmod(dir, 0o700).catch(() => {});
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("computeDecisionOutcomeStats enforces strict exact recommended-set equality", () => {
    const questions = [
      {
        id: "q-1",
        options: [
          { letter: "A", recommended: true },
          { letter: "B", recommended: true },
          { letter: "C", recommended: false },
        ],
      },
      {
        id: "q-2",
        options: [
          { letter: "A", recommended: true },
          { letter: "B", recommended: false },
        ],
      },
    ];

    expect(
      computeDecisionOutcomeStats(
        questions,
        {
          "q-1": { letters: ["A", "B"], customText: "" },
          "q-2": { letters: ["A"], customText: "" },
        },
        "answered",
      ),
    ).toEqual({
      questionCount: 2,
      allRecommended: true,
      hasCustomText: false,
      nonRecommendedCount: 0,
    });

    const partial = computeDecisionOutcomeStats(
      questions,
      {
        "q-1": { letters: ["A"], customText: "" },
        "q-2": { letters: ["A"], customText: "" },
      },
      "answered",
    );
    expect(partial.allRecommended).toBe(false);
    expect(partial.nonRecommendedCount).toBe(1);

    const custom = computeDecisionOutcomeStats(
      questions,
      {
        "q-1": { letters: ["A", "B"], customText: "Wait until Friday" },
        "q-2": { letters: ["A"], customText: "" },
      },
      "answered",
    );
    expect(custom.allRecommended).toBe(false);
    expect(custom.hasCustomText).toBe(true);

    const skipped = computeDecisionOutcomeStats(
      questions,
      {
        "q-1": { letters: ["A", "B"], customText: "" },
        "q-2": { letters: [], customText: "", skipped: true },
      },
      "answered",
    );
    expect(skipped.allRecommended).toBe(false);

    const noRec = computeDecisionOutcomeStats(
      [
        {
          id: "q-1",
          options: [
            { letter: "A", recommended: false },
            { letter: "B", recommended: false },
          ],
        },
      ],
      { "q-1": { letters: ["A"], customText: "" } },
      "answered",
    );
    expect(noRec.allRecommended).toBeNull();
  });

  test("preserves monotonic seq across retention pruning, recovers after transient read errors, deduplicates native/permission dual writes, and clears expired records cleanly (H2/H3/H4/H5)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ask-inbox-feedback-hardening-"));
    const nowRef = { value: 1_700_000_000_000 };
    try {
      const store1 = makeStore(dir, () => nowRef.value);
      const r1 = await store1.setFeedback({
        agentId: "agent-1",
        cardId: "card-a",
        openedAt: "2026-12-01T00:00:00.000Z",
        feedback: "skip_next_time",
        expectedVersion: 0,
        opId: "op-h4-1",
      });
      expect(r1.ok).toBe(true);

      // H5: Duplicate native-question settled writes with different handledAtMs/openedAt dedupe to 1 event
      await store1.recordDecisionSettled(
        makeHistoryRecord({
          id: "agent-1:req-1:answered",
          cardId: "req-1",
          kind: "native-question",
          openedAt: "2026-12-01T00:00:01.000Z",
          handledAtMs: nowRef.value + 100,
        }),
      );
      await store1.recordDecisionSettled(
        makeHistoryRecord({
          id: "agent-1:req-1:answered",
          cardId: "req-1",
          kind: "native-question",
          openedAt: undefined,
          handledAtMs: nowRef.value + 500,
        }),
      );
      const beforePruneLines = (await readFile(join(dir, "decision-events.jsonl"), "utf8"))
        .trim()
        .split("\n")
        .map((l) => decisionEventSchema.parse(JSON.parse(l)));
      expect(beforePruneLines.filter((e) => e.eventType === "decision_settled")).toHaveLength(1);
      expect(beforePruneLines.map((e) => e.seq)).toEqual([1, 2]);

      // H3: Transient unreadable feedback file MUST NOT wipe stored records or reuse seq
      await chmod(join(dir, "decision-feedback.json"), 0o000);
      const blockedStore = makeStore(dir, () => nowRef.value + 1_000);
      const blockedWrite = await blockedStore.setFeedback({
        agentId: "agent-1",
        cardId: "card-b",
        openedAt: "2026-12-01T00:01:00.000Z",
        feedback: "skip_next_time",
        opId: "op-blocked",
      });
      expect(blockedWrite.ok).toBe(false);
      await chmod(join(dir, "decision-feedback.json"), 0o600);
      const recoveredRecords = await blockedStore.listAll();
      expect(recoveredRecords.map((r) => r.cardId)).toEqual(["card-a"]);

      // H4: Advance clock >90 days -> pruning clears old log lines, yet nextSeq watermark stays monotonic (>2)
      nowRef.value += 95 * 24 * 60 * 60 * 1000;
      const storeAfterExpiry = makeStore(dir, () => nowRef.value);
      expect(await storeAfterExpiry.listAll()).toHaveLength(0);

      // Clearing an expired card (client still holds expectedVersion=2) succeeds cleanly as a v3 tombstone
      const clearExpired = await storeAfterExpiry.setFeedback({
        agentId: "agent-1",
        cardId: "card-a",
        openedAt: "2026-12-01T00:00:00.000Z",
        feedback: null,
        expectedVersion: 2,
        opId: "op-clear-expired",
      });
      expect(clearExpired.ok).toBe(true);
      expect(clearExpired.feedback).toBeNull();
      expect(clearExpired.version).toBe(3);

      const postPruneLines = (await readFile(join(dir, "decision-events.jsonl"), "utf8"))
        .trim()
        .split("\n")
        .map((l) => decisionEventSchema.parse(JSON.parse(l)));
      expect(postPruneLines).toHaveLength(1);
      expect(postPruneLines[0]!.seq).toBeGreaterThanOrEqual(3);
    } finally {
      await chmod(join(dir, "decision-feedback.json"), 0o600).catch(() => {});
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("AI-1/AI-2: cold-start compaction never clobbers concurrent writes, missing EOF newline never fuses events, and corrupt feedback JSON recovers from WAL", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ask-inbox-feedback-recovery-"));
    const nowMs = 1_750_000_000_000;
    const oldMs = nowMs - 100 * 24 * 60 * 60 * 1000;
    try {
      // 1) AI-1: concurrent setFeedback during cold-start compaction must survive on disk
      const dir1 = join(dir, "race");
      await mkdtemp(join(tmpdir(), "noop-")).then((d) => rm(d, { recursive: true, force: true }));
      const { mkdir, writeFile } = await import("node:fs/promises");
      await mkdir(dir1, { recursive: true });
      await writeFile(
        join(dir1, "decision-feedback.json"),
        JSON.stringify({ version: 1, nextSeq: 2, records: {} }),
        "utf8",
      );
      await writeFile(
        join(dir1, "decision-events.jsonl"),
        `${JSON.stringify({
          seq: 1,
          tsMs: oldMs,
          eventType: "decision_feedback",
          key: "agent-old:card-old",
          agentId: "agent-old",
          cardId: "card-old",
          decisionFeedback: "skip_next_time",
          feedbackVersion: 1,
        })}\n`,
        "utf8",
      );
      const raceStore = makeStore(dir1, () => nowMs);
      const listPromise = raceStore.listAll();
      // Yield past initial readFile into compaction window and issue a concurrent write.
      await new Promise((r) => setTimeout(r, 0));
      const writePromise = raceStore.setFeedback({
        agentId: "agent-new",
        cardId: "card-new",
        openedAt: "2026-12-20T10:00:00.000Z",
        feedback: "skip_next_time",
        opId: "op-concurrent",
      });
      const [, writeRes] = await Promise.all([listPromise, writePromise]);
      expect(writeRes.ok).toBe(true);
      await raceStore.dispose();
      const reloaded1 = makeStore(dir1, () => nowMs + 1000);
      const recs1 = await reloaded1.listAll();
      expect(recs1.map((r) => r.cardId)).toEqual(["card-new"]);
      const rawLog1 = (await readFile(join(dir1, "decision-events.jsonl"), "utf8")).trim().split("\n");
      expect(rawLog1).toHaveLength(1);
      expect(JSON.parse(rawLog1[0]!).cardId).toBe("card-new");

      // 2) AI-2a: JSONL missing trailing newline must not fuse the next appended event
      const dir2 = join(dir, "eof");
      await mkdir(dir2, { recursive: true });
      await writeFile(
        join(dir2, "decision-events.jsonl"),
        JSON.stringify({
          seq: 1,
          tsMs: nowMs - 5_000,
          eventType: "decision_feedback",
          key: "agent-1:card-1",
          agentId: "agent-1",
          cardId: "card-1",
          decisionFeedback: "skip_next_time",
          feedbackVersion: 1,
        }), // intentionally no trailing newline
        "utf8",
      );
      const eofStore = makeStore(dir2, () => nowMs);
      const eofWrite = await eofStore.setFeedback({
        agentId: "agent-2",
        cardId: "card-2",
        openedAt: "2026-12-20T10:01:00.000Z",
        feedback: "skip_next_time",
        opId: "op-eof",
      });
      expect(eofWrite.ok).toBe(true);
      await eofStore.dispose();
      const eofLines = (await readFile(join(dir2, "decision-events.jsonl"), "utf8")).trim().split("\n");
      expect(eofLines).toHaveLength(2);
      expect(eofLines.map((l) => JSON.parse(l).cardId)).toEqual(["card-1", "card-2"]);

      // 3) AI-2b: corrupt decision-feedback.json quarantines and rebuilds from WAL, even after a transient WAL read error
      const dir3 = join(dir, "corrupt");
      await mkdir(dir3, { recursive: true });
      await writeFile(join(dir3, "decision-feedback.json"), "{ truncated json", "utf8");
      const walPath3 = join(dir3, "decision-events.jsonl");
      await writeFile(
        walPath3,
        `${JSON.stringify({
          seq: 5,
          tsMs: nowMs - 2_000,
          eventType: "decision_feedback",
          key: "agent-wal:card-wal",
          agentId: "agent-wal",
          cardId: "card-wal",
          decisionFeedback: "skip_next_time",
          feedbackVersion: 1,
        })}\n`,
        "utf8",
      );
      await chmod(walPath3, 0o000);
      const corruptStore = makeStore(dir3, () => nowMs);
      try {
        await expect(corruptStore.listAll()).rejects.toThrow();
      } finally {
        await chmod(walPath3, 0o600);
      }
      // Replacement can begin between the failed load and the first successful WAL replay.
      await corruptStore.dispose();
      const loading = makeStore(dir3, () => nowMs);
      const pending = loading.listAll();
      await loading.dispose();
      expect((await pending).map((r) => r.cardId)).toEqual(["card-wal"]);
      const replacement = makeStore(dir3, () => nowMs);
      const recovered = await replacement.listAll();
      expect(recovered.map((r) => r.cardId)).toEqual(["card-wal"]);
      const followUp = await replacement.setFeedback({
        agentId: "agent-after",
        cardId: "card-after",
        feedback: "skip_next_time",
        opId: "op-after",
      });
      expect(followUp.ok).toBe(true);
      await replacement.dispose();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("per-question batch commits atomically, isolates collisions, enforces single commit point, recovers missing snapshots with opId, and merges per-key versions", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ask-inbox-qfb-"));
    try {
      let nowMs = 1_700_002_000_000;
      const store = makeStore(dir, () => nowMs);
      const openedAt = "2026-12-27T10:00:00.000Z";

      // H1: collision-free namespaced keys even when cardId contains ':q:'
      const cardCollisionKey = buildDecisionFeedbackKey({
        agentId: "agent-1",
        cardId: "c:q:b",
        openedAt,
      });
      const qKey = buildQuestionDecisionFeedbackKey({
        agentId: "agent-1",
        cardId: "c",
        openedAt,
        questionId: "b",
      });
      expect(cardCollisionKey).not.toBe(qKey);

      // Atomic batch commit of Q1 & Q2 on one card
      const batch1 = await store.setFeedbackBatch({
        agentId: "agent-1",
        cardId: "card-multi",
        ledgerEntryId: "agent-1:card-multi:answered",
        openedAt,
        settledAt: "2026-12-27T10:01:00.000Z",
        items: [
          {
            questionId: "q1",
            questionIndex: 0,
            questionTitle: "Auto format on save?",
            chosenAnswer: "A. Always",
            feedback: "skip_next_time",
            expectedVersion: 0,
            opId: "batch-op:q1",
          },
          {
            questionId: "q2",
            questionIndex: 1,
            questionTitle: "Keep verbose log?",
            chosenAnswer: "B. Quiet",
            feedback: "skip_next_time",
            expectedVersion: 0,
            opId: "batch-op:q2",
          },
        ],
      });
      expect(batch1.ok).toBe(true);
      expect(batch1.records).toHaveLength(2);
      expect(batch1.records[0]?.parentKey).toBe(`card:agent-1:card-multi:${openedAt}`);
      expect(batch1.records[0]?.questionTitle).toBe("Auto format on save?");
      expect(batch1.records[0]?.chosenAnswer).toBe("A. Always");

      // Whole-batch conflict rollback: if Q2 conflicts, Q1 MUST NOT mutate
      nowMs += 1000;
      const batchConflict = await store.setFeedbackBatch({
        agentId: "agent-1",
        cardId: "card-multi",
        openedAt,
        items: [
          { questionId: "q1", feedback: null, expectedVersion: 1, opId: "conflict-op:q1" },
          { questionId: "q2", feedback: null, expectedVersion: 0, opId: "conflict-op:q2" },
        ],
      });
      expect(batchConflict.ok).toBe(false);
      expect(batchConflict.conflict).toBe(true);
      const afterConflict = await store.listAll();
      expect(afterConflict.find((r) => r.questionId === "q1")?.feedback).toBe("skip_next_time");
      expect(afterConflict.find((r) => r.questionId === "q1")?.version).toBe(1);

      // C2: failed atomic rename on decision-feedback.json MUST NOT append ghost OFF event to WAL
      const linesBeforeFail = (await readFile(join(dir, "decision-events.jsonl"), "utf8"))
        .trim()
        .split("\n");
      await chmod(dir, 0o500);
      const failedRevoke = await store.setFeedbackBatch({
        agentId: "agent-1",
        cardId: "card-multi",
        openedAt,
        items: [{ questionId: "q1", feedback: null, expectedVersion: 1, opId: "fail-revoke:q1" }],
      });
      await chmod(dir, 0o700);
      expect(failedRevoke.ok).toBe(false);
      const linesAfterFail = (await readFile(join(dir, "decision-events.jsonl"), "utf8"))
        .trim()
        .split("\n");
      expect(linesAfterFail).toHaveLength(linesBeforeFail.length);

      // C2: deleting decision-feedback.json (missing snapshot) recovers ALL per-question fields & lastOpId uniformly from WAL
      await store.dispose();
      await rm(join(dir, "decision-feedback.json"));
      const recoveredStore = makeStore(dir, () => nowMs + 5000);
      const recovered = await recoveredStore.listAll();
      expect(recovered).toHaveLength(2);
      const recQ1 = recovered.find((r) => r.questionId === "q1");
      expect(recQ1).toMatchObject({
        parentKey: `card:agent-1:card-multi:${openedAt}`,
        questionId: "q1",
        questionIndex: 0,
        questionTitle: "Auto format on save?",
        chosenAnswer: "A. Always",
        feedback: "skip_next_time",
        version: 1,
        lastOpId: "batch-op:q1",
      });
      // Idempotent retry with recovered lastOpId succeeds without bumping version
      const idempotentRetry = await recoveredStore.setFeedbackBatch({
        agentId: "agent-1",
        cardId: "card-multi",
        openedAt,
        items: [
          {
            questionId: "q1",
            feedback: "skip_next_time",
            expectedVersion: 0,
            opId: "batch-op:q1",
          },
        ],
      });
      expect(idempotentRetry.ok).toBe(true);
      expect(idempotentRetry.results[0]?.version).toBe(1);

      // M1: overlay merges per-question versions independently without projecting onto card-level scalar
      const overlaidCard = await recoveredStore.overlayCard("agent-1", {
        cardId: "card-multi",
        createdAt: openedAt,
        status: "answered",
        questions: [
          { id: "q1", number: 1, title: "Auto format on save?", options: [], multiSelect: false, allowCustom: true },
          { id: "q2", number: 2, title: "Keep verbose log?", options: [], multiSelect: false, allowCustom: true },
        ],
        questionFeedback: {
          q1: { feedback: null, version: 5 },
          q2: { feedback: null, version: 0 },
        },
      });
      expect(overlaidCard.decisionFeedback).toBeUndefined();
      expect(overlaidCard.questionFeedback).toEqual({
        q1: { feedback: null, version: 5 },
        q2: { feedback: "skip_next_time", version: 1 },
      });
      await recoveredStore.dispose();
    } finally {
      await chmod(dir, 0o700).catch(() => {});
      await rm(dir, { recursive: true, force: true });
    }
  });
});
