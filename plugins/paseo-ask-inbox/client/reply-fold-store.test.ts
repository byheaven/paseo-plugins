import { setSystemTime } from "bun:test";
import assert from "node:assert/strict";
import test, { afterEach, beforeEach } from "node:test";
import {
  isSectionOpen,
  markChatOnScreen,
  noteReplyFinished,
  noteReplyStreaming,
  readReplyFold,
  replyFoldKey,
  resetReplyFoldStoreForTests,
  setSectionsOpen,
} from "./reply-fold-store";

const HOST = "host";
const CHAT = "chat";
const HASH = "hash";
const key = replyFoldKey(HOST, CHAT, HASH);

let now = 0;
function wait(ms: number) {
  now += ms;
  setSystemTime(now);
}

/** Streams a reply for ten seconds. Returns its finished item. */
function stream(text = "first second third") {
  const words = text.split(" ");
  for (let count = 1; count <= words.length; count += 1) {
    wait(10_000 / words.length);
    noteReplyStreaming({ text: words.slice(0, count).join(" ") });
  }
  return { text, messageId: "message" };
}

const startsOpen = () => isSectionOpen(readReplyFold(key), 3);

beforeEach(() => {
  now = Date.UTC(2030, 0, 1);
  setSystemTime(now);
  resetReplyFoldStoreForTests();
});
afterEach(() => setSystemTime());

test("a reply that finishes in front of the user stays open", () => {
  markChatOnScreen(HOST, CHAT);
  noteReplyFinished(stream(), HASH);
  assert.equal(startsOpen(), true);
});

test("a reply from history arrives folded, even in a chat on screen", () => {
  markChatOnScreen(HOST, CHAT);
  wait(60_000);
  noteReplyFinished({ text: "first second third" }, HASH);
  assert.equal(startsOpen(), false);
});

test("a reply that finishes while another chat or app is in front arrives folded", () => {
  const leave = markChatOnScreen(HOST, CHAT);
  const reply = stream();
  leave();
  markChatOnScreen(HOST, "another chat");
  noteReplyFinished(reply, HASH);
  assert.equal(startsOpen(), false);
});

test("a hidden chat that draws a finished reply on the way back shows it folded", () => {
  const reply = stream();
  wait(60_000);
  markChatOnScreen(HOST, CHAT);
  noteReplyFinished(reply, HASH);
  assert.equal(startsOpen(), false);
});

test("missed text that arrives in a burst on the way back does not count as watched", () => {
  markChatOnScreen(HOST, CHAT);
  wait(500);
  noteReplyStreaming({ text: "first second" });
  wait(500);
  noteReplyFinished({ text: "first second third" }, HASH);
  assert.equal(startsOpen(), false);
});

test("returning while the reply is still being written counts as watching it", () => {
  noteReplyStreaming({ text: "first" });
  wait(5_000);
  markChatOnScreen(HOST, CHAT);
  noteReplyFinished(stream(), HASH);
  assert.equal(startsOpen(), true);
});

test("redrawing a finished reply changes nothing the user opened or closed", () => {
  markChatOnScreen(HOST, CHAT);
  const reply = stream();
  noteReplyFinished(reply, HASH);
  setSectionsOpen(key, [3], false);
  noteReplyFinished({ text: reply.text }, HASH);
  const fold = readReplyFold(key);
  assert.equal(isSectionOpen(fold, 3), false);
  assert.equal(isSectionOpen(fold, 5), true);
});
