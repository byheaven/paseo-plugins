import { Platform } from "react-native";

export const maximumPreviewHeight = 480;
export const WEB_DRAFT_STORAGE_KEY = "paseo-ask-inbox:drafts:v1";
export const WEB_INBOX_CACHE_STORAGE_KEY = "paseo-ask-inbox:snapshots:v1";
export const WEB_SIDEBAR_PREFS_STORAGE_KEY = "paseo-ask-inbox:sidebar-prefs:v1";

interface WebStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

interface WebStorageEventLike {
  key?: string | null;
  newValue?: string | null;
}

interface WebWindowLike {
  localStorage?: WebStorageLike;
  document?: {
    visibilityState?: string;
    addEventListener?: (type: string, listener: () => void) => void;
    removeEventListener?: (type: string, listener: () => void) => void;
  };
  addEventListener?: (type: string, listener: (event: WebStorageEventLike) => void) => void;
  removeEventListener?: (type: string, listener: (event: WebStorageEventLike) => void) => void;
}

function getWebWindow(): WebWindowLike | null {
  if (Platform.OS !== "web") return null;
  const g = globalThis as { window?: WebWindowLike };
  return g.window ?? null;
}

function readWebStorageKey(storageKey: string): string | null {
  const win = getWebWindow();
  if (!win?.localStorage) return null;
  try {
    return win.localStorage.getItem(storageKey);
  } catch {
    return null;
  }
}

function writeWebStorageKey(storageKey: string, serialized: string): void {
  const win = getWebWindow();
  if (!win?.localStorage) return;
  try {
    win.localStorage.setItem(storageKey, serialized);
  } catch {
  }
}

function registerWebStorageLifecycleListeners(
  storageKey: string,
  handlers: {
    onFlush: () => void;
    onStorageChange: (raw: string | null) => void;
  },
): () => void {
  const win = getWebWindow();
  if (!win) return () => {};
  const cleanups: Array<() => void> = [];

  const onPageHide = () => handlers.onFlush();
  const onBeforeUnload = () => handlers.onFlush();
  const onVisibility = () => {
    if (win.document?.visibilityState === "hidden") {
      handlers.onFlush();
    }
  };
  const onStorage = (event: WebStorageEventLike) => {
    if (event.key === storageKey) {
      handlers.onStorageChange(event.newValue ?? null);
    }
  };

  if (typeof win.addEventListener === "function" && typeof win.removeEventListener === "function") {
    win.addEventListener("pagehide", onPageHide);
    win.addEventListener("beforeunload", onBeforeUnload);
    win.addEventListener("storage", onStorage);
    cleanups.push(() => {
      win.removeEventListener?.("pagehide", onPageHide);
      win.removeEventListener?.("beforeunload", onBeforeUnload);
      win.removeEventListener?.("storage", onStorage);
    });
  }
  if (
    typeof win.document?.addEventListener === "function" &&
    typeof win.document?.removeEventListener === "function"
  ) {
    win.document.addEventListener("visibilitychange", onVisibility);
    cleanups.push(() => {
      win.document?.removeEventListener?.("visibilitychange", onVisibility);
    });
  }

  return () => {
    for (const cleanup of cleanups) {
      try {
        cleanup();
      } catch {
      }
    }
  };
}

export function readWebDraftStorageRaw(): string | null {
  return readWebStorageKey(WEB_DRAFT_STORAGE_KEY);
}

export function writeWebDraftStorageRaw(serialized: string): void {
  writeWebStorageKey(WEB_DRAFT_STORAGE_KEY, serialized);
}

export function registerWebDraftLifecycleListeners(handlers: {
  onFlush: () => void;
  onStorageChange: (raw: string | null) => void;
}): () => void {
  return registerWebStorageLifecycleListeners(WEB_DRAFT_STORAGE_KEY, handlers);
}

export const webDraftStorageAdapter = {
  isWeb: () => Platform.OS === "web",
  readRaw: readWebDraftStorageRaw,
  writeRaw: writeWebDraftStorageRaw,
  registerLifecycle: registerWebDraftLifecycleListeners,
};

export function readWebInboxCacheRaw(): string | null {
  return readWebStorageKey(WEB_INBOX_CACHE_STORAGE_KEY);
}

