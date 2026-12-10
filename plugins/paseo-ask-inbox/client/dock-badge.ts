export const DOCK_BADGE_STORAGE_KEY = "paseo-ask-inbox:sync-dock-badge";

interface DesktopWindowHandle {
  setBadgeCount?: (count: number) => Promise<void> | void;
}

interface PaseoDesktopBridge {
  platform?: string;
  window?: {
    getCurrentWindow?: () => DesktopWindowHandle | null | undefined;
  };
}

interface BadgeWindowLike {
  paseoDesktop?: PaseoDesktopBridge;
  localStorage?: { getItem?: (key: string) => string | null };
  addEventListener?: (type: string, listener: () => void) => void;
  removeEventListener?: (type: string, listener: () => void) => void;
  document?: {
    visibilityState?: string;
    head?: unknown;
    addEventListener?: (type: string, listener: () => void) => void;
    removeEventListener?: (type: string, listener: () => void) => void;
  };
  MutationObserver?: new (
    callback: (records: ReadonlyArray<{ target?: unknown; attributeName?: string | null }>) => void,
  ) => {
    observe(target: unknown, options: Record<string, unknown>): void;
    disconnect(): void;
  };
}

export interface DockBadgeControllerOptions {
  readonly getWindow?: () => BadgeWindowLike | null;
  readonly isWeb?: () => boolean;
  readonly scheduleTimeout?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  readonly clearScheduledTimeout?: (id: ReturnType<typeof setTimeout>) => void;
  readonly scheduleInterval?: (fn: () => void, ms: number) => ReturnType<typeof setInterval>;
  readonly clearScheduledInterval?: (id: ReturnType<typeof setInterval>) => void;
  readonly followUpDelaysMs?: readonly number[];
  readonly backstopIntervalMs?: number;
}

export interface DockBadgeController {
  attach(): () => void;
  setInboxCount(count: number): void;
  notifyHostActivity(): void;
}

export function normalizeBadgeCount(count: number): number {
  if (!Number.isFinite(count) || count <= 0) return 0;
  return Math.floor(count);
}

export function isDockBadgeSyncEnabled(win: BadgeWindowLike | null): boolean {
  if (!win) return false;
  try {
    if (win.localStorage?.getItem?.(DOCK_BADGE_STORAGE_KEY) === "false") {
      return false;
    }
  } catch {
    return true;
  }
  return true;
}

function resolveBadgeSetter(win: BadgeWindowLike | null): ((count: number) => Promise<void> | void) | null {
  if (!win) return null;
  const bridge = win.paseoDesktop;
  if (!bridge || (bridge.platform && bridge.platform !== "darwin" && bridge.platform !== "linux")) {
    return null;
  }
  try {
    const current = bridge.window?.getCurrentWindow?.();
    if (current && typeof current.setBadgeCount === "function") {
      return (count: number) => current.setBadgeCount!(count);
    }
  } catch {
    return null;
  }
  return null;
}

function isFaviconMutation(record: { target?: unknown; attributeName?: string | null }): boolean {
  if (record.attributeName && record.attributeName !== "href") return false;
  const target = record.target as { tagName?: unknown; getAttribute?: (name: string) => string | null } | null;
  if (!target || typeof target !== "object") return false;
  if (typeof target.tagName === "string" && target.tagName.toUpperCase() === "LINK") {
    const rel = target.getAttribute?.("rel")?.toLowerCase() ?? "";
    return rel.includes("icon");
  }
  return true;
}

