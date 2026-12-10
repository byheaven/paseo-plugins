import assert from "node:assert/strict";
import { test } from "node:test";
import {
  completeAnswerText,
  fillRecommendedRemainingDraft,
  nextUnhandledIndex,
  questionAction,
  recommendedRemainingCount,
} from "./question-deck";
import type { InboxAnswerDraft, ParsedQuestion } from "./types";

const questions: ParsedQuestion[] = [
  {
    id: "plan",
    number: 1,
    title: "Plan?",
    options: [
      { letter: "A", label: "Pilot", recommended: true },
      { letter: "B", label: "Full", recommended: false },
    ],
    allowCustom: true,
    multiSelect: false,
  },
  { id: "timing", number: 2, title: "When?", options: [], allowCustom: true, multiSelect: false },
  {
    id: "scope",
    number: 3,
    title: "Scope?",
    options: [
      { letter: "A", label: "Team", recommended: true },
      { letter: "B", label: "Solo", recommended: false },
    ],
    allowCustom: true,
    multiSelect: false,
  },
];
const written = { letters: [], useCustom: true, customText: "After rehearsal" };
const combined = { letters: ["A"], useCustom: false, customText: "Small group" };
const skipped = { letters: [], useCustom: false, customText: "", skipped: true };
const complete: InboxAnswerDraft = {
  plan: combined,
  timing: written,
  scope: { letters: ["B"], useCustom: false, customText: "" },
};

test("continuing a non-final answer only navigates, including when revisiting a completed draft", () => {
  for (const draft of [{ plan: written }, { plan: combined }, complete] satisfies InboxAnswerDraft[]) {
    const action = questionAction(questions, draft, 0);
    assert.equal(action.kind === "next" && action.enabled && action.target, 1);
  }
  const whitespace = { ...written, customText: " \n " };
  assert.equal(questionAction(questions, { plan: whitespace, timing: written }, 0).enabled, false);
});

test("final confirmation locates an earlier omission and never serializes an unhandled reply", () => {
  const draftWithHole: InboxAnswerDraft = { timing: written, scope: { letters: ["A"], useCustom: false, customText: "" } };
  const action = questionAction(questions, draftWithHole, 2);
  assert.equal(action.kind === "missing" && action.enabled && action.target, 0);
  assert.throws(() => completeAnswerText(questions, draftWithHole), /第 1 题/);
  assert.throws(() => completeAnswerText(questions, { plan: combined }), /第 2 题/);
  assert.equal(questionAction(questions, { plan: combined }, 2).enabled, false);
});

test("skipping an individual question enables send and explicitly states skipped questions", () => {
  const draft: InboxAnswerDraft = {
    plan: { letters: ["B"], useCustom: false, customText: "" },
    timing: skipped,
    scope: { letters: ["A"], useCustom: false, customText: "" },
  };
  assert.equal(nextUnhandledIndex(questions, { plan: skipped }, 0), 1);
  assert.equal(nextUnhandledIndex(questions, { plan: combined, scope: skipped }, 2), 1);
  const action = questionAction(questions, draft, 2);
  assert.ok(action.enabled && action.kind === "send");
  const answer = completeAnswerText(questions, draft);
  assert.equal(answer, "1B 3A\n\n2：跳过");
});

test("skipping every question disables send instead of sending an empty all-skipped turn", () => {
  const allSkipped: InboxAnswerDraft = { plan: skipped, timing: skipped, scope: skipped };
  const action = questionAction(questions, allSkipped, 2);
  assert.equal(action.kind, "send");
  assert.equal(action.enabled, false);
  assert.throws(() => completeAnswerText(questions, allSkipped), /至少回答 1 题/);
});

test("fillRecommendedRemainingDraft fills only unhandled recommended questions and preserves answers and skips", () => {
  const initial: InboxAnswerDraft = {
    plan: { letters: ["B"], useCustom: false, customText: "" },
    timing: skipped,
  };
  assert.equal(recommendedRemainingCount(questions, initial), 1);
  const result = fillRecommendedRemainingDraft(questions, initial);
  assert.equal(result.filledCount, 1);
  assert.deepEqual(result.draft.plan?.letters, ["B"]);
  assert.equal(result.draft.timing?.skipped, true);
  assert.deepEqual(result.draft.scope?.letters, ["A"]);
  assert.equal(result.nextIndex, 2);

  const partial = fillRecommendedRemainingDraft(questions, {});
  assert.equal(partial.filledCount, 2);
  assert.deepEqual(partial.draft.plan?.letters, ["A"]);
  assert.deepEqual(partial.draft.scope?.letters, ["A"]);
  assert.equal(partial.nextIndex, 1);
});

test("final confirmation preserves both the selection and supplementary text in the originating reply", () => {
  const action = questionAction(questions, complete, 2);
  assert.ok(action.enabled && action.kind === "send");
  const answer = completeAnswerText(questions, complete);
  assert.match(answer, /1A/);
  assert.match(answer, /Small group/);
  assert.match(answer, /After rehearsal/);
  assert.match(answer, /3B/);
});

test("includeOptionLabels formats structured answers with readable option labels for standalone chat history", () => {
  const single: ParsedQuestion[] = [questions[0]!];
  assert.equal(
    completeAnswerText(single, { plan: { letters: ["A"], useCustom: false, customText: "" } }, { includeOptionLabels: true }),
    "A. Pilot",
  );
  assert.equal(
    completeAnswerText(single, { plan: combined }, { includeOptionLabels: true }),
    "A. Pilot\n\n补充：Small group",
  );

  const multi = completeAnswerText(
    questions,
    {
      plan: { letters: ["B"], useCustom: false, customText: "" },
      timing: skipped,
      scope: { letters: ["A"], useCustom: false, customText: "先做 A" },
    },
    { includeOptionLabels: true },
  );
  assert.equal(multi, "1. B. Full\n2：跳过\n3. A. Team（补充：先做 A）");
});
