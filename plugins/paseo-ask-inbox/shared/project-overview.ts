import { z } from "zod";

export const OVERVIEW_BACKLOG_LABEL_KEY = "ask-inbox.backlog-id";
export const OVERVIEW_DISPATCH_LABEL_KEY = "ask-inbox.dispatch-id";

export const projectMetricSchema = z.object({
  name: z.string(),
  value: z.string(),
  delta: z.string().optional(),
  updatedAt: z.string().optional(),
});
export type ProjectMetric = z.output<typeof projectMetricSchema>;

export const goalStatusSchema = z.enum(["on-track", "behind", "paused", "done"]);
export type GoalStatus = z.output<typeof goalStatusSchema>;

export const executionItemStatusSchema = z.enum(["open", "in-progress", "done", "dropped"]);
export type ExecutionItemStatus = z.output<typeof executionItemStatusSchema>;

/** The only outcomes that clients and dispatch ledgers from before proposal feedback accept. */
export const settledOutcomeSchema = z.enum(["adopted", "adjusted", "dropped", "reverted"]);
export type SettledOutcome = z.output<typeof settledOutcomeSchema>;

export const proposalFeedbackSchema = z.enum(["not_adopted", "spark", "low_quality_noise"]);
export type ProposalFeedback = z.output<typeof proposalFeedbackSchema>;

export const executionItemOutcomeSchema = z.enum([
  ...settledOutcomeSchema.options,
  ...proposalFeedbackSchema.options,
]);
export type ExecutionItemOutcome = z.output<typeof executionItemOutcomeSchema>;

export const pausedProposalClassSchema = z.object({
  category: z.string(),
  consecutiveNoise: z.number().int().positive(),
});
export type PausedProposalClass = z.output<typeof pausedProposalClassSchema>;

export const executionItemSessionRefSchema = z.object({
  serverId: z.string(),
  agentId: z.string(),
});
export type ExecutionItemSessionRef = z.output<typeof executionItemSessionRefSchema>;

export const overviewExecutionItemSchema = z.object({
  id: z.string(),
  itemKey: z.string(),
  source: z.enum(["markdown", "github"]),
  status: executionItemStatusSchema,
  title: z.string(),
  origin: z.enum(["human", "agent"]),
  autonomy: z.enum(["auto", "manual", "blocked"]),
  kind: z.enum(["task", "proposal", "idea", "decision", "backlog"]),
  session: executionItemSessionRefSchema.optional(),
  liveSession: z
    .object({
      serverId: z.string(),
      agentId: z.string(),
      title: z.string(),
      status: z.enum(["initializing", "idle", "running", "needs_input", "error", "closed"]),
      archived: z.boolean(),
      updatedAt: z.string().optional(),
    })
    .optional(),
  dispatchState: z
    .enum(["queued-to-bot", "delivery-unknown", "in-progress", "failed"])
    .optional(),
  dispatchBotName: z.string().optional(),
  outcome: settledOutcomeSchema.optional(),
  // Separate from `outcome` because windows still running an older client close the overview stream on unknown values.
  proposalFeedback: proposalFeedbackSchema.optional(),
  category: z.string().optional(),
  track: z.literal("spark").optional(),
  settledAt: z.string().optional(),
  updatedAt: z.string().optional(),
  rationale: z.string().optional(),
  captureId: z.string().optional(),
  url: z.string().optional(),
  repo: z.string().optional(),
  issueNumber: z.number().int().positive().optional(),
  githubState: z.enum(["open", "closed"]).optional(),
});
export type OverviewExecutionItem = z.output<typeof overviewExecutionItemSchema>;

export const overviewGoalSchema = z.object({
  id: z.string(),
  title: z.string(),
  note: z.string().optional(),
  status: goalStatusSchema,
  summary: z.string().optional(),
  summaryUpdatedAt: z.string().optional(),
  items: z.array(overviewExecutionItemSchema),
});
export type OverviewGoal = z.output<typeof overviewGoalSchema>;

export const visionPrStatusSchema = z.object({
  dispatchId: z.string(),
  state: z.enum([
    "pending-send",
    "waiting-pr",
    "delivery-unknown",
    "pr-open",
    "merged",
    "closed",
    "failed",
  ]),
  botName: z.string().optional(),
  prNumber: z.number().int().positive().optional(),
  prUrl: z.string().optional(),
  error: z.string().optional(),
  updatedAt: z.string(),
});
export type VisionPrStatus = z.output<typeof visionPrStatusSchema>;

export const overviewProjectSchema = z.object({
  key: z.string(),
  label: z.string(),
  order: z.number().int(),
  teamRepo: z.boolean(),
  visionSummary: z.string().optional(),
  hasVision: z.boolean(),
  visionEditMode: z.enum(["direct", "bot-pr", "readonly"]).optional(),
  visionPrStatus: visionPrStatusSchema.optional(),
  primaryMetric: projectMetricSchema.optional(),
  counterMetric: projectMetricSchema.optional(),
  autonomyState: z.enum(["active", "idle", "paused"]),
  autonomyNote: z.string().optional(),
  brakeTripped: z.boolean(),
  brakeConsecutiveNegative: z.number().int().nonnegative(),
  brakeResetAt: z.string().optional(),
  // Absent on hosts that do not accept proposal feedback yet.
  pausedProposalClasses: z.array(pausedProposalClassSchema).optional(),
  openAgentProposals: z.number().int().nonnegative(),
  maxAgentProposals: z.number().int().positive(),
  goals: z.array(overviewGoalSchema),
  githubItems: z.array(overviewExecutionItemSchema),
  githubTruncated: z.boolean().optional(),
  githubError: z.string().optional(),
});
export type OverviewProject = z.output<typeof overviewProjectSchema>;

export const quickCaptureItemSchema = z.object({
  id: z.string(),
  clientRequestId: z.string().optional(),
  text: z.string(),
  status: z.enum(["pending", "queued", "triaged", "failed"]),
  createdAt: z.string(),
  filedProjectKey: z.string().optional(),
  filedProjectLabel: z.string().optional(),
  filedGoalId: z.string().optional(),
  filedGoalTitle: z.string().optional(),
  receiptSummary: z.string().optional(),
  error: z.string().optional(),
});
export type QuickCaptureItem = z.output<typeof quickCaptureItemSchema>;

export const hostProjectOverviewSnapshotSchema = z.object({
  serverId: z.string(),
  hostLabel: z.string(),
  enabled: z.boolean(),
  writeMode: z.enum(["primary", "replica", "readonly"]),
  captureDispatchMode: z.enum(["immediate", "scheduled"]).default("immediate"),
  revision: z.string(),
  humanRevision: z.string().optional(),
  fetchedAtMs: z.number().int().nonnegative(),
  projects: z.array(overviewProjectSchema),
  recentCaptures: z.array(quickCaptureItemSchema),
  captureStatusUnavailable: z.boolean().optional(),
  pendingCaptureCount: z.number().int().nonnegative().optional(),
  nextPendingCaptureRetryAtMs: z.number().int().nonnegative().optional(),
  overviewError: z.string().optional(),
});
export type HostProjectOverviewSnapshot = z.output<typeof hostProjectOverviewSnapshotSchema>;

export function formatOverviewGoalItemCount(
  items: ReadonlyArray<{ readonly status: ExecutionItemStatus }>,
): string | null {
  const active = items.filter((it) => it.status === "open" || it.status === "in-progress");
  if (active.length === 0) return null;
  const inProgress = active.filter((it) => it.status === "in-progress").length;
  if (inProgress === 0) return `${active.length} 项`;
  if (inProgress === active.length) return `${inProgress} 进行中`;
  return `${inProgress} 进行中 · 共 ${active.length} 项`;
}

export function formatQuickCaptureReceipt(
  capture: QuickCaptureItem,
  dispatchMode: "immediate" | "scheduled" = "immediate",
): string {
  const preview = capture.text.replace(/\s+/g, " ").trim().slice(0, 32);
  if (capture.status === "triaged") {
    const dest = [capture.filedProjectLabel, capture.filedGoalTitle].filter(Boolean).join(" · ");
    if (dest) return `已归入 ${dest}：「${preview}」`;
    if (capture.receiptSummary) return `已处理 · ${capture.receiptSummary}：「${preview}」`;
    return `已处理：「${preview}」`;
  }
  if (capture.status === "queued") {
    if (capture.receiptSummary) {
      const cleaned = capture.receiptSummary.replace(/^处理中[：:\s·]+/, "").trim();
      if (!cleaned) return `处理中：「${preview}」`;
      return `处理中 · ${cleaned}：「${preview}」`;
    }
    if (dispatchMode === "scheduled") return `处理中：「${preview}」`;
    return `已记下，交由 Agent 自动归类：「${preview}」`;
  }
  if (capture.status === "failed") {
    return `归类失败：「${preview}」`;
  }
  if (dispatchMode === "scheduled") {
    return `已记入今日闪念，将于每日定时统一处理：「${preview}」`;
  }
  return `已记下，交由 Agent 自动归类：「${preview}」`;
}

