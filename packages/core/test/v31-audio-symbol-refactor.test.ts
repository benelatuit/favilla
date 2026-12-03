import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runInNewContext } from 'node:vm';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { briefOf, triesFor, isSummary } from '../src/agent/session';
import { projectFacts } from '../src/prompt/env';
import { byteRange } from '../src/server/server';
import { extractAudioEnvelope, type AudioEnvelope } from '../src/tools/audio-envelope';
import { findBrowser, openFavillaBrowser } from '../src/tools/browser';
import { findBrokenHtmlAssets } from '../src/tools/diagnostics';
import { readManyTool } from '../src/tools/favilla-tools';
import { filmTool } from '../src/tools/film';
import { FileTracker } from '../src/tools/filestate';
import { loadMotionEngine } from '../src/tools/motion-engine';
import { lookupSymbolGraph } from '../src/tools/symbol-graph';
import { judge } from '../src/tools/watch';
import type { ToolContext } from '../src/tools/types';

let cwd: string;
beforeEach(() => { cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'favilla-v31-')); });
afterEach(() => fs.rmSync(cwd, { recursive: true, force: true }));
function write(file: string, content: string | Buffer) {
  const abs = path.join(cwd, file);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
  return abs;
}
function wav(silent = false) {
  const sr = 16000, count = sr * 4, buf = Buffer.alloc(44 + count * 2);
  buf.write('RIFF'); buf.writeUInt32LE(buf.length - 8, 4); buf.write('WAVEfmt ', 8);
  buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sr, 24); buf.writeUInt32LE(sr * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34);
  buf.write('data', 36); buf.writeUInt32LE(count * 2, 40);
  if (!silent) for (let i = 0; i < count; i++) {
    const beat = (i % 8000) / sr, hat = beat >= 0.25, t = hat ? beat - 0.25 : beat;
    const amp = (hat ? 12000 : 24000) * Math.exp(-t * (hat ? 60 : 30));
    buf.writeInt16LE(Math.round(amp * Math.sin(2 * Math.PI * (hat ? 5000 : 80) * t)), 44 + 2 * i);
  }
  return write('song.wav', buf);
}

it('ignores the virtual namespace but reports genuine missing local assets', async () => {
  write('clip.html', ['/__favilla/motion.js', '/__favilla/paint.js', '__FAVILLA/audio.json?x', '/%5f_favilla/point.js', '/__favillax/app.js'].map(src => `<script src="${src}"></script>`).join('') + '<link rel="stylesheet" href="gone.css">');
  expect(await findBrokenHtmlAssets(cwd, ['clip.html'])).toEqual([{ htmlFile: 'clip.html', missing: ['/__favillax/app.js', 'gone.css'] }]);
});

it('separates kicks from hats, tracks the beat and interpolates across arbitrary seeks', async () => {
  const file = wav(), env = (await extractAudioEnvelope(file))!;
  expect(env).not.toBeNull();
  expect(await extractAudioEnvelope(file)).toBe(env);
  expect(env).toMatchObject({ duration: 4, from: 0, fps: 24 });
  expect(env.bpm).toBeGreaterThanOrEqual(116); expect(env.bpm).toBeLessThanOrEqual(124);
  expect(env.bass[12]).toBeGreaterThan(env.high[12]); expect(env.high[18]).toBeGreaterThan(env.bass[18]);
  expect(env.energy).toHaveLength(96); expect(env.onsets.length).toBeGreaterThan(1);
  const world: { __FAVILLA_AUDIO__?: AudioEnvelope } = {};
  const kit = runInNewContext(`${loadMotionEngine()}\nMotionKit()`, world);
  expect(kit.audio(0)).toMatchObject({ available: false, sinceOnset: 999, nearestOnset: -1 });
  const halfway = kit.audio(12.5 / 24, env);
  for (const band of ['energy', 'bass', 'mid', 'high'] as const) expect(halfway[band]).toBeCloseTo((env[band][12] + env[band][13]) / 2000);
  world.__FAVILLA_AUDIO__ = env;
  expect(kit.audio(env.beatOffset)).toMatchObject({ available: true, pulse: 1 });
  const hit = env.onsets[1];
  expect(kit.audio(hit.t)).toMatchObject({ onset: hit.strength, isOnset: true, sinceOnset: 0, nearestOnset: hit.t });
  expect(kit.audio(hit.t + 0.1).onset).toBeCloseTo(hit.strength * Math.exp(-1.4));
  const window = (await extractAudioEnvelope(file, { from: 1, to: 2, fps: 90 }))!;
  expect(window).toMatchObject({ duration: 1, fps: 60, from: 1 });
  expect(window.onsets.length).toBeGreaterThan(0); expect(window.onsets.every(o => o.t >= 1 && o.t < 2)).toBe(true);
});

