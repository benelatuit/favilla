import { useCallback, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { useStir, type ClaimEnd, type ClaimSpec, type Mover } from '../../lib/stir';
import { composeOverlay, pathsFor, pixelMotion, statePaths, type Grid, type MotionKind } from './pixel-tools';
import { PixelPaths } from './PixelToolIcon';
import { createMachine, overlayKey, TIMING, type Machine, type Overlay } from './tool-lifecycle';

/**
 * A running step's pixel icon in motion (pixel-tools.ts draws each kind, tool-lifecycle.ts times it). It moves only
 * while the page gives it the motion (lib/stir.ts), and the rest of the time it is the still icon, cell for cell.
 *
 * Every moving icon on the page is painted from one frame loop: one requestAnimationFrame for all of them, asked for
 * only while one of them is changing, so a page with nothing in motion runs no loop at all. A frame writes the three
 * `d` of an icon's paths, and only when its picture changed: no React render, no layout.
 */

// ---- The one frame loop ---------------------------------------------------------------------------------------------

interface Driven {
  /** Paints the moment `now`, and says false once nothing more changes. */
  tick(now: number): boolean;
}

const active = new Set<Driven>();
let raf = 0;

const clock = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
const canAnimate = () => typeof requestAnimationFrame === 'function';

function loop() {
  raf = 0;
  const now = clock();
  for (const d of [...active]) if (!d.tick(now)) active.delete(d);
  if (active.size) raf = requestAnimationFrame(loop);
}

function drive(d: Driven) {
  active.add(d);
  if (!raf && canAnimate()) raf = requestAnimationFrame(loop);
}

function stopDriving(d: Driven) {
  active.delete(d);
  if (!active.size && raf) {
    if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(raf);
    raf = 0;
  }
}

/** How many icons the loop paints, and whether a frame is asked for: for the tests. */
export const frameLoop = () => ({ movers: active.size, scheduled: raf !== 0 });

let reduceQuery: MediaQueryList | null | undefined;
/** Whether the system asks for less motion. */
export function prefersReducedMotion(): boolean {
  if (reduceQuery === undefined) reduceQuery = typeof matchMedia === 'function' ? matchMedia('(prefers-reduced-motion: reduce)') : null;
  return !!reduceQuery?.matches;
}

// ---- One icon's mover -----------------------------------------------------------------------------------------------

export interface IconMover extends Mover {
  /** The icon now shows another step, drawn afresh: if it moved it goes on moving, from the new kind's rest. */
  show(kind: MotionKind): void;
  /** The step waits for approval (true), or no longer does: it goes on from where it held once given the motion. */
  wait(on: boolean): void;
  /** How the claim will end, so a step that is done lands with its spark and one only handed over does not. */
  ending?: ClaimEnd;
  readonly machine: Machine<Grid>;
}

interface PathLike {
  getAttribute(name: string): string | null;
  setAttribute(name: string, value: string): void;
}

export interface MoverEnv {
  now?: () => number;
  reduced?: () => boolean;
}

/**
 * The mover of the icon inside `root`: its state machine, painted onto the paths of the svg there. `hold(true)` eases
 * the icon home along its own loop (with the spark of a step done when the claim ends so), `jolt()` lands a failed
 * step's mark, and both resolve once the icon stands.
 */
export function createPixelMover(root: Element, first: MotionKind, env: MoverEnv = {}): IconMover {
  const now = env.now ?? clock;
  const reduced = env.reduced ?? prefersReducedMotion;
  let shownKind = first;
  let machine: Machine<Grid> = createMachine(pixelMotion(first), { reduced });
  let paths: PathLike[] = [];
  let lastFrame: Grid | null = null;
  let lastKey = '';
  let waiting = false;
  /** Running with motion reduced: the still icon with its live dot, which nothing moves. */
  let stillLive = false;
  let stood: (() => void)[] = [];

  const grab = () => {
    paths = Array.from(root.querySelectorAll('svg.pxi path')) as unknown as PathLike[];
    lastFrame = null;
    lastKey = '';
  };
  grab();

  function paint(frame: Grid, ov: Overlay) {
    const key = overlayKey(ov);
    if (frame === lastFrame && key === lastKey) return;
    lastFrame = frame;
    lastKey = key;
    const d = pathsFor(composeOverlay(frame, ov));
    for (let i = 0; i < paths.length && i < 3; i++) if (paths[i].getAttribute('d') !== d[i]) paths[i].setAttribute('d', d[i]);
  }

  const paintAt = (t: number) => {
    const v = machine.view(t);
    paint(v.frame, v.overlay);
  };

  const settle = () => {
    const done = stood;
    stood = [];
    for (const f of done) f();
  };

  const self: IconMover & Driven = {
    get machine() {
      return machine;
    },
    ending: undefined,
    tick(t) {
      if (!root.isConnected) {
        settle();
        return false;
      }
      paintAt(t);
      const moving = machine.isMoving(t);
      if (!machine.isBusy()) settle();
      return moving;
    },
    move() {
      const t = now();
      if (reduced()) {
        standLive(t);
        return;
      }
      if (stillLive) {
        // Motion is back: from the still icon, which is the loop's first frame.
        machine.send('RESET', t);
        stillLive = false;
      }
      if (machine.phase === 'waiting') {
        if (waiting) return;
        machine.send('ALLOW', t);
      } else machine.send('START', t);
      paintAt(t);
      if (canAnimate()) drive(self);
    },
    hold(ease) {
      const t = now();
      const busy = machine.isBusy() && !stillLive;
      if (ease && busy && canAnimate() && !reduced() && machine.phase !== 'waiting') {
        const p = machine.phase;
        if (p === 'running' || p === 'releasing') machine.send(self.ending === 'settle' ? 'DONE' : 'STOP', t);
        drive(self);
        return new Promise<void>((resolve) => stood.push(resolve));
      }
      stopDriving(self);
      if (waiting) machine.send('WAIT', t - TIMING.clamp.inMs);
      else if (reduced()) standLive(t);
      // Let go after waiting, it keeps its clamps until it is given the motion and goes on from where it held.
      else if (machine.phase !== 'waiting') {
        stillLive = false;
        machine.send('RESET', t);
      }
      paintAt(t);
      settle();
      return Promise.resolve();
    },
    jolt() {
      const t = now();
      stillLive = false;
      machine.send('FAIL', t);
      if (!canAnimate() || reduced()) {
        paintAt(t + TIMING.travel.max + TIMING.fail.duration);
        return Promise.resolve();
      }
      drive(self);
      return new Promise<void>((resolve) => stood.push(resolve));
    },
    show(kind) {
      const t = now();
      const moved = machine.phase === 'running' || machine.phase === 'releasing' || machine.phase === 'settling';
      if (kind !== shownKind) {
        settle();
        shownKind = kind;
        machine = createMachine(pixelMotion(kind), { reduced });
      }
      grab();
      if (stillLive || (reduced() && moved)) standLive(t);
      else if (moved) {
        machine.send('START', t);
        if (canAnimate()) drive(self);
      }
      paintAt(t);
    },
    wait(on) {
      waiting = on;
      const t = now();
      if (on) {
        stopDriving(self);
        stillLive = false;
        // The clamps stand closed at once: the step holds still while it waits.
        machine.send('WAIT', t - TIMING.clamp.inMs);
        paintAt(t);
        settle();
      }
    },
    dispose() {
      stopDriving(self);
      settle();
    },
  };

  function standLive(t: number) {
    stopDriving(self);
    if (machine.phase !== 'running') {
      machine.send('RESET', t);
      machine.send('START', t);
    }
    stillLive = true;
    paintAt(t);
  }

  return self;
}

// ---- The components -------------------------------------------------------------------------------------------------

/**
 * The icon of a running step in motion, at its size. `ending` plays its last motion (home with its spark, home into
 * the failed mark, or none) and `onEnd` follows. A step that never had the motion ends at once. `waiting` holds it at
 * the moment its tool is caught in its action, clamped at the corners, claiming no motion, and once let go it goes on
 * from there. A line that stands for a run of steps names the one it shows in `swap`: a new one is drawn afresh,
 * rising in with `swapClass`, and the claim stays the line's, so the motion stays in its place.
 */
export function ToolMotion({
  kind,
  since,
  size = 16,
  ending,
  onEnd,
  waiting = false,
  swap,
  swapClass,
}: {
  kind: MotionKind;
  since?: number;
  size?: number;
  ending?: ClaimEnd;
  onEnd?: () => void;
  waiting?: boolean;
  swap?: string;
  swapClass?: string;
}) {
  const ref = useRef<HTMLSpanElement>(null);
  const mover = useRef<IconMover | null>(null);
  // A step waiting for approval holds still and leaves the motion to the rest of the page.
  const spec = useMemo<ClaimSpec | null>(() => (waiting && !ending ? null : { kind: 'tool', since }), [since, waiting, ending]);
  const shown = `${kind}\n${swap ?? ''}`;
  // The picture drawn with the element. From then on only the mover writes it, so a render never puts it back.
  const drawn = useMemo(() => statePaths(kind, waiting ? 'waiting' : 'rest'), [shown]); // eslint-disable-line react-hooks/exhaustive-deps

  useLayoutEffect(() => {
    const m = createPixelMover(ref.current!, kind);
    mover.current = m;
    return () => {
      m.dispose?.();
      if (mover.current === m) mover.current = null;
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  // Before the claim's own effects, so a step that follows another is drawn before the claim hears of it.
  useLayoutEffect(() => {
    mover.current?.show(kind);
  }, [shown]); // eslint-disable-line react-hooks/exhaustive-deps
  useLayoutEffect(() => {
    mover.current?.wait(waiting);
  }, [waiting]);
  useLayoutEffect(() => {
    if (mover.current) mover.current.ending = ending;
  }, [ending]);
  useStir(ref, spec, () => mover.current!, ending, onEnd);

  return (
    <span ref={ref} className="tm" style={{ '--tm-s': `${size}px` } as CSSProperties} aria-hidden="true">
      <i key={shown} className={`tm-k ${swapClass ?? ''}`}>
        <PixelPaths paths={drawn} size={size} kind={kind} />
      </i>
    </span>
  );
}

/**
 * A step's icon: its tool's motion from when it runs until its last motion has played, then the still icon. Only work
 * under way claims the motion, so a step drawn finished (one from earlier in the conversation) never moves. The last
 * motion plays on the icon that moved, whatever the line shows next.
 */
export function LiveIcon({
  kind,
  live,
  since,
  end,
  size = 16,
  still,
  waiting,
  swap,
  swapClass,
}: {
  kind: MotionKind;
  live: boolean;
  since?: number;
  end: ClaimEnd;
  size?: number;
  still: ReactNode;
  waiting?: boolean;
  swap?: string;
  swapClass?: string;
}) {
  const [kept, setKept] = useState<{ kind: MotionKind; swap?: string } | null>(live ? { kind, swap } : null);
  if (live && (kept?.kind !== kind || kept.swap !== swap)) setKept({ kind, swap });
  const onEnd = useCallback(() => setKept(null), []);
  if (!kept) return still;
  return (
    <ToolMotion
      kind={kept.kind}
      since={since}
      size={size}
      ending={live ? undefined : end}
      onEnd={onEnd}
      waiting={live && !!waiting}
      swap={kept.swap}
      swapClass={swapClass}
    />
  );
}
