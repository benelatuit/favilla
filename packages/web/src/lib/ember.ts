/**
 * The reasoning-effort control's picture: a bed of coals and its flame, drawn in lamps as the app icon is drawn
 * (@favilla/core/brand/mark), a lamp being the ink at a strength. Each level has a picture placed by hand, 9 lamps
 * across and 10 up, and between two levels the flame burns up row by row, so a drag grows it as far as it has gone
 * instead of a level at a time. The opened control lays the model's levels along a bed of charcoal: the flame burns at
 * the level, the bed behind it glows, the bed ahead of it is cold.
 *
 * Everything is drawn on a canvas in animation frames: a drag moves no element and changes no size, so it lays nothing
 * out, and the text beside the picture changes only by colour and opacity. While the model works the composer's picture
 * burns: its flicker is drawn once into a sheet of frames, which the browser steps through itself (composer.css), so it
 * moves the same way whenever it is shown and costs no script while it does.
 */
import type { Effort } from './types';

/** The levels from cold to hottest; a picture's heat is its place here. */
export const HEAT_ORDER: readonly Effort[] = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];

export const FLAME_W = 9;
export const FLAME_H = 10;
/** A lamp's pitch in CSS pixels in the composer's picture. */
export const PITCH = 2;
/**
 * Frames in the composer's picture, stacked down one canvas: the flame at rest, then its flicker. composer.css steps
 * through them every 125 ms while the model works, a loop of 3 s.
 */
export const SHEET = 24;
/** The first of the flame's two rows of coals. */
const COALS = (FLAME_H - 2) * FLAME_W;
/**
 * Lamps a flicker changes at the least, about as many as medium's flame changes on its own. Off, minimal and low have
 * little or no flame, and their coals, which barely move under a flame, glow on their own until the picture changes as
 * many: every level moves while the model works, the hotter ones more.
 */
const LIVELY = 4;
/** A lamp's pitch in the opened control, which shows the same flame larger. */
export const STRIP_PITCH = 3;
/** One level's width in the opened control, in lamps: 51 px, its middle lamp over the level's mark. */
export const STOP = 17;
const MID = (STOP - 1) / 2;
/**
 * The opened control's field, in lamps: room for sparks, the flame, whose last two rows are the bed of charcoal it
 * burns on, and under the bed a mark for each level.
 */
export const FIELD_H = 17;
const FLAME_TOP = 5;
const BED = FLAME_TOP + FLAME_H - 2;
const MARKS = FIELD_H - 1;
const HIGH = 4;
const XHIGH = 5;
const MAX = 6;

// Strength as the icon's grid writes it: # full, * three quarters, + about half, : under a third, , a fifth, . none.
const STRENGTH: Record<string, number> = { '#': 1, '*': 0.75, '+': 0.55, ':': 0.3, ',': 0.2, '.': 0 };

/**
 * Off is cold ash and each level burns higher and fuller; max throws the app icon's spark cross off its tip. Ultra is the
 * flare past max, seen when max is reached.
 */
const PICTURES: Record<Effort, string[]> = {
  off: ['.........', '.........', '.........', '.........', '.........', '.........', '.........', '.........', '...,:,...', '.,,:,:,,.'],
  minimal: ['.........', '.........', '.........', '.........', '.........', '.........', '.........', '.........', '...,+,...', '.,:+*+:,.'],
  low: ['.........', '.........', '.........', '.........', '.........', '.........', '.........', '....:....', '...:*:...', '.,+*#*+,.'],
  medium: ['.........', '.........', '.........', '.........', '.........', '....:....', '...:+....', '...+*+...', '..:*#*:..', '.:*###*:.'],
  high: ['.........', '.........', '.........', '....:....', '...:+....', '...+*:...', '..:*#+...', '..+##*:..', '.:*##*+..', '.+####*:.'],
  xhigh: ['.........', '....:....', '...:+....', '...+*..:.', '..:*#:.+.', '..+##*:*.', '.:*###*+.', '.+####*+.', ':*#####*:', '+#######+'],
  max: ['......:..', '.....:#:.', '...:..:..', '...+*:...', '..:*#*.:.', '..+##*:+.', '.:*###**.', '.+####*#:', ':*######+', '*#######*'],
  ultra: ['.:....:..', ':#:..:#:.', '.:.:..:..', '...*+..:.', '..+#*..+.', '.:*#*:+*.', '.+###*#*.', '.*####**+', '+######*#', '#########'],
};

