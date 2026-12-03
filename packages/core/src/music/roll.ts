import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { listenForBrowser } from '../net/browser-port';
import type { Arrangement, PlayedNote } from './arrange';
import type { Score } from './score';
import { pitchName } from './theory';
import { synthNames } from './sounds';
import { assetsDir } from '../util/paths';

let cachedMusicEngineHtml: string | undefined;
export function loadMusicEngineHtml(): string {
  if (cachedMusicEngineHtml) return cachedMusicEngineHtml;
  const dspScript = fs.readFileSync(path.join(assetsDir(), 'music', 'dsp.js'), 'utf8');
  const synth = fs.readFileSync(path.join(assetsDir(), 'music', 'synth.js'), 'utf8');
  const script = fs.readFileSync(path.join(assetsDir(), 'music', 'render.js'), 'utf8');
  cachedMusicEngineHtml = `<!doctype html><html><head><meta charset="utf-8"></head><body><script>${dspScript}</script><script>window.__musicNames=${JSON.stringify(synthNames)};\n${synth}</script><script>${script}</script></body></html>`;
  return cachedMusicEngineHtml;
}

/** A local page for the browser: the renderer, the samples from the cache, and a place to hand the render back. */
export async function serveMusicRender(files: Map<string, string>, maxBytes = 256 * 1024 * 1024): Promise<{ base: string; close: () => void; received: () => Buffer | undefined }> {
  const html = loadMusicEngineHtml();
  const cors = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
  };
  let wav: Buffer | undefined;
  const server = http.createServer((req, res) => {
    const url = req.url ?? '/';
    if (req.method === 'OPTIONS') {
      res.writeHead(204, cors);
      res.end();
      return;
    }
    if (req.method === 'GET' && url === '/render.html') {
      res.writeHead(200, { ...cors, 'Content-Type': 'text/html; charset=utf-8' });
      return void res.end(html);
    }
    const z = /^\/z\/([0-9a-f]{40})$/.exec(url);
    if (req.method === 'GET' && z && files.has(z[1])) {
      const f = files.get(z[1])!;
      res.writeHead(200, { ...cors, 'Content-Type': f.endsWith('.wav') ? 'audio/wav' : f.endsWith('.m4a') ? 'audio/mp4' : 'audio/ogg' });
      return void fs.createReadStream(f).pipe(res);
    }
    if (req.method === 'POST' && url === '/__wav') {
      const length = Number(req.headers['content-length']);
      if (length > maxBytes) return void res.writeHead(413, cors).end();
      const body = Number.isSafeInteger(length) && length >= 0 ? Buffer.allocUnsafe(length) : undefined;
      const chunks: Buffer[] = [];
      let bytes = 0;
      req.on('data', (chunk: Buffer) => {
        const offset = bytes;
        bytes += chunk.length;
        if (bytes > maxBytes) {
          if (!res.headersSent) { chunks.length = 0; res.writeHead(413, cors).end(); }
        } else if (body) chunk.copy(body, offset);
        else chunks.push(chunk);
      });
      req.on('end', () => {
        if (res.headersSent) return;
        if (body && bytes !== body.length) return void res.writeHead(400, cors).end();
        wav = body ?? Buffer.concat(chunks, bytes);
        res.writeHead(204, cors).end();
      });
      return;
    }
    res.writeHead(404, cors);
    res.end();
  });
  const port = await listenForBrowser(server);
  return { base: `http://127.0.0.1:${port}`, close: () => server.close(), received: () => wav };
}

