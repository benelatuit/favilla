import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Item } from '../src/lib/timeline';
import type { ToolResultPart } from '../src/lib/types';

// Every fold drawn open, as the reader opened the turn's line: a static render has no store of folds to read.
vi.mock('../src/lib/fold-state', async (actual) => {
  const real = await actual<typeof import('../src/lib/fold-state')>();
  return { ...real, useFoldOpen: () => [true, () => {}, () => {}] };
});
// The find bar closed, read without its store.
vi.mock('../src/lib/find', async (actual) => {
  const real = await actual<typeof import('../src/lib/find')>();
  return { ...real, useFind: <T,>(select: (f: ReturnType<typeof real.getFind>, r: null) => T) => select(real.getFind(), null) };
});
const quiet = () => {};
vi.stubGlobal('window', { matchMedia: () => ({ matches: false, addEventListener: quiet, removeEventListener: quiet }), addEventListener: quiet, removeEventListener: quiet, setTimeout, clearTimeout, innerHeight: 800 });

const { WorkFold } = await import('../src/components/timeline/WorkFold');

const result = (callId: string, command: string): ToolResultPart => ({
  type: 'tool_result',
  callId,
  name: 'shell',
  content: 'ok',
  display: { kind: 'terminal', command, output: 'ok', exitCode: 0, durationMs: 40, cwd: '.' },
});
const shell = (id: string, command: string) => ({ kind: 'tool' as const, key: id, id, name: 'shell', title: command, input: { command }, result: result(id, command) });
const read = (id: string, path: string) => ({ kind: 'tool' as const, key: id, id, name: 'read', title: path, input: { path }, result: { type: 'tool_result' as const, callId: id, name: 'read', content: 'x' } });
const run = (key: string, ...steps: ReturnType<typeof shell | typeof read>[]) => ({ kind: 'process' as const, key, anchorKey: key, steps });
const note = (key: string, text: string) => ({ kind: 'text' as const, key, text, ended: false });

/** A turn as one after a wake reads: a note, a run of reads and a command, a note, a command, a note, a command. */
function turn(): Extract<Item, { kind: 'work' }> {
  return {
    kind: 'work',
    key: 'w:p1',
    items: [
      note('n0', 'Job job_3 is done; checking the change set.'),
      run('p1', read('r1', 'src/a.ts'), read('r2', 'src/b.ts'), read('r3', 'src/c.ts'), shell('s1', 'git diff --stat')),
      note('n1', 'Starting the server for the two-width check.'),
      run('p2', shell('s2', 'pnpm dev')),
      note('n2', 'Now the phone width.'),
      run('p3', shell('s3', 'node shoot.mjs --width 390')),
    ],
  };
}

describe('a turn opened from its line', () => {
  it('lays every run of steps flat under the line, with no head of its own, however many runs and notes it has', () => {
    const html = renderToStaticMarkup(<WorkFold work={turn()} expanded={false} />);
    const body = html.slice(html.indexOf('work-body'));
    expect(body.length).toBeGreaterThan(0);
    // The turn's line is the one toggle: no run inside it opens on a second head.
    expect(body).not.toContain('process-head');
    expect(body).not.toContain('is-folded');
    expect(html.match(/class="turn-toggle"/g)).toHaveLength(1);
    // Every run is drawn, its steps shown, and the notes in their places between them.
    expect(body.match(/class="process process-steps"/g)).toHaveLength(3);
    const at = (s: string) => body.indexOf(s);
    expect(at('checking the change set')).toBeLessThan(at('Starting the server'));
    expect(at('Starting the server')).toBeLessThan(at('Now the phone width'));
  });
});
