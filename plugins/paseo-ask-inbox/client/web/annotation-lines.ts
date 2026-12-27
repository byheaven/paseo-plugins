import {
  WHOLE_LINE_MAX_CHARS,
  locateQuote,
  resolveProseSpan,
  toQuoteStart,
  type TextSpan,
} from "../../shared/annotation-lines";
import type { Point2D, RectBox } from "../../shared/desktop-annotation-geometry";
import { wrapFencedCode } from "../web";

interface LineNode {
  readonly nodeType: number;
  readonly nodeValue: string | null;
  readonly childNodes: ArrayLike<LineNode>;
  readonly parentElement: LineElement | null;
  readonly nextSibling: LineNode | null;
}

interface LineElement extends LineNode {
  readonly tagName: string;
  readonly isConnected: boolean;
  readonly offsetHeight: number;
  readonly offsetWidth: number;
  readonly style: Record<string, string>;
  contains(node: unknown): boolean;
  closest(selector: string): LineElement | null;
  matches(selector: string): boolean;
  querySelector(selector: string): LineElement | null;
  getAttribute(name: string): string | null;
  setAttribute(name: string, value: string): void;
  getBoundingClientRect(): RectBox;
  insertBefore(node: LineNode, before: LineNode | null): void;
  remove(): void;
  focus(options: { preventScroll: boolean }): void;
  scrollIntoView(options: { block: "nearest" }): void;
  textContent: string | null;
}

interface LineRange {
  setStart(node: LineNode, offset: number): void;
  setEnd(node: LineNode, offset: number): void;
  setStartBefore(node: LineNode): void;
  setEndAfter(node: LineNode): void;
  getClientRects(): ArrayLike<RectBox>;
}

interface HighlightSet {
  add(range: LineRange): void;
  delete(range: LineRange): void;
}

interface Observer {
  observe(node: unknown, options?: Record<string, boolean>): void;
  disconnect(): void;
}

interface MutationLike {
  readonly target: LineNode;
  readonly addedNodes: ArrayLike<LineNode>;
  readonly removedNodes: ArrayLike<LineNode>;
}

interface LineDom {
  readonly document: {
    readonly head: LineElement;
    createElement(tag: string): LineElement;
    createRange(): LineRange;
    getElementById(id: string): LineElement | null;
    getSelection(): {
      readonly rangeCount: number;
      getRangeAt(index: number): { readonly startContainer: LineNode; readonly startOffset: number };
    } | null;
    caretPositionFromPoint?(x: number, y: number): { offsetNode: LineNode; offset: number } | null;
    caretRangeFromPoint?(
      x: number,
      y: number,
    ): { startContainer: LineNode; startOffset: number } | null;
  };
  readonly CSS?: { highlights?: Map<string, HighlightSet> };
  readonly Highlight?: new () => HighlightSet;
  readonly MutationObserver: new (callback: (records: readonly MutationLike[]) => void) => Observer;
  readonly ResizeObserver: new (callback: () => void) => Observer;
}

const dom = () => globalThis as unknown as LineDom;

const SLOT_ATTR = "data-ask-inbox-annotation-slot";
const HIGHLIGHT_STYLE_ID = "ask-inbox-line-highlight";
const OVERLAY_GAP = 6;
/** The pending-annotations bar floats over the bottom of the transcript. */
const ANNOTATION_BAR_CLEARANCE = 56;

const SKIPPED = [
  '[data-ask-inbox-annotation-chrome="true"]',
  `[${SLOT_ATTR}]`,
  '[data-paseo-markdown-ignore="true"]',
  '[aria-hidden="true"]',
  "button",
  '[role="button"]',
  "svg",
  "script",
  "style",
].join(",");
const MATH = "[data-math-source]";
const CODE_BLOCK = 'pre, [data-paseo-markdown-tag="pre"]';
const LINE_BREAKING_TAG = /^(P|DIV|UL|OL|LI|BLOCKQUOTE|H[1-6]|TABLE|THEAD|TBODY)$/;
/** Content that ends a run of inline text inside one list item. */
const LIST_ITEM_CHUNK = /^(P|DIV|UL|OL|PRE|TABLE|BLOCKQUOTE)$/;

interface Piece {
  readonly start: number;
  readonly end: number;
  readonly node: LineNode;
  /** Where the piece begins in its text node; null for code ticks and table pipes added around it. */
  readonly nodeOffset: number | null;
}

interface Line extends TextSpan {
  readonly kind: "prose" | "row" | "code";
  readonly element: LineElement;
}

