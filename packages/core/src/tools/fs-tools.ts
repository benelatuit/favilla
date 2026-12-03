import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { extForImageMediaType, parseVirtualImageId } from '../context/images';
import { displayPath, readSelector, resolvePath } from '../util/paths';
import { fileListLabels } from '../util/file-list';
import { countLines, decodeFile, decodeOutput, detectEol, encode1252, encodeGbk, isProbablyBinary, numberLines, truncateEnd, type TextEncoding } from '../util/text';
import { applyReplace, similarity } from './replace';
import { checkRegion, imageSize, imageWorker, MAX_RAW_INPUT_BYTES, normalizeIngressImage, sniffImageMediaType } from './image';
import { checkBrokenReferences, formatDiagnostics, syntaxCheck } from './diagnostics';
import { makeDiff } from './diffutil';
import { buildDataDigest, isStructuredDataFile } from './data-digest';
import { lookupSymbolGraph } from './symbol-graph';
import { findSymbolRange, outline } from './outline';
import { structuredPatch } from 'diff';
import { documentNote } from './outbound';
import { snapshotMissingDirs, workspaceLayoutNote } from './workspace-layout';
import { OFFICE_TYPES, officeText, type SheetRead } from './office';
import type { ImagePart } from '../types';
import type { ToolContext, ToolDef, ToolOutput } from './types';
export { patchTool, probeStreamingEditMiss, type PatchInput } from './fs-patch';

const AUDIO_TYPES = new Set(['.wav', '.mp3', '.ogg', '.flac', '.m4a', '.opus', '.aac']);
const MIDI_TYPES = new Set(['.mid', '.midi']);

const IMAGE_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
};
const DEFAULT_LIMIT = 2000;

/** Media reads can open a browser, register a virtual image or render pages on disk. */
export function plainReadPath(file: string): boolean {
  const ext = path.extname(file).toLowerCase();
  return !/(?:^|[\\/])\.favilla[\\/]images(?:[\\/]|$)/i.test(path.normalize(file)) &&
    !IMAGE_TYPES[ext] && !AUDIO_TYPES.has(ext) && !MIDI_TYPES.has(ext) && ext !== '.pdf' && !OFFICE_TYPES.has(ext);
}
/** Files longer than this, read without a range on Favilla's surface, come back as a start and a map. */
const OVERVIEW_OVER = 400;
const OVERVIEW_HEAD = 80;

/** A tail request keeps the last complete units that fit, even when the requested tail is too large. */
function tailStart(total: number, count: number, budget: number, size: (n: number) => number, separator: number): number {
  let start = total;
  let used = size(total);
  while (start > Math.max(1, total - count + 1)) {
    used += separator + size(start - 1);
    if (used > budget) break;
    start--;
  }
  return start;
}

/** For ambiguous plain text, require the same record shape across the file. Leave prose and source alone. */
function looksLikeRecords(lines: string[], ext: string): boolean {
  if (!['', '.txt', '.dat', '.tsv', '.log'].includes(ext) || lines.length < 32) return false;
  const shape = (s: string): string => {
    if (!s || s.length > 2048) return '';
    for (const sep of ['\t', '|']) {
      const fields = s.split(sep);
      if (fields.length > 1 && fields.every(f => f.length && !/\s/.test(f))) return `${sep}${fields.length}`;
    }
    // Machine identifiers with a numeric component and a repeated field separator.
    return /^(?=.*\d)[\w]+(?:[-.:/][\w]+){2,}$/.test(s) ? s.replace(/[A-Za-z0-9_]+/g, '#') : '';
  };
  const key = shape(lines[1]);
  if (!key) return false;
  const sample = Array.from({ length: 24 }, (_, i) => lines[1 + Math.floor((lines.length - 2) * i / 23)]);
  return new Set(sample).size > 1 && sample.every(s => shape(s) === key);
}

export function err(content: string): ToolOutput {
  return { content, isError: true };
}

/** Suggest files with a similar name when a path does not exist. */
export function suggest(abs: string, cwd: string): string {
  const dir = path.dirname(abs);
  const base = path.basename(abs).toLowerCase();
  try {
    const entries = fs.readdirSync(dir);
    const close = entries
      .map((e) => ({ e, s: similarity(e.toLowerCase(), base) }))
      .filter((x) => x.s > 0.45)
      .sort((a, b) => b.s - a.s)
      .slice(0, 4)
      .map((x) => displayPath(cwd, path.join(dir, x.e)));
    if (close.length) return ` Did you mean: ${close.join(', ')}?`;
    return ` The folder ${displayPath(cwd, dir)} exists; search with glob if unsure of the name.`;
  } catch {
    return ` The folder ${displayPath(cwd, dir)} does not exist either.`;
  }
}

export function readText(abs: string): { text: string; bom: boolean; encoding: TextEncoding; buf: Buffer } {
  const buf = fs.readFileSync(abs);
  const bom = buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
  return { ...decodeFile(bom ? buf.subarray(3) : buf), bom, buf };
}

/**
 * Written back as it was read: a GBK file stays GBK and a Windows-1252 file stays Windows-1252 (an edit used to
 * rewrite the whole file as UTF-8). A file whose encoding is not known cannot be written back byte for byte and is
 * not written at all: its characters would turn into U+FFFD.
 */
export function writeText(abs: string, text: string, bom: boolean, encoding: TextEncoding = 'utf8'): Buffer {
  const why = unwritable(path.basename(abs), text, encoding);
  if (why) throw new EncodingError(why);
  const bytes = ASCII.test(text) ? Buffer.from(text, 'latin1') : encoding === 'gbk' ? encodeGbk(text)! : encoding === 'cp1252' ? encode1252(text)! : Buffer.from(text, 'utf8');
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  const data = bom ? Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), bytes]) : bytes;
  fs.writeFileSync(abs, data);
  return data;
}

