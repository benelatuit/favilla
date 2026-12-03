import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { translate } from '../src/lib/i18n';
import { failTail, faultLabel, rowLabel, runLine, termFault, termRows, type TermCommand, type TermRow } from '../src/lib/term-steps';
import type { Ledger } from '../src/lib/timeline';
import type { ToolDisplay } from '../src/lib/types';

// A run of several commands said only "exit 1" on its step line, wherever it went wrong (2026-11-19). The shell now
// says how each command went (core tools/shell-steps.ts): the step line names the command the run went wrong at, the
// step opened shows each command with how it went, and the last lines of the one that failed under it.
vi.mock('../src/lib/i18n', async (original) => {
  const i18n = await original<typeof import('../src/lib/i18n')>();
  return { ...i18n, useT: () => (key: string) => i18n.translate('zh-CN', key) };
});

type Terminal = Extract<ToolDisplay, { kind: 'terminal' }>;
type Step = NonNullable<Terminal['steps']>[number];
const zh = (key: string) => translate('zh-CN', key);

/** A run as the shell tool gives it to the page: the steps placed on the command as written, in order. */
function run(parts: string[], join: string, states: Omit<Step, 'n' | 'from' | 'to'>[], output = ''): Terminal {
  const command = parts.join(join);
  let at = 0;
  const steps = parts.map((p, i) => {
    const from = command.indexOf(p, at);
    at = from + p.length;
    return { n: i + 1, from, to: at, ...states[i] };
  });
  return { kind: 'terminal', command, steps, output, exitCode: 1, durationMs: 2140, cwd: '.' };
}
const commands = (rows: TermRow[] | undefined) => (rows ?? []).filter((r): r is TermCommand => r.kind === 'command');

