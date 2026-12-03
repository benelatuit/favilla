import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, expect, it, vi } from 'vitest';
import { forkSliceEnd, type Session } from '../src/agent/session';
import { adapterFor } from '../src/providers';
import { branchLineageChanges } from '../src/store/branch-lineage';
import { Deferred } from '../src/util/async';
import { emptyUsage, type Message, type SessionMeta } from '../src/types';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'favilla-lineage-'));
vi.stubEnv('FAVILLA_HOME', home);
const cwd = path.join(home, 'project');
fs.mkdirSync(cwd);
fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ model: 'fixture/local', modelRegistry: false,
  providers: { fixture: { api: 'openai-chat', baseUrl: 'http://127.0.0.1:9', auth: 'none', local: true, models: { local: { contextWindow: 64000 } } } } }));
const { createRuntime } = await import('../src/runtime');
const { startServer } = await import('../src/server/server');
const rt = createRuntime(cwd);
const server = await startServer({ runtime: rt, token: 'lineage' });
afterAll(async () => {
  await server.close();
  await rt.shutdown();
  vi.unstubAllEnvs();
  await fs.promises.rm(home, { recursive: true, force: true, maxRetries: 5 });
});

const msg = (id: string, origin?: Message['origin'], turn?: string): Message => ({ id, origin, turn, time: 1,
  role: origin ? 'user' : 'assistant', parts: [{ type: 'text', text: id }] });
const ids = (messages: Message[]) => messages.map(m => m.id);
const report = { job: 'job_1', callId: 'c1', description: 'test', text: 'The background command job_1 ended with exit code 0', stopped: false, wakes: true };

it.each(['idle', 'in-turn'])('cuts the saved transcript on either side of an %s shell wake', async kind => {
  const s = await rt.start({ cwd });
  let replies = 0;
  const stream = vi.spyOn(adapterFor('openai-chat'), 'stream').mockImplementation(async () => {
    if (++replies === 1 && kind === 'in-turn') s['backgroundDone'].push(report);
    return { parts: [{ type: 'text', text: `Reply ${replies}.` }], stop: 'end', usage: emptyUsage() };
  });
  try {
    await s.send('Hello.');
    if (kind === 'idle') { s['backgroundDone'].push(report); await s['wake'](); }
    const [question, pre, wake, post] = s.messages;
    expect(wake.origin).toBe('harness');
    expect(pre.turn === wake.turn).toBe(kind === 'in-turn');
    expect(wake.parts.some(p => p.type === 'text' && p.text.includes(report.text))).toBe(true);
    expect(post.role).toBe('assistant');
    if (kind === 'in-turn') { s['backgroundDone'].push(report); await s['wake'](); }
    else await s.send('Next question.');
    for (const [answer, prefix] of [[pre, [question, pre]], [post, [question, pre, wake, post]]] as const) {
      const fork = await rt.fork(s, answer.id, 'after');
      expect(ids(fork.messages)).toEqual(prefix.map(m => m.id));
      expect(ids(rt.store.load(fork.id)!.messages)).toEqual(ids(fork.messages));
    }
  } finally { stream.mockRestore(); }
});

it('recognizes wake reports without turn IDs and keeps ordinary notes, tool output and compaction', () => {
  const kept = [msg('answer', undefined, 't'), msg('ordinary note', 'harness'), msg('Done in the background: tool output', 'tool'), msg('summary', 'compaction', 'other')];
  for (const body of [report.text, 'The background sub-agent "tests" was stopped', 'The audit call "scan" in the background has finished.',
    'Pre-turn request-only shadow tests (1 fails)', 'Done in the background: scan', 'Custom report\nCarry on with the work this was part of.',
    'Custom report\nTake it into account before you finish.']) {
    const note = msg('wake', 'harness');
    note.parts.push({ type: 'text', text: `<harness-note> ${body} </harness-note>` });
    expect(forkSliceEnd([...kept, note, msg('later')], 0, 'after')).toBe(kept.length);
  }
  for (const next of [msg('human', 'user'), msg('new turn', 'tool', 'other')]) expect(forkSliceEnd([...kept, next], 0, 'after')).toBe(kept.length);
  expect(forkSliceEnd(kept, 2, 'before')).toBe(2);
  expect(forkSliceEnd(kept, 3, 'after')).toBe(4);
});

function append(s: Session, m: Message) {
  rt.store.saveMessage(s.meta, m);
  s.messages.push(m);
}

it('undo after an in-turn wake cut preserves edits in the split turn and reverts the next whole turn', async () => {
  const s = await rt.start({ cwd });
  const file = path.join(cwd, 'notes');
  append(s, msg('answer', undefined, 'one'));
  append(s, msg(report.text, 'harness', 'one'));
  s.checkpoints.capture('one', file);
  fs.writeFileSync(file, 'wake edit');
  append(s, msg('wake answer', undefined, 'one'));
  expect(s.turnAfter('answer')).toBeUndefined();
  append(s, msg('next', 'user', 'two'));
  s.checkpoints.capture('two', file);
  fs.writeFileSync(file, 'next edit');
  const { session, restored } = await rt.branch(s, 'answer', 'after', { undo: true });
  expect(ids(session.messages)).toEqual(['answer']);
  expect(restored).toEqual([file]);
  expect(fs.readFileSync(file, 'utf8')).toBe('wake edit');
});

