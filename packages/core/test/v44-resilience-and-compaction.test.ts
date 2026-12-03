import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { budgetSilenceLimits, watchStreamSilence } from '../src/agent/turn-policy';
import { STALL_DEEP_MS } from '../src/net/http';
import { evidenceSummary } from '../src/agent/evidence';
import { workRecord } from '../src/context/record';
import { userWords } from '../src/context/prune';
import { OpenAIChatAdapter } from '../src/providers/openai-chat';
import { ProviderError } from '../src/providers/errors';
import { Checkpoints } from '../src/agent/checkpoints';
import { BlobStore } from '../src/store/blobs';
import { extractQuerySignals } from '../src/tools/codeindex';
import { forgetCodeIndexes, searchCode } from '../src/tools/codesearch';
import { readManyTool } from '../src/tools/favilla-tools';
import { FileTracker } from '../src/tools/filestate';
import { editTool, readTool } from '../src/tools/fs-tools';
import type { ToolContext } from '../src/tools/types';
import type { Message, ToolEvidence } from '../src/types';
import { draftSessionFixture, usage } from './draft-session-fixture';

const dirs: string[] = [];
function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'favilla-v44-'));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
});

it('arms deep pre-word timers independently and reserves time for a retry', () => {
  vi.useFakeTimers();
  for (const [limit, overrides] of [[STALL_DEEP_MS, { wordlessMs: STALL_DEEP_MS + 1 }], [8 * 60_000, {}]] as const) {
    const expired = vi.fn();
    const watch = watchStreamSilence(true, expired, overrides);
    watch.arm();
    vi.advanceTimersByTime(limit - 1);
    expect(expired).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(expired).toHaveBeenCalledTimes(1);
    watch.close();
  }
  expect(budgetSilenceLimits(false, 100_001)).toEqual({ stallMs: 45_000, wordlessMs: 45_000 });
  expect(budgetSilenceLimits(true, 1)).toEqual({ stallMs: 15_000, wordlessMs: 15_000 });
  expect(budgetSilenceLimits(false, 10_000_000)).toEqual({ stallMs: 240_000, wordlessMs: 480_000 });
  expect(budgetSilenceLimits(true, Infinity)).toBeUndefined();
});

it.each([false, true])('tightens both clocks only on the first word (keep-alives: %s)', pings => {
  vi.useFakeTimers();
  vi.stubEnv('FAVILLA_ACTIVE_STALL_MS', '75'); vi.stubEnv('FAVILLA_ACTIVE_WORDLESS_MS', '90');
  const expired = vi.fn(), watch = watchStreamSilence(true, expired);
  watch.arm(); watch.touch(false);
  vi.advanceTimersByTime(1_000);
  watch.touch(true);
  vi.advanceTimersByTime(70); watch.touch(true);
  if (pings) { vi.advanceTimersByTime(70); watch.touch(false); }
  vi.advanceTimersByTime(pings ? 19 : 74);
  expect(expired).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(expired).toHaveBeenCalledTimes(1);
  watch.touch(false); vi.runAllTimers();
  expect(expired).toHaveBeenCalledTimes(1);
});

