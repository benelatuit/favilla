import { PRISM_GRID, PRISM_TONES, type PrismTone } from '@favilla/core/brand/mark';
import type { ToolKind } from '../../lib/steps';
import {
  BEAT_MS,
  ease,
  finalOverlay,
  mod,
  NO_OVERLAY,
  overlay,
  span,
  travelPlan,
  type Home,
  type Motion,
  type Overlay,
  type SettlePlan,
  type TravelTable,
} from './tool-lifecycle';

/**
 * The pixel icons of the steps, one family with the Star-Leap mark: whole cells in the mark's three tones on its own
 * 17 × 17 stage. The icon fills the middle 15 × 15, and the rim a cell wide is kept for the status marks laid over
 * it (the clamps of a step waiting for approval, the spark of one done, the mark of one failed or denied, the live
 * dot of one running with motion reduced). Pure data and pure functions: nothing here touches the page.
 *
 * Each kind is a `draw(pen, t)` that draws the whole picture at moment t of its loop, one beat long. The loop at 0 is
 * the still icon and comes back to it at the end of the beat, so the motion grows out of the icon and goes back into
 * it. Sixteen kinds are ported from the approved studio (pixel-tools.js), eight more are drawn in the same grammar.
 */

export type MotionKind = ToolKind | 'look';
export type Tone = PrismTone;
export type Grid = Uint8Array;

export const STAGE = PRISM_GRID;
/** The icon's own square, and the rim kept round it. */
export const ART = 15;
export const PAD = 1;
const PERIOD = BEAT_MS;

/** A tone's rank in a frame, 1 the faintest to 3 the brightest, in the brand's own order of strength. 0 is empty. */
export const RANK: Readonly<Record<Tone, number>> = Object.freeze(
  Object.fromEntries([...PRISM_TONES].sort((a, b) => a.opacity - b.opacity).map(({ tone }, i) => [tone, i + 1])) as Record<Tone, number>,
);
/** Each rank's strength, faintest first: what the three paths of `frameToPaths` are drawn at. */
export const RANK_OPACITY: readonly number[] = [...PRISM_TONES].map((t) => t.opacity).sort((a, b) => a - b);

const within = (t: number, a: number, b: number) => t >= a && t < b;
/** How many of n steps t has passed through [a, b], 0 to n. */
const steps = (t: number, a: number, b: number, n: number) => Math.min(n, Math.floor(span(t, a, b) * n + 1e-9));
const lerpInt = (a: number, b: number, u: number) => Math.round(a + (b - a) * u);

// ---- The pen --------------------------------------------------------------------------------------------------------

type XY = readonly [number, number];
type Toned = readonly [number, number, Tone];

export interface Pen {
  readonly grid: Grid;
  /** Cells drawn past the stage, which are left out: the tests want none. */
  spill: number;
  set(x: number, y: number, tone: Tone | null): void;
  cells(list: readonly XY[], tone: Tone | null, dx?: number, dy?: number): void;
  toned(list: readonly Toned[], dx?: number, dy?: number): void;
  h(x0: number, x1: number, y: number, tone: Tone | null): void;
  v(x: number, y0: number, y1: number, tone: Tone | null): void;
  erase(x0: number, y0: number, x1: number, y1: number): void;
}

/** Draws in the icon's own square: (0, 0) is its top left, a cell in from the stage's. */
export function createPen(): Pen {
  const grid = new Uint8Array(STAGE * STAGE);
  const p: Pen = {
    grid,
    spill: 0,
    set(x, y, tone) {
      const i = x + PAD;
      const j = y + PAD;
      if (i < 0 || j < 0 || i >= STAGE || j >= STAGE) {
        p.spill++;
        return;
      }
      grid[j * STAGE + i] = tone ? RANK[tone] : 0;
    },
    cells(list, tone, dx = 0, dy = 0) {
      for (const [x, y] of list) p.set(x + dx, y + dy, tone);
    },
    toned(list, dx = 0, dy = 0) {
      for (const [x, y, tone] of list) p.set(x + dx, y + dy, tone);
    },
    h(x0, x1, y, tone) {
      for (let x = x0; x <= x1; x++) p.set(x, y, tone);
    },
    v(x, y0, y1, tone) {
      for (let y = y0; y <= y1; y++) p.set(x, y, tone);
    },
    erase(x0, y0, x1, y1) {
      for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) p.set(x, y, null);
    },
  };
  return p;
}

const isTone = (ch: string): ch is Tone => ch === '#' || ch === 'o' || ch === '+';

/** Character art as cells: # the core tone, o the body, + the faint dust, a dot for empty. */
function sprite(rows: readonly string[], ox = 0, oy = 0): Toned[] {
  const out: Toned[] = [];
  rows.forEach((row, y) => [...row].forEach((ch, x) => isTone(ch) && out.push([x + ox, y + oy, ch])));
  return out;
}

interface ToolDef {
  /** The loop moment a step waiting for approval holds at: the tool caught in its action. */
  arm: number;
  /** Which way home a step that stops mid-loop goes: on through its action, back, or the nearer. */
  home: Home;
  draw(p: Pen, t: number): void;
}

// ---- The sixteen ported from the studio -----------------------------------------------------------------------------

const PAGE = sprite([
  '...............',
  '..########.....',
  '..#......##....',
  '..#......#+#...',
  '..#......####..',
  '..#.........#..',
  '..#.........#..',
  '..#.........#..',
  '..#.........#..',
  '..#.........#..',
  '..#.........#..',
  '..#.........#..',
  '..#.........#..',
  '..###########..',
]);

/** A scan line runs down the page, and the rows it passes are inked in turn. */
const read: ToolDef = {
  arm: 300,
  home: 'forward',
  draw(p, t) {
    p.toned(PAGE);
    const lines: [number, number, number][] = [[5, 4, 7], [7, 4, 10], [9, 4, 8], [11, 4, 9]];
    lines.forEach(([y, x0, x1], i) => {
      const passAt = 120 + (y - 3) * 90 + 40;
      const dryAt = 1270 + i * 110;
      for (let x = x0; x <= x1; x++) {
        let tone: Tone = '+';
        if (t >= passAt + (x - x0) * 14 && t < dryAt) tone = '#';
        else if (t >= dryAt && t < dryAt + 100) tone = 'o';
        p.set(x, y, tone);
      }
    });
    if (within(t, 120, 1220)) {
      const y = 3 + Math.min(10, Math.floor((t - 120) / 90));
      p.h(3, 11, y, 'o');
      p.h(0, 1, y, '#');
      p.h(13, 14, y, '#');
    }
  },
};

const WRITE_PAGE = sprite([
  '...............',
  '..########.....',
  '..#......##....',
  '..#......#+#...',
  '..#......####..',
  '..#.........#..',
  '..#.........#..',
  '..#.........#..',
  '..#............',
  '..#............',
  '..#............',
  '..#............',
  '..#............',
  '..######.......',
]);

