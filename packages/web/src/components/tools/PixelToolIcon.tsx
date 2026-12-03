import { memo } from 'react';
import { pixelMetrics, RANK_OPACITY, STAGE, statePaths, type MotionKind, type PixelState, type TonePaths } from './pixel-tools';

/**
 * A step's pixel icon, still: the three tone paths of one frame on the 17 × 17 stage, in the colour of where it sits.
 * `state` draws the step as it stands: at rest, waiting for approval (the tool caught in its action, clamped at the
 * corners), failed, stopped, or not started yet.
 *
 * The box is `size` square. On the page it is redrawn at a whole number of device pixels a cell (`snapPixelIcon`), so
 * no cell is lost between two pixels at 12, 14 or 16 px on any screen.
 */
export const PixelToolIcon = memo(function PixelToolIcon({ kind, size = 16, state = 'rest' }: { kind: MotionKind; size?: number; state?: PixelState }) {
  return <PixelPaths paths={statePaths(kind, state)} size={size} kind={kind} />;
});

/** The svg the still icon and the moving one share. The moving one rewrites its three `d` and nothing else. */
export function PixelPaths({ paths, size, kind }: { paths: TonePaths; size: number; kind?: MotionKind }) {
  return (
    <svg
      className="pxi"
      data-tool={kind}
      viewBox={`0 0 ${STAGE} ${STAGE}`}
      width={size}
      height={size}
      shapeRendering="crispEdges"
      fill="currentColor"
      aria-hidden="true"
      focusable="false"
      ref={snapPixelIcon}
    >
      {paths.map((d, i) => (
        <path key={i} d={d} {...(RANK_OPACITY[i] < 1 ? { opacity: RANK_OPACITY[i] } : {})} />
      ))}
    </svg>
  );
}

let watching = false;

/** Redraws every pixel icon on the page when the screen's pixel density changes (a window moved to another screen). */
function watchDensity() {
  if (watching || typeof matchMedia !== 'function' || typeof window === 'undefined') return;
  watching = true;
  const query = matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
  query.addEventListener(
    'change',
    () => {
      watching = false;
      document.querySelectorAll<SVGSVGElement>('svg.pxi').forEach(snapPixelIcon);
      watchDensity();
    },
    { once: true },
  );
}

/** Sizes a pixel icon so each cell is whole device pixels, centred by the slot it sits in. */
export function snapPixelIcon(el: SVGSVGElement | null) {
  if (!el || typeof window === 'undefined') return;
  const size = Number(el.getAttribute('width')) || 16;
  const { css } = pixelMetrics(size, window.devicePixelRatio || 1);
  const px = `${Math.round(css * 1000) / 1000}px`;
  if (el.style.width !== px) {
    el.style.width = px;
    el.style.height = px;
  }
  watchDensity();
}
