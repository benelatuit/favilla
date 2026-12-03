import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { diffArrays } from 'diff';
import { settingsDocument } from '../config/document';
import { isInside, normalizeForCompare } from '../util/paths';

export const TEXT_LIMIT = 2 * 1024 * 1024;
export class FileProblem extends Error {
  constructor(readonly status: number, message: string, readonly version?: FileVersion | null) { super(message); }
}
export interface FileVersion { mtimeMs: number; size: number; sha256: string }
const digest = (data: Buffer) => createHash('sha256').update(data).digest('hex');
const changed = (version: FileVersion | null) => new FileProblem(409, 'File changed since opening', version);
export const sameVersion = (a: FileVersion, b: FileVersion) => a.mtimeMs === b.mtimeMs && a.size === b.size && a.sha256 === b.sha256;
export function validVersion(v: any): v is FileVersion {
  return v && Number.isFinite(v.mtimeMs) && Number.isSafeInteger(v.size) && v.size >= 0 && typeof v.sha256 === 'string' && /^[a-f0-9]{64}$/.test(v.sha256);
}

export function localFileName(raw: string) {
  const plain = raw.replace(/\\/g, '/');
  if (!plain || plain.includes('\0') || plain.startsWith('//') || /(?:^|\/)(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9¹²³]) *(?:[./]|$)/i.test(plain)
    || plain.replace(/^[a-z]:\//i, '/').includes(':')) throw new FileProblem(400, 'Expected a local file path');
}

export async function writableFile(file: string, roots: string[]) {
  localFileName(file);
  const root = roots.find(dir => isInside(dir, file));
  if (!root) throw new FileProblem(403, 'File is outside this session');
  const real = await fs.promises.realpath(file).catch(e => {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') throw changed(null);
    throw e;
  });
  localFileName(real);
  if (!isInside(await fs.promises.realpath(root), real)) throw new FileProblem(403, 'File is outside this session');
  return real;
}

const sameFile = (a: fs.Stats, b: fs.Stats) => a.ino === b.ino && a.dev === b.dev && a.ctimeMs === b.ctimeMs && a.mtimeMs === b.mtimeMs && a.size === b.size;
async function snapshot(file: string, keepText = true) {
  const handle = await fs.promises.open(file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0) | (fs.constants.O_NOFOLLOW || 0));
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new FileProblem(415, 'Not a regular file');
    if (keepText && stat.size > TEXT_LIMIT) throw new FileProblem(413, 'Too large to show here');
    const bytes = Buffer.allocUnsafe(keepText ? stat.size : Math.min(stat.size, 65536));
    const hash = createHash('sha256');
    for (let n = 0; n < stat.size;) {
      const offset = keepText ? n : 0;
      const { bytesRead } = await handle.read(bytes, offset, Math.min(bytes.length - offset, stat.size - n), n);
      if (!bytesRead) throw changed(null);
      hash.update(bytes.subarray(offset, offset + bytesRead));
      n += bytesRead;
    }
    if (!sameFile(stat, await handle.stat())) throw changed(null);
    return { bytes, stat, version: { mtimeMs: stat.mtimeMs, size: stat.size, sha256: hash.digest('hex') } };
  } finally { await handle.close(); }
}
function document(bytes: Buffer) {
  const doc = settingsDocument(bytes);
  if (!doc.valid || /[\0\uD800-\uDFFF]/u.test(doc.text)) throw new FileProblem(415, 'Not a supported text file');
  return doc;
}

export async function fileVersion(file: string): Promise<FileVersion> {
  return (await snapshot(file, false)).version;
}
export async function readEditorFile(file: string) {
  const { bytes, version } = await snapshot(file);
  return { content: document(bytes).text, version };
}

function preserveEndings(old: string, next: string): string {
  const nl = /\r\n|\r|\n/g;
  const first = old.match(/\r\n|\r|\n/)?.[0];
  if (!first || old === next) return next;
  if (!/[\r\n]/.test(old.replaceAll(first, ''))) return next.replace(nl, first);
  // Editors normalize even mixed files to LF. Unchanged lines keep their endings after insertions or deletions.
  const endings = old.match(nl)!;
  const a = old.split(nl), b = next.split(nl);
  const diff = diffArrays(a, b, { timeout: 100 });
  if (!diff) throw new FileProblem(422, 'Too many changes to preserve mixed line endings');
  let i = 0, j = 0, replacement = 0;
  const out: string[] = [];
  for (const part of diff) {
    if (part.removed) { replacement = part.count; i += part.count; continue; }
    for (let k = 0; k < part.count; k++, j++) {
      const ending = endings[part.added ? i - Math.max(0, replacement - k) : i++] ?? first;
      out.push(b[j], j + 1 < b.length ? ending : '');
    }
    replacement = 0;
  }
  return out.join('');
}

// Simultaneous saves with the same basis cannot both win, even across sessions in this process.
const writing = new Map<string, Promise<unknown>>();
export async function saveEditorFile(file: string, roots: string[], version: FileVersion, content: string) {
  if (typeof content !== 'string' || /[\0\uD800-\uDFFF]/u.test(content)) throw new FileProblem(400, 'Expected text content');
  if (content.length > TEXT_LIMIT) throw new FileProblem(413, 'Text too large');
  const real = await writableFile(file, roots);
  const key = normalizeForCompare(real);
  const previous = writing.get(key);
  const save = async () => {
    if (previous) await previous.catch(() => {});
    if (normalizeForCompare(await writableFile(file, roots)) !== key) throw changed(null);
    const { stat, bytes, version: current } = await snapshot(real).catch(async e => {
      if (e.code === 'ENOENT') throw changed(null);
      if (e instanceof FileProblem && (e.status === 413 || e.status === 409)) throw changed(await fileVersion(real));
      throw e;
    });
    if (!sameVersion(current, version)) throw changed(current);
    const doc = document(bytes);
    const data = doc.encode(preserveEndings(doc.text, content));
    if (data.length > TEXT_LIMIT) throw new FileProblem(413, 'Text too large');
    await fs.promises.access(real, fs.constants.W_OK);
    const tmp = path.join(path.dirname(real), `.favilla-${randomUUID()}.tmp`);
    const handle = await fs.promises.open(tmp, 'wx', stat.mode & 0o777);
    try {
      try {
        await handle.writeFile(data);
        await handle.chmod(stat.mode & 0o777);
      } finally { await handle.close(); }
      const { mtimeMs } = await fs.promises.stat(tmp);
      const target = await writableFile(file, roots);
      if (normalizeForCompare(target) !== key || !sameFile(stat, await fs.promises.stat(real))) throw changed(await fileVersion(target));
      await fs.promises.rename(tmp, real);
      return { path: real, version: { mtimeMs, size: data.length, sha256: digest(data) } };
    } catch (e) { await fs.promises.rm(tmp, { force: true }); throw e; }
  };
  const task = save();
  writing.set(key, task);
  try { return await task; } finally { if (writing.get(key) === task) writing.delete(key); }
}
