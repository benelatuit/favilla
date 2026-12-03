import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Message, Part } from '../src/types';
import { FileTracker } from '../src/tools/filestate';
import { openCodeIndex } from '../src/tools/codeindex';
import { recordCommandFailureDelta, resetFailureLedger } from '../src/tools/failure-context';
import { findUntestedTurnModules } from '../src/agent/untested-diff';
import { getProviderPacingAdvice, recordProviderStreamCut, resetProviderPacing } from '../src/agent/relay-pacing';
import { JobManager, isPersistentDaemonCommand } from '../src/tools/jobs';
import { detectShell } from '../src/tools/shell';
import { OpenAIChatAdapter } from '../src/providers/openai-chat';
import { draftSessionFixture, usage } from './draft-session-fixture';

let cwd: string;
beforeEach(() => {
  cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'v21-'));
  vi.stubEnv('FAVILLA_HOME', path.join(cwd, '.home'));
});
afterEach(() => {
  vi.restoreAllMocks(); vi.unstubAllEnvs(); resetFailureLedger(); resetProviderPacing();
  fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
});
function put(file: string, content = '') {
  const abs = path.join(cwd, file);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
  return abs;
}

it('pivots on growing failure sets, skips seen callers, and resets on real progress', async () => {
  const files = new FileTracker();
  files.recordWrite(put('billing.ts', 'export function invoiceTotal() { return 3; }'));
  files.recordRead(put('seen.ts', 'use(invoiceTotal);'));
  put('checkout.ts', 'use(invoiceTotal);');
  const index = await openCodeIndex(cwd);
  try {
    await index.sync(new AbortController().signal);
    const run = (n: number) => recordCommandFailureDelta('s', cwd, 'pytest', Array.from({ length: n }, (_, i) => `FAILED a.py::test_${i}`).join('\n'), 'shell', { cwd, files });
    expect(run(1)).toBe(''); expect(run(2)).not.toContain('pivot');
    const note = run(3).split('\n').at(-1)!;
    expect(note).toMatch(/Hypothesis pivot radar: 3.*billing.ts.*Unread callers: checkout.ts/);
    expect(note).not.toContain('seen.ts'); expect(note.length).toBeLessThanOrEqual(320);
    expect(run(3)).not.toContain('pivot'); expect(run(3)).not.toContain('pivot');
    expect(run(2)).not.toContain('pivot'); expect(run(2)).not.toContain('pivot'); expect(run(2)).toContain('pivot radar: 3');
  } finally { index.close(); }
});

const history = (parts: Part[]): Message[] => [{ id: 'm', turn: 't', role: 'user', time: 1, parts }];
const shell = (command: string, dir = '.', written?: string[]): Part => ({ type: 'tool_result', name: 'shell', callId: 'sh', content: '', display: { kind: 'terminal', command, cwd: dir, output: '', exitCode: 0, durationMs: 1, written } });
const edit = (file: string): Part[] => [{ type: 'tool_call', name: 'edit', id: file, input: { path: file } }, { type: 'tool_result', name: 'edit', callId: file, content: 'Applied.' }];

it('checks edit order and the union of passing module scopes, without nagging on no verification', () => {
  const a = put('packages/a/src/billing.ts'), b = put('packages/b/src/search.ts');
  const diff = (parts: Part[], turnFiles = [a, b]) => findUntestedTurnModules({ cwd, turn: 't', turnFiles, messages: history(parts) });
  expect(diff([...edit(a), ...edit(b)])).toBeNull();
  expect(diff([shell('echo vitest'), ...edit(b)])).toBeNull();
  expect(diff([shell('vitest run packages/a/test')], [a])).toBeNull();
  for (const scoped of [shell('vitest run packages/a/test'), shell('pnpm --filter @org/a test'), shell('pytest -k billing'), shell('npm test', 'packages/a')]) {
    expect(diff([scoped])).toMatchObject({ untestedFiles: [b], reason: 'scoped_verify_missed_module' });
    expect(diff([scoped, shell('vitest run search.test.ts')])).toBeNull();
  }
  expect(diff([shell('pnpm test'), ...edit(b)])).toEqual({ untestedFiles: [b], reason: 'edited_after_verify', lastVerifyCmd: 'pnpm test' });
  expect(diff([shell('pnpm test'), shell('generate', '.', [a])])).toMatchObject({ untestedFiles: [a], reason: 'edited_after_verify' });
  expect(diff([shell('pnpm test'), ...edit(b), shell('tsc --noEmit')])).toBeNull();
  const check: Part = { type: 'tool_result', name: 'check', callId: 'ck', content: 'pass', display: {
    kind: 'checks', found: ['test'], results: [{ name: 'test', command: 'vitest run packages/a/tests', ok: true, durationMs: 1, problems: [] }],
  } };
  expect(diff([check])).toMatchObject({ untestedFiles: [b] });
  expect(diff([{ ...check, isError: true }, ...edit(b)])).toBeNull();
  expect(diff([{ type: 'tool_call', name: 'check', id: 'ck', input: { before: true } }, check, ...edit(b)])).toBeNull();
  expect(diff([shell('pnpm test'), { type: 'tool_result', name: 'apply_patch', callId: 'patch', isError: true, content: 'Partially applied.', display: {
    kind: 'diff', files: [{ op: 'update', path: b, added: 1, removed: 0, patch: '+ export const search = true;' }],
  } }])).toMatchObject({ untestedFiles: [b], reason: 'edited_after_verify' });
  for (const f of ['test_a.py', 'tests/a.go', 'lib/a.d.ts', 'vitest.config.ts', 'scratch/a.ts', 'dist/a.js']) {
    const abs = put(f); expect(diff([shell('pnpm test'), ...edit(abs)], [a, abs])).toBeNull();
  }
});

