import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { arrange, solveTempo } from '../src/music/arrange';
import { isBedScore, parseScore, ScoreError } from '../src/music/score';
import { catalogue, pickZone } from '../src/music/sounds';
import { parseChord, parseKey, parsePitch, pitchName, transposeInKey, voice } from '../src/music/theory';
import { BrowserSession, findBrowser } from '../src/tools/browser';
import { musicTool } from '../src/tools/music';
import type { ToolContext } from '../src/tools/types';

const skill = fs.readFileSync(path.join(__dirname, '..', 'assets', 'skills', 'music', 'SKILL.md'), 'utf8');
const worked = skill.slice(skill.indexOf('```yaml') + 8, skill.indexOf('```', skill.indexOf('```yaml') + 8));
const cat = catalogue();
const ranges = Object.fromEntries(Object.entries(cat.instruments).filter(([, v]) => v.range).map(([k, v]) => [k, v.range!])) as Record<string, [number, number]>;

describe('music theory', () => {
  it('reads pitches and chord symbols', () => {
    expect(parsePitch('C4')).toBe(60);
    expect(parsePitch('F#5')).toBe(78);
    expect(parsePitch('Bb3')).toBe(58);
    expect(pitchName(61)).toBe('C#4');
    const c = (s: string) => {
      const ch = parseChord(s)!;
      return ch.intervals.map((i) => i % 12).sort((a, b) => a - b);
    };
    expect(c('Dmaj9')).toEqual([0, 2, 4, 7, 11]);
    expect(c('Bm7')).toEqual([0, 3, 7, 10]);
    expect(c('A7sus4')).toEqual([0, 5, 7, 10]);
    expect(c('Gm6')).toEqual([0, 3, 7, 9]);
    expect(c('F#m7b5')).toEqual([0, 3, 6, 10]);
    expect(parseChord('D/F#')!.bass).toBe(6);
    expect(parseChord('N.C.')!.silent).toBe(true);
    expect(parseChord('Hmaj7')).toBeNull();
    const hm = parseKey('E harmonic minor');
    expect(hm.minor).toBe(true);
    expect(hm.scale).toBe('harmonic minor');
    expect(hm.pcs).toContain(3); // D# leading tone in E harmonic minor
    expect(transposeInKey(64, 1, hm)).toBe(66); // E4 -> F#4
    expect(transposeInKey(64, -1, hm)).toBe(63); // E4 -> D#4
  });

  it('voices a chord under the tune: the bass alone, no third below C3, colour kept, nothing over the ceiling', () => {
    const v = voice(parseChord('Dmaj9')!, { top: 71, voices: 3 });
    expect(v.bass).toBeGreaterThanOrEqual(28);
    expect(v.bass).toBeLessThanOrEqual(52);
    expect(v.bass % 12).toBe(2);
    expect(Math.max(...v.upper)).toBeLessThanOrEqual(71);
    expect(v.upper[0] - v.bass).toBeGreaterThanOrEqual(7);
    for (let i = 1; i < v.upper.length; i++) if (v.upper[i] - v.upper[i - 1] <= 4) expect(v.upper[i - 1]).toBeGreaterThanOrEqual(48);
    // The ninth (E) and the major seventh (C#) are both there.
    expect(v.upper.map((p) => p % 12)).toEqual(expect.arrayContaining([4, 1]));
    // Under a held tune D the major seventh C# gives way.
    const under = voice(parseChord('Dmaj9')!, { top: 71, voices: 3, avoid: [1] });
    expect(under.upper.map((p) => p % 12)).not.toContain(1);
  });
});

