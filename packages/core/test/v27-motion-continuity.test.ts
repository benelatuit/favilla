import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import { BrowserSession, findBrowser } from '../src/tools/browser';
import { filmTool } from '../src/tools/film';
import { loadMotionEngine } from '../src/tools/motion-engine';
import { judge, type CutList } from '../src/tools/watch';
import { watchTool } from '../src/tools/watch';

type Target<T> = [number, T][] | ((t: number) => T);
type SpringOpts = { freq?: number; zeta?: number; delay?: number; anticipate?: number; t0?: number; dt?: number };
interface Kit {
  spring<T extends number | number[]>(t: number, target: Target<T>, opts?: SpringOpts): T;
  follow(t: number, target: Target<number>, index: number): number;
  relay(t: number, shots: { at: number; holdStart?: boolean }[]): { index: number; liveP: number; handoff(win?: number): { incoming: number; outgoing: number } };
  eyeTrace(t: number, anchors: number[][]): { x: number; y: number; vx: number; vy: number; angle: number };
  morphPath(a: number[][], b: number[][], p: number, samples?: number): number[][];
  trimPath(ctx: object, pts: number[][], a: number, b: number): void;
  camera(ctx: object, w: number, h: number, state: object): { shakeX: number; shakeY: number; project(x: number, y: number, z?: number): { x: number; y: number }; plane(z: number, draw: () => void, opts?: { blur: number }): void };
  beat(t: number, beats: number | number[] | { bars: { start: number }[] }): { index: number; phase: number; pulse: number };
}
const kit: (defaults?: { duration?: number }) => Kit = runInNewContext(`${loadMotionEngine()}\nMotionKit`);