describe('a run of several commands', () => {
  it('names the one it went wrong at, four on their lines and the last failing', () => {
    const tail = ' FAIL  tests/dates.test.ts > parseDate\n RangeError: Out of range: 2000-02-29\n\n      Tests  1 failed | 12 passed (13)';
    const d = run(['pnpm install', 'pnpm build', 'pnpm lint', 'pnpm test'], '\n', [{ state: 'ok', exitCode: 0 }, { state: 'ok', exitCode: 0 }, { state: 'ok', exitCode: 0 }, { state: 'failed', exitCode: 1, tail }]);
    const rows = termRows(d);
    expect(commands(rows).map((r) => [r.n, r.text, r.state, r.joiner])).toEqual([
      [1, 'pnpm install', 'ok', undefined],
      [2, 'pnpm build', 'ok', undefined],
      [3, 'pnpm lint', 'ok', undefined],
      [4, 'pnpm test', 'failed', undefined],
    ]);
    const fault = termFault(rows)!;
    expect(fault.n).toBe(4);
    expect(faultLabel(fault, zh)).toBe('第 4 条失败 · exit 1');
    expect(commands(rows).map((r) => rowLabel(r, zh))).toEqual(['', '', '', '失败 · exit 1']);
    // Folded, the step keeps the last lines of the command that failed.
    expect(failTail(d, rows)).toEqual([' FAIL  tests/dates.test.ts > parseDate', ' RangeError: Out of range: 2000-02-29', '      Tests  1 failed | 12 passed (13)']);
  });

  it('starts the last lines of a command at the first that holds something', () => {
    const d = run(['pnpm build', 'pnpm test'], '\n', [{ state: 'ok', exitCode: 0 }, { state: 'failed', exitCode: 1, tail: '\n  \n> ledger-api@1.3.0 test\n> vitest run\n\n FAIL  dates' }]);
    expect(commands(termRows(d))[1].tail).toBe('> ledger-api@1.3.0 test\n> vitest run\n\n FAIL  dates');
    // Nothing but empty lines is no tail at all.
    expect(commands(termRows(run(['make', 'make test'], '; ', [{ state: 'ok', exitCode: 0 }, { state: 'failed', exitCode: 2, tail: '\n\n' }])))[1].tail).toBeUndefined();
  });

  it('marks what an && chain never ran after the command that failed in the middle', () => {
    const d = run(['cd web', 'pnpm install', 'pnpm build', 'pnpm test'], ' && ', [
      { state: 'ok', exitCode: 0 },
      { state: 'ok', exitCode: 0 },
      { state: 'failed', exitCode: 2, tail: "src/app.ts(4,7): error TS2322: Type 'string' is not assignable to type 'number'." },
      { state: 'not-run' },
    ]);
    const rows = termRows(d);
    expect(commands(rows).map((r) => [r.text, r.joiner, r.state])).toEqual([
      ['cd web', '&&', 'ok'],
      ['pnpm install', '&&', 'ok'],
      ['pnpm build', '&&', 'failed'],
      ['pnpm test', undefined, 'not-run'],
    ]);
    expect(faultLabel(termFault(rows)!, zh)).toBe('第 3 条失败 · exit 2');
    expect(commands(rows).map((r) => rowLabel(r, zh))).toEqual(['', '', '失败 · exit 2', '未运行']);
  });

  it('says only where the shell ended when it ended inside a command, by set -e or exit, and not that the command failed', () => {
    const d = run(['set -e', 'node scripts/migrate.mjs', 'node scripts/seed.mjs'], '\n', [{ state: 'ok', exitCode: 0 }, { state: 'stopped', exitCode: 1, tail: 'Error: relation "users" already exists' }, { state: 'not-run' }]);
    const rows = termRows(d);
    expect(commands(rows).map((r) => r.state)).toEqual(['ok', 'ended', 'not-run']);
    expect(faultLabel(termFault(rows)!, zh)).toBe('在第 2 条结束 · exit 1');
    expect(rowLabel(commands(rows)[1], zh)).toBe('在此结束 · exit 1');
    expect(failTail(d, rows)).toEqual(['Error: relation "users" already exists']);
    // Stopped from outside, with no code: where it was, and nothing more.
    const cut = termRows(run(['pnpm build', 'pnpm test'], '; ', [{ state: 'ok', exitCode: 0 }, { state: 'stopped' }]));
    expect(termFault(cut)).toBeUndefined();
    expect(rowLabel(commands(cut)[1], zh)).toBe('在此结束');
    // Ended on purpose with 0: no failure to name.
    expect(termFault(termRows(run(['echo ready', 'exit 0', 'echo never'], '; ', [{ state: 'ok', exitCode: 0 }, { state: 'stopped', exitCode: 0 }, { state: 'not-run' }])))).toBeUndefined();
  });

  it('takes a search that found nothing for an answer, and names a failure the run went on past', () => {
    const rows = termRows(run(['grep -n TODO src/ledger.ts', 'false', 'echo checked'], '; ', [{ state: 'failed', exitCode: 1 }, { state: 'failed', exitCode: 1 }, { state: 'ok', exitCode: 0 }]));
    expect(commands(rows).map((r) => [r.state, rowLabel(r, zh)])).toEqual([
      ['answered', 'exit 1'],
      ['failed', '失败 · exit 1'],
      ['ok', ''],
    ]);
    expect(termFault(rows)?.n).toBe(2);
  });

  it('keeps the comments between the commands, the text as written, and a line ending of Windows out', () => {
    const command = '# build first\r\npnpm build\r\n\r\n# then the tests\r\npnpm test # all of them';
    const at = (part: string) => command.indexOf(part);
    const rows = termRows({ command, steps: [{ n: 1, from: at('pnpm build'), to: at('pnpm build') + 10, state: 'ok', exitCode: 0 }, { n: 2, from: at('pnpm test'), to: at('pnpm test') + 9, state: 'ok', exitCode: 0 }] });
    expect(rows?.map((r) => `${r.kind}: ${r.text}`)).toEqual(['note: # build first', 'command: pnpm build', 'note: # then the tests', 'command: pnpm test', 'note: # all of them']);
  });

  it('shows the command whole when the places do not fit it, and when it was one command', () => {
    const steps: Step[] = [{ n: 1, from: 0, to: 4, state: 'ok', exitCode: 0 }, { n: 2, from: 2, to: 9, state: 'failed', exitCode: 1 }];
    expect(termRows({ command: 'make; make test', steps })).toBeUndefined();
    expect(termRows({ command: 'make', steps: [{ n: 1, from: 0, to: 4, state: 'ok', exitCode: 0 }, { n: 2, from: 5, to: 40, state: 'ok', exitCode: 0 }] })).toBeUndefined();
    expect(termRows({ command: 'pnpm test -- dates', steps: undefined })).toBeUndefined();
    // One command that failed keeps the end of its output, folded.
    expect(failTail({ output: '\x1b[31m FAIL\x1b[0m  dates\n\n Tests  1 failed\n Duration  1.02s\n' }, undefined)).toEqual([' FAIL  dates', ' Tests  1 failed', ' Duration  1.02s']);
    // Several whose lines were not their own (two ran at once): nothing is said for them.
    const mixed = run(['pnpm build', 'pnpm test'], ' && ', [{ state: 'ok', exitCode: 0 }, { state: 'failed', exitCode: 1 }], 'lines of both');
    expect(failTail(mixed, termRows(mixed))).toEqual([]);
  });
});

