import { transposeInKey, type Chord, type Key } from './theory';
import type { MotifItem } from './score';

/**
 * Compositional motif & phrase development operators for bar-based scores:
 *   - Transposition: +2, -1 (diatonic steps), +1oct, -1oct, +7st, -5st
 *   - Fragmentation: head / bar1, tail / bar2, barN, half1, half2
 *   - Contour: invert (diatonic mirror around the motif's opening anchor)
 *   - Rhythm: double / aug (2x augmentation across bars), half / dim (0.5x diminution)
 *   - Harmony: fit (snap strong/long tones cleanly onto the active bar's chord while keeping contour), mod (shift motif cleanly into the active bar's modulated key)
 *   - Groove & Embellishment: sync (pop syncopated 0.5-beat anticipation push preserving exact bar length), orn / var (grace notes or passing turns)
 */

export type ChordLookup = (bar: number, beat: number) => Chord | undefined;

export interface DevelopContext {
  startBar: number;
  beatsPerBar: number;
  beatUnit: number;
  keyForBar: (bar: number) => Key;
  chordAt?: ChordLookup;
  where: string;
}

const cloneItem = (x: MotifItem): MotifItem => ({ ...x });

/** Resolve any leading tie continuation (~:dur) in a sliced bar into a concrete pitch from the previous bar. */
function detachLeadingTie(bars: MotifItem[][], pickedIndex: number, picked: MotifItem[]): MotifItem[] {
  const out = picked.map(cloneItem);
  if (!out.length || !out[0].tieCont) return out;
  let lastPitch: number | null = null;
  for (let bi = pickedIndex - 1; bi >= 0 && lastPitch === null; bi--) {
    for (let i = bars[bi].length - 1; i >= 0; i--) {
      if (bars[bi][i].pitch !== null) {
        lastPitch = bars[bi][i].pitch;
        break;
      }
    }
  }
  if (lastPitch !== null) {
    out[0] = { ...out[0], pitch: lastPitch, tieCont: undefined };
  }
  return out;
}

/** Extract the first or second half (in beats) of a single bar cleanly. */
function sliceHalfBar(items: MotifItem[], half: 1 | 2, beatsPerBar: number): MotifItem[] {
  const total = items.reduce((s, x) => s + x.dur, 0);
  const split = Math.round((total / 2) * 1000) / 1000 || beatsPerBar / 2;
  const out: MotifItem[] = [];
  let cursor = 0;
  let lastPitch: number | null = null;
  for (const it of items) {
    const start = cursor;
    const end = +(cursor + it.dur).toFixed(6);
    if (it.pitch !== null) lastPitch = it.pitch;
    if (half === 1) {
      if (start < split - 1e-6) {
        const dur = +(Math.min(end, split) - start).toFixed(6);
        if (dur > 1e-6) out.push({ ...it, dur, tieNext: undefined });
      }
    } else {
      if (end > split + 1e-6) {
        const segStart = Math.max(start, split);
        const dur = +(end - segStart).toFixed(6);
        if (dur > 1e-6) {
          const pitch = it.tieCont ? lastPitch : it.pitch;
          out.push({ ...it, pitch, tieCont: undefined, dur });
        }
      }
    }
    cursor = end;
  }
  return out;
}

/** Convert a pitch to a continuous diatonic step index within a key (exact for in-key pitches, nearest step for accidentals). */
function diatonicIndex(pitch: number, key: Key): number {
  const oct = Math.floor((pitch - key.tonic) / 12);
  const rel = (((pitch - key.tonic) % 12) + 12) % 12;
  const pcs = key.pcs.map((p) => (p - key.tonic + 12) % 12).sort((a, b) => a - b);
  let best = 0;
  let bestDist = 99;
  for (let i = 0; i < pcs.length; i++) {
    const d = Math.abs(pcs[i] - rel);
    if (d < bestDist) {
      bestDist = d;
      best = i;
    }
  }
  return oct * pcs.length + best;
}

