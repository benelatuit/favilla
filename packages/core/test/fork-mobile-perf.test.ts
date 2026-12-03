import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { afterAll, expect, it, vi } from 'vitest';
import type { Session } from '../src/agent/session';
import { FACTS_START } from '../src/prompt/env';
import * as skills from '../src/prompt/skills';
import { adapterFor } from '../src/providers';
import { release } from '../src/store/pack';
import { emptyUsage, type Message } from '../src/types';
import { Deferred } from '../src/util/async';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'favilla-fork-mobile-'));
vi.stubEnv('FAVILLA_HOME', home);
const cwd = path.join(home, 'project');
fs.mkdirSync(cwd);
fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ model: 'fixture/local', modelRegistry: false,
  providers: { fixture: { api: 'openai-chat', baseUrl: 'http://127.0.0.1:9', auth: 'none', local: true, models: { local: { contextWindow: 64000 } } } } }));
const { createRuntime } = await import('../src/runtime');
const { startServer } = await import('../src/server/server');
const rt = createRuntime(cwd);
const server = await startServer({ runtime: rt, token: 'fork-test' });
afterAll(async () => {
  await server.close();
  await rt.shutdown();
  vi.unstubAllEnvs();
  await fs.promises.rm(home, { recursive: true, force: true, maxRetries: 5 });
});

function append(s: Session, m: Message) {
  rt.store.saveMessage(s.meta, m);
  s.messages.push(m);
}
const user = (id: string): Message => ({ id, time: 1, role: 'user', origin: 'user', parts: [{ type: 'text', text: id }] });
const answer = () => ({ parts: [{ type: 'text' as const, text: 'answer' }], stop: 'end' as const, usage: emptyUsage() });

it('returns only the edited message for a matching fork cursor, otherwise the full branch', async () => {
  const s = await rt.start({ cwd });
  const prefix = user('kept');
  prefix.parts.unshift({ type: 'text', text: FACTS_START + cwd, synthetic: true });
  append(s, prefix);
  append(s, user('original'));
  const gate = new Deferred<void>();
  const stream = vi.spyOn(adapterFor('openai-chat'), 'stream').mockImplementation(async () => { await gate.promise; return answer(); });
  const branches: Session[] = [];
  try {
    for (const cursor of [{ after: 'kept', count: 1 }, { after: 'stale', count: 1 }, {}, { after: 'kept', count: '1' }, { after: 'kept', count: 0 }]) {
      const response = await fetch(`${server.url}api/sessions/${s.id}/fork`, { method: 'POST',
        headers: { Authorization: 'Bearer fork-test', 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: 'original', where: 'before', text: 'edited', ...cursor }) });
      expect(response.status).toBe(200);
      const view = await response.json() as { meta: { id: string }; deltaFrom?: number; messages: Message[]; restored: string[] };
      branches.push(await rt.get(view.meta.id));
      const delta = cursor.after === 'kept' && cursor.count === 1;
      expect(view.deltaFrom).toBe(delta ? 1 : undefined);
      expect(view.messages.slice(0, -1).map(m => m.id)).toEqual(delta ? [] : ['kept']);
      expect(view.messages.at(-1)?.parts).toContainEqual({ type: 'text', text: 'edited' });
      expect(view.restored).toEqual([]);
    }
    expect(s.messages.map(m => m.id)).toEqual(['kept', 'original']);
  } finally {
    gate.resolve();
    await Promise.all(branches.map(b => b.settled()));
    stream.mockRestore();
  }
});

