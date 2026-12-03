import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { Checkpoints } from '../src/agent/checkpoints';
import { Shadow } from '../src/agent/shadow';
import { BlobStore } from '../src/store/blobs';
import { buildTools } from '../src/tools/profiles';
import { FileTracker } from '../src/tools/filestate';
import { readEditorFile, saveEditorFile } from '../src/server/editor-file';
import type { ToolContext } from '../src/tools/types';

const top = fs.mkdtempSync(path.join(os.tmpdir(), 'model-points-'));
afterAll(() => fs.rmSync(top, { recursive: true, force: true, maxRetries: 3 }));
function fixture(tag: string, off = false) {
  const dir = path.join(top, tag), cwd = path.join(dir, 'work'), repo = path.join(dir, 'shadow.git');
  fs.mkdirSync(cwd, { recursive: true });
  if (off) { fs.mkdirSync(repo); fs.writeFileSync(path.join(repo, 'favilla-off'), 'the folder has 40001 files'); }
  const blobs = new BlobStore(path.join(dir, 'blobs'));
  const session = (id: string) => new Checkpoints(path.join(dir, id), blobs, true, new Shadow(cwd, repo));
  const cp = session('a'), files = new FileTracker();
  const ctx = { cwd, turn: 't', files, checkpoints: cp, config: { guard: { mode: 'off' } }, signal: new AbortController().signal, history: () => [{ origin: 'user', turn: 't', id: 'm' }] } as unknown as ToolContext;
  const tool = buildTools('favilla', {role:'main', code:false, screenshot:false, search:'off', shell: {kind:'bash'}, cwd, vision:false, timeoutMs:1000} as any).find(b => b.spec.name === 'checkpoint')!;
  const call = async (args: Record<string, unknown>) => JSON.parse((await tool.def.execute(tool.normalize(args), ctx)).content);
  const file = (p: string) => path.join(cwd, p);
  const write = (rel: string, text: string, writer = cp) => {
    const f = file(rel), before = fs.existsSync(f) ? fs.readFileSync(f) : null;
    writer.capture('t', f); fs.writeFileSync(f, text); writer.written('t', f, before, Buffer.from(text));
  };
  return { cwd, repo, session, cp, ctx, files, call, file, write };
}