export function canonicalMarkdownItemKey(projectKey: string, itemId: string): string {
  return `md:${projectKey.trim().toLowerCase()}:${itemId.trim()}`;
}

export function canonicalGithubItemKey(repo: string, issueNumber: number): string {
  return `gh:${repo.trim().toLowerCase()}#${issueNumber}`;
}

interface LineSpan {
  readonly index: number;
  readonly start: number;
  readonly end: number;
  readonly rawEnd: number;
  readonly text: string;
  readonly eol: string;
}

function scanLines(source: string): LineSpan[] {
  const lines: LineSpan[] = [];
  let offset = 0;
  let index = 0;
  while (offset < source.length) {
    let pos = offset;
    while (pos < source.length && source[pos] !== "\n" && source[pos] !== "\r") {
      pos += 1;
    }
    const contentEnd = pos;
    let rawEnd = pos;
    let eol = "";
    if (pos < source.length) {
      if (source[pos] === "\r" && source[pos + 1] === "\n") {
        rawEnd = pos + 2;
        eol = "\r\n";
      } else if (source[pos] === "\r") {
        rawEnd = pos + 1;
        eol = "\r";
      } else {
        rawEnd = pos + 1;
        eol = "\n";
      }
    }
    lines.push({
      index,
      start: offset,
      end: contentEnd,
      rawEnd,
      text: source.slice(offset, contentEnd),
      eol,
    });
    offset = rawEnd;
    index += 1;
  }
  return lines;
}

function detectEol(source: string): "\r\n" | "\n" {
  return source.includes("\r\n") ? "\r\n" : "\n";
}

interface FenceState {
  readonly char: "`" | "~";
  readonly length: number;
}