const ASCII = /^[\x00-\x7f]*$/;

/** Why `text` cannot go into a file read in `encoding` without losing characters, or null. Plain ASCII always can. */
export function unwritable(name: string, text: string, encoding: TextEncoding): string | null {
  if (encoding === 'utf8' || ASCII.test(text)) return null;
  if (encoding === 'unknown') return `${name} is not UTF-8 or GBK, and writing it here would destroy its non-ASCII characters. Change it with a command that keeps its bytes (sed, perl or a short script reading and writing bytes), or convert it to UTF-8 first if the project allows that.`;
  if (encoding === 'cp1252') {
    if (encode1252(text)) return null;
    const lost = [...new Set([...text].filter((ch) => !encode1252(ch)))];
    return `${name} is read as Windows-1252 (one byte per character), and the new text has characters that encoding cannot hold: ${lost.slice(0, 8).join(' ')}${lost.length > 8 ? ' …' : ''}. Use characters it has, or convert the file to UTF-8 first if whatever reads the file allows that.`;
  }
  return encodeGbk(text) ? null : `${name} is GBK, and the new text has characters GBK cannot hold (emoji, rare characters). Use characters GBK has, or convert the file to UTF-8 first if the project allows that.`;
}

export class EncodingError extends Error {}

/** A notebook as readable text: each cell with its number, id and type, then its source and outputs. */
export function renderNotebook(text: string): string {
  try {
    const nb = JSON.parse(text);
    return (nb.cells ?? [])
      .map((c: any, i: number) => {
        const src = Array.isArray(c.source) ? c.source.join('') : String(c.source ?? '');
        const outs = (c.outputs ?? [])
          .map((o: any) => (o.text ? (Array.isArray(o.text) ? o.text.join('') : o.text) : o.data?.['text/plain'] ? [].concat(o.data['text/plain']).join('') : ''))
          .filter(Boolean)
          .join('\n');
        return `# cell ${i + 1}${c.id ? ` (id ${c.id})` : ''} [${c.cell_type}]\n${src}${outs ? `\n# output\n${outs}` : ''}`;
      })
      .join('\n\n');
  } catch {
    return text;
  }
}

export interface ReadInput {
  path: string;
  offset?: number;
  limit?: number;
  tail?: number;
  full?: boolean;
  /** Only the lines that define things, with their numbers: a map of a large file. */
  outline?: boolean;
  /** Symbol or heading name ("dayBounds", "DayStore.save") to resolve directly to its definition line range. */
  symbol?: string;
  /** Read without a range: a large file comes back as its start and a map of the rest (Favilla's own surface). */
  overview?: boolean;
  /** For an image: [x, y, width, height] in its pixels, shown enlarged. */
  region?: number[];
}

export function unreadOptions({ files }: ToolContext, excludeAbs?: ReadonlySet<string>) {
  if (typeof files?.hasTouched !== 'function' && typeof files?.lastTouch !== 'function') return undefined;
  return { excludeAbs, isUnread: (abs: string) => typeof files.hasTouched === 'function' ? !files.hasTouched(abs) : !files.lastTouch(abs) };
}

type ReadContext = Omit<ToolContext, 'files'> & {
  files: Pick<ToolContext['files'], 'recordRead' | 'recordShown' | 'earlierRead' | 'recordSnapshot' | 'foldAgainstSnapshot'> &
    Partial<Pick<ToolContext['files'], 'hasTouched' | 'lastTouch'>>;
};
type ReadOutput = ToolOutput & { limited?: boolean };

