import { parse as parseYaml } from 'yaml';
import { developBars, type ChordLookup } from './develop';
import { instrumentName, normalizedName } from './sounds';
import { parseChord, parseKey, parsePitch, type Chord, type Key } from './theory';

/**
 * A score as the model writes it: in bars, not seconds. Chords by symbol, the tune and its answer as PITCH:BEATS
 * tokens bar by bar, a texture for each other part, a dynamics line, and the film's moments pinned to bars. Favilla
 * voices, times, plays and mixes it (music/arrange.ts). Every error names the bar it is in.
 */

export type HitKind = 'arrive' | 'accent' | 'swell' | 'button' | 'none';

export interface SyncPoint {
  at: number;
  bar?: number;
  beat?: number;
  name: string;
  hit: HitKind;
}

const articulations = ['legato', 'spiccato', 'staccato', 'pizz', 'marcato', 'tremolo', 'mute', 'open'] as const;
export type Articulation = typeof articulations[number];
export interface Note {
  articulation?: Articulation;
  glideFromPitch?: number;
  glideSec?: number;
  bar: number;
  /** 1-based, fractional within the bar. */
  beat: number;
  dur: number;
  pitch: number | null;
  /** Gate fraction (0.42 staccato '.', 1.0 tenuto '-'). */
  gate?: number;
  /** Explicit accent '>' on the pitch token. */
  accent?: boolean;
  /** Optional MIDI pitch of a quick ornament before the note ('{E5}F#5'). */
  grace?: number;
}

export type Feel = 'straight' | 'lilt' | 'swing';

export type Texture =
  | { kind: 'pattern'; bars: string[]; step: number; pitch: number | null }
  | { kind: 'line' }
  | { kind: 'arp'; pattern: number[]; unit: number; open?: boolean }
  | { kind: 'pad'; open?: boolean }
  | { kind: 'bass'; beats: number[] }
  | { kind: 'strike'; beats: number[]; strum?: number; open?: boolean }
  | { kind: 'ostinato'; unit: number; pattern: 'pulse' | 'gallop' | 'broken' | 'tresillo' | 'octave'; steps?: number[] }
  | { kind: 'dance'; pattern: 'oom-pah' | 'offbeat' | 'waltz' };

export interface MotifItem {
  intervals?: number[];
  articulation?: Articulation;
  glide?: boolean;
  pitch: number | null;
  dur: number;
  gate?: number;
  accent?: boolean;
  grace?: number;
  tieNext?: boolean;
  tieCont?: boolean;
}

export interface DoubleSpec {
  instrument: string;
  octave: number;
  /** Optional diatonic scale-step offset (e.g. -2 for a 3rd below, -5 for a 6th below). */
  steps?: number;
  bars?: Set<number>;
  onlyLoud?: boolean;
  levelDb?: number;
}

export interface Part {
  articulation?: Articulation;
  swing?: number;
  sound?: Partial<Record<keyof typeof soundLimits, number>>;
  fx?: { reverbSend?: number; chorus?: number; sidechain?: number; delay?: number | { time?: number | string; feedback?: number; mix?: number; pingPong?: boolean } };
  automate?: Partial<Record<keyof typeof automationLimits, [number, number][]>>;
  role: string;
  instrument: string;
  texture: Texture;
  bars?: Set<number>;
  octave: number;
  /** Level against the tune in dB; from the role when not given. */
  level?: number;
  /** Optional octave or ensemble doubling on melodic lines. */
  double?: DoubleSpec;
}

export interface ChordSpan {
  bar: number;
  beat: number;
  dur: number;
  chord: Chord;
}

export interface Dynamic {
  bar: number;
  level: string;
  hairpin?: '<' | '>';
}

export interface Score {
  groove?: boolean;
  swing?: number;
  master?: Partial<Record<'saturation' | 'stereoWidth' | 'reverbMix', number>>;
  name: string;
  key: Key;
  keyChanges: { bar: number; key: Key }[];
  tempoChanges: { bar: number; tempo: number }[];
  beatsPerBar: number;
  beatUnit: number;
  tempo: number;
  length?: number;
  fps: number;
  palette: string;
  room: string;
  loudness: { lufs: number; peak: number; name: string };
  sync: SyncPoint[];
  parts: Part[];
  chords: ChordSpan[];
  lines: Record<string, Note[]>;
  dynamics: Dynamic[];
  bars: number;
  end: { ring: boolean; fade: number };
  /** Rhythm cells by name, in beats. */
  cells: Record<string, number[]>;
  /** Pitched motif cells by name (1 or more bars split by "|"), usable bare or shifted like hook(+1) / hook(+1oct). */
  motifs: Record<string, MotifItem[][]>;
  feel: Feel;
  loop: boolean;
  /** Optional 1-based bar where a seamless game loop wraps back after a non-looping intro (defaults to 1). */
  loopFrom?: number;
  cutsFile?: string;
}

export class ScoreError extends Error {}

const LOUDNESS: Record<string, { lufs: number; peak: number }> = {
  film: { lufs: -14, peak: -1.2 },
  video: { lufs: -14, peak: -1.2 },
  music: { lufs: -15, peak: -1 },
  game: { lufs: -17, peak: -1 },
  quiet: { lufs: -20, peak: -2 },
  bed: { lufs: -24, peak: -3 },
};
const DYN = ['ppp', 'pp', 'p', 'mp', 'mf', 'f', 'ff', 'fff'];
const HITS: HitKind[] = ['arrive', 'accent', 'swell', 'button', 'none'];

/** Bar numbers from "1-11 13-16" or [1, 2, 3]. */
export function barSet(v: unknown, where: string): Set<number> | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  const out = new Set<number>();
  const parts = Array.isArray(v) ? v.map(String) : String(v).split(/[\s,]+/).filter(Boolean);
  for (const p of parts) {
    const m = /^(\d+)(?:-(\d+))?$/.exec(p);
    if (!m) throw new ScoreError(`${where}: "${p}" is not a bar or a range of bars (like 1-8)`);
    const a = Number(m[1]);
    const b = Number(m[2] ?? m[1]);
    for (let i = Math.min(a, b); i <= Math.max(a, b); i++) out.add(i);
  }
  return out;
}

