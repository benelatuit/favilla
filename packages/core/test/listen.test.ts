import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { analyzeAudioFile, formatAudioAnalysis } from '../src/music/listen';
import { readMidiFile } from '../src/music/midi';
import { readManyTool } from '../src/tools/favilla-tools';
import type { ToolContext } from '../src/tools/types';

function makeChordWav(filePath: string, opts: { bpm: number; addClick?: boolean }) {
  const sr = 24000;
  const beatSec = 60 / opts.bpm;
  const chords = [
    [261.63, 329.63, 392.0, 523.25], // C major
    [220.0, 261.63, 329.63, 440.0],  // A minor
    [174.61, 220.0, 261.63, 349.23], // F major
    [196.0, 246.94, 293.66, 392.0],  // G major
  ];
  const durSec = chords.length * 4 * beatSec;
  const n = Math.round(durSec * sr);
  const buf = Buffer.alloc(44 + n * 2);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + n * 2, 4);
  buf.write('WAVEfmt ', 8);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sr, 24);
  buf.writeUInt32LE(sr * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    const beatIdx = Math.floor(t / beatSec);
    const inBeat = (t % beatSec) / beatSec;
    const env = Math.exp(-inBeat * 3.2) * Math.min(1, (t % beatSec) / 0.008);
    const freqs = chords[Math.min(chords.length - 1, Math.floor(beatIdx / 4))];
    let s = 0;
    for (const f of freqs) s += 0.16 * Math.sin(2 * Math.PI * f * t);
    s *= env;
    if (opts.addClick && i === Math.floor(sr * 1.3)) s = 0.95;
    const q = Math.max(-32767, Math.min(32767, Math.round(s * 32767)));
    buf.writeInt16LE(q, 44 + i * 2);
  }
  fs.writeFileSync(filePath, buf);
}

function makeTestMidi(filePath: string) {
  // Format 0, 1 track, 480 ppq, 3/4, 150 bpm (400,000 us/beat), key E minor (1 sharp, minor=1), 4 quarter notes
  const track = Buffer.from([
    0x00, 0xff, 0x03, 0x04, 0x4c, 0x65, 0x61, 0x64, // Track name "Lead"
    0x00, 0xff, 0x51, 0x03, 0x06, 0x1a, 0x80,       // Tempo 400,000 us = 150 bpm
    0x00, 0xff, 0x58, 0x04, 0x03, 0x02, 0x18, 0x08, // Time sig 3/4
    0x00, 0xff, 0x59, 0x02, 0x01, 0x01,             // Key sig 1 sharp, minor -> E minor
    0x00, 0xc0, 0x28,                               // Program 40 (violin -> strings)
    0x00, 0x90, 76, 96, 0x83, 0x60, 0x80, 76, 0,    // E5:1 (480 ticks)
    0x00, 0x90, 78, 92, 0x83, 0x60, 0x80, 78, 0,    // F#5:1
    0x00, 0x90, 79, 100, 0x83, 0x60, 0x80, 79, 0,   // G5:1
    0x00, 0xff, 0x2f, 0x00,                         // End of track
  ]);
  const head = Buffer.alloc(22);
  head.write('MThd', 0);
  head.writeUInt32BE(6, 4);
  head.writeUInt16BE(0, 8);
  head.writeUInt16BE(1, 10);
  head.writeUInt16BE(480, 12);
  head.write('MTrk', 14);
  head.writeUInt32BE(track.length, 18);
  fs.writeFileSync(filePath, Buffer.concat([head, track]));
}

