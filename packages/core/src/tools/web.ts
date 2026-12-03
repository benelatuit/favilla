import { bestPassages, definitionAt, definitionReceipt, quotePassages, type Passage } from './passages';
import { pageReads } from './webreads';
import type { ToolDef } from './types';
import { linkLines, linksIn, outline, type Page, PageError, PageRefusal, pageHeader, pageText, readPage } from './webpage';

export interface WebFetchInput {
  url: string;
  prompt?: string;
  /** Character offset to read from: the later part of a long page, or a section its outline points to. */
  start?: number;
}

const EXTRACT_CHARS = 16_000;
const EXTRACT_MIN_CHARS = 5_500;
const PAGE_CHARS = 16_000;
const REFUSAL_TTL_MS = 10 * 60_000;
const sessionCooldowns = new Map<string, number>();
const sessionRefusedUrls = new Map<string, { at: number; status: number }>();

function cachedRefusal(sessionId: string, rawUrl: string): PageRefusal | undefined {
  const parsed = URL.parse(rawUrl.trim());
  if (!parsed) return;
  const now = Date.now();
  const hostKey = `${sessionId}\n${parsed.hostname.toLowerCase()}`;
  const until = sessionCooldowns.get(hostKey);
  if (until !== undefined) {
    if (until > now) return new PageRefusal(parsed.href, 429, 0, Math.max(1, Math.ceil((until - now) / 1000)));
    sessionCooldowns.delete(hostKey);
  }
  const urlKey = `${sessionId}\n${parsed.href.split('#', 1)[0]}`;
  const refused = sessionRefusedUrls.get(urlKey);
  if (refused) {
    if (now - refused.at < REFUSAL_TTL_MS) return new PageRefusal(parsed.href, refused.status, 0);
    sessionRefusedUrls.delete(urlKey);
  }
}

function rememberRefusal(sessionId: string, rawUrl: string, err: PageRefusal): void {
  const now = Date.now();
  if (err.status === 429) {
    const host = URL.parse(err.address)?.hostname.toLowerCase();
    if (!host) return;
    const waitMs = Math.min(Math.max(err.waitSec ?? 60, 1), 900) * 1000;
    if (sessionCooldowns.size >= 200) sessionCooldowns.delete(sessionCooldowns.keys().next().value!);
    sessionCooldowns.set(`${sessionId}\n${host}`, now + waitMs);
    return;
  }
  if (err.status === 403 || err.status === 412) {
    for (const addr of new Set([rawUrl.trim().split('#', 1)[0], err.address.split('#', 1)[0]])) {
      const parsed = URL.parse(addr);
      if (!parsed) continue;
      if (sessionRefusedUrls.size >= 200) sessionRefusedUrls.delete(sessionRefusedUrls.keys().next().value!);
      sessionRefusedUrls.set(`${sessionId}\n${parsed.href}`, { at: now, status: err.status });
    }
  }
}

/** Forget per-session fetch refusal state (tests). */
export function forgetFetchRefusals(): void {
  sessionCooldowns.clear();
  sessionRefusedUrls.clear();
}

/** The passages of a long page that match `prompt`, each with where it starts and where its links go. */
export function fetchQuote(page: Page, prompt: string, maxChars = 8000, max = 8): string {
  return renderQuote(page, prompt, bestPassages(page.markdown, prompt, { max, maxChars }));
}

function renderQuote(page: Page, prompt: string, passages: Passage[]) {
  return passages
    .map((p) => `[start ${p.start}]\n${quotePassages([p])}${linkLines(linksIn(page, p.start, p.start + p.text.length, prompt, 4))}`)
    .join('\n\n');
}

/** A long page's size and sections, under an answer drawn from parts of it: where web_fetch with start reads on. */
function sections(page: Page): string {
  const md = page.markdown;
  if (md.length <= EXTRACT_CHARS) return '';
  let heads = outline(md);
  if (heads.length > 15) heads = heads.filter((h) => h.level <= 2);
  const list = heads.slice(0, 15).map((h) => `  ${h.start}  ${'#'.repeat(h.level)} ${h.title}`);
  return `\n\n[Page length: ${md.length} characters. Use start for original text.${list.length ? ` Sections:\n${list.join('\n')}${heads.length > 15 ? `\n  … ${heads.length - 15} more` : ''}` : ''}]`;
}

