import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { createRunningPages } from "../client/web/running";
import { STILL_SOURCE } from "../client/web/still";

/** A window whose clock, timers and visibility the test moves by hand. */
function fakeWindow() {
  let onShown: (entries: { target: unknown; isIntersecting: boolean }[]) => void = () => {};
  let onVisibility = () => {};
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
  return {
    win: { document, IntersectionObserver } as unknown as Window & typeof globalThis,
    show: (node: unknown, isIntersecting: boolean) => onShown([{ target: node, isIntersecting }]),
    focus: (on: boolean) => void (isFocused = on),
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
  const { win, show, hide, focus } = fakeWindow();
  const running = new Set<string>();
  const pages = createRunningPages(win, (id, on) => void (on ? running.add(id) : running.delete(id)));
  const nodes = { a: {} as HTMLElement, b: {} as HTMLElement };
  for (const [id, node] of Object.entries(nodes)) {
    pages.watch(id, node);
    show(node, true);
    running.add(id);
    pages.loaded(id);
  }
  return { pages, running, nodes, show, hide, focus };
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
