import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// A gateway on this computer, added without a key, that turns out to need one. The key saved for it afterwards was
// never sent: adding it set the provider to need none, and a provider that needs none has no key read for it.

const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'favilla-gateway-key-'));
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

const { createRuntime } = await import('../src/runtime');
const { startServer } = await import('../src/server/server');
const { loadGlobalConfigRaw } = await import('../src/config/config');

const home = path.join(root, 'home');
const project = path.join(root, 'project');
fs.mkdirSync(home, { recursive: true });
fs.mkdirSync(project, { recursive: true });
const fakeKey = (tail: string) => `sk-fixture-${'0'.repeat(36)}${tail}`;
const SAVED = fakeKey('S4vd');
const NAMED = fakeKey('Env1');

// Each provider has its own URL so the test can inspect exactly what the gateway received.
const seen: { path: string; auth?: string }[] = [];
const last = (prefix: string) => seen.filter((r) => r.path.startsWith(prefix)).at(-1);
let gateway: http.Server;
let origin: string;
beforeAll(async () => {
  gateway = http.createServer((req, res) => {
    req.resume();
    seen.push({ path: req.url ?? '', auth: req.headers.authorization });
    // A gateway that asks for a key: its list for a request that carries one, a refusal for one that does not.
    if (req.url !== '/pg/v1/models' && !req.headers.authorization) return res.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { message: 'Missing API key.' } }));
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: [{ id: 'gateway-small', object: 'model' }] }));
  });
  await new Promise<void>((resolve) => gateway.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(gateway.address() as AddressInfo).port}`;
});
afterAll(async () => {
  gateway.closeAllConnections();
  await new Promise<void>((resolve) => gateway.close(() => resolve()));
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('a key saved for a server on this computer that was added without one', () => {
  it('sends no Authorization header for a configured auth none provider with no saved key', async () => {
    fs.writeFileSync(path.join(home, 'auth.json'), JSON.stringify({ keys: {} }));
    const pg = { auth: 'none', api: 'openai-chat', discover: 'openai', baseUrl: `${origin}/pg/v1` };
    fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ modelRegistry: false, providers: { pg } }));
    const rt = createRuntime(project);
    try {
      await rt.catalog.discover('pg', true);
      expect(last('/pg/')).toEqual({ path: '/pg/v1/models', auth: undefined });
    } finally {
      rt.dispose();
    }
  });

  it('is sent from then on, and the server needs none again once the last key is taken away', async () => {
    fs.writeFileSync(path.join(home, 'auth.json'), JSON.stringify({ keys: {} }));
    vi.stubEnv('FAVILLA_FIXTURE_GATEWAY_KEY', NAMED);
    // The same gateway under a provider whose key is named in the config: a key saved beside it and taken away again
    // leaves it keyed, with the named key.
    const named = { name: 'Named gateway', api: 'openai-chat', baseUrl: `${origin}/b/v1`, discover: 'openai', local: true, apiKey: 'env:FAVILLA_FIXTURE_GATEWAY_KEY' };
    fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ modelRegistry: false, languageServers: false, checkpoints: false, skills: false, providers: { named } }));
    const rt = createRuntime(project);
    const server = await startServer({ runtime: rt, host: '127.0.0.1', token: 'fixture' });
    const post = async (route: string, body: unknown) => {
      const res = await fetch(new URL(`api/${route}`, server.url), { method: 'POST', headers: { authorization: 'Bearer fixture', 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(20_000) });
      return JSON.parse(await res.text());
    };
    const auth = (id: string) => loadGlobalConfigRaw().providers?.[id]?.auth;
    try {
      const added = await post('providers', { name: 'Office gateway', api: 'openai-chat', baseUrl: `${origin}/a/v1` });
      expect(auth(added.id)).toBe('none');
      expect(last('/a/')?.auth).toBeUndefined();

      const keyed = await post(`providers/${added.id}/key`, { key: SAVED });
      expect(auth(added.id)).toBeUndefined();
      expect(last('/a/')?.auth).toBe(`Bearer ${SAVED}`);
      expect(keyed.models.map((m: { id: string }) => m.id)).toContain('gateway-small');

      await post(`providers/${added.id}/key`, { key: '' });
      expect(auth(added.id)).toBe('none');
      expect(last('/a/')?.auth).toBeUndefined();

      await post('providers/named/key', { key: SAVED });
      expect(auth('named')).toBeUndefined();
      await post('providers/named/key', { key: '' });
      expect(auth('named')).toBeUndefined();
      expect(last('/b/')?.auth).toBe(`Bearer ${NAMED}`);
    } finally {
      await server.close();
      rt.dispose();
    }
  }, 60_000);
});
