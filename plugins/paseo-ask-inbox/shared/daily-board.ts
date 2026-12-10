import { extractFileLinks } from "./file-links";
import { fingerprintString } from "./question-parser";
import type { LinkedFileRef, ReportBlock } from "./types";

export interface WebLinkRef {
  url: string;
  label: string;
}

export interface DailyBoardItem {
  id: string;
  title: string;
  detail: string;
  fileLinks: LinkedFileRef[];
  webLinks: WebLinkRef[];
  blockId?: string;
  quoteText: string;
  rawMarkdown: string;
}

export interface DailyBoardExtraSection {
  id: string;
  title: string;
  items: DailyBoardItem[];
}

export interface ParsedDailyBoard {
  title: string;
  subjectLabel: string;
  dateLabel: string;
  headline: string;
  headlineFileLinks: LinkedFileRef[];
  headlineWebLinks: WebLinkRef[];
  needsYou: DailyBoardItem[];
  yesterday: DailyBoardItem[];
  running: DailyBoardItem[];
  unchangedReminders: DailyBoardItem[];
  extraSections: DailyBoardExtraSection[];
}

type BoardSlot = "needsYou" | "yesterday" | "running" | "unchangedReminders";

const BOARD_HEADER_PATTERN = /(?:今日看板|每日开工|开工看板|晨报)/;

const GENERIC_LINK_LABELS = new Set([
  "详情",
  "查看",
  "链接",
  "报告",
  "文档",
  "说明",
  "记录",
  "原文",
  "预览",
  "打开",
  "查看详情",
  "完整报告",
  "草稿",
]);

const EMPTY_SENTINEL_PATTERN =
  /^(?:暂无(?:新事项|新待办|待你处理|需要你处理(?:的新事项)?|新成果|在跑(?:事项)?|旧备忘|变化|内容)?|无(?:新事项|新待办|新增|变化|需处理|事项)?|今日无(?:新事项|变化|需处理)|没有(?:新事项|需要你处理(?:的事)?|变化)|none|n\/a|[-—–]+)$/i;

function normalizeHeadingText(raw: string): string {
  return raw
    .replace(/^#{1,6}\s+/, "")
    .replace(/^\*\*|\*\*$/g, "")
    .replace(/^__|\__$/g, "")
    .replace(/^(?:\d+|[一二三四五六七八九十]+)[.、)）]\s*/, "")
    .replace(/^\(\d+\)\s*/, "")
    .trim();
}

function classifySlotHeading(headingText: string): BoardSlot | null {
  const cleaned = normalizeHeadingText(headingText);
  if (!cleaned) return null;

  if (/(?:无新变化|旧备忘|延续备忘|历史备忘|旧待办|持续观察)/.test(cleaned)) {
    return "unchangedReminders";
  }
  if (/^(?:待你处理|待你拍板|待你回复|新待办|需你处理|需要你处理|待确认)/.test(cleaned)) {
    return "needsYou";
  }
  if (/^(?:昨日成果|昨日完成|昨日工作|昨日交付|近\s*24\s*小时|已完成)/.test(cleaned)) {
    return "yesterday";
  }
  if (/^(?:正在跑|进行中|后台在跑|在跑事项|今日在跑|正在处理|今日新派)/.test(cleaned)) {
    return "running";
  }
  return null;
}

function defaultWebLinkLabel(url: string): string {
  try {
    const parsed = new URL(url);
    const prMatch = /^\/[^/]+\/[^/]+\/(pull|issues)\/(\d+)/.exec(parsed.pathname);
    if (parsed.hostname === "github.com" && prMatch) {
      return prMatch[1] === "pull" ? `PR #${prMatch[2]}` : `Issue #${prMatch[2]}`;
    }
    return parsed.hostname.replace(/^www\./, "");
  } catch {
    return "网页链接";
  }
}