describe('seekable motion', () => {
  it.each([0.45, 1, 1.6])('replays keyframes and continuous vector targets in any order at damping %s', zeta => {
    const keys: Target<number[]> = [[0, [1, -2]], [0.5, [3, 4]], [2.8, [-3, 0]]];
    const curve = (t: number) => [Math.cos(3 * t), t * 2];
    // Offset the grid so the probes also exercise interpolation between checkpoints.
    const opts = { zeta, anticipate: 0.12, t0: 0.013, dt: 1 / 113 };
    for (const target of [keys, curve]) {
      const ordered = kit(), seeking = kit();
      const reference = Array.from({ length: 501 }, (_, i) => ordered.spring(i / 100, target, opts));
      for (const t of [4.2, 0.7, 2.9, 1.4]) {
        const actual = seeking.spring(t, target, opts);
        actual.forEach((v, j) => expect(v).toBeCloseTo(reference[Math.round(t * 100)][j], 9));
      }
    }
    // A held function target has the same analytical solution as a keyframe step on the grid.
    const m = kit(), step = (t: number) => Number(t >= 0.5);
    const keys1: Target<number> = [[0, 0], [0.5, 1]];
    for (const n of [65, 72, 119]) {
      expect(m.spring(n / 120, step, { zeta })).toBeCloseTo(m.spring(n / 120, keys1, { zeta }), 10);
    }
    if (zeta >= 1) expect(m.spring(0.6, keys1, { zeta })).toBeLessThan(1);
  });

  it('preserves rest, anticipation, overshoot and delayed settling', () => {
    const m = kit(), target: Target<number> = [[0, 0], [1, 1]];
    const opts = { zeta: 0.45, anticipate: 0.12 };
    expect(m.spring(-1, target, opts)).toBe(0);
    expect(m.spring(1 - 0.35 / 3.2 / 2, target, opts)).toBeCloseTo(-0.12, 10);
    expect(m.spring(1.17, target, opts)).toBeGreaterThan(1.1);
    const peaks = [0, 1, 2].map(index => {
      const values = Array.from({ length: 160 }, (_, n) => m.follow(1 + n / 240, target, index));
      expect(Math.max(...values)).toBeGreaterThan(1);
      expect(m.follow(4, target, index)).toBeCloseTo(1, 8);
      return values.indexOf(Math.max(...values));
    });
    expect(peaks[2]).toBeGreaterThan(peaks[1]);
    expect(peaks[1]).toBeGreaterThan(peaks[0]);
  });

  it('reuses checkpoints without mixing source functions or spring settings', () => {
    const m = kit(), fn = vi.fn((t: number) => Math.sin(2 * t));
    m.spring(4.37, fn);
    fn.mockClear();
    expect(m.spring(1.12, fn)).toBeCloseTo(kit().spring(1.12, t => Math.sin(2 * t)), 12);
    expect(fn.mock.calls.length).toBeLessThanOrEqual(30);
    for (const opts of [{ freq: 2 }, { t0: 1 }, { dt: 0.05 }, { zeta: 1.8 }, { delay: 0.3 }]) {
      expect(m.spring(1.12, fn, opts)).toBeCloseTo(kit().spring(1.12, fn, opts), 12);
    }
    expect(m.spring(1.12, () => 9)).toBe(9);
  });

  it('carries progress and eye velocity across unevenly spaced cuts', () => {
    const m = kit({ duration: 5 }), shots = [{ at: 0, holdStart: true }, { at: 2 }, { at: 3 }];
    const h = 1e-6, relay = (t: number) => m.relay(t, shots);
    expect(relay(h).liveP / h).toBeLessThan(0.001);
    for (const [index, c] of [2, 3].entries()) {
      expect(relay(c).index).toBe(index + 1);
      expect((1 - relay(c - h).liveP) / h * (c - shots[index].at)).toBeGreaterThanOrEqual(0.35);
      expect(relay(c + h).liveP / h * ((shots[index + 2]?.at ?? 5) - c)).toBeGreaterThanOrEqual(0.35);
      expect(relay(c).handoff().incoming).toBeCloseTo(0.5);
      expect(relay(c - 0.18).handoff().outgoing).toBeCloseTo(1);
      expect(relay(c + 0.18).handoff().outgoing).toBeCloseTo(0);
    }
    const anchors = [[0, 0, 2], [1, 6, 5], [3, 12, 0], [3.5, 11, -1]];
    for (const [t, x, y] of anchors.slice(1, -1)) {
      const before = m.eyeTrace(t - h, anchors), on = m.eyeTrace(t, anchors), after = m.eyeTrace(t + h, anchors);
      expect([on.x, on.y]).toEqual([x, y]);
      for (const [pos, vel] of [['x', 'vx'], ['y', 'vy']] as const) {
        expect((on[pos] - before[pos]) / h).toBeCloseTo(on[vel], 4);
        expect((after[pos] - on[pos]) / h).toBeCloseTo(on[vel], 4);
        expect(before[vel]).toBeCloseTo(after[vel], 4);
      }
    }
  });

  it('morphs by arc length and trims through corners without stroking', () => {
    const m = kit(), tri = [[0, 0], [0, 3], [4, 3]];
    const wave = Array.from({ length: 8 }, (_, i) => [i, Math.sin(i)]);
    const a = m.morphPath(tri, wave, -1, 8), b = m.morphPath(tri, wave, 2, 8);
    expect(a[3]).toEqual([0, 3]);
    expect(b[7]).toEqual(wave[7]);
    const mid = m.morphPath(tri, wave, 0.5, 8);
    mid.forEach((pt, i) => pt.forEach((v, j) => expect(v).toBeCloseTo((a[i][j] + b[i][j]) / 2, 10)));
    const ctx = { beginPath: vi.fn(), moveTo: vi.fn(), lineTo: vi.fn() };
    m.trimPath(ctx, [tri[0], ...tri], 1 / 7, 5 / 7);
    expect(ctx.beginPath).toHaveBeenCalledOnce();
    expect(ctx.moveTo.mock.calls).toEqual([[0, 1]]);
    expect(ctx.lineTo.mock.calls).toEqual([[0, 3], [2, 3]]);
  });

  it('shares the camera matrix between drawing and projection, and reads beat grids', () => {
    const m = kit(), ctx = { save: vi.fn(), transform: vi.fn(), restore: vi.fn(), filter: '' };
    const state = { t: 1, x: 12, roll: 0.1, zoom: 1.2, handheld: 0.5, impulses: [{ at: 1, angle: 0, amp: 10 }] };
    const cam = m.camera(ctx, 320, 180, state);
    expect(cam.shakeX - m.camera(ctx, 320, 180, { ...state, impulses: [] }).shakeX).toBeCloseTo(10);
    expect(cam.shakeY).toBe(m.camera(ctx, 320, 180, state).shakeY);
    for (const z of [2, 0, -0.5]) {
      cam.plane(z, () => expect(ctx.filter).toBe('blur(1.25px)'), { blur: 1.25 });
      const [a, b, c, d, e, f] = ctx.transform.mock.lastCall!;
      expect(cam.project(7, 11, z)).toEqual({ x: 7 * a + 11 * c + e, y: 7 * b + 11 * d + f });
    }
    expect(ctx.restore).toHaveBeenCalledTimes(3);
    for (const grid of [120, [0, 0.5, 1], { bars: [{ start: 0 }, { start: 0.5 }, { start: 1 }] }]) {
      expect(m.beat(0.75, grid)).toEqual({ index: 1, phase: 0.5, pulse: Math.exp(-2.5) });
    }
  });
});

