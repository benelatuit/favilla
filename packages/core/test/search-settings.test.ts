import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'favilla-search-settings-'));
const home = path.join(root, 'home'), project = path.join(root, 'project');
vi.stubEnv('FAVILLA_HOME', home);
vi.stubEnv('FAVILLA_DEBUG', '1');
for (const name of ['BRAVE_API_KEY', 'BRAVE_SEARCH_API_KEY', 'EXA_API_KEY', 'TAVILY_API_KEY', 'SERPER_API_KEY', 'SEARXNG_URL']) vi.stubEnv(name, undefined);
const alias = 'fixture-brave-env', env = 'fixture-exa-env', saved = 'fixture-exa-saved', draft = 'fixture-draft';
vi.stubEnv('BRAVE_SEARCH_API_KEY', alias);
vi.stubEnv('EXA_API_KEY', env);
const disk = path.join(home, 'config.json'), local = path.join(project, '.favilla', 'config.json');
fs.mkdirSync(home, { recursive: true });
fs.mkdirSync(path.dirname(local), { recursive: true });
fs.writeFileSync(disk, JSON.stringify({ search: { preferred: ['example.org'] }, modelRegistry: false, checkpoints: false,
  model: 'fixture/m', providers: { fixture: { baseUrl: 'http://127.0.0.1:1/v1', api: 'openai-chat', auth: 'none', discover: false, models: { m: { contextWindow: 64000 } } } } }));
const projectText = JSON.stringify({ search: { exaKey: 'project-ignored' } });
fs.writeFileSync(local, projectText);

