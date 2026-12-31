import { useEffect, useMemo, useRef, type KeyboardEvent } from "react";
import { Platform, type GestureResponderEvent } from "react-native";
import {
  activeQuestionFeedbackFromDraft,
  questionDraftPayload,
  type QuestionDraftPayload,
  type QuestionFeedbackDraftMap,
} from "../shared/drafts";
import type { DecisionFeedbackValue } from "../shared/decision-feedback";
import {
  answerFor,
  fillRecommendedRemainingDraft,
  hasAnswer,
  isSkipped,
  nextUnhandledIndex,
  questionAction,
  recommendedRemainingCount,
} from "../shared/question-deck";
import type {
  InboxAnswerDraft,
  ParsedQuestion,
  QuestionAnswerSelection,
} from "../shared/types";
import {
  flushDraft,
  getDraftPayload,
  getDraftRecord,
  upsertLocalDraft,
  useItemDraft,
} from "./draft-store";

export interface QuestionDraftTarget {
  readonly fingerprint: string;
  readonly serverId: string;
  readonly agentId: string;
  readonly workspaceId?: string | null;
  readonly openedAt?: string;
}

const EMPTY_DRAFT: InboxAnswerDraft = {};

function preventRepeatedActivation(event: KeyboardEvent) {
  if (event.repeat && (event.key === "Enter" || event.key === " ")) {
    event.preventDefault();
    event.stopPropagation();
  }
}

const DOUBLE_PRESS_MS = 350;
const SAME_SPOT_PX = 24;

interface Press {
  readonly at: number;
  readonly x: number;
  readonly y: number;
  /** How many clicks the browser counted in a row, or 0 without a pointer. Phones do not report it. */
  readonly count: number;
}

function readPress(event: GestureResponderEvent): Press {
  const native = event.nativeEvent as unknown as Readonly<Record<string, unknown>>;
  const number = (key: string) => (typeof native[key] === "number" ? native[key] : undefined);
  return {
    // The time of the press itself: a busy app may handle two slow presses back to back.
    at: number("timeStamp") ?? number("timestamp") ?? Date.now(),
    x: number("pageX") ?? 0,
    y: number("pageY") ?? 0,
    count: number("detail") ?? 1,
  };
}

function isWithinDoublePress(from: number, to: number): boolean {
  return to >= from && to - from <= DOUBLE_PRESS_MS;
}

// One press can put the next question, or the next inbox card, under the same finger.
let lastConfirm: Press | null = null;

function continuesConfirmedPress(press: Press): boolean {
  if (
    !lastConfirm ||
    !isWithinDoublePress(lastConfirm.at, press.at) ||
    Math.abs(press.x - lastConfirm.x) > SAME_SPOT_PX ||
    Math.abs(press.y - lastConfirm.y) > SAME_SPOT_PX
  ) {
    return false;
  }
  lastConfirm = press;
  return true;
}

/** Handles the first press of a burst, so the rest cannot reach whatever this press moves there. */
export function onFirstPress(press: () => void) {
  return (event: GestureResponderEvent) => {
    const current = readPress(event);
    // A keyboard or a screen reader names its target, so nothing can slide under the press.
    if (current.count === 0) return press();
    if (continuesConfirmedPress(current) || current.count > 1) return;
    lastConfirm = current;
    press();
  };
}

/** Changes with every edit, including one made in another place that shows the same question. */
function draftVersion(fingerprint: string): number {
  return getDraftRecord(fingerprint)?.updatedAt ?? 0;
}

function readCurrentPayload(
  fingerprint: string,
  expectedOpenedAt?: string,
): QuestionDraftPayload {
  const raw = getDraftPayload(fingerprint, "question");
  if (!raw) return questionDraftPayload({}, 0, undefined, expectedOpenedAt, undefined, false);
  if (expectedOpenedAt && raw.openedAt && raw.openedAt !== expectedOpenedAt) {
    // Reopened card: drop feedback and spin-off opt-in carried over from an earlier opening.
    return questionDraftPayload(raw.answers, raw.activeIndex, undefined, expectedOpenedAt, undefined, false);
  }
  return raw;
}