const probe = { width: 320, height: 180, fps: 24, duration: 5, audio: false, start: 0 };
const cuts: CutList = { shots: [0, 2.5], holds: [], hits: [] };
function frames(spread: number, stopped = false) {
  return Array.from({ length: 120 }, (_, i) => {
    const distance = Math.abs(i - 60);
    const diff = stopped && distance >= 2 && distance <= 5 ? 0.05 : i === 60 ? 30 : 2;
    return { t: i / 24, diff, repeated: false, pan: 4, spread, fastest: 4, tile: 0, tiles: new Float32Array(32).fill(diff) };
  });
}
it('distinguishes rigid pan from parallax, excluding declared holds', () => {
  const flags = (spread: number, holds: CutList['holds'] = []) => judge(probe, frames(spread), { ...cuts, holds }, null).flags.join('\n');
  expect(flags(0.1)).toContain('slides rigidly as one flat plane (camera pan 4.0 px a frame, internal motion 0.10 px a frame)');
  expect(flags(1.6)).not.toContain('slides rigidly');
  expect(flags(0.1, [[0, 5]])).not.toContain('slides rigidly');
});
it('flags braking on both sides of a declared edit, but permits holds and one-sided rests', () => {
  const clip = frames(1.6, true), warning = 'cut on action so momentum carries across shots';
  expect(judge(probe, clip, cuts, null).flags.join('\n')).toContain(warning);
  expect(judge(probe, clip, undefined, null).flags.join('\n')).not.toContain(warning);
  expect(judge(probe, clip, { ...cuts, holds: [[2.25, 2.5]] }, null).flags.join('\n')).not.toContain(warning);
  clip[63].diff = 2;
  expect(judge(probe, clip, cuts, null).flags.join('\n')).not.toContain(warning);
});

it('renders and watches 48 moving frames with the served MotionKit in Chromium', async () => {
  const exe = findBrowser(process.env.TEST_CHROMIUM);
  if (!exe) throw new Error('The motion integration test requires a local Chromium');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'favilla-motion-'));
  const browser = new BrowserSession(exe, false, {});
  try {
    fs.writeFileSync(path.join(dir, 'relay.html'), `<!doctype html><body style="margin:0"><canvas width="320" height="180"></canvas>
<script src="/__favilla/motion.js"></script><script>
const m = MotionKit(), g = document.querySelector('canvas').getContext('2d');
const target = t => 80 + 32 * Math.sin(5 * t);
window.duration = 2;
window.seek = t => {
  g.fillStyle = '#18283a'; g.fillRect(0, 0, 320, 180);
  const cam = m.camera(g, 320, 180, { t, x: t * 60 });
  cam.plane(2, () => {
    g.fillStyle = '#577485';
    for (let i = 0; i < 25; i++) g.fillRect(18*i, 10 + (i*7)%14, 5, 42);
  });
  cam.plane(0, () => {
    const pts = [[98+t*75, m.spring(t, target)]];
    for (let i = 1; i <= 7; i++) pts.push([98+t*75-i*10, m.follow(t, target, i)]);
    g.strokeStyle = '#ffc455'; g.lineWidth = 7;
    m.trimPath(g, pts, 0, 0.85 + 0.15*Math.cos(4*t)); g.stroke();
  });
  cam.plane(-0.5, () => {
    g.fillStyle = '#af6677';
    for (let i = 0; i < 23; i++) g.fillRect(32*i, 124+(i*13)%24, 12, 65);
  });
};
</script>`);
    const ctx = { cwd: dir, browser: () => browser, model: { vision: false }, checkpoints: { capture() {} }, files: { recordWrite() {} }, turn: 'motion' };
    const rendered = await filmTool.execute({ page: 'relay.html', size: [320, 180], fps: 24 }, ctx as never);
    expect(rendered.isError, rendered.content).toBeFalsy();
    expect(rendered.content).toContain('48 frames, 320x180 at 24 fps');
    const watched = await watchTool.execute({ path: 'relay.mp4' }, { cwd: dir, model: ctx.model } as never);
    expect(watched.isError, watched.content).toBeFalsy();
    expect(watched.content).toContain('2.0 s, 48 frames, 48 distinct pictures');
    expect(watched.content).not.toMatch(/slides rigidly|Frozen/);
  } finally {
    browser.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
