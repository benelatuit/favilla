import { attackAdvance, BOWED_INSTRUMENTS, SEAT, SOLOIST_INSTRUMENTS, ENSEMBLE_INSTRUMENTS, RECORDED_VIB_INSTRUMENTS, KEYBOARD_SPREAD_INSTRUMENTS, REFERENCE_DB, NOISE_PERC_SEND, NOISE_PERC_TRIM, INSTRUMENT_EQ, type EqBand } from '../music/mix-profile';
import { serveMusicRender, loadMusicEngineHtml, rollPage } from '../music/roll';
import fs from 'node:fs';
import path from 'node:path';
import type { ImagePart } from '../types';
import type { Arrangement } from '../music/arrange';
import type { Part, Score } from '../music/score';
import { catalogue, ensureSounds, pickEnsembleMate, pickZone, type Pick, type Zone } from '../music/sounds';
import { displayPath, resolvePath } from '../util/paths';
import { parseCuts } from './watch';
import type { ToolContext, ToolDef, ToolOutput } from './types';

/**
 * Music from a score the model writes in bars: chords, a tune, its answer, a texture for each other part, dynamics,
 * and the film's moments pinned to bars. Favilla solves the tempo so the moments land, voices and humanises, renders
 * recorded CC0 and public-domain instruments in the browser through one room, sets the loudness, and says what it
 * hears in musical words, bar by bar, since the model cannot listen. Made because a film's score drawn with numpy
 * sine waves was "烂完了" (2026-11-02).
 */

export interface MusicInput {
  /** The score file in the project (.music.yaml), written first when doc is given. */
  path: string;
  doc?: string;
  /** Only the timing: bar times and frames, for animating to the music before it is rendered. */
  plan?: boolean;
  /** Optional [fromBar, toBar] 1-based bar range for fast phrase auditioning without rendering the entire cue. */
  bars?: [number, number];
  /** Where the WAV goes; beside the score by default. */
  out?: string;
}

const err = (content: string): ToolOutput => ({ content, isError: true });
interface RenderPart {
  role: string; instrument: string; sustained: boolean; unpitched: boolean; soloist: boolean; recordedVib: boolean; bowed: boolean;
  depth: 'front' | 'mid' | 'back'; levelDb: number; carve: number; lowpass?: number; eq?: EqBand[]; send: number; duck?: number;
  sound?: Part['sound']; fx?: Part['fx']; automate?: Part['automate']; notes: unknown[];
}

function timedAutomation(lanes: Part['automate'], score: Score, a: Arrangement, start: number): Part['automate'] {
  if (!lanes) return;
  return Object.fromEntries(Object.entries(lanes).map(([key, points]) => {
    const timed = points.map(([bar, v]): [number, number] => [a.tempo.time((bar - 1) * score.beatsPerBar) - start, v]);
    const future = timed.filter(([t]) => t > 0);
    const before = timed.filter(([t]) => t <= 0).at(-1);
    if (before) {
      const after = future[0], u = after ? -before[0] / (after[0] - before[0]) : 0;
      const v = !after ? before[1] : key === 'cutoff' ? before[1] * (after[1] / before[1]) ** u : before[1] + u * (after[1] - before[1]);
      future.unshift([0, v]);
    }
    return [key, future];
  }));
}

