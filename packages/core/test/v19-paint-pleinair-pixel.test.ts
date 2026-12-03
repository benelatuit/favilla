import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BrowserSession, findBrowser } from '../src/tools/browser';
import { imageSize } from '../src/tools/image';
import { paintTool } from '../src/tools/paint';
import type { ToolContext } from '../src/tools/types';

const chrome = findBrowser();

describe.skipIf(!chrome)('v19 paint batching, compact review sheet, plein-air & pixel cluster primitives', () => {
  let browser: BrowserSession;
  let dir: string;
  let scratch: string;

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fav-v19-paint-'));
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'fav-v19-scratch-'));
    browser = new BrowserSession(chrome!, false);
    await browser.start();
  }, 30_000);

  afterAll(async () => {
    await browser?.close();
    await new Promise((r) => setTimeout(r, 150));
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
    if (scratch) fs.rmSync(scratch, { recursive: true, force: true });
  });

  function makeCtx(vision = true): ToolContext {
    return {
      cwd: dir,
      scratchDir: scratch,
      turn: 't-v19',
      browser: () => browser,
      model: { vision } as ToolContext['model'],
      checkpoints: { capture: () => {} } as unknown as ToolContext['checkpoints'],
      files: { recordWrite: () => {}, checkEditable: () => undefined } as unknown as ToolContext['files'],
    } as unknown as ToolContext;
  }

  it('batches multi-layer plein-air updates (s.ridge, s.meadow, s.foliage trunk) in one render with compact review sheet', async () => {
    const ctx = makeCtx(true);
    const outPath = path.join(dir, 'plein-air.png');
    await paintTool.execute({
      canvas: 'v19-plein',
      out: outPath,
      doc: JSON.stringify({
        size: [1600, 900],
        layers: [
          {
            name: 'sky',
            script: `
              s.wash({ color: '#4d92d6', to: '#dceef8', dir: 90 });
              s.cloud({ puffs: [[420, 180, 140], [600, 150, 165], [780, 190, 130]], light: -45 });
            `,
          },
        ],
      }),
    }, ctx);

    const r = await paintTool.execute({
      canvas: 'v19-plein',
      layers: [
        {
          name: 'mountains',
          script: `
            s.ridge([[0, 470], [380, 250], [760, 390], [1180, 210], [1600, 430]], {
              baseY: 560, light: -42, lit: '#dfd0ad', mid: '#8e8a86', shadow: '#496182',
              haze: 0.35, hazeColor: '#cee4f4', strata: 0.5, turf: true, snow: true, snowLine: 290,
            });
          `,
        },
        {
          name: 'meadow',
          script: `
            s.meadow({ y0: 490, y1: 900, horizonY: 465 }, {
              wind: 0.65,
              cloudShadow: 0.6,
              trail: [[760, 500], [680, 610], [860, 740], [720, 900]],
              flowers: ['#eef6ff', '#7ec8f8', '#f6dc6b'],
            });
          `,
        },
        {
          name: 'oak',
          script: `
            s.foliage({
              center: [260, 450],
              radius: [130, 95],
              trunk: { base: [240, 670], width: 34, roots: true },
              light: -42,
              colors: ['#1f4647', '#38754b', '#6fae4d', '#cde068'],
            });
          `,
        },
      ],
    }, ctx);

    expect(r.isError).toBeFalsy();
    expect(r.content).toContain('3 layers (mountains, meadow, oak)');
    expect(r.content).not.toContain('LAYER SCRIPT ERROR');
    expect(r.images).toHaveLength(2);

    const mainDim = imageSize(Buffer.from(r.images![0].data, 'base64'))!;
    const revDim = imageSize(Buffer.from(r.images![1].data, 'base64'))!;
    expect(mainDim).toEqual({ width: 1600, height: 900 });
    // Compact coordinate-preserving review sheet shrinks >60% in pixel count vs old 2000x936 sheet
    expect(revDim.width).toBeLessThan(1220);
    expect(revDim.width * revDim.height).toBeLessThan(700_000);
  }, 45_000);

  it('renders crisp integer pixel clusters (px.clouds, px.cliff, px.foliage) and cross-layer px.water reflections', async () => {
    const ctx = makeCtx(false);
    const outPath = path.join(dir, 'pixel-harbor.png');
    const r = await paintTool.execute({
      canvas: 'v19-pixel',
      out: outPath,
      doc: JSON.stringify({
        size: [160, 96],
        pixel: { scale: 4 },
        layers: [
          {
            name: 'sky',
            script: `
              const px = s.px;
              px.dither(0, 0, 160, 62, ['#1e2749', '#3b4371', '#8e5a7b', '#e89973'], { pattern: 'bayer4', dir: 'v' });
              px.clouds({ at: [78, 22], radius: 24, baseY: 32, ramp: ['#5c4b73', '#9d6b84', '#f0b088', '#fff0d4'] });
            `,
          },
          {
            name: 'cliff_and_lantern',
            script: `
              const px = s.px;
              px.cliff([[0, 34], [54, 28], [96, 44], [159, 36]], { baseY: 60, turf: true });
              px.foliage([34, 22], { radius: 9, trunk: [34, 34] });
              // Bright golden lantern tower right above waterline at x=112..120, y=44..56
              px.rect(112, 44, 9, 13, { fill: '#ffe875' });
            `,
          },
          {
            name: 'water',
            script: `
              const px = s.px;
              px.water([0, 60, 160, 36], { horizonY: 60, ripple: 1.5 });
            `,
          },
        ],
      }),
    }, ctx);

    expect(r.isError).toBeFalsy();
    expect(r.content).not.toContain('LAYER SCRIPT ERROR');
    const buf = fs.readFileSync(outPath);
    expect(imageSize(buf)).toEqual({ width: 640, height: 384 });

    // Probe reflected lantern warmth vs unlit water in browser canvas & verify 4x4 nearest-neighbor purity
    const dataUrl = `data:image/png;base64,${buf.toString('base64')}`;
    const check = await browser.paint(
      `<!doctype html><script>window.__chk = async () => {
        const img = new Image(); img.src = ${JSON.stringify(dataUrl)}; await img.decode();
        const c = document.createElement('canvas'); c.width = img.width; c.height = img.height;
        const x = c.getContext('2d'); x.drawImage(img, 0, 0);
        const d = x.getImageData(0, 0, c.width, c.height).data;
        let pureBlocks = 0, totalBlocks = 0;
        for (let by = 0; by < c.height; by += 4) {
          for (let bx = 0; bx < c.width; bx += 4) {
            totalBlocks++;
            const i0 = (by * c.width + bx) * 4;
            let ok = true;
            for (let dy = 0; dy < 4 && ok; dy++) {
              for (let dx = 0; dx < 4; dx++) {
                const ii = ((by + dy) * c.width + (bx + dx)) * 4;
                if (d[ii] !== d[i0] || d[ii+1] !== d[i0+1] || d[ii+2] !== d[i0+2]) { ok = false; break; }
              }
            }
            if (ok) pureBlocks++;
          }
        }
        // Compare red+green warmth under lantern reflection (native x=112..120, y=64..74 => scaled x=448..480, y=256..296) vs left cliff shadow water (scaled x=80..112, y=256..296)
        let litSum = 0, shdSum = 0;
        for (let y = 256; y < 296; y += 4) {
          for (let dx = 0; dx < 32; dx += 4) {
            const il = (y * c.width + (448 + dx)) * 4;
            const is = (y * c.width + (80 + dx)) * 4;
            litSum += d[il] + d[il + 1];
            shdSum += d[is] + d[is + 1];
          }
        }
        return { purity: pureBlocks / totalBlocks, litSum, shdSum };
      };</script>`,
      { width: 32, height: 32, skipShot: true, probe: 'window.__chk()' },
    );
    const m = check.probe as { purity: number; litSum: number; shdSum: number };
    expect(m.purity).toBe(1);
    expect(m.litSum).toBeGreaterThan(m.shdSum * 1.25);
  }, 45_000);

  it('supports two-pass analytical paintField + contour overpaint + impasto relief', async () => {
    const ctx = makeCtx(false);
    const outPath = path.join(dir, 'impasto-study.png');
    const res = await paintTool.execute({
      canvas: 'impasto-study',
      size: [320, 180],
      out: outPath,
      layers: [
        {
          name: 'sky-cloud',
          script: `
            s.wash({ from: [0, 0], to: [0, s.H], stops: [[0, '#27345c'], [0.65, '#8e749c'], [1, '#f4b082']] });
            s.cloud({ at: [180, 68], size: [95, 42], light: [70, 120], colors: { shadow: '#4c4c78', mid: '#9e7496', lit: '#f5b18c', rim: '#fff2cc' } });
          `,
        },
        {
          name: 'cliff',
          script: `
            const poly = [[0, 74], [118, 92], [136, 180], [0, 180]];
            const fld = s.paintField(poly, (x, y, u, v) => {
              const lit = Math.max(0, Math.min(1, 0.25 + u * 0.65 - v * 0.2));
              return [52 + lit * 168, 48 + lit * 112, 78 + lit * 42, 255];
            });
            s.overpaint(poly, { field: fld, length: 14, width: 4, filaments: 4, jitter: 0.1 });
            s.impasto({ strength: 0.55, light: [0.8, -0.5], weave: 0.4 });
          `,
        },
      ],
    }, ctx);
    expect(res.isError).toBeFalsy();
    expect(fs.existsSync(outPath)).toBe(true);
    expect(imageSize(fs.readFileSync(outPath))).toEqual({ width: 320, height: 180 });
  }, 45_000);
});
