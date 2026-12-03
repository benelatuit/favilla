import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Checkpoints } from '../src/agent/checkpoints';
import { BlobStore } from '../src/store/blobs';
import { FileTracker } from '../src/tools/filestate';
import { editTool, patchTool, readTool, writeTool } from '../src/tools/fs-tools';
import type { ToolContext } from '../src/tools/types';
import { buildDataDigest, isStructuredDataFile } from '../src/tools/data-digest';
import { workRecord } from '../src/context/record';
import { OpenAIChatAdapter } from '../src/providers/openai-chat';
import { SessionStore } from '../src/store/sessions';
import * as shell from '../src/tools/shell';
import type { Message } from '../src/types';
import { draftSessionFixture, usage } from './draft-session-fixture';
import { runHeadless } from '../../cli/src/headless';

let cwd: string, ctx: ToolContext;
beforeEach(() => {
  cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'v22-'));
  ctx = { cwd, files: new FileTracker(), callId: 'r', outputChars: 80_000, turn: 't', checkpoints: new Checkpoints(path.join(cwd, 'cp'), new BlobStore(path.join(cwd, 'blobs'))) } as ToolContext;
});
afterEach(() => { vi.restoreAllMocks(); fs.rmSync(cwd, { recursive: true, force: true }); });
const put = (name: string, rows: string[]) => { const file = path.join(cwd, name); fs.writeFileSync(file, rows.join('\n') + '\n'); return file; };
const read = async (file: string) => (await readTool.execute({ path: file }, ctx)).content;

it('numbers head, tail and spectrum peaks in physical file coordinates', async () => {
  const csv = put('test.csv', ['x,label', ...Array.from({ length: 500 }, (_, i) => `${i},"a,b"`)]);
  expect(await read(csv)).toMatch(/\s+1\tx,label[\s\S]+…\n\s+499\t497,[\s\S]+501\t499,[\s\S]+Data profile: 500 rows, 2 columns; x: int \[0\.\.499\], monotonic ↑; label: str/);
  expect(ctx.files.coverage()[0].ranges).toEqual([[1, 10], [499, 501]]);
  const rows = Array.from({ length: 450 }, (_, x) => `${x} ${x === 150 ? 'NaN' : (5 * Math.exp(-((x - 90) ** 2) / 50) + 3 * Math.exp(-((x - 300) ** 2) / 50)).toFixed(8)}`);
  const dat = put('spectrum.dat', ['# spectrum', '% units', ...rows]);
  const report = await read(dat);
  expect(report).toContain('450 rows, 2 columns, 2 comment lines');
  expect(report).toContain('float [0..5], blank/NaN 1, peaks @ line 93=5, 303=3');
  expect(report).toContain('Lines 1-10 and 450-452 of 452');
  expect((await readTool.execute({ path: dat, offset: 93, limit: 1 }, ctx)).content).not.toContain('[Data profile:');
  expect(await read(put('code.ts', Array.from({ length: 500 }, (_, n) => `export const x${n} = ${n};`)))).not.toContain('[Data profile:');
});

it('summarizes JSON object presence and malformed rows and rejects prose', () => {
  expect(buildDataDigest(['{"id":1,"a":[]}', '{"id":5,"a":true}', '{', 'null'], '.ndjson')).toBe('[Data profile: 4 rows; malformed 2; id (2): num [1..5]; a (2): arr|bool]');
  expect(isStructuredDataFile(Array(500).fill('Part 1; see section 2.'), '.txt')).toBe(false);
  expect(buildDataDigest(Array(26_000).fill('1,2'), '.csv')).toContain('statistics sampled');
});

it('syncs three external changes once, preserves guards and refreshes snapshots after tool writes', async () => {
  const rows = Array.from({ length: 60 }, (_, i) => `row ${100 + i}`);
  const file = put('notes.txt', rows);
  await read(file);
  for (const i of [4, 20, 41]) rows[i] += '!';
  put('notes.txt', rows);
  const why = 'File was modified since it was last read (by the user, a formatter or a command). Read it again before editing.';
  expect(ctx.files.checkEditable(file)).toBe(why); expect(ctx.files.checkEditable(file)).toBe(why);
  const edit = () => editTool.execute({ path: file, old: 'row 104!', new: 'updated' }, ctx);
  const release = ctx.files.deferDeltaRetries();
  const delta = await edit();
  expect((await writeTool.execute({ path: file, content: 'stale replacement' }, ctx)).content).toContain('earlier call in this batch');
  release();
  expect(delta.isError).toBe(true); expect(delta.content).toContain('Synced external delta (+3/-3 lines; now 60 lines)');
  for (const i of [4, 20, 41]) expect(delta.content).toContain(`+${i + 1}:\t${rows[i]}`);
  expect(ctx.files.readWhole(file)).toBe(true); expect((await edit()).isError).toBeFalsy();
  rows[4] = 'updated'; rows[0] = 'external'; put('notes.txt', rows);
  const patch = () => patchTool.execute({ patch: '*** Begin Patch\n*** Update File: notes.txt\n@@\n-external\n+patched\n*** End Patch' }, ctx);
  expect((await patch()).content).toContain('Synced external delta (+1/-1');
  expect((await patch()).isError).toBeFalsy();
  put('notes.txt', rows.map((r, i) => i < 55 ? `rewrite ${i}` : r));
  expect((await edit()).content).toBe(why);
  await read(file); put('notes.txt', rows); new FileTracker().recordWrite(file);
  expect((await patch()).content).toContain('Another Favilla session');
  expect(ctx.files.syncExternalDelta(file)).toBeNull();
});