it('handles silence, empty windows, and decode failures', async () => {
  const file = wav(true), env = (await extractAudioEnvelope(file, { fps: 1 }))!;
  expect(env).toMatchObject({ fps: 6, bpm: 120, beatOffset: 0, onsets: [] });
  for (const a of [env.energy, env.bass, env.mid, env.high]) expect(a).toEqual(Array(24).fill(0));
  expect(await extractAudioEnvelope(file, { from: 2, to: 2 })).toBeNull();
  write('song.wav', 'bad audio');
  expect(await extractAudioEnvelope(file)).toBeNull();
});

it('serves analysis on load, injects before seeking and uses the soundtrack duration for previews', async () => {
  wav(); write('clip.html', '<canvas></canvas>');
  let served: AudioEnvelope | null = null, seeks = 0;
  const browser = {
    async withPage(url: string, _opts: unknown, run: (page: object) => Promise<unknown>) {
      const response = await fetch(new URL('/__favilla/audio.json', url));
      expect(response.headers.get('content-type')).toContain('application/json');
      served = await response.json() as AudioEnvelope;
      const window: { __FAVILLA_AUDIO__?: AudioEnvelope; seek(): void } = { seek() { expect(window.__FAVILLA_AUDIO__).toEqual(served); seeks++; } };
      return run({ evaluate: (js: string) => js.includes('document.fonts') ? { seek: 'function', duration: null } : runInNewContext(js, { window }), capture: () => Buffer.alloc(0) });
    },
    paint: () => ({ png: Buffer.alloc(0) }),
  };
  const ctx = { cwd, browser: () => browser, model: { vision: false } } as unknown as ToolContext;
  const result = await filmTool.execute({ page: 'clip.html', preview: true, sound: 'song.wav' }, ctx);
  expect(result.content).toContain('4.00 s'); expect(result.content).toContain('Soundtrack analyzed (4.0s, ~120 BPM'); expect(seeks).toBe(12);
  expect(await filmTool.execute({ page: 'clip.html', preview: true, sound: 'absent.wav' }, ctx)).toMatchObject({ isError: true });
});

it('adds callers and tests only to exact symbol reads, with paired tests as fallback', async () => {
  const abs = write('file.ts', 'export function targetFn() { return 42; }\nexport function otherFn() { return 0; }');
  write('caller.ts', '// targetFn()\ntargetFn();'); write('test/file.test.ts', 'targetFn();');
  const ctx = { cwd, callId: 'r', files: new FileTracker(), outputChars: 16000 } as ToolContext;
  const read = async (p: string) => (await readManyTool.execute({ paths: [p] }, ctx)).content;
  expect(await read('file.ts#targetFn')).toContain('[Symbol graph for `targetFn` — callers: caller.ts:2 | tests: test/file.test.ts:1]');
  expect(await read('file.ts')).not.toContain('Symbol graph');
  expect(await lookupSymbolGraph(cwd, abs, 'otherFn')).toContain('tests: test/file.test.ts]');
  expect(await lookupSymbolGraph(cwd, abs, 'a-b')).toBe('');
});

it('lists real Make targets and Python tools and entry points without leaking other TOML keys', async () => {
  write('Makefile', '.PHONY: test\ndefault: test\ndefault: lint\nVALUE := 1\ntest:\n\techo test\nlint:');
  write('pyproject.toml', '[tool.pytest.ini_options]\n[tool.ruff.lint]\n[tool.mypy]\n[project.scripts]\ncli="pkg:run"\n[tool.poetry.scripts]\nother="pkg:other"\n[project]\nname="example"');
  const facts = await projectFacts({ cwd });
  expect(facts).toContain('Makefile targets: default, test, lint\n');
  expect(facts).toContain('pyproject.toml: pytest; ruff; mypy; scripts: cli, other\n');
  write('Makefile', 'gone:\n' + '#'.repeat(65536));
  expect(await projectFacts({ cwd })).not.toContain('Makefile targets:');
});

