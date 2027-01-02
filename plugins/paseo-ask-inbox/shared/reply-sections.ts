import type { ChatBlock } from "./chat-annotations";

export const MIN_REPLY_CHARS = 900;
const MIN_SECTION_CHARS = 70;
const MIN_OPENING_CHARS = 40;
const MAX_CLOSING_MARKER_CHARS = 12;
const MAX_LEAD_CHARS = 140;

export interface ReplySection {
  /** Index of the section's first block in the whole message; stable for one message text. */
  readonly id: number;
  /** Null for text that no heading introduces. */
  readonly heading: ChatBlock | null;
  readonly title: string;
  readonly blocks: readonly ChatBlock[];
  readonly foldable: boolean;
}

export interface ReplySectionLead {
  readonly blockId: string;
  readonly text: string;
}

/** Markdown reduced to the words a reader sees. Fenced code counts as no words. */
export function plainBlockText(markdown: string): string {
  return markdown
    .replace(/^( *)(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n\1\2[`~]*[ \t]*(?![^\n])|(?![\s\S]))/gm, " ")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^\s{0,3}(?:#{1,6}|>|[-*+]|\d+[.)])\s+/gm, "")
    .replace(/(`+)([^`]+)\1/g, "$2")
    .replace(/\*+|~~/g, "")
    .replace(/(^|[^\p{L}\p{N}_])_+|_+(?=[^\p{L}\p{N}_]|$)/gu, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

function isStandaloneBoldLine(block: ChatBlock): boolean {
  return block.kind === "paragraph" && /^\*\*[^*\n]{2,60}\*\*[:：]?$/.test(block.markdown);
}

/**
 * Headings split the reply at the shallowest level that has two of them at or above it. A reply
 * without such a level splits at paragraphs that are one bold line.
 */
function sectionHeadings(blocks: readonly ChatBlock[]): ReadonlySet<ChatBlock> {
  const headings = blocks.filter((block) => block.kind === "heading");
  for (let level = 1; level <= 6; level += 1) {
    const atLevel = headings.filter((block) => (block.level ?? 6) <= level);
    if (atLevel.length >= 2) return new Set(atLevel);
  }
  const boldLines = blocks.filter(isStandaloneBoldLine);
  return boldLines.length + headings.length >= 2 ? new Set([...boldLines, ...headings]) : new Set();
}

interface DraftSection {
  readonly heading: ChatBlock | null;
  readonly blocks: ChatBlock[];
}

function charsIn(section: DraftSection): number {
  return section.blocks.reduce((sum, block) => sum + plainBlockText(block.markdown).length, 0);
}

/** Takes the closing paragraph, with a very short line right above it, out of the last section. */
function splitClosing(sections: DraftSection[]): DraftSection | null {
  const last = sections.at(-1);
  if (sections.length < 2 || last?.blocks.at(-1)?.kind !== "paragraph") return null;
  // A section that is only the closing paragraph stays whole, and open.
  if (last.blocks.length === 1) return sections.pop() ?? null;
  const closing = [last.blocks.pop()!];
  const above = last.blocks.at(-1);
  if (
    last.blocks.length > 1 &&
    above?.kind === "paragraph" &&
    above.markdown.length < MAX_CLOSING_MARKER_CHARS
  ) {
    closing.unshift(last.blocks.pop()!);
  }
  return { heading: null, blocks: closing };
}

/**
 * Splits a long reply into sections that can fold, from its Markdown structure alone. Null when
 * nothing folds. Blocks keep the identity and index they have in the whole message, and dividers
 * are left out because the sections draw their own.
 */
export function planReplySections(blocks: readonly ChatBlock[]): readonly ReplySection[] | null {
  const content = blocks.filter((block) => block.kind !== "hr");
  const headings = sectionHeadings(content);
  if (headings.size === 0) return null;

  const body: DraftSection[] = [];
  for (const block of content) {
    if (headings.has(block)) body.push({ heading: block, blocks: [] });
    else if (body.length === 0) body.push({ heading: null, blocks: [block] });
    else body.at(-1)!.blocks.push(block);
  }
  const closing = splitClosing(body);

  const chars = body.map(charsIn);
  const total = chars.reduce((sum, count) => sum + count, closing ? charsIn(closing) : 0);
  if (total <= MIN_REPLY_CHARS) return null;
  const lastOpening = (chars[0] ?? 0) < MIN_OPENING_CHARS ? 1 : 0;

  const toSection = (section: DraftSection, foldable: boolean): ReplySection => ({
    id: (section.heading ?? section.blocks[0]!).index,
    heading: section.heading,
    title: section.heading ? plainBlockText(section.heading.markdown).replace(/[:：]$/, "") : "",
    blocks: section.blocks,
    foldable,
  });
  const sections = body.map((section, index) =>
    toSection(section, index > lastOpening && chars[index]! >= MIN_SECTION_CHARS),
  );
  if (!sections.some((section) => section.foldable)) return null;
  return closing ? [...sections, toSection(closing, false)] : sections;
}

function tableLead(markdown: string): string {
  const header = markdown.split("\n")[0]!.trim().replace(/^\||\|$/g, "");
  const cells = header.split(/(?<!\\)\|/).map(plainBlockText).filter(Boolean);
  return ["表格", cells.join(" / ")].filter(Boolean).join(" · ");
}

function codeLead(markdown: string): string {
  const language = /^\s*[`~]{3,}\s*([\w+#.-]+)/.exec(markdown)?.[1];
  return language ? `代码 · ${language}` : "代码";
}

function leadText(block: ChatBlock): string {
  if (block.kind === "table") return tableLead(block.markdown);
  if (block.kind === "code") return codeLead(block.markdown);
  if (block.kind === "math") return "公式";
  const text = plainBlockText(block.markdown);
  if (text) return Array.from(text).slice(0, MAX_LEAD_CHARS).join("");
  return /!\[/.test(block.markdown) ? "图片" : "代码";
}

/** One line for each block of a folded section. */
export function sectionLeads(section: ReplySection): readonly ReplySectionLead[] {
  return section.blocks.map((block) => ({ blockId: block.id, text: leadText(block) }));
}