export const readTool = {
  kind: 'read',
  readOnly: true,
  title: (i, cwd) => `Read ${displayPath(cwd, resolvePath(cwd, i.path))}${i.symbol ? `#${i.symbol}` : i.offset ? `:${i.offset}` : ''}`,
  async execute(input: ReadInput, ctx: ReadContext, parseSelector = true): Promise<ReadOutput> {
    const virtualId = parseVirtualImageId(input.path, ctx.cwd);
    let abs = resolvePath(ctx.cwd, input.path);
    if (parseSelector && !virtualId && /[:#]/.test(input.path) && !fs.existsSync(abs)) {
      const sel = readSelector(input.path);
      const base = resolvePath(ctx.cwd, sel.path);
      if (sel.path !== input.path && fs.existsSync(base)) {
        input = { ...input, path: sel.path, offset: input.offset ?? sel.offset, limit: input.limit ?? sel.limit,
          full: input.full ?? sel.full, tail: input.tail ?? sel.tail, symbol: input.symbol ?? sel.symbol };
        abs = base;
      }
    }
    const explicit = input.full || input.tail !== undefined;
    if (input.tail !== undefined && (!Number.isSafeInteger(input.tail) || input.tail < 1)) return err('tail must be a positive integer.');
    if (explicit && (input.offset !== undefined || input.limit !== undefined || input.outline || input.region || (input.full && input.tail !== undefined))) return err('Choose one of tail, full, or a range.');
    // Only exact `.favilla/images/img-NN.<ext>` registered in this session's ImageRegistry resolves from BlobStore;
    // every other `.favilla/*` file or unregistered filename falls straight through to disk.
    const snap = virtualId ? (ctx.sessionImage?.(virtualId, true) ?? null) : null;
    if (snap) {
      if (explicit) return err('tail and full apply to text and documents.');
      if (!ctx.model.vision) return err(`${snap.virtualPath} is an image and the current model cannot view images.`);
      const buf = ctx.blobs?.get(snap.blob);
      if (!buf) return err(`Session image ${snap.id} (${snap.virtualPath}) could not be loaded from the blob store.`);
      const size = imageSize(buf) ?? (snap.width && snap.height ? { width: snap.width, height: snap.height } : undefined);
      let diskNote = '';
      if (snap.sourcePath && snap.sourceSha256) {
        const diskAbs = resolvePath(ctx.cwd, snap.sourcePath);
        try {
          if (!fs.existsSync(diskAbs)) diskNote = ` (original file "${snap.sourcePath}" was removed from disk after this snapshot)`;
          else if (createHash('sha256').update(fs.readFileSync(diskAbs)).digest('hex') !== snap.sourceSha256) {
            diskNote = ` (note: "${snap.sourcePath}" on disk changed after this snapshot; read "${snap.sourcePath}" for the current version on disk)`;
          }
        } catch {
          /* ignore stat/read errors on moved files */
        }
      }
      if (input.region) {
        if (!size) return err(`${snap.virtualPath}: its size could not be read, so no region can be taken from it.`);
        const r = checkRegion(input.region, size);
        if (typeof r === 'string') return err(`${snap.virtualPath}: ${r}.`);
        let crop;
        try {
          crop = await imageWorker.crop(buf, snap.mediaType, r, 1600, ctx.config?.browserPath);
        } catch (e) {
          return err(`${snap.virtualPath}: ${(e as Error).message}.`);
        }
        return {
          content: `Region [${r.join(', ')}] of session image [${snap.id}]${snap.name ? ` "${snap.name}"` : ''} (${size.width}×${size.height} in all)${diskNote}, shown ${crop.scale >= 1 ? `enlarged ${+crop.scale.toFixed(2)}×` : `reduced to ${Math.round(crop.scale * 100)}%`} as ${crop.width}×${crop.height}.`,
          images: [{ type: 'image', mediaType: 'image/png', data: crop.data, name: `${snap.id} [${r.join(', ')}]`, width: crop.width, height: crop.height, region: r, sourcePath: snap.sourcePath, sourceSha256: snap.sourceSha256 }],
          display: { kind: 'file', path: snap.virtualPath, startLine: 1, lineCount: 0, totalLines: 0, preview: '', image: true, size: [size.width, size.height], region: r },
        };
      }
      const big = size && Math.max(size.width, size.height) > 1000;
      return {
        content: `Session image [${snap.id}]${snap.name ? ` "${snap.name}"` : ''} (${size ? `${size.width}×${size.height}, ` : ''}${Math.max(1, Math.round(buf.length / 1024))} KB)${diskNote} is attached.${big ? ' To look closer at a part, read it again with region: [x, y, width, height] in these pixels.' : ''}`,
        images: [
          {
            type: 'image',
            id: snap.id,
            blob: snap.blob,
            mediaType: snap.mediaType,
            data: buf.toString('base64'),
            name: snap.name ?? `${snap.id}${extForImageMediaType(snap.mediaType)}`,
            ...(size ? { width: size.width, height: size.height } : {}),
            sourcePath: snap.sourcePath,
            sourceSha256: snap.sourceSha256,
          },
        ],
        display: { kind: 'file', path: snap.virtualPath, startLine: 1, lineCount: 0, totalLines: 0, preview: '', image: true, size: size ? [size.width, size.height] : undefined },
      };
    }

    const shown = displayPath(ctx.cwd, abs);
    let st: fs.Stats;
    try {
      st = fs.statSync(abs);
    } catch {
      return err(`File not found: ${shown}.${suggest(abs, ctx.cwd)}`);
    }
    if (st.isDirectory()) {
      const entries = fs
        .readdirSync(abs, { withFileTypes: true })
        .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name))
        .map((e) => (e.isDirectory() ? `${e.name}/` : e.name));
      const list = entries.slice(0, 300);
      return {
        content: `${shown} is a directory with ${entries.length} entries:\n${fileListLabels(abs, list).join('\n')}${entries.length > list.length ? `\n… ${entries.length - list.length} more` : ''}`,
        display: { kind: 'list', title: shown, items: list, total: entries.length },
      };
    }
    const ext = path.extname(abs).toLowerCase();
    if (IMAGE_TYPES[ext]) {
      if (explicit) return err('tail and full apply to text and documents.');
      if (!ctx.model.vision) return err(`${shown} is an image and the current model cannot view images.`);
      if (st.size > MAX_RAW_INPUT_BYTES) return err(`${shown} is ${(st.size / 1048576).toFixed(0)} MB, too large to work on (limit is 40 MB).`);
      const buf = fs.readFileSync(abs);
      const declaredType = sniffImageMediaType(buf) ?? IMAGE_TYPES[ext];
      const size = imageSize(buf);
      const sourceSha256 = createHash('sha256').update(buf).digest('hex');
      ctx.files.recordRead(abs);
      const name = path.basename(abs);
      if (input.region) {
        // A part of the picture, enlarged: small text, edges and details a whole-image view scales away.
        if (!size) return err(`${shown}: its size could not be read, so no region can be taken from it.`);
        const r = checkRegion(input.region, size);
        if (typeof r === 'string') return err(`${shown}: ${r}.`);
        let crop;
        try {
          crop = await imageWorker.crop(buf, declaredType, r, 1600, ctx.config?.browserPath);
        } catch (e) {
          return err(`${shown}: ${(e as Error).message}.`);
        }
        return {
          content: `Region [${r.join(', ')}] of ${shown} (${size.width}×${size.height} in all), shown ${crop.scale >= 1 ? `enlarged ${+crop.scale.toFixed(2)}×` : `reduced to ${Math.round(crop.scale * 100)}%`} as ${crop.width}×${crop.height}.`,
          images: [{ type: 'image', mediaType: 'image/png', data: crop.data, name: `${name} [${r.join(', ')}]`, width: crop.width, height: crop.height, region: r, sourcePath: shown, sourceSha256 }],
          display: { kind: 'file', path: shown, startLine: 1, lineCount: 0, totalLines: 0, preview: '', image: true, size: [size.width, size.height], region: r },
        };
      }
      let norm;
      try {
        norm = await normalizeIngressImage(buf, declaredType, { browserPath: ctx.config?.browserPath });
      } catch (e) {
        return err(`${shown}: ${(e as Error).message}.`);
      }
      const outSize = norm.width && norm.height ? { width: norm.width, height: norm.height } : size;
      const big = outSize && Math.max(outSize.width, outSize.height) > 1000;
      const scaledNote = norm.resized && size && outSize && (size.width !== outSize.width || size.height !== outSize.height) ? ` (scaled from ${size.width}×${size.height} to ${outSize.width}×${outSize.height}, ${Math.max(1, Math.round(norm.buf.length / 1024))} KB)` : '';
      return {
        content: `Image ${shown} (${outSize ? `${outSize.width}×${outSize.height}, ` : ''}${Math.max(1, Math.round(norm.buf.length / 1024))} KB)${scaledNote} is attached.${big ? ' To look closer at a part, read it again with region: [x, y, width, height] in these pixels.' : ''}`,
        images: [
          {
            type: 'image',
            mediaType: norm.mediaType,
            data: norm.buf.toString('base64'),
            name,
            ...(outSize ? { width: outSize.width, height: outSize.height } : {}),
            sourcePath: shown,
            sourceSha256,
          },
        ],
        display: { kind: 'file', path: shown, startLine: 1, lineCount: 0, totalLines: 0, preview: '', image: true, size: outSize ? [outSize.width, outSize.height] : undefined },
      };
    }
    if (ext === '.pdf') return readPdf(abs, shown, input, ctx);
    if (MIDI_TYPES.has(ext)) {
      try {
        const { formatMidiSummary, readMidiFile } = await import('../music/midi');
        const midi = readMidiFile(abs);
        ctx.files.recordRead(abs);
        const content = formatMidiSummary(midi, shown);
        return { content, display: { kind: 'file', path: shown, startLine: 1, lineCount: countLines(content), totalLines: countLines(content), preview: content } };
      } catch (e) {
        return err(`${shown} could not be read as MIDI: ${(e as Error).message}`);
      }
    }
    if (AUDIO_TYPES.has(ext)) {
      try {
        const { analyzeAudioFile, formatAudioAnalysis, listenPage } = await import('../music/listen');
        const startSec = input.offset !== undefined ? Math.max(0, input.offset) : undefined;
        const endSec = input.offset !== undefined && input.limit !== undefined ? Math.max(startSec ?? 0, input.offset + input.limit - 1) : undefined;
        const analysis = analyzeAudioFile(abs, { startSec, endSec });
        ctx.files.recordRead(abs);
        const report = formatAudioAnalysis(analysis, shown) + `\n[To inspect a specific time window in seconds, read "${shown}:START-END", e.g. "${shown}:4-12".]`;
        let images: ImagePart[] | undefined;
        const browser = ctx.model.vision ? ctx.browser?.() : undefined;
        if (browser) {
          try {
            const page = listenPage(analysis, shown);
            const shot = await browser.paint(page.html, { width: page.width, height: page.height });
            images = [{ type: 'image', mediaType: 'image/png', data: shot.png.toString('base64'), name: `${path.basename(shown)} spectrum & chroma`, width: page.width, height: page.height, sourcePath: shown }];
          } catch {
            // Text analysis stands when headless painting is unavailable.
          }
        }
        return { content: report, images, display: { kind: 'file', path: shown, startLine: 1, lineCount: countLines(report), totalLines: countLines(report), preview: report } };
      } catch (e) {
        return err(`${shown} could not be analyzed as audio: ${(e as Error).message}`);
      }
    }
    const buf = fs.readFileSync(abs);
    let text: string;
    let legacy = '';
    let ranged = explicit || input.offset !== undefined || input.limit !== undefined || !!input.symbol;
    let start = Math.max(1, Math.floor(input.offset ?? 1));
    let limit = input.tail ?? (input.full ? Number.MAX_SAFE_INTEGER : Math.max(1, Math.floor(input.limit ?? DEFAULT_LIMIT)));
    const sheet: SheetRead = ranged ? { start, end: start + Math.min(limit, ctx.outputChars) - 1, tail: input.tail } : {};
    if (OFFICE_TYPES.has(ext)) {
      try {
        text = officeText(buf, ext, sheet);
      } catch (e) {
        return err(`${shown} could not be read as a ${ext.slice(1)} file: ${(e as Error).message}`);
      }
    } else {
      // An old Office file is binary: name the way to its text.
      const old = /^\.(?:doc|xls|ppt)$/.test(ext) ? ` LibreOffice, if installed, converts it to ${ext.slice(1)}x for read: soffice --headless --convert-to ${ext.slice(1)}x --outdir <a scratch folder> <the file>.` : '';
      if (isProbablyBinary(buf)) return err(`${shown} is a binary file (${buf.length} bytes) and is not shown.${old}`);
      // In the file's own encoding where it has one, so what is shown is what an edit will match against; a file
      // of no known encoding line by line.
      const whole = decodeFile(buf);
      text = (whole.encoding === 'unknown' ? decodeOutput(buf) : whole.text).replace(/^\ufeff/, '');
      if (whole.encoding === 'cp1252' || whole.encoding === 'gbk') legacy = `\n\n[${shown} is not UTF-8: it is ${whole.encoding === 'gbk' ? 'GBK' : 'read as Windows-1252, one byte per character'}. Edits made with the file tools keep it so; a command that rewrites it has to write the same encoding.]`;
    }
    if (ext === '.ipynb') text = renderNotebook(text);
    if (sheet.sampled) {
      ctx.files.recordRead(abs);
      return { content: truncateEnd(text, ctx.outputChars).text + '\n\n[Workbook preview. Read a document line range for exact rows, or process the workbook on disk.]' };
    }
    if (input.outline) {
      const map = outline(text, ext);
      if (map !== null) {
        ctx.files.recordRead(abs);
        const total = countLines(text);
        return {
          content: `Outline of ${shown} (${total} lines; read a range for the code):${map ? `\n${map}` : ' no definitions found.'}`,
          display: { kind: 'file', path: shown, startLine: 1, lineCount: 0, totalLines: total, preview: map.split('\n').slice(0, 80).join('\n') },
        };
      }
    }
    ctx.files.recordRead(abs);
    if (!text.length) {
      if (!buf.length) ctx.files.recordSnapshot?.(abs, ctx.callId, 1, 0, [], buf);
      return { content: `${shown} exists but is empty.`, display: { kind: 'file', path: shown, startLine: 1, lineCount: 0, totalLines: 0, preview: '' } };
    }

    const lines = text.replace(/\r\n/g, '\n').split('\n');
    if (lines[lines.length - 1] === '') lines.pop();
    const total = lines.length;
    let symbolPrefix = '', symGraph = '';
    if (input.symbol) {
      const sym = findSymbolRange(text, ext, input.symbol);
      if (!sym) {
        const map = outline(text, ext);
        return {
          content: map
            ? `[Symbol "${input.symbol}" not found in ${shown} (${total} lines). Definitions in this file:]\n${map}`
            : `[Symbol "${input.symbol}" not found in ${shown} (${total} lines); read a line range to inspect.]`,
          display: { kind: 'file', path: shown, startLine: 1, lineCount: 0, totalLines: total, preview: '' },
        };
      }
      if (sym.exact) symGraph = await lookupSymbolGraph(ctx.cwd, abs, input.symbol).catch(() => '');
      start = sym.start;
      limit = sym.end - sym.start + 1;
      ranged = true;
      if (!sym.exact) symbolPrefix = `[No declaration named "${input.symbol}" in ${shown}; showing first occurrence around line ${start}:]\n`;
    }
    if (input.tail !== undefined) start = tailStart(total, input.tail, ctx.outputChars, n => Math.max(6, String(n).length) + 1 + lines[n - 1].length, 1);
    // Record streams have no definition map. Show their shape without treating
    // every row as source the caller needs to carry through the conversation.
    const large = !ranged && !explicit && (total > OVERVIEW_OVER || text.length > 16_000);
    const structured = large && isStructuredDataFile(lines, ext);
    if (large && (structured || looksLikeRecords(lines, ext))) {
      const budget = Math.min(ctx.outputChars, structured ? 2400 : 2048);
      let count = 0;
      let length = 0;
      while (count < Math.min(total, structured ? 10 : 8) && length + lines[count].length + 8 <= budget) length += lines[count++].length + 8;
      const head = lines.slice(0, count);
      const body = count ? numberLines(head, 1, budget) : numberLines([lines[0].slice(0, Math.max(0, budget - 8))], 1, budget) + '…';
      if (count) ctx.files.recordShown(abs, ctx.callId, 1, count, total);
      const tail = structured && total > count + 3 && lines.slice(-3).every(l => l.length <= 400);
      if (tail) ctx.files.recordShown(abs, ctx.callId, total - 2, total, total);
      const coverage = (count ? `Lines 1-${count}` : 'Start of line 1 only') + (tail ? ` and ${total - 2}-${total}` : '');
      const profile = structured ? buildDataDigest(lines, ext) : null;
      return {
        content: `${body}${tail ? '\n…\n' + numberLines(lines.slice(-3), total - 2) : ''}${profile ? '\n' + profile : ''}\n\n[${coverage} of ${total}. Read a line range for exact rows or process the file on disk for all records.]${legacy}`,
        display: { kind: 'file', path: shown, startLine: 1, lineCount: count, totalLines: total, preview: body },
      };
    }
    // A large file asked for whole: its start and where everything else is defined, so the reads that follow take
    // the ranges that matter instead of the whole file riding along in every later request.
    if (input.overview && !ranged && total > OVERVIEW_OVER) {
      const wholeEarlier = !explicit && ctx.inContext && ctx.files.earlierRead(abs, 1, total, ctx.inContext);
      if (wholeEarlier) {
        const content = wholeEarlier.startsWith('m_')
          ? `${shown} lines 1-${total} have not changed since compaction and are already shown whole and numbered in the summary message at the top of your context: work from them directly.`
          : `${shown} lines 1-${total} have not changed since call ${wholeEarlier} showed them, and that output is still in your context above: work from it. (recall with call_id ${wholeEarlier} repeats it if you need it again.)`;
        return {
          content,
          display: { kind: 'file', path: shown, startLine: 1, lineCount: 0, totalLines: total, preview: '' },
        };
      }
      const rest = (outline(text, ext) ?? '').split('\n').filter((l) => Number(/^\s*(\d+)/.exec(l)?.[1] ?? 0) > OVERVIEW_HEAD);
      if (rest.length) {
        const head = lines.slice(0, OVERVIEW_HEAD);
        if (head.every(l => l.length <= 2000)) {
          ctx.files.recordShown(abs, ctx.callId, 1, OVERVIEW_HEAD, total);
          if (!OFFICE_TYPES.has(ext) && ext !== '.ipynb') ctx.files.recordSnapshot?.(abs, ctx.callId, 1, OVERVIEW_HEAD, head);
        }
        return {
          content: `${numberLines(head, 1)}\n\n[Lines 1-${OVERVIEW_HEAD} of ${total}. The rest of the file defines, by line:]\n${rest.join('\n')}\n[Read the ranges you need; a range of the whole file reads it all.]`,
          display: { kind: 'file', path: shown, startLine: 1, lineCount: OVERVIEW_HEAD, totalLines: total, preview: head.slice(0, 80).join('\n') },
        };
      }
    }
    if (start > total) return err(`${shown} has only ${total} lines; offset ${start} is past the end.`);
    // The same lines, unchanged, already in the model's context: point there instead of paying for them twice.
    const want = Math.min(total, start - 1 + limit);
    const earlier = !explicit && ctx.inContext && ctx.files.earlierRead(abs, start, want, ctx.inContext);
    if (earlier) {
      const content = earlier.startsWith('m_')
        ? `${shown} lines ${start}-${want} have not changed since compaction and are already shown whole and numbered in the summary message at the top of your context: work from them directly.`
        : `${shown} lines ${start}-${want} have not changed since call ${earlier} showed them, and that output is still in your context above: work from it. (recall with call_id ${earlier} repeats it if you need it again.)`;
      return {
        content,
        display: { kind: 'file', path: shown, startLine: start, lineCount: 0, totalLines: total, preview: '' },
      };
    }
    let slice = lines.slice(start - 1, start - 1 + limit);
    // A requested record wider than the whole tool budget needs an on-disk read.
    // Never mark a partially returned row as fully shown.
    if (ranged && lines[start - 1].length + Math.max(6, String(start).length) + 1 > ctx.outputChars) {
      return { limited: true, content: `${shown}: line ${start} exceeds the ${ctx.outputChars}-character result limit. Process this row on disk to read it whole.` };
    }
    // Render only complete lines that fit. Avoid building the rest of a very large explicit range.
    const maxWidth = ranged ? Infinity : 2000;
    const rendered: string[] = [];
    let length = 0;
    for (const line of slice) {
      const n = start + rendered.length;
      if (ranged && line.length > ctx.outputChars - length) break;
      const row = numberLines([line], n, maxWidth);
      if (length + row.length + (rendered.length ? 1 : 0) > ctx.outputChars) break;
      length += row.length + (rendered.length ? 1 : 0);
      rendered.push(row);
    }
    const body = rendered.join('\n');
    let note = input.tail !== undefined && start > Math.max(1, total - input.tail + 1) ? `\n\n[Showing final lines ${start}-${total} within the output limit.]` : '';
    if (!rendered.length) return { limited: true, content: `${shown}: line ${start} exceeds the ${ctx.outputChars}-character result limit. Process this row on disk to read it whole.` };
    const limited = rendered.length < slice.length || (input.tail !== undefined && start > Math.max(1, total - input.tail + 1));
    if (rendered.length < slice.length) {
      slice = slice.slice(0, rendered.length);
      note = `\n\n[Showing lines ${start}-${start + slice.length - 1} of ${total}; output limit reached. Continue with offset=${start + slice.length}.]`;
    } else if (start - 1 + slice.length < total) {
      note = `\n\n[Showing lines ${start}-${start + slice.length - 1} of ${total}. Use offset and limit to read further.]`;
    }
    let folded: ReturnType<typeof ctx.files.foldAgainstSnapshot>;
    if (slice.every(l => l.length <= maxWidth)) {
      const plain = !OFFICE_TYPES.has(ext) && ext !== '.ipynb';
      if (plain && !limited && !explicit && !input.outline && ctx.inContext) folded = ctx.files.foldAgainstSnapshot?.(abs, start, slice, total, ctx.inContext);
      ctx.files.recordShown(abs, ctx.callId, start, start + slice.length - 1, total, folded?.literal);
      // A future delta must reference literal text, never a chain of markers.
      const baseline = plain && buf.length <= 131_072 ? buf : undefined;
      if (plain && (!folded || baseline)) ctx.files.recordSnapshot?.(abs, ctx.callId, start, start + slice.length - 1, slice, baseline, !!folded);
    }
    return {
      limited,
      content: symbolPrefix + (folded?.content ?? body + note) + symGraph + legacy,
      display: { kind: 'file', path: shown, startLine: start, lineCount: slice.length, totalLines: total, preview: slice.slice(0, 80).join('\n') },
    };
  },
} satisfies ToolDef<ReadInput>;

