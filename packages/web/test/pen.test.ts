import fs from 'node:fs';
import path from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PRISM_CELLS, PRISM_GRID, PRISM_TONES } from '@favilla/core/brand/mark';
import * as intro from '../src/components/LaunchIntro';
import { Pen, PEN_MOTION, penMover, penSize, type PenMode } from '../src/components/Pen';
import {
  createStarLeapRun,
  frameToTonePaths,
  motionOf,
  RANK_OPACITY,
  STAGE_PAD,
  STAGE_SIZE,
  standardFrame,
  type StarLeapFrame,
  type StarLeapMotion,
} from '../src/components/star-leap-motion';
import { readStyles } from './styles';

const src = path.join(import.meta.dirname, '../src');
const styles = path.join(src, 'styles');
const read = (file: string) => fs.readFileSync(path.join(styles, file), 'utf8');
const MOTIONS: StarLeapMotion[] = ['leap', 'assembly', 'flip'];

/** The brand's cells as `x,y:rank`, rank 1 the faintest tone. */
const rankOf = new Map([...PRISM_TONES].sort((a, b) => a.opacity - b.opacity).map(({ tone }, i) => [tone, i + 1]));
const BRAND = PRISM_CELLS.map((c) => `${c.c},${c.r}:${rankOf.get(c.tone)}`).sort();

/** A frame's whole cells as `x,y:rank`, in the mark's own coordinates. */
function cellsOf(f: StarLeapFrame): string[] {
  const out: string[] = [];
  for (let k = 0; k < f.grid.length; k++) if (f.grid[k]) out.push(`${(k % STAGE_SIZE) - STAGE_PAD},${Math.floor(k / STAGE_SIZE) - STAGE_PAD}:${f.grid[k]}`);
  return out.sort();
}

/** The cells three tone paths cover, read back from their row rectangles (`M x y h n v1 h-n z`). */
function cellsOfPaths(d: readonly string[]): string[] {
  const out: string[] = [];
  d.forEach((path, i) => {
    for (const m of path.matchAll(/M(-?\d+) (-?\d+)h(\d+)v1h-\d+z/g)) for (let n = 0; n < +m[3]; n++) out.push(`${+m[1] + n},${m[2]}:${i + 1}`);
  });
  return out.sort();
}

const sameAsStill = (f: StarLeapFrame) => cellsOf(f).join() === BRAND.join() && f.tiles.length === 0;

