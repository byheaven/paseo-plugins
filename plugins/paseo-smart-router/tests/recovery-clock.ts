import { jest, spyOn } from "bun:test";
import * as timerPromises from "node:timers/promises";

export function installRecoveryClock(now: number): () => void {
  const realDelay = timerPromises.setTimeout;
  jest.useFakeTimers({ now });
  // Bun's fake timers do not cover the promise timer used by recovery backoff.
  const delay = spyOn(timerPromises, "setTimeout").mockImplementation((...args: Parameters<typeof realDelay>) => {
    const [ms] = args;
    // test-timer: Preserve native cancellation and return values outside recovery backoff.
    if (args.length !== 1 || typeof ms !== "number") return realDelay(...args);
    // test-timer: Forward promise delays to the virtual clock installed above.
    return new Promise<void>((resolve) => setTimeout(resolve, ms));
  });
  return () => {
    delay.mockRestore();
    jest.useRealTimers();
  };
}
