import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import * as paths from '../src/util/paths';
import { closeAllCodeIndexes, openCodeIndex, peekWarmImporters } from '../src/tools/codeindex';
import { checkBrokenReferences, extractPublicSymbols, syntaxCheck } from '../src/tools/diagnostics';
import { editTool, patchTool, writeTool } from '../src/tools/fs-tools';
import { detectShell } from '../src/tools/shell';
import type { ToolContext } from '../src/tools/types';
import { which } from '../src/util/proc';

const roots: string[] = [];
function workspace(files: Record<string, string>) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'favilla-radar-'));
  roots.push(cwd);
  for (const [file, text] of Object.entries(files)) {
    const abs = path.join(cwd, file);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, text);
  }
  return { cwd, checkpoints: { capture() {} }, files: { checkEditable() {}, hasCurrentCoverage: () => false, recordWrite() {}, recordEdit() {} } } as unknown as ToolContext;
}
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

it.skipIf(!which('gofmt'))('reports gofmt parse locations, not formatting differences', async () => {
  expect(await syntaxCheck('a.go', 'package a\nfunc Broken( {\n')).toEqual(expect.arrayContaining([expect.stringMatching(/^line 2:\d+: /)]));
  expect(await syntaxCheck('a.go', 'package a\nfunc Valid( ){}\n')).toEqual([]);
});
const sh = detectShell('bash');
it.skipIf(sh.fallback || !['bash', 'sh', 'zsh'].includes(sh.kind))('reports bash -n parse locations and accepts clean CRLF scripts', async () => {
  expect(await syntaxCheck('a.bash', 'if true; then\r\n')).toEqual(expect.arrayContaining([expect.stringMatching(/^line \d+: /)]));
  expect(await syntaxCheck('a.sh', 'if true; then\r\n  echo ok\r\nfi\r\n')).toEqual([]);
});

it.each([
  ['.tsx', `export declare function decode(): void;\nexport abstract class RecordBase {}\nexport { value as PublicValue, type Row } from './other';\nconst hidden = 2`, ['decode', 'RecordBase', 'PublicValue', 'Row']],
  ['.go', 'func Public[T any]() {}\ntype Record struct{}\nconst Limit = 4\nvar Value int\nfunc (r Record) Method() {}\nfunc private() {}', ['Public', 'Record', 'Limit', 'Value']],
  ['.py', 'async def public_call(): pass\nclass Record:\n    def method(): pass\ndef _private(): pass\ndef test_parse(): pass', ['public_call', 'Record']],
  ['.rs', 'pub(crate) async unsafe fn public_call() {}\npub struct Record;\npub fn new() {}\nfn private() {}', ['public_call', 'Record']],
] as const)('extracts named public symbols from %s', (ext, source, expected) => {
  expect(extractPublicSymbols(source, ext)).toEqual(new Set(expected));
});

it.each([
  ['ts', 'export const fetchInvoice = () => 4;', 'fetchInvoice', "import { fetchInvoice } from './api';"],
  ['go', 'package api\nfunc FetchInvoice() {}', 'FetchInvoice', 'func caller() { FetchInvoice() }'],
  ['py', 'def fetch_invoice(): pass', 'fetch_invoice', 'from api import fetch_invoice'],
])('points to current external callers of a renamed %s export', async (ext, source, old, ref) => {
  const file = `api.${ext}`, caller = `src/caller.${ext}`;
  const ctx = workspace({ [file]: source, [caller]: `// ${old}\n${ref}\n# ${old}\n`, [`dist/ignored.${ext}`]: ref });
  const result = await editTool.execute({ path: file, old, new: 'ReadInvoice' }, ctx);
  expect(result.isError).not.toBe(true);
  expect(result.content.split('Broken-reference check')[1]?.trimEnd()).toBe(` — removed/renamed exports still referenced in workspace:\n  \`${old}\`: ${caller}:2`);
});

it('keeps internal edits and added exports quiet, but reports batch renames and overwrites', async () => {
  const ctx = workspace({ 'api.ts': 'export const oldValue = 1;', 'caller.ts': 'use(oldValue, newValue);' });
  for (const [old, next] of [['1', '2'], ['2;', '2;\nexport const added = 3;']]) {
    const r = await editTool.execute({ path: 'api.ts', old, new: next }, ctx);
    expect(r.isError).not.toBe(true);
    expect(r.content).not.toContain('Broken-reference');
  }
  const batch = await editTool.execute({ path: 'api.ts', old: '', new: '', edits: [{ old: 'oldValue', new: 'newValue' }] }, ctx);
  expect(batch.content).toContain('`oldValue`: caller.ts:1');
  const write = await writeTool.execute({ path: 'api.ts', content: 'export const added = 3;' }, ctx);
  expect(write.content).toContain('`newValue`: caller.ts:1');
});

