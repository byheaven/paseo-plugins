export interface Point {
  pageX: number;
  pageY: number;
}

interface VelocitySample {
  pull: number;
  time: number;
}

export interface AnnotationTouch {
  x: number;
  y: number;
  startTime: number;
  lastTime: number;
  peakPull: number;
  samples: VelocitySample[];
  phase: "pending" | "pull" | "cancelled";
}

export interface NativeSwipeTrack {
  peakPull: number;
}

export interface SwipeMoveResult {
  translateX: number;
  armed: boolean;
}

export interface SwipePillVisual {
  tone: "muted" | "accent";
  opacity: number;
  scale: number;
  animateMs: number;
}

// Paseo opens its compact web panels from the outer 32 points.
const PANEL_EDGE = 32;
const TAP_SLOP = 14;
// Require an explicit horizontal pull (<= ~22 deg) so diagonal scrolling never hijacks.
const HORIZONTAL_LOCK_RATIO = 2.5;
const VELOCITY_WINDOW_MS = 80;
const MIN_VELOCITY_RETREAT_DROP = 4;
const RETREAT_CANCEL_DROP = 8;
const RETREAT_CANCEL_VELOCITY = -0.15;

export const TRIGGER_PULL = 76;
export const ACTION_WIDTH = 96;

function rubberBandTranslate(pull: number): number {
  if (pull <= 0) return 0;
  return pull <= TRIGGER_PULL
    ? -pull
    : -(TRIGGER_PULL + (ACTION_WIDTH - TRIGGER_PULL) * (1 - Math.exp(-(pull - TRIGGER_PULL) / 36)));
}

function recordSample(touch: AnnotationTouch, pull: number, now: number): void {
  const time = Math.max(touch.lastTime, now);
  touch.lastTime = time;
  const { samples } = touch;
  const last = samples[samples.length - 1];
  if (last && last.time === time) {
    last.pull = pull;
  } else {
    samples.push({ pull, time });
  }
  const cutoff = time - VELOCITY_WINDOW_MS;
  while (samples.length > 2 && samples[1]!.time <= cutoff) {
    samples.shift();
  }
}

function computeRetreatVelocity(touch: AnnotationTouch, now: number): number {
  const { samples } = touch;
  if (samples.length < 2) return 0;
  const latest = samples[samples.length - 1]!;
  if (now - latest.time > VELOCITY_WINDOW_MS) return 0;

  let recentPeak = latest;
  for (let i = samples.length - 2; i >= 0; i -= 1) {
    const sample = samples[i]!;
    if (latest.time - sample.time > VELOCITY_WINDOW_MS) break;
    if (sample.pull > recentPeak.pull) {
      recentPeak = sample;
    }
  }
  const drop = recentPeak.pull - latest.pull;
  if (drop < MIN_VELOCITY_RETREAT_DROP) return 0;
  const dt = latest.time - recentPeak.time;
  if (dt <= 0) return 0;
  return -drop / dt;
}

export function shouldOpenFromPull(
  distance: number,
  velocity: number,
  peakDistance = distance,
): boolean {
  if (!Number.isFinite(distance) || distance < TRIGGER_PULL) return false;
  if (Number.isFinite(velocity) && velocity <= RETREAT_CANCEL_VELOCITY) return false;
  const peak = Number.isFinite(peakDistance) ? Math.max(peakDistance, distance) : distance;
  if (peak - distance >= RETREAT_CANCEL_DROP) return false;
  return true;
}

/**
 * Normalizes React Native `onScrollEndDrag` horizontal velocity into pull-left space
 * (positive = pulling left to reveal the rail, negative = retreating right to cancel).
 * iOS `UIScrollView` reports `contentOffset.x` velocity (positive when pulling left),
 * whereas Android `VelocityTracker` reports pointer velocity (negative when pulling left).
 */