/** The piano roll: bars, chords, the parts by colour, the film's moments, loudness over time, and co-aligned acoustic spectrogram strip. */
export function rollPage(score: Score, a: Arrangement, loud: [number, number][], specStrip?: number[][]): { html: string; width: number; height: number } {
  const W = 1600;
  const hasSpec = Array.isArray(specStrip) && specStrip.length === 5 && specStrip[0].length > 0;
  const specH = hasSpec ? 40 : 0;
  const H = 520 + (hasSpec ? 48 : 0);
  const L = 50;
  const rollBottom = 420;
  const notes = a.notes.filter((n) => n.key !== null);
  const lo = Math.min(...notes.map((n) => n.key!), 36) - 2;
  const hi = Math.max(...notes.map((n) => n.key!), 84) + 2;
  const x = (t: number) => L + ((W - L - 20) * t) / a.length;
  const y = (k: number) => 60 + ((rollBottom - 60) * (hi - k)) / (hi - lo);
  const colours: Record<string, string> = { tune: '#c0392b', answer: '#d68910', counter: '#2874a6', pad: '#7fb3d5', arp: '#5b8c5a', ostinato: '#16a085', dance: '#9b59b6', bass: '#5d4e75', strike: '#8e7cc3', hits: '#555' };
  const roleOf = (n: PlayedNote) => (colours[n.role] ? n.role : (score.parts.find((p) => p.role === n.role)?.texture.kind ?? 'line'));
  const parts: string[] = [];
  for (const b of a.beatSheet) parts.push(`<line x1="${x(b.time)}" x2="${x(b.time)}" y1="40" y2="${hasSpec ? 544 : rollBottom}" stroke="#ddd"/><text x="${x(b.time) + 2}" y="52" font-size="10" fill="#888">${b.bar}</text>`);
  for (const c of score.chords) parts.push(`<text x="${x(a.tempo.time((c.bar - 1) * score.beatsPerBar + c.beat - 1)) + 2}" y="30" font-size="11" fill="#333">${c.chord.symbol}</text>`);
  for (let k = Math.ceil(lo / 12) * 12; k <= hi; k += 12) parts.push(`<line x1="${L}" x2="${W - 20}" y1="${y(k)}" y2="${y(k)}" stroke="#eee"/><text x="4" y="${y(k) + 4}" font-size="10" fill="#999">${pitchName(k)}</text>`);
  for (const n of notes) parts.push(`<rect x="${x(n.t)}" y="${y(n.key!) - 2}" width="${Math.max(1.5, x(n.t + n.dur) - x(n.t))}" height="4" fill="${colours[roleOf(n)] ?? '#888'}" opacity="${0.35 + (0.6 * n.vel) / 127}"/>`);
  for (const s of a.sync) parts.push(`<line x1="${x(s.time)}" x2="${x(s.time)}" y1="36" y2="${rollBottom}" stroke="#2f6fd6" stroke-width="1.5" stroke-dasharray="4 3"/><text x="${x(s.time) + 3}" y="${rollBottom - 4}" font-size="11" fill="#2f6fd6">${s.name}</text>`);
  if (loud.length) {
    const ly = (v: number) => 500 - Math.max(0, Math.min(1, (v + 40) / 35)) * 60;
    parts.push(`<polyline points="${loud.map(([t, v]) => `${x(t).toFixed(1)},${ly(v).toFixed(1)}`).join(' ')}" fill="none" stroke="#333" stroke-width="1.2"/><text x="4" y="470" font-size="10" fill="#666">loudness</text>`);
  }
  if (hasSpec && specStrip) {
    const specY = 504;
    const rollW = W - L - 20;
    const cols = specStrip[0].length;
    const cw = +(rollW / cols).toFixed(2);
    const bandLabels = ['air', 'pres', 'mid', 'lomid', 'bass'];
    const bandRows = [4, 3, 2, 1, 0];
    parts.push(`<rect x="${L}" y="${specY}" width="${rollW}" height="${specH}" fill="#f5f6f8" stroke="#e5e7eb"/>`);
    for (let r = 0; r < 5; r++) {
      const bi = bandRows[r];
      const ry = specY + r * 8;
      if (r === 0 || r === 3 || r === 4) parts.push(`<text x="4" y="${ry + 7}" font-size="9" fill="#666">${bandLabels[r]}</text>`);
      const row = specStrip[bi];
      for (let c = 0; c < cols; c++) {
        const v = row[c] ?? 0;
        if (v <= 8) continue;
        const muddy = bi === 1 && v > 78;
        const hue = muddy ? 24 : bi >= 3 ? 202 : 216;
        const sat = muddy ? 85 : 68;
        const lit = Math.round(92 - (v / 100) * 58);
        parts.push(`<rect x="${+(L + c * (rollW / cols)).toFixed(1)}" y="${ry + 0.5}" width="${Math.max(1.5, cw + 0.3)}" height="7" fill="hsl(${hue} ${sat}% ${lit}%)"/>`);
      }
    }
  }
  const key = Object.entries(colours).map(([r, c], i) => `<rect x="${L + i * 110}" y="${H - 14}" width="10" height="10" fill="${c}"/><text x="${L + i * 110 + 14}" y="${H - 5}" font-size="11" fill="#333">${r}</text>`).join('');
  return { html: `<!doctype html><html><body style="margin:0;background:#fff"><svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" font-family="sans-serif">${parts.join('')}${key}</svg></body></html>`, width: W, height: H };
}
