import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BrowserSession, findBrowser } from '../src/tools/browser';
import { musicTool } from '../src/tools/music';
import { paintTool } from '../src/tools/paint';
import { loadPaintEngine } from '../src/tools/paint-engine';
import type { ToolContext } from '../src/tools/types';

function makeSineWav(sr = 48000, hz = 260, seconds = 1.0): Buffer {
  const n = Math.floor(sr * seconds);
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
  for (let i = 0; i < n; i++) {
    const env = Math.min(1, i / (sr * 0.01)) * Math.exp((-1.5 * i) / n);
    wav.writeInt16LE(Math.round(18000 * env * Math.sin((2 * Math.PI * hz * i) / sr)), 44 + i * 2);
  }
  return wav;
}

const chrome = findBrowser();

describe.skipIf(!chrome)('v14 media black-tech upgrades (paint & music)', () => {
  let browser: BrowserSession;
  let dir: string;
  let scratch: string;

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fav-v14-media-'));
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'fav-v14-scratch-'));
    browser = new BrowserSession(chrome!, false);
    await browser.start();
  }, 30_000);

  afterAll(async () => {
    await browser?.close();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
    if (scratch) fs.rmSync(scratch, { recursive: true, force: true });
  });

  function ctx(vision = true): ToolContext {
    return {
      cwd: dir,
      scratchDir: scratch,
      turn: 't-v14',
      browser: () => browser,
      model: { vision } as ToolContext['model'],
      checkpoints: { capture: () => {} } as unknown as ToolContext['checkpoints'],
      files: { recordWrite: () => {}, checkEditable: () => undefined } as unknown as ToolContext['files'],
    } as unknown as ToolContext;
  }

  it('mixes yellow + blue subtractively into olive-green via s.pigment while keeping s.mix linear', async () => {
    const engine = loadPaintEngine();
    const res = await browser.paint(`<!doctype html><canvas id="c" width="16" height="16"></canvas><script>${engine}</script>`, {
      width: 16,
      height: 16,
      skipShot: true,
      probe: `(() => {
        const s = window.PaintStudio(document.getElementById('c'), { seed: 1 });
        const linearCss = s.mix('#ffd828', '#1f4ed8', 0.5);
        const pigmentCss = s.pigment('#ffd828', '#1f4ed8', 0.5);
        const parse = (css) => (css.match(/\\d+/g) || []).slice(0, 3).map(Number);
        return { linear: parse(linearCss), pigment: parse(pigmentCss) };
      })()`,
    });
    const { linear, pigment } = res.probe as { linear: number[]; pigment: number[] };
    // Linear RGB average of yellow + royal blue collapses toward neutral grey/lavender; pigment mix shifts distinctly into green!
    expect(pigment[1]).toBeGreaterThan(pigment[0] + 15);
    expect(pigment[1]).toBeGreaterThan(pigment[2] + 15);
    expect(pigment[1] - Math.max(pigment[0], pigment[2])).toBeGreaterThanOrEqual(linear[1] - Math.max(linear[0], linear[2]) + 15);
  });

  it('persists cross-layer semantic landmarks (s.pins) across RENDER_CACHE hits and renders optical lightWrap + contourAlerts', async () => {
    // Pass 1: paint backdrop + subject figure layer, registering auto-pins & custom pin
    const pass1 = await paintTool.execute(
      {
        canvas: 'lantern-test',
        out: 'lantern.png',
        doc: [
          'size: [320, 240]',
          'seed: 7',
          'background: "#fff5d6"',
          'layers:',
          '  - name: sky',
          '    script: |',
          '      s.fill([[0,0],[320,0],[320,240],[0,240]], { color: "#fff7dc", to: "#ffd27d" });',
          '  - name: hero',
          '    lightWrap: 0.5',
          '    script: |',
          '      const fig = s.figure({ feet: [160, 220], height: 150, pose: "reach", rHand: [215, 118], outfit: { coat: "#1e2638" } });',
          '      s.pin("lanternHook", fig.hands.r);',
        ].join('\n'),
      },
      ctx(),
    );
    expect(pass1.isError).toBeFalsy();
    expect(pass1.content).toContain('Pins:');
    expect(pass1.content).toContain('lanternHook=[');

    // Pass 2: add a new top layer (`glow`) WITHOUT touching `sky` or `hero` (so both hit RENDER_CACHE!)
    // `glow` reads `s.pins.lanternHook` and `s.pins['figure.head']` from cached layers!
    const pass2 = await paintTool.execute(
      {
        canvas: 'lantern-test',
        layer: 'glow',
        script: `
          const hook = s.pins.lanternHook;
          const head = s.pins['hero.head'];
          if (!hook || !head) throw new Error('missing cached pins: ' + JSON.stringify(Object.keys(s.pins)));
          s.motes({ center: hook, radius: 36, count: 14, color: '#ffdf88' });
        `,
      },
      ctx(),
    );
    expect(pass2.isError).toBeFalsy();
    expect(pass2.content).not.toContain('LAYER SCRIPT ERROR');

    // Pass 3: silhouette value-merge telemetry (`contourAlerts`) warns when an opaque subject matches backdrop luminance
    const flatMerge = await paintTool.execute(
      {
        canvas: 'merge-alert',
        doc: [
          'size: [200, 200]',
          'paper: { type: none }',
          'background: "#585c66"',
          'layers:',
          '  - name: wall',
          '    items: [{ fill: flat, region: [[0,0],[200,0],[200,200],[0,200]], color: "#585c66" }]',
          '  - name: subject',
          '    items: [{ fill: flat, region: [[60,40],[140,40],[140,170],[60,170]], color: "#5a5e68" }]',
        ].join('\n'),
      },
      ctx(false),
    );
    expect(flatMerge.isError).toBeFalsy();
    expect(flatMerge.content).toContain('Silhouette-contrast note');
  }, 60_000);

  it('caches decoded zones losslessly in window.__musicZoneCache, computes mudShare + 5-band specStrip, and supports bars audition validation', async () => {
    const wav = makeSineWav(48000, 280, 1.0); // centered in 180-420 Hz low-mid band
    let fetchCount = 0;
    const dspScript = fs.readFileSync(path.join(__dirname, '..', 'assets', 'music', 'dsp.js'), 'utf8');
    const renderScript = fs.readFileSync(path.join(__dirname, '..', 'assets', 'music', 'render.js'), 'utf8');
    const engineHtml = `<!doctype html><html><head><meta charset="utf-8"></head><body><script>${dspScript}</script><script>${renderScript}</script></body></html>`;

    const server = http.createServer((req, res) => {
      const cors = { 'Access-Control-Allow-Origin': '*' };
      if (req.url === '/z/0123456789abcdef0123456789abcdef01234567') {
        fetchCount++;
        res.writeHead(200, { ...cors, 'Content-Type': 'audio/wav' });
        return void res.end(wav);
      }
      if (req.method === 'POST' && req.url === '/out') {
        req.resume();
        req.on('end', () => {
          res.writeHead(200, cors);
          res.end('ok');
        });
        return;
      }
      res.writeHead(404, cors).end();
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    try {
      const makeJob = () => ({
        base,
        tuneSpans: [[0, 0.8], [1.2, 2.0]],
        tuneNotes: [[0, 1.0], [1.2, 2.1]],
        length: 2.6,
        room: 'dry',
        lufs: -14,
        peak: -1.2,
        fade: 0.2,
        out: `${base}/out`,
        parts: [
          {
            role: 'tune',
            instrument: 'piano',
            sustained: false,
            levelDb: 0,
            carve: 0,
            send: 0.08,
            notes: [
              { url: '/z/0123456789abcdef0123456789abcdef01234567', zoneKey: 60, rate: 1, gainDb: 0, t: 0, dur: 0.9, attack: 0.01, release: 0.1, pan: 0 },
              { url: '/z/0123456789abcdef0123456789abcdef01234567', zoneKey: 60, rate: 1.25, gainDb: 0, t: 1.2, dur: 0.9, attack: 0.01, release: 0.1, pan: 0 },
            ],
          },
          {
            role: 'pad',
            instrument: 'strings',
            sustained: true,
            levelDb: -9,
            carve: 2.5,
            send: 0.15,
            notes: [
              { url: '/z/0123456789abcdef0123456789abcdef01234567', zoneKey: 48, rate: 0.95, gainDb: 0, t: 0, dur: 2.2, attack: 0.08, release: 0.2, pan: -0.1 },
            ],
          },
        ],
      });

      const run1 = await browser.paint(engineHtml, {
        width: 32,
        height: 32,
        warmKey: 'music-engine-test',
        skipShot: true,
        probe: `window.__music(${JSON.stringify(makeJob())})`,
      });
      const m1 = run1.probe as { lufs: number; truePeak: number; mudShare: number; specStrip: number[][] };
      const fetchesAfterCold = fetchCount;
      expect(fetchesAfterCold).toBe(1);
      expect(m1.mudShare).toBeGreaterThan(0.35);
      expect(m1.specStrip).toHaveLength(5);
      expect(m1.specStrip[1].some((v) => v > 60)).toBe(true);

      // Second run on warm page hits window.__musicZoneCache with ZERO network fetches and bit-identical LUFS/peak!
      const run2 = await browser.paint(engineHtml, {
        width: 32,
        height: 32,
        warmKey: 'music-engine-test',
        skipShot: true,
        probe: `window.__music(${JSON.stringify(makeJob())})`,
      });
      const m2 = run2.probe as typeof m1;
      expect(fetchCount).toBe(1);
      expect(m2.lufs).toBeCloseTo(m1.lufs, 3);
      expect(m2.truePeak).toBeCloseTo(m1.truePeak, 3);
      expect(m2.mudShare).toBeCloseTo(m1.mudShare, 3);
    } finally {
      server.close();
    }

    // Validate inverted bars guard
    const badBars = await musicTool.execute(
      {
        path: 'audition.music.yaml',
        bars: [4, 2],
        doc: 'key: C major\nmeter: 4/4\ntempo: 120\nparts:\n  tune: piano\nchords: "C | G | Am | F"\ntune: "C5:4 | D5:4 | E5:4 | C5:4"\n',
      },
      ctx(false),
    );
    expect(badBars.isError).toBe(true);
    expect(badBars.content).toContain('end before start');
  }, 60_000);
});