describe('audio & MIDI listening', () => {
  it('detects key, tempo, chords, clicks, and time slices from WAV, and reads Standard MIDI files via read', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'favilla-listen-'));
    try {
      const wavPath = path.join(tmp, 'prog.wav');
      makeChordWav(wavPath, { bpm: 120, addClick: true });
      const a = analyzeAudioFile(wavPath);
      expect(a.durationSec).toBeCloseTo(8.0, 1);
      expect([a.key, a.altKey]).toContain('C major');
      expect(Math.abs(a.bpm - 120)).toBeLessThanOrEqual(4);
      expect(a.clicks).toBeGreaterThanOrEqual(1);
      expect(a.chords.map((c) => c.symbol)).toEqual(expect.arrayContaining(['C', 'Am', 'F', 'G']));

      const midPath = path.join(tmp, 'theme.mid');
      makeTestMidi(midPath);
      const m = readMidiFile(midPath);
      expect(m.bpm).toBe(150);
      expect(m.meter).toBe('3/4');
      expect(m.key).toBe('E minor');
      expect(m.tracks[0].notes).toBe(3);
      expect(m.tracks[0].excerpt).toContain('E5:1');

      const ctx = {
        cwd: tmp,
        turn: 't1',
        outputChars: 32000,
        model: { vision: false },
        files: { earlierRead: () => undefined, recordRead: () => {}, recordShown: () => {} },
      } as unknown as ToolContext;
      const res = await readManyTool.execute({ paths: ['prog.wav:2-6', 'theme.mid'] }, ctx);
      expect(res.isError).toBeFalsy();
      expect(res.content).toContain('[slice 2s..6s]');
      expect(res.content).toContain('HARMONY');
      expect(res.content).toContain('150 bpm, key E minor');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('measures true stereo BS.1770 LUFS, stereo width/antiphase, 3 kHz glare, and >8 kHz hiss without aliasing', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'favilla-listen-timbre-'));
    const writeStereoWav = (filePath: string, sr: number, durSec: number, gen: (t: number, i: number) => [number, number]) => {
      const n = Math.round(sr * durSec);
      const buf = Buffer.alloc(44 + n * 4);
      buf.write('RIFF', 0);
      buf.writeUInt32LE(36 + n * 4, 4);
      buf.write('WAVEfmt ', 8);
      buf.writeUInt32LE(16, 16);
      buf.writeUInt16LE(1, 20);
      buf.writeUInt16LE(2, 22);
      buf.writeUInt32LE(sr, 24);
      buf.writeUInt32LE(sr * 4, 28);
      buf.writeUInt16LE(4, 32);
      buf.writeUInt16LE(16, 34);
      buf.write('data', 36);
      buf.writeUInt32LE(n * 4, 40);
      for (let i = 0; i < n; i++) {
        const [l, r] = gen(i / sr, i);
        buf.writeInt16LE(Math.max(-32767, Math.min(32767, Math.round(l * 32767))), 44 + i * 4);
        buf.writeInt16LE(Math.max(-32767, Math.min(32767, Math.round(r * 32767))), 44 + i * 4 + 2);
      }
      fs.writeFileSync(filePath, buf);
    };
    try {
      // 1) Stereo 1 kHz sine at 0.25 peak (-15.05 dBFS RMS/ch) -> BS.1770 stereo sum zL+zR = -12.04 dB + K(1kHz) - 0.691 ≈ -12.1 LUFS, mono collapse flagged.
      const monoInStereo = path.join(tmp, 'mono-in-stereo.wav');
      writeStereoWav(monoInStereo, 48000, 2.0, (t) => {
        const s = 0.25 * Math.sin(2 * Math.PI * 1000 * t);
        return [s, s];
      });
      const aMono = analyzeAudioFile(monoInStereo);
      expect(aMono.lufs).toBeGreaterThan(-12.6);
      expect(aMono.lufs).toBeLessThan(-11.6);
      expect(aMono.stereo.phaseCorr).toBeCloseTo(1.0, 1);
      expect(aMono.timbreNotes.some((n) => n.includes('narrow/mono'))).toBe(true);

      // 2) Antiphase L = -R must trigger out-of-phase stereo cancellation warning and still keep non-silent LUFS.
      const anti = path.join(tmp, 'antiphase.wav');
      writeStereoWav(anti, 48000, 2.0, (t) => {
        const s = 0.25 * Math.sin(2 * Math.PI * 440 * t);
        return [s, -s];
      });
      const aAnti = analyzeAudioFile(anti);
      expect(aAnti.stereo.phaseCorr).toBeLessThan(-0.9);
      expect(aAnti.lufs).toBeGreaterThan(-20);
      expect(aAnti.timbreNotes.some((n) => n.includes('out-of-phase'))).toBe(true);

      // 3) Strong 3.2 kHz harsh glare must be flagged distinctly from warm 500 Hz body.
      const glare = path.join(tmp, 'glare.wav');
      writeStereoWav(glare, 48000, 2.0, (t) => {
        const l = 0.14 * Math.sin(2 * Math.PI * 440 * t) + 0.18 * Math.sin(2 * Math.PI * 3200 * t);
        const r = 0.14 * Math.sin(2 * Math.PI * 440 * t + 0.8) + 0.18 * Math.sin(2 * Math.PI * 3200 * t + 0.6);
        return [l, r];
      });
      const aGlare = analyzeAudioFile(glare);
      expect(aGlare.detailBandsPct.glare).toBeGreaterThan(40);
      expect(aGlare.timbreNotes.some((n) => n.includes('glare'))).toBe(true);

      // 4) High-frequency >8 kHz hiss (invisible under naive 12 kHz decimation!) must be caught via full-bandwidth FFT.
      const hiss = path.join(tmp, 'hiss.wav');
      let seed = 1234567;
      const rnd = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 0x80000000) - 1;
      let prev = 0;
      writeStereoWav(hiss, 48000, 2.0, (t) => {
        const baseL = 0.2 * Math.sin(2 * Math.PI * 330 * t);
        const baseR = 0.2 * Math.sin(2 * Math.PI * 330 * t + 0.7);
        const w = rnd();
        const hp = (w - prev) * 0.12;
        prev = w;
        return [baseL + hp, baseR - hp * 0.8];
      });
      const aHiss = analyzeAudioFile(hiss);
      expect(aHiss.detailBandsPct.highAir).toBeGreaterThan(2);
      expect(aHiss.timbreNotes.some((n) => n.includes('fizz/hiss'))).toBe(true);
      const txt = formatAudioAnalysis(aHiss, 'hiss.wav');
      expect(txt).toContain('STEREO');
      expect(txt).toContain('TIMBRE');

      // 5) Full-mix psychoacoustic ear-canal glare: heavy bass + warm low-mids keep unweighted glare modest (~6%),
      //    yet ISO-226 +12.4 dB ear-canal resonance exposes piercing 3.3 kHz steel-string screech!
      const maskedGlare = path.join(tmp, 'masked-glare.wav');
      writeStereoWav(maskedGlare, 48000, 2.0, (t) => {
        const bass = 0.42 * Math.sin(2 * Math.PI * 110 * t);
        const body = 0.22 * Math.sin(2 * Math.PI * 330 * t + 0.3);
        const steel = 0.13 * Math.sin(2 * Math.PI * 3350 * t + 0.5);
        return [bass + body + steel, bass + body * 0.95 + steel * 0.9];
      });
      const aMasked = analyzeAudioFile(maskedGlare);
      expect(aMasked.detailBandsPct.glare).toBeLessThan(11);
      expect(aMasked.earGlareDb).toBeGreaterThan(-4);
      expect(aMasked.timbreNotes.some((n) => n.includes('ear-canal glare'))).toBe(true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
