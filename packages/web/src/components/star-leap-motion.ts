import { PRISM_CELLS, PRISM_GRID, PRISM_TONES, type PrismTone } from '@favilla/core/brand/mark';

/**
 * The Star-Leap mark in motion: three choreographies of the brand's own 17 × 17 cells, each a pure function of time, so
 * a frame costs no layout and the same millisecond always draws the same picture. Ported from the boot studio's kernel
 * (sonnet56-boot-studio/js/star-leap.js); the cells, their tones and their parts are read from `@favilla/core/brand/mark`
 * and never written out here.
 *
 * - `leap`: the spark leaps clockwise round the four corners of the star; the arm it passes reaches out a cell to meet
 *   it and draws back as it lands.
 * - `assembly`: the tone rings step out and back, then the star parts along its axes into four corner brackets and locks
 *   back round the diamond heart.
 * - `flip`: a diagonal wavefront runs over the grid, turning each cell to a smaller dot and back.
 *
 * `frame(t)` is the loop at t ms; `settle(t)` is the way home from t, a plan whose `frame(s)` takes over the picture at
 * s = 0 and is the still mark from s = `duration` on. A run (`createStarLeapRun`) strings the two together.
 */
export type StarLeapMotion = 'leap' | 'assembly' | 'flip';

/** One picture: whole cells by tone rank on the stage grid, and the scaled cells of a flip (x, y, sx, sy, rank). */
export interface StarLeapFrame {
  grid: Uint8Array;
  tiles: Array<[number, number, number, number, number]>;
}

export interface StarLeapFrameOptions {
  /** Drawn at 24 px or less: the motion stays within two cells of the mark, and a flipped cell is a whole cell. */
  compact?: boolean;
  /** The mote north-east of the spark; on unless false. */
  dust?: boolean;
}

export interface StarLeapSettle {
  duration: number;
  frame(s: number): StarLeapFrame;
}

export interface StarLeapMotionDef {
  id: StarLeapMotion;
  /** One loop, in ms. */
  period: number;
  /** The longest way home from any moment of the loop, in ms. */
  readonly maxSettle: number;
  frame(t: number, opts?: StarLeapFrameOptions): StarLeapFrame;
  settle(t: number, opts?: StarLeapFrameOptions): StarLeapSettle;
}

// ── the cells, from the brand ───────────────────────────────────────────

const SIZE = PRISM_GRID;
const MID = (SIZE - 1) / 2;
/** How many cells the motion may reach past the mark on every side. */
export const STAGE_PAD = 4;
export const STAGE_SIZE = SIZE + STAGE_PAD * 2;
/** How far a compact mark's motion reaches past it, so a 14 px mark in a row of text keeps clear of its words. */
const COMPACT_REACH = 2;

/** A tone's rank: 1 for the faintest, 3 for the brightest, in the brand's own order of strength. */
const RANK_OF = new Map<PrismTone, number>([...PRISM_TONES].sort((a, b) => a.opacity - b.opacity).map(({ tone }, i) => [tone, i + 1]));
/** Each rank's strength, faintest first: what the three paths of `frameToTonePaths` are drawn at. */
export const RANK_OPACITY: readonly number[] = [...PRISM_TONES].map((t) => t.opacity).sort((a, b) => a - b);
const TIP = 1;
const BODY = 2;

type Part = 'main' | 'spark' | 'dust';
interface Cell {
  x: number;
  y: number;
  dx: number;
  dy: number;
  rank: number;
  tone: PrismTone;
  part: Part;
}

const CELLS: readonly Cell[] = PRISM_CELLS.map(({ c, r, tone, role }) => ({
  x: c,
  y: r,
  dx: c - MID,
  dy: r - MID,
  rank: RANK_OF.get(tone)!,
  tone,
  part: role === 'spark' ? 'spark' : role === 'mote' ? 'dust' : 'main',
}));
const MAIN = CELLS.filter((c) => c.part === 'main');
const SPARK = CELLS.filter((c) => c.part === 'spark');
const DUST = CELLS.filter((c) => c.part === 'dust');
/** Where the spark stands and the mote beside it: the centre of the spark's cells, and the mote's cell. */
const SPARK_AT: readonly [number, number] = [
  Math.round(SPARK.reduce((s, c) => s + c.x, 0) / SPARK.length),
  Math.round(SPARK.reduce((s, c) => s + c.y, 0) / SPARK.length),
];
const DUST_AT: readonly [number, number] = DUST.length ? [DUST[0].x, DUST[0].y] : [SPARK_AT[0] + 2, SPARK_AT[1] - 2];

