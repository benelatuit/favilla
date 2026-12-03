import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { listenForBrowser } from '../src/net/browser-port';
import type { FileVersion } from '../src/server/editor-file';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'favilla-editor-'));
process.env.FAVILLA_HOME = home;
const cwd = path.join(home, 'project');
fs.mkdirSync(cwd);
const { createRuntime } = await import('../src/runtime');
const { startServer } = await import('../src/server/server');
const { scratchDir } = await import('../src/prompt/system');
const rg = await import('../src/tools/ripgrep');
let rt: ReturnType<typeof createRuntime>, srv: Awaited<ReturnType<typeof startServer>>, session: string;
const requests: any[] = [];
let beforeReply: (() => Promise<void>) | undefined;
const gateway = http.createServer(async (req, res) => {
  if (req.method !== 'POST') { res.end('{"data":[]}'); return; }
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  requests.push(JSON.parse(Buffer.concat(chunks).toString()));
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  if (beforeReply) {
    const run = beforeReply;
    beforeReply = undefined;
    await run();
    const call = { id: 'read1', index: 0, type: 'function', function: { name: 'read', arguments: JSON.stringify({ paths: ['running.txt'] }) } };
    res.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [call] }, finish_reason: 'tool_calls' }] })}\n\ndata: [DONE]\n\n`);
    return;
  }
  res.end('data: {"choices":[{"index":0,"delta":{"content":"Done."},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
});
beforeAll(async () => {
  const port = await listenForBrowser(gateway);
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ modelRegistry: false, model: 'test/m1', providers: { test: { api: 'openai-chat', local: true, auth: 'none', baseUrl: `http://127.0.0.1:${port}`, models: { m1: { contextWindow: 64000 } } } } }));
  rt = createRuntime(cwd);
  srv = await startServer({ runtime: rt, token: 'fixture' });
  session = (await rt.start({ cwd })).id;
});
afterAll(async () => {
  await srv.close(); rt.dispose(); gateway.close();
  await fs.promises.rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});
const auth = { Authorization: 'Bearer fixture' };
const put = (route: string, fields: object, headers: Record<string, string> = auth) => fetch(new URL(`api/${route}`, srv.url), {
  method: 'PUT', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ session, ...fields }),
});
const get = (file: string) => fetch(new URL(`api/file?${new URLSearchParams({ session, path: file })}`, srv.url), { headers: auth });
const open = async (file: string) => { const r = await get(file); expect(r.status).toBe(200); return await r.json() as { path: string; content: string; version: FileVersion }; };
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const save = (p: string, version: FileVersion, content = 'edited') => put('file', { path: p, version, content });
const returnedVersion = async (r: Response) => (await r.json() as { version: FileVersion }).version;

it('shares one cold project listing between five missing filenames', async () => {
  const scan = vi.spyOn(rg, 'runRipgrep');
  try {
    expect((await Promise.all([1, 2, 3, 4, 5].map(i => get(`absent${i}.ts`)))).map(r => r.status)).toEqual(Array(5).fill(404));
    expect(scan.mock.calls.filter(([args]) => args.includes('--files'))).toHaveLength(1);
  } finally { scan.mockRestore(); }
});

it('checks the session, token, origin and local canonical target before writing', async () => {
  const outside = path.join(home, 'private');
  fs.mkdirSync(outside);
  const secret = path.join(outside, 'note.txt');
  fs.writeFileSync(secret, 'keep');
  fs.symlinkSync(outside, path.join(cwd, 'linked'), 'junction');
  rt.live.get(session)!.messages.push({ id: 'ref', role: 'assistant', time: 1, parts: [{ type: 'text', text: `See "${secret}".` }] });
  const version = (await open(secret)).version;
  for (const p of [secret, '../private/note.txt', 'linked/note.txt']) expect((await save(p, version)).status, p).toBe(403);
  for (const p of ['//nonexistent/share/a', '\\\\?\\C:\\file', 'file://nonexistent/share/a', 'NUL.txt', 'sub/COM1', 'sub/aux /file', 'x.txt:stream']) {
    expect((await save(p, version)).status, p).toBe(400);
    expect((await get(p)).status, p).toBe(400);
  }
  const file = path.join(scratchDir(cwd), 'note.txt');
  fs.copyFileSync(secret, file);
  const body = { path: file, version: (await open(file)).version, content: 'changed' };
  expect((await put('file', body, {})).status).toBe(401);
  for (const origin of ['null', 'https://other.test']) expect((await put('file', body, { ...auth, Origin: origin })).status).toBe(403);
  expect((await put('file', { ...body, session: '' })).status).toBe(400);
  expect((await put('file', { ...body, session: 'unknown' })).status).toBe(403);
  expect((await put('file', { ...body, version: {} })).status).toBe(400);
  expect((await put('file', body, { ...auth, Origin: new URL(srv.url).origin })).status).toBe(200);
  expect(fs.readFileSync(secret, 'utf8')).toBe('keep');
  expect(fs.readFileSync(file, 'utf8')).toBe('changed');
});