/** Text in bars: "N:" starts at bar N, "|" ends a bar; preserves whether each bar had an explicit "N:" prefix for multi-bar expansions. */
function rawBarEntries(text: string): { bar: number; explicit: boolean; body: string }[] {
  const out: { bar: number; explicit: boolean; body: string }[] = [];
  let bar = 1;
  for (const raw of text.split('\n')) {
    // A comment is a # after a space: F#5 and C#m7 keep theirs.
    let line = raw.replace(/(^|\s)#(\s.*)?$/, '').trim();
    if (!line) continue;
    let explicitLine = false;
    const start = /^(\d+)\s*:\s*/.exec(line);
    if (start) {
      bar = Number(start[1]);
      line = line.slice(start[0].length);
      explicitLine = true;
    }
    const cells = line.split('|');
    cells.forEach((cell, i) => {
      let body = cell.trim();
      // A trailing "|" closes the bar before it and opens nothing.
      if (!body && i === cells.length - 1) return;
      let explicit = i === 0 && explicitLine;
      const cellBar = /^(\d+)\s*:\s*/.exec(body);
      if (cellBar) {
        bar = Number(cellBar[1]);
        body = body.slice(cellBar[0].length).trim();
        explicit = true;
      }
      out.push({ bar, explicit, body });
      bar++;
    });
  }
  return out;
}

function parsePitchToken(raw: string, where: string): Omit<MotifItem, 'dur'> {
  let s = raw.trim();
  const glide = s.startsWith('/');
  if (glide) s = s.slice(1);
  if (s === '~') return { pitch: null, tieCont: true };
  let tieNext = false;
  if (s.endsWith('~')) {
    tieNext = true;
    s = s.slice(0, -1);
  }
  if (/^(?:r|rest|_)$/i.test(s)) return { pitch: null };
  let grace: number | undefined;
  const gm = /^\{([A-Ga-g][#b♯♭]?-?\d)\}(.+)$/.exec(s);
  if (gm) {
    const gp = parsePitch(gm[1]);
    if (gp === null) throw new ScoreError(`${where}: "${gm[1]}" in grace note is not a pitch (like {E5}F#5)`);
    grace = gp;
    s = gm[2];
  }
  let gate: number | undefined;
  let accent: boolean | undefined;
  let articulation: Articulation | undefined;
  while (s.length > 1 && /[.\->!*^]/.test(s[s.length - 1])) {
    const ch = s[s.length - 1];
    if (ch === '.') gate = 0.42;
    else if (ch === '-') gate = 1.0;
    else if (ch === '>') accent = true;
    else if (ch === '!') { gate = 0.36; articulation = 'spiccato'; }
    else if (ch === '*') { gate = 0.38; articulation = 'pizz'; }
    else if (ch === '^') { gate = 0.78; accent = true; articulation = 'marcato'; }
    s = s.slice(0, -1);
  }
  const pitches = (s.startsWith('[') && s.endsWith(']') ? s.slice(1, -1).split(/[+,]/) : [s]).map(parsePitch);
  const pitch = pitches[0];
  if (pitch === null || pitches.includes(null)) throw new ScoreError(`${where}: "${raw}" is not a pitch (like F#5, A5., {E5}F#5>, ~:1) or r`);
  return { pitch, ...(pitches.length > 1 ? { intervals: pitches.slice(1).map(p => p! - pitch) } : {}),
    ...(glide && { glide }), ...(articulation && { articulation }), ...(gate !== undefined ? { gate } : {}), ...(accent ? { accent: true } : {}), ...(grace !== undefined ? { grace } : {}), ...(tieNext ? { tieNext: true } : {}) };
}

function lineNotes(
  text: string,
  role: string,
  beatsPerBar: number,
  beatUnit: number,
  cells: Record<string, number[]>,
  motifs: Record<string, MotifItem[][]>,
  keyForBar: (bar: number) => Key,
  chordAt?: ChordLookup,
): Note[] {
  const notes: Note[] = [];
  const rawEntries = rawBarEntries(text);
  // Expand multi-bar motifs ("hook: bar1 | bar2"), compositional variations (fit/head/tail/invert/double/half/orn), and copy(A-B[, ops]).
  const expanded = new Map<number, MotifItem[]>();
  const runDevelop = (srcBars: MotifItem[][], arg: string | undefined, startBar: number, where: string): MotifItem[][] => {
    try {
      return developBars(srcBars, arg, { startBar, beatsPerBar, beatUnit, keyForBar, chordAt, where });
    } catch (e) {
      throw new ScoreError((e as Error).message);
    }
  };
  let prevBarItems: MotifItem[] | null = null;
  let cursor = 1;
  for (const entry of rawEntries) {
    const body = entry.body;
    const bar = entry.explicit ? entry.bar : cursor;
    const putBar = (dest: number, items: MotifItem[]) => {
      if (expanded.has(dest)) throw new ScoreError(`${role} bar ${dest} is written twice`);
      expanded.set(dest, items);
    };
    const copyCall = /^copy\(\s*(\d+)\s*(?:-\s*(\d+)\s*)?(?:,\s*([^)]+))?\)$/i.exec(body);
    if (copyCall) {
      const a = Number(copyCall[1]);
      const b = Number(copyCall[2] ?? copyCall[1]);
      const shiftArg = copyCall[3]?.trim();
      const srcBars: MotifItem[][] = [];
      for (let srcBar = Math.min(a, b); srcBar <= Math.max(a, b); srcBar++) {
        const src = expanded.get(srcBar);
        if (!src) throw new ScoreError(`${role} bar ${bar}: copy(${a}-${b}) references missing bar ${srcBar}`);
        srcBars.push(src);
      }
      const outBars = runDevelop(srcBars, shiftArg, bar, `${role} bar ${bar}: copy(${a}-${b})`);
      let dest = bar;
      for (const bItems of outBars) {
        putBar(dest, bItems);
        prevBarItems = bItems;
        dest++;
      }
      cursor = dest;
      continue;
    }
    // Check standalone motif invocation ("hook", "hook(+1oct, fit)", "hook(head, +2, fit)", "hook(double)").
    const singleMotif = /^([A-Za-z_]\w*)(?:\(([^)]*)\))?$/.exec(body);
    if (singleMotif && motifs[singleMotif[1]]) {
      const outBars = runDevelop(motifs[singleMotif[1]], singleMotif[2]?.trim(), bar, `${role} bar ${bar}: motif ${singleMotif[1]}`);
      let dest = bar;
      for (const bItems of outBars) {
        putBar(dest, bItems);
        prevBarItems = bItems;
        dest++;
      }
      cursor = dest;
      continue;
    }
    let items: MotifItem[] = [];
    if (body === '%') {
      if (!prevBarItems) throw new ScoreError(`${role} bar ${bar}: "%" repeats the previous bar, which is missing`);
      items = prevBarItems.map((x) => ({ ...x }));
    } else {
      const pushItem = (pt: Omit<MotifItem, 'dur'>, dur: number) => {
        if (!(dur > 0)) throw new ScoreError(`${role} bar ${bar}: a note of ${dur} beats`);
        items.push({ ...pt, dur });
      };
      for (const tok of body.match(/[A-Za-z_]\w*\([^)]*\)|\{[^}]+\}\S+|\S+/g) ?? []) {
        const call = /^([A-Za-z_]\w*)\(([^)]*)\)$/.exec(tok);
        if (call) {
          const name = call[1];
          const arg = call[2].trim();
          if (motifs[name]) {
            const outBars = runDevelop(motifs[name], arg, bar, `${role} bar ${bar}: motif ${name}(${arg})`);
            if (outBars.length > 1) throw new ScoreError(`${role} bar ${bar}: multi-bar motif ${name}(${arg}) must stand alone in its bar cell`);
            for (const m of outBars[0]) pushItem(m, m.dur);
            continue;
          }
          const rhythm = cells[name];
          if (!rhythm) throw new ScoreError(`${role} bar ${bar}: no cell named ${name} (cells: ${[...Object.keys(cells), ...Object.keys(motifs)].join(', ') || 'none'})`);
          const pitches = arg.split(/\s+/).filter(Boolean);
          if (pitches.length !== rhythm.length) throw new ScoreError(`${role} bar ${bar}: ${name} has ${rhythm.length} notes, ${pitches.length} pitches given`);
          pitches.forEach((p, i) => pushItem(parsePitchToken(p, `${role} bar ${bar}`), rhythm[i]));
          continue;
        }
        if (motifs[tok]) {
          if (motifs[tok].length > 1) throw new ScoreError(`${role} bar ${bar}: multi-bar motif ${tok} must stand alone in its bar cell`);
          for (const m of motifs[tok][0]) pushItem({ ...m }, m.dur);
          continue;
        }
        const m = /^([^:]+):([\d.]+)(~?)$/.exec(tok);
        if (!m) throw new ScoreError(`${role} bar ${bar}: "${tok}" is not PITCH:BEATS (like A5:1.5, F#5.:.5, ~:1 or r:1)`);
        pushItem(parsePitchToken(m[1] + m[3], `${role} bar ${bar}`), Number(m[2]));
      }
    }
    putBar(bar, items);
    if (bar >= 1) prevBarItems = items;
    cursor = bar + 1;
  }

  const lastBar = Math.max(0, ...expanded.keys());
  let previous: Note[] = [];
  let previousPitch: number | null = null;
  let pendingTie = false;
  for (const [bar, items] of [...expanded.entries()].sort((a, b) => a[0] - b[0])) {
    const used = items.reduce((s, x) => s + x.dur, 0);
    if (bar === lastBar && used > 1e-6 && used < beatsPerBar - 1e-6) {
      items.push({ pitch: null, dur: +(beatsPerBar - used).toFixed(6) });
    } else if (bar === 0) {
      if (!(used > 0 && used < beatsPerBar - 1e-6)) throw new ScoreError(`${role} pickup bar 0: ${+used.toFixed(3)} beats (must be > 0 and < ${beatsPerBar})`);
    } else if (Math.abs(used - beatsPerBar) > 1e-6) {
      throw new ScoreError(`${role} bar ${bar}: ${+used.toFixed(3)} beats in a bar of ${beatsPerBar}`);
    }

    let beat = bar === 0 ? beatsPerBar - used + 1 : 1;
    for (const it of items) {
      const pitches = [it.pitch, ...(it.intervals ?? []).map(iv => it.pitch! + iv)];
      if (it.tieCont || (pendingTie && previous.length === pitches.length && previous.every((n, i) => n.pitch === pitches[i]))) {
        if (!previous.length || previous[0].pitch === null) throw new ScoreError(`${role} bar ${bar}: "~:${it.dur}" has no preceding note to tie from`);
        for (const prev of previous) prev.dur = +(prev.dur + it.dur).toFixed(6);
        pendingTie = !!it.tieNext;
        beat += it.dur;
        continue;
      }
      previous = pitches.map((pitch): Note => ({
        bar,
        beat,
        dur: it.dur,
        pitch,
        ...(it.articulation && { articulation: it.articulation }),
        ...(it.glide && previousPitch !== null && { glideFromPitch: previousPitch, glideSec: 0.08 }),
        ...(it.gate !== undefined ? { gate: it.gate } : {}),
        ...(it.accent ? { accent: true } : {}),
        ...(it.grace !== undefined ? { grace: it.grace } : {}),
      }));
      notes.push(...previous);
      if (it.pitch !== null) previousPitch = pitches[pitches.length - 1];
      pendingTie = !!it.tieNext && it.pitch !== null;
      beat += it.dur;
    }
  }
  return notes.sort((a, b) => a.bar - b.bar || a.beat - b.beat);
}

