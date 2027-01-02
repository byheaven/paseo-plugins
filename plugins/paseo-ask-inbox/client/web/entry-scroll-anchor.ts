export const ENTRY_SCROLL_TOP_INSET_PX = 16;
const NEAR_BOTTOM_THRESHOLD_PX = 64;
const TOP_ALIGNMENT_TOLERANCE_PX = 2;
const SETTLE_QUIET_MS = 300;
const SETTLE_MAX_WINDOW_MS = 850;
const VISIBILITY_RETURN_CATCHUP_MS = 450;
const MAX_SETTLE_REAPPLIES = 4;

const SCROLLER_SELECTOR = '[data-testid="agent-chat-scroll"]';
const HISTORY_ROW_SELECTOR = "[data-history-row-id]";
const USER_MESSAGE_SELECTOR = '[data-testid="user-message"]';
const ASSISTANT_BODY_SELECTOR =
  '[data-testid="ask-inbox-annotatable-message"], [data-testid="assistant-message"], [data-testid="ask-inbox-chat-message-body"]';
const NON_TOOL_ROW_SELECTOR =
  '[data-testid="user-message"], [data-testid="assistant-message"], [data-testid="ask-inbox-annotatable-message"], [data-testid="ask-inbox-chat-message-body"], [data-testid="speak-message"], [data-testid="provider-switch-marker"]';

const SCROLL_GESTURE_KEYS = new Set([
  "ArrowDown",
  "ArrowUp",
  "End",
  "Home",
  "PageDown",
  "PageUp",
  " ",
]);

const CONTROLLER_REGISTRY_KEY = Symbol.for("paseo-ask-inbox.entry-scroll-controllers.v1");

export interface EntryScrollRect {
  readonly top: number;
  readonly bottom: number;
  readonly height: number;
  readonly width: number;
}

export interface EntryScrollEventLike {
  readonly type?: string;
  readonly isTrusted?: boolean;
  readonly key?: string;
  readonly target?: unknown;
}

export interface EntryScrollElementLike {
  readonly isConnected?: boolean;
  readonly parentElement?: EntryScrollElementLike | null;
  scrollTop: number;
  readonly scrollHeight: number;
  readonly clientHeight: number;
  closest?(selector: string): EntryScrollElementLike | null;
  querySelector?(selector: string): EntryScrollElementLike | null;
  querySelectorAll?(selector: string): ArrayLike<EntryScrollElementLike>;
  getAttribute?(name: string): string | null;
  getBoundingClientRect?(): EntryScrollRect;
  dispatchEvent?(event: unknown): boolean;
  addEventListener?(
    type: string,
    listener: (event: EntryScrollEventLike) => void,
    options?: boolean | { capture?: boolean; passive?: boolean },
  ): void;
  removeEventListener?(
    type: string,
    listener: (event: EntryScrollEventLike) => void,
    options?: boolean | { capture?: boolean; passive?: boolean },
  ): void;
}

interface EntryScrollObserverLike {
  observe(node: unknown, options?: Record<string, unknown>): void;
  disconnect(): void;
}

export interface EntryScrollRuntime {
  now(): number;
  setTimeout(callback: () => void, ms: number): ReturnType<typeof globalThis.setTimeout>;
  clearTimeout(id: ReturnType<typeof globalThis.setTimeout>): void;
  requestAnimationFrame(callback: () => void): number;
  cancelAnimationFrame(id: number): void;
  createWheelEvent(deltaY: number): unknown;
  createScrollEvent(): unknown;
  createMutationObserver(callback: () => void): EntryScrollObserverLike | null;
  createResizeObserver(callback: () => void): EntryScrollObserverLike | null;
}

interface WebGlobalLike {
  window?: {
    requestAnimationFrame?(callback: () => void): number;
    cancelAnimationFrame?(id: number): void;
    MutationObserver?: new (callback: () => void) => EntryScrollObserverLike;
    ResizeObserver?: new (callback: () => void) => EntryScrollObserverLike;
    WheelEvent?: new (
      type: string,
      init?: { deltaY?: number; bubbles?: boolean; cancelable?: boolean },
    ) => unknown;
    Event?: new (type: string, init?: { bubbles?: boolean; cancelable?: boolean }) => unknown;
  };
  WheelEvent?: new (
    type: string,
    init?: { deltaY?: number; bubbles?: boolean; cancelable?: boolean },
  ) => unknown;
  Event?: new (type: string, init?: { bubbles?: boolean; cancelable?: boolean }) => unknown;
}

