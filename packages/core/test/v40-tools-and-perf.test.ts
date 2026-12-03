import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { pickToolSummaryLine } from '../../cli/src/headless';
import { changedInTree } from '../src/agent/session-compaction';
import { adapterFor, ProviderError } from '../src/providers';
import { createRuntime } from '../src/runtime';
import { openCodeIndex } from '../src/tools/codeindex';
import { readManyTool, searchTool } from '../src/tools/favilla-tools';
import { FileTracker } from '../src/tools/filestate';
import { readTool } from '../src/tools/fs-tools';
import { newestFirstAsync } from '../src/tools/ripgrep';
import { globTool, grepTool } from '../src/tools/search-tools';
import { agentEnv } from '../src/tools/shell';
import type { ToolContext } from '../src/tools/types';

let cwd: string, ctx: ToolContext;
const write = (name: string, text: string) => fs.writeFileSync(path.join(cwd, name), text);
beforeEach(() => {
  cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'favilla-v40-'));
  ctx = { cwd, files: new FileTracker(), config: {}, callId: 'read1', outputChars: 20000, signal: new AbortController().signal } as ToolContext;
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await fs.promises.rm(cwd, { recursive: true, force: true, maxRetries: 5 });
});

it('keeps filename headers, counts and flat results for one or several files', async () => {
  write('a.txt', 'match here\nmiss\nanother match\n');
  write('b.txt', 'match too\n');
  for (const target of ['a.txt', '.']) {
    const files = target === '.' ? 2 : 1, matches = files + 1;
    for (const mode of ['content', 'count', 'files', 'files_with_matches'] as const) {
      const r = await grepTool.execute({ pattern: 'match', mode, path: target, grouped: true }, ctx);
      expect(r.display).toMatchObject({ files, matches: mode.startsWith('files') ? files : matches });
      expect(r.content).toContain(mode === 'count' ? 'a.txt:2' : mode === 'content' ? 'a.txt\n1:match here' : 'a.txt');
      expect(r.content).not.toMatch(/\b0 (?:files|matches)/);
      if (files === 2) expect(r.content).toContain('b.txt');
    }
    const flat = await grepTool.execute({ pattern: 'match', mode: 'content', path: target }, ctx);
    expect(flat.display).toMatchObject({ files, matches });
    expect(flat.content).toContain('a.txt:1:match here');
    const context = await grepTool.execute({ pattern: 'match', mode: 'content', path: target, lineNumbers: false, context: 1 }, ctx);
    expect(context.display).toMatchObject({ matches, files });
    expect(context.content).toContain('a.txt:match here');
  }
});

it('forwards case folding and limit for filename-only searches', async () => {
  write('README.md', ''); write('ReadMe.txt', '');
  const opts = { ignoreCase: true, limit: 1 };
  for (const r of [await globTool.execute({ pattern: '*readme*', ...opts }, ctx), await searchTool.execute({ glob: '*readme*', ...opts }, ctx)]) {
    expect(r.display).toMatchObject({ total: 2, items: [expect.stringMatching(/readme/i)] });
  }
  expect((await searchTool.execute({ glob: '*readme*.md', ignoreCase: true }, ctx)).content).toContain('README.md');
});

it('yields while sorting 5,000 entries, stats only the first 2,000 and keeps ties and tail stable', async () => {
  const names = Array.from({ length: 513 }, (_, i) => `f${i}`);
  for (const [i, f] of names.entries()) {
    write(f, ''); fs.utimesSync(path.join(cwd, f), 1000, 1000 + i % 7);
  }
  const stat = vi.spyOn(fs.promises, 'stat');
  for (const input of [[], ['missing']]) {
    const result = await newestFirstAsync(input, cwd);
    expect(result).toEqual(input); expect(result).not.toBe(input);
  }
  expect(stat).not.toHaveBeenCalled();
  const input = Array.from({ length: 5000 }, (_, i) => i === 9 ? 'missing' : names[i % names.length]);
  const weight = (f: string) => f === 'missing' ? 0 : 1000 + Number(f.slice(1)) % 7;
  const expected = input.slice(0, 2000).sort((a, b) => weight(b) - weight(a)).concat(input.slice(2000));
  let yielded = false;
  setImmediate(() => { yielded = true; });
  const pending = newestFirstAsync(input, cwd);
  expect(stat).toHaveBeenCalledTimes(32);
  expect(await pending).toEqual(expected);
  expect(yielded).toBe(true);
  expect(stat).toHaveBeenCalledTimes(2000);
});