/** A PDF's text, page by page; offset and limit count pages. */
async function readPdf(abs: string, shown: string, input: ReadInput, ctx: ReadContext): Promise<ReadOutput> {
  let pages: string[];
  try {
    // Loaded on first use: only sessions that read a PDF pay for the parser.
    const { getDocumentProxy, extractText } = await import('unpdf');
    // verbosity 0: the parser would otherwise print warnings into the terminal UI.
    const pdf = await getDocumentProxy(new Uint8Array(fs.readFileSync(abs)), { verbosity: 0 });
    pages = (await extractText(pdf, { mergePages: false })).text;
  } catch (e) {
    return err(`${shown} could not be read as a PDF: ${(e as Error).message}`);
  }
  ctx.files.recordRead(abs);
  const total = pages.length;
  const page = (n: number) => `--- page ${n} of ${total} ---\n${pages[n - 1].trim()}`;
  const first = total && input.tail !== undefined ? tailStart(total, input.tail, ctx.outputChars, n => page(n).length, 2) : Math.max(1, Math.floor(input.offset ?? 1));
  if (first > total) return err(`${shown} has only ${total} page${total === 1 ? '' : 's'}; offset ${first} is past the end.`);
  if (!pages.some((p) => p.trim())) {
    return err(`${shown} (${total} pages) has no text layer, so it is probably scanned. Render it to images or run OCR with a command to read it.`);
  }
  const last = Math.min(total, first - 1 + Math.max(1, Math.floor(input.limit ?? total)));
  const parts: string[] = [];
  let size = 0;
  let shownTo = first - 1;
  let clippedPage = false;
  for (let n = first; n <= last; n++) {
    const part = page(n);
    if (parts.length && size + 2 + part.length > ctx.outputChars) break;
    if ((input.full || input.tail !== undefined) && part.length > ctx.outputChars) {
      clippedPage = true;
      parts.push(`[Page ${n} exceeds the ${ctx.outputChars}-character limit. Extract this page on disk.]`);
      shownTo = n;
      break;
    }
    parts.push(part.length > ctx.outputChars ? truncateEnd(part, ctx.outputChars).text : part);
    size += part.length + (parts.length > 1 ? 2 : 0);
    shownTo = n;
  }
  const note = shownTo < total ? `\n\n[Showing pages ${first}-${shownTo} of ${total} (offset and limit count pages in a PDF). Use offset and limit to read further.]` : '';
  const body = parts.join('\n\n');
  return {
    limited: clippedPage || shownTo < last || (input.tail !== undefined && first > Math.max(1, total - input.tail + 1)),
    content: body + note,
    display: { kind: 'file', path: shown, startLine: first, lineCount: shownTo - first + 1, totalLines: total, preview: body.split('\n').slice(0, 80).join('\n') },
  };
}

