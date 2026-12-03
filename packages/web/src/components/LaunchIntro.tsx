import { useEffect, useState, useSyncExternalStore, type CSSProperties } from 'react';
import { IGNITE, PRISM_CELLS, PRISM_GRID, PRISM_TONE_PATHS, PRISM_TONES, type PrismRole, type PrismTone } from '@favilla/core/brand/mark';
import { StarLeapMark } from './StarLeapMark';
import { createStarLeapRun, motionOf, type StarLeapRun } from './star-leap-motion';

/**
 * The window's start: the mark from the app's icon, bare on the sheet, while the engine answers (`BootScreen`), then once,
 * when the window is first ready, the sheet lifted off the board laid out underneath (`LaunchCurtain`). The window is
 * mounted under the sheet on its first ready frame, so nothing waits on the motion: focus, typing and clicks reach
 * it at once, and a key or a press lifts the sheet sooner. The mark ignites once (shell.css, `.favilla-mark.is-igniting`);
 * a start slower than that sees the mark assemble itself over and over (`assembly`, star-leap-motion.ts) until the
 * window is ready, when it locks home, holds a beat, and the sheet lifts (`.launch-veil`, `.app.is-launching`).
 */

// ── the mark ────────────────────────────────────────────────────────────

/**
 * The mark is Favilla's Star-Leap emblem as `@favilla/core/brand/mark` defines it, the one source the app icon, the
 * favicon, the desktop icon and the terminal banner are drawn from: its 17 × 17 grid, its three tones, its cells with
 * the part of the ignition each belongs to, one path per tone, and the ignition's beats. They are passed on from here
 * unchanged for the window's own callers; nothing of the mark is written out again in this file.
 */
export { IGNITE, PRISM_CELLS, PRISM_GRID, PRISM_ROWS, PRISM_TONE_PATHS, PRISM_TONES } from '@favilla/core/brand/mark';
export type { PrismCell, PrismRole, PrismTone } from '@favilla/core/brand/mark';

/** The grid with one empty cell on every side: the mark spans 17 of 19 units, as wide as it stands in the icon. */
export const MARK_VIEW_BOX = `-1 -1 ${PRISM_GRID + 2} ${PRISM_GRID + 2}`;

/**
 * How long the window's ignition plays. The brand's beats (IGNITE, in its own ms) keep their order and spacing and are
 * played in this time, so the mark is lit when the launch's strike ends (LAUNCH_STRIKE_MS) and the start is no slower.
 */
export const MARK_IGNITE_MS = 230;
/** A beat of IGNITE in the window's time. */
export const markMs = (beat: number) => Math.round((beat * MARK_IGNITE_MS) / IGNITE.done);

/** A tone's ink: the ink the mark stands in (`currentColor`) at the tone's strength, with no colour of its own. */
const strength = (opacity: number) => (opacity < 1 ? opacity : undefined);

/** The squares of a tone's path, each with the cell it draws, read from the brand's own path. */
const SQUARES: Record<PrismTone, { key: string; d: string }[]> = Object.fromEntries(
  PRISM_TONES.map(({ tone }) => [
    tone,
    (PRISM_TONE_PATHS[tone].match(/M[^M]+/g) ?? []).map((d) => ({ key: d.match(/^M(\d+) (\d+)/)!.slice(1).join(','), d })),
  ]),
) as Record<PrismTone, { key: string; d: string }[]>;

type TonePath = { tone: PrismTone; opacity: number; d: string };

/** The brand's paths cut down to the given cells, one per tone, in the brand's order. */
function pathsOf(cells: ReadonlySet<string>): TonePath[] {
  return PRISM_TONES.flatMap(({ tone, opacity }) => {
    const d = SQUARES[tone].filter((s) => cells.has(s.key)).map((s) => s.d).join('');
    return d ? [{ tone, opacity, d }] : [];
  });
}

/** The still mark, in the title bar and the simple bar: the brand's three paths as they are. */
const MARK_STILL: TonePath[] = PRISM_TONES.map(({ tone, opacity }) => ({ tone, opacity, d: PRISM_TONE_PATHS[tone] }));

/**
 * The igniting mark: a group per part, in the order the brand's beats light them (the core round the empty heart,
 * the inner ring, the outer beams, the spark, the mote). Each part plays from its beat to the next one; the spark's
 * leap runs on to the end. Before its beat the spark sits in the empty heart, five cells left and five down, where it
 * leapt from (shell.css `fm-leap`); the other parts are dark until theirs.
 */
const MARK_PARTS: readonly { role: PrismRole; at: number; ms: number; paths: TonePath[] }[] = (() => {
  const beats = [...new Map(PRISM_CELLS.map((x) => [x.role, x.at])).entries()].sort((a, b) => a[1] - b[1]);
  return beats.map(([role, at], i) => {
    const until = role === 'spark' || i === beats.length - 1 ? IGNITE.done : beats[i + 1][1];
    const cells = new Set(PRISM_CELLS.filter((x) => x.role === role).map((x) => `${x.c},${x.r}`));
    return { role, at: markMs(at), ms: markMs(until) - markMs(at), paths: pathsOf(cells) };
  });
})();

