import { type RefObject, useEffect, useState } from "react";
import { Keyboard, type KeyboardEvent, LayoutAnimation, Platform, type View } from "react-native";

/** How much of the bottom of a view the phone's keyboard covers, which is nothing where the app already makes room. */
export function useKeyboardOverlap(view: RefObject<View | null>): number {
  const [overlap, setOverlap] = useState(0);
  useEffect(() => {
    if (Platform.OS === "web") return;
    const measure = ({ endCoordinates, duration }: KeyboardEvent) => {
      view.current?.measureInWindow((_x, y, _width, height) => {
        const next = Math.max(0, Math.round(y + height - endCoordinates.screenY));
        setOverlap((known) => {
          if (known !== next && duration > 0) LayoutAnimation.configureNext(LayoutAnimation.create(duration, "keyboard", "opacity"));
          return next;
        });
      });
    };
    // The app may move the page only once the keyboard is up, so what was measured before is checked again.
    const listeners = [
      ...(Platform.OS === "ios" ? [Keyboard.addListener("keyboardWillChangeFrame", measure)] : []),
      Keyboard.addListener("keyboardDidShow", measure),
      Keyboard.addListener("keyboardDidHide", () => setOverlap(0)),
    ];
    return () => {
      for (const listener of listeners) listener.remove();
    };
  }, [view]);
  return overlap;
}
