import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Shadow } from '../src/agent/shadow';
import { listenForBrowser } from '../src/net/browser-port';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// A restore point lists what it would put back: a file made and removed in the turn (a scratch script) is not in it.
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'favilla-restore-'));
process.env.FAVILLA_HOME = home;
const project = path.join(home, 'project');
fs.mkdirSync(project, { recursive: true });

const plan: ({ call: { name: string; args: unknown } } | { text: string })[] = [
  { call: { name: 'write', args: { path: 'scratch.py', content: 'print(1)\n' } } },
  { call: { name: 'write', args: { path: 'keep.txt', content: 'kept\n' } } },
  { call: { name: 'shell', args: { command: 'rm scratch.py' } } },
  { text: 'Done.' },
];
let holdReply: (() => Promise<void>) | undefined;
const model = http.createServer((req, res) => {
  req.resume();
  req.on('end', async () => {
    if (req.url?.endsWith('/models')) return void res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ data: [{ id: 'm1' }] }));
    await holdReply?.();
    const r = plan.shift() ?? { text: 'Done.' };
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const chunk = (o: unknown) => res.write(`data: ${JSON.stringify(o)}\n\n`);
    if ('call' in r) {
      chunk({ choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: `c${plan.length}`, type: 'function', function: { name: r.call.name, arguments: JSON.stringify(r.call.args) } }] } }] });
      chunk({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] });
    } else {
      chunk({ choices: [{ index: 0, delta: { role: 'assistant', content: r.text } }] });
      chunk({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
    }
    res.end('data: [DONE]\n\n');
  });
});

