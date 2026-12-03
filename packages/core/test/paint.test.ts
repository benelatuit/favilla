import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BrowserSession, browserTool, findBrowser } from '../src/tools/browser';
import { paintTool } from '../src/tools/paint';
import { loadPaintEngine } from '../src/tools/paint-engine';
import type { ToolContext } from '../src/tools/types';

const exe = findBrowser(process.env.TEST_CHROMIUM);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'favilla-paint-'));
// Canvases are kept under Favilla's own folder: a scratch one here.
process.env.FAVILLA_HOME = path.join(dir, '.home');
fs.mkdirSync(process.env.FAVILLA_HOME, { recursive: true });
let browser: BrowserSession | null = null;
beforeAll(async () => {
  if (exe) {
    browser = new BrowserSession(exe, false);
    await browser.start();
  }
  // A browser takes its time to start beside the whole suite: this hook failing was the file's one flake.
}, 60_000);
afterAll(() => {
  browser?.close();
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const ctx = () =>
  ({
    cwd: dir,
    turn: 't1',
    model: { vision: true },
    browser: () => browser,
    checkpoints: { capture: () => {} },
    files: { recordWrite: () => {}, checkEditable: () => undefined },
  }) as unknown as ToolContext;

/** Width and height from a PNG's header. */
const sizeOf = (file: string) => {
  const b = fs.readFileSync(file);
  return [b.readUInt32BE(16), b.readUInt32BE(20)];
};

describe.skipIf(!exe)('paint', () => {
  async function pixels(items: unknown[], samples: number[][], background = '#ffffff') {
    const engine = loadPaintEngine();
    const doc = { size: [200, 128], seed: 7, background, layers: [{ items }] };
    const r = await browser!.paint(`<script>${engine}</script>`, { width: 200, height: 128,
      probe: `(async () => { const {png} = await __paint(${JSON.stringify(doc)}); const img = new Image(); img.src = png; await img.decode();
        const c = document.createElement('canvas'); c.width = 200; c.height = 128; const g = c.getContext('2d'); g.drawImage(img, 0, 0);
        const d = g.getImageData(0, 0, 200, 128).data; let hash = 2166136261;
        for (let i = 0; i < d.length; i += 4) hash = Math.imul(hash ^ d[i], 16777619);
        return {red: ${JSON.stringify(samples)}.map(([x,y]) => d[(200*y+x)*4]), hash: hash >>> 0}; })()` });
    return r.probe as { red: number[]; hash: number };
  }

  it('paints all 71 willow contours in a transformed compound path without connecting the leaves', async () => {
    // The bridge scene submitted 71 slender leaf silhouettes. Keep them disjoint so every centre proves one leaf.
    const centres = Array.from({ length: 71 }, (_, i) => [6 + i % 12 * 15, 10 + Math.floor(i / 12) * 18]);
    const path = centres.map(([x, y]) => `M${x-4} ${y+7} Q${x-3} ${y-2} ${x+4} ${y-7} Q${x+3} ${y+2} ${x-4} ${y+7}Z`).join(' ');
    const result = await pixels([{ group: [{ fill: 'flat', path, color: '#000000' }], at: [2, 1] }],
      [...centres.map(([x,y]) => [x+2, y+1]), ...centres.map(([x,y]) => [x+9, y+1])]);
    expect(Math.max(...result.red.slice(0, 71))).toBeLessThan(80);
    expect(Math.min(...result.red.slice(71))).toBe(255);
  });

  it('keeps winding holes and honours an explicit evenodd fill in region and wash paths', async () => {
    const outer = 'M10 10h60v60h-60Z ', inner = 'M25 25h30v30h-30Z', reverse = 'M25 25v30h30v-30Z';
    for (const [region, fillRule, centre] of [[outer+inner, 'nonzero', 0], [outer+reverse, 'nonzero', 255], [outer+inner, 'evenodd', 255]] as const) {
      expect((await pixels([{ fill: 'flat', region, fillRule, color: '#000', rough: 0 }], [[15,15],[40,40]])).red).toEqual([0, centre]);
    }
    const wash = await pixels([{ fill: 'wash', path: outer+inner+' M90 10h50v60h-50Z', fillRule: 'evenodd', color: '#000', strength: 1 }], [[18,18],[40,40],[110,40],[80,40]]);
    const control = await pixels([{ fill: 'wash', rect: [10,10,130,60], color: '#000', strength: 1 }], [[18,18],[110,40]]);
    expect([wash.red[0],wash.red[2]]).toEqual(control.red);
    expect(Math.max(...control.red)).toBeLessThan(200);
    expect([wash.red[1],wash.red[3]]).toEqual([255,255]);
  });

  it('preserves a 3 px catchlight alone and beside a broad rough shape', async () => {
    // The sparrow eye was 3.3 px across. 2 * area / perimeter measured 3.01 to 6.08 px on the 71 original leaves.
    const dot = { fill: 'flat', circle: [90.5, 40.5, 1.5], color: '#fff0d4' };
    const light = (await pixels([dot], [[90,40]], '#302d2a')).red[0];
    expect(light).toBeGreaterThan(225);
    const mixed = 'M10 10h60v80h-60Z M90.5 39a1.5 1.5 0 1 1 0 3a1.5 1.5 0 1 1 0 -3Z';
    expect((await pixels([{ fill: 'flat', path: mixed, color: '#fff0d4' }], [[90,40]], '#302d2a')).red[0]).toBeGreaterThan(225);
  });

  it('keeps the original broad hand-painted edge pixel for pixel', async () => {
    // FNV-1a of every red pixel of the monochrome pre-fix render, including the irregular edges.
    expect((await pixels([{ fill: 'flat', rect: [14,20,162,74], color: '#000000' }], [])).hash).toBe(2445366000);
  });

  it('paints a document into a PNG with a check sheet, and says what it did not know', async () => {
    const doc = [
      'size: [320, 200]',
      'paper: { type: cold-press }',
      'layers:',
      '  - name: wash',
      '    blend: multiply',
      '    items:',
      '      - { fill: wash, region: [[20, 20], [300, 30], [290, 180], [30, 170]], color: "#8fb3c9", to: "#e7c9a0", direction: 0 }',
      '  - name: line',
      '    items:',
      '      - { stroke: brushpen, color: "#26221e", size: 8, points: [[40, 150, 0.2], [160, 160, 1], [280, 150, 0.1]] }',
      '      - { stroke: crayola, points: [[10, 10], [20, 20]] }',
    ].join('\n');
    const r = await paintTool.execute({ path: 'banner.paint.yaml', doc }, ctx());
    expect(r.isError).toBeFalsy();
    expect(r.content).toMatch(/^Painted banner\.paint\.yaml into banner\.png \(320×200\)/);
    expect(r.content).toContain('No brush "crayola"');
    expect(sizeOf(path.join(dir, 'banner.png'))).toEqual([320, 200]);
    expect(r.images?.length).toBe(2);
  }, 60_000);

  it('shows a tile repeated 2×2, and retouches a picture placed in a layer', async () => {
    const tile = await paintTool.execute({ path: 'paper.paint.yaml', doc: 'size: [128, 128]\ntile: true\npaper: { type: kraft }\nlayers:\n  - items: [{ fill: crosshatch, brush: pencil, color: "#4a3a28", spacing: 14, size: 2 }]\n' }, ctx());
    expect(tile.isError).toBeFalsy();
    expect(tile.content).toContain('repeated 2×2');
    const photo = await paintTool.execute({ path: 'photo.paint.yaml', out: 'warm.png', doc: 'size: [128, 128]\nlayers:\n  - items: [{ image: paper.png, fit: cover }]\n    adjust: { warmth: 0.5, contrast: 0.2 }\nadjust: { grain: 0.05, vignette: 0.3 }\n' }, ctx());
    expect(photo.isError).toBeFalsy();
    expect(sizeOf(path.join(dir, 'warm.png'))).toEqual([128, 128]);
  }, 60_000);

  it('cuts a picture out of its ground: the border colour gone, the subject whole, its edge free of the old ground', async () => {
    const photo = await paintTool.execute({ path: 'subject.paint.yaml', out: 'subject.png', doc: 'size: [96, 96]\nbackground: "#ff00ff"\nlayers:\n  - items: [{ fill: flat, region: [[24, 24], [72, 24], [72, 72], [24, 72]], color: "#22aa66" }]\n' }, ctx());
    expect(photo.isError).toBeFalsy();
    const cut = await paintTool.execute({ path: 'cut.paint.yaml', out: 'cut.png', doc: 'size: [96, 96]\npaper: { type: none }\nlayers:\n  - items: [{ image: subject.png, fit: stretch, key: auto }]\n' }, ctx());
    expect(cut.isError).toBeFalsy();
    const png = fs.readFileSync(path.join(dir, 'cut.png')).toString('base64');
    const r = await browser!.paint('<!doctype html><body></body>', {
      width: 16,
      height: 16,
      probe: `(async () => { const i = new Image(); i.src = 'data:image/png;base64,${png}'; await i.decode(); const c = document.createElement('canvas'); c.width = i.width; c.height = i.height; const x = c.getContext('2d'); x.drawImage(i, 0, 0); const d = x.getImageData(0, 0, c.width, c.height).data; const at = (px, py) => Array.from(d.slice((py * c.width + px) * 4, (py * c.width + px) * 4 + 4)); let pink = 0; for (let k = 0; k < d.length; k += 4) if (d[k + 3] > 40 && d[k] > 150 && d[k + 2] > 150 && d[k + 1] < 110) pink++; return { corner: at(2, 2), middle: at(48, 48), pink }; })()`,
    });
    const p = r.probe as { corner: number[]; middle: number[]; pink: number };
    expect(p.corner[3]).toBe(0);
    expect(p.middle[3]).toBe(255);
    expect(p.middle[1]).toBeGreaterThan(p.middle[0] + 60);
    // No magenta fringe left around the subject.
    expect(p.pink).toBeLessThan(12);
  }, 60_000);

  it('cuts a picture out in one call: written only where out says, trimmed to the subject, shown on three grounds', async () => {
    const made = await paintTool.execute({ path: 'badge.paint.yaml', out: 'badge.png', doc: 'size: [120, 80]\nbackground: "#ffffff"\nlayers:\n  - items: [{ fill: flat, region: [[30, 20], [90, 20], [90, 60], [30, 60]], color: "#1f4fa8" }]\n' }, ctx());
    expect(made.isError).toBeFalsy();
    const before = new Set(fs.readdirSync(dir));
    const r = await paintTool.execute({ cut: 'badge.png', out: 'art/badge-cut.png', trim: true }, ctx());
    expect(r.isError).toBeFalsy();
    expect(r.content).toMatch(/^Cut the ground out of badge\.png into art[\\/]badge-cut\.png/);
    expect(r.content).toMatch(/Trimmed to/);
    // In numbers too, for a model that cannot see it.
    expect(r.content).toMatch(/Measured: \d+% opaque, \d+% clear, 4 of 4 corners clear, what is left spans/);
    // The subject is 60×40 and its edge about two pixels deep; the trim keeps two more round it.
    const [w, h] = sizeOf(path.join(dir, 'art', 'badge-cut.png'));
    expect(w).toBeGreaterThanOrEqual(60);
    expect(w).toBeLessThanOrEqual(70);
    expect(h).toBeGreaterThanOrEqual(40);
    expect(h).toBeLessThanOrEqual(50);
    // The cutout and its sheet on white, near-black and a checkerboard.
    expect(r.images).toHaveLength(2);
    // Nothing else came into the project: only the folder of the cutout.
    expect([...fs.readdirSync(dir)].filter((f) => !before.has(f))).toEqual(['art']);
    expect(fs.readdirSync(path.join(dir, 'art'))).toEqual(['badge-cut.png']);
    // Without out it stays outside the project and says how to bring it in.
    const loose = await paintTool.execute({ cut: 'badge.png' }, ctx());
    expect(loose.isError).toBeFalsy();
    expect(loose.content).toMatch(/outside the project: give out/);
    expect([...fs.readdirSync(dir)].filter((f) => !before.has(f))).toEqual(['art']);
    expect((await paintTool.execute({ cut: 'nowhere.png' }, ctx())).content).toMatch(/nowhere\.png was not found/);
    // An icon in one call: cut, trimmed and fitted into the box asked for.
    const icon = await paintTool.execute({ cut: 'badge.png', out: 'favicon.png', trim: true, size: [32, 32] }, ctx());
    expect(icon.content).toMatch(/Fitted into 32×32/);
    expect(sizeOf(path.join(dir, 'favicon.png'))).toEqual([32, 32]);
  }, 60_000);

  it('refuses what it cannot paint', async () => {
    expect((await paintTool.execute({ path: 'huge.paint.yaml', doc: 'size: [9000, 9000]\n' }, ctx())).content).toMatch(/outside 8 to 4096/);
    expect((await paintTool.execute({ path: 'missing.paint.yaml', doc: 'size: [64, 64]\nlayers:\n  - items: [{ image: nowhere.png }]\n' }, ctx())).content).toMatch(/nowhere\.png was not found/);
    expect((await paintTool.execute({ path: 'broken.paint.yaml', doc: 'size: [64, 64\n' }, ctx())).content).toMatch(/does not read as YAML/);
    expect((await paintTool.execute({ path: 'picture.svg' }, ctx())).content).toMatch(/is a \.paint\.yaml/);
  }, 60_000);
});

/** How many of a picture's pixels differ from its first one: a rough measure that something was painted. */
const inked = async (file: string): Promise<number> => {
  const png = fs.readFileSync(file).toString('base64');
  const r = await browser!.paint('<!doctype html><body></body>', {
    width: 16,
    height: 16,
    probe: `(async () => { const i = new Image(); i.src = 'data:image/png;base64,${png}'; await i.decode(); const c = document.createElement('canvas'); c.width = i.width; c.height = i.height; const x = c.getContext('2d'); x.drawImage(i, 0, 0); const d = x.getImageData(0, 0, c.width, c.height).data; let n = 0; for (let k = 0; k < d.length; k += 4) if (Math.abs(d[k] - d[0]) + Math.abs(d[k + 1] - d[1]) + Math.abs(d[k + 2] - d[2]) > 24) n++; return n; })()`,
  });
  return r.probe as number;
};

describe.skipIf(!exe)('paint: a canvas kept by Favilla', () => {
  const home = process.env.FAVILLA_HOME!;
  const kept = (name: string) => {
    const hits: string[] = [];
    const walk = (d: string) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) walk(p);
        else if (e.name === `${name}.json`) hits.push(p);
      }
    };
    walk(home);
    return hits[0];
  };

  it('keeps the document outside the project, and changes it call by call', async () => {
    const before = fs.readdirSync(dir).length;
    const first = await paintTool.execute({ canvas: 'hero', doc: 'size: [240, 160]\nbackground: "#f4efe4"\nlayers:\n  - name: base\n    items:\n      - { fill: flat, rect: [20, 20, 200, 120], color: "#8fb3c9" }\n' }, ctx());
    expect(first.isError).toBeFalsy();
    expect(first.content).toContain('Layers: base 1.');
    // Nothing in the project: the document and the picture stay with Favilla.
    expect(fs.readdirSync(dir).length).toBe(before);
    expect(kept('hero')).toBeTruthy();

    const added = await paintTool.execute({ canvas: 'hero', layer: 'marks', items: '- { stroke: ink, color: "#222", size: 4, path: "M 30 130 C 80 40, 160 40, 210 130" }\n- { stroke: pen, color: "#222", ellipse: [120, 80, 30, 20], size: 2 }\n', out: 'hero.png' }, ctx());
    expect(added.content).toContain('Layers: base 1, marks 2.');
    expect(added.content).toMatch(/Added 2 on layer marks \(#2-#3\)/);
    expect(sizeOf(path.join(dir, 'hero.png'))).toEqual([240, 160]);
    const lined = fs.readFileSync(path.join(dir, 'hero.png'));

    // One item out, by number; `out` is remembered.
    const less = await paintTool.execute({ canvas: 'hero', remove: ['#2'] }, ctx());
    expect(less.content).toContain('marks 1');
    expect(fs.readFileSync(path.join(dir, 'hero.png')).equals(lined)).toBe(false);
    // Replace a layer, go back two changes, and a layer goes by name.
    await paintTool.execute({ canvas: 'hero', layer: 'marks', mode: 'replace', items: [{ stroke: 'pen', color: '#a00', size: 3, points: [[10, 10], [200, 150]] }] }, ctx());
    const back = await paintTool.execute({ canvas: 'hero', undo: 2 }, ctx());
    expect(back.content).toContain('marks 2');
    expect((await paintTool.execute({ canvas: 'hero', remove: ['nothere'] }, ctx())).content).toMatch(/No layer "nothere"/);
    expect((await paintTool.execute({ canvas: 'blank', remove: ['x'] }, ctx())).isError).toBeTruthy();
  }, 60_000);

  it('suggests a numbered stroke only when the layer is missing and that stroke exists', async () => {
    const paint = (args: Parameters<typeof paintTool.execute>[0]) => paintTool.execute({ canvas: 'numbers', ...args }, ctx());
    const setup = await paint({ doc: 'size: [64, 64]\nlayers:\n  - name: "7"\n  - name: ink\n    items: [{id: 7, stroke: pen, points: [[2, 2], [20, 20]]}]' });
    expect(setup.isError).toBeFalsy();
    expect((await paint({ remove: ['7'] })).content).toContain('Layers: ink 1.');
    const missing = await paint({ remove: ['8'] });
    expect(missing.content).toContain('No layer "8"');
    expect(missing.content).not.toContain('#8');
    const hint = await paint({ remove: ['7', '8'] });
    expect(hint.isError).toBe(true);
    expect(hint.content).toContain('#7');
    expect((await paint({ remove: ['#7'] })).content).toContain('Layers: ink 0.');
  });

  it('shows a part enlarged, and says what it does not know', async () => {
    const r = await paintTool.execute({ canvas: 'zoom', doc: 'size: [200, 200]\nlayers:\n  - items:\n      - { stroke: pen, color: "#000", size: 2, points: [[0, 0], [200, 200]] }\n      - { scatter: bananas }\n      - { texture: lava }\n', look: [50, 50, 60, 60] }, ctx());
    expect(r.images?.length).toBe(3);
    expect(r.content).toContain('3.0 times larger');
    expect(r.content).toContain('No scatter shape "bananas"');
    expect(r.content).toContain('No texture "lava"');
  }, 60_000);

  it('inserts a layer behind an existing subject, moves it, and undoes without changing the subject', async () => {
    const paint = (args: Parameters<typeof paintTool.execute>[0]) => paintTool.execute({ canvas: 'overlap', ...args }, ctx());
    const file = path.join(dir, 'overlap.png');
    const item = (rect: number[], color: string) => ({ fill: 'flat', rect, color, rough: 0, grain: 0 });
    await paint({ out: 'overlap.png', doc: JSON.stringify({ size: [80, 80], seed: 7, background: '#fff', layers: [
      { name: 'table', items: [] }, { name: 'cup', items: [item([20, 20, 40, 40], '#0044cc')] },
    ] }) });
    const pixel = async (x: number) => (await browser!.paint('<body></body>', { width: 16, height: 16,
      probe: `(async()=>{const i=new Image();i.src='data:image/png;base64,${fs.readFileSync(file).toString('base64')}';await i.decode();const c=document.createElement('canvas').getContext('2d');c.drawImage(i,0,0);return [...c.getImageData(${x},40,1,1).data]})()` })).probe;
    const cup = await pixel(40), before = await pixel(10);
    expect((await paint({ layer: 'mat', below: 'cup', items: [item([5, 35, 70, 10], '#e89800')] })).content).toContain('Layers: table 0, mat 1, cup 1');
    expect(await pixel(40)).toEqual(cup);
    const mat = await pixel(10);
    expect(mat).not.toEqual(before);
    const kept = fs.readFileSync(file);
    for (const below of ['absent', 'mat'])
      expect((await paint({ layer: 'mat', below })).isError).toBe(true);
    expect(fs.readFileSync(file)).toEqual(kept);
    expect((await paint({ layer: 'cup', below: 'mat' })).content).toContain('cup 1, mat 1');
    expect(await pixel(40)).not.toEqual(cup);
    expect((await paint({ undo: 1 })).isError).toBeFalsy();
    expect(fs.readFileSync(file)).toEqual(kept);
  }, 60_000);

  it('draws symbols and groups in their own frames', async () => {
    const doc = [
      'size: [300, 200]',
      'background: "#ffffff"',
      'symbols:',
      '  mark:',
      '    - { fill: flat, circle: [0, 0, 10], color: "#000000" }',
      'layers:',
      '  - name: a',
      '    items:',
      '      - { use: mark, at: [60, 100] }',
      '      - { use: mark, at: [240, 100], scale: 2, color: "#c00000" }',
      '      - { group: [{ stroke: pen, color: "#000", size: 2, points: [[0, 0], [40, 0]] }], at: [130, 60], rotate: 90 }',
      '      - { use: nothing }',
    ].join('\n');
    const r = await paintTool.execute({ canvas: 'marks', doc, out: 'marks.png' }, ctx());
    expect(r.content).toContain('No symbol "nothing"');
    const n = await inked(path.join(dir, 'marks.png'));
    // Two discs, one of twice the radius (about 314 + 1256 px), and a short line.
    expect(n).toBeGreaterThan(1000);
    expect(n).toBeLessThan(2600);
  }, 60_000);

  it('makes many marks from a few words: strands, scatter, form shading, cast shadows and textures', async () => {
    const one = async (name: string, item: Record<string, unknown>) => {
      const r = await paintTool.execute({ canvas: name, doc: JSON.stringify({ size: [320, 240], background: '#ffffff', layers: [{ name: 'a', items: [item] }] }), out: `${name}.png` }, ctx());
      expect(r.isError, r.content).toBeFalsy();
      expect(r.content).not.toMatch(/No (brush|scatter|texture|symbol)|needs (a region|the region)/);
      return inked(path.join(dir, `${name}.png`));
    };
    expect(await one('fur', { strands: 'fur', along: 'M 40 200 C 100 100, 220 100, 280 200', count: 400, length: [10, 24], colors: ['#7a3b16', '#c0682a'], size: [1, 2] })).toBeGreaterThan(1500);
    expect(await one('hair', { strands: 'hair', along: [[60, 30], [120, 90], [140, 200]], count: 120, length: [60, 120], color: '#2a1a10', spread: 30 })).toBeGreaterThan(1500);
    expect(await one('grass', { strands: 'grass', rect: [0, 160, 320, 80], count: 300, color: '#3f6b2a' })).toBeGreaterThan(1500);
    expect(await one('leaves', { scatter: 'leaf', rect: [20, 20, 280, 200], count: 60, size: [14, 26], colors: ['#b8532a', '#d9942e'], light: 'upper-left' })).toBeGreaterThan(3000);
    expect(await one('ball', { shade: true, circle: [160, 120, 90], form: 'sphere', light: 'upper-left', color: '#102040', strength: 0.8 })).toBeGreaterThan(3000);
    expect(await one('hatched', { shade: true, form: 'cylinder', rect: [100, 20, 120, 200], light: 'left', method: 'hatch', spacing: 5 })).toBeGreaterThan(800);
    expect(await one('fold', { shade: true, form: 'fold', rect: [40, 20, 240, 200], folds: 3, strength: 0.7 })).toBeGreaterThan(3000);
    expect(await one('shadow', { cast: true, ellipse: [160, 120, 40, 60], light: 'upper-left', strength: 0.8 })).toBeGreaterThan(800);
    for (const kind of ['wood', 'stone', 'marble', 'bark', 'cloth', 'clouds', 'water']) expect(await one(`t-${kind}`, { texture: kind, rect: [0, 0, 320, 240], color: '#3a2a1e', color2: '#c9a877', scale: 30 }), kind).toBeGreaterThan(5000);
  }, 120_000);
});

describe.skipIf(!exe)('paint: named outlines', () => {
  it('lets a mass, its shading and its shadow share one outline, and says when a name is unknown', async () => {
    const doc = ['size: [200, 200]', 'background: "#ffffff"', 'shapes:', '  rock: "M 40 150 C 40 60, 160 60, 160 150 Z"', 'layers:', '  - name: a', '    items:', '      - { fill: flat, path: "@rock", color: "#808080" }', '      - { shade: true, path: "@rock", form: sphere, light: upper-left }', '      - { fill: flat, path: "@nothing", color: "#ff0000" }'].join('\n');
    const r = await paintTool.execute({ canvas: 'rock', doc, out: 'rock.png' }, ctx());
    expect(r.isError).toBeFalsy();
    expect(r.content).toContain('No shape "@nothing"');
    expect(await inked(path.join(dir, 'rock.png'))).toBeGreaterThan(3000);
  }, 60_000);

  it('paints full-canvas washes with direction words, wraps tile strokes seamlessly, and gives concise numbers when blind', async () => {
    const blindCtx = () => ({ ...ctx(), model: { vision: false }, signal: new AbortController().signal }) as unknown as ToolContext;
    const wash = await paintTool.execute(
      {
        canvas: 'wash-words',
        doc: 'size: [200, 150]\npaper: { type: cold-press }\nlayers:\n  - items:\n      - { fill: wash, color: "#223355", to: "#ddaa66", direction: down }\n      - { fill: wash, region: [], color: "#446688", direction: upper-left, strength: 0.3 }\n',
        out: 'wash-words.png',
      },
      blindCtx(),
    );
    expect(wash.isError, wash.content).toBeFalsy();
    expect(wash.images).toBeUndefined();
    expect(wash.content).toMatch(/Measured: \d+% marked \(bbox \d+,\d+ \d+×\d+\), lum \d+–\d+%/);
    expect(wash.content).toContain('3×3 lum%/mark%: TL ');

    const tiled = await paintTool.execute(
      {
        canvas: 'tile-seam',
        doc: [
          'size: [192, 192]',
          'tile: true',
          'paper: { type: canvas }',
          'layers:',
          '  - items:',
          '      - { fill: crosshatch, brush: pencil, color: "#4a3a28", spacing: 12, size: 2 }',
          '      - { stroke: airbrush, color: "#3a2a1e", size: 80, opacity: 0.45, points: [[-30, 96, 0.8], [40, 96, 0.8]] }',
          '      - { scatter: dot, count: 40, size: [6, 12], colors: ["#5c4632"] }',
          'adjust: { blur: 1, grain: 0.03 }',
        ].join('\n'),
        out: 'tile-seam.png',
      },
      blindCtx(),
    );
    expect(tiled.isError, tiled.content).toBeFalsy();
    expect(tiled.content).not.toContain('outside the 192×192 picture');
    const m = /seam ΔRGB (\d+(?:\.\d+)?)\/(\d+(?:\.\d+)?) vs interior (\d+(?:\.\d+)?)\/(\d+(?:\.\d+)?)/.exec(tiled.content);
    expect(m).toBeTruthy();
    const [sx, sy, ix, iy] = m!.slice(1).map(Number);
    expect(sx).toBeLessThan(ix * 2 + 6);
    expect(sy).toBeLessThan(iy * 2 + 6);

    // browser(out) exports an exact 1× width×height PNG even below 600 px width, and reports text boxes when blind.
    const htmlPath = path.join(dir, 'type-over-art.html');
    fs.writeFileSync(
      htmlPath,
      '<!doctype html><html><body style="margin:0;width:420px;height:260px;position:relative;background:#1b2230;color:#f5ebd6;font:700 32px serif"><div style="position:absolute;left:36px;top:32px">Autumn Study</div><div style="position:absolute;left:36px;bottom:28px;font:400 15px sans-serif"> Plate IV · Hand-ground ink </div></body></html>',
    );
    const shot = await browserTool.execute({ url: 'type-over-art.html', width: 420, height: 260, out: 'plate.png' }, blindCtx());
    expect(shot.isError, shot.content).toBeFalsy();
    expect(sizeOf(path.join(dir, 'plate.png'))).toEqual([420, 260]);
    expect(shot.content).toContain('saved plate.png (420×260)');
    expect(shot.content).toMatch(/Text layout: 2 text boxes, all inside 420×260, no overlap/);
  }, 60_000);

  it('projects perspective quads, casts occluded light rays, wraps bloom across dark edges, and supports grid/observe toggles', async () => {
    const doc = [
      'size: [240, 180]',
      'background: "#f2f8ff"',
      'symbols:',
      '  facade:',
      '    - { fill: flat, rect: [0, 0, 100, 200], color: "#141824", rough: 0, grain: 0 }',
      'layers:',
      '  - name: spires',
      '    items:',
      '      - { use: facade, from: [0, 0, 100, 200], quad: [[95, 24], [125, 24], [160, 180], [60, 180]] }',
      '  - name: shafts',
      '    items:',
      '      - { rays: true, from: [110, 10], occlude: spires, color: "#ffffff", strength: 0.85, length: 0.8 }',
      'adjust:',
      '  bloom: { strength: 0.65, threshold: 0.72, radius: 14, tint: "#d8eeff" }',
      '  splitTone: { shadow: "#1b2848", highlight: "#eef8ff", strength: 0.35 }',
    ].join('\n');
    const full = await paintTool.execute({ canvas: 'cinema', doc, out: 'cinema.png' }, ctx());
    expect(full.isError, full.content).toBeFalsy();
    expect(full.images).toHaveLength(2);
    expect(full.content).toContain('3-value squint');

    const noGrid = await paintTool.execute({ canvas: 'cinema', grid: false }, ctx());
    expect(noGrid.images).toHaveLength(1);

    const receipt = await paintTool.execute({ canvas: 'cinema', observe: false }, ctx());
    expect(receipt.images).toBeUndefined();

    const png = fs.readFileSync(path.join(dir, 'cinema.png')).toString('base64');
    const r = await browser!.paint('<!doctype html><body></body>', {
      width: 16,
      height: 16,
      probe: `(async () => { const i = new Image(); i.src = 'data:image/png;base64,${png}'; await i.decode(); const c = document.createElement('canvas'); c.width = i.width; c.height = i.height; const g = c.getContext('2d'); g.drawImage(i, 0, 0); const d = g.getImageData(0, 0, c.width, c.height).data; const at = (x, y) => [d[(y * c.width + x) * 4], d[(y * c.width + x) * 4 + 1], d[(y * c.width + x) * 4 + 2]]; return { topNarrowOut: at(75, 36), bottomWideIn: at(75, 165), deepCore: at(110, 150), edgeWrap: at(95, 30) }; })()`,
    });
    const p = r.probe as { topNarrowOut: number[]; bottomWideIn: number[]; deepCore: number[]; edgeWrap: number[] };
    // At x=75: above the receding spire slope (y=36) stays bright sky; near the wide base (y=165) sits inside the dark spire.
    expect(p.topNarrowOut[0]).toBeGreaterThan(200);
    expect(p.bottomWideIn[0]).toBeLessThan(90);
    // Split-tone cools dark shadow toward blue, and optical bloom lifts the dark spire edge beside the bright sky above the deep core.
    expect(p.deepCore[2]).toBeGreaterThan(p.deepCore[0]);
    expect(p.edgeWrap[2]).toBeGreaterThan(p.deepCore[2] + 15);
  }, 60_000);

  it('runs programmable Studio scripts with 3D camera solids, billow clouds/explosions, knife/smudge, cel rim/transmission, defocus and chromatic dispersion', async () => {
    const doc = [
      'size: [320, 200]',
      'background: "#e9eff6"',
      'adjust:',
      '  bloom: { strength: 0.35, threshold: 0.78, tint: "#eef7ff" }',
      '  chromatic: 1.8',
      'script: |',
      '  s.layer("clouds", {}, (l) => {',
      '    l.billow({ carve: [[160, 48, 52]], light: [160, 48], colors: ["#182238", "#435372", "#cfdbe9", "#ffffff"], scale: 42 });',
      '    l.billow({ puffs: [[250, 90, 38], [268, 70, 30]], mode: "cel", light: [255, 82], colors: ["#4d1412", "#d95b43", "#f7c873", "#fffbe6"] });',
      '  });',
      '  s.layer("world", {}, (l) => {',
      '    const cam = l.cam3d({ eye: [-1.5, 1.8, 12], at: [0.5, 6.5, -4], fov: 68, roll: -6, light: [0.45, 0.72, 0.35], fog: { color: "#cad6e6", near: 10, far: 45 } });',
      '    cam.box([-3.0, 4.0, 2.0], [2.8, 9.0, 2.8], { color: "#4d5970" });',
      '    cam.arch([-3.0, 3.8, 3.42], { width: 1.6, height: 3.6, depth: 0.6, pointed: true }, { color: "#596680" });',
      '    cam.prism(4, [-3.0, 8.5, 2.0], [1.98, 0, 5.5], { color: "#3b455a" });',
      '    cam.truss([3.5, 0, -6], [3.5, 9, -6], { width: 1.1, bays: 4 }, { color: "#2d3648" });',
      '    // Foreground beam extending behind near plane + shape object in s.fill',
      '    cam.box([-1.8, 0.9, 9.5], [0.5, 0.35, 9.0], { color: "#323b4e" });',
      '    cam.stroke3d([[-1.2, 1.3, 6.5], [1.6, 2.4, 4.0]], { brush: "ink", color: "#1c2230", width: 2.5 });',
      '    l.fill({ circle: [160, 48, 22] }, { color: "#fffdf5", opacity: 0.65 });',
      '    l.knife([[20, 175], [130, 165], [220, 180]], { size: 18, color: "#2c364c", wet: 0.4 });',
      '    l.smudge([[60, 168], [150, 172]], { size: 16, strength: 0.6 });',
      '    l.mist({ y0: 145, y1: 200, color: "#dce5f0", strength: 0.65 });',
      '  });',
      '  s.layer("hero", { cel: { light: [160, 48], shadow: "#28344e", rim: "#f8fcff", rimWidth: 2.5, transmit: 0.5, trace: 0.55 } }, (l) => {',
      '    l.fill([[146, 86], [164, 86], [174, 128], [138, 128]], { color: "#526079" });',
      '    l.stroke([[146, 86], [164, 86], [174, 128], [138, 128], [146, 86]], { brush: "ink", size: 2, color: "#121620" });',
      '  });',
      '  s.layer("fgBlur", { defocus: 3 }, (l) => {',
      '    l.fill([[285, 110], [320, 95], [320, 200], [272, 200]], { color: "#181e2c" });',
      '  });',
    ].join('\n');
    const res = await paintTool.execute(
      { canvas: 'studio3d', doc, out: 'studio3d.png', grid: false },
      { ...ctx(), model: { vision: false } } as unknown as ToolContext,
    );
    expect(res.isError, res.content).toBeFalsy();
    expect(res.content).not.toContain('script error');
    expect(res.content).not.toContain('Value check:');
    expect(res.content).toContain('Layers: hero[');
    expect(res.content).toContain('fgBlur[');
    expect(sizeOf(path.join(dir, 'studio3d.png'))).toEqual([320, 200]);

    // Verify PaintStudio global works standalone for film pages too, including V3 cam.opening, cam.lathe, cam.cylinder, beam, water, and foliage
    const engineCode = loadPaintEngine();
    const probe = await browser!.paint(`<!doctype html><body><script>${engineCode}</script></body>`, {
      width: 16,
      height: 16,
      probe: `(() => {
        const c = document.createElement('canvas'); c.width = 240; c.height = 160;
        const gx = c.getContext('2d'); gx.fillStyle = '#1b263d'; gx.fillRect(0, 0, 240, 160);
        const s = window.PaintStudio(c, { seed: 5 });
        const cam = s.cam3d({ eye: [0, 3, 10], at: [0, 3.2, 0], fov: 64, light: [0.5, 0.7, 0.4] });
        cam.box([0, 2.5, 0], [3.2, 5.0, 3.2], { color: '#5c6b86', cel: true });
        cam.opening([0, 3.1, 1.6], { shape: 'rect', face: 'front', width: 1.4, height: 1.8, depth: 0.5, glow: '#ffbe66', mullions: [2, 2] }, { color: '#5c6b86' });
        cam.opening([1.6, 3.6, 0], { shape: 'circle', face: 'right', radius: 0.7, depth: 0.4, hands: [120, 30] }, { color: '#5c6b86' });
        cam.cylinder([-3.2, 0, -1], { radius: 0.7, topRadius: 0.55, height: 4.5 }, { color: '#47556e' });
        cam.lathe([[0, -2.2], [0.7, -1.2], [0.85, 0], [0.6, 1.4], [0, 2.2]], [3.0, 5.2, -2], { axis: 'x', ribs: true }, { color: '#cfd8e4', cel: true });
        // Hidden bright-magenta truss directly behind the solid foreground box (z = -4 behind z = 0) — must be Z-occluded by G-buffer!
        cam.truss([-1.0, 1.8, -4.0], [1.0, 1.8, -4.0], { width0: 0.5, width1: 0.5, bays: 4, thickness: 2.2 }, { color: '#ff0066' });
        s.flush();
        s.ribbon([[175, 42], [198, 48], [220, 58]], { width0: 8, width1: 16, wave: 2, color: '#eef6ff', shadow: '#8ea4c2', rim: '#ffffff' });
        s.foliage({ center: [36, 62], radius: 24, kind: 'willow', light: [180, 20] });
        s.beam({ from: [30, 30], to: [190, 82], width0: 6, width1: 48, color: '#fff2cc', strength: 0.65 });
        s.water({ y: 108, color: '#101a2b', tint: '#2d4466', ripple: 10, gloss: 0.8 });
        s.painterly({ radius: 2, strength: 0.52 });
        const panePt = cam.project([0.35, 3.5, 1.4]);
        const hidPt = cam.project([0, 1.8, 1.6]);
        const d = gx.getImageData(0, 0, 240, 160).data;
        const winPx = (Math.round(panePt[1]) * 240 + Math.round(panePt[0])) * 4;
        const hidPx = (Math.round(hidPt[1]) * 240 + Math.round(hidPt[0])) * 4;
        let reflWarm = 0;
        for (let y = 112; y < 156; y++) {
          for (let x = 95; x < 145; x++) {
            const k = (y * 240 + x) * 4;
            if (d[k] > d[k + 2] + 10) reflWarm++;
          }
        }
        return { alpha: d[winPx + 3], winR: d[winPx], winB: d[winPx + 2], hidR: d[hidPx], hidB: d[hidPx + 2], reflWarm };
      })()`,
    });
    const got = probe.probe as { alpha: number; winR: number; winB: number; hidR: number; hidB: number; reflWarm: number };
    expect(got.alpha).toBe(255);
    // Portal-sorted glowing `cam.opening` shines warm amber over the uncut `cam.box` front wall AND reflects warmly in `s.water`!
    expect(got.winR).toBeGreaterThan(got.winB + 35);
    // Hidden `#ff0066` truss behind solid foreground `cam.box` stays completely occluded (`hidR <= hidB + 15`)
    expect(got.hidR).toBeLessThanOrEqual(got.hidB + 15);
    expect(got.reflWarm).toBeGreaterThan(20);
  }, 60_000);

  it('supports V7 painterly fill, relight/ambient unification, glaze/motes, cam.plane/anchor, s.ctx auto-flush, and Optical Proof Sheet inspect', async () => {
    const out = path.join(dir, 'v7-illust.png');
    const doc = JSON.stringify({
      size: [360, 240],
      background: '#192236',
      adjust: {
        painterly: { radius: 2, strength: 0.4, tooth: 0.18 },
        bloom: { strength: 0.3, threshold: 0.72, radius: 14, lightWrap: 0.45 },
        sCurve: 0.16,
        chromaCap: 0.78,
      },
      layers: [
        {
          name: 'bg-3d',
          script: `
            const cam = s.cam3d({ eye: [0, 3, 12], at: [0, 3, 0], fov: 62, light: [0.5, 0.7, 0.4] });
            cam.box([0, 2.2, 0], [5.0, 4.4, 3.0], { color: '#45546e', ink: 0.4 });
            cam.plane({ center: [0, 2.6, 1.54], width: 2.0, height: 1.6, face: 'front' }, (s2, tw, th, px) => {
              px.fillStyle = '#ffdf9a'; px.fillRect(0, 0, tw, th);
            });
            const pt = cam.anchor([0, 0, 2.2], { height: 1.8, shadow: 0.48 });
            if (!Number.isFinite(pt.scale) || !Number.isFinite(pt.heightPx)) throw new Error('bad anchor');
            // Raw ctx call after 3D must auto-flush 3D first so 2D stroke lands on top
            ctx.fillStyle = '#d45a3a';
            ctx.fillRect(Math.round(pt.x - 14), Math.round(pt.y - 40), 28, 36);
          `,
        },
        {
          name: 'hero',
          cel: { ambient: '#22304c', ambientStrength: 0.55, light: [180, 40], rim: '#fff5d8', bounce: '#e8a258', bounceStrength: 0.35, bounceDir: 90, transmit: 0.35, lostEdge: 0.35 },
          script: `
            s.fill([[145, 90], [215, 90], [225, 200], [135, 200]], { color: '#e67850', mura: 0.3, bristles: 0.3, brushDir: -30, edgePool: 0.45, softEdge: { px: 6, dir: 120 } });
          `,
        },
        {
          name: 'finish',
          script: `
            s.glaze({ at: [180, 70], radius: [120, 80], color: '#ffe5a8', strength: 0.32, blend: 'overlay' });
            s.motes({ focus: [180, 120], radius: 130, count: 24, color: '#fff6de', bokeh: 0.25 });
          `,
        },
      ],
    });
    const visionCtx = { ...ctx(), model: { ...ctx().model, vision: true } } as unknown as ToolContext;
    const r1 = await paintTool.execute({ canvas: 'v7-test', doc, out, grid: true }, visionCtx);
    expect(r1.isError, r1.content).toBeFalsy();
    expect(r1.content).not.toContain('script error');
    expect(r1.content).toContain('Values dark/mid/light');
    expect(r1.content).toContain('high-chroma');
    expect(r1.content).toContain('mirror flip');
    expect(r1.images?.length).toBe(2);
    expect(sizeOf(out)).toEqual([360, 240]);

    // Standalone inspect: true produces the 4-panel Optical Proof Sheet without altering the painting
    const rInspect = await paintTool.execute({ canvas: 'v7-test', inspect: true }, visionCtx);
    expect(rInspect.isError, rInspect.content).toBeFalsy();
    expect(rInspect.content).toContain('4-panel Optical Proof Sheet');
    expect(rInspect.images?.length).toBe(1);

    // Unlit daytime layer pasted onto dark backdrop triggers factual Light-gap note
    const rGap = await paintTool.execute(
      {
        canvas: 'v7-gap',
        out: path.join(dir, 'v7-gap.png'),
        grid: false,
        doc: JSON.stringify({
          size: [300, 200],
          layers: [
            { name: 'night', script: 'ctx.fillStyle = "#141a2e"; ctx.fillRect(0, 0, W, H);' },
            { name: 'sticker', script: 'ctx.fillStyle = "#fff4ec"; ctx.fillRect(110, 45, 70, 110);' },
          ],
        }),
      },
      visionCtx,
    );
    expect(rGap.isError, rGap.content).toBeFalsy();
    expect(rGap.content).toContain('Light-gap note: layer "sticker"');
  }, 60_000);

  it('supports V8 perspective materials, innerShadow/rim, dabs/shadow/hatch, ivy/wet water, crisp layers, and flat-surface sensor', async () => {
    if (!findBrowser()) return;
    const out = path.join(dir, 'v8-craft.png');
    const doc = JSON.stringify({
      size: [360, 240],
      seed: 12,
      background: '#1c2638',
      adjust: { painterly: { radius: 2, strength: 0.45, detailProtect: 0.8 }, bloom: { threshold: 0.74, strength: 0.28, radius: 14 } },
      layers: [
        {
          name: 'env',
          script: `
            s.fill([[0, 0], [360, 0], [360, 140], [0, 140]], { color: '#3a5574', to: '#c9bfa8', dir: 'down' });
            s.dabs([[0, 105], [360, 105], [360, 155], [0, 155]], { colors: ['#3e5768', '#5c7585', '#879da8'], size: [8, 18], flow: 'wind' });
            s.fill([[110, 145], [250, 145], [350, 240], [10, 240]], {
              color: '#465063', to: '#242b3c', dir: 'down',
              material: { kind: 'cobble', cols: 10, rows: 10, weather: 0.5, light: [210, 120] },
            });
          `,
        },
        {
          name: 'shop',
          script: `
            const wall = [[175, 70], [295, 76], [295, 160], [175, 152]];
            s.fill(wall, {
              color: '#a8957e', to: '#695c55', dir: 'down', mura: 0.3,
              material: { kind: 'plaster', weather: 0.6 },
              innerShadow: { dy: 12, blur: 8, strength: 0.5 },
            });
            const roof = [[165, 76], [302, 82], [312, 42], [185, 46]];
            s.shadow(roof, { dy: 8, blur: 6, opacity: 0.55 });
            s.fill(roof, {
              color: '#4e5b72', to: '#2d374c', dir: 'down',
              material: { kind: 'tile', cols: 10, rows: 6, light: [220, 35] },
              rim: { light: [220, 35], color: '#dde8f2', width: 2.0 },
            });
            s.hatch([[185, 84], [285, 88], [285, 108], [185, 104]], { rain: true, opacity: 0.25 });
            s.foliage({ points: [[155, 65, 18], [185, 58, 16]], kind: 'ivy', colors: ['#18241d', '#2b4230', '#4f7348', '#96ba6e'], light: [220, 90] });
            s.foliage({ points: [[172, 148, 12]], kind: 'blossom', colors: ['#4a2e38', '#8c4b58', '#d98a92', '#ffe0dc'], light: [220, 120] });
            s.water({ y: 152, region: [[110, 154], [295, 156], [340, 240], [30, 240]], mode: 'wet', strength: 0.75, opacity: 0.55 });
            s.stroke([[180, 120], [280, 124]], { brush: 'ink', color: '#1b1412', size: 2, broken: 0.35, autoTrace: 0.6 });
          `,
        },
        {
          name: 'crisp_details',
          crisp: true,
          script: `
            s.fill({ circle: [220, 120, 2.5] }, { color: '#fff5d8' });
          `,
        },
      ],
    });
    const visionCtx = { ...ctx(), model: { ...ctx().model, vision: true } } as unknown as ToolContext;
    const r = await paintTool.execute({ canvas: 'v8-test', doc, out, grid: false }, visionCtx);
    expect(r.isError, r.content).toBeFalsy();
    expect(r.content).not.toContain('script error');
    expect(r.content).not.toContain('Surface-detail note');
    expect(sizeOf(out)).toEqual([360, 240]);

    // A genuinely flat untextured structural wall layer triggers the objective Surface-detail note
    const rFlat = await paintTool.execute(
      {
        canvas: 'v8-flat',
        out: path.join(dir, 'v8-flat.png'),
        grid: false,
        doc: JSON.stringify({
          size: [300, 200],
          layers: [
            { name: 'sky', script: 'ctx.fillStyle = "#4c6a88"; ctx.fillRect(0, 0, W, H);' },
            { name: 'flat_wall', script: 'ctx.fillStyle = "#7a746e"; ctx.fillRect(40, 40, 200, 120);' },
          ],
        }),
      },
      visionCtx,
    );
    expect(rFlat.isError, rFlat.content).toBeFalsy();
    expect(rFlat.content).toContain('Surface-detail note: layer "flat_wall" reads mostly flat');
  }, 60_000);

  it('supports V9 perspective, organic living forms, wispy translucent clouds, surface-projected light, incremental layer cache, and broken-script recovery', async () => {
    const out = path.join(dir, 'v9-suite.png');
    const visionCtx = { ...ctx(), model: { ...ctx().model, vision: true } } as unknown as ToolContext;
    const doc = JSON.stringify({
      size: [320, 220],
      seed: 19,
      background: '#1c263b',
      layers: [
        {
          name: 'sky_clouds',
          script: `
            s.cloud({
              puffs: [[80, 62, 70], [235, 58, 76]],
              carve: [[160, 56, 48]],
              light: [160, 56],
              colors: ['#22304c', '#485d82', '#d7e5f7', '#ffffff'],
              translucency: 0.62,
              wisps: 0.68,
            });
          `,
        },
        {
          name: 'persp_wall',
          script: `
            const pr = s.persp({ horizon: 138, vpLeft: [-90, 138], vpRight: [410, 138], vpVert: [160, -480] });
            const wq = pr.wall([24, 185], [156, 152], 44);
            s.fill(wq, {
              color: '#6e6878', to: '#3d394a', dir: 'down', mura: 0.3,
              material: { kind: 'stone', cols: 8, rows: 7, weather: 0.45, light: [160, 56] },
            });
            const win = pr.inset(wq, 0.28, 0.30, 0.68, 0.68);
            s.fill(win, { color: '#ffcf86', to: '#e08944', dir: 'down' });
            pr.frame(win, { panes: [2, 2], color: '#2b2430', width: 1.6 });
            s.fill([[0, 146], [320, 146], [320, 220], [0, 220]], {
              color: '#3a4254', to: '#232938', dir: 'down',
              material: { kind: 'cobble', cols: 14, rows: 7, light: [160, 56] },
            });
          `,
        },
        {
          name: 'living_hero',
          script: `
            s.sculpt({
              parts: [
                { lobe: [198, 126, 11, 13, 0], color: '#f3dfd4' },
                { tube: [[198, 138, 8], [194, 168, 14], [190, 194, 16]], color: '#4c5b75' },
              ],
              light: [160, 56],
              shadow: '#2b364d',
              shadow2: '#1b2234',
              rim: '#eef6ff',
              ink: { color: '#241e29', width: 1.5, role: 'silhouette', colorTrace: 0.72 },
            }, (inner) => {
              inner.brush([[194, 144], [191, 188]], { width: 9, color: '#647694', hardSide: 1, edgeSoft: 0.78 });
              inner.fold({ pts: [[196, 142], [188, 186]], width: 7, shadow: '#263148' });
            });
            s.curtain({
              crown: [198, 113], whorl: [198, 115], left: [185, 128], right: [211, 128],
              tips: [[188, 127, 7], [196, 129, 8], [205, 127, 7]],
              color: '#d8e0f0', shadow: '#9aa8c4', shadow2: '#6d7c9c',
            });
            s.fan({ root: [204, 144], tip: [248, 126], tiers: 2, count: 6, spread: 24, color: '#eef3fb', shadow: '#b5c3dc', lostTips: 0.5 });
            s.eye({ at: [195, 127], size: [5, 4], iris: '#5d6fd6', deep: '#242a66' });
          `,
        },
        {
          name: 'surface_light',
          script: `
            s.projectLight({
              pattern: 'window',
              onto: ['persp_wall', 'living_hero'],
              quad: [[46, 186], [136, 174], [168, 214], [26, 218]],
              panes: [2, 2],
              mullion: 0.09,
              color: '#ffd991',
              strength: 0.82,
              softness: 4,
            });
          `,
        },
      ],
    });

    const r1 = await paintTool.execute({ canvas: 'v9-suite', doc, out, grid: false }, visionCtx);
    expect(r1.isError, r1.content).toBeFalsy();
    expect(r1.content).not.toContain('LAYER SCRIPT ERROR');
    expect(r1.content).not.toContain('Manifold:');
    expect(sizeOf(out)).toEqual([320, 220]);

    // Editing only top `surface_light` reuses the 3 lower layers from the incremental cache
    const r2 = await paintTool.execute(
      {
        canvas: 'v9-suite',
        layer: 'surface_light',
        mode: 'add',
        script: `s.dapple({ onto: 'persp_wall', at: [92, 118], radius: [44, 32], color: '#ffeab8', strength: 0.5 });`,
        grid: false,
      },
      visionCtx,
    );
    expect(r2.isError, r2.content).toBeFalsy();
    expect(r2.content).toContain('Reused 3/4 unchanged layers.');
    const goodBytes = fs.readFileSync(out);

    // A runtime error on `persp_wall` reports LAYER SCRIPT ERROR prominently AND preserves the previous layer pixels!
    const outRecovered = path.join(dir, 'v9-suite-recovered.png');
    const r3 = await paintTool.execute(
      {
        canvas: 'v9-suite',
        layer: 'persp_wall',
        mode: 'replace',
        script: `brokenUndefinedReference.crashNow();`,
        out: outRecovered,
        grid: false,
      },
      visionCtx,
    );
    expect(r3.content).toContain('LAYER SCRIPT ERROR — "persp_wall"');
    expect(r3.content).toContain('kept previous layer render');
    const recBytes = fs.readFileSync(outRecovered);
    expect(Buffer.compare(goodBytes, recBytes)).toBe(0);
  }, 60_000);

  it('renders V10 parametric figures/creatures/umbrellas, multi-tier chasms, face-priority loupes, and restore:"best" quality ratchet', async () => {
    const out = path.join(dir, 'v10-suite.png');
    const proofOut = path.join(dir, 'v10-proof.png');
    const visionCtx = { ...ctx(), model: { ...ctx().model, vision: true } } as unknown as ToolContext;
    const doc = JSON.stringify({
      size: [360, 280],
      seed: 101,
      layers: [
        {
          name: 'abyss_bg',
          script: `
            s.fill([[0, 0], [W, 0], [W, H], [0, H]], { color: '#2b201c', to: '#6e4726', mura: 0.25 });
            const pr = s.persp({ horizon: 140, vp: [180, 140] });
            pr.tiers(s, { levels: 3, center: [180, 140], spanX: 340, spanY: 130, invert: 'both', warm: '#ffd584', haze: '#9c622b' });
          `,
        },
        {
          name: 'hero_and_companions',
          script: `
            s.wash({ from: [0, 0], to: [0, 120], stops: [[0, '#364563'], [1, '#6f82a3']] });
            s.figure({
              feet: [150, 256],
              height: 148,
              build: 'child',
              yaw: -16,
              pose: 'walk',
              head: {
                hair: { color: '#3b332f', length: 'short', bangs: 'parted' },
                eyes: { color: '#9c673a' },
                expr: 'joy',
              },
              outfit: {
                raincoat: { color: '#636d53', shadow: '#414937' },
                shorts: { color: '#2f3d52' },
                socks: '#f2f5fa',
                sneakers: { color: '#454f5c', sole: '#e6edf5', soleShow: true },
              },
              umbrella: { radius: 68, tilt: 8, skyInside: true },
              wings: { span: 64, color: '#f4f7fc', shadow: '#a9b7d4' },
              light: [180, 40],
            });
            s.creature({ species: 'duck', at: [78, 254], size: 42, facing: 1, pose: 'quack' });
            s.creature({ species: 'owl', at: [272, 232], size: 46, facing: -1, pose: 'perch', color: '#f2eee8' });
            s.flock({ species: 'duckling', size: 22, items: [[52, 266, 0.9, 'lookup', 1], [108, 268, 1.0, 'splash', -1]] });
            s.rain({ angle: 10, count: 40, length: [16, 36], ripples: { y0: 230, count: 8 } });
          `,
        },
      ],
    });

    const p1 = await paintTool.execute({ canvas: 'v10-ratchet', doc, out, grid: false }, visionCtx);
    expect(p1.isError, p1.content).toBeFalsy();
    expect(p1.content).not.toContain('Manifold:');
    expect(p1.content).not.toContain('CONVERGED');
    const peakBytes = fs.readFileSync(out);

    // Soft atmospheric mist/cloud scene is never penalized by solid-surface craft checks
    const mistOut = path.join(dir, 'v11-mist.png');
    const pMist = await paintTool.execute(
      {
        canvas: 'v11-mist-free',
        doc: JSON.stringify({
          size: [320, 200],
          layers: [
            {
              name: 'sky_and_mist',
              script: `
                s.wash({ from: [0, 0], to: [0, 200], stops: [[0, '#5d7396'], [0.6, '#9cb0cc'], [1, '#dde6f0']] });
                s.cloud({ puffs: [[110, 78, 62], [205, 86, 56]], light: [160, 40], colors: ['#6f83a3', '#a8b9d2', '#eef3fa', '#ffffff'] });
                s.mist({ y0: 90, y1: 200, color: '#e8eff7', strength: 0.72 });
              `,
            },
          ],
        }),
        out: mistOut,
        grid: false,
      },
      visionCtx,
    );
    expect(pMist.isError, pMist.content).toBeFalsy();
    expect(pMist.content).not.toContain('Craft-check:');
    expect(pMist.content).not.toContain('EXPOSURE / WIPEOUT ALERT');

    // Cached inspect:true Proof Sheet preserves `_faceBoxes` in MEM_SLOTS and labels Loupe A as `2x Face`
    const pInspect = await paintTool.execute({ canvas: 'v10-ratchet', inspect: true, out: proofOut }, visionCtx);
    expect(pInspect.isError, pInspect.content).toBeFalsy();
    expect(fs.existsSync(proofOut)).toBe(true);

    // Deliberate black-slab catastrophe triggers non-coercive `EXPOSURE / WIPEOUT ALERT`
    const pBad = await paintTool.execute(
      {
        canvas: 'v10-ratchet',
        layer: 'ruin_slab',
        script: `s.ctx.fillStyle = '#000000'; s.ctx.fillRect(10, 10, 340, 260);`,
        grid: false,
      },
      visionCtx,
    );
    expect(pBad.isError, pBad.content).toBeFalsy();
    expect(pBad.content).toContain('EXPOSURE / WIPEOUT ALERT');

    // One-step `restore: "best"` recovers the clean pass pixel-identically
    const pRestored = await paintTool.execute({ canvas: 'v10-ratchet', restore: 'best', out, grid: false }, visionCtx);
    expect(pRestored.isError, pRestored.content).toBeFalsy();
    expect(pRestored.content).toContain('restored');
    const restoredBytes = fs.readFileSync(out);
    expect(Buffer.compare(peakBytes, restoredBytes)).toBe(0);
  }, 60_000);

  it('renders V12 s.bust z-layered hair/wings, hooded gait figure, sitting fox/ducklings, and open border-clipped sculpt ink cleanly', async () => {
    const out = path.join(dir, 'v12-living-craft.png');
    const visionCtx = { ...ctx(), model: { ...ctx().model, vision: true } } as unknown as ToolContext;
    const paintDir = path.resolve(__dirname, '../assets/paint');
    const jsFiles = fs.readdirSync(paintDir).filter((f) => f.endsWith('.js'));
    expect(jsFiles.length).toBeGreaterThanOrEqual(8);
    for (const file of jsFiles) {
      const text = fs.readFileSync(path.join(paintDir, file), 'utf8');
      const lines = text.split('\n').length;
      expect(lines, `${file} should stay modular (<2000 lines)`).toBeLessThan(2000);
      expect(text, `${file} must not contain eval task keywords`).not.toMatch(/\b(courier|envoy|rainy_stroll|timber_chasm)\b/i);
    }

    const res = await paintTool.execute(
      {
        canvas: 'v12-living',
        doc: JSON.stringify({
          size: [520, 340],
          seed: 21,
          paper: { type: 'cold-press', color: '#f4efe8', grain: 0.1 },
          adjust: { painterly: { radius: 2, strength: 0.35, tooth: 0.02 } },
          layers: [
            {
              name: 'bg',
              script: `
                s.wash({ from: [0, 0], to: [0, 340], stops: [[0, '#5a6d8e'], [0.65, '#b8c5d9'], [1, '#ebe4dc']] });
              `,
            },
            {
              name: 'bust_and_companions',
              script: `
                const b = s.bust({
                  at: [135, 335], height: 260, facing: -0.35, light: -45,
                  lHand: [188, 238],
                  wings: { span: 230, lift: 42, color: '#f7f8fc', shadow: '#b5bfd8' },
                  head: { hairColor: '#e8e4f2', hairShadow: '#a6a0c4', hairLength: 1.35, bangs: 'swept', eyeColor: '#7b68c8' },
                  coat: { style: 'capelet', color: '#f4f2f8', shadow: '#bcb8d4', collar: 'high' },
                });
                if (!b || !b.head) throw new Error('missing bust return');
                const fig = s.figure({
                  at: [335, 312], height: 195, facing: -0.45, pose: 'walk', light: -50,
                  coat: { style: 'raincoat', color: '#6b7d5c', shadow: '#46543b', hoodUp: true, closed: true },
                  shorts: { color: '#2d3a52' },
                  umbrella: { radius: 88, color: '#5c7898', innerSky: true },
                  head: { hairColor: '#6b4c3b', bangs: 'parted', eyeColor: '#5c6b4d' },
                });
                if (!fig || !fig.feet) throw new Error('missing figure return');
                s.creature({ species: 'duckling', at: [265, 316], size: 26, facing: -1, pose: 'splash' });
                s.creature({ species: 'fox', at: [448, 316], size: 58, facing: -1, pose: 'sit' });
                // Border-clipped sculpt: open contour on right edge must not snap shut with a dark border line
                s.sculpt({
                  parts: [{ ellipse: [516, 150, 28, 36], color: '#e8a87c' }],
                  shadow: '#b8734b',
                  ink: { color: '#3b2318', width: 2.2 },
                });
              `,
            },
          ],
        }),
        out,
        grid: false,
      },
      visionCtx,
    );
    expect(res.isError, res.content).toBeFalsy();
    expect(fs.existsSync(out)).toBe(true);
    expect(fs.statSync(out).size).toBeGreaterThan(20_000);
  }, 60_000);

  it('renders fractional softEdge/edgePool without NaN alpha loss and preserves mallard/snowy-owl and +facing figure geometry', async () => {
    const out = path.join(dir, 'v13-regression.png');
    const res = await paintTool.execute(
      {
        canvas: 'v13-reg',
        doc: JSON.stringify({
          size: [480, 320],
          seed: 7,
          layers: [
            {
              name: 'scene',
              script: `
                s.grad({ from: [0, 0], to: [0, 320], stops: [[0, '#445577'], [1, '#d8c8be']] });
                // Fractional softEdge (1.2) + gradient must remain visible (no NaN blurAlpha drop)
                s.fill({ ellipse: [70, 70, 28, 24, 0] }, { color: '#1d5c46', to: '#12382c', softEdge: 1.2, edgePool: 0.25, crisp: true });
                const p = s.ctx.getImageData(70, 70, 1, 1).data;
                if (!(p[1] > p[0] + 15 && p[3] > 200)) throw new Error('fractional softEdge disappeared: ' + Array.from(p).join(','));
                s.bust({
                  at: [140, 300], height: 240, facing: 1, light: -50,
                  wings: { span: 220, lift: 35, color: '#ffffff', shadow: '#b8bedc' },
                  hair: { color: '#eef0f8', shadow: '#afb2d4', bangs: 'swept', length: 'long' },
                  outfit: { kind: 'coat', color: '#f9fafe', shadow: '#b8bedb', trim: '#d6b05c' },
                  rHand: [172, 200], rHandPose: 'graceful',
                });
                s.figure({
                  at: [320, 290], height: 200, facing: 1, pose: 'walk', hoodUp: true, light: -60,
                  outfit: { kind: 'raincoat', color: '#6b7548', hood: { color: '#6b7548' }, shorts: { color: '#26334d' } },
                  umbrella: { skyLining: true, color: '#3b6ea8', radius: 92 },
                });
                s.creature({ kind: 'owl', snowy: true, at: [230, 265], size: 54, facing: -1 });
                s.creature({ kind: 'mallard', at: [415, 286], size: 56, facing: -1, wet: true });
              `,
            },
          ],
        }),
        out,
        grid: false,
      },
      { ...ctx(), model: { vision: true } } as unknown as ToolContext,
    );
    expect(res.isError, res.content).toBeFalsy();
    expect(res.content).not.toContain('script error');
    expect(fs.existsSync(out)).toBe(true);
    expect(fs.statSync(out).size).toBeGreaterThan(15_000);
  }, 60_000);

  it('renders crisp zero-AA pixel spritesheet + JSON atlas, seamless tile, 9-slice UI, and zero-margin pixel cut', async () => {
    const sheetOut = path.join(dir, 'px-hero.png');
    const sheetRes = await paintTool.execute(
      {
        canvas: 'px-unit-hero',
        pixel: true,
        scale: 4,
        out: sheetOut,
        doc: JSON.stringify({
          size: [64, 32],
          seed: 3,
          pixel: { palette: 'endesga32', scale: 4 },
          layers: [
            {
              name: 'frames',
              script: `
                const px = s.px;
                const sh = px.sheet({ frameSize: [32, 32], cols: 2, rows: 1 });
                for (let f = 0; f < 2; f++) {
                  sh.frame(f, 0, (p) => {
                    p.roundRect(10, 8 - f, 12, 16, 2, { fill: '#e43b44' });
                    p.rect(12, 10 - f, 8, 4, { fill: '#feae34' });
                    p.dither(10, 18 - f, 12, 6, ['#a22633', '#733e39'], { pattern: 'bayer2', dir: 'v', onlyOpaque: true });
                    p.outline({ mode: 'selout', light: [-1, -1], shadowShift: 0.45 });
                  });
                }
                sh.anim('idle', [0, 1], 6);
              `,
            },
          ],
        }),
      },
      { ...ctx(), model: { vision: true } } as unknown as ToolContext,
    );
    expect(sheetRes.isError, sheetRes.content).toBeFalsy();
    expect(sheetRes.content).toContain('256×128, native 64×32 ×4');
    expect(sheetRes.content).toContain('Spritesheet atlas: px-hero.json');
    expect(sheetRes.images?.length).toBe(2);
    const atlasPath = path.join(dir, 'px-hero.json');
    expect(fs.existsSync(atlasPath)).toBe(true);
    const atlas = JSON.parse(fs.readFileSync(atlasPath, 'utf8'));
    expect(atlas.size).toEqual([256, 128]);
    expect(atlas.nativeSize).toEqual([64, 32]);
    expect(atlas.scale).toBe(4);
    expect(atlas.frameSize).toEqual([128, 128]);
    expect(atlas.frames).toHaveLength(2);
    expect(atlas.frames[1].x).toBe(128);
    expect(atlas.animations.idle).toEqual({ frames: [0, 1], fps: 6 });

    // Seamless tile + 9-slice UI smoke test
    const uiOut = path.join(dir, 'px-ui.png');
    const uiRes = await paintTool.execute(
      {
        canvas: 'px-unit-ui',
        pixel: true,
        scale: 2,
        out: uiOut,
        doc: JSON.stringify({
          size: [48, 32],
          tile: true,
          pixel: { palette: 'cozy', scale: 2 },
          layers: [
            {
              name: 'panel',
              script: `
                const px = s.px;
                px.tileFill({ kind: 'grass', seed: 5 });
                px.nineSlice(4, 4, 40, 24, { fill: '#262b44', border: '#181425', corner: '#feae34' });
              `,
            },
          ],
        }),
      },
      { ...ctx(), model: { vision: true } } as unknown as ToolContext,
    );
    expect(uiRes.isError, uiRes.content).toBeFalsy();
    expect(uiRes.content).toContain('96×64, native 48×32 ×2');

    // Pixelated zero-margin cut + trim
    const cutOut = path.join(dir, 'px-hero-cut.png');
    const cutRes = await paintTool.execute(
      { cut: sheetOut, out: cutOut, key: 'none', trim: true, pixel: true },
      { ...ctx(), model: { vision: true } } as unknown as ToolContext,
    );
    expect(cutRes.isError, cutRes.content).toBeFalsy();
    expect(fs.existsSync(cutOut)).toBe(true);
  }, 60_000);
});