// ── maths ───────────────────────────────────────────────────────────────

const clamp = (v: number, a: number, b: number) => Math.min(b, Math.max(a, v));
const mod = (v: number, m: number) => ((v % m) + m) % m;
const rad = (d: number) => (d * Math.PI) / 180;
const hermite = (p0: number, m0: number, p1: number, m1: number, u: number) => {
  const u2 = u * u;
  const u3 = u2 * u;
  return (2 * u3 - 3 * u2 + 1) * p0 + (u3 - 2 * u2 + u) * m0 + (-2 * u3 + 3 * u2) * p1 + (u3 - u2) * m1;
};

// ── frames ──────────────────────────────────────────────────────────────

const newFrame = (): StarLeapFrame => ({ grid: new Uint8Array(STAGE_SIZE * STAGE_SIZE), tiles: [] });

/** A whole cell; where two meet, the brighter tone shows. Past the stage it is not drawn. */
function put(f: StarLeapFrame, x: number, y: number, rank: number) {
  const i = x + STAGE_PAD;
  const j = y + STAGE_PAD;
  if (i < 0 || j < 0 || i >= STAGE_SIZE || j >= STAGE_SIZE) return;
  const k = j * STAGE_SIZE + i;
  if (rank > f.grid[k]) f.grid[k] = rank;
}

/** A cell scaled about its centre, for a flip. */
function tile(f: StarLeapFrame, x: number, y: number, sx: number, sy: number, rank: number) {
  if (sx >= 0.999 && sy >= 0.999) put(f, x, y, rank);
  else if (sx > 0 && sy > 0) f.tiles.push([x, y, sx, sy, rank]);
}

/** The still mark, every cell in its own tone. */
export function standardFrame(opts?: { dust?: boolean }): StarLeapFrame {
  const f = newFrame();
  const dust = opts?.dust !== false;
  for (const c of CELLS) if (dust || c.part !== 'dust') put(f, c.x, c.y, c.rank);
  return f;
}

const still = (): StarLeapSettle => ({ duration: 0, frame: () => standardFrame() });

/**
 * The longest of a settle's lengths over one loop, computed once when first asked for: at each of `moments` when the
 * loop steps from one still picture to the next, or every 2 ms through a loop that moves all the time.
 */
function longestSettle(period: number, length: (t: number) => number, moments?: readonly number[]): () => number {
  let cached: number | undefined;
  return () => {
    if (cached === undefined) {
      cached = 0;
      if (moments) for (const t of moments) cached = Math.max(cached, length(t));
      else for (let t = 0; t < period; t += 2) cached = Math.max(cached, length(t));
    }
    return cached;
  };
}

// ── 1 leap: the spark round the four corners ────────────────────────────

interface LeapState {
  pose: 'stand' | 'crouch' | 'fly' | 'land';
  th: number;
  r: number;
  w: number;
  tl: number;
  dust: boolean;
}
type Polar = { th: number; r: number };