export const FRAMES: readonly Float32Array[] = HEAT_ORDER.map((level) => Float32Array.from(PICTURES[level].join(''), (c) => STRENGTH[c]));

/** A level's place from cold to hottest. A level this table does not know is drawn as high. */
export function heatOf(level: Effort): number {
  const i = HEAT_ORDER.indexOf(level);
  return i < 0 ? HEAT_ORDER.indexOf('high') : i;
}

/** What the control is for a model's levels: a picture alone, a switch between off and on, or levels to slide along. */
export type EffortKind = 'fixed' | 'toggle' | 'slider';

export function effortKind(efforts: readonly Effort[]): EffortKind {
  if (efforts.length <= 1) return 'fixed';
  return efforts.length === 2 && efforts[0] === 'off' ? 'toggle' : 'slider';
}

/** The level a model shows for a saved one it does not offer: the closest by heat, the lower on a tie. */
export function fitIndex(efforts: readonly Effort[], level: Effort): number {
  const at = efforts.indexOf(level);
  if (at >= 0 || !efforts.length) return Math.max(0, at);
  const want = heatOf(level);
  let best = 0;
  for (let i = 1; i < efforts.length; i++) if (Math.abs(heatOf(efforts[i]) - want) < Math.abs(heatOf(efforts[best]) - want)) best = i;
  return best;
}

/** The flame at a heat between two levels' pictures: the hotter one burns up from the coals as the heat rises. */
export function flameAt(heat: number, out = new Float32Array(FLAME_W * FLAME_H)): Float32Array {
  const h = Math.min(HEAT_ORDER.length - 1, Math.max(0, heat));
  const k = Math.min(HEAT_ORDER.length - 2, Math.floor(h));
  const t = h - k;
  const a = FRAMES[k];
  const b = FRAMES[k + 1];
  for (let y = 0; y < FLAME_H; y++) {
    // The bottom row starts on the next picture first and the top row last, each taking under half the way.
    const s = Math.min(1, Math.max(0, (t - (0.55 * (FLAME_H - 1 - y)) / (FLAME_H - 1)) / 0.45));
    for (let x = 0; x < FLAME_W; x++) {
      const i = y * FLAME_W + x;
      out[i] = a[i] + (b[i] - a[i]) * s;
    }
  }
  return out;
}

/** A fractional place along a model's levels as heat: between two of its levels, partway from one to the next. */
export function heatAlong(heats: readonly number[], f: number): number {
  if (heats.length < 2) return heats[0] ?? heatOf('high');
  const x = Math.min(heats.length - 1, Math.max(0, f));
  const i = Math.min(heats.length - 2, Math.floor(x));
  return heats[i] + (heats[i + 1] - heats[i]) * (x - i);
}

export interface Spring {
  x: number;
  v: number;
}

/** Under a pointer the flame is on it within a frame and never passes it. */
export const FOLLOW = { omega: 2 * Math.PI * 20, zeta: 1 };
/** Let go, it swings onto the level and a little past it, about a tenth of the way it came, and settles. */
export const SETTLE = { omega: 2 * Math.PI * 4, zeta: 0.6 };

