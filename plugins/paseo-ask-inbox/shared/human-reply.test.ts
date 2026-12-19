import assert from "node:assert/strict";
import test from "node:test";
import { firstHumanReply } from "./human-reply";

interface PageSpec {
  readonly epoch?: string;
  readonly staleCursor?: boolean;
  readonly gap?: boolean;
  readonly error?: string | null;
  readonly hasOlder?: boolean;
  readonly hasNewer?: boolean;
  readonly startCursor?: { epoch: string; seq: number } | null;
  readonly endCursor?: { epoch: string; seq: number } | null;
  readonly entries: ReadonlyArray<{
    readonly seqStart: number;
    readonly timestamp: string;
    readonly item: {
      readonly type: string;
      readonly text?: string;
      readonly messageId?: string | null;
      readonly clientMessageId?: string | null;
    };
  }>;
}

function makePage(spec: PageSpec) {
  return {
    error: spec.error ?? null,
    epoch: spec.epoch ?? "e1",
    staleCursor: spec.staleCursor ?? false,
    gap: spec.gap ?? false,
    startCursor: spec.startCursor ?? null,
    endCursor: spec.endCursor ?? null,
    hasOlder: spec.hasOlder ?? false,
    hasNewer: spec.hasNewer ?? false,
    entries: spec.entries,
  };
}

test("cursor scan catches same-millisecond human reply and ignores machine envelopes even with clientMessageId", async () => {
  const sameTs = "2026-12-18T10:00:00.000Z";
  const reply = await firstHumanReply(
    {
      refetch: async () =>
        makePage({
          epoch: "e1",
          entries: [
            {
              seqStart: 10,
              timestamp: sameTs,
              item: { type: "assistant_message", text: "日报正文" },
            },
            {
              seqStart: 11,
              timestamp: sameTs,
              item: {
                type: "user_message",
                text: '<paseo-message kind="agent-notification" message-id="m1">done</paseo-message>',
                clientMessageId: "auto-client-id-1",
              },
            },
            {
              seqStart: 12,
              timestamp: sameTs,
              item: {
                type: "user_message",
                text: "<system-reminder>system note</system-reminder>",
                clientMessageId: "auto-client-id-2",
              },
            },
            {
              seqStart: 13,
              timestamp: sameTs,
              item: {
                type: "user_message",
                text: "同一毫秒真人回复",
                clientMessageId: "human-msg-1",
              },
            },
          ],
        }),
    },
    {
      createdAt: sameTs,
      cursor: { epoch: "e1", seq: 10 },
      anchorText: "日报正文",
    },
  );

  assert.equal(reply?.text, "同一毫秒真人回复");
  assert.equal(reply?.repliedAt, sameTs);
});

test("falls back to anchor-based tail scan if a subsequent forward page breaks continuity", async () => {
  const calls: string[] = [];
  const reply = await firstHumanReply(
    {
      refetch: async (opts) => {
        calls.push(`${opts.direction}:${opts.cursor?.seq ?? "tail"}`);
        if (opts.direction === "after" && opts.cursor?.seq === 5) {
          return makePage({
            epoch: "e1",
            hasNewer: true,
            endCursor: { epoch: "e1", seq: 6 },
            entries: [
              { seqStart: 6, timestamp: "2026-12-18T10:00:01.000Z", item: { type: "tool_call" } },
            ],
          });
        }
        if (opts.direction === "after" && opts.cursor?.seq === 6) {
          // Subsequent page reports epoch rotation / gap.
          return makePage({ epoch: "e2", gap: true, entries: [] });
        }
        return makePage({
          epoch: "e2",
          entries: [
            {
              seqStart: 1,
              // Clock skew: earlier prompt has a later timestamp than the report!
              timestamp: "2026-12-18T10:05:00.000Z",
              item: { type: "user_message", text: "旧定时提示（时间倒序）" },
            },
            {
              seqStart: 2,
              timestamp: "2026-12-18T10:00:00.000Z",
              item: { type: "assistant_message", text: "今日汇报" },
            },
            {
              seqStart: 3,
              // Same millisecond as report!
              timestamp: "2026-12-18T10:00:00.000Z",
              item: { type: "user_message", text: "已阅，再补充一条数据" },
            },
          ],
        });
      },
    },
    {
      createdAt: "2026-12-18T10:00:00.000Z",
      cursor: { epoch: "e1", seq: 5 },
      anchorText: "今日汇报",
    },
  );

  assert.deepEqual(calls, ["after:5", "after:6", "tail:tail"]);
  assert.equal(reply?.text, "已阅，再补充一条数据");
});

test("anchor scan ignores clock-skewed prompts that precede the report when no reply exists", async () => {
  const reply = await firstHumanReply(
    {
      refetch: async () =>
        makePage({
          epoch: "e1",
          entries: [
            {
              seqStart: 1,
              timestamp: "2026-12-18T10:09:00.000Z",
              item: { type: "user_message", text: "定时前触发词" },
            },
            {
              seqStart: 2,
              timestamp: "2026-12-18T10:00:00.000Z",
              item: { type: "assistant_message", text: "今日汇报" },
            },
          ],
        }),
    },
    {
      createdAt: "2026-12-18T10:00:00.000Z",
      anchorText: "今日汇报",
    },
  );
  assert.equal(reply, undefined);
});

