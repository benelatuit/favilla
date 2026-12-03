import path from 'node:path';
import { dirExists, displayPath, normalizeForCompare, readSelector, resolvePath } from '../util/paths';
import { readTool } from './fs-tools';
import { globTool, grepTool } from './search-tools';
import { searchCode } from './codesearch';
import type { ImagePart } from '../types';
import type { ToolDef, ToolOutput } from './types';

const MAX_FILES = 40;
const NON_PLAIN_RANGE_EXT = /\.(?:pdf|wav|mp3|ogg|flac|m4a|mid|midi|png|jpe?g|gif|webp|bmp|ico|docx|xlsx|pptx|ipynb)$/i;

export interface ReadManyInput {
  /** Files, folders, images, audio (.wav/.mp3/.ogg/.flac/.m4a, optional second slice "cue.wav:4-12"), or MIDI (.mid); text files carry a line range: "src/app.ts:120-200". */
  paths: string[];
  offset?: number;
  limit?: number;
  full?: boolean;
  tail?: number;
  outline?: boolean;
  /** For one image: the part to show enlarged. */
  region?: number[];
}

/** The single-file reader speaks of offset and limit; this surface asks for ranges in the path. */
function rangeHints(text: string, path: string): string {
  if (/^Error: [^\n]*; offset \d+ is past the end\.$/.test(text)) {
    return text.replace(/; offset (\d+) is past the end\.$/, '; that range is past the end.');
  }
  return text.replace(/\[Showing [^\n\]]+\](?=\s*$)/, (footer) =>
    footer
      .replace('(offset and limit count pages in a PDF)', '(a range counts pages in a PDF)')
      .replace(/Use offset and limit to read further\./, `Read further with a range, e.g. "${path}:START-END".`)
      .replace(/Continue with offset=(\d+)\./, (_, n) => `Continue with "${path}:${n}".`),
  );
}

/**
 * Reads one or several files in a single call. Each is read as a single read would be (line numbers,
 * images attached, folders listed, notebooks as cells) under a "==> path <==" header, drawing from a shared
 * remaining-character pool so short files leave full room for longer siblings without flooding small windows.
 */
