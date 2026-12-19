import assert from "node:assert/strict";
import test from "node:test";
import {
  PENDING_CARD_METADATA_KEY,
  PENDING_CARDS_METADATA_KEY,
  cardMatchesReplyTurn,
  formatCardAnchorLabel,
  formatCardAnswerWithAnchor,
  isPendingCardVisible,
  parsePendingCardsMetadata,
  selectFooterActiveCard,
  type AskCardData,
} from "./ask-card";

function makeCard(overrides: Partial<AskCardData> & { cardId: string; createdAt: string }): AskCardData {
  return {
    questions: [
      {
        id: "q-1",
        number: 1,
        title: "1. 默认问题标题",
        options: [{ letter: "A", label: "选项一", recommended: true }],
        multiSelect: false,
        allowCustom: true,
      },
    ],
    status: "pending",
    ...overrides,
  };
}

test("parsePendingCardsMetadata treats pendingCards array as authoritative and falls back to legacy pendingCard only when absent", () => {
  const c1 = makeCard({ cardId: "c1", createdAt: "2026-12-19T05:00:00.000Z" });
  const c2 = makeCard({ cardId: "c2", createdAt: "2026-12-19T05:05:00.000Z" });
  const stale = makeCard({ cardId: "c-old", createdAt: "2026-12-19T04:00:00.000Z" });

  // Array present (even out of chronological order): authoritative, sorted oldest-first, never resurrects legacy key.
  assert.deepEqual(
    parsePendingCardsMetadata({
      [PENDING_CARDS_METADATA_KEY]: [c2, c1],
      [PENDING_CARD_METADATA_KEY]: stale,
    }).map((c) => c.cardId),
    ["c1", "c2"],
  );

  // Empty array stays empty without resurrecting legacy single card.
  assert.deepEqual(
    parsePendingCardsMetadata({
      [PENDING_CARDS_METADATA_KEY]: [],
      [PENDING_CARD_METADATA_KEY]: stale,
    }),
    [],
  );

  // Legacy-only metadata migrates transparently.
  assert.deepEqual(
    parsePendingCardsMetadata({
      [PENDING_CARD_METADATA_KEY]: c1,
    }).map((c) => c.cardId),
    ["c1"],
  );
});

test("isPendingCardVisible hides awaitingTurnEnd only while running or initializing", () => {
  assert.equal(isPendingCardVisible({ awaitingTurnEnd: true }, "running"), false);
  assert.equal(isPendingCardVisible({ awaitingTurnEnd: true }, "initializing"), false);
  assert.equal(isPendingCardVisible({ awaitingTurnEnd: true }, "idle"), true);
  assert.equal(isPendingCardVisible({ awaitingTurnEnd: true }, "error"), true);
  assert.equal(isPendingCardVisible({ awaitingTurnEnd: false }, "running"), true);
  assert.equal(isPendingCardVisible({}, "running"), true);
});

test("cardMatchesReplyTurn matches by originTurnId first and falls back to timestamp window", () => {
  const card = makeCard({
    cardId: "c1",
    createdAt: "2026-12-19T05:00:00.000Z",
    originTurnId: "t-1",
  });
  assert.equal(cardMatchesReplyTurn(card, "t-1", Date.parse("2026-12-19T06:00:00.000Z")), true);
  assert.equal(cardMatchesReplyTurn(card, "t-2", Date.parse("2026-12-19T05:00:05.000Z")), false);

  const legacy = makeCard({ cardId: "c2", createdAt: "2026-12-19T05:00:00.000Z" });
  assert.equal(cardMatchesReplyTurn(legacy, "t-2", Date.parse("2026-12-19T05:00:30.000Z")), true);
  assert.equal(cardMatchesReplyTurn(legacy, "t-2", Date.parse("2026-12-19T05:05:00.000Z")), false);
});

test("formatCardAnchorLabel, formatCardAnswerWithAnchor, and selectFooterActiveCard behave deterministically", () => {
  const c1 = makeCard({
    cardId: "c1",
    createdAt: "2026-12-19T05:00:00.000Z",
    summary: "共享画布路线",
  });
  const c2 = makeCard({
    cardId: "c2",
    createdAt: "2026-12-19T05:05:00.000Z",
    questions: [
      {
        id: "q-1",
        number: 1,
        title: "1. 确认 M6 零明文评估脚本绑定哪一个 Keychain 条目？",
        options: [],
        multiSelect: false,
        allowCustom: true,
      },
    ],
  });

  assert.equal(formatCardAnchorLabel(c1), "共享画布路线");
  assert.equal(
    formatCardAnchorLabel(c2),
    "确认 M6 零明文评估脚本绑定哪一个 Keychain 条目？",
  );
  assert.equal(formatCardAnswerWithAnchor(c1, "A. 同意", false), "A. 同意");
  assert.equal(
    formatCardAnswerWithAnchor(c1, "A. 同意", true),
    "> 回复提问卡：共享画布路线\n\nA. 同意",
  );

  // Defaults to newest visible card; respects explicit selection and preferredCardId.
  assert.equal(selectFooterActiveCard([c1, c2], null, null)?.cardId, "c2");
  assert.equal(selectFooterActiveCard([c1, c2], "c1", null)?.cardId, "c1");
  assert.equal(selectFooterActiveCard([c1, c2], "c1", "c2")?.cardId, "c2");
  assert.equal(selectFooterActiveCard([c1], "c2", null)?.cardId, "c1");
  assert.equal(selectFooterActiveCard([], "c1", null), null);
});
