import fs from 'node:fs';
import path from 'node:path';
import { outsideArgs, searchAlternates } from '../guard/local-paths';
import { displayPath, isWindows, resolvePath } from '../util/paths';
import { fileListLabels } from '../util/file-list';
import { decodeFile, encode1252, encodeGbk, isProbablyBinary, truncateEnd, type TextEncoding } from '../util/text';
import { newestFirstAsync, runRipgrep, SEARCH_LIMIT_MS, type RgResult } from './ripgrep';
import { mapConcurrent } from '../util/async';
import type { ToolDef } from './types';

const EXCLUDES = ['!.git', '!node_modules', '!.venv', '!venv', '!__pycache__', '!.next', '!.turbo', '!.cache'];

/** rg understands nested alternates. Only separators outside a glob start another filter. */
export function splitGlobs(text: string): string[] {
  if (!/[,\s]/.test(text)) return [text];
  const result: string[] = [];
  let start = 0, depth = 0, bracket = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '\\') i++;
    else if (c === '[') bracket = true;
    else if (c === ']') bracket = false;
    else if (!bracket && c === '{') depth++;
    else if (!bracket && c === '}') depth = Math.max(0, depth - 1);
    else if (!bracket && !depth && /[,\s]/.test(c)) {
      if (start < i) result.push(text.slice(start, i));
      start = i + 1;
    }
  }
  if (start < text.length) result.push(text.slice(start));
  return result;
}

export function searchPaths(cwd: string, raw = '.', confined = false): string[] | string {
  const denied = confined && outsideArgs({ path: raw }, cwd, cwd);
  if (denied) return `Path outside workspace: ${denied}`;
  const paths = raw.includes('{') && fs.existsSync(resolvePath(cwd, raw)) ? [raw] : searchAlternates(raw);
  if (!paths) return 'Too many search paths. Narrow the alternates.';
  for (const s of paths) if (!fs.existsSync(resolvePath(cwd, s))) return `Path not found: ${s}`;
  return paths;
}

function deniedOnly(r: RgResult): boolean {
  return r.code === 2 && r.stderr.trim().split(/\r?\n/).every(l => /^rg: .+(?:\(os error 5\)|Access is denied\.?)$/i.test(l));
}

function excludeArgs(searchPath: string): string[] {
  // Searching inside an excluded folder on purpose: do not exclude it.
  return EXCLUDES.filter((g) => !searchPath.replace(/\\/g, '/').split('/').includes(g.slice(1))).flatMap((g) => ['--glob', g]);
}

function slash(s: string): string {
  return isWindows ? s.replace(/\\/g, '/') : s;
}

export interface GrepInput {
  pattern: string;
  path?: string;
  glob?: string;
  type?: string;
  mode?: 'content' | 'files' | 'files_with_matches' | 'count';
  ignoreCase?: boolean;
  before?: number;
  after?: number;
  context?: number;
  lineNumbers?: boolean;
  limit?: number;
  multiline?: boolean;
  /** Content results under one heading per file instead of the path on every line. */
  grouped?: boolean;
}

const LEGACY: { label: string; encoding: TextEncoding; name: string; holds: (text: string) => boolean }[] = [
  { label: 'windows-1252', encoding: 'cp1252', name: 'Windows-1252', holds: (t) => !!encode1252(t) },
  { label: 'gbk', encoding: 'gbk', name: 'GBK', holds: (t) => !!encodeGbk(t) },
];

/**
 * The same search in the files that are not UTF-8. rg reads every file as UTF-8, so a pattern with a character above
 * ASCII never matched in a Windows-1252 or GBK file ("Straße" has ß as one byte there) and the answer looked
 * complete: a string found in the code and not in the legacy files that hold it too. For each encoding that can
 * hold the pattern's characters rg names the files that match when read that way; those that really are in that
 * encoding (a UTF-8 file read as Windows-1252 matches by accident) are searched again as the request asked.
 */
