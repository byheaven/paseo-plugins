import assert from "node:assert/strict";
import test from "node:test";
import { extractBotId, isNativeModeGuardExcludedHelper } from "./agent-helpers";
import { checkAgentEligibility } from "./auto-resume";
import { checkErrorRetryEligibility } from "./error-retry";

test("shared bot paths cannot grant recovery or background workspace exceptions", () => {
  const cwd = "/plugin-data/personal-assistants/bots/primary/workspace";
  const agent = { cwd, provider: "mock", metadata: {} };
  for (const metadata of [{}, { "personal-assistants.bot-id": " " }, { "personal-assistants.bot-id": 1 },
    { "personal-assistants.delegated-bot-id": "primary" }]) {
    const candidate = { ...agent, metadata };
    assert.equal(extractBotId(candidate), null);
    assert.deepEqual(checkErrorRetryEligibility({ agent: candidate, workspaceBackground: true }),
      { eligible: false, reason: "background" });
  }
  assert.equal(checkAgentEligibility({ agent, workspaceBackground: false }).eligible, true);
  assert.deepEqual(checkAgentEligibility({ agent: { ...agent, parentAgentId: "parent" }, workspaceBackground: false }),
    { eligible: false, reason: "subagent" });
  assert.equal(isNativeModeGuardExcludedHelper({ ...agent, workspaceBackground: true }), true);

  const bot = { ...agent, cwd: "/project", metadata: { "personal-assistants.bot-id": " primary " } };
  assert.equal(extractBotId(bot), "primary");
  assert.deepEqual(checkAgentEligibility({ agent: bot, workspaceBackground: false }), { eligible: false, reason: "bot" });
  assert.deepEqual(checkErrorRetryEligibility({ agent: bot, workspaceBackground: true }), { eligible: true, isBot: true });
  assert.equal(isNativeModeGuardExcludedHelper({ ...bot, workspaceBackground: true }), false);
});