const paths = (parts: TonePath[]) =>
  parts.map(({ tone, opacity, d }) => <path key={tone} d={d} fill="currentColor" fillOpacity={strength(opacity)} />);

/**
 * Favilla's mark, drawn bare in the ink it stands in. `ignite` plays the ignition once (the boot screen's and the
 * launch's): the ms the same mark has already been on screen, so a copy drawn in its place carries it on from where
 * it was. A mark shown past the ignition is drawn lit. `showGrid` is still taken from the callers of the earlier
 * register mark and draws nothing: the mark has no unlit cells.
 */
export function FavillaMark({ size = 18, className, ignite }: { size?: number | string; showGrid?: boolean; className?: string; ignite?: number }) {
  const igniting = ignite !== undefined && ignite < MARK_IGNITE_MS;
  const timing = (at: number, ms: number): CSSProperties => ({ animationDelay: `${at - Math.round(ignite ?? 0)}ms`, animationDuration: `${ms}ms` });
  const classes = ['favilla-mark', igniting && 'is-igniting', className].filter(Boolean).join(' ');
  return (
    <svg className={classes} viewBox={MARK_VIEW_BOX} width={size} height={size} aria-hidden="true" focusable="false">
      {igniting
        ? MARK_PARTS.map((g) => (
            <g key={g.role} className={`fm-${g.role}`} style={timing(g.at, g.ms)}>
              {paths(g.paths)}
            </g>
          ))
        : paths(MARK_STILL)}
    </svg>
  );
}

/**
 * The launch's mark: the starburst bare on the sheet, igniting, then, for a start slow enough, assembling itself (the
 * boot screen's run, carried on by the sheet from the frame it was at). `elapsed` is how long it has been on screen.
 */
function LaunchMark({ elapsed = 0 }: { elapsed?: number }) {
  if (bootRun) return <StarLeapMark run={bootRun} size={64} viewBox={MARK_VIEW_BOX} className="launch-mark" />;
  return <FavillaMark size={64} className="launch-mark" ignite={elapsed} />;
}

// ── the run of one launch ───────────────────────────────────────────────

/** The mark's strike before the sheet lifts: the ignition, played to its end. */
export const LAUNCH_STRIKE_MS = MARK_IGNITE_MS;
/** A start that showed the mark at least this long has seen the strike: the sheet lifts at once. */
export const LAUNCH_SEEN_MS = 220;
/** The sheet lifting, and the window settling under it (the vellum's settle is the longest, 320 ms). */
export const LAUNCH_LIFT_MS = 330;
/** A key or a press during the strike lifts the sheet in this long instead. */
export const LAUNCH_QUICK_MS = 140;
/** The beat the assembled mark holds, locked, before the sheet lifts. */
export const LAUNCH_HOLD_MS = 140;
/** The longest the assembling mark takes to lock home, from any moment of its loop. */
export const LAUNCH_SETTLE_MAX_MS = motionOf('assembly').maxSettle;
/** Nothing of the launch outlasts this, from the first ready frame: the longest strike, then the lift. */
export const LAUNCH_MAX_MS = Math.max(LAUNCH_STRIKE_MS, LAUNCH_SETTLE_MAX_MS + LAUNCH_HOLD_MS) + LAUNCH_LIFT_MS;
/** Once the ignition is over, the boot screen's mark starts assembling itself (its first 200 ms are the still mark). */
export const BOOT_MOTION_MS = MARK_IGNITE_MS;

export interface Launch {
  /** `strike`: the sheet is on, the mark lighting; `lift`: the sheet lifting away, the window settling. */
  phase: 'strike' | 'lift';
  /** Lifted early by a key or a press: the short lift. */
  quick: boolean;
  /** How long the mark had been on screen when the window was ready. */
  elapsed: number;
}

let claimed = false;
let gateSeen = false;
let bootSince: number | undefined;
/** The boot screen's assembling mark, once it has started: the sheet carries it on and takes it home. */
let bootRun: StarLeapRun | null = null;
let current: Launch | null = null;
let timers: ReturnType<typeof setTimeout>[] = [];
let unlisten: (() => void) | undefined;
const listeners = new Set<() => void>();

const now = () => performance.now();

/** The window's classes for a launch: on it for the whole launch, held while the mark strikes, quick when hurried. */
export function launchClasses(launch: Launch | null): string[] {
  if (!launch) return [];
  return ['is-launching', ...(launch.phase === 'strike' ? ['is-launch-held'] : []), ...(launch.quick ? ['is-launch-quick'] : [])];
}

const CLASSES = ['is-launching', 'is-launch-held', 'is-launch-quick'];

/**
 * A step of the launch: the sheet redraws itself, and the window's classes are changed on the window in place. The
 * window is not drawn again for it (the whole page would be, twice in half a second); the window reads the launch as
 * it is whenever it is drawn for anything else, so its classes and these agree.
 */