export interface LatestReplyTarget {
  readonly topRow: EntryScrollElementLike;
  readonly messageKey: string;
}

export type EntryScrollPlan =
  | { readonly action: "fits" }
  | { readonly action: "wait" }
  | { readonly action: "scroll"; readonly desiredScrollTop: number };

export interface EntryScrollPlanInput {
  readonly scrollerTop: number;
  readonly scrollerClientHeight: number;
  readonly scrollerScrollHeight: number;
  readonly scrollerScrollTop: number;
  readonly targetTop: number;
  readonly topInsetPx?: number;
}

function asElement(node: unknown): EntryScrollElementLike | null {
  if (!node || typeof node !== "object") return null;
  const candidate = node as Partial<EntryScrollElementLike>;
  return typeof candidate.getBoundingClientRect === "function"
    ? (candidate as EntryScrollElementLike)
    : null;
}

export function isScrollerMeasurable(
  scroller: Pick<EntryScrollElementLike, "clientHeight" | "scrollHeight">,
): boolean {
  return (
    Number.isFinite(scroller.clientHeight) &&
    Number.isFinite(scroller.scrollHeight) &&
    scroller.clientHeight > 0 &&
    scroller.scrollHeight > 0
  );
}

export function isScrollerNearBottom(
  scroller: Pick<EntryScrollElementLike, "scrollTop" | "clientHeight" | "scrollHeight">,
  thresholdPx = NEAR_BOTTOM_THRESHOLD_PX,
): boolean {
  if (!isScrollerMeasurable(scroller)) return false;
  const distance = scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop;
  return distance <= thresholdPx;
}

function readRowHeight(row: EntryScrollElementLike): number {
  try {
    const rect = row.getBoundingClientRect?.();
    return rect && Number.isFinite(rect.height) ? rect.height : 0;
  } catch {
    return 0;
  }
}

function isAssistantBodyRow(row: EntryScrollElementLike): boolean {
  const body = row.querySelector?.(ASSISTANT_BODY_SELECTOR) ?? null;
  if (!body) return false;
  return readRowHeight(body) > 0 && readRowHeight(row) > 0;
}

function isRunningToolActivityRow(row: EntryScrollElementLike): boolean {
  if (readRowHeight(row) <= 0) return false;
  if (row.getAttribute?.("data-plugin-row") === "true") return false;
  if (row.querySelector?.(NON_TOOL_ROW_SELECTOR)) return false;
  return true;
}

/**
 * Finds the top DOM row of the latest visible assistant reply in the latest turn.
 * While the agent is actively running and showing tool/reasoning activity after an
 * earlier preamble, returns null so the viewport remains pinned to live tool progress.
 */
export function findLatestReplyTopRow(
  scroller: EntryScrollElementLike,
  isRunning: boolean,
): LatestReplyTarget | null {
  const rows = Array.from(scroller.querySelectorAll?.(HISTORY_ROW_SELECTOR) ?? []);
  if (rows.length === 0) return null;

  let lastUserIndex = -1;
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    if (rows[i]?.querySelector?.(USER_MESSAGE_SELECTOR)) {
      lastUserIndex = i;
      break;
    }
  }

  let latestReplyIndex = -1;
  for (let i = rows.length - 1; i > lastUserIndex; i -= 1) {
    const row = rows[i]!;
    if (isAssistantBodyRow(row)) {
      latestReplyIndex = i;
      break;
    }
    // While running, active tool/reasoning rows after an earlier preamble mean the
    // agent is back in tool execution rather than streaming a final prose reply.
    if (isRunning && isRunningToolActivityRow(row)) {
      return null;
    }
  }

  if (latestReplyIndex < 0) return null;

  let topRow = rows[latestReplyIndex]!;
  const messageId = topRow.getAttribute?.("data-message-id")?.trim() ?? "";
  if (messageId) {
    for (let i = latestReplyIndex - 1; i > lastUserIndex; i -= 1) {
      const candidate = rows[i]!;
      if (candidate.getAttribute?.("data-message-id")?.trim() !== messageId) break;
      if (readRowHeight(candidate) > 0) {
        topRow = candidate;
      }
    }
  }

  const rowId = topRow.getAttribute?.("data-history-row-id")?.trim() ?? "";
  const messageKey = messageId || rowId;
  if (!messageKey) return null;
  return { topRow, messageKey };
}

