import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { checkTool } from '../src/tools/check';
import { extractExportContracts, hasBreakingOrSemanticContractChange } from '../src/tools/export-probe';
import { clearCommandFailure, commandFamilyKey, extractFailureSignatures, recordCommandFailureDelta, resetFailureLedger } from '../src/tools/failure-context';
import { FileTracker } from '../src/tools/filestate';
import { editTool, patchTool, writeTool } from '../src/tools/fs-tools';
import { applyChunks, parsePatch, PatchError } from '../src/tools/patch';
import { detectShell, runShell } from '../src/tools/shell';
import { diagnoseShellEnvHint, shellTool } from '../src/tools/shell-tools';
import type { ToolContext } from '../src/tools/types';
import { normalizeForCompare } from '../src/util/paths';
import { inspectHungTree } from '../src/util/proc';

let root: string, ctx: ToolContext;
function put(name: string, text: string) {
  const abs = path.join(root, name);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, text);
  return abs;
}
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'v16-'));
  ctx = { cwd: root, sessionId: 'v16', callId: 'call', files: new FileTracker(), checkpoints: { capture() {}, turns: () => [] },
    outputDir: path.join(root, '.out'), shell: detectShell('bash'), signal: new AbortController().signal, config: { memoryGuard: false },
    childEnv: { PYTHONDONTWRITEBYTECODE: '1', PYTEST_DISABLE_PLUGIN_AUTOLOAD: '1' }, outputChars: 6000, progress() {} } as unknown as ToolContext;
});
afterEach(() => { resetFailureLedger(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }); });

const api = 'export function parseSettings({tenantId}: {tenantId: string}, tz = "UTC"): string { return tz; }';
const call = 'const cfg = parseSettings({ tenantId });';
function edit(old: string, next: string) { return editTool.execute({ path: 'api.ts', old, new: next }, ctx); }
function section(file: string, before: string, after: string) { return `*** Update File: ${file}\n@@\n-${before}\n+${after}`; }

describe('unread contract references', () => {
  it('reports five source sites before tests and skips imports, reexports, comments and string literals', async () => {
    ctx.files.recordRead(put('api.ts', api));
    const caller = put('src/store.ts', ['import {', '  parseSettings', '} from "../api"', '/*', 'parseSettings()', '*/', 'const name = "parseSettings";', ...Array(5).fill(call)].join('\n'));
    const test = put('a.test.ts', call);
    put('barrel.ts', 'export {\n parseSettings\n} from "./api"');
    const updated = api.replaceAll('tenantId', 'orgId');
    const r = await edit(api, updated);
    expect(r.isError, r.content).not.toBe(true);
    expect(r.content).toContain('Unread call-site radar');
    expect(r.content).toContain('`parseSettings`: src/store.ts:8 — ' + call);
    expect(r.content.match(/ — const cfg/g)).toHaveLength(5);
    expect(r.content).toContain('(+1 more unread)');
    expect(r.content).not.toMatch(/a\.test\.ts|barrel\.ts/);
    for (const f of [caller, test]) ctx.files.recordRead(f);
    ctx.files.forget(caller); // Losing edit permission does not undo the session's read.
    expect(ctx.files.hasTouched(caller)).toBe(true);
    const quiet = await edit(updated, api);
    expect(quiet.isError).not.toBe(true);
    expect(quiet.content).not.toContain('Unread call-site');
  });

  it('stays silent on an appended default and body edits, but sees an explicit return type change', async () => {
    ctx.files.recordRead(put('api.ts', api));
    put('caller.ts', call);
    for (const [old, next] of [['tz = "UTC"', 'tz = "UTC", strict = false'], ['return tz;', 'return String(tz);']]) {
      const r = await edit(old, next);
      expect(r.isError).not.toBe(true);
      expect(r.content).not.toMatch(/Unread call-site|Signature-arity/);
    }
    expect((await edit('): string', '): unknown')).content).toContain('`parseSettings`: caller.ts:1');
  });

  it('excludes fellow patch targets even when a legacy tracker says they are unread', async () => {
    const original = 'export interface Settings { tenant: string }', caller = 'const cfg: Settings = { tenant: "x" };';
    ctx.files.recordRead(put('api.ts', original));
    ctx.files.recordRead(put('caller.ts', caller));
    const patch = (...sections: string[]) => patchTool.execute({ patch: `*** Begin Patch\n${sections.join('\n')}\n*** End Patch` }, ctx);
    Object.defineProperty(ctx.files, 'hasTouched', { value: undefined });
    Object.defineProperty(ctx.files, 'lastTouch', { value: () => undefined });
    const next = original.replace('tenant', 'org');
    const r = await patch(section('api.ts', original, next), section('caller.ts', caller, caller.replace('tenant', 'org')));
    expect(r.isError, r.content).not.toBe(true);
    expect(r.content).not.toContain('Unread call-site');
    expect((await patch(section('api.ts', next, original))).content).toContain('`Settings`: caller.ts:1');
  });

  it('uses the positional arity warning only once for a tightened generic arrow', async () => {
    ctx.files.recordRead(put('api.ts', 'export const compute = <T>(a: T) => a;'));
    put('caller.ts', 'compute(1);');
    const r = await writeTool.execute({ path: 'api.ts', content: 'export const compute = <T>(a: T, b: T) => b;' }, ctx);
    expect(r.content).toContain('`compute` (now expects 2 args): caller.ts:1');
    expect(r.content).not.toContain('Unread call-site');
  });

  it.each([
    ['.tsx', 'export let decode: Decoder = async <T,>(x: Map<T, T>): Promise<T> => x;', 'Promise<T>', 'Promise<void>'],
    ['.mts', 'export type Mode<T> = { nested: { value: T }; flag: "A" | "B" };', '"A"', '"C"'],
    ['.ts', 'export type Mode =\n  | "active"\n  | "idle";', '"idle"', '"busy"'],
    ['.py', 'async def decode(raw: list[str], tz="UTC") -> str: pass', 'list[str]', 'list[int]'],
    ['.go', 'func Decode[T any](raw []T) (T, error) { panic(0) }', '(T, error)', '(*T, error)'],
    ['.go', 'type Options struct { Nested struct { Tenant string } }', 'Tenant', 'Org'],
    ['.rs', "pub fn decode<'a>(x: &'a str) -> &'a str { x }", '-> &\'a str', '-> String'],
    ['.rs', 'pub enum Mode { Active, Idle }', 'Idle', 'Waiting'],
    ['.rs', 'pub trait Decode { fn decode(&self) -> Result; }', 'Result', 'bool'],
    ['.rs', 'pub struct Options(pub usize);', 'usize', 'u32'],
  ])('compares the public definition in %s: %s', (ext, source, old, next) => {
    const contract = (s: string) => [...extractExportContracts(s, ext).values()][0];
    expect(contract(source)).toBeDefined();
    expect(hasBreakingOrSemanticContractChange(contract(source), contract(source.replace(old, next)))).toBe(true);
  });

  it('ignores declaration-shaped comments, strings, private Python functions and nested defs', () => {
    expect(extractExportContracts('/* export function fake() {} */\nconst x = "export interface Fake {}";', '.js').size).toBe(0);
    expect(extractExportContracts('const re = /export function imaginary()/;', '.js').size).toBe(0);
    expect(extractExportContracts('def _hide(): pass\ndef test_case(): pass\nclass X:\n    def nested(): pass', '.py').size).toBe(0);
  });
});

