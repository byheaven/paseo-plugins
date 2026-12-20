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
}

/** Mounts an isolated, non-interactive iframe thumbnail on web. Returns a cleanup function. */
export function mountThumbnailFrame(input: ThumbnailFrameInput): () => void {
  const { host, html, pageWidth, pageHeight, width, height, staticOnly } = input;
  const frameHeight = pageHeight ?? Math.round((pageWidth * height) / width);
  const scale = Math.min(width / pageWidth, height / frameHeight);
  const frame = host.ownerDocument.createElement("iframe");
  // No allow-same-origin: the design runs in an opaque origin and cannot reach Paseo.
  // Remote covers go further and disable all scripts (`sandbox=""`).
  frame.setAttribute("sandbox", staticOnly ? "" : "allow-scripts");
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
    background: "transparent",
  });
  frame.srcdoc = staticOnly ? html : buildSrcdoc(html);
  host.append(frame);
  return () => frame.remove();
}
