import { type RefObject, useEffect, useMemo, useState } from "react";
import { Dimensions, type View } from "react-native";

/** Loads a little before a card scrolls into view. */
const MARGIN = 500;
const SETTLE_MS = 120;

export interface ScreenMovement {
  notify(): void;
  subscribe(listener: () => void): () => void;
}

/** Tells the cards of a scrolling list that they may have moved. */
export function useScreenMovement(): ScreenMovement {
  return useMemo(() => {
    const listeners = new Set<() => void>();
    let timer: ReturnType<typeof setTimeout> | null = null;
    return {
      notify() {
        timer ??= setTimeout(() => {
          timer = null;
          for (const listener of listeners) listener();
        }, SETTLE_MS);
      },
      subscribe(listener) {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    };
  }, []);
}

export function useNearScreen(ref: RefObject<View | null>, movement: ScreenMovement): boolean {
  const [near, setNear] = useState(false);
  useEffect(() => {
    const measure = () =>
      ref.current?.measureInWindow((_x, y, _width, height) => {
        const screen = Dimensions.get("window").height;
        setNear(height > 0 && y < screen + MARGIN && y + height > -MARGIN);
      });
    const first = setTimeout(measure, 0);
    const stop = movement.subscribe(measure);
    return () => {
      clearTimeout(first);
      stop();
    };
  }, [ref, movement]);
  return near;
}