export function extractWebLinks(markdown: string): WebLinkRef[] {
  if (!markdown || !/https?:\/\//i.test(markdown)) return [];

  const results: WebLinkRef[] = [];
  const seen = new Set<string>();

  const pushRef = (rawUrl: string, explicitLabel: string) => {
    const cleanedUrl = rawUrl.trim().replace(/[。，、；：！？.,;:)]+$/, "");
    if (!/^https?:\/\/\S+/i.test(cleanedUrl)) return;
    if (seen.has(cleanedUrl)) return;
    seen.add(cleanedUrl);
    const label = explicitLabel.replace(/`/g, "").replace(/\s+/g, " ").trim();
    results.push({
      url: cleanedUrl,
      label: label && !/^https?:\/\//i.test(label) ? label : defaultWebLinkLabel(cleanedUrl),
    });
  };

  const mdPattern = /\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)\)/gi;
  let match: RegExpExecArray | null;
  while ((match = mdPattern.exec(markdown)) !== null) {
    pushRef(match[2]!, match[1]!);
  }

  const stripped = markdown.replace(mdPattern, " ");
  const barePattern = /(?:<)?(https?:\/\/[^\s<>)\]"'`,;]+)(?:>)?/gi;
  while ((match = barePattern.exec(stripped)) !== null) {
    pushRef(match[1]!, "");
  }

  return results;
}

function stripMarkdownFormatting(text: string): string {
  return text
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/~~([^~]+)~~/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

function cleanDisplayTextWithLinks(markdown: string): string {
  let text = markdown
    .replace(
      /[（(]\s*(?:详见|见|链接|查看|见文档|附)?\s*\[([^\]\n]+)\]\((?:file|https?):\/\/[^)\s]+\)(?:\s*[·|、/]\s*\[([^\]\n]+)\]\((?:file|https?):\/\/[^)\s]+\))*\s*[）)]/gi,
      "",
    )
    .replace(
      /(?:\s+|(?<=[，。；：！？.,;:]))(?:(?:详见|见|附)[：:\s]*)?\[([^\]\n]+)\]\((?:file|https?):\/\/[^)\s]+\)(?:\s*[·|、/,]\s*\[([^\]\n]+)\]\((?:file|https?):\/\/[^)\s]+\))*\s*[。.]?$/gi,
      "",
    )
    .replace(
      /\s*\[([^\]\n]+)\]\((?:file|https?):\/\/[^)\s]+\)/gi,
      (_full, label: string, offset: number, source: string) => {
        const cleanedLabel = label.replace(/`/g, "").trim();
        if (GENERIC_LINK_LABELS.has(cleanedLabel)) return "";
        const prevChar = offset > 0 ? source[offset - 1] ?? "" : "";
        if (!prevChar || /[\s（(《「【“‘/·\-—]/.test(prevChar)) return cleanedLabel;
        if (/[\u4e00-\u9fff]/.test(prevChar) && /[\u4e00-\u9fff]/.test(cleanedLabel[0] ?? "")) {
          return cleanedLabel;
        }
        return ` ${cleanedLabel}`;
      },
    )
    .replace(/(?:<)?(?:file|https?):\/\/[^\s<>)\]"'`,;]+(?:>)?/gi, "");

  text = text
    .replace(/[（(]\s*[）)]/g, "")
    .replace(/\s*[·|]\s*$/g, "")
    .replace(/\s+([，。；：、！？,.!?;:])/g, "$1")
    .replace(/\s{2,}/g, " ")
    .trim();

  return text;
}

function isEmptySentinel(text: string): boolean {
  const normalized = stripMarkdownFormatting(text)
    .replace(/^[（(]|[）)]$/g, "")
    .replace(/[。！!.,]+$/g, "")
    .trim();
  if (!normalized) return true;
  return EMPTY_SENTINEL_PATTERN.test(normalized);
}

