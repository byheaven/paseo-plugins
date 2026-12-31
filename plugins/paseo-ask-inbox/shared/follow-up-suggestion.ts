import { z } from "zod";
import { CARD_ANSWER_MESSAGE_ID_PREFIX } from "./ask-card";
import {
  collectCompactionTurnIds,
  isCompactionTurn,
  isCompactionTurnId,
  isCompactionUserMessage,
  type CompactionTimelineRowLike,
  type CompactionUserItemLike,
} from "./compaction";
import { GOAL_CONFIRM_MESSAGE_ID_PREFIX } from "./goal-confirm";
import { fingerprintString, isSystemEnvelope } from "./question-parser";
import type { ProjectedTimelineRow } from "./types";

const CARD_ANSWER_TURN_ID_PATTERN = /(?:^|:)ask-inbox:(?:answer|gconf):/;

export function isCardAnswerMessageId(messageId: unknown): boolean {
  return (
    typeof messageId === "string" &&
    (messageId.startsWith(CARD_ANSWER_MESSAGE_ID_PREFIX) ||
      messageId.startsWith(GOAL_CONFIRM_MESSAGE_ID_PREFIX))
  );
}

export function isCardAnswerTurnId(turnId: unknown): boolean {
  return typeof turnId === "string" && CARD_ANSWER_TURN_ID_PATTERN.test(turnId);
}

export function isCardAnswerUserMessage(
  item: CompactionUserItemLike | null | undefined,
): boolean {
  if (!item || item.type !== "user_message") return false;
  return isCardAnswerMessageId(item.clientMessageId) || isCardAnswerMessageId(item.messageId);
}

export function isCardAnswerTurn(
  entries: readonly CompactionTimelineRowLike[],
  turnId: string | null,
): boolean {
  if (!turnId) return false;
  const turnUsers = entries.filter(
    (row) => row.turnId === turnId && row.item?.type === "user_message",
  );
  if (turnUsers.length > 0) {
    return turnUsers.every((row) => isCardAnswerUserMessage(row.item));
  }
  return isCardAnswerTurnId(turnId);
}

export function collectCardAnswerTurnIds(
  entries: readonly CompactionTimelineRowLike[],
): Set<string> {
  const cardTurns = new Set<string>();
  const usersByTurn = new Map<string, CompactionUserItemLike[]>();
  const idTaggedTurns = new Set<string>();

  for (const row of entries) {
    const turnId = typeof row.turnId === "string" && row.turnId.trim() ? row.turnId : null;
    if (!turnId) continue;
    if (isCardAnswerTurnId(turnId)) {
      idTaggedTurns.add(turnId);
    }
    if (row.item?.type === "user_message") {
      const list = usersByTurn.get(turnId);
      if (list) list.push(row.item);
      else usersByTurn.set(turnId, [row.item]);
    }
  }

  for (const [turnId, users] of usersByTurn.entries()) {
    if (users.length > 0 && users.every((item) => isCardAnswerUserMessage(item))) {
      cardTurns.add(turnId);
    }
  }

  for (const turnId of idTaggedTurns) {
    if (!usersByTurn.has(turnId)) {
      cardTurns.add(turnId);
    }
  }

  return cardTurns;
}

export const MAX_FOLLOW_UP_QUESTION_CHARS = 440;
export const ASK_INBOX_FOLLOW_UP_SIBLING_META_KEY = "ask-inbox.followUpSibling";
const MIN_FOLLOW_UP_QUESTION_CHARS = 8;
const MAX_FOLLOW_UP_TOPIC_TITLE_CHARS = 36;
const REPLY_MARKER = "❓ 待你回复";

export const followUpSuggestionSchema = z.object({
  id: z.string().min(1).max(160),
  question: z.string().min(1).max(480),
  turnId: z.string().max(128).nullable(),
  messageId: z.string().max(256).nullable(),
  createdAtMs: z.number().int().nonnegative(),
});

export type FollowUpSuggestion = z.output<typeof followUpSuggestionSchema>;

export const followUpSuggestionEventSchema = z.object({
  version: z.number().int().nonnegative(),
  suggestion: followUpSuggestionSchema.nullable(),
  retainedDuringActiveTurn: z.boolean().optional(),
});

export type FollowUpSuggestionEvent = z.output<typeof followUpSuggestionEventSchema>;

