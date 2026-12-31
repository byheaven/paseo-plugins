import assert from "node:assert/strict";
import test from "node:test";
import { extractLatestAssistantReply } from "./report-blocks";

test("a follow-up at the same timestamp supersedes the previous reply by timeline order", () => {
  const timestamp = "2026-01-01T10:00:00Z";
  const reply = { timestamp, item: { type: "assistant_message", text: "Ready for review" } };
  const followup = { timestamp, item: { type: "user_message", text: "Check again" } };
  assert.ok(extractLatestAssistantReply([reply], 0));
  assert.equal(extractLatestAssistantReply([reply, followup], 0), null);
});
