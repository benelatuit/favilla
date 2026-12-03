import { LEVEL } from './expression';
import { diagnoseGrooveAndHooks } from './groove';
import { keyAtBar, type Note, type Score } from './score';
import { pitchName } from './theory';

/**
 * Style-agnostic melodic craft, variation logic, and loop/escalation diagnostics.
 * Runs in milliseconds during `plan: true` to catch directionless scale filler,
 * stagnant copy-paste looping, un-transformed motif returns, premature tutti fatigue,
 * flat climaxes, and weak loop turnarounds while leaving every genre, mode, meter,
 * and voice choice open.
 */

function dynVelAtBar(score: Score, bar: number): number {
  let v = 68;
  for (const d of score.dynamics) {
    if (d.bar <= bar) v = LEVEL[d.level] ?? v;
  }
  return v;
}

function activePartsAtBar(score: Score, bar: number): number {
  let count = 0;
  for (const p of score.parts) {
    if (p.bars && !p.bars.has(bar)) continue;
    if (p.texture.kind === 'line') {
      const line = score.lines[p.role] ?? [];
      if (line.some((n) => n.bar === bar && n.pitch !== null)) count++;
    } else {
      count++;
    }
  }
  return count;
}

function chordSigForBars(score: Score, bars: number[]): string {
  return bars
    .map((b) =>
      score.chords
        .filter((c) => c.bar === b)
        .map((c) => c.chord.symbol)
        .join('+'),
    )
    .join('|');
}

function contourNgrams(pitches: number[], n = 4): Set<string> {
  const out = new Set<string>();
  for (let i = 0; i + n - 1 < pitches.length; i++) {
    const seg: string[] = [];
    const inv: string[] = [];
    for (let k = 1; k < n; k++) {
      const d = pitches[i + k] - pitches[i + k - 1];
      seg.push(d === 0 ? '0' : d >= 4 ? '+L' : d > 0 ? '+s' : d <= -4 ? '-L' : '-s');
      inv.push(d === 0 ? '0' : d >= 4 ? '-L' : d > 0 ? '-s' : d <= -4 ? '+L' : '+s');
    }
    out.add(seg.join(','));
    out.add(inv.join(','));
  }
  return out;
}

function rhythmNgrams(notes: Note[], n = 3): Set<string> {
  const out = new Set<string>();
  for (let i = 0; i + n - 1 < notes.length; i++) {
    const base = notes[i].dur;
    if (!(base > 0)) continue;
    const ratios = notes.slice(i + 1, i + n).map((x) => Math.round((x.dur / base) * 4) / 4);
    // Ignore uniform 1:1:1 grids (every scale run shares 1:1:1).
    if (ratios.every((r) => Math.abs(r - 1) < 0.05)) continue;
    out.add(ratios.join(':'));
  }
  return out;
}

function stopTimePauses(score: Score): number[] {
  const bars = Array.from({ length: score.bars + 1 }, () => ({ nc: false, harmony: false, backing: 0, textures: 0 }));
  for (const c of score.chords) {
    if (c.chord.silent) bars[c.bar].nc = true;
    else bars[c.bar].harmony = true;
  }
  for (const p of score.parts) {
    if (p.role === 'tune') continue;
    if (p.texture.kind === 'line') {
      const sounding = new Set<number>();
      for (const n of score.lines[p.role] ?? []) {
        if (n.pitch === null || (p.bars && n.bar >= 1 && !p.bars.has(n.bar))) continue;
        const endBar = n.bar - 1 + Math.ceil((n.beat - 1 + n.dur - 1e-6) / score.beatsPerBar);
        for (let b = Math.max(1, n.bar); b <= Math.min(endBar, score.bars); b++) sounding.add(b);
      }
      for (const b of sounding) bars[b].backing++;
    } else {
      for (let b = 1; b <= score.bars; b++) {
        if (!bars[b].harmony || (p.bars && !p.bars.has(b))) continue;
        bars[b].backing++;
        bars[b].textures++;
      }
    }
  }

  const dropout = (b: number) => bars[b].backing <= 1 && bars[b].textures === 0;
  const pauses: number[] = [];
  let lastPause = 0;
  for (let b = 2; b <= score.bars - 2; b++) {
    const chordBreak = bars[b].nc && bars[b - 1].harmony && (bars[b + 1].harmony || bars[b + 2].harmony);
    const bandBreak = dropout(b) && bars[b - 1].backing >= 4 &&
      (bars[b + 1].backing >= 4 || (dropout(b + 1) && bars[b + 2].backing >= 4));
    if (chordBreak || bandBreak) {
      if (b > lastPause + 1) pauses.push(b);
      lastPause = b;
    }
  }
  return pauses;
}