it.each(['utf8', 'utf8-bom', 'utf16-le', 'utf16-be'])('preserves %s, CRLF and the exact byte version', async encoding => {
  const p = path.join(cwd, encoding);
  const encode = (s: string) => encoding.startsWith('utf16') ? Buffer.concat(encoding.endsWith('le') ? [Buffer.from('fffe', 'hex'), Buffer.from(s, 'utf16le')] : [Buffer.from('feff', 'hex'), Buffer.from(s, 'utf16le').swap16()]) : Buffer.from((encoding.endsWith('bom') ? '\ufeff' : '') + s);
  fs.writeFileSync(p, encode('树\r\n'));
  const original = await open(p);
  expect(original.content).toBe('树\r\n');
  const data = encode('树\r\n木🌳\r\n');
  const r = await save(original.path, original.version, '树\n木🌳\n');
  expect(r.status).toBe(200);
  expect(await returnedVersion(r)).toEqual((await open(p)).version);
  expect((await open(p)).version).toMatchObject({ sha256: hash(data), size: data.length });
  expect(fs.readFileSync(p)).toEqual(data);
});

it('compares all three version fields, serializes competing writers, and reports deletion', async () => {
  const p = path.join(cwd, 'conflict');
  fs.writeFileSync(p, 'a\r\nb\nc\r');
  const { version } = await open(p);
  for (const field of [{ mtimeMs: 0 }, { size: 0 }, { sha256: '0'.repeat(64) }]) {
    const reply = await save(p, { ...version, ...field });
    expect(reply.status).toBe(409);
    expect(await returnedVersion(reply)).toEqual(version);
  }
  const pair = await Promise.all([1, 2].map(() => save(p, version, 'x\na\nb\nc\n')));
  expect(pair.map(r => r.status).sort()).toEqual([200, 409]);
  expect(fs.readFileSync(p, 'utf8')).toBe('x\r\na\r\nb\nc\r');
  fs.unlinkSync(p);
  const gone = await save(p, version);
  expect(gone.status).toBe(409);
  expect(await returnedVersion(gone)).toBeNull();
  const large = Buffer.alloc(2 * 1024 * 1024 + 1, 97);
  fs.writeFileSync(p, large);
  const grown = await save(p, version);
  expect(grown.status).toBe(409);
  expect(await returnedVersion(grown)).toMatchObject({ size: large.length, sha256: hash(large) });
});

it('refuses binary and oversized text, and keeps the original when replacement fails', async () => {
  const p = path.join(cwd, 'limit');
  fs.writeFileSync(p, 'old');
  const { version } = await open(p);
  const original = fs.promises.rename.bind(fs.promises);
  const rename = vi.spyOn(fs.promises, 'rename').mockImplementation((from, to) => to === p
    ? Promise.reject(new Error('fixture: rename failed')) : original(from, to));
  try { expect((await save(p, version)).status).toBe(500); } finally { rename.mockRestore(); }
  expect(fs.readFileSync(p, 'utf8')).toBe('old');
  expect(fs.readdirSync(cwd).filter(n => n.endsWith('.tmp'))).toEqual([]);
  expect((await save(p, version, '\0')).status).toBe(400);
  expect((await save(p, version, 'x'.repeat(13 * 1024 * 1024))).status).toBe(413);
  expect((await save(p, version, '木'.repeat(700000))).status).toBe(413);
  expect((await save(p, version, 'x'.repeat(2 * 1024 * 1024))).status).toBe(200);
  for (const bytes of [Buffer.from([0xc0, 0x80]), Buffer.from('hello\0')]) {
    fs.writeFileSync(p, bytes);
    const v = { size: bytes.length, mtimeMs: fs.statSync(p).mtimeMs, sha256: hash(bytes) };
    expect((await save(p, v)).status).toBe(415);
    expect((await get(p)).status).toBe(415);
    expect(fs.readFileSync(p)).toEqual(bytes);
  }
});

