import crypto from 'node:crypto';
import type http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Mode } from '../types';
import type { FavillaConfig } from '../config/config';
import type { FileContent } from '../util/file-content';
import { refusedPath } from '../util/file-kinds';
import { isInside, isWindows, linkLeadsAway } from '../util/paths';
import { makeDiff } from '../tools/diffutil';
import { localFileName } from './editor-file';

export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export function readMode(mode: unknown): Mode | undefined {
  if (mode === undefined || mode === 'build' || mode === 'plan') return mode;
  throw new HttpError(400, 'A mode is build or plan.');
}

export const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.txt': 'text/plain; charset=utf-8',
};

// A preview frames the page a session serves, through its proxy on this computer (preview.ts).
export const CSP = "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; font-src 'self' data:; connect-src 'self'; script-src 'self'; frame-src 'self' http://127.0.0.1:*; object-src 'none'; base-uri 'none'; frame-ancestors 'none'";

export function readBody(req: http.IncomingMessage, limit = 40 * 1024 * 1024): Promise<any> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > limit) {
        // Drain the rest without buffering it. Destroying the socket also discards the 413 reply.
        chunks.length = 0;
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (size > limit) return reject(new HttpError(413, 'Request too large'));
      if (!size) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new HttpError(400, 'Invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

/** Folders no one works in on purpose: the temp folder (benchmarks, tests) and eval runs. */
export function scratch(dir: string): boolean {
  const p = path.resolve(dir).toLowerCase();
  return p.startsWith(path.resolve(os.tmpdir()).toLowerCase()) || /[\\/](?:favilla-eval|evals[\\/]runs)(?:[\\/]|$)/.test(p);
}

/** Context windows set in the settings, as "provider/model" refs. */
export function windowOverrides(cfg: FavillaConfig): { ref: string; contextWindow: number }[] {
  const out: { ref: string; contextWindow: number }[] = [];
  for (const [pid, p] of Object.entries(cfg.providers ?? {})) {
    for (const [mid, m] of Object.entries(p?.models ?? {})) if (m?.contextWindow) out.push({ ref: `${pid}/${mid}`, contextWindow: m.contextWindow });
  }
  return out;
}

/** Models whose reading of pictures was set by hand. */
export function visionOverrides(cfg: FavillaConfig): { ref: string; vision: boolean }[] {
  const out: { ref: string; vision: boolean }[] = [];
  for (const [pid, p] of Object.entries(cfg.providers ?? {})) {
    for (const [mid, m] of Object.entries(p?.models ?? {})) if (typeof m?.vision === 'boolean') out.push({ ref: `${pid}/${mid}`, vision: m.vision });
  }
  return out;
}

/**
 * The change list's diffs, by file and both contents: the app asks every turn's changes again after each turn, and one
 * large file's diff took 0.26 s of the engine's thread. Kept under 32 MB of patch text, oldest out first.
 */
const diffs = new Map<string, ReturnType<typeof makeDiff>>();
let diffChars = 0;
export const changeOp = (before: FileContent, after: FileContent) => (before === null ? 'add' : after === null ? 'delete' : 'update');

export function cachedDiff(file: string, before: FileContent, after: FileContent): ReturnType<typeof makeDiff> {
  const op = changeOp(before, after);
  if ((before !== null && typeof before === 'object') || (after !== null && typeof after === 'object')) return makeDiff(file, before, after, op);
  const hash = (s: string | null) => (s === null ? '-' : crypto.createHash('sha1').update(s).digest('hex'));
  const key = `${file}\0${op}\0${hash(before)}\0${hash(after)}`;
  const known = diffs.get(key);
  if (known) return known;
  const d = makeDiff(file, before, after, op);
  diffs.set(key, d);
  diffChars += d.patch.length;
  for (const [k, v] of diffs) {
    if (diffChars <= 32_000_000) break;
    diffs.delete(k);
    diffChars -= v.patch.length;
  }
  return d;
}

export function send(res: http.ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(text);
}

/** Media type from a blob's first bytes (images, or text for tool output). */
export const IMAGE_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.svg': 'image/svg+xml',
};

export function sniffType(data: Buffer): string {
  if (data[0] === 0x89 && data[1] === 0x50) return 'image/png';
  if (data[0] === 0xff && data[1] === 0xd8) return 'image/jpeg';
  if (data.subarray(0, 3).toString('latin1') === 'GIF') return 'image/gif';
  if (data.subarray(0, 4).toString('latin1') === 'RIFF' && data.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  return 'text/plain; charset=utf-8';
}

/**
 * The bytes a Range header asks for, as a player asks while it seeks: `bytes=500-999`, `bytes=500-`, or the last
 * `bytes=-500`. 'whole' for no header, one written wrong, or several ranges at once, which a server may answer with
 * the whole file; 'none' when the range starts past the end.
 */
export function byteRange(header: string | undefined, size: number): [number, number] | 'whole' | 'none' {
  const m = /^bytes=(\d*)-(\d*)$/.exec(header?.trim() ?? '');
  if (!m || (!m[1] && !m[2])) return 'whole';
  if (!m[1]) {
    const last = Number(m[2]);
    return last > 0 && size > 0 ? [Math.max(0, size - last), size - 1] : 'none';
  }
  const start = Number(m[1]);
  if (m[2] && Number(m[2]) < start) return 'whole';
  if (start >= size) return 'none';
  return [start, m[2] ? Math.min(Number(m[2]), size - 1) : size - 1];
}

export function fuzzyScore(candidate: string, query: string): number {
  const c = candidate.toLowerCase();
  const q = query.toLowerCase();
  if (!q) return 1;
  const base = c.slice(c.lastIndexOf('/') + 1);
  if (base.startsWith(q)) return 1000 - c.length;
  if (c.includes(q)) return 500 - c.length;
  let i = 0;
  let gaps = 0;
  for (const ch of c) {
    if (ch === q[i]) i++;
    else if (i > 0) gaps++;
    if (i === q.length) return 200 - gaps - c.length / 10;
  }
  return -1;
}

/**
 * A path as an answer writes it, on this computer: a file: URL, a Git Bash /c/… path, or relative to `cwd`. A path on
 * another computer, a device or a file's named stream is refused before anything touches the disk (refusedPath), and
 * so is a path through a link that leads to one (linkLeadsAway): merely looking one up would have Windows sign in to
 * that computer, or open the device. A session whose own folder is on another computer, written so or through a
 * link, reads its own files there.
 */
export async function askedPath(raw: string, cwd: string): Promise<string> {
  let file: string;
  try {
    const given = /^file:/i.test(raw) ? fileURLToPath(raw) : raw;
    file = path.resolve(cwd, isWindows ? given.replace(/^\/([a-z])\//i, '$1:/') : given);
  } catch {
    throw new HttpError(400, 'Not a path');
  }
  if (!refusedPath(file, isWindows) && !(await linkLeadsAway(file))) return file;
  const own = isInside(cwd, file) && !refusedPath(path.relative(cwd, file), isWindows) && (refusedPath(cwd, isWindows) === 'share' || (await linkLeadsAway(cwd)));
  if (!own) throw new HttpError(403, 'Not a path the app reads');
  return file;
}

/**
 * The editor's routes (reading a file, saving it, watching it) answer a path whose text names no file on this
 * computer, on every system (localFileName: another computer, a device, a named stream), with 400 before askedPath.
 */
export function editorName(raw: string): void {
  try {
    localFileName(/^file:/i.test(raw) ? fileURLToPath(raw) : raw);
  } catch {
    throw new HttpError(400, 'Not a path');
  }
}
