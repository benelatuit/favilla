import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { withCarriedImageNotes } from '../src/agent/session-compaction';
import { Checkpoints } from '../src/agent/checkpoints';
import { observeOutcome } from '../src/agent/evidence';
import { prunePays } from '../src/context/prune';
import { BlobStore } from '../src/store/blobs';
import { readManyTool } from '../src/tools/favilla-tools';
import { FileTracker } from '../src/tools/filestate';
import { editTool, patchTool, probeStreamingEditMiss } from '../src/tools/fs-tools';
import { collectShellWriteEffects, snapshotWorkspaceForShell } from '../src/tools/shell-writes';
import type { Message } from '../src/types';
import type { ToolContext } from '../src/tools/types';

describe('v54 full-surface runtime parity & fs-tools modularization', () => {
  it('extracts fs-patch.ts cleanly and keeps fs-tools.ts under 850 lines with compatible re-exports', () => {
    const fsToolsSrc = fs.readFileSync(path.resolve(__dirname, '../src/tools/fs-tools.ts'), 'utf8');
    const fsPatchSrc = fs.readFileSync(path.resolve(__dirname, '../src/tools/fs-patch.ts'), 'utf8');
    expect(fsToolsSrc.split(/\r?\n/).length).toBeLessThan(850);
    expect(fsPatchSrc.split(/\r?\n/).length).toBeGreaterThan(250);
    expect(typeof patchTool.execute).toBe('function');
    expect(typeof probeStreamingEditMiss).toBe('function');
  });

  it('keeps shell-writes isolated from file_tools checkpoints while preserving pre-shell basis when a file tool edits the same file later in the turn', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'favilla-v54-sh-'));
    try {
      const blobs = new BlobStore(path.join(dir, '.blobs'));
      const checkpoints = new Checkpoints(path.join(dir, '.cp'), blobs, true);
      await checkpoints.begin('t1');
      const files = new FileTracker();
      const apiAbs = path.join(dir, 'api.ts');
      fs.writeFileSync(apiAbs, 'export const v = 1;\n', 'utf8');
      const ctx = {
        cwd: dir,
        turn: 't1',
        sessionId: 's1',
        callId: 'c1',
        files,
        checkpoints,
      } as unknown as ToolContext;

      // 1. Shell-only generated file stays out of file_tools checkpoint entries
      const cmdGen = 'echo "export const x = 1;" > gen.ts';
      const snapGen = snapshotWorkspaceForShell(dir, dir, cmdGen, ctx);
      const genAbs = path.join(dir, 'gen.ts');
      fs.writeFileSync(genAbs, 'export const x = 1;\n', 'utf8');
      const fxGen = await collectShellWriteEffects(snapGen, ctx);
      expect(checkpoints.files('t1')).toEqual([]);
      expect(files.hasTouched(genAbs)).toBe(true);
      expect(fxGen.writtenDisplay).toEqual(['gen.ts']);

      // 2. Shell mutating api.ts stages pre-shell basis so subsequent editTool preserves v = 1
      const cmdApi = 'echo "export const v = 2;" > api.ts';
      const snapApi = snapshotWorkspaceForShell(dir, dir, cmdApi, ctx);
      fs.writeFileSync(apiAbs, 'export const v = 2;\n', 'utf8');
      await collectShellWriteEffects(snapApi, ctx);
      expect(checkpoints.files('t1')).toEqual([]);

      const editRes = await editTool.execute(
        { path: 'api.ts', old: 'v = 2', new: 'v = 3' },
        { ...ctx, callId: 'c2' },
      );
      expect(editRes.isError).toBeFalsy();
      expect(checkpoints.files('t1').map((p) => path.resolve(p))).toEqual([path.resolve(apiAbs)]);
      const changes = await checkpoints.changesAsync('t1');
      const apiChange = changes.find((c) => path.resolve(c.path) === path.resolve(apiAbs));
      expect(apiChange?.before && typeof apiChange.before === 'object' && 'text' in apiChange.before ? apiChange.before.text : apiChange?.before).toBe('export const v = 1;\n');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('preserves space-delimited [img-NN] bullets across compactions, rescues over-line context cliffs, and marks background shell launches as unknown outcome', () => {
    const prevSummary: Message = {
      id: 'm-prev',
      role: 'user',
      origin: 'compaction',
      time: 1,
      parts: [
        {
          type: 'text',
          text: '<summary>Earlier UI pass.\n- [img-01] Header nav height 64px, accent #0F172A\n- [img-02]: Footer spacing 24px</summary>',
        },
      ],
    };
    const merged = withCarriedImageNotes('Second pass completed.', prevSummary);
    expect(merged).toContain('[img-01] Header nav height 64px');
    expect(merged).toContain('[img-02]: Footer spacing 24px');

    expect(
      prunePays({
        context: 24_100,
        saving: 5_000,
        compactAt: 23_552,
        requests: 6,
        cachedShare: 0.9,
        invalidated: 16_000,
        stepGrowth: 2_800,
      }),
    ).toBe(true);

    const bgOutcome = observeOutcome(
      'shell',
      { command: 'npm test', background: true },
      {
        content: 'Started background job job_1',
        display: {
          kind: 'terminal',
          background: 'job_1',
          command: 'npm test',
          cwd: '.',
          output: '',
          exitCode: null,
          durationMs: 0,
        },
      },
      '/repo',
      [],
    );
    expect(bgOutcome.failure).toBeUndefined();
    expect(bgOutcome.run?.outcome).toBe('unknown');

    const bgServer = observeOutcome(
      'shell',
      { command: 'node server.js', background: true },
      {
        content: 'Started background job job_2',
        display: {
          kind: 'terminal',
          background: 'job_2',
          command: 'node server.js',
          cwd: '.',
          output: '',
          exitCode: null,
          durationMs: 0,
        },
      },
      '/repo',
      [],
    );
    expect(bgServer.failure).toBeUndefined();
    expect(bgServer.run).toBeUndefined();
  });

  it('retains bare-path batch-default slices alongside explicit ranges while still coalescing explicit adjacent ranges and letting short-old missing-file loops reach RepeatWatch', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'favilla-v54-rm-'));
    try {
      fs.writeFileSync(path.join(dir, 'a.ts'), Array.from({ length: 12 }, (_, i) => `row-${i + 1}`).join('\n') + '\n');
      const ctx = {
        cwd: dir,
        sessionId: 's1',
        callId: 'c1',
        turn: 't1',
        signal: new AbortController().signal,
        files: new FileTracker(),
        outputChars: 20_000,
      } as unknown as ToolContext;

      const distinct = await readManyTool.execute({ paths: ['a.ts', 'a.ts:1-5'], offset: 2, limit: 2 }, ctx);
      expect(distinct.content.match(/^==> /gm)).toHaveLength(2);

      const coalesced = await readManyTool.execute({ paths: ['a.ts:1-4', 'a.ts:3-8'] }, ctx);
      expect(coalesced.display).toMatchObject({ kind: 'file', startLine: 1, lineCount: 8 });

      // Short 1-char placeholder on missing path defers to RepeatWatch / execute; real multi-line snippet early-stops.
      const shortDummy = `{"path":"missing.go","old_string":"x","new_string":"${'r'.repeat(160)}`;
      expect(probeStreamingEditMiss(shortDummy, dir)).toEqual({ ready: true, error: null });

      const realSnippet = `{"path":"missing.go","old_string":"func calcTotal(items []Item) int {\\n\\treturn 0\\n}","new_string":"${'r'.repeat(160)}`;
      const realProbe = probeStreamingEditMiss(realSnippet, dir);
      expect(realProbe.ready).toBe(true);
      expect(realProbe.error).toContain('File not found: missing.go');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