export function computeEntryScrollPlan(input: EntryScrollPlanInput): EntryScrollPlan {
  const topInsetPx = input.topInsetPx ?? ENTRY_SCROLL_TOP_INSET_PX;
  const {
    scrollerTop,
    scrollerClientHeight,
    scrollerScrollHeight,
    scrollerScrollTop,
    targetTop,
  } = input;

  if (scrollerClientHeight <= 0 || scrollerScrollHeight <= 0) {
    return { action: "wait" };
  }
  if (scrollerScrollHeight <= scrollerClientHeight + TOP_ALIGNMENT_TOLERANCE_PX) {
    return { action: "fits" };
  }

  const relativeTop = targetTop - scrollerTop;
  // Target sits below the viewport (either initial bottom-stick hasn't landed yet or user is far above).
  if (relativeTop > scrollerClientHeight - topInsetPx) {
    return { action: "wait" };
  }
  // Start of the latest assistant reply is already visible inside the viewport.
  if (relativeTop >= topInsetPx - TOP_ALIGNMENT_TOLERANCE_PX) {
    return { action: "fits" };
  }

  const targetContentTop = scrollerScrollTop + relativeTop;
  const desiredScrollTop = Math.max(0, Math.round(targetContentTop - topInsetPx));
  if (desiredScrollTop >= scrollerScrollTop - TOP_ALIGNMENT_TOLERANCE_PX) {
    return { action: "fits" };
  }
  return { action: "scroll", desiredScrollTop };
}

export function createBrowserEntryScrollRuntime(): EntryScrollRuntime | null {
  const g = globalThis as WebGlobalLike;
  const win = g.window;
  if (!win) return null;

  return {
    now: () => Date.now(),
    setTimeout: (cb, ms) => globalThis.setTimeout(cb, ms),
    clearTimeout: (id) => globalThis.clearTimeout(id),
    requestAnimationFrame: (cb) =>
      typeof win.requestAnimationFrame === "function"
        ? win.requestAnimationFrame(cb)
        : (globalThis.setTimeout(cb, 0) as unknown as number),
    cancelAnimationFrame: (id) => {
      if (typeof win.cancelAnimationFrame === "function") {
        win.cancelAnimationFrame(id);
      } else {
        globalThis.clearTimeout(id as unknown as ReturnType<typeof globalThis.setTimeout>);
      }
    },
    createWheelEvent: (deltaY: number) => {
      const WheelCtor = win.WheelEvent ?? g.WheelEvent;
      if (typeof WheelCtor === "function") {
        return new WheelCtor("wheel", { deltaY, bubbles: true, cancelable: true });
      }
      const EventCtor = win.Event ?? g.Event;
      if (typeof EventCtor === "function") {
        const event = new EventCtor("wheel", { bubbles: true, cancelable: true }) as Record<
          string,
          unknown
        >;
        event.deltaY = deltaY;
        return event;
      }
      return { type: "wheel", deltaY, ctrlKey: false };
    },
    createScrollEvent: () => {
      const EventCtor = win.Event ?? g.Event;
      if (typeof EventCtor === "function") {
        return new EventCtor("scroll", { bubbles: false, cancelable: false });
      }
      return { type: "scroll" };
    },
    createMutationObserver: (callback) =>
      typeof win.MutationObserver === "function" ? new win.MutationObserver(callback) : null,
    createResizeObserver: (callback) =>
      typeof win.ResizeObserver === "function" ? new win.ResizeObserver(callback) : null,
  };
}

/** Scrolls a chat up the way a user would, after which Paseo no longer follows its end. */
function scrollUpAsUser(
  scroller: EntryScrollElementLike,
  runtime: EntryScrollRuntime,
  scrollTop: number,
): void {
  // Sync Paseo's strategy-web lastKnownScrollTopRef to the current bottom offset before
  // scrolling upward so its handleDomScroll sees scrolledUp=true inside the upward-wheel window.
  scroller.dispatchEvent?.(runtime.createScrollEvent());
  scroller.dispatchEvent?.(runtime.createWheelEvent(-16));
  scroller.scrollTop = scrollTop;
  scroller.dispatchEvent?.(runtime.createScrollEvent());
}