export function writeWebInboxCacheRaw(serialized: string): void {
  writeWebStorageKey(WEB_INBOX_CACHE_STORAGE_KEY, serialized);
}

export function registerWebInboxCacheLifecycleListeners(handlers: {
  onFlush: () => void;
  onStorageChange: (raw: string | null) => void;
}): () => void {
  return registerWebStorageLifecycleListeners(WEB_INBOX_CACHE_STORAGE_KEY, handlers);
}

export const webInboxCacheStorageAdapter = {
  isWeb: () => Platform.OS === "web",
  readRaw: readWebInboxCacheRaw,
  writeRaw: writeWebInboxCacheRaw,
  registerLifecycle: registerWebInboxCacheLifecycleListeners,
};

export function readWebSidebarPrefsRaw(): string | null {
  return readWebStorageKey(WEB_SIDEBAR_PREFS_STORAGE_KEY);
}

export function writeWebSidebarPrefsRaw(serialized: string): void {
  writeWebStorageKey(WEB_SIDEBAR_PREFS_STORAGE_KEY, serialized);
}

export function registerWebSidebarPrefsLifecycleListeners(handlers: {
  onFlush: () => void;
  onStorageChange: (raw: string | null) => void;
}): () => void {
  return registerWebStorageLifecycleListeners(WEB_SIDEBAR_PREFS_STORAGE_KEY, handlers);
}

export const webSidebarPrefsStorageAdapter = {
  isWeb: () => Platform.OS === "web",
  readRaw: readWebSidebarPrefsRaw,
  writeRaw: writeWebSidebarPrefsRaw,
  registerLifecycle: registerWebSidebarPrefsLifecycleListeners,
};

interface MousePosition {
  clientX: number;
  clientY: number;
  pointerType: string;
}

interface PreviewControls {
  close(): void;
  approachPanel(): void;
  holdEditing(hold: boolean): void;
  enterPanel(): void;
}

interface PreviewNode {
  isConnected: boolean;
  contains(node: unknown): boolean;
  getBoundingClientRect(): {
    top: number;
    bottom: number;
    left: number;
    right: number;
    height: number;
  };
  ownerDocument: {
    defaultView: {
      innerWidth: number;
      innerHeight: number;
      ResizeObserver: new (callback: () => void) => {
        observe(node: PreviewNode): void;
        disconnect(): void;
      };
      addEventListener(type: "pointermove", listener: (event: MousePosition) => void): void;
      removeEventListener(type: "pointermove", listener: (event: MousePosition) => void): void;
      addEventListener(type: string, listener: () => void, capture?: boolean): void;
      removeEventListener(type: string, listener: () => void, capture?: boolean): void;
    };
  };
  style: {
    position: string;
    inset: string;
    margin: string;
    left: string;
    top: string;
    width: string;
    maxHeight: string;
  };
  setAttribute(name: string, value: string): void;
  removeAttribute(name: string): void;
  showPopover(): void;
  hidePopover(): void;
  matches(selector: string): boolean;
  addEventListener(type: "focusout", listener: (event: { relatedTarget: unknown }) => void): void;
  removeEventListener(
    type: "focusout",
    listener: (event: { relatedTarget: unknown }) => void,
  ): void;
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(type: string, listener: () => void): void;
}

export function isPreviewAnchor(node: unknown): node is PreviewNode {
  return (
    Platform.OS === "web" &&
    typeof node === "object" &&
    node !== null &&
    "showPopover" in node &&
    typeof node.showPopover === "function" &&
    "getBoundingClientRect" in node &&
    typeof node.getBoundingClientRect === "function"
  );
}