export interface WriteInput {
  path: string;
  content: string;
}

export const writeTool: ToolDef<WriteInput> = {
  kind: 'write',
  readOnly: false,
  title: (i, cwd) => `Write ${displayPath(cwd, resolvePath(cwd, i.path))}`,
  async execute(input, ctx) {
    const abs = resolvePath(ctx.cwd, input.path);
    const shown = displayPath(ctx.cwd, abs);
    const existed = fs.existsSync(abs);
    if (existed && fs.statSync(abs).isDirectory()) return err(`${shown} is a directory.`);
    // Whose files these are holds for a new file too: a sub-agent's brief, or a background sub-agent's own files.
    const claimed = ctx.mayChange?.(abs);
    if (claimed) return err(claimed);
    if (existed) {
      const why = ctx.files.checkEditable(abs);
      if (why) return err(`${shown} already exists. ${why}`);
    }
    ctx.checkpoints.capture(ctx.turn, abs);
    const createdDirs = existed ? [] : snapshotMissingDirs(ctx.cwd, abs);
    const before = existed ? readText(abs) : null;
    let content = input.content;
    if (before && detectEol(before.text) === '\r\n' && !content.includes('\r\n')) content = content.replace(/\n/g, '\r\n');
    const bytes = writeText(abs, content, before?.bom ?? false, before?.encoding);
    ctx.checkpoints.written?.(ctx.turn, abs, before?.buf ?? null, bytes, ctx.sessionId);
    ctx.files.recordWrite(abs, bytes);
    if (plainReadPath(abs)) {
      const writtenLines = content.replace(/\r\n/g, '\n').split('\n');
      if (writtenLines[writtenLines.length - 1] === '') writtenLines.pop();
      if (writtenLines.length >= 20 && writtenLines.every((l) => l.length <= 2000)) {
        ctx.files.recordSnapshot?.(abs, ctx.callId, 1, writtenLines.length, writtenLines);
      }
    }
    const diff = makeDiff(shown, before?.buf ?? null, bytes, existed ? 'update' : 'add');
    const problems = await syntaxCheck(abs, content);
    const refNote = existed && before && !problems.length ? await checkBrokenReferences(ctx.cwd, abs, before.text, content, unreadOptions(ctx)) : '';
    const layoutNote = workspaceLayoutNote(ctx.cwd, abs, !existed, createdDirs);
    return {
      content: `${existed ? 'Updated' : 'Created'} ${shown} (${countLines(content)} lines).${formatDiagnostics(shown, problems)}${refNote}${documentNote(abs, content, ctx.checkpoints as object | undefined)}${layoutNote}`,
      display: { kind: 'diff', files: [diff] },
    };
  },
};