it('matches literal case-sensitive identifiers, not comments or partial names, and bounds sites', async () => {
  const source = 'export const $old = 1;';
  const ctx = workspace({ 'api.ts': source, 'use.ts': '/* $old */\n$OLDER();\n$older();\nfoo$old();\n' + '$old();\n'.repeat(6) });
  const note = await checkBrokenReferences(ctx.cwd, path.join(ctx.cwd, 'api.ts'), source, '');
  expect(note.trimEnd()).toMatch(/`\$old`: use\.ts:5, use\.ts:6, use\.ts:7, use\.ts:8 \(\+2 more\)$/);
});

it('never opens a cold or closed index, and prioritizes warm candidates without losing new callers', async () => {
  const source = 'export const invoiceParser = 1;';
  const { cwd } = workspace({ 'api.ts': source, 'z.ts': 'use(invoiceParser);' });
  const cache = path.join(cwd, '.index');
  const cachePath = vi.spyOn(paths, 'appPath').mockReturnValue(cache);
  try {
    const peek = () => peekWarmImporters(cwd, 'api.ts', ['invoiceParser']);
    expect(peek()).toBeNull();
    expect(fs.existsSync(cache)).toBe(false);
    const handle = await openCodeIndex(cwd);
    await handle.sync(new AbortController().signal);
    expect(peek()).toEqual(['z.ts']);
    fs.writeFileSync(path.join(cwd, 'a.ts'), 'use(invoiceParser);');
    const note = await checkBrokenReferences(cwd, path.join(cwd, 'api.ts'), source, '');
    expect(note).toContain('`invoiceParser`: z.ts:1, a.ts:1');
    handle.close();
    expect(peek()).toBeNull();
  } finally {
    closeAllCodeIndexes();
    cachePath.mockRestore();
  }
});

it('checks a multi-file patch only after its callers are on disk', async () => {
  const ctx = workspace({ 'api.ts': 'export const oldValue = 1;\n', 'caller.ts': "import { oldValue } from './api';\n" });
  const patch = `*** Begin Patch
*** Update File: api.ts
@@
-export const oldValue = 1;
+export const newValue = 1;
*** Update File: caller.ts
@@
-import { oldValue } from './api';
+import { newValue } from './api';
*** End Patch`;
  const r = await patchTool.execute({ patch }, ctx);
  expect(r.isError).not.toBe(true);
  expect(r.content).not.toContain('Broken-reference');
  expect(fs.readFileSync(path.join(ctx.cwd, 'caller.ts'), 'utf8')).toContain('newValue');
  const partial = await patchTool.execute({ patch: `*** Begin Patch\n*** Update File: api.ts\n@@\n-export const newValue = 1;\n+export const latestValue = 2;\n*** End Patch` }, ctx);
  expect(partial.content).toContain('`newValue`: caller.ts:1');
});