it('persists live usage, clamps foreground execution and sends one convergence pulse', async () => {
  const f = draftSessionFixture(), summaryFile = path.join(cwd, 'summary.json');
  try {
    const s = await f.rt.start({ cwd: f.cwd });
    const now = Date.now(); let elapsed = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => now + elapsed);
    const stream = vi.spyOn(OpenAIChatAdapter.prototype, 'stream');
    const run = vi.spyOn(shell, 'runShell');
    const save = vi.spyOn(SessionStore.prototype, 'saveUsage');
    const command = (id: string) => ({ stop: 'tool_use' as const, usage, parts: [{ type: 'tool_call' as const, name: 'shell', id, input: { command: 'echo ok' } }] });
    stream.mockImplementationOnce(async () => { elapsed = 95_000; return command('one'); });
    stream.mockImplementationOnce(async () => {
      expect(save).toHaveBeenCalled();
      expect(JSON.parse(fs.readFileSync(summaryFile, 'utf8'))).toMatchObject({ reason: 'running', error: 'The process exited before the turn ended.', usage: { requests: 1 } });
      return command('two');
    }).mockResolvedValue({ stop: 'end', usage, parts: [{ type: 'text', text: 'Done.' }] });
    vi.spyOn(f.rt, 'get').mockResolvedValue(s);
    expect(await runHeadless(f.rt, { cwd: f.cwd, resume: s.id, prompt: 'Run echo ok twice.', output: 'text', quiet: true, maxTimeSeconds: 120, summaryFile })).toBe(0);
    expect(run.mock.calls.some(([, cmd, opts]) => cmd === 'echo ok' && opts.timeoutMs === 10_000)).toBe(true);
    expect(JSON.stringify(s.messages).match(/Wall-clock budget: 25s remaining/g)).toHaveLength(1);
    const final = JSON.parse(fs.readFileSync(summaryFile, 'utf8'));
    expect(final).toMatchObject({ reason: 'done', usage: { requests: 3 } }); expect(final.error).toBeUndefined();
  } finally { await f.close(); }
});

it('keeps actual export additions/removals and only all-failed command families', () => {
  const messages: Message[] = [];
  const add = (name: string, input: Record<string, unknown>, content = 'Done', isError = false) => {
    const id = String(messages.length);
    messages.push({ id, role: 'assistant', time: 0, parts: [{ type: 'tool_call', name, id, input }] }, { id: 'r' + id, role: 'user', time: 1, parts: [{ type: 'tool_result', callId: id, name, content, isError }] });
  };
  add('edit', { path: 'a.ts', old_string: 'export const stay = 1;', new_string: 'export const stay = 2;' });
  for (const cmd of ['pytest a.py', 'pytest -q a.py']) add('shell', { command: cmd }, '[exit 1]', true);
  expect(workRecord(messages)).not.toContain('Hard invariants');
  add('shell', { command: 'pytest -v a.py' }, '[exit 1]', true);
  add('apply_patch', { patch: '*** Update File: a.ts\n@@\n-export function old() {}\n+export function fresh() {}' });
  add('edit', { path: 'b.ts', old_string: '', new_string: 'export class Never {}' }, 'Failed', true);
  const ledger = workRecord(messages).split('Hard invariants across compaction:')[1];
  expect(ledger).toContain('a.ts: -export function old'); expect(ledger).toContain('a.ts: +export function fresh');
  expect(ledger).toContain('Dead-end command families (3+ failures, 0 passes)'); expect(ledger).not.toMatch(/stay|Never/);
  add('shell', { command: 'pytest a.py' }, '[exit 0]'); expect(workRecord(messages)).not.toContain('Dead-end command families');
});
