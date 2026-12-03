import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {afterEach, beforeEach, expect, it} from 'vitest';
import {BrowserSession, findBrowser} from '../src/tools/browser';
import {filmTool, type FilmArgs} from '../src/tools/film';
import {filmOptions, stripTimes} from '../src/tools/film-options';
import {serveProject, injectImportMap} from '../src/tools/film-server';
import {readCues, synthesizeSfx, type SfxType} from '../src/tools/film-sfx';
import {renderSegments} from '../src/tools/film-render';
import type {ToolContext} from '../src/tools/types';

let dir: string, browser: BrowserSession|undefined;
const home = process.env.FAVILLA_HOME;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'film-v2-'));
  process.env.FAVILLA_HOME = path.join(dir, 'home');
});
afterEach(() => {
  browser?.close();
  browser = undefined;
  if (home)
    process.env.FAVILLA_HOME = home;
  else
    delete process.env.FAVILLA_HOME;
  fs.rmSync(dir, {recursive: true, force: true, maxRetries: 5});
});
function write(file: string, data: string|Buffer) {
  const p = path.join(dir, file);
  fs.mkdirSync(path.dirname(p), {recursive: true});
  fs.writeFileSync(p, data);
  return p;
}
const exe = findBrowser(process.env.TEST_CHROMIUM);
function film(input: Partial<FilmArgs>) {
  browser ??= new BrowserSession(exe!, false);
  const ctx =
      {cwd: dir, model: {vision: true}, browser: () => browser, checkpoints: {capture() {}}, files: {recordWrite() {}}} as
      unknown as ToolContext;
  return filmTool.execute({page: 'scene.html', size: [80, 64], fps: 12, ...input}, ctx);
}

it.each<SfxType>(['whoosh', 'impact', 'sub-drop', 'riser', 'click', 'shimmer', 'boom', 'footstep'])(
    'synthesizes bounded deterministic 48 kHz stereo PCM: %s', type => {
      const cues = [{at: .05, type, pan: -1, gain: 3}], b = synthesizeSfx(cues, .5);
      expect(b.toString('ascii', 0, 4)).toBe('RIFF');
      expect(b.toString('ascii', 8, 12)).toBe('WAVE');
      expect([b.readUInt16LE(20), b.readUInt16LE(22), b.readUInt32LE(24), b.readUInt16LE(34)]).toEqual([1, 2, 48000, 16]);
      expect(b.readUInt32LE(40)).toBe(.5 * 48000 * 4);
      expect(b.length).toBe(44 + b.readUInt32LE(40));
      let power = 0, peak = 0, right = 0;
      for (let i = 44; i < b.length; i += 4) {
        const v = b.readInt16LE(i);
        power += v * v;
        peak = Math.max(peak, Math.abs(v));
        right += Math.abs(b.readInt16LE(i + 2));
      }
      expect(Math.sqrt(power / 24000)).toBeGreaterThan(100);
      expect(peak).toBeLessThan(32767);
      expect(right).toBe(0);
      expect(b.subarray(44, 44 + 2400 * 4).some(x => x)).toBe(false);
      expect(synthesizeSfx(cues, .25, .25).subarray(44).equals(b.subarray(44 + 12000 * 4))).toBe(true);
    });
