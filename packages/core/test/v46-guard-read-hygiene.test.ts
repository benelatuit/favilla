import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { localPathVerdicts, outsideArgs } from '../src/guard/guard';
import { readManyTool } from '../src/tools/favilla-tools';
import { patchTool } from '../src/tools/fs-tools';
import { FileTracker } from '../src/tools/filestate';
import { evidenceSummary } from '../src/agent/evidence';
import { warmLookAhead } from '../src/agent/draft-warmup';
import type { Message } from '../src/types';
import type { ToolContext } from '../src/tools/types';

const roots: string[] = [];
function tempDir(prefix: string): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  roots.push(d);
  return d;
}

afterAll(() => {
  for (const d of roots) fs.rmSync(d, { recursive: true, force: true });
});

function makeCtx(cwd: string, files = new FileTracker(), callId = 'c1'): ToolContext {
  return {
    cwd,
    sessionId: 's-v46',
    turn: 1,
    callId,
    signal: new AbortController().signal,
    outputChars: 30_000,
    files,
    inContext: () => true,
    checkpoints: { capture: () => {}, written: () => {} } as never,
  } as unknown as ToolContext;
}

describe('v46 guard regex-vs-path separation', () => {
  it('allows // comments, /routes, and ../ imports in search/grep patterns while blocking outside paths and globs', () => {
    const top = tempDir('favilla-v46-guard-');
    const cwd = path.join(top, 'repo');
    fs.mkdirSync(cwd, { recursive: true });

    const commentRegex = '// (invalidateEnvKey drops|Checkpoints round-trip|explainRebuild reports)';
    expect(outsideArgs({ pattern: commentRegex, path: 'test/run.js', mode: 'content' }, cwd, cwd)).toBeNull();
    expect(outsideArgs({ pattern: commentRegex, path: '.', glob: 'test/run.js', mode: 'content' }, cwd, cwd, [], false, 'grep')).toBeNull();

    for (const pat of ['// TODO: fix', '/api/v1/users', "from '\\.\\./shared/config'", '../relative/import', '~/.ssh/config']) {
      expect(outsideArgs({ pattern: pat, path: 'src' }, cwd, cwd, [], false, 'grep')).toBeNull();
      expect(outsideArgs({ pattern: pat, path: 'src' }, cwd, cwd, [], false, 'search')).toBeNull();
      expect(localPathVerdicts('grep', { pattern: pat, path: 'src' }, { cwd, workspace: cwd, shell: { style: 'posix' } as never })).toEqual([]);
    }

    // Actual path/glob escapes and globTool patterns remain strictly blocked.
    expect(outsideArgs({ pattern: 'foo', path: '../outside' }, cwd, cwd, [], false, 'grep')).toBe('../outside');
    expect(outsideArgs({ pattern: 'foo', glob: '../../**/*.env' }, cwd, cwd, [], false, 'grep')).toBeTruthy();
    expect(outsideArgs({ pattern: '../outside/**/*.ts' }, cwd, cwd, [], false, 'glob')).toBeTruthy();
    expect(outsideArgs({ pattern: '~/.ssh/*', query: 'x' }, cwd, cwd)).toBeTruthy();
  });
});