async function legacySearch(common: string[], shape: string[], pattern: string, where: string[], listOnly: boolean, cwd: string, signal: AbortSignal): Promise<{ out: string[]; files: string[]; note: string } | null> {
  const above = [...pattern].filter((ch) => ch.codePointAt(0)! > 0x7f).join('');
  if (!above) return null;
  const out: string[] = [];
  const all: string[] = [];
  const said: string[] = [];
  const encodings = LEGACY.filter(e => e.holds(above));
  if (!encodings.length) return null;
  const probes = await Promise.all(encodings.map(async enc => {
    const listed = await runRipgrep([...common, '-E', enc.label, '--files-with-matches', '-e', pattern, '--', ...where], cwd, signal);
    return { enc, candidates: listed.code === 0 ? listed.stdout.split(/\r?\n/).filter(Boolean).slice(0, 400) : [] };
  }));
  // Share the I/O budget across probes: a crowded first encoding mustn't starve the next.
  const candidates = new Set<string>();
  for (let i = 0; i < Math.max(...probes.map(p => p.candidates.length)) && candidates.size < 400; i++) {
    for (const probe of probes) if (probe.candidates[i] && candidates.size < 400) candidates.add(probe.candidates[i]);
  }
  const detected = new Map(await mapConcurrent([...candidates], 16, async file => {
    const abs = path.resolve(cwd, file);
    let encoding: TextEncoding | undefined;
    try {
      if ((await fs.promises.stat(abs)).size <= 4 * 1024 * 1024) {
        const buf = await fs.promises.readFile(abs);
        if (!isProbablyBinary(buf)) encoding = decodeFile(buf).encoding;
      }
    } catch { /* A candidate may disappear between the probe and the read. */ }
    return [file, encoding] as const;
  }));
  for (const { enc, candidates } of probes) {
    const files = candidates.filter(f => detected.get(f) === enc.encoding).slice(0, 60);
    if (!files.length) continue;
    if (listOnly) out.push(files.join('\n'));
    else {
      const again = await runRipgrep([...common, ...shape, '-E', enc.label, '--regexp', pattern, '--', ...files], cwd, signal);
      if (!again.stdout.trim()) continue;
      out.push(again.stdout.replace(/\s+$/, ''));
    }
    all.push(...files);
    said.push(`${files.map((f) => slash(f.replace(/^\.[\\/]/, ''))).slice(0, 6).join(', ')}${files.length > 6 ? ` and ${files.length - 6} more` : ''} ${files.length === 1 ? 'is' : 'are'} ${enc.name}`);
  }
  return all.length ? { out, files: all, note: `Not UTF-8: ${said.join('; ')}.` } : null;
}

/** rg's output without what it said of `files`, whose own search follows: a path's lines, or its block under a heading. */
function withoutFiles(stdout: string, files: string[], grouped: boolean): string {
  const drop = new Set(files);
  if (grouped) {
    return stdout
      .replace(/\s+$/, '')
      .split(/\r?\n\r?\n/)
      .filter((block) => block && !drop.has(block.split(/\r?\n/)[0]))
      .join('\n\n');
  }
  return stdout
    .split(/\r?\n/)
    .filter((l) => l && !files.some((f) => l === f || (l.startsWith(f) && /^[:-]/.test(l.slice(f.length)))))
    .join('\n');
}

const LOW_SIGNAL_SEARCH_PATH = /(?:^|\/)(?:fixtures?|__fixtures__|mocks?|__mocks__|__snapshots__|testdata|vendor|dist|build|coverage|out|\.next)(?:\/|$)|\.min\.(?:js|css)$|(?:^|\/)package-lock\.json$/i;

