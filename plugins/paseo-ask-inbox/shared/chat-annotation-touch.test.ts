import { describe, expect, test } from "bun:test";
import {
  beginAnnotationTouch,
  moveAnnotationTouch,
  finishAnnotationTouch,
  shouldOpenFromPull,
} from "./chat-annotation-touch";

const point = (pageX: number, pageY = 240) => ({ pageX, pageY });
const start = (x = 230) => beginAnnotationTouch([point(x)], 390, 0);

describe("annotation touch from finger down to release", () => {
  test("uses the touch origin even before a responder grant and opens on release", () => {
    const touch = start();
    expect(moveAnnotationTouch(touch, [point(212)])).toBe(-18);
    expect(moveAnnotationTouch(touch, [point(150, 258)])).toBeLessThan(-72);
    expect(finishAnnotationTouch(touch, point(90), 240)).toBe("open");
    expect(finishAnnotationTouch(start(), point(164), 110)).toBe("open");
  });

  test("preserves both panel edges, even when a move crosses into the center", () => {
    for (const x of [0, 24, 32, 358, 370, 390]) {
      const touch = start(x);
      expect(moveAnnotationTouch(touch, [point(x - 80)])).toBe(0);
      expect(finishAnnotationTouch(touch, point(x - 100), 120)).toBe("cancel");
      expect(finishAnnotationTouch(start(x), point(x), 80)).toBe("cancel");
    }
  });

  test("does not convert scrolling, right swipes or multi-touch into annotations", () => {
    for (const contacts of [[point(230, 266)], [point(255)], [point(140), point(280)]]) {
      const touch = start();
      moveAnnotationTouch(touch, contacts);
      expect(finishAnnotationTouch(touch, point(120), 150)).toBe("cancel");
    }
    expect(finishAnnotationTouch(start(), point(250), 90)).toBe("cancel");
  });

  test("stationary taps and reversed drags never reveal or open an annotation", () => {
    expect(finishAnnotationTouch(start(), point(227, 242), 105)).toBe("cancel");
    expect(finishAnnotationTouch(start(), point(230), 80)).toBe("cancel");
    expect(finishAnnotationTouch(start(), point(230), 580)).toBe("cancel");
    const touch = start();
    moveAnnotationTouch(touch, [point(140)]);
    expect(finishAnnotationTouch(touch, point(230), 175)).toBe("cancel");
  });

  test("a committed pull or a short flick opens, but slow partial pulls and reversals do not", () => {
    expect(shouldOpenFromPull(62, 0)).toBe(true);
    expect(shouldOpenFromPull(40, 0.7)).toBe(true);
    expect(shouldOpenFromPull(40, -0.7)).toBe(false);
    expect(shouldOpenFromPull(19, 1)).toBe(false);
    expect(finishAnnotationTouch(start(), point(190), 60)).toBe("open");
    expect(finishAnnotationTouch(start(), point(190), 300)).toBe("cancel");
  });
});