/**
 * Keeps a chat at its current offset while something in it opens. A chat that follows its end would
 * otherwise show the end of what was opened, with the start pushed off the top.
 */
export function holdChatScrollWhileOpening(node: unknown): void {
  const scroller = (node as EntryScrollElementLike | null)?.closest?.(SCROLLER_SELECTOR);
  const content = scroller?.querySelector?.(":scope > *");
  const runtime = createBrowserEntryScrollRuntime();
  if (!scroller || !content || !runtime || !isScrollerNearBottom(scroller)) return;
  const { scrollTop } = scroller;
  // Paseo's own observer is older, so it has already moved to the new end when this one runs, and
  // nothing has been painted yet.
  const observer = runtime.createResizeObserver(() => {
    if (scroller.scrollTop <= scrollTop + TOP_ALIGNMENT_TOLERANCE_PX) return;
    observer?.disconnect();
    scrollUpAsUser(scroller, runtime, scrollTop);
  });
  observer?.observe(content);
  runtime.setTimeout(() => observer?.disconnect(), SETTLE_QUIET_MS);
}

type AnchorPhase = "armed" | "settling" | "watching" | "idle";

interface HandleSpec {
  readonly id: number;
  hostId: string;
  agentId: string;
  enabled: boolean;
  isRunning?: boolean;
}

export interface EntryScrollController {
  readonly getPhase: () => AnchorPhase;
  upsertHandle(spec: Omit<HandleSpec, "id">): number;
  updateHandle(id: number, patch: Partial<Omit<HandleSpec, "id">>): void;
  removeHandle(id: number): boolean;
  dispose(): void;
}

function isEditableTarget(target: unknown): boolean {
  const el = asElement(target);
  const editable = el?.closest?.("input, textarea, [contenteditable]");
  return Boolean(editable);
}

/**
 * Coordinates one-shot entry scroll positioning for a single Paseo web chat scroller
 * (`[data-testid="agent-chat-scroll"]`).
 */
