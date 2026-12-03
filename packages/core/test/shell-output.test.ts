import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { foldTerminalOutput, recordShellCatReads, shellTool } from '../src/tools/shell-tools';
import { detectShell, resolveWindowsPython3Shim } from '../src/tools/shell';
import { FileTracker } from '../src/tools/filestate';
import { editTool } from '../src/tools/fs-tools';
import { projectFacts } from '../src/prompt/env';
import type { ToolContext } from '../src/tools/types';

it('folds only adjacent identical foreground output and keeps the full log', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'favilla-shell-output-'));
  try {
    const repeated = 'worker waiting\n'.repeat(600);
    const middle = '12:00:01 INFO tick\n12:00:02 INFO tick\nFAIL invoice_round_trip: 17 != 13';
    const original = repeated + middle + '\n' + repeated;
    fs.writeFileSync(path.join(cwd, 'run.txt'), original);
    const ctx = { cwd, callId: 'c', outputDir: cwd, outputChars: 4000, signal: new AbortController().signal, shell: detectShell(), config: {} } as ToolContext;
    const r = await shellTool.execute({ command: `node -e "process.stdout.write(require('fs').readFileSync('run.txt'));process.exitCode=1"` }, ctx);
    expect(r.isError).toBe(true);
    expect(r.display).not.toHaveProperty('stopped', true);
    expect(r.content).toContain(middle);
    expect(r.content.match(/600 consecutive identical lines/g)).toHaveLength(2);
    expect(r.content).toContain('Exit code 1');
    expect(fs.readFileSync(path.join(cwd, 'c.log'), 'utf8')).toBe(original);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

it('marks an interrupted foreground command even when the shell returns a nonzero code', async () => {
  const stop = new AbortController();
  const ctx = { cwd: os.tmpdir(), outputDir: os.tmpdir(), callId: 'stopped', outputChars: 4000, signal: stop.signal,
    shell: detectShell(), config: {}, progress: () => stop.abort() } as unknown as ToolContext;
  const r = await shellTool.execute({ command: `node -e "console.log('ready');setTimeout(()=>{},10000)"` }, ctx);
  expect(r.display).toMatchObject({ kind: 'terminal', stopped: true, timedOut: false });
});

const progress = (line: (i: number) => string) => Array.from({ length: 88 }, (_, i) => line(i));
const failures = ['FAIL packages/parser.test.ts > parses invoices', '    at validate (src/parser.ts:31:12)', 'src/compiler.ts:44:9: missing initializer', '✓ expected token but received EOF'];
const summary = 'Test Files  1 failed | 88 passed';
const streaks = [
  progress(i => ` \x1b[32m✓\x1b[0m packages/invoice/parse-${i}.test.ts (4 tests)`),
  progress(i => `tests/test_invoice.py::test_parser_${i} PASSED [ 42%]`),
  progress(i => `ok  example.com/app/invoice/package${i}  (cached)`),
  progress(i => `test invoice::tests::parse_fixture_${i} ... ok`),
];

it('folds only eligible streak interiors, preserving their edges and all diagnostics', () => {
  for (const rows of streaks) {
    const first = rows.slice(0, 44), last = rows.slice(44);
    const expected = (a: string[]) => [...a.slice(0, 3), '[39 passing/progress lines folded]', ...a.slice(-2)];
    expect(foldTerminalOutput([...first, ...failures, ...last, summary].join('\n')))
      .toBe([...expected(first), ...failures, ...expected(last), summary].join('\n'));
  }
});

it('folds passing output below 4096 characters but never a short or low-savings streak', () => {
  const rows = progress(i => `PASS invoice fixture ${i}`);
  expect(foldTerminalOutput(rows.join('\n'))).toContain('[83 passing/progress lines folded]');
  const untouched = [...rows.slice(0, 11), 'x'.repeat(1600), ...Array.from({ length: 12 }, (_, i) => `ok ${i}`)].join('\n');
  expect(foldTerminalOutput(untouched)).toBe(untouched);
});

it('keeps raw passing-test output in the terminal and log when only the model view is folded', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'favilla-shell-progress-'));
  try {
    const raw = [...streaks[0], ...failures, ...streaks[1], ...streaks[2], ...streaks[3], summary, ''].join('\n');
    fs.writeFileSync(path.join(cwd, 'output.txt'), raw);
    const ctx = { cwd, callId: 'progress', outputDir: cwd, outputChars: 4000, signal: new AbortController().signal, shell: detectShell(), config: {} } as ToolContext;
    const r = await shellTool.execute({ command: `node -e "process.stdout.write(require('fs').readFileSync('output.txt'));process.exitCode=1"` }, ctx);
    const logPath = path.join(cwd, 'progress.log');
    expect(r.isError).toBe(true);
    expect(r.content).toContain(failures.join('\n'));
    expect(r.content).toContain('[83 passing/progress lines folded]');
    expect(r.content).toContain('[259 passing/progress lines folded]');
    expect(r.content).toContain(summary);
    expect(r.content).toContain(`Full output saved to ${logPath}.`);
    expect(r.display).toMatchObject({ output: raw, logPath });
    expect(fs.readFileSync(logPath, 'utf8')).toBe(raw);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

it('creates a Windows python3 shim only when python3 is missing or points to WindowsApps stub', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'favilla-py3-test-'));
  try {
    expect(
      resolveWindowsPython3Shim((cmd) => (cmd === 'python3' ? 'C:\\Python313\\python3.exe' : 'C:\\Python313\\python.exe'), tmp),
    ).toBeNull();
    expect(
      resolveWindowsPython3Shim(
        (cmd) => (cmd === 'python3' ? 'C:\\Users\\u\\AppData\\Local\\Microsoft\\WindowsApps\\python3.exe' : null),
        tmp,
      ),
    ).toBeNull();
    const shimDir = resolveWindowsPython3Shim(
      (cmd) =>
        cmd === 'python3'
          ? 'C:\\Users\\u\\AppData\\Local\\Microsoft\\WindowsApps\\python3.exe'
          : 'C:\\Users\\u\\miniconda3\\python.exe',
      tmp,
    );
    expect(shimDir).toBe(path.join(tmp, 'favilla-py3-shim'));
    expect(fs.readFileSync(path.join(shimDir!, 'python3'), 'utf8')).toContain('exec "C:/Users/u/miniconda3/python.exe" "$@"');
    expect(fs.readFileSync(path.join(shimDir!, 'python3.cmd'), 'utf8')).toContain('"C:\\Users\\u\\miniconda3\\python.exe" %*');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

it('records untruncated shell cat reads in FileTracker and emits compact Key exports in projectFacts', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'favilla-cat-exports-'));
  try {
    fs.mkdirSync(path.join(cwd, 'src'), { recursive: true });
    fs.writeFileSync(path.join(cwd, 'src', 'ring.go'), 'package ring\n\nfunc New(n int) *Ring { return nil }\nfunc (r *Ring) Push(v int) {}\n');
    const files = new FileTracker();
    const ctx = {
      cwd,
      callId: 'cat1',
      outputDir: cwd,
      outputChars: 8000,
      signal: new AbortController().signal,
      shell: detectShell(),
      config: {},
      files,
      checkpoints: { capture: () => {} },
    } as unknown as ToolContext;
    const catRes = await shellTool.execute({ command: 'cat src/ring.go' }, ctx);
    expect(catRes.isError).toBe(false);
    const editRes = await editTool.execute(
      { path: 'src/ring.go', old: 'func (r *Ring) Push(v int) {}', new: 'func (r *Ring) Push(v int) { _ = v }' },
      ctx,
    );
    expect(editRes.isError).toBeFalsy();
    expect(fs.readFileSync(path.join(cwd, 'src', 'ring.go'), 'utf8')).toContain('_ = v');

    // Piped/redirected cat never marks files as read.
    const untouched = path.join(cwd, 'src', 'other.go');
    fs.writeFileSync(untouched, 'package ring\n');
    const seen: string[] = [];
    recordShellCatReads('cat src/other.go | head -1', cwd, (p) => seen.push(p));
    expect(seen).toEqual([]);

    const facts = await projectFacts({ cwd });
    expect(facts).toContain('Nested files: src/other.go, src/ring.go');
    expect(facts).toContain('Key exports: src/ring.go (New, Ring.Push)');
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});
