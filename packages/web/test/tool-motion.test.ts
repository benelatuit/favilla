import { createElement as h, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PRISM_GRID, PRISM_TONES } from '@favilla/core/brand/mark';
import type { ToolStep } from '../src/lib/fold-state';
import { readStyles } from './styles';

// A static render has no store of folds or find to read: every fold drawn open, nothing found.
vi.mock('../src/lib/fold-state', async (actual) => {
  const real = await actual<typeof import('../src/lib/fold-state')>();
  return { ...real, useFoldOpen: () => [true, () => {}, () => {}] };
});
vi.mock('../src/lib/find', async (actual) => {
  const real = await actual<typeof import('../src/lib/find')>();
  return { ...real, useFind: <T>(select: (f: ReturnType<typeof real.getFind>, r: null) => T) => select(real.getFind(), null) };
});
const quiet = () => {};
vi.stubGlobal('window', { matchMedia: () => ({ matches: false, addEventListener: quiet, removeEventListener: quiet }), addEventListener: quiet, removeEventListener: quiet, setTimeout, clearTimeout, innerHeight: 800 });

const px = await import('../src/components/tools/pixel-tools');
const life = await import('../src/components/tools/tool-lifecycle');
const motions = await import('../src/components/tools/motions');
const { ICONS, PixelToolIcon, VERB } = await import('../src/components/tools/icons');
const { createPixelMover, frameLoop, LiveIcon, ToolMotion } = await import('../src/components/tools/ToolMotion');
const { ToolEntry } = await import('../src/components/tools/ToolEntry');
const { LookGroup } = await import('../src/components/timeline/LookGroup');
const { ProcessLine } = await import('../src/components/timeline/ProcessGroup');
const { ChildLine } = await import('../src/components/tools/TaskTool');

type Grid = import('../src/components/tools/pixel-tools').Grid;
type MotionKind = import('../src/components/tools/pixel-tools').MotionKind;

const { STAGE, PIXEL_KINDS, pixelMotion } = px;
const kinds = [...PIXEL_KINDS];
const NEW_KINDS: MotionKind[] = ['patch', 'todo', 'goal', 'plan', 'note', 'mail', 'look', 'other'];
const html = (node: ReactNode) => renderToStaticMarkup(h('div', null, node));
const diff = (a: Grid, b: Grid) => px.difference(a, b);
const lit = (g: Grid) => g.reduce((n, v) => n + (v ? 1 : 0), 0);