/** Moves a spring toward its target over dt seconds; true once it is at rest there. */
export function stepSpring(s: Spring, target: number, dt: number, omega: number, zeta: number): boolean {
  let left = dt;
  while (left > 1e-9) {
    const h = Math.min(left, 1 / 240);
    s.v += (-omega * omega * (s.x - target) - 2 * zeta * omega * s.v) * h;
    s.x += s.v * h;
    left -= h;
  }
  if (Math.abs(s.x - target) < 1e-3 && Math.abs(s.v) < 1e-2) {
    s.x = target;
    s.v = 0;
    return true;
  }
  return false;
}

export function rng(seed: number): () => number {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return (s >>> 0) / 4294967296;
  };
}

// ── drawing ───────────────────────────────────────────────────────────────

const STEPS = 10;
const painters = new Set<Lamps>();
let watching = false;

/** Every canvas of lamps takes its colour again when the theme or the screen's pixels change. */
function watch() {
  if (watching || typeof MutationObserver === 'undefined') return;
  watching = true;
  const again = (fit: boolean) => requestAnimationFrame(() => painters.forEach((p) => p.refresh(fit)));
  new MutationObserver(() => again(false)).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => again(false));
  const pixels = () => {
    const media = matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
    media.addEventListener('change', () => (again(true), pixels()), { once: true });
  };
  pixels();
}

/**
 * A canvas of lamps in its own CSS colour. A lamp leaves a gap of one device pixel where it is three or more pixels
 * across, as the app icon's grid does; two pixels are the whole lamp. Lamps are drawn by strength, ten strengths, so a
 * frame sets the alpha ten times, not once a lamp, and a frame the same as the last is not drawn.
 */
export class Lamps {
  private ctx: CanvasRenderingContext2D | null;
  private color = '';
  private gap = 0;
  private xs = new Int32Array(0);
  /** Each row's top and bottom, in device pixels. */
  private tops = new Int32Array(0);
  private ends = new Int32Array(0);
  private step: Uint8Array;
  private drawn: Uint8Array;
  private counts = new Int32Array(STEPS + 1);
  private at = new Int32Array(STEPS + 1);
  private start = new Int32Array(STEPS + 1);
  private order: Int32Array;
  private last: Float32Array;

  constructor(
    readonly canvas: HTMLCanvasElement,
    readonly cols: number,
    readonly rows: number,
    readonly pitch: number,
    /** Rows in a frame, for a sheet of frames stacked down the canvas (the composer's picture); the whole otherwise. */
    readonly frame = rows,
  ) {
    canvas.style.width = `${cols * pitch}px`;
    canvas.style.height = `${rows * pitch}px`;
    this.ctx = canvas.getContext('2d');
    const n = cols * rows;
    this.step = new Uint8Array(n);
    this.drawn = new Uint8Array(n).fill(255);
    this.order = new Int32Array(n);
    this.last = new Float32Array(n);
    this.fit();
    painters.add(this);
    watch();
  }

  private fit() {
    const dpr = window.devicePixelRatio || 1;
    const { pitch, frame, rows } = this;
    const px = (n: number) => Math.round(n * pitch * dpr);
    // A sheet's frames start on whole device pixels, each a lone picture with an empty pixel after it, and the canvas
    // is that tall: stepped through by transform it moves whole pixels at any zoom, and where the page puts it between
    // two device pixels, the window's edges blend with the empty pixel and never with the frame beyond.
    const framePx = frame < rows ? px(frame) + 1 : px(frame);
    this.tops = Int32Array.from({ length: rows }, (_, i) => Math.floor(i / frame) * framePx + px(i % frame));
    this.ends = Int32Array.from({ length: rows }, (_, i) => Math.floor(i / frame) * framePx + px((i % frame) + 1));
    this.canvas.width = Math.round(this.cols * pitch * dpr);
    this.canvas.height = Math.ceil(rows / frame) * framePx;
    if (frame < rows) this.canvas.style.height = `${this.canvas.height / dpr}px`;
    this.gap = pitch * dpr >= 3 ? 1 : 0;
    this.xs = Int32Array.from({ length: this.cols + 1 }, (_, i) => Math.round(i * pitch * dpr));
    this.drawn.fill(255);
  }

