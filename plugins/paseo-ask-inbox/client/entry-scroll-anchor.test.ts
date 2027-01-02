import assert from "node:assert/strict";
import test from "node:test";
import {
  attachEntryScrollStorage,
  isScrollToLatestReplyTopEnabled,
  resetEntryScrollStoreForTests,
  setScrollToLatestReplyTopEnabled,
  syncScrollToLatestReplyTopEnabled,
} from "./entry-scroll-store";
import {
  computeEntryScrollPlan,
  createEntryScrollController,
  ENTRY_SCROLL_TOP_INSET_PX,
  findLatestReplyTopRow,
  type EntryScrollElementLike,
  type EntryScrollEventLike,
  type EntryScrollRuntime,
} from "./web/entry-scroll-anchor";

interface FakeRowSpec {
  id: string;
  messageId?: string;
  kind:
    | "user"
    | "assistant-annotated"
    | "assistant-native"
    | "assistant-plain-wrapper"
    | "tool"
    | "plugin-other"
    | "hidden-noreply";
  contentTop: number;
  height: number;
}

class VirtualClockRuntime implements EntryScrollRuntime {
  nowMs = 1_000;
  private nextTimerId = 1;
  private nextFrameId = 1;
  private timers = new Map<number, { at: number; cb: () => void }>();
  private frames = new Map<number, () => void>();
  mutationCallbacks = new Set<() => void>();
  resizeCallbacks = new Set<() => void>();

  now(): number {
    return this.nowMs;
  }

  schedule(callback: () => void, ms: number): ReturnType<typeof globalThis.setTimeout> {
    const id = this.nextTimerId++;
    this.timers.set(id, { at: this.nowMs + Math.max(0, ms), cb: callback });
    return id as unknown as ReturnType<typeof globalThis.setTimeout>;
  }

  setTimeout(callback: () => void, ms: number): ReturnType<typeof globalThis.setTimeout> {
    return this.schedule(callback, ms);
  }

  clearTimeout(id: ReturnType<typeof globalThis.setTimeout>): void {
    this.timers.delete(id as unknown as number);
  }

  requestAnimationFrame(callback: () => void): number {
    const id = this.nextFrameId++;
    this.frames.set(id, callback);
    return id;
  }

  cancelAnimationFrame(id: number): void {
    this.frames.delete(id);
  }

  createWheelEvent(deltaY: number): unknown {
    return { type: "wheel", deltaY, ctrlKey: false, isTrusted: false };
  }

  createScrollEvent(): unknown {
    return { type: "scroll", isTrusted: false };
  }

  createMutationObserver(callback: () => void) {
    return {
      observe: () => {
        this.mutationCallbacks.add(callback);
      },
      disconnect: () => {
        this.mutationCallbacks.delete(callback);
      },
    };
  }

  createResizeObserver(callback: () => void) {
    return {
      observe: () => {
        this.resizeCallbacks.add(callback);
      },
      disconnect: () => {
        this.resizeCallbacks.delete(callback);
      },
    };
  }

  flushFrames(): void {
    const pending = [...this.frames.entries()];
    this.frames.clear();
    for (const [, cb] of pending) {
      cb();
    }
  }

  advance(ms: number): void {
    const target = this.nowMs + ms;
    while (true) {
      let nextId: number | null = null;
      let nextAt = Infinity;
      for (const [id, entry] of this.timers) {
        if (entry.at <= target && entry.at < nextAt) {
          nextAt = entry.at;
          nextId = id;
        }
      }
      if (nextId === null) break;
      const entry = this.timers.get(nextId)!;
      this.timers.delete(nextId);
      this.nowMs = entry.at;
      entry.cb();
      this.flushFrames();
    }
    this.nowMs = target;
    this.flushFrames();
  }

  triggerMutation(): void {
    for (const cb of [...this.mutationCallbacks]) cb();
  }

  triggerResize(): void {
    for (const cb of [...this.resizeCallbacks]) cb();
  }
}

/**
 * Mirrors Paseo v0.23.3 `strategy-web.tsx` followOutput + upward-wheel evidence + 200ms bottom settle
 * so tests exercise real host scroll contention without sleeps or DOM-mocking self-confirmation.
 */
