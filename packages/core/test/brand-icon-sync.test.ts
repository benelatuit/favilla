import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { crc32, inflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { deriveCliStarGrid, IGNITE, PRISM_CELLS, PRISM_GRID, PRISM_ROWS, PRISM_TONES, renderAdaptiveFaviconSvg } from '../src/brand/mark';

const root = path.resolve(import.meta.dirname, '../../..');
const asset = (name: string) => readFileSync(path.join(root, name));
const sizes = [256, 64, 48, 32, 24, 16];

// Read the compiler's unfiltered RGBA scanlines without an image-library dependency.
function decodePng(png: Buffer, size: number) {
  expect(png.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
  const chunks = new Map<string, Buffer>();
  for (let i = 8; i < png.length;) {
    const end = i + 8 + png.readUInt32BE(i);
    expect(png.readUInt32BE(end)).toBe(crc32(png.subarray(i + 4, end)));
    chunks.set(png.toString('ascii', i + 4, i + 8), png.subarray(i + 8, end));
    i = end + 4;
  }
  expect([...chunks.keys()]).toEqual(['IHDR', 'IDAT', 'IEND']);
  const header = chunks.get('IHDR')!;
  expect([header.readUInt32BE(0), header.readUInt32BE(4)]).toEqual([size, size]);
  expect([...header.subarray(8)]).toEqual([8, 6, 0, 0, 0]);
  const raw = inflateSync(chunks.get('IDAT')!);
  const stride = size * 4 + 1;
  expect(raw.length).toBe(stride * size);
  let neutral = true;
  for (let y = 0; y < size; y++) {
    expect(raw[y * stride]).toBe(0);
    for (let i = y * stride + 1; i < (y + 1) * stride; i += 4) {
      if (raw[i] !== raw[i + 1] || raw[i] !== raw[i + 2]) neutral = false;
    }
  }
  expect(neutral).toBe(true);
  return (x: number, y: number) => {
    const i = Math.floor(y) * stride + 1 + Math.floor(x) * 4;
    return { grey: raw[i], alpha: raw[i + 3] };
  };
}

describe('Star-Leap brand assets', () => {
  it('retains the fourfold star, five-cell open heart, satellite cross and mote', () => {
    expect(PRISM_GRID).toBe(17);
    expect(PRISM_ROWS).toHaveLength(17);
    const satellite = (c: number, r: number) => c >= 12 && r <= 4;
    const main = (c: number, r: number) => satellite(c, r) ? '.' : PRISM_ROWS[r][c];
    for (const [r, row] of PRISM_ROWS.entries()) {
      expect(row).toMatch(/^[.#+o]{17}$/);
      for (let c = 0; c < 17; c++) expect(main(c, r)).toBe(main(16 - r, c));
    }
    expect(PRISM_ROWS.slice(7, 10).map(row => row.slice(6, 11))).toEqual(['##.##', '#...#', '##.##']);
    expect(PRISM_CELLS.filter(({ c, r }) => satellite(c, r)).map(({ c, r, role, at }) => [c, r, role, at])).toEqual([
      [15, 1, 'mote', IGNITE.mote], [13, 2, 'spark', IGNITE.leap], [12, 3, 'spark', IGNITE.leap],
      [13, 3, 'spark', IGNITE.leap], [14, 3, 'spark', IGNITE.leap], [13, 4, 'spark', IGNITE.leap],
    ]);
    const cli = deriveCliStarGrid();
    expect(cli).toHaveLength(16);
    expect(cli[0]).toBe(PRISM_ROWS[1]);
    expect(cli.slice(6, 10).every(row => row[8] === '.')).toBe(true);
  });

  it('uses three adaptive foreground paths without a background tile', () => {
    const svg = renderAdaptiveFaviconSvg();
    expect(svg).toContain('viewBox="0 0 17 17"');
    expect(svg).toContain('prefers-color-scheme: dark');
    expect(svg).toContain('#1d1c1a');
    expect(svg).toContain('#eceae4');
    expect(svg).not.toMatch(/<rect\b/);
    expect(PRISM_TONES.map(({ tone, opacity }) => [tone, opacity])).toEqual([['#', 1], ['o', 0.78], ['+', 0.52]]);
    expect([...svg.matchAll(/<path opacity="([\d.]+)"/g)].map(m => Number(m[1]))).toEqual([1, 0.78, 0.52]);
  });

  it('matches all five freshly compiled assets byte for byte without repairing drift', () => {
    execFileSync(process.execPath, ['packages/core/scripts/sync-brand-icons.mjs', '--check'], { cwd: root, stdio: 'pipe' });
  });

  it('ships the two full-size PNGs and six contiguous PNG-in-ICO frames in shell order', () => {
    decodePng(asset('design/favilla-icon.png'), 1024);
    decodePng(asset('packages/desktop/icon.png'), 512);
    const ico = asset('packages/desktop/icon.ico');
    expect([...ico.subarray(0, 6)]).toEqual([0, 0, 1, 0, sizes.length, 0]);
    let offset = 6 + sizes.length * 16;
    for (const [n, size] of sizes.entries()) {
      const i = 6 + n * 16;
      expect([...ico.subarray(i, i + 8)]).toEqual([size % 256, size % 256, 0, 0, 1, 0, 32, 0]);
      expect(ico.readUInt32LE(i + 12)).toBe(offset);
      const end = offset + ico.readUInt32LE(i + 8);
      const pixel = decodePng(ico.subarray(offset, end), size);
      offset = end;
      const coord = (c: number) => size * (0.03 + 0.94 * (c + 0.5) / 17);
      const at = (c: number, r: number) => pixel(coord(c), coord(r));
      for (const x of [0, size - 1]) for (const y of [0, size - 1]) expect(pixel(x, y).alpha).toBe(0);
      expect(at(3, 13).alpha).toBe(0); // also empty well inside the bounding box
      for (const [c, r] of [[0, 8], [16, 8], [8, 0], [8, 16], [13, 3], [15, 1]]) {
        expect(at(c, r).alpha).toBeGreaterThanOrEqual(size === 16 ? 50 : size === 24 ? 100 : 160);
        expect(at(c, r).grey).toBeGreaterThanOrEqual(104);
      }
      expect(at(8, 8).alpha).toBeLessThan(at(8, 6).alpha);
      expect(at(8, 8).alpha * at(8, 8).grey).toBeLessThan(at(8, 6).alpha * at(8, 6).grey);
      if (size === 256) {
        expect(at(8, 8).alpha).toBe(0);
        expect(at(8, 6)).toEqual({ grey: 162, alpha: 255 });
        expect(at(13, 3)).toEqual({ grey: 132, alpha: 245 });
        expect(at(15, 1)).toEqual({ grey: 104, alpha: 216 });
        expect(at(15.7, 1).alpha).toBe(0);
      }
    }
    expect(offset).toBe(ico.length);
  });
});
