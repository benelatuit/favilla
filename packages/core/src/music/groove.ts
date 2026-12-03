import { isBedScore, type Note, type Score } from './score';

/**
 * Pop/J-RPG earworm hook bounce & high-tempo boss rhythm-section propulsion checks.
 * Kept in its own focused module so craft.ts stays compact and modular.
 */
export function diagnoseGrooveAndHooks(score: Score): string[] {
  const out: string[] = [];
  if (isBedScore(score)) return out;

  const tune = (score.lines.tune ?? []).filter((n) => n.pitch !== null);
  const maxTempo = Math.max(score.tempo, ...score.tempoChanges.map((t) => t.tempo));
  const bpb = score.beatsPerBar;

  // 1. Pop / action syncopated anticipation & rhythmic spark check on upbeat cues (>= 124 bpm).
  const tuneByBar = new Map<number, Note[]>();
  for (const n of tune) {
    const list = tuneByBar.get(n.bar) ?? [];
    list.push(n);
    tuneByBar.set(n.bar, list);
  }
  const activeBars = [...tuneByBar.keys()].sort((a, b) => a - b);

  if (maxTempo >= 124 && score.bars >= 20 && activeBars.length >= 12 && bpb >= 4) {
    let beat1Starts = 0;
    let syncopatedPushes = 0;
    let sixteenthSparks = 0;

    for (const b of activeBars) {
      const ns = tuneByBar.get(b)!;
      if (Math.abs(ns[0].beat - 1) < 0.05) beat1Starts++;
      for (const n of ns) {
        const frac = Math.abs(n.beat - Math.round(n.beat));
        const crossesStrongBeat = frac > 0.15 && (n.dur >= 0.75 || n.beat + n.dur > Math.ceil(n.beat) + 0.2);
        const tresilloCell = Math.abs(n.beat - 1) < 0.05 && Math.abs(n.dur - 1.5) < 0.05;
        if (crossesStrongBeat || tresilloCell) syncopatedPushes++;
        if (n.dur <= 0.26) sixteenthSparks++;
      }
    }

    const beat1Share = beat1Starts / activeBars.length;
    if (syncopatedPushes === 0 && beat1Share >= 0.85) {
      out.push(
        `Square downbeat-heavy melody: ${Math.round(beat1Share * 100)}% of melody bars land flat on beat 1 with zero syncopated anticipations${sixteenthSparks === 0 ? ' or 16th-note sparks' : ''}; vary phrase entrances with an anacrusis, a tie across a beat or barline (e.g. "... C#5:.5~ | ~:1.5"), a tresillo or hemiola cell, or an off-beat return of the motif.`,
      );
    }

    // 1b. Melodic phrasing & long-short bloom balance: avoid breathless wall-to-wall eighth-note chatter with no singing held tones.
    if (tune.length >= 42) {
      const shortNotes = tune.filter((n) => n.dur <= 0.51).length;
      const singingHolds = tune.filter((n) => n.dur >= 1.45).length;
      let curShort = 0;
      let maxShortRun = 0;
      for (const n of score.lines.tune ?? []) {
        if (n.pitch !== null && n.dur <= 0.51) {
          curShort++;
          if (curShort > maxShortRun) maxShortRun = curShort;
        } else {
          curShort = 0;
        }
      }
      const shortShare = shortNotes / tune.length;
      const holdShare = singingHolds / tune.length;
      if ((shortShare >= 0.62 && holdShare < 0.12) || maxShortRun >= 15) {
        out.push(
          `Breathless subdivision chatter: ${Math.round(shortShare * 100)}% of melody notes are <=0.5-beat subdivisions (longest continuous run: ${maxShortRun}) with only ${Math.round(holdShare * 100)}% singing holds (>=1.5 beats); master melodies contrast fast .25/.5 sparks with soaring 1.5-to-3-beat held notes where vibrato blooms and counter/rhythm answer in the breath.`,
        );
      }
    }
  }

  // 2. High-tempo boss/action rhythm-section propulsion check (>= 136 bpm, >= 32 bars).
  if (maxTempo >= 136 && score.bars >= 32) {
    const climaxStart = Math.floor(score.bars * 0.65) + 1;
    const climaxEnd = Math.max(climaxStart, score.bars - 1);

    const estimateHitsInWindow = (startBar: number, endBar: number, pred: (p: Score['parts'][number]) => boolean): { present: boolean; hitsPerBar: number } => {
      const matched = score.parts.filter(pred);
      const wSpan = Math.max(1, endBar - startBar + 1);
      if (!matched.length) return { present: false, hitsPerBar: 0 };
      let totalHits = 0;
      for (let br = startBar; br <= endBar; br++) {
        for (const p of matched) {
          if (p.bars && !p.bars.has(br)) continue;
          const tx = p.texture;
          if (tx.kind === 'bass' || tx.kind === 'strike') {
            totalHits += tx.beats.length;
          } else if (tx.kind === 'ostinato') {
            const steps = tx.steps ?? (
              tx.pattern === 'gallop' ? [tx.unit, tx.unit * 0.5, tx.unit * 0.5]
              : tx.pattern === 'tresillo' ? [tx.unit * 1.5, tx.unit * 1.5, tx.unit]
              : [tx.unit]
            );
            const avgStep = steps.reduce((s, x) => s + x, 0) / steps.length;
            totalHits += bpb / Math.max(0.125, avgStep);
          } else if (tx.kind === 'arp') {
            totalHits += bpb / Math.max(0.125, tx.unit);
          } else if (tx.kind === 'dance') {
            totalHits += tx.pattern === 'offbeat' ? bpb * 2 : bpb;
          } else if (tx.kind === 'line') {
            totalHits += (score.lines[p.role] ?? []).filter((n) => n.bar === br && n.pitch !== null).length;
          }
        }
      }
      return { present: true, hitsPerBar: totalHits / wSpan };
    };

    const drumNames = new Set(['timpani', 'bass drum', 'frame drum', 'tambourine']);
    const bassStat = estimateHitsInWindow(climaxStart, climaxEnd, (p) => !drumNames.has(p.instrument) && (p.role === 'bass' || p.instrument === 'bass' || p.texture.kind === 'bass'));
    const drumStat = estimateHitsInWindow(climaxStart, climaxEnd, (p) => drumNames.has(p.instrument));

    if ((bassStat.present || drumStat.present) && bassStat.hitsPerBar <= 2.6 && drumStat.hitsPerBar <= 2.6) {
      out.push(
        `Half-time rhythm starvation in fast climax (tempo ${Math.round(maxTempo)} bpm): bass (${bassStat.hitsPerBar.toFixed(1)} hits/bar) and drums (${drumStat.hitsPerBar.toFixed(1)} hits/bar) only strike sparse beats, sapping aggressive boss adrenaline; drive combat/climax bass with "ostinato: octave" or "ostinato: gallop" (unit: 0.5) or "beats: drive", and interlock "bass drum" + crisp "frame drum" backbeats/gallops.`,
      );
    }

    // 3. Groove gear-shifting across sections: catch relentless copy-paste rhythm carpets that run at Climax density from Verse 1 with no breath/shift.
    if (score.bars >= 40) {
      const verseStart = Math.min(9, Math.floor(score.bars * 0.14) + 1);
      const verseEnd = Math.min(score.bars, verseStart + 7);
      const rhythmPred = (p: Score['parts'][number]) => p.texture.kind !== 'line' && p.texture.kind !== 'pad' && p.instrument !== 'cymbal';
      const verseRhythm = estimateHitsInWindow(verseStart, verseEnd, rhythmPred);
      const climaxRhythm = estimateHitsInWindow(climaxStart, climaxEnd, rhythmPred);
      if (climaxRhythm.hitsPerBar >= 14 && verseRhythm.hitsPerBar >= climaxRhythm.hitsPerBar * 0.94) {
        out.push(
          `Wall-to-wall rhythm carpet: early section (bars ${verseStart}-${verseEnd}, ${verseRhythm.hitsPerBar.toFixed(1)} hits/bar) already runs at ${Math.round((verseRhythm.hitsPerBar / climaxRhythm.hitsPerBar) * 100)}% of climax rhythmic density; contrast rhythmic textures across sections (e.g. leaner syncopated pulse, pizzicato, arpeggio, or counterpoint early -> driving polyrhythm, walking/octave bass, or ostinato later) without cutting the groove to silence.`,
        );
      }
    }
  }

  return out;
}
