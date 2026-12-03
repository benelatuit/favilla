import fs from 'node:fs';
import path from 'node:path';
import type { Catalog } from '../catalog/catalog';
import { warmOrigin } from '../net/http';
import { searchCode } from '../tools/codesearch';
import { terms } from '../tools/passages';
import { normalizeForCompare } from '../util/paths';
import { oneLine } from '../util/text';
import { debug } from '../util/log';

type Entry = { value: string | null; at: number; files: { path: string; mtimeMs: number }[] };
const cache = new Map<string, Entry>();

/** searchCode synchronizes the folder's code index before searching it. */
export const PREFETCH_LEADS_HEADER = "Where this request's words appear in the code, by word search, so a lead and no more:";

export function prefetchedHasUiLead(prefetched: string | null | undefined): boolean {
  if (!prefetched) return false;
  const lines = prefetched.split('\n');
  const headerIdx = lines.indexOf(PREFETCH_LEADS_HEADER);
  const start = headerIdx >= 0 ? headerIdx + 1 : 1;
  return lines.slice(start, start + 2).some((line) => {
    const file = /^(.+?\.(?:tsx|jsx|vue|svelte|astro|css|scss|sass|less|html?)):\d+(?:-\d+)?(?:\s|$)/i.exec(line)?.[1];
    return Boolean(file && !/\bi18n\.tsx?$/i.test(file));
  });
}

export async function warmLookAhead(cwd: string, prompt: string, signal: AbortSignal, recent: string[] = []): Promise<Entry | undefined> {
  const text = prompt.trim();
  const key = `${normalizeForCompare(cwd)}\0${text}`;
  try {
    signal.throwIfAborted();
    const old = cache.get(key);
    cache.delete(key);
    if (old && Date.now() - old.at < 45_000 && old.files.every(f => fs.statSync(f.path, { throwIfNoEntry: false })?.mtimeMs === f.mtimeMs)) {
      cache.set(key, old);
      return old;
    }
    const boostFiles = recent.map(p => path.relative(cwd, p).replace(/\\/g, '/')).filter(p => p && !p.startsWith('..') && !path.isAbsolute(p));
    const { hits: ranked, repoMap } = await searchCode(cwd, text, {
      limit: 8,
      signal: AbortSignal.any([signal, AbortSignal.timeout(2200)]),
      boostFiles,
      syncBudgetMs: 1350,
      includeRepoMap: true,
    });
    signal.throwIfAborted();
    const files = [...new Set(ranked.map(h => path.resolve(cwd, h.file)))].map(path => ({ path, mtimeMs: fs.statSync(path).mtimeMs }));
    let hits = ranked;
    if (/\p{Script=Han}|\p{Script=Hiragana}|\p{Script=Katakana}|\p{Script=Hangul}/u.test(text) && !/[A-Za-z_][A-Za-z0-9_]{2,}|[./\\`]|--\w/.test(text) &&
        !/翻[译譯訳]|本地化|國際化|国际化|多[语語]|번역/.test(text)) {
      const query = terms(text);
      const candidates = ranked.filter(h => !/(?:^|[/\\._-])(?:i18n|l10n|locales?|translations?)(?:[/\\._-]|$)/i.test(h.file));
      const named = candidates.filter(h => {
        const symbol = /^\s*(?:export\s+)?(?:async\s+)?(?:function|class|def|func|const|interface|type)\s+([\p{L}\p{N}_$]+)/u.exec(h.head)?.[1];
        return query.some(t => path.parse(h.file).name.includes(t) || symbol?.includes(t));
      });
      hits = named.length ? named : query.length ? candidates.slice(0, 1) : [];
    }
    const leadBlock = hits.length ? `${PREFETCH_LEADS_HEADER}\n${hits.map((h, i) => {
      const span = h.end > h.line ? `${h.file}:${h.line}-${h.end}` : `${h.file}:${h.line}`;
      const interior = h.lines.find(l => l.n > h.line + 20)?.n;
      const loc = interior ? `${span} (match :${interior})` : span;
      return `${loc}  ${oneLine(h.head, 105)}${i < 2 && h.related?.length ? `  [related: ${h.related.join(', ')}]` : ''}`;
    }).join('\n')}` : '';
    const mapBlock = repoMap ? `Repository architecture:\n${repoMap}` : '';
    const value = [mapBlock, leadBlock].filter(Boolean).join('\n\n') || null;
    const entry = { value, files, at: Date.now() };
    cache.set(key, entry);
    if (cache.size > 12) cache.delete(cache.keys().next().value!);
    return entry;
  } catch (e) {
    debug('prefetch', 'no lookup', String(e));
  }
}

export async function warmDraft(catalog: Catalog, cwd: string, model: string | undefined, text: string, recent?: string[]) {
  const origin = async () => {
    try {
      const provider = catalog.provider(catalog.resolve(model).provider);
      return await warmOrigin(provider.baseUrl, provider.proxy);
    } catch { return false; } // Unknown or no longer configured model.
  };
  const [originWarmed, entry] = await Promise.all([origin(), text.trim().length >= 6 && fs.statSync(cwd, { throwIfNoEntry: false })?.isDirectory()
    ? warmLookAhead(cwd, text, AbortSignal.timeout(2500), recent) : undefined]);
  return { indexWarmed: !!entry, lookAheadCached: !!entry, originWarmed };
}