it('writes both streams to disk after detach, re-adopts the live process and kills its tree', async () => {
  const info = detectShell(), dir = path.join(cwd, 'jobs');
  const jobs = new JobManager(info, dir);
  let adopted: JobManager | undefined;
  const meta = path.join(dir, 'job_1.daemon.json');
  put('daemon.cjs', `const fs = require('fs'); let sent = false; const timer = setInterval(() => {
    if (fs.existsSync('exit')) return clearInterval(timer);
    if (sent || !fs.existsSync('release')) return;
    sent = true; for (const fd of [1, 2]) fs.writeSync(fd, Buffer.alloc(160 * 1024, 64 + fd));
    fs.writeSync(2, '\\nREADY\\n'); fs.writeFileSync('sent', String(process.pid));
  }, 10); timer.unref(); setTimeout(() => process.exit(0), 15000).unref(); timer.ref();`);
  try {
    const job = jobs.start('node daemon.cjs', cwd, undefined, { persist: true, callId: 'launch' });
    expect(job.child.stdout).toBeNull(); expect(job.child.stderr).toBeNull();
    const record = path.join(cwd, '.home', 'running-jobs', JSON.parse(fs.readFileSync(meta, 'utf8')).mark + '.json');
    expect(JSON.parse(fs.readFileSync(record, 'utf8'))).toMatchObject({ persist: true, pid: job.child.pid });
    await jobs.disposeAll({ keepPersisted: true }); put('release');
    await vi.waitFor(() => expect(fs.existsSync(path.join(cwd, 'sent'))).toBe(true), { timeout: 6000 });
    expect(fs.statSync(job.logPath).size).toBeGreaterThan(320 * 1024);
    adopted = new JobManager(info, dir);
    expect(adopted.get('job_1')).toMatchObject({ persisted: true, done: false, callId: 'launch' });
    expect(adopted.read('job_1').output).toContain('READY');
    const ended = vi.fn(); adopted.onEnd(ended);
    adopted.kill('job_1');
    await vi.waitFor(() => expect(adopted!.get('job_1')?.done).toBe(true), { timeout: 8000 });
    const pid = Number(fs.readFileSync(path.join(cwd, 'sent'), 'utf8'));
    expect(() => process.kill(pid, 0)).toThrow(); expect(ended).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(meta)).toBe(false); expect(fs.existsSync(record)).toBe(false);
    expect(adopted.start('echo next', cwd).id).toBe('job_2');
  } finally { put('exit'); await adopted?.disposeAll(); await jobs.disposeAll(); }
}, 18000);

it('only auto-persists the standalone daemon commands', () => {
  for (const cmd of ['llama-server -m model', 'ollama serve', 'vllm serve model', 'koboldcpp.exe', 'text-generation-launcher']) expect(isPersistentDaemonCommand(cmd)).toBe(true);
  for (const cmd of ['echo llama-server', 'ollama list', 'npm run dev', 'llama-server && npm test']) expect(isPersistentDaemonCommand(cmd)).toBe(false);
});

it('learns a real partial stream cut, then reminds a fresh editing session only once', async () => {
  expect(recordProviderStreamCut('fake', 54_999, 500)).toBeNull();
  expect(recordProviderStreamCut('fake', 92_000, 0)).toBeNull();
  expect(recordProviderStreamCut('other', 111_000, 10)).toEqual({ ceilingSec: 111, chunkLines: 200 });
  const f = draftSessionFixture();
  const stream = vi.spyOn(OpenAIChatAdapter.prototype, 'stream');
  const now = Date.now.bind(Date); let offset = 0;
  vi.spyOn(Date, 'now').mockImplementation(() => now() + offset);
  stream.mockImplementationOnce(async (_call, emit) => {
    emit({ type: 'text', index: 0, delta: 'Partial.' }); offset += 92_000;
    return { stop: 'cut', usage, parts: [{ type: 'text', text: 'Partial.' }] };
  }).mockResolvedValue({ stop: 'end', usage, parts: [{ type: 'text', text: 'Done.' }] });
  try {
    const s = await f.rt.start({ cwd: f.cwd }); await s.send('Say hello.');
    expect(JSON.stringify(s.messages)).toContain('<= 150-line chunks');
    expect(getProviderPacingAdvice('fake')).toEqual({ ceilingSec: 92, chunkLines: 150 });
    expect(recordProviderStreamCut('fake', 120_000, 80)?.ceilingSec).toBe(92);
    for (const id of ['one', 'two']) stream.mockResolvedValueOnce({ stop: 'tool_use', usage, parts: [{ type: 'tool_call', id, name: 'write', input: { path: id + '.txt', content: id } }] });
    const fresh = await f.rt.start({ cwd: f.cwd }); await fresh.send('Write two notes.');
    expect(JSON.stringify(fresh.messages).match(/<= 150-line chunks/g)).toHaveLength(1);
    expect(getProviderPacingAdvice('other')?.chunkLines).toBe(200); expect(getProviderPacingAdvice('untouched')).toBeNull();
  } finally { await f.close(); }
});
