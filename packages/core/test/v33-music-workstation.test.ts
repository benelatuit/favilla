import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { arrange } from '../src/music/arrange';
import { analyzeAudioFile } from '../src/music/listen';
import { loadMusicEngineHtml, serveMusicRender } from '../src/music/roll';
import { parseScore, ScoreError } from '../src/music/score';
import { catalogue, instrumentName } from '../src/music/sounds';
import { BrowserSession, findBrowser } from '../src/tools/browser';
import { musicTool } from '../src/tools/music';

const sr = 48000, dir = fs.mkdtempSync(path.join(os.tmpdir(), 'music-v33-'));
const dsp = new Function('window', fs.readFileSync(new URL('../assets/music/dsp.js', import.meta.url), 'utf8') + ';return window.__musicDsp')({});
let browser: BrowserSession;
beforeAll(() => { const bin = findBrowser(); expect(bin).toBeTruthy(); browser = new BrowserSession(bin!, false); });
afterAll(async () => { await browser?.close(); fs.rmSync(dir, { recursive: true, force: true }); });
const base = 'tempo: 120\ngroove: true\npalette: anime-op\n';
it('keeps simultaneous motif notes, their ties, articulations and glide through arrangement', () => {
  const score = parseScore(base + 'parts: { riff: { instrument: rhythm-guitar, line: true } }\nchords: "E5 | D5/A"\nmotifs: { hook: "[E2+B2+E3]!:.5 E3*:.5 D3^:1 /A3:2" }\nriff: "hook | [C4,E4,G4]:2~ ~:2"');
  expect(score.chords.map(c => [c.chord.symbol, c.chord.intervals, c.chord.bass])).toEqual([['E5', [0, 12, 7], 4], ['D5/A', [0, 12, 7], 9]]);
  expect(score.parts[0].instrument).toBe('electric guitar');
  expect(score.lines.riff.slice(0, 3).map(n => [n.pitch, n.beat, n.dur, n.gate, n.articulation])).toEqual([40,47,52].map(k => [k,1,.5,.36,'spiccato']));
  expect(score.lines.riff.slice(3, 6)).toMatchObject([{ gate: .38, articulation: 'pizz' }, { gate: .78, accent: true }, { glideFromPitch: 50, glideSec: .08 }]);
  expect(score.lines.riff.slice(-3).map(n => [n.pitch, n.dur])).toEqual([[60,4],[64,4],[67,4]]);
  const notes = arrange(score).notes;
  expect(notes.filter(n => n.t === 0).map(n => n.key).sort()).toEqual([40,47,52]);
  expect(notes.find(n => n.glideFromPitch === 50)).toMatchObject({ key: 57, glideSec: .08 });
});
it('cycles across active bars, swinging only odd grid slots and preserving accents, open hits and ghosts', () => {
  const s = parseScore(base + 'swing: 0.2\nparts: { hats: { instrument: hi-hat, bars: "1 3", pattern: "X..x o..g | x", swing: 0.3 } }\nchords: "C | C | C"');
  const hits = arrange(s).notes.filter(n => n.role === 'hats');
  expect(hits.map(n => n.t)).toEqual([0,.4125,.5,.9125,4]);
  expect(hits[0].articulation).toBe('marcato'); expect(hits[2]).toMatchObject({ articulation: 'open', dur: .275 });
  expect(hits[0].vel).toBeGreaterThan(hits[1].vel); expect(hits[3].vel).toBeLessThan(hits[1].vel);
  expect(parseScore(base + 'feel: swing\nparts: { hats: { instrument: open-hat, pattern: x } }\nchords: C').swing).toBe(.16);
});
it.each(['sound: { cutoff: 79 }','fx: { delay: { time: "2/3" } }','automate: { pan: "1: 0 | 1: 1" }','swing: 0.4','pattern: "x?"'])('rejects invalid part control %s', knob => {
  expect(() => parseScore(base + `parts: { beat: { instrument: kick, ${knob} } }\nchords: C`)).toThrow(ScoreError);
});
it('registers virtual voices and room aliases without altering recorded banks', () => {
  const cat = catalogue();
  expect(cat.instruments['electric-guitar']).toBe(cat.instruments['electric guitar']);
  expect(cat.instruments[instrumentName(' Steel-Guitar ')]).toMatchObject({ range: [40,88], source: 'favilla-synth-v33', zones: [] });
  expect(cat.instruments.viola.zones.length).toBeGreaterThan(0);
  for (const [alias, room] of Object.entries({ vocal:'plate',stage:'plate',arena:'shimmer',ethereal:'shimmer',fantasy:'shimmer',cathedral:'church' })) {
    expect(parseScore(base + `room: ${alias}\nparts: { beat: { instrument: kick, pattern: x } }\nchords: C`).room).toBe(room);
  }
});
// Measure decoded 24-bit PCM, not node configuration. RMS is channel-specific so ping-pong polarity matters.
function rms(wav: Buffer, from: number, to: number, ch = 0) {
  let e = 0, n = 0;
  for (let i = Math.round(from * sr); i < Math.round(to * sr); i++, n++) e += (wav.readIntLE(44 + i*6 + ch*3, 3) / 8388608) ** 2;
  return Math.sqrt(e/n);
}
async function render(name: string, parts: object[], length: number) {
  const server = await serveMusicRender(new Map());
  try {
    const job = { base: server.base, length, parts, room: 'dry', tempo: 120, fade: .02, lufs: -20, peak: -1 };
    const result = await browser.paint(loadMusicEngineHtml(), { width: 32, height: 32, skipShot: true, warmKey: 'music-v33', probe: `window.__music(${JSON.stringify(job)})` });
    const wav = server.received()!, file = path.join(dir, name + '.wav');
    expect(wav.readUInt16LE(34)).toBe(24); fs.writeFileSync(file, wav);
    const m = result.probe as { clicks: number; samples: number };
    expect(m.clicks, name).toBe(0);
    expect(m.samples).toBe(0); return { wav, file };
  } finally { server.close(); }
}
it('renders every virtual voice offline with distinct tone, envelope, stereo field and clean high bowed notes', async () => {
  const voices = Object.keys(catalogue().instruments).filter(k => catalogue().instruments[k].source === 'favilla-synth-v33');
  const variants = [...voices, 'mute', 'open hat', 'high violin'];
  const parts = variants.map((v, i) => {
    const instrument = v === 'mute' ? 'electric guitar' : v === 'high violin' ? 'modeled violin' : instrumentName(v);
    const key = v === 'high violin' ? 84 : v === 'modeled violin' ? 81 : v.includes('bass') ? 31 : instrument.includes('guitar') ? 45 : 60;
    return { instrument, role: v, levelDb: 0, send: 0, notes: [{ key, t: 2*i+.02, dur: .64, vel: 96,
      articulation: v === 'mute' ? 'spiccato' : v === 'open hat' ? 'open' : undefined, ...(v === 'lead guitar' && { glideFromPitch: 40, glideSec: .08 }) }] };
  });
  const { wav, file } = await render('voices', parts, 2*parts.length);
  const stats = Object.fromEntries(variants.map((v, i) => {
    const a = analyzeAudioFile(file, { startSec: 2*i, endSec: 2*i+1 });
    expect(a.clicks, v).toBe(0); expect(a.crestDb, v).toBeGreaterThan(2); expect(a.peakDb, v).toBeGreaterThan(-55);
    return [v,a];
  }));
  for (const v of ['high violin','modeled violin']) expect(stats[v].earGlareDb, v).toBeLessThan(-6.5);
  expect(stats['sub bass'].centroidHz).toBeLessThan(100); expect(stats['sub bass'].stereo.phaseCorr).toBeGreaterThan(.99);
  expect(stats.supersaw.stereo.widthDb).toBeGreaterThan(-32);
  expect(stats.mute.centroidHz).toBeLessThan(stats['electric guitar'].centroidHz);
  const tailRatio = (v: string) => { const t = variants.indexOf(v)*2; return rms(wav,t+.22,t+.32)/rms(wav,t+.03,t+.06); };
  expect(tailRatio('mute')).toBeLessThan(tailRatio('electric guitar')*.6);
  expect(tailRatio('open hat')).toBeGreaterThan(tailRatio('hihat')*3);
}, 60000);
it('renders a custom-palette score: cutoff automation opens between bars one and three', async () => {
  const doc = base + 'master: { saturation: 0.1, stereoWidth: 1, reverbMix: 0 }\nroom: fantasy\nparts:\n  riff: { instrument: synth-lead, line: true, sound: { resonance: 0.1 }, automate: { cutoff: "1: 350 -> 3: 7500" } }\n  body: { instrument: violin, line: true, sound: { modelBlend: 1 }, level: -72 }\nchords: "C | C | C"\nriff: "C3:4 | % | %"\nbody: "C5:4 | % | %"';
  const out = await musicTool.execute({ path: 'sweep.music.yaml', doc }, { cwd: dir, turn: 1, model: {}, files: { recordWrite() {} }, checkpoints: { capture() {} }, browser: () => browser } as never);
  expect(out.isError, out.content).toBeFalsy(); expect(out.content).toContain('0 recorded samples');
  const file = path.join(dir,'sweep.wav'), early = analyzeAudioFile(file,{ startSec: .1, endSec: .7 }), late = analyzeAudioFile(file,{ startSec: 4.1, endSec: 4.7 });
  expect(late.centroidHz).toBeGreaterThan(early.centroidHz*1.4);
}, 30000);
it('ducks a sustained pad on the kick and recovers; dotted-eighth repeats alternate stereo channels', async () => {
  const pad = { role: 'pad', instrument: 'analog pad', levelDb: 0, send: 0, notes: [{ t: 0, dur: 1.8, key: 60, vel: 84 }] };
  const kick = { role: 'beat', instrument: 'kick', levelDb: -90, send: 0, notes: [{ t: .75, dur: .15, vel: 75 }] };
  const dry = (await render('dry', [pad,kick], 2)).wav, duck = (await render('duck', [{ ...pad, fx: { sidechain: 1 } },kick], 2)).wav;
  const ratio = (w: Buffer, t: number) => rms(w,t,t+.02)/rms(w,.61,.63);
  expect(ratio(duck,.775)/ratio(dry,.775)).toBeLessThan(.62); expect(ratio(duck,1.15)/ratio(dry,1.15)).toBeGreaterThan(.94);
  const { wav } = await render('echo', [{ ...pad, instrument: 'clap', fx: { delay: { time:'1/8d', feedback:.65, mix:.9, pingPong:true } }, notes: [{ t:.02, dur:.04, vel:95 }] }], 1.25);
  expect(rms(wav,.41,.45,0)).toBeGreaterThan(5*rms(wav,.41,.45,1));
  expect(rms(wav,.79,.83,1)).toBeGreaterThan(5*rms(wav,.79,.83,0));
  expect(rms(wav,.41,.45)).toBeGreaterThan(8*rms(wav,.30,.34));
}, 30000);
it('builds finite decorrelated plate and shimmer tails with smooth boundaries and a longer shimmer decay', () => {
  const tails = ['plate','shimmer'].map(name => {
    const ir = dsp.roomIR(name); expect(dsp.roomIR(name)).toBe(ir);
    let e = 0, diff = 0;
    for (const a of [ir.erL, ir.erR, ir.tailL, ir.tailR] as Float32Array[]) expect(a.every(Number.isFinite)).toBe(true);
    for (let i = 0; i < ir.tailL.length; i++) { e += ir.tailL[i]**2; diff += (ir.tailL[i]-ir.tailR[i])**2; }
    expect(e).toBeGreaterThan(1); expect(diff/e).toBeGreaterThan(.1);
    expect(dsp.analyzeMaster(ir.tailL, ir.tailR, 16).clicks).toBe(0); return ir.tailL.length;
  });
  expect(tails[1]).toBeGreaterThan(tails[0]*2);
});

