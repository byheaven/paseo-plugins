import assert from "node:assert/strict";
import test from "node:test";
import {
  findInboxItem,
  inboxNoticeParams,
  isTapFromPreviousItem,
  noticePresentation,
  opensInInbox,
  resolveInboxNotice,
} from "./inbox-navigation";
import { buildNativeQuestionItem } from "./native-questions";
import { fingerprintString } from "./question-parser";
import type { StructuredQuestionInboxItem } from "./types";

const question = (id: string, serverId = "office") => buildNativeQuestionItem({
  serverId, hostLabel: "Office", agentId: "run", workspaceId: null,
  agentTitle: "Release", workspaceTitle: null, provider: "codex",
  project: { key: "app", label: "App", order: 1 },
  isBot: false, scheduleId: null, askedAt: 1000,
  request: { id, name: "request_user_input_async", kind: "question", title: `Confirm ${id}` },
})!;

test("both tap paths wait for the specific request, never another host or a sibling", () => {
  const first = question("build");
  const otherHost = question("publish", "home");
  const requested = question("publish");
  const data = {
    serverId: "office", agentId: "run", fingerprint: requested.fingerprint,
    notice: "1", view: "pending", focusAt: "1000",
  };
  for (const params of [data, inboxNoticeParams(data)]) {
    const target = resolveInboxNotice(params, "home")!;
    const others = [first, otherHost];
    assert.equal(findInboxItem(others, target), undefined);
    assert.equal(findInboxItem([...others, requested], target), requested);
    assert.equal(noticePresentation(requested, [...others, requested]), "request");
    assert.equal(noticePresentation(requested, [otherHost, requested]), "chat");
    assert.equal(findInboxItem(others, target), undefined);
  }
});

test("a shortened request ID must still have one match in its original conversation", () => {
  const wanted = question("long-request-".repeat(100));
  const target = resolveInboxNotice(inboxNoticeParams({
    serverId: "office", agentId: "run", fingerprint: `hash:${fingerprintString(wanted.fingerprint)}`,
  }), "home")!;
  const others = [{ ...wanted, agentId: "other" }, { ...wanted, serverId: "home" }, question("old")];
  assert.equal(findInboxItem(others, target), undefined);
  assert.equal(findInboxItem([...others, wanted], target), wanted);
  assert.equal(findInboxItem([wanted, { ...wanted, requestId: "conflicting" }], target), undefined);
  assert.equal(findInboxItem([wanted], { ...target, serverId: "" }), undefined);
});

test("legacy notices target only the originating host's card and sidebar links remain ordinary", () => {
  const card = (serverId: string, cardId: string): StructuredQuestionInboxItem => {
    const item = question("release", serverId);
    const createdAtIso = new Date(item.askedAt).toISOString();
    return {
      ...item, kind: "structured-question", cardId, createdAtIso,
      fingerprint: `card:${serverId}:run:${cardId}`,
      cardData: { cardId, createdAt: createdAtIso, status: "pending", questions: item.questions },
    };
  };
  const wanted = card("office", "new");
  const older = card("office", "old");
  const data = { agentId: "run", cardId: "new" };
  for (const params of [data, inboxNoticeParams(data)]) {
    const target = resolveInboxNotice(params, "office")!;
    const others = [older, card("home", "new")];
    assert.equal(findInboxItem(others, target), undefined);
    assert.equal(findInboxItem([...others, wanted], target), wanted);
    assert.equal(findInboxItem([older, wanted], { ...target, fingerprint: older.fingerprint }), undefined);
  }
  const ambiguous = resolveInboxNotice({ agentId: "run" }, "office")!;
  assert.equal(findInboxItem([older, wanted], ambiguous), undefined);
  assert.equal(resolveInboxNotice({ agentId: "run", focusAt: "999" }, "office"), null);
  assert.equal(resolveInboxNotice({ view: "auto" }, "office"), null);
});

test("a report opens where it can be marked read; everything else opens its conversation", () => {
  const phoneApp = { compact: true, platform: "ios" };
  const tabletApp = { compact: false, platform: "ios" };
  const narrowWeb = { compact: true, platform: "web" };
  const wideWeb = { compact: false, platform: "web" };

  for (const layout of [phoneApp, tabletApp, narrowWeb]) {
    assert.equal(opensInInbox({ kind: "report" }, layout, true), true);
    assert.equal(opensInInbox({ kind: "native-question" }, layout, true), false);
    assert.equal(opensInInbox({ kind: "permission" }, layout, true), false);
    assert.equal(opensInInbox({ kind: "error" }, layout, true), false);
  }
  assert.equal(opensInInbox({ kind: "report" }, wideWeb, true), false);
  assert.equal(opensInInbox({ kind: "native-question" }, wideWeb, false), true);
});

test("a double tap marks one report read, and the next deliberate tap marks the next", () => {
  const nextShownAt = 10_000;
  assert.equal(isTapFromPreviousItem(nextShownAt, nextShownAt + 220), true);
  assert.equal(isTapFromPreviousItem(nextShownAt, nextShownAt + 1_000), false);
});