export interface EditInput {
  path: string;
  old: string;
  new: string;
  all?: boolean;
  /** Several replacements in one file, applied in order; those that match are written, one that does not is named. */
  edits?: { old: string; new: string; all?: boolean }[];
  /** Require a prior read (the str_replace profile does; apply_patch style profiles do not). */
  requireRead?: boolean;
}

const COMPACT_SPAN_THRESHOLD = 14;
const COMPACT_EDGE_LINES = 4;

function formatEditedSpan(lines: string[], from: number, to: number, compact: boolean): string {
  const count = to - from + 1;
  if (!compact || count <= COMPACT_SPAN_THRESHOLD) {
    return numberLines(lines.slice(from - 1, to), from);
  }
  const head = numberLines(lines.slice(from - 1, from - 1 + COMPACT_EDGE_LINES), from);
  const tailStart = to - COMPACT_EDGE_LINES + 1;
  const tail = numberLines(lines.slice(tailStart - 1, to), tailStart);
  return `${head}\n    … (${count - COMPACT_EDGE_LINES * 2} lines written as given) …\n${tail}`;
}

export function firstChangedLine(beforeLf: string, afterLf: string): number {
  const len = Math.min(beforeLf.length, afterLf.length);
  let line = 1;
  let i = 0;
  for (; i < len && beforeLf.charCodeAt(i) === afterLf.charCodeAt(i); i++) {
    if (beforeLf.charCodeAt(i) === 10) line++;
  }
  return i === beforeLf.length && i === afterLf.length ? line + 1 : line;
}