function leapKernel(compact: boolean) {
  const R0 = Math.hypot(SPARK_AT[0] - MID, SPARK_AT[1] - MID);
  /** Cells the spark swings out by as it passes an arm's tip; the long hops lift it further. */
  const BULGE = compact ? 2.5 : 4;
  const LIFT = compact ? 3 : 4.8;
  const lo = compact ? -COMPACT_REACH : 1 - STAGE_PAD;
  const hi = compact ? SIZE - 1 + COMPACT_REACH : SIZE + STAGE_PAD - 2;
  /** Angles run clockwise from straight up; the spark's home is the north-east corner. */
  const HOME = (Math.atan2(SPARK_AT[0] - MID, MID - SPARK_AT[1]) * 180) / Math.PI;
  const STAND = 70;
  const CROUCH = 80;
  const LAND = 170;
  let clock = 0;
  const HOPS = (
    [
      [0, 90, 360],
      [90, 180, 360],
      [180, 270, 360],
      [270, 360, 360],
      // Two long hops break the even beat.
      [360, 540, 540],
      [540, 720, 540],
    ] as const
  ).map(([from, to, flight]) => {
    const hop = { at: clock, from: HOME + from, to: HOME + to, flight, dur: STAND + CROUCH + flight + LAND };
    clock += hop.dur;
    return hop;
  });
  const period = clock;
  const floorR = (th: number) => R0 + BULGE * Math.abs(Math.sin(rad(2 * (th - HOME))));

  function state(t: number): LeapState {
    const tm = mod(t, period);
    let hop = HOPS[0];
    for (const h of HOPS) if (tm >= h.at) hop = h;
    const tau = tm - hop.at;
    if (tau < STAND) return { pose: 'stand', th: hop.from, r: R0, w: 0, tl: 0, dust: true };
    if (tau < STAND + CROUCH) return { pose: 'crouch', th: hop.from, r: R0, w: 0, tl: 0, dust: true };
    if (tau < STAND + CROUCH + hop.flight) {
      const u = (tau - STAND - CROUCH) / hop.flight;
      const th = hop.from + ((hop.to - hop.from) * (1 - Math.cos(Math.PI * u))) / 2;
      let r = floorR(th);
      if (hop.to - hop.from > 100) r = Math.max(r, R0 + LIFT * Math.sin(Math.PI * u));
      const w = ((hop.to - hop.from) * Math.PI * Math.sin(Math.PI * u)) / (2 * hop.flight);
      return { pose: 'fly', th, r, w, tl: 0, dust: false };
    }
    const tl = tau - STAND - CROUCH - hop.flight;
    return { pose: 'land', th: hop.to, r: R0, w: 0, tl, dust: tl >= 80 };
  }

  const point = (th: number, r: number): [number, number] => [MID + r * Math.sin(rad(th)), MID - r * Math.cos(rad(th))];
  // The spark's centre stays a cell inside the stage, so its arms are never cut.
  const cellOf = (th: number, r: number) => point(th, r).map((v) => clamp(Math.round(v + 1e-6), lo, hi)) as [number, number];

  const ARMS = [
    { axis: 0, ux: 0, uy: -1, tip: (c: Cell) => c.dy <= -6 && Math.abs(c.dx) <= 1 },
    { axis: 90, ux: 1, uy: 0, tip: (c: Cell) => c.dx >= 6 && Math.abs(c.dy) <= 1 },
    { axis: 180, ux: 0, uy: 1, tip: (c: Cell) => c.dy >= 6 && Math.abs(c.dx) <= 1 },
    { axis: 270, ux: -1, uy: 0, tip: (c: Cell) => c.dx <= -6 && Math.abs(c.dy) <= 1 },
  ];
  /** The arms either side of each corner the spark lands on, which draw back a cell as it lands. */
  const RECOIL: Record<number, readonly string[]> = { 45: ['N', 'E'], 135: ['E', 'S'], 225: ['S', 'W'], 315: ['W', 'N'] };

  // The arm nearest the spark (at angle `th`) reaches out a cell to meet it.
  function drawMain(f: StarLeapFrame, recoilAt: number | null, th?: number) {
    if (th !== undefined) {
      for (const arm of ARMS) {
        if (Math.abs(mod(th - arm.axis + 180, 360) - 180) < 24) {
          for (const c of MAIN) if (arm.tip(c)) put(f, c.x + arm.ux, c.y + arm.uy, c.rank);
        }
      }
    }
    const arms = recoilAt === null ? undefined : RECOIL[mod(Math.round(recoilAt), 360)];
    for (const c of MAIN) {
      let x = c.x;
      let y = c.y;
      if (arms) {
        if (arms.includes('N') && c.dy <= -6 && Math.abs(c.dx) <= 1) y += 1;
        if (arms.includes('S') && c.dy >= 6 && Math.abs(c.dx) <= 1) y -= 1;
        if (arms.includes('E') && c.dx >= 6 && Math.abs(c.dy) <= 1) x -= 1;
        if (arms.includes('W') && c.dx <= -6 && Math.abs(c.dy) <= 1) x += 1;
      }
      put(f, x, y, c.rank);
    }
  }

  function drawSpark(f: StarLeapFrame, th: number, r: number, shape: 'crouch' | 'streak' | 'cross' | 'twinkle', dir?: [number, number]) {
    const [x, y] = cellOf(th, r);
    put(f, x, y, BODY);
    if (shape === 'crouch') {
      put(f, x - 1, y, BODY);
      put(f, x + 1, y, BODY);
      put(f, x - 2, y, TIP);
      put(f, x + 2, y, TIP);
      return;
    }
    if (shape === 'streak' && dir) {
      put(f, x + dir[0], y + dir[1], BODY);
      put(f, x - dir[0], y - dir[1], BODY);
      return;
    }
    put(f, x - 1, y, BODY);
    put(f, x + 1, y, BODY);
    put(f, x, y - 1, BODY);
    put(f, x, y + 1, BODY);
    if (shape === 'twinkle') {
      put(f, x - 2, y, TIP);
      put(f, x + 2, y, TIP);
      put(f, x, y - 2, TIP);
      put(f, x, y + 2, TIP);
    }
  }

  function drawDust(f: StarLeapFrame, th: number) {
    const [x, y] = cellOf(th, R0);
    put(f, x + 2 * Math.sign(Math.round(Math.sin(rad(th)) * 10)), y - 2 * Math.sign(Math.round(Math.cos(rad(th)) * 10)), TIP);
  }

  // The spark in flight: drawn long along its way, with two cells of trail behind it.
  function drawFlight(f: StarLeapFrame, at: (v: number) => Polar, now: number) {
    const a = at(now);
    const b = at(now - 12);
    const speed = Math.abs(a.th - at(now - 8).th) / 8;
    if (speed < 0.16) {
      drawSpark(f, a.th, a.r, 'cross');
      return;
    }
    const p = point(a.th, a.r);
    const q = point(b.th, b.r);
    const oct = Math.round(Math.atan2(p[1] - q[1], p[0] - q[0]) / (Math.PI / 4));
    const dir: [number, number] = [Math.round(Math.cos((oct * Math.PI) / 4)), Math.round(Math.sin((oct * Math.PI) / 4))];
    drawSpark(f, a.th, a.r, 'streak', dir);
    const head = cellOf(a.th, a.r);
    for (const lag of [42, 84]) {
      const past = at(now - lag);
      const c = cellOf(past.th, past.r);
      if (Math.max(Math.abs(c[0] - head[0]), Math.abs(c[1] - head[1])) >= 2) put(f, c[0], c[1], TIP);
    }
  }

  function frame(t: number): StarLeapFrame {
    const s = state(t);
    const f = newFrame();
    drawMain(f, s.pose === 'land' && s.tl < 100 ? s.th : null, s.th);
    if (s.pose === 'fly') {
      const loopStart = t - mod(t, period);
      drawFlight(
        f,
        (v) => {
          const q = state(v);
          return q.pose === 'fly' || v >= loopStart ? q : s;
        },
        t,
      );
    } else {
      drawSpark(f, s.th, s.r, s.pose === 'crouch' ? 'crouch' : s.pose === 'land' && s.tl < 80 ? 'twinkle' : 'cross');
      if (s.dust) drawDust(f, s.th);
    }
    return f;
  }

  function settle(t: number): StarLeapSettle {
    const s0 = state(t);
    const flying = s0.pose === 'fly';
    const fwd = mod(HOME - s0.th, 360);
    let delta = fwd <= 210 ? fwd : fwd - 360;
    if (Math.abs(delta) < 0.5) delta = 0;

    if (!flying && delta === 0) {
      // Already home: only the small move under way is finished.
      let tail = 0;
      if (s0.pose === 'crouch') tail = 60;
      if (s0.pose === 'land' && s0.tl < 100) tail = 100 - s0.tl;
      return {
        duration: tail,
        frame(s) {
          if (s >= tail) return standardFrame();
          const f = newFrame();
          const landing = s0.pose === 'land';
          const tl = landing ? s0.tl + s : 0;
          drawMain(f, landing ? HOME : null);
          drawSpark(f, HOME, R0, !landing ? 'crouch' : tl < 80 ? 'twinkle' : 'cross');
          if (!landing || tl >= 80) drawDust(f, HOME);
          return f;
        },
      };
    }

    const pre = flying ? 0 : 60;
    const D = clamp(250 + Math.abs(delta) * 1.1, 280, 460);
    // Takes over the spark's angular speed, with the swing back held in.
    const m0 = flying ? clamp(s0.w * D, -90, delta < 0 ? 90 : 2.4 * delta) : 0;
    const extra = s0.r - floorR(s0.th);
    const at = (s: number): Polar => {
      // Before the settle starts, the trail is read from the loop's own path, so the two join.
      if (flying && s < 0) return state(t + s);
      const u = clamp((s - pre) / D, 0, 1);
      const th = hermite(s0.th, m0, s0.th + delta, 0, u);
      // Whatever the spark swung out past its floor comes back in as it settles.
      return { th, r: floorR(th) + extra * (1 - u) * (1 - u) };
    };
    const duration = pre + D + 130;
    return {
      duration,
      frame(s) {
        if (s >= duration) return standardFrame();
        const f = newFrame();
        if (s < pre) {
          const recoil = s0.pose === 'land' && s0.tl + s < 100;
          drawMain(f, recoil ? s0.th : null);
          const twinkling = s0.pose === 'land' && s0.tl < 80 && s < 24;
          drawSpark(f, s0.th, s0.r, twinkling ? 'twinkle' : 'crouch');
          if (s0.dust) drawDust(f, s0.th);
        } else if (s < pre + D) {
          drawMain(f, null, at(s).th);
          drawFlight(f, at, s);
        } else {
          const tl = s - pre - D;
          drawMain(f, tl < 80 ? HOME : null);
          drawSpark(f, HOME, R0, tl < 80 ? 'twinkle' : 'cross');
        }
        return f;
      },
    };
  }

  return { period, frame, settle };
}

