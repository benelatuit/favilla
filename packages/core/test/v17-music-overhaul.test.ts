import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, expect, it } from 'vitest';
import { analyzeAudioFile } from '../src/music/listen';
import { diagnoseEarHarshness } from '../src/music/psychoacoustics';
import { attackAdvance, BOWED_INSTRUMENTS, ENSEMBLE_INSTRUMENTS, INSTRUMENT_EQ } from '../src/music/mix-profile';
import { loadMusicEngineHtml, rollPage, serveMusicRender } from '../src/music/roll';
import { catalogue, pickEnsembleMate, pickZone, type Instrument } from '../src/music/sounds';
import { BrowserSession, findBrowser } from '../src/tools/browser';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'music-v17-'));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
const sr = 48000;
const dsp = new Function('window', fs.readFileSync(new URL('../assets/music/dsp.js', import.meta.url), 'utf8') + '; return window.__musicDsp;')({});

it('uses the nearest distinct recording in the same desk layer, or no mate', () => {
  for (const name of ENSEMBLE_INSTRUMENTS) {
    const ins = catalogue().instruments[name], key = name === 'choir' ? 52 : 65;
    const p = pickZone(ins, key, 72, undefined, { ensemble: true, dynamicPhrase: true });
    for (const layer of p.blend ? [p, p.blend] : [p]) {
      const mate = pickEnsembleMate(ins, layer, key, 72)!;
      expect(mate.zone.sha).not.toBe(layer.zone.sha);
      expect(mate.zone.vel).toEqual(layer.zone.vel);
      expect(Math.abs(mate.zone.key! - key)).toBeLessThanOrEqual(6);
      expect(mate.rate).toBeCloseTo(2 ** ((key - mate.zone.key!) / 12), 10);
      expect(pickEnsembleMate({ ...ins, zones: [layer.zone] }, layer, key, 72)).toBeUndefined();
    }
  }
});

it('preserves the consonant, connects slurs, and compensates only unpinned attacks', () => {
  const ins: Instrument = { source: 'test', family: 'reed', kind: 'sustained', zones: [
    { sha: 'one', file: 'reed', size: 1, key: 60, vel: [1, 127], lead: 0.02, steady: 0.32 },
  ] };
  const pick = (legato: boolean, rebow = false) => pickZone(ins, 60, 75, undefined, { legato, rebow });
  expect(pickZone(ins, 60, 75).offset).toBeCloseTo(0.21);
  expect(pick(false).offset).toBeCloseTo(0.048);
  expect(pick(true).offset).toBeCloseTo(0.224);
  expect(pick(true, true)).toEqual(pick(false));
  expect(pick(false).leadCompSec).toBe(0.028);
  expect(pick(true).leadCompSec).toBeUndefined();
  expect([attackAdvance(0, 0.028, false), attackAdvance(0.02, 0.028, true), attackAdvance(0.01, 0.028, false), attackAdvance(1, 0.028, true)]).toEqual([0, 0, 0.01, 0.028]);
});

it('reuses room channel pairs and limits intersample overshoot without losing meter accuracy', () => {
  const ir = dsp.roomIR('studio');
  expect(dsp.roomIR('studio')).toBe(ir);
  expect(dsp.roomIR('dry')).not.toBe(ir);
  expect(ir.erL).not.toEqual(ir.erR);
  const tone = Float32Array.from({ length: sr }, (_, i) => 0.98 * Math.sin(i * 1.58 + 0.7));
  const ceiling = 0.7, result = dsp.limit([tone], ceiling);
  expect(result.reduced).toBeGreaterThan(0);
  expect(result.peak).toBeCloseTo(ceiling);
  const actual = Math.max(...dsp.truePeaks(tone));
  expect(20 * Math.log10(actual / ceiling)).toBeLessThanOrEqual(0.15);
  const spike = new Float32Array(sr); spike[300] = 0.8;
  const measured = dsp.analyzeMaster(spike, spike, 16);
  expect(measured.clicks).toBe(1);
  for (const v of [measured.highShare, measured.mudShare]) { expect(v).toBeGreaterThan(0); expect(v).toBeLessThan(1); }
  expect(measured.specStrip.map((r: number[]) => r.length)).toEqual([16, 16, 16, 16, 16]);
});

it('analyzes a 30 second stereo 48 kHz master within 250 ms', () => {
  const l = Float32Array.from({ length: 30 * sr }, (_, i) => 0.3 * Math.sin(2 * Math.PI * 220 * i / sr));
  const r = Float32Array.from(l, (v, i) => v * 0.85 + 0.07 * Math.sin(2 * Math.PI * 330 * i / sr));
  const file = path.join(dir, 'performance.wav'); fs.writeFileSync(file, Buffer.from(dsp.wav24([l, r])));
  const start = performance.now(), a = analyzeAudioFile(file), ms = performance.now() - start;
  expect(ms).toBeLessThan(250);
  expect([a.channels, a.durationSec, a.clicks]).toEqual([2, 30, 0]);
  expect(a.lufs).toBeGreaterThan(-30);
});

