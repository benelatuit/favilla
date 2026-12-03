import type { DiffFile } from './types';

/**
 * What the file view knows of a text file besides its lines: how it can be shown other than as source (rendered
 * Markdown, an SVG drawn, JSON laid out, a table of CSV), what it weighs, where a search finds its words and where
 * this session changed it. All of it plain functions of the text, so the view only draws.
 */

export type PreviewKind = 'markdown' | 'svg' | 'json' | 'table' | 'html';

const ext = (path: string) => /\.([a-z0-9]+)$/i.exec(path)?.[1]?.toLowerCase() ?? '';

/** The other way a file can be shown, by its name; null for a file shown only as source. */
export function previewKindOf(path: string): PreviewKind | null {
  switch (ext(path)) {
    case 'md':
    case 'mdx':
    case 'markdown':
      return 'markdown';
    case 'svg':
      return 'svg';
    case 'json':
    case 'jsonc':
    case 'webmanifest':
      return 'json';
    case 'csv':
    case 'tsv':
      return 'table';
    case 'html':
    case 'htm':
      return 'html';
    default:
      return null;
  }
}

/**
 * The view a file opens in. Its source, as it always was, unless the reader chose the preview for this sort of file
 * earlier, and never for a page, whose scripts run only when the reader asks for its preview each time (sandboxed),
 * nor for a file opened at a line, which is marked in the source.
 */
export function openingMode(kind: PreviewKind | null, at: { line?: number; chosen?: 'code' | 'preview' } = {}): 'code' | 'preview' {
  if (!kind || kind === 'html' || at.line) return 'code';
  return at.chosen ?? 'code';
}

const LANGUAGES: Record<string, string> = {
  ts: 'TypeScript', tsx: 'TSX', mts: 'TypeScript', cts: 'TypeScript', js: 'JavaScript', jsx: 'JSX', mjs: 'JavaScript', cjs: 'JavaScript',
  py: 'Python', rs: 'Rust', go: 'Go', java: 'Java', kt: 'Kotlin', swift: 'Swift', rb: 'Ruby', php: 'PHP', cs: 'C#', c: 'C', h: 'C',
  cpp: 'C++', cc: 'C++', hpp: 'C++', lua: 'Lua', dart: 'Dart', scala: 'Scala', sh: 'Shell', bash: 'Shell', zsh: 'Shell', ps1: 'PowerShell',
  md: 'Markdown', mdx: 'MDX', markdown: 'Markdown', json: 'JSON', jsonc: 'JSON', webmanifest: 'JSON', yml: 'YAML', yaml: 'YAML',
  toml: 'TOML', ini: 'INI', xml: 'XML', svg: 'SVG', html: 'HTML', htm: 'HTML', css: 'CSS', scss: 'SCSS', less: 'Less', vue: 'Vue',
  svelte: 'Svelte', sql: 'SQL', csv: 'CSV', tsv: 'TSV', txt: 'Text', log: 'Log', dockerfile: 'Dockerfile', graphql: 'GraphQL',
};

/** A file's language as people name it, for the strip under its name; null when its name does not say. */
export function languageOf(path: string): string | null {
  const name = path.split(/[\\/]/).pop() ?? path;
  if (/^dockerfile$/i.test(name)) return 'Dockerfile';
  if (/^makefile$/i.test(name)) return 'Makefile';
  const e = ext(name);
  return LANGUAGES[e] ?? (e && e.length <= 6 ? e.toUpperCase() : null);
}

/** The text's size in bytes as UTF-8, as it is on disk (line ends aside). */
export function byteSize(text: string): number {
  return new TextEncoder().encode(text).length;
}