// ── 2 assembly: the rings step out, then the quarters part ──────────────

interface AssemblyKey {
  dur: number;
  core: number;
  shell: number;
  tips: number;
  quad: number;
  turned: boolean;
  at: number;
  noDust?: boolean;
}

function assemblyKernel(compact: boolean) {
  const reach = compact ? COMPACT_REACH : STAGE_PAD - 1;
  const lim = (v: number) => clamp(v, -reach, reach);
  const RANKS = [...RANK_OF.values()].sort((a, b) => b - a);
  /** The brightest tone is the core round the heart, the middle one its shell, the faintest the tips. */
  const layerOf = (rank: number): 'core' | 'shell' | 'tips' => (rank === RANKS[0] ? 'core' : rank === RANKS[1] ? 'shell' : 'tips');
  const parts = MAIN.map((c) => {
    const ax = Math.abs(c.dx);
    const ay = Math.abs(c.dy);
    return {
      x: c.x,
      y: c.y,
      rank: c.rank,
      layer: layerOf(c.rank),
      ux: ax >= ay ? Math.sign(c.dx) : 0,
      uy: ay >= ax ? Math.sign(c.dy) : 0,
      qx: Math.sign(c.dx),
      qy: Math.sign(c.dy),
    };
  });
  const k = (dur: number, core: number, shell: number, tips: number, quad: number, turned = false): AssemblyKey => ({ dur, core, shell, tips, quad, turned, at: 0 });
  const KEYS = [
    // The rings step out, brightest last.
    k(200, 0, 0, 0, 0),
    k(90, 0, 0, 1, 0),
    k(70, 0, 0, 2, 0),
    k(70, 0, 1, 3, 0),
    k(70, 0, 2, 3, 0),
    k(300, 1, 2, 3, 0, true),
    // And lock back in from the inside out.
    k(65, 0, 2, 3, 0, true),
    k(60, 0, 1, 3, 0, true),
    k(65, -1, 0, 3, 0, true),
    k(60, 0, 0, 2, 0, true),
    k(55, 0, 0, 1, 0, true),
    k(65, 0, 0, -1, 0),
    k(260, 0, 0, 0, 0),
    // The quarters part along the axes and close.
    k(90, 0, 0, 0, 1),
    k(75, 0, 0, 0, 2),
    k(340, 0, 0, 0, 3, true),
    k(70, 0, 0, 0, 2, true),
    k(60, 0, 0, 0, 1, true),
    k(70, -1, 0, 0, 0),
    k(120, 0, 0, 0, 0),
  ];
  let clock = 0;
  for (const key of KEYS) {
    key.at = clock;
    clock += key.dur;
  }
  const period = clock;

  function state(t: number): AssemblyKey {
    const tm = mod(t, period);
    let cur = KEYS[0];
    for (const key of KEYS) if (tm >= key.at) cur = key;
    return cur;
  }

  function draw(st: Omit<AssemblyKey, 'dur' | 'at'>, dust = true): StarLeapFrame {
    const f = newFrame();
    const quad = lim(st.quad);
    for (const p of parts) {
      if (quad) put(f, p.x + p.qx * quad, p.y + p.qy * quad, p.rank);
      else put(f, p.x + p.ux * lim(st[p.layer]), p.y + p.uy * lim(st[p.layer]), p.rank);
    }
    // Parted, the spark turns to a diagonal cross.
    const sx = SPARK_AT[0] + quad;
    const sy = SPARK_AT[1] - quad;
    put(f, sx, sy, BODY);
    const arms = st.turned
      ? [[-1, -1], [1, -1], [-1, 1], [1, 1]]
      : [[-1, 0], [1, 0], [0, -1], [0, 1]];
    for (const [ax, ay] of arms) put(f, sx + ax, sy + ay, BODY);
    if (dust) put(f, DUST_AT[0] + quad, DUST_AT[1] - quad, TIP);
    return f;
  }

  function settle(t: number): StarLeapSettle {
    const st = state(t);
    const rest = (s: { core: number; shell: number; tips: number; quad: number }) => !s.core && !s.shell && !s.tips && !s.quad;
    if (rest(st) && !st.turned) return still();
    const toward = (v: number) => v - Math.sign(v);
    type Step = Omit<AssemblyKey, 'dur' | 'at'>;
    const steps: Step[] = [st];
    let cur: Step = st;
    for (let i = 0; !rest(cur); i++) {
      cur = {
        core: toward(cur.core),
        quad: toward(cur.quad),
        shell: i >= 1 ? toward(cur.shell) : cur.shell,
        tips: i >= 2 ? toward(cur.tips) : cur.tips,
        turned: cur.turned,
      };
      steps.push(cur);
    }
    // The lock: the core overshoots inward a cell, then the mote shows last.
    steps.push({ core: -1, quad: 0, shell: 0, tips: 0, turned: false });
    steps.push({ core: 0, quad: 0, shell: 0, tips: 0, turned: false, noDust: true });
    const TICK = 46;
    const duration = steps.length * TICK;
    return {
      duration,
      frame(s) {
        if (s >= duration) return standardFrame();
        const step = steps[Math.floor(Math.max(0, s) / TICK)];
        return draw(step, !step.noDust);
      },
    };
  }

  // The loop holds each key still for its length, so the way home from a key is the way home from any moment of it.
  return { period, frame: (t: number) => draw(state(t)), settle, moments: KEYS.map((key) => key.at) };
}