const numbers = (v: unknown, where: string): number[] => {
  const xs = (Array.isArray(v) ? v.map(String) : String(v ?? '').split(/[\s,]+/)).filter(Boolean).map(Number);
  if (xs.some((x) => !Number.isFinite(x))) throw new ScoreError(`${where}: "${String(v)}" should be numbers`);
  return xs;
};

const unit = [0, 1] as const, bipolar = [-1, 1] as const;
const soundLimits = { cutoff: [80, 18000], resonance: unit, brightness: bipolar, warmth: bipolar, drive: unit,
  attack: [0.001, 2.5], release: [0.01, 4], vibrato: unit, detune: unit, unison: unit, pan: bipolar, width: [0, 1.5], modelBlend: unit } as const;
const automationLimits = { cutoff: soundLimits.cutoff, gainDb: [-96, 24], reverbSend: unit, drive: unit, pan: bipolar } as const;
type Bounds = readonly [number, number];
function bounded(v: unknown, [lo, hi]: Bounds, where: string): number {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < lo || v > hi) throw new ScoreError(`${where}: expected a number between ${lo} and ${hi}`);
  return v;
}
function object(v: unknown, where: string): Record<string, unknown> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new ScoreError(`${where}: expected a mapping`);
  return v as Record<string, unknown>;
}
function controls<K extends string>(raw: unknown, limits: Record<K, Bounds>, where: string) {
  const out: Partial<Record<K, number>> = {};
  for (const [k, v] of Object.entries(object(raw, where))) {
    if (!Object.hasOwn(limits, k)) throw new ScoreError(`${where}: unknown control ${k}`);
    out[k as K] = bounded(v, limits[k as K], `${where}.${k}`);
  }
  return out;
}
function effects(raw: unknown, where: string): Part['fx'] {
  const { delay, send, ...rest } = object(raw, where);
  const fx: NonNullable<Part['fx']> = controls(send === undefined ? rest : { reverbSend: send, ...rest },
    { reverbSend: unit, chorus: unit, sidechain: unit }, where);
  if (typeof delay === 'number') fx.delay = bounded(delay, unit, `${where}.delay`);
  else if (delay !== undefined) {
    const { time, pingPong, ...knobs } = object(delay, `${where}.delay`);
    if (pingPong !== undefined && typeof pingPong !== 'boolean') throw new ScoreError(`${where}.delay.pingPong: expected true or false`);
    if (time !== undefined && !(typeof time === 'string' && ['1/8', '1/8d', '1/4', '1/16'].includes(time))) bounded(time, [0.001, 4], `${where}.delay.time`);
    fx.delay = { ...controls(knobs, { feedback: [0, 0.95], mix: unit }, `${where}.delay`), time: time as number | string | undefined, pingPong };
  }
  return fx;
}
function automation(raw: unknown, where: string): Part['automate'] {
  const out: NonNullable<Part['automate']> = {};
  for (const [name, v] of Object.entries(object(raw, where))) {
    const k = name === 'level' ? 'gainDb' : name === 'send' ? 'reverbSend' : name as keyof typeof out;
    if (!Object.hasOwn(automationLimits, k) || typeof v !== 'string') throw new ScoreError(`${where}.${name}: expected a bar automation lane`);
    let last = 0;
    out[k] = v.split(/->|\|/).map(point => {
      const m = /^\s*(\d+(?:\.\d+)?)\s*:\s*([-+]?(?:\d+\.?\d*|\.\d+))\s*$/.exec(point);
      if (!m || +m[1] < 1 || +m[1] <= last) throw new ScoreError(`${where}.${name}: expected increasing bar: value points`);
      last = +m[1];
      return [last, bounded(+m[2], automationLimits[k], `${where}.${name}`)];
    });
  }
  return out;
}