/** Diatonic inversion across all bars of a motif around its opening pitched anchor. */
function invertBars(bars: MotifItem[][], key: Key): MotifItem[][] {
  let anchor: number | null = null;
  for (const b of bars) {
    for (const it of b) {
      if (it.pitch !== null) {
        anchor = it.pitch;
        break;
      }
    }
    if (anchor !== null) break;
  }
  if (anchor === null) return bars.map((b) => b.map(cloneItem));
  const anchorIdx = diatonicIndex(anchor, key);
  const mirror = (p: number) => {
    const stepDelta = diatonicIndex(p, key) - anchorIdx;
    return transposeInKey(anchor!, -stepDelta, key);
  };
  return bars.map((b) =>
    b.map((it) => ({
      ...it,
      pitch: it.pitch !== null ? mirror(it.pitch) : null,
      ...(it.grace !== undefined ? { grace: mirror(it.grace) } : {}),
    })),
  );
}

/** Scale durations by factor (2 = augmentation across bars with ties, 0.5 = diminution packed into fewer bars). */
function scaleRhythm(bars: MotifItem[][], factor: number, beatsPerBar: number): MotifItem[][] {
  const flat: MotifItem[] = [];
  for (const b of bars) {
    for (const it of b) {
      if (it.tieCont && flat.length && flat[flat.length - 1].pitch !== null) {
        flat[flat.length - 1].dur = +(flat[flat.length - 1].dur + it.dur * factor).toFixed(6);
        flat[flat.length - 1].tieNext = it.tieNext;
      } else {
        flat.push({ ...it, dur: +(it.dur * factor).toFixed(6), tieNext: undefined, tieCont: undefined });
      }
    }
  }
  const out: MotifItem[][] = [];
  let cur: MotifItem[] = [];
  let used = 0;
  for (const it of flat) {
    let rem = it.dur;
    let firstPiece = true;
    while (rem > 1e-6) {
      const room = +(beatsPerBar - used).toFixed(6);
      const take = Math.min(rem, room);
      const splits = rem - take > 1e-6;
      if (firstPiece) {
        cur.push({
          ...it,
          dur: +take.toFixed(6),
          ...(splits && it.pitch !== null ? { tieNext: true } : {}),
        });
      } else {
        cur.push(
          it.pitch !== null
            ? { pitch: null, dur: +take.toFixed(6), tieCont: true, ...(splits ? { tieNext: true } : {}) }
            : { pitch: null, dur: +take.toFixed(6) },
        );
      }
      used = +(used + take).toFixed(6);
      rem = +(rem - take).toFixed(6);
      firstPiece = false;
      if (used >= beatsPerBar - 1e-6) {
        out.push(cur);
        cur = [];
        used = 0;
      }
    }
  }
  if (cur.length) out.push(cur);
  return out.length ? out : [[]];
}

/** Nearest pitch matching an allowed pitch-class set, breaking ties toward melodic contour direction. */
function nearestInSet(pitch: number, allowedPcs: Set<number>, dirHint: number, avoidPitch?: number): number {
  let best = pitch;
  let bestScore = 1e9;
  for (let delta = -4; delta <= 4; delta++) {
    const cand = pitch + delta;
    const pc = ((cand % 12) + 12) % 12;
    if (!allowedPcs.has(pc)) continue;
    let score = Math.abs(delta) * 10;
    if (avoidPitch !== undefined && cand === avoidPitch) score += 6;
    if (dirHint !== 0 && delta !== 0 && Math.sign(delta) !== Math.sign(dirHint)) score += 1.5;
    if (score < bestScore) {
      bestScore = score;
      best = cand;
    }
  }
  return best;
}

