import { beforeEach, describe, expect, test } from "bun:test";
import {
  buildDecisionFeedbackKey,
  buildQuestionDecisionFeedbackKey,
} from "../shared/decision-feedback";
import {
  applyLocalDecisionFeedbackRecord,
  clearHostDecisionFeedback,
  isHostDecisionFeedbackSupported,
  isHostPerQuestionFeedbackSupported,
  lookupDecisionFeedback,
  lookupQuestionDecisionFeedback,
  markHostDecisionFeedbackSupported,
  markHostPerQuestionFeedbackSupported,
  receiveDecisionFeedbackEvent,
  resetDecisionFeedbackStoreForTests,
  resolveEffectiveDecisionFeedback,
  resolveEffectiveQuestionDecisionFeedback,
  subscribeDecisionFeedback,
} from "./decision-feedback-store";

describe("client decision-feedback-store", () => {
  beforeEach(() => {
    resetDecisionFeedbackStoreForTests();
  });

  test("isolates feedback records strictly by serverId across multiple hosts", () => {
    const key = buildDecisionFeedbackKey({
      agentId: "agent-shared",
      cardId: "card-1",
      openedAt: "2026-12-20T10:00:00.000Z",
    })!;

    receiveDecisionFeedbackEvent("host-a", {
      kind: "snapshot",
      records: [
        {
          key,
          agentId: "agent-shared",
          cardId: "card-1",
          openedAt: "2026-12-20T10:00:00.000Z",
          feedback: "skip_next_time",
          version: 1,
          updatedAtMs: 1_700_000_000_000,
        },
      ],
    });
    receiveDecisionFeedbackEvent("host-b", {
      kind: "snapshot",
      records: [],
    });

    expect(isHostDecisionFeedbackSupported("host-a")).toBe(true);
    expect(isHostDecisionFeedbackSupported("host-b")).toBe(true);
    expect(isHostDecisionFeedbackSupported("host-legacy")).toBe(false);

    expect(
      lookupDecisionFeedback("host-a", {
        agentId: "agent-shared",
        cardId: "card-1",
        openedAt: "2026-12-20T10:00:00.000Z",
      })?.feedback,
    ).toBe("skip_next_time");

    expect(
      lookupDecisionFeedback("host-b", {
        agentId: "agent-shared",
        cardId: "card-1",
        openedAt: "2026-12-20T10:00:00.000Z",
      }),
    ).toBeUndefined();

    clearHostDecisionFeedback("host-a");
    expect(isHostDecisionFeedbackSupported("host-a")).toBe(false);
    expect(isHostDecisionFeedbackSupported("host-b")).toBe(true);
  });

  test("ignores stale lower-version updates and honors null tombstones over stale fallbacks", () => {
    const key = buildDecisionFeedbackKey({
      agentId: "agent-1",
      cardId: "card-1",
      openedAt: "2026-12-20T10:00:00.000Z",
    })!;
    let notifyCount = 0;
    const unsub = subscribeDecisionFeedback(() => {
      notifyCount += 1;
    });

    receiveDecisionFeedbackEvent("host-a", {
      kind: "change",
      records: [
        {
          key,
          agentId: "agent-1",
          cardId: "card-1",
          openedAt: "2026-12-20T10:00:00.000Z",
          feedback: null,
          version: 2,
          updatedAtMs: 1_700_000_200_000,
        },
      ],
    });
    expect(notifyCount).toBe(1);

    // Out-of-order version 1 ON must not overwrite version 2 OFF
    receiveDecisionFeedbackEvent("host-a", {
      kind: "change",
      records: [
        {
          key,
          agentId: "agent-1",
          cardId: "card-1",
          openedAt: "2026-12-20T10:00:00.000Z",
          feedback: "skip_next_time",
          version: 1,
          updatedAtMs: 1_700_000_100_000,
        },
      ],
    });
    expect(notifyCount).toBe(1);

    // Tombstone version 2 wins over stale card fallback version 1
    const resolved = resolveEffectiveDecisionFeedback({
      serverId: "host-a",
      agentId: "agent-1",
      cardId: "card-1",
      openedAt: "2026-12-20T10:00:00.000Z",
      fallbackFeedback: "skip_next_time",
      fallbackVersion: 1,
    });
    expect(resolved).toEqual({ feedback: null, version: 2 });

    markHostDecisionFeedbackSupported("host-a", false);
    expect(isHostDecisionFeedbackSupported("host-a")).toBe(false);
    unsub();
  });

  test("preserves newer local version when a stale snapshot arrives and rejects older epochs (M1)", () => {
    const key = buildDecisionFeedbackKey({
      agentId: "agent-1",
      cardId: "card-1",
      openedAt: "2026-12-20T10:00:00.000Z",
    })!;

    receiveDecisionFeedbackEvent(
      "host-a",
      {
        kind: "change",
        records: [
          {
            key,
            agentId: "agent-1",
            cardId: "card-1",
            openedAt: "2026-12-20T10:00:00.000Z",
            feedback: null,
            version: 2,
            updatedAtMs: 1_700_000_200_000,
          },
        ],
      },
      2,
    );

    // Slower snapshot carrying older v1 ON must NOT overwrite confirmed v2 OFF
    receiveDecisionFeedbackEvent(
      "host-a",
      {
        kind: "snapshot",
        records: [
          {
            key,
            agentId: "agent-1",
            cardId: "card-1",
            openedAt: "2026-12-20T10:00:00.000Z",
            feedback: "skip_next_time",
            version: 1,
            updatedAtMs: 1_700_000_100_000,
          },
        ],
      },
      2,
    );
    expect(
      lookupDecisionFeedback("host-a", {
        agentId: "agent-1",
        cardId: "card-1",
        openedAt: "2026-12-20T10:00:00.000Z",
      }),
    ).toMatchObject({ feedback: null, version: 2 });

    // Event from older connection epoch 1 is ignored completely
    receiveDecisionFeedbackEvent(
      "host-a",
      {
        kind: "change",
        records: [
          {
            key,
            agentId: "agent-1",
            cardId: "card-1",
            openedAt: "2026-12-20T10:00:00.000Z",
            feedback: "skip_next_time",
            version: 9,
            updatedAtMs: 1_700_000_900_000,
          },
        ],
      },
      1,
    );
    expect(
      lookupDecisionFeedback("host-a", {
        agentId: "agent-1",
        cardId: "card-1",
        openedAt: "2026-12-20T10:00:00.000Z",
      }),
    ).toMatchObject({ feedback: null, version: 2 });
  });

  test("isolates per-question capability by host and preserves locally confirmed records newer than snapshot watermark (C1/M1)", () => {
    resetDecisionFeedbackStoreForTests();
    markHostDecisionFeedbackSupported("host-legacy", true);
    markHostPerQuestionFeedbackSupported("host-new", true);
    expect(isHostDecisionFeedbackSupported("host-legacy")).toBe(true);
    expect(isHostPerQuestionFeedbackSupported("host-legacy")).toBe(false);
    expect(isHostPerQuestionFeedbackSupported("host-new")).toBe(true);

    const qKey = buildQuestionDecisionFeedbackKey({
      agentId: "agent-1",
      cardId: "card-1",
      openedAt: "2026-12-27T10:00:00.000Z",
      questionId: "q2",
    })!;
    applyLocalDecisionFeedbackRecord("host-new", {
      key: qKey,
      parentKey: "card:agent-1:card-1:2026-12-27T10:00:00.000Z",
      agentId: "agent-1",
      cardId: "card-1",
      openedAt: "2026-12-27T10:00:00.000Z",
      questionId: "q2",
      feedback: "skip_next_time",
      version: 1,
      updatedAtMs: 1_700_000_500_000,
    });

    // Slower snapshot taken BEFORE our local toggle (generatedAtMs < updatedAtMs) MUST NOT erase q2
    receiveDecisionFeedbackEvent(
      "host-new",
      {
        kind: "snapshot",
        supportsPerQuestionFeedback: true,
        generatedAtMs: 1_700_000_400_000,
        records: [],
      },
      1,
    );
    expect(
      lookupQuestionDecisionFeedback("host-new", {
        agentId: "agent-1",
        cardId: "card-1",
        openedAt: "2026-12-27T10:00:00.000Z",
        questionId: "q2",
      }),
    ).toMatchObject({ feedback: "skip_next_time", version: 1 });
    expect(
      resolveEffectiveQuestionDecisionFeedback({
        serverId: "host-new",
        agentId: "agent-1",
        cardId: "card-1",
        openedAt: "2026-12-27T10:00:00.000Z",
        questionId: "q2",
        fallbackQuestionFeedback: { q2: { feedback: null, version: 0 } },
      }),
    ).toEqual({ feedback: "skip_next_time", version: 1 });
  });
});