export function createDesktopDockBadgeController(
  options: DockBadgeControllerOptions = {},
): DockBadgeController {
  const getWindow =
    options.getWindow ??
    (() => (typeof globalThis !== "undefined" ? ((globalThis as { window?: BadgeWindowLike }).window ?? null) : null));
  const isWeb =
    options.isWeb ??
    (() => {
      const win = getWindow();
      return Boolean(win && typeof win.paseoDesktop === "object" && win.paseoDesktop !== null);
    });
  const scheduleTimeout = options.scheduleTimeout ?? ((fn, ms) => setTimeout(fn, ms));
  const clearScheduledTimeout = options.clearScheduledTimeout ?? ((id) => clearTimeout(id));
  const scheduleInterval = options.scheduleInterval ?? ((fn, ms) => setInterval(fn, ms));
  const clearScheduledInterval = options.clearScheduledInterval ?? ((id) => clearInterval(id));
  const followUpDelaysMs = options.followUpDelaysMs ?? [80, 400];
  const backstopIntervalMs = options.backstopIntervalMs ?? 15_000;

  let refCount = 0;
  let currentCount: number | null = null;
  const pendingTimers = new Set<ReturnType<typeof setTimeout>>();
  let backstopTimer: ReturnType<typeof setInterval> | null = null;
  let teardownListeners: (() => void) | null = null;

  function applyNow() {
    if (refCount <= 0 || currentCount === null || !isWeb()) return;
    const win = getWindow();
    if (!isDockBadgeSyncEnabled(win)) return;
    const setBadge = resolveBadgeSetter(win);
    if (!setBadge) return;
    try {
      void Promise.resolve(setBadge(currentCount)).catch(() => {});
    } catch {
    }
  }

  function clearPendingTimers() {
    for (const timer of pendingTimers) {
      clearScheduledTimeout(timer);
    }
    pendingTimers.clear();
  }

  function scheduleReassert(delays: readonly number[] = followUpDelaysMs) {
    if (refCount <= 0 || currentCount === null || !isWeb()) return;
    for (const delay of delays) {
      const timer = scheduleTimeout(() => {
        pendingTimers.delete(timer);
        applyNow();
      }, delay);
      pendingTimers.add(timer);
    }
  }

  function startHostHooks() {
    if (!isWeb()) return;
    const win = getWindow();
    if (!win) return;

    const cleanups: Array<() => void> = [];

    const onFocus = () => {
      applyNow();
      scheduleReassert([100]);
    };
    if (typeof win.addEventListener === "function" && typeof win.removeEventListener === "function") {
      win.addEventListener("focus", onFocus);
      cleanups.push(() => win.removeEventListener?.("focus", onFocus));
    }

    const onVisibility = () => {
      if (win.document?.visibilityState === "visible") {
        applyNow();
        scheduleReassert([100]);
      }
    };
    if (
      typeof win.document?.addEventListener === "function" &&
      typeof win.document?.removeEventListener === "function"
    ) {
      win.document.addEventListener("visibilitychange", onVisibility);
      cleanups.push(() => win.document?.removeEventListener?.("visibilitychange", onVisibility));
    }

    if (typeof win.MutationObserver === "function" && win.document?.head) {
      try {
        const observer = new win.MutationObserver((records) => {
          if (records.some(isFaviconMutation)) {
            scheduleReassert([60, 260]);
          }
        });
        observer.observe(win.document.head, {
          subtree: true,
          childList: true,
          attributes: true,
          attributeFilter: ["href"],
        });
        cleanups.push(() => observer.disconnect());
      } catch {
      }
    }

    backstopTimer = scheduleInterval(() => {
      applyNow();
    }, backstopIntervalMs);

    teardownListeners = () => {
      if (backstopTimer !== null) {
        clearScheduledInterval(backstopTimer);
        backstopTimer = null;
      }
      clearPendingTimers();
      for (const cleanup of cleanups) {
        try {
          cleanup();
        } catch {
        }
      }
      teardownListeners = null;
    };
  }

  return {
    attach() {
      let released = false;
      refCount += 1;
      if (refCount === 1) {
        startHostHooks();
      }
      if (currentCount !== null) {
        applyNow();
      }
      return () => {
        if (released) return;
        released = true;
        refCount = Math.max(0, refCount - 1);
        if (refCount === 0) {
          teardownListeners?.();
        }
      };
    },
    setInboxCount(count: number) {
      currentCount = normalizeBadgeCount(count);
      applyNow();
      scheduleReassert([120]);
    },
    notifyHostActivity() {
      scheduleReassert(followUpDelaysMs);
    },
  };
}

export const desktopDockBadge = createDesktopDockBadgeController();
