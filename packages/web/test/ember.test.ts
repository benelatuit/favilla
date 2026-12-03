import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Ember, effortKind, FLAME_H, FLAME_W, FOLLOW, FRAMES, fitIndex, flameAt, heatAlong, heatOf, HEAT_ORDER, Lamps, PITCH, SETTLE, SHEET, stepSpring } from '../src/lib/ember';
import type { Effort } from '../src/lib/types';

const sum = (cells: ArrayLike<number>) => Array.prototype.reduce.call(cells, (a: number, b: number) => a + b, 0) as number;
const row = (cells: Float32Array, y: number) => Array.from(cells.slice(y * FLAME_W, (y + 1) * FLAME_W));

describe('the ember pictures', () => {
  it('has a picture for every level, each burning more than the one below', () => {
    const levels: Effort[] = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
    expect(HEAT_ORDER).toEqual(levels);
    for (const frame of FRAMES) {
      expect(frame.length).toBe(FLAME_W * FLAME_H);
      for (const v of frame) expect(v >= 0 && v <= 1).toBe(true);
    }
    for (let i = 1; i < FRAMES.length; i++) expect(sum(FRAMES[i])).toBeGreaterThan(sum(FRAMES[i - 1]));
  });

  it('is each level’s own picture at its heat, and burns up from the coals between two', () => {
    for (let k = 0; k < FRAMES.length; k++) expect(Array.from(flameAt(k))).toEqual(Array.from(FRAMES[k]));
    // Partway to medium the bottom row is medium's already, the top row still low's.
    const low = heatOf('low');
    const part = flameAt(low + 0.45);
    expect(row(part, FLAME_H - 1)).toEqual(row(FRAMES[low + 1], FLAME_H - 1));
    expect(row(part, 0)).toEqual(row(FRAMES[low], 0));
  });

  it('changes by small amounts as the heat rises, with no jump at a level', () => {
    let worst = 0;
    for (let h = 0; h <= HEAT_ORDER.length - 1; h += 0.002) {
      const a = flameAt(h);
      const b = flameAt(h + 0.002);
      for (let i = 0; i < a.length; i++) worst = Math.max(worst, Math.abs(a[i] - b[i]));
    }
    expect(worst).toBeLessThan(0.05);
  });

  it('places a fractional point along a model’s levels at a heat between them', () => {
    const heats = (['low', 'high', 'max'] as Effort[]).map(heatOf);
    expect(heatAlong(heats, 0)).toBe(heatOf('low'));
    expect(heatAlong(heats, 0.5)).toBe((heatOf('low') + heatOf('high')) / 2);
    expect(heatAlong(heats, 2)).toBe(heatOf('max'));
    expect(heatAlong(heats, 9)).toBe(heatOf('max'));
    expect(heatAlong([heatOf('high')], 0.7)).toBe(heatOf('high'));
  });
});

describe('the control a model gets', () => {
  it('is a picture for one level, a switch for off and one level, and a slider otherwise', () => {
    expect(effortKind([])).toBe('fixed');
    expect(effortKind(['high'])).toBe('fixed');
    expect(effortKind(['off', 'high'])).toBe('toggle');
    expect(effortKind(['low', 'high'])).toBe('slider');
    expect(effortKind(['off', 'low', 'medium', 'high'])).toBe('slider');
    expect(effortKind(['minimal', 'low', 'medium', 'high'])).toBe('slider');
    expect(effortKind(['low', 'medium', 'high', 'xhigh', 'max'])).toBe('slider');
  });

  it('shows a saved level the model does not offer as its closest, the lower of two as close', () => {
    expect(fitIndex(['low', 'medium', 'high'], 'medium')).toBe(1);
    expect(fitIndex(['minimal', 'low', 'medium', 'high'], 'xhigh')).toBe(3);
    expect(fitIndex(['off', 'low', 'medium', 'high'], 'max')).toBe(3);
    expect(fitIndex(['low', 'high'], 'medium')).toBe(0);
    expect(fitIndex(['off', 'high'], 'minimal')).toBe(0);
    expect(fitIndex(['low', 'high', 'max'], 'xhigh')).toBe(1);
    expect(fitIndex(['high'], 'low')).toBe(0);
  });
});