export function showHoverPreview(
  node: unknown,
  anchor: unknown,
  { close, approachPanel, holdEditing, enterPanel }: PreviewControls,
) {
  if (!isPreviewAnchor(node) || !isPreviewAnchor(anchor)) return;
  if (!anchor.isConnected || !node.isConnected) {
    close();
    return;
  }
  const viewport = node.ownerDocument.defaultView;
  const inset = 8;
  let row = anchor.getBoundingClientRect();
  let panel = node.getBoundingClientRect();
  let openRight = true;
  let origin = { x: (row.left + row.right) / 2, y: (row.top + row.bottom) / 2 };
  let distanceToPanel = Infinity;
  let composing = false;
  let dragging = false;
  const position = () => {
    row = anchor.getBoundingClientRect();
    if (
      !anchor.isConnected ||
      row.right <= 0 ||
      row.left >= viewport.innerWidth ||
      row.bottom <= 0 ||
      row.top >= viewport.innerHeight
    ) {
      close();
      return;
    }
    const rightSpace = viewport.innerWidth - row.right - inset;
    const leftSpace = row.left - inset;
    openRight = rightSpace >= 320 || rightSpace >= leftSpace;
    const width = Math.min(372, Math.max(1, openRight ? rightSpace : leftSpace));
    node.style.width = width + "px";
    node.style.maxHeight = Math.min(maximumPreviewHeight, Math.max(1, viewport.innerHeight - 2 * inset)) + "px";
    node.style.left = (openRight ? row.right : row.left - width) + "px";
    const lowestTop = viewport.innerHeight - inset - node.getBoundingClientRect().height;
    node.style.top = Math.max(inset, Math.min(row.top, lowestTop)) + "px";
    panel = node.getBoundingClientRect();
  };
  const onPointerMove = (event: MousePosition) => {
    if (event.pointerType === "touch") return;
    const { clientX: x, clientY: y } = event;
    if (x >= row.left && x <= row.right && y >= row.top && y <= row.bottom) {
      origin = { x, y };
      distanceToPanel = Infinity;
      return;
    }
    const edge = openRight ? panel.left : panel.right;
    const span = edge - origin.x;
    if (span === 0) return;
    const progress = (x - origin.x) / span;
    if (progress < 0 || progress > 1) return;
    const top = origin.y + progress * (panel.top - origin.y) - 8;
    const bottom = origin.y + progress * (panel.bottom - origin.y) + 8;
    const distance = Math.abs(edge - x);
    if (y >= top && y <= bottom && distance <= distanceToPanel - 2) {
      distanceToPanel = distance;
      approachPanel();
    }
  };
  const startComposition = () => {
    composing = true;
    holdEditing(true);
  };
  const endComposition = () => {
    composing = false;
    holdEditing(dragging);
  };
  const startDrag = () => {
    dragging = true;
    holdEditing(true);
  };
  const endDrag = () => {
    dragging = false;
    holdEditing(composing);
  };
  const focusOut = (event: { relatedTarget: unknown }) => {
    if (
      event.relatedTarget &&
      !node.contains(event.relatedTarget) &&
      !anchor.contains(event.relatedTarget)
    )
      close();
  };
  const onToggle = () => {
    if (!node.matches(":popover-open")) close();
  };

  node.setAttribute("popover", "auto");
  node.style.position = "fixed";
  node.style.inset = "auto";
  node.style.margin = "0";
  node.showPopover();
  position();
  const resize = new viewport.ResizeObserver(position);
  resize.observe(anchor);
  resize.observe(node);
  viewport.addEventListener("pointermove", onPointerMove);
  viewport.addEventListener("resize", position);
  viewport.addEventListener("scroll", position, true);
  viewport.addEventListener("blur", close);
  node.addEventListener("toggle", onToggle);
  node.addEventListener("compositionstart", startComposition);
  node.addEventListener("compositionend", endComposition);
  node.addEventListener("pointerdown", startDrag);
  viewport.addEventListener("pointerup", endDrag, true);
  viewport.addEventListener("pointercancel", endDrag, true);
  node.addEventListener("keydown", approachPanel);
  node.addEventListener("focusin", enterPanel);
  node.addEventListener("focusout", focusOut);
  return () => {
    resize.disconnect();
    viewport.removeEventListener("pointermove", onPointerMove);
    viewport.removeEventListener("resize", position);
    viewport.removeEventListener("scroll", position, true);
    viewport.removeEventListener("blur", close);
    node.removeEventListener("toggle", onToggle);
    node.removeEventListener("compositionstart", startComposition);
    node.removeEventListener("compositionend", endComposition);
    node.removeEventListener("pointerdown", startDrag);
    viewport.removeEventListener("pointerup", endDrag, true);
    viewport.removeEventListener("pointercancel", endDrag, true);
    node.removeEventListener("keydown", approachPanel);
    node.removeEventListener("focusin", enterPanel);
    node.removeEventListener("focusout", focusOut);
    holdEditing(false);
    if (node.matches(":popover-open")) node.hidePopover();
    node.removeAttribute("popover");
  };
}