describe('v46 read footer-scoping, range coalescing & patch add snapshots', () => {
  it('rewrites only trailing [Showing ...] footers without mutating literal source lines', async () => {
    const cwd = tempDir('favilla-v46-read-');
    const srcLines = [
      'export const hintA = "Use offset and limit to read further.";',
      'export const hintB = "(offset and limit count pages in a PDF)";',
      ...Array.from({ length: 30 }, (_, i) => `export const line${i + 3} = ${i + 3};`),
    ];
    fs.writeFileSync(path.join(cwd, 'hints.ts'), srcLines.join('\n') + '\n', 'utf8');
    const files = new FileTracker();
    const res = await readManyTool.execute({ paths: ['hints.ts:1-10'] }, makeCtx(cwd, files, 'r1'));
    expect(res.content).toContain('export const hintA = "Use offset and limit to read further.";');
    expect(res.content).toContain('export const hintB = "(offset and limit count pages in a PDF)";');
    expect(res.content).toContain('[Showing lines 1-10 of 32. Read further with a range, e.g. "hints.ts:START-END".]');
  });

  it('coalesces overlapping or adjacent plain ranges on the same file while keeping distant ranges distinct', async () => {
    const cwd = tempDir('favilla-v46-coalesce-');
    const abs = path.join(cwd, 'mod.ts');
    fs.writeFileSync(abs, Array.from({ length: 60 }, (_, i) => `export const v${i + 1} = ${i + 1};`).join('\n') + '\n', 'utf8');

    const files = new FileTracker();
    const merged = await readManyTool.execute({ paths: ['mod.ts:1-35', 'mod.ts:30-60'] }, makeCtx(cwd, files, 'r-merge'));
    expect(merged.content.match(/export const v32 = 32;/g)).toHaveLength(1);
    expect(merged.content).not.toContain('==> mod.ts:30 <==');
    expect(files.readWhole(abs)).toBe(true);

    const files2 = new FileTracker();
    const distant = await readManyTool.execute({ paths: ['mod.ts:1-10', 'mod.ts:45-55'] }, makeCtx(cwd, files2, 'r-dist'));
    expect(distant.content).toContain('==> mod.ts:1 <==');
    expect(distant.content).toContain('==> mod.ts:45 <==');
    expect(distant.content).not.toContain('export const v25 = 25;');
  });

  it('records a FileTracker snapshot on apply_patch Add File so post-add reads fold unchanged spans', async () => {
    const cwd = tempDir('favilla-v46-patchsnap-');
    const files = new FileTracker();
    const body = Array.from({ length: 42 }, (_, i) => `+export const item${i + 1} = ${i + 1};`).join('\n');
    const patch = `*** Begin Patch\n*** Add File: src/added.ts\n${body}\n*** End Patch`;
    const pRes = await patchTool.execute({ patch }, makeCtx(cwd, files, 'patch-add-1'));
    expect(pRes.isError).toBeFalsy();

    const rRes = await readManyTool.execute({ paths: ['src/added.ts'] }, makeCtx(cwd, files, 'read-after-add'));
    expect(rRes.content).toContain('unchanged since read patch-add-1');
  });
});

describe('v46 staleOnly turn-hygiene & Turn-1 span look-ahead', () => {
  it('retires inline heredoc probes and pre-edit suite runs once a post-edit suite passes in staleOnly mode', () => {
    const cwd = tempDir('favilla-v46-ev-');
    const src = path.join(cwd, 'graph.js');
    fs.writeFileSync(src, 'module.exports = 2;\n', 'utf8');

    const msg = (callId: string, evidence: unknown): Message => ({
      id: `m-${callId}`,
      role: 'user',
      time: 0,
      parts: [{ type: 'tool_result', callId, name: 'shell', content: 'ok', evidence: evidence as never }],
    });

    const history: Message[] = [
      msg('c1', { run: { command: `cd "${cwd}" && npm test 2>&1 | tail -20`, cwd, outcome: 'passed', inputs: [] } }),
      msg('c2', { run: { command: `cd "${cwd}" && node - <<'JS'\nrequire('./graph');\nJS`, cwd, outcome: 'failed', inputs: [{ path: src, digest: 'old-digest' }] } }),
      msg('c3', { writes: [src] }),
      msg('c4', { run: { command: 'npm test', cwd, outcome: 'passed', inputs: [] } }),
    ];

    // Full ledger (staleOnly = false) still preserves historical entries for compaction records.
    expect(evidenceSummary(history, cwd, false)).toContain('passed: npm test');
    // Turn-boundary staleOnly mode stays silent because c4 passed after the c3 source edit!
    expect(evidenceSummary(history, cwd, true)).toBe('');

    // If another source write happens AFTER c4, staleOnly immediately reports c4 as STALE!
    const dirty = [...history, msg('c5', { writes: [src] })];
    const warn = evidenceSummary(dirty, cwd, true);
    expect(warn).toContain('STALE after source changes');
    expect(warn).toContain('call c4');
    expect(warn).not.toContain('call c2');
  });

  it('includes start-end line spans in warmLookAhead for multi-line definitions', async () => {
    const cwd = tempDir('favilla-v46-warm-');
    const py = [
      'class LeaseFencingArbiter:',
      '    def promote_expired_waiters(self, now_ms: int) -> list[str]:',
      ...Array.from({ length: 18 }, (_, i) => `        step_${i} = now_ms + ${i}`),
      '        return [str(step_0)]',
    ].join('\n') + '\n';
    fs.writeFileSync(path.join(cwd, 'arbiter.py'), py, 'utf8');
    const lead = (await warmLookAhead(cwd, 'fix promote_expired_waiters in LeaseFencingArbiter', new AbortController().signal))?.value ?? '';
    expect(lead).toMatch(/arbiter\.py:\d+-\d+/);
  });
});
