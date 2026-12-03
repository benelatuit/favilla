import { useSyncExternalStore } from 'react';
import { hasDocs } from './docs';
import { matches } from './layout';
import { motion } from './motion';
import { getState, onState, type State } from './store';

/**
 * The side panel's edge glides, and the conversation goes beside it as one sheet.
 *
 * Opened, shut, widened for a file, given its default width back, maximized: the page is laid out once, on the first
 * frame, as it will be, and after that it only moves. The panel's column eases from the width it had to the one it
 * will have and the sheet's edge goes with it; the conversation's column, held at its final width, starts where a
 * centred column would start at each width on the way, which is where it started before the motion and where it
 * ends. The title bar's tools stand where they will from the first frame too: the search field's left end, with its
 * glass and words, and what stands before the tools slide there. The panel had come over the conversation for the
 * length of the motion and the conversation was laid out again under it at the end, a jump once the eye had settled.
 * The clock starts after the frame that lays the change out, and after the one that draws a file the panel is about
 * to show.
 *
 * Each part is held and moved by an animation that ends on the value the part has without it, and what the motion
 * needs clipped is clipped all the time (shell.css): the last frame of the motion is the page as it stays, and letting
 * the motion go lays nothing out again. The sheet had dropped its margin on the panel's side for the motion, and the
 * held widths and the clipping were let go at its end, the whole conversation laid out again after it; the title
 * bar's tools, eased in width, laid the bar out again on every frame.
 *
 * The page as it was is read by a listener on the store, which hears a change before React draws it; the page as it
 * will be, once React has drawn it and the widths are written (usePaneWidths), in the same task, so that no frame
 * shows the end before the motion. A drag stays live and the keys instant. A session switched, a window resized, a
 * sidebar opened or shut beside it, and a system that asks for less motion change the layout at once.
 */

/** In and out: the panel rides the sheet's edge. A new width: it takes it at once against the window's edge, and the sheet's edge uncovers it or comes to it. */
type Kind = 'in' | 'out' | 'resize';

/** The page as it was. */
interface Before {
  left: number;
  right: number;
  /** The sheet's margin on the panel's side: the board shows there while the panel is shut. */
  margin: number;
  viewport: number;
  shown: boolean;
  /** Where each part of the title bar that rides the left end of its tools started. */
  riders: Map<Element, number>;
}

interface Running {
  app: HTMLElement;
  kind: Kind;
  viewport: number;
  moves: Animation[];
}

/** What the panel's edge follows; a session switched is its own change. */
interface Shape {
  panel: boolean;
  max: boolean;
  docs: boolean;
  session: string | null;
}

/** A part of the conversation held at its final width, and its offset from a centred column of the page's width. */
interface Held {
  el: HTMLElement;
  width: number;
  own: number;
  /** What its left margin has past a whole pixel at rest, which the margin keeps on every frame of the motion. */
  phase: number;
}

const STILL = '(prefers-reduced-motion: reduce)';
/** What keeps the conversation's width: the timeline, the goal over it, the composer or the note in its place. */
const HELD = ':scope > .scroll > .timeline, :scope > .scroll > .goal-card, :scope > .dock > .composer, :scope > .dock > .follow-note';
/** What rides the left end of the title bar's tools: what stands before them, and the search field's label, its glass and words over its left end. */
const RIDERS = ':scope > .titlebar-update, :scope > .titlebar-status, :scope > .titlebar-tools > .titlebar-search > .titlebar-search-label';
/** How long a glide waits at most for what the panel is about to show to be drawn. */
const HOLD_MAX = 150;

let shell: () => HTMLElement | null = () => null;
let before: Before | null = null;
let running: Running | null = null;
let dragging = false;
let leaving = false;
const leavingListeners = new Set<() => void>();
/** What the panel is about to show and has not drawn yet, each since when. */
const holds = new Set<{ at: number }>();
/** The glide waiting on them looks again: one was drawn. */
let recheck: (() => void) | null = null;

