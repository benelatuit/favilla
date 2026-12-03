import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ReactNode } from 'react';
import type { ToolStep } from '../src/lib/fold-state';
import type { Item } from '../src/lib/timeline';
import type { ToolResultPart } from '../src/lib/types';
import { readStyles } from './styles';

// Every fold drawn open, as the reader opened it: a static render has no store of folds to read.
vi.mock('../src/lib/fold-state', async (actual) => {
  const real = await actual<typeof import('../src/lib/fold-state')>();
  return { ...real, useFoldOpen: () => [true, () => {}, () => {}] };
});
vi.mock('../src/lib/find', async (actual) => {
  const real = await actual<typeof import('../src/lib/find')>();
  return { ...real, useFind: <T,>(select: (f: ReturnType<typeof real.getFind>, r: null) => T) => select(real.getFind(), null) };
});
const quiet = () => {};
vi.stubGlobal('window', { matchMedia: () => ({ matches: false, addEventListener: quiet, removeEventListener: quiet }), addEventListener: quiet, removeEventListener: quiet, setTimeout, clearTimeout, innerHeight: 800 });

const { resolveToolView, presenterFor, stepWords } = await import('../src/components/tools/presenters');
const { toolKind } = await import('../src/components/tools/icons');
const { stepOutcome } = await import('../src/lib/steps');
const { liveShellTail, shortSummary, turnSummaryText } = await import('../src/lib/step-summary');
const { WorkFold } = await import('../src/components/timeline/WorkFold');
const { LookGroup } = await import('../src/components/timeline/LookGroup');
const { ProcessGroup } = await import('../src/components/timeline/ProcessGroup');

const t = (k: string) => k;
const html = (node: ReactNode) => renderToStaticMarkup(<>{node}</>);

/** A step's view, worked out as ToolEntry does, with nothing from the store. */
function view(name: string, input: Record<string, unknown>, result?: ToolResultPart, extra: { running?: { started: number; output: string; sub: string[] } } = {}) {
  const kind = toolKind(name);
  const title = typeof input.command === 'string' ? input.command : typeof input.path === 'string' ? input.path : name;
  const scope = { t, cwd: '/project', home: '/home/me', kind, title, input, result, forming: undefined };
  const outcome = stepOutcome({ id: 'c1', name, result, running: extra.running });
  return resolveToolView({ ...scope, getResults: () => new Map(), name, running: extra.running, outcome, waiting: false, stoppedBefore: false, job: null, what: stepWords(scope) });
}

const done = (name: string, content: string, display?: ToolResultPart['display'], isError?: boolean): ToolResultPart => ({ type: 'tool_result', callId: 'c1', name, content, display, ...(isError ? { isError } : {}) });

