import assert from "node:assert/strict";
import test from "node:test";
import { isNativeModeGuardExcludedHelper, shouldGuardDispatch, type GuardSession } from "./agent-helpers";
import { checkAgentEligibility } from "./auto-resume";
import { residentBot } from "./bot-identity";
import { checkErrorRetryEligibility } from "./error-retry";

type Session = Pick<GuardSession, "metadata" | "labels">;

const RESIDENTS: Session[] = [
  { metadata: { "personal-assistants.bot-id": " primary " } },
  { labels: { "paseo-bots.bot": "bot" } },
  { metadata: { "bot-identity.id": "acme:42" } },
  { labels: { "bot-identity.id": "acme:42" } },
];
const HELPERS: Session[] = [
  { metadata: { "personal-assistants.memory-extractor": "primary" } },
  { labels: { "paseo-bots.helper": "auto-rename" } },
  { metadata: { "bot-identity.id": "acme:42", "bot-identity.role": "helper" } },
];
const WORKERS: Session[] = [
  { metadata: { "personal-assistants.delegated-bot-id": "primary" } },
  { labels: { "paseo-bots.bot": "bot", "paseo-bots.asked-by": "other" } },
  { labels: { "paseo-bots.bot": "bot", "paseo-bots.routine": "daily" } },
  { metadata: { "bot-identity.id": "acme:42", "bot-identity.role": "delegated" } },
  { metadata: { "bot-identity.id": "acme:42", "bot-identity.role": "routine" } },
];

test("resident bots from every source recover from errors but never wait for quota themselves", () => {
  for (const session of RESIDENTS) {
    const agent = { provider: "mock", cwd: "/project", ...session };
    assert.deepEqual(checkAgentEligibility({ agent, workspaceBackground: false }), { eligible: false, reason: "bot" });
    assert.deepEqual(checkErrorRetryEligibility({ agent, workspaceBackground: true }), { eligible: true, isBot: true });
  }
});

test("a bot's workers and folder neighbours are ordinary tasks, and its helpers are ignored", () => {
  const cwd = "/plugin-data/personal-assistants/bots/primary/workspace";
  for (const session of [...WORKERS, {}, { metadata: { "personal-assistants.bot-id": " " } }]) {
    const agent = { provider: "mock", cwd, ...session };
    assert.equal(residentBot(agent), null);
    assert.equal(checkAgentEligibility({ agent, workspaceBackground: false }).eligible, true);
    assert.deepEqual(checkErrorRetryEligibility({ agent, workspaceBackground: true }), { eligible: false, reason: "background" });
    assert.deepEqual(checkAgentEligibility({ agent: { ...agent, parentAgentId: "parent" }, workspaceBackground: false }),
      { eligible: false, reason: "subagent" });
  }
  for (const session of HELPERS) {
    const agent = { provider: "mock", cwd, ...session };
    assert.deepEqual(checkAgentEligibility({ agent, workspaceBackground: false }), { eligible: false, reason: "hidden_helper" });
    assert.deepEqual(checkErrorRetryEligibility({ agent, workspaceBackground: false }), { eligible: false, reason: "hidden_helper" });
  }
});

test("declaring a bot identity never changes which sessions run without approval", () => {
  const declared = [...RESIDENTS.slice(1), ...WORKERS.slice(1), ...HELPERS.slice(1)];
  const contexts: GuardSession[] = [
    {}, { parentAgentId: "parent" }, { labels: { "paseo.schedule-id": "daily" } },
    { metadata: { "personal-assistants.delegation-task-id": "task" } },
  ].flatMap((context) => [context, { ...context, background: true }, { ...context, workspaceBackground: true }]);
  const mark = (context: GuardSession, session: Session): GuardSession => ({
    ...context,
    metadata: { ...context.metadata, ...session.metadata },
    labels: { ...context.labels, ...session.labels },
  });
  for (const context of contexts) {
    for (const session of declared) {
      assert.equal(shouldGuardDispatch(mark(context, session)), shouldGuardDispatch(context));
      assert.equal(isNativeModeGuardExcludedHelper(mark(context, session)), isNativeModeGuardExcludedHelper(context));
    }
  }
  assert.equal(shouldGuardDispatch(mark({ parentAgentId: "parent" }, HELPERS[0]!)), false);
});

test("abnormal personal-assistants extractor and event-run markers stay protected from unattended approvals", () => {
  for (const abnormal of [1, {}, "   "]) {
    assert.equal(
      shouldGuardDispatch({
        parentAgentId: "parent",
        metadata: { "personal-assistants.memory-extractor": abnormal },
      }),
      false,
    );
    assert.equal(
      isNativeModeGuardExcludedHelper({
        parentAgentId: "parent",
        metadata: { "personal-assistants.memory-extractor": abnormal },
      }),
      true,
    );
    assert.equal(
      shouldGuardDispatch({
        parentAgentId: "parent",
        metadata: { "personal-assistants.event-run": abnormal },
      }),
      false,
    );
  }
});

test("existing dispatch evidence keeps its current approval treatment", () => {
  const shared = { workspaceBackground: true };
  assert.equal(isNativeModeGuardExcludedHelper({ ...shared, ...RESIDENTS[0] }), false);
  assert.equal(isNativeModeGuardExcludedHelper(shared), true);
  assert.equal(shouldGuardDispatch({ ...shared, ...WORKERS[0] }), true);
  assert.equal(shouldGuardDispatch({
    metadata: { "personal-assistants.delegation-task-id": "task", "personal-assistants.event-run": "run" },
  }), false);
});