function set(next: Launch | null) {
  current = next;
  const app = typeof document === 'undefined' ? null : document.querySelector('.app');
  if (app) {
    const on = launchClasses(next);
    for (const c of CLASSES) app.classList.toggle(c, on.includes(c));
  }
  for (const l of listeners) l();
}

function reducedMotion(): boolean {
  return typeof window !== 'undefined' && !!window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;
}

function clear() {
  for (const t of timers) clearTimeout(t);
  timers = [];
  unlisten?.();
  unlisten = undefined;
}

function finish() {
  clear();
  set(null);
}

function lift(quick: boolean) {
  if (!current || current.phase === 'lift') return;
  for (const t of timers) clearTimeout(t);
  timers = [setTimeout(finish, quick ? LAUNCH_QUICK_MS : LAUNCH_LIFT_MS)];
  set({ ...current, phase: 'lift', quick });
}

/** The boot screen's mark is on screen: the launch after it carries the mark's strike on from here. */
export function noteBootShown() {
  bootSince ??= now();
}

/** The boot screen's mark starts assembling itself; the one run, made once per page load. */
export function startBootMotion(): StarLeapRun {
  return (bootRun ??= createStarLeapRun('assembly', { holdMs: LAUNCH_HOLD_MS, reducedMotion: reducedMotion() }));
}

/** A pairing screen stood before the window: the window then comes without the launch. */
export function noteGate() {
  gateSeen = true;
}

/**
 * The launch for the window's first ready frame, decided once per page load: none with motion reduced or after a
 * pairing screen, and never again in the same window (a session opened, settings, a theme switched).
 */
export function claimLaunch(): Launch | null {
  if (claimed) return current;
  claimed = true;
  if (gateSeen || reducedMotion()) return null;
  const elapsed = bootSince === undefined ? 0 : Math.max(0, now() - bootSince);
  // An assembling mark locks home first and holds its beat; one already still, or one that only ignited, lifts as before.
  bootRun?.ready();
  const settle = bootRun?.settleMs ?? 0;
  const strike = settle > 0 ? settle + LAUNCH_HOLD_MS : elapsed >= LAUNCH_SEEN_MS ? 0 : LAUNCH_STRIKE_MS - elapsed;
  current = { phase: strike > 0 ? 'strike' : 'lift', quick: false, elapsed };
  timers = [strike > 0 ? setTimeout(() => lift(false), strike) : setTimeout(finish, LAUNCH_LIFT_MS)];
  // However the phases run, nothing of the launch is left after this.
  timers.push(setTimeout(finish, LAUNCH_MAX_MS));
  if (typeof window !== 'undefined' && window.addEventListener) {
    const early = () => lift(true);
    const options = { capture: true, passive: true } as const;
    window.addEventListener('pointerdown', early, options);
    window.addEventListener('keydown', early, options);
    unlisten = () => {
      window.removeEventListener('pointerdown', early, options);
      window.removeEventListener('keydown', early, options);
    };
  }
  return current;
}

/** The launch now playing, or null. */
export function getLaunch(): Launch | null {
  return current;
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

/** For tests: a fresh page load. */
export function resetLaunchIntroForTest() {
  clear();
  claimed = false;
  gateSeen = false;
  bootSince = undefined;
  bootRun = null;
  current = null;
}

/**
 * The launch for the window, decided on its first ready render so the window's first frame already lies under the
 * sheet. `gated` is a pairing screen standing in its place. It does not draw the window again as the launch steps on
 * (set above changes the window's classes in place); the sheet, LaunchCurtain, follows the steps itself.
 */
export function useLaunchIntro(ready: boolean, gated: boolean): Launch | null {
  if (gated) noteGate();
  else if (ready) claimLaunch();
  return getLaunch();
}

// ── what is drawn ───────────────────────────────────────────────────────

/**
 * While the engine answers: the mark on the sheet at once, igniting, and once it is lit, assembling itself for as long
 * as the start takes. With motion reduced it stands lit.
 */
export function BootScreen() {
  useState(noteBootShown);
  const [, setMoving] = useState(false);
  useEffect(() => {
    if (reducedMotion()) return;
    const timer = setTimeout(() => {
      startBootMotion();
      setMoving(true);
    }, BOOT_MOTION_MS);
    return () => clearTimeout(timer);
  }, []);
  return (
    <div className="boot" aria-busy="true">
      <div className="boot-stack">
        <LaunchMark />
      </div>
    </div>
  );
}

/** The sheet over the window's first frame, the mark on it where the boot screen had it. It takes no input. */
export function LaunchCurtain() {
  const launch = useSyncExternalStore(subscribe, getLaunch, getLaunch);
  if (!launch) return null;
  const classes = ['launch-veil', launch.phase === 'lift' && 'is-lifting', launch.quick && 'is-quick'].filter(Boolean).join(' ');
  return (
    <div className={classes} aria-hidden="true">
      <LaunchMark elapsed={launch.elapsed} />
    </div>
  );
}
