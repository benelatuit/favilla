import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Catalog } from '../src/catalog/catalog';
import { createRuntime } from '../src/runtime';
import { startServer } from '../src/server/server';
import type { FavillaConfig } from '../src/config/config';
import * as transport from '../src/net/http';
import { OpenAIChatAdapter } from '../src/providers/openai-chat';

let home: string, file: string, config: FavillaConfig, now: number;
let gateway: http.Server, reply: (res: http.ServerResponse) => void, calls: string[];
const cache = (ids: string[], fetched = now) => JSON.stringify({ fetched, models: ids.map((id) => ({ id })) });
const ids = (list: { id: string }[]) => list.map((m) => m.id);

beforeEach(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'favilla-discovery-'));
  vi.stubEnv('FAVILLA_HOME', home);
  fs.mkdirSync(path.join(home, 'cache'));
  file = path.join(home, 'cache/models-pg.json');
  now = Date.now();
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  calls = [];
  reply = (res) => res.end(JSON.stringify({ data: [{ id: 'new' }] }));
  gateway = http.createServer((req, res) => { calls.push(req.url!); reply(res); });
  await new Promise<void>((r) => gateway.listen(0, '127.0.0.1', r));
  config = { model: 'pg/old', modelRegistry: false, updates: { check: false }, storage: { encrypt: false }, providers: {
    local: { enabled: false }, ollama: { enabled: false },
    pg: { auth: 'none', discover: 'openai', proxy: false, baseUrl: `http://127.0.0.1:${(gateway.address() as AddressInfo).port}/v1`, hideModels: ['*-build*'] },
  } };
  fs.writeFileSync(file, cache(['old']));
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify(config));
});

afterEach(async () => {
  vi.useRealTimers();
  gateway.closeAllConnections();
  await new Promise<void>((r) => gateway.close(() => r()));
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 3 });
});

it.each(['list request', 'connected picker'])('refreshes from a %s after expiry without waiting for the gateway', async (trigger) => {
  // Advance the existing window heartbeat without delaying real HTTP or its timeouts.
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  let held: http.ServerResponse | undefined;
  reply = (res) => { held = res; };
  const rt = createRuntime(home);
  const server = await startServer({ runtime: rt, token: 'test' });
  const headers = { Authorization: 'Bearer test' };
  const read = async () => {
    const res = await fetch(`${server.url}api/providers`, { headers });
    expect(res.status).toBe(200);
    const providers = await res.json() as { id: string; models: { id: string }[] }[];
    return ids(providers.find((p) => p.id === 'pg')!.models);
  };
  const stop = new AbortController();
  try {
    const events = await fetch(`${server.url}api/events?window=${'a'.repeat(32)}&scope=1`, { headers, signal: stop.signal });
    const reader = events.body!.getReader();
    let wire = '';
    const pump = async () => {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        wire += Buffer.from(value).toString();
      }
    };
    void pump().catch(() => {});
    expect(await read()).toEqual(['old']);
    expect(calls).toEqual([]);
    now += 5 * 60_000;
    if (trigger === 'connected picker') vi.advanceTimersByTime(15_000);
    else expect(await read()).toEqual(['old']);
    await vi.waitFor(() => expect(held).toBeDefined());
    expect(await Promise.all([read(), read()])).toEqual([['old'], ['old']]);
    wire = '';
    held!.end(JSON.stringify({ data: [{ id: 'old' }, { id: 'gemini-4-neon' }, { id: 'neon-build7' }] }));
    await vi.waitFor(() => expect(wire).toContain('"server.config"'));
    expect(await read()).toEqual(['old', 'gemini-4-neon']);
    wire = '';
    vi.advanceTimersByTime(15_000);
    await read();
    await new Promise<void>((r) => setImmediate(r));
    expect(wire).not.toContain('"server.config"');
    expect(calls).toEqual(['/v1/models']);
  } finally {
    stop.abort();
    held?.end();
    await server.close();
    await rt.shutdown();
  }
});

