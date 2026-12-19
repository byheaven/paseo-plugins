import { buildSrcdoc } from "./runtime";

export interface ThumbnailFrameInput {
  host: HTMLElement;
  html: string;
  pageWidth: number;
  pageHeight: number | null;
  width: number;
  height: number;
}

/** Mounts an isolated, non-interactive iframe thumbnail on web. Returns a cleanup function. */
export function mountThumbnailFrame(input: ThumbnailFrameInput): () => void {
  const { host, html, pageWidth, pageHeight, width, height } = input;
  const frameHeight = pageHeight ?? Math.round((pageWidth * height) / width);
  const scale = Math.min(width / pageWidth, height / frameHeight);
  const frame = host.ownerDocument.createElement("iframe");
  // No allow-same-origin: the design runs in an opaque origin and cannot reach Paseo.
  frame.setAttribute("sandbox", "allow-scripts");
  frame.setAttribute("tabindex", "-1");
  frame.setAttribute("aria-hidden", "true");
  frame.setAttribute("loading", "lazy");
  Object.assign(frame.style, {
    position: "absolute",
    left: `${(width - pageWidth * scale) / 2}px`,
    top: `${(height - frameHeight * scale) / 2}px`,
    width: `${pageWidth}px`,
    height: `${frameHeight}px`,
    border: "0",
    transform: `scale(${scale})`,
    transformOrigin: "0 0",
    pointerEvents: "none",
    background: "white",
  });
  frame.srcdoc = buildSrcdoc(html);
  host.append(frame);
  return () => frame.remove();
}