function matchFenceOpen(line: string): FenceState | null {
  const m = line.match(/^[ ]{0,3}(`{3,}|~{3,})(.*)$/);
  if (!m) return null;
  const marker = m[1]!;
  const char = marker[0] as "`" | "~";
  const info = m[2] ?? "";
  // CommonMark: backtick fence info string cannot contain backticks.
  if (char === "`" && info.includes("`")) return null;
  return { char, length: marker.length };
}

function isFenceClose(line: string, open: FenceState): boolean {
  const pattern =
    open.char === "`"
      ? new RegExp(`^[ ]{0,3}\`{${open.length},}[ \\t]*$`)
      : new RegExp(`^[ ]{0,3}~{${open.length},}[ \\t]*$`);
  return pattern.test(line);
}

function hasUnclosedCodeFence(text: string): boolean {
  const lines = scanLines(text);
  let fence: FenceState | null = null;
  for (let i = 0; i < lines.length; i += 1) {
    const clean = stripLineZeroBom(lines[i]!.text, i);
    if (fence) {
      if (isFenceClose(clean, fence)) fence = null;
      continue;
    }
    const opened = matchFenceOpen(clean);
    if (opened) fence = opened;
  }
  return fence !== null;
}

function matchAtxHeading(line: string): { level: number; text: string } | null {
  const m = line.match(/^[ ]{0,3}(#{1,6})(?:([ \t]+)(.*))?$/);
  if (!m) return null;
  const level = m[1]!.length;
  let content = (m[3] ?? "").replace(/[ \t]+$/, "");
  // CommonMark §4.2: optional closing # sequence must be preceded by space/tab (or be the entire content).
  if (/^#+$/.test(content)) {
    content = "";
  } else {
    content = content.replace(/[ \t]+#+$/, "").replace(/[ \t]+$/, "");
  }
  return { level, text: content.trim() };
}

function matchSetextUnderline(line: string): 1 | 2 | null {
  if (/^[ ]{0,3}=+[ \t]*$/.test(line)) return 1;
  if (/^[ ]{0,3}-+[ \t]*$/.test(line)) return 2;
  return null;
}

function isSetextParagraphCandidate(prevLine: string | undefined): boolean {
  if (!prevLine) return false;
  const trimmed = prevLine.trim();
  if (!trimmed) return false;
  if (matchAtxHeading(prevLine)) return false;
  if (/^[ ]{0,3}(?:>|[-*+][ \t]|\d+[.)][ \t])/.test(prevLine)) return false;
  return true;
}

function stripLineZeroBom(text: string, lineIndex: number): string {
  return lineIndex === 0 ? text.replace(/^\uFEFF/, "") : text;
}

function findSetextParagraphStart(
  lines: readonly LineSpan[],
  underlineIndex: number,
  minLineIndex: number,
): number {
  let start = underlineIndex - 1;
  if (start < minLineIndex || !isSetextParagraphCandidate(stripLineZeroBom(lines[start]!.text, start))) {
    return -1;
  }
  while (start > minLineIndex) {
    const prevIdx = start - 1;
    const prevText = stripLineZeroBom(lines[prevIdx]!.text, prevIdx);
    if (!isSetextParagraphCandidate(prevText) || matchFenceOpen(prevText) || matchSetextUnderline(prevText)) {
      break;
    }
    start = prevIdx;
  }
  return start;
}
function findFrontmatterEndLine(lines: readonly LineSpan[]): number {
  if (lines.length === 0) return -1;
  const firstText = lines[0]!.text.replace(/^\uFEFF/, "");
  if (!/^---[ \t]*$/.test(firstText)) return -1;
  for (let i = 1; i < lines.length; i += 1) {
    // YAML frontmatter closing delimiters MUST start at column 0; indented --- inside block scalars is content.
    if (/^(?:---|\.\.\.)[ \t]*$/.test(lines[i]!.text)) return i;
  }
  return -1;
}

function normalizeHeadingSpec(spec: string): { level: number; text: string } | null {
  const parsed = matchAtxHeading(spec.trim());
  if (!parsed || !parsed.text) return null;
  return { level: parsed.level, text: parsed.text.replace(/\s+/g, " ").trim() };
}

export type MarkdownSectionLookup =
  | {
      readonly status: "found";
      readonly headingLine: string;
      readonly headingLevel: number;
      readonly sectionStart: number;
      readonly bodyStart: number;
      readonly sectionEnd: number;
      readonly body: string;
      readonly sectionText: string;
    }
  | {
      readonly status: "missing" | "duplicate" | "invalid-heading";
      readonly reason: string;
    };

interface ScannedHeading {
  readonly lineIndex: number;
  readonly endLineIndex: number;
  readonly level: number;
  readonly start: number;
  readonly rawEnd: number;
  readonly text: string;
  readonly cleanLine: string;
  readonly rawLine: string;
  readonly kind: "atx" | "setext";
}

/** Shared CommonMark heading scanner (ATX, Setext, fences, optional line-0 BOM) for both Vision and Overview. */
function scanMarkdownHeadings(
  lines: readonly LineSpan[],
  minLineIndex: number,
  options: { readonly stripLeadingBom?: boolean } = {},
): ScannedHeading[] {
  const headings: ScannedHeading[] = [];
  let fence: FenceState | null = null;
  let blockMinLine = minLineIndex;
  const clean = (text: string, idx: number) =>
    options.stripLeadingBom ? stripLineZeroBom(text, idx) : text;

  for (let i = minLineIndex; i < lines.length; i += 1) {
    const line = lines[i]!;
    const cleanText = clean(line.text, i);
    if (fence) {
      if (isFenceClose(cleanText, fence)) {
        fence = null;
        blockMinLine = i + 1;
      }
      continue;
    }
    const opened = matchFenceOpen(cleanText);
    if (opened) {
      fence = opened;
      continue;
    }
    const atx = matchAtxHeading(cleanText);
    if (atx) {
      headings.push({
        lineIndex: i,
        endLineIndex: i,
        level: atx.level,
        start: line.start,
        rawEnd: line.rawEnd,
        text: atx.text,
        cleanLine: cleanText,
        rawLine: line.text,
        kind: "atx",
      });
      blockMinLine = i + 1;
      continue;
    }
    const setext = matchSetextUnderline(cleanText);
    if (setext && i > blockMinLine) {
      const paraStart = findSetextParagraphStart(lines, i, blockMinLine);
      if (paraStart >= blockMinLine) {
        const paraText = lines
          .slice(paraStart, i)
          .map((l, offset) => clean(l.text, paraStart + offset).trim())
          .join(" ")
          .trim();
        headings.push({
          lineIndex: paraStart,
          endLineIndex: i,
          level: setext,
          start: lines[paraStart]!.start,
          rawEnd: line.rawEnd,
          text: paraText,
          cleanLine: clean(lines[paraStart]!.text, paraStart),
          rawLine: lines[paraStart]!.text,
          kind: "setext",
        });
        blockMinLine = i + 1;
      }
    }
  }
  return headings;
}

export function findMarkdownSection(source: string, sectionHeading: string): MarkdownSectionLookup {
  const target = normalizeHeadingSpec(sectionHeading);
  if (!target) {
    return { status: "invalid-heading", reason: `无效的标题配置：${sectionHeading}` };
  }

  const lines = scanLines(source);
  const fmEnd = findFrontmatterEndLine(lines);
  const allHeadings = scanMarkdownHeadings(lines, Math.max(0, fmEnd + 1), {
    stripLeadingBom: true,
  });
  const matches = allHeadings.filter(
    (h) =>
      h.kind === "atx" &&
      h.level === target.level &&
      h.text.replace(/\s+/g, " ").trim() === target.text,
  );

  if (matches.length === 0) {
    return { status: "missing", reason: `文档中未找到目标章节「${sectionHeading}」` };
  }
  if (matches.length > 1) {
    return { status: "duplicate", reason: `文档中存在多个同名章节「${sectionHeading}」，已停止编辑` };
  }

  const hit = matches[0]!;
  const nextBoundary = allHeadings.find(
    (h) => h.lineIndex > hit.endLineIndex && h.level <= hit.level,
  );
  const sectionEnd = nextBoundary ? nextBoundary.start : source.length;
  return {
    status: "found",
    headingLine: hit.rawLine,
    headingLevel: hit.level,
    sectionStart: hit.start,
    bodyStart: hit.rawEnd,
    sectionEnd,
    body: source.slice(hit.rawEnd, sectionEnd),
    sectionText: source.slice(hit.start, sectionEnd),
  };
}

export function validateSectionBodyIntegrity(
  body: string,
  maxParentHeadingLevel: number,
): { ok: true } | { ok: false; error: string } {
  const lines = scanLines(body);
  let fence: FenceState | null = null;
  let prevLineInBody: string | undefined;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (fence) {
      if (isFenceClose(line.text, fence)) {
        fence = null;
      }
      prevLineInBody = undefined;
      continue;
    }
    const opened = matchFenceOpen(line.text);
    if (opened) {
      fence = opened;
      prevLineInBody = undefined;
      continue;
    }
    const atx = matchAtxHeading(line.text);
    if (atx && atx.level <= maxParentHeadingLevel) {
      return {
        ok: false,
        error: `分节正文不能包含同级或更高级标题（H${atx.level}），请使用 H${maxParentHeadingLevel + 1} 或以下标题`,
      };
    }
    const setext = matchSetextUnderline(line.text);
    if (
      setext &&
      setext <= maxParentHeadingLevel &&
      isSetextParagraphCandidate(prevLineInBody)
    ) {
      return {
        ok: false,
        error: `分节正文不能包含 Setext H${setext} 标题（紧跟文字行的 --- 或 ===）`,
      };
    }
    prevLineInBody = line.text;
  }

  if (fence) {
    return {
      ok: false,
      error: "分节正文存在未闭合的代码围栏（``` 或 ~~~），保存会吞掉后续章节",
    };
  }
  return { ok: true };
}

export function spliceMarkdownSectionBody(
  source: string,
  sectionHeading: string,
  nextBodyRaw: string,
): { ok: true; content: string } | { ok: false; error: string } {
  const found = findMarkdownSection(source, sectionHeading);
  if (found.status !== "found") {
    return { ok: false, error: found.reason };
  }

  const eol = detectEol(source);
  const normalizedBody = nextBodyRaw.replace(/\r\n|\r/g, "\n").replace(/\n/g, eol);
  const integrity = validateSectionBodyIntegrity(normalizedBody, found.headingLevel);
  if (!integrity.ok) {
    return integrity;
  }

  const hasTrailingSection = found.sectionEnd < source.length;
  let finalBody = normalizedBody;
  if (hasTrailingSection && finalBody.length > 0 && !finalBody.endsWith(eol)) {
    finalBody = `${finalBody}${eol}`;
  }
  const headingNeedsEol =
    found.bodyStart === found.sectionStart + found.headingLine.length &&
    finalBody.length > 0 &&
    !finalBody.startsWith(eol);
  const prefix = headingNeedsEol
    ? `${source.slice(0, found.bodyStart)}${eol}`
    : source.slice(0, found.bodyStart);
  const suffix = source.slice(found.sectionEnd);
  const candidate = `${prefix}${finalBody}${suffix}`;

  // Post-splice re-parse verification (B9)
  const reparsed = findMarkdownSection(candidate, sectionHeading);
  if (reparsed.status !== "found") {
    return { ok: false, error: "拼接后章节结构校验失败，已取消写入" };
  }
  if (
    reparsed.sectionStart !== found.sectionStart ||
    candidate.slice(0, reparsed.bodyStart) !== prefix ||
    candidate.slice(reparsed.sectionEnd) !== suffix
  ) {
    return { ok: false, error: "拼接后检测到章节边界越界，已取消写入" };
  }

  return { ok: true, content: candidate };
}

export interface VisionDisplaySection {
  readonly id: string;
  readonly heading: string;
  readonly title: string;
  readonly level: number;
  readonly startOffset: number;
  readonly endOffset: number;
  readonly rawMarkdown: string;
  readonly body: string;
}

export function splitVisionDisplaySections(markdown: string): VisionDisplaySection[] {
  const lines = scanLines(markdown);
  if (lines.length === 0) return [];
  const fmEnd = findFrontmatterEndLine(lines);
  let fence: FenceState | null = null;
  const starts: Array<{ lineIndex: number; level: number; heading: string; title: string }> = [];

  for (let i = Math.max(0, fmEnd + 1); i < lines.length; i += 1) {
    const line = lines[i]!;
    if (fence) {
      if (isFenceClose(line.text, fence)) fence = null;
      continue;
    }
    const opened = matchFenceOpen(line.text);
    if (opened) {
      fence = opened;
      continue;
    }
    const atx = matchAtxHeading(line.text);
    if (atx && atx.level <= 3) {
      starts.push({
        lineIndex: i,
        level: atx.level,
        heading: line.text.trim(),
        title: atx.text || line.text.trim(),
      });
    }
  }

  if (starts.length === 0) {
    return [
      {
        id: "sec-0",
        heading: "",
        title: "全文",
        level: 0,
        startOffset: 0,
        endOffset: markdown.length,
        rawMarkdown: markdown,
        body: markdown,
      },
    ];
  }

  const sections: VisionDisplaySection[] = [];
  const firstLine = lines[starts[0]!.lineIndex]!;
  if (firstLine.start > 0) {
    const lead = markdown.slice(0, firstLine.start);
    if (lead.trim().length > 0) {
      sections.push({
        id: "sec-lead",
        heading: "",
        title: "导语",
        level: 0,
        startOffset: 0,
        endOffset: firstLine.start,
        rawMarkdown: lead,
        body: lead,
      });
    }
  }

  for (let idx = 0; idx < starts.length; idx += 1) {
    const current = starts[idx]!;
    const next = starts[idx + 1];
    const startOffset = lines[current.lineIndex]!.start;
    const bodyStart = lines[current.lineIndex]!.rawEnd;
    const endOffset = next ? lines[next.lineIndex]!.start : markdown.length;
    sections.push({
      id: `sec-${idx + 1}`,
      heading: current.heading,
      title: current.title,
      level: current.level,
      startOffset,
      endOffset,
      rawMarkdown: markdown.slice(startOffset, endOffset),
      body: markdown.slice(bodyStart, endOffset),
    });
  }
  return sections;
}

export interface ParsedOverviewProject {
  readonly key: string;
  readonly label: string;
  readonly startOffset: number;
  readonly headerEndOffset: number;
  readonly endOffset: number;
  readonly visionSummary?: string;
  readonly primaryMetric?: ProjectMetric;
  readonly counterMetric?: ProjectMetric;
  readonly autonomyState: "active" | "idle" | "paused";
  readonly autonomyNote?: string;
  readonly brakeResetAt?: string;
  readonly categoryResets: Readonly<Record<string, string>>;
  readonly categoryResetLine?: { readonly start: number; readonly end: number };
  readonly goals: ParsedOverviewGoal[];
}

export interface ParsedOverviewGoal {
  readonly id: string;
  readonly title: string;
  readonly startOffset: number;
  readonly endOffset: number;
  readonly note?: string;
  readonly status: GoalStatus;
  readonly summary?: string;
  readonly summaryUpdatedAt?: string;
  readonly items: ParsedOverviewItem[];
}

export interface ParsedOverviewItem {
  readonly id: string;
  readonly status: ExecutionItemStatus;
  readonly title: string;
  readonly origin: "human" | "agent";
  readonly autonomy: "auto" | "manual" | "blocked";
  readonly kind: "task" | "proposal" | "idea" | "decision" | "backlog";
  readonly session?: ExecutionItemSessionRef;
  readonly outcome?: ExecutionItemOutcome;
  readonly category?: string;
  readonly track?: "spark";
  readonly settledAt?: string;
  readonly updatedAt?: string;
  readonly rationale?: string;
  readonly captureId?: string;
  readonly url?: string;
  readonly lineIndex: number;
  readonly lineStart: number;
  readonly lineRawEnd: number;
}

export interface ParsedOverviewDocument {
  readonly projects: ParsedOverviewProject[];
  readonly duplicateProjectKeys: string[];
}

const PROJECT_HEADING_RE = /^##\s+(.+?)\s*<!--\s*project:([A-Za-z0-9._-]+)\s*-->\s*$/;
const GOAL_HEADING_RE = /^###\s+\[([A-Za-z0-9._-]+)\]\s+(.+?)\s*$/;
const METRIC_LINE_RE =
  /^-\s+\*\*(主指标|制衡指标|反指标)\*\*\s*[:：]\s*(.+?)(?:\s*<!--\s*metric:(primary|counter)(?:\s+updated:([^\s]+))?\s*-->)?\s*$/;
const AUTONOMY_LINE_RE =
  /^-\s+\*\*自主状态\*\*\s*[:：]\s*(active|idle|paused)(?:\s*[·|]\s*(.+?))?(?:\s*<!--\s*autonomy:status(?:\s+brakeResetAt:([^\s]+))?\s*-->)?\s*$/;
const CATEGORY_RESET_LINE_RE = /^<!--\s*autonomy:category-reset\s+(\{.*\})\s*-->\s*$/;
const VISION_SUMMARY_LINE_RE = /^-\s+\*\*愿景摘要\*\*\s*[:：]\s*(.+?)\s*$/;
const GOAL_NOTE_LINE_RE = /^-\s+\*\*说明\*\*\s*[:：]\s*(.+?)\s*$/;
const GOAL_STATUS_LINE_RE =
  /^-\s+\*\*状态\*\*\s*[:：]\s*(on-track|behind|paused|done)(?:\s*<!--\s*goal-status\s*-->)?\s*$/;
const GOAL_SUMMARY_LINE_RE =
  /^-\s+\*\*简报\*\*\s*[:：]\s*(.+?)(?:\s*<!--\s*goal-summary(?:\s+updated:([^\s]+))?\s*-->)?\s*$/;
const EXEC_ITEM_LINE_RE =
  /^-\s+\[([A-Za-z0-9._-]+)\]\s+\[(open|in-progress|done|dropped)\]\s+(.+?)(?:\s*<!--\s*meta:(\{.*?\})\s*-->)?\s*$/;

function parseMetricText(rawText: string, updatedAt?: string): ProjectMetric {
  const parts = rawText
    .split(/\s*[·|]\s*/)
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length >= 3) {
    return {
      name: parts[0]!,
      value: parts[1]!,
      delta: parts.slice(2).join(" · "),
      ...(updatedAt ? { updatedAt } : {}),
    };
  }
  if (parts.length === 2) {
    return {
      name: parts[0]!,
      value: parts[1]!,
      ...(updatedAt ? { updatedAt } : {}),
    };
  }
  return {
    name: "",
    value: rawText.trim(),
    ...(updatedAt ? { updatedAt } : {}),
  };
}

function parseSessionRef(raw: unknown): ExecutionItemSessionRef | undefined {
  if (typeof raw !== "string") return undefined;
  const slash = raw.indexOf("/");
  if (slash <= 0 || slash === raw.length - 1) return undefined;
  const serverId = raw.slice(0, slash).trim();
  const agentId = raw.slice(slash + 1).trim();
  return serverId && agentId ? { serverId, agentId } : undefined;
}

export const UNCATEGORIZED_PROPOSAL_CLASS = "未分类";
export const MAX_PROPOSAL_CATEGORY_LENGTH = 40;

function cleanCategory(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  return (
    sanitizeSingleLineText(raw).replace(/\s+/g, " ").slice(0, MAX_PROPOSAL_CATEGORY_LENGTH).trim() || undefined
  );
}

export function proposalClassKey(category: string | undefined): string {
  return (cleanCategory(category) ?? UNCATEGORIZED_PROPOSAL_CLASS).toLowerCase();
}

function parseCategoryResets(rawJson: string): Record<string, string> {
  try {
    const parsed: unknown = JSON.parse(rawJson);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return Object.fromEntries(
      Object.entries(parsed).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
    );
  } catch {
    return {};
  }
}

function parseItemMeta(rawJson: string | undefined): {
  origin: "human" | "agent";
  autonomy: "auto" | "manual" | "blocked";
  kind: "task" | "proposal" | "idea" | "decision" | "backlog";
  session?: ExecutionItemSessionRef;
  outcome?: ExecutionItemOutcome;
  category?: string;
  track?: "spark";
  settledAt?: string;
  updatedAt?: string;
  rationale?: string;
  captureId?: string;
  url?: string;
} {
  let obj: Record<string, unknown> = {};
  if (rawJson) {
    try {
      const parsed = JSON.parse(rawJson);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        obj = parsed as Record<string, unknown>;
      }
    } catch {
      obj = {};
    }
  }
  const origin = obj.origin === "agent" ? "agent" : "human";
  const autonomy =
    obj.autonomy === "auto" || obj.autonomy === "blocked" ? obj.autonomy : "manual";
  const kind =
    obj.kind === "task" ||
    obj.kind === "proposal" ||
    obj.kind === "idea" ||
    obj.kind === "decision" ||
    obj.kind === "backlog"
      ? obj.kind
      : "task";
  const outcome = executionItemOutcomeSchema.safeParse(obj.outcome).data;
  return {
    origin,
    autonomy,
    kind,
    session: parseSessionRef(obj.session),
    outcome,
    category: cleanCategory(obj.category),
    track: obj.track === "spark" ? "spark" : undefined,
    settledAt: typeof obj.settledAt === "string" ? obj.settledAt : undefined,
    updatedAt: typeof obj.updated === "string" ? obj.updated : typeof obj.updatedAt === "string" ? obj.updatedAt : undefined,
    rationale: typeof obj.rationale === "string" ? obj.rationale : undefined,
    captureId: typeof obj.captureId === "string" ? obj.captureId : undefined,
    url: typeof obj.url === "string" ? obj.url : undefined,
  };
}

export function parseOverviewMarkdown(source: string): ParsedOverviewDocument {
  const lines = scanLines(source);
  const fmEnd = findFrontmatterEndLine(lines);
  // Keep stripLeadingBom=false so overview mutations never expand baseline deletion scope to BOM-prefixed headers.
  const allHeadings = scanMarkdownHeadings(lines, Math.max(0, fmEnd + 1), {
    stripLeadingBom: false,
  });
  const h2Bounds = allHeadings.filter((h) => h.level <= 2);

  const projects: ParsedOverviewProject[] = [];
  const seenKeys = new Set<string>();
  const duplicateProjectKeys: string[] = [];

  for (let b = 0; b < h2Bounds.length; b += 1) {
    const bound = h2Bounds[b]!;
    if (bound.kind !== "atx" || bound.level !== 2) continue;
    const pm = bound.cleanLine.match(PROJECT_HEADING_RE);
    if (!pm) continue;
    const label = pm[1]!.trim();
    const key = pm[2]!.trim();
    if (seenKeys.has(key)) {
      duplicateProjectKeys.push(key);
    }
    seenKeys.add(key);

    const endLineIndex = b + 1 < h2Bounds.length ? h2Bounds[b + 1]!.lineIndex : lines.length;
    const endOffset = b + 1 < h2Bounds.length ? h2Bounds[b + 1]!.start : source.length;

    let visionSummary: string | undefined;
    let primaryMetric: ProjectMetric | undefined;
    let counterMetric: ProjectMetric | undefined;
    let autonomyState: "active" | "idle" | "paused" = "idle";
    let autonomyNote: string | undefined;
    let brakeResetAt: string | undefined;
    let categoryResets: Record<string, string> = {};
    let categoryResetLine: { start: number; end: number } | undefined;

    const h3Bounds = allHeadings.filter(
      (h) => h.lineIndex > bound.endLineIndex && h.lineIndex < endLineIndex && h.level <= 3,
    );
    const goalStarts: Array<{ lineIndex: number; id: string; title: string; start: number }> = [];
    for (const h of h3Bounds) {
      if (h.kind !== "atx" || h.level !== 3) continue;
      const gm = h.cleanLine.match(GOAL_HEADING_RE);
      if (gm) {
        goalStarts.push({
          lineIndex: h.lineIndex,
          id: gm[1]!.trim(),
          title: gm[2]!.trim(),
          start: h.start,
        });
      }
    }

    const headerEndLine = h3Bounds.length > 0 ? h3Bounds[0]!.lineIndex : endLineIndex;
    const headerEndOffset = h3Bounds.length > 0 ? h3Bounds[0]!.start : endOffset;
    let headerFence: FenceState | null = null;
    for (let i = bound.endLineIndex + 1; i < headerEndLine; i += 1) {
      const text = stripLineZeroBom(lines[i]!.text, i);
      if (headerFence) {
        if (isFenceClose(text, headerFence)) headerFence = null;
        continue;
      }
      const opened = matchFenceOpen(text);
      if (opened) {
        headerFence = opened;
        continue;
      }
      const vm = text.match(VISION_SUMMARY_LINE_RE);
      if (vm) {
        visionSummary = vm[1]!.trim();
        continue;
      }
      const mm = text.match(METRIC_LINE_RE);
      if (mm) {
        const kind = mm[3] ?? (mm[1] === "主指标" ? "primary" : "counter");
        const parsedMetric = parseMetricText(mm[2]!, mm[4]);
        if (kind === "primary") primaryMetric = parsedMetric;
        else counterMetric = parsedMetric;
        continue;
      }
      const am = text.match(AUTONOMY_LINE_RE);
      if (am) {
        autonomyState = am[1] as "active" | "idle" | "paused";
        autonomyNote = am[2]?.trim() || undefined;
        brakeResetAt = am[3]?.trim() || undefined;
        continue;
      }
      const cm = text.match(CATEGORY_RESET_LINE_RE);
      if (cm) {
        categoryResets = parseCategoryResets(cm[1]!);
        categoryResetLine = { start: lines[i]!.start, end: lines[i]!.end };
      }
    }

    const goals: ParsedOverviewGoal[] = [];
    for (let g = 0; g < goalStarts.length; g += 1) {
      const gs = goalStarts[g]!;
      // H10: End each goal block at the next H3 (or higher) heading so plain ### subsections are never swallowed.
      const nextH3 = h3Bounds.find((h) => h.lineIndex > gs.lineIndex);
      const gEndLine = nextH3 ? nextH3.lineIndex : endLineIndex;
      const gEndOffset = nextH3 ? nextH3.start : endOffset;

      let note: string | undefined;
      let status: GoalStatus = "on-track";
      let summary: string | undefined;
      let summaryUpdatedAt: string | undefined;
      const items: ParsedOverviewItem[] = [];

      let gFence: FenceState | null = null;
      for (let i = gs.lineIndex + 1; i < gEndLine; i += 1) {
        const line = lines[i]!;
        if (gFence) {
          if (isFenceClose(line.text, gFence)) gFence = null;
          continue;
        }
        const opened = matchFenceOpen(line.text);
        if (opened) {
          gFence = opened;
          continue;
        }
        const nm = line.text.match(GOAL_NOTE_LINE_RE);
        if (nm) {
          note = nm[1]!.trim();
          continue;
        }
        const sm = line.text.match(GOAL_STATUS_LINE_RE);
        if (sm) {
          status = sm[1] as GoalStatus;
          continue;
        }
        const sumM = line.text.match(GOAL_SUMMARY_LINE_RE);
        if (sumM) {
          summary = sumM[1]!.trim();
          summaryUpdatedAt = sumM[2]?.trim() || undefined;
          continue;
        }
        const im = line.text.match(EXEC_ITEM_LINE_RE);
        if (im) {
          const meta = parseItemMeta(im[4]);
          items.push({
            id: im[1]!.trim(),
            status: im[2] as ExecutionItemStatus,
            title: im[3]!.trim(),
            ...meta,
            lineIndex: i,
            lineStart: line.start,
            lineRawEnd: line.rawEnd,
          });
        }
      }

      goals.push({
        id: gs.id,
        title: gs.title,
        startOffset: gs.start,
        endOffset: gEndOffset,
        note,
        status,
        summary,
        summaryUpdatedAt,
        items,
      });
    }

    projects.push({
      key,
      label,
      startOffset: bound.start,
      headerEndOffset,
      endOffset,
      visionSummary,
      primaryMetric,
      counterMetric,
      autonomyState,
      autonomyNote,
      brakeResetAt,
      categoryResets,
      categoryResetLine,
      goals,
    });
  }

  return { projects, duplicateProjectKeys };
}

function sanitizeSingleLineText(value: string): string {
  return value.replace(/\r?\n/g, " ").replace(/<!--/g, "").replace(/-->/g, "").trim();
}

export function formatExecutionItemLine(item: {
  readonly id: string;
  readonly status: ExecutionItemStatus;
  readonly title: string;
  readonly origin: "human" | "agent";
  readonly autonomy: "auto" | "manual" | "blocked";
  readonly kind: "task" | "proposal" | "idea" | "decision" | "backlog";
  readonly session?: ExecutionItemSessionRef;
  readonly outcome?: ExecutionItemOutcome;
  readonly category?: string;
  readonly track?: "spark";
  readonly settledAt?: string;
  readonly updatedAt?: string;
  readonly rationale?: string;
  readonly captureId?: string;
  readonly url?: string;
}): string {
  const meta: Record<string, unknown> = {
    origin: item.origin,
    autonomy: item.autonomy,
    kind: item.kind,
  };
  if (item.session) meta.session = `${item.session.serverId}/${item.session.agentId}`;
  const category = cleanCategory(item.category);
  if (category) meta.category = category;
  if (item.track) meta.track = item.track;
  if (item.outcome) meta.outcome = item.outcome;
  if (item.settledAt) meta.settledAt = item.settledAt;
  if (item.updatedAt) meta.updated = item.updatedAt;
  if (item.rationale) meta.rationale = sanitizeSingleLineText(item.rationale).slice(0, 240);
  if (item.captureId) meta.captureId = item.captureId;
  if (item.url) meta.url = item.url;
  const title = sanitizeSingleLineText(item.title) || "Untitled";
  return `- [${item.id}] [${item.status}] ${title} <!-- meta:${JSON.stringify(meta)} -->`;
}

function findUniqueProject(
  doc: ParsedOverviewDocument,
  projectKey: string,
): { ok: true; project: ParsedOverviewProject } | { ok: false; error: string } {
  const matches = doc.projects.filter((p) => p.key === projectKey);
  if (matches.length === 0) {
    return { ok: false, error: `未找到项目区块（${projectKey}）` };
  }
  if (matches.length > 1) {
    return { ok: false, error: `存在重复的项目区块（${projectKey}），已停止写入` };
  }
  return { ok: true, project: matches[0]! };
}

function findUniqueGoal(
  project: ParsedOverviewProject,
  goalId: string,
): { ok: true; goal: ParsedOverviewGoal } | { ok: false; error: string } {
  const matches = project.goals.filter((g) => g.id === goalId);
  if (matches.length === 0) {
    return { ok: false, error: `目标不存在或已被删除（${goalId}）` };
  }
  if (matches.length > 1) {
    return { ok: false, error: `存在重复的目标 ID（${goalId}），已停止写入` };
  }
  return { ok: true, goal: matches[0]! };
}

export function addGoalInOverviewMarkdown(
  source: string,
  params: {
    readonly projectKey: string;
    readonly projectLabel: string;
    readonly goalId: string;
    readonly title: string;
    readonly note?: string;
  },
): { ok: true; content: string } | { ok: false; error: string } {
  const cleanTitle = sanitizeSingleLineText(params.title);
  if (!cleanTitle) return { ok: false, error: "目标标题不能为空" };
  if (!/^[A-Za-z0-9._-]+$/.test(params.goalId)) {
    return { ok: false, error: "目标 ID 包含非法字符" };
  }

  const eol = detectEol(source);
  const doc = parseOverviewMarkdown(source);
  const existing = doc.projects.filter((p) => p.key === params.projectKey);
  if (existing.length > 1) {
    return { ok: false, error: `存在重复的项目区块（${params.projectKey}）` };
  }

  const cleanNote = params.note ? sanitizeSingleLineText(params.note) : "";
  const goalBlockLines = [
    `### [${params.goalId}] ${cleanTitle}`,
    ...(cleanNote ? [`- **说明**: ${cleanNote}`] : []),
    "- **状态**: on-track <!-- goal-status -->",
  ];
  const goalBlock = goalBlockLines.join(eol);

  if (existing.length === 0) {
    const label = sanitizeSingleLineText(params.projectLabel) || params.projectKey;
    const prefix = source.length === 0 ? "" : source.endsWith(`${eol}${eol}`) ? source : source.endsWith(eol) ? `${source}${eol}` : `${source}${eol}${eol}`;
    const section = [
      `## ${label} <!-- project:${params.projectKey} -->`,
      "- **自主状态**: idle <!-- autonomy:status -->",
      "",
      goalBlock,
      "",
    ].join(eol);
    return { ok: true, content: `${prefix}${section}` };
  }

  const project = existing[0]!;
  if (project.goals.some((g) => g.id === params.goalId)) {
    return { ok: false, error: `目标 ID 已存在（${params.goalId}）` };
  }

  const before = source.slice(0, project.endOffset).replace(/(?:\r\n|\n|\r)+$/, "");
  const after = source.slice(project.endOffset);
  const separator = after.length > 0 ? `${eol}${eol}` : eol;
  return {
    ok: true,
    content: `${before}${eol}${eol}${goalBlock}${separator}${after}`,
  };
}

export function updateGoalInOverviewMarkdown(
  source: string,
  params: {
    readonly projectKey: string;
    readonly goalId: string;
    readonly title: string;
    readonly note?: string | null;
  },
): { ok: true; content: string } | { ok: false; error: string } {
  const cleanTitle = sanitizeSingleLineText(params.title);
  if (!cleanTitle) return { ok: false, error: "目标标题不能为空" };
  const eol = detectEol(source);
  const doc = parseOverviewMarkdown(source);
  const projRes = findUniqueProject(doc, params.projectKey);
  if (!projRes.ok) return projRes;
  const goalRes = findUniqueGoal(projRes.project, params.goalId);
  if (!goalRes.ok) return goalRes;

  const goal = goalRes.goal;
  const rawBlock = source.slice(goal.startOffset, goal.endOffset);
  const blockLines = scanLines(rawBlock);
  if (blockLines.length === 0) return { ok: false, error: "目标区块为空" };

  const outChunks: string[] = [];
  const headingEol = blockLines[0]!.eol || eol;
  outChunks.push(`### [${goal.id}] ${cleanTitle}${headingEol}`);

  const cleanNote =
    params.note === undefined
      ? undefined
      : params.note === null
        ? ""
        : sanitizeSingleLineText(params.note);
  let noteHandled = false;
  let blockFence: FenceState | null = null;

  for (let i = 1; i < blockLines.length; i += 1) {
    const line = blockLines[i]!;
    if (blockFence) {
      if (isFenceClose(line.text, blockFence)) blockFence = null;
      outChunks.push(`${line.text}${line.eol}`);
      continue;
    }
    const opened = matchFenceOpen(line.text);
    if (opened) {
      blockFence = opened;
      outChunks.push(`${line.text}${line.eol}`);
      continue;
    }
    if (GOAL_NOTE_LINE_RE.test(line.text)) {
      noteHandled = true;
      if (cleanNote === undefined) {
        outChunks.push(`${line.text}${line.eol}`);
      } else if (cleanNote.length > 0) {
        outChunks.push(`- **说明**: ${cleanNote}${line.eol || headingEol}`);
      }
      continue;
    }
    outChunks.push(`${line.text}${line.eol}`);
  }

  if (!noteHandled && cleanNote && cleanNote.length > 0) {
    outChunks.splice(1, 0, `- **说明**: ${cleanNote}${headingEol}`);
  }

  let rebuilt = outChunks.join("");
  if (goal.endOffset < source.length && rebuilt.length > 0 && !/(?:\r\n|\n|\r)$/.test(rebuilt)) {
    rebuilt = `${rebuilt}${eol}`;
  }
  return {
    ok: true,
    content: `${source.slice(0, goal.startOffset)}${rebuilt}${source.slice(goal.endOffset)}`,
  };
}

/** BOM-aware read-only check for duplicate project keys (guards snapshot & dispatch without expanding delete scope). */
export function findOverviewDuplicateProjectKeys(source: string): string[] {
  const lines = scanLines(source);
  const fmEnd = findFrontmatterEndLine(lines);
  const allHeadings = scanMarkdownHeadings(lines, Math.max(0, fmEnd + 1), {
    stripLeadingBom: true,
  });
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const h of allHeadings) {
    if (h.kind !== "atx" || h.level !== 2) continue;
    const pm = h.cleanLine.match(PROJECT_HEADING_RE);
    if (!pm) continue;
    const key = pm[2]!.trim();
    if (seen.has(key)) duplicates.add(key);
    seen.add(key);
  }
  return Array.from(duplicates);
}