  /** The theme or the screen changed: the colour is read again and the last frame drawn again. */
  refresh(fit: boolean) {
    if (fit) this.fit();
    this.color = '';
    this.drawn.fill(255);
    this.draw(this.last);
  }

  draw(cells: ArrayLike<number>) {
    const ctx = this.ctx;
    if (!ctx) return;
    const { step, drawn, counts, order } = this;
    const n = this.cols * this.rows;
    let same = true;
    counts.fill(0);
    for (let i = 0; i < n; i++) {
      const v = cells[i];
      const k = v < 0.05 ? 0 : v >= 1 ? STEPS : Math.round(v * STEPS);
      step[i] = k;
      counts[k]++;
      if (k !== drawn[i]) same = false;
    }
    if (cells !== this.last) this.last.set(cells as ArrayLike<number>);
    if (same) return;
    drawn.set(step);
    // Counting sort by strength: where each strength's lamps start in `order`.
    const { at, start } = this;
    for (let k = 1, sum = 0; k <= STEPS; k++) {
      at[k] = start[k] = sum;
      sum += counts[k];
    }
    for (let i = 0; i < n; i++) if (step[i]) order[at[step[i]]++] = i;
    if (!this.color) this.color = getComputedStyle(this.canvas).color;
    ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    ctx.fillStyle = this.color;
    const { xs, tops, ends, gap, cols } = this;
    for (let k = 1; k <= STEPS; k++) {
      if (!counts[k]) continue;
      ctx.globalAlpha = k / STEPS;
      for (let j = start[k], end = start[k] + counts[k]; j < end; j++) {
        const i = order[j];
        const x = i % cols;
        const y = (i - x) / cols;
        ctx.fillRect(xs[x], tops[y], xs[x + 1] - xs[x] - gap, ends[y] - tops[y] - gap);
      }
    }
    ctx.globalAlpha = 1;
  }

  dispose() {
    painters.delete(this);
  }
}

// ── the ember ─────────────────────────────────────────────────────────────

interface Spark {
  x: number;
  y: number;
  vx: number;
  vy: number;
  age: number;
  life: number;
}

export interface EmberOptions {
  /** Whether the system asks for less motion: then only the place and the level change. */
  reduced: () => boolean;
  seed?: number;
}

/**
 * The animated ember behind the control: where the flame is along the model's levels, the spring that moves it, and
 * what it throws off. One requestAnimationFrame loop runs while anything moves; at rest nothing runs, and while the
 * model works the picture burns from its sheet, stepped by the browser, with nothing running here either.
 */
export class Ember {
  private heats: number[] = [heatOf('high')];
  private n = 1;
  /** The flame's place, as a fractional index into the model's levels. */
  readonly pos: Spring = { x: 0, v: 0 };
  private target = 0;
  private mode: 'rest' | 'follow' | 'settle' = 'rest';
  private kick = 0;
  private crossed = 0;
  private sparks: Spark[] = [];
  private small: Spark[] = [];
  private flick = new Float32Array(FLAME_W * FLAME_H);
  private flame = new Float32Array(FLAME_W * FLAME_H);
  /** The composer's picture: its first frame, or burning, the whole sheet. */
  private cells = new Float32Array(FLAME_W * FLAME_H * SHEET);
  /** The picture shows its sheet, stepped through by the browser (data-burning on its canvas). */
  private burning = false;
  private field = new Float32Array(0);
  private cold = new Float32Array(0);
  private glow = new Float32Array(0);
  /** How far each column of the bed has caught, 0 cold to 1 burning: it catches fast and cools slowly. */
  private caught = new Float32Array(0);
  private pic: Lamps | null = null;
  private strip: Lamps | null = null;
  private raf = 0;
  private last = 0;
  private nextFlick = 0;
  private nextGlow = 0;
  private debt = 0;
  private live = false;
  private dirty = true;
  private random: () => number;
  /** The level under the flame changed. */
  onCross: ((index: number) => void) | null = null;

