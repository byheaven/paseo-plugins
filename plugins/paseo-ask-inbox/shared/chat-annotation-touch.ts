interface Point {
  pageX: number;
  pageY: number;
}

interface AnnotationTouch {
  x: number;
  y: number;
  startTime: number;
  phase: "pending" | "pull" | "cancelled";
}

// Paseo opens its compact web panels from the outer 32 points.
const PANEL_EDGE = 32;
const TAP_SLOP = 8;
export const ACTION_WIDTH = 86;

export function beginAnnotationTouch(
  touches: readonly Point[],
  width: number,
  now: number
): AnnotationTouch | null {
  const point = touches[0];
  if (
    touches.length !== 1 ||
    !point ||
    point.pageX <= PANEL_EDGE ||
    width - point.pageX <= PANEL_EDGE
  ) {
    return null;
  }
  return { x: point.pageX, y: point.pageY, startTime: now, phase: "pending" };
}

export function moveAnnotationTouch(
  touch: AnnotationTouch | null,
  touches: readonly Point[]
): number {
  if (!touch || touch.phase === "cancelled") return 0;
  if (touches.length !== 1) {
    touch.phase = "cancelled";
    return 0;
  }
  const pull = touch.x - touches[0].pageX;
  const rise = Math.abs(touches[0].pageY - touch.y);
  if (touch.phase === "pending") {
    if (Math.max(Math.abs(pull), rise) <= TAP_SLOP) return 0;
    touch.phase = pull >= rise * 1.8 && pull > 0 ? "pull" : "cancelled";
  }
  if (touch.phase !== "pull" || pull <= 0) return 0;
  return pull <= 72 ? -pull : -(72 + (ACTION_WIDTH - 72) * (1 - Math.exp(-(pull - 72) / 40)));
}

export function shouldOpenFromPull(distance: number, velocity: number): boolean {
  return distance >= 56 || (distance >= 36 && velocity >= 0.45);
}

export function finishAnnotationTouch(
  touch: AnnotationTouch | null,
  end: Point | undefined,
  now: number
): "open" | "reveal" | "cancel" {
  if (!touch || !end) return "cancel";
  moveAnnotationTouch(touch, [end]);
  const elapsed = now - touch.startTime;
  if (touch.phase === "pending" && elapsed < 350) return "reveal";
  const pull = touch.x - end.pageX;
  return touch.phase === "pull" && shouldOpenFromPull(pull, pull / Math.max(elapsed, 1))
    ? "open"
    : "cancel";
}