describe('the pixel tools', () => {
  it('draw one tool for every kind of step, and the look of a run of reads', () => {
    expect(kinds).toHaveLength(24);
    expect(new Set(kinds).size).toBe(24);
    expect([...kinds].sort()).toEqual([...Object.keys(VERB), 'look'].sort());
    for (const k of NEW_KINDS) expect(kinds).toContain(k);
    // A kind it does not know moves as `other`.
    expect(pixelMotion('nonesuch' as MotionKind)).toBe(pixelMotion('other'));
  });

  it('stand on the brand’s 17 cell stage, a 15 cell art square and a rim of one, in the brand’s three tones', () => {
    expect(STAGE).toBe(PRISM_GRID);
    expect(STAGE).toBe(17);
    expect(px.ART).toBe(15);
    expect(px.PAD).toBe(1);
    expect(px.ART + 2 * px.PAD).toBe(STAGE);
    expect(px.RANK_OPACITY).toEqual(PRISM_TONES.map((t) => t.opacity).sort((a, b) => a - b));
    // Ranked faintest first, the brightest drawn whole.
    expect(Object.values(px.RANK).sort()).toEqual([1, 2, 3]);
    expect(px.RANK_OPACITY[2]).toBe(1);
  });

  for (const kind of kinds) {
    describe(kind, () => {
      const m = pixelMotion(kind);

      it('starts and ends its loop on the still icon, inside its own square', () => {
        expect(m.period).toBe(motions.BEAT_MS);
        expect(m.spill()).toBe(0);
        expect(m.frame(0)).toBe(m.rest());
        expect(m.frame(m.period)).toBe(m.rest());
        expect(diff(m.drawn(0), m.rest())).toBe(0);
        expect(diff(m.drawn(1800), m.rest())).toBe(0);
        expect(m.arm).toBeGreaterThan(0);
        expect(m.arm).toBeLessThan(m.period);
        for (let t = 0; t < m.period; t += 5) {
          const f = m.frame(t);
          expect(f.length).toBe(STAGE * STAGE);
          expect(Math.max(...f)).toBeLessThanOrEqual(3);
        }
      });

      it('really moves: many pictures, far from the still icon at its height', () => {
        const seen = new Set<Grid>();
        let furthest = 0;
        for (let t = 0; t < m.period; t += 5) {
          seen.add(m.frame(t));
          furthest = Math.max(furthest, diff(m.frame(t), m.rest()));
        }
        expect(seen.size).toBeGreaterThanOrEqual(5);
        expect(furthest).toBeGreaterThanOrEqual(4);
        // Equal pictures are one array, so a painter tells a change by identity.
        for (let t = 0; t < m.period; t += 5) expect(m.frame(t) === m.frame(t + m.period)).toBe(true);
        expect(lit(m.rest())).toBeGreaterThan(8);
      });

      it('goes home from any moment of its loop, sampled every 5 ms: no cut, at most 420 ms, ending on the still icon', () => {
        for (let t = 0; t <= m.period; t += 5) {
          const at = Math.min(t, m.period - 1);
          const plan = m.settle(at);
          expect(plan.duration).toBeLessThanOrEqual(420);
          // No cut at s = 0: the way home starts on the picture it was stopped at.
          expect(plan.frame(0)).toBe(m.frame(at));
          if (plan.duration === 0) expect(m.frame(at)).toBe(m.rest());
          else expect(plan.duration).toBeGreaterThanOrEqual(life.TIMING.travel.min);
          expect(plan.frame(plan.duration)).toBe(m.rest());
          // On its way it shows only moments of its own loop.
          for (let s = 0; s < plan.duration; s += 5) expect(plan.frame(s)).toBe(s <= 0 ? m.frame(at) : m.frame(plan.loopTimeAt(s)));
        }
      });
    });
  }

  it('times the way home by the cells still to change, clamped from 90 to 420 ms', () => {
    const odometer = Array.from({ length: 121 }, (_, i) => i * 10);
    const table = { odometer, rests: [0, 120], step: 15 };
    const near = life.travelPlan({ ...table, t: 1785, home: 'forward' });
    expect(near.duration).toBe(life.TIMING.travel.min);
    const far = life.travelPlan({ ...table, t: 15, home: 'forwardOnly' });
    expect(far.duration).toBe(life.TIMING.travel.max);
    expect(far.direction).toBe('forward');
    // Just past the start, home is back the way it came, unless it may only go forward.
    expect(life.travelPlan({ ...table, t: 15, home: 'forward' }).direction).toBe('reverse');
    const back = life.travelPlan({ ...table, t: 30, home: 'nearest' });
    expect(back.direction).toBe('reverse');
    expect(back.loopTimeAt(back.duration)).toBe(0);
    const mid = life.travelPlan({ ...table, t: 900, home: 'forward' });
    expect(mid.duration).toBe(Math.min(420, Math.max(90, 60 + 0.8 * (1200 - 600))));
  });

  it('draws the still states: waiting clamped at its arm, failed and stopped marked, pending one ring for all', () => {
    for (const kind of kinds) {
      const m = pixelMotion(kind);
      const rest = px.stateFrame(kind, 'rest');
      expect(rest).toBe(m.rest());
      const waiting = px.stateFrame(kind, 'waiting');
      expect(diff(waiting, rest)).toBeGreaterThan(0);
      for (const c of [0, STAGE - 1, STAGE * (STAGE - 1), STAGE * STAGE - 1]) expect(waiting[c]).toBeGreaterThan(0);
      expect(diff(px.stateFrame(kind, 'failed'), rest)).toBeGreaterThan(0);
      expect(diff(px.stateFrame(kind, 'stopped'), rest)).toBeGreaterThan(0);
      expect(px.stateFrame(kind, 'pending')).toBe(px.stateFrame('read', 'pending'));
      expect(px.restPaths(kind)).toBe(px.statePaths(kind, 'rest'));
    }
  });

  it('writes a frame as three paths of merged runs, faintest first', () => {
    const g = new Uint8Array(STAGE * STAGE);
    g.set([3, 3, 3, 1], 2 * STAGE + 4);
    g[5 * STAGE] = 2;
    expect(px.frameToPaths(g)).toEqual(['M7 2h1v1h-1z', 'M0 5h1v1h-1z', 'M4 2h3v1h-3z']);
    for (const kind of kinds) for (const d of px.restPaths(kind)) expect(d).toMatch(/^(M\d+ \d+h\d+v1h-\d+z)*$/);
    // One path list per distinct picture.
    const f = pixelMotion('read').frame(400);
    expect(px.pathsFor(f)).toBe(px.pathsFor(f));
  });

  it('keeps the odometer tables lazy, in steps of 15 or 30 ms', () => {
    expect([15, 30]).toContain(px.TRAVEL_STEP);
    const table = pixelMotion('mail').travelTable();
    expect(table.step).toBe(px.TRAVEL_STEP);
    expect(table.odometer).toHaveLength(motions.BEAT_MS / px.TRAVEL_STEP + 1);
    expect(table.rests[0]).toBe(0);
    expect(table.odometer.every((v, i) => i === 0 || v >= table.odometer[i - 1])).toBe(true);
    expect(pixelMotion('mail').travelTable()).toBe(table);
  });

  it('snaps a cell to whole device pixels', () => {
    expect(px.pixelMetrics(16, 1)).toEqual({ cell: 1, css: 17 });
    expect(px.pixelMetrics(16, 2)).toEqual({ cell: 2, css: 17 });
    expect(px.pixelMetrics(12, 1)).toEqual({ cell: 1, css: 17 });
    expect(px.pixelMetrics(12, 2)).toEqual({ cell: 2, css: 17 });
    expect(px.pixelMetrics(16, 1.5).cell).toBe(2);
    expect(px.pixelMetrics(32, 1)).toEqual({ cell: 2, css: 34 });
  });

  it('keeps the old names for whoever reads the timing', () => {
    expect(motions.BEAT_MS).toBe(1800);
    expect(motions.SETTLE_MS).toBe(life.TIMING.travel.max);
    expect(motions.JOLT_MS).toBe(life.TIMING.fail.duration);
    expect(motions.pixelMotion).toBe(pixelMotion);
  });
});

