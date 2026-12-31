import { expect, test } from "bun:test";
import { DraftEngineGuard, type DraftEngine } from "./draft-engine-guard";

const mine: DraftEngine = { provider: "codex", model: "gpt", mode: "auto", thinking: "high" };
const bots: DraftEngine = { provider: "gemini", model: "neon", mode: "full", thinking: null };

function setup() {
  let raw: string | null = null;
  let now = 0;
  const storage = { read: () => raw, write: (next: string) => { raw = next; } };
  return {
    open: () => new DraftEngineGuard(storage, () => now),
    wait: (ms: number) => { now += ms; },
    corrupt: () => { raw = "{"; },
  };
}

test("the next ordinary draft gets the user's own engine back, once, even after a restart", () => {
  const app = setup();
  app.open().borrow(mine, bots);
  app.wait(60_000);
  expect(app.open().repay(bots, true)).toEqual(mine);
  expect(app.open().repay(bots, true)).toBeNull();
});

test("a second Bot draft does not mistake the first Bot's engine for the user's", () => {
  const guard = setup().open();
  guard.borrow(mine, bots);
  guard.borrow(bots, { ...bots, model: "other" });
  expect(guard.repay({ ...bots, model: "other" }, true)).toEqual(mine);
});

test("sending a Bot draft after an ordinary one was opened borrows again", () => {
  const guard = setup().open();
  guard.borrow(mine, bots);
  expect(guard.repay(bots, true)).toEqual(mine);
  guard.keep(bots);
  expect(guard.repay(bots, true)).toEqual(mine);
});

test("an open ordinary draft follows back at once, but the user's later pick stands", () => {
  const app = setup();
  const guard = app.open();
  guard.borrow(mine, bots);
  expect(guard.repay(bots, false)).toEqual(mine);
  app.wait(5_000);
  expect(guard.repay(bots, false)).toBeNull();
});

test("it leaves other engines alone, and does nothing without a known default", () => {
  const app = setup();
  const guard = app.open();
  guard.borrow(null, bots);
  expect(guard.repay(bots, true)).toBeNull();
  guard.borrow(mine, bots);
  expect(guard.repay({ ...mine, model: "newer" }, true)).toBeNull();
  app.corrupt();
  expect(guard.repay(bots, true)).toBeNull();
});
