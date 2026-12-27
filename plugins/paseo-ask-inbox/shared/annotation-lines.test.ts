import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { locateQuote, resolveProseSpan, splitSentences, toQuoteStart } from "./annotation-lines";

const at = (line: string, needle: string) => {
  const span = resolveProseSpan(line, line.indexOf(needle));
  return line.slice(span.start, span.end);
};

describe("resolveProseSpan", () => {
  test("a long line gives up only the sentence under the pointer", () => {
    const line =
      "推荐：若 1.0 计划发国区，建议现在就建 Issue 前置核对；若 1.0 先发海外区，暂不投入、保留文章作后续进国区手册。";
    expect(at(line, "建议现在")).toBe("推荐：若 1.0 计划发国区，建议现在就建 Issue 前置核对；");
    expect(at(line, "暂不投入")).toBe("若 1.0 先发海外区，暂不投入、保留文章作后续进国区手册。");
  });

  test("a short line stays whole even with several sentences", () => {
    const line = "周报那条要单独确认；它还挂着一个外部收件人。";
    expect(at(line, "外部")).toBe(line);
  });

  test("version numbers, inline code and parentheses never split a sentence", () => {
    const line =
      "预计 1.5 天内有消息，到时直接更新 `a. B；c`（中间如果有变化；会另说。不用等）这条，你继续做别的就行。If the vendor misses it, we fall back to v2.3 and keep going.";
    expect(at(line, "1.5")).toBe(line.slice(0, line.indexOf("If the")));
    expect(at(line, "v2.3")).toBe(line.slice(line.indexOf("If the")));
  });

  test("the pointer is always inside the resolved sentence, and sentences cover all text", () => {
    fc.assert(
      fc.property(
        fc.array(fc.constantFrom("甲", "乙丙", "a b", "。", "；", "`x；y`", "（一。二）", "? ", " "), {
          minLength: 1,
          maxLength: 80,
        }),
        fc.nat(),
        (parts, seed) => {
          const line = parts.join("");
          const covered = splitSentences(line).map((s) => line.slice(s.start, s.end)).join("");
          expect(covered.replace(/\s/g, "")).toBe(line.replace(/\s/g, ""));
          const offset = seed % line.length;
          if (/\s/.test(line[offset]!)) return;
          const span = resolveProseSpan(line, offset);
          expect(span.start <= offset && offset < span.end).toBe(true);
        },
      ),
    );
  });
});

describe("locateQuote", () => {
  test("quoteStart picks the pointed-at copy of repeated text", () => {
    const text = "if (a) {\n  return null;\n}\nif (b) {\n  return null;\n}";
    const second = text.lastIndexOf("return null;");
    const quote = "```ts\n  return null;\n```";
    expect(locateQuote(text, quote)?.start).toBe(text.indexOf("return null;"));
    expect(locateQuote(text, quote, toQuoteStart(text, second))?.start).toBe(second);
  });
  test("a selection dragged across table rows is found despite its tabs", () => {
    const text = "| 甲 | 一 |\n| 乙 | 二 |\n";
    const span = locateQuote(text, "一\n乙\t二");
    expect(span && text.slice(span.start, span.end)).toBe("一 |\n| 乙 | 二");
  });

  test("a truncated selection still finds its beginning, unrelated text does not", () => {
    expect(locateQuote("先停掉 `cron` 任务。再删页面。", "先停掉 cron 任…")).toEqual({ start: 0, end: 12 });
    expect(locateQuote("先停掉定时任务。", "另一段话")).toBeNull();
  });
});