/** The old ink lifts, the new is written a cell at a time, and the plus grows out from its middle. */
const write: ToolDef = {
  arm: 180,
  home: 'forward',
  draw(p, t) {
    p.toned(WRITE_PAGE);
    const lines: [number, number, number][] = [[6, 4, 9], [8, 4, 7], [10, 4, 6]];
    const cells = lines.flatMap(([y, x0, x1]) => Array.from({ length: x1 - x0 + 1 }, (_, k): XY => [x0 + k, y]));
    if (t < 100) cells.forEach(([x, y]) => p.set(x, y, 'o'));
    else if (t < 180) cells.forEach(([x, y]) => p.set(x, y, '+'));
    else if (t >= 260 && t < 1060) {
      const n = Math.min(cells.length, Math.floor((t - 260) / 58) + 1);
      cells.slice(0, n).forEach(([x, y], k) => p.set(x, y, k === n - 1 && t < 1030 ? '#' : 'o'));
    } else if (t >= 1060) cells.forEach(([x, y]) => p.set(x, y, 'o'));

    let arm = 2;
    if (within(t, 100, 180)) arm = 1;
    else if (within(t, 180, 260)) arm = 0;
    else if (within(t, 260, 1060)) arm = -1;
    else if (within(t, 1060, 1200)) arm = 0;
    else if (within(t, 1200, 1300)) arm = 1;
    if (arm >= 0) {
      p.h(11 - arm, 11 + arm, 11, '#');
      p.v(11, 11 - arm, 11 + arm, '#');
    }
    if (within(t, 1360, 1500)) p.cells([[9, 9], [13, 9], [9, 13], [13, 13]], t < 1430 ? 'o' : '+');
  },
};

const PENCIL = sprite([
  '...............',
  '...........#...',
  '..........#.#..',
  '.........#..##.',
  '........#o.#.#.',
  '.......#.+o.#..',
  '......#.+..#...',
  '.....#.+..#....',
  '....#.+..#.....',
  '...#.+..#......',
  '...#o..#.......',
  '...###.........',
]);

/** The pencil goes to the start of the line and sets its point down cell by cell, and the new ink dries. */
const edit: ToolDef = {
  arm: 430,
  home: 'forward',
  draw(p, t) {
    // The line under it: at rest the left part is written and the right part waits, faint.
    if (t < 190) {
      p.h(1, 5, 13, 'o');
      p.h(6, 13, 13, '+');
    } else if (t < 260) p.h(1, 13, 13, '+');
    else if (t < 1380) {
      p.h(1, 13, 13, '+');
      const n = Math.min(11, Math.floor((t - 260) / 87) + 1);
      p.h(1, n, 13, 'o');
      if (t < 1220) p.set(n, 13, '#');
    } else {
      p.h(1, 5, 13, 'o');
      for (let x = 6; x <= 13; x++) {
        const dryAt = 1400 + (13 - x) * 40;
        p.set(x, 13, x <= 11 ? (t < dryAt ? 'o' : '+') : '+');
      }
    }
    let dx = 0;
    let dy = 0;
    if (within(t, 120, 190)) {
      dx = -1;
      dy = -1;
    } else if (within(t, 190, 260)) {
      dx = -2;
      dy = -1;
    } else if (within(t, 260, 1220)) {
      const n = Math.min(10, Math.floor((t - 260) / 87));
      dx = -2 + Math.min(3, Math.floor(n / 2.6));
      dy = (t - 260) % 87 < 48 ? 1 : 0;
    } else if (within(t, 1220, 1300)) {
      dx = 1;
      dy = -1;
    } else if (within(t, 1300, 1380)) dy = -1;
    p.toned(PENCIL, dx, dy);
  },
};

const TERMINAL = sprite([
  '...............',
  '.#############.',
  '#.............#',
  '#+++++++++++++#',
  '#.............#',
  '#.............#',
  '#.............#',
  '#.............#',
  '#.............#',
  '#.............#',
  '#.............#',
  '#.............#',
  '#.............#',
  '.#############.',
]);

/** The block cursor types on an escapement's step, the line is entered, and the output prints a cell at a time. */
const shell: ToolDef = {
  arm: 300,
  home: 'forward',
  draw(p, t) {
    p.toned(TERMINAL);
    const kick = within(t, 900, 1040) ? 1 : 0;
    p.cells([[3, 6], [4, 7], [5, 8], [4, 9], [3, 10]], '#', kick, 0);
    let cursor = 7;
    if (within(t, 480, 660)) cursor = 9;
    else if (within(t, 660, 900)) cursor = 11;
    const pressed = within(t, 420, 480) || within(t, 600, 660) || within(t, 840, 900);
    if (!within(t, 900, 1520)) {
      p.h(cursor, cursor + 1, 9, '#');
      p.h(cursor, cursor + 1, 10, '#');
      if (!pressed) p.h(cursor, cursor + 1, 8, '#');
    }
    const glyph: Tone | null = t < 1420 ? 'o' : t < 1520 ? '+' : null;
    const lift = within(t, 1420, 1520) ? -1 : 0;
    if (t >= 480 && glyph) p.cells([[7, 8], [8, 9], [7, 10]], glyph, 0, lift);
    if (t >= 660 && glyph) p.cells([[9, 8], [10, 8], [9, 10], [10, 10]], glyph, 0, lift);
    if (t >= 900 && glyph) p.cells([[11, 9], [12, 9]], glyph, 0, lift);
    if (within(t, 1040, 1520)) {
      const n = Math.min(9, Math.floor((t - 1040) / 32) + 1);
      p.h(3, 2 + n, 12, t < 1420 ? 'o' : '+');
      if (n < 9) p.set(2 + n, 12, '#');
    }
  },
};

/** The reticle's cells round its centre: the ring, its four ticks, the dot. */
const RETICLE: Toned[] = [
  [0, 0, '#'],
  [-1, -2, '#'], [0, -2, '#'], [1, -2, '#'], [-1, 2, '#'], [0, 2, '#'], [1, 2, '#'],
  [-2, -1, '#'], [-2, 0, '#'], [-2, 1, '#'], [2, -1, '#'], [2, 0, '#'], [2, 1, '#'],
  [0, -3, 'o'], [0, 3, 'o'], [-3, 0, 'o'], [3, 0, 'o'],
];
type Key = readonly [at: number, x: number, y: number];
const GREP_PATH: Key[] = [[0, 10, 9], [100, 10, 9], [400, 4, 5], [560, 4, 5], [820, 4, 11], [980, 4, 11], [1240, 11, 3], [1400, 11, 3], [1660, 10, 9], [1800, 10, 9]];

function along(path: readonly Key[], t: number): XY {
  for (let i = 1; i < path.length; i++) {
    if (t <= path[i][0]) {
      const [a, x0, y0] = path[i - 1];
      const [b, x1, y1] = path[i];
      const u = ease.inOutCubic(span(t, a, b));
      return [lerpInt(x0, x1, u), lerpInt(y0, y1, u)];
    }
  }
  const last = path[path.length - 1];
  return [last[1], last[2]];
}

/** The reticle sweeps to three places in turn, and each line it hits flashes. */
const grep: ToolDef = {
  arm: 250,
  home: 'nearest',
  draw(p, t) {
    const hitTone = (from: number, rest: Tone): Tone => (t < from || t >= 1750 ? rest : t >= 1670 ? 'o' : '#');
    p.h(1, 9, 2, '+');
    p.h(11, 13, 2, hitTone(1250, '+'));
    p.h(1, 5, 5, hitTone(400, 'o'));
    p.h(1, 4, 8, '+');
    p.h(1, 5, 11, hitTone(820, 'o'));
    const [cx, cy] = along(GREP_PATH, t);
    // A cell of clear space round the reticle, so it never runs into the lines under it.
    for (let dy = -3; dy <= 3; dy++) {
      for (let dx = -3; dx <= 3; dx++) {
        if (Math.abs(dx) + Math.abs(dy) > 3) continue;
        const x = cx + dx;
        const y = cy + dy;
        const matched = (y === 5 && x <= 5 && t >= 400) || (y === 11 && x <= 5 && t >= 820);
        if (!matched && x >= -1 && x <= 15 && y >= -1 && y <= 15) p.set(x, y, null);
      }
    }
    p.toned(RETICLE, cx, cy);
    for (const [from, x, y] of [[400, 4, 5], [820, 4, 11], [1240, 11, 3]] as const) {
      if (within(t, from, from + 160)) p.cells([[-3, -3], [3, -3], [-3, 3], [3, 3]], t < from + 90 ? '#' : '+', x, y);
    }
  },
};

