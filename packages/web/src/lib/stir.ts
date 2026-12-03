/**
 * One place on the page moves at a time. Every mark of work under way (a running step's icon, the turn's line at the
 * end of the conversation, a pen anywhere else) claims the motion here, and one claim is given it:
 *
 * - only the top layer moves: an open sheet or dialog (anything over a scrim) owns the motion, and the page under it
 *   holds still even when the layer has nothing to move;
 * - in that layer a running step over the turn over the rest, and of the steps the newest. A step claims only once it
 *   has run for `GRACE_MS`, so the many that end at once (a read, a search) never take the motion from the turn's line
 *   and give it back a moment later; with nothing else in its layer to move, it claims at once.
 *
 * The motion is handed over, never shared: the one moving eases to rest, and only once it stands does the next one
 * start, from rest, so nothing jumps, two places never move together and none stands while another waits for it.
 * Should the motion be wanted back before the one easing out stands, it goes on from where it is. A claim that ends
 * while it moves ends the same way, with its own last motion (a step that failed jolts once). Nothing moves when the
 * system asks for less motion, nor while the one place is off screen.
 *
 * The movers do the moving (components/Pen.tsx, components/tools/ToolMotion.tsx), with the browser's own animations:
 * here are only the decisions, a few times a step, never one a frame.
 */
import { useLayoutEffect, useRef, type RefObject } from 'react';

export type StirKind = 'tool' | 'turn' | 'ambient';

/** What a claim moves. Told to move, or to stand at rest; `hold(true)` eases there and resolves when it stands. */
export interface Mover {
  move(): void;
  hold(settle: boolean): Promise<void>;
  /** The last motion of a step that failed; resolves when it is over. */
  jolt?(): Promise<void>;
  /** The claim is gone: its animations go with it. */
  dispose?(): void;
}

export interface ClaimSpec {
  kind: StirKind;
  /** When the work started, in ms since the epoch: a step claims once it has run a moment, and the newest wins. */
  since?: number;
}

/** How a claim that ends while it moves leaves: eased to rest, with a jolt, or at once. */
export type ClaimEnd = 'settle' | 'jolt' | 'drop';

export interface ClaimHandle {
  update(spec: ClaimSpec): void;
  /** The work is over: the claim leaves once its last motion has played (at once if it was not moving), then `done`. */
  end(how: ClaimEnd, done: () => void): void;
  /**
   * The work goes on after all (the next step of a run that one line stands for): a claim still easing out is wanted
   * back and goes on from where it is; one that has left claims again, as new work, after its grace.
   */
  resume(): void;
  release(): void;
}

/** What the arbiter needs of the page, so the tests can stand in for it. */
export interface StirEnv {
  now(): number;
  later(fn: () => void, ms: number): () => void;
  soon(fn: () => void): void;
  reduced(): boolean;
  /** The layer an element is on (the sheet or dialog around it), or null for the page. */
  layer(el: Element): Element | null;
  /** The layer on top, or null when none is open. */
  top(): Element | null;
  /** Tells `seen` whenever the element comes into view or leaves it; returns the way to stop. */
  watch(el: Element, seen: (inView: boolean) => void): () => void;
  /** Tells `layers` when a layer may have opened or closed, `reduced` when the wish for less motion changes. */
  listen(layers: () => void, reduced: () => void): void;
}

/** How long a step runs before it takes the motion from the turn's line. */
export const GRACE_MS = 500;
/** A line given the motion only to give it to a step this soon after would only flicker: nothing moves till then. */
const SOON_MS = 250;
/** The longest a handover waits for the last motion of the one leaving. */
const HANDOVER_MAX_MS = 800;

interface Claim {
  id: number;
  el: Element;
  mover: Mover;
  kind: StirKind;
  since: number;
  seen: number;
  end?: ClaimEnd;
  done?: () => void;
}

const ORDER: Record<StirKind, number> = { tool: 3, turn: 2, ambient: 1 };