  constructor(private opts: EmberOptions) {
    this.random = rng(opts.seed ?? Math.floor(Math.random() * 2 ** 31));
  }

  /** The level under the flame. */
  get index(): number {
    return this.crossed;
  }

  /** The level the flame is going to, or under a pointer the fractional place it chases. */
  get goal(): number {
    return this.target;
  }

  /** A model's levels, with the flame on one of them at once. */
  ladder(efforts: readonly Effort[], index: number) {
    this.heats = efforts.length ? efforts.map(heatOf) : [heatOf('high')];
    this.n = this.heats.length;
    if (this.strip) this.attachStrip(this.strip.canvas);
    this.jump(index);
  }

  picture(canvas: HTMLCanvasElement | null) {
    this.pic?.dispose();
    this.pic = canvas ? new Lamps(canvas, FLAME_W, FLAME_H * SHEET, PITCH, FLAME_H) : null;
    // A canvas given again (React mounts twice in development) keeps the attribute it had.
    this.burning = !!canvas?.hasAttribute('data-burning');
    this.dirty = true;
    this.paint();
  }

  /** The opened control's field, or null once it closes. */
  stripCanvas(canvas: HTMLCanvasElement | null) {
    if (canvas) this.attachStrip(canvas);
    else {
      this.strip?.dispose();
      this.strip = null;
      this.sparks = [];
      this.glow.fill(0);
    }
    this.dirty = true;
    this.paint();
    this.wake();
  }

  private attachStrip(canvas: HTMLCanvasElement) {
    this.strip?.dispose();
    const cols = this.n * STOP;
    this.strip = new Lamps(canvas, cols, FIELD_H, STRIP_PITCH);
    this.field = new Float32Array(cols * FIELD_H);
    this.glow = new Float32Array(cols * 2);
    // Cold charcoal: a dull, uneven grain, the same each time the control opens.
    const grain = rng(this.n * 7919 + 17);
    this.cold = Float32Array.from({ length: cols * 2 }, (_, i) => (i < cols ? 0.75 : 1) * (grain() < 0.15 ? 0.05 : 0.08 + 0.12 * grain()));
    // Opened, the bed has burned up to the flame.
    const fc = this.flameColumn();
    this.caught = Float32Array.from({ length: cols }, (_, c) => (c < fc - 4 ? 1 : 0));
  }

  /** The flame on a level at once: a change made elsewhere, or a first picture. */
  jump(index: number) {
    const i = this.clampIndex(index);
    this.pos.x = this.target = i;
    this.pos.v = 0;
    this.mode = 'rest';
    this.kick = 0;
    this.crossed = i;
    this.small = [];
    this.dirty = true;
    this.paint();
  }

  /** Chosen with a key, the wheel or a click: the flame springs to the level, flaring as it passes each level up. */
  go(index: number) {
    this.target = this.clampIndex(index);
    this.mode = 'settle';
    this.wake();
  }

  /** Under a pointer: the flame chases this fractional index. */
  follow(f: number) {
    this.target = Math.min(this.n - 1, Math.max(0, f));
    this.mode = 'follow';
    this.wake();
  }

  /** Let go: the flame settles on the level nearest where it was taken, which is returned. */
  release(): number {
    const i = this.clampIndex(Math.round(this.target));
    this.target = i;
    this.mode = 'settle';
    // A flick carries on into the settle, but never so fast that it swings past the next level.
    this.pos.v = Math.max(-4, Math.min(4, this.pos.v));
    this.wake();
    return i;
  }

  /**
   * While the model works the picture burns, and only then. Its sheet is drawn here whatever the motion setting, and
   * composer.css alone decides whether to step through it, so nothing depends on when the setting changed.
   */
  run(on: boolean) {
    this.live = on;
    if (!on) this.flick.fill(0);
    this.dirty = true;
    this.paint();
  }

