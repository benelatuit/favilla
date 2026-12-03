import { useRef, type CSSProperties } from 'react';
import { PRISM_GRID } from '@favilla/core/brand/mark';
import { useStir, type ClaimSpec, type Mover } from '../lib/stir';
import { pathWriter, StarPaths } from './StarLeapMark';
import { createStarLeapRun, frameToTonePaths, standardFrame, type StarLeapMotion, type StarLeapRun } from './star-leap-motion';

/**
 * What is under way, as the Star-Leap mark in motion (star-leap-motion.ts), in the text colour of where it sits. Each
 * kind of work has its own choreography of the same mark: writing, a tool or a load under way (`write`) is the spark
 * leaping round the star; thinking (`think`) and waiting to try again (`wait`, slower and paler) a calm wave turning
 * the cells over; folding the context (`fold`) the star parting into its quarters and locking back. It moves only
 * while the work lasts, so nothing moves on an idle window.
 *
 * One place on the page moves at a time (lib/stir.ts): the turn's line at the end of the conversation claims the
 * motion as the turn (`claim="turn"`), every other pen as the rest. Handed the motion, a pen plays its loop; asked to
 * give it up, it goes home to the still mark first, then stands, quieter, while another place moves. The styles are
 * `.pen` in base.css.
 */
export type PenMode = 'write' | 'think' | 'wait' | 'fold';

/** The choreography each kind of work plays, and how fast. */
export const PEN_MOTION: Record<PenMode, { motion: StarLeapMotion; speed: number }> = {
  write: { motion: 'leap', speed: 1 },
  think: { motion: 'flip', speed: 1 },
  wait: { motion: 'flip', speed: 0.72 },
  fold: { motion: 'assembly', speed: 1 },
};

/** The mark's side, from the width the callers give: 14 px in a compact row, 16 px beside text, 18 px for a turn. */
export function penSize(width: number): 14 | 16 | 18 {
  return width <= 13 ? 14 : width <= 20 ? 16 : 18;
}

const TURN: ClaimSpec = { kind: 'turn' };
const AMBIENT: ClaimSpec = { kind: 'ambient' };
/** The mark's own grid: the motion's reach past it spills over, so the pen's box is the mark's. */
const VIEW_BOX = `0 0 ${PRISM_GRID} ${PRISM_GRID}`;
/** The still mark, as a pen draws it. */
const STILL = frameToTonePaths(standardFrame(), { compact: true });

const reduced = () => typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;

/**
 * Plays the pen's mark while it has the motion and takes it home when it is asked to stand, by an attribute the styles
 * read: `fading` on its way home (still at full strength), `held` once it stands. The frames are written to the three
 * paths in place, one per display frame, and none at all once it stands.
 */
export function penMover(el: Element, want: () => { motion: StarLeapMotion; speed: number }): Mover {
  const paths = () => [...el.querySelectorAll('path')];
  const write = pathWriter(paths, true);
  let run: StarLeapRun | null = null;
  let raf = 0;
  let last: number | null = null;
  /** Told to move: a run that goes home (its mode changed) starts the next from the still mark. */
  let wanted = false;
  let home: { promise: Promise<void>; done: () => void } | undefined;

  const set = (state?: 'fading' | 'held') => (state ? el.setAttribute('data-held', state) : el.removeAttribute('data-held'));
  const fresh = () => createStarLeapRun(want().motion, { compact: true, holdMs: 0 });
  const arrived = () => {
    const done = home?.done;
    home = undefined;
    done?.();
  };
  const stop = () => {
    if (raf) cancelAnimationFrame(raf);
    raf = 0;
    last = null;
  };
  const rest = () => {
    stop();
    run = null;
    write(standardFrame());
    set('held');
    arrived();
  };

  const tick = (now: number) => {
    raf = 0;
    if (!run) return;
    const dt = last === null ? 0 : Math.min(50, now - last);
    last = now;
    const { motion, speed } = want();
    // The work changed its kind: this motion goes home, and the next one starts from there.
    if (wanted && run.phase === 'loading' && run.motion !== motion) run.ready();
    write(run.step(dt * speed));
    if (run.phase === 'holding' || run.phase === 'released') {
      if (!wanted) return rest();
      run = fresh();
    }
    raf = requestAnimationFrame(tick);
  };

  return {
    move() {
      if (reduced() || typeof requestAnimationFrame !== 'function') return;
      wanted = true;
      set();
      // Wanted back on its way home: it goes on from where it is, and the one waiting for it to stand need not.
      arrived();
      run ??= fresh();
      if (!raf) raf = requestAnimationFrame(tick);
    },
    hold(settle) {
      wanted = false;
      if (!settle || !run || !raf) {
        rest();
        return Promise.resolve();
      }
      if (home) return home.promise;
      set('fading');
      run.ready();
      let done = () => {};
      const promise = new Promise<void>((resolve) => (done = resolve));
      home = { promise, done };
      return promise;
    },
    dispose() {
      stop();
      arrived();
    },
  };
}

export function Pen({ mode = 'write', width = 20, label, claim = 'ambient' }: { mode?: PenMode; width?: number; label?: string; claim?: 'turn' | 'ambient' }) {
  const ref = useRef<HTMLSpanElement>(null);
  const motion = useRef(PEN_MOTION[mode]);
  motion.current = PEN_MOTION[mode];
  useStir(ref, claim === 'turn' ? TURN : AMBIENT, (el) => penMover(el, () => motion.current));
  return (
    <span
      ref={ref}
      className={`pen is-${mode}`}
      data-motion={PEN_MOTION[mode].motion}
      style={{ '--pen-s': `${penSize(width)}px` } as CSSProperties}
      role={label ? 'img' : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
    >
      <svg viewBox={VIEW_BOX} overflow="visible" aria-hidden="true" focusable="false">
        <StarPaths d={STILL} />
      </svg>
    </span>
  );
}