function splitItemTitleAndDetail(cleanedMarkdown: string): { title: string; detail: string } {
  const boldLead = /^\*\*([^*\n]+?)\*\*(?:\s*[：:—–-]\s*|\s+)(.+)$/.exec(cleanedMarkdown);
  if (boldLead) {
    const title = stripMarkdownFormatting(boldLead[1]!).replace(/[：:]+$/, "").trim();
    const detail = stripMarkdownFormatting(boldLead[2]!);
    if (title) return { title, detail };
  }

  const plain = stripMarkdownFormatting(cleanedMarkdown);

  const dashSplit = /^([^—–\n]{2,36}?)\s*[—–]\s+(.+)$/.exec(plain);
  if (dashSplit) {
    return { title: dashSplit[1]!.trim(), detail: dashSplit[2]!.trim() };
  }

  const colonSplit = /^([^：:\n]{2,32}?)[：:]\s*(.+)$/.exec(plain);
  if (colonSplit) {
    return { title: colonSplit[1]!.trim(), detail: colonSplit[2]!.trim() };
  }

  const spacedHyphenSplit = /^([^-\n]{2,36}?)\s+-\s+(.+)$/.exec(plain);
  if (spacedHyphenSplit) {
    return { title: spacedHyphenSplit[1]!.trim(), detail: spacedHyphenSplit[2]!.trim() };
  }

  return { title: plain, detail: "" };
}

function extractDateAndSubject(rawTitle: string): {
  title: string;
  subjectLabel: string;
  dateLabel: string;
} {
  const normalized = normalizeHeadingText(rawTitle);
  const dateMatch = /(\d{4}-\d{2}-\d{2}(?:\s*[（(][^）)]{1,12}[）)])?)/.exec(normalized);
  const dateLabel = dateMatch ? dateMatch[1]!.trim() : "";

  const withoutDate = normalized
    .replace(/[（(]\s*\d{4}-\d{2}-\d{2}[^）)]*[）)]/g, "")
    .replace(/[·|—–-]\s*\d{4}-\d{2}-\d{2}(?:\s*[（(][^）)]*[）)])?/g, "")
    .replace(/\d{4}-\d{2}-\d{2}/g, "")
    .replace(/\s+/g, " ")
    .trim();

  let subjectLabel = "";
  const parts = withoutDate.split(/[·|—–]|\s+-\s+/).map((p) => p.trim()).filter(Boolean);
  const nonBoardPart = parts.find((part) => !BOARD_HEADER_PATTERN.test(part));
  if (nonBoardPart) {
    subjectLabel = nonBoardPart;
  } else {
    const stripped = withoutDate
      .replace(new RegExp(BOARD_HEADER_PATTERN.source, "g"), "")
      .replace(/^[\s·|—–\-:：]+|[\s·|—–\-:：]+$/g, "")
      .trim();
    subjectLabel = stripped;
  }

  const title = subjectLabel ? `${subjectLabel} 今日看板` : withoutDate || "今日看板";
  return { title, subjectLabel, dateLabel };
}

function normalizeMatchKey(text: string): string {
  return stripMarkdownFormatting(text)
    .replace(/^[-*+]\s+/, "")
    .replace(/^\d+[.)]\s+/, "")
    .replace(/\s+/g, "")
    .slice(0, 64);
}

function matchBlockId(rawMarkdown: string, blocks?: readonly ReportBlock[]): string | undefined {
  if (!blocks || blocks.length === 0) return undefined;
  const targetKey = normalizeMatchKey(rawMarkdown);
  if (!targetKey) return undefined;
  const exact = blocks.find((block) => normalizeMatchKey(block.markdown) === targetKey);
  if (exact) return exact.id;
  const partial = blocks.find((block) => {
    const blockKey = normalizeMatchKey(block.quoteText || block.markdown);
    return blockKey.length >= 8 && (blockKey.includes(targetKey) || targetKey.includes(blockKey));
  });
  return partial?.id;
}

