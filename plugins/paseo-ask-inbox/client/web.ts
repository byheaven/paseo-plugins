import { Platform } from "react-native";

export const maximumPreviewHeight = 480;
export const WEB_DRAFT_STORAGE_KEY = "paseo-ask-inbox:drafts:v1";
export const WEB_INBOX_CACHE_STORAGE_KEY = "paseo-ask-inbox:snapshots:v1";
export const WEB_SIDEBAR_PREFS_STORAGE_KEY = "paseo-ask-inbox:sidebar-prefs:v1";
const WEB_UNSYNCED_ANNOTATIONS_STORAGE_KEY = "paseo-ask-inbox:unsynced-annotations:v1";
const WEB_LEGACY_ANNOTATIONS_STORAGE_KEY = "paseo-ask-inbox:chat-annotations:v1";
const CHAT_ANNOTATION_CHROME_ATTR = "data-ask-inbox-annotation-chrome";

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
  intersectsNode?(node: unknown): boolean;
  cloneContents(): WebDomFragmentLike;
}

interface WebDomSelectionLike {
  readonly isCollapsed: boolean;
  readonly rangeCount: number;
  readonly anchorNode: WebDomNodeLike | null;
  readonly focusNode: WebDomNodeLike | null;
  getRangeAt(index: number): WebDomRangeLike;
  toString(): string;
  removeAllRanges(): void;
}

interface WebDomEventLike {
  readonly target?: unknown;
  readonly button?: number;
  readonly buttons?: number;
  readonly clientX?: number;
  readonly clientY?: number;
  preventDefault(): void;
}

interface WebWindowLike {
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
  addEventListener?: (type: string, listener: (event: WebStorageEventLike) => void) => void;
  removeEventListener?: (type: string, listener: (event: WebStorageEventLike) => void) => void;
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

function isInsideAnnotationChrome(node: unknown): boolean {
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

function wrapFencedCode(code: string, language?: string): string {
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
  getBoundingClientRect(): {
    top: number;
    left: number;
    bottom: number;
    width: number;
    height: number;
  };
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