function createPaseoWebViewportHarness(
  clock: VirtualClockRuntime,
  options: {
    clientHeight: number;
    footerHeight?: number;
    initialLastKnownScrollTop?: number;
    rows: FakeRowSpec[];
  },
) {
  let rows = [...options.rows];
  let clientHeight = options.clientHeight;
  const footerHeight = options.footerHeight ?? 0;
  let scrollTop = 0;

  // Paseo strategy-web internal state
  let followOutput = true;
  let lastKnownScrollTop = options.initialLastKnownScrollTop ?? 0;
  let upwardEvidenceUntilMs = 0;
  let nearBottom = true;

  const scrollerListeners = new Map<string, Set<(event: any) => void>>();
  const parentListeners = new Map<string, Set<(event: any) => void>>();

  const getScrollHeight = () => {
    let maxBottom = 0;
    for (const row of rows) {
      maxBottom = Math.max(maxBottom, row.contentTop + row.height);
    }
    return Math.max(clientHeight, maxBottom + footerHeight + 16);
  };

  const clampScrollTop = (value: number) =>
    Math.max(0, Math.min(Math.max(0, getScrollHeight() - clientHeight), value));

  const forceStickToBottom = () => {
    if (clientHeight <= 0) return;
    scrollTop = Math.max(0, getScrollHeight() - clientHeight);
    nearBottom = true;
  };

  const add = (
    bag: Map<string, Set<(event: any) => void>>,
    type: string,
    fn: (event: any) => void,
  ) => {
    let set = bag.get(type);
    if (!set) {
      set = new Set();
      bag.set(type, set);
    }
    set.add(fn);
  };

  const remove = (
    bag: Map<string, Set<(event: any) => void>>,
    type: string,
    fn: (event: any) => void,
  ) => {
    bag.get(type)?.delete(fn);
  };

  const emit = (bag: Map<string, Set<(event: any) => void>>, event: any) => {
    for (const fn of [...(bag.get(event.type) ?? [])]) {
      fn(event);
    }
  };

  // Register Paseo's exact wheel + capture scroll handlers first.
  add(scrollerListeners, "wheel", (event: any) => {
    if (!event.ctrlKey && typeof event.deltaY === "number" && event.deltaY < 0) {
      upwardEvidenceUntilMs = clock.now() + 100;
    }
  });

  add(scrollerListeners, "scroll", () => {
    if (clientHeight <= 0) return;
    const distanceFromBottom = getScrollHeight() - clientHeight - scrollTop;
    const isAtBottom = distanceFromBottom <= 1;
    const scrolledUp = scrollTop < lastKnownScrollTop - 1;
    const scrolledDown = scrollTop > lastKnownScrollTop + 1;
    const userScrolledUp = scrolledUp && clock.now() < upwardEvidenceUntilMs;

    if (!followOutput && isAtBottom && scrolledDown) {
      followOutput = true;
    } else if (followOutput && userScrolledUp) {
      followOutput = false;
    }
    lastKnownScrollTop = scrollTop;
    nearBottom = distanceFromBottom <= 64;
  });

  const parentElement: EntryScrollElementLike = {
    scrollTop: 0,
    scrollHeight: 0,
    clientHeight: 0,
    addEventListener(type, listener) {
      add(parentListeners, type, listener);
    },
    removeEventListener(type, listener) {
      remove(parentListeners, type, listener);
    },
    dispatchEvent(event: any) {
      emit(parentListeners, event);
      return true;
    },
  };

  const makeRowElement = (spec: FakeRowSpec): EntryScrollElementLike => {
    const bodyEl: EntryScrollElementLike = {
      scrollTop: 0,
      scrollHeight: spec.height,
      clientHeight: spec.height,
      getBoundingClientRect: () => ({
        top: spec.contentTop - scrollTop,
        bottom: spec.contentTop + spec.height - scrollTop,
        height: spec.height,
        width: 720,
      }),
    };
    const isPlugin =
      spec.kind === "assistant-annotated" ||
      spec.kind === "assistant-plain-wrapper" ||
      spec.kind === "plugin-other" ||
      spec.kind === "hidden-noreply";

    return {
      scrollTop: 0,
      scrollHeight: spec.height,
      clientHeight: spec.height,
      getAttribute(name: string) {
        if (name === "data-history-row-id") return spec.id;
        if (name === "data-message-id") return spec.messageId ?? spec.id;
        if (name === "data-plugin-row") return isPlugin ? "true" : null;
        return null;
      },
      getBoundingClientRect: () => ({
        top: spec.contentTop - scrollTop,
        bottom: spec.contentTop + spec.height - scrollTop,
        height: spec.height,
        width: 720,
      }),
      querySelector(selector: string) {
        if (selector.includes("user-message") && spec.kind === "user") return bodyEl;
        if (
          selector.includes("ask-inbox-annotatable-message") &&
          spec.kind === "assistant-annotated"
        ) {
          return bodyEl;
        }
        if (selector.includes("assistant-message") && spec.kind === "assistant-native") {
          return bodyEl;
        }
        if (
          selector.includes("ask-inbox-chat-message-body") &&
          spec.kind === "assistant-plain-wrapper"
        ) {
          return bodyEl;
        }
        return null;
      },
    };
  };

  const scroller: EntryScrollElementLike = {
    isConnected: true,
    parentElement,
    get scrollTop() {
      return scrollTop;
    },
    set scrollTop(next: number) {
      scrollTop = clampScrollTop(next);
    },
    get scrollHeight() {
      return getScrollHeight();
    },
    get clientHeight() {
      return clientHeight;
    },
    getBoundingClientRect: () => ({
      top: 0,
      bottom: clientHeight,
      height: clientHeight,
      width: 760,
    }),
    querySelectorAll(selector: string) {
      if (selector === "[data-history-row-id]") {
        return rows.map(makeRowElement);
      }
      return [];
    },
    addEventListener(type, listener) {
      add(scrollerListeners, type, listener);
    },
    removeEventListener(type, listener) {
      remove(scrollerListeners, type, listener);
    },
    dispatchEvent(event: any) {
      emit(scrollerListeners, event);
      return true;
    },
  };

  // Paseo's initial stick-to-bottom + 200ms settle check
  forceStickToBottom();
  if (options.initialLastKnownScrollTop === undefined) {
    lastKnownScrollTop = scrollTop;
  }
  clock.schedule(() => {
    if (followOutput && !nearBottom) {
      forceStickToBottom();
    }
  }, 200);

  return {
    scroller,
    parentElement,
    getFollowOutput: () => followOutput,
    getNearBottom: () => nearBottom,
    setRows(nextRows: FakeRowSpec[]) {
      rows = [...nextRows];
      if (followOutput) forceStickToBottom();
      clock.triggerMutation();
    },
    simulateAuthoritativeHistoryRestick() {
      followOutput = true;
      forceStickToBottom();
      clock.triggerMutation();
    },
    setClientHeight(nextHeight: number) {
      clientHeight = nextHeight;
      if (nextHeight > 0 && followOutput) forceStickToBottom();
      clock.triggerResize();
    },
    clickScrollToBottomButton() {
      emit(parentListeners, { type: "pointerdown", isTrusted: true });
      followOutput = true;
      forceStickToBottom();
    },
    userWheelScroll(deltaY: number, newScrollTop: number) {
      emit(scrollerListeners, { type: "wheel", deltaY, ctrlKey: false, isTrusted: true });
      scrollTop = clampScrollTop(newScrollTop);
      emit(scrollerListeners, { type: "scroll", isTrusted: true });
    },
  };
}