export function createStir(env: StirEnv) {
  const claims = new Set<Claim>();
  /** The one with the motion: moving, or standing while it is off screen or motion is reduced. */
  let holder: Claim | undefined;
  /** The one easing out to hand the motion over, and the handover's number. */
  let leaving: { claim: Claim; n: number } | undefined;
  let handovers = 0;
  let inView = true;
  let unwatch: (() => void) | undefined;
  let queued = false;
  let timer: (() => void) | undefined;
  let ids = 0;

  const readyAt = (c: Claim) => (c.kind === 'tool' ? Math.min(c.since, c.seen) + GRACE_MS : 0);
  const gone = (c: Claim) => !c.el.isConnected;
  const moves = () => !env.reduced() && inView;

  function better(a: Claim, b: Claim): boolean {
    if (ORDER[a.kind] !== ORDER[b.kind]) return ORDER[a.kind] > ORDER[b.kind];
    if (a.kind === 'tool' && a.since !== b.since) return a.since > b.since;
    return a.id > b.id;
  }

  /** Who should have the motion now, and when a step still waiting out its grace will be ready. */
  function pick(now: number): { next?: Claim; wake: number } {
    const top = env.top();
    let next: Claim | undefined;
    let waiting: Claim | undefined;
    let wake = Infinity;
    for (const c of claims) {
      if (c.end || gone(c) || env.layer(c.el) !== top) continue;
      if (now < readyAt(c)) {
        wake = Math.min(wake, readyAt(c));
        if (!waiting || better(c, waiting)) waiting = c;
      } else if (!next || better(c, next)) next = c;
    }
    // The grace keeps the motion where it is. With nothing else in the layer to move (on a sheet the line of what the
    // sub-agent does gives way to its step), waiting would only leave the layer standing still: the step starts now.
    if (!next) return { next: waiting, wake: waiting ? Infinity : wake };
    // Nothing moving yet, and a step about to be ready: the line would start only to stop again.
    if (next.kind !== 'tool' && !holder && wake - now <= SOON_MS) next = undefined;
    return { next, wake };
  }

  function follow(c: Claim | undefined) {
    unwatch?.();
    unwatch = undefined;
    inView = true;
    if (!c) return;
    unwatch = env.watch(c.el, (seen) => {
      if (holder !== c || seen === inView) return;
      inView = seen;
      if (seen && !env.reduced()) c.mover.move();
      else if (!seen) void c.mover.hold(false);
    });
  }

  function finish(c: Claim) {
    if (!c.done) return;
    const done = c.done;
    c.done = undefined;
    claims.delete(c);
    done();
  }

  function give(c: Claim | undefined) {
    holder = c;
    follow(c);
    if (c && moves()) c.mover.move();
  }

  function resolve() {
    queued = false;
    timer?.();
    timer = undefined;
    const now = env.now();
    const { next, wake } = pick(now);
    if (leaving) {
      // Wanted back before it stood: the one easing out goes on from where it is. Anything else waits its turn.
      if (next === leaving.claim) {
        leaving = undefined;
        give(next);
      }
    } else if (next !== holder) {
      const was = holder;
      // Asked before follow() forgets where it was: one standing off screen has no last motion to play, nor to wait for.
      const moving = moves();
      holder = undefined;
      follow(undefined);
      if (was && !gone(was) && moving) {
        const n = ++handovers;
        leaving = { claim: was, n };
        const out = was.end === 'jolt' && was.mover.jolt ? was.mover.jolt() : was.end === 'drop' ? Promise.resolve() : was.mover.hold(true);
        // However the last motion ends (cut short, its element taken away), the handover goes on.
        let stop = () => {};
        const over = () => {
          stop();
          if (leaving?.n !== n) return;
          leaving = undefined;
          finish(was);
          queue();
        };
        stop = env.later(over, HANDOVER_MAX_MS);
        void out.then(over, over);
      } else {
        if (was && !gone(was)) void was.mover.hold(false);
        if (was) finish(was);
        give(next);
      }
    }
    // A claim that ends while it stands leaves at once.
    for (const c of claims) if (c.end && c !== holder && c !== leaving?.claim) finish(c);
    if (wake < Infinity) timer = env.later(resolve, Math.max(0, wake - now));
  }

  function queue() {
    if (queued) return;
    queued = true;
    env.soon(resolve);
  }

  env.listen(queue, () => {
    if (!holder) return;
    if (moves()) holder.mover.move();
    else void holder.mover.hold(false);
  });

  function claim(el: Element, spec: ClaimSpec, mover: Mover): ClaimHandle {
    const now = env.now();
    const c: Claim = { id: ++ids, el, mover, kind: spec.kind, since: spec.since ?? now, seen: now };
    claims.add(c);
    // It stands until it is given the motion.
    void mover.hold(false);
    queue();
    return {
      update(next) {
        c.kind = next.kind;
        if (next.since !== undefined) c.since = next.since;
        queue();
      },
      end(how, done) {
        c.end = how;
        c.done = done;
        queue();
      },
      resume() {
        if (claims.has(c) && !c.end) return;
        c.end = undefined;
        c.done = undefined;
        if (!claims.has(c)) {
          c.seen = env.now();
          claims.add(c);
        }
        queue();
      },
      release() {
        claims.delete(c);
        c.mover.dispose?.();
        if (holder === c) {
          holder = undefined;
          follow(undefined);
        }
        // Its handover is over: the next one starts at once.
        if (leaving?.claim === c) leaving = undefined;
        queue();
      },
    };
  }

  return {
    claim,
    /** Who has the motion, and who is easing out to hand it over: for the tests. */
    holder: () => holder?.el,
    leaving: () => leaving?.claim.el,
  };
}

