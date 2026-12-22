import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_INBOX_VIEW_STATE,
  DRAFT_TTL_MS,
  deviceDraftsCacheSchema,
  hasVisibleDraftContent,
  hostDraftsSnapshotSchema,
  inboxDraftPayloadSchema,
  isDraftPayloadWithinByteLimit,
  isEmptyDraftPayload,
  pruneDraftCollections,
  questionDraftPayload,
  type InboxDraftRecord,
} from "./drafts";

test("deviceDraftsCacheSchema parses empty object cleanly for first-run Paseo device settings", () => {
  const parsed = deviceDraftsCacheSchema.parse({});
  assert.deepEqual(parsed.drafts, {});
  assert.deepEqual(parsed.deletedAt, {});
  assert.deepEqual(parsed.viewState, DEFAULT_INBOX_VIEW_STATE);
  assert.equal("paneMode" in parsed.viewState, false);
});

test("deviceDraftsCacheSchema strips legacy paneMode cleanly when upgrading stored device settings", () => {
  const parsed = deviceDraftsCacheSchema.parse({
    drafts: {},
    deletedAt: {},
    viewState: {
      selectedFingerprint: "card:host-a:a1:c1",
      paneMode: "split",
      viewMode: "pending",
      groupMode: "host",
      typeFilter: "questions",
    },
  });
  assert.equal(parsed.viewState.selectedFingerprint, "card:host-a:a1:c1");
  assert.equal(parsed.viewState.groupMode, "host");
  assert.equal(parsed.viewState.typeFilter, "questions");
  assert.equal("paneMode" in parsed.viewState, false);
});

test("distinguishes UI-only state from visible draft badge content and empty payloads", () => {
  const emptyQuestion = {
    kind: "question" as const,
    answers: {},
    activeIndex: 0,
    holdBeforeSend: false,
  };
  assert.equal(isEmptyDraftPayload(emptyQuestion), true);
  assert.equal(hasVisibleDraftContent(emptyQuestion), false);

  const navigatedOnlyQuestion = {
    kind: "question" as const,
    answers: {},
    activeIndex: 2,
    holdBeforeSend: false,
  };
  assert.equal(isEmptyDraftPayload(navigatedOnlyQuestion), false);
  assert.equal(hasVisibleDraftContent(navigatedOnlyQuestion), false);

  const skippedQuestion = {
    kind: "question" as const,
    answers: {
      "q-1": { letters: [], customText: "", useCustom: false, skipped: true },
    },
    activeIndex: 1,
    holdBeforeSend: false,
  };
  assert.equal(isEmptyDraftPayload(skippedQuestion), false);
  assert.equal(hasVisibleDraftContent(skippedQuestion), true);

  const rawModeOnlyReport = {
    kind: "report" as const,
    annotations: {},
    generalNote: "",
    editingBlockId: null,
    displayMode: "raw" as const,
  };
  assert.equal(isEmptyDraftPayload(rawModeOnlyReport), false);
  assert.equal(hasVisibleDraftContent(rawModeOnlyReport), false);

  const annotatedReport = {
    kind: "report" as const,
    annotations: { "b-1": "请展开说明这一段" },
    generalNote: "",
    editingBlockId: "b-1",
    displayMode: "board" as const,
  };
  assert.equal(hasVisibleDraftContent(annotatedReport), true);
});

test("question drafts saved with, or without, the old send-mode field are restored intact", () => {
  const answers = { "q-1": { letters: ["A"], customText: "after release", useCustom: false } };
  for (const field of [{ holdBeforeSend: true }, { holdBeforeSend: false }, {}]) {
    const record = {
      fingerprint: "card:h:a:c", serverId: "h", agentId: "a", updatedAt: 1,
      payload: { kind: "question", answers, activeIndex: 1, ...field },
    };
    const drafts = { [record.fingerprint]: record };
    for (const restored of [
      deviceDraftsCacheSchema.parse({ drafts }),
      hostDraftsSnapshotSchema.parse({ serverId: "h", revision: 1, generatedAtMs: 1, drafts, deletedAt: {} }),
    ]) {
      const { payload } = restored.drafts[record.fingerprint]!;
      assert.ok(payload.kind === "question");
      assert.deepEqual(payload.answers, answers);
      assert.equal(payload.activeIndex, 1);
      assert.equal(isEmptyDraftPayload(payload), false);
    }
  }
});

test("an answered draft tells older installations to hold, and a cleared one is removed", () => {
  const selection = { letters: ["A"], customText: "", useCustom: false };
  const answered = questionDraftPayload({ "q-1": selection }, 0);
  assert.deepEqual(inboxDraftPayloadSchema.parse(answered), answered);
  assert.equal(answered.holdBeforeSend, true);
  const cleared = questionDraftPayload({ "q-1": { ...selection, letters: [] } }, 0);
  assert.equal(isEmptyDraftPayload(cleared), true);
});

test("pruneDraftCollections enforces TTL, LRU entry cap, and tombstone precedence", () => {
  const nowMs = 1_000_000_000;
  const makeRec = (fp: string, updatedAt: number): InboxDraftRecord => ({
    fingerprint: fp,
    serverId: "srv_host_a",
    agentId: "a1",
    payload: { kind: "error", followUp: `note ${fp}` },
    updatedAt,
  });

  const drafts = new Map<string, InboxDraftRecord>([
    ["expired", makeRec("expired", nowMs - DRAFT_TTL_MS - 1)],
    ["tombstoned", makeRec("tombstoned", nowMs - 5_000)],
    ["oldest", makeRec("oldest", nowMs - 4_000)],
    ["middle", makeRec("middle", nowMs - 3_000)],
    ["newest", makeRec("newest", nowMs - 1_000)],
  ]);
  const deletedAt = new Map<string, number>([
    ["tombstoned", nowMs - 4_000],
    ["old-tombstone", nowMs - DRAFT_TTL_MS - 10],
  ]);

  const changed = pruneDraftCollections({
    drafts,
    deletedAt,
    nowMs,
    maxEntries: 2,
    maxTombstones: 1,
  });

  assert.equal(changed, true);
  assert.deepEqual(Array.from(drafts.keys()).sort(), ["middle", "newest"]);
  assert.deepEqual(Array.from(deletedAt.keys()), ["tombstoned"]);
});

test("isDraftPayloadWithinByteLimit rejects oversized drafts above 16KB", () => {
  assert.equal(
    isDraftPayloadWithinByteLimit({ kind: "permission", denyReason: "只读检查无需改文件" }),
    true,
  );
  assert.equal(
    isDraftPayloadWithinByteLimit({ kind: "permission", denyReason: "中".repeat(6_000) }),
    false,
  );
});