describe('the state machine of one icon', () => {
  const read = pixelMotion('read');

  it('runs, goes home, stamps and stands done, each at its exact moment', () => {
    const m = life.createMachine(read);
    expect(m.phase).toBe('idle');
    m.send('START', 1000);
    expect(m.view(1500).phase).toBe('running');
    expect(m.view(1500).frame).toBe(read.frame(500));
    m.send('DONE', 1700);
    const plan = read.settle(700);
    expect(m.view(1700).frame).toBe(read.frame(700));
    expect(m.view(1700 + plan.duration - 1).phase).toBe('settling');
    expect(m.view(1700 + plan.duration).phase).toBe('stamping');
    const stampAt = 1700 + plan.duration;
    expect(m.view(stampAt + life.TIMING.stamp.duration - 1).phase).toBe('stamping');
    const end = m.view(stampAt + life.TIMING.stamp.duration);
    expect(end.phase).toBe('done');
    expect(end.frame).toBe(read.rest());
    expect(m.isMoving(stampAt + life.TIMING.stamp.duration)).toBe(false);
    expect(m.isBusy()).toBe(false);
  });

  it('a late frame never changes the outcome', () => {
    const m = life.createMachine(read);
    m.send('START', 0);
    m.send('FAIL', 300);
    expect(m.view(10_000).phase).toBe('failed');
    expect(m.view(10_000).overlay.mark).toEqual({ kind: 'fail', level: 3 });
    expect(m.view(10_000).overlay.press).toBe(0);
  });

  it('waits clamped at the arm, holds still, and once allowed releases and runs on from the arm', () => {
    const m = life.createMachine(read);
    m.send('WAIT', 0);
    const v = m.view(50);
    expect(v.phase).toBe('waiting');
    expect(v.frame).toBe(read.frame(read.arm));
    expect(v.overlay.clamp).toBe(1);
    expect(m.view(life.TIMING.clamp.inMs).overlay.clamp).toBe(2);
    expect(m.isMoving(50)).toBe(true);
    // No tick, no breath: once the clamps close nothing changes.
    expect(m.isMoving(life.TIMING.clamp.inMs)).toBe(false);
    expect(m.isMoving(60_000)).toBe(false);
    m.send('ALLOW', 5000);
    expect(m.view(5000).phase).toBe('releasing');
    expect(m.view(5000).overlay.clamp).toBe(2);
    expect(m.view(5000 + life.TIMING.clamp.releaseMs / 2).overlay.clamp).toBe(1);
    const at = 5000 + life.TIMING.clamp.releaseMs;
    const run = m.view(at);
    expect(run.phase).toBe('running');
    expect(run.t).toBe(read.arm);
    expect(run.frame).toBe(read.frame(read.arm));
    expect(m.view(at + 100).frame).toBe(read.frame(read.arm + 100));
  });

  it('a denied step goes home from its arm and stands with its bar', () => {
    const m = life.createMachine(read);
    m.send('WAIT', 0);
    m.send('DENY', 1000);
    expect(m.view(1000).phase).toBe('settling');
    expect(m.view(1000).frame).toBe(read.frame(read.arm));
    const v = m.view(5000);
    expect(v.phase).toBe('denied');
    expect(v.overlay.mark?.kind).toBe('deny');
  });

  it('stopped goes home with no stamp, and wanted back goes on from the picture it reached', () => {
    const m = life.createMachine(read);
    m.send('START', 0);
    m.send('STOP', 600);
    expect(m.phase).toBe('settling');
    const plan = read.settle(600);
    const mid = 600 + Math.floor(plan.duration / 2);
    const shown = m.view(mid).frame;
    m.send('START', mid);
    expect(m.view(mid).phase).toBe('running');
    expect(m.view(mid).frame).toBe(shown);
    m.send('STOP', mid + 10);
    expect(m.view(mid + 10 + 1000).phase).toBe('idle');
    expect(m.view(mid + 10 + 1000).overlay).toEqual(life.NO_OVERLAY);
  });

  it('marks a step that fails while it stands, all the same', () => {
    const m = life.createMachine(read);
    m.send('FAIL', 0);
    expect(m.view(0).phase).toBe('stamping');
    expect(m.view(life.TIMING.fail.duration).phase).toBe('failed');
  });

  it('with motion reduced stands still: the still icon marked live while it runs, and its end at once', () => {
    const m = life.createMachine(read, { reduced: () => true });
    m.send('START', 0);
    const v = m.view(700);
    expect(v.frame).toBe(read.rest());
    expect(v.overlay.live).toBe(true);
    expect(m.isMoving(700)).toBe(false);
    m.send('DONE', 900);
    expect(m.view(900).phase).toBe('done');
    const w = life.createMachine(read, { reduced: () => true });
    w.send('WAIT', 0);
    expect(w.view(0).overlay.clamp).toBe(2);
    expect(w.view(0).frame).toBe(read.rest());
    w.send('ALLOW', 10);
    expect(w.view(10).phase).toBe('running');
  });

  it('never cuts a running loop when it is started again', () => {
    const m = life.createMachine(read);
    m.send('START', 0);
    const before = m.view(500).frame;
    m.send('START', 500);
    expect(m.view(500).frame).toBe(before);
    expect(m.origin).toBe(0);
  });
});

