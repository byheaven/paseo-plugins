interface Size {
  width: number;
  height: number;
}

/** Narrower pages are phone screens, which say more as a whole than by their enlarged top. */
const PHONE_WIDTH = 600;
/** Past this share of its height a phone page is a long scroll, of which the start says the most. */
const TALLEST = 2.2;
/** How much of its width a very wide page may lose before it is shown whole instead. */
const MOST_CUT = 1.5;

/**
 * Where a page goes in a card. It fills the card from its top left corner, where its title is, and is cut off
 * below; a phone screen stands in the middle.
 */
export function placeCover(page: Size, card: Size): { scale: number; left: number; top: number } {
  const byWidth = card.width / page.width;
  const byHeight = card.height / Math.min(page.height, page.width * TALLEST);
  if (page.width < page.height && page.width <= PHONE_WIDTH) {
    return { scale: byHeight, left: (card.width - page.width * byHeight) / 2, top: 0 };
  }
  if (byHeight > byWidth * MOST_CUT) {
    return { scale: byWidth, left: 0, top: (card.height - page.height * byWidth) / 2 };
  }
  return { scale: Math.max(byWidth, byHeight), left: 0, top: 0 };
}
