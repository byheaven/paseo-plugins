import { describe, expect, test } from "bun:test";
import {
  appendAnnotationsToPrompt,
  computeDampedSwipeOffset,
  formatBareQuote,
  formatChatAnnotationsReply,
  formatSingleAnnotation,
  parseChatBlocks,
  shouldCaptureHorizontalSwipe,
  shouldTriggerSwipeAnnotate,
  type ChatAnnotationEntry,
} from "./chat-annotations";

describe("parseChatBlocks", () => {
  test("splits headings, paragraphs, unordered lists, blockquotes, code, tables, and hr cleanly", () => {
    const md = [
      "## Summary",
      "",
      "First paragraph with [docs](https://example.com) and `inline()`.",
      "",
      "- Bullet alpha",
      "- Bullet beta",
      "",
      "> Quoted callout line 1",
      "> Quoted callout line 2",
      "",
      "```ts",
      "const x = 1;",
      "",
      "export const y = x + 1;",
      "```",
      "",
      "| Col A | Col B | Col C |",
      "| --- | --- | --- |",
      "| 1 | 2 | 3 |",
      "",
      "---",
      "",
      "Closing line.",
    ].join("\n");

    const blocks = parseChatBlocks(md);
    expect(blocks.map((b) => b.kind)).toEqual([
      "heading",
      "paragraph",
      "list-item",
      "list-item",
      "quote",
      "code",
      "table",
      "hr",
      "paragraph",
    ]);

    const code = blocks.find((b) => b.kind === "code")!;
    expect(code.swipeable).toBe(false);
    expect(code.annotatable).toBe(true);
    expect(code.markdown).toContain("const x = 1;\n\nexport const y = x + 1;");

    const table = blocks.find((b) => b.kind === "table")!;
    expect(table.swipeable).toBe(false);
    expect(table.annotatable).toBe(true);

    const hr = blocks.find((b) => b.kind === "hr")!;
    expect(hr.annotatable).toBe(false);

    const paragraph = blocks.find((b) => b.kind === "paragraph")!;
    expect(paragraph.swipeable).toBe(true);
  });

  test("preserves ordered list visual numbering across explicit, lazy, loose, and custom-start lists", () => {
    const md = [
      "1. First item",
      "1. Second lazy item",
      "   - nested bullet",
      "1. Third lazy item",
      "",
      "Paragraph break.",
      "",
      "5. Custom start",
      "",
      "   Indented continuation paragraph.",
      "",
      "5. Sixth item after blank line",
    ].join("\n");

    const blocks = parseChatBlocks(md);
    const ordered = blocks.filter((b) => b.kind === "list-item");
    expect(ordered.map((b) => b.listNumber)).toEqual([1, 2, 3, 5, 6]);
    expect(ordered[1]!.markdown).toBe("2. Second lazy item\n   - nested bullet");
    expect(ordered[2]!.markdown).toBe("3. Third lazy item");
    expect(ordered[3]!.markdown).toContain("5. Custom start");
    expect(ordered[3]!.markdown).toContain("Indented continuation paragraph.");
    expect(ordered[4]!.markdown).toBe("6. Sixth item after blank line");
  });

  test("keeps indented fenced code blocks inside list items intact and parses pipe tables without outer pipes", () => {
    const md = [
      "1. Run setup:",
      "",
      "   ```bash",
      "   echo first",
      "",
      "   echo second",
      "   ```",
      "",
      "2. Check results",
      "",
      "Name | Status",
      "--- | ---",
      "Alpha | Green",
    ].join("\n");

    const blocks = parseChatBlocks(md);
    expect(blocks.map((b) => b.kind)).toEqual(["list-item", "list-item", "table"]);
    expect(blocks[0]!.markdown).toContain("echo second");
    expect(blocks[1]!.listNumber).toBe(2);
    expect(blocks[2]!.markdown).toContain("Alpha | Green");
  });
});

