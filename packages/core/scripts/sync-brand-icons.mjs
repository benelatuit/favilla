import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { crc32, deflateSync } from 'node:zlib';
import { PRISM_GRID, PRISM_CELLS, formatIconGridDoc, renderAdaptiveFaviconSvg } from '../src/brand/mark.ts';

export { renderAdaptiveFaviconSvg };
const frameSizes = [256, 64, 48, 32, 24, 16];
const samples = 4;
const ink = { '#': 1, o: 2, '+': 3 };
const grey = [0, 162, 132, 104];
const alpha = [0, 255, 245, 216];

function pngChunk(type, data) {
  const chunk = Buffer.alloc(12 + data.length);
  chunk.writeUInt32BE(data.length, 0);
  chunk.write(type, 4, 'ascii');
  data.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4);
  return chunk;
}

export function renderBrandIconPng(size) {
  if (!Number.isSafeInteger(size) || size < 1 || size > 1024) throw new RangeError('Icon size must be an integer from 1 to 1024');
  const width = size * samples;
  const cell = width * 0.94 / PRISM_GRID;
  const margin = width * 0.03;
  const pixels = new Uint8Array(width * width);
  // Pure crisp square cells without cartoon sticker borders; balanced titanium luminance
  // reads cleanly on both dark OS taskbars and light Explorer surfaces.
  for (const { c, r, tone } of PRISM_CELLS) {
    const left = margin + cell * c, top = margin + cell * r;
    const right = left + cell, bottom = top + cell;
    for (let y = Math.max(0, Math.floor(top)); y < Math.min(width, Math.ceil(bottom)); y++) {
      if (y + 0.5 < top || y + 0.5 >= bottom) continue;
      for (let x = Math.max(0, Math.floor(left)); x < Math.min(width, Math.ceil(right)); x++) {
        if (x + 0.5 >= left && x + 0.5 < right) pixels[y * width + x] = ink[tone];
      }
    }
  }

  const stride = 1 + size * 4;
  const scanlines = Buffer.alloc(stride * size); // filter byte 0 before each RGBA row
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let coverage = 0, light = 0;
      for (let sy = 0; sy < samples; sy++) {
        const start = (y * samples + sy) * width + x * samples;
        for (let sx = 0; sx < samples; sx++) {
          const id = pixels[start + sx];
          coverage += alpha[id];
          light += alpha[id] * grey[id];
        }
      }
      if (!coverage) continue;
      const i = y * stride + 1 + x * 4;
      scanlines[i] = scanlines[i + 1] = scanlines[i + 2] = Math.round(light / coverage);
      scanlines[i + 3] = Math.round(coverage / (samples * samples));
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header[8] = 8;
  header[9] = 6; // RGBA
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), pngChunk('IHDR', header),
    pngChunk('IDAT', deflateSync(scanlines, { level: 9 })), pngChunk('IEND', Buffer.alloc(0))]);
}

function renderIco() {
  const directory = Buffer.alloc(6 + frameSizes.length * 16);
  directory.writeUInt16LE(1, 2);
  directory.writeUInt16LE(frameSizes.length, 4);
  let offset = directory.length;
  const frames = frameSizes.map((size, n) => {
    const png = renderBrandIconPng(size);
    const i = 6 + n * 16;
    directory[i] = directory[i + 1] = size === 256 ? 0 : size;
    directory.writeUInt16LE(1, i + 4);
    directory.writeUInt16LE(32, i + 6);
    directory.writeUInt32LE(png.length, i + 8);
    directory.writeUInt32LE(offset, i + 12);
    offset += png.length;
    return png;
  });
  return Buffer.concat([directory, ...frames]);
}

export function syncBrandIcons(root, { check = false } = {}) {
  const assets = [
    ['design/favilla-icon.grid.txt', Buffer.from(formatIconGridDoc())],
    ['design/favilla-icon.svg', Buffer.from(renderAdaptiveFaviconSvg())],
    ['design/favilla-icon.png', renderBrandIconPng(1024)],
    ['packages/desktop/icon.png', renderBrandIconPng(512)],
    ['packages/desktop/icon.ico', renderIco()],
    ['packages/web/public/icon.svg', Buffer.from(renderAdaptiveFaviconSvg())],
    ['packages/web/public/icon.png', renderBrandIconPng(256)],
    ['packages/web/public/icon-small.png', renderBrandIconPng(64)],
  ];
  const changed = [];
  for (const [name, bytes] of assets) {
    const file = path.join(root, name);
    if (fs.existsSync(file) && fs.readFileSync(file).equals(bytes)) continue;
    changed.push(name);
    if (!check) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, bytes);
    }
  }
  return changed;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  if (args.some(arg => arg !== '--check')) throw new Error('Usage: sync-brand-icons.mjs [--check]');
  const check = args.includes('--check');
  const changed = syncBrandIcons(path.resolve(import.meta.dirname, '../../..'), { check });
  for (const file of changed) console.log(`${check ? 'Out of sync:' : 'Updated:'} ${file}`);
  if (check && changed.length) process.exitCode = 1;
}