it('adopts a newer atomic cache from another process and keeps it through older, torn and missing files', () => {
  const cat = new Catalog(config);
  expect(ids(cat.models('pg'))).toEqual(['old']);
  execFileSync(process.execPath, ['-e', `const fs = require('node:fs'), [file, text] = process.argv.slice(1); fs.writeFileSync(file+'.tmp', text); fs.renameSync(file+'.tmp', file)`, file, cache(['external'], now + 1000)], { windowsHide: true });
  expect(ids(cat.models('pg'))).toEqual(['external']);
  for (const older of [cache(['stale']), '{', JSON.stringify({ fetched: now + 2000, models: [null] })]) {
    fs.writeFileSync(file, older);
    expect(ids(cat.models('pg'))).toEqual(['external']);
  }
  fs.unlinkSync(file);
  expect(ids(cat.models('pg'))).toEqual(['external']);
});

it('keeps the last good list after HTTP and malformed replies and accepts a successful empty list', async () => {
  const cat = new Catalog(config);
  const saved = fs.readFileSync(file, 'utf8');
  now += 5 * 60_000 - 1;
  expect(ids(await cat.discover('pg'))).toEqual(['old']);
  expect(calls).toHaveLength(0);
  now++;
  reply = (res) => { res.writeHead(503); res.end(); };
  expect(ids(await cat.discover('pg'))).toEqual(['old']);
  expect(cat.discoveryError('pg')).toContain('503');
  await cat.discover('pg');
  expect(calls).toHaveLength(1);
  reply = (res) => res.end('{}');
  expect(ids(await cat.discover('pg', true))).toEqual(['old']);
  expect(fs.readFileSync(file, 'utf8')).toBe(saved);
  reply = (res) => res.end('{"data":[]}');
  now += 60_000;
  expect(await cat.discover('pg')).toEqual([]);
  expect(cat.discoveryError('pg')).toBeUndefined();
  expect(calls).toHaveLength(3);
});

it('uses five minutes only for loopback relays, one minute for an explicit local engine and twelve hours elsewhere', async () => {
  const providers = config.providers!;
  const pg = providers.pg;
  const hosts = { v4: '127.0.0.2', v6: '[::1]', named: 'localhost.', remote: 'localhost.example', engine: 'engine.example' };
  const start = now;
  for (const [id, host] of Object.entries(hosts)) {
    providers[id] = { ...pg, baseUrl: `http://${host}/v1`, local: id === 'engine' };
    fs.writeFileSync(path.join(home, 'cache', `models-${id}.json`), cache(['old']));
  }
  // Every hostname uses the same local gateway. No DNS lookup or external request.
  const original = transport.http;
  vi.spyOn(transport, 'http').mockImplementation((_url, opts) => original(`${pg.baseUrl}/models`, opts));
  const cat = new Catalog(config);
  for (const [id, ttl] of Object.entries({ engine: 60_000, v4: 300_000, v6: 300_000, named: 300_000, remote: 43_200_000 })) {
    now = start + ttl - 1;
    expect(ids(await cat.discover(id))).toEqual(['old']);
    now++;
    expect(ids(await cat.discover(id))).toEqual(['new']);
  }
  expect(calls).toHaveLength(5);
});

