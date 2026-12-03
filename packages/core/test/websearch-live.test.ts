import { afterEach, expect, it, vi } from 'vitest';
import { http } from '../src/net/http';
import type { ToolContext } from '../src/tools/types';
import { webFetchTool } from '../src/tools/web';
import type { Message, ToolResultPart } from '../src/types';
import { PageError, PageRefusal, readPage, type Page } from '../src/tools/webpage';
import { enginesFor, relevantListing, webSearchTool, type WebSearchInput } from '../src/tools/websearch';

vi.mock('../src/net/http', () => ({ http: vi.fn() }));
vi.mock('../src/tools/webpage', async importOriginal => ({ ...await importOriginal<typeof import('../src/tools/webpage')>(), readPage: vi.fn() }));
afterEach(() => { vi.resetAllMocks(); vi.useRealTimers(); });

it('respects an engine refusal across queries without pausing another proxy or hiding a retry after cooldown', async () => {
  vi.useFakeTimers();
  const [engine] = enginesFor({ engines: ['duckduckgo'] });
  const q = { query: 'widget', signal: new AbortController().signal, proxy: 'http://proxy.invalid' };
  vi.mocked(http).mockResolvedValueOnce(new Response('<form id="challenge-form">', { status: 202 }));
  await expect(engine.run(q)).rejects.toThrow('captcha');
  await expect(engine.run({ ...q, query: 'different widget' })).rejects.toThrow('paused');
  expect(http).toHaveBeenCalledTimes(1);
  vi.mocked(http).mockResolvedValueOnce(new Response('no results'));
  expect(await engine.run({ ...q, proxy: false })).toEqual([]);
  await vi.advanceTimersByTimeAsync(60_001);
  vi.mocked(http).mockResolvedValueOnce(new Response('no results'));
  expect(await engine.run(q)).toEqual([]);
  expect(http).toHaveBeenCalledTimes(3);
});

const page = (url: string, markdown: string): Page => ({ url, markdown, via: 'text', status: 200, bytes: markdown.length });

it('distinguishes an engine-wide refusal from ordinary no hits and still admits catalogs', async () => {
  const ctx = { config: { search: { engines: ['duckduckgo'] } }, signal: new AbortController().signal, proxy: 'http://refusal-note.invalid' } as ToolContext;
  vi.mocked(http).mockResolvedValueOnce(new Response('plain empty listing'));
  const run = (query: string) => webSearchTool.execute({ query, read: 0 }, ctx);
  expect((await run('orchard')).content).not.toContain('ENGINE_UNAVAILABLE');
  vi.mocked(http).mockResolvedValueOnce(new Response('', { status: 429 }));
  expect((await run('forest')).content).toContain('ENGINE_UNAVAILABLE');
  expect((await run('woods')).content).toContain('ENGINE_UNAVAILABLE');
  vi.mocked(http).mockResolvedValueOnce(Response.json({ doc_id: 'RFC975', title: 'Widget' }));
  expect((await run('RFC 975')).content).toContain('rfc975.txt');
  expect(http).toHaveBeenCalledTimes(3);
});
function listings(rows: [string, string, string?][]) {
  vi.mocked(http).mockImplementation(async () => new Response(rows.map(([url, title, text]) =>
    `<li class="b_algo"><h2><a href="${url}">${title}</a></h2><p class="b_lineclamp2">${text ?? ''}</p></li>`).join('')));
}
const search = (input: WebSearchInput, signal = new AbortController().signal) =>
  webSearchTool.execute(input, { config: { search: { engines: ['bing'] } }, signal, proxy: false } as ToolContext);