// ── 4 flip: a diagonal wave turns the cells over ────────────────────────

interface Face {
  back: boolean;
  k: number;
  axis: number;
}

function flipKernel() {
  const last = SIZE - 1;
  const DIAG = [
    (c: Cell) => c.x + c.y,
    (c: Cell) => last - c.x + c.y,
    (c: Cell) => 2 * last - c.x - c.y,
    (c: Cell) => c.x + last - c.y,
  ];
  const FIRST = DIAG.map((fn) => Math.min(...CELLS.map(fn)));
  const WAVE = 1250;
  const LEAD = 110;
  const STEP = 40;
  const FLIP = 380;
  /** The back of a cell is a half-cell dot. */
  const BACK = 0.5;
  /** The settle's last beat, the mote turning face up; the whole way home stays within 200 ms. */
  const LOCK = 85;
  const period = WAVE * 4;

  // One cell's turn: the face closes in 90, the back opens in 60, stays 80, closes in 60, the face opens in 90.
  function face(tau: number): { back: boolean; k: number } {
    if (tau < 90) return { back: false, k: 1 - tau / 90 };
    if (tau < 150) return { back: true, k: (tau - 90) / 60 };
    if (tau < 230) return { back: true, k: 1 };
    if (tau < 290) return { back: true, k: 1 - (tau - 230) / 60 };
    return { back: false, k: (tau - 290) / 90 };
  }

  function cell(t: number, c: Cell): (Face & { tau: number }) | null {
    const tm = mod(t, period);
    const wave = Math.floor(tm / WAVE);
    const tau = tm - wave * WAVE - LEAD - (DIAG[wave](c) - FIRST[wave]) * STEP;
    if (tau <= 0 || tau >= FLIP) return null;
    return { tau, axis: wave % 2, ...face(tau) };
  }

  function drawCell(f: StarLeapFrame, c: Cell, st: Face | null) {
    if (!st) {
      put(f, c.x, c.y, c.rank);
      return;
    }
    const size = st.back ? BACK : 1;
    // Turned in quarter steps of a cell, so no hairline shows.
    const turning = Math.round(size * st.k * 4) / 4;
    tile(f, c.x, c.y, st.axis ? size : turning, st.axis ? turning : size, c.rank);
  }

  function frame(t: number): StarLeapFrame {
    const f = newFrame();
    for (const c of CELLS) drawCell(f, c, cell(t, c));
    return f;
  }

  function settle(t: number): StarLeapSettle {
    let longest = 0;
    const plans = CELLS.map((c) => {
      const st = cell(t, c);
      if (!st) return null;
      let at: (s: number) => Face;
      let D: number;
      if (st.tau < 90) {
        // Not over yet: it turns back the way it came.
        D = st.tau * 0.8;
        at = (s) => ({ back: false, k: st.k + (1 - st.k) * (s / D), axis: st.axis });
      } else if (st.back) {
        const close = 45 * st.k;
        D = close + 70;
        at = (s) => (s < close ? { back: true, k: st.k * (1 - s / close), axis: st.axis } : { back: false, k: (s - close) / 70, axis: st.axis });
      } else {
        D = (FLIP - st.tau) * 0.8;
        at = (s) => ({ back: false, k: st.k + (1 - st.k) * (s / D), axis: st.axis });
      }
      longest = Math.max(longest, D);
      return { at, D };
    });
    if (!longest) return still();
    const duration = longest + LOCK;
    return {
      duration,
      frame(s) {
        if (s >= duration) return standardFrame();
        const f = newFrame();
        CELLS.forEach((c, i) => {
          const p = plans[i];
          // The mote turns face up last: the lock.
          if (c.part === 'dust' && s >= longest) tile(f, c.x, c.y, BACK, BACK, c.rank);
          else drawCell(f, c, p && s < p.D ? p.at(Math.max(0, s)) : null);
        });
        return f;
      },
    };
  }

  return { period, frame, settle };
}

