export interface RectBox {
  readonly left: number;
  readonly right: number;
  readonly top: number;
  readonly bottom: number;
  readonly width: number;
  readonly height: number;
}

export interface Point2D {
  readonly x: number;
  readonly y: number;
}

export const DESKTOP_TRIGGER_HEIGHT = 26;
export const SELECTION_PILL_WIDTH = 72;
export const SELECTION_PILL_HEIGHT = 30;
const ROW_FOLLOW_MIN_BLOCK_HEIGHT = 44;
const PILL_GAP = 8;
const VIEWPORT_MARGIN = 6;

/**
 * Keeps the right-gutter trigger flush with top on short 1-2 line blocks and smoothly aligned
 * with the user's hovered line on tall multi-line paragraphs.
 */
export function computeRowFollowTop(params: {
  readonly pointerClientY: number;
  readonly blockTop: number;
  readonly blockHeight: number;
  readonly buttonHeight?: number;
}): number {
  const buttonHeight = params.buttonHeight ?? DESKTOP_TRIGGER_HEIGHT;
  if (params.blockHeight <= ROW_FOLLOW_MIN_BLOCK_HEIGHT) return 0;
  const maxTop = Math.max(0, Math.round(params.blockHeight - buttonHeight));
  const desired = Math.round(params.pointerClientY - params.blockTop - buttonHeight / 2);
  return Math.max(0, Math.min(maxTop, desired));
}

function cross(a: Point2D, b: Point2D, p: Point2D): number {
  return (b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x);
}

function isPointInTriangle(p: Point2D, a: Point2D, b: Point2D, c: Point2D): boolean {
  const c1 = cross(a, b, p);
  const c2 = cross(b, c, p);
  const c3 = cross(c, a, p);
  const hasNeg = c1 < 0 || c2 < 0 || c3 < 0;
  const hasPos = c1 > 0 || c2 > 0 || c3 > 0;
  return !(hasNeg && hasPos);
}

/**
 * Protects diagonal pointer travel from a hovered paragraph toward its floating trigger button
 * so brief traversal across inter-block gaps or neighbor edges never hides the target.
 */
export function isPointApproachingTarget(params: {
  readonly origin: Point2D;
  readonly current: Point2D;
  readonly targetRect: RectBox;
  readonly paddingX?: number;
  readonly paddingY?: number;
}): boolean {
  const padX = params.paddingX ?? 10;
  const padY = params.paddingY ?? 14;
  const { origin, current, targetRect } = params;
  const minX = targetRect.left - padX;
  const maxX = targetRect.right + padX;
  const minY = targetRect.top - padY;
  const maxY = targetRect.bottom + padY;

  if (current.x >= minX && current.x <= maxX && current.y >= minY && current.y <= maxY) {
    return true;
  }

  // Right-gutter target: build the safe triangle from the last in-block point to the trigger's left edge.
  if (origin.x <= targetRect.left) {
    if (current.x < origin.x - 4 || current.x > maxX) return false;
    return isPointInTriangle(
      current,
      origin,
      { x: targetRect.left, y: minY },
      { x: targetRect.left, y: maxY },
    );
  }

  // Trigger sits above the hovered line (e.g. elevated corner on code/table blocks).
  if (origin.y >= targetRect.bottom) {
    if (current.y > origin.y + 4 || current.y < minY) return false;
    return isPointInTriangle(
      current,
      origin,
      { x: minX, y: targetRect.bottom },
      { x: maxX, y: targetRect.bottom },
    );
  }

  return false;
}

export interface SelectionPillPlacement {
  readonly top: number;
  readonly left: number;
  readonly placement: "above" | "below";
}

/**
 * Places the floating selection annotation pill right beside a completed desktop selection without
 * obscuring any selected line or clipping outside the visible transcript viewport.
 */
export function computeSelectionPillPosition(params: {
  readonly selectionRects: readonly RectBox[];
  readonly messageRect: RectBox;
  readonly viewportRect: RectBox;
  readonly isBackwardSelection?: boolean;
  readonly pillWidth?: number;
  readonly pillHeight?: number;
}): SelectionPillPlacement | null {
  const rects = params.selectionRects.filter((rect) => rect.width > 0 || rect.height > 0);
  if (rects.length === 0) return null;

  const pillWidth = params.pillWidth ?? SELECTION_PILL_WIDTH;
  const pillHeight = params.pillHeight ?? SELECTION_PILL_HEIGHT;
  const first = rects[0]!;
  const last = rects[rects.length - 1]!;

  // Hide when the entire selection has scrolled out of the visible viewport.
  const selTop = Math.min(...rects.map((r) => r.top));
  const selBottom = Math.max(...rects.map((r) => r.bottom));
  if (selBottom <= params.viewportRect.top || selTop >= params.viewportRect.bottom) {
    return null;
  }

  const multiLine = rects.length > 1 && last.top >= first.bottom - 2;
  const preferBelow = multiLine && !params.isBackwardSelection;

  const aboveTop = first.top - pillHeight - PILL_GAP;
  const belowTop = last.bottom + PILL_GAP;
  const aboveFits = aboveTop >= params.viewportRect.top + VIEWPORT_MARGIN;
  const belowFits = belowTop + pillHeight <= params.viewportRect.bottom - VIEWPORT_MARGIN;

  let placement: "above" | "below";
  if (preferBelow) {
    placement = belowFits || !aboveFits ? "below" : "above";
  } else {
    placement = aboveFits || !belowFits ? "above" : "below";
  }

  const absTop = placement === "above" ? aboveTop : belowTop;
  const anchorRect = placement === "above" ? first : last;
  const rawAbsLeft =
    multiLine && placement === "below"
      ? anchorRect.right - pillWidth * 0.6
      : (anchorRect.left + anchorRect.right) / 2 - pillWidth / 2;

  const minLeft = 0;
  const maxLeft = Math.max(0, params.messageRect.width - pillWidth);
  const left = Math.round(
    Math.max(minLeft, Math.min(maxLeft, rawAbsLeft - params.messageRect.left)),
  );
  const top = Math.round(absTop - params.messageRect.top);

  return { top, left, placement };
}