interface BlockText {
  readonly text: string;
  readonly pieces: readonly Piece[];
  readonly lines: readonly Line[];
}

const isElement = (node: LineNode): node is LineElement => node.nodeType === 1;

function readBlockText(root: LineElement): BlockText {
  let text = "";
  const pieces: Piece[] = [];
  const lines: Line[] = [];
  let lineStart = 0;

  const append = (value: string, node: LineNode, nodeOffset: number | null) => {
    if (!value) return;
    pieces.push({ start: text.length, end: text.length + value.length, node, nodeOffset });
    text += value;
  };
  const closeLine = (kind: Line["kind"], element: LineElement) => {
    if (text.slice(lineStart).trim()) {
      lines.push({ start: lineStart, end: text.length, kind, element });
    }
    text += "\n";
    lineStart = text.length;
  };

  const walkCodeBlock = (block: LineElement) => {
    const visit = (node: LineNode) => {
      if (node.nodeType === 3) {
        const parts = (node.nodeValue ?? "").split("\n");
        let at = 0;
        parts.forEach((part, index) => {
          append(part, node, at);
          at += part.length;
          if (index < parts.length - 1) {
            closeLine("code", block);
            at += 1;
          }
        });
        return;
      }
      if (!isElement(node) || node.matches(SKIPPED)) return;
      for (const child of Array.from(node.childNodes)) visit(child);
    };
    for (const child of Array.from(block.childNodes)) visit(child);
    closeLine("code", block);
  };

  const walk = (node: LineNode, owner: LineElement, inRow: boolean) => {
    if (node.nodeType === 3) {
      append(node.nodeValue ?? "", node, 0);
      return;
    }
    if (!isElement(node)) return;
    if (node.matches(MATH)) {
      append(`$${node.getAttribute("data-math-source") ?? ""}$`, node, null);
      return;
    }
    if (node.matches(SKIPPED)) return;
    const children = Array.from(node.childNodes);
    if (node.tagName === "BR") {
      if (!inRow) closeLine("prose", owner);
    } else if (node.matches(CODE_BLOCK)) {
      closeLine("prose", owner);
      walkCodeBlock(node);
    } else if (node.tagName === "TR") {
      closeLine("prose", owner);
      children.filter(isElement).forEach((cell, index) => {
        append(index === 0 ? "| " : " | ", cell, null);
        walk(cell, node, true);
      });
      const last = children.filter(isElement).at(-1);
      if (last) append(" |", last, null);
      closeLine("row", node);
    } else if (node.tagName === "CODE") {
      append("`", node, null);
      for (const child of children) walk(child, owner, inRow);
      append("`", node, null);
    } else {
      const breaks = !inRow && LINE_BREAKING_TAG.test(node.tagName);
      if (breaks) closeLine("prose", owner);
      for (const child of children) walk(child, breaks ? node : owner, inRow);
      if (breaks) closeLine("prose", node);
    }
  };

  walk(root, root, false);
  return { text, pieces, lines };
}

function toRange(block: BlockText, span: TextSpan): LineRange | null {
  const touched = block.pieces.filter((piece) => piece.end > span.start && piece.start < span.end);
  const first = touched[0];
  const last = touched[touched.length - 1];
  if (!first || !last) return null;
  const range = dom().document.createRange();
  if (first.nodeOffset === null) range.setStartBefore(first.node);
  else range.setStart(first.node, first.nodeOffset + Math.max(0, span.start - first.start));
  if (last.nodeOffset === null) range.setEndAfter(last.node);
  else range.setEnd(last.node, last.nodeOffset + Math.min(last.end, span.end) - last.start);
  return range;
}

function blockProse(blockNode: unknown): LineElement | null {
  const block = blockNode as LineElement | null;
  return block?.isConnected ? block : null;
}

function offsetOf(block: BlockText, node: LineNode, offset: number): number | null {
  if (node.nodeType === 3) {
    const piece = block.pieces.findLast(
      (candidate) =>
        candidate.node === node && candidate.nodeOffset !== null && candidate.nodeOffset <= offset,
    );
    return piece ? Math.min(piece.end, piece.start + offset - piece.nodeOffset!) : null;
  }
  const child = (node.childNodes[offset] ?? node) as LineElement;
  const piece = block.pieces.find(
    (candidate) => candidate.node === child || (isElement(child) && child.contains(candidate.node)),
  );
  return piece?.start ?? null;
}