it('applies batch defaults before deduplication, retaining genuinely different ranges', async () => {
  for (const f of ['a.ts', 'b.ts']) write(f, Array.from({ length: 8 }, (_, i) => `${f}-row${i + 1}`).join('\n'));
  const r = await readManyTool.execute({ paths: ['a.ts', './a.ts:2-3', 'b.ts', 'a.ts:1-5', 'a.ts:1-5'], offset: 2, limit: 2 }, ctx);
  expect(r.display).toMatchObject({ total: 3 });
  expect(r.content.match(/^==> /gm)).toHaveLength(3);
  expect(r.content.match(/a\.ts-row1/g)).toHaveLength(1);
  expect(r.content.match(/a\.ts-row2/g)).toHaveLength(2);
  expect(r.content).toContain('b.ts-row3'); expect(r.content).not.toMatch(/b\.ts-row[14]/);
  expect((await readManyTool.execute({ paths: ['a.ts:1-5', 'a.ts:1-5'] }, ctx)).display).toMatchObject({ kind: 'file', lineCount: 5 });
  const mixed = await readManyTool.execute({ paths: ['a.ts:-2', 'b.ts:full', 'a.ts'], limit: 1 }, ctx);
  expect(mixed.content).toContain('a.ts-row7'); expect(mixed.content).toContain('b.ts-row8');
  expect(mixed.content).not.toContain('Choose one');
});

it('resolves selectors in direct reads while honoring explicit options and existing literal filenames', async () => {
  write('file.ts', '// first\nexport function sym() {\n  return 42;\n}\n// fifth\n// sixth');
  for (const [selector, startLine, lineCount] of [[':2-4', 2, 3], [':-2', 5, 2], [':full', 1, 6], ['#sym', 1, 4]] as const) {
    expect((await readTool.execute({ path: 'file.ts' + selector }, ctx)).display).toMatchObject({ path: 'file.ts', startLine, lineCount });
  }
  expect((await readTool.execute({ path: 'file.ts:2-4', offset: 5, limit: 1 }, ctx)).display).toMatchObject({ startLine: 5, lineCount: 1 });
  expect((await readTool.execute({ path: 'file.ts:full', limit: 1 }, ctx)).isError).toBe(true);
  expect((await readTool.execute({ path: 'missing.ts:2-4' }, ctx)).content).toContain('missing.ts:2-4');
  write('file.ts#sym', 'literal hash');
  expect((await readTool.execute({ path: 'file.ts#sym' }, ctx)).content).toContain('literal hash');
  // A colon is a stream separator on Windows, not a portable filename character.
  if (process.platform !== 'win32') {
    write('file.ts:full', 'literal colon');
    expect((await readTool.execute({ path: 'file.ts:full' }, ctx)).content).toContain('literal colon');
  }
});

it('removes launcher environment only from children and lets explicit overrides win', () => {
  vi.stubEnv('npm_config_dir', 'host'); vi.stubEnv('INIT_CWD', 'outer');
  expect(agentEnv()).not.toHaveProperty('npm_config_dir'); expect(agentEnv()).not.toHaveProperty('INIT_CWD');
  expect(agentEnv({ npm_config_dir: 'child', INIT_CWD: 'chosen' })).toMatchObject({ npm_config_dir: 'child', INIT_CWD: 'chosen' });
  expect(process.env.INIT_CWD).toBe('outer');
});

it('shows the first failure, skipping warnings and passing tests even when their names say FAIL', () => {
  const noise = 'npm warn ERROR obsolete\n ✔ FAIL detection\n✓ Error: handled\nok 1 - panic: handled\n';
  for (const line of ['FAIL math', 'TypeError: bad value', 'panic: broken', 'not ok 2', '✗ read missing.ts', '[exit 2]', 'ERR_BAD_ARG'])
    expect(pickToolSummaryLine(noise + 'running...\n' + line, true)).toBe(line);
  expect(pickToolSummaryLine('npm warn noise\n\nno such file', true)).toBe('no such file');
  expect(pickToolSummaryLine('npm warn only', true)).toBe('npm warn only');
  expect(pickToolSummaryLine('a'.repeat(180) + '\nFAIL')).toBe('a'.repeat(150));
});