/** Snap strong/sustained notes cleanly to the active bar's chord tones while preserving contour and stepwise passing flow. */
function fitBarsToChords(bars: MotifItem[][], ctx: DevelopContext): MotifItem[][] {
  if (!ctx.chordAt) return bars;
  const bpb = ctx.beatsPerBar;
  const isCompound = ctx.beatUnit === 8 && bpb % 3 === 0;
  const isStrong = (beat1: number) => {
    const b = beat1 - 1;
    if (b < 0.05) return true;
    if (isCompound) return Math.abs(b % 3) < 0.05;
    if (bpb === 5) return Math.abs(b - 3) < 0.05;
    return bpb % 2 === 0 && Math.abs(b - bpb / 2) < 0.05;
  };

  let prevOrig: number | null = null;
  let prevFitted: number | null = null;
  return bars.map((barItems, bi) => {
    const barNum = ctx.startBar + bi;
    const key = ctx.keyForBar(Math.max(1, barNum));
    const keyPcs = new Set(key.pcs);
    let beat = 1;
    return barItems.map((it, idx) => {
      const myBeat = beat;
      beat = +(beat + it.dur).toFixed(6);
      if (it.pitch === null) return cloneItem(it);
      const orig = it.pitch;
      const chord = ctx.chordAt!(barNum, myBeat);
      const dirHint = prevOrig !== null ? Math.sign(orig - prevOrig) : 0;
      const avoid = prevOrig !== null && orig !== prevOrig ? prevFitted ?? undefined : undefined;
      let fitted = orig;
      if (chord && !chord.silent) {
        const chordPcs = new Set(chord.intervals.map((iv) => (chord.root + iv) % 12));
        const pc = ((orig % 12) + 12) % 12;
        const nextItem = barItems[idx + 1];
        const resolvesByStep =
          it.dur <= 1.25 &&
          nextItem?.pitch !== null &&
          nextItem !== undefined &&
          Math.abs(nextItem.pitch - orig) >= 1 &&
          Math.abs(nextItem.pitch - orig) <= 2 &&
          chordPcs.has(((nextItem.pitch % 12) + 12) % 12);
        const strong = isStrong(myBeat) || it.dur >= 1.0 || it.accent;
        if (strong && !chordPcs.has(pc) && !resolvesByStep) {
          fitted = nearestInSet(orig, chordPcs, dirHint, avoid);
        } else if (!strong && !chordPcs.has(pc) && !keyPcs.has(pc)) {
          const union = new Set([...chordPcs, ...keyPcs]);
          fitted = nearestInSet(orig, union, dirHint, avoid);
        }
      } else if (!keyPcs.has(((orig % 12) + 12) % 12)) {
        fitted = nearestInSet(orig, keyPcs, dirHint, avoid);
      }
      prevOrig = orig;
      prevFitted = fitted;
      const shift = fitted - orig;
      return {
        ...it,
        pitch: fitted,
        ...(it.grace !== undefined ? { grace: it.grace + shift } : {}),
      };
    });
  });
}

/** Tasteful climax ornamentation: adds grace notes on leaping peaks and passing motion on long holds without changing bar length. */
function ornamentBars(bars: MotifItem[][], ctx: DevelopContext): MotifItem[][] {
  return bars.map((barItems, bi) => {
    const key = ctx.keyForBar(Math.max(1, ctx.startBar + bi));
    const out: MotifItem[] = [];
    let prevPitch: number | null = null;
    for (let i = 0; i < barItems.length; i++) {
      const it = barItems[i];
      if (it.pitch === null) {
        out.push(cloneItem(it));
        continue;
      }
      const next = barItems[i + 1];
      // On a long hold (>= 2 beats) followed by another pitch, split off a graceful diatonic lead-in at the tail.
      if (it.dur >= 2 && !it.tieNext && next?.pitch !== null && next !== undefined && Math.abs(next.pitch - it.pitch) >= 2) {
        const dir = Math.sign(next.pitch - it.pitch);
        const lead = transposeInKey(it.pitch, dir, key);
        out.push({ ...it, dur: +(it.dur - 0.5).toFixed(6) });
        out.push({ pitch: lead, dur: 0.5 });
      } else if (prevPitch !== null && Math.abs(it.pitch - prevPitch) >= 4 && it.dur >= 0.75 && it.grace === undefined) {
        // Add an expressive diatonic appoggiatura grace note before wide focal leaps.
        const approach = transposeInKey(it.pitch, it.pitch > prevPitch ? -1 : 1, key);
        out.push({ ...it, grace: approach });
      } else {
        out.push(cloneItem(it));
      }
      prevPitch = it.pitch;
    }
    return out;
  });
}

/** Pop syncopated anticipation push: pulls a mid-bar strong arrival 0.5 beat earlier so square downbeat cells bounce like modern pop/JRPG hooks while keeping exact bar length. */
function syncopateBars(bars: MotifItem[][], beatsPerBar: number): MotifItem[][] {
  const midBeat = beatsPerBar === 4 ? 3 : Math.ceil(beatsPerBar / 2) + 1;
  return bars.map((barItems) => {
    const out = barItems.map(cloneItem);
    for (const targetBeat of [midBeat, 2]) {
      let beat = 1;
      let pushed = false;
      for (let i = 0; i < out.length - 1; i++) {
        const cur = out[i];
        const nxt = out[i + 1];
        const nextBeat = +(beat + cur.dur).toFixed(6);
        if (
          Math.abs(nextBeat - targetBeat) < 1e-6 &&
          cur.dur >= 1.0 &&
          !cur.tieNext &&
          nxt.pitch !== null &&
          !nxt.tieCont &&
          nxt.dur >= 1.0
        ) {
          cur.dur = +(cur.dur - 0.5).toFixed(6);
          nxt.dur = +(nxt.dur + 0.5).toFixed(6);
          nxt.accent = true;
          pushed = true;
          break;
        }
        beat = nextBeat;
      }
      if (pushed) break;
    }
    return out;
  });
}