function rectAtHeight(rects: ArrayLike<RectBox>, y: number): RectBox | null {
  let best: RectBox | null = null;
  let bestMiss = Number.POSITIVE_INFINITY;
  for (const rect of Array.from(rects)) {
    if (rect.width === 0) continue;
    const miss = Math.max(rect.top - y, y - rect.bottom, 0);
    if (miss < bestMiss || (miss === bestMiss && best && rect.height > best.height)) {
      best = rect;
      bestMiss = miss;
    }
  }
  return best;
}

export interface AnnotationLineTarget {
  readonly key: string;
  readonly quote: string;
  readonly quoteStart: number;
  readonly span: TextSpan;
  /** Middle of the visual row under the pointer, relative to the top of the block. */
  readonly rowCenter: number;
}

/** Reads the line a pointer is over. Null means the block has no separate lines to point at. */
export function readAnnotationLineAt(blockNode: unknown, point: Point2D): AnnotationLineTarget | null {
  const root = blockProse(blockNode);
  if (!root) return null;
  const block = readBlockText(root);
  const probe = (x: number, y: number) => {
    const { document } = dom();
    const position = document.caretPositionFromPoint?.(x, y);
    const caret = position ? null : document.caretRangeFromPoint?.(x, y);
    const node = position?.offsetNode ?? caret?.startContainer;
    if (!node || !root.contains(node)) return null;
    return offsetOf(block, node, position?.offset ?? caret?.startOffset ?? 0);
  };
  const lineAt = (at: number | null) =>
    at === null ? undefined : block.lines.find((line) => at >= line.start && at <= line.end);

  let offset = probe(point.x, point.y);
  let line = lineAt(offset);
  let rows = line && toRange(block, line)?.getClientRects();
  if (!line || !rows) {
    // The pointer is beside or between lines: take the nearest row, at the end closest to it.
    let nearest = Number.POSITIVE_INFINITY;
    let row: RectBox | null = null;
    for (const candidate of block.lines) {
      const rects = toRange(block, candidate)?.getClientRects();
      const rect = rects && rectAtHeight(rects, point.y);
      if (!rect) continue;
      const miss = Math.max(rect.top - point.y, point.y - rect.bottom, 0);
      if (miss < nearest) {
        nearest = miss;
        line = candidate;
        rows = rects;
        row = rect;
      }
    }
    if (!line || !rows || !row) return null;
    const x = Math.min(Math.max(point.x, row.left + 1), row.right - 1);
    offset = probe(x, (row.top + row.bottom) / 2);
    if (lineAt(offset) !== line) offset = line.start;
  }
  if (offset === null) return null;

  const lineText = block.text.slice(line.start, line.end);
  const local =
    line.kind === "prose" && !line.element.closest("li")
      ? resolveProseSpan(lineText, offset - line.start)
      : {
          start: line.kind === "code" ? 0 : lineText.length - lineText.trimStart().length,
          end: lineText.trimEnd().length,
        };
  const span = { start: line.start + local.start, end: line.start + local.end };
  const text = block.text.slice(span.start, span.end);
  const row = line.kind === "row" ? line.element.getBoundingClientRect() : rectAtHeight(rows, point.y);
  if (!row) return null;
  return {
    key: `${span.start}:${span.end}`,
    quote:
      line.kind === "code"
        ? wrapFencedCode(text, line.element.getAttribute("data-paseo-markdown-language") ?? undefined)
        : text,
    quoteStart: toQuoteStart(block.text, span.start),
    span,
    rowCenter: (row.top + row.bottom) / 2 - root.getBoundingClientRect().top,
  };
}

/** Where the current text selection begins inside a block, so repeated words stay told apart. */
export function readSelectionQuoteStart(blockId: string, messageNode: unknown): number | undefined {
  const message = blockProse(messageNode);
  const root = message?.querySelector(`[data-ask-inbox-block-id="${blockId}"]`);
  const selection = dom().document.getSelection();
  if (!root || !selection || selection.rangeCount === 0) return undefined;
  const { startContainer, startOffset } = selection.getRangeAt(0);
  if (!root.contains(startContainer)) return undefined;
  const block = readBlockText(root);
  const offset = offsetOf(block, startContainer, startOffset);
  return offset === null ? undefined : toQuoteStart(block.text, offset);
}

/** `active` marks the line being pointed at or written on; `draft` marks lines with a saved note. */
export type LineTone = "active" | "draft";

/** A hairline under the text, never a fill: the mark should point at a line without competing with it. */
function underlineRules(ink: string): string {
  const rule = (tone: LineTone, line: string, percent: number) =>
    `::highlight(${HIGHLIGHT_STYLE_ID}-${tone}) { text-decoration: ${line} 1px color-mix(in srgb, ${ink} ${percent}%, transparent); }`;
  return [rule("active", "underline solid", 55), rule("draft", "underline dotted", 50)].join("\n");
}

