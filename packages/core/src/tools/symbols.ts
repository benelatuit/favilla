import fs from 'node:fs';
import path from 'node:path';
import { displayPath, resolvePath } from '../util/paths';
import { oneLine } from '../util/text';
import { openCodeIndex } from './codeindex';
import type { ToolDef } from './types';

export interface SymbolsInput {
  path?: string;
  line?: number;
  /** The name on that line (or symbol query when find="workspace"); without it, the column. */
  symbol?: string;
  column?: number;
  find: 'definition' | 'references' | 'workspace' | 'map';
}

/** Where a symbol is defined, every place that uses it, workspace-wide symbol jump, or repository architecture map. */
export const symbolsTool: ToolDef<SymbolsInput> = {
  kind: 'grep',
  readOnly: true,
  title: (i, cwd) =>
    i.find === 'map'
      ? `Repository map${i.path ? `: ${displayPath(cwd, resolvePath(cwd, i.path))}` : ''}`
      : i.find === 'workspace'
        ? `Workspace symbols: ${i.symbol ?? ''}`
        : `${i.find === 'references' ? 'References to' : 'Definition of'} ${i.symbol ?? 'symbol'} at ${displayPath(cwd, resolvePath(cwd, i.path ?? ''))}:${i.line ?? 1}`,
  async execute(input, ctx) {
    if (input.find === 'map') {
      const handle = await openCodeIndex(ctx.cwd);
      await handle.sync(ctx.signal, { budgetMs: 4000 });
      const sub = input.path ? path.relative(ctx.cwd, resolvePath(ctx.cwd, input.path)).replace(/\\/g, '/') : undefined;
      const map = handle.buildRepoMap({ subdir: sub && !sub.startsWith('..') ? sub : undefined, maxDirs: 12, maxHubs: 10 });
      return { content: map || 'No indexable source files found in this folder.' };
    }
    const servers = ctx.languageServers?.();
    if (input.find === 'workspace') {
      const q = (input.symbol ?? '').trim();
      if (!q) return { content: 'Give symbol (the name or substring to find across the workspace).', isError: true };
      const hint = input.path ? resolvePath(ctx.cwd, input.path) : undefined;
      let found;
      try {
        found = await servers?.workspaceSymbols(q, hint);
      } catch (e) {
        return { content: `The language server could not answer: ${(e as Error).message}`, isError: true };
      }
      if (found === null || found === undefined) {
        // Seamless CodeIndex fallback when no LSP covers this workspace/language.
        const handle = await openCodeIndex(ctx.cwd);
        await handle.sync(ctx.signal, { queryHint: q, budgetMs: 3500 });
        const needle = `%${q.toLowerCase()}%`;
        const rows = handle.db
          .prepare(
            `SELECT file, def_line AS line, sym, head
             FROM pieces
             WHERE sym != '' AND sym LIKE ?
             ORDER BY role ASC, CASE WHEN sym = ? THEN 0 ELSE 1 END, length(sym) ASC
             LIMIT 60`,
          )
          .all(needle, q.toLowerCase()) as { file: string; line: number; sym: string; head: string }[];
        if (!rows.length) return { content: `No workspace symbols matched "${q}".` };
        const show = rows.map((r) => `${r.file}:${r.line}  ${oneLine(r.head, 120)}`);
        return {
          content: `${rows.length} indexed symbol${rows.length === 1 ? '' : 's'} matching "${q}":\n${show.join('\n')}`,
          display: { kind: 'list', title: q, items: show, total: rows.length },
        };
      }
      if (!found.length) return { content: `No workspace symbols matched "${q}".` };
      const show = found.slice(0, 60).map((s) => `${displayPath(ctx.cwd, s.file)}:${s.line}  ${s.name}${s.container ? ` (${s.container})` : ''}`);
      return {
        content: `${found.length} workspace symbol${found.length === 1 ? '' : 's'} matching "${q}":\n${show.join('\n')}${found.length > show.length ? `\n… ${found.length - show.length} more` : ''}`,
        display: { kind: 'list', title: q, items: show, total: found.length },
      };
    }
    if (!input.path) return { content: 'Give path and line for definition/references, or use find="workspace" with symbol.', isError: true };
    const abs = resolvePath(ctx.cwd, input.path);
    if (!fs.existsSync(abs)) return { content: `File not found: ${input.path}`, isError: true };
    if (!servers?.covers(abs)) return { content: 'No language server covers this file (TypeScript 7, pyright, gopls or rust-analyzer). Use search instead.', isError: true };
    const lineNum = input.line ?? 1;
    const lines = fs.readFileSync(abs, 'utf8').split(/\r?\n/);
    const text = lines[lineNum - 1];
    if (text === undefined) return { content: `${input.path} has only ${lines.length} lines.`, isError: true };
    let column = input.column;
    if (input.symbol) {
      const m = new RegExp(`(?<![\\w$])${input.symbol.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w$])`).exec(text);
      if (!m) return { content: `"${input.symbol}" is not on line ${lineNum} of ${input.path}: ${oneLine(text, 160)}`, isError: true };
      column = m.index + 1;
    }
    if (!column) return { content: 'Give symbol (the name on that line) or column.', isError: true };
    let found;
    try {
      found = input.find === 'references' ? await servers.references(abs, lineNum, column) : await servers.definition(abs, lineNum, column);
    } catch (e) {
      return { content: `The language server could not answer: ${(e as Error).message}`, isError: true };
    }
    if (!found?.length) return { content: `No ${input.find === 'references' ? 'references' : 'definition'} found.` };
    const cache = new Map<string, string[]>();
    const show = found.slice(0, 60).map((l) => {
      let src = cache.get(l.file);
      if (!src) {
        try {
          src = fs.readFileSync(l.file, 'utf8').split(/\r?\n/);
        } catch {
          src = [];
        }
        cache.set(l.file, src);
      }
      return `${displayPath(ctx.cwd, l.file)}:${l.line}:${l.column}  ${oneLine(src[l.line - 1] ?? '', 140).trim()}`;
    });
    return {
      content: `${found.length} ${input.find === 'references' ? `place${found.length === 1 ? '' : 's'} use it` : `definition${found.length === 1 ? '' : 's'}`}:\n${show.join('\n')}${found.length > show.length ? `\n… ${found.length - show.length} more` : ''}`,
      display: { kind: 'list', title: input.symbol ?? input.path, items: show, total: found.length },
    };
  },
};