describe('a run in the list of checks', () => {
  it('is one line with every command and what joins them, a line break as ;', () => {
    expect(runLine(termRows(run(['pnpm install', 'pnpm build', 'pnpm lint', 'pnpm test'], '\n', [{ state: 'ok' }, { state: 'ok' }, { state: 'ok' }, { state: 'failed', exitCode: 1 }]))!)).toBe('pnpm install; pnpm build; pnpm lint; pnpm test');
    expect(runLine(termRows(run(['cd web', 'pnpm build', 'pnpm test'], ' && ', [{ state: 'ok' }, { state: 'failed', exitCode: 2 }, { state: 'not-run' }]))!)).toBe('cd web && pnpm build && pnpm test');
    expect(runLine(termRows({ command: 'node server.js &\ncurl -s localhost:8080/health', steps: [{ n: 1, from: 0, to: 14, state: 'ok', exitCode: 0 }, { n: 2, from: 17, to: 46, state: 'ok', exitCode: 0 }] })!)).toBe('node server.js & curl -s localhost:8080/health');
  });

  it('names the command a check failed at, and keeps the cd its numbers count', async () => {
    const { TurnFacts } = await import('../src/components/timeline/TurnLedger');
    const chain = run(['cd web', 'pnpm build', 'pnpm test'], ' && ', [{ state: 'ok', exitCode: 0 }, { state: 'failed', exitCode: 2, tail: 'error TS2322' }, { state: 'not-run' }]);
    const l: Ledger = {
      ms: 9000, modelMs: 4000, requests: 3, files: [],
      runs: [
        { command: chain.command, state: 'failed', exit: 2, ms: 3000, steps: chain.steps },
        { command: 'pnpm test -- dates', state: 'failed', exit: 1, ms: 2000 },
      ],
    };
    const html = renderToStaticMarkup(createElement(TurnFacts, { l, answer: 'The build of web stops.' }));
    expect([...html.matchAll(/class="mono turn-command">([^<]+)</g)].map((m) => m[1].replace(/&amp;/g, '&'))).toEqual(['cd web && pnpm build && pnpm test', 'pnpm test -- dates']);
    expect([...html.matchAll(/class="num turn-quiet">([^<]+)</g)].map((m) => m[1])).toEqual(['第 2 条失败 · exit 2 · 3s', 'exit 1 · 2s']);
  });
});

describe('the step opened', () => {
  it('draws each command with its mark and number, the code beside the one that failed and its last lines under it', async () => {
    const { CommandSteps, FailTail } = await import('../src/components/tools/ShellTool');
    const d = run(['cd web', 'pnpm build', 'pnpm test'], ' && ', [{ state: 'ok', exitCode: 0 }, { state: 'failed', exitCode: 2, tail: 'error TS2322: Type string is not number' }, { state: 'not-run' }]);
    const rows = termRows(d)!;
    const html = renderToStaticMarkup(createElement(CommandSteps, { rows, fault: termFault(rows) }));
    expect([...html.matchAll(/class="term-step ([^"]+)"/g)].map((m) => m[1])).toEqual(['is-ok', 'is-failed is-fault', 'is-not-run']);
    expect([...html.matchAll(/class="term-step-n num">(\d+)</g)].map((m) => m[1])).toEqual(['1', '2', '3']);
    expect([...html.matchAll(/class="term-step-state">([^<]+)</g)].map((m) => m[1])).toEqual(['失败 · exit 2', '未运行']);
    expect(html.match(/class="term-step-tail"/g)).toHaveLength(1);
    expect(html).toContain('error TS2322: Type string is not number');
    expect([...html.matchAll(/class="term-step-joiner">([^<]+)</g)].map((m) => m[1].replace(/&amp;/g, '&'))).toEqual([' &&', ' &&']);
    const semi = termRows(run(['grep -rn FIXME src', 'pnpm test -- leap'], '; ', [{ state: 'failed', exitCode: 1 }, { state: 'ok', exitCode: 0 }]))!;
    expect(renderToStaticMarkup(createElement(CommandSteps, { rows: semi, fault: termFault(semi) }))).toContain('<span class="term-step-joiner">;</span>');
    expect(renderToStaticMarkup(createElement(FailTail, { d }))).toBe('<pre class="step-tail is-failure">error TS2322: Type string is not number</pre>');
  });
});
