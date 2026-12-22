import { useEffect, useRef, type KeyboardEvent } from "react";
import { Platform, type GestureResponderEvent } from "react-native";
import { questionDraftPayload, type QuestionDraftPayload } from "../shared/drafts";
import {
  answerFor,
  fillRecommendedRemainingDraft,
  hasAnswer,
  isSkipped,
  nextUnhandledIndex,
  questionAction,
  recommendedRemainingCount,
} from "../shared/question-deck";
import type { InboxAnswerDraft, ParsedQuestion } from "../shared/types";
import {
  flushDraft,
  getDraftPayload,
  upsertLocalDraft,
  useItemDraft,
} from "./draft-store";

export interface QuestionDraftTarget {
  readonly fingerprint: string;
  readonly serverId: string;
  readonly agentId: string;
  readonly workspaceId?: string | null;
}

const EMPTY_DRAFT: InboxAnswerDraft = {};

function preventRepeatedActivation(event: KeyboardEvent) {
  if (event.repeat && (event.key === "Enter" || event.key === " ")) {
    event.preventDefault();
    event.stopPropagation();
  }
}

function readCurrentPayload(fingerprint: string): QuestionDraftPayload {
  return getDraftPayload(fingerprint, "question") ?? questionDraftPayload({}, 0);
}

export function useQuestionDeck(
  target: QuestionDraftTarget,
  questions: readonly ParsedQuestion[],
  busy: boolean,
  send: (draft: InboxAnswerDraft) => void,
  onEdit?: () => void,
  options?: { readonly draftOnly?: boolean },
) {
  const stored = useItemDraft(target.fingerprint, "question");
  const draft = stored?.answers ?? EMPTY_DRAFT;
  const activeIndex = stored?.activeIndex ?? 0;
  const lastOption = useRef<{ questionId: string; letter: string } | null>(null);

  useEffect(() => {
    const fp = target.fingerprint;
    return () => {
      flushDraft(fp);
    };
  }, [target.fingerprint]);

  const index = Math.min(activeIndex, Math.max(0, questions.length - 1));
  const question = questions[index];
  const isDeck = questions.length > 1;
  const action = questionAction(questions, draft, index);
  const enabled = !busy && action.enabled && !(options?.draftOnly && action.kind === "send");
  const currentSkipped = !!question && isSkipped(question, draft);
  const answeredCount = questions.filter((q) => hasAnswer(q, draft)).length;
  const skippedCount = questions.filter((q) => isSkipped(q, draft)).length;
  const recommendedRemaining = isDeck ? recommendedRemainingCount(questions, draft) : 0;

  function persist(answers: InboxAnswerDraft, nextIndex: number, immediate = true) {
    upsertLocalDraft({
      fingerprint: target.fingerprint,
      serverId: target.serverId,
      agentId: target.agentId,
      workspaceId: target.workspaceId,
      payload: questionDraftPayload(
        answers,
        Math.max(0, Math.min(nextIndex, Math.max(0, questions.length - 1))),
      ),
      immediate,
    });
  }

  function goTo(targetIndex: number) {
    if (busy || targetIndex < 0 || targetIndex >= questions.length) return;
    const current = readCurrentPayload(target.fingerprint);
    if (current.activeIndex === targetIndex) return;
    persist(current.answers, targetIndex);
  }

  function activate() {
    if (!enabled) return;
    if (action.kind === "send") send(draft);
    else goTo(action.target);
  }

  function toggleOption(letter: string) {
    if (busy || !question) return;
    onEdit?.();
    const { answers } = readCurrentPayload(target.fingerprint);
    const current = answerFor(answers, question);
    const selected = !current.skipped && current.letters.includes(letter);
    let letters: string[];
    if (question.multiSelect) {
      letters = selected
        ? current.letters.filter((chosen) => chosen !== letter)
        : [...(current.skipped ? [] : current.letters), letter].sort();
    } else {
      letters = selected ? [] : [letter];
    }
    const customText = current.skipped ? "" : current.customText;
    persist(
      {
        ...answers,
        [question.id]: {
          letters,
          customText,
          useCustom: !letters.length && !!customText.trim(),
          skipped: false,
        },
      },
      index,
    );
  }

  function updateText(text: string) {
    if (busy || !question) return;
    onEdit?.();
    const { answers } = readCurrentPayload(target.fingerprint);
    const current = answerFor(answers, question);
    const letters = current.skipped ? [] : current.letters;
    persist(
      {
        ...answers,
        [question.id]: {
          letters,
          customText: text,
          useCustom: !letters.length && !!text.trim(),
          skipped: false,
        },
      },
      index,
      false,
    );
  }

  function toggleSkipCurrent() {
    if (busy || !question || !isDeck) return;
    onEdit?.();
    const { answers } = readCurrentPayload(target.fingerprint);
    const skipped = !isSkipped(question, answers);
    const nextAnswers: InboxAnswerDraft = {
      ...answers,
      [question.id]: { letters: [], customText: "", useCustom: false, skipped },
    };
    const targetIndex = skipped ? nextUnhandledIndex(questions, nextAnswers, index) : -1;
    persist(nextAnswers, targetIndex >= 0 ? targetIndex : index);
  }

  function fillRecommended() {
    if (busy || !isDeck) return;
    onEdit?.();
    const {
      draft: nextAnswers,
      filledCount,
      nextIndex,
    } = fillRecommendedRemainingDraft(questions, readCurrentPayload(target.fingerprint).answers);
    if (filledCount > 0) persist(nextAnswers, nextIndex);
  }

  function buttonProps(press: () => void, letter?: string) {
    return {
      ...(Platform.OS === "web" && { onKeyDownCapture: preventRepeatedActivation }),
      onPress(event: GestureResponderEvent) {
        const click = event.nativeEvent;
        const repeated = "detail" in click && typeof click.detail === "number" && click.detail > 1;
        if (repeated) {
          const previous = lastOption.current;
          if (letter === undefined || previous?.questionId !== question?.id) return;
          // A double-click on a single choice would otherwise select it and clear it again.
          if (!question?.multiSelect && previous?.letter === letter) return;
        }
        lastOption.current =
          letter !== undefined && question ? { questionId: question.id, letter } : null;
        press();
      },
    };
  }

  return {
    draft,
    index,
    isDeck,
    action,
    enabled,
    currentSkipped,
    answeredCount,
    skippedCount,
    recommendedRemaining,
    goTo,
    activate,
    updateText,
    toggleSkipCurrent,
    fillRecommended,
    primaryButtonProps: buttonProps(activate),
    skipButtonProps: buttonProps(toggleSkipCurrent),
    fillRecommendedButtonProps: buttonProps(fillRecommended),
    optionButtonProps: (letter: string) => buttonProps(() => toggleOption(letter), letter),
  };
}
