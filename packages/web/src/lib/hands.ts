/**
 * Whether a finger is on a scrolling box, or what it threw is still coasting. While it is, the box is the finger's: a
 * position written then is drawn over the one the finger made, the view snaps back under it, and on a phone the coast
 * stops dead. What would write one waits for the box to rest.
 *
 * A touch that scrolled nothing (a tap, a press, a pan across a code block) rests the moment it lifts. One that
 * scrolled coasts on until the browser says the scroll has ended, or, in a browser without `scrollend`, until it has
 * been still for a moment.
 *
 * The box's scrolls are heard only from a finger's coming down to the rest after it. The rest of the time (the end
 * written a frame at a time as a reply streams) nothing here is called for them.
 */

/** Without `scrollend`, how long a coast goes without a scroll before it counts as over, in ms. */
const QUIET_MS = 150;
/** With it, how long without a scroll before a coast counts as over all the same, should the event not come. */
const QUIET_MAX_MS = 1000;

interface Hands {
  holders: number;
  /** The touches that began on the box, by id, with the node each began on. */
  touches: Map<number, EventTarget>;
  /** The box scrolled while a finger was down: it coasts once the last one lifts. */
  swept: boolean;
  coast: boolean;
  timer: number;
  /** Told each time the box comes to rest, for as long as they hold it. */
  restful: Set<() => void>;
  /** Told once, at the next rest. */
  once: (() => void)[];
  detach: () => void;
}

const boxes = new WeakMap<HTMLElement, Hands>();
const passive = { passive: true };
/**
 * The boxes a finger is on, or that still coast, so work for the whole page (the streamed reply's next words) can hold
 * back without knowing which box it is.
 */
const busy = new Set<Hands>();
/** Told once, when no box is under a finger or coasting any more. */
const allRest: (() => void)[] = [];

function idle(h: Hands): void {
  if (!busy.delete(h) || busy.size) return;
  for (const fn of allRest.splice(0)) fn();
}

function attach(el: HTMLElement): Hands {
  const ends = typeof window !== 'undefined' && 'onscrollend' in window;
  const h: Hands = { holders: 0, touches: new Map(), swept: false, coast: false, timer: 0, restful: new Set(), once: [], detach: () => {} };
  let hearing = false;
  const hear = (on: boolean) => {
    if (hearing === on) return;
    hearing = on;
    if (on) {
      el.addEventListener('scroll', scroll, passive);
      el.addEventListener('scrollend', scrollEnd, passive);
    } else {
      el.removeEventListener('scroll', scroll);
      el.removeEventListener('scrollend', scrollEnd);
    }
  };
  const rest = () => {
    clearTimeout(h.timer);
    h.timer = 0;
    h.coast = false;
    hear(false);
    for (const fn of [...h.restful]) fn();
    for (const fn of h.once.splice(0)) fn();
    idle(h);
  };
  const quiet = (ms = ends ? QUIET_MAX_MS : QUIET_MS) => {
    clearTimeout(h.timer);
    h.timer = setTimeout(rest, ms) as unknown as number;
  };
  // A touch's end is sent to the node it began on, and a node taken out of the page since (the streamed paragraph
  // drawn again under the finger) passes it on to nothing: it is heard on that node itself.
  const forget = (id: number) => {
    const node = h.touches.get(id);
    h.touches.delete(id);
    if (!node || [...h.touches.values()].includes(node)) return;
    node.removeEventListener('touchend', end);
    node.removeEventListener('touchcancel', end);
  };
  const start = (e: TouchEvent) => {
    // Every finger on the screen a new one: none from before is still down, whatever was heard of it.
    if (e.touches.length <= e.changedTouches.length) for (const id of [...h.touches.keys()]) forget(id);
    if (!h.touches.size) h.swept = false;
    h.coast = false;
    clearTimeout(h.timer);
    h.timer = 0;
    hear(true);
    busy.add(h);
    for (const t of Array.from(e.changedTouches)) {
      h.touches.set(t.identifier, t.target);
      t.target.addEventListener('touchend', end, passive);
      t.target.addEventListener('touchcancel', end, passive);
    }
  };
  const end = (e: Event) => {
    if (!h.touches.size) return;
    for (const t of Array.from((e as TouchEvent).changedTouches)) forget(t.identifier);
    if (h.touches.size) return;
    h.coast = true;
    if (h.swept) return quiet();
    // A cancelled touch can be the browser taking a drag over before it has scrolled: it rests once the box is still.
    if (e.type === 'touchcancel') return quiet(QUIET_MS);
    rest();
  };
  const scroll = () => {
    if (h.touches.size) h.swept = true;
    else if (h.coast) quiet();
  };
  const scrollEnd = () => {
    if (!h.touches.size && h.coast) rest();
  };
  el.addEventListener('touchstart', start, passive);
  h.detach = () => {
    clearTimeout(h.timer);
    for (const id of [...h.touches.keys()]) forget(id);
    el.removeEventListener('touchstart', start);
    hear(false);
    idle(h);
  };
  return h;
}

/** Watches the touches on `el` for as long as it is held; `onRest` is told each time a finger lifts and the box rests. Returns the release. */
export function holdHands(el: HTMLElement, onRest?: () => void): () => void {
  let h = boxes.get(el);
  if (!h) {
    h = attach(el);
    boxes.set(el, h);
  }
  const held = h;
  held.holders++;
  if (onRest) held.restful.add(onRest);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (onRest) held.restful.delete(onRest);
    if (--held.holders > 0) return;
    // An effect set up again lets go and takes hold again in the same commit: what a finger is doing then is kept.
    queueMicrotask(() => {
      if (held.holders > 0 || boxes.get(el) !== held) return;
      held.detach();
      boxes.delete(el);
    });
  };
}

/** Whether a finger is on `el`, or what it threw still coasts. */
export function handsOn(el: HTMLElement | null | undefined): boolean {
  const h = el ? boxes.get(el) : undefined;
  return !!h && (h.touches.size > 0 || h.coast);
}

/** Runs `fn` once `el` rests: now, when it is at rest or nothing watches it. */
export function whenRest(el: HTMLElement, fn: () => void): void {
  const h = boxes.get(el);
  if (h && (h.touches.size > 0 || h.coast)) h.once.push(fn);
  else fn();
}

/** Whether a finger is on any box held here, or what it threw still coasts. */
export function anyHandsOn(): boolean {
  return busy.size > 0;
}

/** Runs `fn` once every box held here rests: now, when none is under a finger or coasting. */
export function whenAllRest(fn: () => void): void {
  if (busy.size) allRest.push(fn);
  else fn();
}