it('reuses hot SQLite statements for new parameters and reopens after close', async () => {
  write('a.ts', 'export const polar = 1;'); write('b.ts', 'export const lunar = 2;');
  vi.stubEnv('FAVILLA_HOME', cwd);
  let index = await openCodeIndex(cwd);
  try {
    await index.sync(ctx.signal);
    index.db.prepare('INSERT INTO git_commits_fts(files,msg_tok) VALUES (?,?)').run('a.ts', 'polar');
    const prepare = vi.spyOn(index.db, 'prepare');
    const run = (term: string, file: string) => {
      expect(index.searchFts([term], 5).map(r => r.file)).toEqual([file]);
      expect(index.searchFts([term], 5, file).map(r => r.file)).toEqual([file]);
      expect(index.searchFilePieces(file, [term]).map(r => r.file)).toEqual([file]);
      expect([...index.searchCommitMessages([term]).keys()]).toEqual(term === 'polar' ? ['a.ts'] : []);
      const terms = [term, ...Array.from({ length: 24 }, (_, i) => `absent${i}`)];
      expect([...index.getTermPieceCounts(terms)]).toEqual(terms.map((t, i) => [t, Number(i === 0)]));
      index.setMeta('last', term); expect(index.getMeta('last')).toBe(term);
    };
    run('polar', 'a.ts'); prepare.mockClear(); run('lunar', 'b.ts');
    expect(prepare).not.toHaveBeenCalled();
    index.close(); index.close(); index = await openCodeIndex(cwd);
    expect(index.getMeta('last')).toBe('lunar'); run('polar', 'a.ts');
  } finally { index.close(); }
});

it('stats at most 2,500 changed paths asynchronously in git order, including deleted files', async () => {
  execFileSync('git', ['init', '-q'], { cwd });
  const sub = path.join(cwd, 'dir'); fs.mkdirSync(sub);
  // Stage missing files through the index rather than creating thousands of filesystem fixtures.
  const hash = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd, input: '', encoding: 'utf8' }).trim();
  const files = Array.from({ length: 2510 }, (_, i) => `note${String(i).padStart(4, '0')}`);
  execFileSync('git', ['update-index', '--index-info'], { cwd, input: files.map(f => `100644 ${hash}\tdir/${f}\n`).join('') });
  write('dir/note0001', 'changed');
  const stat = vi.spyOn(fs.promises, 'stat');
  const marks = await changedInTree(sub);
  expect(stat).toHaveBeenCalledTimes(2500);
  expect([...marks!.keys()]).toEqual(files.slice(0, 2500));
  expect(marks!.get('note0000')).toBe(0); expect(marks!.get('note0001')).toBeGreaterThan(0);
});

it('abandons a failed draft silently and limits foreground relay attempts to reuse, transcript, transcript', async () => {
  vi.stubEnv('FAVILLA_HOME', cwd);
  write('config.json', JSON.stringify({ model: 'fixture/test', modelRegistry: false, storage: { encrypt: false }, providers: {
    fixture: { api: 'openai-chat', auth: 'none', serial: false, baseUrl: 'http://127.0.0.1:9', models: { test: { contextWindow: 128000 } } },
  } }));
  const rt = createRuntime(cwd, { interactive: false });
  try {
    const s = await rt.start({ cwd, autonomous: true });
    const stream = vi.spyOn(adapterFor('openai-chat'), 'stream').mockRejectedValue(new ProviderError('server', '502', { retryAfterMs: 1 }));
    const notices: string[] = [];
    s.on(e => { if (e.type === 'notice') notices.push(e.text); });
    for (let i = 0; i < 4; i++) s.messages.push({ id: `v40-${i}`, time: i, role: i % 2 ? 'assistant' : 'user', parts: [{ type: 'text', text: `Step ${i}` }] });
    s['roundsSinceUser'] = 1;
    s['anchorTokens'] = Math.floor(s['budget'].compactAt * 0.8);
    s['maybeDraft']();
    expect(s['draft']).not.toBeNull(); await s['draft']!.done;
    expect(s['draft']!.body).toBeNull(); expect(stream).toHaveBeenCalledTimes(1); expect(notices).toEqual([]);
    stream.mockClear();
    await expect(s['summaryRequest'](s.active(), ctx.signal, false, { silent: true, maxRetries: 3 })).rejects.toThrow('502');
    expect(stream).toHaveBeenCalledTimes(1); expect(notices).toEqual([]);
    stream.mockClear();
    expect(await s['compactNow']('auto')).toBe(true);
    expect(stream.mock.calls.map(([call]) => call.tools.length > 0)).toEqual([true, false, false]);
    expect(notices.filter(line => line.includes('summary attempt failed'))).toHaveLength(1);
    expect(notices.some(line => line.includes('by rule'))).toBe(true);
  } finally { await rt.shutdown(); }
});
