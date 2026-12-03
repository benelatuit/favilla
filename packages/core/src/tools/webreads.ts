import { createHash } from 'node:crypto';
import type { WebRead } from '../types';
import type { ToolContext } from './types';
import type { Passage } from './passages';
import type { Page } from './webpage';

type Range = [number, number];
const hash = (s: string) => createHash('sha256').update(s).digest('base64url');
const versions = new WeakMap<Page, string>();

/** A receipt describes only text shown in a successful tool result, never a side model's input. */
export function pageReads(page: Page, ctx: ToolContext) {
  let digest = versions.get(page);
  if (!digest) versions.set(page, digest = hash(page.markdown));
  const url = page.url.split('#', 1)[0];
  const read: WebRead = { url, digest, ranges: [] };
  const prior: { id: string; read: WebRead }[] = [];
  for (const m of ctx.activeMessages?.() ?? []) {
    for (const p of m.parts) {
      if (p.type !== 'tool_result' || p.isError || p.pruned || p.truncated) continue;
      const d = p.display;
      const rows = d?.kind === 'web' ? [d.read] : d?.kind === 'links' ? d.results.map(r => r.read) : [];
      for (const r of rows) if (r?.url === url && r.digest === digest) prior.push({ id: p.callId, read: r });
    }
  }
  const ranges = prior.flatMap(p => p.read.ranges).sort((a, b) => a[0] - b[0]);
  function gaps(from: number, to: number): Range[] {
    const out: Range[] = [];
    for (const [a, b] of ranges) {
      if (a >= to) break;
      if (a > from) out.push([from, a]);
      from = Math.max(from, b);
    }
    if (from < to) out.push([from, to]);
    return out;
  }
  function select(passages: Passage[]): Passage[] {
    return passages.flatMap(p => {
      if (page.markdown.startsWith(p.text, p.start)) {
        return gaps(p.start, p.start + p.text.length).flatMap(([a, b]) => {
          const text = page.markdown.slice(a, b);
          if (!text.trim()) return [];
          read.ranges.push([a, b]);
          return [{ ...p, start: a, text }];
        });
      }
      const key = `${p.start}:${hash(p.text)}`;
      if (prior.some(h => h.read.excerpts?.includes(key))) return [];
      (read.excerpts ??= []).push(key);
      return [p];
    });
  }
  const offsets = (r: WebRead) => [...r.ranges.map(([a, b]) => `${a}:${b}`), ...(r.excerpts ?? []).map(s => `excerpt at ${s.split(':')[0]}`)].join(', ');
  const note = () => prior.length
    ? `Already in context (character spans, end excluded): ${prior.map(h => `${h.id} [${h.read.summary ? `summary from ${h.read.summary.starts.join(', ')}` : offsets(h.read)}]`).join(', ')}.`
    : '';
  return { read, select, gaps, prior: prior.length > 0, answered: (q: string) => prior.some(h => h.read.summary?.question === q), note, offsets: () => offsets(read) };
}
