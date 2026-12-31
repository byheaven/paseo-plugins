import { Platform, type ViewStyle } from "react-native";
import {
  computeSelectionPillPosition,
  type RectBox,
  type SelectionPillPlacement,
} from "../shared/desktop-annotation-geometry";

export const maximumPreviewHeight = 480;

/** A double press confirms an option, so the browser must not zoom in or select a word instead. */
export const doublePressStyle: ViewStyle | null =
  Platform.OS === "web"
    ? ({ touchAction: "manipulation", userSelect: "none" } as ViewStyle)
    : null;

export const WEB_DRAFT_STORAGE_KEY = "paseo-ask-inbox:drafts:v1";
export const WEB_INBOX_CACHE_STORAGE_KEY = "paseo-ask-inbox:snapshots:v1";
export const WEB_SIDEBAR_PREFS_STORAGE_KEY = "paseo-ask-inbox:sidebar-prefs:v1";
const WEB_DRAFT_ENGINE_STORAGE_KEY = "paseo-ask-inbox:draft-engine:v1";
const WEB_UNSYNCED_ANNOTATIONS_STORAGE_KEY = "paseo-ask-inbox:unsynced-annotations:v1";
const WEB_LEGACY_ANNOTATIONS_STORAGE_KEY = "paseo-ask-inbox:chat-annotations:v1";
const CHAT_ANNOTATION_CHROME_ATTR = "data-ask-inbox-annotation-chrome";
const CHAT_ANNOTATION_BLOCK_ID_ATTR = "data-ask-inbox-block-id";

interface WebStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

interface WebStorageEventLike {
  key?: string | null;
  newValue?: string | null;
}

interface WebDomNodeLike {
  readonly nodeType: number;
  readonly nodeValue?: string | null;
  readonly tagName?: string;
  readonly parentElement: WebDomElementLike | null;
  readonly childNodes: ArrayLike<WebDomNodeLike>;
}

interface WebDomElementLike extends WebDomNodeLike {
  readonly style?: Record<string, string>;
  textContent: string | null;
  contains(node: unknown): boolean;
  closest?(selector: string): WebDomElementLike | null;
  querySelector?(selector: string): WebDomElementLike | null;
  querySelectorAll?(selector: string): ArrayLike<WebDomElementLike>;
  getBoundingClientRect?(): RectBox;
  getAttribute?(name: string): string | null;
  setAttribute?(name: string, value: string): void;
  removeAttribute?(name: string): void;
  remove?(): void;
  addEventListener?(
    type: string,
    listener: (event: WebDomEventLike) => void,
    capture?: boolean,
  ): void;
  removeEventListener?(
    type: string,
    listener: (event: WebDomEventLike) => void,
    capture?: boolean,
  ): void;
}

interface WebDomFragmentLike {
  readonly childNodes: ArrayLike<WebDomNodeLike>;
  querySelector?(selector: string): WebDomElementLike | null;
  querySelectorAll?(selector: string): ArrayLike<WebDomElementLike>;
}

interface WebDomRangeLike {
  readonly startContainer?: WebDomNodeLike;
  readonly startOffset?: number;
  readonly endContainer?: WebDomNodeLike;
  readonly endOffset?: number;
  intersectsNode?(node: unknown): boolean;
  getClientRects?(): ArrayLike<RectBox>;
  getBoundingClientRect?(): RectBox;
  cloneContents(): WebDomFragmentLike;
}

interface WebDomSelectionLike {
  readonly isCollapsed: boolean;
  readonly rangeCount: number;
  readonly anchorNode: WebDomNodeLike | null;
  readonly anchorOffset?: number;
  readonly focusNode: WebDomNodeLike | null;
  readonly focusOffset?: number;
  getRangeAt(index: number): WebDomRangeLike;
  toString(): string;
  removeAllRanges(): void;
}

interface WebDomEventLike {
  readonly type?: string;
  readonly target?: unknown;
  readonly button?: number;
  readonly buttons?: number;
  readonly clientX?: number;
  readonly clientY?: number;
  readonly pointerType?: string;
  readonly key?: string;
  preventDefault(): void;
}

interface WebWindowLike {
  requestAnimationFrame?(callback: () => void): number;
  cancelAnimationFrame?(frame: number): void;
  ResizeObserver?: EmbeddedChatWindow["ResizeObserver"];
  MutationObserver?: new (callback: () => void) => {
    observe(node: unknown, options: { childList: boolean; characterData: boolean; subtree: boolean }): void;
    disconnect(): void;
  };
  readonly innerWidth?: number;
  readonly innerHeight?: number;
  readonly location?: { readonly pathname: string; readonly search: string };
  readonly history?: {
    readonly state: unknown;
    pushState(state: unknown, unused: string, url: string): void;
    replaceState(state: unknown, unused: string, url: string): void;
  };
  readonly PopStateEvent?: new (type: string, init: { state: unknown }) => unknown;
  dispatchEvent?(event: unknown): boolean;
  localStorage?: WebStorageLike;
  matchMedia?: (query: string) => { matches: boolean };
  document?: {
    visibilityState?: string;
    activeElement?: unknown;
    getSelection?: () => WebDomSelectionLike | null;
    addEventListener?: (
      type: string,
      listener: (event: WebDomEventLike) => void,
      capture?: boolean,
    ) => void;
    removeEventListener?: (
      type: string,
      listener: (event: WebDomEventLike) => void,
      capture?: boolean,
    ) => void;
  };
  addEventListener?: (
    type: string,
    listener: (event: WebStorageEventLike & WebDomEventLike) => void,
    capture?: boolean,
  ) => void;
  removeEventListener?: (
    type: string,
    listener: (event: WebStorageEventLike & WebDomEventLike) => void,
    capture?: boolean,
  ) => void;
}

function getWebWindow(): WebWindowLike | null {
  if (Platform.OS !== "web") return null;
  const g = globalThis as { window?: WebWindowLike };
  return g.window ?? null;
}

function getWebStorage(): WebStorageLike | null {
  const win = getWebWindow();
  if (!win) return null;
  try {
    return win.localStorage ?? null;
  } catch {
    return null;
  }
}

function readWebStorageKey(storageKey: string): string | null {
  const storage = getWebStorage();
  if (!storage) return null;
  try {
    return storage.getItem(storageKey);
  } catch {
    return null;
  }
}