const STAR: Toned[] = (
  [[7, 0, 'o'], [7, 1], [7, 2], [7, 3], [7, 4], [7, 5], [7, 6, 'o'], [4, 1, 'o'], [5, 2], [6, 3], [8, 3], [9, 4], [10, 5, 'o'], [10, 1, 'o'], [9, 2], [5, 4], [4, 5, 'o']] as [number, number, Tone?][]
).map(([x, y, tone]): Toned => [x, y, tone ?? '#']);
const FILE = sprite(['ooo.', 'o.oo', 'o..o', 'o..o', 'oooo']);

/** The wildcard draws its arms in and opens them, then reaches for three files in turn and fills each it finds. */
const glob: ToolDef = {
  arm: 560,
  home: 'forward',
  draw(p, t) {
    let reach = 3;
    if (within(t, 100, 180) || within(t, 260, 340)) reach = 2;
    else if (within(t, 180, 260)) reach = 1;
    for (const [x, y, tone] of STAR) {
      const d = Math.max(Math.abs(x - 7), Math.abs(y - 3));
      if (d > reach) continue;
      const tip = d === 3;
      p.set(x, y, tip && within(t, 1260, 1340) ? '+' : tip && within(t, 1340, 1420) ? '#' : tone);
    }
    [0, 5, 10].forEach((fx, i) => {
      p.toned(FILE, fx, 9);
      const s = 420 + i * 280;
      if (within(t, s, s + 120)) {
        const u = (Math.floor((t - s) / 40) + 1) / 3;
        p.set(lerpInt(7, fx + 2, u), lerpInt(6, 8, u), '#');
      }
      const emptyAt = 1420 + i * 90;
      if (t >= s + 120 && t < emptyAt + 120) {
        const rows = Math.min(2, Math.floor((t - s - 120) / 55) + 1);
        const tone: Tone = t < emptyAt ? '#' : t < emptyAt + 60 ? 'o' : '+';
        for (let k = 0; k < rows; k++) p.h(fx + 1, fx + 2, 12 - k, tone);
      }
    });
  },
};

const SEAL = sprite([
  '...............',
  '...#########...',
  '..#.........#..',
  '.#...........#.',
  '.#...........#.',
  '.#...........#.',
  '.#...........#.',
  '.#...........#.',
  '.#...........#.',
  '.#...........#.',
  '.#...........#.',
  '.#...........#.',
  '.#...........#.',
  '..#.........#..',
  '...#########...',
]);
const TICK: XY[] = [[4, 7], [5, 8], [6, 9], [7, 8], [8, 7], [9, 6], [10, 5]];

/** The seal lifts and presses down, the tick is drawn stroke by stroke, and the seal's corners light. */
const check: ToolDef = {
  arm: 300,
  home: 'forward',
  draw(p, t) {
    const dy = within(t, 100, 380) ? -1 : within(t, 380, 460) ? 1 : 0;
    p.toned(SEAL, 0, dy);
    p.cells([[3, 3], [11, 3], [3, 11], [11, 11]], '+', 0, dy);
    let n = 7;
    if (within(t, 100, 160)) n = 5;
    else if (within(t, 160, 220)) n = 2;
    else if (within(t, 220, 540)) n = 0;
    else if (within(t, 540, 1030)) n = Math.min(7, Math.floor((t - 540) / 70) + 1);
    TICK.slice(0, n).forEach(([x, y], k) => {
      p.set(x, y + dy, '#');
      const lagging = within(t, 540, 1030) && k === n - 1;
      if (!lagging) p.set(x, y + 1 + dy, 'o');
    });
    if (within(t, 220, 380)) p.h(4, 10, 14, '+');
    if (within(t, 380, 460)) p.cells([[0, 14], [14, 14], [0, 12], [14, 12]], '+');
    if (within(t, 1030, 1240)) p.cells([[3, 3], [11, 3], [3, 11], [11, 11]], t < 1140 ? '#' : 'o');
  },
};

const TRUNK_UP: XY[][] = [[[7, 10]], [[7, 9]], [[7, 8]], [[7, 7]], [[6, 7], [8, 7]], [[5, 7], [9, 7]], [[4, 7], [10, 7]], [[3, 7], [11, 7]], [[3, 6], [11, 6]], [[3, 5], [11, 5]]];
const NODE_RING = sprite(['###', '#.#', '###']);
const NODE_ROOT = sprite(['###', '#+#', '###']);

function node(p: Pen, cx: number, cy: number, level: number) {
  if (level === 0) {
    p.toned(NODE_RING, cx - 1, cy - 1);
    return;
  }
  p.h(cx - 1, cx + 1, cy - 1, level > 1 ? '+' : '#');
  p.h(cx - 1, cx + 1, cy + 1, level > 1 ? '+' : '#');
  p.h(cx - 1, cx + 1, cy, '#');
  if (level === 1) return;
  p.set(cx, cy - 1, '#');
  p.set(cx, cy + 1, '#');
  p.cells([[0, -2], [-2, 0], [2, 0]], 'o', cx, cy);
  p.cells([[0, -3], [-3, 0], [3, 0]], '+', cx, cy);
}

/** A pulse runs up the trunk and splits, both nodes light in turn, and the result flows back to the root. */
const task: ToolDef = {
  arm: 380,
  home: 'forward',
  draw(p, t) {
    TRUNK_UP.forEach((cells, i) => {
      const upAt = 100 + i * 50;
      const backAt = 1200 + (TRUNK_UP.length - 1 - i) * 36;
      p.cells(cells, t >= upAt && t < backAt ? '#' : 'o');
    });
    const lvl = (from: number) => (t < from ? 0 : t < from + 80 ? 1 : t < 1100 ? 2 : t < 1200 ? 1 : 0);
    node(p, 3, 3, lvl(600));
    node(p, 11, 3, lvl(700));
    p.toned(NODE_ROOT, 6, 11);
    if (within(t, 1540, 1640)) p.set(7, 12, '#');
    if (within(t, 1540, 1600)) p.cells([[5, 12], [9, 12]], 'o');
  },
};

const BROWSER = sprite([
  '...............',
  '.#############.',
  '#.+.+.........#',
  '###############',
  '#.............#',
  '#.............#',
  '#.............#',
  '#.............#',
  '#.............#',
  '#.............#',
  '#.............#',
  '#.............#',
  '#.............#',
  '.#############.',
]);
const ARROW: XY[] = [[7, 5], [7, 6], [7, 7], [7, 8], [7, 9], [4, 7], [5, 8], [6, 9], [7, 10], [8, 9], [9, 8], [10, 7]];

/** The arrow pulls the page down, the line it lands on lights from its middle, and the next part comes in. */
const web: ToolDef = {
  arm: 180,
  home: 'forward',
  draw(p, t) {
    p.toned(BROWSER);
    let dy = 0;
    if (within(t, 150, 420)) dy = steps(t, 150, 420, 7);
    else if (within(t, 420, 560)) dy = 20;
    else if (within(t, 560, 1000)) dy = -7 + Math.round(7 * ease.outCubic(span(t, 560, 960)));
    else if (within(t, 1000, 1080)) dy = 1;
    // The page shows rows 4 to 11: the arrow is hidden under the address bar and the line it lands on.
    for (const [x, y] of ARROW) if (y + dy >= 4 && y + dy <= 11) p.set(x, y + dy, '#');
    for (let x = 4; x <= 10; x++) {
      const r = Math.abs(x - 7);
      p.set(x, 12, t >= 420 + r * 35 && t < 1160 + (3 - r) * 80 ? '#' : 'o');
    }
  },
};

