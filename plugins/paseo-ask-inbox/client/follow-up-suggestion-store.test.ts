import assert from "node:assert/strict";
import test from "node:test";
import {
  acceptFollowUpIntoComposer,
  dismissFollowUpSuggestion,
  getFollowUpSuggestionState,
  markActiveFooterCard,
  hasActiveFooterCard,
  registerFollowUpSuggestionTransport,
  resetFollowUpSuggestionStoreForTests,
  retainFollowUpSuggestion,
  type FollowUpSuggestionTransport,
} from "./follow-up-suggestion-store";
import type { FollowUpSuggestionEvent } from "../shared/follow-up-suggestion";

test("multi-host isolation, stale-version rejection, optimistic dismiss, and legacy host degradation", async () => {
  resetFollowUpSuggestionStoreForTests();
  try {
    const callbacksA = new Map<string, (ev: FollowUpSuggestionEvent) => void>();
    const callbacksB = new Map<string, (ev: FollowUpSuggestionEvent) => void>();
    const dismissedOnA: Array<{ agentId: string; suggestionId: string }> = [];

    const transportA: FollowUpSuggestionTransport = {
      watch(agentId, onEvent) {
        callbacksA.set(agentId, onEvent);
        return { release: () => callbacksA.delete(agentId) };
      },
      async dismiss(agentId, suggestionId) {
        dismissedOnA.push({ agentId, suggestionId });
        return { ok: true };
      },
    };

    const transportB: FollowUpSuggestionTransport = {
      watch(agentId, onEvent, onUnavailable) {
        callbacksB.set(agentId, onEvent);
        if (agentId === "legacy-agent") onUnavailable();
        return { release: () => callbacksB.delete(agentId) };
      },
      async dismiss() {
        return { ok: true };
      },
    };

    const stopA = registerFollowUpSuggestionTransport("host-a", transportA);
    const stopB = registerFollowUpSuggestionTransport("host-b", transportB);

    const releaseA = retainFollowUpSuggestion("host-a", "same-agent-id");
    const releaseB = retainFollowUpSuggestion("host-b", "same-agent-id");
    const releaseLegacy = retainFollowUpSuggestion("host-b", "legacy-agent");

    // Same agentId on host-a and host-b must remain isolated.
    callbacksA.get("same-agent-id")?.({
      version: 2,
      suggestion: {
        id: "sug-a-2",
        question: "Host A 的升级追问是什么？",
        turnId: "turn-2",
        messageId: "msg-2",
        createdAtMs: 2_000,
      },
    });
    callbacksB.get("same-agent-id")?.({
      version: 1,
      suggestion: {
        id: "sug-b-1",
        question: "Host B 的升级追问是什么？",
        turnId: "turn-1",
        messageId: "msg-1",
        createdAtMs: 1_000,
      },
    });

    assert.equal(getFollowUpSuggestionState("host-a", "same-agent-id").suggestion?.id, "sug-a-2");
    assert.equal(getFollowUpSuggestionState("host-b", "same-agent-id").suggestion?.id, "sug-b-1");

    // Older version from host-a must be rejected.
    callbacksA.get("same-agent-id")?.({
      version: 1,
      suggestion: {
        id: "sug-a-1",
        question: "过期问题？",
        turnId: "turn-1",
        messageId: "msg-1",
        createdAtMs: 1_000,
      },
    });
    assert.equal(getFollowUpSuggestionState("host-a", "same-agent-id").suggestion?.id, "sug-a-2");

    // Optimistic dismiss hides immediately and prevents re-delivery of the same suggestionId.
    dismissFollowUpSuggestion("host-a", "same-agent-id", "sug-a-2");
    assert.equal(getFollowUpSuggestionState("host-a", "same-agent-id").suggestion, null);
    assert.deepEqual(dismissedOnA, [{ agentId: "same-agent-id", suggestionId: "sug-a-2" }]);

    callbacksA.get("same-agent-id")?.({
      version: 3,
      suggestion: {
        id: "sug-a-2",
        question: "Host A 的升级追问是什么？",
        turnId: "turn-2",
        messageId: "msg-2",
        createdAtMs: 2_000,
      },
    });
    assert.equal(getFollowUpSuggestionState("host-a", "same-agent-id").suggestion, null);

    // Legacy/unavailable host degrades cleanly to null suggestion with zero crash.
    assert.equal(getFollowUpSuggestionState("host-b", "legacy-agent").suggestion, null);

    // Shared active footer card visibility registry isolates hosts/agents and refcounts cleanly.
    assert.equal(hasActiveFooterCard("host-a", "same-agent-id"), false);
    const unmark1 = markActiveFooterCard("host-a", "same-agent-id");
    const unmark2 = markActiveFooterCard("host-a", "same-agent-id");
    assert.equal(hasActiveFooterCard("host-a", "same-agent-id"), true);
    assert.equal(hasActiveFooterCard("host-b", "same-agent-id"), false);
    unmark1();
    assert.equal(hasActiveFooterCard("host-a", "same-agent-id"), true);
    unmark2();
    assert.equal(hasActiveFooterCard("host-a", "same-agent-id"), false);

    releaseA();
    releaseB();
    releaseLegacy();
    stopA();
    stopB();
  } finally {
    resetFollowUpSuggestionStoreForTests();
  }
});

test("acceptFollowUpIntoComposer refuses non-empty raw drafts, whitespace drafts, and IME composition", () => {
  const question = "如果把校验前移到提交前，哪些人工复核可以直接省掉？";
  let currentPrompt = "";
  let focusedSelection: { start: number; end: number } | undefined;
  let dismissedId: string | null = null;

  const makeComposer = (prompt: string) => {
    currentPrompt = prompt;
    return {
      prompt,
      setPrompt(text: string) {
        currentPrompt = text;
      },
      async focus(opts?: { selection?: { start: number; end: number } }) {
        focusedSelection = opts?.selection;
      },
    };
  };

  // Whitespace-only raw prompt must NOT be overwritten.
  assert.equal(
    acceptFollowUpIntoComposer({
      composer: makeComposer(" "),
      question,
      domText: " ",
      isComposing: false,
      onDismiss: () => {
        dismissedId = "x";
      },
    }),
    "non-empty",
  );
  assert.equal(currentPrompt, " ");
  assert.equal(dismissedId, null);

  // Debounced DOM text non-empty (stageDraftText lag) must NOT be overwritten even when composer.prompt === "".
  assert.equal(
    acceptFollowUpIntoComposer({
      composer: makeComposer(""),
      question,
      domText: "刚",
      isComposing: false,
      onDismiss: () => {
        dismissedId = "x";
      },
    }),
    "non-empty",
  );
  assert.equal(currentPrompt, "");

  // Active IME composition must decline safely.
  assert.equal(
    acceptFollowUpIntoComposer({
      composer: makeComposer(""),
      question,
      domText: "",
      isComposing: true,
      onDismiss: () => {
        dismissedId = "x";
      },
    }),
    "composing",
  );
  assert.equal(currentPrompt, "");

  // Truly empty composer succeeds synchronously, sets caret at end, and fires dismiss callback.
  assert.equal(
    acceptFollowUpIntoComposer({
      composer: makeComposer(""),
      question,
      domText: "",
      isComposing: false,
      onDismiss: () => {
        dismissedId = "sug-1";
      },
    }),
    "accepted",
  );
  assert.equal(currentPrompt, question);
  assert.deepEqual(focusedSelection, { start: question.length, end: question.length });
  assert.equal(dismissedId, "sug-1");
});