  destroy() {
    cancelAnimationFrame(this.raf);
    this.raf = 0;
    this.pic?.dispose();
    this.strip?.dispose();
    this.pic = this.strip = null;
  }

  private clampIndex(i: number) {
    return Math.min(this.n - 1, Math.max(0, Math.round(i)));
  }

  private wake() {
    if (!this.raf) this.raf = requestAnimationFrame(this.tick);
  }

  private tick = (now: number) => {
    this.raf = 0;
    const dt = this.last ? Math.min(0.05, (now - this.last) / 1000) : 1 / 60;
    this.last = now;
    const still = this.opts.reduced();
    let moving = false;
    if (this.mode !== 'rest') {
      const was = this.pos.x;
      if (still) {
        this.pos.x = this.target;
        this.pos.v = 0;
      }
      const p = this.mode === 'follow' ? FOLLOW : SETTLE;
      const rest = still || stepSpring(this.pos, this.target, dt, p.omega, p.zeta);
      if (rest && this.mode === 'settle') this.mode = 'rest';
      if (this.pos.x !== was) this.dirty = true;
      moving = this.mode === 'settle' || this.pos.x !== this.target;
    }
    this.cross(still);
    if (!still) this.animate(dt, now);
    else if (this.kick || this.sparks.length || this.small.length) {
      this.kick = 0;
      this.sparks = [];
      this.small = [];
      this.dirty = true;
    }
    this.paint();
    const busy = moving || this.mode === 'follow' || Math.abs(this.kick) > 0.005 || this.sparks.length > 0 || this.small.length > 0 || (!!this.strip && !still);
    if (busy) this.raf = requestAnimationFrame(this.tick);
    else this.last = 0;
  };

  /** The level under the flame changed: going up the flame leaps and throws sparks, going down it ducks. */
  private cross(still: boolean) {
    const at = this.clampIndex(this.pos.x);
    if (at === this.crossed) return;
    const up = at > this.crossed;
    this.crossed = at;
    this.onCross?.(at);
    if (still) return;
    const heat = this.heats[at];
    if (up) {
      this.kick = 0.9;
      this.burst(2 + Math.round(heat / 2));
    } else {
      this.kick = -0.35;
      this.burst(1);
    }
    this.dirty = true;
  }

  private animate(dt: number, now: number) {
    if (Math.abs(this.kick) > 0.005) {
      this.kick *= Math.exp(-dt / 0.08);
      if (Math.abs(this.kick) <= 0.005) this.kick = 0;
      this.dirty = true;
    }
    const flickering = this.live || !!this.strip;
    if (flickering && now >= this.nextFlick) {
      this.nextFlick = now + 110;
      this.flicker();
    }
    if (this.strip && now >= this.nextGlow) {
      this.nextGlow = now + 90;
      for (let i = 0; i < this.glow.length; i++) this.glow[i] = Math.max(-0.16, Math.min(0.16, this.glow[i] + (this.random() - 0.5) * 0.14));
      this.dirty = true;
    }
    if (this.strip) {
      // The bed behind the flame catches as it passes, in a few hundredths of a second; ahead of it, where the flame
      // has drawn back, it dies down over half a second.
      const fc = this.flameColumn();
      const catchUp = 1 - Math.exp(-dt / 0.05);
      const coolDown = 1 - Math.exp(-dt / 0.45);
      const caught = this.caught;
      for (let c = 0; c < caught.length; c++) {
        const want = c < fc - 4 ? 1 : 0;
        const was = caught[c];
        if (was === want) continue;
        const next = was + (want - was) * (want > was ? catchUp : coolDown);
        caught[c] = Math.abs(next - want) < 0.01 ? want : next;
        this.dirty = true;
      }
    }
    // The hotter the level, the more sparks rise while the control is open: most at max.
    if (this.strip) {
      const heat = this.heats[this.crossed];
      this.debt += (heat >= MAX ? 5 : heat >= XHIGH ? 2 : heat >= HIGH ? 0.8 : 0) * dt;
      while (this.debt >= 1) {
        this.debt -= 1;
        this.spawn(this.sparks, true);
      }
    }
    if (this.sparks.length || this.small.length) {
      this.move(this.sparks, dt, 2.5);
      this.move(this.small, dt, 1.2);
      this.dirty = true;
    }
  }