const GLOBE = sprite([
  '...............',
  '.....#####.....',
  '...##.....##...',
  '..#.........#..',
  '..#.........#..',
  '.#...........#.',
  '.#...........#.',
  '.#...........#.',
  '.#...........#.',
  '.#...........#.',
  '..#.........#..',
  '..#.........#..',
  '...##.....##...',
  '.....#####.....',
]);
const HALF: Readonly<Record<number, number>> = { 2: 3, 3: 4, 4: 4, 5: 5.4, 6: 5.6, 7: 5.7, 8: 5.6, 9: 5.4, 10: 4, 11: 4, 12: 3 };

/** Meridians sweep across the globe, and a hit lights as a spark. */
const websearch: ToolDef = {
  arm: 330,
  home: 'forward',
  draw(p, t) {
    p.toned(GLOBE);
    p.h(2, 12, 7, 'o');
    const turn = t >= 1100 ? 0 : (120 * ease.inOutCubic(span(t, 100, 1100))) % 60;
    for (const base of [-90, -30, 30]) {
      const a = base + turn;
      if (Math.abs(a) >= 78) continue;
      for (let y = 2; y <= 12; y++) p.set(Math.round(7 + Math.sin((a * Math.PI) / 180) * HALF[y]), y, 'o');
    }
    const lvl = within(t, 1100, 1180) ? 1 : within(t, 1180, 1380) ? 3 : within(t, 1380, 1480) ? 2 : within(t, 1480, 1560) ? 1 : 0;
    if (lvl) {
      p.erase(9, 2, 13, 6);
      p.set(11, 4, '#');
      if (lvl >= 2) p.cells([[10, 4], [12, 4], [11, 3], [11, 5]], '#');
      if (lvl === 3) p.cells([[9, 4], [13, 4], [11, 2], [11, 6]], '+');
    }
  },
};

/** The viewfinder's corners close in to focus, the shutter shuts with a flash, opens, and focus is checked again. */
const shot: ToolDef = {
  arm: 440,
  home: 'nearest',
  draw(p, t) {
    let k = 0;
    if (within(t, 100, 540)) k = 1;
    else if (within(t, 540, 640)) k = 2;
    else if (within(t, 640, 800)) k = 1;
    else if (within(t, 1040, 1180)) k = 1;
    const a = 1 + k;
    const z = 13 - k;
    p.h(a, a + 3, a, '#');
    p.v(a, a, a + 3, '#');
    p.h(z - 3, z, a, '#');
    p.v(z, a, a + 3, '#');
    p.h(a, a + 3, z, '#');
    p.v(a, z - 3, z, '#');
    p.h(z - 3, z, z, '#');
    p.v(z, z - 3, z, '#');
    p.cells([[6, 4], [7, 4], [8, 4], [5, 5], [9, 5], [4, 6], [4, 7], [4, 8], [10, 6], [10, 7], [10, 8], [5, 9], [9, 9], [6, 10], [7, 10], [8, 10]], 'o');
    const lens: XY[] = [[7, 6], [6, 7], [7, 7], [8, 7], [7, 8]];
    const outer: XY[] = [[6, 5], [7, 5], [8, 5], [5, 6], [6, 6], [8, 6], [9, 6], [5, 7], [9, 7], [5, 8], [6, 8], [8, 8], [9, 8], [6, 9], [7, 9], [8, 9]];
    p.cells(lens, '#');
    if (within(t, 420, 480)) p.cells(outer, '+');
    else if (within(t, 480, 540)) p.cells(outer, 'o');
    else if (within(t, 540, 640)) p.cells(outer, '#');
    else if (within(t, 640, 720)) p.cells(outer, 'o');
    else if (within(t, 720, 800)) p.cells(outer, '+');
    if (within(t, 540, 720)) p.cells([[7, 1], [7, 2], [7, 12], [7, 13], [1, 7], [2, 7], [12, 7], [13, 7]], t < 640 ? '#' : '+');
  },
};

const BRUSH = sprite(['###', '#+#', '#+#', '#+#'], 6, 0).concat(sprite(['#######', 'ooooooo', '#o#o#o#', '#.#.#.#'], 4, 4));

/** The brush sweeps three strokes, in the faint tone, the body tone and the core, and goes back to its place. */
const draw: ToolDef = {
  arm: 360,
  home: 'forward',
  draw(p, t) {
    const strokes: [number, Tone, number, number][] = [[10, '+', 6, 240], [12, 'o', 9, 620], [14, '#', 13, 1000]];
    strokes.forEach(([y, tone, restEnd, at]) => {
      if (t < 100) p.h(1, restEnd, y, tone);
      else if (t < 180) p.h(1, restEnd, y, '+');
      else if (t >= at && t < 1480) p.h(1, Math.min(13, 4 + steps(t, at, at + 300, 9)), y, tone);
      else if (t >= 1480) p.h(1, Math.round(13 - (13 - restEnd) * ease.outCubic(span(t, 1480, 1700))), y, tone);
    });
    let dx = 0;
    let dy = 0;
    if (within(t, 100, 170)) [dx, dy] = [-2, 1];
    else if (within(t, 170, 240)) [dx, dy] = [-4, 2];
    else if (within(t, 240, 560)) [dx, dy] = [-4 + steps(t, 240, 540, 8), 2];
    else if (within(t, 560, 620)) [dx, dy] = [-2, 3];
    else if (within(t, 620, 940)) [dx, dy] = [-4 + steps(t, 620, 920, 8), 4];
    else if (within(t, 940, 1000)) [dx, dy] = [-2, 5];
    else if (within(t, 1000, 1320)) [dx, dy] = [-4 + steps(t, 1000, 1300, 8), 6];
    else if (within(t, 1320, 1480)) {
      const u = ease.inOutCubic(span(t, 1320, 1470));
      [dx, dy] = [lerpInt(4, 0, u), lerpInt(6, 0, u)];
    }
    p.toned(BRUSH, dx, dy);
  },
};

const SAND_TOP: XY[] = [[7, 3], [6, 3], [8, 3], [5, 3], [9, 3], [4, 3], [10, 3], [7, 4], [6, 4], [8, 4], [5, 4], [9, 4], [6, 5], [7, 5], [8, 5], [7, 6]];
const SAND_BOTTOM: XY[] = [[7, 12], [6, 12], [8, 12], [5, 12], [9, 12], [4, 12], [10, 12], [7, 11], [6, 11], [8, 11], [5, 11], [9, 11], [4, 11], [10, 11], [7, 10], [6, 10]];
const GLASS_WALL: Readonly<Record<number, number>> = { 2: 3, 3: 3, 4: 4, 5: 5, 6: 6, 7: 6, 8: 6, 9: 5, 10: 4, 11: 3, 12: 3 };

function hourglass(p: Pen) {
  p.h(2, 12, 1, '#');
  p.h(2, 12, 13, '#');
  for (const [y, x] of Object.entries(GLASS_WALL)) {
    p.set(x, +y, '#');
    p.set(14 - x, +y, '#');
  }
}

