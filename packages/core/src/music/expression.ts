import { SUSTAINED_INSTRUMENTS, UNPITCHED_INSTRUMENTS } from './mix-profile';
import { type Note, type Part, type Score } from './score';

export const LEVEL: Record<string, number> = { ppp: 26, pp: 36, p: 46, mp: 58, mf: 70, f: 84, ff: 98, fff: 110 };

const posOf = (bpb: number, bar: number, beat = 1) => (bar - 1) * bpb + (beat - 1);
const smoothstep = (u: number) => {
  const c = Math.max(0, Math.min(1, u));
  return c * c * (3 - 2 * c);
};

/** Continuous score dynamic velocity at `beat`: S-curve glides across unmarked section steps unless preceded by an N.C. dramatic break. */
export function velocityAt(score: Score, beat: number): number {
  const bpb = score.beatsPerBar;
  const bar = Math.floor(beat / bpb) + 1;
  const marks = score.dynamics;
  let i = -1;
  for (let k = 0; k < marks.length; k++) if (marks[k].bar <= bar) i = k;
  if (i < 0) return LEVEL.mp;
  const m = marks[i];
  const base = LEVEL[m.level];
  const next = marks[i + 1];
  const prev = i > 0 ? marks[i - 1] : undefined;
  const glideBeats = Math.min(2.5, Math.max(1.5, bpb * 0.65));
  const postLag = glideBeats * 0.3;
  const preLead = glideBeats - postLag;

  if (prev && !prev.hairpin && beat < posOf(bpb, m.bar) + postLag) {
    const prevSilent = score.chords.some((c) => c.bar === m.bar - 1 && c.chord.silent);
    if (!prevSilent) {
      const w = smoothstep((beat - (posOf(bpb, m.bar) - preLead)) / glideBeats);
      return LEVEL[prev.level] + (base - LEVEL[prev.level]) * w;
    }
  }
  if (!next) return base;
  const to = posOf(bpb, next.bar);
  if (!m.hairpin) {
    const preSilent = score.chords.some((c) => c.bar === next.bar - 1 && c.chord.silent);
    if (!preSilent && beat > to - preLead) {
      const w = smoothstep((beat - (to - preLead)) / glideBeats);
      return base + (LEVEL[next.level] - base) * w;
    }
    return base;
  }
  const from = posOf(bpb, m.bar);
  const target = LEVEL[next.level] !== base ? LEVEL[next.level] : base + (m.hairpin === '<' ? 12 : -12);
  const u = smoothstep((beat - from) / Math.max(1, to - from));
  return base + (target - base) * u;
}

export interface PhraseContour {
  start: number;
  peak: number;
  end: number;
}

/**
 * Segments a written melodic line into natural breathing phrases and produces smooth CC11 contours.
 * Confidence scales with dynamic level so quiet lines bloom delicately while f/ff climaxes enter cleanly without dipping.
 */
export function buildPhraseContours(
  ns: Note[],
  part: Part,
  beatOf: (n: Note) => number,
  baseVelAt: (beat: number) => number,
): Map<number, PhraseContour> {
  const out = new Map<number, PhraseContour>();
  const phrases: number[][] = [];
  let cur: number[] = [];
  for (let i = 0; i < ns.length; i++) {
    const n = ns[i];
    if (n.pitch === null || (part.bars && n.bar >= 1 && !part.bars.has(n.bar))) {
      if (cur.length) {
        phrases.push(cur);
        cur = [];
      }
      continue;
    }
    if (cur.length) {
      const prev = ns[cur[cur.length - 1]];
      const gap = beatOf(n) - (beatOf(prev) + prev.dur);
      if (gap >= 0.25 || (prev.gate !== undefined && prev.gate <= 0.65) || (prev.dur >= 1.75 && n.bar > prev.bar)) {
        phrases.push(cur);
        cur = [];
      }
    }
    cur.push(i);
  }
  if (cur.length) phrases.push(cur);

  for (let pi = 0; pi < phrases.length; pi++) {
    const ph = phrases[pi];
    const firstNote = ns[ph[0]];
    const prevPhraseEnd = pi > 0 ? (() => { const pn = ns[phrases[pi - 1][phrases[pi - 1].length - 1]]; return beatOf(pn) + pn.dur; })() : -99;
    const afterRest = (pi === 0 && firstNote.bar > 1) || (beatOf(firstNote) - prevPhraseEnd >= 1.5);
    const avgVel = ph.reduce((s, idx) => s + baseVelAt(beatOf(ns[idx])), 0) / ph.length;
    // Quiet lyrical lines breathe wider (0.85..1.10); loud f/ff passages stay strong and steady (0.93..1.08) with no phrase-start dip.
    const loudBlend = Math.max(0, Math.min(1, (avgVel - 56) / 42));
    const floor = 0.85 + 0.08 * loudBlend;
    const archGain = 0.22 - 0.08 * loudBlend;
    if (ph.length === 1) {
      out.set(ph[0], { start: afterRest ? Math.min(floor, 0.66) : floor + 0.02, peak: Math.min(1.14, floor + archGain + 0.03), end: floor });
      continue;
    }
    let apexPos = 0;
    let bestRank = -1e9;
    for (let k = 0; k < ph.length; k++) {
      const n = ns[ph[k]];
      const rel = k / Math.max(1, ph.length - 1);
      const posBias = 1 - Math.abs(rel - 0.58) * 0.45;
      const rank = (n.pitch ?? 60) + (n.accent ? 4 : 0) + (n.dur >= 1.25 ? 2 : 0) + posBias * 3.5;
      if (rank > bestRank) {
        bestRank = rank;
        apexPos = k;
      }
    }
    const levelAt = (pos: number) => {
      if (pos <= apexPos) {
        const u = apexPos === 0 ? 1 : pos / apexPos;
        return floor + archGain * Math.sin(u * Math.PI * 0.5);
      }
      const span = Math.max(1, ph.length - 1 - apexPos);
      const u = (pos - apexPos) / span;
      return floor + archGain * Math.cos(u * Math.PI * 0.5);
    };
    for (let k = 0; k < ph.length; k++) {
      const n = ns[ph[k]];
      let start = levelAt(Math.max(0, k - 0.35));
      if (k === 0 && afterRest && n.dur >= 0.45) start = Math.min(start, 0.64);
      const mid = levelAt(k);
      const end = levelAt(Math.min(ph.length - 1, k + 0.45));
      const peak = Math.min(1.16, Math.max(start, mid, end) * (k === apexPos || n.dur >= 1.25 ? 1.04 : 1.01));
      out.set(ph[k], { start, peak, end });
    }
  }
  return out;
}