test("computeEntryScrollPlan stays put when latest reply top already fits in viewport", () => {
  assert.deepEqual(
    computeEntryScrollPlan({
      scrollerTop: 0,
      scrollerClientHeight: 800,
      scrollerScrollHeight: 2000,
      scrollerScrollTop: 1200,
      targetTop: 120,
    }),
    { action: "fits" },
  );

  assert.deepEqual(
    computeEntryScrollPlan({
      scrollerTop: 0,
      scrollerClientHeight: 800,
      scrollerScrollHeight: 2400,
      scrollerScrollTop: 1600,
      targetTop: -420,
    }),
    { action: "scroll", desiredScrollTop: 1600 - 420 - ENTRY_SCROLL_TOP_INSET_PX },
  );
});

test("findLatestReplyTopRow resolves multi-row assistant messages, skips NO_REPLY, and yields to running tools", () => {
  const clock = new VirtualClockRuntime();
  const harness = createPaseoWebViewportHarness(clock, {
    clientHeight: 800,
    rows: [
      { id: "u1", kind: "user", contentTop: 16, height: 60 },
      { id: "a1-part1", messageId: "msg-a1", kind: "assistant-annotated", contentTop: 92, height: 400 },
      { id: "a1-part2", messageId: "msg-a1", kind: "assistant-annotated", contentTop: 500, height: 700 },
      { id: "nr1", kind: "hidden-noreply", contentTop: 1200, height: 0 },
      { id: "card-call", kind: "plugin-other", contentTop: 1200, height: 40 },
    ],
  });

  const idleTarget = findLatestReplyTopRow(harness.scroller, false);
  assert.equal(idleTarget?.messageKey, "msg-a1");
  assert.equal(idleTarget?.topRow.getAttribute?.("data-history-row-id"), "a1-part1");

  // Running agent showing tool calls after a preamble should stay at bottom for live progress.
  harness.setRows([
    { id: "u1", kind: "user", contentTop: 16, height: 60 },
    { id: "preamble", kind: "assistant-annotated", contentTop: 92, height: 40 },
    { id: "tool-1", kind: "tool", contentTop: 140, height: 120 },
  ]);
  assert.equal(findLatestReplyTopRow(harness.scroller, true), null);

  // Once the final streaming reply appears after tools, it becomes the target.
  harness.setRows([
    { id: "u1", kind: "user", contentTop: 16, height: 60 },
    { id: "preamble", kind: "assistant-annotated", contentTop: 92, height: 40 },
    { id: "tool-1", kind: "tool", contentTop: 140, height: 120 },
    { id: "final-stream", kind: "assistant-native", contentTop: 280, height: 1400 },
  ]);
  const streamingTarget = findLatestReplyTopRow(harness.scroller, true);
  assert.equal(streamingTarget?.messageKey, "final-stream");
});

