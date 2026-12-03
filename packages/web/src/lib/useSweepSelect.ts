import { useEffect, useSyncExternalStore, type RefObject } from 'react';
import { getState } from './store';

/**
 * Choosing several sessions of one folder in the sidebar, to fold them into a group: a long press on a row and a drag
 * up or down sweeps over the rows, Ctrl or ⌘ and a click toggles one, Shift and a click takes a run of them, and
 * while choosing a plain click toggles a row instead of opening it. A short click opens the session as it always did:
 * nothing here waits on it or delays it.
 */

export interface Selection {
  selecting: boolean;
  /** The folder (folderKey) the chosen sessions are in: a choice is one folder's. */
  folder: string | null;
  ids: ReadonlySet<string>;
  /** Where a Shift click's run starts: the row last clicked or pressed. */
  anchor: string | null;
}

const NONE: Selection = { selecting: false, folder: null, ids: new Set(), anchor: null };
let selection: Selection = NONE;
const listeners = new Set<() => void>();

export const getSelection = (): Selection => selection;

export function setSelection(next: Selection): void {
  if (next === selection) return;
  selection = next;
  for (const l of listeners) l();
}

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => void listeners.delete(l);
};

/** A part of the choice, for a component: a row reads only whether it is chosen, so a sweep redraws the rows it changes. */
export function useSelection<T>(select: (s: Selection) => T): T {
  return useSyncExternalStore(subscribe, () => select(selection), () => select(NONE));
}

/** Start choosing in a folder with one session chosen (the menu's "Select sessions"). */
export function beginSelection(id: string, folder: string): void {
  setSelection({ selecting: true, folder, ids: new Set([id]), anchor: id });
}

export function endSelection(): void {
  setSelection(NONE);
}

/** Choose or let go of one session; in another folder than the choice, the choice starts over there. */
export function toggleSelected(id: string, folder: string): void {
  const s = selection;
  if (!s.selecting || s.folder !== folder) return beginSelection(id, folder);
  const ids = new Set(s.ids);
  if (!ids.delete(id)) ids.add(id);
  setSelection({ ...s, ids, anchor: id });
}

/** Choose these sessions of the folder, or let them all go when every one is chosen already. */
export function chooseAll(ids: readonly string[], folder: string): void {
  const s = selection;
  const every = s.folder === folder && ids.length > 0 && ids.every((id) => s.ids.has(id));
  setSelection({ selecting: true, folder, ids: every ? new Set() : new Set(ids), anchor: s.anchor });
}

/** How long a press rests before it starts a sweep; a finger waits longer, as its press is also the start of a scroll. */
export const HOLD_MS = 200;
export const TOUCH_HOLD_MS = 260;
/** A mouse held this long that reaches another row has meant to sweep: it starts at once, without the rest of the wait. */
export const QUICK_SWEEP_MS = 110;
/** A finger that moves this far before its wait is over is scrolling. */
const SLOP = 8;
/** Near the list's top or bottom edge, a sweep scrolls the list on. */
const EDGE = 36;
/** Most a sweep scrolls in a frame, at or past the edge. */
const MOST = 18;
/** Parts of a row that do their own thing on a press: no sweep starts on them. */
const OWN = 'button.side-more, button.side-tree-toggle, .side-bundle-head, input.side-rename';
/** A click as late as this after a sweep ends is the browser's click for the release, which must open nothing. */
const RELEASE_CLICK_MS = 600;

interface Press {
  id: string;
  folder: string;
  pointerId: number;
  type: string;
  x: number;
  y: number;
  at: number;
  timer: ReturnType<typeof setTimeout>;
  /** The folder's rows as the press found them, for a mouse that reaches another row before its wait is over. */
  rows?: HTMLElement[];
}

interface Sweep {
  folder: string;
  ids: string[];
  /** Each row's top within the list's scrolled content, in DOM order. */
  tops: number[];
  anchor: number;
  base: ReadonlySet<string>;
  adding: boolean;
  y: number;
  last: number;
}

/** The row a press or click is on, unless it is on a part of the row with its own action. */
function rowOf(target: EventTarget | null): HTMLElement | null {
  const el = target instanceof Element ? target : null;
  if (!el || el.closest(OWN)) return null;
  const row = el.closest<HTMLElement>('[data-select-id]');
  return row?.dataset.folderKey ? row : null;
}

/** The folder's rows in the list, in the order they are drawn: those inside an opened group too. */
export function folderRows(list: ParentNode, folder: string): HTMLElement[] {
  return [...list.querySelectorAll<HTMLElement>('[data-select-id]')].filter((el) => el.dataset.folderKey === folder);
}

