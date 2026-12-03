import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// What the settings and the model picker say about a provider: its state, the end of its key and where the key is
// kept, and how its last request failed. Every key here is made up, every server is on this computer, and nothing
// of this machine's own Favilla or Codex is read.
const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'favilla-provider-state-'));
vi.stubEnv('HOME', root);
vi.stubEnv('USERPROFILE', root);
vi.stubEnv('CODEX_HOME', path.join(root, 'codex'));
vi.stubEnv('FAVILLA_HOME', path.join(root, 'home'));
vi.stubEnv('FAVILLA_SEAL', '0');
vi.stubEnv('FAVILLA_WEB_SEARCH', 'off');
vi.stubEnv('FAVILLA_MODEL', undefined);
vi.stubEnv('FAVILLA_PROXY', undefined);
const builtins: Record<string, { env?: string[] }> = JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, '../src/catalog/providers.json'), 'utf8'));
for (const provider of Object.values(builtins)) for (const name of provider.env ?? []) vi.stubEnv(name, undefined);
for (const name of Object.keys(process.env)) if (/^(?:https?_proxy|all_proxy|no_proxy)$/i.test(name)) vi.stubEnv(name, undefined);

const { Catalog } = await import('../src/catalog/catalog');
const { createRuntime } = await import('../src/runtime');
const { startServer } = await import('../src/server/server');
const { keyTail, keyView, listingTrouble, providerState, TroubleBook } = await import('../src/server/provider-state');

const home = path.join(root, 'home');
const project = path.join(root, 'project');
fs.mkdirSync(home, { recursive: true });
fs.mkdirSync(project, { recursive: true });
const fakeKey = (tail: string) => `sk-fixture-${'0'.repeat(36)}${tail}`;
const writeAuth = (keys: Record<string, string>) => fs.writeFileSync(path.join(home, 'auth.json'), JSON.stringify({ keys }));

async function serve(handle: http.RequestListener) {
  const server = http.createServer(handle);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => new Promise<void>((resolve) => (server.closeAllConnections(), server.close(() => resolve()))) };
}
const json = (res: http.ServerResponse, status: number, body: unknown) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));

