import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  AccessibilityInfo,
  Animated,
  Dimensions,
  Platform,
  Text,
  View,
  type GestureResponderEvent,
  type ScrollView as NativeScrollView,
} from "react-native";
import {
  ACTION_WIDTH,
  beginAnnotationTouch,
  beginNativeSwipe,
  finishAnnotationTouch,
  finishNativeSwipe,
  moveAnnotationTouch,
  normalizeNativeScrollVelocity,
  resolveSwipePillVisual,
  updateNativeSwipe,
  type NativeSwipeTrack,
} from "../shared/chat-annotation-touch";
import { typeScale } from "./theme";
import { isWebLinkTarget, markAnnotationChromeElement } from "./web";

function useReducedMotion(): boolean {
  const [reduced, setReduced] = useState(false);

  useEffect(() => {
    let active = true;
    AccessibilityInfo?.isReduceMotionEnabled?.()
      .then((enabled) => {
        if (active) setReduced(Boolean(enabled));
      })
      .catch(() => {});
    const subscription = AccessibilityInfo?.addEventListener?.(
      "reduceMotionChanged",
      (enabled) => {
        setReduced(Boolean(enabled));
      },
    );
    return () => {
      active = false;
      subscription?.remove?.();
    };
  }, []);

  return reduced;
}

