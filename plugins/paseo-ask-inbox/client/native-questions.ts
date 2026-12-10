import type { getPaseoClient } from "@getpaseo/plugin/client";
import { hasAnyAnswer } from "../shared/question-deck";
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

export function resolveNativeAnswerValue(
  question: ParsedQuestion,
  draft: InboxAnswerDraft,
): string {
  const selection = draft[question.id];
  if (!selection) return "";
  if (selection.skipped) return "跳过";
  const custom = selection.customText.trim();
  const chosenLabels = selection.letters
    .map((letter) => question.options.find((opt) => opt.letter === letter)?.label ?? letter)
    .filter(Boolean);

  if (selection.useCustom && custom) {
    return chosenLabels.length > 0 ? `${chosenLabels.join(", ")}: ${custom}` : custom;
  }
  if (chosenLabels.length > 0) {
    return custom ? `${chosenLabels.join(", ")} (${custom})` : chosenLabels.join(", ");
  }
  return custom;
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
    const value = resolveNativeAnswerValue(question, draft);
    if (!value) {
      throw new Error(`请先回答或跳过第 ${i + 1} 题`);
    }
    answers[question.id] = value;
    if (item.requestName === "request_user_input_async") {
      answers[String(i)] = value;
    } else if (question.title && question.title !== question.id) {
      answers[question.title] = value;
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
