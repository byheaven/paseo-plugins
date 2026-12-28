import { HtmlFrame, Icon } from "@getpaseo/plugin/client/ui";
import { useEffect, useRef, useState } from "react";
import { Image, Platform, View } from "react-native";
import type { DesignCover } from "./cover";
import { placeCover } from "./cover-placement";
import { PLUGIN_ICON_SVG } from "./icons";
import { isRenderableComponent } from "./layout-helper";
import { mountThumbnailFrame, type ThumbnailFrameHandle } from "./web/thumbnail-frame";

const FILL = { position: "absolute", top: 0, right: 0, bottom: 0, left: 0 } as const;

/**
 * The cover of a design: in a browser the first artboard itself, in a frame that cannot reach Paseo; on a
 * phone a picture of it, or the page scaled down. Until then, what this device kept from last time.
 */
export function Thumbnail({
  cover: { artboard, image, kept },
  live = true,
  forceStaticOnly,
  width,
  height,
  background,
  muted,
}: {
  cover: DesignCover;
  /** False while a phone card is far off screen, so only the visible ones hold a page in memory. */
  live?: boolean;
  /** Enforces `sandbox=""` even when an older daemon omits `cover.staticOnly` on remote designs. */
  forceStaticOnly?: boolean;
  width: number;
  height: number;
  background: string;
  muted: string;
}) {
  const hostRef = useRef<View>(null);
  const frameRef = useRef<ThumbnailFrameHandle | null>(null);
  const sizeRef = useRef({ width, height });
  sizeRef.current = { width, height };
  const [drawnHtml, setDrawnHtml] = useState<string | null>(null);

  const html = artboard?.html ?? null;
  const pageWidth = artboard?.width ?? 0;
  const pageHeight = artboard?.height ?? null;
  const staticOnly = Boolean(forceStaticOnly || artboard?.staticOnly);

  // A new frame ONLY when content or sandbox policy changes, never on pure resize.
  useEffect(() => {
    if (Platform.OS !== "web" || !html || pageWidth <= 0) return;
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
      onDrawn: () => setDrawnHtml(html),
    });
    frameRef.current = handle;
    return () => {
      handle.destroy();
      if (frameRef.current === handle) frameRef.current = null;
    };
  }, [html, pageWidth, pageHeight, staticOnly]);

  useEffect(() => {
    if (width > 0 && height > 0) frameRef.current?.updateSize(width, height);
  }, [width, height]);

  const picture = image?.dataUrl ?? null;
  const page = isRenderableComponent(HtmlFrame) ? image?.page : null;
  const isDrawn = Platform.OS === "web" ? html !== null && drawnHtml === html : Boolean(picture || page);
  const card = { width, height };
  return (
    <View style={{ ...card, overflow: "hidden", backgroundColor: background }}>
      {isDrawn ? null : kept ? (
        <PlacedImage uri={kept.dataUrl} pageWidth={kept.pageWidth} card={card} />
      ) : (
        <View style={[FILL, { alignItems: "center", justifyContent: "center", opacity: 0.45 }]}>
          <Icon icon={{ svg: PLUGIN_ICON_SVG }} size={26} color={muted} />
        </View>
      )}
      {Platform.OS === "web" ? (
        <View ref={hostRef} style={FILL} />
      ) : picture ? (
        <PlacedImage uri={picture} pageWidth={image?.pageWidth ?? null} card={card} />
      ) : page ? (
        <PlacedPage page={page} card={card} live={live} />
      ) : null}
    </View>
  );
}

function PlacedImage({
  uri,
  pageWidth,
  card,
}: {
  uri: string;
  pageWidth: number | null;
  card: { width: number; height: number };
}) {
  const [size, setSize] = useState<{ width: number; height: number } | null>(null);
  useEffect(() => {
    let isGone = false;
    Image.getSize(
      uri,
      (width, height) => {
        if (!isGone && width > 0 && height > 0) setSize({ width, height });
      },
      () => {},
    );
    return () => {
      isGone = true;
    };
  }, [uri]);
  if (!size) return null;
  const page = pageWidth ? { width: pageWidth, height: (pageWidth * size.height) / size.width } : size;
  const { scale, left, top } = placeCover(page, card);
  return (
    <Image
      source={{ uri }}
      style={{ position: "absolute", left, top, width: page.width * scale, height: page.height * scale }}
      resizeMode="stretch"
    />
  );
}

function PlacedPage({
  page,
  card,
  live,
}: {
  page: { html: string; width: number; height: number };
  card: { width: number; height: number };
  live: boolean;
}) {
  const { scale, left, top } = placeCover(page, card);
  return (
    <View
      pointerEvents="none"
      style={{
        position: "absolute",
        left,
        top,
        width: page.width,
        height: page.height,
        transform: [{ scale }],
        transformOrigin: "top left",
      }}
    >
      <HtmlFrame html={page.html} autoHeight={false} height={page.height} scrollEnabled={false} active={live} />
    </View>
  );
}
