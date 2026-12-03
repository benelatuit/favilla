/**
 * Web search for models whose provider has none of its own. Several engines are asked at once (DuckDuckGo and
 * Bing need no key; Brave's API and a SearXNG instance join when configured); their lists are merged by rank,
 * copies of the same page fold into one, copy sites are left out and primary sources move up. The top results
 * are then opened and the passages that answer the query quoted, so one call returns what the pages say.
 */
import { CookieJar } from 'tough-cookie';
import { createHash } from 'node:crypto';
import { keyedEngines, searchCredential, searxAddress, type KeyedEngine, type SearchConfig } from '../config/search';
import { http } from '../net/http';
import { bestPassages, definitionAt, definitionReceipt, quotePassages, terms, type Passage } from './passages';
import type { ToolContext, ToolDef } from './types';
import { pageReads } from './webreads';
import type { WebRead } from '../types';
import { isoDay, linkLines, linksIn, PageError, PageRefusal, readBody, readPage, type Page } from './webpage';
import { catalogsFor } from './webcatalogs';
import { COPY_SITES } from './web-tools';

export interface SearchResult {
  title: string;
  url: string;
  snippet: string;
  /** YYYY-MM-DD when the engine shows one. */
  date?: string;
  catalog?: string;
}

export type Recency = 'day' | 'week' | 'month' | 'year';

export interface WebSearchInput {
  query: string;
  allowed?: string[];
  blocked?: string[];
  limit?: number;
  /** How many of the top results to open and quote (0 for links only). */
  read?: number;
  recency?: Recency;
}

// ── result pages ────────────────────────────────────────────────────────────

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', hellip: '…', mdash: '—', ndash: '–', middot: '·' };