let origin: string;
const hosts = ['api.search.brave.com', 'api.tavily.com', 'api.exa.ai', 'google.serper.dev'];
vi.mock('../src/net/http', async original => {
  const net = await original<typeof import('../src/net/http')>();
  return { ...net, http: (url: string, init: import('../src/net/http').HttpInit) => {
    const u = new URL(url);
    if (!hosts.includes(u.hostname)) throw new Error('Unexpected search destination');
    return net.http(`${origin}/${u.hostname}${u.pathname}${u.search}`, { ...init, proxy: false });
  } };
});
const { createRuntime } = await import('../src/runtime');
const { startServer } = await import('../src/server/server');
const { webSearchTool } = await import('../src/tools/websearch');
let rt: ReturnType<typeof createRuntime>, server: Awaited<ReturnType<typeof startServer>>, cookie: string;
const seen: { url: URL; headers: http.IncomingHttpHeaders; body: Record<string, unknown> }[] = [];
let status = 200, invalid = false, offline = false;
const upstream = http.createServer(async (req, res) => {
  let text = '';
  for await (const part of req) text += part;
  const url = new URL(req.url!, origin);
  seen.push({ url, headers: req.headers, body: text ? JSON.parse(text) : {} });
  if (offline) return res.destroy();
  const secret = String(req.headers['x-api-key'] ?? req.headers.authorization ?? req.headers['x-subscription-token']);
  if (status === 302) res.setHeader('location', `${origin}/unexpected`);
  res.writeHead(status, { 'content-type': 'application/json' });
  if (status !== 200 || invalid) return res.end(`Refused ${secret}`);
  const rows = [{ title: 'Widget catalog', url: 'https://example.org/widgets', content: 'Widget catalog' }];
  res.end(JSON.stringify({ results: [...rows, { ...rows[0], title: secret }], organic: [], web: { results: rows } }));
});
beforeAll(async () => {
  await new Promise<void>(r => upstream.listen(0, '127.0.0.1', r));
  origin = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
  rt = createRuntime(project);
  server = await startServer({ runtime: rt, host: '127.0.0.1', token: 'fixture' });
  const login = await fetch(new URL('/?token=fixture', server.url), { redirect: 'manual' });
  cookie = login.headers.getSetCookie()[0].split(';')[0];
});
afterAll(async () => {
  await server?.close(); rt?.dispose();
  upstream.closeAllConnections(); await new Promise<void>(r => upstream.close(() => r()));
  vi.unstubAllEnvs(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});
const call = (method: string, body?: unknown, test = false, extra?: Record<string, string>) => fetch(new URL(`/api/search${test ? '/test' : ''}`, server.url), {
  method, headers: { cookie, origin: new URL(server.url).origin, 'content-type': 'application/json', ...extra }, body: JSON.stringify(body),
});
const state = async (method = 'GET', body?: unknown) => {
  const res = await call(method, body);
  expect(res.status).toBe(200);
  const text = await res.text();
  for (const secret of [alias, env, saved, draft]) expect(text).not.toContain(secret);
  return JSON.parse(text);
};

it('changes only global fields, returns metadata, and rotates credentials for an already open session', async () => {
  const session = await rt.start({ cwd: project });
  const search = () => webSearchTool.execute({ query: 'widget catalog', read: 0 }, session['toolContext']({ type: 'tool_call', name: 'web_search', id: 'w', input: {} }, new AbortController().signal));
  const initial = await state();
  expect(initial.keys.brave).toEqual({ configured: true, source: 'env', env: 'BRAVE_SEARCH_API_KEY' });
  expect(initial.keys.exa).toEqual({ configured: true, source: 'env', env: 'EXA_API_KEY' });
  expect(initial.keys.serper).toEqual({ configured: false, source: null, env: 'SERPER_API_KEY' });
  const abort = new AbortController();
  const events = await fetch(new URL('/api/events', server.url), { headers: { cookie }, signal: abort.signal });
  try {
    const first = await state('PUT', { engines: ['exa'], searxng: origin, basis: initial.basis });
    expect(first.searxng).toBe(origin);
    expect(first.engines).toEqual(['exa']);
    const result = await search();
    expect(result.content).toContain('Widget catalog');
    expect(JSON.stringify(result)).not.toContain(env);
    expect(seen.at(-1)?.headers['x-api-key']).toBe(env);
    const changed = await state('PUT', { exaKey: saved, tavilyKey: 'tvly-fixture', braveKey: 'brave-fixture', serperKey: 'serper-fixture' });
    for (const key of ['exa', 'brave', 'tavily', 'serper']) expect(changed.keys[key].source).toBe('settings');
    expect(fs.readFileSync(local, 'utf8')).toBe(projectText);
    expect(JSON.parse(fs.readFileSync(disk, 'utf8')).search).toMatchObject({ preferred: ['example.org'], exaKey: saved });
    const before = seen.length;
    expect((await search()).content).toContain('Widget catalog');
    expect(seen.length).toBe(before + 1);
    expect(seen.at(-1)?.headers['x-api-key']).toBe(saved);
    vi.stubEnv('BRAVE_API_KEY', 'fixture-brave-primary');
    expect((await state()).keys.brave.source).toBe('settings');
    const fallback = await state('PUT', { braveKey: '' });
    expect(fallback.keys.brave).toEqual({ configured: true, source: 'env', env: 'BRAVE_API_KEY' });
    vi.stubEnv('BRAVE_API_KEY', undefined);
    const reader = events.body!.getReader();
    let wire = '';
    while (!wire.includes('server.config')) wire += new TextDecoder().decode((await reader.read()).value);
    expect(wire).toContain('data: {"type":"server.config"}');
    expect(wire).not.toContain(saved);
    expect(JSON.stringify(session.messages)).not.toContain(saved);
  } finally { abort.abort(); }
  const cleared = await state('PUT', { exaKey: '', braveKey: null, serperKey: '', tavilyKey: ' ', engines: [], searxng: null });
  expect(cleared.keys.exa.source).toBe('env'); expect(cleared.keys.tavily.configured).toBe(false);
  expect(cleared.engines).toEqual([]); expect(cleared.searxng).toBe('');
  expect(JSON.parse(fs.readFileSync(disk, 'utf8')).search).toEqual({ preferred: ['example.org'] });
});

it('probes exactly one provider with the draft, saved or environment key without saving, logging or echoing it', async () => {
  await state('PUT', { exaKey: saved });
  const before = fs.readFileSync(disk, 'utf8');
  for (const [engine, header, credential] of [['brave', 'x-subscription-token', alias], ['tavily', 'authorization', `Bearer ${draft}`], ['exa', 'x-api-key', saved], ['serper', 'x-api-key', draft]]) {
    const n = seen.length;
    const reply = await call('POST', { engine, ...(['serper','tavily'].includes(engine) ? { key: draft } : {}) }, true);
    expect(await reply.json()).toEqual({ ok: true, elapsedMs: expect.any(Number), status: null, reason: null });
    expect(seen.length).toBe(n + 1);
    const req = seen[n]; expect(req.headers[header]).toBe(credential);
    expect(req.url.searchParams.get('count') ?? req.body.numResults ?? req.body.max_results ?? req.body.num).toEqual(engine === 'brave' ? '1' : 1);
  }
  try {
    for (const code of [401, 403, 429, 502, 302, 200]) {
      status = code; invalid = code === 200;
      const n = seen.length;
      const reply = await (await call('POST', { engine: 'exa', key: draft }, true)).json();
      expect(reply).toMatchObject({ ok: false, status: code, elapsedMs: expect.any(Number), reason: expect.any(String) });
      expect(JSON.stringify(reply)).not.toContain(draft); expect(seen.length).toBe(n + 1);
    }
    offline = true;
    const failed = await (await call('POST', { engine: 'exa', key: draft }, true)).json();
    expect(failed).toMatchObject({ ok: false, status: null, elapsedMs: expect.any(Number) });
    expect(JSON.stringify(failed)).not.toContain(draft);
  } finally { status = 200; invalid = false; offline = false; }
  expect(fs.readFileSync(disk, 'utf8')).toBe(before);
  const log = path.join(home, 'logs/debug.log');
  if (fs.existsSync(log)) for (const secret of [draft, saved, alias]) expect(fs.readFileSync(log, 'utf8')).not.toContain(secret);
});

it('rejects non-page probes, remote requests and invalid settings without echoing input or contacting any provider', async () => {
  const n = seen.length;
  const denied: Record<string, string>[] = [{ cookie: '', authorization: 'Bearer fixture' }, { origin: '' }, { origin: 'https://other.invalid' }, { 'x-favilla-device': 'phone' }];
  for (const headers of denied) {
    expect((await call('POST', { engine: 'exa' }, true, headers)).status).toBe(403);
  }
  for (const body of [{ engine: 'bing' }, { engine: 'exa', key: { bad: draft } }, { engine: 'exa', url: origin }]) {
    const res = await call('POST', body, true); expect(res.status).toBe(400); expect(await res.text()).not.toContain(draft);
  }
  for (const body of [{ engines: [draft] }, { searxng: `https://user:${draft}@example.org` }, { exaKey: `bad\n${draft}` }]) {
    const res = await call('PUT', body); expect(res.status).toBe(400); expect(await res.text()).not.toContain(draft);
  }
  const missing = await (await call('POST', { engine: 'serper', key: '' }, true)).json();
  expect(missing).toMatchObject({ ok: false, status: null }); expect(seen.length).toBe(n);
});
