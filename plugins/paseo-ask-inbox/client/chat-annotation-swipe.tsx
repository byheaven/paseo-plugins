import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import { useRef, useState, type ReactNode } from "react";
import {
  Animated,
  Dimensions,
  Platform,
  Pressable,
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
  showAction,
  onTap,
  onTrigger,
  children,
}: {
  hasAnnotations: boolean;
  theme: PluginTheme;
  compact: boolean;
  showAction: boolean;
  onTap: () => void;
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
    if (web) translation.setValue(x);
  }

  function end(event: GestureResponderEvent) {
    const result = finishAnnotationTouch(
      touch.current,
      event.nativeEvent.changedTouches[0],
      Date.now()
    );
    touch.current = null;
    if (result === "reveal") onTap();
    if (web && result === "open") onTrigger();
    else if (web) reset();
  }

  const { colors } = theme;
  const cue = (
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
  );
  const rail = (
    <View
      ref={markAnnotationChromeElement}
      pointerEvents="none"
      aria-hidden
      importantForAccessibility="no-hide-descendants"
      style={{ width: ACTION_WIDTH, alignItems: "center", justifyContent: "center" }}
    >
      {cue}
    </View>
  );

  const prose = (
    <View
      style={{ width: web ? "100%" : width, flexShrink: 0 }}
      onTouchStart={start}
      onTouchMove={move}
      onTouchEnd={end}
      onTouchCancel={() => {
        touch.current = null;
        if (web) reset();
      }}
    >
      {children}
    </View>
  );

  // Only the SDK's horizontal scroller coordinates with Paseo's native panel gestures.
  return (
    <View onLayout={web ? undefined : ({ nativeEvent }) => setWidth(nativeEvent.layout.width)}>
      {web ? (
        <View style={{ overflow: "hidden" }}>
          <Animated.View style={{ flexDirection: "row", transform: [{ translateX: translation }] }}>
            {prose}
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
          onScrollBeginDrag={() => {
            touch.current = null;
          }}
          onScrollEndDrag={({ nativeEvent }) => {
            if (shouldOpenFromPull(nativeEvent.contentOffset.x, nativeEvent.velocity?.x ?? 0)) {
              onTrigger();
            } else {
              reset();
            }
          }}
        >
          {prose}
          {rail}
        </ScrollView>
      ) : (
        children
      )}
      {showAction ? (
        <Pressable
          ref={markAnnotationChromeElement}
          accessibilityRole="button"
          accessibilityLabel={hasAnnotations ? "编辑这段批注" : "批注这段"}
          testID="chat-block-touch-action"
          onPress={onTrigger}
          style={({ pressed }) => ({
            alignSelf: "flex-end",
            minHeight: 44,
            minWidth: ACTION_WIDTH,
            alignItems: "center",
            justifyContent: "center",
            opacity: pressed ? 0.8 : 1,
          })}
        >
          {cue}
        </Pressable>
      ) : null}
    </View>
  );
}
