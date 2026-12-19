import { useEffect, useRef } from "react";
import { Platform, View } from "react-native";
import type { ArtboardView } from "../shared/rpc";
import { mountThumbnailFrame } from "./web/thumbnail-frame";

/**
 * A design's first artboard drawn small, as the page itself in a sandboxed frame. Fixed-height
 * artboards are fitted whole; full-length pages show their top. Web only: native draws the box.
 */
export function Thumbnail({
  cover,
  width,
  height,
  background,
}: {
  cover: ArtboardView | null;
  width: number;
  height: number;
  background: string;
}) {
  const hostRef = useRef<View>(null);
  const html = cover?.html ?? null;
  const pageWidth = cover?.width ?? 0;
  const pageHeight = cover?.height ?? null;

  useEffect(() => {
    if (Platform.OS !== "web" || !html || width <= 0 || height <= 0) return;
    const host = hostRef.current as unknown as HTMLElement | null;
    if (!host) return;
    return mountThumbnailFrame({ host, html, pageWidth, pageHeight, width, height });
  }, [html, pageWidth, pageHeight, width, height]);

  return <View ref={hostRef} style={{ width, height, overflow: "hidden", backgroundColor: background }} />;
}