export const readManyTool: ToolDef<ReadManyInput> = {
  kind: 'read',
  readOnly: true,
  title: (i, cwd) => {
    if (i.paths.length === 1) return readTool.title(readSelector(i.paths[0], cwd), cwd);
    const names = i.paths.map((p) => displayPath(cwd, resolvePath(cwd, readSelector(p, cwd).path)));
    return names.length <= 8 ? `Read ${names.join(', ')}` : `Read ${names.slice(0, 6).join(', ')} (+${names.length - 6} more)`;
  },
  async execute(input, ctx) {
    const rawPaths = [...new Set(input.paths.map((p) => p.trim()).filter(Boolean))];
    const seen = new Set<string>();
    const deduped = (rawPaths.length ? rawPaths : input.paths).flatMap((p) => {
      const s = readSelector(p, ctx.cwd);
      const spec = {
        ...(s.offset !== undefined || s.tail !== undefined || s.full || s.symbol ? s : { ...s, full: input.full, tail: input.tail }),
        ...(!s.full && s.tail === undefined && !s.symbol ? { offset: s.offset ?? input.offset, limit: s.limit ?? input.limit } : {}),
      };
      const key = JSON.stringify([normalizeForCompare(resolvePath(ctx.cwd, s.path)), spec.offset, spec.limit, spec.full, spec.tail, spec.symbol]);
      if (seen.has(key)) return [];
      seen.add(key);
      return [{ spec, raw: p, explicitRange: s.offset !== undefined }];
    });
    const specs: typeof deduped = [];
    for (const item of deduped) {
      const { spec } = item;
      const abs = resolvePath(ctx.cwd, spec.path);
      const plainRange =
        item.explicitRange &&
        !input.outline &&
        spec.offset !== undefined &&
        spec.limit !== undefined &&
        spec.offset >= 1 &&
        spec.limit >= 1 &&
        !spec.full &&
        spec.tail === undefined &&
        !spec.symbol &&
        !NON_PLAIN_RANGE_EXT.test(spec.path) &&
        !dirExists(abs);
      if (plainRange) {
        const norm = normalizeForCompare(abs);
        const cStart = spec.offset!;
        const cEnd = cStart + spec.limit! - 1;
        const prev = specs.find((x) => {
          if (!x.explicitRange) return false;
          if (normalizeForCompare(resolvePath(ctx.cwd, x.spec.path)) !== norm) return false;
          if (x.spec.offset === undefined || x.spec.limit === undefined || x.spec.full || x.spec.tail !== undefined || x.spec.symbol) return false;
          const pStart = x.spec.offset;
          const pEnd = pStart + x.spec.limit - 1;
          return cStart <= pEnd + 4 && cEnd >= pStart - 4 && Math.max(pEnd, cEnd) - Math.min(pStart, cStart) + 1 <= 2000;
        });
        if (prev) {
          const pStart = prev.spec.offset!;
          const pEnd = pStart + prev.spec.limit! - 1;
          const mStart = Math.min(pStart, cStart);
          const mEnd = Math.max(pEnd, cEnd);
          prev.spec = { ...prev.spec, offset: mStart, limit: mEnd - mStart + 1 };
          prev.raw = `${prev.spec.path}:${mStart}-${mEnd}`;
          continue;
        }
      }
      specs.push(item);
    }
    if (specs.length === 1) {
      const s = specs[0].spec;
      const r = await readTool.execute({ ...s, outline: input.outline && !s.offset && !s.symbol, overview: true, region: input.region }, ctx, false);
      return { ...r, content: rangeHints(r.content, s.path) };
    }
    const list = specs.slice(0, MAX_FILES);
    // Reading all needed files in one turn saves round-trips while putting the same source text into context;
    // cap the whole batch at three reads' worth (~30% of window) and share whatever remains across the files left,
    // stopping cleanly at a file boundary rather than chopping a few lines off every file.
    const totalBudget = ctx.outputChars * 3;
    const blocks: { text: string; result: ToolOutput; item: string; records: Array<() => void> }[] = [];
    let used = 0;
    let budgetStopped = false;
    for (let i = 0; i < list.length; i++) {
      if (i > 0 && used >= totalBudget) {
        budgetStopped = true;
        break;
      }
      const s = list[i].spec;
      const selected = (s.full || s.tail !== undefined || s.offset !== undefined || !!s.symbol) && !dirExists(resolvePath(ctx.cwd, s.path));
      const share = selected ? totalBudget - used : Math.min(ctx.outputChars, Math.max(8000, Math.floor((totalBudget - used) / (list.length - i))));
      // Record a read only once its entire block has a place in this result.
      const records: Array<() => void> = [];
      // region is the same part of every image: before and after shots compared at one spot. It was dropped here,
      // and a model that read three screenshots' button with it got three whole pages back (2026-11-05).
      const r = await readTool.execute({ ...s, outline: input.outline && !s.offset && !s.symbol, overview: true, region: input.region }, { ...ctx, outputChars: share, files: {
        earlierRead: ctx.files.earlierRead.bind(ctx.files),
        hasTouched: typeof ctx.files.hasTouched === 'function' ? ctx.files.hasTouched.bind(ctx.files) : undefined,
        lastTouch: typeof ctx.files.lastTouch === 'function' ? ctx.files.lastTouch.bind(ctx.files) : undefined,
        foldAgainstSnapshot: (...args) => ctx.files.foldAgainstSnapshot?.(...args),
        recordSnapshot: (...args) => records.push(() => ctx.files.recordSnapshot?.(...args)),
        recordRead: (p) => records.push(() => ctx.files.recordRead(p)),
        recordShown: (...args) => records.push(() => ctx.files.recordShown(...args)),
      } }, false);
      const shown = displayPath(ctx.cwd, resolvePath(ctx.cwd, s.path));
      const block = `==> ${shown}${s.symbol ? `#${s.symbol}` : s.offset ? `:${s.offset}` : ''} <==\n${rangeHints(r.content, s.path)}`;
      if (used + block.length > totalBudget || (selected && r.limited)) {
        budgetStopped = true;
        break;
      }
      used += block.length + 2;
      const d = r.display;
      const item = d?.kind === 'file' && !d.image ? `${shown}  ${d.lineCount < d.totalLines ? `${d.startLine}-${d.startLine + d.lineCount - 1} / ${d.totalLines}` : `${d.totalLines} lines`}` : shown;
      blocks.push({ text: block, result: r, item, records });
    }
    let more = '';
    while (blocks.length < specs.length) {
      const n = blocks.length;
      const names = specs.slice(n, n + MAX_FILES).map(s => s.raw);
      const rest = specs.length - n - names.length;
      more = `[Read ${n} of ${specs.length} files${budgetStopped ? ' (output limit reached)' : ''}; ask for the rest in another call.] Remaining: ${names.join(', ')}${rest ? `, +${rest} more` : ''}`;
      more = more.slice(0, totalBudget);
      if (used + more.length <= totalBudget) break;
      used -= blocks.pop()!.text.length + 2;
      budgetStopped = true;
    }
    const images: ImagePart[] = [];
    for (const b of blocks) {
      for (const record of b.records) record();
      if (b.result.images) images.push(...b.result.images);
    }
    return {
      content: [...blocks.map(b => b.text), ...(more ? [more] : [])].join('\n\n'),
      images: images.length ? images : undefined,
      isError: (blocks.length > 0 && blocks.every(b => b.result.isError)) || undefined,
      display: { kind: 'list', title: `${blocks.length} files`, items: blocks.map(b => b.item), total: blocks.length },
    };
  },
};