it('keeps anonymous site cookies within their session, path and engine, without borrowing a browser identity', async () => {
  const context = () => ({ sessionId: 'cookie-test', files: {}, proxy: false, signal: new AbortController().signal,
    config: { search: { engines: ['bing'] } } } as ToolContext);
  const ctx = context();
  vi.mocked(http).mockImplementation(async () => {
    const h = new Headers();
    h.append('set-cookie', 'visit=test; Path=/search; Secure; HttpOnly');
    h.append('set-cookie', 'other=test; Path=/different');
    h.append('set-cookie', 'gone=test; Max-Age=0');
    return new Response('', { headers: h });
  });
  const run = (q: string, c: ToolContext) => webSearchTool.execute({ query: q, read: 0 }, c);
  await run('"云+雾" OR C++ site:example.org', ctx);
  const [url, init] = vi.mocked(http).mock.calls[0];
  expect(new URL(url).searchParams.get('q')).toBe('云 雾 C++ site:example.org');
  expect(new URL(url).searchParams.get('setlang')).toBe('zh-Hans');
  expect(new URL(url).searchParams.has('mkt')).toBe(false);
  expect(init?.headers?.['User-Agent']).toMatch(/^Favilla\//);
  expect(init?.headers?.Cookie).toBeUndefined();
  await run('cookie-second', ctx);
  expect(vi.mocked(http).mock.lastCall?.[1]?.headers?.Cookie).toBe('visit=test');
  await run('cookie-third', context());
  expect(vi.mocked(http).mock.lastCall?.[1]?.headers?.Cookie).toBeUndefined();
  await run('cookie-fourth', { ...ctx, config: { search: { engines: ['duckduckgo'] } } } as ToolContext);
  expect(vi.mocked(http).mock.lastCall?.[1]?.headers?.Cookie).toBeUndefined();
  expect((await run('" OR + "', ctx)).isError).toBe(true);
});

it('uses the healthy engine without retrying a weak one and retries only a responsive engine after refusal', async () => {
  const ctx = { config: { search: { engines: ['bing', 'duckduckgo'] } }, signal: new AbortController().signal, proxy: 'http://pair.invalid' } as ToolContext;
  const strong = '<li class="b_algo"><h2><a href="https://docs.example/valve">E432 valve pressure</a></h2></li>';
  const bad = '<li class="b_algo"><h2><a href="https://noise.example/">Other material</a></h2></li>';
  const ddg = '<div class="result"><a class="result__a" href="https://noise.example/">Other material</a></div>';
  vi.mocked(http).mockImplementation(async u => new Response(u.includes('bing.com') ? strong : ddg));
  const first = await webSearchTool.execute({ query: 'valve E432 official docs', read: 0 }, ctx);
  expect(first.content).toContain('docs.example/valve');
  expect(first.content).not.toContain('https://noise.example');
  expect(first.content).toContain('Unreliable listings from DuckDuckGo');
  expect(http).toHaveBeenCalledTimes(2);
  vi.mocked(http).mockClear().mockImplementation(async u => u.includes('duckduckgo.com')
    ? new Response('', { status: 429, headers: { 'retry-after': '300' } })
    : new Response(new URL(u).searchParams.get('q') === 'E432 valve pump' ? strong : bad));
  const second = await webSearchTool.execute({ query: 'valve pump E432 official docs', read: 0 }, ctx);
  expect(second.content).toContain('retried Bing');
  expect(second.content).toContain('docs.example/valve');
  expect(http).toHaveBeenCalledTimes(3);
  expect(vi.mocked(http).mock.calls.filter(([u]) => u.includes('duckduckgo.com'))).toHaveLength(1);
});

it('honours Retry-After even if the response is a bare 429 and never retries a refused Bing listing', async () => {
  vi.useFakeTimers();
  const [engine] = enginesFor({ engines: ['bing'] });
  const q = { query: 'valve', proxy: 'http://cooldown.invalid', signal: new AbortController().signal };
  vi.mocked(http).mockResolvedValueOnce(new Response('', { status: 429, headers: { 'retry-after': '120' } }));
  await expect(engine.run(q)).rejects.toThrow('429');
  await vi.advanceTimersByTimeAsync(61_000);
  await expect(engine.run(q)).rejects.toThrow('host www.bing.com is in temporary cooldown (~59s left after rate limiting; retry later or use other sources)');
  expect(http).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(60_000);
  vi.mocked(http).mockResolvedValueOnce(new Response(''));
  expect(await engine.run(q)).toEqual([]);
});

it('requires a query identifier even for a one-word query, and preserves weak leads without treating them as evidence', async () => {
  const result = { title: 'Unrelated index', url: 'https://example.org/', snippet: '' };
  expect(relevantListing('E6003', [result])).toBe(false);
  expect(relevantListing('E6003', [{ ...result, title: 'Error E6003' }])).toBe(true);
  listings([[result.url, result.title]]);
  const out = await search({ query: 'E6003' });
  expect(out.content).toContain('Partial matches only.');
  expect(out.content).toContain('Do not cite unverified listings');
  expect(out.content).toContain(result.url);
  expect(readPage).not.toHaveBeenCalled();
});

it('ranks a verified catalog identifier ahead of untrusted leads, opening only the original', async () => {
  const original = 'https://www.rfc-editor.org/rfc/rfc9234.txt';
  vi.mocked(http).mockImplementation(async u => u.includes('rfc-editor') ? Response.json({ doc_id: 'RFC9234', title: 'Example protocol' }) :
    new Response('<li class="b_algo"><h2><a href="https://noise.invalid/x">Bananas</a></h2></li>'));
  vi.mocked(readPage).mockResolvedValue(page(original, '# RFC 9234 Example protocol\n\nThe Example protocol in RFC 9234 names the origin.'));
  const out = await search({ query: 'RFC 9234 Example protocol', read: 1 });
  expect(out.display?.kind === 'links' && out.display.results.map(r => r.url)).toEqual([original, 'https://noise.invalid/x']);
  expect(out.content).toContain('Page:');
  expect(out.content).toContain('[unverified listing]');
  expect(readPage).toHaveBeenCalledTimes(1);
  expect(readPage).toHaveBeenCalledWith(original, expect.objectContaining({ publicCatalog: true }));
  vi.mocked(http).mockClear();
  await search({ query: 'RFC 9234 Example protocol', allowed: ['example.org'], read: 0 });
  expect(vi.mocked(http).mock.calls.every(([u]) => !u.includes('rfc-editor'))).toBe(true);
});

it('keeps a healthy engine on catalog rate limit or a 200 login response', async () => {
  const strong = '<li class="b_algo"><h2><a href="https://spec.example/widget">RFC 975 widget use</a></h2></li>';
  for (const [i, response] of [new Response('<html>sign in</html>'), new Response('', { status: 429, headers: { 'retry-after': '600' } })].entries()) {
    const ctx = { proxy: `http://catalog${i}.invalid`, config: { search: { engines: ['bing'] } }, signal: new AbortController().signal } as ToolContext;
    vi.mocked(http).mockClear().mockImplementation(async u => u.includes('rfc-editor') ? response : new Response(strong));
    for (const term of ['widget use', 'widget settings']) {
      const out = await webSearchTool.execute({ query: `RFC 975 ${term}`, read: 0 }, ctx);
      expect(out.content).toContain('https://spec.example/widget');
    }
    expect(vi.mocked(http).mock.calls.filter(([u]) => u.includes('rfc-editor'))).toHaveLength(1);
  }
});

function reader() {
  const messages: Message[] = [];
  const ctx = { config: { search: { engines: ['bing'] } }, outputChars: 16000,
    signal: new AbortController().signal, proxy: false, activeMessages: () => messages } as ToolContext;
  const keep = (out: Awaited<ReturnType<typeof search>>, id: string, extra?: Partial<ToolResultPart>) =>
    messages.push({ role: 'user', time: 0, id, parts: [{ type: 'tool_result', name: 'web_fetch', callId: id, ...out, ...extra }] });
  return { ctx, messages, keep };
}

it('refers only to live results of this session and this version of the page', async () => {
  const { ctx, messages, keep } = reader();
  const url = 'https://example.org/valve?unit=psi';
  let text = 'The valve opens at 30 psi.';
  vi.mocked(readPage).mockImplementation(async u => page(u, text));
  const fetch = (u = url) => webFetchTool.execute({ url: u }, ctx);
  keep(await fetch(), 'first');
  const repeat = await fetch(url + '#pressure');
  expect(repeat.content).toContain('first [0:26]');
  expect(repeat.content).not.toContain(text);
  expect((await fetch(url + 'g')).content).toContain(text);
  const result = messages[0].parts[0] as ToolResultPart;
  for (const flag of ['pruned', 'isError', 'truncated'] as const) {
    result[flag] = true;
    expect((await fetch()).content).toContain(text);
    delete result[flag];
  }
  text = 'The valve opens at 35 psi.';
  expect((await fetch()).content).toContain(text);
  text = 'The valve opens at 30 psi.';
  expect((await webFetchTool.execute({ url }, reader().ctx)).content).toContain(text);
  messages.length = 0;
  expect((await fetch()).content).toContain(text);
});

it('keeps summaries distinct from original text and serves only the unseen part of an overlapping window', async () => {
  const { ctx, keep } = reader();
  const url = 'https://example.org/calibrate';
  const body = 'abcdefghi '.repeat(600);
  vi.mocked(readPage).mockResolvedValue(page(url, body));
  ctx.extract = vi.fn().mockResolvedValue('Calibration summary');
  const get = (args: { prompt?: string; start?: number }) => webFetchTool.execute({ url, ...args }, ctx);
  keep(await get({ prompt: 'Explain the scale' }), 'summary');
  expect((await get({ prompt: 'Explain the scale' })).content).toContain('summary from 0');
  expect((await get({})).content).not.toContain('abcdefghi');
  ctx.outputChars = 100;
  keep(await get({ start: 0 }), 'original');
  const next = await get({ start: 80 });
  expect(next.content).toContain('Shown: 100:180');
  expect(next.content).toContain(body.slice(100, 180));
  expect(ctx.extract).toHaveBeenCalledTimes(1);
  expect((await get({ start: body.length })).content).not.toContain('abcdefghi');
});

it('shares quoted evidence between searches and explicit fetches without treating leads as reads', async () => {
  const { ctx, keep } = reader();
  const query = 'valve pressure';
  const url = 'https://example.org/pressure';
  const text = 'Maximum valve pressure is 8 bar.';
  listings([[url, query]]);
  vi.mocked(readPage).mockResolvedValue(page(url, text));
  keep(await webSearchTool.execute({ query, read: 0 }, ctx), 'listing');
  const hit = await webSearchTool.execute({ query }, ctx);
  expect(hit.content).toContain(text);
  keep(hit, 'source');
  expect((await webFetchTool.execute({ url, prompt: query }, ctx)).content).not.toContain(text);
  expect((await webSearchTool.execute({ query }, ctx)).content).toContain('source [0:32]');
  const other = reader();
  other.keep(await webFetchTool.execute({ url }, other.ctx), 'original');
  expect((await webSearchTool.execute({ query }, other.ctx)).content).not.toContain(text);
});

it.each(['search', 'fetch'])('prints the full definition receipt only with the entire new quote on %s', async kind => {
  const url = 'https://docs.example/library#river.Stream', query = 'river.Stream river flow';
  const unit = 'class river.Stream\n\nReads the river flow.', text = `# Reference\n\n${unit}\n\n## Next\n\nSibling topic`;
  const start = text.indexOf(unit), end = start + unit.length;
  const expected = `[Definition block for #river.Stream shown in full (${start}:${end} of ${text.length} chars). Other sections of this page are not shown here and may state related options or constraints.]`;
  listings([[url, query]]);
  vi.mocked(readPage).mockResolvedValue(page(url, text));
  const { ctx, keep } = reader();
  const run = () => kind === 'search' ? webSearchTool.execute({query}, ctx) : webFetchTool.execute({url}, ctx);
  const full = await run();
  expect(full.content).toContain(expected);
  expect(full.content).toContain('Reads the river flow.');
  expect(full.content).not.toContain('Continue with start');
  expect(readPage).toHaveBeenCalledTimes(1);
  ctx.outputChars = 10;
  keep(await webFetchTool.execute({url, start}, ctx), 'overlap');
  ctx.outputChars = 16000;
  const partial = await run();
  expect(partial.content).toContain('Reads the river flow.');
  expect(partial.content).not.toContain('shown in full');
  keep(partial, 'rest');
  expect((await run()).content).not.toContain('shown in full');
});

it('reads the command manuals named on two different project pages', async () => {
  const query = 'pack unpack compare formats manuals';
  const roots = ['https://tools.example/project/pack', 'https://archive.example/unpack/'];
  listings(roots.map((u, i) => [u, i ? 'Unpack utility' : 'Pack utility']));
  vi.mocked(readPage).mockImplementation(async u => {
    const name = u.includes('tools.example') ? 'pack' : 'unpack';
    return roots.includes(u) ? { ...page(u, 'Commands'), links: [{ text: `${name}(1)`, href: new URL(`/man/${name}.1.html`, u).href }] } :
      page(u, `${query}: available file formats and options for ${name}.`);
  });
  const out = await search({ query });
  expect(out.content).toContain('https://tools.example/man/pack.1.html');
  expect(out.content).toContain('https://archive.example/man/unpack.1.html');
  expect(readPage).toHaveBeenCalledTimes(4);
});

it('keeps an unconfirmed external standard as a reference rather than opening it', async () => {
  const url = 'https://reference.example/status/515';
  listings([[url, '515 status reference']]);
  vi.mocked(readPage).mockResolvedValue({ ...page(url, 'HTTP 515 specification section. RFC 7654 section 3.'),
    links: [{ text: 'RFC 7654 section 3', href: 'https://publisher.example/spec/rfc7654#section-3' }] });
  await search({ query: 'HTTP 515 original specification section' });
  expect(readPage).toHaveBeenCalledTimes(1);
});

it('puts matching fields under the address of the page they came from', async () => {
  const query = 'pump inlet pressure limit';
  const spec = 'https://parts.example/details';
  listings([['https://service.example/pump', query], [spec, query]]);
  vi.mocked(readPage).mockImplementation(async u => page(u, u === spec ?
    'Pump specifications\n\n| Inlet pressure | 80 kPa |\n| Width | 50 mm |' : 'The pump inlet pressure limit is documented separately.'));
  const { content } = await search({ query });
  expect(content.indexOf(spec)).toBeLessThan(content.indexOf('https://service.example'));
  expect(content).toContain(`${spec}\nMatched fields from this page:\n> | Inlet pressure | 80 kPa |`);
});

it('only opens useful leads by default, respects read:0 and can read a specified domain with sparse listings', async () => {
  const url = 'https://manual.example/item';
  listings([[url, 'Widget'], ['https://other.example/item', 'Calendar']]);
  const query = 'Widget transient queue overflow handler';
  vi.mocked(readPage).mockImplementation(async u => page(u, query));
  await search({ query, read: 0 });
  expect(readPage).not.toHaveBeenCalled();
  await search({ query });
  expect(vi.mocked(readPage).mock.calls.map(([u]) => u)).toEqual([url]);
  await search({ query, allowed: ['other.example'], read: 4 });
  expect(vi.mocked(readPage).mock.calls[1][0]).toBe('https://other.example/item');
});

it('replaces failures within a budget, without parallel requests to the same host or retrying a refused host', async () => {
  const query = 'parallel widget routing';
  const urls = ['a/1', 'a/2', 'b/1', 'c/1', 'd/1', 'd/2', 'e/1', 'f/1'].map(s => `https://${s.replace('/', '.example/')}`);
  listings(urls.map(u => [u, query]));
  const busy = new Set<string>();
  let peak = 0;
  vi.mocked(readPage).mockImplementation(async u => {
    const host = new URL(u).hostname;
    if (busy.has(host)) throw Error('concurrent reads on one host');
    busy.add(host);
    peak = Math.max(peak, busy.size);
    await Promise.resolve();
    busy.delete(host);
    if (u === urls[0]) throw new PageError('refused', 429);
    return page(u, query);
  });
  const out = await search({ query, read: 5 });
  expect(vi.mocked(readPage).mock.calls.map(([u]) => u)).not.toContain(urls[1]);
  expect(peak).toBe(3);
  expect(readPage).toHaveBeenCalledTimes(6);
  expect(out.display?.kind === 'links' && out.display.results.filter(r => r.quote)).toHaveLength(5);
});

it.each([403, 412, 429])('labels a refused lead and scopes the next same-host read for %i', async status => {
  const query = `river gauge ${status}`, one = `https://meter.example/${status}`, two = `${one}/other`;
  listings([[one, query], [two, query]]);
  vi.mocked(readPage).mockImplementation(async url => {
    if (url === one) throw new PageRefusal(one, status, 0, status === 429 ? 90 : undefined);
    return page(url, query);
  });
  const out = await search({query, read: 2});
  const reason = status === 429 ? 'host meter.example temporarily cooling down (~90s); retry later or use another source' :
    `this URL refused (HTTP ${status}); other pages on meter.example may still work`;
  expect(out.content).toContain(`Lead [${reason}]: ${query}\n${one}`);
  if (status === 429) expect(out.content).toContain(`Lead [${reason}]: ${query}\n${two}`);
  expect(readPage).toHaveBeenCalledTimes(status === 429 ? 1 : 2);
});

it('quotes the foreign page, keeping wording found only in an engine snippet out of the quote', async () => {
  listings([['https://local.example/report', '鹤群迁徙调查 报告'], ['https://birds.example/count', 'Migration survey', 'The spring crane count was ninety.']]);
  vi.mocked(readPage).mockImplementation(async u => page(u, u.includes('birds') ? 'The spring migration survey counted eighty cranes.' : '鹤群迁徙调查报告实录。'));
  const out = await search({ query: '鹤群迁徙调查 报告' });
  const foreign = out.display?.kind === 'links' && out.display.results.find(r => r.url.includes('birds'));
  expect(foreign && foreign.quote).toContain('eighty');
  expect(foreign && foreign.quote).not.toContain('ninety');
});

it('separates page quotes, page dates and index dates, and prints a duplicate snippet only once', async () => {
  const query = 'calibration sensor offset';
  listings([['https://instrument.example/a', query, 'Mar 2, 2025 · Index wording only.'],
    ...['x', 'y'].map((h): [string, string, string] => [`https://${h}.example/b`, 'Another sensor', 'Jan 2, 2026 · A shared summary from the engine.'])]);
  vi.mocked(readPage).mockImplementation(async u => ({ ...page(u, 'Measured calibration sensor offset: 11.'), updated: '2026-02-03' }));
  const { content } = await search({ query, read: 1 });
  expect(content).toContain('Page: calibration sensor offset [page date 2026-02-03]');
  expect(content).toContain('> Measured calibration sensor offset: 11.');
  expect(content).not.toContain('Index wording only.');
  expect(content).toContain('Lead: Another sensor [index date 2026-01-02]');
  expect(content.match(/Snippet: A shared summary/g)).toHaveLength(1);
});

it('reports weak searches as partial leads and honours an explicit result count', async () => {
  listings(Array.from({ length: 7 }, (_, i) => [`https://s${i}.example/item`, 'Generic directory']));
  const query = 'harbour vessel registration renewal';
  const weak = await search({ query });
  expect(weak.content).toContain('Partial matches only.');
  expect(weak.display?.kind === 'links' && weak.display.results).toHaveLength(3);
  const all = await search({ query, read: 0, limit: 6 });
  expect(all.display?.kind === 'links' && all.display.results).toHaveLength(6);
  expect(readPage).not.toHaveBeenCalled();
});

it('stops outstanding pages at the deadline and on caller cancellation without starting another', async () => {
  vi.useFakeTimers();
  for (const cancel of [false, true]) {
    const query = `slow widget response ${cancel}`;
    listings(['a', 'b', 'c', 'd'].map(h => [`https://${h}.example/slow`, query]));
    const controller = new AbortController();
    const signals: AbortSignal[] = [];
    vi.mocked(readPage).mockImplementation((_u, { signal }) => new Promise((_resolve, reject) => {
      signals.push(signal);
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    }));
    const result = search({ query }, controller.signal);
    const check = cancel ? expect(result).rejects.toThrow() : expect(result).resolves.toHaveProperty('display.kind', 'links');
    await vi.advanceTimersByTimeAsync(0);
    expect(signals).toHaveLength(3);
    if (cancel) controller.abort();
    else await vi.advanceTimersByTimeAsync(4500);
    await check;
    expect(signals.every(s => s.aborted)).toBe(true);
    await vi.advanceTimersByTimeAsync(5000);
    expect(signals).toHaveLength(3);
  }
});

it('uses the host slot for a corroborated procedure and returns its late quote without another grace period', async () => {
  vi.useFakeTimers();
  const query = 'widget alignment fault';
  const good = 'https://guide.example/procedure';
  listings([['https://guide.example/overview', query, 'Generic blurb'], [good, query, 'Rotate collar then tighten'],
    ['https://shop.example/notes', query, 'Measure collar travel then tighten']]);
  vi.mocked(readPage).mockImplementation(async (u) => {
    if (u !== good) throw new PageError('refused', 403);
    await new Promise(resolve => setTimeout(resolve, 4600));
    return page(u, `${query}: rotate the collar then tighten the nut.`);
  });
  const result = search({ query });
  await vi.advanceTimersByTimeAsync(4600);
  expect((await result).content).toContain('rotate the collar then tighten the nut');
  expect(vi.mocked(readPage).mock.calls[0][0]).toBe(good);
});

it.each(['detail', 'failed', 'offsite', 'explicit'] as const)('follows only one directory link and keeps evidence on %s', async mode => {
  const root = 'https://reference.example/catalog';
  const leaf = 'https://reference.example/valves';
  const query = `valve pressure setting ${mode}`;
  listings([[root, 'Valve pressure reference']]);
  vi.mocked(readPage).mockImplementation(async u => {
    if (u === leaf && mode === 'failed') throw new PageError('not available');
    const text = u === root ? 'Valve pressure settings\nOther instruments\nCalibration' : 'The valve pressure setting is 16 kPa.';
    return { ...page(u, text), links: [
      { at: 0, text: 'Valve pressure settings', href: mode === 'offsite' ? 'https://different.example/item' : u === root ? leaf : leaf + '/more' },
      { at: 24, text: 'Other instruments', href: root + '/other' }, { at: 42, text: 'Calibration', href: root + '/calibrate' },
    ] };
  });
  const { content } = await search({ query, ...(mode === 'explicit' ? { read: 1 } : {}) });
  expect(readPage).toHaveBeenCalledTimes(mode === 'detail' || mode === 'failed' ? 2 : 1);
  expect(content).toContain(mode === 'detail' ? '16 kPa' : 'Other instruments');
  if (mode === 'detail') {
    expect(content).toContain(`\n${leaf}\n`);
    expect(content).toContain(`\n${root}\n`);
    expect(content).toContain('Other instruments');
    expect(vi.mocked(readPage).mock.calls[1][1].linkedDocument).toBe(true);
  }
});

it('prefers Exa primary over Tavily without double-billing, falls back to Tavily only on Exa failure, and skips paid APIs on Catalog-First hits', async () => {
  expect(enginesFor({ tavilyKey: 'tvly-test', exaKey: 'exa-test', serperKey: 'serp-test' }).map(e => e.label)).toEqual(['Exa', 'Tavily', 'Serper']);

  // Both Exa and Tavily configured: Exa succeeds -> Tavily is NOT called.
  vi.mocked(http).mockImplementation(async (u, init) => {
    if (u === 'https://api.exa.ai/search') {
      expect(init?.headers?.['x-api-key']).toBe('exa-test');
      return Response.json({ results: [{ title: 'Valve docs', url: 'https://docs.example/valve', highlights: ['Valve specification'], publishedDate: '2026-03-01' }] });
    }
    throw Error(`unexpected url (should not double-bill Tavily): ${u}`);
  });
  const ok = await webSearchTool.execute(
    { query: 'valve specification', read: 0 },
    { config: { search: { exaKey: 'exa-test', tavilyKey: 'tvly-test' } }, signal: new AbortController().signal, proxy: false } as ToolContext,
  );
  expect(ok.content).toContain('Exa');
  expect(ok.content).toContain('https://docs.example/valve');
  expect(http).toHaveBeenCalledTimes(1);

  // Exa responds 200 with empty results -> Tavily is STILL not called (no double-billing when Exa did not fail).
  vi.mocked(http).mockClear().mockImplementation(async u => {
    if (u === 'https://api.exa.ai/search') return Response.json({ results: [] });
    throw Error(`should not bill Tavily when Exa returned 200 empty: ${u}`);
  });
  const emptyOk = await webSearchTool.execute(
    { query: 'nonexistent-uuid-999111', read: 0 },
    { config: { search: { exaKey: 'exa-test', tavilyKey: 'tvly-test' } }, signal: new AbortController().signal, proxy: false } as ToolContext,
  );
  expect(emptyOk.content).toContain('No results');
  expect(http).toHaveBeenCalledTimes(1);

  // Exa fails (429) -> Tavily steps in sequentially without hitting DuckDuckGo/Bing.
  vi.mocked(http).mockClear().mockImplementation(async (u, init) => {
    if (u === 'https://api.exa.ai/search') return new Response('', { status: 429, headers: { 'retry-after': '120' } });
    if (u === 'https://api.tavily.com/search') {
      expect(init?.headers?.Authorization).toBe('Bearer tvly-test');
      return Response.json({ results: [{ title: 'Valve backup', url: 'https://docs.example/valve-tvly', content: 'Valve specification', published_date: '2026-03-01' }] });
    }
    throw Error(`unexpected url: ${u}`);
  });
  const tvFb = await webSearchTool.execute(
    { query: 'valve backup', read: 0 },
    { config: { search: { exaKey: 'exa-test', tavilyKey: 'tvly-test' } }, signal: new AbortController().signal, proxy: 'http://exa-fail-tvly.invalid' } as ToolContext,
  );
  expect(tvFb.content).toContain('Tavily');
  expect(tvFb.content).toContain('https://docs.example/valve-tvly');
  expect(http).toHaveBeenCalledTimes(2);

  // Only Exa configured and fails -> falls back to keyless DuckDuckGo + Bing.
  vi.mocked(http).mockClear().mockImplementation(async u => {
    if (u === 'https://api.exa.ai/search') return new Response('', { status: 429, headers: { 'retry-after': '120' } });
    if (u.includes('bing.com')) return new Response('<li class="b_algo"><h2><a href="https://docs.example/fallback">Valve fallback</a></h2></li>');
    return new Response('');
  });
  const fb = await webSearchTool.execute(
    { query: 'valve fallback', read: 0 },
    { config: { search: { exaKey: 'exa-test' } }, signal: new AbortController().signal, proxy: 'http://fallback.invalid' } as ToolContext,
  );
  expect(fb.content).toContain('https://docs.example/fallback');

  // Deterministic catalog hit skips paid Exa call even when SearXNG is also configured as secondary fallback.
  vi.mocked(http).mockClear().mockImplementation(async u => {
    if (u === 'https://doc.rust-lang.org/error_codes/E0382.html') {
      return new Response('<html><title>E0382</title><body>Error E0382</body></html>', { headers: { 'content-type': 'text/html; charset=utf-8' } });
    }
    throw Error(`should skip paid API when deterministic catalog hits: ${u}`);
  });
  const catFirst = await webSearchTool.execute(
    { query: 'Rust E0382 borrow of moved value', read: 0 },
    { config: { search: { exaKey: 'exa-test', tavilyKey: 'tvly-test', searxng: 'http://localhost:8080' } }, signal: new AbortController().signal, proxy: false } as ToolContext,
  );
  expect(catFirst.content).toContain('https://doc.rust-lang.org/error_codes/E0382.html');
  expect(http).toHaveBeenCalledTimes(1);
});