test("throws when backward pagination hits a gap or epoch change instead of silently dropping replies", async () => {
  await assert.rejects(
    () =>
      firstHumanReply(
        {
          refetch: async (opts) => {
            if (opts.direction === "tail") {
              return makePage({
                epoch: "e1",
                hasOlder: true,
                startCursor: { epoch: "e1", seq: 50 },
                entries: [
                  { seqStart: 50, timestamp: "2026-12-18T10:02:00.000Z", item: { type: "tool_call" } },
                ],
              });
            }
            return makePage({ epoch: "e2", staleCursor: true, entries: [] });
          },
        },
        { createdAt: "2026-12-18T10:00:00.000Z" },
      ),
    /Timeline changed while scanning/,
  );
});

test("identical consecutive text questions within 60s match their own answer instead of jumping to the later duplicate", async () => {
  const qText = "❓ 待你回复\n1. 是否继续？\nA. 是\nB. 否";
  const entriesWithBothAnswered = [
    { seqStart: 1, timestamp: "2026-12-18T10:00:00.000Z", item: { type: "assistant_message", text: qText } },
    { seqStart: 2, timestamp: "2026-12-18T10:00:05.000Z", item: { type: "user_message", text: "A" } },
    { seqStart: 3, timestamp: "2026-12-18T10:00:16.000Z", item: { type: "assistant_message", text: qText } },
    { seqStart: 4, timestamp: "2026-12-18T10:00:20.000Z", item: { type: "user_message", text: "B" } },
  ];

  const firstAnswerViaFallback = await firstHumanReply(
    { refetch: async () => makePage({ epoch: "e1", entries: entriesWithBothAnswered }) },
    { createdAt: "2026-12-18T10:00:00.000Z", anchorText: qText },
  );
  assert.equal(firstAnswerViaFallback?.text, "A");

  const secondAnswerViaFallback = await firstHumanReply(
    { refetch: async () => makePage({ epoch: "e1", entries: entriesWithBothAnswered }) },
    { createdAt: "2026-12-18T10:00:16.000Z", anchorText: qText },
  );
  assert.equal(secondAnswerViaFallback?.text, "B");

  const entriesWithSecondUnanswered = entriesWithBothAnswered.slice(0, 3);
  const firstAnswerWhileSecondPending = await firstHumanReply(
    { refetch: async () => makePage({ epoch: "e1", entries: entriesWithSecondUnanswered }) },
    { createdAt: "2026-12-18T10:00:00.000Z", anchorText: qText },
  );
  assert.equal(firstAnswerWhileSecondPending?.text, "A");

  const firstAnswerViaCursor = await firstHumanReply(
    { refetch: async () => makePage({ epoch: "e1", entries: entriesWithBothAnswered }) },
    { createdAt: "2026-12-18T10:00:00.000Z", cursor: { epoch: "e1", seq: 1 }, anchorText: qText },
  );
  assert.equal(firstAnswerViaCursor?.text, "A");
});

test("firstHumanReply without cardId ignores structured card answers and matches only plain human replies", async () => {
  const createdAt = "2026-12-18T11:00:00.000Z";
  const reportText = "Daily summary report";
  const entriesWithOnlyCardAnswers = [
    { seqStart: 1, timestamp: createdAt, item: { type: "assistant_message", text: reportText } },
    {
      seqStart: 2,
      timestamp: "2026-12-18T11:00:05.000Z",
      item: {
        type: "user_message",
        text: "A. Proceed",
        clientMessageId: "ask-inbox:answer:card-1",
      },
    },
    {
      seqStart: 3,
      timestamp: "2026-12-18T11:00:08.000Z",
      item: {
        type: "user_message",
        text: "B. Defer",
        clientMessageId: "",
        messageId: "ask-inbox:answer:card-2",
      },
    },
  ];

  // Cursor scan without cardId must not match structured card answers.
  const viaCursor = await firstHumanReply(
    { refetch: async () => makePage({ epoch: "e1", entries: entriesWithOnlyCardAnswers }) },
    { createdAt, cursor: { epoch: "e1", seq: 1 }, anchorText: reportText },
  );
  assert.equal(viaCursor, undefined);

  // Anchor tail scan without cardId must not match structured card answers.
  const viaAnchor = await firstHumanReply(
    { refetch: async () => makePage({ epoch: "e1", entries: entriesWithOnlyCardAnswers }) },
    { createdAt, anchorText: reportText },
  );
  assert.equal(viaAnchor, undefined);

  // Timestamp-only scan (e.g. error recovery) without cardId must not match structured card answers.
  const viaTimestamp = await firstHumanReply(
    { refetch: async () => makePage({ epoch: "e1", entries: entriesWithOnlyCardAnswers }) },
    { createdAt },
  );
  assert.equal(viaTimestamp, undefined);

  // Calling with a specific cardId matches only that card's explicit submission.
  const matchingCard = await firstHumanReply(
    { refetch: async () => makePage({ epoch: "e1", entries: entriesWithOnlyCardAnswers }) },
    { createdAt, cursor: { epoch: "e1", seq: 1 }, cardId: "card-2" },
  );
  assert.equal(matchingCard?.text, "B. Defer");

  // A subsequent plain human message still matches report/text/error callers.
  const entriesWithPlainFollowUp = [
    ...entriesWithOnlyCardAnswers,
    {
      seqStart: 4,
      timestamp: "2026-12-18T11:00:15.000Z",
      item: {
        type: "user_message",
        text: "Looks good, keep tracking this.",
        clientMessageId: "plain-human-1",
      },
    },
  ];
  const plainReply = await firstHumanReply(
    { refetch: async () => makePage({ epoch: "e1", entries: entriesWithPlainFollowUp }) },
    { createdAt, cursor: { epoch: "e1", seq: 1 }, anchorText: reportText },
  );
  assert.equal(plainReply?.text, "Looks good, keep tracking this.");
});