test("cold entry with tall reply detaches Paseo followOutput even when lastKnownScrollTop started stale at 0", () => {
  const clock = new VirtualClockRuntime();
  const harness = createPaseoWebViewportHarness(clock, {
    clientHeight: 800,
    initialLastKnownScrollTop: 0,
    rows: [
      { id: "u1", kind: "user", contentTop: 16, height: 80 },
      { id: "a1", messageId: "m-a1", kind: "assistant-annotated", contentTop: 120, height: 1600 },
    ],
  });
  assert.equal(harness.scroller.scrollTop, 936);

  const controller = createEntryScrollController(harness.scroller, clock);
  controller.upsertHandle({ hostId: "srv-a", agentId: "ag-1", enabled: true, isRunning: false });
  clock.flushFrames();

  assert.equal(harness.scroller.scrollTop, 120 - ENTRY_SCROLL_TOP_INSET_PX);
  assert.equal(harness.getFollowOutput(), false);

  // Survives Paseo's 200ms bottom-settle timeout and settles to idle.
  clock.advance(400);
  assert.equal(harness.scroller.scrollTop, 120 - ENTRY_SCROLL_TOP_INSET_PX);
  assert.equal(harness.getFollowOutput(), false);
  assert.equal(controller.getPhase(), "idle");
  controller.dispose();
});

test("cached-to-authoritative history re-stick during settle window is recovered cleanly", () => {
  const clock = new VirtualClockRuntime();
  const harness = createPaseoWebViewportHarness(clock, {
    clientHeight: 800,
    rows: [
      { id: "u1", kind: "user", contentTop: 16, height: 80 },
      { id: "a1", messageId: "m-a1", kind: "assistant-plain-wrapper", contentTop: 200, height: 1500 },
    ],
  });

  const controller = createEntryScrollController(harness.scroller, clock);
  controller.upsertHandle({ hostId: "srv-a", agentId: "ag-1", enabled: true, isRunning: false });
  clock.flushFrames();
  assert.equal(harness.scroller.scrollTop, 200 - ENTRY_SCROLL_TOP_INSET_PX);

  clock.advance(120);
  harness.simulateAuthoritativeHistoryRestick();
  clock.flushFrames();

  assert.equal(harness.scroller.scrollTop, 200 - ENTRY_SCROLL_TOP_INSET_PX);
  assert.equal(harness.getFollowOutput(), false);
  clock.advance(400);
  assert.equal(controller.getPhase(), "idle");
  controller.dispose();
});

