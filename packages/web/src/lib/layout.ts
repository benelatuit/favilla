import { useEffect, useState, useSyncExternalStore } from 'react';
import { remoteMode } from './remote';

/**
 * The layout on a narrow screen. "simple" is the phone's own: a list of sessions as the home page, one conversation at
 * a time with a back button, a composer with the model and effort and nothing else. "full" is the window as on the
 * computer, drawers and all. The choice is this device's, kept in its own storage; wide windows always get the full one.
 */
export type Layout = 'simple' | 'full';

/**
 * Where this device keeps the choice. It was kept under the key the store keeps the docked columns' open state under
 * (store.ts), and each wrote over the other: a choice made here was lost once a wide window opened or shut a docked
 * column, and the columns' state once a choice was made. A choice found there is moved here once.
 */
const KEY = 'favilla.narrow-layout';
const SHARED = 'favilla.layout';
/** Below this the sidebar is a drawer (App.tsx), and the simple layout can take over. */
export const NARROW = '(max-width: 859px)';
/** Docked sidebar and panel need room; below these widths they open as drawers over the page. */
export const WIDE_SIDEBAR = '(min-width: 860px)';
export const WIDE_PANEL = '(min-width: 1180px)';

const lists = new Map<string, MediaQueryList>();
/** Whether a media query holds now. Its list is made once: made for each question, the query is parsed each time. */
export function matches(query: string): boolean {
  let list = lists.get(query);
  if (!list) lists.set(query, (list = window.matchMedia(query)));
  return list.matches;
}

const isLayout = (v: string | null): v is Layout => v === 'simple' || v === 'full';

function stored(): Layout | null {
  try {
    const own = localStorage.getItem(KEY);
    if (isLayout(own)) return own;
    const shared = localStorage.getItem(SHARED);
    if (!isLayout(shared)) return null;
    localStorage.setItem(KEY, shared);
    localStorage.removeItem(SHARED);
    return shared;
  } catch {
    return null;
  }
}

let chosen = stored();
/** No session open: whether the simple layout shows the list of sessions or a new one being written. */
let composing = false;
const listeners = new Set<() => void>();
const changed = () => listeners.forEach((f) => f());
const subscribe = (f: () => void) => {
  listeners.add(f);
  return () => listeners.delete(f);
};

/** Until one is picked here, a phone (a paired remote, or any touch screen) gets the simple layout. */
export function layoutChoice(): Layout {
  return chosen ?? (remoteMode || matches('(pointer: coarse)') ? 'simple' : 'full');
}

export function setLayout(layout: Layout): void {
  chosen = layout;
  try {
    localStorage.setItem(KEY, layout);
  } catch {
    /* storage unavailable: the choice lasts until the page closes */
  }
  changed();
}

export function useLayoutChoice(): Layout {
  return useSyncExternalStore(subscribe, layoutChoice);
}

export function useMedia(query: string): boolean {
  const [match, setMatch] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const m = window.matchMedia(query);
    const on = () => setMatch(m.matches);
    on();
    m.addEventListener('change', on);
    return () => m.removeEventListener('change', on);
  }, [query]);
  return match;
}

/** Whether the simple layout is in force now, outside React. */
export function simpleNow(): boolean {
  return matches(NARROW) && layoutChoice() === 'simple';
}

/** Whether the simple layout is in force: chosen for this device, on a narrow screen. */
export function useSimple(): boolean {
  const narrow = useMedia(NARROW);
  const choice = useLayoutChoice();
  return narrow && choice === 'simple';
}

export function useComposing(): boolean {
  return useSyncExternalStore(subscribe, () => composing);
}

export function setComposing(on: boolean): void {
  if (composing === on) return;
  composing = on;
  changed();
}

/**
 * A screen without hover, read once: a message there takes a touch as focus (tabIndex -1), so its actions, shown under
 * the latest message alone, show under an earlier one once it is touched (styles/timeline/turns.css).
 */
export const TOUCH = typeof matchMedia === 'function' && matchMedia('(hover: none)').matches;