describe("chat annotation formatting and ordering", () => {
  test("sorts cross-message multi-paragraph annotations chronologically then by block order", () => {
    const base = {
      serverId: "srv-a",
      agentId: "agent-1",
      blockKind: "paragraph" as const,
      fullBlockQuoteText: "Full",
      isPartialQuote: false,
      updatedAt: 100,
    };
    const entries: ChatAnnotationEntry[] = [
      {
        ...base,
        id: "m2-b1",
        messageKey: "msg-2",
        messageOrder: 2000,
        blockId: "b1",
        blockIndex: 1,
        quoteText: "Second message second block",
        note: "Clarify timeline",
        createdAt: 10,
      },
      {
        ...base,
        id: "m1-b2",
        messageKey: "msg-1",
        messageOrder: 1000,
        blockId: "b2",
        blockIndex: 2,
        quoteText: "First message later block",
        note: "Keep this constraint",
        createdAt: 30,
      },
      {
        ...base,
        id: "m1-b0",
        messageKey: "msg-1",
        messageOrder: 1000,
        blockId: "b0",
        blockIndex: 0,
        quoteText: "selected phrase",
        isPartialQuote: true,
        note: "Expand on this phrase",
        createdAt: 20,
      },
    ];

    const formatted = formatChatAnnotationsReply(entries);
    expect(formatted).toBe(
      [
        "> selected phrase\n\nExpand on this phrase",
        "> First message later block\n\nKeep this constraint",
        "> Second message second block\n\nClarify timeline",
      ].join("\n\n"),
    );
  });

  test("appends annotations and bare quotes cleanly onto existing composer drafts", () => {
    const single = formatSingleAnnotation("Line A\nLine B", "Fix B");
    expect(single).toBe("> Line A\n> Line B\n\nFix B");
    expect(appendAnnotationsToPrompt("", single)).toBe(single);
    expect(appendAnnotationsToPrompt("Existing draft\n", single)).toBe(
      "Existing draft\n\n> Line A\n> Line B\n\nFix B",
    );
    expect(
      appendAnnotationsToPrompt("Context:", formatBareQuote("Only snippet"), {
        trailingBlankLine: true,
      }),
    ).toBe("Context:\n\n> Only snippet\n\n");
  });
});

describe("mobile horizontal swipe guards", () => {
  test("rejects edge gestures, right swipes, and vertical scrolling; captures crisp left swipes", () => {
    expect(shouldCaptureHorizontalSwipe({ x0: 10, dx: -40, dy: 0, viewportWidth: 390 })).toBe(false);
    expect(shouldCaptureHorizontalSwipe({ x0: 382, dx: -40, dy: 0, viewportWidth: 390 })).toBe(false);
    expect(shouldCaptureHorizontalSwipe({ x0: 200, dx: 40, dy: 0, viewportWidth: 390 })).toBe(false);
    expect(shouldCaptureHorizontalSwipe({ x0: 200, dx: -20, dy: 24, viewportWidth: 390 })).toBe(false);
    expect(shouldCaptureHorizontalSwipe({ x0: 200, dx: -18, dy: 14, viewportWidth: 390 })).toBe(false);
    expect(shouldCaptureHorizontalSwipe({ x0: 200, dx: -24, dy: 6, viewportWidth: 390 })).toBe(true);
  });

  test("applies damped rubber-band clamp and triggers on threshold pull or fast flick", () => {
    expect(computeDampedSwipeOffset(12)).toBe(0);
    expect(computeDampedSwipeOffset(-40)).toBe(-40);
    const overPull = computeDampedSwipeOffset(-200);
    expect(overPull).toBeLessThan(-72);
    expect(overPull).toBeGreaterThan(-86);

    expect(shouldTriggerSwipeAnnotate(-30, -0.1)).toBe(false);
    expect(shouldTriggerSwipeAnnotate(-58, -0.1)).toBe(true);
    expect(shouldTriggerSwipeAnnotate(-40, -0.6)).toBe(true);
  });
});