const shapeOf = (s: State): Shape => ({ panel: s.ui.panel, max: s.ui.panelMax, docs: hasDocs(s), session: s.session ? s.activeId : null });

/** The window's own children: the title bar, the conversation's sheet and the panel's column. */
function child(app: HTMLElement, name: string): HTMLElement | null {
  for (const c of app.children) if (c.classList.contains(name)) return c as HTMLElement;
  return null;
}

/** The sheet's margin on the panel's side, with what of it the panel's column makes up while a glide goes. */
function marginOf(app: HTMLElement, main: HTMLElement): number {
  const column = child(app, 'panel-column');
  return (parseFloat(getComputedStyle(main).marginRight) || 0) + (column ? parseFloat(getComputedStyle(column).marginLeft) || 0 : 0);
}

function read(app: HTMLElement): Before | null {
  const main = child(app, 'main');
  if (!main) return null;
  const r = main.getBoundingClientRect();
  // Caught as it comes in, the panel goes on coming in: its place stays on the sheet's edge.
  const shown = app.classList.contains('has-panel') && running?.kind !== 'in';
  // Where each rider is seen, moved on its way if a glide is going.
  const riders = new Map<Element, number>();
  for (const el of child(app, 'titlebar')?.querySelectorAll(RIDERS) ?? []) riders.set(el, el.getBoundingClientRect().left);
  return { left: r.left, right: r.right, margin: marginOf(app, main), viewport: window.innerWidth, shown, riders };
}

const still = () => dragging || matches(STILL);

/** Runs in a task after the next frame is drawn. */
function afterFrame(fn: () => void): void {
  requestAnimationFrame(() => {
    const c = new MessageChannel();
    c.port1.onmessage = () => fn();
    c.port2.postMessage(0);
  });
}

function setLeaving(v: boolean): void {
  if (leaving === v) return;
  leaving = v;
  leavingListeners.forEach((f) => f());
}

function onLeaving(f: () => void): () => void {
  leavingListeners.add(f);
  return () => void leavingListeners.delete(f);
}

/** The panel just shut and still easing out: it goes on showing what it showed until it is gone. */
export function useLeaving(): boolean {
  return useSyncExternalStore(onLeaving, () => leaving);
}

/** Reads the page before each change to the panel; the window's element is asked for as it changes. */
export function watchGlides(app: () => HTMLElement | null): () => void {
  shell = app;
  let shape = shapeOf(getState());
  const stop = onState(() => {
    const next = shapeOf(getState());
    const prev = shape;
    shape = next;
    if (prev.panel === next.panel && prev.max === next.max && prev.docs === next.docs && prev.session === next.session) return;
    const el = app();
    if (prev.session !== next.session) {
      before = null;
      settleGlide();
      return;
    }
    if (!el || still()) return;
    // The first reading of a task is the page on screen: React draws nothing until the task is over.
    before ??= read(el);
    if (prev.panel && !next.panel && el.classList.contains('dock-panel') && el.classList.contains('has-panel')) setLeaving(true);
  });
  return () => {
    stop();
    settleGlide();
    before = null;
    shell = () => null;
  };
}

/** A change the store does not hear, a width given back by a double click, is about to move the panel's edge. */
export function expectGlide(): void {
  const el = shell();
  if (el && !still()) before = read(el);
}

/**
 * A view in the panel whose content is on its way, a file being read: a glide that starts now waits until the frame
 * that draws it, a short while at most. Returns the release, for when it is drawn or gone.
 */
export function holdGlide(): () => void {
  const hold = { at: performance.now() };
  holds.add(hold);
  return () => {
    if (holds.delete(hold)) recheck?.();
  };
}

/** An edge is dragged: nothing glides under the pointer, and what was gliding is put where it was going. */
export function setDragging(on: boolean): void {
  dragging = on;
  if (on) settleGlide();
}