/** Grains fall one by one, the top sinking and the bottom heaping, and the emptied glass is turned over. */
const job: ToolDef = {
  arm: 500,
  home: 'forwardOnly',
  draw(p, t) {
    if (within(t, 1420, 1480) || within(t, 1540, 1600)) {
      p.h(2, 12, 4, '#');
      p.h(2, 12, 10, '#');
      p.cells([[4, 5], [10, 5], [6, 6], [8, 6], [6, 7], [8, 7], [6, 8], [8, 8], [4, 9], [10, 9]], '#');
      p.h(5, 9, 5, 'o');
      p.h(5, 9, 9, 'o');
      if (t >= 1540) p.h(6, 8, 5, null);
      return;
    }
    if (within(t, 1480, 1540)) {
      p.h(2, 12, 6, '#');
      p.h(4, 10, 7, 'o');
      p.h(2, 12, 8, '#');
      return;
    }
    hourglass(p);
    if (t >= 1600 && t < 1670) {
      // The moment after the turn: the full half on top, the last sand still hanging under the neck.
      p.h(4, 10, 2, 'o');
      p.h(4, 10, 3, 'o');
      p.cells([[6, 4], [7, 4]], 'o');
      p.set(7, 8, 'o');
      p.h(6, 8, 9, 'o');
      p.cells([[6, 10], [7, 10]], 'o');
      return;
    }
    if (t >= 1670 && t < 1740) {
      p.h(6, 8, 2, 'o');
      p.h(4, 10, 3, 'o');
      p.h(5, 9, 4, 'o');
      p.set(7, 5, 'o');
      p.set(7, 10, 'o');
      p.h(6, 8, 11, 'o');
      p.h(6, 7, 12, 'o');
      return;
    }
    const poured = t >= 1740 ? 0 : steps(t, 100, 1300, 10);
    p.cells(SAND_TOP.slice(poured), 'o');
    p.cells(SAND_BOTTOM.slice(0, 6 + poured), 'o');
    if (within(t, 100, 1300)) {
      const u = ((t - 100) % 120) / 120;
      const floor = poured + 6 < 7 ? 11 : poured + 6 < 14 ? 10 : 9;
      p.set(7, Math.min(floor, 7 + Math.floor(u * (floor - 6))), '#');
    }
  },
};

const UNDO = sprite(['....#..........', '...##..........', '..########.....', '...##.....##...', '....#......#...', '..........##...', '......####.....']);

/** The pointer unlocks and goes to where things are now, winds back a detent at a time, and locks. */
const checkpoint: ToolDef = {
  arm: 410,
  home: 'forward',
  draw(p, t) {
    const detents: [number, number][] = [[480, 10], [700, 7], [920, 4]];
    let jolt = 0;
    for (const [at] of detents) if (within(t, at, at + 90)) jolt = -1;
    p.toned(UNDO, jolt, 0);
    p.h(1, 13, 12, 'o');
    for (const x of [1, 4, 7, 10, 13]) {
      const hit = detents.find(([, dx]) => dx === x);
      p.set(x, 13, hit && t >= hit[0] && t < 1480 + (13 - x) * 20 ? '#' : '+');
    }
    let mx = 4;
    let my = 0;
    if (within(t, 120, 200)) my = -1;
    else if (within(t, 200, 290)) [mx, my] = [7, -1];
    else if (within(t, 290, 380)) [mx, my] = [10, -1];
    else if (within(t, 380, 480)) mx = 13;
    else if (within(t, 480, 700)) mx = 10;
    else if (within(t, 700, 920)) mx = 7;
    else if (within(t, 1060, 1180)) my = 1;
    p.h(mx - 1, mx + 1, 9 + my, '#');
    p.h(mx - 1, mx + 1, 10 + my, '#');
    p.set(mx, 11 + my, '#');
    if (within(t, 1060, 1300)) p.cells([[mx - 3, 10], [mx + 3, 10]], t < 1180 ? '#' : '+');
  },
};

const BUBBLE = sprite([
  '...............',
  '..###########..',
  '.#...........#.',
  '.#...........#.',
  '.#...........#.',
  '.#...........#.',
  '.#...........#.',
  '.#...........#.',
  '.#...........#.',
  '.#...........#.',
  '.#...........#.',
  '..###########..',
  '...##..........',
  '...#...........',
]);
const QUESTION: XY[] = [[5, 4], [6, 3], [7, 3], [8, 3], [9, 4], [9, 5], [8, 6], [7, 7]];

/** The question's dot knocks twice, the mark is written again, and a hint opens at its dot. */
const ask: ToolDef = {
  arm: 200,
  home: 'nearest',
  draw(p, t) {
    p.toned(BUBBLE);
    const knock = within(t, 120, 200) || within(t, 300, 380);
    if (knock) {
      p.cells([[3, 12], [4, 12], [3, 13]], null);
      p.cells([[3, 12], [4, 12], [2, 13]], '#');
    }
    let n = QUESTION.length;
    if (within(t, 480, 540)) n = 3;
    else if (within(t, 540, 600)) n = 0;
    else if (within(t, 600, 960)) n = Math.min(QUESTION.length, Math.floor((t - 600) / 45) + 1);
    p.cells(QUESTION.slice(0, n), '#');
    p.set(7, knock ? 10 : 9, '#');
    if (within(t, 960, 1160)) p.cells([[6, 9], [8, 9], [7, 8], [7, 10]], t < 1080 ? 'o' : '+');
  },
};

/** The plug draws back and goes into the socket, the contacts spark, and data cells run along the line. */
const mcp: ToolDef = {
  arm: 270,
  home: 'nearest',
  draw(p, t) {
    let dx = 0;
    if (within(t, 120, 180)) dx = -1;
    else if (within(t, 180, 360)) dx = -2;
    else if (within(t, 360, 420)) dx = -1;
    else if (within(t, 420, 460)) dx = 1;
    else if (within(t, 460, 1300)) dx = 2;
    else if (within(t, 1300, 1380)) dx = 1;
    p.h(0, 2 + dx, 7, 'o');
    p.h(3 + dx, 6 + dx, 4, '#');
    p.h(3 + dx, 6 + dx, 10, '#');
    p.v(3 + dx, 4, 10, '#');
    p.v(6 + dx, 4, 10, '#');
    for (let y = 5; y <= 9; y++) p.h(4 + dx, 5 + dx, y, '+');
    // The socket: its left wall open in two places for the pins.
    p.h(10, 13, 3, '#');
    p.h(10, 13, 11, '#');
    p.v(13, 3, 11, '#');
    p.v(10, 3, 11, '#');
    p.set(10, 5, null);
    p.set(10, 9, null);
    for (let y = 4; y <= 10; y++) p.h(11, 12, y, '+');
    p.set(14, 7, 'o');
    p.cells([[7, 5], [8, 5], [7, 9], [8, 9]], '#', dx, 0);
    if (within(t, 520, 760)) {
      p.set(9, 7, '#');
      if (within(t, 580, 700)) {
        p.cells([[9, 6], [9, 8]], 'o');
        p.cells([[9, 2], [9, 12]], '#');
        p.cells([[8, 1], [10, 1], [8, 13], [10, 13]], 'o');
        p.cells([[9, 0], [9, 14]], '+');
      }
    }
    if (within(t, 760, 1300)) {
      const head = Math.floor((t - 760) / 28);
      for (const x of [head, head - 7]) if (x >= 0 && x <= 14) p.set(x, 7, '#');
    }
  },
};

// ---- The eight drawn here in the same grammar -----------------------------------------------------------------------

const PLUS_MARK: XY[] = [[4, 9], [5, 9], [6, 9], [5, 8], [5, 10]];

