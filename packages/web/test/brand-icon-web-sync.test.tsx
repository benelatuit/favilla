import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32, inflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import * as brand from '@favilla/core/brand/mark';
import { renderBrandIconPng } from '../../core/scripts/sync-brand-icons.mjs';
import * as intro from '../src/components/LaunchIntro';
import { webBrandIcons } from '../scripts/sync-web-icons.mjs';

const web = fileURLToPath(new URL('../', import.meta.url));
const read = (name: string) => fs.readFileSync(path.join(web, name));
const manifest = JSON.parse(read('public/manifest.webmanifest').toString('utf8')) as { icons: { src: string; sizes: string; type: string; purpose?: string }[] };

/** A PNG's size and its RGBA pixels, read from its own chunks (the generator writes unfiltered rows). */
function decodePng(png: Buffer) {
  expect(png.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
  const chunks = new Map<string, Buffer>();
  for (let i = 8; i < png.length; ) {
    const end = i + 8 + png.readUInt32BE(i);
    expect(png.readUInt32BE(end)).toBe(crc32(png.subarray(i + 4, end)));
    chunks.set(png.toString('ascii', i + 4, i + 8), png.subarray(i + 8, end));
    i = end + 4;
  }
  const header = chunks.get('IHDR')!;
  const width = header.readUInt32BE(0);
  const height = header.readUInt32BE(4);
  expect([...header.subarray(8)]).toEqual([8, 6, 0, 0, 0]); // 8-bit RGBA, not interlaced
  const raw = inflateSync(chunks.get('IDAT')!);
  const stride = width * 4 + 1;
  expect(raw.length).toBe(stride * height);
  const at = (x: number, y: number) => {
    expect(raw[y * stride]).toBe(0);
    const i = y * stride + 1 + x * 4;
    return { r: raw[i], g: raw[i + 1], b: raw[i + 2], a: raw[i + 3] };
  };
  return { width, height, at };
}

describe('the page’s brand mark and icons, from @favilla/core/brand/mark', () => {
  it('LaunchIntro passes on the brand’s own grid and cells, not a copy', () => {
    expect(intro.PRISM_ROWS).toBe(brand.PRISM_ROWS);
    expect(intro.PRISM_CELLS).toBe(brand.PRISM_CELLS);
    expect(intro.PRISM_TONES).toBe(brand.PRISM_TONES);
    expect(intro.PRISM_TONE_PATHS).toBe(brand.PRISM_TONE_PATHS);
    expect(intro.IGNITE).toBe(brand.IGNITE);
    expect(intro.PRISM_GRID).toBe(brand.PRISM_GRID);
    const source = read('src/components/LaunchIntro.tsx').toString('utf8');
    expect(source).not.toMatch(/'[.+o#]{17}'/);
    expect(source).not.toMatch(/\bclassifyCell\b|const PRISM_(?:ROWS|CELLS|TONES|TONE_PATHS)\b|const IGNITE\b/);
  });

  it('public/icon.svg is the brand’s adaptive favicon, byte for byte, with no tile behind it', () => {
    const svg = read('public/icon.svg');
    expect(svg.equals(Buffer.from(brand.renderAdaptiveFaviconSvg()))).toBe(true);
    const text = svg.toString('utf8');
    expect(text).not.toMatch(/<rect\b|<image\b/);
    expect(text).not.toMatch(/\r/);
    expect(text).toContain('viewBox="0 0 17 17"');
    expect(text).toContain('fill: #1d1c1a');
    expect(text).toMatch(/@media \(prefers-color-scheme: dark\) \{ path \{ fill: #eceae4 \} \}/);
    // Only the mark's three tone paths, each the brand's path for its tone.
    const drawn = [...text.matchAll(/<path opacity="([\d.]+)" d="([^"]+)"\/>/g)].map((m) => [Number(m[1]), m[2]]);
    expect(drawn).toEqual(brand.PRISM_TONES.map(({ tone, opacity }) => [opacity, brand.PRISM_TONE_PATHS[tone]]));
  });

  it('public/icon.png and icon-small.png are the desktop icon’s generator at 256 and 64, byte for byte', () => {
    for (const [name, size] of [['public/icon.png', 256], ['public/icon-small.png', 64]] as const) {
      const png = read(name);
      expect(png.equals(renderBrandIconPng(size)), name).toBe(true);
      const { width, height, at } = decodePng(png);
      expect([width, height], name).toEqual([size, size]);
      // Transparent corners and an empty heart: no tile, no dark rounded square, nothing inverted.
      for (const [x, y] of [[0, 0], [size - 1, 0], [0, size - 1], [size - 1, size - 1]]) expect(at(x, y).a, `${name} ${x},${y}`).toBe(0);
      const cell = (c: number) => Math.floor(size * (0.03 + (0.94 * (c + 0.5)) / 17));
      expect(at(cell(8), cell(8)).a, `${name} heart`).toBe(0);
      expect(at(cell(8), cell(6)).a, `${name} core`).toBe(255);
      // Every pixel is a neutral grey; the lit ones are lighter than mid-grey so the mark reads on a dark or light bar.
      const off: string[] = [];
      for (let y = 0; y < size; y++)
        for (let x = 0; x < size; x++) {
          const p = at(x, y);
          if (p.r !== p.g || p.g !== p.b || (p.a && p.r < 104)) off.push(`${x},${y}`);
        }
      expect(off, name).toEqual([]);
    }
  });

  it('the sync script writes nothing new: the icons in public are already its output', () => {
    for (const [name, bytes] of webBrandIcons()) expect(read(name).equals(bytes), name).toBe(true);
    execFileSync(process.execPath, ['scripts/sync-web-icons.mjs', '--check'], { cwd: web, stdio: 'pipe' });
  });

  it('the manifest lists the SVG and the two PNGs at the sizes they are', () => {
    expect(manifest.icons).toEqual([
      { src: '/icon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any' },
      { src: '/icon-small.png', sizes: '64x64', type: 'image/png', purpose: 'any' },
      { src: '/icon.png', sizes: '256x256', type: 'image/png', purpose: 'any' },
    ]);
    for (const icon of manifest.icons) {
      const file = read(path.join('public', icon.src));
      if (icon.type !== 'image/png') continue;
      const { width, height } = decodePng(file);
      expect(icon.sizes, icon.src).toBe(`${width}x${height}`);
    }
  });

  it('index.html offers the SVG first, then the 64 and 256 PNGs, then the touch icon', () => {
    const html = read('index.html').toString('utf8');
    const links = [...html.matchAll(/<link rel="(icon|apple-touch-icon)"([^>]*)\/>/g)].map((m) => `${m[1]}${m[2]}`.replace(/\s+/g, ' ').trim());
    expect(links).toEqual([
      'icon type="image/svg+xml" href="/icon.svg"',
      'icon type="image/png" sizes="64x64" href="/icon-small.png"',
      'icon type="image/png" sizes="256x256" href="/icon.png"',
      'apple-touch-icon href="/icon.png"',
    ]);
  });
});
