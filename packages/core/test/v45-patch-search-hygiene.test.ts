import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { evidenceSummary, observeOutcome, restoreReads } from '../src/agent/evidence';
import { shapeIncomingResult } from '../src/agent/session-prune';
import { FileTracker, fileDigest } from '../src/tools/filestate';
import { searchTool } from '../src/tools/favilla-tools';
import { patchTool } from '../src/tools/fs-tools';
import { applyChunksDetailed, parsePatch } from '../src/tools/patch';
import type { Message, ToolResultPart } from '../src/types';
import type { ToolContext } from '../src/tools/types';

describe('v45 (1.2.57): patch unified-diff lenience & line confirmation, search anti-flood & qualified fallback, and context hygiene', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  function makeDir(prefix = 'favilla-v45-'): string {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    dirs.push(d);
    return d;
  }

  function makeCtx(cwd: string, files = new FileTracker()): ToolContext {
    return {
      cwd,
      sessionId: 's-v45',
      turn: 't-v45',
      outputChars: 20_000,
      config: {},
      signal: new AbortController().signal,
      files,
      checkpoints: { capture() {} },
      progress: () => {},
    } as unknown as ToolContext;
  }

  it('parses unified-diff @@ -a,b +c,d @@ headers, raw git diff sections, hintLine disambiguation, and returns numbered landing regions', async () => {
    const cwd = makeDir();
    const srcLines = [
      'export function alpha() {',
      '  return 1;',
      '}',
      ...Array.from({ length: 70 }, (_, i) => `const pad_${i} = ${i};`),
      'export function beta() {',
      '  return 1;',
      '}',
      '',
    ];
    const target = path.join(cwd, 'src/math.ts');
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, srcLines.join('\n'), 'utf8');
    const tracker = new FileTracker();
    tracker.recordRead(target);

    // Unified-diff header with -75,3 +75,4 disambiguates duplicate `return 1;` far from line 2, and git diff headers normalize cleanly.
    const unifiedPatch = [
      'diff --git a/src/math.ts b/src/math.ts',
      'index 1111111..2222222 100644',
      '--- a/src/math.ts',
      '+++ b/src/math.ts',
      '@@ -75,3 +75,4 @@ export function beta() {',
      '-  return 1;',
      '+  const k = 41;',
      '+  return k + 1;',
      ' }',
      '--- /dev/null',
      '+++ b/src/extra.ts',
      '@@ -0,0 +1,2 @@',
      '+export const EXTRA = true;',
      '+export const VERSION = 45;',
    ].join('\n');

    const parsed = parsePatch(unifiedPatch);
    expect(parsed.map((p) => p.type)).toEqual(['update', 'add']);
    const detailed = applyChunksDetailed(
      srcLines.join('\n'),
      parsed[0].type === 'update' ? parsed[0].chunks : [],
      'src/math.ts',
    );
    expect(detailed.ranges).toEqual([{ start: 75, end: 77 }]);

    const out = await patchTool.execute({ patch: unifiedPatch }, makeCtx(cwd, tracker));
    expect(out.isError).toBeFalsy();
    expect(out.content).toContain('M src/math.ts (lines 75-76)');
    expect(out.content).toContain('A src/extra.ts (2 lines)');
    expect(out.content).toContain('The edited region now reads:');
    expect(out.content).toMatch(/75\t\s+const k = 41;/);
    expect(fs.readFileSync(path.join(cwd, 'src/extra.ts'), 'utf8')).toBe('export const EXTRA = true;\nexport const VERSION = 45;\n');
  });

  it('caps per-file flood in multi-file grouped search and falls back to symbol definitions on Class.method pattern misses', async () => {
    const cwd = makeDir();
    // 1 noisy fixture file with 60 hits + 3 real source modules with 2 hits each; limit=20 must show all 3 source modules first.
    fs.mkdirSync(path.join(cwd, 'fixtures'), { recursive: true });
    fs.mkdirSync(path.join(cwd, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(cwd, 'fixtures/dump.ts'),
      Array.from({ length: 60 }, (_, i) => `export const TOKEN_GUARD_${i} = "TOKEN_GUARD";`).join('\n') + '\n',
    );
    for (const name of ['auth', 'gateway', 'quota']) {
      fs.writeFileSync(
        path.join(cwd, `src/${name}.ts`),
        `export class ${name[0].toUpperCase()}${name.slice(1)}Breaker {\n  evaluateWindow(limit: number): boolean {\n    const tag = "TOKEN_GUARD";\n    return limit > 0 && tag.length > 0;\n  }\n}\n`,
      );
    }

    const ctx = makeCtx(cwd);
    const flood = await searchTool.execute({ pattern: 'TOKEN_GUARD', limit: 15 }, ctx);
    expect(flood.isError).toBeFalsy();
    expect(flood.content).toContain('src/auth.ts');
    expect(flood.content).toContain('src/gateway.ts');
    expect(flood.content).toContain('src/quota.ts');

    // Qualified `QuotaBreaker.evaluateWindow` is not on one literal line, so ripgrep misses and searchTool falls back to ranked symbol definitions.
    const qual = await searchTool.execute({ pattern: 'QuotaBreaker.evaluateWindow' }, ctx);
    expect(qual.isError).toBeFalsy();
    expect(qual.content).toContain('Ranked symbol definitions for "QuotaBreaker.evaluateWindow"');
    expect(qual.content).toContain('src/quota.ts');
    expect(qual.content).toContain('evaluateWindow');
  });

  it('suppresses deleted scratch/worktree stale-read ghosts, ignores scratch writes in evidenceSummary staleness, and folds recent superset re-reads', () => {
    const cwd = makeDir('favilla-v45-proj-');
    const scratchRoot = path.join(cwd, '.favilla/projects/p1/scratch/wt-v42-opus');
    fs.mkdirSync(scratchRoot, { recursive: true });
    const tempScratchFile = path.join(scratchRoot, 'temp.ts');
    fs.writeFileSync(tempScratchFile, 'export const t = 1;\n');
    const realFile = path.join(cwd, 'src.ts');
    fs.writeFileSync(realFile, 'export const real = 1;\n');

    const tempDigest = fileDigest(tempScratchFile)!;
    const realDigest = fileDigest(realFile)!;
    fs.rmSync(scratchRoot, { recursive: true, force: true });
    fs.writeFileSync(realFile, 'export const real = 2;\n');

    const msgs: Message[] = [
      {
        id: 'm1',
        role: 'user',
        origin: 'tool',
        time: 1,
        parts: [
          {
            type: 'tool_result',
            callId: 'c1',
            name: 'read',
            content: '1\texport const t = 1;\n',
            evidence: {
              reads: [
                { path: tempScratchFile, digest: tempDigest, ranges: [[1, 1]], total: 1 },
                { path: realFile, digest: realDigest, ranges: [[1, 1]], total: 1 },
              ],
            },
          },
        ],
      },
      {
        id: 'm2',
        role: 'user',
        origin: 'compaction',
        time: 2,
        parts: [{ type: 'text', text: '<summary>Working on src.ts</summary>' }],
      },
    ];

    const stale = restoreReads(new FileTracker(), msgs, { activeStart: 1, cwd });
    expect(stale).toEqual([realFile]);

    // Check run followed ONLY by a scratch file write + inline python probe does NOT mark npm test as STALE.
    const trackedFile = path.join(cwd, 'keep.ts');
    fs.writeFileSync(trackedFile, 'export const keep = 1;\n');
    const keepDigest = fileDigest(trackedFile)!;
    const checkEv = observeOutcome(
      'shell',
      { command: 'npm test' },
      { content: 'ok', display: { kind: 'terminal', command: 'npm test', cwd, output: 'ok', exitCode: 0, durationMs: 10 } },
      cwd,
      [{ path: trackedFile, digest: keepDigest }],
    );
    const probeEv = observeOutcome(
      'shell',
      { command: "python - <<'PY'\nprint(1)\nPY" },
      { content: '1', display: { kind: 'terminal', command: "python - <<'PY'\nprint(1)\nPY", cwd, output: '1', exitCode: 0, durationMs: 5 } },
      cwd,
      [],
    );
    const evMsgs: Message[] = [
      { id: 'e1', role: 'user', origin: 'tool', time: 1, parts: [{ type: 'tool_result', callId: 't_test', name: 'shell', content: 'ok', evidence: checkEv }] },
      { id: 'e2', role: 'user', origin: 'tool', time: 2, parts: [{ type: 'tool_result', callId: 't_probe', name: 'shell', content: '1', evidence: probeEv }] },
      {
        id: 'e3',
        role: 'user',
        origin: 'tool',
        time: 3,
        parts: [{ type: 'tool_result', callId: 't_scr', name: 'write', content: 'wrote scratch', evidence: { writes: [path.join(cwd, '.favilla/projects/p1/scratch/note.mjs')] } }],
      },
    ];
    expect(evidenceSummary(evMsgs, cwd, true)).toBe('');
    expect(evidenceSummary(evMsgs, cwd, false)).toContain('tracked inputs unchanged');

    // Superset recent read deduplication: reading lines 10-40 right after lines 1-60 of unchanged file folds cleanly.
    const bigLines = Array.from({ length: 60 }, (_, i) => `${i + 1}\tconst line_${i + 1} = "${'x'.repeat(24)}";`);
    const supHistory: Message[] = [
      {
        id: 'h1',
        role: 'user',
        origin: 'tool',
        time: 1,
        parts: [
          {
            type: 'tool_result',
            callId: 'r_full',
            name: 'read',
            content: bigLines.join('\n'),
            evidence: { reads: [{ path: trackedFile, digest: keepDigest, ranges: [[1, 60]], total: 60 }] },
          },
        ],
      },
    ];
    const subPart: ToolResultPart = {
      type: 'tool_result',
      callId: 'r_sub',
      name: 'read',
      content: bigLines.slice(9, 40).join('\n'),
      evidence: { reads: [{ path: trackedFile, digest: keepDigest, ranges: [[10, 40]], total: 60 }] },
    };
    const stored: string[] = [];
    shapeIncomingResult(subPart, supHistory, 0, { put: (s) => (stored.push(String(s)), 'blob-sub') });
    expect(subPart.pruned).toBe(true);
    expect(subPart.content).toContain('Lines 10-40 already shown unchanged in recent read (1-60, call_id=r_full)');
    expect(stored).toHaveLength(1);
  });
});