/**
 * A patch: the page with a removal and an addition. The two hunks step a cell apart, the added line is written again
 * cell by cell, they step back into line, and the seam between each mark and its line locks.
 */
const patch: ToolDef = {
  arm: 600,
  home: 'forward',
  draw(p, t) {
    p.toned(PAGE);
    p.h(4, 7, 4, '+');
    p.h(4, 10, 12, '+');
    const mdx = within(t, 220, 930) ? 1 : 0;
    const pdx = within(t, 290, 1000) ? -1 : 0;
    // The removal: its mark, and the old line, faint while the patch is at work.
    p.h(4 + mdx, 6 + mdx, 6, '#');
    p.h(8 + mdx, 10 + mdx, 6, t < 120 || t >= 1250 ? 'o' : '+');
    // The addition: its plus, and the new line written again.
    p.cells(PLUS_MARK, '#', pdx, 0);
    if (t < 120 || t >= 860) p.h(8 + pdx, 10 + pdx, 9, 'o');
    else if (t < 380) p.h(8 + pdx, 10 + pdx, 9, '+');
    else {
      const n = Math.min(3, Math.floor((t - 380) / 120) + 1);
      for (let k = 0; k < n; k++) p.set(8 + pdx + k, 9, k === n - 1 ? '#' : 'o');
    }
    if (within(t, 1000, 1160)) p.cells([[7, 6], [7, 9]], t < 1080 ? '#' : 'o');
  },
};

const TODO_ROWS = [1, 6, 11] as const;

/** A checklist: its boxes clear from the bottom up, then tick down one by one, each line written as it is ticked. */
const todo: ToolDef = {
  arm: 760,
  home: 'forward',
  draw(p, t) {
    TODO_ROWS.forEach((y, k) => {
      const clearAt = 120 + (2 - k) * 60;
      const tickAt = 360 + k * 300;
      const writeAt = tickAt + 60;
      const checked = t < clearAt || t >= writeAt;
      const ring: Tone = checked ? '#' : t >= tickAt ? 'o' : '+';
      p.h(1, 3, y, ring);
      p.h(1, 3, y + 2, ring);
      p.set(1, y + 1, ring);
      p.set(3, y + 1, ring);
      if (checked) p.set(2, y + 1, '#');
      if (t < clearAt || t >= writeAt + 8 * 22) p.h(6, 13, y + 1, 'o');
      else if (t < writeAt) p.h(6, 13, y + 1, '+');
      else {
        const n = Math.min(8, Math.floor((t - writeAt) / 22) + 1);
        for (let x = 6; x <= 13; x++) p.set(x, y + 1, x - 6 < n - 1 ? 'o' : x - 6 === n - 1 ? '#' : '+');
      }
    });
  },
};

const RING_OUTER: XY[] = GLOBE.map(([x, y]): XY => [x, y]);
const RING_INNER: XY[] = [[6, 4], [7, 4], [8, 4], [5, 5], [9, 5], [4, 6], [10, 6], [4, 7], [10, 7], [4, 8], [10, 8], [5, 9], [9, 9], [6, 10], [7, 10], [8, 10]];
const SMALL_TICK: XY[] = [[5, 7], [6, 8], [7, 7], [8, 6]];

/**
 * What the work is done by: a target. Its centre lifts, two ticks step in one after the other, each locking the ring
 * as it lands, a crisp point lights at the corner, and the centre comes back.
 */
const goal: ToolDef = {
  arm: 470,
  home: 'forward',
  draw(p, t) {
    const lock = within(t, 470, 560) || within(t, 910, 1000);
    p.cells(RING_OUTER, lock ? '#' : 'o');
    p.cells(RING_INNER, '#');
    const dot: Tone | null = t < 120 || t >= 1500 ? '#' : t < 200 ? 'o' : t < 260 ? '+' : t < 1380 ? null : t < 1440 ? '+' : 'o';
    if (dot) p.set(7, 7, dot);
    if (within(t, 260, 700)) {
      const dx = t < 330 ? -5 : t < 400 ? -3 : t < 470 ? -1 : 0;
      p.cells(SMALL_TICK, t < 620 ? '#' : t < 660 ? 'o' : '+', dx, 0);
    }
    if (within(t, 700, 1380)) {
      const dx = t < 770 ? 5 : t < 840 ? 3 : t < 910 ? 1 : 0;
      p.cells(SMALL_TICK, t < 1200 ? '#' : t < 1290 ? 'o' : '+', dx, 0);
    }
    if (within(t, 1060, 1200)) {
      p.set(13, 1, '#');
      if (t < 1130) p.cells([[12, 1], [14, 1], [13, 0], [13, 2]], 'o');
    }
  },
};

type Bearing = readonly [dx: number, dy: number];
const NE: Bearing = [1, -1];
const BEARINGS: readonly (readonly [at: number, b: Bearing])[] = [[0, NE], [120, [0, -1]], [250, [-1, -1]], [380, [0, -1]], [510, NE], [640, [1, 0]], [770, NE]];

/** A compass: the needle unlocks, swings from bearing to bearing a step at a time, and locks north-east. */
const plan: ToolDef = {
  arm: 640,
  home: 'nearest',
  draw(p, t) {
    p.cells(RING_OUTER, 'o');
    const lock = within(t, 900, 1040);
    if (lock) p.cells([[10, 2], [11, 2], [12, 3]], '#');
    p.set(7, 2, '#');
    p.cells([[7, 12], [2, 7], [12, 7]], '+');
    let b = NE;
    for (const [at, bearing] of BEARINGS) if (t >= at) b = bearing;
    const [dx, dy] = b;
    for (let k = 1; k <= 3; k++) p.set(7 + k * dx, 7 + k * dy, '#');
    for (let k = 1; k <= 2; k++) p.set(7 - k * dx, 7 - k * dy, '+');
    p.set(7, 7, within(t, 120, 900) ? 'o' : '#');
    if (lock) p.set(11, 3, t < 970 ? '#' : 'o');
  },
};

const CARD = sprite([
  '...............',
  '.#############.',
  '.#...........#.',
  '.#...........#.',
  '.#...........#.',
  '.#...........#.',
  '.#...........#.',
  '.#...........#.',
  '.#...........#.',
  '.#.......ooo#..',
  '.#.......o.#...',
  '.#.......o#....',
  '.#.......#.....',
  '.#########.....',
]);
const EAR: XY[] = [[9, 9], [10, 9], [11, 9], [9, 10], [9, 11]];

function jot(p: Pen, t: number, y: number, x0: number, x1: number, from: number) {
  const n = Math.min(x1 - x0 + 1, Math.floor((t - from) / 45) + 1);
  for (let k = 0; k < n; k++) p.set(x0 + k, y, k === n - 1 ? '#' : 'o');
  if (n <= x1 - x0) p.set(x0 + n - 1, y - 1, '+');
}

/** A memo card with its corner turned: its two lines lift, are jotted across again one after the other, and the corner folds. */
const note: ToolDef = {
  arm: 500,
  home: 'forward',
  draw(p, t) {
    p.toned(CARD);
    p.h(3, 7, 10, '+');
    const lines: [y: number, x1: number, from: number][] = [[4, 11, 280], [7, 10, 720]];
    for (const [y, x1, from] of lines) {
      const done = from + (x1 - 2) * 45;
      if (t < 120 || t >= done) p.h(3, x1, y, 'o');
      else if (t < 200) p.h(3, x1, y, '+');
      else if (t >= from) jot(p, t, y, 3, x1, from);
    }
    if (within(t, 1120, 1220)) p.cells(EAR, '#');
    else if (within(t, 1220, 1320)) p.set(10, 10, '+');
  },
};

