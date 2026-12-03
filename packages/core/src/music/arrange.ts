import { SUSTAINED_INSTRUMENTS, PEDALED_ARP_INSTRUMENTS, UNPITCHED_INSTRUMENTS } from './mix-profile';
import { earCheck } from './diagnostics';
import { buildPhraseContours, smoothPartDynamics, velocityAt } from './expression';
import { pitchName, transposeInKey, voice, type Voicing } from './theory';
import { DYNAMIC_LEVELS, isBedScore, keyAtBar, type Articulation, type Note, type Part, type Score } from './score';

/**
 * From a score in bars to notes in seconds, played like a person: the tempo solved so pinned moments land on their
 * bars, chords voiced under the tune, textures realised, velocities shaped by dynamics, metre and phrase with a little
 * scatter, struck notes a few milliseconds off the grid. Then what a musician would say about it, bar by bar.
 */

export interface PlayedNote {
  articulation?: Articulation;
  gate?: number;
  glideFromPitch?: number;
  glideSec?: number;
  role: string;
  instrument: string;
  /** MIDI pitch; null for an unpitched hit. */
  key: number | null;
  vel: number;
  t: number;
  dur: number;
  /** A cymbal swell: its length in seconds, ending on t + dur. */
  swell?: number;
  /** Connected within a phrase on a sustained soloist/section: skips attack scratch and crossfades smoothly. */
  legato?: boolean;
  /** Optional preceding MIDI pitch for subtle fingered portamento on legato steps. */
  fromKey?: number;
  /** Phrase-ending note: tapers naturally before a breath or rest. */
  phraseEnd?: boolean;
  /** Octave or ensemble reinforcement of a written line. */
  doubled?: boolean;
  /** Crisp rhythmic chord/staccato articulation with tight damper/bow release. */
  crisp?: boolean;
  /** Continuous phrase-level CC11 expression arch (start -> peak -> end, around 0.7..1.25). */
  exprStart?: number;
  exprPeak?: number;
  exprEnd?: number;
  /** Subtle bow-change or tongue re-articulation on accented/repeated/leaping notes in a sustained phrase. */
  rebow?: boolean;
}

export interface TempoSegment {
  fromBeat: number;
  toBeat: number;
  fromTime: number;
  bpm: number;
}

export class TempoMap {
  constructor(readonly segments: TempoSegment[]) {}
  time(beat: number): number {
    const s = this.segments.find((x) => beat < x.toBeat) ?? this.segments[this.segments.length - 1];
    return s.fromTime + ((beat - s.fromBeat) * 60) / s.bpm;
  }
  beat(t: number): number {
    for (const s of this.segments) {
      const end = s.fromTime + ((s.toBeat - s.fromBeat) * 60) / s.bpm;
      if (t < end || s === this.segments[this.segments.length - 1]) return s.fromBeat + ((t - s.fromTime) * s.bpm) / 60;
    }
    return 0;
  }
}

const ROLE_VEL: Record<string, number> = { tune: 16, answer: 6, counter: 5, line: 4, pad: -6, arp: -8, ostinato: -5, dance: -6, bass: -2, strike: -6 };

