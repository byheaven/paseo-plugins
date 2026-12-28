import { ScrollView } from "@getpaseo/plugin/client/ui";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { type GestureResponderEvent, type NativeScrollEvent, type NativeSyntheticEvent, Platform, type ScrollView as Scroller, type StyleProp, View, type ViewStyle } from "react-native";

export interface Point {
  x: number;
  y: number;
}

interface Size {
  width: number;
  height: number;
}

/** How far each way the scroller has room, in sizes of the area. */
const ROOM = 2;
/** The scroller takes over at once; if it has not after this long, the touch was taken by something else. */
const TAKEOVER_MS = 200;
const FILL = { position: "absolute", top: 0, right: 0, bottom: 0, left: 0 } as const;

/**
 * Something to drag over, with points measured from its top left corner.
 *
 * In the phone app a sideways drag anywhere opens Paseo's sidebar and takes the touch away, whatever the view
 * under the finger answers. Only a sideways scroller of Paseo's own is spared. So an empty one lies over the
 * area there. On an iPhone it takes the touch as well once it scrolls, and how far it scrolled is the drag.
 */
export function DragArea({
  testID,
  style,
  onStart,
  onMove,
  onEnd,
  children,
}: {
  testID: string;
  style: StyleProp<ViewStyle>;
  onStart: (point: Point, area: Size) => void;
  onMove: (point: Point, area: Size) => void;
  /** Null when the drag was taken away. */
  onEnd: (point: Point | null, area: Size) => void;
  children: ReactNode;
}) {
  const area = useRef<View>(null);
  const scroller = useRef<Scroller>(null);
  const corner = useRef<Point>({ x: 0, y: 0 });
  const touch = useRef<Point>({ x: 0, y: 0 });
  const scrolledFrom = useRef<Point | null>(null);
  const takeover = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [size, setSize] = useState<Size>({ width: 0, height: 0 });

  const settle = () => {
    if (takeover.current) clearTimeout(takeover.current);
    takeover.current = null;
  };
  useEffect(() => settle, []);

  const measure = () =>
    area.current?.measureInWindow((x, y, width) => {
      if (width > 0) corner.current = { x, y };
    });
  const at = ({ nativeEvent }: GestureResponderEvent): Point =>
    (touch.current = { x: nativeEvent.pageX - corner.current.x, y: nativeEvent.pageY - corner.current.y });
  const scrolledTo = ({ nativeEvent: { contentOffset } }: NativeSyntheticEvent<NativeScrollEvent>, from: Point): Point => ({
    x: touch.current.x + from.x - contentOffset.x,
    y: touch.current.y + from.y - contentOffset.y,
  });

  const middle = { x: size.width * ROOM, y: size.height * ROOM };
  return (
    <View
      ref={area}
      testID={testID}
      onLayout={({ nativeEvent: { layout } }) => {
        setSize({ width: layout.width, height: layout.height });
        measure();
      }}
      onStartShouldSetResponder={() => true}
      onResponderTerminationRequest={() => false}
      onResponderGrant={(event) => {
        measure();
        settle();
        scrolledFrom.current = null;
        onStart(at(event), size);
      }}
      onResponderMove={(event) => {
        if (!scrolledFrom.current) onMove(at(event), size);
      }}
      onResponderRelease={(event) => {
        if (!scrolledFrom.current) onEnd(at(event), size);
      }}
      onResponderTerminate={() => {
        if (scrolledFrom.current) return;
        settle();
        takeover.current = setTimeout(() => onEnd(null, size), Platform.OS === "ios" ? TAKEOVER_MS : 0);
      }}
      style={style}
    >
      {Platform.OS === "web" || size.width === 0 ? null : (
        <ScrollView
          key={`${size.width}x${size.height}`}
          ref={scroller}
          horizontal
          // On Android one that cannot scroll is spared too, and leaves the touch where it is.
          scrollEnabled={Platform.OS === "ios"}
          contentOffset={middle}
          decelerationRate={0}
          bounces={false}
          scrollsToTop={false}
          showsHorizontalScrollIndicator={false}
          showsVerticalScrollIndicator={false}
          scrollEventThrottle={16}
          onScrollBeginDrag={({ nativeEvent }) => {
            settle();
            scrolledFrom.current = nativeEvent.contentOffset;
          }}
          onScroll={(event) => {
            if (scrolledFrom.current) onMove(scrolledTo(event, scrolledFrom.current), size);
          }}
          onScrollEndDrag={(event) => {
            if (!scrolledFrom.current) return;
            onEnd(scrolledTo(event, scrolledFrom.current), size);
            scrolledFrom.current = null;
            scroller.current?.scrollTo({ ...middle, animated: false });
          }}
          style={FILL}
          contentContainerStyle={{ width: size.width * (2 * ROOM + 1), height: size.height * (2 * ROOM + 1) }}
        >
          {null}
        </ScrollView>
      )}
      {children}
    </View>
  );
}

/** Where a sideways drag still opens Paseo's sidebar over a page. */
const EDGE = 16;

/** The same for a page that hears its touches itself: they stay with it, except at the edges of the screen. */
export function PageDrags({ children }: { children: ReactNode }) {
  if (Platform.OS === "web") return children;
  return (
    <View style={{ flex: 1 }}>
      <ScrollView horizontal scrollEnabled={false} style={{ flex: 1 }} contentContainerStyle={{ width: "100%" }}>
        {children}
      </ScrollView>
      <View collapsable={false} style={[FILL, { right: undefined, width: EDGE }]} />
      <View collapsable={false} style={[FILL, { left: undefined, width: EDGE }]} />
    </View>
  );
}