export { webFetchTool } from './web-tools';
export const execute: ToolDef<WebFetchInput>['execute'] = async (input, ctx) => {
  const sid = ctx.sessionId ?? '';
  const priorRefusal = cachedRefusal(sid, input.url);
  if (priorRefusal) {
    return { content: priorRefusal.message, isError: true, display: { kind: 'web' as const, url: input.url, status: priorRefusal.status, bytes: 0 } };
  }
  let page;
  try {
    page = await readPage(input.url, { signal: ctx.signal, proxy: ctx.proxy, browser: ctx.browser });
  } catch (e) {
    if (e instanceof PageRefusal) rememberRefusal(sid, input.url, e);
    const status = e instanceof PageError ? e.status : 0;
    return { content: (e as Error).message, isError: true, ...(status ? { display: { kind: 'web' as const, url: input.url, status, bytes: (e as PageError).bytes } } : {}) };
  }
  const display = { kind: 'web' as const, url: page.url, status: page.status, bytes: page.bytes, title: page.title, via: page.via, chars: page.markdown.length, date: page.updated ?? page.published };
  const seen = pageReads(page, ctx);
  const header = pageHeader(page);
  const pointer = `${header}\n${seen.note()}\nUse start for original text at a specific offset, or ask for a different passage.`;
  const unit = input.start === undefined && definitionAt(page.markdown, input.url, ctx.outputChars);
  if (unit) {
    const fresh = seen.select([unit]);
    if (!fresh.length) return { content: pointer, display };
    const receipt = !page.partial && definitionReceipt(input.url, unit, fresh, page.markdown.length);
    const quote = renderQuote(page, input.prompt ?? '', fresh);
    return { content: receipt ? `${header}\n${quote}\n${receipt}` : `${header}\nShown: ${seen.offsets()}\n${quote}`, display: { ...display, read: seen.read } };
  }
  if (seen.prior && input.start === undefined && (!input.prompt || seen.answered(input.prompt))) return { content: pointer, display };
  if (input.prompt && input.start === undefined) {
    if (seen.prior) {
      const ps = bestPassages(page.markdown, input.prompt, { maxChars: Math.min(ctx.outputChars, 8000), max: 8 });
      if (ps.length) {
        const fresh = seen.select(ps);
        return fresh.length ? { content: `${header}\n${seen.note()}\nShown: ${seen.offsets()}\n${renderQuote(page, input.prompt, fresh)}`, display: { ...display, read: seen.read } } : { content: pointer, display };
      }
    }
    if (ctx.extract && page.markdown.length > EXTRACT_MIN_CHARS) {
      try {
        // The side model reads the passages that match, not the whole page: 61% less of its input on the
        // fetches recorded in eval sessions (2026-11-02), and each such read is a request of its own. Their
        // links go with them, so an answer can say where to read on.
        const ps = page.markdown.length > EXTRACT_CHARS ? bestPassages(page.markdown, input.prompt, { maxChars: EXTRACT_CHARS, max: 12 }) : [];
        const found = renderQuote(page, input.prompt, ps);
        const answer = await ctx.extract(input.prompt, found || page.markdown.slice(0, EXTRACT_CHARS));
        seen.read.summary = { question: input.prompt, starts: ps.length ? ps.map(p => p.start) : [0] };
        return { content: `${header}\n${seen.prior ? seen.note() + '\n' : ''}Source ${ps.length ? `excerpts at ${seen.read.summary.starts.join(', ')}` : `characters 0:${Math.min(page.markdown.length, EXTRACT_CHARS)}`} (summarized).\n\nSummary for "${input.prompt}":\n${answer}${sections(page)}`, display: { ...display, read: seen.read } };
      } catch {
        /* the matching passages below */
      }
    }
    // A long page and no side model: the passages that match, each with where to read around it.
    if (page.markdown.length > ctx.outputChars) {
      const quoted = renderQuote(page, input.prompt, seen.select(bestPassages(page.markdown, input.prompt, { maxChars: Math.min(ctx.outputChars, 8000), max: 8 })));
      if (quoted) {
        return { content: `${header}\nShown: ${seen.offsets()}\n\n${quoted}\n\n[The page has ${page.markdown.length} characters; fetch with start to read around a part.]`, display: { ...display, read: seen.read } };
      }
    }
  }
  // Without a question, a page comes in parts of about 16k characters; its outline and start reach the rest.
  const part = pageText(page, { start: input.start, maxChars: Math.min(ctx.outputChars, PAGE_CHARS) });
  const gaps = seen.gaps(part.from, part.to);
  if (!gaps.length && seen.prior) return { content: `${pointer}\nNext offset: ${part.to} of ${part.total}.`, display };
  seen.read.ranges = gaps;
  const content = seen.prior ? `${header}\n${seen.note()}\n${gaps.map(([a, b]) => `Shown: ${a}:${b}\n${page.markdown.slice(a, b)}`).join('\n')}\nNext offset: ${part.to} of ${part.total}.` :
    part.to < part.total ? part.text : `${part.text}\n[Shown: ${part.from}:${part.to} of ${part.total}.]`;
  return { content, display: { ...display, read: seen.read } };
};