it('discovers local ports in order, persists a move and leaves explicit addresses alone', async () => {
  config.providers!.local = { enabled: true };
  const cat = new Catalog(config);
  const model = 'inkling-2-mini';
  let serving = '1234', empty = '';
  const probed: string[] = [];
  vi.spyOn(transport, 'http').mockImplementation(async url => {
    const { port, pathname } = new URL(url);
    if (pathname === '/v1/models') probed.push(port);
    if (port !== serving && port !== empty) throw new Error(`ECONNREFUSED ${port}`);
    return Response.json(pathname === '/props' ? { n_ctx: 8192 } : { data: port === empty ? [] : [{ id: model }] });
  });
  expect(ids(await cat.discover('local', true))).toEqual([model]);
  expect(probed.splice(0)).toEqual(['8080', '1234']);
  expect(new Catalog(config).provider('local').baseUrl).toBe('http://127.0.0.1:1234/v1');
  const revision = cat.discoveryRevision;
  serving = '8000'; empty = '8080';
  await cat.discover('local', true);
  expect(probed.splice(0)).toEqual(['8080', '1234', '8000']);
  expect(cat.discoveryRevision).toBeGreaterThan(revision);
  expect(cat.provider('local').baseUrl).toBe('http://127.0.0.1:8000/v1');
  serving = '';
  expect(await cat.discover('local', true)).toEqual([]);
  expect(cat.discoveryError('local')).toBeUndefined();
  empty = '';
  await cat.discover('local', true);
  expect(cat.discoveryError('local')).toContain('ECONNREFUSED 8080');
  config.providers!.local.baseUrl = 'http://127.0.0.1:9999/v1';
  probed.length = 0;
  await cat.discover('local', true);
  expect(probed).toEqual(['9999']);
  expect(cat.provider('local').baseUrl).toBe(config.providers!.local.baseUrl);
});

it('tries a discovered sidecar for extraction, then falls back if it goes offline', async () => {
  config.providers!.local = { enabled: true, slots: 2, models: { unserved: {}, 'inkling-2-mini': { efforts: ['off', 'high'], maxOutput: 512 } } };
  config.providers!.serial = { ...config.providers!.pg, slots: 1 };
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify(config));
  const rt = createRuntime(home);
  try {
    const session = await rt.start({ cwd: home, model: 'pg/old' });
    const extract = session['extractor']()!;
    const cat = rt.catalog;
    expect(cat.localSidecarModel('pg')).toBeUndefined();
    fs.writeFileSync(path.join(home, 'cache/models-local.json'), cache(['inkling-2-mini']));
    expect(cat.localSidecarModel('pg')?.ref).toBe('local/inkling-2-mini');
    expect(cat.localSidecarModel('local')).toBeUndefined();
    expect(cat.localSidecarModel('serial')).toBeUndefined();
    let offline = false;
    const stream = vi.spyOn(OpenAIChatAdapter.prototype, 'stream').mockImplementation(async call => {
      if (offline && call.provider.id === 'local') throw new Error('offline');
      return { stop: 'end', usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, reasoning: 0 }, parts: [{ type: 'text', text: call.model.ref }] };
    });
    expect(await extract('where?', 'at home')).toBe('local/inkling-2-mini');
    expect(stream.mock.calls[0][0]).toMatchObject({ effort: 'off', maxOutputTokens: 512 });
    offline = true;
    expect(await extract('where?', 'at home')).toBe('pg/old');
    expect(stream.mock.calls.map(([call]) => call.provider.id)).toEqual(['local', 'local', 'pg']);
  } finally { await rt.shutdown(); }
});

it('matches whole model IDs, treats punctuation literally and gives per-model visibility priority', () => {
  const pg = config.providers!.pg;
  pg.hideModels = ['vendor/*-build*', 'v?.test'];
  pg.models = { 'vendor/build-build-keep': { hidden: false }, only: { hidden: true } };
  fs.writeFileSync(file, cache(['vendor/org/m-build', 'vendor/build-build-keep', 'v2.test', 'v2xtest', 'v22.test', 'Vendor/a-build', 'only']));
  const cat = new Catalog(config);
  const visible = ['vendor/build-build-keep', 'v2xtest', 'v22.test', 'Vendor/a-build'];
  expect(ids(cat.models('pg'))).toEqual(visible);
  expect(ids(cat.usableModels().filter((m) => m.provider === 'pg'))).toEqual(visible);
  expect(cat.resolve('pg/vendor/org/m-build').hidden).toBe(true);
});