// ── the three, by name ──────────────────────────────────────────────────

type Kernel = { period: number; frame(t: number): StarLeapFrame; settle(t: number): StarLeapSettle; moments?: readonly number[] };

function define(id: StarLeapMotion, make: (compact: boolean) => Kernel): StarLeapMotionDef {
  const kernels = [make(false), make(true)];
  const of = (opts?: StarLeapFrameOptions) => kernels[opts?.compact ? 1 : 0];
  const longest = longestSettle(kernels[0].period, (t) => Math.max(...kernels.map((k) => k.settle(t).duration)), kernels[0].moments);
  return {
    id,
    period: kernels[0].period,
    get maxSettle() {
      return longest();
    },
    frame(t, opts) {
      const f = of(opts).frame(t);
      if (opts?.dust === false) clearDust(f);
      return f;
    },
    settle: (t, opts) => of(opts).settle(t),
  };
}

/** Takes the mote out of a frame where it stands in its own place. */
function clearDust(f: StarLeapFrame) {
  for (const c of DUST) f.grid[(c.y + STAGE_PAD) * STAGE_SIZE + c.x + STAGE_PAD] = 0;
}

const MOTIONS: Record<StarLeapMotion, StarLeapMotionDef> = {
  leap: define('leap', leapKernel),
  assembly: define('assembly', assemblyKernel),
  flip: define('flip', () => flipKernel()),
};