it('validates cues, inspection boundaries and exact strip endpoints', () => {
  write('hits.yaml', '- {at: 0, type: click}');
  expect(readCues('hits.yaml', dir)).toEqual([{at: 0, type: 'click'}]);
  for (const cue of [{at: 0, type: 'constructor'}, {at: -1, type: 'boom'}, {at: 1, type: 'click', gain: NaN}])
    expect(() => readCues([cue], dir)).toThrow();
  expect(() => filmOptions({stills: Array(9).fill(0)})).toThrow();
  expect(() => filmOptions({workers: 0})).toThrow();
  expect(stripTimes({from: 1, to: 1.25}, 2)).toEqual([1, 1.1, 1.2, 1.25]);
  expect(stripTimes({from: 0, to: 0}, 1)).toEqual([0]);
  expect(() => stripTimes({from: 0, to: 3}, 3)).toThrow(/24/);
});
it('serves entry-only import maps and offline modules with confined workspace fallback', async () => {
  const html = '<html><head lang="en"><script type="module"></script></head></html>', entry = write('scene.html', html);
  write('other.html', html);
  write('node_modules/extra/fx.mjs', 'export default 42;');
  const server = await serveProject(dir, entry, null);
  try {
    const text = await (await fetch(server.base + '/scene.html')).text();
    expect(text).toMatch(/<head lang="en"><script type="importmap">/);
    const map = JSON.parse(text.match(/type="importmap">(.*?)</)![1]).imports;
    for (const url
             of [map.three, map['three/addons/'] + 'controls/OrbitControls.js',
                 map['three/examples/jsm/'] + 'controls/OrbitControls.js', map.animejs, map['@favilla/transitions'],
                 '/__favilla/vendor/extra/fx.mjs']) {
      const res = await fetch(server.base + url);
      expect(res.status, url).toBe(200);
      expect(res.headers.get('content-type')).toBe('text/javascript; charset=utf-8');
      await res.arrayBuffer();
    }
    expect(await (await fetch(server.base + '/other.html')).text()).toBe(html);
    expect(await fetch(server.base + '/__favilla/vendor/..%2Fscene.html').then(r => r.status)).toBe(403);
    expect(await fetch(server.base + '/%zz').then(r => r.status)).toBe(400);
    for (const spelling of ['type=importmap', 'TYPE = \'importmap\'', 'type="importmap"']) {
      const own = `<script ${spelling}>{}</script>`;
      expect(injectImportMap(own)).toBe(own);
    }
  } finally {
    server.close();
  }
});
it('reuses individual shot keys, bounds cache and does not publish failed chunks', async () => {
  const cacheDir = path.join(dir, 'cache');
  let run = 0, tag = 1, fail = false;
  const drew: number[] = [];
  const render = async (cache = true) => {
    const tmp = path.join(dir, String(run++));
    fs.mkdirSync(tmp);
    return renderSegments({
      dir: tmp,
      cacheDir,
      cache,
      frames: 49,
      fps: 12,
      from: .25,
      workers: 3,
      fingerprint: 'common',
      segmentKey: async t => t < 1 ? tag : 0,
      canCache: () => true,
      worker: async consume => consume(async s => {
        drew.push(s.start);
        if (fail) throw Error('seek');
        fs.writeFileSync(s.file, String(s.start));
      })
    });
  };
  expect((await render()).hits).toBe(0);
  expect((await render()).hits).toBe(3);
  drew.length = 0;
  tag++;
  expect((await render()).hits).toBe(2);
  expect(drew).toEqual([0]);
  const names = fs.readdirSync(cacheDir);
  tag++;
  fail = true;
  await expect(render()).rejects.toThrow('seek');
  expect(fs.readdirSync(cacheDir)).toEqual(names);
  fail = false;
  expect((await render(false)).hits).toBe(0);
  for (let i = 0; i < 45; i++) fs.writeFileSync(path.join(cacheDir, `${i.toString(16).padStart(64, '0')}.mp4`), '');
  await render();
  expect(fs.readdirSync(cacheDir)).toHaveLength(40);
});
it.skipIf(!exe)(
    'loads Three, Anime and transitions offline and reports exact cropped PNGs, console, failed URLs and seek errors',
    async () => {
      write('scene.html', `<head></head><body style="margin:0"><canvas></canvas><script type="module">
  import * as three from 'three';import {OrbitControls} from 'three/addons/controls/OrbitControls.js'; import * as anime from 'animejs'; import {flashCut} from '@favilla/transitions';
  const gl=document.querySelector('canvas').getContext('webgl2',{preserveDrawingBuffer:true});
  if(!three.Scene||!OrbitControls||!anime.animate||!flashCut||!gl) throw Error('offline runtime');
  window.duration=1; const clock=performance.now.bind(performance); Date.now(); console.error('page note'); fetch('missing.png');
  window.seek=t=>{Math.random();clock();gl.clearColor(t?1:0,0,t?0:1,1);gl.clear(gl.COLOR_BUFFER_BIT);if(t===1)throw Error('bad cut');};</script>`);
      const r = await film({stills: [0, .5], crop: [7, 9, 32, 24], out: 'shots.mp4'});
      expect(r.isError, r.content).toBeFalsy();
      expect(r.content).toMatch(/Math.random/);
      expect(r.content).toContain('performance.now');
      expect(r.content).not.toContain('Date.now');
      expect(r.content).toContain('page note');
      expect(r.content).toContain('missing.png');
      expect(r.attachments).toHaveLength(2);
      for (const img of r.attachments!) {
        const b = Buffer.from(img.data, 'base64');
        expect([b.readUInt32BE(16), b.readUInt32BE(20)]).toEqual([32, 24]);
        expect(b.equals(fs.readFileSync(path.join(dir, img.name!)))).toBe(true);
      }
      expect(r.attachments![0].data).not.toBe(r.attachments![1].data);
      expect(fs.existsSync(path.join(dir, 'shots.mp4'))).toBe(false);
      const strip = await film({strip: {from: 0, to: .2, cols: 2}, crop: [0, 0, 32, 24]});
      expect(strip.isError, strip.content).toBeFalsy();
      const sheet = Buffer.from(strip.images![0].data, 'base64');
      expect([sheet.readUInt32BE(16), sheet.readUInt32BE(20)]).toEqual([960, 96]);
      expect((await film({stills: [1]})).content).toContain('bad cut');
    },
    60000);