it.each(['read-batch', 'partial', 'write', 'mixed'])('short cut before the end marker: %s', async mode => {
  const f = draftSessionFixture();
  try {
    fs.writeFileSync(path.join(f.cwd, 'data.txt'), 'read this once');
    fs.writeFileSync(path.join(f.cwd, 'other.txt'), 'read second');
    const s = await f.rt.start({ cwd: f.cwd });
    const read = vi.spyOn(readManyTool, 'execute');
    const requests: boolean[] = [];
    vi.spyOn(OpenAIChatAdapter.prototype, 'stream').mockImplementation(async (call, emit) => {
      requests.push(call.messages.some(m => m.parts.some(p => p.type === 'tool_result' && p.callId === 'r1')));
      if (requests.length === 1) {
        if (mode !== 'write') emit({ type: 'tool', index: 0, id: 'r1', name: 'read', delta: mode === 'partial' ? '{"paths":["data' : '{"paths":["data.txt"]}' });
        if (mode === 'read-batch') emit({ type: 'tool', index: 1, id: 'r2', name: 'read', delta: '{"paths":["other.txt"]}' });
        if (mode === 'write' || mode === 'mixed') emit({ type: 'tool', index: 1, id: 'w1', name: 'write', delta: '{"path":"effect.txt","content":"no"}' });
        throw new ProviderError('network', 'stream closed before end marker', { retryable: true });
      }
      return { stop: 'end', usage, parts: [{ type: 'text', text: 'Done.' }] };
    });
    await s.send('Inspect data.txt.');
    expect(requests).toEqual([false, mode === 'read-batch']); // continuation with results vs replay of the original request
    const results = s.messages.flatMap(m => m.parts).filter(p => p.type === 'tool_result');
    if (mode === 'read-batch') {
      expect(read).toHaveBeenCalledTimes(2);
      expect(results).toMatchObject([
        { callId: 'r1', content: expect.stringContaining('read this once') },
        { callId: 'r2', content: expect.stringContaining('read second') },
      ]);
      expect(s.speculativeStats.hits).toBe(2);
    } else expect(results).toEqual([]);
    expect(fs.existsSync(path.join(f.cwd, 'effect.txt'))).toBe(false);
  } finally { await f.close(); }
});

const toolResult = (id: string, evidence?: ToolEvidence): Message => ({ id, role: 'user', time: 1, parts: [{ type: 'tool_result', name: 'check', callId: id, content: 'ok', evidence }] });
it('keeps latest scoped runs, counts duplicate-run writes, and retires only superseded failures', () => {
  const cwd = tempDir(), file = path.join(cwd, 'notices.css');
  const run = { cwd, command: 'npm test', outcome: 'passed' as const, inputs: [] };
  const failure = { kind: 'input' as const, scope: 'notices.css', diagnostic: 'File was modified since it was last read' };
  const other = { ...failure, scope: 'layout.css' };
  const history = [toolResult('before', { run: { ...run, before: true } }), toolResult('failed', { failure }),
    toolResult('other1', { failure: other }), toolResult('other2', { failure: other }), toolResult('r1', { run, writes: [file] }), toolResult('r2', { run })];
  const text = evidenceSummary(history, cwd);
  expect(text.match(/passed: npm test/g)).toHaveLength(2);
  expect(text).toContain('STALE after source changes; call before');
  expect(text).toContain('call r2'); expect(text).not.toContain('call r1');
  expect(text).not.toContain('notices.css'); expect(text.match(/layout.css/g)).toHaveLength(1);
  expect(text).toContain('call other2');
});

const call = (id: string, name: string, input: Record<string, unknown>): Message => ({ id, role: 'assistant', time: 1, parts: [{ type: 'tool_call', id, name, input }] });
const epoch = (id: string): Message => ({ id, role: 'user', origin: 'compaction', parts: [], time: 1 });
it('pins recent changes, bounds pre-edit IDs and lists only recent web lookups after two compactions', () => {
  const msgs = [call('old', 'web_search', { query: 'abandoned topic' }), toolResult('old'), call('page', 'web_fetch', { url: 'https://old.example' }), toolResult('page')];
  for (let i = 0; i < 30; i++) msgs.push(call(`a${i}`, 'read', { path: `old${i}.ts` }), call(`e${i}`, 'edit', { path: `old${i}.ts`, old_string: 'removed' }));
  msgs.push(epoch('one'), call('useful', 'web_search', { query: 'current topic' }), toolResult('useful'));
  for (let i = 1; i <= 12; i++) msgs.push(call(`pre_${i}`, 'read', { path: 'active.ts' }));
  msgs.push(call('edit', 'edit', { path: 'active.ts' }), call('shown', 'read', { path: 'bench.ts' }), call('other', 'read', { path: 'other.ts' }));
  const single = workRecord(msgs);
  expect(single.match(/pre_\d+/g)).toEqual(Array.from({ length: 10 }, (_, i) => `pre_${i + 1}`));
  const multi = workRecord([...msgs, epoch('two')], { omitRead: new Set(['bench.ts']) });
  expect(multi).toContain('Files it changed: active.ts (1 edit, its text before the first: recall call_id pre_1, pre_11, pre_12)');
  expect(multi).not.toContain('abandoned topic'); expect(multi).not.toContain('old.example');
  expect(multi).toContain('current topic'); expect(multi.match(/1 earlier web lookups searchable via recall/g)).toHaveLength(2);
  expect(multi).toContain('Files it read and left as they were: other.ts'); expect(multi).not.toContain('bench.ts');
});

