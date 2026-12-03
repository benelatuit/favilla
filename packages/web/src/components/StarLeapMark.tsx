import { useLayoutEffect, useRef, type RefObject } from 'react';
import { frameToTonePaths, RANK_OPACITY, type StarLeapFrame, type StarLeapRun } from './star-leap-motion';

/**
 * The Star-Leap mark drawn from a frame of its motion (star-leap-motion.ts): three paths in the ink it stands in
 * (`currentColor`), at the brand's three strengths, faintest first. The motion's reach past the mark spills over the
 * view box (`overflow: visible`), so the box it takes in the layout is the mark's own.
 */
export function StarPaths({ d, refs }: { d: readonly string[]; refs?: RefObject<(SVGPathElement | null)[]> }) {
  return (
    <>
      {RANK_OPACITY.map((opacity, i) => (
        <path
          key={opacity}
          ref={refs ? (el) => void (refs.current[i] = el) : undefined}
          d={d[i]}
          fill="currentColor"
          fillOpacity={opacity < 1 ? opacity : undefined}
        />
      ))}
    </>
  );
}

/** Sets only the paths whose shape changed: a frame where nothing moved writes nothing to the page. */
export function pathWriter(paths: () => (SVGPathElement | null)[], compact: boolean) {
  let drawn: string[] = [];
  return (frame: StarLeapFrame) => {
    const d = frameToTonePaths(frame, { compact });
    const els = paths();
    for (let i = 0; i < d.length; i++) {
      if (d[i] === drawn[i]) continue;
      els[i]?.setAttribute('d', d[i]);
    }
    drawn = d;
  };
}

/**
 * A mark that plays a run (createStarLeapRun) to its end, one frame per display frame, writing the paths in place so
 * React draws nothing per frame. The loop stops once the run is released, or when the mark leaves the page; the run
 * itself lives on, so a mark drawn in its place (the launch's sheet after the boot screen) carries it on from there.
 */
export function StarLeapMark({ run, size, viewBox, className }: { run: StarLeapRun; size: number; viewBox: string; className?: string }) {
  const refs = useRef<(SVGPathElement | null)[]>([]);
  const d = frameToTonePaths(run.frame());
  useLayoutEffect(() => {
    if (run.phase === 'released' || typeof requestAnimationFrame !== 'function') return;
    const write = pathWriter(() => refs.current, false);
    let last: number | null = null;
    let raf = 0;
    const tick = (now: number) => {
      // A frame late by more than 50 ms (a hidden window) moves the run on 50 ms, not the whole gap.
      const dt = last === null ? 0 : Math.min(50, now - last);
      last = now;
      write(run.step(dt));
      raf = run.phase === 'released' ? 0 : requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [run]);
  return (
    <svg className={['star-leap', className].filter(Boolean).join(' ')} viewBox={viewBox} width={size} height={size} overflow="visible" aria-hidden="true" focusable="false">
      <StarPaths d={d} refs={refs} />
    </svg>
  );
}