/** The envelope's flap from its two top corners to `apex` rows below them: above the top while it stands open. */
function flap(p: Pen, apex: number) {
  for (let x = 2; x <= 12; x++) {
    const u = (x <= 7 ? x - 1 : 13 - x) / 6;
    p.set(x, Math.round(3 + apex * u), 'o');
  }
}

/** Where the flap's point is over time: shut, opening a step at a time, open, and folding shut again. */
const FLAP: readonly (readonly [at: number, apex: number])[] = [[0, 6], [200, 4], [260, 2], [320, 0], [380, -2], [760, 0], [820, 2], [880, 4], [940, 6]];

/** An envelope: the seal lifts, the flap opens, the letter is in, the flap folds shut a step at a time and is sealed. */
const mail: ToolDef = {
  arm: 600,
  home: 'forward',
  draw(p, t) {
    let apex = 6;
    for (const [at, a] of FLAP) if (t >= at) apex = a;
    if (within(t, 440, 820)) p.h(4, 10, 6, '+');
    if (within(t, 540, 820)) p.h(4, 8, 8, '+');
    flap(p, apex);
    p.h(1, 13, 3, '#');
    p.h(1, 13, 12, '#');
    p.v(1, 3, 12, '#');
    p.v(13, 3, 12, '#');
    if (t < 120 || t >= 1200) p.cells([[6, 10], [8, 10]], 'o');
    if (t < 120 || t >= 1200) p.set(7, 10, '#');
    else if (within(t, 120, 200) || within(t, 1000, 1060)) p.set(7, 10, '+');
    else if (within(t, 1060, 1120)) {
      p.set(7, 10, 'o');
      p.cells([[6, 10], [8, 10]], '+');
    } else if (within(t, 1120, 1200)) {
      p.cells([[6, 10], [7, 10], [8, 10]], '#');
      p.set(7, 11, 'o');
    }
  },
};

const BINOCULARS = sprite([
  '...............',
  '...............',
  '..###.....###..',
  '..#.#.....#.#..',
  '.##.##...##.##.',
  '.#...#...#...#.',
  '.#...#####...#.',
  '.#...#...#...#.',
  '.#...#####...#.',
  '.#...#...#...#.',
  '.#...#...#...#.',
  '.#...#...#...#.',
  '.#####...#####.',
]);

/** Binoculars: they look to the left and focus, then to the right and focus, and come back to the middle. */
const look: ToolDef = {
  arm: 300,
  home: 'nearest',
  draw(p, t) {
    const dx = within(t, 120, 560) ? -1 : within(t, 640, 1180) ? 1 : 0;
    const focus = within(t, 200, 380) || within(t, 720, 900);
    const easing = within(t, 380, 440) || within(t, 900, 960);
    p.toned(BINOCULARS, dx, 0);
    if (focus) {
      p.h(2 + dx, 4 + dx, 1, '#');
      p.h(10 + dx, 12 + dx, 1, '#');
    }
    for (const lx of [2, 10]) {
      for (let y = 9; y <= 11; y++) p.h(lx + dx, lx + 2 + dx, y, focus ? 'o' : '+');
      p.set(lx + 1 + dx, 10, focus || easing ? '#' : 'o');
    }
    p.set(7 + dx, 7, focus ? '#' : '+');
  },
};

const SLOTS: readonly XY[] = [[3, 3], [9, 3], [9, 9], [3, 9]];
/** Each move takes the tile at one slot to the empty one beside it, round the square, so after four it is as it was. */
const MOVES: readonly (readonly [from: number, to: number])[] = [[2, 3], [1, 2], [0, 1], [3, 0]];

function tile(p: Pen, x: number, y: number, tone: Tone) {
  for (let k = 0; k < 3; k++) p.h(x, x + 2, y + k, tone);
}

/** A module: three tiles in a frame of four slots slide round it one at a time, two cells a step. */
const other: ToolDef = {
  arm: 330,
  home: 'forward',
  draw(p, t) {
    p.h(1, 13, 1, '#');
    p.h(1, 13, 13, '#');
    p.v(1, 1, 13, '#');
    p.v(13, 1, 13, '#');
    const filled = [true, true, true, false];
    MOVES.forEach(([from, to], i) => {
      const s = 180 + i * 300;
      if (t < s) return;
      filled[from] = false;
      if (t < s + 210) {
        const k = t < s + 70 ? 1 : t < s + 140 ? 2 : 3;
        const [x0, y0] = SLOTS[from];
        const [x1, y1] = SLOTS[to];
        tile(p, x0 + ((x1 - x0) / 3) * k, y0 + ((y1 - y0) / 3) * k, '#');
      } else if (t < s + 260) tile(p, SLOTS[to][0], SLOTS[to][1], '#');
      else filled[to] = true;
    });
    filled.forEach((on, i) => on && tile(p, SLOTS[i][0], SLOTS[i][1], 'o'));
  },
};

const DEFS: Record<MotionKind, ToolDef> = {
  read, write, edit, shell, grep, glob, check, task, web, websearch, shot, draw, job, checkpoint, ask, mcp,
  patch, todo, goal, plan, note, mail, look, other,
};

/** Every kind with a pixel motion: the sixteen of the studio first, then the eight drawn here. */
export const PIXEL_KINDS: readonly MotionKind[] = Object.freeze(Object.keys(DEFS) as MotionKind[]);

// ---- Frames and the way home ----------------------------------------------------------------------------------------

export const sameFrame = (a: Grid, b: Grid) => {
  if (a === b) return true;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
};
/** How many cells differ between two frames. */
export const difference = (a: Grid, b: Grid) => {
  let n = 0;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) n++;
  return n;
};

/** The sample step of the odometer the way home is paced by. */
export const TRAVEL_STEP = 15;

export interface PixelMotion extends Motion<Grid> {
  kind: MotionKind;
  home: Home;
  /** Cells drawn past the stage over the loop, sampled every 5 ms from 0 to the beat's end inclusive. */
  spill(): number;
  /** The picture `draw` makes at t, without wrapping t into the loop: for the tests of the loop's ends. */
  drawn(t: number): Grid;
  travelTable(): TravelTable;
}

function createMotion(kind: MotionKind, def: ToolDef): PixelMotion {
  // One frame per loop ms, and one array per distinct picture: equal pictures are the same array, so a painter can
  // tell a change by identity.
  const byMs: (Grid | undefined)[] = new Array(PERIOD);
  const unique = new Map<string, Grid>();
  const drawn = (t: number) => {
    const pen = createPen();
    def.draw(pen, t);
    return pen.grid;
  };
  function frame(t: number): Grid {
    const at = Math.round(mod(t, PERIOD)) % PERIOD;
    let f = byMs[at];
    if (!f) {
      const g = drawn(at);
      const key = String.fromCharCode(...g);
      f = unique.get(key);
      if (!f) {
        f = g;
        unique.set(key, g);
      }
      byMs[at] = f;
    }
    return f;
  }
  const rest = () => frame(0);
  let table: TravelTable | undefined;
  function travelTable(): TravelTable {
    if (!table) {
      const still = rest();
      const odometer = [0];
      const rests = [0];
      let previous = still;
      for (let k = 1; k <= PERIOD / TRAVEL_STEP; k++) {
        const next = frame(k * TRAVEL_STEP);
        odometer.push(odometer[k - 1] + difference(previous, next));
        if (next === still) rests.push(k);
        previous = next;
      }
      table = { odometer, rests, step: TRAVEL_STEP };
    }
    return table;
  }
  function settle(t: number): SettlePlan<Grid> {
    const from = mod(t, PERIOD);
    const start = frame(from);
    if (start === rest()) return { duration: 0, direction: 'rest', frame: rest, loopTimeAt: () => 0 };
    const p = travelPlan({ ...travelTable(), t: from, home: def.home === 'forwardOnly' ? 'forward' : def.home });
    return {
      duration: p.duration,
      direction: p.direction,
      loopTimeAt: p.loopTimeAt,
      frame: (s) => (s >= p.duration ? rest() : s <= 0 ? start : frame(p.loopTimeAt(s))),
    };
  }
  function spill() {
    let n = 0;
    for (let t = 0; t <= PERIOD; t += 5) {
      const pen = createPen();
      def.draw(pen, t);
      n += pen.spill;
    }
    return n;
  }
  return { kind, period: PERIOD, arm: def.arm, home: def.home, frame, rest, settle, spill, drawn, travelTable };
}

