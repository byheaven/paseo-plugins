import assert from "node:assert/strict";
import test from "node:test";
import { parseReplyQuestions } from "./question-parser";

const list = "1. 选择兼容策略\nA. 维持现状（推荐）\nB. 开启检查\nC. 观察\nD. 回退";
const marker = "❓ 待你回复";

test("recommendations, reply hints and examples cannot opt a list into the inbox", () => {
  for (const text of [
    list, list.replace("（推荐）", ""), "Review\nA. First (recommended)\nB. Second",
    list + "\n回答示例", list + "\n> " + marker, list + "\n```\n" + marker + "\n```",
    list + "\nFor example " + marker,
  ]) {
    assert.equal(parseReplyQuestions(text), null, text);
  }
});

test("an explicit marker supports numbered options and a free response", () => {
  const choice = parseReplyQuestions(list + "\n\n" + marker + "\n确认策略。");
  assert.equal(choice?.questions[0]?.options.length, 4);
  assert.equal(choice?.questions[0]?.options[0]?.recommended, true);
  assert.equal(choice?.replyPromptSummary, "确认策略。");
  const open = parseReplyQuestions(marker + "\n请选择截止日期。");
  assert.equal(open?.questions[0]?.title, "请选择截止日期。");
  assert.deepEqual(open?.questions[0]?.options, []);
});