test("short reply with footer card stays at bottom when reply top is visible, and shifts when card pushes reply top off-screen", () => {
  const clock = new VirtualClockRuntime();
  const shortHarness = createPaseoWebViewportHarness(clock, {
    clientHeight: 800,
    footerHeight: 350,
    rows: [
      { id: "u1", kind: "user", contentTop: 16, height: 80 },
      { id: "a1", kind: "assistant-annotated", contentTop: 120, height: 180 },
    ],
  });
  const shortCtrl = createEntryScrollController(shortHarness.scroller, clock);
  shortCtrl.upsertHandle({ hostId: "srv-a", agentId: "ag-short", enabled: true, isRunning: false });
  clock.flushFrames();
  assert.equal(shortHarness.getFollowOutput(), true);
  shortCtrl.dispose();

  // Tall footer card pushes even a short reply's top edge off the top of the viewport.
  const clippedHarness = createPaseoWebViewportHarness(clock, {
    clientHeight: 800,
    footerHeight: 900,
    rows: [
      { id: "u1", kind: "user", contentTop: 16, height: 80 },
      { id: "a1", kind: "assistant-annotated", contentTop: 120, height: 180 },
    ],
  });
  const clippedCtrl = createEntryScrollController(clippedHarness.scroller, clock);
  clippedCtrl.upsertHandle({
    hostId: "srv-a",
    agentId: "ag-clipped",
    enabled: true,
    isRunning: false,
  });
  clock.flushFrames();
  assert.equal(clippedHarness.scroller.scrollTop, 120 - ENTRY_SCROLL_TOP_INSET_PX);
  assert.equal(clippedHarness.getFollowOutput(), false);
  clippedCtrl.dispose();
});

test("running session stays at bottom during tools, then pins streaming reply top once prose overflows viewport", () => {
  const clock = new VirtualClockRuntime();
  const harness = createPaseoWebViewportHarness(clock, {
    clientHeight: 800,
    rows: [
      { id: "u1", kind: "user", contentTop: 16, height: 80 },
      { id: "t1", kind: "tool", contentTop: 120, height: 900 },
    ],
  });

  const controller = createEntryScrollController(harness.scroller, clock);
  const handleId = controller.upsertHandle({
    hostId: "srv-a",
    agentId: "ag-run",
    enabled: true,
    isRunning: true,
  });
  clock.flushFrames();

  // Tool phase: stays pinned at bottom and watches.
  assert.equal(harness.getFollowOutput(), true);
  assert.equal(controller.getPhase(), "watching");

  // Streaming prose starts short (fits in viewport) -> stays at bottom watching.
  harness.setRows([
    { id: "u1", kind: "user", contentTop: 16, height: 80 },
    { id: "t1", kind: "tool", contentTop: 120, height: 900 },
    { id: "a2", messageId: "m-stream", kind: "assistant-native", contentTop: 1040, height: 300 },
  ]);
  clock.flushFrames();
  assert.equal(harness.getFollowOutput(), true);
  assert.equal(controller.getPhase(), "watching");

  // Streaming prose grows past viewport -> anchors top and stops dragging user down.
  harness.setRows([
    { id: "u1", kind: "user", contentTop: 16, height: 80 },
    { id: "t1", kind: "tool", contentTop: 120, height: 900 },
    { id: "a2", messageId: "m-stream", kind: "assistant-native", contentTop: 1040, height: 1200 },
  ]);
  clock.flushFrames();
  assert.equal(harness.scroller.scrollTop, 1040 - ENTRY_SCROLL_TOP_INSET_PX);
  assert.equal(harness.getFollowOutput(), false);

  controller.updateHandle(handleId, { isRunning: false });
  clock.advance(400);
  assert.equal(controller.getPhase(), "idle");
  controller.dispose();
});

test("clicking scroll-to-bottom button or user wheel immediately yields control", () => {
  const clock = new VirtualClockRuntime();
  const harness = createPaseoWebViewportHarness(clock, {
    clientHeight: 800,
    rows: [
      { id: "u1", kind: "user", contentTop: 16, height: 80 },
      { id: "a1", kind: "assistant-annotated", contentTop: 120, height: 1600 },
    ],
  });

  const controller = createEntryScrollController(harness.scroller, clock);
  controller.upsertHandle({ hostId: "srv-a", agentId: "ag-1", enabled: true, isRunning: false });
  clock.flushFrames();
  assert.equal(harness.scroller.scrollTop, 104);

  // User clicks sibling "scroll to bottom" button during settle window -> must NOT yank back up.
  harness.clickScrollToBottomButton();
  assert.equal(controller.getPhase(), "idle");
  assert.equal(harness.getFollowOutput(), true);
  assert.equal(harness.scroller.scrollTop, 936);
  clock.advance(500);
  assert.equal(harness.scroller.scrollTop, 936);
  controller.dispose();
});