let rt: ReturnType<typeof import('../src/runtime').createRuntime>;
beforeAll(async () => {
  const port = await listenForBrowser(model);
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ model: 'fake/m1', tools: 'favilla', confine: true, guard: { mode: 'off' }, providers: { fake: { api: 'openai-chat', baseUrl: `http://127.0.0.1:${port}/v1`, auth: 'none', local: true, models: { m1: { contextWindow: 32000 } } } } }));
  const { createRuntime } = await import('../src/runtime');
  rt = createRuntime(project, { interactive: false });
});
afterAll(async () => {
  rt.dispose();
  model.close();
  await fs.promises.rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe('a restore point', () => {
  it('lists the files it would put back, not one the turn made and removed', async () => {
    const s = await rt.start({ cwd: project, model: 'fake/m1' });
    await s.send('Try something in a script, then keep a note.');
    expect(fs.existsSync(path.join(project, 'scratch.py'))).toBe(false);
    const turn = s.messages.find((m) => m.origin === 'user')!.turn!;
    expect((await s.turnChangesAsync(turn)).map((c) => c.path)).toEqual(['keep.txt']);
  }, 30_000);

  it('restores during a tool loop, makes the Favilla edit reread, and appends an identifiable result', async () => {
    const s = await rt.start({ cwd: project, model: 'fake/m1' });
    let point = '', busy = false;
    s.on(e => {
      if (e.type !== 'tool.end' || e.result.name !== 'checkpoint' || e.result.isError) return;
      if (e.result.restore) busy = s.busy;
      else if (!e.result.display) point = JSON.parse(e.result.content).point.id;
    });
    const file = 'in-turn.txt';
    plan.length = 0;
    plan.push(
      {call:{name:'write', args:{path:file,content:'first'}}},
      {call:{name:'checkpoint',args:{action:'create'}}},
      {call:{name:'edit',args:{path:file,old_string:'first',new_string:'second'}}},
      {call:{name:'checkpoint',args:{action:'diff', get point() { return point; }}}},
      {call:{name:'checkpoint',args:{action:'restore', get point() { return point; }}}},
      {call:{name:'edit',args:{path:file,old_string:'first',new_string:'wrong'}}},
      {call:{name:'read',args:{paths:[file]}}},
      {call:{name:'edit',args:{path:file,old_string:'first',new_string:'reread'}}},
      {text:'Done.'},
    );
    await s.send('Test the restore in this turn.');
    const results = s.messages.flatMap(m => m.parts).filter(p => p.type === 'tool_result');
    const made = JSON.parse(results.find(r => r.name === 'checkpoint')!.content).point;
    expect(results.find(r => r.restore)?.restore).toMatchObject({point, pointAt: { time: made.time, turn: made.turn, messageId: made.messageId }, restored:[file], skipped:[]});
    const diff = results.find(r => r.name === 'checkpoint' && r.display?.kind === 'diff')!;
    expect(diff.display).toEqual({kind:'diff', files: JSON.parse(diff.content).changes});
    expect(diff.evidence?.writes).toBeUndefined();
    expect(results.some(r => r.isError && /read it again/i.test(r.content))).toBe(true);
    expect(busy).toBe(true);
    expect(fs.readFileSync(path.join(project,file),'utf8')).toBe('reread');
    expect(s.messages.filter(m => m.origin === 'user')).toHaveLength(1);
  }, 45_000);

  it.each([false, true])('undoes only the model restore once, including after reopen or while awaiting a reply: %s', async running => {
    const cwd = fs.mkdtempSync(path.join(home, 'undo-model-'));
    const s = await rt.start({ cwd, model: 'fake/m1' });
    const { startServer } = await import('../src/server/server');
    const api = await startServer({ runtime: rt, host: '127.0.0.1', token: 'fixture' });
    const url = `${api.url.replace(/\/$/, '')}/api/sessions/${s.id}`;
    const headers = {authorization:'Bearer fixture', 'content-type':'application/json'};
    const post = (body: unknown) => fetch(`${url}/undo`, { method:'POST', headers, body:JSON.stringify(body) });
    let point = '', release!: () => void, turn: Promise<void> | undefined;
    try {
      s.on(e => { if (e.type === 'tool.end' && e.result.name === 'checkpoint' && !e.result.restore) point = JSON.parse(e.result.content).point.id; });
      plan.splice(0, plan.length, {call:{ name:'checkpoint', args:{action:'create'} }},
        ...['mine','theirs'].map(path => ({call:{name:'write',args:{path,content:'version two'}}})),
        {call:{name:'checkpoint',args:{action:'restore',get point() { return point; }}}}, {text:'Done.'});
      await s.send('Try two files.');
      const restore = s.messages.flatMap(m => m.parts).find(p => p.type === 'tool_result' && p.restore);
      if (restore?.type !== 'tool_result' || !restore.restore) throw Error('missing model restore');
      const undo = restore.restore.undoPoint;
      expect(fs.existsSync(path.join(cwd,'mine'))).toBe(false);
      fs.writeFileSync(path.join(cwd,'theirs'), 'another writer');
      if (running) {
        const reached = new Promise<void>(ready => { holdReply = () => new Promise<void>(r => { release = r; ready(); }); });
        turn = s.send('Continue.');
        await reached;
      } else { await s['pointEnd']; rt.close(s.id); }
      expect((await post({point})).status).toBe(404);
      expect((await post({point:undo,turn:'x'})).status).toBe(400);
      const both = await Promise.all([post({point:undo}),post({point:undo})]);
      expect(both.map(r => r.status).sort()).toEqual([200,409]);
      const result = await both.find(r => r.ok)!.json();
      expect(result).toMatchObject({restored:['mine'], skipped:[{path:'theirs',reason:'unverified_writer'}]});
      expect(fs.readFileSync(path.join(cwd,'mine'),'utf8')).toBe('version two');
      expect(fs.readFileSync(path.join(cwd,'theirs'),'utf8')).toBe('another writer');
      holdReply = undefined; release?.(); await turn;
      rt.close(s.id);
      expect((await post({point:undo})).status).toBe(409);
      const view = await (await fetch(url,{headers})).json() as { messages: { undonePoint?: string }[] };
      expect(view.messages.filter(m => m.undonePoint === undo)).toMatchObject([{origin:'harness'}]);
    } finally { holdReply = undefined; release?.(); await turn; await api.close(); }
  }, 45000);

  it('finishes the first write and checkpoint list before a held cold snapshot can complete', async () => {
    vi.stubEnv('FAVILLA_FOLDER_SNAPSHOTS', '1');
    const cwd = path.join(home, 'cold-work');
    fs.mkdirSync(cwd);
    let release!: () => void;
    const held = new Promise<null>(resolve => { release = () => resolve(null); });
    const scan = vi.spyOn(Shadow.prototype, 'snapshot').mockImplementationOnce(() => held);
    let turn: Promise<unknown> | undefined;
    try {
      const s = await rt.start({ cwd, model: 'fake/m1' });
      plan.push({ call: { name: 'write', args: { path: 'kept.txt', content: 'before release' } } },
        { call: { name: 'shell', args: { command: 'echo generated > command.txt' } } },
        { call: { name: 'checkpoint', args: { action: 'list' } } }, { text: 'Done.' });
      turn = s.send('Write a note and list its restore point.');
      await vi.waitFor(() => {
        const list = s.messages.flatMap(m => m.parts).find(p => p.type === 'tool_result' && p.name === 'checkpoint');
        expect(list?.type === 'tool_result' && JSON.parse(list.content).points).toMatchObject([{ coverage: 'file_tools', files: ['kept.txt'] }]);
      }, { timeout: 5_000 });
      await turn;
      expect(fs.readFileSync(path.join(cwd, 'kept.txt'), 'utf8')).toBe('before release');
      expect((await s.undoFiles(s.checkpoints.turns()[0])).map(f => path.basename(f))).toEqual(['kept.txt']);
      expect(fs.readFileSync(path.join(cwd, 'command.txt'), 'utf8').trim()).toBe('generated');
      expect(scan.mock.calls).toEqual([[expect.stringMatching(/^before /), true]]);
    } finally { release(); await turn; scan.mockRestore(); vi.unstubAllEnvs(); }
  });
});