/** Counts goal headings matching goalId within the baseline ATX-H2 project span (outside fences) so delete never expands scope. */
function countGoalHeadingsInAtxProjectSpan(
  source: string,
  projectKey: string,
  goalId: string,
): number {
  const lines = scanLines(source);
  const fmEnd = findFrontmatterEndLine(lines);
  let fence: FenceState | null = null;
  const h2Bounds: Array<{ lineIndex: number; text: string }> = [];
  for (let i = Math.max(0, fmEnd + 1); i < lines.length; i += 1) {
    const line = lines[i]!;
    if (fence) {
      if (isFenceClose(line.text, fence)) fence = null;
      continue;
    }
    const opened = matchFenceOpen(line.text);
    if (opened) {
      fence = opened;
      continue;
    }
    const atx = matchAtxHeading(line.text);
    if (atx && atx.level <= 2) {
      h2Bounds.push({ lineIndex: i, text: line.text });
    }
  }
  const projectIndices: number[] = [];
  for (let b = 0; b < h2Bounds.length; b += 1) {
    const pm = h2Bounds[b]!.text.match(PROJECT_HEADING_RE);
    if (pm && pm[2]!.trim() === projectKey) {
      projectIndices.push(b);
    }
  }
  if (projectIndices.length !== 1) return 0;
  const b = projectIndices[0]!;
  const startLine = h2Bounds[b]!.lineIndex + 1;
  const endLine = b + 1 < h2Bounds.length ? h2Bounds[b + 1]!.lineIndex : lines.length;
  let innerFence: FenceState | null = null;
  let count = 0;
  for (let i = startLine; i < endLine; i += 1) {
    const line = lines[i]!;
    if (innerFence) {
      if (isFenceClose(line.text, innerFence)) innerFence = null;
      continue;
    }
    const opened = matchFenceOpen(line.text);
    if (opened) {
      innerFence = opened;
      continue;
    }
    const gm = line.text.match(GOAL_HEADING_RE);
    if (gm && gm[1]!.trim() === goalId) {
      count += 1;
    }
  }
  return count;
}