it('keeps the backend entry modules small and their original exports callable', () => {
  for (const [file, limit] of Object.entries({ 'agent/session': 6282, 'tools/browser': 1450, 'server/server': 2050 })) {
    const lines = fs.readFileSync(new URL(`../src/${file}.ts`, import.meta.url), 'utf8').trimEnd().split('\n');
    expect(lines.length).toBeLessThan(limit);
  }
  expect(briefOf({ name: 'custom', description: 'One. Two.' })).toBe('One.'); expect(triesFor('server', true)).toBe(7);
  expect(isSummary('<summary>A sufficiently detailed summary.</summary>')).toBe(true);
  expect(findBrowser(path.join(cwd, 'missing'))).toBeNull(); expect(typeof openFavillaBrowser).toBe('function');
  expect(byteRange('bytes=-2', 4)).toEqual([2, 3]);
});

it('projects true 3D perspective with Vertigo dolly-zoom invariant, runs photography compositor, and flags recycled shot plates in watch', () => {
  const kit = runInNewContext(`${loadMotionEngine()}\nMotionKit({ seed: 11 })`, {});
  const noopCtx = {
    save() {}, restore() {}, translate() {}, rotate() {}, scale() {},
    beginPath() {}, moveTo() {}, lineTo() {}, closePath() {}, fill() {}, stroke() {}, arc() {},
    setTransform() {}, drawImage() {}, fillRect() {},
    createRadialGradient: () => ({ addColorStop() {} }),
    globalAlpha: 1, globalCompositeOperation: 'source-over', filter: 'none',
  };

  // Vertigo dolly-zoom keeps anchor subject at focusDistance the exact same screen size while background scale warps dramatically
  const wide = kit.stage3D(noopCtx, 1280, 720, { z: 0, fov: 76, dollyRefFov: 58, dollyZoom: 1, focusDistance: 500 });
  const tele = kit.stage3D(noopCtx, 1280, 720, { z: 0, fov: 26, dollyRefFov: 58, dollyZoom: 1, focusDistance: 500 });
  const subjWide = wide.project(100, 0, 500);
  const subjTele = tele.project(100, 0, 500);
  expect(subjTele.x).toBeCloseTo(subjWide.x, 3);
  expect(subjTele.scale).toBeCloseTo(subjWide.scale, 3);
  const farBgWide = wide.project(100, 0, 1800);
  const farBgTele = tele.project(100, 0, 1800);
  expect(farBgTele.scale).toBeGreaterThan(farBgWide.scale * 1.9);

  // Canvas2D fallback compositor executes bloom + impact + vignette cleanly in headless VM
  const mockCanvas = { width: 320, height: 180, getContext: (kind: string) => (kind === '2d' ? noopCtx : null) };
  expect(kit.compositor(mockCanvas, { t: 0.5, bloom: 0.4, impact: 0.75, vignette: 0.3 })).toEqual({ backend: 'canvas2d' });

  // watch judge flags recycled shot plates across >= 8 shots while passing diverse shot progressions
  const fps = 10;
  const plateA = new Float32Array(48).fill(40).map((_, k) => (k < 24 ? 30 : 180));
  const plateB = new Float32Array(48).fill(40).map((_, k) => (k % 8 < 4 ? 200 : 25));
  const shots = [1, 2, 3, 4, 5, 6, 7, 8, 9];
  const makeFrames = (diverse: boolean) =>
    Array.from({ length: 100 }, (_, i) => {
      const t = i / fps;
      const shotIdx = Math.floor(t);
      const tileLum = diverse
        ? new Float32Array(48).map((_, k) => ((k * (shotIdx + 3) * 29) % 210) + 20)
        : shotIdx % 2 === 0 ? plateA : plateB;
      const isCut = i > 0 && i % 10 === 0;
      return { t, diff: isCut ? 28 : 1.8, repeated: false, fastest: 4, tile: 0, pan: 1.2, tiles: new Float32Array(48).fill(1.8), lum: 95, tileLum };
    });

  const rep = judge({ width: 1280, height: 720, fps, duration: 10, audio: false, start: 0 }, makeFrames(false), { shots, holds: [], hits: [], duration: 10 }, null);
  expect(rep.flags.some((f) => f.includes('Recycled shot compositions'))).toBe(true);

  const varied = judge({ width: 1280, height: 720, fps, duration: 10, audio: false, start: 0 }, makeFrames(true), { shots, holds: [], hits: [], duration: 10 }, null);
  expect(varied.flags.some((f) => f.includes('Recycled shot compositions'))).toBe(false);
});
