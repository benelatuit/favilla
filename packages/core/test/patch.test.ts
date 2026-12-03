import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { observeOutcome } from '../src/agent/evidence';
import { FileTracker } from '../src/tools/filestate';
import { patchTool } from '../src/tools/fs-tools';
import { applyChunks, parsePatch } from '../src/tools/patch';
import type { ToolContext } from '../src/tools/types';

describe('parsePatch', () => {
  it('parses add, update with move, and delete sections', () => {
    const ops = parsePatch(`*** Begin Patch
*** Add File: hello.txt
+Hello
+world
*** Update File: src/app.py
*** Move to: src/main.py
@@ def greet():
-    print("hi")
+    print("hello")
*** Delete File: old.txt
*** End Patch`);
    expect(ops.map((o) => o.type)).toEqual(['add', 'update', 'delete']);
    expect(ops[0]).toMatchObject({ path: 'hello.txt', content: 'Hello\nworld\n' });
    expect(ops[1]).toMatchObject({ path: 'src/app.py', moveTo: 'src/main.py' });
  });

  it('accepts a heredoc wrapper and missing markers', () => {
    const ops = parsePatch(`apply_patch <<'EOF'
*** Update File: a.txt
@@
-a
+b
EOF`);
    expect(ops).toHaveLength(1);
  });

  it('rejects text without operations', () => {
    expect(() => parsePatch('just some text')).toThrow(/No patch operations/);
  });
});

describe('applyChunks', () => {
  const src = 'def greet():\n    print("hi")\n\ndef bye():\n    print("bye")\n';

  it('applies a chunk located by its @@ context', () => {
    const [op] = parsePatch(`*** Begin Patch
*** Update File: x.py
@@ def bye():
-    print("bye")
+    print("goodbye")
*** End Patch`);
    if (op.type !== 'update') throw new Error('expected update');
    expect(applyChunks(src, op.chunks, 'x.py')).toContain('print("goodbye")');
  });

  it('tolerates trailing whitespace and unicode punctuation differences', () => {
    const [op] = parsePatch(`*** Begin Patch
*** Update File: x.py
@@
 def greet():
-    print(“hi”)
+    print("hey")
*** End Patch`);
    if (op.type !== 'update') throw new Error('expected update');
    expect(applyChunks(src.replace('def greet():', 'def greet():   '), op.chunks, 'x.py')).toContain('print("hey")');
  });

  it('keeps CRLF line endings', () => {
    const [op] = parsePatch('*** Begin Patch\n*** Update File: x\n@@\n-a\n+b\n*** End Patch');
    if (op.type !== 'update') throw new Error('expected update');
    expect(applyChunks('a\r\nc\r\n', op.chunks, 'x')).toBe('b\r\nc\r\n');
  });

  it('fails clearly when the lines are not there', () => {
    const [op] = parsePatch('*** Begin Patch\n*** Update File: x\n@@\n-missing line\n+b\n*** End Patch');
    if (op.type !== 'update') throw new Error('expected update');
    expect(() => applyChunks('a\n', op.chunks, 'x')).toThrow(/Failed to find the expected lines/);
  });

  it('shows numbered closest file lines when a hunk or @@ context slightly mismatches', () => {
    const file = [
      'import fs from "node:fs";',
      'import path from "node:path";',
      '',
      'export function loadConfig(root: string): Record<string, unknown> {',
      '  const target = path.join(root, "favilla.json");',
      '  return JSON.parse(fs.readFileSync(target, "utf8"));',
      '}',
      '',
    ].join('\n');

    const [badHunk] = parsePatch(`*** Begin Patch
*** Update File: cfg.ts
@@
 export function loadConfig(root: string) {
-  const target = path.join(root, "config.json");
+  const target = path.join(root, "settings.json");
   return JSON.parse(fs.readFileSync(target, "utf8"));
*** End Patch`);
    if (badHunk.type !== 'update') throw new Error('expected update');
    let err = '';
    try {
      applyChunks(file, badHunk.chunks, 'cfg.ts');
    } catch (e) {
      err = (e as Error).message;
    }
    expect(err).toContain('Failed to find the expected lines in cfg.ts');
    expect(err).toContain('closest text is at lines 4-6');
    expect(err).toContain('favilla.json');

    const [badCtx] = parsePatch(`*** Begin Patch
*** Update File: cfg.ts
@@ export function loadConfig(dir: string): Record<string, unknown> {
-  return JSON.parse(fs.readFileSync(target, "utf8"));
+  return {};
*** End Patch`);
    if (badCtx.type !== 'update') throw new Error('expected update');
    let ctxErr = '';
    try {
      applyChunks(file, badCtx.chunks, 'cfg.ts');
    } catch (e) {
      ctxErr = (e as Error).message;
    }
    expect(ctxErr).toContain('Failed to find context');
    expect(ctxErr).toContain('loadConfig(root: string)');
  });

  it('reports line numbers when an out-of-order hunk matches multiple locations instead of claiming not found', () => {
    const file = [
      'function first() {',
      '  return 1;',
      '}',
      'function second() {',
      '  return 1;',
      '}',
      'function third() {',
      '  return 2;',
      '}',
      '',
    ].join('\n');
    const [op] = parsePatch(`*** Begin Patch
*** Update File: dup.ts
@@ function third() {
-  return 2;
+  return 3;
@@
-  return 1;
+  return 0;
*** End Patch`);
    if (op.type !== 'update') throw new Error('expected update');
    let err = '';
    try {
      applyChunks(file, op.chunks, 'dup.ts');
    } catch (e) {
      err = (e as Error).message;
    }
    expect(err).toMatch(/matches multiple locations.*lines 2, 5/i);
  });
});