export interface SmoothableNote {
  role: string;
  instrument: string;
  key: number | null;
  vel: number;
  t: number;
  dur: number;
  legato?: boolean;
  doubled?: boolean;
  exprStart?: number;
  exprPeak?: number;
  exprEnd?: number;
}


/**
 * Post-arrangement musical continuity pass:
 * 1) Caps harsh note-to-note velocity cliffs inside the same legato melody phrase.
 * 2) Adds gentle musical swell-ins and exit tapers when backing parts enter or leave mid-piece via bars:.
 * 3) Extends sustained pad chords slightly across contiguous changes so harmonic transitions glide instead of dipping.
 */
export function smoothPartDynamics<T extends SmoothableNote>(
  notes: T[],
  score: Score,
  barAt: (t: number) => number,
): void {
  const byTrack = new Map<string, T[]>();
  for (const n of notes) {
    const k = `${n.role}|${n.instrument}|${n.doubled ? 'd' : 'm'}`;
    const list = byTrack.get(k);
    if (list) list.push(n);
    else byTrack.set(k, [n]);
  }

  for (const list of byTrack.values()) {
    list.sort((a, b) => a.t - b.t);
    const first = list[0];
    const part = score.parts.find((p) => p.role === first.role);
    if (!part) continue;
    const kind = part.texture.kind;
    const sustained = SUSTAINED_INSTRUMENTS.has(first.instrument);

    // 1. Melodic legato continuity: prevent sudden >9 velocity shocks between slurred adjacent notes.
    if (kind === 'line' && !first.doubled) {
      for (let i = 1; i < list.length; i++) {
        const prev = list[i - 1];
        const cur = list[i];
        const gap = cur.t - (prev.t + prev.dur);
        if (gap <= 0.12 && Math.abs(cur.vel - prev.vel) > 9) {
          cur.vel = Math.max(1, Math.min(127, prev.vel + Math.sign(cur.vel - prev.vel) * 9));
        }
      }
    }

    // 2. Mid-piece entrance/exit softening on parts staged with bars: (eliminates mute-button barline slams).
    if (part.bars && kind !== 'line' && !UNPITCHED_INSTRUMENTS.has(part.instrument)) {
      const bars = part.bars;
      // Group notes by bar to identify genuine entrance bars (bar > 1 && !bars.has(bar - 1)) and exit bars (bar < score.bars && !bars.has(bar + 1)).
      const byBar = new Map<number, T[]>();
      for (const n of list) {
        const b = barAt(n.t + 0.015);
        const arr = byBar.get(b);
        if (arr) arr.push(n);
        else byBar.set(b, [n]);
      }
      for (const [b, bn] of byBar.entries()) {
        const isEntrance = b > 1 && !bars.has(b - 1);
        const isExit = b < score.bars && !bars.has(b + 1);
        const prevSilent = score.chords.some((c) => c.bar === b - 1 && c.chord.silent);
        if (isEntrance && !prevSilent) {
          if (sustained && kind === 'pad') {
            for (const n of bn) {
              n.exprStart = Math.min(n.exprStart ?? 0.9, 0.42);
              n.exprPeak = Math.max(n.exprPeak ?? 1.0, 1.02);
              n.exprEnd = n.exprEnd ?? 0.96;
            }
          } else {
            const rampCount = Math.min(3, bn.length);
            for (let k = 0; k < rampCount; k++) {
              const trim = Math.round((1 - k / rampCount) * 8);
              bn[k].vel = Math.max(18, bn[k].vel - trim);
            }
          }
        }
        if (isExit) {
          if (sustained && kind === 'pad') {
            for (const n of bn) {
              n.exprStart = n.exprStart ?? 0.96;
              n.exprPeak = n.exprPeak ?? 1.0;
              n.exprEnd = Math.min(n.exprEnd ?? 0.9, 0.56);
            }
          } else {
            const rampCount = Math.min(2, bn.length);
            for (let k = 0; k < rampCount; k++) {
              const idx = bn.length - 1 - k;
              bn[idx].vel = Math.max(18, bn[idx].vel - (rampCount - k) * 4);
            }
          }
        }
      }
    }

    // 3. Sustained pad harmonic glide: bridge adjacent chord voicings by 38 ms so barlines connect smoothly without cross-chord harmonic mud.
    if (sustained && kind === 'pad') {
      const onsetTimes = [...new Set(list.map((n) => +n.t.toFixed(3)))].sort((a, b) => a - b);
      for (let i = 0; i + 1 < onsetTimes.length; i++) {
        const tCur = onsetTimes[i];
        const tNext = onsetTimes[i + 1];
        for (const n of list) {
          if (Math.abs(n.t - tCur) > 0.005) continue;
          const end = n.t + n.dur;
          if (Math.abs(tNext - end) <= 0.08) n.dur = +(tNext - n.t + 0.038).toFixed(4);
        }
      }
    }
  }
}