test("retained tab return preserves manual reading position and unchanged tabs, but lands on new unread replies", () => {
  const clock = new VirtualClockRuntime();
  const harness = createPaseoWebViewportHarness(clock, {
    clientHeight: 800,
    rows: [
      { id: "u1", kind: "user", contentTop: 16, height: 80 },
      { id: "a1", messageId: "m-1", kind: "assistant-annotated", contentTop: 120, height: 1600 },
    ],
  });

  const controller = createEntryScrollController(harness.scroller, clock);
  controller.upsertHandle({ hostId: "srv-a", agentId: "ag-tab", enabled: true, isRunning: false });
  clock.flushFrames();
  clock.advance(400);
  assert.equal(harness.scroller.scrollTop, 104);

  // User scrolls down to bottom to read end, switches away, then switches back with NO new message.
  harness.clickScrollToBottomButton();
  harness.setClientHeight(0);
  harness.setClientHeight(800);
  clock.advance(500);
  assert.equal(harness.scroller.scrollTop, 936);

  // Switch away while pinned at bottom; a NEW long message arrives while hidden -> return lands at new top!
  harness.setClientHeight(0);
  harness.setRows([
    { id: "u1", kind: "user", contentTop: 16, height: 80 },
    { id: "a1", messageId: "m-1", kind: "assistant-annotated", contentTop: 120, height: 1600 },
    { id: "a2", messageId: "m-2", kind: "assistant-annotated", contentTop: 1740, height: 1400 },
  ]);
  harness.setClientHeight(800);
  clock.flushFrames();
  assert.equal(harness.scroller.scrollTop, 1740 - ENTRY_SCROLL_TOP_INSET_PX);
  assert.equal(harness.getFollowOutput(), false);
  clock.advance(400);

  // User manually scrolls up to middle (not near bottom), switches away, a 3rd message arrives -> stays at middle!
  harness.userWheelScroll(-120, 420);
  harness.setClientHeight(0);
  harness.setRows([
    { id: "u1", kind: "user", contentTop: 16, height: 80 },
    { id: "a1", messageId: "m-1", kind: "assistant-annotated", contentTop: 120, height: 1600 },
    { id: "a2", messageId: "m-2", kind: "assistant-annotated", contentTop: 1740, height: 1400 },
    { id: "a3", messageId: "m-3", kind: "assistant-annotated", contentTop: 3160, height: 1400 },
  ]);
  harness.setClientHeight(800);
  clock.advance(500);
  assert.equal(harness.scroller.scrollTop, 420);
  controller.dispose();
});

test("entry-scroll-store isolates hosts and prevents late startup sync from clobbering user toggle", () => {
  resetEntryScrollStoreForTests();
  assert.equal(isScrollToLatestReplyTopEnabled("host-a"), true);
  assert.equal(isScrollToLatestReplyTopEnabled("host-b"), true);

  syncScrollToLatestReplyTopEnabled("host-b", false);
  assert.equal(isScrollToLatestReplyTopEnabled("host-a"), true);
  assert.equal(isScrollToLatestReplyTopEnabled("host-b"), false);

  // User explicitly disables host-a before slow startup RPC resolves with true.
  setScrollToLatestReplyTopEnabled("host-a", false);
  syncScrollToLatestReplyTopEnabled("host-a", true);
  assert.equal(isScrollToLatestReplyTopEnabled("host-a"), false);
  assert.equal(isScrollToLatestReplyTopEnabled("host-b"), false);

  // Persisted local cache restores false synchronously on cold reload before async settings RPC arrives.
  let savedRaw: string | null = null;
  const adapter = {
    readRaw: () => savedRaw,
    writeRaw: (raw: string) => {
      savedRaw = raw;
    },
  };
  resetEntryScrollStoreForTests();
  attachEntryScrollStorage(adapter);
  setScrollToLatestReplyTopEnabled("host-c", false);
  assert.ok(savedRaw);

  resetEntryScrollStoreForTests();
  attachEntryScrollStorage(adapter);
  assert.equal(isScrollToLatestReplyTopEnabled("host-c"), false);
  assert.equal(isScrollToLatestReplyTopEnabled("host-other"), true);
  resetEntryScrollStoreForTests();
});