export function createEntryScrollController(
  scroller: EntryScrollElementLike,
  runtime: EntryScrollRuntime,
): EntryScrollController {
  const handles = new Map<number, HandleSpec>();
  let nextHandleId = 1;
  let activeAgentKey = "";
  let phase: AnchorPhase = "idle";
  let hasPositionedOnce = false;
  let lastHandledMessageKey: string | null = null;
  let settleMessageKey: string | null = null;
  let settleStartedAtMs = 0;
  let settleReapplies = 0;
  let catchupUntilMs = 0;
  let wasVisible = isScrollerMeasurable(scroller);
  let disposed = false;
  let suppressOwnDispatchDepth = 0;

  let evalFrame: number | null = null;
  let settleQuietTimer: ReturnType<typeof globalThis.setTimeout> | null = null;
  let settleMaxTimer: ReturnType<typeof globalThis.setTimeout> | null = null;
  let catchupTimer: ReturnType<typeof globalThis.setTimeout> | null = null;

  let mutationObserver: EntryScrollObserverLike | null = null;
  let resizeObserver: EntryScrollObserverLike | null = null;
  let userGestureListenersAttached = false;
  let pointerListenerTarget: EntryScrollElementLike | null = null;

  const isEnabled = (): boolean => {
    if (handles.size === 0) return false;
    for (const h of handles.values()) {
      if (!h.enabled) return false;
    }
    return true;
  };

  const isRunning = (): boolean => {
    for (const h of handles.values()) {
      if (typeof h.isRunning === "boolean") return h.isRunning;
    }
    return false;
  };

  const currentAgentKey = (): string => {
    for (const h of handles.values()) {
      return `${h.hostId}:${h.agentId}`;
    }
    return "";
  };

  const clearTimers = () => {
    if (evalFrame !== null) {
      runtime.cancelAnimationFrame(evalFrame);
      evalFrame = null;
    }
    if (settleQuietTimer !== null) {
      runtime.clearTimeout(settleQuietTimer);
      settleQuietTimer = null;
    }
    if (settleMaxTimer !== null) {
      runtime.clearTimeout(settleMaxTimer);
      settleMaxTimer = null;
    }
    if (catchupTimer !== null) {
      runtime.clearTimeout(catchupTimer);
      catchupTimer = null;
    }
  };

  const stopMutationObserver = () => {
    mutationObserver?.disconnect();
    mutationObserver = null;
  };

  const ensureMutationObserver = () => {
    if (mutationObserver || disposed) return;
    mutationObserver = runtime.createMutationObserver(() => {
      scheduleEvaluate();
    });
    mutationObserver?.observe(scroller, {
      childList: true,
      characterData: true,
      subtree: true,
    });
  };

  const handleUserGesture = (event: EntryScrollEventLike) => {
    if (disposed || suppressOwnDispatchDepth > 0) return;
    if (event.isTrusted === false) return;
    if (event.type === "keydown") {
      if (!event.key || !SCROLL_GESTURE_KEYS.has(event.key) || isEditableTarget(event.target)) {
        return;
      }
    }
    if (phase === "idle" && catchupUntilMs === 0) return;
    const latest = findLatestReplyTopRow(scroller, isRunning());
    if (latest) {
      lastHandledMessageKey = latest.messageKey;
    }
    hasPositionedOnce = true;
    catchupUntilMs = 0;
    transitionTo("idle");
  };

  const detachUserGestureListeners = () => {
    if (!userGestureListenersAttached) return;
    userGestureListenersAttached = false;
    scroller.removeEventListener?.("wheel", handleUserGesture, true);
    scroller.removeEventListener?.("touchstart", handleUserGesture, true);
    scroller.removeEventListener?.("touchmove", handleUserGesture, true);
    pointerListenerTarget?.removeEventListener?.("pointerdown", handleUserGesture, true);
    pointerListenerTarget = null;
    scroller.removeEventListener?.("keydown", handleUserGesture, true);
  };

  const attachUserGestureListeners = () => {
    if (userGestureListenersAttached || disposed) return;
    userGestureListenersAttached = true;
    // Listen on the viewport wrapper when present so clicks on Paseo's sibling
    // overlay scrollbar or "scroll to bottom" button yield control immediately.
    pointerListenerTarget = scroller.parentElement ?? scroller;
    scroller.addEventListener?.("wheel", handleUserGesture, { capture: true, passive: true });
    scroller.addEventListener?.("touchstart", handleUserGesture, { capture: true, passive: true });
    scroller.addEventListener?.("touchmove", handleUserGesture, { capture: true, passive: true });
    pointerListenerTarget.addEventListener?.("pointerdown", handleUserGesture, {
      capture: true,
      passive: true,
    });
    scroller.addEventListener?.("keydown", handleUserGesture, { capture: true, passive: true });
  };

  const detachAndScrollUp = (desiredScrollTop: number): boolean => {
    if (scroller.scrollTop <= desiredScrollTop + TOP_ALIGNMENT_TOLERANCE_PX) return false;
    suppressOwnDispatchDepth += 1;
    try {
      scrollUpAsUser(scroller, runtime, desiredScrollTop);
      return true;
    } finally {
      suppressOwnDispatchDepth -= 1;
    }
  };

  const scheduleSettleCompletion = () => {
    if (settleQuietTimer !== null) {
      runtime.clearTimeout(settleQuietTimer);
    }
    settleQuietTimer = runtime.setTimeout(() => {
      settleQuietTimer = null;
      if (disposed || phase !== "settling") return;
      transitionTo("idle");
    }, SETTLE_QUIET_MS);

    if (settleMaxTimer === null) {
      const remaining = Math.max(0, SETTLE_MAX_WINDOW_MS - (runtime.now() - settleStartedAtMs));
      settleMaxTimer = runtime.setTimeout(() => {
        settleMaxTimer = null;
        if (disposed || phase !== "settling") return;
        transitionTo("idle");
      }, remaining);
    }
  };

  const transitionTo = (nextPhase: AnchorPhase) => {
    phase = nextPhase;
    if (nextPhase === "idle") {
      settleMessageKey = null;
      settleReapplies = 0;
      clearTimers();
      stopMutationObserver();
      detachUserGestureListeners();
      return;
    }
    attachUserGestureListeners();
    ensureMutationObserver();
  };

  const enterSettling = (messageKey: string) => {
    hasPositionedOnce = true;
    lastHandledMessageKey = messageKey;
    settleMessageKey = messageKey;
    settleStartedAtMs = runtime.now();
    settleReapplies = 0;
    catchupUntilMs = 0;
    transitionTo("settling");
    scheduleSettleCompletion();
  };

  const evaluate = () => {
    evalFrame = null;
    if (disposed || !isEnabled()) {
      transitionTo("idle");
      return;
    }

    const measurable = isScrollerMeasurable(scroller);
    if (!measurable) {
      wasVisible = false;
      return;
    }

    const running = isRunning();
    const target = findLatestReplyTopRow(scroller, running);

    if (phase === "settling") {
      if (!target) return;
      // If a newer assistant message appeared during settle, follow the newest one.
      const scrollerRect = scroller.getBoundingClientRect?.();
      const targetRect = target.topRow.getBoundingClientRect?.();
      if (!scrollerRect || !targetRect) return;
      const plan = computeEntryScrollPlan({
        scrollerTop: scrollerRect.top,
        scrollerClientHeight: scroller.clientHeight,
        scrollerScrollHeight: scroller.scrollHeight,
        scrollerScrollTop: scroller.scrollTop,
        targetTop: targetRect.top,
      });
      if (
        plan.action === "scroll" &&
        settleReapplies < MAX_SETTLE_REAPPLIES &&
        (isScrollerNearBottom(scroller) || target.messageKey !== settleMessageKey)
      ) {
        settleReapplies += 1;
        settleMessageKey = target.messageKey;
        lastHandledMessageKey = target.messageKey;
        detachAndScrollUp(plan.desiredScrollTop);
        scheduleSettleCompletion();
      }
      return;
    }

    if (phase === "watching") {
      if (!isScrollerNearBottom(scroller)) {
        // User or host moved away from bottom; stop watching.
        if (target) lastHandledMessageKey = target.messageKey;
        hasPositionedOnce = true;
        transitionTo("idle");
        return;
      }
      if (!target) {
        if (!running) {
          hasPositionedOnce = true;
          transitionTo("idle");
        }
        return;
      }
      const scrollerRect = scroller.getBoundingClientRect?.();
      const targetRect = target.topRow.getBoundingClientRect?.();
      if (!scrollerRect || !targetRect) return;
      const plan = computeEntryScrollPlan({
        scrollerTop: scrollerRect.top,
        scrollerClientHeight: scroller.clientHeight,
        scrollerScrollHeight: scroller.scrollHeight,
        scrollerScrollTop: scroller.scrollTop,
        targetTop: targetRect.top,
      });
      if (plan.action === "scroll") {
        detachAndScrollUp(plan.desiredScrollTop);
        enterSettling(target.messageKey);
        return;
      }
      if (!running) {
        lastHandledMessageKey = target.messageKey;
        hasPositionedOnce = true;
        transitionTo("idle");
      }
      return;
    }

    if (phase === "armed") {
      const inCatchupWindow = catchupUntilMs > 0 && runtime.now() <= catchupUntilMs;
      if (catchupUntilMs > 0 && !inCatchupWindow) {
        catchupUntilMs = 0;
        transitionTo("idle");
        return;
      }
      if (!target) {
        if (running) {
          hasPositionedOnce = true;
          transitionTo("watching");
        }
        return;
      }
      if (inCatchupWindow && target.messageKey === lastHandledMessageKey) {
        return;
      }

      const scrollerRect = scroller.getBoundingClientRect?.();
      const targetRect = target.topRow.getBoundingClientRect?.();
      if (!scrollerRect || !targetRect) return;

      // On retained-tab return (hasPositionedOnce), never override a manually scrolled-up view.
      if (hasPositionedOnce && !isScrollerNearBottom(scroller)) {
        lastHandledMessageKey = target.messageKey;
        catchupUntilMs = 0;
        transitionTo("idle");
        return;
      }

      const plan = computeEntryScrollPlan({
        scrollerTop: scrollerRect.top,
        scrollerClientHeight: scroller.clientHeight,
        scrollerScrollHeight: scroller.scrollHeight,
        scrollerScrollTop: scroller.scrollTop,
        targetTop: targetRect.top,
      });

      if (plan.action === "wait") {
        // Initial bottom-stick hasn't placed the latest reply in range yet; stay armed.
        return;
      }
      if (plan.action === "scroll") {
        detachAndScrollUp(plan.desiredScrollTop);
        enterSettling(target.messageKey);
        return;
      }
      // plan.action === "fits": latest reply top is already visible inside viewport.
      lastHandledMessageKey = target.messageKey;
      hasPositionedOnce = true;
      catchupUntilMs = 0;
      if (running) {
        transitionTo("watching");
      } else {
        // Keep a brief settle guard in case cached->authoritative sync adds taller content
        // or forces a late scroll-to-bottom on a newly grown reply.
        enterSettling(target.messageKey);
      }
    }
  };

  const scheduleEvaluate = () => {
    if (disposed || evalFrame !== null) return;
    if (phase === "idle") return;
    evalFrame = runtime.requestAnimationFrame(evaluate);
  };

  const armForNewSession = () => {
    hasPositionedOnce = false;
    lastHandledMessageKey = null;
    catchupUntilMs = 0;
    if (!isEnabled()) {
      transitionTo("idle");
      return;
    }
    transitionTo("armed");
    scheduleEvaluate();
  };

  const handleResize = () => {
    if (disposed) return;
    const measurable = isScrollerMeasurable(scroller);
    if (!measurable) {
      wasVisible = false;
      return;
    }
    const returnedToVisible = !wasVisible;
    wasVisible = true;

    if (!isEnabled()) {
      transitionTo("idle");
      return;
    }

    if (returnedToVisible) {
      if (!hasPositionedOnce) {
        transitionTo("armed");
        scheduleEvaluate();
        return;
      }
      // Retained tab came back into view: only re-arm if still pinned at bottom and
      // a new assistant reply arrived (or arrives during brief visibility catch-up).
      if (isScrollerNearBottom(scroller)) {
        const latest = findLatestReplyTopRow(scroller, isRunning());
        if (latest && latest.messageKey !== lastHandledMessageKey) {
          catchupUntilMs = 0;
          transitionTo("armed");
          scheduleEvaluate();
        } else {
          catchupUntilMs = runtime.now() + VISIBILITY_RETURN_CATCHUP_MS;
          if (catchupTimer !== null) runtime.clearTimeout(catchupTimer);
          catchupTimer = runtime.setTimeout(() => {
            catchupTimer = null;
            if (disposed) return;
            catchupUntilMs = 0;
            if (phase === "armed") {
              transitionTo("idle");
            }
          }, VISIBILITY_RETURN_CATCHUP_MS);
          transitionTo("armed");
          scheduleEvaluate();
        }
      }
      return;
    }

    if (phase !== "idle") {
      scheduleEvaluate();
    }
  };

  resizeObserver = runtime.createResizeObserver(handleResize);
  resizeObserver?.observe(scroller);

  const syncFromHandles = () => {
    const nextAgentKey = currentAgentKey();
    if (nextAgentKey !== activeAgentKey) {
      activeAgentKey = nextAgentKey;
      armForNewSession();
      return;
    }
    if (!isEnabled()) {
      transitionTo("idle");
      return;
    }
    if (phase === "watching" && !isRunning()) {
      scheduleEvaluate();
    } else if (phase === "armed") {
      scheduleEvaluate();
    }
  };

  return {
    getPhase: () => phase,
    upsertHandle(spec) {
      const id = nextHandleId;
      nextHandleId += 1;
      handles.set(id, { id, ...spec });
      syncFromHandles();
      return id;
    },
    updateHandle(id, patch) {
      const existing = handles.get(id);
      if (!existing) return;
      if (patch.hostId !== undefined) existing.hostId = patch.hostId;
      if (patch.agentId !== undefined) existing.agentId = patch.agentId;
      if (patch.enabled !== undefined) existing.enabled = patch.enabled;
      if (patch.isRunning !== undefined) existing.isRunning = patch.isRunning;
      syncFromHandles();
    },
    removeHandle(id) {
      handles.delete(id);
      if (handles.size === 0) {
        this.dispose();
        return true;
      }
      syncFromHandles();
      return false;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      handles.clear();
      clearTimers();
      stopMutationObserver();
      detachUserGestureListeners();
      resizeObserver?.disconnect();
      resizeObserver = null;
      phase = "idle";
    },
  };
}