export function deleteGoalInOverviewMarkdown(
  source: string,
  params: { readonly projectKey: string; readonly goalId: string },
): { ok: true; content: string } | { ok: false; error: string } {
  const eol = detectEol(source);
  const doc = parseOverviewMarkdown(source);
  const projRes = findUniqueProject(doc, params.projectKey);
  if (!projRes.ok) return projRes;
  const goalRes = findUniqueGoal(projRes.project, params.goalId);
  if (!goalRes.ok) return goalRes;

  // Reject if baseline ATX project span sees missing or duplicate goal IDs (e.g., across Setext split or NBSP heading).
  if (countGoalHeadingsInAtxProjectSpan(source, params.projectKey, params.goalId) !== 1) {
    return {
      ok: false,
      error: `存在重复或结构歧义的目标 ID（${params.goalId}），已停止删除以防误删`,
    };
  }

  const rawBefore = source.slice(0, goalRes.goal.startOffset);
  const rawAfter = source.slice(goalRes.goal.endOffset);
  // Match baseline (?:\r?\n)+$ so bare CR characters before the goal are never stripped.
  const before = rawBefore.replace(/(?:\r?\n)+$/, "");
  // Keep rawAfter byte-for-byte intact; only normalize the boundary separator before it.
  if (rawAfter.length === 0) {
    return { ok: true, content: `${before}${eol}` };
  }
  const leadBreaks = rawAfter.match(/^(?:\r?\n)+/);
  const separator = leadBreaks ? "" : `${eol}${eol}`;
  const keepBeforeBreak = leadBreaks ? eol : "";
  return { ok: true, content: `${before}${keepBeforeBreak}${separator}${rawAfter}` };
}

