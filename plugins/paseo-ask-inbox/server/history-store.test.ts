import { describe, expect, test } from "bun:test";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HistoryLedgerRecord } from "../shared/history";
import { ServerHistoryStore } from "./history-store";

function makeRecord(overrides: Partial<HistoryLedgerRecord>): HistoryLedgerRecord {
  return {
    id: "agent-1:card-1:answered",
    agentId: "agent-1",
    workspaceId: "ws-1",
    provider: "claude",
    kind: "structured-question",
    action: "answered",
    handledAtMs: 1_700_000_000_000,
    replyAtIso: "2026-12-14T10:00:00.000Z",
    title: "测试任务",
    projectKey: "workflow",
    projectLabel: "Workflow",
    summary: "路线选择",
    responsePreview: "A. 根治版",
    responseText: "A. 根治版",
    contextText: "背景",
    askedPromptText: "",
    questions: [
      {
        id: "q-1",
        number: 1,
        title: "选哪个？",
        multiSelect: false,
        allowCustom: true,
        options: [
          { letter: "A", label: "根治版", description: "一次收口", recommended: true },
          { letter: "B", label: "局部版", description: "仅改 UI", recommended: false },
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

describe("ServerHistoryStore", () => {
  test("persists multi-round entries on the same agent across restarts and removes reopened dismissals", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ask-inbox-history-test-"));
    const filePath = join(dir, "history.json");
    const nowMs = 1_700_000_100_000;
    try {
      const store1 = new ServerHistoryStore({
        filePath,
        serverId: "srv-test",
        hostLabel: "TestHost",
        now: () => nowMs,
        diskSaveDebounceMs: 5,
      });

      await store1.append(
        makeRecord({
          id: "agent-1:card-1:answered",
          cardId: "card-1",
          handledAtMs: nowMs - 60_000,
          responseText: "A. 根治版",
        }),
      );
      await store1.append(
        makeRecord({
          id: "agent-1:card-2:answered",
          cardId: "card-2",
          handledAtMs: nowMs - 20_000,
          responseText: "B. 局部版",
        }),
      );
      await store1.append(
        makeRecord({
          id: "agent-1:card-3:dismissed",
          cardId: "card-3",
          action: "dismissed",
          handledAtMs: nowMs - 5_000,
          responseText: "",
          responsePreview: "",
        }),
      );
      let saved = false;
      const flushing = store1.flush().then(() => { saved = true; });
      // Dispose after the writer clears its dirty flag but before the filesystem responds.
      await Promise.resolve();
      await store1.dispose();
      expect(saved).toBe(true);
      await flushing;

      const store2 = new ServerHistoryStore({
        filePath,
        serverId: "srv-test",
        hostLabel: "TestHost",
        now: () => nowMs,
      });
      const loaded = await store2.getSnapshot();
      expect(loaded.entries.map((e) => e.id)).toEqual([
        "agent-1:card-3:dismissed",
        "agent-1:card-2:answered",
        "agent-1:card-1:answered",
      ]);
      expect(loaded.entries[2]!.questions?.[0]!.options.length).toBe(2);

      const removed = await store2.removeDismissed("agent-1", "card-3");
      expect(removed.removed).toBe(1);
      const afterReopen = await store2.getSnapshot();
      expect(afterReopen.entries.map((e) => e.id)).toEqual([
        "agent-1:card-2:answered",
        "agent-1:card-1:answered",
      ]);

      // Removing a dismissed text-question by entryId/kind never deletes a newer dismissed card.
      await store2.append(
        makeRecord({
          id: "agent-1:text:dismissed:1",
          kind: "text-question",
          cardId: undefined,
          action: "dismissed",
          replyAtIso: "2026-12-14T10:05:00.000Z",
          handledAtMs: nowMs - 3_000,
        }),
      );
      await store2.append(
        makeRecord({
          id: "agent-1:card-a:dismissed",
          kind: "structured-question",
          cardId: "card-a",
          action: "dismissed",
          handledAtMs: nowMs - 1_000,
        }),
      );
      const removedText = await store2.removeDismissed("agent-1", {
        entryId: "agent-1:text:dismissed:1",
        kind: "text-question",
        replyAtIso: "2026-12-14T10:05:00.000Z",
      });
      expect(removedText.removed).toBe(1);
      const afterTextReopen = await store2.getSnapshot();
      expect(afterTextReopen.entries.map((e) => e.id)).toContain("agent-1:card-a:dismissed");
      expect(afterTextReopen.entries.map((e) => e.id)).not.toContain("agent-1:text:dismissed:1");
      await store2.dispose();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("prunes expired records and trims oversized context while preserving all questions and options", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ask-inbox-history-prune-"));
    const filePath = join(dir, "history.json");
    const nowMs = 1_700_000_000_000;
    try {
      const store = new ServerHistoryStore({
        filePath,
        serverId: "srv-test",
        hostLabel: "TestHost",
        now: () => nowMs,
        maxItems: 2,
        windowMs: 10_000,
      });

      await store.append(makeRecord({ id: "old", handledAtMs: nowMs - 20_000 }));
      await store.append(makeRecord({ id: "keep-1", handledAtMs: nowMs - 5_000 }));
      await store.append(makeRecord({ id: "keep-2", handledAtMs: nowMs - 2_000 }));
      await store.append(
        makeRecord({
          id: "keep-3",
          handledAtMs: nowMs - 1_000,
          contextText: "背".repeat(20_000),
          askedPromptText: "问".repeat(20_000),
        }),
      );

      const snapshot = await store.getSnapshot();
      expect(snapshot.entries.map((e) => e.id)).toEqual(["keep-3", "keep-2"]);
      expect(snapshot.entries[0]!.questions?.[0]!.options.length).toBe(2);
      await store.dispose();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("clamps >800-char native question titles on write and isolates corrupt entries on reload", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ask-inbox-history-overlong-"));
    const filePath = join(dir, "history.json");
    const nowMs = 1_700_000_000_000;
    try {
      const store1 = new ServerHistoryStore({
        filePath,
        serverId: "srv-test",
        hostLabel: "TestHost",
        now: () => nowMs,
      });

      await store1.append(makeRecord({ id: "agent-1:q-short:answered", handledAtMs: nowMs - 2_000 }));
      await store1.append(
        makeRecord({
          id: "agent-2:q-overlong:answered",
          kind: "native-question",
          handledAtMs: nowMs - 1_000,
          questions: [
            {
              id: "q-long",
              number: 1,
              title: "长题目".repeat(350), // 1050 chars > 800 schema limit
              options: [
                {
                  letter: "A",
                  label: "超长选项".repeat(120), // 480 chars > 320 schema limit
                  description: "描述".repeat(700), // 1400 chars > 1200 schema limit
                  recommended: true,
                },
              ],
              multiSelect: false,
              allowCustom: true,
            },
          ],
        }),
      );
      await store1.flush();
      await store1.dispose();

      // Reload from disk: both entries must survive instead of failing the entire array schema.
      const store2 = new ServerHistoryStore({
        filePath,
        serverId: "srv-test",
        hostLabel: "TestHost",
        now: () => nowMs,
      });
      const reloaded = await store2.getSnapshot();
      expect(reloaded.entries.length).toBe(2);
      const longEntry = reloaded.entries.find((e) => e.id === "agent-2:q-overlong:answered");
      expect(longEntry?.questions?.[0]?.title.length).toBeLessThanOrEqual(800);
      expect(longEntry?.questions?.[0]?.options[0]?.label.length).toBeLessThanOrEqual(320);
      await store2.dispose();

      // Inject a legacy un-clamped >800-char entry + one truly corrupt entry directly on disk.
      const { writeFile } = await import("node:fs/promises");
      await writeFile(
        filePath,
        JSON.stringify({
          version: 1,
          entries: [
            makeRecord({ id: "valid-existing", handledAtMs: nowMs - 500 }),
            makeRecord({
              id: "legacy-overlong",
              kind: "native-question",
              handledAtMs: nowMs - 400,
              questions: [
                {
                  id: "q1",
                  number: 1,
                  title: "X".repeat(900),
                  options: [],
                  multiSelect: false,
                  allowCustom: true,
                },
              ],
            }),
            { id: "broken", kind: "not-a-valid-kind", action: "bogus", handledAtMs: nowMs },
          ],
        }),
        "utf8",
      );

      const store3 = new ServerHistoryStore({
        filePath,
        serverId: "srv-test",
        hostLabel: "TestHost",
        now: () => nowMs,
      });
      const recovered = await store3.getSnapshot();
      expect(recovered.entries.map((e) => e.id)).toEqual(["legacy-overlong", "valid-existing"]);
      expect(recovered.entries[0]?.questions?.[0]?.title.length).toBe(800);
      await store3.dispose();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("deduplicates legacy persisted history.json option and question prefixes on reload without harming anti-cases", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ask-inbox-history-prefix-"));
    const filePath = join(dir, "history.json");
    const nowMs = 1_700_000_000_000;
    try {
      const { writeFile } = await import("node:fs/promises");
      await writeFile(
        filePath,
        JSON.stringify({
          version: 1,
          entries: [
            makeRecord({
              id: "agent-1:legacy-prefix:answered",
              handledAtMs: nowMs - 1_000,
              summary: "1. 旧卡题干",
              responsePreview: "B. B. 继续用旧方案",
              responseText: "B. B. 继续用旧方案",
              questions: [
                {
                  id: "q-1",
                  number: 1,
                  title: "1. 旧卡题干",
                  multiSelect: false,
                  allowCustom: true,
                  options: [
                    { letter: "A", label: "A. A. 旧卡选项一", recommended: true },
                    { letter: "B", label: "B. 继续用旧方案", recommended: false },
                  ],
                },
                {
                  id: "q-2",
                  number: 2,
                  title: "2026 年是否切换到 1.5x？",
                  multiSelect: false,
                  allowCustom: true,
                  options: [
                    { letter: "A", label: "A/B test", recommended: false },
                  ],
                },
              ],
            }),
          ],
        }),
        "utf8",
      );

      const store = new ServerHistoryStore({
        filePath,
        serverId: "srv-test",
        hostLabel: "TestHost",
        now: () => nowMs,
      });
      const snapshot = await store.getSnapshot();
      expect(snapshot.entries[0]?.summary).toBe("旧卡题干");
      expect(snapshot.entries[0]?.responsePreview).toBe("B. 继续用旧方案");
      expect(snapshot.entries[0]?.responseText).toBe("B. B. 继续用旧方案");
      expect(snapshot.entries[0]?.questions?.[0]?.title).toBe("旧卡题干");
      expect(snapshot.entries[0]?.questions?.[0]?.options.map((o) => o.label)).toEqual([
        "旧卡选项一",
        "继续用旧方案",
      ]);
      expect(snapshot.entries[0]?.questions?.[1]?.title).toBe("2026 年是否切换到 1.5x？");
      expect(snapshot.entries[0]?.questions?.[1]?.options[0]?.label).toBe("A/B test");
      await store.dispose();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a failed save is kept and lands with the next one", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ask-inbox-history-test-"));
    const blocker = join(dir, "data");
    const filePath = join(blocker, "history.json");
    const open = () => new ServerHistoryStore({ filePath, serverId: "s", hostLabel: "H", now: () => 1_700_000_100_000 });
    try {
      await writeFile(blocker, "not a directory");
      const store = open();
      await expect(store.getSnapshot()).rejects.toMatchObject({ code: "ENOTDIR" });
      await rm(blocker);
      await store.getSnapshot();
      await writeFile(blocker, "not a directory");
      await store.append(makeRecord({}));
      await store.flush();
      await rm(blocker);
      await store.flush();
      await store.dispose();
      const reloaded = open();
      expect((await reloaded.getSnapshot()).entries).toHaveLength(1);
      await reloaded.dispose();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a reopened card is gone from history even if the plugin stops right after", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ask-inbox-history-test-"));
    const filePath = join(dir, "history.json");
    const open = () => new ServerHistoryStore({ filePath, serverId: "s", hostLabel: "H", now: () => 1_700_000_100_000 });
    try {
      const store = open();
      await store.append(makeRecord({ id: "agent-1:card-1:dismissed", action: "dismissed" }));
      await store.flush();
      await store.removeDismissed("agent-1", { cardId: "card-1" });
      const reloaded = open();
      expect((await reloaded.getSnapshot()).entries).toEqual([]);
      await store.dispose();
      await reloaded.dispose();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("AI-6b: transient EACCES on history.json never wipes persisted entries on subsequent append", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ask-inbox-history-eacces-"));
    const filePath = join(dir, "history.json");
    const open = () =>
      new ServerHistoryStore({ filePath, serverId: "s", hostLabel: "H", now: () => 1_700_000_100_000 });
    try {
      const seed = open();
      await seed.append(makeRecord({ id: "agent-1:card-existing:answered" }));
      await seed.dispose();

      await chmod(filePath, 0o000);
      const store = open();
      await store.getSnapshot().catch(() => {});
      await chmod(filePath, 0o600);

      await store.append(makeRecord({ id: "agent-1:card-new:answered", handledAtMs: 1_700_000_200_000 }));
      await store.dispose();

      const verify = open();
      const ids = (await verify.getSnapshot()).entries.map((e) => e.id).sort();
      expect(ids).toEqual(["agent-1:card-existing:answered", "agent-1:card-new:answered"]);
      await verify.dispose();
    } finally {
      await chmod(filePath, 0o600).catch(() => {});
      await rm(dir, { recursive: true, force: true });
    }
  });
});

test("shutdown drains a new answer and a reopened dismissal even during cold load", async () => {
  const dir = await mkdtemp(join(tmpdir(), "history-drain-"));
  const open = () => new ServerHistoryStore({
    filePath: join(dir, "history.json"),
    now: () => 1_700_000_100_000,
    overlayFeedback: async (record) => record,
  });
  try {
    const seed = open();
    await seed.append(makeRecord({ id: "old", action: "dismissed" }));
    await seed.dispose();

    const store = open();
    const answer = store.append(makeRecord({ id: "new", cardId: "card-2" }));
    const reopen = store.removeDismissed("agent-1", "card-1");
    await store.dispose();
    expect((await open().listForAgent("agent-1")).map(({ id }) => id)).toEqual(["new"]);
    expect(await answer).toEqual({ ok: true });
    expect((await reopen).removed).toBe(1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