describe('model restore points', () => {
  it('leaves no cold scan behind for an unsent request and shares a scan when another session sends first', async () => {
    const { cp, session } = fixture('delayed-send');
    const snapshot = vi.spyOn(Shadow.prototype, 'snapshot');
    try {
      await cp.begin('cancel', new AbortController().signal, async () => false);
      await cp.end('cancel');
      let sent!: (v: boolean) => void;
      const gate = new Promise<boolean>(resolve => { sent = resolve; });
      const first = cp.begin('one', new AbortController().signal, () => gate);
      expect(snapshot).not.toHaveBeenCalled();
      const other = session('b');
      await other.begin('two', new AbortController().signal, async () => true);
      sent(true);
      await first;
      expect(snapshot.mock.calls).toEqual([['before two', true]]);
      await cp.end('one');
      await other.end('two');
    } finally { snapshot.mockRestore(); }
  });
  it('runs file tools and lists honest coverage while two sessions share a held cold scan', async () => {
    const { cp, call, file, write, session, repo, cwd } = fixture('warming');
    const original = Shadow.prototype.snapshot;
    let release!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    const scan = vi.spyOn(Shadow.prototype, 'snapshot').mockImplementationOnce(async function (this: Shadow, label, background) {
      await hold;
      return original.call(this, label, background);
    });
    const priority = vi.spyOn(os, 'setPriority');
    const ready = new AbortController();
    try {
      const first = cp.begin('t', ready.signal);
      const other = session('other');
      await other.begin('other', new AbortController().signal);
      ready.abort();
      await first;
      write('mine', 'first');
      fs.writeFileSync(file('command-only'), 'unobserved');
      expect((await call({ action: 'list' })).points).toMatchObject([{ id: 't', coverage: 'file_tools', files: ['mine'] }]);
      const { point } = await call({ action: 'create' });
      expect(point.coverage).toBe('file_tools');
      write('mine', 'second');
      expect((await call({ action: 'restore', point: point.id })).restored).toEqual(['mine']);
      expect(fs.readFileSync(file('mine'), 'utf8')).toBe('first');
      expect(scan.mock.calls).toEqual([['before t', true]]);
      release();
      await scan.mock.results[0].value;
      await other.end('other');
      await cp.end('t');
      expect(new Shadow(cwd, repo).warming).toBe(false);
      expect(priority.mock.calls.some(([pid, value]) => pid !== process.pid && value === os.constants.priority.PRIORITY_BELOW_NORMAL)).toBe(true);
      expect((await call({ action: 'list' })).points.find((p: {id: string}) => p.id === 't').coverage).toBe('file_tools');
      expect((await call({ action: 'create' })).point.coverage).toBe('folder');
      await cp.begin('warm', new AbortController().signal);
      fs.writeFileSync(file('mine'), 'later command');
      fs.writeFileSync(file('command-only'), 'later command');
      await cp.end('warm');
      await cp.revertFrom('t');
      expect(fs.existsSync(file('mine'))).toBe(false);
      expect(fs.readFileSync(file('command-only'), 'utf8')).toBe('unobserved');
    } finally { release(); await scan.mock.results[0]?.value; scan.mockRestore(); priority.mockRestore(); }
  });
  it('crosses the file-count limit before adding objects and still records file tools', async () => {
    const { cp, call, file, write, repo } = fixture('limit');
    const count = vi.spyOn(Shadow.prototype as unknown as { leaveOutBig(): Promise<number> }, 'leaveOutBig').mockResolvedValueOnce(40001);
    try { await cp.begin('t'); } finally { count.mockRestore(); }
    expect(fs.readFileSync(path.join(repo, 'favilla-off'), 'utf8')).toContain('40001');
    write('kept', 'own'); fs.writeFileSync(file('generator'), 'unobserved command');
    expect((await call({ action:'restore', point:'t' })).restored).toEqual(['kept']);
    expect(fs.readFileSync(file('generator'),'utf8')).toBe('unobserved command');
  });
  it('retries a failed cold scan and keeps command coverage if it finishes before tools are ready', async () => {
    const { cp, call, file, ctx, session } = fixture('cold-retry');
    const failure = vi.spyOn(Shadow.prototype, 'snapshot').mockRejectedValueOnce(new Error('unreadable'));
    try {
      await cp.begin('t', new AbortController().signal);
      fs.writeFileSync(file('first'), 'unobserved command');
      await cp.end('t');
    } finally { failure.mockRestore(); }
    await cp.begin('recovered', new AbortController().signal);
    fs.writeFileSync(file('from-command'), 'generated');
    await cp.end('recovered');
    ctx.checkpoints = session('a');
    const { points } = await call({ action: 'list' });
    expect(points).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 't', coverage: 'file_tools', files: [] }),
      expect.objectContaining({ id: 'recovered', coverage: 'folder', files: ['from-command'] }),
    ]));
  });
  it('keeps the actual tree when a tool captured an intermediate version and the file already matches the point', async () => {
    const { cp, call, file, write } = fixture('unchanged');
    fs.writeFileSync(file('source'),'start'); await cp.begin('t');
    fs.writeFileSync(file('source'),'someone else'); write('source','start');
    expect((await call({ action:'diff', point:'t' })).changes).toEqual([]);
    expect((await call({ action:'restore', point:'t', force:true, paths:['source'] })).restored).toEqual([]);
    expect(fs.readFileSync(file('source'),'utf8')).toBe('start');
  });
  it.each([false, true])('restores a subset and undoes that restore after a reopen, file tool fallback: %s', async off => {
    const { cp, call, file, session, write, ctx, files } = fixture(`subset-${off}`, off);
    await cp.begin('t'); write('a', 'first'); write('b', 'first');
    const {point} = await call({action:'create'});
    expect(point).toMatchObject({turn:'t', messageId:'m', coverage:off ? 'file_tools' : 'folder'});
    write('a', 'second'); write('b', 'second');
    expect((await call({action:'list'})).points.find((p: any) => p.id === point.id).files.sort()).toEqual(['a','b']);
    expect((await call({action:'diff', point:point.id, paths:['a']})).changes[0].patch).toContain('+second');
    const r = await call({action:'restore',point:point.id,paths:['a']});
    expect(r).toMatchObject({restored:['a'], skipped:[]}); expect(files.restoreGuard(file('a'))).toMatch(/read/i);
    expect(fs.readFileSync(file('b'),'utf8')).toBe('second'); expect(fs.readFileSync(file('a'),'utf8')).toBe('first');
    ctx.checkpoints = session('a');
    expect((await call({action:'restore',point:r.undoPoint})).restored).toEqual(['a']);
    expect(fs.readFileSync(file('a'),'utf8')).toBe('second'); expect(ctx.checkpoints.turns()).toEqual(['t']);
    await cp.end('t'); await cp.revertFrom('t'); expect(fs.existsSync(file('a'))).toBe(false);
  });
  it('protects editor saves, independent writes and a second session even after another own edit', async () => {
    const {cp, call, file, write, session, cwd} = fixture('writers');
    await cp.begin('t');
    for (const name of ['editor','external','other','mine']) write(name, 'first');
    const {point} = await call({action:'create'});
    for (const name of ['editor','external','other','mine']) write(name,'second');
    const f = file('editor'); await saveEditorFile(f,[cwd],(await readEditorFile(f)).version,'person'); cp.editorWrite(f);
    fs.writeFileSync(file('external'),'person');
    const other = session('b'); await other.begin('other'); write('other','another session',other); await other.end('other');
    write('other','edited later'); write('editor','edited later');
    const r = await call({action:'restore',point:point.id});
    expect(r.restored).toEqual(['mine']); expect(r.skipped.map((s: any)=>s.path).sort()).toEqual(['editor','external','other']);
    expect((await call({action:'restore',point:point.id,paths:['editor'],force:true})).restored).toEqual(['editor']);
    expect(fs.readFileSync(file('external'),'utf8')).toBe('person');
  });
  it('requires an explicit path for an unattributed shell change, and keeps Git, links and outside files out even with force', async () => {
    const {cp, call, file, cwd, ctx} = fixture('scope');
    execFileSync('git',['init','-q'],{cwd,windowsHide:true});
    const head = fs.readFileSync(file('.git/HEAD')); fs.writeFileSync(file('cmd.txt'),'before');
    await cp.begin('t');
    execFileSync(process.execPath,['-e',"require('fs').writeFileSync('cmd.txt','command')"],{cwd,windowsHide:true});
    expect((await call({action:'restore',point:'t'})).skipped).toContainEqual({path:'cmd.txt',reason:'unverified_writer'});
    const outside = path.join(top,'outside'); fs.mkdirSync(outside); fs.writeFileSync(path.join(outside,'f'),'untouched');
    fs.symlinkSync(outside,file('link'),'junction');
    ctx.config.guard = { mode: 'confirm' }; ctx.confirm = async ()=>'deny';
    await expect(call({action:'restore',point:'t',paths:['cmd.txt'],force:true})).rejects.toThrow('approved');
    ctx.confirm = async ()=>'allow';
    const r = await call({action:'restore',point:'t',paths:['cmd.txt','../outside/f','.git/HEAD','link/f'],force:true});
    expect(r.restored).toEqual(['cmd.txt']); expect(r.skipped).toHaveLength(3); expect(fs.readFileSync(file('cmd.txt'),'utf8')).toBe('before');
    expect(fs.readFileSync(file('.git/HEAD'))).toEqual(head); expect(fs.readFileSync(path.join(outside,'f'),'utf8')).toBe('untouched');
    expect((await call({action:'restore',point:r.undoPoint})).restored).toEqual(['cmd.txt']);
    expect(fs.readFileSync(file('cmd.txt'),'utf8')).toBe('command');
  });
});
