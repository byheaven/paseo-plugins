/** Long enough for a page to draw itself and play its entrance. */
const ENTRANCE_MS = 4_000;
/** How long a page goes on after the pointer last moved over it. */
const POINTED_MS = 8_000;
/** How long a page runs to take in a change to it. */
const CHANGE_MS = 2_000;

export interface RunningPages {
  /** A page has loaded, or loaded again. */
  loaded(id: string): void;
  pointed(id: string): void;
  /** The pointer is not over any page. */
  left(): void;
  /** Something was changed in the page from outside; null for all of them. */
  changed(id: string | null): void;
  setMode(next: { keepsRunning: boolean; holdsStill: boolean }): void;
  /** Whether the host tab or screen containing this canvas is currently shown. */
  setShown(shown: boolean): void;
  watch(id: string, node: HTMLElement): void;
  forget(id: string): void;
  destroy(): void;
}

/**
 * Decides which pages of a canvas run. Every running page redraws up to 120 times a second, so a canvas of
 * animated ones can take a whole processor: they play their entrance, and then only the one pointed at runs.
 */
export function createRunningPages(win: Window & typeof globalThis, run: (id: string, on: boolean) => void): RunningPages {
  interface Page {
    until: number;
    /** Null until it has loaded, when it runs without having been told. */
    isRunning: boolean | null;
    isShown: boolean;
    hasEntered: boolean;
    node: HTMLElement;
  }
  const pages = new Map<string, Page>();
  let over: string | null = null;
  let shown = true;
  let mode = { keepsRunning: false, holdsStill: false };
  let timer: ReturnType<typeof setTimeout> | null = null;

  const observer = new win.IntersectionObserver((entries) => {
    for (const { target, isIntersecting } of entries) {
      for (const page of pages.values()) if (page.node === target) page.isShown = isIntersecting;
    }
    update();
  });

  function wants(page: Page, now: number): boolean {
    if (!shown || !page.isShown || win.document.hidden) return false;
    return now < page.until;
  }

  function update(): void {
    if (timer) clearTimeout(timer);
    timer = null;
    const now = Date.now();
    // Asked again each time it runs out: with the focus inside a page, this window hears nothing of the app going behind.
    if (over !== null) {
      if (shown && mode.keepsRunning && win.document.hasFocus()) {
        extend(over, POINTED_MS);
      } else if (!win.document.hasFocus()) {
        const pointed = pages.get(over);
        if (!pointed || now >= pointed.until) over = null;
      }
    }
    let next = Infinity;
    for (const [id, page] of pages) {
      if (page.isRunning === null) continue;
      if (shown && page.isShown && !page.hasEntered && !win.document.hidden) {
        page.hasEntered = true;
        page.until = Math.max(page.until, now + ENTRANCE_MS);
      }
      const on = wants(page, now);
      if (on !== page.isRunning) {
        page.isRunning = on;
        run(id, on);
      }
      if (on && page.until > now) next = Math.min(next, page.until - now);
    }
    if (next < Infinity) timer = setTimeout(update, next + 10);
  }

  function extend(id: string, ms: number): void {
    const page = pages.get(id);
    if (page) page.until = Math.max(page.until, Date.now() + ms);
  }

  const onBlur = () => {
    // Moving focus into a child iframe fires window blur while document.hasFocus() stays true.
    if (win.document.hasFocus()) return;
    if (over !== null) {
      const page = pages.get(over);
      if (page) page.until = 0;
      over = null;
    }
    update();
  };

  win.document.addEventListener("visibilitychange", update);
  win.addEventListener?.("blur", onBlur);
  win.addEventListener?.("focus", update);
  return {
    loaded(id) {
      const page = pages.get(id);
      if (!page) return;
      page.isRunning = true;
      page.hasEntered = false;
      update();
    },
    pointed(id) {
      const before = over;
      over = id;
      if (before && before !== id) pages.get(before)!.until = 0;
      if (!mode.holdsStill) extend(id, POINTED_MS);
      update();
    },
    left() {
      if (over === null) return;
      const page = pages.get(over);
      over = null;
      if (page) page.until = Math.min(page.until, Date.now() + CHANGE_MS);
      update();
    },
    changed(id) {
      for (const each of id === null ? pages.keys() : [id]) extend(each, CHANGE_MS);
      update();
    },
    setMode(next) {
      const starts = next.keepsRunning && !mode.keepsRunning;
      mode = next;
      if (starts) for (const id of pages.keys()) extend(id, ENTRANCE_MS);
      if (next.holdsStill && over) pages.get(over)!.until = 0;
      update();
    },
    setShown(next) {
      if (shown === next) return;
      shown = next;
      if (!shown && over !== null) {
        const page = pages.get(over);
        if (page) page.until = 0;
        over = null;
      }
      update();
    },
    watch(id, node) {
      pages.set(id, { until: 0, isRunning: null, isShown: false, hasEntered: false, node });
      observer.observe(node);
    },
    forget(id) {
      const page = pages.get(id);
      if (!page) return;
      observer.unobserve(page.node);
      pages.delete(id);
      if (over === id) over = null;
    },
    destroy() {
      if (timer) clearTimeout(timer);
      observer.disconnect();
      win.document.removeEventListener("visibilitychange", update);
      win.removeEventListener?.("blur", onBlur);
      win.removeEventListener?.("focus", update);
    },
  };
}