export function reorderGoalsInOverviewMarkdown(
  source: string,
  params: { readonly projectKey: string; readonly orderedGoalIds: readonly string[] },
): { ok: true; content: string } | { ok: false; error: string } {
  const doc = parseOverviewMarkdown(source);
  const projRes = findUniqueProject(doc, params.projectKey);
  if (!projRes.ok) return projRes;
  const goals = projRes.project.goals;

  // Validate unclosed fences and goal-set parity BEFORE any early return (an unclosed fence in goal 1 can hide goal 2!).
  if (hasUnclosedCodeFence(source.slice(projRes.project.startOffset, projRes.project.endOffset))) {
    return {
      ok: false,
      error: "项目区块包含未闭合的代码块，已停止重排以免吞掉后续内容，请先闭合代码块",
    };
  }
  const byId = new Map(goals.map((g) => [g.id, g]));
  if (
    params.orderedGoalIds.length !== goals.length ||
    new Set(params.orderedGoalIds).size !== goals.length ||
    params.orderedGoalIds.some((id) => !byId.has(id))
  ) {
    return { ok: false, error: "排序列表与当前目标集合不匹配" };
  }
  if (goals.length <= 1) return { ok: true, content: source };

  // Permute goal bodies strictly inside their existing slots so non-goal blocks between goals stay byte-identical.
  const slots = goals.map((g) => {
    const raw = source.slice(g.startOffset, g.endOffset);
    const body = raw.replace(/(?:\r\n|\n|\r)+$/, "");
    return {
      id: g.id,
      startOffset: g.startOffset,
      endOffset: g.endOffset,
      body,
      sep: raw.slice(body.length),
    };
  });
  for (const slot of slots) {
    if (hasUnclosedCodeFence(slot.body)) {
      return {
        ok: false,
        error: `目标区块（${slot.id}）包含未闭合的代码块，已停止重排以免吞掉后续内容，请先闭合代码块`,
      };
    }
  }
  const bodyById = new Map(goals.map((g, idx) => [g.id, slots[idx]!.body]));

  const chunks: string[] = [];
  let cursor = 0;
  for (let i = 0; i < slots.length; i += 1) {
    const slot = slots[i]!;
    chunks.push(source.slice(cursor, slot.startOffset));
    chunks.push(bodyById.get(params.orderedGoalIds[i]!)!);
    chunks.push(slot.sep);
    cursor = slot.endOffset;
  }
  chunks.push(source.slice(cursor));
  const nextContent = chunks.join("");

  // Post-verify re-parsed structure so unclosed fences or malformed boundaries can never swallow goals.
  const verifiedDoc = parseOverviewMarkdown(nextContent);
  const verifiedProj = verifiedDoc.projects.find((p) => p.key === params.projectKey);
  const verifiedIds = verifiedProj?.goals.map((g) => g.id) ?? [];
  if (
    verifiedDoc.projects.length !== doc.projects.length ||
    verifiedIds.length !== params.orderedGoalIds.length ||
    verifiedIds.some((id, idx) => id !== params.orderedGoalIds[idx])
  ) {
    return {
      ok: false,
      error: "重排后的 Markdown 结构校验未通过，已停止写入以防内容丢失",
    };
  }
  return {
    ok: true,
    content: nextContent,
  };
}

