import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BrowserSession, findBrowser } from '../src/tools/browser';
import { paintTool } from '../src/tools/paint';
import { buildTools, type ProfileContext } from '../src/tools/profiles';
import type { ToolContext } from '../src/tools/types';

const exe = findBrowser();
const browserBinding = buildTools('favilla', { role: 'main', screenshot: true, shell: { kind: 'bash' } } as ProfileContext).find((b) => b.spec.name === 'browser')!;

describe.runIf(!!exe)('v24 browser silent export & non-template frontend print operators', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'favilla-v24-craft-'));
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

  it('supports observe:false with out and check_widths without attaching images or false below-fold CLIPPED warnings', async () => {
    const htmlPath = path.join(tmpDir, 'long-editorial.html');
    fs.writeFileSync(
      htmlPath,
      `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><style>
        body { margin: 0; padding: 48px; background: #f2eee6; color: #181715; font-family: "PingFang SC", "Microsoft YaHei", sans-serif; font-size: 16px; line-height: 1.75; }
        h1 { font-size: 40px; line-height: 1.18; margin: 0 0 20px; }
        p { max-width: 60ch; margin: 0 0 24px; }
        .spacer { height: 1400px; }
      </style></head><body>
        <h1>老街炭火烘焙与手作焙茶</h1>
        <p>清晨六点半第一炉酸种面包出炉，<strong>百年备长炭余温慢烤</strong>，麦皮焦脆而内芯湿润柔软。</p>
        <div class="spacer"></div>
        <p>底部营业时间：每日清晨六点半至傍晚六点整。</p>
      </body></html>`,
    );
    const url = pathToFileURL(htmlPath).href;
    const outPng = path.join(tmpDir, 'silent-shot.png');

    const rOut = await browserBinding.def.execute(
      browserBinding.normalize({ url, width: 1280, height: 800, out: outPng, observe: false }),
      makeCtx(true),
    );
    expect(rOut.isError, rOut.content).toBeFalsy();
    expect(rOut.images).toBeUndefined();
    expect(fs.existsSync(outPng)).toBe(true);
    expect(fs.statSync(outPng).size).toBeGreaterThan(2000);

    const rBlindOut = await browserBinding.def.execute(
      browserBinding.normalize({ url, width: 1280, height: 800, out: path.join(tmpDir, 'blind-shot.png') }),
      makeCtx(false),
    );
    expect(rBlindOut.isError, rBlindOut.content).toBeFalsy();
    expect(rBlindOut.content).not.toContain('CLIPPED');
    expect(rBlindOut.content).toContain('no overlap');

    const rDual = await browserBinding.def.execute(
      browserBinding.normalize({ url, check_widths: true, observe: false }),
      makeCtx(true),
    );
    expect(rDual.isError, rDual.content).toBeFalsy();
    expect(rDual.images).toBeUndefined();
    expect(rDual.content).toContain('Design bar (1280×800): all bars met.');
    expect(rDual.content).toContain('Phone check (390×844):');
  }, 45_000);

  it('renders seamless s.stock tiles, value-driven s.engrave/s.halftone/s.inkpress plates, and s.gradeForUi photo harmonization', async () => {
    const tileOut = path.join(tmpDir, 'paper-tile.png');
    const rTile = await paintTool.execute(
      {
        canvas: 'stock_tile',
        out: tileOut,
        observe: false,
        doc: `size: [256, 256]\ntile: true\nscript: |\n  s.stock({ base: "#f2eee6", tooth: 0.024, fiber: 0.02, fleck: 0.0015, tile: true });\n`,
      },
      makeCtx(true),
    );
    expect(rTile.isError, rTile.content).toBeFalsy();
    expect(fs.existsSync(tileOut)).toBe(true);
    expect(rTile.content).not.toContain('seam');

    const plateOut = path.join(tmpDir, 'engraved-plate.png');
    const rPlate = await paintTool.execute(
      {
        canvas: 'engraved',
        out: plateOut,
        observe: false,
        doc: [
          'size: [320, 240]',
          'paper: { type: none }',
          'script: |',
          '  s.layer("vessel", {}, (l) => {',
          '    l.fill([[110, 200], [95, 90], [225, 90], [210, 200]], { color: "#9c9488", to: "#24201c", dir: 25 });',
          '    l.engrave({ ink: "#181715", paper: "transparent", pitch: 5, angle: 28, cross: 0.4 });',
          '  });',
          '  s.layer("seal", {}, (l) => {',
          '    l.stroke([[44, 44], [84, 44], [84, 84], [44, 84], [44, 44]], { brush: "ink", color: "#b33924", size: 3.2 });',
          '    l.inkpress({ bleed: 1.3, dry: 0.16, edgePool: 0.2 });',
          '  });',
        ].join('\n'),
      },
      makeCtx(true),
    );
    expect(rPlate.isError, rPlate.content).toBeFalsy();
    expect(fs.statSync(plateOut).size).toBeGreaterThan(2000);

    const rawPhoto = path.join(tmpDir, 'raw-photo.png');
    await paintTool.execute(
      {
        canvas: 'raw_src',
        out: rawPhoto,
        observe: false,
        doc: `size: [320, 200]\nbackground: "#030816"\nscript: |\n  s.fill([[80, 160], [110, 40], [240, 50], [250, 170]], { color: "#ff00cc", to: "#22ddee", dir: 40 });\n`,
      },
      makeCtx(true),
    );
    const gradedOut = path.join(tmpDir, 'graded-hero.png');
    const rGraded = await paintTool.execute(
      {
        canvas: 'graded_ui',
        out: gradedOut,
        observe: false,
        doc: [
          'size: [320, 200]',
          'layers:',
          '  - name: hero',
          `    items: [{ image: "${rawPhoto.replace(/\\/g, '/')}", fit: cover }]`,
          '    adjust:',
          '      gradeForUi: { ground: "#18191b", accent: "#ff4a1f", groundLock: 0.88, desat: 0.35, edgeFade: { sides: "bottom", width: 0.22 } }',
        ].join('\n'),
      },
      makeCtx(true),
    );
    expect(rGraded.isError, rGraded.content).toBeFalsy();
    expect(fs.statSync(gradedOut).size).toBeGreaterThan(1500);
  }, 45_000);
});