function writeWebStorageKey(storageKey: string, serialized: string): void {
  const storage = getWebStorage();
  if (!storage) return;
  try {
    storage.setItem(storageKey, serialized);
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

export const webDraftEngineStorage = {
  read: () => readWebStorageKey(WEB_DRAFT_ENGINE_STORAGE_KEY),
  write: (raw: string) => writeWebStorageKey(WEB_DRAFT_ENGINE_STORAGE_KEY, raw),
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

/** Opens `node` beside `anchor` in the top layer until it is dismissed. Hovering away keeps it. */
export function showAnchoredPanel(
  node: unknown,
  anchor: unknown,
  close: () => void,
): (() => void) | undefined {
  if (!isPreviewAnchor(node) || !isPreviewAnchor(anchor)) return;
  const viewport = node.ownerDocument.defaultView;
  const inset = 8;
  const gap = 6;
  const position = () => {
    if (!anchor.isConnected) return;
    const row = anchor.getBoundingClientRect();
    node.style.maxHeight = Math.min(440, Math.max(1, viewport.innerHeight - 2 * inset)) + "px";
    const panel = node.getBoundingClientRect();
    const width = panel.right - panel.left;
    const right = row.right + gap;
    const left =
      right + width <= viewport.innerWidth - inset ? right : Math.max(inset, row.left - gap - width);
    const lowestTop = viewport.innerHeight - inset - panel.height;
    node.style.left = left + "px";
    node.style.top = Math.max(inset, Math.min(row.top, lowestTop)) + "px";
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
  viewport.addEventListener("resize", position);
  viewport.addEventListener("scroll", position, true);
  node.addEventListener("toggle", onToggle);
  return () => {
    resize.disconnect();
    viewport.removeEventListener("resize", position);
    viewport.removeEventListener("scroll", position, true);
    node.removeEventListener("toggle", onToggle);
    if (node.matches(":popover-open")) node.hidePopover();
    node.removeAttribute("popover");
  };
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
    // A stream may remove the row before the send receipt. The selection owns closing or moving.
    if (!anchor.isConnected) return;
    row = anchor.getBoundingClientRect();
    if (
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

function writeOrRemoveWebStorageKey(key: string, serialized: string | null): boolean {
  const storage = getWebStorage();
  if (!storage) return false;
  try {
    if (serialized === null) storage.removeItem(key);
    else storage.setItem(key, serialized);
    return true;
  } catch {
    return false;
  }
}

export const webChatAnnotationStorageAdapter = {
  readUnsynced: () => readWebStorageKey(WEB_UNSYNCED_ANNOTATIONS_STORAGE_KEY),
  writeUnsynced: (serialized: string | null) =>
    writeOrRemoveWebStorageKey(WEB_UNSYNCED_ANNOTATIONS_STORAGE_KEY, serialized),
  readLegacyDrafts: () => readWebStorageKey(WEB_LEGACY_ANNOTATIONS_STORAGE_KEY),
  writeLegacyDrafts: (serialized: string | null) =>
    writeOrRemoveWebStorageKey(WEB_LEGACY_ANNOTATIONS_STORAGE_KEY, serialized),
  subscribeUnsynced: (onChange: () => void) =>
    registerWebStorageLifecycleListeners(WEB_UNSYNCED_ANNOTATIONS_STORAGE_KEY, {
      onFlush: () => {},
      onStorageChange: () => onChange(),
    }),
};

export function isTouchPointerWeb(): boolean {
  const win = getWebWindow();
  if (!win?.matchMedia) return false;
  try {
    return win.matchMedia("(pointer: coarse)").matches;
  } catch {
    return false;
  }
}

export function hasDesktopFinePointer(): boolean {
  const win = getWebWindow();
  if (!win?.matchMedia) return false;
  try {
    return win.matchMedia("(hover: hover) and (pointer: fine)").matches;
  } catch {
    return false;
  }
}

export function isMacDesktopWeb(): boolean {
  if (Platform.OS !== "web") return false;
  const nav = (globalThis as { navigator?: { platform?: string; userAgent?: string } }).navigator;
  const label = `${nav?.platform ?? ""} ${nav?.userAgent ?? ""}`;
  return /mac|iphone|ipad|ipod/i.test(label);
}

interface ChatScroller extends WebDomElementLike {
  scrollTop: number;
  readonly scrollHeight: number;
  readonly clientHeight: number;
  readonly firstElementChild?: WebDomElementLike | null;
}

/** Paseo follows the end of the transcript on both new rows and late height changes. */
export function keepAnnotationInView(node: unknown, mode: "selection" | "editor"): () => void {
  const win = getWebWindow();
  const el = asDomElement(node);
  const scroller = el?.closest?.('[data-testid="agent-chat-scroll"]') as ChatScroller | null;
  if (!win?.document || !el || !scroller) return () => {};

  const doc = win.document;
  let anchor: number | null = null;
  const remember = () => {
    anchor ??= scroller.scrollTop;
  };
  const release = () => {
    anchor = null;
  };
  const restore = () => {
    if (anchor === null || scroller.scrollTop <= anchor + 1) return;
    if (mode === "editor" && !el.contains(doc.activeElement)) return;
    if (scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop <= 1) {
      scroller.scrollTop = anchor;
    }
  };

  remember();
  // The host follows new rows both during layout and again on the next animation frame.
  let frame: number | undefined;
  const onLayout = () => {
    if (anchor === null) return;
    restore();
    if (frame !== undefined) win.cancelAnimationFrame?.(frame);
    frame = win.requestAnimationFrame?.(restore);
  };
  const changes = win.MutationObserver && new win.MutationObserver(onLayout);
  changes?.observe(scroller, { childList: true, characterData: true, subtree: true });
  const sizes = win.ResizeObserver && new win.ResizeObserver(onLayout);
  sizes?.observe(scroller);
  if (scroller.firstElementChild) sizes?.observe(scroller.firstElementChild);
  scroller.addEventListener?.("scroll", restore);
  // Yield to intentional scrolling until the user returns to the editor.
  const gestures = ["wheel", "touchmove", "pointerdown"];
  const onGesture = (event: WebDomEventLike) => {
    if (event.type === "pointerdown" && mode === "editor" && el.contains(event.target)) {
      remember();
    } else {
      release();
    }
  };
  for (const type of gestures) scroller.addEventListener?.(type, onGesture, true);
  el.addEventListener?.("focusin", remember);
  el.addEventListener?.("focusout", release);
  el.addEventListener?.("input", remember);
  return () => {
    if (frame !== undefined) win.cancelAnimationFrame?.(frame);
    changes?.disconnect();
    sizes?.disconnect();
    scroller.removeEventListener?.("scroll", restore);
    for (const type of gestures) scroller.removeEventListener?.(type, onGesture, true);
    el.removeEventListener?.("focusin", remember);
    el.removeEventListener?.("focusout", release);
    el.removeEventListener?.("input", remember);
  };
}

/**
 * Guards against Chinese/Japanese/Korean IME Enter confirmations on desktop web, including
 * Safari/WebKit where `compositionend` fires immediately before the confirming `keydown(Enter)`.
 */
export function attachWebCompositionGuard(containerNode: unknown): {
  readonly isComposing: () => boolean;
  readonly detach: () => void;
} {
  if (Platform.OS !== "web") {
    return { isComposing: () => false, detach: () => {} };
  }
  const el = asDomElement(containerNode);
  if (!el?.addEventListener || !el.removeEventListener) {
    return { isComposing: () => false, detach: () => {} };
  }
  let composing = false;
  let lastEndMs = 0;
  const onStart = () => {
    composing = true;
  };
  const onEnd = () => {
    composing = false;
    lastEndMs = Date.now();
  };
  el.addEventListener("compositionstart", onStart, true);
  el.addEventListener("compositionend", onEnd, true);
  return {
    isComposing: () => composing || Date.now() - lastEndMs < 60,
    detach: () => {
      el.removeEventListener?.("compositionstart", onStart, true);
      el.removeEventListener?.("compositionend", onEnd, true);
    },
  };
}

export function markAnnotatableBlockElement(node: unknown, blockId: string): void {
  if (Platform.OS !== "web") return;
  const el = asDomElement(node);
  el?.setAttribute?.(CHAT_ANNOTATION_BLOCK_ID_ATTR, blockId);
}

export function readElementRect(node: unknown): RectBox | null {
  if (Platform.OS !== "web") return null;
  const el = asDomElement(node);
  if (!el?.getBoundingClientRect) return null;
  try {
    const r = el.getBoundingClientRect();
    return {
      left: r.left,
      right: r.right,
      top: r.top,
      bottom: r.bottom,
      width: r.width,
      height: r.height,
    };
  } catch {
    return null;
  }
}

export function applyRowFollowTop(node: unknown, topPx: number, animate: boolean): void {
  if (Platform.OS !== "web") return;
  const el = asDomElement(node);
  if (!el?.style) return;
  el.style.transition = animate ? "top 90ms ease-out" : "none";
  el.style.top = `${topPx}px`;
}

export function subscribeGlobalPointerMove(
  listener: (point: { readonly x: number; readonly y: number; readonly pointerType: string }) => void,
): () => void {
  const win = getWebWindow();
  if (!win?.addEventListener || !win.removeEventListener) return () => {};
  const onMove = (event: WebStorageEventLike & WebDomEventLike) => {
    if (typeof event.clientX !== "number" || typeof event.clientY !== "number") return;
    listener({
      x: event.clientX,
      y: event.clientY,
      pointerType: event.pointerType ?? "mouse",
    });
  };
  win.addEventListener("pointermove", onMove, true);
  return () => {
    win.removeEventListener?.("pointermove", onMove, true);
  };
}

export interface WebSelectionPillState extends SelectionPillPlacement {
  readonly blockId: string;
  readonly text: string;
}

function findBlockIdForSelection(
  messageEl: WebDomElementLike,
  range: WebDomRangeLike,
  selection: WebDomSelectionLike,
): string | null {
  const candidates = [
    range.endContainer,
    selection.focusNode,
    range.startContainer,
    selection.anchorNode,
  ];
  for (const node of candidates) {
    const blockEl = asDomElement(node)?.closest?.(`[${CHAT_ANNOTATION_BLOCK_ID_ATTR}]`) ?? null;
    if (blockEl && messageEl.contains(blockEl)) {
      const id = blockEl.getAttribute?.(CHAT_ANNOTATION_BLOCK_ID_ATTR);
      if (id) return id;
    }
  }
  if (typeof range.intersectsNode === "function" && messageEl.querySelectorAll) {
    const blocks = Array.from(messageEl.querySelectorAll(`[${CHAT_ANNOTATION_BLOCK_ID_ATTR}]`));
    for (let i = blocks.length - 1; i >= 0; i -= 1) {
      const candidate = blocks[i]!;
      if (range.intersectsNode(candidate)) {
        const id = candidate.getAttribute?.(CHAT_ANNOTATION_BLOCK_ID_ATTR);
        if (id) return id;
      }
    }
  }
  return null;
}

function readViewportRect(messageEl: WebDomElementLike, win: WebWindowLike): RectBox | null {
  const scroller = messageEl.closest?.('[data-testid="agent-chat-scroll"]') ?? null;
  if (scroller?.getBoundingClientRect) {
    const r = scroller.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) {
      return {
        left: r.left,
        right: r.right,
        top: r.top,
        bottom: r.bottom,
        width: r.width,
        height: r.height,
      };
    }
  }
  if (typeof win.innerWidth === "number" && typeof win.innerHeight === "number") {
    return {
      left: 0,
      top: 0,
      right: win.innerWidth,
      bottom: win.innerHeight,
      width: win.innerWidth,
      height: win.innerHeight,
    };
  }
  return null;
}

function isSelectionBackward(selection: WebDomSelectionLike, range: WebDomRangeLike): boolean {
  if (!selection.focusNode || !range.startContainer) return false;
  if (
    selection.anchorNode === range.startContainer &&
    selection.anchorOffset === range.startOffset
  ) {
    return false;
  }
  return (
    selection.focusNode === range.startContainer &&
    selection.focusOffset === range.startOffset
  );
}

/**
 * Tracks completed desktop text selections within one annotatable message and computes a
 * non-obscuring floating pill position without stealing focus or native copy/context actions.
 */
export function subscribeWebSelectionPill(
  messageNode: unknown,
  onChange: (pill: WebSelectionPillState | null) => void,
): () => void {
  const win = getWebWindow();
  const doc = win?.document;
  const messageEl = asDomElement(messageNode);
  if (
    !win ||
    !doc?.getSelection ||
    !doc.addEventListener ||
    !doc.removeEventListener ||
    !messageEl?.getBoundingClientRect
  ) {
    return () => {};
  }

  let mouseDown = false;
  let dismissed = false;
  let lastKey = "";
  let settleTimer: ReturnType<typeof setTimeout> | null = null;

  const emit = (next: WebSelectionPillState | null) => {
    const key = next
      ? `${next.blockId}:${next.top}:${next.left}:${next.placement}:${next.text.length}`
      : "";
    if (key === lastKey) return;
    lastKey = key;
    onChange(next);
  };

  const evaluate = () => {
    if (mouseDown || dismissed || isTouchPointerWeb() || isWebPointerDragging()) {
      emit(null);
      return;
    }
    const selection = doc.getSelection?.();
    if (!selection || selection.isCollapsed || selection.rangeCount === 0) {
      emit(null);
      return;
    }
    const raw = selection.toString().trim();
    if (!raw) {
      emit(null);
      return;
    }
    if (
      isEditableElement(selection.anchorNode) ||
      isEditableElement(selection.focusNode) ||
      isInsideAnnotationChrome(selection.anchorNode) ||
      isInsideAnnotationChrome(selection.focusNode)
    ) {
      emit(null);
      return;
    }
    if (!messageEl.contains(selection.anchorNode) || !messageEl.contains(selection.focusNode)) {
      emit(null);
      return;
    }
    let range: WebDomRangeLike;
    try {
      range = selection.getRangeAt(0);
    } catch {
      emit(null);
      return;
    }
    const blockId = findBlockIdForSelection(messageEl, range, selection);
    if (!blockId) {
      emit(null);
      return;
    }
    const rawRects = range.getClientRects ? Array.from(range.getClientRects()) : [];
    const fallbackRect = range.getBoundingClientRect?.();
    const selectionRects: RectBox[] = (rawRects.length > 0 ? rawRects : fallbackRect ? [fallbackRect] : [])
      .filter((r) => r.width > 0 && r.height > 0)
      .map((r) => ({
        left: r.left,
        right: r.right,
        top: r.top,
        bottom: r.bottom,
        width: r.width,
        height: r.height,
      }));
    const messageRect = readElementRect(messageEl);
    const viewportRect = readViewportRect(messageEl, win);
    if (!messageRect || !viewportRect || selectionRects.length === 0) {
      emit(null);
      return;
    }
    const placed = computeSelectionPillPosition({
      selectionRects,
      messageRect,
      viewportRect,
      isBackwardSelection: isSelectionBackward(selection, range),
    });
    if (!placed) {
      emit(null);
      return;
    }
    const extracted = extractSelectionText(selection, range, raw).trim();
    if (!extracted) {
      emit(null);
      return;
    }
    emit({ ...placed, blockId, text: extracted });
  };

  const scheduleEvaluate = () => {
    if (settleTimer !== null) clearTimeout(settleTimer);
    settleTimer = setTimeout(() => {
      settleTimer = null;
      evaluate();
    }, 0);
  };

  const onMouseDown = (event: WebDomEventLike) => {
    if (isInsideAnnotationChrome(event.target)) return;
    mouseDown = true;
    dismissed = false;
    emit(null);
  };
  const onMouseUp = (event: WebDomEventLike) => {
    if (isInsideAnnotationChrome(event.target)) return;
    mouseDown = false;
    scheduleEvaluate();
  };
  const onSelectionChange = () => {
    dismissed = false;
    if (mouseDown) {
      emit(null);
      return;
    }
    scheduleEvaluate();
  };
  const onKeyUp = (event: WebDomEventLike) => {
    if (event.key === "Escape") {
      dismissed = true;
      emit(null);
      return;
    }
    dismissed = false;
    scheduleEvaluate();
  };
  const onViewportShift = () => {
    if (mouseDown || dismissed) return;
    // The capture listener runs before the transcript restores the reader's scroll position.
    if (lastKey) scheduleEvaluate();
    else evaluate();
  };
  const onPointerReset = () => {
    mouseDown = false;
  };

  doc.addEventListener("mousedown", onMouseDown, true);
  doc.addEventListener("mouseup", onMouseUp, true);
  doc.addEventListener("pointercancel", onPointerReset, true);
  doc.addEventListener("selectionchange", onSelectionChange);
  doc.addEventListener("keyup", onKeyUp, true);
  win.addEventListener?.("blur", onPointerReset);
  win.addEventListener?.("resize", onViewportShift);
  win.addEventListener?.("scroll", onViewportShift, true);

  return () => {
    if (settleTimer !== null) clearTimeout(settleTimer);
    doc.removeEventListener?.("mousedown", onMouseDown, true);
    doc.removeEventListener?.("mouseup", onMouseUp, true);
    doc.removeEventListener?.("pointercancel", onPointerReset, true);
    doc.removeEventListener?.("selectionchange", onSelectionChange);
    doc.removeEventListener?.("keyup", onKeyUp, true);
    win.removeEventListener?.("blur", onPointerReset);
    win.removeEventListener?.("resize", onViewportShift);
    win.removeEventListener?.("scroll", onViewportShift, true);
  };
}

function asDomElement(node: unknown): WebDomElementLike | null {
  if (!node || typeof node !== "object") return null;
  const candidate = node as Partial<WebDomNodeLike & WebDomElementLike>;
  if (candidate.nodeType === 1 && typeof candidate.contains === "function") {
    return candidate as WebDomElementLike;
  }
  if (candidate.parentElement && typeof candidate.parentElement.contains === "function") {
    return candidate.parentElement;
  }
  return null;
}

function isEditableElement(node: unknown): boolean {
  const el = asDomElement(node);
  if (!el?.tagName) return false;
  if (/^(INPUT|TEXTAREA|SELECT)$/i.test(el.tagName)) return true;
  return (
    el.closest?.('[contenteditable=""], [contenteditable="true"]') !== null &&
    el.closest?.('[contenteditable=""], [contenteditable="true"]') !== undefined
  );
}

export function isInsideAnnotationChrome(node: unknown): boolean {
  const el = asDomElement(node);
  if (!el?.closest) return false;
  return el.closest(`[${CHAT_ANNOTATION_CHROME_ATTR}="true"]`) !== null;
}

export function isWebLinkTarget(target: unknown): boolean {
  return Platform.OS === "web" && Boolean(asDomElement(target)?.closest?.('a, [role="link"]'));
}

export function markAnnotationChromeElement(node: unknown): void {
  if (Platform.OS !== "web") return;
  const el = asDomElement(node);
  if (!el) return;
  el.setAttribute?.(CHAT_ANNOTATION_CHROME_ATTR, "true");
  if (el.style) {
    el.style.userSelect = "none";
    el.style.webkitUserSelect = "none";
  }
  const fields = el.querySelectorAll?.("textarea, input");
  if (fields) {
    for (const field of Array.from(fields)) {
      if (field.style) {
        field.style.userSelect = "text";
        field.style.webkitUserSelect = "text";
        field.style.outline = "none";
        field.style.outlineStyle = "none";
        field.style.boxShadow = "none";
      }
    }
  }
}

export function attachPreserveSelectionMouseDown(node: unknown): () => void {
  if (Platform.OS !== "web") return () => {};
  const el = asDomElement(node);
  if (!el?.addEventListener || !el.removeEventListener) return () => {};
  markAnnotationChromeElement(el);
  const onMouseDown = (event: WebDomEventLike) => {
    event.preventDefault();
  };
  el.addEventListener("mousedown", onMouseDown);
  return () => {
    el.removeEventListener?.("mousedown", onMouseDown);
  };
}

function wrapInlineCode(code: string): string {
  if (!code) return "";
  let maxTicks = 0;
  for (const match of code.matchAll(/`+/g)) {
    if (match[0].length > maxTicks) maxTicks = match[0].length;
  }
  const fence = "`".repeat(maxTicks + 1);
  const pad = code.startsWith("`") || code.endsWith("`") ? " " : "";
  return `${fence}${pad}${code}${pad}${fence}`;
}

export function wrapFencedCode(code: string, language?: string): string {
  let maxTicks = 2;
  for (const match of code.matchAll(/`+/g)) {
    if (match[0].length > maxTicks) maxTicks = match[0].length;
  }
  const fence = "`".repeat(maxTicks + 1);
  return `${fence}${language ?? ""}\n${code}\n${fence}`;
}

function codeLanguageOf(el: WebDomElementLike | null): string | undefined {
  if (!el?.getAttribute) return undefined;
  const paseoLang = el.getAttribute("data-paseo-markdown-language")?.trim();
  if (paseoLang) return paseoLang;
  const dataLang = el.getAttribute("data-language")?.trim();
  if (dataLang) return dataLang;
  const cls = el.getAttribute("class") ?? "";
  const match = /(?:^|\s)(?:language|lang)-([a-zA-Z0-9_+#.-]+)/.exec(cls);
  return match?.[1];
}

function serializeSelectionFragment(root: { readonly childNodes: ArrayLike<WebDomNodeLike> }): string {
  let out = "";
  const children = Array.from(root.childNodes);
  for (const node of children) {
    if (node.nodeType === 3) {
      out += node.nodeValue ?? "";
      continue;
    }
    if (node.nodeType !== 1) continue;
    const el = node as WebDomElementLike;
    if (
      el.getAttribute?.(CHAT_ANNOTATION_CHROME_ATTR) === "true" ||
      el.getAttribute?.("aria-hidden") === "true" ||
      el.getAttribute?.("role") === "button"
    ) {
      continue;
    }
    const tag = el.tagName?.toUpperCase() ?? "";
    if (tag === "BR") {
      out += "\n";
    } else if (tag === "PRE") {
      const codeEl = el.querySelector?.("code") ?? el;
      const body = (codeEl.textContent ?? "").replace(/^\n+|\n+$/g, "");
      if (body) out += `\n\n${wrapFencedCode(body, codeLanguageOf(codeEl))}\n\n`;
    } else if (tag === "CODE") {
      const body = el.textContent ?? "";
      out += body.includes("\n")
        ? wrapFencedCode(body.replace(/^\n+|\n+$/g, ""), codeLanguageOf(el))
        : wrapInlineCode(body);
    } else {
      const inner = serializeSelectionFragment(el);
      if (/^(P|DIV|LI|BLOCKQUOTE|H[1-6]|TR)$/.test(tag)) {
        if (out && !out.endsWith("\n")) out += "\n";
        out += inner;
        if (inner && !inner.endsWith("\n")) out += "\n";
      } else {
        out += inner;
      }
    }
  }
  return out.replace(/\n{3,}/g, "\n\n");
}

function extractSelectionText(
  selection: WebDomSelectionLike,
  range: WebDomRangeLike,
  fallback: string,
): string {
  const anchorEl = asDomElement(selection.anchorNode);
  const focusEl = asDomElement(selection.focusNode);
  const anchorPre = anchorEl?.closest?.('pre, [data-paseo-markdown-tag="pre"]') ?? null;
  const focusPre = focusEl?.closest?.('pre, [data-paseo-markdown-tag="pre"]') ?? null;
  if (anchorPre && anchorPre === focusPre) {
    const codeEl = anchorPre.querySelector?.('code, [data-paseo-markdown-tag="code"]') ?? anchorPre;
    const body = selection.toString().replace(/^\n+|\n+$/g, "");
    if (body) return wrapFencedCode(body, codeLanguageOf(anchorPre) ?? codeLanguageOf(codeEl));
  }
  const anchorCode = anchorEl?.closest?.('code, [data-paseo-markdown-tag="code"]') ?? null;
  const focusCode = focusEl?.closest?.('code, [data-paseo-markdown-tag="code"]') ?? null;
  if (anchorCode && anchorCode === focusCode && !anchorPre && !fallback.includes("\n")) {
    return wrapInlineCode(fallback);
  }
  try {
    const fragment = range.cloneContents();
    if (
      fragment.querySelector?.(
        `code, pre, [${CHAT_ANNOTATION_CHROME_ATTR}="true"], [aria-hidden="true"], [role="button"]`,
      )
    ) {
      const serialized = serializeSelectionFragment(fragment).trim();
      if (serialized) return serialized;
    }
  } catch {
  }
  return fallback;
}

export function readWebSelectionForBlock(
  blockNode: unknown,
  messageNode: unknown,
): string | null {
  const win = getWebWindow();
  const selection = win?.document?.getSelection?.();
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return null;

  const raw = selection.toString().trim();
  if (!raw) return null;

  if (
    isEditableElement(selection.anchorNode) ||
    isEditableElement(selection.focusNode) ||
    isInsideAnnotationChrome(selection.anchorNode) ||
    isInsideAnnotationChrome(selection.focusNode)
  ) {
    return null;
  }

  const blockEl = asDomElement(blockNode);
  const messageEl = asDomElement(messageNode);
  let range: WebDomRangeLike;
  try {
    range = selection.getRangeAt(0);
  } catch {
    return null;
  }

  const touchesBlock =
    blockEl !== null &&
    (blockEl.contains(selection.anchorNode) ||
      blockEl.contains(selection.focusNode) ||
      (typeof range.intersectsNode === "function" && range.intersectsNode(blockEl)));

  const withinMessage =
    messageEl !== null &&
    messageEl.contains(selection.anchorNode) &&
    messageEl.contains(selection.focusNode);

  if (!touchesBlock && !withinMessage) return null;

  const extracted = extractSelectionText(selection, range, raw).trim();
  return extracted || null;
}

export function clearWebSelection(): void {
  const win = getWebWindow();
  if (!win?.document?.getSelection) return;
  if (isEditableElement(win.document.activeElement)) return;
  try {
    win.document.getSelection()?.removeAllRanges();
  } catch {
  }
}

interface MeasurableDomElement {
  getBoundingClientRect?: () => { left: number; right: number; width: number };
  parentElement?: MeasurableDomElement | null;
  closest?: (selector: string) => MeasurableDomElement | null;
}

export function measureHorizontalGutters(node: unknown): { left: number; right: number } {
  if (Platform.OS !== "web" || !node || typeof node !== "object") {
    return { left: 0, right: 0 };
  }
  const el = node as MeasurableDomElement;
  if (typeof el.getBoundingClientRect !== "function") {
    return { left: 0, right: 0 };
  }
  try {
    const rect = el.getBoundingClientRect();
    const scroller = el.closest?.('[data-testid="agent-chat-scroll"]') ?? null;
    if (scroller && typeof scroller.getBoundingClientRect === "function") {
      const scRect = scroller.getBoundingClientRect();
      return {
        left: Math.max(0, rect.left - scRect.left),
        right: Math.max(0, scRect.right - rect.right),
      };
    }
    const win = getWebWindow() as (WebWindowLike & { innerWidth?: number }) | null;
    if (typeof win?.innerWidth === "number") {
      return {
        left: Math.max(0, rect.left),
        right: Math.max(0, win.innerWidth - rect.right),
      };
    }
  } catch {
  }
  return { left: 0, right: 0 };
}

interface DragTrackerState {
  dragging: boolean;
  mouseDown: boolean;
  startX: number;
  startY: number;
  listeners: Set<(dragging: boolean) => void>;
  detach: (() => void) | null;
}

const DRAG_TRACKER_KEY = Symbol.for("paseo-ask-inbox.web-drag-tracker.v1");

function getDragTracker(): DragTrackerState {
  const g = globalThis as typeof globalThis & { [DRAG_TRACKER_KEY]?: DragTrackerState };
  if (!g[DRAG_TRACKER_KEY]) {
    g[DRAG_TRACKER_KEY] = {
      dragging: false,
      mouseDown: false,
      startX: 0,
      startY: 0,
      listeners: new Set(),
      detach: null,
    };
  }
  return g[DRAG_TRACKER_KEY]!;
}

function setDragState(tracker: DragTrackerState, next: boolean): void {
  if (tracker.dragging === next) return;
  tracker.dragging = next;
  for (const listener of tracker.listeners) {
    listener(next);
  }
}

export function isWebPointerDragging(): boolean {
  if (Platform.OS !== "web") return false;
  return getDragTracker().dragging;
}

export function subscribeWebPointerDrag(listener: (dragging: boolean) => void): () => void {
  const win = getWebWindow();
  const doc = win?.document;
  if (!win || !doc?.addEventListener || !doc.removeEventListener) {
    return () => {};
  }
  const tracker = getDragTracker();
  tracker.listeners.add(listener);

  if (!tracker.detach) {
    const onMouseDown = (event: WebDomEventLike) => {
      if (event.button !== 0) return;
      if (isInsideAnnotationChrome(event.target) || isEditableElement(event.target)) return;
      tracker.mouseDown = true;
      tracker.startX = event.clientX ?? 0;
      tracker.startY = event.clientY ?? 0;
    };
    const onMouseMove = (event: WebDomEventLike) => {
      if (!tracker.mouseDown) return;
      if (event.buttons !== undefined && (event.buttons & 1) === 0) {
        tracker.mouseDown = false;
        setDragState(tracker, false);
        return;
      }
      const dx = Math.abs((event.clientX ?? 0) - tracker.startX);
      const dy = Math.abs((event.clientY ?? 0) - tracker.startY);
      if (dx >= 4 || dy >= 4) {
        setDragState(tracker, true);
      }
    };
    const onEnd = () => {
      tracker.mouseDown = false;
      setDragState(tracker, false);
    };

    doc.addEventListener("mousedown", onMouseDown, true);
    doc.addEventListener("mousemove", onMouseMove, true);
    doc.addEventListener("mouseup", onEnd, true);
    doc.addEventListener("pointercancel", onEnd, true);
    win.addEventListener?.("blur", onEnd);

    tracker.detach = () => {
      doc.removeEventListener?.("mousedown", onMouseDown, true);
      doc.removeEventListener?.("mousemove", onMouseMove, true);
      doc.removeEventListener?.("mouseup", onEnd, true);
      doc.removeEventListener?.("pointercancel", onEnd, true);
      win.removeEventListener?.("blur", onEnd);
      tracker.mouseDown = false;
      tracker.dragging = false;
    };
  }

  return () => {
    tracker.listeners.delete(listener);
    if (tracker.listeners.size === 0 && tracker.detach) {
      tracker.detach();
      tracker.detach = null;
    }
  };
}

const ANNOTATION_BAR_VISIBLE_ATTR = "data-ask-inbox-annotation-bar";
const EMBEDDED_CHAT_STYLE_ID = "ask-inbox-embedded-chat-style";

/** Dedicated height reserved below the embedded transcript so the bar never covers text or buttons. */
export const EMBEDDED_ANNOTATION_BAR_HEIGHT_PX = 44;
/** Left inset where an archived session shows no composer to line up with. */
const FALLBACK_BAR_INSET_PX = 16;

interface EmbeddedChatElement extends WebDomElementLike {
  hasAttribute?(name: string): boolean;
  getBoundingClientRect(): RectBox;
}

interface EmbeddedChatWindow {
  ResizeObserver?: new (callback: () => void) => {
    observe(node: unknown): void;
    disconnect(): void;
  };
  document?: {
    getElementById(id: string): unknown;
    createElement(tag: string): { id: string; textContent: string | null };
    head: { appendChild(node: unknown): void };
  };
}

export interface EmbeddedChatAnchor {
  /** Distances from the pane's own edges to the composer's left and top edges. */
  readonly left: number;
  readonly bottom: number;
  /** Width of the composer the bar lines up with. */
  readonly width: number;
}

function ensureEmbeddedChatStyle(doc: NonNullable<EmbeddedChatWindow["document"]>): void {
  if (doc.getElementById(EMBEDDED_CHAT_STYLE_ID)) return;
  const style = doc.createElement("style");
  style.id = EMBEDDED_CHAT_STYLE_ID;
  style.textContent =
    `[${ANNOTATION_BAR_VISIBLE_ATTR}] [data-chat-rail-lane="true"]:has([data-testid="message-input-root"])` +
    `{margin-top:${EMBEDDED_ANNOTATION_BAR_HEIGHT_PX}px !important}` +
    `[${ANNOTATION_BAR_VISIBLE_ATTR}]:not(:has([data-testid="message-input-root"])) [data-testid="agent-chat-scroll"]` +
    `{height:calc(100% - ${EMBEDDED_ANNOTATION_BAR_HEIGHT_PX}px) !important}`;
  doc.head.appendChild(style);
}

/**
 * Paseo's embedded chat gives plugins no slot above its composer. While the bar is visible, the
 * composer dock (queued messages + input) reserves a 44px band directly above itself via
 * `margin-top`, shrinking the transcript and its scroll-to-bottom button cleanly above the bar.
 */
export function observeEmbeddedChatAnchor(
  paneNode: unknown,
  onChange: (anchor: EmbeddedChatAnchor | null) => void,
): () => void {
  const win = getWebWindow() as EmbeddedChatWindow | null;
  const pane = paneNode as EmbeddedChatElement | null;
  const find = (selector: string) =>
    (pane?.querySelector?.(selector) ?? null) as EmbeddedChatElement | null;
  const transcript = find('[data-testid="agent-chat-scroll"]');
  if (!win?.ResizeObserver || !win.document || !pane || !transcript) {
    onChange(null);
    return () => {};
  }
  ensureEmbeddedChatStyle(win.document);
  let observedDock: EmbeddedChatElement | null = null;
  const measure = () => {
    const paneRect = pane.getBoundingClientRect();
    const transcriptRect = transcript.getBoundingClientRect();
    if (paneRect.height === 0 || transcriptRect.height === 0) return;
    const composer = find('[data-testid="message-input-root"]');
    const dock = (composer?.closest?.('[data-chat-rail-lane="true"]') ??
      composer) as EmbeddedChatElement | null;
    if (dock && dock !== observedDock) {
      observedDock = dock;
      observer.observe(dock);
    }
    const composerRect = composer?.getBoundingClientRect();
    const dockRect = dock?.getBoundingClientRect();
    const bottom = dockRect ? Math.max(0, Math.round(paneRect.bottom - dockRect.top)) : 0;
    onChange({
      left: composerRect ? Math.max(0, composerRect.left - paneRect.left) : FALLBACK_BAR_INSET_PX,
      bottom,
      width: composerRect?.width ?? Math.max(0, paneRect.width - 2 * FALLBACK_BAR_INSET_PX),
    });
  };
  const observer = new win.ResizeObserver(measure);
  observer.observe(pane);
  observer.observe(transcript);
  const composerNode = find('[data-testid="message-input-root"]');
  if (composerNode) observer.observe(composerNode);
  measure();
  return () => observer.disconnect();
}

export function setEmbeddedChatBarVisible(paneNode: unknown, visible: boolean): void {
  if (Platform.OS !== "web") return;
  const pane = paneNode as WebDomElementLike | null;
  if (visible) pane?.setAttribute?.(ANNOTATION_BAR_VISIBLE_ATTR, "");
  else pane?.removeAttribute?.(ANNOTATION_BAR_VISIBLE_ATTR);
}

interface FocusableInputElement extends WebDomElementLike {
  value?: string;
  focus?: () => void;
  setSelectionRange?: (start: number, end: number) => void;
}

/** Focuses the textarea/input inside an embedded pane's composer without navigating tabs. */
export function focusEmbeddedComposerInPane(paneNode: unknown): boolean {
  if (Platform.OS !== "web") return false;
  const pane = asDomElement(paneNode);
  const root = pane?.querySelector?.('[data-testid="message-input-root"]') ?? pane;
  const input = root?.querySelector?.("textarea, input") as FocusableInputElement | null;
  if (!input?.focus) return false;
  try {
    input.focus();
    const len = typeof input.value === "string" ? input.value.length : 0;
    input.setSelectionRange?.(len, len);
    return true;
  } catch {
    return false;
  }
}

/** Moves the text caret to the end of the first textarea/input inside a container on web. */
export function placeWebCaretAtEnd(containerNode: unknown): void {
  if (Platform.OS !== "web") return;
  const root = asDomElement(containerNode);
  const input = root?.querySelector?.("textarea, input") as FocusableInputElement | null;
  if (!input?.setSelectionRange) return;
  try {
    const len = typeof input.value === "string" ? input.value.length : 0;
    input.setSelectionRange(len, len);
  } catch {
  }
}

const UTILITY_BUTTON_LABELS = new Set([
  "复制消息",
  "复制回合",
  "分叉消息",
  "查看轮次详情",
  "回合统计",
  "添加附件",
  "开始听写",
  "启用语音模式",
  "停止 agent",
  "取消归档",
  "打开菜单",
  "全选推荐",
  "全选推荐（仅填入预览，不自动发送）",
  "忽略",
  "跳过此题",
  "下一题",
  "发送",
  "详情",
  "收起",
]);

interface DomEventTargetLike {
  closest?: (selector: string) => DomElementButtonLike | null;
}

interface DomElementButtonLike extends WebDomElementLike {
  disabled?: boolean;
  value?: string;
}

interface DomKeyEventLike extends WebDomEventLike {
  key?: string;
  shiftKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  ctrlKey?: boolean;
  isComposing?: boolean;
}

function readComposerTextInRoot(composerRoot: WebDomElementLike | null | undefined): string {
  const input = composerRoot?.querySelector?.("textarea, input") as FocusableInputElement | null;
  return typeof input?.value === "string" ? input.value.trim() : "";
}

function isUtilityButton(btn: DomElementButtonLike): boolean {
  const aria = (btn.getAttribute?.("aria-label") ?? "").trim().toLowerCase();
  const text = (btn.textContent ?? "").trim().toLowerCase();
  if (aria && (UTILITY_BUTTON_LABELS.has(aria) || aria.startsWith("选择模型") || aria.startsWith("上下文窗口") || aria.startsWith("工作了"))) {
    return true;
  }
  if (text && (UTILITY_BUTTON_LABELS.has(text) || text.startsWith("工作了"))) {
    return true;
  }
  return false;
}

/**
 * Observes explicit local submission actions inside an embedded AgentChat pane on web:
 * - Enter / Send inside the composer captures the exact text being submitted.
 * - Clicking an enabled non-utility button outside the composer (e.g. Paseo's native
 *   PermissionRequestCard / QuestionFormCard buttons) records an explicit local approval intent.
 * Casual scrolling, text selection, or clicking message/composer chrome never fires either hook.
 */
export function observeEmbeddedLocalIntents(
  paneNode: unknown,
  callbacks: {
    readonly onComposerSubmit: (text: string) => void;
    readonly onPermissionAction: () => void;
  },
): () => void {
  if (Platform.OS !== "web") return () => {};
  const pane = asDomElement(paneNode);
  if (!pane?.addEventListener || !pane?.removeEventListener) return () => {};

  const onKeyDown = (raw: WebDomEventLike) => {
    const event = raw as DomKeyEventLike;
    if (
      event.key !== "Enter" ||
      event.shiftKey ||
      event.metaKey ||
      event.altKey ||
      event.ctrlKey ||
      event.isComposing
    ) {
      return;
    }
    const target = event.target as DomEventTargetLike | null | undefined;
    const composerRoot = target?.closest?.('[data-testid="message-input-root"]');
    if (!composerRoot) return;
    const text = readComposerTextInRoot(composerRoot);
    if (text) callbacks.onComposerSubmit(text);
  };

  const onClick = (raw: WebDomEventLike) => {
    const target = raw.target as DomEventTargetLike | null | undefined;
    const btn = target?.closest?.('button, [role="button"]');
    if (!btn) return;
    if (btn.disabled || btn.getAttribute?.("aria-disabled") === "true") return;
    const role = btn.getAttribute?.("role");
    if (role === "tab" || role === "radio") return;

    const composerRoot = (btn as DomEventTargetLike).closest?.('[data-testid="message-input-root"]');
    if (composerRoot) {
      if (isUtilityButton(btn)) return;
      const text = readComposerTextInRoot(composerRoot);
      if (text) callbacks.onComposerSubmit(text);
      return;
    }

    if (isUtilityButton(btn)) return;
    if ((btn as DomEventTargetLike).closest?.('[data-testid="follow-up-suggestion-bar"]')) return;
    callbacks.onPermissionAction();
  };

  pane.addEventListener("keydown", onKeyDown, true);
  pane.addEventListener("click", onClick, true);
  return () => {
    pane.removeEventListener?.("keydown", onKeyDown, true);
    pane.removeEventListener?.("click", onClick, true);
  };
}

export interface WebComposerFocusState {
  readonly composerFocused: boolean;
  readonly isComposing: boolean;
  readonly domText: string | null;
}

let activeWebComposing = false;

function readRawActiveComposerText(active: WebDomElementLike): string | null {
  const inputLike = active as FocusableInputElement & { value?: unknown; isContentEditable?: boolean };
  if (typeof inputLike.value === "string") {
    return inputLike.value;
  }
  const ce = active.getAttribute?.("contenteditable");
  if (inputLike.isContentEditable || ce === "true" || ce === "") {
    return typeof active.textContent === "string"
      ? active.textContent.replace(/\u200B/g, "")
      : "";
  }
  return null;
}

export function inspectActiveWebComposer(): WebComposerFocusState {
  if (Platform.OS !== "web") {
    return { composerFocused: false, isComposing: false, domText: null };
  }
  const win = getWebWindow();
  const active = asDomElement(win?.document?.activeElement);
  if (!active || !isEditableElement(active)) {
    return { composerFocused: false, isComposing: activeWebComposing, domText: null };
  }
  const composerRoot = (active as DomEventTargetLike).closest?.('[data-testid="message-input-root"]');
  if (!composerRoot) {
    return { composerFocused: false, isComposing: activeWebComposing, domText: null };
  }
  return {
    composerFocused: true,
    isComposing: activeWebComposing,
    domText: readRawActiveComposerText(active),
  };
}

export function subscribeWebComposerFocus(
  onChange: (state: WebComposerFocusState) => void,
): () => void {
  if (Platform.OS !== "web") return () => {};
  const win = getWebWindow();
  if (!win?.addEventListener || !win?.removeEventListener) return () => {};

  const onFocusChange = () => {
    const next = inspectActiveWebComposer();
    if (!next.composerFocused && activeWebComposing) {
      activeWebComposing = false;
      onChange({ ...next, isComposing: false });
      return;
    }
    onChange(next);
  };
  const onCompositionStart = () => {
    activeWebComposing = true;
    onChange(inspectActiveWebComposer());
  };
  const onCompositionEnd = () => {
    activeWebComposing = false;
    onChange(inspectActiveWebComposer());
  };

  win.addEventListener("focusin", onFocusChange, true);
  win.addEventListener("focusout", onFocusChange, true);
  win.addEventListener("compositionstart", onCompositionStart, true);
  win.addEventListener("compositionend", onCompositionEnd, true);
  return () => {
    win.removeEventListener?.("focusin", onFocusChange, true);
    win.removeEventListener?.("focusout", onFocusChange, true);
    win.removeEventListener?.("compositionstart", onCompositionStart, true);
    win.removeEventListener?.("compositionend", onCompositionEnd, true);
  };
}

export interface WebWorkspaceLocation {
  readonly serverId: string;
  readonly workspaceId: string;
}

/** The workspace the app's address points at, or null on any other screen and on native. */
export function readWebWorkspaceLocation(): WebWorkspaceLocation | null {
  const match = /^\/h\/([^/]+)\/workspace\/([^/]+)\/?$/.exec(getWebWindow()?.location?.pathname ?? "");
  if (!match) return null;
  try {
    return { serverId: decodeURIComponent(match[1]!), workspaceId: decodeURIComponent(match[2]!) };
  } catch {
    return null;
  }
}

const DRAFT_ROUTE_TIMEOUT_MS = 1_500;

/**
 * Opens a blank native draft tab, and resolves false when this app cannot. No plugin API opens
 * one, so this uses the app's `?open=draft:<id>` address, which Paseo plans to drop after
 * 2027-01-22. The app strips the query once it has opened the tab, and that is the receipt.
 */
export async function openWebDraftTab(
  { serverId, workspaceId }: WebWorkspaceLocation,
  timeoutMs = DRAFT_ROUTE_TIMEOUT_MS,
): Promise<boolean> {
  const web = getWebWindow();
  const { history, PopStateEvent } = web ?? {};
  if (!web?.location || !history || !PopStateEvent || !web.dispatchEvent) return false;
  const path = `/h/${encodeURIComponent(serverId)}/workspace/${encodeURIComponent(workspaceId)}`;
  const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  const query = `?open=${encodeURIComponent(`draft:ask-inbox-${id}`)}`;
  // From inside the workspace a new history entry would make Back do nothing.
  const write = web.location.pathname === path ? "replaceState" : "pushState";
  history[write]({ id: `ask-inbox-${id}` }, "", `${path}${query}`);
  web.dispatchEvent(new PopStateEvent("popstate", { state: history.state }));

  const deadline = Date.now() + timeoutMs;
  while (web.location.search === query) {
    if (Date.now() >= deadline) {
      history.replaceState(history.state, "", path);
      return false;
    }
    await new Promise((resolve) => setTimeout(resolve, 16));
  }
  return true;
}
