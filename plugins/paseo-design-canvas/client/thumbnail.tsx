import { HtmlFrame, Icon } from "@getpaseo/plugin/client/ui";
import { useEffect, useState } from "react";
import { Image, View } from "react-native";
import { placeCover } from "../shared/cover-placement";
import type { DesignCover } from "./cover";
import { PLUGIN_ICON_SVG } from "./icons";
import { isRenderableComponent } from "./layout-helper";

const FILL = { position: "absolute", top: 0, right: 0, bottom: 0, left: 0 } as const;

/**
 * The cover of a design: a picture of its first artboard, or that page scaled down when no computer could make
 * one. Until then, what this device kept from last time. A list of running pages would keep a processor busy.
 */
export function Thumbnail({
  cover: { image, kept },
  live = true,
  width,
  height,
  background,
  muted,
}: {
  cover: DesignCover;
  /** False while a card is far off screen, so only the visible ones hold a page in memory. */
  live?: boolean;
  width: number;
  height: number;
  background: string;
  muted: string;
}) {
  const picture = image?.dataUrl ?? null;
  const page = isRenderableComponent(HtmlFrame) ? image?.page : null;
  const card = { width, height };
  return (
    <View style={{ ...card, overflow: "hidden", backgroundColor: background }}>
      {picture ? (
        <PlacedImage uri={picture} pageWidth={image?.pageWidth ?? null} card={card} />
      ) : page ? (
        <PlacedPage page={page} card={card} live={live} />
      ) : kept ? (
        <PlacedImage uri={kept.dataUrl} pageWidth={kept.pageWidth} card={card} />
      ) : (
        <View style={[FILL, { alignItems: "center", justifyContent: "center", opacity: 0.45 }]}>
          <Icon icon={{ svg: PLUGIN_ICON_SVG }} size={26} color={muted} />
        </View>
      )}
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