/** rg --heading output: a path, its numbered lines, a blank line before the next path. */
function groupedResult(stdout: string, limit: number, lineNumbers: boolean): { body: string; matches: number; files: number; shown: number; preview: string[] } {
  const all = stdout.replace(/\s+$/, '').split(/\r?\n/);
  const isMatch = (l: string) => /^\d+:/.test(l);
  const isLine = (l: string) => /^\d+[:-]/.test(l) || l === '--';
  const blocks: { file: string; lines: string[]; matches: number }[] = [];
  let cur: { file: string; lines: string[]; matches: number } | null = null;
  for (const l of all) {
    if (!l) {
      cur = null;
      continue;
    }
    if (!isLine(l)) {
      cur = { file: slash(l.replace(/^\.[\\/]/, '')), lines: [], matches: 0 };
      blocks.push(cur);
    } else if (cur) {
      cur.lines.push(l);
      if (isMatch(l)) cur.matches++;
    }
  }
  const matches = blocks.reduce((n, b) => n + b.matches, 0);
  const files = blocks.length;
  // When matches exceed `limit` across 3+ files, rank primary source files ahead of fixture/snapshot/dist noise and
  // cap per-file match lines so a single noisy 300-hit file never drowns out the other matching modules.
  const ordered = files >= 3 && matches > limit
    ? [...blocks].sort((a, b) => Number(LOW_SIGNAL_SEARCH_PATH.test(a.file)) - Number(LOW_SIGNAL_SEARCH_PATH.test(b.file)))
    : blocks;
  const perFileCap = files >= 3 && matches > limit
    ? Math.max(8, Math.ceil(limit / Math.min(files, 6)))
    : limit;
  const rendered: string[] = [];
  const preview: string[] = [];
  let shown = 0;
  for (const b of ordered) {
    if (shown >= limit) break;
    const budget = Math.min(perFileCap, limit - shown);
    const bodyLines: string[] = [];
    let fileShown = 0;
    for (const rawLine of b.lines) {
      const m = isMatch(rawLine);
      if (m && fileShown >= budget) break;
      const fmt = lineNumbers ? rawLine : rawLine.replace(/^\d+[:-]/, '');
      bodyLines.push(fmt);
      if (m) fileShown++;
    }
    while (bodyLines.length && bodyLines[bodyLines.length - 1] === '--') bodyLines.pop();
    if (!bodyLines.length) continue;
    shown += fileShown;
    const omitted = b.matches - fileShown;
    if (omitted > 0) bodyLines.push(`… (+${omitted} more match${omitted === 1 ? '' : 'es'} in ${b.file}; search path="${b.file}" for all)`);
    const section = [b.file, ...bodyLines];
    rendered.push(section.join('\n'));
    for (const s of section) {
      if (preview.length >= 60) break;
      preview.push(s);
    }
  }
  return { body: rendered.join('\n\n'), matches, files, shown, preview };
}

