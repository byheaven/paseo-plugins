import { describe, expect, test } from "bun:test";
import { buildConciseBlockQuote, cleanPlainExcerpt, compactHeadTailText } from "./quote-anchor";
import { formatAnnotatedReply, parseReportBlocks, summarizeReport } from "./report-blocks";
import { formatChatAnnotationsReply, parseChatBlocks } from "./chat-annotations";
import type { ChatAnnotationEntry } from "./chat-annotation-record";

describe("concise head-tail quote anchors", () => {
  test("keeps short paragraphs and headings verbatim and strips leading unordered list bullets", () => {
    expect(compactHeadTailText("短段落应当保持完整原文。")).toBe("短段落应当保持完整原文。");
    expect(buildConciseBlockQuote("heading", "## 桌面端批注触发优化")).toBe("桌面端批注触发优化");
    expect(buildConciseBlockQuote("list-item", "- 第一条要点：保持干净引用")).toBe(
      "第一条要点：保持干净引用",
    );
  });

  test("compresses long Chinese and English prose into single-line head…tail anchors cleanly", () => {
    const longZh =
      "在多设备离线编辑场景下，如果两台设备同时修改同一条草稿，最终同步时会按照最后写入时间与确定性比较规则自动收敛，不会出现数据丢失或静默覆盖的问题，同时还能完整保留历史已发送记录。";
    const zhAnchor = buildConciseBlockQuote("paragraph", longZh);
    expect(Array.from(zhAnchor).length).toBeLessThanOrEqual(58);
    expect(zhAnchor).toContain("…");
    expect(zhAnchor.startsWith("在多设备离线编辑场景下")).toBe(true);
    expect(zhAnchor.endsWith("完整保留历史已发送记录。")).toBe(true);
    // Idempotent when re-passed at send time.
    expect(buildConciseBlockQuote("paragraph", zhAnchor)).toBe(zhAnchor);

    const longEn =
      "When two devices edit the same annotation draft offline, the store merges operations deterministically by updatedAt timestamp so neither edit is silently lost upon reconnect.";
    const enAnchor = buildConciseBlockQuote("paragraph", longEn);
    expect(enAnchor.length).toBeLessThanOrEqual(58);
    expect(enAnchor).toContain("…");
    expect(enAnchor.startsWith("When two devices edit the same")).toBe(true);
    expect(enAnchor.endsWith("upon reconnect.")).toBe(true);
    // Word boundaries stay clean instead of slicing mid-word.
    expect(enAnchor).not.toMatch(/[A-Za-z]…[a-z]{1,2}\s/);
  });

  test("handles surrogate-pair emoji without splitting codepoints", () => {
    const withEmoji = "🚀".repeat(40) + " 结尾确认🎯";
    const anchor = compactHeadTailText(withEmoji);
    expect(anchor.includes("\uFFFD")).toBe(false);
    expect(anchor.endsWith("结尾确认🎯")).toBe(true);
  });

  test("keeps code blocks to opening fence + 2 non-empty lines + ellipsis and tables to header + first row + row count", () => {
    const codeMd = [
      "```ts",
      "",
      "export function computeRoute(input: string) {",
      "  const trimmed = input.trim();",
      "  if (!trimmed) return null;",
      "  return trimmed.toUpperCase();",
      "}",
      "```",
    ].join("\n");
    const codeAnchor = buildConciseBlockQuote("code", codeMd);
    expect(codeAnchor).toBe(
      [
        "```ts",
        "export function computeRoute(input: string) {",
        "  const trimmed = input.trim();",
        "…",
        "```",
      ].join("\n"),
    );
    expect(buildConciseBlockQuote("code", codeAnchor)).toBe(codeAnchor);

    const tableMd = [
      "| Stage | Owner | Latency |",
      "| --- | --- | --- |",
      "| Intake | Lead | 120ms |",
      "| Build | Worker | 45s |",
      "| QA | Verifier | 20s |",
    ].join("\n");
    const tableAnchor = buildConciseBlockQuote("table", tableMd);
    expect(tableAnchor).toBe(
      ["| Stage | Owner | Latency |", "| Intake | Lead | 120ms |", "…（共 3 行）"].join("\n"),
    );
    expect(buildConciseBlockQuote("table", tableAnchor)).toBe(tableAnchor);
  });

  test("preserves explicit partial selections verbatim while compacting legacy whole-block drafts at send time", () => {
    const legacyLong =
      "这是一条升级前已经保存在草稿里的很长很长的整段批注原文，里面包含超过两百个字的详细背景描述与实现说明，用来验证发送时即使旧草稿尚未重新解析，也会被自动收敛为简洁的首尾锚点而不是整段塞进回复浪费大量令牌。";
    const partialSelection =
      "用户刻意手动划选的一整句具体上下文说明，长度超过六十个字但因为是主动划选所以发送时必须原样保留不能擅自截断。";
    const base = {
      serverId: "srv-1",
      agentId: "agent-1",
      messageKey: "msg:1",
      messageOrder: 10,
      blockKind: "paragraph" as const,
      fullBlockQuoteText: legacyLong,
      createdAt: 1,
      updatedAt: 1,
    };
    const entries: ChatAnnotationEntry[] = [
      {
        ...base,
        id: "whole-legacy",
        blockId: "b0",
        blockIndex: 0,
        quoteText: legacyLong,
        isPartialQuote: false,
        note: "整段改简洁",
      },
      {
        ...base,
        id: "partial-explicit",
        blockId: "b1",
        blockIndex: 1,
        quoteText: partialSelection,
        isPartialQuote: true,
        note: "只改这一句",
      },
    ];

    const out = formatChatAnnotationsReply(entries);
    expect(out).not.toContain(legacyLong);
    expect(out).toContain("这是一条升级前已经保存在草稿里");
    expect(out).toContain("浪费大量令牌。");
    expect(out).toContain(`> ${partialSelection}\n\n只改这一句`);
  });

  test("uses concise anchors for report annotations while keeping report inbox summaries smooth up to 120 chars", () => {
    const longReportPara =
      "本周所有自动化任务均在规定窗口内平稳完成，没有出现跨主机连接超时或草稿丢失情况，唯独移动端左划手势与单击触发偶发冲突，需要下一轮统一清理并补充完整端到端回归测试。";
    const blocks = parseReportBlocks(longReportPara);
    expect(blocks).toHaveLength(1);
    expect(Array.from(blocks[0]!.quoteText).length).toBeLessThanOrEqual(58);
    expect(blocks[0]!.quoteText).toContain("…");

    const reply = formatAnnotatedReply(blocks, { [blocks[0]!.id]: "下周优先处理" }, "");
    expect(reply).toBe(`> ${blocks[0]!.quoteText}\n\n下周优先处理`);

    // Inbox summary remains readable without inner head…tail compression.
    const summary = summarizeReport(blocks, longReportPara);
    expect(summary).toBe(cleanPlainExcerpt(longReportPara, 120));
    expect(summary.length).toBeGreaterThan(60);

    // Chat parser uses the same concise anchor.
    const chatBlocks = parseChatBlocks(longReportPara);
    expect(chatBlocks[0]!.quoteText).toBe(blocks[0]!.quoteText);
  });
});