it('locks the body EQ to fixed frequencies and glides into the transposed sample', async () => {
  const file = path.join(dir, 'native.wav'), sha = '3'.repeat(40);
  const native = Float32Array.from({ length: sr }, (_, i) => .2 * Math.sin(i * 2 * Math.PI * 220 / sr));
  fs.writeFileSync(file, Buffer.from(dsp.wav24([native])));
  const server = await serveMusicRender(new Map([[sha,file]]));
  try {
    const notes = [4,-4,1].map((shift,i) => ({ url: `/z/${sha}`, key: 57+shift, zoneKey: 57, rate: 2**(shift/12),
      glideFromPitch: 57, glideSec: .08, t: .8*i, dur: .6, gainDb: 0, attack: .005, release: .05, pan: 0 }));
    const job = { base:server.base, length:2.4, room:'plate', lufs:-18, peak:-1, fade:.05,
      parts:[{ role:'reed', instrument:'oboe', levelDb:0, send:.1, notes }] };
    const { probe } = await browser.paint(loadMusicEngineHtml(), { width:32,height:32,skipShot:true,probe:`(async () => {
      const tone = OfflineAudioContext.prototype.createBiquadFilter, filters = [];
      OfflineAudioContext.prototype.createBiquadFilter = function() { const f = tone.call(this); filters.push(f); return f };
      try {
        const m = await window.__music(${JSON.stringify(job)});
        return { clicks:m.clicks, body:filters.filter(f=>f.frequency.value===410).map(f=>f.gain.value),
          glare:filters.filter(f=>f.frequency.value===2900).map(f=>f.gain.value) };
      } finally { OfflineAudioContext.prototype.createBiquadFilter = tone; }
    })()` });
    const m = probe as { clicks:number; body:number[]; glare:number[] };
    expect(m.clicks).toBe(0); expect(m.body).toHaveLength(2); expect(m.glare).toHaveLength(2);
    for (const [i,shift] of [4,-4].entries()) {
      expect(m.body[i]).toBeCloseTo(.35*shift); expect(m.glare[i]).toBeCloseTo(-.55*shift);
    }
    const wav = server.received()!;
    const pitch = (t: number, span: number) => {
      const crossings = [];
      for (let i = Math.round(t*sr); i < (t+span)*sr; i++) {
        const off = 44+i*6;
        if (wav.readIntLE(off-6,3)<0 && wav.readIntLE(off,3)>=0) crossings.push(i);
      }
      return sr*(crossings.length-1)/(crossings.at(-1)!-crossings[0]);
    };
    expect(pitch(.013,.018)).toBeLessThan(240);
    expect(pitch(.17,.1)).toBeCloseTo(220*2**(4/12),0);
  } finally { server.close(); }
}, 30000);
