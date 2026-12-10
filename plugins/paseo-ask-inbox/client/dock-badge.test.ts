import assert from "node:assert/strict";
import { describe, test } from "bun:test";
import {
  DOCK_BADGE_STORAGE_KEY,
  createDesktopDockBadgeController,
  normalizeBadgeCount,
} from "./dock-badge";

describe("desktop dock badge sync", () => {
  test("clamps invalid and negative values to zero", () => {
    assert.equal(normalizeBadgeCount(-3), 0);
    assert.equal(normalizeBadgeCount(Number.NaN), 0);
    assert.equal(normalizeBadgeCount(2.9), 2);
  });

  test("writes inbox count and re-asserts after host workspace activity", () => {
    const calls: number[] = [];
    const scheduled: Array<() => void> = [];
    const controller = createDesktopDockBadgeController({
      isWeb: () => true,
      getWindow: () => ({
        paseoDesktop: {
          platform: "darwin",
          window: {
            getCurrentWindow: () => ({
              setBadgeCount: (count: number) => {
                calls.push(count);
              },
            }),
          },
        },
      }),
      scheduleTimeout: (fn) => {
        scheduled.push(fn);
        return scheduled.length as unknown as ReturnType<typeof setTimeout>;
      },
      clearScheduledTimeout: () => {},
      scheduleInterval: () => 0 as unknown as ReturnType<typeof setInterval>,
      clearScheduledInterval: () => {},
      followUpDelaysMs: [80, 400],
    });

    const detach = controller.attach();
    controller.setInboxCount(0);
    assert.deepEqual(calls, [0]);

    controller.notifyHostActivity();
    while (scheduled.length > 0) {
      scheduled.shift()!();
    }
    assert.deepEqual(calls, [0, 0, 0, 0]);

    controller.setInboxCount(3);
    assert.equal(calls.at(-1), 3);

    detach();
    controller.setInboxCount(5);
    assert.equal(calls.at(-1), 3);
  });

  test("skips gracefully when disabled in localStorage or when desktop bridge is absent", () => {
    const calls: number[] = [];
    const disabledController = createDesktopDockBadgeController({
      isWeb: () => true,
      getWindow: () => ({
        localStorage: {
          getItem: (key) => (key === DOCK_BADGE_STORAGE_KEY ? "false" : null),
        },
        paseoDesktop: {
          platform: "darwin",
          window: {
            getCurrentWindow: () => ({
              setBadgeCount: (count: number) => {
                calls.push(count);
              },
            }),
          },
        },
      }),
      scheduleTimeout: () => 0 as unknown as ReturnType<typeof setTimeout>,
      clearScheduledTimeout: () => {},
      scheduleInterval: () => 0 as unknown as ReturnType<typeof setInterval>,
      clearScheduledInterval: () => {},
    });

    const detachDisabled = disabledController.attach();
    disabledController.setInboxCount(4);
    assert.deepEqual(calls, []);
    detachDisabled();

    const noBridgeController = createDesktopDockBadgeController({
      isWeb: () => true,
      getWindow: () => ({}),
      scheduleTimeout: () => 0 as unknown as ReturnType<typeof setTimeout>,
      clearScheduledTimeout: () => {},
      scheduleInterval: () => 0 as unknown as ReturnType<typeof setInterval>,
      clearScheduledInterval: () => {},
    });
    const detachNoBridge = noBridgeController.attach();
    noBridgeController.setInboxCount(2);
    detachNoBridge();
  });

  test("re-asserts badge when host favicon link mutates", () => {
    const calls: number[] = [];
    const scheduled: Array<() => void> = [];
    let observerCallback:
      | ((records: ReadonlyArray<{ target?: unknown; attributeName?: string | null }>) => void)
      | null = null;
    let disconnected = false;

    const controller = createDesktopDockBadgeController({
      isWeb: () => true,
      getWindow: () => ({
        paseoDesktop: {
          platform: "darwin",
          window: {
            getCurrentWindow: () => ({
              setBadgeCount: (count: number) => {
                calls.push(count);
              },
            }),
          },
        },
        document: {
          head: {},
        },
        MutationObserver: class {
          constructor(
            cb: (records: ReadonlyArray<{ target?: unknown; attributeName?: string | null }>) => void,
          ) {
            observerCallback = cb;
          }
          observe() {}
          disconnect() {
            disconnected = true;
          }
        },
      }),
      scheduleTimeout: (fn) => {
        scheduled.push(fn);
        return scheduled.length as unknown as ReturnType<typeof setTimeout>;
      },
      clearScheduledTimeout: () => {},
      scheduleInterval: () => 0 as unknown as ReturnType<typeof setInterval>,
      clearScheduledInterval: () => {},
    });

    const detach = controller.attach();
    controller.setInboxCount(1);
    scheduled.length = 0;

    observerCallback?.([
      {
        attributeName: "href",
        target: { tagName: "LINK", getAttribute: () => "icon" },
      },
    ]);
    assert.equal(scheduled.length, 2);
    scheduled.shift()!();
    assert.equal(calls.at(-1), 1);

    detach();
    assert.equal(disconnected, true);
  });
});
