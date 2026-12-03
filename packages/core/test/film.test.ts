import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { BrowserSession, findBrowser } from '../src/tools/browser';
import { filmTool, type FilmInput } from '../src/tools/film';
import { buildTools, type ProfileContext } from '../src/tools/profiles';

const exe = findBrowser(process.env.TEST_CHROMIUM);
const ffmpeg = spawnSync('ffmpeg', ['-version'], { windowsHide: true }).status === 0;

const binding = (skills = true) => buildTools('favilla', { role: 'main', screenshot: true, skills, shell: { kind: 'bash' } } as ProfileContext).find(b => b.spec.name === 'film')!;

it('normalizes the film options (including pixel & scale) and explains the override on both tool surfaces', () => {
  expect(binding().normalize({ page: 'anim.html', seconds: ' 12 ', fps: '24', from: '0', to: '4.25', blur: '2', pixel: true, scale: '4' })).toMatchObject({ seconds: 12, fps: 24, from: 0, to: 4.25, blur: 2, pixel: true, scale: 4 });
  expect(() => binding().normalize({ page: 'anim.html', seconds: '12s' })).toThrow(/seconds.*12s/i);
  for (const skills of [true, false]) expect(binding(skills).spec.description).toMatch(/seconds overrides .*duration/i);
});

describe.skipIf(!exe)('film preview duration', () => {
  let dir: string, browser: BrowserSession;
  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'favilla-duration-'));
    browser = new BrowserSession(exe!, false, {});
  });
  beforeEach(() => {
    fs.rmSync(path.join(dir, 'cuts.yaml'), { force: true });
    fs.writeFileSync(path.join(dir, 'cuts.json'), JSON.stringify({ shots: [0, 2], size: [160, 96] }));
  });
  afterAll(() => {
    browser.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const preview = (script: string, seconds?: string, range?: { from: number; to: number }) => {
    fs.writeFileSync(path.join(dir, 'anim.html'), `<script>window.seek = t => document.title = String(t); ${script}</script>`);
    const input = binding().normalize({ page: 'anim.html', preview: true, size: [160, 96], seconds, ...range });
    return filmTool.execute(input as FilmInput, { cwd: dir, browser: () => browser, model: { vision: true } } as never);
  };
  it.each([
    ['const duration = 12', undefined],
    ["let DURATION = '12'", undefined],
    ["window.duration = '12'", undefined],
    ['window.ready = new Promise(r => setTimeout(() => { window.duration = 12; r(); }, 100))', undefined],
    ['window.duration = 1', '12'],
  ])('previews %s with seconds %s', async (script, seconds) => {
    const r = await preview(script!, seconds);
    expect(r.content).toContain('from 0.00 to 12.00 s, 160x96');
    expect(r.images?.[0].mediaType).toBe('image/png');
  });
  it.each([
    ['', undefined, 'absent', 'not supplied'],
    ['window.duration = undefined', undefined, 'undefined', 'not supplied'],
    ["window.duration = 'later'", '0', 'string "later"', '0'],
  ])('diagnoses %s with seconds %s without treating a shot start as the end', async (script, seconds, observed, supplied) => {
    const r = await preview(script!, seconds);
    expect(r.isError).toBe(true);
    for (const text of [`seconds: ${supplied}`, `window.duration: ${observed}`, 'cuts.json', 'no positive duration', 'seconds: <seconds>', 'window.duration = <seconds>', 'const']) expect(r.content).toContain(text);
  });
  it('previews a bounded seek using the cut list duration, then just the requested end', async () => {
    fs.rmSync(path.join(dir, 'cuts.json'));
    const file = path.join(dir, 'cuts.yaml');
    const seek = 'window.seek = t => document.title = String(Math.min(24.5, t))';
    const range = { from: 15, to: 30 };
    fs.writeFileSync(file, 'duration: 24.5\nshots: [0, 10, 17]\n');
    expect((await preview(seek, undefined, range)).content).toContain('from 15.00 to 24.50 s');
    expect((await preview(`${seek}; window.duration = 21`, undefined, range)).content).toContain('from 15.00 to 21.00 s');
    fs.rmSync(file);
    expect((await preview(seek, undefined, range)).content).toContain('from 15.00 to 30.00 s');
    const missing = await preview(seek);
    expect(missing.content).toContain('no adjacent cuts file');
  });
});