export const grepTool: ToolDef<GrepInput> = {
  kind: 'grep',
  readOnly: true,
  title: (i) => `Search "${i.pattern}"${i.path ? ` in ${i.path}` : ''}${i.glob ? ` (${i.glob})` : ''}`,
  async execute(input, ctx) {
    const targets = searchPaths(ctx.cwd, input.path, ctx.config?.confine);
    if (typeof targets === 'string') return { content: targets, isError: true };
    const mode = input.mode === 'files_with_matches' ? 'files' : input.mode ?? 'files';
    const grouped = !!input.grouped && mode === 'content';
    // What to search, then how the result is laid out: the search of files that are not UTF-8 takes the first as it is.
    const common = ['--color=never', '--no-messages', '--with-filename', grouped ? '--heading' : '--no-heading', '--hidden', '--max-columns=500', '--max-columns-preview', ...excludeArgs(input.path ?? '')];
    if (input.ignoreCase) common.push('-i');
    if (input.multiline) common.push('-U', '--multiline-dotall');
    if (input.glob) for (const g of splitGlobs(input.glob)) common.push('--glob', g);
    if (input.type) common.push('--type', input.type);
    const shape: string[] = [];
    if (mode === 'files') shape.push('-l');
    else if (mode === 'count') shape.push('-c');
    else {
      shape.push('-n'); // Parse match/context boundaries before optionally hiding line numbers.
      if (input.context) shape.push('-C', String(input.context));
      else {
        if (input.before) shape.push('-B', String(input.before));
        if (input.after) shape.push('-A', String(input.after));
      }
    }
    const where = targets.map(p => displayPath(ctx.cwd, resolvePath(ctx.cwd, p)));
    const args = [...common, ...shape, '--regexp', input.pattern, '--', ...where];
    let r = await runRipgrep(args, ctx.cwd, ctx.signal);
    // A pattern copied from code is often not a regular expression at all (interface{}, f(x, a[i): rather than
    // answer with a parse error and wait to be asked again, search for it as it is written and say so.
    let plain = '';
    if (r.code === 2 && /regex parse error/.test(r.stderr)) {
      const literal = [...args];
      literal.splice(literal.lastIndexOf('--regexp'), 0, '--fixed-strings');
      r = await runRipgrep(literal, ctx.cwd, ctx.signal);
      plain = `"${input.pattern}" is not a valid regular expression, so it was searched as plain text.`;
    }
    const denied = deniedOnly(r) ? 'Some paths could not be read: access denied.' : '';
    if (denied) r.code = r.stdout.trim() ? 0 : 1;
    let notUtf8 = '';
    if (r.code === 0 || r.code === 1) {
      const legacy = await legacySearch(plain ? [...common, '--fixed-strings'] : common, shape, input.pattern, where, mode === 'files', ctx.cwd, ctx.signal);
      if (legacy) {
        const kept = withoutFiles(r.stdout, legacy.files, grouped);
        r = { ...r, code: 0, stdout: [...(kept ? [kept] : []), ...legacy.out].join(grouped ? '\n\n' : '\n') };
        notUtf8 = legacy.note;
      }
    }
    const stopped = r.timedOut ? `The search stopped after ${SEARCH_LIMIT_MS / 1000} s; search a narrower path or glob.` : denied;
    if (r.code === 1 || (!r.stdout.trim() && r.code === 0)) {
      return { content: `No matches for ${plain ? `the plain text "${input.pattern}"` : `/${input.pattern}/`}${input.path ? ` in ${input.path}` : ''}.${plain ? ' It is not a valid regular expression, so it was searched as it is written.' : ''}${stopped ? ` ${stopped}` : ''}`, display: { kind: 'search', pattern: input.pattern, path: input.path ?? '.', matches: 0, files: 0, preview: '' } };
    }
    if (r.code !== 0 && r.code !== null) return { content: `Search failed: ${r.stderr.trim() || `rg exited with ${r.code}`}`, isError: true };
    if (grouped) {
      const g = groupedResult(r.stdout, input.limit ?? 300, input.lineNumbers !== false);
      const cut = truncateEnd(g.body, ctx.outputChars);
      const partial = g.shown < g.matches || cut.truncated || r.truncated;
      const header = `${g.matches} matching line${g.matches === 1 ? '' : 's'} in ${g.files} file${g.files === 1 ? '' : 's'}${partial ? ` (showing ${g.shown}; narrow the path, glob or pattern for the rest)` : ''}:`;
      return {
        content: `${plain ? `[${plain}]\n` : ''}${header}\n${cut.text}${notUtf8 ? `\n\n[${notUtf8}]` : ''}${stopped ? `\n[${stopped}]` : ''}`,
        display: { kind: 'search', pattern: input.pattern, path: input.path ?? '.', matches: g.matches, files: g.files, preview: g.preview.join('\n') },
      };
    }
    let lines = r.stdout.split(/\r?\n/).filter(Boolean).map((l) => slash(l.replace(/^\.[\\/]/, '')));
    if (mode === 'files') lines = await newestFirstAsync(lines.slice(0, 5000), ctx.cwd);
    const total = lines.length;
    let matches = mode === 'count' ? lines.reduce((n, l) => n + Number(/:(\d+)$/.exec(l)?.[1] ?? 0), 0) : total;
    let files = total;
    if (mode === 'content') {
      const paths = new Set<string>();
      matches = 0;
      lines = lines.map(line => {
        const fields = /^(.*?)([:-])\d+\2/.exec(line);
        if (!fields) return line;
        paths.add(fields[1]);
        if (fields[2] === ':') matches++;
        return input.lineNumbers === false ? fields[1] + fields[2] + line.slice(fields[0].length) : line;
      });
      files = paths.size;
    }
    const limit = input.limit ?? (mode === 'content' ? 300 : 200);
    lines = lines.slice(0, limit);
    let body = lines.join('\n');
    const cut = truncateEnd(body, ctx.outputChars);
    body = cut.text;
    const notes: string[] = [];
    if (total > limit || cut.truncated || r.truncated) notes.push(`Showing ${Math.min(limit, total)} of ${total}${r.truncated ? '+' : ''} results; narrow the search (path, glob, a more specific pattern) to see the rest.`);
    if (plain) notes.push(plain);
    if (stopped) notes.push(stopped);
    if (notUtf8) notes.push(notUtf8);
    const header = mode === 'files' ? `${total} file${total === 1 ? '' : 's'} match (newest first):` : mode === 'count' ? 'Matches per file:' : '';
    return {
      content: `${header ? `${header}\n` : ''}${body}${notes.length ? `\n\n[${notes.join(' ')}]` : ''}`,
      display: { kind: 'search', pattern: input.pattern, path: input.path ?? '.', matches, files, preview: lines.slice(0, 60).join('\n') },
    };
  },
};