/** The last row whose top is at or above `y`: above the first row it is the first, below the last the last. */
function rowAt(tops: readonly number[], y: number): number {
  let lo = 0;
  let hi = tops.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (tops[mid] <= y) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/**
 * The pointer side of choosing, on the sidebar's list. One set of listeners on the list for every row: a row carries
 * `data-select-id` and `data-folder-key`, and nothing else.
 */
export function useSweepSelect(listRef: RefObject<HTMLElement | null>): void {
  useEffect(() => {
    const list = listRef.current;
    if (!list) return;
    let press: Press | null = null;
    let sweep: Sweep | null = null;
    let frame = 0;
    let releasedAt = -Infinity;
    // Kept from the list's scroll events, so a move reads no layout.
    let scrollTop = list.scrollTop;
    let box = list.getBoundingClientRect();

    const contentY = (clientY: number) => clientY - box.top + scrollTop;

    const apply = () => {
      const s = sweep!;
      const at = rowAt(s.tops, contentY(s.y));
      if (at === s.last) return;
      s.last = at;
      const ids = new Set(s.base);
      for (let i = Math.min(s.anchor, at); i <= Math.max(s.anchor, at); i++) {
        if (s.adding) ids.add(s.ids[i]);
        else ids.delete(s.ids[i]);
      }
      setSelection({ selecting: true, folder: s.folder, ids, anchor: s.ids[s.anchor] });
    };

    // At the list's edge the list scrolls on, faster the further past it the pointer is, and the run follows it.
    const tick = () => {
      frame = 0;
      const s = sweep;
      if (!s) return;
      const over = s.y < box.top + EDGE ? s.y - (box.top + EDGE) : s.y > box.bottom - EDGE ? s.y - (box.bottom - EDGE) : 0;
      if (over) {
        const step = Math.sign(over) * Math.min(MOST, Math.ceil((Math.abs(over) / EDGE) * (MOST / 2)));
        const before = list.scrollTop;
        list.scrollTop = before + step;
        if (list.scrollTop !== before) {
          scrollTop = list.scrollTop;
          apply();
        }
      }
      frame = requestAnimationFrame(tick);
    };

    const start = () => {
      const p = press!;
      clearTimeout(p.timer);
      box = list.getBoundingClientRect();
      scrollTop = list.scrollTop;
      const rows = folderRows(list, p.folder);
      const ids = rows.map((el) => el.dataset.selectId!);
      const anchor = ids.indexOf(p.id);
      if (anchor < 0) return cancel();
      const was = selection.selecting && selection.folder === p.folder;
      const base = was ? selection.ids : new Set<string>();
      sweep = {
        folder: p.folder,
        ids,
        tops: rows.map((el) => contentY(el.getBoundingClientRect().top)),
        anchor,
        base,
        // Pressed on a chosen row while choosing, the sweep lets rows go; anywhere else it chooses them.
        adding: !(was && base.has(p.id)),
        y: p.y,
        last: -1,
      };
      list.classList.add('is-sweeping');
      window.getSelection()?.removeAllRanges();
      apply();
      frame = requestAnimationFrame(tick);
    };

    const cancel = () => {
      if (press) clearTimeout(press.timer);
      press = null;
      window.removeEventListener('pointermove', onMove, true);
      window.removeEventListener('pointerup', onUp, true);
      window.removeEventListener('pointercancel', onUp, true);
      window.removeEventListener('touchmove', onTouchMove, true);
    };

    const onMove = (e: PointerEvent) => {
      const p = press;
      if (!p || e.pointerId !== p.pointerId) return;
      if (sweep) {
        e.preventDefault();
        sweep.y = e.clientY;
        apply();
        return;
      }
      if (p.type === 'touch') {
        if (Math.hypot(e.clientX - p.x, e.clientY - p.y) > SLOP) cancel();
        return;
      }
      p.y = e.clientY;
      // A mouse that has held a moment and is already on another row of the folder: the sweep starts now.
      if (p.type === 'mouse' && performance.now() - p.at >= QUICK_SWEEP_MS) {
        const rows = (p.rows ??= folderRows(list, p.folder));
        const tops = rows.map((el) => el.getBoundingClientRect().top);
        const hit = rows[rowAt(tops, e.clientY)];
        if (hit && hit.dataset.selectId !== p.id) start();
      }
    };

    const onUp = (e: PointerEvent) => {
      if (!press || e.pointerId !== press.pointerId) return;
      if (sweep) {
        cancelAnimationFrame(frame);
        frame = 0;
        sweep = null;
        list.classList.remove('is-sweeping');
        releasedAt = performance.now();
      }
      cancel();
    };

    // A finger sweeping holds the list still: its moves would otherwise scroll it and end the sweep.
    const onTouchMove = (e: TouchEvent) => {
      if (sweep && e.cancelable) e.preventDefault();
    };

    const onDown = (e: PointerEvent) => {
      if (e.button !== 0 || press) return;
      const row = rowOf(e.target);
      if (!row) return;
      // A Shift click takes a run of rows, and must not select the text between them as well.
      if (e.shiftKey) e.preventDefault();
      const type = e.pointerType || 'mouse';
      press = {
        id: row.dataset.selectId!,
        folder: row.dataset.folderKey!,
        pointerId: e.pointerId,
        type,
        x: e.clientX,
        y: e.clientY,
        at: performance.now(),
        timer: setTimeout(start, type === 'touch' ? TOUCH_HOLD_MS : HOLD_MS),
      };
      window.addEventListener('pointermove', onMove, true);
      window.addEventListener('pointerup', onUp, true);
      window.addEventListener('pointercancel', onUp, true);
      if (type === 'touch') window.addEventListener('touchmove', onTouchMove, { capture: true, passive: false });
    };

    const stop = (e: Event) => {
      e.preventDefault();
      e.stopPropagation();
    };

    // A fresh press anywhere begins a new gesture; only the sweep release's own click inside the list is dropped.
    const onWindowDown = () => {
      releasedAt = -Infinity;
    };

    // The release of a sweep opens nothing: the browser's click for it inside the list is dropped.
    const onWindowClick = (e: MouseEvent) => {
      if (performance.now() - releasedAt > RELEASE_CLICK_MS) return;
      if (e.target instanceof Node && !list.contains(e.target)) return;
      releasedAt = -Infinity;
      stop(e);
    };

    const onClick = (e: MouseEvent) => {
      const row = rowOf(e.target);
      if (!row) return;
      const id = row.dataset.selectId!;
      const folder = row.dataset.folderKey!;
      if (e.ctrlKey || e.metaKey) {
        stop(e);
        return toggleSelected(id, folder);
      }
      if (e.shiftKey) {
        stop(e);
        const s = selection;
        const from = s.selecting && s.folder === folder ? s.anchor : getState().activeId;
        const rows = folderRows(list, folder).map((el) => el.dataset.selectId!);
        const a = from ? rows.indexOf(from) : -1;
        const b = rows.indexOf(id);
        if (a < 0 || b < 0) return toggleSelected(id, folder);
        const ids = new Set(s.selecting && s.folder === folder ? s.ids : []);
        for (let i = Math.min(a, b); i <= Math.max(a, b); i++) ids.add(rows[i]);
        return setSelection({ selecting: true, folder, ids, anchor: from });
      }
      if (selection.selecting) {
        stop(e);
        toggleSelected(id, folder);
      }
    };

    // While choosing, a double click is two toggles, not a rename.
    const onDoubleClick = (e: MouseEvent) => {
      if (selection.selecting && rowOf(e.target)) stop(e);
    };

    // A finger's long press would bring up the row's menu over the sweep it started.
    const onMenu = (e: MouseEvent) => {
      if (sweep || (press && press.type !== 'mouse')) stop(e);
    };

    const onScroll = () => {
      scrollTop = list.scrollTop;
      if (sweep) apply();
    };

    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || !selection.selecting || e.defaultPrevented) return;
      // Escape in a field (a rename), a menu or a dialog is theirs.
      const ui = getState().ui;
      if (ui.menu || ui.dialog || ui.palette || ui.settings || ui.picker || (e.target instanceof Element && e.target.closest('input, textarea, [contenteditable="true"], .popover'))) return;
      e.stopPropagation();
      endSelection();
    };

    list.addEventListener('pointerdown', onDown);
    list.addEventListener('click', onClick, true);
    list.addEventListener('dblclick', onDoubleClick, true);
    list.addEventListener('contextmenu', onMenu, true);
    list.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('pointerdown', onWindowDown, true);
    window.addEventListener('click', onWindowClick, true);
    document.addEventListener('keydown', onKey);
    return () => {
      cancel();
      cancelAnimationFrame(frame);
      list.classList.remove('is-sweeping');
      list.removeEventListener('pointerdown', onDown);
      list.removeEventListener('click', onClick, true);
      list.removeEventListener('dblclick', onDoubleClick, true);
      list.removeEventListener('contextmenu', onMenu, true);
      list.removeEventListener('scroll', onScroll);
      window.removeEventListener('pointerdown', onWindowDown, true);
      window.removeEventListener('click', onWindowClick, true);
      document.removeEventListener('keydown', onKey);
    };
  }, [listRef]);
}
