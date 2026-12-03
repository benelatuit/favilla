import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Checkpoints } from '../src/agent/checkpoints';
import { bundleStandaloneHtml } from '../src/server/html-preview';
import { BlobStore } from '../src/store/blobs';
import { BrowserSession, findBrowser } from '../src/tools/browser';
import { checkBrokenReferences } from '../src/tools/diagnostics';
import { paintTool } from '../src/tools/paint';
import { buildTools, type ProfileContext } from '../src/tools/profiles';
import type { ToolContext } from '../src/tools/types';
import { imageHeaderSize } from '../src/util/tokens';

const exe = findBrowser();
const browserBinding = buildTools('favilla', { role: 'main', screenshot: true, shell: { kind: 'bash' } } as ProfileContext).find((b) => b.spec.name === 'browser')!;

describe.runIf(!!exe)('v25 focalPoint, seam & dirty-diff browser radar, contract-field ripple, and standalone preview', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'favilla-v25-craft-'));
  process.env.FAVILLA_HOME = path.join(tmpDir, '.home');
  fs.mkdirSync(process.env.FAVILLA_HOME, { recursive: true });
  const browser = new BrowserSession(exe!, false, { visible: false });
  const makeCtx = (vision: boolean) =>
    ({
      cwd: tmpDir,
      turn: 't1',
      outputChars: 24_000,
      browser: () => browser,
      checkpoints: { capture: () => {} },
      files: { recordWrite: () => {}, checkEditable: () => undefined },
      model: { vision },
      signal: new AbortController().signal,
    }) as unknown as ToolContext;

  beforeAll(() => browser.start(), 30_000);
  afterAll(async () => {
    await browser.close();
    await new Promise((r) => setTimeout(r, 200));
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('computes visual salience focalPoint for CSS object-position on off-center subjects', async () => {
    const outFile = path.join(tmpDir, 'right-subject.png');
    const res = await paintTool.execute(
      {
        canvas: 'focal_test',
        out: outFile,
        observe: false,
        doc: [
          'size: [640, 360]',
          'paper: { color: "#161719" }',
          'script: |',
          '  s.layer("subject", {}, (l) => {',
          '    l.fill([[415, 245], [415, 110], [555, 110], [555, 245]], { color: "#c88a36", to: "#f2dfc2", dir: 35 });',
          '    l.focalPoint({ ground: "#161719", pin: "heroFocal" });',
          '  });',
        ].join('\n'),
      },
      makeCtx(true),
    );
    expect(res.isError).toBeFalsy();
    expect(res.content).toMatch(/Focal point: object-position: (\d+)% (\d+)%/);
    const m = /object-position: (\d+)% (\d+)%/.exec(res.content)!;
    expect(Number(m[1])).toBeGreaterThanOrEqual(66);
    expect(Number(m[2])).toBeGreaterThanOrEqual(38);
    expect(Number(m[2])).toBeLessThanOrEqual(60);
    expect(res.content).toContain('heroFocal=[');
  });

  it('detects off-tone pasted picture box seams and crops follow-up shots with diff_only', async () => {
    const htmlFile = path.join(tmpDir, 'seam-test.html');
    fs.writeFileSync(
      htmlFile,
      `<!doctype html><html lang="en"><head><meta charset="utf-8"><style>
        body { margin: 0; padding: 36px; background: #18191b; color: #eceae4; font-family: system-ui, sans-serif; }
        .row { display: flex; gap: 32px; align-items: center; }
        button { min-height: 40px; padding: 0 18px; background: #eceae4; color: #18191b; border: 0; font-size: 15px; }
      </style></head><body>
        <h1 style="font-size:32px;margin:0 0 16px">Studio Monitor</h1>
        <div class="row">
          <canvas id="plate" width="360" height="220"></canvas>
          <button id="cta">Audition</button>
        </div>
        <script>
          const g = document.getElementById('plate').getContext('2d');
          g.fillStyle = '#04060e'; g.fillRect(0, 0, 360, 220);
          g.fillStyle = '#c88a36'; g.beginPath(); g.arc(180, 110, 48, 0, Math.PI * 2); g.fill();
        </script>
      </body></html>`,
    );
    const url = pathToFileURL(htmlFile).href;
    const r1 = await browserBinding.def.execute(browserBinding.normalize({ url, width: 1000, height: 640 }), makeCtx(true));
    expect(r1.isError).toBeFalsy();
    expect(r1.content).toContain('picture box seam clashing with page ground');

    // Identical re-check with diff_only omits duplicate screenshot
    const rSame = await browserBinding.def.execute(browserBinding.normalize({ width: 1000, height: 640, diff_only: true }), makeCtx(true));
    expect(rSame.content).toContain('0% changed');
    expect(rSame.images?.length ?? 0).toBe(0);

    // Fix the canvas ground seam + restyle CTA -> seam disappears and diff_only returns compact crop
    const rFix = await browserBinding.def.execute(
      browserBinding.normalize({
        width: 1000,
        height: 640,
        diff_only: true,
        actions: [
          {
            js: `(() => {
              const cx = document.getElementById('plate').getContext('2d');
              cx.fillStyle = '#18191b'; cx.fillRect(0, 0, 360, 220);
              cx.fillStyle = '#d89a44'; cx.beginPath(); cx.arc(180, 110, 50, 0, Math.PI * 2); cx.fill();
            })()`,
          },
        ],
      }),
      makeCtx(true),
    );
    expect(rFix.content).not.toContain('picture box seam');
    expect(rFix.content).toContain('Visual diff:');
    expect(rFix.images?.length).toBe(1);
    const cropSz = imageHeaderSize(Buffer.from(rFix.images![0].data!, 'base64'))!;
    expect(cropSz.width).toBeLessThan(700);
  });

  it('flags removed/renamed exported interface and destructured param fields across callers', async () => {
    const proj = path.join(tmpDir, 'ripple-proj');
    fs.mkdirSync(path.join(proj, 'src'), { recursive: true });
    const apiFile = path.join(proj, 'src/api.ts');
    const callerFile = path.join(proj, 'src/caller.ts');
    const beforeApi = [
      'export interface AudioDeckConfig { groundHex: string; biasMillivolts: number; }',
      'export function bootDeck({ sampleRateHz, channels }: { sampleRateHz: number; channels: number }) { return sampleRateHz * channels; }',
    ].join('\n');
    const afterApi = [
      'export interface AudioDeckConfig { surfaceHex: string; biasMillivolts: number; }',
      'export function bootDeck({ clockHz, channels }: { clockHz: number; channels: number }) { return clockHz * channels; }',
    ].join('\n');
    fs.writeFileSync(apiFile, afterApi);
    fs.writeFileSync(
      callerFile,
      [
        "import { bootDeck, type AudioDeckConfig } from './api';",
        "const cfg: AudioDeckConfig = { groundHex: '#18191b', biasMillivolts: 250 };",
        'export const out = bootDeck({ sampleRateHz: 48000, channels: 2 }) + cfg.groundHex.length;',
      ].join('\n'),
    );
    const note = await checkBrokenReferences(proj, apiFile, beforeApi, afterApi);
    expect(note).toContain('Contract-field ripple');
    expect(note).toContain('AudioDeckConfig.groundHex');
    expect(note).toContain('bootDeck.sampleRateHz');
    expect(note).toContain('src/caller.ts');
  });

  it('bundles standalone HTML local assets safely and retrieves prior turn snapshots', async () => {
    const webDir = path.join(tmpDir, 'preview-site');
    fs.mkdirSync(path.join(webDir, 'assets'), { recursive: true });
    const secretFile = path.join(tmpDir, 'outside-secret.js');
    fs.writeFileSync(secretFile, 'window.LEAK = 1;');
    const dotPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
    fs.writeFileSync(path.join(webDir, 'assets/dot.png'), dotPng);
    fs.writeFileSync(path.join(webDir, 'styles.css'), 'body { background-image: url("assets/dot.png"); color: #181715; }');
    fs.writeFileSync(path.join(webDir, 'app.js'), 'window.__PREVIEW_OK = true;');
    const htmlPath = path.join(webDir, 'index.html');
    const v1 = '<!doctype html><html><head><link rel="stylesheet" href="styles.css"></head><body><h1>V1</h1><img src="assets/dot.png"><script src="../outside-secret.js"></script><script src="app.js"></script></body></html>';
    fs.writeFileSync(htmlPath, v1);

    const blobs = new BlobStore(path.join(tmpDir, 'blobs'));
    const cp = new Checkpoints(path.join(tmpDir, 'cp'), blobs);
    cp.capture('turn-1', htmlPath);
    const v2 = v1.replace('<h1>V1</h1>', '<h1>V2</h1>');
    fs.writeFileSync(htmlPath, v2);

    const bundled = await bundleStandaloneHtml(htmlPath, v2, [webDir]);
    expect(bundled).toContain('<style>body { background-image: url("data:image/png;base64,');
    expect(bundled).toContain('src="data:image/png;base64,');
    expect(bundled).toContain('<script>window.__PREVIEW_OK = true;</script>');
    expect(bundled).not.toContain('window.LEAK');

    const prior = await cp.priorBufferAsync(htmlPath, Buffer.from(v2, 'utf8'));
    expect(prior?.toString('utf8')).toContain('<h1>V1</h1>');
  });
});
