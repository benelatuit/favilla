import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {listenForBrowser} from '../net/browser-port';
import {assetsDir, isInside} from '../util/paths';
import {loadMotionEngine} from './motion-engine';
import {loadPaintEngine} from './paint-engine';
import type {AudioEnvelope} from './audio-envelope';

const imports = {
  three: '/__favilla/vendor/three.module.js',
  'three/addons/': '/__favilla/vendor/three-addons/',
  'three/examples/jsm/': '/__favilla/vendor/three-addons/',
  animejs: '/__favilla/vendor/anime.esm.js',
  '@favilla/transitions': '/__favilla/transitions.js',
  '@favilla/npr': '/__favilla/npr.js',
  '@favilla/cel': '/__favilla/cel.js',
};
const js = 'text/javascript; charset=utf-8';
const types: Record<string, string> = {
  '.htm': 'text/html; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.js': js,
  '.mjs': js,
  '.cjs': js,
  '.css': 'text/css',
  '.json': 'application/json',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.ogg': 'audio/ogg',
  '.aac': 'audio/aac',
  '.opus': 'audio/ogg',
  '.flac': 'audio/flac',
  '.wasm': 'application/wasm'
};

export function injectImportMap(html: string): string {
  // Ignore comments and script bodies: neither can define a second import map or a head.
  const tags = html.matchAll(/<!--[\s\S]*?-->|<script\b([^>]*)>[\s\S]*?<\/script\s*>|<head\b[^>]*>/gi);
  let at = /^\s*<!doctype\b[^>]*>/i.exec(html)?.[0].length ?? 0;
  for (const m of tags) {
    if (m[1] !== undefined && /\s+type\s*=\s*(?:"importmap"|'importmap'|importmap(?=\s|$))/i.test(m[1])) return html;
    if (/^<head\b/i.test(m[0])) at = m.index + m[0].length;
  }
  return html.slice(0, at) + `<script type="importmap">${JSON.stringify({imports})}</script>` + html.slice(at);
}

function localFile(root: string, sub: string): string|undefined {
  if (!fs.existsSync(root)) return;
  const file = path.join(root, sub);
  if (!isInside(root, file) || !fs.statSync(file, {throwIfNoEntry: false})?.isFile()) return;
  const real = fs.realpathSync(file);
  return isInside(fs.realpathSync(root), real) ? real : undefined;
}

export async function serveProject(root: string, entry: string, envelope: AudioEnvelope|null) {
  const motion = path.join(assetsDir(), 'motion');
  const realEntry = fs.realpathSync(entry), realRoot = fs.realpathSync(root);
  const dependencies = new Map<string, string>();
  const warnings = new Set<string>();
  const server = http.createServer((req, res) => {
    let url: string;
    try {
      url = decodeURIComponent((req.url ?? '/').split('?')[0]);
    } catch {
      res.writeHead(400).end();
      return;
    }
    if (!url.startsWith('/') || /[\\:\x00-\x1f]/.test(url) || url.split('/').includes('..')) {
      res.writeHead(403).end();
      return;
    }
    const sub = url.slice('/__favilla/vendor/'.length);
    try {
      const workspace = (base: string, rel: string) => {
        const candidate = localFile(base, rel);
        return candidate && isInside(realRoot, candidate) ? candidate : undefined;
      };
      const file = url.startsWith('/__favilla/vendor/') ?
          localFile(path.join(motion, 'vendor'), sub) ?? workspace(path.join(root, 'node_modules'), sub) :
          url === '/__favilla/transitions.js' || url === '/__favilla/npr.js' || url === '/__favilla/cel.js' ? localFile(motion, path.basename(url)) :
          workspace(root, url.slice(1));
      let data: Buffer|string;
      if (url === '/__favilla/motion.js')
        data = loadMotionEngine();
      else if (url === '/__favilla/paint.js')
        data = loadPaintEngine();
      else if (url === '/__favilla/audio.json')
        data = JSON.stringify(envelope);
      else if (file === realEntry) data = injectImportMap(fs.readFileSync(file, 'utf8'));
      else if (file) {
        const stream = fs.createReadStream(file), hash = createHash('sha256');
        res.writeHead(200, { 'Content-Type': types[path.extname(file).toLowerCase()] ?? 'application/octet-stream' });
        stream.on('data', chunk => hash.update(chunk));
        stream.once('end', () => dependencies.set(url, hash.digest('hex')));
        stream.once('error', e => { if (warnings.size < 32) warnings.add(`${url}: ${e.message}`); res.destroy(); });
        res.once('close', () => stream.destroy());
        stream.pipe(res);
        return;
      }
      else if (url === '/favicon.ico') {
        res.writeHead(204).end();
        return;
      }
      else {
        if (warnings.size < 32) warnings.add(`404 ${url}`);
        res.writeHead(404).end();
        return;
      }
      dependencies.set(url, createHash('sha256').update(data).digest('hex'));
      res.writeHead(200, {'Content-Type': types[path.extname(url).toLowerCase()] ?? 'application/octet-stream'}).end(data);
    } catch (error) {
      res.writeHead(500).end();
      if (warnings.size < 32) warnings.add(`${url}: ${String(error)}`);
    }
  });
  const port = await listenForBrowser(server);
  return {
    base: `http://127.0.0.1:${port}`,
    close: () => {
      server.close();
      server.closeAllConnections();
    },
    warnings,
    dependencies
  };
}