describe('a step read through its presenter', () => {
  it('names a file read by its name, its lines on the right, and no whole path again for a file the line names in full', () => {
    const v = view('read', { path: 'src/a.ts' }, done('read', 'x', { kind: 'file', path: 'src/a.ts', preview: 'x', startLine: 1, lineCount: 1, totalLines: 40 }));
    expect(v.verb).toBe('Read');
    expect(html(v.target)).toContain('data-path="/project/src/a.ts"');
    expect(html(v.meta)).toContain('1–1 / 40');
    expect(v.expandable).toBe(true);
    expect(v.paths).toEqual([]);
  });

  it('gives a file whose folders the line cut its whole path at the top of what it opens into', () => {
    const v = view('write', { path: 'packages/web/src/lib/deep/er/x.md' }, done('write', 'ok'));
    expect(html(v.target)).toContain('…/deep/er');
    expect(v.paths).toEqual(['/project/packages/web/src/lib/deep/er/x.md']);
  });

  it('counts an edit by the lines it added and took away, and opens into its diff', () => {
    const v = view('edit', { path: 'src/a.ts' }, done('edit', 'ok', { kind: 'diff', files: [{ path: 'src/a.ts', op: 'update', added: 3, removed: 1, patch: '@@ -1 +1 @@\n-a\n+b' }] }));
    expect(v.verb).toBe('Edit');
    expect(html(v.meta)).toMatch(/\+3.*−1/);
    expect(presenterFor({ kind: 'diff', files: [] })?.body).toBeTypeOf('function');
  });

  it('says what a command is for, then the command, and its exit and time; a failure keeps its last lines under the line', () => {
    const d = { kind: 'terminal' as const, command: 'pnpm test', output: 'one\ntwo\nFAIL three', exitCode: 1, durationMs: 82_000, cwd: '/project' };
    const v = view('shell', { command: 'pnpm test', description: 'Run the tests' }, done('shell', 'FAIL', d, true));
    const target = html(v.target);
    expect(target).toContain('class="step-target step-cmd"');
    expect(target).toContain('cmd-said');
    expect(target).toContain('Run the tests');
    expect(html(v.meta)).toMatch(/exit 1 · 1m 22s/);
    expect(html(v.meta)).toContain('is-fault');
    expect(v.copy).toBe('pnpm test');
    // The terminal shows its own failure: its last lines, and no first-words line of the generic kind.
    const trailer = html(v.trailer);
    expect(trailer).toContain('step-tail is-failure');
    expect(trailer).not.toContain('step-error');
    expect(presenterFor(d)?.ownsFailure).toBe(true);
  });

  it('counts the matches of a search and names where it looked', () => {
    const v = view('grep', { pattern: 'beacon', path: 'src' }, done('grep', 'src/a.ts:1:beacon', { kind: 'search', pattern: 'beacon', matches: 4, preview: 'src/a.ts:1:beacon' } as ToolResultPart['display']));
    expect(v.verb).toBe('Search');
    expect(html(v.target)).toContain('&quot;beacon&quot;');
    expect(html(v.meta)).toContain('>4<');
  });

  it('reads a sub-agent by its model, effort, steps, tokens and time', () => {
    const d = { kind: 'task', model: 'prov/fast-1', effort: 'high', steps: 7, tokens: 12_000, durationMs: 65_000 } as unknown as ToolResultPart['display'];
    const v = view('agent', { description: 'Look into it' }, done('agent', 'report', d));
    expect(v.verb).toBe('Agent');
    const meta = html(v.meta);
    expect(meta).toContain('fast-1');
    expect(meta).toContain('high');
    expect(meta).toContain('7 steps');
  });

  it('says how a step that went wrong stands: its first words under a failure, why a refusal was made, a stop', () => {
    const failed = view('read', { path: 'src/gone.ts' }, done('read', 'ENOENT: no such file\nat open', undefined, true));
    expect(html(failed.trailer)).toContain('step-error');
    expect(html(failed.trailer)).toContain('ENOENT: no such file at open');

    const denied = view('shell', { command: 'rm -rf build' }, done('shell', 'Not run: the user said no'));
    expect(html(denied.meta)).toContain('Not run');
    expect(html(denied.trailer)).toContain('step-note is-denied');

    const stopped = view('read', { path: 'src/a.ts' }, done('read', 'Interrupted.'));
    expect(html(stopped.meta)).toContain('stopped by you');

    const pending = view('read', { path: 'src/a.ts' });
    expect(html(pending.meta)).toContain('did not finish');
    expect(pending.expandable).toBe(false);
  });

  it('times a step at work and shows its newest lines under the line', () => {
    const v = view('shell', { command: 'pnpm build' }, undefined, { running: { started: Date.now() - 3000, output: 'a\nb\nc\nd\n', sub: [] } });
    expect(html(v.meta)).toMatch(/\d+s/);
    expect(v.expandable).toBe(true);
    expect(html(v.trailer)).toContain('step-tail');
  });
});

const shell = (id: string, command: string, extra: Partial<ToolStep> = {}): ToolStep => ({
  kind: 'tool',
  key: id,
  id,
  name: 'shell',
  title: command,
  input: { command },
  result: { type: 'tool_result', callId: id, name: 'shell', content: 'ok', display: { kind: 'terminal', command, output: 'ok', exitCode: 0, durationMs: 40, cwd: '.' } },
  ...extra,
});
const read = (id: string, path: string): ToolStep => ({ kind: 'tool', key: id, id, name: 'read', title: path, input: { path }, result: { type: 'tool_result', callId: id, name: 'read', content: 'x' } });
const edit = (id: string, path: string): ToolStep => ({ kind: 'tool', key: id, id, name: 'edit', title: path, input: { path }, result: { type: 'tool_result', callId: id, name: 'edit', content: 'ok' } });
const grep = (id: string, pattern: string): ToolStep => ({ kind: 'tool', key: id, id, name: 'grep', title: pattern, input: { pattern }, result: { type: 'tool_result', callId: id, name: 'grep', content: '' } });
const todo = (id: string): ToolStep => ({ kind: 'tool', key: id, id, name: 'todo', title: 'plan', input: {}, result: { type: 'tool_result', callId: id, name: 'todo', content: '' } });