export function SwipeableProseBlock({
  hasAnnotations,
  theme,
  compact,
  onTrigger,
  children,
}: {
  hasAnnotations: boolean;
  theme: PluginTheme;
  compact: boolean;
  onTrigger: () => void;
  children: ReactNode;
}) {
  const web = Platform.OS === "web";
  const reducedMotion = useReducedMotion();
  const [width, setWidth] = useState(0);
  const [armed, setArmed] = useState(false);
  const armedRef = useRef(false);
  const pillMounted = useRef(false);
  const scroll = useRef<NativeScrollView>(null);
  const translation = useRef(new Animated.Value(0)).current;
  const lastTranslation = useRef(0);
  const armedProgress = useRef(new Animated.Value(0)).current;
  const touch = useRef<ReturnType<typeof beginAnnotationTouch>>(null);
  const nativeSwipe = useRef<NativeSwipeTrack | null>(null);

  function setArmedState(next: boolean) {
    if (armedRef.current === next) return;
    armedRef.current = next;
    setArmed(next);
  }

  useEffect(() => {
    const target = armed ? 1 : 0;
    const { animateMs } = resolveSwipePillVisual(armed, reducedMotion);
    if (!pillMounted.current || animateMs === 0) {
      pillMounted.current = true;
      armedProgress.stopAnimation();
      armedProgress.setValue(target);
      return;
    }
    Animated.timing(armedProgress, {
      toValue: target,
      duration: animateMs,
      useNativeDriver: !web,
    }).start();
  }, [armed, armedProgress, reducedMotion, web]);

  function reset() {
    if (web) {
      lastTranslation.current = 0;
      if (reducedMotion) {
        translation.stopAnimation();
        translation.setValue(0);
      } else {
        Animated.timing(translation, {
          toValue: 0,
          duration: 150,
          useNativeDriver: false,
        }).start();
      }
    } else {
      scroll.current?.scrollTo({ x: 0, animated: !reducedMotion });
    }
  }

  function start(event: GestureResponderEvent) {
    const { touches, target } = event.nativeEvent;
    translation.stopAnimation();
    translation.setValue(0);
    lastTranslation.current = 0;
    setArmedState(false);
    touch.current = isWebLinkTarget(target)
      ? null
      : beginAnnotationTouch(touches, Dimensions.get("window").width, Date.now());
  }

  function move(event: GestureResponderEvent) {
    const next = moveAnnotationTouch(touch.current, event.nativeEvent.touches, Date.now());
    if (next.translateX !== lastTranslation.current) {
      lastTranslation.current = next.translateX;
      translation.setValue(next.translateX);
    }
    setArmedState(next.armed);
  }

  function end(event: GestureResponderEvent) {
    const result = finishAnnotationTouch(
      touch.current,
      event.nativeEvent.changedTouches[0],
      Date.now(),
    );
    touch.current = null;
    setArmedState(false);
    reset();
    if (result === "open") onTrigger();
  }

  const { colors } = theme;
  const idleVisual = resolveSwipePillVisual(false, reducedMotion);
  const activeVisual = resolveSwipePillVisual(true, reducedMotion);
  const pillOpacity = armedProgress.interpolate({
    inputRange: [0, 1],
    outputRange: [idleVisual.opacity, activeVisual.opacity],
  });
  const pillScale = armedProgress.interpolate({
    inputRange: [0, 1],
    outputRange: [idleVisual.scale, activeVisual.scale],
  });
  const pillBackground = armed ? colors.accent : colors.surface2;
  const pillBorder = armed ? colors.accent : colors.border;
  const pillForeground = armed ? colors.accentForeground : colors.foregroundMuted;

  const rail = (
    <View
      ref={markAnnotationChromeElement}
      pointerEvents="none"
      aria-hidden
      importantForAccessibility="no-hide-descendants"
      style={{
        width: ACTION_WIDTH,
        flexShrink: 0,
        paddingLeft: 8,
        alignItems: "flex-start",
        justifyContent: "center",
      }}
    >
      <Animated.View
        testID="chat-annotation-swipe-pill"
        accessibilityState={{ selected: armed }}
        style={{
          flexDirection: "row",
          flexShrink: 0,
          gap: 4,
          alignItems: "center",
          paddingHorizontal: 11,
          paddingVertical: 5,
          borderRadius: 99,
          borderWidth: 1,
          borderColor: pillBorder,
          backgroundColor: pillBackground,
          opacity: pillOpacity,
          transform: [{ scale: pillScale }],
        }}
      >
        <Icon
          name={hasAnnotations ? "Pencil" : "MessageSquarePlus"}
          size={14}
          color={pillForeground}
        />
        <Text
          numberOfLines={1}
          selectable={false}
          style={{
            color: pillForeground,
            fontSize: typeScale(theme, compact).badge,
            fontWeight: "600",
          }}
        >
          {hasAnnotations ? "编辑" : "批注"}
        </Text>
      </Animated.View>
    </View>
  );

  // Only the SDK's horizontal scroller coordinates with Paseo's native panel gestures.
  return (
    <View onLayout={web ? undefined : ({ nativeEvent }) => setWidth(nativeEvent.layout.width)}>
      {web ? (
        <View style={{ overflow: "hidden" }}>
          <Animated.View style={{ flexDirection: "row", transform: [{ translateX: translation }] }}>
            <View
              style={{ width: "100%", flexShrink: 0 }}
              onTouchStart={start}
              onTouchMove={move}
              onTouchEnd={end}
              onTouchCancel={() => {
                touch.current = null;
                setArmedState(false);
                reset();
              }}
            >
              {children}
            </View>
            {rail}
          </Animated.View>
        </View>
      ) : width ? (
        <ScrollView
          ref={scroll}
          horizontal
          showsHorizontalScrollIndicator={false}
          bounces={false}
          overScrollMode="never"
          scrollsToTop={false}
          directionalLockEnabled
          decelerationRate="fast"
          scrollEventThrottle={16}
          keyboardShouldPersistTaps="handled"
          onScrollBeginDrag={({ nativeEvent }) => {
            nativeSwipe.current = beginNativeSwipe(nativeEvent.contentOffset.x);
            setArmedState(updateNativeSwipe(nativeSwipe.current, nativeEvent.contentOffset.x));
          }}
          onScroll={({ nativeEvent }) => {
            if (!nativeSwipe.current) return;
            setArmedState(updateNativeSwipe(nativeSwipe.current, nativeEvent.contentOffset.x));
          }}
          onScrollEndDrag={({ nativeEvent }) => {
            const track = nativeSwipe.current;
            nativeSwipe.current = null;
            const velocity = normalizeNativeScrollVelocity(Platform.OS, nativeEvent.velocity?.x);
            const result = finishNativeSwipe(track, nativeEvent.contentOffset.x, velocity);
            setArmedState(false);
            reset();
            if (result === "open") onTrigger();
          }}
          onMomentumScrollEnd={({ nativeEvent }) => {
            if (!nativeSwipe.current && nativeEvent.contentOffset.x > 0.5) {
              scroll.current?.scrollTo({ x: 0, animated: false });
            }
          }}
        >
          <View style={{ width, flexShrink: 0 }}>{children}</View>
          {rail}
        </ScrollView>
      ) : (
        children
      )}
    </View>
  );
}
