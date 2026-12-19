import assert from "node:assert/strict";
import test from "node:test";
import {
  deleteLocalDraft,
  flushDraft,
  getDraftPayload,
  getInboxViewState,
  hasVisibleDraft,
  mergeRemoteDraftsSnapshot,
  registerHostDraftTransport,
  resetDraftStoreForTests,
  setInboxViewState,
  upsertLocalDraft,
  type WebDraftStorageAdapter,
} from "./draft-store";

function makeMemoryWebAdapter(initialRaw: string | null = null): {
  adapter: WebDraftStorageAdapter;
  getRaw: () => string | null;
} {
  let raw = initialRaw;
  return {
    adapter: {
      isWeb: () => true,
      readRaw: () => raw,
      writeRaw: (next) => {
        raw = next;
      },
      registerLifecycle: () => () => {},
    },
    getRaw: () => raw,
  };
}

test("persists question/report/permission/error drafts and InboxViewState cleanly and clears on delete or empty", () => {
  let clock = 10_000;
  const mem = makeMemoryWebAdapter();
  resetDraftStoreForTests({
    now: () => clock,
    webAdapter: mem.adapter,
  });

  const cardFp = "card:srv_host_a:agent-1:c1";
  upsertLocalDraft({
    fingerprint: cardFp,
    serverId: "srv_host_a",
    agentId: "agent-1",
    payload: {
      kind: "question",
      answers: { "q-1": { letters: ["A"], customText: "先做方案 A", useCustom: false } },
      activeIndex: 1,
      holdBeforeSend: false,
    },
    immediate: true,
  });

  setInboxViewState({ selectedFingerprint: cardFp, groupMode: "host" });

  assert.equal(hasVisibleDraft(cardFp), true);
  assert.equal(getInboxViewState().selectedFingerprint, cardFp);
  assert.equal(getInboxViewState().groupMode, "host");
  assert.ok(mem.getRaw());

  // Simulate app reload reading back from persisted web storage (including stale legacy paneMode)
  const persistedObj = JSON.parse(mem.getRaw()!) as { viewState: Record<string, unknown> };
  persistedObj.viewState.paneMode = "split";
  const memReload = makeMemoryWebAdapter(JSON.stringify(persistedObj));
  resetDraftStoreForTests({
    now: () => clock + 500,
    webAdapter: memReload.adapter,
  });

  const restored = getDraftPayload(cardFp, "question");
  assert.ok(restored);
  assert.deepEqual(restored.answers["q-1"]?.letters, ["A"]);
  assert.equal(restored.answers["q-1"]?.customText, "先做方案 A");
  assert.equal(restored.activeIndex, 1);
  assert.equal(getInboxViewState().selectedFingerprint, cardFp);
  assert.equal(getInboxViewState().groupMode, "host");
  assert.equal("paneMode" in getInboxViewState(), false);

  // Clearing text & options auto-deletes empty draft
  upsertLocalDraft({
    fingerprint: cardFp,
    serverId: "srv_host_a",
    agentId: "agent-1",
    payload: {
      kind: "question",
      answers: {},
      activeIndex: 0,
      holdBeforeSend: false,
    },
    immediate: true,
  });
  assert.equal(hasVisibleDraft(cardFp), false);
  assert.equal(getDraftPayload(cardFp, "question"), null);
});

test("cross-device remote merge protects active local typing, applies remote tombstones, and uploads offline edits", () => {
  let clock = 20_000;
  resetDraftStoreForTests({
    now: () => clock,
    webAdapter: makeMemoryWebAdapter().adapter,
  });

  const sentUpserts: Array<{ fingerprint: string; text?: string }> = [];
  const sentDeletes: string[] = [];
  const unregister = registerHostDraftTransport("srv_host_a", {
    upsertDraft: async (input) => {
      sentUpserts.push({
        fingerprint: input.fingerprint,
        text: input.payload.kind === "error" ? input.payload.followUp : undefined,
      });
      return { ok: true, updatedAt: input.updatedAt };
    },
    deleteDraft: async (input) => {
      sentDeletes.push(input.fingerprint);
      return { ok: true, deletedAt: input.deletedAt ?? clock };
    },
  });

  // 1. Offline/local edit already stored locally without pending debounce timer
  upsertLocalDraft({
    fingerprint: "err:srv_host_a:a-offline:1",
    serverId: "srv_host_a",
    agentId: "a-offline",
    payload: { kind: "error", followUp: "离线写的指示" },
    skipRemoteSync: true,
  });

  // 2. Active typing in progress (pending remote upsert timer)
  clock += 1_000;
  upsertLocalDraft({
    fingerprint: "err:srv_host_a:a-typing:1",
    serverId: "srv_host_a",
    agentId: "a-typing",
    payload: { kind: "error", followUp: "正在打字的新内容" },
    immediate: false,
  });

  // 3. Another item that will be settled remotely on another device
  upsertLocalDraft({
    fingerprint: "perm:srv_host_a:a-settled:req1",
    serverId: "srv_host_a",
    agentId: "a-settled",
    payload: { kind: "permission", denyReason: "旧拒绝原因" },
    skipRemoteSync: true,
  });

  // Remote host pushes snapshot: older draft for a-typing, tombstone for a-settled, new draft from iPhone
  mergeRemoteDraftsSnapshot({
    serverId: "srv_host_a",
    revision: 3,
    generatedAtMs: clock + 500,
    drafts: {
      "err:srv_host_a:a-typing:1": {
        fingerprint: "err:srv_host_a:a-typing:1",
        serverId: "srv_host_a",
        agentId: "a-typing",
        payload: { kind: "error", followUp: "远端旧版本" },
        updatedAt: clock - 500,
      },
      "report:srv_host_a:a-iphone:99": {
        fingerprint: "report:srv_host_a:a-iphone:99",
        serverId: "srv_host_a",
        agentId: "a-iphone",
        payload: {
          kind: "report",
          annotations: { "b-2": "手机上写的批注" },
          generalNote: "",
          editingBlockId: null,
          displayMode: "board",
        },
        updatedAt: clock + 200,
      },
    },
    deletedAt: {
      "perm:srv_host_a:a-settled:req1": clock + 300,
    },
  });

  // Active typing protected from stale remote snapshot
  assert.equal(getDraftPayload("err:srv_host_a:a-typing:1", "error")?.followUp, "正在打字的新内容");
  // Settled draft cleared by remote tombstone
  assert.equal(getDraftPayload("perm:srv_host_a:a-settled:req1", "permission"), null);
  // iPhone draft synced into desktop store
  assert.equal(
    getDraftPayload("report:srv_host_a:a-iphone:99", "report")?.annotations["b-2"],
    "手机上写的批注",
  );
  // Offline draft automatically pushed up on snapshot merge
  assert.ok(sentUpserts.some((u) => u.fingerprint === "err:srv_host_a:a-offline:1"));

  // Flushing typing sends immediately, deleting sends remote delete
  flushDraft("err:srv_host_a:a-typing:1");
  assert.ok(sentUpserts.some((u) => u.fingerprint === "err:srv_host_a:a-typing:1"));

  deleteLocalDraft("report:srv_host_a:a-iphone:99", { serverId: "srv_host_a" });
  assert.ok(sentDeletes.includes("report:srv_host_a:a-iphone:99"));
  assert.equal(getDraftPayload("report:srv_host_a:a-iphone:99", "report"), null);

  unregister();
});