function decode(html: string): string {
  return html
    .replace(/<[^>]+>/g, '')
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
      if (e[0] === '#') return String.fromCodePoint(e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10));
      return ENTITIES[e.toLowerCase()] ?? m;
    })
    .replace(/\ufffd/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** The real address behind a DuckDuckGo result link (they point at a redirect with the target in `uddg`). */
function ddgTarget(href: string): string {
  const raw = decode(href);
  const m = /[?&]uddg=([^&]+)/.exec(raw);
  if (m) return decodeURIComponent(m[1]);
  return raw.startsWith('//') ? `https:${raw}` : raw;
}

const ddgAd = (url: string) => /duckduckgo\.com\/y\.js|[?&]ad_domain=/.test(url);

/** Results from DuckDuckGo's HTML page, ads left out. */
export function parseDuckDuckGo(html: string): SearchResult[] {
  const out: SearchResult[] = [];
  for (const block of html.split(/<div class="result[ "]/).slice(1)) {
    if (/^[^>]*result--ad/.test(block)) continue;
    const link = /class="result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/.exec(block) ?? /href="([^"]+)"[^>]*class="result__a"[^>]*>([\s\S]*?)<\/a>/.exec(block);
    if (!link) continue;
    const url = ddgTarget(link[1]);
    if (!/^https?:\/\//.test(url) || ddgAd(url)) continue;
    const snippet = /class="result__snippet"[^>]*>([\s\S]*?)<\/(?:a|div|td)>/.exec(block);
    out.push({ title: decode(link[2]), url, snippet: snippet ? decode(snippet[1]) : '' });
  }
  return out;
}

/** Results from DuckDuckGo's lite page (rows of a table). */
export function parseDuckDuckGoLite(html: string): SearchResult[] {
  const out: SearchResult[] = [];
  const parts = html.split(/(?=<a[^>]+class=['"]result-link['"])/).slice(1);
  for (const part of parts) {
    const link = /<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/.exec(part);
    if (!link || /result-sponsored/.test(part.slice(0, 400))) continue;
    const url = ddgTarget(link[1]);
    if (!/^https?:\/\//.test(url) || ddgAd(url)) continue;
    const snippet = /class=['"]result-snippet['"][^>]*>([\s\S]*?)<\/td>/.exec(part);
    out.push({ title: decode(link[2]), url, snippet: snippet ? decode(snippet[1]) : '' });
  }
  return out;
}

/** The real address behind a Bing result link (a redirect with the target base64-encoded after `u=a1`). */
function bingTarget(href: string): string {
  const raw = decode(href);
  const m = /[?&]u=a1([^&]+)/.exec(raw);
  if (m) {
    try {
      const url = Buffer.from(m[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
      if (/^https?:\/\//.test(url)) return url;
    } catch {
      /* the link as it is */
    }
  }
  return raw;
}

const MONTHS: Record<string, number> = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };

/** A date at the start of a snippet ("Mar 2, 2026 · …", "2026年3月2日 — …"), taken off it. */
function leadingDate(snippet: string): { date?: string; rest: string } {
  let m = /^([A-Z][a-z]{2}) (\d{1,2}), (\d{4})\s*[·—-]\s*/.exec(snippet);
  if (m && MONTHS[m[1].toLowerCase()] !== undefined) return { date: isoDay(Date.UTC(+m[3], MONTHS[m[1].toLowerCase()], +m[2])), rest: snippet.slice(m[0].length) };
  m = /^(\d{4})年(\d{1,2})月(\d{1,2})日\s*[·—-]?\s*/.exec(snippet);
  if (m) return { date: isoDay(Date.UTC(+m[1], +m[2] - 1, +m[3])), rest: snippet.slice(m[0].length) };
  return { rest: snippet };
}

/** Results from Bing's page, ads and answer boxes left out. */
export function parseBing(html: string): SearchResult[] {
  const out: SearchResult[] = [];
  for (const block of html.split(/<li class="b_algo"/).slice(1)) {
    const h2 = /<h2[^>]*>\s*<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/.exec(block);
    if (!h2) continue;
    const url = bingTarget(h2[1]);
    if (!/^https?:\/\//.test(url) || /^https?:\/\/(www\.)?bing\.com\//.test(url)) continue;
    const p = /<p class="b_lineclamp[^"]*"[^>]*>([\s\S]*?)<\/p>/.exec(block) ?? /<div class="b_caption"[^>]*>[\s\S]*?<p[^>]*>([\s\S]*?)<\/p>/.exec(block);
    const { date, rest } = leadingDate(p ? decode(p[1]) : '');
    out.push({ title: decode(h2[2]), url, snippet: rest, ...(date ? { date } : {}) });
  }
  return out;
}

// ── engines ─────────────────────────────────────────────────────────────────

interface EngineQuery {
  limit?: number;
  query: string;
  recency?: Recency;
  /** The query is in Chinese, Japanese or Korean: ask for results in that market. */
  lang?: Lang;
  /** The sites the results must come from, as the engine's own filter. */
  sites?: string[];
  signal: AbortSignal;
  proxy: string | false;
  jar?: CookieJar;
}

interface Engine {
  label: string;
  cacheId?: string;
  run(q: EngineQuery): Promise<SearchResult[]>;
}

class EngineError extends Error {
  constructor(
    message: string,
    readonly refused = false,
    readonly pauseMs = 60_000,
    readonly rateHost?: string,
    readonly status?: number,
  ) {
    super(message);
  }
}

const UA = 'Favilla/1.0 (user-requested web search)';
const jars = new WeakMap<ToolContext['files'], Map<EngineQuery['proxy'], CookieJar>>();
function sessionJar(ctx: ToolContext) {
  if (!ctx.files) return;
  let byProxy = jars.get(ctx.files);
  if (!byProxy) jars.set(ctx.files, byProxy = new Map());
  let jar = byProxy.get(ctx.proxy);
  if (!jar) byProxy.set(ctx.proxy, jar = new CookieJar());
  return jar;
}

function statusError(res: Response, address: string) {
  const retry = res.headers.get('retry-after') ?? '';
  const delay = /^\d+$/.test(retry) ? Number(retry) * 1000 : Date.parse(retry) - Date.now();
  const reset = res.headers.get('x-ratelimit-remaining') === '0' ? Number(res.headers.get('x-ratelimit-reset')) * 1000 - Date.now() : 0;
  return new EngineError(`answered ${res.status}`, [403, 429].includes(res.status) || (res.status === 503 && !!retry), Math.max(60_000, delay || 0, reset || 0), res.status === 429 ? URL.parse(res.url || address)?.hostname : undefined, res.status);
}
const refusal = (html: string) => /anomaly-modal|captcha|unusual traffic|are you a robot|verify you are (a )?human|challenge-form/i.test(html.slice(0, 100_000)) && html.length < 150_000;

async function resultPage(url: string, q: EngineQuery): Promise<string> {
  const cookie = q.jar?.getCookieStringSync(url);
  const res = await http(url, {
    headers: { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml', 'Accept-Language': q.lang ? MARKETS[q.lang].accept : 'en-US,en;q=0.9', ...(cookie ? { Cookie: cookie } : {}) },
    redirect: 'error',
    signal: AbortSignal.any([q.signal, AbortSignal.timeout(12_000)]),
    proxy: q.proxy,
  });
  const html = await res.text();
  if (!res.ok) {
    const err = statusError(res, url);
    if (err.refused || !refusal(html)) throw err;
  }
  if (refusal(html)) throw new EngineError('asked for a captcha', true);
  for (const line of res.headers.getSetCookie()) q.jar?.setCookieSync(line, url, { ignoreError: true });
  return html;
}

type Lang = 'zh' | 'ja' | 'ko';

/** Each language's market on the engines and the language a browser there would ask pages for. */
const MARKETS: Record<Lang, { ddg: string; bing: string; searxng: string; accept: string }> = {
  zh: { ddg: 'cn-zh', bing: 'setlang=zh-Hans', searxng: 'zh-CN', accept: 'zh-CN,zh;q=0.9,en;q=0.6' },
  ja: { ddg: 'jp-jp', bing: 'setlang=ja&mkt=ja-JP', searxng: 'ja', accept: 'ja,en;q=0.6' },
  ko: { ddg: 'kr-kr', bing: 'setlang=ko&mkt=ko-KR', searxng: 'ko', accept: 'ko,en;q=0.6' },
};

/** The query's language when it is Chinese, Japanese or Korean: kana mean Japanese even among Chinese characters. */
export function queryLang(query: string): Lang | undefined {
  if (/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(query)) return 'ja';
  if (/\p{Script=Hangul}/u.test(query)) return 'ko';
  if (/\p{Script=Han}/u.test(query)) return 'zh';
  return undefined;
}

/** The query with the engine's own site filter: one site, or several joined with OR (Bing and Brave read both). */
const withSite = (q: EngineQuery) => {
  const s = q.sites ?? [];
  return s.length === 1 ? `${q.query} site:${s[0]}` : s.length ? `${q.query} (${s.map((d) => `site:${d}`).join(' OR ')})` : q.query;
};

// A challenge applies to this egress, not just the query. Don't send a second
// request to the same operator while the other configured engines can answer.
const backoff = new Map<string, { until: number; rateHost?: string }>();
function cooldown(endpoint: string, waitSec: number) {
  return `host ${endpoint} is in temporary cooldown (~${waitSec}s left after rate limiting; retry later or use other sources)`;
}
function withBackoff(engine: Engine, endpoint = engine.label): Engine {
  return { ...engine, async run(q) {
    const key = `${endpoint}\n${q.proxy}`;
    const pause = backoff.get(key);
    const left = (pause?.until ?? 0) - Date.now();
    if (pause && left > 0) throw new EngineError(pause.rateHost ? cooldown(pause.rateHost, Math.ceil(left / 1000)) : 'temporarily paused after a refusal', true, left, pause.rateHost);
    try { return await engine.run(q); }
    catch (e) {
      if (e instanceof EngineError && e.refused) {
        for (const [k, state] of backoff) if (state.until <= Date.now()) backoff.delete(k);
        const until = Date.now() + e.pauseMs;
        if (until >= (backoff.get(key)?.until ?? 0)) backoff.set(key, { until, rateHost: e.rateHost });
      }
      throw e;
    }
  } };
}
const duckduckgo: Engine = {
  label: 'DuckDuckGo',
  async run(q) {
    // DuckDuckGo answers a site: filter with its captcha (2026-11-08, both pages, every try): the sites go in as
    // words, which brings their pages up, and the results are filtered to them afterwards.
    const query = q.sites?.length ? `${q.query} ${q.sites.join(' ')}` : q.query;
    const params = `q=${encodeURIComponent(query)}&kl=${q.lang ? MARKETS[q.lang].ddg : 'wt-wt'}${q.recency ? `&df=${q.recency[0]}` : ''}`;
    return parseDuckDuckGo(await resultPage(`https://html.duckduckgo.com/html/?${params}`, q));
  },
};

function bingRecency(r: Recency): string {
  if (r === 'day') return 'ex1:"ez1"';
  if (r === 'week') return 'ex1:"ez2"';
  if (r === 'month') return 'ex1:"ez3"';
  const today = Math.floor(Date.now() / 86_400_000);
  return `ex1:"ez5_${today - 365}_${today}"`;
}

const bing: Engine = {
  label: 'Bing',
  async run(q) {
    const market = q.lang ? MARKETS[q.lang].bing : 'setlang=en-US&mkt=en-US';
    const filter = q.recency ? `&filters=${encodeURIComponent(bingRecency(q.recency))}` : '';
    return parseBing(await resultPage(`https://www.bing.com/search?q=${encodeURIComponent(withSite(q))}&${market}${filter}`, q));
  },
};

function brave(key: string): Engine {
  return {
    label: 'Brave',
    async run(q) {
      const res = await http(`https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(withSite(q))}&count=${q.limit ?? 20}${q.recency ? `&freshness=p${q.recency[0]}` : ''}`, {
        redirect: 'manual',
        headers: { Accept: 'application/json', 'X-Subscription-Token': key },
        signal: AbortSignal.any([q.signal, AbortSignal.timeout(12_000)]),
        proxy: q.proxy,
      });
      const d = await searchJson<{ web?: { results?: { title: string; url: string; description?: string; page_age?: string }[] } }>(res, 'https://api.search.brave.com');
      if (q.limit && !Array.isArray(d.web?.results)) throw invalidReply(res.status);
      return (d.web?.results ?? []).map((r) => ({ title: decode(r.title), url: r.url, snippet: decode(r.description ?? ''), ...(isoDay(r.page_age) ? { date: isoDay(r.page_age) } : {}) }));
    },
  };
}

function searxng(base: string): Engine {
  return {
    label: 'SearXNG',
    async run(q) {
      const url = `${base.replace(/\/+$/, '')}/search?q=${encodeURIComponent(withSite(q))}&format=json${q.recency ? `&time_range=${q.recency}` : ''}${q.lang ? `&language=${MARKETS[q.lang].searxng}` : ''}`;
      const local = /^https?:\/\/(localhost|127\.|\[::1\])/.test(base);
      const res = await http(url, { headers: { Accept: 'application/json' }, signal: AbortSignal.any([q.signal, AbortSignal.timeout(15_000)]), proxy: local ? false : q.proxy });
      if (!res.ok) throw statusError(res, url);
      const d = (await res.json()) as { results?: { title: string; url: string; content?: string; publishedDate?: string }[] };
      return (d.results ?? []).map((r) => ({ title: decode(r.title ?? ''), url: r.url, snippet: decode(r.content ?? ''), ...(isoDay(r.publishedDate) ? { date: isoDay(r.publishedDate) } : {}) }));
    },
  };
}

function recencyStartIso(r: Recency): string {
  const days = r === 'day' ? 1 : r === 'week' ? 7 : r === 'month' ? 30 : 365;
  return new Date(Date.now() - days * 86_400_000).toISOString();
}

async function postSearchJson<T>(url: string, headers: Record<string, string>, payload: unknown, q: EngineQuery, rows: keyof T): Promise<T> {
  const res = await http(url, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json', ...headers },
    body: JSON.stringify(payload),
    signal: AbortSignal.any([q.signal, AbortSignal.timeout(12_000)]),
    proxy: q.proxy,
  });
  const data = await searchJson<T>(res, url);
  if (q.limit && !Array.isArray(data[rows])) throw invalidReply(res.status);
  return data;
}

async function searchJson<T>(res: Response, url: string): Promise<T> {
  if (!res.ok) {
    await res.body?.cancel();
    throw statusError(res, url);
  }
  // Neither a provider's error body nor a JSON parser excerpt belongs in a tool result.
  try {
    const data = await res.json();
    if (data && typeof data === 'object' && !Array.isArray(data) && !('error' in data)) return data as T;
  } catch { /* use the same safe diagnostic for malformed replies */ }
  throw invalidReply(res.status);
}

const invalidReply = (status: number) => new EngineError('Invalid search response.', false, undefined, undefined, status);

function tavily(key: string): Engine {
  return {
    label: 'Tavily',
    async run(q) {
      const d = await postSearchJson<{ results?: { title?: string; url: string; content?: string; published_date?: string }[] }>(
        'https://api.tavily.com/search',
        { Authorization: `Bearer ${key}` },
        { query: q.query, max_results: q.limit ?? 5, search_depth: 'basic', ...(q.sites?.length ? { include_domains: q.sites } : {}), ...(q.recency ? { time_range: q.recency } : {}) },
        q,
        'results',
      );
      return (d.results ?? []).map((r) => ({ title: decode(r.title ?? ''), url: r.url, snippet: decode(r.content ?? ''), ...(isoDay(r.published_date) ? { date: isoDay(r.published_date) } : {}) }));
    },
  };
}

function exa(key: string): Engine {
  return {
    label: 'Exa',
    async run(q) {
      const d = await postSearchJson<{ results?: { title?: string; url: string; text?: string; highlights?: string[]; publishedDate?: string }[] }>(
        'https://api.exa.ai/search',
        { 'x-api-key': key },
        {
          query: q.query,
          numResults: q.limit ?? 5,
          type: 'auto',
          contents: { highlights: { maxCharacters: 400 } },
          ...(q.sites?.length ? { includeDomains: q.sites } : {}),
          ...(q.recency ? { startPublishedDate: recencyStartIso(q.recency) } : {}),
        },
        q,
        'results',
      );
      return (d.results ?? []).map((r) => ({ title: decode(r.title ?? ''), url: r.url, snippet: decode(r.highlights?.join(' … ') ?? r.text ?? ''), ...(isoDay(r.publishedDate) ? { date: isoDay(r.publishedDate) } : {}) }));
    },
  };
}

function serper(key: string): Engine {
  return {
    label: 'Serper',
    async run(q) {
      const d = await postSearchJson<{ organic?: { title?: string; link: string; snippet?: string; date?: string }[] }>(
        'https://google.serper.dev/search',
        { 'X-API-KEY': key },
        { q: withSite(q), num: q.limit ?? 10, ...(q.lang ? { hl: MARKETS[q.lang].searxng } : {}), ...(q.recency ? { tbs: `qdr:${q.recency[0]}` } : {}) },
        q,
        'organic',
      );
      return (d.organic ?? []).map((r) => ({ title: decode(r.title ?? ''), url: r.link, snippet: decode(r.snippet ?? ''), ...(isoDay(r.date) ? { date: isoDay(r.date) } : {}) }));
    },
  };
}

export type SearchEngineConfig = SearchConfig;
const paid = { brave, tavily, exa, serper };

/** A settings-page check runs just the selected provider, outside search caching, fallback and cooldown. */
export async function testSearchKey(engine: KeyedEngine, key: string | undefined, proxy: string | false) {
  const start = performance.now();
  const elapsed = () => Math.round(performance.now() - start);
  if (!key) return { ok: false, elapsedMs: 0, status: null, reason: 'No key configured.' };
  try {
    await paid[engine](key).run({ query: 'example', limit: 1, proxy, signal: AbortSignal.timeout(12_000) });
    return { ok: true, elapsedMs: elapsed(), status: null, reason: null };
  } catch (e) {
    const status = e instanceof EngineError ? e.status ?? null : null;
    const reason = status === 401 || status === 403 ? 'The provider refused this key.' : status === 429 ? 'Rate limit or quota reached.'
      : status === null ? 'The provider could not be reached.' : status < 300 ? 'Invalid search response.' : `The provider returned HTTP ${status}.`;
    return { ok: false, elapsedMs: elapsed(), status, reason };
  }
}

/** Configured reliable engines first (when set), otherwise the keyless DuckDuckGo + Bing pair. */
export function enginesFor(search: SearchEngineConfig | undefined): Engine[] {
  const searxUrl = searxAddress(search);
  const all: Record<string, Engine | undefined> = {
    duckduckgo,
    bing,
    searxng: searxUrl ? searxng(searxUrl) : undefined,
  };
  for (const name of keyedEngines) {
    const key = searchCredential(search, name).value;
    if (!key) continue;
    const engine = paid[name](key);
    // A rotated key must not inherit the previous account's cached results or refusal.
    engine.cacheId = `${name}:${createHash('sha256').update(key).digest('hex')}`;
    const encoded = encodeURIComponent(key);
    all[name] = { ...engine, async run(q) {
      const rows = await engine.run(q);
      // Never open, cache or show a result that reflects the credential in a link or snippet.
      return rows.filter(row => !Object.values(row).some(v => typeof v === 'string' && (v.includes(key) || v.includes(encoded))));
    } };
  }
  const names = search?.engines?.length
    ? search.engines
    : ['exa', 'tavily', 'brave', 'serper', 'searxng'].filter((n) => !!all[n]);
  const out = names.map((n) => all[n.toLowerCase()]).filter((e): e is Engine => !!e);
  return (out.length ? [...new Set(out)] : [duckduckgo, bing]).map(e => withBackoff(e, e.label === 'SearXNG' ? searxUrl : e.cacheId ?? e.label));
}

// ── merging and ranking ─────────────────────────────────────────────────────

/** Sites that rarely hold the answer for a model (paywalls, pins, short snippets): kept, ranked lower. */
const WEAK_SITES = ['pinterest.com', 'quora.com', 'codegrepper.com', 'tutorialspoint.com', 'javatpoint.com', 'linkedin.com', 'facebook.com', 'instagram.com', 'tiktok.com', 'slideshare.net', 'scribd.com', 'coursehero.com', 'chegg.com', 'brainly.com', 'runebook.dev'];

/** A site's front page or a section's (a language root, /docs/): it rarely answers a question by itself. */
function frontPage(url: string): boolean {
  try {
    return /^\/((?:[a-z]{2}(?:[-_][a-z]{2,4})?|docs?|documentation|home|index\.\w+|download|downloads)\/?)?$/i.test(new URL(url).pathname);
  } catch {
    return false;
  }
}

/** Primary sources: ranked a little higher. */
const PRIMARY_SITES = [
  'github.com', 'stackoverflow.com', 'stackexchange.com', 'superuser.com', 'serverfault.com', 'askubuntu.com', 'developer.mozilla.org', 'python.org', 'pkg.go.dev', 'go.dev', 'docs.rs', 'rust-lang.org',
  'nodejs.org', 'npmjs.com', 'pypi.org', 'learn.microsoft.com', 'wikipedia.org', 'arxiv.org', 'readthedocs.io', 'man7.org', 'kernel.org', 'w3.org', 'whatwg.org', 'ietf.org', 'rfc-editor.org',
  'postgresql.org', 'sqlite.org', 'gnu.org', 'developer.apple.com', 'developer.android.com', 'web.dev', 'chromium.org', 'typescriptlang.org',
];

/** Hosts that serve many owners' sites: each subdomain is a site of its own. */
const SHARED_HOSTS = ['github.io', 'gitlab.io', 'readthedocs.io', 'vercel.app', 'netlify.app', 'pages.dev', 'blogspot.com', 'substack.com', 'medium.com', 'wordpress.com', 'hashnode.dev', 'notion.site'];

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return '';
  }
}

const hostIs = (host: string, domain: string) => {
  const d = domain.toLowerCase().replace(/^\*?\.|^https?:\/\//g, '').replace(/\/.*$/, '').replace(/^www\./, '');
  return host === d || host.endsWith(`.${d}`);
};

/** The site a host belongs to, for the per-site cap: the registrable name, or the subdomain on shared hosts. */
function siteOf(host: string): string {
  if (SHARED_HOSTS.some((s) => host.endsWith(`.${s}`))) return host;
  const labels = host.split('.');
  const take = labels.length >= 3 && /^(co|com|org|net|ac|gov|edu)$/.test(labels.at(-2)!) && labels.at(-1)!.length === 2 ? 3 : 2;
  return labels.slice(-take).join('.');
}

/** One key for copies of the same page: no www/m., no tracking parameters, no index.html or trailing slash. */
export function canonicalUrl(url: string): string {
  try {
    const u = new URL(url);
    const host = u.hostname.toLowerCase().replace(/^(www|m|mobile|amp)\./, '');
    for (const k of [...u.searchParams.keys()]) {
      if (/^(utm_\w+|ref|ref_src|ref_url|fbclid|gclid|msclkid|yclid|spm|from|source|share|si|igshid|mc_cid|mc_eid|_ga|scid|trk)$/i.test(k)) u.searchParams.delete(k);
    }
    const path = u.pathname.replace(/\/(index\.(html?|php))?$/i, '').replace(/\/amp$/i, '') || '/';
    const search = u.searchParams.toString();
    return `${host}${path}${search ? `?${search}` : ''}`.toLowerCase();
  } catch {
    return url;
  }
}

/** An address of one version's docs: a version subdomain, a /3.x/ or /v2/ folder, a site named for a version (vite3-cn). */
const OLD_DOCS = /^https?:\/\/v\d+(?:[-.]\d+)*\.|\/v?\d+(?:\.\d+)*\.x\/|\/v\d+(?:\.\d+)?\/|\/\/[a-z]+\d+-(?:cn|zh|docs)\./i;

/** A query that asks for the current state of something. */
const FRESH = /\b(?:latest|newest|current|currently|recent|recently|today|this (?:week|month|year)|now|new release|just released)\b|最新|最近|目前|现在|今年|本月|本周|刚发布|新版/i;

/** Engine result lists, kept half an hour: the same search again (after a compaction, by a sub-agent) is free. */
const ENGINE_CACHE = new Map<string, { at: number; results: SearchResult[] }>();
const ENGINE_CACHE_MS = 30 * 60_000;

const QUERY_STOP = new Set('the and for with how what why when does not from into your you can use using get set make best way vs'.split(' '));

function cleanQuery(raw: string) {
  return raw.replace(/["“”]/g, ' ').replace(/(?:^|\s)OR(?=\s|$)/g, ' ')
    .replace(/(?<=[\p{L}\p{N}])\+(?=[\p{L}])/gu, ' ').replace(/(^|\s)\+(?=\s|$)/g, ' ')
    .replace(/\s+/g, ' ').trim();
}

/** The index may return a full page of unrelated results with status 200. Inspect each engine separately. */
export function relevantListing(query: string, list: SearchResult[]): boolean {
  if (!list.length) return false;
  const asked = [...new Set(terms(query))].filter(t => t.length >= 2 && !/^\d{4}$/.test(t));
  if (!asked.length) return true;
  const top = list.slice(0, 5).map(r => `${r.title} ${r.snippet} ${r.url}`).join(' ').toLowerCase();
  const seen = new Set(terms(top));
  const identifiers = query.match(/\b[A-Z][A-Z_]*\d{2,}\b|--[\w-]+|\b\w+_\w+\b/g) ?? [];
  if (identifiers.length && !identifiers.some(id => top.includes(id.toLowerCase()))) return false;
  return asked.filter(t => seen.has(t) || top.includes(t)).length / asked.length >= 0.2;
}

function focusedQuery(query: string) {
  const words = query.split(/\s+/);
  if (words.length < 3) return;
  const keep = words.filter(w => !QUERY_STOP.has(w.toLowerCase()) && !/^(?:official|documentation|docs|explanation|官方网站|官方文档)$/i.test(w));
  // Move a distinctive literal forward without removing site restrictions, exclusions or CLI flags.
  const identifier = (w: string) => /(?:\d|[_.:#]|^-)/.test(w);
  const result = [...keep.filter(identifier), ...keep.filter(w => !identifier(w))].join(' ');
  return result && result !== query ? result : undefined;
}

export interface Ranked extends SearchResult {
  key: string;
  score: number;
  engines: string[];
  /** Fraction of the question found in the listing, before source or rank preferences. */
  coverage: number;
  /** A leading result in another language from an engine that otherwise found the topic. */
  alternateLanguage: boolean;
}

/**
 * One list from several engines' lists: reciprocal-rank merging (a page several engines rank well comes first),
 * copies folded, copy sites and blocked sites left out, primary sources and the query's own project site moved
 * up, at most three results from one site. With `allowed`, only those sites' results, and no cap: a search
 * kept to one site wants that site's pages, and the cap had left three of them.
 */
export function rankResults(lists: { engine: string; results: SearchResult[] }[], query: string, prefs: { blocked?: string[]; preferred?: string[]; allowed?: string[] } = {}): { results: Ranked[]; dropped: string[] } {
  const by = new Map<string, Ranked>();
  const asked = [...new Set(terms(query))];
  const specific = asked.length >= 3;
  const lang = queryLang(query);
  // A year or a single character is a weak clue in a longer query. A whole qualified name is a strong one.
  const weights = asked.map(t => /^\d{4}$/.test(t) || t.length === 1 ? 0.25 : /[.+#_-]/.test(t) ? 2 : 1);
  const total = weights.reduce((sum, w) => sum + w, 0);
  for (const { engine, results } of lists) {
    const coverage = results.map(r => {
      if (!specific) return 1;
      const seen = new Set(terms(`${r.title} ${r.snippet} ${r.url.split('/').slice(2).join('/')}`));
      return asked.reduce((sum, t, i) => sum + (seen.has(t) ? weights[i] : 0), 0) / total;
    });
    const onTopic = coverage.slice(0, 5).some(c => c >= 1 / 3);
    results.forEach((r, i) => {
      if (!/^https?:\/\//.test(r.url)) return;
      const key = canonicalUrl(r.url);
      const alternateLanguage = !!lang && specific && onTopic && i < 3 && !!r.snippet && queryLang(`${r.title} ${r.snippet}`) !== lang;
      // Keep a good engine's leading foreign-language source even when the words cannot match across scripts.
      const fit = alternateLanguage ? Math.max(coverage[i], 1 / 3) : coverage[i];
      const credit = (specific ? (onTopic ? 1 : 0.55) * (0.25 + Math.min(1, 3 * fit)) : 1) / (6 + i);
      const e = by.get(key);
      if (!e) {
        by.set(key, { ...r, key, score: credit, engines: [engine], coverage: coverage[i], alternateLanguage });
        return;
      }
      e.score += credit;
      if (r.catalog) {
        // Equivalent URLs can carry different fragments, tracking or unverified titles.
        Object.assign(e, { catalog: r.catalog, title: r.title, url: r.url, snippet: r.snippet });
      }
      e.coverage = Math.max(e.coverage, coverage[i]);
      e.alternateLanguage ||= alternateLanguage;
      if (!e.engines.includes(engine)) e.engines.push(engine);
      if (!e.catalog && r.snippet.length > e.snippet.length) e.snippet = r.snippet;
      e.date ??= r.date;
      if (!e.title) e.title = r.title;
    });
  }
  const fresh = FRESH.test(query) || query.includes(String(new Date().getFullYear()));
  const words = [...new Set((query.toLowerCase().match(/[a-z0-9][a-z0-9.+#-]{2,}/g) ?? []).filter((w) => !QUERY_STOP.has(w)))];
  const dropped: string[] = [];
  const kept: Ranked[] = [];
  for (const r of by.values()) {
    const host = hostOf(r.url);
    if (prefs.allowed?.length && !prefs.allowed.some((d) => hostIs(host, d))) continue;
    if (COPY_SITES.some((d) => hostIs(host, d)) || prefs.blocked?.some((d) => hostIs(host, d))) {
      dropped.push(host);
      continue;
    }
    let prior = 1;
    if (prefs.preferred?.some((d) => hostIs(host, d))) prior *= 1.6;
    const front = frontPage(r.url);
    // A question asks for a page about it, not a front page that only names the project.
    if (front && specific) prior *= 0.45;
    // The query names the project and this is a page of its own site: vitest -> vitest.dev/guide/...
    const labels = host.split('.').slice(0, -1);
    if (!front && words.some((w) => labels.includes(w) || (w.length >= 5 && labels.some((l) => l.startsWith(w))))) prior *= 1.3;
    else if (host === 'github.com' && words.some((w) => r.url.toLowerCase().split('/').slice(3, 5).some((seg) => seg === w || seg.startsWith(`${w}-`) || seg.endsWith(`-${w}`)))) prior *= 1.3;
    if (PRIMARY_SITES.some((d) => hostIs(host, d))) prior *= 1.25;
    if (/^(docs?|developer|learn|api)\./.test(host) || /\/(docs?|guide|reference|api|manual|handbook)(\/|$)/i.test(r.url.replace(/^https?:\/\/[^/]+/, ''))) prior *= 1.15;
    if (WEAK_SITES.some((d) => hostIs(host, d))) prior *= 0.6;
    // Two years old by its own date: lower. A query that asks for the current state (latest, 最新, this year's
    // number) wants this year's pages: a year old is lower still, the last half-year higher.
    const when = r.date ? Date.parse(r.date) : NaN;
    if (Number.isFinite(when)) {
      const age = Date.now() - when;
      if (age > 2 * 365 * 86_400_000) prior *= 0.8;
      if (fresh && age > 365 * 86_400_000) prior *= 0.6;
      else if (fresh && age < 183 * 86_400_000) prior *= 1.2;
    }
    r.score *= prior;
    kept.push(r);
  }
  // Docs of an older version (v3.vitejs.dev, /3.x/, /v2/) when the same site's unversioned docs are in the list too:
  // the old ones ranked second and were quoted in the sample.
  const unversioned = new Set(kept.filter((r) => !OLD_DOCS.test(r.url)).map((r) => siteOf(hostOf(r.url))));
  for (const r of kept) if (OLD_DOCS.test(r.url) && unversioned.has(siteOf(hostOf(r.url)))) r.score *= 0.6;
  kept.sort((a, b) => b.score - a.score);
  if (prefs.allowed?.length) return { results: kept, dropped };
  const perSite = new Map<string, number>();
  const results = kept.filter((r) => {
    const site = siteOf(hostOf(r.url));
    const n = (perSite.get(site) ?? 0) + 1;
    perSite.set(site, n);
    return n <= 3;
  });
  return { results, dropped };
}

// ── the tool ────────────────────────────────────────────────────────────────

interface ReadResult {
  receipt: WebRead;
  passages: Passage[];
  /** The passages as the result quotes them, with where each starts and where its links go. */
  quoted: string;
  title?: string;
  date?: string;
}

// Search keys for a formal reference: preserve the number or each command rather than
// letting the engine resolve only the first word of a long natural-language question.
function referenceKeys(query: string) {
  if (/[":]|site\s*:/i.test(query)) return;
  if (/\b(?:rfc|specification|standard)\b|规范|标准/i.test(query)) {
    const code = query.match(/\b[A-Z][A-Z\d]{1,8}\s+(\d{3,5})\b/);
    if (code && !/^(RFC|ISO|IEC|IEEE)\b/.test(code[0])) return { code: code[1], names: [] as string[] };
  }
  if (!/\bmanuals\b|手册/i.test(query)) return;
  const pair = query.match(/^([a-z][a-z\d.+_-]{0,23})(?:\s+(?:and\s+)?|[、和与])([a-z][a-z\d.+_-]{0,23})(?=\s|[各的手])/);
  if (!pair || pair[1] === pair[2] || pair.slice(1).some(w => /^(?:the|for|how|find|check|test|manuals?|official|command|list|and|with|use|to|compare)$/i.test(w))) return;
  return { names: pair.slice(1), code: '' };
}

function manualScore(r: Ranked, name: string) {
  const u = URL.parse(r.url);
  if (!u) return 0;
  const parts = u.pathname.toLowerCase().split('/').filter(Boolean);
  if (parts.some(p => p === `${name}.1.html` || p === `${name}.1`)) return 4;
  if (parts.includes('manual') && parts.some(p => p === name || p === `${name}.html`)) return 3;
  if (parts.at(-1) === name && parts.length <= 2 && !/\/(?:wiki|tag|topics)\//i.test(u.pathname) &&
      (parts.length === 1 || /^(?:software|projects?|tools|packages)$/.test(parts[0]))) return 2;
  return 0;
}

function manualLink(page: Page, name: string) {
  const origin = URL.parse(page.url);
  if (!origin || origin.protocol !== 'https:' || origin.port || !/\.[a-z]{2,}$/i.test(origin.hostname) ||
    /\.(?:localhost|local|internal|home|lan)$/i.test(origin.hostname)) return;
  let best, score = 0;
  for (const link of page.links ?? []) {
    const u = URL.parse(link.href);
    if (!u || u.origin !== origin.origin || u.username || u.password || u.search || u.pathname === origin.pathname) continue;
    const label = link.text.toLowerCase();
    const path = u.pathname.toLowerCase();
    const s = label === `${name}(1)` || /\/manual\//.test(path) && path.endsWith(`/${name}.html`) ? 3 :
      (label.includes(name) && /manual|documentation/.test(label) && /\/(?:docs?|manual)\/?$/.test(path)) ? 2 : 0;
    if (s > score) { score = s; best = u.href; }
  }
  return best;
}

/** Why a listing has no page quote. */
type Unread = 'late' | 'failed' | 'scripted' | 'silent' | PageRefusal;

const UNREAD: Record<Exclude<Unread, PageRefusal>, string> = {
  late: 'timed out',
  failed: 'open failed',
  scripted: 'needs JavaScript',
  silent: 'no matching passage',
};

/** Passages as a search result quotes them: under their heading with where each starts, and the links in each. */
function quoteRead(page: Page, passages: Passage[], query: string): string {
  return passages
    .map(p => `${p.heading ? `§ ${p.heading} ` : ''}[start ${p.start}]\n${quotePassages([{ ...p, heading: undefined }])}${linkLines(linksIn(page, p.start, p.start + p.text.length, query, 3))}`)
    .join('\n…\n');
}

// Keep field labels and values together. Only promote literal rows from a fetched
// passage, never an index date or a search-engine snippet.
function matchedFields(read: ReadResult, asked: Set<string>) {
  const fields: string[] = [];
  for (const passage of read.passages) {
    for (const line of passage.text.split('\n')) {
      const m = /^\|\s*([^|]{1,45}?)\s*\|\s*([^|]{1,160}?)\s*\|$/.exec(line.trim());
      if (!m || !terms(m[1]).some(t => asked.has(t)) || !/[\p{L}\d]/u.test(m[2])) continue;
      if (!fields.includes(line.trim())) fields.push(line.trim());
      if (fields.length === 3) return fields;
    }
  }
  return fields;
}

const promising = (r: Ranked) => !!r.catalog || r.alternateLanguage || r.coverage >= 0.25;

// When two pages compete for the same host slot, prefer the one that adds a detail
// also named by another site. Repeating the error in a title is cheap.
function preferCorroborated(queue: Ranked[], query: string): Set<Ranked> {
  const promoted = new Set<Ranked>();
  const hosts = queue.map(r => hostOf(r.url));
  if (new Set(hosts).size === hosts.length) return promoted;
  const asked = new Set(terms(query));
  const details = queue.map(r => new Set(terms(r.snippet).filter(t => t.length >= 3 && !asked.has(t))));
  const owner = new Map<string, string | null>();
  details.forEach((ts, i) => {
    const site = siteOf(hosts[i]);
    for (const t of ts) if (owner.get(t) !== site) owner.set(t, owner.has(t) ? null : site);
  });
  const scores = details.map(ts => [...ts].filter(t => owner.get(t) === null).length);
  for (const host of new Set(hosts)) {
    const i = hosts.indexOf(host);
    if (scores[i]) continue;
    const j = hosts.findIndex((h, j) => h === host && scores[j] >= 2 && queue[j].coverage >= queue[i].coverage * 0.7);
    if (j < 0) continue;
    [queue[i], queue[j]] = [queue[j], queue[i]];
    promoted.add(queue[i]);
  }
  return promoted;
}

/** What a search result quotes from its page on the query; empty when the page says nothing on it. */
export function searchQuote(page: Page, query: string): string {
  return quoteRead(page, bestPassages(page.markdown, query, { max: 3, maxChars: 1400, minCover: terms(query).length >= 3 ? 0.34 : 0 }), query);
}

// A dense directory can name the requested API without saying what it does. Only follow
// a placed, specific link on the original public HTTPS origin, never an article's citations.
function directoryLink(page: Page, listing: Ranked, passages: Passage[], query: string) {
  const links = page.links;
  if (!links || links.length < 3 || page.markdown.length > links.length * 160) return;
  const origin = URL.parse(listing.url);
  if (!origin || origin.protocol !== 'https:' || origin.origin !== URL.parse(page.url)?.origin ||
      origin.port || origin.username || origin.password || !/\.[a-z]{2,}$/i.test(origin.hostname) ||
      /\.(?:localhost|local|internal|home|lan)$/i.test(origin.hostname)) return;
  const asked = new Set(terms(query));
  let best, score = 1;
  for (const p of passages) {
    for (const link of linksIn(page, p.start, p.start + p.text.length, query, 3)) {
      const u = URL.parse(link.href);
      if (!u || u.origin !== origin.origin || u.username || u.password || u.search || canonicalUrl(u.href) === listing.key) continue;
      const hits = new Set(terms(link.text).filter(t => asked.has(t))).size;
      if (hits > score) { best = link; score = hits; }
    }
  }
  return best;
}

/** Open promising pages within one time budget. Replace a failed read, not a useful one.
 * Keep each origin to one in-flight page and stop outstanding work when the search returns. */
async function readTop(results: Ranked[], query: string, want: number, explicit: boolean, ctx: ToolContext,
  references = new Map<string, string>(), verify?: (label: string, url: URL, signal: AbortSignal) => Promise<boolean>) {
  const reads = new Map<string, ReadResult>();
  const unread = new Map<string, Unread>();
  ctx.signal.throwIfAborted();
  if (!want || !results.length) return { order: results, reads, unread };
  const queue = results.filter(promising);
  if (references.size) queue.splice(0, queue.length, ...results.filter(r => references.has(r.key)));
  const destinations = new Map<string, Ranked>();
  const promoted = preferCorroborated(queue, query);
  if (explicit) queue.push(...results.filter(r => !promising(r)));
  else if (!queue.length) {
    // When every listing only names the broad project, try the closest lead once.
    const best = results.reduce((a, b) => a.coverage >= b.coverage ? a : b);
    if (best.coverage > 0) queue.push(best);
  }
  const stop = new AbortController();
  const signal = AbortSignal.any([ctx.signal, stop.signal]);
  const busy = new Set<string>();
  const refused = new Set<string>();
  const cooling = new Map<string, PageRefusal>();
  const minCover = terms(query).length >= 3 ? 0.34 : 0;
  const directories = new Map<string, Ranked>();
  let child: Ranked | undefined;
  let parent: string | undefined;
  let attempts = 0;
  await new Promise<void>(resolve => {
    let grace: NodeJS.Timeout | undefined;
    let waitingForDetail = 0;
    let overtime = false;
    const finish = () => {
      clearTimeout(deadline);
      clearTimeout(grace);
      ctx.signal.removeEventListener('abort', finish);
      stop.abort();
      resolve();
    };
    let deadline = setTimeout(() => {
      if (!reads.size && waitingForDetail) { overtime = true; deadline = setTimeout(finish, 500); }
      else finish();
    }, 4500);
    ctx.signal.addEventListener('abort', finish, { once: true });
    const pump = () => {
      if (signal.aborted) return;
      while (busy.size < 3 && (reads.size + busy.size < want || (!!child && queue[0] === child)) && attempts < want + 2) {
        const next = queue.findIndex(r => !busy.has(hostOf(r.url)) && !refused.has(hostOf(r.url)));
        if (next < 0) break;
        const [r] = queue.splice(next, 1);
        const host = hostOf(r.url);
        attempts++;
        busy.add(host);
        unread.set(r.key, 'late');
        const detail = promoted.has(r);
        if (detail) waitingForDetail++;
        readPage(r.url, { signal, proxy: ctx.proxy, timeoutMs: detail ? 5000 : 4500, linkedDocument: r === child, publicCatalog: !!r.catalog }).then(async page => {
          if (signal.aborted) return;
          const subject = references.get(r.key);
          let cite: string | undefined;
          if (subject && !r.catalog) {
            for (let depth = 0; depth < 2 && !signal.aborted && attempts < want + 2; depth++) {
              let url = manualLink(page, subject);
              if (/^\d+$/.test(subject) && verify && depth === 0) {
                const ref = page.links?.find(l => /\b(?:RFC|ISO|IEEE|IEC)\s*[-:]?\s*\d+/i.test(l.text) && /section|§/i.test(l.text + l.href));
                const u = ref && URL.parse(ref.href);
                if (ref && u && u.protocol === 'https:' && !u.port && !u.username && !u.password && !u.search &&
                    await verify(ref.text, u, signal)) url = u.href;
              }
              if (!url || attempts >= want + 2 || signal.aborted) break;
              attempts++;
              try {
                const next = await readPage(url, { signal, proxy: ctx.proxy, timeoutMs: 3500, linkedDocument: true });
                if (signal.aborted) return;
                page = next;
                cite = url;
              } catch { break; }
            }
          }
          if (signal.aborted) return;
          // The engine found a source in another language. Use its listing to locate the matching
          // lines, but quote only text we actually retrieved from the page.
          const inPage = r.alternateLanguage && queryLang(page.markdown.slice(0, 800)) !== queryLang(query) ? `${r.title} ${r.snippet}` : query;
          const unit = definitionAt(page.markdown, cite ?? r.url, ctx.outputChars ?? 6500);
          const passages = unit ? [unit] : bestPassages(page.markdown, inPage, { max: 3, maxChars: 1400, minCover });
          if (!passages.length) { unread.set(r.key, page.partial ? 'scripted' : 'silent'); return; }
          if (cite) destinations.set(r.key, { ...r, title: page.title ?? cite, url: cite, snippet: '', date: undefined });
          const seen = pageReads(page, ctx);
          const fresh = seen.select(passages);
          const receipt = unit && !page.partial && definitionReceipt(cite ?? r.url, unit, fresh, page.markdown.length);
          reads.set(r.key, { receipt: seen.read, passages: fresh, quoted: [seen.note(), quoteRead(page, fresh, inPage), receipt].filter(Boolean).join('\n'), title: page.title, date: page.updated ?? page.published });
          if (!r.catalog && r !== child && !child && !explicit && !subject) {
            const link = directoryLink(page, r, passages, query);
            if (link && !results.some(item => item.key === canonicalUrl(link.href))) directories.set(r.key, {
              ...r, url: link.href, key: canonicalUrl(link.href), title: link.text, snippet: '', date: undefined, alternateLanguage: false,
            });
          }
          unread.delete(r.key);
          if (overtime) { finish(); return; }
          if (!references.size) grace ??= setTimeout(finish, 1300);
        }).catch(e => {
          if (signal.aborted) return;
          const sameUrl = e instanceof PageRefusal && e.address.split('#', 1)[0] === r.url.split('#', 1)[0];
          unread.set(r.key, sameUrl ? e : 'failed');
          if (e instanceof PageRefusal) {
            if (e.status === 429 || e.challenge) refused.add(hostOf(e.address));
            if (e.status === 429) cooling.set(new URL(e.address).host, e);
          } else if (e instanceof PageError && (e.status === 403 || e.status === 429 || e.status >= 500)) refused.add(host);
        }).finally(() => {
          if (detail) waitingForDetail--;
          busy.delete(host);
          if (r === child) finish();
          else pump();
        });
      }
      if (!busy.size && !child && !overtime && attempts < want + 2 && reads.size && reads.size === directories.size) {
        const r = results.find(r => directories.has(r.key) && !refused.has(hostOf(r.url)));
        if (r) {
          parent = r.key;
          child = directories.get(r.key)!;
          queue.splice(0, queue.length, child);
          pump();
          return;
        }
      }
      if (!busy.size) finish();
    };
    pump();
  });
  ctx.signal.throwIfAborted();
  for (const r of queue) {
    const pause = cooling.size && cooling.get(new URL(r.url).host);
    if (pause && !unread.has(r.key)) unread.set(r.key, pause);
  }
  if (child && parent && reads.has(child.key)) {
    results = results.flatMap(r => r.key === parent ? [child!, r] : [r]);
  }
  const silent = (r: Ranked) => unread.get(r.key) === 'silent';
  const answering = results.filter((r) => reads.has(r.key));
  const rest = results.filter((r) => !reads.has(r.key) && !silent(r));
  const order = [...answering, ...rest, ...results.filter(silent)];
  // A top result whose page was still on the way is not worse for being slow.
  for (const [i, r] of results.slice(0, 2).entries()) {
    if (unread.get(r.key) !== 'late') continue;
    order.splice(order.indexOf(r), 1);
    order.splice(i, 0, r);
  }
  return { order: order.map(r => destinations.get(r.key) ?? r), reads, unread };
}

export { COPY_SITES, webSearchTool } from './web-tools';
export const execute: ToolDef<WebSearchInput>['execute'] = async (input, ctx) => {
  const query = input.query.trim();
  if (!query) return { content: 'Give a search query.', isError: true };
  const engines = enginesFor(ctx.config.search);
  const allowed = (input.allowed ?? []).map((d) => d.trim()).filter(Boolean);
  const keys = input.read === undefined && !allowed.length && !input.recency ? referenceKeys(query) : undefined;
  const cleaned = cleanQuery(query);
  if (!cleaned) return { content: 'Give a search query with at least one search term.', isError: true };
  const q: EngineQuery = { query: cleaned, recency: input.recency, lang: queryLang(query), sites: allowed.length ? allowed : undefined, signal: ctx.signal, proxy: ctx.proxy, jar: sessionJar(ctx) };
  const blocked = [...(input.blocked ?? []), ...(ctx.config.search?.blocked ?? []), ...COPY_SITES];
  const ask = async (e: Engine, search: string) => {
    try {
      // Searches limited to the last day or week stay live.
      const key = `${ctx.sessionId ?? ''}\n${q.proxy}\n${e.cacheId ?? e.label}\n${e.label === 'SearXNG' ? searxAddress(ctx.config.search) : ''}\n${search}\n${q.recency ?? ''}\n${allowed.join(' ')}`;
      const hit = ENGINE_CACHE.get(key);
      if (hit && Date.now() - hit.at < ENGINE_CACHE_MS && q.recency !== 'day' && q.recency !== 'week') return { engine: e.label, results: hit.results };
      const results = await e.run({ ...q, query: search });
      if (results.length) {
        if (ENGINE_CACHE.size >= 512) ENGINE_CACHE.delete(ENGINE_CACHE.keys().next().value!);
        ENGINE_CACHE.set(key, { at: Date.now(), results });
      }
      return { engine: e.label, results };
    } catch (err) {
      if (ctx.signal.aborted) throw err;
      const limited = err instanceof EngineError && err.rateHost ? cooldown(err.rateHost, Math.ceil(err.pauseMs / 1000)) : undefined;
      return { engine: e.label, results: [] as SearchResult[], failed: limited ?? (e.cacheId && !(err instanceof EngineError) ? 'Search request failed.' : (err as Error).message), refused: err instanceof EngineError && err.refused, limited };
    }
  };
  const catalogs = input.recency ? [] : catalogsFor(cleaned).filter(c =>
    !blocked.some(d => hostIs(c.host, d) || hostIs(c.api, d)) && (!allowed.length || allowed.some(d => hostIs(c.host, d))));
  const lookups = catalogs.map(c => withBackoff({ label: c.label, async run(q) {
    const rows = await c.lookup(async (url, type) => {
      const res = await http(url, { headers: { 'User-Agent': UA, Accept: type }, proxy: q.proxy, redirect: 'error',
        signal: AbortSignal.any([q.signal, AbortSignal.timeout(3500)]) });
      if (!res.ok) { await res.body?.cancel(); throw statusError(res, url); }
      if (res.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== type) {
        await res.body?.cancel();
        throw new EngineError('unexpected catalog response', true);
      }
      const bytes = await readBody(res, 2 << 20);
      if (bytes.length >= 2 << 20) throw new EngineError('oversized catalog response');
      return bytes;
    }, q.proxy);
    return rows.filter(r => (c.label !== 'GitHub' && c.label !== 'crates.io') || relevantListing(query, [r])).map(r => ({ ...r, catalog: r.catalog ?? c.label }));
  } }));
  const PAID_API_ENGINES = new Set(['Exa', 'Tavily', 'Brave', 'Serper']);
  const queryStr = (e: Engine) => keys?.code && e.label === 'Bing'
    ? `"${keys.code}" ${cleaned.replace(/\b[A-Z][A-Z\d]{1,8}\s+\d{3,5}\b/, '').trim()}`
    : cleaned;
  const isDeterministicCatalogHit = (a: Awaited<ReturnType<typeof ask>>) => a.results.some(r =>
    r.catalog && r.catalog !== 'crates.io' && (
      r.catalog !== 'Python documentation' || !r.url.includes('#module-') || /\bpython\b/i.test(cleaned)
    ) && (
      r.catalog !== 'GitHub repository' || /\b[\w.-]+\/[\w.-]+\b/.test(cleaned)
    ));
  const explicitEngines = !!ctx.config.search?.engines?.length;
  const reliableAuto = !explicitEngines && engines.every(e => e.label !== 'DuckDuckGo' && e.label !== 'Bing');
  // Auto reliable mode queries only the primary engine (Exa first, then Tavily, etc.) to avoid double-billing;
  // secondary configured reliable engines step in sequentially only when the preceding engine failed.
  const primaryEngines = reliableAuto ? [engines[0]] : engines;
  const fallbackReliable = reliableAuto ? engines.slice(1) : [];
  const usedEngines = [...engines];
  const catalogFirst = lookups.length > 0 && !explicitEngines && PAID_API_ENGINES.has(primaryEngines[0]?.label ?? '');
  let answers: Awaited<ReturnType<typeof ask>>[];
  let engineAnswers: Awaited<ReturnType<typeof ask>>[] = [];
  if (catalogFirst) {
    const catAnswers = await Promise.all(lookups.map(e => ask(e, queryStr(e))));
    if (catAnswers.some(isDeterministicCatalogHit)) {
      answers = catAnswers;
    } else {
      engineAnswers = await Promise.all(primaryEngines.map(e => ask(e, queryStr(e))));
      answers = [...engineAnswers, ...catAnswers];
    }
  } else {
    const all = await Promise.all([...primaryEngines, ...lookups].map(e => ask(e, queryStr(e))));
    engineAnswers = all.slice(0, primaryEngines.length);
    answers = all;
  }
  if (fallbackReliable.length && engineAnswers.length && engineAnswers.every(a => !!a.failed)) {
    for (const fbEngine of fallbackReliable) {
      const fb = await ask(fbEngine, queryStr(fbEngine));
      engineAnswers.push(fb);
      answers.push(fb);
      if (!fb.failed) break;
    }
  }
  const trusted = (a: typeof answers[number]) => !a.failed && relevantListing(query, a.results.filter(r => {
    const host = hostOf(r.url);
    return host && !blocked.some(d => hostIs(host, d)) && (!allowed.length || allowed.some(d => hostIs(host, d)));
  }));
  let accepted = answers.filter(a => a.results.some(r => r.catalog) || trusted(a));
  const alternate = !accepted.length && focusedQuery(cleaned);
  const retry = alternate
    ? usedEngines.find(e => engineAnswers.some(a => a.engine === e.label && !a.failed && a.results.length))
      ?? usedEngines.find(e => engineAnswers.some(a => a.engine === e.label && !a.failed))
    : undefined;
  if (retry && alternate) {
    const result = await ask(retry, alternate);
    engineAnswers.push(result);
    answers.push(result);
    if (trusted(result)) accepted = [result];
  }
  let answered = accepted.length ? accepted : engineAnswers.filter(a => !a.failed);
  if (!answered.length && reliableAuto) {
    const fallback = [duckduckgo, bing].map(e => withBackoff(e, e.label));
    usedEngines.push(...fallback);
    const extra = await Promise.all(fallback.map(e => ask(e, queryStr(e))));
    engineAnswers.push(...extra);
    answers.push(...extra);
    const extraTrusted = extra.filter(trusted);
    if (extraTrusted.length) accepted = extraTrusted;
    answered = accepted.length ? accepted : extra.filter(a => !a.failed);
  }
  const failed = answers.filter((a) => a.failed).map((a) => `${a.engine} ${a.failed}`);
  const untrusted = [...new Set(answers.filter(a => a.results.length && !accepted.includes(a)).map(a => a.engine))];
  if (!answered.length) {
    if (engineAnswers.length && engineAnswers.every(a => a.refused)) {
      return { content: ['[ENGINE_UNAVAILABLE: All configured search engines are currently paused/rate-limited. Rewriting search keywords will NOT query engines; only direct known URLs or official catalogs can work right now.]', ...answers.flatMap(a => a.limited ? [a.limited] : [])].join('\n'), isError: true };
    }
    return { content: `Search failed: ${failed.join('; ')}. Try again in a minute, or fetch a page you know directly.`, isError: true };
  }
  let { results, dropped } = rankResults(answered, query, { blocked: [...(input.blocked ?? []), ...(ctx.config.search?.blocked ?? [])], preferred: ctx.config.search?.preferred, allowed });
  const limit = Math.min(Math.max(Math.trunc(input.limit ?? 8) || 1, 1), 15);
  const want = Math.min(Math.max(Math.trunc(input.read ?? 3) || 0, 0), 5, limit);
  const explicit = input.read !== undefined || allowed.length > 0;
  const references = new Map<string, string>();
  const working = usedEngines.find(e => answered.some(a => a.engine === e.label && a.results.length));
  if (keys && working && want && accepted.length) {
    for (const name of keys.names.slice(0, want)) {
      let best = results.toSorted((a, b) => manualScore(b, name) - manualScore(a, name))[0];
      if (!best || !manualScore(best, name)) {
        try {
          const hits = await working.run({ ...q, query: `"${name}(1)" ${query.split(/\s+/).slice(2, 3).join('')}` });
          const more = rankResults([{ engine: working.label, results: hits }], query, { blocked }).results;
          best = more.sort((a, b) => manualScore(b, name) - manualScore(a, name))[0];
        } catch { ctx.signal.throwIfAborted(); }
      }
      if (best && manualScore(best, name)) { references.set(best.key, name); results = [best, ...results.filter(r => r.key !== best.key)]; }
    }
    if (keys.code) {
      const best = results.find(r => URL.parse(r.url)?.pathname.split('/').includes(keys.code) && r.title.includes(keys.code));
      if (best) { references.set(best.key, keys.code); results = [best, ...results.filter(r => r.key !== best.key)]; }
    }
  }
  const opened = await readTop(results.slice(0, limit + 3), query, accepted.length || explicit ? want : 0, explicit, ctx, references, async (label, url, signal) => {
    if (!working || !/\.[a-z]{2,}$/i.test(url.hostname) || /\.(?:localhost|local|internal|home|lan)$/i.test(url.hostname) || blocked.some(d => hostIs(url.hostname, d))) return false;
    // Follow only an exact document identifier on an independently indexed HTTPS origin.
    const id = label.match(/\b(?:RFC|ISO|IEEE|IEC)\s*[-:]?\s*\d+/i)?.[0];
    if (!id) return false;
    try {
      const token = id.replace(/\W/g, '').toLowerCase();
      if (!url.pathname.toLowerCase().split('/').some(s => s.replace(/\.html?$/, '').replace(/[-_]/g, '') === token)) return false;
      const hits = await working.run({ ...q, query: `"${hostOf(url.href).split('.')[0].replace(/-/g, ' ')}"`, signal });
      return hits.some(h => URL.parse(h.url)?.origin === url.origin);
    } catch { return false; }
  });
  const reads = opened.reads;
  const weak = results.length > 0 && !reads.size && (!accepted.length || !results.some(promising));
  // Three partial leads suffice when the engines missed the subject. A caller asking for links,
  // a particular site or a result count still gets the requested list.
  results = weak && !explicit && input.limit === undefined
    ? results.sort((a, b) => b.coverage - a.coverage || b.score - a.score).slice(0, 3)
    : opened.order.slice(0, limit);
  // A weak engine can still have a useful lead. Never open it or let it displace a catalog hit.
  if (results.some(r => r.catalog) && results.length < limit && untrusted.length) {
    const seen = new Set(results.map(r => r.key));
    const weakLists = answers.filter(a => !accepted.includes(a) && usedEngines.some(e => e.label === a.engine));
    const tail = rankResults(weakLists, query, { blocked, allowed }).results.filter(r => !seen.has(r.key));
    results.push(...tail.slice(0, limit - results.length));
  }
  const sources = [...new Set(answered.map((a) => a.engine))];
  const display = {
    kind: 'links' as const,
    query,
    engines: sources,
    dropped: dropped.length,
    results: results.map((r) => {
      const read = reads.get(r.key);
      return { title: read?.title || r.title, url: r.url, snippet: r.snippet, ...(read?.date || r.date ? { date: read?.date ?? r.date } : {}), ...(read?.passages.length ? { read: read.receipt, quote: read.passages.map((p) => p.text).join('\n…\n') } : {}) };
    }),
  };
  const about = [sources.join(' + '), dropped.length ? `${dropped.length} filtered` : '', ...failed,
    retry ? `retried ${retry.label} with different terms` : '',
    untrusted.length ? `Unreliable listings from ${untrusted.join(' + ')}: insufficient query coverage. Do not cite unverified listings` : '',
  ].filter(Boolean).join(', ');
  if (!results.length) return { content: `No results for "${query}" (${about}). Try other words or fewer filters.`, display };
  let snippets = 0;
  const shown = new Set<string>();
  const asked = new Set(terms(query));
  const fields = new Map(results.map(r => [r.key, reads.has(r.key) ? matchedFields(reads.get(r.key)!, asked) : []]));
  results = results.toSorted((a, b) => fields.get(b.key)!.length - fields.get(a.key)!.length);
  const lines = results.map(r => {
    const read = reads.get(r.key);
    const date = read?.date ? ` [page date ${read.date}]` : r.date ? ` [index date ${r.date}]` : '';
    const origin = r.catalog ?? (r.engines.every(e => untrusted.includes(e)) ? 'unverified listing' : '');
    const head = `${read?.title || r.title}${date}${origin ? ` [${origin}]` : ''}\n${r.url}`;
    if (read) {
      const rows = fields.get(r.key)!;
      if (rows.length) return `Page: ${read.title || r.title}${r.catalog ? ` [${r.catalog}]` : ''}\n${r.url}\nMatched fields from this page:\n${rows.map(row => `> ${row}`).join('\n')}\n${read.quoted.split('\n').filter(line => !line.startsWith('> ') || !rows.includes(line.slice(2).trim())).join('\n')}`;
      return `Page: ${head}\n${read.quoted}`;
    }
    const why = opened.unread.get(r.key);
    const text = r.snippet.trim();
    const reason = why instanceof PageRefusal ? (why.status === 429
      ? `host ${new URL(why.address).hostname} temporarily cooling down (~${why.waitSec}s); retry later or use another source`
      : `this URL refused (HTTP ${why.status}); other pages on ${new URL(why.address).hostname} may still work`) : why && UNREAD[why];
    const lead = `Lead${reason ? ` [${reason}]` : ''}: ${head}`;
    if (!text || text === r.title || shown.has(text) || snippets >= 3) return lead;
    snippets++;
    shown.add(text);
    return `${lead}\nSnippet: ${text.length > 320 ? `${text.slice(0, 319).trimEnd()}…` : text}`;
  });
  const note = weak ? ' Partial matches only.' : !reads.size ? ' No page quotes.' : '';
  return { content: `${about}.${note}\n\n${lines.join('\n\n')}`, display };
};