export function normalizeNativeScrollVelocity(
  platformOs: string,
  rawVelocityX: number | undefined,
): number {
  if (typeof rawVelocityX !== "number" || !Number.isFinite(rawVelocityX)) return 0;
  return platformOs === "android" ? -rawVelocityX : rawVelocityX;
}

export function beginNativeSwipe(initialOffsetX = 0): NativeSwipeTrack {
  const pull = Math.max(0, Number.isFinite(initialOffsetX) ? initialOffsetX : 0);
  return { peakPull: pull >= TRIGGER_PULL ? pull : 0 };
}

export function updateNativeSwipe(track: NativeSwipeTrack | null, offsetX: number): boolean {
  const pull = Math.max(0, Number.isFinite(offsetX) ? offsetX : 0);
  if (!track) return shouldOpenFromPull(pull, 0, pull);
  if (pull < TRIGGER_PULL) {
    track.peakPull = pull;
    return false;
  }
  track.peakPull = Math.max(track.peakPull, pull);
  return shouldOpenFromPull(pull, 0, track.peakPull);
}

export function finishNativeSwipe(
  track: NativeSwipeTrack | null,
  offsetX: number,
  pullVelocity: number,
): "open" | "cancel" {
  const pull = Math.max(0, Number.isFinite(offsetX) ? offsetX : 0);
  const peak = track ? Math.max(track.peakPull, pull) : pull;
  return shouldOpenFromPull(pull, pullVelocity, peak) ? "open" : "cancel";
}

export function resolveSwipePillVisual(armed: boolean, reducedMotion: boolean): SwipePillVisual {
  return {
    tone: armed ? "accent" : "muted",
    opacity: armed ? 1 : 0.68,
    scale: reducedMotion ? 1 : armed ? 1.02 : 0.92,
    animateMs: reducedMotion ? 0 : 120,
  };
}

export function beginAnnotationTouch(
  touches: readonly Point[],
  width: number,
  now: number,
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
  return {
    x: point.pageX,
    y: point.pageY,
    startTime: now,
    lastTime: now,
    peakPull: 0,
    samples: [{ pull: 0, time: now }],
    phase: "pending",
  };
}

export function moveAnnotationTouch(
  touch: AnnotationTouch | null,
  touches: readonly Point[],
  now = touch?.lastTime ?? 0,
): SwipeMoveResult {
  if (!touch || touch.phase === "cancelled") return { translateX: 0, armed: false };
  if (touches.length !== 1) {
    touch.phase = "cancelled";
    touch.peakPull = 0;
    return { translateX: 0, armed: false };
  }
  const pull = touch.x - touches[0]!.pageX;
  const rise = Math.abs(touches[0]!.pageY - touch.y);
  if (touch.phase === "pending") {
    if (Math.max(Math.abs(pull), rise) <= TAP_SLOP) return { translateX: 0, armed: false };
    touch.phase = pull >= rise * HORIZONTAL_LOCK_RATIO && pull > 0 ? "pull" : "cancelled";
  }
  if (touch.phase !== "pull") return { translateX: 0, armed: false };
  if (pull <= 0) {
    touch.peakPull = 0;
    recordSample(touch, 0, now);
    return { translateX: 0, armed: false };
  }
  if (pull < TRIGGER_PULL) {
    touch.peakPull = pull;
  } else {
    touch.peakPull = Math.max(touch.peakPull, pull);
  }
  recordSample(touch, pull, now);
  const retreatVelocity = computeRetreatVelocity(touch, now);
  const armed = shouldOpenFromPull(pull, retreatVelocity, touch.peakPull);
  return { translateX: rubberBandTranslate(pull), armed };
}

export function finishAnnotationTouch(
  touch: AnnotationTouch | null,
  end: Point | undefined,
  now: number,
): "open" | "cancel" {
  if (!touch || !end) return "cancel";
  const result = moveAnnotationTouch(touch, [end], now);
  return touch.phase === "pull" && result.armed ? "open" : "cancel";
}