  /** A new flicker for the flame as it stands (`at`, without flicker). */
  private flicker(at: Float32Array = this.flameCells(false)) {
    const r = this.random;
    // A flame lamp changes on about half the flickers. The coals barely move under a flame; with little or none they
    // step more often, until about LIVELY lamps change (const LIVELY).
    let flame = 0;
    let coals = 0;
    for (let i = 0; i < at.length; i++) if (at[i] >= 0.05) i >= COALS ? coals++ : flame++;
    const coal = coals ? Math.min(0.25, Math.max(0.05, (LIVELY - flame / 2) / (2 * coals))) : 0.05;
    for (let i = 0; i < this.flick.length; i++) {
      const p = r();
      // A flame lamp steps a strength up or down, or a faint tip goes out; a coal steps up or down.
      this.flick[i] = i >= COALS ? (p < coal ? -0.2 : p < 2 * coal ? 0.2 : 0) : p < 0.2 ? -0.2 : p < 0.4 ? 0.2 : p > 0.85 ? -1 : 0;
    }
    this.dirty = true;
  }

  private burst(count: number) {
    for (let i = 0; i < count; i++) this.spawn(this.strip ? this.sparks : this.small, !!this.strip);
  }

  /** A spark off the flame's tip: up, drifting, dimming as it goes. */
  private spawn(into: Spark[], wide: boolean) {
    const r = this.random;
    const f = this.flameCells(false);
    let row = -1;
    for (let y = 0; y < FLAME_H && row < 0; y++) for (let x = 0; x < FLAME_W; x++) if (f[y * FLAME_W + x] > 0.25) row = y;
    if (row < 0 || into.length > 40) return;
    const lit: number[] = [];
    for (let x = 0; x < FLAME_W; x++) if (f[row * FLAME_W + x] > 0.25) lit.push(x);
    const x = lit[Math.floor(r() * lit.length)] + (r() - 0.5);
    const left = wide ? this.flameColumn() - 4 : 0;
    const top = wide ? FLAME_TOP : 0;
    into.push({
      x: left + x,
      y: top + row - 0.5,
      vx: (r() - 0.5) * (wide ? 8 : 4),
      vy: -(wide ? 12 + r() * 12 : 7 + r() * 6),
      age: 0,
      life: wide ? 0.45 + r() * 0.5 : 0.3 + r() * 0.3,
    });
  }

  private move(sparks: Spark[], dt: number, sway: number) {
    const r = this.random;
    for (let i = sparks.length - 1; i >= 0; i--) {
      const s = sparks[i];
      s.age += dt;
      if (s.age >= s.life || s.y < -1) {
        sparks.splice(i, 1);
        continue;
      }
      s.vx += (r() - 0.5) * sway * 8 * dt;
      s.vy += 7 * dt;
      s.x += s.vx * dt;
      s.y += s.vy * dt;
    }
  }

  private flameColumn(): number {
    return Math.round(MID + STOP * Math.min(this.n - 1 + 0.4, Math.max(-0.4, this.pos.x)));
  }

  /** The flame as drawn now: its heat where it stands plus any flare, with the flicker on it. */
  private flameCells(flicker = true): Float32Array {
    const still = this.opts.reduced();
    flameAt(heatAlong(this.heats, still ? Math.round(this.pos.x) : this.pos.x) + (still ? 0 : this.kick), this.flame);
    return flicker && !still ? this.flickered(this.flame) : this.flame;
  }

