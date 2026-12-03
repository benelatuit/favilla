import { craftCheck } from './craft';
import { LEVEL } from './expression';
import { keyAtBar, type Score } from './score';
import { pitchName } from './theory';

export interface DiagnosticNote {
  key: number | null;
  t: number;
  dur: number;
}

export interface DiagnosticTempo {
  time(beat: number): number;
}

const posOf = (bpb: number, bar: number, beat = 1) => (bar - 1) * bpb + (beat - 1);

/** Style-agnostic musical sanity checks: catches sour downbeats, breathless clutter, weak hooks, forgotten climaxes, and backing collisions without forcing a template. */
export function earCheck(score: Score, tune: DiagnosticNote[], map: DiagnosticTempo): string[] {
  const ear: string[] = [];
  const bpb = score.beatsPerBar;
  const isCompound = score.beatUnit === 8 && bpb % 3 === 0;
  const onStrongBeat = (beat1: number) => {
    const b = beat1 - 1;
    if (b < 0.05) return true;
    if (isCompound) return Math.abs(b % 3) < 0.05;
    return bpb % 2 === 0 && Math.abs(b - bpb / 2) < 0.05;
  };
  const chordAt = (bar: number, beat: number) => {
    const pos = posOf(bpb, bar, beat);
    return score.chords.find((c) => {
      const c0 = posOf(bpb, c.bar, c.beat);
      return pos >= c0 - 1e-4 && pos < c0 + c.dur - 1e-4;
    });
  };

  // 1. Sour prominent notes against active chord triad (allows passing steps and normal 9th/11th/13th colour).
  const sour: string[] = [];
  for (const role of ['tune', 'counter'] as const) {
    const line = score.lines[role] ?? [];
    for (let i = 0; i < line.length; i++) {
      const n = line[i];
      if (n.pitch === null || n.bar < 1) continue;
      if (n.dur < 0.75 && !onStrongBeat(n.beat)) continue;
      const next = line[i + 1];
      if (n.dur <= 0.75 && next?.pitch !== null && next !== undefined && Math.abs(next.pitch - n.pitch) <= 2) continue;
      const cs = chordAt(n.bar, n.beat);
      if (!cs || cs.chord.silent) continue;
      const chordPcs = new Set(cs.chord.intervals.map((iv) => (cs.chord.root + iv) % 12));
      const pc = ((n.pitch % 12) + 12) % 12;
      if (chordPcs.has(pc)) continue;
      // Welcome intentional 4->3, b6->5, or 9->8 sighing appoggiaturas (<= 1.5 beats resolving by step to a chord tone in the same bar).
      if (n.dur <= 1.5 && next?.pitch !== null && next !== undefined && next.bar === n.bar && Math.abs(next.pitch - n.pitch) >= 1 && Math.abs(next.pitch - n.pitch) <= 2 && chordPcs.has(((next.pitch % 12) + 12) % 12)) {
        continue;
      }
      const triad = cs.chord.intervals.slice(0, 3).map((iv) => (cs.chord.root + iv) % 12);
      const isMajor3 = triad[1] !== undefined && ((triad[1] - triad[0] + 12) % 12) === 4;
      const b9 = ((pc - triad[0] + 12) % 12) === 1;
      const rubMaj3 = isMajor3 && n.dur >= 1 && ((pc - triad[1] + 12) % 12) === 1;
      const outB6 = triad[2] !== undefined && ((pc - triad[2] + 12) % 12) === 1 && !score.key.pcs.includes(pc);
      if (b9 || rubMaj3 || outB6) sour.push(`bar ${n.bar} ${role} ${pitchName(n.pitch)} over ${cs.chord.symbol}`);
    }
  }
  if (sour.length) ear.push(`Harmonic rub: ${[...new Set(sour)].slice(0, 5).join(', ')} (resolve quickly by step or match the chord).`);

  const wt = (score.lines.tune ?? []).filter((n) => n.bar >= 1);
  if (wt.length) {
    // 2. A tie chain is one parsed note: credit the hold on both sides of the barline, including pickups.
    const phrasing = Array.from({ length: score.bars + 1 }, () => ({ pitchedBeats: 0, restBeats: 0, hold: false }));
    for (const n of score.lines.tune) {
      const start = posOf(bpb, n.bar, n.beat);
      const end = start + n.dur;
      for (let bar = Math.max(1, n.bar); bar <= score.bars && posOf(bpb, bar) < end - 1e-6; bar++) {
        const beats = Math.min(end, posOf(bpb, bar + 1)) - Math.max(start, posOf(bpb, bar));
        const span = phrasing[bar];
        if (n.pitch === null) span.restBeats += beats;
        else {
          span.pitchedBeats += beats;
          if (n.dur >= bpb * (bar === n.bar ? 0.45 : 0.5)) span.hold = true;
        }
      }
    }
    let runBars = 0;
    let runBeats = 0;
    const runs: string[] = [];
    for (let bar = 1; bar <= score.bars + 1; bar++) {
      const span = phrasing[bar];
      if (span && span.pitchedBeats > 0 && span.restBeats < 0.5 && !span.hold) {
        runBars++;
        runBeats += span.pitchedBeats;
      } else {
        if (runBars >= 8 && runBeats >= bpb * 8 - 1e-6) runs.push(`${bar - runBars}-${bar - 1}`);
        runBars = 0;
        runBeats = 0;
      }
    }
    if (runs.length) ear.push(`Breathless phrasing in bars ${runs.join(', ')}: consider a singing hold of 2 beats or more, or shape a cadential arrival while the accompaniment keeps moving.`);

    // 3. Restless wide-leap spam / 1-bar sawtooth contour.
    const allPitched = wt.filter((n) => n.pitch !== null);
    if (allPitched.length >= 10) {
      let wideLeaps = 0;
      const wideBars = new Set<number>();
      const activeBars = new Set(allPitched.map((n) => n.bar)).size;
      for (let i = 1; i < allPitched.length; i++) {
        const iv = Math.abs(allPitched[i].pitch! - allPitched[i - 1].pitch!);
        if (iv >= 5) {
          wideLeaps++;
          wideBars.add(allPitched[i].bar);
        }
      }
      const totalMoves = allPitched.length - 1;
      if (wideLeaps / totalMoves > 0.26 || (activeBars >= 8 && wideBars.size / activeBars >= 0.5)) {
        ear.push(`Restless contour: ${wideBars.size} of ${activeBars} tune bars jump a fourth or wider (${wideLeaps} wide leaps in ${totalMoves} moves) — leaping every bar creates a directionless seesaw; move mostly by steps and thirds, saving wide leaps for 2-4 true focal moments.`);
      }
    }

    // 4. Scattered sub-beat zig-zags.
    const scattered: number[] = [];
    for (let bar = 1; bar <= score.bars; bar++) {
      const bp = wt.filter((n) => n.bar === bar && n.pitch !== null);
      if (bp.length < 4) continue;
      let leaps3 = 0;
      let steps = 0;
      for (let i = 1; i < bp.length; i++) {
        const iv = Math.abs(bp[i].pitch! - bp[i - 1].pitch!);
        if (iv <= 2) steps++;
        else if (iv >= 3 && (bp[i].dur <= 0.5 || bp[i - 1].dur <= 0.5)) leaps3++;
      }
      if (leaps3 >= 3 && steps <= leaps3) scattered.push(bar);
    }
    if (scattered.length >= 3) ear.push(`Scattered sub-beat leaps in bars ${scattered.slice(0, 6).join(', ')}: rapid notes keep jumping across chord tones; connect fast runs mostly by steps.`);

    // 5. Cross-voice rhythmic crowding.
    const sec = [...(score.lines.counter ?? []), ...(score.lines.answer ?? [])].filter((n) => n.bar >= 1 && n.pitch !== null && n.dur <= 0.75);
    if (sec.length) {
      const crowded: number[] = [];
      for (let bar = 1; bar <= score.bars; bar++) {
        const tFast = wt.filter((n) => n.bar === bar && n.pitch !== null && n.dur <= 0.75).length;
        const cFast = sec.filter((n) => n.bar === bar).length;
        if (tFast >= 4 && cFast >= 4) crowded.push(bar);
      }
      if (crowded.length >= 3) ear.push(`Rhythmic crowding in bars ${crowded.slice(0, 6).join(', ')}: tune and counter/answer run busy subdivisions together; let one hold or rest while the other moves.`);
    }

    // 6. Register trajectory & premature ceiling check across quarters.
    if (score.bars >= 8 && tune.length >= 8) {
      const qCount = 4;
      const qTops: { label: string; top: number | null }[] = [];
      for (let q = 0; q < qCount; q++) {
        const b0 = Math.floor((q * score.bars) / qCount) + 1;
        const b1 = Math.floor(((q + 1) * score.bars) / qCount);
        const t0 = map.time(posOf(bpb, b0)) - 0.03;
        const t1 = map.time(posOf(bpb, b1 + 1)) - 0.03;
        const qn = tune.filter((n) => n.t >= t0 && n.t < t1);
        qTops.push({ label: `${b0}-${b1}`, top: qn.length ? Math.max(...qn.map((n) => n.key!)) : null });
      }
      const valid = qTops.filter((q) => q.top !== null) as { label: string; top: number }[];
      if (valid.length >= 3) {
        ear.push(`Register arc: ${qTops.map((q) => `bars ${q.label} ${q.top !== null ? `top ${pitchName(q.top)}` : 'rest'}`).join(' -> ')}.`);
        const globalTop = Math.max(...valid.map((q) => q.top));
        const globalLo = Math.min(...tune.map((n) => n.key!));
        if (globalTop - globalLo >= 9 && qTops[0].top !== null && qTops[0].top >= globalTop - 3 && valid.filter((q) => q.top >= globalTop - 3).length >= 3) {
          ear.push(`Early ceiling saturation: bars ${qTops[0].label} already climb to ${pitchName(qTops[0].top)} (near the ${pitchName(globalTop)} peak) and keep revisiting that high zone; ground early phrases lower so the high point genuinely lifts.`);
        }
      }
    }

    // 7. Catchiness, phrasing, tessitura, backing cohesion & full-form checks.
    if (score.bars >= 12 && allPitched.length >= 24) {
      const hasPickupZero = (score.lines.tune ?? []).some((n) => n.bar === 0 && n.pitch !== null);
      let offbeatSyncopations = 0;
      let delayedBarEntries = 0;
      let pickupLaunches = 0;
      const barGrids = new Map<string, number>();
      const activeBarNums = [...new Set(allPitched.map((n) => n.bar))].sort((a, b) => a - b);
      for (const bar of activeBarNums) {
        const bn = wt.filter((n) => n.bar === bar);
        const bp = bn.filter((n) => n.pitch !== null);
        if (!bp.length) continue;
        if (bp[0].beat > 1.05) delayedBarEntries++;
        if (bn.length >= 2 && bn[bn.length - 1].pitch !== null && bn[bn.length - 1].dur <= 1 && bn.some((x, idx) => idx < bn.length - 1 && x.pitch === null)) {
          pickupLaunches++;
        }
        for (const n of bp) {
          const frac = (n.beat - 1) % 1;
          if ((frac > 0.12 && n.dur >= 0.75) || n.beat + n.dur > bpb + 1.05) offbeatSyncopations++;
        }
        const sig = bp.map((n) => (+n.beat.toFixed(2)).toString()).join(',');
        barGrids.set(sig, (barGrids.get(sig) ?? 0) + 1);
      }
      if (!hasPickupZero && offbeatSyncopations === 0 && delayedBarEntries <= 1 && pickupLaunches <= 1 && activeBarNums.length >= 10) {
        ear.push('Grid-locked rhythm: nearly every bar starts squarely on beat 1 with no syncopated ties, off-beat holds, or pickup launches; launch phrases with an anacrusis pickup or tie across a beat so the hook has forward snap.');
      }

      let smallMoves = 0;
      for (let i = 1; i < allPitched.length; i++) {
        if (Math.abs(allPitched[i].pitch! - allPitched[i - 1].pitch!) <= 4) smallMoves++;
      }
      const sparkles = allPitched.filter((n) => n.dur < 0.45 || n.grace !== undefined).length;
      const stepShare = smallMoves / Math.max(1, allPitched.length - 1);
      if (stepShare > 0.93 && sparkles === 0) {
        ear.push(`Scale-exercise contour: ${Math.round(stepShare * 100)}% of moves are tiny steps/thirds with zero ornamental turns or hook leaps; plant 3-5 memorable 5th/6th hook leaps (answered by step) or crisp 16th/grace turns so the melody sticks in the ear.`);
      }

      const maxSameGrid = Math.max(0, ...barGrids.values());
      if (activeBarNums.length >= 10 && maxSameGrid / activeBarNums.length >= 0.6) {
        ear.push(`Rhythmic wallpaper: ${maxSameGrid} of ${activeBarNums.length} tune bars repeat the exact same beat-onset grid; contrast active bars with syncopated holds, quick ornamental turns, or open singing bars.`);
      }

      const dottedBars = activeBarNums.filter((bar) => wt.some((n) => n.bar === bar && n.pitch !== null && Math.abs(n.dur - 1.5) < 0.05)).length;
      if (activeBarNums.length >= 8 && dottedBars / activeBarNums.length > 0.55) {
        ear.push(`Dotted-rhythm monotony: ${dottedBars} of ${activeBarNums.length} tune bars lean on a 1.5-beat dotted figure, making the melody limp; alternate flowing eighth-note motion (.5 .5 .5 .5) with open 2-to-3-beat singing landing bars.`);
      }
      const lastPitched = allPitched[allPitched.length - 1];
      if (lastPitched) {
        const endKey = keyAtBar(score, Math.max(1, lastPitched.bar));
        const relEnd = (((lastPitched.pitch! % 12) - endKey.tonic) + 12) % 12;
        if (!score.loop && ((![0, 3, 4, 7].includes(relEnd)) || lastPitched.dur < 1)) {
          ear.push(`Weak final cadence: the melody ends on ${pitchName(lastPitched.pitch!)} (${lastPitched.dur} beat) instead of a settled tonic hold; land the final bar on the tonic (or warm 3rd/5th) for at least 1.5-2 beats so the tune resolves home.`);
        } else if (score.loop && (relEnd === 5 || relEnd === 6 || relEnd === 8)) {
          ear.push(`Unresolved loop ending: the final melody note (${pitchName(lastPitched.pitch!)}) hangs on an unstable degree; end bar ${score.bars} on the tonic, 5th, 2nd, or leading tone so the loop pulls naturally into bar 1.`);
        }
      }

      const live = score.chords.filter((c) => !c.chord.silent);
      const distinctSyms = new Set(live.map((c) => c.chord.symbol)).size;
      const slashCount = live.filter((c) => c.chord.bass !== c.chord.root).length;
      if (distinctSyms <= 4 && slashCount === 0) {
        ear.push(`Static chord loop: only ${distinctSyms} root-position chords repeat across ${score.bars} bars; add slash-chord bass steps (like D/F# or Bm/A), secondary dominants, or modal mixture.`);
      }

      const staccCount = allPitched.filter((n) => n.gate !== undefined && n.gate < 0.7).length;
      if (staccCount / allPitched.length > 0.22) {
        ear.push(`Choppy melody articulation: ${Math.round((staccCount / allPitched.length) * 100)}% of lead notes are marked staccato (.), breaking the singing line into detached syllables; let melody notes connect legato by default and save staccato for occasional playful sparks.`);
      }
      const tuneOct = (score.parts.find((p) => p.role === 'tune')?.octave ?? 0) * 12;
      const highCount = allPitched.filter((n) => n.pitch! + tuneOct > 86).length;
      const extremeCount = allPitched.filter((n) => n.pitch! + tuneOct > 89).length;
      if (highCount / allPitched.length > 0.25 || extremeCount >= 2) {
        ear.push('Piercing high tessitura: the lead spends too long above D6/F6 where acoustic strings and piano thin out; keep 85% of the melody in the warm human singing core (A4-D6) and touch D6-E6 only as a brief climax peak.');
      }
      const hasCrispBacking = score.parts.some((p) => p.texture.kind === 'pattern' || p.texture.kind === 'dance' || p.texture.kind === 'ostinato' || p.texture.kind === 'strike');
      if (score.tempo >= 128 && !hasCrispBacking) {
        ear.push('Washy accompaniment at brisk tempo: pads and arpeggios alone blur harmony without crisp chordal bite; add a tight rhythmic chord part (dance: oom-pah / offbeat, spiccato ostinato, or crisp strike beats) to lock the groove.');
      }
      const hasPartStaging = score.parts.some((p) => p.bars !== undefined && p.bars.size < score.bars);
      if (score.parts.length >= 5 && !hasPartStaging) {
        ear.push(`Wall-to-wall full texture: all ${score.parts.length} parts play from bar 1 to the end without textural staging; vary ensemble density across sections via part "bars" windows, solo-to-ensemble handoffs, or contrapuntal/register shifts.`);
      }

      // 8. Ensemble backing cohesion: catch 3+ busy rhythmic patterns colliding on the same bars.
      const busyParts = score.parts.filter((p) => p.texture.kind === 'arp' || p.texture.kind === 'ostinato' || p.texture.kind === 'dance');
      if (busyParts.length >= 3) {
        const clutteredBars: number[] = [];
        for (let bar = 1; bar <= score.bars; bar++) {
          const activeHere = busyParts.filter((p) => !p.bars || p.bars.has(bar));
          if (activeHere.length >= 3) clutteredBars.push(bar);
        }
        if (clutteredBars.length >= 3) {
          ear.push(`Busy backing clutter in bars ${clutteredBars.slice(0, 8).join(', ')}${clutteredBars.length > 8 ? ` (+${clutteredBars.length - 8} more)` : ''}: 3+ rhythmic accompaniment patterns (arp/ostinato/dance) collide simultaneously; thin to 1-2 interlocking engines so the ensemble groove locks cleanly.`);
        }
      }

      // 9. Melodic hook memorability & climax return checks.
      for (const [mName, mBars] of Object.entries(score.motifs)) {
        const mPitches = mBars.flat().filter((x) => x.pitch !== null);
        if (mPitches.length < 3) continue;
        const span = Math.max(...mPitches.map((x) => x.pitch!)) - Math.min(...mPitches.map((x) => x.pitch!));
        const durs = new Set(mPitches.map((x) => +x.dur.toFixed(2)));
        let maxLeap = 0;
        for (let i = 1; i < mPitches.length; i++) maxLeap = Math.max(maxLeap, Math.abs(mPitches[i].pitch! - mPitches[i - 1].pitch!));
        if (span <= 3 && maxLeap <= 2 && durs.size <= 2) {
          ear.push(`Low-contrast motif "${mName}": spans only ${span} semitones with plain stepwise motion; give your main leitmotif a sharper interval hook (a 5th/6th/octave leap or sighing tension) or distinct rhythmic snap so listeners remember it after one hearing.`);
        }
      }
      if (score.bars >= 24 && allPitched.length >= 40) {
        const contourKey = (ps: number[]) => ps.slice(1).map((p, idx) => {
          const d = p - ps[idx];
          return d === 0 ? '0' : d >= 5 ? '+L' : d > 0 ? '+s' : d <= -5 ? '-L' : '-s';
        }).join(',');
        const firstHalfEnd = Math.ceil(score.bars * 0.45);
        const lastThirdStart = Math.floor(score.bars * 0.66) + 1;
        const earlySeeds = new Set<string>();
        for (const mBars of Object.values(score.motifs)) {
          const mp = mBars.flat().filter((x) => x.pitch !== null).map((x) => x.pitch!);
          for (let i = 0; i + 3 < mp.length; i++) earlySeeds.add(contourKey(mp.slice(i, i + 4)));
        }
        const earlyP = allPitched.filter((n) => n.bar <= firstHalfEnd).map((n) => n.pitch!);
        for (let i = 0; i + 3 < Math.min(earlyP.length, 32); i++) earlySeeds.add(contourKey(earlyP.slice(i, i + 4)));
        const lateP = allPitched.filter((n) => n.bar >= lastThirdStart).map((n) => n.pitch!);
        let climaxEchoes = 0;
        for (let i = 0; i + 3 < lateP.length; i++) {
          if (earlySeeds.has(contourKey(lateP.slice(i, i + 4)))) climaxEchoes++;
        }
        if (earlySeeds.size > 0 && lateP.length >= 12 && climaxEchoes === 0) {
          ear.push(`Forgotten main hook: none of your opening theme/motif contours return in the final third (bars ${lastThirdStart}-${score.bars}); bringing the signature leitmotif back transformed (an octave higher, reharmonized, or doubled with choir/horns) creates the unforgettable climax payoff.`);
        }
      }
      if (score.bars >= 32) {
        const dynLevels = score.dynamics.map((d) => LEVEL[d.level] ?? 68);
        const dynSpan = dynLevels.length ? Math.max(...dynLevels) - Math.min(...dynLevels) : 0;
        if (dynSpan < 24) {
          ear.push(`Flat full-length arc: over ${score.bars} bars, written dynamics stay within a narrow band (${dynSpan} vel spread); carve at least one intimate quiet valley (p/mp) contrasting against an ff climax so the multi-act journey breathes.`);
        }
      }
    }
  }
  if (!score.groove || wt.length) ear.push(...craftCheck(score));
  return ear;
}