// ---- The mover and its frame loop --------------------------------------------------------------------------------------

function fakeIcon(kind: MotionKind) {
  const writes: string[] = [];
  const paths = px.restPaths(kind).map((d0) => {
    let d = d0;
    return {
      getAttribute: () => d,
      setAttribute: (_: string, v: string) => {
        writes.push(v);
        d = v;
      },
      get d() {
        return d;
      },
    };
  });
  const root = { isConnected: true, querySelectorAll: () => paths } as unknown as Element;
  return { root, paths, writes, shows: () => paths.map((p) => p.d) };
}

describe('the frame loop', () => {
  let frames: FrameRequestCallback[] = [];
  let clock = 0;
  const flush = (to: number) => {
    clock = to;
    const due = frames;
    frames = [];
    for (const f of due) f(to);
  };
  const setup = () => {
    frames = [];
    clock = 1000;
    vi.spyOn(performance, 'now').mockImplementation(() => clock);
    vi.stubGlobal('requestAnimationFrame', (f: FrameRequestCallback) => frames.push(f));
    vi.stubGlobal('cancelAnimationFrame', () => {
      frames = [];
    });
  };
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.stubGlobal('window', { matchMedia: () => ({ matches: false, addEventListener: quiet, removeEventListener: quiet }), addEventListener: quiet, removeEventListener: quiet, setTimeout, clearTimeout, innerHeight: 800 });
  });

  it('paints every moving icon from one frame request, writes only their paths, and stops when none moves', async () => {
    setup();
    const a = fakeIcon('read');
    const b = fakeIcon('shell');
    const env = { now: () => clock, reduced: () => false };
    const ma = createPixelMover(a.root, 'read', env);
    const mb = createPixelMover(b.root, 'shell', env);
    ma.move();
    mb.move();
    expect(frameLoop()).toEqual({ movers: 2, scheduled: true });
    expect(frames).toHaveLength(1);
    flush(1400);
    expect(frames).toHaveLength(1);
    expect(a.shows()).toEqual(px.pathsFor(pixelMotion('read').frame(400)));
    // A frame with no new picture writes nothing.
    const n = a.writes.length;
    flush(1400);
    expect(a.writes.length).toBe(n);
    ma.ending = 'settle';
    const stood = ma.hold(true);
    mb.dispose?.();
    for (let t = 1416; t < 3000 && frames.length; t += 16) flush(t);
    await stood;
    expect(ma.machine.phase).toBe('done');
    expect(a.shows()).toEqual(px.restPaths('read'));
    expect(frameLoop()).toEqual({ movers: 0, scheduled: false });
    expect(frames).toHaveLength(0);
  });

  it('holds a waiting step clamped with no frame asked for, and once given the motion goes on from its arm', () => {
    setup();
    const a = fakeIcon('edit');
    const m = createPixelMover(a.root, 'edit', { now: () => clock, reduced: () => false });
    m.wait(true);
    expect(a.shows()).toEqual(px.statePaths('edit', 'waiting'));
    expect(frameLoop().scheduled).toBe(false);
    // Asked to move while it waits, it stays.
    m.move();
    expect(m.machine.phase).toBe('waiting');
    // Let go: the claim stands it first, which keeps the clamps, then gives it the motion.
    m.wait(false);
    void m.hold(false);
    expect(m.machine.phase).toBe('waiting');
    m.move();
    expect(m.machine.phase).toBe('releasing');
    flush(clock + life.TIMING.clamp.releaseMs);
    expect(m.machine.phase).toBe('running');
    expect(m.machine.view(clock).t).toBe(pixelMotion('edit').arm);
    m.dispose?.();
  });

  it('lands a failed step’s mark calmly and resolves once it stands', async () => {
    setup();
    const a = fakeIcon('shell');
    const m = createPixelMover(a.root, 'shell', { now: () => clock, reduced: () => false });
    m.move();
    flush(1300);
    const out = m.jolt!();
    for (let t = 1316; t < 3000 && frames.length; t += 16) flush(t);
    await out;
    expect(m.machine.phase).toBe('failed');
    expect(a.shows()).toEqual(px.statePaths('shell', 'failed'));
  });

  it('with motion reduced shows the still icon and its live mark, and asks for no frame', () => {
    setup();
    const a = fakeIcon('grep');
    const m = createPixelMover(a.root, 'grep', { now: () => clock, reduced: () => true });
    void m.hold(false);
    expect(frames).toHaveLength(0);
    const live = px.pathsFor(px.composeOverlay(pixelMotion('grep').rest(), life.overlay({ live: true })));
    expect(a.shows()).toEqual(live);
    expect(a.shows()).not.toEqual(px.restPaths('grep'));
    void m.hold(true);
    expect(frames).toHaveLength(0);
  });

  it('draws the next step of a line afresh, moving on if it moved', () => {
    setup();
    const a = fakeIcon('read');
    const m = createPixelMover(a.root, 'read', { now: () => clock, reduced: () => false });
    m.move();
    flush(1500);
    m.show('grep');
    expect(m.machine.phase).toBe('running');
    expect(a.shows()).toEqual(px.restPaths('grep'));
    m.dispose?.();
    expect(frameLoop().movers).toBe(0);
  });
});