export const musicTool: ToolDef<MusicInput> = {
  kind: 'draw',
  readOnly: false,
  title: (i, cwd) => `Music ${displayPath(cwd, resolvePath(cwd, i.path))}`,
  async execute(input, ctx: ToolContext): Promise<ToolOutput> {
    const abs = resolvePath(ctx.cwd, input.path);
    const shown = displayPath(ctx.cwd, abs);
    if (!/\.(ya?ml)$/i.test(abs)) return err(`${shown}: a score is a .music.yaml file.`);
    if (input.doc !== undefined) {
      const why = fs.existsSync(abs) ? (ctx.mayChange?.(abs) ?? ctx.files.checkEditable(abs)) : undefined;
      if (why) return err(`${shown} already exists. ${why}`);
      ctx.checkpoints.capture(ctx.turn, abs);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, input.doc);
      ctx.files.recordWrite(abs);
    }
    if (!fs.existsSync(abs)) return err(`${shown} does not exist; give doc to write it.`);
    const [{ arrange }, { isBedScore, parseScore, ScoreError }] = await Promise.all([import('../music/arrange'), import('../music/score')]);
    let score: Score;
    try {
      score = parseScore(fs.readFileSync(abs, 'utf8'));
    } catch (e) {
      return err(`${shown}: ${(e as Error).message}`);
    }
    const cat = catalogue();
    const palette = Object.hasOwn(cat.palettes, score.palette) ? cat.palettes[score.palette] : cat.palettes.hybrid;
    const usedInsts = score.parts.flatMap((p) => (p.double ? [p.instrument, p.double.instrument] : [p.instrument]));
    const unknown = usedInsts.filter(inst => !Object.hasOwn(cat.instruments, inst));
    if (unknown.length) return err(`No instrument called ${[...new Set(unknown)].join(', ')}. The instruments: ${Object.keys(cat.instruments).join(', ')}.`);
    // The film's moments from its cut list: those the score has not pinned are placed and reported.
    if (score.cutsFile) {
      try {
        const beside = resolvePath(path.dirname(abs), score.cutsFile);
        const cutsPath = fs.existsSync(beside) ? beside : resolvePath(ctx.cwd, score.cutsFile);
        const cuts = parseCuts(fs.readFileSync(cutsPath, 'utf8'));
        for (const h of cuts.hits) if (!score.sync.some((s) => Math.abs(s.at - h.at) < 0.1)) score.sync.push({ at: h.at, name: h.what ?? `hit at ${h.at}s`, hit: 'accent' });
        score.sync.sort((a, b) => a.at - b.at);
      } catch (e) {
        return err(`cuts: ${score.cutsFile} could not be read: ${(e as Error).message}`);
      }
    }
    const ranges = Object.fromEntries(Object.entries(cat.instruments).filter(([, v]) => v.range).map(([k, v]) => [k, v.range!])) as Record<string, [number, number]>;
    let a: Arrangement;
    try {
      a = arrange(score, { ranges, palette });
    } catch (e) {
      return err(`${shown}: ${e instanceof ScoreError ? e.message : (e as Error).message}`);
    }
    const stem = abs.replace(/(\.music)?\.ya?ml$/i, '');
    const beatsFile = `${stem}.beats.json`;
    fs.writeFileSync(beatsFile, JSON.stringify({ fps: score.fps, bars: a.beatSheet, sync: a.sync.map((s) => ({ name: s.name, at: s.at, bar: s.bar, beat: +s.beat.toFixed(3), time: +s.time.toFixed(4), frame: Math.round(s.time * score.fps) })) }, null, 1));
    ctx.files.recordWrite(beatsFile);
    const syncText = [`SYNC    ${a.report.sync.join(' ')}`, ...a.report.notes.map((l) => `        ${l}`)];
    if (input.plan) {
      const hasTune = score.parts.some((p) => p.role === 'tune');
      const planLines = [
        `Timed ${shown}: ${score.bars} bars, ${a.length.toFixed(1)} s. Bar times and frames are in ${displayPath(ctx.cwd, beatsFile)}.`,
        ...syncText,
        `WRITING ${a.report.writing.join(' ')}`,
        ...(hasTune ? [`TUNE    ${a.report.tune.join(' ')}`] : []),
        ...(a.report.ear.length ? [`EAR     ${a.report.ear.join(' ')}`] : []),
        'PLAN    Score check complete (no audio rendered yet). Fix any WRITING/EAR issues now, then call music without plan to render WAV and check MIX.',
      ];
      return { content: planLines.join('\n') };
    }

    const browser = ctx.browser?.();
    if (!browser) return err('Rendering music needs Chrome, Chromium or Edge, and none was found (Settings > Tools sets its path).');
    // Every note's sample, its pitch shift and its gain; the parts by role with their seat in the mix.
    const used = new Map<string, { source: string; zone: Zone }>();
    const parts = new Map<string, RenderPart>();
    const rrState = new Map<string, { lastT: number; count: number }>();
    const barSlice = Array.isArray(input.bars) && input.bars.length === 2
      ? [Math.max(1, Math.min(score.bars, Math.floor(input.bars[0]))), Math.max(1, Math.min(score.bars, Math.floor(input.bars[1])))] as [number, number]
      : null;
    if (barSlice && barSlice[1] < barSlice[0]) return err(`bars [${input.bars![0]}, ${input.bars![1]}] has end before start.`);
    const sliceStartSec = barSlice ? a.tempo.time((barSlice[0] - 1) * score.beatsPerBar) : 0;
    const sliceEndSec = barSlice ? Math.min(a.length, a.tempo.time(barSlice[1] * score.beatsPerBar) + 0.6) : a.length;
    const activeNotes = barSlice
      ? a.notes
          .filter((n) => n.t + n.dur > sliceStartSec + 0.005 && n.t < sliceEndSec - 0.005)
          .map((n) => ({ ...n, t: Math.max(0, +(n.t - sliceStartSec).toFixed(4)) }))
      : a.notes;

    const maxTempo = Math.max(score.tempo, ...score.tempoChanges.map((t) => t.tempo));
    const fastCue = maxTempo >= 136;
    let stretched = 0;
    for (const written of activeNotes) {
      const n = written.articulation === 'pizz' && BOWED_INSTRUMENTS.has(written.instrument)
        ? { ...written, instrument: 'pizzicato' } : written;
      const ins = cat.instruments[n.instrument];
      if (!ins) continue;
      const rrKey = `${n.role}|${n.instrument}|${n.key ?? 'hit'}`;
      const prevRr = rrState.get(rrKey);
      const rrCount = prevRr && n.t - prevRr.lastT < 1.6 ? prevRr.count + 1 : 0;
      rrState.set(rrKey, { lastT: n.t, count: rrCount });
      const isEnsembleIns = ENSEMBLE_INSTRUMENTS.has(n.instrument);
      const dynamicPhrase = ins.kind === 'sustained';
      const pickOpts = { rebow: n.rebow, dur: n.dur, legato: n.legato, rr: rrCount, dynamicPhrase, ensemble: isEnsembleIns };
      const kind = score.parts.find((p) => p.role === n.role)?.texture.kind ?? 'line';
      const isBassIns = n.role === 'bass' || ['bass', 'sub bass', 'reese bass', 'electric bass'].includes(n.instrument);
      const isSkinDrum = n.key === null && n.role !== 'hits';
      const drumSeat: (typeof SEAT)[string] = {
        level: -4.2,
        carve: 0,
        send: n.instrument === 'cymbal' ? 0.28 : 0.12,
        pan: n.instrument === 'frame drum' ? -0.14 : n.instrument === 'timpani' ? 0.14 : 0,
        duck: 0.4,
      };
      const seat = isBassIns ? SEAT.bass : isSkinDrum ? (SEAT[n.instrument] ?? drumSeat) : (SEAT[n.role] ?? SEAT[kind] ?? SEAT.line);
      const part = score.parts.find((p) => p.role === n.role);
      const key = `${n.role}|${n.instrument}`;
      const isSoloist = SOLOIST_INSTRUMENTS.has(n.instrument);
      const isSecondaryDouble = Boolean(n.doubled && part && n.instrument !== part.instrument);
      const extraLevel = isSecondaryDouble ? (part?.double ? (part.double.levelDb ?? -5) : -10) : 0;
      const noiseTrim = NOISE_PERC_TRIM[n.instrument] ?? 0;
      const rawSend = NOISE_PERC_SEND[n.instrument] ?? seat.send;
      const tightRhythm = fastCue && (kind === 'ostinato' || kind === 'dance' || kind === 'strike' || isBassIns || (isSkinDrum && n.instrument !== 'cymbal'));
      const effSend = tightRhythm ? +(rawSend * 0.76).toFixed(3) : rawSend;
      const depth: 'front' | 'mid' | 'back' =
        n.role === 'tune' || n.role === 'counter'
          ? 'front'
          : kind === 'pad' || isEnsembleIns || n.instrument === 'horn' || n.instrument === 'cymbal'
            ? 'back'
            : 'mid';
      if (!parts.has(key)) parts.set(key, { role: n.role, instrument: n.instrument, sustained: ins.kind === 'sustained', unpitched: n.key === null, soloist: isSoloist, recordedVib: RECORDED_VIB_INSTRUMENTS.has(n.instrument), bowed: BOWED_INSTRUMENTS.has(n.instrument), depth, levelDb: seat.level + (part?.level ?? 0) + extraLevel + noiseTrim, carve: seat.carve, lowpass: seat.lowpass, eq: INSTRUMENT_EQ[n.instrument], send: part?.fx?.reverbSend ?? effSend, duck: seat.duck,
        sound: part?.sound, fx: part?.fx, automate: timedAutomation(part?.automate, score, a, sliceStartSec), notes: [] });
      const spread = n.key === null || n.role === 'bass'
        ? 0
        : kind === 'pad'
          ? Math.max(-0.5, Math.min(0.5, (n.key - 64) / 36))
          : KEYBOARD_SPREAD_INSTRUMENTS.has(n.instrument)
            ? Math.max(-0.32, Math.min(0.32, (n.key - 64) / (n.role === 'tune' ? 68 : 48)))
            : kind === 'arp' || kind === 'ostinato' || kind === 'dance' || kind === 'strike'
              ? Math.max(-0.22, Math.min(0.22, (n.key - 60) / 60))
              : 0;
      // Libraries record at levels 25 dB apart: every instrument first comes to one reference, then the mix seats it.
      const panOverride = part?.sound?.pan !== undefined || part?.automate?.pan;
      const basePan = (panOverride ? 0 : seat.pan) + (isSecondaryDouble ? 0.16 : 0) + spread;
      const modeled = ins.source === 'favilla-synth-v33' ? n.instrument : BOWED_INSTRUMENTS.has(written.instrument)
        ? (written.instrument === 'cello' || written.instrument === 'viola' ? 'modeled cello' : 'modeled violin') : undefined;
      const blend = !modeled ? 0 : !ins.zones.length ? 1 : (part?.sound?.modelBlend ?? 0);
      if (blend > 0) {
        parts.get(key)!.notes.push({ ...n, synth: modeled, gainDb: 20 * Math.log10(blend), seed: rrCount,
          release: part?.sound?.release ?? 1, pan: basePan });
        if (blend === 1) continue;
      }
      const pick = pickZone(ins, n.key, n.vel, n.swell, pickOpts);
      if (n.key !== null && pick.zone.key !== null && Math.abs(n.key - pick.zone.key) > 4) stretched++;
      const calibrate = REFERENCE_DB - (ins.level ?? REFERENCE_DB);
      const crispRel = KEYBOARD_SPREAD_INSTRUMENTS.has(n.instrument) ? Math.min(ins.release ?? 0.25, 0.145) : Math.min(ins.release ?? 0.2, 0.085);
      const minBodyDur = ins.kind === 'hit' && n.instrument !== 'shaker'
        ? (n.instrument === 'cymbal' ? 1.4 : n.instrument === 'timpani' ? 0.52 : n.instrument === 'bass drum' ? 0.38 : 0.26)
        : n.instrument === 'spiccato'
          ? 0.135
          : n.instrument === 'pizzicato'
            ? 0.155
            : 0;
      const effDur = n.instrument === 'shaker' ? Math.min(n.dur, 0.082) : (n.swell ?? Math.max(n.dur, minBodyDur));
      const vibCents = RECORDED_VIB_INSTRUMENTS.has(n.instrument) ? 0 : n.instrument === 'clarinet' || n.instrument === 'horn' ? 4 : 8;
      const deskBlend = Boolean(pick.blend && !pick.blend.cc1 && ins.kind === 'sustained');
      const advance = attackAdvance(n.t, pick.leadCompSec ?? 0, Boolean(barSlice));
      const baseNote = {
        articulation: n.articulation, glideFromPitch: n.glideFromPitch, glideSec: n.glideSec,
        key: n.key,
        vel: n.vel,
        t: n.t - advance,
        dur: effDur + advance,
        attack: part?.sound?.attack ?? (ins.kind === 'sustained'
          ? (n.crisp ? 0.024 : Math.min(ins.attack ?? 0.045, 0.085))
          : 0.003),
        release: part?.sound?.release ?? (ins.kind === 'hit' ? (ins.release ?? 0.32) : n.crisp ? crispRel : (ins.release ?? 0.3)),
        pan: deskBlend ? basePan - 0.01 : basePan,
        ...(n.legato ? { legato: true } : {}),
        ...(n.phraseEnd ? { phraseEnd: true } : {}),
        ...(n.crisp ? { crisp: true } : {}),
        ...(n.rebow ? { rebow: true } : {}),
        ...(n.exprStart !== undefined ? { exprStart: n.exprStart, exprPeak: n.exprPeak, exprEnd: n.exprEnd } : {}),
        ...(isSoloist && vibCents > 0 ? { vibCents, vibRate: +(((n.key ?? 60) * 7 % 11) / 11).toFixed(2) } : {}),
      };
      const schedule = (layer: Pick, pan: number, cc1Layer?: 'soft' | 'loud') => {
        const mate = isEnsembleIns ? pickEnsembleMate(ins, layer, n.key, n.vel, pickOpts) : undefined;
        for (const voice of mate ? [layer, mate] : [layer]) {
          used.set(voice.zone.sha, { source: ins.source, zone: voice.zone });
          const side = mate ? (voice === mate ? 1 : -1) : 0;
          const note = { ...baseNote, pan: pan + side * 0.38, cc1Layer,
            url: `/z/${voice.zone.sha}`, zoneKey: voice.zone.key, rate: voice.rate,
            fromRate: n.fromKey !== undefined && voice.zone.key !== null ? 2 ** ((n.fromKey - voice.zone.key) / 12) : undefined,
            offset: voice.offset, detuneCents: (voice.detuneCents ?? 0) + side * 2.2 + (part?.sound?.detune ?? 0) * 12,
            gainDb: voice.gainDb + calibrate - (mate ? 2.2 : 0) + 20 * Math.log10(1 - blend), calibDb: (voice.zoneTrimDb ?? 0) + calibrate,
            ...(deskBlend && layer !== pick ? { layerGroup: 'desk' } : {}),
          };
          const unison = part?.sound?.unison ?? 0;
          const notes = parts.get(key)!.notes;
          if (unison > 0) {
            note.gainDb -= 20 * Math.log10(1 + unison);
            for (const hand of [-1, 1]) notes.push({ ...note, gainDb: note.gainDb + 20 * Math.log10(unison / 2),
              detuneCents: note.detuneCents + hand * (4 + 9 * unison), pan: Math.max(-1, Math.min(1, note.pan + hand * .33)) });
          }
          notes.push(note);
        }
      };
      schedule(pick, baseNote.pan, pick.blend?.cc1 ? 'soft' : undefined);
      if (pick.blend) schedule(pick.blend, basePan + (deskBlend ? 0.09 : 0), pick.blend.cc1 ? 'loud' : undefined);
    }
    let fetched: { files: Map<string, string>; fetched: number; bytes: number };
    try {
      fetched = await ensureSounds([...used.values()], { proxy: ctx.proxy, signal: ctx.signal });
    } catch (e) {
      return err(`The instruments could not be fetched: ${(e as Error).message}. They come from GitHub the first time; check the network or the proxy.`);
    }
    const defaultWav = barSlice ? `${stem}.bars-${barSlice[0]}-${barSlice[1]}.wav` : `${stem}.wav`;
    const out = resolvePath(ctx.cwd, input.out ?? defaultWav);
    ctx.checkpoints.capture(ctx.turn, out);
    const renderSpanSec = barSlice ? Math.max(0.5, +(sliceEndSec - sliceStartSec).toFixed(3)) : a.length;
    const wavBytes = 44 + Math.max(1, Math.round(renderSpanSec * 48000)) * 6;
    const server = await serveMusicRender(fetched.files, wavBytes);
    let m: { seconds: number; lufs: number; truePeak: number; range: number; limited: number; highShare: number; mudShare?: number; specStrip?: number[][]; clicks?: number; seamDb?: number; front: { role: string; median: number; worst: number; over: number; overall: number }[]; apart?: { role: string; overall: number }[]; shortTerm: [number, number][]; samples: number };
    try {
      const tune = activeNotes.filter((n) => n.role === 'tune' && !n.doubled);
      const loopStartSec = !barSlice && score.loop && score.loopFrom && score.loopFrom > 1 ? a.tempo.time((score.loopFrom - 1) * score.beatsPerBar) : 0;
      const tempos = a.tempo.segments.map(s => [Math.max(0, s.fromTime - sliceStartSec), s.bpm]);
      const job = { base: server.base, tempos, tempo: score.tempo, master: score.master, tuneSpans: tune.map((n) => [n.t, n.t + 0.5 * n.dur]), tuneNotes: tune.map((n) => [n.t, +(n.t + n.dur).toFixed(4)]), length: renderSpanSec, loop: barSlice ? false : score.loop, loopStartSec, room: score.room, lufs: score.loudness.lufs, peak: score.loudness.peak, fade: barSlice ? Math.min(0.25, score.end.fade) : score.end.fade, parts: [...parts.values()] };
      const engineHtml = loadMusicEngineHtml();
      const warmRes = await browser.paint(engineHtml, {
        width: 32,
        height: 32,
        warmKey: 'music-engine',
        skipShot: true,
        probe: `window.__music(${JSON.stringify(job)})`,
      });
      m = warmRes.probe as typeof m;
    } catch (e) {
      return err(`Rendering failed: ${(e as Error).message.slice(0, 600)}`);
    } finally {
      server.close();
    }
    const wav = server.received();
    if (!wav) return err('Rendering finished but no sound came back.');
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, wav);
    ctx.files.recordWrite(out);

    const isBed = isBedScore(score);
    const hasTune = a.notes.some((n) => n.role === 'tune' && n.key !== null);
    const front = [...m.front].sort((x, y) => x.worst - y.worst);
    // An answer speaks in the tune's long notes and rests, in front by design; the rest must stay under it (except under bed, where no lead tune competes with speech).
    const inFront = isBed ? [] : front.filter((f) => f.role !== 'answer' && (f.worst < 3 || f.over > 0.02));
    const gap = score.loudness.lufs - m.lufs;
    const atCeiling = m.truePeak >= score.loudness.peak - 0.2 && gap >= 0.25 && gap <= 4.5;
    const earLines = [...a.report.ear];
    if (!isBed && score.bars >= 8 && m.shortTerm.length >= 4) {
      const qCount = 4;
      const qLufs: { label: string; lufs: number }[] = [];
      for (let q = 0; q < qCount; q++) {
        const b0 = Math.floor((q * score.bars) / qCount) + 1;
        const b1 = Math.floor(((q + 1) * score.bars) / qCount);
        const t0 = a.tempo.time((b0 - 1) * score.beatsPerBar);
        const t1 = a.tempo.time(b1 * score.beatsPerBar);
        const pts = m.shortTerm.filter(([ts, lv]) => ts >= t0 && ts <= t1 + 0.5 && lv > -60);
        if (pts.length) qLufs.push({ label: `${b0}-${b1}`, lufs: +(pts.reduce((s, [, lv]) => s + lv, 0) / pts.length).toFixed(1) });
      }
      if (qLufs.length >= 3) {
        const span = +(Math.max(...qLufs.map((q) => q.lufs)) - Math.min(...qLufs.map((q) => q.lufs))).toFixed(1);
        earLines.push(`Loudness arc: ${qLufs.map((q) => `bars ${q.label} ${q.lufs} LUFS`).join(' -> ')}${span < 2.5 ? ` (only ${span} LU contrast across sections; vary part entries or dynamics so tension builds and releases)` : ''}.`);
      }
    }
    const mix = [
      `${m.lufs.toFixed(1)} LUFS (target ${score.loudness.lufs}${atCeiling ? `; at the ${score.loudness.peak} dBTP peak ceiling, ${gap.toFixed(1)} LU below target — ready to deliver, do not keep re-rendering for loudness` : ''}), true peak ${m.truePeak.toFixed(1)} dBTP (ceiling ${score.loudness.peak}); 3 s loudness range ${m.range.toFixed(1)} dB${!isBed && m.range > 15 ? ' (wide: the quiet bars may vanish on a phone speaker)' : ''}; ${(m.highShare * 100).toFixed(1)}% of the energy above 8 kHz${(m.mudShare ?? 0) > 0.46 ? `; ${((m.mudShare ?? 0) * 100).toFixed(0)}% in 180-420 Hz low-mids (cloudy: thin low-mid inner chord voicings or pad density if muddy)` : ''}${m.limited > (atCeiling ? 0.06 : 0.02) ? `; the limiter worked on ${(m.limited * 100).toFixed(0)}% of the samples (thin the loudest bars)` : ''}${m.clicks ? `; ${m.clicks} click jump(s) detected` : ''}${score.loop && m.seamDb !== undefined ? `; loop seam ${m.seamDb.toFixed(1)} dBFS${m.seamDb <= -36 ? ' (seamless)' : ' (audible wrap step)'}` : ''}.`,
      isBed
        ? 'Voiceover bed balance: accompaniment-over-tune checks are off so soft textures stay warm under speech.'
        : inFront.length
          ? `In front of the tune where the ear follows it: ${inFront.map((f) => `${f.role} (${f.worst.toFixed(0)} dB under it at its closest${f.over > 0.02 ? `, over it ${Math.round(f.over * 100)}% of the time` : ''})`).join(', ')}: lower that part's level, thin it, or move it away from the tune's register.`
          : score.groove && !hasTune ? 'Groove mix without a lead tune.' : 'Nothing in front of the tune.',
      !isBed && front.length ? `Each part under the tune where the ear follows it (1-4 kHz, typical/closest; 8 dB or more keeps the tune in front) and overall: ${front.map((f) => `${f.role} ${f.median.toFixed(0)}/${f.worst.toFixed(0)} dB, ${f.overall.toFixed(0)} dB overall`).join('; ')}.${front.some((f) => f.overall > 18) ? ` ${front.filter((f) => f.overall > 18).map((f) => f.role).join(', ')} barely heard: raise its level.` : ''}` : '',
      !isBed && m.apart?.length ? `Speaking in the tune's gaps: ${m.apart.map((x) => `${x.role} ${x.overall.toFixed(0)} dB under the tune when it speaks`).join('; ')}.` : '',
    ].filter(Boolean);
    const credits = [...new Set([...used.values()].map((u) => u.source))].map((s) => cat.sources[s]?.credit).filter(Boolean);
    const sounds = `${[...new Set(score.parts.map((p) => p.instrument))].join(', ')}; ${m.samples} recorded samples${fetched.fetched ? `, ${fetched.fetched} fetched now (${(fetched.bytes / 1e6).toFixed(1)} MB)` : ''}${stretched ? `; ${stretched} note${stretched === 1 ? '' : 's'} pitched more than 4 semitones from its sample` : ''}.${credits.length ? ` Credits: ${credits.join('; ')}.` : ''}`;
    const renderedSpan = barSlice ? +(sliceEndSec - sliceStartSec).toFixed(1) : +a.length.toFixed(1);
    const lines = [
      `Rendered ${displayPath(ctx.cwd, out)}${barSlice ? ` (audition bars ${barSlice[0]}-${barSlice[1]})` : ''} (${renderedSpan.toFixed(1)} s, 48 kHz, 24-bit) in ${m.seconds.toFixed(1)} s, and ${displayPath(ctx.cwd, beatsFile)} (bar times and frames).`,
      ...syncText,
      `WRITING ${a.report.writing.join(' ')}`,
      ...(hasTune ? [`TUNE    ${a.report.tune.join(' ')}`] : []),
      ...(earLines.length ? [`EAR     ${earLines.join(' ')}`] : []),
      `MIX     ${mix.join(' ')}`,
      `SOUNDS  ${sounds}`,
      isBed && !hasTune
        ? 'What no number judges: whether the bed stays warm and steady without pulling attention from speech.'
        : score.groove && !hasTune ? 'Listen for the pulse and the space between the hits.'
        : 'What no number judges: whether the tune is good and fun to hum. Read the music skill\'s list before calling it done; the person\'s ear decides.',
    ];
    let images: ImagePart[] | undefined;
    if (ctx.model.vision) {
      try {
        const mappedLoud = barSlice ? m.shortTerm.map(([t, v]) => [+(t + sliceStartSec).toFixed(2), v] as [number, number]) : m.shortTerm;
        const page = rollPage(score, a, mappedLoud, barSlice ? undefined : m.specStrip);
        const shot = await browser.paint(page.html, { width: page.width, height: page.height });
        images = [{ type: 'image', mediaType: 'image/png', data: shot.png.toString('base64'), name: `${path.basename(stem)} piano roll` }];
        lines[0] += ' The piano roll is attached.';
      } catch {
        // The report stands without the picture.
      }
    }
    return { content: lines.join('\n'), images };
  },
};
