import assert from "node:assert/strict";
import test from "node:test";
import { newWaits } from "./check-test-waits.mjs";

test("new test waits include duplicates, multiline calls and timer imports under a local name", () => {
  const old = "await Bun.sleep(5);";
  const added = [
    old, old,
    'import { setTimeout as delay } from "node:timers/promises";',
    "await delay(ms);",
    "await new Promise((done) =>",
    "  globalThis.setTimeout(done, 20));",
    "Atomics.wait(cell, 0, 0, 100);",
  ].join("\n");
  assert.deepEqual(newWaits("client/view.test.tsx", old, added).map((e) => e.line), [2, 4, 6, 7]);
  assert.equal(newWaits("tests/helpers/slow.ts", old, "await Bun.sleep(500);").length, 1);
  assert.deepEqual(newWaits("server/retry.ts", "", added), []);
});

test("timer aliases and string property access do not hide new waits", () => {
  const sample = [
    "const { sleep: pause } = Bun;",
    "await pause(1);",
    'await globalThis["Bun"]["sleep"](1);',
    'const later = globalThis["setTimeout"];',
    "later(done, 0);",
    'Atomics["wait"](cell, 0, 0);',
    "await scheduler.waitNext(1);",
    "await player.pause();",
  ].join("\n");
  assert.deepEqual(newWaits("tests/clock.ts", "", sample).map((e) => e.line), [2, 3, 5, 6]);
});

test("virtual advances, event barriers and timer types are not sleeps", () => {
  const sample = [
    "let timer: ReturnType<typeof setTimeout>;",
    'const label = "Bun.sleep(50)";',
    "await scheduler.waitFor(result);",
    "await jest.advanceTimersByTimeAsync(500);",
    "// test-timer: Schedule the callback on the installed virtual clock.",
    "setTimeout(run, 100);",
  ].join("\n");
  assert.deepEqual(newWaits("server/queue.test.ts", "", sample), []);
});