const hasEncoder = spawnSync('ffmpeg', ['-version']).status === 0;
it.skipIf(!exe || !hasEncoder)('keeps preview, serial MP4, GIF, APNG and WebP paths operational', async () => {
  write('scene.html', `<canvas></canvas><script>window.duration=.4;window.seek=t=>document.body.style.background=t?'red':'blue';</script>`);
  expect((await film({preview:true})).content).toContain('Twelve frames');
  for (const ext of ['mp4', 'gif', 'apng', 'webp']) {
    const out = `pixel.${ext}`;
    const r = await film({out, pixel:true, scale:2, fps:5});
    expect(r.isError,r.content).toBeFalsy();
    expect(fs.statSync(path.join(dir,out)).size).toBeGreaterThan(50);
  }
}, 60000);
it.skipIf(!exe || !hasEncoder)('encodes parallel frames with all three audio tracks, hits cache and invalidates changed imports', async () => {
  write('shots.json', '["white","red"]');
  write(
      'scene.html',
      `<script type="module">import {color} from './color.js';window.duration=4;window.filmEvents=[{at:.5,type:'boom'}];let shots;window.ready=fetch('shots.json').then(r=>r.json()).then(x=>shots=x);window.segmentKey=start=>shots[Math.floor(start/2)];window.seek=t=>document.body.style.background=t<1?color:shots[Math.floor(t/2)];</script>`);
  write('color.js', 'export const color=\'blue\'');
  write('voice.wav', synthesizeSfx([{at: 0, type: 'shimmer'}], .6));
  write('bgm.wav', synthesizeSfx([{at: 0, type: 'riser', duration: 4}], 4));
  const args = {workers: 2, sound: 'bgm.wav', voice: 'voice.wav'};
  const first = await film(args);
  expect(first.isError, first.content).toBeFalsy();
  expect(first.content).toContain('0/2 hits');
  const warm = await film(args);
  expect(warm.content).toContain('2/2 hits');
  expect(Number(warm.content.match(/lookup (\d+) ms/)?.[1])).toBeLessThan(200);
  write('shots.json', '["white","pink"]');
  expect((await film(args)).content).toContain('1/2 hits');
  write('color.js', 'export const color=\'green\'');
  expect((await film(args)).content).toContain('0/2 hits');
  const streams =
      JSON.parse(spawnSync(
                     'ffprobe',
                     ['-v', 'error', '-count_frames', '-show_streams', '-of', 'json', path.join(dir, 'scene.mp4')],
                     {encoding: 'utf8'})
                     .stdout)
          .streams;
  expect(streams.find((s: {codec_type: string}) => s.codec_type === 'video').nb_read_frames).toBe('48');
  expect(streams.find((s: {codec_type: string}) => s.codec_type === 'audio'))
      .toMatchObject({codec_name: 'aac', sample_rate: '48000', channels: 2});
}, 90000);
