import { memo, type CSSProperties } from 'react';
import type { Tick } from '../../lib/rhythm';

/** Each tone's tick, in px: a change stands tallest, a command next, a look lowest (rhythm.ts). */
const HEIGHT: Record<Tick['tone'], number> = { change: 10, run: 8, media: 8, agent: 8, look: 5, other: 5 };
const W = 2;
const GAP = 2;
const H = 10;

/**
 * A run of steps as a row of ticks on its folded line, one a step: what sort each was by its height and tone, a
 * failure left standing in the fault ink, the step at work at the end drawn as a stylus would: its column capped by a
 * nib a hair wider than the stroke, the two climbing in four strokes on the pen's beat (rail.css). One small drawing,
 * no element a tick, so a long conversation of folded turns pays almost nothing for it. The words beside it say the same.
 */
export const StepRhythm = memo(
  function StepRhythm({ ticks }: { ticks: Tick[] }) {
    if (ticks.length < 2) return null;
    const width = ticks.length * (W + GAP) - GAP;
    return (
      <svg className="rhythm" width={width} height={H} viewBox={`0 0 ${width} ${H}`} aria-hidden="true">
        {ticks.map((k, i) => {
          const h = HEIGHT[k.tone];
          const x = i * (W + GAP);
          const tick = <rect key={i} className={`rt is-${k.tone}${k.failed ? ' is-fault' : ''}${k.live ? ' is-live' : ''}`} x={x} y={H - h} width={W} height={h} rx={k.live ? 0 : 1} />;
          if (!k.live) return tick;
          // The nib: a 1 px cap on the column, a pixel past it each side, so the step at work stands apart even still.
          return (
            <g key={i} className="rt-stylus" style={{ '--rt-h': `${h}px` } as CSSProperties}>
              {tick}
              <rect className="rt-nib" x={x - 1} y={H - h} width={W + 2} height={1} />
            </g>
          );
        })}
      </svg>
    );
  },
  (a, b) => a.ticks.length === b.ticks.length && a.ticks.every((k, i) => k.tone === b.ticks[i].tone && k.failed === b.ticks[i].failed && k.live === b.ticks[i].live),
);
