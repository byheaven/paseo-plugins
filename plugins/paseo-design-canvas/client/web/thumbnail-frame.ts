import { placeCover } from "../cover-placement";
import { buildSrcdoc } from "./runtime";

export interface ThumbnailFrameInput {
  host: HTMLElement;
  html: string;
  pageWidth: number;
  pageHeight: number | null;
  width: number;
  height: number;
  /** When true (e.g. untrusted remote covers), strips scripts and enforces `sandbox=""`. */
  staticOnly?: boolean;
  onDrawn?: () => void;
}

export interface ThumbnailFrameHandle {
  /** Updates iframe scale and position in place on pure container resize (zero reload flash). */
  updateSize(width: number, height: number): void;
  destroy(): void;
}

function applyFrameLayout(
  frame: HTMLIFrameElement,
  pageWidth: number,
  pageHeight: number | null,
  width: number,
  height: number,
): void {
  if (pageWidth <= 0 || width <= 0 || height <= 0) return;
  const frameHeight = pageHeight ?? Math.round((pageWidth * height) / width);
  if (frameHeight <= 0) return;
  const { scale, left, top } = placeCover({ width: pageWidth, height: frameHeight }, { width, height });
  Object.assign(frame.style, {
    position: "absolute",
    left: `${left}px`,
    top: `${top}px`,
    width: `${pageWidth}px`,
    height: `${frameHeight}px`,
    border: "0",
    transform: `scale(${scale})`,
    transformOrigin: "0 0",
    pointerEvents: "none",
    background: "transparent",
  });
}

/**
 * Mounts an isolated, non-interactive iframe thumbnail on web. Callers must destroy and remount
 * whenever `html`, `pageWidth`, `pageHeight`, or `staticOnly` changes so sandbox boundaries stay
 * immutable; pure container size changes reuse the live iframe via `updateSize` (H7).
 */
export function mountThumbnailFrame(input: ThumbnailFrameInput): ThumbnailFrameHandle {
  const { host, html, pageWidth, pageHeight, width, height, staticOnly } = input;
  const frame = host.ownerDocument.createElement("iframe");
  // No allow-same-origin: the design runs in an opaque origin and cannot reach Paseo.
  // Remote covers go further and disable all scripts (`sandbox=""`).
  frame.setAttribute("sandbox", staticOnly ? "" : "allow-scripts");
  frame.setAttribute("tabindex", "-1");
  frame.setAttribute("aria-hidden", "true");
  frame.setAttribute("loading", "lazy");
  applyFrameLayout(frame, pageWidth, pageHeight, width, height);
  if (input.onDrawn) frame.addEventListener("load", input.onDrawn, { once: true });
  frame.srcdoc = staticOnly ? html : buildSrcdoc(html);
  host.append(frame);
  return {
    updateSize(nextWidth: number, nextHeight: number) {
      applyFrameLayout(frame, pageWidth, pageHeight, nextWidth, nextHeight);
    },
    destroy() {
      frame.remove();
    },
  };
}
