import { HtmlFrame, Icon } from "@getpaseo/plugin/client/ui";
import { useEffect, useRef } from "react";
import { Image, Platform, Text, View } from "react-native";
import type { DesignCover } from "./cover";
import { PLUGIN_ICON_SVG } from "./icons";
import { isRenderableComponent } from "./layout-helper";
import { mountThumbnailFrame, type ThumbnailFrameHandle } from "./web/thumbnail-frame";

/**
 * Renders a design's first artboard cover:
 * - On Web: lightweight isolated sandboxed iframe scaled to fit (reusing the iframe on pure
 *   container resize while recreating cleanly whenever HTML, dimensions, or sandbox policy change).
 * - On Native (iOS/Android): a server-rendered PNG, else the page itself scaled down, else a
 *   clean typographic metadata card while loading.
 */
export function Thumbnail({
  cover: { artboard: cover, image },
  live = true,
  forceStaticOnly,
  width,
  height,
  background,
  foreground,
  muted,
  border,
  kindLabel,
  artboardsLabel,
}: {
  cover: DesignCover;
  /** False while a phone card is far off screen, so only the visible ones hold a page in memory. */
  live?: boolean;
  /** Enforces `sandbox=""` even when an older daemon omits `cover.staticOnly` on remote designs. */
  forceStaticOnly?: boolean;
  width: number;
  height: number;
  background: string;
  foreground?: string;
  muted?: string;
  border?: string;
  kindLabel?: string | null;
  artboardsLabel?: string | null;
}) {
  const hostRef = useRef<View>(null);
  const frameRef = useRef<ThumbnailFrameHandle | null>(null);
  const sizeRef = useRef({ width, height });
  sizeRef.current = { width, height };

  const html = cover?.html ?? null;
  const pageWidth = cover?.width ?? 0;
  const pageHeight = cover?.height ?? null;
  const staticOnly = Boolean(forceStaticOnly || cover?.staticOnly);

  // Mount/recreate iframe ONLY when content or sandbox policy changes (never on pure resize).
  useEffect(() => {
    if (Platform.OS !== "web" || !html || pageWidth <= 0) {
      frameRef.current?.destroy();
      frameRef.current = null;
      return;
    }
    const host = hostRef.current as unknown as HTMLElement | null;
    if (!host) return;
    const handle = mountThumbnailFrame({
      host,
      html,
      pageWidth,
      pageHeight,
      width: sizeRef.current.width,
      height: sizeRef.current.height,
      staticOnly,
    });
    frameRef.current = handle;
    return () => {
      handle.destroy();
      if (frameRef.current === handle) frameRef.current = null;
    };
  }, [html, pageWidth, pageHeight, staticOnly]);

  // Pure container resize updates transform in place with zero iframe reload flicker.
  useEffect(() => {
    if (Platform.OS !== "web" || width <= 0 || height <= 0) return;
    frameRef.current?.updateSize(width, height);
  }, [width, height]);

  if (Platform.OS !== "web") {
    if (image?.dataUrl) {
      return (
        <View style={{ width, height, overflow: "hidden", backgroundColor: background }}>
          <Image source={{ uri: image.dataUrl }} style={{ width, height }} resizeMode="contain" />
        </View>
      );
    }
    const page = image?.page;
    if (page && isRenderableComponent(HtmlFrame)) {
      const scale = Math.min(width / page.width, height / page.height);
      return (
        <View style={{ width, height, overflow: "hidden", backgroundColor: background }}>
          <View
            pointerEvents="none"
            style={{
              position: "absolute",
              left: (width - page.width * scale) / 2,
              top: (height - page.height * scale) / 2,
              width: page.width,
              height: page.height,
              transform: [{ scale }],
              transformOrigin: "top left",
            }}
          >
            <HtmlFrame html={page.html} autoHeight={false} height={page.height} scrollEnabled={false} active={live} />
          </View>
        </View>
      );
    }
    return (
      <View
        style={{
          width,
          height,
          overflow: "hidden",
          backgroundColor: background,
          padding: 16,
          justifyContent: "space-between",
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
          <View
            style={{
              width: 30,
              height: 30,
              borderRadius: 8,
              borderWidth: 1,
              borderColor: border ?? "rgba(128,128,128,0.22)",
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <Icon icon={{ svg: PLUGIN_ICON_SVG }} size={16} color={muted ?? "#888"} />
          </View>
          {kindLabel ? (
            <View
              style={{
                paddingHorizontal: 8,
                paddingVertical: 3,
                borderRadius: 6,
                borderWidth: 1,
                borderColor: border ?? "rgba(128,128,128,0.22)",
              }}
            >
              <Text style={{ color: muted ?? "#888", fontSize: 11, fontWeight: "500" }}>{kindLabel}</Text>
            </View>
          ) : null}
        </View>
        {artboardsLabel ? (
          <Text style={{ color: foreground ?? muted ?? "#666", fontSize: 12, fontWeight: "500", opacity: 0.72 }}>
            {artboardsLabel}
          </Text>
        ) : null}
      </View>
    );
  }

  return <View ref={hostRef} style={{ width, height, overflow: "hidden", backgroundColor: background }} />;
}