describe('a score in bars', () => {
  it('normalizes drum grid aliases and repeats only complete, preceding bars', () => {
    const grid = (pattern: string) => parseScore(JSON.stringify({ groove: true, chords: 'C', parts: { drums: { instrument: 'kick', pattern } } })).parts[0].texture;
    expect(grid('| 1_X> *og- | % | % |')).toMatchObject({ bars: ['x.X>xog-', 'x.X>xog-', 'x.X>xog-'] });
    for (const bad of ['', '|', '%|x', 'x||x', 'x%|x', 'x|?']) expect(() => grid(bad)).toThrow(/drums\.pattern/);
  });

  it('infers effect textures without overriding written textures or melodic roles', () => {
    const score = parseScore(`groove: true
chords: C
tune: C5:4
parts:
  tune: strings
  air: sweep
  RISER: piano
  accent: {instrument: sub-drop, open: true}
  SUB-DROP: choir
  bell: {instrument: piano, strike: true, strum: true}
  wash: {instrument: warm-pad, open: true}
  boom: {instrument: sweep, beats: [2]}
  bass: strings`);
    expect(score.parts.map(p => p.texture)).toEqual([
      {kind: 'line'}, {kind: 'pad'}, {kind: 'pad'}, {kind: 'strike', beats: [1], open: true},
      {kind: 'strike', beats: [1]}, {kind: 'strike', beats: [1], strum: 22}, {kind: 'pad', open: true},
      {kind: 'bass', beats: [2]}, {kind: 'bass', beats: [1, 3]},
    ]);
  });

  it('names the bar of every mistake', () => {
    const base = 'key: C major\nmeter: 4/4\ntempo: 90\nparts:\n  tune: piano\nchords: "C | F | G | C"\n';
    expect(() => parseScore(`${base}tune: "C5:2 D5:1 | E5:4"`)).toThrow(/tune bar 1: 3 beats in a bar of 4/);
    expect(() => parseScore(`${base}tune: "C5:4 | X5:4"`)).toThrow(/tune bar 2: "X5" is not a pitch/);
    expect(() => parseScore(`${base.replace('C | F | G | C', 'C | Q | G | C')}tune: "C5:4"`)).toThrow(/chords bar 2: "Q" is not a chord symbol/);
    expect(() => parseScore(`${base.replace('  tune: piano', '  lead: piano')}`)).toThrow(ScoreError);
    // Sharps are not comments.
    expect(parseScore(`${base}tune: "C#5:2 F#5:2 # a comment"`).lines.tune.map((n) => n.pitch)).toEqual([73, 78]);
  });

  it('solves the tempo so pinned moments land on their bars, and places the rest on the nearest 16th', () => {
    const score = parseScore(worked);
    const { map } = solveTempo(score);
    expect(map.time(3 * 4)).toBeCloseTo(9.1, 6);
    expect(map.time(6 * 4)).toBeCloseTo(18.3, 6);
    expect(map.time(11 * 4)).toBeCloseTo(33.5, 6);
    expect(map.time(16 * 4)).toBeCloseTo(49.0, 6);
    expect(map.segments.map((s) => s.bpm.toFixed(2)).slice(0, 4)).toEqual(['79.12', '78.26', '78.95', '77.42']);
    score.sync.push({ at: 38.7, name: 'last fold', hit: 'accent' });
    const a = arrange(score, { ranges, palette: cat.palettes.chamber });
    const placed = a.sync.find((s) => s.name === 'last fold')!;
    expect(placed.bar).toBe(13);
    expect(Math.round(placed.errorMs)).toBe(31);
  });

  it('plays the worked cue within every instrument, with the moments marked and nothing reaching up to the tune', () => {
    const a = arrange(parseScore(worked), { ranges, palette: cat.palettes.chamber });
    for (const n of a.notes) {
      const r = ranges[n.instrument];
      if (r && n.key !== null && n.role !== 'tune' && n.role !== 'answer') expect(n.key).toBeGreaterThanOrEqual(r[0]);
    }
    expect(a.notes.filter((n) => n.role === 'hits').map((n) => n.instrument)).toEqual(expect.arrayContaining(['timpani', 'cymbal']));
    expect(a.report.writing.join(' ')).toMatch(/stays under the tune/);
    expect(a.report.writing.join(' ')).not.toMatch(/outside its/);
    expect(a.report.tune.join(' ')).toMatch(/Enters at 9\.1 s \(bar 4\)/);
    expect(a.beatSheet[3]).toEqual({ bar: 4, time: 9.1, frame: 218 });
    // Velocities are whole numbers, and the struck notes are a few milliseconds off the grid.
    expect(a.notes.every((n) => Number.isInteger(n.vel))).toBe(true);
  });

  it('plays a texture on a drum as one stroke a beat, not a chord of strokes', () => {
    const score = parseScore('key: G major\nmeter: 4/4\ntempo: 96\npalette: mallets\nparts:\n  tune: marimba\n  comp: {instrument: frame drum, strike: "2 4"}\nchords: "G6 | Cmaj7"\ntune: "G5:4 | B5:4"\n');
    const strokes = arrange(score, { ranges, palette: cat.palettes.mallets }).notes.filter((n) => n.role === 'comp');
    expect(strokes).toHaveLength(4);
    expect(strokes.every((n) => n.key === null)).toBe(true);
  });

  it('picks the layer by velocity, levels zones monotonically, and trims leading sample silence', () => {
    const piano = cat.instruments.piano;
    const soft = pickZone(piano, 60, 30);
    const loud = pickZone(piano, 60, 110);
    expect(soft.zone.vel[1]).toBeLessThan(loud.zone.vel[0]);
    expect(loud.gainDb).toBeGreaterThan(soft.gainDb + 8);
    expect(Math.abs(Math.log2(soft.rate) * 12)).toBeLessThanOrEqual(2);
    // Crossing velocity-layer boundaries on spiccato keeps sounded level (zone.level + gainDb) smooth within 0.5 dB instead of jumping 17 dB.
    const spic78 = pickZone(cat.instruments.spiccato, 57, 78);
    const spic79 = pickZone(cat.instruments.spiccato, 57, 79);
    expect(Math.abs((spic79.zone.level! + spic79.gainDb) - (spic78.zone.level! + spic78.gainDb))).toBeLessThan(0.5);
    // Cello zones with recorded pre-roll carry a positive trim offset.
    const celloB2 = pickZone(cat.instruments.cello, 47, 65);
    expect(celloB2.offset).toBeGreaterThan(0.05);
    const swell = pickZone(cat.instruments.cymbal, null, 80, 3);
    expect(swell.zone.swell).toBe(2);
  });

  it('pads trailing rest on the final bar, allows voiceover beds without a tune, and hints when sync pins jump tempo', () => {
    const buttonEnd = parseScore('key: D major\nmeter: 4/4\ntempo: 96\nparts:\n  tune: piano\nchords: "Dmaj7 | A7:2"\ntune: "F#5:4 | D5:1.5"\n');
    expect(buttonEnd.lines.tune.filter((n) => n.bar === 2)).toEqual([
      { bar: 2, beat: 1, dur: 1.5, pitch: 74 },
      { bar: 2, beat: 2.5, dur: 2.5, pitch: null },
    ]);

    const bedScore = parseScore('key: F major\nmeter: 4/4\ntempo: 76\nloudness: bed\nparts:\n  pad: {instrument: strings, pad: true}\n  pulse: {instrument: harp, arp: "0 2 1 2", unit: 0.5}\nchords: "Fmaj7 | Dm9 | Bbmaj7 | C7sus4"\n');
    expect(bedScore.parts.find((p) => p.role === 'tune')).toBeUndefined();
    const bedArr = arrange(bedScore, { ranges, palette: cat.palettes.chamber });
    expect(bedArr.report.writing.join(' ')).toContain('stay voiced warm under speech');
    expect(bedArr.report.writing.join(' ')).not.toContain('reaches up to the tune');
    expect(bedArr.report.tune.join(' ')).not.toContain('more rest than tune');

    const pinned = parseScore('key: C major\nmeter: 4/4\ntempo: 96\nlength: 20\nsync:\n  - {at: 5.0, bar: 3, beat: 1, name: cutA}\n  - {at: 11.2, bar: 5, beat: 1, name: cutB}\nparts:\n  tune: piano\nchords: "C | G | Am | F | C | G | C | C"\ntune: "C5:4 | B4:4 | A4:4 | G4:4 | E5:4 | D5:4 | C5:4 | C5:4"\n');
    const solved = solveTempo(pinned);
    // Pins remain exact as written, with a concrete suggestion for nearby beats.
    expect(solved.map.time(2 * 4)).toBeCloseTo(5.0, 6);
    expect(solved.map.time(4 * 4)).toBeCloseTo(11.2, 6);
    expect(solved.lines.join(' ')).toContain('Nearby lower-step pins:');
    expect(isBedScore(bedScore)).toBe(true);
    expect(isBedScore(pinned)).toBe(false);
  });

  it('expands diatonic motif sequences, cross-bar ties, ornaments, N.C. drops, ostinato/dance textures, and seamless loops', () => {
    const doc = [
      'key: E harmonic minor',
      'meter: 4/4',
      'tempo: 150',
      'loop: true',
      'palette: chamber',
      'parts:',
      '  tune: violin',
      '  counter: cello',
      '  pulse: {instrument: spiccato, ostinato: gallop, unit: 0.5}',
      '  comp: {instrument: piano, dance: oom-pah, open: true}',
      'motifs:',
      '  m: "E5.:.5 F#5.:.5 G5>:1 B5:2"',
      'chords: "Em | % | N.C. | B7"',
      'tune: "0: B4:1 | 1: m | m(+1) | {D#6}E6-:3 B5:1~ | ~:2 G5:2"',
      'counter: "1: E3:4 | F#3:4 | r:4 | B2:4"',
    ].join('\n');
    const score = parseScore(doc);
    expect(score.loop).toBe(true);
    expect(score.end.ring).toBe(false);
    expect(score.end.fade).toBe(0);
    // Bar 2 motif m(+1) shifts E5 F#5 G5 B5 (76, 78, 79, 83) up one step in E harmonic minor -> F#5 G5 A5 C6 (78, 79, 81, 84)
    expect(score.lines.tune.filter((n) => n.bar === 2).map((n) => n.pitch)).toEqual([78, 79, 81, 84]);
    // Cross-bar tie merges bar 3 beat 4 (B5:1~) with bar 4 (~:2) into a 3-beat note
    const tied = score.lines.tune.find((n) => n.bar === 3 && n.beat === 4)!;
    expect(tied.dur).toBe(3);
    const arr = arrange(score, { ranges, palette: cat.palettes.chamber });
    // Exact 4-bar loop duration at 150 bpm (16 beats * 0.4 s = 6.4 s)
    expect(arr.length).toBeCloseTo(6.4, 5);
    // Bar 3 (3.2 s .. 4.8 s) is N.C., so pulse and comp drop out cleanly during bar 3
    const bar3Comp = arr.notes.filter((n) => (n.role === 'pulse' || n.role === 'comp') && n.t >= 3.25 && n.t < 4.75);
    expect(bar3Comp).toHaveLength(0);

    // Connected stepwise sustained notes engage legato + portamento; custom ostinato cells and ear diagnostics work.
    const legDoc = [
      'key: E minor',
      'meter: 4/4',
      'tempo: 144',
      'palette: orchestral',
      'parts:',
      '  tune: violin',
      '  pulse: {instrument: spiccato, ostinato: "0.75 0.75 0.5"}',
      'chords: "Em | Am | B7 | Em | Em | Am | B7 | Em"',
      'tune: "1: E5:1 F#5:1 G5:2 | A5:2 r:2 | B5:1 C6:1 B5:2 | G5:3 r:1 | B5:1 E6:1 D6:1 C6:1 | B5:2 A5:2 | G5:1 F#5:1 E5:2 | E5:3 r:1"',
    ].join('\n');
    const legArr = arrange(parseScore(legDoc), { ranges, palette: cat.palettes.orchestral });
    const vNotes = legArr.notes.filter((n) => n.role === 'tune');
    expect(vNotes[1].legato).toBe(true);
    expect(vNotes[1].fromKey).toBe(76);
    expect(vNotes[2].phraseEnd).toBe(true);
    expect(legArr.report.ear.join(' ')).not.toMatch(/Breathless|Restless|Early ceiling/);

    // Climax doubling, pedaled harp sustain, gallop root anchoring, walking bass, and hook vitality checks.
    const lushDoc = [
      'key: B minor',
      'meter: 4/4',
      'tempo: 144',
      'palette: chamber',
      'parts:',
      '  tune: {instrument: violin, double: {instrument: flute, bars: "3-4"}}',
      '  pulse: {instrument: spiccato, ostinato: gallop, unit: 0.5}',
      '  arp: {instrument: harp, arp: "0 1 2 3", unit: 0.5, open: true}',
      '  bass: {instrument: pizzicato, beats: "1 3"}',
      'chords: "Bm9 | Gmaj7 | Em9 | F#7"',
      'dynamics: "1: mp | 3: ff"',
      'tune: "0: F#5:.5 | 1: G5>:1.5 F#5:.5 D5:1 r:.5 F#5:.5 | E5:1~ E5:.5 D5:.25 E5:.25 F#5:1.5 r:.5 | B5>:1.5 A5:.5 G5:1 F#5:1 | C#6:2 A#5-:1 r:1"',
    ].join('\n');
    const lushArr = arrange(parseScore(lushDoc), { ranges, palette: cat.palettes.chamber });
    // Flute doubles only bars 3-4 without triggering crowd warnings.
    const dblNotes = lushArr.notes.filter((n) => n.role === 'tune' && n.doubled && n.instrument === 'flute');
    expect(dblNotes.length).toBeGreaterThanOrEqual(5);
    expect(lushArr.report.writing.join(' ')).toContain('stays under the tune');
    // Gallop downbeats (k=0 and k=3) both anchor on the lowest ostinato pedal pitch in bar 1.
    const bar1Spic = lushArr.notes.filter((n) => n.role === 'pulse' && !n.doubled && n.t < 1.6);
    expect(bar1Spic[0].key).toBe(bar1Spic[3].key);
    // Pedaled harp arpeggio notes sustain sympathetically well past a single 0.5-beat unit (~0.21 s).
    const bar1Harp = lushArr.notes.filter((n) => n.role === 'arp' && n.t < 1.5);
    expect(bar1Harp[0].dur).toBeGreaterThan(0.5);
    // Bass walks from B down through A on beat 3 into Gmaj7.
    const bar1Bass = lushArr.notes.filter((n) => n.role === 'bass' && n.t < 1.6);
    expect(bar1Bass.map((n) => n.key! % 12)).toEqual([11, 9]);

    // Bland beat-1-locked scale exercise over 12 bars triggers Grid-locked rhythm and Scale-exercise contour.
    const blandDoc = [
      'key: D major',
      'meter: 4/4',
      'tempo: 132',
      'parts:',
      '  tune: piano',
      'chords: "D | G | A | D | D | G | A | D | D | G | A | D"',
      'tune: "1: D5:.5 E5:.5 F#5:1 G5:.5 F#5:.5 E5:1 | D5:2 r:2 | E5:.5 F#5:.5 G5:1 A5:.5 G5:.5 F#5:1 | E5:2 r:2 | F#5:.5 G5:.5 A5:1 B5:.5 A5:.5 G5:1 | F#5:2 r:2 | G5:.5 A5:.5 B5:1 A5:.5 G5:.5 F#5:1 | E5:2 r:2 | F#5:.5 G5:.5 A5:1 G5:.5 F#5:.5 E5:1 | D5:2 r:2 | E5:.5 F#5:.5 G5:1 F#5:.5 E5:.5 D5:1 | D5:3 r:1"',
    ].join('\n');
    const blandEar = arrange(parseScore(blandDoc), { ranges, palette: cat.palettes.chamber }).report.ear.join(' ');
    expect(blandEar).toContain('Grid-locked rhythm');
    expect(blandEar).toContain('Scale-exercise contour');
    expect(blandEar).toContain('Static chord loop');
  });

  it('resolves cuts beside the score first, then falls back to cwd', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'favilla-music-cuts-'));
    try {
      const work = path.join(tmp, 'work');
      const scratch = path.join(tmp, 'scratch');
      fs.mkdirSync(work, { recursive: true });
      fs.mkdirSync(scratch, { recursive: true });
      fs.writeFileSync(path.join(work, 'cuts.yaml'), 'fps: 24\nhits:\n  - {at: 2.0, what: cwdMarker}\n');
      const ctx = {
        cwd: work,
        turn: 't1',
        model: { vision: false },
        checkpoints: { capture: () => {} },
        files: { recordWrite: () => {}, checkEditable: () => undefined },
      } as unknown as ToolContext;
      const doc = 'key: C major\nmeter: 4/4\ntempo: 120\ncuts: cuts.yaml\nparts:\n  tune: piano\nchords: "C | G | Am | F"\ntune: "C5:4 | B4:4 | A4:4 | G4:4"\n';

      // No cuts.yaml in scratch -> falls back to work/cuts.yaml.
      const fromCwd = await musicTool.execute({ path: path.join(scratch, 'draft.music.yaml'), doc, plan: true }, ctx);
      expect(fromCwd.isError).toBeFalsy();
      expect(fromCwd.content).toContain('cwdMarker');

      // When cuts.yaml also exists beside the score, the one beside the score wins.
      fs.writeFileSync(path.join(scratch, 'cuts.yaml'), 'fps: 24\nhits:\n  - {at: 2.0, what: besideMarker}\n');
      const beside = await musicTool.execute({ path: path.join(scratch, 'draft2.music.yaml'), doc, plan: true }, ctx);
      expect(beside.isError).toBeFalsy();
      expect(beside.content).toContain('besideMarker');
      expect(beside.content).not.toContain('cwdMarker');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it.skipIf(!findBrowser())('reports the level of an answer part that speaks in the tune gaps', async () => {
    const sr = 48000;
    const n = sr; // 1 s mono 16-bit WAV at 440 Hz
    const wav = Buffer.alloc(44 + n * 2);
    wav.write('RIFF', 0);
    wav.writeUInt32LE(36 + n * 2, 4);
    wav.write('WAVEfmt ', 8);
    wav.writeUInt32LE(16, 16);
    wav.writeUInt16LE(1, 20);
    wav.writeUInt16LE(1, 22);
    wav.writeUInt32LE(sr, 24);
    wav.writeUInt32LE(sr * 2, 28);
    wav.writeUInt16LE(2, 32);
    wav.writeUInt16LE(16, 34);
    wav.write('data', 36);
    wav.writeUInt32LE(n * 2, 40);
    for (let i = 0; i < n; i++) wav.writeInt16LE(Math.round(16000 * Math.sin((2 * Math.PI * 440 * i) / sr)), 44 + i * 2);

    const dspScript = fs.readFileSync(path.join(__dirname, '..', 'assets', 'music', 'dsp.js'), 'utf8');
    const script = fs.readFileSync(path.join(__dirname, '..', 'assets', 'music', 'render.js'), 'utf8');
    const server = http.createServer((req, res) => {
      if (req.url === '/render.html') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        return void res.end(`<!doctype html><html><body><script>${dspScript}</script><script>${script}</script></body></html>`);
      }
      if (req.url === '/tone.wav') {
        res.writeHead(200, { 'Content-Type': 'audio/wav' });
        return void res.end(wav);
      }
      if (req.method === 'POST' && req.url === '/out') {
        req.resume();
        req.on('end', () => {
          res.writeHead(200);
          res.end('ok');
        });
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const browser = new BrowserSession(findBrowser()!, false);
    try {
      await browser.start();
      const job = {
        tuneSpans: [[0, 0.8], [2.0, 2.8]],
        tuneNotes: [[0, 1.0], [2.0, 1.0]],
        length: 4.0,
        room: 'dry',
        lufs: -14,
        peak: -1.2,
        fade: 0.2,
        out: `${base}/out`,
        parts: [
          { role: 'tune', sustained: false, levelDb: 0, carve: 0, send: 0.1, notes: [{ url: `${base}/tone.wav`, rate: 1, gainDb: 0, t: 0, dur: 0.9, attack: 0.01, release: 0.1, pan: 0 }, { url: `${base}/tone.wav`, rate: 1, gainDb: 0, t: 2.0, dur: 0.9, attack: 0.01, release: 0.1, pan: 0 }] },
          { role: 'answer', sustained: false, levelDb: -12, carve: 2, send: 0.1, notes: [{ url: `${base}/tone.wav`, rate: 1.5, gainDb: 0, t: 1.1, dur: 0.7, attack: 0.01, release: 0.1, pan: 0.2 }, { url: `${base}/tone.wav`, rate: 1.5, gainDb: 0, t: 3.1, dur: 0.7, attack: 0.01, release: 0.1, pan: 0.2 }] },
        ],
      };
      const m = (await browser.evaluatePage(`${base}/render.html`, `window.__music(${JSON.stringify(job)})`, 30_000)) as { front: { role: string }[]; apart: { role: string; overall: number }[] };
      expect(m.front.find((f) => f.role === 'answer')).toBeUndefined();
      const ans = m.apart.find((a) => a.role === 'answer');
      expect(ans).toBeDefined();
      expect(ans!.overall).toBeGreaterThan(9);
      expect(ans!.overall).toBeLessThan(15);

      const loopJob = {
        ...job,
        room: 'salon',
        loop: true,
        fade: 0,
        parts: [
          {
            role: 'tune',
            sustained: true,
            soloist: true,
            levelDb: 0,
            carve: 0,
            send: 0.1,
            notes: [
              { url: `${base}/tone.wav`, rate: 1, offset: 0.02, vel: 72, gainDb: 0, t: 0, dur: 0.8, attack: 0.02, release: 0.15, pan: 0, vibCents: 9, vibRate: 0.5 },
              { url: `${base}/tone.wav`, rate: 1.12246, fromRate: 1, legato: true, phraseEnd: true, offset: 0.02, vel: 86, gainDb: 1.5, t: 0.78, dur: 1.1, attack: 0.02, release: 0.15, pan: 0, vibCents: 9, vibRate: 0.5 },
            ],
          },
        ],
      };
      const lm = (await browser.evaluatePage(`${base}/render.html`, `window.__music(${JSON.stringify(loopJob)})`, 30_000)) as { seamDb: number; clicks: number };
      expect(lm.seamDb).toBeLessThanOrEqual(-36);
      expect(lm.clicks).toBe(0);
    } finally {
      browser.close();
      server.close();
    }
  }, 30_000);

  it('keeps legato runs in steady bow core, preserves 0: pickup timing, and snaps crisp chord backing', () => {
    const cat = catalogue();
    const vln = cat.instruments.violin;
    // Agile legato soft note avoids slow-swell _p dropout and seeks straight to calibrated steady bow core.
    const agile = pickZone(vln, 76, 73, undefined, { dur: 0.18, legato: true });
    expect(agile.zone.vel[1]).toBeGreaterThanOrEqual(100);
    expect(agile.offset).toBeGreaterThanOrEqual(0.03);

    // High-register psychoacoustic taper softens piercing notes above F#5 relative to midrange at equal zone/vel.
    const pno = cat.instruments.piano;
    const midPick = pickZone(pno, 72, 82);
    const highPick = pickZone(pno, 91, 82);
    expect(highPick.gainDb - (pno.level! - (highPick.zone.level ?? pno.level!))).toBeLessThan(
      midPick.gainDb - (pno.level! - (midPick.zone.level ?? pno.level!)) - 2.5,
    );

    // Non-looping 0: pickup bar plays sequentially before bar 1 downbeat instead of clamping onto t=0.
    const score = parseScore([
      'cue: pickup-and-crisp',
      'key: D major',
      'meter: 4/4',
      'tempo: 120',
      'parts:',
      '  tune: piano',
      '  comp: { instrument: spiccato, ostinato: gallop }',
      '  chop: { instrument: piano, dance: offbeat }',
      'chords: "Dmaj9 | A/C#"',
      'tune: "0: A4:.5 B4:.5 | 1: E5:1 F#5:1 A5:2 | C#5:2 E5:2"',
    ].join('\n'));
    const arr = arrange(score);
    const tuneNotes = arr.notes.filter((n) => n.role === 'tune' && !n.doubled).sort((a, b) => a.t - b.t);
    expect(tuneNotes[0].t).toBeLessThan(0.02);
    expect(tuneNotes[1].t).toBeGreaterThan(0.22);
    expect(tuneNotes[2].t).toBeGreaterThan(0.47);
    // Chord-tone piano melody notes sustain under damper-pedal connection across Dmaj9.
    expect(tuneNotes[2].dur).toBeGreaterThan(0.6);
    // Adjacent melody velocities stay smooth without jackhammer jumps.
    expect(Math.abs(tuneNotes[2].vel - tuneNotes[3].vel)).toBeLessThanOrEqual(6);

    // Primary ostinato downbeats voice crisp double-stops and dance offbeats carry crisp damper release.
    const compDownbeat = arr.notes.filter((n) => n.role === 'comp' && Math.abs(n.t - 0.5) < 0.03);
    expect(compDownbeat.length).toBe(2);
    expect(compDownbeat.every((n) => n.crisp)).toBe(true);
    const chopOffbeats = arr.notes.filter((n) => n.role === 'chop');
    expect(chopOffbeats.every((n) => n.crisp)).toBe(true);

    // Solo violin stays pure without hidden mid-phrase strings pop-ins, and dotted/cadence checks work.
    const vlnScore = parseScore([
      'cue: warm-vln',
      'key: B minor',
      'meter: 4/4',
      'tempo: 138',
      'parts:',
      '  tune: violin',
      '  counter: cello',
      '  pulse: { instrument: spiccato, ostinato: gallop }',
      'chords: "Bm | F#7 | G | A | Bm | Em | F#7 | Bm | G | A | F#7 | Bm"',
      'tune: "1: F#5:1.5 E5:.5 D5:1.5 C#5:.5 | B4:1.5 C#5:.5 D5:1.5 E5:.5 | F#5:1.5 G5:.5 A5:1.5 G5:.5 | F#5:1.5 E5:.5 D5:2 | F#5:1.5 E5:.5 D5:1.5 C#5:.5 | G5:1.5 F#5:.5 E5:1.5 D5:.5 | C#5:1.5 D5:.5 E5:1.5 F#5:.5 | B4:1.5 C#5:.5 D5:2 | G5:1.5 F#5:.5 E5:1.5 D5:.5 | E5:1.5 F#5:.5 G5:1.5 A5:.5 | F#5:1.5 E5:.5 D5:1.5 C#5:.5 | E5:1 r:3"',
      'counter: "1: F5:2 r:2"',
      'dynamics: "1: mf"',
    ].join('\n'));
    const vlnArr = arrange(vlnScore, { palette: cat.palettes.orchestral });
    expect(vlnArr.notes.some((n) => n.role === 'tune' && n.doubled && n.instrument === 'strings')).toBe(false);
    expect(vlnArr.report.writing.join(' ')).toContain('bar 1 tune F#5 vs counter F5');
    const vlnEar = vlnArr.report.ear.join(' ');
    expect(vlnEar).toContain('Dotted-rhythm monotony');
    expect(vlnEar).toContain('Weak final cadence');

    // Neighbor-zone round-robin alternates sample zones on repeated hits, ensemble sustained blends CC1 continuously, and sixth doubling + key modulation work.
    const spic0 = pickZone(cat.instruments.spiccato, 62, 84, undefined, { rr: 0 });
    const spic1 = pickZone(cat.instruments.spiccato, 62, 84, undefined, { rr: 1 });
    expect(spic1.zone.sha).not.toBe(spic0.zone.sha);
    const ensMid = pickZone(cat.instruments.strings, 69, 75, undefined, { dur: 1.2, dynamicPhrase: true, ensemble: true });
    expect(ensMid.blend).toBeDefined();

    const modScore = parseScore([
      'cue: salon-lift',
      'keys: "1: F major | 3: G major"',
      'meter: 4/4',
      'tempo: 140',
      'motifs:',
      '  m: "F5:1 G5:1 A5:2"',
      'parts:',
      '  tune: { instrument: piano, double: { instrument: flute, harmony: sixth, bars: "3-4" } }',
      '  comp: { instrument: piano, dance: oom-pah }',
      'chords: "F | C7 | G | D7"',
      'tune: "1: m | G5:2 C6:2 | m(+1) | B5:2 G5:2"',
    ].join('\n'));
    // In bar 3 (G major), motif m (F5=77, G5=79, A5=81) shifted +1 step in G major yields G5(79), A5(81), B5(83).
    expect(modScore.lines.tune.filter((n) => n.bar === 3).map((n) => n.pitch)).toEqual([79, 81, 83]);
    const modArr = arrange(modScore, { ranges, palette: cat.palettes.chamber });
    const fluteSixth = modArr.notes.filter((n) => n.role === 'tune' && n.doubled && n.instrument === 'flute');
    // Diatonic 6th below G5 (79) in G major is B4 (71).
    expect(fluteSixth[0].key).toBe(71);
    // Dance chords roll upward by 7 ms per voice with top pinky note voiced brighter than inner voices.
    const beat2Chord = modArr.notes.filter((n) => n.role === 'comp' && n.t > 0.35 && n.t < 0.55).sort((a, b) => a.key! - b.key!);
    expect(beat2Chord[beat2Chord.length - 1].t).toBeGreaterThan(beat2Chord[0].t + 0.005);
    expect(beat2Chord[beat2Chord.length - 1].vel).toBeGreaterThan(beat2Chord[0].vel);

    // Round 7: 4-zone crisp shaker round-robin cycles cleanly regardless of velocity, choir/celesta apply tune calibration,
    // b6->5 sighing appoggiaturas pass cleanly, dynamics evolve dance/arp density, and wall-to-wall 5+ part cues trigger staging advice.
    const shShas = [0, 1, 2, 3].map((rr) => pickZone(cat.instruments.shaker, null, 70 + rr * 5, undefined, { rr }).zone.sha);
    expect(new Set(shShas).size).toBe(4);
    const choirPick = pickZone(cat.instruments.choir, 45, 76, undefined, { dur: 1.5 });
    expect(choirPick.detuneCents).toBeDefined();

    const sighScore = parseScore([
      'cue: sigh-and-stage',
      'key: B minor',
      'meter: 4/4',
      'tempo: 132',
      'parts:',
      '  tune: oboe',
      '  pad: choir',
      '  comp: { instrument: piano, dance: oom-pah }',
      '  arp: { instrument: celesta, arp: up, rate: 8 }',
      '  bass: { instrument: bassoon, bass: chord }',
      'chords: "Bm | F#7 | G | F#7 | Bm | Em | F#7 | Bm | G | D | Em | F#7"',
      'tune: "1: G5:1 F#5:2 D5:1 | E5:1 C#5:2 F#4:1 | B4:2 D5:2 | C#5:3 r:1 | G5:1 F#5:2 B4:1 | G5:2 E5:2 | F#5:2 C#5:2 | B4:3 r:1 | B5:1 A5:1 G5:2 | F#5:2 D5:2 | E5:1 F#5:1 G5:2 | F#5:3 r:1"',
      'dynamics: "1: p | 9: f"',
    ].join('\n'));
    const sighArr = arrange(sighScore, { ranges, palette: cat.palettes.orchestral });
    // G5:1 -> F#5:2 over Bm (where choir holds F#3/F#4) is a true b6->5 sighing appoggiatura, not a semitone clash!
    expect(sighArr.report.writing.join(' ')).not.toContain('Semitone tension');
    expect(sighArr.report.ear.join(' ')).not.toContain('Harmonic rub');
    expect(sighArr.report.ear.join(' ')).toContain('Wall-to-wall full texture');
    // At bar 1 (p, vel<=48), dance upper chords stay delicate 2-note voicings; at bar 9 (f, vel>=82), full 3-note voicings open up.
    const bar1Dance = sighArr.notes.filter((n) => n.role === 'comp' && n.t > 0.4 && n.t < 0.6);
    const bar9Start = sighArr.beatSheet[8].time;
    const bar9Dance = sighArr.notes.filter((n) => n.role === 'comp' && n.t > bar9Start + 0.4 && n.t < bar9Start + 0.6);
    expect(bar1Dance.length).toBe(2);
    expect(bar9Dance.length).toBeGreaterThanOrEqual(3);
  });

  it('writes doc and returns full SYNC/WRITING/TUNE/EAR report in plan mode without launching a browser', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'favilla-music-plan-'));
    try {
      const planOut = await musicTool.execute(
        {
          path: 'draft.music.yaml',
          plan: true,
          doc: [
            'cue: plan-check',
            'key: E dorian',
            'meter: 4/4',
            'tempo: 96',
            'palette: pastoral',
            'parts:',
            '  tune: oboe',
            '  pad: { instrument: strings, pad: true }',
            '  bass: { instrument: bassoon, beats: "1 3" }',
            'chords: "Em9 | A9 | Cmaj7 | Bm7"',
            'tune: "1: E5:1 G5:1 B5:2 | A5:2 F#5:2 | G5:1 A5:1 B5:2 | A5:3 r:1"',
          ].join('\n'),
        },
        {
          cwd: tmp,
          turn: 1,
          files: { checkEditable: () => undefined, recordWrite: () => undefined } as never,
          checkpoints: { capture: () => undefined } as never,
          browser: () => { throw new Error('plan mode must not launch browser'); },
        } as never,
      );
      expect(planOut.isError).toBeFalsy();
      expect(planOut.content).toContain('WRITING');
      expect(planOut.content).toContain('TUNE');
      expect(planOut.content).toContain('PLAN');
      expect(fs.existsSync(path.join(tmp, 'draft.music.yaml'))).toBe(true);
      expect(fs.existsSync(path.join(tmp, 'draft.beats.json'))).toBe(true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('keeps soloists on a single coherent core across durations while morphing ensemble CC1 continuously, alternates spiccato RR1/RR2, and softens bars entrances/exits', () => {
    const cat = catalogue();
    // 1) Ensemble strings produce continuous CC1 soft+loud layer pairs across BOTH short and long notes (no 0.36s flip).
    for (const dur of [0.22, 1.0]) {
      const pick = pickZone(cat.instruments.strings, 76, 80, undefined, { dur, dynamicPhrase: true, ensemble: true });
      expect(pick.blend?.cc1).toBe(true);
      expect(pick.zone.sha).not.toBe(pick.blend!.zone.sha);
    }
    // 2) Soloists (violin, flute) never crossfade unsynchronized _p/_f CC1 takes, keeping identical zone & desk-silk ratio across short/long notes and p..f velocities.
    for (const name of ['violin', 'flute'] as const) {
      const shortP = pickZone(cat.instruments[name], 76, 56, undefined, { dur: 0.22, dynamicPhrase: true });
      const longF = pickZone(cat.instruments[name], 76, 96, undefined, { dur: 1.0, dynamicPhrase: true });
      expect(shortP.zone.sha).toBe(longF.zone.sha);
      expect(shortP.blend?.cc1).toBeUndefined();
      expect(longF.blend?.cc1).toBeUndefined();
      expect(shortP.blend?.zone.sha).toBe(longF.blend?.zone.sha);
      expect(longF.gainDb).toBeGreaterThan(shortP.gainDb + 4);
    }
    // 3) Spiccato alternates distinct same-key RR1/RR2 recordings across consecutive hits.
    const r0 = pickZone(cat.instruments.spiccato, 76, 86, undefined, { dur: 0.2, rr: 0 });
    const r1 = pickZone(cat.instruments.spiccato, 76, 86, undefined, { dur: 0.2, rr: 1 });
    expect(r0.zone.key).toBe(r1.zone.key);
    expect(r0.zone.sha).not.toBe(r1.zone.sha);
    // 4) arrange() shapes phrase-level CC11 arches, syncs double voices, marks rebow, and softens bars: pad entrances/exits.
    const parsed = parseScore([
      'cue: expr-test',
      'key: D minor',
      'meter: 4/4',
      'tempo: 100',
      'palette: orchestral',
      'parts:',
      '  tune: { instrument: violin, double: climax }',
      '  pad: { instrument: strings, pad: true, bars: "2-3" }',
      'dynamics: "1: mp | 2: f | 4: p"',
      'chords: "Dm | Gm | A7 | Dm"',
      'tune: "1: D5:1 F5:1 A5:2 | A5:1 D6:1 C6:2 | A5:2 G5:2 | F5:4"',
    ].join('\n'));
    const arr = arrange(parsed);
    const tuneNotes = arr.notes.filter((n) => n.role === 'tune' && !n.doubled);
    const doubledNotes = arr.notes.filter((n) => n.role === 'tune' && n.doubled);
    expect(tuneNotes.every((n) => n.exprStart !== undefined && n.exprPeak !== undefined && n.exprEnd !== undefined)).toBe(true);
    expect(doubledNotes.length).toBeGreaterThan(0);
    expect(doubledNotes.every((n) => n.exprStart !== undefined && n.exprPeak !== undefined && n.exprEnd !== undefined)).toBe(true);
    // Repeated A5 at bar 2 beat 1 and wide leap A5->D6 should carry rebow micro-articulation.
    expect(tuneNotes.some((n) => n.rebow)).toBe(true);
    // Mid-piece pad entrance on bar 2 swells in softly (exprStart < 0.55) and exit on bar 3 tapers (exprEnd < 0.65).
    const padNotes = arr.notes.filter((n) => n.role === 'pad').sort((a, b) => a.t - b.t);
    expect(padNotes[0].exprStart).toBeLessThan(0.55);
    expect(padNotes[padNotes.length - 1].exprEnd).toBeLessThan(0.65);
  });

  it('supports multi-bar motifs, copy(A-B) section reuse, phase tempos, loop_from, cathedral room, and hook/clutter diagnostics', () => {
    const score = parseScore([
      'cue: boss-full-test',
      'key: D harmonic minor',
      'meter: 3/4',
      'tempos: "1: 112 | 5: 138 | 13: 146"',
      'room: cathedral',
      'loop_from: 5',
      'palette: orchestral',
      'parts:',
      '  tune: violin',
      '  p1: { instrument: spiccato, ostinato: gallop, unit: 0.5, bars: "5-16" }',
      '  p2: { instrument: harp, arp: "0 1 2 1 2 1", unit: 0.5, bars: "5-16" }',
      '  p3: { instrument: harpsichord, dance: waltz, bars: "5-16" }',
      '  bass: { instrument: bass, beats: "1 3", bars: "5-16" }',
      'chords: |',
      '  1: Dm | Bbmaj7 | Gm7 | A7',
      '  5: copy(1-4)',
      '  9: Gm7 | C7 | Fmaj7 | A7',
      '  13: copy(1-4)',
      'motifs:',
      '  flat: "D5:1 E5:1 D5:1"',
      '  hook: "D5:1 A5:.5 Bb5:.5 A5:1 | G5:1.5 F5:.5 E5:1"',
      'tune: |',
      '  1: hook | hook(+1)',
      '  5: copy(1-4)',
      '  9: G5:1 Bb5:1 D6:1 | C6:2 Bb5:1 | A5:2 G5:1 | A5:2 r:1',
      '  13: copy(1-4, +1oct)',
      'dynamics: "1: p | 5: f | 13: ff"',
    ].join('\n'));
    expect(score.room).toBe('church');
    expect(score.loop).toBe(true);
    expect(score.loopFrom).toBe(5);
    expect(score.bars).toBe(16);
    expect(score.tempoChanges.length).toBe(3);
    const arr = arrange(score);
    // Bar 1-4 at 112 bpm (12 beats = 6.428 s), bars 5-12 at 138 bpm, bars 13-16 at 146 bpm.
    expect(arr.beatSheet[4].time).toBeCloseTo((60 * 12) / 112, 2);
    // Bar 13 copied bar 1-4 up an octave: first note of bar 13 is D6 (86) vs bar 1 D5 (74).
    const bar1First = score.lines.tune.find((n) => n.bar === 1 && n.pitch !== null)!;
    const bar13First = score.lines.tune.find((n) => n.bar === 13 && n.pitch !== null)!;
    expect(bar13First.pitch! - bar1First.pitch!).toBe(12);
    // Diagnostics catch both the flat 2-semitone motif and the 3-way rhythmic backing clutter in bars 5-16.
    expect(arr.report.ear.join(' ')).toContain('Low-contrast motif "flat"');
    expect(arr.report.ear.join(' ')).toContain('Busy backing clutter');
  });

  it('supports compositional motif operators: fit, head/tail tie detach, half1/half2, invert, double/half, orn, and composable copy', () => {
    const score = parseScore([
      'cue: develop-ops-test',
      'key: F# minor',
      'meter: 4/4',
      'tempo: 132',
      'palette: orchestral',
      'parts:',
      '  tune: violin',
      '  pad: { instrument: strings, pad: true }',
      '  bass: { instrument: bass, beats: "1 3" }',
      'chords: |',
      '  F#m | Dmaj7 | Bm7 | E7 |',
      '  F#m | Dmaj7 | C#7 | F#m |',
      '  Dmaj7 | E7 | F#m | C#7 |',
      '  Dmaj7 | Bm7 | C#7 | F#m',
      'motifs:',
      '  theme: "C#5:1 A5:1 G#5:.5 F#5:.5 F#5:1~ | ~:1 D5:1 C#5:1 r:1"',
      '  cell: "F#5:1 A5:1 G#5:1 E5:1"',
      'tune: |',
      '  1: theme | theme(+1, fit)',
      '  5: theme(head, fit) | theme(tail, fit) | cell(half1) cell(half2, +2, fit) | cell(invert, fit)',
      '  9: cell(double, fit)',
      '  11: theme(half, +1oct, fit) | cell(orn, fit)',
      '  13: copy(1-2, +1oct, fit, orn) | C#6:2 B5:1 G#5:1 | F#5:4',
      'dynamics: "1: mp | 9: f | 13: ff"',
    ].join('\n'));
    expect(score.bars).toBe(16);
    const byBar = (b: number) => score.lines.tune.filter((n) => n.bar === b && n.pitch !== null);
    // Bar 1 starts C#5 (73) leaping up to A5 (81); bar 3 (+1, fit over Bm7 = B D F# A) snaps strong beat 1 cleanly onto Bm7 chord tone.
    const bm7Pcs = new Set([11, 2, 6, 9]);
    expect(bm7Pcs.has(byBar(3)[0].pitch! % 12)).toBe(true);
    // Bar 6 used theme(tail, fit): detached the leading cross-bar tie (~:1) into a concrete pitched note cleanly without throwing.
    expect(byBar(6)[0].pitch).not.toBeNull();
    // Bar 8 inverted cell (originally rising F#5->A5, now descending from F#5).
    expect(byBar(8)[1].pitch!).toBeLessThan(byBar(8)[0].pitch!);
    // Bar 9-10 augmented 1-bar cell via double into 2 full bars (2 beats per note).
    expect(byBar(9)[0].dur).toBeCloseTo(2, 2);
    expect(byBar(10).length).toBeGreaterThan(0);
    // Bar 11 compressed 2-bar theme via half into 1 bar shifted up an octave.
    expect(byBar(11).length).toBeGreaterThanOrEqual(4);
    expect(byBar(11)[0].pitch!).toBeGreaterThanOrEqual(84);
    // Bar 12-13 ornament operator added grace notes or passing motion while preserving exact 4-beat bars.
    expect(score.lines.tune.some((n) => (n.bar === 12 || n.bar === 13 || n.bar === 14) && n.grace !== undefined)).toBe(true);
  });

  it('catches scale-filler noodling, stagnant verbatim loops, premature tutti, and flat loop turnarounds in craft diagnostics', () => {
    const stagnant = parseScore([
      'cue: stagnant-boss',
      'key: E minor',
      'meter: 4/4',
      'tempo: 140',
      'loop_from: 1',
      'palette: orchestral',
      'parts:',
      '  tune: violin',
      '  p1: { instrument: spiccato, ostinato: pulse, unit: 0.5 }',
      '  p2: { instrument: strings, pad: true }',
      '  p3: { instrument: choir, pad: true }',
      '  p4: { instrument: horn, pad: true }',
      '  bass: { instrument: bass, beats: "1 3" }',
      '  drums: { instrument: timpani, beats: "1 3" }',
      'chords: |',
      '  1: Em | C | D | Em',
      '  5: copy(1-4) | 9: copy(1-4) | 13: copy(1-4) | 17: copy(1-4) | 21: copy(1-4)',
      'motifs:',
      '  same: "E5:1 B5:1 A5:1 G5:1 | F#5:2 E5:2"',
      'tune: |',
      '  1: same | E5:.5 F#5:.5 G5:.5 A5:.5 B5:.5 C6:.5 B5:.5 A5:.5 | G5:.5 F#5:.5 E5:.5 D5:.5 E5:2',
      '  5: same | E5:.5 F#5:.5 G5:.5 A5:.5 B5:.5 C6:.5 B5:.5 A5:.5 | G5:.5 F#5:.5 E5:.5 D5:.5 E5:2',
      '  9: same | G5:.5 A5:.5 B5:.5 C6:.5 D6:.5 C6:.5 B5:.5 A5:.5 | G5:4',
      '  13: same | A5:.5 G5:.5 F#5:.5 E5:.5 D5:.5 E5:.5 F#5:.5 G5:.5 | E5:4',
      '  17: same | E5:2 G5:2 | A5:2 G5:2',
      '  21: same | F#5:2 G5:2 | E5:4',
      'dynamics: "1: ff | 17: ff"',
    ].join('\n'));
    const report = arrange(stagnant).report.ear.join('\n');
    expect(report).toContain('Scale-filler noodling');
    expect(report).toContain('Stagnant verbatim loop');
    expect(report).toContain('Premature tutti');
    expect(report).toContain('Flat climax escalation');
    expect(report).toContain('Flat loop turnaround');
  });

  it('calibrates solo violin intonation, skips wolf outliers with sul-A warmth, fuses first-desk silk, and guards extreme E-string tessitura', () => {
    const cat = catalogue();
    const vln = cat.instruments.violin;
    const a4f = vln.zones.find((z) => z.file.endsWith('LLVln_ArcoVib_A4_f.wav'));
    const e5f = vln.zones.find((z) => z.file.endsWith('LLVln_ArcoVib_E5_f.wav'));
    const c4p = vln.zones.find((z) => z.file.endsWith('LLVln_ArcoVib_C4_p.wav'));
    expect(a4f?.tune).toBe(-13);
    expect(e5f?.tune).toBe(-13);
    expect(c4p?.tune).toBe(-22);

    // Sustained dynamicPhrase violin pick skips muffled wolf C5_f (72), pitches E5_f (76) down warmly (rate < 1), and blends chamber violin desk across all notes.
    const c5Pick = pickZone(vln, 72, 92, undefined, { dur: 0.75, legato: true, dynamicPhrase: true });
    expect(c5Pick.zone.key).toBe(76);
    expect(c5Pick.rate).toBeLessThan(1);
    expect(c5Pick.detuneCents).toBe(-13);
    expect(c5Pick.blend).toBeDefined();
    expect(c5Pick.blend?.cc1).toBeUndefined();
    expect(c5Pick.blend?.zone.file).toMatch(/VlnEns|ViolaEns/);

    // Self-unison `double: violin` routes to lush `strings` section silk instead of dropping notes, and extreme violin tessitura triggers EAR warning.
    const screech = parseScore([
      'cue: screech-violin',
      'key: E minor',
      'meter: 4/4',
      'tempo: 132',
      'parts:',
      '  tune: { instrument: violin, double: violin }',
      '  bass: { instrument: bass, beats: "1 3" }',
      'chords: |',
      '  1: Em | C | D | B7',
      '  5: copy(1-4) | 9: copy(1-4) | 13: copy(1-4)',
      'motifs:',
      '  cry: "B5:1.5 E6:.5 D6:1 C6:1 | B5:2 F#5:2"',
      'tune: |',
      '  1: cry | cry(+1, fit)',
      '  5: cry | cry(-1, fit)',
      '  9: cry(+2, fit) | cry',
      '  13: cry(+1, fit) | E5:4',
      'dynamics: "1: f"',
    ].join('\n'));
    const arr = arrange(screech);
    expect(arr.notes.some((n) => n.role === 'tune' && n.doubled && n.instrument === 'strings')).toBe(true);
    expect(arr.report.ear.join('\n')).toContain('Piercing extreme violin tessitura');
  });

  it('supports octave-drive bass, mod/sync pop operators, ABAC reharmonized hooks, and boss groove diagnostics', () => {
    const cat = catalogue();
    expect(cat.palettes.orchestral).toContain('frame drum');
    expect(cat.palettes.chamber).toContain('frame drum');

    const popBoss = parseScore([
      'cue: pop-boss-hook',
      'keys: "1: F# minor | 9: G# minor"',
      'meter: 4/4',
      'tempo: 156',
      'palette: orchestral',
      'parts:',
      '  tune: { instrument: violin }',
      '  bass: { instrument: bass, bass: octave, unit: 0.5 }',
      '  kick: { instrument: bass drum, beats: "1 2.5 3" }',
      '  snare: { instrument: frame drum, beats: "2 4" }',
      'chords: |',
      '  1: F#m | Dmaj7 | E7 | C#7',
      '  5: Bm9 | G#m7b5:2 C#7:2 | Dmaj7:2 E7:2 | F#m',
      '  9: Emaj7 | F#7 | D#7 | G#m',
      'motifs:',
      '  sabi: "F#5:1 C#5:1 A5:1 G#5:.5 F#5:.5~ | ~:1.5 E5:.5 F#5:1 C#5:1"',
      'tune: |',
      '  1: sabi(sync) | B4:1.5 C#5:.5 D5:1 E5:1~',
      '  5: sabi(sync, fit) | ~:1 A5:1 G#5:1 F#5:1',
      '  9: sabi(mod, fit) | D#5:1.5 F#5:.5 G#5:2',
      'dynamics: "1: f | 9: ff"',
    ].join('\n'));
    const ranges = Object.fromEntries(Object.entries(cat.instruments).flatMap(([k, v]) => (v.range ? [[k, v.range] as const] : [])));
    const arr = arrange(popBoss, { ranges });

    // `bass: octave` alternates low root and +12st upper octave cleanly on 8th notes without chord double-stops.
    const bassBar1 = arr.notes.filter((n) => n.role === 'bass' && n.t < (4 * 60) / 156 - 0.02);
    expect(bassBar1.length).toBe(8);
    expect(bassBar1[1].key! - bassBar1[0].key!).toBe(12);
    expect(bassBar1.every((n) => !n.doubled)).toBe(true);

    // `sync` pulls the beat-3 arrival (A5) 0.5 beat early onto beat 2.5 while keeping exact 4-beat bar length.
    const bar1Tune = popBoss.lines.tune.filter((n) => n.bar === 1);
    expect(bar1Tune.some((n) => Math.abs(n.beat - 2.5) < 1e-6 && n.pitch === 81)).toBe(true);

    // `mod` shifts the F# minor chorus motif up +2 semitones into G# minor at bar 9.
    const bar9First = popBoss.lines.tune.find((n) => n.bar === 9 && n.pitch !== null);
    expect(bar9First?.pitch).toBe(78 + 2); // F#5 (78) -> G#5 (80)
    expect(arr.report.ear.join('\n')).not.toContain('Square downbeat-heavy melody');
    expect(arr.report.ear.join('\n')).not.toContain('Half-time rhythm starvation');

    // A square beat-1-only hymn melody over sparse `beats: "1 3"` bass & timpani at 154 bpm flags both pop-syncopation and boss-propulsion hints.
    const sleepyBoss = parseScore([
      'cue: sleepy-boss',
      'key: D minor',
      'meter: 4/4',
      'tempo: 154',
      'parts:',
      '  tune: violin',
      '  bass: { instrument: bass, beats: "1 3" }',
      '  drums: { instrument: timpani, beats: "1 3" }',
      'chords: |',
      '  1: Dm | Bb | Gm | A7 | Dm | F | C | A7',
      '  9: copy(1-8) | 17: copy(1-8) | 25: copy(1-8)',
      'tune: |',
      '  1: D5:1 F5:1 A5:1 G5:1 | F5:2 E5:2 | G5:1 Bb5:1 A5:1 G5:1 | A5:3 r:1',
      '  5: D5:1 E5:1 F5:1 G5:1 | A5:2 F5:2 | E5:1 F5:1 G5:1 F5:1 | D5:3 r:1',
      '  9: copy(1-8, +2, fit) | 17: copy(1-8, invert, fit) | 25: copy(1-8, +1, fit)',
      'dynamics: "1: mf | 25: ff"',
    ].join('\n'));
    const sleepyArr = arrange(sleepyBoss);
    const sleepyEar = sleepyArr.report.ear.join('\n');
    expect(sleepyEar).toContain('Square downbeat-heavy melody');
    expect(sleepyEar).toContain('Half-time rhythm starvation');
  });

  it('pairs complementary climax doubles, keeps octave bass in sub-register, calibrates full-orchestra pitch, and catches eighth-note chatter & flat rhythm carpets', () => {
    const cat = catalogue();
    const ranges = Object.fromEntries(Object.entries(cat.instruments).flatMap(([k, v]) => (v.range ? [[k, v.range] as const] : [])));

    // Clarinet k=90 semitone calibration and bass/spiccato fine pitch offsets are active in sounds.json.
    expect(cat.instruments.clarinet.zones.some((z) => z.key === 90 && (z.tune ?? 0) >= 95)).toBe(true);
    expect(cat.instruments.bass.zones.some((z) => Math.abs(z.tune ?? 0) >= 10)).toBe(true);
    expect(cat.instruments.spiccato.zones.some((z) => Math.abs(z.tune ?? 0) >= 6)).toBe(true);

    // `double: climax` on violin pairs with warm cello -1oct, and `ostinato: octave` on bass stays <= F3 (MIDI 53) out of midrange mud.
    const ensScore = parseScore([
      'cue: ensemble-blend',
      'key: C minor',
      'meter: 4/4',
      'tempo: 156',
      'palette: orchestral',
      'parts:',
      '  tune: { instrument: violin, double: climax }',
      '  bass: { instrument: bass, ostinato: octave, unit: 0.5 }',
      'chords: "Cm | Abmaj7 | Bb7 | Cm"',
      'tune: "1: G5:1.5 Eb5:.5 F5:.5 G5:1.5 | Ab5:2 G5:1.5 r:.5 | F5:1.5 D5:.5 G5:2 | C5:3 r:1"',
      'dynamics: "1: ff"',
    ].join('\n'));
    const ensArr = arrange(ensScore, { ranges, palette: cat.palettes.orchestral });
    expect(ensArr.notes.some((n) => n.role === 'tune' && n.doubled && n.instrument === 'cello')).toBe(true);
    const bassKeys = ensArr.notes.filter((n) => n.role === 'bass' && n.key !== null).map((n) => n.key!);
    expect(bassKeys.length).toBeGreaterThan(0);
    expect(Math.max(...bassKeys)).toBeLessThanOrEqual(53);

    // Breathless eighth-note chatter + unshifted wall-to-wall rhythm carpet across 40 bars triggers both R15 phrasing & groove-gear diagnostics.
    const chatterScore = parseScore([
      'cue: breathless-carpet',
      'key: E minor',
      'meter: 4/4',
      'tempo: 158',
      'parts:',
      '  tune: violin',
      '  pulse: { instrument: spiccato, ostinato: gallop, unit: 0.5 }',
      '  bass: { instrument: bass, ostinato: octave, unit: 0.5 }',
      '  kick: { instrument: bass drum, beats: "1 2.5 3" }',
      '  snare: { instrument: frame drum, beats: "2 4" }',
      'chords: |',
      '  1: Em | Cmaj7 | D7 | Em | Am7 | Bm7 | Cmaj7 | B7',
      '  9: copy(1-8) | 17: copy(1-8) | 25: copy(1-8) | 33: copy(1-8)',
      'tune: |',
      '  1: E5:.5 F#5:.5 G5:.5 B5:.5 A5:.5 G5:.5 F#5:.5 E5:.5 | G5:.5 A5:.5 B5:.5 G5:.5 F#5:.5 E5:.5 D5:.5 B4:.5',
      '  3: E5:.5 G5:.5 B5:.5 A5:.5 G5:.5 F#5:.5 E5:.5 r:.5 | F#5:.5 G5:.5 A5:.5 F#5:.5 D#5:.5 B4:.5 E5:1',
      '  5: copy(1-4, +2, fit) | 9: copy(1-8, fit) | 17: copy(1-8, invert, fit) | 25: copy(1-8, fit) | 33: copy(1-8, +2, fit)',
      'dynamics: "1: mf | 25: ff"',
    ].join('\n'));
    const chatterEar = arrange(chatterScore, { ranges }).report.ear.join('\n');
    expect(chatterEar).toContain('Breathless subdivision chatter');
    expect(chatterEar).toContain('Wall-to-wall rhythm carpet');
  });
});
