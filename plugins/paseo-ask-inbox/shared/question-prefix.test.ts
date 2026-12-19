import assert from "node:assert/strict";
import test from "node:test";
import {
  dedupeAnswerDisplayPrefixes,
  formatLabeledOptionText,
  formatQuestionHeading,
  stripOptionLetterPrefix,
  stripQuestionNumberPrefix,
} from "./question-prefix";

test("stripOptionLetterPrefix removes matching explicit option prefixes across punctuation, width, case, and bold", () => {
  const cases: ReadonlyArray<readonly [string, string, string]> = [
    ["B. 继续用现有方案", "B", "继续用现有方案"],
    ["B. B. 继续用现有方案", "B", "继续用现有方案"],
    ["b. continue with existing plan", "B", "continue with existing plan"],
    ["Ｂ. 全角字母加半角句点", "B", "全角字母加半角句点"],
    ["Ａ．全角字母加全角句点", "A", "全角字母加全角句点"],
    ["A、顿号标号", "A", "顿号标号"],
    ["A、AI 助手", "A", "AI 助手"],
    ["A、Continue with plan", "A", "Continue with plan"],
    ["A、A. 重复顿号标号", "A", "重复顿号标号"],
    ["A. ".repeat(12) + "超长重复标号", "A", "超长重复标号"],
    ["A) 半角括号", "A", "半角括号"],
    ["A）全角括号", "A", "全角括号"],
    ["(A) 成对半角括号", "A", "成对半角括号"],
    ["（A）成对全角括号", "A", "成对全角括号"],
    ["A: 半角冒号", "A", "半角冒号"],
    ["A：全角冒号", "A", "全角冒号"],
    ["A.无空格中文", "A", "无空格中文"],
    ["**A.** 粗体标号", "A", "粗体标号"],
    ["**A. **粗体含空格", "A", "粗体含空格"],
    ["**A**. 仅字母粗体", "A", "仅字母粗体"],
    ["**A. A.** 重复粗体标号", "A", "重复粗体标号"],
    ["**A. 整段粗体文案**", "A", "**整段粗体文案**"],
    ["**(A)** 粗体括号", "A", "粗体括号"],
    ["**（A）**粗体全角括号", "A", "粗体全角括号"],
    ["A. **加粗正文**", "A", "**加粗正文**"],
  ];

  for (const [input, letter, expected] of cases) {
    assert.equal(stripOptionLetterPrefix(input, letter), expected, `${letter}: ${input}`);
  }
});

