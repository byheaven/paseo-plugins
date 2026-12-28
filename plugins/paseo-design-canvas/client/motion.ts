import { useEffect, useState } from "react";
import { AccessibilityInfo } from "react-native";

export function useReducedMotion(): boolean {
  const [isReduced, setIsReduced] = useState(false);
  useEffect(() => {
    let isGone = false;
    void AccessibilityInfo.isReduceMotionEnabled().then((reduced) => {
      if (!isGone) setIsReduced(reduced);
    });
    const listener = AccessibilityInfo.addEventListener("reduceMotionChanged", setIsReduced);
    return () => {
      isGone = true;
      listener.remove();
    };
  }, []);
  return isReduced;
}