async function root() {
  const s = await rt.start({ cwd, title: 'root' });
  append(s, msg('anchor', 'user'));
  return s;
}
const fork = (s: Session) => rt.fork(s, 'anchor', 'after');
async function remove(id: string | string[]) {
  const batch = Array.isArray(id);
  const res = await fetch(`${server.url}api/sessions/${batch ? 'batch-delete' : id}`, { method: batch ? 'POST' : 'DELETE',
    headers: { Authorization: 'Bearer lineage', 'Content-Type': 'application/json' }, body: batch ? JSON.stringify({ ids: id }) : undefined });
  expect(res.status).toBe(200);
}
function lineage(s: Session, parent?: Session, root = parent, depth = 1) {
  const expected = parent ? { id: parent.id, title: parent.meta.title, message: 'anchor', rootId: root!.id, depth } : undefined;
  expect(s.meta.branchOf).toEqual(expected);
  expect(rt.store.metaOf(s.id)!.branchOf).toEqual(expected);
  expect(rt.store.load(s.id)!.meta.branchOf).toEqual(expected);
}

it.each(['parent', 'child'])('clears the last branch badge after deleting the %s', async kind => {
  const a = await root(), b = await fork(a);
  await remove(kind === 'parent' ? a.id : b.id);
  lineage(kind === 'parent' ? b : a);
});

it('opens a branch with the new lineage if its parent is deleted during the read', async () => {
  const a = await root(), b = await fork(a);
  rt.close(b.id);
  const loaded = new Deferred<void>(), resume = new Deferred<void>();
  const load = rt.store.loadAsync.bind(rt.store);
  const read = vi.spyOn(rt.store, 'loadAsync').mockImplementationOnce(async id => {
    const record = await load(id);
    loaded.resolve();
    await resume.promise;
    return record;
  });
  const opening = rt.get(b.id);
  try {
    await loaded.promise;
    await remove(a.id);
  } finally { resume.resolve(); read.mockRestore(); }
  lineage(await opening);
});

it('reparents through a physically removed middle node without rewriting the transcript base', async () => {
  const a = await root(), b = await fork(a), c = await fork(b), d = await fork(c);
  const base = d.meta.base;
  await remove(c.id);
  expect(rt.store.metaOf(c.id)).toBeNull();
  lineage(d, b, a, 2);
  await remove(b.id);
  lineage(d, a);
  expect(d.meta.base).toEqual(base);
  expect(ids(rt.store.load(d.id)!.messages)).toEqual(['anchor']);
});

it('promotes the oldest surviving sibling and cleans up after batch and single deletion', async () => {
  const a = await root(), b = await fork(a), c = await fork(a), leaf = await fork(c), drop = await fork(a);
  await remove([drop.id, a.id, drop.id]);
  lineage(b);
  lineage(c, b);
  lineage(leaf, c, b, 2);
  expect(rt.store.metaOf(a.id)?.hidden).toBe(true);
  await remove([leaf.id, c.id]);
  lineage(b);
});

it('uses stable IDs to promote siblings of a missing root and ignores subagent records', async () => {
  const template = (await root()).meta;
  const branch = (id: string, parent: string): SessionMeta => ({ ...template, id, title: id, created: 1, branchOf: { id: parent, title: parent, message: 'anchor', rootId: 'missing' } });
  const all = [branch('z', 'gone'), { ...branch('hidden', 'gone'), hidden: true }, branch('a', 'hidden'), { ...branch('child', 'a'), parentId: 'a' }];
  const changes = branchLineageChanges(all, all);
  expect(changes.map(m => [m.id, m.branchOf])).toEqual([['a', undefined], ['z', { id: 'a', title: 'a', message: 'anchor', rootId: 'a', depth: 1 }]]);
  const updated = all.map(m => changes.find(c => c.id === m.id) ?? m);
  expect(branchLineageChanges(updated, updated)).toEqual([]);
});

it('replaces root and middle sessions without flattening descendants or retargeting history', async () => {
  const a = await root(), b = await fork(a), c = await fork(b), disk = await fork(b);
  rt.close(disk.id);
  b.setTitle('middle');
  const base = c.meta.base;
  const { session: replacement } = await rt.branch(a, 'anchor', 'after', { replace: true });
  lineage(replacement);
  lineage(b, replacement);
  lineage(c, b, replacement, 2);
  const { session: middle } = await rt.branch(b, 'anchor', 'before', { replace: true });
  lineage(middle, replacement);
  lineage(c, middle, replacement, 2);
  lineage(await rt.get(disk.id), middle, replacement, 2);
  expect(c.meta.base).toEqual(base);
  expect(ids(rt.store.load(c.id)!.messages)).toEqual(['anchor']);
});
