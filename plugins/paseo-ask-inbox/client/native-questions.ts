import type { getPaseoClient } from "@getpaseo/plugin/client";
import {
  extractRawNativeOptionLabelsByLetter,
  findRawNativeQuestionTitle,
} from "../shared/native-questions";
import { hasAnyAnswer } from "../shared/question-deck";
import { formatLabeledOptionText, stripOptionLetterPrefix } from "../shared/question-prefix";
import type {
  InboxAnswerDraft,
  NativeQuestionInboxItem,
  ParsedQuestion,
} from "../shared/types";

export {
  buildNativeQuestionItem,
  extractPersistedCodexAsyncQuestions,
  parseNativeQuestionRequest,
} from "../shared/native-questions";

type ClientPaseoApi = ReturnType<typeof getPaseoClient>;
type PermissionResponse = Parameters<
  ReturnType<ClientPaseoApi["agents"]["ref"]>["respondToPermission"]
>[0]["response"];
type PermissionUpdatedInput = Extract<PermissionResponse, { behavior: "allow" }>["updatedInput"];

function hasDuplicateNormalizedOptionLabel(question: ParsedQuestion, normalizedLabel: string): boolean {
  const target = normalizedLabel.toLowerCase();
  let count = 0;
  for (const opt of question.options) {
    if (stripOptionLetterPrefix(opt.label, opt.letter).toLowerCase() === target) {
      count += 1;
      if (count > 1) return true;
    }
  }
  return false;
}

function formatNativeSelectionValue(
  question: ParsedQuestion,
  draft: InboxAnswerDraft,
  rawOptionLabelsByLetter?: ReadonlyMap<string, string>,
): string {
  const selection = draft[question.id];
  if (!selection) return "";
  if (selection.skipped) return "跳过";
  const custom = selection.customText.trim();
  const chosenLabels = selection.letters
    .map((letter) => {
      const rawLabel = rawOptionLabelsByLetter?.get(letter);
      if (rawLabel) return rawLabel;
      const matched = question.options.find((opt) => opt.letter === letter);
      if (!matched) return letter;
      const cleanLabel = stripOptionLetterPrefix(matched.label, matched.letter);
      // Disambiguate colliding normalized option labels (e.g. "A. 允许" vs "B. 允许") by keeping the letter.
      if (hasDuplicateNormalizedOptionLabel(question, cleanLabel)) {
        return formatLabeledOptionText(matched.letter, matched.label);
      }
      return cleanLabel;
    })
    .filter(Boolean);

  if (selection.useCustom && custom) {
    return chosenLabels.length > 0 ? `${chosenLabels.join(", ")}: ${custom}` : custom;
  }
  if (chosenLabels.length > 0) {
    return custom ? `${chosenLabels.join(", ")} (${custom})` : chosenLabels.join(", ");
  }
  return custom;
}

export function resolveNativeAnswerValue(
  question: ParsedQuestion,
  draft: InboxAnswerDraft,
): string {
  return formatNativeSelectionValue(question, draft);
}

export function buildNativePermissionAllowResponse(
  item: NativeQuestionInboxItem,
  draft: InboxAnswerDraft,
): PermissionResponse {
  if (!hasAnyAnswer(item.questions, draft)) {
    throw new Error("请至少回答 1 题，或点击「忽略」关闭");
  }
  const answers: Record<string, string> = {};
  for (let i = 0; i < item.questions.length; i++) {
    const question = item.questions[i]!;
    // Send exact upstream raw option labels when present so providers (and history hooks)
    // can distinguish choices even when stripped labels collide (e.g. "A. 允许" vs "B. 允许").
    const rawLabels = extractRawNativeOptionLabelsByLetter(item.rawInput, question.id, i);
    const value = formatNativeSelectionValue(question, draft, rawLabels);
    if (!value) {
      throw new Error(`请先回答或跳过第 ${i + 1} 题`);
    }
    answers[question.id] = value;
    if (item.requestName === "request_user_input_async") {
      answers[String(i)] = value;
    } else {
      const rawTitleKey =
        findRawNativeQuestionTitle(item.rawInput, question.id, i) || question.title;
      if (rawTitleKey && rawTitleKey !== question.id) {
        answers[rawTitleKey] = value;
      }
    }
  }

  return {
    behavior: "allow",
    updatedInput: {
      ...(item.rawInput as NonNullable<PermissionUpdatedInput>),
      answers,
    },
  };
}

export function buildNativePermissionDismissResponse(): PermissionResponse {
  return {
    behavior: "deny",
    message: "Dismissed",
  };
}
