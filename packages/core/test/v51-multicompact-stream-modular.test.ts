import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { PREFETCH_LEADS_HEADER, prefetchedHasUiLead } from '../src/agent/draft-warmup';
import { evidenceSummary, observeOutcome, restoreReads } from '../src/agent/evidence';
import { latestVerification } from '../src/agent/session-compaction';
import { streamModelCall } from '../src/agent/session-stream';
import { workRecord } from '../src/context/record';
import { FileTracker, fileDigest } from '../src/tools/filestate';
import type { Message, ToolCallPart, ToolResultPart } from '../src/types';
import { displayPath } from '../src/util/paths';
import { compactShellCommand } from '../src/util/text';

describe('v51 multi-compaction hygiene, multiline check evidence, UI prefetch & stream modularity', () => {
  it('detects UI component leads after Repository architecture blocks and ignores i18n or empty inputs', () => {
    const withMap = [
      'Repository architecture:',
      '  src/ (4 files): index.ts, utils.ts',
      '',
      PREFETCH_LEADS_HEADER,
      'src/PricingCard.tsx:1-24  export function PricingCard()',
      '  1: export function PricingCard() {}',
    ].join('\n');
    expect(prefetchedHasUiLead(withMap)).toBe(true);
    expect(prefetchedHasUiLead(`${PREFETCH_LEADS_HEADER}\nsrc/i18n.tsx:4  export const t = {}`)).toBe(false);
    expect(prefetchedHasUiLead(`${PREFETCH_LEADS_HEADER}\nsrc/server.ts:9  export function serve()`)).toBe(false);
    expect(prefetchedHasUiLead('')).toBe(false);
    expect(prefetchedHasUiLead(null)).toBe(false);
  });

  it('folds multiline heredoc bodies without losing trailing test commands across observeOutcome, latestVerification & evidenceSummary', () => {
    expect(compactShellCommand('')).toBe('');
    expect(compactShellCommand('# comment only\n   \n')).toBe('');
    expect(compactShellCommand("python - <<'PY'\nunclosed heredoc\nimport sys", 120)).toContain("python - <<'PY'; unclosed heredoc; import sys");

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'favilla-v51-ev-'));
    try {
      const srcFile = path.join(dir, 'app.ts');
      fs.writeFileSync(srcFile, 'export const v = 1;\n', 'utf8');
      const digestV1 = fileDigest(srcFile)!;

      const setupBody = Array.from({ length: 20 }, (_, i) => `step_${i} = "vitest_fixture_${i}"`).join('\n');
      const comboCmd = `python - <<'PY'\n${setupBody}\nPY\npnpm --dir "${dir.replace(/\\/g, '/')}" --filter @favilla/web test`;
      const compacted = compactShellCommand(comboCmd, 240);
      expect(compacted).toContain("python - <<'PY' … PY; pnpm --dir");
      expect(compacted).toContain('--filter @favilla/web test');

      const evCombo = observeOutcome(
        'shell',
        { command: comboCmd },
        {
          content: 'Tests 12 passed (12)',
          display: { kind: 'terminal', command: comboCmd, output: 'Tests 12 passed (12)', exitCode: 0, durationMs: 50, cwd: dir },
        },
        dir,
        [{ path: srcFile, digest: digestV1 }],
      );
      expect(evCombo?.run?.isCheck).toBe(true);
      expect(evCombo?.run?.runnerFamily).toBe('js-test');

      // Pure heredoc printing "vitest" must NOT false-positive as a check or js-test runner.
      const probeOnlyCmd = `python - <<'PY'\nprint("vitest")\nPY`;
      const evProbe = observeOutcome(
        'shell',
        { command: probeOnlyCmd },
        { content: 'vitest', display: { kind: 'terminal', command: probeOnlyCmd, output: 'vitest', exitCode: 0, durationMs: 10, cwd: dir } },
        dir,
        [{ path: srcFile, digest: digestV1 }],
      );
      expect(evProbe?.run?.isCheck).toBeUndefined();
      expect(evProbe?.run?.runnerFamily).toBeUndefined();

      // Even when display is stripped after compaction/pruning, latestVerification still recognizes evCombo via evidence.run.
      const history: Message[] = [
        {
          id: 'm1',
          role: 'assistant',
          time: 1,
          parts: [{ type: 'tool_call', id: 'c1', name: 'shell', input: { command: comboCmd.slice(0, 80) } } as ToolCallPart],
        },
        {
          id: 'm2',
          role: 'user',
          time: 2,
          parts: [{ type: 'tool_result', callId: 'c1', name: 'shell', content: 'ok', evidence: evCombo } as ToolResultPart],
        },
      ];
      const ver = latestVerification(history);
      expect(ver).toContain('--filter @favilla/web test: passed');
      expect(ver).toContain('no later code edits');

      // Mutate app.ts -> staleOnly summary reports the stale check, then suppresses it after a fresh check in the same family.
      fs.writeFileSync(srcFile, 'export const v = 2;\n', 'utf8');
      const digestV2 = fileDigest(srcFile)!;
      history.push(
        { id: 'm3', role: 'assistant', time: 3, parts: [{ type: 'tool_call', id: 'c2', name: 'edit', input: { path: srcFile } } as ToolCallPart] },
        { id: 'm4', role: 'user', time: 4, parts: [{ type: 'tool_result', callId: 'c2', name: 'edit', content: 'updated', evidence: { writes: [srcFile], writtenFiles: [{ path: srcFile, digest: digestV2 }] } } as ToolResultPart] },
      );
      expect(evidenceSummary(history, dir, true)).toContain('STALE after source changes');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('retires 2+-compaction non-bench stale reads, prioritizes active-window stale reads, and trims multi-compaction workRecord noise', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'favilla-v51-mc-'));
    // Place workspace outside os.tmpdir() only logically? Here cwd IS inside tmpdir, so test isEphemeralPath cwd-inside-tmp handling too!
    try {
      const oldNonBench = path.join(dir, 'ancient.ts');
      const benchFile = path.join(dir, 'bench.ts');
      const worktreeFile = path.join(dir, '.worktrees', 'wt1', 'ignored.ts');
      fs.mkdirSync(path.dirname(worktreeFile), { recursive: true });
      fs.writeFileSync(oldNonBench, 'v2', 'utf8');
      fs.writeFileSync(benchFile, 'v2', 'utf8');
      fs.writeFileSync(worktreeFile, 'v2', 'utf8');

      const activeFiles = Array.from({ length: 12 }, (_, i) => {
        const p = path.join(dir, `active-${i}.ts`);
        fs.writeFileSync(p, 'v2', 'utf8');
        return p;
      });

      const readMsg = (id: string, files: string[]): Message => ({
        id,
        role: 'user',
        time: 1,
        parts: files.map((p, idx) => ({
          type: 'tool_result',
          callId: `${id}-${idx}`,
          name: 'read',
          content: 'v1',
          evidence: { reads: [{ path: p, digest: 'stale-digest-v1', ranges: [[1, 1]], total: 1 }] },
        })) as ToolResultPart[],
      });
      const comp = (id: string, summaryText: string, benchPaths: string[] = []): Message => ({
        id,
        role: 'user',
        origin: 'compaction',
        time: 2,
        compacted: {
          before: 1000,
          after: 200,
          rounds: 2,
          bench: benchPaths.map((p) => ({ path: p, digest: 'stale-digest-v1', ranges: [[1, 1]] as [number, number][], total: 1 })),
        },
        parts: [{ type: 'text', text: `<summary>\n${summaryText}\n</summary>` }],
      });

      const messages: Message[] = [
        readMsg('epoch0', [oldNonBench, benchFile, worktreeFile]),
        comp('c1', 'Touched ancient.ts and bench.ts'),
        readMsg('epoch1', []),
        comp('c2', 'Still mentioning ancient.ts in historical summary prose', [benchFile]),
        readMsg('active', activeFiles),
      ];

      const tracker = new FileTracker();
      const stale = restoreReads(tracker, messages, { activeStart: 3, cwd: dir });
      expect(stale).not.toContain(oldNonBench);
      expect(stale).not.toContain(worktreeFile);
      expect(stale).toContain(benchFile);
      // All 12 active-window stale files must survive `.slice(-12)` ahead of pre-compaction stale entries.
      const last12 = stale.slice(-12);
      expect(last12).toEqual(activeFiles);

      // Verify workRecord drops deleted scratch files and compacts untouched pre-epoch call_id chains to 1 anchor.
      const scratchGone = 'C:/Users/me/.favilla/projects/p1/scratch/suite-run/log.txt';
      const oldSrc = path.join(dir, 'old-edited.ts');
      fs.writeFileSync(oldSrc, 'after', 'utf8');
      const recMsgs: Message[] = [
        {
          id: 'a0',
          role: 'assistant',
          time: 1,
          parts: [
            { type: 'tool_call', id: 'call_r1', name: 'read', input: { paths: [oldSrc, scratchGone] } },
            { type: 'tool_call', id: 'call_r2', name: 'read', input: { paths: [oldSrc] } },
            { type: 'tool_call', id: 'call_r3', name: 'read', input: { paths: [oldSrc] } },
            { type: 'tool_call', id: 'call_e1', name: 'edit', input: { path: oldSrc, old_string: 'a', new_string: 'b' } },
          ] as ToolCallPart[],
        },
        {
          id: 't0',
          role: 'user',
          time: 2,
          parts: [
            { type: 'tool_result', callId: 'call_r1', name: 'read', content: 'ok' },
            { type: 'tool_result', callId: 'call_r2', name: 'read', content: 'ok' },
            { type: 'tool_result', callId: 'call_r3', name: 'read', content: 'ok' },
            { type: 'tool_result', callId: 'call_e1', name: 'edit', content: 'ok' },
          ] as ToolResultPart[],
        },
        comp('mc1', 'epoch 1'),
        comp('mc2', 'epoch 2'),
      ];
      const rec = workRecord(recMsgs, { clean: (p) => displayPath(dir, p), exists: (p) => p !== scratchGone });
      expect(rec).not.toContain('suite-run/log.txt');
      expect(rec).toContain('old-edited.ts (1 edit, its text before the first: recall call_id call_r1)');
      expect(rec).not.toContain('call_r2');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps session.ts under 3100 lines and exports streamModelCall from session-stream.ts', () => {
    expect(typeof streamModelCall).toBe('function');
    const sessionFile = path.resolve(__dirname, '../src/agent/session.ts');
    const lineCount = fs.readFileSync(sessionFile, 'utf8').split(/\r?\n/).length;
    expect(lineCount).toBeLessThan(3100);
  });
});
