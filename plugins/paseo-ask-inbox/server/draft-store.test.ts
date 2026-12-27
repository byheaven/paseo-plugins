import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { HostDraftsSnapshot } from "../shared/drafts";
import { ServerDraftStore } from "./draft-store";

test("ServerDraftStore persists drafts across restarts and broadcasts updates to subscribers", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ask-inbox-drafts-"));
  const filePath = join(dir, "drafts.json");
  let clock = 10_000;
  try {
    const store = new ServerDraftStore({
      filePath,
      serverId: "srv_host_a",
      now: () => clock,
      diskSaveDebounceMs: 10,
    });
    const pushed: HostDraftsSnapshot[] = [];
    const unsubscribe = store.subscribe((snapshot) => pushed.push(snapshot));

    const upserted = await store.upsert({
      fingerprint: "card:srv_host_a:agent-1:c1",
      agentId: "agent-1",
      workspaceId: "wks-1",
      payload: {
        kind: "question",
        answers: {
          "q-1": { letters: ["A"], customText: "补充说明", useCustom: false },
        },
        activeIndex: 1,
        holdBeforeSend: false,
      },
      updatedAt: clock,
    });
    assert.equal(upserted.ok, true);
    assert.equal(pushed.length, 1);
    assert.ok(pushed[0]?.drafts["card:srv_host_a:agent-1:c1"]);

    await store.flush();
    unsubscribe();
    await store.dispose();

    const reloaded = new ServerDraftStore({
      filePath,
      serverId: "srv_host_a",
      now: () => clock + 1_000,
    });
    const snap = await reloaded.getSnapshot();
    const record = snap.drafts["card:srv_host_a:agent-1:c1"];
    assert.ok(record);
    assert.equal(record.payload.kind, "question");
    if (record.payload.kind === "question") {
      assert.deepEqual(record.payload.answers["q-1"]?.letters, ["A"]);
      assert.equal(record.payload.answers["q-1"]?.customText, "补充说明");
      assert.equal(record.payload.activeIndex, 1);
    }
    await reloaded.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("authoritative server settlement beats client clock skew and blocks stale draft resurrection", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ask-inbox-drafts-skew-"));
  const filePath = join(dir, "drafts.json");
  let serverClock = 50_000;
  try {
    const store = new ServerDraftStore({
      filePath,
      serverId: "srv_host_a",
      now: () => serverClock,
      diskSaveDebounceMs: 10,
    });

    // Client clock is 5 seconds ahead of server clock
    await store.upsert({
      fingerprint: "card:srv_host_a:agent-1:c1",
      agentId: "agent-1",
      payload: {
        kind: "question",
        answers: { "q-1": { letters: ["B"], customText: "", useCustom: false } },
        activeIndex: 0,
        holdBeforeSend: false,
      },
      updatedAt: 55_000,
    });

    await store.deleteStructuredCard("agent-1", "c1");
    const afterSettle = await store.getSnapshot();
    assert.equal(afterSettle.drafts["card:srv_host_a:agent-1:c1"], undefined);
    assert.ok((afterSettle.deletedAt["card:srv_host_a:agent-1:c1"] ?? 0) > 55_000);

    // Delayed/offline client attempts to re-upload the old draft
    const staleRetry = await store.upsert({
      fingerprint: "card:srv_host_a:agent-1:c1",
      agentId: "agent-1",
      payload: {
        kind: "question",
        answers: { "q-1": { letters: ["B"], customText: "", useCustom: false } },
        activeIndex: 0,
        holdBeforeSend: false,
      },
      updatedAt: 55_000,
    });
    assert.equal(staleRetry.ignored, true);
    const snap = await store.getSnapshot();
    assert.equal(snap.drafts["card:srv_host_a:agent-1:c1"], undefined);
    await store.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("reconcileWithActiveFingerprints preserves drafts during grace window and prunes afterwards", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ask-inbox-drafts-reconcile-"));
  const filePath = join(dir, "drafts.json");
  let clock = 100_000;
  try {
    const store = new ServerDraftStore({
      filePath,
      serverId: "srv_host_a",
      now: () => clock,
      absentGraceMs: 60_000,
      diskSaveDebounceMs: 10,
    });

    await store.upsert({
      fingerprint: "report:srv_host_a:agent-2:123:abc",
      agentId: "agent-2",
      workspaceId: "wks-2",
      payload: {
        kind: "report",
        annotations: { "blk-1": "跟进这项" },
        generalNote: "顺便看下日志",
        editingBlockId: "blk-1",
        displayMode: "board",
      },
      updatedAt: clock,
    });

    // Briefly absent (e.g. agent running or transient refresh)
    clock += 10_000;
    await store.reconcileWithActiveFingerprints(new Set(), "srv_host_a");
    assert.ok((await store.getSnapshot()).drafts["report:srv_host_a:agent-2:123:abc"]);

    // Still within grace window
    clock += 30_000;
    await store.reconcileWithActiveFingerprints(new Set(), "srv_host_a");
    assert.ok((await store.getSnapshot()).drafts["report:srv_host_a:agent-2:123:abc"]);

    // Exceeds grace window -> pruned with tombstone
    clock += 35_000;
    await store.reconcileWithActiveFingerprints(new Set(), "srv_host_a");
    const snap = await store.getSnapshot();
    assert.equal(snap.drafts["report:srv_host_a:agent-2:123:abc"], undefined);
    assert.ok((snap.deletedAt["report:srv_host_a:agent-2:123:abc"] ?? 0) > 100_000);

    // Permission & workspace deletion clean up matching drafts immediately
    await store.upsert({
      fingerprint: "perm:srv_host_a:agent-3:req-9",
      agentId: "agent-3",
      workspaceId: "wks-3",
      payload: { kind: "permission", denyReason: "不要删分支" },
      updatedAt: clock,
    });
    await store.upsert({
      fingerprint: "err:srv_host_a:agent-4:2026:xyz",
      agentId: "agent-4",
      workspaceId: "wks-3",
      payload: { kind: "error", followUp: "先看堆栈" },
      updatedAt: clock,
    });
    await store.deleteForPermission("agent-3", "req-9");
    assert.equal((await store.getSnapshot()).drafts["perm:srv_host_a:agent-3:req-9"], undefined);
    assert.ok((await store.getSnapshot()).drafts["err:srv_host_a:agent-4:2026:xyz"]);

    await store.deleteForWorkspace("wks-3");
    assert.equal((await store.getSnapshot()).drafts["err:srv_host_a:agent-4:2026:xyz"], undefined);
    await store.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("AI-6a: single unknown draft entry preserves other drafts/tombstones and failed write retries on dispose", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ask-inbox-drafts-resilience-"));
  const filePath = join(dir, "drafts.json");
  const clock = 50_000;
  try {
    await writeFile(
      filePath,
      JSON.stringify({
        version: 1,
        drafts: {
          "card:srv_host_a:agent-1:good": {
            fingerprint: "card:srv_host_a:agent-1:good",
            serverId: "srv_host_a",
            agentId: "agent-1",
            workspaceId: "wks-1",
            payload: { kind: "error", followUp: "保留这份草稿" },
            updatedAt: clock - 1_000,
          },
          "card:srv_host_a:agent-2:future": {
            fingerprint: "card:srv_host_a:agent-2:future",
            serverId: "srv_host_a",
            agentId: "agent-2",
            workspaceId: "wks-2",
            payload: { kind: "future-v2-kind", opaque: true },
            updatedAt: clock - 500,
          },
        },
        deletedAt: {
          "card:srv_host_a:agent-old:deleted": clock - 2_000,
        },
      }),
      "utf8",
    );
    const loaded = new ServerDraftStore({ filePath, serverId: "srv_host_a", now: () => clock });
    const snap = await loaded.getSnapshot();
    assert.ok(snap.drafts["card:srv_host_a:agent-1:good"]);
    assert.equal(snap.deletedAt["card:srv_host_a:agent-old:deleted"], clock - 2_000);
    await loaded.dispose();

    // Failed write must preserve diskDirty so subsequent flush/dispose persists after blocker clears.
    const blocker = join(dir, "blocked-dir");
    await writeFile(blocker, "not-a-dir", "utf8");
    const blockedPath = join(blocker, "drafts.json");
    const retryStore = new ServerDraftStore({
      filePath: blockedPath,
      serverId: "srv_host_a",
      now: () => clock,
      diskSaveDebounceMs: 5,
    });
    await assert.rejects(retryStore.getSnapshot(), { code: "ENOTDIR" });
    await rm(blocker);
    await retryStore.getSnapshot();
    await writeFile(blocker, "not-a-dir");
    await retryStore.upsert({
      fingerprint: "card:srv_host_a:agent-retry:c1",
      agentId: "agent-retry",
      workspaceId: "wks-r",
      payload: { kind: "error", followUp: "待落盘" },
      updatedAt: clock,
    });
    await retryStore.flush();
    await rm(blocker);
    await retryStore.dispose();
    const afterRetry = new ServerDraftStore({ filePath: blockedPath, serverId: "srv_host_a", now: () => clock });
    assert.ok((await afterRetry.getSnapshot()).drafts["card:srv_host_a:agent-retry:c1"]);
    await afterRetry.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("shutdown drains cold draft edits and settlement tombstones before replacement", async () => {
  const dir = await mkdtemp(join(tmpdir(), "draft-drain-"));
  const open = () => new ServerDraftStore({ filePath: join(dir, "drafts.json"), serverId: "a", now: () => 500 });
  const draft = { agentId: "one", fingerprint: "card:a:one:c", payload: { kind: "error" as const, followUp: "save" }, updatedAt: 400 };
  try {
    const seed = open();
    await seed.upsert(draft);
    await seed.dispose();
    const store = open();
    const settled = store.deleteStructuredCard("one", "c");
    const edit = store.upsert({ ...draft, agentId: "two", fingerprint: "card:a:two:c" });
    await store.dispose();

    const replacement = open();
    assert.deepEqual(Object.keys((await replacement.getSnapshot()).drafts), ["card:a:two:c"]);
    assert.equal((await replacement.upsert(draft)).ignored, true);
    assert.equal((await edit).ok, true);
    await settled;
    await replacement.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
