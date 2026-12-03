// The page's icons (public/icon.svg, icon.png, icon-small.png), written by the same generator as the desktop icon:
// packages/core/scripts/sync-brand-icons.mjs, which draws from @favilla/core/brand/mark.
//   node packages/web/scripts/sync-web-icons.mjs           write any icon that differs
//   node packages/web/scripts/sync-web-icons.mjs --check   list them and exit 1, writing nothing
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { renderAdaptiveFaviconSvg, renderBrandIconPng } from '../../core/scripts/sync-brand-icons.mjs';

/** Each icon the page ships, by its path under packages/web, with its bytes. */
export function webBrandIcons() {
  return [
    ['public/icon.svg', Buffer.from(renderAdaptiveFaviconSvg())],
    ['public/icon.png', renderBrandIconPng(256)],
    ['public/icon-small.png', renderBrandIconPng(64)],
  ];
}

export function syncWebIcons(webRoot, { check = false } = {}) {
  const changed = [];
  for (const [name, bytes] of webBrandIcons()) {
    const file = path.join(webRoot, name);
    if (fs.existsSync(file) && fs.readFileSync(file).equals(bytes)) continue;
    changed.push(name);
    if (!check) fs.writeFileSync(file, bytes);
  }
  return changed;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  if (args.some((arg) => arg !== '--check')) throw new Error('Usage: sync-web-icons.mjs [--check]');
  const check = args.includes('--check');
  const changed = syncWebIcons(path.resolve(import.meta.dirname, '..'), { check });
  for (const file of changed) console.log(`${check ? 'Out of sync:' : 'Updated:'} ${file}`);
  if (check && changed.length) process.exitCode = 1;
}