describe('the springs', () => {
  const run = (p: { omega: number; zeta: number }, until = 1.5) => {
    const s = { x: 0, v: 0 };
    let peak = 0;
    let rest = -1;
    for (let t = 0; t < until; t += 1 / 60) {
      if (stepSpring(s, 1, 1 / 60, p.omega, p.zeta) && rest < 0) rest = t;
      peak = Math.max(peak, s.x);
    }
    return { peak, rest };
  };

  it('follows a pointer within a frame or so and never passes it', () => {
    const s = { x: 0, v: 0 };
    stepSpring(s, 1, 0.032, FOLLOW.omega, FOLLOW.zeta);
    expect(s.x).toBeGreaterThan(0.85);
    expect(run(FOLLOW).peak).toBeLessThanOrEqual(1);
  });

  it('swings a little past the level it is let go on and settles there', () => {
    const { peak, rest } = run(SETTLE);
    expect(peak).toBeGreaterThan(1.05);
    expect(peak).toBeLessThan(1.15);
    expect(rest).toBeGreaterThan(0.2);
    expect(rest).toBeLessThan(0.8);
  });
});

describe('the ember at work', () => {
  let frames: FrameRequestCallback[] = [];
  let now = 0;
  const tick = (n = 1) => {
    for (let i = 0; i < n; i++) {
      now += 1000 / 60;
      const due = frames;
      frames = [];
      for (const f of due) f(now);
    }
  };
  const ember = (reduced = false) => {
    frames = [];
    vi.stubGlobal('requestAnimationFrame', (f: FrameRequestCallback) => (frames.push(f), frames.length));
    vi.stubGlobal('cancelAnimationFrame', () => {});
    vi.stubGlobal('window', globalThis);
    const e = new Ember({ reduced: () => reduced, seed: 7 });
    e.ladder(['low', 'medium', 'high', 'xhigh', 'max'], 2);
    return e;
  };
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('crosses each level on its way to a chosen one, in order, and settles on it', () => {
    const e = ember();
    const crossed: number[] = [];
    e.onCross = (i) => crossed.push(i);
    e.go(4);
    tick(90);
    expect(crossed).toEqual([3, 4]);
    expect(e.pos.x).toBe(4);
    expect(frames).toEqual([]);
  });

  it('settles a drag on the level nearest where it was let go', () => {
    const e = ember();
    e.follow(0.7);
    tick(10);
    expect(e.pos.x).toBeCloseTo(0.7, 2);
    expect(e.release()).toBe(1);
    tick(90);
    expect(e.pos.x).toBe(1);
    expect(e.index).toBe(1);
  });

  it('jumps straight to the place with less motion, and runs no frames after', () => {
    const e = ember(true);
    const crossed: number[] = [];
    e.onCross = (i) => crossed.push(i);
    e.follow(3.4);
    tick(1);
    expect(e.pos.x).toBe(3.4);
    expect(crossed).toEqual([3]);
    e.release();
    tick(1);
    expect(e.pos.x).toBe(3);
    expect(frames).toEqual([]);
  });

  it('starts over on a new set of levels, on the given one', () => {
    const e = ember();
    e.go(4);
    tick(3);
    e.ladder(['off', 'high'], 1);
    expect(e.pos.x).toBe(1);
    expect(e.goal).toBe(1);
    expect(e.index).toBe(1);
  });

  it('burns from a sheet of frames while the model works, at every level, and stands on one frame otherwise', () => {
    const drawn: Float32Array[] = [];
    vi.spyOn(Lamps.prototype, 'draw').mockImplementation((cells) => void drawn.push(Float32Array.from(cells)));
    const marks = new Set<string>();
    const canvas = {
      style: {},
      getContext: () => null,
      hasAttribute: (name: string) => marks.has(name),
      toggleAttribute: (name: string, on: boolean) => (on ? marks.add(name) : marks.delete(name), on),
    } as unknown as HTMLCanvasElement;
    const levels: Effort[] = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
    const n = FLAME_W * FLAME_H;
    // Lamps as they are drawn: ten strengths, and dark below the faintest.
    const lamps = (sheet: Float32Array, k: number) => Array.from(sheet.subarray(k * n, (k + 1) * n), (v) => (v < 0.05 ? 0 : Math.round(v * 10)));
    const e = ember();
    e.ladder(levels, 0);
    e.picture(canvas);
    expect(marks.has('data-burning')).toBe(false);
    expect(sum(drawn.at(-1)!.subarray(n))).toBe(0);
    e.run(true);
    expect(marks.has('data-burning')).toBe(true);
    for (let i = 0; i < levels.length; i++) {
      e.jump(i);
      const sheet = drawn.at(-1)!;
      expect(sheet.length).toBe(n * SHEET);
      // The first frame is the flame at rest; from one frame to the next, round the loop, a few lamps change at least.
      expect(Array.from(sheet.subarray(0, n))).toEqual(Array.from(FRAMES[heatOf(levels[i])]));
      let changed = 0;
      for (let k = 0; k < SHEET; k++) {
        const a = lamps(sheet, k);
        const b = lamps(sheet, (k + 1) % SHEET);
        changed += a.filter((v, j) => v !== b[j]).length;
      }
      expect(changed / SHEET, levels[i]).toBeGreaterThanOrEqual(3);
    }
    e.run(false);
    expect(marks.has('data-burning')).toBe(false);
    expect(sum(drawn.at(-1)!.subarray(n))).toBe(0);
    // With less motion asked for, the sheet is drawn and marked all the same: composer.css alone holds its first frame.
    const still = ember(true);
    still.picture(canvas);
    still.run(true);
    expect(marks.has('data-burning')).toBe(true);
    expect(sum(drawn.at(-1)!.subarray(n))).toBeGreaterThan(0);
  });
});

