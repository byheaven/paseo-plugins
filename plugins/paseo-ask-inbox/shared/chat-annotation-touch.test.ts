import { describe, expect, test } from "bun:test";
import {
  ACTION_WIDTH,
  TRIGGER_PULL,
  beginAnnotationTouch,
  beginNativeSwipe,
  finishAnnotationTouch,
  finishNativeSwipe,
  moveAnnotationTouch,
  normalizeNativeScrollVelocity,
  resolveSwipePillVisual,
  shouldOpenFromPull,
  updateNativeSwipe,
} from "./chat-annotation-touch";

const point = (pageX: number, pageY = 240) => ({ pageX, pageY });
const start = (x = 260, now = 0) => beginAnnotationTouch([point(x)], 390, now);

describe("mobile swipe-to-annotate touch physics and thresholds", () => {
  test("rejects 36pt fast flicks and 56pt partial pulls; requires full threshold pull", () => {
    expect(TRIGGER_PULL).toBeGreaterThanOrEqual(72);
    expect(ACTION_WIDTH).toBeGreaterThan(TRIGGER_PULL);

    expect(shouldOpenFromPull(36, 0.7)).toBe(false);
    expect(shouldOpenFromPull(40, 1.8)).toBe(false);
    expect(shouldOpenFromPull(56, 0)).toBe(false);
    expect(shouldOpenFromPull(56, 1.2)).toBe(false);
    expect(shouldOpenFromPull(TRIGGER_PULL - 1, 1.5)).toBe(false);
    expect(shouldOpenFromPull(TRIGGER_PULL, 0)).toBe(true);
    expect(shouldOpenFromPull(TRIGGER_PULL + 8, 0.3)).toBe(true);

    // Web fast 36pt flick and 56pt pull must cancel.
    expect(finishAnnotationTouch(start(260, 0), point(224), 45)).toBe("cancel");
    expect(finishAnnotationTouch(start(260, 0), point(204), 90)).toBe("cancel");
    expect(finishAnnotationTouch(start(260, 0), point(260 - (TRIGGER_PULL - 2)), 80)).toBe(
      "cancel",
    );

    // Deliberate pull past threshold opens cleanly.
    const committed = start(260, 0);
    const mid = moveAnnotationTouch(committed, [point(210)], 60);
    expect(mid.translateX).toBe(-50);
    expect(mid.armed).toBe(false);

    const crossed = moveAnnotationTouch(committed, [point(176)], 140);
    expect(crossed.translateX).toBeLessThanOrEqual(-TRIGGER_PULL);
    expect(crossed.translateX).toBeGreaterThan(-ACTION_WIDTH);
    expect(crossed.armed).toBe(true);
    expect(finishAnnotationTouch(committed, point(176), 170)).toBe("open");

    // Tiny 2pt thumb-lift roll after holding past threshold still opens.
    const steady = start(260, 0);
    moveAnnotationTouch(steady, [point(174)], 150);
    expect(finishAnnotationTouch(steady, point(176), 190)).toBe("open");
  });

  test("cancels when user retreats rightward after crossing threshold (Web)", () => {
    // Slow pullback >= 8pt while remaining numerically past threshold.
    const slowRetreat = start(260, 0);
    expect(moveAnnotationTouch(slowRetreat, [point(168)], 120).armed).toBe(true);
    const pulledBack = moveAnnotationTouch(slowRetreat, [point(178)], 260);
    expect(pulledBack.armed).toBe(false);
    expect(finishAnnotationTouch(slowRetreat, point(178), 320)).toBe("cancel");

    // Fast rightward flick before reaching 8pt drop, including duplicate touchend coords.
    const fastRetreat = start(260, 0);
    expect(moveAnnotationTouch(fastRetreat, [point(168)], 100).armed).toBe(true);
    expect(moveAnnotationTouch(fastRetreat, [point(174)], 118).armed).toBe(false);
    expect(finishAnnotationTouch(fastRetreat, point(174), 120)).toBe("cancel");

    // Full retreat back to origin cancels.
    const fullRetreat = start(260, 0);
    moveAnnotationTouch(fullRetreat, [point(168)], 100);
    expect(finishAnnotationTouch(fullRetreat, point(260), 190)).toBe("cancel");

    // Pulling back below threshold disarms, and a fresh re-pull across threshold arms again.
    const repull = start(260, 0);
    expect(moveAnnotationTouch(repull, [point(168)], 90).armed).toBe(true);
    expect(moveAnnotationTouch(repull, [point(200)], 160).armed).toBe(false);
    expect(moveAnnotationTouch(repull, [point(172)], 250).armed).toBe(true);
    expect(finishAnnotationTouch(repull, point(172), 280)).toBe("open");
  });

  test("aligns native iOS and Android ScrollView retreat and velocity sign handling", () => {
    // iOS UIScrollView: pulling left -> velocity.x > 0; retreating right -> velocity.x < 0.
    expect(normalizeNativeScrollVelocity("ios", 0.6)).toBe(0.6);
    expect(normalizeNativeScrollVelocity("ios", -0.4)).toBe(-0.4);
    // Android VelocityTracker: pulling left -> velocity.x < 0; retreating right -> velocity.x > 0.
    expect(normalizeNativeScrollVelocity("android", -0.6)).toBe(0.6);
    expect(normalizeNativeScrollVelocity("android", 0.4)).toBe(-0.4);

    // 36pt fast flick and 56pt pull never open on native.
    const flick = beginNativeSwipe(0);
    expect(updateNativeSwipe(flick, 36)).toBe(false);
    expect(finishNativeSwipe(flick, 36, normalizeNativeScrollVelocity("ios", 1.1))).toBe("cancel");
    expect(finishNativeSwipe(beginNativeSwipe(0), 56, 0.8)).toBe("cancel");

    // Committed native pull opens on release.
    const committed = beginNativeSwipe(0);
    expect(updateNativeSwipe(committed, 54)).toBe(false);
    expect(updateNativeSwipe(committed, 84)).toBe(true);
    expect(finishNativeSwipe(committed, 84, normalizeNativeScrollVelocity("ios", 0.25))).toBe(
      "open",
    );

    // Native rightward velocity cancels even when offset is still past threshold.
    const iosFlickBack = beginNativeSwipe(0);
    expect(updateNativeSwipe(iosFlickBack, 86)).toBe(true);
    expect(finishNativeSwipe(iosFlickBack, 84, normalizeNativeScrollVelocity("ios", -0.35))).toBe(
      "cancel",
    );

    const androidFlickBack = beginNativeSwipe(0);
    expect(updateNativeSwipe(androidFlickBack, 86)).toBe(true);
    expect(
      finishNativeSwipe(androidFlickBack, 84, normalizeNativeScrollVelocity("android", 0.35)),
    ).toBe("cancel");

    // Native slow retreat drop >= 8pt disarms visually and cancels at zero release velocity.
    const slowRetreat = beginNativeSwipe(0);
    expect(updateNativeSwipe(slowRetreat, 92)).toBe(true);
    expect(updateNativeSwipe(slowRetreat, 82)).toBe(false);
    expect(finishNativeSwipe(slowRetreat, 82, 0)).toBe("cancel");
  });

  test("blocks 25-35 degree diagonal scrolls, tiny deadzone jitters, and panel edge swipes", () => {
    // Deadzone up to 14pt keeps block stationary.
    const tiny = start(260, 0);
    expect(moveAnnotationTouch(tiny, [point(248, 242)], 40)).toEqual({
      translateX: 0,
      armed: false,
    });
    expect(finishAnnotationTouch(tiny, point(248, 242), 80)).toBe("cancel");

    // 25 deg, 30 deg, and 35 deg diagonal drags cancel immediately and stay locked out.
    for (const deg of [25, 30, 35]) {
      const rad = (deg * Math.PI) / 180;
      const dx = 24;
      const dy = Math.round(dx * Math.tan(rad) * 10) / 10;
      const diag = start(260, 0);
      expect(moveAnnotationTouch(diag, [point(260 - dx, 240 + dy)], 40)).toEqual({
        translateX: 0,
        armed: false,
      });
      // Subsequent pure horizontal pull in the same gesture must stay cancelled.
      expect(moveAnnotationTouch(diag, [point(150, 240 + dy)], 120)).toEqual({
        translateX: 0,
        armed: false,
      });
      expect(finishAnnotationTouch(diag, point(140, 240 + dy), 160)).toBe("cancel");
    }

    // Gentle 15 deg horizontal swipe commits and opens once past threshold.
    const clean = start(260, 0);
    const locked = moveAnnotationTouch(clean, [point(236, 246)], 40);
    expect(locked.translateX).toBe(-24);
    expect(locked.armed).toBe(false);
    expect(moveAnnotationTouch(clean, [point(172, 252)], 130).armed).toBe(true);
    expect(finishAnnotationTouch(clean, point(172, 252), 160)).toBe("open");

    // Both panel edges stay reserved for Paseo navigation panels.
    for (const x of [0, 24, 32, 358, 370, 390]) {
      const edge = start(x, 0);
      expect(moveAnnotationTouch(edge, [point(x - 95)], 60)).toEqual({
        translateX: 0,
        armed: false,
      });
      expect(finishAnnotationTouch(edge, point(x - 105), 120)).toBe("cancel");
    }

    // Vertical scroll, right swipe, and multi-touch never hijack into annotations.
    for (const contacts of [[point(260, 270)], [point(290)], [point(160), point(290)]]) {
      const touch = start(260, 0);
      expect(moveAnnotationTouch(touch, contacts, 40)).toEqual({ translateX: 0, armed: false });
      expect(finishAnnotationTouch(touch, point(140), 150)).toBe("cancel");
    }
  });

  test("switches pill visual feedback cleanly between unarmed and armed with reduced-motion support", () => {
    const idle = resolveSwipePillVisual(false, false);
    const active = resolveSwipePillVisual(true, false);
    expect(idle.tone).toBe("muted");
    expect(active.tone).toBe("accent");
    expect(active.opacity).toBeGreaterThan(idle.opacity);
    expect(active.scale).toBeGreaterThan(idle.scale);
    expect(active.animateMs).toBeGreaterThan(0);

    const idleReduced = resolveSwipePillVisual(false, true);
    const activeReduced = resolveSwipePillVisual(true, true);
    expect(idleReduced.tone).toBe("muted");
    expect(activeReduced.tone).toBe("accent");
    expect(activeReduced.opacity).toBeGreaterThan(idleReduced.opacity);
    expect(idleReduced.scale).toBe(1);
    expect(activeReduced.scale).toBe(1);
    expect(idleReduced.animateMs).toBe(0);
    expect(activeReduced.animateMs).toBe(0);
  });
});
