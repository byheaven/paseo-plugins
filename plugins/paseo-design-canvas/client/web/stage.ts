import type { PlayerCommand, PlayerEvent } from "./video-page";
import { playerPage } from "./video-page";

export interface PlayerFrameHandle {
  send(command: PlayerCommand): void;
  destroy(): void;
}

/** The player in a frame of an origin of its own, which takes the bytes as they are instead of as text. */
export function mountPlayerFrame(host: HTMLElement, onEvent: (event: PlayerEvent) => void): PlayerFrameHandle {
  const doc = host.ownerDocument;
  const win = doc.defaultView!;
  const frame = doc.createElement("iframe");
  frame.setAttribute("sandbox", "allow-scripts");
  frame.setAttribute("allow", "autoplay");
  frame.dataset.testid = "design-canvas-player";
  Object.assign(frame.style, { position: "absolute", inset: "0", width: "100%", height: "100%", border: "0", background: "#101113" });
  const listen = (event: MessageEvent) => {
    if (event.source === frame.contentWindow) onEvent(event.data as PlayerEvent);
  };
  win.addEventListener("message", listen);
  frame.srcdoc = playerPage({ withPolicy: true });
  host.append(frame);
  return {
    send(command) {
      const moved = command.type === "bytes" && typeof command.data !== "string" ? [command.data] : [];
      frame.contentWindow?.postMessage(command, "*", moved);
    },
    destroy() {
      win.removeEventListener("message", listen);
      frame.remove();
    },
  };
}

const TYPING = "input, textarea, select, [contenteditable='true']";

/** Keys anywhere on the page while the stage is on it, except where the user types. */
export function listenStageKeys(root: HTMLElement, onKey: (key: string, shift: boolean) => boolean): () => void {
  const doc = root.ownerDocument;
  const win = doc.defaultView!;
  const keydown = (event: KeyboardEvent) => {
    if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || event.isComposing) return;
    // The app hides a page that was left rather than removing it.
    if (root.offsetParent === null && doc.fullscreenElement !== root) return;
    const target = event.target as HTMLElement | null;
    if (target?.closest?.(TYPING)) return;
    if (event.key === " " && target?.closest?.("button, [role='button'], [role='slider']")) return;
    if (onKey(event.key, event.shiftKey)) event.preventDefault();
  };
  // A button that was clicked would otherwise keep the focus and answer the space bar instead of the player.
  const click = (event: MouseEvent) => {
    if (event.detail > 0 && doc.activeElement instanceof win.HTMLElement && !doc.activeElement.matches(TYPING)) {
      if (root.contains(doc.activeElement)) doc.activeElement.blur();
    }
  };
  win.addEventListener("keydown", keydown);
  root.addEventListener("click", click);
  return () => {
    win.removeEventListener("keydown", keydown);
    root.removeEventListener("click", click);
  };
}

export function toggleFullscreen(root: HTMLElement): void {
  const doc = root.ownerDocument;
  if (doc.fullscreenElement) void doc.exitFullscreen();
  else void root.requestFullscreen?.().catch(() => {});
}

export function isOnScreen(node: HTMLElement | null): boolean {
  return node !== null && node.offsetParent !== null && node.ownerDocument.visibilityState === "visible";
}

/** The app hides a page or tab that was left, where a clip would otherwise play on unseen. */
export function whenHidden(node: HTMLElement, onHidden: () => void): () => void {
  const observer = new IntersectionObserver((entries) => {
    if (!entries.at(-1)?.isIntersecting) onHidden();
  });
  observer.observe(node);
  return () => observer.disconnect();
}