describe('patchTool partial multi-file commit & rollback guards', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  function makeCtx(files: Record<string, string>): ToolContext {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'favilla-patch-ctx-'));
    dirs.push(cwd);
    for (const [rel, body] of Object.entries(files)) {
      const abs = path.join(cwd, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, body);
    }
    const tracker = new FileTracker();
    for (const rel of Object.keys(files)) tracker.recordRead(path.join(cwd, rel));
    return {
      cwd,
      sessionId: 's-patch',
      turn: 't1',
      signal: new AbortController().signal,
      files: tracker,
      checkpoints: { capture() {} },
      progress: () => {},
    } as unknown as ToolContext;
  }

  it('commits valid independent add/update files when one file section fails, returning closest lines for the failed file only', async () => {
    const ctx = makeCtx({
      'src/ok.ts': 'export const ok = 1;\n',
      'src/bad.ts': 'export function calc(x: number) {\n  return x + 1;\n}\n',
    });
    const out = await patchTool.execute(
      {
        patch: `*** Begin Patch
*** Add File: src/added.ts
+export const added = true;
*** Update File: src/ok.ts
@@
-export const ok = 1;
+export const ok = 2;
*** Update File: src/bad.ts
@@
-  return x + 999;
+  return x * 2;
*** End Patch`,
      },
      ctx,
    );
    expect(out.isError).toBe(true);
    expect(out.content).toContain('Partially applied patch (2 files updated; 1 failed and left untouched)');
    expect(out.content).toContain('A src/added.ts');
    expect(out.content).toContain('M src/ok.ts');
    expect(out.content).toContain('The closest text is at lines 2-2');
    expect(fs.readFileSync(path.join(ctx.cwd, 'src/added.ts'), 'utf8')).toBe('export const added = true;\n');
    expect(fs.readFileSync(path.join(ctx.cwd, 'src/ok.ts'), 'utf8')).toBe('export const ok = 2;\n');
    expect(fs.readFileSync(path.join(ctx.cwd, 'src/bad.ts'), 'utf8')).toContain('return x + 1;');

    const ev = observeOutcome('patch', {}, out, ctx.cwd, []);
    expect(ev?.failure?.kind).toBe('input');
    expect(ev?.writes?.map((p) => path.basename(p)).sort()).toEqual(['added.ts', 'ok.ts']);
  });

  it('keeps atomic rollback when a patch includes delete/move or two sections touch the same failing file', async () => {
    const ctx = makeCtx({
      'src/a.ts': 'export const a = 1;\nexport const b = 2;\n',
      'src/old.ts': 'export const old = 1;\n',
    });
    const withDelete = await patchTool.execute(
      {
        patch: `*** Begin Patch
*** Delete File: src/old.ts
*** Update File: src/a.ts
@@
-export const missing = 9;
+export const a = 10;
*** End Patch`,
      },
      ctx,
    );
    expect(withDelete.isError).toBe(true);
    expect(withDelete.content).toContain('Patch not applied; no files were changed.');
    expect(fs.existsSync(path.join(ctx.cwd, 'src/old.ts'))).toBe(true);

    const sameFileTwice = await patchTool.execute(
      {
        patch: `*** Begin Patch
*** Update File: src/a.ts
@@
-export const a = 1;
+export const a = 10;
*** Update File: src/a.ts
@@
-export const b = 999;
+export const b = 20;
*** End Patch`,
      },
      ctx,
    );
    expect(sameFileTwice.isError).toBe(true);
    expect(sameFileTwice.content).toContain('Patch not applied; no files were changed.');
    expect(fs.readFileSync(path.join(ctx.cwd, 'src/a.ts'), 'utf8')).toBe('export const a = 1;\nexport const b = 2;\n');
  });
});