describe('failure ledger', () => {
  it('tracks completed shell and check runs independently and resets after success', async () => {
    put('pytest.ini', '[pytest]\n');
    const cases = (a: boolean, b: boolean, c: boolean) => put('test_delta.py', [a, b, c].map((ok, i) => `def test_${i}(): assert ${ok ? 'True' : 'False'}`).join('\n'));
    const shell = () => shellTool.execute({ command: 'python -m pytest -q test_delta.py' }, ctx);
    const check = () => checkTool.execute({ only: ['test'] }, ctx);
    cases(false, false, true);
    for (const run of [shell, check]) {
      const first = await run();
      expect(first.isError, first.content).toBe(true);
      expect(first.content).not.toContain('[Failure delta');
      expect((await run()).content).toContain('[Failure delta (attempt #2): same 2 failures unchanged');
    }
    cases(false, true, false);
    for (const run of [shell, check]) expect((await run()).content).toContain('fixed 1 (test_delta.py::test_1); newly broke 1 (test_delta.py::test_2); still failing 1 (test_delta.py::test_0)');
    cases(true, true, true);
    for (const run of [shell, check]) expect((await run()).isError).toBeFalsy();
    cases(false, false, true);
    for (const run of [shell, check]) expect((await run()).content).not.toContain('[Failure delta');
  }, 30_000);

  it('isolates targets, sessions, and sources; excludes inspection commands', () => {
    expect(commandFamilyKey(root, 'pytest tests/test_a.py -q', 'shell')).toBe(`${normalizeForCompare(root)}::pytest::tests/test_a.py`);
    for (const cmd of ['ls', 'rg foo', 'git status', 'git diff', 'which node', 'cat f', 'head f', 'tail f']) expect(commandFamilyKey(root, cmd, 'shell')).toBeNull();
    for (const cmd of ['vitest run', 'pnpm test', 'cargo build', 'go vet', 'node --test', 'python3 - <<EOF\npass\nEOF', 'bash check.sh']) expect(commandFamilyKey(root, cmd, 'shell')).not.toBeNull();
    const fail = (session: string, cmd: string) => recordCommandFailureDelta(session, root, cmd, '× validation failed (12ms)', 'shell');
    for (const [session, cmd] of [['a', 'vitest a'], ['b', 'vitest a'], ['a', 'vitest b'], ['a', 'ls'], ['a', 'ls']]) expect(fail(session, cmd)).toBe('');
    expect(fail('a', 'vitest a')).toContain('same 1 failure unchanged');
    clearCommandFailure('a', root, 'vitest a', 'shell');
    expect(fail('a', 'vitest a')).toBe('');
  });

  it('deduplicates noisy named failures ahead of compiler errors and bounds all summaries', () => {
    const output = '\u001b[31m--- FAIL: TestStore (0.14s)\u001b[0m\n--- FAIL: TestStore (12ms)\ntest mod::read ... FAILED\nnot ok 3 - records\nAssertionError: extra\nx.ts(1,2): error TS1234: wrong';
    expect(extractFailureSignatures(output)).toEqual(['TestStore', 'mod::read', 'records', 'x.ts(1,2): error TS1234: wrong']);
    expect(extractFailureSignatures('TypeError: pid=123 0xabc /tmp-A3/a')).toEqual(extractFailureSignatures('TypeError: pid=987 0xdef /tmp-B9/a'));
    const fail = (start: number) => recordCommandFailureDelta('a', root, 'jest', Array.from({ length: 32 }, (_, i) => '× ' + (i+start) + 'x'.repeat(150)).join('\n'), 'shell');
    fail(0);
    const note = fail(8);
    expect(note.length).toBeLessThanOrEqual(280);
    expect(note).toMatch(/fixed 8 .*newly broke 8 .*still failing 16/);
  });
});