it('keeps source history intact through branch pruning, release, and another turn', async () => {
  const s = await rt.start({ cwd });
  const text = 'original '.repeat(600);
  const image = { type: 'image' as const, data: 'cGl4ZWxz', mediaType: 'image/png' };
  append(s, { ...user('u'), parts: [{ type: 'text', text, textBlob: rt.store.blobs.put(text) }, { ...image }] });
  append(s, { id: 'call', time: 2, role: 'assistant', parts: [
    { type: 'reasoning', text: '', provider: 'fixture', model: 'local', signature: 'signature' },
    { type: 'tool_call', id: 'c', name: 'read', input: { paths: ['example'] } },
  ] });
  append(s, { ...user('result'), origin: 'tool', parts: [{ type: 'tool_result', callId: 'c', name: 'read', content: text, images: [{ ...image }] }] });
  const before = structuredClone(s.messages);
  const branch = await rt.fork(s, 'result', 'after');
  expect(branch.messages).toStrictEqual(before);
  branch['applyPrune']([{ callId: 'c', stub: 'short', chars: text.length }]);
  expect(branch.messages[2].parts[0]).toMatchObject({ content: 'short', pruned: true, images: [{ data: '', stripped: true }] });
  branch.messages.slice(0, 2).forEach(m => release(m, rt.store.blobs));
  expect(branch.messages[0].parts[0]).not.toEqual(before[0].parts[0]);
  expect(branch.messages[1].parts[0]).not.toHaveProperty('signature');
  const stream = vi.spyOn(adapterFor('openai-chat'), 'stream').mockResolvedValue(answer());
  try {
    await branch.send('another question');
    expect(branch.answer).toBe('answer');
    expect(s.messages).toStrictEqual(before);
  } finally { stream.mockRestore(); }
});

it('inherits skill discovery across forks and rediscovers after a settings reload', async () => {
  const discover = vi.spyOn(skills, 'discoverSkills');
  try {
    const s = await rt.start({ cwd });
    append(s, user('kept'));
    expect(discover).toHaveBeenCalled();
    discover.mockClear();
    const b = await rt.fork(s, 'kept', 'after');
    await rt.fork(b, 'kept', 'after');
    expect(discover).not.toHaveBeenCalled();
    expect(b.systemPrompt).toBe(s.systemPrompt);
    expect(rt.reload()).toBe(true);
    discover.mockClear();
    await rt.fork(s, 'kept', 'after');
    expect(discover).toHaveBeenCalledOnce();
  } finally { discover.mockRestore(); }
});

it('negotiates gzip per sealed request and preserves exact JSON at the threshold', async () => {
  const { RemoteLink } = await import('../src/remote/link');
  const { pcKeys, newPairingCode } = await import('../src/remote/store');
  const { newAgreementKey, phoneHello } = await import('../src/remote/e2e');
  const link = new RemoteLink({ relay: '', port: server.port, token: 'fork-test' });
  link.start();
  let frame = new Deferred<string>();
  const phone = link.attachLocal({ send: data => frame.resolve(data), close: () => {} });
  try {
    const hello = await phoneHello({ phone: await newAgreementKey(), pc: (await pcKeys()).kxPub, code: newPairingCode().code, name: 'Fixture' });
    phone.data(hello.hello);
    const ch = await hello.finish(await frame.promise);
    const json = '{ "word": "世界", "escaped": "\\u0061", "number": 1.00 }\n';
    const raw = json + ' '.repeat(4_096 - Buffer.byteLength(json));
    const fetchLocal = vi.spyOn(globalThis, 'fetch');
    let id = 0;
    async function ask(text: string, gz?: boolean, type = 'application/json') {
      fetchLocal.mockResolvedValueOnce(new Response(text, { headers: { 'Content-Type': type } }));
      frame = new Deferred<string>();
      phone.data(await ch.seal(JSON.stringify({ t: 'req', id: ++id, p: '/sessions', gz })));
      return ch.open(await frame.promise);
    }
    try {
      const compressed = JSON.parse(await ask(raw, true));
      expect(compressed).toEqual({ t: 'res', id, s: 200, gz: expect.any(String) });
      expect(gunzipSync(Buffer.from(compressed.gz, 'base64'))).toEqual(Buffer.from(raw));
      for (const [text, gz] of [[raw, undefined], [raw, false], [raw.slice(0, -1), true], ['', true]] as const) {
        expect(await ask(text, gz)).toBe(`{"t":"res","id":${id},"s":200,"b":${text || 'null'}}`);
      }
      expect(JSON.parse(await ask(raw, true, 'text/plain'))).toEqual({ t: 'res', id, s: 200, text: raw, ct: 'text/plain' });
    } finally { fetchLocal.mockRestore(); }
  } finally { link.stop(); }
});
