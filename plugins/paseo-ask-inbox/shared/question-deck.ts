import { formatAnswerText, type FormatAnswerTextOptions } from "./question-parser";
import type { InboxAnswerDraft, ParsedQuestion, QuestionAnswerSelection } from "./types";

const emptySelection: QuestionAnswerSelection = {
  letters: [],
  customText: "",
  useCustom: false,
  skipped: false,
};

export function answerFor(draft: InboxAnswerDraft, question: ParsedQuestion): QuestionAnswerSelection {
  return Object.hasOwn(draft, question.id) ? draft[question.id]! : emptySelection;
}

export function isSkipped(question: ParsedQuestion, draft: InboxAnswerDraft): boolean {
  return answerFor(draft, question).skipped === true;
}

export function hasAnswer(question: ParsedQuestion, draft: InboxAnswerDraft): boolean {
  const selection = answerFor(draft, question);
  if (selection.skipped) return false;
  return (question.options.length > 0 && selection.letters.length > 0) || selection.customText.trim().length > 0;
}

export function isHandled(question: ParsedQuestion, draft: InboxAnswerDraft): boolean {
  return hasAnswer(question, draft) || isSkipped(question, draft);
}

export function hasAnyAnswer(questions: readonly ParsedQuestion[], draft: InboxAnswerDraft): boolean {
  return questions.some((question) => hasAnswer(question, draft));
}

export function nextUnhandledIndex(
  questions: readonly ParsedQuestion[],
  draft: InboxAnswerDraft,
  fromIndex: number,
): number {
  for (let i = fromIndex + 1; i < questions.length; i++) {
    if (!isHandled(questions[i]!, draft)) return i;
  }
  for (let i = 0; i < fromIndex; i++) {
    if (!isHandled(questions[i]!, draft)) return i;
  }
  return -1;
}

export function recommendedRemainingCount(
  questions: readonly ParsedQuestion[],
  draft: InboxAnswerDraft,
): number {
  return questions.filter(
    (question) => !isHandled(question, draft) && question.options.some((option) => option.recommended),
  ).length;
}

export function fillRecommendedRemainingDraft(
  questions: readonly ParsedQuestion[],
  draft: InboxAnswerDraft,
): { draft: InboxAnswerDraft; filledCount: number; nextIndex: number } {
  let filledCount = 0;
  const nextDraft: InboxAnswerDraft = { ...draft };
  for (const question of questions) {
    if (isHandled(question, nextDraft)) continue;
    const recommended = question.options
      .filter((option) => option.recommended)
      .map((option) => option.letter);
    if (recommended.length === 0) continue;
    const letters = question.multiSelect ? recommended : [recommended[0]!];
    nextDraft[question.id] = {
      letters,
      customText: "",
      useCustom: false,
      skipped: false,
    };
    filledCount += 1;
  }
  const firstRemaining = questions.findIndex((question) => !isHandled(question, nextDraft));
  const nextIndex = firstRemaining >= 0 ? firstRemaining : Math.max(0, questions.length - 1);
  return { draft: nextDraft, filledCount, nextIndex };
}

type QuestionAction =
  | { kind: "next" | "missing"; target: number; label: string; enabled: boolean }
  | { kind: "send"; label: string; enabled: boolean };

export function questionAction(
  questions: readonly ParsedQuestion[],
  draft: InboxAnswerDraft,
  index: number,
): QuestionAction {
  const question = questions[index];
  const currentHandled = !!question && isHandled(question, draft);
  if (index < questions.length - 1) {
    return { kind: "next", target: index + 1, label: "下一题", enabled: currentHandled };
  }
  const missing = questions.findIndex((q) => !isHandled(q, draft));
  if (missing >= 0 && missing !== index) {
    return { kind: "missing", target: missing, label: `补答第 ${missing + 1} 题`, enabled: currentHandled };
  }
  return { kind: "send", label: "发送", enabled: currentHandled && hasAnyAnswer(questions, draft) };
}

export function completeAnswerText(
  questions: readonly ParsedQuestion[],
  draft: InboxAnswerDraft,
  options?: FormatAnswerTextOptions,
) {
  const missing = questions.findIndex((question) => !isHandled(question, draft));
  if (missing >= 0) throw new Error(`请先回答或跳过第 ${missing + 1} 题`);
  if (!hasAnyAnswer(questions, draft)) throw new Error("请至少回答 1 题，或点击「忽略」关闭");
  const text = formatAnswerText(questions, draft, options).trim();
  if (!text) throw new Error("请先选择选项或输入回复内容");
  return text;
}