it('folds only consecutive ancient bare nudges, preserving the last six and substantive user text', () => {
  const texts = ['继续', '请继续。', '继续 --limit=3', 'continue!', 'Go on.', '继续？', ...Array<string>(6).fill('继续')];
  const msgs = texts.map((text, i): Message => ({ id: `u${i}`, role: 'user', origin: 'user', parts: [{ type: 'text', text }], time: i }));
  expect(userWords(msgs)).toEqual(texts.filter((_, i) => i !== 1 && i !== 4));
  expect(userWords(msgs.slice(0, 10))).toEqual(texts.slice(0, 10));
});

it('syncs external hunks after a ranged read without claiming unseen lines', async () => {
  const cwd = tempDir(), file = path.join(cwd, 'rows.txt'), files = new FileTracker();
  const ctx = { cwd, files, callId: 'r1', outputChars: 80_000, turn: 't', checkpoints: new Checkpoints(path.join(cwd, 'cp'), new BlobStore(path.join(cwd, 'blobs'))) } as ToolContext;
  const rows = Array.from({ length: 80 }, (_, i) => `line ${i + 1}`);
  fs.writeFileSync(file, rows.join('\n'));
  await readTool.execute({ path: file, offset: 1, limit: 15 }, ctx);
  expect(files.coverage()[0].ranges).toEqual([[1, 15]]);
  rows[30] = 'one change'; rows[70] = 'another change'; fs.writeFileSync(file, rows.join('\n'));
  const edit = () => editTool.execute({ path: file, old: 'one change', new: 'updated' }, ctx);
  const delta = await edit();
  expect(delta.isError).toBe(true); expect(delta.content).toContain('Synced external delta (+2/-2');
  expect(files.coverage()[0].ranges).toEqual([[29, 33], [69, 73]]);
  expect(files.readWhole(file)).toBe(false); expect((await edit()).isError).toBeFalsy();
  expect(files.readWhole(file)).toBe(false); expect(fs.readFileSync(file, 'utf8').split('\n')[30]).toBe('updated');
});

it('ranks the named definitions above callers in the same and neighboring files', async () => {
  const cwd = tempDir(), error = 'ERR_INVALID_FRAME_HEADER', method = 'compactWalSegments';
  const signals = extractQuerySignals(`${error} JournalStore.${method} JournalStore::sync in config.json`);
  expect(signals.exactStrings).toEqual(expect.arrayContaining(['err_invalid_frame_header', 'errinvalidframeheader', 'journalstore.compactwalsegments', 'compactwalsegments', 'journalstore::sync', 'sync']));
  expect(signals.exactStrings).not.toContain('json');
  const callers = `export function reject() {\n  throw ${error};\n}\nexport function flush() {\n  return JournalStore.${method}();\n}\n`;
  fs.writeFileSync(path.join(cwd, 'calls.ts'), callers);
  const filler = Array.from({ length: 80 }, (_, i) => `export function rotate${i}() { return ${i}; }`).join('\n');
  fs.writeFileSync(path.join(cwd, 'codec.ts'), `${callers}${filler}\nexport const ${error} = 17;\n`);
  fs.writeFileSync(path.join(cwd, 'store.ts'), `${callers}${filler}\nexport class JournalStore {\n  static ${method}() {\n    return 1;\n  }\n}\n`);
  try {
    for (const [q, file, head] of [[error, 'codec.ts', `export const ${error}`], [`JournalStore.${method}`, 'store.ts', `static ${method}()`]]) {
      const { hits } = await searchCode(cwd, q, { limit: 3, signal: new AbortController().signal });
      expect(hits[0]).toMatchObject({ file, head: expect.stringContaining(head) });
    }
  } finally { forgetCodeIndexes(); }
});
