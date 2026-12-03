import { useEffect } from 'react';

/**
 * The scrollbars' state, written as data attributes on the one element it belongs to, which base.css turns into the
 * thumb's ink (--sb-alpha). The bars themselves stay the elements' own native ones: nothing is wrapped or overlaid, so
 * follow.ts still tells a press on a bar by `offsetX >= clientWidth`.
 *
 * - `data-scrolling`: the element scrolled within the last IDLE_MS.
 * - `data-sb-near`: the pointer is over the edge where the element's bar runs. Only the innermost such element takes
 *   it, which is what `:hover` could not do: hover holds on every ancestor, so the pointer anywhere in the window lit
 *   the conversation's bar, and a code block lit two or three at once.
 * - `data-sb-drag`: a press began on the bar and has not been let go.
 */

/** How long a bar stays lit after its element last scrolled, in ms. */
const IDLE_MS = 720;
/** How far in from the element's edge the bar's rail counts as near, in px, and how far out past it. */
const RAIL_IN = 16;
const RAIL_IN_H = 14;
const RAIL_OUT = 2;

function overflowsY(el: HTMLElement, slack = 1): boolean {
  return el.scrollHeight > el.clientHeight + slack;
}

function overflowsX(el: HTMLElement): boolean {
  return el.scrollWidth > el.clientWidth + 1;
}

/** Whether the element draws a bar at all: an overflow clipped by `hidden` (a folded message) has none to show. */
function scrolls(win: Window, el: HTMLElement, axis: 'x' | 'y'): boolean {
  if (typeof win.getComputedStyle !== 'function') return true;
  const style = win.getComputedStyle(el);
  const overflow = axis === 'y' ? style.overflowY : style.overflowX;
  return overflow === 'auto' || overflow === 'scroll' || overflow === 'overlay';
}

function isRtl(el: HTMLElement): boolean {
  return typeof el.closest === 'function' && el.closest('[dir]')?.getAttribute('dir') === 'rtl';
}

/** The innermost element at or above `start` whose bar's rail lies under (x, y). */
function railAt(win: Window, start: EventTarget | null, x: number, y: number): HTMLElement | null {
  let el: HTMLElement | null = start instanceof HTMLElement ? start : null;
  while (el) {
    const tallY = overflowsY(el);
    const wideX = overflowsX(el);
    if (tallY || wideX) {
      const r = el.getBoundingClientRect();
      if (tallY && y >= r.top && y <= r.bottom) {
        const hit = isRtl(el) ? x >= r.left - RAIL_OUT && x <= r.left + RAIL_IN : x >= r.right - RAIL_IN && x <= r.right + RAIL_OUT;
        if (hit && scrolls(win, el, 'y')) return el;
      }
      if (wideX && x >= r.left && x <= r.right && y >= r.bottom - RAIL_IN_H && y <= r.bottom + RAIL_OUT && scrolls(win, el, 'x')) return el;
    }
    el = el.parentElement;
  }
  return null;
}

/** Puts the scrollbars' state on the elements they belong to; returns what takes it all off again. */
export function installScrollChrome(doc: Document = document, win: Window = window): () => void {
  const timers = new WeakMap<HTMLElement, ReturnType<typeof setTimeout>>();
  // The elements with a timer running, so cleanup can reach them (a WeakMap cannot be walked).
  const lit = new Set<HTMLElement>();
  let nearEl: HTMLElement | null = null;
  let dragEl: HTMLElement | null = null;
  let rafId = 0;
  let latest: { x: number; y: number; target: EventTarget | null } | null = null;

  const settle = (el: HTMLElement) => {
    const old = timers.get(el);
    if (old !== undefined) clearTimeout(old);
    lit.add(el);
    timers.set(
      el,
      setTimeout(() => {
        timers.delete(el);
        lit.delete(el);
        if (el.dataset.sbDrag === undefined) delete el.dataset.scrolling;
      }, IDLE_MS),
    );
  };

  const onScroll = (e: Event) => {
    const t = e.target;
    const el = t instanceof HTMLElement ? t : t === doc ? (doc.scrollingElement as HTMLElement | null) : null;
    if (!el) return;
    // Only the first event of a run reads the element's size; the rest only push the timer back.
    if (el.dataset.scrolling === undefined) {
      const tall = el.tagName === 'TEXTAREA' ? overflowsY(el, 2) : overflowsY(el) || overflowsX(el);
      if (!tall) return;
      el.dataset.scrolling = '';
    }
    settle(el);
  };

  const setNear = (next: HTMLElement | null) => {
    if (next === nearEl) return;
    if (nearEl) delete nearEl.dataset.sbNear;
    nearEl = next;
    if (next) next.dataset.sbNear = '';
  };

  const frame = () => {
    rafId = 0;
    const p = latest;
    latest = null;
    if (p) setNear(railAt(win, p.target, p.x, p.y));
  };

  const onPointerMove = (e: PointerEvent) => {
    if (e.pointerType === 'touch') return;
    latest = { x: e.clientX, y: e.clientY, target: e.target };
    if (!rafId) rafId = win.requestAnimationFrame(frame);
  };

  const onPointerDown = (e: PointerEvent) => {
    if (e.pointerType === 'touch') return;
    const t = e.target;
    // Read where the press is now rather than the last frame's nearEl, which may be a move behind.
    let el = railAt(win, t, e.clientX, e.clientY);
    if (!el && t instanceof HTMLElement && ((overflowsY(t) && e.offsetX >= t.clientWidth) || (overflowsX(t) && e.offsetY >= t.clientHeight))) el = t;
    if (!el) return;
    setNear(el);
    dragEl = el;
    el.dataset.sbDrag = '';
  };

  const endDrag = () => {
    const el = dragEl;
    if (!el) return;
    dragEl = null;
    delete el.dataset.sbDrag;
    // A drag that scrolled fades like any other scroll; one held still past the idle time has nothing left to keep lit.
    if (el.dataset.scrolling !== undefined) settle(el);
  };

  const onLeave = () => {
    latest = null;
    setNear(null);
  };

  const onBlur = () => {
    endDrag();
    onLeave();
  };

  doc.addEventListener('scroll', onScroll, { capture: true, passive: true });
  doc.addEventListener('pointermove', onPointerMove as EventListener, { passive: true });
  doc.addEventListener('pointerdown', onPointerDown as EventListener, { capture: true, passive: true });
  doc.addEventListener('pointerleave', onLeave);
  win.addEventListener('pointerup', endDrag);
  win.addEventListener('pointercancel', endDrag);
  win.addEventListener('blur', onBlur);

  return () => {
    doc.removeEventListener('scroll', onScroll, { capture: true });
    doc.removeEventListener('pointermove', onPointerMove as EventListener);
    doc.removeEventListener('pointerdown', onPointerDown as EventListener, { capture: true });
    doc.removeEventListener('pointerleave', onLeave);
    win.removeEventListener('pointerup', endDrag);
    win.removeEventListener('pointercancel', endDrag);
    win.removeEventListener('blur', onBlur);
    if (rafId) win.cancelAnimationFrame(rafId);
    rafId = 0;
    latest = null;
    for (const el of lit) {
      const t = timers.get(el);
      if (t !== undefined) clearTimeout(t);
      timers.delete(el);
      delete el.dataset.scrolling;
    }
    lit.clear();
    if (dragEl) {
      delete dragEl.dataset.sbDrag;
      delete dragEl.dataset.scrolling;
    }
    dragEl = null;
    setNear(null);
  };
}

/** Mounts the scrollbars' state once for the window (App). */
export function useScrollChrome(): void {
  useEffect(() => installScrollChrome(), []);
}