export function patchGoalAgentFieldsInOverviewMarkdown(
  source: string,
  params: {
    readonly projectKey: string;
    readonly goalId: string;
    readonly status?: GoalStatus;
    readonly summary?: string;
    readonly updatedAt?: string;
  },
): { ok: true; content: string } | { ok: false; error: string } {
  const eol = detectEol(source);
  const doc = parseOverviewMarkdown(source);
  const projRes = findUniqueProject(doc, params.projectKey);
  if (!projRes.ok) return projRes;
  const goalRes = findUniqueGoal(projRes.project, params.goalId);
  if (!goalRes.ok) return goalRes;

  const goal = goalRes.goal;
  const rawBlock = source.slice(goal.startOffset, goal.endOffset);
  const blockLines = scanLines(rawBlock);
  const headingEol = blockLines[0]?.eol || eol;
  const outChunks: string[] = [];
  let statusDone = false;
  let summaryDone = false;
  let blockFence: FenceState | null = null;

  const summaryText =
    params.summary !== undefined
      ? `- **简报**: ${sanitizeSingleLineText(params.summary)} <!-- goal-summary${params.updatedAt ? ` updated:${params.updatedAt}` : ""} -->`
      : null;

  for (let i = 0; i < blockLines.length; i += 1) {
    const line = blockLines[i]!;
    if (i > 0) {
      if (blockFence) {
        if (isFenceClose(line.text, blockFence)) blockFence = null;
        outChunks.push(`${line.text}${line.eol}`);
        continue;
      }
      const opened = matchFenceOpen(line.text);
      if (opened) {
        blockFence = opened;
        outChunks.push(`${line.text}${line.eol}`);
        continue;
      }
      if (params.status && GOAL_STATUS_LINE_RE.test(line.text)) {
        outChunks.push(`- **状态**: ${params.status} <!-- goal-status -->${line.eol || headingEol}`);
        statusDone = true;
        continue;
      }
      if (summaryText && GOAL_SUMMARY_LINE_RE.test(line.text)) {
        outChunks.push(`${summaryText}${line.eol || headingEol}`);
        summaryDone = true;
        continue;
      }
    }
    outChunks.push(`${line.text}${line.eol}`);
  }

  let insertAt = 1;
  while (
    insertAt < outChunks.length &&
    (GOAL_NOTE_LINE_RE.test(outChunks[insertAt]!.replace(/(?:\r\n|\n|\r)$/, "")) ||
      GOAL_STATUS_LINE_RE.test(outChunks[insertAt]!.replace(/(?:\r\n|\n|\r)$/, "")))
  ) {
    insertAt += 1;
  }
  if (params.status && !statusDone) {
    outChunks.splice(insertAt, 0, `- **状态**: ${params.status} <!-- goal-status -->${headingEol}`);
    insertAt += 1;
  }
  if (summaryText && !summaryDone) {
    outChunks.splice(insertAt, 0, `${summaryText}${headingEol}`);
  }

  let rebuilt = outChunks.join("");
  if (goal.endOffset < source.length && rebuilt.length > 0 && !/(?:\r\n|\n|\r)$/.test(rebuilt)) {
    rebuilt = `${rebuilt}${eol}`;
  }
  return {
    ok: true,
    content: `${source.slice(0, goal.startOffset)}${rebuilt}${source.slice(goal.endOffset)}`,
  };
}

