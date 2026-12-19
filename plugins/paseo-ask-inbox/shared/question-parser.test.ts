import assert from "node:assert/strict";
import test from "node:test";
import { formatAnswerText, parseReplyQuestions } from "./question-parser";
import type { ParsedQuestion } from "./types";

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

test("formatAnswerText deduplicates legacy persisted option and question prefixes without damaging anti-cases", () => {
  const legacySingle: ParsedQuestion[] = [
    {
      id: "q-1",
      number: 1,
      title: "1. 选择处理方式",
      multiSelect: false,
      allowCustom: true,
      options: [
        { letter: "A", label: "A. A. 先备份再迁移", recommended: true },
        { letter: "B", label: "B. 继续用现有方案", recommended: false },
        { letter: "C", label: "Ｃ、全角标号选项", recommended: false },
        { letter: "D", label: "**D.** 粗体标号选项", recommended: false },
      ],
    },
  ];

  assert.equal(
    formatAnswerText(
      legacySingle,
      { "q-1": { letters: ["B"], customText: "", useCustom: false } },
      { includeOptionLabels: true },
    ),
    "B. 继续用现有方案",
  );
  assert.equal(
    formatAnswerText(
      legacySingle,
      { "q-1": { letters: ["A"], customText: "", useCustom: false } },
      { includeOptionLabels: true },
    ),
    "A. 先备份再迁移",
  );
  assert.equal(
    formatAnswerText(
      legacySingle,
      { "q-1": { letters: ["C", "D"], customText: "", useCustom: false } },
      { includeOptionLabels: true },
    ),
    "C. 全角标号选项 + D. 粗体标号选项",
  );

  const legacyMulti: ParsedQuestion[] = [
    {
      id: "q-1",
      number: 1,
      title: "1. 第一题",
      multiSelect: true,
      allowCustom: true,
      options: [
        { letter: "A", label: "A/B test", recommended: false },
        { letter: "B", label: "B. 继续用现有方案", recommended: true },
      ],
    },
    {
      id: "q-2",
      number: 2,
      title: "2. 开放补充",
      multiSelect: false,
      allowCustom: true,
      options: [],
    },
    {
      id: "q-3",
      number: 3,
      title: "3. 版本确认",
      multiSelect: false,
      allowCustom: true,
      options: [
        { letter: "A", label: "AI 助手", recommended: false },
        { letter: "B", label: "B.", recommended: false },
      ],
    },
  ];

  assert.equal(
    formatAnswerText(
      legacyMulti,
      {
        "q-1": { letters: ["A", "B"], customText: "", useCustom: false },
        "q-2": { letters: [], customText: "1、3、5", useCustom: true },
        "q-3": { letters: ["A"], customText: "", useCustom: false },
      },
      { includeOptionLabels: true },
    ),
    "1. A. A/B test + B. 继续用现有方案\n2. 1、3、5\n3. A. AI 助手",
  );

  // User-typed custom answers on Q1 must stay verbatim (never stripped even when starting with "1、" or "1. ").
  assert.equal(
    formatAnswerText(
      legacyMulti,
      {
        "q-1": { letters: [], customText: "1、3、5", useCustom: true },
        "q-2": { letters: [], customText: "2.0 模式", useCustom: true },
        "q-3": { letters: ["B"], customText: "", useCustom: false },
      },
      { includeOptionLabels: true },
    ),
    "1. 1、3、5\n2. 2.0 模式\n3. B. B.",
  );

  // Coordinated Chinese option copy ("A、B 两组都保留") must remain intact.
  assert.equal(
    formatAnswerText(
      [
        {
          id: "q-coord",
          number: 1,
          title: "保留策略",
          multiSelect: false,
          allowCustom: true,
          options: [{ letter: "A", label: "A、B 两组都保留", recommended: false }],
        },
      ],
      { "q-coord": { letters: ["A"], customText: "", useCustom: false } },
      { includeOptionLabels: true },
    ),
    "A. A、B 两组都保留",
  );
});

test("parseReplyQuestions deduplicates repeated prefixes inside marked plain-text questions", () => {
  const duplicated =
    "1. 1. 选哪条路线？\nA. A. 全链路根修（推荐）\nB. B. 局部兜底\n\n" +
    marker +
    "\n确认路线。";
  const parsed = parseReplyQuestions(duplicated);
  assert.equal(parsed?.questions[0]?.title, "选哪条路线？");
  assert.equal(parsed?.questions[0]?.options[0]?.label, "全链路根修（推荐）");
  assert.equal(parsed?.questions[0]?.options[1]?.label, "局部兜底");
});