function isFenceOpen(line: string): { marker: string; length: number } | null {
  const match = /^ {0,3}(`{3,}|~{3,})/.exec(line);
  if (!match) return null;
  return { marker: match[1]!.charAt(0), length: match[1]!.length };
}

function isFenceClose(line: string, fence: { marker: string; length: number }): boolean {
  const match = /^ {0,3}(`+|~+)[ \t]*$/.exec(line);
  return Boolean(match && match[1]!.charAt(0) === fence.marker && match[1]!.length >= fence.length);
}

function isStandaloneReplyMarker(line: string): boolean {
  const stripped = line.trim().replace(/^[*_`>\s]+|[*_`]+$/g, "").trim();
  return stripped === REPLY_MARKER || stripped.startsWith(`${REPLY_MARKER} `) || stripped.startsWith(`${REPLY_MARKER}：`) || stripped.startsWith(`${REPLY_MARKER}:`);
}

function isHeadingLine(line: string): boolean {
  return /^ {0,3}#{1,6}\s+\S/.test(line);
}

function isHorizontalRule(line: string): boolean {
  return /^ {0,3}(?:[-*_][ \t]*){3,}$/.test(line);
}

function isOptionListLine(line: string): boolean {
  const cleaned = line.trim().replace(/^[-*]\s+/, "").replace(/^\*\*/, "");
  return /^[A-HＡ-Ｈ](?:\*\*)?[)）.、:：]\s+\S/.test(cleaned);
}

function isNumberedDecisionLine(line: string): boolean {
  const cleaned = line.trim().replace(/^[-*]\s+/, "").replace(/^\*\*/, "");
  return /^(?:Q?\d+)[)）.、]\s+\S/.test(cleaned);
}

function stripOuterDecorations(raw: string): string {
  let value = raw.trim();
  for (let pass = 0; pass < 4; pass += 1) {
    const prev = value;
    value = value.replace(/^(?:>\s*)+/, "").trim();
    value = value.replace(/^[-*+]\s+/, "").trim();
    if (value.startsWith("**") && value.endsWith("**") && value.length > 4) {
      value = value.slice(2, -2).trim();
    } else if (value.startsWith("*") && value.endsWith("*") && !value.startsWith("**") && value.length > 2) {
      value = value.slice(1, -1).trim();
    } else if (value.startsWith("`") && value.endsWith("`") && !value.includes("\n") && value.length > 2) {
      value = value.slice(1, -1).trim();
    }
    const pairs: ReadonlyArray<[string, string]> = [
      ["「", "」"],
      ["『", "』"],
      ["“", "”"],
      ["\"", "\""],
      ["‘", "’"],
      ["'", "'"],
    ];
    for (const [open, close] of pairs) {
      if (value.startsWith(open) && value.endsWith(close) && value.length > open.length + close.length) {
        const inner = value.slice(open.length, value.length - close.length).trim();
        if (inner && !inner.includes(close)) {
          value = inner;
        }
      }
    }
    if (value === prev) break;
  }
  return value.replace(/\s+/g, " ").trim();
}

const EXCLUDED_LABEL_RE =
  /(?:提问解剖|问题解剖|常见问题|问题列表|追问记录|历史提问|高频问题|FAQ|示例问题|反例)/i;

const CN_STRONG_CUE_RE =
  /(?:升级|高维|更高维|高杠杆|更有杠杆|跃升|延伸|后续|可选|下一步|下次|顺手|推荐|建议)(?:的)?(?:追问|问法|提问)(?:方式)?(?:\s*(?:AI|模型))?/;

const CN_ASK_AI_CUE_RE =
  /(?:直接|顺手|下次|下一步|接着|继续|复制|不妨|可以)[^:：，。；！？,.\n]{0,12}?(?:追问|问|提问|发给)\s*(?:AI|我|模型)/;

const EN_CUE_RE =
  /(?:(?:higher[- ]leverage|upgraded|copyable|next|suggested)\s+(?:follow[- ]up\s+)?(?:question|prompt)(?:\s+(?:you\s+can\s+ask|to\s+ask|for)\s+(?:AI|next))?|follow[- ]up\s+(?:question|prompt)\s+(?:to\s+ask|for)\s+AI|question\s+(?:you\s+can\s+)?ask\s+AI\s+next|ask\s+AI\s+next)/i;

