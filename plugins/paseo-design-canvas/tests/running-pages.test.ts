import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { createRunningPages } from "../client/web/running";
import { STILL_SOURCE } from "../client/web/still";

/** A window whose clock, timers and visibility the test moves by hand. */
function fakeWindow() {
  let onShown: (entries: { target: unknown; isIntersecting: boolean }[]) => void = () => {};
  let onVisibility = () => {};
  const winListeners = new Map<string, Set<() => void>>();
  let isFocused = true;
  const document = {
    hidden: false,
    hasFocus: () => isFocused,
    addEventListener: (_type: string, listener: () => void) => void (onVisibility = listener),
    removeEventListener() {},
  };
  class IntersectionObserver {
    constructor(listener: typeof onShown) {
      onShown = listener;
    }
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  const win = {
    document,
    IntersectionObserver,
    addEventListener(type: string, listener: () => void) {
      let set = winListeners.get(type);
      if (!set) winListeners.set(type, (set = new Set()));
      set.add(listener);
    },
    removeEventListener(type: string, listener: () => void) {
      winListeners.get(type)?.delete(listener);
    },
  } as unknown as Window & typeof globalThis;
  return {
    win,
    show: (node: unknown, isIntersecting: boolean) => onShown([{ target: node, isIntersecting }]),
    focus: (on: boolean) => void (isFocused = on),
    fire: (type: string) => {
      for (const listener of [...(winListeners.get(type) ?? [])]) listener();
    },
    hide(hidden: boolean) {
      document.hidden = hidden;
      onVisibility();
    },
  };
}

const realTimeout = globalThis.setTimeout;
const realClear = globalThis.clearTimeout;
let now = 0;
let waiting = new Map<number, { at: number; run: () => void }>();

function pass(ms: number): void {
  const end = now + ms;
  for (;;) {
    const next = [...waiting].filter(([, { at }]) => at <= end).sort((a, b) => a[1].at - b[1].at)[0];
    if (!next) break;
    waiting.delete(next[0]);
    now = next[1].at;
    setSystemTime(now);
    next[1].run();
  }
  now = end;
  setSystemTime(now);
}

beforeEach(() => {
  now = 1_000_000;
  waiting = new Map();
  setSystemTime(now);
  let last = 0;
  globalThis.setTimeout = ((run: () => void, ms = 0) => (waiting.set(++last, { at: now + ms, run }), last)) as never;
  globalThis.clearTimeout = ((id: number) => void waiting.delete(id)) as never;
});
afterEach(() => {
  globalThis.setTimeout = realTimeout;
  globalThis.clearTimeout = realClear;
  setSystemTime();
});

function canvas() {
  const { win, show, hide, focus, fire } = fakeWindow();
  const running = new Set<string>();
  const pages = createRunningPages(win, (id, on) => void (on ? running.add(id) : running.delete(id)));
  const nodes = { a: {} as HTMLElement, b: {} as HTMLElement };
  for (const [id, node] of Object.entries(nodes)) {
    pages.watch(id, node);
    show(node, true);
    running.add(id);
    pages.loaded(id);
  }
  return { pages, running, nodes, show, hide, focus, fire };
}

test("an untouched canvas comes to rest, and only the page pointed at goes on", () => {
  const { pages, running } = canvas();
  expect([...running].sort()).toEqual(["a", "b"]);
  pass(5_000);
  expect(running.size).toBe(0);

  pages.pointed("a");
  expect([...running]).toEqual(["a"]);
  pages.pointed("b");
  expect([...running]).toEqual(["b"]);
  pass(60_000);
  expect(running.size).toBe(0);
});

test("a preview keeps the page under the pointer going for as long as it is looked at", () => {
  const { pages, running, hide } = canvas();
  pass(5_000);
  pages.setMode({ keepsRunning: true, holdsStill: false });
  pages.pointed("a");
  pass(600_000);
  expect([...running]).toEqual(["a"]);
  hide(true);
  expect(running.size).toBe(0);
  hide(false);
  expect([...running]).toEqual(["a"]);
  pages.left();
  pass(5_000);
  expect(running.size).toBe(0);
});

test("a preview left under a resting pointer stops once the app is behind another one", () => {
  const { pages, running, focus } = canvas();
  pages.setMode({ keepsRunning: true, holdsStill: false });
  pages.pointed("a");
  pass(60_000);
  expect([...running]).toEqual(["a"]);
  focus(false);
  pass(10_000);
  expect(running.size).toBe(0);
  pages.pointed("a");
  expect([...running]).toEqual(["a"]);
  focus(true);
  pass(60_000);
  expect([...running]).toEqual(["a"]);
});

test("a page out of sight does not run and plays its entrance when it is first seen", () => {
  const { win, show } = fakeWindow();
  const running = new Set(["a"]);
  const pages = createRunningPages(win, (id, on) => void (on ? running.add(id) : running.delete(id)));
  const node = {} as HTMLElement;
  pages.watch("a", node);
  pages.loaded("a");
  expect(running.size).toBe(0);
  pass(60_000);
  show(node, true);
  expect([...running]).toEqual(["a"]);
  pass(5_000);
  show(node, false);
  show(node, true);
  expect(running.size).toBe(0);
});

test("a changed page takes the change in, also while comments hold the canvas still", () => {
  const { pages, running } = canvas();
  pages.setMode({ keepsRunning: false, holdsStill: true });
  pass(5_000);
  pages.pointed("a");
  expect(running.size).toBe(0);
  pages.changed("b");
  expect([...running]).toEqual(["b"]);
  pass(5_000);
  expect(running.size).toBe(0);
});

test("a held page does no work and its clock goes on from where it stopped", () => {
  let clock = 100;
  let last = 0;
  const frames = new Map<number, (time: number) => void>();
  const timers = new Map<number, () => void>();
  const page = {
    requestAnimationFrame: (run: (time: number) => void) => (frames.set(++last, run), last),
    cancelAnimationFrame: (id: number) => void frames.delete(id),
    setTimeout: (run: () => void) => (timers.set(++last, run), last),
    clearTimeout: (id: number) => void timers.delete(id),
    setInterval: () => 0,
  };
  const performance = { now: () => clock };
  const document = { getAnimations: () => [], querySelectorAll: () => [] };
  const flush = (queue: Map<number, (time: number) => void>) => {
    const due = [...queue.values()];
    queue.clear();
    for (const run of due) run(clock);
  };
  const still = new Function("window", "document", "performance", `return ${STILL_SOURCE}`)(page, document, performance) as { run(on: boolean): void };

  const drawn: number[] = [];
  const draw = (time: number) => {
    drawn.push(time);
    page.requestAnimationFrame(draw);
  };
  page.requestAnimationFrame(draw);
  let fired = 0;
  page.setTimeout(() => fired++);
  let cancelled = 0;
  const unwanted = page.setTimeout(() => cancelled++);
  flush(frames);
  expect(drawn).toEqual([100]);

  still.run(false);
  flush(frames);
  flush(timers);
  clock = 5_100;
  flush(frames);
  expect(frames.size).toBe(0);
  expect({ drawn, fired, now: performance.now() }).toEqual({ drawn: [100], fired: 0, now: 100 });

  still.run(true);
  page.clearTimeout(unwanted);
  flush(timers);
  clock = 5_116;
  flush(frames);
  expect({ drawn, fired, cancelled, now: performance.now() }).toEqual({ drawn: [100, 116], fired: 1, cancelled: 0, now: 116 });
});

test("a hidden tab or unfocused window stops a running preview immediately", () => {
  const { pages, running, focus, fire } = canvas();
  pages.setMode({ keepsRunning: true, holdsStill: false });
  pass(5_000);
  pages.pointed("a");
  expect([...running]).toEqual(["a"]);

  pages.setShown(false);
  expect(running.size).toBe(0);
  pages.setShown(true);
  expect(running.size).toBe(0);

  pages.pointed("a");
  expect([...running]).toEqual(["a"]);
  // Focusing inside a child iframe fires window blur while document.hasFocus() remains true.
  fire("blur");
  expect([...running]).toEqual(["a"]);

  focus(false);
  fire("blur");
  expect(running.size).toBe(0);

  // Refocusing the window (e.g. clicking into the chat pane) must not restart the artboard without pointer re-entry.
  focus(true);
  fire("focus");
  expect(running.size).toBe(0);
  pass(20_000);
  expect(running.size).toBe(0);

  // Explicitly pointing at the artboard again resumes it normally.
  pages.pointed("a");
  expect([...running]).toEqual(["a"]);
  pass(20_000);
  expect([...running]).toEqual(["a"]);

  // If focus was inside a child iframe (no blur event) and the window lost focus until timeout expiry,
  // refocusing the window later still must not restart the artboard without pointer re-entry.
  focus(false);
  pass(10_000);
  expect(running.size).toBe(0);
  focus(true);
  fire("focus");
  expect(running.size).toBe(0);
});

test("a held page suspends late-constructed AudioContexts and converges async suspend/resume races", async () => {
  const clock = 100;
  let last = 0;
  interface Deferred {
    resolve(): void;
    reject(err?: unknown): void;
  }
  class AsyncAudioContext {
    state: "running" | "suspended" | "closed";
    suspendCalls = 0;
    resumeCalls = 0;
    pendingSuspends: Deferred[] = [];
    pendingResumes: Deferred[] = [];
    private listeners = new Set<() => void>();
    private readonly emitStatechange: boolean;

    constructor(opts?: { initialState?: "running" | "suspended"; emitStatechange?: boolean }) {
      this.state = opts?.initialState ?? "running";
      this.emitStatechange = opts?.emitStatechange ?? true;
    }

    addEventListener(type: string, fn: () => void) {
      if (type === "statechange") this.listeners.add(fn);
    }

    triggerState(next: "running" | "suspended" | "closed") {
      this.state = next;
      if (this.emitStatechange) {
        for (const fn of [...this.listeners]) fn();
      }
    }

    suspend() {
      this.suspendCalls++;
      return new Promise<void>((resolve, reject) => {
        this.pendingSuspends.push({
          resolve: () => {
            if (this.state === "running") this.triggerState("suspended");
            resolve();
          },
          reject,
        });
      });
    }

    resume() {
      this.resumeCalls++;
      return new Promise<void>((resolve, reject) => {
        this.pendingResumes.push({
          resolve: () => {
            if (this.state === "suspended") this.triggerState("running");
            resolve();
          },
          reject,
        });
      });
    }

    close() {
      this.triggerState("closed");
      return Promise.resolve();
    }
  }
  const page = {
    requestAnimationFrame: () => ++last,
    cancelAnimationFrame: () => {},
    setTimeout: () => ++last,
    clearTimeout: () => {},
    setInterval: () => ++last,
    clearInterval: () => {},
    AudioContext: AsyncAudioContext,
    webkitAudioContext: AsyncAudioContext,
  };
  const performance = { now: () => clock };
  const document = { getAnimations: () => [], querySelectorAll: () => [] };
  const still = new Function("window", "document", "performance", `return ${STILL_SOURCE}`)(page, document, performance) as {
    run(on: boolean): void;
    rest(): void;
  };
  const flushMicrotasks = async () => {
    for (let i = 0; i < 6; i++) await Promise.resolve();
  };

  // Normal-path control: a user-paused context before hold stays suspended after release.
  const userPaused = new page.AudioContext({ initialState: "suspended" });
  // Normal-path control: closed contexts are ignored after close().
  const closedCtx = new page.AudioContext();
  void closedCtx.close();

  // Case 1: AudioContext (and ES6 subclass) constructed while already held must suspend immediately without still.rest().
  still.run(false);
  const lateCtx = new page.AudioContext();
  class SubAudioContext extends page.AudioContext {}
  const lateSub = new SubAudioContext();
  const autoplayPaused = new page.AudioContext({ initialState: "suspended" });
  const autoplayThenStarted = new page.AudioContext({ initialState: "suspended" });

  expect(lateSub instanceof SubAudioContext).toBe(true);
  expect(lateSub instanceof page.AudioContext).toBe(true);
  expect(lateCtx.suspendCalls).toBe(1);
  expect(lateSub.suspendCalls).toBe(1);
  expect(autoplayPaused.suspendCalls).toBe(0);
  expect(userPaused.suspendCalls).toBe(0);
  expect(closedCtx.suspendCalls).toBe(0);

  lateCtx.pendingSuspends.shift()!.resolve();
  lateSub.pendingSuspends.shift()!.resolve();
  // An autoplay-paused context that transitions to running while still held must also be suspended immediately.
  autoplayThenStarted.triggerState("running");
  expect(autoplayThenStarted.suspendCalls).toBe(1);
  autoplayThenStarted.pendingSuspends.shift()!.resolve();
  await flushMicrotasks();

  expect(lateCtx.state).toBe("suspended");
  expect(lateSub.state).toBe("suspended");
  expect(autoplayThenStarted.state).toBe("suspended");

  still.run(true);
  expect(lateCtx.resumeCalls).toBe(1);
  expect(lateSub.resumeCalls).toBe(1);
  expect(autoplayThenStarted.resumeCalls).toBe(1);
  expect(userPaused.resumeCalls).toBe(0);
  expect(autoplayPaused.resumeCalls).toBe(0);
  lateCtx.pendingResumes.shift()!.resolve();
  lateSub.pendingResumes.shift()!.resolve();
  autoplayThenStarted.pendingResumes.shift()!.resolve();
  await flushMicrotasks();
  expect(lateCtx.state).toBe("running");
  expect(lateSub.state).toBe("running");
  expect(autoplayPaused.state).toBe("suspended");
  expect(userPaused.state).toBe("suspended");

  // Case 2: hold -> release race while suspend() is still in flight (must converge back to running, not strand suspended).
  const raceHoldRelease = new page.AudioContext({ emitStatechange: false });
  still.run(false);
  expect(raceHoldRelease.suspendCalls).toBe(1);
  expect(raceHoldRelease.state).toBe("running");
  still.run(true);
  // Settle the in-flight suspend after release already happened.
  raceHoldRelease.pendingSuspends.shift()!.resolve();
  await flushMicrotasks();
  expect(raceHoldRelease.resumeCalls).toBe(1);
  raceHoldRelease.pendingResumes.shift()!.resolve();
  await flushMicrotasks();
  expect(raceHoldRelease.state).toBe("running");

  // After converging back to running, a subsequent user-initiated pause while released must be preserved.
  const userPostRelease = new page.AudioContext();
  still.run(false);
  userPostRelease.pendingSuspends.shift()!.resolve();
  await flushMicrotasks();
  still.run(true);
  userPostRelease.pendingResumes.shift()!.resolve();
  await flushMicrotasks();
  const resumesBeforeUserPause = userPostRelease.resumeCalls;
  userPostRelease.triggerState("suspended");
  await flushMicrotasks();
  expect(userPostRelease.state).toBe("suspended");
  expect(userPostRelease.resumeCalls).toBe(resumesBeforeUserPause);

  // Case 3: release -> hold race while resume() is still in flight (must re-suspend, not keep playing while held).
  const raceReleaseHold = new page.AudioContext();
  still.run(false);
  raceReleaseHold.pendingSuspends.shift()!.resolve();
  await flushMicrotasks();
  expect(raceReleaseHold.state).toBe("suspended");

  still.run(true);
  expect(raceReleaseHold.resumeCalls).toBe(1);
  expect(raceReleaseHold.state).toBe("suspended");
  still.run(false);
  // Settle the in-flight resume after hold already happened.
  raceReleaseHold.pendingResumes.shift()!.resolve();
  await flushMicrotasks();
  expect(raceReleaseHold.suspendCalls).toBe(2);
  raceReleaseHold.pendingSuspends.shift()!.resolve();
  await flushMicrotasks();
  expect(raceReleaseHold.state).toBe("suspended");

  // Case 4: rejected suspend/resume must not infinite-loop.
  const rejectCtx = new page.AudioContext();
  expect(rejectCtx.suspendCalls).toBe(1);
  rejectCtx.pendingSuspends.shift()!.reject(new Error("blocked"));
  await flushMicrotasks();
  expect(rejectCtx.suspendCalls).toBe(1);
  still.run(true);
  await flushMicrotasks();
  expect(rejectCtx.resumeCalls).toBe(0);

  // Case 5 (F1): delayed-promise subclass whose state transitions before the returned promise settles
  // must converge after hold->release->hold AND release->hold->release.
  class DelayedPromiseAudio extends page.AudioContext {
    delayedSuspendResolvers: Array<() => void> = [];
    delayedResumeResolvers: Array<() => void> = [];
    override suspend() {
      const p = super.suspend();
      return new Promise<void>((resolve, reject) => {
        p.then(() => {
          this.delayedSuspendResolvers.push(resolve);
        }, reject);
      });
    }
    override resume() {
      const p = super.resume();
      return new Promise<void>((resolve, reject) => {
        p.then(() => {
          this.delayedResumeResolvers.push(resolve);
        }, reject);
      });
    }
  }
  const slowCtx = new DelayedPromiseAudio();
  still.run(false);
  // Inner suspend transitions state -> suspended, while outer subclass promise stays pending.
  slowCtx.pendingSuspends.shift()!.resolve();
  await flushMicrotasks();
  expect(slowCtx.state).toBe("suspended");
  // Release -> resume finishes (state -> running), then hold again while old suspend promise is still pending.
  still.run(true);
  slowCtx.pendingResumes.shift()!.resolve();
  await flushMicrotasks();
  slowCtx.delayedResumeResolvers.shift()!();
  await flushMicrotasks();
  expect(slowCtx.state).toBe("running");
  still.run(false);
  // Now resolve the stale outer suspend promise: must re-reconcile and suspend slowCtx.
  slowCtx.delayedSuspendResolvers.shift()!();
  await flushMicrotasks();
  slowCtx.pendingSuspends.shift()!.resolve();
  await flushMicrotasks();
  slowCtx.delayedSuspendResolvers.shift()!();
  await flushMicrotasks();
  expect(slowCtx.state).toBe("suspended");

  // Symmetric direction: outer resume promise stays pending across release -> hold -> release.
  still.run(true);
  slowCtx.pendingResumes.shift()!.resolve();
  await flushMicrotasks();
  expect(slowCtx.state).toBe("running");
  still.run(false);
  slowCtx.pendingSuspends.shift()!.resolve();
  await flushMicrotasks();
  slowCtx.delayedSuspendResolvers.shift()!();
  await flushMicrotasks();
  expect(slowCtx.state).toBe("suspended");
  still.run(true);
  // Resolve stale outer resume promise: must re-reconcile and resume slowCtx.
  slowCtx.delayedResumeResolvers.shift()!();
  await flushMicrotasks();
  slowCtx.pendingResumes.shift()!.resolve();
  await flushMicrotasks();
  slowCtx.delayedResumeResolvers.shift()!();
  await flushMicrotasks();
  expect(slowCtx.state).toBe("running");

  // Case 6 (F2): page explicitly calling ctx.suspend() on a context created while held must stay suspended on release.
  still.run(false);
  const heldThenUserPaused = new page.AudioContext();
  const pageSuspendPromise = heldThenUserPaused.suspend();
  for (const d of heldThenUserPaused.pendingSuspends.splice(0)) d.resolve();
  await pageSuspendPromise;
  await flushMicrotasks();
  expect(heldThenUserPaused.state).toBe("suspended");
  still.run(true);
  await flushMicrotasks();
  expect(heldThenUserPaused.state).toBe("suspended");
  expect(heldThenUserPaused.resumeCalls).toBe(0);
});

test("page timers use a unified non-colliding registry isolated from still.interval", () => {
  const clock = 100;
  let nativeLast = 0;
  // Shared native timer table matching HTML5 browsers where setTimeout and setInterval share one ID space.
  const nativeTimers = new Map<number, { kind: "timeout" | "interval"; run: unknown }>();
  const rawStringExecutions: string[] = [];
  let victimId = 0;
  const orderLog: string[] = [];
  const page: {
    requestAnimationFrame: () => number;
    cancelAnimationFrame: () => void;
    setTimeout: (run: string | ((...args: any[]) => void), delay?: number, ...args: unknown[]) => number;
    clearTimeout: (id?: number | string) => void;
    setInterval: (run: string | ((...args: any[]) => void), delay?: number, ...args: unknown[]) => number;
    clearInterval: (id?: number | string) => void;
    eval: (code: string) => void;
  } = {
    requestAnimationFrame: () => ++nativeLast,
    cancelAnimationFrame: () => {},
    setTimeout: (run) => {
      const id = ++nativeLast;
      nativeTimers.set(id, { kind: "timeout", run });
      return id;
    },
    clearTimeout: (id) => void nativeTimers.delete(Number(id)),
    setInterval: (run) => {
      const id = ++nativeLast;
      nativeTimers.set(id, { kind: "interval", run });
      return id;
    },
    clearInterval: (id) => void nativeTimers.delete(Number(id)),
    eval: (code: string) => {
      if (code === "clear-victim") {
        page.clearTimeout(victimId);
        orderLog.push("clear");
      } else {
        rawStringExecutions.push(code);
      }
    },
  };
  const runNativeTimers = (kind?: "timeout" | "interval") => {
    for (const [id, entry] of [...nativeTimers]) {
      if (kind && entry.kind !== kind) continue;
      if (entry.kind === "timeout") nativeTimers.delete(id);
      if (typeof entry.run === "function") (entry.run as () => void)();
      else if (typeof entry.run === "string") rawStringExecutions.push(entry.run);
    }
  };
  const performance = { now: () => clock };
  const document = { getAnimations: () => [], querySelectorAll: () => [] };
  const still = new Function("window", "document", "performance", `return ${STILL_SOURCE}`)(page, document, performance) as {
    run(on: boolean): void;
    interval(run: () => void, ms: number): number;
  };

  let heartbeats = 0;
  const heartbeatId = still.interval(() => heartbeats++, 1000);
  // First native timer is the internal heartbeat (native ID 1).
  expect(heartbeatId).toBe(1);

  let cancelledTimeoutFired = 0;
  let survivingTimeoutFired = 0;
  const receivedArgs: Array<[string, number]> = [];
  let clearedViaTimeoutTicks = 0;
  let selfClearingTicks = 0;

  // test-timer: exercising wrapped window.setTimeout under STILL_SOURCE
  const timeoutId = page.setTimeout(() => cancelledTimeoutFired++, 50);
  // test-timer: exercising wrapped window.setTimeout under STILL_SOURCE
  const survivingTimeoutId = page.setTimeout(() => survivingTimeoutFired++, 50);
  const fnIntervalId = page.setInterval((a: string, b: number) => receivedArgs.push([a, b]), 50, "ok", 7);
  const clearedIntervalId = page.setInterval(() => clearedViaTimeoutTicks++, 50);
  const strIntervalId = page.setInterval("str-interval", 50);
  // test-timer: exercising wrapped window.setTimeout string callback under STILL_SOURCE
  const strTimeoutId = page.setTimeout("str-timeout", 50);
  // F3 ordering control: equal-delay string timeout must run synchronously in-order before a subsequent function timeout.
  // test-timer: exercising equal-delay string setTimeout ordering under STILL_SOURCE
  page.setTimeout("clear-victim", 50);
  // test-timer: exercising subsequent function setTimeout cancelled by earlier string timeout under STILL_SOURCE
  victimId = page.setTimeout(() => orderLog.push("victim"), 50);

  // All page timer IDs must be distinct so clearTimeout/clearInterval never collide across types.
  const allIds = [timeoutId, survivingTimeoutId, fnIntervalId, clearedIntervalId, strIntervalId, strTimeoutId];
  expect(new Set(allIds).size).toBe(allIds.length);

  // Cross-clearing a timeout via clearInterval must cancel that timeout without killing still.interval or unrelated intervals.
  page.clearInterval(timeoutId);
  // Double-clearing or clearing native ID 1 must never reach into still.interval's private table.
  page.clearInterval(timeoutId);
  page.clearInterval(1);
  page.clearTimeout(1);

  // Cross-clearing an interval via clearTimeout must cancel it without killing surviving timeouts or resurrecting on release.
  page.clearTimeout(clearedIntervalId);

  // Self-clearing interval control.
  let selfId = 0;
  selfId = page.setInterval(() => {
    selfClearingTicks++;
    page.clearInterval(selfId);
  }, 50);

  // Hold & release cycle: cleared intervals must stay dead; string interval must pause during hold and resume after release.
  still.run(false);
  expect([...nativeTimers.values()].filter((e) => e.kind === "interval")).toHaveLength(0);
  // Interval created while held starts only after release; another cleared while held never starts.
  let heldCreatedTicks = 0;
  let heldClearedTicks = 0;
  page.setInterval(() => heldCreatedTicks++, 50);
  const heldClearedId = page.setInterval(() => heldClearedTicks++, 50);
  page.clearTimeout(heldClearedId);

  still.run(true);
  // Single pass with zero extra timeout flush proves string callbacks do not escape via an untracked 0ms timeout.
  runNativeTimers();

  expect({
    heartbeats,
    cancelledTimeoutFired,
    survivingTimeoutFired,
    receivedArgs,
    clearedViaTimeoutTicks,
    selfClearingTicks,
    heldCreatedTicks,
    heldClearedTicks,
    rawStringExecutions,
    orderLog,
  }).toEqual({
    heartbeats: 1,
    cancelledTimeoutFired: 0,
    survivingTimeoutFired: 1,
    receivedArgs: [["ok", 7]],
    clearedViaTimeoutTicks: 0,
    selfClearingTicks: 1,
    heldCreatedTicks: 1,
    heldClearedTicks: 0,
    rawStringExecutions: ["str-timeout", "str-interval"],
    orderLog: ["clear"],
  });

  // F3 cancel + re-hold control: a due string timeout cancelled or re-held before release flush never executes.
  rawStringExecutions.length = 0;
  still.run(false);
  // test-timer: exercising held string setTimeout cancellation and re-hold guard under STILL_SOURCE
  const heldStrCancelId = page.setTimeout("should-not-run-cancelled", 10);
  // test-timer: exercising held string setTimeout re-hold guard under STILL_SOURCE
  page.setTimeout("should-run-after-second-release", 10);
  runNativeTimers("timeout");
  still.run(true);
  page.clearTimeout(heldStrCancelId);
  still.run(false);
  runNativeTimers("timeout");
  expect(rawStringExecutions).toEqual([]);
  still.run(true);
  runNativeTimers("timeout");
  expect(rawStringExecutions).toEqual(["should-run-after-second-release"]);

  // Clearing the string interval via clearTimeout stops it cleanly without affecting internal heartbeat.
  page.clearTimeout(strIntervalId);
  rawStringExecutions.length = 0;
  runNativeTimers("interval");
  expect(rawStringExecutions).toEqual([]);
  expect(heartbeats).toBe(2);
  expect(selfClearingTicks).toBe(1);
});

test("a held page suspends Web Audio contexts and cancels native intervals until released", () => {
  let clock = 100;
  let last = 0;
  const nativeIntervals = new Map<number, () => void>();
  class FakeAudioContext {
    state: "running" | "suspended" | "closed" = "running";
    suspendCalls = 0;
    resumeCalls = 0;
    private listeners = new Set<() => void>();
    addEventListener(type: string, fn: () => void) {
      if (type === "statechange") this.listeners.add(fn);
    }
    suspend() {
      this.suspendCalls++;
      if (this.state === "running") this.state = "suspended";
      return Promise.resolve();
    }
    resume() {
      this.resumeCalls++;
      if (this.state === "suspended") this.state = "running";
      return Promise.resolve();
    }
    close() {
      this.state = "closed";
      for (const fn of this.listeners) fn();
      return Promise.resolve();
    }
  }
  const page = {
    requestAnimationFrame: () => ++last,
    cancelAnimationFrame: () => {},
    setTimeout: () => ++last,
    clearTimeout: () => {},
    setInterval: (run: () => void, _delay?: number) => {
      const id = ++last;
      nativeIntervals.set(id, run);
      return id;
    },
    clearInterval: (id: number) => void nativeIntervals.delete(id),
    AudioContext: FakeAudioContext,
    webkitAudioContext: FakeAudioContext,
  };
  const performance = { now: () => clock };
  const document = { getAnimations: () => [], querySelectorAll: () => [] };
  const still = new Function("window", "document", "performance", `return ${STILL_SOURCE}`)(page, document, performance) as {
    run(on: boolean): void;
    rest(): void;
    interval(run: () => void, ms: number): number;
  };

  const ctx = new page.AudioContext();
  expect(ctx instanceof page.AudioContext).toBe(true);
  const closedCtx = new page.AudioContext();
  void closedCtx.close();

  let ticks = 0;
  let cancelledTicks = 0;
  let heartbeats = 0;
  page.setInterval(() => ticks++, 50);
  const cancelledId = page.setInterval(() => cancelledTicks++, 50);
  still.interval(() => heartbeats++, 1000);
  expect(nativeIntervals.size).toBe(3);

  still.run(false);
  expect(ctx.state).toBe("suspended");
  expect(closedCtx.suspendCalls).toBe(0);
  expect(nativeIntervals.size).toBe(0);

  page.clearInterval(cancelledId);
  const lateCtx = new page.webkitAudioContext();
  still.rest();
  expect(lateCtx.state).toBe("suspended");

  still.run(true);
  expect(ctx.state).toBe("running");
  expect(lateCtx.state).toBe("running");
  expect(nativeIntervals.size).toBe(2);
  for (const run of [...nativeIntervals.values()]) run();
  expect({ ticks, cancelledTicks, heartbeats }).toEqual({ ticks: 1, cancelledTicks: 0, heartbeats: 1 });
});