// ---- The page's arbiter ---------------------------------------------------------------------------------------------

/** What lies over the page and owns the motion while it is open: anything over a scrim, a sheet, a dialog. */
const LAYERS = '.scrim, .childsheet-scrim, [role="dialog"], [role="alertdialog"]';

function pageEnv(): StirEnv {
  const reduce = typeof matchMedia === 'function' ? matchMedia('(prefers-reduced-motion: reduce)') : null;
  let observer: IntersectionObserver | undefined;
  const watched = new Map<Element, (inView: boolean) => void>();
  return {
    now: () => Date.now(),
    later: (fn, ms) => {
      const t = setTimeout(fn, ms);
      return () => clearTimeout(t);
    },
    soon: (fn) => queueMicrotask(fn),
    reduced: () => !!reduce?.matches,
    layer: (el) => el.closest(LAYERS),
    top: () => {
      const all = document.querySelectorAll(LAYERS);
      return all.length ? all[all.length - 1] : null;
    },
    watch(el, seen) {
      if (typeof IntersectionObserver === 'undefined') return () => {};
      observer ??= new IntersectionObserver((entries) => {
        for (const e of entries) watched.get(e.target)?.(e.isIntersecting);
      });
      watched.set(el, seen);
      observer.observe(el);
      return () => {
        watched.delete(el);
        observer?.unobserve(el);
      };
    },
    listen(layers, reduced) {
      // Every sheet and dialog opens as a child of the body (a portal), so watching the body's own children is enough.
      if (typeof MutationObserver !== 'undefined' && document.body) new MutationObserver(layers).observe(document.body, { childList: true });
      reduce?.addEventListener('change', reduced);
    },
  };
}

let page: ReturnType<typeof createStir> | undefined;
/** The arbiter of this page, made on first use. */
export const stir = () => (page ??= createStir(pageEnv()));

/**
 * Claims the motion for the element in `ref` while `spec` is given, with the mover made for it once it is there. The
 * claim follows the spec; `ending` ends it that way, and `onEnd` runs once its last motion has played. Should `ending`
 * be taken back first, the claim goes on.
 */
export function useStir(
  ref: RefObject<Element | null>,
  spec: ClaimSpec | null,
  mover: (el: Element) => Mover,
  ending?: ClaimEnd,
  onEnd?: () => void,
): void {
  const handle = useRef<ClaimHandle | null>(null);
  const make = useRef(mover);
  make.current = mover;
  const last = useRef(onEnd);
  last.current = onEnd;
  const on = !!spec;
  useLayoutEffect(() => {
    const el = ref.current;
    if (!on || !el || !spec) return;
    const h = stir().claim(el, spec, make.current(el));
    handle.current = h;
    return () => {
      h.release();
      handle.current = null;
    };
    // One claim for the element's life; the spec's changes go to it below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [on, ref]);
  useLayoutEffect(() => {
    if (spec) handle.current?.update(spec);
  }, [spec?.kind, spec?.since]); // eslint-disable-line react-hooks/exhaustive-deps
  useLayoutEffect(() => {
    if (ending) handle.current?.end(ending, () => last.current?.());
    else handle.current?.resume();
  }, [ending]);
}