interface CueMatch {
  readonly inlinePayload: string;
}

function stripLeadingQuote(line: string): string {
  return line.trim().replace(/^(?:>\s*)+/, "").trim();
}

function matchCueLine(rawLine: string): CueMatch | null {
  const unquoted = stripLeadingQuote(rawLine);
  if (!unquoted || isOptionListLine(unquoted) || isNumberedDecisionLine(unquoted)) return null;
  const line = unquoted.replace(/^#{1,6}\s+/, "").replace(/^[-*+]\s+/, "").trim();
  if (!line || line.length > 520 || isOptionListLine(line) || isNumberedDecisionLine(line)) return null;

  // Locate the cue separator (: or ：) outside URLs like https://
  let colonIdx = -1;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch !== ":" && ch !== "：") continue;
    if (ch === ":" && line.slice(i, i + 3) === "://") {
      i += 2;
      continue;
    }
    const left = line.slice(0, i).replace(/[*_`~]/g, "").trim();
    if (!left || left.length > 72) continue;
    if (EXCLUDED_LABEL_RE.test(left)) continue;
    if (CN_STRONG_CUE_RE.test(left) || CN_ASK_AI_CUE_RE.test(left) || EN_CUE_RE.test(left)) {
      colonIdx = i;
      break;
    }
  }
  if (colonIdx < 0) return null;

  let inlinePayload = line.slice(colonIdx + 1).trim();
  // Strip trailing closing bold/italic markers that wrapped only the label (e.g. `**升级问法：** foo`).
  inlinePayload = inlinePayload.replace(/^\*{1,2}\s*/, "").trim();
  // Ignore parenthetical-only gloss right after colon if nothing else follows on the same line.
  if (/^[（(][^）)]{1,40}[）)]$/.test(inlinePayload)) {
    inlinePayload = "";
  }
  return { inlinePayload };
}

const PLACEHOLDER_RE = /^(?:无|暂无|略|跳过|省略|none|n\/a|nil|null|-|—)$/i;
const CODE_LIKE_RE =
  /^(?:import\s+|export\s+|const\s+|let\s+|var\s+|function\s+|class\s+|def\s+|return\s+|diff\s+--git|\$\s+|npm\s+|bun\s+|git\s+|https?:\/\/|\/Users\/|~\/)/;
const PROMPT_LIKENESS_RE =
  /(?:[?？]$|^(?:请|帮我|帮|如何|为什么|怎么|怎样|哪些|什么|是否|能否|如果|假设|对比|比较|拆解|评估|分析|列出|梳理|检查|诊断|重新|把|从|用|在|假设|What|How|Why|Which|When|Where|Should|Could|Can|Compare|Analyze|Audit|Design|List|Map|Explain|Walk|Help|If|Suppose|Given)\b|如何|为什么|哪些|什么|是否|能否|如果|假设|对比|拆解|评估|分析|what|how|why|which|should|could)/i;

function sanitizeCandidateQuestion(raw: string): string | null {
  const cleaned = stripOuterDecorations(raw);
  if (cleaned.length < MIN_FOLLOW_UP_QUESTION_CHARS || cleaned.length > MAX_FOLLOW_UP_QUESTION_CHARS) {
    return null;
  }
  if (cleaned.includes(REPLY_MARKER) || cleaned.includes("❓")) return null;
  if (PLACEHOLDER_RE.test(cleaned)) return null;
  if (CODE_LIKE_RE.test(cleaned)) return null;
  if (/(?:^|\s)A[.)、]\s/.test(cleaned) && /(?:^|\s)B[.)、]\s/.test(cleaned)) return null;
  if (!PROMPT_LIKENESS_RE.test(cleaned)) return null;
  return cleaned;
}

function collectFollowingPayload(lines: readonly string[], startIndex: number): string {
  let idx = startIndex;
  if (idx < lines.length && !lines[idx]!.trim()) {
    idx += 1;
  }
  if (idx >= lines.length) return "";
  const first = lines[idx]!;
  const firstUnquoted = stripLeadingQuote(first);
  if (
    !firstUnquoted ||
    isHeadingLine(first) ||
    isHorizontalRule(first) ||
    isFenceOpen(first) ||
    isStandaloneReplyMarker(first) ||
    isOptionListLine(firstUnquoted) ||
    isNumberedDecisionLine(firstUnquoted)
  ) {
    return "";
  }

  const isQuoteBlock = /^ {0,3}>/.test(first);
  const parts: string[] = [];
  while (idx < lines.length && parts.length < 4) {
    const line = lines[idx]!;
    if (!line.trim()) break;
    const stripped = stripLeadingQuote(line);
    if (
      !stripped ||
      isHeadingLine(line) ||
      isHorizontalRule(line) ||
      isFenceOpen(line) ||
      isStandaloneReplyMarker(line) ||
      isOptionListLine(stripped) ||
      isNumberedDecisionLine(stripped)
    ) {
      break;
    }
    if (isQuoteBlock && !/^ {0,3}>/.test(line)) break;
    if (!isQuoteBlock && /^ {0,3}>/.test(line)) break;
    if (parts.length > 0 && matchCueLine(line)) break;
    parts.push(stripped);
    idx += 1;
  }
  return parts.join(" ");
}

function filterActiveMarkdownLines(text: string): string[] {
  const rawLines = text.split(/\r\n|\r|\n/);
  const lines: string[] = [];
  let fence: { marker: string; length: number } | null = null;

  for (const line of rawLines) {
    if (fence) {
      if (isFenceClose(line, fence)) fence = null;
      lines.push("");
      continue;
    }
    const open = isFenceOpen(line);
    if (open) {
      fence = open;
      lines.push("");
      continue;
    }
    if (isStandaloneReplyMarker(line)) {
      break;
    }
    lines.push(line);
  }
  return lines;
}

/**
 * Extracts at most one explicit, copyable higher-leverage follow-up question for the user to ask AI next.
 * Scans only lines above any standalone reply marker and ignores ordinary replies, decision options, and code blocks.
 */
export function extractFollowUpSuggestion(text: string): string | null {
  if (!text || !text.trim() || isSystemEnvelope(text)) return null;
  const lines = filterActiveMarkdownLines(text);

  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]!;
    if (!line.trim()) continue;
    const matched = matchCueLine(line);
    if (!matched) continue;
    const rawCandidate = matched.inlinePayload || collectFollowingPayload(lines, i + 1);
    const cleaned = sanitizeCandidateQuestion(rawCandidate);
    if (cleaned) return cleaned;
  }
  return null;
}

/** Derives a concise tab/topic title from an extracted follow-up question. */
export function deriveFollowUpTopicTitle(question: string, botName?: string): string {
  const cleaned = stripOuterDecorations(question)
    .replace(/^(?:请帮我|帮我|请问|请|能否帮我|可以帮我)\s*/, "")
    .replace(/[?？!！。…]+$/, "")
    .trim();
  const base = cleaned || "延伸追问";
  const chars = Array.from(base);
  const short =
    chars.length > MAX_FOLLOW_UP_TOPIC_TITLE_CHARS
      ? `${chars.slice(0, MAX_FOLLOW_UP_TOPIC_TITLE_CHARS - 1).join("").trimEnd()}…`
      : base;
  const trimmedBot = botName?.trim();
  return trimmedBot ? `${trimmedBot} · ${short}` : short;
}

function isOrdinaryHumanUserRow(row: ProjectedTimelineRow): boolean {
  if (row.item.type !== "user_message") return false;
  if (isCompactionUserMessage(row.item)) return false;
  if (isCardAnswerUserMessage(row.item)) return false;
  return !(typeof row.item.text === "string" && isSystemEnvelope(row.item.text));
}

function isSubstantiveAssistantRow(row: ProjectedTimelineRow): row is ProjectedTimelineRow & {
  item: { type: "assistant_message"; text: string; messageId?: string | null };
} {
  return (
    row.item.type === "assistant_message" &&
    typeof row.item.text === "string" &&
    row.item.text.trim().length > 0 &&
    !isSystemEnvelope(row.item.text)
  );
}

function buildFollowUpSuggestionFromRows(
  assistantRows: ReadonlyArray<{ readonly row: ProjectedTimelineRow; readonly text: string }>,
  resolvedTurnId: string | null,
): FollowUpSuggestion | null {
  if (assistantRows.length === 0) return null;
  const lastMatch = assistantRows[assistantRows.length - 1]!;
  const combinedText =
    resolvedTurnId !== null
      ? assistantRows.map((entry) => entry.text).join("\n\n")
      : lastMatch.text;
  const question = extractFollowUpSuggestion(combinedText);
  if (!question) return null;

  const messageId =
    lastMatch.row.item.type === "assistant_message" &&
    typeof lastMatch.row.item.messageId === "string" &&
    lastMatch.row.item.messageId.trim()
      ? lastMatch.row.item.messageId.trim()
      : null;
  const parsedTs = Date.parse(lastMatch.row.timestamp);
  const createdAtMs = Number.isFinite(parsedTs) && parsedTs > 0 ? parsedTs : Date.now();
  const idSeed = `${resolvedTurnId ?? ""}|${messageId ?? ""}|${question}`;

  return {
    id: `sug-${fingerprintString(idSeed)}`,
    question,
    turnId: resolvedTurnId,
    messageId,
    createdAtMs,
  };
}

/**
 * Extracts a follow-up suggestion from the exact target turn (when turnId is provided) or the
 * latest non-compaction completed turn (when turnId is null, e.g. cold-open hydration),
 * walking back past decision-card answer turns that did not emit a replacement suggestion.
 */
export function extractTurnFollowUpSuggestion(
  entries: readonly ProjectedTimelineRow[],
  targetTurnId: string | null,
): FollowUpSuggestion | null {
  if (entries.length === 0) return null;
  if (targetTurnId && (isCompactionTurnId(targetTurnId) || isCompactionTurn(entries, targetTurnId))) {
    return null;
  }

  const compactionTurns = collectCompactionTurnIds(entries);
  const cardAnswerTurns = collectCardAnswerTurnIds(entries);

  if (targetTurnId !== null) {
    const assistantRows: Array<{ index: number; row: ProjectedTimelineRow; text: string }> = [];
    for (let i = 0; i < entries.length; i += 1) {
      const row = entries[i]!;
      if (row.turnId && compactionTurns.has(row.turnId)) continue;
      if (row.turnId !== targetTurnId) continue;
      if (isSubstantiveAssistantRow(row)) {
        assistantRows.push({ index: i, row, text: row.item.text });
      }
    }
    if (assistantRows.length === 0) return null;
    const lastMatch = assistantRows[assistantRows.length - 1]!;

    // A later ordinary human message or non-card assistant turn supersedes this turn's suggestion.
    for (let i = lastMatch.index + 1; i < entries.length; i += 1) {
      const row = entries[i]!;
      if (row.turnId && compactionTurns.has(row.turnId)) continue;
      if (isOrdinaryHumanUserRow(row)) return null;
      if (
        row.turnId &&
        row.turnId !== targetTurnId &&
        !cardAnswerTurns.has(row.turnId) &&
        row.item.type === "assistant_message"
      ) {
        return null;
      }
    }

    return buildFollowUpSuggestionFromRows(assistantRows, targetTurnId);
  }

  // Walk backward from the tail: card-answer turns without a new suggestion pass through,
  // while any ordinary user message or non-card turn without a suggestion terminates the walk.
  const visitedTurnIds = new Set<string>();
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const row = entries[i]!;
    if (row.turnId && compactionTurns.has(row.turnId)) continue;
    if (isOrdinaryHumanUserRow(row)) return null;
    if (!isSubstantiveAssistantRow(row)) continue;

    const candidateTurnId = row.turnId ?? null;
    if (candidateTurnId !== null) {
      if (visitedTurnIds.has(candidateTurnId)) continue;
      visitedTurnIds.add(candidateTurnId);
      const turnAssistantRows: Array<{ row: ProjectedTimelineRow; text: string }> = [];
      for (let j = 0; j < entries.length; j += 1) {
        const entry = entries[j]!;
        if (entry.turnId === candidateTurnId && isSubstantiveAssistantRow(entry)) {
          turnAssistantRows.push({ row: entry, text: entry.item.text });
        }
      }
      const suggestion = buildFollowUpSuggestionFromRows(turnAssistantRows, candidateTurnId);
      if (suggestion) return suggestion;
      if (cardAnswerTurns.has(candidateTurnId)) continue;
      return null;
    }

    const suggestion = buildFollowUpSuggestionFromRows([{ row, text: row.item.text }], null);
    if (suggestion) return suggestion;
    return null;
  }

  return null;
}