export interface SearchInput {
  /** Regex searched in file contents. */
  pattern?: string;
  /** What the code does, in plain words: the definitions that match, ranked (when no exact word is known). */
  query?: string;
  /** File-name filter; alone, it lists matching files. */
  glob?: string;
  path?: string;
  mode?: 'content' | 'files' | 'count';
  context?: number;
  ignoreCase?: boolean;
  type?: string;
  limit?: number;
  multiline?: boolean;
}

/**
 * One search for contents and names: a pattern searches contents (matching lines grouped by file by
 * default, so the next step can go straight to a line), a glob alone lists files by name, both together
 * search inside the files the glob picks.
 */
export const searchTool: ToolDef<SearchInput> = {
  kind: 'grep',
  readOnly: true,
  title: (i, cwd) => (i.query && !i.pattern ? `Find code: ${i.query}` : i.pattern ? grepTool.title({ pattern: i.pattern, path: i.path, glob: i.glob }, cwd) : globTool.title({ pattern: i.glob ?? '', path: i.path }, cwd)),
  async execute(input, ctx) {
    if (input.query && !input.pattern) {
      const recentAbs = ctx.files?.recent?.(10) ?? [];
      const boostFiles = recentAbs
        .map((p) => path.relative(ctx.cwd, p).replace(/\\/g, '/'))
        .filter((rel) => rel && !rel.startsWith('..') && !path.isAbsolute(rel));
      const wantMap = /^(?:repo[\s_-]*map|architecture(?:\s+map)?|module\s+map)$/i.test(input.query.trim());
      const r = await searchCode(ctx.cwd, input.query, {
        limit: input.limit ? Math.min(input.limit, 20) : 8,
        signal: ctx.signal,
        under: input.path,
        glob: input.glob,
        boostFiles,
        syncBudgetMs: 3500,
        includeRepoMap: wantMap,
      });
      if (wantMap && r.repoMap) {
        return {
          content: `Repository architecture (${r.files} files):\n${r.repoMap}`,
          display: { kind: 'search', pattern: input.query, path: input.path ?? '.', matches: r.files, files: r.files, preview: r.repoMap },
        };
      }
      if (!r.hits.length) {
        const fallbackMap =
          r.files >= 60
            ? (r.repoMap ?? (await searchCode(ctx.cwd, input.query, { limit: 1, signal: ctx.signal, under: input.path, syncBudgetMs: 1000, includeRepoMap: true })).repoMap)
            : undefined;
        return {
          content: `No code matches "${input.query}" among ${r.pieces} pieces of ${r.files} files.${fallbackMap ? `\n\nRepository architecture:\n${fallbackMap}` : ' Try other words, or a pattern for an exact name.'}`,
          display: { kind: 'search', pattern: input.query, path: input.path ?? '.', matches: 0, files: 0, preview: fallbackMap ?? '' },
        };
      }
      const blocks = r.hits.map((h, i) => [
        `${i + 1}. ${h.file}:${h.start}-${h.end}${h.related?.length ? `  [related: ${h.related.join(', ')}]` : ''}`,
        `${String(h.line).padStart(6)}  ${h.head}`,
        ...h.lines.map((l) => `${String(l.n).padStart(6)}  ${l.text.trim()}`),
      ].join('\n'));
      const preview = r.hits.flatMap((h) => [`${h.file}:${h.line}:${h.head}`, ...h.lines.map((l) => `${h.file}:${l.n}:${l.text}`)]).join('\n');
      return {
        content: `Code that matches "${input.query}", best first (ranked over ${r.pieces} pieces of ${r.files} files):\n\n${blocks.join('\n\n')}\n\nRead a range to see a piece whole; search with a pattern for exact names.`,
        display: { kind: 'search', pattern: input.query, path: input.path ?? '.', matches: r.hits.length, files: new Set(r.hits.map((h) => h.file)).size, preview },
      };
    }
    if (input.pattern) {
      const mode = input.mode ?? 'content';
      const out = await grepTool.execute(
        { pattern: input.pattern, path: input.path, glob: input.glob, type: input.type, mode, ignoreCase: input.ignoreCase, context: input.context, limit: input.limit, multiline: input.multiline, grouped: mode === 'content' },
        ctx,
      );
      // Qualified class/module member patterns (`Class.method`, `Class\.method`, `Mod::fn`, `Type#field`) often miss in
      // literal single-line ripgrep because class header and member definition sit on separate lines; fall back in the
      // same call to ranked symbol definitions so the agent avoids an extra search round-trip.
      const qualMatch = !out.isError && out.display?.kind === 'search' && out.display.matches === 0
        ? /^\s*([A-Za-z_$][\w$]*)\s*(?:\\?\.|::|#|->)\s*([A-Za-z_$][\w$]*)\s*$/.exec(input.pattern)
        : null;
      if (qualMatch) {
        const symQuery = `${qualMatch[1]}.${qualMatch[2]}`;
        const recentAbs = ctx.files?.recent?.(10) ?? [];
        const boostFiles = recentAbs
          .map((p) => path.relative(ctx.cwd, p).replace(/\\/g, '/'))
          .filter((rel) => rel && !rel.startsWith('..') && !path.isAbsolute(rel));
        const fallback = await searchCode(ctx.cwd, symQuery, {
          limit: 5,
          signal: ctx.signal,
          under: input.path,
          glob: input.glob,
          boostFiles,
          syncBudgetMs: 2000,
        });
        if (fallback.hits.length) {
          const blocks = fallback.hits.map((h, i) => [
            `${i + 1}. ${h.file}:${h.start}-${h.end}${h.related?.length ? `  [related: ${h.related.join(', ')}]` : ''}`,
            `${String(h.line).padStart(6)}  ${h.head}`,
            ...h.lines.map((l) => `${String(l.n).padStart(6)}  ${l.text.trim()}`),
          ].join('\n'));
          return {
            content: `${out.content}\n\nRanked symbol definitions for "${symQuery}" (${fallback.hits.length} match${fallback.hits.length === 1 ? '' : 'es'}):\n\n${blocks.join('\n\n')}`,
            display: { kind: 'search', pattern: input.pattern, path: input.path ?? '.', matches: fallback.hits.length, files: new Set(fallback.hits.map((h) => h.file)).size, preview: blocks.join('\n') },
          };
        }
      }
      return out;
    }
    if (input.glob || input.mode === 'files') return globTool.execute({ pattern: input.glob || '*', listAll: !input.glob, path: input.path, limit: input.limit, ignoreCase: input.ignoreCase }, ctx);
    return { content: 'Give a pattern to search file contents, a glob to find files by name (or both), or a query in plain words to find the code that does something.', isError: true };
  },
};
