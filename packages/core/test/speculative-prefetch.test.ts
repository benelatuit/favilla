import fs from 'node:fs';
import path from 'node:path';
import { it, expect, vi } from 'vitest';
import { isCompleteJsonObject } from '../src/agent/speculative-tools';
import { OpenAIChatAdapter } from '../src/providers/openai-chat';
import { readManyTool } from '../src/tools/favilla-tools';
import { SpeculativeBatch } from '../src/agent/speculative-tools';
import type { ToolBinding, ToolContext } from '../src/tools/types';
import { draftSessionFixture, usage } from './draft-session-fixture';

it('waits for the closing object, ignoring quoted braces and escapes', () => {
  for (const raw of ['{}', ' {"a":[{"b":"}\\\""}]} ']) expect(isCompleteJsonObject(raw)).toBe(true);
  for (const raw of ['', '[]', '{}{}', '{"a":"}', '{} x']) expect(isCompleteJsonObject(raw)).toBe(false);
});

it('never starts a quoted media read or follows a workspace junction', async () => {
  const f = draftSessionFixture();
  try {
    const alias = path.join(f.cwd, 'alias');
    fs.symlinkSync(path.dirname(f.cwd), alias, 'junction');
    const stats = { started: 0, hits: 0, savedMs: 0 };
    const batch = new SpeculativeBatch(new AbortController().signal, stats);
    for (const p of ['"audio.wav"', 'alias/home/config.json', '../home/config.json', '.favilla/images/img-01.png']) {
      batch.start(p, 'read', {def:readManyTool} as ToolBinding, {paths:[p]}, {cwd:f.cwd} as ToolContext);
    }
    expect(stats.started).toBe(0);
    batch.dispose();
  } finally { await f.close(); }
});

it('a silence-watch abort leaves the completed read available to the kept call', async () => {
  const f = draftSessionFixture();
  try {
    fs.writeFileSync(path.join(f.cwd, 'data.txt'), 'original text');
    const s = await f.rt.start({ cwd: f.cwd });
    const real = readManyTool.execute.bind(readManyTool);
    let performed!: () => void;
    const ready = new Promise<void>(r => { performed = r; });
    const read = vi.spyOn(readManyTool, 'execute').mockImplementation(async (input, ctx) => {
      const out = await real(input, ctx);
      performed();
      return out;
    });
    let streamAborted = false;
    vi.spyOn(OpenAIChatAdapter.prototype, 'stream').mockImplementation(async (call, emit) => {
      emit({ type: 'tool', index: 0, name: 'read', id: 'r1', delta: '{"paths":["data.txt"]}' });
      await ready;
      emit({ type: 'text', index: 1, delta: 'Next' });
      vi.advanceTimersByTime(46 * 60_000);
      streamAborted = !!call.signal?.aborted;
      return { stop: 'aborted', usage, parts: [] };
    });
    const turn = new AbortController();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const reply = await s['callModel'](turn.signal, false);
    vi.useRealTimers();
    expect(streamAborted).toBe(true);
    expect(reply.stop).toBe('cut');
    const results = await s['executeTools'](reply.parts.filter(p => p.type === 'tool_call'), turn.signal, 'connection');
    expect(results[0].content).toContain('original text');
    expect(s.speculativeStats.hits).toBe(1);
    expect(read).toHaveBeenCalledTimes(1);
  } finally { vi.useRealTimers(); vi.restoreAllMocks(); await f.close(); }
});