function parseSectionItems(
  lines: readonly string[],
  sectionKey: string,
  blocks?: readonly ReportBlock[],
): DailyBoardItem[] {
  const rawEntries: string[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    const trimmed = line.trim();
    if (!trimmed || /^[-*_]{3,}$/.test(trimmed)) {
      i += 1;
      continue;
    }

    if (/^ {0,3}(?:[-*+]|\d+[.)])\s+\S/.test(line)) {
      const buf = [line.replace(/^ {0,3}(?:[-*+]|\d+[.)])\s+/, "")];
      i += 1;
      while (i < lines.length) {
        const next = lines[i]!;
        if (!next.trim()) break;
        if (/^ {0,3}(?:[-*+]|\d+[.)])\s+\S/.test(next)) break;
        if (/^ {0,3}#{1,6}\s+/.test(next)) break;
        buf.push(next.trim());
        i += 1;
      }
      rawEntries.push(buf.join(" "));
      continue;
    }

    const buf = [trimmed];
    i += 1;
    while (i < lines.length) {
      const next = lines[i]!;
      const nextTrimmed = next.trim();
      if (!nextTrimmed) break;
      if (/^ {0,3}(?:[-*+]|\d+[.)])\s+\S/.test(next)) break;
      if (/^ {0,3}#{1,6}\s+/.test(next)) break;
      buf.push(nextTrimmed);
      i += 1;
    }
    rawEntries.push(buf.join(" "));
  }

  const items: DailyBoardItem[] = [];
  for (let idx = 0; idx < rawEntries.length; idx += 1) {
    const rawMarkdown = rawEntries[idx]!.trim();
    const fileLinks = extractFileLinks(rawMarkdown);
    const webLinks = extractWebLinks(rawMarkdown);
    const cleaned = cleanDisplayTextWithLinks(rawMarkdown);

    if (fileLinks.length === 0 && webLinks.length === 0 && isEmptySentinel(cleaned)) {
      continue;
    }

    const { title, detail } = splitItemTitleAndDetail(cleaned || rawMarkdown);
    if (!title && fileLinks.length === 0 && webLinks.length === 0) continue;

    const quoteText = detail ? `${title}：${detail}` : title;
    items.push({
      id: `${sectionKey}-${idx}-${fingerprintString(rawMarkdown)}`,
      title: title || fileLinks[0]?.label || webLinks[0]?.label || "详情",
      detail,
      fileLinks,
      webLinks,
      blockId: matchBlockId(rawMarkdown, blocks),
      quoteText,
      rawMarkdown,
    });
  }

  return items;
}

