import { collectCompactionTurnIds, isCompactionUserMessage } from "./compaction";
import { isSystemEnvelope, parseReplyQuestions } from "./question-parser";
import type { InboxItemKind, ProjectedTimelineRow, QuestionInboxItem } from "./types";

const MAX_ASKED_SNAPSHOT_LEN = 2600;
const TIMESTAMP_MATCH_TOLERANCE_MS = 5_000;
const HANDLED_TIME_SLACK_MS = 10_000;

export interface ResolvedHistoryDetail {
  askedText: string;
  userReplyText: string;
  followUpText: string;
  matchedOriginal: boolean;
}

function parseTs(value: string | null | undefined): number {
  if (!value) return 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

export function formatQuestionSnapshotMarkdown(item: Pick<QuestionInboxItem, "questions" | "precedingContext">): string {
  const sections: string[] = [];
  const context = item.precedingContext.trim();
  if (context) {
    sections.push(context.length > 900 ? `${context.slice(0, 899)}…` : context);
  }

  for (let i = 0; i < item.questions.length; i++) {
    const q = item.questions[i]!;
    const numPrefix = q.number !== null ? `${q.number}. ` : item.questions.length > 1 ? `${i + 1}. ` : "";
    const lines = [`**${numPrefix}${q.title}**`];
    for (const opt of q.options) {
      const hasRecText = /推荐|recommended/i.test(opt.label);
      const rec = opt.recommended && !hasRecText ? "（推荐）" : "";
      const desc = opt.description ? `：${opt.description}` : "";
      lines.push(`- **${opt.letter}.** ${opt.label}${rec}${desc}`);
    }
    sections.push(lines.join("\n"));
  }

  const combined = sections.join("\n\n").trim();
  if (combined.length <= MAX_ASKED_SNAPSHOT_LEN) return combined;
  return `${combined.slice(0, MAX_ASKED_SNAPSHOT_LEN - 1)}…`;
}

export function resolveHistoryDetailFromTimeline(
  rows: readonly ProjectedTimelineRow[],
  options: {
    kind: InboxItemKind;
    replyAtIso?: string | null;
    handledAtMs?: number;
    askedPromptText?: string;
  },
): ResolvedHistoryDetail | null {
  const compactionTurns = collectCompactionTurnIds(rows);
  const cleanAssistants: Array<{ index: number; ts: number; text: string }> = [];
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    if (row.turnId && compactionTurns.has(row.turnId)) continue;
    if (
      row.item.type === "assistant_message" &&
      typeof row.item.text === "string" &&
      row.item.text.trim() &&
      !isSystemEnvelope(row.item.text)
    ) {
      cleanAssistants.push({
        index: i,
        ts: parseTs(row.timestamp),
        text: row.item.text,
      });
    }
  }

  const snapshot = options.askedPromptText?.trim() ?? "";

  if (
    (options.kind === "native-question" ||
      options.kind === "structured-question" ||
      options.kind === "permission" ||
      options.kind === "error") &&
    snapshot
  ) {
    const handledMs = options.handledAtMs ?? 0;
    const followUp = cleanAssistants.find(
      (entry) => handledMs <= 0 || entry.ts >= handledMs - TIMESTAMP_MATCH_TOLERANCE_MS,
    );
    return {
      askedText: snapshot,
      userReplyText: "",
      followUpText: followUp?.text ?? "",
      matchedOriginal: true,
    };
  }

  if (cleanAssistants.length === 0) {
    if (!snapshot) return null;
    return { askedText: snapshot, userReplyText: "", followUpText: "", matchedOriginal: true };
  }

  let matched: { index: number; ts: number; text: string } | null = null;
  let matchedOriginal = false;
  const targetMs = parseTs(options.replyAtIso);

  if (targetMs > 0) {
    let bestDelta = Number.POSITIVE_INFINITY;
    for (const candidate of cleanAssistants) {
      if (candidate.ts <= 0) continue;
      const delta = Math.abs(candidate.ts - targetMs);
      if (delta <= TIMESTAMP_MATCH_TOLERANCE_MS && delta < bestDelta) {
        bestDelta = delta;
        matched = candidate;
      }
    }
    if (matched) matchedOriginal = true;
  }

  if (!matched && options.kind !== "report") {
    const handledMs = options.handledAtMs ?? 0;
    for (let i = cleanAssistants.length - 1; i >= 0; i--) {
      const candidate = cleanAssistants[i]!;
      if (handledMs > 0 && candidate.ts > 0 && candidate.ts > handledMs + HANDLED_TIME_SLACK_MS) {
        continue;
      }
      if (parseReplyQuestions(candidate.text)) {
        matched = candidate;
        matchedOriginal = true;
        break;
      }
    }
    if (!matched) {
      for (let i = cleanAssistants.length - 1; i >= 0; i--) {
        if (parseReplyQuestions(cleanAssistants[i]!.text)) {
          matched = cleanAssistants[i]!;
          matchedOriginal = true;
          break;
        }
      }
    }
  }

  if (!matched && snapshot) {
    return {
      askedText: snapshot,
      userReplyText: "",
      followUpText: cleanAssistants[cleanAssistants.length - 1]?.text ?? "",
      matchedOriginal: true,
    };
  }

  if (!matched && options.handledAtMs && options.handledAtMs > 0) {
    for (let i = cleanAssistants.length - 1; i >= 0; i--) {
      const candidate = cleanAssistants[i]!;
      if (candidate.ts > 0 && candidate.ts <= options.handledAtMs + HANDLED_TIME_SLACK_MS) {
        matched = candidate;
        matchedOriginal = true;
        break;
      }
    }
  }

  if (!matched) {
    matched = cleanAssistants[cleanAssistants.length - 1]!;
  }

  let userReplyText = "";
  let userReplyIdx = -1;
  for (let i = matched.index + 1; i < rows.length; i++) {
    const row = rows[i]!;
    if (
      row.item.type === "user_message" &&
      typeof row.item.text === "string" &&
      row.item.text.trim() &&
      !isSystemEnvelope(row.item.text) &&
      !isCompactionUserMessage(row.item)
    ) {
      userReplyText = row.item.text;
      userReplyIdx = i;
      break;
    }
  }

  let followUpText = "";
  if (userReplyIdx >= 0) {
    const followUpChunks: string[] = [];
    for (let i = userReplyIdx + 1; i < rows.length; i++) {
      const row = rows[i]!;
      if (row.turnId && compactionTurns.has(row.turnId)) continue;
      if (
        row.item.type === "user_message" &&
        typeof row.item.text === "string" &&
        row.item.text.trim() &&
        !isSystemEnvelope(row.item.text) &&
        !isCompactionUserMessage(row.item)
      ) {
        break;
      }
      if (
        row.item.type === "assistant_message" &&
        typeof row.item.text === "string" &&
        row.item.text.trim() &&
        !isSystemEnvelope(row.item.text)
      ) {
        followUpChunks.push(row.item.text.trim());
      }
    }
    followUpText = followUpChunks.join("\n\n");
  }

  return {
    askedText: matched.text,
    userReplyText,
    followUpText,
    matchedOriginal,
  };
}