/** Bytes for the strip: exact below a kilobyte, where "0 KB" would say nothing. */
export function sizeLabel(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KB`;
  return `${(n / 1024 ** 2).toFixed(1)} MB`;
}

export interface Table {
  rows: string[][];
  /** Rows in the file, the header among them. */
  total: number;
  /** Columns that hold only numbers below the header, set right as figures are. */
  numeric: boolean[];
  columns: number;
}

/** At most this many rows of a table are drawn; the view says how many more there are. */
export const TABLE_ROWS = 200;

/**
 * A CSV or TSV file as rows of cells: quoted cells may hold the separator, doubled quotes and line breaks. The header
 * and the first `max` rows under it are kept, though all are counted.
 */
export function parseTable(text: string, sep: ',' | '\t', max = TABLE_ROWS): Table {
  const rows: string[][] = [];
  let total = 0;
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  const endRow = () => {
    row.push(cell);
    cell = '';
    // A blank line between rows is no row.
    if (!(row.length === 1 && row[0] === '')) {
      if (rows.length <= max) rows.push(row);
      total++;
    }
    row = [];
  };
  for (; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') (cell += '"'), i++;
      else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"' && cell === '') quoted = true;
    else if (c === sep) row.push(cell), (cell = '');
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      endRow();
    } else cell += c;
  }
  if (cell !== '' || row.length) endRow();
  const columns = rows.reduce((n, r) => Math.max(n, r.length), 0);
  const numeric = Array.from({ length: columns }, (_, c) => {
    let any = false;
    for (let r = 1; r < rows.length; r++) {
      const v = rows[r][c]?.trim();
      if (!v) continue;
      if (!/^[-+]?(?:\d{1,3}(?:,\d{3})+|\d+)?(?:\.\d+)?(?:e[-+]?\d+)?%?$/i.test(v) || !/\d/.test(v)) return false;
      any = true;
    }
    return any;
  });
  return { rows, total, numeric, columns };
}

export const tableSeparator = (path: string): ',' | '\t' => (ext(path) === 'tsv' ? '\t' : ',');

export type JsonView = { ok: true; text: string } | { ok: false; error: string };

/** Comments and trailing commas taken out of JSONC, strings left as they are. */
function stripJsonc(text: string): string {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      const start = i;
      for (i++; i < text.length && text[i] !== '"'; i++) if (text[i] === '\\') i++;
      out += text.slice(start, i + 1);
    } else if (c === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++;
      out += '\n';
    } else if (c === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end < 0 ? text.length : end + 1;
    } else out += c;
  }
  return out.replace(/,(\s*[}\]])/g, '$1');
}

/** JSON laid out two spaces an indent, one written on a single line included; where it does not parse, the parser's words. */
export function formatJson(text: string): JsonView {
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  let value: unknown;
  try {
    value = JSON.parse(src);
  } catch (e) {
    try {
      value = JSON.parse(stripJsonc(src));
    } catch {
      return { ok: false, error: (e as Error).message };
    }
  }
  return { ok: true, text: JSON.stringify(value, null, 2) };
}

export interface SvgSize {
  width?: number;
  height?: number;
}

const length = (v?: string) => {
  const m = v && /^\s*([\d.]+)\s*(px)?\s*$/.exec(v);
  return m ? Number(m[1]) : undefined;
};

/** An SVG's own size: its width and height in pixels, else its viewBox's. */
export function svgSize(text: string): SvgSize {
  const tag = /<svg\b[^>]*>/i.exec(text)?.[0];
  if (!tag) return {};
  const attr = (n: string) => new RegExp(`\\s${n}\\s*=\\s*["']([^"']*)["']`, 'i').exec(tag)?.[1];
  const box = attr('viewBox')?.trim().split(/[\s,]+/).map(Number);
  const vb = box?.length === 4 && box.every((n) => Number.isFinite(n)) ? { width: box[2], height: box[3] } : undefined;
  const width = length(attr('width')) ?? vb?.width;
  const height = length(attr('height')) ?? vb?.height;
  return { ...(width && { width }), ...(height && { height }) };
}

export interface Match {
  /** Index of the line, from 0. */
  line: number;
  start: number;
  end: number;
}

/** More matches than this are not marked: the count says "1000+" and the search stays quick. */
export const MAX_MATCHES = 1000;

/** Where `query` is in the lines, case aside unless the query has a capital (as editors' smart case). */
export function findMatches(lines: readonly string[], query: string, max = MAX_MATCHES): Match[] {
  if (!query) return [];
  const cased = query !== query.toLowerCase();
  const q = cased ? query : query.toLowerCase();
  const out: Match[] = [];
  for (let l = 0; l < lines.length && out.length < max; l++) {
    const text = cased ? lines[l] : lines[l].toLowerCase();
    for (let at = text.indexOf(q); at >= 0 && out.length < max; at = text.indexOf(q, at + q.length)) out.push({ line: l, start: at, end: at + q.length });
  }
  return out;
}

/** `:120` in the find box: the line to go to, from 1; null for anything else. */
export function parseLineJump(query: string): number | null {
  const m = /^\s*:\s*(\d+)\s*$/.exec(query);
  return m ? Math.max(1, Number(m[1])) : null;
}

/** The match to go to first: the first at or after `line`, so a search starts where the reader is. */
export function firstFrom(matches: readonly Match[], line: number): number {
  const i = matches.findIndex((m) => m.line >= line);
  return i < 0 ? 0 : i;
}

const samePath = (a: string, b: string) => {
  const x = a.replace(/\\/g, '/').toLowerCase();
  const y = b.replace(/\\/g, '/').toLowerCase();
  return x === y || x.endsWith(`/${y}`) || y.endsWith(`/${x}`);
};

/**
 * The lines this session changed in a file (from 1), top to bottom: the lines its edits added, found in the file as it
 * is now. An edit a later one overwrote, whose lines are no longer there, is left out; a run that only took lines away
 * is placed where they were.
 */
export function changedLines(lines: readonly string[], diffs: readonly DiffFile[], path: string): number[] {
  const changed = new Set<number>();
  for (const d of diffs) {
    if (d.binary || d.op === 'delete' || !(samePath(d.movedTo ?? d.path, path))) continue;
    let n = 0;
    let removedAt = 0;
    for (const raw of d.patch.split('\n')) {
      const h = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
      if (h) {
        n = Number(h[1]);
        removedAt = 0;
        continue;
      }
      if (!n || raw.startsWith('+++') || raw.startsWith('---')) continue;
      const c = raw[0];
      if (c === '+') {
        // Only where the line still reads as the edit left it, or one or two lines off (a later edit above it).
        const text = raw.slice(1);
        for (const k of [n, n - 1, n + 1, n - 2, n + 2]) {
          if (k >= 1 && k <= lines.length && lines[k - 1] === text) {
            changed.add(k);
            break;
          }
        }
        n++;
        removedAt = 0;
      } else if (c === '-') {
        if (!removedAt) removedAt = n;
      } else {
        if (removedAt && removedAt <= lines.length) changed.add(Math.max(1, removedAt));
        removedAt = 0;
        n++;
      }
    }
  }
  return [...changed].sort((a, b) => a - b);
}