it('catches removed imports still referenced in the edited file while ignoring docstrings, comments, and local bindings', async () => {
  const pyBefore = [
    'from decimal import Decimal',
    'from tally.invoices.model import Invoice',
    '',
    'def summarize(invoices: list[Invoice]) -> dict[str, Decimal]:',
    '    """Totals of Invoice items."""',
    '    return {"tax": Decimal("0")}',
    '',
  ].join('\n');
  const ctx = workspace({
    'tally/reports/summary.py': pyBefore,
    'src/view.tsx': "import { Badge, Pill, formatAmt } from './ui';\nexport const v = () => <Badge label={`Pill ${formatAmt(1)}`} />;\n",
    'pkg/run.go': 'package pkg\nimport (\n\t"fmt"\n\t"strings"\n)\nfunc Run() string { return fmt.Sprint(strings.TrimSpace("fmt")) }\n',
    'src/lib.rs': "use crate::tax::Invoice;\npub fn check<'a>(x: &'a Invoice) -> &'a Invoice { x }\n",
  });
  const badPy = await editTool.execute({ path: 'tally/reports/summary.py', old: 'from tally.invoices.model import Invoice\n', new: '' }, ctx);
  expect(badPy.isError).not.toBe(true);
  expect(badPy.content).toContain('removed imports still referenced in tally/reports/summary.py:\n  `Invoice`: tally/reports/summary.py:3');

  // Removing `Pill` (only inside template static text) stays quiet; removing `formatAmt` (inside `${...}`) flags line 2.
  const cleanTsx = await editTool.execute({ path: 'src/view.tsx', old: 'Badge, Pill, formatAmt', new: 'Badge, formatAmt' }, ctx);
  expect(cleanTsx.content).not.toContain('Broken-reference');
  const badTsx = await editTool.execute({ path: 'src/view.tsx', old: 'Badge, formatAmt', new: 'Badge' }, ctx);
  expect(badTsx.content).toContain('`formatAmt`: src/view.tsx:2');

  // Go package import & Rust `use` with `'a` lifetimes both report orphaned references cleanly.
  const badGo = await editTool.execute({ path: 'pkg/run.go', old: '\t"fmt"\n', new: '' }, ctx);
  expect(badGo.content).toContain('`fmt`: pkg/run.go:5');
  const badRs = await editTool.execute({ path: 'src/lib.rs', old: 'use crate::tax::Invoice;\n', new: '' }, ctx);
  expect(badRs.content).toContain('`Invoice`: src/lib.rs:1');
});

it('flags cross-file caller arity mismatches when an exported function tightens required args while ignoring methods and optional defaults', async () => {
  const ctx = workspace({
    'src/window.ts': 'export function parseWindow(raw: string, tz = "UTC"): string {\n  return `${raw}@${tz}`;\n}\n',
    'src/cli.ts': [
      'import { parseWindow } from "./window";',
      'export const a = parseWindow("2026-11-22");',
      'export const b = otherObj.parseWindow("ignored");',
      'export const c = parseWindow(...dynamicArgs);',
      '',
    ].join('\n'),
    'pkg/calc.py': 'def compute_tax(amount: int, rate: int = 5) -> int:\n    return amount * rate\n',
    'pkg/app.py': 'from pkg.calc import compute_tax\nres = compute_tax(100)\n',
    'lib/math.rs': 'pub fn clamp_score(v: i32, cap: i32) -> i32 { v.min(cap) }\n',
    'lib/main.rs': 'fn run() -> i32 { clamp_score(10, 20) }\n',
  });

  // Adding an optional parameter with default does NOT break `parseWindow("2026-11-22")` -> must stay completely silent.
  const backwardCompat = await editTool.execute(
    {
      path: 'src/window.ts',
      old: 'export function parseWindow(raw: string, tz = "UTC"): string {',
      new: 'export function parseWindow(raw: string, tz = "UTC", strict = false): string {',
    },
    ctx,
  );
  expect(backwardCompat.content).not.toContain('Signature-arity');

  // Tightening `tz` + `anchor` to required (`min = 3`) breaks `src/cli.ts:2` (passes 1), while ignoring `.parseWindow(...)` and `...dynamicArgs`.
  const tightenedTs = await editTool.execute(
    {
      path: 'src/window.ts',
      old: 'export function parseWindow(raw: string, tz = "UTC", strict = false): string {',
      new: 'export function parseWindow(raw: string, tz: string, anchor: number): string {',
    },
    ctx,
  );
  expect(tightenedTs.content).toContain('Signature-arity check');
  expect(tightenedTs.content).toContain('`parseWindow` (now expects 3 args): src/cli.ts:2 (passes 1)');
  expect(tightenedTs.content).not.toContain('src/cli.ts:3');
  expect(tightenedTs.content).not.toContain('src/cli.ts:4');

  // Python required arg tightening & Rust parameter removal both report exact caller sites.
  const tightenedPy = await editTool.execute(
    {
      path: 'pkg/calc.py',
      old: 'def compute_tax(amount: int, rate: int = 5) -> int:',
      new: 'def compute_tax(amount: int, rate: int, region: str) -> int:',
    },
    ctx,
  );
  expect(tightenedPy.content).toContain('`compute_tax` (now expects 3 args): pkg/app.py:2 (passes 1)');

  const tightenedRs = await editTool.execute(
    {
      path: 'lib/math.rs',
      old: 'pub fn clamp_score(v: i32, cap: i32) -> i32',
      new: 'pub fn clamp_score(v: i32) -> i32',
    },
    ctx,
  );
  expect(tightenedRs.content).toContain('`clamp_score` (now expects 1 arg): lib/main.rs:1 (passes 2)');
});
