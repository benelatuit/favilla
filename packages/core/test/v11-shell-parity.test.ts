import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { BlobStore } from '../src/store/blobs';
import { Checkpoints } from '../src/agent/checkpoints';
import { evidenceSummary, observeOutcome, snapshotVersions } from '../src/agent/evidence';
import { formatDiagnostics, syntaxCheck } from '../src/tools/diagnostics';
import { FileTracker } from '../src/tools/filestate';
import { editTool } from '../src/tools/fs-tools';
import { detectShell } from '../src/tools/shell';
import { recordShellCatReads, shellTool } from '../src/tools/shell-tools';
import type { ToolContext } from '../src/tools/types';
import type { Message } from '../src/types';

describe('v11: foreground shell write parity, compound cat tracking & zero-cost semantic hazards', () => {
  it('tracks foreground shell mutations, pre-captures checkpoints, updates FileTracker, and runs syntax/broken-ref diagnostics', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'favilla-v11-shell-'));
    try {
      const srcDir = path.join(cwd, 'src');
      const outDir = path.join(cwd, '.out');
      const cpDir = path.join(cwd, '.cp');
      const blobDir = path.join(cwd, '.blobs');
      fs.mkdirSync(srcDir, { recursive: true });
      fs.mkdirSync(outDir, { recursive: true });

      const apiPath = path.join(srcDir, 'api.ts');
      const callerPath = path.join(srcDir, 'caller.ts');
      const originalApi = 'export function computeTotal(price: number): number {\n  return price;\n}\n';
      fs.writeFileSync(apiPath, originalApi, 'utf8');
      fs.writeFileSync(callerPath, 'import { computeTotal } from "./api";\nexport const res = computeTotal(10);\n', 'utf8');

      const files = new FileTracker();
      const blobs = new BlobStore(blobDir);
      const checkpoints = new Checkpoints(cpDir, blobs, true);
      await checkpoints.begin('t1');

      const ctx = {
        cwd,
        sessionId: 's1',
        callId: 'c1',
        turn: 't1',
        outputDir: outDir,
        outputChars: 8000,
        signal: new AbortController().signal,
        shell: detectShell(),
        config: {},
        files,
        checkpoints,
      } as unknown as ToolContext;

      // Mutate src/api.ts via foreground shell so computeTotal now requires 2 arguments (tightened arity)
      const res = await shellTool.execute(
        {
          command: `node -e "require('fs').writeFileSync('src/api.ts', 'export function computeTotal(price: number, taxRate: number): number {\\n  return price * (1 + taxRate);\\n}\\n')"`,
        },
        ctx,
      );

      expect(res.isError).toBe(false);
      expect(res.display).toMatchObject({
        kind: 'terminal',
        written: ['src/api.ts'],
      });
      // Immediate broken-reference / signature-arity diagnostic fires right on the shell write!
      expect(res.content).toContain('Signature-arity check');
      expect(res.content).toContain('computeTotal');
      expect(res.content).toContain('src/caller.ts:2');

      // FileTracker recorded the write, so editTool can immediately edit src/api.ts without requiring another read
      const editRes = await editTool.execute(
        {
          path: 'src/api.ts',
          old: 'price: number, taxRate: number',
          new: 'price: number, taxRate = 0',
        },
        { ...ctx, callId: 'c2' },
      );
      expect(editRes.isError).toBeFalsy();

      // Checkpoints pre-captured the pre-shell content of src/api.ts before the shell command overwrote it
      const changes = await checkpoints.changesAsync('t1');
      const apiChange = changes.find((c) => path.resolve(c.path) === path.resolve(apiPath));
      expect(apiChange).toBeDefined();
      expect(apiChange?.before && typeof apiChange.before === 'object' && 'text' in apiChange.before ? apiChange.before.text : apiChange?.before).toBe(originalApi);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('catches syntax errors and root-level workspace layout drift on foreground shell file creation', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'favilla-v11-layout-'));
    try {
      fs.mkdirSync(path.join(cwd, 'src'), { recursive: true });
      fs.mkdirSync(path.join(cwd, 'test'), { recursive: true });
      fs.writeFileSync(path.join(cwd, 'src', 'index.ts'), 'export const ok = 1;\n', 'utf8');
      fs.writeFileSync(path.join(cwd, 'test', 'index.test.ts'), 'export const t = 1;\n', 'utf8');
      const outDir = path.join(cwd, '.out');
      fs.mkdirSync(outDir, { recursive: true });

      const ctx = {
        cwd,
        sessionId: 's1',
        callId: 'c-bad',
        turn: 't1',
        outputDir: outDir,
        outputChars: 8000,
        signal: new AbortController().signal,
        shell: detectShell(),
        config: {},
        files: new FileTracker(),
      } as unknown as ToolContext;

      const res = await shellTool.execute(
        {
          command: `cat > loose.test.ts <<'EOF'\nexport const broken = (\nEOF`,
        },
        ctx,
      );
      expect(res.isError).toBe(false);
      expect(res.display).toMatchObject({ kind: 'terminal', written: ['loose.test.ts'] });
      expect(res.content).toContain('Syntax errors in loose.test.ts after this change:');
      expect(res.content).toContain('Note: "loose.test.ts" was created at the project root while structured folders');
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('marks earlier test runs STALE after foreground shell code writes without marking the shell command itself stale', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'favilla-v11-evidence-'));
    try {
      fs.mkdirSync(path.join(cwd, 'src'), { recursive: true });
      const file = path.join(cwd, 'src', 'calc.ts');
      fs.writeFileSync(file, 'export const v = 1;\n', 'utf8');

      // Step 1: Test run passes before shell edit
      const preInputs = snapshotVersions([file]);
      const runOut = {
        content: '1 passed\n[exit 0 · 0.1 s]',
        isError: false,
        display: { kind: 'terminal' as const, command: 'npm test', output: '1 passed', exitCode: 0, durationMs: 100, cwd: '.' },
      };
      const ev1 = observeOutcome('shell', { command: 'npm test' }, runOut, cwd, preInputs);

      // Step 2: Foreground shell mutates src/calc.ts
      fs.writeFileSync(file, 'export const v = 2;\n', 'utf8');
      const writeOut = {
        content: '(no output)\n[exit 0 · 0.1 s]',
        isError: false,
        display: {
          kind: 'terminal' as const,
          command: `cat > src/calc.ts <<'EOF'`,
          output: '',
          exitCode: 0,
          durationMs: 50,
          cwd: '.',
          written: ['src/calc.ts'],
        },
      };
      const ev2 = observeOutcome('shell', { command: `cat > src/calc.ts <<'EOF'` }, writeOut, cwd, preInputs);
      expect(ev2.writes).toEqual([file]);

      const msgs: Message[] = [
        {
          id: 'm1',
          role: 'user',
          time: 1,
          parts: [{ type: 'tool_result', callId: 'call-test', name: 'shell', content: runOut.content, evidence: ev1 }],
        },
        {
          id: 'm2',
          role: 'user',
          time: 2,
          parts: [{ type: 'tool_result', callId: 'call-shell-write', name: 'shell', content: writeOut.content, evidence: ev2 }],
        },
      ];

      const summary = evidenceSummary(msgs, cwd);
      expect(summary).toContain('npm test');
      expect(summary).toContain('STALE after source changes');
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('records compound loop/glob/chained shell cat reads in FileTracker while rejecting piped/redirected commands', () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'favilla-v11-cat-'));
    try {
      for (const pkg of ['admin-allowlist', 'mail-templates']) {
        fs.mkdirSync(path.join(cwd, pkg, 'src'), { recursive: true });
        fs.writeFileSync(path.join(cwd, pkg, 'src', 'index.ts'), `export const name = "${pkg}";\n`, 'utf8');
      }
      fs.writeFileSync(path.join(cwd, 'a.ts'), 'export const a = 1;\n', 'utf8');
      fs.writeFileSync(path.join(cwd, 'b.ts'), 'export const b = 2;\n', 'utf8');

      const seenLoop: string[] = [];
      recordShellCatReads(
        'for d in admin-allowlist mail-templates; do echo "=== $d ==="; cat $d/src/*.ts; done',
        cwd,
        (abs) => seenLoop.push(path.relative(cwd, abs).replace(/\\/g, '/')),
      );
      expect(seenLoop).toEqual(['admin-allowlist/src/index.ts', 'mail-templates/src/index.ts']);

      const seenChain: string[] = [];
      recordShellCatReads('cat a.ts && echo "---" && cat b.ts', cwd, (abs) =>
        seenChain.push(path.relative(cwd, abs).replace(/\\/g, '/')),
      );
      expect(seenChain).toEqual(['a.ts', 'b.ts']);

      const seenPiped: string[] = [];
      recordShellCatReads('cat a.ts | head -n 1', cwd, (abs) => seenPiped.push(abs));
      expect(seenPiped).toEqual([]);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('flags Python instance attribute shadowing method and JS/TS duplicate keys as non-blocking Semantic hazards', async () => {
    const pyHazard = [
      'class HoldDesk:',
      '    def __init__(self):',
      '        self.holds = {}',
      '',
      '    def holds(self, member_id: str) -> list[str]:',
      '        return []',
      '',
    ].join('\n');
    const pyDiags = await syntaxCheck('desk.py', pyHazard);
    expect(pyDiags.length).toBe(1);
    const pyFormatted = formatDiagnostics('desk.py', pyDiags);
    expect(pyFormatted).toContain('Semantic hazards in desk.py after this change:');
    expect(pyFormatted).toContain("instance attribute 'self.holds' shadows method 'holds()'");
    expect(pyFormatted).not.toContain('Syntax errors in');

    // @property or callable assignment must NOT trigger false positives
    const pyClean = [
      'class CleanDesk:',
      '    def __init__(self, fn):',
      '        self.callback = fn',
      '',
      '    @property',
      '    def count(self) -> int:',
      '        return 0',
      '',
    ].join('\n');
    expect(await syntaxCheck('clean.py', pyClean)).toEqual([]);

    const tsDup = 'export const cfg = {\n  timeout: 1000,\n  retries: 2,\n  timeout: 5000,\n};\n';
    const tsDiags = await syntaxCheck('cfg.ts', tsDup);
    expect(tsDiags.length).toBeGreaterThanOrEqual(1);
    const tsFormatted = formatDiagnostics('cfg.ts', tsDiags);
    expect(tsFormatted).toContain('Semantic hazards in cfg.ts after this change:');
    expect(tsFormatted.toLowerCase()).toContain('duplicate key');
    expect(tsFormatted).not.toContain('Syntax errors in');
  });
});