it('discards a partially written temporary file', async () => {
  const p = path.join(cwd, 'partial');
  fs.writeFileSync(p, 'original');
  const { version } = await open(p);
  const original = fs.promises.open.bind(fs.promises);
  const fault = vi.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
    const handle = await original(...args);
    if (args[1] === 'wx' && path.dirname(String(args[0])) === cwd) vi.spyOn(handle, 'writeFile').mockImplementationOnce(async () => {
      await handle.write('half');
      throw new Error('fixture: disk full');
    });
    return handle;
  });
  try { expect((await save(p, version)).status).toBe(500); } finally { fault.mockRestore(); }
  expect(fs.readFileSync(p, 'utf8')).toBe('original');
  expect(fs.readdirSync(cwd).filter(n => n.endsWith('.tmp'))).toEqual([]);
});

it('appends just the latest save per file before the next model request even after a reopen', async () => {
  const s = await rt.start({ cwd });
  const p = path.join(cwd, 'model-note');
  fs.writeFileSync(p, 'old');
  await s.send('First turn.');
  const prior = structuredClone(s.messages);
  const send = (version: FileVersion, content: string) => put('file', { session: s.id, path: p, version, content });
  const r = await send((await open(p)).version, 'one');
  expect(r.status).toBe(200);
  expect((await send(await returnedVersion(r), 'two')).status).toBe(200);
  const last = s.meta.savedFiles![p];
  expect(s.messages).toEqual(prior);
  rt.close(s.id);
  const reopened = await rt.get(s.id);
  await reopened.send('Continue.');
  const note = requests.at(-1).messages.at(-1).content;
  const text = typeof note === 'string' ? note : note.map((p: any) => p.text).join('');
  expect(text.split(JSON.stringify(p))).toHaveLength(2);
  expect(text).toContain(new Date(last).toISOString());
  expect(text).toContain('Read each again');
  expect(reopened.meta.savedFiles).toBeUndefined();
});

it('watches just the open window files through replace, delete and recreation, and releases closed tabs', async () => {
  const p = path.join(cwd, 'watched');
  fs.writeFileSync(p, 'first');
  const window = 'a'.repeat(32);
  const feed = await fetch(new URL(`api/events?window=${window}&scope=0&active=${session}`, srv.url), { headers: auth });
  const reader = feed.body!.getReader();
  const events: any[] = [];
  const listen = (async () => {
    let text = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      text += Buffer.from(value).toString();
      const frames = text.split('\n\n'); text = frames.pop()!;
      for (const frame of frames) { const data = frame.match(/^data: (.+)$/m); if (data) { const e = JSON.parse(data[1]); if (e.type === 'file.changed') events.push(e); } }
    }
  })();
  const watch = (paths: string[]) => put('file-watch', { window, paths });
  try {
    expect((await watch(Array(33).fill(p))).status).toBe(413);
    expect((await watch([p])).status).toBe(200);
    const see = async (version: FileVersion | null) => vi.waitFor(() => expect(events.at(-1)).toEqual({ type: 'file.changed', sessionId: session, path: p, version }));
    await see((await open(p)).version);
    fs.writeFileSync(p + '.new', 'replaced'); fs.renameSync(p + '.new', p);
    await see((await open(p)).version);
    fs.unlinkSync(p); await see(null);
    fs.writeFileSync(p, 'back'); await see((await open(p)).version);
    expect((await watch([])).status).toBe(200);
    const n = events.length;
    fs.writeFileSync(p, 'closed');
    await new Promise(r => setTimeout(r, 180));
    expect(events).toHaveLength(n);
  } finally { await reader.cancel(); await listen; }
  await vi.waitFor(async () => expect((await watch([p])).status).toBe(409));
});

it('places a save during a running turn after its tool result in the very next outgoing request', async () => {
  const s = await rt.start({ cwd });
  const p = path.join(cwd, 'running.txt');
  fs.writeFileSync(p, 'original');
  const { version } = await open(p);
  let status = 0;
  beforeReply = async () => { status = (await put('file', { session: s.id, path: p, version, content: 'new' })).status; };
  const start = requests.length;
  await s.send('Read running.txt.');
  expect(status).toBe(200);
  expect(requests).toHaveLength(start + 2);
  const msgs = requests[start + 1].messages;
  expect(msgs.find((m: any) => m.role === 'tool').content).toContain('new');
  expect(msgs.at(-1).content).toContain('Read each again');
});