export const isDragging = (): boolean => dragging;

/** After the widths are written: glides from the page as it was to the page as drawn now, if the panel's edge moved. */
export function glide(app: HTMLElement): void {
  const from = before;
  before = null;
  if (!from) {
    if (running && window.innerWidth !== running.viewport) settleGlide();
    return;
  }
  settleGlide(true);
  const main = child(app, 'main');
  const column = child(app, 'panel-column');
  if (!main || !column || still() || !app.classList.contains('dock-panel') || window.innerWidth !== from.viewport) return setLeaving(false);
  const kind: Kind = !app.classList.contains('has-panel') ? 'out' : from.shown ? 'resize' : 'in';
  // Marked before the page is read: shut, the panel stays laid out in its column, which keeps no width of its own,
  // rather than being taken out of the layout here and put back for the motion.
  app.dataset.glide = kind;
  // Given a new width the panel stands at the end of its column, against the window's edge; opened or shut, at its
  // start, on the sheet's edge. Set here and kept after the motion: at rest the column is as wide as the panel, so where
  // the panel stands in it moves nothing, and the motion's end lays nothing out. Moved by a margin of its own instead,
  // the panel was styled and laid out again on every frame, and each frame took longer to paint.
  column.style.justifyContent = kind === 'resize' ? 'flex-end' : '';
  // The layout the motion ends on, the one time the page is laid out as it will be.
  const to = main.getBoundingClientRect();
  if (Math.abs(to.left - from.left) > 0.5 || Math.abs(to.right - from.right) < 1) {
    delete app.dataset.glide;
    return setLeaving(false);
  }
  const edge = app.getBoundingClientRect().right;
  const margin = marginOf(app, main);
  const parts = held(main);
  const riders = [...from.riders].flatMap(([el, left]) => {
    const by = el.isConnected ? left - el.getBoundingClientRect().left : 0;
    return Math.abs(by) >= 0.5 ? [{ el, by }] : [];
  });
  const field = child(app, 'titlebar')?.querySelector<HTMLElement>(':scope > .titlebar-tools > .titlebar-search') ?? null;
  const fieldBy = field ? riders.find((r) => r.el.parentElement === field)?.by : undefined;
  // Everything is read: from here on the page is only written, so it is laid out once.
  const m = motion();
  const how: KeyframeAnimationOptions = { duration: m.slow, easing: m.ease, id: 'glide' };
  const ease = (el: Element, start: Keyframe, end: Keyframe, pseudoElement?: string) => el.animate([start, end], pseudoElement ? { ...how, pseudoElement } : how);
  // The column is the whole way from the sheet's edge and its margin to the window's edge. Given a new width, the
  // panel stands against the window's edge from the start, at the width it ends at, and the column clips what of it
  // stands out over the sheet until the sheet's edge comes to it. The clip is part of the motion, and goes with its
  // last frame: added or taken away on its own, a clip lays the page out again. Opened or shut, the sheet has its
  // new margin on the panel's side from the start and the column's own margin makes up the difference, so one part
  // is styled again on each frame for both.
  const wide = edge - from.right - from.margin;
  const wideTo = edge - to.right - margin;
  const clip = kind === 'resize' ? { clipPath: 'inset(0)' } : {};
  const shift = Math.abs(from.margin - margin) >= 0.5;
  const start: Keyframe = { width: `${wide}px`, ...clip, ...(shift ? { marginLeft: `${from.margin - margin}px` } : {}) };
  const end: Keyframe = { width: `${wideTo}px`, ...clip, ...(shift ? { marginLeft: '0px' } : {}) };
  const moves = [ease(column, start, end)];
  // A hold is the same from its start to its end. Stepped, its progress stays where it started until the end, so the
  // page styles the held part once rather than again on every frame, and lets go of it with everything else. Its
  // margin goes by whole pixels from the fraction of a pixel it has at rest, where the motion ends: the conversation's
  // text and its goal, which paint in a space of their own (shell.css), are then only moved, while moved by fractions
  // of a pixel they were painted again, with all they hold, on every frame.
  for (const p of parts) {
    const centred = `calc(max(0px, (100% - var(--column)) / 2) + ${p.own - p.phase}px)`;
    const hold = { minWidth: `${p.width}px`, maxWidth: `${p.width}px`, marginLeft: `calc(${p.phase}px + round(${centred}, 1px))` };
    moves.push(p.el.animate([hold, hold], { ...how, easing: 'step-end' }));
  }
  // A rider is moved by its offset from where it stands, which shell.css keeps at 0. The column lays the page out on
  // every frame anyway, and the offset goes with that layout; moved by a transform, each rider was a layer of its own
  // as well, styled and updated again on every frame, which cost more than the layout it saved.
  for (const r of riders) moves.push(ease(r.el, { left: `${r.by}px` }, { left: '0px' }));
  // The field's frame goes with its label, which draws its rounded left end: the long piece under it is cut where the
  // left end's curve stops, and its own left end moves, so the cut goes with it, in the layout the column makes on
  // every frame anyway. With the cut eased instead, the page drew a frame of its own after the motion's last.
  if (field && fieldBy) moves.push(ease(field, { left: `calc(${fieldBy - 1}px - 100vw)` }, { left: 'calc(-1px - 100vw)' }, '::before'));
  // The clock starts once the frame that lays the change out is drawn, and the one that draws what the panel is about
  // to show. Started with them, a long frame, a long conversation laid out at a new width or a file drawn for the
  // first time, took most of the motion's way at once.
  for (const x of moves) x.pause();
  const run: Running = { app, kind, viewport: from.viewport, moves };
  running = run;
  const check = () => {
    recheck = null;
    if (running !== run) return;
    const now = performance.now();
    const waits = [...holds].filter((h) => now - h.at < HOLD_MAX);
    if (waits.length) {
      const timer = window.setTimeout(() => recheck?.(), HOLD_MAX - (now - Math.min(...waits.map((h) => h.at))));
      recheck = () => {
        clearTimeout(timer);
        recheck = null;
        afterFrame(check);
      };
      return;
    }
    // Played, not given a start time: the clock starts on the frame that first draws the motion. A start taken here
    // ran on while the page was too busy to draw, and the first frame drawn took half the way at once.
    for (const x of moves) if (x.playState === 'paused' && !x.currentTime) x.play();
  };
  afterFrame(check);
  if (kind !== 'out') setLeaving(false);
  moves[0].finished.then(
    () => running === run && settleGlide(),
    () => {},
  );
}

/**
 * The parts that keep the conversation's width, at the width each has now, the final one, with its offset from a
 * centred column of the page's width (the goal's inset). Held at that width, a part's left margin is what centring
 * would give that column at the sheet's width of each frame, plus its offset: at the final width, where it is now.
 */
function held(main: HTMLElement): Held[] {
  const column = parseFloat(getComputedStyle(main).getPropertyValue('--column'));
  if (!column) return [];
  return [...main.querySelectorAll<HTMLElement>(HELD)]
    .filter((el) => el.getClientRects().length > 0)
    .map((el) => {
      const css = getComputedStyle(el);
      const width = el.getBoundingClientRect().width;
      const left = parseFloat(css.marginLeft) || 0;
      const room = width + left + (parseFloat(css.marginRight) || 0);
      return { el, width, own: left - Math.max(0, (room - column) / 2), phase: left - Math.round(left) };
    });
}

/** Puts a glide where it was going, in one task. Its last frame is the page as it stays, so this lays nothing out again. */
export function settleGlide(keepLeaving = false): void {
  const run = running;
  recheck = null;
  if (run) {
    running = null;
    delete run.app.dataset.glide;
    for (const m of run.moves) m.cancel();
  }
  if (!keepLeaving) setLeaving(false);
}
