import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, expect, it, vi } from 'vitest';
import { Checkpoints } from '../src/agent/checkpoints';
import { BlobStore } from '../src/store/blobs';
import { lighten } from '../src/store/pack';
import { SessionStore } from '../src/store/sessions';
import type { Message, SessionMeta, ToolResultPart } from '../src/types';
import { reconcileWindowsCliPath, isStaleDevNpmShim } from '../../desktop/src/cli-shim';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'favilla-delta-'));
vi.stubEnv('FAVILLA_HOME', home);
const other = path.join(home, 'other');
fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ model: 'fixture/local', modelRegistry: false, storage: { otherHomes: [other] }, providers: { fixture: { api: 'openai-chat', baseUrl: 'http://127.0.0.1:9', auth: 'none', local: true, models: { local: { contextWindow: 32000 } } } } }));
const { createRuntime } = await import('../src/runtime');
const { startServer } = await import('../src/server/server');
const rt = createRuntime(home);
const server = await startServer({ runtime: rt, token: 'delta' });
afterAll(async () => { await server.close(); await rt.shutdown(); vi.unstubAllEnvs(); await fs.promises.rm(home, { recursive: true, force: true, maxRetries: 5 }); });
const message = (id: string): Message => ({ id, time: 1, role: 'user', origin: 'user', parts: [{ type: 'text', text: id }] });

it.each(['live', 'followed'])('serves validated suffixes and full fallbacks (%s)', async kind => {
  const session = await rt.start({ cwd: home });
  const store = kind === 'live' ? rt.store : new SessionStore(path.join(other, 'sessions'), new BlobStore(path.join(other, 'blobs')));
  const meta: SessionMeta = kind === 'live' ? session.meta : { ...session.meta, id: 's_external' };
  if (kind !== 'live') store.create(meta, 'system');
  function append(id: string) {
    const m = message(id);
    store.saveMessage(meta, m);
    if (kind === 'live') session.messages.push(m);
    else store.flushIndex();
  }
  async function get(query = '') {
    const response = await fetch(`${server.url}api/sessions/${meta.id}${query}`, { headers: { Authorization: 'Bearer delta' } });
    expect(response.status).toBe(200);
    return await response.json() as { meta: SessionMeta; deltaFrom?: number; messages: Message[] };
  }
  append('a');
  expect(await get('?after=a&count=1')).toMatchObject({ meta: { id: meta.id }, deltaFrom: 1, messages: [] });
  append('b');
  expect(await get('?after=a&count=1')).toMatchObject({ deltaFrom: 1, messages: [message('b')] });
  for (const query of ['', '?after=b', '?after=b&count=0', '?after=b&count=1', '?after=b&count=3', '?after=b&count=2.0']) {
    const view = await get(query);
    expect(view).not.toHaveProperty('deltaFrom');
    expect(view.messages.map(m => m.id)).toEqual(['a', 'b']);
  }
  if (kind === 'live') {
    const fork = await rt.fork(session, 'b', 'before');
    const res = await fetch(`${server.url}api/sessions/${fork.id}?after=b&count=2`, { headers: { Authorization: 'Bearer delta' } });
    const body = await res.json() as { messages: Message[] };
    expect(body).not.toHaveProperty('deltaFrom');
    expect(body.messages.map(m => m.id)).toEqual(['a']);
  }
});

it('opens while MCP is connecting and waits only on dispatch', async () => {
  const status = vi.spyOn(rt.mcp, 'status').mockReturnValue([{ name: 'slow', state: 'connecting', tools: [] }]);
  const ready = vi.spyOn(rt.mcp, 'ready').mockRejectedValue(new Error('turn reached handshake'));
  try {
    const s = await rt.start({ cwd: home });
    rt.close(s.id);
    const reopened = await rt.get(s.id);
    expect(reopened.estimatedContextTokens()).toBeGreaterThan(0);
    expect(ready).not.toHaveBeenCalled();
    await reopened.send('test');
    expect(ready).toHaveBeenCalledTimes(1);
  } finally { ready.mockRestore(); status.mockRestore(); }
});

it('reuses 400 finalized views without rebuilding; same-length pruning and part replacements invalidate', () => {
  const blobs = rt.store.blobs;
  const url = (id: string) => `/blob/${id}`;
  const m = message('p');
  const part: ToolResultPart = { type: 'tool_result', callId: 'c', name: 'read', content: 'long' };
  m.parts = [part];
  const all = [m, ...Array.from({ length: 399 }, (_, i) => message(String(i)))];
  const cold = all.map(m => lighten(m, blobs, url));
  expect(all.every((m, i) => lighten(m, blobs, url) === cold[i])).toBe(true);
  // Median over warmed batches excludes scheduler and GC outliers; this measures projection, not HTTP/JSON.
  const samples = Array.from({ length: 15 }, () => {
    const start = performance.now();
    for (let i = 0; i < 20; i++) all.map(m => lighten(m, blobs, url));
    return (performance.now() - start) / 20;
  }).sort((a, b) => a - b);
  expect(samples[7]).toBeLessThan(0.3);
  Object.assign(part, { content: 'stub', pruned: true });
  const pruned = lighten(m, blobs, url);
  expect(pruned).not.toBe(cold[0]);
  expect(pruned.parts[0]).toMatchObject({ content: 'stub', pruned: true });
  m.parts[0] = { ...part, content: 'next' };
  expect(lighten(m, blobs, url).parts[0]).toMatchObject({ content: 'next' });
});

it('keeps checkpoint order after restore, capture and branch adoption without rescanning', async () => {
  const dir = path.join(home, 'points');
  const cp = new Checkpoints(dir, rt.store.blobs);
  const file = path.join(home, 'document');
  expect(cp.turns()).toEqual([]);
  cp.capture('one', file);
  fs.writeFileSync(file, 'first');
  cp.capture('two', file);
  cp.turns().reverse();
  const scan = vi.spyOn(fs, 'readdirSync');
  try { expect(cp.turns()).toEqual(['one', 'two']); expect(scan).not.toHaveBeenCalled(); } finally { scan.mockRestore(); }
  await cp.revertFrom('one');
  expect(fs.existsSync(file)).toBe(false);
  expect(cp.turns()).toEqual(['one', 'two']);
  const branch = new Checkpoints(path.join(home, 'branch-points'), rt.store.blobs);
  expect(branch.turns()).toEqual([]);
  branch.adopt(cp, new Set(['one']));
  expect(branch.turns()).toEqual(['one']);
});

it('orders the desktop bin before global shims without expanding other entries', () => {
  const bin = 'C:\\Programs\\Favilla\\resources\\bin';
  for (const shadow of ['%APPDATA%\\npm', 'C:\\Users\\Me\\AppData\\Roaming\\npm', '%LOCALAPPDATA%\\pnpm', '%PNPM_HOME%']) {
    const ordered = `%RAW%;${bin};${shadow};C:\\Other`;
    expect(reconcileWindowsCliPath(`%RAW%;${shadow};${bin};C:\\Other;${bin.toUpperCase()}\\`, bin)).toBe(ordered);
    expect(reconcileWindowsCliPath(ordered, bin)).toBeNull();
  }
  expect(reconcileWindowsCliPath('', bin)).toBe(bin);
  expect(reconcileWindowsCliPath('%TEMP%', bin)).toBe(`%TEMP%;${bin}`);
  expect(isStaleDevNpmShim('node "C:\\src\\favilla\\packages\\cli\\bin\\favilla.mjs" %*')).toBe(true);
  expect(isStaleDevNpmShim('node "C:\\src\\favilla\\bin\\other.mjs"')).toBe(false);
});