export interface GlobInput {
  pattern: string;
  listAll?: boolean;
  ignoreCase?: boolean;
  limit?: number;
  path?: string;
}

export const globTool: ToolDef<GlobInput> = {
  kind: 'glob',
  readOnly: true,
  title: (i) => `Find ${i.pattern}${i.path ? ` in ${i.path}` : ''}`,
  async execute(input, ctx) {
    const targets = searchPaths(ctx.cwd, input.path, ctx.config?.confine);
    if (typeof targets === 'string') return { content: targets, isError: true };
    const base = targets.length === 1 ? resolvePath(ctx.cwd, targets[0]) : ctx.cwd;
    let pattern = input.pattern.replace(/\\/g, '/');
    const absPrefix = slash(base).replace(/\/$/, '') + '/';
    if (pattern.startsWith(absPrefix)) pattern = pattern.slice(absPrefix.length);
    // Newest first is sorted here over what matched: rg's own --sortr walks the whole tree on one thread before it
    // prints anything, which took minutes over a home folder.
    const args = ['--files', '--hidden', '--color=never', ...excludeArgs(input.path ?? '')];
    if (!input.listAll) args.push(input.ignoreCase ? '--iglob' : '--glob', pattern);
    if (targets.length > 1) args.push('--', ...targets.map(p => resolvePath(ctx.cwd, p)));
    const r = await runRipgrep(args, base, ctx.signal);
    const denied = deniedOnly(r);
    if (r.code !== 0 && r.code !== 1 && !denied) return { content: `File search failed: ${r.stderr.trim()}`, isError: true };
    const found = r.stdout.split(/\r?\n/).filter(Boolean);
    const files = (await newestFirstAsync(found.slice(0, 5000), base)).map((f) => displayPath(ctx.cwd, resolvePath(base, f)));
    const stopped = r.timedOut ? ` The search stopped after ${SEARCH_LIMIT_MS / 1000} s; look in a narrower folder.` : denied ? ' Some paths could not be read: access denied.' : '';
    if (!files.length) return { content: `No files match ${input.pattern}${input.path ? ` under ${input.path}` : ''}.${stopped}`, display: { kind: 'list', title: input.pattern, items: [], total: 0 } };
    const shown = files.slice(0, Math.min(input.limit ?? 250, 250));
    const more = found.length > shown.length || stopped ? `\n\n[${found.length > shown.length ? `${found.length - shown.length} more not shown; use a narrower pattern.` : ''}${stopped}]` : '';
    return {
      content: `${files.length} file${files.length === 1 ? '' : 's'} (newest first):\n${truncateEnd(fileListLabels(ctx.cwd, shown).join('\n'), ctx.outputChars).text}${more}`,
      display: { kind: 'list', title: input.pattern, items: shown.slice(0, 100), total: files.length },
    };
  },
};
