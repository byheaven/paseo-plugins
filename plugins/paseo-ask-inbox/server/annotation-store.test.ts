import assert from "node:assert/strict";
import { chmod, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { AnnotationOps, ChatAnnotationEntry } from "../shared/chat-annotation-record";
import { ServerAnnotationStore } from "./annotation-store";

const NOW = 1_800_000_000_000;

function note(overrides: Partial<ChatAnnotationEntry> = {}): ChatAnnotationEntry {
  return {
    id: "note-1",
    serverId: "srv-1",
    agentId: "agent-1",
    messageKey: "msg:m-1",
    messageOrder: 1,
    blockId: "cblk-0-a",
    blockIndex: 0,
    blockKind: "paragraph",
    quoteText: "Paragraph",
    fullBlockQuoteText: "Paragraph",
    isPartialQuote: false,
    note: "Note",
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

async function withDirectory(run: (directory: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "ask-inbox-annotation-store-"));
  try {
    await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function entriesOf(store: ServerAnnotationStore, agentId = "agent-1") {
  const event = await store.snapshot(agentId);
  assert.equal(event.kind, "snapshot");
  return event.kind === "snapshot" ? event.entries : [];
}

test("a sent note stays sent and immutable when a late edit or second write arrives for the same id", async () => {
  await withDirectory(async (directory) => {
    const store = new ServerAnnotationStore({ directory, now: () => NOW });
    const sent = note({ id: "sent-1", sentAt: NOW + 1, updatedAt: NOW + 1 });
    await store.apply("agent-1", { upserts: [sent], deletes: [] });
    await store.apply("agent-1", {
      upserts: [
        note({ id: "sent-1", note: "Late draft", updatedAt: NOW + 500 }),
        note({ id: "sent-1", note: "Mutated sent", sentAt: NOW + 600, updatedAt: NOW + 600 }),
      ],
      deletes: [],
    });
    assert.deepEqual(await entriesOf(store), [sent]);
  });
});

test("out-of-order upserts and deletes converge to the exact same state regardless of arrival order", async () => {
  const ops: AnnotationOps[] = [
    { upserts: [note({ id: "draft-1", note: "v1", updatedAt: NOW + 10 })], deletes: [] },
    { upserts: [], deletes: [{ id: "draft-1", deletedAt: NOW + 20 }] },
    { upserts: [note({ id: "draft-1", note: "v2", updatedAt: NOW + 30 })], deletes: [] },
    {
      upserts: [note({ id: "sent-a", note: "v1", sentAt: NOW + 21, updatedAt: NOW + 21 })],
      deletes: [{ id: "draft-1", deletedAt: NOW + 10 }],
    },
  ];
  await withDirectory(async (dirForward) => {
    await withDirectory(async (dirReverse) => {
      const forward = new ServerAnnotationStore({ directory: dirForward, now: () => NOW });
      const reverse = new ServerAnnotationStore({ directory: dirReverse, now: () => NOW });
      for (const op of ops) await forward.apply("agent-1", op);
      for (const op of [...ops].reverse()) await reverse.apply("agent-1", op);
      const a = (await entriesOf(forward)).sort((x, y) => x.id.localeCompare(y.id));
      const b = (await entriesOf(reverse)).sort((x, y) => x.id.localeCompare(y.id));
      assert.deepEqual(a, b);
      assert.deepEqual(
        a.map((e) => [e.id, e.note, e.sentAt !== undefined]),
        [
          ["draft-1", "v2", false],
          ["sent-a", "v1", true],
        ],
      );
    });
  });
});

test("a removed note never resurrects, even after 30+ days and unrelated writes", async () => {
  await withDirectory(async (directory) => {
    let clock = NOW;
    const store = new ServerAnnotationStore({ directory, now: () => clock });
    await store.apply("agent-1", { upserts: [note()], deletes: [] });
    await store.apply("agent-1", {
      upserts: [],
      deletes: [{ id: "note-1", deletedAt: NOW + 10 }],
    });

    clock = NOW + 45 * 24 * 60 * 60 * 1000;
    await store.apply("agent-1", {
      upserts: [note({ id: "note-other", updatedAt: clock })],
      deletes: [],
    });

    const restarted = new ServerAnnotationStore({ directory, now: () => clock });
    const res = await restarted.apply("agent-1", { upserts: [note()], deletes: [] });
    assert.deepEqual(res.deletes, [{ id: "note-1", deletedAt: NOW + 10 }]);
    assert.deepEqual((await entriesOf(restarted)).map((e) => e.id), ["note-other"]);
  });
});

test("apply returns authoritative state when a stale upsert is rejected by a tombstone", async () => {
  await withDirectory(async (directory) => {
    const store = new ServerAnnotationStore({ directory, now: () => NOW });
    await store.apply("agent-1", {
      upserts: [],
      deletes: [{ id: "note-1", deletedAt: NOW + 20 }],
    });
    const res = await store.apply("agent-1", {
      upserts: [note({ id: "note-1", updatedAt: NOW + 15 })],
      deletes: [],
    });
    assert.equal(res.ok, true);
    assert.deepEqual(res.upserts, []);
    assert.deepEqual(res.deletes, [{ id: "note-1", deletedAt: NOW + 20 }]);
  });
});

test("normalizes mismatched serverId to the owning host on write and read", async () => {
  await withDirectory(async (directory) => {
    const store = new ServerAnnotationStore({
      directory,
      now: () => NOW,
      getServerId: () => "srv-host-b",
    });
    const res = await store.apply("agent-1", {
      upserts: [note({ serverId: "srv-stale-a" })],
      deletes: [],
    });
    assert.equal(res.upserts[0]?.serverId, "srv-host-b");
    assert.equal((await entriesOf(store))[0]?.serverId, "srv-host-b");
  });
});

test("simultaneous changes from several devices all land", async () => {
  await withDirectory(async (directory) => {
    const store = new ServerAnnotationStore({ directory, now: () => NOW });
    await Promise.all(
      Array.from({ length: 12 }, (_, index) =>
        store.apply("agent-1", { upserts: [note({ id: `note-${index}` })], deletes: [] }),
      ),
    );
    assert.equal((await entriesOf(new ServerAnnotationStore({ directory }))).length, 12);
  });
});

test("an unreadable file is set aside, not overwritten, and new notes still save", async () => {
  await withDirectory(async (directory) => {
    await writeFile(join(directory, "agent-1.json"), "{ truncated");
    const store = new ServerAnnotationStore({ directory, now: () => NOW });
    await store.apply("agent-1", { upserts: [note()], deletes: [] });
    assert.deepEqual(await entriesOf(new ServerAnnotationStore({ directory })), [note()]);
    assert.deepEqual((await readdir(directory)).sort(), [
      "agent-1.json",
      `agent-1.json.unreadable-${NOW}`,
    ]);
  });
});

test("evicts unsubscribed idle sessions to keep in-memory cache bounded", async () => {
  await withDirectory(async (directory) => {
    const store = new ServerAnnotationStore({ directory, now: () => NOW });
    for (let i = 0; i < 80; i += 1) {
      await store.apply(`agent-${i}`, {
        upserts: [note({ id: `n-${i}`, agentId: `agent-${i}` })],
        deletes: [],
      });
    }
    assert.ok(store.cachedSessionCount <= 64);
    assert.equal((await entriesOf(store, "agent-0"))[0]?.id, "n-0");
  });
});

test("listPendingAgentIds discovers persisted pending notes on cold start and notifies on transitions", async () => {
  await withDirectory(async (directory) => {
    let changes = 0;
    const writer = new ServerAnnotationStore({
      directory,
      now: () => NOW,
      onPendingAgentsChanged: () => {
        changes += 1;
      },
    });
    await writer.apply("agent-b", {
      upserts: [note({ id: "n1", agentId: "agent-b", note: "需要跟进" })],
      deletes: [],
    });
    await writer.apply("agent-a", {
      upserts: [note({ id: "n2", agentId: "agent-a", note: "已发送", sentAt: NOW })],
      deletes: [],
    });
    assert.equal(changes, 1);

    // Cold-start instance reads the index straight from disk.
    const cold = new ServerAnnotationStore({ directory, now: () => NOW });
    assert.deepEqual(await cold.listPendingAgentIds(), ["agent-b"]);

    // Marking the note sent removes agent-b from pending agents and notifies once.
    await writer.apply("agent-b", {
      upserts: [note({ id: "n1", agentId: "agent-b", note: "需要跟进", sentAt: NOW + 1 })],
      deletes: [],
    });
    assert.equal(changes, 2);
    assert.deepEqual(await writer.listPendingAgentIds(), []);
  });
});

test("AI-4: quarantining a corrupt annotation file clears pending index error latch and concurrent apply wins over cold scan", async () => {
  await withDirectory(async (directory) => {
    await writeFile(join(directory, "bad.json"), "{ truncated");
    const store = new ServerAnnotationStore({ directory, now: () => NOW });
    await store.listPendingAgentIds();
    assert.equal(store.hasPendingIndexErrors(), true);

    // Opening/snapshotting bad.json quarantines it; host-wide pending index error must clear.
    await store.snapshot("bad");
    await store.listPendingAgentIds();
    assert.equal(store.hasPendingIndexErrors(), false);

    // Cold scan concurrent with apply() clearing pending note must not re-pin agent in pendingAgents.
    const writer = new ServerAnnotationStore({ directory, now: () => NOW });
    await writer.apply("agent-race", {
      upserts: [note({ id: "nr", agentId: "agent-race", note: "pending" })],
      deletes: [],
    });
    for (let i = 0; i < 20; i += 1) {
      await writer.apply(`sibling-${i}`, {
        upserts: [note({ id: `ns-${i}`, agentId: `sibling-${i}`, sentAt: NOW })],
        deletes: [],
      });
    }
    const cold = new ServerAnnotationStore({ directory, now: () => NOW });
    const [scanResult] = await Promise.all([
      cold.listPendingAgentIds(),
      cold.apply("agent-race", {
        upserts: [note({ id: "nr", agentId: "agent-race", note: "pending", sentAt: NOW + 1, updatedAt: NOW + 1 })],
        deletes: [],
      }),
    ]);
    assert.ok(Array.isArray(scanResult));
    assert.deepEqual(await cold.listPendingAgentIds(), []);

    // Recovering a previously unreadable session file must restore pendingAgents for archive protection.
    const recDir = join(directory, "recover-pending");
    const recSeed = new ServerAnnotationStore({ directory: recDir, getServerId: () => "srv-1", now: () => 500 });
    await recSeed.apply("agt-rec", {
      upserts: [note({ id: "n-rec", agentId: "agt-rec", note: "unsent" })],
      deletes: [],
    });
    const recFile = join(recDir, "agt-rec.json");
    await chmod(recFile, 0o000);
    const recStore = new ServerAnnotationStore({ directory: recDir, getServerId: () => "srv-1", now: () => 600 });
    try {
      assert.deepEqual(await recStore.listPendingAgentIds(), []);
      assert.equal(recStore.hasPendingIndexErrors(), true);
    } finally {
      await chmod(recFile, 0o600);
    }
    assert.equal((await recStore.snapshot("agt-rec")).entries.length, 1);
    assert.equal(recStore.hasPendingIndexErrors(), false);
    assert.deepEqual(await recStore.listPendingAgentIds(), ["agt-rec"]);
  });
});

test("shutdown drains accepted notes and a late callback cannot overwrite the replacement worker", async () => {
  await withDirectory(async (directory) => {
    const old = new ServerAnnotationStore({ directory });
    const save = (store: ServerAnnotationStore, id: string) =>
      store.apply("agent-1", { upserts: [note({ id })], deletes: [] });
    const first = save(old, "first");
    await old.dispose();
    const next = new ServerAnnotationStore({ directory });
    assert.deepEqual(await next.listPendingAgentIds(), ["agent-1"]);
    await first;
    await save(next, "second");
    const late = await save(old, "late").catch(() => null);
    const reopened = new ServerAnnotationStore({ directory });
    assert.deepEqual((await entriesOf(reopened)).map(({ id }) => id), ["first", "second"]);
    assert.equal(late, null);
  });
});