describe('a film rendered from a page', () => {
  it.skipIf(!exe || !ffmpeg)('draws every frame from seek(t), previews a sheet and encodes the video', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'favilla-film-'));
    process.env.FAVILLA_HOME = path.join(dir, 'home');
    const browser = new BrowserSession(exe!, false, {});
    try {
      fs.writeFileSync(
        path.join(dir, 'anim.html'),
        `<!doctype html><html><body style="margin:0"><canvas id="c" width="160" height="96"></canvas><script>
const g = document.getElementById('c').getContext('2d');
window.duration = 0.5;
window.ready = Promise.resolve();
window.seek = (t) => { g.fillStyle = '#eee'; g.fillRect(0, 0, 160, 96); g.fillStyle = '#c33'; g.fillRect(10 + 200 * t, 30, 30, 30); };
</script></body></html>`,
      );
      fs.writeFileSync(path.join(dir, 'blank.html'), '<!doctype html><html><body>nothing</body></html>');
      const ctx = { cwd: dir, model: { vision: true }, browser: () => browser, files: { recordWrite() {} }, checkpoints: { capture() {} }, turn: 't', progress() {} } as never;
      const missing = await filmTool.execute({ page: 'blank.html', size: [160, 96], fps: 12 }, ctx);
      expect(missing.isError).toBe(true);
      expect(missing.content).toMatch(/defines no seek\(t\)/);
      const sheet = await filmTool.execute({ page: 'anim.html', size: [160, 96], fps: 12, preview: true }, ctx);
      expect(sheet.isError).toBeFalsy();
      expect(sheet.images?.length).toBe(1);
      const made = await filmTool.execute({ page: 'anim.html', size: [160, 96], fps: 12 }, ctx);
      expect(made.isError, made.content).toBeFalsy();
      expect(made.content).toMatch(/Rendered anim\.mp4: 6 frames, 160x96 at 12 fps/);
      const probe = spawnSync('ffprobe', ['-v', 'error', '-count_frames', '-select_streams', 'v:0', '-show_entries', 'stream=nb_read_frames,width,height', '-of', 'csv=p=0', path.join(dir, 'anim.mp4')], { windowsHide: true });
      // Width, height and the frames decoded, whatever ffprobe puts around them.
      expect(probe.stdout.toString().replace(/[^0-9,]/g, '')).toContain('160,96,6');

      // Pixel-art lossless animation (32x32 native x4 -> 128x128 GIF, APNG, crisp MP4 + pixelated preview)
      fs.writeFileSync(
        path.join(dir, 'px-anim.html'),
        `<!doctype html><html><body style="margin:0;background:transparent"><canvas id="c" width="32" height="32"></canvas>
<script src="/__favilla/paint.js"></script><script>
const c = document.getElementById('c');
window.duration = 0.5;
window.seek = (t) => {
  const s = PaintStudio(c, { pixel: { palette: 'endesga32' }, seed: 2 });
  s.px.clear();
  s.px.circle(16, 16 - Math.round(Math.sin(t * Math.PI * 2) * 3), 6, { fill: '#2ce8f5' });
  s.px.outline({ mode: 'selout' });
  s.flush();
};
</script></body></html>`,
      );
      const pxPreview = await filmTool.execute({ page: 'px-anim.html', size: [32, 32], fps: 8, pixel: true, preview: true }, ctx);
      expect(pxPreview.isError, pxPreview.content).toBeFalsy();
      expect(pxPreview.content).toContain('(pixelated lossless)');
      const pxGif = await filmTool.execute({ page: 'px-anim.html', out: 'px-anim.gif', size: [32, 32], fps: 8, pixel: true, scale: 4 }, ctx);
      expect(pxGif.isError, pxGif.content).toBeFalsy();
      expect(pxGif.content).toContain('128x128 (native 32x32 ×4)');
      expect(fs.statSync(path.join(dir, 'px-anim.gif')).size).toBeGreaterThan(200);
      const pxApng = await filmTool.execute({ page: 'px-anim.html', out: 'px-anim.apng', size: [32, 32], fps: 8, pixel: true, scale: 4 }, ctx);
      expect(pxApng.isError, pxApng.content).toBeFalsy();
      expect(fs.statSync(path.join(dir, 'px-anim.apng')).size).toBeGreaterThan(200);
    } finally {
      browser.close();
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }, 120_000);
});