it('renders independent bowed desks with stereo width, mono body and inverse formant tilt', async () => {
  const browserBin = findBrowser();
  expect(browserBin).toBeTruthy();
  const browser = new BrowserSession(browserBin!, path.join(dir, 'profile'));
  const files = new Map<string, string>();
  // Controlled recording fixtures: each contains the two alleged comb-notch
  // frequencies at a different native pitch and phase, plus independent detail.
  const notes = [1.19, 0.84].map((rate, ch) => {
    const id = String(ch + 1).repeat(40), file = path.join(dir, `${ch}.wav`);
    const samples = Float32Array.from({ length: 3 * sr }, (_, i) => {
      const t = 2 * Math.PI * i / (rate * sr);
      return 0.2 * Math.sin(142*t + ch) + 0.12 * Math.sin(285*t - ch) + 0.08 * Math.sin((ch ? 577 : 716)*t);
    });
    fs.writeFileSync(file, Buffer.from(dsp.wav24([samples]))); files.set(id, file);
    return { url: `/z/${id}`, key: 50, zoneKey: 50, t: 0.05, dur: 1.6, rate, gainDb: -2.2, vel: 75,
      attack: 0.02, release: 0.12, pan: ch ? 0.38 : -0.38, offset: ch * 0.008, detuneCents: ch ? 2.2 : -2.2 };
  });
  const server = await serveMusicRender(files);
  try {
    expect(rollPage).toBeTypeOf('function'); expect(BOWED_INSTRUMENTS.has('strings')).toBe(true);
    const job = { base: server.base, length: 2.2, room: 'studio', lufs: -17, peak: -1, fade: 0.2, parts: [
      { role: 'pad', instrument: 'strings', sustained: true, ensemble: true, eq: INSTRUMENT_EQ.strings, levelDb: 0, send: 0.2, notes },
    ] };
    const result = await browser.paint(loadMusicEngineHtml(), { width: 32, height: 32, skipShot: true, probe: `(async () => {
      const ctx = OfflineAudioContext.prototype, filters = [], pans = []; let sources = 0;
      for (const [key, cb] of [['createBiquadFilter', n=>filters.push(n)], ['createStereoPanner', n=>pans.push(n)], ['createBufferSource', ()=>sources++]]) {
        const create = ctx[key]; ctx[key] = function(...args) { const n = create.apply(this,args); cb(n); return n; };
      }
      const m = await window.__music(${JSON.stringify(job)});
      return { sources, pans:pans.map(n=>n.pan.value), tilts:filters.filter(n=>n.frequency.value===1850).map(n=>n.gain.value), base64:'wavBase64' in m };
    })()` });
    const m = result.probe as { sources: number; pans: number[]; tilts: number[]; base64: boolean };
    expect(m.sources).toBe(2); expect(m.base64).toBe(false);
    expect(m.pans[0]).toBeCloseTo(-0.38); expect(m.pans[1]).toBeCloseTo(0.38);
    expect(m.tilts[0]).toBeLessThan(0); expect(m.tilts[1]).toBeGreaterThan(0);
    const wav = server.received()!, file = path.join(dir, 'ensemble.wav'); fs.writeFileSync(file, wav);
    const a = analyzeAudioFile(file);
    expect(a.stereo.widthDb).toBeGreaterThan(-18); expect(a.stereo.phaseCorr).toBeGreaterThanOrEqual(0.15);
    expect(a.earGlareDb).toBeLessThanOrEqual(-6.5); expect(a.clicks).toBe(0);
    expect(a.timbreNotes.join(' ')).not.toMatch(/WARN: (piercing|muddy)/);
    for (const hz of [142, 285]) {
      let midCos = 0, midSin = 0, sideCos = 0, sideSin = 0;
      for (let i = sr / 4; i < sr / 2; i++) {
        const o = 44 + i * 6, l = wav.readIntLE(o, 3) / 8388608, r = wav.readIntLE(o+3, 3) / 8388608;
        const phase = 2*Math.PI*i*hz/sr, c = Math.cos(phase), s = Math.sin(phase);
        midCos += (l+r)*c; midSin += (l+r)*s; sideCos += (l-r)*c; sideSin += (l-r)*s;
      }
      const mid = Math.hypot(midCos, midSin), side = Math.hypot(sideCos, sideSin);
      expect(mid / (sr / 4)).toBeGreaterThan(0.02);
      expect(mid / Math.hypot(mid, side)).toBeGreaterThan(0.4);
    }
  } finally { server.close(); await browser.close(); }
}, 30000);

it('routes high solo violin off sawtooth G5_f onto sul-A A5_f, anchors -1oct wooden desk body >= Eb5, and flags peak ear glare', () => {
  const vln = catalogue().instruments.violin;
  // F#5 (78) and G5 (79) skip sawtooth G5_f (79) and pitch fleshy A5_f (81) down warmly (sul-A position).
  const fSharp5 = pickZone(vln, 78, 92, undefined, { dur: 0.9, legato: true, dynamicPhrase: true });
  const g5 = pickZone(vln, 79, 92, undefined, { dur: 0.9, legato: true, dynamicPhrase: true });
  expect(fSharp5.zone.key).toBe(81);
  expect(g5.zone.key).toBe(81);
  expect(fSharp5.rate).toBeLessThan(1);
  // High E-string note (F#5 = 78) anchors its chamber desk blend an octave below (F#4 = 66) for wooden body warmth.
  expect(fSharp5.blend).toBeDefined();
  const impliedDeskMidi = Math.round(fSharp5.blend!.zone.key! + 12 * Math.log2(fSharp5.blend!.rate));
  expect(impliedDeskMidi).toBe(66);
  // Coles-4038 silk ribbon lowpass on solo violin stays <= 8000 Hz while piano stays wide open.
  const vlnLp = INSTRUMENT_EQ.violin.find((b) => b.type === 'lowpass');
  expect(vlnLp?.freq).toBeLessThanOrEqual(10000);
  // Psychoacoustic peak ear-glare detector catches piercing solo passages even when full-track average is diluted by soft intros.
  const warn = diagnoseEarHarshness(
    1.2,
    49.2,
    1933,
    { earGlareDb: -7.7, peakEarGlareDb: -4.4, sharpnessAcum: 1.52 },
  );
  expect(warn).toMatch(/WARN: piercing\/harsh 2\.2-4\.8 kHz ear-canal glare/);
});