export function useQuestionDeck(
  target: QuestionDraftTarget,
  questions: readonly ParsedQuestion[],
  busy: boolean,
  send: (
    draft: InboxAnswerDraft,
    questionFeedback?: Record<string, DecisionFeedbackValue>,
    dispatchSpinOff?: boolean,
  ) => void,
  onEdit?: () => void,
  options?: { readonly draftOnly?: boolean },
) {
  const stored = useItemDraft(target.fingerprint, "question");
  const draft = stored?.answers ?? EMPTY_DRAFT;
  const activeIndex = stored?.activeIndex ?? 0;
  const openedAtMatches =
    !target.openedAt || !stored?.openedAt || stored.openedAt === target.openedAt;
  const questionFeedbackDraft = openedAtMatches ? stored?.questionFeedback : undefined;
  const spinOffSelected = openedAtMatches && stored?.spinOffSelected === true;
  const activeQuestionFeedback = useMemo(
    () => activeQuestionFeedbackFromDraft(questionFeedbackDraft),
    [questionFeedbackDraft],
  );
  const lastOption = useRef<{
    questionKey: string;
    letter: string;
    at: number;
    version: number;
    canSend: boolean;
  } | null>(null);
  const waitingClear = useRef<{
    timer: ReturnType<typeof setTimeout>;
    apply: () => void;
  } | null>(null);

  useEffect(() => {
    const fp = target.fingerprint;
    return () => {
      finishWaitingClear();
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

  function persist(
    answers: InboxAnswerDraft,
    nextIndex: number,
    immediate = true,
    nextQuestionFeedback?: QuestionFeedbackDraftMap,
    nextSpinOffSelected?: boolean,
  ) {
    const currentPayload = readCurrentPayload(target.fingerprint, target.openedAt);
    const resolvedQuestionFeedback =
      nextQuestionFeedback !== undefined
        ? nextQuestionFeedback
        : currentPayload.questionFeedback;
    const resolvedSpinOffSelected =
      nextSpinOffSelected !== undefined
        ? nextSpinOffSelected
        : currentPayload.spinOffSelected === true;
    upsertLocalDraft({
      fingerprint: target.fingerprint,
      serverId: target.serverId,
      agentId: target.agentId,
      workspaceId: target.workspaceId,
      payload: questionDraftPayload(
        answers,
        Math.max(0, Math.min(nextIndex, Math.max(0, questions.length - 1))),
        undefined,
        target.openedAt,
        resolvedQuestionFeedback,
        resolvedSpinOffSelected,
      ),
      immediate,
    });
  }

  function toggleSpinOff() {
    if (busy) return;
    endOptionPresses();
    onEdit?.();
    const current = readCurrentPayload(target.fingerprint, target.openedAt);
    persist(
      current.answers,
      current.activeIndex,
      true,
      current.questionFeedback,
      !(current.spinOffSelected === true),
    );
  }

  function toggleQuestionFeedback(questionId?: string) {
    const targetId = (questionId ?? question?.id ?? "").trim();
    if (busy || !targetId) return;
    endOptionPresses();
    onEdit?.();
    const current = readCurrentPayload(target.fingerprint, target.openedAt);
    const prevMap = current.questionFeedback ?? {};
    const prevEntry = prevMap[targetId];
    const nextValue: DecisionFeedbackValue | null =
      prevEntry?.feedback === "skip_next_time" ? null : "skip_next_time";
    const nextTimestamp = Math.max(Date.now(), (prevEntry?.updatedAt ?? 0) + 1);
    const nextMap: QuestionFeedbackDraftMap = {
      ...prevMap,
      [targetId]: { feedback: nextValue, updatedAt: nextTimestamp },
    };
    persist(current.answers, current.activeIndex, true, nextMap);
  }

  function isQuestionFeedbackActive(questionId: string): boolean {
    return activeQuestionFeedback[questionId] === "skip_next_time";
  }

  function cancelWaitingClear() {
    if (!waitingClear.current) return;
    clearTimeout(waitingClear.current.timer);
    waitingClear.current = null;
  }

  function finishWaitingClear() {
    const waiting = waitingClear.current;
    cancelWaitingClear();
    waiting?.apply();
  }

  /** Call before anything but an option press, so it neither pairs with one nor overtakes a clear. */
  function endOptionPresses() {
    lastOption.current = null;
    finishWaitingClear();
  }

  function goTo(targetIndex: number) {
    if (busy || targetIndex < 0 || targetIndex >= questions.length) return;
    endOptionPresses();
    const current = readCurrentPayload(target.fingerprint, target.openedAt);
    if (current.activeIndex === targetIndex) return;
    persist(current.answers, targetIndex);
  }

  function activate() {
    if (busy) return;
    endOptionPresses();
    const {
      answers,
      activeIndex: storedIndex,
      questionFeedback: storedQfb,
      spinOffSelected: storedSpinOff,
    } = readCurrentPayload(target.fingerprint, target.openedAt);
    const next = questionAction(
      questions,
      answers,
      Math.min(storedIndex, Math.max(0, questions.length - 1)),
    );
    if (!next.enabled || (options?.draftOnly && next.kind === "send")) return;
    const activeMap = activeQuestionFeedbackFromDraft(storedQfb);
    if (next.kind === "send") {
      send(
        answers,
        Object.keys(activeMap).length > 0 ? activeMap : undefined,
        storedSpinOff === true,
      );
    } else {
      goTo(next.target);
    }
  }

  function persistSelection(
    asked: ParsedQuestion,
    answers: InboxAnswerDraft,
    selection: Pick<QuestionAnswerSelection, "letters" | "customText">,
    immediate = true,
  ) {
    const { letters, customText } = selection;
    persist(
      {
        ...answers,
        [asked.id]: {
          letters,
          customText,
          useCustom: !letters.length && !!customText.trim(),
          skipped: false,
        },
      },
      index,
      immediate,
    );
  }

  /** A double press must not flash the choice off, so a clear waits until it cannot be one. */
  function clearUnlessPressedAgain(asked: ParsedQuestion) {
    const version = draftVersion(target.fingerprint);
    const apply = () => {
      // The same draft is open in the inbox, the popover and the chat. Leave a newer edit alone.
      if (draftVersion(target.fingerprint) !== version) return;
      const { answers } = readCurrentPayload(target.fingerprint, target.openedAt);
      persistSelection(asked, answers, {
        letters: [],
        customText: answerFor(answers, asked).customText,
      });
    };
    waitingClear.current = { timer: setTimeout(finishWaitingClear, DOUBLE_PRESS_MS), apply };
  }

  function toggleOption(asked: ParsedQuestion, letter: string) {
    const { answers } = readCurrentPayload(target.fingerprint, target.openedAt);
    const current = answerFor(answers, asked);
    const chosen = current.skipped ? [] : current.letters;
    const selected = chosen.includes(letter);
    if (selected && !asked.multiSelect) {
      clearUnlessPressedAgain(asked);
      return;
    }
    let letters = [letter];
    if (asked.multiSelect) {
      letters = selected
        ? chosen.filter((other) => other !== letter)
        : [...chosen, letter].sort();
    }
    persistSelection(asked, answers, {
      letters,
      customText: current.skipped ? "" : current.customText,
    });
  }

  function keepOption(asked: ParsedQuestion, letter: string) {
    cancelWaitingClear();
    const { answers } = readCurrentPayload(target.fingerprint, target.openedAt);
    const { letters, customText, skipped } = answerFor(answers, asked);
    if (!skipped && letters.includes(letter)) return;
    persistSelection(asked, answers, { letters: [letter], customText });
  }

  function pressOption(event: GestureResponderEvent, letter: string) {
    if (busy || !question) return;
    const press = readPress(event);
    if (continuesConfirmedPress(press)) return;
    const questionKey = `${target.fingerprint}:${index}`;
    const previous = lastOption.current;
    // The first click of this run landed on something else, such as the button that led here.
    if (press.count > 1 && previous?.questionKey !== questionKey) return;
    const canSend = !options?.draftOnly;
    onEdit?.();
    const again =
      !question.multiSelect &&
      previous?.questionKey === questionKey &&
      previous.letter === letter &&
      previous.version === draftVersion(target.fingerprint);
    const isDoublePress = again && isWithinDoublePress(previous.at, press.at);
    if (isDoublePress || (again && press.count > 1)) {
      keepOption(question, letter);
    } else {
      finishWaitingClear();
      toggleOption(question, letter);
    }
    const version = draftVersion(target.fingerprint);
    lastOption.current = { questionKey, letter, at: press.at, version, canSend };
    // A pair that began while the host was offline must not send once it is back.
    if (!isDoublePress || !canSend || !previous.canSend) return;
    lastConfirm = press;
    activate();
  }

  function updateText(text: string) {
    if (busy || !question) return;
    endOptionPresses();
    onEdit?.();
    const { answers } = readCurrentPayload(target.fingerprint, target.openedAt);
    const current = answerFor(answers, question);
    persistSelection(
      question,
      answers,
      { letters: current.skipped ? [] : current.letters, customText: text },
      false,
    );
  }

  function toggleSkipCurrent() {
    if (busy || !question || !isDeck) return;
    endOptionPresses();
    onEdit?.();
    const { answers } = readCurrentPayload(target.fingerprint, target.openedAt);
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
    endOptionPresses();
    onEdit?.();
    const {
      draft: nextAnswers,
      filledCount,
      nextIndex,
    } = fillRecommendedRemainingDraft(questions, readCurrentPayload(target.fingerprint, target.openedAt).answers);
    if (filledCount > 0) persist(nextAnswers, nextIndex);
  }

  const ignoreHeldKeys = Platform.OS === "web" && { onKeyDownCapture: preventRepeatedActivation };

  function buttonProps(press: () => void) {
    return { ...ignoreHeldKeys, onPress: onFirstPress(press) };
  }

  const currentQuestionFeedbackActive = !!question && isQuestionFeedbackActive(question.id);

  return {
    draft,
    questionFeedback: activeQuestionFeedback,
    currentQuestionFeedbackActive,
    isQuestionFeedbackActive,
    spinOffSelected,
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
    toggleQuestionFeedback,
    toggleSpinOff,
    fillRecommended,
    buttonProps,
    primaryButtonProps: buttonProps(activate),
    skipButtonProps: buttonProps(toggleSkipCurrent),
    spinOffButtonProps: buttonProps(toggleSpinOff),
    questionFeedbackButtonProps: (questionId?: string) =>
      buttonProps(() => toggleQuestionFeedback(questionId)),
    fillRecommendedButtonProps: buttonProps(fillRecommended),
    optionButtonProps: (letter: string) => ({
      ...ignoreHeldKeys,
      onPress: (event: GestureResponderEvent) => pressOption(event, letter),
    }),
  };
}