function highlightSet(tone: LineTone, ink: string): HighlightSet | null {
  const { CSS, Highlight, document } = dom();
  if (!CSS?.highlights || !Highlight) return null;
  let style = document.getElementById(HIGHLIGHT_STYLE_ID);
  if (!style) {
    style = document.createElement("style");
    style.setAttribute("id", HIGHLIGHT_STYLE_ID);
    document.head.insertBefore(style, null);
  }
  const rules = underlineRules(ink);
  if (style.textContent !== rules) style.textContent = rules;
  const name = `${HIGHLIGHT_STYLE_ID}-${tone}`;
  let set = CSS.highlights.get(name);
  if (!set) {
    set = new Highlight();
    CSS.highlights.set(name, set);
  }
  return set;
}

function highlight(range: LineRange, tone: LineTone, ink: string): () => void {
  const set = highlightSet(tone, ink);
  set?.add(range);
  return () => set?.delete(range);
}

export function showLinePreview(blockNode: unknown, span: TextSpan, ink: string): () => void {
  const root = blockProse(blockNode);
  const range = root && toRange(readBlockText(root), span);
  return range ? highlight(range, "active", ink) : () => {};
}

export interface LineAnchorItem {
  readonly id: string;
  readonly quoteText: string;
  readonly quoteStart?: number;
  readonly isPartialQuote: boolean;
  readonly tone: LineTone | null;
  /** The note or editor that belongs under the line. */
  readonly overlay: unknown;
}

export interface LocatedLine {
  readonly span: TextSpan;
  readonly coversBlock: boolean;
  readonly marked: boolean;
  /** Another unsent note sits in the same place, so position alone does not say which is which. */
  readonly sharesPlace: boolean;
}

/** The place inside a list item right after the run of text that holds `node`. */
function findListSlot(root: LineElement, node: LineNode): { item: LineElement; before: LineNode | null } | null {
  const item = (isElement(node) ? node : node.parentElement)?.closest("li") ?? null;
  if (!item || !root.contains(item)) return null;
  let chunk: LineNode = node;
  while (chunk.parentElement && chunk.parentElement !== item) chunk = chunk.parentElement;
  let before = chunk.nextSibling;
  const chunkIsBlock = isElement(chunk) && LIST_ITEM_CHUNK.test(chunk.tagName);
  while (
    before &&
    (isSlot(before) ||
      (!chunkIsBlock && !(isElement(before) && LIST_ITEM_CHUNK.test(before.tagName))))
  ) {
    before = before.nextSibling;
  }
  return { item, before };
}

const isSlot = (node: LineNode): node is LineElement => isElement(node) && node.matches(`[${SLOT_ATTR}]`);

/**
 * Keeps one block's notes attached to their quoted lines. The host renders the Markdown as one
 * tree, so a note inside a list is laid over an empty slot opened under its item; other notes stay
 * in normal flow below the block. The host replaces nodes when code colors arrive or the theme
 * changes, so everything is placed again whenever the block's content or size changes.
 */