it.each(['complete','abort','changed','write-first','retry','kept-cut'] as const)('overlaps a read with streaming but commits only the accepted result: %s', async mode => {
  const f = draftSessionFixture();
  const file = path.join(f.cwd, 'data.txt');
  fs.writeFileSync(file, 'original text');
  const s = await f.rt.start({ cwd: f.cwd });
  const real = readManyTool.execute.bind(readManyTool);
  const delay = (n: number) => new Promise(r => setTimeout(r, n));
  let performed!: () => void;
  const ready = new Promise<void>(r => { performed = r; });
  const read = vi.spyOn(readManyTool,'execute').mockImplementation(async (i,c) => {
    await delay(100); const out = await real(i,c); performed(); return out;
  });
  let step = 0, touched = false;
  const spy = vi.spyOn(OpenAIChatAdapter.prototype,'stream').mockImplementation(async (_call, emit) => {
    if (step++) return { stop: 'end', usage, parts: [{ type: 'text', text: 'Done.' }] };
    const call = { type: 'tool_call' as const, name: 'read', id: 'r1', input: { paths: ['data.txt'] } };
    emit({ type: 'tool', index: 1, id: call.id, name: call.name, delta: JSON.stringify(call.input) });
    await ready;
    touched = !!s['files'].lastTouch(file);
    if (mode === 'abort') { s.abort(); return { stop: 'aborted', usage, parts: [] }; }
    if (mode === 'kept-cut') emit({ type: 'text', index: 2, delta: 'x'.repeat(1500) });
    if (mode === 'retry' || mode === 'kept-cut') { const { ProviderError } = await import('../src/providers/errors'); throw new ProviderError('network','test disconnect',{retryable:true}); }
    if (mode === 'changed') fs.writeFileSync(file, 'external update');
    const prefix = mode === 'write-first' ? [{ type: 'tool_call' as const, id:'w1', name:'edit', input:{path:'data.txt',old_string:'original text',new_string:'internal update'} }] : [];
    return { stop:'tool_use', usage, parts:[...prefix,call] };
  });
  try {
    await s.send('Inspect the text.');
    expect(touched).toBe(false);
    expect(s.speculativeStats.started).toBe(1);
    expect(s.speculativeStats.hits).toBe(mode === 'complete' || mode === 'kept-cut' ? 1 : 0);
    if (mode === 'abort' || mode === 'retry') { expect(s['files'].lastTouch(file)).toBeUndefined(); expect(s['files'].shownBy('r1')).toEqual([]); }
    else {
      expect(s['files'].checkEditable(file)).toBeNull();
      const result = s.messages.flatMap(m => m.parts).find(p => p.type === 'tool_result' && p.callId === 'r1');
      expect(result?.type === 'tool_result' && result.content).toContain(mode === 'changed' ? 'external update' : mode === 'write-first' ? 'internal update' : 'original text');
      if (mode === 'complete' || mode === 'kept-cut') { expect(s.speculativeStats.savedMs).toBeGreaterThanOrEqual(60); expect(read).toHaveBeenCalledTimes(1); }
    }
  } finally { spy.mockRestore(); read.mockRestore(); await f.close(); }
}, 15_000);

it('warms real workspace files mentioned across chunked reasoning deltas while skipping symlinks and missing paths', async () => {
  const f = draftSessionFixture();
  try {
    fs.mkdirSync(path.join(f.cwd, 'src'), { recursive: true });
    const target = path.join(f.cwd, 'src', 'router.ts');
    fs.writeFileSync(target, 'export const route = 1;\n');
    const alias = path.join(f.cwd, 'alias');
    fs.symlinkSync(path.dirname(f.cwd), alias, 'junction');
    const warmed: string[] = [];
    const batch = new SpeculativeBatch(new AbortController().signal, { started: 0, hits: 0, savedMs: 0 });
    batch.warmFromReasoning('Let me check `src/rou', f.cwd, (abs) => warmed.push(abs));
    batch.warmFromReasoning('ter.ts` and `missing/foo.ts` and `alias/home/config.json` next.', f.cwd, (abs) => warmed.push(abs));
    batch.warmFromReasoning('Also re-mentioning src/router.ts should deduplicate.', f.cwd, (abs) => warmed.push(abs));
    expect(warmed).toEqual([target]);
    expect(batch.warmedPaths.has(target)).toBe(true);
    batch.dispose();
  } finally { await f.close(); }
});
