import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import { useRef, useState, type ReactNode } from "react";
import {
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
  finishAnnotationTouch,
  moveAnnotationTouch,
  shouldOpenFromPull,
} from "../shared/chat-annotation-touch";
import { typeScale } from "./theme";
import { isWebLinkTarget, markAnnotationChromeElement } from "./web";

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
  const [width, setWidth] = useState(0);
  const scroll = useRef<NativeScrollView>(null);
  const translation = useRef(new Animated.Value(0)).current;
  const touch = useRef<ReturnType<typeof beginAnnotationTouch>>(null);

  function reset() {
    if (web) {
      Animated.timing(translation, {
        toValue: 0,
        duration: 150,
        useNativeDriver: false,
      }).start();
    } else {
      scroll.current?.scrollTo({ x: 0, animated: true });
    }
  }

  function start(event: GestureResponderEvent) {
    const { touches, target } = event.nativeEvent;
    touch.current = isWebLinkTarget(target)
      ? null
      : beginAnnotationTouch(touches, Dimensions.get("window").width, Date.now());
  }

  function move(event: GestureResponderEvent) {
    const x = moveAnnotationTouch(touch.current, event.nativeEvent.touches);
    translation.setValue(x);
  }

  function end(event: GestureResponderEvent) {
    const result = finishAnnotationTouch(
      touch.current,
      event.nativeEvent.changedTouches[0],
      Date.now(),
    );
    touch.current = null;
    reset();
    if (result === "open") onTrigger();
  }

  const { colors } = theme;
  const rail = (
    <View
      ref={markAnnotationChromeElement}
      pointerEvents="none"
      aria-hidden
      importantForAccessibility="no-hide-descendants"
      style={{ width: ACTION_WIDTH, alignItems: "center", justifyContent: "center" }}
    >
      <View
        style={{
          flexDirection: "row",
          gap: 4,
          alignItems: "center",
          paddingHorizontal: 11,
          paddingVertical: 5,
          borderRadius: 99,
          backgroundColor: colors.accent,
        }}
      >
        <Icon
          name={hasAnnotations ? "Pencil" : "MessageSquarePlus"}
          size={14}
          color={colors.accentForeground}
        />
        <Text
          selectable={false}
          style={{
            color: colors.accentForeground,
            fontSize: typeScale(theme, compact).badge,
            fontWeight: "600",
          }}
        >
          {hasAnnotations ? "编辑" : "批注"}
        </Text>
      </View>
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
          keyboardShouldPersistTaps="handled"
          onScrollEndDrag={({ nativeEvent }) => {
            reset();
            if (shouldOpenFromPull(nativeEvent.contentOffset.x, nativeEvent.velocity?.x ?? 0)) {
              onTrigger();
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