export function createLineAnchors(blockNode: unknown, proseNode: unknown, ink: string) {
  const block = blockNode as LineElement;
  const prose = proseNode as LineElement;
  let items: readonly LineAnchorItem[] = [];
  let highlights: Array<() => void> = [];
  let slots: Array<{ readonly slot: LineElement; readonly overlays: LineElement[] }> = [];
  let located = new Map<string, LocatedLine>();

  const layout = () => {
    const origin = block.getBoundingClientRect();
    for (const { slot, overlays } of slots) {
      const { width } = slot.getBoundingClientRect();
      for (const overlay of overlays) overlay.style.width = `${width}px`;
      const heights = overlays.map((overlay) => overlay.offsetHeight + OVERLAY_GAP);
      const height = `${heights.reduce((sum, value) => sum + value, OVERLAY_GAP)}px`;
      if (slot.style.height !== height) slot.style.height = height;
    }
    for (const { slot, overlays } of slots) {
      const rect = slot.getBoundingClientRect();
      let top = rect.top - origin.top + OVERLAY_GAP;
      for (const overlay of overlays) {
        overlay.style.top = `${top}px`;
        overlay.style.left = `${rect.left - origin.left}px`;
        top += overlay.offsetHeight + OVERLAY_GAP;
      }
    }
  };

  const place = () => {
    for (const remove of highlights) remove();
    highlights = [];
    located = new Map();
    const text = readBlockText(prose);
    const first = text.lines[0]?.start ?? 0;
    const last = text.lines[text.lines.length - 1]?.end ?? 0;
    const previous = new Set(slots.map((entry) => entry.slot));
    const next: typeof slots = [];
    const draftPlaces = new Map<string, LineElement>();

    for (const item of items) {
      const overlay = item.overlay as LineElement | null;
      const span = item.isPartialQuote
        ? locateQuote(text.text, item.quoteText, item.quoteStart)
        : { start: first, end: last };
      const range = span && toRange(text, span);
      if (span && range) {
        const coversBlock =
          !text.text.slice(first, span.start).trim() && !text.text.slice(span.end, last).trim();
        // Underlining a whole long block would only add noise, so its note is labelled instead.
        const marked = item.isPartialQuote || span.end - span.start <= WHOLE_LINE_MAX_CHARS;
        located.set(item.id, { span, coversBlock, marked, sharesPlace: false });
        if (item.tone && marked) highlights.push(highlight(range, item.tone, ink));
      }
      if (!overlay) continue;
      const lastPiece =
        span && item.isPartialQuote ? text.pieces.findLast((piece) => piece.start < span.end) : undefined;
      const spot = lastPiece && findListSlot(prose, lastPiece.node);
      if (item.tone) draftPlaces.set(item.id, spot ? spot.item : block);
      if (!spot) {
        for (const property of ["position", "top", "left", "width"]) overlay.style[property] = "";
        continue;
      }
      let entry = next.find(
        ({ slot }) => slot.parentElement === spot.item && slot.nextSibling === spot.before,
      );
      if (!entry) {
        const reused = slots.find(
          ({ slot }) => slot.parentElement === spot.item && slot.nextSibling === spot.before,
        )?.slot;
        const slot = reused ?? dom().document.createElement("div");
        if (!reused) {
          slot.setAttribute(SLOT_ATTR, "true");
          slot.setAttribute("aria-hidden", "true");
          slot.setAttribute("data-paseo-markdown-ignore", "true");
          spot.item.insertBefore(slot, spot.before);
        }
        previous.delete(slot);
        entry = { slot, overlays: [] };
        next.push(entry);
      }
      overlay.style.position = "absolute";
      entry.overlays.push(overlay);
    }

    const places = [...draftPlaces.values()];
    for (const [id, place] of draftPlaces) {
      const line = located.get(id);
      const sharesPlace = places.filter((other) => other === place).length > 1;
      if (line && sharesPlace) located.set(id, { ...line, sharesPlace });
    }

    slots = next;
    layout();
    for (const slot of previous) slot.remove();
    if (previous.size > 0) layout();
  };

  // Most blocks never get a note, so nothing is observed until one does.
  const watch = () => {
    const mutations = new (dom().MutationObserver)((records) => {
      const contentChanged = records.some(
        (record) =>
          !isSlot(record.target) &&
          [...Array.from(record.addedNodes), ...Array.from(record.removedNodes)].every(
            (node) => !isSlot(node),
          ),
      );
      if (contentChanged) place();
    });
    const sizes = new (dom().ResizeObserver)(layout);
    mutations.observe(prose, { childList: true, characterData: true, subtree: true });
    sizes.observe(block);
    for (const { overlays } of slots) for (const overlay of overlays) sizes.observe(overlay);
    return () => {
      mutations.disconnect();
      sizes.disconnect();
    };
  };
  let unwatch: (() => void) | null = null;

  return {
    update(nextItems: readonly LineAnchorItem[]): ReadonlyMap<string, LocatedLine> {
      const wasIdle = items.length === 0;
      items = nextItems;
      if (items.length === 0 && wasIdle) return located;
      unwatch?.();
      unwatch = null;
      place();
      if (items.length > 0) unwatch = watch();
      return located;
    },
    dispose() {
      unwatch?.();
      for (const remove of highlights) remove();
      for (const { slot } of slots) slot.remove();
    },
  };
}

export type LineAnchors = ReturnType<typeof createLineAnchors>;

/** Focuses a note only after it sits under its line, so the transcript never jumps to its old spot. */
export function focusAnnotationEditor(overlayNode: unknown): void {
  const overlay = overlayNode as LineElement | null;
  if (!overlay) return;
  overlay.querySelector("textarea, input")?.focus({ preventScroll: true });
  overlay.style.scrollMarginBottom = `${ANNOTATION_BAR_CLEARANCE}px`;
  overlay.scrollIntoView({ block: "nearest" });
}
