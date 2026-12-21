import { useEffect, useRef, type KeyboardEvent } from "react";
import { Platform, type GestureResponderEvent } from "react-native";
import {
  normalizeQuestionAnswers,
  type QuestionDraftPayload,
} from "../shared/drafts";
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
  return (
    getDraftPayload(fingerprint, "question") ?? {
      kind: "question",
      answers: {},
      activeIndex: 0,
      holdBeforeSend: false,
    }
  );
}

export function useQuestionDeck(
  target: QuestionDraftTarget,
  questions: readonly ParsedQuestion[],
  busy: boolean,
  send: (draft: InboxAnswerDraft, letter?: string) => void,
  onEdit?: () => void,
  options?: { readonly draftOnly?: boolean },
) {
  const stored = useItemDraft(target.fingerprint, "question");
  const draft = stored?.answers ?? EMPTY_DRAFT;
  const activeIndex = stored?.activeIndex ?? 0;
  const holdBeforeSend = stored?.holdBeforeSend ?? false;
  const lastOptionQuestion = useRef<string | null>(null);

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
  const supportsQuickAutoSend =
    !options?.draftOnly &&
    questions.length === 1 &&
    !question?.multiSelect &&
    (question?.options.length ?? 0) > 0;
  const quickSend =
    supportsQuickAutoSend &&
    !!question &&
    !holdBeforeSend &&
    !answerFor(draft, question).customText.trim();

  function persist(
    next: QuestionDraftPayload,
    options: { immediate?: boolean; skipRemoteSync?: boolean } = {},
  ) {
    upsertLocalDraft({
      fingerprint: target.fingerprint,
      serverId: target.serverId,
      agentId: target.agentId,
      workspaceId: target.workspaceId,
      payload: {
        kind: "question",
        answers: normalizeQuestionAnswers(next.answers),
        activeIndex: Math.max(0, Math.min(next.activeIndex, Math.max(0, questions.length - 1))),
        holdBeforeSend: next.holdBeforeSend,
      },
      immediate: options.immediate,
      skipRemoteSync: options.skipRemoteSync,
    });
  }

  function setHoldBeforeSend(next: boolean | ((prev: boolean) => boolean)) {
    const current = readCurrentPayload(target.fingerprint);
    const resolved = typeof next === "function" ? next(current.holdBeforeSend) : next;
    persist({ ...current, holdBeforeSend: resolved }, { immediate: true });
  }

  function goTo(targetIndex: number) {
    if (busy || targetIndex < 0 || targetIndex >= questions.length) return;
    const current = readCurrentPayload(target.fingerprint);
    if (current.activeIndex === targetIndex) return;
    persist({ ...current, activeIndex: targetIndex }, { immediate: true });
  }

  function activate() {
    if (!enabled) return;
    if (action.kind === "send") send(draft);
    else goTo(action.target);
  }

  function toggleOption(letter: string) {
    if (busy || !question) return;
    onEdit?.();
    const prevPayload = readCurrentPayload(target.fingerprint);
    const prevDraft = prevPayload.answers;
    const current = answerFor(prevDraft, question);
    const selected = !current.skipped && current.letters.includes(letter);
    let letters: string[];
    if (question.multiSelect) {
      letters = selected
        ? current.letters.filter((chosen) => chosen !== letter)
        : [...(current.skipped ? [] : current.letters), letter].sort();
    } else {
      letters = selected && !quickSend ? [] : [letter];
    }
    const customText = current.skipped ? "" : current.customText;
    const nextAnswers: InboxAnswerDraft = {
      ...prevDraft,
      [question.id]: {
        letters,
        customText,
        useCustom: !letters.length && !!customText.trim(),
        skipped: false,
      },
    };
    const nextAction = questionAction(questions, nextAnswers, index);
    const nextIndex =
      !quickSend &&
      !question.multiSelect &&
      letters.length > 0 &&
      !customText.trim() &&
      nextAction.kind === "next"
        ? nextAction.target
        : index;

    persist(
      {
        kind: "question",
        answers: nextAnswers,
        activeIndex: nextIndex,
        holdBeforeSend: prevPayload.holdBeforeSend,
      },
      { immediate: true, skipRemoteSync: quickSend },
    );

    if (quickSend) send(nextAnswers, letter);
  }

  function updateText(text: string) {
    if (busy || !question) return;
    onEdit?.();
    const prevPayload = readCurrentPayload(target.fingerprint);
    const prevDraft = prevPayload.answers;
    const current = answerFor(prevDraft, question);
    const letters = current.skipped ? [] : current.letters;
    const nextAnswers: InboxAnswerDraft = {
      ...prevDraft,
      [question.id]: {
        letters,
        customText: text,
        useCustom: !letters.length && !!text.trim(),
        skipped: false,
      },
    };
    persist(
      {
        kind: "question",
        answers: nextAnswers,
        activeIndex: index,
        holdBeforeSend: prevPayload.holdBeforeSend,
      },
      { immediate: false },
    );
  }

  function toggleSkipCurrent() {
    if (busy || !question || !isDeck) return;
    onEdit?.();
    const prevPayload = readCurrentPayload(target.fingerprint);
    const prevDraft = prevPayload.answers;
    if (isSkipped(question, prevDraft)) {
      const nextAnswers: InboxAnswerDraft = {
        ...prevDraft,
        [question.id]: { letters: [], customText: "", useCustom: false, skipped: false },
      };
      persist(
        {
          kind: "question",
          answers: nextAnswers,
          activeIndex: index,
          holdBeforeSend: prevPayload.holdBeforeSend,
        },
        { immediate: true },
      );
      return;
    }
    const nextAnswers: InboxAnswerDraft = {
      ...prevDraft,
      [question.id]: { letters: [], customText: "", useCustom: false, skipped: true },
    };
    const targetIndex = nextUnhandledIndex(questions, nextAnswers, index);
    persist(
      {
        kind: "question",
        answers: nextAnswers,
        activeIndex: targetIndex >= 0 ? targetIndex : index,
        holdBeforeSend: prevPayload.holdBeforeSend,
      },
      { immediate: true },
    );
  }

  function fillRecommended() {
    if (busy || !isDeck) return;
    onEdit?.();
    const prevPayload = readCurrentPayload(target.fingerprint);
    const {
      draft: nextAnswers,
      filledCount,
      nextIndex,
    } = fillRecommendedRemainingDraft(questions, prevPayload.answers);
    if (filledCount === 0) return;
    persist(
      {
        kind: "question",
        answers: nextAnswers,
        activeIndex: nextIndex,
        holdBeforeSend: prevPayload.holdBeforeSend,
      },
      { immediate: true },
    );
  }

  function buttonProps(press: () => void, option = false) {
    return {
      ...(Platform.OS === "web" && { onKeyDownCapture: preventRepeatedActivation }),
      onPress(event: GestureResponderEvent) {
        const click = event.nativeEvent;
        const repeated = "detail" in click && typeof click.detail === "number" && click.detail > 1;
        if (repeated && (!option || lastOptionQuestion.current !== question?.id)) return;
        lastOptionQuestion.current = option ? question.id : null;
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
    quickSend,
    supportsQuickAutoSend,
    holdBeforeSend,
    setHoldBeforeSend,
    goTo,
    activate,
    updateText,
    toggleSkipCurrent,
    fillRecommended,
    primaryButtonProps: buttonProps(activate),
    skipButtonProps: buttonProps(toggleSkipCurrent),
    fillRecommendedButtonProps: buttonProps(fillRecommended),
    optionButtonProps: (letter: string) => buttonProps(() => toggleOption(letter), true),
  };
}