const motions = new Map<MotionKind, PixelMotion>();

/** A kind's motion, made the first time it is asked for. A kind it does not know moves as `other`. */
export function pixelMotion(kind: MotionKind): PixelMotion {
  const known: MotionKind = DEFS[kind] ? kind : 'other';
  let m = motions.get(known);
  if (!m) {
    m = createMotion(known, DEFS[known]);
    motions.set(known, m);
  }
  return m;
}

// ---- Status marks and still states ----------------------------------------------------------------------------------

const END = STAGE - 1;

/** The status marks drawn into the stage over a frame. Pure: a new frame, or the same one when there is nothing to lay over it. */
export function composeOverlay(frame: Grid, ov: Overlay): Grid {
  if (ov === NO_OVERLAY || (!ov.clamp && !ov.press && !ov.spark && !ov.mark && !ov.live)) return frame;
  let g: Grid = frame;
  const copy = () => {
    if (g === frame) g = Uint8Array.from(frame);
  };
  const set = (i: number, j: number, v: number) => {
    if (i >= 0 && j >= 0 && i < STAGE && j < STAGE) g[j * STAGE + i] = v;
  };
  if (ov.press) {
    g = new Uint8Array(STAGE * STAGE);
    for (let j = STAGE - 1; j >= 1; j--) for (let i = 0; i < STAGE; i++) g[j * STAGE + i] = frame[(j - 1) * STAGE + i];
  }
  if (ov.clamp) {
    copy();
    const len = ov.clamp === 2 ? 3 : 1;
    for (const [ci, cj, sx, sy] of [[0, 0, 1, 1], [END, 0, -1, 1], [0, END, 1, -1], [END, END, -1, -1]]) {
      for (let k = 0; k < len; k++) {
        set(ci + sx * k, cj, k === 0 ? 3 : 2);
        set(ci, cj + sy * k, k === 0 ? 3 : 2);
      }
    }
  }
  if (ov.spark) {
    copy();
    for (let j = 0; j <= 4; j++) for (let i = 12; i <= END; i++) set(i, j, 0);
    set(14, 2, 3);
    if (ov.spark === 2) {
      for (const [i, j] of [[13, 2], [15, 2], [14, 1], [14, 3]]) set(i, j, 2);
      for (const [i, j] of [[12, 2], [16, 2], [14, 0], [14, 4]]) set(i, j, 1);
    }
  }
  if (ov.mark) {
    copy();
    for (let j = 10; j <= END; j++) for (let i = 10; i <= END; i++) set(i, j, 0);
    const level = ov.mark.level;
    if (ov.mark.kind === 'fail') {
      if (level > 1) {
        for (let k = 0; k < 5; k++) {
          set(12 + k, 12 + k, level === 3 ? 3 : 1);
          set(16 - k, 12 + k, level === 3 ? 3 : 1);
        }
      }
    } else {
      for (let i = 12; i <= END; i++) {
        set(i, 14, level === 3 ? 3 : 1);
        if (level === 3) set(i, 15, 2);
      }
    }
  }
  if (ov.live) {
    copy();
    for (let j = 13; j <= END; j++) for (let i = 13; i <= END; i++) set(i, j, i >= 14 && j >= 14 && i <= 15 && j <= 15 ? 3 : 0);
  }
  return g;
}

/** A step's still states: at rest, waiting for approval, failed, stopped (denied or cancelled), or not started yet. */
export type PixelState = 'rest' | 'waiting' | 'failed' | 'stopped' | 'pending';

/** The overlay each still state lays over its frame: the last picture of the motion that leads to it. */
export const STATE_OVERLAY: Readonly<Record<Exclude<PixelState, 'pending'>, Overlay>> = Object.freeze({
  rest: NO_OVERLAY,
  waiting: overlay({ clamp: 2 }),
  failed: finalOverlay('failed'),
  stopped: finalOverlay('denied'),
});

/** A step not started: a hollow ring in the body tone, the same for every kind. */
const PENDING: Grid = (() => {
  const pen = createPen();
  pen.toned(sprite(['..ooo..', '.o...o.', 'o.....o', 'o.....o', 'o.....o', '.o...o.', '..ooo..'], 4, 4));
  return pen.grid;
})();

export function stateFrame(kind: MotionKind, state: PixelState = 'rest'): Grid {
  if (state === 'pending') return PENDING;
  const m = pixelMotion(kind);
  return composeOverlay(state === 'waiting' ? m.frame(m.arm) : m.rest(), STATE_OVERLAY[state]);
}

// ---- Paths ----------------------------------------------------------------------------------------------------------

export type TonePaths = readonly [faint: string, body: string, core: string];

/** A frame as one path per tone, faintest first: each row's runs of one tone merged into one rectangle, in stage cells. */
export function frameToPaths(grid: Grid): TonePaths {
  const d = ['', '', ''];
  for (let j = 0; j < STAGE; j++) {
    let i = 0;
    while (i < STAGE) {
      const v = grid[j * STAGE + i];
      if (!v) {
        i++;
        continue;
      }
      let w = 1;
      while (i + w < STAGE && grid[j * STAGE + i + w] === v) w++;
      d[v - 1] += `M${i} ${j}h${w}v1h-${w}z`;
      i += w;
    }
  }
  return [d[0], d[1], d[2]];
}

const pathsOf = new WeakMap<Grid, TonePaths>();
/** A frame's paths, made once per distinct picture. */
export function pathsFor(grid: Grid): TonePaths {
  let d = pathsOf.get(grid);
  if (!d) {
    d = frameToPaths(grid);
    pathsOf.set(grid, d);
  }
  return d;
}

const stillPaths = new Map<string, TonePaths>();
/** A still state's paths, made once per kind and state. */
export function statePaths(kind: MotionKind, state: PixelState = 'rest'): TonePaths {
  const key = state === 'pending' ? state : `${kind}:${state}`;
  let d = stillPaths.get(key);
  if (!d) {
    d = frameToPaths(stateFrame(kind, state));
    stillPaths.set(key, d);
  }
  return d;
}

export const restPaths = (kind: MotionKind) => statePaths(kind, 'rest');

/**
 * How big a pixel icon is drawn so each cell is a whole number of device pixels: at `size` the 16 cells a 16 px icon
 * would give are rounded to whole device pixels, at least one, and the 17-cell stage drawn at that cell.
 */
export function pixelMetrics(size: number, dpr: number): { cell: number; css: number } {
  const cell = Math.max(1, Math.round((size * dpr) / 16));
  return { cell, css: (STAGE * cell) / dpr };
}
