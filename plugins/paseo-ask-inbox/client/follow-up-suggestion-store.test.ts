import assert from "node:assert/strict";
import test from "node:test";
import {
  acceptFollowUpIntoComposer,
  dismissFollowUpSuggestion,
  getFollowUpSuggestionState,
  registerFollowUpSuggestionTransport,
  resetFollowUpSuggestionStoreForTests,
  retainFollowUpSuggestion,
  shouldShowFollowUpSuggestion,
  spawnFollowUpTopic,
  type FollowUpSuggestionTransport,
} from "./follow-up-suggestion-store";
import type { FollowUpSuggestionEvent } from "../shared/follow-up-suggestion";

test("multi-host isolation, stale-version rejection, optimistic dismiss, spawnTopic recovery, and legacy host degradation", async () => {
  resetFollowUpSuggestionStoreForTests();
  try {
    const callbacksA = new Map<string, (ev: FollowUpSuggestionEvent) => void>();
    const callbacksB = new Map<string, (ev: FollowUpSuggestionEvent) => void>();
    const dismissedOnA: Array<{ agentId: string; suggestionId: string }> = [];
    const spawnedOnA: Array<{ agentId: string; suggestionId: string }> = [];

    const transportA: FollowUpSuggestionTransport = {
      watch(agentId, onEvent) {
        callbacksA.set(agentId, onEvent);
        return { release: () => callbacksA.delete(agentId) };
      },
      async dismiss(agentId, suggestionId) {
        dismissedOnA.push({ agentId, suggestionId });
        return { ok: true };
      },
      async spawnTopic(agentId, suggestionId) {
        spawnedOnA.push({ agentId, suggestionId });
        return { ok: true, agentId: "new-topic-1", workspaceId: "ws-flow", botId: "flow" };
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

    // Spawning a new topic on host-a succeeds and locally clears sug-a-2.
    const spawnOk = await spawnFollowUpTopic("host-a", "same-agent-id", "sug-a-2");
    assert.equal(spawnOk.ok, true);
    assert.equal(spawnOk.agentId, "new-topic-1");
    assert.deepEqual(spawnedOnA, [{ agentId: "same-agent-id", suggestionId: "sug-a-2" }]);
    assert.equal(getFollowUpSuggestionState("host-a", "same-agent-id").suggestion, null);

    // Host without spawnTopic degrades cleanly without wiping the suggestion.
    const spawnLegacy = await spawnFollowUpTopic("host-b", "same-agent-id", "sug-b-1");
    assert.equal(spawnLegacy.ok, false);
    assert.equal(getFollowUpSuggestionState("host-b", "same-agent-id").suggestion?.id, "sug-b-1");

    // Optimistic dismiss hides immediately and prevents re-delivery of the same suggestionId.
    callbacksA.get("same-agent-id")?.({
      version: 3,
      suggestion: {
        id: "sug-a-3",
        question: "新的一轮升级追问？",
        turnId: "turn-3",
        messageId: "msg-3",
        createdAtMs: 3_000,
      },
    });
    dismissFollowUpSuggestion("host-a", "same-agent-id", "sug-a-3");
    assert.equal(getFollowUpSuggestionState("host-a", "same-agent-id").suggestion, null);
    assert.deepEqual(dismissedOnA, [{ agentId: "same-agent-id", suggestionId: "sug-a-3" }]);

    callbacksA.get("same-agent-id")?.({
      version: 4,
      suggestion: {
        id: "sug-a-3",
        question: "新的一轮升级追问？",
        turnId: "turn-3",
        messageId: "msg-3",
        createdAtMs: 3_000,
      },
    });
    assert.equal(getFollowUpSuggestionState("host-a", "same-agent-id").suggestion, null);

    assert.equal(getFollowUpSuggestionState("host-b", "legacy-agent").suggestion, null);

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

test("retainedDuringActiveTurn keeps pill eligible while a decision-card answer turn runs and hides ordinary busy turns", () => {
  resetFollowUpSuggestionStoreForTests();
  try {
    const callbacks = new Map<string, (ev: FollowUpSuggestionEvent) => void>();
    const stop = registerFollowUpSuggestionTransport("host-a", {
      watch(agentId, onEvent) {
        callbacks.set(agentId, onEvent);
        return { release: () => callbacks.delete(agentId) };
      },
      async dismiss() {
        return { ok: true };
      },
    });
    const release = retainFollowUpSuggestion("host-a", "agent-1");
    const sug = {
      id: "sug-keep",
      question: "如果把并发上限收紧到 2，端到端延迟会怎么变化？",
      turnId: "turn-1",
      messageId: "msg-1",
      createdAtMs: 1_000,
    };

    // Legacy / normal event defaults retainedDuringActiveTurn to false.
    callbacks.get("agent-1")?.({ version: 1, suggestion: sug });
    const idleState = getFollowUpSuggestionState("host-a", "agent-1");
    assert.equal(idleState.retainedDuringActiveTurn, false);
    assert.equal(
      shouldShowFollowUpSuggestion({
        suggestion: idleState.suggestion,
        canSend: true,
        isBusy: true,
        retainedDuringActiveTurn: idleState.retainedDuringActiveTurn,
        hasRawComposerText: false,
        hasPendingPermissions: false,
      }),
      false,
    );

    // Card-answer running event keeps same suggestion with retainedDuringActiveTurn: true.
    callbacks.get("agent-1")?.({ version: 2, suggestion: sug, retainedDuringActiveTurn: true });
    const retainedState = getFollowUpSuggestionState("host-a", "agent-1");
    assert.equal(retainedState.suggestion?.id, "sug-keep");
    assert.equal(retainedState.retainedDuringActiveTurn, true);
    assert.equal(
      shouldShowFollowUpSuggestion({
        suggestion: retainedState.suggestion,
        canSend: true,
        isBusy: true,
        retainedDuringActiveTurn: retainedState.retainedDuringActiveTurn,
        hasRawComposerText: false,
        hasPendingPermissions: false,
      }),
      true,
    );
    // Draft text or pending permissions still suppress the pill even when retained.
    assert.equal(
      shouldShowFollowUpSuggestion({
        suggestion: retainedState.suggestion,
        canSend: true,
        isBusy: true,
        retainedDuringActiveTurn: true,
        hasRawComposerText: true,
        hasPendingPermissions: false,
      }),
      false,
    );
    assert.equal(
      shouldShowFollowUpSuggestion({
        suggestion: retainedState.suggestion,
        canSend: true,
        isBusy: true,
        retainedDuringActiveTurn: true,
        hasRawComposerText: false,
        hasPendingPermissions: true,
      }),
      false,
    );

    release();
    stop();
  } finally {
    resetFollowUpSuggestionStoreForTests();
  }
});
