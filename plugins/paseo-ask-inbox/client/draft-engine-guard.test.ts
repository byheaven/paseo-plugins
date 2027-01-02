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

test("keep() updates an unpaid loan's bot engine, but never resurrects a repaid stale engine after the user changes default (E16)", () => {
  const newDefault: DraftEngine = { provider: "claude", model: "opus", mode: "auto", thinking: "high" };
  const guard = setup().open();
  guard.borrow(mine, bots);
  expect(guard.repay(bots, true)).toEqual(mine);

  // User later switches default to claude/opus; re-rendering an old Bot draft must NOT resurrect stale codex/gpt.
  guard.keep(bots);
  expect(guard.repay(bots, true)).toBeNull();

  // Opening a new Bot draft borrows the live new default cleanly.
  guard.borrow(newDefault, bots);
  const updatedBot: DraftEngine = { ...bots, model: "pro" };
  guard.keep(updatedBot);
  expect(guard.repay(updatedBot, true)).toEqual(newDefault);
});

test("repay() matches provider-only Bot configs (model: null) and preserves the latch across two-phase hydration (E17)", () => {
  const providerOnlyBot: DraftEngine = { provider: "gemini", model: null, mode: null, thinking: null };
  const app = setup();
  const guard = app.open();

  // Provider-only Bot: Paseo resolves a concrete model on the next ordinary draft.
  guard.borrow(mine, providerOnlyBot);
  expect(guard.repay({ provider: "gemini", model: "neon", mode: null, thinking: null }, true)).toEqual(mine);
  expect(guard.repay({ provider: "gemini", model: "neon", mode: null, thinking: null }, true)).toBeNull();

  // Two-phase hydration: frame 1 has provider only (model: null), frame 2 hydrates the bot's model.
  guard.borrow(mine, bots);
  app.wait(60_000);
  expect(guard.repay({ provider: "gemini", model: null, mode: null, thinking: null }, true)).toBeNull();
  expect(guard.repay(bots, true)).toEqual(mine);
  expect(guard.repay(bots, true)).toBeNull();

  // Control: if frame 2 resolves to a different model or provider chosen by the user, mark repaid so next borrow uses the new engine.
  guard.borrow(mine, bots);
  app.wait(60_000);
  expect(guard.isWaitingForModel({ provider: "gemini", model: null, mode: null, thinking: null })).toBe(true);
  expect(guard.repay({ provider: "gemini", model: null, mode: null, thinking: null }, true)).toBeNull();
  const switched: DraftEngine = { provider: "claude", model: "opus", mode: null, thinking: null };
  expect(guard.isWaitingForModel(switched)).toBe(false);
  expect(guard.repay(switched, true)).toBeNull();
  expect(guard.repay(bots, true)).toBeNull();
  guard.borrow(switched, bots);
  expect(guard.repay(bots, true)).toEqual(switched);
});

test("an open ordinary draft follows back at once, marks repaid, and the user's later pick stands", () => {
  const app = setup();
  const guard = app.open();
  guard.borrow(mine, bots);
  expect(guard.repay(bots, false)).toEqual(mine);
  // Once repaid by an already-open draft, the next borrow must record the user's new default instead of stale `mine`.
  const newer: DraftEngine = { provider: "claude", model: "sonnet", mode: "auto", thinking: null };
  guard.borrow(newer, bots);
  expect(guard.repay(bots, true)).toEqual(newer);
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
