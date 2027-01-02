import assert from "node:assert/strict";
import test from "node:test";
import { parseChatBlocks } from "./chat-annotations";
import { planReplySections, sectionLeads } from "./reply-sections";

const words = (count: number) => "The quick brown fox jumps over the lazy dog. ".repeat(40).slice(0, count);

function plan(markdown: string) {
  return planReplySections(parseChatBlocks(markdown));
}

/** One line for each section: what it is called, and whether it can fold. */
function outline(markdown: string): string[] | null {
  return (
    plan(markdown)?.map(
      (section) => `${section.foldable ? "fold" : "open"} ${section.title || "(untitled)"}`,
    ) ?? null
  );
}

test("a long reply keeps its opening and its last paragraph, and folds what is between", () => {
  const reply = `${words(300)}\n\n## Cause\n\n${words(400)}\n\n## Fix\n\n${words(400)}\n\nAnything else?`;
  assert.deepEqual(outline(reply), ["open (untitled)", "fold Cause", "fold Fix", "open (untitled)"]);
});

test("only the length of the text decides, so a short reply with long code stays open", () => {
  const code = `\`\`\`ts\n${"const value = 1;\n".repeat(200)}\`\`\``;
  assert.equal(outline(`Intro.\n\n## One\n\n${words(300)}\n\n## Two\n\n${code}\n\n${words(300)}`), null);
});

test("a short lead-in counts together with the first section", () => {
  const sections = `## First\n\n${words(500)}\n\n## Second\n\n${words(500)}\n\nEnd.`;
  assert.deepEqual(outline(`Done.\n\n${sections}`), [
    "open (untitled)",
    "open First",
    "fold Second",
    "open (untitled)",
  ]);
  assert.deepEqual(outline(sections), ["open First", "fold Second", "open (untitled)"]);
});

test("sections split at the shallowest level that has two headings", () => {
  const reply = [
    "# Report",
    words(100),
    "## A",
    `${words(400)}\n\n### Detail\n\n${words(200)}`,
    "## B",
    words(400),
    "End.",
  ].join("\n\n");
  const sections = plan(reply)!;
  assert.deepEqual(
    sections.map((section) => section.title),
    ["Report", "A", "B", ""],
  );
  assert.deepEqual(
    sections[1]!.blocks.map((block) => block.kind),
    ["paragraph", "heading", "paragraph"],
  );
});

test("bold lines split a reply that has no headings, and a reply without either stays open", () => {
  const bold = `${words(200)}\n\n**Result:**\n\n${words(500)}\n\n**Next**\n\n${words(500)}\n\nEnd.`;
  assert.deepEqual(outline(bold), ["open (untitled)", "fold Result", "fold Next", "open (untitled)"]);
  assert.equal(outline([words(600), words(600), words(600)].join("\n\n")), null);
});

test("a section too small to be worth a tap stays open", () => {
  const reply = `${words(500)}\n\n## Big\n\n${words(600)}\n\n## Small\n\nOne line.\n\nEnd.`;
  assert.deepEqual(outline(reply), [
    "open (untitled)",
    "fold Big",
    "open Small",
    "open (untitled)",
  ]);
});

test("sections hold every block once, in order, with the identity it has in the whole reply", () => {
  const reply = `${words(300)}\n\n---\n\n## A\n\n- one\n- two\n\n${words(400)}\n\n---\n\n## B\n\n${words(400)}\n\n> note\n\nEnd.`;
  const blocks = parseChatBlocks(reply);
  const shown = planReplySections(blocks)!.flatMap((section) =>
    section.heading ? [section.heading, ...section.blocks] : section.blocks,
  );
  assert.deepEqual(
    shown,
    blocks.filter((block) => block.kind !== "hr"),
  );
});

test("a folded section shows one line for each block, and names what has no words", () => {
  const reply = [
    words(300),
    "## Findings",
    `**Cause**: see [the log](https://example.com/log) and \`snake_case\`\nsecond line`,
    "1. First *step*",
    "| Name | Size |\n| --- | --- |\n| a | 1 |",
    "```ts\nconst a = 1;\n```",
    "$$\nx = 1\n$$",
    "## Next",
    words(900),
    "End.",
  ].join("\n\n");
  assert.deepEqual(
    sectionLeads(plan(reply)![1]!)
      .map((lead) => lead.text),
    [
      "Cause: see the log and snake_case second line",
      "First step",
      "表格 · Name / Size",
      "代码 · ts",
      "公式",
    ],
  );
});
