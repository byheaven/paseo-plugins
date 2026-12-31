import assert from "node:assert/strict";
import test from "node:test";
import {
  DISMISSED_CARD_METADATA_KEY,
  DISMISSED_CARDS_METADATA_KEY,
  PENDING_CARD_METADATA_KEY,
  PENDING_CARDS_METADATA_KEY,
  PENDING_CARDS_SYNC_METADATA_KEY,
  STRUCTURED_CARD_TURNS_METADATA_KEY,
  askUserAsyncOptionInputSchema,
  askUserAsyncQuestionInputSchema,
  cardMatchesReplyTurn,
  formatCardAnchorLabel,
  formatCardAnswerWithAnchor,
  isPendingCardVisible,
  isReplyOwnedByStructuredCard,
  normalizeAskUserQuestions,
  parseDismissedCardsMetadata,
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
        title: "1. 确认评估脚本绑定哪一个访问令牌条目？",
        options: [],
        multiSelect: false,
        allowCustom: true,
      },
    ],
  });

  assert.equal(formatCardAnchorLabel(c1), "共享画布路线");
  assert.equal(
    formatCardAnchorLabel(c2),
    "确认评估脚本绑定哪一个访问令牌条目？",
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

test("reconciles mixed-version downgrade writes without resurrecting dismissed cards or losing new cards", () => {
  const cardA = makeCard({ cardId: "A", createdAt: "2026-12-19T05:00:00.000Z" });
  const cardB = makeCard({ cardId: "B", createdAt: "2026-12-19T05:01:00.000Z" });
  const cardC = makeCard({ cardId: "C", createdAt: "2026-12-19T05:02:00.000Z" });

  // Downgrade step 1: old host dismissed B while leaving pendingCards=[A, B] untouched.
  const afterOldDismiss = {
    [PENDING_CARDS_METADATA_KEY]: [cardA, cardB],
    [PENDING_CARDS_SYNC_METADATA_KEY]: { mirrorCardId: "B" },
    [PENDING_CARD_METADATA_KEY]: { ...cardB, status: "dismissed" },
    [DISMISSED_CARD_METADATA_KEY]: cardB,
    "ask-inbox.history": { cardId: "B", action: "dismissed" },
  };
  assert.deepEqual(
    parsePendingCardsMetadata(afterOldDismiss).map((c) => c.cardId),
    ["A"],
  );
  assert.deepEqual(
    parseDismissedCardsMetadata(afterOldDismiss).map((c) => c.cardId),
    ["B"],
  );

  // Downgrade step 2: old host then posted C (overwriting pendingCard and clearing dismissedCard).
  const afterOldPostC = {
    [PENDING_CARDS_METADATA_KEY]: [cardA, cardB],
    [PENDING_CARDS_SYNC_METADATA_KEY]: { mirrorCardId: "B" },
    [PENDING_CARD_METADATA_KEY]: cardC,
    "ask-inbox.history": { cardId: "B", action: "dismissed" },
  };
  assert.deepEqual(
    parsePendingCardsMetadata(afterOldPostC).map((c) => c.cardId),
    ["A", "C"],
  );
  assert.deepEqual(
    parseDismissedCardsMetadata(afterOldPostC).map((c) => c.cardId),
    ["B"],
  );

  // Conflict preservation: old host replaced B with C without dismissing/answering B.
  const afterOldReplace = {
    [PENDING_CARDS_METADATA_KEY]: [cardA, cardB],
    [PENDING_CARDS_SYNC_METADATA_KEY]: { mirrorCardId: "B" },
    [PENDING_CARD_METADATA_KEY]: cardC,
  };
  assert.deepEqual(
    parsePendingCardsMetadata(afterOldReplace).map((c) => c.cardId),
    ["A", "B", "C"],
  );
});

test("normalizes legacy origin.turnId and tracks structured card turns across dismiss and archive", () => {
  const legacyRaw = {
    ...makeCard({ cardId: "legacy-1", createdAt: "2026-12-19T05:00:00.000Z" }),
    origin: { turnId: "turn-legacy-long", cursor: { epoch: "ep-1", seq: 4 } },
  };
  const parsed = parsePendingCardsMetadata({ [PENDING_CARD_METADATA_KEY]: legacyRaw });
  assert.equal(parsed[0]?.originTurnId, "turn-legacy-long");
  // Even >60s after card creation, normalized originTurnId still matches its own turn reply.
  assert.equal(
    cardMatchesReplyTurn(parsed[0]!, "turn-legacy-long", Date.parse("2026-12-19T05:05:00.000Z")),
    true,
  );

  // Dismissed cards and archived structuredCardTurns claim their own turns without blocking later turns.
  const metaAfterArchive = {
    [DISMISSED_CARDS_METADATA_KEY]: [],
    [STRUCTURED_CARD_TURNS_METADATA_KEY]: [
      { cardId: "c-arch", turnId: "turn-arch", createdAt: "2026-12-19T05:00:00.000Z" },
    ],
  };
  assert.equal(
    isReplyOwnedByStructuredCard(metaAfterArchive, "turn-arch", Date.parse("2026-12-19T05:05:00.000Z")),
    true,
  );
  assert.equal(
    isReplyOwnedByStructuredCard(metaAfterArchive, "turn-other", Date.parse("2026-12-19T05:00:10.000Z")),
    false,
  );
});

test("normalizeAskUserQuestions strips duplicate option letters and question numbers without harming normal copy", () => {
  const normalized = normalizeAskUserQuestions([
    {
      title: "1. 1. 选哪条修复路线？",
      options: [
        { label: "A. A. 全链路根修（推荐）" },
        { label: "B. 继续用现有方案" },
        { label: "ｃ、全角小写标号" },
        { label: "**D.** 粗体包裹标号" },
        { label: "（E）全角括号标号" },
        { label: "F：全角冒号标号" },
      ],
    },
    {
      title: "Q2：多选需要覆盖哪些场景？",
      multiSelect: true,
      options: [
        { label: "（推荐）A. 前置推荐后接标号" },
        { label: "B.（推荐）标号后接推荐" },
        { label: "**C. 整段粗体选项**" },
      ],
    },
    {
      title: "３. 全角数字加半角句点",
      options: [
        { label: "A/B test" },
        { label: "B-tree 索引" },
        { label: "C++ 运行时" },
        { label: "D 方案" },
        { label: "E." },
        { label: "**F.**" },
      ],
    },
    {
      title: "1.0 模式要不要默认开启？",
      options: [
        { label: "AI 助手" },
        { label: "A-B 切换" },
        { label: "C:\\Data\\demo" },
      ],
    },
  ]);

  assert.equal(normalized[0]?.title, "选哪条修复路线？");
  assert.deepEqual(
    normalized[0]?.options.map((opt) => [opt.letter, opt.label, opt.recommended]),
    [
      ["A", "全链路根修", true],
      ["B", "继续用现有方案", false],
      ["C", "全角小写标号", false],
      ["D", "粗体包裹标号", false],
      ["E", "全角括号标号", false],
      ["F", "全角冒号标号", false],
    ],
  );

  assert.equal(normalized[1]?.title, "多选需要覆盖哪些场景？");
  assert.deepEqual(
    normalized[1]?.options.map((opt) => [opt.letter, opt.label, opt.recommended]),
    [
      ["A", "前置推荐后接标号", true],
      ["B", "标号后接推荐", true],
      ["C", "**整段粗体选项**", false],
    ],
  );

  assert.equal(normalized[2]?.title, "全角数字加半角句点");
  assert.deepEqual(
    normalized[2]?.options.map((opt) => opt.label),
    ["A/B test", "B-tree 索引", "C++ 运行时", "D 方案", "E.", "**F.**"],
  );

  assert.equal(normalized[3]?.title, "1.0 模式要不要默认开启？");
  assert.deepEqual(
    normalized[3]?.options.map((opt) => opt.label),
    ["AI 助手", "A-B 切换", "C:\\Data\\demo"],
  );

  const antiTitles = normalizeAskUserQuestions([
    { title: "1.5x 倍速默认开启吗？" },
    { title: "2026 年是否升级？" },
    { title: "100% 覆盖率是否必须？" },
    { title: "Q4 目标怎么定？" },
    { title: "5." },
  ]);
  assert.deepEqual(
    antiTitles.map((q) => q.title),
    ["1.5x 倍速默认开启吗？", "2026 年是否升级？", "100% 覆盖率是否必须？", "Q4 目标怎么定？", "5."],
  );
});

test("formatCardAnchorLabel preserves version numbers and decimals while stripping matching question prefixes", () => {
  const versionCard = makeCard({
    cardId: "c-ver",
    createdAt: "2026-12-19T05:00:00.000Z",
    questions: [
      {
        id: "q-1",
        number: 1,
        title: "1.0 模式要不要默认开启？",
        options: [],
        multiSelect: false,
        allowCustom: true,
      },
    ],
  });
  const decimalCard = makeCard({
    cardId: "c-dec",
    createdAt: "2026-12-19T05:01:00.000Z",
    questions: [
      {
        id: "q-1",
        number: 1,
        title: "1.5x 倍速播放",
        options: [],
        multiSelect: false,
        allowCustom: true,
      },
    ],
  });
  assert.equal(formatCardAnchorLabel(versionCard), "1.0 模式要不要默认开启？");
  assert.equal(formatCardAnchorLabel(decimalCard), "1.5x 倍速播放");
});

test("askUserAsync input schemas remind callers not to duplicate letter or number prefixes", () => {
  assert.match(askUserAsyncOptionInputSchema.shape.label.description ?? "", /A\./);
  assert.match(askUserAsyncQuestionInputSchema.shape.title.description ?? "", /1\./);
});

test("askUserAsync input schema guidance survives JSON Schema serialization and accepts 0-8 option objects", async () => {
  const { z } = await import("zod");
  const { askUserAsyncInputSchema } = await import("./ask-card");
  const jsonSchema = z.toJSONSchema(askUserAsyncInputSchema, { target: "draft-7", io: "input" });
  const serialized = JSON.stringify(jsonSchema);
  assert.match(serialized, /not 'question'|not "question"/i);
  assert.match(serialized, /0-8 option objects/i);
  assert.match(serialized, /<=400 chars/i);

  // Round-trip through z.fromJSONSchema mirrors Paseo MCP host validation.
  const hostValidator = z.fromJSONSchema(jsonSchema);
  assert.equal(
    hostValidator.safeParse({ questions: [{ question: "Wrong key", options: ["plain string"] }] }).success,
    false,
  );
  assert.equal(
    hostValidator.safeParse({
      questions: [{ title: "Free-text question", options: [] }],
    }).success,
    true,
  );
  assert.equal(
    hostValidator.safeParse({
      questions: [{ title: "Choose rollout", options: [{ label: "Ship probes", description: "Low risk", recommended: true }] }],
    }).success,
    true,
  );
});