export function craftCheck(score: Score): string[] {
  const out: string[] = [];
  const pauseBars = stopTimePauses(score);
  if (pauseBars.length >= 2) {
    out.push(`Repeated stop-time pauses (bars ${pauseBars.join(', ')}): full-band N.C. or sudden-silence dropouts appear ${pauseBars.length} times, creating a formulaic "stop-then-continue" tic; connect section transitions with continuous momentum (harmonic pivot/modulation, contrapuntal overlap, bass/percussion turnaround over sustained harmony, or rhythmic gear-shift) instead of cutting the ensemble dead.`);
  }
  const tune = (score.lines.tune ?? []).filter((n) => n.bar >= 1 && n.pitch !== null);
  if (score.bars < 16 || tune.length < 24) return out;

  const tuneByBar = new Map<number, Note[]>();
  for (const n of tune) {
    const list = tuneByBar.get(n.bar) ?? [];
    list.push(n);
    tuneByBar.set(n.bar, list);
  }
  const activeBars = [...tuneByBar.keys()].sort((a, b) => a - b);

  // 1. Scale-filler noodle detector: catches bars with >= 5 consecutive monotonic stepwise notes
  //    driven by fast uniform subdivisions (e.g. A5:.5 G#5:.5 F#5:.5 E5:.5 D5:1 or B4..B5 scale runs).
  const noodleBars: number[] = [];
  for (const bar of activeBars) {
    const bp = tuneByBar.get(bar)!;
    if (bp.length < 5) continue;
    let streak = 1;
    let dir = 0;
    let fastInStreak = bp[0].dur <= 0.55 ? 1 : 0;
    let flagged = false;
    for (let i = 1; i < bp.length; i++) {
      const diff = bp[i].pitch! - bp[i - 1].pitch!;
      const step = Math.abs(diff) >= 1 && Math.abs(diff) <= 2;
      const curDir = Math.sign(diff);
      const prevFast = bp[i - 1].dur <= 0.55;
      if (step && prevFast && (dir === 0 || curDir === dir)) {
        streak++;
        dir = curDir;
        if (bp[i].dur <= 0.55) fastInStreak++;
        if (streak >= 5 && fastInStreak >= 4) {
          flagged = true;
          break;
        }
      } else {
        streak = 1;
        dir = 0;
        fastInStreak = bp[i].dur <= 0.55 ? 1 : 0;
      }
    }
    if (flagged) noodleBars.push(bar);
  }
  if (noodleBars.length >= 3) {
    out.push(
      `Scale-filler noodling in bars ${noodleBars.slice(0, 8).join(', ')}${noodleBars.length > 8 ? ` (+${noodleBars.length - 8} more)` : ''}: repeated monotonic stepwise eighth-note runs replace real melodic logic; develop your hook via fragmentation (motif(head, +2, fit)), chord-tone leaps, syncopated holds, or rhythmic rests.`,
    );
  }

  // 2. Stagnant verbatim repetition detector:
  //    (a) Exact same 2-bar melody + chord pair repeats >= 3 times (or exact pitch+rhythm repeats >= 4 times at identical octave),
  //    (b) Main hook returns in the climax (last third) verbatim at the exact same pitch & chords as Statement 1.
  if (activeBars.length >= 16) {
    const byMelody = new Map<string, { bars: number[]; chordCounts: Map<string, number[]> }>();
    for (let i = 0; i < activeBars.length - 1; i++) {
      const b1 = activeBars[i];
      const b2 = activeBars[i + 1];
      if (b2 !== b1 + 1) continue;
      const n1 = tuneByBar.get(b1)!;
      const n2 = tuneByBar.get(b2)!;
      if (n1.length + n2.length < 4) continue;
      const sig = [...n1, ...n2].map((n) => `${n.pitch}:${+n.dur.toFixed(2)}`).join(',');
      const cSig = chordSigForBars(score, [b1, b2]);
      const rec = byMelody.get(sig) ?? { bars: [], chordCounts: new Map<string, number[]>() };
      if (!rec.bars.length || b1 - rec.bars[rec.bars.length - 1] >= 2) {
        rec.bars.push(b1);
        const list = rec.chordCounts.get(cSig) ?? [];
        list.push(b1);
        rec.chordCounts.set(cSig, list);
        byMelody.set(sig, rec);
      }
    }
    const climaxStart = Math.floor(score.bars * 0.65) + 1;
    let flaggedStagnant = false;
    for (const [, rec] of byMelody) {
      const exactSameChordBars = [...rec.chordCounts.values()].find((bs) => bs.length >= 4);
      if (rec.bars.length >= 6 || exactSameChordBars) {
        const cited = exactSameChordBars ?? rec.bars;
        out.push(
          `Stagnant verbatim loop: the exact same 2-bar melody repeats ${cited.length} times${exactSameChordBars ? ' over identical chords' : ' with no variation'} (bars ${cited.join(', ')}); keep ABAC hooks anchored over fresh reharmonized chords, or escalate later loops with octave lift (+1oct), key lift (mod), or an obligato counter-line.`,
        );
        flaggedStagnant = true;
        break;
      }
      // Catch climax returning the exact opening motif at identical pitch & chords (e.g. bar 9 and bar 41 verbatim).
      const lateSameChord = [...rec.chordCounts.values()].find(
        (bs) => bs.some((b) => b < climaxStart) && bs.some((b) => b >= climaxStart),
      );
      if (lateSameChord && !flaggedStagnant) {
        const earlyB = lateSameChord.find((b) => b < climaxStart)!;
        const lateB = lateSameChord.find((b) => b >= climaxStart)!;
        out.push(
          `Un-transformed climax return at bar ${lateB}: repeats bar ${earlyB} verbatim at the identical pitch and identical chords; reharmonize the climax return (motif(fit) over bVI/chromatic mediant), lift it an octave (motif(+1oct, fit)), ornament it (orn), or weave an active counter obligato so the final loop genuinely escalates.`,
        );
        flaggedStagnant = true;
        break;
      }
    }
  }

  // 3. Escalation staircase & motivic continuity on longer pieces (>= 24 bars).
  if (score.bars >= 24 && activeBars.length >= 16) {
    const seedPitches: number[] = [];
    const seedNotes: Note[] = [];
    for (const mBars of Object.values(score.motifs)) {
      for (const b of mBars) {
        for (const it of b) {
          if (it.pitch !== null) {
            seedPitches.push(it.pitch);
            seedNotes.push({ bar: 1, beat: 1, dur: it.dur, pitch: it.pitch });
          }
        }
      }
    }
    // Use the first main theme statement (starting at loopFrom when a non-looping intro precedes it, else first active tune bars).
    const themeAnchorBar = score.loopFrom && activeBars.includes(score.loopFrom) ? score.loopFrom : activeBars[0];
    const stmt1Bars = activeBars.filter((b) => b >= themeAnchorBar).slice(0, 8);
    if (seedPitches.length < 4) {
      for (const b of stmt1Bars.slice(0, 4)) {
        for (const n of tuneByBar.get(b)!) {
          seedPitches.push(n.pitch!);
          seedNotes.push(n);
        }
      }
    }
    const seedContours = contourNgrams(seedPitches, 4);
    const seedRhythms = rhythmNgrams(seedNotes, 3);

    const climaxStart = Math.floor(score.bars * 0.65) + 1;
    const climaxBars = activeBars.filter((b) => b >= climaxStart && (tuneByBar.get(b)?.length ?? 0) >= 2);
    if (stmt1Bars.length >= 4 && climaxBars.length >= 4) {
      const stmtNotes = stmt1Bars.flatMap((b) => tuneByBar.get(b)!);
      const climNotes = climaxBars.flatMap((b) => tuneByBar.get(b)!);
      const median = (xs: number[]) => {
        const s = [...xs].sort((a, b) => a - b);
        return s[Math.floor(s.length / 2)];
      };
      const stmtMed = median(stmtNotes.map((n) => n.pitch!));
      const climMed = median(climNotes.map((n) => n.pitch!));
      const stmtTop = Math.max(...stmtNotes.map((n) => n.pitch!));
      const climTop = Math.max(...climNotes.map((n) => n.pitch!));
      const stmtParts = Math.round((stmt1Bars.reduce((s, b) => s + activePartsAtBar(score, b), 0) / stmt1Bars.length) * 10) / 10;
      const climParts = Math.round((climaxBars.reduce((s, b) => s + activePartsAtBar(score, b), 0) / climaxBars.length) * 10) / 10;
      const stmtVel = stmt1Bars.reduce((s, b) => s + dynVelAtBar(score, b), 0) / stmt1Bars.length;
      const climVel = climaxBars.reduce((s, b) => s + dynVelAtBar(score, b), 0) / climaxBars.length;
      const stmtChords = chordSigForBars(score, stmt1Bars.slice(0, 4));
      const climChords = chordSigForBars(score, climaxBars.slice(0, 4));
      const tunePart = score.parts.find((p) => p.role === 'tune');
      const hasClimaxDouble =
        Boolean(tunePart?.double) &&
        (!tunePart!.double!.bars || climaxBars.some((b) => tunePart!.double!.bars!.has(b)));
      const counterLine = score.lines.counter ?? [];
      const hasObligatoDuet = climaxBars.some(
        (b) => counterLine.some((n) => n.bar === b && n.pitch !== null),
      );
      const k0 = keyAtBar(score, stmt1Bars[0]);
      const k1 = keyAtBar(score, climaxBars[0]);
      const keyChanged = k0.tonic !== k1.tonic || k0.pcs.join(',') !== k1.pcs.join(',');

      let axes = 0;
      const lifts: string[] = [];
      if (climMed >= stmtMed + 3 || climTop >= stmtTop + 4 || hasClimaxDouble) {
        axes++;
        lifts.push(hasClimaxDouble ? 'register/doubled' : 'register lift');
      }
      if (climChords !== stmtChords || keyChanged) {
        axes++;
        lifts.push('reharmonized');
      }
      if (climParts >= stmtParts + 1.0 || hasObligatoDuet) {
        axes++;
        lifts.push(hasObligatoDuet ? 'obligato duet' : 'fuller ensemble');
      }
      if (climVel >= stmtVel + 6) {
        axes++;
        lifts.push('louder dynamic');
      }

      out.push(
        `Escalation arc: Statement 1 (bars ${stmt1Bars[0]}-${stmt1Bars[stmt1Bars.length - 1]}, ~${stmtParts} parts, top ${pitchName(stmtTop)}) -> Climax (bars ${climaxBars[0]}-${climaxBars[climaxBars.length - 1]}, ~${climParts} parts, top ${pitchName(climTop)}${lifts.length ? `, ${lifts.join(' + ')}` : ''}).`,
      );

      // Catch blowing nearly the full orchestra at f/ff right on Statement 1, leaving no real orchestral growth for Climax.
      const nonSoloParts = score.parts.filter((p) => p.role !== 'counter' && p.role !== 'answer').length;
      if (nonSoloParts >= 5 && stmtParts >= nonSoloParts - 1.0 && stmtVel >= 80 && climParts - stmtParts < 1.2) {
        out.push(
          `Premature tutti in Statement 1 (bars ${stmt1Bars[0]}-${stmt1Bars[stmt1Bars.length - 1]}): ${stmtParts} active parts already blast at forte/ff on the first theme statement (barely below climax's ${climParts}); start Statement 1 leaner (3-4 core parts, mp-mf) and save choir, brass, harmony doubling, and obligato counter for Pass 2 and Climax.`,
        );
      }
      if (axes < 2) {
        out.push(
          `Flat climax escalation (bars ${climaxBars[0]}-${climaxBars[climaxBars.length - 1]}): the final return matches Statement 1 too closely in register, harmony, and orchestration; escalate at least two dimensions (lift +1oct or double, reharmonize with motif(fit), weave an active counter obligato, or add brass/choir/double-time pulse).`,
        );
      }

      // Check whether the climax return preserves ANY rhythmic/contour DNA of the opening theme.
      if (seedContours.size > 0 || seedRhythms.size > 0) {
        const climContours = contourNgrams(climNotes.map((n) => n.pitch!), 4);
        const climRhythms = rhythmNgrams(climNotes, 3);
        const sharedC = [...climContours].filter((c) => seedContours.has(c)).length;
        const sharedR = [...climRhythms].filter((r) => seedRhythms.has(r)).length;
        if (sharedC === 0 && sharedR === 0 && climNotes.length >= 16) {
          out.push(
            `Disconnected climax (bars ${climaxBars[0]}-${climaxBars[climaxBars.length - 1]}): shares neither contour nor rhythmic DNA with the opening theme; bring back your signature motif transformed (motif(+1oct, fit), motif(head), or motif(orn)) so the ending pays off the theme.`,
          );
        }
      }

      // Encourage true contrapuntal duet/obligato when a full-length score has a counter voice that NEVER plays alongside tune.
      if (score.bars >= 40 && counterLine.length > 0) {
        const overlapBars = activeBars.filter((b) => counterLine.some((n) => n.bar === b && n.pitch !== null));
        if (overlapBars.length === 0) {
          out.push(
            'Counter voice never duets with tune: counter stays silent whenever tune plays across all acts; weaving a complementary counter obligato in Pass 2 or Climax (moving in contrary motion during tune holds and rests) dramatically deepens loop escalation.',
          );
        }
      }
    }
  }

  // 4. Loop turnaround propulsion check (for looping game tracks).
  if (score.loop && score.bars >= 16) {
    const loopTarget = score.loopFrom ?? 1;
    const lastBarChords = score.chords.filter((c) => c.bar === score.bars);
    const targetChords = score.chords.filter((c) => c.bar === loopTarget);
    const lastChord = lastBarChords[lastBarChords.length - 1]?.chord;
    const targetChord = targetChords[0]?.chord;
    const lastTune = tuneByBar.get(score.bars) ?? [];
    const lastNote = lastTune[lastTune.length - 1];
    const hasPickupPush = lastNote !== undefined && lastNote.beat >= score.beatsPerBar - 1 && lastNote.dur <= 1;
    if (
      lastChord &&
      targetChord &&
      !lastChord.silent &&
      !targetChord.silent &&
      lastChord.root === targetChord.root &&
      lastChord.intervals[1] === targetChord.intervals[1] &&
      !hasPickupPush
    ) {
      out.push(
        `Flat loop turnaround at bar ${score.bars}: ending statically on the same ${lastChord.symbol} chord that opens bar ${loopTarget} with no pickup motion kills loop momentum; try a dominant V7, secondary dominant, modal bVII/bII pivot, or rising bass turnaround in bar ${score.bars} so the loop catapults back into bar ${loopTarget}.`,
      );
    }
  }

  // 5. Extreme steel-string violin tessitura fatigue check (both note share and duration-weighted E-string exposure).
  const tunePart = score.parts.find((p) => p.role === 'tune');
  if (tunePart?.instrument === 'violin' && tune.length >= 12) {
    const totalBeats = tune.reduce((s, n) => s + n.dur, 0) + 1e-6;
    const extremeNotes = tune.filter((n) => (n.pitch as number) >= 83);
    const extremeShare = extremeNotes.length / tune.length;
    const extremeBeatShare = extremeNotes.reduce((s, n) => s + n.dur, 0) / totalBeats;
    const upperEStringBeats = tune.filter((n) => (n.pitch as number) >= 78).reduce((s, n) => s + n.dur, 0) / totalBeats;
    const maxPitch = Math.max(...tune.map((n) => n.pitch as number));
    if (extremeShare > 0.22 || extremeBeatShare > 0.20 || (score.bars >= 16 && upperEStringBeats > 0.42 && maxPitch >= 84)) {
      const peakPitch = pitchName(maxPitch);
      out.push(
        `Piercing extreme violin tessitura: ${Math.round(Math.max(extremeShare, extremeBeatShare) * 100)}% of violin activity reaches >= B5 (${Math.round(upperEStringBeats * 100)}% sustained >= F#5, peaking at ${peakPitch} on the steel E-string), which fatigues the ear; center lyrical violin statements in the warm Guarneri G/D/A-string sweet spot (B3-F#5) and save G5-B5 strictly for brief climax apexes.`,
      );
    }
  }

  out.push(...diagnoseGrooveAndHooks(score));
  return out;
}