/** The changed regions of a file after several edits, numbered as the file now reads, with a little context. */
export function changedRegions(before: string, after: string, compact = false): string {
  const patch = structuredPatch('a', 'b', before, after, undefined, undefined, { context: 2 } as never) as { hunks: { newStart: number; newLines: number }[] } | undefined;
  const lines = after.split('\n');
  return (patch?.hunks ?? [])
    .slice(0, 6)
    .map((h) => formatEditedSpan(lines, h.newStart, h.newLines > 0 ? h.newStart + h.newLines - 1 : h.newStart, compact))
    .join('\n…\n');
}

export function staleEdit(ctx: ToolContext, abs: string, requireRead: boolean): string | null {
  if (!requireRead && !ctx.files.lastTouch?.(abs)) return null;
  const why = ctx.files.checkEditable(abs);
  return why?.startsWith('File was modified since it was last read')
    ? ctx.files.syncExternalDelta?.(abs, displayPath(ctx.cwd, abs)) ?? why : why;
}

export const editTool: ToolDef<EditInput> = {
  kind: 'edit',
  readOnly: false,
  title: (i, cwd) => `Edit ${displayPath(cwd, resolvePath(cwd, i.path))}`,
  async execute(input, ctx) {
    const abs = resolvePath(ctx.cwd, input.path);
    const shown = displayPath(ctx.cwd, abs);
    if (!fs.existsSync(abs)) {
      if (!input.old && !input.edits?.length) return writeTool.execute({ path: input.path, content: input.new }, ctx);
      return err(`File not found: ${shown}.${suggest(abs, ctx.cwd)}`);
    }
    // A sub-agent's file limits hold whether or not this tool set asks for a read first (Favilla's own does not, and
    // its edit used to skip them).
    const refused = ctx.mayChange?.(abs);
    if (refused) return err(refused);
    const why = staleEdit(ctx, abs, input.requireRead !== false);
    if (why) return err(why);
    const { text, bom, encoding, buf } = readText(abs);
    const eol = detectEol(text);
    const lf = text.replace(/\r\n/g, '\n');
    // Text that already reads as asked is done, not an error (23 of 78 failed edits in the evals were these).
    const already = (o: string, n: string, content: string) => o.replace(/\r\n/g, '\n') === n.replace(/\r\n/g, '\n') && !!o && content.includes(o.replace(/\r\n/g, '\n'));
    if (input.edits?.length) {
      // The edits that match are written; one that does not is named, to be sent again alone (one bad edit used to
      // throw the whole batch away, and the model sent every edit again).
      let content = lf;
      const missed: string[] = [];
      let applied = 0;
      let allExact = true;
      for (const [i, e] of input.edits.entries()) {
        if (already(e.old, e.new, content)) continue;
        const r = applyReplace(content, e.old, e.new, !!e.all);
        if (!r.ok) {
          missed.push(`Edit ${i + 1} of ${input.edits.length}: ${r.error}`);
          continue;
        }
        if (r.strategy !== 'exact') allExact = false;
        content = r.content;
        applied++;
      }
      if (!applied) return missed.length ? err(`${missed.join('\n')}\nNothing was written.`) : { content: `${shown} already reads as these edits ask: nothing to change.` };
      ctx.checkpoints.capture(ctx.turn, abs);
      const out = eol === '\r\n' ? content.replace(/\n/g, '\r\n') : content;
      const hadCoverage = ctx.files.hasCurrentCoverage(abs, buf);
      const bytes = writeText(abs, out, bom, encoding);
      ctx.checkpoints.written?.(ctx.turn, abs, buf, bytes, ctx.sessionId);
      if (hadCoverage) ctx.files.recordEdit(abs, firstChangedLine(lf, content), countLines(content), true, bytes);
      else ctx.files.recordWrite(abs, bytes);
      const diff = makeDiff(shown, buf, bytes, 'update');
      const head = missed.length ? `${missed.join('\n')}\nThe other ${applied} edit${applied === 1 ? ' was' : 's were'} written; send only the edit${missed.length === 1 ? '' : 's'} above again, corrected, against the file as it is now.\n\n` : '';
      const problems = await syntaxCheck(abs, out);
      const refNote = !problems.length ? await checkBrokenReferences(ctx.cwd, abs, lf, content, unreadOptions(ctx)) : '';
      const compact = allExact && missed.length === 0 && problems.length === 0;
      return {
        content: `${head}The file ${shown} has been updated (${applied} edit${applied === 1 ? '' : 's'}). The changed regions now read:\n${changedRegions(lf, content, compact)}${formatDiagnostics(shown, problems)}${refNote}`,
        display: { kind: 'diff', files: [diff] },
      };
    }
    if (already(input.old, input.new, lf)) return { content: `${shown} already reads that way: nothing to change.` };
    const result = applyReplace(lf, input.old, input.new, !!input.all);
    if (!result.ok) return err(result.error);
    ctx.checkpoints.capture(ctx.turn, abs);
    const out = eol === '\r\n' ? result.content.replace(/\n/g, '\r\n') : result.content;
    const hadCoverage = ctx.files.hasCurrentCoverage(abs, buf);
    const lines = result.content.split('\n');
    const bytes = writeText(abs, out, bom, encoding);
    ctx.checkpoints.written?.(ctx.turn, abs, buf, bytes, ctx.sessionId);
    if (hadCoverage) ctx.files.recordEdit(abs, firstChangedLine(lf, result.content), lines.length, true, bytes);
    else ctx.files.recordWrite(abs, bytes);
    const diff = makeDiff(shown, buf, bytes, 'update');
    const problems = await syntaxCheck(abs, out);
    const refNote = !problems.length ? await checkBrokenReferences(ctx.cwd, abs, lf, result.content, unreadOptions(ctx)) : '';
    const compact = result.strategy === 'exact' && problems.length === 0;
    const snippets = result.ranges.slice(0, 3).map((r) => {
      const from = Math.max(1, r.start - 3);
      const to = Math.min(lines.length, r.end + 3);
      return formatEditedSpan(lines, from, to, compact);
    });
    const more = result.ranges.length > 3 ? `\n… and ${result.ranges.length - 3} more replacements` : '';
    const how = result.strategy === 'exact' ? '' : ` (matched ignoring ${result.strategy === 'indentation' ? 'indentation, which was adjusted' : result.strategy === 'unescaped' ? 'escaping' : 'whitespace differences'})`;
    return {
      content: `The file ${shown} has been updated${how}. The edited region now reads:\n${snippets.join('\n…\n')}${more}${formatDiagnostics(shown, problems)}${refNote}${documentNote(abs, out, ctx.checkpoints as object | undefined)}`,
      display: { kind: 'diff', files: [diff] },
    };
  },
};
