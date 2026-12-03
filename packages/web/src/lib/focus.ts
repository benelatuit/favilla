/**
 * One focus at a time. A list or menu shows its highlighted row, the one focus style it has, only where the keys or
 * the pointer put it: a menu opened by a click starts with no row lit, one opened from the keys starts on the chosen
 * row, the way the browser decides whether a ring shows (:focus-visible). What is chosen keeps its quieter mark (a
 * check, a heavier name), which never looks like the focus.
 */

import { useLayoutEffect } from 'react';

let keys = false;
// The last element outside every layer (popover, sheet, dialog) that had the focus: where the keys go back to when a
// layer opened from another layer closes, since the one it opened from is gone by then.
let outside: HTMLElement | null = null;
const LAYER = '.popover, .scrim, [role="dialog"], [role="alertdialog"], [role="menu"]';

if (typeof document !== 'undefined') {
  document.addEventListener('focusin', (e) => {
    if (e.target instanceof HTMLElement && !e.target.closest(LAYER)) outside = e.target;
  }, true);
  // Capture, so the record is made before any handler opens something on the same event. A modifier alone is not
  // a move by the keys: Shift held over a click would otherwise count as one.
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Shift' && e.key !== 'Control' && e.key !== 'Alt' && e.key !== 'Meta') keys = true;
  }, true);
  document.addEventListener('pointerdown', () => (keys = false), true);
}

/**
 * Gives the keys back, when a layer (the palette, the settings, a sheet, a dialog) closes, to what had them when it
 * opened, or to the last place outside the layers: closing never drops the focus to the page, so the next Tab and a
 * screen reader go on from where the person was. Nothing moves when the close put the focus somewhere itself, and a
 * text field is not refocused on a touch screen, where that would bring the keyboard up.
 */
export function useReturnFocus(open = true): void {
  useLayoutEffect(() => {
    if (!open) return;
    const held = document.activeElement;
    const opener = held instanceof HTMLElement && held !== document.body && !held.closest(LAYER) ? held : null;
    return () => {
      requestAnimationFrame(() => {
        const now = document.activeElement;
        if (now && now !== document.body) return;
        const back = [opener, outside].find((el) => el?.isConnected);
        if (!back || (!typeAhead() && back.matches('input, textarea, [contenteditable="true"]'))) return;
        back.focus({ preventScroll: true });
      });
    };
  }, [open]);
}

/** Whether the last move was made with the keys. */
export const byKeys = () => keys;

/**
 * Whether a surface that opens with a search may put the focus in it, so typing filters at once: only with a fine
 * pointer, since on a touch screen the focus brings the keyboard up over the list it filters.
 */
export const typeAhead = () => typeof matchMedia === 'function' && matchMedia('(pointer: fine)').matches;

/**
 * The row under the pointer takes the keyboard focus when something else in the same list holds it (a row or a group's
 * heading reached with Tab), so the lit row and the ring are always on one element and Enter acts on the row that is
 * lit. A search field above the list keeps the focus: it is not in the list.
 */
export function pointTo(row: HTMLElement): void {
  const held = document.activeElement;
  if (held instanceof HTMLElement && held !== row && row.parentElement?.closest('[role="listbox"], ul')?.contains(held)) {
    row.focus({ preventScroll: true });
  }
}

/**
 * Whether a row that loses the focus gives it to something that is not a row of its list (a group's heading, the
 * search, the page): then no row stays lit beside the new focus.
 */
export function leftRows(e: { currentTarget: HTMLElement; relatedTarget: EventTarget | null }): boolean {
  const to = e.relatedTarget;
  const list = e.currentTarget.parentElement?.closest('[role="listbox"], ul');
  return !(to instanceof HTMLElement && to.classList.contains('menu-item') && !!list?.contains(to));
}

/** The row a list's arrow keys light first: the chosen one when there is one, else the first or the last. */
export function firstStep(active: number, dir: 1 | -1, count: number, chosen: number): number {
  if (!count) return -1;
  if (active < 0) return chosen >= 0 && chosen < count ? chosen : dir > 0 ? 0 : count - 1;
  return Math.max(0, Math.min(count - 1, active + dir));
}