describe('the composer’s picture', () => {
  const css = fs.readFileSync(path.join(import.meta.dirname, '../src/styles/composer.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');

  it('is stepped through by the browser a frame of its sheet at a time, and only where motion is allowed', () => {
    const burn = /@media \(prefers-reduced-motion: no-preference\) \{\s*\.effort-pic\[data-burning\] \{\s*animation: effort-burn [\d.]+m?s steps\((\d+)\) infinite;/.exec(css);
    expect(burn).not.toBeNull();
    expect(Number(burn![1])).toBe(SHEET);
    // Moves only transform, so a frame costs no layout and no paint.
    expect(css).toMatch(/@keyframes effort-burn \{\s*to \{\s*transform: translateY\(-100%\);\s*\}\s*\}/);
    expect(css).toMatch(/\.effort-frame \{[^}]*overflow: clip;/);
  });

  it('lays its frames on whole device pixels at any zoom, an empty one after each, so a step shows no part of the next', () => {
    try {
      // 1.1 as a screen gives it, in single precision: twenty of its pixels are a hair over 22 device pixels.
      for (const dpr of [1, 1.100000023841858, 1.25, 1.375, 1.44, 1.65, 0.875, 2]) {
        vi.stubGlobal('window', { devicePixelRatio: dpr });
        vi.stubGlobal('getComputedStyle', () => ({ color: '#000' }));
        const rects: number[][] = [];
        const ctx = { clearRect() {}, fillRect: (x: number, y: number, w: number, h: number) => void rects.push([x, y, w, h]), globalAlpha: 1, fillStyle: '' };
        const canvas = { style: {}, width: 0, height: 0, getContext: () => ctx } as unknown as HTMLCanvasElement;
        const lamps = new Lamps(canvas, FLAME_W, FLAME_H * SHEET, PITCH, FLAME_H);
        // A frame is a lone picture's device pixels and one more, and the canvas exactly the sheet, so that
        // composer.css's steps of a twenty-fourth of it are whole frames.
        const frame = Math.round(FLAME_H * PITCH * dpr) + 1;
        expect(canvas.height, `${dpr}`).toBe(frame * SHEET);
        expect(canvas.style.height, `${dpr}`).toBe(`${(frame * SHEET) / dpr}px`);
        // Every lamp lit: each lies inside its own frame, short of its last pixel, and each frame's rows are a lone
        // picture's.
        lamps.draw(new Float32Array(FLAME_W * FLAME_H * SHEET).fill(1));
        for (const [, y, , h] of rects) expect(y + h, `${dpr}`).toBeLessThanOrEqual(Math.floor(y / frame) * frame + frame - 1);
        const lone = Array.from({ length: FLAME_H }, (_, r) => Math.round(r * PITCH * dpr));
        const tops = [...new Set(rects.map((r) => r[1]))];
        for (let k = 0; k < SHEET; k++) {
          const own = tops.filter((y) => y >= k * frame && y < (k + 1) * frame).map((y) => y - k * frame);
          expect(own.sort((a, b) => a - b), `${dpr}`).toEqual(lone);
        }
        lamps.dispose();
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
