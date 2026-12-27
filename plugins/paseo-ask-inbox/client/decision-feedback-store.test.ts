import { beforeEach, describe, expect, test } from "bun:test";
import { buildDecisionFeedbackKey } from "../shared/decision-feedback";
import {
  clearHostDecisionFeedback,
  isHostDecisionFeedbackSupported,
  lookupDecisionFeedback,
  markHostDecisionFeedbackSupported,
  receiveDecisionFeedbackEvent,
  resetDecisionFeedbackStoreForTests,
  resolveEffectiveDecisionFeedback,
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
});