export function parseDailyBoard(
  markdown: string,
  blocks?: readonly ReportBlock[],
): ParsedDailyBoard | null {
  if (!markdown || !markdown.trim()) return null;

  const lines = markdown.split(/\r\n|\r|\n/);
  let topHeading = "";
  let topHeadingLevel = 0;
  let firstSectionIdx = -1;
  let introStartIdx = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i]!.trim();
    if (!trimmed) continue;

    const headingMatch = /^ {0,3}(#{1,6})\s+(.+)$/.exec(lines[i]!);
    if (headingMatch) {
      const level = headingMatch[1]!.length;
      const text = headingMatch[2]!.trim();
      if (classifySlotHeading(text) !== null) {
        firstSectionIdx = i;
        break;
      }
      if (!topHeading) {
        topHeading = text;
        topHeadingLevel = level;
        introStartIdx = i + 1;
        continue;
      }
      if (level > topHeadingLevel || level >= 2) {
        firstSectionIdx = i;
        break;
      }
    } else if (!topHeading && /^\*\*[^*\n]+\*\*$/.test(trimmed) && BOARD_HEADER_PATTERN.test(trimmed)) {
      topHeading = trimmed;
      topHeadingLevel = 1;
      introStartIdx = i + 1;
      continue;
    } else if (topHeading) {
      continue;
    }
  }

  if (firstSectionIdx < 0) return null;

  const introLines = lines.slice(introStartIdx, firstSectionIdx).map((l) => l.trim()).filter(Boolean);
  const introRaw = introLines.join(" ").trim();
  const headlineFileLinks = extractFileLinks(introRaw);
  const headlineWebLinks = extractWebLinks(introRaw);
  const headline = stripMarkdownFormatting(cleanDisplayTextWithLinks(introRaw));

  const sections: Array<{ heading: string; slot: BoardSlot | null; lines: string[] }> = [];
  let current: { heading: string; slot: BoardSlot | null; lines: string[] } | null = null;

  for (let i = firstSectionIdx; i < lines.length; i += 1) {
    const line = lines[i]!;
    const headingMatch = /^ {0,3}(#{1,6})\s+(.+)$/.exec(line);
    if (headingMatch) {
      const headingText = headingMatch[2]!.trim();
      const slot = classifySlotHeading(headingText);
      if (current) sections.push(current);
      current = { heading: normalizeHeadingText(headingText), slot, lines: [] };
      continue;
    }
    if (current) {
      current.lines.push(line);
    }
  }
  if (current) sections.push(current);

  const recognizedCoreSlots = new Set<BoardSlot>();
  for (const sec of sections) {
    if (sec.slot === "needsYou" || sec.slot === "yesterday" || sec.slot === "running") {
      recognizedCoreSlots.add(sec.slot);
    }
  }

  const hasBoardTitle = BOARD_HEADER_PATTERN.test(topHeading);
  if (recognizedCoreSlots.size < 2 && !(hasBoardTitle && recognizedCoreSlots.size >= 1)) {
    return null;
  }

  const needsYou: DailyBoardItem[] = [];
  const yesterday: DailyBoardItem[] = [];
  const running: DailyBoardItem[] = [];
  const unchangedReminders: DailyBoardItem[] = [];
  const extraSections: DailyBoardExtraSection[] = [];

  for (let idx = 0; idx < sections.length; idx += 1) {
    const sec = sections[idx]!;
    if (sec.slot === "needsYou") {
      needsYou.push(...parseSectionItems(sec.lines, `needs-${idx}`, blocks));
    } else if (sec.slot === "yesterday") {
      yesterday.push(...parseSectionItems(sec.lines, `yesterday-${idx}`, blocks));
    } else if (sec.slot === "running") {
      running.push(...parseSectionItems(sec.lines, `running-${idx}`, blocks));
    } else if (sec.slot === "unchangedReminders") {
      unchangedReminders.push(...parseSectionItems(sec.lines, `old-${idx}`, blocks));
    } else {
      const items = parseSectionItems(sec.lines, `extra-${idx}`, blocks);
      if (items.length > 0) {
        extraSections.push({
          id: `extra-sec-${idx}-${fingerprintString(sec.heading)}`,
          title: sec.heading,
          items,
        });
      }
    }
  }

  const headerInfo = extractDateAndSubject(topHeading);
  return {
    title: headerInfo.title,
    subjectLabel: headerInfo.subjectLabel,
    dateLabel: headerInfo.dateLabel,
    headline,
    headlineFileLinks,
    headlineWebLinks,
    needsYou,
    yesterday,
    running,
    unchangedReminders,
    extraSections,
  };
}

export function formatDailyBoardSummary(board: ParsedDailyBoard): string {
  const parts: string[] = [];
  if (board.needsYou.length > 0) {
    parts.push(`待处理 ${board.needsYou.length}`);
  } else {
    parts.push("无新待办");
  }
  if (board.yesterday.length > 0) {
    parts.push(`昨日成果 ${board.yesterday.length}`);
  }
  if (board.running.length > 0) {
    parts.push(`正在跑 ${board.running.length}`);
  }
  const lead = board.needsYou[0]?.title ?? board.yesterday[0]?.title ?? board.running[0]?.title;
  if (lead) {
    const clipped = lead.length > 36 ? `${lead.slice(0, 35)}…` : lead;
    return `${parts.join(" · ")} — ${clipped}`;
  }
  return parts.join(" · ");
}
