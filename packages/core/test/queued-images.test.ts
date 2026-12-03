import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { listenForBrowser } from '../src/net/browser-port';
import type { QueuedInput } from '../src/types';

const protocols = ['anthropic', 'openai-chat', 'openai-responses', 'gemini'] as const;
const pictures = [
  { name: 'first.png', mediaType: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgYPgPAAEDAQAIicLsAAAAAElFTkSuQmCC' },
  { name: 'second.gif', mediaType: 'image/gif', data: 'R0lGODdhAQABAIEAAP8AAAAAAAAAAAAAACwAAAAAAQABAAAIBAABBAQAOw==' },
];
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'favilla-queued-images-'));
process.env.FAVILLA_HOME = home;
const { createRuntime } = await import('../src/runtime');
let rt: ReturnType<typeof createRuntime>;
const requests: any[] = [];
const args = { paths: ['note.txt'] };
const gateway = http.createServer(async (req, res) => {
  if (req.method !== 'POST') { res.end('{"data":[]}'); return; }
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  requests.push(JSON.parse(Buffer.concat(chunks).toString()));
  const tool = requests.length === 1;
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  const event = (o: any) => res.write(`${o.type ? `event: ${o.type}\n` : ''}data: ${JSON.stringify(o)}\n\n`);
  if (req.url?.includes('/messages')) {
    event({ type: 'message_start', message: { id: 'm', type: 'message', role: 'assistant', model: 'm1', content: [], usage: { input_tokens: 20, output_tokens: 0 } } });
    event({ type: 'content_block_start', index: 0, content_block: tool ? { type: 'tool_use', id: 'c', name: 'read', input: {} } : { type: 'text', text: '' } });
    event({ type: 'content_block_delta', index: 0, delta: tool ? { type: 'input_json_delta', partial_json: JSON.stringify(args) } : { type: 'text_delta', text: 'Done.' } });
    event({ type: 'content_block_stop', index: 0 });
    event({ type: 'message_delta', delta: { stop_reason: tool ? 'tool_use' : 'end_turn' }, usage: { output_tokens: 5 } });
    event({ type: 'message_stop' });
  } else if (req.url?.includes('/responses')) {
    const item = tool ? { type: 'function_call', id: 'fc', call_id: 'c', name: 'read', arguments: JSON.stringify(args) } : { type: 'message', id: 'msg', role: 'assistant', content: [{ type: 'output_text', text: 'Done.' }] };
    event({ type: 'response.output_item.added', output_index: 0, item: tool ? { ...item, arguments: '' } : { ...item, content: [] } });
    event(tool ? { type: 'response.function_call_arguments.delta', output_index: 0, delta: JSON.stringify(args) } : { type: 'response.output_text.delta', output_index: 0, delta: 'Done.' });
    event({ type: 'response.output_item.done', output_index: 0, item });
    event({ type: 'response.completed', response: { id: 'resp', output: [item], usage: { input_tokens: 20, output_tokens: 5 } } });
  } else if (req.url?.includes(':streamGenerateContent')) {
    event({ candidates: [{ content: { role: 'model', parts: [tool ? { functionCall: { id: 'c', name: 'read', args } } : { text: 'Done.' }] }, finishReason: 'STOP' }] });
  } else if (req.url?.includes('/chat/completions')) {
    const delta = tool ? { tool_calls: [{ index: 0, id: 'c', type: 'function', function: { name: 'read', arguments: JSON.stringify(args) } }] } : { content: 'Done.' };
    event({ choices: [{ index: 0, delta, finish_reason: tool ? 'tool_calls' : 'stop' }] });
    res.write('data: [DONE]\n\n');
  }
  res.end();
});