export function upsertExecutionItemInOverviewMarkdown(
  source: string,
  params: {
    readonly projectKey: string;
    readonly goalId: string;
    readonly item: {
      readonly id: string;
      readonly status: ExecutionItemStatus;
      readonly title: string;
      readonly origin: "human" | "agent";
      readonly autonomy: "auto" | "manual" | "blocked";
      readonly kind: "task" | "proposal" | "idea" | "decision" | "backlog";
      readonly session?: ExecutionItemSessionRef;
      readonly outcome?: ExecutionItemOutcome;
      readonly category?: string;
      readonly track?: "spark";
      readonly settledAt?: string;
      readonly updatedAt?: string;
      readonly rationale?: string;
      readonly captureId?: string;
      readonly url?: string;
    };
  },
): { ok: true; content: string; effectiveItemId: string } | { ok: false; error: string } {
  const eol = detectEol(source);
  const doc = parseOverviewMarkdown(source);
  const projRes = findUniqueProject(doc, params.projectKey);
  if (!projRes.ok) return projRes;
  const goalRes = findUniqueGoal(projRes.project, params.goalId);
  if (!goalRes.ok) return goalRes;

  const goal = goalRes.goal;
  const existing =
    (params.item.captureId
      ? goal.items.find((it) => it.captureId === params.item.captureId)
      : undefined) ?? goal.items.find((it) => it.id === params.item.id);

  const effectiveId = existing?.id ?? params.item.id;
  const formatted = formatExecutionItemLine({ ...params.item, id: effectiveId });

  if (existing) {
    const rawLine = source.slice(existing.lineStart, existing.lineRawEnd);
    const lineEolMatch = rawLine.match(/(\r\n|\n|\r)$/);
    const lineEol = lineEolMatch ? lineEolMatch[1]! : "";
    return {
      ok: true,
      effectiveItemId: effectiveId,
      content: `${source.slice(0, existing.lineStart)}${formatted}${lineEol}${source.slice(existing.lineRawEnd)}`,
    };
  }

  const rawBlock = source.slice(goal.startOffset, goal.endOffset);
  const trimmedBlock = rawBlock.replace(/(?:\r\n|\n|\r)+$/, "");
  const trailing = rawBlock.slice(trimmedBlock.length);
  const afterSep = trailing.length > 0 ? trailing : eol;
  return {
    ok: true,
    effectiveItemId: effectiveId,
    content: `${source.slice(0, goal.startOffset)}${trimmedBlock}${eol}${formatted}${afterSep}${source.slice(goal.endOffset)}`,
  };
}

export function resetProjectBrakeInOverviewMarkdown(
  source: string,
  params: { readonly projectKey: string; readonly resetAt: string },
): { ok: true; content: string } | { ok: false; error: string } {
  const eol = detectEol(source);
  const doc = parseOverviewMarkdown(source);
  const projRes = findUniqueProject(doc, params.projectKey);
  if (!projRes.ok) return projRes;

  const proj = projRes.project;
  const headerEnd = proj.headerEndOffset;
  const rawHeader = source.slice(proj.startOffset, headerEnd);
  const lines = scanLines(rawHeader);
  let replaced = false;
  let fence: FenceState | null = null;
  const out: string[] = [];

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const cleanText = proj.startOffset === 0 ? stripLineZeroBom(line.text, i) : line.text;
    if (i > 0) {
      if (fence) {
        if (isFenceClose(cleanText, fence)) fence = null;
        out.push(`${line.text}${line.eol}`);
        continue;
      }
      const opened = matchFenceOpen(cleanText);
      if (opened) {
        fence = opened;
        out.push(`${line.text}${line.eol}`);
        continue;
      }
      const m = cleanText.match(AUTONOMY_LINE_RE);
      if (m) {
        const notePart = m[2]?.trim() ? ` · ${m[2].trim()}` : "";
        out.push(`- **自主状态**: active${notePart} <!-- autonomy:status brakeResetAt:${params.resetAt} -->${line.eol || eol}`);
        replaced = true;
        continue;
      }
    }
    out.push(`${line.text}${line.eol}`);
  }
  if (!replaced) {
    const insertEol = lines[0]?.eol || eol;
    if (out.length > 0 && !/(?:\r\n|\n|\r)$/.test(out[0]!)) {
      out[0] = `${out[0]}${insertEol}`;
    }
    out.splice(1, 0, `- **自主状态**: active <!-- autonomy:status brakeResetAt:${params.resetAt} -->${insertEol}`);
  }

  return {
    ok: true,
    content: `${source.slice(0, proj.startOffset)}${out.join("")}${source.slice(headerEnd)}`,
  };
}

/** Records that one proposal class may resume, without touching the project-wide brake. */
export function resetProposalClassInOverviewMarkdown(
  source: string,
  params: { readonly projectKey: string; readonly category: string; readonly resetAt: string },
): { ok: true; content: string } | { ok: false; error: string } {
  const projRes = findUniqueProject(parseOverviewMarkdown(source), params.projectKey);
  if (!projRes.ok) return projRes;
  const proj = projRes.project;
  const resets = { ...proj.categoryResets, [proposalClassKey(params.category)]: params.resetAt };
  const line = `<!-- autonomy:category-reset ${JSON.stringify(resets)} -->`;
  if (proj.categoryResetLine) {
    const { start, end } = proj.categoryResetLine;
    return { ok: true, content: `${source.slice(0, start)}${line}${source.slice(end)}` };
  }
  const heading = scanLines(source.slice(proj.startOffset))[0]!;
  const insertAt = proj.startOffset + heading.rawEnd;
  const eol = heading.eol || detectEol(source);
  return {
    ok: true,
    content: `${source.slice(0, insertAt)}${heading.eol ? "" : eol}${line}${eol}${source.slice(insertAt)}`,
  };
}

export interface AutonomySignalItem {
  readonly id: string;
  readonly origin: "human" | "agent";
  readonly autonomy: "auto" | "manual" | "blocked";
  readonly kind: "task" | "proposal" | "idea" | "decision" | "backlog";
  readonly status: ExecutionItemStatus;
  readonly outcome?: ExecutionItemOutcome;
  readonly category?: string;
  readonly settledAt?: string;
}

const BRAKE_STREAK = 2;

type AutonomySignal = "negative" | "positive" | "neutral";

/** Regressions and abandoned autonomous work count against the project; declining a proposal never does. */
function projectSignal(item: AutonomySignalItem): AutonomySignal {
  switch (item.outcome) {
    case "reverted":
      return "negative";
    case "dropped":
      return item.kind === "proposal" || item.kind === "idea" ? "neutral" : "negative";
    case "adopted":
    case "adjusted":
      return "positive";
    default:
      return "neutral";
  }
}

function proposalClassSignal(item: AutonomySignalItem): AutonomySignal {
  switch (item.outcome) {
    case "low_quality_noise":
      return "negative";
    case "adopted":
    case "adjusted":
    case "spark":
      return "positive";
    default:
      return "neutral";
  }
}

/** Neutral items are skipped rather than ending the streak, so a decline can neither add to nor hide one. */
function countNegativeStreak(
  newestFirst: readonly AutonomySignalItem[],
  signalOf: (item: AutonomySignalItem) => AutonomySignal,
): number {
  let streak = 0;
  for (const item of newestFirst) {
    const signal = signalOf(item);
    if (signal === "positive") break;
    if (signal === "negative") streak += 1;
  }
  return streak;
}

function settledAutonomousNewestFirst(items: readonly AutonomySignalItem[]): AutonomySignalItem[] {
  return items
    .filter(
      (item) =>
        (item.origin === "agent" || item.autonomy === "auto") &&
        (item.status === "done" || item.status === "dropped") &&
        Boolean(item.outcome) &&
        Number.isFinite(settledMs(item)),
    )
    .sort((a, b) => settledMs(b) - settledMs(a) || a.id.localeCompare(b.id));
}

function settledMs(item: AutonomySignalItem): number {
  return Date.parse(item.settledAt ?? "");
}

function resetMs(resetAt: string | undefined): number {
  return Date.parse(resetAt ?? "") || 0;
}

export function computeProjectAutonomyBrake(
  items: readonly AutonomySignalItem[],
  brakeResetAt?: string,
): { readonly tripped: boolean; readonly consecutiveNegative: number } {
  const since = resetMs(brakeResetAt);
  const consecutiveNegative = countNegativeStreak(
    settledAutonomousNewestFirst(items).filter((item) => settledMs(item) > since),
    projectSignal,
  );
  return { tripped: consecutiveNegative >= BRAKE_STREAK, consecutiveNegative };
}

/** Proposal classes the user explicitly and repeatedly flagged as low-quality noise. */
export function computePausedProposalClasses(
  items: readonly AutonomySignalItem[],
  categoryResets: Readonly<Record<string, string>> = {},
): PausedProposalClass[] {
  const byClass = new Map<string, AutonomySignalItem[]>();
  for (const item of settledAutonomousNewestFirst(items)) {
    const key = proposalClassKey(item.category);
    if (settledMs(item) <= resetMs(categoryResets[key])) continue;
    byClass.set(key, [...(byClass.get(key) ?? []), item]);
  }
  return Array.from(byClass.values()).flatMap((classItems) => {
    const consecutiveNoise = countNegativeStreak(classItems, proposalClassSignal);
    if (consecutiveNoise < BRAKE_STREAK) return [];
    return [{ category: classItems[0]!.category ?? UNCATEGORIZED_PROPOSAL_CLASS, consecutiveNoise }];
  });
}
