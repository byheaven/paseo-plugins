import { describe, expect, test } from "bun:test";
import {
  chatAnnotationEntrySchema,
  placeAnnotationsOnBlocks,
  type ChatAnnotationEntry,
} from "./chat-annotation-record";
import {
  annotationMatchesMessage,
  buildChatMessageKey,
  parseChatBlocks,
  type ChatBlock,
} from "./chat-annotations";

function noteOn(block: ChatBlock, overrides: Partial<ChatAnnotationEntry> = {}) {
  return chatAnnotationEntrySchema.parse({
    id: `note-on-${block.index}`,
    serverId: "srv-1",
    agentId: "agent-1",
    messageKey: "msg:m-1",
    messageOrder: 1,
    blockId: block.id,
    blockIndex: block.index,
    blockKind: block.kind,
    quoteText: block.quoteText,
    fullBlockQuoteText: block.quoteText,
    isPartialQuote: false,
    note: "Note",
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  });
}

function placedOn(blocks: readonly ChatBlock[], entry: ChatAnnotationEntry): number | null {
  for (const [blockId, entries] of placeAnnotationsOnBlocks(blocks, [entry])) {
    if (entries.includes(entry)) return blocks.find((block) => block.id === blockId)!.index;
  }
  return null;
}

describe("placing annotations back on their paragraph", () => {
  test("returns to the same paragraph, also when the reply repeats its text", () => {
    const blocks = parseChatBlocks("Same\n\nOther\n\nSame");
    expect(blocks.map((block) => placedOn(blocks, noteOn(block)))).toEqual([0, 1, 2]);
  });

  test("follows its paragraph when the reply arrives with a different paragraph count", () => {
    const original = parseChatBlocks("Intro\n\nTarget\n\nSame\n\nEnd\n\nSame");
    const shifted = parseChatBlocks("Target\n\nSame\n\nEnd\n\nSame");
    expect(placedOn(shifted, noteOn(original[1]!))).toBe(0);
    expect(placedOn(shifted, noteOn(original[4]!))).toBe(3);
  });

  test("is left out, not moved to an unrelated paragraph, when its text is gone", () => {
    const original = parseChatBlocks("Intro\n\nTarget");
    expect(placedOn(parseChatBlocks("Intro\n\nRewritten"), noteOn(original[1]!))).toBeNull();
  });
});

test("a paragraph from any reply can be stored, however wide its code or table lines are", () => {
  const wide = "x".repeat(5_000);
  const source = [
    "```ts",
    ...Array.from({ length: 40 }, () => wide),
    "```",
    "",
    `| ${wide} | b |`,
    "| --- | --- |",
    ...Array.from({ length: 12 }, () => `| ${wide} | b |`),
    "",
    wide,
  ].join("\n");
  const blocks = parseChatBlocks(source);
  expect(blocks.map((block) => block.kind)).toEqual(["code", "table", "paragraph"]);
  for (const block of blocks) expect(() => noteOn(block)).not.toThrow();
});

test("identical replies without message ids are distinguished by timestamp while keeping legacy compatibility", () => {
  const reply = { text: "Done.", contentHash: "h1" };
  const firstKey = buildChatMessageKey(reply, 1_765_000_001_000);
  const secondKey = buildChatMessageKey(reply, 1_765_000_009_000);
  expect(firstKey).not.toBe(secondKey);
  expect(buildChatMessageKey(reply, 1_765_000_001_000)).toBe(firstKey);
  expect(buildChatMessageKey({ ...reply, messageId: "m-1" }, 1_765_000_001_000)).toBe("msg:m-1");

  expect(
    annotationMatchesMessage(
      { messageKey: firstKey, messageOrder: 1_765_000_001_000 },
      firstKey,
      "h1",
      1_765_000_001_000,
    ),
  ).toBe(true);
  expect(
    annotationMatchesMessage(
      { messageKey: firstKey, messageOrder: 1_765_000_001_000 },
      secondKey,
      "h1",
      1_765_000_009_000,
    ),
  ).toBe(false);
  expect(
    annotationMatchesMessage(
      { messageKey: "msg:hash:h1", messageOrder: 1_765_000_001_000 },
      firstKey,
      "h1",
      1_765_000_001_000,
    ),
  ).toBe(true);
  expect(
    annotationMatchesMessage(
      { messageKey: "msg:hash:h1", messageOrder: 1_765_000_001_000 },
      secondKey,
      "h1",
      1_765_000_009_000,
    ),
  ).toBe(false);
});
