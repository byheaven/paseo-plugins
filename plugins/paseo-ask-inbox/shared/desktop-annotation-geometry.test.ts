import { describe, expect, test } from "bun:test";
import {
  computeRowFollowTop,
  computeSelectionPillPosition,
  isPointApproachingTarget,
  type RectBox,
} from "./desktop-annotation-geometry";

function rect(left: number, top: number, width: number, height: number): RectBox {
  return { left, top, width, height, right: left + width, bottom: top + height };
}

describe("desktop row-following trigger & safe-triangle corridor", () => {
  test("pins short blocks at top and smoothly follows hovered line inside tall multi-line paragraphs", () => {
    expect(
      computeRowFollowTop({ pointerClientY: 130, blockTop: 100, blockHeight: 36 }),
    ).toBe(0);
    // 10-line paragraph (height 240): hovering at y=220 (relative 120) centers a 26px button at 107.
    expect(
      computeRowFollowTop({ pointerClientY: 220, blockTop: 100, blockHeight: 240 }),
    ).toBe(107);
    // Clamps cleanly to [0, blockHeight - buttonHeight].
    expect(
      computeRowFollowTop({ pointerClientY: 95, blockTop: 100, blockHeight: 240 }),
    ).toBe(0);
    expect(
      computeRowFollowTop({ pointerClientY: 360, blockTop: 100, blockHeight: 240 }),
    ).toBe(214);
  });

  test("protects diagonal movement toward the right-gutter button and rejects movement away", () => {
    const target = rect(710, 180, 58, 26);
    const origin = { x: 520, y: 260 };

    // Mid-flight diagonally up-right inside the corridor (even while crossing an inter-block gap).
    expect(
      isPointApproachingTarget({ origin, current: { x: 640, y: 215 }, targetRect: target }),
    ).toBe(true);
    // Directly inside the padded trigger zone.
    expect(
      isPointApproachingTarget({ origin, current: { x: 720, y: 192 }, targetRect: target }),
    ).toBe(true);
    // Moving straight down into the next paragraph far outside the triangle.
    expect(
      isPointApproachingTarget({ origin, current: { x: 520, y: 310 }, targetRect: target }),
    ).toBe(false);
    // Moving backward to the left.
    expect(
      isPointApproachingTarget({ origin, current: { x: 460, y: 240 }, targetRect: target }),
    ).toBe(false);
  });
});

describe("floating selection pill placement", () => {
  const message = rect(100, 120, 600, 500);
  const viewport = rect(0, 60, 1000, 700);

  test("places single-line selections above text without overlapping it", () => {
    const sel = [rect(240, 260, 160, 22)];
    const pos = computeSelectionPillPosition({
      selectionRects: sel,
      messageRect: message,
      viewportRect: viewport,
    });
    expect(pos).not.toBeNull();
    expect(pos!.placement).toBe("above");
    const pillBottom = message.top + pos!.top + 30;
    expect(pillBottom).toBeLessThanOrEqual(sel[0]!.top - 8);
  });

  test("flips below when a single-line selection sits against the top edge of the scroll viewport", () => {
    const sel = [rect(240, 68, 160, 22)];
    const pos = computeSelectionPillPosition({
      selectionRects: sel,
      messageRect: message,
      viewportRect: viewport,
    });
    expect(pos).not.toBeNull();
    expect(pos!.placement).toBe("below");
    const pillTop = message.top + pos!.top;
    expect(pillTop).toBeGreaterThanOrEqual(sel[0]!.bottom + 8);
  });

  test("places multi-line downward selections below the last line near the drag end without obscuring text", () => {
    const sel = [rect(160, 240, 500, 22), rect(100, 266, 320, 22)];
    const pos = computeSelectionPillPosition({
      selectionRects: sel,
      messageRect: message,
      viewportRect: viewport,
      isBackwardSelection: false,
    });
    expect(pos).not.toBeNull();
    expect(pos!.placement).toBe("below");
    expect(message.top + pos!.top).toBeGreaterThanOrEqual(sel[1]!.bottom + 8);
    expect(pos!.left).toBeGreaterThanOrEqual(0);
    expect(pos!.left + 72).toBeLessThanOrEqual(message.width);
  });

  test("returns null when the selection has scrolled completely outside the viewport", () => {
    const offscreen = [rect(200, 10, 140, 22)];
    expect(
      computeSelectionPillPosition({
        selectionRects: offscreen,
        messageRect: message,
        viewportRect: viewport,
      }),
    ).toBeNull();
  });
});