/** A small seeded generator, so the same score plays the same way every time. */
function rng(seed: string): () => number {
  let h = 1779033703;
  for (let i = 0; i < seed.length; i++) h = Math.imul(h ^ seed.charCodeAt(i), 3432918353) >>> 0;
  return () => {
    h = (h + 0x6d2b79f5) >>> 0;
    let t = h;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface Arrangement {
  notes: PlayedNote[];
  tempo: TempoMap;
  length: number;
  /** Bar starts in seconds (and frames), for timing pictures to the music. */
  beatSheet: { bar: number; time: number; frame: number }[];
  sync: { name: string; at: number; bar: number; beat: number; time: number; errorMs: number; pinned: boolean; hit: string }[];
  report: { sync: string[]; writing: string[]; tune: string[]; ear: string[]; notes: string[] };
}

/** Where a sync point lands: its bar position in beats from bar 1, beat 1. */
const posOf = (bpb: number, bar: number, beat = 1) => (bar - 1) * bpb + (beat - 1);

function pinHint(pins: { at: number; bar?: number; beat?: number; pos: number }[], bpb: number, tempo: number, curStep: number): string {
  const bestFor = (unit: number, lo: number, hi: number) => {
    let best: { pos: number[]; step: number; bpm: number; score: number } | null = null;
    for (let bpm = Math.max(30, Math.floor(lo)); bpm <= Math.min(260, Math.ceil(hi)); bpm += 0.5) {
      const pos: number[] = [];
      let prev = -unit;
      for (let i = 0; i < pins.length; i++) {
        if (pins[i].at === 0) {
          pos.push(0);
          prev = 0;
          continue;
        }
        const raw = Math.round((pins[i].at * bpm) / (60 * unit)) * unit;
        const p = Math.max(prev + unit, unit, raw);
        pos.push(p);
        prev = p;
      }
      const bpms: number[] = [];
      if (pos[0] > 0 && pins[0].at > 0) bpms.push((60 * pos[0]) / pins[0].at);
      for (let i = 1; i < pins.length; i++) bpms.push((60 * (pos[i] - pos[i - 1])) / (pins[i].at - pins[i - 1].at));
      if (!bpms.length || bpms.some((x) => x < 30 || x > 260)) continue;
      let st = 0;
      for (let i = 1; i < bpms.length; i++) st = Math.max(st, Math.abs(bpms[i] / bpms[i - 1] - 1));
      const mean = bpms.reduce((s, x) => s + x, 0) / bpms.length;
      const rank = st + 0.02 * (Math.abs(mean - tempo) / Math.max(30, tempo));
      if (!best || rank < best.score) best = { pos, step: st, bpm: mean, score: rank };
    }
    return best;
  };
  const fmt = (pos: number[]) =>
    pos
      .map((p) => {
        const bar = Math.floor(p / bpb) + 1;
        const beat = (p % bpb) + 1;
        return beat === 1 ? `bar ${bar}` : `bar ${bar} beat ${beat}`;
      })
      .join(', ');
  const parts: string[] = [];
  const byBeat = bestFor(1, tempo * 0.78, tempo * 1.22);
  if (byBeat && byBeat.step < curStep - 0.005 && byBeat.pos.some((p, i) => p !== pins[i].pos)) {
    parts.push(`${fmt(byBeat.pos)} (~${Math.round(byBeat.bpm)} bpm, ${(byBeat.step * 100).toFixed(1)}% step)`);
  }
  if (pins.every((p) => (p.beat ?? 1) === 1)) {
    const byBar = bestFor(bpb, tempo * 0.65, tempo * 1.45);
    if (byBar && byBar.step < curStep - 0.008 && byBar.pos.some((p, i) => p !== pins[i].pos) && (!byBeat || fmt(byBar.pos) !== fmt(byBeat.pos))) {
      parts.push(`downbeats at tempo ${Math.round(byBar.bpm)}: ${fmt(byBar.pos)} (${(byBar.step * 100).toFixed(1)}% step)`);
    }
  }
  return parts.length ? ` Nearby lower-step pins: ${parts.join('; or ')}.` : '';
}

export function solveTempo(score: Score): { map: TempoMap; lines: string[] } {
  const bpb = score.beatsPerBar;
  const pins = score.sync.filter((s) => s.bar !== undefined).map((s) => ({ ...s, pos: posOf(bpb, s.bar!, s.beat ?? 1) })).sort((a, b) => a.pos - b.pos);
  const lines: string[] = [];
  for (let i = 1; i < pins.length; i++) {
    if (pins[i].pos <= pins[i - 1].pos || pins[i].at <= pins[i - 1].at) throw new Error(`sync: "${pins[i].name}" (bar ${pins[i].bar}, ${pins[i].at} s) must come after "${pins[i - 1].name}" (bar ${pins[i - 1].bar}, ${pins[i - 1].at} s) in both bars and seconds`);
  }
  const segs: TempoSegment[] = [];
  if (!pins.length) {
    let minBeat = 0;
    if (!score.loop) {
      for (const ns of Object.values(score.lines)) {
        for (const n of ns) {
          if (n.pitch !== null && n.bar === 0) minBeat = Math.min(minBeat, posOf(bpb, 0, n.beat));
        }
      }
    }
    const tChanges = score.tempoChanges?.length ? score.tempoChanges : [{ bar: 1, tempo: score.tempo }];
    const baseTempoAt = (beat: number) => {
      const bar = Math.max(1, Math.floor(beat / bpb) + 1);
      let bpm = tChanges[0].tempo;
      for (const tc of tChanges) if (tc.bar <= bar) bpm = tc.tempo;
      return bpm;
    };
    const pts: { beat: number; bpm: number }[] = [];
    for (const tc of tChanges) {
      if (tc.bar > 1) pts.push({ beat: posOf(bpb, tc.bar), bpm: tc.tempo });
    }
    if (!score.loop && score.bars >= 8) {
      // Natural human phrase breathing on standalone cues: gentle 2% cadential ease at midpoint/N.C. and warm final-bar settle.
      const breathBars = new Set<number>();
      if (score.bars >= 12) breathBars.add(Math.floor(score.bars / 2));
      for (const cs of score.chords) {
        if (cs.chord.silent && cs.bar >= 4 && cs.bar < score.bars) breathBars.add(cs.bar);
      }
      for (const bb of [...breathBars].sort((a, b) => a - b)) {
        const bEnd = posOf(bpb, bb + 1);
        const baseBpm = baseTempoAt(bEnd - 1.5);
        pts.push({ beat: bEnd - 1.5, bpm: baseBpm * 0.98 });
        pts.push({ beat: bEnd, bpm: baseTempoAt(bEnd) });
      }
      const finalStart = posOf(bpb, score.bars);
      const endBpm = baseTempoAt(finalStart);
      pts.push({ beat: finalStart, bpm: endBpm * 0.962 });
      pts.push({ beat: finalStart + Math.max(1, bpb * 0.5), bpm: endBpm * 0.92 });
    }
    pts.sort((a, b) => a.beat - b.beat);
    if (pts.length) {
      let curBeat = minBeat;
      let curTime = 0;
      let curBpm = tChanges[0].tempo;
      for (const pt of pts) {
        if (pt.beat <= curBeat + 1e-6) {
          curBpm = pt.bpm;
          continue;
        }
        segs.push({ fromBeat: curBeat, toBeat: pt.beat, fromTime: curTime, bpm: curBpm });
        curTime += (60 * (pt.beat - curBeat)) / curBpm;
        curBeat = pt.beat;
        curBpm = pt.bpm;
      }
      segs.push({ fromBeat: curBeat, toBeat: Infinity, fromTime: curTime, bpm: curBpm });
    } else {
      segs.push({ fromBeat: minBeat, toBeat: Infinity, fromTime: 0, bpm: tChanges[0].tempo });
    }
  }
  else {
    const first = pins[0];
    if (first.pos === 0) segs.push({ fromBeat: 0, toBeat: 0, fromTime: first.at, bpm: score.tempo });
    else segs.push({ fromBeat: 0, toBeat: first.pos, fromTime: 0, bpm: (60 * first.pos) / first.at });
    for (let i = 1; i < pins.length; i++) segs.push({ fromBeat: pins[i - 1].pos, toBeat: pins[i].pos, fromTime: pins[i - 1].at, bpm: (60 * (pins[i].pos - pins[i - 1].pos)) / (pins[i].at - pins[i - 1].at) });
    const last = pins[pins.length - 1];
    segs.push({ fromBeat: last.pos, toBeat: Infinity, fromTime: last.at, bpm: segs.length > 1 && segs[segs.length - 1].toBeat > 0 ? segs[segs.length - 1].bpm : score.tempo });
  }
  const real = segs.filter((s) => s.toBeat > s.fromBeat);
  const barOf = (beat: number) => Math.max(1, Math.floor(beat / bpb) + 1);
  const described = pins.length
    ? real.map((s) => `${s.bpm.toFixed(2)} bpm (bars ${barOf(s.fromBeat)}-${Number.isFinite(s.toBeat) ? barOf(s.toBeat - 1) : 'end'})`)
    : [`${score.tempo.toFixed(2)} bpm (bars 1-end)`];
  let step = 0;
  if (pins.length) {
    for (let i = 1; i < real.length; i++) step = Math.max(step, Math.abs(real[i].bpm / real[i - 1].bpm - 1));
  }
  const hint = pins.length && step > 0.03 ? pinHint(pins, bpb, score.tempo, step) : '';
  lines.push(`${described.join(', ')}${pins.length && real.length > 1 ? `; largest step ${(step * 100).toFixed(1)}%${step > 0.03 ? ', past the 2-3% a listener notices: move a pin by a beat or a bar' : ''}` : ''}.${hint}`);
  const off = pins.length ? real.filter((s) => Math.abs(s.bpm / score.tempo - 1) > 0.15) : [];
  if (off.length) lines.push(`The pins pull the tempo far from the ${score.tempo} bpm written (${off.map((s) => s.bpm.toFixed(0)).join(', ')}): choose bars that fit the moments, or another tempo.`);
  return { map: new TempoMap(segs.filter((s) => s.toBeat > s.fromBeat || s.toBeat === Infinity)), lines };
}


export function arrange(score: Score, opts: { ranges?: Record<string, [number, number]>; palette?: string[] } = {}): Arrangement {
  const bpb = score.beatsPerBar;
  const { map, lines: syncLines } = solveTempo(score);
  const rand = rng(score.name);
  const gauss = () => (rand() + rand() + rand() - 1.5) * 2;
  const notes: PlayedNote[] = [];
  const pinnedTimes = score.sync.filter((s) => s.bar !== undefined).map((s) => s.at);
  const onPin = (t: number) => pinnedTimes.some((p) => Math.abs(p - t) < 0.002);
  const tune = score.lines.tune ?? [];
  const beatOf = (n: Note) => posOf(bpb, n.bar, n.beat);

  const isCompound = score.beatUnit === 8 && bpb % 3 === 0;
  const isSecondaryStrong = (inBar: number) => {
    if (isCompound) return inBar > 0.5 && Math.abs(inBar % 3) < 1e-6;
    if (bpb === 5) return Math.abs(inBar - 3) < 1e-6;
    if (bpb === 7) return Math.abs(inBar - 2) < 1e-6 || Math.abs(inBar - 4) < 1e-6;
    return bpb % 2 === 0 && Math.abs(inBar - bpb / 2) < 1e-6;
  };
  const humanVel = (role: string, kind: string, beat: number) => {
    const inBar = ((beat % bpb) + bpb) % bpb;
    // Singing melodic lines keep smooth breath continuity across subdivisions; accompaniment grooves keep crisp metric bounce.
    const metre = kind === 'line'
      ? (inBar < 1e-6 ? 2 : isSecondaryStrong(inBar) ? 1 : Math.abs(inBar - Math.round(inBar)) > 1e-6 ? -1 : 0)
      : (inBar < 1e-6 ? 4 : isSecondaryStrong(inBar) ? 2 : Math.abs(inBar - Math.round(inBar)) > 1e-6 ? -2 : 0);
    const phrase = (kind === 'line' ? 3 : 4) * Math.sin(Math.PI * ((((beat % (4 * bpb)) + 4 * bpb) % (4 * bpb)) / (4 * bpb)));
    const jitter = kind === 'line' ? Math.round((rand() - 0.5) * 2) : Math.round((rand() - 0.5) * 4);
    const v = velocityAt(score, Math.max(0, beat)) + (ROLE_VEL[role] ?? ROLE_VEL[kind] ?? 0) + metre + phrase + jitter;
    return Math.max(1, Math.min(127, Math.round(v)));
  };
  const byRole = new Map(score.parts.map(p => [p.role, p]));
  const gates: Partial<Record<Articulation, number>> = { spiccato: 0.36, staccato: 0.42, mute: 0.36, pizz: 0.38, marcato: 0.78, legato: 1 };
  const feelBeat = (b: number, swing = score.swing) => {
    if (swing === undefined && score.feel === 'straight') return b;
    const whole = Math.floor(b);
    const frac = b - whole;
    if (frac <= 1e-6 || frac >= 1 - 1e-6) return b;
    const ratio = 0.5 + (swing ?? 0.05);
    return whole + (frac < 0.5 ? frac * 2 * ratio : ratio + (frac - 0.5) * 2 * (1 - ratio));
  };
  const place = (
    role: string,
    instrument: string,
    key: number | null,
    beat: number,
    beats: number,
    kind: string,
    extra: {
      articulation?: Articulation;
      glideFromPitch?: number;
      glideSec?: number;
      simultaneous?: boolean;
      gate?: number;
      velDelta?: number;
      offsetSec?: number;
      legato?: boolean;
      fromKey?: number;
      phraseEnd?: boolean;
      nextLegato?: boolean;
      pedalSec?: number;
      doubled?: boolean;
      crisp?: boolean;
      exprStart?: number;
      exprPeak?: number;
      exprEnd?: number;
      rebow?: boolean;
    } = {},
  ) => {
    const part = byRole.get(role);
    const articulation = extra.articulation ?? part?.articulation;
    const effGate = extra.gate ?? (articulation && gates[articulation]) ?? (extra.phraseEnd && beats >= 1 ? 0.93 : 1);
    const b0 = kind === 'pattern' ? beat : feelBeat(beat, part?.swing);
    const b1 = kind === 'pattern' ? beat + beats * effGate : feelBeat(beat + beats * effGate, part?.swing);
    let t = map.time(b0) + (extra.offsetSec ?? 0);
    const end = map.time(b1) + (extra.offsetSec ?? 0);
    const sustained = SUSTAINED_INSTRUMENTS.has(instrument);
    if (!onPin(t) && !extra.simultaneous && kind !== 'pattern') {
      // Shared orchestra conductor pocket (same micro-groove per beat across all parts) + sectional seating offsets.
      const beatIdx = Math.round(beat * 4);
      const pocketSec = Math.sin(beatIdx * 0.37) * 0.0018;
      const micro = Math.max(-0.0015, Math.min(0.0015, gauss() * 0.0007));
      if (kind === 'line') {
        const apexLean = (extra.exprPeak ?? 1) > 1.12 ? 0.0025 : 0;
        t += pocketSec + (sustained ? (extra.legato ? -0.008 : beats * effGate < 0.45 ? -0.005 : -0.011) : 0) + apexLean + micro;
      } else if (kind === 'pad') {
        // Slow-attack pads pre-roll 14 ms so harmonic changes bloom right on the downbeat instead of dragging behind fast rhythms.
        t += pocketSec + (sustained ? -0.014 : 0.003) + micro;
      } else if (instrument === 'spiccato' || instrument === 'pizzicato') {
        // Bow-bounce and finger-pluck transients peak ~55-90 ms into the sample; -11 ms pre-roll locks their attack meat dead-on with drums & piano.
        t += pocketSec - 0.011 + micro * 0.7;
      } else if (instrument === 'bass') {
        t += pocketSec - 0.009 + micro * 0.5;
      } else if (kind === 'ostinato' || kind === 'dance' || instrument === 'harpsichord' || instrument === 'marimba') {
        t += pocketSec - 0.002 + micro * 0.8;
      } else {
        // Drums, timpani, piano, harp anchor dead-tight on the conductor pocket so downbeats snap together as one ensemble.
        t += pocketSec + micro * 0.5;
      }
    }
    const bite = articulation === 'marcato' && !extra.articulation ? 5 : 0;
    const v = Math.max(1, Math.min(127, humanVel(role, kind, beat) + (extra.velDelta ?? 0) + bite));
    const overlap = (articulation && effGate < .8) || kind === 'pattern' ? 0 : extra.pedalSec !== undefined
      ? extra.pedalSec
      : sustained && extra.nextLegato
        ? 0.052
        : sustained && effGate >= 0.92 && !extra.phraseEnd
          ? 0.028
          : 0;
    notes.push({
      role,
      instrument,
      key,
      vel: v,
      ...(articulation && { articulation }),
      ...(effGate < 1 && { gate: effGate }),
      ...(extra.glideFromPitch !== undefined && { glideFromPitch: extra.glideFromPitch, glideSec: extra.glideSec }),
      t: Math.max(0, t),
      dur: Math.max(0.04, end - t + overlap),
      ...(extra.legato || articulation === 'legato' ? { legato: true } : {}),
      ...(extra.fromKey !== undefined ? { fromKey: extra.fromKey } : {}),
      ...(extra.phraseEnd ? { phraseEnd: true } : {}),
      ...(extra.doubled ? { doubled: true } : {}),
      ...(extra.crisp || effGate <= 0.48 ? { crisp: true } : {}),
      ...(extra.exprStart !== undefined ? { exprStart: +extra.exprStart.toFixed(3) } : {}),
      ...(extra.exprPeak !== undefined ? { exprPeak: +extra.exprPeak.toFixed(3) } : {}),
      ...(extra.exprEnd !== undefined ? { exprEnd: +extra.exprEnd.toFixed(3) } : {}),
      ...(extra.rebow ? { rebow: true } : {}),
    });
  };

  const fold = (instrument: string, p: number) => {
    const r = opts.ranges?.[instrument];
    if (!r) return p;
    while (p < r[0]) p += 12;
    while (p > r[1]) p -= 12;
    return p;
  };

  // Lines: the tune, the answer, counter-melody and any other written line, shaped into breathing phrases.
  for (const [role, ns] of Object.entries(score.lines)) {
    const part = score.parts.find((p) => p.role === role)!;
    const sustained = SUSTAINED_INSTRUMENTS.has(part.instrument);
    const phraseCurve = buildPhraseContours(ns, part, beatOf, (bt) => velocityAt(score, Math.max(0, bt)));
    let prevPitched: Note | null = null;
    for (let idx = 0; idx < ns.length; idx++) {
      const n = ns[idx];
      if (n.pitch === null) {
        prevPitched = null;
        continue;
      }
      if (part.bars && n.bar >= 1 && !part.bars.has(n.bar)) {
        prevPitched = null;
        continue;
      }
      const rawBeat = beatOf(n);
      const b = score.loop && rawBeat < 0 ? rawBeat + score.bars * bpb : rawBeat;
      const next = ns[idx + 1];
      const nextRaw = next && next.pitch !== null ? beatOf(next) : 9999;
      const nextBeat = score.loop && nextRaw < 0 ? nextRaw + score.bars * bpb : nextRaw;
      const prevBeat = prevPitched ? (score.loop && beatOf(prevPitched) < 0 ? beatOf(prevPitched) + score.bars * bpb : beatOf(prevPitched)) : -9999;
      const gapFromPrev = prevPitched ? b - (prevBeat + prevPitched.dur) : 99;
      const gapToNext = next && next.pitch !== null ? nextBeat - (b + n.dur) : 99;
      const stepFromPrev = prevPitched ? Math.abs(n.pitch - prevPitched.pitch!) : 99;
      const stepToNext = next && next.pitch !== null ? Math.abs(next.pitch - n.pitch) : 99;
      const legato = sustained && prevPitched !== null && gapFromPrev >= -0.05 && gapFromPrev <= 0.05 && (prevPitched.gate ?? 1) >= 0.72 && n.grace === undefined && stepFromPrev <= 12;
      const nextLegato = sustained && next !== undefined && next.pitch !== null && gapToNext >= -0.05 && gapToNext <= 0.05 && (n.gate ?? 1) >= 0.72 && next.grace === undefined && stepToNext <= 12;
      const isCrispLine = n.gate !== undefined && n.gate <= 0.65;
      const phraseEnd = gapToNext >= 0.15 || isCrispLine || (n.dur >= 1.75 && next !== undefined && next.bar > n.bar);
      const rebow = legato && (stepFromPrev === 0 || Boolean(n.accent) || stepFromPrev >= 5 || Math.abs(b % bpb) < 0.015);
      const pCurve = phraseCurve.get(idx);
      let mainBeat = b;
      let mainDur = n.dur;
      const writtenKey = n.pitch + part.octave * 12;
      if (n.grace !== undefined) {
        const gDur = Math.min(0.14, n.dur * 0.25);
        place(role, part.instrument, n.grace + part.octave * 12, b, gDur, 'line', { velDelta: -5, gate: 0.98, nextLegato: sustained });
        mainBeat = b + gDur;
        mainDur = Math.max(0.05, n.dur - gDur);
      }
      // Cantabile damper-pedal connection on piano/vibraphone/harp melodies: chord tones bloom gently across the harmony; steps finger-legato by 55ms.
      let pedalSec: number | undefined;
      if (!sustained && !isCrispLine && (part.instrument === 'piano' || part.instrument === 'vibraphone' || part.instrument === 'harp' || part.instrument === 'kalimba')) {
        if (gapToNext <= 0.05 && stepToNext >= 2) {
          const cs = score.chords.find((c) => {
            const c0 = posOf(bpb, c.bar, c.beat);
            return mainBeat >= c0 - 1e-6 && mainBeat < c0 + c.dur - 1e-6;
          });
          const chordEndSec = cs ? map.time(posOf(bpb, cs.bar, cs.beat) + cs.dur) : map.time(mainBeat + mainDur);
          const noteEndSec = map.time(feelBeat(mainBeat + mainDur * (n.gate ?? 1)));
          pedalSec = Math.max(0.08, Math.min(0.45, chordEndSec - noteEndSec + 0.03));
        } else if (gapToNext <= 0.05) {
          pedalSec = 0.055;
        }
      }
      const contourTrim = writtenKey <= 69 ? 2 : writtenKey >= 80 ? -2 : 0;
      const fromKey = legato && stepFromPrev >= 1 && stepFromPrev <= 7 ? prevPitched!.pitch! + part.octave * 12 : undefined;
      const velBoost = (n.accent ? 5 : 0) + contourTrim + (phraseEnd && mainDur >= 1.25 ? -2 : 0);
      const chordMember = [ns[idx - 1], next].some(other => other && other.bar === n.bar && other.beat === n.beat);
      place(role, part.instrument, writtenKey, mainBeat, mainDur, 'line', {
        simultaneous: chordMember,
        articulation: n.articulation, glideFromPitch: n.glideFromPitch === undefined ? undefined : n.glideFromPitch + part.octave * 12, glideSec: n.glideSec,
        gate: n.gate,
        velDelta: velBoost,
        legato: n.grace !== undefined ? sustained : legato,
        fromKey: n.grace !== undefined && sustained ? n.grace + part.octave * 12 : fromKey,
        phraseEnd,
        nextLegato,
        pedalSec,
        crisp: isCrispLine,
        ...(pCurve && sustained ? { exprStart: pCurve.start, exprPeak: pCurve.peak, exprEnd: pCurve.end } : {}),
        ...(rebow ? { rebow: true } : {}),
      });
      // Explicit octave/instrument doubling, or warm concert-piano lower-octave body on high f/ff singing notes.
      const baseDynVel = velocityAt(score, mainBeat);
      const dbl = part.double;
      if (dbl && (!dbl.bars || dbl.bars.has(n.bar)) && (!dbl.onlyLoud || baseDynVel >= 80)) {
        // Route self-unison violin doubling (`tune: violin` + `double: violin`) to lush `strings` section silk so two solo steel takes never phase-comb;
        // and when `double: climax` auto-doubles a soloist, pair with its complementary chamber/orchestral partner (e.g. violin -> cello -1oct, woodwind -> cello/strings -1oct, cello/horn/bassoon -> violin +1oct) so voices fuse warmly instead of muddying mid-range.
        const palHas = (inst: string) => !opts.palette || opts.palette.length === 0 || opts.palette.includes(inst);
        let dblInst = dbl.instrument === 'violin' && part.instrument === 'violin' && dbl.octave === 0 && dbl.steps === undefined
          ? 'strings'
          : dbl.instrument;
        let effDblOct = dbl.octave;
        if (dbl.onlyLoud && dbl.instrument === part.instrument && dbl.steps === undefined && dbl.octave === -1) {
          if (part.instrument === 'violin' && palHas('cello')) {
            dblInst = 'cello';
          } else if ((part.instrument === 'flute' || part.instrument === 'oboe' || part.instrument === 'clarinet') && (palHas('cello') || palHas('strings'))) {
            dblInst = palHas('cello') ? 'cello' : 'strings';
          } else if ((part.instrument === 'cello' || part.instrument === 'horn' || part.instrument === 'bassoon') && writtenKey <= 64 && palHas('violin')) {
            dblInst = 'violin';
            effDblOct = 1;
          }
        }
        const dSust = SUSTAINED_INSTRUMENTS.has(dblInst);
        const curKey = keyAtBar(score, Math.max(1, n.bar));
        let rawDKey = dbl.steps !== undefined
          ? transposeInKey(writtenKey, dbl.steps, curKey) + effDblOct * 12
          : writtenKey + effDblOct * 12;
        if (dblInst === 'violin' && rawDKey > 84) rawDKey -= 12;
        if (dbl.steps !== undefined) {
          const activeCs = score.chords.find((c) => {
            const c0 = posOf(bpb, c.bar, c.beat);
            return mainBeat >= c0 - 1e-6 && mainBeat < c0 + c.dur - 1e-6;
          });
          if (activeCs && !activeCs.chord.silent) {
            const clashWithChord = [activeCs.chord.root, activeCs.chord.bass].some((pc) => {
              const diff = (((rawDKey % 12) - pc) + 12) % 12;
              return diff === 1;
            });
            if (clashWithChord) rawDKey = transposeInKey(rawDKey, dbl.steps < 0 ? -1 : 1, curKey);
          }
        }
        const dKey = fold(dblInst, rawDKey);
        if (dKey !== writtenKey || dblInst !== part.instrument) {
          const dFrom = fromKey !== undefined && dSust
            ? fold(dblInst, (dbl.steps !== undefined ? transposeInKey(fromKey, dbl.steps, curKey) : fromKey) + effDblOct * 12)
            : undefined;
          place(role, dblInst, dKey, mainBeat, mainDur, 'line', {
            simultaneous: chordMember,
            articulation: n.articulation, glideFromPitch: n.glideFromPitch === undefined ? undefined : dKey - n.pitch + n.glideFromPitch, glideSec: n.glideSec,
            gate: n.gate,
            velDelta: velBoost - (dblInst === part.instrument && dbl.steps === undefined ? 14 : 6),
            legato: dSust && (n.grace !== undefined || legato),
            fromKey: dFrom,
            phraseEnd,
            nextLegato: dSust && nextLegato,
            offsetSec: dblInst === part.instrument ? 0.004 : 0.008,
            doubled: true,
            ...(pCurve && dSust ? { exprStart: pCurve.start, exprPeak: pCurve.peak, exprEnd: pCurve.end } : {}),
            ...(rebow && dSust ? { rebow: true } : {}),
          });
        }
      } else if (!dbl && role === 'tune' && part.instrument === 'piano' && writtenKey >= 74 && baseDynVel >= 86 && (mainDur >= 1 || n.accent)) {
        const thumbKey = fold('piano', writtenKey - 12);
        if (thumbKey < writtenKey) {
          place(role, 'piano', thumbKey, mainBeat, mainDur, 'line', {
            gate: n.gate,
            velDelta: velBoost - 20,
            phraseEnd,
            offsetSec: 0.005,
            doubled: true,
          });
        }
      }
      prevPitched = n;
    }
  }

  // Chords voiced under the tune, each moving as little as it can from the one before.
  // The highest place the accompaniment may reach in a span: a fifth under the tune's top and under its lowest note too.
  const isBed = isBedScore(score);
  const ceilingIn = (from: number, to: number) => {
    let top = -1;
    let low = 999;
    for (const n of tune) {
      const b = beatOf(n);
      if (n.pitch !== null && b < to && b + n.dur > from) {
        top = Math.max(top, n.pitch);
        low = Math.min(low, n.pitch);
      }
    }
    return top < 0 ? (isBed ? 67 : 76) : Math.min(top - 7, low - 3);
  };
  // Pitch classes a semitone under the tune's notes of a beat or more in a span: chord colour there would rub.
  const heldBy = (from: number, to: number) => tune.filter((n) => n.pitch !== null && n.dur >= 1 && beatOf(n) < to && beatOf(n) + n.dur > from).map((n) => (n.pitch! + 11) % 12);
  const voicings: Voicing[] = [];
  const openVoicings: Voicing[] = [];
  let prev: Voicing | undefined;
  let prevOpen: Voicing | undefined;
  for (const c of score.chords) {
    const from = posOf(bpb, c.bar, c.beat);
    const top = ceilingIn(from, from + c.dur);
    const avoid = heldBy(from, from + c.dur);
    const v = voice(c.chord, { top, voices: 3, prev, avoid });
    const vo = voice(c.chord, { top: top + 4, voices: 3, prev: prevOpen, avoid, open: true });
    voicings.push(v);
    openVoicings.push(vo);
    if (!c.chord.silent) {
      prev = v;
      prevOpen = vo;
    }
  }
  // Accompaniment goes where its instrument can play it, by octaves; written lines stay as written and are reported.
  const fitUnder = (instrument: string, rawP: number, ceil: number) => {
    let p = fold(instrument, rawP);
    const r = opts.ranges?.[instrument];
    while (p > ceil && (!r || p - 12 >= r[0])) p -= 12;
    return p;
  };
  const hasBass = score.parts.some((p) => p.texture.kind === 'bass' || p.role === 'bass' || p.instrument === 'bass');
  // Track active rhythmic backing parts per bar so layered engines stay spacious instead of tangling in mid-range.
  const activeRhythmByBar = new Map<number, string[]>();
  for (const p of score.parts) {
    if (p.texture.kind !== 'arp' && p.texture.kind !== 'ostinato' && p.texture.kind !== 'dance') continue;
    for (let br = 1; br <= score.bars; br++) {
      if (!p.bars || p.bars.has(br)) {
        const list = activeRhythmByBar.get(br) ?? [];
        list.push(p.role);
        activeRhythmByBar.set(br, list);
      }
    }
  }
  for (const part of score.parts) {
    const tx = part.texture;
    if (tx.kind === 'line') continue;
    const inBars = (bar: number) => !part.bars || part.bars.has(bar);
    const backingStackRank = (bar: number) => {
      const list = activeRhythmByBar.get(bar);
      if (!list || list.length <= 1) return 0;
      const idx = list.indexOf(part.role);
      return idx > 0 ? idx : 0;
    };
    // A drum has no pitch: a texture on it is one stroke where a pitched part would sound a note or a chord.
    const drum = UNPITCHED_INSTRUMENTS.has(part.instrument);
    const shift = part.octave * 12;
    if (tx.kind === 'pattern') {
      let cursor = 0;
      for (let bar = 1; bar <= score.bars; bar++) {
        if (!inBars(bar)) continue;
        const row = tx.bars[cursor++ % tx.bars.length];
        if (row.length * tx.step > bpb + 1e-6) throw new Error(`${part.role} bar ${bar}: pattern exceeds ${bpb} beats`);
        for (let i = 0; i < row.length; i++) {
          const hit = row[i];
          if (hit === '.') continue;
          const accent = hit === 'X' || hit === '>';
          const beat = posOf(bpb, bar) + tx.step * (i + (i % 2) * (part.swing ?? score.swing ?? 0));
          const pitch = tx.pitch ?? (drum ? null : 60);
          place(part.role, part.instrument, pitch === null ? null : fold(part.instrument, pitch + shift), beat,
            tx.step * (hit === 'o' ? 2.2 : 1), 'pattern', { articulation: hit === 'o' ? 'open' : accent ? 'marcato' : undefined,
              gate: hit === 'o' || accent ? 1 : undefined, velDelta: accent ? 12 : hit === 'g' || hit === '-' ? -14 : 0 });
        }
      }
      continue;
    }
    let held: PlayedNote[] = [];
    score.chords.forEach((c, ci) => {
      if (!inBars(c.bar) || c.chord.silent) {
        held = [];
        return;
      }
      const useOpen = ('open' in tx && tx.open) === true;
      const v = useOpen ? openVoicings[ci] : voicings[ci];
      const from = posOf(bpb, c.bar, c.beat);
      const to = from + c.dur;
      const dynVel = velocityAt(score, from);
      const safeCeil = ceilingIn(from, to);
      const avoidPcs = heldBy(from, to);
      if (tx.kind === 'pad' && !drum) {
        const denseMidBacking = hasBass && (activeRhythmByBar.get(c.bar)?.length ?? 0) >= 2;
        const padUpper = denseMidBacking && v.upper.length > 2 ? [v.upper[0], v.upper[v.upper.length - 1]] : v.upper;
        const pitches = [...(hasBass ? [] : [v.bass]), ...padUpper].map((p) => fitUnder(part.instrument, p + shift, safeCeil));
        const next: PlayedNote[] = [];
        for (const p of pitches) {
          // A tone the chords share is held over, not struck again.
          const tie = held.find((h) => h.key === p);
          if (tie) {
            tie.dur = map.time(to) - tie.t + 0.05;
            next.push(tie);
          } else {
            const before = notes.length;
            place(part.role, part.instrument, p, from, c.dur, 'pad');
            next.push(notes[before]);
          }
        }
        held = next;
      } else if (tx.kind === 'arp') {
        let tones: (number | null)[];
        if (drum) {
          tones = [null];
        } else if (useOpen) {
          const fifth = c.chord.intervals[2] ?? 7;
          const rawOpen = [v.bass, v.bass + fifth, ...v.upper]
            .map((p) => fitUnder(part.instrument, p + shift, safeCeil))
            .filter((p, idx) => idx === 0 || !avoidPcs.includes(((p % 12) + 12) % 12));
          tones = [...new Set(rawOpen)].sort((a, b) => a - b);
          if (!tones.length) tones = [fitUnder(part.instrument, v.bass + shift, safeCeil)];
        } else {
          tones = [v.bass + 12 * (v.bass < 40 ? 1 : 0), ...v.upper].map((p) => fitUnder(part.instrument, p + shift, safeCeil));
        }
        let k = Math.round((from % bpb) / tx.unit);
        const events: { b: number; p: number | null; accent: number }[] = [];
        for (let b = from; b < to - 1e-6; b += tx.unit, k++) {
          const idx = tx.pattern[k % tx.pattern.length];
          const p = tones[((idx % tones.length) + tones.length) % tones.length];
          const inBeat = (b - from) % 1;
          const accent = Math.abs(b % bpb) < 1e-6 ? 5 : Math.abs(inBeat) < 1e-6 ? 1 : -4;
          events.push({ b, p, accent });
        }
        const pedaled = PEDALED_ARP_INSTRUMENTS.has(part.instrument);
        const topTone = tones.reduce<number>((m, x) => (x !== null && x > m ? x : m), -1);
        events.forEach((ev, idx) => {
          let span: number;
          if (pedaled && ev.p !== null) {
            const nextSame = events.slice(idx + 1).find((x) => x.p === ev.p)?.b ?? to;
            span = Math.min(3.5, Math.max(tx.unit * 1.15, Math.min(nextSame - ev.b - 0.03, to - ev.b + 0.08)));
          } else {
            span = Math.min(tx.unit <= 0.5 ? tx.unit * 1.15 : tx.unit * 1.45, to - ev.b + 0.12);
          }
          // Concert pianist voicing: top arp voice projects warmly while inner chord tones stay velvety soft.
          const voiceSpread = pedaled && ev.p !== null ? (ev.p === topTone ? 5 : ev.p === tones[0] ? 2 : -4) : 0;
          const stackTrim = backingStackRank(c.bar) * -4;
          place(part.role, part.instrument, ev.p, ev.b, span, 'arp', { velDelta: ev.accent + voiceSpread + stackTrim - (dynVel <= 48 && Math.abs(ev.b % 1) > 1e-6 ? 3 : 0) });
          // Warm concert left-hand thumb anchor on bar downbeats when dynamics open to f/ff.
          if (!drum && ev.p !== null && dynVel >= 82 && Math.abs(ev.b % bpb) < 1e-6 && !hasBass) {
            const lowThumb = fold(part.instrument, ev.p - 12);
            if (lowThumb < ev.p) place(part.role, part.instrument, lowThumb, ev.b, span, 'arp', { velDelta: ev.accent - 6, offsetSec: 0.004, doubled: true });
          }
        });
      } else if (tx.kind === 'ostinato') {
        const fifth = c.chord.intervals[2] ?? 7;
        const isBassPart = part.role === 'bass' || part.instrument === 'bass';
        const bassCeil = tx.pattern === 'octave' ? Math.min(safeCeil - 8, 41) : Math.min(safeCeil - 6, 46);
        const lowRoot = drum ? null : fitUnder(part.instrument, v.bass + (isBassPart ? 0 : 12) + shift, isBassPart ? bassCeil : safeCeil);
        const highOct = drum || lowRoot === null ? null : fold(part.instrument, lowRoot + 12);
        const rawPool = drum
          ? [null]
          : tx.pattern === 'octave'
            ? [lowRoot!, highOct!]
            : isBassPart
              ? [lowRoot!, fold(part.instrument, lowRoot! + fifth)]
              : [...new Set([v.bass + 12, v.bass + 12 + fifth, ...v.upper].map((p) => fitUnder(part.instrument, p + shift, safeCeil)))].sort((a, b) => a - b);
        const pool: (number | null)[] = rawPool.length ? rawPool : [fitUnder(part.instrument, v.bass + 12 + shift, safeCeil)];
        const steps = tx.steps ?? (
          tx.pattern === 'gallop' ? [tx.unit, tx.unit * 0.5, tx.unit * 0.5]
          : tx.pattern === 'tresillo' ? [tx.unit * 1.5, tx.unit * 1.5, tx.unit]
          : [tx.unit]
        );
        let b = from;
        let k = 0;
        while (b < to - 1e-6) {
          const step = Math.min(steps[k % steps.length], to - b);
          const stepInCell = k % steps.length;
          const p = tx.pattern === 'octave'
            ? pool[k % pool.length]
            : tx.pattern === 'broken'
              ? pool[k % pool.length]
              : steps.length > 1
                ? (stepInCell === 0 ? pool[0] : pool[Math.min(pool.length - 1, ((stepInCell - 1) % Math.max(1, pool.length - 1)) + (pool.length > 1 ? 1 : 0))])
                : pool[k % Math.min(2, pool.length)];
          const inBar = b % bpb;
          const onPrimary = inBar < 1e-6 || isSecondaryStrong(inBar);
          const onCellHead = stepInCell === 0;
          const phraseTurn = c.bar % 4 === 0 && inBar >= bpb - 1.5 ? 2 : 0;
          const bowAlt = k % 2 === 1 ? -2 : 0;
          const velDelta = (tx.pattern === 'octave'
            ? (k % 2 === 0 ? (onPrimary ? 7 : 3) : 1)
            : onPrimary ? 8 : onCellHead ? 4 : -3 + bowAlt) + phraseTurn - backingStackRank(c.bar) * 3;
          const gate = tx.pattern === 'octave'
            ? (k % 2 === 0 ? 0.72 : 0.60)
            : onPrimary || onCellHead ? 0.68 : (k % 2 === 1 ? 0.46 : 0.52);
          place(part.role, part.instrument, p, b, step, isBassPart ? 'bass' : 'ostinato', { gate, velDelta, crisp: true });
          // Tight chamber double-stop harmonic bite on primary beats once dynamics step past pp/p (never muddy monophonic bass).
          if (!drum && !isBassPart && tx.pattern !== 'octave' && p !== null && dynVel >= 56 && onPrimary && pool.length >= 2 && tx.pattern !== 'broken') {
            const upperStop = pool.find((cand): cand is number => cand !== null && cand !== p && Math.abs(cand - p) >= 3 && Math.abs(cand - p) <= 9);
            if (upperStop !== undefined) {
              place(part.role, part.instrument, upperStop, b, step, 'ostinato', { gate: 0.62, velDelta: velDelta - 4, offsetSec: 0.002, doubled: true, crisp: true });
            }
          }
          b += step;
          k++;
        }
      } else if (tx.kind === 'dance') {
        for (let beatIdx = 0; beatIdx < bpb; beatIdx++) {
          const b = posOf(bpb, c.bar, beatIdx + 1);
          if (b < from - 1e-6 || b >= to - 1e-6) continue;
          if (tx.pattern === 'offbeat') {
            if (!hasBass || drum) place(part.role, part.instrument, drum ? null : fitUnder(part.instrument, v.bass + shift, safeCeil), b, 0.45, 'dance', { gate: 0.72, velDelta: 4, crisp: true });
            if (b + 0.5 < to - 1e-6) {
              if (drum) place(part.role, part.instrument, null, b + 0.5, 0.4, 'dance', { velDelta: -4 });
              else {
                const allVoiced = v.upper.map((p) => fitUnder(part.instrument, p + shift, safeCeil)).sort((x, y) => x - y);
                const voiced = dynVel <= 48 && allVoiced.length > 2 ? allVoiced.slice(-2) : allVoiced;
                voiced.forEach((p, idx) => place(part.role, part.instrument, p, b + 0.5, 0.44, 'dance', {
                  gate: 0.56,
                  velDelta: idx === voiced.length - 1 ? 2 : -3,
                  offsetSec: idx * 0.007,
                  crisp: true,
                }));
              }
            }
          } else {
            if (beatIdx === 0) {
              if (!hasBass || drum) place(part.role, part.instrument, drum ? null : fitUnder(part.instrument, v.bass + shift, safeCeil), b, 0.8, 'dance', { gate: 0.78, velDelta: 5, crisp: true });
            } else if (drum) {
              place(part.role, part.instrument, null, b, 0.45, 'dance', { velDelta: -4 });
            } else {
              const allVoiced = v.upper.map((p) => fitUnder(part.instrument, p + shift, safeCeil)).sort((x, y) => x - y);
              const voiced = dynVel <= 48 && allVoiced.length > 2 ? allVoiced.slice(-2) : allVoiced;
              voiced.forEach((p, idx) => place(part.role, part.instrument, p, b, 0.46, 'dance', {
                gate: 0.54,
                velDelta: idx === voiced.length - 1 ? 2 : -3,
                offsetSec: idx * 0.007,
                crisp: true,
              }));
            }
          }
        }
      } else if (tx.kind === 'bass' || tx.kind === 'strike') {
        const hits = tx.beats.map((x) => posOf(bpb, c.bar, x)).filter((b) => b >= from - 1e-6 && b < to - 1e-6);
        if (!hits.length && tx.kind === 'bass' && c.beat > 1) hits.push(from);
        const nextSpan = score.chords[ci + 1];
        const nextV = nextSpan && !nextSpan.chord.silent ? voicings[ci + 1] : undefined;
        hits.forEach((b, i) => {
          const until = i + 1 < hits.length ? hits[i + 1] : to;
          if (drum) place(part.role, part.instrument, null, b, until - b, tx.kind);
          else if (tx.kind === 'bass') {
            const rootP = fitUnder(part.instrument, v.bass + shift, safeCeil - 4);
            let bassP = rootP;
            if (i > 0 && c.dur >= 2) {
              let cand = v.bass;
              const diff = nextV ? nextV.bass - v.bass : 0;
              if (i === hits.length - 1 && nextV && (Math.abs(diff) === 3 || Math.abs(diff) === 4)) {
                cand = transposeInKey(v.bass, diff > 0 ? 1 : -1, keyAtBar(score, c.bar));
              } else if (c.chord.intervals[2] !== undefined) {
                const fIv = c.chord.intervals[2];
                cand = v.bass + fIv <= 52 ? v.bass + fIv : v.bass - (12 - fIv);
              }
              const folded = fitUnder(part.instrument, cand + shift, safeCeil - 4);
              if (!avoidPcs.includes(((folded % 12) + 12) % 12)) bassP = folded;
            }
            place(part.role, part.instrument, bassP, b, until - b, 'bass', { velDelta: i === 0 && hits.length > 1 ? 4 : i > 0 ? -4 : 0 });
          } else {
            const strumSec = tx.strum !== undefined ? tx.strum / 1000 : 0.007;
            const spanDur = until - b;
            const isCrispHit = hits.length >= 2 || spanDur <= 1.25;
            const voiced = v.upper.map((p) => fitUnder(part.instrument, p + shift, safeCeil)).sort((x, y) => x - y);
            voiced.forEach((p, idx) => place(part.role, part.instrument, p, b, spanDur, 'strike', {
              gate: isCrispHit ? Math.min(0.68, 0.85 / Math.max(0.5, spanDur)) : undefined,
              velDelta: idx === voiced.length - 1 ? 2 : -2,
              offsetSec: idx * strumSec,
              crisp: isCrispHit,
            }));
          }
        });
      }
    });
  }

  // The film's moments, played by the palette's drums and cymbal: an arrival, an accent, a swell, a button.
  const palette = new Set(opts.palette ?? []);
  const kit = (name: string) => palette.has(name);
  const syncOut: Arrangement['sync'] = [];
  const pinnedSorted = [...score.sync].sort((a, b) => a.at - b.at);
  pinnedSorted.forEach((s, i) => {
    const pinned = s.bar !== undefined;
    let beat = pinned ? posOf(bpb, s.bar!, s.beat ?? 1) : map.beat(s.at);
    if (!pinned) beat = Math.round(beat * 4) / 4;
    const t = map.time(beat);
    syncOut.push({ name: s.name, at: s.at, bar: Math.floor(beat / bpb) + 1, beat: (beat % bpb) + 1, time: t, errorMs: (t - s.at) * 1000, pinned, hit: s.hit });
    const vel = Math.round(velocityAt(score, beat));
    if (kit('kick') && s.hit !== 'none') {
      const swell = s.hit === 'swell' && kit('riser');
      const dur = swell ? Math.min(t, 2) : s.hit === 'button' ? 0.8 : 0.4;
      const instrument = swell ? 'riser' : s.hit === 'accent' && kit('snare') ? 'snare' : kit('braam') ? 'braam' : 'kick';
      if (dur > 0) notes.push({ role: 'hits', instrument, key: null, vel, t: swell ? t - dur : t, dur });
      return;
    }
    if (s.hit === 'arrive') {
      if (kit('timpani')) notes.push({ role: 'hits', instrument: 'timpani', key: null, vel: Math.min(110, vel + 10), t, dur: 2.5 });
      if (kit('bass drum')) notes.push({ role: 'hits', instrument: 'bass drum', key: null, vel: Math.min(90, vel), t, dur: 1.5 });
      else if (kit('frame drum')) notes.push({ role: 'hits', instrument: 'frame drum', key: null, vel: Math.min(100, vel + 5), t, dur: 1 });
    } else if (s.hit === 'accent') {
      if (kit('timpani')) notes.push({ role: 'hits', instrument: 'timpani', key: null, vel: Math.max(30, vel - 10), t, dur: 2 });
      else if (kit('frame drum')) notes.push({ role: 'hits', instrument: 'frame drum', key: null, vel: Math.max(30, vel - 5), t, dur: 1 });
    } else if (s.hit === 'swell') {
      const room = i > 0 ? t - pinnedSorted[i - 1].at : t;
      if (kit('cymbal') && room > 1.4) notes.push({ role: 'hits', instrument: 'cymbal', key: null, vel: 80, t: t - Math.min(room - 0.2, 4), dur: Math.min(room - 0.2, 4), swell: Math.min(room - 0.2, 4) });
      if (kit('timpani')) notes.push({ role: 'hits', instrument: 'timpani', key: null, vel: Math.min(110, vel + 12), t, dur: 2.5 });
    } else if (s.hit === 'button') {
      if (kit('timpani')) notes.push({ role: 'hits', instrument: 'timpani', key: null, vel: Math.min(105, vel + 8), t, dur: 3 });
    }
  });

  const lastBeat = posOf(bpb, score.bars + 1);
  const musicEnd = map.time(lastBeat);
  const length = score.loop ? musicEnd : (score.length ?? musicEnd + (score.end.ring ? 2.5 : 0.3));
  const barAtT = (t: number) => Math.max(1, Math.min(score.bars, Math.floor((map.beat(t) + 0.04) / bpb) + 1));
  smoothPartDynamics(notes, score, barAtT);
  if (!score.loop) for (const n of notes) if (n.t + n.dur > length) n.dur = Math.max(0.05, length - n.t);
  const beatSheet = Array.from({ length: score.bars + 1 }, (_, i) => ({ bar: i + 1, time: +map.time(posOf(bpb, i + 1)).toFixed(4), frame: Math.round(map.time(posOf(bpb, i + 1)) * score.fps) }));
  return { notes: notes.filter((n) => n.t < length - (score.loop ? 1e-4 : 0)), tempo: map, length, beatSheet, sync: syncOut, report: { sync: syncLines, ...review(score, notes, map, syncOut, length, opts.ranges ?? {}) } };
}

/** What a musician would say: the writing, the tune, the moments. In bars, with what to do. */
function review(score: Score, notes: PlayedNote[], map: TempoMap, sync: Arrangement['sync'], length: number, ranges: Record<string, [number, number]>): { writing: string[]; tune: string[]; ear: string[]; notes: string[] } {
  const bpb = score.beatsPerBar;
  const barAt = (t: number) => Math.floor((map.beat(t) + 0.04) / bpb) + 1;
  const writing: string[] = [];
  const tuneLines: string[] = [];
  const out: string[] = [];
  const tune = notes.filter((n) => n.role === 'tune' && !n.doubled && n.key !== null).sort((a, b) => a.t - b.t);
  const under = notes.filter((n) => n.role !== 'tune' && n.role !== 'answer' && n.role !== 'hits' && n.key !== null);
  const clashBars = new Set<number>();
  const clashHints: string[] = [];
  const crowdBars = new Set<number>();
  const strong = (t: number) => {
    const b = map.beat(t) % bpb;
    return Math.abs(b - Math.round(b)) < 0.06 && (Math.round(b) === 0 || (bpb % 2 === 0 && Math.round(b) === bpb / 2));
  };
  const chordAtBeat = (beatPos: number) =>
    score.chords.find((c) => {
      const c0 = posOf(bpb, c.bar, c.beat);
      return beatPos >= c0 - 0.08 && beatPos < c0 + c.dur - 0.08;
    });
  for (let ti = 0; ti < tune.length; ti++) {
    const t = tune[ti];
    const tBeats = map.beat(t.t + t.dur) - map.beat(t.t);
    const heard = tBeats >= 0.75 || strong(t.t);
    // Expressive sighing appoggiatura (4->3, b6->5, 9->8): <= 1.65 beats resolving immediately by step into a chord tone of the active chord.
    const nextT = tune[ti + 1];
    const snappedBeat = Math.round(map.beat(t.t) * 4) / 4;
    const csHere = chordAtBeat(snappedBeat);
    const chordPcsHere = csHere && !csHere.chord.silent ? new Set(csHere.chord.intervals.map((iv) => (csHere.chord.root + iv) % 12)) : null;
    const isSighAppoggiatura = Boolean(
      tBeats <= 1.65
      && nextT
      && nextT.key !== null
      && nextT.t - (t.t + t.dur) <= 0.1
      && Math.abs(nextT.key - t.key!) >= 1
      && Math.abs(nextT.key - t.key!) <= 2
      && chordPcsHere?.has(((nextT.key % 12) + 12) % 12),
    );
    for (const a of under) {
      const overlap = Math.min(t.t + t.dur, a.t + a.dur) - Math.max(t.t, a.t);
      if (overlap < 0.08) continue;
      const d = t.key! - a.key!;
      if (heard && !isSighAppoggiatura && ((d % 12) + 12) % 12 === 1 && d > 0) {
        const br = barAt(Math.max(t.t, a.t));
        if (!clashBars.has(br) && clashHints.length < 4) {
          clashHints.push(`bar ${br} tune ${pitchName(t.key!)} vs ${a.role} ${pitchName(a.key!)}`);
        }
        clashBars.add(br);
      }
      if (a.key! > t.key! - 3) crowdBars.add(barAt(Math.max(t.t, a.t)));
    }
  }
  const isBed = isBedScore(score);
  const list = (s: Set<number>) => [...s].sort((a, b) => a - b).slice(0, 8).join(', ') + (s.size > 8 ? ` and ${s.size - 8} more` : '');
  if (!tune.length && score.groove) {
    writing.push('Groove cue: the rhythm parts carry the piece.');
  } else if (!tune.length && isBed) {
    writing.push('Voiceover bed without a lead tune: chords stay voiced warm under speech.');
  } else {
    writing.push(clashBars.size ? `Semitone tension between tune and accompaniment in bars ${list(clashBars)}.` : 'No semitone rubs between the tune and what sounds under it.');
    if (!isBed) {
      if (crowdBars.size) writing.push(`The accompaniment reaches up to the tune in bars ${list(crowdBars)}: lower that part an octave there, or raise the tune.`);
      else writing.push('The accompaniment stays under the tune throughout.');
    }
  }
  const outside: string[] = [];
  for (const [ins, [lo, hi]] of Object.entries(ranges)) {
    const bad = notes.filter((n) => n.instrument === ins && n.key !== null && (n.key < lo || n.key > hi));
    if (bad.length) outside.push(`${ins} plays ${[...new Set(bad.map((n) => pitchName(n.key!)))].slice(0, 4).join(' ')} outside its ${pitchName(lo)}-${pitchName(hi)} (bars ${[...new Set(bad.map((n) => barAt(n.t)))].slice(0, 5).join(', ')})`);
  }
  if (outside.length) writing.push(`${outside.join('; ')}.`);
  if (clashHints.length) writing.push(`Rub details: ${clashHints.join('; ')}.`);
  const chordBars = new Set(score.chords.map((c) => c.bar)).size;
  // Borrowed: the chord's root, third or fifth falls outside the key (its colour tones may).
  const triad = (c: (typeof score.chords)[number]) => c.chord.intervals.slice(0, 3).map((i) => (c.chord.root + i) % 12);
  const borrowed = [...new Set(score.chords.filter((c) => triad(c).some((pc) => !score.key.pcs.includes(pc))).map((c) => `${c.chord.symbol} (bar ${c.bar})`))];
  writing.push(`${(score.chords.length / Math.max(1, chordBars)).toFixed(1)} chords a bar${borrowed.length ? `; colour from outside the key: ${borrowed.slice(0, 4).join(', ')}` : '; all diatonic'}.`);

  if (tune.length) {
    const first = tune[0];
    const tuneBars = new Set(tune.map((n) => barAt(n.t + 0.01)));
    const fromBar = barAt(first.t + 0.01);
    const span = Math.max(1, score.bars - fromBar + 1);
    const writtenTune = score.lines.tune ?? [];
    // How often the tune's rhythm comes back: bars whose rhythm an earlier bar or the hook already had.
    const rhythms = new Map<number, string>();
    for (const n of writtenTune) rhythms.set(n.bar, `${rhythms.get(n.bar) ?? ''}${n.pitch === null ? 'r' : ''}${n.dur},`);
    const seen = new Set<string>();
    let returns = 0;
    const cell = Object.values(score.cells)[0];
    for (const [, r] of [...rhythms.entries()].sort((a, b) => a[0] - b[0])) {
      if (seen.has(r) || (cell && r.includes(cell.join(',')))) returns++;
      seen.add(r);
    }
    const pitches = writtenTune.filter((n) => n.pitch !== null);
    let leaps = 0;
    let answered = 0;
    for (let i = 1; i + 1 < pitches.length; i++) {
      const a = pitches[i].pitch! - pitches[i - 1].pitch!;
      if (Math.abs(a) < 5) continue;
      leaps++;
      const b = pitches[i + 1].pitch! - pitches[i].pitch!;
      if (Math.sign(b) === -Math.sign(a) && Math.abs(b) <= 2) answered++;
    }
    const peak = tune.reduce((m, n) => (n.key! > m.key! ? n : m), tune[0]);
    const onHit = sync.some((s) => Math.abs(s.time - peak.t) < 0.6);
    const lo = Math.min(...tune.map((n) => n.key!));
    tuneLines.push(`Enters at ${first.t.toFixed(1)} s (bar ${fromBar}) and sounds in ${Math.round((100 * tuneBars.size) / span)}% of the bars from there; range ${pitchName(lo)}-${pitchName(peak.key!)}.`);
    tuneLines.push(`Its rhythm comes back in ${returns} of ${rhythms.size} bars (${Math.round((100 * returns) / Math.max(1, rhythms.size))}%).`);
    tuneLines.push(`Leaps answered by a step back: ${answered} of ${leaps}.`);
    tuneLines.push(`Peak ${pitchName(peak.key!)} at ${Math.round((100 * peak.t) / length)}% of the cue${onHit ? ', on a moment of the picture' : ''}.`);
  }
  for (const s of sync) {
    const pos = `bar ${s.bar}:${+s.beat.toFixed(2)}`;
    const err = `${s.errorMs >= 0 ? '+' : ''}${Math.round(s.errorMs)} ms`;
    const bad = s.errorMs < -45 || s.errorMs > 125;
    out.push(`${s.name.padEnd(18)} ${s.at.toFixed(3)} s  ${pos.padEnd(12)} ${s.hit.padEnd(6)} ${err}${s.pinned ? '' : ' (placed on the nearest 16th)'}${bad ? ': outside what reads as in sync (45 ms early, 125 ms late); pin it to a bar' : ''}`);
  }
  const ear = isBed ? [] : earCheck(score, tune, map);
  return { writing, tune: tuneLines, ear, notes: out };
}