function getControllerRegistry(): WeakMap<object, EntryScrollController> {
  const g = globalThis as typeof globalThis & {
    [CONTROLLER_REGISTRY_KEY]?: WeakMap<object, EntryScrollController>;
  };
  g[CONTROLLER_REGISTRY_KEY] ??= new WeakMap();
  return g[CONTROLLER_REGISTRY_KEY];
}

export interface EntryScrollAttachmentHandle {
  update(patch: { readonly enabled?: boolean; readonly isRunning?: boolean }): void;
  detach(): void;
}

const NOOP_HANDLE: EntryScrollAttachmentHandle = {
  update() {},
  detach() {},
};

function attachToScroller(
  scroller: EntryScrollElementLike,
  params: {
    readonly hostId: string;
    readonly agentId: string;
    readonly enabled: boolean;
    readonly isRunning?: boolean;
  },
  runtime: EntryScrollRuntime,
): EntryScrollAttachmentHandle {
  const registry = getControllerRegistry();
  let controller = registry.get(scroller);
  if (!controller) {
    controller = createEntryScrollController(scroller, runtime);
    registry.set(scroller, controller);
  }
  const handleId = controller.upsertHandle(params);
  let detached = false;
  return {
    update(patch) {
      if (detached) return;
      controller.updateHandle(handleId, patch);
    },
    detach() {
      if (detached) return;
      detached = true;
      const emptied = controller.removeHandle(handleId);
      if (emptied && registry.get(scroller) === controller) {
        registry.delete(scroller);
      }
    },
  };
}

