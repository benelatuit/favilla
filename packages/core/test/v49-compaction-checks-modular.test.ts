import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { isCheckCommand } from '../src/agent/turn-checks';
import { evidenceSummary } from '../src/agent/evidence';
import { latestVerification } from '../src/agent/session-compaction';
import { extractCarriedSummaryAnchors } from '../src/agent/sidecar-facts';
import { workRecord } from '../src/context/record';
import { PointUndoError } from '../src/agent/session';
import { collectSessionStepsSoFar, formatJobEndWakeReport, takeSessionBackgroundReports } from '../src/agent/session-jobs';
import { countRepeatedToolCalls, extractToolFiles } from '../src/agent/session-postcheck';
import { editQueuedText, listQueuedInputs, promoteSteerQueued, withdrawQueuedInput, type PendingInputItem } from '../src/agent/session-queue';
import type { Message } from '../src/types';

describe('v49 --dir/-F verification recognition, multi-compaction anchor hygiene & stage-2 session modularization', () => {
  it('recognizes pnpm --dir and -F commands in isCheckCommand, latestVerification, evidenceSummary, and workRecord', () => {
    const dirCmd = 'pnpm --dir "C:/Projects/demo-app" typecheck && pnpm --dir "C:/Projects/demo-app" --filter @favilla/core exec vitest run test/v48.test.ts';
    const shortFlagCmd = 'pnpm -F @favilla/web test';
    const nonCheckDirCmd = 'pnpm --dir "C:/Projects/demo-app" start';

    expect(isCheckCommand(dirCmd)).toBe(true);
    expect(isCheckCommand(shortFlagCmd)).toBe(true);
    expect(isCheckCommand(nonCheckDirCmd)).toBe(false);

    const history: Message[] = [
      {
        id: 'a1',
        role: 'assistant',
        time: 1,
        parts: [
          { type: 'tool_call', id: 'c_edit', name: 'edit', input: { path: 'src/app.ts' } },
          { type: 'tool_call', id: 'c_old', name: 'shell', input: { command: 'node scratch/old-v42.mjs' } },
          { type: 'tool_call', id: 'c_dir', name: 'shell', input: { command: dirCmd } },
        ],
      },
      {
        id: 'u1',
        role: 'user',
        origin: 'tool',
        time: 2,
        parts: [
          {
            type: 'tool_result',
            callId: 'c_edit',
            name: 'edit',
            content: 'Updated src/app.ts',
            evidence: { writes: ['C:/repo/src/app.ts'] },
          },
          {
            type: 'tool_result',
            callId: 'c_old',
            name: 'shell',
            content: 'ok\n[exit 0 · 0.2 s]',
            display: { kind: 'terminal', command: 'node scratch/old-v42.mjs', output: 'ok', exitCode: 0 } as any,
            evidence: { run: { command: 'node scratch/old-v42.mjs', cwd: 'C:/repo', outcome: 'passed', inputs: [] } },
          },
          {
            type: 'tool_result',
            callId: 'c_dir',
            name: 'shell',
            content: 'Tests 42 passed (42)\n[exit 0 · 2.1 s]',
            display: { kind: 'terminal', command: dirCmd, output: 'Tests 42 passed (42)', exitCode: 0 } as any,
            evidence: { run: { command: dirCmd, cwd: 'C:/repo', outcome: 'passed', inputs: [] } },
          },
        ],
      },
    ];

    const lv = latestVerification(history);
    expect(lv).toContain('pnpm --dir "C:/Projects/demo-app" typecheck');
    expect(lv).toContain('passed');
    expect(lv).not.toContain('unverified code edits since that run');

    // evidenceSummary collapses older failing js-test runs when `pnpm --dir "..." --filter @pkg test` passes later
    const evHistory: Message[] = [
      {
        id: 'a_f',
        role: 'assistant',
        time: 10,
        parts: [
          { type: 'tool_call', id: 't_fail', name: 'shell', input: { command: 'pnpm --dir "C:/repo" --filter @favilla/core test' } },
          { type: 'tool_call', id: 't_pass', name: 'shell', input: { command: 'pnpm --dir "C:/repo" --filter @favilla/core test' } },
        ],
      },
      {
        id: 'u_f',
        role: 'user',
        origin: 'tool',
        time: 11,
        parts: [
          {
            type: 'tool_result',
            callId: 't_fail',
            name: 'shell',
            content: 'FAIL',
            isError: true,
            evidence: { run: { command: 'pnpm --dir "C:/repo" --filter @favilla/core test', cwd: 'C:/repo', outcome: 'failed', inputs: [] } },
          },
          {
            type: 'tool_result',
            callId: 't_pass',
            name: 'shell',
            content: 'PASS',
            evidence: { run: { command: 'pnpm --dir "C:/repo" --filter @favilla/core test', cwd: 'C:/repo', outcome: 'passed', inputs: [] } },
          },
        ],
      },
    ];
    const evSummary = evidenceSummary(evHistory, 'C:/repo');
    expect(evSummary).not.toContain('failed:');
    expect(evSummary).toContain('passed:');

    // workRecord treats `pnpm --dir "..." typecheck` as repeatable verification rather than a pinned multi-line runtime probe
    const rec = workRecord(history);
    expect(rec).toContain('src/app.ts');
  });

  it('excludes superseded progress/criteria lines from Carried anchors while rescuing durable constraints', () => {
    const oldSummary = [
      '- **DO NOT** use `@keyframes breathe` anywhere in `packages/web/src/styles/base.css`',
      '- Local API server binds ONLY to `http://127.0.0.1:43127/v1`',
      '- Active Criteria (`0/5` met, `1` active, version bumped to `1.2.60`)**:',
      '- Criteria Status (`3/5` MET, `4` active):',
      '- Fix `390×844` mobile `TitleBar` overlap (`Phone check: working on it`)',
      '- `[x]` 1. Completed earlier step in `packages/core/src/net/http.ts:154`',
    ].join('\n');

    const newSummary = [
      '## State',
      'Version bumped to `1.2.61`. Criteria `5/5` met.',
    ].join('\n');

    const carried = extractCarriedSummaryAnchors(oldSummary, newSummary);
    expect(carried.some((l) => l.includes('127.0.0.1:43127'))).toBe(true);
    expect(carried.some((l) => l.includes('@keyframes breathe'))).toBe(true);
    expect(carried.some((l) => l.includes('Active Criteria'))).toBe(false);
    expect(carried.some((l) => l.includes('Criteria Status'))).toBe(false);
    expect(carried.some((l) => l.includes('working on it'))).toBe(false);
    expect(carried.some((l) => l.includes('[x]'))).toBe(false);
  });

  it('keeps session.ts under 3500 lines and preserves extracted session-jobs, session-postcheck, session-queue, and session-undo contracts', () => {
    const agentDir = path.resolve(__dirname, '../src/agent');
    const sessionLines = fs.readFileSync(path.join(agentDir, 'session.ts'), 'utf8').split(/\r?\n/).length;
    expect(sessionLines).toBeLessThan(3350);
    for (const mod of ['session-guard.ts', 'session-subagents.ts', 'session-jobs.ts', 'session-postcheck.ts', 'session-queue.ts', 'session-undo.ts']) {
      expect(fs.existsSync(path.join(agentDir, mod))).toBe(true);
    }

    const err = new PointUndoError(409, 'busy');
    expect(err.status).toBe(409);

    const pending: PendingInputItem[] = [
      { id: 'q1', text: 'first', images: [], at: 1 },
      { id: 'q2', text: 'second', images: [], at: 2 },
    ];
    expect(listQueuedInputs(pending).map((x) => x.id)).toEqual(['q1', 'q2']);
    expect(editQueuedText(pending, 'q2', 'second-edited', () => {})).toBe(true);
    let interrupted = false;
    expect(promoteSteerQueued({}, pending, 'q2', () => {}, () => { interrupted = true; })).toBe(true);
    expect(interrupted).toBe(true);
    expect(pending[0].text).toBe('second-edited');
    expect(withdrawQueuedInput(pending, 'q1', () => {})?.text).toBe('first');

    const steps = collectSessionStepsSoFar([
      { id: 'm1', role: 'assistant', time: 100, parts: [{ type: 'tool_call', id: 'c1', name: 'read', input: { paths: ['a.ts'] } }] },
      { id: 'm2', role: 'user', origin: 'tool', time: 120, parts: [{ type: 'tool_result', callId: 'c1', name: 'read', content: 'ok' }] },
    ]);
    expect(steps).toEqual([{ id: 'c1', name: 'read', input: { paths: ['a.ts'] }, started: 100, ended: 120, failed: false }]);

    const done = [{ callId: 't1', description: 'lint', text: 'clean', stopped: false, wakes: true, tool: 'check' }];
    expect(takeSessionBackgroundReports(done, ['bench'])).toContain('Still running in the background: "bench".');
    expect(done.length).toBe(0);

    expect(formatJobEndWakeReport({
      id: 'job_9',
      command: 'npm test',
      started: Date.now() - 2000,
      exitCode: 0,
      buffer: 'line1\nPASS\n',
      droppedOutput: false,
      logBytes: 11,
      logPath: path.join(os.tmpdir(), 'job_9.log'),
    } as any)).toContain('ended with exit code 0');

    expect(countRepeatedToolCalls(['a', 'b', 'b', 'b'])).toBe(3);
    expect(extractToolFiles('C:/repo', { paths: ['src/x.ts:10-20'] }).length).toBe(1);
  });
});