  /** A picture of the flame with the flicker on it, in place. */
  private flickered(f: Float32Array): Float32Array {
    const k = this.flick;
    for (let i = 0; i < f.length; i++) {
      const v = f[i];
      if (!v || !k[i]) continue;
      f[i] = k[i] < -0.5 ? (v <= 0.3 ? 0 : v) : Math.max(0.1, Math.min(1, v + k[i]));
    }
    return f;
  }

  private paint() {
    // The picture burns while the model works and the flame stands on its level, the strip closed: its sheet holds the
    // flame at rest and then a flicker a frame. Otherwise only its first frame is drawn, as the flame is now.
    const burning = !!this.pic && this.live && this.mode === 'rest' && !this.kick && !this.small.length && !this.strip;
    if (burning !== this.burning) this.dirty = true;
    if (!this.dirty || (!this.pic && !this.strip)) return;
    const c = this.cells;
    const n = FLAME_W * FLAME_H;
    if (burning) {
      const rest = c.subarray(0, n);
      rest.set(this.flameCells(false));
      for (let k = 1; k < SHEET; k++) {
        this.flicker(rest);
        const frame = c.subarray(k * n, (k + 1) * n);
        frame.set(rest);
        this.flickered(frame);
      }
      this.pic!.draw(c);
    } else {
      const flame = this.flameCells(this.live || !!this.strip);
      if (this.pic) {
        c.fill(0, n);
        c.set(flame);
        for (const s of this.small) {
          const x = Math.round(s.x);
          const y = Math.round(s.y);
          if (x >= 0 && x < FLAME_W && y >= 0 && y < FLAME_H) c[y * FLAME_W + x] = Math.max(c[y * FLAME_W + x], 1 - (0.75 * s.age) / s.life);
        }
        this.pic.draw(c);
      }
      if (this.strip) this.strip.draw(this.compose(flame));
    }
    if (this.pic && burning !== this.burning) this.pic.canvas.toggleAttribute('data-burning', burning);
    this.burning = burning;
    this.dirty = false;
  }

  /** The opened control's field: the bed, glowing behind the flame and cold ahead of it, the flame, sparks, marks. */
  private compose(flame: Float32Array): Float32Array {
    const cols = this.n * STOP;
    const f = this.field;
    f.fill(0);
    const fc = this.flameColumn();
    const c0 = MID - 4;
    const c1 = MID + STOP * (this.n - 1) + 4;
    const still = this.opts.reduced();
    for (let r = 0; r < 2; r++) {
      for (let c = c0; c <= c1; c++) {
        const j = r * cols + c;
        // Burning, the bed is hottest beside the flame and glows unevenly; cold, it is a dull grain.
        const k = still ? (c < fc - 4 ? 1 : 0) : this.caught[c];
        const burn = (0.46 + 0.5 * Math.exp(-Math.max(0, fc - 4 - c) / 14) + (still ? 0 : this.glow[j])) * (r ? 1 : 0.8);
        f[(BED + r) * cols + c] = this.cold[j] + (burn - this.cold[j]) * k;
      }
    }
    for (let y = 0; y < FLAME_H; y++) {
      for (let x = 0; x < FLAME_W; x++) {
        const c = fc - 4 + x;
        if (c < 0 || c >= cols) continue;
        const i = (FLAME_TOP + y) * cols + c;
        f[i] = Math.max(f[i], flame[y * FLAME_W + x]);
      }
    }
    for (let i = 0; i < this.n; i++) f[MARKS * cols + MID + STOP * i] = i === this.crossed ? 0.75 : i < this.crossed ? 0.45 : 0.2;
    for (const s of this.sparks) {
      const x = Math.round(s.x);
      const y = Math.round(s.y);
      if (x < 0 || x >= cols || y < 0 || y >= BED) continue;
      const i = y * cols + x;
      f[i] = Math.max(f[i], (1 - (0.75 * s.age) / s.life) * (this.random() < 0.12 ? 0.5 : 1));
    }
    return f;
  }
}
