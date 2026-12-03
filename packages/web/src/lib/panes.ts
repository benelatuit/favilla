import { store, stored } from './store';

/**
 * How wide the docked sidebar and side panel are: what each may be, what a drag on an edge and the keys do, and how
 * the widths are kept. Drawers keep the widths they always had. The page keeps the widths (favilla.widths): the
 * server's copy of the layout knows only which columns are open.
 */

export type Pane = 'sidebar' | 'panel';

export const SIDEBAR = { min: 200, max: 480, base: 264 };
export const PANEL = { min: 280, base: 340 };
/** A file or a turn's changes needs more room than the panel's tabs: by default the panel takes half of what the
 *  sidebar leaves while it holds one, within these, and never less than its own width. */
export const DOC = { low: 480, high: 900 };
/** In a drawer over the conversation, a file or a turn's changes takes this share of the window, within the same. */
export const DRAWER_DOC = 0.72;
/** The conversation keeps this much beside docked columns. */
export const MAIN_MIN = 420;
/** Dragged narrower than this share of its narrowest, a column shuts; dragged back out, it opens again. */
export const COLLAPSE_AT = 0.5;
/** An arrow key moves an edge this far, with Shift the larger step. */
export const STEP = 16;
export const BIG_STEP = 64;
const KEY = 'favilla.widths';
/** No column is wider than any screen. */
const WIDEST = 4000;

export interface Widths {
  sidebar: number;
  /** The panel showing its own tabs. */
  panel: number;
  /** The panel holding files or changes; null for half of what the sidebar leaves, or its own width if wider. */
  doc: number | null;
}

/** What the window is now: its width, which columns dock and are open, what the panel holds. */
export interface Frame {
  viewport: number;
  dockSidebar: boolean;
  sidebarOpen: boolean;
  dockPanel: boolean;
  panelOpen: boolean;
  docs: boolean;
  max: boolean;
}

/** The widths in force, and how wide each docked column could go now. */
export interface Layout {
  sidebar: number;
  panel: number;
  sidebarMost: number;
  panelMost: number;
}

export const clamp = (n: number, lo: number, hi: number): number => Math.min(Math.max(n, lo), Math.max(lo, hi));

export function docDefault(viewport: number, sidebar: number): number {
  return clamp(Math.round((viewport - sidebar) / 2), DOC.low, DOC.high);
}

/**
 * The widths the window can give. The sidebar takes its own; the panel then takes its own of what is left with the
 * conversation's share kept, or all of that when maximized; the sidebar gives way only when the panel's narrowest
 * would not fit beside it.
 */
export function layoutWidths(w: Widths, f: Frame): Layout {
  const want = clamp(w.sidebar, SIDEBAR.min, SIDEBAR.max);
  const side = f.dockSidebar && f.sidebarOpen ? want : 0;
  const panelMost = Math.max(PANEL.min, f.viewport - side - MAIN_MIN);
  let panel: number;
  if (!f.dockPanel) panel = f.docs ? clamp(Math.round(f.viewport * DRAWER_DOC), DOC.low, DOC.high) : PANEL.base;
  else if (f.max && f.panelOpen) panel = panelMost;
  else panel = clamp(f.docs ? (w.doc ?? Math.max(w.panel, docDefault(f.viewport, side))) : w.panel, PANEL.min, panelMost);
  const shownPanel = f.dockPanel && f.panelOpen ? panel : 0;
  const sidebarMost = clamp(f.viewport - shownPanel - MAIN_MIN, SIDEBAR.min, SIDEBAR.max);
  return { sidebar: f.dockSidebar ? clamp(want, SIDEBAR.min, sidebarMost) : SIDEBAR.base, panel, sidebarMost, panelMost };
}

const narrowest = (pane: Pane) => (pane === 'sidebar' ? SIDEBAR.min : PANEL.min);

/** A drag's width: null once it is narrow enough to shut the column, else held between the narrowest and the room. */
export function dragTo(pane: Pane, raw: number, most: number): number | null {
  const min = narrowest(pane);
  if (raw < min * COLLAPSE_AT) return null;
  return Math.round(clamp(raw, min, most));
}

/**
 * The width a key gives the column whose edge has the focus; undefined for a key that does not move it. The sidebar's
 * edge is on its right and the panel's on its left: the arrow pointing away from a column widens it.
 */
export function keyTo(pane: Pane, key: string, shift: boolean, width: number, most: number): number | undefined {
  const min = narrowest(pane);
  const step = shift ? BIG_STEP : STEP;
  const grow = pane === 'sidebar' ? 'ArrowRight' : 'ArrowLeft';
  const shrink = pane === 'sidebar' ? 'ArrowLeft' : 'ArrowRight';
  if (key === grow) return clamp(width + step, min, most);
  if (key === shrink) return clamp(width - step, min, most);
  if (key === 'Home') return min;
  if (key === 'End') return Math.max(min, most);
  return undefined;
}

const fine = (v: unknown, lo: number, hi: number): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi ? Math.round(v) : undefined);

/** Widths as kept, each one that is no width it could be taken back to its default. */
export function parseWidths(raw: unknown): Widths {
  const o = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  return {
    sidebar: fine(o.sidebar, SIDEBAR.min, SIDEBAR.max) ?? SIDEBAR.base,
    panel: fine(o.panel, PANEL.min, WIDEST) ?? PANEL.base,
    doc: fine(o.doc, PANEL.min, WIDEST) ?? null,
  };
}

let widths: Widths | null = null;
const listeners = new Set<() => void>();

/** Read when first asked for: nothing at start-up waits on it. */
export function getWidths(): Widths {
  return (widths ??= parseWidths(stored<unknown>(KEY, null)));
}

/** The panel's width is the documents' while it holds any, its own otherwise. */
export const widthKey = (pane: Pane, docs: boolean): keyof Widths => (pane === 'sidebar' ? 'sidebar' : docs ? 'doc' : 'panel');

export function setWidth(key: keyof Widths, width: number | null): void {
  const now = getWidths();
  if (now[key] === width) return;
  widths = { ...now, [key]: width };
  store(KEY, widths);
  listeners.forEach((f) => f());
}

/** Back to the default: a double click on the edge. */
export function resetWidth(pane: Pane, docs: boolean): void {
  const key = widthKey(pane, docs);
  setWidth(key, key === 'doc' ? null : key === 'sidebar' ? SIDEBAR.base : PANEL.base);
}

export function onWidths(f: () => void): () => void {
  listeners.add(f);
  return () => void listeners.delete(f);
}

/** The layout last written on the columns, for the edges' values and the room a drag has. */
let applied: Layout = { sidebar: SIDEBAR.base, panel: PANEL.base, sidebarMost: SIDEBAR.max, panelMost: WIDEST };
const appliedListeners = new Set<() => void>();

export function getApplied(): Layout {
  return applied;
}

export function setApplied(next: Layout): void {
  if (next.sidebar === applied.sidebar && next.panel === applied.panel && next.sidebarMost === applied.sidebarMost && next.panelMost === applied.panelMost) return;
  applied = next;
  appliedListeners.forEach((f) => f());
}

export function onApplied(f: () => void): () => void {
  appliedListeners.add(f);
  return () => void appliedListeners.delete(f);
}