/**
 * Apply composable transformation tokens (comma/space separated) to a motif or copied bar range.
 * Returns transformed bar arrays ready to insert into a score line.
 */
export function developBars(sourceBars: MotifItem[][], rawArgs: string | undefined, ctx: DevelopContext): MotifItem[][] {
  let bars = sourceBars.map((b) => b.map(cloneItem));
  const tokens = (rawArgs ?? '')
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (!tokens.length) return bars;

  let wantFit = false;
  let wantOrn = false;

  for (const tok of tokens) {
    const low = tok.toLowerCase();
    if (low === 'head' || low === 'bar1') {
      bars = [detachLeadingTie(bars, 0, bars[0])];
      continue;
    }
    if (low === 'tail') {
      const idx = bars.length - 1;
      bars = [detachLeadingTie(bars, idx, bars[idx])];
      continue;
    }
    const barM = /^bar(\d+)$/.exec(low);
    if (barM) {
      const idx = Number(barM[1]) - 1;
      if (idx < 0 || idx >= bars.length) {
        throw new Error(`${ctx.where}: "${tok}" out of range for ${bars.length}-bar motif`);
      }
      bars = [detachLeadingTie(bars, idx, bars[idx])];
      continue;
    }
    if (low === 'half1' || low === 'half2') {
      const target = detachLeadingTie(bars, 0, bars[0]);
      bars = [sliceHalfBar(target, low === 'half1' ? 1 : 2, ctx.beatsPerBar)];
      continue;
    }
    if (low === 'invert' || low === 'inv') {
      bars = invertBars(bars, ctx.keyForBar(Math.max(1, ctx.startBar)));
      continue;
    }
    if (low === 'double' || low === 'aug') {
      bars = scaleRhythm(bars, 2, ctx.beatsPerBar);
      continue;
    }
    if (low === 'half' || low === 'dim') {
      bars = scaleRhythm(bars, 0.5, ctx.beatsPerBar);
      continue;
    }
    if (low === 'sync' || low === 'push') {
      bars = syncopateBars(bars, ctx.beatsPerBar);
      continue;
    }
    if (low === 'mod') {
      const baseKey = ctx.keyForBar(1);
      bars = bars.map((barItems, bi) => {
        const activeKey = ctx.keyForBar(Math.max(1, ctx.startBar + bi));
        const up = (activeKey.tonic - baseKey.tonic + 12) % 12;
        const delta = up <= 6 ? up : up - 12;
        if (delta === 0) return barItems;
        return barItems.map((m) => ({
          ...m,
          pitch: m.pitch !== null ? m.pitch + delta : null,
          ...(m.grace !== undefined ? { grace: m.grace + delta } : {}),
        }));
      });
      continue;
    }
    if (low === 'fit') {
      wantFit = true;
      continue;
    }
    if (low === 'orn' || low === 'var') {
      wantOrn = true;
      continue;
    }
    const sm = /^([+-]?\d+)\s*(oct|st|step|steps)?$/i.exec(tok);
    if (sm) {
      const amt = Number(sm[1]);
      const unit = (sm[2] ?? 'step').toLowerCase();
      bars = bars.map((barItems, bi) => {
        const activeKey = ctx.keyForBar(Math.max(1, ctx.startBar + bi));
        const shift = (p: number) => (unit === 'oct' ? p + amt * 12 : unit === 'st' ? p + amt : transposeInKey(p, amt, activeKey));
        return barItems.map((m) => ({
          ...m,
          pitch: m.pitch !== null ? shift(m.pitch) : null,
          ...(m.grace !== undefined ? { grace: shift(m.grace) } : {}),
        }));
      });
      continue;
    }
    throw new Error(
      `${ctx.where}: unknown modifier "${tok}" (use +N/-N, +1oct, +7st, mod, sync, head, tail, barN, half1, half2, invert, double, half, fit, or orn)`,
    );
  }

  if (wantFit) bars = fitBarsToChords(bars, ctx);
  if (wantOrn) bars = ornamentBars(bars, ctx);
  return bars;
}