describe('what a run did, in words', () => {
  it('says the time and each sort of thing a turn did, never the bare count of its steps', () => {
    const tools = [read('r1', 'a.ts'), read('r2', 'b.ts'), edit('e1', 'a.ts'), shell('s1', 'pnpm test')];
    expect(turnSummaryText(tools, t, '11s')).toBe('Worked 11s · Read 2 files · Changed 1 file · Ran 1 command');
    expect(turnSummaryText(tools, t)).toBe('Read 2 files · Changed 1 file · Ran 1 command');
  });

  it('names three sorts at the most, and counts the steps of the rest as one', () => {
    const tools = [read('r1', 'a.ts'), edit('e1', 'a.ts'), grep('g1', 'x'), grep('g2', 'y'), shell('s1', 'ls'), todo('t1')];
    expect(shortSummary(tools, t)).toEqual(['Read 1 file', 'Changed 1 file', '4 other steps']);
    expect(shortSummary(tools.slice(0, 3), t)).toEqual(['Read 1 file', 'Changed 1 file', 'Searched 1 time']);
  });

  it('keeps the last two lines of a command at work in the foreground, and none once another sort of step runs', () => {
    const live = (id: string, output: string, input: Record<string, unknown> = { command: 'pnpm test' }) => ({ ...shell(id, 'pnpm test'), result: undefined, input, live: { callId: id, name: 'shell', title: 'pnpm test', input, started: 1, output, sub: [] } });
    expect(liveShellTail([live('s1', 'one\n\ntwo\nthree\n')])).toEqual(['two', 'three']);
    expect(liveShellTail([live('s1', 'x', { command: 'pnpm dev', background: true })])).toEqual([]);
    expect(liveShellTail([live('s1', 'x\ny'), { ...read('r1', 'a.ts'), result: undefined, forming: '{' }])).toEqual([]);
  });
});

const run = (key: string, ...steps: ToolStep[]) => ({ kind: 'process' as const, key, anchorKey: key, steps });
const ledger = { ms: 11_000, modelMs: 6_000, requests: 3, files: [], runs: [] };

describe('the folds', () => {
  it('heads a finished turn with what it did, the caret in the steps’ mark column', () => {
    const work: Extract<Item, { kind: 'work' }> = {
      kind: 'work',
      key: 'w1',
      items: [run('p1', read('r1', 'src/a.ts'), read('r2', 'src/b.ts'), edit('e1', 'src/a.ts'), shell('s1', 'pnpm test'))],
      answer: { kind: 'text', key: 'a1', text: 'Done.', final: true, ledger } as Extract<Item, { kind: 'text' }>,
    } as Extract<Item, { kind: 'work' }>;
    const out = renderToStaticMarkup(<WorkFold work={work} expanded={false} />);
    const head = out.slice(0, out.indexOf('</button>'));
    // Drawn in the interface's default language, Chinese.
    expect(head).toContain('用时 11s · 读取 2 个文件 · 修改 1 个文件 · 运行 1 条命令');
    expect(head).not.toMatch(/\d+ 步</);
    // The caret leads, in its own slot, before the words.
    expect(head.indexOf('turn-mark')).toBeGreaterThan(-1);
    expect(head.indexOf('turn-mark')).toBeLessThan(head.indexOf('turn-sum'));
    expect(out.match(/class="turn-toggle"/g)).toHaveLength(1);
  });

  it('lays an opened look’s steps flat in the look, with no rail or indent of their own', () => {
    const row = { kind: 'look' as const, key: 'l1', anchorKey: 'l1', rows: [read('r1', 'src/a.ts'), grep('g1', 'beacon')] };
    const out = renderToStaticMarkup(<LookGroup row={row} fold={false} />);
    const inner = out.slice(out.indexOf('look-steps'));
    expect(inner.match(/class="step tool/g)).toHaveLength(2);
    const css = readStyles({ comments: false });
    const rule = /\n\.look-steps \{([^}]*)\}/.exec(css['timeline/rail.css'])?.[1] ?? '';
    expect(rule).not.toMatch(/padding-left|margin-left|border-left|margin:/);
    // One rail in an opened turn: the runs inside it draw none of their own.
    expect(css['timeline/rail.css']).toMatch(/\.work-body \.process:has\([^{]*\)::before \{\s*content: none;/);
    expect(css['timeline/rail.css']).toMatch(/\.work-body::before \{[^}]*left: var\(--rail-x\)/);
  });

  it('shows the last two lines of the command at work under a folded run while it runs', () => {
    const live = { ...shell('s2', 'pnpm build'), result: undefined, live: { callId: 's2', name: 'shell', title: 'pnpm build', input: { command: 'pnpm build' }, started: Date.now(), output: 'compile a\ncompile b\ncompile c\n', sub: [] } };
    const item = run('p1', read('r1', 'src/a.ts'), live);
    // Folded: the fold store is mocked open, so read the line's tail through a run that is not open.
    vi.doMock('../src/lib/fold-state', async (actual) => ({ ...(await actual<typeof import('../src/lib/fold-state')>()), useFoldOpen: () => [false, () => {}, () => {}] }));
    vi.resetModules();
    return import('../src/components/timeline/ProcessGroup').then(({ ProcessGroup: Folded }) => {
      const out = renderToStaticMarkup(<Folded item={item} live fold />);
      expect(out).toContain('class="process-tail mono"');
      expect(out.match(/process-tail-line/g)).toHaveLength(2);
      expect(out).toContain('compile b');
      expect(out).toContain('compile c');
      expect(out).not.toContain('compile a');
      // Opened, the step's own output shows instead.
      expect(renderToStaticMarkup(<ProcessGroup item={item} live fold />)).not.toContain('process-tail');
    });
  });
});