const padVoices = new Set(['riser', 'sweep', 'swell', 'pad', 'strings', 'choir', 'drone', 'ambient', 'atmosphere', 'warm pad', 'shimmer pad']);
const strikeVoices = new Set(['impact', 'sub drop', 'boom', 'hit', 'crash', 'cymbal', 'gong', 'timpani', 'bell', 'tubular bells']);

/** The parts: role -> instrument, or role -> {instrument, arp | pad | beats | strike, unit, bars, octave, level}. */
function partsOf(raw: Record<string, unknown>, texture: Record<string, unknown> | undefined): Part[] {
  const parts: Part[] = [];
  for (const [role, v] of Object.entries(raw)) {
    const o = (typeof v === 'string' ? { instrument: v } : v) as Record<string, unknown>;
    if (!o || typeof o !== 'object' || typeof o.instrument !== 'string') throw new ScoreError(`parts.${role}: give an instrument (like "${role}: piano")`);
    // A texture written apart, under the instrument's or the role's name.
    const t = { ...((texture?.[o.instrument] as object) ?? {}), ...((texture?.[role] as object) ?? {}), ...o } as Record<string, unknown>;
    const where = `parts.${role}`;
    const name = normalizedName(o.instrument);
    const open = t.voicing === 'open' || t.open === true;
    const strum = t.strum === true ? 22 : typeof t.strum === 'number' && t.strum > 0 ? t.strum : undefined;
    let tx: Texture = { kind: 'line' };
    const unitFromRate = t.unit !== undefined ? Number(t.unit) : typeof t.rate === 'number' && t.rate > 0 ? 4 / t.rate : 0.5;
    if (t.pattern !== undefined && t.ostinato === undefined) {
      const bars: string[] = [];
      for (const cell of String(t.pattern).replace(/\s/g, '').replace(/^\||\|$/g, '').split('|')) {
        if (cell === '%' && !bars.length) throw new ScoreError(`${where}.pattern bar 1: % needs a previous bar`);
        const bar = cell === '%' ? bars[bars.length - 1] : cell.replace(/[*1]/g, 'x').replace(/_/g, '.');
        if (!/^[xX>og.\-]+$/.test(bar)) throw new ScoreError(`${where}.pattern bar ${bars.length + 1}: expected x X > o g - or . in each bar`);
        bars.push(bar);
      }
      const pitch = t.pitch === undefined ? null : parsePitch(String(t.pitch));
      if (t.pitch !== undefined && pitch === null) throw new ScoreError(`${where}.pitch: expected a pitch like C2`);
      tx = { kind: 'pattern', bars, step: bounded(t.step ?? 0.25, [1 / 128, 32], `${where}.step`), pitch };
    } else if (t.arp !== undefined) {
      const arpAlias: Record<string, number[]> = { up: [0, 1, 2, 3], down: [3, 2, 1, 0], updown: [0, 1, 2, 1], broken: [0, 2, 1, 2], true: [0, 1, 2, 1] };
      const pat = arpAlias[String(t.arp).trim().toLowerCase()] ?? numbers(t.arp, `${where}.arp`);
      tx = { kind: 'arp', pattern: pat, unit: unitFromRate, ...(open ? { open: true } : {}) };
    } else if (t.pad) tx = { kind: 'pad', ...(open ? { open: true } : {}) };
    else if (t.ostinato !== undefined) {
      const rawOst = String(t.ostinato).trim();
      if (['pulse', 'gallop', 'broken', 'tresillo', 'octave'].includes(rawOst)) {
        tx = { kind: 'ostinato', unit: unitFromRate, pattern: rawOst as 'pulse' | 'gallop' | 'broken' | 'tresillo' | 'octave' };
      } else if (/^[\d.\s,]+$/.test(rawOst)) {
        const steps = numbers(rawOst, `${where}.ostinato`);
        if (!steps.length || steps.some((s) => s <= 0)) throw new ScoreError(`${where}.ostinato: step lengths must be > 0`);
        tx = { kind: 'ostinato', unit: Number(t.unit ?? steps[0]), pattern: (t.pattern as 'pulse' | 'broken') === 'broken' ? 'broken' : 'pulse', steps };
      } else {
        tx = { kind: 'ostinato', unit: unitFromRate, pattern: 'pulse' };
      }
    } else if (t.dance !== undefined) {
      const pat = typeof t.dance === 'string' && ['oom-pah', 'offbeat', 'waltz'].includes(t.dance) ? (t.dance as 'oom-pah' | 'offbeat' | 'waltz') : 'oom-pah';
      tx = { kind: 'dance', pattern: pat };
    } else if (t.bass !== undefined || t.beats !== undefined) {
      const rawB = t.bass ?? t.beats;
      const lowB = String(rawB).trim().toLowerCase();
      if (lowB === 'octave' || lowB === 'gallop' || lowB === 'tresillo') {
        tx = { kind: 'ostinato', unit: unitFromRate, pattern: lowB };
      } else {
        const bassAlias: Record<string, number[]> = {
          root: [1],
          chord: [1, 3],
          two: [1, 3],
          walking: [1, 2, 3, 4],
          eighths: [1, 1.5, 2, 2.5, 3, 3.5, 4, 4.5],
          drive: [1, 1.5, 2.5, 3, 3.5, 4.5],
          true: [1, 3],
        };
        const bNums = bassAlias[lowB] ?? numbers(rawB, `${where}.beats`);
        tx = { kind: 'bass', beats: bNums };
      }
    } else if (t.strike !== undefined) tx = { kind: 'strike', beats: t.strike === true ? [1] : numbers(t.strike, `${where}.strike`), ...(strum ? { strum } : {}), ...(open ? { open: true } : {}) };
    else if (!t.line && !['tune', 'answer', 'counter'].includes(role)) {
      // A named role takes precedence over an instrument's usual texture.
      const voice = [normalizedName(role), name].find(v => padVoices.has(v) || strikeVoices.has(v));
      if (role === 'bass') tx = { kind: 'bass', beats: [1, 3] };
      else if (voice && padVoices.has(voice)) tx = { kind: 'pad', ...(open ? { open: true } : {}) };
      else if (voice) tx = { kind: 'strike', beats: [1], ...(open ? { open: true } : {}) };
      else throw new ScoreError(`${where}: say how it plays: arp, pad, ostinato, dance, beats (a bass) or strike, or name it tune/answer/counter and write its line`);
    }
    if ((tx.kind === 'arp' || tx.kind === 'ostinato') && !(tx.unit > 0)) throw new ScoreError(`${where}.unit: a note length in beats, like 0.5`);
    let doubleSpec: DoubleSpec | undefined;
    if (t.double !== undefined && t.double !== false) {
      const dbars = barSet(t.doubleBars, `${where}.doubleBars`);
      const parseHarmSteps = (h: unknown): number | undefined => {
        if (typeof h === 'number' && Number.isFinite(h)) return Math.trunc(h);
        if (typeof h === 'string') {
          const hs = h.trim().toLowerCase();
          if (hs === 'third' || hs === '-3rd' || hs === '3rd') return -2;
          if (hs === '+3rd' || hs === 'upper-third') return 2;
          if (hs === 'sixth' || hs === '-6th' || hs === '6th') return -5;
          if (hs === '+6th' || hs === 'upper-sixth') return 5;
        }
        return undefined;
      };
      if (t.double === true || t.double === 'climax') {
        doubleSpec = { instrument: o.instrument, octave: -1, bars: dbars, onlyLoud: !dbars, levelDb: -5 };
      } else if (t.double === 'octave' || t.double === '-1oct') {
        doubleSpec = { instrument: o.instrument, octave: -1, bars: dbars, levelDb: -5 };
      } else if (t.double === '+1oct') {
        doubleSpec = { instrument: o.instrument, octave: 1, bars: dbars, levelDb: -6 };
      } else if (typeof t.double === 'string' && parseHarmSteps(t.double) !== undefined) {
        doubleSpec = { instrument: o.instrument, octave: 0, steps: parseHarmSteps(t.double), bars: dbars, onlyLoud: !dbars, levelDb: -5.5 };
      } else if (typeof t.double === 'string') {
        doubleSpec = { instrument: t.double.trim(), octave: 0, bars: dbars, onlyLoud: !dbars, levelDb: -5 };
      } else if (typeof t.double === 'object' && t.double !== null) {
        const dobj = t.double as Record<string, unknown>;
        const dInst = typeof dobj.instrument === 'string' && dobj.instrument !== 'octave' ? dobj.instrument.trim() : o.instrument;
        const dSteps = parseHarmSteps(dobj.steps ?? dobj.harmony);
        const dOct = dobj.octave !== undefined ? Number(dobj.octave) || 0 : dSteps !== undefined ? 0 : dInst === o.instrument ? -1 : 0;
        const dBars = barSet(dobj.bars ?? t.doubleBars, `${where}.double.bars`);
        doubleSpec = {
          instrument: dInst,
          octave: dOct,
          ...(dSteps !== undefined ? { steps: dSteps } : {}),
          bars: dBars,
          onlyLoud: dobj.climax === true || (!dBars && dobj.onlyLoud === true),
          levelDb: typeof dobj.level === 'number' ? dobj.level : dSteps !== undefined ? -5.5 : -5,
        };
      }
    }
    const articulation = t.articulation ?? (name === 'open hat' ? 'open' : undefined);
    if (articulation !== undefined && !articulations.includes(articulation as Articulation)) throw new ScoreError(`${where}.articulation: expected ${articulations.join(', ')}`);
    const sound = t.sound === undefined ? undefined : controls(t.sound, soundLimits, `${where}.sound`);
    if (doubleSpec) doubleSpec.instrument = instrumentName(doubleSpec.instrument);
    parts.push({ role, instrument: instrumentName(name), articulation: articulation as Articulation | undefined,
      sound: name === 'clean guitar' ? { drive: 0.12, ...sound } : sound,
      fx: t.fx === undefined ? undefined : effects(t.fx, `${where}.fx`),
      automate: t.automate === undefined ? undefined : automation(t.automate, `${where}.automate`),
      swing: t.swing === undefined ? undefined : bounded(t.swing, [0, 0.35], `${where}.swing`),
      texture: tx, bars: barSet(t.bars, `${where}.bars`), octave: Number(t.octave ?? 0) || 0,
      level: typeof t.level === 'number' ? t.level : undefined, ...(doubleSpec ? { double: doubleSpec } : {}) });
  }
  return parts;
}