describe('the Star-Leap motion, from the brand’s own cells', () => {
  it('stands still as the brand’s mark, every cell in its tone', () => {
    expect(cellsOf(standardFrame())).toEqual(BRAND);
    expect(cellsOfPaths(frameToTonePaths(standardFrame()))).toEqual(BRAND);
    expect(RANK_OPACITY).toEqual([...PRISM_TONES].map((t) => t.opacity).sort((a, b) => a - b));
    expect(RANK_OPACITY).toEqual([0.52, 0.78, 1]);
    expect(STAGE_SIZE).toBe(PRISM_GRID + 2 * STAGE_PAD);
    // Without the mote, one cell fewer.
    expect(cellsOf(standardFrame({ dust: false }))).toHaveLength(BRAND.length - 1);
  });

  it('writes no grid of its own anywhere in the window’s source', () => {
    const files = (fs.readdirSync(src, { recursive: true }) as string[]).filter((f) => /\.(tsx?|css)$/.test(f));
    for (const f of files) expect(fs.readFileSync(path.join(src, f), 'utf8'), f).not.toMatch(/['"`][.+o#]{17}['"`]/);
    const kernel = fs.readFileSync(path.join(src, 'components/star-leap-motion.ts'), 'utf8');
    expect(kernel).toMatch(/from '@favilla\/core\/brand\/mark'/);
    expect(kernel).not.toMatch(/MATRIX|PRISM_ROWS/);
  });

  for (const id of MOTIONS) {
    describe(id, () => {
      const m = motionOf(id);

      it('starts from the still mark, so nothing jumps when it is handed the motion', () => {
        expect(m.id).toBe(id);
        expect(sameAsStill(m.frame(0))).toBe(true);
        expect(sameAsStill(m.frame(0, { compact: true }))).toBe(true);
      });

      it('moves: its loop draws other pictures than the still mark', () => {
        let moved = 0;
        for (let t = 0; t < m.period; t += 37) if (!sameAsStill(m.frame(t))) moved++;
        expect(moved).toBeGreaterThan(5);
      });

      it('goes home to the exact still mark from any moment, within its longest settle', () => {
        for (const compact of [false, true]) {
          for (let t = 0; t < m.period * 2; t += 7) {
            const plan = m.settle(t, { compact });
            expect(plan.duration, `${t}`).toBeLessThanOrEqual(m.maxSettle);
            expect(sameAsStill(plan.frame(plan.duration)), `${id} from ${t}`).toBe(true);
            expect(sameAsStill(plan.frame(plan.duration + 500))).toBe(true);
          }
        }
      });

      it('draws only the brand’s three tones, and keeps within two cells of the mark when compact', () => {
        for (let t = 0; t < m.period; t += 11) {
          const f = m.frame(t, { compact: true });
          for (const cell of cellsOf(f)) {
            const [x, y] = cell.split(/[,:]/).map(Number);
            expect(Math.min(x, y), `${id} at ${t}`).toBeGreaterThanOrEqual(-2);
            expect(Math.max(x, y), `${id} at ${t}`).toBeLessThanOrEqual(PRISM_GRID + 1);
          }
          for (const d of frameToTonePaths(f, { compact: true })) expect(d).toMatch(/^(M-?\d+ -?\d+h\d+v1h-\d+z)*$/);
        }
      });
    });
  }

  it('settles quickest from the flip, and the launch’s assembly within 370 ms', () => {
    expect(motionOf('flip').maxSettle).toBeLessThanOrEqual(200);
    expect(motionOf('assembly').maxSettle).toBeLessThanOrEqual(370);
    // A pen hands the motion over within the arbiter's longest handover (lib/stir.ts, 800 ms).
    expect(motionOf('leap').maxSettle).toBeLessThanOrEqual(800);
  });

  it('turns a compact flip’s cells as whole cells a tone fainter, never as dots too small for a 1× screen', () => {
    const m = motionOf('flip');
    let turned = 0;
    for (let t = 0; t < m.period; t += 13) {
      const f = m.frame(t);
      if (!f.tiles.length) continue;
      turned++;
      const compact = frameToTonePaths(f, { compact: true });
      // Every shape is a whole number of whole cells.
      for (const d of compact) expect(d).toMatch(/^(M-?\d+ -?\d+h\d+v1h-\d+z)*$/);
      // At full size the same frame keeps its smaller dots.
      expect(frameToTonePaths(f).join('')).toMatch(/\.\d/);
    }
    expect(turned).toBeGreaterThan(20);
  });

  it('runs: loops, goes home on ready from any moment, holds, then is released', () => {
    for (const id of MOTIONS) {
      for (const at of [0, 333, 1234, 2718]) {
        const released = vi.fn();
        const run = createStarLeapRun(id, { holdMs: 140, onRelease: released });
        expect(run.phase).toBe('loading');
        run.step(at);
        expect(run.elapsed).toBe(at);
        expect(run.settleMs).toBeNull();
        expect(run.ready()).toBe(true);
        expect(run.ready()).toBe(false);
        const settle = run.settleMs!;
        expect(settle).toBeLessThanOrEqual(motionOf(id).maxSettle);
        if (settle > 0) {
          expect(run.phase).toBe('settling');
          run.step(settle);
        }
        expect(run.phase).toBe('holding');
        expect(sameAsStill(run.frame())).toBe(true);
        run.step(139);
        expect(released).not.toHaveBeenCalled();
        run.step(1);
        expect(run.phase).toBe('released');
        expect(released).toHaveBeenCalledOnce();
        expect(sameAsStill(run.step(100))).toBe(true);
      }
    }
  });

  it('stands still throughout with motion reduced, and goes home at once', () => {
    const run = createStarLeapRun('leap', { reducedMotion: true, holdMs: 0 });
    for (let i = 0; i < 40; i++) expect(sameAsStill(run.step(53))).toBe(true);
    run.ready();
    expect(run.settleMs).toBe(0);
    expect(run.phase).toBe('released');
  });
});

describe('the pen, what is under way', () => {
  it('plays a choreography for each kind of work', () => {
    expect(Object.fromEntries(Object.entries(PEN_MOTION).map(([mode, v]) => [mode, v.motion]))).toEqual({ write: 'leap', think: 'flip', wait: 'flip', fold: 'assembly' });
    expect(PEN_MOTION.wait.speed).toBe(0.72);
    expect(PEN_MOTION.think.speed).toBe(1);
  });

  it('is a square mark of 14, 16 or 18 px from the width its callers give', () => {
    expect([10, 11, 12, 13].map(penSize)).toEqual([14, 14, 14, 14]);
    expect([14, 20].map(penSize)).toEqual([16, 16]);
    expect([21, 24, 32].map(penSize)).toEqual([18, 18, 18]);
  });

  it('is drawn as the still mark in the ink of where it sits, three paths at the brand’s strengths', () => {
    for (const [mode, width, size] of [['write', 24, 18], ['think', undefined, 16], ['wait', 12, 14], ['fold', 12, 14]] as const) {
      const html = renderToStaticMarkup(createElement(Pen, { mode: mode as PenMode, width }));
      expect(html).toContain(`<span class="pen is-${mode}" data-motion="${PEN_MOTION[mode].motion}" style="--pen-s:${size}px" aria-hidden="true">`);
      expect(html).toContain(`<svg viewBox="0 0 ${PRISM_GRID} ${PRISM_GRID}" overflow="visible" aria-hidden="true" focusable="false">`);
      const paths = [...html.matchAll(/<path d="([^"]*)" fill="currentColor"(?: fill-opacity="([\d.]+)")?>/g)];
      expect(paths.map((p) => p[2])).toEqual(['0.52', '0.78', undefined]);
      expect(cellsOfPaths(paths.map((p) => p[1]))).toEqual(BRAND);
      expect(html).not.toMatch(/#[0-9a-f]{3,8}\b|rgb|hsl|gradient|filter|<rect|<i>/i);
    }
    const labelled = renderToStaticMarkup(createElement(Pen, { label: 'Loading' }));
    expect(labelled).toContain('role="img" aria-label="Loading"');
  });

  describe('its mover', () => {
    let frames: Map<number, FrameRequestCallback>;
    let ids: number;
    let reduce: boolean;
    let now: number;
    const flush = (ms = 16) => {
      now += ms;
      const due = [...frames.values()];
      frames.clear();
      for (const cb of due) cb(now);
    };
    const element = () => {
      const paths = [0, 1, 2].map(() => ({ d: '', setAttribute(_: string, v: string) { this.d = v; } }));
      const attrs = new Map<string, string>();
      return {
        paths,
        attrs,
        el: {
          querySelectorAll: () => paths,
          setAttribute: (k: string, v: string) => attrs.set(k, v),
          removeAttribute: (k: string) => attrs.delete(k),
          getAttribute: (k: string) => attrs.get(k) ?? null,
        } as unknown as Element,
      };
    };
    const still = frameToTonePaths(standardFrame(), { compact: true });

    beforeEach(() => {
      frames = new Map();
      ids = 0;
      reduce = false;
      now = 0;
      vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => (frames.set(++ids, cb), ids));
      vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id));
      vi.stubGlobal('matchMedia', (q: string) => ({ matches: reduce && q === '(prefers-reduced-motion: reduce)' }));
    });
    afterEach(() => vi.unstubAllGlobals());

    it('plays its loop on the paths in place, frame by frame, only while it has the motion', () => {
      const { el, paths, attrs } = element();
      const mover = penMover(el, () => PEN_MOTION.write);
      mover.move();
      expect(attrs.has('data-held')).toBe(false);
      const seen = new Set<string>();
      for (let i = 0; i < 200; i++) {
        flush();
        seen.add(paths.map((p) => p.d).join('|'));
      }
      expect(seen.size).toBeGreaterThan(10);
      expect(frames.size).toBe(1);
    });

    it('goes home to the still mark before it hands the motion over, then stands quiet with no frame asked for', async () => {
      for (const mode of ['write', 'think', 'wait', 'fold'] as const) {
        for (const loops of [7, 41, 113]) {
          const { el, paths, attrs } = element();
          const mover = penMover(el, () => PEN_MOTION[mode]);
          mover.move();
          for (let i = 0; i < loops; i++) flush();
          let stood = false;
          const home = mover.hold(true).then(() => (stood = true));
          expect(mover.hold(true)).toBe(mover.hold(true));
          for (let i = 0; i < 60 && !stood; i++) {
            flush();
            await Promise.resolve();
          }
          await home;
          expect(stood, `${mode} after ${loops} frames`).toBe(true);
          expect(attrs.get('data-held')).toBe('held');
          expect(paths.map((p) => p.d)).toEqual(still);
          expect(frames.size).toBe(0);
        }
      }
    });

    it('stands at once when told to stand without settling, and asks for no frame after it is gone', async () => {
      const { el, paths, attrs } = element();
      const mover = penMover(el, () => PEN_MOTION.think);
      mover.move();
      for (let i = 0; i < 30; i++) flush();
      await mover.hold(false);
      expect(attrs.get('data-held')).toBe('held');
      expect(paths.map((p) => p.d)).toEqual(still);
      expect(frames.size).toBe(0);
      mover.move();
      expect(frames.size).toBe(1);
      mover.dispose?.();
      expect(frames.size).toBe(0);
    });

    it('goes on from where it is when the motion is wanted back on its way home', async () => {
      const { el, attrs } = element();
      const mover = penMover(el, () => PEN_MOTION.write);
      mover.move();
      for (let i = 0; i < 40; i++) flush();
      const home = mover.hold(true);
      expect(attrs.get('data-held')).toBe('fading');
      flush();
      mover.move();
      await home;
      expect(attrs.has('data-held')).toBe(false);
      for (let i = 0; i < 80; i++) flush();
      expect(frames.size).toBe(1);
    });

    it('never asks for a frame with motion reduced', () => {
      reduce = true;
      const { el } = element();
      const mover = penMover(el, () => PEN_MOTION.write);
      mover.move();
      expect(frames.size).toBe(0);
    });

    it('takes its motion home and starts the next when the work changes its kind', () => {
      const { el } = element();
      let mode: PenMode = 'write';
      const mover = penMover(el, () => PEN_MOTION[mode]);
      mover.move();
      for (let i = 0; i < 20; i++) flush();
      mode = 'think';
      // The leap goes home (at most its longest settle), and the flip carries on from the still mark.
      for (let i = 0; i < 60; i++) flush();
      expect(frames.size).toBe(1);
    });
  });

  describe('its styles', () => {
    const base = read('base.css');

    it('has no ink bar left, and no animation of its own: the frames are drawn in script', () => {
      expect(base).not.toMatch(/pen-ink|@keyframes pen-|--pen-w|--pen-h|--pen-play/);
      const rules = [...base.matchAll(/([^{}]*\.pen[^{}]*)\{([^{}]*)\}/g)];
      expect(rules.length).toBeGreaterThan(2);
      for (const [, selector, body] of rules) expect(body, selector).not.toMatch(/animation|gradient|blur|box-shadow|border-radius|background/);
    });

    it('takes the mark’s square in the layout, and lets the motion spill over it', () => {
      expect(base).toMatch(/\.pen \{[^}]*width: var\(--pen-s, 16px\);[^}]*height: var\(--pen-s, 16px\);/);
      expect(base).toMatch(/\.pen svg \{[^}]*overflow: visible;/);
    });

    it('stands quieter while another place has the motion, and at full strength with motion reduced', () => {
      expect(base).toMatch(/@media \(prefers-reduced-motion: no-preference\) \{\s*\.pen\[data-held='held'\] svg \{\s*opacity: 0\.42;/);
      expect(base).not.toMatch(/@media \(prefers-reduced-motion: reduce\) \{[^}]*\.pen/);
    });

    it('is the only mark of work under way: no turning ring is left', () => {
      // A background job's escapement (jobs.css) is the one hand that goes round, and it never spins: it steps a twelfth
      // of a turn at a time, as a clock's second hand does.
      const escapement = /@keyframes job-escapement \{[^{}]*\{[^{}]*\}\s*\}/;
      for (const [file, css] of Object.entries(readStyles())) {
        expect(css.replace(escapement, ''), file).not.toMatch(/@keyframes spin\b|\.spindle\b|\.spin\b|rotate\(360deg\)/);
      }
      expect(read('jobs.css')).toMatch(escapement);
      for (const m of read('jobs.css').matchAll(/animation:\s*job-escapement[^;]*;/g)) expect(m[0]).toMatch(/steps\(12, end\)/);
    });
  });
});

describe('the boot screen’s mark', () => {
  const stubWindow = (reduce = false) => {
    const target = new EventTarget() as EventTarget & { matchMedia: (q: string) => { matches: boolean } };
    target.matchMedia = (q: string) => ({ matches: reduce && q === '(prefers-reduced-motion: reduce)' });
    vi.stubGlobal('window', target);
  };
  beforeEach(() => {
    intro.resetLaunchIntroForTest();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  });
  afterEach(() => {
    intro.resetLaunchIntroForTest();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('has no pen or bar under it, only the mark', () => {
    const html = renderToStaticMarkup(createElement(intro.BootScreen));
    expect(html).not.toMatch(/pen|<span|<rect|<img/);
    const source = fs.readFileSync(path.join(src, 'components/LaunchIntro.tsx'), 'utf8');
    expect(source).not.toMatch(/<Pen\b|from '\.\/Pen'|boot-pen/);
    expect(read('shell.css')).not.toMatch(/\.boot-pen/);
  });

  it('assembles itself once lit, and the sheet carries it on, locks it home and holds a beat before it lifts', () => {
    stubWindow();
    intro.noteBootShown();
    vi.advanceTimersByTime(900);
    const run = intro.startBootMotion();
    expect(run.motion).toBe('assembly');
    // The boot screen's frames played the loop to a moment the star stands parted.
    run.step(1700);
    expect(sameAsStill(run.frame())).toBe(false);
    const launch = intro.claimLaunch();
    expect(launch?.phase).toBe('strike');
    const settle = run.settleMs!;
    expect(settle).toBeGreaterThan(0);
    expect(settle).toBeLessThanOrEqual(intro.LAUNCH_SETTLE_MAX_MS);
    const html = renderToStaticMarkup(createElement(intro.LaunchCurtain));
    expect(html).toMatch(/^<div class="launch-veil" aria-hidden="true"><svg class="star-leap launch-mark" viewBox="-1 -1 19 19" width="64" height="64" overflow="visible"/);
    expect(html).not.toMatch(/pen|is-igniting/);
    vi.advanceTimersByTime(settle + intro.LAUNCH_HOLD_MS - 1);
    expect(intro.getLaunch()?.phase).toBe('strike');
    vi.advanceTimersByTime(1);
    expect(intro.getLaunch()?.phase).toBe('lift');
    vi.advanceTimersByTime(intro.LAUNCH_LIFT_MS);
    expect(intro.getLaunch()).toBeNull();
    expect(settle + intro.LAUNCH_HOLD_MS + intro.LAUNCH_LIFT_MS).toBeLessThanOrEqual(intro.LAUNCH_MAX_MS);
  });

  it('lifts at once when the assembling mark already stands still', () => {
    stubWindow();
    intro.noteBootShown();
    vi.advanceTimersByTime(400);
    intro.startBootMotion().step(100);
    expect(intro.claimLaunch()?.phase).toBe('lift');
  });
});
