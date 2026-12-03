/**
 * The panel's strip of tabs, measured: where to scroll it so a tab is in view with a little of its neighbours, and which
 * tab an arrow key goes to.
 */

/** Room left beside a tab brought into view, so the tab next to it shows there is more. */
export const TAB_ROOM = 28;

/**
 * Where the strip scrolls to for the tab at `left` of `width` to be in view, `room` clear of either edge where the
 * strip goes on; null when it is in view already.
 */
export function scrollToShow(left: number, width: number, scroll: number, view: number, total: number, room = TAB_ROOM): number | null {
  if (total <= view) return null;
  const start = left - (left > 0 ? room : 0);
  const end = left + width + (left + width < total ? room : 0);
  // Wider than the strip: its start is the part to see.
  if (end - start >= view || start < scroll) return Math.max(0, start);
  if (end > scroll + view) return Math.min(total - view, end - view);
  return null;
}

/** Whether the strip has tabs out of view before it and after it. */
export function moreAround(scroll: number, view: number, total: number): { before: boolean; after: boolean } {
  return { before: scroll > 1, after: scroll + view < total - 1 };
}

/** The tab an arrow, Home or End goes to from tab `at` of `count`, round the ends; null for any other key. */
export function tabFromKey(key: string, at: number, count: number): number | null {
  if (!count) return null;
  if (key === 'ArrowRight') return (at + 1) % count;
  if (key === 'ArrowLeft') return (at - 1 + count) % count;
  if (key === 'Home') return 0;
  if (key === 'End') return count - 1;
  return null;
}