export function keyAtBar(score: Pick<Score, 'key' | 'keyChanges'>, bar: number): Key {
  let cur = score.key;
  for (const kc of score.keyChanges ?? []) {
    if (kc.bar <= bar) cur = kc.key;
  }
  return cur;
}

export function isBedScore(score: Pick<Score, 'loudness'>): boolean {
  return score.loudness.name === 'bed' || score.loudness.lufs <= -22;
}

export function parseScore(text: string): Score {
  let raw: Record<string, unknown>;
  try {
    raw = parseYaml(text) as Record<string, unknown>;
  } catch (e) {
    throw new ScoreError(`The score is not valid YAML: ${(e as Error).message.split('\n')[0]}`);
  }
  if (!raw || typeof raw !== 'object') throw new ScoreError('The score is a YAML document with key, meter, tempo, parts, chords and tune.');
  const meter = /^(\d+)\/(\d+)$/.exec(String(raw.meter ?? '4/4'));
  if (!meter) throw new ScoreError(`meter: "${raw.meter}" is not like 4/4 or 3/4 or 6/8`);
  // 6/8 and the like are felt in dotted beats; the score still counts in its written unit.
  const beatsPerBar = Number(meter[1]);
  const beatUnit = Number(meter[2]);
  const keySpec = String(raw.keys ?? raw.key ?? 'C major');
  const keyChanges: { bar: number; key: Key }[] = [];
  try {
    for (const [idx, seg] of keySpec.split('|').map((s) => s.trim()).filter(Boolean).entries()) {
      const m = /^(\d+)\s*:\s*(.+)$/.exec(seg);
      if (m) keyChanges.push({ bar: Number(m[1]), key: parseKey(m[2].trim()) });
      else if (idx === 0) keyChanges.push({ bar: 1, key: parseKey(seg) });
      else throw new Error(`segment "${seg}" needs a bar number like "13: G major"`);
    }
  } catch (e) {
    throw new ScoreError(`key: ${(e as Error).message}`);
  }
  keyChanges.sort((a, b) => a.bar - b.bar);
  const key = keyChanges[0]?.key ?? parseKey('C major');
  const tempoChanges: { bar: number; tempo: number }[] = [];
  if (raw.tempos !== undefined) {
    for (const [idx, seg] of String(raw.tempos).split('|').map((s) => s.trim()).filter(Boolean).entries()) {
      const m = /^(\d+)\s*:\s*([\d.]+)$/.exec(seg);
      const bar = m ? Number(m[1]) : idx === 0 ? 1 : -1;
      const bpm = Number(m ? m[2] : seg);
      if (bar < 1 || !(bpm >= 30 && bpm <= 260)) throw new ScoreError(`tempos: "${seg}" expects "bar: bpm" between 30-260 (like "1: 112 | 9: 138")`);
      tempoChanges.push({ bar, tempo: bpm });
    }
    tempoChanges.sort((a, b) => a.bar - b.bar);
  }
  const tempo = raw.tempo !== undefined ? Number(raw.tempo) : (tempoChanges[0]?.tempo ?? 90);
  if (!(tempo >= 30 && tempo <= 260)) throw new ScoreError(`tempo: ${raw.tempo} bpm is outside 30-260`);
  if (!tempoChanges.length) tempoChanges.push({ bar: 1, tempo });
  const feelRaw = String(raw.feel ?? 'straight').toLowerCase().trim();
  if (!['straight', 'lilt', 'swing'].includes(feelRaw)) throw new ScoreError(`feel: "${raw.feel}" is not straight, lilt or swing`);
  const feel = feelRaw as Feel;
  const loopFromRaw = raw.loop_from ?? raw.loopFrom;
  const loopFrom = loopFromRaw !== undefined ? Number(loopFromRaw) : undefined;
  if (loopFrom !== undefined && !(Number.isInteger(loopFrom) && loopFrom >= 1)) {
    throw new ScoreError(`loop_from: "${loopFromRaw}" must be a whole bar number >= 1`);
  }
  const loop = raw.loop === true || loopFrom !== undefined;
  const cells: Record<string, number[]> = {};
  const motifs: Record<string, MotifItem[][]> = {};
  const parseCellOrMotif = (name: string, v: unknown, where: string) => {
    const s = Array.isArray(v) ? v.join(' ') : String(v ?? '').trim();
    if (s.includes(':')) {
      const bars = s.split('|').map((b) => b.trim()).filter(Boolean);
      const parsedBars: MotifItem[][] = [];
      for (const barStr of bars) {
        const items: MotifItem[] = [];
        for (const tok of barStr.split(/\s+/).filter(Boolean)) {
          const m = /^([^:]+):([\d.]+)(~?)$/.exec(tok);
          if (!m) throw new ScoreError(`${where}.${name}: "${tok}" should be PITCH:BEATS (like A5:1.5 or F#5.:.5)`);
          const dur = Number(m[2]);
          if (!(dur > 0)) throw new ScoreError(`${where}.${name}: duration must be > 0`);
          items.push({ ...parsePitchToken(m[1] + m[3], `${where}.${name}`), dur });
        }
        parsedBars.push(items);
      }
      motifs[name] = parsedBars;
    } else {
      cells[name] = numbers(v, `${where}.${name}`);
    }
  };
  for (const [name, v] of Object.entries((raw.cells as Record<string, unknown>) ?? {})) parseCellOrMotif(name, v, 'cells');
  for (const [name, v] of Object.entries((raw.motifs as Record<string, unknown>) ?? {})) parseCellOrMotif(name, v, 'motifs');
  const loud = raw.loudness;
  const loudness = typeof loud === 'number' ? { lufs: loud, peak: -1.2, name: `${loud} LUFS` } : { ...(LOUDNESS[String(loud ?? 'film')] ?? LOUDNESS.film), name: String(loud ?? 'film') };
  const isBed = isBedScore({ loudness });
  if (!raw.parts || typeof raw.parts !== 'object') throw new ScoreError('parts: name the roles and their instruments (tune: piano, pad: {instrument: strings, pad: true}, ...)');
  const parts = partsOf(raw.parts as Record<string, unknown>, raw.texture as Record<string, unknown> | undefined);
  if (!isBed && raw.groove !== true && !parts.some((p) => p.role === 'tune')) throw new ScoreError('parts: a piece needs a tune; name the part that carries it "tune" (or set groove: true or loudness: bed without a tune)');

  const chords: ChordSpan[] = [];
  if (typeof raw.chords !== 'string' || !raw.chords.trim()) throw new ScoreError('chords: one bar each, "|" between bars (Dmaj9 | Bm7 | A7sus4:2 A7:2 | ...)');
  const rawChordEntries = rawBarEntries(raw.chords);
  const chordBarsByNum = new Map<number, Omit<ChordSpan, 'bar'>[]>();
  let prevChordSpans: Omit<ChordSpan, 'bar'>[] | null = null;
  let chordCursor = 1;
  rawChordEntries.forEach((entry, entryIdx) => {
    const bar = entry.explicit ? entry.bar : chordCursor;
    const trimmed = entry.body;
    const putChordBar = (dest: number, spans: Omit<ChordSpan, 'bar'>[]) => {
      if (chordBarsByNum.has(dest)) throw new ScoreError(`chords bar ${dest} is written twice`);
      chordBarsByNum.set(dest, spans);
    };
    const copyMatch = /^copy\(\s*(\d+)\s*(?:-\s*(\d+)\s*)?\)$/i.exec(trimmed);
    if (copyMatch) {
      const a = Number(copyMatch[1]);
      const b = Number(copyMatch[2] ?? copyMatch[1]);
      let dest = bar;
      for (let srcBar = Math.min(a, b); srcBar <= Math.max(a, b); srcBar++, dest++) {
        const src = chordBarsByNum.get(srcBar);
        if (!src) throw new ScoreError(`chords bar ${bar}: copy(${a}-${b}) references missing bar ${srcBar}`);
        const cloned = src.map((s) => ({ ...s }));
        putChordBar(dest, cloned);
        prevChordSpans = cloned;
      }
      chordCursor = dest;
      return;
    }
    if (trimmed === '%') {
      if (!prevChordSpans) throw new ScoreError(`chords bar ${bar}: "%" has no previous chord bar to repeat`);
      const cloned = prevChordSpans.map((s) => ({ ...s }));
      putChordBar(bar, cloned);
      chordCursor = bar + 1;
      return;
    }
    const toks = trimmed.split(/\s+/).filter(Boolean);
    if (!toks.length) throw new ScoreError(`chords bar ${bar}: empty (repeat the chord, write %, or write N.C.)`);
    const given = toks.map((t) => /^(.+?):([\d.]+)$/.exec(t));
    const fixed = given.reduce((s, g) => s + (g ? Number(g[2]) : 0), 0);
    const open = given.filter((g) => !g).length;
    const each = open ? (beatsPerBar - fixed) / open : 0;
    let beat = 1;
    const spans = toks.map((t, i) => {
      const sym = given[i] ? given[i]![1] : t;
      const dur = given[i] ? Number(given[i]![2]) : each;
      const chord = parseChord(sym);
      if (!chord) throw new ScoreError(`chords bar ${bar}: "${sym}" is not a chord symbol (like Dmaj9, Bm7, A7sus4, G/B, or N.C.)`);
      const span = { beat, dur, chord };
      beat += dur;
      const used = beat - 1;
      const shortFinal = entryIdx === rawChordEntries.length - 1 && used > 1e-6 && used < beatsPerBar - 1e-6;
      if (i === toks.length - 1 && !shortFinal && Math.abs(used - beatsPerBar) > 1e-6) throw new ScoreError(`chords bar ${bar}: ${+used.toFixed(3)} beats in a bar of ${beatsPerBar}`);
      return span;
    });
    prevChordSpans = spans;
    putChordBar(bar, spans);
    chordCursor = bar + 1;
  });
  for (const [bar, spans] of [...chordBarsByNum.entries()].sort((a, b) => a[0] - b[0])) {
    for (const s of spans) chords.push({ bar, ...s });
  }
  chords.sort((a, b) => a.bar - b.bar || a.beat - b.beat);

  const chordAt: ChordLookup = (bar, beat) => {
    const span = chords.find((c) => c.bar === bar && beat >= c.beat - 1e-4 && beat < c.beat + c.dur - 1e-4);
    return span?.chord;
  };
  const lines: Record<string, Note[]> = {};
  for (const p of parts.filter((x) => x.texture.kind === 'line')) {
    const text = raw[p.role];
    if (isBed && (text === undefined || (typeof text === 'string' && !text.trim()))) continue;
    if (typeof text !== 'string' || !text.trim()) throw new ScoreError(`${p.role}: write its line, bar by bar (like "4: A5:1.5 F#5:.5 E5:1 F#5:1 | ...")`);
    lines[p.role] = lineNotes(text, p.role, beatsPerBar, beatUnit, cells, motifs, (b) => keyAtBar({ key, keyChanges }, b), chordAt);
  }

  const dynamics: Dynamic[] = [];
  for (const piece of String(raw.dynamics ?? '1: mp').split('|')) {
    const m = /^\s*(\d+)\s*:\s*(ppp|pp|p|mp|mf|f|ff|fff)\s*([<>])?\s*$/.exec(piece);
    if (!m) throw new ScoreError(`dynamics: "${piece.trim()}" is not like "4: mp" or "8: mf<"`);
    dynamics.push({ bar: Number(m[1]), level: m[2], hairpin: m[3] as '<' | '>' | undefined });
  }
  dynamics.sort((a, b) => a.bar - b.bar);

  const sync: SyncPoint[] = [];
  for (const [i, s] of ((raw.sync as unknown[]) ?? []).entries()) {
    const o = s as Record<string, unknown>;
    const at = Number(o?.at);
    if (!Number.isFinite(at) || at < 0) throw new ScoreError(`sync ${i + 1}: "at" is the moment in seconds`);
    const hit = String(o.hit ?? 'accent') as HitKind;
    if (!HITS.includes(hit)) throw new ScoreError(`sync ${i + 1}: hit is one of ${HITS.join(', ')}`);
    const bar = o.bar === undefined ? undefined : Number(o.bar);
    if (bar !== undefined && !(bar >= 1 && Number.isInteger(bar))) throw new ScoreError(`sync ${i + 1}: bar is a whole bar number`);
    sync.push({ at, bar, beat: o.beat === undefined ? undefined : Number(o.beat), name: String(o.name ?? o.what ?? `moment ${i + 1}`), hit });
  }
  sync.sort((a, b) => a.at - b.at);

  const lastLine = Math.max(0, ...Object.values(lines).flatMap((ns) => ns.map((n) => n.bar)));
  const bars = Math.max(lastLine, chords.length ? chords[chords.length - 1].bar : 0);
  const end = (raw.end ?? {}) as Record<string, unknown>;
  const palette = String(raw.palette ?? 'hybrid');
  for (const d of dynamics) if (!DYN.includes(d.level)) throw new ScoreError(`dynamics bar ${d.bar}: ${d.level}`);
  const ROOM_ALIAS: Record<string, string> = {
    cathedral: 'church',
    vocal: 'plate', stage: 'plate', fantasy: 'shimmer', arena: 'shimmer', ethereal: 'shimmer',
    concert: 'hall',
    'concert hall': 'hall',
    intimate: 'chamber',
    small: 'studio',
  };
  const rawRoom = String(raw.room ?? 'salon').trim().toLowerCase();
  const room = ROOM_ALIAS[rawRoom] ?? rawRoom;
  if (!['dry', 'studio', 'salon', 'chamber', 'hall', 'church', 'plate', 'shimmer'].includes(room)) {
    throw new ScoreError(`room: "${raw.room}" is not dry, studio, salon, chamber, hall, church, cathedral, plate or shimmer`);
  }
  return {
    name: String(raw.cue ?? raw.name ?? 'cue'),
    key,
    keyChanges,
    tempoChanges,
    beatsPerBar,
    beatUnit,
    tempo,
    length: raw.length === undefined ? undefined : Number(raw.length),
    fps: Number(raw.fps ?? 24),
    palette,
    groove: raw.groove === true,
    swing: raw.swing === undefined ? (feel === 'swing' ? 0.16 : undefined) : bounded(raw.swing, [0, 0.35], 'swing'),
    master: raw.master === undefined ? undefined : controls(raw.master, { saturation: unit, stereoWidth: [0, 1.5], reverbMix: unit }, 'master'),
    room,
    loudness,
    sync,
    parts,
    chords,
    lines,
    dynamics,
    bars,
    end: { ring: loop ? false : end.ring !== false, fade: loop ? 0 : Number(end.fade ?? 0.8) },
    cells,
    motifs,
    feel,
    loop,
    ...(loopFrom !== undefined ? { loopFrom } : {}),
    cutsFile: typeof raw.cuts === 'string' ? raw.cuts : undefined,
  };
}

export const DYNAMIC_LEVELS = DYN;