export function motionOf(id: StarLeapMotion): StarLeapMotionDef {
  return MOTIONS[id];
}

// ── drawing ─────────────────────────────────────────────────────────────

/**
 * A frame as three SVG paths, faintest tone first (the strengths of `RANK_OPACITY`), in the mark's own units: the mark
 * spans 0..17, and the motion's reach past it falls outside, for an `overflow: visible` view box of `0 0 17 17`. Rows
 * of one tone are one rectangle. `compact` draws a flipped cell as a whole cell a tone fainter, or not at all once it
 * is edge-on, since a dot under half a pixel is lost on a 1× screen; `cell` (device pixels per cell) otherwise snaps a
 * flipped cell's size to whole device pixels.
 */
export function frameToTonePaths(frame: StarLeapFrame, opts?: { compact?: boolean; cell?: number }): [string, string, string] {
  const d: [string, string, string] = ['', '', ''];
  if (opts?.compact && frame.tiles.length) {
    // A copy, so the frame passed in is left as it was.
    const steps = new Uint8Array(frame.grid);
    for (const [x, y, sx, sy, rank] of frame.tiles) {
      const area = sx * sy;
      const shade = area >= 0.45 ? Math.max(1, rank - 1) : area >= 0.2 ? rank - 1 : 0;
      const k = (y + STAGE_PAD) * STAGE_SIZE + x + STAGE_PAD;
      if (shade > steps[k]) steps[k] = shade;
    }
    rows(steps, d);
    return d;
  }
  rows(frame.grid, d);
  const px = opts?.cell;
  const snap = (scale: number) => {
    if (!px) return scale;
    if (px <= 2) return Math.round(px * scale) / px;
    const n = px - 2 * Math.round((px * (1 - scale)) / 2);
    return n > 0 ? n / px : 0;
  };
  for (const [x, y, sx, sy, rank] of frame.tiles) {
    const w = snap(sx);
    const h = snap(sy);
    if (w && h) d[rank - 1] += `M${num(x + (1 - w) / 2)} ${num(y + (1 - h) / 2)}h${num(w)}v${num(h)}h${num(-w)}z`;
  }
  return d;
}