/** Attaches from a component mounted inside `[data-testid="agent-chat-scroll"]` (e.g. chat footer). */
export function attachEntryScrollAnchorFromDescendant(params: {
  readonly node: unknown;
  readonly hostId: string;
  readonly agentId: string;
  readonly enabled: boolean;
  readonly isRunning?: boolean;
}): EntryScrollAttachmentHandle {
  const runtime = createBrowserEntryScrollRuntime();
  if (!runtime) return NOOP_HANDLE;
  const scroller = asElement(params.node)?.closest?.(SCROLLER_SELECTOR) ?? null;
  if (!scroller) return NOOP_HANDLE;
  return attachToScroller(scroller, params, runtime);
}

/**
 * Attaches from an enclosing `<LiveChatPane>` container on web so archived/read-only embedded
 * chats (which omit chat footer items) and cross-host rolling upgrades share the same anchor.
 */
export function attachEntryScrollAnchorInPane(params: {
  readonly paneNode: unknown;
  readonly hostId: string;
  readonly agentId: string;
  readonly enabled: boolean;
}): EntryScrollAttachmentHandle {
  const runtime = createBrowserEntryScrollRuntime();
  const pane = asElement(params.paneNode);
  if (!runtime || !pane) return NOOP_HANDLE;

  let currentParams = {
    hostId: params.hostId,
    agentId: params.agentId,
    enabled: params.enabled,
  };
  let innerHandle: EntryScrollAttachmentHandle | null = null;
  let paneObserver: EntryScrollObserverLike | null = null;
  let detached = false;

  const tryAttach = () => {
    if (detached || innerHandle) return;
    const scroller = pane.querySelector?.(SCROLLER_SELECTOR) ?? null;
    if (!scroller) return;
    paneObserver?.disconnect();
    paneObserver = null;
    innerHandle = attachToScroller(scroller, currentParams, runtime);
  };

  tryAttach();
  if (!innerHandle) {
    paneObserver = runtime.createMutationObserver(tryAttach);
    paneObserver?.observe(pane, { childList: true, subtree: true });
  }

  return {
    update(patch) {
      if (detached) return;
      if (patch.enabled !== undefined) {
        currentParams = { ...currentParams, enabled: patch.enabled };
      }
      innerHandle?.update(patch);
    },
    detach() {
      if (detached) return;
      detached = true;
      paneObserver?.disconnect();
      paneObserver = null;
      innerHandle?.detach();
      innerHandle = null;
    },
  };
}