beforeAll(async () => {
  const base = `http://127.0.0.1:${await listenForBrowser(gateway)}`;
  const providers = Object.fromEntries(protocols.map(api => [api, { api, baseUrl: base, local: true, apiKey: 'test-key', models: { m1: { vision: true, contextWindow: 64000 }, blind: { vision: false, contextWindow: 64000 } } }]));
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ model: 'openai-chat/m1', tools: 'favilla', languageServers: false, modelRegistry: false, providers }));
  fs.writeFileSync(path.join(home, 'note.txt'), 'Fixture.');
  rt = createRuntime(home);
});
afterAll(async () => {
  rt?.dispose();
  gateway.close();
  await fs.promises.rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

it('serves the preparing images to a reconnecting client and keeps their IDs in the saved message', async () => {
  vi.stubEnv('FAVILLA_PREFETCH', '1');
  const s = await rt.start({ cwd: home, model:'openai-chat/m1' });
  const { startServer } = await import('../src/server/server');
  const api = await startServer({runtime:rt, host:'127.0.0.1', token:'fixture'});
  const headers = { authorization:'Bearer fixture' };
  let release!: () => void;
  vi.spyOn(s as unknown as {lookAhead(): Promise<null>}, 'lookAhead').mockImplementation(() => new Promise(r => { release = () => r(null); }));
  const events: unknown[] = [];
  s.on(e => { if (e.type === 'preparing') events.push(e); });
  const turn = s.send('Inspect example.ts', pictures.map(p => ({type:'image', ...p})));
  try {
    const view = await (await fetch(`${api.url}api/sessions/${s.id}`, {headers})).json() as { live: { preparing: QueuedInput } };
    const p = view.live.preparing;
    expect(events).toEqual([{type:'preparing', sessionId:s.id, ...p}]);
    expect(p).toMatchObject({text:'Inspect example.ts', images:2});
    expect(p.attachments).toHaveLength(2);
    for (const [i, img] of p.attachments!.entries()) {
      expect(img).toMatchObject({id:expect.stringMatching(/^img-/), name:pictures[i].name, mediaType:pictures[i].mediaType, width:1, height:1});
      expect(img).not.toHaveProperty('data');
      const bytes = await (await fetch(`${api.url}api/blob/${img.blob}`, {headers})).arrayBuffer();
      expect(Buffer.from(bytes).toString('base64')).toBe(pictures[i].data);
    }
    release(); await turn;
    expect(s.messages.find(m => m.origin === 'user')!.parts.filter(p => p.type === 'image').map(p => p.id)).toEqual(p.attachments!.map(img => img.id));
    expect(s.liveState().preparing).toBeNull();
    expect(events.at(-1)).toEqual({type:'preparing', sessionId:s.id, text:null});
  } finally { release?.(); await turn; vi.unstubAllEnvs(); await api.close(); }
});

it.each(protocols)('%s sends mid-tool attachments in order and keeps their text when vision is disabled', async api => {
  for (const vision of [true, false]) {
    requests.length = 0;
    const s = await rt.start({ cwd: home, model: `${api}/${vision ? 'm1' : 'blind'}` });
    let queued: QueuedInput[] = [];
    s.on(e => {
      if (e.type !== 'tool.start' || queued.length) return;
      for (const pic of pictures) void s.send(`Caption for ${pic.name}`, [{ type: 'image', ...pic }]);
      queued = s.queued;
    });
    await s.send('Read note.txt.');
    expect(requests).toHaveLength(2);
    const body = requests[1];
    const user = (body.contents ?? body.input ?? body.messages).filter((m: any) => m.role === 'user').at(-1);
    const parts = user.parts ?? user.content;
    const text = JSON.stringify(parts);
    for (const pic of pictures) expect(text).toContain(`Caption for ${pic.name}`);
    if (vision) {
      const urls = parts.flatMap((p: any) => {
        if (api === 'anthropic' && p.type === 'image' && p.source.type === 'base64') return `data:${p.source.media_type};base64,${p.source.data}`;
        if (api === 'gemini' && p.inlineData) return `data:${p.inlineData.mimeType};base64,${p.inlineData.data}`;
        if (api === 'openai-chat' && p.type === 'image_url') return p.image_url.url;
        if (api === 'openai-responses' && p.type === 'input_image') return p.image_url;
        return [];
      });
      expect(urls).toEqual(pictures.map(p => `data:${p.mediaType};base64,${p.data}`));
    } else {
      for (const pic of pictures) {
        expect(text).toContain(`[image ${pic.name} omitted: this model cannot see images]`);
        expect(JSON.stringify(body)).not.toContain(pic.data);
      }
    }
    const index = s.messages.findIndex(m => m.origin === 'tool' && m.parts.some(p => p.type === 'image'));
    const result = s.messages[index];
    for (const [i, q] of queued.entries()) {
      const attachment = q.attachments![0];
      expect(q.images).toBe(1);
      expect(attachment).toMatchObject({ name: pictures[i].name, mediaType: pictures[i].mediaType, width: 1, height: 1 });
      expect(result.parts.filter(p => 'queueId' in p && p.queueId === q.id)).toMatchObject([
        { type: 'text', said: q.text }, { type: 'text', synthetic: true }, { type: 'image', id: attachment.id, blob: attachment.blob },
      ]);
      expect(s['imageHints'].get(attachment.id)).toEqual({ at: index, hint: q.text });
    }
    rt.close(s.id);
    const reopened = await rt.get(s.id);
    for (const q of queued) expect(reopened['imageHints'].get(q.attachments![0].id)).toEqual({ at: index, hint: q.text });
  }
});