test("stripOptionLetterPrefix preserves non-prefix prose, mismatched letters, paths, and pure markers", () => {
  const preserved: ReadonlyArray<readonly [string, string]> = [
    ["A/B test", "A"],
    ["A-B", "A"],
    ["A-B 切换", "A"],
    ["A、B 两组都保留", "A"],
    ["A、B、C 三组", "A"],
    ["A、B两组", "A"],
    ["B、C 都要", "B"],
    ["AI 助手", "A"],
    ["C++", "C"],
    ["A 方案", "A"],
    ["B 计划", "B"],
    ["a.out", "A"],
    ["B.com", "B"],
    ["A.B", "A"],
    ["e.g. sample", "E"],
    ["C:\\Data\\demo", "C"],
    ["C:/Data/demo", "C"],
    ["A:B 比例", "A"],
    ["B. 另一项", "A"],
    ["(A)B", "A"],
    ["(C)2026", "C"],
    ["**a**.out", "A"],
    ["A.", "A"],
    ["A. ", "A"],
    ["A、", "A"],
    ["**A.**", "A"],
    ["**A. **", "A"],
    ["**(A)**", "A"],
  ];

  for (const [input, letter] of preserved) {
    assert.equal(stripOptionLetterPrefix(input, letter), input.trim(), `${letter}: ${input}`);
  }

  // Idempotency property: running twice produces the exact same output.
  for (const sample of [
    "B. B. 继续用",
    "**A. 方案**",
    "A/B test",
    "A.",
    "C:\\Data\\demo",
  ]) {
    const once = stripOptionLetterPrefix(sample, sample.replace(/^\*\*|\(/g, "").charAt(0));
    const twice = stripOptionLetterPrefix(once, sample.replace(/^\*\*|\(/g, "").charAt(0));
    assert.equal(twice, once, `idempotent: ${sample}`);
  }
});

test("stripQuestionNumberPrefix removes matching explicit question numbers and preserves numbers in prose", () => {
  const cases: ReadonlyArray<readonly [string, number, string]> = [
    ["1. 选择方案", 1, "选择方案"],
    ["1. 1. 选择方案", 1, "选择方案"],
    ["1、选择方案", 1, "选择方案"],
    ["Q1、2026 年计划", 1, "2026 年计划"],
    ["**1、**2026 年计划", 1, "2026 年计划"],
    ["1. ".repeat(12) + "超长重复题号", 1, "超长重复题号"],
    ["1) 选择方案", 1, "选择方案"],
    ["1）选择方案", 1, "选择方案"],
    ["(1) 选择方案", 1, "选择方案"],
    ["（1）选择方案", 1, "选择方案"],
    ["Q1. 选择方案", 1, "选择方案"],
    ["q1：选择方案", 1, "选择方案"],
    ["Q1: 2026 年计划", 1, "2026 年计划"],
    ["Q1:2026 年计划", 1, "2026 年计划"],
    ["１. 全角题号", 1, "全角题号"],
    ["１．全角句点题号", 1, "全角句点题号"],
    ["**1.** 粗体题号", 1, "粗体题号"],
    ["**Q1：**粗体 Q 题号", 1, "粗体 Q 题号"],
    ["**1. 整段粗体题干**", 1, "**整段粗体题干**"],
    ["1. 1.0 模式要不要开启？", 1, "1.0 模式要不要开启？"],
    ["1. 1.5x 倍速默认开启吗？", 1, "1.5x 倍速默认开启吗？"],
    ["1. 2026 年是否升级？", 1, "2026 年是否升级？"],
    ["1. 100% 覆盖率是否必须？", 1, "100% 覆盖率是否必须？"],
    ["10. 第十题", 10, "第十题"],
  ];

  for (const [input, num, expected] of cases) {
    assert.equal(stripQuestionNumberPrefix(input, num), expected, `${num}: ${input}`);
  }

  const preserved: ReadonlyArray<readonly [string, number | null]> = [
    ["1.5x", 1],
    ["1.0 模式", 1],
    ["1.2.3 版本", 1],
    ["１．５倍", 1],
    ["2026 年计划", 1],
    ["2026 年计划", 2026],
    ["100%", 1],
    ["100%", 100],
    ["1:1 复刻", 1],
    ["1：1 复刻", 1],
    ["1、3、5", 1],
    ["1、2 步合并吗？", 1],
    ["1、2、3 顺序对吗？", 1],
    ["Q1 目标怎么定？", 1],
    ["1 个新方案", 1],
    ["2. 第二题", 1],
    ["10. 第十题", 1],
    ["1. 无题号时保留", null],
    ["**1**.5x", 1],
    ["**1.0 模式**", 1],
    ["1.", 1],
    ["１.", 1],
    ["Q1:", 1],
    ["**1.**", 1],
  ];

  for (const [input, num] of preserved) {
    assert.equal(stripQuestionNumberPrefix(input, num), input.trim(), `${String(num)}: ${input}`);
  }
});

test("formatLabeledOptionText and formatQuestionHeading never double-prefix", () => {
  assert.equal(formatLabeledOptionText("B", "B. 继续用"), "B. 继续用");
  assert.equal(formatLabeledOptionText("A", "A/B test"), "A. A/B test");
  assert.equal(formatLabeledOptionText("A", "A、B 两组都保留"), "A. A、B 两组都保留");
  assert.equal(formatQuestionHeading("1. 选哪个？", 1), "1. 选哪个？");
  assert.equal(formatQuestionHeading("1.0 模式？", 1), "1. 1.0 模式？");
  assert.equal(formatQuestionHeading("1. 选哪个？", null), "1. 选哪个？");
});

test("dedupeAnswerDisplayPrefixes cleans legacy duplicate summaries while preserving anti-cases and custom text", () => {
  assert.equal(dedupeAnswerDisplayPrefixes("B. B. 直接全量"), "B. 直接全量");
  assert.equal(dedupeAnswerDisplayPrefixes("B. Ｂ、直接全量"), "B. 直接全量");
  assert.equal(
    dedupeAnswerDisplayPrefixes("A. A. 第一项 + B. B. 第二项"),
    "A. 第一项 + B. 第二项",
  );
  assert.equal(
    dedupeAnswerDisplayPrefixes("1. B. B. 直接全量\n2. A. A. 方案一"),
    "1. B. 直接全量\n2. A. 方案一",
  );
  assert.equal(
    dedupeAnswerDisplayPrefixes("1. B. B. 直接全量 2. A. A. 方案一"),
    "1. B. 直接全量 2. A. 方案一",
  );
  assert.equal(dedupeAnswerDisplayPrefixes("A. A/B test"), "A. A/B test");
  assert.equal(dedupeAnswerDisplayPrefixes("A. A、B 两组都保留"), "A. A、B 两组都保留");
  assert.equal(dedupeAnswerDisplayPrefixes("A. A."), "A. A.");
  assert.equal(dedupeAnswerDisplayPrefixes("1. 1、3、5"), "1. 1、3、5");
  assert.equal(dedupeAnswerDisplayPrefixes("1. 1.5x 倍速"), "1. 1.5x 倍速");
});