function rows(grid: Uint8Array, d: [string, string, string]) {
  for (let j = 0; j < STAGE_SIZE; j++) {
    for (let i = 0; i < STAGE_SIZE; ) {
      const rank = grid[j * STAGE_SIZE + i];
      let n = 1;
      while (i + n < STAGE_SIZE && grid[j * STAGE_SIZE + i + n] === rank) n++;
      if (rank) d[rank - 1] += `M${i - STAGE_PAD} ${j - STAGE_PAD}h${n}v1h${-n}z`;
      i += n;
    }
  }
}

const num = (v: number) => String(Math.round(v * 1000) / 1000);

// ── a run: the loop, then the way home ──────────────────────────────────

export type StarLeapPhase = 'loading' | 'settling' | 'holding' | 'released';

export interface StarLeapRun {
  readonly motion: StarLeapMotion;
  readonly phase: StarLeapPhase;
  /** How long it has looped, in ms. */
  readonly elapsed: number;
  /** How long its way home takes, once `ready()` has been called; null before. */
  readonly settleMs: number | null;
  /** The work is done: from here the mark goes home, holds, and is released. False if it was already on its way. */
  ready(): boolean;
  /** Moves the run on by `dtMs` and returns its picture. */
  step(dtMs: number): StarLeapFrame;
  frame(): StarLeapFrame;
}

/** How long a run holds the still mark before it is released, unless told otherwise. */
export const RUN_HOLD_MS = 140;

/**
 * One run of a motion, fed elapsed ms from outside so it is the same on any clock: `loading` loops, `ready()` turns it
 * to `settling` from wherever it is, `holding` is the still mark for `holdMs`, then `released` (and `onRelease`). With
 * motion reduced it is the still mark throughout, and goes home at once.
 */
export function createStarLeapRun(
  motionId: StarLeapMotion,
  opts: { reducedMotion?: boolean; holdMs?: number; compact?: boolean; onRelease?: () => void } = {},
): StarLeapRun {
  const motion = motionOf(motionId);
  const frameOpts = { compact: opts.compact };
  const hold = opts.holdMs ?? RUN_HOLD_MS;
  let phase: StarLeapPhase = 'loading';
  let t = 0;
  let s = 0;
  let plan: StarLeapSettle | null = null;

  const current = (): StarLeapFrame => {
    if (phase === 'loading') return opts.reducedMotion ? standardFrame() : motion.frame(t, frameOpts);
    if (phase === 'settling' && plan) return plan.frame(s);
    return standardFrame();
  };
  const advance = () => {
    if (phase === 'settling' && plan && s >= plan.duration) {
      phase = 'holding';
      s -= plan.duration;
    }
    if (phase === 'holding' && s >= hold) {
      phase = 'released';
      opts.onRelease?.();
    }
  };

  return {
    motion: motionId,
    get phase() {
      return phase;
    },
    get elapsed() {
      return t;
    },
    get settleMs() {
      return plan ? plan.duration : null;
    },
    ready() {
      if (phase !== 'loading') return false;
      plan = opts.reducedMotion ? still() : motion.settle(t, frameOpts);
      phase = 'settling';
      s = 0;
      advance();
      return true;
    },
    step(dt) {
      if (phase === 'loading') t += dt;
      else if (phase !== 'released') s += dt;
      advance();
      return current();
    },
    frame: current,
  };
}