describe('foreground timeout and local environment', () => {
  it.each([['while(true){}', /~\d+% CPU/], ['setTimeout(()=>{},30000)', /0% CPU idle\/blocked/]] as const)('samples and reaps node: %s', async (body, cpu) => {
    const r = await runShell(ctx.shell, `node -e "console.log(process.pid);${body}" -- --api-key=should-not-appear`, { cwd: root, timeoutMs: 1200, logFile: path.join(root, 'out'), signal: ctx.signal, memoryGuard: false });
    expect(r.timedOut).toBe(true);
    expect(r.timeoutDetail).toMatch(/active child `node(?:\.exe)?\b/i);
    expect(r.timeoutDetail).toMatch(cpu);
    expect(r.timeoutDetail).not.toContain('should-not-appear');
    const pid = Number(r.output.trim());
    expect(pid).toBeGreaterThan(0);
    expect(() => process.kill(pid, 0)).toThrow();
  });
  it('has no diagnosis for missing processes', async () => { expect(await inspectHungTree(undefined)).toBeUndefined(); });
  it('offers only verified local binaries, including ancestors and Windows virtualenvs', () => {
    const sub = path.dirname(put('pkgs/p/manifest', ''));
    put('node_modules/.bin/tsx', ''); put('.venv/Scripts/ruff.exe', ''); put('pkgs/.venv/bin/mypy', '');
    const hint = (out: string) => diagnoseShellEnvHint('tools', out, sub, root);
    expect(hint('ERR_PNPM_RECURSIVE_EXEC_FIRST_FAIL Command "tsx" not found')).toContain('npx --prefix . tsx');
    expect(hint('bash: line 1: tsx: command not found')).toContain('`node_modules/.bin/tsx`');
    expect(hint("'ruff' is not recognized as an internal or external command")).toContain('`.venv/Scripts/ruff.exe`');
    expect(hint('mypy: command not found')).toContain('`pkgs/.venv/bin/mypy`');
    expect(hint('bash: unknown: command not found')).toBe('');
    expect(hint('tsx crashed')).toBe('');
    expect(diagnoseShellEnvHint('tsx', 'tsx: command not found', sub, sub)).toBe('');
  });
});

function apply(file: string, hunk: string) {
  const [op] = parsePatch(`*** Begin Patch\n*** Update File: file.py\n@@\n${hunk}\n*** End Patch`);
  if (op.type !== 'update') throw Error('expected update');
  return applyChunks(file, op.chunks, 'file.py');
}
describe('strict patch placement', () => {
  it('scales base and nested indentation and preserves line endings', () => {
    expect(apply('def main():\r\n    old()\r\n', '-  old()\n+  if ready:\n+    act()')).toBe('def main():\r\n    if ready:\r\n        act()\r\n');
  });
  const block = 'begin_workflow()\n# retain this explanatory comment!\nold_value()\nfinish_workflow()\n';
  const hunk = ' begin_workflow()\n # retain this explanatory comment\n-old_value()\n+new_value()\n finish_workflow()';
  it('accepts unique context drift but never substitutes an absent deletion', () => {
    expect(apply(block, hunk)).toContain('new_value()');
    expect(() => apply(block, hunk.replace('-old_value()', '-odd_value()'))).toThrow(PatchError);
    expect(() => applyChunks(block, [{ oldLines: hunk.split('\n').filter(x => !x.startsWith('+')).map(x => x.slice(1)), newLines: [], eof: false }], 'file.py')).toThrow(PatchError);
  });
  it('refuses ambiguous loose or anchored sites and respects EOF disambiguation', () => {
    expect(() => apply(block.repeat(2), hunk)).toThrow(/matches multiple locations in file.py \(lines 1, 5\)/);
    expect(() => apply('    old()\n    old()\n', '-  old()\n+  new()')).toThrow(/lines 1, 2/);
    expect(apply('    old()\n    old()\n', '-  old()\n+  new()\n*** End of File')).toBe('    old()\n    new()\n');
  });
});
