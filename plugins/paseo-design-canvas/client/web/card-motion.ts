/** True where actions can wait for the pointer to come near. */
export function hasHover(): boolean {
  return typeof matchMedia === "function" && matchMedia("(hover: hover)").matches;
}

export interface CardMotion {
  /** To be called after every change: moves each card from where it was, and lets new ones appear. */
  settle(options: { animate: boolean }): void;
}

export function trackCards(grid: HTMLElement): CardMotion {
  let known = new Map<string, { x: number; y: number }>();
  return {
    settle({ animate }) {
      const next = new Map<string, { x: number; y: number }>();
      for (const card of grid.querySelectorAll<HTMLElement>(":scope > [data-card]")) {
        const key = card.dataset.card!;
        const at = { x: card.offsetLeft, y: card.offsetTop };
        next.set(key, at);
        if (!animate || known.size === 0) continue;
        const before = known.get(key);
        if (!before) {
          card.animate([{ opacity: 0, transform: "scale(.92)" }, { opacity: 1, transform: "none" }], { duration: 220, easing: "ease-out" });
        } else if (before.x !== at.x || before.y !== at.y) {
          card.animate(
            [{ transform: `translate(${before.x - at.x}px, ${before.y - at.y}px)` }, { transform: "none" }],
            { duration: 320, easing: "cubic-bezier(.2,.8,.2,1)" },
          );
        }
      }
      known = next;
    },
  };
}