let spent: Awaited<ReturnType<typeof serve>>;
let refusing: Awaited<ReturnType<typeof serve>>;
let closed: string;
beforeAll(async () => {
  // Lists its models and turns every request down for quota, as a key whose credit has run out does.
  spent = await serve((req, res) => {
    req.resume();
    if (req.method === 'GET' && req.url?.endsWith('/models')) return json(res, 200, { data: [{ id: 'relay-large', object: 'model' }] });
    json(res, 429, { error: { message: 'You exceeded your current quota, please check your plan and billing details.', type: 'insufficient_quota', code: 'insufficient_quota' } });
  });
  refusing = await serve((req, res) => (req.resume(), json(res, 401, { error: { message: 'Invalid API key.', code: 'invalid_api_key' } })));
  const gone = await serve(() => {});
  closed = gone.origin;
  await gone.close();
});
afterAll(async () => {
  await Promise.all([spent?.close(), refusing?.close()]);
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const own = (base: string, more: Record<string, unknown> = {}) => ({ api: 'openai-chat' as const, baseUrl: `${base}/v1`, discover: 'openai' as const, local: true, ...more });

describe('what a model list failed by', () => {
  it('tells a refused key and a server that does not answer from the errors the catalogue writes', async () => {
    writeAuth({ lab: fakeKey('pX0a') });
    const catalog = new Catalog({ modelRegistry: false, providers: { lab: own(refusing.origin), gone: own(closed, { auth: 'none' }), relay: own(spent.origin, { auth: 'none' }) } });
    for (const id of ['lab', 'gone', 'relay']) await catalog.discover(id, true).catch(() => {});
    expect(listingTrouble(catalog.discoveryError('lab'))).toBe('auth');
    expect(listingTrouble(catalog.discoveryError('gone'))).toBe('network');
    expect(catalog.discoveryError('relay')).toBeUndefined();
    // The words providers and relays answer with.
    expect(listingTrouble('https://relay.example.net/v1/models -> 403')).toBe('auth');
    expect(listingTrouble('https://relay.example.net/v1/models -> 402')).toBe('quota');
    expect(listingTrouble('connect ECONNREFUSED 127.0.0.1:4877')).toBe('network');
    expect(listingTrouble('The operation was aborted due to timeout')).toBe('network');
    expect(listingTrouble('https://relay.example.net/v1/models -> 500')).toBeUndefined();
  });
});

describe('a provider’s state', () => {
  const base = { enabled: true, auth: 'key' as const, keys: 1, builtin: false, local: false, models: 3, fetching: false };
  it('puts what keeps a provider from being used before what its list says', () => {
    expect(providerState(base)).toBe('ready');
    expect(providerState({ ...base, enabled: false, keys: 0 })).toBe('off');
    expect(providerState({ ...base, keys: 0, models: 0 })).toBe('no-key');
    expect(providerState({ ...base, fetching: true, error: 'fetch failed' })).toBe('fetching');
    expect(providerState({ ...base, error: 'https://x/v1/models -> 401' })).toBe('key-refused');
    expect(providerState({ ...base, trouble: { kind: 'quota', at: 1 } })).toBe('quota');
    // A failed request is newer news than a list that came.
    expect(providerState({ ...base, trouble: { kind: 'network', at: 1 } })).toBe('unreachable');
    expect(providerState({ ...base, error: 'https://x/v1/models -> 500' })).toBe('error');
    expect(providerState({ ...base, models: 0 })).toBe('no-models');
  });

  it('says a server on this computer that asks for a key needs one, and one of Favilla’s runners that is not running is not running', () => {
    const keyless = { ...base, auth: 'none' as const, keys: 0, local: true };
    expect(providerState({ ...keyless, error: 'http://127.0.0.1:4877/v1/models -> 401' })).toBe('no-key');
    expect(providerState({ ...keyless, builtin: true, models: 0, error: 'fetch failed' })).toBe('absent');
    expect(providerState({ ...keyless, builtin: true, models: 0 })).toBe('absent');
    expect(providerState({ ...keyless, models: 0, error: 'fetch failed' })).toBe('unreachable');
    expect(providerState({ ...keyless, builtin: true, models: 2, error: 'fetch failed' })).toBe('unreachable');
  });
});

describe('a key’s end and its place', () => {
  it('shows four characters of a key of usual length, two of a short one and none of a very short one', () => {
    expect(keyTail(fakeKey('7Q2c'))).toBe('7Q2c');
    expect(keyTail('short-key-42')).toBe('42');
    expect(keyTail('tiny-key')).toBe('');
  });

  it('keeps the keys and their order as they were, and says where each came from', () => {
    const file = path.join(root, 'relay.env');
    fs.writeFileSync(file, `FIXTURE_FILE_KEY=${fakeKey('F1le')}\n`);
    vi.stubEnv('FIXTURE_ENV_KEY', `${fakeKey('E5vt')},${fakeKey('E6vt')}`);
    vi.stubEnv('FIXTURE_FILE_KEY', undefined);
    writeAuth({ envy: fakeKey('k41D'), both: fakeKey('E5vt'), plain: fakeKey('7Q2c') });
    const catalog = new Catalog({
      modelRegistry: false,
      providers: {
        envy: { ...own(spent.origin), env: ['FIXTURE_ENV_KEY'] },
        both: { ...own(spent.origin), apiKey: 'env:FIXTURE_ENV_KEY' },
        listed: { ...own(spent.origin), apiKey: fakeKey('C0nf'), apiKeys: [fakeKey('C1nf'), fakeKey('C0nf')], keyFile: file, env: ['FIXTURE_FILE_KEY'] },
        plain: own(spent.origin),
      },
    });
    const envy = catalog.provider('envy');
    expect(envy.keys).toEqual([fakeKey('E5vt'), fakeKey('E6vt'), fakeKey('k41D')]);
    expect(envy.keyFrom).toEqual([{ from: 'env', name: 'FIXTURE_ENV_KEY' }, { from: 'env', name: 'FIXTURE_ENV_KEY' }, { from: 'saved' }]);
    expect(keyView(envy.keys, envy.keyFrom)).toEqual({ key: { from: 'env', name: 'FIXTURE_ENV_KEY', tail: 'E5vt' }, saved: { tail: 'k41D', used: false } });
    // The same key saved and in the environment is one key, kept where it was found first.
    const both = catalog.provider('both');
    expect(both.keys).toEqual([fakeKey('E5vt'), fakeKey('E6vt')]);
    expect(keyView(both.keys, both.keyFrom)).toEqual({ key: { from: 'env', name: 'FIXTURE_ENV_KEY', tail: 'E5vt' } });
    const listed = catalog.provider('listed');
    expect(listed.keys).toEqual([fakeKey('C0nf'), fakeKey('C1nf'), fakeKey('F1le')]);
    expect(listed.keyFrom?.map((f) => f.from)).toEqual(['config', 'config', 'file']);
    const plain = catalog.provider('plain');
    expect(keyView(plain.keys, plain.keyFrom)).toEqual({ key: { from: 'saved', tail: '7Q2c' }, saved: { tail: '7Q2c', used: true } });
    vi.stubEnv('FIXTURE_ENV_KEY', undefined);
  });
});

describe('how a provider’s last request failed', () => {
  it('clears only the replying provider before the turn ends and reports the change once', () => {
    const book = new TroubleBook();
    book.noteTurn('relay', 'error', 'quota');
    book.noteTurn('other', 'error', 'auth');
    expect(book.noteReply('relay')).toBe(true);
    expect(book.get('relay')).toBeUndefined();
    expect(book.noteReply('relay')).toBe(false);
    expect(book.get('other')?.kind).toBe('auth');
    expect(book.empty).toBe(false);
    book.noteReply('other');
    expect(book.empty).toBe(true);
  });

  it('is marked by quota, a refused key and no answer, cleared by a turn that went through, and kept through the rest', () => {
    const book = new TroubleBook();
    expect(book.noteTurn('relay', 'error', 'quota', 5)).toBe(true);
    expect(book.get('relay')).toEqual({ kind: 'quota', at: 5 });
    expect(book.noteTurn('relay', 'error', 'overloaded')).toBe(false);
    expect(book.noteTurn('relay', 'aborted', undefined)).toBe(false);
    expect(book.get('relay')?.kind).toBe('quota');
    // A list does not tell credit: most servers give their list out either way.
    expect(book.noteListing('relay', undefined)).toBe(false);
    expect(book.noteTurn('relay', 'done', undefined)).toBe(true);
    expect(book.get('relay')).toBeUndefined();
    expect(book.noteTurn('relay', 'done', undefined)).toBe(false);
    book.noteTurn('gateway', 'error', 'network');
    expect(book.noteListing('gateway', 'fetch failed')).toBe(false);
    expect(book.noteListing('gateway', undefined)).toBe(true);
    book.noteTurn('lab', 'error', 'auth');
    expect(book.clear('lab')).toBe(true);
  });
});

describe('the providers the settings list', () => {
  it('never hold a key, say where it is kept, and say quota until a new key is saved', async () => {
    const saved = { relay: fakeKey('Rl9e'), lab: fakeKey('pX0a'), envy: fakeKey('k41D') };
    writeAuth(saved);
    vi.stubEnv('FIXTURE_ENVY_KEY', fakeKey('E5vt'));
    fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({
      modelRegistry: false, languageServers: false, checkpoints: false, skills: false,
      providers: {
        relay: { ...own(spent.origin), name: 'Fixture relay' },
        lab: own(refusing.origin),
        gone: own(closed, { auth: 'none' }),
        envy: { ...own(spent.origin), env: ['FIXTURE_ENVY_KEY'] },
      },
    }));
    const rt = createRuntime(project);
    const server = await startServer({ runtime: rt, host: '127.0.0.1', token: 'fixture' });
    const request = async (route: string, method = 'GET', body?: unknown) => {
      const res = await fetch(new URL(`api/${route}`, server.url), { method, headers: { authorization: 'Bearer fixture', 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(20_000) });
      return { status: res.status, text: await res.text() };
    };
    const view = async () => {
      const { text } = await request('providers');
      for (const key of [...Object.values(saved), fakeKey('E5vt')]) expect(text).not.toContain(key);
      return Object.fromEntries((JSON.parse(text) as { id: string }[]).map((p) => [p.id, p])) as Record<string, any>;
    };
    try {
      for (const id of ['relay', 'lab', 'gone', 'envy']) await request(`providers/${id}/discover`, 'POST', {});
      let p = await view();
      expect([p.relay.state, p.lab.state, p.gone.state, p.envy.state]).toEqual(['ready', 'key-refused', 'unreachable', 'ready']);
      expect(p.relay.key).toEqual({ from: 'saved', tail: 'Rl9e' });
      expect(p.envy.key).toEqual({ from: 'env', name: 'FIXTURE_ENVY_KEY', tail: 'E5vt' });
      expect(p.envy.saved).toEqual({ tail: 'k41D', used: false });
      expect(p.relay.fetched).toBeGreaterThan(Date.now() - 60_000);
      expect(p.deepseek.state).toBe('no-key');

      const session = await rt.start({ cwd: project, interactive: true, model: 'relay/relay-large', title: 'Quota' });
      await session.send('Add up the March invoices').catch(() => {});
      p = await view();
      expect(p.relay.state).toBe('quota');
      expect(p.relay.trouble.kind).toBe('quota');
      // Its list still comes: it is the requests that are turned down.
      await request('providers/relay/discover', 'POST', {});
      expect((await view()).relay.state).toBe('quota');
      expect((await request('providers/relay/key', 'POST', { key: fakeKey('N3wk') })).status).toBe(200);
      p = await view();
      expect(p.relay.state).toBe('ready');
      expect(p.relay.key.tail).toBe('N3wk');
    } finally {
      await server.close();
      rt.dispose();
      vi.stubEnv('FIXTURE_ENVY_KEY', undefined);
    }
  }, 60_000);

  // How the key reaches the gateway is local-gateway-key.test.ts; this is what the settings are told at each step.
  it('says a gateway added without a key needs one, that the key saved for it was turned down, and that it needs one again once the key is taken away', async () => {
    writeAuth({});
    vi.stubEnv('FAVILLA_FIXTURE_LAB_KEY', fakeKey('Env1'));
    // A gateway of one's own whose key is named in the config: a key saved beside it is said to be unused.
    const named = own(refusing.origin, { name: 'Named gateway', apiKey: 'env:FAVILLA_FIXTURE_LAB_KEY' });
    fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ modelRegistry: false, languageServers: false, checkpoints: false, skills: false, providers: { named } }));
    const rt = createRuntime(project);
    const server = await startServer({ runtime: rt, host: '127.0.0.1', token: 'fixture' });
    const request = async (route: string, body?: unknown) => {
      const res = await fetch(new URL(`api/${route}`, server.url), { method: body === undefined ? 'GET' : 'POST', headers: { authorization: 'Bearer fixture', 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(20_000) });
      return JSON.parse(await res.text());
    };
    try {
      const added = await request('providers', { name: 'Lab gateway', api: 'openai-chat', baseUrl: `${refusing.origin}/v1` });
      expect(added.state).toBe('no-key');
      expect(added.key).toBeUndefined();
      const keyed = await request(`providers/${added.id}/key`, { key: fakeKey('L4bk') });
      expect(keyed.key).toEqual({ from: 'saved', tail: 'L4bk' });
      // The key reached the server, which turned it down: a refused key, where before it was never sent.
      expect(keyed.state).toBe('key-refused');
      const bare = await request(`providers/${added.id}/key`, { key: '' });
      expect(bare.state).toBe('no-key');
      expect(bare.key).toBeUndefined();

      const both = await request('providers/named/key', { key: fakeKey('S4vd') });
      expect(both.key).toEqual({ from: 'env', name: 'FAVILLA_FIXTURE_LAB_KEY', tail: 'Env1' });
      expect(both.saved).toEqual({ tail: 'S4vd', used: false });
      const left = await request('providers/named/key', { key: '' });
      expect(left.saved).toBeUndefined();
      expect(left.key).toEqual({ from: 'env', name: 'FAVILLA_FIXTURE_LAB_KEY', tail: 'Env1' });
      expect(left.state).toBe('key-refused');
    } finally {
      await server.close();
      rt.dispose();
    }
  }, 60_000);
});