// ---- Rendered -------------------------------------------------------------------------------------------------------

const pathsIn = (out: string) => [...out.matchAll(/<path d="([^"]*)"/g)].map((x) => x[1]);
const step = (id: string, name: string, extra: Partial<ToolStep> = {}): ToolStep => ({
  kind: 'tool',
  key: id,
  id,
  name,
  title: 'src/a.ts',
  input: { path: 'src/a.ts' },
  result: { type: 'tool_result', callId: id, name, content: 'x' },
  ...extra,
});

describe('the icons drawn', () => {
  it('PixelToolIcon: a 17 cell svg at its size, crisp, in the colour it sits in, hidden from readers', () => {
    const out = renderToStaticMarkup(h(PixelToolIcon, { kind: 'mail', size: 12 }));
    expect(out).toContain('viewBox="0 0 17 17"');
    expect(out).toContain('width="12"');
    expect(out).toContain('height="12"');
    expect(out).toContain('shape-rendering="crispEdges"');
    expect(out).toContain('fill="currentColor"');
    expect(out).toContain('aria-hidden="true"');
    expect(pathsIn(out)).toEqual([...px.restPaths('mail')]);
    // The tones come from the brand, the brightest drawn without an opacity of its own.
    for (const o of px.RANK_OPACITY.filter((o) => o < 1)) expect(out).toContain(`opacity="${o}"`);
    for (const state of ['waiting', 'failed', 'stopped', 'pending'] as const) {
      expect(pathsIn(renderToStaticMarkup(h(PixelToolIcon, { kind: 'mail', state })))).toEqual([...px.statePaths('mail', state)]);
    }
  });

  it('ICONS: every kind’s still icon is its pixel tool', () => {
    for (const kind of Object.keys(VERB) as (keyof typeof ICONS)[]) {
      expect(pathsIn(renderToStaticMarkup(h('div', null, ICONS[kind]({ size: 16 }))))).toEqual([...px.restPaths(kind)]);
    }
  });

  it('ToolMotion: the moving icon starts as the still one, or clamped while it waits', () => {
    const out = renderToStaticMarkup(h(ToolMotion, { kind: 'todo', size: 12 }));
    expect(out).toMatch(/^<span class="tm" style="--tm-s:12px" aria-hidden="true"><i class="tm-k ">/);
    expect(pathsIn(out)).toEqual([...px.restPaths('todo')]);
    expect(pathsIn(renderToStaticMarkup(h(ToolMotion, { kind: 'todo', waiting: true })))).toEqual([...px.statePaths('todo', 'waiting')]);
    expect(renderToStaticMarkup(h(ToolMotion, { kind: 'read', swap: 's1', swapClass: 'process-swap' }))).toContain('class="tm-k process-swap"');
  });

  it('LiveIcon: the still icon when not at work, the moving one while it is', () => {
    const still = h(PixelToolIcon, { kind: 'goal', state: 'failed' });
    expect(renderToStaticMarkup(h(LiveIcon, { kind: 'goal', live: false, end: 'jolt', still }))).toBe(renderToStaticMarkup(still));
    const live = renderToStaticMarkup(h(LiveIcon, { kind: 'goal', live: true, end: 'settle', still }));
    expect(live).toContain('class="tm"');
    expect(pathsIn(live)).toEqual([...px.restPaths('goal')]);
    const waiting = renderToStaticMarkup(h(LiveIcon, { kind: 'goal', live: true, waiting: true, end: 'settle', still }));
    expect(pathsIn(waiting)).toEqual([...px.statePaths('goal', 'waiting')]);
  });

  it('ToolEntry: a done step’s pixel tool, a failed one marked in the error ink with no shake', () => {
    const done = html(h(ToolEntry, { callId: 'c1', name: 'read', title: 'src/a.ts', input: { path: 'src/a.ts' }, result: { type: 'tool_result', callId: 'c1', name: 'read', content: 'x' } }));
    expect(done).toContain('data-tool="read"');
    expect(pathsIn(done).slice(0, 3)).toEqual([...px.restPaths('read')]);
    const failed = html(
      h(ToolEntry, { callId: 'c2', name: 'shell', title: 'pnpm test', input: { command: 'pnpm test' }, result: { type: 'tool_result', callId: 'c2', name: 'shell', content: 'FAIL', isError: true } }),
    );
    expect(failed).toContain('is-error');
    expect(pathsIn(failed).slice(0, 3)).toEqual([...px.statePaths('shell', 'failed')]);
    expect(failed).not.toMatch(/shake|jolt/);
    const running = html(h(ToolEntry, { callId: 'c3', name: 'mail', title: 'note', input: {}, running: { started: Date.now(), output: '', sub: [] } }));
    expect(running).toContain('class="tm"');
    expect(pathsIn(running).slice(0, 3)).toEqual([...px.restPaths('mail')]);
  });

  it('LookGroup: its still icon is the look tool', () => {
    const out = html(h(LookGroup, { row: { kind: 'look' as const, key: 'l1', anchorKey: 'l1', rows: [step('r1', 'read'), step('g1', 'grep', { title: 'x', input: { pattern: 'x' } })] }, fold: false }));
    expect(out).toContain('data-tool="look"');
    expect(out.indexOf('data-tool="look"')).toBeLessThan(out.indexOf('data-tool="read"'));
    expect(pathsIn(out.slice(out.indexOf('data-tool="look"')))).toEqual(expect.arrayContaining([...px.restPaths('look')].filter(Boolean)));
  });

  it('ProcessLine: the step it shows, or what the run did, as its pixel tool', () => {
    const done = [step('r1', 'read'), step('r2', 'read', { title: 'src/b.ts', input: { path: 'src/b.ts' } })];
    const out = html(h(ProcessLine, { tools: done, steps: done, live: false, open: false, onToggle: () => {} }));
    expect(out).toContain('class="process-swap"');
    expect(out).toContain('data-tool="read"');
    expect(pathsIn(out).slice(0, 3)).toEqual([...px.restPaths('read')]);
    const live = { callId: 'g1', name: 'grep', title: 'beacon', input: { pattern: 'beacon' }, started: Date.now(), output: '', sub: [] };
    const working = [step('r1', 'read'), step('g1', 'grep', { title: 'beacon', input: { pattern: 'beacon' }, result: undefined, live } as Partial<ToolStep>)];
    const now = html(h(ProcessLine, { tools: working, steps: working, live: true, open: false, onToggle: () => {} }));
    expect(now).toContain('class="tm"');
    expect(now).toContain('class="tm-k process-swap"');
    expect(now).toContain('data-tool="grep"');
  });

  it('ChildLine: a sub-agent’s step at 12 px, failed in the error ink', () => {
    const base = { id: 's1', name: 'grep', title: 'x', input: { pattern: 'x' }, started: 1, ended: 2 };
    const out = html(h(ChildLine, { step: base }));
    expect(out).toContain('width="12"');
    expect(pathsIn(out)).toEqual([...px.restPaths('grep')]);
    const failed = html(h(ChildLine, { step: { ...base, failed: true } }));
    expect(failed).toContain('is-error');
    expect(pathsIn(failed)).toEqual([...px.statePaths('grep', 'failed')]);
    const now = html(h(ChildLine, { step: { ...base, ended: undefined }, now: true }));
    expect(now).toContain('class="tm"');
    expect(now).toContain('width="12"');
  });
});

describe('the styles of the moving icon', () => {
  it('centre the icon in its box, with nothing left of the old layers and wipes', () => {
    const css = readStyles({ comments: false })['base.css'];
    expect(css).toMatch(/\n\.tm \{[^}]*display: inline-grid;[^}]*place-items: center;/);
    expect(css).not.toMatch(/\.tm-(w|wi|l)\b/);
    expect(css).not.toMatch(/@keyframes breathe|--breathe|job-dot|rotate\(360deg\)/);
  });
});
